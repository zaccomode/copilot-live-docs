import { createHash, randomUUID } from 'node:crypto'
import * as vscode from 'vscode'
import type { Anchor } from '../shared/anchor.ts'
import { parseThreadFile, serializeThreadFile, type Author, type Comment, type Thread } from '../shared/threads.ts'

const decoder = new TextDecoder()
const encoder = new TextEncoder()

const STORAGE_SETTING = 'comments.storage'

/** The folders VS Code gives the extension for its own data. */
export interface StorageRoots {
  /** For the open workspace. Undefined when no workspace is open. */
  workspace: vscode.Uri | undefined
  /** For this machine, whatever is open. */
  global: vscode.Uri
}

/**
 * Where a document's threads are kept. By default that is VS Code's own
 * storage, so nothing is added to the workspace. With `liveDocs.comments.storage`
 * set to `workspace` it is `.livedocs/threads` in the document's workspace
 * folder (or beside a document that is outside the workspace), where the
 * threads can be committed and shared.
 */
export function threadFileUri(document: vscode.Uri, roots: StorageRoots): vscode.Uri {
  const folder = vscode.workspace.getWorkspaceFolder(document)
  const name = document.path.slice(document.path.lastIndexOf('/') + 1)
  if (vscode.workspace.getConfiguration('liveDocs', document).get<string>(STORAGE_SETTING) === 'workspace') {
    if (folder) {
      const relative = document.path.slice(folder.uri.path.length).replace(/^\//, '')
      return vscode.Uri.joinPath(folder.uri, '.livedocs', 'threads', `${relative}.json`)
    }
    return vscode.Uri.joinPath(document, '..', `.${name}.threads.json`)
  }
  const id = createHash('sha256').update(document.toString()).digest('hex').slice(0, 16)
  return vscode.Uri.joinPath((folder && roots.workspace) || roots.global, 'threads', `${name}-${id}.json`)
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 10)}`
}

/** The comment threads of one document, persisted to their own file. */
export class ThreadStore {
  private threadList: Thread[] = []
  private written: string | null = null
  private pending: Promise<void> = Promise.resolve()
  private readonly changed = new vscode.EventEmitter<void>()
  readonly onDidChange = this.changed.event

  constructor(
    readonly document: vscode.Uri,
    private fileUri: vscode.Uri,
  ) {}

  get file(): vscode.Uri {
    return this.fileUri
  }

  /** Switches to the threads kept in another file. Nothing is moved between the two. */
  async relocate(file: vscode.Uri): Promise<void> {
    await this.pending
    if (file.toString() === this.fileUri.toString()) {
      return
    }
    const hadThreads = this.threadList.length > 0
    this.fileUri = file
    this.threadList = []
    this.written = null
    if (!(await this.load()) && hadThreads) {
      this.changed.fire()
    }
  }

  get threads(): readonly Thread[] {
    return this.threadList
  }

  find(threadId: string): Thread | undefined {
    return this.threadList.find((thread) => thread.id === threadId)
  }

  /** Reads the file. Returns true when the threads changed. */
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

/** One store per document, kept in step with the thread files on disk. */
export class ThreadStores implements vscode.Disposable {
  private readonly stores = new Map<string, ThreadStore>()
  private readonly disposables: vscode.Disposable[] = []

  constructor(private readonly roots: StorageRoots) {
    this.watch('**/{.livedocs/threads/**/*.json,.*.threads.json}')
    for (const root of [roots.workspace, roots.global]) {
      if (root) {
        void this.watchStorage(vscode.Uri.joinPath(root, 'threads'))
      }
    }
    this.disposables.push(
      vscode.workspace.onDidRenameFiles((event) => void this.moveThreadFiles(event.files)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`liveDocs.${STORAGE_SETTING}`)) {
          for (const store of this.stores.values()) {
            void store.relocate(this.fileFor(store.document))
          }
        }
      }),
    )
  }

  /** The file that holds a document's threads. */
  fileFor(document: vscode.Uri): vscode.Uri {
    return threadFileUri(document, this.roots)
  }

  async get(document: vscode.Uri): Promise<ThreadStore> {
    const key = document.toString()
    let store = this.stores.get(key)
    if (!store) {
      store = new ThreadStore(document, this.fileFor(document))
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

  /** Reloads a store when its file is changed by something else, such as git or another window. */
  private watch(pattern: vscode.GlobPattern): void {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern)
    const reload = (file: vscode.Uri) => {
      for (const store of this.stores.values()) {
        if (store.file.toString() === file.toString()) {
          void store.load()
        }
      }
    }
    this.disposables.push(watcher, watcher.onDidChange(reload), watcher.onDidCreate(reload), watcher.onDidDelete(reload))
  }

  private async watchStorage(folder: vscode.Uri): Promise<void> {
    try {
      // A folder has to exist to be watched.
      await vscode.workspace.fs.createDirectory(folder)
      this.watch(new vscode.RelativePattern(folder, '*.json'))
    } catch {
      // Without the watcher, threads are still read when a document is opened.
    }
  }

  private async moveThreadFiles(files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]): Promise<void> {
    for (const { oldUri, newUri } of files) {
      const existing = this.stores.get(oldUri.toString())
      await existing?.flushed()
      const from = this.fileFor(oldUri)
      const to = this.fileFor(newUri)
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
