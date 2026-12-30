import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
// Runtime completion of an already activated switch; no converter or source reader is loaded.
import { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { GenerationPointerV2 } from '@/platform/persistence/generationPointerDocument'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { pointerConfiguration } from '@/platform/persistence/databaseProviderRuntime'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import {
  admitHistory,
  admitSqliteHistorySync,
} from '@/platform/persistence/schema/history/admission'
import { installedSchemaVersion } from '@/platform/persistence/schema/history/apply'
import {
  runtimeHistoryAdmission,
  type SchemaHistoryRuntime,
} from '@/platform/persistence/schema/history/runtime'
import {
  postgresqlHistoryConnection,
  sqliteHistoryConnection,
  parameters,
  type HistoryConnection,
} from '@/platform/persistence/schema/history/connection'
import { metaTableName } from '@/platform/persistence/schema/history/meta'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import { recordedPathToday, sourceToday } from '../../domain/epochSwitch/recordedPlaces'
import {
  createSwitchReceipt,
  parseSwitchReceipt,
  HealthReportSchema,
  type SwitchReceipt,
} from '../../domain/epochSwitch/switchReceipt'
import { endsRollback, switchInTheWay } from '../../domain/epochSwitch/switchStanding'
import { phaseIndex, reviseEpochSwitch } from '../../domain/epochSwitch/transitions'
import {
  rollbackLeftUnfinished,
  sourceVersionUnsupported,
  upgradeFloorOf,
  upgradeLeftUnfinished,
} from '../../domain/epochSwitch/upgradeFloor'
import { createFileEpochSwitchJournal } from './fileJournal'
import { readSelectedPointer } from './selectedPointer'
import { createEpochSourceRetention } from './sourceRetention'

/** Written down where no check speaks for the database: the one thing that was seen of it here. */
function withoutAcceptance(seen: string, admitted: boolean): SwitchReceipt['payload']['health'] {
  const report = {
    version: 1 as const,
    checkedAt: Date.now(),
    catalogAdmitted: admitted,
    probes: [{ id: seen, passed: admitted, detail: { acceptance: 'not-run' } }],
    passed: false,
  }
  return { ...report, digest: digestSchemaContract(report) }
}

/** The database in use; its schema history is only admitted when somebody asks for it. */
function openSelectedDatabase(
  input: Parameters<typeof settleEpochSwitchBeforePointerReplacement>[0],
  pointer: GenerationPointerV2,
): {
  readonly connection: HistoryConnection
  admit(): Promise<void>
  close(): void | Promise<void>
} {
  const admission = runtimeHistoryAdmission(input.schemaHistory)
  if (pointer.payload.database.kind === 'sqlite-file') {
    const file = resolve(input.appHome, pointer.payload.database.relativePath)
    // One that is gone is an empty database, and looking for it must not put one there.
    const database = new Database(existsSync(file) ? file : ':memory:')
    return {
      connection: sqliteHistoryConnection(database),
      admit: async () => {
        admitSqliteHistorySync(database, admission)
      },
      close: () => database.close(),
    }
  }
  const runtime = createPostgresqlDatabaseRuntime({
    config: PostgresqlDatabaseConfigSchema.parse(
      pointerConfiguration({ provider: 'sqlite' }, pointer),
    ),
    generationId: pointer.payload.generationId,
    env: input.env,
  })
  return {
    connection: postgresqlHistoryConnection(runtime.providerPool()),
    admit: async () => {
      await admitHistory(postgresqlHistorySession(runtime.providerPool()), admission)
    },
    close: () => runtime.close(),
  }
}

export async function settleEpochSwitchBeforePointerReplacement(input: {
  appHome: string
  env?: Readonly<Record<string, string | undefined>>
  /** RFC-549: the binary's schema history (the pointer's database is admitted against it). */
  schemaHistory: SchemaHistoryRuntime
}): Promise<void> {
  const pointerPath = join(input.appHome, 'database-generation.json')
  const selected = readSelectedPointer(input.appHome)
  if (selected?.payload.version !== 2) return
  const pointer = selected as GenerationPointerV2
  const floor = upgradeFloorOf(input.schemaHistory)
  const store = createFileEpochSwitchJournal({ root: join(input.appHome, 'database-migrations') })
  const open = (await store.list()).filter((j) => switchInTheWay(j.payload, pointer))
  if (!open.length) return
  const pending = []
  for (const journal of open) {
    const p = journal.payload
    if (
      p.activation === null &&
      phaseIndex(p.phase) < phaseIndex('activated') &&
      !(await store.readArtifact(p.operationId, 'activation-receipt.json'))
    )
      pending.push(p)
  }
  if (pending.length) {
    // A release with a floor converts nothing: it cannot go on with any of them.
    const next = (operationId: string) =>
      floor === null ? `continue with db migration plan ${operationId} or discard` : 'discard'
    throw new Error(
      `v3-another-operation-active: ${pending
        .map(
          (p) =>
            `${p.operationId} (${p.status}, ${p.phase}); ${next(p.operationId)} with db migration discard ${p.operationId} --confirm`,
        )
        .join('; ')}`,
    )
  }
  if (
    open.length !== 1 ||
    open[0]!.payload.operationId !== pointer.payload.operationId ||
    open[0]!.payload.target.generationId !== pointer.payload.generationId
  )
    throw new Error('epoch-switch-pointer-unreconciled')
  const operationId = open[0]!.payload.operationId
  const lock = await store.lockOperation(operationId)
  let close: (() => void | Promise<void>) | undefined
  try {
    let journal = (await store.read(operationId))!
    if (journal.payload.status === 'completed') return
    const p = journal.payload
    if (
      !['activated', 'verified'].includes(p.phase) ||
      p.activation?.receiptDigest !== pointer.payload.manifestDigest
    )
      throw new Error('epoch-switch-pointer-unreconciled')
    if (readGenerationPointerV2(pointerPath).digest !== pointer.digest)
      throw new Error('epoch-switch-pointer-changed')
    const database = openSelectedDatabase(input, pointer)
    const { connection } = database
    close = database.close
    const verifiedBytes = await store.readArtifact(operationId, 'switch-receipt.json')
    const version = await installedSchemaVersion(connection)
    if (floor !== null && version !== null) {
      const undoing = (await store.readArtifact(operationId, 'rollback-retired.json')) !== null
      if (undoing && endsRollback(pointer, version, floor.schemaVersion))
        throw sourceVersionUnsupported(rollbackLeftUnfinished(operationId))
      // Another release made this switch, and never checked it or began to undo it. As long as it can open the database, that is
      // still its to end.
      if ((undoing || verifiedBytes === null) && version <= floor.schemaVersion)
        throw sourceVersionUnsupported(upgradeLeftUnfinished(floor, operationId))
    }
    // On a server a restore asks for an empty database under the name the pointer has. The one this switch made is gone by then,
    // so nobody can complete the switch or undo it any more, checked or not.
    const gone = version === null
    // Nor can anybody complete one whose check cannot pass any more (`switchStanding`). Replacing the database ends both.
    const unchecked = floor !== null && verifiedBytes === null
    const firstWrite = async (): Promise<number | null> => {
      await database.admit()
      const marker = await connection.execute(
        `SELECT w.first_live_write_at FROM ${metaTableName(connection.provider, 'generations')} g JOIN ${metaTableName(connection.provider, 'first_write')} w ON w.generation_id = g.generation_id WHERE g.generation_id = ${parameters(connection, 1)} AND g.state = 'active'`,
        [pointer.payload.generationId],
      )
      if (marker.length !== 1) throw new Error('epoch-switch-active-generation-missing')
      const written = marker[0]!.first_live_write_at
      return written === null ? null : Number(written)
    }
    const firstLiveWriteAt = gone ? p.firstLiveWriteAt : await firstWrite()
    if (firstLiveWriteAt === null && !gone && !unchecked)
      throw new Error(
        `epoch-switch-rollback-window-open: complete or roll back db migration ${operationId} before restore or provider move`,
      )
    const save = async (patch: Parameters<typeof reviseEpochSwitch>[1]) => {
      journal = await store.compareAndSwap(
        { operationId, revision: journal.payload.revision, digest: journal.digest },
        reviseEpochSwitch(journal, patch, Date.now()),
      )
    }
    const record = async (receipt: SwitchReceipt) => {
      if (gone) return
      const values = [
        receipt.payload.generationId,
        receipt.payload.kind,
        JSON.stringify(receipt),
        receipt.digest,
        receipt.payload.recordedAt,
      ]
      await connection.execute(
        `INSERT INTO ${metaTableName(connection.provider, 'switch_receipts')} (generation_id, kind, receipt_json, receipt_digest, recorded_at) VALUES (${parameters(connection, values.length)}) ON CONFLICT (generation_id, kind) DO NOTHING`,
        values,
      )
      const stored = await connection.execute(
        `SELECT receipt_digest FROM ${metaTableName(connection.provider, 'switch_receipts')} WHERE generation_id = ${parameters(connection, 2).split(', ')[0]} AND kind = ${parameters(connection, 2).split(', ')[1]}`,
        values.slice(0, 2),
      )
      if (stored.length !== 1 || stored[0]!.receipt_digest !== receipt.digest)
        throw new Error('epoch-switch-receipt-conflict')
      if (receipt.payload.kind === 'completed') {
        const [at, run] = parameters(connection, 2).split(', ')
        await connection.execute(
          `UPDATE ${metaTableName(connection.provider, 'migration_runs')} SET completed_at = ${at} WHERE run_id = ${run}`,
          [receipt.payload.recordedAt, receipt.payload.runId],
        )
      }
    }
    const write = (name: string, value: unknown) =>
      store.writeOnce(operationId, name, Buffer.from(JSON.stringify(value)))
    // Catalog admission closes no acceptance requirement. Preserve the last
    // actual probe report, including a failure, without inventing a verify pass.
    const acceptanceRef = [...(p.artifacts ?? [])]
      .reverse()
      .find((ref) => ref.name.startsWith('acceptance-health-'))
    let acceptanceBytes = acceptanceRef
      ? await store.readArtifact(operationId, acceptanceRef.name)
      : null
    if (acceptanceRef && !acceptanceBytes) {
      const path = await store
        .artifacts?.(operationId)
        .get(acceptanceRef.name, acceptanceRef.digest)
      if (!path) throw new Error('epoch-switch-acceptance-evidence-missing')
      acceptanceBytes = readFileSync(path)
    }
    const acceptance = acceptanceBytes
      ? HealthReportSchema.parse(JSON.parse(Buffer.from(acceptanceBytes).toString('utf8')))
      : null
    const verified = verifiedBytes
      ? parseSwitchReceipt(Buffer.from(verifiedBytes).toString('utf8'))
      : null
    // No report from before speaks for a database that is gone.
    const health = gone
      ? withoutAcceptance('database-present', false)
      : (verified?.payload.health ??
        acceptance ??
        withoutAcceptance('runtime-admission-only', true))
    if (verified) await record(verified)
    if (journal.payload.phase === 'activated')
      await save({ phase: 'verified', status: 'running', firstLiveWriteAt })
    if (!(await store.readArtifact(operationId, 'completion-started.json')))
      await write('completion-started.json', {
        operationId,
        runId: p.run!.runId,
        generationId: pointer.payload.generationId,
        startedAt: Date.now(),
      })
    const completedBytes = await store.readArtifact(operationId, 'completion-receipt.json')
    const completed = completedBytes
      ? parseSwitchReceipt(Buffer.from(completedBytes).toString('utf8'))
      : createSwitchReceipt({
          version: 1,
          kind: 'completed',
          operationId,
          runId: p.run!.runId,
          generationId: pointer.payload.generationId,
          activationReceiptDigest: p.activation!.receiptDigest,
          pointerDigest: pointer.digest,
          firstLiveWriteAt,
          health,
          retained: await createEpochSourceRetention({ journal: store }).retain({
            operationId,
            source: sourceToday(p.source.location, (path) =>
              recordedPathToday(p, path, input.appHome),
            ),
          }),
          recordedAt: Date.now(),
        })
    if (!completedBytes) await write('completion-receipt.json', completed)
    await record(completed)
    await write('pointer-replacement.json', {
      operationId,
      generationId: pointer.payload.generationId,
      completionReceiptDigest: completed.digest,
      ...(gone
        ? { reason: 'database-gone', verification: 'none' }
        : {
            reason:
              firstLiveWriteAt === null ? 'never-checked' : 'first-write-closed-rollback-window',
            verification:
              verified || acceptance?.passed
                ? 'acceptance-passed'
                : acceptance
                  ? 'acceptance-failed'
                  : 'admission-only',
          }),
    })
    await save({
      phase: 'completed',
      status: 'completed',
      firstLiveWriteAt,
      completion: { at: completed.payload.recordedAt, retained: completed.payload.retained },
      failure: null,
    })
  } finally {
    await close?.()
    await lock.release()
  }
}
