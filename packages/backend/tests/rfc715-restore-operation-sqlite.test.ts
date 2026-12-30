// RFC-715 (RFC-294 W9-E, first batch) — the SQLite restore operation, in process: a restore installs a NEW
// generation directory and switches the pointer once (role `installed`, operation id, `previous`), config and skills
// are swapped step by step, verification runs the owners' normalization and records the restore; duplicates return
// their result, deliberate re-restores rotate retention, rollback puts the previous state back, staged restores are
// applied by the boot step (bound to their generation), and one physical recovery operation is open at a time.
// Locks design §0 2–5, §0 7 and proposal AC-1, AC-2, AC-5, AC-6, AC-7, AC-8 (legacy adoption).
// RFC-749: a marker on an installation of the previous format is no longer set aside: this release refuses to upgrade that
// installation, and the release that staged the restore still has to find it.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { ulid } from 'ulid'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { prepareEpoch2DatabaseProviderRuntime } from '@/platform/persistence/databaseProviderRuntime'
import {
  readGenerationPointerV2,
  writeGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import { createBackup } from './helpers/backups'
import { failedPostgresqlQuery } from './helpers/failedQuery'
import { assertNoConflictingPhysicalOperation } from '@/modules/system-operations/application/physicalOperations'
import { composeLocalRestoreOperationCommands } from '@/modules/system-operations/composition/restoreOperations'
import { acquireLock } from '@/platform/execution/local/daemonLock'
import { createFilePhysicalOperationsView } from '@/modules/system-operations/infrastructure/local/filePhysicalOperationsView'
import { RESTORE_INTERRUPTION_MESSAGE } from '@/modules/task-execution/infrastructure/restoreNormalization'
import { changedFiles, homeState } from '../../../scripts/release-upgrade/lib/home-state'
import { taskFixture, workflowFixture } from './helpers/model'
import {
  applyDueRestoreForTest,
  coldRestoreForTest,
  failAt,
  restoreOperationsForTest,
  stageRestoreForTest,
} from './helpers/restoreOperations'

setDefaultTimeout(60_000)

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

let template: string
let templateBackup: string
let templateTask: string

function sqliteOf(db: DbClient): Database {
  return (db as unknown as { $client: Database }).$client
}

async function prepare(appHome: string) {
  return await prepareEpoch2DatabaseProviderRuntime({
    liveSchema: persistenceSchemaBinding,
    config: { provider: 'sqlite' },
    sqlitePath: join(appHome, 'db.sqlite'),
    generationPointerPath: join(appHome, 'database-generation.json'),
    operationsRoot: join(appHome, 'database-migrations'),
    contract: getLogicalSchemaContract(),
    sqliteOptions: {},
  })
}

const writeConfig = (appHome: string, retention: number) =>
  writeFileSync(join(appHome, 'config.json'), JSON.stringify({ backupRetentionCount: retention }))
const config = (appHome: string) =>
  (
    JSON.parse(readFileSync(join(appHome, 'config.json'), 'utf8')) as {
      backupRetentionCount: number
    }
  ).backupRetentionCount
const skills = (appHome: string) => readdirSync(join(appHome, 'skills')).sort()
const pointer = (appHome: string) =>
  readGenerationPointerV2(join(appHome, 'database-generation.json'))
const livePath = (appHome: string) =>
  join(appHome, (pointer(appHome).payload.database as { relativePath: string }).relativePath)

function query<T>(path: string, sql: string, ...values: string[]): T[] {
  const db = new Database(path, { readonly: true })
  try {
    return db.query(sql).all(...values) as T[]
  } finally {
    db.close()
  }
}
const workflows = (appHome: string) =>
  query<{ name: string }>(livePath(appHome), 'SELECT name FROM workflows ORDER BY name').map(
    (r) => r.name,
  )

beforeAll(async () => {
  // One installed home: workflow `wf-backup`, a running task, config 7, skill A — then backup A — then it diverges
  // (workflow `wf-after`, config 9, skill B).
  template = mkdtempSync(join(tmpdir(), 'rfc715-template-'))
  const prepared = await prepare(template)
  const db = prepared.openBootstrapClient() as DbClient
  try {
    const workflowId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: 'wf-backup',
      definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
    })
    templateTask = ulid()
    await taskFixture(db, {
      id: templateTask,
      name: 't',
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/r',
      worktreePath: '/w',
      baseBranch: 'main',
      branch: `agent-workflow/${templateTask}`,
      status: 'running' as never,
      inputs: '{}',
      startedAt: 0,
    })
    writeConfig(template, 7)
    mkdirSync(join(template, 'skills', 'skillA'), { recursive: true })
    writeFileSync(join(template, 'skills', 'skillA', 'SKILL.md'), 'a')
    const backup = await createBackup({
      contract: getLogicalSchemaContract(),
      db,
      appHome: template,
      now: 1,
    })
    templateBackup = join(tmpdir(), `rfc715-A-${ulid()}.tar.gz`)
    cpSync(backup.path, templateBackup)
    rmSync(backup.path)
    await workflowFixture(db, {
      id: ulid(),
      name: 'wf-after',
      definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
    })
    writeConfig(template, 9)
    rmSync(join(template, 'skills', 'skillA'), { recursive: true })
    mkdirSync(join(template, 'skills', 'skillB'), { recursive: true })
  } finally {
    sqliteOf(db).exec('PRAGMA wal_checkpoint(TRUNCATE);')
    sqliteOf(db).close()
  }
})

