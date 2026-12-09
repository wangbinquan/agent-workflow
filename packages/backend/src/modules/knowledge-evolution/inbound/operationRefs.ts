// RFC-670 — the operations the fusion routes terminate that an MCP tool binds. Their ids keep the
// `collaboration.` prefix: it names the capability, not the module (renaming is out of scope).
// Pure values: `registerRoute` declares each one when its route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const FUSION_OPERATION_REFS = Object.freeze({
  fusionsList: httpOperationRef({
    id: 'collaboration.list-fusions.v1',
    method: 'GET',
    path: '/api/fusions',
  }),
  fusionGet: httpOperationRef({
    id: 'collaboration.get-fusion.v1',
    method: 'GET',
    path: '/api/fusions/:id',
  }),
  fusionApprove: httpOperationRef({
    id: 'collaboration.approve-fusion.v1',
    method: 'POST',
    path: '/api/fusions/:id/approve',
  }),
  fusionReject: httpOperationRef({
    id: 'collaboration.reject-fusion.v1',
    method: 'POST',
    path: '/api/fusions/:id/reject',
  }),
  fusionCancel: httpOperationRef({
    id: 'collaboration.cancel-fusion.v1',
    method: 'POST',
    path: '/api/fusions/:id/cancel',
  }),
})
