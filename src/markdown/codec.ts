import { getSchema, type AnyExtension } from '@tiptap/core'
import { MarkdownManager } from '@tiptap/markdown'
import { Fragment, type Node as PMNode, type Schema } from '@tiptap/pm/model'
import { Marked, type Token } from 'marked'
import { createExtensions, type RawBlockKind } from './extensions.ts'

/** One top-level block of Markdown source. */
export interface SourceBlock {
  /** Source text without trailing whitespace. */
  body: string
  /** The whitespace that followed it. */
  trail: string
  /** Set when the block must be kept as source rather than parsed. */
  raw?: RawBlockKind
}

export interface SplitResult {
  /** Whitespace before the first block. */
  prefix: string
  blocks: SourceBlock[]
  /** Link reference definitions, which give other blocks their meaning. */
  defs: string
}

const FRONT_MATTER = /^---[ \t]*\n(?![ \t]*\n)[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?=\n|$)/
const TRAILING_SPACE = /\s*$/
const ESCAPE_KINDS: [RegExp, string][] = [
  [/\\_/g, '_'],
  [/\\\*/g, '*'],
  [/\\\[/g, '['],
  [/\\\]/g, ']'],
  [/\\~/g, '~'],
  [/&amp;/g, '&'],
  [/&lt;/g, '<'],
  [/&gt;/g, '>'],
]
const ANY_ESCAPE = /\\[_*[\]~]|&(?:amp|lt|gt);/

function splitTrail(raw: string): { body: string; trail: string } {
  const index = TRAILING_SPACE.exec(raw)?.index ?? raw.length
  return { body: raw.slice(0, index), trail: raw.slice(index) }
}

function hasInlineHtml(token: Token): boolean {
  const children: Token[] = []
  const candidate = token as { tokens?: unknown; items?: unknown; header?: unknown; rows?: unknown }
  for (const list of [candidate.tokens, candidate.items, candidate.header]) {
    if (Array.isArray(list)) {
      children.push(...(list as Token[]))
    }
  }
  if (Array.isArray(candidate.rows)) {
    for (const row of candidate.rows as Token[][]) {
      children.push(...row)
    }
  }
  return children.some((child) => child.type === 'html' || hasInlineHtml(child))
}

/**
 * Converts between Markdown source and editor nodes one top-level block at a
 * time, so that blocks nobody touched can be written back byte for byte.
 */
export class MarkdownCodec {
  readonly extensions: AnyExtension[]
  readonly schema: Schema
  private readonly marked: Marked
  private readonly manager: MarkdownManager

  /** Pass the editor's own schema so that parsed nodes can be put straight into its document. */
  constructor(extensions: AnyExtension[] = createExtensions(), schema: Schema = getSchema(extensions)) {
    this.extensions = extensions
    this.schema = schema
    this.marked = new Marked()
    this.manager = new MarkdownManager({ extensions, marked: this.marked as never })
  }

  /** Splits source into top-level blocks whose text adds back up to the source exactly. */
  split(source: string): SplitResult {
    const blocks: SourceBlock[] = []
    const defs: string[] = []
    let prefix = ''
    let rest = source

    const frontMatter = FRONT_MATTER.exec(source)
    if (frontMatter) {
      blocks.push({ body: frontMatter[0], trail: '', raw: 'frontmatter' })
      rest = source.slice(frontMatter[0].length)
    }

    let previousToken: Token | undefined
    for (const token of this.lex(rest)) {
      const last = blocks.at(-1)
      if (token.type === 'space') {
        if (last) {
          last.trail += token.raw
        } else {
          prefix += token.raw
        }
        continue
      }
      const { body, trail } = splitTrail(token.raw)
      if (body === '') {
        if (last) {
          last.trail += token.raw
        } else {
          prefix += token.raw
        }
        continue
      }
      if (token.type === 'def') {
        defs.push(body)
        if (last && previousToken?.type === 'def' && !last.trail.includes('\n\n')) {
          last.body += last.trail + body
          last.trail = trail
        } else {
          blocks.push({ body, trail, raw: 'markdown' })
        }
      } else if (token.type === 'html') {
        blocks.push({ body, trail, raw: 'html' })
      } else if (hasInlineHtml(token)) {
        blocks.push({ body, trail, raw: 'markdown' })
      } else {
        blocks.push({ body, trail })
      }
      previousToken = token
    }

    const rebuilt = prefix + blocks.map((block) => block.body + block.trail).join('')
    if (rebuilt !== source) {
      // The lexer did not account for every character; keep the whole document as source.
      const whole = splitTrail(source)
      return { prefix: '', blocks: whole.body ? [{ ...whole, raw: 'markdown' }] : [], defs: '' }
    }
    return { prefix, blocks, defs: defs.join('\n') }
  }

