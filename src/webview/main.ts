import './main.css'
import { TextSelection } from '@tiptap/pm/state'
import { findAnchor, makeAnchor, sameAnchor, sameQuote, type Anchor } from '../shared/anchor.ts'
import type { DebugAction, DebugState, FromWebview, ToWebview } from '../shared/protocol.ts'
import type { Thread } from '../shared/threads.ts'
import { DocEditor } from './docEditor.ts'
import { button, h } from './dom.ts'
import { Rail, type StreamState } from './rail.ts'
import { docText, DRAFT_ID, threadKey, toPositions, toTextRange, type ThreadMeta, type TrackedRange } from './threadRanges.ts'
import { Toolbar } from './toolbar.ts'

declare function acquireVsCodeApi(): { postMessage(message: FromWebview): void }

const ANCHOR_DELAY = 400
/**
 * The narrowest window in which the comments fit beside the document without
 * narrowing it: its full width (736), the column of comments (300) and three
 * gutters (28 each). Below this the comments float over the document instead.
 */
const SIDE_BY_SIDE_MIN_WIDTH = 1120
const CARD_OFFSET = 6
const REVEAL_MARGIN = 8
const vscode = acquireVsCodeApi()

function post(message: FromWebview): void {
  vscode.postMessage(message)
}

class App {
  private readonly page: HTMLElement
  private readonly scroller: HTMLElement
  private readonly editorHost: HTMLElement
  private readonly bubble: HTMLElement
  private readonly doc: DocEditor
  private readonly rail: Rail
  private readonly toolbar: Toolbar

  private threads: Thread[]
  /** The anchor each thread's tracked range was last matched against. */
  private readonly anchors = new Map<string, Anchor>()
  private readonly streams = new Map<string, StreamState>()
  private active: string | null = null
  private drafting = false
  private showResolved = false
  private commentsVisible = true
  private activateNext = false
  private anchorTimer: ReturnType<typeof setTimeout> | undefined
  private layoutFrame = 0
  private floating = false
  /** A card to bring into view once it has been positioned. */
  private revealCard: string | null = null
  private ready = false
  private readonly sessionId: string

  constructor(root: HTMLElement, init: Extract<ToWebview, { type: 'init' }>) {
    this.threads = init.threads
    this.sessionId = init.sessionId
    const toolbarHost = h('div', { class: 'ld-toolbar', role: 'toolbar', 'aria-label': 'Formatting' })
    this.editorHost = h('div', { class: 'ld-editor' })
    const railHost = h('aside', { class: 'ld-rail', 'aria-label': 'Comments' })
    this.page = h('div', { class: 'ld-page' }, h('main', { class: 'ld-doc' }, this.editorHost), railHost)
    this.bubble = h(
      'div',
      { class: 'ld-bubble', hidden: true },
      button({ icon: 'comment', label: 'Comment', title: 'Comment on the selection', class: 'ld-button' }, () =>
        this.startComment(),
      ),
    )
    this.scroller = h('div', { class: 'ld-scroll' }, this.page, this.bubble)
    root.append(toolbarHost, this.scroller)

    this.doc = new DocEditor(this.editorHost, init, {
      onEdit: (id, text, baseVersion) => post({ type: 'edit', id, text, baseVersion }),
      onLocalChange: () => this.scheduleAnchors(),
      onRemoteChange: () => {
        if (this.ready) {
          this.resolveRanges(true)
          this.scheduleAnchors()
        }
      },
      onTransaction: () => {
        if (this.ready) {
          this.refresh()
        }
      },
      onThreadClick: (threadId) => {
        if (threadId) {
          this.activate(threadId)
        } else if (this.active !== null && !this.drafting) {
          this.activate(null)
        }
      },
      onLink: (href) => post({ type: 'openLink', href }),
    })

    this.rail = new Rail(railHost, {
      onActivate: (threadId) => this.activate(threadId, true),
      onCreate: (body, askCopilot) => this.createThread(body, askCopilot),
      onCancelDraft: () => this.endDraft(),
      onReply: (threadId, body, askCopilot) => post({ type: 'reply', threadId, body, askCopilot }),
      onResolve: (threadId, resolved) => {
        post({ type: 'setResolved', threadId, resolved })
        if (resolved && this.active === threadId) {
          this.active = null
          this.dispatch({ active: null })
        }
      },
      onDelete: (threadId) => post({ type: 'deleteThread', threadId }),
      onAskCopilot: (threadId) => {
        this.streams.delete(threadId)
        post({ type: 'askCopilot', threadId })
      },
      onStop: (threadId) => post({ type: 'cancel', threadId }),
      onChooseModel: () => post({ type: 'chooseModel' }),
      onContinueInChat: (threadId, commentId) =>
        post({ type: 'continueInChat', threadId, ...(commentId === undefined ? {} : { commentId }) }),
      onToggleResolved: () => {
        this.showResolved = !this.showResolved
        this.render()
      },
      onResize: () => this.scheduleLayout(),
    })

    this.toolbar = new Toolbar(toolbarHost, this.doc.editor, {
      onToggleComments: () => this.toggleComments(),
      onNextTask: () => this.goToNextTask(),
    })

    new ResizeObserver(() => this.scheduleLayout()).observe(this.editorHost)
    new ResizeObserver(() => this.updateMode()).observe(this.scroller)
    this.rail.setModel(init.model)
    document.addEventListener('visibilitychange', () => this.doc.flush())

    this.ready = true
    this.updateMode()
    this.resolveRanges(true)
    this.refresh()
  }

