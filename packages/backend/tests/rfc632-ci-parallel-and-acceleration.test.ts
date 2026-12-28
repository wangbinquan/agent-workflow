// RFC-632: Regression tests for intra-runner multi-process worker pools (`--workers=K`),
// deterministic LCOV merging, selective PG URL slot rewriting, `vite.config.ts` build-mode
// fast path, `build-binary.ts` `--e2e-only` / `--reuse-frontend-dist`, gap-free lazy paginated
// `resolveCiClassificationAsync`, `sourceManifest.ts` cross-process `mkdir` build lock,
// `AW_E2E_BUILD`-gated fast auth & cadence overrides, 7-table `bulkSeedTasksWithReposFixture`
// parity, and fail-closed `ci-timings.yml` zero-artifact job verification.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  E2E_FAST_HASH_OPTS,
  HASH_OPTS,
  hashPassword,
  resolvePasswordHashOpts,
  verifyPassword,
} from '@/modules/identity-access/infrastructure/passwords'
import {
  DAEMON_CADENCE,
  E2E_MIN_DIGITAL_EMPLOYEE_OS_CADENCE_MS,
  effectiveDigitalEmployeeOsCadenceMs,
} from '@/platform/background/daemonCadence'
import {
  resolveOpSourceCatalogCacheFile,
  withOpSourceCatalogBuildLock,
} from '@/platform/persistence/migration/freeze/sourceManifest'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { DEFAULT_DAEMON_TARGET, resolveViteDaemonTarget } from '../../frontend/devProxy'
import { canReuseFrontendDist, parseBuildBinaryArgs } from '../../../scripts/build-binary'
import {
  SHARED_BATCH_POOL_FILES,
  SQLITE_MIGRATION_BATCH_POOL_FILES,
} from '../../../scripts/ci/backend-shared-pool'
import {
  resolveCiClassificationAsync,
  type CompletedWorkflowRun,
  type GitCommandResult,
} from '../../../scripts/ci/classify-ci-changes'
import { runBackendFrontendContractTests } from '../../../scripts/ci/run-backend-frontend-contract-tests'
import {
  buildBunTestCommand,
  buildShardWorkerEnv,
  mergeLcovReports,
  runBackendShard,
} from '../../../scripts/ci/run-backend-shard'
import {
  bulkSeedTasksWithReposFixture,
  taskFixture,
  taskRepoFixture,
  workflowFixture,
} from './helpers/model'
import { resolveRfc395SharedCatalogFile } from './helpers/rfc395SourceManifestFixture'
import { createTestDb } from './helpers/testDatabase'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

