// RFC-684 (RFC-294 S15 batch 5b) — the designer rerun readiness rule, moved from HEAD 752ef5deb's
// `infrastructure/clarify/service.ts` (`evaluateDesignerRerunReadiness`'s judgement; the reads of each sibling's latest
// round stay in the use case, `application/clarify/designerReadiness.ts`). Pure: no I/O.
import type {
  ClarifyAnswer,
  ClarifyDirective,
  ClarifyQuestion,
  ClarifyRoundStatus,
} from '@agent-workflow/shared'

export interface DesignerRerunReadinessSource {
  sessionId: string
  crossClarifyNodeId: string
  sourceQuestionerNodeId: string
  iteration: number
  questions: ClarifyQuestion[]
  answers: ClarifyAnswer[]
}

export interface DesignerRerunReadiness {
  ready: boolean
  /** When ready=true, the directive='continue' sources that should feed the
   *  designer's External Feedback. directive='stop' / abandoned siblings are
   *  not included here even though they count toward "resolved". */
  sources: DesignerRerunReadinessSource[]
  /** When ready=false, the cross-clarify NodeIds still in awaiting_human. */
  pendingCrossClarifyNodeIds: string[]
}

/** The latest round's fields the rule reads (the round projection's DTO satisfies it). */
export type DesignerReadinessRound = Readonly<{
  id: string
  askingNodeId: string
  intermediaryNodeRunId: string
  iteration: number
  status: ClarifyRoundStatus
  directive: ClarifyDirective | null
  designerRunTriggeredAt: number | null
  questions: ClarifyQuestion[]
  answers?: ClarifyAnswer[]
}>

/** One sibling cross-clarify node with its latest round in the scanned scope (undefined: no round yet). */
export type DesignerReadinessSibling = Readonly<{
  nodeId: string
  latest: DesignerReadinessRound | undefined
}>

/**
 * Readiness rule (HEAD's loop body, verbatim):
 *   ready ⟺ every sibling's latest round in this loop_iter has
 *           status ∈ {answered, abandoned}.
 *
 * Sources for the rerun:
 *   {latest where directive='continue' AND status='answered'}.
 *   directive='stop' / status='abandoned' siblings count as resolved but do
 *   NOT feed External Feedback.
 */
export function judgeDesignerRerunReadiness(
  siblings: readonly DesignerReadinessSibling[],
  dispatchedOrigins?: ReadonlySet<string>,
): DesignerRerunReadiness {
  const sources: DesignerRerunReadinessSource[] = []
  const pending: string[] = []
  for (const { nodeId, latest } of siblings) {
    if (latest === undefined) {
      pending.push(nodeId)
      continue
    }
    if (latest.status === 'awaiting_human') {
      // RFC-128 P3: a per-question dispatch explicitly dispatches THIS
      // source's sealed questions even though its round is still
      // awaiting_human (a partial seal) — not pending. Other awaiting_human
      // siblings still gate (golden lock H3/H2).
      if (dispatchedOrigins?.has(latest.intermediaryNodeRunId)) continue
      pending.push(nodeId)
      continue
    }
    // Already-consumed rounds (designerRunTriggeredAt set) do not feed again —
    // they were part of a prior batch. Skip them as "resolved" so we don't
    // re-trigger off a stale row when a single new sibling just submitted.
    if (latest.designerRunTriggeredAt !== null) {
      continue
    }
    if (latest.status === 'answered' && latest.directive === 'continue') {
      sources.push({
        sessionId: latest.id,
        crossClarifyNodeId: nodeId,
        sourceQuestionerNodeId: latest.askingNodeId,
        iteration: latest.iteration,
        questions: latest.questions,
        answers: latest.answers ?? [],
      })
    }
    // 'answered'+'stop' / 'abandoned' → resolved, no source contribution.
  }
  return {
    ready: pending.length === 0,
    sources,
    pendingCrossClarifyNodeIds: pending,
  }
}