  receive(message: ToWebview): void {
    switch (message.type) {
      case 'sync':
        this.doc.receiveSync(message.text, message.version, message.ack)
        break
      case 'threads':
        this.setThreads(message.threads)
        break
      case 'model':
        this.rail.setModel(message.name)
        break
      case 'stream':
        this.receiveStream(message.threadId, message.phase, message.text ?? '')
        break
      case 'command':
        if (message.command === 'comment') {
          this.startComment()
        } else {
          this.toggleComments()
        }
        break
      case 'flush':
        void this.doc.settle().then(() => post({ type: 'flushed', id: message.id }))
        break
      case 'debug':
        void this.debug(message).then((result) => post({ type: 'debugResult', id: message.id, result }))
        break
      case 'init':
        break
    }
  }

  private get view() {
    return this.doc.editor.view
  }

  private ranges(): TrackedRange[] {
    return threadKey.getState(this.view.state)?.ranges ?? []
  }

  private dispatch(meta: ThreadMeta): void {
    this.view.dispatch(this.view.state.tr.setMeta(threadKey, meta).setMeta('preventUpdate', true))
  }

  private setThreads(threads: Thread[]): void {
    const known = new Set(this.threads.map((thread) => thread.id))
    this.threads = threads
    for (const id of this.streams.keys()) {
      if (!threads.some((thread) => thread.id === id)) {
        this.streams.delete(id)
      }
    }
    if (this.active !== null && this.active !== DRAFT_ID && !threads.some((thread) => thread.id === this.active)) {
      this.active = null
    }
    if (this.activateNext) {
      const created = threads.find((thread) => !known.has(thread.id))
      if (created) {
        this.active = created.id
        this.activateNext = false
      }
    }
    this.resolveRanges(false)
  }

