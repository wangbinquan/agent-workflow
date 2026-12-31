// RFC-056 follow-up — 2026-05-22 UI bug "21 pending cross_clarify_6c910f"
//
// Root cause:
//   1. taskDagGraph.buildScopeUpstreams skipped `questioner.__clarify__ →
//      cross-clarify.questions` as a "channel edge" — this is correct for
//      RFC-023 clarify targets but WRONG for RFC-056 cross-clarify
//      targets. Without the upstream dep, cross-clarify was a no-upstream
//      leaf, always "ready", picked up every scheduler tick.
//   2. scheduler.runOneNode's `case 'clarify-cross-agent'` eagerly
//      `insertNodeRun(pending)` on every dispatch without checking if a
//      live row already exists. Combined with (1), every tick minted a
//      fresh orphan pending row.
//
// LOCKS:
//   1. After a scheduler dispatch that finds NO live row + NO persistent
//      stop, the scheduler does NOT mint a new pending cross-clarify row
//      — the runner's createClarifyRound owns row creation.
//   2. If a live pending or awaiting_human row already exists, scheduler
//      dispatch is a no-op (no second row minted).
//   3. Persistent-stop short-circuit still works: when prior directive=
//      'stop' exists, scheduler does mint a row and marks it done so the
//      cascade reset can advance past the cross-clarify node.
//   4. buildScopeUpstreams KEEPS questioner→cross-clarify edge as a
//      dataflow dep so the cross-clarify node isn't dispatched until its
//      questioner reaches done.
//
// If any of these go red the runaway pending-row accumulation bug is
// resurfacing — investigate before relaxing.

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { WorkflowDefinition } from '@agent-workflow/shared'

import type { CrossClarifyNodeExecutionPorts } from '@/modules/task-execution/application/ports/humanGateNodeExecution'
import type { NodeStepRequest } from '@/modules/task-execution/domain/nodeExecution'
import { runCrossClarifyNode } from '@/modules/task-execution/engine/node/clarify-cross-agent/runCrossClarifyNode'
import { createNodeRunQueries } from '@/modules/task-execution/infrastructure/nodeRunQueries'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'

function defaultDef(): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [{ kind: 'text', key: 'topic', label: 'topic', required: true }],
    nodes: [
      { id: 'in1', kind: 'input', inputKey: 'topic' },
      { id: 'designer', kind: 'agent-single', agentName: 'designer' },
      { id: 'questioner', kind: 'agent-single', agentName: 'questioner' },
      { id: 'cross1', kind: 'clarify-cross-agent' },
    ],
    edges: [
      {
        id: 'e_in_d',
        source: { nodeId: 'in1', portName: 'topic' },
        target: { nodeId: 'designer', portName: 'topic' },
      },
      {
        id: 'e_d_q',
        source: { nodeId: 'designer', portName: 'design' },
        target: { nodeId: 'questioner', portName: 'design' },
      },
      // RFC-056 channel edges
      {
        id: 'e_q_cross',
        source: { nodeId: 'questioner', portName: '__clarify__' },
        target: { nodeId: 'cross1', portName: 'questions' },
      },
      {
        id: 'e_cross_to_q',
        source: { nodeId: 'cross1', portName: 'to_questioner' },
        target: { nodeId: 'questioner', portName: '__clarify_response__' },
      },
      {
        id: 'e_cross_to_d',
        source: { nodeId: 'cross1', portName: 'to_designer' },
        target: { nodeId: 'designer', portName: '__external_feedback__' },
      },
    ],
    outputs: [],
  }
}

async function seedTaskAndWorkflow(db: PersistenceDb): Promise<string> {
  const wfId = ulid()
  const def = defaultDef()
  await workflowFixture(db, {
    id: wfId,
    name: 'wf',
    description: '',
    definition: JSON.stringify(def),
    version: 1,
    schemaVersion: 4,
  })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId: wfId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/runaway',
    worktreePath: '/tmp/runaway',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return taskId
}

