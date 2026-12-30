import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { SQL } from 'bun'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfigurationValue } from '@/platform/configuration/configurationValues'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import {
  composeHostedEpochJob,
  runHostedEpochSwitchJob,
  verifyHostedEpochSwitch,
} from '@/modules/system-operations/composition/epochMigration'
import {
  composeLocalEpochSwitchDependencies,
  type LocalEpochSwitchOptions,
} from '@/modules/system-operations/composition/localEpochSwitch'
import { bytesDigest } from '@/platform/persistence/migration/conversion/digest'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { SupportedSourceManifest } from '@/platform/persistence/migration/supportedSources'
import type { EpochSwitchPlanView } from '@/modules/system-operations/public/types'
import {
  openIsolatedV1Source,
  type IsolatedV1Source,
  type V1Harness,
} from './helpers/rfc395V1Harness'
import { writeV2SourceRows } from './helpers/rfc395V2SourceRows'
import type { V2Harness } from './helpers/rfc395V2Harness'
import { converterMaterial, localEpochSwitch, operatedSwitch } from './helpers/epochSwitchProgram'
import {
  createRfc395FixtureDatabase,
  createRfc395FixtureRuntime,
} from './helpers/rfc395FixturePostgresql'
import { prepareRfc395SourceManifest } from './helpers/rfc395SourceManifestFixture'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { seedRequiredRows } from './helpers/rfc395V2/integrationFixtures'
import { seedFrozenPostgresqlSource } from './helpers/rfc395V3/sourceSeeds'

// These entry journeys compile all frozen catalogs, convert, restart and verify on real PG.
// RFC-704 T3a: overlap 2 independent scratch-DB journeys at a time (1 active + 1 lookahead)
// while keeping every test title, assertion, per-test timeout budget, and isolated DB unchanged.
setDefaultTimeout(180_000)

const PRODUCTION_MANIFEST_CONCURRENCY = 2

interface ProductionCaseHarness {
  readonly sourceProvider: DatabaseProvider
  readonly source: IsolatedV1Source
  readonly seedRequired: () => Promise<void>
  readonly appHome: string
  readonly pointerPath: string
  readonly options: LocalEpochSwitchOptions
  readonly env: Record<string, string | undefined>
  readonly scratchUrl: string
}

const planInput = {
  target: { provider: 'postgresql' as const, urlEnv: 'CIC_TARGET_URL' },
  scratchUrlEnv: 'CIC_SCRATCH_URL',
}

/** The job of a hosted switch as this release assembles it, except that it converts the previous format (RFC-749). */
function hostedSwitchJob(env: Readonly<Record<string, string | undefined>>) {
  const entry = () => composeHostedEpochJob(converterMaterial(), env)
  return {
    run: async () => runHostedEpochSwitchJob(env, entry()),
    verify: async () => verifyHostedEpochSwitch(env, entry()),
  }
}

function catalogFile(appHome: string, operationId: string): string {
  const root = join(appHome, 'database-migrations', operationId, 'source-catalogs')
  const files = readdirSync(root)
  expect(files).toHaveLength(1)
  return join(root, files[0]!)
}

async function runAndVerify(options: LocalEpochSwitchOptions, plan: EpochSwitchPlanView) {
  expect(plan.plan.payload.blocks).toEqual([])
  // Separate compositions model separate CLI invocations; neither injects a manifest.
  expect(
    (
      await localEpochSwitch(options).run({
        operationId: plan.operationId,
        approve: plan.plan.approvalDigest,
      })
    ).phase,
  ).toBe('activated')
  expect((await localEpochSwitch(options).verify({ operationId: plan.operationId })).phase).toBe(
    'verified',
  )
}

