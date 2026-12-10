import { withO2Closure } from './helpers/o2Closure'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-203 T6/T4 — uniform error bodies + task-level failureCode projection.
//
// LOCKS: (1) /call-targets missing methodRef returns the uniform
// {ok:false, code, message} body with the call-target-specific code (was a
// bare {error:string} the shared decoder could not parse); (2) plantuml
// source guards return uniform bodies; (3) WS upgrade rejections return the
// FLAT uniform body (was nested {error:{...}}); (4) getTask / listTasks
// project the failed node's RFC-145 failure code (failed-run oracle) and
// taskNodeRunsProjection surfaces the per-run code.

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  taskListItemsProjection,
  taskListSummariesProjection,
} from '../src/modules/task-execution/infrastructure/taskRouteReads'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/providerOperations'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { getTask } from './helpers/taskDetailRead'
import { taskNodeRunsProjection } from '@/modules/task-execution/application/taskRoutes/taskRouteQueries'
import { taskRouteReadsFor } from './helpers/taskRouteReads'
import { describeEachProvider } from './helpers/eachProvider'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'

async function seedFailedTask(
  db: PersistenceDb,
  failureCode: string | null,
): Promise<{ taskId: string }> {
  const workflowId = ulid()
  const taskId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: '{}',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await taskFixture(db, {
    id: taskId,
    name: 'ft',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/r',
    worktreePath: '/tmp/w',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'failed',
    failedNodeId: 'agent_x',
    errorSummary: 'no <workflow-output> envelope found in stdout',
    inputs: '{}',
    startedAt: Date.now(),
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
  // Older retry (must lose the freshest pick) + freshest failed run.
  await nodeRunFixture(db, {
    id: '01OLD' + ulid().slice(5),
    taskId,
    nodeId: 'agent_x',
    status: 'failed',
    retryIndex: 0,
    iteration: 0,
    startedAt: Date.now() - 1000,
    failureCode: null,
  })
  await nodeRunFixture(db, {
    id: '01ZZZ' + ulid().slice(5),
    taskId,
    nodeId: 'agent_x',
    status: 'failed',
    retryIndex: 1,
    iteration: 0,
    startedAt: Date.now(),
    failureCode,
  })
  return { taskId }
}

describeEachProvider('RFC-203 T4 — failureCode projection', (harness) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  test('getTask projects the freshest failed run failure code', async () => {
    const { taskId } = await seedFailedTask(db, 'envelope-missing')
    const task = await getTask(db, taskId)
    expect(task?.failureCode).toBe('envelope-missing')
  })

  test('listTasks batches the projection; non-failed tasks stay null-free', async () => {
    const { taskId } = await seedFailedTask(db, 'port-validation-failed')
    const rows = await taskListSummariesProjection(
      db,
      workflowNameExpression,
      taskMembershipSubquery,
      {},
    )
    const row = rows.find((r) => r.id === taskId)
    expect(row?.failureCode).toBe('port-validation-failed')

    const ownerRows = await taskListItemsProjection(
      {
        db,
        workflowName: workflowNameExpression,
        memberTaskIds: taskMembershipSubquery,
        owners: composeOwnerIdentityQueries(db),
      },
      {},
    )
    expect(ownerRows.find((r) => r.id === taskId)?.failureCode).toBe('port-validation-failed')
  })

  test('failed task without a coded run projects null (legacy rows)', async () => {
    const { taskId } = await seedFailedTask(db, null)
    const task = await getTask(db, taskId)
    expect(task?.failureCode ?? null).toBeNull()
  })

  test('taskNodeRunsProjection surfaces per-run failureCode', async () => {
    const { taskId } = await seedFailedTask(db, 'clarify-required')
    const res = await taskNodeRunsProjection(
      withO2Closure({
        nodeRunPrompts: composeNodeRunPromptOperations(
          createFileNodeRunPromptContent(Paths.runsDir),
        ),
        db,
        createWorkflowExecutionQueries,
        reads: taskRouteReadsFor(db, { createWorkflowExecutionQueries }),
      }),
      taskId,
    )
    const coded = res.runs.find((r) => r.failureCode === 'clarify-required')
    expect(coded).toBeDefined()
  })
})

describe('RFC-203 T6 — uniform error bodies (source locks)', () => {
  const read = (rel: string): string =>
    readFileSync(resolve(import.meta.dir, '..', ...rel.split('/')), 'utf8')

  test('call-targets missing methodRef throws the specific ValidationError', () => {
    // RFC-588: the call-targets endpoint moved to workspace-insight's task binding.
    const src = read('src/modules/workspace-insight/inbound/http/taskWorkspaceInsightRoutes.ts')
    expect(src).toContain("'call-target-method-required'")
    expect(src).not.toContain("{ error: 'methodRef query param required' }")
  })

  test('plantuml guards use DomainError, no bare {error:string} bodies', () => {
    const src = read('src/modules/system-operations/inbound/http/plantumlRoutes.ts')
    // Format-agnostic: prettier may wrap the DomainError(...) call across
    // lines, so match the code + DomainError presence separately rather than
    // a single-line literal.
    expect(src).toContain('DomainError')
    expect(src).toContain("'plantuml-source-too-large'")
    expect(src).toContain("'plantuml-source-required'")
    expect(src).not.toContain("c.json({ error: 'plantuml")
  })

  test('ws upgrade rejections use the flat uniform body', () => {
    const src = read('src/platform/websocket/server.ts')
    expect(src).toContain('ok: false')
    expect(src).not.toContain('JSON.stringify({ error: {')
    expect(src).not.toContain("new Response('upgrade-failed'")
  })
})
