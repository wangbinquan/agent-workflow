// RFC-633 D6 / §13 (design/RFC-633-observability-complete-live-statistics/design.md) — the statistics
// read Worker is an extra entry of the single binary, and its import graph stays inside what a read
// of the projection needs. This file locks:
//   - the four registrations name the same existing file (docs/dev-gotchas.md "四处同改", as RFC-457
//     locks the backup Worker's): `scripts/build-binary.ts` WORKER_ENTRIES (also as the architecture
//     report reads it), the compiled path and the source URL in `bootstrap/statisticsReadWorkerPath.ts`,
//     and `tests/architecture/rfc294Gates.ts` BINARY_ENTRIES. A missed ① or ② is green in every source
//     test and ModuleNotFound only in the released binary;
//   - the Worker's value-import graph, as RFC-389 locks the maintenance Worker's: from the entry it
//     reaches only run-observability's Worker (one composition re-export), its domain, its application
//     port declarations, its statistics, projection and persistence infrastructure, and platform
//     persistence, logging and errors, up to `bootstrap/persistenceSchema.ts` (the live schema, which
//     the entry alone imports, where the graph stops). RFC-733: the connection is bound by platform's
//     SQLite client, which takes that schema as an argument, so the graph now goes through the client
//     too. Never the in-memory engine, the rest of the composition, the routes, a fact port, another
//     context, or the main-thread half of the reader (supervisor, proxy, readers, limiter). Type-only
//     imports load nothing and do not count;
//   - the ports are built in one place, as RFC-389's FACTORIES are composed once:
//     `buildStatisticsReadPorts` calls each port factory once, the Worker calls it once, and no other
//     file of the reader builds a port itself;
//   - nothing imports the entry (its top-level code would run on the importing thread).
// Negative fixtures prove that each lock is caught.
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import ts from 'typescript'
import { binaryEntries } from './architectureReport'
import { backendUnits, importEdges, sourceUnit, type SourceUnit } from './census'
import { BINARY_ENTRIES, resolveImport } from './rfc294Gates'

const REPO = resolve(import.meta.dir, '..', '..', '..', '..')
const SRC = resolve(REPO, 'packages', 'backend', 'src')
const PREFIX = 'packages/backend/src/'
const READER = 'modules/run-observability/infrastructure/statistics/readWorker/'
const ENTRY = 'bootstrap/statisticsReadWorker.ts'
/** Where the entry's compiled path and source URL are stated (safe to import from the main thread). */
const ENTRY_PATH = 'bootstrap/statisticsReadWorkerPath.ts'
/** What the entry runs, through its one composition re-export. */
const WORKER = READER + 'statisticsReadWorker.ts'
const WORKER_EXPORT = 'modules/run-observability/composition/statisticsReadWorker.ts'
const SUPERVISOR = READER + 'statisticsReadSupervisor.ts'
const READ_PORTS = READER + 'readPorts.ts'
const HANDLER = READER + 'statisticsReadWorkerHandler.ts'
const LIMITER = 'modules/run-observability/infrastructure/statistics/readLimiter.ts'
/** The live schema every connection is bound to: the Worker's graph stops there, and only the entry reaches it. */
const LIVE_SCHEMA = 'bootstrap/persistenceSchema.ts'
/** The reader's main-thread half: a Worker that reached it would start readers of its own. */
const MAIN_THREAD_ONLY = [SUPERVISOR, READER + 'workerPorts.ts', READER + 'readers.ts', LIMITER]
/** The port factories `buildStatisticsReadPorts` composes; a port added there adds its factory here. */
const READ_PORT_FACTORIES = [
  'createProjectionQueries',
  'createProjectionStore',
  'createStatisticJobQueries',
  'createProjectedListQueries',
  'createWorkgroupQueries',
  'createEmployeeQueries',
] as const

