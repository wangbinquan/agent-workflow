// RFC-393: keep CLI handlers, bootstrap assembly and the HTTP contract separated after all 26 moves.
// RFC-733: assembly is the outermost layer. Outside `bootstrap/` only the process entry (`main.ts`) names it: a module or
// a platform file that needs something bootstrap composes takes it as an argument (`src/db/` was the last that did not).
import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import { BACKEND_PREFIX, createGateCorpus, walk, type GateCorpus } from './rfc294Gates'

const MOVES = [
  ['cli/daemonModules/adapters.ts', 'bootstrap/daemonModules/adapters.ts'],
  [
    'cli/daemonModules/developmentAutomation.ts',
    'bootstrap/daemonModules/developmentAutomation.ts',
  ],
  ['cli/daemonModules/digitalEmployee.ts', 'bootstrap/daemonModules/digitalEmployee.ts'],
  ['cli/daemonModules/fusion.ts', 'bootstrap/daemonModules/fusion.ts'],
  ['cli/daemonModules/integration.ts', 'bootstrap/daemonModules/integration.ts'],
  ['cli/daemonModules/intent.ts', 'bootstrap/daemonModules/intent.ts'],
  ['cli/daemonModules/memory.ts', 'bootstrap/daemonModules/memory.ts'],
  ['cli/daemonModules/observation.ts', 'bootstrap/daemonModules/observation.ts'],
  ['cli/daemonModules/providerCore.ts', 'bootstrap/daemonModules/providerCore.ts'],
  [
    'cli/daemonModules/repositoryCredentials.ts',
    'bootstrap/daemonModules/repositoryCredentials.ts',
  ],
  ['cli/daemonModules/resourceCatalog.ts', 'bootstrap/daemonModules/resourceCatalog.ts'],
  ['cli/daemonModules/scheduledTasks.ts', 'bootstrap/daemonModules/scheduledTasks.ts'],
  ['cli/daemonModules/taskExecution.ts', 'bootstrap/daemonModules/taskExecution.ts'],
  ['cli/daemonLifecycleProgram.ts', 'bootstrap/daemonLifecycleProgram.ts'],
  ['cli/daemonProviderSession.ts', 'bootstrap/daemonProviderSession.ts'],
  ['cli/daemonProviderRuntimeSession.ts', 'bootstrap/daemonProviderRuntimeSession.ts'],
  ['cli/daemonProviderRuntimeHandles.ts', 'bootstrap/daemonProviderRuntimeHandles.ts'],
  ['cli/daemonProviderRuntimeRouter.ts', 'bootstrap/daemonProviderRuntimeRouter.ts'],
  ['cli/daemonProviderMigrationAdmission.ts', 'bootstrap/daemonProviderMigrationAdmission.ts'],
  ['cli/daemonProviderBootstrap.ts', 'bootstrap/daemonProviderBootstrap.ts'],
  ['cli/daemonRealtimePolicy.ts', 'bootstrap/daemonRealtimePolicy.ts'],
  ['cli/executionActivation.ts', 'bootstrap/executionActivation.ts'],
  ['cli/start.ts', 'bootstrap/daemonStart.ts'],
  ['cli/dev.ts', 'bootstrap/developmentReload.ts'],
  ['cli/deployment.ts', 'bootstrap/deployment.ts'],
  ['cli/migrate.ts', 'bootstrap/migrate.ts'],
] as const

interface Reference {
  readonly from: SourceUnit
  readonly target: string
  readonly kind: string
  readonly syntax: string
}

/** Files named by `new URL('./x.ts', import.meta.url)`. Most Worker entries are named this way, with the Worker started
 * somewhere else, so the import graph (which counts only `new Worker(new URL(…))`) does not have them. */
