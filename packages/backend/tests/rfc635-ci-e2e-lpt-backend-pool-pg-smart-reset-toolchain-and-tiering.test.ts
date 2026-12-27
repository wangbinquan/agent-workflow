// RFC-635: Comprehensive regression coverage for Track A (4-tier E2E LPT, Playwright config
// stripping, E2E timing reporter runtime->canonical ID mapping, E2E lease/backoff/SQLite flags),
// Track B (4-pool backend isolation, openDb SQLite baseline template reuse, PG smart dirty-table
// reset parity, streaming 2-space unindent SHA-256 verification, releaseUpgrade SQLite sentinel
// cache rewrite, CI-only job identity cache, slot-aware --workers/--pg-workers dispatcher),
// Track C (WeightedShardSequencer LPT + deterministic shuffle), and Track D/E (build-binary
// mock caching, targeted test classification, timings split/union, ci-linux-only E2E timings,
// 3-generation workflow-source, and oxlint-tsgolint promise lint negative control).
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { FullConfig, Suite, TestCase, TestResult } from '@playwright/test/reporter'
import { openDb } from './helpers/sqliteDatabase'
import { resolveSqliteSynchronousPragma } from '@/platform/persistence/sqlite/databaseClient'
import {
  E2E_MIN_LEASE_MS,
  E2E_MIN_RETRY_BACKOFF_CAP_MS,
  effectiveE2eLeaseMs,
  effectiveE2eRetryBackoffMs,
} from '@/platform/background/daemonCadence'
import {
  parseAndVerifyReferenceCatalogs,
  serializeReferenceCatalogs,
  tryStreamingUnindentPayloadDigest,
  type ReferenceCatalogs,
} from '@/platform/persistence/migration/freeze/sourceManifest'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import {
  canReuseCachedMocks,
  computeMockBinaryInputDigest,
  parseBuildBinaryArgs,
} from '../../../scripts/build-binary'
import {
  PURE_SQLITE_MIGRATION_TEST_FILES,
  PURE_SQLITE_UNIT_BATCH_FILES,
  SHARED_BATCH_POOL_FILES,
  SQLITE_APP_BATCH_POOL_FILES,
  SQLITE_INMEMORY_BATCH_POOL_FILES,
  SQLITE_MIGRATION_BATCH_POOL_FILES,
} from '../../../scripts/ci/backend-shared-pool'
import {
  MAX_TARGETED_TEST_FILES,
  classifyChangedPaths,
  isBackendTimingsOnlyPath,
  isDepcheckTriggerPath,
  isDocsOnlyPath,
  isE2eTimingsOnlyPath,
  parseNullSeparatedNameStatus,
  resolveCiClassification,
  type CompletedWorkflowRun,
  type GitCommandResult,
} from '../../../scripts/ci/classify-ci-changes'
import {
  E2E_DURATION_TIER_THRESHOLDS_MS,
  E2E_TIER_PROJECT_PREFIX,
  parseE2EDiscovery,
  parseE2EDurationTiers,
  parseE2EShardPlan,
  partitionShardFilesIntoDurationTiers,
  planE2EShards,
  type DiscoveredE2ETest,
  type E2ETimings,
} from '../../../scripts/ci/e2e-shards'
import E2ETimingsReporter, {
  resolveCanonicalRuntimeIds,
} from '../../../scripts/ci/e2e-timings-reporter'
import {
  assertLinuxOnlyCiE2ETopology,
  mergeE2ETimings,
  parseRefreshE2ETimingsArgs,
} from '../../../scripts/ci/refresh-e2e-timings'
import { runBackendFileList } from '../../../scripts/ci/run-backend-file-list'
import { resolveBackendContractScopeFiles } from '../../../scripts/ci/run-backend-frontend-contract-tests'
import { buildShardExecutionUnits, runBackendShard } from '../../../scripts/ci/run-backend-shard'
import {
  CI_WORK_JOB_IDS,
  LEGACY_CI_WORK_JOB_IDS,
  RFC627_CI_WORK_JOB_IDS,
  RFC635_CI_WORK_JOB_IDS,
  RFC690_CI_WORK_JOB_IDS,
  resolveCiWorkSource,
  resolveNightlyBackendSource,
} from '../../../scripts/ci/workflow-source'
import {
  assignWeightedShards,
  deterministicShuffle,
  estimateFrontendTestWeight,
  sortWeightedSpecs,
} from '../../frontend/tests/weightedShardLogic'
import {
  computeTransitiveFkDependents,
  describeEachProvider,
  expandTruncatedTableClosure,
  postgresqlTemplateCacheIdentity,
  resolvePostgresqlTemplateSlot,
} from './helpers/eachProvider'
import { workflowFixture } from './helpers/model/workflow'
import {
  RELEASE_SQLITE_TEMPLATE_SENTINEL,
  rewriteSqliteReleaseBaselineSentinel,
} from './helpers/releaseUpgrade/build'
import {
  readOrComputeJobIdentityDigest,
  resolveJobImmutableCacheFile,
  TEST_FIXTURE_CACHE_ENV,
  TEST_JOB_IMMUTABLE_ROOT_ENV,
} from './helpers/testFixtureCache'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const SHA_BASE = 'a'.repeat(40)
const SHA_HEAD = 'b'.repeat(40)

