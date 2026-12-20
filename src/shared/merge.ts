import { diff3Merge } from 'node-diff3'

/**
 * Three-way line merge of the editor's text (`mine`) and the document's text
 * (`theirs`) over their common ancestor. Where both changed the same lines the
 * document wins, because that edit has already been committed.
 */
export function mergeText(base: string, mine: string, theirs: string): string {
  if (mine === base) {
    return theirs
  }
  if (theirs === base || theirs === mine) {
    return mine
  }
  const regions = diff3Merge(splitLines(mine), splitLines(base), splitLines(theirs), {
    excludeFalseConflicts: true,
  })
  let merged = ''
  for (const region of regions) {
    merged += (region.ok ?? region.conflict.b).join('')
  }
  return merged
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/(?<=\n)/)
}
