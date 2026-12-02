// RFC-633 §7.3 (design/RFC-633-observability-complete-live-statistics/design.md) — the archive asks
// the statistics projection before it moves a tree out, and tells it inside the archive transaction.
//
// Why this test exists: an archived task keeps counting (user decision) — its projection rows are
// the only record left once its rows are gone. So a tree may be archived only once its statistics
// are current, and the archive must write "archived" in the very transaction that deletes the
// rows. task-execution's structural port `TaskArchiveObservationPort` does both: the selection
// keeps its scan (oldest `4 × limit` terminal roots, whole-tree checks) and then drops the roots
// `notReadyRoots` names — a preview asks as a dry run (`preview: true`), a sweep or a manual
// archive not — and `markArchivedInTx` runs inside the finalize transaction. Without the port the
// archive selects and archives exactly as before.
import { expect, test } from 'bun:test'

import { createDrizzleTaskArchiveMaintenanceCommand } from '@/modules/task-execution/composition/taskArchiveMaintenance'
import type {
  TaskArchiveObservationPort,
  TaskArchiveObservationTree,
} from '@/modules/task-execution/composition/taskArchiveMaintenance'
import type { TaskArchiveContentPort } from '@/modules/task-execution/application/ports/taskArchiveContent'
import { createArchiveParticipant } from '@/modules/run-observability/application/projection/projection'
import { PROJECTION_STATE_KEYS } from '@/modules/run-observability/application/projection/jobs'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { databaseTransactionIsActive } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { o2Ports } from './helpers/o2Closure'
import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'

const NOW = 1_788_278_400_000
const DAY = 86_400_000
const OLDER = 'archive-rfc633-older'
const NEWER = 'archive-rfc633-newer'
const OPTIONS = {
  archiveDir: 'artifact:archive',
  runsDir: 'artifact:runs',
  logsDir: 'artifact:logs',
  now: NOW,
}

/** A selected archive store kept in memory (the shape of `rfc370-task-archive-content`'s). */
function memoryContent(): TaskArchiveContentPort {
  const files = new Map<string, string>()
  const directories = new Set<string>()
  const makeDirectory = (reference: string): void => {
    directories.add(reference)
    const parent = reference.lastIndexOf('/')
    if (parent >= 0) makeDirectory(reference.slice(0, parent))
  }
  const content: TaskArchiveContentPort = {
    resolve: (reference, ...segments) => [reference, ...segments].join('/'),
    exists: async (reference) => directories.has(reference) || files.has(reference),
    list: async (reference) => [
      ...new Set(
        [...directories, ...files.keys()]
          .filter((key) => key.startsWith(reference + '/'))
          .map((key) => key.slice(reference.length + 1).split('/')[0]!),
      ),
    ],
    createDirectory: async (reference) => makeDirectory(reference),
    async remove(reference, recursive) {
      for (const key of [...files.keys()])
        if (key === reference || (recursive === true && key.startsWith(reference + '/')))
          files.delete(key)
      for (const key of [...directories])
        if (key === reference || (recursive === true && key.startsWith(reference + '/')))
          directories.delete(key)
    },
    async move(from, to) {
      for (const [key, text] of [...files])
        if (key === from || key.startsWith(from + '/')) {
          files.delete(key)
          const target = to + key.slice(from.length)
          makeDirectory(target.slice(0, target.lastIndexOf('/')))
          files.set(target, text)
        }
      for (const key of [...directories])
        if (key === from || key.startsWith(from + '/')) {
          directories.delete(key)
          makeDirectory(to + key.slice(from.length))
        }
    },
    appendText: async (reference, text) =>
      void files.set(reference, (files.get(reference) ?? '') + text),
    writeText: async (reference, text) => void files.set(reference, text),
    restoreMovedDirectories: async () => true,
    releaseTaskStorage: async () => {},
  }
  return content
}

async function seedTrees(db: PersistenceDb): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id: 'archive-rfc633-user',
    username: 'archive-rfc633-user',
    displayName: 'archive-rfc633-user',
    role: 'admin',
    createdAt: NOW,
    updatedAt: NOW,
  })
  const definition = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
  await workflowFixture(db, { id: 'archive-rfc633-wf', name: 'archive-rfc633-wf', definition })
  // The older tree is selected first without the projection.
  for (const [id, finishedAt] of [
    [OLDER, NOW - 20 * DAY],
    [NEWER, NOW - 10 * DAY],
  ] as const)
    await taskFixture(db, {
      id,
      name: id,
      workflowId: 'archive-rfc633-wf',
      workflowSnapshot: definition,
      repoPath: 'workspace://source',
      worktreePath: 'workspace://task',
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: 'done',
      inputs: '{}',
      startedAt: finishedAt - DAY,
      finishedAt,
      runningMs: 0,
      ownerUserId: 'archive-rfc633-user',
      launchOrigin: 'manual',
      parentTaskId: null,
      invocationDepth: 0,
    })
}

