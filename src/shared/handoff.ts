import type { TextRange } from './anchor.ts'
import type { Thread } from './threads.ts'

const MAX_PASSAGE_LENGTH = 1200

export interface HandoffInput {
  path: string
  source: string
  thread: Thread
  /** Where the thread's passage is in `source`, when it still exists. */
  passage: TextRange | null
  /** Hand over only this comment instead of the whole thread. */
  commentId?: string
}

function blockquote(text: string): string {
  const shown = text.length > MAX_PASSAGE_LENGTH ? `${text.slice(0, MAX_PASSAGE_LENGTH).trimEnd()} …` : text
  return shown
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
}

/**
 * The message that starts a Copilot Chat from a comment thread, or from one
 * of its comments. It is shown to the user before it is sent, so it reads as
 * something they would write. Returns null when the comment does not exist.
 */
export function buildHandoffPrompt({ path, source, thread, passage, commentId }: HandoffInput): string | null {
  const comments = commentId === undefined ? thread.comments : thread.comments.filter((comment) => comment.id === commentId)
  if (comments.length === 0) {
    return null
  }
  const single = comments.length === 1
  const subject = single ? 'comment' : 'thread'
  const where = passage
    ? [
        `The ${subject} is on this passage, line ${source.slice(0, passage.start).split('\n').length} of the document:`,
        '',
        blockquote(source.slice(passage.start, passage.end)),
      ]
    : [
        `The ${subject} was on a passage that is no longer in the document. It read:`,
        '',
        blockquote(thread.anchor.exact),
      ]

  return [
    single
      ? `Pick up this comment on \`${path}\` (attached). Respond to it, making any changes it asks for.`
      : `Pick up this comment thread on \`${path}\` (attached). Respond to the latest comment, making any changes it asks for.`,
    '',
    ...where,
    '',
    comments.map((comment) => `**${comment.author.name}:** ${comment.body}`).join('\n\n'),
    '',
    `When you have dealt with it, post a short reply to the thread with the \`liveDocs_replyToThread\` tool (thread id \`${thread.id}\`) so the outcome is recorded beside the passage.`,
  ].join('\n')
}
