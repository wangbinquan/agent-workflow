// RFC-631: regression tests for Layer B `loadOperationSourceManifest` fixture caching,
// lazy `catalogArtifacts` evaluation, `AW_E2E_BUILD`-gated observer poll capping,
// `rfc359-p0-mutations-core` default repo root & dual-provider DAG scheduling, and
// 4-slot shared-pool PostgreSQL gate + P0 mutation overlap with wakeup barrier and env isolation.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import { composeLocalEpochSwitchDependencies } from '@/modules/system-operations/composition/localEpochSwitch'
import { effectiveObserverPollIntervalMs } from '@/platform/background/daemonCadence'
import { resolveConfigurationValue } from '@/platform/configuration/configurationValues'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { releasedPostgresqlSources } from '@/platform/persistence/migration/epoch1/releasedPostgresql'
import {
  loadOperationSourceManifest,
  type ReferenceCatalogs,
} from '@/platform/persistence/migration/freeze/sourceManifest'
import { createExternalTargetPreflight } from '@/platform/persistence/migration/target/preflightAdapter'
import { canonicalSchemaJson, digestSchemaContract } from '@/platform/persistence/schema/canonical'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { PostgresqlCatalogArtifact } from '@/platform/persistence/schema/history/catalog'
import {
  DEFAULT_REPOSITORY_ROOT,
  runP0Mutations,
  sourceFiles,
  type Phase,
  type PhaseRunResult,
  type Provider,
} from '../../../scripts/ci/rfc359-p0-mutations-core'
import { orderGateFilesLpt, runPostgresqlGate } from '../../../scripts/ci/run-postgresql-gate'
import { operatedSwitch } from './helpers/epochSwitchProgram'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

function makeStubPostgresqlRuntime(options: {
  major?: number
  occupied?: boolean
  fingerprint?: string
  onReserve?: () => never
}): {
  runtime: PostgresqlDatabaseRuntime
  counts: { readiness: number; emptyCheck: number; reserve: number; close: number }
} {
  const counts = { readiness: 0, emptyCheck: 0, reserve: 0, close: 0 }
  const major = options.major ?? 17
  const fingerprint = options.fingerprint ?? 'pg:scratch-stub'
  const pool = {
    async unsafe(query: string) {
      if (query.includes('server_version_num')) {
        return [{ version: String(major * 10_000) }]
      }
      if (query.includes('pg_namespace')) {
        counts.emptyCheck++
        return options.occupied ? [{ '?column?': 1 }] : []
      }
      return []
    },
    async reserve() {
      counts.reserve++
      if (options.onReserve) options.onReserve()
      throw new Error('live-compile-invoked')
    },
  }
  const runtime = {
    providerPool: () => pool,
    async readiness() {
      counts.readiness++
      return { databaseFingerprint: fingerprint, ready: true }
    },
    async close() {
      counts.close++
    },
  } as unknown as PostgresqlDatabaseRuntime
  return { runtime, counts }
}

async function buildSignedReferenceCatalogs(major: number): Promise<{
  chainDigest: string
  payload: ReferenceCatalogs
  serialized: Buffer
}> {
  const history = await loadFrozenEpoch1History()
  const versions = [...history.postgresql.versions, ...releasedPostgresqlSources]
  const chainDigest = digestSchemaContract({
    frozen: history.chainDigest,
    released: releasedPostgresqlSources.map((source) => source.plan.digest),
  })
  const payload: ReferenceCatalogs = {
    version: 1,
    chainDigest,
    postgresqlMajor: major,
    catalogs: versions.map((version) => ({
      postgresqlMajor: major,
      planDigest: version.plan.digest,
      catalog: { tables: [], indexes: [], triggers: [] },
      digest: digestSchemaContract({ planDigest: version.plan.digest, major }),
    })) as unknown as ReferenceCatalogs['catalogs'],
  }
  const serialized = Buffer.from(
    canonicalSchemaJson({ payload, digest: digestSchemaContract(payload) }),
  )
  return { chainDigest, payload, serialized }
}

