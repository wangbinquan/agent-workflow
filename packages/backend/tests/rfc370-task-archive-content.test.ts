import type { TaskArchiveV3Manifest } from '@/platform/contracts/taskArchive'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  taskArchiveManifestDigest,
  taskArchiveV3Sections,
} from '@/modules/task-execution/infrastructure/taskArchiveWire'
import { databaseTransactionIsActive } from '@/platform/persistence/databaseTransaction'
import { o2Ports } from './helpers/o2Closure'
// RFC-370 A2: content ACKs must precede archive finalization; recovery uses the same claim.
// RFC-747: a sweep names the first tree it could not archive.
import {
  nodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskArchiveContentPort } from '@/modules/task-execution/application/ports/taskArchiveContent'
import { createDrizzleTaskArchiveMaintenanceCommand } from '@/modules/task-execution/composition/taskArchiveMaintenance'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { describeEachProvider } from './helpers/eachProvider'
import { seedCompleteStatisticsCoverage } from './helpers/statisticsCoverage'

const NOW = 1_788_278_400_000
const DAY = 86_400_000
const ROOT = 'archive-content-task'
const OPTIONS = {
  archiveDir: 'artifact:archive',
  runsDir: 'artifact:runs',
  logsDir: 'artifact:logs',
  now: NOW,
}
const TEMPORARY = `${OPTIONS.archiveDir}/.tmp-${ROOT}`
const FINAL = `${OPTIONS.archiveDir}/${ROOT}`

function barrier() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function memoryContent(
  control: {
    before?: (operation: string, reference: string) => void | Promise<void>
    after?: (operation: string, reference: string) => void | Promise<void>
    restored?: boolean
  } = {},
) {
  const files = new Map<string, string>()
  const directories = new Set<string>()
  const calls: Array<{ operation: string; reference: string; text?: string }> = []
  const releases: string[][] = []
  function makeDirectory(reference: string) {
    directories.add(reference)
    const parent = reference.lastIndexOf('/')
    if (parent >= 0) makeDirectory(reference.slice(0, parent))
  }
  function putFile(reference: string, text: string) {
    makeDirectory(reference.slice(0, reference.lastIndexOf('/')))
    files.set(reference, text)
  }
  async function before(operation: string, reference: string, text?: string) {
    calls.push({ operation, reference, ...(text === undefined ? {} : { text }) })
    await control.before?.(operation, reference)
  }
  const content: TaskArchiveContentPort = {
    resolve(reference, ...segments) {
      expect(this).toBe(content)
      return [reference, ...segments].join('/')
    },
    async exists(reference) {
      expect(this).toBe(content)
      await before('exists', reference)
      return directories.has(reference) || files.has(reference)
    },
    async list(reference) {
      expect(this).toBe(content)
      await before('list', reference)
      return [
        ...new Set(
          [...directories, ...files.keys()]
            .filter((key) => key.startsWith(reference + '/'))
            .map((key) => key.slice(reference.length + 1).split('/')[0]!),
        ),
      ]
    },
    async createDirectory(reference) {
      expect(this).toBe(content)
      await before('create', reference)
      makeDirectory(reference)
    },
    async remove(reference, recursive) {
      expect(this).toBe(content)
      await before('remove', reference)
      for (const key of [...files.keys()]) {
        if (key === reference || (recursive === true && key.startsWith(reference + '/')))
          files.delete(key)
      }
      for (const key of [...directories]) {
        if (key === reference || (recursive === true && key.startsWith(reference + '/')))
          directories.delete(key)
      }
    },
    async move(from, to) {
      expect(this).toBe(content)
      await before('move', from)
      if (!directories.has(from) && !files.has(from))
        throw new Error(`missing selected content: ${from}`)
      for (const [key, text] of [...files]) {
        if (key === from || key.startsWith(from + '/')) {
          files.delete(key)
          putFile(to + key.slice(from.length), text)
        }
      }
      for (const key of [...directories]) {
        if (key === from || key.startsWith(from + '/')) {
          directories.delete(key)
          makeDirectory(to + key.slice(from.length))
        }
      }
      await control.after?.('move', from)
    },
    async appendText(reference, text) {
      expect(this).toBe(content)
      await before('append', reference, text)
      expect(directories.has(reference.slice(0, reference.lastIndexOf('/')))).toBe(true)
      files.set(reference, (files.get(reference) ?? '') + text)
    },
    async writeText(reference, text) {
      expect(this).toBe(content)
      await before('write', reference, text)
      expect(directories.has(reference.slice(0, reference.lastIndexOf('/')))).toBe(true)
      files.set(reference, text)
    },
    async restoreMovedDirectories(temporary, kind) {
      expect(this).toBe(content)
      await before('restore', `${temporary}/${kind}`)
      return control.restored ?? true
    },
    // Not a content reference: recorded apart from `calls`.
    async releaseTaskStorage(taskIds) {
      expect(this).toBe(content)
      releases.push([...taskIds])
      await control.before?.('release-storage', taskIds.join(','))
    },
  }
  return { content, files, directories, calls, releases, putFile, makeDirectory }
}

