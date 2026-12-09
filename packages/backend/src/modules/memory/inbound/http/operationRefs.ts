// RFC-670 — the operations this module's memory routes terminate that an MCP tool binds. Pure values:
// `registerRoute` declares each one when its route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const MEMORY_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({ id: 'memory.list-memories.v1', method: 'GET', path: '/api/memories' }),
  facets: httpOperationRef({
    id: 'memory.list-memory-facets.v1',
    method: 'GET',
    path: '/api/memories/facets',
  }),
  get: httpOperationRef({ id: 'memory.get-memory.v1', method: 'GET', path: '/api/memories/:id' }),
  create: httpOperationRef({
    id: 'memory.create-memory.v1',
    method: 'POST',
    path: '/api/memories',
  }),
  update: httpOperationRef({
    id: 'memory.update-memory.v1',
    method: 'PATCH',
    path: '/api/memories/:id',
  }),
  delete: httpOperationRef({
    id: 'memory.delete-memory.v1',
    method: 'DELETE',
    path: '/api/memories/:id',
  }),
})
