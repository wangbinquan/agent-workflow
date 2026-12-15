// RFC-635 hosted acceptance (2026-12-02): on a small-memory runner a memory-heavy test file runs
// in a process of its own, before the worker pool, with nothing else running.
//
// The defect this locks. RFC-635 moved the macOS backend nightly from 18 serial shards to 6 shards
// with several workers. On shard 2 the shared read-only unit — 206 files in one process, among them
// `rfc629-shared-program-guards`, which builds two complete TypeScript programs with their type
// checkers — needs 4.5 GB, and it ran next to one or two other workers on a runner with 7 GB. The
// machine paged: the unit took 477 to 753 s (68 s on a 64 GB machine) and the tests that read the
// source tree passed their 15 to 30 s limits (backend-macos-nightly runs 46898864471 and
// 46918116011; seven timeouts in the second). Measured peak memory footprints: the type-checker
// file alone 3.5 GB, the unit without it 2.4 GB, an ordinary isolated unit 0.6 GB.
//
// The list was one file short at first. `rfc629-ci-optimization-invariants` needs 3.4 GB alone and
// was not on it, because only the unit that had failed was measured. One night later the refreshed
// timing baselines put it into another shard's shared unit, and one of its tests ran 32.9 s against
// a limit of 30 (backend-macos-nightly 47027947903). All 2,552 files of the five shared pools were
// then measured alone: these two are the only ones at or above 2 GB.
//
// What is asserted: the split itself (`splitMemoryHeavyUnits`), also for two heavy files in one
// unit; that the runner applies it only below `LOW_MEMORY_RUNNER_BYTES` and only with more than one
// worker; that the exclusive unit has ended before any other unit starts while the rest still runs
// in parallel; that the listed files exist, include both measured files and would otherwise share a
// process; and how a child's peak memory is reported.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_MIGRATION_FILE_MS } from '../../../scripts/ci/backend-shards'
import { SHARED_BATCH_POOL_FILES } from '../../../scripts/ci/backend-shared-pool'
import {
  LOW_MEMORY_RUNNER_BYTES,
  MEMORY_HEAVY_BACKEND_TEST_FILES,
  peakRssMegabytes,
  runBackendShard,
  splitMemoryHeavyUnits,
  type ShardExecutionUnit,
} from '../../../scripts/ci/run-backend-shard'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const GIB = 1024 ** 3
const HEAVY = MEMORY_HEAVY_BACKEND_TEST_FILES[0]!
const SECOND_HEAVY = 'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts'
const ORDINARY = SHARED_BATCH_POOL_FILES.filter(
  (file) => !MEMORY_HEAVY_BACKEND_TEST_FILES.includes(file),
)
const SHARED_A = ORDINARY[0]!
const SHARED_B = ORDINARY[1]!
const ISOLATED = [
  'packages/backend/tests/rfc635-fixture-isolated-a.test.ts',
  'packages/backend/tests/rfc635-fixture-isolated-b.test.ts',
  'packages/backend/tests/rfc635-fixture-isolated-c.test.ts',
  'packages/backend/tests/rfc635-fixture-isolated-d.test.ts',
]

function unit(overrides: Partial<ShardExecutionUnit> & Pick<ShardExecutionUnit, 'files'>) {
  return {
    label: 'shared-readonly',
    isolate: false,
    weightMs: 0,
    usesPg: false,
    ...overrides,
  } satisfies ShardExecutionUnit
}

