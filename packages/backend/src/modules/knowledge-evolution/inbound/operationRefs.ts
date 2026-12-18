// RFC-670 — the operations the fusion routes terminate that an MCP tool binds. RFC-719 (RFC-294 S21): an id's prefix
// names the module that declares it, so they carry this module's prefix now (they were `collaboration.*`; the ids are
// only visible inside the process's operation catalog).
// Pure values: `registerRoute` declares each one when its route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const FUSION_OPERATION_REFS = Object.freeze({
  fusionsList: httpOperationRef({
    id: 'knowledge-evolution.list-fusions.v1',
    method: 'GET',
    path: '/api/fusions',
  }),
  fusionGet: httpOperationRef({
    id: 'knowledge-evolution.get-fusion.v1',
    method: 'GET',
    path: '/api/fusions/:id',
  }),
  fusionApprove: httpOperationRef({
    id: 'knowledge-evolution.approve-fusion.v1',
    method: 'POST',
    path: '/api/fusions/:id/approve',
  }),
  fusionReject: httpOperationRef({
    id: 'knowledge-evolution.reject-fusion.v1',
    method: 'POST',
    path: '/api/fusions/:id/reject',
  }),
  fusionCancel: httpOperationRef({
    id: 'knowledge-evolution.cancel-fusion.v1',
    method: 'POST',
    path: '/api/fusions/:id/cancel',
  }),
})
