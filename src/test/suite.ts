import * as assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import * as vscode from 'vscode'
import type { TestApi } from '../extension/extension.ts'
import type { DebugAction, DebugState } from '../shared/protocol.ts'
import type { ThreadFile } from '../shared/threads.ts'

const VIEW_TYPE = 'liveDocs.editor'
const decoder = new TextDecoder()

const PLAN = `---
title: Release plan
---

# Release plan

Ship the **new API** by March. See the [spec](https://example.com/spec).

## Tasks

* [x] Draft the design
* [ ] Review with the team
    * [ ] Follow up on comments
* [ ] Ship it

## Notes

> Keep the old endpoint alive for one release.

<details>
<summary>Background</summary>
</details>
`

let api: TestApi
let folder: vscode.Uri

async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000
  let value = await read()
  while (!accept(value)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}. Last value: ${JSON.stringify(value)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
    value = await read()
  }
  return value
}

async function editor(uri: vscode.Uri, action: DebugAction): Promise<DebugState> {
  return (await api.debug(uri, action)) as DebugState
}

async function createDocument(name: string, content: string): Promise<{ uri: vscode.Uri; document: vscode.TextDocument }> {
  const uri = vscode.Uri.joinPath(folder, name)
  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content))
  await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE)
  const document = await vscode.workspace.openTextDocument(uri)
  return { uri, document }
}

async function replaceInDocument(document: vscode.TextDocument, search: string, replacement: string): Promise<void> {
  const offset = document.getText().indexOf(search)
  assert.notEqual(offset, -1, `"${search}" is in the document`)
  const edit = new vscode.WorkspaceEdit()
  edit.replace(
    document.uri,
    new vscode.Range(document.positionAt(offset), document.positionAt(offset + search.length)),
    replacement,
  )
  assert.ok(await vscode.workspace.applyEdit(edit))
}

/** Waits until the editor shows exactly what the document holds. */
async function settled(uri: vscode.Uri, document: vscode.TextDocument): Promise<DebugState> {
  return until(
    () => editor(uri, { action: 'state' }),
    (state) => state.markdown === document.getText().replace(/\r\n/g, '\n'),
    'the editor to match the document',
  )
}

async function readThreads(uri: vscode.Uri): Promise<ThreadFile['threads']> {
  try {
    const content = decoder.decode(await vscode.workspace.fs.readFile(api.threadFile(uri)))
    return (JSON.parse(content) as ThreadFile).threads
  } catch {
    return []
  }
}

async function invokeTool(name: string, input: object): Promise<string> {
  const result = await vscode.lm.invokeTool(name, { input, toolInvocationToken: undefined })
  return result.content
    .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : ''))
    .join('')
}

