// RFC-739 §4.3: how a switch reaches the database it converts. Which structures the source is compared with depends on where
// it lives, on the scratch database, and on whether an operation exists yet; what one opening opened is let go with its
// handle, or at once when no handle came of it. The server here only counts and answers who it is
// (`helpers/switchDatabaseServer.ts`), the file is a real one of the last epoch-1 release. Whole conversions of both kinds of
// source are in the release upgrade tests; `rfc395-v3-source-access` is about reading the source itself.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG, PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import type { SessionLockPort } from '@/modules/system-operations/application/ports/epochSwitch'
import type { EpochSwitchDependencies } from '@/modules/system-operations/application/epochSwitch/session'
import {
  composeLocalEpochSwitchDependencies,
  type LocalEpochSwitchOptions,
} from '@/modules/system-operations/composition/localEpochSwitch'
import {
  EpochSwitchError,
  type EpochSwitchJournal,
} from '@/modules/system-operations/domain/epochSwitch/model'
import { createEpochSourceAccess } from '@/modules/system-operations/infrastructure/epochSwitch/sourceAccess'
import { createAutoUpgradeRecords } from '@/modules/system-operations/infrastructure/epochSwitch/autoUpgradeRecords'
import {
  createInstallationDatabases,
  type SwitchDatabases,
} from '@/modules/system-operations/infrastructure/epochSwitch/switchDatabases'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import {
  createSourceWatch,
  type SourceWatch,
} from '@/platform/persistence/migration/freeze/sourceWatch'
import type {
  EpochSourceLocation,
  FrozenSourceHandle,
  SwitchBackupReceipt,
} from '@/platform/persistence/migration/run/types'
import {
  loadSupportedSourceManifest,
  type SupportedSourceManifest,
} from '@/platform/persistence/migration/supportedSources'
import { databasesClosedBy } from './helpers/closedDatabases'
import { operatedSwitch } from './helpers/epochSwitchProgram'
import { movedToPostgresql } from './helpers/movedInstallation'
import { installFrozenSqlite } from './helpers/rfc395V1Harness'
import {
  switchDatabaseServer,
  type StubDatabase,
  type SwitchDatabaseServer,
} from './helpers/switchDatabaseServer'

const SOURCE: EpochSourceLocation = { kind: 'postgresql-database', profileRef: 'env:SOURCE_URL' }
let home: string
let released: SupportedSourceManifest
let file: EpochSourceLocation

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'aw-rfc739-source-'))
  const path = join(home, 'db.sqlite')
  const database = new Database(path)
  try {
    await installFrozenSqlite(database, (await loadFrozenEpoch1History()).sqlite.length)
  } finally {
    database.close()
  }
  file = { kind: 'sqlite-file', path, pointerPath: join(home, 'database-generation.json') }
  released = await loadSupportedSourceManifest()
}, 90_000)
afterAll(() => rmSync(home, { recursive: true, force: true }))

let roots = 0
const requestFor = (location: EpochSourceLocation) => ({
  location,
  emptyTables: [],
  operationRoot: join(home, `operation-${roots++}`),
})

const server = (databases: Readonly<Record<string, StubDatabase>> = {}) =>
  switchDatabaseServer({ source: {}, first: {}, second: {}, ...databases })
const installation = (on: SwitchDatabaseServer): SwitchDatabases =>
  createInstallationDatabases({
    config: PostgresqlDatabaseConfigSchema.parse({ provider: 'postgresql', urlEnv: 'SOURCE_URL' }),
    env: Object.fromEntries(
      ['source', 'first', 'second'].map((name) => [
        `${name.toUpperCase()}_URL`,
        `postgresql://server.invalid/${name}`,
      ]),
    ),
    testSeams: { poolFactory: on.poolFactory },
  })

type Access = Parameters<typeof createEpochSourceAccess>[0]
/** The access of a session, and which structures it asked for. */
function access(databases: SwitchDatabases, change: Partial<Access> = {}) {
  const asked: string[] = []
  const sourceFor = createEpochSourceAccess({
    databases,
    catalogs: { majors: () => [16] },
    packagedManifest: async () => {
      asked.push('packaged')
      return released
    },
    compiledStructures: (operationId) => ({
      read: async () => {
        asked.push(`compiled for ${operationId}`)
        throw new Error('this far and no further')
      },
      writeOnce: () => Promise.reject(new Error('nothing was compiled')),
    }),
    manifest: null,
    watch: null,
    ...change,
  })
  return { sourceFor, asked }
}

