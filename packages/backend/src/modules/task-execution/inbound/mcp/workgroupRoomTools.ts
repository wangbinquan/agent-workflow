// RFC-672 (RFC-294 S18 step 3, part two) — the workgroup room's MCP tools, moved verbatim from `platform/mcp/tools.ts`.
// They bind the workgroup task refs this module declares next to its routes (`../http/operationRefs`; the ids keep the
// `collaboration.` prefix, RFC-670 §0 item 6). The composition root puts them between Collaboration's clarify and review
// tools in `tools/list` (`bootstrap/mcpToolContributions.ts`). RFC-678: moved from resource-catalog with the room, verbatim.

import { z } from 'zod'
import { utf16MaxLength } from '@agent-workflow/shared'
import { defineMcpTool, mcpToolsByName, unwrap } from '@/platform/mcp/tools'
import { WORKGROUP_TASK_OPERATION_REFS } from '../http/operationRefs'

const taskId = z.string().min(1).describe('Task id (ULID), as returned by launch_task/list_tasks')

export const WORKGROUP_ROOM_MCP_TOOLS = mcpToolsByName([
  // ---------------------------------------------------------------------------
  // RFC-329 —— the workgroup room. Same boundary as clarify (task membership) and
  // the same stopping state (`awaiting_human`), but until now zero tools: a task
  // parked on a workgroup gate was invisible to every MCP caller.
  // ---------------------------------------------------------------------------
  defineMcpTool({
    name: 'get_workgroup_room',
    title: 'Read a workgroup task’s room',
    description:
      'The room behind a workgroup task: messages, assignment cards, member roster, and `pauseReason` when ' +
      'the task is parked on a human. Start here before posting or confirming.',
    permissions: [],
    inputSchema: { id: taskId },
    audit: (args) => ({ kind: 'workgroup-room', id: String(args.id) }),
    binding: 'direct',
    operations: { workgroupRoomGet: WORKGROUP_TASK_OPERATION_REFS.workgroupRoomGet },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.workgroupRoomGet({
          params: { taskId: String(args.id) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'post_workgroup_message',
    title: 'Speak in a workgroup room',
    description:
      'ADVANCES THE RUN. A message mentioning "@member" dispatches a card straight to those members; ' +
      'a message with no mention lands on the blackboard and re-wakes a leader that had gone idle. ' +
      'Either way the engine is kicked, so do not use this as a note-to-self.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: taskId,
      body: z
        .string()
        .min(1)
        .check(utf16MaxLength(65536))
        .describe('Message text; "@member" tokens dispatch cards'),
    },
    audit: (args) => ({ kind: 'workgroup-room', id: String(args.id) }),
    binding: 'direct',
    operations: { workgroupMessagePost: WORKGROUP_TASK_OPERATION_REFS.workgroupMessagePost },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.workgroupMessagePost({
          params: { taskId: String(args.id) },
          body: { body: args.body },
        }),
      ),
  }),
  defineMcpTool({
    name: 'confirm_workgroup_step',
    title: 'Approve or reject a workgroup step',
    description:
      'ADVANCES THE RUN. Decides the gate a workgroup task is parked on. `reject` REQUIRES a comment ' +
      '(the route refuses without one) — that comment is what the agents read to know what to redo.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: taskId,
      decision: z.enum(['approve', 'reject']),
      comment: z
        .string()
        .check(utf16MaxLength(65536))
        .optional()
        .describe('Required when rejecting'),
    },
    audit: (args) => ({ kind: 'workgroup-gate', id: String(args.id) }),
    binding: 'direct',
    operations: { workgroupStepConfirm: WORKGROUP_TASK_OPERATION_REFS.workgroupStepConfirm },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.workgroupStepConfirm({
          params: { taskId: String(args.id) },
          body: { decision: args.decision, comment: args.comment },
        }),
      ),
  }),
  defineMcpTool({
    name: 'confirm_workgroup_dynamic_workflow',
    title: 'Approve or reject a generated workflow',
    description:
      'ADVANCES THE RUN. Same approve/reject shape as confirm_workgroup_step, but for the gate where a ' +
      'workgroup proposes a dynamically generated workflow. `reject` requires a comment.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: taskId,
      decision: z.enum(['approve', 'reject']),
      comment: z
        .string()
        .check(utf16MaxLength(65536))
        .optional()
        .describe('Required when rejecting'),
    },
    audit: (args) => ({ kind: 'workgroup-gate', id: String(args.id) }),
    binding: 'direct',
    operations: {
      workgroupDynamicWorkflowConfirm:
        WORKGROUP_TASK_OPERATION_REFS.workgroupDynamicWorkflowConfirm,
    },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.workgroupDynamicWorkflowConfirm({
          params: { taskId: String(args.id) },
          body: { decision: args.decision, comment: args.comment },
        }),
      ),
  }),
  defineMcpTool({
    name: 'save_workgroup_dynamic_workflow',
    title: 'Keep a generated workflow as a real one',
    description:
      'Persist the workflow a workgroup generated as an ordinary workflow resource you can launch again. ' +
      'Creates a resource; does not advance the run.',
    // Cross-domain: the URL says workgroup-task, the effect creates a workflow.
    // The route ANDs both points, so a token holding only one of them is refused
    // — declaring only `workflows:create` here would have listed the tool for
    // callers who cannot use it.
    permissions: ['tasks:execute', 'workflows:create'],
    inputSchema: {
      id: taskId,
      name: z.string().min(1).describe('Name for the new workflow'),
      description: z.string().check(utf16MaxLength(4096)).optional(),
    },
    audit: (args) => ({ kind: 'workgroup-room', id: String(args.id) }),
    binding: 'direct',
    operations: {
      workgroupDynamicWorkflowSave: WORKGROUP_TASK_OPERATION_REFS.workgroupDynamicWorkflowSave,
    },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.workgroupDynamicWorkflowSave({
          params: { taskId: String(args.id) },
          body: { name: args.name, description: args.description },
        }),
      ),
  }),
  defineMcpTool({
    name: 'deliver_workgroup_assignment',
    title: 'Hand in an assignment card',
    description:
      'ADVANCES THE RUN. Delivers the card dispatched to you. Two accepted shapes: a chat-style `body`, ' +
      'or a structured `summary` + `detail`. Give one of them.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: taskId,
      assignmentId: z.string().min(1),
      body: z
        .string()
        .min(1)
        .check(utf16MaxLength(65536))
        .optional()
        .describe('Chat-style delivery'),
      summary: z
        .string()
        .min(1)
        .check(utf16MaxLength(16384))
        .optional()
        .describe('Structured delivery: headline'),
      detail: z
        .string()
        .check(utf16MaxLength(65536))
        .optional()
        .describe('Structured delivery: the rest'),
    },
    audit: (args) => ({ kind: 'workgroup-assignment', id: String(args.assignmentId) }),
    binding: 'direct',
    operations: {
      workgroupAssignmentDeliver: WORKGROUP_TASK_OPERATION_REFS.workgroupAssignmentDeliver,
    },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.workgroupAssignmentDeliver({
          params: { taskId: String(args.id), id: String(args.assignmentId) },
          body: { body: args.body, summary: args.summary, detail: args.detail },
        }),
      ),
  }),
  defineMcpTool({
    name: 'cancel_workgroup_assignment',
    title: 'Cancel an assignment card',
    description:
      'Withdraw a dispatched card without delivering it. Does not advance the run — the task stays parked ' +
      'until something else moves it.',
    permissions: ['tasks:execute'],
    inputSchema: { id: taskId, assignmentId: z.string().min(1) },
    audit: (args) => ({ kind: 'workgroup-assignment', id: String(args.assignmentId) }),
    binding: 'direct',
    operations: {
      workgroupAssignmentCancel: WORKGROUP_TASK_OPERATION_REFS.workgroupAssignmentCancel,
    },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.workgroupAssignmentCancel({
          params: { taskId: String(args.id), id: String(args.assignmentId) },
        }),
      ),
  }),
])
