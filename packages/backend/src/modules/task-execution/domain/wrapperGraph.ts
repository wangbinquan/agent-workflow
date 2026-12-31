import {
  buildWorkflowScopeParentMap,
  channelEdgeDataflowSkip,
  resolveWorkflowSourceRef,
} from '@agent-workflow/shared'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import { directNodeIdsOf } from './executionScope'

// RFC-409 — the wrapper containment graph read off a workflow definition (no rows, no DB): moved
// verbatim from services/dispatchFrontier.ts. The frontier rules (engine/scope/frontierRules.ts), the
// wrapper run lifecycle and the run-liveness report (via public/queries) share it.

/** Safe read of a wrapper node's inner `nodeIds` (absent / non-array → []). */
export function innerNodeIdsOf(node: WorkflowNode | undefined): readonly string[] {
  // RFC-409: inside task-execution, wrapper membership is read through the scope index's one reader
  // (RFC-339 lock); same array guard and string filter as before.
  return node === undefined
    ? []
    : directNodeIdsOf(node as unknown as { readonly nodeIds?: unknown })
}

/** The nodes directly in each wrapper, by the wrapper. */
type Members = ReadonlyMap<string, readonly string[]>
const membersOf = (definition: WorkflowDefinition): Members =>
  new Map(definition.nodes.map((node) => [node.id, innerNodeIdsOf(node)]))

/** Adds to `inside` what is in a wrapper, at any depth; nothing for a node that is none. */
function addMembers(
  wrapperNodeId: string,
  members: Members,
  inside: Set<string>,
  visiting: Set<string> = new Set(),
): Set<string> {
  if (visiting.has(wrapperNodeId)) return inside
  visiting.add(wrapperNodeId)
  for (const id of members.get(wrapperNodeId) ?? []) {
    inside.add(id)
    addMembers(id, members, inside, visiting)
  }
  return inside
}

/**
 * All transitive inner-descendant node ids of a wrapper (direct inner +
 * recursively the inner of any nested wrapper). Cycle-safe via `visiting`
 * (definitions are acyclic containment trees, but guard defensively). G6.
 */
export function wrapperInnerDescendants(
  wrapperNodeId: string,
  definition: WorkflowDefinition,
): Set<string> {
  return addMembers(wrapperNodeId, membersOf(definition), new Set())
}

/** An edge that brings a value: who reads it, whom the edge names, and whose value it is. */
interface Inflow {
  readonly reader: string
  readonly from: string
  readonly source: string
}

function inflowsOf(definition: WorkflowDefinition): readonly Inflow[] {
  const parents = buildWorkflowScopeParentMap(definition)
  return definition.edges.flatMap((e) => {
    // An input of a wrapper around the reader. That one is at work as long as the reader is: whatever fills the input, it has
    // read, and its own run says nothing about that. `buildScopeUpstreams` leaves these edges out as well.
    if (e.boundary !== undefined) return []
    // RFC-147: same shared registry projection buildScopeUpstreams uses —
    // the historical hand-copied block (whose comment demanded "keep the
    // two in lockstep") is gone; lockstep is now structural.
    if (channelEdgeDataflowSkip(e)) return []
    const resolved = resolveWorkflowSourceRef(definition, e.source, e.target.nodeId, parents)
    return [
      {
        reader: e.target.nodeId,
        from: e.source.nodeId,
        source: resolved.ok ? resolved.source.nodeId : e.source.nodeId,
      },
    ]
  })
}

/**
 * RFC-098 B3 (audit S-7) — the EXTERNAL upstream source set of a loop/git
 * wrapper: every node OUTSIDE the wrapper that feeds data into the wrapper's
 * inner scope (or into the wrapper row itself). This is the key set
 * the task-execution wrapper ledger stamps onto the wrapper's
 * `consumed_upstream_runs_json` at fresh-mint, so an upstream rerun (clarify
 * answer, review iterate, …) demotes the wrapper's done row to stale and the
 * frontier re-dispatches it — the same provenance contract wrapper-fanout has
 * carried since RFC-074 §8 D3.
 *
 * Membership = edges `external → (inner descendant ∪ wrapper itself)`:
 *   - inner descendants because v1 loop/git wrappers accept NO inbound edges
 *     (workflow.validator.ts 'does not accept inbound edges in v1') — external
 *     data enters via direct external→inner edges that resolveUpstreamInputs
 *     reads with the full definition.edges;
 *   - the wrapper itself to cover wrapper→wrapper ordering edges (the
 *     validator rejects them but the scheduler honors them — see
 *     scheduler-audit-s04's wg1→wg2 sequencing edge).
 *
 * Edge filtering is the SAME registry projection dagGraph.buildScopeUpstreams
 * uses — `channelEdgeDataflowSkip` (RFC-147), including the
 * carve-out that `questioner.__clarify__ → clarify-cross-agent` is a REAL
 * dataflow dep (kept) — plus review/output implicit dependencies.
 *
 * Pure function — definition-only, no DB / rows.
 */
export function wrapperExternalUpstreamSources(
  wrapperNodeId: string,
  definition: WorkflowDefinition,
): Set<string> {
  const scope = wrapperInnerDescendants(wrapperNodeId, definition)
  scope.add(wrapperNodeId)
  // RFC-354 (schema v6): review / output dependencies are ordinary edges, so the
  // edge walk already covers them (the implicit `inputSource` /
  // `ports[].bind` mirror of buildScopeUpstreams retired with those fields).
  return new Set(
    inflowsOf(definition)
      .filter(({ reader, from }) => scope.has(reader) && !scope.has(from))
      .map(({ source }) => source),
  )
}

/**
 * Every node that this one waits for, over any number of steps: what it or the body of a wrapper reads on the canvas, and
 * what that comes from, with all that is in a wrapper among them. Whether it starts again once one of them has run again is
 * another question: that goes by what its last run has read (`runsAgain.ts`).
 */
export function nodesBefore(nodeId: string, definition: WorkflowDefinition): ReadonlySet<string> {
  // The workflow is read once and not again for every node on the way: the scheduler asks at every step.
  const members = membersOf(definition)
  const inflowsTo = new Map<string, Inflow[]>()
  for (const inflow of inflowsOf(definition)) {
    const others = inflowsTo.get(inflow.reader)
    if (others === undefined) inflowsTo.set(inflow.reader, [inflow])
    else others.push(inflow)
  }
  const before = new Set<string>()
  const open = [nodeId]
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const scope = addMembers(next, members, new Set([next]))
    for (const { from, source } of [...scope].flatMap((id) => inflowsTo.get(id) ?? [])) {
      if (scope.has(from) || before.has(source)) continue
      before.add(source)
      addMembers(source, members, before)
      open.push(source)
    }
  }
  return before
}