describe('RFC-739 — what one opening of the source opened', () => {
  /** A file needs no server; its database stands in for whatever is open besides the file. */
  const besides = (on: SwitchDatabaseServer): SwitchDatabases => {
    const databases = installation(on)
    return { ...databases, source: () => databases.open('env:SOURCE_URL') }
  }

  test('is let go with the handle, also when closing the handle fails', async () => {
    const on = server()
    const { sourceFor, asked } = access(besides(on))
    for (const take of ['discover', 'freeze'] as const) {
      const begun = on.log.length
      const handle = await sourceFor()[take](requestFor(file))
      expect(handle.preflight.kind).toBe('sqlite-file')
      expect(on.log.slice(begun)).toEqual(['opened source', 'asked source: identity'])
      await handle.close()
      expect(on.log.slice(begun).at(-1)).toBe('closed source')
    }
    expect(asked).toEqual(['packaged', 'packaged'])

    const handle = await sourceFor().discover(requestFor(file))
    expect(on.openPools()).not.toEqual([])
    const close = Database.prototype.close
    const failing = spyOn(Database.prototype, 'close').mockImplementationOnce(function (
      this: Database,
      ...args: Parameters<Database['close']>
    ) {
      close.apply(this, args)
      throw new Error('the copy cannot be closed')
    })
    try {
      await expect(handle.close()).rejects.toThrow('the copy cannot be closed')
    } finally {
      failing.mockRestore()
    }
    expect(on.openPools()).toEqual([])
  })

  test('is let go at once when no handle came of it, and after a look whatever the look said', async () => {
    const on = server()
    const refused = new EpochSwitchError('fixture-structures', { category: 'source-blocked' })
    const { sourceFor } = access(installation(on), { manifest: () => Promise.reject(refused) })
    for (const take of ['discover', 'freeze', 'precheck'] as const) {
      const begun = on.log.length
      await expect(sourceFor()[take](requestFor(SOURCE))).rejects.toBe(refused)
      expect(on.log.slice(begun).at(0)).toBe('opened source')
      expect(on.log.slice(begun).at(-1)).toBe('closed source')
    }
    expect(on.openPools()).toEqual([])
  })

  test('is not the watch over the old database: a session keeps that from one opening to the next', async () => {
    const own = createSourceWatch()
    const remembered: string[] = []
    const watch = {
      ...own,
      remember: (...args: Parameters<typeof own.remember>) => {
        remembered.push(args[0])
        own.remember(...args)
      },
      close: () => {
        throw new Error('only the session closes its watch')
      },
    }
    try {
      const { sourceFor } = access(installation(server()), { watch })
      const handle = await sourceFor().freeze({ ...requestFor(file), resolution: 'automatic' })
      await handle.close()
      expect(remembered).not.toEqual([])
    } finally {
      own.close()
    }
  })
})

describe('RFC-739 — the look before an operation exists', () => {
  test('creates nothing: a server says whether it can be read, its version and its size', async () => {
    const on = server({ source: { bytes: 7_340_032 } })
    const { sourceFor, asked } = access(installation(on))
    const request = { ...requestFor(SOURCE), scratchProfileRef: 'env:FIRST_URL' }
    expect(await sourceFor().precheck(request)).toEqual({ ok: true, liveBytes: 7_340_032 })
    expect(on.log).toEqual([
      'opened source',
      'asked source: version',
      'asked source: size',
      'closed source',
    ])
    expect(on.heldConnections()).toEqual([])
    expect(existsSync(request.operationRoot)).toBe(false)
    // Its structure is left to the freeze: neither set of released structures was read.
    expect(asked).toEqual([])
  })

  test('says which servers this release upgrades from, and that a server cannot be reached', async () => {
    const old = server({ source: { version: '150004' } })
    expect(await access(installation(old)).sourceFor().precheck(requestFor(SOURCE))).toMatchObject({
      ok: false,
      reason: 'unreadable',
      detail: { postgresqlMajor: 15, supported: [16] },
    })
    const gone = server({ source: { unreachable: true } })
    expect(await access(installation(gone)).sourceFor().precheck(requestFor(SOURCE))).toMatchObject(
      { ok: false, reason: 'unreadable' },
    )
    for (const on of [old, gone]) expect(on.openPools()).toEqual([])
  })

  test('compares a file with the released structures, or with those it is given', async () => {
    const on = server()
    const plain = access(installation(on))
    const request = requestFor(file)
    expect((await plain.sourceFor().precheck(request)).ok).toBe(true)
    expect(plain.asked).toEqual(['packaged'])
    expect(existsSync(request.operationRoot)).toBe(false)
    const given = access(installation(on), { manifest: async () => ({ ...released, sources: [] }) })
    expect((await given.sourceFor().precheck(requestFor(file))).ok).toBe(true)
    expect(given.asked).toEqual([])
    expect(on.log).toEqual([])
  })
})

