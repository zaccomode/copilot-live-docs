import type { Anchor } from './anchor.ts'
import type { Thread } from './threads.ts'

export type EditorCommand = 'comment' | 'toggleComments'

export type DebugAction =
  | { action: 'state' }
  | { action: 'insertText'; text: string; before?: string }
  | { action: 'toggleTask'; index: number }
  | { action: 'comment'; quote: string; body: string; askCopilot: boolean }
  | { action: 'click'; selector: string }

export type ToWebview =
  | {
      type: 'init'
      /** Identifies this editor tab in commands invoked from its context menu. */
      sessionId: string
      text: string
      version: number
      threads: Thread[]
      /** Webview URI of the document's folder, for relative images. */
      resourceBase: string
      /** Name of the model that answers comments, when one is available. */
      model: string | null
      debug: boolean
    }
  /** The document's text. `ack` is set on the reply to the edit with that id. */
  | { type: 'sync'; text: string; version: number; ack?: number }
  | { type: 'threads'; threads: Thread[] }
  | { type: 'model'; name: string | null }
  | { type: 'stream'; threadId: string; phase: 'start' | 'delta' | 'end' | 'error'; text?: string }
  | { type: 'command'; command: EditorCommand }
  /** Asks the editor to send any pending changes now, before the document is saved. */
  | { type: 'flush'; id: number }
  | ({ type: 'debug'; id: number } & DebugAction)

export type FromWebview =
  | { type: 'ready' }
  /** The editor's text, derived from the document at `baseVersion`. */
  | { type: 'edit'; id: number; text: string; baseVersion: number }
  | { type: 'createThread'; anchor: Anchor; body: string; askCopilot: boolean }
  | { type: 'reply'; threadId: string; body: string; askCopilot: boolean }
  | { type: 'setResolved'; threadId: string; resolved: boolean }
  | { type: 'deleteThread'; threadId: string }
  | { type: 'reanchor'; anchors: { threadId: string; anchor: Anchor }[] }
  | { type: 'askCopilot'; threadId: string }
  | { type: 'cancel'; threadId: string }
  | { type: 'chooseModel' }
  /** Start a Copilot Chat from the thread, or from one of its comments. */
  | { type: 'continueInChat'; threadId: string; commentId?: string }
  | { type: 'openLink'; href: string }
  /** Every change up to the `flush` with this id is in the document. */
  | { type: 'flushed'; id: number }
  | { type: 'debugResult'; id: number; result: unknown }

export interface DebugState {
  markdown: string
  tasks: { total: number; done: number }
  /** Each thread as the editor shows it: the passage it is on (null when detached) and its comment count. */
  threads: { id: string; text: string | null; comments: number }[]
}
