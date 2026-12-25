// RFC-739 §4.3: who opens the PostgreSQL databases of a switch, and who closes them. On a machine of one's own every use has
// a pool of its own and closes it; a hosted job shares the pools of its source and its target for as long as it lives, so
// nothing on the way may close them. Both deployments run the same code over these openers. The server here only counts
// (`helpers/switchDatabaseServer.ts`); `rfc739-switch-postgresql` runs the hosted half on a real one.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import { createExternalTargets } from '@/modules/system-operations/infrastructure/epochSwitch/externalTargets'
import {
  createCapacityMeasurement,
  createEpochSourceAccess,
} from '@/modules/system-operations/infrastructure/epochSwitch/sourceAccess'
import {
  createInstallationDatabases,
  handedOver,
  openHostedJobDatabases,
  type SwitchDatabases,
} from '@/modules/system-operations/infrastructure/epochSwitch/switchDatabases'
import { createTargetCatalogs } from '@/modules/system-operations/infrastructure/epochSwitch/targetCatalogs'
import {
  createTargetEvidence,
  hostedSqliteTarget,
} from '@/modules/system-operations/infrastructure/epochSwitch/targetEvidence'
import { createEmptyTableProof } from '@/modules/system-operations/infrastructure/local/epochSwitchEmptyTables'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import type { EpochSourceLocation } from '@/platform/persistence/migration/run/types'
import type { PostgresqlPoolOptions } from '@/platform/persistence/postgresqlRuntime'
import {
  switchDatabaseServer,
  type StubDatabase,
  type SwitchDatabaseServer,
} from './helpers/switchDatabaseServer'

const SERVER = 'postgresql://server.invalid'
const SOURCE: EpochSourceLocation = {
  kind: 'postgresql-database',
  profileRef: 'env:SOURCE_URL',
}
const HOSTED_SOURCE: EpochSourceLocation = {
  kind: 'postgresql-database',
  profileRef: 'crewstation:source',
}
const FILE: EpochSourceLocation = {
  kind: 'sqlite-file',
  path: '/home/of/the/test/db.sqlite',
  pointerPath: '/home/of/the/test/database-generation.json',
}
const BACKUP: EpochSourceLocation = {
  kind: 'backup',
  sourceKind: 'sqlite-backup',
  artifact: '/backups/old.tar.gz',
  root: '/backups/old',
}
const OWN_TARGET = 'crewstation:target'

const operationRoot = mkdtempSync(join(tmpdir(), 'aw-rfc739-switch-databases-'))
afterAll(() => rmSync(operationRoot, { recursive: true, force: true }))

/** A server with a source, a target, a scratch database and the next target of a hosted job. */
const server = (databases: Readonly<Record<string, StubDatabase>> = {}) =>
  switchDatabaseServer({ source: {}, target: {}, scratch: {}, next: {}, ...databases })

/** An installation configured for the source of the server. */
const installation = (on: SwitchDatabaseServer): SwitchDatabases =>
  createInstallationDatabases({
    config: PostgresqlDatabaseConfigSchema.parse({
      provider: 'postgresql',
      urlEnv: 'SOURCE_URL',
      poolMax: 3,
      connectTimeoutMs: 7_000,
      statementTimeoutMs: 11_000,
      idleTimeoutMs: 9_000,
    }),
    env: { SOURCE_URL: `${SERVER}/source`, TARGET_URL: `${SERVER}/target` },
    testSeams: { poolFactory: on.poolFactory },
  })

const JOB = {
  CS_DATABASE_MIGRATION_SOURCE_URL: `${SERVER}/source`,
  CS_DATABASE_MIGRATION_TARGET_URL: `${SERVER}/target`,
  SCRATCH_URL: `${SERVER}/scratch`,
  NEXT_URL: `${SERVER}/next`,
}
const job = (on: SwitchDatabaseServer, env: Readonly<Record<string, string>> = JOB) =>
  openHostedJobDatabases({
    generationId: 'dbg_hosted_source',
    env,
    testSeams: { poolFactory: on.poolFactory },
  })

/** What the operation asks about a target. */
const target = (profileRef: string) => ({
  provider: 'postgresql' as const,
  location: { kind: 'postgresql-target' as const, profileRef },
  sourceFingerprint: null,
})