describe('RFC-631 T4 — loadOperationSourceManifest Layer B safety invariants', () => {
  test('Layer B hit bypasses live compile while still enforcing requireEmpty and cache.writeOnce; corrupt/disabled cache falls back to live compile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc631-source-manifest-'))
    const previousCacheDir = process.env.AW_TEST_FIXTURE_CACHE_DIR
    const previousCatalogCacheDir = process.env.AW_OP_SOURCE_CATALOG_CACHE_DIR
    try {
      delete process.env.AW_OP_SOURCE_CATALOG_CACHE_DIR
      const major = 17
      const { chainDigest, serialized } = await buildSignedReferenceCatalogs(major)
      const cacheFile = join(
        dir,
        'op-source-catalogs',
        `${chainDigest.replace(/^sha256:/, '')}-pg${major}.json`,
      )
      mkdirSync(join(dir, 'op-source-catalogs'), { recursive: true })
      writeFileSync(cacheFile, serialized)
      process.env.AW_TEST_FIXTURE_CACHE_DIR = dir

      // 1. Warm Layer B hit with Layer A explicitly bypassed (`memoryCache: null`).
      const writtenToOpCache = new Map<string, Uint8Array>()
      const stubHit = makeStubPostgresqlRuntime({ major, occupied: false })
      const manifest = await loadOperationSourceManifest({
        runtime: stubHit.runtime,
        profileRef: 'scratch-test',
        sourceFingerprint: 'sqlite:source',
        supportedMajors: [major],
        memoryCache: null,
        cache: {
          read: async () => null,
          writeOnce: async (name, bytes) => {
            writtenToOpCache.set(name, bytes)
          },
        },
      })
      expect(manifest).toBeDefined()
      expect(stubHit.counts.emptyCheck).toBe(1)
      expect(stubHit.counts.reserve).toBe(0)
      expect(stubHit.counts.close).toBe(1)
      expect(writtenToOpCache.size).toBe(1)

      // 2. Non-empty scratch DB MUST still fail closed even when Layer A & Layer B are both warm!
      const warmMap = new Map<string, ReferenceCatalogs>()
      const stubOccupied = makeStubPostgresqlRuntime({ major, occupied: true })
      await expect(
        loadOperationSourceManifest({
          runtime: stubOccupied.runtime,
          profileRef: 'scratch-test',
          sourceFingerprint: 'sqlite:source',
          supportedMajors: [major],
          memoryCache: warmMap,
          cache: {
            read: async () => null,
            writeOnce: async () => undefined,
          },
        }),
      ).rejects.toThrow('postgresql-scratch-not-empty')
      expect(stubOccupied.counts.reserve).toBe(0)

      // 3. Corrupt Layer B file is ignored and falls back to live compilation (`reserve()`).
      writeFileSync(cacheFile, '{"payload": {"version": 1}, "digest": "tampered"}')
      const stubCorrupt = makeStubPostgresqlRuntime({ major, occupied: false })
      await expect(
        loadOperationSourceManifest({
          runtime: stubCorrupt.runtime,
          profileRef: 'scratch-test',
          sourceFingerprint: 'sqlite:source',
          supportedMajors: [major],
          memoryCache: null,
          cache: {
            read: async () => null,
            writeOnce: async () => undefined,
          },
        }),
      ).rejects.toThrow('live-compile-invoked')
      expect(stubCorrupt.counts.emptyCheck).toBe(1)
      expect(stubCorrupt.counts.reserve).toBe(1)

      // 4. Relative or unset AW_TEST_FIXTURE_CACHE_DIR disables Layer B and falls back to live compile.
      writeFileSync(cacheFile, serialized)
      process.env.AW_TEST_FIXTURE_CACHE_DIR = 'relative/not-allowed'
      const stubRelative = makeStubPostgresqlRuntime({ major, occupied: false })
      await expect(
        loadOperationSourceManifest({
          runtime: stubRelative.runtime,
          profileRef: 'scratch-test',
          sourceFingerprint: 'sqlite:source',
          supportedMajors: [major],
          memoryCache: null,
          cache: {
            read: async () => null,
            writeOnce: async () => undefined,
          },
        }),
      ).rejects.toThrow('live-compile-invoked')
      expect(stubRelative.counts.reserve).toBe(1)

      // 5. RFC-632: AW_OP_SOURCE_CATALOG_CACHE_DIR takes precedence over AW_TEST_FIXTURE_CACHE_DIR,
      //    falls back to live compile on corruption, and rejects relative paths without silently falling back.
      const dedicatedDir = join(dir, 'dedicated-catalogs')
      mkdirSync(dedicatedDir, { recursive: true })
      const dedicatedFile = join(
        dedicatedDir,
        `${chainDigest.replace(/^sha256:/, '')}-pg${major}.json`,
      )
      writeFileSync(dedicatedFile, serialized)
      // Corrupt fallback dir while dedicated dir is valid -> dedicated dir wins!
      writeFileSync(cacheFile, '{"payload": {"version": 1}, "digest": "corrupt-fallback"}')
      process.env.AW_TEST_FIXTURE_CACHE_DIR = dir
      process.env.AW_OP_SOURCE_CATALOG_CACHE_DIR = dedicatedDir
      const stubDedicatedHit = makeStubPostgresqlRuntime({ major, occupied: false })
      const dedicatedManifest = await loadOperationSourceManifest({
        runtime: stubDedicatedHit.runtime,
        profileRef: 'scratch-test',
        sourceFingerprint: 'sqlite:source',
        supportedMajors: [major],
        memoryCache: null,
        cache: {
          read: async () => null,
          writeOnce: async () => undefined,
        },
      })
      expect(dedicatedManifest).toBeDefined()
      expect(stubDedicatedHit.counts.reserve).toBe(0)

      // Corrupt dedicated file falls back to live compile even if fallback dir is valid.
      writeFileSync(cacheFile, serialized)
      writeFileSync(dedicatedFile, '{"payload": {"version": 1}, "digest": "tampered"}')
      const stubDedicatedCorrupt = makeStubPostgresqlRuntime({ major, occupied: false })
      await expect(
        loadOperationSourceManifest({
          runtime: stubDedicatedCorrupt.runtime,
          profileRef: 'scratch-test',
          sourceFingerprint: 'sqlite:source',
          supportedMajors: [major],
          memoryCache: null,
          cache: {
            read: async () => null,
            writeOnce: async () => undefined,
          },
        }),
      ).rejects.toThrow('live-compile-invoked')
      expect(stubDedicatedCorrupt.counts.reserve).toBe(1)

      // Relative AW_OP_SOURCE_CATALOG_CACHE_DIR is rejected (does NOT read fallback dir).
      process.env.AW_OP_SOURCE_CATALOG_CACHE_DIR = 'relative/catalog-dir'
      const stubDedicatedRelative = makeStubPostgresqlRuntime({ major, occupied: false })
      await expect(
        loadOperationSourceManifest({
          runtime: stubDedicatedRelative.runtime,
          profileRef: 'scratch-test',
          sourceFingerprint: 'sqlite:source',
          supportedMajors: [major],
          memoryCache: null,
          cache: {
            read: async () => null,
            writeOnce: async () => undefined,
          },
        }),
      ).rejects.toThrow('live-compile-invoked')
      expect(stubDedicatedRelative.counts.reserve).toBe(1)
    } finally {
      if (previousCacheDir === undefined) delete process.env.AW_TEST_FIXTURE_CACHE_DIR
      else process.env.AW_TEST_FIXTURE_CACHE_DIR = previousCacheDir
      if (previousCatalogCacheDir === undefined) delete process.env.AW_OP_SOURCE_CATALOG_CACHE_DIR
      else process.env.AW_OP_SOURCE_CATALOG_CACHE_DIR = previousCatalogCacheDir
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})

