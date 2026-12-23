// RFC-733 design gate, finding 1 — a repository preparation that fails writes `failed` on its task only while the task is
// still `pending`. Meanwhile the task may have been canceled, resumed elsewhere or finished; that result stays, and it gets
// no preparation error. Before this file, letting the write through (`canceled` allowed, or the terminal gate off, or any
// live status added next to `pending`) left all 206 cases of the 13 status suites green: the cancellation cases of
// `rfc287-t13-deferred-prep` abort the preparation, so they never reach this write.
//
// The mechanics take the status writer as an argument (RFC-733 step 4), so the case puts the other change exactly in front
// of the write: after the preparation has failed, before the real writer is asked.
import { TASK_STATUS, REPO_PREP_NODE_ID, type TaskStatus } from '@agent-workflow/shared'
import { expect, test } from 'bun:test'

import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import type { TaskRuntimeLifecyclePersistence } from '@/modules/task-execution/application/ports/taskRuntimeLifecyclePersistence'
import { DrizzleNodeRunLifecyclePersistence } from '@/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import { describeEachProvider } from './helpers/eachProvider'
import {
  patchTaskFixture,
  readNodeRunFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { rfc725ReclaimMechanics } from './helpers/rfc725OperationsDriver'
import { taskStatusWriter } from './helpers/taskStatusWriter'

const TASK = '01JR733PREPARATIONKEEPS000'
const WORKFLOW = '01JR733WORKFLOW00000000000'

describeEachProvider(
  'RFC-733 a failed repository preparation and the task it is for',
  (harness) => {
    /** Prepares a pending task with a binding that refuses, and runs `meanwhile` right before the task's status is written. */
    async function failPreparation(meanwhile: () => Promise<void>) {
      const { db } = harness
      await workflowFixture(db, {
        id: WORKFLOW,
        name: 'rfc733',
        definition: '{}',
        createdAt: 1,
        updatedAt: 1,
      })
      await taskFixture(db, {
        id: TASK,
        workflowId: WORKFLOW,
        workflowSnapshot: { $schema_version: 3, nodes: [], edges: [] },
        repoPath: '',
        cachedRepoId: '01JR733MIRROR0000000000000',
        worktreePath: '',
        baseBranch: 'main',
        branch: '',
        status: 'pending',
        inputs: {},
        startedAt: 1,
      })
      const writes: string[] = []
      const writer = taskStatusWriter(db)
      const runtimeLifecycle: Pick<TaskRuntimeLifecyclePersistence, 'trySet'> = {
        async trySet(write) {
          await meanwhile()
          const landed = await writer.trySet(write)
          writes.push(`${write.reason}: ${landed ? 'written' : 'refused'}`)
          return landed
        },
      }
      const outcome = await rfc725ReclaimMechanics({
        db,
        appHome: '/rfc733/unused-app-home',
        deps: {
          db,
          createWorkflowExecutionQueries,
          runtimeLifecycle,
          nodeRuns: new DrizzleNodeRunLifecyclePersistence(db),
          loadFrozenSpaceLayout: async () => {
            throw new Error('rfc733-no-frozen-layout')
          },
        },
      }).prepare({
        descriptor: {
          taskId: TASK,
          workflowId: WORKFLOW,
          taskName: 'rfc733',
          source: { kind: 'cached-repo', cachedRepoId: '01JR733MIRROR0000000000000' },
          workingBranch: null,
          requestedRef: null,
          spaceKind: 'remote',
          gitCommitIdentity: null,
          hasPriorAttempt: false,
        },
        context: { signal: new AbortController().signal } as never,
      } as never)
      const task = (await readTaskFixtures(db, { id: TASK }))[0]!
      const runs = await readNodeRunFixtures(db, { taskId: TASK })
      return {
        outcome: outcome.kind,
        writes,
        task: {
          status: task.status,
          finishedAt: task.finishedAt,
          errorSummary: task.errorSummary,
          errorMessage: task.errorMessage,
        },
        preparation: runs.map((run) => [run.nodeId, run.status, run.errorMessage]),
      }
    }

    test('a task that is still pending fails with the text of the preparation', async () => {
      const result = await failPreparation(async () => {})
      expect(result).toEqual({
        outcome: 'terminal-won',
        writes: ['repo-prep-failed: written'],
        task: {
          status: 'failed',
          finishedAt: expect.any(Number) as never,
          errorSummary: expect.stringContaining('repo preparation failed: ') as never,
          errorMessage: expect.stringContaining('rfc725-preparation-refused') as never,
        },
        preparation: [
          [REPO_PREP_NODE_ID, 'failed', expect.stringContaining('rfc725-preparation-refused')],
        ],
      })
    })

    for (const status of TASK_STATUS.filter((value): value is TaskStatus => value !== 'pending'))
      test(`a task that became ${status} meanwhile stays as it is`, async () => {
        const now = { status, finishedAt: 111, errorSummary: `summary of ${status}` }
        const result = await failPreparation(async () => {
          expect(await patchTaskFixture(harness.db, { id: TASK }, now)).toBe(1)
        })
        expect(result).toEqual({
          outcome: 'terminal-won',
          writes: ['repo-prep-failed: refused'],
          task: { ...now, errorMessage: null },
          preparation: [
            [REPO_PREP_NODE_ID, 'failed', expect.stringContaining('rfc725-preparation-refused')],
          ],
        })
      })
  },
)
