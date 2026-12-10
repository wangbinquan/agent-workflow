// RFC-683 (RFC-294 S15 batch 5a) — the pure rules of the clarify answer chain's automatic dispatch, moved verbatim from
// HEAD da32c89e7's `infrastructure/clarify/autoDispatch.ts` (`mergeDurableDispatchResult`) and
// `infrastructure/clarify/service.ts` (`resolveClarifyNodeFromTaskSnapshot`), with the structural shapes of a dispatch
// result and of the task question facts the merge reads (no persistence row types).
import type { ClarifyNode } from '@agent-workflow/shared'
import type { CollaborationCommittedV1 } from './collaborationCommittedEvent'

/** One frontier rerun a question dispatch minted (the question dispatch's `DispatchedRerun`, structurally). */
export interface ClarifyDispatchedRerun {
  /** Frontier handler node the rerun was minted for. */
  targetNodeId: string
  /** The freshly minted handler rerun. */
  nodeRunId: string
  /** dispatched entry ids whose effective handler is this frontier node. */
  entryIds: string[]
}

/** What a question dispatch did (the question dispatch's `DispatchTaskQuestionsResult`, structurally). */
export interface ClarifyDispatchResult {
  /** The frontier reruns minted this call. */
  reruns: ClarifyDispatchedRerun[]
  /** EVERY entry stamped dispatched_at this call (frontier + cascade handler nodes). */
  dispatchedEntryIds: string[]
  /** Entries NOT dispatched this batch (their home serializes a different cause class first). */
  deferred: Array<{ entryId: string; homeNodeId: string; reason: string }>
}

/** The task question facts the durable merge reads (one `task_questions` row's columns, structurally). */
export type ClarifyDispatchEntryState = Readonly<{
  id: string
  defaultTargetNodeId: string | null
  overrideTargetNodeId: string | null
  dispatchedAt: number | null
}>

export function mergeDurableDispatchResult(
  local: ClarifyDispatchResult,
  durableEvents: readonly CollaborationCommittedV1[],
  entries: readonly ClarifyDispatchEntryState[],
): ClarifyDispatchResult {
  const reruns = new Map<
    string,
    { targetNodeId: string; nodeRunId: string; entryIds: Set<string> }
  >()
  const addRerun = (rerun: {
    targetNodeId: string
    nodeRunId: string
    entryIds: readonly string[]
  }) => {
    const current = reruns.get(rerun.nodeRunId) ?? {
      targetNodeId: rerun.targetNodeId,
      nodeRunId: rerun.nodeRunId,
      entryIds: new Set<string>(),
    }
    for (const id of rerun.entryIds) current.entryIds.add(id)
    reruns.set(rerun.nodeRunId, current)
  }
  for (const rerun of local.reruns) addRerun(rerun)
  const eventQuestionIds = new Set<string>()
  for (const event of durableEvents) {
    if (event.type !== 'collaboration.question-dispatch-committed.v1') continue
    for (const id of event.payload.questionIds) eventQuestionIds.add(id)
    for (const rerun of event.payload.reruns) {
      addRerun({
        targetNodeId: rerun.nodeId,
        nodeRunId: rerun.nodeRunId,
        entryIds: rerun.entryIds,
      })
    }
  }

  const entryById = new Map(entries.map((entry) => [entry.id, entry]))
  const dispatched = new Set(local.dispatchedEntryIds)
  const deferred = new Map(local.deferred.map((entry) => [entry.entryId, entry]))
  for (const id of eventQuestionIds) {
    const entry = entryById.get(id)
    if (entry?.dispatchedAt !== null && entry?.dispatchedAt !== undefined) {
      dispatched.add(id)
      deferred.delete(id)
      continue
    }
    if (entry !== undefined && !deferred.has(id)) {
      deferred.set(id, {
        entryId: id,
        homeNodeId: entry.overrideTargetNodeId ?? entry.defaultTargetNodeId ?? '',
        reason: 'durable clarify dispatch remains deferred and will be retried',
      })
    }
  }

  return {
    reruns: [...reruns.values()]
      .map((rerun) => ({ ...rerun, entryIds: [...rerun.entryIds].sort() }))
      .sort((left, right) => left.nodeRunId.localeCompare(right.nodeRunId)),
    dispatchedEntryIds: [...dispatched].sort(),
    deferred: [...deferred.values()].sort((left, right) =>
      left.entryId.localeCompare(right.entryId),
    ),
  }
}

/**
 * RFC-026: parse a task's stored workflowSnapshot JSON and pull out the clarify
 * node by id. Returns undefined when the snapshot is malformed or the id isn't
 * present (e.g. workflow was edited after task launch and the snapshot is
 * stale in a way that drops the clarify node — falls back to isolated then).
 *
 * Kept narrow on purpose: callers want `resolveClarifySessionMode` access at
 * REST-handler time WITHOUT pulling the whole definition into scope.
 */
export function resolveClarifyNodeFromTaskSnapshot(
  workflowSnapshotJson: string,
  clarifyNodeId: string,
): ClarifyNode | undefined {
  let snap: unknown
  try {
    snap = JSON.parse(workflowSnapshotJson)
  } catch {
    return undefined
  }
  const nodes = (snap as { nodes?: unknown }).nodes
  if (!Array.isArray(nodes)) return undefined
  for (const n of nodes) {
    if (typeof n !== 'object' || n === null) continue
    const rec = n as { id?: unknown; kind?: unknown }
    if (rec.kind !== 'clarify') continue
    if (rec.id !== clarifyNodeId) continue
    return n as ClarifyNode
  }
  return undefined
}