afterAll(() => {
  rmSync(template, { recursive: true, force: true })
  rmSync(templateBackup, { force: true })
})

function home(): string {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc715-home-'))
  homes.push(appHome)
  cpSync(template, appHome, { recursive: true })
  return appHome
}

/** A live business write on the served generation (what the daemon's first write does to the marker). */
function liveWrite(appHome: string): void {
  const db = new Database(livePath(appHome))
  try {
    db.query('UPDATE aw_meta_first_write SET first_live_write_at = ? WHERE generation_id = ?').run(
      Date.now(),
      pointer(appHome).payload.generationId,
    )
  } finally {
    db.close()
  }
}

describe('RFC-715 SQLite cold restore', () => {
  test('a new generation directory, one pointer switch, swapped config and skills, normalised tasks, a recovery event', async () => {
    const appHome = home()
    const before = pointer(appHome)
    const previousPath = livePath(appHome)
    const result = await coldRestoreForTest(templateBackup, { appHome })
    const after = pointer(appHome)
    const operation = result.operation.payload
    expect(result.outcome).toBe('completed')
    expect(operation.status).toBe('verified')
    expect(after.payload).toMatchObject({
      generationId: operation.generationId,
      role: 'installed',
      operationId: operation.operationId,
      manifestDigest: operation.artifactDigest,
      previous: { generationId: before.payload.generationId, pointerDigest: before.digest },
      database: {
        kind: 'sqlite-file',
        relativePath: `databases/${operation.generationId}/db.sqlite`,
      },
    })
    // The previous generation is untouched (still holds the post-backup workflow) and its bytes stay retained.
    expect(
      query<{ name: string }>(previousPath, 'SELECT name FROM workflows ORDER BY name').map(
        (r) => r.name,
      ),
    ).toEqual(['wf-after', 'wf-backup'])
    expect(
      readFileSync(join(appHome, `.${operation.operationId}-previous-pointer.json`), 'utf8'),
    ).toBe(readFileSync(join(template, 'database-generation.json'), 'utf8'))
    expect(workflows(appHome)).toEqual(['wf-backup'])
    expect(config(appHome)).toBe(7)
    expect(skills(appHome)).toEqual(['skillA'])
    // The owners' normalisation: the running task is interrupted and suspended (no platform UPDATE any more).
    const [task] = query<{ status: string; suspended: number; error: string | null }>(
      livePath(appHome),
      'SELECT status, auto_recovery_suspended AS suspended, error_message AS error FROM tasks WHERE id = ?',
      templateTask,
    )
    expect(task).toEqual({
      status: 'interrupted',
      suspended: 1,
      error: RESTORE_INTERRUPTION_MESSAGE,
    })
    const events = query<{ kind: string; after: string }>(
      livePath(appHome),
      "SELECT kind, after_json AS after FROM recovery_events WHERE kind = 'restore'",
    )
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0]!.after)).toMatchObject({
      operationId: operation.operationId,
      previousGenerationId: before.payload.generationId,
      generationId: operation.generationId,
    })
    // Generations inside the new file: the backup's live one retired, the new one active with an empty marker.
    expect(
      query<{ id: string; state: string; role: string; op: string | null }>(
        livePath(appHome),
        'SELECT generation_id AS id, state, role, operation_id AS op FROM aw_meta_generations ORDER BY state',
      ),
    ).toEqual([
      { id: operation.generationId, state: 'active', role: 'installed', op: operation.operationId },
      { id: before.payload.generationId, state: 'retired', role: 'installed', op: null },
    ])
    expect(
      query<{ at: number | null }>(
        livePath(appHome),
        'SELECT first_live_write_at AS at FROM aw_meta_first_write WHERE generation_id = ?',
        operation.generationId,
      ),
    ).toEqual([{ at: null }])
    // Cleanup removed the artifact copy and the staging, kept `previous/` for the rollback window.
    const directory = join(appHome, 'restore-operations', operation.operationId)
    expect(existsSync(join(directory, 'artifact.tar.gz'))).toBeFalse()
    expect(readdirSync(join(directory, 'work'))).toEqual(['previous'])
  })

  test('a duplicate returns the recorded result; after a live write the same backup is a new restore and retention rotates', async () => {
    const appHome = home()
    const original = livePath(appHome)
    const first = await coldRestoreForTest(templateBackup, { appHome })
    const duplicate = await coldRestoreForTest(templateBackup, { appHome })
    expect(duplicate.outcome).toBe('duplicate')
    expect(duplicate.operation.payload.operationId).toBe(first.operation.payload.operationId)
    expect(pointer(appHome).payload.generationId).toBe(first.operation.payload.generationId)

    liveWrite(appHome)
    const second = await coldRestoreForTest(templateBackup, { appHome })
    expect(second.outcome).toBe('completed')
    expect(second.operation.payload.operationId).not.toBe(first.operation.payload.operationId)
    expect(second.operation.payload.boundGenerationId).toBe(first.operation.payload.generationId)
    // At most one extra database: the original directory went, the first restore's generation stays (rollback).
    expect(existsSync(original)).toBeFalse()
    expect(
      existsSync(join(appHome, 'databases', first.operation.payload.generationId, 'db.sqlite')),
    ).toBeTrue()
    expect(
      existsSync(join(appHome, `.${first.operation.payload.operationId}-previous-pointer.json`)),
    ).toBeFalse()
  })

  test('rollback after verification restores the previous pointer, config and skills; a live write closes the window', async () => {
    const appHome = home()
    const beforeBytes = readFileSync(join(appHome, 'database-generation.json'))
    const restored = await coldRestoreForTest(templateBackup, { appHome })
    const operations = restoreOperationsForTest({ appHome })
    expect((await operations.status()).rollback).toEqual({ eligible: true })
    const rolledBack = await operations.rollback(restored.operation.payload.operationId)
    expect(rolledBack.payload.status).toBe('rolled-back')
    expect(readFileSync(join(appHome, 'database-generation.json')).equals(beforeBytes)).toBeTrue()
    expect(workflows(appHome)).toEqual(['wf-after', 'wf-backup'])
    expect(config(appHome)).toBe(9)
    expect(skills(appHome)).toEqual(['skillB'])
    expect(
      existsSync(join(appHome, 'databases', restored.operation.payload.generationId)),
    ).toBeFalse()

    // The same backup again is a new attempt under the same identity (the ended one is archived).
    const again = await coldRestoreForTest(templateBackup, { appHome })
    expect(again.operation.payload.operationId).toBe(restored.operation.payload.operationId)
    expect(again.outcome).toBe('completed')
    liveWrite(appHome)
    await expect(operations.rollback(again.operation.payload.operationId)).rejects.toMatchObject({
      code: 'restore-rollback-not-eligible',
    })
  })

  // RFC-715 implementation gate: a fresh install has no skills tree; rolling a restore back used to leave the
  // backup's skills in place (nothing had been parked), so the rolled-back home was not the pre-restore one (AC-2).
  test('rollback on a home without a skills tree leaves no restored skills behind', async () => {
    const appHome = home()
    rmSync(join(appHome, 'skills'), { recursive: true, force: true })
    const restored = await coldRestoreForTest(templateBackup, { appHome })
    expect(skills(appHome)).toEqual(['skillA'])
    await restoreOperationsForTest({ appHome }).rollback(restored.operation.payload.operationId)
    expect(existsSync(join(appHome, 'skills')) ? skills(appHome) : []).toEqual([])
    expect(workflows(appHome)).toEqual(['wf-after', 'wf-backup'])
  })

  // RFC-715 implementation gate: rolling back an older verified restore while a newer restore was open deleted the
  // newer one's bound generation (its rollback target); rolling the newer one back then named a missing file and the
  // next start created and served an empty database. A newer open restore supersedes the older one.
  test('an older verified restore cannot be rolled back while a newer restore is open; newest first unwinds both', async () => {
    const source = home()
    const other = join(source, 'other.tar.gz')
    const prepared = await prepare(source)
    const client = prepared.openBootstrapClient() as DbClient
    try {
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db: client,
        appHome: source,
        now: 3,
      })
      cpSync(backup.path, other)
    } finally {
      sqliteOf(client).close()
    }
    const appHome = home()
    const beforeBytes = readFileSync(join(appHome, 'database-generation.json'))
    const first = await coldRestoreForTest(templateBackup, { appHome })
    await expect(
      coldRestoreForTest(other, {
        appHome,
        checkpoint: failAt(new Set(['restore-after-pointer-written'])),
      }),
    ).rejects.toMatchObject({ code: 'restore-operation-incomplete' })
    const operations = restoreOperationsForTest({ appHome })
    const second = (await operations.status()).operation!
    expect(second.payload).toMatchObject({ status: 'open', phase: 'staged' })
    expect(pointer(appHome).payload.generationId).toBe(second.payload.generationId)

    await expect(operations.rollback(first.operation.payload.operationId)).rejects.toMatchObject({
      code: 'restore-rollback-not-eligible',
      details: { reason: 'superseded' },
    })
    expect(
      existsSync(join(appHome, 'databases', first.operation.payload.generationId, 'db.sqlite')),
    ).toBeTrue()

    await operations.rollback(second.payload.operationId)
    expect(pointer(appHome).payload.generationId).toBe(first.operation.payload.generationId)
    expect(workflows(appHome)).toEqual(['wf-backup'])
    await operations.rollback(first.operation.payload.operationId)
    expect(readFileSync(join(appHome, 'database-generation.json')).equals(beforeBytes)).toBeTrue()
    expect(workflows(appHome)).toEqual(['wf-after', 'wf-backup'])
  })
})

