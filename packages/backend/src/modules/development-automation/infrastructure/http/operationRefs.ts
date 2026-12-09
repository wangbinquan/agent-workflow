// RFC-670 — the operation the graph design routes terminate that an MCP tool binds. It sits next to
// `graphDesignRoutes.ts` (this module's design routes are an infrastructure/http adapter). Pure value:
// `registerRoute` declares it when its route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const GRAPH_DESIGN_OPERATION_REFS = Object.freeze({
  graphLimitationReview: httpOperationRef({
    id: 'development-automation.review-graph-limitations.v1',
    method: 'POST',
    path: '/api/development-designs/:id/proposals/:proposalId/limitation-review',
  }),
})