/** A projection whose statistics of the older tree are not current yet. */
function observationNotReady(notReady: string) {
  const asked: Array<{ trees: TaskArchiveObservationTree[]; preview: boolean }> = []
  const archived: Array<{ taskIds: string[]; open: boolean }> = []
  const observation: TaskArchiveObservationPort = {
    async notReadyRoots(_db, trees, options) {
      asked.push({ trees: trees.map((tree) => ({ ...tree })), preview: options.preview })
      return new Set(trees.some((tree) => tree.rootTaskId === notReady) ? [notReady] : [])
    },
    async markArchivedInTx(tx, taskIds) {
      archived.push({ taskIds: [...taskIds], open: databaseTransactionIsActive(tx) })
    },
  }
  return { observation, asked, archived }
}

describeEachProvider('RFC-633 task archive statistics port', (harness) => {
  const command = (observation?: TaskArchiveObservationPort) =>
    createDrizzleTaskArchiveMaintenanceCommand(
      harness.db,
      o2Ports(harness.db).collaborationReads.archive,
      { content: memoryContent() },
      observation,
    )

  test('without the port the oldest tree is the first one, as before', async () => {
    await seedTrees(harness.db)
    expect(
      (await command().preview({ retentionDays: 1, maxTrees: 1, now: NOW })).map(
        (tree) => tree.rootTaskId,
      ),
    ).toEqual([OLDER])
  })

  test('a preview asks as a dry run and drops the trees whose statistics are not current', async () => {
    await seedTrees(harness.db)
    const { observation, asked, archived } = observationNotReady(OLDER)
    const preview = await command(observation).preview({
      retentionDays: 1,
      maxTrees: 1,
      now: NOW,
    })
    // The scan window is kept (both trees are asked about), the not-ready one is dropped, and the
    // limit applies after it — so the newer tree takes the one slot.
    expect(preview.map((tree) => tree.rootTaskId)).toEqual([NEWER])
    expect(asked).toEqual([
      {
        preview: true,
        trees: [
          {
            rootTaskId: OLDER,
            taskIds: [OLDER],
            lastFinishedAt: NOW - 20 * DAY,
            tasks: [{ taskId: OLDER, startedAt: NOW - 21 * DAY, finishedAt: NOW - 20 * DAY }],
          },
          {
            rootTaskId: NEWER,
            taskIds: [NEWER],
            lastFinishedAt: NOW - 10 * DAY,
            tasks: [{ taskId: NEWER, startedAt: NOW - 11 * DAY, finishedAt: NOW - 10 * DAY }],
          },
        ],
      },
    ])
    expect(archived).toEqual([])
  })

  test('a manual archive asks for real, archives only current trees and writes "archived" inside the archive transaction', async () => {
    await seedTrees(harness.db)
    const { observation, asked, archived } = observationNotReady(OLDER)
    const result = await command(observation).runManual(
      { retentionDays: 1, maxTrees: 10, actorUserId: 'archive-rfc633-user', now: NOW },
      OPTIONS,
    )
    expect(result.archived.map((tree) => tree.rootTaskId)).toEqual([NEWER])
    expect(asked.map((call) => call.preview)).toEqual([false])
    expect(archived).toEqual([{ taskIds: [NEWER], open: true }])
    expect(await readTaskFixtures(harness.db, { id: NEWER })).toEqual([])
    // The tree whose statistics are not current stays; a later round archives it.
    expect(await readTaskFixtures(harness.db, { id: OLDER })).toHaveLength(1)
  })

  test('a sweep asks for real too', async () => {
    await seedTrees(harness.db)
    const { observation, asked, archived } = observationNotReady('nobody')
    const result = await command(observation).runSweep(
      { enabled: true, retentionDays: 1, maxTreesPerSweep: 10 },
      OPTIONS,
    )
    expect(result.archived.map((tree) => tree.rootTaskId).sort()).toEqual([NEWER, OLDER].sort())
    expect(asked.map((call) => call.preview)).toEqual([false])
    expect(archived.map((call) => call.taskIds[0]).sort()).toEqual([NEWER, OLDER].sort())
    expect(archived.every((call) => call.open)).toBe(true)
  })

  test('a failing "archived" write keeps the tree in the database', async () => {
    await seedTrees(harness.db)
    const result = await command({
      notReadyRoots: async () => new Set<string>(),
      async markArchivedInTx() {
        throw new Error('projection archive write failed')
      },
    }).runManual(
      { retentionDays: 1, maxTrees: 1, actorUserId: 'archive-rfc633-user', now: NOW },
      OPTIONS,
    )
    // The archive of that tree failed as a whole and was counted as skipped; its rows stay.
    expect(result.archived).toEqual([])
    expect(result.skipped).toBe(1)
    expect(await readTaskFixtures(harness.db, { id: OLDER })).toHaveLength(1)
  })

  test('RFC-633 P0-2: notReadyRoots rejects null terminalAt, checks tool workflow own row + startedAt backfill, and markArchivedInTx bumps versions', async () => {
    const store = createProjectionStore(harness.db)
    const participant = createArchiveParticipant({ store, clock: () => NOW })
    const { observationUnits, observationUnitFacts } = tablesOf(harness.db)
    // Backfill covered down to 120d ago; a task started 200d ago & finished 100d ago is NOT covered!
    await store.setState(
      PROJECTION_STATE_KEYS.backfill,
      { complete: false, taskDone: false, caseDone: false, coveredFrom: NOW - 120 * DAY },
      NOW,
    )
    // 1. Projected task whose `terminal_at` is NULL (still looks running in projection).
    await insertOne(harness.db, observationUnits, {
      unitId: 'running-stale',
      rowState: 'projected',
      unitKind: 'task',
      type: 'workflow',
      capability: 'wf-1',
      status: 'active',
      startedAt: NOW - 105 * DAY,
      terminalAt: null,
      dirtySeq: 1,
      projectedSeq: 1,
      lastProjectedAt: NOW - 100 * DAY,
      updatedAt: NOW,
    })
    // 2. Digital-employee case (ready) + tool workflow task that has BOTH `host-ref` AND its own
    //    unfinalized workflow row (`terminal_at: null`).
    await insertOne(harness.db, observationUnits, {
      unitId: 'case-ready',
      rowState: 'projected',
      unitKind: 'case',
      type: 'digital-employee',
      capability: 'emp-1',
      status: 'active',
      startedAt: NOW - 110 * DAY,
      terminalAt: null,
      dirtySeq: 2,
      projectedSeq: 2,
      lastProjectedAt: NOW - 50 * DAY,
      updatedAt: NOW,
    })
    await insertOne(harness.db, observationUnits, {
      unitId: 'tool-wf',
      rowState: 'projected',
      unitKind: 'task',
      type: 'workflow',
      capability: 'wf-tool',
      status: 'active',
      startedAt: NOW - 108 * DAY,
      terminalAt: null,
      dirtySeq: 1,
      projectedSeq: 1,
      lastProjectedAt: NOW - 105 * DAY,
      updatedAt: NOW,
    })
    await insertOne(harness.db, observationUnitFacts, {
      unitId: 'case-ready',
      kind: 'host-ref',
      rowKey: 'tool-wf',
      kVariant: '',
      seq: 0,
      startedAt: NOW - 110 * DAY,
      type: 'digital-employee',
      capability: 'emp-1',
      unitStatus: 'active',
      kRef: 'tool-wf',
      kStatus: 'present',
    })
    // 3. Ready finalized workflow unit for version-bump check.
    await insertOne(harness.db, observationUnits, {
      unitId: 'ready-wf',
      rowState: 'projected',
      unitKind: 'task',
      type: 'workflow',
      capability: 'wf-1',
      status: 'succeeded',
      startedAt: NOW - 105 * DAY,
      terminalAt: NOW - 100 * DAY,
      dirtySeq: 1,
      projectedSeq: 1,
      lastProjectedAt: NOW - 99 * DAY,
      updatedAt: NOW,
    })

    const notReady = await participant.notReadyRoots(
      harness.db,
      [
        {
          rootTaskId: 'running-stale',
          taskIds: ['running-stale'],
          lastFinishedAt: NOW - 100 * DAY,
          tasks: [
            {
              taskId: 'running-stale',
              startedAt: NOW - 105 * DAY,
              finishedAt: NOW - 100 * DAY,
            },
          ],
        },
        {
          rootTaskId: 'tool-wf',
          taskIds: ['tool-wf'],
          lastFinishedAt: NOW - 100 * DAY,
          tasks: [{ taskId: 'tool-wf', startedAt: NOW - 108 * DAY, finishedAt: NOW - 100 * DAY }],
        },
        {
          rootTaskId: 'unbackfilled-early-start',
          taskIds: ['unbackfilled-early-start'],
          lastFinishedAt: NOW - 100 * DAY,
          tasks: [
            {
              taskId: 'unbackfilled-early-start',
              startedAt: NOW - 200 * DAY,
              finishedAt: NOW - 100 * DAY,
            },
          ],
        },
        {
          rootTaskId: 'ready-wf',
          taskIds: ['ready-wf'],
          lastFinishedAt: NOW - 100 * DAY,
          tasks: [{ taskId: 'ready-wf', startedAt: NOW - 105 * DAY, finishedAt: NOW - 100 * DAY }],
        },
      ],
      { preview: true },
    )
    expect([...notReady].sort()).toEqual(['running-stale', 'tool-wf', 'unbackfilled-early-start'])

    const versionsBefore = await store.versions()
    await harness.session.transaction(async (tx) => {
      await participant.markArchivedInTx(tx, ['ready-wf'])
    })
    const versionsAfter = await store.versions()
    expect(versionsAfter.get('all')).toBe((versionsBefore.get('all') ?? 0) + 1)
    expect(versionsAfter.get('type:workflow')).toBe((versionsBefore.get('type:workflow') ?? 0) + 1)
    expect(versionsAfter.get('capability:workflow:wf-1')).toBe(
      (versionsBefore.get('capability:workflow:wf-1') ?? 0) + 1,
    )
  })

  test('RFC-633 2B P1-1: unprojected tool workflow (host-ref + invoked, ownRow absent) is blocked and marked, while pure internal host is allowed', async () => {
    const store = createProjectionStore(harness.db)
    const participant = createArchiveParticipant({ store, clock: () => NOW })
    const { observationUnits, observationUnitFacts } = tablesOf(harness.db)
    await store.setState(
      PROJECTION_STATE_KEYS.backfill,
      { complete: false, taskDone: false, caseDone: false, coveredFrom: NOW - 30 * DAY },
      NOW,
    )
    // Digital-employee case already projected during backfill (`lastProjectedAt` covers hosts).
    await insertOne(harness.db, observationUnits, {
      unitId: 'case-backfill',
      rowState: 'projected',
      unitKind: 'case',
      type: 'digital-employee',
      capability: 'emp-1',
      status: 'succeeded',
      startedAt: NOW - 100 * DAY,
      terminalAt: NOW - 94 * DAY,
      dirtySeq: 1,
      projectedSeq: 1,
      lastProjectedAt: NOW - 90 * DAY,
      updatedAt: NOW,
    })
    // Pure internal host: ONLY `host-ref`, NO `invoked`, NO own row in `observation_units`.
    await insertOne(harness.db, observationUnitFacts, {
      unitId: 'case-backfill',
      kind: 'host-ref',
      rowKey: 'internal-host-95d',
      kVariant: '',
      seq: 0,
      startedAt: NOW - 100 * DAY,
      type: 'digital-employee',
      capability: 'emp-1',
      unitStatus: 'succeeded',
      kRef: 'internal-host-95d',
      kStatus: 'present',
    })
    // Tool workflow invoked by case: BOTH `host-ref` AND `invoked`, NO own row yet (casePage ran before taskPage).
    await insertOne(harness.db, observationUnitFacts, {
      unitId: 'case-backfill',
      kind: 'host-ref',
      rowKey: 'tool-wf-unprojected',
      kVariant: '',
      seq: 0,
      startedAt: NOW - 100 * DAY,
      type: 'digital-employee',
      capability: 'emp-1',
      unitStatus: 'succeeded',
      kRef: 'tool-wf-unprojected',
      kStatus: 'present',
    })
    await insertOne(harness.db, observationUnitFacts, {
      unitId: 'case-backfill',
      kind: 'invoked',
      rowKey: 'tool-wf-unprojected',
      kVariant: '',
      seq: 0,
      startedAt: NOW - 100 * DAY,
      type: 'digital-employee',
      capability: 'emp-1',
      unitStatus: 'succeeded',
      kRef: 'tool-wf-unprojected',
    })

    const notReady = await participant.notReadyRoots(
      harness.db,
      [
        {
          rootTaskId: 'internal-host-95d',
          taskIds: ['internal-host-95d'],
          lastFinishedAt: NOW - 95 * DAY,
          tasks: [
            {
              taskId: 'internal-host-95d',
              startedAt: NOW - 96 * DAY,
              finishedAt: NOW - 95 * DAY,
            },
          ],
        },
        {
          rootTaskId: 'tool-wf-unprojected',
          taskIds: ['tool-wf-unprojected'],
          lastFinishedAt: NOW - 95 * DAY,
          tasks: [
            {
              taskId: 'tool-wf-unprojected',
              startedAt: NOW - 96 * DAY,
              finishedAt: NOW - 95 * DAY,
            },
          ],
        },
      ],
      { preview: false },
    )
    expect([...notReady]).toEqual(['tool-wf-unprojected'])
    // Non-preview pass queued a placeholder mark (`archive`) for the unprojected tool workflow.
    const readiness = await store.readiness(['tool-wf-unprojected', 'internal-host-95d'])
    expect(readiness.rows.get('tool-wf-unprojected')).toMatchObject({
      unitId: 'tool-wf-unprojected',
      rowState: 'placeholder',
      current: false,
    })
    expect(readiness.rows.has('internal-host-95d')).toBe(false)
    expect(readiness.invokedTasks.has('tool-wf-unprojected')).toBe(true)
    expect(readiness.invokedTasks.has('internal-host-95d')).toBe(false)
  })
})
