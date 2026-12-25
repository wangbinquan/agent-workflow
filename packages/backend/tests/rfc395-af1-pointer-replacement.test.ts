import { expect, test } from 'bun:test'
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
import { plannedFixture } from './helpers/rfc395V3SwitchFixture'
import { createSqliteBaseline } from './helpers/persistenceBaseline'
import { openDb } from './helpers/sqliteDatabase'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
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
import { readEpochBootFacts } from '@/modules/system-operations/infrastructure/epochSwitch/bootAdmission'

/** Runs the switch; the new database gets its first write when `write` is called. */
async function switched(f: Awaited<ReturnType<typeof plannedFixture>>) {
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

test('AF-D7 refuses an open rollback window, then completes and records a used switch before pointer replacement', async () => {
  const f = await plannedFixture()
  try {
    const { pointer, run, targetPath, write } = await switched(f)
    const before = readFileSync(f.pointerPath)
    await expect(
      settleEpochSwitchBeforePointerReplacement({
        schemaHistory: persistenceSchemaBinding.history,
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

// BF-D11: replacement must preserve the planner's actionable operation conflict.
test('BF-D11 a never-activated restore plan names its discard and continuation commands', async () => {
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
    const journal = await f.deps.journal.read(f.operationId)
    await expect(
      settleEpochSwitchBeforePointerReplacement({
        schemaHistory: persistenceSchemaBinding.history,
        appHome: f.root,
      }),
    ).rejects.toThrow(`discard with db migration discard ${f.operationId} --confirm`)
    await expect(
      settleEpochSwitchBeforePointerReplacement({
        schemaHistory: persistenceSchemaBinding.history,
        appHome: f.root,
      }),
    ).rejects.toThrow(`continue with db migration plan ${f.operationId}`)
    // RFC-739: the command settles the open operation before it looks at the backup, which need not even exist.
    await expect(
      composeEpochMigrationCommand(composeEpochSwitchMaterial(), {
        appHome: f.root,
        env: {},
      }).restoreBackup({ artifact: join(f.root, 'no-such-backup.tar.gz') }),
    ).rejects.toThrow(`continue with db migration plan ${f.operationId}`)
    expect(await f.deps.journal.read(f.operationId)).toEqual(journal)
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
      if (passed) await f.app.verify({ operationId: f.operationId })
      else
        await expect(f.app.verify({ operationId: f.operationId })).rejects.toThrow(
          'v3-acceptance-failed',
        )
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
