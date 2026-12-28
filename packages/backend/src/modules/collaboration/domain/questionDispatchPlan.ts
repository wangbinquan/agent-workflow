// RFC-689 (RFC-294 S15 batch 7b) — the question dispatch's pure rules, moved verbatim from HEAD fdde7a191's
// `infrastructure/taskQuestionDispatch.ts`: the request payload and the receipt of a decision, the frozen snapshot's
// parse, an entry's effective target and (RFC-127 借壳) home, the per-origin shard helpers, the upstream frontier, the
// borrow helpers (home check, agent name / id resolution, the closed ledger and its description) and the dispatch result
// shapes (the structural twins of RFC-683's `domain/clarifyDispatchMerge.ts`). No IO, no clock, no id.
import {
  isClarifyChannelEdge,
  migrateWorkflowDefinitionToLatest,
  type NodeRunStatus,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { ClarifyDispatchedRerun, ClarifyDispatchResult } from './clarifyDispatchMerge'
import { gateDecisionReceipt, type GateDecisionReceipt } from './gateReceipt'
import type { QuestionDispatchReceiptEnvelope } from './questionDispatchDecision'

/** One frontier rerun a dispatch minted (RFC-683's `ClarifyDispatchedRerun`). */
export type DispatchedRerun = ClarifyDispatchedRerun

/** What a dispatch did (RFC-683's `ClarifyDispatchResult`): the frontier reruns, the stamped and the deferred entries. */
export type DispatchTaskQuestionsResult = ClarifyDispatchResult

export interface DispatchTaskQuestionsDecisionResult extends DispatchTaskQuestionsResult {
  readonly taskId: string
  readonly receipt: GateDecisionReceipt
  /** Composition-only wake hand-off; REST/MCP receive only the business receipt. */
  readonly continuationRef: string | null
}

/** The task question columns an entry's handler is derived from (a `task_questions` row's columns, structurally). */
export type QuestionDispatchTargets = Readonly<{
  defaultTargetNodeId: string | null
  overrideTargetNodeId: string | null
}>

/** The task question columns the shard helpers read (a `task_questions` row's columns, structurally). */
export type QuestionDispatchShardSource = Readonly<{
  id: string
  sourceKind: string
  roleKind: string
  originNodeRunId: string
}>

export function questionDispatchPayload(entryIds: readonly string[]) {
  return {
    kind: 'question-dispatch' as const,
    entryIds: [...new Set(entryIds)].sort(),
  }
}

export function decisionResultFromEnvelope(
  envelope: QuestionDispatchReceiptEnvelope,
  replayed: boolean,
): DispatchTaskQuestionsDecisionResult {
  return {
    taskId: envelope.result.taskId,
    receipt: gateDecisionReceipt({ ...envelope.decision, replayed }),
    continuationRef: envelope.result.continuationRef,
    reruns: envelope.result.reruns.map((rerun) => ({
      ...rerun,
      entryIds: [...rerun.entryIds],
    })),
    dispatchedEntryIds: [...envelope.result.dispatchedEntryIds],
    deferred: envelope.result.deferred.map((entry) => ({ ...entry })),
  }
}

/** The task's frozen workflow in today's shape, as the scheduler reads it: that of an older task is stored in the shape of
 *  its time. Null when it cannot be read. */
export function parseDefinition(snapshot: string): WorkflowDefinition | null {
  try {
    return migrateWorkflowDefinitionToLatest(JSON.parse(snapshot) as WorkflowDefinition)
  } catch {
    return null
  }
}

/** The handler that actually runs this entry: the override target if reassigned, else
 *  the graph designer (default). */
export function effectiveTarget(e: QuestionDispatchTargets): string | null {
  return e.overrideTargetNodeId ?? e.defaultTargetNodeId
}

// RFC-127 借壳: the "home" node a borrowed designer rerun is MINTED on (run.node_id).
// A clarify-designer keeps the GRAPH designer (default) — an override only swaps the
// brain, not the run's node; manual (no default) falls back to its override (its own
// node). This翻转s the old `override ?? default` so override no longer moves the home.
export function homeTarget(e: QuestionDispatchTargets): string | null {
  return e.defaultTargetNodeId ?? e.overrideTargetNodeId
}

/**
 * RFC-172 (route 2, S0) — resolve each entry's fan-out SHARD.
 *
 * A clarify entry's shard is its origin round's `asking_shard_key`
 * (`origin_node_run_id → clarify_rounds.intermediary_node_run_id → asking_shard_key`). The
 * workgroup member self-round records `asking_shard_key = assignment id` per shard (one independent
 * clarify node_run per shard), so this losslessly separates concurrent members on the shared
 * `__wg_member__` node. Every OTHER path resolves to `null` — 普通 agent-single self
 * (`asking_shard_key` NULL), cross-clarify (always NULL), manual §15 (no round) — so a `(home,
 * null)` composite key collapses BYTE-FOR-BYTE to today's home-only keying (golden-lock). One
 * batched `IN(...)` query for all clarify origins.
 *
 * Returns entry.id → shardKey|null.
 */
/** Non-manual entries' distinct clarify-round origins (the join key → asking_shard_key). */
export function entryOriginIds(entries: readonly QuestionDispatchShardSource[]): string[] {
  return Array.from(
    new Set(entries.filter((e) => e.sourceKind !== 'manual').map((e) => e.originNodeRunId)),
  )
}

/** Pure: an entry's shard, given the per-origin shard map. Manual entries carry no clarify round →
 *  null (RFC-172 §15). The one definition for every reader of shards.
 *  A round's shard is the ASKER's, so only the asker's own entry has it: the handler a question was
 *  given to is another node, which never ran on that shard. With it a member's question given to the
 *  leader of its workgroup could not be dispatched at all. */
export function entryShard(
  e: Omit<QuestionDispatchShardSource, 'id'>,
  shardByOrigin: ReadonlyMap<string, string | null>,
): string | null {
  const asked = e.sourceKind !== 'manual' && e.roleKind !== 'designer'
  return asked ? (shardByOrigin.get(e.originNodeRunId) ?? null) : null
}

export function mapEntryShards(
  entries: readonly QuestionDispatchShardSource[],
  shardByOrigin: ReadonlyMap<string, string | null>,
): Map<string, string | null> {
  return new Map(entries.map((e) => [e.id, entryShard(e, shardByOrigin)]))
}

// RFC-147: the private fourth variant was byte-equivalent to the shared
// side-respecting classifier `isClarifyChannelEdge` — replaced. Semantics
// note kept: dropping channel edges UNIFORMLY (no target-kind nuance) is
// exact for AGENT ancestry — two agent handler nodes are never connected
// through a cross-clarify node (both hops are channel edges), so the
// nuanced keep of questioner→cross that dispatch gating needs never
// affects agent-to-agent reachability here.

/**
 * Is an open run still to read what is meant for its node? It reads that when it starts. So one that waits is, and one
 * that was cut short, by a restart of the service or by a failure, and starts again; one that is at work, or that waits
 * for a person, has read it.
 */
export function isStillToReadItsAnswers(status: NodeRunStatus): boolean {
  return (
    status === 'pending' || status === 'interrupted' || status === 'failed' || status === 'canceled'
  )
}

/** Does `node` have ANY node in `affected` as a transitive dataflow ancestor? */
function hasAffectedAncestor(
  node: string,
  upstreams: Map<string, string[]>,
  affected: ReadonlySet<string>,
  seen: Set<string> = new Set(),
): boolean {
  for (const up of upstreams.get(node) ?? []) {
    if (seen.has(up)) continue
    seen.add(up)
    if (affected.has(up)) return true
    if (hasAffectedAncestor(up, upstreams, affected, seen)) return true
  }
  return false
}

/** RFC-120 §18 — the UPSTREAM FRONTIER of `affected`: the affected nodes with NO affected
 *  node as a transitive dataflow ancestor. Only these get minted; the scheduler cascade
 *  re-dispatches the rest against the frontier's fresh output.
 *  `starting`: those whose rerun starts as soon as it can. The others hold nobody back. */
export function computeUpstreamFrontier(
  definition: WorkflowDefinition,
  affected: ReadonlySet<string>,
  starting: ReadonlySet<string> = affected,
): Set<string> {
  const upstreams = new Map<string, string[]>()
  for (const e of definition.edges ?? []) {
    if (isClarifyChannelEdge(e)) continue
    const list = upstreams.get(e.target.nodeId) ?? []
    if (!list.includes(e.source.nodeId)) list.push(e.source.nodeId)
    upstreams.set(e.target.nodeId, list)
  }
  const frontier = new Set<string>()
  for (const n of affected) {
    if (!hasAffectedAncestor(n, upstreams, starting)) frontier.add(n)
  }
  return frontier
}

/** RFC-127 借壳: a borrowed override entry is "home" on `nodeId` when its run is minted
 *  there (home = default ?? override) and the override genuinely names a DIFFERENT node
 *  whose agent is borrowed. Shared by the designer + self/questioner resolvers. */
export function isBorrowHomeFor(e: QuestionDispatchTargets, nodeId: string): boolean {
  const home = homeTarget(e)
  return home === nodeId && e.overrideTargetNodeId !== null && e.overrideTargetNodeId !== home
}

/** RFC-127 借壳: resolve a node's agentName from the frozen workflow snapshot (the SAME
 *  source canReassign validated against). null = unresolvable / non-agent node. */
export function resolveNodeAgentName(def: WorkflowDefinition, nodeId: string): string | null {
  return (
    ((def.nodes ?? []).find((n) => n.id === nodeId) as { agentName?: string } | undefined)
      ?.agentName ?? null
  )
}

/** RFC-223 (PR-3a): the borrowed node's CANONICAL agent id from the frozen snapshot —
 *  stamped beside `agentOverrideName` so the borrow is attributed by id
 *  (rename/ABA-safe). null = unstamped legacy node / non-agent node. */
export function resolveNodeAgentId(def: WorkflowDefinition, nodeId: string): string | null {
  return (
    ((def.nodes ?? []).find((n) => n.id === nodeId) as { agentId?: string } | undefined)?.agentId ??
    null
  )
}

/** RFC-128 P5-BC (Codex impl-gate, §5.2.3④ run-self) — a ledger's OPEN status + its borrow.
 *  Distinguishes the THREE states the multi-ledger reject needs: CLOSED (no open rerun), OPEN
 *  RUN-SELF (an open rerun that runs the home's OWN agent — no borrow), OPEN BORROWED (an open
 *  rerun that borrows X). The early `string | null` shape conflated CLOSED with OPEN-RUN-SELF
 *  (both null), so a run-self ledger went UNCOUNTED — a run-self ledger + another open ledger on
 *  the same home escaped the reject (two separate pending reruns → duplicate execution). */
export interface LedgerResolution {
  /** An open (unconsumed) pending/in-flight rerun exists for this ledger on (home, iteration). */
  open: boolean
  /** The borrowed agentName (null = run the home's OWN agent). Meaningful only when `open`. */
  borrowAgentName: string | null
  /** RFC-139 ②: the open BOUND entries' trigger_run_ids — the ledger's 承接锚 (handler-chain
   *  anchors). Queued entries mint NO anchor (not yet on any chain). Two open ledgers whose
   *  anchor sets INTERSECT share one handler chain (bindTriggerRun rebinds every injected entry
   *  across ledgers to the same run): one pending rerun serves both — NOT duplicate execution. */
  anchorRunIds: ReadonlySet<string>
}
export const CLOSED_LEDGER: LedgerResolution = {
  open: false,
  borrowAgentName: null,
  anchorRunIds: new Set(),
}

/** Human-readable ledger state for the conflict error (audit-only; no attribution). */
export function ledgerDesc(l: LedgerResolution): string {
  if (!l.open) return '(none)'
  return l.borrowAgentName !== null ? `→ ${l.borrowAgentName}` : 'open (run self)'
}