  /** Editor nodes for one block. Falls back to a source block when the rich form would not survive a save. */
  parseBlock(block: SourceBlock, defs = ''): PMNode[] {
    if (block.raw) {
      return [this.rawBlock(block.body, block.raw)]
    }
    try {
      const nodes = this.parseNodes(block.body, defs)
      if (nodes.length === 0) {
        return [this.rawBlock(block.body, 'markdown')]
      }
      const reparsed = this.parseNodes(nodes.map((node) => this.serializeNode(node)).join('\n\n'), defs)
      if (!Fragment.fromArray(reparsed).eq(Fragment.fromArray(nodes))) {
        return [this.rawBlock(block.body, 'markdown')]
      }
      return nodes
    } catch {
      return [this.rawBlock(block.body, 'markdown')]
    }
  }

  /** Markdown for one top-level node; empty when the node has no Markdown form. */
  serializeNode(node: PMNode): string {
    if (node.type.name === 'rawBlock') {
      return node.textContent.replace(TRAILING_SPACE, '')
    }
    if (node.type.name === 'paragraph' && node.content.size === 0) {
      return ''
    }
    const markdown = this.manager
      .serialize({ type: 'doc', content: [node.toJSON()] })
      .replace(/^\n+/, '')
      .replace(TRAILING_SPACE, '')
    return node.type.spec.code ? markdown : this.tidyEscapes(markdown)
  }

  /** Parses pasted or inserted Markdown into nodes, without source tracking. */
  parseFragment(markdown: string): PMNode[] {
    const { blocks, defs } = this.split(markdown.replace(/\r\n?/g, '\n'))
    return blocks.flatMap((block) => this.parseBlock(block, defs))
  }

  private lex(source: string): Token[] {
    return new this.marked.Lexer(this.marked.defaults).lex(source)
  }

  private rawBlock(text: string, kind: RawBlockKind): PMNode {
    const type = this.schema.nodes.rawBlock
    if (!type) {
      throw new Error('The rawBlock node is missing from the schema')
    }
    return type.create({ kind }, text ? this.schema.text(text) : null)
  }

  private parseNodes(markdown: string, defs: string): PMNode[] {
    const json = this.manager.parse(defs ? `${markdown}\n\n${defs}` : markdown)
    return (json.content ?? []).map((content) => {
      const node = this.schema.nodeFromJSON(content)
      node.check()
      return node
    })
  }

  /** Removes escapes the serializer adds defensively, keeping only those the parser needs. */
  private tidyEscapes(markdown: string): string {
    if (!ANY_ESCAPE.test(markdown)) {
      return markdown
    }
    const reference = JSON.stringify(this.manager.parse(markdown))
    const same = (candidate: string) =>
      JSON.stringify(this.manager.parse(candidate)) === reference &&
      !this.lex(candidate).some((token) => token.type === 'html' || hasInlineHtml(token))
    const all = ESCAPE_KINDS.reduce((text, [pattern, plain]) => text.replace(pattern, plain), markdown)
    if (same(all)) {
      return all
    }
    let result = markdown
    for (const [pattern, plain] of ESCAPE_KINDS) {
      const candidate = result.replace(pattern, plain)
      if (candidate !== result && same(candidate)) {
        result = candidate
      }
    }
    return result
  }
}