async function withProductionCase(
  baseUrl: string,
  sourceProvider: DatabaseProvider,
  getManifest: (provider: DatabaseProvider) => Promise<SupportedSourceManifest>,
  fn: (c: ProductionCaseHarness) => Promise<void>,
): Promise<void> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-prod-manifest-'))
  const [source, target, scratch] = await Promise.all([
    openIsolatedV1Source({
      provider: sourceProvider,
      sourceUrl: sourceProvider === 'postgresql' ? baseUrl : undefined,
      manifest: () => getManifest(sourceProvider),
    }),
    createRfc395FixtureDatabase(baseUrl),
    createRfc395FixtureDatabase(baseUrl),
  ])
  try {
    const seedAdapter = {
      sourceHarness: source as unknown as V1Harness,
      write: (table: string, rows: Parameters<typeof writeV2SourceRows>[2]) =>
        writeV2SourceRows(source as unknown as V1Harness, table, rows),
    } as unknown as V2Harness
    const buildOptions = async (): Promise<ProductionCaseHarness> => {
      const sourceUrl = new URL(baseUrl)
      if (sourceProvider === 'postgresql') {
        sourceUrl.pathname = `/${(await source.native.execute('SELECT current_database() AS name'))[0]!.name}`
      }
      const env: Record<string, string | undefined> = {
        ...process.env,
        CIC_SOURCE_URL: sourceUrl.toString(),
        CIC_TARGET_URL: target.url,
        CIC_SCRATCH_URL: scratch.url,
        AGENT_WORKFLOW_SOURCE_BORN_ON_POSTGRESQL: '1',
      }
      const options = operatedSwitch({
        appHome,
        config: resolveConfigurationValue(
          sourceProvider === 'postgresql'
            ? { database: { provider: 'postgresql', urlEnv: 'CIC_SOURCE_URL' } }
            : {},
        ),
        env,
      })
      return {
        sourceProvider,
        source,
        seedRequired: () => seedRequiredRows(seedAdapter),
        appHome,
        pointerPath: join(appHome, 'database-generation.json'),
        options,
        env,
        scratchUrl: scratch.url,
      }
    }
    // Note: source.install() runs inside fn (for PG it creates/clones the source DB), so
    // `options` must read `current_database()` AFTER `source.install()`. Pass a thin proxy
    // that resolves `options` once `source.install()` has run.
    let initialized: ProductionCaseHarness | undefined
    const ensureInitialized = async () => {
      if (!initialized) initialized = await buildOptions()
      return initialized
    }
    const proxy: ProductionCaseHarness = {
      sourceProvider,
      source,
      seedRequired: () => seedRequiredRows(seedAdapter),
      appHome,
      pointerPath: join(appHome, 'database-generation.json'),
      scratchUrl: scratch.url,
      get options(): LocalEpochSwitchOptions {
        if (!initialized) throw new Error('production case options accessed before install')
        return initialized.options
      },
      get env(): Record<string, string | undefined> {
        if (!initialized) throw new Error('production case env accessed before install')
        return initialized.env
      },
    }
    // Wrap source.install so `options`/`env` are populated immediately after installing,
    // and seed PostgreSQL epoch-1 required family-cutover rows just like `describeV3Providers`.
    const originalInstall = source.install.bind(source)
    ;(source as { install: IsolatedV1Source['install'] }).install = async (which) => {
      const version = await originalInstall(which)
      if (sourceProvider === 'postgresql') await seedFrozenPostgresqlSource(seedAdapter, version)
      initialized = undefined
      await ensureInitialized()
      return version
    }
    await fn(proxy)
  } finally {
    await Promise.allSettled([source.close(), target.drop(), scratch.drop()])
    rmSync(appHome, { recursive: true, force: true })
  }
}

type CaseId =
  | 'local-default'
  | 'bound-backup'
  | 'refuses-negative'
  | 'hosted-pre-seq'
  | 'cross-restore'

