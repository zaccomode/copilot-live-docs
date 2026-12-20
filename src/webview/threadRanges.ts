import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { TextRange } from '../shared/anchor.ts'

export const DRAFT_ID = '__draft'

/** A thread's place in the document, kept up to date as the document is edited. */
export interface TrackedRange {
  id: string
  from: number
  to: number
  /** Resolved threads are only highlighted while selected. */
  muted: boolean
}

interface ThreadState {
  ranges: TrackedRange[]
  active: string | null
}

export interface ThreadMeta {
  ranges?: TrackedRange[]
  active?: string | null
}

export const threadKey = new PluginKey<ThreadState>('liveDocsThreads')

/** `onClick` gets the thread under a click in the document, or null when there is none. */
export function threadPlugin(onClick: (threadId: string | null) => void): Plugin<ThreadState> {
  return new Plugin<ThreadState>({
    key: threadKey,
    state: {
      init: () => ({ ranges: [], active: null }),
      apply(transaction, value) {
        const meta = transaction.getMeta(threadKey) as ThreadMeta | undefined
        let ranges = meta?.ranges ?? value.ranges
        if (!meta?.ranges && transaction.docChanged) {
          ranges = ranges.map((range) => ({
            ...range,
            from: transaction.mapping.map(range.from, 1),
            to: transaction.mapping.map(range.to, -1),
          }))
        }
        const active = meta && 'active' in meta ? (meta.active ?? null) : value.active
        return ranges === value.ranges && active === value.active ? value : { ranges, active }
      },
    },
    props: {
      decorations(state) {
        const value = threadKey.getState(state)
        if (!value) {
          return null
        }
        const decorations = value.ranges
          .filter((range) => range.from < range.to && (!range.muted || range.id === value.active))
          .map((range) =>
            Decoration.inline(range.from, range.to, {
              class: range.id === value.active ? 'ld-thread ld-thread-active' : 'ld-thread',
              'data-thread-id': range.id,
            }),
          )
        return DecorationSet.create(state.doc, decorations)
      },
      handleClick(view, position) {
        const value = threadKey.getState(view.state)
        const hit = value?.ranges
          .filter((range) => range.id !== DRAFT_ID && range.from <= position && position <= range.to && range.from < range.to)
          .filter((range) => !range.muted || range.id === value.active)
          .sort((a, b) => a.to - a.from - (b.to - b.from))[0]
        onClick(hit?.id ?? null)
        return false
      },
    },
  })
}

/** The document's text with one line per block, and the document position of each character. */
export interface DocText {
  text: string
  positions: number[]
}

export function docText(doc: PMNode): DocText {
  const parts: string[] = []
  const positions: number[] = []
  let endsWithBreak = true
  doc.descendants((node, position) => {
    if (node.isText && node.text) {
      parts.push(node.text)
      for (let index = 0; index < node.text.length; index += 1) {
        positions.push(position + index)
      }
      endsWithBreak = false
    } else if ((node.isBlock || node.type.name === 'hardBreak') && !endsWithBreak) {
      parts.push('\n')
      positions.push(position)
      endsWithBreak = true
    }
    return true
  })
  return { text: parts.join(''), positions }
}

function lowerBound(values: number[], target: number): number {
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = (low + high) >> 1
    if ((values[middle] ?? 0) < target) {
      low = middle + 1
    } else {
      high = middle
    }
  }
  return low
}

export function toTextRange(text: DocText, from: number, to: number): TextRange {
  return { start: lowerBound(text.positions, from), end: lowerBound(text.positions, to) }
}

export function toPositions(text: DocText, range: TextRange): { from: number; to: number } | null {
  const from = text.positions[range.start]
  const last = text.positions[range.end - 1]
  return from === undefined || last === undefined || last < from ? null : { from, to: last + 1 }
}
