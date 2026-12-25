// RFC-704: positive + negative contract guards covering Wave 1 (T1a–T1e), Wave 2 (T2a–T2d),
// and Wave 3 (T3a–T3b) cold-boot elimination, full-channel scheduling, and deep consolidation.
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { seedPerformanceCorpus } from '../../../scripts/perf-seed'
import {
  prepareSoakDataset,
  restorePreparedSoakDbCache,
  savePreparedSoakDbCache,
} from '../../../scripts/rfc338-maintenance-soak'
import {
  BACKEND_CORE_SHARDS,
  DEFAULT_MIGRATION_FILE_MS,
  discoverBackendTests,
  filterBackendTestsByTier,
  loadBackendTimingWeights,
  MEMORY_HEAVY_BACKEND_TEST_FILES,
  planBackendShards,
} from '../../../scripts/ci/backend-shards'
import {
  MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES,
  MIGRATION_PG_V2_V3_BATCH_POOL_FILES,
  SHARED_BATCH_POOL_FILES,
  SHARED_CORPUS_CLUSTER_FILES,
  SQLITE_APP_CORPUS_CLUSTER_FILES,
  SQLITE_INMEMORY_CORPUS_CLUSTER_FILES,
} from '../../../scripts/ci/backend-shared-pool'
import {
  BACKEND_TEST_META_GUARD_FILES,
  isBackendTimingsOnlyPath,
} from '../../../scripts/ci/classify-ci-changes'
import {
  OS_CORE_SHARED_FIXTURE_AFFINITY_GROUPS,
  partitionShardFilesIntoDurationTiers,
  planE2EShards,
  type DiscoveredE2ETest,
  type E2ETimings,
} from '../../../scripts/ci/e2e-shards'
import {
  dampBackendTimings,
  parseRefreshBackendTimingsArgs,
} from '../../../scripts/ci/refresh-backend-timings'
import { buildBackendFileListCommands } from '../../../scripts/ci/run-backend-file-list'
import {
  BACKEND_E2E_CONTRACT_TESTS,
  BACKEND_FRONTEND_CONTRACT_TESTS,
  BACKEND_TIMINGS_CONTRACT_TESTS,
  buildContractFastPathCommands,
  resolveBackendContractScopeFiles,
} from '../../../scripts/ci/run-backend-frontend-contract-tests'
import {
  buildShardExecutionUnits,
  ISOLATED_PG_SINGLE_FILE_THRESHOLD_MS,
  partitionBackendCoreExecutionChannels,
  SHARED_SQLITE_APP_CORPUS_SPLIT_THRESHOLD_MS,
  SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES,
  splitAppClusteredChunks,
} from '../../../scripts/ci/run-backend-shard'
import { openDb } from './helpers/sqliteDatabase'
import { loadSqliteSourceManifestWithOptionalTestCache } from '@/platform/persistence/migration/freeze/sqliteSourceManifest'
import {
  persistenceCatalogCache,
  persistenceHead,
  persistencePostgresqlCatalogs,
} from '@/bootstrap/persistenceHead'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { installSqliteBaseline } from '@/platform/persistence/sqlite/baseline'
import { scanTransactionEffects } from './architecture/transactionEffects'
import {
  DOM_ISOLATED_ENV_OVERHEAD_MS,
  estimateFrontendTestWeight,
} from '../../frontend/tests/weightedShardLogic'
import {
  analyzeMigrationPgV2V3BatchPurity,
  extractFilePurityFacts,
  makeBackendImportResolver,
} from './helpers/backendBatchPurityAnalyzer'
import {
  buildNonEmptyTablesProbeSql,
  diffGoldenDb,
  dumpGoldenDb,
  GOLDEN_NON_EMPTY_PROBE_CHUNK_SIZE,
} from './helpers/goldenDbSnapshot'
import type { ProviderHarness } from './helpers/eachProvider'
import { memoizeReadOnlyCallStore, oracleEngines } from './helpers/statisticsOracle'
import type { CallStore } from '@/modules/run-observability/application/ports/callStore'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import type { ProjectionStore } from '@/modules/run-observability/application/projection/ports'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const resolveImport = makeBackendImportResolver(REPO_ROOT)

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8')
}

