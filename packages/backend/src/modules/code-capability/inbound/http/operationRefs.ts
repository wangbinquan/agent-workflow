// RFC-670 — the operations the capability-template routes terminate that an MCP tool binds. Their ids
// keep the `capability-catalog.` prefix: it names the capability, not the module (renaming is out of
// scope). Pure values: `registerRoute` declares each one when its route is mounted (method and path
// must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const CAPABILITY_TEMPLATE_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'capability-catalog.list-capability-templates.v1',
    method: 'GET',
    path: '/api/capability-templates',
  }),
  get: httpOperationRef({
    id: 'capability-catalog.get-capability-template.v1',
    method: 'GET',
    path: '/api/capability-templates/:id',
  }),
  create: httpOperationRef({
    id: 'capability-catalog.create-capability-template.v1',
    method: 'POST',
    path: '/api/capability-templates',
  }),
  update: httpOperationRef({
    id: 'capability-catalog.update-capability-template.v1',
    method: 'PUT',
    path: '/api/capability-templates/:id',
  }),
  delete: httpOperationRef({
    id: 'capability-catalog.delete-capability-template.v1',
    method: 'DELETE',
    path: '/api/capability-templates/:id',
  }),
})