describe('RFC-631 T3 / T5 — lazy catalogArtifacts & AW_E2E_BUILD observer poll cap', () => {
  test('lazy catalogArtifacts is never evaluated during SQLite composition and memoizes once on PG preflight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc631-lazy-cat-'))
    try {
      let localCalls = 0
      const deps = composeLocalEpochSwitchDependencies(
        {
          ...composeEpochSwitchMaterial(),
          postgresqlCatalogs: () => {
            localCalls++
            return []
          },
        },
        operatedSwitch({ appHome: dir, config: resolveConfigurationValue({}), env: {} }),
      )
      expect(deps).toBeDefined()
      expect(localCalls).toBe(0)

      let preflightCalls = 0
      const stubRuntime = makeStubPostgresqlRuntime({ major: 17, fingerprint: 'pg:target' }).runtime

      const adapter = createExternalTargetPreflight({
        runtime: () => stubRuntime,
        catalogArtifacts: () => {
          preflightCalls++
          return [{ postgresqlMajor: 17 } as unknown as PostgresqlCatalogArtifact]
        },
      })
      expect(preflightCalls).toBe(0)

      await adapter
        .preflight({
          provider: 'postgresql',
          location: { kind: 'postgresql-target', profileRef: 'target-1' },
          sourceFingerprint: 'sqlite:source',
        })
        .catch(() => undefined)
      await adapter
        .preflight({
          provider: 'postgresql',
          location: { kind: 'postgresql-target', profileRef: 'target-1' },
          sourceFingerprint: 'sqlite:source',
        })
        .catch(() => undefined)
      expect(preflightCalls).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('effectiveObserverPollIntervalMs enforces AW_E2E_BUILD gate and strict positive-integer parsing', () => {
    // Production builds (`isE2eBuild=false`) MUST ignore AW_E2E_OBSERVER_POLL_CAP_MS completely.
    expect(
      effectiveObserverPollIntervalMs(30_000, { AW_E2E_OBSERVER_POLL_CAP_MS: '1000' }, false),
    ).toBe(30_000)

    // E2E builds cap configuredMs when given a positive integer, without inflating shorter intervals.
    expect(
      effectiveObserverPollIntervalMs(30_000, { AW_E2E_OBSERVER_POLL_CAP_MS: '1000' }, true),
    ).toBe(1_000)
    expect(
      effectiveObserverPollIntervalMs(500, { AW_E2E_OBSERVER_POLL_CAP_MS: '1000' }, true),
    ).toBe(500)

    // Missing, empty, zero, negative, float, or non-numeric env values are ignored safely.
    for (const raw of [undefined, '', '0', '-50', '1.5', 'abc', '1000ms']) {
      expect(
        effectiveObserverPollIntervalMs(30_000, { AW_E2E_OBSERVER_POLL_CAP_MS: raw }, true),
        String(raw),
      ).toBe(30_000)
    }
  })
})

