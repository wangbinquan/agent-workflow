// RFC-739 §4.3: what a switch learns about the installation it converts. The steps of a switch are the same on a machine of
// one's own and in the job CrewStation starts; what differs is a list of answers — under which name the program is recorded,
// where the files of a backup lie, which archive a PostgreSQL source is converted with, where a new run writes. Every answer
// is written once per deployment and looked at here. (Who opens and closes the databases: `rfc739-switch-databases`.)
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG, PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { settleBeforeRestore } from '@/modules/system-operations/application/epochSwitch/restore'
import type { EpochSwitchApplicationWithWithdrawal } from '@/modules/system-operations/application/epochSwitch/session'
import type { EpochSwitchJournalPort } from '@/modules/system-operations/application/ports/epochSwitch'
import { composeLocalEpochSwitchDependencies } from '@/modules/system-operations/composition/localEpochSwitch'
import {
  createEpochSwitchJournal,
  type EpochSwitchJournal,
  type EpochSwitchJournalPayload,
} from '@/modules/system-operations/domain/epochSwitch/model'
import {
  HOSTED_SWITCH_CANDIDATE,
  hostedContentRoot,
  hostedFreezeAcknowledgement,
  hostedInstallation,
  hostedSourceKey,
  hostedSourceRetention,
} from '@/modules/system-operations/infrastructure/crewstation/epochSwitchInstallation'
import {
  createNextHostedTarget,
  createOwnTargetJudge,
} from '@/modules/system-operations/infrastructure/crewstation/epochSwitchTargets'
import {
  createAutoUpgradeRecords,
  recordProvisionedOnce,
} from '@/modules/system-operations/infrastructure/epochSwitch/autoUpgradeRecords'
import { createSinglePassSteps } from '@/modules/system-operations/infrastructure/epochSwitch/conversionSteps'
import { createLocalEpochArtifacts } from '@/modules/system-operations/infrastructure/epochSwitch/fileJournal'
import { createOldBackups } from '@/modules/system-operations/infrastructure/epochSwitch/oldBackups'
import { installationSqliteTarget } from '@/modules/system-operations/infrastructure/epochSwitch/targetEvidence'
import {
  createBackupArtifactLookup,
  createGenerationState,
  createInstallationArchive,
  createUpgradeProvisioning,
  installationContentRoot,
  installationSource,
  switchCandidate,
} from '@/modules/system-operations/infrastructure/local/epochSwitchInstallation'
import { appVersion } from '@/platform/execution/version'
import type {
  ConversionContribution,
  ReferenceKeepPolicy,
} from '@/platform/persistence/migration/conversion/rule'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import {
  digestGenerationPayload,
  type DatabaseGenerationPayload,
} from '@/platform/persistence/generationValidation'
import type { DatabaseProvisioningReceipt } from '@/platform/persistence/migration/databaseProvisioning'
import { readSourceManifestOnce } from '@/platform/persistence/migration/freeze/sqliteSourceManifest'
import type {
  EpochSourceLocation,
  FrozenSourceHandle,
  TargetPreflight,
} from '@/platform/persistence/migration/run/types'
import type { SupportedSourceManifest } from '@/platform/persistence/migration/supportedSources'
import { databasesClosedBy } from './helpers/closedDatabases'
import { automaticUpgradeOf, operatedSwitch } from './helpers/epochSwitchProgram'
import { movedToPostgresql } from './helpers/movedInstallation'
import { createSqliteBaseline } from './helpers/persistenceBaseline'
import { fixtureDigest, plannedFixture } from './helpers/rfc395V3SwitchFixture'

let appHome = ''
beforeEach(() => {
  appHome = mkdtempSync(join(tmpdir(), 'aw-rfc739-switch-installation-'))
})
afterEach(() => rmSync(appHome, { recursive: true, force: true }))

let planned: Awaited<ReturnType<typeof plannedFixture>>
let plannedPayload: EpochSwitchJournalPayload
beforeAll(async () => {
  planned = await plannedFixture()
  plannedPayload = (await planned.deps.journal.read(planned.operationId))!.payload
})
afterAll(() => planned.close())

/** The journal of a planned operation, with what a case is about replaced. */
const operationWith = (replaced: Partial<EpochSwitchJournalPayload>): EpochSwitchJournal =>
  createEpochSwitchJournal({ ...plannedPayload, ...replaced })
