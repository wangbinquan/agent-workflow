// RFC-672 (RFC-294 S18 step 3, part two) — Development Automation's MCP tool, moved verbatim from
// `platform/mcp/tools.ts`. It binds the graph-design ref this module declares next to its route
// (`../http/operationRefs`). RFC-719 closed RFC-670 §3 deviation 2: the graph-design HTTP adapter, its ref and this
// tool now sit in the module's inbound layer like every other owner's. The composition root keeps the tool before
// `submit_review` in `tools/list` (`bootstrap/mcpToolContributions.ts`).

import { z } from 'zod'
import { GraphLimitationReviewRequestSchema } from '@agent-workflow/shared'
import { defineMcpTool, mcpToolsByName, unwrap } from '@/platform/mcp/tools'
import { GRAPH_DESIGN_OPERATION_REFS } from '../http/operationRefs'

export const DEVELOPMENT_AUTOMATION_MCP_TOOLS = mcpToolsByName([
  defineMcpTool({
    name: 'review_graph_limitations',
    title: 'Record a limitation judgment',
    description:
      'Record a person’s explicit judgment that a proposed code-feedback report does not describe implementation gaps. ' +
      'Supply their reason and reuse requestId when retrying. This rejects the proposal and records evidence for the current implementation round; ' +
      'it does not satisfy execution checks or manual acceptance obligations.',
    permissions: ['development-missions:interact'],
    inputSchema: {
      id: z.string().min(1).describe('Graph design id'),
      proposalId: z.string().min(1).describe('Proposed code-feedback proposal id'),
      ...GraphLimitationReviewRequestSchema.shape,
    },
    audit: (args) => ({ kind: 'development-design', id: String(args.id) }),
    binding: 'direct',
    operations: { graphLimitationReview: GRAPH_DESIGN_OPERATION_REFS.graphLimitationReview },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.graphLimitationReview({
          params: { id: String(args.id), proposalId: String(args.proposalId) },
          body: { requestId: args.requestId, comment: args.comment },
        }),
      ),
  }),
])
