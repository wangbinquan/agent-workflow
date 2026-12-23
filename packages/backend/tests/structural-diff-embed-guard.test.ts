// RFC-083 PR-C/T13 — source guards for the single-binary grammar embed + the
// WASM-only rule. These lock wiring that the unit tests can't observe (the embed
// only materializes during `bun build --compile`) and that the binary smoke
// can't either (it runs `version`, not a structural diff).

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const read = (path: string): string =>
  readFileSync(resolve(import.meta.dir, '..', '..', '..', path), 'utf8')

const LANG = 'packages/backend/src/modules/workspace-insight/engine/lang'
// Native bindings would reintroduce the per-arch prebuild matrix that the single-binary distribution exists to avoid
// (design §0). `web-tree-sitter` is fine; a bare `tree-sitter` / `node-tree-sitter` is not.
const wasmOnly = (file: string): PlacedLock => ({
  at: `${LANG}/${file}`,
  never: [
    [/from ['"]tree-sitter['"]/, "import Parser from 'tree-sitter'"],
    [/node-tree-sitter/, "import Parser from 'node-tree-sitter'"],
  ],
})

const LOCKS = {
  // The build embeds the runtime and the grammar wasms into GRAMMAR_FILES…
  build: {
    at: 'scripts/build-binary.ts',
    says: ['GRAMMAR_FILES', 'grammarWasmPaths', 'tree-sitter-wasms', 'web-tree-sitter'],
  },
  // …the committed stub exports the same name…
  stub: {
    at: 'packages/backend/src/platform/embedded/embeddedFiles.generated.ts',
    says: ['export const GRAMMAR_FILES: Record<string, string> = {}'],
  },
  // …and the binary reads its bunfs paths.
  grammars: {
    at: `${LANG}/grammars.ts`,
    says: [
      "import { GRAMMAR_FILES, IS_EMBEDDED } from '@/platform/embedded/embeddedFiles.generated'",
      'if (IS_EMBEDDED)',
    ],
  },
  parser: wasmOnly('parser.ts'),
  extract: wasmOnly('extract.ts'),
  queries: wasmOnly('queries.ts'),
} satisfies Record<string, PlacedLock>

describe('grammar embed wiring (T13)', () => {
  test('the binary carries the grammars, and no source takes the native tree-sitter', () => {
    expect(brokenPlaces(read, LOCKS)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