async function seedTask(db: PersistenceDb) {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id: 'archive-user',
    username: 'archive-user',
    displayName: 'archive-user',
    role: 'admin',
    createdAt: NOW,
    updatedAt: NOW,
  })
  const definition = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
  await workflowFixture(db, { id: 'archive-workflow', name: 'archive-workflow', definition })
  await taskFixture(db, {
    id: ROOT,
    name: ROOT,
    workflowId: 'archive-workflow',
    workflowSnapshot: definition,
    repoPath: 'workspace://source',
    worktreePath: 'workspace://task',
    baseBranch: 'main',
    branch: `agent-workflow/${ROOT}`,
    status: 'done',
    inputs: '{}',
    startedAt: NOW - 11 * DAY,
    finishedAt: NOW - 10 * DAY,
    runningMs: 0,
    ownerUserId: 'archive-user',
    launchOrigin: 'manual',
    parentTaskId: null,
    invocationDepth: 0,
  })
}

async function claims(db: PersistenceDb) {
  const { taskExecutionMaintenanceClaims } = tablesOf(db)
  return await db
    .select()
    .from(taskExecutionMaintenanceClaims)
    .where(eq(taskExecutionMaintenanceClaims.rootTaskId, ROOT))
}

async function taskExists(db: PersistenceDb) {
  return (
    (await readTaskFixtures(db, { id: ROOT }).then((rows) => rows.map((row) => ({ id: row.id }))))
      .length > 0
  )
}

/** The archive as it lies on disk: the manifest's digest, its sections, and each listed table's rows and digest. */
function writtenManifest(files: ReadonlyMap<string, string>): TaskArchiveV3Manifest {
  const manifest = JSON.parse(files.get(`${FINAL}/manifest.json`)!) as TaskArchiveV3Manifest
  const { digest, ...covered } = manifest
  expect(digest).toBe(taskArchiveManifestDigest(covered))
  expect(JSON.stringify(manifest.sections)).toBe(JSON.stringify(taskArchiveV3Sections()))
  for (const table of Object.values(manifest.sections).flatMap((section) => section.tables)) {
    const text = files.get(`${FINAL}/db/${table}.jsonl`)
    if (text === undefined) throw new Error(`the archive has no file for ${table}`)
    expect([table, text.split('\n').filter((line) => line !== '').length]).toEqual([
      table,
      manifest.rows[table]!,
    ])
    expect([table, sha256Hex(text)]).toEqual([table, manifest.tableDigests[table]!])
  }
  return manifest
}

function runSweep(db: PersistenceDb, content: TaskArchiveContentPort) {
  return createDrizzleTaskArchiveMaintenanceCommand(
    db,
    o2Ports(db).collaborationReads.archive,
    o2Ports(db).recoveryEvents,
    {
      content,
    },
  ).runSweep({ enabled: true, retentionDays: 1, maxTreesPerSweep: 10 }, OPTIONS)
}

