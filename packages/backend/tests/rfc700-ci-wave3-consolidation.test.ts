// RFC-700: comprehensive positive + negative contract guards for all 3 waves (10 items:
// T1a–T1d scheduling & nightly, T2a–T2c migration/release-matrix/E2E consolidation,
// T3a–T3c Core tail pooling, hotspot optimization, and frontend shared source corpus).
// RFC-749: the release-upgrade nightly runs three releases instead of all, so two Linux jobs replace
// sixteen, and the L1 proofs that only applied to releases up to v0.18.19 are gone with their runs.
import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import {
  BACKEND_FULL_SHARDS,
  BACKEND_MIGRATION_SHARDS,
  discoverBackendTests,
  filterBackendTestsByTier,
  loadBackendTimingWeights,
  planBackendShards,
  TEST_BACKEND_POSTGRESQL_FILES,
} from '../../../scripts/ci/backend-shards'
import {
  isKnownPureSqliteBackendTest,
  MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES,
  MIGRATION_PG_V2_V3_BATCH_POOL_FILES,
  SHARED_BATCH_POOL_FILES,
  SHARED_CORPUS_CLUSTER_FILES,
  SQLITE_APP_BATCH_POOL_FILES,
  SQLITE_GIT_HTTP_BATCH_POOL_FILES,
  SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES,
  SQLITE_INMEMORY_BATCH_POOL_FILES,
  SQLITE_MIGRATION_BATCH_POOL_FILES,
} from '../../../scripts/ci/backend-shared-pool'
import { BACKEND_TEST_META_GUARD_FILES } from '../../../scripts/ci/classify-ci-changes'
import {
  assertE2ERuntimeSelection,
  filterE2EDiscoveryByTier,
  parseE2EDiscovery,
  parseE2ETier,
  partitionShardFilesIntoDurationTiers,
  planE2EShards,
  type DiscoveredE2ETest,
  type E2ETimings,
} from '../../../scripts/ci/e2e-shards'
import {
  BACKEND_E2E_CONTRACT_TESTS,
  BACKEND_FRONTEND_CONTRACT_TESTS,
  BACKEND_TIMINGS_CONTRACT_TESTS,
} from '../../../scripts/ci/run-backend-frontend-contract-tests'
import {
  buildShardExecutionUnits,
  isHighMemoryExecutionUnit,
  MEMORY_HEAVY_BACKEND_TEST_FILES,
  SHARED_PG_MIGRATION_EACH_PROVIDER_BATCH_TARGET_FILES,
  SHARED_PG_MIGRATION_V2_V3_BATCH_TARGET_FILES,
  SHARED_READONLY_CORPUS_MAX_CHUNKS,
  SHARED_READONLY_CORPUS_TARGET_FILES,
  SHARED_READONLY_REGULAR_TARGET_FILES,
  SHARED_SQLITE_GIT_SUBPROCESS_BATCH_TARGET_FILES,
  SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES,
  splitMemoryHeavyUnits,
  splitReadOnlyClusteredChunks,
} from '../../../scripts/ci/run-backend-shard'
import {
  assignNightlyShards,
  DEFAULT_NIGHTLY_SHARD_COUNT,
  releasesToRun,
  type ReleaseRegistry,
} from '../../../scripts/release-upgrade/lib/model'
import {
  l1StartFiles,
  nightlyMatrix,
  orderL1StartFiles,
} from '../../../.github/scripts/release-upgrade'
import { createLogger } from '@/platform/logging/logger'
import {
  readFixtureCacheReferenceCatalogs,
  serializeReferenceCatalogs,
  type FixtureReferenceCatalogCacheEntry,
  type ReferenceCatalogs,
} from '@/platform/persistence/migration/freeze/sourceManifest'
import type { ProjectionStore } from '@/modules/run-observability/application/projection/ports'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import {
  analyzeMigrationPgEachProviderBatchPurity,
  analyzeMigrationPgV2V3BatchPurity,
  analyzeSharedBatchPurity,
  analyzeSqliteGitSubprocessBatchPurity,
  makeBackendImportResolver,
  MUTABLE_SINGLETON_FILES,
  MUTABLE_SINGLETON_HAND_FILES,
  readCachedRepoFile,
  usesPostgresqlTransitively,
} from './helpers/backendBatchPurityAnalyzer'
import { fakeProcessSources, taskUnit } from './helpers/processMetricsFakes'
import { readOracle } from './helpers/releaseUpgrade/oracle'
import { mintOrderHits } from './helpers/rfc629SharedProgramRules'
import { T0 } from './helpers/rfc633ProjectionFixtures'
import { schemaFixtureDb } from './helpers/schemaFixture'
import { withScopedEnv } from './helpers/scopedEnv'
import {
  getActiveWithScopedLoggerDepth,
  restoreAllUseScopedLoggers,
  withScopedLogger,
} from './helpers/scopedLogger'
import { oracleEngines } from './helpers/statisticsOracle'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const SELF_PATH = 'packages/backend/tests/rfc700-ci-wave3-consolidation.test.ts'

const RFC700_SHARED_CLARIFY_SPECS = [
  'e2e/human-gate-access.spec.ts',
  'e2e/centralized-answer-pane.spec.ts',
  'e2e/clarify-answer-type-matrix.spec.ts',
  'e2e/clarify-collab-draft.spec.ts',
  'e2e/clarify-control-channel.spec.ts',
  'e2e/clarify-cross-channel-lock.spec.ts',
  'e2e/clarify-detail-states.spec.ts',
  'e2e/clarify-inbox-list.spec.ts',
  'e2e/clarify-realtime-collab.spec.ts',
  'e2e/clarify-round-sealed-readonly.spec.ts',
  'e2e/clarify-stop-controls.spec.ts',
  'e2e/clarify-unsaved-draft-guard.spec.ts',
  'e2e/home-inbox-preview.spec.ts',
  'e2e/task-detail-human-gate-entry.spec.ts',
  'e2e/task-question-reassign.spec.ts',
  'e2e/task-questions-board.spec.ts',
  'e2e/task-questions-board-ui.spec.ts',
] as const

const RFC700_ISOLATED_EMPTY_DB_E2E_SPECS = [
  'e2e/rfc319-memory-panels.spec.ts',
  'e2e/rfc319-repos-list-and-import.spec.ts',
  'e2e/rfc319-repo-groups-and-hosts.spec.ts',
  'e2e/rfc319-agent-and-resource-config.spec.ts',
  'e2e/rfc319-ui-primitives-a11y.spec.ts',
] as const

