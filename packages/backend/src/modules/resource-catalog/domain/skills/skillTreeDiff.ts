// The difference between two versions of a skill's files, in the form the pages show every other diff in.

import { structuredPatch } from 'diff'

export type SkillVersionTextEntry =
  | { readonly kind: 'text'; readonly content: string }
  | { readonly kind: 'binary'; readonly hash: string }

function sameEntry(
  a: SkillVersionTextEntry | undefined,
  b: SkillVersionTextEntry | undefined,
): boolean {
  if (a === undefined || b === undefined) return false
  if (a.kind === 'text' && b.kind === 'text') return a.content === b.content
  if (a.kind === 'binary' && b.kind === 'binary') return a.hash === b.hash
  return false // text that became binary, or the other way round, has changed
}

/** `diff --git a/<p> b/<p>` blocks, in path order; a binary change is named, not shown. */
export function gitStyleDirDiff(
  a: ReadonlyMap<string, SkillVersionTextEntry>,
  b: ReadonlyMap<string, SkillVersionTextEntry>,
): string {
  const paths = Array.from(new Set([...a.keys(), ...b.keys()])).sort()
  const blocks: string[] = []
  for (const path of paths) {
    const before = a.get(path)
    const after = b.get(path)
    if (sameEntry(before, after)) continue
    const header = `diff --git a/${path} b/${path}`
    if (before?.kind === 'binary' || after?.kind === 'binary') {
      blocks.push(`${header}\nBinary files a/${path} and b/${path} differ`)
      continue
    }
    const patch = structuredPatch(path, path, before?.content ?? '', after?.content ?? '', '', '', {
      context: 3,
    })
    const lines: string[] = [
      header,
      `--- ${before === undefined ? '/dev/null' : `a/${path}`}`,
      `+++ ${after === undefined ? '/dev/null' : `b/${path}`}`,
    ]
    for (const hunk of patch.hunks) {
      lines.push(
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
        ...hunk.lines,
      )
    }
    blocks.push(lines.join('\n'))
  }
  return blocks.join('\n')
}