async function runCase(
  id: CaseId,
  baseUrl: string,
  getManifest: (provider: DatabaseProvider) => Promise<SupportedSourceManifest>,
): Promise<void> {
  if (id === 'local-default') {
    await withProductionCase(baseUrl, 'postgresql', getManifest, async (c) => {
      await c.source.install('head')
      await c.seedRequired()
      const reference = new SQL(c.scratchUrl, { max: 1 })
      try {
        const before = await c.source.fingerprint()
        const plan = await localEpochSwitch(c.options).plan(planInput)
        expect(plan.plan.payload.source.provider).toBe('postgresql')
        expect(plan.plan.payload.source.sourceVersion).toStartWith('postgresql:')
        expect(existsSync(catalogFile(c.appHome, plan.operationId))).toBe(true)
        expect(
          await reference.unsafe(
            "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'agent_workflow%'",
          ),
        ).toHaveLength(0)
        await runAndVerify(c.options, plan)
        // RFC-739: the operator said once, for this run, that the source was born on PostgreSQL. What became of a row is asked
        // from any shell later, and reads the source again without being told a second time.
        const { AGENT_WORKFLOW_SOURCE_BORN_ON_POSTGRESQL: said, ...env } = c.env
        expect(said).toBe('1')
        expect(
          await localEpochSwitch({ ...c.options, env }).trace({
            operationId: plan.operationId,
            table: 'users',
            key: [{ type: 'text', value: 'never-existed' }],
            replay: true,
          }),
        ).toMatchObject({ proof: 'not-found', targets: [] })
        expect(await c.source.fingerprint()).toEqual(before)
        expect(readGenerationPointerV2(c.pointerPath).payload).toMatchObject({
          provider: 'postgresql',
          schemaEpoch: 2,
          role: 'converted',
          operationId: plan.operationId,
        })
      } finally {
        await reference.close()
      }
    })
    return
  }

  if (id === 'bound-backup') {
    await withProductionCase(baseUrl, 'postgresql', getManifest, async (c) => {
      const version = await c.source.install('head')
      await c.seedRequired()
      const backup = await c.source.backup(version)
      try {
        expect(existsSync(join(backup.artifactRoot, 'source-evidence/binding.json'))).toBe(true)
        const plan = await localEpochSwitch(c.options).restoreBackup({
          ...planInput,
          artifact: backup.artifactRoot,
        })
        expect(plan.plan.payload.role).toBe('restored')
        expect(plan.plan.payload.source.provider).toBe('postgresql')
        await runAndVerify(c.options, plan)
        expect(readGenerationPointerV2(c.pointerPath).payload.role).toBe('restored')
      } finally {
        backup.close()
      }
    })
    return
  }

  if (id === 'refuses-negative') {
    await withProductionCase(baseUrl, 'postgresql', getManifest, async (c) => {
      await c.source.install('head')
      const reference = new SQL(c.scratchUrl, { max: 1 })
      const request = {
        scratchOwner: 'dbm_e2_production_negative',
        scratchProfileRef: 'env:CIC_SCRATCH_URL',
        location: { kind: 'postgresql-database' as const, profileRef: 'env:CIC_SOURCE_URL' },
        operationRoot: join(c.appHome, 'negative-source'),
        emptyTables: [],
      }
      const material = composeEpochSwitchMaterial()
      const discover = () =>
        composeLocalEpochSwitchDependencies(material, c.options).source.discover(request)
      try {
        const before = await c.source.fingerprint()
        await reference.unsafe('CREATE TABLE public.occupied_reference (id integer)')
        await expect(discover()).rejects.toThrow('scratch-not-empty')
        expect(await c.source.fingerprint()).toEqual(before)
        await reference.unsafe('DROP TABLE public.occupied_reference')
        const source = await discover()
        await source.close()
        const path = catalogFile(c.appHome, request.scratchOwner)
        const bytes = readFileSync(path)
        await c.source.native.execute(
          'ALTER TABLE agent_workflow.maintenance_state ADD COLUMN unknown_catalog_column text',
        )
        await expect(discover()).rejects.toMatchObject({ category: 'source-blocked' })
        const stored = JSON.parse(bytes.toString('utf8'))
        stored.payload.postgresqlMajor += 1
        writeFileSync(path, JSON.stringify(stored))
        await expect(discover()).rejects.toThrow('reference catalog cache differs')
      } finally {
        await reference.close()
      }
    })
    return
  }

  if (id === 'hosted-pre-seq') {
    await withProductionCase(baseUrl, 'postgresql', getManifest, async (c) => {
      await c.source.install('pre-seq')
      await c.seedRequired()
      const artifacts = new Map<string, { bytes: string; digest: string }>()
      let pointsAt = 'source'
      let prepared = false
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          const url = new URL(request.url)
          if (url.pathname.endsWith('/artifacts')) {
            if (request.method === 'GET')
              return Response.json(artifacts.get(url.searchParams.get('name')!) ?? null)
            // CrewStation refuses callback bodies above 32 MiB (CrewStation repository,
            // modules/release/http/databaseMigrationCallbacks.ts:9). The reference catalogs alone are
            // about 37 MiB; written as one document they failed the first hosted plan on CrewStation
            // (RFC-395 T19 / CS RFC-044 T9 acceptance, 2026-10-28).
            const text = await request.text()
            if (Buffer.byteLength(text) > 32 * 1024 * 1024)
              return Response.json(
                { error: 'validation', message: '迁移回调请求超过 32 MiB', details: {} },
                { status: 413 },
              )
            const body = JSON.parse(text) as { name: string; bytes: string; digest: string }
            const previous = artifacts.get(body.name)
            if (previous && previous.digest !== body.digest)
              return Response.json({ error: 'write-once-conflict' }, { status: 409 })
            const bytes = Buffer.from(body.bytes, 'base64')
            expect(bytesDigest(bytes)).toBe(body.digest)
            artifacts.set(body.name, { bytes: body.bytes, digest: body.digest })
            return Response.json({ digest: body.digest, bytes: bytes.length })
          }
          if (url.pathname.endsWith('/freeze/verify')) return Response.json({ verified: true })
          if (url.pathname.endsWith('/prepared')) {
            prepared = true
            return Response.json({})
          }
          if (url.pathname.endsWith('/activation'))
            return Response.json({ pointsAt, pointerDigest: null })
          return Response.json(
            { error: 'unexpected-control-request', path: url.pathname },
            { status: 400 },
          )
        },
      })
      const jobEnv = {
        CS_DATABASE_MIGRATION_OPERATION_ID: 'dbm_e2_production_hosted',
        CS_DATABASE_MIGRATION_SOURCE_URL: c.env.CIC_SOURCE_URL,
        CS_DATABASE_MIGRATION_TARGET_URL: c.env.CIC_TARGET_URL,
        CS_DATABASE_MIGRATION_SCRATCH_URL: c.scratchUrl,
        CS_DATABASE_MIGRATION_SOURCE_GENERATION: 'dbg_hosted_source',
        CS_DATABASE_MIGRATION_SOURCE_BORN_ON_POSTGRESQL: '1',
        CS_DATABASE_MIGRATION_FREEZE_REFERENCE: 'fixture-freeze',
        CS_DATABASE_MIGRATION_CONTROL_URL: server.url.toString(),
        CS_DATABASE_MIGRATION_SCRATCH_ROOT: join(c.appHome, 'job-one'),
      }
      try {
        const line = await hostedSwitchJob(jobEnv).run()
        const plan = JSON.parse(line.slice(line.indexOf('=') + 1)) as EpochSwitchPlanView
        expect(plan.plan.payload.blocks).toEqual([])
        expect(plan.plan.payload.source.provider).toBe('postgresql')
        const catalogNames = [...artifacts.keys()].filter((name) =>
          name.startsWith('source-catalogs/'),
        )
        expect(catalogNames).toHaveLength(1)
        const originalCatalog = artifacts.get(catalogNames[0]!)
        // The name holds a small pointer; the catalogs are chunked in the artifact port.
        const pointer = JSON.parse(
          Buffer.from(originalCatalog!.bytes, 'base64').toString('utf8'),
        ) as {
          digest: string
        }
        const chunks = [...artifacts.entries()].filter(([name]) =>
          name.startsWith(`.artifacts/${catalogNames[0]}.content/${pointer.digest.slice(7)}/`),
        )
        expect(chunks.length).toBeGreaterThan(2)
        for (const [, chunk] of chunks)
          expect(Buffer.from(chunk.bytes, 'base64').byteLength).toBeLessThanOrEqual(4 * 1024 * 1024)
        const upgraded = new SQL(c.scratchUrl, { max: 1 })
        try {
          expect(
            (await upgraded.unsafe("SELECT to_regclass('agent_workflow.node_runs') AS name"))[0]!
              .name,
          ).not.toBeNull()
        } finally {
          await upgraded.close()
        }
        rmSync(jobEnv.CS_DATABASE_MIGRATION_SCRATCH_ROOT, { recursive: true, force: true })
        const resumed = {
          ...jobEnv,
          CS_DATABASE_MIGRATION_SCRATCH_ROOT: join(c.appHome, 'job-two'),
          CS_DATABASE_MIGRATION_ACTION: 'run',
          CS_DATABASE_MIGRATION_APPROVE: plan.plan.approvalDigest,
        }
        expect(await hostedSwitchJob(resumed).run()).toStartWith('CS_DATABASE_MIGRATION_RECEIPT=')
        expect(prepared).toBe(true)
        pointsAt = 'target'
        expect(await hostedSwitchJob(resumed).verify()).toStartWith(
          'CS_DATABASE_MIGRATION_RECEIPT=',
        )
        expect(artifacts.get(catalogNames[0]!)).toEqual(originalCatalog)
      } finally {
        await server.stop(true)
      }
    })
    return
  }

  // cross-restore
  await withProductionCase(baseUrl, 'sqlite', getManifest, async (c) => {
    const version = await c.source.install('pre-seq')
    const backup = await c.source.backup(version)
    try {
      const plan = await localEpochSwitch(c.options).restoreBackup({
        ...planInput,
        artifact: backup.artifactRoot,
      })
      expect(plan.plan.payload.source.provider).toBe('sqlite')
      expect(plan.plan.payload.source.location).toMatchObject({
        kind: 'backup',
        sourceKind: 'logical-artifact',
      })
      const catalog = readFileSync(catalogFile(c.appHome, plan.operationId))
      await runAndVerify(c.options, plan)
      expect(readFileSync(catalogFile(c.appHome, plan.operationId))).toEqual(catalog)
      expect(readGenerationPointerV2(c.pointerPath).payload.role).toBe('restored')
    } finally {
      backup.close()
    }
  })
}