const UNITS = backendUnits(REPO)
const BUILD = readFileSync(resolve(REPO, 'scripts', 'build-binary.ts'), 'utf8')
const PATH_TEXT = readFileSync(resolve(SRC, ENTRY_PATH), 'utf8')

const slash = (path: string) => path.split('\\').join('/')

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}

function callCount(node: ts.Node, name: string): number {
  let count = 0
  walk(node, (child) => {
    if (
      ts.isCallExpression(child) &&
      ts.isIdentifier(child.expression) &&
      child.expression.text === name
    )
      count += 1
  })
  return count
}

function functionBody(unit: SourceUnit, name: string): ts.Node | undefined {
  let body: ts.Node | undefined
  walk(unit.source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) body = node.body
  })
  return body
}

// --- the four registrations ------------------------------------------------------------------------

/** The `src/`-relative paths `WORKER_ENTRIES` of the build script joins onto `backendSrc`. */
function workerEntriesOf(build: string): string[] {
  const unit = sourceUnit('scripts/build-binary.ts', build)
  const entries: string[] = []
  walk(unit.source, (node) => {
    if (
      !ts.isVariableDeclaration(node) ||
      !ts.isIdentifier(node.name) ||
      node.name.text !== 'WORKER_ENTRIES' ||
      node.initializer === undefined ||
      !ts.isArrayLiteralExpression(node.initializer)
    )
      return
    for (const element of node.initializer.elements) {
      if (
        !ts.isCallExpression(element) ||
        !ts.isIdentifier(element.expression) ||
        element.expression.text !== 'join' ||
        element.arguments[0] === undefined ||
        !ts.isIdentifier(element.arguments[0]) ||
        element.arguments[0].text !== 'backendSrc'
      )
        continue
      const parts = element.arguments
        .slice(1)
        .map((part) => (ts.isStringLiteral(part) ? part.text : null))
      if (parts.every((part) => part !== null)) entries.push(parts.join('/'))
    }
  })
  return entries
}

function registrationIssues(input: {
  readonly build: string
  readonly binaries: readonly string[]
  readonly path: string
}): string[] {
  const issues: string[] = []
  if (!existsSync(resolve(SRC, ENTRY))) issues.push('the entry file is missing')
  // ① the build script's extra entries, as the script lists them and as the report reads them
  if (!workerEntriesOf(input.build).includes(ENTRY)) issues.push('WORKER_ENTRIES')
  if (!binaryEntries(input.build).includes(PREFIX + ENTRY)) issues.push('report binary entries')
  // ② the compiled path: relative to the entries' common root `src/`
  if (!input.path.includes(`compiled: './${ENTRY}',`)) issues.push('compiled path')
  // ③ the source URL: relative to the file that states it
  const url = /source: new URL\('([^']+)', import\.meta\.url\),/.exec(input.path)?.[1]
  if (
    url === undefined ||
    slash(relative(SRC, resolve(dirname(resolve(SRC, ENTRY_PATH)), url))) !== ENTRY
  )
    issues.push('source URL')
  // ④ the architecture gates' roots
  if (!input.binaries.includes(PREFIX + ENTRY)) issues.push('BINARY_ENTRIES')
  return issues
}