const settings = ({ url, max, connectionTimeout, idleTimeout }: PostgresqlPoolOptions) => ({
  statements: /statement_timeout=\d+/.exec(new URL(url).searchParams.get('options') ?? '')?.[0],
  max,
  connectionTimeout,
  idleTimeout,
})
const times = (on: SwitchDatabaseServer, line: string) =>
  on.log.filter((entry) => entry === line).length

describe('RFC-739 — the databases of an installation on this machine', () => {
  test('each use has a pool of its own, made of the configured settings, and closing the use closes it', async () => {
    const on = server()
    const databases = installation(on)
    const [first, second] = [databases.open('env:TARGET_URL'), databases.open('env:TARGET_URL')]
    expect(first.runtime.generationId).toBe('dbg_epoch2_offline')
    const configured = {
      statements: 'statement_timeout=11000',
      max: 3,
      connectionTimeout: 7,
      idleTimeout: 9,
    }
    expect(on.opened.map(settings)).toEqual([configured, configured])
    await first.close()
    // The other use goes on: it did not borrow the pool that is closed now.
    expect(await second.fingerprint()).toStartWith('pg:')
    await second.close()
    expect(on.openPools()).toEqual([])
    expect(on.heldConnections()).toEqual([])
  })

  test('a source has a database only when it lives in a server', async () => {
    const on = server()
    const databases = installation(on)
    expect(databases.source(FILE)).toBeNull()
    expect(databases.source(BACKUP)).toBeNull()
    expect(on.log).toEqual([])
    await databases.source(SOURCE)!.close()
    expect(on.log).toEqual(['opened source', 'closed source'])
  })

  test('a function that closes the runtime it is given ends the use and nothing more', async () => {
    const on = server()
    const own = installation(on).open('env:TARGET_URL')
    await handedOver(own).close()
    expect(on.log).toEqual(['opened target', 'closed target'])

    const shared = server()
    const databases = await job(shared)
    await handedOver(databases.open(OWN_TARGET)).close()
    expect(shared.log).not.toContain('closed target')
    await databases.close()
    expect(shared.openPools()).toEqual([])
  })
})

describe('RFC-739 — the databases of a hosted job', () => {
  test('have the default settings, the generation of the source, and the names the journal gives them', async () => {
    const on = server()
    const databases = await job(on)
    expect(on.log).toEqual(['opened target', 'opened source', 'asked source: identity'])
    const defaults = {
      statements: 'statement_timeout=60000',
      max: 4,
      connectionTimeout: 10,
      idleTimeout: 30,
    }
    expect(on.opened.map(settings)).toEqual([defaults, defaults])
    const target = databases.open(OWN_TARGET)
    expect(target.runtime.generationId).toBe('dbg_hosted_source')
    expect(await target.fingerprint()).not.toBe(
      await databases.source(HOSTED_SOURCE)!.fingerprint(),
    )
    await databases.close()
  })

  test('the source is asked once who it is, and neither database is closed before the job ends', async () => {
    const on = server()
    const databases = await job(on)
    const source = databases.source(HOSTED_SOURCE)!
    const identity = await source.fingerprint()
    await source.close()
    expect(await databases.source(HOSTED_SOURCE)!.fingerprint()).toBe(identity)
    expect(times(on, 'asked source: identity')).toBe(1)
    await databases.open(OWN_TARGET).close()
    // Both still answer after a use of them ended.
    expect(await databases.open(OWN_TARGET).fingerprint()).toStartWith('pg:')
    const rows = await source.runtime
      .providerPool('migration')
      .unsafe('SELECT pg_database_size(current_database()) AS bytes')
    expect(rows).toHaveLength(1)
    // Any other database is opened for the one use, as on a machine of one's own.
    await databases.open('env:SCRATCH_URL').close()
    expect(on.log.filter((line) => line.startsWith('closed'))).toEqual(['closed scratch'])
    await databases.close()
    expect(on.log.slice(-2)).toEqual(['closed target', 'closed source'])
    expect(on.openPools()).toEqual([])
    expect(on.heldConnections()).toEqual([])
  })

  test('without the address of a source the job has none', async () => {
    const on = server()
    const databases = await job(on, { CS_DATABASE_MIGRATION_TARGET_URL: `${SERVER}/target` })
    expect(databases.source(HOSTED_SOURCE)).toBeNull()
    expect(on.log).toEqual(['opened target'])
    await databases.close()
    expect(on.openPools()).toEqual([])
  })

  test('a job that cannot reach its source closes what it opened before', async () => {
    const on = server({ source: { unreachable: true } })
    await expect(job(on)).rejects.toMatchObject({ code: 'postgresql-readiness-failed' })
    expect(on.openPools()).toEqual([])
    expect(on.heldConnections()).toEqual([])
  })

  test('a connection that cannot be given back does not keep the databases open', async () => {
    const on = server({ target: { releaseFails: true } })
    const databases = await job(on)
    await expect(databases.close()).rejects.toThrow('the connection to target was ended')
    expect(on.openPools()).toEqual([])
  })

  test('the target decides which job may work on an operation', async () => {
    const free = server()
    const databases = await job(free)
    const lock = await databases.lockOperation('dbm_e2_hosted_lock')
    expect(lock?.operationId).toBe('dbm_e2_hosted_lock')
    expect(free.heldConnections()).toEqual(['target', 'target'])
    await lock!.release()
    expect(free.heldConnections()).toEqual(['target'])
    await databases.close()

    const taken = await job(server({ target: { locked: true } }))
    expect(await taken.lockOperation('dbm_e2_hosted_lock')).toBeNull()
    await taken.close()
  })
})