describeEachProvider('RFC-056 scheduler — no runaway pending cross-clarify rows', (harness) => {
  test('buildScopeUpstreams treats questioner→cross.questions as a dataflow dep (NOT skipped as channel edge)', async () => {
    // Source-text lock on the DAG graph decision: the predicate that
    // skips RFC-023's `__clarify__ →` channel edges MUST gate on the
    // target node kind being 'clarify' (RFC-023). For cross-clarify
    // targets the edge is a legitimate dataflow dependency that lets the
    // scheduler wait for the questioner before activating cross.
    const { readFileSync } = await import('node:fs')
    const DAG_GRAPH_TS = resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      // RFC-408: the DAG structural graph moved to engine/scope/.
      'engine',
      'scope',
      'dagGraph.ts',
    )
    const src = readFileSync(DAG_GRAPH_TS, 'utf-8')
    // We don't try to lex the full predicate — just lock that the
    // 'clarify-cross-agent' kind is referenced in close proximity to
    // the `__clarify__` skip rule, so any refactor that drops this
    // condition trips the test.
    const buildIdx = src.indexOf('function buildScopeUpstreams')
    expect(buildIdx).toBeGreaterThan(-1)
    const body = src.slice(buildIdx, buildIdx + 3000)
    // RFC-147 → RFC-354 D6/D7: the inline predicate moved to the port table's
    // projection — anchor both hops so neither silently regresses:
    // buildScopeUpstreams consults channelEdgeDataflowSkip, and the port table
    // marks __clarify__ as `dataflow: 'always'` (a questioner → cross gate edge
    // is a real dependency; so is asker → clarify gate since the gate became a
    // row-backed node — the behavior grid lives in
    // rfc147-system-channel-ports.test.ts).
    expect(body).toContain('channelEdgeDataflowSkip(')
    const portTableSrc = readFileSync(
      resolve(import.meta.dir, '..', '..', 'shared', 'src', 'nodePorts.ts'),
      'utf-8',
    )
    expect(portTableSrc).toMatch(
      /name:\s*CLARIFY_SOURCE_PORT_NAME,\s*channel:\s*\{[^}]*dataflow:\s*'always'/,
    )
  })

  test('CrossClarifyNodeExecutor mechanics are idempotent: NO new pending row when a live row already exists', async () => {
    const db = harness.db
    const taskId = await seedTaskAndWorkflow(db)
    // Seed a pre-existing pending cross-clarify row (simulating the
    // runner having created one via createClarifyRound on a
    // prior questioner emit).
    const preId = ulid()
    const { nodeRuns } = tablesOf(db)
    await nodeRunFixture(db, {
      id: preId,
      taskId,
      nodeId: 'cross1',
      status: 'pending',
      retryIndex: 0,
      iteration: 0,
    })

    // Read the purpose-specific mechanics. We don't drive the full scheduler
    // here (would require a full mock opencode harness). Instead we lock
    // the source-text rule that the new code reads existing rows + skips
    // insertion when a live row is found — equivalent to the per-tick
    // idempotency guard the bug needed.
    const { readFileSync } = await import('node:fs')
    const NODE_MECHANICS_TS = resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      'engine',
      'node',
      'clarify-cross-agent',
      'runCrossClarifyNode.ts',
    )
    const src = readFileSync(NODE_MECHANICS_TS, 'utf-8')
    const branchIdx = src.indexOf('export async function runCrossClarifyNode(')
    expect(branchIdx).toBeGreaterThan(-1)
    // Window sized for the branch body; RFC-098 WP-10 widened it (the two
    // guard mints now go through the multi-line mintNodeRun factory call).
    // RFC-217 跟修（797f8d24）在 stopped 分支插入了裁决处理，窗口随之放宽。
    const body = src.slice(branchIdx, branchIdx + 7000)
    // Three locks: live-row probe, persistent-stop fallback, and the
    // common path explicitly returning without minting a row.
    expect(body).toContain('cross-clarify-live-row-exists')
    // RFC-482: the persistent-stop fallback reads Task Execution's own directive persistence.
    expect(body).toContain('ports.clarifyDirectives.get(')
    expect(body).toContain('ports.inspectCrossClarify({')
    expect(body).toContain('// Common path: no live row, no persistent stop')

    // Pre-existing row still in DB unchanged.
    const after = await db.select().from(nodeRuns).where(eq(nodeRuns.id, preId))
    expect(after.length).toBe(1)
    expect(after[0]?.status).toBe('pending')
  })

  // Every body of a wrapper has a gate of its own. Taken for the one that is settled here, a gate that waits in an earlier
  // body leaves this one without a row for good, and with it the task.
  test('a live row counts only for the gate in its own body', async () => {
    const db = harness.db
    const taskId = await seedTaskAndWorkflow(db)
    const [before, now] = [ulid(), ulid()]
    for (const id of [before, now])
      await nodeRunFixture(db, { id, taskId, nodeId: 'box', status: 'running' })
    await nodeRunFixture(db, {
      id: ulid(),
      taskId,
      nodeId: 'cross1',
      containerRunId: before,
      status: 'awaiting_human',
    })
    const definition = defaultDef()
    const outcomeIn = async (containerRunId: string) =>
      (
        await runCrossClarifyNode(
          {
            taskId,
            definition,
            rows: createNodeRunQueries(db),
            clarifyDirectives: { get: async () => 'continue' },
            settleIdleClarify: async () => ({ kind: 'ok', summary: '', message: 'settled' }),
          } as unknown as CrossClarifyNodeExecutionPorts,
          {
            node: definition.nodes.find(({ id }) => id === 'cross1'),
            containerRunId,
            iteration: 0,
          } as NodeStepRequest<'clarify-cross-agent'>,
        )
      ).message
    expect([await outcomeIn(before), await outcomeIn(now)]).toEqual([
      'cross-clarify-live-row-exists',
      'settled',
    ])
  })

  test('scheduler does NOT pre-create pending cross-clarify rows on the common path (deferred to runner createClarifyRound)', async () => {
    // Direct assertion: after seeding a task with cross-clarify topology
    // but BEFORE any dispatch, the DB has zero cross-clarify node_runs.
    // The runner is the only path that should mint rows for cross-clarify
    // (via createClarifyRound when questioner emits clarify).
    const db = harness.db
    const taskId = await seedTaskAndWorkflow(db)
    const { nodeRuns } = tablesOf(db)
    const rows = await db
      .select()
      .from(nodeRuns)
      .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, 'cross1')))
    expect(rows.length).toBe(0)
    // The fix's comment block in scheduler.ts pins this contract.
    const { readFileSync } = await import('node:fs')
    const NODE_MECHANICS_TS = resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      'engine',
      'node',
      'clarify-cross-agent',
      'runCrossClarifyNode.ts',
    )
    const src = readFileSync(NODE_MECHANICS_TS, 'utf-8')
    expect(src).toContain('runner will create the node_run')
    expect(src).toContain('common case (no stop, has questioner), do NOTHING')
  })
})