describe('RFC-739 — the structures a PostgreSQL source is compared with', () => {
  const kept = {
    payload: { operationId: 'dbm_e2_kept', inputs: { scratchProfileRef: 'env:FIRST_URL' } },
  }
  const operation = kept as unknown as EpochSwitchJournal

  test('are compiled in the scratch database of the operation, else in the one that was asked for', async () => {
    const on = server()
    const { sourceFor, asked } = access(installation(on))
    const request = {
      ...requestFor(SOURCE),
      scratchProfileRef: 'env:SECOND_URL',
      scratchOwner: 'dbm_e2_new',
    }
    const opened = async (of?: EpochSwitchJournal, change: Partial<typeof request> = {}) => {
      const begun = on.log.length
      await expect(sourceFor(of).freeze({ ...request, ...change })).rejects.toThrow(
        'this far and no further',
      )
      expect(on.openPools()).toEqual([])
      return [on.log.slice(begun).filter((line) => line.startsWith('opened ')), asked.splice(0)]
    }
    // Before there is an operation, the caller names both.
    expect(await opened()).toEqual([
      ['opened source', 'opened second'],
      ['compiled for dbm_e2_new'],
    ])
    // An operation stays with what it began with, whatever is asked for later.
    const own = [['opened source', 'opened first'], ['compiled for dbm_e2_kept']]
    expect(await opened(operation)).toEqual(own)
    expect(await opened(operation, { scratchProfileRef: undefined })).toEqual(own)
  })

  test('are the given ones when a test brings its own, and then no scratch database is needed', async () => {
    const on = server()
    const { sourceFor, asked } = access(installation(on), {
      manifest: () => Promise.reject(new Error('the structures of this test')),
    })
    await expect(sourceFor().discover(requestFor(SOURCE))).rejects.toThrow(
      'the structures of this test',
    )
    expect(asked).toEqual([])
    expect(on.log.filter((line) => line.startsWith('opened '))).toEqual(['opened source'])
  })
})

/** The ports a switch can do without. Each one left out by mistake is a step that silently does less. */
type OptionalPort = {
  [K in keyof EpochSwitchDependencies]-?: undefined extends EpochSwitchDependencies[K] ? K : never
}[keyof EpochSwitchDependencies]
const GIVEN_TO: Readonly<Record<OptionalPort, 'both' | 'the upgrade' | 'nobody here'>> = {
  direct: 'the upgrade',
  reclaim: 'the upgrade',
  sessionLock: 'the upgrade',
  autoUpgradeCheckpoint: 'the upgrade',
  nextTargetLocation: 'the upgrade',
  autoUpgradeRecords: 'both',
  retainedDatabases: 'both',
  physicalOperations: 'both',
  progress: 'both',
  sourceFor: 'both',
  targetEvidence: 'both',
  postgresqlArchive: 'both',
  probes: 'both',
  resolveEmptyTables: 'both',
  measureCapacity: 'both',
  unpackBackup: 'both',
  materializeBackup: 'both',
  restoreFiles: 'both',
  trace: 'both',
  // The session of the upgrade puts it in while its loop runs.
  approveActualPlan: 'nobody here',
  // A hosted job's, or a test's.
  newOperationId: 'nobody here',
  faults: 'nobody here',
  acceptanceProbes: 'nobody here',
  now: 'nobody here',
  ownerId: 'nobody here',
}

