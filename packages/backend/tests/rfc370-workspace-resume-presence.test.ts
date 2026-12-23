import { wsRef } from './helpers/workspaceRefs'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { composeTestRoomContinuation } from './helpers/legacyTaskDrive'
// RFC-370: resume and human-gate admission must await selected workspace reads.
// Promise truthiness must never admit an absent workspace or skip a missing repo.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { monotonicFactory } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition'
import { composeWorktreeResumePreflight } from '@/modules/task-execution/public/participants'
import { assertWorktreePresentForResume } from '@/modules/task-execution/application/worktreeResumePreflight'
import { getTask } from './helpers/taskDetailRead'
import { describeEachProvider } from './helpers/eachProvider'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'
import { createNoopSchedulerDriver } from './helpers/taskExecutionTestTopology'

const ulid = monotonicFactory()
function barrier() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}
async function seed(db: PersistenceDb, preparing = false) {
  const workflowId = ulid(),
    taskId = ulid(),
    workspace = `workspace://${taskId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'workspace presence',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    createdAt: 1,
    updatedAt: 1,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'presence',
    workflowId,
    workflowSnapshot: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    repoPath: workspace,
    worktreePath: preparing ? '' : workspace,
    branch: `agent-workflow/${taskId}`,
    baseBranch: 'main',
    status: 'interrupted',
    inputs: '{}',
    startedAt: 1,
  })
  if (preparing)
    await nodeRunFixture(db, {
      id: ulid(),
      taskId,
      nodeId: '__repo_prep__',
      status: 'failed',
      startedAt: 1,
    })
  const task = await getTask(db, taskId)
  if (task === null) throw new Error('presence task missing')
  return { task, workspace }
}

describeEachProvider('RFC-370 selected workspace resume presence', (harness) => {
  for (const result of ['present', 'missing', 'unavailable'] as const) {
    test(`admission awaits the selected ${result} receipt`, async () => {
      const { task, workspace } = await seed(harness.db)
      const entered = barrier(),
        release = barrier()
      let settled = false
      const { assertResumable: preflight } = composeWorktreeResumePreflight({
        getTask: (id) => getTask(harness.db, id),
        taskRecoveryOperations: taskRecoveryOperations(harness.db),
        async worktreeExists(reference) {
          expect<unknown>(reference).toBe(workspace)
          entered.release()
          await release.pending
          if (result === 'unavailable') throw new Error('workspace presence unavailable')
          return result === 'present'
        },
      })
      const admission = preflight(task.id, 'resume').then(
        () => {
          settled = true
          return null
        },
        (error: unknown) => {
          settled = true
          return error
        },
      )
      try {
        await entered.pending
        expect(settled).toBe(false)
        release.release()
        const value = await admission
        if (result === 'present') expect(value).toBeNull()
        else if (result === 'missing')
          expect(value).toMatchObject({ code: 'task-worktree-missing', category: 'gone' })
        else expect(value).toEqual(new Error('workspace presence unavailable'))
      } finally {
        release.release()
        await admission
      }
    })
  }

  test('repository preparation keeps the original conflict before any physical probe', async () => {
    const { task } = await seed(harness.db, true)
    await expect(
      assertWorktreePresentForResume(taskRecoveryOperations(harness.db), task, 'resume', () => {
        throw new Error('probe must not run')
      }),
    ).rejects.toMatchObject({ code: 'task-repo-prep-incomplete', category: 'conflict' })
  })

  for (const anyPresent of [true, false]) {
    test(`multi-repo sequential probes retain the original any-present predicate (${anyPresent})`, async () => {
      const { task, workspace } = await seed(harness.db)
      const calls: (string | null)[] = [],
        entered = barrier(),
        release = barrier()
      const refs = [1, 2, 3].map((n) => `${workspace}/repo-${n}`)
      const multi = {
        ...task,
        repoCount: 3,
        repos: refs.map((worktreePath, repoIndex) => ({
          ...task.repos[0]!,
          repoIndex,
          worktreePath,
        })),
      }
      const admission = assertWorktreePresentForResume(
        taskRecoveryOperations(harness.db),
        multi,
        'resume',
        async (reference) => {
          calls.push(reference)
          if (reference === workspace) return true
          if (reference === refs[0]) {
            entered.release()
            await release.pending
            return false
          }
          return anyPresent
        },
      ).then(
        () => null,
        (error: unknown) => error,
      )
      try {
        await entered.pending
        expect(calls).toEqual([workspace, refs[0]!])
        release.release()
        const result = await admission
        if (anyPresent) {
          expect(result).toBeNull()
          expect(calls).toEqual([workspace, refs[0]!, refs[1]!])
        } else {
          expect(result).toMatchObject({ code: 'task-worktree-missing', category: 'gone' })
          expect(calls).toEqual([workspace, ...refs])
        }
      } finally {
        release.release()
        await admission
      }
    })
  }

  test('an absent task retains the original no-probe behavior', async () => {
    await expect(
      composeWorktreeResumePreflight({
        getTask: async () => null,
        taskRecoveryOperations: taskRecoveryOperations(harness.db),
        worktreeExists() {
          throw new Error('absent task must not probe')
        },
      }).assertResumable('missing', 'resume'),
    ).resolves.toBeUndefined()
  })

  test('the actual workgroup continuation binds its selected presence instance', async () => {
    const { task, workspace } = await seed(harness.db)
    const entered = barrier(),
      release = barrier()
    const workspacePresence = {
      expected: workspace,
      async exists(reference: string | null) {
        expect(reference).toBe(this.expected)
        entered.release()
        await release.pending
        return false
      },
    }
    const continuation = composeTestRoomContinuation({
      db: harness.db,
      configPath: '/unused-presence-config',
      schedulerDriver: createNoopSchedulerDriver(),
      taskRecoveryOperations: taskRecoveryOperations(harness.db),
      workspacePresence,
    })
    const admission = continuation.assertResumable(task.id, 'approve').then(
      () => null,
      (error: unknown) => error,
    )
    try {
      await entered.pending
      release.release()
      expect(await admission).toMatchObject({ code: 'task-worktree-missing', category: 'gone' })
    } finally {
      release.release()
      await admission
    }
  })
})

test('the independent local presence adapter retains real file existence behavior', () => {
  const root = mkdtempSync(join(tmpdir(), 'aw-rfc370-presence-'))
  const local = createFileWorkspacePresenceQueries()
  try {
    expect(local.exists(wsRef(root))).toBe(true)
    expect(local.exists(wsRef(join(root, 'missing')))).toBe(false)
    // RFC-726: an unbound workspace is `null` in the public signature, answered as the empty reference was.
    expect(local.exists(null)).toBe(false)
    expect(local.exists(wsRef(''))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
