// RFC-371 v2 §2 (design/RFC-371-run-observability/redesign-v2-20261014.md):
// observation lives only in `modules/run-observability`. The platform layer
// keeps no observation business code (only the four frozen generators that
// replay the published PostgreSQL history), the module reads other contexts only
// through their public contracts, nothing else writes its tables, and no
// CrewStation vocabulary remains in the domain or the UI.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { importEdges, packageSrcUnits, type SourceUnit } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const backend = packageSrcUnits(REPO_ROOT, 'backend')
const frontend = packageSrcUnits(REPO_ROOT, 'frontend')
const shared = packageSrcUnits(REPO_ROOT, 'shared')
const MODULE = 'packages/backend/src/modules/run-observability/'

const FROZEN_GENERATORS = [
  'packages/backend/src/platform/persistence/observationProjectionChangeSchema.ts',
  'packages/backend/src/platform/persistence/observationProjectionRoutes.ts',
  'packages/backend/src/platform/persistence/observationSourceRevisionSchema.ts',
  'packages/backend/src/platform/persistence/retainedOutputRevisionSchema.ts',
  'packages/backend/src/platform/persistence/migration/legacy/observationProjectionChangeSchema.ts',
  'packages/backend/src/platform/persistence/migration/legacy/observationProjectionRoutes.ts',
  'packages/backend/src/platform/persistence/migration/legacy/observationSourceRevisionSchema.ts',
  'packages/backend/src/platform/persistence/migration/legacy/retainedOutputRevisionSchema.ts',
]

function importers(units: readonly SourceUnit[], target: string): string[] {
  const stem = target.replace(/\.ts$/, '').split('/').pop()!
  return units
    .filter((unit) =>
      importEdges(unit).some((edge) => edge.specifier.replace(/\.ts$/, '').endsWith('/' + stem)),
    )
    .map((unit) => unit.path)
    .sort()
}

