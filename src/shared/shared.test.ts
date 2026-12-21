import { describe, expect, it } from 'vitest'
import { findAnchor, makeAnchor } from './anchor.ts'
import { buildHandoffPrompt } from './handoff.ts'
import { mergeText } from './merge.ts'
import { scanTasks, setTaskStates, taskProgress } from './tasks.ts'
import { computePatch } from './textPatch.ts'

describe('tasks', () => {
  const source = [
    '---',
    'tasks: "- [ ] not a task"',
    '---',
    '# Plan',
    '- [ ] one',
    '## Build',
    '1. [x] two',
    '   * [X] three',
    '```',
    '- [ ] in code',
    '```',
    '> - [ ] quoted',
    '- [] not a task',
    '# Later',
    '- [ ]',
  ].join('\n')

  it('finds tasks with their section and ignores code and front matter', () => {
    const tasks = scanTasks(source)
    expect(tasks.map((task) => [task.line + 1, task.checked, task.text, task.section.join(' > ')])).toEqual([
      [5, false, 'one', 'Plan'],
      [7, true, 'two', 'Plan > Build'],
      [8, true, 'three', 'Plan > Build'],
      [12, false, 'quoted', 'Plan > Build'],
      [15, false, '', 'Later'],
    ])
    expect(taskProgress(tasks)).toEqual({ total: 5, done: 2 })
  })

  it('changes only the state characters', () => {
    const tasks = scanTasks(source)
    const updated = setTaskStates(source, [
      { offset: tasks[0]?.offset ?? -1, checked: true },
      { offset: tasks[1]?.offset ?? -1, checked: false },
    ])
    expect(updated).toBe(source.replace('- [ ] one', '- [x] one').replace('1. [x] two', '1. [ ] two'))
  })
})

describe('anchors', () => {
  const rendered = 'Release plan\nShip the new API by March.\nShip the docs later.\nDone'
  const markdown = '# Release plan\n\n- [ ] Ship the **new** [API](https://example.com/a_b) by March.\n- [x] Ship the docs later.\n\nDone\n'

  it('finds a quote in rendered text and in the Markdown it came from', () => {
    const start = rendered.indexOf('new API')
    const anchor = makeAnchor(rendered, start, start + 'new API'.length)
    expect(findAnchor(rendered, anchor)).toEqual({ start, end: start + 7 })
    const range = findAnchor(markdown, anchor, { markdown: true })
    expect(markdown.slice(range?.start, range?.end)).toBe('new** [API')
  })

  it('finds a quote that spans blocks', () => {
    const start = rendered.indexOf('March')
    const anchor = makeAnchor(rendered, start, rendered.indexOf(' the docs'))
    expect(anchor.exact).toBe('March. Ship')
    const range = findAnchor(markdown, anchor, { markdown: true })
    expect(markdown.slice(range?.start, range?.end)).toBe('March.\n- [x] Ship')
  })

  it('uses the surrounding text to tell repeated quotes apart', () => {
    const second = rendered.lastIndexOf('Ship the')
    const anchor = makeAnchor(rendered, second, second + 'Ship the'.length)
    expect(findAnchor(rendered, anchor)).toEqual({ start: second, end: second + 8 })
    expect(findAnchor(`Intro. ${rendered}`, anchor)?.start).toBe(second + 7)
  })

  it('follows a quote whose wording changed but whose surroundings did not', () => {
    const start = rendered.indexOf('new API')
    const anchor = makeAnchor(rendered, start, start + 'new API'.length)
    const edited = rendered.replace('new API', 'second version of the API')
    const range = findAnchor(edited, anchor)
    expect(edited.slice(range?.start, range?.end)).toBe('second version of the API')
  })

  it('reports a quote as gone when it and its surroundings were removed', () => {
    const start = rendered.indexOf('new API')
    const anchor = makeAnchor(rendered, start, start + 'new API'.length)
    expect(findAnchor('Release plan\nSomething else entirely.\nDone', anchor)).toBeNull()
    expect(findAnchor(rendered.replace('new API ', ''), anchor)).toBeNull()
  })
})

