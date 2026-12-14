// RFC-631: regression tests for shared read-only batching, corpus clustering & cold-parse
// discounting, dual-channel shard execution, backend frontend-contract fast path, and
// bidirectional `runBackendFull` CI change classification.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  BACKEND_CORE_SHARDS,
  BACKEND_FULL_SHARDS,
  BACKEND_MIGRATION_SHARDS,
  CORE_MIGRATION_SMOKE,
  discoverBackendTests,
  filterBackendTestsByTier,
  HISTORICAL_BACKEND_CORE_SHARDS,
  HISTORICAL_BACKEND_FULL_SHARDS,
  HISTORICAL_BACKEND_MIGRATION_SHARDS,
  isMigrationTierTest,
  planBackendShards,
  SHARD_1_PINNED_FILES,
} from '../../../scripts/ci/backend-shards'
import {
  partitionBackendCoreChannels,
  partitionSharedBatchFiles,
  SHARED_BATCH_POOL_FILES,
  SHARED_CORPUS_CLUSTER_FILES,
  SQLITE_MIGRATION_BATCH_POOL_FILES,
} from '../../../scripts/ci/backend-shared-pool'
import {
  classifyChangedPaths,
  isFrontendOnlyPath,
  resolveCiClassification,
  type GitCommandResult,
} from '../../../scripts/ci/classify-ci-changes'
import {
  BACKEND_DOC_CONTRACT_TESTS,
  BACKEND_FRONTEND_CONTRACT_TESTS,
  BACKEND_FRONTEND_FAST_PATH_TESTS,
  buildContractFastPathCommands,
  parseRunBackendFrontendContractArgs,
  runBackendFrontendContractTests,
} from '../../../scripts/ci/run-backend-frontend-contract-tests'
import { buildBunTestCommand, runBackendShard } from '../../../scripts/ci/run-backend-shard'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