describe('RFC-631 T6 — rfc359-p0-mutations-core & 4-slot shared-pool PostgreSQL gate', () => {
  const syntheticPhases: readonly Phase[] = [
    { id: 'current-before', passes: [], failures: [] },
    { id: 'mut-1', mutation: 'mut-1', passes: [], failures: [] },
    { id: 'mut-2', mutation: 'mut-2', passes: [], failures: [] },
    { id: 'mut-3', mutation: 'mut-3', passes: [], failures: [] },
    { id: 'mut-4', mutation: 'mut-4', passes: [], failures: [] },
    { id: 'current-after', passes: [], failures: [] },
  ]

  function makeFakePhaseResult(
    provider: Provider,
    phase: Phase,
    outputDir: string,
    valid = true,
  ): PhaseRunResult {
    return {
      provider,
      phase: phase.id,
      mutation: phase.mutation ?? null,
      command: ['bun', 'test'],
      exitCode: valid ? (phase.mutation ? 1 : 0) : 1,
      signalCode: null,
      durationMs: 5,
      logPath: join(outputDir, `${provider}-${phase.id}.log`),
      logSha256: '0'.repeat(64),
      valid,
      reasons: valid ? [] : ['forced failure'],
      expectedPasses: [],
      expectedFailures: [],
      actualPasses: [],
      actualFailures: [],
      summary: { pass: 1, fail: 0, expects: 1 },
    }
  }

  test('DEFAULT_REPOSITORY_ROOT resolves to repo root and sourceFiles fingerprints rfc359-p0-mutations-core.ts', () => {
    expect(DEFAULT_REPOSITORY_ROOT).toBe(REPO_ROOT)
    expect(sourceFiles).toContain('scripts/ci/rfc359-p0-mutations-core.ts')
    expect(
      existsSync(join(DEFAULT_REPOSITORY_ROOT, 'scripts/ci/rfc359-p0-mutations-core.ts')),
    ).toBe(true)
  })

  test('runP0Mutations enforces per-provider DAG order while sharing concurrency across sqlite + postgresql and writes deterministic results.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc631-p0-core-'))
    try {
      const completedByProvider: Record<Provider, string[]> = { sqlite: [], postgresql: [] }
      const startedBeforeAfter = new Set<string>()
      let inFlight = 0
      let maxInFlight = 0

      const summary = await runP0Mutations({
        providers: ['sqlite', 'postgresql'],
        phases: syntheticPhases,
        outputDir: dir,
        repoRoot: REPO_ROOT,
        sourceFiles: ['scripts/ci/rfc359-p0-mutations-core.ts'],
        concurrency: 4,
        onLog: () => {},
        runPhaseFn: async (provider, phase, outputDir) => {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          // Verify DAG order: mutations only start after `current-before`; `current-after` only after all 4 mutations.
          if (phase.id.startsWith('mut-')) {
            expect(completedByProvider[provider]).toContain('current-before')
          } else if (phase.id === 'current-after') {
            for (const mut of ['mut-1', 'mut-2', 'mut-3', 'mut-4']) {
              expect(completedByProvider[provider]).toContain(mut)
            }
            startedBeforeAfter.add(provider)
          }
          // Vary completion delays so phases finish out of declaration order.
          await Bun.sleep(phase.id === 'mut-1' ? 30 : phase.id === 'current-before' ? 15 : 8)
          inFlight--
          completedByProvider[provider].push(phase.id)
          return makeFakePhaseResult(provider, phase, outputDir, true)
        },
      })

      expect(summary.passed).toBe(true)
      expect(maxInFlight).toBe(4)
      expect([...startedBeforeAfter].sort()).toEqual(['postgresql', 'sqlite'])

      // Verify deterministic (provider, phase) ordering in results.json regardless of completion order.
      const disk = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')) as {
        status: string
        results: { provider: string; phase: string }[]
      }
      expect(disk.status).toBe('passed')
      expect(disk.results.map((r) => `${r.provider}:${r.phase}`)).toEqual([
        ...syntheticPhases.map((p) => `sqlite:${p.id}`),
        ...syntheticPhases.map((p) => `postgresql:${p.id}`),
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('runPostgresqlGate schedules LPT, wakes idle workers across DAG barriers to saturate 4 slots, isolates baseEnv vs slotEnv, and writes complete P0 results even on gate failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-rfc631-pg-overlap-'))
    const p0Dir = join(dir, 'p0')
    const logOut = join(dir, 'rfc357-postgres.log')
    const baseUrl = 'postgresql://postgres:postgres@127.0.0.1:5432/rfc357'

    try {
      const files = ['small.test.ts', 'heavy.test.ts', 'medium.test.ts', 'tiny.test.ts']
      const weights = {
        'small.test.ts': 1_000,
        'heavy.test.ts': 20_000,
        'medium.test.ts': 8_000,
        'tiny.test.ts': 200,
      }
      expect(orderGateFilesLpt(files, weights)).toEqual([1, 2, 0, 3])

      const gateStartOrder: string[] = []
      const gateUrls: string[] = []
      const p0Urls: string[] = []
      let p0InFlight = 0
      let maxP0InFlight = 0

      const run = await runPostgresqlGate({
        files,
        timingWeights: weights,
        baseUrl,
        concurrency: 4,
        repoRoot: REPO_ROOT,
        baseEnv: { AW_TEST_POSTGRESQL_URL: baseUrl, RFC357_DATABASE_URL: baseUrl },
        logOut,
        withP0MutationsDir: p0Dir,
        p0Providers: ['sqlite', 'postgresql'],
        p0Phases: syntheticPhases,
        p0SourceFiles: ['scripts/ci/rfc359-p0-mutations-core.ts'],
        onP0Log: () => {},
        provisionSlot: async () => {},
        cleanupSlot: async () => {},
        runFile: async (file, env) => {
          gateStartOrder.push(file)
          gateUrls.push(env.AW_TEST_POSTGRESQL_URL ?? '')
          await Bun.sleep(5)
          // Simulate one failing gate file to verify P0 evidence still completes & writes deterministically.
          return { exitCode: file === 'medium.test.ts' ? 1 : 0, output: `ran ${file}` }
        },
        runP0Phase: async (provider, phase, outputDir, opts) => {
          p0Urls.push(opts?.baseEnv?.AW_TEST_POSTGRESQL_URL ?? '')
          p0InFlight++
          maxP0InFlight = Math.max(maxP0InFlight, p0InFlight)
          await Bun.sleep(phase.id === 'current-before' ? 25 : 20)
          p0InFlight--
          return makeFakePhaseResult(provider, phase, outputDir, true)
        },
      })

      // 1. LPT order started heaviest file first, while `results` preserves original declaration order.
      expect(gateStartOrder[0]).toBe('heavy.test.ts')
      expect(run.results.map((r) => r.file)).toEqual(files)
      expect(run.failedFiles).toEqual(['medium.test.ts'])
      expect(existsSync(logOut)).toBe(true)

      // 2. Wakeup barrier prevented idle workers from exiting during `current-before`, saturating all 4 slots during mutations!
      expect(maxP0InFlight).toBe(4)

      // 3. Strict env isolation: gate files got ephemeral slot DBs; P0 phases got baseUrl (`rfc357`).
      for (const url of gateUrls) {
        expect(url).toMatch(/\/aw_pg_gate_\d+_[0-3]$/)
      }
      expect(p0Urls.length).toBe(syntheticPhases.length * 2)
      for (const url of p0Urls) {
        expect(url).toBe(baseUrl)
      }

      // 4. Complete deterministic P0 evidence was still written to disk even though `medium.test.ts` failed.
      expect(run.p0Summary?.passed).toBe(true)
      const disk = JSON.parse(readFileSync(join(p0Dir, 'results.json'), 'utf8')) as {
        status: string
        results: { provider: string; phase: string }[]
      }
      expect(disk.status).toBe('passed')
      expect(disk.results).toHaveLength(syntheticPhases.length * 2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