describe('merge', () => {
  const base = 'a\nb\nc\nd\n'

  it('combines edits to different lines', () => {
    expect(mergeText(base, 'a!\nb\nc\nd\n', 'a\nb\nc\nd!\n')).toBe('a!\nb\nc\nd!\n')
  })

  it('accepts the same edit made on both sides', () => {
    expect(mergeText(base, 'a\nB\nc\nd\n', 'a\nB\nc\nd!\n')).toBe('a\nB\nc\nd!\n')
  })

  it('lets the document win when both changed the same line', () => {
    expect(mergeText(base, 'a\nmine\nc\nd\n', 'a\ntheirs\nc\nd\n')).toBe('a\ntheirs\nc\nd\n')
  })
})

describe('patch', () => {
  it('finds the smallest replacement', () => {
    expect(computePatch('- [ ] one\n- [ ] two\n', '- [ ] one\n- [x] two\n')).toEqual({ start: 13, end: 14, text: 'x' })
    expect(computePatch('abc', 'abc')).toBeNull()
    expect(computePatch('aaa', 'aa')).toEqual({ start: 2, end: 3, text: '' })
    expect(computePatch('', 'abc')).toEqual({ start: 0, end: 0, text: 'abc' })
  })

  it('does not split surrogate pairs', () => {
    const patch = computePatch('x😀y', 'x😁y')
    expect(patch).toEqual({ start: 1, end: 3, text: '😁' })
  })
})

describe('hand-off to chat', () => {
  const source = '# Plan\n\nShip the **new API** by March.\n'
  const passage = { start: source.indexOf('Ship'), end: source.indexOf('.') + 1 }
  const comment = (id: string, kind: 'human' | 'copilot', name: string, body: string) => ({
    id,
    author: { kind, name },
    body,
    createdAt: '2026-12-21T00:00:00.000Z',
  })
  const thread = {
    id: 't_1',
    anchor: { exact: 'Ship the new API by March.', prefix: 'Plan ', suffix: '' },
    status: 'open' as const,
    createdAt: '2026-12-21T00:00:00.000Z',
    comments: [comment('c_1', 'human', 'Isaac', 'Is March realistic?'), comment('c_2', 'copilot', 'Copilot', 'Only if\nQA starts now.')],
  }

  it('hands over a whole thread with its passage', () => {
    expect(buildHandoffPrompt({ path: 'docs/plan.md', source, thread, passage })).toBe(
      [
        'Pick up this comment thread on `docs/plan.md` (attached). Respond to the latest comment, making any changes it asks for.',
        '',
        'The thread is on this passage, line 3 of the document:',
        '',
        '> Ship the **new API** by March.',
        '',
        '**Isaac:** Is March realistic?',
        '',
        '**Copilot:** Only if\nQA starts now.',
        '',
        'When you have dealt with it, post a short reply to the thread with the `liveDocs_replyToThread` tool (thread id `t_1`) so the outcome is recorded beside the passage.',
      ].join('\n'),
    )
  })

  it('hands over one comment without the rest of the thread', () => {
    const prompt = buildHandoffPrompt({ path: 'plan.md', source, thread, passage, commentId: 'c_1' }) ?? ''
    expect(prompt).toContain('Pick up this comment on `plan.md` (attached). Respond to it,')
    expect(prompt).toContain('**Isaac:** Is March realistic?')
    expect(prompt).not.toContain('QA starts now')
    expect(buildHandoffPrompt({ path: 'plan.md', source, thread, passage, commentId: 'gone' })).toBeNull()
  })

  it('quotes the remembered text when the passage has been removed', () => {
    const prompt = buildHandoffPrompt({ path: 'plan.md', source: '# Plan\n', thread, passage: null }) ?? ''
    expect(prompt).toContain('The thread was on a passage that is no longer in the document. It read:\n\n> Ship the new API by March.')
  })
})