  /**
   * Works out where each thread's passage is. Positions already being tracked
   * are kept while they still hold the thread's text; `verify` rechecks that
   * after the document changed underneath the editor.
   */
  private resolveRanges(verify: boolean): void {
    const state = this.view.state
    const text = docText(state.doc)
    const previous = new Map(this.ranges().map((range) => [range.id, range]))
    const ranges: TrackedRange[] = []
    for (const thread of this.threads) {
      const existing = previous.get(thread.id)
      const known = this.anchors.get(thread.id)
      const muted = thread.status === 'resolved'
      this.anchors.set(thread.id, thread.anchor)
      if (
        existing &&
        existing.from < existing.to &&
        known &&
        sameAnchor(known, thread.anchor) &&
        (!verify || sameQuote(state.doc.textBetween(existing.from, existing.to, '\n'), thread.anchor.exact))
      ) {
        ranges.push({ ...existing, muted })
        continue
      }
      const hint = existing ? toTextRange(text, existing.from, existing.from).start : undefined
      const found = findAnchor(text.text, thread.anchor, hint === undefined ? {} : { hint })
      const positions = found ? toPositions(text, found) : null
      if (positions) {
        ranges.push({ id: thread.id, ...positions, muted })
      }
    }
    const draft = previous.get(DRAFT_ID)
    if (draft && this.drafting) {
      ranges.push(draft)
    }
    this.dispatch({ ranges, active: this.active })
    this.render()
  }

  /** Saves new anchors for threads whose passage was reworded or moved. */
  private persistAnchors(): void {
    const text = docText(this.view.state.doc)
    const anchors: { threadId: string; anchor: Anchor }[] = []
    for (const range of this.ranges()) {
      const thread = this.threads.find((candidate) => candidate.id === range.id)
      if (!thread || range.from >= range.to) {
        continue
      }
      const tracked = toTextRange(text, range.from, range.to)
      while (tracked.start < tracked.end && /\s/.test(text.text.charAt(tracked.start))) {
        tracked.start += 1
      }
      while (tracked.end > tracked.start && /\s/.test(text.text.charAt(tracked.end - 1))) {
        tracked.end -= 1
      }
      if (tracked.start === tracked.end) {
        continue
      }
      const passage = text.text.slice(tracked.start, tracked.end)
      const found = findAnchor(text.text, thread.anchor, { hint: tracked.start })
      if (found?.start === tracked.start && found.end === tracked.end && sameQuote(passage, thread.anchor.exact)) {
        continue
      }
      const anchor = makeAnchor(text.text, tracked.start, tracked.end)
      if (sameAnchor(anchor, thread.anchor)) {
        continue
      }
      this.anchors.set(thread.id, anchor)
      this.threads = this.threads.map((candidate) => (candidate.id === thread.id ? { ...candidate, anchor } : candidate))
      anchors.push({ threadId: thread.id, anchor })
    }
    if (anchors.length > 0) {
      post({ type: 'reanchor', anchors })
    }
  }

  private scheduleAnchors(): void {
    clearTimeout(this.anchorTimer)
    this.anchorTimer = setTimeout(() => this.persistAnchors(), ANCHOR_DELAY)
  }

  private receiveStream(threadId: string, phase: 'start' | 'delta' | 'end' | 'error', text: string): void {
    if (phase === 'delta') {
      const stream = this.streams.get(threadId)
      if (stream) {
        stream.text += text
        this.rail.updateStream(threadId, stream)
        this.scheduleLayout()
      }
      return
    }
    if (phase === 'start') {
      this.streams.set(threadId, { text: '', running: true })
    } else if (phase === 'error') {
      this.streams.set(threadId, { text: '', running: false, error: text })
    } else {
      this.streams.delete(threadId)
    }
    this.render()
  }

  private startComment(): void {
    if (this.drafting) {
      this.rail.focusComposer(DRAFT_ID)
      return
    }
    const { selection } = this.view.state
    let { from, to } = selection
    if (selection.empty && selection.$from.parent.isTextblock) {
      from = selection.$from.start()
      to = selection.$from.end()
    }
    if (from >= to || this.view.state.doc.textBetween(from, to, '\n').trim() === '') {
      return
    }
    this.drafting = true
    this.commentsVisible = true
    this.active = DRAFT_ID
    this.revealCard = DRAFT_ID
    const ranges = [...this.ranges().filter((range) => range.id !== DRAFT_ID), { id: DRAFT_ID, from, to, muted: false }]
    this.dispatch({ ranges, active: DRAFT_ID })
    this.render()
  }