function parseFrontendVitestArray(arrayName: 'sourceGuardFiles' | 'domIsolatedFiles'): string[] {
  const src = readRepoFile('packages/frontend/vitest.config.ts')
  const sf = ts.createSourceFile('vitest.config.ts', src, ts.ScriptTarget.Latest, true)
  let items: string[] | undefined
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === arrayName &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      items = node.initializer.elements
        .filter((el): el is ts.StringLiteral => ts.isStringLiteral(el))
        .map((el) => el.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (!items) throw new Error(`Failed to locate ${arrayName} in packages/frontend/vitest.config.ts`)
  return items
}

describe('RFC-704 Wave 1: scheduling, cold-boot elimination, full-channel pooling & pipeline caching', () => {
  test('T1a: migration isolated-PG split, default weight, SQLite release-matrix batch size, and Core cluster pinning', () => {
    expect(ISOLATED_PG_SINGLE_FILE_THRESHOLD_MS).toBe(5_000)
    expect(SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES).toBe(2)
    expect(SHARED_SQLITE_APP_CORPUS_SPLIT_THRESHOLD_MS).toBe(45_000)
    expect(DEFAULT_MIGRATION_FILE_MS).toBe(30_000)

    // Unmeasured or >= 5000ms pgIsolated migration files split into 1-file units; small < 5000ms files still pack.
    const pgIsoHeavy = 'packages/backend/tests/rfc395-r1-engine-parity.test.ts'
    const pgIsoUnmeasured = 'packages/backend/tests/rfc395-af1-hosted-installation.test.ts'
    const pgIsoSmallA = 'packages/backend/tests/rfc374-node-run-seq-migration.test.ts'
    const pgIsoSmallB = 'packages/backend/tests/rfc395-apply-target-recovery.test.ts'
    const units = buildShardExecutionUnits({
      selectedFiles: [pgIsoHeavy, pgIsoUnmeasured, pgIsoSmallA, pgIsoSmallB],
      tier: 'migration',
      coverage: false,
      workers: 2,
      pgWorkers: 1,
      weights: {
        [pgIsoHeavy]: 18_000,
        [pgIsoSmallA]: 1_200,
        [pgIsoSmallB]: 1_500,
      },
      baseEnv: { AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/rfc357' },
    })
    const heavyUnit = units.find((u) => u.files.includes(pgIsoHeavy))
    const unmeasuredUnit = units.find((u) => u.files.includes(pgIsoUnmeasured))
    expect(heavyUnit?.files).toEqual([pgIsoHeavy])
    expect(unmeasuredUnit?.files).toEqual([pgIsoUnmeasured])
    expect(unmeasuredUnit?.weightMs).toBeGreaterThanOrEqual(DEFAULT_MIGRATION_FILE_MS)

    // splitAppClusteredChunks splits appCorpus > 45_000ms into at most 2 chunks.
    const appCorpusSample = SQLITE_APP_CORPUS_CLUSTER_FILES.slice(0, 4)
    if (appCorpusSample.length >= 2) {
      const chunks = splitAppClusteredChunks(
        appCorpusSample,
        Object.fromEntries(appCorpusSample.map((f) => [f, 20_000])),
        35,
        1_000,
      )
      expect(chunks.length).toBe(2)
      expect(chunks.flatMap((c) => c.files).sort()).toEqual([...appCorpusSample].sort())
    }

    // Core 4-shard pinning: SHARED_CORPUS -> shard 2 (index 1), APP_CORPUS -> shard 3 (index 2),
    // INMEMORY_CORPUS -> shard 4 (index 3, never shard 1 which carries SHARD_1_SETUP_OFFSET_MS).
    const coreFiles = filterBackendTestsByTier(discoverBackendTests(REPO_ROOT), 'core')
    const corePlan = planBackendShards(
      coreFiles,
      loadBackendTimingWeights(REPO_ROOT, 'core'),
      'core',
      1,
      BACKEND_CORE_SHARDS,
    )
    expect(corePlan.assignments).toHaveLength(4)
    const shard2 = new Set(corePlan.assignments[1]!)
    const shard3 = new Set(corePlan.assignments[2]!)
    const shard4 = new Set(corePlan.assignments[3]!)
    const memoryHeavySet = new Set(MEMORY_HEAVY_BACKEND_TEST_FILES)
    for (const f of SHARED_CORPUS_CLUSTER_FILES) {
      if (coreFiles.includes(f) && !memoryHeavySet.has(f)) expect(shard2.has(f)).toBe(true)
    }
    for (const f of SQLITE_APP_CORPUS_CLUSTER_FILES) {
      if (coreFiles.includes(f)) expect(shard3.has(f)).toBe(true)
    }
    for (const f of SQLITE_INMEMORY_CORPUS_CLUSTER_FILES) {
      if (coreFiles.includes(f)) expect(shard4.has(f)).toBe(true)
    }

    // Small file list safety (r1 P1-2): pinning never causes empty-shard failures on tiny file lists.
    const tinyPlan = planBackendShards(
      [
        SHARED_CORPUS_CLUSTER_FILES[0]!,
        SQLITE_APP_CORPUS_CLUSTER_FILES[0]!,
        SQLITE_INMEMORY_CORPUS_CLUSTER_FILES[0]!,
        'packages/backend/tests/health.test.ts',
      ],
      {},
      'core',
      1,
      4,
    )
    expect(tinyPlan.assignments.every((s) => s.length >= 1)).toBe(true)
  })

  test('T1a: migration timings refresh CLI, ci-timings workflow, classifier & downward adaptive EWMA', () => {
    const parsedMig = parseRefreshBackendTimingsArgs([
      '--tier',
      'migration',
      '/tmp/mig-artifacts',
      '12345',
      '.github/backend-migration-test-timings.json',
    ])
    expect(parsedMig.tier).toBe('migration')
    expect(parsedMig.output).toContain('backend-migration-test-timings.json')
    expect(isBackendTimingsOnlyPath('.github/backend-migration-test-timings.json')).toBe(true)
    expect(isBackendTimingsOnlyPath('.github/backend-migration-test-timings.source.json')).toBe(
      true,
    )

    // Downward step (>35% drop, unclamped) uses fast 0.15/0.85 EWMA; upward spike keeps 0.35/0.65 damping.
    const prev = {
      version: 1 as const,
      files: {
        'packages/backend/tests/a.test.ts': 20_000,
        'packages/backend/tests/b.test.ts': 10_000,
      },
    }
    const next = {
      version: 1 as const,
      files: {
        'packages/backend/tests/a.test.ts': 5_000,
        'packages/backend/tests/b.test.ts': 18_000,
      },
    }
    const damped = dampBackendTimings(next, prev)
    // Downward: round(0.15 * 20000 + 0.85 * 5000) = 7250
    expect(damped.files['packages/backend/tests/a.test.ts']).toBe(7_250)
    // Upward: round(0.35 * 10000 + 0.65 * 18000) = 15200
    expect(damped.files['packages/backend/tests/b.test.ts']).toBe(15_200)

    const ciWorkYml = readRepoFile('.github/workflows/ci-work.yml')
    const ciTimingsYml = readRepoFile('.github/workflows/ci-timings.yml')
    expect(ciWorkYml).toContain('backend-migration-timings-${{ matrix.shard }}')
    expect(ciTimingsYml).toContain('has_migration_timings')
    expect(ciTimingsYml).toContain('backend-migration-test-timings.json')
  })

  test('T1b: persistenceHead memoization, lazy PG bundle history, and fail-closed bun:jsc SQLite manifest cache', async () => {
    // Same memoized references returned across calls.
    expect(persistenceHead()).toBe(persistenceHead())
    expect(persistenceCatalogCache()).toBe(persistenceCatalogCache())
    expect(persistencePostgresqlCatalogs()).toBe(persistencePostgresqlCatalogs())

    // databaseProviderRuntime skips history() when installed >= head.contract.version.
    const runtimeSrc = readRepoFile(
      'packages/backend/src/platform/persistence/databaseProviderRuntime.ts',
    )
    expect(runtimeSrc).toContain('installed < head.contract.version')

    // bundle.ts supports { includePostgresql: false } without mutating module-singleton-exceptions.json,
    // and calling default loadFrozenEpoch1History() afterwards upgrades the same cache entry with postgresql.
    const sqliteOnly = await loadFrozenEpoch1History({ includePostgresql: false })
    expect(sqliteOnly.sqliteTags.length).toBeGreaterThan(200)
    expect('postgresql' in sqliteOnly).toBe(false)
    const full = await loadFrozenEpoch1History()
    expect(full.chainDigest).toBe(sqliteOnly.chainDigest)
    expect(full.postgresql.versions.length).toBeGreaterThan(10)

    // Relative AW_TEST_FIXTURE_CACHE_DIR is ignored (fail-closed, no disk cache created).
    const relManifest = await loadSqliteSourceManifestWithOptionalTestCache({
      AW_TEST_FIXTURE_CACHE_DIR: 'relative/cache/dir',
    })
    expect(relManifest.sources.length).toBeGreaterThan(200)

    // Absolute AW_TEST_FIXTURE_CACHE_DIR populates bun:jsc cache, hits on 2nd call,
    // and recovers fail-closed if a cached payload byte is tampered (same size).
    const cacheDir = mkdtempSync(join(tmpdir(), 'rfc704-sqlite-manifest-cache-'))
    try {
      const env = { AW_TEST_FIXTURE_CACHE_DIR: cacheDir }
      const cold = await loadSqliteSourceManifestWithOptionalTestCache(env)
      const manifestCacheDir = join(cacheDir, 'sqlite-source-manifest')
      const cacheFiles = readdirSync(manifestCacheDir).filter((f) => f.endsWith('.jscbin'))
      expect(cacheFiles.length).toBe(1)
      const warm = await loadSqliteSourceManifestWithOptionalTestCache(env)
      expect(warm.chainDigest).toBe(cold.chainDigest)
      expect(warm.sources.length).toBe(cold.sources.length)

      // Tamper one payload byte (same byte length!) -> SHA-256 mismatch -> fail-closed rebuild.
      const cachePath = join(manifestCacheDir, cacheFiles[0]!)
      const raw = Buffer.from(readFileSync(cachePath))
      expect(raw.length).toBeGreaterThan(128)
      raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff
      writeFileSync(cachePath, raw)
      const recovered = await loadSqliteSourceManifestWithOptionalTestCache(env)
      expect(recovered.chainDigest).toBe(cold.chainDigest)
      expect(recovered.sources.length).toBe(cold.sources.length)
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }

    // Lock poll intervals tightened to 200ms: the waits, and the timer that asks while the session lasts.
    const lockSrc = readRepoFile(
      'packages/backend/src/modules/system-operations/infrastructure/local/autoUpgradeSessionLock.ts',
    )
    expect(lockSrc).toContain('await Bun.sleep(200)')
    expect(lockSrc).toContain('intervalMs: 200,')
  }, 30_000)

  test('T1c: shared partitionBackendCoreExecutionChannels powers windows-platform and contract fast-path', () => {
    const sampleFiles = [SHARED_BATCH_POOL_FILES[0]!, 'packages/backend/tests/health.test.ts']
    const sqlitePartition = partitionBackendCoreExecutionChannels(sampleFiles, {
      sharedPool: true,
      baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
    })
    expect(sqlitePartition.units.length).toBeGreaterThan(0)
    expect(sqlitePartition.shared).toContain(SHARED_BATCH_POOL_FILES[0]!)

    // Negative: when PG URL is present, SQLite-only channels must NOT batch PG-capable tests.
    const pgPartition = partitionBackendCoreExecutionChannels(
      ['packages/backend/tests/health.test.ts'],
      {
        sharedPool: true,
        baseEnv: {
          AW_TEST_PROVIDERS: 'sqlite,postgresql',
          AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/rfc357',
        },
      },
    )
    expect(
      pgPartition.units.every(
        (u) => u.poolChannel === 'isolated' || u.poolChannel === 'shared-readonly',
      ),
    ).toBe(true)

    // File-list runner & contract fast-path runner both emit pooled channel commands.
    const fileListPlan = buildBackendFileListCommands(sampleFiles, {
      sharedPool: true,
      env: { AW_TEST_PROVIDERS: 'sqlite' },
    })
    expect(fileListPlan.commands.length).toBeGreaterThan(0)
    const contractPlan = buildContractFastPathCommands(resolveBackendContractScopeFiles('timings'))
    expect(contractPlan.commands.length).toBeGreaterThan(0)
    expect(contractPlan.commands.some((c) => c.channel === 'shared')).toBe(true)

    // windows-platform.yml enables --shared-pool.
    const winYml = readRepoFile('.github/workflows/windows-platform.yml')
    expect(winYml).toContain('--shared-pool')
  })

  test('T1d: os-core E2E single-project coalescing and commit shared-fixture affinity', () => {
    const commitGroup = OS_CORE_SHARED_FIXTURE_AFFINITY_GROUPS.find((g) =>
      g.includes('e2e/commit-push.spec.ts'),
    )
    expect(commitGroup).toEqual([
      'e2e/commit-push.spec.ts',
      'e2e/commit-push-rejection.spec.ts',
      'e2e/rfc319-worktree-and-commit.spec.ts',
    ])

    // Default (coalesceSingleProject=false) preserves multi-tier behavior; true coalesces to single tier-0.
    const files = ['e2e/a.spec.ts', 'e2e/b.spec.ts', 'e2e/c.spec.ts']
    const tierTimings: E2ETimings = {
      version: 1,
      defaultMs: 10_000,
      platforms: {
        linux: {
          'e2e/a.spec.ts': 65_000,
          'e2e/b.spec.ts': 20_000,
          'e2e/c.spec.ts': 5_000,
        },
        macos: {},
        windows: {
          'e2e/commit-push.spec.ts': 40_000,
          'e2e/commit-push-rejection.spec.ts': 35_000,
          'e2e/rfc319-worktree-and-commit.spec.ts': 25_000,
          'e2e/main.spec.ts': 50_000,
          'e2e/review.spec.ts': 30_000,
          'e2e/auth.spec.ts': 20_000,
        },
      },
    }
    const defaultTiers = partitionShardFilesIntoDurationTiers(
      files,
      tierTimings,
      'linux',
      'chromium',
    )
    expect(defaultTiers.length).toBeGreaterThan(1)
    const coalesced = partitionShardFilesIntoDurationTiers(
      files,
      tierTimings,
      'linux',
      'chromium',
      {
        coalesceSingleProject: true,
      },
    )
    expect(coalesced).toHaveLength(1)
    expect(coalesced[0]!.project).toBe('chromium-tier-0')
    expect(coalesced[0]!.files).toEqual(files)

    // planE2EShards keeps all commit affinity specs on the SAME shard in os-core 2-shard mode.
    const fakeTests: DiscoveredE2ETest[] = [
      'e2e/commit-push.spec.ts',
      'e2e/commit-push-rejection.spec.ts',
      'e2e/rfc319-worktree-and-commit.spec.ts',
      'e2e/main.spec.ts',
      'e2e/review.spec.ts',
      'e2e/auth.spec.ts',
    ].map((file, i) => ({
      id: `t-${i}`,
      file,
      titlePath: [file],
      project: 'chromium',
      expectedStatus: 'passed',
    }))
    const plan = planE2EShards(fakeTests, tierTimings, 'windows', 1, 2, null, 'os-core')
    const inS1 = commitGroup!.filter((f) => plan.assignments[0]!.includes(f)).length
    const inS2 = commitGroup!.filter((f) => plan.assignments[1]!.includes(f)).length
    expect(inS1 === 3 || inS2 === 3).toBe(true)
    expect(inS1 + inS2).toBe(3)
  })

  test('T1e: build-binary worker mode, Core CLI cache, lint Lane 4, and nightly workflow caches', () => {
    const buildSrc = readRepoFile('scripts/build-binary.ts')
    expect(buildSrc).toContain('--daemon-worker')

    const ciWork = parseYaml(readRepoFile('.github/workflows/ci-work.yml')) as Record<
      string,
      unknown
    >
    const ciWorkText = readRepoFile('.github/workflows/ci-work.yml')
    expect(ciWork).toBeDefined()
    expect(ciWorkText).toContain('AW_BACKEND_CLI_BINARY')
    expect(ciWorkText).toContain('backend-cli-bin-v1-')

    const soakYml = readRepoFile('.github/workflows/maintenance-soak-nightly.yml')
    const soakScript = readRepoFile('scripts/rfc338-maintenance-soak.ts')
    expect(soakYml).toContain('--prepared-db-cache')
    expect(soakScript).toContain("flag('prepared-db-cache')")

    const macosYml = readRepoFile('.github/workflows/backend-macos-nightly.yml')
    expect(macosYml).toContain('release-sqlite-templates')
    expect(macosYml).toContain('release-mock-opencode-bin')
    expect(macosYml).toContain('backend-cli-bin')

    const visualYml = readRepoFile('.github/workflows/visual-regression-nightly.yml')
    expect(visualYml).toContain('--workers=2')
  })

  test('T1e: prepared soak DB cache re-stamps active SQLite generation fence and rejects mismatched metadata without corrupting target DB', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'rfc704-soak-cache-'))
    const migrationsFolder = resolve(REPO_ROOT, 'packages/backend/db/migrations')
    const head = persistenceHead()
    const coldDbPath = join(tmp, 'cold.sqlite')
    const warmDbPath = join(tmp, 'warm.sqlite')
    const cachePath = join(tmp, 'prepared.sqlite')
    const coldGen = 'dbg_rfc704_soak_cold'
    const warmGen = 'dbg_rfc704_soak_warm'

    try {
      for (const [path, generationId] of [
        [coldDbPath, coldGen],
        [warmDbPath, warmGen],
      ] as const) {
        const raw = new Database(path)
        try {
          installSqliteBaseline({ head, metaTables: EPOCH2_META_TABLES }, raw, {
            generationId,
            bootstrap: 'ready',
          })
        } finally {
          raw.close()
        }
      }

      const coldDb = openDb({
        path: coldDbPath,
        generationId: coldGen,
        migrationsFolder,
        skipMigrations: true,
        skipIntegrityCheck: true,
        journalMode: 'preserve',
        busyTimeoutMs: 5_000,
        slowQueryMs: 0,
      })
      try {
        await seedPerformanceCorpus({
          db: coldDb,
          session: databaseSessionFor(coldDb),
          dimensions: { tasks: 2, runsPerTask: 2, events: 4, deliveries: 1, repos: 1 },
        })
      } finally {
        ;(coldDb as unknown as { $client: { close(): void } }).$client.close()
      }

      const preparation = prepareSoakDataset(coldDbPath)
      const meta = savePreparedSoakDbCache({
        dbPath: coldDbPath,
        cachePath,
        scale: 'small',
        preparation,
      })
      expect(meta.version).toBe(1)
      expect(meta.scale).toBe('small')

      // Scale mismatch must fail cleanly without touching the freshly initialized warm DB.
      const wrongScale = restorePreparedSoakDbCache({
        dbPath: warmDbPath,
        cachePath,
        generationId: warmGen,
        scale: 'full',
      })
      expect(wrongScale.restored).toBe(false)

      // Schema digest mismatch in metadata must also fail cleanly without touching warmDbPath.
      const metaPath = `${cachePath}.meta.json`
      const origMeta = readFileSync(metaPath, 'utf8')
      writeFileSync(
        metaPath,
        JSON.stringify({ ...meta, contractDigest: '0'.repeat(64) }, null, 2),
        'utf8',
      )
      const wrongDigest = restorePreparedSoakDbCache({
        dbPath: warmDbPath,
        cachePath,
        generationId: warmGen,
        scale: 'small',
      })
      expect(wrongDigest.restored).toBe(false)
      writeFileSync(metaPath, origMeta, 'utf8')

      // Confirm warm DB remained untouched (0 tasks) after rejected restores.
      const untouched = new Database(warmDbPath, { readonly: true })
      try {
        expect((untouched.query('SELECT count(*) AS n FROM tasks').get() as { n: number }).n).toBe(
          0,
        )
      } finally {
        untouched.close()
      }

      // Valid warm restore must copy rows AND re-stamp generation fencing to `warmGen`.
      const restored = restorePreparedSoakDbCache({
        dbPath: warmDbPath,
        cachePath,
        generationId: warmGen,
        scale: 'small',
      })
      expect(restored.restored).toBe(true)
      if (restored.restored) {
        expect(restored.preparation).toEqual(preparation)
      }

      // Opening with the stale cold generation MUST be rejected by guardSqliteGenerationWrites.
      expect(() =>
        openDb({
          path: warmDbPath,
          generationId: coldGen,
          migrationsFolder,
          skipMigrations: true,
          skipIntegrityCheck: true,
          journalMode: 'preserve',
          busyTimeoutMs: 5_000,
          slowQueryMs: 0,
        }),
      ).toThrow('sqlite-active-generation-mismatch')

      // Opening with the current warm generation MUST succeed AND allow fenced live writes.
      const warmDb = openDb({
        path: warmDbPath,
        generationId: warmGen,
        migrationsFolder,
        skipMigrations: true,
        skipIntegrityCheck: true,
        journalMode: 'preserve',
        busyTimeoutMs: 5_000,
        slowQueryMs: 0,
      })
      try {
        const client = (warmDb as unknown as { $client: Database }).$client
        expect((client.query('SELECT count(*) AS n FROM tasks').get() as { n: number }).n).toBe(2)
        client
          .query("UPDATE auth_login_policy SET bootstrap_completed_at = 1 WHERE id = 'global'")
          .run()
        const marker = client
          .query('SELECT first_live_write_at FROM aw_meta_first_write WHERE generation_id = ?')
          .get(warmGen) as { first_live_write_at: number | null } | null
        expect(marker?.first_live_write_at).not.toBeNull()
      } finally {
        ;(warmDb as unknown as { $client: { close(): void } }).$client.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('RFC-704 Wave 2: boundary guards, golden snapshots, frontend dom-isolated & E2E fixtures', () => {
  test('T2a: S15 boundary helpers, single-pass FilePurityFacts, --tracked-only sync, and INMEMORY corpus cluster', () => {
    expect(
      existsSync(
        resolve(REPO_ROOT, 'packages/backend/tests/architecture/applicationBoundaryHelpers.ts'),
      ),
    ).toBe(true)
    const boundaryFiles = readdirSync(resolve(REPO_ROOT, 'packages/backend/tests')).filter((f) =>
      /^rfc6(?:8[1-9]|9[0-5])-.*-application-boundary\.test\.ts$/.test(f),
    )
    expect(boundaryFiles.length).toBeGreaterThanOrEqual(13)
    const allCorpusSet = new Set<string>([
      ...SHARED_CORPUS_CLUSTER_FILES,
      ...SQLITE_APP_CORPUS_CLUSTER_FILES,
      ...SQLITE_INMEMORY_CORPUS_CLUSTER_FILES,
    ])
    for (const file of boundaryFiles) {
      const src = readRepoFile(`packages/backend/tests/${file}`)
      expect(src).toContain('applicationBoundaryHelpers')
      expect(allCorpusSet.has(`packages/backend/tests/${file}`)).toBe(true)
    }

    // Single-pass FilePurityFacts caches identical reference per file.
    const cache = new Map()
    const sample = `import { expect, test } from 'bun:test'\ntest('ok', () => { expect(1).toBe(1) })`
    const f1 = extractFilePurityFacts(
      'packages/backend/tests/sample.test.ts',
      sample,
      resolveImport,
      cache,
    )
    const f2 = extractFilePurityFacts(
      'packages/backend/tests/sample.test.ts',
      sample,
      resolveImport,
      cache,
    )
    expect(f1).toBe(f2)

    const syncScript = readRepoFile('scripts/sync-backend-shared-pool.ts')
    expect(syncScript).toContain('--tracked-only')
    expect(SQLITE_INMEMORY_CORPUS_CLUSTER_FILES.length).toBeGreaterThan(0)
  })

  test('T2b: goldenDbSnapshot <=64 chunking, total_changes() short-circuit, and empty-table deletion diff', async () => {
    expect(GOLDEN_NON_EMPTY_PROBE_CHUNK_SIZE).toBe(64)
    const tableNames = Array.from({ length: 130 }, (_, i) => `t_${String(i).padStart(3, '0')}`)
    const sql64 = buildNonEmptyTablesProbeSql(tableNames.slice(0, 64))
    expect(sql64.split(' UNION ALL ')).toHaveLength(64)

    // Exercise dumpGoldenDb with a mock SQLite ProviderHarness to verify exact query counts & cache.
    let totalChanges = 10
    let nonEmptyTables = ['t_000', 't_001']
    let probeCalls = 0
    let selectStarCalls = 0
    const rowsByTable: Record<string, unknown[]> = {
      t_000: [{ id: 1, name: 'alpha' }],
      t_001: [{ id: 2, name: 'beta' }],
    }
    const fakeClient = {
      query(q: string) {
        return {
          get() {
            if (q.includes('total_changes()')) return { n: totalChanges }
            return null
          },
          all() {
            if (q.includes('sqlite_master')) return tableNames.map((name) => ({ name }))
            if (q.includes('WHERE EXISTS')) {
              probeCalls += 1
              return nonEmptyTables
                .filter((name) => q.includes(`'${name}'`))
                .map((name) => ({ name }))
            }
            if (q.startsWith('SELECT * FROM')) {
              selectStarCalls += 1
              const match = /"([^"]+)"/.exec(q)
              return rowsByTable[match![1]!] ?? []
            }
            return []
          },
        }
      },
    }
    const fakeHarness = {
      applicationBinding: {
        provider: 'sqlite',
        db: { $client: fakeClient },
      },
    } as unknown as ProviderHarness
    const serialize = (row: unknown) => JSON.stringify(row)

    const first = await dumpGoldenDb(fakeHarness, serialize)
    // 130 tables -> ceil(130 / 64) = 3 UNION ALL probe chunks; 2 non-empty tables -> 2 SELECT *.
    expect(probeCalls).toBe(3)
    expect(selectStarCalls).toBe(2)
    expect(first['t_000']).toHaveLength(1)
    expect(first['t_001']).toHaveLength(1)

    // Unchanged total_changes() -> immediate cache hit (0 extra probes, 0 extra SELECT *).
    const cached = await dumpGoldenDb(fakeHarness, serialize)
    expect(cached).toBe(first)
    expect(probeCalls).toBe(3)
    expect(selectStarCalls).toBe(2)

    // Emptying t_001 increments total_changes() -> diffGoldenDb accurately reports removed rows.
    totalChanges = 11
    nonEmptyTables = ['t_000']
    rowsByTable['t_001'] = []
    const afterDelete = await dumpGoldenDb(fakeHarness, serialize)
    expect(probeCalls).toBe(6)
    expect(selectStarCalls).toBe(3)
    expect(diffGoldenDb(first, afterDelete)).toEqual({
      t_001: { removed: [JSON.stringify({ id: 2, name: 'beta' })], added: [] },
    })
  })

  test('T2c: frontend dom-isolated floor/ceiling, sourceGuardFiles expansion, weight overhead & test helpers', () => {
    expect(DOM_ISOLATED_ENV_OVERHEAD_MS).toBe(2_500)
    const isolatedWeight = estimateFrontendTestWeight('dom-isolated', 'tests/foo.test.tsx', 1024, {
      'tests/foo.test.tsx': 800,
    })
    const sharedWeight = estimateFrontendTestWeight('dom-shared', 'tests/foo.test.tsx', 1024, {
      'tests/foo.test.tsx': 800,
    })
    expect(isolatedWeight - sharedWeight).toBe(DOM_ISOLATED_ENV_OVERHEAD_MS)

    const domIsolated = parseFrontendVitestArray('domIsolatedFiles')
    const sourceGuards = parseFrontendVitestArray('sourceGuardFiles')
    expect(domIsolated.length).toBeGreaterThanOrEqual(18)
    expect(domIsolated.length).toBeLessThanOrEqual(50)
    expect(domIsolated).toContain('tests/test-harness-isolation.test.ts')
    expect(domIsolated).toContain('tests/unexpected-network-guard.test.ts')
    expect(sourceGuards.length).toBeGreaterThanOrEqual(360)

    expect(readRepoFile('packages/frontend/src/hooks/useWebSocket.ts')).toContain(
      'export function resetWebSocketPoolForTest',
    )
    expect(
      readRepoFile('packages/frontend/src/components/clarify/mindmap/MindmapCanvas.tsx'),
    ).toContain('export const MindmapCanvasOverrideContext')
    expect(existsSync(resolve(REPO_ROOT, 'packages/frontend/tests/helpers/memoryRouter.tsx'))).toBe(
      true,
    )
    expect(existsSync(resolve(REPO_ROOT, 'packages/frontend/tests/helpers/mockWebSocket.ts'))).toBe(
      true,
    )
    expect(
      existsSync(resolve(REPO_ROOT, 'packages/frontend/tests/helpers/mindmapCanvasStub.tsx')),
    ).toBe(true)
  })

  test('T2d: 3 new zero-conflict shared E2E fixtures and direct shared-fixture spec migrations', () => {
    for (const [fixture, specs] of [
      [
        'e2e/shared-workflow-matrix-fixture.ts',
        [
          'e2e/workflow-matrix.spec.ts',
          'e2e/workflow-matrix-part2.spec.ts',
          'e2e/workflow-matrix-advanced.spec.ts',
        ],
      ],
      [
        'e2e/shared-development-fixture.ts',
        [
          'e2e/rfc310-digital-employee-journey.spec.ts',
          'e2e/rfc319-digital-employee-p1.spec.ts',
          'e2e/rfc310-zero-config-onboarding.spec.ts',
          'e2e/rfc319-de-authoring-and-scope.spec.ts',
        ],
      ],
      [
        'e2e/shared-workflow-acl-fixture.ts',
        ['e2e/rfc319-workflow-acl-matrix.spec.ts', 'e2e/rfc319-workflow-list-and-acl.spec.ts'],
      ],
    ] as const) {
      expect(existsSync(resolve(REPO_ROOT, fixture))).toBe(true)
      const importBase = `./${fixture.replace(/^e2e\//, '').replace(/\.ts$/, '')}`
      for (const spec of specs) {
        expect(readRepoFile(spec)).toContain(importBase)
      }
    }
    // Nested frames stays excluded from shared-workflow-matrix-fixture to avoid 409 conflict.
    expect(readRepoFile('e2e/rfc354-nested-frames-ui.spec.ts')).not.toContain(
      'shared-workflow-matrix-fixture',
    )
    expect(readRepoFile('e2e/nav-redesign.spec.ts')).toContain('shared-basic-fixture')
    expect(readRepoFile('e2e/rfc630-observability.spec.ts')).toContain(
      'shared-observability-fixture',
    )
    expect(readRepoFile('e2e/rfc319-worktree-and-commit.spec.ts')).toContain(
      'shared-commit-fixture',
    )
  })
})

describe('RFC-704 Wave 3: Migration PG harness speedups & Core super-file algorithm contracts', () => {
  test('T3a: PG source reader batch sequence query, CTE DDL fingerprint, Q3 target pooling, and pool admissions', () => {
    const pgReaderSrc = readRepoFile(
      'packages/backend/src/platform/persistence/migration/postgresqlSourceReader.ts',
    )
    expect(pgReaderSrc).toContain('if (sequences.length === 0) return []')
    expect(pgReaderSrc).toContain('UNION ALL')

    const fixtureGenSrc = readRepoFile('packages/backend/tests/helpers/rfc395FixtureGeneration.ts')
    expect(fixtureGenSrc).toContain('cloneOrBuildEpoch1ClusterTemplateDatabase')
    expect(fixtureGenSrc).toContain('WITH ')

    const q3HarnessSrc = readRepoFile('packages/backend/tests/helpers/rfc395Q3SwitchHarness.ts')
    expect(q3HarnessSrc).toContain('cloneOrBuildEpoch1ClusterTemplateDatabase')
    expect(q3HarnessSrc).toContain('acquirePgTarget')

    // Newly admitted V2V3 switch & parity files are in MIGRATION_PG_V2_V3_BATCH_POOL_FILES,
    // while crash-matrix remains rejected.
    const v2v3PoolSet = new Set<string>(MIGRATION_PG_V2_V3_BATCH_POOL_FILES)
    for (const admitted of [
      'packages/backend/tests/rfc395-v3-switch-providers.test.ts',
      'packages/backend/tests/rfc395-v3-switch-rollback-providers.test.ts',
      'packages/backend/tests/rfc395-v3-switch-missing-plan-providers.test.ts',
      'packages/backend/tests/rfc395-v3-switch-missing-freeze-providers.test.ts',
      'packages/backend/tests/rfc395-v3-switch-backup.test.ts',
      'packages/backend/tests/rfc626-family-cutover-mode-switch.test.ts',
      'packages/backend/tests/rfc395-v3-template-and-truncate-parity.test.ts',
    ]) {
      expect(v2v3PoolSet.has(admitted)).toBe(true)
    }
    const eachPoolSet = new Set<string>(MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES)
    for (const admittedEach of [
      'packages/backend/tests/rfc395-postgresql-reference-catalog.test.ts',
      'packages/backend/tests/rfc395-v1-postgresql-digest.test.ts',
    ]) {
      expect(eachPoolSet.has(admittedEach)).toBe(true)
    }
    const crashCheck = analyzeMigrationPgV2V3BatchPurity(
      'packages/backend/tests/rfc395-v3-switch-crash-matrix.test.ts',
      readRepoFile('packages/backend/tests/rfc395-v3-switch-crash-matrix.test.ts'),
      resolveImport,
    )
    expect(crashCheck.violations.some((v) => v.includes('excluded-filename'))).toBe(true)
  })

  test('T3b: transactionEffects soundness on ctor param props, aliased type imports, export default ident/as-default, new aliases & statisticsOracle memoization', async () => {
    const txEffectsSrc = readRepoFile('packages/backend/tests/architecture/transactionEffects.ts')
    expect(txEffectsSrc).toContain('propSigNamesReachableFromTypes')
    expect(txEffectsSrc).toContain('defaultExportedNames')
    expect(txEffectsSrc).toContain('contextualFuncImplsByPortDecl')
    expect(txEffectsSrc).toContain('child_process\\.d\\.ts')
    expect(txEffectsSrc).toContain('reachableFollowed')

    // Behavioral regression suite for RFC-704 T3b pre-filtering soundness (zero false negatives).
    const ROOT = '/repo/packages/backend/src'
    const syntheticFiles: Readonly<Record<string, string>> = {
      '/repo/lib.d.ts': `
        interface Array<T> { length: number; [n: number]: T }
        interface ReadonlyArray<T> { length: number; [n: number]: T }
        interface Boolean {}
        interface CallableFunction {}
        interface Function {}
        interface IArguments {}
        interface NewableFunction {}
        interface Number {}
        interface Object {}
        interface RegExp {}
        interface String { length: number }
        interface Promise<T> { then<R>(onfulfilled: (value: T) => R): Promise<R> }
        interface PromiseLike<T> { then<R>(onfulfilled: (value: T) => R): PromiseLike<R> }
        interface WebSocket { send(data: string): void }
        declare var WebSocket: { new (url: string): WebSocket }
        type Record<K extends keyof any, T> = { [P in K]: T }
        type ReturnType<T extends (...args: any) => any> = T extends (...args: any) => infer R ? R : any
      `,
      [`${ROOT}/platform/websocket/broadcaster.ts`]: `
        export class TypedBroadcaster<M> {
          broadcast(channel: string, message: M): void { void channel; void message }
        }
        export const taskBroadcaster = new TypedBroadcaster<{ readonly type: string }>()
      `,
      [`${ROOT}/platform/persistence/databaseTransaction.ts`]: `
        export interface PersistenceTx { readonly id: string }
        export interface DatabaseSession {
          transaction<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T>
        }
        export declare function databaseSessionFor(db: object): DatabaseSession
        export function queueAfterCommit(handle: object, run: () => void): void { void handle; run() }
      `,
      [`${ROOT}/fixture/tx-types.ts`]: `
        import type { DatabaseSession } from '../platform/persistence/databaseTransaction'
        export type TxRunner = DatabaseSession['transaction']
      `,
      // P1-ctor-param-forwarder + P2-P5-ctor-param-props
      [`${ROOT}/fixture/ctor-param-props.ts`]: `
        import type { DatabaseSession, PersistenceTx } from '../platform/persistence/databaseTransaction'
        import type { TypedBroadcaster } from '../platform/websocket/broadcaster'
        export class CtorForwarder {
          constructor(private readonly exec: DatabaseSession['transaction']) {}
          wrap<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T> {
            return this.exec(body)
          }
        }
        export class CtorDirectAndEffect {
          constructor(
            private readonly exec: DatabaseSession['transaction'],
            private readonly notify: TypedBroadcaster<{ readonly type: string }>['broadcast'],
          ) {}
          async run(fwd: CtorForwarder): Promise<void> {
            await this.exec(async () => {
              this.notify('task:direct', { type: 'changed' })
            })
            await fwd.wrap(async () => {
              this.notify('task:fwd', { type: 'changed' })
            })
          }
        }
      `,
      // P2-aliased-type-import
      [`${ROOT}/fixture/aliased-type-import.ts`]: `
        import type { TxRunner as ExecFn } from './tx-types'
        import { taskBroadcaster } from '../platform/websocket/broadcaster'
        export interface AliasedService { readonly runTx: ExecFn }
        export async function viaAliasedType(svc: AliasedService): Promise<void> {
          await svc.runTx(async () => {
            taskBroadcaster.broadcast('task:aliased', { type: 'changed' })
          })
        }
      `,
      // P3-export-default-ident-effect
      [`${ROOT}/fixture/default-effect.ts`]: `
        import { taskBroadcaster } from '../platform/websocket/broadcaster'
        function fireDefaultEffect(id: string): void {
          taskBroadcaster.broadcast('task:' + id, { type: 'changed' })
        }
        export default fireDefaultEffect
      `,
      // P3-export-as-default-effect
      [`${ROOT}/fixture/export-as-default-effect.ts`]: `
        import { taskBroadcaster } from '../platform/websocket/broadcaster'
        const fireAsDefault = (id: string): void => {
          taskBroadcaster.broadcast('task:' + id, { type: 'changed' })
        }
        export { fireAsDefault as default }
      `,
      // P1-export-default-ident-forwarder
      [`${ROOT}/fixture/default-forwarder.ts`]: `
        import { databaseSessionFor, type PersistenceTx } from '../platform/persistence/databaseTransaction'
        function wrapDefaultTx<T>(db: object, body: (tx: PersistenceTx) => Promise<T>): Promise<T> {
          return databaseSessionFor(db).transaction(body)
        }
        export default wrapDefaultTx
      `,
      [`${ROOT}/fixture/default-consumers.ts`]: `
        import announceDefault from './default-effect'
        import announceAsDefault from './export-as-default-effect'
        import runDefaultTx from './default-forwarder'
        import { databaseSessionFor, type PersistenceTx } from '../platform/persistence/databaseTransaction'
        import { taskBroadcaster } from '../platform/websocket/broadcaster'
        interface DefaultNotifier {
          notify1(id: string): void
          notify2(id: string): void
        }
        export const defaultNotifier: DefaultNotifier = {
          notify1: announceDefault,
          notify2: announceAsDefault,
        }
        export function wrapAgain<T>(db: object, body: (tx: PersistenceTx) => Promise<T>): Promise<T> {
          return runDefaultTx(db, body)
        }
        export async function testDefaultEffectPorts(db: object, n: DefaultNotifier): Promise<void> {
          await databaseSessionFor(db).transaction(async () => {
            n.notify1('1')
            n.notify2('2')
          })
        }
        export async function testDefaultForwarder(db: object): Promise<void> {
          await wrapAgain(db, async () => {
            taskBroadcaster.broadcast('task:default-fwd', { type: 'changed' })
          })
        }
        const MyWs = WebSocket
        export function openSocket(): WebSocket {
          return new MyWs('ws://example.invalid')
        }
      `,
      // Cross-package workspace types outside `packages/backend/src`
      '/repo/packages/shared/src/externalTypes.ts': `
        import type { DatabaseSession } from '../../backend/src/platform/persistence/databaseTransaction'
        import type { TypedBroadcaster } from '../../backend/src/platform/websocket/broadcaster'
        export interface SharedBox<T> { readonly invoke: T }
        export type SharedExec = DatabaseSession['transaction']
        export type SharedBroadcast = TypedBroadcaster<{ readonly type: string }>['broadcast']
      `,
      // Generic containers (Box<T>, Holder<F>, inferred new Holder), cross-package aliases,
      // literal Record<'exec', ...>, and mapped-type key remapping (all without wildcard fallback).
      [`${ROOT}/fixture/generics-and-mapped.ts`]: `
        import {
          databaseSessionFor,
          type DatabaseSession,
          type PersistenceTx,
        } from '../platform/persistence/databaseTransaction'
        import { taskBroadcaster, type TypedBroadcaster } from '../platform/websocket/broadcaster'
        import type {
          SharedBox,
          SharedBroadcast,
          SharedExec,
        } from '../../../shared/src/externalTypes'

        export interface LocalBox<T> {
          readonly invoke: T
        }
        export class Holder<F extends (...args: never[]) => unknown> {
          constructor(public readonly call: F) {}
        }
        export interface SharedDeps {
          readonly go: SharedExec
          readonly ping: SharedBroadcast
        }
        type RenamedTx = { [K in 'transaction' as 'execMapped']: DatabaseSession[K] }
        type RenamedWs = {
          [K in 'broadcast' as 'notifyMapped']: TypedBroadcaster<{ readonly type: string }>[K]
        }

        export function wrapBox<T>(
          txBox: LocalBox<DatabaseSession['transaction']>,
          body: (tx: PersistenceTx) => Promise<T>,
        ): Promise<T> {
          return txBox.invoke(body)
        }
        export async function testLocalBox(
          txBox: LocalBox<DatabaseSession['transaction']>,
          wsBox: LocalBox<TypedBroadcaster<{ readonly type: string }>['broadcast']>,
        ): Promise<void> {
          await txBox.invoke(async () => {
            wsBox.invoke('task:local-box', { type: 'changed' })
          })
          await wrapBox(txBox, async () => {
            wsBox.invoke('task:local-box-fwd', { type: 'changed' })
          })
        }
        export async function testSharedBoxAndAliases(
          txBox: SharedBox<DatabaseSession['transaction']>,
          wsBox: SharedBox<TypedBroadcaster<{ readonly type: string }>['broadcast']>,
          deps: SharedDeps,
        ): Promise<void> {
          await txBox.invoke(async () => {
            wsBox.invoke('task:shared-box', { type: 'changed' })
          })
          await deps.go(async () => {
            deps.ping('task:shared-alias', { type: 'changed' })
          })
        }
        export async function testHolder(
          db: object,
          txHolder: Holder<DatabaseSession['transaction']>,
          wsHolder: Holder<TypedBroadcaster<{ readonly type: string }>['broadcast']>,
        ): Promise<void> {
          await txHolder.call(async () => {
            wsHolder.call('task:holder', { type: 'changed' })
          })
          const inferredTx = new Holder(databaseSessionFor(db).transaction)
          const inferredWs = new Holder(taskBroadcaster.broadcast)
          await inferredTx.call(async () => {
            inferredWs.call('task:inferred-holder', { type: 'changed' })
          })
        }
        export async function testLiteralRecordAndMapped(
          recTx: Record<'execRec', DatabaseSession['transaction']>,
          recWs: Record<'notifyRec', TypedBroadcaster<{ readonly type: string }>['broadcast']>,
          mappedTx: RenamedTx,
          mappedWs: RenamedWs,
        ): Promise<void> {
          await recTx.execRec(async () => {
            recWs.notifyRec('task:rec', { type: 'changed' })
          })
          await mappedTx.execMapped(async () => {
            mappedWs.notifyMapped('task:mapped', { type: 'changed' })
          })
        }
      `,
      // Default-exported generic interface & class in `packages/shared`
      '/repo/packages/shared/src/defaultBox.ts': `
        export default interface DefaultBox<T> { readonly invokeDef: T }
      `,
      '/repo/packages/shared/src/defaultHolder.ts': `
        export default class DefaultHolder<F extends (...args: never[]) => unknown> {
          constructor(public readonly invokeDefHolder: F) {}
        }
      `,
      // Chained indexed-access aliases, explicit & inferred ReturnType<typeof fn>,
      // and default-exported generic containers.
      [`${ROOT}/fixture/chained-and-returntype.ts`]: `
        import {
          databaseSessionFor,
          type DatabaseSession,
        } from '../platform/persistence/databaseTransaction'
        import { taskBroadcaster, type TypedBroadcaster } from '../platform/websocket/broadcaster'
        import type RenamedBox from '../../../shared/src/defaultBox'
        import RenamedHolder from '../../../shared/src/defaultHolder'

        interface TxHolder {
          readonly runTx: DatabaseSession['transaction']
        }
        interface WsHolder {
          readonly sendWs: TypedBroadcaster<{ readonly type: string }>['broadcast']
        }
        type ChainedTx = TxHolder['runTx']
        interface ChainedDeps {
          readonly exec2: TxHolder['runTx']
          readonly exec3: ChainedTx
          readonly notify2: WsHolder['sendWs']
        }

        declare function getExplicitTx(): DatabaseSession['transaction']
        declare function getExplicitWs(): TypedBroadcaster<{ readonly type: string }>['broadcast']
        function getInferredTx(db: object) {
          return databaseSessionFor(db).transaction
        }
        function getInferredWs() {
          return taskBroadcaster.broadcast
        }
        interface ReturnTypeDeps {
          readonly execExplicit: ReturnType<typeof getExplicitTx>
          readonly notifyExplicit: ReturnType<typeof getExplicitWs>
          readonly execInferred: ReturnType<typeof getInferredTx>
          readonly notifyInferred: ReturnType<typeof getInferredWs>
        }

        export async function testChainedAndReturnType(
          db: object,
          chained: ChainedDeps,
          ret: ReturnTypeDeps,
          defBoxTx: RenamedBox<DatabaseSession['transaction']>,
          defBoxWs: RenamedBox<TypedBroadcaster<{ readonly type: string }>['broadcast']>,
        ): Promise<void> {
          await chained.exec2(async () => {
            chained.notify2('task:chain2', { type: 'changed' })
          })
          await chained.exec3(async () => {
            chained.notify2('task:chain3', { type: 'changed' })
          })
          await ret.execExplicit(async () => {
            ret.notifyExplicit('task:ret-explicit', { type: 'changed' })
          })
          await ret.execInferred(async () => {
            ret.notifyInferred('task:ret-inferred', { type: 'changed' })
          })
          await defBoxTx.invokeDef(async () => {
            defBoxWs.invokeDef('task:def-box', { type: 'changed' })
          })
          const defHolderTx = new RenamedHolder(databaseSessionFor(db).transaction)
          const defHolderWs = new RenamedHolder(taskBroadcaster.broadcast)
          await defHolderTx.invokeDefHolder(async () => {
            defHolderWs.invokeDefHolder('task:def-holder', { type: 'changed' })
          })
        }
      `,
    }
    const buildSyntheticScan = (files: Readonly<Record<string, string>>) => {
      const compilerOptions: ts.CompilerOptions = {
        noLib: true,
        strict: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      }
      const host = ts.createCompilerHost(compilerOptions)
      host.fileExists = (file) => file in files
      host.readFile = (file) => files[file]
      host.directoryExists = () => true
      host.getCurrentDirectory = () => '/repo'
      host.getSourceFile = (file, languageVersion) =>
        files[file] === undefined
          ? undefined
          : ts.createSourceFile(file, files[file], languageVersion, true)
      host.writeFile = () => undefined
      const syntheticProgram = ts.createProgram(Object.keys(files), compilerOptions, host)
      return scanTransactionEffects(syntheticProgram, syntheticProgram.getTypeChecker(), {
        sourceRoot: ROOT,
      })
    }

    const scan = buildSyntheticScan(syntheticFiles)

    // Every single tricky non-wildcard pattern must be discovered with zero false negatives:
    expect(
      scan.forwarders.some((f) => f.includes('fixture/ctor-param-props.ts') && f.includes('wrap')),
    ).toBe(true)
    expect(
      scan.forwarders.some(
        (f) => f.includes('fixture/default-forwarder.ts') && f.includes('wrapDefaultTx'),
      ),
    ).toBe(true)
    expect(
      scan.forwarders.some(
        (f) => f.includes('fixture/default-consumers.ts') && f.includes('wrapAgain'),
      ),
    ).toBe(true)
    expect(
      scan.forwarders.some(
        (f) => f.includes('fixture/generics-and-mapped.ts') && f.includes('wrapBox'),
      ),
    ).toBe(true)
    expect(scan.findings.map((f) => f.site).sort()).toEqual([
      'fixture/aliased-type-import.ts#viaAliasedType',
      'fixture/chained-and-returntype.ts#testChainedAndReturnType',
      'fixture/chained-and-returntype.ts#testChainedAndReturnType#2',
      'fixture/chained-and-returntype.ts#testChainedAndReturnType#3',
      'fixture/chained-and-returntype.ts#testChainedAndReturnType#4',
      'fixture/chained-and-returntype.ts#testChainedAndReturnType#5',
      'fixture/chained-and-returntype.ts#testChainedAndReturnType#6',
      'fixture/ctor-param-props.ts#CtorDirectAndEffect',
      'fixture/ctor-param-props.ts#CtorDirectAndEffect#2',
      'fixture/default-consumers.ts#testDefaultEffectPorts',
      'fixture/default-consumers.ts#testDefaultEffectPorts#2',
      'fixture/default-consumers.ts#testDefaultForwarder',
      'fixture/generics-and-mapped.ts#testHolder',
      'fixture/generics-and-mapped.ts#testHolder#2',
      'fixture/generics-and-mapped.ts#testLiteralRecordAndMapped',
      'fixture/generics-and-mapped.ts#testLiteralRecordAndMapped#2',
      'fixture/generics-and-mapped.ts#testLocalBox',
      'fixture/generics-and-mapped.ts#testLocalBox#2',
      'fixture/generics-and-mapped.ts#testSharedBoxAndAliases',
      'fixture/generics-and-mapped.ts#testSharedBoxAndAliases#2',
    ])
    // Phase 5 must count all 20 broadcast call sites (14 prior + 6 chained/ReturnType/default-generic) AND aliased `new MyWs(...)`.
    expect(scan.resolvedTargets['TypedBroadcaster.broadcast']).toBe(20)
    expect(scan.resolvedTargets['new WebSocket']).toBe(1)

    // Separate fail-open wildcard program proving dynamic `Record<string, ...>` and index signatures
    // never suffer false negatives in Phase 1, Phase 2, or Phase 5.
    const wildcardScan = buildSyntheticScan({
      '/repo/lib.d.ts': syntheticFiles['/repo/lib.d.ts']!,
      [`${ROOT}/platform/websocket/broadcaster.ts`]:
        syntheticFiles[`${ROOT}/platform/websocket/broadcaster.ts`]!,
      [`${ROOT}/platform/persistence/databaseTransaction.ts`]:
        syntheticFiles[`${ROOT}/platform/persistence/databaseTransaction.ts`]!,
      [`${ROOT}/fixture/dynamic-record.ts`]: `
        import type { DatabaseSession, PersistenceTx } from '../platform/persistence/databaseTransaction'
        import type { TypedBroadcaster } from '../platform/websocket/broadcaster'
        export interface TxIndexMap {
          readonly [key: string]: DatabaseSession['transaction']
        }
        export function wrapDynamic<T>(
          txs: Record<string, DatabaseSession['transaction']>,
          body: (tx: PersistenceTx) => Promise<T>,
        ): Promise<T> {
          return txs.dynamicForward!(body)
        }
        export async function testDynamicRecords(
          txs: Record<string, DatabaseSession['transaction']>,
          ws: Record<string, TypedBroadcaster<{ readonly type: string }>['broadcast']>,
          indexed: TxIndexMap,
        ): Promise<void> {
          await txs.arbitraryKey!(async () => {
            ws.anyBroadcast!('task:dyn', { type: 'changed' })
          })
          await indexed['indexedKey']!(async () => {
            ws.secondBroadcast!('task:idx', { type: 'changed' })
          })
          await wrapDynamic(txs, async () => {
            ws.thirdBroadcast!('task:dyn-fwd', { type: 'changed' })
          })
        }
      `,
    })
    expect(
      wildcardScan.forwarders.some(
        (f) => f.includes('fixture/dynamic-record.ts') && f.includes('wrapDynamic'),
      ),
    ).toBe(true)
    expect(wildcardScan.findings.map((f) => f.site).sort()).toEqual([
      'fixture/dynamic-record.ts#testDynamicRecords',
      'fixture/dynamic-record.ts#testDynamicRecords#2',
      'fixture/dynamic-record.ts#testDynamicRecords#3',
    ])
    expect(wildcardScan.resolvedTargets['TypedBroadcaster.broadcast']).toBe(3)

    // Verify memoizeReadOnlyCallStore caches repeated reads and clears cache on writes,
    // and oracleEngines only enables it when immutableWorld: true.
    let usageSinceCalls = 0
    let aggregateCalls = 0
    const stubCalls = {
      usageSince: async () => {
        usageSinceCalls += 1
        return 1_700_000_000_000
      },
      windowTaskIds: async () => [],
      aggregate: async () => {
        aggregateCalls += 1
        return []
      },
      aggregateModels: async () => [],
      runtimeModels: async () => [],
      callSlices: async () => [],
      modelSlices: async () => [],
      callIndex: async () => [],
      callsOf: async () => ({ calls: [], models: [], total: 0, truncated: false }),
      systemCalls: async () => [],
      pricingContext: async () => null,
      insert: async () => {},
      writeUsage: async () => {},
      end: async () => {},
      interruptRunning: async () => ({ calls: 0, taskIds: [], platform: false }),
    } as unknown as CallStore

    const memoizedStore = memoizeReadOnlyCallStore(stubCalls)
    expect(await memoizedStore.usageSince()).toBe(1_700_000_000_000)
    expect(await memoizedStore.usageSince()).toBe(1_700_000_000_000)
    expect(usageSinceCalls).toBe(1)
    await memoizedStore.end('call-1', { status: 'done', endedAt: 1 }, 1)
    expect(await memoizedStore.usageSince()).toBe(1_700_000_000_000)
    expect(usageSinceCalls).toBe(2)

    const stubSources = {
      calls: stubCalls,
      tasks: {
        list: async () => [],
        byIds: async () => [],
        descendants: async () => [],
        executions: async () => [],
        nodeRuns: async () => [],
        wrappers: async () => [],
      },
      workgroups: { list: async () => [], byIds: async () => [] },
      gates: { rounds: async () => [], measures: async () => [] },
      employees: { list: async () => [], byIds: async () => [] },
      events: { bySubjects: async () => [] },
      alerts: { byTasks: async () => [], inWindow: async () => [] },
      operations: { inWindow: async () => [], bySubjects: async () => [] },
      identities: { list: async () => [] },
      workflowNames: { names: async () => new Map() },
    } as unknown as ProcessSources
    const stubStore = {
      versions: async () => new Map(),
      coverage: async () => ({
        coveredFrom: 0,
        complete: true,
        backfill: { done: 1, total: 1 },
        lagMs: null,
        failedUnits: 0,
        unfinishedProjected: true,
      }),
    } as unknown as ProjectionStore
    const stubDb = {} as PersistenceDb

    const immutableEngines = oracleEngines({
      db: stubDb,
      sources: stubSources,
      store: stubStore,
      clock: () => 1_700_000_010_000,
      immutableWorld: true,
    })
    const mutableEngines = oracleEngines({
      db: stubDb,
      sources: stubSources,
      store: stubStore,
      clock: () => 1_700_000_010_000,
      immutableWorld: false,
    })
    const adminActor = {
      user: {
        id: 'root',
        username: 'root',
        displayName: 'Root',
        role: 'admin' as const,
        status: 'active' as const,
      },
      source: 'local-bypass' as const,
      permissions: new Set<string>(['tasks:read:all']),
    } as unknown as Parameters<typeof immutableEngines.oracle.actual>[0]
    const actualQuery: Parameters<typeof immutableEngines.oracle.actual>[1] = {
      from: 1_699_999_000_000,
      to: 1_700_000_010_000,
      tzOffset: 0,
    }
    await immutableEngines.oracle.actual(adminActor, actualQuery)
    const afterFirstImmutable = aggregateCalls
    expect(afterFirstImmutable).toBeGreaterThan(0)
    await immutableEngines.oracle.actual(adminActor, actualQuery)
    expect(aggregateCalls).toBe(afterFirstImmutable)

    await mutableEngines.oracle.actual(adminActor, actualQuery)
    const afterFirstMutable = aggregateCalls
    expect(afterFirstMutable).toBeGreaterThan(afterFirstImmutable)
    await mutableEngines.oracle.actual(adminActor, actualQuery)
    expect(aggregateCalls).toBeGreaterThan(afterFirstMutable)
  })

  test('T4: rfc704 contract suite is registered in meta-guard and frontend/e2e/timings fast-paths', () => {
    const selfPath = 'packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts'
    expect(BACKEND_TEST_META_GUARD_FILES).toContain(selfPath)
    expect(BACKEND_FRONTEND_CONTRACT_TESTS).toContain(selfPath)
    expect(BACKEND_E2E_CONTRACT_TESTS).toContain(selfPath)
    expect(BACKEND_TIMINGS_CONTRACT_TESTS).toContain(selfPath)
  })
})
