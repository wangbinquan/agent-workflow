// RFC-705: positive + negative contract guards covering Wave 1 (T1a–T1e), Wave 2 (T2a–T2e),
// and Wave 3 (T3a–T3b) binary slimming, full-pipeline scheduling, deep consolidation, and
// nightly fleet acceleration.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { prepareCompressedSchemaHistory, renderGenerated } from '../../../scripts/build-binary'
import {
  BACKEND_CORE_SHARDS,
  discoverBackendTests,
  filterBackendTestsByTier,
  MEMORY_HEAVY_BACKEND_TEST_FILES,
  planBackendShards,
} from '../../../scripts/ci/backend-shards'
import {
  PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES,
  SHARED_CORPUS_CLUSTER_FILES,
  SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES,
} from '../../../scripts/ci/backend-shared-pool'
import { BACKEND_TEST_META_GUARD_FILES } from '../../../scripts/ci/classify-ci-changes'
import {
  FULL_SHARED_FIXTURE_AFFINITY_GROUPS,
  partitionShardFilesIntoDurationTiers,
  planE2EShards,
  type DiscoveredE2ETest,
  type E2ETimings,
} from '../../../scripts/ci/e2e-shards'
import { discoverSharedFixtureGroups } from '../../../scripts/ci/plan-e2e-shards'
import {
  BACKEND_E2E_CONTRACT_TESTS,
  BACKEND_FRONTEND_CONTRACT_TESTS,
  BACKEND_TIMINGS_CONTRACT_TESTS,
} from '../../../scripts/ci/run-backend-frontend-contract-tests'
import {
  SQLITE_APP_CHUNK_TARGET_FILES,
  SQLITE_APP_CORPUS_MAX_CHUNKS,
} from '../../../scripts/ci/run-backend-shard'
import {
  buildPostgresqlGateUnits,
  HEAVY_GATE_UNIT_PRIORITY_THRESHOLD_MS,
  POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES,
  POSTGRESQL_GATE_SCHEMA_RESET_PAIR_FILES,
  POSTGRESQL_GATE_SHARED_BATCH_FILES,
} from '../../../scripts/ci/run-postgresql-gate'
import {
  E2E_FULL_NIGHTLY_PATH,
  resolveFullNightlyE2ESource,
  resolveNightlyBackendSource,
} from '../../../scripts/ci/workflow-source'
import {
  parseConcurrency,
  prewarmReleaseBinaries,
  runVerificationTasks,
  selectPrewarmReleases,
  type VerificationResult,
} from '../../../scripts/release-upgrade/verify'
import { runtimeShimTempPath } from '../../../scripts/release-upgrade/lib/binaries'
import {
  l1StartFiles,
  parseL1ShardSpec,
  selectL1StartShardFiles,
} from '../../../.github/scripts/release-upgrade'
import { readRegistry } from '../../../scripts/release-upgrade/lib/io'
import { resolveStubIntentControls } from '../../system-mocks/src/runtime/mode-intent'
import {
  FRONTEND_PROJECT_ORDER,
  shardWeightedSpecs,
  sortWeightedSpecs,
} from '../../frontend/tests/weightedShardLogic'
import { extractModuleDurationMs } from '../../frontend/tests/timingReporter'
import { createStagingStore } from '@/platform/persistence/migration/conversion/staging'
import { safeMigrationBundleCacheSegment } from '@/platform/persistence/migration/migrationsFolder'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import {
  readSchemaHistoryFiles,
  schemaHistoryFiles,
} from '@/platform/persistence/schema/history/artifacts'
import { runTestGit } from './helpers/testGit'
import {
  analyzeSqliteAppBatchPurity,
  analyzeSqliteLoopbackHttpBatchPurity,
  makeBackendImportResolver,
  usesPostgresqlTransitively,
} from './helpers/backendBatchPurityAnalyzer'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const SELF_PATH = 'packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts'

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

