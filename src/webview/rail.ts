import DOMPurify from 'dompurify'
import { marked } from 'marked'
import type { Comment, Thread } from '../shared/threads.ts'
import { button, h, icon } from './dom.ts'
import { DRAFT_ID } from './threadRanges.ts'

const GAP = 10
const MARKER_GAP = 4

/** Copilot's reply to a thread while it is being produced. */
export interface StreamState {
  text: string
  running: boolean
  error?: string
}

export interface RailModel {
  threads: Thread[]
  /** Text of the selection a new comment is being written for. */
  draftQuote: string | null
  active: string | null
  streams: ReadonlyMap<string, StreamState>
  showResolved: boolean
}

export interface RailCallbacks {
  onActivate(threadId: string): void
  onCreate(body: string, askCopilot: boolean): void
  onCancelDraft(): void
  onReply(threadId: string, body: string, askCopilot: boolean): void
  onResolve(threadId: string, resolved: boolean): void
  onDelete(threadId: string): void
  onAskCopilot(threadId: string): void
  onStop(threadId: string): void
  onToggleResolved(): void
  onChooseModel(): void
  /** Start a Copilot Chat from the thread, or from one of its comments. */
  onContinueInChat(threadId: string, commentId?: string): void
  onResize(): void
}

interface Card {
  element: HTMLElement
  signature: string
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) {
    return ''
  }
  const minutes = Math.floor((Date.now() - then) / 60_000)
  if (minutes < 1) {
    return 'now'
  }
  if (minutes < 60) {
    return `${minutes}m`
  }
  if (minutes < 60 * 24) {
    return `${Math.floor(minutes / 60)}h`
  }
  if (minutes < 60 * 24 * 7) {
    return `${Math.floor(minutes / (60 * 24))}d`
  }
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function renderMarkdown(text: string): HTMLElement {
  const body = h('div', { class: 'ld-comment-body ld-markdown' })
  const html = marked.parse(text, { async: false, gfm: true, breaks: true })
  const safe = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'input'] })
  if (safe) {
    body.append(safe)
  }
  return body
}