/** The journals of an installation: their list, and where the files of each operation are. */
const journals = (...operations: readonly EpochSwitchJournal[]) => {
  const asked: string[] = []
  const port: EpochSwitchJournalPort = {
    ...planned.deps.journal,
    list: async () => operations,
    artifacts: (operationId) => {
      asked.push(operationId)
      return createLocalEpochArtifacts(join(appHome, operationId))
    },
  }
  return { port, asked }
}
const POSTGRESQL = PostgresqlDatabaseConfigSchema.parse({
  provider: 'postgresql',
  urlEnv: 'SOURCE_URL',
})

describe('RFC-739 — the released structures of SQLite databases', () => {
  test('are read once for everybody who asks; a reading that failed is tried again by the next question', async () => {
    const manifest = { sources: [] } as unknown as SupportedSourceManifest
    const readings: string[] = []
    const structures = readSourceManifestOnce(async () => {
      readings.push(`reading ${readings.length + 1}`)
      if (readings.length === 1) throw new Error('the packaged history cannot be read')
      return manifest
    })
    const asked = await Promise.allSettled([structures(), structures()])
    expect(asked.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    expect(readings).toHaveLength(1)
    expect(await Promise.all([structures(), structures()])).toEqual([manifest, manifest])
    expect(await structures()).toBe(manifest)
    expect(readings).toHaveLength(2)
  })
})

describe('RFC-739 — an installation on this machine', () => {
  test('its source is the database it is configured with', () => {
    expect(installationSource(appHome, { provider: 'sqlite' })).toEqual({
      kind: 'sqlite-file',
      path: join(appHome, 'db.sqlite'),
      pointerPath: join(appHome, 'database-generation.json'),
    })
    expect(installationSource(appHome, POSTGRESQL)).toEqual({
      kind: 'postgresql-database',
      profileRef: 'env:SOURCE_URL',
    })
  })

  test('databases are provisioned for an upgrade on a server, and for none in a file', () => {
    const env = { SOURCE_URL: 'postgresql://server.invalid/source' }
    expect(
      createUpgradeProvisioning({
        appHome,
        env,
        database: { provider: 'sqlite' },
        recordProvisioned: null,
      }),
    ).toBeUndefined()
    const provisioning = createUpgradeProvisioning({
      appHome,
      env,
      database: POSTGRESQL,
      recordProvisioned: null,
    })
    expect(Object.keys(provisioning!)).toEqual(
      expect.arrayContaining(['nextTargetLocation', 'retained']),
    )
  })

  test('the session of an upgrade keeps the databases allocated for a run once, however often they are allocated', async () => {
    const records = createAutoUpgradeRecords(appHome)
    const operationId = 'dbm_e2_provisioned_once'
    await records.append(operationId, 'intent', { sessionSequence: 1 })
    const allocated = (kind: 'target' | 'scratch', runId: string) => ({
      n: 1,
      kind,
      sessionOperationId: operationId,
      runId,
      database: `aw_${kind}`,
      profileRef: `provisioned:${kind}`,
      created: true,
    })
    const receipt = (runId: string): DatabaseProvisioningReceipt => ({
      sessionOperationId: operationId,
      runId,
      generationId: `dbg_of_${runId}`,
      target: allocated('target', runId),
      scratch: allocated('scratch', runId),
      retained: [],
    })
    const record = recordProvisionedOnce(records)
    for (const runId of ['emr_1', 'emr_1']) await record(receipt(runId))
    // Another record of the same run is no receipt.
    await records.append(operationId, 'approved', { runId: 'emr_2' })
    for (const runId of ['emr_2', 'emr_1']) await record(receipt(runId))
    const [session] = await records.list()
    expect(session!.records.slice(1)).toMatchObject([
      { kind: 'provisioned', data: receipt('emr_1') },
      { kind: 'approved' },
      { kind: 'provisioned', data: receipt('emr_2') },
    ])
    expect(session!.records).toHaveLength(4)
  })

  // RFC-626 §3.3: a row outlives these references. They are the rules' own and depend on no source.
  test('a switch in one pass lists the references a row survives without, also those a rule names only when asked', () => {
    const policy = (table: string): ReferenceKeepPolicy => ({
      table,
      foreignKey: `${table}_parent`,
      action: { kind: 'detach' },
    })
    const rules = (...references: readonly ReferenceKeepPolicy[]): ConversionContribution => ({
      rules: [],
      lookups: [],
      validators: [],
      references,
    })
    const { references } = createSinglePassSteps({
      conversionInput: () => {
        throw new Error('no source is asked')
      },
      contributions: [
        rules(policy('plain')),
        { rules: [], lookups: [], validators: [] },
        { ...rules(policy('before')), withBootUpgrade: () => rules(policy('bound')) },
      ],
    })
    expect(references.map(({ table }) => table)).toEqual(['plain', 'bound'])
  })

  test('its files lie in its home, none of them with a platform', () => {
    expect(installationContentRoot(appHome)).toEqual({
      kind: 'app-home',
      root: appHome,
      runsSupplied: true,
      objects: 'none',
    })
  })

  test('the names under which a run records its program stay as they are (D6)', () => {
    // A journal keeps the name; a run that is taken over by another program compares it.
    const build = { AGENT_WORKFLOW_BUILD: 'build-7', AGENT_WORKFLOW_VERSION: '9.9.9' }
    expect(switchCandidate(build, false)).toBe('build-7')
    expect(switchCandidate(build, true)).toBe('build-7')
    expect(switchCandidate({ AGENT_WORKFLOW_VERSION: '9.9.9' }, false)).toBe(
      'rfc395-epoch2-candidate',
    )
    expect(switchCandidate({ AGENT_WORKFLOW_VERSION: '9.9.9' }, true)).toBe('9.9.9')
    expect(switchCandidate({}, true)).toBe(appVersion())
    expect(HOSTED_SWITCH_CANDIDATE).toBe('rfc395-epoch2-hosted-candidate')
  })

  describe('the archive a PostgreSQL source is converted with', () => {
    /** Only the proof that nothing was ever archived asks the source itself (`rfc395-v3-source-access`). */
    const source = {} as FrozenSourceHandle
    const movedBefore = (archiveDigest: string | null) => {
      const { archiveRoot, pointer } = movedToPostgresql(appHome, archiveDigest)
      // The pointer becomes that of the new format at activation: what counts is the one the journal recorded.
      writeFileSync(join(appHome, 'database-generation.json'), 'replaced by the switch')
      const operation = operationWith({ source: { ...plannedPayload.source, pointer } })
      return { archiveRoot, operation }
    }

    test('the one an earlier move kept, whoever asks', async () => {
      const { archiveRoot, operation } = movedBefore(fixtureDigest)
      const kept = {
        kind: 'retained-epoch1-archive' as const,
        path: archiveRoot,
        digest: fixtureDigest,
      }
      for (const automatic of [false, true])
        expect(
          await createInstallationArchive({ appHome, automatic, env: {} })(source, operation),
        ).toEqual(kept)
    })

    test('without a pointer, or with one no move made, there is no earlier move: the source itself is asked', async () => {
      const installed: DatabaseGenerationPayload = {
        version: 1,
        generationId: 'dbg_installed_on_postgresql',
        provider: 'postgresql',
        operationId: null,
        schemaDigest: fixtureDigest,
        manifestDigest: null,
        activatedAt: 1,
      }
      const document = { payload: installed, digest: digestGenerationPayload(installed) }
      for (const text of [null, JSON.stringify(document)]) {
        const pointer = {
          bytesBase64: text && Buffer.from(text).toString('base64'),
          digest: text && fixtureDigest,
        }
        const operation = operationWith({ source: { ...plannedPayload.source, pointer } })
        await expect(
          createInstallationArchive({ appHome, automatic: false, env: {} })(source, operation),
          text ?? 'no pointer',
        ).rejects.toThrow('frozen-source-handle-not-owned')
      }
    })

    test('an operator is refused when the move kept none, even one who says there never was any', async () => {
      const { operation } = movedBefore(null)
      for (const env of [{}, { AGENT_WORKFLOW_SOURCE_BORN_ON_POSTGRESQL: '1' }])
        await expect(
          createInstallationArchive({ appHome, automatic: false, env })(source, operation),
        ).rejects.toMatchObject({ code: 'v3-postgresql-archive-required' })
    })
  })

  test('the files of a backup lie with the operation that made it, whichever asks for them', async () => {
    const byReceipt = operationWith({
      operationId: 'dbm_e2_made_the_backup',
      backup: { id: 'bkp_1', digest: fixtureDigest, sourceWatermark: 'w', path: null },
    })
    const byFiles = operationWith({
      operationId: 'dbm_e2_restored_backup',
      artifacts: [{ name: 'switch-backups/bkp_2/manifest.json', digest: fixtureDigest }],
    })
    const { port, asked } = journals(operationWith({}), byReceipt, byFiles)
    const find = createBackupArtifactLookup(port)
    await find({ id: 'bkp_1' })
    await find({ id: 'bkp_2' })
    expect(asked).toEqual(['dbm_e2_made_the_backup', 'dbm_e2_restored_backup'])
    await expect(find({ id: 'bkp_3' })).rejects.toMatchObject({
      code: 'v3-backup-operation-missing',
    })
    // The name of a backup is compared whole.
    await expect(find({ id: 'bkp' })).rejects.toMatchObject({ code: 'v3-backup-operation-missing' })
  })

  test('the state of a generation is asked of the target of the operation that made it', async () => {
    const location = { kind: 'sqlite-file', relativePath: 'generations/one/db.sqlite' } as const
    const { port } = journals(
      operationWith({
        operationId: 'dbm_e2_without_a_target',
        target: { provider: 'sqlite', epoch: 2, generationId: 'dbg_lies_nowhere', location: null },
      }),
      operationWith({
        operationId: 'dbm_e2_made_the_target',
        target: { provider: 'sqlite', epoch: 2, generationId: 'dbg_made_here', location },
      }),
    )
    const asked: unknown[] = []
    const stateOf = createGenerationState({
      journal: port,
      targetEvidence: async (generationId, from) => {
        asked.push([generationId, from])
        return asked.length === 1 ? { state: 'retired', activationReceiptDigest: null } : null
      },
    })
    expect(await stateOf('dbg_made_here')).toBe('retired')
    // The target no longer knows it.
    expect(await stateOf('dbg_made_here')).toBeNull()
    expect(asked).toEqual([
      ['dbg_made_here', location],
      ['dbg_made_here', location],
    ])
    expect(await stateOf('dbg_lies_nowhere')).toBeNull()
    expect(await stateOf('dbg_of_somebody_else')).toBeNull()
    expect(asked).toHaveLength(2)
  })

  test('a target in a file answers with the state and the receipt recorded in it', async () => {
    const database = createSqliteBaseline({ generationId: 'dbg_file_generation' })
    try {
      database
        .query('UPDATE aw_meta_generations SET activation_receipt_digest = ?')
        .run(fixtureDigest)
      writeFileSync(join(appHome, 'target.sqlite'), database.serialize())
    } finally {
      database.close()
    }
    const evidence = installationSqliteTarget(appHome)
    const closed = await databasesClosedBy(async () => {
      expect(await evidence('dbg_file_generation', 'target.sqlite')).toEqual({
        state: 'active',
        activationReceiptDigest: fixtureDigest,
      })
      expect(await evidence('dbg_another_generation', 'target.sqlite')).toBeNull()
    })
    expect(closed).toEqual([join(appHome, 'target.sqlite'), join(appHome, 'target.sqlite')])
    // Asking does not create the file.
    expect(await evidence('dbg_file_generation', 'missing.sqlite')).toBeNull()
    expect(existsSync(join(appHome, 'missing.sqlite'))).toBe(false)
  })

  test('a probe says when the generation in use was given up by the operation that made it', async () => {
    const [operationId, generationId] = ['dbm_e2_gave_it_up', 'dbg_given_up']
    const relativePath = 'databases/given-up/db.sqlite'
    const database = createSqliteBaseline({ generationId })
    try {
      database.query("UPDATE aw_meta_generations SET state = 'retired'").run()
      mkdirSync(join(appHome, relativePath, '..'), { recursive: true })
      writeFileSync(join(appHome, relativePath), database.serialize())
    } finally {
      database.close()
    }
    const head = persistenceHead()
    writeGenerationPointerV2({
      pointerPath: join(appHome, 'database-generation.json'),
      payload: {
        version: 2,
        schemaEpoch: 2,
        generationId,
        provider: 'sqlite',
        role: 'converted',
        database: { kind: 'sqlite-file', relativePath },
        contractDigest: head.contract.contract.digest,
        planDigest: head.sqlite.digest,
        operationId,
        manifestDigest: null,
        activatedAt: 1,
        previous: null,
      },
    })
    const { journal, installation } = composeLocalEpochSwitchDependencies(
      composeEpochSwitchMaterial(),
      operatedSwitch({ appHome, config: DEFAULT_CONFIG, env: {} }),
    )
    await journal.create(
      operationWith({
        revision: 0,
        previousDigest: null,
        operationId,
        target: {
          provider: 'sqlite',
          epoch: 2,
          generationId,
          location: { kind: 'sqlite-file', relativePath },
        },
      }),
    )
    expect((await installation!()).facts.targetState).toBe('retired')
  })
})

// RFC-398 D1: only an installation of its own is upgraded without being asked. A hosted one is switched by a job of its platform.
test('RFC-739 — `db migration auto` leaves a hosted deployment alone, and says that it is switched by hand', async () => {
  const conclusion = (env: Readonly<Record<string, string>>) => automaticUpgradeOf({ appHome, env })
  expect(await conclusion({ AW_DEPLOYMENT_MODE: 'crewstation' })).toMatchObject({
    outcome: 'noop',
    guidance: ['manual-mode'],
  })
  expect(await conclusion({})).toMatchObject({ outcome: 'noop', guidance: ['fresh'] })
})

describe('RFC-739 — an old backup on this machine', () => {
  test('is restored only once an interrupted switch has been settled; no other command waits for that', async () => {
    const order: string[] = []
    let refusal: Error | null = null
    const answering = (command: string) => async () => {
      order.push(command)
      return command
    }
    const application = settleBeforeRestore(
      {
        restoreBackup: answering('restore'),
        status: answering('status'),
      } as unknown as EpochSwitchApplicationWithWithdrawal,
      async () => {
        order.push('settle')
        if (refusal) throw refusal
      },
    )
    const input = { artifact: '/an/old/backup' }
    expect(await application.restoreBackup(input)).toBe('restore' as never)
    expect(order.splice(0)).toEqual(['settle', 'restore'])
    refusal = new Error('the switch is still under way')
    await expect(application.restoreBackup(input)).rejects.toThrow(refusal)
    expect(order.splice(0)).toEqual(['settle'])
    await application.status({})
    expect(order).toEqual(['status'])
  })
})

describe('RFC-739 — the files of an old backup', () => {
  /** A backup made before backups had a manifest: the database file, and what else lay in the home. */
  const oldBackup = (at: string, ...directories: readonly string[]) => {
    mkdirSync(at, { recursive: true })
    writeFileSync(join(at, 'db.sqlite'), 'an old database')
    for (const directory of directories) {
      mkdirSync(join(at, directory), { recursive: true })
      writeFileSync(join(at, directory, 'kept'), directory)
    }
    return at
  }

  test('on this machine they are unpacked where the operation asks; any folder of a run counts as brought along', async () => {
    for (const directory of ['runs', 'logs', 'evidence']) {
      const artifact = oldBackup(join(appHome, `backup-with-${directory}`), directory)
      const destination = join(appHome, `operation-with-${directory}`)
      const unpacked = await createOldBackups({ download: null }).unpackBackup(
        artifact,
        destination,
      )
      expect(unpacked).toMatchObject({ sourceKind: 'sqlite-backup', runsSupplied: true })
      expect(join(unpacked.root, '..')).toBe(destination)
      expect(readFileSync(join(unpacked.root, directory, 'kept'), 'utf8')).toBe(directory)
    }
  })

  test('those of a platform are fetched into the folder of the operation and unpacked beneath it', async () => {
    const destination = join(appHome, 'operation')
    const asked: string[][] = []
    const backups = createOldBackups({
      download: async (reference, into) => {
        asked.push([reference, into])
        return oldBackup(join(into, 'fetched'))
      },
    })
    const stored = createLocalEpochArtifacts(join(appHome, 'artifacts'))
    // What the journal of an operation keeps of its artifacts: every name, and the digest it was stored under.
    const references = new Map<string, string>()
    const unpacked = await backups.unpackBackup('backup://epoch-1', destination, {
      get: stored.get,
      async put(name, input) {
        const digest = await stored.put(name, input)
        references.set(name, digest)
        return digest
      },
    })
    expect(asked).toEqual([['backup://epoch-1', destination]])
    expect(join(unpacked.root, '..')).toBe(join(destination, 'unpacked'))
    // It brought no files of runs, of logs or of evidence.
    expect(unpacked.runsSupplied).toBe(false)
    // A later job has the operation's artifacts, which it fetches first, and none of the folders of this one.
    rmSync(destination, { recursive: true })
    for (const [name, digest] of references) await stored.get(name, digest)
    const again = await backups.materializeBackup(unpacked.digest, stored)
    expect(again).toMatchObject({ digest: unpacked.digest, sourceKind: 'sqlite-backup' })
    expect(readFileSync(join(again.root, 'db.sqlite'), 'utf8')).toBe('an old database')
  })
})

describe('RFC-739 — an installation on CrewStation', () => {
  const SOURCE: EpochSourceLocation = {
    kind: 'postgresql-database',
    profileRef: 'crewstation:source',
  }

  test('is a PostgreSQL database that is there, with no switch in progress but the job itself', async () => {
    expect(await hostedInstallation()).toEqual({
      source: SOURCE,
      pointerBytes: null,
      facts: {
        pointer: null,
        provider: 'postgresql',
        sourceExists: true,
        operation: null,
        rfc349Operation: null,
        activationReceiptDigest: null,
        targetState: null,
        rollbackIncomplete: false,
      },
    })
  })

  test('its source is kept by the platform: the receipt only names it', async () => {
    const operationId = 'dbm_e2_hosted_retention'
    expect(await hostedSourceRetention.retain({ operationId, source: SOURCE })).toEqual([
      'crewstation:source',
    ])
    const backup: EpochSourceLocation = {
      kind: 'backup',
      sourceKind: 'hosted-backup',
      artifact: 'backup://epoch-1',
      root: '/job/unpacked/backup',
    }
    expect(await hostedSourceRetention.retain({ operationId, source: backup })).toEqual([
      'backup://epoch-1',
    ])
  })

  test('its old files come with the objects of the platform, not with a home', () => {
    expect(hostedContentRoot('/job', 'dbm_e2_hosted_content')).toEqual({
      kind: 'app-home',
      root: join('/job', 'dbm_e2_hosted_content', 'content'),
      runsSupplied: false,
      objects: 'crewstation',
    })
  })

  test('its writers count as stopped when the platform gave a reference for it', () => {
    const job = { operationId: 'dbm_e2_hosted_freeze', sourceGenerationId: 'dbg_hosted_source' }
    expect(hostedFreezeAcknowledgement({ ...job, freezeReference: 'freeze-1' })).toEqual({
      ...job,
      reference: 'freeze-1',
      writersStopped: true,
    })
    expect(hostedFreezeAcknowledgement({ ...job, freezeReference: undefined })).toEqual({
      ...job,
      reference: '',
      writersStopped: false,
    })
  })

  test('its key comes with the job, and is asked for when it is needed', () => {
    const env: Record<string, string | undefined> = {}
    const key = hostedSourceKey(env)
    expect(key()).toBeNull()
    env.CS_DATABASE_MIGRATION_SOURCE_KEY = Buffer.from('thirty-two bytes of a source key').toString(
      'base64',
    )
    expect(Buffer.from(key()!).toString()).toBe('thirty-two bytes of a source key')
  })
})

describe('RFC-739 — the target of a hosted job', () => {
  const OPERATION = 'dbm_e2_hosted_target'
  const OWN = 'crewstation:target'
  const checked = (replaced: Partial<TargetPreflight> = {}): TargetPreflight => ({
    provider: 'postgresql',
    location: { kind: 'postgresql-target', profileRef: OWN },
    fingerprint: 'pg:target',
    empty: true,
    postgresqlMajor: 16,
    encoding: 'UTF8',
    collation: 'C',
    canCreate: true,
    availableBytes: null,
    blocks: [],
    ...replaced,
  })
  const block = (code: string): TargetPreflight['blocks'][number] => ({
    code,
    scope: 'global',
    sourceTable: null,
    sourceKey: null,
    sourcePhase: 'current',
    taskId: null,
    runId: null,
    missingFields: [],
    detail: {},
  })
  const occupied = checked({
    empty: false,
    blocks: [block('postgresql-target-not-empty'), block('postgresql-target-encoding')],
  })

  describe('counts as empty while it holds nothing but the journal of its own operation', () => {
    const JOURNAL = { schema: 'agent_workflow_meta', name: 'migration_operations' }
    const judge = (relations: readonly object[], operations: readonly string[] = [OPERATION]) => {
      const asked: string[] = []
      const own = createOwnTargetJudge({
        operationId: OPERATION,
        connection: {
          async execute(sql) {
            asked.push(sql)
            return asked.length === 1
              ? (relations as readonly Record<string, unknown>[])
              : operations.map((operation_id) => ({ operation_id }))
          },
        },
      })
      return { own, asked }
    }

    test('the journal alone: empty, and every other objection stays', async () => {
      for (const operations of [[OPERATION], []]) {
        expect(await judge([JOURNAL], operations).own(OWN, occupied)).toEqual({
          ...occupied,
          empty: true,
          blocks: [block('postgresql-target-encoding')],
        })
      }
    })

    test('anything beside the journal, or a journal of somebody else: what the check found stays', async () => {
      const cases: readonly [readonly object[], readonly string[]][] = [
        [[], []],
        [[JOURNAL, { schema: 'public', name: 'anything' }], [OPERATION]],
        [[{ schema: 'public', name: 'migration_operations' }], [OPERATION]],
        [[{ schema: 'agent_workflow_meta', name: 'generations' }], [OPERATION]],
        [[JOURNAL], [OPERATION, 'dbm_e2_of_somebody_else']],
      ]
      for (const [relations, operations] of cases)
        expect(await judge(relations, operations).own(OWN, occupied)).toBe(occupied)
    })

    test('no other target has such a journal, so nothing is asked about it', async () => {
      const { own, asked } = judge([JOURNAL])
      expect(await own('env:NEXT_URL', occupied)).toBe(occupied)
      expect(asked).toEqual([])
    })
  })

  describe('of a new run', () => {
    const at = (phase: EpochSwitchJournalPayload['phase']) =>
      operationWith({
        phase,
        target: {
          provider: 'postgresql',
          epoch: 2,
          generationId: 'dbg_hosted_target',
          location: { kind: 'postgresql-target', profileRef: OWN },
        },
      })
    const next = (env: Readonly<Record<string, string>>, found: TargetPreflight) => {
      const asked: unknown[] = []
      const choose = createNextHostedTarget({
        env,
        target: {
          async preflight(request) {
            asked.push(request)
            return found
          },
        },
      })
      // The next journal is not looked at: the platform names the database, not the plan.
      return { asked, choose: (current: EpochSwitchJournal) => choose(current, current) }
    }
    const request = (profileRef: string) => ({
      provider: 'postgresql',
      location: { kind: 'postgresql-target', profileRef },
      sourceFingerprint: null,
    })
    const NAMED = { CS_DATABASE_MIGRATION_NEXT_TARGET_URL_ENV: 'NEXT_URL' }

    test('is the database the platform names, whatever was written into the last one', async () => {
      for (const phase of ['frozen', 'converting'] as const) {
        const { asked, choose } = next(NAMED, checked())
        expect(await choose(at(phase))).toEqual({
          kind: 'postgresql-target',
          profileRef: 'env:NEXT_URL',
        })
        expect(asked).toEqual([request('env:NEXT_URL')])
      }
    })

    test('without a name it stays the same one, until a conversion wrote into it', async () => {
      const { asked, choose } = next({}, checked())
      expect(await choose(at('frozen'))).toEqual({ kind: 'postgresql-target', profileRef: OWN })
      expect(asked).toEqual([request(OWN)])
      for (const phase of ['converting', 'validated'] as const)
        await expect(choose(at(phase))).rejects.toMatchObject({
          code: 'v3-new-run-target-required',
          category: 'target-not-empty',
        })
      expect(asked).toHaveLength(1)
    })

    test('is refused unless a conversion can write into it', async () => {
      const found = [
        checked({ empty: false }),
        checked({ canCreate: false }),
        checked({ blocks: [block('postgresql-target-major-unsupported')] }),
      ]
      for (const target of found)
        await expect(next(NAMED, target).choose(at('converting'))).rejects.toMatchObject({
          code: 'v3-new-run-target-not-empty',
          category: 'target-not-empty',
        })
    })
  })
})