describe('RFC-705 Wave 1: binary slimming, macOS stability, Vitest/E2E/Core/PG scheduling', () => {
  test('T1a: gzip-compressed schema-history/epoch2 matches raw disk byte-for-byte, fails closed on 1-byte tamper, and exports SQLITE_MIGRATION_BUNDLE_DIGEST', () => {
    const historyDir = resolve(REPO_ROOT, 'packages/backend/db/schema-history/epoch2')
    const rawFiles = schemaHistoryFiles(historyDir)
    const rawHistory = readSchemaHistoryFiles(rawFiles)
    expect(rawHistory.length).toBeGreaterThan(0)

    const scratch = mkdtempSync(join(tmpdir(), 'rfc705-gz-history-'))
    try {
      const prepared = prepareCompressedSchemaHistory(scratch, historyDir)
      expect(prepared.fileCount).toBe(Object.keys(rawFiles).length)
      expect(prepared.compressedBytes).toBeLessThan(prepared.rawBytes * 0.2)

      const compressedMap: Record<string, string> = {}
      for (const rel of Object.keys(rawFiles)) {
        const gzPath = join(scratch, `${rel}.gz`)
        const gzBytes = readFileSync(gzPath)
        // Deterministic Unix OS byte (0x03) across Linux/macOS/Windows.
        expect(gzBytes[0]).toBe(0x1f)
        expect(gzBytes[1]).toBe(0x8b)
        expect(gzBytes[9]).toBe(0x03)
        expect(gunzipSync(gzBytes).toString('utf8')).toBe(readFileSync(rawFiles[rel]!, 'utf8'))
        compressedMap[rel] = gzPath
      }

      const compressedHistory = readSchemaHistoryFiles(compressedMap)
      expect(canonicalSchemaJson(compressedHistory)).toBe(canonicalSchemaJson(rawHistory))

      // Negative control: 1-byte tamper in compressed artifact must fail closed.
      const firstRel = Object.keys(compressedMap)[0]!
      const tamperedPath = join(scratch, 'tampered.json.gz')
      const validBytes = Buffer.from(readFileSync(compressedMap[firstRel]!))
      validBytes[validBytes.length - 1] = validBytes[validBytes.length - 1]! ^ 0xff
      writeFileSync(tamperedPath, validBytes)
      expect(() => readSchemaHistoryFiles({ ...compressedMap, [firstRel]: tamperedPath })).toThrow()

      // renderGenerated exports non-empty SQLITE_MIGRATION_BUNDLE_DIGEST and supports compressed dir.
      const generated = renderGenerated('// launcher', '// cred', {
        includeFrontend: false,
        compressedSchemaHistoryDir: scratch,
      }).contents
      expect(generated).toMatch(
        /export const SQLITE_MIGRATION_BUNDLE_DIGEST = "sha256:[a-f0-9]{64}"/,
      )
      expect(generated).toContain('.json.gz')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 30_000)

  test('T1b: macOS 3-core E2E throttling and ci-work.yml strict prod-and-e2e vs e2e-only binary cache isolation', () => {
    expect(readRepoFile('e2e/rfc396-graph-care-repair.spec.ts')).toContain(
      "process.platform === 'linux' ? '250' : '500'",
    )
    for (const file of [
      'e2e/runtime-scenario-matrix.spec.ts',
      'e2e/runtime-scenario-matrix-claude.spec.ts',
    ]) {
      expect(readRepoFile(file)).toContain("process.platform === 'darwin' ? 3 : 5")
    }
    expect(readRepoFile('e2e/helpers/rfc294WebhookRuntimeFailures.ts')).toContain(
      "process.platform === 'darwin'",
    )

    const ciWork = readRepoFile('.github/workflows/ci-work.yml')
    expect(ciWork).toContain('e2e-daemon-bin-v1-')
    expect(ciWork).toContain('prod-and-e2e-bin-v1-')
    interface CachingWorkflow {
      jobs: Record<
        string,
        { steps?: Array<{ name?: string; if?: string; with?: Record<string, string> }> }
      >
    }
    const doc = parseYaml(ciWork) as CachingWorkflow
    // RFC-742: macOS builds in its own workflow, where one output of `decide` says the same thing.
    const macosDoc = parseYaml(readRepoFile('.github/workflows/e2e-macos.yml')) as CachingWorkflow
    const inMainCi = '!inputs.run_backend_full && !inputs.run_frontend_full && inputs.run_e2e'
    for (const [workflow, jobName, e2eOnly] of [
      [doc, 'build-binary', inMainCi],
      [doc, 'build-binary-windows', inMainCi],
      [macosDoc, 'e2e-macos', "needs.decide.outputs.e2e_only == 'true'"],
    ] as const) {
      const steps = workflow.jobs[jobName]?.steps ?? []
      const e2eOnlyCache = steps.find((s) => s.with?.key?.startsWith('e2e-daemon-bin-v1-'))
      const prodAndE2eCache = steps.find((s) => s.with?.key?.startsWith('prod-and-e2e-bin-v1-'))
      expect(e2eOnlyCache?.if, `${jobName} e2e-only cache must be gated on E2E_ONLY`).toBe(
        `\${{ ${e2eOnly} }}`,
      )
      expect(prodAndE2eCache?.if, `${jobName} prod-and-e2e cache must be gated on !E2E_ONLY`).toBe(
        `\${{ !(${e2eOnly}) }}`,
      )
    }
  })

  test('T1c: Vitest sortWeightedSpecs project-contiguity & string[] compat, stratified LPT, timingReporter, and cache sharding', () => {
    expect(FRONTEND_PROJECT_ORDER).toEqual([
      'dom-isolated',
      'node-isolated',
      'dom-shared',
      'source-guards',
    ])
    // Disabled shuffle returns null.
    expect(sortWeightedSpecs(['a', 'b'], { shuffle: false, seed: 42 })).toBeNull()
    // Plain string[] fallback remains compatible with RFC-635.
    const strSorted = sortWeightedSpecs(['a', 'b', 'c', 'd'], { shuffle: true, seed: 7 })
    expect(strSorted).not.toBeNull()
    expect([...strSorted!].sort()).toEqual(['a', 'b', 'c', 'd'])

    // Vitest SpecLike objects stay grouped by project in FRONTEND_PROJECT_ORDER.
    const specs = [
      { moduleId: '/repo/tests/s1.test.ts', project: { name: 'source-guards' } },
      { moduleId: '/repo/tests/d1.test.tsx', project: { name: 'dom-shared' } },
      { moduleId: '/repo/tests/i1.test.tsx', project: { name: 'dom-isolated' } },
      { moduleId: '/repo/tests/s2.test.ts', project: { name: 'source-guards' } },
      { moduleId: '/repo/tests/d2.test.tsx', project: { name: 'dom-shared' } },
      { moduleId: '/repo/tests/i2.test.tsx', project: { name: 'dom-isolated' } },
      { moduleId: '/repo/tests/n1.test.ts', project: { name: 'node-isolated' } },
    ]
    const ordered = sortWeightedSpecs(specs, { shuffle: true, seed: 123 })!
    const projectSeq = ordered.map((s) => s.project.name)
    // Verify each project appears as one contiguous run in FRONTEND_PROJECT_ORDER.
    const dedupedProjects = projectSeq.filter((p, idx) => idx === 0 || projectSeq[idx - 1] !== p)
    expect(dedupedProjects).toEqual([
      'dom-isolated',
      'node-isolated',
      'dom-shared',
      'source-guards',
    ])

    // Stratified LPT balances each project across 2 shards.
    const shard1 = shardWeightedSpecs(specs, '/repo', { index: 1, count: 2 })
    const shard2 = shardWeightedSpecs(specs, '/repo', { index: 2, count: 2 })
    expect(shard1.length + shard2.length).toBe(specs.length)
    expect(shard1.filter((s) => s.project.name === 'dom-isolated')).toHaveLength(1)
    expect(shard2.filter((s) => s.project.name === 'dom-isolated')).toHaveLength(1)

    // timingReporter sums prepare+collect+setup+duration and excludes environmentSetupDuration.
    const modDuration = extractModuleDurationMs({
      duration: 120,
      collectDuration: 30,
      setupDuration: 15,
      prepareDuration: 25,
      environmentSetupDuration: 2_500,
    } as never)
    expect(modDuration).toBe(190)
    expect(extractModuleDurationMs(undefined)).toBe(1)

    const ciWork = readRepoFile('.github/workflows/ci-work.yml')
    expect(ciWork).toContain('-s${{ matrix.shard }}of2')
    expect(ciWork).toContain('actions/cache/restore@v6')
  })

  test('T1d: E2E pr-full/nightly-full shared-fixture affinity and single-tier fixture aggregation', () => {
    const intentGroup = FULL_SHARED_FIXTURE_AFFINITY_GROUPS.find((g) =>
      g.includes('e2e/intent-builder-workflow.spec.ts'),
    )
    expect(intentGroup).toBeDefined()
    expect(intentGroup).toContain('e2e/intent-apply-mode.spec.ts')
    expect(intentGroup).toContain('e2e/rfc319-intent-draft-and-commit.spec.ts')

    // All 5 intent specs land on the same shard in a 4-shard pr-full plan.
    const tests: DiscoveredE2ETest[] = [
      ...intentGroup!.map((file, i) => ({
        id: `intent-${i}`,
        file,
        expectedStatus: 'passed',
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `other-${i}`,
        file: `e2e/other-${i}.spec.ts`,
        expectedStatus: 'passed',
      })),
    ]
    const emptyTimings: E2ETimings = {
      version: 1,
      defaultMs: 20_000,
      platforms: { linux: {}, macos: {}, windows: {} },
    }
    const plan = planE2EShards(tests, emptyTimings, 'linux', 1, 4, 'a'.repeat(40), 'pr-full')
    const shardIndices = new Set(
      intentGroup!.map((file) => plan.assignments.findIndex((a) => a.includes(file))),
    )
    expect(shardIndices.size).toBe(1)

    // Without fixtureGroups, multi-tier split is preserved; with fixtureGroups, group stays in 1 tier.
    const tierTimings: E2ETimings = {
      version: 1,
      defaultMs: 10_000,
      platforms: {
        linux: {
          'e2e/intent-apply-mode.spec.ts': 70_000,
          'e2e/intent-builder-workflow.spec.ts': 5_000,
          'e2e/standalone-fast.spec.ts': 5_000,
        },
        macos: {},
        windows: {},
      },
    }
    const shardFiles = [
      'e2e/intent-apply-mode.spec.ts',
      'e2e/intent-builder-workflow.spec.ts',
      'e2e/standalone-fast.spec.ts',
    ]
    const withoutGroups = partitionShardFilesIntoDurationTiers(shardFiles, tierTimings, 'linux')
    expect(withoutGroups.length).toBe(2)
    const withGroups = partitionShardFilesIntoDurationTiers(
      shardFiles,
      tierTimings,
      'linux',
      'chromium',
      {
        fixtureGroups: [['e2e/intent-apply-mode.spec.ts', 'e2e/intent-builder-workflow.spec.ts']],
      },
    )
    const intentTier = withGroups.find((t) => t.files.includes('e2e/intent-apply-mode.spec.ts'))
    expect(intentTier?.files).toContain('e2e/intent-builder-workflow.spec.ts')

    const discovered = discoverSharedFixtureGroups(REPO_ROOT, [...intentGroup!])
    expect(discovered).toHaveLength(1)
    expect(discovered[0]).toEqual([...intentGroup!].sort((a, b) => a.localeCompare(b)))
  })

  test('T1e: MEMORY_HEAVY unpinned from Shard 2, appCorpus cap=2, depcheck cache, and PG gate dualEngine Pair (a) + Pair (b)', () => {
    expect(SQLITE_APP_CORPUS_MAX_CHUNKS).toBe(2)
    expect(SQLITE_APP_CHUNK_TARGET_FILES).toBe(55)
    expect(HEAVY_GATE_UNIT_PRIORITY_THRESHOLD_MS).toBe(20_000)
    expect(POSTGRESQL_GATE_SHARED_BATCH_FILES).toHaveLength(7)
    expect(POSTGRESQL_GATE_SCHEMA_RESET_PAIR_FILES).toEqual([
      'packages/backend/tests/rfc357-postgresql-page.integration.test.ts',
      'packages/backend/tests/rfc359-engine-capabilities.test.ts',
    ])

    const memoryHeavySet = new Set<string>(MEMORY_HEAVY_BACKEND_TEST_FILES)
    const coreFiles = filterBackendTestsByTier(discoverBackendTests(REPO_ROOT), 'core')
    const corePlan = planBackendShards(coreFiles, {}, 'core', 1, BACKEND_CORE_SHARDS)
    for (const file of SHARED_CORPUS_CLUSTER_FILES) {
      if (coreFiles.includes(file) && !memoryHeavySet.has(file)) {
        expect(corePlan.assignments[1]).toContain(file)
      }
    }

    // PG gate preserves dual-engine Pair (a) without setting AW_TEST_PROVIDERS=postgresql.
    const gateUnits = buildPostgresqlGateUnits(
      [
        ...POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES,
        ...POSTGRESQL_GATE_SCHEMA_RESET_PAIR_FILES,
        'packages/backend/tests/tasks.test.ts',
      ],
      {
        'packages/backend/tests/tasks.test.ts': 40_000,
      },
    )
    expect(gateUnits[0]?.kind === 'single' ? gateUnits[0].file : null).toBe(
      'packages/backend/tests/tasks.test.ts',
    )
    const dualUnit = gateUnits.find((u) => u.kind === 'batch' && u.dualEngine === true)
    expect(dualUnit?.kind === 'batch' ? dualUnit.files : null).toEqual([
      ...POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES,
    ])
    expect(dualUnit?.kind === 'batch' ? dualUnit.sharedBatch : null).toBe(false)
    const resetPairUnit = gateUnits.find(
      (u) =>
        u.kind === 'batch' &&
        u.files.length === 2 &&
        u.files.includes(POSTGRESQL_GATE_SCHEMA_RESET_PAIR_FILES[0]) &&
        u.files.includes(POSTGRESQL_GATE_SCHEMA_RESET_PAIR_FILES[1]),
    )
    expect(resetPairUnit?.kind === 'batch' ? resetPairUnit.dualEngine : null).toBe(false)
    expect(resetPairUnit?.kind === 'batch' ? resetPairUnit.sharedBatch : null).toBe(false)

    expect(readRepoFile('scripts/depcheck.ts')).toContain('--cache-strategy')
    expect(readRepoFile('.github/workflows/ci-work.yml')).toContain(
      'node_modules/.cache/dependency-cruiser',
    )
  })
})

describe('RFC-705 Wave 2: migration speedups, pools, core guards/goldens, E2E & frontend consolidation', () => {
  test('T2a: staging PRAGMA preserves SAVEPOINT rollback, migrationsFolder NTFS-safe digest, and Q3/rfc602 contracts', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'rfc705-staging-'))
    const store = createStagingStore(scratch)
    try {
      store.put({
        table: 'agents',
        phase: 'current',
        encodedKey: 'mk1:k1',
        key: [{ type: 'text', value: 'a1' }],
        values: { id: 'a1' },
        canonical: {
          key: [{ type: 'text', value: 'a1' }],
          values: [{ type: 'text', value: 'a1' }],
        },
      })
      expect(store.count('agents')).toBe(1)
      expect(store.peakBytes).toBeGreaterThan(0)
      // Negative: invalid rewrite rolls back atomically via SAVEPOINT.
      const settlement = {
        taskId: 't1',
        cause: 'unprovable-records' as const,
        columns: {},
      }
      expect(() =>
        store.rewrite([
          {
            table: 'agents',
            phase: 'current',
            key: 'mk1:k1',
            values: { id: 'a1-updated' },
            settlement,
          },
          {
            table: 'agents',
            phase: 'current',
            key: 'mk1:missing-key',
            values: { id: 'missing' },
            settlement,
          },
        ]),
      ).toThrow()
      expect(store.get('agents', 'mk1:k1')?.values.id).toBe('a1')
    } finally {
      store.close()
      rmSync(scratch, { recursive: true, force: true })
    }

    const hex = 'a'.repeat(64)
    expect(safeMigrationBundleCacheSegment(`sha256:${hex}`)).toBe(hex)
    expect(safeMigrationBundleCacheSegment(hex)).toBe(hex)
    expect(safeMigrationBundleCacheSegment('sha256:not-valid')).toBeNull()
    expect(safeMigrationBundleCacheSegment('../escape')).toBeNull()
    expect(
      readRepoFile('packages/backend/src/platform/persistence/migration/migrationsFolder.ts'),
    ).toContain('opts.force !== true')
    expect(
      readRepoFile('packages/backend/src/platform/persistence/migration/supportedSources.ts'),
    ).toContain('export async function compileEpoch1PostgresqlCatalogSequence')
    expect(
      readRepoFile('packages/backend/tests/rfc602-code-history-index-upgrade.test.ts'),
    ).toContain('describeR2Providers(')
  })

  test('T2b/T2c/T2d: pure-SQLite migration & loopback pools, testGit guard, and core O(N^2) guard/golden contracts', async () => {
    expect(PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(60)
    expect(SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(3)
    expect(SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES).not.toContain(
      'packages/backend/tests/rfc210-alternates.test.ts',
    )
    expect(SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES).not.toContain(
      'packages/backend/tests/dev-reload.test.ts',
    )
    const resolver = makeBackendImportResolver(REPO_ROOT)
    const pgCache = new Map<string, boolean>()
    for (const file of SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES) {
      expect(
        usesPostgresqlTransitively(file, readRepoFile, resolver, pgCache),
        `${file} must have zero transitive PG dependency`,
      ).toBe(false)
    }

    // Fail-closed AST purity negative controls (P1-1 / P1-2):
    // 1. SQLITE_APP directly bans runTestGit and runTestGitStatus via banned-sym / banned-call.
    const appGitLeak = analyzeSqliteAppBatchPurity(
      'packages/backend/tests/__synthetic-app-git-leak.test.ts',
      "import { runTestGit, runTestGitStatus } from './helpers/testGit'\nvoid runTestGit(['status'], 1000)\nvoid runTestGitStatus(['status'], 1000)\n",
      () => null,
    )
    expect(appGitLeak.violations).toContain('banned-sym:runTestGit')
    expect(appGitLeak.violations).toContain('banned-sym:runTestGitStatus')
    expect(appGitLeak.violations).toContain('banned-call:runTestGit')
    expect(appGitLeak.violations).toContain('banned-call:runTestGitStatus')

    // 2. Loopback Bun.serve rejects shorthand, identifier, computed, and non-zero ports fail-closed.
    const checkLoopbackServe = (serveExpr: string) =>
      analyzeSqliteLoopbackHttpBatchPurity(
        'packages/backend/tests/__synthetic-loopback.test.ts',
        `const port = 0\nconst FIXED_PORT = 4321\nconst server = Bun.serve(${serveExpr})\nserver.stop(true)\n`,
        () => null,
      )
    expect(
      checkLoopbackServe("{ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }")
        .violations,
    ).toEqual([])
    expect(
      checkLoopbackServe("{ hostname: 'localhost', port: '0', fetch: () => new Response() }")
        .violations,
    ).toEqual([])
    expect(
      checkLoopbackServe("{ hostname: '127.0.0.1', port, fetch: () => new Response() }").violations,
    ).toContain('loopback-http:non-loopback-or-fixed-port-serve')
    expect(
      checkLoopbackServe("{ hostname: '127.0.0.1', port: FIXED_PORT, fetch: () => new Response() }")
        .violations,
    ).toContain('loopback-http:non-loopback-or-fixed-port-serve')
    expect(
      checkLoopbackServe("{ hostname: '127.0.0.1', port: 3000 + 1, fetch: () => new Response() }")
        .violations,
    ).toContain('loopback-http:non-loopback-or-fixed-port-serve')
    expect(
      checkLoopbackServe("{ hostname: '127.0.0.1', port: 8080, fetch: () => new Response() }")
        .violations,
    ).toContain('loopback-http:non-loopback-or-fixed-port-serve')

    // testGit helper rejects global/system mutations fail-closed.
    await expect(runTestGit(['config', '--global', 'user.name', 'bad'], 5_000)).rejects.toThrow()
    await expect(runTestGit(['config', '--system', 'user.name', 'bad'], 5_000)).rejects.toThrow()

    expect(
      readRepoFile(
        'packages/backend/tests/architecture/rfc425-execution-authority-deployment.test.ts',
      ),
    ).toContain('\\u')
    expect(readRepoFile('packages/backend/tests/helpers/model/directReads.ts')).toContain(
      'RAW_SQL_METHOD_NAMES',
    )
    expect(readRepoFile('packages/backend/tests/helpers/workgroupTaskRoomGoldens.ts')).toContain(
      'buildNonEmptyTablesProbeSql',
    )
    expect(readRepoFile('packages/backend/tests/helpers/goldenDbSnapshot.ts')).toContain(
      'buildNonEmptyTablesProbeSql',
    )
  })

  test('T2e: mode-intent inline controls + env fallback, shared-intent-fixture isolation, and frontend domIsolatedFiles in [18, 30]', () => {
    expect(
      resolveStubIntentControls(
        'hello <!-- stub-variant:workflow --> <!-- stub-layout:nested-cycle -->',
        '',
        {},
      ),
    ).toEqual({
      variant: 'workflow',
      layoutFixture: 'nested-cycle',
      mountRequests: false,
    })
    expect(
      resolveStubIntentControls('', '### turn 1\nrework <!-- stub-variant:update -->', {}),
    ).toEqual({
      variant: 'update',
      layoutFixture: undefined,
      mountRequests: false,
    })
    expect(
      resolveStubIntentControls(
        '<!-- stub-variant:questions --> <!-- stub-mount-requests:1 -->',
        '',
        {},
      ),
    ).toEqual({
      variant: 'questions',
      layoutFixture: undefined,
      mountRequests: true,
    })
    // Fallback to env when markers absent.
    expect(
      resolveStubIntentControls('plain message', '', {
        STUB_INTENT_VARIANT: 'workflow',
        STUB_INTENT_LAYOUT_FIXTURE: 'overlap',
        STUB_INTENT_MOUNT_REQUESTS: '1',
      }),
    ).toEqual({
      variant: 'workflow',
      layoutFixture: 'overlap',
      mountRequests: true,
    })

    expect(existsSync(resolve(REPO_ROOT, 'e2e/shared-intent-fixture.ts'))).toBe(true)
    expect(readRepoFile('e2e/rfc354-nested-frames-ui.spec.ts')).not.toContain(
      'shared-intent-fixture',
    )
    expect(readRepoFile('e2e/oidc-provisioning-refusals.spec.ts')).not.toContain(
      'shared-basic-fixture',
    )

    const domIsolated = parseFrontendVitestArray('domIsolatedFiles')
    expect(domIsolated.length).toBeGreaterThanOrEqual(18)
    expect(domIsolated.length).toBeLessThanOrEqual(30)
    expect(domIsolated).toContain('tests/test-harness-isolation.test.ts')
    expect(domIsolated).toContain('tests/unexpected-network-guard.test.ts')
  })
})

describe('RFC-705 Wave 3 & T4: release-upgrade-nightly, nightly DAG/timings, and ledger registration', () => {
  test('T3a: verify.ts concurrency & deterministic ordering, pre-warm filtering, and release-upgrade-nightly contracts', async () => {
    expect(parseConcurrency(undefined)).toBe(1)
    expect(parseConcurrency('2')).toBe(2)
    expect(() => parseConcurrency('0')).toThrow()
    expect(() => parseConcurrency('abc')).toThrow()

    // Faster index-1 finishes before slower index-0; final results keep exact [0, 1] order.
    const observedOrder: string[] = []
    const results = await runVerificationTasks(
      [
        { tag: 'v0.19.0', delayMs: 40 },
        { tag: 'v0.19.1', delayMs: 5 },
      ],
      2,
      async (task) => {
        await new Promise((r) => setTimeout(r, task.delayMs))
        observedOrder.push(task.tag)
        return {
          tag: task.tag,
          variant: 'sqlite',
          status: 'passed',
          oldHomeSeeded: true,
          candidateStarted: true,
          assertions: [],
          durationMs: task.delayMs,
        } satisfies VerificationResult
      },
    )
    expect(observedOrder).toEqual(['v0.19.1', 'v0.19.0'])
    expect(results.map((r) => r.tag)).toEqual(['v0.19.0', 'v0.19.1'])

    const registry = readRegistry()
    const unsupported = registry.releases.find((r) => r.l2.unsupported)
    const supported = registry.releases.find((r) => !r.l2.unsupported && r.epoch2)
    expect(supported).toBeDefined()
    const prewarm = selectPrewarmReleases([
      ...(unsupported ? [{ release: unsupported, variant: 'sqlite' as const, chain: [] }] : []),
      { release: supported!, variant: 'sqlite' as const, chain: [] },
    ])
    expect(prewarm.map((r) => r.tag)).toEqual([supported!.tag])

    expect(parseL1ShardSpec('3/4')).toEqual({ shard: 3, shards: 4 })
    const allL1 = l1StartFiles(registry)
    const allSlices = [1, 2, 3, 4].flatMap((s) => selectL1StartShardFiles(allL1, s, 4))
    expect(allSlices.sort()).toEqual([...allL1].sort())

    const ruYml = readRepoFile('.github/workflows/release-upgrade-nightly.yml')
    expect(ruYml).toContain('op-source-catalogs-v2-${{ runner.os }}-pg16-')
    expect(ruYml).toContain('--mount type=tmpfs,destination=/var/lib/postgresql/data')
    expect(ruYml).toContain('--concurrency 2')

    // `cond && x || y` picks x only when x is truthy. The number 0 is falsy in a GitHub expression,
    // so `cond && 0 || 1` is always 1 and the checkout stays shallow: no tags, so releases without
    // a published asset cannot be built from their tag. The non-empty string '0' is truthy.
    const ruJobs = (
      parseYaml(ruYml) as {
        jobs: Record<string, { steps: { uses?: string; with?: Record<string, unknown> }[] }>
      }
    ).jobs
    const fetchDepths = (job: string) =>
      ruJobs[job]!.steps.filter((s) => s.uses?.startsWith('actions/checkout@')).map(
        (s) => s.with?.['fetch-depth'],
      )
    expect(fetchDepths('candidate')).toEqual(["${{ inputs.negative_control && '0' || '1' }}"])
    expect(fetchDepths('verify')).toEqual([
      "${{ matrix.os == 'windows-latest' && !inputs.negative_control && '0' || '1' }}",
    ])
    const workflowDir = resolve(REPO_ROOT, '.github/workflows')
    const workflowFiles = readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name))
    expect(workflowFiles).toContain('release-upgrade-nightly.yml')
    expect(
      workflowFiles.filter((name) =>
        /&&\s*0\s*\|\|/.test(readFileSync(join(workflowDir, name), 'utf8')),
      ),
    ).toEqual([])

    expect(readRepoFile('scripts/release-upgrade/lib/binaries.ts')).toContain(
      'renameSync(tmpPath, path)',
    )
    // P0-1: Windows runtime shim temp path keeps `.exe` at the very end so `bun build --compile`
    // does not silently emit `<tmpPath>.exe` and crash `renameSync`.
    expect(runtimeShimTempPath('/cache/opencode', 123, 'tok')).toBe('/cache/opencode.123.tok.tmp')
    expect(runtimeShimTempPath('C:\\cache\\opencode.exe', 123, 'tok')).toBe(
      'C:\\cache\\opencode.123.tok.tmp.exe',
    )

    // P1-3: Partial pre-warm failure isolates the broken release without aborting sibling releases.
    const supportedTwo = registry.releases.filter((r) => !r.l2.unsupported).slice(0, 2)
    expect(supportedTwo).toHaveLength(2)
    const warmedTags: string[] = []
    const warnings: string[] = []
    const prewarmOutcome = await prewarmReleaseBinaries(
      supportedTwo,
      async () => '/tmp/shim',
      async (rel) => {
        if (rel.tag === supportedTwo[0]!.tag) throw new Error('simulated download 503')
        warmedTags.push(rel.tag)
      },
      (msg) => warnings.push(msg),
    )
    expect(prewarmOutcome.shimOk).toBe(true)
    expect(prewarmOutcome.failedTags).toEqual([supportedTwo[0]!.tag])
    expect(warmedTags).toEqual([supportedTwo[1]!.tag])
    expect(warnings).toHaveLength(1)
  })

  test('T3b & T4: nightly DAG/timings wiring and RFC-705 contract suite registration across all CI ledgers', () => {
    const fullNightly = resolveFullNightlyE2ESource(readRepoFile)
    expect(fullNightly.path).toBe(E2E_FULL_NIGHTLY_PATH)
    expect(fullNightly.workflow).toContain('e2e-shard-plan.json')
    expect(fullNightly.workflow).toContain('e2e-timings.json')

    const backendNightly = resolveNightlyBackendSource(readRepoFile)
    expect(backendNightly.workflow).toContain('build-cli:')
    expect(backendNightly.workflow).toContain('backend-cli-binary-ubuntu-latest')

    expect(readRepoFile('.github/workflows/backend-macos-nightly.yml')).toContain(
      'backend-cli-binary-macos-latest',
    )
    expect(readRepoFile('.github/workflows/ci-timings.yml')).toContain('--source=e2e-full-nightly')
    expect(readRepoFile('.github/workflows/e2e-webkit-nightly.yml')).toContain('LD_LIBRARY_PATH=')
    expect(readRepoFile('.github/workflows/git-protocols-e2e.yml')).toContain('seed-gitea.sh')

    expect(BACKEND_TEST_META_GUARD_FILES).toContain(SELF_PATH)
    expect(BACKEND_FRONTEND_CONTRACT_TESTS).toContain(SELF_PATH)
    expect(BACKEND_E2E_CONTRACT_TESTS).toContain(SELF_PATH)
    expect(BACKEND_TIMINGS_CONTRACT_TESTS).toContain(SELF_PATH)
  })
})