describeEachProvider('RFC-370 selected archive content', (harness) => {
  test('every owner section is read in the same snapshot and all three rosters are exported', async () => {
    await seedTask(harness.db)
    const store = memoryContent()
    const reader = o2Ports(harness.db).collaborationReads.archive
    const recoveryEvents = o2Ports(harness.db).recoveryEvents
    let snapshots = 0
    // RFC-665: system operations' recovery events are read through the port on the same snapshot transaction.
    let recoverySnapshots = 0
    let snapshotTx: unknown = null
    let recoveryHandle: unknown = null
    const command = createDrizzleTaskArchiveMaintenanceCommand(
      harness.db,
      {
        async load(tx, taskIds) {
          expect(databaseTransactionIsActive(tx)).toBe(true)
          snapshotTx = tx
          snapshots++
          return reader.load(tx, taskIds)
        },
        deleteFeedback: (tx, taskIds) => reader.deleteFeedback(tx, taskIds),
      },
      (handle) => {
        expect(databaseTransactionIsActive(handle)).toBe(true)
        recoveryHandle = handle
        recoverySnapshots++
        return recoveryEvents(handle)
      },
      { content: store.content },
    )
    await command.runSweep({ enabled: true, retentionDays: 1, maxTreesPerSweep: 10 }, OPTIONS)
    expect(snapshots).toBe(1)
    expect(recoverySnapshots).toBe(1)
    // RFC-665 implementation gate: the recovery read is bound to the snapshot's own transaction, not the root handle
    // (`databaseTransactionIsActive` is true for both inside the callback). PostgreSQL tells them apart; on SQLite the
    // transaction handle is the database object itself.
    expect(recoveryHandle).toBe(snapshotTx)
    const manifest = writtenManifest(store.files)
    expect(manifest.schemaVersion).toBe(3)
    expect(manifest.sections.task.owner).toBe('T')
    expect(manifest.sections.nodeRuns.owner).toBe('N')
    expect(manifest.sections.collaboration.owner).toBe('C')
    expect(manifest.rows.task_definitions).toBe(1)
    expect(manifest.rows.clarify_disposition_evidence).toBe(0)
  })

  for (const [operation, reference] of [
    ['append', `${TEMPORARY}/db/tasks.jsonl`],
    ['write', `${TEMPORARY}/manifest.json`],
    ['move', TEMPORARY],
  ]) {
    test(`${operation} ACK precedes database deletion and audit completion`, async () => {
      const db = harness.db
      await seedTask(db)
      const entered = barrier()
      const release = barrier()
      const store = memoryContent({
        before: async (op, ref) => {
          if (op === operation && ref === reference) {
            entered.release()
            await release.promise
          }
        },
      })
      store.putFile(`${OPTIONS.runsDir}/${ROOT}/prompt.md`, 'prompt bytes')
      store.putFile(`${OPTIONS.logsDir}/${ROOT}/events.ndjson`, 'event bytes\n')
      const pending = runSweep(db, store.content)
      try {
        await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error('archive settled before selected ACK barrier')
          }),
        ])
        expect(await taskExists(db)).toBe(true)
        const snapshot = await claims(db)
        expect(snapshot).toHaveLength(1)
        expect(snapshot[0]!.state).toBe('claimed')
        const { taskArchiveAudit } = tablesOf(db)
        expect(await db.select().from(taskArchiveAudit)).toEqual([])
        expect(store.directories.has(FINAL)).toBe(false)
        release.release()
        const result = await pending
        expect(result.skipped).toBe(0)
        expect(result.archived.map((tree) => tree.rootTaskId)).toEqual([ROOT])
        expect(await taskExists(db)).toBe(false)
        expect((await claims(db))[0]!.id).toBe(snapshot[0]!.id)
        expect((await claims(db))[0]!.state).toBe('completed')
        expect(store.files.get(`${FINAL}/runs/${ROOT}/prompt.md`)).toBe('prompt bytes')
        expect(store.files.get(`${FINAL}/logs/${ROOT}/events.ndjson`)).toBe('event bytes\n')
        const manifest = JSON.parse(store.files.get(`${FINAL}/manifest.json`)!)
        expect(manifest.schemaVersion).toBe(3)
        expect(manifest.taskIds).toEqual([ROOT])
        expect(manifest.rows.tasks).toBe(1)
        expect(manifest.rows.runs_dirs).toBe(1)
        expect(manifest.rows.logs_dirs).toBe(1)
        expect(manifest.terminalMaintenance.claim.id).toBe(snapshot[0]!.id)
        expect(manifest.digest).toMatch(/^[a-f0-9]{64}$/)
      } finally {
        release.release()
        await pending
      }
    }, 20_000)
  }

  // RFC-370 hosted acceptance (2026-10-19, user decision): archiving is the
  // hosted retention path. A hosted archive move never consumes its source, so
  // an archived task's volume kept its worktree, runs and logs and stayed
  // counted against the project's PVC quota with no task left to close it.
  test('per-task storage is released once the rows are removed, before the claim completes', async () => {
    const db = harness.db
    await seedTask(db)
    const observed: Array<{ taskExists: boolean; claimState: string }> = []
    const store = memoryContent({
      before: async (operation) => {
        if (operation === 'release-storage')
          observed.push({
            taskExists: await taskExists(db),
            claimState: (await claims(db))[0]!.state,
          })
      },
    })
    const result = await runSweep(db, store.content)
    expect(result.archived.map((tree) => tree.rootTaskId)).toEqual([ROOT])
    expect(store.releases).toEqual([[ROOT]])
    expect(observed).toEqual([{ taskExists: false, claimState: 'db-finalized' }])
    expect((await claims(db))[0]!.state).toBe('completed')
  }, 20_000)

  test('a release interrupted after the rows were removed is repeated by recovery', async () => {
    const db = harness.db
    await seedTask(db)
    let interrupted = true
    const store = memoryContent({
      before: (operation) => {
        if (operation === 'release-storage' && interrupted) {
          interrupted = false
          throw new Error('storage release interrupted')
        }
      },
    })
    const command = createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      { content: store.content },
    )
    await command.runSweep({ enabled: true, retentionDays: 1, maxTreesPerSweep: 10 }, OPTIONS)
    expect(await taskExists(db)).toBe(false)
    expect((await claims(db))[0]!.state).toBe('db-finalized')
    await command.recover(OPTIONS)
    expect(store.releases).toEqual([[ROOT], [ROOT]])
    expect((await claims(db))[0]!.state).toBe('completed')
  }, 20_000)

  test('lost commit ACK keeps online rows and recovers the same committed artifact and claim', async () => {
    const db = harness.db
    await seedTask(db)
    let lostAck = true
    const store = memoryContent({
      after: (operation, reference) => {
        if (operation === 'move' && reference === TEMPORARY && lostAck) {
          lostAck = false
          throw new Error('selected commit ACK lost')
        }
      },
    })
    const command = createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      { content: store.content },
    )
    const first = await command.runSweep(
      { enabled: true, retentionDays: 1, maxTreesPerSweep: 10 },
      OPTIONS,
    )
    expect(first).toEqual({
      archived: [],
      skipped: 1,
      failure: { piece: ROOT, code: 'job-failed', message: 'selected commit ACK lost' },
    })
    expect(await taskExists(db)).toBe(true)
    const snapshot = (await claims(db))[0]!
    expect(snapshot.state).toBe('claimed')
    const manifest = store.files.get(`${FINAL}/manifest.json`)
    expect(manifest).toBeDefined()
    const writes = store.calls.filter(
      (call) =>
        call.operation === 'append' || call.operation === 'write' || call.operation === 'move',
    ).length
    await command.recover(OPTIONS)
    expect(await taskExists(db)).toBe(false)
    const recovered = (await claims(db))[0]!
    expect(recovered.id).toBe(snapshot.id)
    expect(recovered.state).toBe('completed')
    expect(store.files.get(`${FINAL}/manifest.json`)).toBe(manifest)
    expect(
      store.calls.filter(
        (call) =>
          call.operation === 'append' || call.operation === 'write' || call.operation === 'move',
      ),
    ).toHaveLength(writes)
  }, 20_000)

  test('append rejection retries the original claim with rebuilt JSONL', async () => {
    const db = harness.db
    await seedTask(db)
    let rejected = true
    const store = memoryContent({
      before: (operation, reference) => {
        if (operation === 'append' && reference.endsWith('/db/tasks.jsonl') && rejected) {
          rejected = false
          throw new Error('selected append rejected')
        }
      },
    })
    const command = createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      { content: store.content },
    )
    expect(
      await command.runSweep({ enabled: true, retentionDays: 1, maxTreesPerSweep: 10 }, OPTIONS),
    ).toEqual({
      archived: [],
      skipped: 1,
      failure: { piece: ROOT, code: 'job-failed', message: 'selected append rejected' },
    })
    expect(await taskExists(db)).toBe(true)
    const claim = (await claims(db))[0]!
    expect(claim.state).toBe('claimed')
    expect((await command.recover(OPTIONS)).promoted).toEqual([ROOT])
    expect(await taskExists(db)).toBe(false)
    expect((await claims(db))[0]!.id).toBe(claim.id)
    expect((await claims(db))[0]!.state).toBe('completed')
    const rows = store.files
      .get(`${FINAL}/db/tasks.jsonl`)!
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(rows.map((row) => row.id)).toEqual([ROOT])
  }, 20_000)

  test('JSONL keeps the original 2000-row batches and complete event order', async () => {
    const db = harness.db
    await seedTask(db)
    const { nodeRunEvents } = tablesOf(db)
    await nodeRunFixture(db, {
      id: 'archive-run',
      taskId: ROOT,
      nodeId: 'n1',
      status: 'done',
      startedAt: NOW - 11 * DAY,
      finishedAt: NOW - 10 * DAY,
    })
    await db.insert(nodeRunEvents).values(
      Array.from({ length: 2_001 }, (_, index) => ({
        nodeRunId: 'archive-run',
        ts: NOW - 11 * DAY + index,
        kind: 'text' as const,
        payload: `event-${index}`,
      })),
    )
    const store = memoryContent()
    const result = await runSweep(db, store.content)
    expect(result.skipped).toBe(0)
    expect(result.archived).toHaveLength(1)
    const appends = store.calls.filter(
      (call) => call.operation === 'append' && call.reference.endsWith('/db/node_run_events.jsonl'),
    )
    expect(appends.map((call) => call.text!.trim().split('\n').length)).toEqual([2_000, 1])
    const exported = store.files
      .get(`${FINAL}/db/node_run_events.jsonl`)!
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(exported.map((row) => row.payload)).toEqual(
      Array.from({ length: 2_001 }, (_, index) => `event-${index}`),
    )
    const manifest = JSON.parse(store.files.get(`${FINAL}/manifest.json`)!)
    expect(manifest.rows.node_run_events).toBe(2_001)
    expect(await db.select().from(nodeRunEvents)).toEqual([])
  }, 20_000)

  for (const restored of [true, false]) {
    test(`legacy temporary recovery awaits restoration=${restored} before discarding`, async () => {
      const db = harness.db
      await seedTask(db)
      const entered = barrier()
      const release = barrier()
      const store = memoryContent({
        restored,
        before: async (operation, reference) => {
          if (operation === 'restore' && reference === `${TEMPORARY}/runs`) {
            entered.release()
            await release.promise
          }
        },
      })
      store.makeDirectory(`${TEMPORARY}/db`)
      const pending = createDrizzleTaskArchiveMaintenanceCommand(
        db,
        o2Ports(db).collaborationReads.archive,
        o2Ports(db).recoveryEvents,
        {
          content: store.content,
        },
      ).recover(OPTIONS)
      try {
        await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error('recovery settled before selected restore ACK')
          }),
        ])
        expect(store.directories.has(TEMPORARY)).toBe(true)
        expect(store.calls.some((call) => call.operation === 'remove')).toBe(false)
        release.release()
        expect((await pending).discarded).toEqual(restored ? [ROOT] : [])
        expect(store.directories.has(TEMPORARY)).toBe(!restored)
        expect(
          store.calls.filter((call) => call.operation === 'restore').map((call) => call.reference),
        ).toEqual([`${TEMPORARY}/runs`, `${TEMPORARY}/logs`])
        expect(await taskExists(db)).toBe(true)
      } finally {
        release.release()
        await pending
      }
    }, 20_000)
  }
})