const RFC700_MIGRATED_FRONTEND_DOM_SHARED_FILES = [
  'tests/language-switch.test.tsx',
  'tests/memory-panels-async-state.test.tsx',
  'tests/rfc213-restore-ui.test.tsx',
  'tests/rfc218-agent-port-launch.test.tsx',
  'tests/rfc253-script-snippet-inspector.test.tsx',
  'tests/rfc257-webhook-endpoint-card.test.tsx',
  'tests/rfc267-script-editor-fullscreen.test.tsx',
  'tests/rfc269-code-host-inspector.test.tsx',
  'tests/rfc270-privileged-inspector.test.tsx',
  'tests/rfc396-manual-acceptance-current-candidate.test.tsx',
  'tests/scheduled-detail-edit-config.test.tsx',
  'tests/scheduled-detail-style.test.tsx',
  'tests/scheduled-run-now.test.tsx',
  'tests/settings-restore-backup.test.tsx',
  'tests/task-markdown-preview-route.test.tsx',
  'tests/tasks-new-wizard.test.tsx',
  'tests/use-apply-language.test.tsx',
  'tests/workflow-node-picker-late-agent-list.test.tsx',
  'tests/worktree-files-preview-md.test.tsx',
] as const

const RFC700_PURE_NODE_SOURCE_GUARD_FILES = [
  'tests/connect-drop-hint.test.ts',
  'tests/launch-repo-source.test.ts',
  'tests/launch-task-name-submit-paths.test.ts',
  'tests/launch-upload-form-data.test.ts',
  'tests/rfc266-concurrency-settings.test.ts',
  'tests/rfc374-node-run-order.test.ts',
  'tests/usetasksync-wg-frames.test.ts',
  'tests/workgroup-launch-body.test.ts',
] as const

