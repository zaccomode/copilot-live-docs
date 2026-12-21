import * as vscode from 'vscode'
import { findAnchor, makeAnchor, type TextRange } from '../shared/anchor.ts'
import { buildThreadPrompt, followEdit, locateEdit, type LocatedEdit } from '../shared/threadPrompt.ts'
import type { AppliedEdit } from '../shared/threads.ts'
import { readText, updateText } from './documentEdits.ts'
import type { ThreadStore } from './threadStore.ts'

const MAX_ROUNDS = 8

const EDIT_TOOL: vscode.LanguageModelChatTool = {
  name: 'edit_document',
  description:
    'Replace one piece of text in the Markdown document. Call it once for each separate change. The change is applied immediately and the user can undo it.',
  inputSchema: {
    type: 'object',
    properties: {
      old_text: {
        type: 'string',
        description:
          'The exact text to replace, copied from the document including its Markdown formatting. Include enough of it to identify one place.',
      },
      new_text: {
        type: 'string',
        description: 'The Markdown that replaces it. Use an empty string to delete the text.',
      },
    },
    required: ['old_text', 'new_text'],
  },
}

export type ModelSelector = () => Promise<vscode.LanguageModelChat | undefined>

/** A failure with a message that is safe to show in the thread. */
export class AgentError extends Error {}

export interface AgentReply {
  body: string
  edits: AppliedEdit[]
}

const MODEL_SETTING = 'copilot.model'

/** The `liveDocs.copilot.model` setting names a model as `vendor/id`. */
function configuredModel(): { vendor: string; id: string } | null {
  const value = vscode.workspace.getConfiguration('liveDocs').get<string>(MODEL_SETTING, '').trim()
  const slash = value.indexOf('/')
  return slash > 0 && slash < value.length - 1 ? { vendor: value.slice(0, slash), id: value.slice(slash + 1) } : null
}

export async function selectCopilotModel(): Promise<vscode.LanguageModelChat | undefined> {
  const configured = configuredModel()
  if (!configured) {
    return (await vscode.lm.selectChatModels({ vendor: 'copilot' }))[0]
  }
  const [model] = await vscode.lm.selectChatModels(configured)
  if (!model) {
    throw new AgentError(
      `The model "${configured.vendor}/${configured.id}" set in liveDocs.copilot.model is not available. Choose another with the model button below.`,
    )
  }
  return model
}

/** Lets the user pick the model that answers comments, and saves it in their settings. */
export async function chooseModel(): Promise<void> {
  const models = await vscode.lm.selectChatModels()
  if (models.length === 0) {
    void vscode.window.showWarningMessage(
      'Live Docs found no language models. Check that GitHub Copilot is installed and signed in.',
    )
    return
  }
  const configured = configuredModel()
  const fallback = models.find((model) => model.vendor === 'copilot')
  const items: (vscode.QuickPickItem & { value?: string })[] = [
    {
      label: configured ? 'Default' : '$(check) Default',
      description: fallback ? `the first model Copilot offers, now ${fallback.name}` : 'the first model Copilot offers',
      value: '',
    },
  ]
  let vendor = ''
  for (const model of [...models].sort((a, b) => a.vendor.localeCompare(b.vendor))) {
    if (model.vendor !== vendor) {
      vendor = model.vendor
      items.push({ label: vendor, kind: vscode.QuickPickItemKind.Separator })
    }
    const current = configured?.vendor === model.vendor && configured.id === model.id
    items.push({
      label: current ? `$(check) ${model.name}` : model.name,
      description: model.id,
      value: `${model.vendor}/${model.id}`,
    })
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Model for Copilot replies in Live Docs',
    placeHolder: 'Choose the model that answers when you ask Copilot in a comment',
    matchOnDescription: true,
  })
  if (picked?.value !== undefined) {
    await vscode.workspace
      .getConfiguration('liveDocs')
      .update(MODEL_SETTING, picked.value || undefined, vscode.ConfigurationTarget.Global)
  }
}

function describeError(error: unknown): string {
  if (error instanceof AgentError) {
    return error.message
  }
  if (error instanceof vscode.LanguageModelError) {
    if (error.code === vscode.LanguageModelError.NoPermissions.name) {
      return 'Live Docs has not been allowed to use Copilot. Ask again and accept the prompt to allow it.'
    }
    if (error.code === vscode.LanguageModelError.NotFound.name) {
      return 'The Copilot model is no longer available.'
    }
    if (error.code === vscode.LanguageModelError.Blocked.name) {
      return `Copilot could not answer: ${error.message || 'the request was blocked or the quota is used up.'}`
    }
    return `Copilot could not answer: ${error.message}`
  }
  return `Copilot could not answer: ${error instanceof Error ? error.message : String(error)}`
}

/** Answers comment threads with a Copilot model that can also edit the document. */
export class ThreadAgent {
  constructor(private selectModel: ModelSelector = selectCopilotModel) {}

