import { describe, expect, test } from 'bun:test'
import {
  cpSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { databaseFileAtVersion } from './helpers/earlierInstallations'
import { converterMaterial } from './helpers/epochSwitchProgram'
import { plannedFixture, plannedRestore } from './helpers/rfc395V3SwitchFixture'
import { createSqliteBaseline } from './helpers/persistenceBaseline'
import { openDb } from './helpers/sqliteDatabase'
import { withoutFloor } from './helpers/upgradeFloor'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { persistenceSchema, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeEpochMigrationCommand } from '@/modules/system-operations/composition/epochMigration'
import { createMigrationMetaStore } from '@/modules/system-operations/infrastructure/epochSwitch/metaStore'
import { sqliteHistoryConnection } from '@/platform/persistence/schema/history/connection'
import { parseSwitchReceipt } from '@/modules/system-operations/domain/epochSwitch/switchReceipt'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import {
  writeGenerationPointerV2,
  readGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import { settleEpochSwitchBeforePointerReplacement } from '@/modules/system-operations/infrastructure/epochSwitch/pointerReplacement'
import { classifyEpochInstallation } from '@/modules/system-operations/domain/epochSwitch/classification'
import {
  rollbackLeftUnfinished,
  UPGRADE_FLOOR,
  upgradeLeftUnfinished,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { readEpochBootFacts } from '@/modules/system-operations/infrastructure/epochSwitch/bootAdmission'

type Fixture = Awaited<ReturnType<typeof plannedFixture>>

/** The release that made the switch checks it, with this result. */
async function checked(f: Fixture, passed: boolean) {
  const payload = {
    version: 1 as const,
    checkedAt: 123,
    catalogAdmitted: true,
    probes: [{ id: 'acceptance-fixture', passed, detail: { rows: 7 } }],
    passed,
  }
  const health = { ...payload, digest: digestSchemaContract(payload) }
  const open = f.deps.target.open.bind(f.deps.target)
  f.deps.target.open = async (input) => ({
    ...(await open(input)),
    async healthCheck() {
      return health
    },
  })
  const { operationId } = f
  if (passed) await f.app.verify({ operationId })
  else await expect(f.app.verify({ operationId })).rejects.toThrow('v3-acceptance-failed')
  return health
}

/** Runs the switch; the new database gets its first write when `write` is called. */
async function switched(f: Fixture) {
  await f.app.run({ operationId: f.operationId, approve: f.plan.plan.approvalDigest })
  const pointer = readGenerationPointerV2(f.pointerPath)
  if (pointer.payload.database.kind !== 'sqlite-file') throw new Error('SQLite fixture required')
  const { generationId } = pointer.payload
  const targetPath = join(f.root, pointer.payload.database.relativePath)
  mkdirSync(dirname(targetPath), { recursive: true })
  // The application fixture supplies the durable switch journal; a real native
  // head supplies the runtime catalog and transactional first-write authority.
  const baseline = createSqliteBaseline({ generationId })
  const run = f.control.run!
  await createMigrationMetaStore({
    target: sqliteHistoryConnection(baseline),
    registry: persistenceSchema,
  }).openRun(run, run.binding)
  writeFileSync(targetPath, baseline.serialize())
  writeFileSync(f.sourcePath, baseline.serialize())
  baseline.close()
  const write = () => {
    const db = openDb({ path: targetPath, generationId })
    db.$client.exec('UPDATE auth_login_policy SET updated_at=updated_at+1')
    db.$client.close()
  }
  return { pointer, run, targetPath, write }
}

// RFC-749: nobody has checked this switch. That keeps its window open where a release converts; where one does not, nobody can
// close it, and the test below says what becomes of it.
test('AF-D7 refuses an open rollback window, then completes and records a used switch before pointer replacement', async () => {
  const f = await plannedFixture()
  try {
    const { pointer, run, targetPath, write } = await switched(f)
    const before = readFileSync(f.pointerPath)
    await expect(
      settleEpochSwitchBeforePointerReplacement({
        schemaHistory: withoutFloor(persistenceSchemaBinding.history),
        appHome: f.root,
      }),
    ).rejects.toThrow('complete or roll back')
    expect(readFileSync(f.pointerPath)).toEqual(before)
    expect((await f.deps.journal.read(f.operationId))!.payload.status).toBe('running')
    write()
    await settleEpochSwitchBeforePointerReplacement({
      schemaHistory: persistenceSchemaBinding.history,
      appHome: f.root,
    })
    const completed = (await f.deps.journal.read(f.operationId))!
    expect(completed.payload).toMatchObject({
      phase: 'completed',
      status: 'completed',
      firstLiveWriteAt: expect.any(Number),
    })
    expect(
      existsSync(join(f.root, 'database-migrations', f.operationId, 'pointer-replacement.json')),
    ).toBeTrue()
    expect(
      existsSync(join(f.root, 'database-migrations', f.operationId, 'source/db.sqlite')),
    ).toBeTrue()
    expect(
      classifyEpochInstallation(readEpochBootFacts({ appHome: f.root, provider: 'sqlite' })).kind,
    ).toBe('epoch2')
    const receipt = await f.deps.journal.readArtifact(f.operationId, 'completion-receipt.json')
    const completion = parseSwitchReceipt(Buffer.from(receipt!).toString('utf8'))
    expect(completion.payload.health).toMatchObject({
      passed: false,
      catalogAdmitted: true,
      probes: [{ id: 'runtime-admission-only', passed: true, detail: { acceptance: 'not-run' } }],
    })
    expect(await f.deps.journal.readArtifact(f.operationId, 'switch-receipt.json')).toBeNull()
    const native = openDb({ path: targetPath, generationId: pointer.payload.generationId })
    try {
      expect(
        native.$client
          .query('SELECT completed_at FROM aw_meta_migration_runs WHERE run_id=?')
          .get(run.runId),
      ).toEqual({ completed_at: completion.payload.recordedAt })
      expect(native.$client.query('SELECT kind FROM aw_meta_switch_receipts').all()).toEqual([
        { kind: 'completed' },
      ])
    } finally {
      native.$client.close()
    }
    await settleEpochSwitchBeforePointerReplacement({
      schemaHistory: persistenceSchemaBinding.history,
      appHome: f.root,
    })
    expect(await f.deps.journal.readArtifact(f.operationId, 'completion-receipt.json')).toEqual(
      receipt,
    )
  } finally {
    f.close()
  }
})

test('RFC-749: the window of a switch that was checked stays open until somebody closes it', async () => {
  const f = await plannedFixture()
  try {
    await switched(f)
    await f.app.verify({ operationId: f.operationId })
    const journal = await f.deps.journal.read(f.operationId)
    await expect(
      settleEpochSwitchBeforePointerReplacement({
        schemaHistory: persistenceSchemaBinding.history,
        appHome: f.root,
      }),
    ).rejects.toThrow(`complete or roll back db migration ${f.operationId}`)
    expect(await f.deps.journal.read(f.operationId)).toEqual(journal)
  } finally {
    f.close()
  }
})

// "Complete or roll back" was said to somebody whose switch can no longer be completed, and there was no way to restore a backup
// into such an installation.
describe('RFC-749: a switch that another release left open', () => {
  /** What is recorded of it once a restore or a move has asked. */
  type Made = Awaited<ReturnType<typeof switched>> & {
    readonly fixture: Fixture
    record(name: string): Promise<unknown>
  }
  async function settled(prepare: (at: Made) => unknown) {
    const f = await plannedFixture()
    try {
      const made = await switched(f)
      const read = async (name: string) => {
        const bytes = await f.deps.journal.readArtifact(f.operationId, name)
        return bytes === null ? null : (JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown)
      }
      const before = await f.deps.journal.read(f.operationId)
      const record = (name: string) =>
        f.deps.journal.writeOnce(f.operationId, name, Buffer.from('{}'))
      await prepare({ ...made, fixture: f, record })
      const refusal = await settleEpochSwitchBeforePointerReplacement({
        schemaHistory: persistenceSchemaBinding.history,
        appHome: f.root,
      }).then(
        () => null,
        (error: Error) => error.message,
      )
      const after = await f.deps.journal.read(f.operationId)
      return {
        ...made,
        fixture: f,
        operationId: f.operationId,
        refusal,
        untouched: digestSchemaContract(before) === digestSchemaContract(after),
        payload: after!.payload,
        fileThere: existsSync(made.targetPath),
        replacement: await read('pointer-replacement.json'),
        completion: await read('completion-receipt.json'),
      }
    } finally {
      f.close()
    }
  }
  /** The database as that release left it. */
  const asItWas = async ({ targetPath, pointer }: Made) => {
    rmSync(targetPath)
    await databaseFileAtVersion(
      targetPath,
      UPGRADE_FLOOR.schemaVersion,
      pointer.payload.generationId,
    )
  }

  test('never checked, it belongs to that release as long as it can open the database', async () => {
    const { refusal, untouched, operationId } = await settled(asItWas)
    expect(refusal).toBe(upgradeLeftUnfinished(UPGRADE_FLOOR, operationId))
    expect(untouched).toBe(true)
  })

  // Undoing it takes the database out of use first. A restore said "epoch-switch-active-generation-missing" from then on.
  for (const checked of [false, true])
    test(`is undone to the end first when somebody began that, ${checked ? 'also when it was checked' : 'by the release that can open the database'}`, async () => {
      const begun = async ({ record }: Made) => {
        if (checked) await record('switch-receipt.json')
        await record('rollback-retired.json')
      }
      const here = await settled(begun)
      expect(here.refusal).toBe(rollbackLeftUnfinished(here.operationId))
      expect(here.untouched).toBe(true)

      const there = await settled(async (made) => {
        await begun(made)
        await asItWas(made)
      })
      expect(there.refusal).toBe(upgradeLeftUnfinished(UPGRADE_FLOOR, there.operationId))
      expect(there.untouched).toBe(true)
    })

  test('never checked, it ends with the database it made, whether or not anything was written there', async () => {
    const { refusal, payload, replacement, completion } = await settled(() => {})
    expect(refusal).toBeNull()
    expect(payload).toMatchObject({ phase: 'completed', firstLiveWriteAt: null })
    expect(replacement).toMatchObject({ reason: 'never-checked', verification: 'admission-only' })
    expect(completion).toMatchObject({
      payload: { firstLiveWriteAt: null, health: { catalogAdmitted: true, passed: false } },
    })
  })

  // On a server the name in the pointer has to lead to an empty database before a restore, and the one it made is gone then. A
  // checked one ended with "schema-history metadata is absent", and v0.20.1 leaves every upgrade it makes checked and open. What
  // is recorded says that the database was gone: no report from before speaks for it.
  const known: Readonly<Record<string, (made: Made) => unknown>> = {
    'nobody had checked it': () => {},
    'its check had failed': ({ fixture }) => checked(fixture, false),
    'it was checked': ({ fixture }) => checked(fixture, true),
    'it was checked while it was in use': ({ fixture }) => {
      fixture.control.firstWrite = 123
      return checked(fixture, true)
    },
    'somebody had begun to undo it': ({ record }) => record('rollback-retired.json'),
  }
  for (const [before, prepare] of Object.entries(known))
    test(`ends when its database is gone: ${before}`, async () => {
      const { refusal, payload, replacement, completion, fixture } = await settled(async (made) => {
        await prepare(made)
        writeFileSync(made.targetPath, '')
      })
      const firstLiveWriteAt = fixture.control.firstWrite
      expect(refusal).toBeNull()
      expect(payload).toMatchObject({ phase: 'completed', status: 'completed', firstLiveWriteAt })
      expect(replacement).toMatchObject({ reason: 'database-gone', verification: 'none' })
      expect(completion).toMatchObject({
        payload: {
          firstLiveWriteAt,
          health: {
            catalogAdmitted: false,
            passed: false,
            probes: [{ id: 'database-present', passed: false, detail: { acceptance: 'not-run' } }],
          },
        },
      })
    })

  // An empty file made by looking for the lost one kept `restore --yes` from its copy of the database in use.
  test('ends when the file of its database is gone, and none is put there', async () => {
    const { refusal, replacement, fileThere } = await settled(async ({ fixture, targetPath }) => {
      await checked(fixture, true)
      rmSync(targetPath)
    })
    expect(refusal).toBeNull()
    expect(replacement).toMatchObject({ reason: 'database-gone' })
    expect(fileThere).toBe(false)
  })
})

// The operation recorded where the old file was. In a copy, that place is still there, and it is the original's: settling the
// copy took the old file away from the installation it was copied from. In one that was moved, nothing was found.
for (const stays of [true, false])
  test(`an installation that was ${stays ? 'copied' : 'moved'} puts its own old file away`, async () => {
    const f = await plannedFixture()
    const today = `${f.root}-today`
    try {
      const { write } = await switched(f)
      write()
      if (stays) cpSync(f.root, today, { recursive: true })
      else renameSync(f.root, today)
      await settleEpochSwitchBeforePointerReplacement({
        schemaHistory: persistenceSchemaBinding.history,
        appHome: today,
      })
      expect(existsSync(f.sourcePath)).toBe(stays)
      expect(existsSync(join(today, 'db.sqlite'))).toBeFalse()
      const operation = join(today, 'database-migrations', f.operationId)
      expect(existsSync(join(operation, 'source/db.sqlite'))).toBeTrue()
      const receipt = parseSwitchReceipt(
        readFileSync(join(operation, 'completion-receipt.json'), 'utf8'),
      )
      expect(receipt.payload.retained).toEqual([join(operation, 'source/db.sqlite')])
    } finally {
      rmSync(today, { recursive: true, force: true })
      f.close()
    }
  })

// BF-D11: replacement must preserve the planner's actionable operation conflict. RFC-749: a release goes on with no conversion,
// so discarding the operation is the only thing it names; the continuation is the converter's own answer. An operation that was
// planned for another database than the one in use is in nobody's way.
test('BF-D11 a never-activated restore plan names what can still be done with it, and `db migration plan` only where it converts', async () => {
  const f = await plannedFixture()
  try {
    const head = persistenceHead()
    writeGenerationPointerV2({
      pointerPath: f.pointerPath,
      payload: {
        version: 2,
        schemaEpoch: 2,
        generationId: 'dbg_existing',
        provider: 'sqlite',
        role: 'installed',
        database: { kind: 'sqlite-file', relativePath: 'databases/dbg_existing/db.sqlite' },
        contractDigest: head.contract.contract.digest,
        planDigest: head.sqlite.digest,
        operationId: null,
        manifestDigest: null,
        activatedAt: 1,
        previous: null,
      },
    })
    const before = readFileSync(f.pointerPath)
    const elsewhere = await f.deps.journal.read(f.operationId)
    await settleEpochSwitchBeforePointerReplacement({
      schemaHistory: persistenceSchemaBinding.history,
      appHome: f.root,
    })
    const journal = await f.deps.journal.create(plannedRestore(elsewhere!, before))
    const { operationId, status, phase } = journal.payload
    const discard = `discard with db migration discard ${operationId} --confirm`
    const refusal = (next: string) =>
      new Error(`v3-another-operation-active: ${operationId} (${status}, ${phase}); ${next}`)
    await expect(
      settleEpochSwitchBeforePointerReplacement({
        schemaHistory: persistenceSchemaBinding.history,
        appHome: f.root,
      }),
    ).rejects.toThrow(refusal(discard))
    await expect(
      settleEpochSwitchBeforePointerReplacement({
        schemaHistory: withoutFloor(persistenceSchemaBinding.history),
        appHome: f.root,
      }),
    ).rejects.toThrow(refusal(`continue with db migration plan ${operationId} or ${discard}`))
    // RFC-739: the converter settles the open operation before it looks at the backup, which need not even exist.
    await expect(
      composeEpochMigrationCommand(converterMaterial(), {
        appHome: f.root,
        env: {},
      }).restoreBackup({ artifact: join(f.root, 'no-such-backup.tar.gz') }),
    ).rejects.toThrow(`continue with db migration plan ${operationId}`)
    expect(await f.deps.journal.read(operationId)).toEqual(journal)
    expect(await f.deps.journal.read(f.operationId)).toEqual(elsewhere)
    expect(readFileSync(f.pointerPath)).toEqual(before)
  } finally {
    f.close()
  }
})

for (const passed of [false, true])
  test(`BF-D12 automatic completion preserves actual acceptance passed=${passed}`, async () => {
    const f = await plannedFixture()
    try {
      await f.app.run({ operationId: f.operationId, approve: f.plan.plan.approvalDigest })
      const health = await checked(f, passed)
      const pointer = readGenerationPointerV2(f.pointerPath)
      if (pointer.payload.database.kind !== 'sqlite-file')
        throw new Error('SQLite fixture required')
      const path = join(f.root, pointer.payload.database.relativePath)
      mkdirSync(dirname(path), { recursive: true })
      const baseline = createSqliteBaseline({ generationId: pointer.payload.generationId })
      baseline.query('UPDATE aw_meta_first_write SET first_live_write_at=123').run()
      writeFileSync(path, baseline.serialize())
      baseline.close()
      await settleEpochSwitchBeforePointerReplacement({
        schemaHistory: persistenceSchemaBinding.history,
        appHome: f.root,
      })
      const bytes = await f.deps.journal.readArtifact(f.operationId, 'completion-receipt.json')
      expect(parseSwitchReceipt(Buffer.from(bytes!).toString('utf8')).payload.health).toEqual(
        health,
      )
      expect((await f.deps.journal.read(f.operationId))!.payload.status).toBe('completed')
      if (!passed)
        expect(await f.deps.journal.readArtifact(f.operationId, 'switch-receipt.json')).toBeNull()
    } finally {
      f.close()
    }
  })