describe('RFC-633 statistics read Worker entry registrations', () => {
  test('the four registrations name the same existing file', () => {
    expect(existsSync(resolve(SRC, ENTRY))).toBe(true)
    expect(workerEntriesOf(BUILD)).toContain(ENTRY)
    expect(workerEntriesOf(BUILD).every((entry) => existsSync(resolve(SRC, entry)))).toBe(true)
    expect(registrationIssues({ build: BUILD, binaries: BINARY_ENTRIES, path: PATH_TEXT })).toEqual(
      [],
    )
  })

  test('negative fixtures: each registration that names another file is caught', () => {
    const base = { build: BUILD, binaries: BINARY_ENTRIES, path: PATH_TEXT }
    expect(
      registrationIssues({
        ...base,
        build: BUILD.replace("'statisticsReadWorker.ts'", "'otherReadWorker.ts'"),
      }),
    ).toEqual(['WORKER_ENTRIES', 'report binary entries'])
    expect(
      registrationIssues({
        ...base,
        path: PATH_TEXT.replace(
          `compiled: './${ENTRY}'`,
          "compiled: './modules/run-observability/statisticsReadWorker.ts'",
        ),
      }),
    ).toEqual(['compiled path'])
    expect(
      registrationIssues({
        ...base,
        path: PATH_TEXT.replace(
          "new URL('./statisticsReadWorker.ts'",
          "new URL('../statisticsReadWorker.ts'",
        ),
      }),
    ).toEqual(['source URL'])
    expect(
      registrationIssues({
        ...base,
        binaries: BINARY_ENTRIES.filter((path) => path !== PREFIX + ENTRY),
      }),
    ).toEqual(['BINARY_ENTRIES'])
  })
})

// --- the Worker's import graph ---------------------------------------------------------------------

function allowedInReadGraph(path: string): boolean {
  // Other packages (shared) are not part of this lock.
  if (!path.startsWith(PREFIX)) return true
  const rel = path.slice(PREFIX.length)
  if (MAIN_THREAD_ONLY.includes(rel)) return false
  return (
    [ENTRY, WORKER_EXPORT, LIVE_SCHEMA].includes(rel) ||
    rel.startsWith('modules/run-observability/domain/') ||
    /^modules\/run-observability\/application\/(?:[A-Za-z-]+\/)*ports\.ts$/.test(rel) ||
    // A kind's query port: its declarations and the row layout its SQL and assembler share.
    /^modules\/run-observability\/application\/statistics\/[A-Za-z]+QueriesPort\.ts$/.test(rel) ||
    rel.startsWith('modules/run-observability/infrastructure/statistics/') ||
    rel.startsWith('modules/run-observability/infrastructure/projection/') ||
    rel.startsWith('modules/run-observability/infrastructure/persistence/') ||
    rel.startsWith('platform/persistence/') ||
    rel.startsWith('platform/logging/') ||
    rel.startsWith('platform/errors/') ||
    // The digest function of the SQLite client's baseline.
    rel === 'platform/contracts/hash.ts'
  )
}

/** Every module a unit loads when it runs: value imports and re-exports, side-effect imports. */
function valueSpecifiers(unit: SourceUnit): string[] {
  const specifiers = importEdges(unit)
    .filter((edge) => edge.kind === 'value')
    .map((edge) => edge.specifier)
  walk(unit.source, (node) => {
    // `import {} from 'x'` and `export {} from 'x'` load a module without binding anything.
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.importClause !== undefined &&
      !node.importClause.isTypeOnly &&
      node.importClause.name === undefined &&
      node.importClause.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings) &&
      node.importClause.namedBindings.elements.length === 0
    )
      specifiers.push(node.moduleSpecifier.text)
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.exportClause !== undefined &&
      ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.length === 0
    )
      specifiers.push(node.moduleSpecifier.text)
    // `import('x', options)`: census reads the one-argument form only.
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 1 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    )
      specifiers.push(node.arguments[0].text)
  })
  return specifiers
}

