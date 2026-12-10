// RFC-056 / RFC-123 / RFC-132 T7 — the cross-clarify short circuit. RFC-684 (RFC-294 S15 batch 5b): moved from HEAD
// 752ef5deb's `infrastructure/clarify/service.ts`; the one write transaction is the clarify round runner's
// `shortCircuit` (`application/ports/clarifyRounds.ts`), whose session members are HEAD's calls one by one, and the
// callback below is HEAD's transaction body.
import { findQuestionerNodeForCrossClarify, type WorkflowDefinition } from '@agent-workflow/shared'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import type {
  ClarifyRoundReads,
  CrossClarifyShortCircuitDependencies,
} from '../ports/clarifyRounds'

export interface DispatchCrossClarifyResult {
  /** 'short-circuit-stop' = persistent stop hit, node_run forced done.
   *  'awaiting' = needs envelope from questioner; nothing to do, the runner
   *               will create a round when the questioner emits clarify.
   *  'no-questioner' = validator missed cross-clarify-input-source-missing;
   *                    caller surfaces the failure. */
  kind: 'short-circuit-stop' | 'awaiting' | 'no-questioner'
}

/**
 * Cross-clarify dispatch policy for an EXISTING pending node_run: when the
 * questioner node's persistent stop directive is set, transition the run
 * pending → done ('cross-clarify-persistent-stop') without parking — the
 * questioner's own cascade rerun runs through STOP CLARIFYING (RFC-056 S3
 * reject persistence). Otherwise no-op ('awaiting'): the runner parks a fresh
 * round when the questioner emits <workflow-clarify>.
 *
 * The scheduler's cross-clarify branch owns the surrounding orchestration
 * (live-row idempotency, missing-questioner mint+fail, WS broadcast) and
 * delegates the short-circuit transition here — single owner of the
 * transition + reason string.
 */
export async function dispatchCrossClarifyNode(
  dependencies: CrossClarifyShortCircuitDependencies,
  args: {
    taskId: string
    crossClarifyNodeId: string
    /** node_runs.id being dispatched (must exist, typically 'pending'). */
    nodeRunId: string
    definition: WorkflowDefinition
    /** 显式执行上下文；缺席时按环境上下文取（与围栏 `fenceTaskWrite` 同规则）。 */
    executionContext?: TaskExecutionContextRef
  },
): Promise<DispatchCrossClarifyResult> {
  const questionerNodeId = findQuestionerNodeForCrossClarify(
    args.definition,
    args.crossClarifyNodeId,
  )
  if (questionerNodeId === undefined) {
    return { kind: 'no-questioner' }
  }
  const stopped = await resolveCrossNodeStopped(dependencies.reads, args.taskId, questionerNodeId)
  if (stopped) {
    const now = Date.now()
    // RFC-359 W7：与合一前的 `setNodeRunStatus`（同步 `withOwnedTaskTx`，bun:sqlite 独有）
    // 逐条同判据——同一条围栏（显式上下文 > 环境上下文 > 无主）+ 同一个事务内 CAS，
    // 只是跑在两引擎共用的写事务上。
    await dependencies.transactions.shortCircuit(async (session) => {
      await session.fence({
        taskId: args.taskId,
        ...(args.executionContext === undefined ? {} : { context: args.executionContext }),
        now,
      })
      await session.setNodeRunStatus({
        nodeRunId: args.nodeRunId,
        to: 'done',
        allowedFrom: ['pending'],
        reason: 'cross-clarify-persistent-stop',
        extra: {
          identity: {
            finishedAt: now,
          },
        },
      })
    })
    return { kind: 'short-circuit-stop' }
  }
  return { kind: 'awaiting' }
}

/**
 * RFC-056 + RFC-123 + RFC-132 T7: should the cross-clarify NODE short-circuit
 * to done? The questioner node's node-level clarify directive
 * (`task_node_clarify_directives`) is the SINGLE source of truth. Both the
 * answer-stop path (sealRoundQuestions → setNodeClarifyDirective on the
 * questioner node) and the canvas toggle write it, so node last-write-wins
 * subsumes the old RFC-123 recency gate: a stale 'continue' followed by a
 * later answer-stop resolves to 'stop' (stopped); a toggle 'continue' after a
 * stop re-enables the questioner. No row or 'continue' ⇒ not stopped.
 */
export async function resolveCrossNodeStopped(
  reads: Pick<ClarifyRoundReads, 'questionerDirective'>,
  taskId: string,
  questionerNodeId: string,
): Promise<boolean> {
  const row = await reads.questionerDirective(taskId, questionerNodeId)
  return row?.directive === 'stop'
}
