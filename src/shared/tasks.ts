export interface TaskMarker {
  /** Zero-based line number. */
  line: number
  /** Offset of the state character between the brackets. */
  offset: number
  checked: boolean
  text: string
  /** Headings the task sits under, outermost first. */
  section: string[]
}

export interface TaskProgress {
  total: number
  done: number
}

const TASK_LINE = /^([ \t]*(?:>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[([ xX])\](?=[ \t]|$)[ \t]*(.*)$/
const FENCE = /^[ \t]*(?:>[ \t]?)*[ \t]*(`{3,}|~{3,})/
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/
const FRONT_MATTER = /^---[ \t]*\r?\n(?![ \t]*\r?\n)[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/

/** Finds GFM task list items in Markdown source, ignoring fenced code and front matter. */
export function scanTasks(source: string): TaskMarker[] {
  const tasks: TaskMarker[] = []
  const section: { depth: number; title: string }[] = []
  let fence: string | null = null
  let offset = FRONT_MATTER.exec(source)?.[0].length ?? 0
  let line = source.slice(0, offset).split('\n').length - 1

  while (offset <= source.length) {
    const newline = source.indexOf('\n', offset)
    const end = newline === -1 ? source.length : newline
    const text = source.slice(offset, end).replace(/\r$/, '')

    const fenceMatch = FENCE.exec(text)
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1]
      if (fence === null) {
        fence = marker
      } else if (marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null
      }
    } else if (fence === null) {
      const heading = HEADING.exec(text)
      const task = TASK_LINE.exec(text)
      if (heading?.[1]) {
        const depth = heading[1].length
        while (section.length > 0 && (section.at(-1)?.depth ?? 0) >= depth) {
          section.pop()
        }
        section.push({ depth, title: heading[2] ?? '' })
      } else if (task?.[1] !== undefined && task[2] !== undefined) {
        tasks.push({
          line,
          offset: offset + task[1].length + 1,
          checked: task[2] !== ' ',
          text: (task[3] ?? '').trim(),
          section: section.map((entry) => entry.title),
        })
      }
    }

    if (newline === -1) {
      break
    }
    offset = newline + 1
    line += 1
  }

  return tasks
}

export function taskProgress(tasks: readonly { checked: boolean }[]): TaskProgress {
  return { total: tasks.length, done: tasks.filter((task) => task.checked).length }
}

/** Rewrites only the state characters of the given tasks. */
export function setTaskStates(source: string, updates: readonly { offset: number; checked: boolean }[]): string {
  let result = source
  for (const update of updates) {
    result = result.slice(0, update.offset) + (update.checked ? 'x' : ' ') + result.slice(update.offset + 1)
  }
  return result
}
