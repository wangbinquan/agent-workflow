// RFC-672 (RFC-294 S18 step 3, part two) — Memory's MCP resource kind, moved from `platform/mcp/tools.ts`
// (operations, presentation) and `platform/mcp/resourceSchemas.ts` (body and query schemas). The refs are the ones
// this module declares next to its memory routes (`../http/operationRefs`).

import {
  MemoryCreateRequestSchema,
  MemoryListFilterSchema,
  MemoryPatchRequestSchema,
} from '@agent-workflow/shared'
import type { McpResourceKindDef } from '@/platform/mcp/tools'
import { MEMORY_OPERATION_REFS } from '../http/operationRefs'

export const MEMORY_MCP_RESOURCE_KIND = Object.freeze({
  kind: 'memory',
  // Memory updates are PATCH, not PUT; `facets` is its own read (the tags with counts).
  operations: MEMORY_OPERATION_REFS,
  bodySchemas: { create: MemoryCreateRequestSchema, update: MemoryPatchRequestSchema },
  // RFC-327 — the list query contract `resource_read` passes through.
  querySchema: MemoryListFilterSchema,
  presentation: {
    // The route ALSO demands `?confirm=true` as an irreversibility ack (its own
    // pre-RFC-247 one), separate from RFC-247's type-to-confirm body.
    delete: { confirmQuery: true },
  },
} satisfies McpResourceKindDef)
