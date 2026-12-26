// RFC-167 — dynamic workflow generation protocol: the orchestrator agent's
// `workflow` output-port payload (`DwGeneratedWorkflow`) and the pure
// conversion into a standard `WorkflowDefinition` that the ordinary validator
// + runScope engine execute.
//
// The orchestrator (a built-in agent, PR-2) reads the pool's capability cards
// (RFC-166) + the goal and emits a compact DAG description: a list of
// agent-single nodes, each with a `promptTemplate` and the upstream ports it
// consumes. v1 is deliberately narrow — ONLY agent-single nodes (no wrapper /
// review / clarify / io), every pool agent usable any number of times.
//
// RFC-223 (PR-3b) — the orchestrator LLM NEVER sees a real agent name or id.
// Each candidate pool member is shown behind an opaque task-internal token
// (`member#1`, `dwMemberToken`); the LLM references members by that token
// (`DwGeneratedNode.agentToken`). `dwGeneratedToWorkflowDef` is the SINGLE
// server-side token→canonical-agentId conversion point: it stamps each node's
// `agentId` (+ `agentName` for display) from the frozen pool's token map, so the
// stored / approved / executed / saved-as definition is always id-canonical and
// the token never survives as an identity (design §4.2 R4-2 identity narrowing).
//
// Conversion decisions (v1, locked by tests):
//  - Each generated node → an `agent-single` WorkflowNode {id, kind, agentId,
//    agentName, promptTemplate}. NO synthetic input/output IO nodes: the orchestrator
//    bakes the goal into the source nodes' promptTemplates (it SAW the goal at
//    generation), and downstream nodes read upstream outputs via `{{portName}}`
//    templating over edges — so a self-contained agent-single chain validates
//    and runs without launcher inputs.
//  - Edges are derived from BOTH a node's declared `inputs` (each {port, from}
//    → an edge from the upstream port into this node's port) AND any top-level
//    `edges`, de-duped by (source, target). Node `inputs` is the ergonomic form
//    for an LLM ("this node consumes X from upstream Y", aligns with RFC-166
//    agent inputs); top-level `edges` is the explicit form. Both are honored.

import { z } from 'zod'
import {
  PortRefSchema,
  WORKFLOW_SCHEMA_VERSION,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowValidationIssue,
  type WorkflowValidationResult,
} from './schemas/workflow'
import type { WorkgroupMode } from './schemas/workgroup'

/**
 * The lifecycle phases of a dynamic_workflow workgroup task (stored in the
 * task's workgroup_config_json under `dw.phase`, beside the lw `gate` blob):
 *   - generating:      the orchestrator run is producing / being validated.
 *   - awaiting_confirm: a valid workflow was generated; parked for human review.
 *   - executing:        confirmed; the generated DAG was swapped in and runs.
 *   - rejected:         a human rejected; regenerate with feedback.
 * The task-level status still moves through the ordinary running /
 * awaiting_review / done states; dw.phase is the finer dynamic-mode sub-state
 * (design §8). Lives in shared so the frontend maps phases to copy and the
 * backend dispatches on them from ONE source.
 */
export const DW_PHASES = ['generating', 'awaiting_confirm', 'executing', 'rejected'] as const
export type DynamicWorkflowPhase = (typeof DW_PHASES)[number]

/**
 * RFC-167 — the durable per-task dynamic-workflow state, persisted as the `dw`
 * key of `tasks.workgroup_config_json` (same free-slot pattern as the lw
 * completion-gate `gate` blob; WorkgroupRuntimeConfigSchema strips unknown
 * keys so the runtime config parse is unaffected). `(phase, generateAttempts,
 * generatedDef?)` is the complete idempotent-recovery checkpoint (design §8).
 */
