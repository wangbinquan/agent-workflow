import type { NodeKind, WorkflowNode } from '@agent-workflow/shared'

export type NodeOfKind<K extends NodeKind> = WorkflowNode & { readonly kind: K }

/** Stable task facts needed to address one node execution. */
export interface NodeExecutionTaskRef {
  readonly taskId: string
}

/** The graph scope containing the ready node. */
export interface NodeExecutionScopeRef {
  readonly scopeId: string | null
}

/** Per-dispatch execution facts; capabilities are constructor-injected ports. */
export interface NodeExecutionContextRef {
  readonly signal?: AbortSignal
}

export interface NodeStepRequest<K extends NodeKind = NodeKind> {
  readonly node: NodeOfKind<K>
  readonly task: NodeExecutionTaskRef
  readonly scope: NodeExecutionScopeRef
  /**
   * RFC-354 — the frame (wrapper generation row) this step runs in; null at
   * the top scope. `iteration` is the round inside that frame.
   */
  readonly containerRunId: string | null
  readonly iteration: number
  readonly execution: NodeExecutionContextRef
  /** An open wrapper is only to bring back what it has: something before it runs first. */
  readonly handOver?: true
}

/** Does the node run this time? A node on a branch that was not taken settles without running. */
export type NodeBranchActivationDecision =
  | Readonly<{ kind: 'active' }>
  | Readonly<{ kind: 'inactive'; outcome: NodeStepOutcome }>

/** W2-C keeps the legacy five-way result shape byte-for-byte. */
export interface NodeStepOutcome {
  readonly kind: 'ok' | 'failed' | 'canceled' | 'awaiting_review' | 'awaiting_human'
  readonly summary: string
  readonly message: string
  readonly processUnreaped?: true
  /**
   * With `failed`: the node itself has not failed. An open wrapper could not bring back what it has, or something else broke
   * off before, and the folder is locked until the drive has ended. What the node has done is kept, and it is taken up from
   * there; each wrapper around it is still open.
   */
  readonly brokeOff?: true
}
