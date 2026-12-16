// RFC-634: regression coverage for lane-preseeded backend shard scheduling, spike-damped
// backend timing refresh, multi-file P0 baseline concurrency, generic file-list runner,
// Track B change classification, PG tmpfs tuning & dual cache isolation, and daemonCadence wiring.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  SHARED_BATCH_POOL_FILES,
  SQLITE_INMEMORY_BATCH_POOL_FILES,
  SQLITE_MIGRATION_BATCH_POOL_FILES,
  isPureSqliteUnitBatchFile,
} from '../../../scripts/ci/backend-shared-pool'
import {
  FULL_TRIGGER_EXACT_PATHS,
  STANDARD_ONLY_CI_SCRIPTS,
  STANDARD_ONLY_FRONTEND_CI_SCRIPTS,
  STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS,
  classifyChangedPaths,
  isBackendSrcLintTriggerPath,
  isE2eOnlyPath,
  isFrontendFullTriggerPath,
  isFullTriggerPath,
  isVisualSnapshotOnlyPath,
  resolveCiClassification,
} from '../../../scripts/ci/classify-ci-changes'
import {
  dampBackendTimings,
  parseRefreshBackendTimingsArgs,
} from '../../../scripts/ci/refresh-backend-timings'
import {
  partitionBaselinePhase,
  runP0Mutations,
  type Phase,
  type PhaseRunResult,
  type TestCase,
} from '../../../scripts/ci/rfc359-p0-mutations-core'
import {
  buildBackendFileListCommands,
  parseRunBackendFileListArgs,
  runBackendFileList,
} from '../../../scripts/ci/run-backend-file-list'
import { buildShardExecutionUnits } from '../../../scripts/ci/run-backend-shard'
import { effectiveObserverPollIntervalMs } from '@/platform/background/daemonCadence'
import { effectiveObserverPollIntervalMs as eventStoreReexportObserverPollMs } from '@/modules/event-center/infrastructure/eventStore'

const ROOT = resolve(import.meta.dir, '../../..')

function simulateWorkerPoolMakespan(
  units: readonly { readonly weightMs: number }[],
  workers: number,
): number {
  const lanes = Array.from({ length: Math.max(1, workers) }, () => 0)
  for (const unit of units) {
    let earliest = 0
    for (let i = 1; i < lanes.length; i++) {
      if (lanes[i]! < lanes[earliest]!) earliest = i
    }
    lanes[earliest]! += unit.weightMs
  }
  return Math.max(...lanes)
}

