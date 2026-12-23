// RFC-735 (RFC-733 design §1.3, §1.5) — every name a backend file exports has a reader.
//
// 995 exported names had none, and 868 re-exports offered a second name nobody took. They cost reading time (which of two is the
// real one?), and 516 of the 995 were read by tests: those tests proved a copy that the product never runs. A name goes when its
// last reader goes; what only a test needs belongs in `tests/helpers/`. The limits are in `architecture/counts.json`, measured by
// the same function; this file names the offenders and proves that the function sees every form of reading.
//
// Coverage: every production file of the backend but the frozen sources of the released upgrade paths (`exportReaders.ts`).
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { backendUnits, packageUnits, sourceUnit } from './census'
import { EXPORT_READER_ROOTS, exportReaders } from './exportReaders'
import { modulesReachedInto, testReach } from './testReach'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
/** The first scan reads and parses every production file. */
const CORPUS_TIMEOUT = 30_000

/** What production offers to tests alone: a process-wide memory that a test must empty, or a fact that it must be able to set. */
const TEST_SEAMS = [
  'modules/identity-access/infrastructure/oidc/endpoints.ts#clearEndpointCachesForTests',
  'modules/resource-catalog/infrastructure/local/filePluginInstallation.ts#resetNpmProbeCacheForTests',
  'modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts#resetOpencodeBinaryVersionsForTests',
  'platform/execution/local/daemonLock.ts#writePidFileForTest',
  'platform/execution/local/windowsJobObject.ts#resetKernel32CacheForTests',
  'platform/health/recoveryCounters.ts#__resetRecoveryCountersForTest',
  'platform/http/routeRegistry.ts#captureRouteMetaRegistryForTests',
  'platform/http/routeRegistry.ts#restoreRouteMetaRegistryForTests',
  'platform/logging/logger.ts#resetLoggerForTest',
  'platform/logging/logger.ts#setLoggerStdoutWriterForTest',
  'platform/operations/catalog.ts#captureOperationCatalogForTests',
  'platform/operations/catalog.ts#restoreOperationCatalogForTests',
  'platform/persistence/archive.ts#resetTarProbeForTests',
  'platform/persistence/postgresqlDatabaseClient.ts#resetPostgresqlGenerationWriteCacheForTests',
  'platform/workspace/local/gitVersion.ts#__setCachedGitCapabilitiesForTesting',
]

describe('RFC-735 exported names of the backend', () => {
  test(
    'each has a reader, each second name a taker; the test seams are the listed ones',
    () => {
      const owned = backendUnits(REPO_ROOT)
      const readers = EXPORT_READER_ROOTS.flatMap((root) => packageUnits(REPO_ROOT, root))
      expect(owned.length).toBeGreaterThanOrEqual(3000)
      expect(readers.length).toBeGreaterThanOrEqual(300)
      const { unread, untaken, testSeams } = exportReaders(owned, readers)
      expect(unread).toEqual([])
      expect(untaken).toEqual([])
      // Exact both ways: a seam that is gone leaves the list, a new one is added here with a name that says so.
      expect(testSeams).toEqual(TEST_SEAMS)
    },
    CORPUS_TIMEOUT,
  )
})

// ── the predicate, on made-up files ──────────────────────────────────────────────────────────────────────────────────

const SRC = 'packages/backend/src/'
const file = (path: string, text: string) => sourceUnit(SRC + path, text)
const DECLARES = file('modules/x/domain/a.ts', 'export const used = 1\nexport const idle = 2\n')
const idle = ['modules/x/domain/a.ts#idle']