describe('RFC-635 memory-heavy files on a small runner — the split', () => {
  test('the listed files exist and the threshold lies between the macOS and the Ubuntu runner', () => {
    expect(MEMORY_HEAVY_BACKEND_TEST_FILES.length).toBeGreaterThanOrEqual(1)
    for (const file of MEMORY_HEAVY_BACKEND_TEST_FILES) {
      expect(existsSync(resolve(REPO_ROOT, file)), file).toBe(true)
    }
    expect(new Set(MEMORY_HEAVY_BACKEND_TEST_FILES).size).toBe(
      MEMORY_HEAVY_BACKEND_TEST_FILES.length,
    )
    // Both files measured at 2 GB or more are listed, the second one being the file whose test
    // timed out in backend-macos-nightly 47027947903 while it was missing here.
    expect(MEMORY_HEAVY_BACKEND_TEST_FILES).toContain(
      'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts',
    )
    expect(MEMORY_HEAVY_BACKEND_TEST_FILES).toContain(SECOND_HEAVY)
    // Listing a file only matters while it would otherwise run inside a shared process.
    const sharedPool: readonly string[] = SHARED_BATCH_POOL_FILES
    for (const file of MEMORY_HEAVY_BACKEND_TEST_FILES) {
      expect(sharedPool.includes(file), file).toBe(true)
    }
    expect(7 * GIB).toBeLessThan(LOW_MEMORY_RUNNER_BYTES)
    expect(16 * GIB).toBeGreaterThan(LOW_MEMORY_RUNNER_BYTES)
  })

  test('a heavy file leaves its unit for an exclusive unit of its own; the rest of the unit and the other units stay', () => {
    const shared = unit({ files: [SHARED_A, HEAVY, SHARED_B], weightMs: 100_000, usesPg: false })
    const isolated = unit({
      label: 'isolated-1',
      isolate: true,
      files: [ISOLATED[0]!],
      weightMs: 5_000,
      usesPg: true,
    })
    const result = splitMemoryHeavyUnits(
      [shared, isolated],
      { [HEAVY]: 40_000, [SHARED_A]: 30_000, [SHARED_B]: 30_000 },
      'core',
    )
    expect(result).toHaveLength(3)
    // Exclusive units come first.
    expect(result[0]).toEqual({
      label: 'memory-heavy-1',
      isolate: false,
      files: [HEAVY],
      weightMs: 40_000,
      usesPg: false,
      exclusive: true,
    })
    expect(result[1]).toEqual({
      label: 'shared-readonly',
      isolate: false,
      files: [SHARED_A, SHARED_B],
      weightMs: 60_000,
      usesPg: false,
    })
    // A unit that holds no heavy file is the very same object.
    expect(result[2]).toBe(isolated)
  })

  test('two heavy files in one unit each get an exclusive unit; the unit keeps the rest and loses both weights', () => {
    expect(SECOND_HEAVY).not.toBe(HEAVY)
    const shared = unit({
      files: [SHARED_A, SECOND_HEAVY, SHARED_B, HEAVY],
      weightMs: 100_000,
      usesPg: false,
    })
    const result = splitMemoryHeavyUnits(
      [shared],
      { [HEAVY]: 40_000, [SECOND_HEAVY]: 25_000, [SHARED_A]: 20_000, [SHARED_B]: 15_000 },
      'core',
    )
    // One at a time, in the order the unit lists them; never two heavy files in one process.
    expect(result.map((u) => [u.label, u.files, u.exclusive ?? false, u.weightMs])).toEqual([
      ['memory-heavy-1', [SECOND_HEAVY], true, 25_000],
      ['memory-heavy-2', [HEAVY], true, 40_000],
      ['shared-readonly', [SHARED_A, SHARED_B], false, 35_000],
    ])
  })

  test('the file keeps the mode and environment flags of the unit it came from', () => {
    const [exclusive] = splitMemoryHeavyUnits(
      [
        unit({
          label: 'isolated-pg-1',
          isolate: true,
          usesPg: true,
          sharedAppPool: true,
          files: [HEAVY, ISOLATED[0]!],
          weightMs: 50_000,
        }),
      ],
      { [HEAVY]: 40_000 },
      'core',
    )
    expect(exclusive).toMatchObject({
      files: [HEAVY],
      isolate: true,
      usesPg: true,
      sharedAppPool: true,
      exclusive: true,
    })
  })

  test('a unit that held only the heavy file is replaced, and an unknown weight takes the tier default', () => {
    const core = splitMemoryHeavyUnits([unit({ files: [HEAVY], weightMs: 7 })], {}, 'core')
    expect(core).toHaveLength(1)
    expect(core[0]).toMatchObject({ files: [HEAVY], weightMs: 1_000, exclusive: true })
    const migration = splitMemoryHeavyUnits([unit({ files: [HEAVY] })], {}, 'migration')
    expect(migration[0]!.weightMs).toBe(DEFAULT_MIGRATION_FILE_MS)
  })

  test('units without a heavy file are returned unchanged; the remaining weight never goes below zero', () => {
    const a = unit({ files: [SHARED_A], weightMs: 10 })
    const b = unit({ label: 'isolated-1', isolate: true, files: [ISOLATED[0]!], weightMs: 20 })
    const unchanged = splitMemoryHeavyUnits([a, b], {}, 'core')
    expect(unchanged).toHaveLength(2)
    expect(unchanged[0]).toBe(a)
    expect(unchanged[1]).toBe(b)

    const underweighted = splitMemoryHeavyUnits(
      [unit({ files: [HEAVY, SHARED_A], weightMs: 500 })],
      { [HEAVY]: 40_000 },
      'core',
    )
    expect(underweighted[1]).toMatchObject({ files: [SHARED_A], weightMs: 0 })
  })
})

