import { execFile } from 'node:child_process'
import { userInfo } from 'node:os'
import * as vscode from 'vscode'
import type { DebugAction } from '../shared/protocol.ts'
import type { ChatOpener } from './chatHandoff.ts'
import { LiveDocEditorProvider } from './editorProvider.ts'
import { chooseModel, ThreadAgent, type ModelSelector } from './threadAgent.ts'
import { ThreadStores } from './threadStore.ts'
import { registerTools } from './tools.ts'

const INSTRUCTIONS_PATH = ['.github', 'instructions', 'live-docs.instructions.md'] as const
const INSTRUCTIONS = `---
applyTo: "**"
---
# Live Docs

Plans, specs and task lists in this workspace are Markdown documents that people read and edit in the Live Docs editor. Treat them as shared working documents.

- When you finish a step that a document tracks as a task list item, tick it with the \`liveDocs_setTasks\` tool. Use \`liveDocs_listTasks\` to see what is still open.
- Edit the document's Markdown directly for anything else, such as adding tasks or updating a section. Keep its existing structure.
- People leave comments on passages of a document. Before working from a document, check \`liveDocs_listThreads\` for open comments, act on them, and answer with \`liveDocs_replyToThread\`. Resolve a thread only when what it asks for is fully done.
- If the workspace has a \`.livedocs/\` folder, do not edit it. It holds the comments and is managed by the tools.
`

/** What tests use to drive the editor. Only returned when running under the test host. */
export interface TestApi {
  debug(uri: vscode.Uri, action: DebugAction): Promise<unknown>
  setModelSelector(selector: ModelSelector): void
  setChatOpener(opener: ChatOpener): void
  threadFile(uri: vscode.Uri): vscode.Uri
}

function gitUserName(cwd: string | undefined): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['config', 'user.name'], { cwd, timeout: 3000 }, (error, stdout) => {
      resolve(error ? undefined : stdout.trim() || undefined)
    })
  })
}

async function authorName(): Promise<string> {
  const configured = vscode.workspace.getConfiguration('liveDocs').get<string>('authorName', '').trim()
  if (configured) {
    return configured
  }
  const fromGit = await gitUserName(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath)
  return fromGit ?? userInfo().username
}

function targetUri(argument: unknown): vscode.Uri | undefined {
  if (argument instanceof vscode.Uri) {
    return argument
  }
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input
  if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) {
    return input.uri
  }
  return undefined
}

async function newDocument(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri
  const target = await vscode.window.showSaveDialog({
    ...(folder ? { defaultUri: vscode.Uri.joinPath(folder, 'plan.md') } : {}),
    filters: { Markdown: ['md'] },
    title: 'New Live Doc',
  })
  if (!target) {
    return
  }
  await vscode.workspace.fs.writeFile(target, new TextEncoder().encode('# Untitled\n\n'))
  await vscode.commands.executeCommand('vscode.openWith', target, LiveDocEditorProvider.viewType)
}

async function addCopilotInstructions(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]
  if (!folder) {
    void vscode.window.showWarningMessage('Open a folder to add Copilot instructions for Live Docs.')
    return
  }
  const file = vscode.Uri.joinPath(folder.uri, ...INSTRUCTIONS_PATH)
  try {
    await vscode.workspace.fs.stat(file)
  } catch {
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(file, '..'))
    await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(INSTRUCTIONS))
  }
  await vscode.window.showTextDocument(file)
}

export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const stores = new ThreadStores({ workspace: context.storageUri, global: context.globalStorageUri })
  const agent = new ThreadAgent()
  const provider = new LiveDocEditorProvider(context, stores, agent)
  void authorName().then((name) => provider.setAuthorName(name))

  context.subscriptions.push(
    stores,
    registerTools(stores),
    vscode.window.registerCustomEditorProvider(LiveDocEditorProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true, enableFindWidget: true },
    }),
    vscode.workspace.onWillSaveTextDocument((event) => provider.flushBeforeSave(event)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('liveDocs.authorName')) {
        void authorName().then((name) => provider.setAuthorName(name))
      }
      if (event.affectsConfiguration('liveDocs.copilot.model')) {
        void provider.refreshModel()
      }
    }),
    vscode.lm.onDidChangeChatModels(() => void provider.refreshModel()),
    vscode.commands.registerCommand('liveDocs.chooseModel', chooseModel),
    vscode.commands.registerCommand('liveDocs.addComment', (context: unknown) => provider.sendCommand('comment', context)),
    vscode.commands.registerCommand('liveDocs.toggleComments', () => provider.sendCommand('toggleComments')),
    vscode.commands.registerCommand('liveDocs.open', async (argument: unknown) => {
      const uri = targetUri(argument)
      if (uri) {
        await vscode.commands.executeCommand('vscode.openWith', uri, LiveDocEditorProvider.viewType)
      }
    }),
    vscode.commands.registerCommand('liveDocs.openAsText', async (argument: unknown) => {
      const uri = targetUri(argument) ?? provider.activeDocument()
      if (uri) {
        await vscode.commands.executeCommand('vscode.openWith', uri, 'default')
      }
    }),
    vscode.commands.registerCommand('liveDocs.newDocument', newDocument),
    vscode.commands.registerCommand('liveDocs.addCopilotInstructions', addCopilotInstructions),
  )

  if (context.extensionMode !== vscode.ExtensionMode.Test) {
    return undefined
  }
  return {
    debug: async (uri, action) => (await provider.session(uri)).debug(action),
    setModelSelector: (selector) => {
      agent.setModelSelector(selector)
      void provider.refreshModel()
    },
    setChatOpener: (opener) => provider.setChatOpener(opener),
    threadFile: (uri) => stores.fileFor(uri),
  }
}

export function deactivate(): void {}