const tests: [string, () => Promise<void>][] = [
  [
    'opens a document and shows it without changing it',
    async () => {
      const { uri, document } = await createDocument('open.md', PLAN)
      const state = await editor(uri, { action: 'state' })
      assert.equal(state.markdown, PLAN)
      assert.deepEqual(state.tasks, { total: 4, done: 1 })
      assert.equal(document.isDirty, false)
      assert.equal(document.getText(), PLAN)
    },
  ],
  [
    'writes edits to the document as small changes, and undo reverts them',
    async () => {
      const { uri, document } = await createDocument('edit.md', PLAN)
      await editor(uri, { action: 'insertText', before: 'Keep the old', text: 'Please ' })
      await until(() => document.getText(), (text) => text !== PLAN, 'the edit to reach the document')
      assert.equal(document.getText(), PLAN.replace('> Keep', '> Please Keep'))
      assert.equal(document.isDirty, true)

      await editor(uri, { action: 'toggleTask', index: 2 })
      const ticked = await until(() => document.getText(), (text) => text.includes('[x] Follow up'), 'the task to be ticked')
      assert.equal(ticked, PLAN.replace('> Keep', '> Please Keep').replace('    * [ ] Follow up', '    * [x] Follow up'))

      await vscode.commands.executeCommand('undo')
      await vscode.commands.executeCommand('undo')
      await until(() => document.getText(), (text) => text === PLAN, 'undo to restore the document')
      const state = await settled(uri, document)
      assert.deepEqual(state.tasks, { total: 4, done: 1 })
    },
  ],
  [
    'shows edits made to the document from outside the editor',
    async () => {
      const { uri, document } = await createDocument('external.md', PLAN)
      await editor(uri, { action: 'state' })
      await replaceInDocument(document, '* [ ] Ship it', '* [x] Ship it\n* [ ] Announce it')
      const state = await settled(uri, document)
      assert.deepEqual(state.tasks, { total: 5, done: 2 })
    },
  ],
  [
    'merges an edit in the editor with a simultaneous edit to the document',
    async () => {
      const { uri, document } = await createDocument('merge.md', PLAN)
      await editor(uri, { action: 'state' })
      await Promise.all([
        editor(uri, { action: 'insertText', before: 'Keep the old', text: 'Always ' }),
        replaceInDocument(document, '# Release plan', '# Release plan 2').then(() =>
          replaceInDocument(document, 'Ship it', 'Ship it now'),
        ),
      ])
      await until(
        () => document.getText(),
        (text) => text.includes('Always Keep') && text.includes('plan 2') && text.includes('Ship it now'),
        'both edits to be in the document',
      )
      await settled(uri, document)
      assert.equal(
        document.getText(),
        PLAN.replace('# Release plan', '# Release plan 2').replace('Ship it', 'Ship it now').replace('> Keep', '> Always Keep'),
      )
    },
  ],
  [
    'keeps Windows line endings',
    async () => {
      const source = PLAN.replace(/\n/g, '\r\n')
      const { uri, document } = await createDocument('crlf.md', source)
      assert.equal((await editor(uri, { action: 'state' })).markdown, PLAN)
      await editor(uri, { action: 'toggleTask', index: 1 })
      await until(() => document.getText(), (text) => text !== source, 'the task to be ticked')
      assert.equal(document.getText(), source.replace('* [ ] Review', '* [x] Review'))
    },
  ],
  [
    'lets Copilot read and tick tasks through tools',
    async () => {
      const { uri, document } = await createDocument('tools.md', PLAN)
      await editor(uri, { action: 'state' })

      const listed = await invokeTool('liveDocs_listTasks', { path: 'tools.md' })
      assert.match(listed, /tools\.md: 1 of 4 tasks done/)
      assert.match(listed, /\[ \] line 12: Review with the team \(Release plan > Tasks\)/)

      const updated = await invokeTool('liveDocs_setTasks', {
        path: 'tools.md',
        tasks: [{ line: 12, checked: true }, { text: 'ship it', checked: true }],
      })
      assert.match(updated, /3 of 4 tasks done/)
      assert.equal(document.getText(), PLAN.replace('* [ ] Review', '* [x] Review').replace('* [ ] Ship', '* [x] Ship'))
      assert.equal(document.isDirty, false, 'a tool edit to a saved document is saved')
      assert.equal(decoder.decode(await vscode.workspace.fs.readFile(uri)), document.getText())
      assert.deepEqual((await settled(uri, document)).tasks, { total: 4, done: 3 })

      assert.match(await invokeTool('liveDocs_setTasks', { path: 'tools.md', tasks: [{ text: 'e', checked: true }] }), /matches 3 tasks/)
      assert.match(await invokeTool('liveDocs_listTasks', { path: 'missing.md' }), /No file found/)
    },
  ],
  [
    'keeps comment threads out of the workspace and exposes them to tools',
    async () => {
      const { uri, document } = await createDocument('threads.md', PLAN)
      await editor(uri, { action: 'comment', quote: 'new API', body: 'Which version is this?', askCopilot: false })
      const [thread] = await until(() => readThreads(uri), (threads) => threads.length === 1, 'the thread to be saved')
      assert.ok(thread)
      assert.equal(api.threadFile(uri).path.startsWith(`${folder.path}/`), false, 'the thread file is outside the workspace')
      assert.deepEqual(
        (await vscode.workspace.fs.readDirectory(folder)).map(([name]) => name).filter((name) => name.startsWith('.')),
        [],
        'nothing is added to the workspace',
      )
      assert.equal(thread.anchor.exact, 'new API')
      assert.equal(thread.comments[0]?.body, 'Which version is this?')
      assert.equal(document.getText(), PLAN, 'commenting does not change the document')

      const listed = await invokeTool('liveDocs_listThreads', { path: 'threads.md' })
      assert.match(listed, new RegExp(`Thread ${thread.id} \\(open\\) on line 7: "new API"`))
      assert.match(listed, /Which version is this\?/)

      await invokeTool('liveDocs_replyToThread', { path: 'threads.md', threadId: thread.id, body: 'Version 2.', resolve: true })
      const [answered] = await readThreads(uri)
      assert.deepEqual(answered?.comments.map((comment) => [comment.author.kind, comment.body]), [
        ['human', 'Which version is this?'],
        ['copilot', 'Version 2.'],
      ])
      assert.equal(answered?.status, 'resolved')
      assert.match(await invokeTool('liveDocs_listThreads', { path: 'threads.md' }), /no open comment threads \(1 resolved not shown\)/)

      await invokeTool('liveDocs_resolveThread', { path: 'threads.md', threadId: thread.id, resolved: false })
      assert.equal((await readThreads(uri))[0]?.status, 'open')
      assert.match(await invokeTool('liveDocs_resolveThread', { path: 'threads.md', threadId: 'nope' }), /No thread "nope"/)
    },
  ],
  [
    'keeps a thread on its passage while the text around and inside it is edited',
    async () => {
      const { uri, document } = await createDocument('anchors.md', PLAN)
      await editor(uri, { action: 'comment', quote: 'old endpoint', body: 'Which one?', askCopilot: false })
      await until(() => readThreads(uri), (threads) => threads.length === 1, 'the thread to be saved')

      await replaceInDocument(document, '# Release plan', '# The release plan\n\nAn extra paragraph.')
      let state = await settled(uri, document)
      assert.equal(state.threads[0]?.text, 'old endpoint')

      await editor(uri, { action: 'insertText', before: 'endpoint alive', text: 'v1 ' })
      await until(() => readThreads(uri), (threads) => threads[0]?.anchor.exact === 'old v1 endpoint', 'the anchor to follow the edit')

      await replaceInDocument(document, 'old v1 endpoint', 'legacy route')
      state = await settled(uri, document)
      assert.equal(state.threads[0]?.text, 'legacy route')
      await until(() => readThreads(uri), (threads) => threads[0]?.anchor.exact === 'legacy route', 'the anchor to follow the rewording')

      await replaceInDocument(document, '> Keep the legacy route alive for one release.', 'Nothing to see.')
      state = await settled(uri, document)
      assert.equal(state.threads[0]?.text, null, 'the thread is detached when its passage is deleted')
      assert.equal((await readThreads(uri)).length, 1, 'a detached thread is kept')
    },
  ],
  [
    'has Copilot answer a thread and edit the document',
    async () => {
      const { uri, document } = await createDocument('copilot.md', PLAN)
      const prompts: string[] = []
      let offeredTools: string[] = []
      api.setModelSelector(async () => {
        const model = {
          sendRequest: async (
            messages: vscode.LanguageModelChatMessage[],
            options: vscode.LanguageModelChatRequestOptions,
          ) => {
            offeredTools = (options.tools ?? []).map((tool) => tool.name)
            const round = prompts.push(JSON.stringify(messages))
            async function* stream() {
              if (round === 1) {
                yield new vscode.LanguageModelToolCallPart('call-1', 'edit_document', {
                  old_text: 'by March',
                  new_text: 'by **April**',
                })
              } else {
                yield new vscode.LanguageModelTextPart('Moved the date ')
                yield new vscode.LanguageModelTextPart('to April.')
              }
            }
            return { stream: stream(), text: stream() }
          },
        }
        return model as unknown as vscode.LanguageModelChat
      })

      await editor(uri, { action: 'comment', quote: 'by March', body: 'Make this April.', askCopilot: true })
      const [thread] = await until(
        () => readThreads(uri),
        (threads) => threads[0]?.comments.length === 2,
        "Copilot's reply to be saved",
      )
      assert.deepEqual(offeredTools, ['edit_document'])
      assert.match(prompts[0] ?? '', /Make this April\./)
      assert.match(prompts[0] ?? '', /<passage>\\nby March\\n<\/passage>/)
      assert.match(prompts[1] ?? '', /The edit was applied\./)

      assert.equal(document.getText(), PLAN.replace('by March', 'by **April**'))
      const reply = thread?.comments[1]
      assert.equal(reply?.author.kind, 'copilot')
      assert.equal(reply?.body, 'Moved the date to April.')
      assert.deepEqual(reply?.edits, [{ before: 'by March', after: 'by **April**' }])
      assert.equal(thread?.anchor.exact, 'by **April**')

      const state = await settled(uri, document)
      assert.equal(state.threads[0]?.text, 'by April', 'the thread follows the rewritten passage')

      await vscode.commands.executeCommand('undo')
      await until(() => document.getText(), (text) => text === PLAN, "undo to revert Copilot's edit")
    },
  ],
  [
    'reports a missing Copilot model in the thread without losing the comment',
    async () => {
      const { uri } = await createDocument('nomodel.md', PLAN)
      api.setModelSelector(async () => undefined)
      await editor(uri, { action: 'comment', quote: 'new API', body: 'Explain this.', askCopilot: true })
      const threads = await until(() => readThreads(uri), (found) => found.length === 1, 'the thread to be saved')
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.equal(threads[0]?.comments.length, 1)
      assert.equal((await readThreads(uri))[0]?.comments.length, 1)
    },
  ],
  [
    'keeps comments in the workspace when the setting asks for it',
    async () => {
      const { uri } = await createDocument('shared.md', PLAN)
      await editor(uri, { action: 'comment', quote: 'new API', body: 'Private note.', askCopilot: false })
      await until(() => readThreads(uri), (threads) => threads.length === 1, 'the thread to be saved')
      const local = api.threadFile(uri)

      const settings = vscode.workspace.getConfiguration('liveDocs')
      await settings.update('comments.storage', 'workspace', vscode.ConfigurationTarget.Workspace)
      try {
        assert.equal(
          api.threadFile(uri).toString(),
          vscode.Uri.joinPath(folder, '.livedocs', 'threads', 'shared.md.json').toString(),
        )
        // Each place keeps its own comments: nothing is moved.
        await until(() => editor(uri, { action: 'state' }), (state) => state.threads.length === 0, "the workspace's comments to show")
        await editor(uri, { action: 'comment', quote: 'old endpoint', body: 'Shared note.', askCopilot: false })
        await until(() => readThreads(uri), (threads) => threads[0]?.comments[0]?.body === 'Shared note.', 'the thread to be saved in the workspace')
        const kept = JSON.parse(decoder.decode(await vscode.workspace.fs.readFile(local))) as ThreadFile
        assert.equal(kept.threads[0]?.comments[0]?.body, 'Private note.')
      } finally {
        await settings.update('comments.storage', undefined, vscode.ConfigurationTarget.Workspace)
      }
      await until(
        () => editor(uri, { action: 'state' }),
        (state) => state.threads.length === 1 && state.threads[0]?.text === 'new API',
        'the local comments to come back',
      )
    },
  ],
  [
    'moves the comments with a renamed document',
    async () => {
      const { uri } = await createDocument('before.md', PLAN)
      await editor(uri, { action: 'comment', quote: 'new API', body: 'Note.', askCopilot: false })
      await until(() => readThreads(uri), (threads) => threads.length === 1, 'the thread to be saved')
      const renamed = vscode.Uri.joinPath(folder, 'after.md')
      const edit = new vscode.WorkspaceEdit()
      edit.renameFile(uri, renamed)
      assert.ok(await vscode.workspace.applyEdit(edit))
      await until(() => readThreads(renamed), (threads) => threads.length === 1, 'the thread file to move')
      assert.equal((await readThreads(uri)).length, 0)
    },
  ],
  [
    'starts a Copilot Chat from a thread or from one comment',
    async () => {
      const { uri, document } = await createDocument('handoff.md', PLAN)
      const opened: { prompt: string; uri: string; text: string }[] = []
      api.setChatOpener(async (prompt, attached) => {
        opened.push({ prompt, uri: attached.toString(), text: document.getText() })
      })
      await editor(uri, { action: 'comment', quote: 'by March', body: 'Is March realistic?', askCopilot: false })
      const [thread] = await until(() => readThreads(uri), (threads) => threads.length === 1, 'the thread to be saved')
      assert.ok(thread)
      await invokeTool('liveDocs_replyToThread', { path: 'handoff.md', threadId: thread.id, body: 'Only if QA starts now.' })
      await until(() => editor(uri, { action: 'state' }), (state) => state.threads[0]?.comments === 2, 'the reply to show')

      // Typed just before handing over: chat must get the document as the editor shows it.
      await editor(uri, { action: 'insertText', before: 'Ship the', text: 'We ' })
      const card = `.ld-card[data-thread-id="${thread.id}"]`
      await editor(uri, { action: 'click', selector: `${card} .ld-chat-button` })
      await until(() => opened.length, (count) => count === 1, 'the chat to be opened for the thread')
      assert.equal(opened[0]?.text.includes('We Ship the **new API** by March.'), true)
      assert.equal(opened[0]?.uri, uri.toString())
      assert.equal(
        opened[0]?.prompt,
        [
          'Pick up this comment thread on `handoff.md` (attached). Respond to the latest comment, making any changes it asks for.',
          '',
          'The thread is on this passage, line 7 of the document:',
          '',
          '> by March',
          '',
          `**${thread.comments[0]?.author.name}:** Is March realistic?`,
          '',
          '**Copilot:** Only if QA starts now.',
          '',
          `When you have dealt with it, post a short reply to the thread with the \`liveDocs_replyToThread\` tool (thread id \`${thread.id}\`) so the outcome is recorded beside the passage.`,
        ].join('\n'),
      )

      await editor(uri, { action: 'click', selector: `${card} article:nth-of-type(2) .ld-comment-chat` })
      await until(() => opened.length, (count) => count === 2, 'the chat to be opened for the comment')
      assert.match(opened[1]?.prompt ?? '', /^Pick up this comment on `handoff\.md` \(attached\)\. Respond to it,/)
      assert.match(opened[1]?.prompt ?? '', /\*\*Copilot:\*\* Only if QA starts now\./)
      assert.doesNotMatch(opened[1]?.prompt ?? '', /Is March realistic/)
    },
  ],
  [
    'picks up comments that another program changed on disk',
    async () => {
      const { uri } = await createDocument('disk.md', PLAN)
      await editor(uri, { action: 'comment', quote: 'new API', body: 'First.', askCopilot: false })
      await until(() => readThreads(uri), (threads) => threads.length === 1, 'the thread to be saved')

      // As a git checkout or a teammate's pull would: no VS Code API involved.
      const path = api.threadFile(uri).fsPath
      const file = JSON.parse(await readFile(path, 'utf8')) as ThreadFile
      file.threads[0]?.comments.push({
        id: 'c_external',
        author: { kind: 'human', name: 'Sam' },
        body: 'Added from outside.',
        createdAt: new Date().toISOString(),
      })
      await writeFile(path, `${JSON.stringify(file, null, 2)}\n`)
      await until(
        () => editor(uri, { action: 'state' }),
        (state) => state.threads[0]?.comments === 2,
        'the editor to show the new comment',
      )
      assert.match(await invokeTool('liveDocs_listThreads', { path: 'disk.md' }), /Sam: Added from outside\./)

      await rm(path)
      await until(
        () => editor(uri, { action: 'state' }),
        (state) => state.threads.length === 0,
        'the editor to drop the deleted threads',
      )
    },
  ],
  [
    'adds Copilot instructions to the workspace once',
    async () => {
      const file = vscode.Uri.joinPath(folder, '.github', 'instructions', 'live-docs.instructions.md')
      await vscode.commands.executeCommand('liveDocs.addCopilotInstructions')
      const written = decoder.decode(await vscode.workspace.fs.readFile(file))
      assert.match(written, /^---\napplyTo: "\*\*"\n---\n/)
      for (const tool of ['liveDocs_listTasks', 'liveDocs_setTasks', 'liveDocs_listThreads', 'liveDocs_replyToThread']) {
        assert.ok(written.includes(tool), `the instructions mention ${tool}`)
      }
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), file.toString())

      await vscode.workspace.fs.writeFile(file, new TextEncoder().encode('My own instructions.\n'))
      await vscode.commands.executeCommand('liveDocs.addCopilotInstructions')
      assert.equal(decoder.decode(await vscode.workspace.fs.readFile(file)), 'My own instructions.\n')
    },
  ],
]

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<TestApi>('live-docs.copilot-live-docs')
  assert.ok(extension, 'the extension is installed')
  api = (await extension.activate()) as TestApi
  const workspace = vscode.workspace.workspaceFolders?.[0]
  assert.ok(workspace, 'a workspace folder is open')
  folder = workspace.uri

  const only = process.env.LIVE_DOCS_TEST
  const failures: string[] = []
  for (const [name, test] of tests) {
    if (only && !name.includes(only)) {
      continue
    }
    try {
      await test()
      console.log(`  ✓ ${name}`)
    } catch (error) {
      failures.push(name)
      console.error(`  ✗ ${name}\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      // Commands such as undo go to whatever has the focus, so a failure is easier to explain with this.
      console.error(`  window: ${JSON.stringify(vscode.window.state)}, tab: ${vscode.window.tabGroups.activeTabGroup.activeTab?.label}`)
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors')
  }
  if (failures.length > 0) {
    throw new Error(`${failures.length} of ${tests.length} tests failed: ${failures.join('; ')}`)
  }
  console.log(`  ${tests.length} tests passed`)
}
