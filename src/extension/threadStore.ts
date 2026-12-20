import { randomUUID } from 'node:crypto'
import * as vscode from 'vscode'
import type { Anchor } from '../shared/anchor.ts'
import { parseThreadFile, serializeThreadFile, type Author, type Comment, type Thread } from '../shared/threads.ts'

const decoder = new TextDecoder()
const encoder = new TextEncoder()

/**
 * Where a document's threads are kept: under `.livedocs/threads` in its
 * workspace folder, or beside the file when it is outside the workspace.
 */
export function threadFileUri(document: vscode.Uri): vscode.Uri {
  const folder = vscode.workspace.getWorkspaceFolder(document)
  if (folder) {
    const relative = document.path.slice(folder.uri.path.length).replace(/^\//, '')
    return vscode.Uri.joinPath(folder.uri, '.livedocs', 'threads', `${relative}.json`)
  }
  const name = document.path.slice(document.path.lastIndexOf('/') + 1)
  return vscode.Uri.joinPath(document, '..', `.${name}.threads.json`)
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 10)}`
}

/** The comment threads of one document, persisted to its sidecar file. */
export class ThreadStore {
  private threadList: Thread[] = []
  private written: string | null = null
  private pending: Promise<void> = Promise.resolve()
  private readonly changed = new vscode.EventEmitter<void>()
  readonly onDidChange = this.changed.event

  constructor(
    readonly document: vscode.Uri,
    readonly file: vscode.Uri,
  ) {}

  get threads(): readonly Thread[] {
    return this.threadList
  }

  find(threadId: string): Thread | undefined {
    return this.threadList.find((thread) => thread.id === threadId)
  }

  /** Reads the sidecar file. Returns true when the threads changed. */
  async load(): Promise<boolean> {
    let content: string
    try {
      content = decoder.decode(await vscode.workspace.fs.readFile(this.file))
    } catch {
      content = ''
    }
    if (content === (this.written ?? '')) {
      return false
    }
    try {
      this.threadList = content ? parseThreadFile(content) : []
    } catch {
      // Leave a file we cannot read alone rather than overwrite it with nothing.
      return false
    }
    this.written = content
    this.changed.fire()
    return true
  }

  create(anchor: Anchor, author: Author, body: string): Thread {
    const createdAt = new Date().toISOString()
    const thread: Thread = {
      id: newId('t'),
      anchor,
      status: 'open',
      createdAt,
      comments: [{ id: newId('c'), author, body, createdAt }],
    }
    this.commit([...this.threadList, thread])
    return thread
  }

  addComment(threadId: string, author: Author, body: string, extra: Partial<Comment> = {}): Comment | undefined {
    if (!this.find(threadId)) {
      return undefined
    }
    const comment: Comment = { id: newId('c'), author, body, createdAt: new Date().toISOString(), ...extra }
    this.update(threadId, (thread) => ({ ...thread, comments: [...thread.comments, comment] }))
    return comment
  }

  setResolved(threadId: string, resolved: boolean): boolean {
    return this.update(threadId, (thread) => ({ ...thread, status: resolved ? 'resolved' : 'open' }))
  }

  setAnchors(anchors: readonly { threadId: string; anchor: Anchor }[]): void {
    const byId = new Map(anchors.map((entry) => [entry.threadId, entry.anchor]))
    if (this.threadList.some((thread) => byId.has(thread.id))) {
      this.commit(this.threadList.map((thread) => ({ ...thread, anchor: byId.get(thread.id) ?? thread.anchor })))
    }
  }

  delete(threadId: string): boolean {
    if (!this.find(threadId)) {
      return false
    }
    this.commit(this.threadList.filter((thread) => thread.id !== threadId))
    return true
  }

  /** Resolves once every change so far is on disk. */
  flushed(): Promise<void> {
    return this.pending
  }

  dispose(): void {
    this.changed.dispose()
  }

  private update(threadId: string, change: (thread: Thread) => Thread): boolean {
    if (!this.find(threadId)) {
      return false
    }
    this.commit(this.threadList.map((thread) => (thread.id === threadId ? change(thread) : thread)))
    return true
  }

  private commit(threads: Thread[]): void {
    this.threadList = threads
    this.changed.fire()
    this.pending = this.pending.then(() => this.write()).catch((error: unknown) => {
      void vscode.window.showErrorMessage(`Live Docs could not save comments: ${String(error)}`)
    })
  }

  private async write(): Promise<void> {
    const content = this.threadList.length > 0 ? serializeThreadFile(this.threadList) : ''
    if (content === (this.written ?? '')) {
      return
    }
    this.written = content
    if (content === '') {
      try {
        await vscode.workspace.fs.delete(this.file)
      } catch {
        // Already gone.
      }
      return
    }
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(this.file, '..'))
    await vscode.workspace.fs.writeFile(this.file, encoder.encode(content))
  }
}

/** One store per document, kept in step with the sidecar files on disk. */
export class ThreadStores implements vscode.Disposable {
  private readonly stores = new Map<string, ThreadStore>()
  private readonly disposables: vscode.Disposable[] = []

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**/{.livedocs/threads/**/*.json,.*.threads.json}')
    const reload = (file: vscode.Uri) => {
      for (const store of this.stores.values()) {
        if (store.file.toString() === file.toString()) {
          void store.load()
        }
      }
    }
    this.disposables.push(
      watcher,
      watcher.onDidChange(reload),
      watcher.onDidCreate(reload),
      watcher.onDidDelete(reload),
      vscode.workspace.onDidRenameFiles((event) => void this.moveThreadFiles(event.files)),
    )
  }

  async get(document: vscode.Uri): Promise<ThreadStore> {
    const key = document.toString()
    let store = this.stores.get(key)
    if (!store) {
      store = new ThreadStore(document, threadFileUri(document))
      this.stores.set(key, store)
      await store.load()
    }
    return store
  }

  dispose(): void {
    for (const store of this.stores.values()) {
      store.dispose()
    }
    this.stores.clear()
    for (const disposable of this.disposables) {
      disposable.dispose()
    }
  }

  private async moveThreadFiles(files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]): Promise<void> {
    for (const { oldUri, newUri } of files) {
      const existing = this.stores.get(oldUri.toString())
      await existing?.flushed()
      const from = threadFileUri(oldUri)
      const to = threadFileUri(newUri)
      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(to, '..'))
        await vscode.workspace.fs.rename(from, to, { overwrite: false })
      } catch {
        // No threads for this file, or the destination already has some.
      }
      if (existing) {
        existing.dispose()
        this.stores.delete(oldUri.toString())
      }
    }
  }
}
