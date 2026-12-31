// RFC-672 (RFC-294 S18 step 3, part two) — Task Execution's MCP tools, the task verbs (D11 — named tools), moved
// verbatim from `platform/mcp/tools.ts`. The task domain is where a model spends its time and where mistakes are
// expensive, so its verbs are spelled out: `launch_task`, `cancel_task`, `retry_node` each carry their own
// description, their own argument names, and their own warnings.
//
// Each tool binds the operation refs this module declares next to its task routes (`../http/operationRefs`).
// `launch_task` also reads the workflow it launches — a Resource Catalog operation, handed in by the composition
// root (`bootstrap/mcpToolContributions.ts`), which also puts these tools in their `tools/list` order.

import { z } from 'zod'
import { utf16MaxLength, type StartTaskSchema, type WorkflowInput } from '@agent-workflow/shared'
import {
  defineMcpTool,
  McpCallError,
  mcpToolsByName,
  unwrap,
  type McpToolContext,
} from '@/platform/mcp/tools'
import type { HttpOperationRef } from '@/platform/operations/contracts'
import { TASK_OPERATION_REFS } from '../http/operationRefs'
import { watchTask } from './watchTask'

/** The other owners' operations these tools call; the composition root hands them in. */
export interface TaskExecutionMcpToolDependencies {
  /** Resource Catalog's workflow read: `launch_task` refuses an upload-input workflow before anything is created. */
  readonly workflowGet: HttpOperationRef
}

const taskId = z.string().min(1).describe('Task id (ULID), as returned by launch_task/list_tasks')

// RFC-284 T28 —— launch_task 入参与 shared StartTaskSchema 的键集镜像断言：
// satisfies 限定每个键必须是 StartTaskSchema 的合法键（发明 `repoId` 这类不存在
// 的字段名 = 编译期红）。requiredness 与语义仍以下方 describe/zod 定义为准；
// 键集是此前唯一靠注释维系、实际漂移过的轴（首版漏掉预算/协作者/多仓字段）。
const LAUNCH_TASK_INPUT_SCHEMA = {
  workflowId: z.string().min(1).describe('Workflow id to run'),
  name: z
    .string()
    .min(1)
    .check(utf16MaxLength(255))
    .describe('Task name — required, shown in every list'),
  cachedRepoId: z
    .string()
    .min(1)
    .optional()
    .describe('Imported repo to run against (resource_read kind="repos" lists them)'),
  repoUrl: z
    .string()
    .min(1)
    .optional()
    .describe('Remote git URL, as an alternative to cachedRepoId'),
  ref: z.string().min(1).optional().describe('Branch, tag or commit to start from'),
  scratch: z
    .boolean()
    .optional()
    .describe('Run in a fresh empty git repo instead of a source repo; excludes every repo field'),
  inputs: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Workflow input values, keyed by the port KEY. Read them first with ' +
        'resource_read(kind="workflows", method="get"): `definition.inputs[]` gives each ' +
        'key, label, kind and whether it is required. `files` and `enum` values use a ' +
        'packed multi-line encoding — copy the shape the workflow documents.',
    ),
  workingBranch: z.string().min(1).optional(),
  autoCommitPush: z.boolean().optional().describe('Commit and push after each writer node'),
  // MCP tool inputs are a CLOSED schema — a field not listed here can never
  // reach the route, whatever the caller sends. The first version stopped
  // after `autoCommitPush`, which silently made the per-task budgets,
  // collaborators, git identity and multi-repo launches unreachable over
  // MCP even though the route accepts them all. RFC-320 removed client-owned
  // Git identity from every launch surface; it is intentionally absent here.
  maxDurationMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Cancels the task after this many milliseconds; leave out for no limit'),
  maxTotalTokens: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Cancels the task past this many tokens in total; leave out for no limit'),
  collaboratorUserIds: z
    .array(z.string().min(1))
    .optional()
    .describe('Users added alongside the launcher (who becomes owner)'),
  expectedWorkflowVersion: z
    .number()
    .int()
    .optional()
    .describe('Refuse (409) if the workflow changed since you read it'),
  repoGroupId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Multi-repo launch: run in a repo group's materialized layout. " +
        'Mutually exclusive with the top-level repo fields. RFC-248 retired the ' +
        'old inline `repos[]` array — passing it now fails with 422. ' +
        'See resource_read(kind="repo-groups") for available groups.',
    ),
} satisfies Partial<Record<keyof z.input<typeof StartTaskSchema>, z.ZodType>>