describe('RFC-634 A1–A2: lane-preseeded backend shard scheduler & SQLite in-memory pool triple gate', () => {
  const roSample = SHARED_BATCH_POOL_FILES.slice(0, 6)
  const migSample = SQLITE_MIGRATION_BATCH_POOL_FILES.slice(0, 4)
  const inMemSample = SQLITE_INMEMORY_BATCH_POOL_FILES.slice(0, 95)
  const isoSample = Array.from(
    { length: 24 },
    (_, idx) =>
      `packages/backend/tests/rfc634-synthetic-iso-${String(idx).padStart(2, '0')}.test.ts`,
  )

  test('lane-preseeded LPT eliminates Shard 2 tail idle when shared-readonly is heavy', () => {
    const weights: Record<string, number> = {}
    // Reproduce Shard 2 profile: ro ≈ 163.0s, mig ≈ 12.9s, isolated ≈ 653.1s across 24 files.
    for (const file of roSample) weights[file] = Math.round(163_000 / roSample.length)
    for (const file of migSample) weights[file] = Math.round(12_900 / migSample.length)
    for (let i = 0; i < isoSample.length; i++) {
      weights[isoSample[i]!] = i < 6 ? 45_000 : 21_283
    }
    const selectedFiles = [...roSample, ...migSample, ...isoSample]
    const units = buildShardExecutionUnits({
      selectedFiles,
      tier: 'core',
      coverage: false,
      workers: 3,
      weights,
      baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
    })

    const assigned = units.flatMap((u) => u.files).sort((a, b) => a.localeCompare(b))
    expect(assigned).toEqual([...selectedFiles].sort((a, b) => a.localeCompare(b)))

    const roUnit = units.find((u) => u.label === 'shared-readonly')
    const migUnit = units.find((u) => u.label === 'shared-sqlite-migration')
    expect(roUnit?.isolate).toBe(false)
    expect(migUnit?.isolate).toBe(false)
    expect(units.filter((u) => u.isolate).length).toBeGreaterThanOrEqual(2)

    // Ideal 3-lane makespan ≈ (163 + 12.9 + 653.1) / 3 = 276.3s (vs naive pre-RFC-634 ~380.7s).
    const makespanMs = simulateWorkerPoolMakespan(units, 3)
    expect(makespanMs).toBeLessThan(295_000)
  })

  test('workers === 1 preserves deterministic shared-before-isolated ordering', () => {
    const selectedFiles = [
      roSample[0]!,
      migSample[0]!,
      inMemSample[0]!,
      isoSample[0]!,
      isoSample[1]!,
    ]
    const units = buildShardExecutionUnits({
      selectedFiles,
      tier: 'core',
      coverage: false,
      workers: 1,
      weights: {},
      baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
    })
    expect(units.map((u) => u.label)).toEqual([
      'shared-readonly',
      'shared-sqlite-migration',
      'shared-sqlite-inmemory',
      'isolated-1',
    ])
    expect(units.slice(0, 3).every((u) => !u.isolate)).toBe(true)
    expect(units[3]!.isolate).toBe(true)
  })

  test('tier=all with coverage=true enables pure shared batches (including zero-PG SQLite unit subset) while isolating dual-engine SQLite in-memory tests', () => {
    const dualEngineInMem = SQLITE_INMEMORY_BATCH_POOL_FILES.find(
      (file) => !isPureSqliteUnitBatchFile(file),
    )!
    const pureZeroPgInMem = SQLITE_INMEMORY_BATCH_POOL_FILES.find((file) =>
      isPureSqliteUnitBatchFile(file),
    )!
    expect(dualEngineInMem).toBeDefined()
    expect(pureZeroPgInMem).toBeDefined()
    const selectedFiles = [
      roSample[0]!,
      migSample[0]!,
      pureZeroPgInMem,
      dualEngineInMem,
      isoSample[0]!,
    ]
    const units = buildShardExecutionUnits({
      selectedFiles,
      tier: 'all',
      coverage: true,
      workers: 3,
      weights: {},
      baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
    })
    const nonIsolated = new Set(units.filter((u) => !u.isolate).flatMap((u) => u.files))
    const isolated = new Set(units.filter((u) => u.isolate).flatMap((u) => u.files))
    expect(nonIsolated.has(roSample[0]!)).toBe(true)
    expect(nonIsolated.has(migSample[0]!)).toBe(true)
    expect(nonIsolated.has(pureZeroPgInMem)).toBe(true)
    expect(isolated.has(dualEngineInMem)).toBe(true)
    expect(isolated.has(isoSample[0]!)).toBe(true)
  })

  test('SQLITE_INMEMORY_BATCH_POOL_FILES enforces strict triple gate and chunks ~40 files/unit when workers > 1', () => {
    const enabledUnits = buildShardExecutionUnits({
      selectedFiles: inMemSample,
      tier: 'core',
      coverage: false,
      workers: 4,
      weights: {},
      baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
    })
    expect(enabledUnits.every((u) => !u.isolate)).toBe(true)
    // Math.ceil(regular / 40) + optional SQLITE_INMEMORY_CORPUS_CLUSTER_FILES chunk (RFC-704 T2a).
    expect(enabledUnits.length).toBeGreaterThanOrEqual(3)
    expect(enabledUnits.length).toBeLessThanOrEqual(4)
    expect(enabledUnits.flatMap((u) => u.files).sort()).toEqual([...inMemSample].sort())

    // Dual-engine files inside SQLITE_INMEMORY_BATCH_POOL_FILES must always isolate whenever
    // any leg of the triple gate is violated (including tier=all).
    const dualEngineInMemSample = SQLITE_INMEMORY_BATCH_POOL_FILES.filter(
      (file) => !isPureSqliteUnitBatchFile(file),
    ).slice(0, 6)
    expect(dualEngineInMemSample.length).toBeGreaterThanOrEqual(3)

    const negativeCases: ReadonlyArray<{
      label: string
      tier: 'core' | 'migration' | 'all'
      baseEnv: Record<string, string | undefined>
    }> = [
      { label: 'tier=all', tier: 'all', baseEnv: { AW_TEST_PROVIDERS: 'sqlite' } },
      { label: 'tier=migration', tier: 'migration', baseEnv: { AW_TEST_PROVIDERS: 'sqlite' } },
      {
        label: 'AW_TEST_POSTGRESQL_URL present',
        tier: 'core',
        baseEnv: {
          AW_TEST_PROVIDERS: 'sqlite',
          AW_TEST_POSTGRESQL_URL: 'postgres://127.0.0.1:5432/aw',
        },
      },
      {
        label: 'RFC357_DATABASE_URL present',
        tier: 'core',
        baseEnv: {
          AW_TEST_PROVIDERS: 'sqlite',
          RFC357_DATABASE_URL: 'postgres://127.0.0.1:5432/aw',
        },
      },
      { label: 'AW_TEST_PROVIDERS unset', tier: 'core', baseEnv: {} },
      { label: 'AW_TEST_PROVIDERS=all', tier: 'core', baseEnv: { AW_TEST_PROVIDERS: 'all' } },
      {
        label: 'AW_TEST_PROVIDERS=postgresql',
        tier: 'core',
        baseEnv: { AW_TEST_PROVIDERS: 'postgresql' },
      },
      { label: 'AW_TEST_PROVIDERS empty', tier: 'core', baseEnv: { AW_TEST_PROVIDERS: '   ' } },
    ]
    for (const entry of negativeCases) {
      const units = buildShardExecutionUnits({
        selectedFiles: dualEngineInMemSample,
        tier: entry.tier,
        coverage: false,
        workers: 3,
        weights: {},
        baseEnv: entry.baseEnv,
      })
      expect(
        units.every((u) => u.isolate),
        entry.label,
      ).toBe(true)
    }
  })
})