describe('RFC-715 SQLite staged restore and the boot step', () => {
  test('staged → applied by the boot step; a verified operation is never applied again (M18)', async () => {
    const appHome = home()
    const staged = await stageRestoreForTest(templateBackup, { appHome })
    expect(staged.kind).toBe('accepted')
    expect(staged.operation.payload).toMatchObject({
      mode: 'staged',
      phase: 'accepted',
      status: 'open',
    })
    expect(workflows(appHome)).toEqual(['wf-after', 'wf-backup'])
    expect(await applyDueRestoreForTest({ appHome })).toBe('applied')
    expect(workflows(appHome)).toEqual(['wf-backup'])
    liveWrite(appHome)
    expect(await applyDueRestoreForTest({ appHome })).toBe('none')
    expect(workflows(appHome)).toEqual(['wf-backup'])
  })

  test('a staged restore whose generation changed before the boot is canceled, not applied (M13 last line)', async () => {
    const appHome = home()
    await stageRestoreForTest(templateBackup, { appHome })
    const current = pointer(appHome)
    writeGenerationPointerV2({
      pointerPath: join(appHome, 'database-generation.json'),
      payload: {
        ...current.payload,
        generationId: 'dbg_moved_elsewhere_1',
        activatedAt: Date.now(),
      },
    })
    expect(await applyDueRestoreForTest({ appHome })).toBe('canceled')
    const status = await restoreOperationsForTest({ appHome }).status()
    expect(status.operation?.payload).toMatchObject({
      status: 'canceled',
      endReason: 'stale-binding',
    })
  })

  test('one physical operation at a time: a staged restore refuses another restore, a provider move and an epoch switch', async () => {
    const appHome = home()
    const staged = await stageRestoreForTest(templateBackup, { appHome })
    const other = join(appHome, 'other.tar.gz')
    // Another backup of the same installation (different bytes).
    const db = new Database(livePath(appHome))
    db.close()
    const prepared = await prepare(appHome)
    const client = prepared.openBootstrapClient() as DbClient
    try {
      const backup = await createBackup({
        contract: getLogicalSchemaContract(),
        db: client,
        appHome,
        now: 2,
      })
      cpSync(backup.path, other)
    } finally {
      sqliteOf(client).close()
    }
    await expect(coldRestoreForTest(other, { appHome })).rejects.toMatchObject({
      code: 'recovery-operation-open',
      category: 'conflict',
      details: {
        kind: 'restore',
        operationId: staged.operation.payload.operationId,
        phase: 'accepted',
      },
    })
    const view = createFilePhysicalOperationsView({ appHome, restores: true })
    for (const kind of ['provider-move', 'epoch-switch'] as const)
      await expect(assertNoConflictingPhysicalOperation({ kind, view })).rejects.toMatchObject({
        code: 'recovery-operation-open',
      })
    // Canceling the staged restore lifts the refusal.
    expect((await restoreOperationsForTest({ appHome }).cancel()).cleared).toBeTrue()
    await assertNoConflictingPhysicalOperation({ kind: 'provider-move', view })
    expect((await coldRestoreForTest(other, { appHome })).outcome).toBe('completed')
  })
})