function truncate(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length - 1).trimEnd()}…` : text
}

/** The column of comment threads beside the document. */
export class Rail {
  private readonly cards = new Map<string, Card>()
  private readonly drafts = new Map<string, string>()
  private readonly header: HTMLElement
  private readonly list: HTMLElement
  private readonly observer: ResizeObserver
  /** Where the last layout put each card, relative to the top of the rail. */
  private readonly placed = new Map<string, { top: number; height: number }>()
  private modelName: string | null = null
  private model: RailModel = { threads: [], draftQuote: null, active: null, streams: new Map(), showResolved: false }

  constructor(
    private readonly element: HTMLElement,
    private readonly callbacks: RailCallbacks,
  ) {
    this.header = h('div', { class: 'ld-rail-header' })
    this.list = h('div', { class: 'ld-rail-list' })
    element.append(this.header, this.list)
    this.observer = new ResizeObserver(() => this.callbacks.onResize())
  }

  /** Ids of the cards being shown, in no particular order. */
  visibleIds(): string[] {
    return [...this.cards.keys()]
  }

  render(model: RailModel): void {
    this.model = model
    const shown = model.threads.filter(
      (thread) => thread.status === 'open' || model.showResolved || thread.id === model.active,
    )
    const wanted = new Map<string, { signature: string; build: () => HTMLElement }>()
    if (model.draftQuote !== null) {
      const quote = model.draftQuote
      wanted.set(DRAFT_ID, { signature: `draft:${quote}`, build: () => this.buildDraft(quote) })
    }
    for (const thread of shown) {
      const active = thread.id === model.active
      const stream = model.streams.get(thread.id)
      wanted.set(thread.id, {
        signature: JSON.stringify([thread, active, stream?.running ?? null, stream?.error ?? null]),
        build: () => this.buildThread(thread, active, stream),
      })
    }

    const resolved = model.threads.filter((thread) => thread.status === 'resolved').length
    this.header.replaceChildren()
    if (resolved > 0) {
      const label = model.showResolved ? 'Hide resolved' : `Show ${resolved} resolved`
      this.header.append(
        button({ label, title: label, class: 'ld-link-button' }, () => this.callbacks.onToggleResolved()),
      )
    }
    // The rail must be visible before a new card's input can take focus.
    this.element.classList.toggle('ld-rail-empty', wanted.size === 0 && resolved === 0)

    for (const [id, card] of this.cards) {
      if (!wanted.has(id)) {
        this.observer.unobserve(card.element)
        card.element.remove()
        this.cards.delete(id)
        // Text typed into a box that is gone must not turn up in the next one.
        this.drafts.delete(id)
      }
    }
    for (const [id, { signature, build }] of wanted) {
      const existing = this.cards.get(id)
      if (existing?.signature === signature) {
        continue
      }
      const focused = existing?.element.contains(document.activeElement) ?? false
      const element = build()
      if (existing) {
        this.observer.unobserve(existing.element)
        existing.element.replaceWith(element)
      } else {
        this.list.append(element)
      }
      this.observer.observe(element)
      this.cards.set(id, { element, signature })
      // The card has not been positioned yet, so focusing must not scroll to it.
      if (focused || (id === DRAFT_ID && !existing)) {
        element.querySelector('textarea')?.focus({ preventScroll: true })
      }
    }
  }

  /** Shows which model answers when Copilot is asked. */
  setModel(name: string | null): void {
    this.modelName = name
    for (const label of this.element.querySelectorAll('.ld-model-button span')) {
      label.textContent = this.modelLabel()
    }
  }

  /** Shows the text Copilot has produced so far, without rebuilding the card. */
  updateStream(threadId: string, stream: StreamState): void {
    const target = this.cards.get(threadId)?.element.querySelector('.ld-stream-body')
    if (target) {
      target.replaceChildren(stream.text ? renderMarkdown(stream.text) : h('span', { class: 'ld-thinking' }, 'Thinking…'))
    }
  }

  focusComposer(threadId: string): void {
    this.cards.get(threadId)?.element.querySelector('textarea')?.focus({ preventScroll: true })
  }

  /** Where a card is in the window, according to the last layout. */
  bounds(threadId: string): { top: number; bottom: number } | null {
    const placed = this.placed.get(threadId)
    if (!placed) {
      return null
    }
    const origin = this.list.getBoundingClientRect().top
    return { top: origin + placed.top, bottom: origin + placed.top + placed.height }
  }

  /**
   * Places each card at its passage. `tops` gives the wanted offset of each
   * card from the top of the rail; cards without one go to the end. Cards are
   * pushed down to avoid overlap, except that the active card always sits
   * exactly where it is wanted.
   *
   * With `floating`, the cards are over the document, not beside it: only the
   * active card is open, and the others are markers that it does not displace.
   */
  layout(tops: ReadonlyMap<string, number>, floating: boolean): void {
    const gap = floating ? MARKER_GAP : GAP
    const items = [...this.cards.entries()]
      .map(([id, card]) => ({ id, element: card.element, wanted: tops.get(id), height: card.element.offsetHeight, top: 0 }))
      .sort((a, b) => (a.wanted ?? Number.POSITIVE_INFINITY) - (b.wanted ?? Number.POSITIVE_INFINITY))
    type Item = (typeof items)[number]

    const flow = (list: Item[], start: number) => {
      let next = start
      for (const item of list) {
        item.top = Math.max(item.wanted ?? next, next)
        next = item.top + item.height + gap
      }
    }
    const activeIndex = items.findIndex((item) => item.id === this.model.active)
    const active = items[activeIndex]
    if (floating && active?.wanted !== undefined) {
      flow(items.filter((item) => item !== active), 0)
      active.top = active.wanted
    } else {
      flow(items, 0)
      if (active && active.wanted !== undefined && active.top > active.wanted) {
        active.top = active.wanted
        let limit = active.top - gap
        for (const item of items.slice(0, activeIndex).reverse()) {
          item.top = Math.min(item.top, limit - item.height)
          limit = item.top - gap
        }
        flow(items.slice(activeIndex + 1), active.top + active.height + gap)
      }
    }

    let bottom = 0
    this.placed.clear()
    for (const item of items) {
      item.element.style.top = `${item.top}px`
      this.placed.set(item.id, { top: item.top, height: item.height })
      bottom = Math.max(bottom, item.top + item.height)
    }
    this.list.style.minHeight = `${bottom + gap}px`
  }

  private buildDraft(quote: string): HTMLElement {
    return h(
      'section',
      { class: 'ld-card ld-card-active', 'data-thread-id': DRAFT_ID },
      h('blockquote', { class: 'ld-card-quote' }, truncate(quote, 140)),
      this.buildComposer(DRAFT_ID, {
        placeholder: 'Ask Copilot about this, or leave a note…',
        onSubmit: (body, askCopilot) => this.callbacks.onCreate(body, askCopilot),
        onCancel: () => this.callbacks.onCancelDraft(),
      }),
    )
  }

  private buildThread(thread: Thread, active: boolean, stream: StreamState | undefined): HTMLElement {
    const resolved = thread.status === 'resolved'
    const card = h('section', {
      class: ['ld-card', active && 'ld-card-active', resolved && 'ld-card-resolved', stream?.running && 'ld-card-busy']
        .filter(Boolean)
        .join(' '),
      'data-thread-id': thread.id,
    })
    card.addEventListener('click', () => {
      if (this.model.active !== thread.id) {
        this.callbacks.onActivate(thread.id)
      }
    })

    const actions = h(
      'div',
      { class: 'ld-card-actions' },
      button(
        { icon: 'chat-sparkle', title: 'Continue this thread in Copilot Chat', class: 'ld-icon-button ld-chat-button' },
        (event) => {
          event.stopPropagation()
          this.callbacks.onContinueInChat(thread.id)
        },
      ),
      button(
        resolved
          ? { icon: 'issue-reopened', title: 'Reopen thread', class: 'ld-icon-button' }
          : { icon: 'check', title: 'Resolve thread', class: 'ld-icon-button' },
        (event) => {
          event.stopPropagation()
          this.callbacks.onResolve(thread.id, !resolved)
        },
      ),
      button({ icon: 'trash', title: 'Delete thread', class: 'ld-icon-button' }, (event) => {
        event.stopPropagation()
        this.callbacks.onDelete(thread.id)
      }),
    )
    // All that is shown of the thread while it is closed in a narrow window.
    const marker = button({ icon: 'comment', title: 'Show this comment thread', class: 'ld-card-marker' }, (event) => {
      event.stopPropagation()
      this.callbacks.onActivate(thread.id)
    })
    card.append(marker, actions, h('blockquote', { class: 'ld-card-quote' }, truncate(thread.anchor.exact, active ? 240 : 90)))

    const comments = active ? thread.comments : thread.comments.slice(0, 1)
    // With a single comment, the thread's own button does the same thing.
    const perComment = active && thread.comments.length > 1
    for (const comment of comments) {
      card.append(
        this.buildComment(
          comment,
          active,
          perComment ? () => this.callbacks.onContinueInChat(thread.id, comment.id) : undefined,
        ),
      )
    }
    const hiddenCount = thread.comments.length - comments.length
    if (hiddenCount > 0) {
      card.append(h('div', { class: 'ld-card-more' }, `${hiddenCount} more ${hiddenCount === 1 ? 'reply' : 'replies'}`))
    }

    if (stream?.running) {
      card.append(
        h(
          'article',
          { class: 'ld-comment ld-comment-copilot' },
          this.buildCommentHead('Copilot', true, ''),
          h(
            'div',
            { class: 'ld-stream-body' },
            stream.text ? renderMarkdown(stream.text) : h('span', { class: 'ld-thinking' }, 'Thinking…'),
          ),
          button({ icon: 'debug-stop', label: 'Stop', title: 'Stop Copilot', class: 'ld-link-button' }, (event) => {
            event.stopPropagation()
            this.callbacks.onStop(thread.id)
          }),
        ),
      )
    } else if (stream?.error) {
      card.append(
        h(
          'div',
          { class: 'ld-card-error', role: 'alert' },
          icon('warning'),
          h('span', {}, stream.error),
          button({ label: 'Try again', title: 'Ask Copilot again', class: 'ld-link-button' }, (event) => {
            event.stopPropagation()
            this.callbacks.onAskCopilot(thread.id)
          }),
        ),
      )
    }

    if (active && !resolved && !stream?.running) {
      card.append(
        this.buildComposer(thread.id, {
          placeholder: 'Reply…',
          onSubmit: (body, askCopilot) => this.callbacks.onReply(thread.id, body, askCopilot),
        }),
      )
    }
    return card
  }

  private buildCommentHead(name: string, copilot: boolean, time: string): HTMLElement {
    return h(
      'header',
      { class: 'ld-comment-head' },
      copilot ? icon('copilot') : null,
      h('span', { class: 'ld-comment-author' }, name),
      h('span', { class: 'ld-comment-time' }, time),
    )
  }

  private buildComment(comment: Comment, expanded: boolean, continueInChat?: () => void): HTMLElement {
    const copilot = comment.author.kind === 'copilot'
    const body = copilot
      ? renderMarkdown(comment.body)
      : h('div', { class: 'ld-comment-body' }, expanded ? comment.body : truncate(comment.body, 200))
    const article = h(
      'article',
      { class: copilot ? 'ld-comment ld-comment-copilot' : 'ld-comment' },
      this.buildCommentHead(comment.author.name, copilot, relativeTime(comment.createdAt)),
      body,
    )
    if (continueInChat) {
      article.firstElementChild?.append(
        button(
          { icon: 'chat-sparkle', title: 'Start a Copilot Chat from this comment', class: 'ld-icon-button ld-comment-chat' },
          (event) => {
            event.stopPropagation()
            continueInChat()
          },
        ),
      )
    }
    if (expanded && comment.edits && comment.edits.length > 0) {
      const count = comment.edits.length
      const details = h(
        'details',
        { class: 'ld-edits' },
        h('summary', {}, icon('edit'), ` Made ${count} ${count === 1 ? 'edit' : 'edits'} to the document`),
      )
      for (const edit of comment.edits) {
        details.append(
          h(
            'div',
            { class: 'ld-edit' },
            edit.before ? h('del', {}, edit.before) : null,
            edit.after ? h('ins', {}, edit.after) : null,
          ),
        )
      }
      details.addEventListener('toggle', () => this.callbacks.onResize())
      article.append(details)
    }
    return article
  }

  private modelLabel(): string {
    return this.modelName ?? 'Choose model'
  }

  private buildComposer(
    key: string,
    options: { placeholder: string; onSubmit: (body: string, askCopilot: boolean) => void; onCancel?: () => void },
  ): HTMLElement {
    const textarea = h('textarea', { class: 'ld-composer-input', rows: '1', placeholder: options.placeholder })
    textarea.value = this.drafts.get(key) ?? ''
    const resize = () => {
      textarea.style.height = 'auto'
      textarea.style.height = `${textarea.scrollHeight + 2}px`
    }
    const submit = (askCopilot: boolean) => {
      const body = textarea.value.trim()
      if (!body) {
        textarea.focus()
        return
      }
      this.drafts.delete(key)
      textarea.value = ''
      options.onSubmit(body, askCopilot)
    }
    textarea.addEventListener('input', () => {
      this.drafts.set(key, textarea.value)
      resize()
    })
    textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        submit(true)
      } else if (event.key === 'Escape' && options.onCancel) {
        event.preventDefault()
        this.drafts.delete(key)
        options.onCancel()
      }
    })
    const ask = button(
      { icon: 'copilot', label: 'Ask Copilot', title: 'Send and have Copilot answer (Ctrl/Cmd+Enter)', class: 'ld-button ld-button-primary' },
      (event) => {
        event.stopPropagation()
        submit(true)
      },
    )
    const note = button(
      { label: 'Comment', title: 'Add as a comment without asking Copilot', class: 'ld-button' },
      (event) => {
        event.stopPropagation()
        submit(false)
      },
    )
    const cancel = options.onCancel
      ? button({ label: 'Cancel', title: 'Discard this comment', class: 'ld-link-button' }, (event) => {
          event.stopPropagation()
          this.drafts.delete(key)
          options.onCancel?.()
        })
      : null
    const model = button(
      { label: this.modelLabel(), title: 'The model that answers when you ask Copilot. Select to change it.', class: 'ld-link-button ld-model-button' },
      (event) => {
        event.stopPropagation()
        this.callbacks.onChooseModel()
      },
    )
    const composer = h('div', { class: 'ld-composer' }, textarea, h('div', { class: 'ld-composer-actions' }, ask, note, cancel, model))
    composer.addEventListener('click', (event) => event.stopPropagation())
    queueMicrotask(resize)
    return composer
  }
}