function launchTaskTool(deps: TaskExecutionMcpToolDependencies) {
  return defineMcpTool({
    name: 'launch_task',
    title: 'Launch a task',
    description:
      'Start a workflow run. Creates a git worktree from the chosen base branch and executes the workflow. ' +
      'Returns immediately with the task id — use watch_task or get_task to follow it. ' +
      'Workflows that declare an upload input cannot be launched over MCP (files have no representation here).',
    permissions: ['tasks:execute'],
    // Field names and requiredness mirror StartTaskSchema exactly. Getting
    // `name` wrong (it is required, with no server fallback) or inventing a
    // `repoId` would 422 every call with a schema error the model cannot act on.
    inputSchema: LAUNCH_TASK_INPUT_SCHEMA,
    binding: 'composite',
    operations: {
      workflowGet: deps.workflowGet,
      taskLaunch: TASK_OPERATION_REFS.taskLaunch,
    },
    handler: async (args, ctx) => {
      await assertNoUploadInputs(String(args.workflowId), ctx)
      return unwrap(await ctx.operations.taskLaunch({ body: args }))
    },
  })
}

const TASK_TOOLS = [
  defineMcpTool({
    name: 'get_task',
    title: 'Get a task',
    // RFC-329 A2 — this used to promise "and any alerts". It does not carry
    // them: the route returns the task row via serializeTaskFor. Saying so was
    // what sent callers looking for an alertId that was never there.
    description:
      'Full state of one task: status, node runs and timing. Alerts are NOT included — use list_task_alerts.',
    permissions: [],
    inputSchema: { id: taskId },
    binding: 'direct',
    operations: { taskGet: TASK_OPERATION_REFS.taskGet },
    handler: async (args, ctx) =>
      unwrap(await ctx.operations.taskGet({ params: { id: String(args.id) } })),
  }),
  defineMcpTool({
    name: 'list_tasks',
    title: 'List tasks',
    description:
      'Tasks visible to this token. Scope depends on the account: most users see the tasks they own or collaborate on.',
    permissions: [],
    inputSchema: {
      status: z.string().optional().describe('Filter by task status'),
      limit: z.number().int().positive().max(200).optional(),
    },
    binding: 'direct',
    operations: { taskList: TASK_OPERATION_REFS.taskList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskList({
          query: {
            status: args.status === undefined ? undefined : String(args.status),
            limit: args.limit === undefined ? undefined : String(args.limit),
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'list_task_children',
    title: 'List direct child tasks',
    description:
      'Read one page of direct child task ids and statuses, ordered by start time and id descending. ' +
      'Returns schemaVersion, parentTaskId, items and nextCursor. The default page size is 100, maximum 200. ' +
      'Pass nextCursor unchanged as cursor with the same parent task to read the next page; null means the end.',
    permissions: [],
    inputSchema: {
      id: taskId,
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().min(1).optional().describe('Opaque nextCursor from the preceding page'),
    },
    binding: 'direct',
    operations: { taskChildrenList: TASK_OPERATION_REFS.taskChildrenList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskChildrenList({
          params: { id: String(args.id) },
          query: {
            limit: args.limit === undefined ? undefined : String(args.limit),
            cursor: args.cursor === undefined ? undefined : String(args.cursor),
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'watch_task',
    title: 'Wait for a task to settle',
    description:
      'Block until the task finishes, fails, is cancelled, or stops for human input — up to 240 seconds. ' +
      'Sends a progress heartbeat while it waits. If the cap is reached the call returns normally with ' +
      '`stillRunning: true` and the latest snapshot; call it again to keep waiting.',
    permissions: [],
    inputSchema: { id: taskId },
    binding: 'composite',
    operations: { taskGet: TASK_OPERATION_REFS.taskGet },
    // RFC-712: read-only; a provider switch's freeze aborts it and it returns the latest snapshot early.
    longPoll: true,
    handler: async (args, ctx) => watchTask(String(args.id), ctx),
  }),
  defineMcpTool({
    name: 'get_task_diff',
    title: 'Get a task diff',
    description:
      "The task's accumulated worktree diff, including uncommitted changes. This is what a Code → Audit → Fix workflow passes between its stages.",
    permissions: [],
    inputSchema: { id: taskId },
    binding: 'direct',
    operations: { taskDiffGet: TASK_OPERATION_REFS.taskDiffGet },
    handler: async (args, ctx) =>
      unwrap(await ctx.operations.taskDiffGet({ params: { id: String(args.id) } })),
  }),
  defineMcpTool({
    name: 'list_node_runs',
    title: 'List node runs',
    description:
      'Per-node execution records for a task, including retries (each retry is its own run).',
    permissions: [],
    inputSchema: { id: taskId },
    binding: 'direct',
    operations: { taskNodeRunsList: TASK_OPERATION_REFS.taskNodeRunsList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskNodeRunsList({
          params: { id: String(args.id) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'cancel_task',
    title: 'Cancel a task',
    description:
      'Stop a running task. The worktree is KEPT, so the work done so far stays inspectable. A canceled task cannot ' +
      'be resumed; to go on with it, call retry_node on the run that was canceled.',
    permissions: ['tasks:execute'],
    inputSchema: { id: taskId },
    binding: 'direct',
    operations: { taskCancel: TASK_OPERATION_REFS.taskCancel },
    handler: async (args, ctx) =>
      unwrap(await ctx.operations.taskCancel({ params: { id: String(args.id) } })),
  }),
  defineMcpTool({
    name: 'retry_node',
    title: 'Retry one node',
    description:
      "Re-run a single node. IMPORTANT: this rolls the worktree back to that node's pre-run snapshot, " +
      'and by default cascades — every downstream node re-runs too, discarding their results. Only a git or loop ' +
      'wrapper downstream that has not finished keeps its run: it first merges back what it has changed so far, and ' +
      'continues once that node is done. ' +
      'The retry becomes a new node run rather than overwriting the old one — except on a wrapper that was ' +
      'canceled or interrupted, that waits after it has stepped aside, or that failed after it had continued or ' +
      'stepped aside: that one goes on in its own run. Any other wrapper starts over; reviews and questions that ' +
      'still wait for a person in its old runs are withdrawn. A review that has been decided asks for another decision; ' +
      'one that is still open stays as it is.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: taskId,
      nodeRunId: z.string().min(1).describe('Node run id from list_node_runs'),
    },
    binding: 'direct',
    operations: { taskRetryNode: TASK_OPERATION_REFS.taskRetryNode },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskRetryNode({
          params: { id: String(args.id), nodeRunId: String(args.nodeRunId) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'resume_task',
    title: 'Resume a task',
    description:
      'Resume a task that failed or was interrupted by a daemon restart. A canceled one cannot be resumed; call ' +
      'retry_node on the run that was canceled. Retried nodes roll back to their pre-run snapshot.',
    permissions: ['tasks:execute'],
    inputSchema: { id: taskId },
    binding: 'direct',
    operations: { taskResume: TASK_OPERATION_REFS.taskResume },
    handler: async (args, ctx) =>
      unwrap(await ctx.operations.taskResume({ params: { id: String(args.id) } })),
  }),
  defineMcpTool({
    name: 'diagnose_task',
    title: 'Diagnose a failing task',
    description: 'Run the built-in diagnosis for a failed or stuck task and return its findings.',
    permissions: ['tasks:execute'],
    inputSchema: { id: taskId },
    binding: 'direct',
    operations: { taskDiagnose: TASK_OPERATION_REFS.taskDiagnose },
    handler: async (args, ctx) =>
      unwrap(await ctx.operations.taskDiagnose({ params: { id: String(args.id) } })),
  }),
  defineMcpTool({
    // RFC-329 A2 — the alert loop was BROKEN on this channel. `repair_alert` and
    // `list_repair_options` both need an `alertId`, and `repair_alert` told the
    // caller to "call get_task first to read the alert" — but `GET /api/tasks/:id`
    // returns the task row through `serializeTaskFor`, which carries no alerts at
    // all. The alerts live on their own route, and nothing dispatched to it. So an
    // MCP-only caller could never obtain the one argument both tools require, and
    // the two of them were unreachable in practice.
    name: 'list_task_alerts',
    title: 'List the alerts a task raised',
    description:
      'Lifecycle alerts currently open on a task — invariant violations and stuck-run findings. ' +
      'This is the ONLY way to obtain an `alertId`: get_task returns the task row and does not carry ' +
      'alerts. Feed the id to list_repair_options for the option ids, then to repair_alert.',
    permissions: [],
    inputSchema: { id: taskId },
    audit: (args) => ({ kind: 'task-alerts', id: String(args.id) }),
    binding: 'direct',
    operations: { taskAlertsList: TASK_OPERATION_REFS.taskAlertsList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskAlertsList({
          params: { id: String(args.id) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'repair_alert',
    title: 'Apply a repair option to an alert',
    description:
      'Apply one of the repair options a task alert offers. Call list_task_alerts for the alertId ' +
      '(get_task does not carry alerts), then list_repair_options for the optionId.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: taskId,
      alertId: z.string().min(1),
      optionId: z
        .string()
        .min(1)
        .describe('Repair option id — from list_repair_options on this alert'),
      confirm: z
        .literal(true)
        .describe('Must be true; a repair mutates the run, so the route demands an explicit ack'),
    },
    // Field names mirror `RepairRequestSchema` exactly. The first version sent
    // `{ option }`, which the route rejected on EVERY call — the tool advertised
    // an operation that had never once worked.
    binding: 'direct',
    operations: { taskAlertRepair: TASK_OPERATION_REFS.taskAlertRepair },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskAlertRepair({
          params: { id: String(args.id), alertId: String(args.alertId) },
          body: { optionId: args.optionId, confirm: args.confirm },
        }),
      ),
  }),
  defineMcpTool({
    name: 'list_repair_options',
    title: 'List repair options for an alert',
    description:
      'The repair options a task alert offers, with their ids. repair_alert needs one of these ids — ' +
      'without this tool an MCP-only caller has no way to obtain one.',
    permissions: [],
    inputSchema: { id: taskId, alertId: z.string().min(1) },
    binding: 'direct',
    operations: { taskAlertRepairOptionsList: TASK_OPERATION_REFS.taskAlertRepairOptionsList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskAlertRepairOptionsList({
          params: { id: String(args.id), alertId: String(args.alertId) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'delete_task',
    title: 'Delete a task',
    description:
      'Permanently delete a task and its worktree. Irreversible. Requires the task name as confirmation, ' +
      'exactly as the web UI does — pass it in `confirm`.',
    permissions: ['tasks:delete'],
    inputSchema: {
      id: taskId,
      confirm: z.string().min(1).describe('The exact task name, to confirm the deletion'),
    },
    binding: 'direct',
    operations: { taskDelete: TASK_OPERATION_REFS.taskDelete },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskDelete({
          params: { id: String(args.id) },
          body: { confirm: args.confirm },
        }),
      ),
  }),
]

/**
 * RFC-247 AC-17 — refuse an upload-input workflow BEFORE anything is created.
 *
 * Upload inputs arrive over multipart and are written into the worktree; MCP
 * has no representation for a file, so such a launch cannot succeed. Checking
 * here rather than letting the route fail keeps the promise that matters: no
 * task row, no worktree, nothing to clean up.
 */
async function assertNoUploadInputs(
  workflowId: string,
  ctx: McpToolContext<{ readonly workflowGet: HttpOperationRef }>,
): Promise<void> {
  const res = await ctx.operations.workflowGet({ params: { id: workflowId } })
  if (res.status >= 400) throw new McpCallError(res)
  // `WorkflowInput` identifies a port by `key`, NOT `name` — an earlier version
  // read `.name`, so every refusal said "(?)" and the caller could not tell
  // which input was the problem. Typing against the shared schema here is what
  // makes the field name checkable instead of a string nobody re-reads.
  const inputs = (res.body as { definition?: { inputs?: WorkflowInput[] } })?.definition?.inputs
  const uploads = (inputs ?? []).filter((i) => i.kind === 'upload').map((i) => i.key)
  if (uploads.length > 0) {
    throw new Error(
      `this workflow takes file uploads (${uploads.join(', ')}), which cannot be supplied over MCP — ` +
        'launch it from the web UI instead. Every other input kind (text / enum / git / files) ' +
        'can be passed through `inputs`.',
    )
  }
}

export function createTaskExecutionMcpTools(deps: TaskExecutionMcpToolDependencies) {
  return mcpToolsByName([launchTaskTool(deps), ...TASK_TOOLS])
}
