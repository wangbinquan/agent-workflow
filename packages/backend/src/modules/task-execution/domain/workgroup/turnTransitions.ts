// RFC-411 — the workgroup turn engine's assignment and completion-gate transition tables, moved from
// resource-catalog's turn driver. Pure data shared by the turn engine and its persistence adapter (CAS checks).
import type { WorkgroupAssignmentStatus } from '@agent-workflow/shared'

export const WORKGROUP_TURN_ASSIGNMENT_TRANSITIONS: Readonly<
  Record<WorkgroupAssignmentStatus, readonly WorkgroupAssignmentStatus[]>
> = {
  open: ['dispatched', 'canceled'],
  dispatched: ['running', 'delivered', 'failed', 'canceled'],
  running: ['done', 'failed', 'awaiting_human', 'canceled', 'dispatched'],
  awaiting_human: ['running', 'failed', 'canceled', 'dispatched', 'open'],
  delivered: ['done', 'canceled'],
  done: [],
  failed: ['open'],
  canceled: [],
}

export type WorkgroupTurnGateStatus =
  | 'idle'
  | 'declared'
  | 'awaiting_confirmation'
  | 'approved'
  | 'rejected'

export const WORKGROUP_TURN_GATE_TRANSITIONS: Readonly<
  Record<WorkgroupTurnGateStatus, readonly WorkgroupTurnGateStatus[]>
> = {
  idle: ['declared'],
  // A leader that a person's question brings back declares again, or goes on working.
  declared: ['awaiting_confirmation', 'declared', 'idle'],
  // Its new summary, while the gate stays open.
  awaiting_confirmation: ['approved', 'rejected', 'awaiting_confirmation'],
  approved: [],
  rejected: ['declared', 'idle'],
}