describe('RFC-715 SQLite failures (fail closed after replacement, serve before it)', () => {
  test('a verification failure refuses every boot until it is resumed; then the restored data is served', async () => {
    const appHome = home()
    const failing = new Set(['restore-verify-counted'])
    const checkpoint = failAt(failing)
    await expect(coldRestoreForTest(templateBackup, { appHome, checkpoint })).rejects.toMatchObject(
      {
        code: 'restore-operation-incomplete',
      },
    )
    const failed = (await restoreOperationsForTest({ appHome }).status()).operation!
    expect(failed.payload).toMatchObject({ status: 'open', phase: 'replaced' })
    expect(failed.payload.failure?.step).toBe('verify')
    // Durable fail-closed: every boot step retries and refuses while the cause persists (M7).
    for (let boot = 0; boot < 2; boot++)
      await expect(applyDueRestoreForTest({ appHome, checkpoint })).rejects.toMatchObject({
        code: 'restore-operation-incomplete',
      })
    failing.clear()
    expect(await applyDueRestoreForTest({ appHome, checkpoint })).toBe('applied')
    expect(workflows(appHome)).toEqual(['wf-backup'])
  })

  // RFC-294 AC-17 (2026-12-22): on PostgreSQL an owner's failing query arrives wrapped, and the journal and the refusal
  // gave the statement as the reason, under the code `restore-step-failed`.
  test("a query that fails during verification is recorded with the database's own code and reason", async () => {
    const appHome = home()
    const reason = 'canceling statement due to statement timeout'
    const refused = await coldRestoreForTest(templateBackup, {
      appHome,
      checkpoint: async (point) => {
        if (point === 'restore-verify-counted') throw failedPostgresqlQuery('57014', reason)
      },
    }).catch((error: Error) => error)
    expect(refused).toMatchObject({ code: 'restore-operation-incomplete' })
    expect((refused as Error).message.split('\n')[0]).toBe(reason)
    const failed = (await restoreOperationsForTest({ appHome }).status()).operation!
    expect(failed.payload.failure).toMatchObject({ step: 'verify', code: '57014', message: reason })
  })

  // RFC-715 follow-up (found by the RFC-717 research, its D1): verify counted the restored rows against the staged receipt
  // on EVERY attempt, but the owners' normalization commits its own writes (interrupting the backup's running task writes
  // its events) — a restore interrupted after a normalization committed recounted those rows on resume (`row count of
  // committed_event_aggregate_heads is 1, staged 0`) and could never verify. The passed count and each owner's counters
  // are recorded in the operation's work directory; the resume completes and keeps the first attempt's counters.
  test("a restore interrupted after the owners normalized resumes to verified with the first attempt's counters", async () => {
    const appHome = home()
    const checkpoint = failAt(new Set(['restore-verify-normalized-task-execution']))
    await expect(coldRestoreForTest(templateBackup, { appHome, checkpoint })).rejects.toMatchObject(
      { code: 'restore-operation-incomplete' },
    )
    const failed = (await restoreOperationsForTest({ appHome }).status()).operation!
    expect(failed.payload).toMatchObject({ status: 'open', phase: 'replaced' })
    expect(failed.payload.failure?.step).toBe('verify')
    const resumed = await restoreOperationsForTest({ appHome }).resume(failed.payload.operationId)
    expect(resumed.payload.status).toBe('verified')
    // The backup's running task was interrupted by the first attempt; the resume does not lose that.
    expect(resumed.payload.result?.normalized['task-execution.interruptedTasks']).toBe(1)
    expect(workflows(appHome)).toEqual(['wf-backup'])
  })

  // RFC-294 review 2026-12-22 (F63): the case above stops after the owner's counters are recorded. The defect it locks
  // lives one step earlier — the owner's transaction committed, nothing recorded yet — and a resume between the recovery
  // event and `verified` must find that event instead of adding another. (The counters of the first attempt are lost in
  // the first window: its task stays interrupted, which the data shows.)
  for (const point of [
    'restore-verify-committed-task-execution',
    'restore-verify-normalized-task-execution',
    'restore-verify-recorded',
  ])
    test(`a restore interrupted at ${point} resumes to verified with one recovery event`, async () => {
      const appHome = home()
      const checkpoint = failAt(new Set([point]))
      await expect(
        coldRestoreForTest(templateBackup, { appHome, checkpoint }),
      ).rejects.toMatchObject({ code: 'restore-operation-incomplete' })
      const failed = (await restoreOperationsForTest({ appHome }).status()).operation!
      expect(failed.payload).toMatchObject({ status: 'open', phase: 'replaced' })
      expect(failed.payload.failure?.step).toBe('verify')
      const operationId = failed.payload.operationId
      const resumed = await restoreOperationsForTest({ appHome }).resume(operationId)
      expect(resumed.payload.status).toBe('verified')
      expect(workflows(appHome)).toEqual(['wf-backup'])
      expect(
        query(
          livePath(appHome),
          'SELECT status, error_message FROM tasks WHERE id = ?',
          templateTask,
        ),
      ).toEqual([{ status: 'interrupted', error_message: RESTORE_INTERRUPTION_MESSAGE }])
      expect(
        query<{ kind: string; after: string }>(
          livePath(appHome),
          'SELECT kind, after_json AS after FROM recovery_events ORDER BY id',
        ).map((row) => [row.kind, (JSON.parse(row.after) as { operationId: string }).operationId]),
      ).toEqual([['restore', operationId]])
    })

  test('a failure before replacement leaves the live state served; the operation stays open until canceled', async () => {
    const appHome = home()
    await stageRestoreForTest(templateBackup, { appHome })
    const checkpoint = failAt(new Set(['restore-stage-checked']))
    expect(await applyDueRestoreForTest({ appHome, checkpoint })).toBe('deferred')
    expect(workflows(appHome)).toEqual(['wf-after', 'wf-backup'])
    const operations = restoreOperationsForTest({ appHome })
    expect((await operations.status()).operation?.payload.failure?.step).toBe('stage')
    expect((await operations.cancel()).cleared).toBeTrue()
    expect(await applyDueRestoreForTest({ appHome })).toBe('none')
  })

  // RFC-716 design gate N5 (implementation gate): a resumed restore reuses the safety copies it published, but only for
  // its CURRENT acceptance — canceled and requested again (the same identity), it takes new copies: the live state may
  // have changed in between.
  test('a canceled restore requested again takes new safety copies (RFC-716: reuse within one acceptance only)', async () => {
    const appHome = home()
    const safetyCopies = () =>
      readdirSync(join(appHome, 'backups'))
        .filter((name) => /^pre-restore-.*\.tar\.gz$/.test(name))
        .sort()
    await stageRestoreForTest(templateBackup, { appHome })
    // Fails after the safety copies were published.
    const checkpoint = failAt(new Set(['restore-stage-copied']))
    expect(await applyDueRestoreForTest({ appHome, checkpoint })).toBe('deferred')
    const first = safetyCopies()
    expect(first.length).toBeGreaterThan(0)
    expect((await restoreOperationsForTest({ appHome }).cancel()).cleared).toBeTrue()
    await stageRestoreForTest(templateBackup, { appHome })
    expect(await applyDueRestoreForTest({ appHome })).toBe('applied')
    const after = safetyCopies()
    expect(after).toEqual(expect.arrayContaining(first))
    expect(after).toHaveLength(first.length * 2)
  })
})

