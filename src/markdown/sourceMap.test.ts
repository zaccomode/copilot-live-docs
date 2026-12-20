import type { Node as PMNode } from '@tiptap/pm/model'
import { Transform } from '@tiptap/pm/transform'
import { describe, expect, it } from 'vitest'
import { MarkdownCodec } from './codec.ts'
import { diffNodes, SourceMap } from './sourceMap.ts'

const codec = new MarkdownCodec()

const corpus: Record<string, string> = {
  plan: [
    '---',
    'title: Release plan',
    'owner: platform',
    '---',
    '',
    '# Release plan',
    '',
    'Some *emphasis*, **strong**, `code`, ~~strike~~ and a [link](https://example.com "Title").',
    'A second line with snake_case, a * b * c and [brackets].',
    '',
    '## Tasks',
    '',
    '* [ ] Draft the design',
    '* [x] Review   with the team',
    '    * [ ] Follow up on comments',
    '* [ ] Ship it',
    '',
    '1) First',
    '2) Second',
    '',
    '```ts',
    'const value = a_b * 2 // [x] not a task',
    '```',
    '',
    '| Name | State |',
    '|------|:-----:|',
    '| api  | done  |',
    '',
    '> A quote',
    '> on two lines',
    '',
    '<details>',
    '<summary>More</summary>',
    '',
    'Hidden body with <kbd>Ctrl</kbd> key.',
    '',
    '</details>',
    '',
    'See [the spec][spec].',
    '',
    '[spec]: https://example.com/spec',
    '[other]: https://example.com/other',
    '',
    'Final   paragraph',
    '===',
    '',
  ].join('\n'),
  setext: 'Title\n=====\n\nSub\n---\n',
  tight: 'para\n# Heading\ntext\n- list\n',
  loose: '- a\n\n- b\n\n\n\nafter gaps\n',
  noTrailingNewline: '# Title\n\nlast line',
  leadingBlank: '\n\n# Title\n',
  onlySpace: '\n\n',
  empty: '',
  indented: 'Text\n\n    indented code\n\n\ttabbed code\n',
  hardBreaks: 'one  \ntwo\\\nthree\n',
  rules: 'a\n\n---\n\n***\n\n___\n',
}

function docOf(map: SourceMap): PMNode {
  return codec.schema.topNodeType.create(null, map.nodes())
}

function positionOf(doc: PMNode, text: string): number {
  let found = -1
  doc.descendants((node, pos) => {
    if (found === -1 && node.isText && node.text?.includes(text)) {
      found = pos + (node.text.indexOf(text) ?? 0)
    }
  })
  if (found === -1) {
    throw new Error(`"${text}" not found`)
  }
  return found
}

function insert(map: SourceMap, before: string, text: string): SourceMap {
  const doc = docOf(map)
  const transform = new Transform(doc).insert(positionOf(doc, before), codec.schema.text(text))
  return map.rebase(transform.doc)
}

function changedLines(before: string, after: string): string[] {
  const previous = new Set(before.split('\n'))
  return after.split('\n').filter((line) => !previous.has(line))
}

describe('source preservation', () => {
  it.each(Object.entries(corpus))('reproduces %s byte for byte', (_name, source) => {
    const map = SourceMap.parse(codec, source)
    expect(map.toString()).toBe(source)
    expect(map.rebase(docOf(map)).toString()).toBe(source)
  })

  it('keeps blocks the editor cannot represent as source', () => {
    const kinds = SourceMap.parse(codec, corpus.plan ?? '')
      .nodes()
      .filter((node) => node.type.name === 'rawBlock')
      .map((node) => `${node.attrs.kind}:${node.textContent.split('\n')[0]}`)
    expect(kinds).toEqual([
      'frontmatter:---',
      'html:<details>',
      'markdown:Hidden body with <kbd>Ctrl</kbd> key.',
      'html:</details>',
      'markdown:[spec]: https://example.com/spec',
    ])
  })

  it('resolves reference links through definitions elsewhere in the document', () => {
    const paragraph = SourceMap.parse(codec, corpus.plan ?? '')
      .nodes()
      .find((node) => node.textContent === 'See the spec.')
    expect(JSON.stringify(paragraph?.toJSON())).toContain('https://example.com/spec')
  })
})