describe('RFC-634 A1: refresh-backend-timings --merge-base spike damping', () => {
  test('parseRefreshBackendTimingsArgs handles optional --merge-base forms and validates errors', () => {
    expect(
      parseRefreshBackendTimingsArgs(['--tier', 'core', 'artifacts', '123', 'out.json']),
    ).toEqual({
      tier: 'core',
      artifacts: 'artifacts',
      runId: 123,
      output: 'out.json',
    })
    expect(
      parseRefreshBackendTimingsArgs([
        '--tier=all',
        '--merge-base',
        '.github/backend-test-timings.json',
        'artifacts',
        '456',
        'out.json',
      ]),
    ).toEqual({
      tier: 'all',
      artifacts: 'artifacts',
      runId: 456,
      output: 'out.json',
      mergeBase: '.github/backend-test-timings.json',
    })
    expect(
      parseRefreshBackendTimingsArgs([
        '--merge-base=.github/backend-core-test-timings.json',
        'artifacts',
        '789',
        'out.json',
      ]),
    ).toEqual({
      tier: 'all',
      artifacts: 'artifacts',
      runId: 789,
      output: 'out.json',
      mergeBase: '.github/backend-core-test-timings.json',
    })
    expect(() =>
      parseRefreshBackendTimingsArgs(['--merge-base=', 'artifacts', '1', 'out.json']),
    ).toThrow(/--merge-base/)
  })

  test('dampBackendTimings clamps >3x upward spikes above 5s, smooths normal drift, and passes through boundary cases', () => {
    const measured = {
      version: 1 as const,
      files: {
        'packages/backend/tests/a-spike.test.ts': 30_400,
        'packages/backend/tests/b-small-jump.test.ts': 4_500,
        'packages/backend/tests/c-normal.test.ts': 12_000,
        'packages/backend/tests/d-drop.test.ts': 4_000,
        'packages/backend/tests/e-prev-zero.test.ts': 2_500,
        'packages/backend/tests/f-measured-zero.test.ts': 0,
        'packages/backend/tests/g-new-file.test.ts': 7_777,
      },
    }
    // Null baseline => exact pass-through.
    expect(dampBackendTimings(measured, null)).toEqual(measured)

    const previous = {
      version: 1 as const,
      files: {
        'packages/backend/tests/a-spike.test.ts': 1_800,
        'packages/backend/tests/b-small-jump.test.ts': 1_000,
        'packages/backend/tests/c-normal.test.ts': 10_000,
        'packages/backend/tests/d-drop.test.ts': 20_000,
        'packages/backend/tests/e-prev-zero.test.ts': 0,
        'packages/backend/tests/f-measured-zero.test.ts': 3_000,
        'packages/backend/tests/z-deleted.test.ts': 9_999,
      },
    }
    const damped = dampBackendTimings(measured, previous)
    expect(damped.version).toBe(1)
    expect(damped.files).toEqual({
      // 30_400 > 1_800 * 3 && > 5_000 => clamped to 3_600 => 1800*0.35 + 3600*0.65 = 2970
      'packages/backend/tests/a-spike.test.ts': 2_970,
      // 4_500 <= 5_000 => NOT clamped => 1000*0.35 + 4500*0.65 = 3275
      'packages/backend/tests/b-small-jump.test.ts': 3_275,
      // Normal drift => 10000*0.35 + 12000*0.65 = 11300
      'packages/backend/tests/c-normal.test.ts': 11_300,
      // Downward step-change drop (< 0.65 * prev, non-clamped; RFC-704 T1a) => 20000*0.15 + 4000*0.85 = 6400
      'packages/backend/tests/d-drop.test.ts': 6_400,
      // prev <= 0 => exact measured
      'packages/backend/tests/e-prev-zero.test.ts': 2_500,
      // measured === 0 => exact 0
      'packages/backend/tests/f-measured-zero.test.ts': 0,
      // new file => exact measured
      'packages/backend/tests/g-new-file.test.ts': 7_777,
    })
    expect('packages/backend/tests/z-deleted.test.ts' in damped.files).toBe(false)
  })
})

