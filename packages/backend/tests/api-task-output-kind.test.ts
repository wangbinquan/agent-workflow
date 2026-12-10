import { withO2Closure } from './helpers/o2Closure'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-072 — locks the REST projection of node_run_outputs.kind into the
// wire-level `kind` field on NodeRunOutput (taskNodeRunsProjection). The Outputs tab
// reads `kind` to decide whether a port is a downloadable file. Covers:
//   - persisted kind string surfaces verbatim,
//   - NULL column (legacy row / undeclared kind) surfaces as null,
//   - value (content) is unchanged alongside kind.

import {
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { loadTaskProjection } from '@/modules/task-execution/infrastructure/taskRouteReads'
import { taskNodeRunsProjection } from '@/modules/task-execution/application/taskRoutes/taskRouteQueries'
import { taskRouteReadsFor } from './helpers/taskRouteReads'
import { beforeEach, expect, test } from 'bun:test'
import { ulid } from 'ulid'
import { taskExecutionKind } from '@agent-workflow/shared'
import { CODE_ROUND_NODE_ID } from '@/modules/task-execution/domain/codeRoundHistory'
import { synthesizeCodeRoundSnapshot } from './helpers/codeRoundHistory'
import { getExecutionOutcome } from '@/modules/task-execution/infrastructure/executionOutcome'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { describeEachProvider } from './helpers/eachProvider'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

async function seedTaskAndWorkflow(db: PersistenceDb): Promise<{ taskId: string }> {
  const wfId = ulid()
  await workflowFixture(db, {
    id: wfId,
    name: 'wf',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId: wfId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/wt',
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: 'agent-workflow/' + taskId,
    baseCommit: null,
    status: 'pending',
    inputs: '{}',
    startedAt: Date.now(),
    // Materialize precisely the values the old SQLite 0210 trigger produced.
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
  return { taskId }
}

async function seedRun(db: PersistenceDb, taskId: string, nodeId = 'n'): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, { id, taskId, nodeId, status: 'done', startedAt: Date.now() })
  return id
}

describeEachProvider('RFC-072 — taskNodeRunsProjection surfaces output kind', (harness) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = harness.db
  })

  test('persisted kind string surfaces verbatim; content unchanged', async () => {
    const { taskId } = await seedTaskAndWorkflow(db)
    const runId = await seedRun(db, taskId)
    await nodeRunOutputFixture(db, {
      nodeRunId: runId,
      portName: 'doc',
      content: 'out/report.md',
      kind: 'markdown_file',
    })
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
    const out = res.outputs.find((o) => o.port === 'doc')
    expect(out).toBeDefined()
    expect(out?.kind).toBe('markdown_file')
    expect(out?.value).toBe('out/report.md')
  })

  test('NULL kind (legacy / undeclared) surfaces as null', async () => {
    const { taskId } = await seedTaskAndWorkflow(db)
    const runId = await seedRun(db, taskId)
    await nodeRunOutputFixture(db, {
      nodeRunId: runId,
      portName: 'summary',
      content: 'all good',
      kind: null,
    })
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
    expect(res.outputs.find((o) => o.port === 'summary')?.kind).toBeNull()
  })

  test('RFC-395 II-pre: historical code-round rows retain their task, node and outcome projections', async () => {
    const { taskId } = await seedTaskAndWorkflow(db)
    const codeRoundId = ulid()
    await patchTaskFixture(
      db,
      { id: taskId },
      {
        status: 'done',
        finishedAt: Date.now(),
        codeRoundId,
        workflowSnapshot: synthesizeCodeRoundSnapshot({
          capability: 'mr-review',
          roundSeq: 1,
          title: 'Historical review',
        }),
      },
    )
    const runId = await seedRun(db, taskId, CODE_ROUND_NODE_ID)
    await nodeRunOutputFixture(db, {
      nodeRunId: runId,
      portName: 'round_summary',
      content: 'historical result',
      kind: 'string',
    })

    const task = await loadTaskProjection({ db: db, createWorkflowExecutionQueries }, taskId)
    expect(task?.codeRoundId).toBe(codeRoundId)
    expect(taskExecutionKind(task!)).toBe('code-round')
    const projection = await taskNodeRunsProjection(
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
    expect(projection.runs.map((run) => run.nodeId)).toEqual([CODE_ROUND_NODE_ID])
    expect(projection.outputs).toEqual([
      {
        nodeRunId: runId,
        port: 'round_summary',
        value: 'historical result',
        kind: 'string',
      },
    ])
    const outcome = await getExecutionOutcome(db, taskId)
    expect(outcome.status).toBe('done')
    expect(outcome.outputs).toEqual({
      round_summary: { content: 'historical result', kind: 'string' },
    })
    expect(outcome.warnings).toEqual([])
  })
})