function readWorkerGraph(units: readonly SourceUnit[]): {
  readonly reached: readonly string[]
  readonly violations: readonly string[]
} {
  const byPath = new Map(units.map((unit) => [unit.path, unit] as const))
  const paths = new Set(byPath.keys())
  const entry = PREFIX + ENTRY
  if (!byPath.has(entry)) return { reached: [], violations: ['the Worker entry is missing'] }
  const violations: string[] = []

  // Nothing imports the entry, and only the entry runs the Worker.
  for (const unit of units) {
    if (!unit.text.includes('tatisticsReadWorker')) continue
    for (const edge of importEdges(unit)) {
      const target = resolveImport(unit.path, edge.specifier, paths)
      if (target === entry) violations.push(`imports the Worker entry: ${unit.path}`)
      if (
        (target === PREFIX + WORKER_EXPORT && unit.path !== entry) ||
        (target === PREFIX + WORKER && unit.path !== PREFIX + WORKER_EXPORT)
      )
        violations.push(`imports the Worker: ${unit.path}`)
    }
  }

  // What the Worker loads, up to the live schema.
  const reached = new Set<string>()
  const pending = [entry]
  while (pending.length > 0) {
    const path = pending.pop()!
    if (reached.has(path)) continue
    reached.add(path)
    if (path === PREFIX + LIVE_SCHEMA) continue
    const unit = byPath.get(path)
    if (unit === undefined) continue
    for (const specifier of valueSpecifiers(unit)) {
      const target = resolveImport(path, specifier, paths)
      if (target === PREFIX + LIVE_SCHEMA && path !== entry)
        violations.push(`reaches the live schema past the entry: ${path}`)
      if (byPath.has(target)) pending.push(target)
    }
  }
  for (const path of [...reached].sort())
    if (!allowedInReadGraph(path)) violations.push(`outside the read graph: ${path}`)

  // The ports are built in one place.
  const readPorts = byPath.get(PREFIX + READ_PORTS)
  const builder =
    readPorts === undefined ? undefined : functionBody(readPorts, 'buildStatisticsReadPorts')
  if (readPorts === undefined || builder === undefined)
    violations.push('missing buildStatisticsReadPorts')
  for (const factory of READ_PORT_FACTORIES)
    if (
      readPorts === undefined ||
      builder === undefined ||
      callCount(builder, factory) !== 1 ||
      callCount(readPorts.source, factory) !== 1
    )
      violations.push(`compose once: ${factory}`)
  const worker = byPath.get(PREFIX + WORKER)
  if (worker === undefined || callCount(worker.source, 'buildStatisticsReadPorts') !== 1)
    violations.push('the Worker builds the ports once')
  for (const unit of units) {
    const reader = unit.path.startsWith(PREFIX + READER) || unit.path === PREFIX + LIMITER
    if (!reader || unit.path === PREFIX + READ_PORTS) continue
    for (const factory of READ_PORT_FACTORIES)
      if (callCount(unit.source, factory) > 0)
        violations.push(`builds a port outside readPorts: ${unit.path} ${factory}`)
  }
  return { reached: [...reached].sort(), violations }
}

function changed(path: string, change: (text: string) => string): SourceUnit[] {
  return UNITS.map((unit) =>
    unit.path === PREFIX + path ? sourceUnit(unit.path, change(unit.text)) : unit,
  )
}