describe('RFC-635 memory-heavy files on a small runner — the runner', () => {
  interface Observed {
    readonly files: readonly string[]
    readonly command: readonly string[]
    readonly startedAfter: number
    readonly runningAtStart: number
  }

  /** Runs one fake shard and records, for every spawned unit, what ran and what ran beside it. */
  async function observe(options: { workers: number; totalMemoryBytes: number }) {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-memory-heavy-'))
    const fakeRepo = join(dir, 'repo')
    const timingsOut = join(dir, 'out.json')
    const files = [HEAVY, SHARED_A, SHARED_B, ...ISOLATED]
    try {
      for (const rel of files) {
        const abs = resolve(fakeRepo, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, '')
      }
      const observed: Observed[] = []
      let running = 0
      let ended = 0
      let maxRunning = 0
      const result = await runBackendShard(
        {
          tier: 'core',
          current: 1,
          total: 1,
          seed: '7',
          timingsOut,
          coverage: false,
          workers: options.workers,
        },
        fakeRepo,
        async (command) => {
          const unitFiles = command.filter((arg) => arg.startsWith('packages/backend/tests/'))
          observed.push({
            files: unitFiles,
            command,
            startedAfter: ended,
            runningAtStart: running,
          })
          running++
          maxRunning = Math.max(maxRunning, running)
          await Bun.sleep(40)
          const timingsFlag = command.find((arg) => arg.startsWith('--timings='))!
          writeFileSync(
            timingsFlag.slice('--timings='.length),
            JSON.stringify({ version: 1, files: Object.fromEntries(unitFiles.map((f) => [f, 5])) }),
          )
          running--
          ended++
          return 0
        },
        {
          baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
          totalMemoryBytes: options.totalMemoryBytes,
        },
      )
      const merged = JSON.parse(readFileSync(timingsOut, 'utf8')) as {
        files: Record<string, number>
      }
      return { result, observed, maxRunning, mergedFiles: Object.keys(merged.files).sort() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test('7 GB and two workers: the heavy file runs first and alone, then the others in parallel', async () => {
    const { result, observed, maxRunning, mergedFiles } = await observe({
      workers: 2,
      totalMemoryBytes: 7 * GIB,
    })
    expect(result.exitCode).toBe(0)

    const heavyRuns = observed.filter((entry) => entry.files.includes(HEAVY))
    expect(heavyRuns).toHaveLength(1)
    const heavyRun = heavyRuns[0]!
    expect(heavyRun.files).toEqual([HEAVY])
    // First to start, with nothing running.
    expect(observed[0]).toBe(heavyRun)
    expect(heavyRun.runningAtStart).toBe(0)
    // It keeps the scaled per-test default of a multi-worker run.
    expect(heavyRun.command).toContain('--timeout=15000')

    // Every other unit starts only after it has ended.
    const others = observed.filter((entry) => entry !== heavyRun)
    expect(others.length).toBeGreaterThanOrEqual(2)
    for (const entry of others) {
      expect(entry.startedAfter, entry.files.join(',')).toBeGreaterThanOrEqual(1)
      expect(entry.files).not.toContain(HEAVY)
    }
    // The pool still runs two units at a time afterwards.
    expect(maxRunning).toBe(2)

    // Nothing is lost or run twice: every file is in exactly one unit and in the merged timings.
    const all = observed.flatMap((entry) => entry.files).sort()
    const expected = [HEAVY, SHARED_A, SHARED_B, ...ISOLATED].sort()
    expect(all).toEqual(expected)
    expect(mergedFiles).toEqual(expected)
  })

  test('16 GB: the heavy file is split into its own non-exclusive unit so it runs concurrently and frees RAM immediately', async () => {
    const { result, observed, mergedFiles } = await observe({
      workers: 2,
      totalMemoryBytes: 16 * GIB,
    })
    expect(result.exitCode).toBe(0)
    const heavyRun = observed.find((entry) => entry.files.includes(HEAVY))!
    expect(heavyRun.files).toEqual([HEAVY])
    expect(heavyRun.command).not.toContain('--isolate')
    const sharedRest = observed.find((entry) => entry.files.includes(SHARED_A))!
    expect([...sharedRest.files].sort()).toEqual([SHARED_A, SHARED_B].sort())
    expect(sharedRest.command).not.toContain('--isolate')
    // Non-exclusive: two units are under way concurrently before any has ended.
    expect(observed.filter((entry) => entry.startedAfter === 0).length).toBeGreaterThanOrEqual(2)
    expect(mergedFiles).toEqual([HEAVY, SHARED_A, SHARED_B, ...ISOLATED].sort())
  })

  test('7 GB and one worker: nothing runs side by side, so nothing is set apart', async () => {
    const { result, observed, maxRunning } = await observe({
      workers: 1,
      totalMemoryBytes: 7 * GIB,
    })
    expect(result.exitCode).toBe(0)
    expect(maxRunning).toBe(1)
    const heavyRun = observed.find((entry) => entry.files.includes(HEAVY))!
    expect([...heavyRun.files].sort()).toEqual([HEAVY, SHARED_A, SHARED_B].sort())
  })

  test('a failing exclusive unit does not stop the rest, and its exit code is the result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc635-memory-heavy-fail-'))
    const fakeRepo = join(dir, 'repo')
    try {
      const files = [HEAVY, SHARED_A, ...ISOLATED]
      for (const rel of files) {
        const abs = resolve(fakeRepo, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, '')
      }
      const ran: string[][] = []
      const result = await runBackendShard(
        {
          tier: 'core',
          current: 1,
          total: 1,
          seed: '9',
          timingsOut: join(dir, 'out.json'),
          coverage: false,
          workers: 2,
        },
        fakeRepo,
        async (command) => {
          const unitFiles = command.filter((arg) => arg.startsWith('packages/backend/tests/'))
          ran.push(unitFiles)
          return unitFiles.includes(HEAVY) ? 3 : 0
        },
        { baseEnv: { AW_TEST_PROVIDERS: 'sqlite' }, totalMemoryBytes: 7 * GIB },
      )
      expect(result.exitCode).toBe(3)
      expect(ran[0]).toEqual([HEAVY])
      expect(ran.flat().sort()).toEqual([...files].sort())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('RFC-635 peak memory of a unit', () => {
  test('bytes and kilobytes both come out as megabytes; unknown figures are left out', () => {
    // macOS reports bytes: 4.5 GB.
    expect(peakRssMegabytes(4_487_518_232)).toBe(4280)
    // The same amount in kilobytes, as Linux reports it.
    expect(peakRssMegabytes(4_382_342)).toBe(4280)
    // The smallest process a test run can be, in each unit.
    expect(peakRssMegabytes(33_718_272)).toBe(32)
    expect(peakRssMegabytes(32_928)).toBe(32)
    expect(peakRssMegabytes(undefined)).toBeUndefined()
    expect(peakRssMegabytes(0)).toBeUndefined()
    expect(peakRssMegabytes(-1)).toBeUndefined()
    expect(peakRssMegabytes(Number.NaN)).toBeUndefined()
  })
})
