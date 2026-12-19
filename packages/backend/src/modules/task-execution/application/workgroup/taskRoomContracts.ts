// RFC-580 — the task-scoped workgroup room contracts: the route module, its command and query ports and their
// submissions / receipts. They left `public/` with the room HTTP binding (now `inbound/http/workgroupTaskRoutes.ts`).
// RFC-678: moved with the room from resource-catalog (the authority type with it, `../ports/workgroupTaskRoom`).
import type { TaskCommandContext } from '../ports/taskCommandContext'
import type { WorkgroupOperationContext } from '../ports/workgroupTaskRoom'

/**
 * Closed transport envelopes for the task-scoped Workgroup room.  The room
 * projection intentionally remains serialized here: it contains historical
 * template metadata whose JSON vocabulary is wider than the public Resource
 * Catalog contract, while the HTTP adapter must preserve the existing wire
 * byte-for-byte without exposing an open object or a persistence row.
 */
export interface WorkgroupTaskJsonSubmission {
  readonly kind: 'json-body'
  readonly body: string
}

export interface WorkgroupTaskJsonDocument {
  readonly kind: 'json-document'
  readonly body: string
}

export interface WorkgroupTaskRef {
  readonly taskId: string
}

export interface WorkgroupTaskSubmission extends WorkgroupTaskRef {
  readonly submission: WorkgroupTaskJsonSubmission
}

export interface WorkgroupTaskAssignmentRef extends WorkgroupTaskRef {
  readonly assignmentId: string
}

export interface WorkgroupTaskAssignmentSubmission extends WorkgroupTaskAssignmentRef {
  readonly submission: WorkgroupTaskJsonSubmission
}

export interface WorkgroupTaskMessageReceipt {
  readonly messageId: string
  readonly assignmentIds: readonly string[]
}

export interface WorkgroupTaskDeliveryReceipt {
  readonly messageId: string
}

export interface WorkgroupTaskDecisionReceipt {
  readonly decision: 'approve' | 'reject'
  readonly exhausted?: true
}

export interface WorkgroupTaskWorkflowReceipt {
  readonly id: string
  readonly name: string
}

export interface WorkgroupTaskConfigReceipt {
  readonly changes: readonly string[]
}

/**
 * Task-scoped Workgroup mutations; transport parsing and provider clients stay private. RFC-722: each takes the command
 * context its route created (RFC-663's convention: the events a command appends carry its ids, one log line per call);
 * no caller runs a room command without a request, so the context is never `null`.
 */
export interface WorkgroupTaskRoomCommands {
  postMessage(
    authority: WorkgroupOperationContext,
    input: WorkgroupTaskSubmission,
    context: TaskCommandContext,
  ): Promise<WorkgroupTaskMessageReceipt>
  deliverAssignment(
    authority: WorkgroupOperationContext,
    input: WorkgroupTaskAssignmentSubmission,
    context: TaskCommandContext,
  ): Promise<WorkgroupTaskDeliveryReceipt>
  confirmGate(
    authority: WorkgroupOperationContext,
    input: WorkgroupTaskSubmission,
    context: TaskCommandContext,
  ): Promise<WorkgroupTaskDecisionReceipt>
  confirmDynamicWorkflow(
    authority: WorkgroupOperationContext,
    input: WorkgroupTaskSubmission,
    context: TaskCommandContext,
  ): Promise<WorkgroupTaskDecisionReceipt>
  saveDynamicWorkflow(
    authority: WorkgroupOperationContext,
    input: WorkgroupTaskSubmission,
    context: TaskCommandContext,
  ): Promise<WorkgroupTaskWorkflowReceipt>
  updateConfig(
    authority: WorkgroupOperationContext,
    input: WorkgroupTaskSubmission,
    context: TaskCommandContext,
  ): Promise<WorkgroupTaskConfigReceipt>
  cancelAssignment(
    authority: WorkgroupOperationContext,
    input: WorkgroupTaskAssignmentRef,
    context: TaskCommandContext,
  ): Promise<void>
}

/** Task-scoped Workgroup room projections encoded as closed JSON documents. */
export interface WorkgroupTaskRoomQueries {
  pendingCount(authority: WorkgroupOperationContext): Promise<WorkgroupTaskJsonDocument>
  pending(authority: WorkgroupOperationContext): Promise<WorkgroupTaskJsonDocument>
  room(
    authority: WorkgroupOperationContext,
    input: WorkgroupTaskRef,
  ): Promise<WorkgroupTaskJsonDocument>
}

/** Required route binding for the task-scoped room/config/action aggregate. */
export interface WorkgroupTaskRoomModule {
  readonly commands: WorkgroupTaskRoomCommands
  readonly queries: WorkgroupTaskRoomQueries
}
