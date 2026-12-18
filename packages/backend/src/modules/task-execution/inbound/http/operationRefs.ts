// RFC-670 — the operations this module's task routes terminate that an MCP tool binds. Pure values:
// `registerRoute` declares each one when its route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const TASK_OPERATION_REFS = Object.freeze({
  taskLaunch: httpOperationRef({
    id: 'task-execution.launch-task.v1',
    method: 'POST',
    path: '/api/tasks',
  }),
  taskGet: httpOperationRef({
    id: 'task-execution.get-task.v1',
    method: 'GET',
    path: '/api/tasks/:id',
  }),
  taskList: httpOperationRef({
    id: 'task-execution.list-tasks.v1',
    method: 'GET',
    path: '/api/tasks',
  }),
  taskChildrenList: httpOperationRef({
    id: 'task-execution.list-task-children.v1',
    method: 'GET',
    path: '/api/tasks/:id/children',
  }),
  taskDiffGet: httpOperationRef({
    id: 'task-execution.get-task-diff.v1',
    method: 'GET',
    path: '/api/tasks/:id/diff',
  }),
  taskNodeRunsList: httpOperationRef({
    id: 'task-execution.list-node-runs.v1',
    method: 'GET',
    path: '/api/tasks/:id/node-runs',
  }),
  taskCancel: httpOperationRef({
    id: 'task-execution.cancel-task.v1',
    method: 'POST',
    path: '/api/tasks/:id/cancel',
  }),
  taskRetryNode: httpOperationRef({
    id: 'task-execution.retry-node.v1',
    method: 'POST',
    path: '/api/tasks/:id/nodes/:nodeRunId/retry',
  }),
  taskResume: httpOperationRef({
    id: 'task-execution.resume-task.v1',
    method: 'POST',
    path: '/api/tasks/:id/resume',
  }),
  taskDiagnose: httpOperationRef({
    id: 'task-execution.diagnose-task.v1',
    method: 'POST',
    path: '/api/tasks/:id/diagnose',
  }),
  taskAlertsList: httpOperationRef({
    id: 'task-execution.list-task-alerts.v1',
    method: 'GET',
    path: '/api/tasks/:id/alerts',
  }),
  taskAlertRepair: httpOperationRef({
    id: 'task-execution.repair-task-alert.v1',
    method: 'POST',
    path: '/api/tasks/:id/alerts/:alertId/repair',
  }),
  taskAlertRepairOptionsList: httpOperationRef({
    id: 'task-execution.list-alert-repair-options.v1',
    method: 'GET',
    path: '/api/tasks/:id/alerts/:alertId/repair-options',
  }),
  taskDelete: httpOperationRef({
    id: 'task-execution.delete-task.v1',
    method: 'DELETE',
    path: '/api/tasks/:id',
  }),
})

// RFC-670 — the operations the workgroup task routes terminate that an MCP tool binds.
// RFC-678: they moved here from resource-catalog with the room's routes (`./workgroupTaskRoutes`), ids unchanged.
// RFC-719 (RFC-294 S21): an id's prefix names the module that declares it, so they carry this module's prefix now
// (they were `collaboration.*`; the ids are only visible inside the process's operation catalog).
export const WORKGROUP_TASK_OPERATION_REFS = Object.freeze({
  workgroupPendingList: httpOperationRef({
    id: 'task-execution.list-pending-workgroups.v1',
    method: 'GET',
    path: '/api/workgroup-tasks/pending',
  }),
  workgroupRoomGet: httpOperationRef({
    id: 'task-execution.get-workgroup-room.v1',
    method: 'GET',
    path: '/api/workgroup-tasks/:taskId/room',
  }),
  workgroupMessagePost: httpOperationRef({
    id: 'task-execution.post-workgroup-message.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/messages',
  }),
  workgroupStepConfirm: httpOperationRef({
    id: 'task-execution.confirm-workgroup-step.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/confirm',
  }),
  workgroupDynamicWorkflowConfirm: httpOperationRef({
    id: 'task-execution.confirm-dynamic-workflow.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-confirm',
  }),
  workgroupDynamicWorkflowSave: httpOperationRef({
    id: 'task-execution.save-dynamic-workflow.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
  }),
  workgroupAssignmentDeliver: httpOperationRef({
    id: 'task-execution.deliver-workgroup-assignment.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
  }),
  workgroupAssignmentCancel: httpOperationRef({
    id: 'task-execution.cancel-workgroup-assignment.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
  }),
})