describe('RFC-739 — checking and opening a PostgreSQL target', () => {
  const catalogs = (databases: SwitchDatabases) =>
    createTargetCatalogs({
      artifacts: () => composeEpochSwitchMaterial().postgresqlCatalogs(),
      databases,
    })

  test('on this machine the source is asked again before every check, and nothing stays open', async () => {
    const on = server()
    const databases = installation(on)
    const targets = createExternalTargets({
      databases,
      catalogs: catalogs(databases),
      source: SOURCE,
      judge: null,
    })
    const check = [
      'opened source',
      'asked source: identity',
      'closed source',
      'opened target',
      'asked target: identity',
      'asked target: properties',
      'asked target: content',
      'closed target',
    ]
    expect(await targets.preflight(target('env:TARGET_URL'))).toMatchObject({
      empty: true,
      canCreate: true,
      postgresqlMajor: 16,
      blocks: [],
    })
    expect(on.log).toEqual(check)
    await targets.preflight(target('env:TARGET_URL'))
    expect(on.log).toEqual([...check, ...check])
    // The source itself is no target.
    const itself = await targets.preflight(target('env:SOURCE_URL'))
    expect(itself.blocks.map(({ code }) => code)).toEqual(['postgresql-target-is-source'])
    const opened = await targets.open(target('env:TARGET_URL').location)
    expect(on.openPools()).toEqual(['target', 'target'])
    await opened.close()
    expect(on.openPools()).toEqual([])
    expect(on.heldConnections()).toEqual([])
  })

  test('a source in a file has no identity to compare with: the one the operation recorded counts', async () => {
    const on = server()
    const databases = installation(on)
    const targets = createExternalTargets({
      databases,
      catalogs: catalogs(databases),
      source: FILE,
      judge: null,
    })
    const checked = await targets.preflight(target('env:TARGET_URL'))
    const recorded = { ...target('env:TARGET_URL'), sourceFingerprint: checked.fingerprint }
    expect(checked.blocks).toEqual([])
    expect((await targets.preflight(recorded)).blocks.map(({ code }) => code)).toEqual([
      'postgresql-target-is-source',
    ])
    expect(on.log).not.toContain('opened source')
  })

  test('a hosted job checks and opens its own target over the pool it keeps, and any other over a pool of its own', async () => {
    const on = server({ next: { content: ['public.somebody_elses'] } })
    const databases = await job(on)
    const targets = createExternalTargets({
      databases,
      catalogs: catalogs(databases),
      source: HOSTED_SOURCE,
      judge: null,
    })
    const begun = on.log.length
    const check = ['asked target: identity', 'asked target: properties', 'asked target: content']
    expect((await targets.preflight(target(OWN_TARGET))).blocks).toEqual([])
    const opened = await targets.open(target(OWN_TARGET).location)
    await opened.execute('SELECT pg_database_size(current_database()) AS bytes')
    // Each opening takes a connection of its own out of the shared pool, and gives it back.
    expect(on.heldConnections()).toEqual(['target', 'target'])
    await opened.close()
    expect(on.heldConnections()).toEqual(['target'])
    expect((await targets.preflight(target(OWN_TARGET))).blocks).toEqual([])
    expect(on.log.slice(begun)).toEqual([...check, 'asked target: size', ...check])

    const other = await targets.preflight(target('env:NEXT_URL'))
    expect(other).toMatchObject({ empty: false })
    expect(on.log.at(-1)).toBe('closed next')
    await databases.close()
    expect(on.openPools()).toEqual([])
  })

  test('what a deployment knows about a target is asked last, with the name of the target', async () => {
    const on = server()
    const databases = installation(on)
    const asked: unknown[] = []
    const targets = createExternalTargets({
      databases,
      catalogs: catalogs(databases),
      source: FILE,
      judge: async (profileRef, checked) => {
        asked.push(profileRef, checked.empty)
        return { ...checked, empty: false }
      },
    })
    expect((await targets.preflight(target('env:TARGET_URL'))).empty).toBe(false)
    expect(asked).toEqual(['env:TARGET_URL', true])
  })
})