describe('RFC-735 what reads a name', () => {
  const forms: ReadonlyArray<readonly [string, string]> = [
    ['a named import', "import { used } from './a'\nrun(used)"],
    ['a renamed import', "import { used as other } from './a'\nrun(other)"],
    ['a type import', "import type { used } from './a'\ntype B = typeof used"],
    ['the path alias', "import { used } from '@/modules/x/domain/a'\nrun(used)"],
    ['a member of a whole-module import', "import * as a from './a'\nrun(a.used)"],
    ['a type member of one', "import type * as a from './a'\ntype B = a.used"],
    ['members taken out of one', "import * as a from './a'\nconst { used } = a"],
    ['an awaited import, by pattern', "const { used } = await import('./a')"],
    ['an awaited import, renamed', "const { used: other } = await import('./a')"],
    ['an awaited import, by member', "run((await import('./a')).used)"],
    ['an awaited import, by name first', "const a = await import('./a')\nrun(a.used)"],
    ['then(), by pattern', "void import('./a').then(({ used }) => run(used))"],
    ['then(), by member', "void import('./a').then((a) => run(a.used))"],
    ['an import type', "export type B = import('./a').used"],
    ['an indexed import type', "type B = import('./a')['used']"],
    ['an augmentation', "declare module './a' { interface used { b: 1 } }"],
  ]
  for (const [form, text] of forms)
    test(`${form} reads that name and no other`, () => {
      const reader = file('modules/x/domain/b.ts', text)
      const found = exportReaders([DECLARES, reader])
      expect(found.unread.filter((id) => id.startsWith('modules/x/domain/a.ts'))).toEqual(idle)
      // The same from a script: a reader whose own exports are not judged.
      const script = sourceUnit(
        'packages/backend/scripts/b.ts',
        text.replaceAll("'./a'", "'../src/modules/x/domain/a'"),
      )
      expect(exportReaders([DECLARES], [script]).unread).toEqual(idle)
    })

  test('a module handed on as a whole counts as read as a whole', () => {
    for (const text of [
      "import * as a from './a'\nrun(a)",
      "run(await import('./a'))",
      "const { ...rest } = await import('./a')",
      "void import('./a').then(run)",
    ])
      expect([text, exportReaders([DECLARES, file('modules/x/domain/b.ts', text)]).unread]).toEqual(
        [text, []],
      )
  })

  test('negative control: nothing else is a reading', () => {
    for (const text of [
      '',
      "import './a'",
      "await import('./a')",
      "import { idle } from 'elsewhere'\nrun(idle)",
      "import { used } from './a'\nrun({ idle: used }, used.idle)",
      '// import { idle } from "./a"\nconst text = "import { idle } from \'./a\'"',
    ])
      expect([
        text,
        exportReaders([DECLARES, file('modules/x/domain/b.ts', text)]).unread.includes(idle[0]!),
      ]).toEqual([text, true])
  })

  test('a type made of a function does not call it; a constant is there for its type', () => {
    const makes = file(
      'modules/x/domain/a.ts',
      'export function make() {}\nexport const build = () => 1\nexport const LIST = [1] as const\n',
    )
    const unread = (path: string, text: string) =>
      exportReaders([makes, file(path, text)]).unread.filter((id) => id.includes('/a.ts#'))
    const functions = ['modules/x/domain/a.ts#build', 'modules/x/domain/a.ts#make']
    for (const text of [
      "import { build, LIST, make } from './a'\ntype A = [ReturnType<typeof make>, typeof build, typeof LIST]",
      "import type * as a from './a'\ntype A = [typeof a.make, typeof a.build, typeof a.LIST]",
      "type A = [typeof import('./a').make, typeof import('./a').build, typeof import('./a').LIST]",
    ])
      expect([text, unread('modules/x/domain/b.ts', text)]).toEqual([text, functions])
    // One call is enough, whatever types are made besides.
    const called =
      "import { build, LIST, make } from './a'\ntype A = [typeof make, typeof LIST]\nmake()\nrun(build)"
    expect(unread('modules/x/domain/b.ts', called)).toEqual([])
    const own = [
      'export function make() {}',
      'type Made = ReturnType<typeof make>',
      'export const LIST = [1] as const',
      'type Item = (typeof LIST)[number]',
    ].join('\n')
    expect(exportReaders([file('modules/x/domain/a.ts', own)]).unread).toEqual([
      'modules/x/domain/a.ts#make',
    ])
  })

  test('nothing reads itself', () => {
    const text = [
      'export function walk() { walk() }',
      'export const loop = () => loop()',
      'export interface Tree { readonly next: Tree }',
      'export class Box { copy() { return new Box() } }',
      'export function helper() {}',
      'export function outer() { helper() }',
    ].join('\n')
    expect(
      exportReaders([file('modules/x/domain/a.ts', text)]).unread.map((id) => id.split('#')[1]),
    ).toEqual(['Box', 'Tree', 'loop', 'outer', 'walk'])
  })

  test('its own file is a reader, a test seam is listed apart', () => {
    const own =
      'export const base = 1\nexport type T = { base: 1 }\nconst next = base + 1\nrun(next)'
    expect(exportReaders([file('modules/x/domain/a.ts', own)]).unread).toEqual([
      'modules/x/domain/a.ts#T',
    ])
    const seam = 'export function resetAForTests() {}\nexport function resetBForTest() {}'
    const found = exportReaders([file('platform/a/a.ts', seam)])
    expect([found.unread, found.testSeams]).toEqual([
      [],
      ['platform/a/a.ts#resetAForTests', 'platform/a/a.ts#resetBForTest'],
    ])
  })

  test('every form of declaration is judged', () => {
    const text = [
      'export function a() {}',
      'export class B {}',
      'export interface C {}',
      'export type D = 1',
      'export enum E {}',
      'export const f = 1, g = 2',
      'export const { h, i: j, k: [l] } = run()',
      'const m = 1',
      'export { m, m as n }',
    ].join('\n')
    expect(
      exportReaders([file('modules/x/domain/a.ts', text)]).unread.map((id) => id.split('#')[1]),
    ).toEqual(['B', 'C', 'D', 'E', 'a', 'f', 'g', 'h', 'j', 'l', 'm', 'n'])
  })
})