describe('RFC-632 Track A1 — intra-runner worker pools, selective PG slot env & LCOV merge', () => {
  test('buildShardWorkerEnv isolates home/tmp and rewrites ONLY already-configured PG URL env vars', () => {
    const pgOnly = buildShardWorkerEnv(
      {
        AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest',
        AW_TEST_FIXTURE_CACHE_DIR: '/tmp/shared-fixtures',
        AW_OP_SOURCE_CATALOG_CACHE_DIR: '/tmp/shared-catalogs',
      },
      '/tmp/w0/home',
      '/tmp/w0/tmp',
      'postgresql://postgres:postgres@127.0.0.1:5432/aw_shard_slot_1_0',
    )
    expect(pgOnly.AGENT_WORKFLOW_HOME).toBe('/tmp/w0/home')
    expect(pgOnly.AGENT_WORKFLOW_TEST_SHARD_HOME).toBe('/tmp/w0/home')

    const singleWorkerCmd = buildBunTestCommand(
      { seed: '7', timingsOut: '/tmp/t.json', coverage: false },
      ['packages/backend/tests/a.test.ts'],
    )
    expect(singleWorkerCmd.some((arg) => arg.startsWith('--timeout='))).toBe(false)
    const multiWorkerCmd = buildBunTestCommand(
      { seed: '7', timingsOut: '/tmp/t.json', coverage: false, timeoutMs: 15_000 },
      ['packages/backend/tests/a.test.ts'],
    )
    expect(multiWorkerCmd).toContain('--timeout=15000')
    expect(pgOnly.AGENT_WORKFLOW_TEST_SHARD_TMP).toBe('/tmp/w0/tmp')
    expect(pgOnly.TMPDIR).toBe('/tmp/w0/tmp')
    expect(pgOnly.AW_TEST_FIXTURE_CACHE_DIR).toBe('/tmp/shared-fixtures')
    expect(pgOnly.AW_OP_SOURCE_CATALOG_CACHE_DIR).toBe('/tmp/shared-catalogs')
    expect(pgOnly.AW_TEST_POSTGRESQL_URL).toBe(
      'postgresql://postgres:postgres@127.0.0.1:5432/aw_shard_slot_1_0',
    )
    // Never inject RFC357_DATABASE_URL or RFC359_DATABASE_URL when unset in baseEnv.
    expect(pgOnly.RFC357_DATABASE_URL).toBeUndefined()
    expect(pgOnly.RFC359_DATABASE_URL).toBeUndefined()

    const bothPg = buildShardWorkerEnv(
      {
        AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/rfc357',
        RFC357_DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/rfc357',
        RFC359_DATABASE_URL: '',
      },
      '/tmp/w1/home',
      '/tmp/w1/tmp',
      'postgresql://postgres:postgres@127.0.0.1:5432/aw_shard_slot_1_1',
    )
    expect(bothPg.AW_TEST_POSTGRESQL_URL).toContain('/aw_shard_slot_1_1')
    expect(bothPg.RFC357_DATABASE_URL).toContain('/aw_shard_slot_1_1')
    expect(bothPg.RFC359_DATABASE_URL).toBe('')
  })

  test('mergeLcovReports deterministically merges TN/SF/FN/FNDA/DA/BRDA and recomputes FNF/FNH/LF/LH/BRF/BRH', () => {
    const workerA = [
      'TN:worker-a',
      'SF:packages/backend/src/b.ts',
      'FN:10,beta',
      'FNDA:2,beta',
      'FNF:1',
      'FNH:1',
      'DA:10,2',
      'DA:11,0,abc',
      'BRDA:10,0,0,-',
      'BRDA:10,0,1,1',
      'LF:2',
      'LH:1',
      'BRF:2',
      'BRH:1',
      'end_of_record',
      'SF:packages/backend/src/a.ts',
      'FN:1,alpha',
      'FN:5,unused',
      'FNDA:0,alpha',
      'FNDA:0,unused',
      'DA:1,0',
      'BRDA:1,0,0,-',
      'end_of_record',
    ].join('\n')

    const workerB = [
      'TN:worker-b',
      'SF:packages/backend/src/b.ts',
      'FN:10,beta',
      'FN:20,gamma',
      'FNDA:3,beta',
      'FNDA:0,gamma',
      'DA:10,1',
      'DA:11,4',
      'DA:20,0',
      'BRDA:10,0,0,-',
      'BRDA:10,0,1,2',
      'BRDA:10,0,2,0',
      'end_of_record',
      'SF:packages/backend/src/a.ts',
      'FN:1,alpha',
      'FNDA:1,alpha',
      'DA:1,1',
      'BRDA:1,0,0,3',
      'end_of_record',
    ].join('\n')

    const merged = mergeLcovReports([workerA, workerB])
    expect(mergeLcovReports([workerB, workerA])).toBe(merged)
    expect(merged).toBe(
      [
        'SF:packages/backend/src/a.ts',
        'FN:1,alpha',
        'FN:5,unused',
        'FNDA:1,alpha',
        'FNDA:0,unused',
        'FNF:2',
        'FNH:1',
        'BRDA:1,0,0,3',
        'BRF:1',
        'BRH:1',
        'DA:1,1',
        'LF:1',
        'LH:1',
        'end_of_record',
        'TN:',
        'SF:packages/backend/src/b.ts',
        'FN:10,beta',
        'FN:20,gamma',
        'FNDA:5,beta',
        'FNDA:0,gamma',
        'FNF:2',
        'FNH:1',
        'BRDA:10,0,0,-',
        'BRDA:10,0,1,3',
        'BRDA:10,0,2,0',
        'BRF:3',
        'BRH:1',
        'DA:10,3',
        'DA:11,4,abc',
        'DA:20,0',
        'LF:3',
        'LH:2',
        'end_of_record',
        '',
      ].join('\n'),
    )
  })

  test('runBackendShard --workers=3 isolates per-worker home/tmp & PG slots, runs 3 core channels, merges timings & LCOV, and cleans up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc632-shard-workers-'))
    const fakeRepo = join(dir, 'repo')
    const sharedRo = SHARED_BATCH_POOL_FILES[0]!
    const sharedMig = SQLITE_MIGRATION_BATCH_POOL_FILES[0]!
    const iso1 = 'packages/backend/tests/rfc632-iso-1.test.ts'
    const iso2 = 'packages/backend/tests/rfc632-iso-2.test.ts'
    const iso3 = 'packages/backend/tests/rfc632-iso-3.test.ts'
    const timingsOut = join(dir, 'out', 'core-timings.json')
    const coverageOut = join(dir, 'out', 'lcov.info')

    try {
      for (const rel of [sharedRo, sharedMig, iso1, iso2, iso3]) {
        const abs = resolve(fakeRepo, rel)
        mkdirSync(resolve(abs, '..'), { recursive: true })
        writeFileSync(abs, '')
      }

      // 1. Core non-coverage with workers=3: runs sharedReadOnly (no --isolate), sharedSqliteMigration (no --isolate),
      //    and isolated buckets (--isolate), with isolated home/tmp outside fakeRepo and 0 PG slots when unset.
      const seenUnits: { isolate: boolean; files: string[]; home: string; tmp: string }[] = []
      const provisionedCore: string[] = []
      const coreResult = await runBackendShard(
        {
          tier: 'core',
          current: 1,
          total: 1,
          seed: '11',
          timingsOut,
          coverage: false,
          workers: 3,
        },
        fakeRepo,
        async (command, _cwd, env) => {
          const timingsFlag = command.find((a) => a.startsWith('--timings='))!
          expect(command).toContain('--timeout=15000')
          const workerTimingsPath = timingsFlag.slice('--timings='.length)
          const files = command.filter((a) => a.startsWith('packages/backend/tests/'))
          seenUnits.push({
            isolate: command.includes('--isolate'),
            files,
            home: env?.AGENT_WORKFLOW_HOME ?? '',
            tmp: env?.TMPDIR ?? '',
          })
          const durations: Record<string, number> = {}
          for (const [idx, f] of files.entries()) durations[f] = 100 + idx
          writeFileSync(workerTimingsPath, JSON.stringify({ version: 1, files: durations }))
          return 0
        },
        {
          baseEnv: { AW_TEST_PROVIDERS: 'sqlite' },
          provisionSlot: async (_url, dbName) => {
            provisionedCore.push(dbName)
          },
          cleanupSlot: async () => {},
        },
      )
      expect(coreResult.exitCode).toBe(0)
      expect(provisionedCore).toEqual([])
      expect(seenUnits.some((u) => !u.isolate && u.files.includes(sharedRo))).toBe(true)
      expect(seenUnits.some((u) => !u.isolate && u.files.includes(sharedMig))).toBe(true)
      for (const unit of seenUnits) {
        expect(unit.home.length).toBeGreaterThan(0)
        expect(unit.home.startsWith(fakeRepo)).toBe(false)
        expect(unit.tmp.startsWith(fakeRepo)).toBe(false)
      }
      const coreMerged = JSON.parse(readFileSync(timingsOut, 'utf8')) as {
        version: number
        files: Record<string, number>
      }
      expect(Object.keys(coreMerged.files).sort()).toEqual(
        [sharedRo, sharedMig, iso1, iso2, iso3].sort(),
      )

      // 2. Full coverage mode with workers=3 + PG URL: provisions & cleans up slot DBs,
      //    rewrites ONLY AW_TEST_POSTGRESQL_URL (never injects RFC357_DATABASE_URL), passes --coverage-dir,
      //    and merges deterministic LCOV report to coverageOut.
      const provisionedSlots: string[] = []
      const cleanedSlots: string[] = []
      const pgObservedUrls = new Set<string>()
      const rfc357Observed = new Set<string | undefined>()
      const covResult = await runBackendShard(
        {
          tier: 'all',
          current: 1,
          total: 1,
          seed: '22',
          timingsOut,
          coverage: true,
          workers: 3,
        },
        fakeRepo,
        async (command, _cwd, env) => {
          const files = command.filter((a) => a.startsWith('packages/backend/tests/'))
          const isPureShared = files.every((f) => f === sharedRo || f === sharedMig)
          if (isPureShared) {
            expect(command).not.toContain('--isolate')
          } else {
            expect(command).toContain('--isolate')
          }
          expect(command).toContain('--coverage')
          const covDirFlag = command.find((a) => a.startsWith('--coverage-dir='))!
          expect(covDirFlag).toBeDefined()
          const covDir = covDirFlag.slice('--coverage-dir='.length)
          mkdirSync(covDir, { recursive: true })
          writeFileSync(
            join(covDir, 'lcov.info'),
            `TN:\nSF:packages/backend/src/mod.ts\nDA:1,${files.length}\nLF:1\nLH:1\nend_of_record\n`,
          )
          const timingsFlag = command.find((a) => a.startsWith('--timings='))!
          expect(command).toContain('--timeout=15000')
          const workerTimingsPath = timingsFlag.slice('--timings='.length)
          writeFileSync(
            workerTimingsPath,
            JSON.stringify({
              version: 1,
              files: Object.fromEntries(files.map((f) => [f, 50])),
            }),
          )
          if (isPureShared) {
            // Non-PG shared units never consume a PG slot and never inherit the unisolated base PG URL.
            expect(env?.AW_TEST_POSTGRESQL_URL).toBeUndefined()
          } else {
            pgObservedUrls.add(env?.AW_TEST_POSTGRESQL_URL ?? '')
          }
          rfc357Observed.add(env?.RFC357_DATABASE_URL)
          return 0
        },
        {
          baseEnv: {
            AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest',
          },
          provisionSlot: async (_url, dbName) => {
            provisionedSlots.push(dbName)
          },
          cleanupSlot: async (_url, dbName) => {
            cleanedSlots.push(dbName)
          },
          coverageOut,
        },
      )
      expect(covResult.exitCode).toBe(0)
      expect(provisionedSlots.length).toBe(3)
      expect([...cleanedSlots].sort()).toEqual([...provisionedSlots].sort())
      expect(pgObservedUrls.size).toBe(3)
      for (const url of pgObservedUrls) {
        expect(url).toMatch(/\/aw_shard_slot_\d+_[0-2]$/)
      }
      expect([...rfc357Observed]).toEqual([undefined])
      expect(readFileSync(coverageOut, 'utf8')).toContain('DA:1,5')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('runBackendFrontendContractTests --workers=4 executes shared + isolated units concurrently with per-worker home/tmp', async () => {
    const observedHomes = new Set<string>()
    let inFlight = 0
    let maxInFlight = 0
    const executedFiles: string[] = []

    const code = await runBackendFrontendContractTests({
      repoRoot: REPO_ROOT,
      workers: 4,
      seed: '33',
      files: [
        'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts',
        'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
        SHARED_BATCH_POOL_FILES[0]!,
        'packages/backend/tests/rfc615-ci-calculation-admission.test.ts',
        'packages/backend/tests/rfc627-ci-change-classification.test.ts',
      ],
      env: {},
      spawnChannel: async (cmd, _cwd, env) => {
        expect(cmd.args.some((arg) => arg === '--timeout=15000' || arg === '--timeout=30000')).toBe(
          true,
        )
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        observedHomes.add(env.AGENT_WORKFLOW_HOME ?? '')
        executedFiles.push(...cmd.files)
        await Bun.sleep(15)
        inFlight--
        return 0
      },
    })
    expect(code).toBe(0)
    expect(maxInFlight).toBeGreaterThanOrEqual(2)
    expect(observedHomes.size).toBeGreaterThanOrEqual(2)
    expect(executedFiles.sort()).toEqual(
      [
        'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts',
        'packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts',
        SHARED_BATCH_POOL_FILES[0]!,
        'packages/backend/tests/rfc615-ci-calculation-admission.test.ts',
        'packages/backend/tests/rfc627-ci-change-classification.test.ts',
      ].sort(),
    )
  })
})