describe('RFC-739 — the catalog a target must match', () => {
  const material = composeEpochSwitchMaterial()
  const plan = material.schemaHistory.head().postgresql
  const released = material.postgresqlCatalogs()
  const catalogOf = (major: number) =>
    released.find((one) => one.planDigest === plan.digest && one.postgresqlMajor === major)!.catalog
  const onServers = () =>
    server({ target: { version: '160004' }, next: { version: '170002' }, scratch: {} })
  const lookup = (databases: SwitchDatabases) => {
    let readings = 0
    const catalogs = createTargetCatalogs({
      artifacts: () => {
        readings++
        return released
      },
      databases,
    })
    return { catalogs, readings: () => readings }
  }
  const twoTargets = (on: SwitchDatabaseServer) =>
    createInstallationDatabases({
      config: { provider: 'sqlite' },
      env: { TARGET_URL: `${SERVER}/target`, NEXT_URL: `${SERVER}/next` },
      testSeams: { poolFactory: on.poolFactory },
    })

  test('no target was opened or checked yet: there is nothing to match', async () => {
    const on = onServers()
    const { catalogs, readings } = lookup(twoTargets(on))
    await expect(catalogs.cache.expected(plan, EPOCH2_META_TABLES)).rejects.toMatchObject({
      code: 'v3-target-profile-missing',
    })
    expect(on.log).toEqual([])
    expect(readings()).toBe(0)
  })

  test('the server of the target opened or checked last decides, once', async () => {
    const on = onServers()
    const { catalogs, readings } = lookup(twoTargets(on))
    catalogs.follow('env:TARGET_URL')
    catalogs.follow('env:NEXT_URL')
    const found = await catalogs.cache.expected(plan, EPOCH2_META_TABLES)
    expect(found).toBe(catalogOf(17))
    expect(on.log).toEqual(['opened next', 'asked next: version', 'closed next'])
    catalogs.follow('env:TARGET_URL')
    expect(await catalogs.cache.expected(plan, EPOCH2_META_TABLES)).toBe(found)
    expect(on.log).toHaveLength(3)
    // What the release carries is read at the first question and kept.
    expect(catalogs.majors()).toContain(16)
    expect(catalogs.released()).toBe(released)
    expect(readings()).toBe(1)
  })

  test('opening a target tells which one it is, and so does checking one', async () => {
    const on = onServers()
    const databases = twoTargets(on)
    for (const use of [
      async (targets: ReturnType<typeof createExternalTargets>) =>
        void (await targets.preflight(target('env:NEXT_URL'))),
      async (targets: ReturnType<typeof createExternalTargets>) =>
        (await targets.open(target('env:NEXT_URL').location)).close(),
    ]) {
      const { catalogs } = lookup(databases)
      await use(createExternalTargets({ databases, catalogs, source: FILE, judge: null }))
      expect(await catalogs.cache.expected(plan, EPOCH2_META_TABLES)).toBe(catalogOf(17))
    }
    expect(on.openPools()).toEqual([])
  })

  test('a server this release has no catalog for is refused, and the next question asks again', async () => {
    const on = server({ target: { version: '140012' } })
    const { catalogs } = lookup(twoTargets(on))
    catalogs.follow('env:TARGET_URL')
    for (const _attempt of [1, 2])
      await expect(catalogs.cache.expected(plan, EPOCH2_META_TABLES)).rejects.toMatchObject({
        code: 'v3-catalog-unavailable',
        category: 'catalog-unavailable',
      })
    expect(times(on, 'asked target: version')).toBe(2)
    expect(on.openPools()).toEqual([])
  })
})

