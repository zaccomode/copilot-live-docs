import { randomBytes, randomUUID } from 'node:crypto'
import * as vscode from 'vscode'
import { findAnchor } from '../shared/anchor.ts'
import { buildHandoffPrompt } from '../shared/handoff.ts'
import { mergeText } from '../shared/merge.ts'
import type { DebugAction, EditorCommand, FromWebview, ToWebview } from '../shared/protocol.ts'
import type { Author } from '../shared/threads.ts'
import { openCopilotChat, type ChatOpener } from './chatHandoff.ts'
import { readText, updateText } from './documentEdits.ts'
import { AgentError, type ThreadAgent } from './threadAgent.ts'
import type { ThreadStore, ThreadStores } from './threadStore.ts'

const COPILOT: Author = { kind: 'copilot', name: 'Copilot' }
const DEBUG_TIMEOUT = 15_000
const FLUSH_TIMEOUT = 1000

/** One open editor tab on a document. */
class EditorSession {
  /** Document text by version, for the versions this editor may still be working from. */
  private readonly history = new Map<number, string>()
  private readonly disposables: vscode.Disposable[] = []
  private readonly debugWaiters = new Map<number, (result: unknown) => void>()
  private readonly flushWaiters = new Map<number, () => void>()
  private flushId = 0
  private queue: Promise<void> = Promise.resolve()
  private debugId = 0
  readonly id = randomUUID()
  private markReady: () => void = () => {}
  readonly ready = new Promise<void>((resolve) => {
    this.markReady = resolve
  })

  constructor(
    private readonly provider: LiveDocEditorProvider,
    readonly document: vscode.TextDocument,
    readonly panel: vscode.WebviewPanel,
    readonly store: ThreadStore,
  ) {
    this.disposables.push(
      panel.webview.onDidReceiveMessage((message: FromWebview) => this.receive(message)),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document === document && event.contentChanges.length > 0) {
          this.postText()
        }
      }),
      store.onDidChange(() => this.post({ type: 'threads', threads: [...store.threads] })),
    )
  }

  post(message: ToWebview): void {
    void this.panel.webview.postMessage(message)
  }

  /** Resolves once the editor's pending changes are in the document, or after a short wait. */
  flush(): Promise<void> {
    const id = ++this.flushId
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.flushWaiters.delete(id)
        resolve()
      }
      const timer = setTimeout(done, FLUSH_TIMEOUT)
      this.flushWaiters.set(id, done)
      this.post({ type: 'flush', id })
    })
  }

  debug(action: DebugAction): Promise<unknown> {
    const id = ++this.debugId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.debugWaiters.delete(id)
        reject(new Error(`The editor did not answer "${action.action}" in time`))
      }, DEBUG_TIMEOUT)
      this.debugWaiters.set(id, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      this.post({ type: 'debug', id, ...action })
    })
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose()
    }
  }

  private postText(ack?: number): void {
    const text = readText(this.document)
    this.history.set(this.document.version, text)
    this.post({ type: 'sync', text, version: this.document.version, ...(ack === undefined ? {} : { ack }) })
  }

  private receive(message: FromWebview): void {
    switch (message.type) {
      case 'ready': {
        const text = readText(this.document)
        this.history.set(this.document.version, text)
        this.post({
          type: 'init',
          sessionId: this.id,
          model: this.provider.modelName,
          text,
          version: this.document.version,
          threads: [...this.store.threads],
          resourceBase: this.panel.webview.asWebviewUri(vscode.Uri.joinPath(this.document.uri, '..')).toString(),
          debug: this.provider.debug,
        })
        this.markReady()
        break
      }
      case 'edit':
        this.queue = this.queue
          .then(() => this.applyEdit(message.id, message.text, message.baseVersion))
          .catch((error: unknown) => {
            void vscode.window.showErrorMessage(`Live Docs could not apply an edit: ${String(error)}`)
          })
        break
      case 'createThread': {
        const thread = this.store.create(message.anchor, this.provider.author(), message.body)
        if (message.askCopilot) {
          void this.provider.askCopilot(this.document, this.store, thread.id)
        }
        break
      }
      case 'reply':
        if (this.store.addComment(message.threadId, this.provider.author(), message.body) && message.askCopilot) {
          void this.provider.askCopilot(this.document, this.store, message.threadId)
        }
        break
      case 'askCopilot':
        void this.provider.askCopilot(this.document, this.store, message.threadId)
        break
      case 'cancel':
        this.provider.cancelCopilot(this.document, message.threadId)
        break
      case 'chooseModel':
        void vscode.commands.executeCommand('liveDocs.chooseModel')
        break
      case 'continueInChat':
        void this.provider.continueInChat(this.document, this.store, message.threadId, message.commentId)
        break
      case 'setResolved':
        this.store.setResolved(message.threadId, message.resolved)
        break
      case 'deleteThread':
        this.provider.cancelCopilot(this.document, message.threadId)
        this.store.delete(message.threadId)
        break
      case 'reanchor':
        this.store.setAnchors(message.anchors)
        break
      case 'openLink':
        void this.openLink(message.href)
        break
      case 'flushed':
        this.flushWaiters.get(message.id)?.()
        break
      case 'debugResult':
        this.debugWaiters.get(message.id)?.(message.result)
        this.debugWaiters.delete(message.id)
        break
    }
  }

  /**
   * Applies the editor's text to the document. If the document moved on since
   * the version the editor was working from, the two are merged first.
   */
  private async applyEdit(id: number, text: string, baseVersion: number): Promise<void> {
    for (const version of this.history.keys()) {
      if (version < baseVersion) {
        this.history.delete(version)
      }
    }
    try {
      await updateText(this.document, (current) => {
        if (baseVersion === this.document.version) {
          return text
        }
        const base = this.history.get(baseVersion)
        return base === undefined ? text : mergeText(base, text, current)
      })
    } finally {
      // The editor waits for this reply before it sends anything else.
      this.postText(id)
    }
  }

  private async openLink(href: string): Promise<void> {
    if (/^(?:https?|mailto):/i.test(href)) {
      await vscode.env.openExternal(vscode.Uri.parse(href))
      return
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      return
    }
    const file = href.split('#')[0]
    if (file) {
      const target = vscode.Uri.joinPath(this.document.uri, '..', decodeURIComponent(file))
      await vscode.commands.executeCommand('vscode.open', target)
    }
  }
}

