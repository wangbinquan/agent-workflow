// RFC-690: comprehensive positive + negative regression guards for all 10 tracks of
// zero-protection-loss CI consolidation and throughput optimization (Waves 1–3).
import { beforeAll, describe, expect, test } from 'bun:test'
import {
  accessSync,
  constants,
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
import { parse as parseYaml } from 'yaml'
import {
  BACKEND_FULL_SHARDS,
  CORE_MIGRATION_SMOKE,
  CORE_RFC395_RUNTIME_FILES,
  HISTORICAL_BACKEND_FULL_SHARDS,
  TEST_BACKEND_POSTGRESQL_FILES,
  discoverBackendTests,
  filterBackendTestsByTier,
  isMigrationTierTest,
} from '../../../scripts/ci/backend-shards'
import {
  PURE_SQLITE_MIGRATION_TEST_FILES,
  PURE_SQLITE_UNIT_BATCH_FILES,
  SHARED_BATCH_POOL_FILES,
  SHARED_CORPUS_CLUSTER_FILES,
  SQLITE_APP_BATCH_POOL_FILES,
  SQLITE_APP_CORPUS_CLUSTER_FILES,
  SQLITE_INMEMORY_BATCH_POOL_FILES,
  SQLITE_MIGRATION_BATCH_POOL_FILES,
  isPureSqliteUnitBatchFile,
} from '../../../scripts/ci/backend-shared-pool'
import {
  POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES,
  buildPostgresqlGateFileEnv,
} from '../../../scripts/ci/run-postgresql-gate'
import {
  buildShardExecutionUnits,
  isPureSqliteReleaseMatrixFile,
  runBackendShard,
} from '../../../scripts/ci/run-backend-shard'
import {
  partitionSystemMockLanes,
  partitionSystemMockTests,
} from '../../../scripts/ci/run-system-mocks-tests'
import { parseBuildBinaryArgs, renderGenerated } from '../../../scripts/build-binary'
import { renderBackendSharedPoolModule } from '../../../scripts/sync-backend-shared-pool'
import {
  describeEachProvider,
  isPostgresqlDdlMutation,
  isPostgresqlSharedBatchEligible,
  resolvePostgresqlSharedBatchPrefix,
} from './helpers/eachProvider'
import { resolveReleaseSqliteTemplateCacheDir } from './helpers/releaseUpgrade/build'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'
import {
  CORPUS_ENUMERATION_CALLEES,
  cachedSourceUnit,
  importEdges,
  packageUnits,
  repoTsFiles,
} from './architecture/census'
import {
  computeOperationSourceChainDigest,
  loadOperationSourceManifest,
  serializeReferenceCatalogs,
  type ReferenceCatalogs,
} from '@/platform/persistence/migration/freeze/sourceManifest'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { releasedPostgresqlSources } from '@/platform/persistence/migration/epoch1/releasedPostgresql'
import { tablesOf } from '@/platform/persistence/sessionTables'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

describe('RFC-690 Wave 1 — T1/T2/T3 tier narrowing, quick fixes & macOS merge', () => {
  test('T1 (P0-1): CORE_RFC395_RUNTIME_FILES is exact 72-file runtime whitelist with zero PG-only early returns or migration imports', () => {
    // RFC-735: rfc395-ii-pre-architecture-lock left with the guards of the moves (73 → 72).
    expect(CORE_RFC395_RUNTIME_FILES).toHaveLength(72)
    expect(new Set(CORE_RFC395_RUNTIME_FILES).size).toBe(72)
    expect(CORE_MIGRATION_SMOKE).toHaveLength(3)

    const forbiddenRuntimePatterns = [
      /provider\s*!==\s*['"]postgresql['"]/,
      /provider\s*===\s*['"]sqlite['"]\)\s*return/,
      /from\s*['"][^'"]*(?:rfc395V[123]|rfc395Q3|rfc395R2|rfc395Q1Parity|epochMigration|epochSwitch|schema\/history|platform\/persistence\/migration\/)/,
    ]

    for (const rel of CORE_RFC395_RUNTIME_FILES) {
      const abs = resolve(REPO_ROOT, rel)
      expect(existsSync(abs), `missing file ${rel}`).toBe(true)
      expect(isMigrationTierTest(rel), `${rel} must be excluded from migration tier`).toBe(false)
      const src = readFileSync(abs, 'utf8')
      for (const pattern of forbiddenRuntimePatterns) {
        expect(
          pattern.test(src),
          `${rel} matched forbidden migration/PG-only pattern ${pattern}`,
        ).toBe(false)
      }
    }

    // Negative controls: PG-only & migration-history rfc395 files MUST remain in migration tier.
    for (const mustStayMigration of [
      'packages/backend/tests/rfc395-af1-hosted-installation.test.ts',
      'packages/backend/tests/rfc395-harness-stable-seed-reset.test.ts',
      'packages/backend/tests/rfc395-r2-target-history.test.ts',
      'packages/backend/tests/rfc395-v2-generic-fixtures.test.ts',
    ]) {
      expect(isMigrationTierTest(mustStayMigration), mustStayMigration).toBe(true)
    }

    const allTests = discoverBackendTests(REPO_ROOT)
    const migrationTests = filterBackendTestsByTier(allTests, 'migration')
    expect(migrationTests.length).toBeGreaterThanOrEqual(300)
  })

  test('T2a (P0-7a): system-mocks runner separates isolated server lane from shared stateless unit lane', () => {
    const files = [
      'tests/dev-auth.test.ts',
      'tests/dev-startup.test.ts',
      'tests/a.test.ts',
      'tests/b.test.ts',
      'tests/c.test.ts',
    ]
    const lanes = partitionSystemMockLanes(files)
    expect(lanes).toEqual([
      {
        id: 'isolated-server',
        isolate: true,
        files: ['tests/dev-auth.test.ts', 'tests/dev-startup.test.ts'],
      },
      {
        id: 'shared-unit',
        isolate: false,
        files: ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'],
      },
    ])
    // Backwards-compatible wrapper still round-robin partitions sorted files into 2 non-empty buckets.
    expect(partitionSystemMockTests(files, 2)).toEqual([
      ['tests/a.test.ts', 'tests/c.test.ts', 'tests/dev-startup.test.ts'],
      ['tests/b.test.ts', 'tests/dev-auth.test.ts'],
    ])
  })

  test('T2b (P0-7b): PG gate preserves dual-engine parity on the 2 parity files and skips redundant SQLite on the remaining 15', () => {
    expect(POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES).toEqual([
      'packages/backend/tests/architecture/rfc359-w5-composition-root-route-surface.test.ts',
      'packages/backend/tests/rfc311-perf-guards.test.ts',
    ])
    expect(TEST_BACKEND_POSTGRESQL_FILES.length).toBeGreaterThanOrEqual(17)
    const slotEnv = { AW_TEST_POSTGRESQL_URL: 'postgresql://127.0.0.1:5432/slot0' }

    // Parity files keep dual-engine default (AW_TEST_PROVIDERS not forced to postgresql).
    for (const parityFile of POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES) {
      const env = buildPostgresqlGateFileEnv(parityFile, slotEnv, {})
      expect(env.AW_TEST_PROVIDERS).toBeUndefined()
    }

    // Non-parity gate files run postgresql-only even when baseEnv has whitespace-only AW_TEST_PROVIDERS.
    const nonParityFile = TEST_BACKEND_POSTGRESQL_FILES.find(
      (f: string) => !POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES.includes(f as never),
    )!
    expect(buildPostgresqlGateFileEnv(nonParityFile, slotEnv, {}).AW_TEST_PROVIDERS).toBe(
      'postgresql',
    )
    expect(
      buildPostgresqlGateFileEnv(nonParityFile, slotEnv, { AW_TEST_PROVIDERS: '   ' })
        .AW_TEST_PROVIDERS,
    ).toBe('postgresql')

    // Explicit caller override is preserved.
    const overridden = buildPostgresqlGateFileEnv(
      nonParityFile,
      { ...slotEnv, AW_TEST_PROVIDERS: 'sqlite,postgresql' },
      { AW_TEST_PROVIDERS: 'sqlite,postgresql' },
    )
    expect(overridden.AW_TEST_PROVIDERS).toBe('sqlite,postgresql')
  })

  test('T2c (P0-7c): sync-backend-shared-pool renderer emits deterministic 8-pool module and corpus cluster stays a subset of app pool', () => {
    expect(existsSync(resolve(REPO_ROOT, 'scripts/sync-backend-shared-pool.ts'))).toBe(true)
    const rendered = renderBackendSharedPoolModule({
      sharedBatchPoolFiles: ['packages/backend/tests/a.test.ts'],
      sharedCorpusClusterFiles: ['packages/backend/tests/a.test.ts'],
      sqliteMigrationBatchPoolFiles: ['packages/backend/tests/migration-0001.test.ts'],
      sqliteInMemoryBatchPoolFiles: ['packages/backend/tests/b.test.ts'],
      sqliteAppBatchPoolFiles: ['packages/backend/tests/c.test.ts'],
      sqliteAppCorpusClusterFiles: ['packages/backend/tests/c.test.ts'],
      pureSqliteUnitBatchFiles: ['packages/backend/tests/b.test.ts'],
      pureSqliteMigrationTestFiles: [
        'packages/backend/tests/release-upgrade-matrix-00-sqlite.test.ts',
      ],
    })
    for (const exportName of [
      'SHARED_BATCH_POOL_FILES',
      'SHARED_CORPUS_CLUSTER_FILES',
      'SQLITE_MIGRATION_BATCH_POOL_FILES',
      'SQLITE_INMEMORY_BATCH_POOL_FILES',
      'SQLITE_APP_BATCH_POOL_FILES',
      'SQLITE_APP_CORPUS_CLUSTER_FILES',
      'PURE_SQLITE_UNIT_BATCH_FILES',
      'PURE_SQLITE_MIGRATION_TEST_FILES',
    ]) {
      expect(rendered).toContain(`export const ${exportName} = Object.freeze([`)
    }
    // Full-repo 8-pool AST parity runs inside rfc629-ci-optimization-invariants.test.ts (reusing its cached ASTs).
    const appSet = new Set<string>(SQLITE_APP_BATCH_POOL_FILES)
    expect(SHARED_BATCH_POOL_FILES.length).toBeGreaterThan(0)
    expect(SHARED_CORPUS_CLUSTER_FILES.length).toBeGreaterThan(0)
    expect(SQLITE_MIGRATION_BATCH_POOL_FILES.length).toBeGreaterThan(0)
    expect(SQLITE_INMEMORY_BATCH_POOL_FILES.length).toBeGreaterThan(0)
    expect(PURE_SQLITE_UNIT_BATCH_FILES.length).toBeGreaterThan(0)
    expect(PURE_SQLITE_MIGRATION_TEST_FILES.length).toBeGreaterThan(0)
    for (const file of SQLITE_APP_CORPUS_CLUSTER_FILES) {
      expect(appSet.has(file), `${file} must be a subset of SQLITE_APP_BATCH_POOL_FILES`).toBe(true)
    }
  })

  test('T3 (P0-6): macOS build + e2e are merged into self-contained single-shard e2e-macos using executable run-e2e-shard.sh', () => {
    const ciWork = parseYaml(
      readFileSync(resolve(REPO_ROOT, '.github/workflows/ci-work.yml'), 'utf8'),
    )
    expect(ciWork.jobs['build-binary-macos']).toBeUndefined()
    // RFC-742: the job left the main CI for its own workflow; nothing of it stays behind.
    expect(ciWork.jobs['e2e-macos']).toBeUndefined()
    expect(ciWork.on.workflow_call.outputs['e2e-macos']).toBeUndefined()
    for (const [id, job] of Object.entries(ciWork.jobs))
      expect(JSON.stringify(job), id).not.toContain('macos-latest')
    const macosWorkflow = parseYaml(
      readFileSync(resolve(REPO_ROOT, '.github/workflows/e2e-macos.yml'), 'utf8'),
    )
    const e2eMacos = macosWorkflow.jobs['e2e-macos']
    expect(e2eMacos).toBeDefined()
    expect(e2eMacos.needs).toBe('decide')
    expect(e2eMacos['timeout-minutes']).toBe(25)
    expect(e2eMacos.strategy).toBeUndefined()
    const shardEnv = e2eMacos.steps.find(
      (step: { run?: string }) => step.run === 'bash scripts/run-e2e-shard.sh',
    ).env
    expect([shardEnv.AW_E2E_SHARD, shardEnv.AW_E2E_SHARDS]).toEqual(['1', '1'])

    const macosYaml = (e2eMacos.steps as { run?: string }[])
      .map((step) => step.run ?? '')
      .join('\n')
    expect(macosYaml).toContain('BUN_INSTALL="$RUNNER_TEMP/opencode-smoke"')
    expect(macosYaml).toContain('bash scripts/run-e2e-shard.sh')

    const shardScriptPath = resolve(REPO_ROOT, 'scripts/run-e2e-shard.sh')
    expect(existsSync(shardScriptPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(() => accessSync(shardScriptPath, constants.X_OK)).not.toThrow()
    }
    const shardScript = readFileSync(shardScriptPath, 'utf8')
    const grepInvertCalls = shardScript.match(/--grep-invert "\$AW_E2E_TIER_EXCLUDE"/g) ?? []
    expect(grepInvertCalls.length).toBeGreaterThanOrEqual(2)
    expect(shardScript).toContain('--list --reporter=json --project=chromium')
    expect(shardScript).toContain('--config=playwright.ci.config.ts')
  })
})

describe('RFC-690 Wave 2 — T4/T5/T6/T7 zero-loss consolidations', () => {
  test('T4 (P0-2): rfc626 individual 15 files are replaced by 2 composite sqlite/postgresql files', () => {
    expect(
      existsSync(
        resolve(
          REPO_ROOT,
          'packages/backend/tests/rfc626-release-upgrade-composite-sqlite.test.ts',
        ),
      ),
    ).toBe(true)
    expect(
      existsSync(
        resolve(
          REPO_ROOT,
          'packages/backend/tests/rfc626-release-upgrade-composite-postgresql.test.ts',
        ),
      ),
    ).toBe(true)
    const remaining = readdirSync(resolve(REPO_ROOT, 'packages/backend/tests')).filter((name) =>
      /^rfc626-release-upgrade-.*-(?:sqlite|postgresql)\.test\.ts$/.test(name),
    )
    expect(remaining.sort()).toEqual([
      'rfc626-release-upgrade-composite-postgresql.test.ts',
      'rfc626-release-upgrade-composite-sqlite.test.ts',
    ])
  })

  test('T5 (P0-3): census caches canonical REPO_ROOT files, bypasses cache on temp dirs, memoizes importEdges, and keeps cachedSourceUnit out of CORPUS_ENUMERATION_CALLEES', () => {
    expect(CORPUS_ENUMERATION_CALLEES.has('backendTestUnits')).toBe(true)
    expect(CORPUS_ENUMERATION_CALLEES.has('repoTsFiles')).toBe(true)
    expect(CORPUS_ENUMERATION_CALLEES.has('cachedSourceUnit')).toBe(false)

    const samplePath = resolve(REPO_ROOT, 'packages/backend/tests/architecture/census.ts')
    const u1 = cachedSourceUnit(samplePath, REPO_ROOT)
    const u2 = cachedSourceUnit(samplePath, REPO_ROOT)
    expect(u1).toBe(u2)
    const edges1 = importEdges(u1)
    const edges2 = importEdges(u2)
    expect(edges1.length).toBeGreaterThan(0)
    expect(edges1).toEqual(edges2)
    expect(edges1).not.toBe(edges2)
    expect(edges1[0]).toBe(edges2[0])

    const files1 = repoTsFiles(resolve(REPO_ROOT, 'packages/backend/tests/architecture'), REPO_ROOT)
    const files2 = repoTsFiles(resolve(REPO_ROOT, 'packages/backend/tests/architecture'), REPO_ROOT)
    expect(files1).toEqual(files2)
    expect(files1).not.toBe(files2)
    const tests1 = packageUnits(REPO_ROOT, 'packages/backend/tests/architecture')
    const tests2 = packageUnits(REPO_ROOT, 'packages/backend/tests/architecture')
    expect(tests1.length).toBeGreaterThan(20)
    expect(tests1[0]).toBe(tests2[0])

    // Negative control: synthetic tmpdir MUST NOT be served stale cached text or file lists.
    const tmpRoot = mkdtempSync(join(tmpdir(), 'aw-rfc690-census-'))
    try {
      const f = join(tmpRoot, 'sample.ts')
      writeFileSync(f, 'export const v = 1\n', 'utf8')
      expect(repoTsFiles(tmpRoot, tmpRoot)).toEqual([f])
      expect(cachedSourceUnit(f, tmpRoot).text).toContain('v = 1')

      writeFileSync(f, 'export const v = 2\n', 'utf8')
      const f2 = join(tmpRoot, 'second.ts')
      writeFileSync(f2, 'export const w = 3\n', 'utf8')
      expect(cachedSourceUnit(f, tmpRoot).text).toContain('v = 2')
      expect(repoTsFiles(tmpRoot, tmpRoot)).toEqual([f, f2])
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  }, 30_000)

  test('T6 (P0-4): rfc633 lists file is merged into summary and immutable suites opt into resetBetweenTests: false with BUDGET_MS', () => {
    expect(
      existsSync(
        resolve(REPO_ROOT, 'packages/backend/tests/rfc633-statistics-oracle-lists.test.ts'),
      ),
    ).toBe(false)
    for (const rel of [
      'packages/backend/tests/rfc633-statistics-oracle-summary.test.ts',
      'packages/backend/tests/rfc633-statistics-oracle-limits.test.ts',
    ]) {
      const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
      expect(src).toContain('resetBetweenTests: false')
      expect(src).toContain('beforeAll(')
      expect(src).toContain('BUDGET_MS')
    }
    const rulesSrc = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/rfc633-statistics-oracle-rules.test.ts'),
      'utf8',
    )
    expect(rulesSrc).not.toContain('resetBetweenTests: false')
    expect(rulesSrc.indexOf("test('T4:")).toBeLessThan(
      rulesSrc.indexOf("describeEachProvider('RFC-633 statistics oracle: the rules'"),
    )
  })

  describeEachProvider(
    'T6 (P0-4) behavioral control: resetBetweenTests: false preserves beforeAll state on SQLite',
    (harness) => {
      let beforeAllCalls = 0
      beforeAll(async () => {
        beforeAllCalls += 1
        const { maintenanceState } = tablesOf(harness.db)
        await harness.db.insert(maintenanceState).values({
          key: 'rfc690_shared_probe',
          value: 'persisted',
          updatedAt: 1,
        })
      })
      test('beforeAll seed remains visible in test A without between-test reset', async () => {
        expect(beforeAllCalls).toBe(1)
        const { maintenanceState } = tablesOf(harness.db)
        const rows = await harness.db.select().from(maintenanceState)
        expect(rows.some((r) => r.key === 'rfc690_shared_probe')).toBe(true)
      })
      test('beforeAll seed remains visible in test B regardless of --randomize order', async () => {
        expect(beforeAllCalls).toBe(1)
        const { maintenanceState } = tablesOf(harness.db)
        const rows = await harness.db.select().from(maintenanceState)
        expect(rows.some((r) => r.key === 'rfc690_shared_probe')).toBe(true)
      })
    },
    { providers: ['sqlite'], resetBetweenTests: false },
  )

  test('T7 (P0-5): e2e/shared-basic-fixture.ts is Node-compatible, sets 120s worker timeout, flushes route journal, and >= 30 specs adopt it safely', () => {
    const fixturePath = resolve(REPO_ROOT, 'e2e/shared-basic-fixture.ts')
    expect(existsSync(fixturePath)).toBe(true)
    const fixtureSrc = readFileSync(fixturePath, 'utf8')
    expect(fixtureSrc).toContain("scope: 'worker'")
    expect(fixtureSrc).toContain('timeout: 120_000')
    expect(fixtureSrc).toContain('captureRouteHits(daemon.home)')
    expect(fixtureSrc).toContain('auto: true')
    expect(fixtureSrc).not.toMatch(/['"]bun:/)

    const adopted = readdirSync(resolve(REPO_ROOT, 'e2e'))
      .filter((name) => name.endsWith('.spec.ts'))
      .filter((name) =>
        readFileSync(resolve(REPO_ROOT, 'e2e', name), 'utf8').includes('./shared-basic-fixture'),
      )
    expect(adopted.length).toBeGreaterThanOrEqual(30)
    for (const name of adopted) {
      const src = readFileSync(resolve(REPO_ROOT, 'e2e', name), 'utf8')
      expect(src, `${name} must alias sharedBasicTest as test`).toMatch(
        /sharedBasicTest\s+as\s+test/,
      )
      expect(src, `${name} must not call startDaemon()`).not.toContain('startDaemon(')
    }
  })
})

describe('RFC-690 Wave 3 — T8/T9/T10 migration, nightly PG pool & hotspots', () => {
  test('T8 (P1-8): --cli-only build options, includeFrontend=false, cache dir precedence, and startMode fail-closed CLI resolution', () => {
    expect(parseBuildBinaryArgs(['--cli-only'])).toEqual({
      buildProduction: false,
      buildE2e: false,
      reuseFrontendDist: false,
      reuseCachedMocks: false,
      mocksOnly: false,
      cliOnly: true,
    })

    const generated = renderGenerated('// launcher', '// git-cred', { includeFrontend: false })
    expect(generated.counts.frontendCount).toBe(0)
    expect(generated.counts.migrationCount).toBeGreaterThan(0)
    expect(generated.counts.postgresqlMigrationCount).toBeGreaterThan(0)
    expect(generated.counts.schemaHistoryCount).toBeGreaterThan(0)

    expect(
      resolveReleaseSqliteTemplateCacheDir({
        AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR: '/tmp/rel-tpl',
        AW_TEST_FIXTURE_CACHE_DIR: '/tmp/fallback',
      }),
    ).toBe('/tmp/rel-tpl')
    expect(
      resolveReleaseSqliteTemplateCacheDir({
        AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR: '   ',
        AW_TEST_FIXTURE_CACHE_DIR: '/tmp/fallback',
      }),
    ).toBe('/tmp/fallback')
    expect(resolveReleaseSqliteTemplateCacheDir({})).toBeUndefined()

    const tmpDir = mkdtempSync(join(tmpdir(), 'aw-rfc690-cli-'))
    try {
      const fakeBin = join(tmpDir, 'agent-workflow-cli')
      writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8')
      expect(resolveBackendCliCommand({ env: { AW_BACKEND_CLI_BINARY: fakeBin } })).toEqual([
        fakeBin,
      ])
      // Fail-closed negative controls: forceSource & AW_RELEASE_UPGRADE_START_INPUT MUST bypass binary.
      expect(
        resolveBackendCliCommand({
          forceSource: true,
          env: { AW_BACKEND_CLI_BINARY: fakeBin },
        })[1],
      ).toBe('run')
      expect(
        resolveBackendCliCommand({
          env: {
            AW_BACKEND_CLI_BINARY: fakeBin,
            AW_RELEASE_UPGRADE_START_INPUT: '/tmp/input.bin',
          },
        })[1],
      ).toBe('run')
      // Missing binary path falls back cleanly to source execution.
      expect(
        resolveBackendCliCommand({ env: { AW_BACKEND_CLI_BINARY: join(tmpDir, 'missing') } })[1],
      ).toBe('run')
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }

    const startModeSrc = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/releaseUpgrade/startMode.ts'),
      'utf8',
    )
    expect(startModeSrc).toContain('forceSource: true')

    for (const wf of [
      '.github/workflows/ci-work.yml',
      '.github/workflows/backend-full-nightly.yml',
    ]) {
      const text = readFileSync(resolve(REPO_ROOT, wf), 'utf8')
      expect(text).toContain('AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR')
      expect(text).toContain('AW_BACKEND_CLI_BINARY')
      expect(text).toContain('bun run build:binary:cli')
      expect(text).not.toContain('actions/cache@v4')
      expect(text).not.toContain('actions/cache@v5')
    }
  })

  test('T9 (P1-9): 6-gate PG shared batch eligibility, DDL taint detection, shard planning, and deterministic prefix cleanup', async () => {
    expect(BACKEND_FULL_SHARDS).toBe(16)
    expect(HISTORICAL_BACKEND_FULL_SHARDS).toEqual([20, 44])

    // All 6 eligibility gates + 6 individual negative controls.
    expect(isPostgresqlSharedBatchEligible({}, 1, { AW_TEST_PG_SHARED_BATCH: '1' })).toBe(true)
    expect(isPostgresqlSharedBatchEligible({}, 1, {})).toBe(false)
    expect(isPostgresqlSharedBatchEligible({}, 2, { AW_TEST_PG_SHARED_BATCH: '1' })).toBe(false)
    expect(
      isPostgresqlSharedBatchEligible({ sqliteMigrationsFolder: 'x' }, 1, {
        AW_TEST_PG_SHARED_BATCH: '1',
      }),
    ).toBe(false)
    expect(
      isPostgresqlSharedBatchEligible({ bootstrap: 'required' }, 1, {
        AW_TEST_PG_SHARED_BATCH: '1',
      }),
    ).toBe(false)
    expect(
      isPostgresqlSharedBatchEligible({ providers: ['postgresql'] }, 1, {
        AW_TEST_PG_SHARED_BATCH: '1',
      }),
    ).toBe(false)
    expect(
      isPostgresqlSharedBatchEligible({ resetBetweenTests: false }, 1, {
        AW_TEST_PG_SHARED_BATCH: '1',
      }),
    ).toBe(false)

    // DDL mutation detection positive + negative controls.
    for (const ddl of [
      'DROP INDEX IF EXISTS agents_name_unique',
      'CREATE UNIQUE INDEX CONCURRENTLY idx_foo ON tasks(id)',
      'ALTER TABLE agent_workflow.tasks ADD COLUMN x text',
      'CREATE OR REPLACE FUNCTION foo() RETURNS void AS $$ $$ LANGUAGE sql',
      'REINDEX TABLE tasks',
      'DROP TRIGGER trg_x ON tasks',
    ]) {
      expect(isPostgresqlDdlMutation(ddl), ddl).toBe(true)
    }
    for (const safeSql of [
      'ANALYZE agent_workflow.tasks',
      '  analyze verbose tasks',
      'SELECT * FROM tasks WHERE name = $1',
      'INSERT INTO tasks (id) VALUES ($1)',
      'TRUNCATE TABLE agent_workflow.tasks RESTART IDENTITY CASCADE',
    ]) {
      expect(isPostgresqlDdlMutation(safeSql), safeSql).toBe(false)
    }

    expect(
      resolvePostgresqlSharedBatchPrefix({ AW_TEST_PG_SHARED_BATCH_PREFIX: 'aw_pg_sb_123_0_' }),
    ).toBe('aw_pg_sb_123_0_')
    expect(
      resolvePostgresqlSharedBatchPrefix({ AW_TEST_PG_SHARED_BATCH_PREFIX: 'BAD;DROP TABLE' }),
    ).toBeUndefined()

    // Plan units on tier=all + PG URL: dual-engine inmemory/app batch into shared-pg-inmemory / shared-pg-app,
    // and pure SQLite release-upgrade matrix files batch into shared-sqlite-release-matrix (<=6/batch).
    const dualInMem = SQLITE_INMEMORY_BATCH_POOL_FILES.filter(
      (f) => !isPureSqliteUnitBatchFile(f),
    ).slice(0, 4)
    const dualApp = SQLITE_APP_BATCH_POOL_FILES.filter((f) => !isPureSqliteUnitBatchFile(f)).slice(
      0,
      4,
    )
    const matrixFiles = PURE_SQLITE_MIGRATION_TEST_FILES.filter(
      isPureSqliteReleaseMatrixFile,
    ).slice(0, 8)
    expect(dualInMem.length).toBe(4)
    expect(dualApp.length).toBe(4)
    expect(matrixFiles.length).toBe(8)

    const units = buildShardExecutionUnits({
      selectedFiles: [...dualInMem, ...dualApp, ...matrixFiles],
      tier: 'all',
      coverage: true,
      workers: 4,
      pgWorkers: 3,
      weights: {},
      baseEnv: { AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest' },
    })

    const pgInMemUnit = units.find((u) => u.label.startsWith('shared-pg-inmemory'))
    const pgAppUnit = units.find((u) => u.label.startsWith('shared-pg-app'))
    const matrixUnits = units.filter((u) => u.label.startsWith('shared-sqlite-release-matrix'))
    expect(pgInMemUnit).toMatchObject({
      isolate: false,
      usesPg: true,
      pgSharedBatch: true,
    })
    expect(pgAppUnit).toMatchObject({
      isolate: false,
      usesPg: true,
      sharedAppPool: true,
      pgSharedBatch: true,
    })
    expect(matrixUnits).toHaveLength(4) // 8 files / batchSize 2 => 4 chunks (RFC-704 T1a)
    expect(matrixUnits.every((u) => !u.isolate && !u.usesPg && u.files.length <= 2)).toBe(true)

    // Verify deterministic prefix cleanup runs on BOTH workers=1 and workers=3 even on failure.
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc690-shard-cleanup-'))
    const fakeRepo = join(dir, 'repo')
    try {
      const subset = [...dualInMem.slice(0, 2), ...dualApp.slice(0, 2)]
      for (const rel of subset) {
        const abs = resolve(fakeRepo, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, '')
      }
      for (const workerCount of [1, 3] as const) {
        const seenPrefixes: string[] = []
        const cleanedPrefixes: string[] = []
        const res = await runBackendShard(
          {
            tier: 'all',
            current: 1,
            total: 1,
            seed: '7',
            timingsOut: join(dir, `timings-w${workerCount}.json`),
            coverage: false,
            workers: workerCount,
            pgWorkers: Math.min(2, workerCount),
          },
          fakeRepo,
          async (_cmd, _cwd, env) => {
            if (env?.AW_TEST_PG_SHARED_BATCH === '1' && env.AW_TEST_PG_SHARED_BATCH_PREFIX) {
              seenPrefixes.push(env.AW_TEST_PG_SHARED_BATCH_PREFIX)
            }
            return 1 // Simulate failure to prove finally cleanup still runs.
          },
          {
            baseEnv: {
              AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest',
            },
            provisionSlot: async () => {},
            cleanupSlot: async () => {},
            cleanupSharedBatchPrefix: async (_url, prefix) => {
              cleanedPrefixes.push(prefix)
            },
          },
        )
        expect(res.exitCode).toBe(1)
        expect(seenPrefixes.length).toBeGreaterThanOrEqual(1)
        expect([...cleanedPrefixes].sort()).toEqual([...seenPrefixes].sort())
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('T10 (P1-10): sourceManifest byte-equality shortcut reuses verified catalog and rejects any 1-byte tamper', async () => {
    const history = await loadFrozenEpoch1History()
    const versions = [...history.postgresql.versions, ...releasedPostgresqlSources]
    const chainDigest = computeOperationSourceChainDigest(history)
    const major = 17
    const fakeCatalogs: ReferenceCatalogs = {
      version: 1,
      chainDigest,
      postgresqlMajor: major,
      catalogs: versions.map((v) => ({
        postgresqlMajor: major,
        planDigest: v.plan.digest,
        schemaDigest: v.plan.digest,
        tables: [],
      })) as unknown as ReferenceCatalogs['catalogs'],
    }
    const canonicalBytes = serializeReferenceCatalogs(fakeCatalogs)
    const memoryCache = new Map<string, ReferenceCatalogs>([
      [`${chainDigest}:pg${major}`, fakeCatalogs],
    ])
    const fakeRuntime = {
      providerPool: () => ({
        unsafe: async () => [{ version: '170000' }],
      }),
      close: async () => {},
    } as never

    // Positive control: identical bytes hit the Buffer.equals fast path cleanly.
    const manifest = await loadOperationSourceManifest({
      runtime: fakeRuntime,
      sourceFingerprint: 'rfc690-source-fingerprint',
      supportedMajors: [17],
      profileRef: 'env:RFC690_SCRATCH_URL',
      cache: {
        read: async () => Buffer.from(canonicalBytes),
        writeOnce: async () => {},
      },
      memoryCache,
    })
    expect(
      manifest.sources.filter((s) => s.provider === 'postgresql').length,
    ).toBeGreaterThanOrEqual(versions.length)
    expect(
      manifest.sources.some((s) => s.provider === 'postgresql' && s.postgresqlMajor === 17),
    ).toBe(true)

    // Negative control: flipping a single byte in the 37 MiB envelope MUST NOT take the shortcut
    // and MUST be rejected with a mismatch error.
    const tampered = Buffer.from(canonicalBytes)
    const idx = tampered.indexOf('"postgresqlMajor": 17')
    expect(idx).toBeGreaterThan(0)
    tampered[idx + '"postgresqlMajor": 1'.length] = '8'.charCodeAt(0)
    await expect(
      loadOperationSourceManifest({
        runtime: fakeRuntime,
        sourceFingerprint: 'rfc690-source-fingerprint',
        supportedMajors: [17],
        profileRef: 'env:RFC690_SCRATCH_URL',
        cache: {
          read: async () => tampered,
          writeOnce: async () => {},
        },
        memoryCache,
      }),
    ).rejects.toThrow('reference catalog cache differs')

    // Source structure locks for P1-10 wiring.
    const prodManifestTest = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/rfc395-production-source-manifest.test.ts'),
      'utf8',
    )
    expect(prodManifestTest).toContain("c.source.install('head')")
    expect(prodManifestTest).toContain("c.source.install('pre-seq')")

    const q3Boundary = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/rfc395Q3PhaseBoundary.ts'),
      'utf8',
    )
    expect(q3Boundary).toContain('createQ3SharedSource')
    expect(q3Boundary).toContain('180_000')
    expect(q3Boundary).not.toContain('describeV3' + 'Providers')

    const autoUpgrade = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/rfc398AutoUpgrade.ts'),
      'utf8',
    )
    expect(autoUpgrade).toContain('resolveBackendCliCommand')
  })
})