describe('RFC-633 statistics read Worker import graph', () => {
  test('the Worker reaches only what a read of the projection needs, and builds its ports once', () => {
    expect(UNITS.length).toBeGreaterThanOrEqual(2000)
    const { reached, violations } = readWorkerGraph(UNITS)
    expect(violations).toEqual([])
    for (const path of [
      ENTRY,
      WORKER_EXPORT,
      WORKER,
      READ_PORTS,
      HANDLER,
      READER + 'protocol.ts',
      'modules/run-observability/infrastructure/statistics/statisticsQueries.ts',
      'modules/run-observability/infrastructure/statistics/jobQueries.ts',
      'modules/run-observability/infrastructure/projection/projectionStore.ts',
      'platform/persistence/sqlite/databaseClient.ts',
      LIVE_SCHEMA,
    ])
      expect(reached).toContain(PREFIX + path)
    for (const path of [
      ...MAIN_THREAD_ONLY,
      'platform/contracts/processFacts.ts',
      'modules/run-observability/composition/runObservation.ts',
    ])
      expect(reached).not.toContain(PREFIX + path)
    expect(
      reached.filter((path) =>
        /\/modules\/run-observability\/(?:application\/process|inbound|composition)\//.test(path),
      ),
    ).toEqual([PREFIX + WORKER_EXPORT])
  }, 30_000)

  test('negative fixtures: a value import of the engine, a fact port, another context or the main-thread half is caught; a type import is not', () => {
    const withImport = (statement: string) =>
      readWorkerGraph(changed(WORKER, (text) => `${statement}\n${text}`)).violations
    expect(
      withImport(
        "import { createObservationQueries } from '@/modules/run-observability/application/process/observationQueries'",
      ),
    ).toContain(
      `outside the read graph: ${PREFIX}modules/run-observability/application/process/observationQueries.ts`,
    )
    expect(
      withImport("import { PROCESS_FACT_ID_BATCH } from '@/platform/contracts/processFacts'"),
    ).toContain(`outside the read graph: ${PREFIX}platform/contracts/processFacts.ts`)
    expect(
      withImport("import '@/modules/task-execution/infrastructure/processTaskFacts'"),
    ).toContain(
      `outside the read graph: ${PREFIX}modules/task-execution/infrastructure/processTaskFacts.ts`,
    )
    expect(
      withImport("import { startStatisticsReadSupervisor } from './statisticsReadSupervisor'"),
    ).toContain(`outside the read graph: ${PREFIX}${SUPERVISOR}`)
    // Through another file of the graph, not only from the entry.
    expect(
      readWorkerGraph(
        changed(
          READ_PORTS,
          (text) => `import { limitStatisticsReadPorts } from '../readLimiter'\n${text}`,
        ),
      ).violations,
    ).toContain(`outside the read graph: ${PREFIX}${LIMITER}`)
    expect(
      withImport("import type { ProcessTaskFacts } from '@/platform/contracts/processFacts'"),
    ).toEqual([])
    // RFC-733: the live schema comes from the entry as an argument; the Worker never reaches for it.
    expect(
      withImport("import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'"),
    ).toContain(`reaches the live schema past the entry: ${PREFIX}${WORKER}`)
    // The entry itself stays as thin.
    expect(
      readWorkerGraph(
        changed(
          ENTRY,
          (text) =>
            `import { composeRunObservation } from '@/modules/run-observability/composition/runObservation'\n${text}`,
        ),
      ).violations,
    ).toContain(
      `outside the read graph: ${PREFIX}modules/run-observability/composition/runObservation.ts`,
    )
  }, 30_000)

  test('negative fixtures: ports built twice or outside readPorts, and an importer of the entry, are caught', () => {
    expect(
      readWorkerGraph(
        changed(
          READ_PORTS,
          (text) => `${text}\nexport const again = () => createStatisticJobQueries({} as never)\n`,
        ),
      ).violations,
    ).toContain('compose once: createStatisticJobQueries')
    expect(
      readWorkerGraph(
        changed(
          HANDLER,
          (text) =>
            `${text}\nexport const built = () => createProjectionQueries({} as never, {} as never)\n`,
        ),
      ).violations,
    ).toContain(`builds a port outside readPorts: ${PREFIX}${HANDLER} createProjectionQueries`)
    expect(
      readWorkerGraph(changed(WORKER, (text) => `${text}\nbuildStatisticsReadPorts({} as never)\n`))
        .violations,
    ).toContain('the Worker builds the ports once')
    expect(
      readWorkerGraph([
        ...UNITS,
        sourceUnit(PREFIX + 'bootstrap/rogueStatisticsReads.ts', "import './statisticsReadWorker'"),
      ]).violations,
    ).toContain(`imports the Worker entry: ${PREFIX}bootstrap/rogueStatisticsReads.ts`)
    expect(
      readWorkerGraph([
        ...UNITS,
        sourceUnit(
          PREFIX + 'bootstrap/rogueStatisticsReads.ts',
          "import { runStatisticsReadWorker } from '@/modules/run-observability/composition/statisticsReadWorker'",
        ),
      ]).violations,
    ).toContain(`imports the Worker: ${PREFIX}bootstrap/rogueStatisticsReads.ts`)
  }, 30_000)
})
