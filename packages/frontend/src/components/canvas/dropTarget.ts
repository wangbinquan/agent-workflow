// RFC-106 — drag-connect drop-target hit-testing (PURE).
//
// `findNewInputTarget` is the shared authority for "which node would a drag land
// on, and what NEW input port name would it create". It drives the live preview
// (ConnectDropHint), the custom connection line, and the edge build
// (handleConnect / onConnectEnd) — so "what you see while dragging" === "what you
// get on release". The new-vs-reuse decision and the absolute-coord box helper
// live in connectResolve.ts, which composes these.
//
// The core mis-wire this fixes: a catch-all drop used to reuse the source's
// output port name verbatim, so two upstreams both exposing `result` collided on
// one `C.result`. Here a NEW input gets a name de-conflicted against the target's
// existing inputs via `nextFreeInputPort`.
//
// Scope: every card with OPEN, edge-derived named inputs shares this target
// contract. review (single `__review_input__`), call-workflow (closed child-
// declared inputs) and the wrappers (fanout / loop / git: parameters are
// declared on their boundary handles, RFC-354) are NOT body-drop targets.

import type {
  Agent,
  NodeKindWithInputPolicy,
  WorkflowDefinition,
  WorkflowNode,
} from '@agent-workflow/shared'
import { declaredPorts, CLARIFY_SOURCE_PORT_NAME } from '@agent-workflow/shared'

/**
 * The target node's current input port names, mirroring how `computePorts`
 * derives the left-side inputs: distinct inbound-edge target port names
 * (excluding `wrapper-output` boundary edges), plus the node's DECLARED data
 * inputs from the shared port table (RFC-146 — fork #5 of five is gone).
 * A call-workflow node's declared inputs are NOT included: no child-workflow
 * resolver is passed, so for a closed port set this lists the wired names only
 * (the connection dialog tells free ports from wired ones by it).
 *
 * Input declarations never consult the agent set (agent inputs are pure
 * edge-derived prompt vars), so an empty lookup is passed.
 */
export function existingInputPorts(def: WorkflowDefinition, node: WorkflowNode): string[] {
  const out: string[] = []
  for (const e of def.edges) {
    if (e.target.nodeId !== node.id) continue
    if (e.boundary === 'wrapper-output') continue
    if (!out.includes(e.target.portName)) out.push(e.target.portName)
  }
  for (const p of declaredPorts(node, def, EMPTY_AGENTS).dataInputs) {
    if (!out.includes(p.name)) out.push(p.name)
  }
  return out
}

const EMPTY_AGENTS: ReadonlyMap<string, Agent> = new Map<string, Agent>()

/**
 * Pick a port name that does not collide with `existing`. `desired` if free,
 * else `desired_2`, `desired_3`, … (generalizes the output-node `_2/_3`
 * disambiguation that lived in `applyConnectionForReviewOutput`, so agent and
 * output share ONE algorithm — the new input name is unique on every supported
 * target, killing the same-name fan-in mis-wire).
 */
export function nextFreeInputPort(existing: readonly string[], desired: string): string {
  if (!existing.includes(desired)) return desired
  let i = 2
  while (existing.includes(`${desired}_${i}`)) i += 1
  return `${desired}_${i}`
}

export type NamedInputDropPolicy = 'new-only' | 'new-or-reuse'

/**
 * How a card body takes a new input; null: the body is no drop target (a wrapper's parameters land on
 * its handles, RFC-354). Which kinds take any name at all is `inputPortPolicyOf` in shared; only
 * those are listed, so a new one has to say here whether an existing name may be reused.
 *
 * Output is collection-shaped: every body drop appends a port of its own, never replaces one.
 */
const CARD_BODY_DROP: Record<NodeKindWithInputPolicy<'edge-named'>, NamedInputDropPolicy | null> = {
  'agent-single': 'new-or-reuse',
  'call-workgroup': 'new-or-reuse',
  script: 'new-or-reuse',
  'code-host-call': 'new-or-reuse',
  output: 'new-only',
  'wrapper-git': null,
  'wrapper-loop': null,
  'wrapper-fanout': null,
}

export function namedInputDropPolicy(kind: string): NamedInputDropPolicy | null {
  return Object.hasOwn(CARD_BODY_DROP, kind)
    ? CARD_BODY_DROP[kind as keyof typeof CARD_BODY_DROP]
    : null
}

/** A node's flow-space bounding box (from xyflow node.position + measured). */
export interface NodeBox {
  id: string
  x: number
  y: number
  w: number
  h: number
}

/**
 * Hit-test the drag pointer (FLOW coords) against node bounding boxes and, if it
 * is over an open named-input target node (not the source),
 * return that node + the NEW input port name the drop would create (deconflicted
 * against the node's existing inputs). Topmost box wins (boxes are in render
 * order; iterate from the end). Pure.
 *
 * Returns null for clarify / cross-clarify CHANNEL drags (drag started from an
 * agent's `__clarify__` ask port, or from a clarify / clarify-cross-agent node's
 * answer/feedback output) — those are wired by their own classifiers, never as a
 * new data input, so they must not show a new-input preview.
 */
export function findNewInputTarget(
  definition: WorkflowDefinition,
  boxes: readonly NodeBox[],
  point: { x: number; y: number },
  sourceNodeId: string,
  sourceHandle: string,
): { nodeId: string; portName: string } | null {
  // RFC-317 T59（NK-03）—— 改 import 共享常量，不再散写字面量。
  if (sourceHandle === CLARIFY_SOURCE_PORT_NAME) return null
  const sourceNode = definition.nodes.find((n) => n.id === sourceNodeId)
  if (sourceNode?.kind === 'clarify' || sourceNode?.kind === 'clarify-cross-agent') return null
  for (let i = boxes.length - 1; i >= 0; i -= 1) {
    const b = boxes[i]!
    if (b.id === sourceNodeId) continue
    if (point.x < b.x || point.x > b.x + b.w || point.y < b.y || point.y > b.y + b.h) continue
    const node = definition.nodes.find((n) => n.id === b.id)
    if (node === undefined || namedInputDropPolicy(node.kind) === null) continue
    return {
      nodeId: b.id,
      portName: nextFreeInputPort(existingInputPorts(definition, node), sourceHandle),
    }
  }
  return null
}
