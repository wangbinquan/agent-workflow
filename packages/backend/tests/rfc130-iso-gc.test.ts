// RFC-395 II-pre：GC 改接生产 workspaceMaintenance，断言其回执及实际目录 / 行状态。
// RFC-130 PR-E — orphan iso worktree GC. A node run normally discardNodeIso's its
// iso worktree on completion, but a crash / kept conflict-human iso / daemon restart
// can leave {appHome}/iso/{taskId}/* behind. runIsoWorktreeGc removes the iso
// containers of TERMINAL tasks (and iso dirs with no task row = deleted task), and
// keeps ACTIVE tasks' iso worktrees (they may be in flight).
//
// RFC-751: it also keeps those of a FAILED task in which a wrapper goes on when the task is resumed. What the wrapper has
// done lies in its folder only: removed, the wrapper starts anew and does everything in it once more.

import {
  nodeRunFixture,
  taskFixture,
  workflowFixture,
  type NodeRunFixtureSpec,
} from './helpers/model'
import { workspaceMaintenanceForTest } from './helpers/workspaceMaintenance'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
async function seedWorkflow(db: PersistenceDb): Promise<string> {
  const id = ulid()
  await workflowFixture(db, {
    id,
    name: 'wf',
    definition: '{}',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return id
}

async function seedTask(
  db: PersistenceDb,
  id: string,
  workflowId: string,
  status: 'done' | 'running' | 'failed' | 'canceled',
  workspacePrunedAt?: number,
): Promise<void> {
  await taskFixture(db, {
    id,
    name: 'x',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/nonexistent-repo',
    worktreePath: '/tmp/nonexistent-wt',
    baseBranch: 'main',
    branch: `b/${id}`,
    status,
    inputs: '{}',
    startedAt: Date.now(),
    workspacePrunedAt,
  })
}

describeEachProvider('RFC-130 PR-E — orphan iso worktree GC', (harness) => {
  test('no iso root → no-op', async () => {
    const db = harness.db
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc130-isogc-'))
    expect(
      await workspaceMaintenanceForTest(db, appHome).runGcPhase({
        phase: 'iso',
        activeTaskIds: [],
        gitCloneTimeoutMs: 30 * 60 * 1000,
        now: Date.now(),
        ...{ worktreeAutoGc: { enabled: true } },
      }),
    ).toEqual({ scanned: 0, removed: 0, skipped: 0 })
    rmSync(appHome, { recursive: true, force: true })
  })

  test('removes terminal + orphan-row iso containers, keeps active', async () => {
    const db = harness.db
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc130-isogc-'))
    const wf = await seedWorkflow(db)
    const doneTask = ulid()
    const runningTask = ulid()
    const deletedTask = ulid() // iso dir present but NO task row (deleted task)
    await seedTask(db, doneTask, wf, 'done')
    await seedTask(db, runningTask, wf, 'running')
    for (const id of [doneTask, runningTask, deletedTask]) {
      mkdirSync(join(appHome, 'iso', id, 'noderun'), { recursive: true })
    }

    const res = await workspaceMaintenanceForTest(db, appHome).runGcPhase({
      phase: 'iso',
      activeTaskIds: [],
      gitCloneTimeoutMs: 30 * 60 * 1000,
      now: Date.now(),
      ...{ worktreeAutoGc: { enabled: true } },
    })
    expect(res.scanned).toBe(3)
    // Terminal (done) + orphan-row (deleted) removed; active (running) kept.
    expect(res.removed).toBe(2)
    expect(existsSync(join(appHome, 'iso', doneTask))).toBe(false)
    expect(existsSync(join(appHome, 'iso', deletedTask))).toBe(false)
    expect(existsSync(join(appHome, 'iso', runningTask))).toBe(true)
    rmSync(appHome, { recursive: true, force: true })
  })

  type Run = Pick<NodeRunFixtureSpec, 'nodeId' | 'status' | 'rerunCause'>
  const first = (status: Run['status']): Run => ({
    nodeId: 'git',
    status,
    rerunCause: 'wrapper-init',
  })
  const goingOn: Run = { nodeId: 'git', status: 'failed', rerunCause: 'wrapper-goes-on' }
  const failed: Run = { nodeId: 'a', status: 'failed', rerunCause: 'initial' }
  const FAILED = { status: 'failed' } as const
  type Ended = { readonly status: 'failed' | 'canceled'; readonly workspacePrunedAt?: number }
  test.each<[string, boolean, Ended, Run[]]>([
    ['a wrapper is open', true, FAILED, [first('interrupted')]],
    ['a wrapper failed when it went on', true, FAILED, [first('done'), goingOn]],
    ['a wrapper failed the first time: it starts anew', false, FAILED, [first('failed')]],
    ['it has finished since', false, FAILED, [first('done'), goingOn, first('done')]],
    ['only a node has failed', false, FAILED, [first('done'), failed]],
    [
      'the folder of the task itself is gone',
      false,
      { ...FAILED, workspacePrunedAt: 1 },
      [first('interrupted')],
    ],
    ['the task was canceled', false, { status: 'canceled' }, [first('interrupted')]],
  ])('the folders of an ended task when %s: kept is %j', async (_, kept, ended, runs) => {
    const db = harness.db
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc130-isogc-'))
    const taskId = ulid()
    await seedTask(db, taskId, await seedWorkflow(db), ended.status, ended.workspacePrunedAt)
    await nodeRunFixture(
      db,
      runs.map((run) => ({ id: ulid(), taskId, ...run })),
    )
    const folder = join(appHome, 'iso', taskId)
    mkdirSync(join(folder, 'noderun'), { recursive: true })
    const found = await workspaceMaintenanceForTest(db, appHome).runGcPhase({
      phase: 'iso',
      activeTaskIds: [],
      gitCloneTimeoutMs: 30 * 60 * 1000,
      now: Date.now(),
      worktreeAutoGc: { enabled: true },
    })
    expect(found).toEqual({ scanned: 1, removed: kept ? 0 : 1, skipped: kept ? 1 : 0 })
    expect(existsSync(folder)).toBe(kept)
    rmSync(appHome, { recursive: true, force: true })
  })
})