function fileUrlReferences(units: readonly SourceUnit[]): Reference[] {
  const found: Reference[] = []
  for (const unit of units) {
    if (!unit.text.includes('import.meta.url')) continue
    const visit = (node: ts.Node): void => {
      const [path, base] = ts.isNewExpression(node) ? (node.arguments ?? []) : []
      if (
        ts.isNewExpression(node) &&
        node.expression.getText(unit.source) === 'URL' &&
        path !== undefined &&
        ts.isStringLiteralLike(path) &&
        base?.getText(unit.source) === 'import.meta.url'
      )
        found.push({
          from: unit,
          target: posix.join(posix.dirname(unit.path), path.text),
          kind: 'value',
          syntax: 'file-url',
        })
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return found
}

export function separationViolations(corpus: GateCorpus): string[] {
  const cli = BACKEND_PREFIX + 'cli/'
  const bootstrap = BACKEND_PREFIX + 'bootstrap/'
  return [
    ...corpus.edges.filter((edge) => edge.workerUrl !== true),
    ...fileUrlReferences(corpus.backend),
  ]
    .filter(
      ({ from, target }) =>
        (target.startsWith(bootstrap) &&
          !from.path.startsWith(bootstrap) &&
          from.path !== BACKEND_PREFIX + 'main.ts') ||
        (from.path.startsWith(bootstrap) && target.startsWith(cli)),
    )
    .map(({ from, target, kind, syntax }) => `${from.path} -> ${target} (${kind}, ${syntax})`)
    .sort()
}

export function migrationViolations(files: ReadonlySet<string>): string[] {
  const errors: string[] = []
  for (const [oldPath, newPath] of MOVES) {
    if (files.has(BACKEND_PREFIX + oldPath)) errors.push(`old path present: ${oldPath}`)
    if (!files.has(BACKEND_PREFIX + newPath)) errors.push(`new path missing: ${newPath}`)
  }
  return errors
}

const IMPORT_FIXTURES = [
  [
    'value import',
    (target: string) => `import { value } from '${target}'`,
    'value',
    'static-import',
  ],
  [
    'import type',
    (target: string) => `import type { Type } from '${target}'`,
    'type',
    'static-import',
  ],
  [
    'inline type',
    (target: string) => `import { type Type } from '${target}'`,
    'type',
    'static-import',
  ],
  ['export from', (target: string) => `export { value } from '${target}'`, 'value', 'export'],
  [
    'dynamic import',
    (target: string) => `const value = import('${target}')`,
    'value',
    'dynamic-import',
  ],
  ['require', (target: string) => `const value = require('${target}')`, 'value', 'require'],
  [
    'import type node',
    (target: string) => `type Type = import('${target}').Type`,
    'type',
    'import-type',
  ],
  ['side effect import', (target: string) => `import '${target}'`, 'value', 'static-import'],
  ['type export', (target: string) => `export type { Type } from '${target}'`, 'type', 'export'],
  [
    'inline type export',
    (target: string) => `export { type Type } from '${target}'`,
    'type',
    'export',
  ],
  ['star export', (target: string) => `export * from '${target}'`, 'value', 'export'],
  ['empty import', (target: string) => `import {} from '${target}'`, 'value', 'static-import'],
  ['empty export', (target: string) => `export {} from '${target}'`, 'value', 'export'],
  [
    'import with options',
    (target: string) => `import('${target}', { with: { type: 'json' } })`,
    'value',
    'dynamic-import',
  ],
  ['import equals', (target: string) => `import value = require('${target}')`, 'value', 'require'],
] as const

for (const [from, to] of [
  ['cli', 'bootstrap'],
  ['bootstrap', 'cli'],
  ['modules/a/infrastructure', 'bootstrap'],
  ['modules/a/composition', 'bootstrap'],
  ['platform/a', 'bootstrap'],
] as const) {
  test.each(IMPORT_FIXTURES)(`rejects ${from} -> ${to}: %s`, (_name, render, kind, syntax) => {
    for (const target of [`@/${to}/target`, `${from.replace(/[^/]+/g, '..')}/${to}/target`]) {
      const corpus = createGateCorpus([
        sourceUnit(BACKEND_PREFIX + `${from}/probe.ts`, render(target)),
        sourceUnit(
          BACKEND_PREFIX + `${to}/target.ts`,
          'export const value = 1; export type Type = number',
        ),
      ])
      expect(separationViolations(corpus)).toEqual([
        `${BACKEND_PREFIX}${from}/probe.ts -> ${BACKEND_PREFIX}${to}/target.ts (${kind}, ${syntax})`,
      ])
    }
  })
}

// RFC-734: `server.ts` was the third subject here until its two halves became files of `bootstrap/`.
test.each(IMPORT_FIXTURES)(
  'an unresolved target still counts: %s',
  (_name, render, kind, syntax) => {
    for (const [from, directory] of [
      ['bootstrap/httpApplication.ts', 'cli'],
      ['platform/http/probe.ts', 'bootstrap'],
    ] as const) {
      const target = `${BACKEND_PREFIX}${directory}/target`
      // Unresolved first-party targets must still count as forbidden edges.
      const corpus = createGateCorpus([
        sourceUnit(BACKEND_PREFIX + from, render(`@/${directory}/target`)),
      ])
      expect(separationViolations(corpus)).toEqual([
        `${BACKEND_PREFIX}${from} -> ${target} (${kind}, ${syntax})`,
      ])
    }
  },
)

test.each([
  ['started on the spot', (url: string) => `new Worker(${url})`],
  ['kept for later', (url: string) => `export const entry = ${url}.href`],
])('rejects a file URL into bootstrap: a Worker %s', (_name, render) => {
  const corpus = (from: string, path: string) =>
    createGateCorpus([
      sourceUnit(BACKEND_PREFIX + from, render(`new URL('${path}', import.meta.url)`)),
      sourceUnit(BACKEND_PREFIX + 'bootstrap/worker.ts', 'export {}'),
    ])
  expect(separationViolations(corpus('platform/a/probe.ts', '../../bootstrap/worker.ts'))).toEqual([
    `${BACKEND_PREFIX}platform/a/probe.ts -> ${BACKEND_PREFIX}bootstrap/worker.ts (value, file-url)`,
  ])
  expect(separationViolations(corpus('bootstrap/probe.ts', './worker.ts'))).toEqual([])
})

test('same-directory imports and main entry wiring remain allowed', () => {
  const corpus = createGateCorpus([
    sourceUnit(BACKEND_PREFIX + 'cli/probe.ts', "import './handler'"),
    sourceUnit(BACKEND_PREFIX + 'bootstrap/probe.ts', "import './assembly'"),
    sourceUnit(
      BACKEND_PREFIX + 'bootstrap/httpRoutes.ts',
      "import type { Contract } from '@/modules/a/public/types'",
    ),
    sourceUnit(BACKEND_PREFIX + 'main.ts', "import '@/cli/handler'; import '@/bootstrap/assembly'"),
  ])
  expect(separationViolations(corpus)).toEqual([])
})

/** The files below `platform/persistence/` a command handler takes values from: they declare something, or read a file. */
const CLI_PERSISTENCE_FILES = [
  'databaseProviders', // the names of the engines
  'migration/generationPointerSource', // reads the pointer file of an installation
  'migration/legacy/logicalDatabaseArtifact', // the shape of an exported value
  'migrationSupport', // between which engines a migration exists
  'nativeDialect', // how an engine's profile references are spelled
  'providerTraits', // what an engine declares about itself
]
const persistenceFile = (target: string): string | undefined =>
  target.startsWith(BACKEND_PREFIX + 'platform/persistence/')
    ? target.slice(`${BACKEND_PREFIX}platform/persistence/`.length).replace(/\.ts$/, '')
    : undefined
const cliValueEdges = (corpus: GateCorpus) =>
  corpus.edges.filter(
    ({ from, kind }) => from.path.startsWith(BACKEND_PREFIX + 'cli/') && kind === 'value',
  )

/**
 * RFC-734: what a command handler must not do itself: open a database, or resolve which one is installed. `db compact`
 * and `migration-report` did until bootstrap handed them a ready function; the other handlers always took one.
 *
 * What a handler may take is named above; a value of any other persistence file, a database driver or Bun's own client is an
 * opening. (The first version named the opening files; the design gate walked past it with three others.)
 */
export function cliDatabaseOpenings(corpus: GateCorpus): string[] {
  const found = cliValueEdges(corpus)
    .filter(({ target, specifier }) => {
      const file = persistenceFile(target)
      return (
        /^(?:(?:bun|node):sqlite|drizzle-orm(?:\/.*)?)$/.test(specifier) ||
        (file !== undefined && !CLI_PERSISTENCE_FILES.includes(file))
      )
    })
    .map(({ from, specifier }) => `${from.path} takes ${specifier}`)
  for (const [path, unit] of corpus.byPath) {
    if (!path.startsWith(BACKEND_PREFIX + 'cli/')) continue
    walk(unit.source, (node) => {
      // `import { SQL } from 'bun'`, `new Bun.SQL(…)`, `const { sql } = Bun`
      if (ts.isIdentifier(node) && ['SQL', 'sql'].includes(node.text))
        found.push(`${path} names ${node.text}`)
    })
    if (/\b(?:openDb|openClient|resolveDatabaseProvider\w+)\s*\(/.test(unit.text))
      found.push(`${path} opens a database`)
  }
  return [...new Set(found)].sort()
}

test('no command handler opens a database; the forms the two of them used are reported', () => {
  const root = resolve(import.meta.dir, '../../../..')
  const units = backendUnits(root)
  expect(units.filter(({ path }) => path.startsWith(BACKEND_PREFIX + 'cli/')).length).toBe(14)
  const corpus = createGateCorpus(units)
  expect(cliDatabaseOpenings(corpus)).toEqual([])
  // Exact both ways: a file no handler takes any more leaves the list.
  expect(
    [...new Set(cliValueEdges(corpus).map(({ target }) => persistenceFile(target)))]
      .filter((file) => file !== undefined)
      .sort(),
  ).toEqual(CLI_PERSISTENCE_FILES)

  const probe = (code: string) =>
    cliDatabaseOpenings(createGateCorpus([sourceUnit(BACKEND_PREFIX + 'cli/probe.ts', code)])).map(
      (entry) => entry.slice(`${BACKEND_PREFIX}cli/probe.ts `.length),
    )
  expect(probe("import { Database } from 'bun:sqlite'\nnew Database('x')")).toEqual([
    'takes bun:sqlite',
  ])
  expect(
    probe(
      "import { resolveDatabaseProviderRuntime } from '@/platform/persistence/databaseProviderRuntime'\n" +
        'const db = resolveDatabaseProviderRuntime(input).openClient({ skipMigrations: true })',
    ),
  ).toEqual(['opens a database', 'takes @/platform/persistence/databaseProviderRuntime'])
  expect(
    probe("import { compactInstalledDatabase } from '../platform/persistence/offlineCompaction'"),
  ).toEqual(['takes ../platform/persistence/offlineCompaction'])
  // The design gate's three, and the drivers the first version did not know.
  expect(
    probe(
      "import { sqliteTargetIsEmpty } from '@/platform/persistence/migration/target/connection'",
    ),
  ).toEqual(['takes @/platform/persistence/migration/target/connection'])
  expect(probe("import { SQL } from 'bun'\nnew SQL({ url })")).toEqual(['names SQL'])
  expect(probe('const client = new Bun.SQL(url)')).toEqual(['names SQL'])
  expect(probe("const { DatabaseSync } = await import('node:sqlite')")).toEqual([
    'takes node:sqlite',
  ])
  expect(probe("import { drizzle } from 'drizzle-orm/bun-sqlite'")).toEqual([
    'takes drizzle-orm/bun-sqlite',
  ])
  expect(
    probe(
      "import type { OfflineCompaction } from '@/platform/persistence/offlineCompaction'\n" +
        "import { databaseProviderTraits } from '@/platform/persistence/providerTraits'",
    ),
  ).toEqual([])
})

test('negative fixtures reject each old path revival and each missing migration target', () => {
  const files = new Set(MOVES.map(([, path]) => BACKEND_PREFIX + path))
  expect(MOVES).toHaveLength(26)
  expect(files.size).toBe(26)
  expect(migrationViolations(files)).toEqual([])
  for (const [oldPath, newPath] of MOVES) {
    expect(migrationViolations(new Set([...files, BACKEND_PREFIX + oldPath]))).toEqual([
      `old path present: ${oldPath}`,
    ])
    expect(
      migrationViolations(new Set([...files].filter((path) => path !== BACKEND_PREFIX + newPath))),
    ).toEqual([`new path missing: ${newPath}`])
  }
})

test('complete production corpus has zero directory edges and all 26 completed moves', () => {
  const root = resolve(import.meta.dir, '../../../..')
  const units = backendUnits(root)
  expect(units.length).toBeGreaterThanOrEqual(2000)
  const corpus = createGateCorpus(units)
  expect(separationViolations(corpus)).toEqual([])
  expect(migrationViolations(new Set(corpus.byPath.keys()))).toEqual([])
  for (const [oldPath, newPath] of MOVES) {
    expect(existsSync(resolve(root, BACKEND_PREFIX + oldPath))).toBe(false)
    expect(existsSync(resolve(root, BACKEND_PREFIX + newPath))).toBe(true)
  }
}, 30_000)
