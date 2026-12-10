// RFC-056 / RFC-128 / RFC-354 — the designer rerun readiness over the cross-clarify siblings (cross multi-source
// aggregation). RFC-684 (RFC-294 S15 batch 5b): moved from HEAD 752ef5deb's `infrastructure/clarify/service.ts`; the
// latest round of each sibling is read through the clarify round read port's projection (one sibling after another,
// HEAD's order: HEAD's loop never exits early, so reading every sibling before judging sends the same statements as
// judging while reading), the judgement is the domain rule (`domain/clarifyDesignerRerunReadiness.ts`).
import {
  findCrossClarifyNodesPointingToDesigner,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import {
  judgeDesignerRerunReadiness,
  type DesignerReadinessSibling,
  type DesignerRerunReadiness,
} from '../../domain/clarifyDesignerRerunReadiness'
import type { ClarifyRoundReads } from '../ports/clarifyRounds'

export interface EvaluateDesignerRerunReadinessArgs {
  taskId: string
  designerNodeId: string
  definition: WorkflowDefinition
  /** Limit the readiness scan to a specific loop iteration. Non-loop = 0. */
  loopIter: number
  /** RFC-354 — the frame the rounds live in; undefined = not frame-scoped (legacy callers). */
  containerRunId?: string | null
  /**
   * RFC-128 P3 — origin node-run ids (= the round's intermediary run id, which
   * equals task_questions.origin_node_run_id) of the designer questions being
   * DISPATCHED right now. A per-question dispatch explicitly dispatches the
   * SEALED questions of these sources even while their round is still
   * awaiting_human (a partial seal), so a sibling whose latest round is one of
   * these is NOT counted as "pending". Other awaiting_human siblings still
   * gate the dispatch (golden lock: rfc120 H3/H2). Empty / omitted on the
   * immediate-submit path → byte-for-byte the pre-RFC-128 readiness.
   */
  dispatchedOrigins?: ReadonlySet<string>
}

/**
 * Determine whether `designerNodeId` is ready to rerun based on the latest
 * round (per cross-clarify NodeId, scoped to `loopIter`) of every sibling
 * cross-clarify node whose `to_designer` edge targets it.
 */
export async function evaluateDesignerRerunReadiness(
  reads: Pick<ClarifyRoundReads, 'latestCrossRound'>,
  args: EvaluateDesignerRerunReadinessArgs,
): Promise<DesignerRerunReadiness> {
  const siblingNodeIds = findCrossClarifyNodesPointingToDesigner(
    args.definition,
    args.designerNodeId,
  )
  // RFC-162 (correlation-readiness barrier reframe): a handler node with NO
  // cross-clarify to_designer sibling has NOTHING to correlate — immediately
  // READY (the reassign-added upstream/downstream reviser case). The N:1
  // barrier below still applies to GENUINE graph designers.
  if (siblingNodeIds.length === 0) {
    return { ready: true, sources: [], pendingCrossClarifyNodeIds: [] }
  }

  const siblings: DesignerReadinessSibling[] = []
  for (const nodeId of siblingNodeIds) {
    // Latest round for this (nodeId, loop_iter).
    const latest = await reads.latestCrossRound({
      taskId: args.taskId,
      intermediaryNodeId: nodeId,
      loopIter: args.loopIter,
      ...(args.containerRunId === undefined ? {} : { containerRunId: args.containerRunId }),
    })
    siblings.push({ nodeId, latest })
  }
  return judgeDesignerRerunReadiness(siblings, args.dispatchedOrigins)
}