// RFC-370 A2: selected roots belong to the same content binding, including
// true HTTP composition. Legacy physical options must not redirect that store.
describeEachProvider('RFC-370 bound archive command roots', (harness) => {
  test('helper freezes selected roots and retains caller timestamp and policy', async () => {
    await seedTask(harness.db)
    const store = memoryContent()
    const locations = { ...OPTIONS }
    const command = createDrizzleTaskArchiveMaintenanceCommand(
      harness.db,
      o2Ports(harness.db).collaborationReads.archive,
      o2Ports(harness.db).recoveryEvents,
      {
        content: store.content,
        locations,
      },
    )
    locations.archiveDir = 'caller:changed-after-composition'
    store.putFile(`${OPTIONS.runsDir}/${ROOT}/prompt.md`, 'bound prompt')
    const caller = {
      archiveDir: 'caller:archive',
      runsDir: 'caller:runs',
      logsDir: 'caller:logs',
      now: NOW,
    }
    expect(await command.preview({ retentionDays: 1, maxTrees: 1, now: NOW })).toEqual([
      { rootTaskId: ROOT, taskCount: 1, lastFinishedAt: NOW - 10 * DAY },
    ])
    expect(store.calls).toEqual([])
    const receipt = await command.runSweep(
      { enabled: true, retentionDays: 1, maxTreesPerSweep: 1 },
      caller,
    )
    expect(receipt.archived.map((tree) => tree.dir)).toEqual([FINAL])
    expect(store.files.get(`${FINAL}/runs/${ROOT}/prompt.md`)).toBe('bound prompt')
    expect(store.calls.every((call) => !call.reference.startsWith('caller:'))).toBe(true)
    expect((await claims(harness.db))[0]!.cleanupPlanJson).toBe(
      JSON.stringify({
        v: 2,
        rootTaskId: ROOT,
        archiveRoot: OPTIONS.archiveDir,
        runsRoot: OPTIONS.runsDir,
        logsRoot: OPTIONS.logsDir,
      }),
    )
    const { taskArchiveAudit } = tablesOf(harness.db)
    expect((await harness.db.select().from(taskArchiveAudit))[0]).toMatchObject({
      source: 'sweep',
      createdAt: NOW,
    })
  }, 20_000)

  test('bound manual command keeps actor, explicit retention and audit timestamp', async () => {
    await seedTask(harness.db)
    const store = memoryContent()
    const command = createDrizzleTaskArchiveMaintenanceCommand(
      harness.db,
      o2Ports(harness.db).collaborationReads.archive,
      o2Ports(harness.db).recoveryEvents,
      {
        content: store.content,
        locations: OPTIONS,
      },
    )
    const result = await command.runManual(
      { retentionDays: 1, maxTrees: 1, actorUserId: 'archive-user', now: NOW },
      { archiveDir: 'other:archive', runsDir: 'other:runs', logsDir: 'other:logs', now: 0 },
    )
    expect(result.archived.map((tree) => tree.dir)).toEqual([FINAL])
    const { taskArchiveAudit } = tablesOf(harness.db)
    expect((await harness.db.select().from(taskArchiveAudit))[0]).toMatchObject({
      source: 'manual',
      actorUserId: 'archive-user',
      retentionDays: 1,
      createdAt: NOW,
    })
  }, 20_000)

  test('bound boot recovery waits on the same content receiver before deleting temporary content', async () => {
    await seedTask(harness.db)
    const entered = barrier()
    const release = barrier()
    const store = memoryContent({
      before: async (operation, reference) => {
        if (operation === 'restore' && reference === `${TEMPORARY}/runs`) {
          entered.release()
          await release.promise
        }
      },
    })
    store.makeDirectory(`${TEMPORARY}/db`)
    const command = createDrizzleTaskArchiveMaintenanceCommand(
      harness.db,
      o2Ports(harness.db).collaborationReads.archive,
      o2Ports(harness.db).recoveryEvents,
      {
        content: store.content,
        locations: OPTIONS,
      },
    )
    const pending = command.recover({
      archiveDir: 'other:archive',
      runsDir: 'other:runs',
      logsDir: 'other:logs',
    })
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('bound recovery skipped its selected ACK')
        }),
      ])
      expect(store.directories.has(TEMPORARY)).toBe(true)
      expect(store.calls.some((call) => call.operation === 'remove')).toBe(false)
      release.release()
      expect((await pending).discarded).toEqual([ROOT])
      expect(store.calls.every((call) => !call.reference.startsWith('other:'))).toBe(true)
    } finally {
      release.release()
      await pending
    }
  }, 20_000)

  test('selected recovery failure is propagated without consulting a local archive root', async () => {
    const failure = new Error('selected archive unavailable')
    const store = memoryContent({
      before(operation) {
        if (operation === 'exists') throw failure
      },
    })
    const command = createDrizzleTaskArchiveMaintenanceCommand(
      harness.db,
      o2Ports(harness.db).collaborationReads.archive,
      o2Ports(harness.db).recoveryEvents,
      {
        content: store.content,
        locations: OPTIONS,
      },
    )
    await expect(
      command.recover({
        archiveDir: 'other:archive',
        runsDir: 'other:runs',
        logsDir: 'other:logs',
      }),
    ).rejects.toBe(failure)
    expect(store.calls).toEqual([{ operation: 'exists', reference: OPTIONS.archiveDir }])
  }, 20_000)
})