describe('RFC-634 A5: P0 coordinator multi-file current-before / current-after concurrency', () => {
  const cases: readonly TestCase[] = [
    { file: 'packages/backend/tests/p0-f1.test.ts', suite: 'S1', name: 'case 1a' },
    { file: 'packages/backend/tests/p0-f1.test.ts', suite: 'S1', name: 'case 1b' },
    { file: 'packages/backend/tests/p0-f2.test.ts', suite: 'S2', name: 'case 2' },
    { file: 'packages/backend/tests/p0-f3.test.ts', suite: 'S3', name: 'case 3' },
    { file: 'packages/backend/tests/p0-f4.test.ts', suite: 'S4', name: 'case 4' },
    { file: 'packages/backend/tests/p0-f5.test.ts', suite: 'S5', name: 'case 5' },
  ]
  const phases: readonly Phase[] = [
    { id: 'current-before', passes: cases, failures: [] },
    {
      id: 'mutation-1',
      mutation: 'synthetic-m1',
      passes: [],
      failures: [{ test: cases[0]!, diagnostics: [/boom/] }],
    },
    { id: 'current-after', passes: cases, failures: [] },
  ]

  test('partitionBaselinePhase splits multi-file baseline phases into <=4 file-grouped sub-batches and leaves single-file or mutation phases intact', () => {
    const parts = partitionBaselinePhase(phases[0]!, 4)
    expect(parts).toHaveLength(4)
    // Both cases from p0-f1 stay in the same sub-batch.
    const f1Parts = parts.filter((part) =>
      part.passes.some((tc) => tc.file.endsWith('p0-f1.test.ts')),
    )
    expect(f1Parts).toHaveLength(1)
    expect(f1Parts[0]!.passes.filter((tc) => tc.file.endsWith('p0-f1.test.ts'))).toHaveLength(2)
    expect(parts.flatMap((part) => part.passes).length).toBe(cases.length)

    // Mutation phase and single-file phase remain unsplit.
    expect(partitionBaselinePhase(phases[1]!, 4)).toHaveLength(1)
    expect(
      partitionBaselinePhase({ id: 'single', passes: cases.slice(0, 2), failures: [] }, 4),
    ).toHaveLength(1)
    expect(partitionBaselinePhase({ id: 'empty', passes: [], failures: [] }, 4)).toHaveLength(1)
  })

  test('runs baseline sub-batches concurrently on baseEnv, merges logs and results deterministically, and blocks mutations when any sub-batch fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc634-p0-'))
    const sentinel = join(dir, 'sentinel.ts')
    writeFileSync(sentinel, 'export const ok = true\n', 'utf8')
    try {
      const happyDir = join(dir, 'happy')
      let activeBefore = 0
      let peakBefore = 0
      const observedEnvs: (string | undefined)[] = []
      const summary = await runP0Mutations({
        providers: ['sqlite'],
        phases,
        outputDir: happyDir,
        repoRoot: dir,
        sourceFiles: ['sentinel.ts'],
        baseEnv: { RFC634_BASE_SENTINEL: 'shared-base-only' },
        concurrency: 4,
        onLog: () => {},
        runPhaseFn: async (provider, phase, outDir, opts): Promise<PhaseRunResult> => {
          observedEnvs.push(opts?.baseEnv?.RFC634_BASE_SENTINEL)
          if (phase.id.startsWith('current-before.part-')) {
            activeBefore++
            peakBefore = Math.max(peakBefore, activeBefore)
            await new Promise((r) => setTimeout(r, 25))
            activeBefore--
          }
          const logPath = join(outDir, `${provider}-${phase.id}.log`)
          const content = `log:${provider}:${phase.id}\n`
          writeFileSync(logPath, content, 'utf8')
          return {
            provider,
            phase: phase.id,
            mutation: phase.mutation ?? null,
            command: ['bun', 'test', phase.id],
            exitCode: 0,
            signalCode: null,
            durationMs: 10,
            logPath,
            logSha256: createHash('sha256').update(content).digest('hex'),
            valid: true,
            reasons: [],
            expectedPasses: phase.passes.map((tc) => `${tc.suite} [${provider}] > ${tc.name}`),
            expectedFailures: phase.failures.map(
              ({ test: tc }) => `${tc.suite} [${provider}] > ${tc.name}`,
            ),
            actualPasses: phase.passes.map((tc) => `${tc.suite} [${provider}] > ${tc.name}`),
            actualFailures: phase.failures.map(
              ({ test: tc }) => `${tc.suite} [${provider}] > ${tc.name}`,
            ),
            summary: {
              pass: phase.passes.length,
              fail: phase.failures.length,
              expects: phase.passes.length + phase.failures.length,
            },
          }
        },
      })

      expect(summary.passed).toBe(true)
      expect(peakBefore).toBeGreaterThanOrEqual(2)
      expect(observedEnvs.every((val) => val === 'shared-base-only')).toBe(true)
      expect(summary.results).toHaveLength(3)
      expect(summary.results.map((r) => r.phase)).toEqual([
        'current-before',
        'mutation-1',
        'current-after',
      ])
      const beforeResult = summary.results[0]!
      expect(beforeResult.summary).toEqual({ pass: 6, fail: 0, expects: 6 })
      expect(beforeResult.actualPasses).toHaveLength(6)
      expect(existsSync(beforeResult.logPath)).toBe(true)
      const mergedLog = readFileSync(beforeResult.logPath, 'utf8')
      expect(beforeResult.logSha256).toBe(createHash('sha256').update(mergedLog).digest('hex'))
      // Temporary .part-*.log files are removed after deterministic merge.
      expect(readdirSync(happyDir).filter((name) => name.includes('.part-'))).toEqual([])

      // Negative control: one failing sub-batch blocks mutations and marks provider failed.
      const failDir = join(dir, 'fail')
      const executedPhases: string[] = []
      const failedSummary = await runP0Mutations({
        providers: ['sqlite'],
        phases,
        outputDir: failDir,
        repoRoot: dir,
        sourceFiles: ['sentinel.ts'],
        concurrency: 4,
        onLog: () => {},
        runPhaseFn: async (provider, phase, outDir): Promise<PhaseRunResult> => {
          executedPhases.push(phase.id)
          const isBadPart = phase.id === 'current-before.part-2'
          const logPath = join(outDir, `${provider}-${phase.id}.log`)
          const content = `log:${provider}:${phase.id}:${isBadPart ? 'FAIL' : 'OK'}\n`
          writeFileSync(logPath, content, 'utf8')
          return {
            provider,
            phase: phase.id,
            mutation: phase.mutation ?? null,
            command: ['bun', 'test', phase.id],
            exitCode: isBadPart ? 1 : 0,
            signalCode: null,
            durationMs: 5,
            logPath,
            logSha256: createHash('sha256').update(content).digest('hex'),
            valid: !isBadPart,
            reasons: isBadPart ? ['synthetic failure in part-2'] : [],
            expectedPasses: phase.passes.map((tc) => `${tc.suite} [${provider}] > ${tc.name}`),
            expectedFailures: [],
            actualPasses: isBadPart
              ? []
              : phase.passes.map((tc) => `${tc.suite} [${provider}] > ${tc.name}`),
            actualFailures: [],
            summary: {
              pass: isBadPart ? 0 : phase.passes.length,
              fail: isBadPart ? 1 : 0,
              expects: 1,
            },
          }
        },
      })
      expect(failedSummary.passed).toBe(false)
      expect(executedPhases.includes('mutation-1')).toBe(false)
      expect(executedPhases.some((id) => id.startsWith('current-after'))).toBe(false)
      expect(failedSummary.results).toHaveLength(1)
      expect(failedSummary.results[0]!.valid).toBe(false)
      expect(failedSummary.failures[0]).toContain('synthetic failure in part-2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('RFC-634 A9–A10: generic run-backend-file-list multi-worker runner', () => {
  const sampleShared = SHARED_BATCH_POOL_FILES.slice(0, 3)
  const sampleIsolated = [
    'packages/backend/tests/rfc624-test-execution-contracts.test.ts',
    'packages/backend/tests/rfc627-backend-shard-planner.test.ts',
    'packages/backend/tests/rfc627-ci-change-classification.test.ts',
  ]

  test('parseRunBackendFileListArgs validates flags, worker bounds, and path uniqueness', () => {
    expect(
      parseRunBackendFileListArgs([
        '--workers=4',
        '--shared-pool',
        '--seed=99',
        sampleShared[0]!,
        sampleIsolated[0]!,
      ]),
    ).toEqual({
      workers: 4,
      sharedPool: true,
      seed: '99',
      files: [sampleShared[0]!, sampleIsolated[0]!],
    })
    expect(() => parseRunBackendFileListArgs(['--workers=0', sampleShared[0]!])).toThrow()
    expect(() => parseRunBackendFileListArgs(['--workers=9', sampleShared[0]!])).toThrow()
    expect(() => parseRunBackendFileListArgs(['--unknown', sampleShared[0]!])).toThrow()
    expect(() => parseRunBackendFileListArgs([])).toThrow()
    expect(() => parseRunBackendFileListArgs(['scripts/ci/backend-shards.ts'])).toThrow()
    expect(() => parseRunBackendFileListArgs([sampleShared[0]!, sampleShared[0]!])).toThrow(
      /Duplicate/,
    )
  })

  test('buildBackendFileListCommands honors --shared-pool, --workers, --timeout=15000, and lane-preseeded LPT', () => {
    const files = [...sampleShared, ...sampleIsolated]
    const seqPlan = buildBackendFileListCommands(files, { workers: 1, sharedPool: true })
    expect(seqPlan.commands.map((c) => c.channel)).toEqual(['shared', 'isolated'])
    expect(seqPlan.commands[0]!.args.includes('--isolate')).toBe(false)
    expect(seqPlan.commands[0]!.args.includes('--timeout=15000')).toBe(false)
    expect(seqPlan.commands[1]!.args.includes('--isolate')).toBe(true)

    const multiPlan = buildBackendFileListCommands(files, {
      workers: 4,
      sharedPool: true,
      seed: '777',
      weights: {
        [sampleShared[0]!]: 8_000,
        [sampleShared[1]!]: 8_000,
        [sampleShared[2]!]: 8_000,
        [sampleIsolated[0]!]: 9_000,
        [sampleIsolated[1]!]: 8_000,
        [sampleIsolated[2]!]: 7_000,
      },
    })
    expect(multiPlan.commands.every((c) => c.args.includes('--timeout=15000'))).toBe(true)
    expect(multiPlan.commands.every((c) => c.args.includes('--seed=777'))).toBe(true)
    // Shared weight (24s) fills lane 0 so all 3 isolated files get separate lanes 1..3.
    expect(multiPlan.commands.filter((c) => c.channel === 'isolated')).toHaveLength(3)

    const noPoolPlan = buildBackendFileListCommands(files, { workers: 3, sharedPool: false })
    expect(noPoolPlan.shared).toEqual([])
    expect(noPoolPlan.commands.every((c) => c.channel === 'isolated')).toBe(true)
  })

  test('runBackendFileList isolates worker HOME/TMPDIR and propagates non-zero exit codes', async () => {
    const homes = new Set<string>()
    const tmps = new Set<string>()
    const exitOk = await runBackendFileList({
      repoRoot: ROOT,
      files: [...sampleShared, ...sampleIsolated],
      workers: 3,
      sharedPool: true,
      env: { AW_TEST_PROVIDERS: 'sqlite' },
      spawnChannel: async (_cmd, _cwd, env) => {
        if (env.AGENT_WORKFLOW_HOME) homes.add(env.AGENT_WORKFLOW_HOME)
        if (env.TMPDIR) tmps.add(env.TMPDIR)
        await new Promise((r) => setTimeout(r, 15))
        return 0
      },
    })
    expect(exitOk).toBe(0)
    expect(homes.size).toBeGreaterThanOrEqual(2)
    expect(tmps.size).toBeGreaterThanOrEqual(2)
    for (const h of homes) expect(existsSync(h)).toBe(false)

    const exitFail = await runBackendFileList({
      repoRoot: ROOT,
      files: sampleIsolated,
      workers: 2,
      sharedPool: false,
      env: { AW_TEST_PROVIDERS: 'sqlite' },
      spawnChannel: async (cmd) => (cmd.files.includes(sampleIsolated[1]!) ? 1 : 0),
    })
    expect(exitFail).toBe(1)

    await expect(
      runBackendFileList({
        repoRoot: ROOT,
        files: ['packages/backend/tests/definitely-does-not-exist-rfc634.test.ts'],
        workers: 1,
        spawnChannel: async () => 0,
      }),
    ).rejects.toThrow(/Missing backend test file/)
  })
})

describe('RFC-634 Track A9 + Track B1–B3: change classification & dual fail-closed rules', () => {
  test('B1: isVisualSnapshotOnlyPath strictly matches visual baseline PNGs and skips backend/PG/frontend-full/E2E', () => {
    expect(isVisualSnapshotOnlyPath('e2e/visual-regression.spec.ts-snapshots/home-linux.png')).toBe(
      true,
    )
    expect(
      isVisualSnapshotOnlyPath('e2e/rfc250-visual-states.spec.ts-snapshots/clarify-linux.png'),
    ).toBe(true)
    expect(isVisualSnapshotOnlyPath('e2e/visual-regression.spec.ts-snapshots/home.jpg')).toBe(false)
    expect(
      isVisualSnapshotOnlyPath('e2e/visual-regression.spec.ts-snapshots/sub/home-linux.png'),
    ).toBe(false)
    expect(isVisualSnapshotOnlyPath('e2e/other.spec.ts-snapshots/home-linux.png')).toBe(false)
    expect(isVisualSnapshotOnlyPath('e2e/visual-regression.spec.ts')).toBe(false)

    const snapOnly = classifyChangedPaths([
      'e2e/visual-regression.spec.ts-snapshots/home-linux.png',
      'docs/guide.md',
    ])
    expect(snapOnly).toMatchObject({
      mode: 'standard',
      runBackendFull: false,
      runFrontendFull: false,
      runE2e: false,
      runBackendSrcLint: false,
    })

    const snapPlusFrontendTest = classifyChangedPaths([
      'e2e/rfc250-visual-states.spec.ts-snapshots/clarify-linux.png',
      'packages/frontend/tests/app.test.tsx',
    ])
    expect(snapPlusFrontendTest).toMatchObject({
      mode: 'standard',
      runBackendFull: false,
      runFrontendFull: true,
      runE2e: false,
      runBackendSrcLint: false,
    })
  })

  test('B2: isE2eOnlyPath covers e2e/ (excluding visual snapshots) and playwright*.config.ts', () => {
    expect(isE2eOnlyPath('e2e/workflow-editor.spec.ts')).toBe(true)
    expect(isE2eOnlyPath('e2e/helpers/workflowEditor.ts')).toBe(true)
    expect(isE2eOnlyPath('playwright.config.ts')).toBe(true)
    expect(isE2eOnlyPath('playwright.visual.config.ts')).toBe(true)
    expect(isE2eOnlyPath('e2e/visual-regression.spec.ts-snapshots/home-linux.png')).toBe(false)
    expect(isE2eOnlyPath('packages/backend/src/main.ts')).toBe(false)

    const e2eOnly = classifyChangedPaths([
      'e2e/workflow-editor.spec.ts',
      'e2e/visual-regression.spec.ts-snapshots/home-linux.png',
      'docs/guide.md',
    ])
    expect(e2eOnly).toMatchObject({
      mode: 'standard',
      runBackendFull: false,
      runFrontendFull: false,
      runE2e: true,
      runBackendSrcLint: false,
    })
  })

  test('A9: isBackendSrcLintTriggerPath and runBackendSrcLint gating (forced true on full & failClosedFull)', () => {
    for (const trigger of [
      'tsconfig.base.json',
      'packages/backend/tsconfig.json',
      'packages/backend/tsconfig.promises.json',
      'packages/shared/tsconfig.json',
      'packages/backend/src/platform/background/daemonCadence.ts',
      'packages/backend/db/migrations/0001.sql',
      'packages/shared/src/index.ts',
      'eslint.promises.config.js',
      'package.json',
      'packages/backend/package.json',
      'packages/shared/package.json',
      'bun.lock',
      '.github/workflows/ci.yml',
      '.github/workflows/ci-work.yml',
      'scripts/ci/e2e-shards.ts',
    ]) {
      expect(isBackendSrcLintTriggerPath(trigger), trigger).toBe(true)
    }
    for (const nonTrigger of [
      'packages/frontend/src/App.tsx',
      'packages/backend/tests/smoke.test.ts',
      'e2e/a11y.spec.ts',
      'e2e/visual-regression.spec.ts-snapshots/home-linux.png',
      'docs/env-flags.md',
    ]) {
      expect(isBackendSrcLintTriggerPath(nonTrigger), nonTrigger).toBe(false)
    }

    // Standard backend test-only diff skips lint:promises.
    expect(classifyChangedPaths(['packages/backend/tests/smoke.test.ts']).runBackendSrcLint).toBe(
      false,
    )
    // Single non-imported migration test takes targeted mode with PG enabled;
    // mode=full (e.g. imported migration fixture test) forces runBackendSrcLint=true.
    const migrationTargeted = classifyChangedPaths([
      'packages/backend/tests/rfc395-v3-sink.test.ts',
    ])
    expect(migrationTargeted.mode).toBe('standard')
    expect(migrationTargeted.backendTestMode).toBe('targeted')
    expect(migrationTargeted.targetedBackendNeedsPg).toBe(true)
    const migrationFull = classifyChangedPaths([
      'packages/backend/tests/rfc395-v2-generic-fixtures.test.ts',
    ])
    expect(migrationFull.mode).toBe('full')
    expect(migrationFull.runBackendSrcLint).toBe(true)
    // Fail-closed resolution forces runBackendSrcLint=true.
    const forcedFull = resolveCiClassification({
      eventName: 'workflow_dispatch',
      payload: {},
      dispatchMode: 'full',
      headSha: '1'.repeat(40),
      repository: 'wangbinquan/agent-workflow',
      currentRunId: 1,
      git: () => ({ status: 1, stdout: '', stderr: '' }),
      listCompletedMainPushRuns: () => null,
    })
    expect(forcedFull.mode).toBe('full')
    expect(forcedFull.runBackendSrcLint).toBe(true)
  })

  test('B3: every scripts/ci/* file is classified with dual fail-closed semantics (unknown -> full + runFrontendFull)', () => {
    const fullCiScripts = FULL_TRIGGER_EXACT_PATHS.filter((p) => p.startsWith('scripts/ci/'))
    expect(fullCiScripts).toHaveLength(8)
    expect(STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS).toHaveLength(10)
    expect(STANDARD_ONLY_FRONTEND_CI_SCRIPTS).toHaveLength(3)
    expect(STANDARD_ONLY_CI_SCRIPTS).toHaveLength(13)

    const diskCiScripts = readdirSync(resolve(ROOT, 'scripts/ci'))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `scripts/ci/${name}`)
      .sort((a, b) => a.localeCompare(b))
    const classifiedCiScripts: string[] = [...fullCiScripts, ...STANDARD_ONLY_CI_SCRIPTS].sort(
      (a, b) => a.localeCompare(b),
    )
    expect(classifiedCiScripts).toEqual(diskCiScripts)
    // RFC-707: edits to any evidence input must still exercise Linux Chromium.
    for (const source of [
      'scripts/ci/e2e-capability-evidence.ts',
      'packages/backend/tests/architecture/capabilityLedger.ts',
      'architecture/e2e-capability-ledger.json',
    ]) {
      expect(classifyChangedPaths([source]).runE2e, source).toBe(true)
    }

    for (const script of STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS) {
      expect(existsSync(resolve(ROOT, script)), script).toBe(true)
      expect(isFullTriggerPath(script), script).toBe(false)
      expect(isFrontendFullTriggerPath(script), script).toBe(false)
      const res = classifyChangedPaths([script])
      expect(res, script).toMatchObject({
        mode: 'standard',
        runBackendFull: true,
        runFrontendFull: false,
        runBackendSrcLint: true,
      })
    }
    for (const script of STANDARD_ONLY_FRONTEND_CI_SCRIPTS) {
      expect(existsSync(resolve(ROOT, script)), script).toBe(true)
      expect(isFullTriggerPath(script), script).toBe(false)
      expect(isFrontendFullTriggerPath(script), script).toBe(true)
      const res = classifyChangedPaths([script])
      expect(res, script).toMatchObject({
        mode: 'standard',
        runBackendFull: true,
        runFrontendFull: true,
        runBackendSrcLint: true,
      })
    }
    for (const script of fullCiScripts) {
      expect(existsSync(resolve(ROOT, script)), script).toBe(true)
      expect(isFullTriggerPath(script), script).toBe(true)
      expect(isFrontendFullTriggerPath(script), script).toBe(true)
      const res = classifyChangedPaths([script])
      expect(res, script).toMatchObject({
        mode: 'full',
        runBackendFull: true,
        runFrontendFull: true,
        runBackendSrcLint: true,
      })
    }

    // Negative control: unknown future script fails closed to BOTH mode=full AND runFrontendFull=true.
    const unknown = classifyChangedPaths(['scripts/ci/future-unclassified-helper.ts'])
    expect(unknown).toMatchObject({
      mode: 'full',
      runBackendFull: true,
      runFrontendFull: true,
      runE2e: true,
      runBackendSrcLint: true,
    })
  })
})