describe('RFC-735 second names', () => {
  const forwards = [
    "export { used, idle } from '../domain/a'",
    "import { used, idle } from '../domain/a'\nexport { used, idle }",
    "export * from '../domain/a'",
  ]
  test('a re-export passes a reading on and is none itself', () => {
    for (const text of forwards) {
      const through = file('modules/x/public/b.ts', text)
      const alone = exportReaders([DECLARES, through])
      expect([text, alone.unread]).toEqual([text, [idle[0]!, 'modules/x/domain/a.ts#used']])
      const taken = exportReaders([
        DECLARES,
        through,
        file(
          'modules/y/application/c.ts',
          "import { used } from '@/modules/x/public/b'\nrun(used)",
        ),
      ])
      expect([text, taken.unread]).toEqual([text, idle])
      expect([text, taken.untaken]).toEqual([
        text,
        text.startsWith('export *') ? [] : ['modules/x/public/b.ts#idle'],
      ])
    }
  })

  test('a renamed one leads to the name it was made of', () => {
    const found = exportReaders([
      DECLARES,
      file('modules/x/public/b.ts', "export { used as better, idle as worse } from '../domain/a'"),
      file(
        'modules/y/application/c.ts',
        "import { better } from '@/modules/x/public/b'\nrun(better)",
      ),
    ])
    expect([found.unread, found.untaken]).toEqual([idle, ['modules/x/public/b.ts#worse']])
  })

  test('outside a contract or an assembly each one counts, taken or not', () => {
    const at = (path: string, text: string) =>
      exportReaders([DECLARES, file(path, text)]).forwardedElsewhere
    for (const text of forwards.slice(0, 2))
      expect(at('modules/x/infrastructure/b.ts', text)).toEqual([
        'modules/x/infrastructure/b.ts#idle',
        'modules/x/infrastructure/b.ts#used',
      ])
    expect(at('modules/x/domain/b.ts', "export * from './a'")).toEqual([
      'modules/x/domain/b.ts#* (modules/x/domain/a.ts)',
    ])
    expect(at('modules/x/domain/b.ts', "export { z } from 'zod'")).toEqual([
      'modules/x/domain/b.ts#z',
    ])
    for (const place of [
      'modules/x/public/b.ts',
      'modules/x/composition.ts',
      'modules/x/composition/b.ts',
      'modules/x/application/ports/b.ts',
      'modules/x/application/adapters/b.ts',
      'platform/x/composition.ts',
      'platform/persistence/migration/epoch1/b.ts',
    ])
      expect([place, at(place, "export { used } from '@/modules/x/domain/a'")]).toEqual([place, []])
  })
})

describe('RFC-735 how far a test file reaches', () => {
  test('only imports from inside a module count, in every form', () => {
    const path = 'packages/backend/tests/a.test.ts'
    for (const [text, modules] of [
      [
        "import { a } from '@/modules/x/domain/a'\nimport { b } from '../src/modules/y/engine/b'",
        ['x', 'y'],
      ],
      [
        "import type { A } from '@/modules/x/application/a'\nawait import('@/modules/y/inbound/http/b')",
        ['x', 'y'],
      ],
      ["export { a } from '@/modules/x/infrastructure/a'", ['x']],
      ["type A = import('@/modules/x/domain/a').A", ['x']],
      [
        "import { a } from '@/modules/x/public/types'\nimport { b } from '@/modules/y/composition'",
        [],
      ],
      ["import { a } from './helpers/a'\nimport { b } from '@/platform/a/b'", []],
      ['const text = "import { a } from \'@/modules/x/domain/a\'"', []],
    ] as const)
      expect([text, modulesReachedInto(path, text)]).toEqual([text, [...modules]])
  })

  test('two modules make a far one; fixtures are told apart', () => {
    const near =
      "import { a } from '@/modules/x/domain/a'\nimport { b } from '@/modules/x/engine/b'"
    const far = `${near}\nimport { c } from '@/modules/y/domain/c'`
    expect(
      testReach([
        { path: 'packages/backend/tests/near.test.ts', text: near },
        { path: 'packages/backend/tests/far.test.ts', text: far },
        { path: 'packages/backend/tests/helpers/far.ts', text: far },
      ]),
    ).toEqual({
      tests: ['packages/backend/tests/far.test.ts'],
      fixtures: ['packages/backend/tests/helpers/far.ts'],
    })
  })
})
