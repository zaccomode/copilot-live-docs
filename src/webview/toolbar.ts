import type { Editor } from '@tiptap/core'
import type { TaskProgress } from '../shared/tasks.ts'
import { button, h, icon } from './dom.ts'

interface ToggleButton {
  element: HTMLButtonElement
  isActive: () => boolean
  isEnabled?: () => boolean
}

export interface ToolbarCallbacks {
  onToggleComments(): void
  onNextTask(): void
}

const BLOCK_TYPES = ['Text', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4'] as const

const TABLE_ACTIONS: { label: string; inTable: boolean; run: (editor: Editor) => void }[] = [
  {
    label: 'Insert table',
    inTable: false,
    run: (editor) => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  { label: 'Add row above', inTable: true, run: (editor) => editor.chain().focus().addRowBefore().run() },
  { label: 'Add row below', inTable: true, run: (editor) => editor.chain().focus().addRowAfter().run() },
  { label: 'Add column left', inTable: true, run: (editor) => editor.chain().focus().addColumnBefore().run() },
  { label: 'Add column right', inTable: true, run: (editor) => editor.chain().focus().addColumnAfter().run() },
  { label: 'Delete row', inTable: true, run: (editor) => editor.chain().focus().deleteRow().run() },
  { label: 'Delete column', inTable: true, run: (editor) => editor.chain().focus().deleteColumn().run() },
  { label: 'Delete table', inTable: true, run: (editor) => editor.chain().focus().deleteTable().run() },
]

/** Formatting controls, task progress and the comments toggle. */
export class Toolbar {
  private readonly toggles: ToggleButton[] = []
  private readonly blockType: HTMLSelectElement
  private readonly tableMenu: HTMLSelectElement
  private readonly progress: HTMLButtonElement
  private readonly progressFill: HTMLElement
  private readonly progressLabel: HTMLElement
  private readonly comments: HTMLButtonElement
  private readonly commentCount: HTMLElement
  private readonly linkPopover: HTMLElement
  private readonly linkInput: HTMLInputElement

  constructor(
    private readonly element: HTMLElement,
    private readonly editor: Editor,
    callbacks: ToolbarCallbacks,
  ) {
    const chain = () => editor.chain().focus()

    this.blockType = h('select', { class: 'ld-select', title: 'Text style', 'aria-label': 'Text style' })
    for (const label of BLOCK_TYPES) {
      this.blockType.append(h('option', {}, label))
    }
    this.blockType.addEventListener('change', () => {
      const level = this.blockType.selectedIndex
      if (level === 0) {
        chain().setParagraph().run()
      } else {
        chain().setHeading({ level: level as 1 | 2 | 3 | 4 }).run()
      }
    })

    this.tableMenu = h('select', { class: 'ld-select ld-select-menu', title: 'Table', 'aria-label': 'Table' })
    this.tableMenu.append(h('option', { value: '' }, 'Table'))
    TABLE_ACTIONS.forEach((action, index) => this.tableMenu.append(h('option', { value: String(index) }, action.label)))
    this.tableMenu.addEventListener('change', () => {
      TABLE_ACTIONS[Number(this.tableMenu.value)]?.run(editor)
      this.tableMenu.value = ''
    })

    const toggle = (
      name: string,
      title: string,
      run: () => void,
      isActive: () => boolean,
      isEnabled?: () => boolean,
    ): HTMLButtonElement => {
      const element = button({ icon: name, title, class: 'ld-icon-button' }, run)
      this.toggles.push({ element, isActive, ...(isEnabled ? { isEnabled } : {}) })
      return element
    }
    const inCode = () => editor.isActive('codeBlock') || editor.isActive('rawBlock')

    this.linkInput = h('input', { class: 'ld-input', type: 'url', placeholder: 'https://…', 'aria-label': 'Link address' })
    this.linkPopover = h(
      'div',
      { class: 'ld-popover', hidden: true },
      this.linkInput,
      button({ label: 'Apply', title: 'Apply link', class: 'ld-button ld-button-primary' }, () => this.applyLink()),
      button({ label: 'Remove', title: 'Remove link', class: 'ld-button' }, () => {
        this.linkInput.value = ''
        this.applyLink()
      }),
    )
    this.linkInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        this.applyLink()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        this.linkPopover.hidden = true
        editor.commands.focus()
      }
    })

    this.progressFill = h('span', { class: 'ld-progress-fill' })
    this.progressLabel = h('span', { class: 'ld-progress-label' })
    this.progress = h(
      'button',
      { type: 'button', class: 'ld-progress', hidden: true },
      h('span', { class: 'ld-progress-bar' }, this.progressFill),
      this.progressLabel,
    )
    this.progress.addEventListener('click', () => callbacks.onNextTask())

    this.commentCount = h('span', { class: 'ld-count' })
    this.comments = h(
      'button',
      { type: 'button', class: 'ld-icon-button ld-comments-toggle', title: 'Show or hide comments' },
      icon('comment-discussion'),
      this.commentCount,
    )
    this.comments.addEventListener('click', () => callbacks.onToggleComments())

    const group = (...children: HTMLElement[]) => h('div', { class: 'ld-toolbar-group' }, ...children)
    element.append(
      group(this.blockType),
      group(
        toggle('bold', 'Bold', () => chain().toggleBold().run(), () => editor.isActive('bold'), () => !inCode()),
        toggle('italic', 'Italic', () => chain().toggleItalic().run(), () => editor.isActive('italic'), () => !inCode()),
        toggle('strikethrough', 'Strikethrough', () => chain().toggleStrike().run(), () => editor.isActive('strike'), () => !inCode()),
        toggle('code', 'Inline code', () => chain().toggleCode().run(), () => editor.isActive('code'), () => !inCode()),
        toggle('link', 'Link', () => this.toggleLinkPopover(), () => editor.isActive('link'), () => !inCode()),
      ),
      group(
        toggle('list-unordered', 'Bulleted list', () => chain().toggleBulletList().run(), () => editor.isActive('bulletList')),
        toggle('list-ordered', 'Numbered list', () => chain().toggleOrderedList().run(), () => editor.isActive('orderedList')),
        toggle('tasklist', 'Task list', () => chain().toggleTaskList().run(), () => editor.isActive('taskList')),
      ),
      group(
        toggle('quote', 'Quote', () => chain().toggleBlockquote().run(), () => editor.isActive('blockquote')),
        toggle('symbol-snippet', 'Code block', () => chain().toggleCodeBlock().run(), () => editor.isActive('codeBlock')),
        toggle('horizontal-rule', 'Divider', () => chain().setHorizontalRule().run(), () => false),
        this.tableMenu,
      ),
      h('div', { class: 'ld-toolbar-spacer' }),
      this.progress,
      this.comments,
      this.linkPopover,
    )
  }

  /** Reflects the editor's current selection in the controls. */
  update(): void {
    for (const { element, isActive, isEnabled } of this.toggles) {
      element.classList.toggle('ld-active', isActive())
      element.disabled = isEnabled ? !isEnabled() : false
    }
    const heading = this.editor.getAttributes('heading').level as number | undefined
    this.blockType.selectedIndex = this.editor.isActive('heading') && heading && heading <= 4 ? heading : 0
    this.blockType.disabled = this.editor.isActive('rawBlock')

    const inTable = this.editor.isActive('table')
    Array.from(this.tableMenu.options).forEach((option, index) => {
      const action = TABLE_ACTIONS[index - 1]
      option.disabled = action ? action.inTable !== inTable : false
    })
  }

  setProgress({ total, done }: TaskProgress): void {
    this.progress.hidden = total === 0
    const label = `${done} of ${total} tasks done`
    this.progress.title = total === done ? label : `${label}. Go to the next open task.`
    this.progress.setAttribute('aria-label', label)
    this.progress.classList.toggle('ld-progress-complete', total > 0 && total === done)
    this.progressFill.style.width = total === 0 ? '0' : `${(done / total) * 100}%`
    this.progressLabel.textContent = `${done}/${total}`
  }

  setComments(open: number, visible: boolean): void {
    this.commentCount.textContent = open > 0 ? String(open) : ''
    this.comments.classList.toggle('ld-active', visible)
    this.comments.setAttribute('aria-pressed', String(visible))
  }

  private toggleLinkPopover(): void {
    if (!this.linkPopover.hidden) {
      this.linkPopover.hidden = true
      return
    }
    this.linkInput.value = (this.editor.getAttributes('link').href as string | undefined) ?? ''
    this.linkPopover.hidden = false
    this.linkInput.focus()
    this.linkInput.select()
  }

  private applyLink(): void {
    const href = this.linkInput.value.trim()
    this.linkPopover.hidden = true
    const chain = this.editor.chain().focus().extendMarkRange('link')
    if (!href) {
      chain.unsetLink().run()
    } else if (this.editor.state.selection.empty && !this.editor.isActive('link')) {
      chain.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run()
    } else {
      chain.setLink({ href }).run()
    }
  }
}
