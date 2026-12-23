// RFC-734 step 7a — the repository preparation writes the status of its own row (`__repo_prep__`) through the session's
// node-run writer, which its composition hands over. Until then four calls went to a second copy of that writer. A
// preparation that fails is in `rfc733-preparation-failure-keeps-status.test.ts`; here are the two other ways to end early.
// Only source-text checks looked at the first one (`rfc287-t13-deferred-prep` F1 / F4): the preparation succeeds, but the
// task has left meanwhile, so the folder is given back and the row must not stay `running`.
// A session that is paused or closed (the database is exchanged) interrupts like a daemon that stops. The branch for a clone
// that worked knew the stopping daemon alone and wrote `canceled`, which no retry accepts (`repo-prep-not-retryable`): the
// task could only be deleted and started again.
import {
  DAEMON_SHUTDOWN_ABORT_REASON,
  PROVIDER_SESSION_CLOSE_ABORT_REASON,
  PROVIDER_SESSION_PAUSE_ABORT_REASON,
  REPO_PREP_NODE_ID,
  TASK_STATUS,
  type TaskStatus,
} from '@agent-workflow/shared'
import { expect, test } from 'bun:test'

import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import type { NodeRunLifecyclePersistence } from '@/modules/task-execution/application/ports/nodeRunLifecyclePersistence'
import type { MaterializedSpace } from '@/modules/task-execution/application/ports/preparedWorkspace'
import { createDeferredRepositoryPreparationMechanics } from '@/modules/task-execution/infrastructure/deferredRepositoryPreparation'
import { DrizzleNodeRunLifecyclePersistence } from '@/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import { describeEachProvider } from './helpers/eachProvider'
import {
  patchTaskFixture,
  readNodeRunFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { withLocalRepositoryPreparation } from './helpers/sourceControlTaskPorts'
import { taskStatusWriter } from './helpers/taskStatusWriter'

const TASK = '01JR734PREPARATIONROW00000'
const WORKFLOW = '01JR734WORKFLOW00000000000'

describeEachProvider('RFC-734 the preparation row when the preparation ends early', (harness) => {
  /** Prepares a pending task; `meanwhile` stands for the clone and what happens to the task during it. */
  async function prepare(
    meanwhile: (drive: AbortController) => Promise<'prepared' | 'failed'>,
  ): Promise<unknown> {
    const { db } = harness
    await workflowFixture(db, {
      id: WORKFLOW,
      name: 'rfc734',
      definition: '{}',
      createdAt: 1,
      updatedAt: 1,
    })
    await taskFixture(db, {
      id: TASK,
      workflowId: WORKFLOW,
      workflowSnapshot: { $schema_version: 3, nodes: [], edges: [] },
      repoPath: '',
      cachedRepoId: '01JR734MIRROR0000000000000',
      worktreePath: '',
      baseBranch: 'main',
      branch: '',
      status: 'pending',
      inputs: {},
      startedAt: 1,
    })
    const writer = new DrizzleNodeRunLifecyclePersistence(db)
    const writes: string[] = []
    const nodeRuns: Pick<NodeRunLifecyclePersistence, 'set'> = {
      async set(write) {
        const moved = await writer.set(write)
        // The statuses the write may start from, not only the one it found: a wider list would revive a row somebody ended.
        writes.push(`${write.reason}: ${write.allowedFrom.join('|')} -> ${moved.to}`)
        return moved
      },
    }
    const drive = new AbortController()
    const binding = composeRepositoryPreparation(
      withLocalRepositoryPreparation({ db, appHome: '/rfc734/unused-app-home' }),
    )
    const space = { earlyError: null, repos: [], worktreePath: '/rfc734/prepared' }
    const givenBack: unknown[] = []
    const outcome = await createDeferredRepositoryPreparationMechanics({
      deps: {
        db,
        createWorkflowExecutionQueries,
        runtimeLifecycle: taskStatusWriter(db),
        nodeRuns,
        loadFrozenSpaceLayout: async () => {
          throw new Error('rfc734-no-frozen-layout')
        },
        repositoryPreparation: {
          ...binding,
          legacy: {
            ...binding.legacy,
            async prepare() {
              if ((await meanwhile(drive)) === 'failed') throw new Error('rfc734-clone-stopped')
              return space as unknown as MaterializedSpace
            },
            async cleanup(prepared) {
              givenBack.push(prepared)
              return { complete: true, failures: [] } as never
            },
          },
        },
      },
    }).prepare({
      descriptor: {
        taskId: TASK,
        workflowId: WORKFLOW,
        taskName: 'rfc734',
        source: { kind: 'cached-repo', cachedRepoId: '01JR734MIRROR0000000000000' },
        workingBranch: null,
        requestedRef: null,
        spaceKind: 'remote',
        gitCommitIdentity: null,
        hasPriorAttempt: false,
      },
      context: { signal: drive.signal } as never,
    } as never)
    const task = (await readTaskFixtures(db, { id: TASK }))[0]!
    const rows = await readNodeRunFixtures(db, { taskId: TASK })
    return {
      outcome: outcome.kind,
      writes,
      task: [task.status, task.worktreePath],
      rows: rows.map((row) => [row.nodeId, row.status, typeof row.finishedAt]),
      givenBack: givenBack.map((prepared) => prepared === space),
    }
  }

  for (const status of TASK_STATUS.filter((value): value is TaskStatus => value !== 'pending')) {
    const row = status === 'interrupted' ? 'interrupted' : 'canceled'
    test(`the task became ${status} during a clone that worked: the folder goes back, the row ends ${row}`, async () => {
      expect(
        await prepare(async () => {
          expect(await patchTaskFixture(harness.db, { id: TASK }, { status })).toBe(1)
          return 'prepared'
        }),
      ).toEqual({
        outcome: 'terminal-won',
        writes: [
          'repo-prep-start: pending -> running',
          `repo-prep-task-left-window: running -> ${row}`,
        ],
        task: [status, ''],
        rows: [[REPO_PREP_NODE_ID, row, 'number']],
        givenBack: [true],
      })
    })
  }

  for (const [who, reason, row] of [
    ['the user cancels', 'task-canceled', 'canceled'],
    ['the daemon stops', DAEMON_SHUTDOWN_ABORT_REASON, 'interrupted'],
    ['the session is paused', PROVIDER_SESSION_PAUSE_ABORT_REASON, 'interrupted'],
    ['the session is closed', PROVIDER_SESSION_CLOSE_ABORT_REASON, 'interrupted'],
  ] as const) {
    test(`${who} during a clone that worked: the row ends ${row}, the task's status is not touched`, async () => {
      expect(
        await prepare(async (drive) => {
          drive.abort(reason)
          return 'prepared'
        }),
      ).toEqual({
        outcome: 'terminal-won',
        writes: [
          'repo-prep-start: pending -> running',
          `repo-prep-task-left-window: running -> ${row}`,
        ],
        task: ['pending', ''],
        rows: [[REPO_PREP_NODE_ID, row, 'number']],
        givenBack: [true],
      })
    })

    test(`${who} and the clone stops with an error: the row ends ${row}, the task's status is not touched`, async () => {
      expect(
        await prepare(async (drive) => {
          drive.abort(reason)
          return 'failed'
        }),
      ).toEqual({
        outcome: 'terminal-won',
        writes: [
          'repo-prep-start: pending -> running',
          `${row === 'canceled' ? 'repo-prep-canceled' : 'repo-prep-daemon-shutdown'}: running -> ${row}`,
        ],
        task: ['pending', ''],
        rows: [[REPO_PREP_NODE_ID, row, 'number']],
        givenBack: [],
      })
    })
  }
})