export const DwStateSchema = z.object({
  phase: z.enum(DW_PHASES),
  /** Failed generation attempts THIS pass (bad JSON / schema / validation). */
  generateAttempts: z.number().int().min(0).default(0),
  /** Completed human reject rounds; the tenth one fails the task. */
  rejectRounds: z.number().int().min(0).default(0),
  /** Human feedback from the last rejection — injected into the regen prompt. */
  rejectionComment: z.string().optional(),
  /** The validated generated WorkflowDefinition (present from awaiting_confirm on).
   *  Kept `unknown` here — readers re-parse with WorkflowDefinitionSchema. */
  generatedDef: z.unknown().optional(),
})
export type DwState = z.infer<typeof DwStateSchema>

/** The launch-time initial dw state for a dynamic_workflow workgroup task. */
export function initialDwState(): DwState {
  return { phase: 'generating', generateAttempts: 0, rejectRounds: 0 }
}

/**
 * Parse the `dw` slot of a task's workgroup_config_json. Returns null when the
 * slot is missing or malformed — callers decide whether that is a hard error
 * (engine) or a fall-back-to-default (defensive dispatch).
 */
export function parseDwState(raw: unknown): DwState | null {
  const parsed = DwStateSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/** Which engine drives a workgroup task (RFC-167 §3 three-way dispatch). */
export type WorkgroupDispatch = 'turn-engine' | 'dw-generate' | 'dw-execute'

const DISPATCH_OF_PHASE = {
  generating: 'dw-generate',
  awaiting_confirm: 'dw-generate',
  executing: 'dw-execute',
  rejected: 'dw-generate',
} as const satisfies Readonly<Record<DynamicWorkflowPhase, WorkgroupDispatch>>

/**
 * Single dispatch oracle for workgroup tasks: leader_worker / free_collab run
 * the round engine; a dynamic_workflow task runs the GENERATE engine until its
 * confirmed DAG is swapped in (phase 'executing'), after which the ordinary
 * runScope DAG engine executes the (now real) snapshot. `awaiting_confirm` /
 * `rejected` / a missing phase all route to dw-generate — the generate engine
 * re-parks or regenerates idempotently; only an explicit 'executing' unlocks
 * runScope (fail-closed toward the engine that cannot corrupt a worktree).
 */
export function deriveWorkgroupDispatch(
  mode: WorkgroupMode,
  dwPhase: DynamicWorkflowPhase | null | undefined,
): WorkgroupDispatch {
  switch (mode) {
    case 'leader_worker':
    case 'free_collab':
      return 'turn-engine'
    case 'dynamic_workflow':
      // A missing phase stays with the generate engine: only an explicit 'executing' runs the graph.
      return dwPhase == null ? 'dw-generate' : DISPATCH_OF_PHASE[dwPhase]
  }
}

/** One declared input on a generated node: local `port` fed by an upstream port. */
export const DwGeneratedNodeInputSchema = z.object({
  port: z.string().min(1),
  from: PortRefSchema,
})
export type DwGeneratedNodeInput = z.infer<typeof DwGeneratedNodeInputSchema>

/** One generated node — always an agent-single in v1. */
export const DwGeneratedNodeSchema = z.object({
  id: z.string().min(1),
  /**
   * RFC-223 (PR-3b) — the opaque task-internal member token the orchestrator was
   * shown (`member#N`, {@link dwMemberToken}) and emits back. NEVER a real agent
   * name or id (R4-2): the single conversion point ({@link dwGeneratedToWorkflowDef})
   * resolves it to the frozen canonical `agentId`.
   */
  agentToken: z.string().min(1),
  promptTemplate: z.string(),
  inputs: z.array(DwGeneratedNodeInputSchema).default([]),
})
export type DwGeneratedNode = z.infer<typeof DwGeneratedNodeSchema>

/**
 * RFC-223 (PR-3b) — the opaque task-internal token for the k-th (0-based) distinct
 * agent in a dynamic-workflow task's frozen pool order. This is the ONLY member
 * identity the orchestrator LLM ever sees or emits (never the real agent name/id
 * — R4-2). Stable within a pass because the pool order is deterministic from the
 * frozen `config.members`, so a crash/resume re-derives the same token↔agent map.
 */
export function dwMemberToken(index: number): string {
  return `member#${index + 1}`
}

/** RFC-223 (PR-3b) — one token→canonical-agent binding of a dynamic-workflow pool. */
export interface DwTokenBinding {
  /** The frozen canonical agent id (ULID) the token resolves to. */
  agentId: string
  /** The agent's display name — baked into the node for DISPLAY only. */
  agentName: string
}
/** token (`member#N`) → its frozen agent binding, for the single conversion point. */
export type DwTokenMap = ReadonlyMap<string, DwTokenBinding>

/** The orchestrator's `workflow` output-port payload (parsed from JSON). */
export const DwGeneratedWorkflowSchema = z.object({
  nodes: z.array(DwGeneratedNodeSchema),
  edges: z.array(z.object({ source: PortRefSchema, target: PortRefSchema })).default([]),
})
export type DwGeneratedWorkflow = z.infer<typeof DwGeneratedWorkflowSchema>

/**
 * RFC-167 §4 layer-two validation error codes — the v1-constraint checks that
 * `validateDynamicWorkflowDef` (PR-2) emits ON TOP of the generic
 * `validateWorkflowDef`. Kept here in shared so the frontend can map them to
 * friendly copy. Values are stable kebab-case identifiers.
 */
export const DW_VALIDATION_CODES = {
  /** A node's kind is not 'agent-single' (wrapper/review/clarify/io forbidden in v1). */
  nodeKindForbidden: 'dw-node-kind-forbidden',
  /** A node references an unknown member token / an agent id outside the pool
   *  (RFC-223 PR-3b: the LLM emits `member#N` tokens; an unresolvable token or a
   *  node whose resolved `agentId` is not a current pool member trips this). */
  agentOutsidePool: 'dw-agent-outside-pool',
  /** Zero agent-single nodes. */
  empty: 'dw-empty',
  /** A node is disconnected / orphaned (topology cycles are caught by layer one). */
  orphanNode: 'dw-orphan-node',
} as const
export type DwValidationCode = (typeof DW_VALIDATION_CODES)[keyof typeof DW_VALIDATION_CODES]

/** Deterministic, collision-free edge id for a (source → target) connection. */
function edgeId(e: WorkflowEdge): string {
  const s = e.source
  const t = e.target
  return `dwe_${s.nodeId}.${s.portName}__${t.nodeId}.${t.portName}`
}

/**
 * RFC-223 (PR-3b) — THE single token→agentId conversion point. Convert a
 * generated (token-form) DAG into a standard, id-canonical `WorkflowDefinition`
 * (the current workflow schema): each node's opaque `agentToken` is resolved via `tokenMap` and
 * stamped as the canonical `agentId` (+ `agentName` for display). A token with
 * no binding yields an id-less node AND is collected in `unknownTokens` — the
 * caller surfaces that as a `dw-agent-outside-pool` error (referencing the
 * TOKEN, never leaking a name/id); the token itself is never written into the
 * node as an identity. Pure — no IO, deterministic edge ids, stable ordering.
 * The result still has to pass `validateWorkflowDef` + `validateDynamicWorkflowDef`
 * before it is ever executed; this function only reshapes + resolves.
 */
export function dwGeneratedToWorkflowDef(
  gen: DwGeneratedWorkflow,
  tokenMap: DwTokenMap,
): { def: WorkflowDefinition; unknownTokens: string[] } {
  const unknown = new Set<string>()
  const nodes = gen.nodes.map((n) => {
    const bound = tokenMap.get(n.agentToken)
    if (bound === undefined) unknown.add(n.agentToken)
    const base = { id: n.id, kind: 'agent-single' as const, promptTemplate: n.promptTemplate }
    // Single conversion: token → canonical agentId (+ display name). An unknown
    // token leaves the node id-less (validation catches it) — the token is never
    // stored as an identity field.
    return bound !== undefined
      ? { ...base, agentId: bound.agentId, agentName: bound.agentName }
      : base
  })

  // Collect edges from node.inputs (ergonomic form) + top-level edges (explicit
  // form), de-duped by the (source, target) tuple so the two forms can overlap
  // without producing parallel duplicate edges.
  const seen = new Set<string>()
  const edges: WorkflowEdge[] = []
  const push = (source: WorkflowEdge['source'], target: WorkflowEdge['target']) => {
    const candidate: WorkflowEdge = { id: '', source, target }
    const id = edgeId(candidate)
    if (seen.has(id)) return
    seen.add(id)
    edges.push({ id, source, target })
  }
  for (const n of gen.nodes) {
    for (const input of n.inputs) {
      push(input.from, { nodeId: n.id, portName: input.port })
    }
  }
  for (const e of gen.edges) {
    push(e.source, e.target)
  }

  return {
    def: { $schema_version: WORKFLOW_SCHEMA_VERSION, inputs: [], nodes, edges },
    unknownTokens: [...unknown],
  }
}

/** Read a passthrough string field off a workflow node without an `any` cast. */
function readNodeString(node: Record<string, unknown>, key: string): string | undefined {
  const v = node[key]
  return typeof v === 'string' ? v : undefined
}

/**
 * RFC-167 §4 layer-two validation: the v1 constraints, run AFTER the generic
 * `validateWorkflowDef` (which owns agent-not-found / cycles / port wiring).
 * Returns the same {ok, issues} shape; error-severity issues are merged into the
 * orchestrator's regeneration prompt (like the workgroup malformed-envelope retry).
 *
 * RFC-223 (PR-3b): pool membership is decided BY the frozen canonical `agentId`
 * (`poolAgentIds`), not the display name — the generated def is already
 * id-canonical (single conversion point), so this same check re-validates a
 * stored proposal against the CURRENT pool at approve time (a member removed
 * mid-run → `dw-agent-outside-pool`). A node with no `agentId` (an unknown
 * token that slipped past the conversion) also trips it — never a name compare.
 *
 * RFC-410: moved from the backend orchestrator module so the generation engine (task-execution) and the
 * pre-confirm re-validation (resource catalog) read one copy without a reverse context edge.
 */
export function validateDynamicWorkflowDef(
  def: WorkflowDefinition,
  poolAgentIds: readonly string[],
): WorkflowValidationResult {
  const issues: WorkflowValidationIssue[] = []
  const nodes = def.nodes ?? []
  const poolSet = new Set(poolAgentIds)

  const agentSingleCount = nodes.filter((n) => n.kind === 'agent-single').length
  if (agentSingleCount === 0) {
    issues.push({
      code: DW_VALIDATION_CODES.empty,
      message: 'a dynamic workflow needs at least one agent-single node',
      severity: 'error',
    })
  }

  for (const n of nodes) {
    if (n.kind !== 'agent-single') {
      issues.push({
        code: DW_VALIDATION_CODES.nodeKindForbidden,
        message: `v1 only supports agent-single nodes; node '${n.id}' is '${n.kind}'`,
        pointer: n.id,
        severity: 'error',
      })
      continue
    }
    const agentId = readNodeString(n as unknown as Record<string, unknown>, 'agentId')
    if (agentId === undefined || !poolSet.has(agentId)) {
      issues.push({
        code: DW_VALIDATION_CODES.agentOutsidePool,
        message: `node '${n.id}' does not resolve to an agent in the workgroup's pool`,
        pointer: n.id,
        severity: 'error',
      })
    }
  }

  // Orphan check: with ≥2 nodes, every node must touch at least one edge (a
  // lone island can't participate in the DAG). Single-node workflows are fine.
  if (nodes.length >= 2) {
    const connected = new Set<string>()
    for (const e of def.edges ?? []) {
      connected.add(e.source.nodeId)
      connected.add(e.target.nodeId)
    }
    for (const n of nodes) {
      if (!connected.has(n.id)) {
        issues.push({
          code: DW_VALIDATION_CODES.orphanNode,
          message: `node '${n.id}' is not connected to any other node`,
          pointer: n.id,
          severity: 'error',
        })
      }
    }
  }

  return { ok: !issues.some((i) => (i.severity ?? 'error') === 'error'), issues }
}