  /** Replaces the model source. Used by tests. */
  setModelSelector(selector: ModelSelector): void {
    this.selectModel = selector
  }

  /** Name of the model that would answer now, or null when there is none. */
  async modelName(): Promise<string | null> {
    try {
      return (await this.selectModel())?.name ?? null
    } catch {
      return null
    }
  }

  /**
   * Produces Copilot's reply to the thread, applying any edits it asks for.
   * Failures are thrown as `AgentError` with a message for the user.
   */
  async respond(
    document: vscode.TextDocument,
    store: ThreadStore,
    threadId: string,
    onText: (delta: string) => void,
    token: vscode.CancellationToken,
  ): Promise<AgentReply> {
    try {
      return await this.run(document, store, threadId, onText, token)
    } catch (error) {
      if (token.isCancellationRequested) {
        throw new vscode.CancellationError()
      }
      throw new AgentError(describeError(error))
    }
  }

  private async run(
    document: vscode.TextDocument,
    store: ThreadStore,
    threadId: string,
    onText: (delta: string) => void,
    token: vscode.CancellationToken,
  ): Promise<AgentReply> {
    const thread = store.find(threadId)
    if (!thread) {
      throw new AgentError('This thread no longer exists.')
    }
    const model = await this.selectModel()
    if (!model) {
      throw new AgentError('No Copilot model is available. Check that GitHub Copilot is installed and signed in.')
    }

    const source = readText(document)
    const messages = [
      vscode.LanguageModelChatMessage.User(
        buildThreadPrompt({
          path: vscode.workspace.asRelativePath(document.uri),
          source,
          thread,
          passage: findAnchor(source, thread.anchor, { markdown: true }),
        }),
      ),
    ]

    const edits: AppliedEdit[] = []
    let body = ''
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const response = await model.sendRequest(
        messages,
        { justification: 'Live Docs uses Copilot to answer comments on your document.', tools: [EDIT_TOOL] },
        token,
      )
      const calls: vscode.LanguageModelToolCallPart[] = []
      let text = ''
      for await (const part of response.stream) {
        if (part instanceof vscode.LanguageModelTextPart) {
          const delta = text === '' && body !== '' ? `\n\n${part.value}` : part.value
          text += delta
          onText(delta)
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
          calls.push(part)
        }
      }
      body += text
      if (calls.length === 0) {
        break
      }

      const results: vscode.LanguageModelToolResultPart[] = []
      for (const call of calls) {
        const outcome = await this.applyEdit(document, store, threadId, call.input)
        if (outcome.edit) {
          edits.push(outcome.edit)
        }
        results.push(
          new vscode.LanguageModelToolResultPart(call.callId, [new vscode.LanguageModelTextPart(outcome.message)]),
        )
      }
      messages.push(
        vscode.LanguageModelChatMessage.Assistant([
          ...(text.trim() ? [new vscode.LanguageModelTextPart(text)] : []),
          ...calls,
        ]),
        vscode.LanguageModelChatMessage.User(results),
      )
    }

    body = body.trim()
    if (!body) {
      if (edits.length === 0) {
        throw new AgentError('Copilot returned an empty reply.')
      }
      body = 'Updated the document.'
    }
    return { body, edits }
  }

  private async applyEdit(
    document: vscode.TextDocument,
    store: ThreadStore,
    threadId: string,
    input: unknown,
  ): Promise<{ message: string; edit?: AppliedEdit }> {
    const { old_text: oldText, new_text: newText } = (input ?? {}) as { old_text?: unknown; new_text?: unknown }
    if (typeof oldText !== 'string' || typeof newText !== 'string' || oldText.trim() === '') {
      return { message: 'edit_document needs old_text (not empty) and new_text, both strings.' }
    }
    let change: { source: string; next: string; edit: LocatedEdit; passage: TextRange | null } | null = null
    const applied = await updateText(document, (source) => {
      const thread = store.find(threadId)
      const passage = thread ? findAnchor(source, thread.anchor, { markdown: true }) : null
      const edit = locateEdit(source, oldText, newText, passage?.start)
      change = edit
        ? { source, next: source.slice(0, edit.start) + edit.text + source.slice(edit.end), edit, passage }
        : null
      return change?.next ?? null
    })
    const done = change as { source: string; next: string; edit: LocatedEdit; passage: TextRange | null } | null
    if (!done) {
      return {
        message:
          'old_text was not found in the document. Copy it exactly from the document, including Markdown formatting, and try again.',
      }
    }
    if (!applied) {
      return { message: 'The edit could not be applied to the document.' }
    }
    // Keep the thread on the passage it is about when that passage is rewritten.
    const moved = done.passage ? followEdit(done.passage, done.edit) : null
    if (moved) {
      store.setAnchors([{ threadId, anchor: makeAnchor(done.next, moved.start, moved.end, true) }])
    }
    return {
      message: 'The edit was applied.',
      edit: { before: done.source.slice(done.edit.start, done.edit.end), after: done.edit.text },
    }
  }
}