  private endDraft(): void {
    this.drafting = false
    if (this.active === DRAFT_ID) {
      this.active = null
    }
    this.dispatch({ ranges: this.ranges().filter((range) => range.id !== DRAFT_ID), active: this.active })
    this.render()
    this.doc.editor.commands.focus()
  }

  private createThread(body: string, askCopilot: boolean): void {
    const draft = this.ranges().find((range) => range.id === DRAFT_ID)
    if (draft && draft.from < draft.to) {
      const text = docText(this.view.state.doc)
      const range = toTextRange(text, draft.from, draft.to)
      this.activateNext = true
      post({ type: 'createThread', anchor: makeAnchor(text.text, range.start, range.end), body, askCopilot })
    }
    this.drafting = false
    this.active = null
    this.dispatch({ ranges: this.ranges().filter((range) => range.id !== DRAFT_ID), active: null })
    this.render()
  }

  private activate(threadId: string | null, reveal = false): void {
    if (this.drafting && threadId !== DRAFT_ID) {
      this.drafting = false
      this.dispatch({ ranges: this.ranges().filter((range) => range.id !== DRAFT_ID) })
    }
    this.active = threadId
    this.dispatch({ active: threadId })
    this.render()
    if (reveal && threadId) {
      this.editorHost
        .querySelector(`.ld-thread[data-thread-id="${CSS.escape(threadId)}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    } else {
      this.revealCard = threadId
    }
  }

  private toggleComments(): void {
    this.commentsVisible = !this.commentsVisible
    this.render()
  }

  private goToNextTask(): void {
    const { state } = this.view
    const open: number[] = []
    state.doc.descendants((node, position) => {
      if (node.type.name === 'taskItem' && node.attrs.checked !== true) {
        open.push(position)
      }
    })
    const target = open.find((position) => position > state.selection.from) ?? open[0]
    if (target !== undefined) {
      this.doc.editor.chain().focus().setTextSelection(target + 2).scrollIntoView().run()
    }
  }

  private render(): void {
    const draft = this.drafting ? this.ranges().find((range) => range.id === DRAFT_ID) : undefined
    this.page.classList.toggle('ld-comments-hidden', !this.commentsVisible)
    this.rail.render({
      threads: this.threads,
      draftQuote: draft ? this.view.state.doc.textBetween(draft.from, draft.to, ' ') : null,
      active: this.active,
      streams: this.streams,
      showResolved: this.showResolved,
    })
    this.toolbar.setComments(this.threads.filter((thread) => thread.status === 'open').length, this.commentsVisible)
    this.scheduleLayout()
  }

  /** Updates everything that depends on the selection or the document's content. */
  private refresh(): void {
    this.toolbar.update()
    this.toolbar.setProgress(this.doc.taskProgress())

    const { selection } = this.view.state
    this.editorHost.dataset.vscodeContext = JSON.stringify({
      webviewSection: 'editor',
      liveDocsSession: this.sessionId,
      liveDocsHasSelection: !selection.empty,
      preventDefaultContextMenuItems: false,
    })

    const showBubble = !selection.empty && !this.drafting && this.doc.editor.isFocused
    this.bubble.hidden = !showBubble
    if (showBubble) {
      const start = this.view.coordsAtPos(selection.from)
      const frame = this.scroller.getBoundingClientRect()
      this.bubble.style.top = `${Math.max(4, start.top - frame.top + this.scroller.scrollTop - 36)}px`
      this.bubble.style.left = `${Math.max(8, start.left - frame.left)}px`
    }
    this.scheduleLayout()
  }

  private scheduleLayout(): void {
    cancelAnimationFrame(this.layoutFrame)
    this.layoutFrame = requestAnimationFrame(() => {
      const origin = this.editorHost.getBoundingClientRect().top
      const tops = new Map<string, number>()
      for (const range of this.ranges()) {
        if (range.from >= range.to) {
          continue
        }
        // A floating card opens under its passage so that it does not cover it.
        const below = this.floating && range.id === this.active
        tops.set(
          range.id,
          below
            ? this.view.coordsAtPos(range.to, -1).bottom - origin + CARD_OFFSET
            : this.view.coordsAtPos(range.from).top - origin,
        )
      }
      this.rail.layout(tops, this.floating)
      if (this.revealCard !== null) {
        this.reveal(this.revealCard)
        this.revealCard = null
      }
    })
  }

  private updateMode(): void {
    const floating = this.scroller.clientWidth < SIDE_BY_SIDE_MIN_WIDTH
    if (floating !== this.floating) {
      this.floating = floating
      this.page.classList.toggle('ld-narrow', floating)
    }
    this.scheduleLayout()
  }

  /** Scrolls just far enough to show a card, without losing sight of the passage it is on. */
  private reveal(threadId: string): void {
    const card = this.rail.bounds(threadId)
    if (!card) {
      return
    }
    const range = this.ranges().find((candidate) => candidate.id === threadId)
    const passage = range && range.from < range.to ? this.view.coordsAtPos(range.from).top : card.top
    const top = Math.min(passage, card.top)
    const frame = this.scroller.getBoundingClientRect()
    const down = card.bottom + REVEAL_MARGIN - frame.bottom
    const limit = top - REVEAL_MARGIN - frame.top
    if (down > 0) {
      this.scroller.scrollTop += Math.min(down, limit)
    } else if (limit < 0) {
      this.scroller.scrollTop += limit
    }
  }

  private async debug(message: DebugAction): Promise<unknown> {
    const { state } = this.view
    switch (message.action) {
      case 'insertText': {
        const text = docText(state.doc)
        const index = message.before === undefined ? -1 : text.text.indexOf(message.before)
        const position = index === -1 ? state.doc.content.size - 1 : (text.positions[index] ?? 0)
        this.view.dispatch(state.tr.insertText(message.text, position))
        break
      }
      case 'toggleTask': {
        const tasks: { position: number; checked: boolean }[] = []
        state.doc.descendants((node, position) => {
          if (node.type.name === 'taskItem') {
            tasks.push({ position, checked: node.attrs.checked === true })
          }
        })
        const task = tasks[message.index]
        if (task) {
          this.view.dispatch(state.tr.setNodeAttribute(task.position, 'checked', !task.checked))
        }
        break
      }
      case 'comment': {
        const text = docText(state.doc)
        const found = findAnchor(text.text, { exact: message.quote, prefix: '', suffix: '' })
        const positions = found ? toPositions(text, found) : null
        if (!positions) {
          return { error: `"${message.quote}" is not in the document` }
        }
        this.view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, positions.from, positions.to)))
        this.startComment()
        this.createThread(message.body, message.askCopilot)
        break
      }
      case 'click': {
        const element = document.querySelector<HTMLElement>(message.selector)
        if (!element) {
          return { error: `Nothing in the editor matches ${message.selector}` }
        }
        element.click()
        break
      }
      case 'state':
        break
    }
    this.doc.flush()
    const current = this.view.state.doc
    const tracked = new Map(this.ranges().map((range) => [range.id, range]))
    const result: DebugState = {
      markdown: this.doc.markdown(),
      tasks: this.doc.taskProgress(),
      threads: this.threads.map((thread) => {
        const range = tracked.get(thread.id)
        return {
          id: thread.id,
          text: range && range.from < range.to ? current.textBetween(range.from, range.to, ' ') : null,
          comments: thread.comments.length,
        }
      }),
    }
    return result
  }
}

let app: App | undefined
const root = document.getElementById('app')

window.addEventListener('message', (event: MessageEvent<ToWebview>) => {
  const message = event.data
  if (message.type === 'init') {
    if (!app && root) {
      app = new App(root, message)
    }
    return
  }
  app?.receive(message)
})

post({ type: 'ready' })