describe('editing', () => {
  const source = corpus.plan ?? ''

  it('rewrites only the block that was edited', () => {
    const after = insert(SourceMap.parse(codec, source), 'A quote', 'Edited: ').toString()
    expect(changedLines(source, after)).toEqual(['> Edited: A quote'])
    expect(after.length).toBe(source.length + 'Edited: '.length)
  })

  it('does not add escapes the Markdown does not need', () => {
    const after = insert(SourceMap.parse(codec, source), 'A second line', 'X').toString()
    expect(changedLines(source, after)).toEqual(['XA second line with snake_case, a * b * c and [brackets].'])
  })

  it('keeps escapes that change the meaning', () => {
    const map = insert(SourceMap.parse(codec, 'plain\n'), 'plain', '*not emphasis* <b> ')
    const text = map.toString()
    expect(SourceMap.parse(codec, text).nodes()[0]?.textContent).toBe('*not emphasis* <b> plain')
  })

  it('ticks a task by changing one character', () => {
    const map = SourceMap.parse(codec, source)
    const doc = docOf(map)
    let target = -1
    doc.descendants((node, pos) => {
      if (node.type.name === 'taskItem' && node.textContent === 'Follow up on comments') {
        target = pos
      }
    })
    const ticked = new Transform(doc).setNodeAttribute(target, 'checked', true).doc
    const after = map.rebase(ticked).toString()
    expect(after).toBe(source.replace('    * [ ] Follow up', '    * [x] Follow up'))

    const unticked = new Transform(ticked).setNodeAttribute(target, 'checked', false).doc
    expect(map.rebase(ticked).rebase(unticked).toString()).toBe(source)
  })

  it('still edits in place once the editor has added its empty last paragraph', () => {
    const map = SourceMap.parse(codec, source)
    const empty = codec.schema.nodes.paragraph?.create()
    if (!empty) {
      throw new Error('no paragraph type')
    }
    const doc = new Transform(docOf(map)).insert(docOf(map).content.size, empty).doc
    let target = -1
    doc.descendants((node, pos) => {
      if (node.type.name === 'taskItem' && node.textContent.startsWith('Review')) {
        target = pos
      }
    })
    const ticked = new Transform(doc).setNodeAttribute(target, 'checked', false).doc
    expect(map.rebase(ticked).toString()).toBe(source.replace('* [x] Review', '* [ ] Review'))

    const edited = new Transform(doc).insert(positionOf(doc, 'A quote'), codec.schema.text('Edited: ')).doc
    expect(changedLines(source, map.rebase(edited).toString())).toEqual(['> Edited: A quote'])
  })

  it('separates inserted blocks and keeps the rest intact', () => {
    const map = SourceMap.parse(codec, 'one\n\ntwo\n')
    const doc = docOf(map)
    const paragraph = codec.schema.nodes.paragraph?.create(null, codec.schema.text('new'))
    if (!paragraph) {
      throw new Error('no paragraph type')
    }
    const first = doc.firstChild?.nodeSize ?? 0
    expect(map.rebase(new Transform(doc).insert(first, paragraph).doc).toString()).toBe('one\n\nnew\n\ntwo\n')
    expect(map.rebase(new Transform(doc).insert(doc.content.size, paragraph).doc).toString()).toBe(
      'one\n\ntwo\n\nnew\n',
    )
    expect(map.rebase(new Transform(doc).insert(0, paragraph).doc).toString()).toBe('new\n\none\n\ntwo\n')
  })

  it('does not let an edited block merge into a tightly joined neighbour', () => {
    const after = insert(SourceMap.parse(codec, corpus.tight ?? ''), 'para', 'my ').toString()
    expect(after).toBe('my para\n\n# Heading\ntext\n- list\n')
    expect(SourceMap.parse(codec, after).nodes().map((node) => node.type.name)).toEqual([
      'paragraph',
      'heading',
      'paragraph',
      'bulletList',
    ])
  })

  it('removes deleted blocks and ignores empty paragraphs', () => {
    const map = SourceMap.parse(codec, 'one\n\ntwo\n\nthree\n')
    const doc = docOf(map)
    const first = doc.firstChild?.nodeSize ?? 0
    const second = doc.child(1).nodeSize
    expect(map.rebase(new Transform(doc).delete(first, first + second).doc).toString()).toBe('one\n\nthree\n')

    const empty = codec.schema.nodes.paragraph?.create()
    if (!empty) {
      throw new Error('no paragraph type')
    }
    expect(map.rebase(new Transform(doc).insert(doc.content.size, empty).doc).toString()).toBe('one\n\ntwo\n\nthree\n')
  })

  it('writes source blocks back verbatim when their text is edited', () => {
    const after = insert(SourceMap.parse(codec, source), 'owner: platform', 'status: draft\n').toString()
    expect(after).toBe(source.replace('owner: platform', 'status: draft\nowner: platform'))
  })

  it('keeps a missing final newline missing', () => {
    const after = insert(SourceMap.parse(codec, corpus.noTrailingNewline ?? ''), 'last line', 'the ').toString()
    expect(after).toBe('# Title\n\nthe last line')
  })
})

describe('external updates', () => {
  it('reuses nodes for blocks whose source did not change', () => {
    const before = SourceMap.parse(codec, 'one\n\n- [ ] task\n\nthree\n')
    const after = SourceMap.parse(codec, 'one\n\n- [x] task\n\nthree\n\nfour\n', before)
    expect(after.nodes()[0]).toBe(before.nodes()[0])
    expect(after.nodes()[2]).toBe(before.nodes()[2])
    expect(diffNodes(before.nodes(), after.nodes())).toEqual([
      { from: 3, to: 3, nodes: [after.nodes()[3]] },
      { from: 1, to: 2, nodes: [after.nodes()[1]] },
    ])
  })

  it('recognises its own edits when they come back from the document', () => {
    const edited = insert(SourceMap.parse(codec, 'one\n\ntwo\n'), 'two', 'number ')
    const echoed = SourceMap.parse(codec, edited.toString(), edited)
    expect(diffNodes(edited.nodes(), echoed.nodes())).toEqual([])
  })

  it('reports no change for identical documents and a full swap for different ones', () => {
    const a = SourceMap.parse(codec, 'one\n\ntwo\n').nodes()
    const b = SourceMap.parse(codec, 'three\n').nodes()
    expect(diffNodes(a, a)).toEqual([])
    expect(diffNodes(a, b)).toEqual([{ from: 0, to: 2, nodes: b }])
  })
})
