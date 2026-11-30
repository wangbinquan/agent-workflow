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
          { rootTaskId: OLDER, taskIds: [OLDER], lastFinishedAt: NOW - 20 * DAY },
          { rootTaskId: NEWER, taskIds: [NEWER], lastFinishedAt: NOW - 10 * DAY },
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
})
