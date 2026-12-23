// RFC-672 (RFC-294 S18 step 3, part two) — Knowledge Evolution's MCP tools, the memory→skill fusion approval gate,
// moved verbatim from `platform/mcp/tools.ts`. They bind the fusion refs this module declares next to its routes
// (`../operationRefs`; the ids keep the `collaboration.` prefix, RFC-670 §0 item 6). The composition root puts them
// after the workgroup-room tools in `tools/list` (`bootstrap/mcpToolContributions.ts`).

import { z } from 'zod'
import { utf16MaxLength } from '@agent-workflow/shared'
import { defineMcpTool, mcpToolsByName, unwrap } from '@/platform/mcp/tools'
import { FUSION_OPERATION_REFS } from '../http/operationRefs'

export const KNOWLEDGE_EVOLUTION_MCP_TOOLS = mcpToolsByName([
  // ---------------------------------------------------------------------------
  // RFC-329 —— the memory→skill fusion approval gate.
  //
  // Visibility note that MUST stay in the descriptions: the list route hands back
  // everything only to holders of `resource-acl:bypass`, and that point is a
  // system-domain one — no PAT can ever carry it. So on this channel these tools
  // are ALWAYS owner-scoped. Implying otherwise would have a model report "no
  // pending fusions" when it simply cannot see anyone else's.
  // ---------------------------------------------------------------------------
  defineMcpTool({
    name: 'list_fusions',
    title: 'List memory→skill fusions',
    description:
      'Fusions you own, optionally filtered by state. Over MCP this is ALWAYS scoped to your own fusions — ' +
      'seeing everyone’s needs a permission no token can hold, so an empty list means "none of yours", ' +
      'not "none exist". Use `status: "awaiting_approval"` for the ones needing a decision.',
    permissions: [],
    inputSchema: {
      status: z
        .enum([
          'running',
          'awaiting_approval',
          'applying',
          'done',
          'rejected',
          'canceled',
          'failed',
        ])
        .optional()
        .describe('Exact state; unknown values are rejected here rather than silently ignored'),
      skillId: z.string().min(1).optional(),
    },
    audit: () => ({ kind: 'fusions' }),
    binding: 'direct',
    operations: { fusionsList: FUSION_OPERATION_REFS.fusionsList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.fusionsList({
          query: {
            ...(typeof args.status === 'string' ? { status: args.status } : {}),
            ...(typeof args.skillId === 'string' ? { skillId: args.skillId } : {}),
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'get_fusion',
    title: 'Read one fusion, including its proposed diff',
    description:
      'The full fusion record with the change it proposes to the skill. Read this before approving — ' +
      'the list deliberately omits the diff to stay cheap.',
    permissions: [],
    inputSchema: { id: z.string().min(1) },
    audit: (args) => ({ kind: 'fusions', id: String(args.id) }),
    binding: 'direct',
    operations: { fusionGet: FUSION_OPERATION_REFS.fusionGet },
    handler: async (args, ctx) =>
      unwrap(await ctx.operations.fusionGet({ params: { id: String(args.id) } })),
  }),
  defineMcpTool({
    name: 'approve_fusion',
    title: 'Approve a fusion',
    description:
      'IRREVERSIBLE. Bumps the skill to a new version with the proposed change and fuses the source ' +
      'memories into it. Read the diff with get_fusion first; there is no undo short of editing the skill ' +
      'back by hand.',
    permissions: ['skills:update', 'memory:update'],
    inputSchema: { id: z.string().min(1) },
    audit: (args) => ({ kind: 'fusions', id: String(args.id) }),
    binding: 'direct',
    operations: { fusionApprove: FUSION_OPERATION_REFS.fusionApprove },
    handler: async (args, ctx) =>
      unwrap(await ctx.operations.fusionApprove({ params: { id: String(args.id) } })),
  }),
  defineMcpTool({
    name: 'reject_fusion',
    title: 'Reject a fusion and let it try again',
    description:
      'Sends the fusion back with feedback and RE-RUNS it — this is "try again with this guidance", not ' +
      '"drop it". Use cancel_fusion to stop it for good.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: z.string().min(1),
      feedback: z
        .string()
        .min(1)
        .check(utf16MaxLength(4000))
        .describe('What was wrong; the agent reads this'),
    },
    audit: (args) => ({ kind: 'fusions', id: String(args.id) }),
    binding: 'direct',
    operations: { fusionReject: FUSION_OPERATION_REFS.fusionReject },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.fusionReject({
          params: { id: String(args.id) },
          body: { feedback: args.feedback },
        }),
      ),
  }),
  defineMcpTool({
    name: 'cancel_fusion',
    title: 'Cancel a fusion',
    description: 'Stop a fusion for good. Unlike reject_fusion this does not re-run it.',
    permissions: ['tasks:execute'],
    inputSchema: { id: z.string().min(1) },
    audit: (args) => ({ kind: 'fusions', id: String(args.id) }),
    binding: 'direct',
    operations: { fusionCancel: FUSION_OPERATION_REFS.fusionCancel },
    handler: async (args, ctx) =>
      unwrap(await ctx.operations.fusionCancel({ params: { id: String(args.id) } })),
  }),
])