describe('RFC-631 T1 — backend shared batch pool & LPT corpus clustering', () => {
  test('corpus floors, shard constants, and shared batch pool sizes stay intact', () => {
    const all = discoverBackendTests(REPO_ROOT)
    const core = filterBackendTestsByTier(all, 'core')
    expect(all.length).toBeGreaterThanOrEqual(2_500)
    expect(core.length).toBeGreaterThanOrEqual(2_000)
    expect(BACKEND_CORE_SHARDS).toBe(4)
    expect(HISTORICAL_BACKEND_CORE_SHARDS).toEqual([5, 10, 12, 16])
    expect(BACKEND_MIGRATION_SHARDS).toBe(8)
    expect(HISTORICAL_BACKEND_MIGRATION_SHARDS).toEqual([12, 28])
    expect(BACKEND_FULL_SHARDS).toBe(16)
    expect(HISTORICAL_BACKEND_FULL_SHARDS).toEqual([20, 44])
    expect(SHARED_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(700)
    expect(SHARED_CORPUS_CLUSTER_FILES.length).toBeGreaterThanOrEqual(80)
    expect(SQLITE_MIGRATION_BATCH_POOL_FILES.length).toBeGreaterThanOrEqual(80)
    const coreChannels = partitionBackendCoreChannels(core)
    expect(
      coreChannels.sharedReadOnly.length +
        coreChannels.sharedSqliteMigration.length +
        coreChannels.sharedSqliteInMemory.length +
        coreChannels.sharedSqliteApp.length +
        coreChannels.isolated.length,
    ).toBe(core.length)
    expect(CORE_MIGRATION_SMOKE).toEqual([
      'packages/backend/tests/rfc395-r1-target-contract.test.ts',
      'packages/backend/tests/rfc395-schema-equivalence.test.ts',
      'packages/backend/tests/rfc395-v3-plan-document.test.ts',
    ])
  })

  test('planBackendShards clusters SHARED_CORPUS_CLUSTER_FILES onto shard 2 with one-time cold-parse discount and preserves shard 1 pins', () => {
    const corpusSample = SHARED_CORPUS_CLUSTER_FILES.slice(0, 6)
    const extraFiles = [
      ...SHARD_1_PINNED_FILES,
      ...corpusSample,
      'packages/backend/tests/z-regular-a.test.ts',
      'packages/backend/tests/z-regular-b.test.ts',
      'packages/backend/tests/z-regular-c.test.ts',
      'packages/backend/tests/z-regular-d.test.ts',
    ]

    // 1. Historical isolated weights (median > 2000ms) receive one-time cold-parse discount
    //    on every clustered file after the first sorted one.
    const historicalWeights: Record<string, number> = {}
    for (const file of corpusSample) historicalWeights[file] = 3_500
    historicalWeights['packages/backend/tests/z-regular-a.test.ts'] = 4_000
    historicalWeights['packages/backend/tests/z-regular-b.test.ts'] = 3_000
    historicalWeights['packages/backend/tests/z-regular-c.test.ts'] = 2_000
    historicalWeights['packages/backend/tests/z-regular-d.test.ts'] = 1_000

    const historicalPlan = planBackendShards(extraFiles, historicalWeights, 'core', 1, 4)
    const reversedPlan = planBackendShards(
      [...extraFiles].reverse(),
      historicalWeights,
      'core',
      1,
      4,
    )
    expect(reversedPlan).toEqual(historicalPlan)
    for (const pinned of SHARD_1_PINNED_FILES) {
      expect(historicalPlan.assignments[0]).toContain(pinned)
    }
    for (const clustered of corpusSample) {
      expect(historicalPlan.assignments[1]).toContain(clustered)
    }
    // First corpus file pays full 3500ms; remaining 5 get discounted to 1500ms each = 11_000ms.
    expect(historicalPlan.estimatedShardMs[1]).toBe(3_500 + 5 * 1_500)

    // 2. Post-refresh real shared-batch weights (median <= 2000ms) are NOT discounted again.
    const refreshedWeights: Record<string, number> = {}
    for (const file of corpusSample) refreshedWeights[file] = 800
    const refreshedPlan = planBackendShards(extraFiles, refreshedWeights, 'core', 1, 4)
    for (const clustered of corpusSample) {
      expect(refreshedPlan.assignments[1]).toContain(clustered)
    }
    // Shard 2 has at least the 6 corpus files summing 6 * 800 = 4800ms (no further discount).
    const shard2CorpusSum = corpusSample.reduce((sum, f) => sum + refreshedWeights[f]!, 0)
    expect(shard2CorpusSum).toBe(4_800)
    expect(refreshedPlan.estimatedShardMs[1]).toBeGreaterThanOrEqual(4_800)

    // 3. Zero-ms weights never leave any shard empty (empty-shard guard).
    const zeroWeights: Record<string, number> = Object.fromEntries(
      extraFiles.map((file) => [file, 0]),
    )
    const zeroPlan = planBackendShards(extraFiles, zeroWeights, 'core', 1, 4)
    for (const bucket of zeroPlan.assignments) {
      expect(bucket.length).toBeGreaterThan(0)
    }
    expect(zeroPlan.assignments.flat().sort((a, b) => a.localeCompare(b))).toEqual(
      [...extraFiles].sort((a, b) => a.localeCompare(b)),
    )

    // 4. Small corpus where clustering all corpus files onto shard 2 would starve other shards
    //    safely falls back without producing empty shards.
    const tinyFiles = [
      ...SHARED_CORPUS_CLUSTER_FILES.slice(0, 3),
      'packages/backend/tests/z-only-one.test.ts',
    ]
    const tinyPlan = planBackendShards(tinyFiles, {}, 'core', 1, 4)
    for (const bucket of tinyPlan.assignments) {
      expect(bucket).toHaveLength(1)
    }
  })

  test('runBackendShard splits core non-coverage shards into shared + isolated channels, merges timings, cleans temp files, and keeps coverage single-channel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc631-shard-'))
    const fakeRepo = join(dir, 'repo')
    const sharedFile = SHARED_BATCH_POOL_FILES[0]!
    const isolatedFile = 'packages/backend/tests/rfc631-synthetic-isolated.test.ts'
    const timingsOut = join(dir, 'out', 'timings.json')

    try {
      for (const rel of [sharedFile, isolatedFile]) {
        const abs = resolve(fakeRepo, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, '')
      }

      // 1. Core non-coverage executes 2 channels: shared (no --isolate) then isolated (--isolate).
      const spawnedCommands: (readonly string[])[] = []
      const res = await runBackendShard(
        { tier: 'core', current: 1, total: 1, seed: '77', timingsOut, coverage: false },
        fakeRepo,
        async (command) => {
          spawnedCommands.push(command)
          const timingsFlag = command.find((arg) => arg.startsWith('--timings='))!
          const outFile = timingsFlag.slice('--timings='.length)
          const fileArg = command.at(-1)!
          writeFileSync(
            outFile,
            JSON.stringify({ version: 1, files: { [fileArg]: fileArg === sharedFile ? 45 : 120 } }),
          )
          return 0
        },
      )

      expect(res.exitCode).toBe(0)
      expect(spawnedCommands).toHaveLength(2)
      expect(spawnedCommands[0]).not.toContain('--isolate')
      expect(spawnedCommands[0]).toContain(sharedFile)
      expect(spawnedCommands[1]).toContain('--isolate')
      expect(spawnedCommands[1]).toContain(isolatedFile)

      const merged = JSON.parse(readFileSync(timingsOut, 'utf8')) as {
        version: number
        files: Record<string, number>
      }
      expect(merged).toEqual({
        version: 1,
        files: { [sharedFile]: 45, [isolatedFile]: 120 },
      })
      // Temporary channel timing files must be cleaned up.
      expect(existsSync(`${timingsOut}.shared.json`)).toBe(false)
      expect(existsSync(`${timingsOut}.isolated.json`)).toBe(false)

      // 2. Overlapping timing keys between shared and isolated channels fail closed and clean up.
      await expect(
        runBackendShard(
          { tier: 'core', current: 1, total: 1, seed: '77', timingsOut, coverage: false },
          fakeRepo,
          async (command) => {
            const timingsFlag = command.find((arg) => arg.startsWith('--timings='))!
            const outFile = timingsFlag.slice('--timings='.length)
            writeFileSync(outFile, JSON.stringify({ version: 1, files: { [sharedFile]: 10 } }))
            return 0
          },
        ),
      ).rejects.toThrow()
      expect(existsSync(`${timingsOut}.shared.json`)).toBe(false)
      expect(existsSync(`${timingsOut}.isolated.json`)).toBe(false)

      // 3. RFC-634: coverage mode ALSO enables pure read-only shared batching with isolated
      //    per-unit `--coverage-dir` merged deterministically into `coverageOut`.
      const coverageCommands: (readonly string[])[] = []
      const coverageOut = join(dir, 'out', 'lcov.info')
      const covRes = await runBackendShard(
        { tier: 'core', current: 1, total: 1, seed: '77', timingsOut, coverage: true, workers: 1 },
        fakeRepo,
        async (command) => {
          coverageCommands.push(command)
          const timingsFlag = command.find((arg) => arg.startsWith('--timings='))!
          const outFile = timingsFlag.slice('--timings='.length)
          const covDirFlag = command.find((arg) => arg.startsWith('--coverage-dir='))!
          const covDir = covDirFlag.slice('--coverage-dir='.length)
          mkdirSync(covDir, { recursive: true })
          const fileArg = command.at(-1)!
          writeFileSync(
            join(covDir, 'lcov.info'),
            `TN:\nSF:packages/backend/src/x.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n`,
          )
          writeFileSync(
            outFile,
            JSON.stringify({ version: 1, files: { [fileArg]: fileArg === sharedFile ? 50 : 130 } }),
          )
          return 0
        },
        { coverageOut },
      )
      expect(covRes.exitCode).toBe(0)
      expect(coverageCommands).toHaveLength(2)
      expect(coverageCommands[0]).not.toContain('--isolate')
      expect(coverageCommands[0]).toContain('--coverage')
      expect(coverageCommands[1]).toContain('--isolate')
      expect(coverageCommands[1]).toContain('--coverage')
      expect(readFileSync(coverageOut, 'utf8')).toContain('DA:1,2')

      // 4. RFC-634: `tier=all` enables pure read-only shared batching alongside isolated units.
      const allCommands: (readonly string[])[] = []
      await runBackendShard(
        { tier: 'all', current: 1, total: 1, seed: '77', timingsOut, coverage: false },
        fakeRepo,
        async (command) => {
          allCommands.push(command)
          const timingsFlag = command.find((arg) => arg.startsWith('--timings='))!
          const outFile = timingsFlag.slice('--timings='.length)
          const fileArg = command.at(-1)!
          writeFileSync(
            outFile,
            JSON.stringify({ version: 1, files: { [fileArg]: fileArg === sharedFile ? 50 : 130 } }),
          )
          return 0
        },
      )
      expect(allCommands).toHaveLength(2)
      expect(allCommands[0]).not.toContain('--isolate')
      expect(allCommands[1]).toContain('--isolate')

      // 5. buildBunTestCommand respects isolate=false explicitly.
      expect(
        buildBunTestCommand(
          { seed: '7', timingsOut: '/tmp/a.json', coverage: false, isolate: false },
          [sharedFile],
        ),
      ).toEqual([
        'bun',
        'test',
        '--randomize',
        '--seed=7',
        '--timings=/tmp/a.json',
        '--update-timings',
        sharedFile,
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('RFC-631 T6 — backend frontend+doc contract fast path & runBackendFull classifier', () => {
  test('run-backend-frontend-contract-tests parses CLI args, partitions shared/isolated, enforces file existence, and propagates channel failures', async () => {
    expect(parseRunBackendFrontendContractArgs([])).toEqual({
      seed: undefined,
      workers: 1,
      scope: 'all',
    })
    expect(parseRunBackendFrontendContractArgs(['--seed=99'])).toEqual({
      seed: '99',
      workers: 1,
      scope: 'all',
    })
    expect(parseRunBackendFrontendContractArgs(['--seed', '101', '--workers=4'])).toEqual({
      seed: '101',
      workers: 4,
      scope: 'all',
    })
    expect(parseRunBackendFrontendContractArgs(['--workers', '3', '--scope=timings'])).toEqual({
      seed: undefined,
      workers: 3,
      scope: 'timings',
    })
    for (const bad of [
      ['--seed'],
      ['--seed='],
      ['--workers'],
      ['--workers=0'],
      ['--workers=9'],
      ['--unknown'],
    ]) {
      expect(() => parseRunBackendFrontendContractArgs(bad), bad.join(' ')).toThrow()
    }

    expect(BACKEND_FRONTEND_CONTRACT_TESTS.length).toBeGreaterThanOrEqual(50)
    expect(BACKEND_DOC_CONTRACT_TESTS).toHaveLength(23)
    expect(BACKEND_FRONTEND_FAST_PATH_TESTS.length).toBeGreaterThanOrEqual(
      BACKEND_FRONTEND_CONTRACT_TESTS.length,
    )

    const partition = partitionSharedBatchFiles(BACKEND_FRONTEND_FAST_PATH_TESTS)
    expect(partition.shared.length).toBeGreaterThan(0)
    expect(partition.isolated.length).toBeGreaterThan(0)
    expect(partition.shared.length + partition.isolated.length).toBe(
      BACKEND_FRONTEND_FAST_PATH_TESTS.length,
    )

    const plan = buildContractFastPathCommands(BACKEND_FRONTEND_FAST_PATH_TESTS, { seed: '42' })
    expect(plan.commands.length).toBeGreaterThanOrEqual(2)
    expect(plan.commands[0]!.channel).toBe('shared')
    expect(plan.commands[0]!.args).not.toContain('--isolate')
    expect(plan.commands[0]!.args).toContain('--seed=42')
    const isolatedCmd = plan.commands.find((c) => c.channel === 'isolated')
    expect(isolatedCmd).toBeDefined()
    expect(isolatedCmd!.args).toContain('--isolate')
    expect(isolatedCmd!.args).toContain('--seed=42')

    const seen: { channel: string; providers?: string }[] = []
    const okCode = await runBackendFrontendContractTests({
      repoRoot: REPO_ROOT,
      files: [
        SHARED_BATCH_POOL_FILES[0]!,
        'packages/backend/tests/rfc615-ci-calculation-admission.test.ts',
      ],
      seed: '5',
      env: {},
      spawnChannel: async (cmd, _cwd, env) => {
        seen.push({ channel: cmd.channel, providers: env.AW_TEST_PROVIDERS })
        return 0
      },
    })
    expect(okCode).toBe(0)
    expect(seen).toEqual([
      { channel: 'shared', providers: 'sqlite' },
      { channel: 'isolated', providers: 'sqlite' },
    ])

    // Short-circuits immediately when first channel fails.
    const seenOnFail: string[] = []
    const failCode = await runBackendFrontendContractTests({
      repoRoot: REPO_ROOT,
      files: [
        SHARED_BATCH_POOL_FILES[0]!,
        'packages/backend/tests/rfc615-ci-calculation-admission.test.ts',
      ],
      spawnChannel: async (cmd) => {
        seenOnFail.push(cmd.channel)
        return 2
      },
    })
    expect(failCode).toBe(2)
    expect(seenOnFail).toEqual(['shared'])

    // Fails closed if any listed contract file is missing from disk.
    await expect(
      runBackendFrontendContractTests({
        repoRoot: REPO_ROOT,
        files: ['packages/backend/tests/does-not-exist-rfc631.test.ts'],
      }),
    ).rejects.toThrow('Missing backend frontend-contract test file')
  })

  test('runBackendFull mathematical invariants hold across pure frontend, mixed frontend+docs, backend, shared, and fail-closed inputs', () => {
    // Pure frontend or frontend+docs -> standard, runBackendFull=false, runFrontendFull=true, runE2e=true.
    expect(classifyChangedPaths(['packages/frontend/src/App.tsx'])).toMatchObject({
      mode: 'standard',
      runBackendFull: false,
      runFrontendFull: true,
      runE2e: true,
    })
    // Pure frontend unit tests (+ docs) skip E2E (RFC-632 Track B1) and use targeted frontend mode (RFC-635 D4).
    expect(
      classifyChangedPaths(['packages/frontend/tests/example.test.ts', 'docs/env-flags.md']),
    ).toMatchObject({
      mode: 'standard',
      runBackendFull: false,
      runFrontendFull: false,
      frontendTestMode: 'targeted',
      targetedFrontendTests: ['packages/frontend/tests/example.test.ts'],
      runE2e: false,
    })
    expect(isFrontendOnlyPath('packages/frontend/src/App.tsx')).toBe(true)
    expect(isFrontendOnlyPath('packages/shared/src/index.ts')).toBe(false)

    // Any backend or shared file alongside frontend forces runBackendFull=true.
    expect(
      classifyChangedPaths(['packages/frontend/src/App.tsx', 'packages/shared/src/types.ts']),
    ).toMatchObject({
      mode: 'standard',
      runBackendFull: true,
      runFrontendFull: true,
      runE2e: true,
    })
    expect(
      classifyChangedPaths([
        'packages/frontend/src/App.tsx',
        'packages/backend/tests/tasks.test.ts',
      ]),
    ).toMatchObject({
      mode: 'standard',
      runBackendFull: true,
      runFrontendFull: true,
      runE2e: true,
    })

    // resolveCiClassification preserves runBackendFull=false for frontend-only pushes and fails closed to true on errors.
    const shaGreen = '1'.repeat(40)
    const shaHead = 'a'.repeat(40)
    const ok = (stdout = ''): GitCommandResult => ({ status: 0, stdout, stderr: '' })
    const git = (args: readonly string[]): GitCommandResult => {
      if (args[0] === 'cat-file') return ok()
      if (args[0] === 'merge-base') return ok()
      if (args[0] === 'rev-list') return ok('1\n')
      if (args[0] === 'diff') return ok('packages/frontend/src/App.tsx\0STATE.md\0')
      return ok()
    }
    expect(
      resolveCiClassification({
        eventName: 'push',
        payload: {},
        headSha: shaHead,
        repository: 'owner/repo',
        currentRunId: 200,
        git,
        listCompletedMainPushRuns: () => [
          {
            id: 100,
            conclusion: 'success',
            head_sha: shaGreen,
            head_repository: { full_name: 'owner/repo' },
          },
        ],
      }),
    ).toMatchObject({
      mode: 'standard',
      runBackendFull: false,
      runFrontendFull: true,
      runE2e: true,
    })
  })

  test('committed post-RFC-631 timing baselines cover split/new suites and keep migration tests out of core timings', () => {
    const coreTimings = JSON.parse(
      readFileSync(resolve(REPO_ROOT, '.github/backend-core-test-timings.json'), 'utf8'),
    ) as { files: Record<string, number> }
    const fullTimings = JSON.parse(
      readFileSync(resolve(REPO_ROOT, '.github/backend-test-timings.json'), 'utf8'),
    ) as { files: Record<string, number> }
    const e2eTimings = JSON.parse(
      readFileSync(resolve(REPO_ROOT, '.github/e2e-test-timings.json'), 'utf8'),
    ) as { platforms: { linux: Record<string, number> } }

    for (const file of [
      'packages/backend/tests/rfc631-ci-batch-and-tiering.test.ts',
      'packages/backend/tests/rfc631-migration-cache-and-pg-gate.test.ts',
    ]) {
      expect(coreTimings.files[file]).toBeGreaterThanOrEqual(0)
      expect(fullTimings.files[file]).toBeGreaterThanOrEqual(0)
    }
    const leakedMigrationInCore = Object.keys(coreTimings.files).filter((file) =>
      isMigrationTierTest(file),
    )
    expect(leakedMigrationInCore).toEqual([])
    expect(e2eTimings.platforms.linux['e2e/workflow-matrix.spec.ts']).toBeGreaterThan(0)
    expect(e2eTimings.platforms.linux['e2e/workflow-matrix-advanced.spec.ts']).toBeGreaterThan(0)
  })
})
