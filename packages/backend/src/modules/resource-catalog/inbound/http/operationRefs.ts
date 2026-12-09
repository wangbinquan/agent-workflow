// RFC-670 — the operations the workgroup task routes terminate that an MCP tool binds. Their ids keep
// the `collaboration.` prefix: it names the capability, not the module (renaming is out of scope).
// Pure values: `registerRoute` declares each one when its route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const WORKGROUP_TASK_OPERATION_REFS = Object.freeze({
  workgroupPendingList: httpOperationRef({
    id: 'collaboration.list-pending-workgroups.v1',
    method: 'GET',
    path: '/api/workgroup-tasks/pending',
  }),
  workgroupRoomGet: httpOperationRef({
    id: 'collaboration.get-workgroup-room.v1',
    method: 'GET',
    path: '/api/workgroup-tasks/:taskId/room',
  }),
  workgroupMessagePost: httpOperationRef({
    id: 'collaboration.post-workgroup-message.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/messages',
  }),
  workgroupStepConfirm: httpOperationRef({
    id: 'collaboration.confirm-workgroup-step.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/confirm',
  }),
  workgroupDynamicWorkflowConfirm: httpOperationRef({
    id: 'collaboration.confirm-dynamic-workflow.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-confirm',
  }),
  workgroupDynamicWorkflowSave: httpOperationRef({
    id: 'collaboration.save-dynamic-workflow.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
  }),
  workgroupAssignmentDeliver: httpOperationRef({
    id: 'collaboration.deliver-workgroup-assignment.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
  }),
  workgroupAssignmentCancel: httpOperationRef({
    id: 'collaboration.cancel-workgroup-assignment.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
  }),
})
