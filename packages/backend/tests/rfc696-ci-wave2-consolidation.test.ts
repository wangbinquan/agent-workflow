// RFC-696: comprehensive positive + negative regression guards for all 4 tracks of
// Wave-2 CI scheduling, harness pooling, E2E cadence/splitting, PG gate batching,
// frontend timings + dom-shared migration, and Core hotspot optimization (zero protection loss).
import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { TEST_BACKEND_POSTGRESQL_FILES } from '../../../scripts/ci/backend-shards'
import {
  MIGRATION_PG_V2_V3_BATCH_POOL_FILES,
  SHARED_BATCH_POOL_FILES,
  SQLITE_APP_BATCH_POOL_FILES,
  SQLITE_GIT_HTTP_BATCH_POOL_FILES,
  SQLITE_INMEMORY_BATCH_POOL_FILES,
} from '../../../scripts/ci/backend-shared-pool'
import {
  BACKEND_TEST_META_GUARD_FILES,
  classifyChangedPaths,
  isFrontendTimingsOnlyPath,
  STANDARD_ONLY_FRONTEND_CI_SCRIPTS,
} from '../../../scripts/ci/classify-ci-changes'
import {
  mergeFrontendTimings,
  runRefreshFrontendTimings,
} from '../../../scripts/ci/refresh-frontend-timings'
import {
  BACKEND_E2E_CONTRACT_TESTS,
  BACKEND_FRONTEND_CONTRACT_TESTS,
  BACKEND_TIMINGS_CONTRACT_TESTS,
} from '../../../scripts/ci/run-backend-frontend-contract-tests'
import {
  buildShardExecutionUnits,
  splitMemoryHeavyUnits,
} from '../../../scripts/ci/run-backend-shard'
import {
  buildPostgresqlGateSharedBatchPrefix,
  POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES,
  POSTGRESQL_GATE_SHARED_BATCH_FILES,
  runPostgresqlGate,
} from '../../../scripts/ci/run-postgresql-gate'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { allRouteMeta } from '@/platform/http/routeRegistry'
import { captureOperationCatalogForTests } from '@/platform/operations/catalog'
import { rawExec, rawRows } from '@/platform/persistence/queryHelpers'
import {
  clearAllGitHttpBasicAuth,
  startGitHttpRemote,
  stopGitHttpRemote,
} from './helpers/gitHttpRemote'
import { computeMinDefaultTimeoutTarget } from './helpers/minDefaultTimeout'
import {
  buildRfc395FixtureDatabaseName,
  postgresqlFixtureClusterCacheKey,
} from './helpers/rfc395FixturePostgresql'
import { schemaFixtureDb } from './helpers/schemaFixture'
import {
  getActiveWithScopedSpyDepth,
  restoreAllUseScopedSpies,
  withScopedSpy,
} from './helpers/scopedSpy'
import {
  getActiveWithScopedRouteRegistryDepth,
  withScopedRouteRegistry,
} from './helpers/scopedRouteRegistry'
import { oracleEngines } from './helpers/statisticsOracle'
import type { ProjectionStore } from '@/modules/run-observability/application/projection/ports'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const PG_BASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/rfc357'

const MIGRATED_RFC696_FRONTEND_DOM_SHARED_FILES = [
  'tests/acl-manage-loss.test.tsx',
  'tests/change-review-panel.test.tsx',
  'tests/memory-can-manage-oracle.test.tsx',
  'tests/plantuml-proxy-render.test.ts',
  'tests/repos-page-batch-button.test.tsx',
  'tests/reviews-list-rounds-expand.test.tsx',
  'tests/rfc099-acl-components.test.tsx',
  'tests/rfc152-batch-import-ws-path.test.tsx',
  'tests/rfc152-use-ws-invalidation.test.tsx',
  'tests/rfc152-ws-double-mount.test.tsx',
  'tests/rfc258-code-viewer.test.tsx',
  'tests/rfc258-graph-source-link.test.tsx',
  'tests/rfc269-code-host-settings.test.tsx',
  'tests/rfc280-startup-verification-banner.test.tsx',
  'tests/rfc324-acl-panel-levels.test.tsx',
  'tests/rfc330-case-members-panel.test.tsx',
  'tests/rfc353-acl-conflict-draft.test.tsx',
  'tests/rfc353-skill-provenance-expand.test.tsx',
  'tests/rfc372-followup-navigation.test.tsx',
  'tests/rfc633-observation-live.test.tsx',
  'tests/skill-version-history-ux.test.tsx',
  'tests/task-members-manage-loss.test.tsx',
  'tests/use-clarify-ws.test.tsx',
  'tests/use-memory-ws.test.tsx',
  'tests/ws-hooks.test.tsx',
] as const