describe('RFC-715 SQLite replacement guards (pointer binding, verification receipt)', () => {
  test('a pointer that changed after acceptance is never overwritten (the binding is checked at the switch)', async () => {
    const appHome = home()
    await stageRestoreForTest(templateBackup, { appHome })
    const moved = {
      ...pointer(appHome).payload,
      generationId: 'dbg_moved_meanwhile',
      activatedAt: 1,
    }
    const checkpoint = async (point: string) => {
      // Another writer replaces the pointer between staging and the switch.
      if (point === 'restore-after-pointer-retained')
        writeGenerationPointerV2({
          pointerPath: join(appHome, 'database-generation.json'),
          payload: moved,
        })
    }
    await expect(applyDueRestoreForTest({ appHome, checkpoint })).rejects.toMatchObject({
      code: 'restore-operation-incomplete',
    })
    expect(pointer(appHome).payload.generationId).toBe('dbg_moved_meanwhile')
    const failed = (await restoreOperationsForTest({ appHome }).status()).operation!
    expect(failed.payload.failure?.message).toContain('restore-pointer-changed')
  })

  test('verification compares the served generation with the staged receipt (a lost row fails it)', async () => {
    const appHome = home()
    const checkpoint = async (point: string) => {
      if (point !== 'restore-staged') return
      const operation = (await restoreOperationsForTest({ appHome }).status()).operation!
      const db = new Database(
        join(appHome, 'databases', operation.payload.generationId, 'db.sqlite'),
      )
      try {
        db.exec("DELETE FROM workflows WHERE name = 'wf-backup'")
      } finally {
        db.close()
      }
    }
    await expect(coldRestoreForTest(templateBackup, { appHome, checkpoint })).rejects.toMatchObject(
      {
        code: 'restore-operation-incomplete',
      },
    )
    const failed = (await restoreOperationsForTest({ appHome }).status()).operation!
    expect(failed.payload).toMatchObject({ status: 'open', phase: 'replaced' })
    expect(failed.payload.failure).toMatchObject({
      step: 'verify',
      code: 'restore-verification-failed',
    })
  })
})