describe('RFC-634 A4 / A8 / A9: PG tmpfs tuning, dual catalog cache isolation, tsconfig.promises & daemonCadence', () => {
  test('ci-postgresql-service.sh tunes tmpfs + memory flags while preserving template0, work_mem, and autovacuum defaults', () => {
    const script = readFileSync(resolve(ROOT, '.github/scripts/ci-postgresql-service.sh'), 'utf8')
    expect(script).toContain('--tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=4g')
    expect(script).toContain('-c max_connections=300')
    expect(script).toContain('-c shared_buffers=256MB')
    expect(script).toContain('-c fsync=off')
    expect(script).toContain('-c synchronous_commit=off')
    expect(script).toContain('-c full_page_writes=off')
    expect(script).toContain('-c wal_level=minimal')
    expect(script).toContain('-c max_wal_senders=0')
    expect(script).toContain('-c checkpoint_timeout=15min')
    expect(script).toContain('-c max_wal_size=512MB')
    expect(script).toContain('--health-interval 1s')
    expect(script).toContain('postgres:17')
    expect(script).toContain('--env "POSTGRES_DB=$pg_database"')
    expect(script).not.toMatch(/-c\s+work_mem=/)
    expect(script).not.toMatch(/-c\s+autovacuum=off/)
  })

  test('workflows isolate op-source-catalogs-v2 and v3-history-catalogs-v1 without pre-creating V3 dir or caching AW_TEST_FIXTURE_CACHE_DIR', () => {
    const ciWork = parseYaml(
      readFileSync(resolve(ROOT, '.github/workflows/ci-work.yml'), 'utf8'),
    ) as {
      jobs: Record<
        string,
        {
          env?: Record<string, string>
          steps: {
            name?: string
            uses?: string
            with?: { path?: string; key?: string }
            run?: string
          }[]
        }
      >
    }
    const nightly = parseYaml(
      readFileSync(resolve(ROOT, '.github/workflows/backend-full-nightly.yml'), 'utf8'),
    ) as {
      jobs: Record<
        string,
        {
          env?: Record<string, string>
          steps: {
            name?: string
            uses?: string
            with?: { path?: string; key?: string }
            run?: string
          }[]
        }
      >
    }

    const pgJob = ciWork.jobs['test-backend-postgresql']!
    const migJob = ciWork.jobs['test-backend-migration']!
    const nightlyJob = nightly.jobs['test-backend-full']!

    // All 3 PG jobs cache op-source-catalogs-v2.
    for (const [label, job] of [
      ['test-backend-postgresql', pgJob],
      ['test-backend-migration', migJob],
      ['backend-full-nightly', nightlyJob],
    ] as const) {
      const opCache = job.steps.find((s) => s.with?.key?.startsWith('op-source-catalogs-v2-'))
      expect(opCache?.with?.path, label).toContain('aw-op-source-catalogs')
      // AW_TEST_FIXTURE_CACHE_DIR must NEVER be cached across runs.
      const badFixtureCache = job.steps.find((s) => s.with?.path?.includes('aw-test-fixtures'))
      expect(badFixtureCache, label).toBeUndefined()
    }

    // Only migration + nightly cache v3-history-catalogs-v1, and neither pre-creates the dir.
    expect(
      pgJob.steps.find((s) => s.with?.key?.startsWith('v3-history-catalogs-v1-')),
    ).toBeUndefined()
    for (const [label, job] of [
      ['test-backend-migration', migJob],
      ['backend-full-nightly', nightlyJob],
    ] as const) {
      const v3Cache = job.steps.find((s) => s.with?.key?.startsWith('v3-history-catalogs-v1-'))
      expect(v3Cache?.with?.path, label).toContain('aw-v3-history-catalogs')
      const setsV3Env =
        job.env?.AW_V3_HISTORY_CATALOG_CACHE_DIR?.includes('aw-v3-history-catalogs') ||
        job.steps.some((s) => s.run?.includes('AW_V3_HISTORY_CATALOG_CACHE_DIR='))
      expect(setsV3Env, label).toBe(true)
      const preMkdir = job.steps.find(
        (s) => s.run?.includes('mkdir') && s.run.includes('aw-v3-history-catalogs'),
      )
      expect(preMkdir, label).toBeUndefined()
    }

    // ci-timings.yml wraps --merge-base with a backwards-compatible grep check on all 3 backend jobs.
    const ciTimingsRaw = readFileSync(resolve(ROOT, '.github/workflows/ci-timings.yml'), 'utf8')
    const grepMatches = ciTimingsRaw.match(/grep -q -- '--merge-base'/g) ?? []
    expect(grepMatches.length).toBeGreaterThanOrEqual(3)
  })

  test('tsconfig.promises.json is standalone non-incremental while backend tsconfig.json has no composite', () => {
    const promisesTs = JSON.parse(
      readFileSync(resolve(ROOT, 'packages/backend/tsconfig.promises.json'), 'utf8'),
    ) as {
      extends?: string
      compilerOptions?: { incremental?: boolean; noEmit?: boolean; types?: string[] }
      include?: string[]
    }
    expect(promisesTs.extends).toBe('../../tsconfig.base.json')
    expect(promisesTs.compilerOptions?.incremental).toBe(false)
    expect(promisesTs.compilerOptions?.noEmit).toBe(true)
    expect(promisesTs.compilerOptions?.types).toEqual(['bun'])
    expect(promisesTs.include).toEqual(['src/**/*', 'db/**/*'])

    const backendTs = JSON.parse(
      readFileSync(resolve(ROOT, 'packages/backend/tsconfig.json'), 'utf8'),
    ) as { compilerOptions?: { composite?: boolean } }
    expect(backendTs.compilerOptions?.composite).toBeUndefined()
  })

  test('effectiveObserverPollIntervalMs lives in daemonCadence.ts, is re-exported by eventStore.ts, and is wired into playbookStepCoordinator.ts', () => {
    expect(effectiveObserverPollIntervalMs).toBe(eventStoreReexportObserverPollMs)
    expect(effectiveObserverPollIntervalMs(30_000)).toBe(30_000)

    const coordinatorSrc = readFileSync(
      resolve(
        ROOT,
        'packages/backend/src/modules/development-automation/application/playbookStepCoordinator.ts',
      ),
      'utf8',
    )
    expect(coordinatorSrc).toContain("from '@/platform/background/daemonCadence'")
    expect(coordinatorSrc).toContain('effectiveObserverPollIntervalMs(')
  })
})