const activeProviders = resolveTestProviders(process.env)
const runPg = activeProviders.includes('postgresql')
const runCross = runPg && activeProviders.includes('sqlite')

if (runPg) {
  const scheduledCases: CaseId[] = [
    'local-default',
    'bound-backup',
    'refuses-negative',
    'hosted-pre-seq',
    ...(runCross ? (['cross-restore'] as const) : []),
  ]
  const pending: CaseId[] = [...scheduledCases]
  const waiting = new Set<CaseId>()
  const startedWaiters = new Map<CaseId, () => void>()
  const started = new Map<CaseId, Promise<PromiseSettledResult<void>>>()
  const manifests = new Map<DatabaseProvider, Promise<SupportedSourceManifest>>()
  let running = 0
  let cachedBaseUrl: string | undefined

  const getBaseUrl = (): string => {
    if (cachedBaseUrl) return cachedBaseUrl
    const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
    const baseUrl = urlEnv ? process.env[urlEnv] : undefined
    if (!baseUrl) {
      throw new Error(
        'PostgreSQL test URL environment variable is required for production manifest tests',
      )
    }
    cachedBaseUrl = baseUrl
    return baseUrl
  }

  const getManifest = (provider: DatabaseProvider) => {
    let pendingManifest = manifests.get(provider)
    if (!pendingManifest) {
      const baseUrl = getBaseUrl()
      pendingManifest = (async () => {
        if (provider === 'sqlite') {
          return prepareRfc395SourceManifest({ provider: 'sqlite' })
        }
        const refDb = await createRfc395FixtureDatabase(baseUrl)
        const refRuntime = createRfc395FixtureRuntime({
          generationId: 'dbg_rfc395_prod_manifest_ref',
          config: {
            provider: 'postgresql',
            urlEnv: 'PROD_MANIFEST_REF_URL',
            poolMax: 1,
            connectTimeoutMs: 10_000,
            statementTimeoutMs: 30_000,
            idleTimeoutMs: 30_000,
          },
          env: { PROD_MANIFEST_REF_URL: refDb.url },
        })
        try {
          return await prepareRfc395SourceManifest({
            provider: 'postgresql',
            referencePool: refRuntime.providerPool('migration'),
            identityUrl: baseUrl,
          })
        } finally {
          await refRuntime.close().catch(() => {})
          await refDb.drop().catch(() => {})
        }
      })()
      manifests.set(provider, pendingManifest)
    }
    return pendingManifest
  }

  const launchCase = (id: CaseId): Promise<PromiseSettledResult<void>> => {
    const existing = started.get(id)
    if (existing) return existing
    const idx = pending.indexOf(id)
    if (idx >= 0) pending.splice(idx, 1)
    running += 1
    const baseUrl = getBaseUrl()
    const promise: Promise<PromiseSettledResult<void>> = runCase(id, baseUrl, getManifest)
      .then(
        (): PromiseSettledResult<void> => ({ status: 'fulfilled', value: undefined }),
        (reason: unknown): PromiseSettledResult<void> => ({ status: 'rejected', reason }),
      )
      .finally(() => {
        running -= 1
        pump(false)
      })
    started.set(id, promise)
    const notify = startedWaiters.get(id)
    if (notify) {
      startedWaiters.delete(id)
      notify()
    }
    return promise
  }

  const pump = (allowLookahead: boolean): void => {
    while (running < PRODUCTION_MANIFEST_CONCURRENCY) {
      let nextId: CaseId | undefined
      for (const candidate of waiting) {
        if (!started.has(candidate)) {
          nextId = candidate
          break
        }
      }
      if (!nextId && allowLookahead) {
        nextId = pending.find((candidate) => !started.has(candidate))
      }
      if (!nextId) break
      launchCase(nextId)
    }
  }

  const assertCasePassed = async (id: CaseId) => {
    waiting.add(id)
    try {
      // Ensure requested case starts first (immune to --randomize), plus at most 1 lookahead.
      if (!started.has(id)) {
        const idx = pending.indexOf(id)
        if (idx > 0) {
          pending.splice(idx, 1)
          pending.unshift(id)
        }
      }
      pump(true)
      if (!started.has(id)) {
        await new Promise<void>((resolve) => {
          startedWaiters.set(id, resolve)
        })
      }
      const outcome = await started.get(id)!
      if (outcome.status === 'rejected') throw outcome.reason
    } finally {
      waiting.delete(id)
    }
  }

  afterAll(async () => {
    await Promise.allSettled([...started.values()])
  }, 180_000)

  describe('production epoch-1 PostgreSQL source manifest [postgresql]', () => {
    test('default local composition identifies, freezes, converts and verifies the real source', async () => {
      await assertCasePassed('local-default')
    })

    test('bound old PostgreSQL backup uses the same manifest before journal creation and at run', async () => {
      await assertCasePassed('bound-backup')
    })

    test('default composition refuses occupied references, unknown physical catalogs and changed cache', async () => {
      await assertCasePassed('refuses-negative')
    })
  })

  describe('production epoch-1 PostgreSQL source manifest (hosted pre-seq) [postgresql]', () => {
    test('real hosted entry persists its reference catalogs across Job scratch loss, run and verify', async () => {
      await assertCasePassed('hosted-pre-seq')
    })
  })

  if (runCross) {
    describe('production SQLite-origin artifact with PostgreSQL scratch [sqlite -> postgresql]', () => {
      test('default restore composition identifies the upgraded scratch and reopens it at run', async () => {
        await assertCasePassed('cross-restore')
      })
    })
  }
}
