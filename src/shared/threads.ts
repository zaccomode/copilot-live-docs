import type { Anchor } from './anchor.ts'

export interface Author {
  kind: 'human' | 'copilot'
  name: string
}

/** A change Copilot made to the document while answering a comment. */
export interface AppliedEdit {
  before: string
  after: string
}

export interface Comment {
  id: string
  author: Author
  body: string
  createdAt: string
  edits?: AppliedEdit[]
}

export interface Thread {
  id: string
  anchor: Anchor
  status: 'open' | 'resolved'
  createdAt: string
  comments: Comment[]
}

export interface ThreadFile {
  version: 1
  threads: Thread[]
}

export function parseThreadFile(json: string): Thread[] {
  const data = JSON.parse(json) as Partial<ThreadFile>
  if (!Array.isArray(data.threads)) {
    return []
  }
  return data.threads.filter(
    (thread) =>
      typeof thread?.id === 'string' &&
      typeof thread.anchor?.exact === 'string' &&
      typeof thread.anchor.prefix === 'string' &&
      typeof thread.anchor.suffix === 'string' &&
      Array.isArray(thread.comments),
  )
}

export function serializeThreadFile(threads: readonly Thread[]): string {
  const file: ThreadFile = { version: 1, threads: [...threads] }
  return `${JSON.stringify(file, null, 2)}\n`
}
