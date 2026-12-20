import type { Node as PMNode } from '@tiptap/pm/model'
import { scanTasks, setTaskStates } from '../shared/tasks.ts'
import type { MarkdownCodec } from './codec.ts'

/** A run of source text and the editor nodes it produced. */
export interface Chunk {
  key: string
  body: string
  /**
   * Whitespace that follows the body. Null for blocks the editor inserted,
   * which get a standard separator.
   */
  trail: string | null
  nodes: readonly PMNode[]
  /** Identifies the parse that produced this chunk, and its place in it. */
  origin: object | null
  index: number
  last: boolean
}

export interface NodeChange {
  /** Range of child indexes to replace in the current document. */
  from: number
  to: number
  nodes: PMNode[]
}

const BLANK_LINE = /\n[ \t]*\n/

function sameNode(a: PMNode | undefined, b: PMNode | undefined): boolean {
  return a !== undefined && b !== undefined && (a === b || a.eq(b))
}

function withoutTaskState(node: PMNode): string {
  return JSON.stringify(node.toJSON(), (key, value: unknown) => (key === 'checked' ? undefined : value))
}

function taskStates(node: PMNode): boolean[] {
  const states: boolean[] = []
  node.descendants((child) => {
    if (child.type.name === 'taskItem') {
      states.push(child.attrs.checked === true)
    }
  })
  return states
}

/**
 * When the only difference between two nodes is which tasks are ticked, flips
 * just those characters in the source instead of rewriting the block.
 */
function patchTaskStates(body: string, before: PMNode, after: PMNode): string | null {
  const previous = taskStates(before)
  const next = taskStates(after)
  if (previous.length === 0 || previous.length !== next.length || withoutTaskState(before) !== withoutTaskState(after)) {
    return null
  }
  const markers = scanTasks(body)
  if (markers.length !== next.length || markers.some((marker, index) => marker.checked !== previous[index])) {
    return null
  }
  return setTaskStates(
    body,
    markers.flatMap((marker, index) => {
      const checked = next[index]
      return checked === undefined || checked === marker.checked ? [] : [{ offset: marker.offset, checked }]
    }),
  )
}

/**
 * Tracks which source text each top-level editor node came from. Blocks that
 * are untouched keep their exact source; only edited blocks are re-serialized.
 */
export class SourceMap {
  private constructor(
    private readonly codec: MarkdownCodec,
    readonly prefix: string,
    readonly chunks: readonly Chunk[],
    private readonly defs: string,
  ) {}

  static parse(codec: MarkdownCodec, source: string, reuse?: SourceMap): SourceMap {
    const { prefix, blocks, defs } = codec.split(source)
    const pool = new Map<string, Chunk[]>()
    if (reuse && reuse.defs === defs) {
      for (const chunk of reuse.chunks) {
        const bucket = pool.get(chunk.key)
        if (bucket) {
          bucket.push(chunk)
        } else {
          pool.set(chunk.key, [chunk])
        }
      }
    }
    const origin = {}
    const chunks = blocks.map((block, index): Chunk => {
      const key = `${block.raw ?? ''}\u0000${block.body}`
      const cached = pool.get(key)?.shift()
      return {
        key,
        body: block.body,
        trail: block.trail,
        nodes: cached ? cached.nodes : codec.parseBlock(block, defs),
        origin,
        index,
        last: index === blocks.length - 1,
      }
    })
    return new SourceMap(codec, prefix, chunks, defs)
  }

  /** Top-level nodes for the editor. A document always has at least one block. */
  nodes(): PMNode[] {
    const nodes = this.chunks.flatMap((chunk) => chunk.nodes)
    if (nodes.length === 0) {
      const paragraph = this.codec.schema.nodes.paragraph?.create()
      return paragraph ? [paragraph] : []
    }
    return nodes
  }

