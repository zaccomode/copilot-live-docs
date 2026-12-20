import * as path from 'node:path'
import * as vscode from 'vscode'
import { findAnchor } from '../shared/anchor.ts'
import { scanTasks, setTaskStates, taskProgress, type TaskMarker } from '../shared/tasks.ts'
import type { Author, Thread } from '../shared/threads.ts'
import { lineOfOffset, readText, updateText } from './documentEdits.ts'
import type { ThreadStores } from './threadStore.ts'

const COPILOT: Author = { kind: 'copilot', name: 'Copilot' }

interface PathInput {
  path: string
}

interface SetTasksInput extends PathInput {
  tasks: { line?: number; text?: string; checked: boolean }[]
}

interface ListThreadsInput extends PathInput {
  includeResolved?: boolean
}

interface ReplyInput extends PathInput {
  threadId: string
  body: string
  resolve?: boolean
}

interface ResolveInput extends PathInput {
  threadId: string
  resolved?: boolean
}

class ToolError extends Error {}

function result(text: string): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)])
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri)
    return true
  } catch {
    return false
  }
}

async function openDocument(input: PathInput): Promise<vscode.TextDocument> {
  if (typeof input?.path !== 'string' || input.path.trim() === '') {
    throw new ToolError('path is required: the Markdown file, absolute or relative to the workspace.')
  }
  const candidates: vscode.Uri[] = []
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input.path)) {
    candidates.push(vscode.Uri.parse(input.path))
  } else if (path.isAbsolute(input.path)) {
    candidates.push(vscode.Uri.file(input.path))
  } else {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      candidates.push(vscode.Uri.joinPath(folder.uri, input.path))
    }
  }
  for (const candidate of candidates) {
    if (await exists(candidate)) {
      return vscode.workspace.openTextDocument(candidate)
    }
  }
  throw new ToolError(`No file found at "${input.path}". Give a path relative to the workspace folder, or an absolute path.`)
}

function label(document: vscode.TextDocument): string {
  return vscode.workspace.asRelativePath(document.uri)
}

function describeTask(task: TaskMarker): string {
  const section = task.section.length > 0 ? ` (${task.section.join(' > ')})` : ''
  return `[${task.checked ? 'x' : ' '}] line ${task.line + 1}: ${task.text}${section}`
}

function describeTasks(document: vscode.TextDocument, tasks: TaskMarker[]): string {
  const { total, done } = taskProgress(tasks)
  if (total === 0) {
    return `${label(document)} has no task list items.`
  }
  return [`${label(document)}: ${done} of ${total} tasks done`, ...tasks.map(describeTask)].join('\n')
}

function findTask(tasks: TaskMarker[], wanted: { line?: number; text?: string }): TaskMarker {
  if (typeof wanted.line === 'number') {
    const task = tasks.find((candidate) => candidate.line + 1 === wanted.line)
    if (!task) {
      throw new ToolError(`Line ${wanted.line} is not a task list item.`)
    }
    return task
  }
  const text = wanted.text?.trim().toLowerCase()
  if (!text) {
    throw new ToolError('Each task needs a line number or its text.')
  }
  const exact = tasks.filter((candidate) => candidate.text.toLowerCase() === text)
  const matches = exact.length > 0 ? exact : tasks.filter((candidate) => candidate.text.toLowerCase().includes(text))
  const [match] = matches
  if (!match) {
    throw new ToolError(`No task matches "${wanted.text}".`)
  }
  if (matches.length > 1) {
    throw new ToolError(
      `"${wanted.text}" matches ${matches.length} tasks; use the line number instead:\n${matches.map(describeTask).join('\n')}`,
    )
  }
  return match
}

function describeThread(thread: Thread, source: string): string {
  const range = findAnchor(source, thread.anchor, { markdown: true })
  const where = range ? `line ${lineOfOffset(source, range.start)}` : 'text since removed'
  return [
    `Thread ${thread.id} (${thread.status}) on ${where}: "${thread.anchor.exact}"`,
    ...thread.comments.map((comment) => `  ${comment.author.name}: ${comment.body.replace(/\n/g, '\n    ')}`),
  ].join('\n')
}

function guarded<T>(run: (input: T) => Promise<string>): vscode.LanguageModelTool<T>['invoke'] {
  return async (options) => {
    try {
      return result(await run(options.input))
    } catch (error) {
      if (error instanceof ToolError) {
        return result(`Error: ${error.message}`)
      }
      throw error
    }
  }
}