describe('RFC-371 v2 observation boundaries', () => {
  test('the scanned corpus is the whole source tree', () => {
    expect(backend.length).toBeGreaterThanOrEqual(1000)
    expect(frontend.length).toBeGreaterThanOrEqual(200)
  })

  test('the platform layer holds no observation code beyond the frozen history generators', () => {
    const platform = backend.filter((unit) =>
      unit.path.startsWith('packages/backend/src/platform/'),
    )
    expect(
      platform
        .filter((unit) =>
          /observ|nativeUsage|storageUsage|report(Build|Pages|Worker)/i.test(unit.path),
        )
        .map((unit) => unit.path)
        .sort(),
    ).toEqual(FROZEN_GENERATORS.filter((path) => path.includes('observation')).sort())
    for (const path of FROZEN_GENERATORS) {
      const unit = backend.find((candidate) => candidate.path === path)!
      expect(unit.text.slice(0, 400), path).toContain('FROZEN HISTORY')
    }
  })

  test('frozen generators are reached only by the PostgreSQL migration machinery', () => {
    const allowed = new Set([
      ...FROZEN_GENERATORS,
      'packages/backend/src/platform/persistence/schema/postgresqlPlan.ts',
      'packages/backend/src/platform/persistence/schema/contractTypes.ts',
      'packages/backend/src/platform/persistence/migration/legacy/postgresqlMigrationHistory.ts',
      'packages/backend/src/platform/persistence/migration/legacy/postgresqlMigrationSequence.ts',
      'packages/backend/src/platform/persistence/migration/legacy/postgresqlSchema.ts',
      'packages/backend/src/platform/persistence/migration/legacy/contractTypes.ts',
    ])
    for (const generator of FROZEN_GENERATORS)
      for (const importer of importers(backend, generator))
        expect(allowed.has(importer), `${importer} imports ${generator}`).toBe(true)
  })

  test('run observation depends on other contexts only through their public contracts', () => {
    const allowed = new Set([
      '@agent-workflow/shared',
      // RFC-642: the request principal accessor replaced the legacy `@/auth/actor`.
      '@/platform/http/requestPrincipal',
      '@/platform/persistence/persistenceDb',
      '@/platform/persistence/sessionTables',
      '@/platform/persistence/queryHelpers',
      '@/platform/persistence/singleInsert',
      '@/platform/persistence/schema/dsl',
      '@/platform/persistence/schema/drizzle',
      '@/platform/persistence/databaseTransaction',
      // RFC-640: the route registry moved into platform/http.
      '@/platform/http/routeRegistry',
      // RFC-743: a new endpoint the page calls is registered by its shared contract.
      '@/platform/http/endpointRoute',
      '@/platform/errors/domainErrors',
      // RFC-662: the statistics read worker's error event names the transport-neutral category.
      '@/platform/errors/errorCategory',
      // RFC-616: process metrics read the owning contexts' facts through the
      // neutral contract those contexts implement; bootstrap binds them.
      '@/platform/contracts/processFacts',
      // RFC-630 removed the RFC-371 v2 task-facts port, and with it the one import of
      // identity-access's public authority snapshot. RFC-642 brought one back, on purpose and in one
      // place: the context's actor port (`application/ports/actor.ts`) aliases that snapshot, type only.
      '@/modules/identity-access/public/participants',
      '@/modules/runtime-management/public/queries',
      // RFC-633: the "facts changed" exit the owners' writes reach the statistics through, the
      // projection's bulk writes and schema expressions, its fingerprint hash, and the statistics
      // read Worker's own read-only connection (bound through the provider binding, D6).
      '@/platform/contracts/processFactChanges',
      // RFC-713: a deletion's and an archive's follow-up projection writes run as the application's admitted work.
      '@/platform/contracts/applicationWork',
      '@/platform/background/daemonCadence',
      // RFC-739: what a start settled is said by the module, in the start's log (type only).
      '@/platform/logging/logger',
      '@/platform/persistence/batchInsert',
      // RFC-714: its derived writers (projection, backfill, retention, hint merger, statistic jobs) are uncounted.
      '@/platform/persistence/liveWriteHorizon',
      '@/platform/persistence/schema/expressions',
      '@/platform/contracts/hash',
      '@/platform/persistence/sqlite/openForRead',
      '@/platform/persistence/sqlite/databaseClient',
      'node:async_hooks',
      'node:crypto',
      'drizzle-orm',
      'hono',
      'ulid',
      'zod',
    ])
    const units = backend.filter((unit) => unit.path.startsWith(MODULE))
    expect(units.length).toBeGreaterThan(0)
    const outside = units.flatMap((unit) =>
      importEdges(unit)
        .map((edge) => edge.specifier)
        .filter(
          (specifier) =>
            !specifier.startsWith('.') &&
            // RFC-743: the contracts of its endpoints, one file per module.
            !specifier.startsWith('@agent-workflow/shared/api/') &&
            !allowed.has(specifier),
        )
        .map((specifier) => `${unit.path} -> ${specifier}`),
    )
    expect(outside).toEqual([])
  })

  test('only run observation imports the observation tables', () => {
    const tables = new Set([
      'observationCalls',
      'observationCallModels',
      'observationPrices',
      // RFC-616: recorded human operations and queued text-theme analyses.
      'observationOperations',
      'observationInsightAnalyses',
      // RFC-633 §3: the statistics projection.
      'observationUnits',
      'observationUnitFacts',
      'observationUnitViewers',
      'observationDefinitions',
      'observationStatisticJobs',
      'observationProjectionState',
      'capabilityGroups', // RFC-703
    ])
    const importsTables = (unit: SourceUnit) =>
      unit.source.statements.some(
        (statement) =>
          ts.isImportDeclaration(statement) &&
          ts.isStringLiteral(statement.moduleSpecifier) &&
          /^@\/(?:bootstrap\/persistenceSchema|modules\/run-observability\/(?:composition|infrastructure\/persistence)\/schema)$/.test(
            statement.moduleSpecifier.text,
          ) &&
          statement.importClause?.namedBindings !== undefined &&
          ts.isNamedImports(statement.importClause.namedBindings) &&
          statement.importClause.namedBindings.elements.some((element) =>
            tables.has((element.propertyName ?? element.name).text),
          ),
      )
    const accessesSessionTables = (unit: SourceUnit): boolean => {
      let found = false
      const visit = (node: ts.Node): void => {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isObjectBindingPattern(node.name) &&
          node.initializer &&
          ts.isCallExpression(node.initializer) &&
          ts.isIdentifier(node.initializer.expression) &&
          node.initializer.expression.text === 'tablesOf'
        ) {
          found ||= node.name.elements.some((element) =>
            tables.has((element.propertyName ?? element.name).getText(unit.source)),
          )
        }
        ts.forEachChild(node, visit)
      }
      visit(unit.source)
      return found
    }
    const importers = backend
      .filter((unit) => importsTables(unit) || accessesSessionTables(unit))
      .map((unit) => unit.path)
    expect(importers.length).toBeGreaterThan(0)
    expect(importers.filter((path) => !path.startsWith(MODULE))).toEqual([])
  })

  test('no CrewStation vocabulary remains in observation, runtimes or the UI', () => {
    const scoped = [...backend, ...frontend, ...shared].filter(
      (unit) =>
        unit.path.startsWith(MODULE) ||
        unit.path.startsWith(
          'packages/backend/src/modules/runtime-management/infrastructure/drivers/',
        ) ||
        unit.path.startsWith('packages/shared/src/schemas/observation') ||
        /packages\/frontend\/src\/.*observ/i.test(unit.path),
    )
    expect(
      scoped.filter((unit) => /crewstation/i.test(unit.text)).map((unit) => unit.path),
    ).toEqual([])
  })
})