export class LiveDocEditorProvider implements vscode.CustomTextEditorProvider {
  static readonly viewType = 'liveDocs.editor'

  private readonly sessions = new Set<EditorSession>()
  private readonly running = new Map<string, vscode.CancellationTokenSource>()
  private authorName = 'You'

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly stores: ThreadStores,
    private readonly agent: ThreadAgent,
  ) {
    void this.refreshModel()
  }

  /** Name of the model that answers comments, as last looked up. */
  modelName: string | null = null

  /** Looks up which model answers comments and tells every open editor. */
  async refreshModel(): Promise<void> {
    this.modelName = await this.agent.modelName()
    for (const session of this.sessions) {
      session.post({ type: 'model', name: this.modelName })
    }
  }

  get debug(): boolean {
    return this.context.extensionMode === vscode.ExtensionMode.Test
  }

  setAuthorName(name: string): void {
    this.authorName = name
  }

  author(): Author {
    return { kind: 'human', name: this.authorName }
  }

  async resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
    const store = await this.stores.get(document.uri)
    const roots = [
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview'),
      vscode.Uri.joinPath(document.uri, '..'),
      ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri),
    ]
    panel.webview.options = { enableScripts: true, localResourceRoots: roots }

    const session = new EditorSession(this, document, panel, store)
    this.sessions.add(session)
    panel.onDidDispose(() => {
      session.dispose()
      this.sessions.delete(session)
    })
    panel.webview.html = this.html(panel.webview)
  }

  /**
   * Holds a save until every editor showing the document has sent its latest
   * changes, so that saving straight after typing saves what was typed.
   */
  flushBeforeSave(event: vscode.TextDocumentWillSaveEvent): void {
    const sessions = [...this.sessions].filter((session) => session.document === event.document)
    if (sessions.length > 0) {
      event.waitUntil(Promise.all(sessions.map((session) => session.flush())))
    }
  }

  /**
   * Sends a command to a Live Docs editor: the one whose context menu invoked
   * it, when `argument` says so, and otherwise the active one.
   */
  sendCommand(command: EditorCommand, argument?: unknown): void {
    this.target(argument)?.post({ type: 'command', command })
  }

  activeDocument(): vscode.Uri | undefined {
    return this.target()?.document.uri
  }

  private target(argument?: unknown): EditorSession | undefined {
    const sessions = [...this.sessions]
    const id = (argument as { liveDocsSession?: unknown } | undefined)?.liveDocsSession
    return (
      sessions.find((session) => session.id === id) ??
      sessions.find((session) => session.panel.active) ??
      (sessions.length === 1 ? sessions[0] : undefined)
    )
  }

  private chatOpener: ChatOpener = openCopilotChat

  /** Replaces what opens the chat. Used by tests. */
  setChatOpener(opener: ChatOpener): void {
    this.chatOpener = opener
  }

  /** Starts a Copilot Chat from a thread, or from one of its comments, with the document attached. */
  async continueInChat(
    document: vscode.TextDocument,
    store: ThreadStore,
    threadId: string,
    commentId?: string,
  ): Promise<void> {
    const thread = store.find(threadId)
    if (!thread) {
      return
    }
    // Chat reads the document, so it must hold what the editor shows.
    await Promise.all([...this.sessions].filter((session) => session.document === document).map((session) => session.flush()))
    const source = readText(document)
    const prompt = buildHandoffPrompt({
      path: vscode.workspace.asRelativePath(document.uri),
      source,
      thread,
      passage: findAnchor(source, thread.anchor, { markdown: true }),
      ...(commentId === undefined ? {} : { commentId }),
    })
    if (prompt === null) {
      return
    }
    try {
      await this.chatOpener(prompt, document.uri)
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Live Docs could not open Copilot Chat: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /** Has Copilot answer a thread, streaming its reply to every editor showing the document. */
  async askCopilot(document: vscode.TextDocument, store: ThreadStore, threadId: string): Promise<void> {
    const key = `${document.uri.toString()}#${threadId}`
    if (this.running.has(key)) {
      return
    }
    const cancellation = new vscode.CancellationTokenSource()
    this.running.set(key, cancellation)
    const stream = (phase: 'start' | 'delta' | 'end' | 'error', text?: string) =>
      this.broadcast(document, { type: 'stream', threadId, phase, ...(text === undefined ? {} : { text }) })
    stream('start')
    try {
      const reply = await this.agent.respond(document, store, threadId, (delta) => stream('delta', delta), cancellation.token)
      store.addComment(threadId, COPILOT, reply.body, reply.edits.length > 0 ? { edits: reply.edits } : {})
      stream('end')
    } catch (error) {
      if (error instanceof AgentError) {
        stream('error', error.message)
      } else {
        stream('end')
      }
    } finally {
      this.running.delete(key)
      cancellation.dispose()
    }
  }

  cancelCopilot(document: vscode.TextDocument, threadId: string): void {
    this.running.get(`${document.uri.toString()}#${threadId}`)?.cancel()
  }

  /** The editor showing `uri`, once its webview has loaded. Used by tests. */
  async session(uri: vscode.Uri): Promise<EditorSession> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      for (const session of this.sessions) {
        if (session.document.uri.toString() === uri.toString()) {
          await session.ready
          return session
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`No Live Docs editor is open for ${uri.toString()}`)
  }

  private broadcast(document: vscode.TextDocument, message: ToWebview): void {
    for (const session of this.sessions) {
      if (session.document === document) {
        session.post(message)
      }
    }
  }

  private html(webview: vscode.Webview): string {
    const asset = (name: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', name)).toString()
    const nonce = randomBytes(16).toString('base64')
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} https: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ')
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${asset('codicon.css')}">
  <link rel="stylesheet" href="${asset('main.css')}">
  <title>Live Docs</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${asset('main.js')}"></script>
</body>
</html>`
  }
}