function fileName(input: PathInput | undefined): string {
  return typeof input?.path === 'string' ? path.basename(input.path) : 'the document'
}

/** Registers the tools Copilot's agent uses to work with Live Docs. */
export function registerTools(stores: ThreadStores): vscode.Disposable {
  const findThread = async (document: vscode.TextDocument, threadId: string) => {
    const store = await stores.get(document.uri)
    if (!store.find(threadId)) {
      const ids = store.threads.map((thread) => thread.id).join(', ') || 'none'
      throw new ToolError(`No thread "${threadId}" in ${label(document)}. Thread ids: ${ids}.`)
    }
    return store
  }

  return vscode.Disposable.from(
    vscode.lm.registerTool<PathInput>('liveDocs_listTasks', {
      prepareInvocation: (options) => ({ invocationMessage: `Reading tasks in ${fileName(options.input)}` }),
      invoke: guarded(async (input) => {
        const document = await openDocument(input)
        return describeTasks(document, scanTasks(readText(document)))
      }),
    }),

    vscode.lm.registerTool<SetTasksInput>('liveDocs_setTasks', {
      prepareInvocation: (options) => ({ invocationMessage: `Updating tasks in ${fileName(options.input)}` }),
      invoke: guarded(async (input) => {
        const document = await openDocument(input)
        if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
          throw new ToolError('tasks is required: a list of { line or text, checked }.')
        }
        let next = ''
        const applied = await updateText(
          document,
          (source) => {
            const tasks = scanTasks(source)
            const updates = input.tasks.map((wanted) => {
              if (typeof wanted.checked !== 'boolean') {
                throw new ToolError('Each task needs checked: true or false.')
              }
              return { offset: findTask(tasks, wanted).offset, checked: wanted.checked }
            })
            next = setTaskStates(source, updates)
            return next
          },
          { save: true },
        )
        if (!applied) {
          throw new ToolError('The document could not be edited.')
        }
        return describeTasks(document, scanTasks(next))
      }),
    }),

    vscode.lm.registerTool<ListThreadsInput>('liveDocs_listThreads', {
      prepareInvocation: (options) => ({ invocationMessage: `Reading comments on ${fileName(options.input)}` }),
      invoke: guarded(async (input) => {
        const document = await openDocument(input)
        const store = await stores.get(document.uri)
        const threads = store.threads.filter((thread) => input.includeResolved === true || thread.status === 'open')
        const hidden = store.threads.length - threads.length
        const hiddenNote = hidden > 0 ? ` (${hidden} resolved not shown)` : ''
        if (threads.length === 0) {
          return `${label(document)} has no ${input.includeResolved === true ? '' : 'open '}comment threads${hiddenNote}.`
        }
        const source = readText(document)
        return [
          `${label(document)}: ${threads.length} comment thread${threads.length === 1 ? '' : 's'}${hiddenNote}`,
          ...threads.map((thread) => describeThread(thread, source)),
        ].join('\n\n')
      }),
    }),

    vscode.lm.registerTool<ReplyInput>('liveDocs_replyToThread', {
      prepareInvocation: (options) => ({ invocationMessage: `Replying to a comment on ${fileName(options.input)}` }),
      invoke: guarded(async (input) => {
        const document = await openDocument(input)
        if (typeof input.body !== 'string' || input.body.trim() === '') {
          throw new ToolError('body is required: the text of the reply.')
        }
        const store = await findThread(document, input.threadId)
        store.addComment(input.threadId, COPILOT, input.body.trim())
        if (input.resolve === true) {
          store.setResolved(input.threadId, true)
        }
        await store.flushed()
        return `Replied to thread ${input.threadId}${input.resolve === true ? ' and resolved it' : ''}.`
      }),
    }),

    vscode.lm.registerTool<ResolveInput>('liveDocs_resolveThread', {
      prepareInvocation: (options) => ({ invocationMessage: `Updating a comment on ${fileName(options.input)}` }),
      invoke: guarded(async (input) => {
        const document = await openDocument(input)
        const store = await findThread(document, input.threadId)
        const resolved = input.resolved !== false
        store.setResolved(input.threadId, resolved)
        await store.flushed()
        return `Thread ${input.threadId} is now ${resolved ? 'resolved' : 'open'}.`
      }),
    }),
  )
}