describe('RFC-739 — a switch on this machine, run by an operator and by the automatic upgrade', () => {
  type Upgrade = NonNullable<LocalEpochSwitchOptions['automatic']>
  const automatic = (sourceWatch: SourceWatch): Upgrade => ({
    sessionLock: {} as SessionLockPort,
    sourceWatch,
    checkpoint: async () => undefined,
    nextTargetLocation: undefined,
  })
  const composed = (
    appHome: string,
    by: Upgrade | null = null,
    options: Partial<LocalEpochSwitchOptions> = {},
  ) =>
    composeLocalEpochSwitchDependencies(
      composeEpochSwitchMaterial(),
      operatedSwitch({
        appHome,
        config: DEFAULT_CONFIG,
        env: { AGENT_WORKFLOW_VERSION: '9.9.9' },
        testSeams: { sourceManifest: async () => released },
        automatic: by,
        ...options,
      }),
    )
  let watch: SourceWatch
  beforeEach(() => {
    watch = createSourceWatch()
  })
  afterEach(() => watch.close())

  test('the upgrade has every port a switch on this machine can have, an operator all but those of the one pass', () => {
    const givenTo = (by: Upgrade | null = null) => {
      const ports = composed(home, by, {
        autoUpgradeRecords: createAutoUpgradeRecords(home),
        retainedDatabases: async () => [],
        progress: () => undefined,
      })
      // `direct` is stated as a yes or no; everything else is given or not.
      return Object.keys(GIVEN_TO).filter((port) => Boolean(ports[port as OptionalPort]))
    }
    const named = (...who: string[]) =>
      Object.entries(GIVEN_TO).flatMap(([port, given]) => (who.includes(given) ? [port] : []))
    expect(givenTo()).toEqual(named('both'))
    expect(
      givenTo({
        ...automatic(watch),
        nextTargetLocation: () => Promise.reject(new Error('no further run is needed')),
      }),
    ).toEqual(named('both', 'the upgrade'))
  })

  test('only the upgrade goes in one pass: it names its release and keeps its listing for the next step', async () => {
    const operator = composed(home)
    const upgrade = composed(home, automatic(watch))
    expect([operator.direct, upgrade.direct]).toEqual([false, true])
    expect([operator.candidateBuild, upgrade.candidateBuild]).toEqual([
      'rfc395-epoch2-candidate',
      '9.9.9',
    ])
    const listed = async ({ source, content, defaultContentRoot: root }: typeof operator) => {
      const request = requestFor(file)
      const destination = join(request.operationRoot, 'plan-content', '1.json')
      const handle = await source.discover(request)
      try {
        const listing = await content.capture({ source: handle, root, destination })
        return [listing, content.takeCaptured!(destination)] as const
      } finally {
        await handle.close()
      }
    }
    expect((await listed(operator))[1]).toBeNull()
    const [listing, kept] = await listed(upgrade)
    expect(kept).toBe(listing)
    // What it freezes borrows the watch of the session, which goes on holding the old database when the handle is closed.
    await (await upgrade.source.freeze({ ...requestFor(file), resolution: 'automatic' })).close()
    expect(await databasesClosedBy(async () => watch.close())).toEqual([join(home, 'db.sqlite')])
  })

  test('the listings of plans nobody needs any more are removed, and a backup is looked for where it was made', async () => {
    const { journal, backup } = composed(home)
    const run = join('runs', 'emr_1', 'plan-content')
    const root = join(home, 'database-migrations', 'dbm_e2_planned_twice', run)
    mkdirSync(root, { recursive: true })
    for (const plan of ['1.json', '2.json']) writeFileSync(join(root, plan), '{}')
    await journal.prunePlanContent!('dbm_e2_planned_twice', [
      { path: `${run}/2.json`, digest: 'sha256:the plan that counts' },
    ])
    expect(readdirSync(root)).toEqual(['2.json'])
    const receipt: SwitchBackupReceipt = {
      version: 1,
      id: 'bkp_of_nobody',
      kind: 'sqlite-vacuum',
      path: null,
      digest: 'sha256:some',
      sourceWatermark: 'sha256:some',
      contentManifestDigest: null,
      createdAt: 1,
    }
    await expect(backup.matches(receipt, receipt.sourceWatermark)).rejects.toThrow(
      'v3-backup-operation-missing',
    )
  })

  test('a move to PostgreSQL that kept no archive stops the operator; the upgrade looks into the source itself', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc739-moved-'))
    try {
      const { pointer } = movedToPostgresql(appHome, null)
      const operation = { payload: { source: { pointer } } } as unknown as EpochSwitchJournal
      const archive = (by: Upgrade | null = null) =>
        composed(appHome, by).postgresqlArchive!({} as FrozenSourceHandle, operation)
      await expect(archive()).rejects.toThrow('v3-postgresql-archive-required')
      // The source of this test has no catalog to look into.
      await expect(archive(automatic(watch))).rejects.toThrow('frozen-source-handle-not-owned')
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })
})

test('RFC-739 — nothing of the openings above is left beside the file', () => {
  const others = ['operation-', 'database-migrations']
  expect(
    readdirSync(home).filter((name) => !others.some((other) => name.startsWith(other))),
  ).toEqual(['db.sqlite'])
})