const RFC696_SPLIT_E2E_SPECS = [
  'e2e/identity-access-bootstrap.spec.ts',
  'e2e/rfc250-interaction-integrity-surfaces.spec.ts',
  'e2e/rfc319-workflow-acl-matrix.spec.ts',
  'e2e/workflow-matrix-part2.spec.ts',
] as const

function extractStringArrayConst(sourcePath: string, constName: string): string[] {
  const sf = ts.createSourceFile(
    sourcePath,
    readFileSync(sourcePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const values: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === constName &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const el of node.initializer.elements) {
        if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
          values.push(el.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return values
}

describe('RFC-696 Track 1 — Scheduling, caches, isolation & frontend timings', () => {
  test('T1a: eachProvider constructs a fresh Drizzle client and DatabaseHandleContext on shared PG pool checkout via lazy loader', () => {
    const src = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/eachProvider.ts'),
      'utf8',
    )
    expect(src).toContain('createPostgresqlDatabaseClient(')
    expect(src).toContain('persistenceSchemaBinding')
    expect(src).toContain('await loadPostgresqlHarnessModules()')
    // Must never add a static top-level import of postgresqlDrizzle/persistenceSchemaBinding.
    expect(src).not.toMatch(/^import\s+.*postgresqlDrizzle/m)
  })

  test('T1b & T1c: fine-grained pgIsolated buckets and non-exclusive memory-heavy split on >=12GiB runners', () => {
    const pgFiles = Array.from(
      { length: 8 },
      (_, idx) => `packages/backend/tests/rfc626-isolated-synthetic-${idx}.test.ts`,
    )
    const weights = Object.fromEntries(pgFiles.map((f, i) => [f, (8 - i) * 10_000]))
    const units = buildShardExecutionUnits({
      selectedFiles: pgFiles,
      tier: 'migration',
      coverage: false,
      workers: 4,
      pgWorkers: 3,
      weights,
      baseEnv: { AW_TEST_POSTGRESQL_URL: PG_BASE_URL },
    })
    const pgBuckets = units.filter((u) => u.label.startsWith('isolated') && u.usesPg)
    // RFC-704 T1a: all 8 files are >= 5_000ms so each becomes a 1-file work-stealing unit
    expect(pgBuckets.length).toBe(8)
    expect(pgBuckets.flatMap((u) => u.files).sort()).toEqual([...pgFiles].sort())

    // splitMemoryHeavyUnits supports both exclusive: true (default) and exclusive: false (>= 12 GiB)
    const heavy = 'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts'
    const light = 'packages/backend/tests/rfc627-backend-shard-planner.test.ts'
    const baseUnit = {
      label: 'shared-readonly',
      files: [heavy, light],
      isolate: false,
      usesPg: false,
      weightMs: 90_000,
    }
    const nonExclusive = splitMemoryHeavyUnits(
      [baseUnit],
      { [heavy]: 83_000, [light]: 2_000 },
      'core',
      { exclusive: false },
    )
    const heavyUnit = nonExclusive.find((u) => u.files.includes(heavy))
    expect(heavyUnit).toBeDefined()
    expect(heavyUnit!.files).toEqual([heavy])
    expect(heavyUnit!.exclusive ?? false).toBe(false)

    const exclusiveDefault = splitMemoryHeavyUnits(
      [baseUnit],
      { [heavy]: 83_000, [light]: 2_000 },
      'core',
    )
    expect(exclusiveDefault.find((u) => u.files.includes(heavy))?.exclusive).toBe(true)
  })

  test('T1d: PG gate workflow mounts -pggate- SQLite templates, mock opencode, and CLI caches without matrix.shard or v3-history-catalogs', () => {
    const raw = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci-work.yml'), 'utf8')
    const doc = parseYaml(raw) as {
      jobs: Record<
        string,
        { steps?: Array<{ name?: string; uses?: string; with?: Record<string, string> }> }
      >
    }
    const pgJob = doc.jobs['test-backend-postgresql']
    expect(pgJob).toBeDefined()
    const steps = pgJob!.steps ?? []
    const cacheKeys = steps
      .filter((s) => s.uses?.startsWith('actions/cache@'))
      .map((s) => s.with?.key ?? '')

    const tplKey = cacheKeys.find((k) => k.includes('release-sqlite-templates-v2-'))
    expect(tplKey).toBeDefined()
    expect(tplKey).toContain('-pggate-')
    expect(tplKey).not.toContain('matrix.shard')
    expect(cacheKeys.some((k) => k.includes('release-mock-opencode-bin-v1-'))).toBe(true)
    expect(cacheKeys.some((k) => k.includes('backend-cli-bin-v1-'))).toBe(true)
    expect(cacheKeys.some((k) => k.includes('v3-history-catalogs-v1-'))).toBe(false)
  })

  test('T1e: refresh-frontend-timings merges complete shards, blends base, prunes deleted files, and fails closed on partial/duplicate shards', () => {
    const fileA = 'packages/frontend/tests/a.test.tsx'
    const fileB = 'packages/frontend/tests/b.test.tsx'
    const deletedFile = 'packages/frontend/tests/deleted.test.tsx'

    const merged = mergeFrontendTimings({
      shardMaps: [{ [fileA]: 2000 }, { [fileB]: 600 }],
      mergeBase: { [fileA]: 1000, [deletedFile]: 500 },
      expectedFiles: [fileA, fileB],
      expectedShardCount: 2,
    })
    // Damped merge for regression (0.3*1000 + 0.7*2000 = 1700), fresh fileB (600), pruned deletedFile
    expect(merged.files[fileA]).toBe(1700)
    expect(merged.files[fileB]).toBe(600)
    expect(merged.files[deletedFile]).toBeUndefined()

    // Negative: duplicate file across shards must fail closed
    expect(() =>
      mergeFrontendTimings({
        shardMaps: [{ [fileA]: 2000 }, { [fileA]: 800, [fileB]: 600 }],
        expectedFiles: [fileA, fileB],
        expectedShardCount: 2,
      }),
    ).toThrow(/duplicate/i)

    // Negative: missing discovered file must fail closed
    expect(() =>
      mergeFrontendTimings({
        shardMaps: [{ [fileA]: 2000 }, { [fileB]: 600 }],
        expectedFiles: [fileA, fileB, 'packages/frontend/tests/c.test.tsx'],
        expectedShardCount: 2,
      }),
    ).toThrow(/missing/i)

    // Negative: wrong shard count must fail closed
    expect(() =>
      mergeFrontendTimings({
        shardMaps: [{ [fileA]: 2000, [fileB]: 600 }],
        expectedFiles: [fileA, fileB],
        expectedShardCount: 2,
      }),
    ).toThrow(/expected 2/i)

    // CLI atomic write smoke check in a temporary directory
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc696-fe-timings-'))
    try {
      const fakeRepo = join(dir, 'repo')
      const measuredDir = join(dir, 'measured')
      const outPath = join(dir, 'out.json')
      // Create minimal fake repo with 2 frontend test files
      mkdirSync(join(fakeRepo, 'packages/frontend/tests'), { recursive: true })
      mkdirSync(join(measuredDir, 's1'), { recursive: true })
      mkdirSync(join(measuredDir, 's2'), { recursive: true })
      writeFileSync(join(fakeRepo, fileA), '')
      writeFileSync(join(fakeRepo, fileB), '')
      writeFileSync(
        join(measuredDir, 's1/frontend-test-timings.json'),
        JSON.stringify({ version: 1, files: { [fileA]: 1200 } }),
      )
      writeFileSync(
        join(measuredDir, 's2/frontend-test-timings.json'),
        JSON.stringify({ version: 1, files: { [fileB]: 800 } }),
      )
      const cliResult = runRefreshFrontendTimings([measuredDir, outPath], fakeRepo)
      expect(cliResult.files).toEqual({ [fileA]: 1200, [fileB]: 800 })
      expect(existsSync(outPath)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('T1e: frontend timings classification and ci-timings workflow contracts', () => {
    expect(isFrontendTimingsOnlyPath('.github/frontend-test-timings.json')).toBe(true)
    expect(STANDARD_ONLY_FRONTEND_CI_SCRIPTS).toContain('scripts/ci/refresh-frontend-timings.ts')
    const feOnly = classifyChangedPaths(['.github/frontend-test-timings.json'])
    expect(feOnly.mode).toBe('standard')
    expect(feOnly.runFrontendFull).toBe(true)
    expect(feOnly.runE2e).toBe(false)
    expect(feOnly.backendContractScope).toBe('timings')

    const ciTimings = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci-timings.yml'), 'utf8')
    expect(ciTimings).toContain('frontend-only-ci')
    expect(ciTimings).toContain('has_frontend_timings')
    expect(ciTimings).toContain('scripts/ci/refresh-frontend-timings.ts')
  })
})

describe('RFC-696 Track 2 — Migration V2/V3 PG batching, release-upgrade & Core pool recovery', () => {
  test('T2a: computeMinDefaultTimeoutTarget is strictly monotonic and respects AW_TEST_BATCH_MIN_TIMEOUT_MS', () => {
    expect(
      computeMinDefaultTimeoutTarget(30_000, { AW_TEST_BATCH_MIN_TIMEOUT_MS: '120000' }, 5_000),
    ).toBe(120_000)
    expect(
      computeMinDefaultTimeoutTarget(180_000, { AW_TEST_BATCH_MIN_TIMEOUT_MS: '120000' }, 5_000),
    ).toBe(180_000)
    expect(computeMinDefaultTimeoutTarget(15_000, {}, 60_000)).toBe(60_000)
    expect(computeMinDefaultTimeoutTarget(0, {}, 60_000)).toBe(60_000)
    expect(computeMinDefaultTimeoutTarget(Number.NaN, {}, 30_000)).toBe(30_000)
  })

  test('T2a: buildRfc395FixtureDatabaseName honors AW_TEST_PG_SHARED_BATCH_PREFIX within 63 chars and cluster cache key avoids url.origin', () => {
    const prefixed = buildRfc395FixtureDatabaseName(PG_BASE_URL, 'v3h', {
      AW_TEST_PG_SHARED_BATCH: '1',
      AW_TEST_PG_SHARED_BATCH_PREFIX: 'aw_pg_sb_12345_0_',
    })
    expect(prefixed.startsWith('aw_pg_sb_12345_0_v3h_')).toBe(true)
    expect(prefixed.length).toBeLessThanOrEqual(63)
    expect(prefixed).toMatch(/^[a-z][a-z0-9_]{0,62}$/)

    // Unset batch mode keeps standard non-prefixed fixture naming
    const standard = buildRfc395FixtureDatabaseName(PG_BASE_URL, 'r395', {})
    expect(standard.startsWith('aw_pg_sb_')).toBe(false)
    expect(standard).toMatch(/^[a-z][a-z0-9_]{0,62}$/)

    // Cluster cache key never returns WHATWG URL's "null" origin and distinguishes hosts/ports
    const k1 = postgresqlFixtureClusterCacheKey('postgresql://postgres:pw@127.0.0.1:5432/db_a')
    const k2 = postgresqlFixtureClusterCacheKey('postgresql://postgres:pw@127.0.0.1:5432/db_b')
    const k3 = postgresqlFixtureClusterCacheKey('postgresql://postgres:pw@127.0.0.1:5433/db_a')
    expect(k1).not.toContain('null')
    expect(k1).toBe(k2)
    expect(k1).not.toBe(k3)
  })

  test('T2a: MIGRATION_PG_V2_V3_BATCH_POOL_FILES is populated, disjoint from SQLite in-memory pool, and carved by shard runner', () => {
    expect(MIGRATION_PG_V2_V3_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(80)
    const inMemSet = new Set<string>(SQLITE_INMEMORY_BATCH_POOL_FILES)
    for (const f of MIGRATION_PG_V2_V3_BATCH_POOL_FILES) {
      expect(inMemSet.has(f), `${f} must not overlap SQLITE_INMEMORY_BATCH_POOL_FILES`).toBe(false)
    }

    const sample = MIGRATION_PG_V2_V3_BATCH_POOL_FILES.slice(0, 6)
    const pgUnits = buildShardExecutionUnits({
      selectedFiles: [...sample],
      tier: 'migration',
      coverage: false,
      workers: 4,
      pgWorkers: 3,
      weights: Object.fromEntries(sample.map((f) => [f, 5_000])),
      baseEnv: { AW_TEST_POSTGRESQL_URL: PG_BASE_URL },
    })
    const batchUnits = pgUnits.filter((u) => u.label.startsWith('shared-pg-migration-v2v3'))
    expect(batchUnits.length).toBeGreaterThanOrEqual(1)
    expect(batchUnits.every((u) => u.pgSharedBatch && u.usesPg && u.timeoutMs === 120_000)).toBe(
      true,
    )
    expect(batchUnits.flatMap((u) => u.files).sort()).toEqual([...sample].sort())

    // Negative: when AW_TEST_PROVIDERS=sqlite, PG migration batching stays off
    const sqliteOnlyUnits = buildShardExecutionUnits({
      selectedFiles: [...sample],
      tier: 'migration',
      coverage: false,
      workers: 4,
      pgWorkers: 3,
      weights: Object.fromEntries(sample.map((f) => [f, 5_000])),
      baseEnv: { AW_TEST_POSTGRESQL_URL: PG_BASE_URL, AW_TEST_PROVIDERS: 'sqlite' },
    })
    expect(sqliteOnlyUnits.some((u) => u.label.startsWith('shared-pg-migration-v2v3'))).toBe(false)
  })

  test('T2c: scopedSpy restores in LIFO order and tracks active withScopedSpy depth', async () => {
    const obj = { first: () => 'orig-1', second: () => 'orig-2' }
    expect(getActiveWithScopedSpyDepth()).toBe(0)
    await withScopedSpy(async (spies) => {
      expect(getActiveWithScopedSpyDepth()).toBe(1)
      spies.spy(obj, 'first').mockReturnValue('mock-1')
      expect(obj.first()).toBe('mock-1')
      expect(obj.second()).toBe('orig-2')
      await withScopedSpy((innerSpies) => {
        expect(getActiveWithScopedSpyDepth()).toBe(2)
        innerSpies.spy(obj, 'second').mockReturnValue('mock-2')
        expect(obj.first()).toBe('mock-1')
        expect(obj.second()).toBe('mock-2')
      })
      expect(getActiveWithScopedSpyDepth()).toBe(1)
      expect(obj.first()).toBe('mock-1')
      expect(obj.second()).toBe('orig-2')
    })
    expect(getActiveWithScopedSpyDepth()).toBe(0)
    expect(obj.first()).toBe('orig-1')
    expect(obj.second()).toBe('orig-2')
    restoreAllUseScopedSpies()
  })

  test('T2c: withScopedRouteRegistry snapshots and restores both routeRegistry and OperationCatalog atomically', async () => {
    const beforeCount = allRouteMeta().length
    const beforeOps = captureOperationCatalogForTests().declarationsById.length
    expect(getActiveWithScopedRouteRegistryDepth()).toBe(0)
    await withScopedRouteRegistry(
      (registry) => {
        expect(getActiveWithScopedRouteRegistryDepth()).toBe(1)
        const app = new Hono()
        registry.registerRoute(
          app,
          {
            method: 'GET',
            path: '/api/__rfc696_probe__',
            permissions: [],
            publicReason: 'rfc696 probe',
            summary: 'probe',
            tokenAccess: 'allow',
          },
          (c) => c.text('ok'),
        )
        expect(allRouteMeta().some((r) => r.path === '/api/__rfc696_probe__')).toBe(true)
      },
      { reset: true },
    )
    expect(getActiveWithScopedRouteRegistryDepth()).toBe(0)
    expect(allRouteMeta().some((r) => r.path === '/api/__rfc696_probe__')).toBe(false)
    expect(allRouteMeta().length).toBe(beforeCount)
    expect(captureOperationCatalogForTests().declarationsById.length).toBe(beforeOps)
  })

  test('T2c: schemaFixtureDb enforces PRAGMA query_only = ON against accidental mutation', async () => {
    const db = schemaFixtureDb()
    const rows = await rawRows(db, sql`PRAGMA query_only`)
    expect((rows[0] as { query_only?: number } | undefined)?.query_only).toBe(1)
    await expect(
      Promise.resolve().then(() =>
        rawExec(db, sql`CREATE TABLE __rfc696_forbidden_write (id TEXT)`),
      ),
    ).rejects.toThrow()
  })

  test('T2c: SQLITE_GIT_HTTP_BATCH_POOL_FILES is populated and carved into shared-sqlite-git-http units', () => {
    expect(SQLITE_GIT_HTTP_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(25)
    const sample = SQLITE_GIT_HTTP_BATCH_POOL_FILES.slice(0, 4)
    const units = buildShardExecutionUnits({
      selectedFiles: [...sample],
      tier: 'core',
      coverage: false,
      workers: 3,
      weights: Object.fromEntries(sample.map((f) => [f, 2_000])),
      baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
    })
    const gitUnits = units.filter((u) => u.label.startsWith('shared-sqlite-git-http'))
    expect(gitUnits.length).toBe(1)
    expect(gitUnits[0]!.sharedGitHttpBatch).toBe(true)
    expect(gitUnits[0]!.timeoutMs).toBe(30_000)
    expect([...gitUnits[0]!.files].sort()).toEqual([...sample].sort())

    // Sanity-check resident gitHttpRemote helpers exist and clear auth rules cleanly
    expect(typeof startGitHttpRemote).toBe('function')
    expect(typeof stopGitHttpRemote).toBe('function')
    expect(() => clearAllGitHttpBasicAuth()).not.toThrow()
  })

  test('T2c: recovered scopedSpy, scopedRouteRegistry, and schemaFixture suites landed in shared Core pools', () => {
    const pooled = new Set<string>([
      ...SHARED_BATCH_POOL_FILES,
      ...SQLITE_INMEMORY_BATCH_POOL_FILES,
      ...SQLITE_APP_BATCH_POOL_FILES,
      ...SQLITE_GIT_HTTP_BATCH_POOL_FILES,
    ])
    for (const file of [
      'packages/backend/tests/rfc103-login-timing.test.ts',
      'packages/backend/tests/rfc305-architecture-lock.test.ts',
      'packages/backend/tests/rfc395-session-table-binding.test.ts',
      'packages/backend/tests/cached-repos-http.test.ts',
    ]) {
      expect(pooled.has(file), `${file} should be recovered into a shared pool`).toBe(true)
    }
  })
})

describe('RFC-696 Track 3 — E2E daemon cadences, splits & sharedBasicTest expansion', () => {
  test('T3a: mrTerminalControlWorker and digital-employee runtimeService wire daemonCadence helpers', () => {
    const mrWorker = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/backend/src/modules/integration/application/mrTerminalControlWorker.ts',
      ),
      'utf8',
    )
    expect(mrWorker).toContain('effectiveE2eLeaseMs')
    expect(mrWorker).toContain('effectiveObserverPollIntervalMs')
    expect(mrWorker).toContain('effectiveE2eRetryBackoffMs')

    const deRuntime = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/backend/src/modules/digital-employee/application/runtimeService.ts',
      ),
      'utf8',
    )
    expect(deRuntime).toContain('effectiveE2eRetryBackoffMs')
  })

  test('T3c: >=86 E2E specs use sharedBasicTest without startDaemon, and all 4 split specs are registered in timings', () => {
    const e2eDir = resolve(REPO_ROOT, 'e2e')
    const specs = readdirSync(e2eDir)
      .filter((name) => name.endsWith('.spec.ts'))
      .sort()

    let sharedCount = 0
    for (const name of specs) {
      const content = readFileSync(join(e2eDir, name), 'utf8')
      if (content.includes("from './shared-basic-fixture'")) {
        sharedCount += 1
        expect(content, `e2e/${name} must alias sharedBasicTest as test`).toMatch(
          /sharedBasicTest\s+as\s+test/,
        )
        expect(content, `e2e/${name} must not call startDaemon(`).not.toContain('startDaemon(')
      }
    }
    expect(sharedCount).toBeGreaterThanOrEqual(86)

    const timings = JSON.parse(
      readFileSync(resolve(REPO_ROOT, '.github/e2e-test-timings.json'), 'utf8'),
    ) as { platforms: Record<'linux' | 'macos' | 'windows', Record<string, number>> }

    for (const spec of RFC696_SPLIT_E2E_SPECS) {
      expect(existsSync(resolve(REPO_ROOT, spec)), `${spec} missing on disk`).toBe(true)
      for (const platform of ['linux', 'macos', 'windows'] as const) {
        expect(
          timings.platforms[platform][spec],
          `${spec} missing timing for ${platform}`,
        ).toBeGreaterThan(0)
      }
    }
  })
})

describe('RFC-696 Track 4 — PG gate batching, frontend setup/dom-shared & Core hotspots', () => {
  test('T4a: POSTGRESQL_GATE_SHARED_BATCH_FILES is a 7-file subset of gate files disjoint from parity files', () => {
    expect(POSTGRESQL_GATE_SHARED_BATCH_FILES).toHaveLength(7)
    const gateSet = new Set<string>(TEST_BACKEND_POSTGRESQL_FILES)
    const paritySet = new Set<string>(POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES)
    for (const file of POSTGRESQL_GATE_SHARED_BATCH_FILES) {
      expect(gateSet.has(file), `${file} must be in TEST_BACKEND_POSTGRESQL_FILES`).toBe(true)
      expect(paritySet.has(file), `${file} must not be in dual-engine parity set`).toBe(false)
    }
    const prefix = buildPostgresqlGateSharedBatchPrefix(12345, 0)
    expect(prefix).toMatch(/^aw_pg_gb_12345_0_$/)
  })

  test('T4a: runPostgresqlGate runs shared batch with prefix cleanup, recovers per-file failure attribution, and refuses silent green on batch-only failure', async () => {
    const batchMembers = POSTGRESQL_GATE_SHARED_BATCH_FILES.slice(0, 3)
    const isolatedFile = 'packages/backend/tests/rfc357-postgresql-page.integration.test.ts'
    const files = [isolatedFile, ...batchMembers]

    // 1. Happy path: 3 batchable files run in one runBatch call with AW_TEST_PG_SHARED_BATCH=1 + prefix cleanup
    const batchCalls: string[][] = []
    const singleCalls: string[] = []
    const cleanedPrefixes: string[] = []
    const okRun = await runPostgresqlGate({
      files,
      baseUrl: PG_BASE_URL,
      concurrency: 2,
      repoRoot: REPO_ROOT,
      baseEnv: { PATH: process.env.PATH },
      provisionSlot: async () => {},
      cleanupSlot: async () => {},
      cleanupBatchPrefix: async (_url, prefix) => {
        cleanedPrefixes.push(prefix)
        return []
      },
      runBatch: async (batchFiles, env) => {
        expect(env.AW_TEST_PG_SHARED_BATCH).toBe('1')
        expect(env.AW_TEST_PG_SHARED_BATCH_PREFIX).toMatch(/^aw_pg_gb_\d+_\d+_$/)
        expect(env.AW_TEST_PROVIDERS).toBe('postgresql')
        batchCalls.push([...batchFiles])
        return { exitCode: 0, output: '3 pass\n0 fail\n' }
      },
      runFile: async (file) => {
        singleCalls.push(file)
        return { exitCode: 0, output: `ran ${file}` }
      },
    })
    expect(batchCalls).toEqual([[...batchMembers]])
    expect(singleCalls).toEqual([isolatedFile])
    expect(cleanedPrefixes).toHaveLength(1)
    expect(okRun.failedFiles).toEqual([])
    expect(okRun.results.map((r) => r.file)).toEqual(files)

    // 2. Failure attribution fallback: batch fails -> isolated runFile re-runs recover exact failed file
    const fallbackFiles: string[] = []
    const attrRun = await runPostgresqlGate({
      files: [...batchMembers],
      baseUrl: PG_BASE_URL,
      concurrency: 1,
      repoRoot: REPO_ROOT,
      baseEnv: { PATH: process.env.PATH },
      provisionSlot: async () => {},
      cleanupSlot: async () => {},
      cleanupBatchPrefix: async () => [],
      runBatch: async () => ({ exitCode: 1, output: 'batch boom' }),
      runFile: async (file) => {
        fallbackFiles.push(file)
        return { exitCode: file === batchMembers[1] ? 1 : 0, output: `isolated ${file}` }
      },
    })
    expect(fallbackFiles).toEqual([...batchMembers])
    expect(attrRun.failedFiles).toEqual([batchMembers[1]!])

    // 3. Refuse silent green when batch fails but every isolated retry passes
    const ghostRun = await runPostgresqlGate({
      files: [...batchMembers],
      baseUrl: PG_BASE_URL,
      concurrency: 1,
      repoRoot: REPO_ROOT,
      baseEnv: { PATH: process.env.PATH },
      provisionSlot: async () => {},
      cleanupSlot: async () => {},
      cleanupBatchPrefix: async () => [],
      runBatch: async () => ({ exitCode: 1, output: 'cross-file failure' }),
      runFile: async (file) => ({ exitCode: 0, output: `isolated ok ${file}` }),
    })
    expect(ghostRun.failedFiles).toEqual([batchMembers[0]!])
    expect(ghostRun.combinedOutput).toContain('cross-file failure')
  })

  test('T4b: frontend setup.ts skips baseline restore only on fresh workers and vitest.config.ts keeps migrated RFC-696 files out of domIsolatedFiles', () => {
    const setupSrc = readFileSync(resolve(REPO_ROOT, 'packages/frontend/tests/setup.ts'), 'utf8')
    const freshIdx = setupSrc.indexOf('const isFreshWorker')
    const captureIdx = setupSrc.indexOf('const workerBaseline = getOrCaptureWorkerBaseline()')
    expect(freshIdx).toBeGreaterThan(-1)
    expect(captureIdx).toBeGreaterThan(freshIdx)
    expect(setupSrc).toContain('if (!isFreshWorker)')
    expect(setupSrc).toContain('skipPointerRelease: true')
    expect(setupSrc).toContain('releaseReactPointerState()')

    const vitestPath = resolve(REPO_ROOT, 'packages/frontend/vitest.config.ts')
    const domIsolated = extractStringArrayConst(vitestPath, 'domIsolatedFiles')
    expect(domIsolated.length).toBeGreaterThanOrEqual(30)
    expect(domIsolated.length).toBeLessThanOrEqual(104)
    const domIsolatedSet = new Set(domIsolated)
    for (const migrated of MIGRATED_RFC696_FRONTEND_DOM_SHARED_FILES) {
      expect(
        domIsolatedSet.has(migrated),
        `${migrated} must be moved out of domIsolatedFiles`,
      ).toBe(false)
    }
  })

  test('T4c: statisticsOracle store.versions() cache is strictly opt-in (default off)', async () => {
    let versionCalls = 0
    const fakeStore = {
      versions: async () => {
        versionCalls += 1
        return new Map<string, number>([['all', versionCalls]])
      },
    } as unknown as ProjectionStore
    const fakeSources = {} as unknown as ProcessSources
    const fakeDb = {} as unknown as Parameters<typeof oracleEngines>[0]['db']

    const defaultEngines = oracleEngines({
      db: fakeDb,
      sources: fakeSources,
      store: fakeStore,
      clock: () => 1_000_000,
    })
    const c1 = await defaultEngines.expectedCoverage({ type: null, capability: null, unit: null })
    const c2 = await defaultEngines.expectedCoverage({ type: null, capability: null, unit: null })
    expect(versionCalls).toBe(2)
    expect(c1.version).toBe(1)
    expect(c2.version).toBe(2)

    versionCalls = 0
    const immutableEngines = oracleEngines({
      db: fakeDb,
      sources: fakeSources,
      store: fakeStore,
      clock: () => 1_000_000,
      immutableWorld: true,
    })
    const ic1 = await immutableEngines.expectedCoverage({
      type: null,
      capability: null,
      unit: null,
    })
    const ic2 = await immutableEngines.expectedCoverage({
      type: null,
      capability: null,
      unit: null,
    })
    expect(versionCalls).toBe(1)
    expect(ic1.version).toBe(1)
    expect(ic2.version).toBe(1)
  })

  test('T4d: RFC-696 contract suite is registered across all CI meta/contract guard lists', () => {
    const selfPath = 'packages/backend/tests/rfc696-ci-wave2-consolidation.test.ts'
    expect(BACKEND_TEST_META_GUARD_FILES).toContain(selfPath)
    expect(BACKEND_FRONTEND_CONTRACT_TESTS).toContain(selfPath)
    expect(BACKEND_E2E_CONTRACT_TESTS).toContain(selfPath)
    expect(BACKEND_TIMINGS_CONTRACT_TESTS).toContain(selfPath)
  })
})