function extractStringArrayConst(sourcePath: string, constName: string): string[] {
  const sf = ts.createSourceFile(
    sourcePath,
    readFileSync(sourcePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const out: string[] = []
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
          out.push(el.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

describe('RFC-700 Wave 1 — Scheduling & Nightly (T1a–T1d)', () => {
  test('T1a: read-only chunking constants, heavy-aware separation, degenerate all-heavy safety, <=60 / workers=1 preservation, and non-double-counted LPT', () => {
    expect(SHARED_READONLY_REGULAR_TARGET_FILES).toBe(60)
    expect(SHARED_READONLY_CORPUS_TARGET_FILES).toBe(85)
    expect(SHARED_READONLY_CORPUS_MAX_CHUNKS).toBe(2)
    expect(SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES).toBe(2)
    expect(SHARED_SQLITE_GIT_SUBPROCESS_BATCH_TARGET_FILES).toBe(12)
    expect(SHARED_PG_MIGRATION_V2_V3_BATCH_TARGET_FILES).toBe(4)
    expect(SHARED_PG_MIGRATION_EACH_PROVIDER_BATCH_TARGET_FILES).toBe(6)

    const heavy = MEMORY_HEAVY_BACKEND_TEST_FILES
    expect(heavy.length).toBeGreaterThanOrEqual(2)

    // <= 60 files or workers=1 stays a single 'shared-readonly' unit.
    const smallReadonly = SHARED_BATCH_POOL_FILES.slice(0, 40)
    const smallUnits = buildShardExecutionUnits({
      selectedFiles: smallReadonly,
      tier: 'core',
      coverage: false,
      workers: 2,
      weights: {},
    })
    expect(smallUnits).toHaveLength(1)
    expect(smallUnits[0]!.label).toBe('shared-readonly')

    const bigReadonly = SHARED_BATCH_POOL_FILES.slice(0, 150)
    const singleWorkerUnits = buildShardExecutionUnits({
      selectedFiles: bigReadonly,
      tier: 'core',
      coverage: false,
      workers: 1,
      weights: {},
    })
    expect(singleWorkerUnits).toHaveLength(1)
    expect(singleWorkerUnits[0]!.label).toBe('shared-readonly')

    // Heavy files are separated before LPT chunking so splitMemoryHeavyUnits leaves 0 skew,
    // and corpus files stay capped at <= SHARED_READONLY_CORPUS_MAX_CHUNKS.
    const corpusSet = new Set<string>(SHARED_CORPUS_CLUSTER_FILES)
    const corpusSample = SHARED_CORPUS_CLUSTER_FILES.filter((f) => !heavy.includes(f)).slice(0, 140)
    const regularSample = SHARED_BATCH_POOL_FILES.filter(
      (f) => !corpusSet.has(f) && !heavy.includes(f),
    ).slice(0, 140)
    const weights: Record<string, number> = {
      [heavy[0]!]: 83_000,
      [heavy[1]!]: 38_000,
    }
    for (const f of corpusSample) weights[f] = 300
    for (const f of regularSample) weights[f] = 200
    const mixed = [...heavy.slice(0, 2), ...corpusSample, ...regularSample]
    const chunks = splitReadOnlyClusteredChunks(mixed, weights, 1_000)
    expect(chunks.every((c) => c.files.length > 0)).toBe(true)
    const corpusChunks = chunks.filter((c) => c.files.some((f) => corpusSet.has(f)))
    expect(corpusChunks.length).toBeGreaterThan(0)
    expect(corpusChunks.length).toBeLessThanOrEqual(SHARED_READONLY_CORPUS_MAX_CHUNKS + 2)

    // Every input file appears exactly once, and splitMemoryHeavyUnits isolates the heavy files cleanly.
    const flattened = chunks.flatMap((c) => c.files)
    expect(flattened.length).toBe(mixed.length)
    expect(new Set(flattened).size).toBe(mixed.length)
    const units = chunks.map((chunk, idx) => ({
      label: `shared-readonly-${idx + 1}`,
      files: chunk.files,
      isolate: false,
      usesPg: false,
      weightMs: chunk.weightMs,
    }))
    const split = splitMemoryHeavyUnits(units, weights, 'core')
    const heavyUnits = split.filter((u) => u.files.length === 1 && heavy.includes(u.files[0]!))
    expect(heavyUnits.length).toBe(2)

    // Degenerate all-heavy input returns non-empty chunks preserving every file.
    const onlyHeavy = [...heavy]
    const degenerate = splitReadOnlyClusteredChunks(onlyHeavy, weights, 1_000)
    expect(degenerate.length).toBeGreaterThan(0)
    expect(degenerate.every((c) => c.files.length > 0)).toBe(true)
    expect(degenerate.flatMap((c) => c.files).sort()).toEqual([...onlyHeavy].sort())
    // High-memory AST/program unit detector flags memory-heavy files and >=20-file shared corpus chunks,
    // while leaving regular shared/isolated units unconstrained so light workers stay saturated.
    expect(
      isHighMemoryExecutionUnit({
        label: 'heavy',
        isolate: false,
        files: [heavy[0]!],
        weightMs: 80_000,
        usesPg: false,
      }),
    ).toBe(true)
    expect(
      isHighMemoryExecutionUnit({
        label: 'shared-readonly-1',
        isolate: false,
        files: corpusSample.slice(0, 81),
        weightMs: 100_000,
        usesPg: false,
      }),
    ).toBe(true)
    expect(
      isHighMemoryExecutionUnit({
        label: 'shared-readonly-3',
        isolate: false,
        files: regularSample.slice(0, 50),
        weightMs: 15_000,
        usesPg: false,
      }),
    ).toBe(false)
  })

  test('T1b: 2-stage PG-first planBackendShards balances PG loads on migration & all while keeping core single-stage and deterministic', () => {
    const allFiles = discoverBackendTests(REPO_ROOT)

    for (const [tier, total] of [
      ['migration', BACKEND_MIGRATION_SHARDS],
      ['all', BACKEND_FULL_SHARDS],
    ] as const) {
      const timingWeights = loadBackendTimingWeights(REPO_ROOT, tier)
      const tierFiles = filterBackendTestsByTier(allFiles, tier)
      const plan = planBackendShards(tierFiles, timingWeights, tier, 1, total)
      expect(plan.assignments).toHaveLength(total)
      expect(plan.assignments.every((bucket) => bucket.length > 0)).toBe(true)
      const pgLoads = plan.assignments.map((bucket) =>
        bucket.reduce(
          (sum, f) => sum + (!isKnownPureSqliteBackendTest(f) ? (timingWeights[f] ?? 30_000) : 0),
          0,
        ),
      )
      // Exclude Shard 1 setup offset / pinned opencode files on `all`; Stage 1 PG-first LPT
      // keeps the remaining PG shards tightly balanced.
      const unpinnedPgLoads = tier === 'all' ? pgLoads.slice(1) : pgLoads
      const pgSpreadMs = Math.max(...unpinnedPgLoads) - Math.min(...unpinnedPgLoads)
      expect(pgSpreadMs).toBeLessThanOrEqual(5_000)

      // Deterministic under reversed input order.
      const reversed = planBackendShards([...tierFiles].reverse(), timingWeights, tier, 1, total)
      expect(reversed.assignments).toEqual(plan.assignments)
    }

    // Small file list (== total shards) preserves every file cleanly without throwing.
    const tiny = [
      TEST_BACKEND_POSTGRESQL_FILES[0]!,
      'packages/backend/tests/rfc690-ci-zero-loss-consolidation.test.ts',
    ]
    const tinyPlan = planBackendShards(tiny, {}, 'migration', 1, 2)
    expect(tinyPlan.assignments.flat().sort()).toEqual([...tiny].sort())

    // Cold-timings `all` tier with pinned non-pure-SQLite files must not duplicate `unknownFiles`.
    const coldAllPlan = planBackendShards(
      [
        'packages/backend/tests/cli.test.ts',
        'packages/backend/tests/opencode-version.test.ts',
        ...tiny,
      ],
      {},
      'all',
      1,
      2,
    )
    expect(new Set(coldAllPlan.unknownFiles).size).toBe(coldAllPlan.unknownFiles.length)

    // Core tier remains single-stage.
    const coreWeights = loadBackendTimingWeights(REPO_ROOT, 'core')
    const coreFiles = filterBackendTestsByTier(allFiles, 'core')
    const corePlan = planBackendShards(coreFiles, coreWeights, 'core', 1, 4)
    expect(corePlan.assignments.flat().length).toBe(coreFiles.length)
  })

  test('T1c: nightly-full tier, webkit discovery & config fail-closed filtering, expectedWorkers guard, and nightly E2E workflows', async () => {
    expect(parseE2ETier('nightly-full')).toBe('nightly-full')
    expect(() => parseE2ETier('bogus-tier')).toThrow()

    const discovered: DiscoveredE2ETest[] = [
      {
        id: 'e2e/a.spec.ts::pr test',
        file: 'e2e/a.spec.ts',
        expectedStatus: 'passed',
        titlePath: ['pr test'],
      },
      {
        id: 'e2e/b.spec.ts::@nightly deep flow',
        file: 'e2e/b.spec.ts',
        expectedStatus: 'passed',
        titlePath: ['@nightly deep flow'],
      },
    ]
    expect(filterE2EDiscoveryByTier(discovered, 'nightly-full').map((t) => t.file)).toEqual([
      'e2e/a.spec.ts',
      'e2e/b.spec.ts',
    ])
    expect(() => filterE2EDiscoveryByTier(discovered, 'os-core')).toThrow(/missing/)

    const webkitDiscoveryPayload = {
      errors: [],
      config: { rootDir: REPO_ROOT },
      suites: [
        {
          title: 'e2e/a.spec.ts',
          specs: [
            {
              id: 'spec-1',
              file: 'e2e/a.spec.ts',
              title: 'renders page',
              tests: [{ projectName: 'webkit', expectedStatus: 'passed', results: [] }],
            },
          ],
          suites: [],
        },
      ],
    }
    expect(parseE2EDiscovery(webkitDiscoveryPayload, REPO_ROOT, 'webkit')).toHaveLength(1)
    expect(() => parseE2EDiscovery(webkitDiscoveryPayload, REPO_ROOT)).toThrow(/chromium/)

    const timings: E2ETimings = {
      version: 1,
      defaultMs: 10_000,
      platforms: { linux: {}, macos: {}, windows: {} },
    }
    const plan = planE2EShards(discovered, timings, 'linux', 1, 1, null, 'nightly-full', {
      project: 'webkit',
      expectedWorkers: 2,
    })
    expect(() =>
      assertE2ERuntimeSelection(
        plan,
        plan.tests.map((t) => t.id),
        { shard: null, workers: 2, fullyParallel: false },
      ),
    ).not.toThrow()
    expect(() =>
      assertE2ERuntimeSelection(
        plan,
        plan.tests.map((t) => t.id),
        { shard: null, workers: 1, fullyParallel: false },
      ),
    ).toThrow(/workers/i)

    const dir = mkdtempSync(join(tmpdir(), 'rfc700-pw-ci-'))
    try {
      const bootstrapPlanPath = join(dir, 'bootstrap-chromium-plan.json')
      const chromiumBootstrapPlan = planE2EShards(
        discovered,
        timings,
        'linux',
        1,
        1,
        null,
        'nightly-full',
        { project: 'chromium' },
      )
      writeFileSync(bootstrapPlanPath, JSON.stringify(chromiumBootstrapPlan))
      const planPath = join(dir, 'plan.json')
      writeFileSync(planPath, JSON.stringify(plan))
      await withScopedEnv(
        {
          AW_E2E_SHARD_PLAN: bootstrapPlanPath,
          AW_E2E_SHARD_TIERS_JSON: undefined,
          AW_E2E_WORKERS: undefined,
        },
        async () => {
          const { buildCiPlaywrightConfig } = await import('../../../playwright.ci.config')
          const baseConfig = {
            reporter: [['list']] as [['list']],
            projects: [
              { name: 'chromium', use: { viewport: { width: 1280, height: 800 } } },
              { name: 'webkit', use: { viewport: { width: 1280, height: 800 } } },
            ],
          }
          const webkitPlain = buildCiPlaywrightConfig({
            baseConfig,
            plan,
            planPath,
            repoRoot: REPO_ROOT,
          })
          expect(webkitPlain.projects?.map((p) => p.name)).toEqual(['webkit'])

          const tiers = partitionShardFilesIntoDurationTiers(
            plan.assignments[0]!,
            timings,
            'linux',
            'webkit',
          )
          const webkitTiered = buildCiPlaywrightConfig({
            baseConfig,
            plan,
            planPath,
            repoRoot: REPO_ROOT,
            tiers,
          })
          expect(webkitTiered.projects?.every((p) => p.name?.startsWith('webkit-tier-'))).toBe(true)

          expect(() =>
            buildCiPlaywrightConfig({
              baseConfig: { reporter: [['list']] as [['list']], projects: [{ name: 'chromium' }] },
              plan,
              planPath,
              repoRoot: REPO_ROOT,
            }),
          ).toThrow(/webkit/)
        },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    type NightlyJobDoc = {
      jobs: Record<string, { steps?: Array<{ run?: string; env?: Record<string, string> }> }>
    }
    const fullNightlyDoc = parseYaml(
      readFileSync(resolve(REPO_ROOT, '.github/workflows/e2e-full-nightly.yml'), 'utf8'),
    ) as NightlyJobDoc
    const webkitNightlyDoc = parseYaml(
      readFileSync(resolve(REPO_ROOT, '.github/workflows/e2e-webkit-nightly.yml'), 'utf8'),
    ) as NightlyJobDoc
    const fullSteps = fullNightlyDoc.jobs['e2e-full']?.steps ?? []
    const fullRuns = fullSteps.map((s) => s.run ?? '').join('\n')
    const webkitSteps = webkitNightlyDoc.jobs['e2e-webkit']?.steps ?? []
    const webkitRuns = webkitSteps.map((s) => s.run ?? '').join('\n')
    expect(fullRuns).not.toContain('--grep-invert')
    expect(fullRuns).toContain('plan-e2e-shards.ts')
    expect(fullRuns).toContain('--tier nightly-full')
    expect(fullRuns).toContain('--workers 2')
    expect(fullRuns).toContain('playwright.ci.config.ts')
    expect(fullSteps.some((s) => s.env?.AW_E2E_TIMINGS_OUTPUT !== undefined)).toBe(true)
    expect(fullSteps.some((s) => s.env?.AW_E2E_TIMINGS_OUT !== undefined)).toBe(false)
    expect(webkitRuns).not.toContain('--grep-invert')
    expect(webkitRuns).toContain('plan-e2e-shards.ts')
    expect(webkitRuns).toContain('--project webkit')
    expect(webkitRuns).toContain('--tier nightly-full')
    expect(webkitRuns).toContain('--workers 2')
    expect(webkitRuns).toContain('playwright.ci.config.ts')
    expect(webkitSteps.some((s) => s.env?.AW_E2E_TIMINGS_OUTPUT !== undefined)).toBe(true)
    expect(webkitSteps.some((s) => s.env?.AW_E2E_TIMINGS_OUT !== undefined)).toBe(false)
    expect(
      webkitSteps.filter((s) => s.env?.PLAYWRIGHT_WEBKIT === '1').length,
    ).toBeGreaterThanOrEqual(2)
  })

  test('T1d: 2-shard release-upgrade nightly packing, needsPg gating, L1 ordering, cache & isolation contracts', () => {
    const registry = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, 'packages/backend/tests/fixtures/release-upgrade/releases.json'),
        'utf8',
      ),
    ) as ReleaseRegistry
    expect(DEFAULT_NIGHTLY_SHARD_COUNT).toBe(2)
    expect(registry.nightlyShards).toHaveLength(2)

    const linuxTags = releasesToRun(registry.releases)
      .filter((r) => r.binaries['linux-x86_64'] !== undefined)
      .map((r) => r.tag)
      .sort()
    const packed = assignNightlyShards(registry.releases)
    expect(packed.nightlyShards).toEqual(registry.nightlyShards)
    expect(packed.nightlyShards.flatMap((s) => s.tags).sort()).toEqual(linuxTags)
    // More jobs than releases would start a job with nothing to do.
    expect(assignNightlyShards(registry.releases, 16).nightlyShards).toHaveLength(linuxTags.length)

    const matrix = nightlyMatrix(registry, false)
    const releaseByTag = new Map(registry.releases.map((r) => [r.tag, r]))
    const shardById = new Map(registry.nightlyShards.map((s) => [s.id, s]))
    for (const shard of matrix.include) {
      if (shard.selection !== 'nightly') {
        expect(shard.needsPg).toBe(false)
        continue
      }
      const shardTags = shardById.get(shard.id)?.tags ?? []
      const expectedNeedsPg = shardTags.some((tag) => {
        const entry = releaseByTag.get(tag)
        return (
          entry !== undefined &&
          !entry.l2.unsupported &&
          Boolean(entry.epoch1?.postgresql || entry.epoch2)
        )
      })
      expect(shard.needsPg).toBe(expectedNeedsPg)
    }
    expect(matrix.include.some((s) => s.needsPg)).toBe(true)

    const l1Files = l1StartFiles(registry)
    const ordered = orderL1StartFiles(l1Files)
    expect([...ordered].sort()).toEqual([...l1Files].sort())
    expect(ordered.length).toBe(l1Files.length)

    const nightlyYamlRaw = readFileSync(
      resolve(REPO_ROOT, '.github/workflows/release-upgrade-nightly.yml'),
      'utf8',
    )
    const nightlyDoc = parseYaml(nightlyYamlRaw) as {
      jobs: Record<
        string,
        {
          steps?: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }>
          services?: Record<string, unknown>
        }
      >
    }
    const l1Steps = nightlyDoc.jobs['l1-start']?.steps ?? []
    const firstCacheStep = l1Steps.find((s) => s.uses?.startsWith('actions/cache@'))
    expect(String(firstCacheStep?.with?.path ?? '')).toContain('~/.bun/install/cache')
    expect(nightlyYamlRaw).toContain('needsPg')
    expect(nightlyYamlRaw).toContain('frontend-dist')
    expect(nightlyYamlRaw).toContain('tools-ref')

    const verifySrc = readFileSync(resolve(REPO_ROOT, 'scripts/release-upgrade/verify.ts'), 'utf8')
    expect(verifySrc).toContain('resolveDefaultReleaseUpgradeCacheDir')
    const daemonSrc = readFileSync(
      resolve(REPO_ROOT, 'scripts/release-upgrade/lib/daemon.ts'),
      'utf8',
    )
    expect(daemonSrc).toContain('tmpdir()')
  })
})

describe('RFC-700 Wave 2 — Migration, Release-Matrix & E2E Consolidation (T2a–T2c)', () => {
  test('T2a: rfc395V2PureFixtures zero-PG decoupling, PG shared pools purity & exclusions, and tamper-detecting catalog cache', () => {
    const resolveImport = makeBackendImportResolver(REPO_ROOT)
    expect(
      usesPostgresqlTransitively(
        'packages/backend/tests/helpers/rfc395V2PureFixtures.ts',
        readCachedRepoFile,
        resolveImport,
        new Map(),
      ),
    ).toBe(false)

    expect(MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(20)
    expect(MIGRATION_PG_V2_V3_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(100)
    expect(MIGRATION_PG_V2_V3_BATCH_POOL_FILES).toContain(
      'packages/backend/tests/rfc395-v1-source-readers.test.ts',
    )
    expect(MIGRATION_PG_V2_V3_BATCH_POOL_FILES).toContain(
      'packages/backend/tests/rfc395-r2-history.test.ts',
    )
    expect(MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES).toContain(
      'packages/backend/tests/rfc395-r2-target-history.test.ts',
    )
    for (const excluded of [
      'packages/backend/tests/rfc625-source-manifest-native.test.ts',
      'packages/backend/tests/rfc395-ci-fixture-lifecycle.test.ts',
      'packages/backend/tests/rfc395-v3-switch-crash-matrix.test.ts',
    ]) {
      expect(MIGRATION_PG_V2_V3_BATCH_POOL_FILES).not.toContain(excluded)
      expect(MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES).not.toContain(excluded)
    }

    // Build shard execution units marks PG each-provider batches as sharedAppPool + pgSharedBatch.
    const pgEachUnits = buildShardExecutionUnits({
      selectedFiles: MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES.slice(0, 6),
      tier: 'migration',
      coverage: false,
      workers: 2,
      weights: {},
      baseEnv: { AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/rfc357' },
    })
    expect(pgEachUnits.some((u) => u.sharedAppPool === true && u.pgSharedBatch === true)).toBe(true)

    // Positive + negative AST checks for MIGRATION_PG_EACH_PROVIDER.
    const cleanEachProvider = `
      import { expect, test } from 'bun:test'
      import { describeEachProvider } from './helpers/eachProvider'
      describeEachProvider('clean', (h) => {
        test('ok', () => { expect(h.provider).toBeTruthy() })
      })
    `
    expect(
      analyzeMigrationPgEachProviderBatchPurity(
        'packages/backend/tests/rfc395-clean.test.ts',
        cleanEachProvider,
        resolveImport,
      ).violations,
    ).toEqual([])

    for (const [label, snippet] of [
      ['new SQL', `import { SQL } from 'bun'; const s = new SQL('postgres://x')`],
      ['createTestDb', `import { createTestDb } from './helpers/testDatabase'; createTestDb()`],
      [
        'createPostgresqlDatabaseRuntime',
        `import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'; createPostgresqlDatabaseRuntime({} as never)`,
      ],
      ['AW_TEST_POSTGRESQL_URL', `const u = process.env.AW_TEST_POSTGRESQL_URL`],
      ['DROP SCHEMA', `const q = 'DROP SCHEMA public CASCADE'`],
    ] as const) {
      const full = `import { describeEachProvider } from './helpers/eachProvider'\n${snippet}\ndescribeEachProvider('bad', () => {})`
      const hits = analyzeMigrationPgEachProviderBatchPurity(
        'packages/backend/tests/rfc395-bad.test.ts',
        full,
        resolveImport,
      ).violations
      expect(hits.length, `expected ${label} rejection`).toBeGreaterThan(0)
    }

    // V2/V3 analyzer rejects excluded switch crash-matrix files.
    const v3Callee = `describeV3${'Providers'}`
    const switchAnalysis = analyzeMigrationPgV2V3BatchPurity(
      'packages/backend/tests/rfc395-v3-switch-crash-matrix.test.ts',
      `import { ${v3Callee} } from './helpers/rfc395V3Harness'\n${v3Callee}('x', () => {})`,
      resolveImport,
    )
    expect(switchAnalysis.violations.length).toBeGreaterThan(0)

    // Same-mtime, same-size tampered fixture catalog cache MUST be rejected.
    const dir = mkdtempSync(join(tmpdir(), 'rfc700-catalog-cache-'))
    try {
      const cacheFile = join(dir, 'catalog.json')
      const chainDigest = 'sha256:rfc700testchain'
      const planDigest = 'sha256:rfc700plan0'
      const payload: ReferenceCatalogs = {
        version: 1,
        chainDigest,
        postgresqlMajor: 17,
        catalogs: [
          {
            postgresqlMajor: 17,
            planDigest,
            catalog: {
              tables: [],
              indexes: [],
              constraints: [],
              triggers: [],
            } as unknown as ReferenceCatalogs['catalogs'][number]['catalog'],
          },
        ],
      }
      const validBytes = serializeReferenceCatalogs(payload)
      writeFileSync(cacheFile, validBytes)
      const originalStat = statSync(cacheFile)
      const memoryCache = new Map<string, FixtureReferenceCatalogCacheEntry>()
      const first = readFixtureCacheReferenceCatalogs(
        cacheFile,
        chainDigest,
        17,
        [{ plan: { digest: planDigest } }],
        memoryCache,
      )
      expect(first).not.toBeNull()
      const cachedHit = readFixtureCacheReferenceCatalogs(
        cacheFile,
        chainDigest,
        17,
        [{ plan: { digest: planDigest } }],
        memoryCache,
      )
      expect(cachedHit).toBe(first)

      // Overwrite with same byte length and restore identical mtime/atime.
      const tampered = Buffer.from(validBytes)
      const idx = tampered.indexOf(Buffer.from('rfc700plan0'))
      expect(idx).toBeGreaterThan(-1)
      tampered[idx + 'rfc700plan'.length] = '9'.charCodeAt(0)
      expect(tampered.length).toBe(validBytes.length)
      writeFileSync(cacheFile, tampered)
      utimesSync(cacheFile, originalStat.atime, originalStat.mtime)

      const second = readFixtureCacheReferenceCatalogs(
        cacheFile,
        chainDigest,
        17,
        [{ plan: { digest: planDigest } }],
        memoryCache,
      )
      expect(second).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('T2b: readOracle deep-freeze caching, build.ts PRAGMA + exact 7 new Database( calls, stop.ts 25ms poll', () => {
    const first = readOracle()
    const second = readOracle()
    expect(first.length).toBeGreaterThan(0)
    expect(first).toEqual(second)
    // Entries are deep-frozen singletons cached across calls; outer array is a fresh copy for caller safety.
    expect(first[0]).toBe(second[0])
    expect(Object.isFrozen(first[0])).toBe(true)

    const buildPath = resolve(REPO_ROOT, 'packages/backend/tests/helpers/releaseUpgrade/build.ts')
    const buildSrc = readFileSync(buildPath, 'utf8')
    const fkOffIdx = buildSrc.indexOf('PRAGMA foreign_keys=OFF;')
    const beginIdx = buildSrc.indexOf("db.exec('BEGIN')", fkOffIdx)
    expect(fkOffIdx).toBeGreaterThan(-1)
    expect(beginIdx).toBeGreaterThan(fkOffIdx)
    expect(buildSrc).toContain('readTargetTable(')
    const matrixDaemonSrc = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/releaseUpgrade/daemon.ts'),
      'utf8',
    )
    expect(matrixDaemonSrc).toContain("readTargetTable('auth_login_policy')")

    // Count exact `new Database(` AST expressions in build.ts (locked at 7 by rfc359-w5-t19f).
    const buildAst = ts.createSourceFile(buildPath, buildSrc, ts.ScriptTarget.Latest, true)
    let newDatabaseCount = 0
    const countDb = (node: ts.Node) => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Database'
      ) {
        newDatabaseCount += 1
      }
      ts.forEachChild(node, countDb)
    }
    countDb(buildAst)
    expect(newDatabaseCount).toBe(7)

    const stopSrc = readFileSync(resolve(REPO_ROOT, 'packages/backend/src/cli/stop.ts'), 'utf8')
    expect(stopSrc).toContain('25')
  })

  test('T2c: 4 new worker-scoped E2E fixtures, sharedBasicTest >= 93 (+7 migrated), exact 17 sharedClarifyTest specs, isolated guards, and cadence alignment', () => {
    const newFixtures = [
      'e2e/shared-observability-fixture.ts',
      'e2e/shared-graph-development-fixture.ts',
      'e2e/shared-rfc372-mindmap-fixture.ts',
      'e2e/shared-clarify-fixture.ts',
    ] as const
    for (const rel of newFixtures) {
      const text = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
      expect(text, `${rel} must be worker-scoped`).toContain("scope: 'worker'")
      expect(text, `${rel} must wire captureRouteHits`).toContain('captureRouteHits')
      expect(text, `${rel} must set auto: true`).toContain('auto: true')
      expect(text, `${rel} must never import bun:*`).not.toMatch(/['"]bun:/)
    }
    expect(
      readFileSync(resolve(REPO_ROOT, 'e2e/shared-observability-fixture.ts'), 'utf8'),
    ).toContain('300_000')

    const e2eDir = resolve(REPO_ROOT, 'e2e')
    const allSpecs = readdirSync(e2eDir)
      .filter((name) => name.endsWith('.spec.ts'))
      .map((name) => `e2e/${name}`)
      .sort()
    const basicSpecs: string[] = []
    const clarifySpecs: string[] = []
    for (const rel of allSpecs) {
      const text = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
      if (/from ['"]\.\/shared-basic-fixture['"]/.test(text)) {
        basicSpecs.push(rel)
        expect(text, `${rel} uses sharedBasicTest and must not call startDaemon(`).not.toContain(
          'startDaemon(',
        )
      }
      if (/from ['"]\.\/shared-clarify-fixture['"]/.test(text)) {
        clarifySpecs.push(rel)
      }
    }
    expect(basicSpecs.length).toBeGreaterThanOrEqual(93)
    for (const migratedBasic of [
      'e2e/rfc232-owner-list.spec.ts',
      'e2e/rfc319-event-center-views.spec.ts',
      'e2e/rfc319-repo-mirrors-and-launch.spec.ts',
      'e2e/rfc319-users-and-account.spec.ts',
      'e2e/rfc319-workflow-entries-and-shell-prefs.spec.ts',
      'e2e/rfc319-scheduled-tasks.spec.ts',
      'e2e/rfc366-execution-end-distill.spec.ts',
    ]) {
      expect(basicSpecs).toContain(migratedBasic)
    }
    // RFC-705 T2e migrated e2e/rfc250-interaction-integrity.spec.ts into sharedClarifyTest too.
    expect(clarifySpecs.length).toBeGreaterThanOrEqual(RFC700_SHARED_CLARIFY_SPECS.length)
    for (const clarifySpec of RFC700_SHARED_CLARIFY_SPECS) {
      expect(clarifySpecs).toContain(clarifySpec)
    }

    // Guarded isolated specs stay isolated (e2e/nav-redesign.spec.ts and e2e/rfc630-observability.spec.ts
    // were safely migrated in RFC-704 T2d with explicit user/hint isolation guards).
    for (const isolated of [
      ...RFC700_ISOLATED_EMPTY_DB_E2E_SPECS,
      'e2e/inbox-badge-live.spec.ts',
      'e2e/rfc319-memory-and-workgroup-ops.spec.ts',
      'e2e/human-gate-optimistic-locks.spec.ts',
    ]) {
      const text = readFileSync(resolve(REPO_ROOT, isolated), 'utf8')
      expect(text, `${isolated} must not use sharedBasicTest`).not.toContain('sharedBasicTest')
      expect(text, `${isolated} must not use sharedClarifyTest`).not.toContain('sharedClarifyTest')
      expect(text, `${isolated} must not use sharedObservabilityTest`).not.toContain(
        'sharedObservabilityTest',
      )
    }

    // Language restore guards on locale-mutating shared specs.
    expect(
      readFileSync(resolve(REPO_ROOT, 'e2e/rfc636-mindmap-workspace-density.spec.ts'), 'utf8'),
    ).toContain("language: 'en-US'")
    expect(
      readFileSync(
        resolve(REPO_ROOT, 'e2e/rfc319-workflow-entries-and-shell-prefs.spec.ts'),
        'utf8',
      ),
    ).toContain("language: 'en-US'")

    // Restart cadence alignments.
    expect(
      readFileSync(resolve(REPO_ROOT, 'e2e/helpers/rfc396GraphDevelopment.ts'), 'utf8'),
    ).toContain('AW_E2E_OS_CADENCE_MS')
    const rfc294Src = readFileSync(
      resolve(REPO_ROOT, 'e2e/rfc294-human-gate-restart.spec.ts'),
      'utf8',
    )
    expect(rfc294Src.match(/AW_E2E_OS_CADENCE_MS/g)?.length ?? 0).toBeGreaterThanOrEqual(3)
  })
})

describe('RFC-700 Wave 3 — Core Tail Pooling, Hotspots & Frontend Corpus (T3a–T3c)', () => {
  test('T3a: scopedLogger runtime & AST guards + SQLITE_GIT_SUBPROCESS purity, exclusions & disjoint pools', () => {
    const lines: string[] = []
    expect(getActiveWithScopedLoggerDepth()).toBe(0)
    withScopedLogger((scoped) => {
      expect(getActiveWithScopedLoggerDepth()).toBe(1)
      scoped.configure({ level: 'info', jsonMode: true })
      scoped.setStdoutWriter((line) => lines.push(line))
      createLogger('rfc700').info('rfc700-scoped-logger-probe')
    })
    expect(getActiveWithScopedLoggerDepth()).toBe(0)
    expect(lines.some((line) => line.includes('rfc700-scoped-logger-probe'))).toBe(true)

    expect(() =>
      withScopedLogger((scoped) => {
        scoped.setStdoutWriter(() => {})
        throw new Error('forced-logger-error')
      }),
    ).toThrow('forced-logger-error')
    expect(getActiveWithScopedLoggerDepth()).toBe(0)
    restoreAllUseScopedLoggers()

    const resolveImport = makeBackendImportResolver(REPO_ROOT)

    // Negative AST checks on scopedLogger usage.
    for (const [label, snippet] of [
      [
        'concurrent',
        `import { test } from 'bun:test'; import { withScopedLogger } from './helpers/scopedLogger'; test.concurrent('x', () => withScopedLogger(() => {}))`,
      ],
      [
        'beforeAll',
        `import { beforeAll } from 'bun:test'; import { withScopedLogger } from './helpers/scopedLogger'; beforeAll(() => withScopedLogger(() => {}))`,
      ],
      [
        'dynamic-import',
        `import { test } from 'bun:test'; test('x', async () => { await import('./helpers/scopedLogger') })`,
      ],
      ['re-export', `export { useScopedLogger } from './helpers/scopedLogger'`],
    ] as const) {
      const analysis = analyzeSharedBatchPurity(
        'packages/backend/tests/rfc700-bad-logger.test.ts',
        snippet,
        resolveImport,
      )
      expect(
        analysis.violations.length,
        `expected scopedLogger ${label} rejection`,
      ).toBeGreaterThan(0)
    }

    // Positive + negative AST checks on SQLITE_GIT_SUBPROCESS.
    const cleanGitTest = `
      import { execFileSync } from 'node:child_process'
      import { test, expect } from 'bun:test'
      test('git', () => {
        const out = execFileSync('git', ['--version'], { encoding: 'utf8' })
        expect(out).toBeTruthy()
      })
    `
    expect(
      analyzeSqliteGitSubprocessBatchPurity(
        'packages/backend/tests/rfc700-clean-git.test.ts',
        cleanGitTest,
        resolveImport,
      ).violations,
    ).toEqual([])

    for (const [label, snippet] of [
      [
        'non-git',
        `import { execFileSync } from 'node:child_process'; execFileSync('sh', ['-c', 'echo 1'])`,
      ],
      [
        'git --global',
        `import { spawnSync } from 'node:child_process'; spawnSync('git', ['config', '--global', 'user.name', 'x'])`,
      ],
      ['git --system', `Bun.spawnSync(['git', 'config', '--system', 'user.name', 'x'])`],
      ['Bun.spawn', `Bun.spawn(['git', 'status'])`],
    ] as const) {
      const hits = analyzeSqliteGitSubprocessBatchPurity(
        'packages/backend/tests/rfc700-bad-git.test.ts',
        snippet,
        resolveImport,
      ).violations
      expect(hits.length, `expected git-subprocess ${label} rejection`).toBeGreaterThan(0)
    }

    // Pool completeness, pairwise disjointness, exclusions & untouched MUTABLE_SINGLETON lists.
    expect(SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(50)
    expect(SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES).not.toContain(
      'packages/backend/tests/architecture/rfc376-report.test.ts',
    )
    // RFC-698 (RFC-294 S20): the OIDC login flow table became the daemon start's instance (16 → 15, 22 → 21).
    // RFC-699 (S20, intent): the turn activity became the application's instance (15 → 14, 21 → 20).
    // RFC-706 (S20, resource-catalog): the agent-launch reservation became the application's instance (14 → 13, 20 → 19).
    // RFC-711 (S20, task-execution): the owner heartbeats became the driver lifecycle port's (13 → 12, 19 → 18).
    // RFC-735 (A1): the Windows ACL module went with its cached probe (12, 18 → 17).
    expect(MUTABLE_SINGLETON_HAND_FILES).toHaveLength(12)
    expect(MUTABLE_SINGLETON_FILES.size).toBe(17)

    const allPools = [
      SHARED_BATCH_POOL_FILES,
      SQLITE_MIGRATION_BATCH_POOL_FILES,
      SQLITE_INMEMORY_BATCH_POOL_FILES,
      SQLITE_APP_BATCH_POOL_FILES,
      SQLITE_GIT_HTTP_BATCH_POOL_FILES,
      SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES,
      MIGRATION_PG_V2_V3_BATCH_POOL_FILES,
      MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES,
    ]
    const seen = new Set<string>()
    for (const pool of allPools) {
      for (const file of pool) {
        expect(seen.has(file), `duplicate pool entry ${file}`).toBe(false)
        seen.add(file)
      }
    }
  })

  test('T3b: projectionStore batch upsert & placeholder fast-path, statisticsOracle immutableWorld, processMetricsFakes parity, and transactionEffects single-signature guard', async () => {
    // Full dual-engine (SQLite + PostgreSQL) write/read/CAS/tombstone/duplicate-fact behavioral proof
    // runs in `packages/backend/tests/rfc633-projection-store-writes.test.ts`; lock the structural
    // invariants here as well so read-only fast-path runs verify them directly.
    const projectionStoreSrc = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/backend/src/modules/run-observability/infrastructure/projection/projectionStore.ts',
      ),
      'utf8',
    )
    expect(projectionStoreSrc).toContain("rowState === 'placeholder'")
    expect(projectionStoreSrc).toContain('insertInBatches(tx, u, dedupedUnitUpserts')
    expect(projectionStoreSrc).toContain('lastPerKey(batchUnitUpserts')
    expect(projectionStoreSrc).toContain('.onConflictDoUpdate(')
    expect(projectionStoreSrc).toContain('COALESCE(${u.finalAt}')

    const db = schemaFixtureDb()

    // statisticsOracle: immutableWorld defaults to false; when true, caches store.versions()
    // across read-only queries AND caches coverageOf(store, now) keyed by `now`.
    let versionCalls = 0
    let now = 1_000_000
    const fakeStore = {
      versions: async () => {
        versionCalls += 1
        return new Map<string, number>([['all', versionCalls]])
      },
    } as unknown as ProjectionStore
    const fakeSources = {} as unknown as ProcessSources
    const defaultEng = oracleEngines({
      db,
      sources: fakeSources,
      store: fakeStore,
      clock: () => now,
    })
    await defaultEng.expectedCoverage({ type: null, capability: null, unit: null })
    await defaultEng.expectedCoverage({ type: null, capability: null, unit: null })
    expect(versionCalls).toBe(2)

    versionCalls = 0
    const immutableEng = oracleEngines({
      db,
      sources: fakeSources,
      store: fakeStore,
      clock: () => now,
      immutableWorld: true,
    })
    await immutableEng.expectedCoverage({ type: null, capability: null, unit: null })
    await immutableEng.expectedCoverage({ type: null, capability: null, unit: null })
    expect(versionCalls).toBe(1)
    now += 10_000
    const afterAdvance = await immutableEng.expectedCoverage({
      type: null,
      capability: null,
      unit: null,
    })
    expect(versionCalls).toBe(1)
    expect(afterAdvance.coveredFrom).toBeLessThan(now)

    const oracleHelperSrc = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/helpers/statisticsOracle.ts'),
      'utf8',
    )
    expect(oracleHelperSrc).toContain('cachedCoverageByNow.get(now)')
    expect(oracleHelperSrc).toContain('cachedCoverageByNow.set(now, pending)')

    // fakeProcessSources({ immutable: true }) matches { immutable: false } output identically,
    // including synthesized followup IDs when followups omit explicit `id`.
    const seed = {
      tasks: [
        {
          kind: 'workflow' as const,
          row: taskUnit({
            taskId: 't2',
            startedAt: T0 + 10,
            finishedAt: T0 + 20,
            ownerUserId: 'alice',
          }),
        },
        {
          kind: 'workflow' as const,
          row: taskUnit({ taskId: 't1', startedAt: T0, finishedAt: T0 + 5, ownerUserId: 'alice' }),
        },
      ],
      followups: [
        { taskId: 't1', startedAt: T0 + 1, endedAt: T0 + 2, tokens: 10, costNano: 0 },
        { taskId: 't2', startedAt: T0 + 11, endedAt: T0 + 12, tokens: 20, costNano: 0 },
      ],
    }
    const viewer = { userId: 'alice', canReadAll: true }
    const query = { from: T0 - 1, to: T0 + 100, kinds: ['workflow' as const], limit: 20 }
    const mutable = fakeProcessSources(seed, { immutable: false }).sources
    const immutable = fakeProcessSources(seed, { immutable: true }).sources
    expect(await immutable.tasks.units(viewer, query)).toEqual(
      await mutable.tasks.units(viewer, query),
    )
    expect(await immutable.calls.systemCalls(['t2'], 'clarify-followup')).toEqual(
      await mutable.calls.systemCalls(['t2'], 'clarify-followup'),
    )

    // mintOrderHits prefilter must still catch lowercase-leading `nodeRunOrderAnchor`.
    const anchorSource = ts.createSourceFile(
      'packages/backend/src/probe.ts',
      'export const x = nodeRunOrderAnchor(a)\n',
      ts.ScriptTarget.Latest,
      false,
    )
    expect(mintOrderHits({ path: 'packages/backend/src/probe.ts', source: anchorSource })).toEqual([
      'legacy-order-name:packages/backend/src/probe.ts|nodeRunOrderAnchor',
    ])

    // transactionEffects single-signature fast path only fires when sigs.length === 1.
    const txEffectsSrc = readFileSync(
      resolve(REPO_ROOT, 'packages/backend/tests/architecture/transactionEffects.ts'),
      'utf8',
    )
    expect(txEffectsSrc).toContain('sigs.length === 1')
    expect(txEffectsSrc).toContain('getResolvedSignature')
  })

  test('T3c: frontendSourceCorpus pure-Node contract, 3 guards wired, and vitest.config.ts domIsolatedFiles in [18, 86]', () => {
    const corpusPath = resolve(REPO_ROOT, 'packages/frontend/tests/helpers/frontendSourceCorpus.ts')
    expect(existsSync(corpusPath)).toBe(true)
    const corpusSrc = readFileSync(corpusPath, 'utf8')
    const corpusAst = ts.createSourceFile(corpusPath, corpusSrc, ts.ScriptTarget.Latest, true)
    const allowedImports = new Set(['node:fs', 'node:path', 'node:url', 'typescript'])
    for (const stmt of corpusAst.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        expect(allowedImports.has(stmt.moduleSpecifier.text)).toBe(true)
      }
    }
    expect(corpusSrc).toContain('Object.freeze(')

    for (const guardRel of [
      'packages/frontend/tests/ux-source-ratchets.test.ts',
      'packages/frontend/tests/tab-callsite-contract.test.ts',
      'packages/frontend/tests/overlay-ux-inventory.test.ts',
    ]) {
      expect(readFileSync(resolve(REPO_ROOT, guardRel), 'utf8')).toContain(
        './helpers/frontendSourceCorpus',
      )
    }

    const vitestPath = resolve(REPO_ROOT, 'packages/frontend/vitest.config.ts')
    const sourceGuards = extractStringArrayConst(vitestPath, 'sourceGuardFiles')
    const domIsolated = extractStringArrayConst(vitestPath, 'domIsolatedFiles')
    expect(sourceGuards.length).toBeGreaterThanOrEqual(300)
    expect(domIsolated.length).toBeGreaterThanOrEqual(18)
    expect(domIsolated.length).toBeLessThanOrEqual(86)

    const sgSet = new Set(sourceGuards)
    for (const moved of RFC700_PURE_NODE_SOURCE_GUARD_FILES) {
      expect(sgSet.has(moved), `${moved} must be in sourceGuardFiles`).toBe(true)
    }
    const diSet = new Set(domIsolated)
    for (const migrated of RFC700_MIGRATED_FRONTEND_DOM_SHARED_FILES) {
      expect(existsSync(resolve(REPO_ROOT, 'packages/frontend', migrated))).toBe(true)
      expect(diSet.has(migrated), `${migrated} must be in dom-shared, not domIsolatedFiles`).toBe(
        false,
      )
    }
    expect(diSet.has('tests/test-harness-isolation.test.ts')).toBe(true)
    expect(diSet.has('tests/unexpected-network-guard.test.ts')).toBe(true)
  })

  test('T4: RFC-700 contract suite is registered across all CI meta/contract guard lists', () => {
    expect(BACKEND_TEST_META_GUARD_FILES).toContain(SELF_PATH)
    expect(BACKEND_FRONTEND_CONTRACT_TESTS).toContain(SELF_PATH)
    expect(BACKEND_E2E_CONTRACT_TESTS).toContain(SELF_PATH)
    expect(BACKEND_TIMINGS_CONTRACT_TESTS).toContain(SELF_PATH)
  })
})
