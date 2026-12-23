// RFC-049 PR-A — locks in that `buildProtocolBlock` now iterates the
// registered OutputKindHandler set for prompt-side guidance instead of
// hard-coding markdown_file branches inline.
//
// The protocol-test suite already covers the EXTERNAL behavior (output
// matches the legacy text). This file locks the INTERNAL contract that the
// guidance text now comes from handlers, which is what makes future kind
// additions a one-file change.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildProtocolBlock } from '@agent-workflow/shared'
import { blindClauses, brokenClauses, type SourceLock } from './helpers/sourceLock'

const LOCKS = {
  // The guidance of a kind is its handler's; prompt.ts groups the ports by parsed kind and holds no kind's words.
  prompt: {
    says: ["from './outputKinds'", 'groupPortsByParsedKind', 'buildPromptGuidance'],
    never: [
      'USE A FILE-WRITING TOOL',
      'write the file first, then place ONLY',
      'groupPortsByKind(',
    ],
  },
} satisfies Record<string, SourceLock>

describe('RFC-049 buildProtocolBlock — handler dispatch', () => {
  test('declares only string/markdown → no markdown_file guidance appears', () => {
    const block = buildProtocolBlock(['a', 'b'], { a: 'string', b: 'markdown' })
    expect(block).not.toContain('For ports declared `markdown_file` above')
    expect(block).not.toContain('USE A FILE-WRITING TOOL')
    expect(block).not.toContain('two-step protocol')
  })

  test('declares a markdown_file port → path<md> handler contributes file-first guidance', () => {
    // RFC-080: buildProtocolBlock now dispatches via the parametric registry.
    // 'markdown_file' folds to path<md> at parse time, so the PATH handler's
    // two-step guidance is emitted (text differs from the legacy markdownFile
    // handler but is semantically equivalent — D1).
    const block = buildProtocolBlock(['report'], { report: 'markdown_file' })
    expect(block).toContain('For path-kind ports above')
    expect(block).toContain('`report` (extension .md/.markdown)')
    expect(block).toContain('USE A FILE-WRITING TOOL')
    expect(block).toContain('two-step protocol')
  })

  test('zero outputKinds map → equivalent to all-string (no kind-specific guidance)', () => {
    const block = buildProtocolBlock(['summary'])
    expect(block).not.toContain('For ports declared `markdown_file` above')
    expect(block).not.toContain('USE A FILE-WRITING TOOL')
    // The bare bullet for string ports still renders.
    expect(block).toContain('  - summary\n')
  })
})

describe('RFC-049 — prompt.ts holds no guidance of a kind', () => {
  test('it groups the ports by parsed kind and asks their handlers', () => {
    const source = readFileSync(join(import.meta.dir, '../src/prompt.ts'), 'utf8')
    expect(brokenClauses(source, LOCKS.prompt)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
