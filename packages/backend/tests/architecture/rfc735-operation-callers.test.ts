// RFC-735 — every operation a port, a service, a class or an untyped value declares is called by production.
//
// Eighty-nine were not. Each of them had an implementation to keep up, a line in the contract that promised more than the product does,
// and often a test that proved it. What only a test needs belongs in `tests/helpers/`; an operation that no feature calls goes with
// its implementation. The limit is in `architecture/counts.json`, measured by the same function.
//
// Coverage: every production file of the backend but the frozen sources of the released upgrade paths. A name that some other type
// has too hides an operation (`operationCallers.ts` says why); this guard is about the names that stand for one thing.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { backendUnits, packageUnits, sourceUnit } from './census'
import { EXPORT_READER_ROOTS } from './exportReaders'
import { operationCallers } from './operationCallers'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
/** The first scan reads and parses every production file. */
const CORPUS_TIMEOUT = 30_000

/** Operations that production offers to tests alone, because nothing else reaches the state they show or set. */
const TEST_SEAMS: readonly string[] = []

describe('RFC-735 operations of the backend', () => {
  test(
    'each has a caller; the test seams are the listed ones',
    () => {
      const owned = backendUnits(REPO_ROOT)
      const readers = EXPORT_READER_ROOTS.flatMap((root) => packageUnits(REPO_ROOT, root))
      expect(owned.length).toBeGreaterThanOrEqual(3000)
      expect(readers.length).toBeGreaterThanOrEqual(300)
      expect(operationCallers(owned, readers)).toEqual({ uncalled: [], testSeams: [...TEST_SEAMS] })
    },
    CORPUS_TIMEOUT,
  )
})

// ── the predicate, on made-up files ──────────────────────────────────────────────────────────────────────────────────

const file = (path: string, text: string) => sourceUnit(`packages/backend/src/${path}`, text)
const PORT = file(
  'modules/x/application/ports/store.ts',
  'export interface Store { settle(): void }',
)
const SETTLE = ['modules/x/application/ports/store.ts#Store.settle']
const uncalled = (...texts: readonly string[]) =>
  operationCallers([
    PORT,
    ...texts.map((text, index) => file(`modules/x/domain/${index}.ts`, text)),
  ]).uncalled

describe('RFC-735 what calls an operation', () => {
  const forms: ReadonlyArray<readonly [string, string]> = [
    ['a call', 'store.settle()'],
    ['an optional call', 'store?.settle?.()'],
    ['handing it on', 'run(store.settle)'],
    ['a member in brackets', "store['settle']()"],
    ['taking it out', 'const { settle } = store'],
    ['taking it out under another name', 'const { settle: finish } = store'],
    ['a parameter that takes it out', 'function f({ settle }: Store) { settle() }'],
  ]
  for (const [title, text] of forms) test(title, () => expect(uncalled(text)).toEqual([]))

  test('negative control: nothing else is a call', () => {
    for (const text of [
      '',
      '// store.settle()',
      "const name = 'settle'",
      'const store: Store = { settle() {} }',
      'const store: Store = { settle: () => {} }',
      'const store = { ...other }',
      'const next: Store = { settle: store.settle }',
      'function settle() {}\nsettle()',
      "type S = Store['settle']",
    ])
      expect(uncalled(text), text).toEqual(SETTLE)
    // The class that provides it declares one more.
    expect(uncalled('class Memory implements Store { settle() {} }')).toEqual([
      ...SETTLE,
      'modules/x/domain/0.ts#Memory.settle',
    ])
  })

  test('a script or an end-to-end test may be the caller', () => {
    const script = sourceUnit('scripts/tool.ts', 'store.settle()')
    expect(operationCallers([PORT], [script]).uncalled).toEqual([])
  })
})

describe('RFC-735 what declares an operation', () => {
  const declared = (text: string) => operationCallers([file('modules/x/domain/a.ts', text)])

  test('every form is judged', () => {
    for (const [holder, text] of [
      ['A', 'interface A { idle(): void }'],
      ['A', 'interface A { idle?(): void }'],
      ['A', 'interface A { readonly idle: () => void }'],
      ['A', 'interface A { idle: (() => void) | null }'],
      ['A', 'type A = { idle(): void } & B'],
      ['A.inner', 'interface A { readonly inner: { idle(): void } }'],
      ['make', 'function make(input: { readonly idle: () => void }) {}'],
      ['A', 'class A { idle() {} }'],
      ['A', 'class A { idle = () => {} }'],
      ['A', 'class A { private readonly idle: () => void }'],
      ['A', 'class A { get idle() { return 1 } }'],
      ['a', 'const a = { idle() {} }'],
      ['a', 'const a = { get idle() { return 1 } }'],
      ['a.inner', 'const a = { inner: { idle: () => {} } } as const'],
      ['make', 'function make() { const b = 1; return { idle: () => b } }'],
      ['make', 'const make = () => ({ idle() {} })'],
      ['A.make', 'class A { make() { return { idle() {} } } }\nnew A().make()'],
    ] as const)
      expect(declared(text).uncalled, text).toEqual([`modules/x/domain/a.ts#${holder}.idle`])
  })

  test('data is not: whether a field is read is another question', () => {
    for (const text of [
      'interface A { readonly idle: string }',
      'interface A { readonly idle: Handler }',
      'class A { idle = 1 }',
      'const a = { idle: 1 }',
    ])
      expect(declared(text).uncalled, text).toEqual([])
  })

  test('a value of a named type, or one handed on at once, only provides what its type declares', () => {
    for (const text of [
      'const a: A = { idle() {} }',
      'const a: A = { get idle() { return 1 } }',
      'function make(): A { return { idle() {} } }',
      'const make = (): A => ({ idle() {} })',
      'run({ idle() {} })',
      'list.map(() => ({ idle() {} }))',
    ])
      expect(declared(text).uncalled, text).toEqual([])
  })

  test('a test seam is listed apart, the frozen upgrade sources are left alone', () => {
    expect(declared('interface A { dropForTests(): void }')).toEqual({
      uncalled: [],
      testSeams: ['modules/x/domain/a.ts#A.dropForTests'],
    })
    const frozen = file('platform/persistence/migration/a.ts', 'interface A { idle(): void }')
    expect(operationCallers([frozen])).toEqual({ uncalled: [], testSeams: [] })
  })
})