describeEachProviderHttpApplication(
  'RFC-370 real HTTP archive content binding',
  {
    token: 'a'.repeat(64),
    opencodeVersion: null,
    dbVersion: 17,
    tempPrefix: 'aw-rfc370-archive-root-',
  },
  (scope) => {
    test('manual HTTP waits for selected manifest ACK, preserves the claim and uses selected roots', async () => {
      const db = scope.harness.db
      await seedTask(db)
      await patchTaskFixture(db, { id: ROOT }, { finishedAt: Date.now() - 10 * DAY })
      await seedCompleteStatisticsCoverage(db)
      const entered = barrier()
      const release = barrier()
      const store = memoryContent({
        before: async (operation, reference) => {
          if (operation === 'write' && reference === `${TEMPORARY}/manifest.json`) {
            entered.release()
            await release.promise
          }
        },
      })
      const { app } = await scope.open({
        taskArchive: { content: store.content, locations: OPTIONS },
      })
      store.putFile(`${OPTIONS.runsDir}/${ROOT}/prompt.md`, 'HTTP prompt')
      const request = (dryRun: boolean) =>
        app.request('/api/tasks/archive', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${'a'.repeat(64)}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ retentionDays: 1, maxTrees: 1, dryRun }),
        })
      const preview = await request(true)
      expect(preview.status).toBe(200)
      expect(await preview.json()).toMatchObject({ dryRun: true, treeCount: 1, taskCount: 1 })
      expect(store.calls).toEqual([])
      const pending = Promise.resolve(request(false))
      try {
        await Promise.race([
          entered.promise,
          pending.then(async (response) => {
            throw new Error(
              `HTTP archive missed selected ACK: ${response.status} ${await response.clone().text()}`,
            )
          }),
        ])
        expect(await taskExists(db)).toBe(true)
        const initial = await claims(db)
        expect(initial).toHaveLength(1)
        expect(initial[0]!.state).toBe('claimed')
        release.release()
        const response = await pending
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          dryRun: false,
          treeCount: 1,
          taskCount: 1,
          skipped: 0,
        })
        expect(await taskExists(db)).toBe(false)
        expect((await claims(db))[0]).toMatchObject({ id: initial[0]!.id, state: 'completed' })
        expect(store.files.get(`${FINAL}/runs/${ROOT}/prompt.md`)).toBe('HTTP prompt')
        expect(store.calls.every((call) => call.reference.startsWith('artifact:'))).toBe(true)
      } finally {
        release.release()
        await pending
      }
    }, 20_000)
  },
)
