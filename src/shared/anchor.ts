/**
 * A quote-based position in a document: the quoted text plus a little of the
 * text on either side to tell repeated quotes apart. Anchors survive edits
 * elsewhere in the document and work on both rendered text and Markdown source.
 */
export interface Anchor {
  exact: string
  prefix: string
  suffix: string
}

export interface TextRange {
  start: number
  end: number
}

export interface FindOptions {
  /** The haystack is Markdown source rather than rendered text. */
  markdown?: boolean
  /** Preferred position when the quote occurs more than once. */
  hint?: number
}

const CONTEXT_LENGTH = 48
const FALLBACK_CONTEXT = 24
const MIN_FALLBACK_CONTEXT = 6
const DROPPED = new Set('*_~`|\\[]#>-+='.split(''))

const MARKDOWN_NOISE: RegExp[] = [
  /^---[ \t]*\n(?![ \t]*\n)[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/g,
  /<!--[\s\S]*?-->/g,
  /^[ \t]*(?:>[ \t]?)*[ \t]*(?:```|~~~).*$/gm,
  /^[ \t]*(?:>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\](?=[ \t]|$))?/gm,
  /^[ \t|:-]*-[ \t|:-]*$/gm,
  /\]\((?:[^()\s]|\([^()\s]*\))*(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/g,
  /\]\[[^\]\n]*\]/g,
]

interface Squeezed {
  text: string
  /** Index in the original string of each kept character. */
  map: number[]
}

/**
 * Reduces text to the characters that are the same in rendered text and in
 * Markdown source, so a quote taken from one can be found in the other.
 */
function squeeze(input: string, markdown: boolean): Squeezed {
  const skip = markdown ? noiseMask(input) : new Uint8Array(input.length)
  let text = ''
  const map: number[] = []
  for (let index = 0; index < input.length; index += 1) {
    const char = input.charAt(index)
    if (skip[index] === 1 || DROPPED.has(char) || /\s/.test(char)) {
      continue
    }
    text += char
    map.push(index)
  }
  return { text, map }
}

function squeezeText(input: string): string {
  return squeeze(input, false).text
}

function commonSuffixLength(a: string, b: string): number {
  let length = 0
  while (length < a.length && length < b.length && a.charAt(a.length - 1 - length) === b.charAt(b.length - 1 - length)) {
    length += 1
  }
  return length
}

function commonPrefixLength(a: string, b: string): number {
  let length = 0
  while (length < a.length && length < b.length && a.charAt(length) === b.charAt(length)) {
    length += 1
  }
  return length
}

function occurrences(haystack: string, needle: string, limit = 500): number[] {
  const found: number[] = []
  if (needle.length === 0) {
    return found
  }
  let index = haystack.indexOf(needle)
  while (index !== -1 && found.length < limit) {
    found.push(index)
    index = haystack.indexOf(needle, index + 1)
  }
  return found
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ')
}

function noiseMask(input: string): Uint8Array {
  const skip = new Uint8Array(input.length)
  for (const pattern of MARKDOWN_NOISE) {
    pattern.lastIndex = 0
    for (const match of input.matchAll(pattern)) {
      skip.fill(1, match.index, match.index + match[0].length)
    }
  }
  return skip
}

/**
 * Describes the range `start`..`end` of `text` as an anchor. With `markdown`
 * set, syntax that never appears in rendered text (link targets, list markers)
 * is left out so the anchor can also be found in the editor.
 */
export function makeAnchor(text: string, start: number, end: number, markdown = false): Anchor {
  const skip = markdown ? noiseMask(text) : null
  const slice = (from: number, to: number) => {
    let result = ''
    for (let index = Math.max(0, from); index < Math.min(text.length, to); index += 1) {
      if (skip?.[index] !== 1) {
        result += text.charAt(index)
      }
    }
    return collapse(result)
  }
  return {
    exact: slice(start, end).trim(),
    prefix: slice(start - CONTEXT_LENGTH, start),
    suffix: slice(end, end + CONTEXT_LENGTH),
  }
}

/** Locates an anchor in `haystack`, or returns null when its text is gone. */
export function findAnchor(haystack: string, anchor: Anchor, options: FindOptions = {}): TextRange | null {
  const source = squeeze(haystack, options.markdown ?? false)
  const exact = squeezeText(anchor.exact)
  const prefix = squeezeText(anchor.prefix)
  const suffix = squeezeText(anchor.suffix)
  const toRange = (start: number, end: number): TextRange | null => {
    const first = source.map[start]
    const last = source.map[end - 1]
    return first === undefined || last === undefined ? null : { start: first, end: last + 1 }
  }

  let best: { index: number; score: number; distance: number } | null = null
  for (const index of occurrences(source.text, exact)) {
    const score =
      commonSuffixLength(source.text.slice(Math.max(0, index - prefix.length), index), prefix) +
      commonPrefixLength(source.text.slice(index + exact.length, index + exact.length + suffix.length), suffix)
    const distance = options.hint === undefined ? index : Math.abs((source.map[index] ?? 0) - options.hint)
    if (best === null || score > best.score || (score === best.score && distance < best.distance)) {
      best = { index, score, distance }
    }
  }
  if (best !== null) {
    return toRange(best.index, best.index + exact.length)
  }

  // The quote itself changed: fall back to the text between its surroundings.
  const before = prefix.slice(-FALLBACK_CONTEXT)
  const after = suffix.slice(0, FALLBACK_CONTEXT)
  const startsAtTop = anchor.prefix.length < CONTEXT_LENGTH
  const endsAtBottom = anchor.suffix.length < CONTEXT_LENGTH
  if (
    (before.length < MIN_FALLBACK_CONTEXT && !(startsAtTop && before.length === prefix.length)) ||
    (after.length < MIN_FALLBACK_CONTEXT && !(endsAtBottom && after.length === suffix.length))
  ) {
    return null
  }
  const starts = before.length === 0 ? [0] : occurrences(source.text, before).map((index) => index + before.length)
  const maxGap = Math.max(exact.length * 3, 80)
  let fallback: { start: number; end: number; delta: number } | null = null
  for (const start of starts) {
    const end = after.length === 0 ? source.text.length : source.text.indexOf(after, start)
    if (end === -1 || end <= start || end - start > maxGap) {
      continue
    }
    const delta = Math.abs(end - start - exact.length)
    if (fallback === null || delta < fallback.delta) {
      fallback = { start, end, delta }
    }
  }
  return fallback === null ? null : toRange(fallback.start, fallback.end)
}

export function sameAnchor(a: Anchor, b: Anchor): boolean {
  return a.exact === b.exact && a.prefix === b.prefix && a.suffix === b.suffix
}

/** Whether two pieces of text are the same quote, ignoring spacing and Markdown syntax. */
export function sameQuote(a: string, b: string): boolean {
  return squeezeText(a) === squeezeText(b)
}
