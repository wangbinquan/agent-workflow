// RFC-670 — the operation the graph design routes terminate that an MCP tool binds. It sits next to
// `graphDesignRoutes.ts` (RFC-719: the design routes moved from `infrastructure/http` into this module's inbound layer
// once their dependency became `application/ports/graphDesignRoutes`). Pure value: `registerRoute` declares it when its
// route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const GRAPH_DESIGN_OPERATION_REFS = Object.freeze({
  graphLimitationReview: httpOperationRef({
    id: 'development-automation.review-graph-limitations.v1',
    method: 'POST',
    path: '/api/development-designs/:id/proposals/:proposalId/limitation-review',
  }),
})

// The operations the capability-template routes terminate that an MCP tool binds. Their ids keep the
// `capability-catalog.` prefix: it names the capability, not the module (renaming is out of scope).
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