  /** A new map for an edited document, reusing source for every block that did not change. */
  rebase(doc: PMNode): SourceMap {
    const owners = this.chunks.flatMap((chunk) => chunk.nodes.map((node, offset) => ({ node, chunk, offset })))
    const next: PMNode[] = []
    doc.forEach((node) => next.push(node))

    // matched[i] is the index in `owners` of the unchanged node now at position i.
    const matched = new Array<number>(next.length).fill(-1)
    let head = 0
    while (head < next.length && head < owners.length && sameNode(next[head], owners[head]?.node)) {
      matched[head] = head
      head += 1
    }
    let tail = 0
    while (
      tail < next.length - head &&
      tail < owners.length - head &&
      sameNode(next[next.length - 1 - tail], owners[owners.length - 1 - tail]?.node)
    ) {
      matched[next.length - 1 - tail] = owners.length - 1 - tail
      tail += 1
    }
    const middleEnd = next.length - tail
    const ownersEnd = owners.length - tail
    let cursor = head
    for (let index = head; index < middleEnd; index += 1) {
      for (let candidate = cursor; candidate < ownersEnd; candidate += 1) {
        if (sameNode(next[index], owners[candidate]?.node)) {
          matched[index] = candidate
          cursor = candidate + 1
          break
        }
      }
    }

    // A run of changed nodes that took the place of an equally long run of old
    // nodes is an edit in place: each node keeps the position of the one it replaced.
    const replaces = new Array<number>(next.length).fill(-1)
    for (let index = 0; index < next.length; ) {
      if (matched[index] !== -1) {
        index += 1
        continue
      }
      let end = index
      while (end < next.length && matched[end] === -1) {
        end += 1
      }
      const left = index === 0 ? -1 : (matched[index - 1] ?? -1)
      const right = end === next.length ? owners.length : (matched[end] ?? owners.length)
      if (right - left - 1 === end - index) {
        for (let offset = 0; offset < end - index; offset += 1) {
          replaces[index + offset] = left + 1 + offset
        }
      }
      index = end
    }

    const chunks: Chunk[] = []
    let index = 0
    while (index < next.length) {
      const node = next[index]
      if (!node) {
        break
      }
      const owner = owners[matched[index] ?? -1]
      if (owner && owner.offset === 0) {
        const count = owner.chunk.nodes.length
        const start = matched[index] ?? -1
        let intact = true
        for (let offset = 1; offset < count; offset += 1) {
          intact &&= matched[index + offset] === start + offset
        }
        if (intact) {
          chunks.push(owner.chunk)
          index += count
          continue
        }
      }
      const replaced = owners[replaces[index] ?? -1]?.chunk
      chunks.push(this.editedChunk(node, replaced?.nodes.length === 1 ? replaced : undefined))
      index += 1
    }
    return new SourceMap(this.codec, this.prefix, chunks, this.defs)
  }

  private editedChunk(node: PMNode, replaced: Chunk | undefined): Chunk {
    const previous = replaced?.nodes[0]
    const patched = replaced && previous ? patchTaskStates(replaced.body, previous, node) : null
    if (replaced && patched !== null) {
      return { ...replaced, key: `\u0000${patched}`, body: patched, nodes: [node] }
    }
    const body = this.codec.serializeNode(node)
    const kind = node.type.name === 'rawBlock' ? String(node.attrs.kind) : ''
    const base = { key: `${kind}\u0000${body}`, body, nodes: [node] }
    if (!replaced || replaced.trail === null) {
      return { ...base, trail: null, origin: null, index: -1, last: false }
    }
    // A tight join to the next block is only safe for the original text.
    const trail = replaced.last || BLANK_LINE.test(replaced.trail) ? replaced.trail : '\n\n'
    return { ...base, trail, origin: replaced.origin, index: replaced.index, last: replaced.last }
  }

  toString(): string {
    const live = this.chunks.filter((chunk) => chunk.body !== '')
    let text = this.prefix
    live.forEach((chunk, position) => {
      const next = live[position + 1]
      text += chunk.body
      if (!next) {
        text += chunk.trail !== null && chunk.last ? chunk.trail : '\n'
      } else if (chunk.trail !== null && chunk.origin === next.origin && next.index === chunk.index + 1) {
        text += chunk.trail
      } else {
        text += chunk.trail !== null && BLANK_LINE.test(chunk.trail) ? chunk.trail : '\n\n'
      }
    })
    return text
  }
}

/**
 * Minimal replacements that turn one list of top-level nodes into another.
 * Changes are ordered last to first so they can be applied without remapping.
 */
export function diffNodes(current: readonly PMNode[], next: readonly PMNode[]): NodeChange[] {
  let head = 0
  while (head < current.length && head < next.length && sameNode(current[head], next[head])) {
    head += 1
  }
  let tail = 0
  while (
    tail < current.length - head &&
    tail < next.length - head &&
    sameNode(current[current.length - 1 - tail], next[next.length - 1 - tail])
  ) {
    tail += 1
  }
  const rows = current.length - head - tail
  const columns = next.length - head - tail
  if (rows === 0 && columns === 0) {
    return []
  }
  if (rows === 0 || columns === 0 || rows * columns > 250_000) {
    return [{ from: head, to: head + rows, nodes: next.slice(head, head + columns) }]
  }

  // Longest common subsequence over the part that differs.
  const width = columns + 1
  const lengths = new Uint32Array((rows + 1) * width)
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      lengths[row * width + column] = sameNode(current[head + row], next[head + column])
        ? (lengths[(row + 1) * width + column + 1] ?? 0) + 1
        : Math.max(lengths[(row + 1) * width + column] ?? 0, lengths[row * width + column + 1] ?? 0)
    }
  }
  const changes: NodeChange[] = []
  let row = 0
  let column = 0
  let open: NodeChange | null = null
  const flush = () => {
    if (open) {
      changes.unshift(open)
      open = null
    }
  }
  while (row < rows || column < columns) {
    if (row < rows && column < columns && sameNode(current[head + row], next[head + column])) {
      flush()
      row += 1
      column += 1
      continue
    }
    open ??= { from: head + row, to: head + row, nodes: [] }
    const skipCurrent =
      column >= columns ||
      (row < rows && (lengths[(row + 1) * width + column] ?? 0) >= (lengths[row * width + column + 1] ?? 0))
    if (skipCurrent) {
      open.to += 1
      row += 1
    } else {
      const node = next[head + column]
      if (node) {
        open.nodes.push(node)
      }
      column += 1
    }
  }
  flush()
  return changes
}