describe('RFC-739 — the source of a switch', () => {
  const request = { location: SOURCE, emptyTables: [], operationRoot }
  const access = (databases: SwitchDatabases) => {
    let manifests = 0
    const sourceFor = createEpochSourceAccess({
      databases,
      catalogs: { majors: () => [16] },
      packagedManifest: async () => {
        manifests++
        throw new Error('the structures of SQLite databases say nothing about this source')
      },
      compiledStructures: () => {
        throw new Error('nothing is compiled without a scratch database')
      },
      manifest: null,
      watch: null,
    })
    return { sourceFor, manifests: () => manifests }
  }

  test('a PostgreSQL source without a scratch database is refused as soon as it is identified', async () => {
    const on = server()
    const { sourceFor, manifests } = access(installation(on))
    for (const take of ['discover', 'freeze'] as const)
      await expect(sourceFor()[take](request)).rejects.toMatchObject({
        code: 'v3-scratch-required',
        category: 'scratch-required',
      })
    const once = ['opened source', 'asked source: identity', 'closed source']
    // Every reading asks the source who it is; what a failed one opened is closed at once.
    expect(on.log).toEqual([...once, ...once])
    expect(manifests()).toBe(0)
  })

  test('the same in a hosted job, which knows its source already and keeps it open', async () => {
    const on = server()
    const databases = await job(on)
    const begun = on.log.length
    const { sourceFor, manifests } = access(databases)
    await expect(
      sourceFor().discover({ ...request, location: HOSTED_SOURCE }),
    ).rejects.toMatchObject({ code: 'v3-scratch-required' })
    expect(on.log.slice(begun)).toEqual([])
    expect(on.openPools()).toEqual(['target', 'target', 'source', 'source'])
    expect(manifests()).toBe(0)
    await databases.close()
  })

  test('its size is asked of its server', async () => {
    const on = server({ source: { bytes: 7_340_032 } })
    const measured = await createCapacityMeasurement(installation(on))(SOURCE, operationRoot)
    expect(measured.sourceBytes).toBe(7_340_032)
    expect(measured.availableBytes).toBeGreaterThan(0)
    expect(on.log).toEqual(['opened source', 'asked source: size', 'closed source'])
  })

  test('a job without the address of a source cannot say how large it is', async () => {
    const on = server()
    const databases = await job(on, { CS_DATABASE_MIGRATION_TARGET_URL: `${SERVER}/target` })
    await expect(
      createCapacityMeasurement(databases)(HOSTED_SOURCE, operationRoot),
    ).rejects.toThrow('postgresql-source-required')
    await databases.close()
  })

  test('nobody can prove a table empty in a backup, and no decision needs no proof', async () => {
    const on = server()
    const proof = createEmptyTableProof(installation(on))
    const decisions = [{ table: 'old_table', reason: 'never used' }]
    expect(await proof({ source: BACKUP, decisions: [], operationRoot })).toEqual([])
    await expect(proof({ source: BACKUP, decisions, operationRoot })).rejects.toMatchObject({
      code: 'v3-backup-empty-table-decisions-require-source-catalog',
      category: 'source-blocked',
    })
    expect(on.log).toEqual([])
  })
})

test('RFC-739 — a hosted job converts into PostgreSQL alone: it knows no target in a file', async () => {
  const on = server()
  const databases = await job(on)
  const evidence = createTargetEvidence({ databases, sqliteTarget: hostedSqliteTarget })
  await expect(
    evidence('dbg_target', { kind: 'sqlite-file', relativePath: 'db.sqlite' }),
  ).rejects.toMatchObject({ code: 'v3-hosted-target-provider' })
  await databases.close()
})