describe('RFC-632 Track A2 — vite build-mode fast path, build-binary flags & gap-free lazy classifier', () => {
  test('resolveViteDaemonTarget skips .daemon.info polling during build (<50ms)', () => {
    const start = performance.now()
    const target = resolveViteDaemonTarget('build')
    const elapsedMs = performance.now() - start
    expect(target).toBe(DEFAULT_DAEMON_TARGET)
    expect(elapsedMs).toBeLessThan(50)
  })

  test('parseBuildBinaryArgs prioritizes --e2e-only over --include-e2e and canReuseFrontendDist verifies digest strictly', () => {
    expect(parseBuildBinaryArgs([])).toEqual({
      buildProduction: true,
      buildE2e: false,
      reuseFrontendDist: false,
      reuseCachedMocks: false,
      mocksOnly: false,
      cliOnly: false,
    })
    expect(parseBuildBinaryArgs(['--include-e2e'])).toEqual({
      buildProduction: true,
      buildE2e: true,
      reuseFrontendDist: false,
      reuseCachedMocks: false,
      mocksOnly: false,
      cliOnly: false,
    })
    expect(parseBuildBinaryArgs(['--include-e2e', '--e2e-only', '--reuse-frontend-dist'])).toEqual({
      buildProduction: false,
      buildE2e: true,
      reuseFrontendDist: true,
      reuseCachedMocks: false,
      mocksOnly: false,
      cliOnly: false,
    })
    expect(parseBuildBinaryArgs(['--e2e-only', '--include-e2e'])).toEqual({
      buildProduction: false,
      buildE2e: true,
      reuseFrontendDist: false,
      reuseCachedMocks: false,
      mocksOnly: false,
      cliOnly: false,
    })

    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc632-fe-dist-'))
    const distDir = join(dir, 'dist')
    const stampPath = join(dir, '.dist-input-digest')
    try {
      mkdirSync(distDir, { recursive: true })
      writeFileSync(join(distDir, 'index.html'), '<!doctype html>')
      writeFileSync(stampPath, 'frontend-dist-v1-abc123\n')

      expect(
        canReuseFrontendDist({
          reuseFrontendDist: true,
          distKey: 'frontend-dist-v1-abc123',
          distDir,
          stampPath,
        }),
      ).toBe(true)
      expect(
        canReuseFrontendDist({
          reuseFrontendDist: false,
          distKey: 'frontend-dist-v1-abc123',
          distDir,
          stampPath,
        }),
      ).toBe(false)
      expect(
        canReuseFrontendDist({
          reuseFrontendDist: true,
          distKey: '',
          distDir,
          stampPath,
        }),
      ).toBe(false)
      expect(
        canReuseFrontendDist({
          reuseFrontendDist: true,
          distKey: 'frontend-dist-v1-mismatch',
          distDir,
          stampPath,
        }),
      ).toBe(false)

      rmSync(join(distDir, 'index.html'))
      expect(
        canReuseFrontendDist({
          reuseFrontendDist: true,
          distKey: 'frontend-dist-v1-abc123',
          distDir,
          stampPath,
        }),
      ).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('resolveCiClassificationAsync uses gap-free lazy pagination (p1/20 -> p1/100 dedup -> p2/100) without skipping #21-#100', async () => {
    const headSha = 'a'.repeat(40)
    const hit25Sha = 'b'.repeat(40)
    const hit115Sha = 'c'.repeat(40)
    const ok = (stdout = ''): GitCommandResult => ({ status: 0, stdout, stderr: '' })
    const fail = (): GitCommandResult => ({ status: 1, stdout: '', stderr: 'no' })

    const makeRun = (index: number, conclusion: string, sha: string): CompletedWorkflowRun => ({
      id: 10_000 - index,
      conclusion,
      head_sha: sha,
      head_repository: { full_name: 'owner/repo' },
    })

    const makeGitForAncestor =
      (validSha: string) =>
      (args: readonly string[]): GitCommandResult => {
        if (args[0] === 'cat-file') return ok()
        if (args[0] === 'merge-base') return args[2] === validSha ? ok() : fail()
        if (args[0] === 'rev-list') return ok('3\n')
        if (args[0] === 'diff') return ok('packages/frontend/tests/sample.test.ts\0')
        return ok()
      }

    // Case 1: Green ancestor at #25 -> must fetch [1,20] then [1,100], finding #25 without skipping #21..#100!
    const all150ForHit25: CompletedWorkflowRun[] = Array.from({ length: 150 }, (_, idx) =>
      makeRun(
        idx + 1,
        idx + 1 === 25 ? 'success' : 'failure',
        idx + 1 === 25 ? hit25Sha : `${(idx + 1).toString(16).padStart(40, '0')}`,
      ),
    )
    const callsHit25: [number, number][] = []
    const res25 = await resolveCiClassificationAsync({
      eventName: 'push',
      payload: {},
      headSha,
      repository: 'owner/repo',
      currentRunId: 99_999,
      git: makeGitForAncestor(hit25Sha),
      listCompletedMainPushRunsPage: async (page, perPage) => {
        callsHit25.push([page, perPage])
        const start = (page - 1) * perPage
        return all150ForHit25.slice(start, start + perPage)
      },
    })
    expect(callsHit25).toEqual([
      [1, 20],
      [1, 100],
    ])
    expect(res25).toMatchObject({
      mode: 'standard',
      baseSha: hit25Sha,
      runBackendFull: false,
      runFrontendFull: false,
      frontendTestMode: 'targeted',
      targetedFrontendTests: ['packages/frontend/tests/sample.test.ts'],
      runE2e: false,
    })

    // Case 2: Green ancestor at #115 -> fetches [1,20], [1,100], [2,100] and finds #115.
    const all150ForHit115: CompletedWorkflowRun[] = Array.from({ length: 150 }, (_, idx) =>
      makeRun(
        idx + 1,
        idx + 1 === 115 ? 'success' : 'failure',
        idx + 1 === 115 ? hit115Sha : `${(idx + 1).toString(16).padStart(40, '0')}`,
      ),
    )
    const callsHit115: [number, number][] = []
    const res115 = await resolveCiClassificationAsync({
      eventName: 'push',
      payload: {},
      headSha,
      repository: 'owner/repo',
      currentRunId: 99_999,
      git: makeGitForAncestor(hit115Sha),
      listCompletedMainPushRunsPage: async (page, perPage) => {
        callsHit115.push([page, perPage])
        const start = (page - 1) * perPage
        return all150ForHit115.slice(start, start + perPage)
      },
    })
    expect(callsHit115).toEqual([
      [1, 20],
      [1, 100],
      [2, 100],
    ])
    expect(res115.baseSha).toBe(hit115Sha)

    // Case 3: Short page 1 (< 20 items) stops immediately after [1,20] and fails closed to full.
    const callsShort: [number, number][] = []
    const resShort = await resolveCiClassificationAsync({
      eventName: 'push',
      payload: {},
      headSha,
      repository: 'owner/repo',
      currentRunId: 99_999,
      git: makeGitForAncestor(hit25Sha),
      listCompletedMainPushRunsPage: async (page, perPage) => {
        callsShort.push([page, perPage])
        return [makeRun(1, 'failure', '9'.repeat(40))]
      },
    })
    expect(callsShort).toEqual([[1, 20]])
    expect(resShort.mode).toBe('full')
  })
})

describe('RFC-632 Track A3 & A5 — E2E build gates & cross-process op-source catalog build lock', () => {
  test('resolvePasswordHashOpts and effectiveDigitalEmployeeOsCadenceMs never activate when isE2eBuild=false', async () => {
    expect(resolvePasswordHashOpts({ AW_E2E_FAST_AUTH: '1' }, false)).toEqual(HASH_OPTS)
    expect(resolvePasswordHashOpts({ AW_E2E_FAST_AUTH: '0' }, true)).toEqual(HASH_OPTS)
    expect(resolvePasswordHashOpts({ AW_E2E_FAST_AUTH: '1' }, true)).toEqual(E2E_FAST_HASH_OPTS)
    const hashed = await hashPassword('rfc632-password-roundtrip')
    expect(await verifyPassword('rfc632-password-roundtrip', hashed)).toBe(true)
    expect(await verifyPassword('wrong-password', hashed)).toBe(false)

    expect(effectiveDigitalEmployeeOsCadenceMs({ AW_E2E_OS_CADENCE_MS: '200' }, false)).toBe(
      DAEMON_CADENCE.digitalEmployeeOs,
    )
    expect(effectiveDigitalEmployeeOsCadenceMs({ AW_E2E_OS_CADENCE_MS: '200' }, true)).toBe(200)
    expect(effectiveDigitalEmployeeOsCadenceMs({ AW_E2E_OS_CADENCE_MS: '10' }, true)).toBe(
      E2E_MIN_DIGITAL_EMPLOYEE_OS_CADENCE_MS,
    )
    expect(effectiveDigitalEmployeeOsCadenceMs({ AW_E2E_OS_CADENCE_MS: '5000' }, true)).toBe(
      DAEMON_CADENCE.digitalEmployeeOs,
    )
    for (const invalid of [undefined, '', '0', '-50', '1.5', 'abc']) {
      expect(
        effectiveDigitalEmployeeOsCadenceMs({ AW_E2E_OS_CADENCE_MS: invalid }, true),
        String(invalid),
      ).toBe(DAEMON_CADENCE.digitalEmployeeOs)
    }
  })

  test('withOpSourceCatalogBuildLock enforces mutual exclusion, lets waiters reuse the built artifact, and reclaims stale locks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc632-catalog-lock-'))
    const cacheFile = join(dir, 'catalog-pg17.json')
    try {
      expect(
        resolveOpSourceCatalogCacheFile('sha256:abcd', 17, {
          AW_OP_SOURCE_CATALOG_CACHE_DIR: dir,
          AW_TEST_FIXTURE_CACHE_DIR: '/other',
        }),
      ).toBe(join(dir, 'abcd-pg17.json'))
      expect(
        resolveOpSourceCatalogCacheFile('sha256:abcd', 17, {
          AW_OP_SOURCE_CATALOG_CACHE_DIR: 'relative/path',
          AW_TEST_FIXTURE_CACHE_DIR: dir,
        }),
      ).toBeNull()

      let compileCalls = 0
      let concurrentInside = 0
      let maxConcurrentInside = 0

      const tryRead = () => (existsSync(cacheFile) ? readFileSync(cacheFile, 'utf8') : null)
      const compile = async () => {
        compileCalls++
        concurrentInside++
        maxConcurrentInside = Math.max(maxConcurrentInside, concurrentInside)
        await Bun.sleep(40)
        writeFileSync(cacheFile, 'compiled-ok')
        concurrentInside--
        return 'compiled-ok'
      }

      const [r1, r2, r3] = await Promise.all([
        withOpSourceCatalogBuildLock(cacheFile, tryRead, compile, { pollMs: 10 }),
        withOpSourceCatalogBuildLock(cacheFile, tryRead, compile, { pollMs: 10 }),
        withOpSourceCatalogBuildLock(cacheFile, tryRead, compile, { pollMs: 10 }),
      ])
      expect([r1, r2, r3]).toEqual(['compiled-ok', 'compiled-ok', 'compiled-ok'])
      expect(compileCalls).toBe(1)
      expect(maxConcurrentInside).toBe(1)

      // Stale lock directory older than staleMs is reclaimed cleanly.
      const staleCacheFile = join(dir, 'stale-pg17.json')
      const staleLockDir = `${staleCacheFile}.lock`
      mkdirSync(staleLockDir, { recursive: true })
      const past = new Date(Date.now() - 10_000)
      utimesSync(staleLockDir, past, past)
      const staleResult = await withOpSourceCatalogBuildLock(
        staleCacheFile,
        () => (existsSync(staleCacheFile) ? readFileSync(staleCacheFile, 'utf8') : null),
        async () => {
          writeFileSync(staleCacheFile, 'reclaimed')
          return 'reclaimed'
        },
        { pollMs: 10, staleMs: 50, timeoutMs: 2_000 },
      )
      expect(staleResult).toBe('reclaimed')
      expect(existsSync(staleLockDir)).toBe(false)

      // AbortSignal cancels a waiter immediately without running compileAndPersist.
      const abortCacheFile = join(dir, 'abort-pg17.json')
      const abortLockDir = `${abortCacheFile}.lock`
      mkdirSync(abortLockDir, { recursive: true })
      const controller = new AbortController()
      let abortedCompileCalls = 0
      setTimeout(() => controller.abort(new Error('lock-wait-aborted')), 25)
      await expect(
        withOpSourceCatalogBuildLock(
          abortCacheFile,
          () => null,
          async () => {
            abortedCompileCalls++
            return 'should-not-run'
          },
          { pollMs: 200, staleMs: 60_000, timeoutMs: 10_000, signal: controller.signal },
        ),
      ).rejects.toThrow('lock-wait-aborted')
      expect(abortedCompileCalls).toBe(0)

      // resolveRfc395SharedCatalogFile rejects null, empty, whitespace, and relative cacheRoot.
      expect(resolveRfc395SharedCatalogFile(null, 'sha256:abc', 17)).toBeNull()
      expect(resolveRfc395SharedCatalogFile('', 'sha256:abc', 17)).toBeNull()
      expect(resolveRfc395SharedCatalogFile('   ', 'sha256:abc', 17)).toBeNull()
      expect(resolveRfc395SharedCatalogFile('relative/cache', 'sha256:abc', 17)).toBeNull()
      expect(resolveRfc395SharedCatalogFile(dir, 'sha256:abc', 17)).toBe(
        join(dir, 'op-source-catalogs', 'abc-pg17.json'),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('RFC-632 Track A4 — bulkSeedTasksWithReposFixture 7-table + workgroup_task_state parity', () => {
  test('populates all 7 Epoch-2 normalized tables and deduplicates ordinal:0 mounts identically to taskFixture + taskRepoFixture', async () => {
    const canon = await createTestDb()
    const bulk = await createTestDb()
    const dbCanonical = canon.db
    const dbBulk = bulk.db
    try {
      const wfSpec = {
        id: 'wf-parity-1',
        name: 'Parity Workflow',
        definition: JSON.stringify({
          $schema_version: 3,
          inputs: [],
          nodes: [],
          edges: [],
        }),
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      }
      await workflowFixture(dbCanonical, wfSpec)
      await workflowFixture(dbBulk, wfSpec)

      const taskSpecs = [
        {
          id: 'task-p-1',
          name: 'first task',
          workflowId: 'wf-parity-1',
          workflowSnapshot: '{}',
          status: 'done' as const,
          repoPath: '/repos/alpha',
          worktreePath: '/wt/task-p-1',
          baseBranch: 'main',
          branch: 'aw/task-p-1',
          baseCommit: '1111111111111111111111111111111111111111',
          inputs: '{}',
          startedAt: 1_700_000_010_000,
          runningMs: 420,
          failedNodeId: 'node-check',
          autoRecoveryAttempts: 2,
          autoRecoverySuspended: true,
          finishedAt: 1_700_000_020_000,
        },
        {
          id: 'task-p-2',
          name: 'second task',
          workflowId: 'wf-parity-1',
          workflowSnapshot: '{}',
          status: 'running' as const,
          repoPath: '/repos/beta',
          worktreePath: '/wt/task-p-2',
          baseBranch: 'main',
          branch: 'aw/task-p-2',
          baseCommit: '2222222222222222222222222222222222222222',
          inputs: '{}',
          startedAt: 1_700_000_030_000,
          runningSince: 1_700_000_031_000,
          workgroupConfigJson: JSON.stringify({ members: ['reviewer'] }),
        },
      ]
      const repoSpecs = [
        // Duplicate ordinal 0 mount alongside taskSpecs[0].repoPath (must overwrite ordinal:0 identically to taskRepoFixture).
        {
          taskId: 'task-p-1',
          repoIndex: 0,
          repoPath: '/repos/alpha',
          repoUrl: 'https://example.test/override-alpha.git',
          baseBranch: 'main',
          branch: 'aw/task-p-1-override',
          baseCommit: '1111111111111111111111111111111111111111',
          worktreePath: '/wt/task-p-1',
        },
        {
          taskId: 'task-p-1',
          repoIndex: 1,
          mountPath: 'extra',
          repoPath: '/repos/extra',
          baseBranch: 'dev',
          branch: 'aw/task-p-1-extra',
          baseCommit: '3333333333333333333333333333333333333333',
          worktreePath: '/wt/task-p-1-extra',
        },
      ]

      for (const spec of taskSpecs) {
        await taskFixture(dbCanonical, spec)
      }
      for (const rSpec of repoSpecs) {
        await taskRepoFixture(dbCanonical, rSpec)
      }

      await bulkSeedTasksWithReposFixture(dbBulk, taskSpecs, repoSpecs, { chunkSize: 1 })

      const tCanon = tablesOf(dbCanonical)
      const tBulk = tablesOf(dbBulk)
      const tablePairs = [
        ['tasks', tCanon.tasks, tBulk.tasks],
        ['taskDefinitions', tCanon.taskDefinitions, tBulk.taskDefinitions],
        ['taskLaunchContexts', tCanon.taskLaunchContexts, tBulk.taskLaunchContexts],
        ['taskWorkspaces', tCanon.taskWorkspaces, tBulk.taskWorkspaces],
        [
          'taskExecutionGenerations',
          tCanon.taskExecutionGenerations,
          tBulk.taskExecutionGenerations,
        ],
        ['taskRepositoryMounts', tCanon.taskRepositoryMounts, tBulk.taskRepositoryMounts],
        ['taskSpaceNodes', tCanon.taskSpaceNodes, tBulk.taskSpaceNodes],
        ['workgroupTaskState', tCanon.workgroupTaskState, tBulk.workgroupTaskState],
      ] as const

      for (const [name, cTable, bTable] of tablePairs) {
        const canonRows = await dbCanonical.select().from(cTable)
        const bulkRows = await dbBulk.select().from(bTable)
        expect(bulkRows.length, `${name} row count`).toBe(canonRows.length)
        expect(bulkRows.length, `${name} non-empty parity`).toBeGreaterThan(0)
        // Normalize synthetic mount IDs when comparing taskRepositoryMounts.
        const normalize = (rows: Record<string, unknown>[]) =>
          rows
            .map((row) => {
              const copy = { ...row }
              if (name === 'taskRepositoryMounts') delete copy.id
              return copy
            })
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
        expect(normalize(bulkRows as Record<string, unknown>[]), name).toEqual(
          normalize(canonRows as Record<string, unknown>[]),
        )
      }
    } finally {
      await canon.close()
      await bulk.close()
    }
  })
})

describe('RFC-632 Track B1 — ci-timings.yml fail-closed zero-artifact verification', () => {
  const timingsDoc = parseYaml(
    readFileSync(resolve(REPO_ROOT, '.github/workflows/ci-timings.yml'), 'utf8'),
  ) as {
    jobs: {
      collect: {
        steps: { id?: string; run?: string }[]
      }
    }
  }
  const inspectScript = timingsDoc.jobs.collect.steps.find((s) => s.id === 'inspect')?.run ?? ''

  function runInspectScript(
    payload: {
      jobs: { name: string; conclusion: string }[]
      artifacts?: readonly string[]
    },
    /** A script that was stopped fails as that; as an exit status 1 it would pass for a refusal. */
    limitMs = 10_000,
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc632-ci-timings-'))
    const ghBin = join(dir, 'gh')
    const outFile = join(dir, 'github-output.txt')
    const jobsJsonPath = join(dir, 'jobs.json')
    const artifactsPath = join(dir, 'artifacts.txt')
    try {
      writeFileSync(jobsJsonPath, JSON.stringify({ jobs: payload.jobs }))
      writeFileSync(
        artifactsPath,
        payload.artifacts && payload.artifacts.length > 0
          ? `${payload.artifacts.join('\n')}\n`
          : '',
      )
      writeFileSync(outFile, '')
      writeFileSync(
        ghBin,
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"/artifacts"* ]]; then
  cat "${artifactsPath}"
  exit 0
fi
if [[ "$*" == *"/jobs"* ]]; then
  # Like the real gh, \`--jq\` filters the answer and prints plain strings.
  while [ $# -gt 0 ]; do
    if [ "$1" = "--jq" ]; then
      jq -r "$2" "${jobsJsonPath}"
      exit 0
    fi
    shift
  done
  cat "${jobsJsonPath}"
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`,
      )
      chmodSync(ghBin, 0o755)
      const res = spawnSync('bash', ['-c', inspectScript], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          GITHUB_REPOSITORY: 'owner/repo',
          GITHUB_OUTPUT: outFile,
          SOURCE_RUN: '12345',
          SOURCE_WORKFLOW: 'CI',
          SOURCE_EVENT: 'push',
        },
        encoding: 'utf8',
        timeout: limitMs,
      })
      if ((res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')
        throw new Error(
          `the inspect script did not finish within ${limitMs / 1000} s; so far it printed: ${res.stdout}${res.stderr}`,
        )
      const output = readFileSync(outFile, 'utf8')
      const modeMatch = /^mode=(.+)$/m.exec(output)
      return {
        status: res.status ?? 1,
        mode: modeMatch?.[1] ?? null,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // One run of the script starts close to thirty `grep` and `jq` processes. The nineteen runs below used to be one case,
  // which took 13 to 14 s on a busy macOS machine and turned red at its 15 s limit (2026-12-25). Now each kind of
  // judgement has a case of its own, with five runs at most.
  const frontendTestOnlyJobs = [
    { name: 'Classify CI verification tier', conclusion: 'success' },
    { name: 'Docs fast gate (links + doc contract tests)', conclusion: 'skipped' },
    {
      name: 'Full CI / Lint + Typecheck + Format + Shared + system mock tests',
      conclusion: 'success',
    },
    { name: 'Full CI / Backend frontend-contract tests (ubuntu-latest)', conclusion: 'success' },
    { name: 'Full CI / Backend tests (real PostgreSQL)', conclusion: 'skipped' },
    {
      name: 'Full CI / Build production binary + e2e artifact (smoke) (ubuntu-24.04)',
      conclusion: 'skipped',
    },
    {
      name: 'Full CI / Build production binary + e2e artifact (smoke) (macos-latest)',
      conclusion: 'skipped',
    },
    {
      name: 'Full CI / Build production binary + e2e artifact (smoke) (windows-latest)',
      conclusion: 'skipped',
    },
    { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 1/4)', conclusion: 'skipped' },
    { name: 'Full CI / Playwright e2e (macos-latest shard 1/2)', conclusion: 'skipped' },
    { name: 'Full CI / Playwright e2e (windows-latest shard 1/2)', conclusion: 'skipped' },
    { name: 'CI required', conclusion: 'success' },
  ]
  const targetedBackendJobs = [
    { name: 'Classify CI verification tier', conclusion: 'success' },
    { name: 'Docs fast gate (links + doc contract tests)', conclusion: 'skipped' },
    { name: 'Full CI / Backend targeted tests (ubuntu-latest)', conclusion: 'success' },
    { name: 'Full CI / Backend tests (real PostgreSQL)', conclusion: 'skipped' },
    { name: 'Full CI / build-binary', conclusion: 'skipped' },
    { name: 'Full CI / build-binary-macos', conclusion: 'skipped' },
    { name: 'Full CI / build-binary-windows', conclusion: 'skipped' },
    { name: 'Full CI / e2e', conclusion: 'skipped' },
    { name: 'Full CI / e2e-macos', conclusion: 'skipped' },
    { name: 'Full CI / e2e-windows', conclusion: 'skipped' },
    { name: 'CI required', conclusion: 'success' },
  ]
  // 2e. The same kind of run as GitHub really lists it. A matrix job skipped by its job-level
  //     `if` is listed once, under its unexpanded name, so the macOS and Windows jobs of a
  //     Linux-only run carry no OS name at all. Case 2d names them by job id, which the hosted
  //     API never returns for such a run: on CI run 46913172325 (2026-12-02, the first hosted
  //     pure-frontend run) the refresh counted no cross-OS job, took the eight-shard branch and
  //     failed on "Expected all 8 E2E timing artifacts" (CI timing refresh run 46914422530).
  //     The names and artifact names below are that run's, copied from the jobs API.
  const skippedE2eMatrix =
    'Full CI / Playwright e2e (${{ matrix.os }} shard ${{ matrix.shard }}/${{ matrix.shards }})'
  const skippedBuildMatrix =
    'Full CI / Build production binary + e2e artifact (smoke) (${{ matrix.os }})'
  const hostedLinuxOnlyJobs = [
    { name: 'Classify CI verification tier', conclusion: 'success' },
    { name: 'Docs fast gate (links + doc contract tests)', conclusion: 'skipped' },
    {
      name: 'Full CI / Backend migration tests (${{ matrix.os }} shard ${{ matrix.shard }}/${{ matrix.shards }})',
      conclusion: 'skipped',
    },
    { name: 'Full CI / Backend targeted tests (ubuntu-latest)', conclusion: 'skipped' },
    { name: 'Full CI / Backend tests (real PostgreSQL)', conclusion: 'skipped' },
    { name: skippedBuildMatrix, conclusion: 'skipped' },
    { name: skippedBuildMatrix, conclusion: 'skipped' },
    { name: 'Full CI / Frontend targeted tests (ubuntu-latest)', conclusion: 'skipped' },
    { name: skippedE2eMatrix, conclusion: 'skipped' },
    { name: skippedE2eMatrix, conclusion: 'skipped' },
    { name: 'Full CI / Backend frontend-contract tests (ubuntu-latest)', conclusion: 'success' },
    {
      name: 'Full CI / Build production binary + e2e artifact (smoke) (ubuntu-24.04)',
      conclusion: 'success',
    },
    { name: 'Full CI / Frontend tests (ubuntu-latest shard 1/2)', conclusion: 'success' },
    { name: 'Full CI / Frontend tests (ubuntu-latest shard 2/2)', conclusion: 'success' },
    {
      name: 'Full CI / Lint + Typecheck + Format + Shared + system mock tests',
      conclusion: 'success',
    },
    { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 1/4)', conclusion: 'success' },
    { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 2/4)', conclusion: 'success' },
    { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 3/4)', conclusion: 'success' },
    { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 4/4)', conclusion: 'success' },
    { name: 'Full CI / Static checks (perf + scans + design links)', conclusion: 'success' },
    { name: 'CI required', conclusion: 'success' },
  ]
  const hostedLinuxArtifacts = [
    'e2e-test-timings-Linux-1',
    'e2e-test-timings-Linux-2',
    'e2e-test-timings-Linux-3',
    'e2e-test-timings-Linux-4',
  ]

  test('classifies verified docs-only, frontend-test-only and snapshot-only runs', () => {
    expect(inspectScript).toContain('skip-frontend-test-only')

    // 1. Verified docs-only run -> skip-docs-only.
    const docsOnly = runInspectScript({
      jobs: [
        { name: 'Classify CI verification tier', conclusion: 'success' },
        { name: 'Docs fast gate (links + doc contract tests)', conclusion: 'success' },
        { name: 'CI required', conclusion: 'success' },
      ],
    })
    expect(docsOnly.status, docsOnly.stdout + docsOnly.stderr).toBe(0)
    expect(docsOnly.mode).toBe('skip-docs-only')

    // 2. Verified frontend-test-only run -> skip-frontend-test-only.
    const frontendTestOnly = runInspectScript({ jobs: frontendTestOnlyJobs })
    expect(frontendTestOnly.status, frontendTestOnly.stdout + frontendTestOnly.stderr).toBe(0)
    expect(frontendTestOnly.mode).toBe('skip-frontend-test-only')

    // 2b. RFC-634: Verified visual-snapshot-only run (frontend contract fast path + backend contract fast path + PG/E2E skipped)
    //     shares the exact zero-artifact fail-closed invariant and classifies as skip-frontend-test-only.
    const visualSnapshotOnlyJobs = [
      ...frontendTestOnlyJobs,
      { name: 'Full CI / Frontend contract tests (ubuntu-latest)', conclusion: 'success' },
    ]
    const visualSnapshotOnly = runInspectScript({ jobs: visualSnapshotOnlyJobs })
    expect(visualSnapshotOnly.status, visualSnapshotOnly.stdout + visualSnapshotOnly.stderr).toBe(0)
    expect(visualSnapshotOnly.mode).toBe('skip-frontend-test-only')
  }, 15_000)

  test('classifies verified targeted test-only runs, with and without a macOS job', () => {
    // 2c. RFC-635: Verified targeted-test-only run (backend or frontend targeted job succeeded,
    //     all full backend shards + PG + E2E/build skipped) -> skip-targeted-test-only.
    const targetedBackendOnly = runInspectScript({ jobs: targetedBackendJobs })
    expect(
      targetedBackendOnly.status,
      targetedBackendOnly.stdout + targetedBackendOnly.stderr,
    ).toBe(0)
    expect(targetedBackendOnly.mode).toBe('skip-targeted-test-only')

    // 2f. RFC-690 P0-6: 13-job merged-macOS topology (5 skipped E2E/build jobs total, 3 cross-OS jobs)
    //     classifies both skip-targeted-test-only and e2e-linux-only-ci cleanly while still accepting historical 14-job runs above.
    const mergedMacosTargetedJobs = targetedBackendJobs.filter(
      (j) => j.name !== 'Full CI / build-binary-macos',
    )
    const mergedMacosTargeted = runInspectScript({ jobs: mergedMacosTargetedJobs })
    expect(
      mergedMacosTargeted.status,
      mergedMacosTargeted.stdout + mergedMacosTargeted.stderr,
    ).toBe(0)
    expect(mergedMacosTargeted.mode).toBe('skip-targeted-test-only')
  }, 15_000)

  test('classifies verified Linux-only e2e runs, also as GitHub lists them', () => {
    // 2d. RFC-635: Verified frontend-only E2E run (4 Linux E2E shards succeeded, cross-OS build+E2E skipped)
    //     selects e2e-linux-only-ci so macOS/Windows timings are preserved from --merge-base.
    const linuxOnlyE2eJobs = [
      { name: 'Classify CI verification tier', conclusion: 'success' },
      { name: 'Full CI / Backend frontend-contract tests (ubuntu-latest)', conclusion: 'success' },
      { name: 'Full CI / Backend tests (real PostgreSQL)', conclusion: 'skipped' },
      {
        name: 'Full CI / Build production binary + e2e artifact (smoke) (ubuntu-24.04)',
        conclusion: 'success',
      },
      { name: 'Full CI / build-binary-macos', conclusion: 'skipped' },
      { name: 'Full CI / build-binary-windows', conclusion: 'skipped' },
      { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 1/4)', conclusion: 'success' },
      { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 2/4)', conclusion: 'success' },
      { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 3/4)', conclusion: 'success' },
      { name: 'Full CI / Playwright e2e (ubuntu-24.04 shard 4/4)', conclusion: 'success' },
      { name: 'Full CI / e2e-macos', conclusion: 'skipped' },
      { name: 'Full CI / e2e-windows', conclusion: 'skipped' },
      { name: 'CI required', conclusion: 'success' },
    ]
    const linuxOnlyE2e = runInspectScript({
      artifacts: [
        'e2e-test-timings-linux-1',
        'e2e-test-timings-linux-2',
        'e2e-test-timings-linux-3',
        'e2e-test-timings-linux-4',
      ],
      jobs: linuxOnlyE2eJobs,
    })
    expect(linuxOnlyE2e.status, linuxOnlyE2e.stdout + linuxOnlyE2e.stderr).toBe(0)
    expect(linuxOnlyE2e.mode).toBe('e2e-linux-only-ci')

    const hostedLinuxOnly = runInspectScript({
      artifacts: hostedLinuxArtifacts,
      jobs: hostedLinuxOnlyJobs,
    })
    expect(hostedLinuxOnly.status, hostedLinuxOnly.stdout + hostedLinuxOnly.stderr).toBe(0)
    expect(hostedLinuxOnly.mode).toBe('e2e-linux-only-ci')

    // 2f. RFC-690 P0-6: the same without the macOS build, 13 jobs instead of 14.
    const mergedMacosLinuxOnlyJobs = hostedLinuxOnlyJobs.filter(
      (job, index) => !(job.name === skippedBuildMatrix && index === 5),
    )
    const mergedMacosLinuxOnly = runInspectScript({
      artifacts: hostedLinuxArtifacts,
      jobs: mergedMacosLinuxOnlyJobs,
    })
    expect(
      mergedMacosLinuxOnly.status,
      mergedMacosLinuxOnly.stdout + mergedMacosLinuxOnly.stderr,
    ).toBe(0)
    expect(mergedMacosLinuxOnly.mode).toBe('e2e-linux-only-ci')
  }, 15_000)

  test('a run that is no verified Linux-only one is asked for the timings of every platform', () => {
    // A cross-OS job that did run keeps the run out of the Linux-only branch, also when the
    // other cross-OS jobs are listed as skipped placeholders: the collector then asks for the
    // artifacts of every platform and fails closed on the missing ones.
    const oneCrossOsJobRan = runInspectScript({
      artifacts: hostedLinuxArtifacts,
      jobs: [
        ...hostedLinuxOnlyJobs,
        { name: 'Full CI / Playwright e2e (windows-latest shard 1/2)', conclusion: 'success' },
      ],
    })
    expect(oneCrossOsJobRan.status, oneCrossOsJobRan.stdout + oneCrossOsJobRan.stderr).toBe(0)
    expect(oneCrossOsJobRan.mode).toBe('e2e-only-ci')

    // Fewer skipped cross-OS jobs than the Windows build and suite of the workflow is not a
    // verified Linux-only run either.
    const firstSkippedE2e = hostedLinuxOnlyJobs.findIndex((job) => job.name === skippedE2eMatrix)
    const missingCrossOsJobs = runInspectScript({
      artifacts: hostedLinuxArtifacts,
      jobs: hostedLinuxOnlyJobs.filter(
        (job, index) =>
          job.name !== skippedBuildMatrix &&
          (job.name !== skippedE2eMatrix || index === firstSkippedE2e),
      ),
    })
    expect(missingCrossOsJobs.status, missingCrossOsJobs.stdout + missingCrossOsJobs.stderr).toBe(0)
    expect(missingCrossOsJobs.mode).toBe('e2e-only-ci')
  }, 15_000)

  test('fails closed on unexpected zero-artifact runs', () => {
    // 3. Unexpected zero-artifact runs MUST fail closed (exit non-zero).
    const brokenCases: readonly [string, { name: string; conclusion: string }[]][] = [
      ['zero jobs at all', [{ name: 'Classify CI verification tier', conclusion: 'success' }]],
      [
        'docs-only with unexpected Full CI job',
        [
          { name: 'Docs fast gate (links + doc contract tests)', conclusion: 'success' },
          { name: 'Full CI / Backend tests (ubuntu-latest shard 1/5)', conclusion: 'success' },
        ],
      ],
      [
        'frontend-test-only with PG NOT skipped',
        frontendTestOnlyJobs.map((j) =>
          j.name === 'Full CI / Backend tests (real PostgreSQL)'
            ? { ...j, conclusion: 'success' }
            : j,
        ),
      ],
      [
        'frontend-test-only with E2E NOT skipped',
        frontendTestOnlyJobs.map((j) =>
          j.name === 'Full CI / Playwright e2e (ubuntu-24.04 shard 1/4)'
            ? { ...j, conclusion: 'success' }
            : j,
        ),
      ],
      [
        'frontend-test-only with core shard present',
        [
          ...frontendTestOnlyJobs,
          { name: 'Full CI / Backend tests (ubuntu-latest shard 1/5)', conclusion: 'success' },
        ],
      ],
    ]
    for (const [label, jobs] of brokenCases) {
      const res = runInspectScript({ jobs })
      expect(res.status, `${label}: expected non-zero exit`).not.toBe(0)
      // For this reason, not because something the script needs is missing.
      expect(res.stdout, label).toContain('has 0 artifacts without verified docs-only')
    }
  }, 15_000)

  test('reads the frontend timings of both shards and fails closed on one of them', () => {
    // 4. RFC-696 T1e: frontend-only full Vitest run (2/2 frontend-test-timings-*) classifies as
    //    `frontend-only-ci` + `has_frontend_timings=true`, while partial frontend artifacts fail closed.
    const frontendFullJobs = [
      ...frontendTestOnlyJobs,
      { name: 'Full CI / Frontend tests (ubuntu-latest shard 1/2)', conclusion: 'success' },
      { name: 'Full CI / Frontend tests (ubuntu-latest shard 2/2)', conclusion: 'success' },
    ]
    const frontendOnly = runInspectScript({
      artifacts: ['frontend-test-timings-1', 'frontend-test-timings-2'],
      jobs: frontendFullJobs,
    })
    expect(frontendOnly.status, frontendOnly.stdout + frontendOnly.stderr).toBe(0)
    expect(frontendOnly.mode).toBe('frontend-only-ci')

    const partialFrontendOnly = runInspectScript({
      artifacts: ['frontend-test-timings-1'],
      jobs: frontendFullJobs,
    })
    expect(partialFrontendOnly.status).not.toBe(0)
    expect(partialFrontendOnly.stdout).toContain(
      'Inconsistent frontend-only CI timing artifacts on run 12345 (frontend_count=1,',
    )

    const partialFrontendMixed = runInspectScript({
      artifacts: [...hostedLinuxArtifacts, 'frontend-test-timings-1'],
      jobs: hostedLinuxOnlyJobs,
    })
    expect(partialFrontendMixed.status).not.toBe(0)
    expect(partialFrontendMixed.stdout).toContain(
      'Incomplete frontend timing artifacts on run 12345 (frontend=1,',
    )

    const fullFrontendMixed = runInspectScript({
      artifacts: [...hostedLinuxArtifacts, 'frontend-test-timings-1', 'frontend-test-timings-2'],
      jobs: hostedLinuxOnlyJobs,
    })
    expect(fullFrontendMixed.status, fullFrontendMixed.stdout + fullFrontendMixed.stderr).toBe(0)
    expect(fullFrontendMixed.mode).toBe('e2e-linux-only-ci')
  }, 15_000)

  // RFC-742: macOS left the main CI, so four build / E2E jobs remain, two of them on Windows. Their
  // names are taken from ci-work.yml itself. The older shapes stay in the cases above: a run
  // from before the change must still be read.
  // Each of the ten scripts starts many short programs and took up to 7 s on a loaded machine. It gets
  // 30 s, and the case outlasts all ten: a slow one then fails by name, not as a wrong classification.
  test('RFC-742: a main CI run without a macOS job is recognised, and one job fewer is not', () => {
    const inspect = (payload: Parameters<typeof runInspectScript>[0]) =>
      runInspectScript(payload, 30_000)
    const ciWork = parseYaml(
      readFileSync(resolve(REPO_ROOT, '.github/workflows/ci-work.yml'), 'utf8'),
    ) as { jobs: Record<string, { name: string }> }
    const skippedJob = (id: string) => ({
      name: `Full CI / ${ciWork.jobs[id]!.name}`,
      conclusion: 'skipped',
    })
    const e2eAndBuildIds = Object.keys(ciWork.jobs).filter((id) => /^(?:e2e|build-binary)/.test(id))
    expect(e2eAndBuildIds).toEqual(['build-binary', 'build-binary-windows', 'e2e', 'e2e-windows'])
    const skipped = e2eAndBuildIds.map(skippedJob)
    const oneShort = skipped.slice(1)

    const skippedPg = {
      name: 'Full CI / Backend tests (real PostgreSQL)',
      conclusion: 'skipped',
    }
    const contractJobs = [
      { name: 'Classify CI verification tier', conclusion: 'success' },
      { name: 'Full CI / Backend frontend-contract tests (ubuntu-latest)', conclusion: 'success' },
      skippedPg,
    ]
    const targetedJobs = [
      { name: 'Classify CI verification tier', conclusion: 'success' },
      { name: 'Full CI / Backend targeted tests (ubuntu-latest)', conclusion: 'success' },
      skippedPg,
    ]
    const frontendShards = [1, 2].map((shard) => ({
      name: `Full CI / Frontend tests (ubuntu-latest shard ${shard}/2)`,
      conclusion: 'success',
    }))
    const linuxE2eJobs = [
      ...contractJobs,
      {
        name: 'Full CI / Build production binary + e2e artifact (smoke) (ubuntu-24.04)',
        conclusion: 'success',
      },
      ...[1, 2, 3, 4].map((shard) => ({
        name: `Full CI / Playwright e2e (ubuntu-24.04 shard ${shard}/4)`,
        conclusion: 'success',
      })),
    ]
    const four = (prefix: string) => [1, 2, 3, 4].map((shard) => `${prefix}-${shard}`)
    const coreArtifacts = four('backend-core-timings')
    const linuxArtifacts = four('e2e-test-timings-Linux')

    const recognised: readonly [string, Parameters<typeof runInspectScript>[0]][] = [
      ['skip-targeted-test-only', { jobs: [...targetedJobs, ...skipped] }],
      ['skip-frontend-test-only', { jobs: [...contractJobs, ...skipped] }],
      [
        'frontend-only-ci',
        {
          artifacts: ['frontend-test-timings-1', 'frontend-test-timings-2'],
          jobs: [...contractJobs, ...frontendShards, ...skipped],
        },
      ],
      ['core-only-ci', { artifacts: coreArtifacts, jobs: skipped }],
      [
        'e2e-linux-only-ci',
        {
          artifacts: linuxArtifacts,
          jobs: [...linuxE2eJobs, skippedJob('build-binary-windows'), skippedJob('e2e-windows')],
        },
      ],
      // One Windows job is missing: not a verified Linux-only run.
      [
        'e2e-only-ci',
        { artifacts: linuxArtifacts, jobs: [...linuxE2eJobs, skippedJob('build-binary-windows')] },
      ],
    ]
    for (const [mode, payload] of recognised) {
      const result = inspect(payload)
      expect(result.status, `${mode}: ${result.stdout}${result.stderr}`).toBe(0)
      expect(result.mode).toBe(mode)
    }

    const coreShort = inspect({ artifacts: coreArtifacts, jobs: oneShort })
    expect(coreShort.status).not.toBe(0)
    expect(coreShort.stdout).toContain('matched=3, non_skipped=0')
    const targetedShort = inspect({ jobs: [...targetedJobs, ...oneShort] })
    expect(targetedShort.status).not.toBe(0)
    expect(targetedShort.stdout).toContain('e2e_build_jobs=3 e2e_non_skipped=0')
    const contractShort = inspect({ jobs: [...contractJobs, ...oneShort] })
    expect(contractShort.status).not.toBe(0)
    expect(contractShort.stdout).toContain('e2e_build_jobs=3 e2e_non_skipped=0')
    const frontendShort = inspect({
      artifacts: ['frontend-test-timings-1', 'frontend-test-timings-2'],
      jobs: [...contractJobs, ...frontendShards, ...oneShort],
    })
    expect(frontendShort.status).not.toBe(0)
    expect(frontendShort.stdout).toContain('e2e_build_jobs=3 e2e_non_skipped=0')
  }, 310_000)
})