describe('RFC-635 Track A — 4-tier E2E LPT, Playwright config stripping, reporter ID mapping & E2E flags', () => {
  test('A2: partitionShardFilesIntoDurationTiers buckets by descending thresholds and parseE2EDurationTiers fails closed', () => {
    expect(E2E_DURATION_TIER_THRESHOLDS_MS).toEqual([55_000, 30_000, 15_000, 0])
    const timings: E2ETimings = {
      version: 1,
      defaultMs: 60_000,
      platforms: {
        linux: {
          'e2e/heavy.spec.ts': 72_000,
          'e2e/medium.spec.ts': 40_000,
          'e2e/light.spec.ts': 20_000,
          'e2e/quick.spec.ts': 6_000,
        },
        macos: {},
        windows: {},
      },
    }
    const tiers = partitionShardFilesIntoDurationTiers(
      [
        'e2e/quick.spec.ts',
        'e2e/unknown-heavy.spec.ts',
        'e2e/light.spec.ts',
        'e2e/medium.spec.ts',
        'e2e/heavy.spec.ts',
      ],
      timings,
      'linux',
    )
    expect(tiers).toEqual([
      {
        tier: 0,
        project: `${E2E_TIER_PROJECT_PREFIX}0`,
        files: ['e2e/heavy.spec.ts', 'e2e/unknown-heavy.spec.ts'],
      },
      { tier: 1, project: `${E2E_TIER_PROJECT_PREFIX}1`, files: ['e2e/medium.spec.ts'] },
      { tier: 2, project: `${E2E_TIER_PROJECT_PREFIX}2`, files: ['e2e/light.spec.ts'] },
      { tier: 3, project: `${E2E_TIER_PROJECT_PREFIX}3`, files: ['e2e/quick.spec.ts'] },
    ])
    expect(parseE2EDurationTiers(JSON.parse(JSON.stringify(tiers)))).toEqual(tiers)

    // Fail closed on empty list, duplicate file across tiers, invalid tier index, or mismatched project name.
    expect(() => parseE2EDurationTiers([])).toThrow()
    expect(() =>
      parseE2EDurationTiers([
        { tier: 0, project: 'chromium-tier-0', files: ['e2e/a.spec.ts'] },
        { tier: 1, project: 'chromium-tier-1', files: ['e2e/a.spec.ts'] },
      ]),
    ).toThrow(/Duplicate E2E spec/)
    expect(() =>
      parseE2EDurationTiers([{ tier: 4, project: 'chromium-tier-4', files: ['e2e/a.spec.ts'] }]),
    ).toThrow(/Invalid E2E duration tier/)
    expect(() =>
      parseE2EDurationTiers([{ tier: 0, project: 'chromium', files: ['e2e/a.spec.ts'] }]),
    ).toThrow(/Invalid or duplicate/)
  })

  test('A2: buildCiPlaywrightConfig strips base chromium project, preserves 1280x800 viewport, and rejects tier mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-pw-ci-'))
    const prevPlan = process.env.AW_E2E_SHARD_PLAN
    const prevTiers = process.env.AW_E2E_SHARD_TIERS_JSON
    const prevWorkers = process.env.AW_E2E_WORKERS
    try {
      const discovered: DiscoveredE2ETest[] = [
        { id: 't1', file: 'e2e/heavy.spec.ts', expectedStatus: 'passed', titlePath: ['heavy'] },
        { id: 't2', file: 'e2e/quick.spec.ts', expectedStatus: 'passed', titlePath: ['quick'] },
      ]
      const timings: E2ETimings = {
        version: 1,
        defaultMs: 60_000,
        platforms: {
          linux: { 'e2e/heavy.spec.ts': 70_000, 'e2e/quick.spec.ts': 5_000 },
          macos: {},
          windows: {},
        },
      }
      const plan = planE2EShards(discovered, timings, 'linux', 1, 1)
      const tiers = partitionShardFilesIntoDurationTiers(plan.assignments[0]!, timings, 'linux')
      const planPath = join(dir, 'plan.json')
      const tiersPath = join(dir, 'tiers.json')
      writeFileSync(planPath, JSON.stringify(plan))
      writeFileSync(tiersPath, JSON.stringify(tiers))

      process.env.AW_E2E_SHARD_PLAN = planPath
      process.env.AW_E2E_SHARD_TIERS_JSON = tiersPath
      delete process.env.AW_E2E_WORKERS

      const { buildCiPlaywrightConfig } = await import('../../../playwright.ci.config')
      const baseConfig = {
        reporter: [['list']] as [['list']],
        projects: [{ name: 'chromium', use: { viewport: { width: 1280, height: 800 } } }],
      }
      const built = buildCiPlaywrightConfig({
        baseConfig,
        plan,
        planPath,
        repoRoot: REPO_ROOT,
        workersOverride: 4,
        tiers,
      })

      expect(built.workers).toBe(4)
      expect(built.projects?.map((p) => p.name)).toEqual(['chromium-tier-0', 'chromium-tier-3'])
      expect(built.projects?.some((p) => p.name === 'chromium')).toBe(false)
      for (const proj of built.projects ?? []) {
        expect(proj.use?.viewport).toEqual({ width: 1280, height: 800 })
      }
      expect(() =>
        buildCiPlaywrightConfig({
          baseConfig,
          plan,
          planPath,
          repoRoot: REPO_ROOT,
          tiers: [{ tier: 0, project: 'chromium-tier-0', files: ['e2e/heavy.spec.ts'] }],
        }),
      ).toThrow(/do not match the planned shard assignment/)
    } finally {
      if (prevPlan === undefined) delete process.env.AW_E2E_SHARD_PLAN
      else process.env.AW_E2E_SHARD_PLAN = prevPlan
      if (prevTiers === undefined) delete process.env.AW_E2E_SHARD_TIERS_JSON
      else process.env.AW_E2E_SHARD_TIERS_JSON = prevTiers
      if (prevWorkers === undefined) delete process.env.AW_E2E_WORKERS
      else process.env.AW_E2E_WORKERS = prevWorkers
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('A2: parseE2EDiscovery skips anonymous describe empty titles, parseE2EShardPlan preserves titlePath, and E2ETimingsReporter maps runtime IDs across lifecycle hooks', async () => {
    const discoveryReport = {
      config: { rootDir: '/repo/e2e', shard: null },
      errors: [],
      suites: [
        {
          title: 'alpha.spec.ts',
          file: 'alpha.spec.ts',
          specs: [],
          suites: [
            {
              title: '',
              file: 'alpha.spec.ts',
              specs: [],
              suites: [
                {
                  title: 'nested group',
                  file: 'alpha.spec.ts',
                  specs: [
                    {
                      id: 'plan-id-1',
                      title: 'renders dashboard',
                      file: 'alpha.spec.ts',
                      tests: [{ projectName: 'chromium', expectedStatus: 'passed', results: [] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }
    const parsed = parseE2EDiscovery(discoveryReport, '/repo')
    expect(parsed).toEqual([
      {
        id: 'plan-id-1',
        file: 'e2e/alpha.spec.ts',
        expectedStatus: 'passed',
        titlePath: ['nested group', 'renders dashboard'],
      },
    ])

    const timings: E2ETimings = {
      version: 1,
      defaultMs: 60_000,
      platforms: { linux: { 'e2e/alpha.spec.ts': 70_000 }, macos: {}, windows: {} },
    }
    const plan = planE2EShards(parsed, timings, 'linux', 1, 1)
    expect(parseE2EShardPlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan)

    // Simulate runtime test under project `chromium-tier-0` (different Playwright test.id from `chromium`).
    const fakeRuntimeTest = {
      id: 'runtime-tier0-hash-999',
      location: { file: '/repo/e2e/alpha.spec.ts', line: 10, column: 3 },
      titlePath: () => [
        '',
        'chromium-tier-0',
        'alpha.spec.ts',
        'nested group',
        'renders dashboard',
      ],
    } as unknown as TestCase

    const resolved = resolveCanonicalRuntimeIds({
      plan,
      runtimeTests: [fakeRuntimeTest],
      repoRoot: '/repo',
    })
    expect(resolved.canonicalIds).toEqual(['plan-id-1'])
    expect(resolved.runtimeToCanonical.get('runtime-tier0-hash-999')).toBe('plan-id-1')

    // Duplicate runtime ID fails closed.
    expect(() =>
      resolveCanonicalRuntimeIds({
        plan,
        runtimeTests: [fakeRuntimeTest, fakeRuntimeTest],
        repoRoot: '/repo',
      }),
    ).toThrow(/Duplicate runtime Playwright test id/)

    // Unmatched runtime test falls through with foreign runtime ID and fails E2ETimingsReporter.onEnd().
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-reporter-'))
    const prevOut = process.env.AW_E2E_TIMINGS_OUTPUT
    try {
      const planPath = join(dir, 'plan.json')
      const outPath = join(dir, 'timings.json')
      writeFileSync(planPath, JSON.stringify(plan))
      process.env.AW_E2E_TIMINGS_OUTPUT = outPath

      const reporter = new E2ETimingsReporter({ planPath, repoRoot: '/repo' })
      const config = { shard: null, workers: 4, fullyParallel: false } as FullConfig
      reporter.onBegin(config, { allTests: () => [fakeRuntimeTest] } as unknown as Suite)
      reporter.onTestBegin(fakeRuntimeTest)
      reporter.onTestEnd(fakeRuntimeTest, { status: 'passed', retry: 0 } as unknown as TestResult)
      const endRes = await reporter.onEnd({ status: 'passed', startTime: new Date(), duration: 50 })
      expect(endRes).toBeUndefined()
      const written = JSON.parse(readFileSync(outPath, 'utf8')) as {
        complete: boolean
        files: Record<string, { complete: boolean; clean: boolean }>
      }
      expect(written.complete).toBe(true)
      expect(written.files['e2e/alpha.spec.ts']).toMatchObject({ complete: true, clean: true })

      // Duplicate lookup key in plan fails closed in onBegin -> onEnd returns failed.
      const dupPlan = planE2EShards(
        [
          {
            id: 'dup-1',
            file: 'e2e/alpha.spec.ts',
            expectedStatus: 'passed',
            titlePath: ['same'],
          },
          {
            id: 'dup-2',
            file: 'e2e/alpha.spec.ts',
            expectedStatus: 'passed',
            titlePath: ['same'],
          },
        ],
        timings,
        'linux',
        1,
        1,
      )
      const dupPath = join(dir, 'dup-plan.json')
      writeFileSync(dupPath, JSON.stringify(dupPlan))
      const dupReporter = new E2ETimingsReporter({ planPath: dupPath, repoRoot: '/repo' })
      dupReporter.onBegin(config, { allTests: () => [fakeRuntimeTest] } as unknown as Suite)
      expect(
        await dupReporter.onEnd({ status: 'passed', startTime: new Date(), duration: 1 }),
      ).toEqual({ status: 'failed' })
    } finally {
      if (prevOut === undefined) delete process.env.AW_E2E_TIMINGS_OUTPUT
      else process.env.AW_E2E_TIMINGS_OUTPUT = prevOut
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('A3/A4: E2E lease, retry backoff, and SQLite sync=OFF overrides never activate outside E2E builds, respect FULL precedence, and are registered in docs/env-flags.md', () => {
    expect(effectiveE2eLeaseMs(60_000, { AW_E2E_LEASE_MS: '3000' }, false)).toBe(60_000)
    expect(effectiveE2eLeaseMs(60_000, { AW_E2E_LEASE_MS: '3000' }, true)).toBe(3_000)
    expect(effectiveE2eLeaseMs(60_000, { AW_E2E_LEASE_MS: '50' }, true)).toBe(E2E_MIN_LEASE_MS)
    expect(effectiveE2eLeaseMs(60_000, { AW_E2E_LEASE_MS: '999999' }, true)).toBe(60_000)
    for (const bad of [undefined, '', '0', '-10', '3.5', 'abc']) {
      expect(effectiveE2eLeaseMs(60_000, { AW_E2E_LEASE_MS: bad }, true)).toBe(60_000)
    }

    expect(effectiveE2eRetryBackoffMs(5_000, { AW_E2E_RETRY_BACKOFF_CAP_MS: '250' }, false)).toBe(
      5_000,
    )
    expect(effectiveE2eRetryBackoffMs(5_000, { AW_E2E_RETRY_BACKOFF_CAP_MS: '250' }, true)).toBe(
      250,
    )
    expect(effectiveE2eRetryBackoffMs(5_000, { AW_E2E_RETRY_BACKOFF_CAP_MS: '10' }, true)).toBe(
      E2E_MIN_RETRY_BACKOFF_CAP_MS,
    )
    expect(effectiveE2eRetryBackoffMs(5_000, { AW_E2E_RETRY_BACKOFF_CAP_MS: '20000' }, true)).toBe(
      5_000,
    )

    // SQLite synchronous PRAGMA: FULL always wins; OFF requires BOTH isE2eBuild=true AND AW_E2E_SQLITE_SYNC_OFF='1'.
    expect(resolveSqliteSynchronousPragma('FULL', { AW_E2E_SQLITE_SYNC_OFF: '1' }, true)).toBe(
      'FULL',
    )
    expect(resolveSqliteSynchronousPragma(undefined, { AW_E2E_SQLITE_SYNC_OFF: '1' }, false)).toBe(
      'NORMAL',
    )
    expect(resolveSqliteSynchronousPragma('NORMAL', { AW_E2E_SQLITE_SYNC_OFF: '0' }, true)).toBe(
      'NORMAL',
    )
    expect(resolveSqliteSynchronousPragma(undefined, { AW_E2E_SQLITE_SYNC_OFF: '1' }, true)).toBe(
      'OFF',
    )

    // docs/env-flags.md registers all new E2E env flags and single-job fixture cache semantics.
    const envFlagsDoc = readFileSync(resolve(REPO_ROOT, 'docs/env-flags.md'), 'utf8')
    expect(envFlagsDoc).toContain('AW_E2E_LEASE_MS')
    expect(envFlagsDoc).toContain('AW_E2E_RETRY_BACKOFF_CAP_MS')
    expect(envFlagsDoc).toContain('AW_E2E_SQLITE_SYNC_OFF')
    expect(envFlagsDoc).toContain('AW_TEST_FIXTURE_CACHE_DIR')
  })
})

describe('RFC-635 Track B — 4-pool isolation, openDb baseline reuse, slot-aware --pg-workers scheduler, streaming digest & SQLite sentinel cache', () => {
  test('B1: 4 backend batch pools are pairwise disjoint and openDb reuses SQLite baseline template while honoring generationId & skipMigrations', () => {
    const sets = [
      new Set<string>(SHARED_BATCH_POOL_FILES),
      new Set<string>(SQLITE_MIGRATION_BATCH_POOL_FILES),
      new Set<string>(SQLITE_INMEMORY_BATCH_POOL_FILES),
      new Set<string>(SQLITE_APP_BATCH_POOL_FILES),
    ]
    for (let i = 0; i < sets.length; i++) {
      for (let j = i + 1; j < sets.length; j++) {
        const overlap = [...sets[i]!].filter((f) => sets[j]!.has(f))
        expect(overlap, `pool ${i} vs ${j}`).toEqual([])
      }
    }
    expect(PURE_SQLITE_UNIT_BATCH_FILES.length).toBeGreaterThanOrEqual(400)

    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-opendb-'))
    const prevCache = process.env[TEST_FIXTURE_CACHE_ENV]
    try {
      const cacheDir = join(dir, 'fixture-cache')
      mkdirSync(cacheDir, { recursive: true })
      process.env[TEST_FIXTURE_CACHE_ENV] = cacheDir

      const dbPath1 = join(dir, 'inst1.sqlite')
      const db1 = openDb({ path: dbPath1, generationId: 'dbg_rfc635_gen_one' })
      try {
        const mode = db1.$client.query<{ journal_mode: string }, []>('PRAGMA journal_mode;').get()
        const fk = db1.$client.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys;').get()
        const gens = db1.$client
          .query<
            { generation_id: string; activated_at: number },
            []
          >('SELECT generation_id, activated_at FROM aw_meta_generations')
          .all()
        expect(mode?.journal_mode.toLowerCase()).toBe('wal')
        expect(fk?.foreign_keys).toBe(1)
        expect(gens).toHaveLength(1)
        expect(gens[0]!.generation_id).toBe('dbg_rfc635_gen_one')
        expect(gens[0]!.activated_at).toBeGreaterThan(0)
      } finally {
        db1.$client.close()
      }

      // Second openDb reuses the cached template and stamps its own distinct generationId.
      const dbPath2 = join(dir, 'inst2.sqlite')
      const db2 = openDb({ path: dbPath2, generationId: 'dbg_rfc635_gen_two' })
      try {
        const gens = db2.$client
          .query<{ generation_id: string }, []>('SELECT generation_id FROM aw_meta_generations')
          .all()
        expect(gens.map((r) => r.generation_id)).toEqual(['dbg_rfc635_gen_two'])
      } finally {
        db2.$client.close()
      }

      // skipMigrations=true does NOT copy the migrated baseline template onto an empty DB path:
      // openDb fails closed at guardSqliteGenerationWrites because aw_meta_generations was not seeded,
      // and the resulting file contains zero business tables.
      const skipPath = join(dir, 'skip.sqlite')
      expect(() => openDb({ path: skipPath, skipMigrations: true })).toThrow(
        /no such table: aw_meta_generations/,
      )
      const inspectSkip = new Database(skipPath)
      try {
        const tables = inspectSkip
          .query<
            { name: string },
            []
          >("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all()
        expect(tables).toEqual([])
      } finally {
        inspectSkip.close()
      }
    } finally {
      if (prevCache === undefined) delete process.env[TEST_FIXTURE_CACHE_ENV]
      else process.env[TEST_FIXTURE_CACHE_ENV] = prevCache
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('B6: runBackendShard --workers=4 --pg-workers=3 caps PG slot concurrency at 3, avoids HoL blocking on non-PG units, sets AW_TEST_PG_TEMPLATE_SLOT, and gates AW_TEST_JOB_IMMUTABLE_ROOT to CI=true', async () => {
    const pureMig1 = PURE_SQLITE_MIGRATION_TEST_FILES[0]!
    const pureMig2 = PURE_SQLITE_MIGRATION_TEST_FILES[1]!
    const pgFiles = [
      'packages/backend/tests/rfc395-v1-a.test.ts',
      'packages/backend/tests/rfc395-v1-b.test.ts',
      'packages/backend/tests/rfc395-v1-c.test.ts',
      'packages/backend/tests/rfc395-v1-d.test.ts',
    ]

    // 1. Unit partitioning with pgWorkers < workers explicitly separates usesPg=true and usesPg=false isolated units.
    const units = buildShardExecutionUnits({
      selectedFiles: [...pgFiles, pureMig1, pureMig2],
      tier: 'migration',
      coverage: false,
      workers: 4,
      pgWorkers: 3,
      weights: {
        [pgFiles[0]!]: 30_000,
        [pgFiles[1]!]: 28_000,
        [pgFiles[2]!]: 26_000,
        [pgFiles[3]!]: 24_000,
        [pureMig1]: 10_000,
        [pureMig2]: 9_000,
      },
      baseEnv: { AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest' },
    })
    // RFC-696 T1b: pgIsolated splits into fine-grained work-stealing buckets (up to max(2*pgWorkers, pgWorkers+3))
    // while runtime PG concurrency remains strictly capped at pgWorkers (verified below).
    expect(units.filter((u) => u.usesPg)).toHaveLength(4)
    expect(units.filter((u) => !u.usesPg).length).toBeGreaterThanOrEqual(2)

    // 2. Live multi-worker dispatch: 4 workers + 3 PG slots -> max concurrent PG <= 3,
    //    4th worker runs non-PG units simultaneously with zero HoL stall, and PG URLs are stripped on non-PG units.
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-pg-workers-'))
    const fakeRepo = join(dir, 'repo')
    const timingsOut = join(dir, 'out.json')
    try {
      const files = [...pgFiles, pureMig1, pureMig2]
      for (const rel of files) {
        const abs = resolve(fakeRepo, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, '')
      }
      const provisioned: string[] = []
      const cleaned: string[] = []
      let inFlightTotal = 0
      let maxTotal = 0
      let inFlightPg = 0
      let maxPg = 0
      const observedTemplateSlots = new Set<string>()
      const observedImmutableCi = new Set<string | undefined>()

      const res = await runBackendShard(
        {
          tier: 'migration',
          current: 1,
          total: 1,
          seed: '42',
          timingsOut,
          coverage: false,
          workers: 4,
          pgWorkers: 3,
        },
        fakeRepo,
        async (command, _cwd, env) => {
          const runFiles = command.filter((a) => a.startsWith('packages/backend/tests/'))
          const isPgUnit = runFiles.some((f) => f.includes('rfc395-v1-'))
          inFlightTotal++
          maxTotal = Math.max(maxTotal, inFlightTotal)
          if (isPgUnit) {
            inFlightPg++
            maxPg = Math.max(maxPg, inFlightPg)
            expect(env?.AW_TEST_POSTGRESQL_URL).toMatch(/\/aw_shard_slot_\d+_[0-2]$/)
            expect(env?.AW_TEST_PG_TEMPLATE_SLOT).toMatch(/^[0-2]$/)
            observedTemplateSlots.add(env!.AW_TEST_PG_TEMPLATE_SLOT!)
          } else {
            expect(env?.AW_TEST_POSTGRESQL_URL).toBeUndefined()
            expect(env?.AW_TEST_PG_TEMPLATE_SLOT).toBeUndefined()
          }
          observedImmutableCi.add(env?.AW_TEST_JOB_IMMUTABLE_ROOT)
          await Bun.sleep(isPgUnit ? 35 : 20)
          const timingsFlag = command.find((a) => a.startsWith('--timings='))!
          writeFileSync(
            timingsFlag.slice('--timings='.length),
            JSON.stringify({ version: 1, files: Object.fromEntries(runFiles.map((f) => [f, 50])) }),
          )
          if (isPgUnit) inFlightPg--
          inFlightTotal--
          return 0
        },
        {
          baseEnv: {
            CI: 'true',
            AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest',
          },
          provisionSlot: async (_u, dbName) => {
            provisioned.push(dbName)
          },
          cleanupSlot: async (_u, dbName) => {
            cleaned.push(dbName)
          },
        },
      )
      expect(res.exitCode).toBe(0)
      expect(provisioned).toHaveLength(3)
      expect([...cleaned].sort()).toEqual([...provisioned].sort())
      expect(maxPg).toBeLessThanOrEqual(3)
      expect(maxPg).toBe(3)
      expect(maxTotal).toBe(4)
      expect([...observedTemplateSlots].sort()).toEqual(['0', '1', '2'])
      expect([...observedImmutableCi]).toEqual(['1'])

      // Non-CI run must NOT set AW_TEST_JOB_IMMUTABLE_ROOT.
      const observedNonCi = new Set<string | undefined>()
      await runBackendShard(
        {
          tier: 'migration',
          current: 1,
          total: 1,
          seed: '43',
          timingsOut,
          coverage: false,
          workers: 2,
          pgWorkers: 1,
        },
        fakeRepo,
        async (command, _cwd, env) => {
          observedNonCi.add(env?.AW_TEST_JOB_IMMUTABLE_ROOT)
          const runFiles = command.filter((a) => a.startsWith('packages/backend/tests/'))
          const timingsFlag = command.find((a) => a.startsWith('--timings='))!
          writeFileSync(
            timingsFlag.slice('--timings='.length),
            JSON.stringify({ version: 1, files: Object.fromEntries(runFiles.map((f) => [f, 10])) }),
          )
          return 0
        },
        {
          baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
        },
      )
      expect([...observedNonCi]).toEqual([undefined])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('B2: FK transitive closure, template slot parsing, and format:2 cache identity helpers work deterministically', () => {
    const closure = computeTransitiveFkDependents([
      { parent: 'agent_workflow.workflows', child: 'agent_workflow.tasks' },
      { parent: 'agent_workflow.tasks', child: 'agent_workflow.node_runs' },
      { parent: 'agent_workflow.node_runs', child: 'agent_workflow.node_run_events' },
      { parent: 'agent_workflow.tasks', child: 'agent_workflow.tasks' }, // self-FK ignored
    ])
    expect(closure['agent_workflow.workflows']).toEqual([
      'agent_workflow.node_run_events',
      'agent_workflow.node_runs',
      'agent_workflow.tasks',
    ])
    expect([...expandTruncatedTableClosure(['agent_workflow.workflows'], closure)].sort()).toEqual([
      'agent_workflow.node_run_events',
      'agent_workflow.node_runs',
      'agent_workflow.tasks',
      'agent_workflow.workflows',
    ])

    for (let slot = 0; slot <= 7; slot++) {
      expect(resolvePostgresqlTemplateSlot({ AW_TEST_PG_TEMPLATE_SLOT: String(slot) })).toBe(slot)
    }
    for (const invalid of [undefined, '', '-1', '8', '01', 'abc']) {
      expect(resolvePostgresqlTemplateSlot({ AW_TEST_PG_TEMPLATE_SLOT: invalid })).toBeUndefined()
    }

    const identity = postgresqlTemplateCacheIdentity(
      'postgresql://postgres:postgres@127.0.0.1:5432/awtest',
    )
    expect(identity.inputs.format).toBe(2)
    expect(identity.templateName).toMatch(/^aw_tpl_[a-f0-9]{16}$/)
  })

  test('B5: sourceManifest streaming 2-space unindent SHA-256 hits fast path on canonical bytes, falls back on compact/reordered JSON, and rejects tampered bytes', () => {
    const payload: ReferenceCatalogs = {
      version: 1,
      chainDigest: 'sha256:chain-test-1',
      postgresqlMajor: 17,
      catalogs: [
        {
          postgresqlMajor: 17,
          planDigest: 'sha256:plan-1',
          tables: [],
          indexes: [],
          constraints: [],
          sequences: [],
        } as unknown as ReferenceCatalogs['catalogs'][number],
      ],
    }
    const versions = [{ plan: { digest: 'sha256:plan-1' } }]
    const canonicalBytes = serializeReferenceCatalogs(payload)
    const expectedDigest = digestSchemaContract(payload)

    // 1. Canonical bytes hit streaming fast path directly.
    expect(tryStreamingUnindentPayloadDigest(canonicalBytes, expectedDigest)).toBe(expectedDigest)
    const verified = parseAndVerifyReferenceCatalogs(
      canonicalBytes,
      'sha256:chain-test-1',
      17,
      versions,
    )
    expect(verified).toEqual(payload)
    // WeakMap cache populated on fast hit -> serializeReferenceCatalogs returns identical bytes.
    expect(serializeReferenceCatalogs(verified!).equals(canonicalBytes)).toBe(true)

    // 2. Compact / reordered JSON bypasses fast path (returns null) and falls back cleanly to digestSchemaContract.
    const compactBytes = Buffer.from(JSON.stringify({ payload, digest: expectedDigest }))
    expect(tryStreamingUnindentPayloadDigest(compactBytes, expectedDigest)).toBeNull()
    expect(
      parseAndVerifyReferenceCatalogs(compactBytes, 'sha256:chain-test-1', 17, versions),
    ).toEqual(payload)

    // 3. Single-byte tampered payload is rejected fail-closed.
    const tampered = Buffer.from(canonicalBytes)
    const idx = tampered.indexOf('sha256:plan-1')
    tampered[idx + 12] = '2'.charCodeAt(0)
    expect(tryStreamingUnindentPayloadDigest(tampered, expectedDigest)).not.toBe(expectedDigest)
    expect(
      parseAndVerifyReferenceCatalogs(tampered, 'sha256:chain-test-1', 17, versions),
    ).toBeNull()
  })

  test('B4: rewriteSqliteReleaseBaselineSentinel rewrites plain text, Windows-escaped JSON, WITHOUT ROWID tables, and drops/recreates BEFORE UPDATE triggers cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-sqlite-sentinel-'))
    const dbPath = join(dir, 'baseline.sqlite')
    try {
      const db = new Database(dbPath)
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE parents (
          id TEXT PRIMARY KEY,
          repo_path TEXT NOT NULL
        );
        CREATE TABLE events (
          id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL REFERENCES parents(id),
          payload_json TEXT NOT NULL
        );
        CREATE TRIGGER block_events_update BEFORE UPDATE ON events
        BEGIN
          SELECT RAISE(ABORT, 'events are immutable');
        END;
        CREATE TABLE kv_meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        ) WITHOUT ROWID;
      `)
      db.query('INSERT INTO parents (id, repo_path) VALUES (?, ?)').run(
        'p1',
        `${RELEASE_SQLITE_TEMPLATE_SENTINEL}/repos/demo`,
      )
      db.query('INSERT INTO events (id, parent_id, payload_json) VALUES (?, ?, ?)').run(
        'e1',
        'p1',
        JSON.stringify({ worktree: `${RELEASE_SQLITE_TEMPLATE_SENTINEL}/wt/1` }),
      )
      db.query('INSERT INTO kv_meta (k, v) VALUES (?, ?)').run(
        'home',
        `${RELEASE_SQLITE_TEMPLATE_SENTINEL}/meta`,
      )
      db.close()

      // Windows-style backslash path must be JSON-escaped inside JSON columns and literal in plain columns.
      const winHome = 'C:\\Users\\runner\\aw-home'
      rewriteSqliteReleaseBaselineSentinel(dbPath, RELEASE_SQLITE_TEMPLATE_SENTINEL, winHome)

      const check = new Database(dbPath)
      try {
        const parent = check.query<{ repo_path: string }, []>('SELECT repo_path FROM parents').get()
        const event = check
          .query<{ payload_json: string }, []>('SELECT payload_json FROM events')
          .get()
        const meta = check.query<{ v: string }, []>('SELECT v FROM kv_meta').get()
        expect(parent?.repo_path).toBe(`${winHome}/repos/demo`)
        expect(JSON.parse(event!.payload_json)).toEqual({ worktree: `${winHome}/wt/1` })
        expect(meta?.v).toBe(`${winHome}/meta`)
        // Immutability trigger must have been recreated after rewrite.
        expect(() => check.exec("UPDATE events SET payload_json = '{}' WHERE id = 'e1'")).toThrow(
          /immutable/,
        )
      } finally {
        check.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('B4: AW_TEST_JOB_IMMUTABLE_ROOT caches job-scoped identity digests only when explicitly opted in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-job-id-'))
    const prevRoot = process.env[TEST_JOB_IMMUTABLE_ROOT_ENV]
    const prevCache = process.env[TEST_FIXTURE_CACHE_ENV]
    try {
      process.env[TEST_FIXTURE_CACHE_ENV] = dir
      delete process.env[TEST_JOB_IMMUTABLE_ROOT_ENV]
      expect(await resolveJobImmutableCacheFile()).toBeNull()

      let calls = 0
      const digestA = '1'.repeat(64)
      const digestB = '2'.repeat(64)
      expect(
        await readOrComputeJobIdentityDigest('fieldA', async () => {
          calls++
          return digestA
        }),
      ).toBe(digestA)
      expect(
        await readOrComputeJobIdentityDigest('fieldA', async () => {
          calls++
          return digestA
        }),
      ).toBe(digestA)
      expect(calls).toBe(2)

      // Enable CI-only immutable job root -> computes once, caches across subsequent reads, and preserves sibling fields.
      process.env[TEST_JOB_IMMUTABLE_ROOT_ENV] = '1'
      const meta = await resolveJobImmutableCacheFile()
      expect(meta?.filePath.startsWith(dir)).toBe(true)

      let cachedCalls = 0
      expect(
        await readOrComputeJobIdentityDigest('fieldA', async () => {
          cachedCalls++
          return digestA
        }),
      ).toBe(digestA)
      expect(
        await readOrComputeJobIdentityDigest('fieldA', async () => {
          cachedCalls++
          return '9'.repeat(64)
        }),
      ).toBe(digestA)
      expect(
        await readOrComputeJobIdentityDigest('fieldB', async () => {
          cachedCalls++
          return digestB
        }),
      ).toBe(digestB)
      expect(
        await readOrComputeJobIdentityDigest('fieldA', async () => {
          cachedCalls++
          return '9'.repeat(64)
        }),
      ).toBe(digestA)
      expect(cachedCalls).toBe(2)
    } finally {
      if (prevRoot === undefined) delete process.env[TEST_JOB_IMMUTABLE_ROOT_ENV]
      else process.env[TEST_JOB_IMMUTABLE_ROOT_ENV] = prevRoot
      if (prevCache === undefined) delete process.env[TEST_FIXTURE_CACHE_ENV]
      else process.env[TEST_FIXTURE_CACHE_ENV] = prevCache
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describeEachProvider('RFC-635 B2 — dual-engine smart dirty-table reset parity', (harness) => {
  test('restoreFixture clears dirty tables, restores mutated seed rows, preserves untouched schema_history identity on PG, and resets sequences', async () => {
    const binding = harness.applicationBinding
    if (binding.provider === 'sqlite') {
      await workflowFixture(harness.db, {
        id: 'wf-smart-1',
        name: 'Smart',
        definition: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
      })
      await harness.restoreFixture()
      const after = harness.applicationBinding
      if (after.provider === 'sqlite') {
        const count = after.db.$client
          .query<{ c: number }, []>('SELECT count(*) AS c FROM workflows')
          .get()
        expect(count?.c).toBe(0)
      }
      return
    }

    // Real PostgreSQL path: test smart dirty-table reset across both managed schemas.
    const pool = binding.runtime.providerPool()
    const readSchemaHistoryIdentity = async (targetPool: typeof pool) => {
      const rows = (await targetPool.unsafe(
        "SELECT coalesce(string_agg(ctid::text || ':' || xmin::text, ',' ORDER BY ctid), '') AS id FROM agent_workflow_meta.schema_history",
      )) as readonly { id: string }[]
      return rows[0]?.id ?? ''
    }
    const readAllSequences = async (targetPool: typeof pool) => {
      const seqs = (await targetPool.unsafe(
        "SELECT schemaname, sequencename FROM pg_sequences WHERE schemaname IN ('agent_workflow', 'agent_workflow_meta') ORDER BY schemaname, sequencename",
      )) as readonly { schemaname: string; sequencename: string }[]
      const out: Record<string, { lastValue: string; isCalled: boolean }> = {}
      for (const s of seqs) {
        const rows = (await targetPool.unsafe(
          `SELECT last_value::text AS last_value, is_called FROM "${s.schemaname}"."${s.sequencename}"`,
        )) as readonly { last_value: string; is_called: boolean }[]
        out[`${s.schemaname}.${s.sequencename}`] = {
          lastValue: rows[0]!.last_value,
          isCalled: Boolean(rows[0]!.is_called),
        }
      }
      return out
    }

    const beforeHistoryIdentity = await readSchemaHistoryIdentity(pool)
    expect(beforeHistoryIdentity.length).toBeGreaterThan(0)
    const beforeSeqs = await readAllSequences(pool)
    const beforeLoginPolicy = (await pool.unsafe(
      'SELECT * FROM agent_workflow.auth_login_policy ORDER BY id',
    )) as readonly Record<string, unknown>[]

    // 1. Dirty parent + child rows, mutate a small seed table, insert-then-delete to empty, and advance a real sequence.
    await pool.unsafe(
      "INSERT INTO agent_workflow.workflows (id, name, definition, created_at, updated_at) VALUES ('wf-pg-smart-1', 'Smart', '{}', 1, 1)",
    )
    await pool.unsafe(
      "INSERT INTO agent_workflow.workflows (id, name, definition, created_at, updated_at) VALUES ('wf-pg-temp', 'Temp', '{}', 1, 1)",
    )
    await pool.unsafe("DELETE FROM agent_workflow.workflows WHERE id = 'wf-pg-temp'")
    if (beforeLoginPolicy.length > 0) {
      await pool.unsafe(
        'UPDATE agent_workflow.auth_login_policy SET password_login_enabled = NOT password_login_enabled',
      )
    }
    const seqKeys = Object.keys(beforeSeqs)
    expect(seqKeys.length).toBeGreaterThan(0)
    const [seqSchema, seqName] = seqKeys[0]!.split('.')
    await pool.unsafe(`SELECT nextval('"${seqSchema}"."${seqName}"')`)
    await pool.unsafe(`SELECT nextval('"${seqSchema}"."${seqName}"')`)

    // 2. Restore via the exact smart dirty-table reset path used in beforeEach.
    await harness.restoreFixture()

    // 3. Verify: dirty rows gone, small seed restored, untouched schema_history had ZERO rebuild (exact ctid:xmin), and all sequences restored!
    const afterPool =
      harness.applicationBinding.provider === 'postgresql'
        ? harness.applicationBinding.runtime.providerPool()
        : pool
    const workflowRows = (await afterPool.unsafe(
      'SELECT count(*)::int AS c FROM agent_workflow.workflows',
    )) as readonly { c: number }[]
    expect(workflowRows[0]!.c).toBe(0)

    const afterHistoryIdentity = await readSchemaHistoryIdentity(afterPool)
    expect(afterHistoryIdentity).toBe(beforeHistoryIdentity)

    const afterLoginPolicy = (await afterPool.unsafe(
      'SELECT * FROM agent_workflow.auth_login_policy ORDER BY id',
    )) as readonly Record<string, unknown>[]
    expect(afterLoginPolicy).toEqual(beforeLoginPolicy)

    const afterSeqs = await readAllSequences(afterPool)
    expect(afterSeqs).toEqual(beforeSeqs)

    // 4. Also verify `setval(seq, 500, false)` (where pg_sequences.last_value is NULL on PG 17) is detected and restored.
    await afterPool.unsafe(`SELECT setval('"${seqSchema}"."${seqName}"', 500, false)`)
    await harness.restoreFixture()
    const afterSetvalPool =
      harness.applicationBinding.provider === 'postgresql'
        ? harness.applicationBinding.runtime.providerPool()
        : afterPool
    expect(await readAllSequences(afterSetvalPool)).toEqual(beforeSeqs)
    expect(await readSchemaHistoryIdentity(afterSetvalPool)).toBe(beforeHistoryIdentity)
  })
})

describe('RFC-635 Track C — WeightedShardSequencer LPT balance & deterministic seeded shuffle', () => {
  test('C1: assignWeightedShards balances 2 shards cleanly and sortWeightedSpecs honors --sequence.shuffle deterministically across distinct seeds', () => {
    const items = [
      { item: 'a', key: 'dom-isolated:a.test.tsx', weight: 10_000 },
      { item: 'b', key: 'dom-isolated:b.test.tsx', weight: 9_000 },
      { item: 'c', key: 'dom-shared:c.test.tsx', weight: 5_000 },
      { item: 'd', key: 'dom-shared:d.test.tsx', weight: 4_500 },
      { item: 'e', key: 'source-guards:e.test.ts', weight: 1_500 },
      { item: 'f', key: 'source-guards:f.test.ts', weight: 1_000 },
    ]
    const shard1 = assignWeightedShards(items, 1, 2)
    const shard2 = assignWeightedShards(items, 2, 2)
    expect([...shard1, ...shard2].sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(shard1.filter((x) => shard2.includes(x))).toEqual([])
    const weightOf = (ids: string[]) =>
      ids.reduce((sum, id) => sum + items.find((i) => i.item === id)!.weight, 0)
    expect(Math.abs(weightOf(shard1) - weightOf(shard2))).toBeLessThanOrEqual(2_000)

    expect(
      estimateFrontendTestWeight('dom-isolated', 'tests/a.test.tsx', 3200, {
        'packages/frontend/tests/a.test.tsx': 4_321,
      }),
    ).toBe(4_321 + 2_500)
    expect(
      estimateFrontendTestWeight('dom-shared', 'tests/a.test.tsx', 3200, {
        'packages/frontend/tests/a.test.tsx': 4_321,
      }),
    ).toBe(4_321)
    expect(estimateFrontendTestWeight('dom-isolated', 'tests/a.test.tsx', 0, {})).toBeGreaterThan(
      estimateFrontendTestWeight('source-guards', 'tests/b.test.ts', 0, {}),
    )

    // Deterministic seeded shuffle: same seed => identical order; two distinct seeds => distinct orders.
    const seq = Array.from({ length: 24 }, (_, idx) => `spec-${idx}.test.tsx`)
    const s1a = sortWeightedSpecs(seq, { shuffle: true, seed: 101 })
    const s1b = sortWeightedSpecs(seq, { shuffle: { files: true }, seed: 101 })
    const s2 = sortWeightedSpecs(seq, { shuffle: true, seed: 202 })
    expect(s1a).toEqual(s1b)
    expect(s1a).not.toEqual(s2)
    expect([...s1a!].sort()).toEqual([...seq].sort())
    expect(sortWeightedSpecs(seq, { shuffle: false, seed: 101 })).toBeNull()
    expect(deterministicShuffle(seq, 777)).toEqual(deterministicShuffle(seq, 777))

    // Verify vitest.config.ts & weightedShardSequencer.ts wiring.
    // 2026-12-04 e2e-cross-os-nightly 47273739729 regression lock: Vitest's experimental
    // fsModuleCache races NTFS rename() across threads on Windows (EPERM), so it stays enabled
    // on POSIX runners (`process.platform !== 'win32'`) and disabled on Windows.
    const vitestCfg = readFileSync(resolve(REPO_ROOT, 'packages/frontend/vitest.config.ts'), 'utf8')
    expect(vitestCfg).toContain('WeightedShardSequencer')
    expect(vitestCfg).toContain("fsModuleCache: process.platform !== 'win32'")
    expect(vitestCfg).toContain("pool: 'vmThreads'")
    const crossOsNightly = readFileSync(
      resolve(REPO_ROOT, '.github/workflows/e2e-cross-os-nightly.yml'),
      'utf8',
    )
    expect(crossOsNightly).not.toContain('.experimental-vitest-cache')
  })
})

describe('RFC-635 Track D & E — build-binary mock caching, targeted classification, ci-linux-only E2E timings, workflow-source & oxlint negative control', () => {
  test('D1: build-binary --reuse-cached-mocks, --mocks-only, deterministic digest & canReuseCachedMocks strict checks', () => {
    expect(parseBuildBinaryArgs(['--e2e-only', '--reuse-cached-mocks'])).toEqual({
      buildProduction: false,
      buildE2e: true,
      reuseFrontendDist: false,
      reuseCachedMocks: true,
      mocksOnly: false,
      cliOnly: false,
    })
    expect(parseBuildBinaryArgs(['--mocks-only', '--reuse-cached-mocks'])).toEqual({
      buildProduction: false,
      buildE2e: false,
      reuseFrontendDist: false,
      reuseCachedMocks: false,
      mocksOnly: true,
      cliOnly: false,
    })

    const digest1 = computeMockBinaryInputDigest(REPO_ROOT)
    const digest2 = computeMockBinaryInputDigest(REPO_ROOT)
    expect(digest1).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(digest1).toBe(digest2)

    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-mock-cache-'))
    try {
      const stub = join(dir, 'stub-opencode')
      const tool = join(dir, 'system-mock-tool')
      const stamp = join(dir, '.mock-input-digest')
      writeFileSync(stub, 'bin-a')
      writeFileSync(tool, 'bin-b')
      writeFileSync(stamp, `${digest1}\n`)
      expect(
        canReuseCachedMocks({
          reuseCachedMocks: true,
          mockDigest: digest1,
          stubOutfile: stub,
          systemMockToolOutfile: tool,
          stampPath: stamp,
        }),
      ).toBe(true)
      expect(
        canReuseCachedMocks({
          reuseCachedMocks: true,
          mockDigest: 'sha256:mismatch',
          stubOutfile: stub,
          systemMockToolOutfile: tool,
          stampPath: stamp,
        }),
      ).toBe(false)
      rmSync(tool)
      expect(
        canReuseCachedMocks({
          reuseCachedMocks: true,
          mockDigest: digest1,
          stubOutfile: stub,
          systemMockToolOutfile: tool,
          stampPath: stamp,
        }),
      ).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('D4/E1/E2: classify-ci-changes covers targeted backend/frontend modes, deleted files, >10 fail-closed, timings split/union, runCrossOsE2e, runDepcheck, and design prototypes', async () => {
    // 1. Deleted test file parsing & filtering.
    const parsedStatus = parseNullSeparatedNameStatus(
      'M\0packages/backend/tests/a.test.ts\0D\0packages/backend/tests/deleted.test.ts\0A\0packages/backend/tests/b.test.ts\0',
    )
    expect(parsedStatus.changed).toEqual([
      'packages/backend/tests/a.test.ts',
      'packages/backend/tests/b.test.ts',
      'packages/backend/tests/deleted.test.ts',
    ])
    expect([...parsedStatus.deleted]).toEqual(['packages/backend/tests/deleted.test.ts'])

    const onlyDeleted = classifyChangedPaths(['packages/backend/tests/deleted.test.ts'], {
      deletedPaths: new Set(['packages/backend/tests/deleted.test.ts']),
    })
    expect(onlyDeleted).toMatchObject({
      mode: 'standard',
      backendTestMode: 'targeted',
      targetedBackendTests: [],
      targetedBackendNeedsPg: false,
      runE2e: false,
      runDepcheck: false,
    })

    // 2. Pure SQLite backend test -> targetedBackendNeedsPg=false; PG test -> targetedBackendNeedsPg=true.
    const pureBe = classifyChangedPaths([SHARED_BATCH_POOL_FILES[0]!])
    expect(pureBe).toMatchObject({
      mode: 'standard',
      backendTestMode: 'targeted',
      targetedBackendTests: [SHARED_BATCH_POOL_FILES[0]!],
      targetedBackendNeedsPg: false,
      runE2e: false,
      runDepcheck: false,
    })
    const pgBe = classifyChangedPaths(['packages/backend/tests/rfc395-v1-golden.test.ts'])
    expect(pgBe).toMatchObject({
      mode: 'standard',
      backendTestMode: 'targeted',
      targetedBackendNeedsPg: true,
      runE2e: false,
      runDepcheck: false,
    })

    // 3. >MAX_TARGETED_TEST_FILES fails closed to full backend / full frontend.
    const elevenBackend = Array.from(
      { length: MAX_TARGETED_TEST_FILES + 1 },
      (_, i) => `packages/backend/tests/synth-${i}.test.ts`,
    )
    expect(classifyChangedPaths(elevenBackend)).toMatchObject({
      mode: 'standard',
      backendTestMode: 'full',
      runBackendFull: true,
      runE2e: false,
    })
    const elevenFrontend = Array.from(
      { length: MAX_TARGETED_TEST_FILES + 1 },
      (_, i) => `packages/frontend/tests/synth-${i}.test.tsx`,
    )
    expect(classifyChangedPaths(elevenFrontend)).toMatchObject({
      mode: 'standard',
      frontendTestMode: 'full',
      runFrontendFull: true,
      runE2e: false,
    })

    // 4. Imported backend test fails closed (never targeted).
    expect(
      classifyChangedPaths(['packages/backend/tests/rfc626-target-fixtures.test.ts']),
    ).toMatchObject({
      mode: 'full',
      backendTestMode: 'full',
      runBackendFull: true,
    })

    // 5. E2: pure frontend src runs Linux E2E only (runCrossOsE2e=false), backendContractScope='frontend', runDepcheck=true.
    expect(classifyChangedPaths(['packages/frontend/src/App.tsx'])).toMatchObject({
      mode: 'standard',
      backendTestMode: 'contract',
      frontendTestMode: 'full',
      backendContractScope: 'frontend',
      runE2e: true,
      runCrossOsE2e: false,
      runDepcheck: true,
    })

    // 6. Visual snapshot only -> backendContractScope='visual', runDepcheck=false, runCrossOsE2e=false.
    expect(
      classifyChangedPaths(['e2e/visual-regression.spec.ts-snapshots/home-linux.png']),
    ).toMatchObject({
      mode: 'standard',
      backendTestMode: 'contract',
      frontendTestMode: 'contract',
      backendContractScope: 'visual',
      runE2e: false,
      runCrossOsE2e: false,
      runDepcheck: false,
    })

    // 7. Timings split + mixed timings union.
    expect(isBackendTimingsOnlyPath('.github/backend-core-test-timings.json')).toBe(true)
    expect(isE2eTimingsOnlyPath('.github/e2e-test-timings.json')).toBe(true)
    expect(classifyChangedPaths(['.github/backend-core-test-timings.json'])).toMatchObject({
      mode: 'standard',
      backendTestMode: 'contract',
      frontendTestMode: 'contract',
      backendContractScope: 'timings',
      runE2e: false,
      runCrossOsE2e: false,
      runDepcheck: false,
    })
    expect(classifyChangedPaths(['.github/e2e-test-timings.json'])).toMatchObject({
      mode: 'standard',
      backendTestMode: 'contract',
      frontendTestMode: 'contract',
      backendContractScope: 'e2e',
      runE2e: true,
      runCrossOsE2e: true,
      runDepcheck: false,
    })
    expect(
      classifyChangedPaths([
        '.github/backend-core-test-timings.json',
        '.github/e2e-test-timings.json',
      ]),
    ).toMatchObject({
      mode: 'standard',
      runBackendFull: false,
      runFrontendFull: false,
      backendContractScope: 'all',
      runE2e: true,
      runCrossOsE2e: true,
      runDepcheck: false,
    })

    // 8. design/*/prototype/** and design/*/metrics.json -> docs-only; docs/*.svg stays standard.
    expect(isDocsOnlyPath('design/RFC-635/prototype/index.html')).toBe(true)
    expect(isDocsOnlyPath('design/RFC-635/metrics.json')).toBe(true)
    expect(isDocsOnlyPath('docs/diagram.svg')).toBe(false)
    expect(
      classifyChangedPaths(['design/RFC-635/prototype/app.js', 'design/RFC-635/metrics.json']).mode,
    ).toBe('docs-only')
    expect(isDepcheckTriggerPath('packages/backend/src/main.ts')).toBe(true)
    expect(isDepcheckTriggerPath('packages/backend/tests/tasks.test.ts')).toBe(false)

    // 9. resolveBackendContractScopeFiles validates all 5 scopes.
    for (const scope of ['all', 'frontend', 'e2e', 'visual', 'timings'] as const) {
      expect(resolveBackendContractScopeFiles(scope).length, scope).toBeGreaterThan(0)
    }

    // 11. runBackendFileList fails closed if workers > 1 with shared PG URLs and without AW_TEST_PROVIDERS=sqlite.
    const guardFiles = [
      'packages/backend/tests/rfc624-test-execution-contracts.test.ts',
      'packages/backend/tests/rfc627-ci-change-classification.test.ts',
    ]
    await expect(
      runBackendFileList({
        files: guardFiles,
        workers: 4,
        repoRoot: REPO_ROOT,
        env: { AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest' },
        spawnChannel: async () => 0,
      }),
    ).rejects.toThrow(/Refusing to run run-backend-file-list with --workers=4/)

    const seenCommands: number[] = []
    const okExit = await runBackendFileList({
      files: guardFiles,
      workers: 2,
      repoRoot: REPO_ROOT,
      env: {
        AW_TEST_PROVIDERS: 'sqlite',
        AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest',
      },
      spawnChannel: async (cmd) => {
        seenCommands.push(cmd.files.length)
        return 0
      },
    })
    expect(okExit).toBe(0)
    expect(seenCommands.reduce((a, b) => a + b, 0)).toBe(2)

    // 12. resolveCiClassification passes deletedPaths through git diff --name-status -z --no-renames.
    const ok = (stdout = ''): GitCommandResult => ({ status: 0, stdout, stderr: '' })
    const resolvedDeleted = resolveCiClassification({
      eventName: 'push',
      payload: {},
      headSha: SHA_HEAD,
      repository: 'owner/repo',
      currentRunId: 5000,
      git: (args) => {
        if (args[0] === 'rev-list') return ok('1\n')
        if (args[0] === 'diff') return ok('D\0packages/frontend/tests/removed.test.tsx\0')
        return ok()
      },
      listCompletedMainPushRuns: (): CompletedWorkflowRun[] => [
        {
          id: 4999,
          conclusion: 'success',
          head_sha: SHA_BASE,
          head_repository: { full_name: 'owner/repo' },
        },
      ],
    })
    expect(resolvedDeleted).toMatchObject({
      mode: 'standard',
      frontendTestMode: 'targeted',
      targetedFrontendTests: [],
      runE2e: false,
    })
  })

  test('E2: refresh-e2e-timings --source=ci-linux-only updates Linux timings while preserving macOS/Windows from merge-base', () => {
    expect(
      parseRefreshE2ETimingsArgs([
        '--source=ci-linux-only',
        '--merge-base',
        '.github/e2e-test-timings.json',
        '/tmp/art',
        '777',
        '/tmp/out.json',
      ]),
    ).toEqual({
      sourceKind: 'ci-linux-only',
      mergeBasePath: '.github/e2e-test-timings.json',
      directory: '/tmp/art',
      runId: 777,
      output: '/tmp/out.json',
    })

    const ciWorkYaml = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci-work.yml'), 'utf8')
    expect(assertLinuxOnlyCiE2ETopology(ciWorkYaml)).toEqual({ linux: 4, macos: 0, windows: 0 })

    const discovered: DiscoveredE2ETest[] = [
      { id: 'l1', file: 'e2e/a.spec.ts', expectedStatus: 'passed' },
      { id: 'l2', file: 'e2e/b.spec.ts', expectedStatus: 'passed' },
      { id: 'l3', file: 'e2e/c.spec.ts', expectedStatus: 'passed' },
      { id: 'l4', file: 'e2e/d.spec.ts', expectedStatus: 'passed' },
    ]
    const baseTimings: E2ETimings = {
      version: 1,
      defaultMs: 60_000,
      platforms: {
        linux: {
          'e2e/a.spec.ts': 1_000,
          'e2e/b.spec.ts': 1_000,
          'e2e/c.spec.ts': 1_000,
          'e2e/d.spec.ts': 1_000,
        },
        macos: { 'e2e/a.spec.ts': 9_999 },
        windows: { 'e2e/b.spec.ts': 8_888 },
      },
    }
    const artifacts = [1, 2, 3, 4].map((shard) => {
      const plan = planE2EShards(discovered, baseTimings, 'linux', shard, 4, SHA_HEAD, 'pr-full')
      const selected = plan.assignments[shard - 1]!
      const shardTests = plan.tests.filter((t) => selected.includes(t.file))
      return {
        name: `e2e-test-timings-Linux-${shard}`,
        plan,
        timings: {
          version: 1,
          measurement: 'first-test-begin-to-last-test-end-per-spec',
          sourceSha: SHA_HEAD,
          runId: '9001',
          runAttempt: '1',
          platform: 'linux',
          shard: { current: shard, total: 4 },
          discoveryDigest: plan.discoveryDigest,
          status: 'passed',
          complete: true,
          tests: shardTests.map((t) => ({ ...t, results: [{ status: 'passed', retry: 0 }] })),
          files: Object.fromEntries(
            selected.map((file) => [
              file,
              {
                durationMs: 2_500 + shard * 100,
                complete: true,
                clean: true,
                attempts: 1,
                runnable: true,
              },
            ]),
          ),
        },
      }
    })

    // Missing mergeBase fails closed.
    expect(() =>
      mergeE2ETimings(artifacts, {
        runId: 9001,
        sourceSha: SHA_HEAD,
        finalAttempt: 1,
        repository: 'owner/repo',
        shardCounts: { linux: 4, macos: 0, windows: 0 },
      }),
    ).toThrow(/requires --merge-base/)

    // With mergeBase: Linux is updated from artifacts, macOS/Windows stay untouched!
    const merged = mergeE2ETimings(
      artifacts,
      {
        runId: 9001,
        sourceSha: SHA_HEAD,
        finalAttempt: 1,
        repository: 'owner/repo',
        shardCounts: { linux: 4, macos: 0, windows: 0 },
      },
      60_000,
      baseTimings,
    )
    expect(merged.platforms.macos).toEqual({ 'e2e/a.spec.ts': 9_999 })
    expect(merged.platforms.windows).toEqual({ 'e2e/b.spec.ts': 8_888 })
    expect(Object.keys(merged.platforms.linux).sort()).toEqual([
      'e2e/a.spec.ts',
      'e2e/b.spec.ts',
      'e2e/c.spec.ts',
      'e2e/d.spec.ts',
    ])
    for (const ms of Object.values(merged.platforms.linux)) {
      expect(ms).toBeGreaterThanOrEqual(2_600)
    }
  })

  test('D4: workflow-source supports all 5 CI job populations and 2 nightly backend populations while rejecting unknown job sets', () => {
    const makeWork = (ids: readonly string[]) =>
      `on:\n  workflow_call:\njobs:\n${ids.map((id) => `  ${id}: {}`).join('\n')}\n`
    for (const population of [
      LEGACY_CI_WORK_JOB_IDS,
      RFC627_CI_WORK_JOB_IDS,
      RFC635_CI_WORK_JOB_IDS,
      RFC690_CI_WORK_JOB_IDS,
      CI_WORK_JOB_IDS,
    ]) {
      const resolved = resolveCiWorkSource((path) =>
        path === '.github/workflows/ci.yml'
          ? 'jobs:\n  full-ci:\n    uses: ./.github/workflows/ci-work.yml\n'
          : makeWork(population),
      )
      expect(resolved.path).toBe('.github/workflows/ci-work.yml')
    }
    expect(() =>
      resolveCiWorkSource((path) =>
        path === '.github/workflows/ci.yml'
          ? 'jobs:\n  full-ci:\n    uses: ./.github/workflows/ci-work.yml\n'
          : makeWork(['lint', 'unexpected-job']),
      ),
    ).toThrow(/unknown job population/)

    for (const nightlyJobs of [
      ['test-backend-full'],
      ['test-backend-full', 'typecheck-tsc-parity'],
    ]) {
      const res = resolveNightlyBackendSource(
        () =>
          `on:\n  schedule:\n    - cron: '0 4 * * *'\n  workflow_dispatch:\njobs:\n${nightlyJobs
            .map((j) => `  ${j}: {}`)
            .join('\n')}\n`,
      )
      expect(res.path).toBe('.github/workflows/backend-full-nightly.yml')
    }
  })

  test('D2: oxlint-tsgolint negative control catches both no-floating-promises and no-misused-promises with oxlint.promises.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-oxlint-neg-'))
    const oxlintBin = resolve(
      REPO_ROOT,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'oxlint.cmd' : 'oxlint',
    )
    try {
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            noEmit: true,
          },
          include: ['bad.ts'],
        }),
      )
      writeFileSync(
        join(dir, 'bad.ts'),
        [
          'async function doWork(): Promise<number> { return 42 }',
          'export function trigger(): void {',
          '  doWork()',
          '  if (doWork()) {',
          '    console.log("misused")',
          '  }',
          '}',
          '',
        ].join('\n'),
      )
      const res = spawnSync(
        oxlintBin,
        [
          '--config',
          resolve(REPO_ROOT, 'oxlint.promises.json'),
          '--type-aware',
          '--tsconfig',
          join(dir, 'tsconfig.json'),
          join(dir, 'bad.ts'),
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
      )
      const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
      expect(res.status, combined).not.toBe(0)
      expect(combined).toContain('no-floating-promises')
      expect(combined).toContain('no-misused-promises')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
