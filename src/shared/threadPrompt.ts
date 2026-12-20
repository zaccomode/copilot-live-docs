import type { TextRange } from './anchor.ts'
import type { Thread } from './threads.ts'

const FULL_DOCUMENT_LIMIT = 100_000
const EXCERPT_RADIUS = 20_000

export interface PromptInput {
  path: string
  source: string
  thread: Thread
  /** Where the thread's passage is in `source`, when it still exists. */
  passage: TextRange | null
}

function lineNumber(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length
}

function excerpt(source: string, passage: TextRange | null): { text: string; partial: boolean } {
  if (source.length <= FULL_DOCUMENT_LIMIT) {
    return { text: source, partial: false }
  }
  const centre = passage ? Math.floor((passage.start + passage.end) / 2) : 0
  const from = source.lastIndexOf('\n', Math.max(0, centre - EXCERPT_RADIUS)) + 1
  const end = source.indexOf('\n', Math.min(source.length, centre + EXCERPT_RADIUS))
  return { text: source.slice(from, end === -1 ? source.length : end), partial: true }
}

/** The instructions and context Copilot gets when asked to answer a comment thread. */
export function buildThreadPrompt({ path, source, thread, passage }: PromptInput): string {
  const shown = excerpt(source, passage)
  const comments = thread.comments
    .map((comment) => `<comment author="${comment.author.name}">\n${comment.body}\n</comment>`)
    .join('\n')
  const where = passage
    ? [
        `The thread is attached to this passage, on line ${lineNumber(source, passage.start)} of the document:`,
        '<passage>',
        source.slice(passage.start, passage.end),
        '</passage>',
      ]
    : [
        'The passage this thread was attached to is no longer in the document. It used to read:',
        '<passage>',
        thread.anchor.exact,
        '</passage>',
      ]

  return [
    'You are GitHub Copilot, answering a comment thread attached to a passage of a Markdown document that someone is working on in VS Code. Your reply appears as a comment in the margin next to that passage.',
    '',
    'How to respond:',
    '- Respond to the most recent comment in the thread. Earlier comments are context.',
    '- Keep it short and direct: this is a margin comment, not a chat message. Lead with the answer. No greeting, and do not restate the question.',
    '- If the comment asks for a change to the document, make it with the edit_document tool, then reply with one sentence saying what you changed. Do not repeat the new text in your reply.',
    '- Change only what was asked for, and only the passage the thread is attached to unless the comment clearly asks for more. Match the style and Markdown conventions the document already uses.',
    '- If the comment is a question, answer it from the document and what you know, without editing anything.',
    '- If you cannot tell what is being asked, ask one clarifying question instead of guessing.',
    '',
    `The document is \`${path}\`.${
      shown.partial
        ? ' It is long, so only the part around the passage is shown, and edit_document can only change text that is shown.'
        : ''
    }`,
    '<document>',
    shown.text,
    '</document>',
    '',
    ...where,
    '',
    '<thread>',
    comments,
    '</thread>',
  ].join('\n')
}

export interface LocatedEdit {
  start: number
  end: number
  text: string
}

/**
 * Finds the text an edit should replace. When it occurs more than once the
 * occurrence closest to `near` is used. Returns null when it does not occur.
 */
export function locateEdit(source: string, oldText: string, newText: string, near = 0): LocatedEdit | null {
  const attempts: [string, string][] = [
    [oldText, newText],
    // Models often add or drop surrounding blank space when quoting.
    [oldText.trim(), newText.trim()],
  ]
  for (const [search, replacement] of attempts) {
    if (search.length === 0) {
      continue
    }
    let best = -1
    for (let index = source.indexOf(search); index !== -1; index = source.indexOf(search, index + 1)) {
      if (best === -1 || Math.abs(index - near) < Math.abs(best - near)) {
        best = index
      }
    }
    if (best !== -1) {
      return { start: best, end: best + search.length, text: replacement }
    }
  }
  return null
}

/**
 * Where a thread's passage ends up after an edit that overlaps it, so the
 * thread follows the rewritten text. Null when the edit is elsewhere.
 */
export function followEdit(passage: TextRange, edit: LocatedEdit): TextRange | null {
  if (edit.end <= passage.start || edit.start >= passage.end) {
    return null
  }
  const start = Math.min(passage.start, edit.start)
  const end = Math.max(passage.end, edit.end) + edit.text.length - (edit.end - edit.start)
  return end > start ? { start, end } : null
}