describe('RFC-715 SQLite acceptance and legacy markers', () => {
  test('an interrupted acceptance leaves only a temporary directory that the boot step removes (M5)', async () => {
    const appHome = home()
    const leftover = join(appHome, 'restore-operations', '.tmp-999999-interrupted')
    mkdirSync(leftover, { recursive: true })
    writeFileSync(join(leftover, 'artifact.tar.gz'), 'partial')
    expect((await restoreOperationsForTest({ appHome }).status()).operation).toBeNull()
    expect(await applyDueRestoreForTest({ appHome })).toBe('none')
    expect(existsSync(leftover)).toBeFalse()
    expect((await stageRestoreForTest(templateBackup, { appHome })).kind).toBe('accepted')
  })

  test('a legacy marker staged on the live generation is adopted and applied; one staged before a later switch is quarantined', async () => {
    const legacy = (appHome: string, requestedAt: number) => {
      const directory = join(appHome, '.restore-pending')
      mkdirSync(directory, { recursive: true })
      cpSync(templateBackup, join(directory, 'staged.tar.gz'))
      writeFileSync(
        join(directory, 'restore-pending.json'),
        JSON.stringify({ stagedTarball: join(directory, 'staged.tar.gz'), requestedAt }),
      )
    }
    const adopted = home()
    legacy(adopted, pointer(adopted).payload.activatedAt + 1)
    expect(await applyDueRestoreForTest({ appHome: adopted })).toBe('applied')
    expect(existsSync(join(adopted, '.restore-pending'))).toBeFalse()
    expect(workflows(adopted)).toEqual(['wf-backup'])

    const stale = home()
    legacy(stale, pointer(stale).payload.activatedAt - 1)
    expect(await applyDueRestoreForTest({ appHome: stale })).toBe('none')
    expect(workflows(stale)).toEqual(['wf-after', 'wf-backup'])
    const quarantined = readdirSync(stale).filter((name) =>
      name.startsWith('.restore-pending.failed-'),
    )
    expect(quarantined).toHaveLength(1)
    expect(readFileSync(join(stale, quarantined[0]!, 'error.txt'), 'utf8')).toContain(
      'generation changed',
    )

    // A home without a pointer (a new machine): the legacy marker is adopted bound to "no pointer" and applied.
    const fresh = mkdtempSync(join(tmpdir(), 'rfc715-fresh-'))
    homes.push(fresh)
    legacy(fresh, 1)
    expect(await applyDueRestoreForTest({ appHome: fresh })).toBe('applied')
    expect(pointer(fresh).payload.previous).toBeNull()
    expect(workflows(fresh)).toEqual(['wf-backup'])

    // An epoch-1 installation (database at the root, no epoch-2 pointer): nothing here can apply it, and an adopted
    // operation would stay open. The marker, its archive and the folder stay as the older release left them.
    const epoch1 = mkdtempSync(join(tmpdir(), 'rfc715-epoch1-'))
    homes.push(epoch1)
    writeFileSync(join(epoch1, 'db.sqlite'), '')
    legacy(epoch1, 1)
    const staged = homeState(epoch1)
    expect(Object.keys(staged)).toEqual([
      '.restore-pending/restore-pending.json',
      '.restore-pending/staged.tar.gz',
      'db.sqlite',
    ])
    expect(await applyDueRestoreForTest({ appHome: epoch1 })).toBe('none')
    expect(existsSync(join(epoch1, 'restore-operations'))).toBeFalse()
    expect(changedFiles(staged, homeState(epoch1))).toEqual([])

    // The M5 wedge of an older binary (directory without marker) is cleared.
    const wedged = home()
    mkdirSync(join(wedged, '.restore-pending'))
    expect(await applyDueRestoreForTest({ appHome: wedged })).toBe('none')
    expect(existsSync(join(wedged, '.restore-pending'))).toBeFalse()
  })
})

// RFC-715 implementation gate S3: `restore cancel` (CLI) removed an operation's files from under a running cold restore
// (its driver died with a raw ENOENT). It now takes the daemon lock like `resume` / `rollback`: the live holder — a cold
// restore or a booting daemon applying a staged one — refuses it; a running daemon cancels through its HTTP route.
describe('RFC-715 the CLI cancel takes the daemon lock', () => {
  test('a live lock holder refuses the cancel before anything is touched; released, it goes through', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc715-cancel-lock-'))
    try {
      const lockPath = join(appHome, '.daemon.lock')
      let resolved = 0
      const commands = composeLocalRestoreOperationCommands(() => {
        resolved += 1
        return { cancel: async () => ({ cleared: false, operation: null }) } as never
      }, lockPath)
      const lock = acquireLock(lockPath)
      try {
        await expect(commands.cancel()).rejects.toMatchObject({ code: 'daemon-running' })
        expect(resolved).toBe(0)
      } finally {
        lock.release()
      }
      expect(await commands.cancel()).toEqual({ cleared: false, operation: null })
      expect(resolved).toBe(1)
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })
})
