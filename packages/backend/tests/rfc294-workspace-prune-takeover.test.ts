// RFC-294 AC-15 (plan §7.1, row "physical resources", W5 half) — two reclamation instances over one database and disk.
//
// Why this file exists: an instance keeps what it is removing in memory, so a second instance (the daemon that took over
// while the old one was still inside a removal) is not stopped by that memory; only the durable claim can decide. The
// suites hold two calls on one instance (`rfc724-workspace-prune-parity`, `rfc300-workspace-prune`) or move a stale claim
// by hand (`rfc359-w7-terminal-maintenance-conformance`); while mapping the row, none had two instances on one directory.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { asc } from 'drizzle-orm'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { DrizzleTerminalMaintenancePersistence } from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import {
  composeWorkspaceMaintenanceForTest,
  workspaceMaintenanceFilesystemForTest,
} from './helpers/workspaceMaintenance'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aw-prune-takeover-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

/** A place where one instance stops until the test lets it go on. */
function stop() {
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  return {
    reached: reached.promise,
    release: () => released.resolve(),
    async here() {
      reached.resolve()
      await released.promise
    },
  }
}

/** A finished task whose scratch workspace is on disk and due for reclamation. */
async function finishedTask(db: PersistenceDb): Promise<{ id: string; directory: string }> {
  const id = ulid()
  const directory = join(home, 'scratch', id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'result.txt'), id)
  await workflowFixture(db, { id: `wf_${id}`, name: `wf_${id}`, definition: '{}' })
  await taskFixture(db, {
    id,
    name: id,
    workflowId: `wf_${id}`,
    workflowSnapshot: '{}',
    repoPath: directory,
    worktreePath: directory,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'done',
    inputs: '{}',
    spaceKind: 'scratch',
    startedAt: 1,
    finishedAt: 2,
    workspacePruningAt: 100,
  })
  return { id, directory }
}

/** One instance, as a daemon composes it: its own in-flight memory over the shared database and directories. */
function instance(
  db: PersistenceDb,
  stops: {
    beforeRemoving?: { taskId: string; at: ReturnType<typeof stop> }
    beforeStamping?: ReturnType<typeof stop>
  } = {},
) {
  const filesystem = workspaceMaintenanceFilesystemForTest(home)
  const maintenance = new DrizzleTerminalMaintenancePersistence(db)
  return composeWorkspaceMaintenanceForTest({
    db,
    filesystem: {
      ...filesystem,
      async removeWorkspace(task, repositories) {
        if (stops.beforeRemoving?.taskId === task.id) await stops.beforeRemoving.at.here()
        return await filesystem.removeWorkspace(task, repositories)
      },
    },
    terminalMaintenance: {
      snapshotMembers: (ids) => maintenance.snapshotMembers(ids),
      claim: (input) => maintenance.claim(input),
      complete: (input) => maintenance.complete(input),
      listRecoverable: (input) => maintenance.listRecoverable(input),
      async transition(input) {
        const claim = await maintenance.transition(input)
        if (input.to === 'io-complete') await stops.beforeStamping?.here()
        return claim
      },
    },
  })
}

async function stamps(db: PersistenceDb): Promise<Record<string, number | null>> {
  const { tasks } = tablesOf(db)
  const rows = await db.select({ id: tasks.id, at: tasks.workspacePrunedAt }).from(tasks)
  return Object.fromEntries(rows.map(({ id, at }) => [id, at]))
}

async function claims(db: PersistenceDb) {
  const { taskExecutionMaintenanceClaims: table } = tablesOf(db)
  return await db
    .select({
      taskId: table.rootTaskId,
      state: table.state,
      revision: table.revision,
      completedAt: table.completedAt,
    })
    .from(table)
    .orderBy(asc(table.createdAt))
}

describeEachProvider('RFC-294 AC-15: two reclamation instances on one workspace', (harness) => {
  test('the instance that was taken over while removing cannot stamp, and another workspace is not held up', async () => {
    const { db } = harness
    const shared = await finishedTask(db)
    const other = await finishedTask(db)
    const removing = stop()
    const stamping = stop()
    const old = instance(db, { beforeRemoving: { taskId: shared.id, at: removing } })
    const successor = instance(db, { beforeStamping: stamping })

    const late = old.finalizeClaimedWorkspace(shared.id, 400)
    await removing.reached
    // Deleting the same task is refused while its workspace is being removed.
    const maintenance = new DrizzleTerminalMaintenancePersistence(db)
    await expect(
      maintenance.claim({
        rootTaskId: shared.id,
        operation: 'delete',
        members: await maintenance.snapshotMembers([shared.id]),
        cleanupPlanJson: '{}',
        now: 410,
      }),
    ).rejects.toMatchObject({ code: 'task-terminal-maintenance-conflict' })

    // The successor resumes the claim, removes the directory, and has not stamped yet when the old instance goes on.
    const takeover = successor.recover({ activeTaskIds: [], now: 500, webhookClaims: 'all' })
    await stamping.reached
    expect(existsSync(shared.directory)).toBe(false)
    removing.release()
    await late
    expect(await stamps(db)).toEqual({ [shared.id]: null, [other.id]: null })
    expect(await claims(db)).toEqual([
      { taskId: shared.id, state: 'io-complete', revision: 2, completedAt: null },
    ])

    // The other workspace is its own target: a third pass reclaims it while the first is still open.
    await instance(db).finalizeClaimedWorkspace(other.id, 450)
    expect(existsSync(other.directory)).toBe(false)
    expect(await stamps(db)).toEqual({ [shared.id]: null, [other.id]: 450 })

    stamping.release()
    expect(await takeover).toEqual({ completed: 1, failed: 0, skipped: 0, healed: 0 })
    expect(await stamps(db)).toEqual({ [shared.id]: 500, [other.id]: 450 })
    expect(await claims(db)).toEqual([
      { taskId: shared.id, state: 'completed', revision: 4, completedAt: 500 },
      { taskId: other.id, state: 'completed', revision: 4, completedAt: 450 },
    ])
  })

  test('two instances starting at the same moment leave one claim and one stamp', async () => {
    const { db } = harness
    const shared = await finishedTask(db)
    await Promise.all([
      instance(db).finalizeClaimedWorkspace(shared.id, 210),
      instance(db).finalizeClaimedWorkspace(shared.id, 211),
    ])
    expect(existsSync(shared.directory)).toBe(false)
    const [claim, ...more] = await claims(db)
    expect(more).toEqual([])
    expect(claim).toMatchObject({ taskId: shared.id, state: 'completed', revision: 4 })
    expect([210, 211]).toContain((await stamps(db))[shared.id]!)
  })
})
