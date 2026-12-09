// RFC-670 — the operations the scheduled-task routes terminate that an MCP tool binds. Their ids keep
// the `scheduled-task.` prefix: it names the capability, not the module (renaming is out of scope).
// Pure values: `registerRoute` declares each one when its route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const SCHEDULED_TASK_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'scheduled-task.list-scheduled-tasks.v1',
    method: 'GET',
    path: '/api/scheduled-tasks',
  }),
  get: httpOperationRef({
    id: 'scheduled-task.get-scheduled-task.v1',
    method: 'GET',
    path: '/api/scheduled-tasks/:id',
  }),
  create: httpOperationRef({
    id: 'scheduled-task.create-scheduled-task.v1',
    method: 'POST',
    path: '/api/scheduled-tasks',
  }),
  update: httpOperationRef({
    id: 'scheduled-task.update-scheduled-task.v1',
    method: 'PUT',
    path: '/api/scheduled-tasks/:id',
  }),
  delete: httpOperationRef({
    id: 'scheduled-task.delete-scheduled-task.v1',
    method: 'DELETE',
    path: '/api/scheduled-tasks/:id',
  }),
})
