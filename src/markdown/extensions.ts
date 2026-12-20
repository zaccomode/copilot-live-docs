import { Node, type AnyExtension } from '@tiptap/core'
import { Image } from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { StarterKit } from '@tiptap/starter-kit'

export type RawBlockKind = 'frontmatter' | 'html' | 'markdown'

/**
 * Holds Markdown source the rich editor cannot represent without losing
 * information (front matter, HTML, link definitions). It is shown and edited
 * as source and written back verbatim.
 */
export const RawBlock = Node.create({
  name: 'rawBlock',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  isolating: true,

  addAttributes() {
    return {
      kind: {
        default: 'markdown',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-raw-block') ?? 'markdown',
        renderHTML: (attributes: { kind: RawBlockKind }) => ({ 'data-raw-block': attributes.kind }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'pre[data-raw-block]', preserveWhitespace: 'full' as const }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['pre', { ...HTMLAttributes, class: 'ld-raw-block', spellcheck: 'false' }, ['code', 0]]
  },

  addKeyboardShortcuts() {
    return {
      // Enter inserts a newline instead of splitting the block.
      Enter: ({ editor }) => {
        if (!editor.isActive(this.name)) {
          return false
        }
        return editor.commands.insertContent('\n')
      },
    }
  },
})

export interface ExtensionOptions {
  /** Maps an image path from the document to a URL the editor can load. */
  resolveImage?: (source: string) => string
}

export function createExtensions(options: ExtensionOptions = {}): AnyExtension[] {
  const resolveImage = options.resolveImage ?? ((source: string) => source)
  const DocumentImage = Image.extend({
    addAttributes() {
      return {
        ...this.parent?.(),
        src: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-src') ?? element.getAttribute('src'),
          renderHTML: (attributes: { src?: string | null }) =>
            attributes.src ? { src: resolveImage(attributes.src), 'data-src': attributes.src } : {},
        },
      }
    },
  })

  return [
    StarterKit.configure({
      // Undo/redo belongs to the VS Code text document, which is the source of truth.
      undoRedo: false,
      underline: false,
      link: { openOnClick: false, autolink: true, linkOnPaste: true },
      codeBlock: { HTMLAttributes: { spellcheck: 'false' } },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ table: { resizable: false } }),
    DocumentImage.configure({ inline: true }),
    RawBlock,
  ]
}
