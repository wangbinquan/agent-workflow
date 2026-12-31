// RFC-672 (RFC-294 S18 step 3, part two) — Collaboration's MCP tools, the human gates (D11 T18): the moments a run
// stops and waits for a person — clarifying questions, the task question board, clarify switches and reviews. Moved
// verbatim from `platform/mcp/tools.ts`; each binds the operation refs this module declares next to its routes
// (`../http/operationRefs`).
//
// `list_pending_gates` reads two lanes owned elsewhere — Task Execution's pending workgroup rooms (moved there by
// RFC-678) and Knowledge Evolution's fusions — whose refs the composition root hands in
// (`bootstrap/mcpToolContributions.ts`), which also puts these tools in their `tools/list` order (the workgroup-room
// and fusion tools sit between the clarify and review tools there, and `review_graph_limitations` before
// `submit_review`).

import { z } from 'zod'
import {
  ClarifyDecisionSchema,
  ClarifyRoundSchema,
  type ClarifyRound,
  clarifyQuestionSetKey,
  isMindmapRound,
  REVIEW_ANCHOR_QUOTE_MAX_CHARS,
  REVIEW_ANCHOR_SECTION_MAX_CHARS,
  REVIEW_COMMENT_TEXT_MAX_CHARS,
  REVIEW_DECISION_BATCH_COMMENTS_MAX,
  REVIEW_DECISION_BATCH_SELECTIONS_MAX,
  REVIEW_LIST_STATUS,
  ReviewBatchSelectionSchema,
  ReviewDecisionKindSchema,
  SubmitClarifyAnswersSchema,
  type SubmitReviewDecisionSchema,
  utf16MaxLength,
} from '@agent-workflow/shared'
import { defineMcpTool, McpCallError, mcpToolsByName, unwrap } from '@/platform/mcp/tools'
import type { HttpOperationRef } from '@/platform/operations/contracts'
import {
  CLARIFY_DIRECTIVE_OPERATION_REFS,
  CLARIFY_OPERATION_REFS,
  REVIEW_OPERATION_REFS,
  TASK_QUESTION_OPERATION_REFS,
} from '../http/operationRefs'

/** The other owners' operations `list_pending_gates` reads; the composition root hands them in. */
export interface CollaborationMcpToolDependencies {
  /** Task Execution's pending workgroup rooms (the `workgroupTasks` lane; RFC-678 moved the room there). */
  readonly pendingWorkgroups: HttpOperationRef
  /** Knowledge Evolution's fusions, read with `status: 'awaiting_approval'` (the `fusions` lane). */
  readonly fusions: HttpOperationRef
}

const taskId = z.string().min(1).describe('Task id (ULID), as returned by launch_task/list_tasks')

// -----------------------------------------------------------------------------
// Human gates (D11 T18) — the moments a run stops and waits for a person
// -----------------------------------------------------------------------------

// RFC-326 — the review gate is a complete surface over MCP: every
// `/api/reviews*` route has a named tool (the two-way guard in
// tests/architecture/rfc326-review-tool-route-guard.test.ts pins it, with
// `EXEMPT_REVIEW_ROUTES` naming the deliberate exceptions). Anchors are the
// simplified locator resolved server-side (design §2); writes carry the same
// wire shape as the REST route they dispatch to, so the service's refusals
// (candidates for an ambiguous quote, the missing-document rule of a
// multi-document round) reach the model verbatim through McpCallError.

const reviewNodeRunId = z
  .string()
  .min(1)
  .describe('Review node run id — the `nodeRunId` from list_pending_gates / list_reviews')

const reviewAudit = (args: Record<string, unknown>): { kind: string; id?: string } => ({
  kind: 'reviews',
  ...(typeof args.nodeRunId === 'string' && args.nodeRunId !== '' ? { id: args.nodeRunId } : {}),
})

/** The simplified locator (design §2.1) as tool arguments; all absent = document-level. */
const REVIEW_LOCATOR_INPUT_SCHEMA = {
  quote: z
    .string()
    .trim()
    .min(1)
    .check(utf16MaxLength(REVIEW_ANCHOR_QUOTE_MAX_CHARS))
    .optional()
    .describe(
      'Verbatim text copied from the document body (markdown markers included, e.g. the backticks of inline code). ' +
        'Omit every locator field to attach the comment to the document as a whole (its title line).',
    ),
  occurrence: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      '1-based occurrence number of `quote` counted over the WHOLE document (non-overlapping). ' +
        'Required only when the quote is ambiguous — the refusal lists every candidate with this number.',
    ),
  section: z
    .string()
    .trim()
    .min(1)
    .check(utf16MaxLength(REVIEW_ANCHOR_SECTION_MAX_CHARS))
    .optional()
    .describe(
      'Narrow the quote to one section: a heading text, a `#`-prefixed breadcrumb segment, or the full ' +
        '`# A > ## B` breadcrumb. The refusal names the sections the quote does occur under.',
    ),
  docVersionId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Which document, in a multi-document round (get_review lists them under `documents`). ' +
        'REQUIRED there — even for a one-item round. On a single-document review it is optional, ' +
        'but if you do pass one it must be THAT document: a value naming any other pending ' +
        'document is refused (404 doc-version-not-found), not ignored.',
    ),
}

const REVIEW_COMMENT_TEXT = z
  .string()
  .min(1)
  .check(utf16MaxLength(REVIEW_COMMENT_TEXT_MAX_CHARS))
  .describe('The comment body (markdown)')

/**
 * RFC-284 T28 discipline (see LAUNCH_TASK_INPUT_SCHEMA): the key set mirrors the
 * shared SubmitReviewDecisionSchema plus the tool's own `nodeRunId`, so a wire
 * key renamed in shared is a compile error here — the `decision` enum drifted
 * once (`iterate` vs the REST `iterated`) and made iterate-over-MCP impossible.
 */
const SUBMIT_REVIEW_INPUT_SCHEMA = {
  nodeRunId: reviewNodeRunId,
  decision: ReviewDecisionKindSchema.describe(
    'approved | iterated | rejected — the same values the REST route accepts (`iterate` is not one)',
  ),
  rejectReason: z.string().min(1).optional().describe('Required when decision is "rejected"'),
  reviewIteration: z
    .number()
    .int()
    .nonnegative()
    .describe('The `reviewIteration` get_review returned; a stale value is refused with 409'),
  comments: z
    .array(
      z.object({
        commentText: REVIEW_COMMENT_TEXT,
        ...REVIEW_LOCATOR_INPUT_SCHEMA,
      }),
    )
    .max(REVIEW_DECISION_BATCH_COMMENTS_MAX)
    .optional()
    .describe(
      'Comments written in the SAME transaction as the decision (same fields as add_review_comment). ' +
        'One invalid anchor refuses the whole call and nothing is written.',
    ),
  selections: z
    .array(ReviewBatchSelectionSchema)
    .max(REVIEW_DECISION_BATCH_SELECTIONS_MAX)
    .optional()
    .describe(
      'Multi-document rounds: accept / reject individual documents in the same transaction. ' +
        '`approved` requires every document to be decided (here or earlier).',
    ),
} satisfies Record<keyof z.input<typeof SubmitReviewDecisionSchema> | 'nodeRunId', z.ZodType>

function listPendingGatesTool(deps: CollaborationMcpToolDependencies) {
  return defineMcpTool({
    name: 'list_pending_gates',
    title: 'List everything waiting on a human',
    description:
      'Every gate that will not move on its own: reviews, clarifying questions, workgroup rooms and fusion ' +
      'approvals. Each lane reports independently — `complete: false` means one of them failed and its entry ' +
      'carries `{ok: false, error}`, so an empty lane is only trustworthy when that lane says `ok`. ' +
      'watch_task returns as soon as a task reaches one of these states.',
    permissions: [],
    inputSchema: {},
    audit: () => ({ kind: 'human-gates' }),
    binding: 'composite',
    operations: {
      reviewsList: REVIEW_OPERATION_REFS.reviewsList,
      clarifyList: CLARIFY_OPERATION_REFS.clarifyList,
      workgroupPendingList: deps.pendingWorkgroups,
      fusionsList: deps.fusions,
    },
    handler: async (_args, ctx) => {
      // RFC-329 —— per-lane failure, and `Promise.allSettled` alone does NOT give
      // it. The dispatcher resolves 4xx/5xx as a fulfilled DispatchResult (see
      // operation adapter); only `unwrap` turns those into a throw. So unwrap has to
      // happen INSIDE each lane, or a lane that 500s reports as an empty gate list
      // — the single most dangerous answer this tool can give, because "nothing is
      // waiting on you" is exactly what a model acts on by moving on.
      const lane = async (
        operation: HttpOperationRef,
        query?: Record<string, string>,
      ): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> => {
        try {
          return {
            ok: true,
            data: unwrap(await ctx.operations.dependency(operation, { query })),
          }
        } catch (err) {
          return { ok: false, error: err instanceof McpCallError ? err.code : 'error' }
        }
      }
      const [reviews, clarify, workgroupTasks, fusions] = await Promise.all([
        lane(REVIEW_OPERATION_REFS.reviewsList),
        lane(CLARIFY_OPERATION_REFS.clarifyList),
        lane(deps.pendingWorkgroups),
        lane(deps.fusions, { status: 'awaiting_approval' }),
      ])
      const lanes = { reviews, clarify, workgroupTasks, fusions }
      return { ...lanes, complete: Object.values(lanes).every((entry) => entry.ok) }
    },
  })
}

const GATE_TOOLS = [
  defineMcpTool({
    name: 'get_clarify_session',
    title: 'Read a clarifying question round',
    description:
      'The questions a node is waiting on, plus the current `iterationIndex` — pass that back to answer_clarify ' +
      'so a concurrent answer from someone else is detected instead of overwritten. In mindmap mode, also ' +
      'pass the returned `questionSetKey`; branch follow-up can append questions within the same iteration.',
    permissions: [],
    inputSchema: { nodeRunId: z.string().min(1) },
    binding: 'direct',
    operations: { clarifyGet: CLARIFY_OPERATION_REFS.clarifyGet },
    handler: async (args, ctx) => {
      const detail = unwrap(
        await ctx.operations.clarifyGet({ params: { nodeRunId: String(args.nodeRunId) } }),
      )
      const round = ClarifyRoundSchema.safeParse(detail)
      // Reason: the two casts narrow the route's already-validated response (`safeParse` above), not client input. The
      // raw `detail` is spread and hashed on purpose: `ClarifyRoundSchema` drops keys it does not declare, and the
      // question set key must hash the questions as the server stores them. Moved verbatim from `platform/mcp/tools.ts`
      // (RFC-672); allowlisted in `tests/routes-no-cast.test.ts`.
      return round.success && isMindmapRound(round.data.questions)
        ? {
            ...(detail as object),
            questionSetKey: clarifyQuestionSetKey((detail as ClarifyRound).questions),
          }
        : detail
    },
  }),
  defineMcpTool({
    name: 'answer_clarify',
    title: 'Answer clarifying questions',
    description:
      'Submit answers to a clarifying round. Two channels: by default (`defer` omitted) this answers the WHOLE ' +
      'round, seals it and lets the task continue. With `defer: true` it seals only the questions you answer ' +
      'into the dispatch board and does NOT advance the task — send them later with dispatch_task_questions. ' +
      'Include `ifMatchIteration` from get_clarify_session: without it, two answerers can silently overwrite ' +
      'each other. `directive: "stop"` answers and asks for no further rounds (it also flips this node’s ' +
      'clarify switch — see set_clarify_directive).',
    // RFC-329 A4 — this used to say 412. The route deliberately answers 409
    // (routes/clarify.ts header; ConflictError's category maps to 409 in
    // platform/http/errorResponse.ts), and a wrong status here sends the caller down the wrong
    // retry branch. `rfc329-mcp-dead-paths.test.ts` now pins the number in this
    // description to `httpStatusOf(new ConflictError(...))` so it cannot drift again.
    permissions: ['tasks:execute'],
    inputSchema: {
      nodeRunId: z.string().min(1),
      answers: z
        .array(z.record(z.string(), z.unknown()))
        .describe('One entry per question — see get_clarify_session for their shape'),
      ifMatchIteration: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('The iterationIndex you read; mismatched answers are refused with 409'),
      directive: z.enum(['continue', 'stop']).optional(),
      questionSetKey: SubmitClarifyAnswersSchema.shape.questionSetKey.describe(
        'In mindmap mode, send the questionSetKey from get_clarify_session to confirm the complete current question set.',
      ),
      // RFC-329 —— the control channel. The REST route has had these three since
      // RFC-128/136; this tool could not express any of them, so "answer some
      // questions now and let a colleague take the rest" was web-only. Note this
      // is the exact shape the guard's request-field dimension checks: a key the
      // route accepts and this schema omits is a silent capability gap, which is
      // precisely how these three went unnoticed.
      defer: z
        .boolean()
        .optional()
        .describe(
          'false / omitted = QUICK channel: answer the whole round, seal it, task continues. ' +
            'true = CONTROL channel: seal only the answered questions into the dispatch board ' +
            'WITHOUT advancing the task.',
        ),
      questionIds: z
        .array(z.string())
        .optional()
        .describe(
          'Control channel only: seal exactly these question ids and leave the siblings for ' +
            'someone else. Sending it without defer:true is REFUSED (clarify-question-ids-requires-defer), ' +
            'not silently ignored — on the quick channel it would strand the dropped questions.',
        ),
      resubmitQuestionIds: z
        .array(z.string())
        .optional()
        .describe(
          'Control channel only: the already-sealed questions you are deliberately OVERWRITING. ' +
            'Without this declaration a sealed question keeps its exactly-once refusal even here.',
        ),
    } satisfies Partial<
      Record<keyof z.input<typeof SubmitClarifyAnswersSchema> | 'nodeRunId', z.ZodType>
    >,
    binding: 'direct',
    operations: { clarifyAnswer: CLARIFY_OPERATION_REFS.clarifyAnswer },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.clarifyAnswer({
          params: { nodeRunId: String(args.nodeRunId) },
          body: {
            answers: args.answers,
            ifMatchIteration: args.ifMatchIteration,
            directive: args.directive,
            defer: args.defer,
            questionIds: args.questionIds,
            resubmitQuestionIds: args.resubmitQuestionIds,
            ...(args.questionSetKey === undefined ? {} : { questionSetKey: args.questionSetKey }),
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'list_task_questions',
    title: 'List the questions on a task’s board',
    description:
      'Every question entry on this task with its phase — pending assignment, staged for dispatch, or already ' +
      'sent. This is the board behind answer_clarify’s control channel. On an entry that is not sent yet, ' +
      '`goesOn` describes the finished wrapper around its node that runs again once the question is sent (null if ' +
      'there is none). It continues where it stopped; `loops[].moreRounds` is how many further rounds a loop may ' +
      'take. The wrapper that `startsOver` names runs all its nodes again instead: a workflow sync changed its ' +
      'structure (`structure-changed`), or it waits for `startsOver.nodeId`, a node before it whose result it has ' +
      'used and that runs first (`waits-for-node`) or has a question that is not sent yet (`waits-for-question`), or ' +
      'that node has run again since the wrapper finished (`node-ran-again`). `waitsFor` names a wrapper that ' +
      'continues, but only after `waitsFor.nodeId`, a node that a workflow sync put before it; its `reason` is ' +
      '`waits-for-node` or `waits-for-question` as well. `startsOverWithOthers` names a wrapper that starts over only ' +
      'if this question is sent together with the others on the board. ' +
      '`stepsAside` lists the wrappers behind that node that are still open: they merge what they have changed first ' +
      'and continue afterwards. Does not advance the run.',
    permissions: [],
    inputSchema: {
      id: taskId,
      sourceNodeId: z.string().min(1).optional().describe('Only questions raised by this node'),
      phase: z
        .string()
        .min(1)
        .optional()
        .describe('Filter by phase; an unknown value is refused (422), not ignored'),
    },
    audit: (args) => ({ kind: 'task-questions', id: String(args.id) }),
    binding: 'direct',
    operations: { taskQuestionsList: TASK_QUESTION_OPERATION_REFS.taskQuestionsList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskQuestionsList({
          params: { id: String(args.id) },
          query: {
            ...(typeof args.sourceNodeId === 'string' ? { sourceNodeId: args.sourceNodeId } : {}),
            ...(typeof args.phase === 'string' ? { phase: args.phase } : {}),
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'raise_task_question',
    title: 'Raise a question of your own on a task',
    description:
      'Add a question nobody asked for — the human-authored counterpart of an agent’s clarify round. ' +
      'It goes to the agent node `targetNodeId` and lands staged (ready for dispatch_task_questions). Does not ' +
      'advance the run on its own.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: taskId,
      title: z.string().min(1).describe('Short question title'),
      body: z.string().min(1).describe('The question itself'),
      targetNodeId: z
        .string()
        .min(1)
        .describe('The workflow agent node that should handle it; it must have run at least once'),
    },
    audit: (args) => ({ kind: 'task-questions', id: String(args.id) }),
    binding: 'direct',
    operations: { taskQuestionRaise: TASK_QUESTION_OPERATION_REFS.taskQuestionRaise },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskQuestionRaise({
          params: { id: String(args.id) },
          body: { title: args.title, body: args.body, targetNodeId: args.targetNodeId },
        }),
      ),
  }),
  defineMcpTool({
    name: 'confirm_task_question',
    title: 'Confirm a question entry',
    description: 'Accept a board entry as-is. Does not advance the run.',
    permissions: ['tasks:execute'],
    inputSchema: { id: taskId, entryId: z.string().min(1) },
    audit: (args) => ({ kind: 'task-questions', id: String(args.entryId) }),
    binding: 'direct',
    operations: { taskQuestionConfirm: TASK_QUESTION_OPERATION_REFS.taskQuestionConfirm },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskQuestionConfirm({
          params: { id: String(args.id), entryId: String(args.entryId) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'reassign_task_question',
    title: 'Route a question to a different node',
    description:
      'Point a board entry at another workflow node. The reply says what happened: `added-designer` (the ' +
      'question gained an upstream handler), `removed-designer` (back to a single card) or `moved-manual`. ' +
      'The asker entry is always kept. Does not advance the run.',
    permissions: ['tasks:update'],
    inputSchema: {
      id: taskId,
      entryId: z.string().min(1),
      targetNodeId: z.string().min(1).describe('The workflow node that should handle it'),
    },
    audit: (args) => ({ kind: 'task-questions', id: String(args.entryId) }),
    binding: 'direct',
    operations: { taskQuestionReassign: TASK_QUESTION_OPERATION_REFS.taskQuestionReassign },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskQuestionReassign({
          params: { id: String(args.id), entryId: String(args.entryId) },
          body: { targetNodeId: args.targetNodeId },
        }),
      ),
  }),
  defineMcpTool({
    name: 'stage_task_question',
    title: 'Move a question into the send queue',
    description:
      'Mark a board entry ready to go. It sits there until dispatch_task_questions sends every staged entry. ' +
      'Does not advance the run.',
    permissions: ['tasks:execute'],
    inputSchema: { id: taskId, entryId: z.string().min(1) },
    audit: (args) => ({ kind: 'task-questions', id: String(args.entryId) }),
    binding: 'direct',
    operations: { taskQuestionStage: TASK_QUESTION_OPERATION_REFS.taskQuestionStage },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskQuestionStage({
          params: { id: String(args.id), entryId: String(args.entryId) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'dispatch_task_questions',
    title: 'Send the staged questions and resume the task',
    description:
      'THIS IS THE STEP THAT RESUMES THE RUN. Sends every staged entry (or just `entryIds`) to their nodes. ' +
      'What a node cannot take yet is listed in `deferred`, and is sent by itself later. ' +
      'Sent together, they can make a finished wrapper start over that would otherwise continue: ' +
      '`startsOverWithOthers` in list_task_questions names it. ' +
      'HTTP 200 includes a durable `receipt`: question stamping, rerun minting, task release, and continuation ' +
      'admission committed atomically. A later engine wake is recovered from that continuation.',
    permissions: ['tasks:execute'],
    inputSchema: {
      id: taskId,
      entryIds: z
        .array(z.string())
        .optional()
        .describe('Restrict to these entries; omit to send everything staged'),
    },
    audit: (args) => ({ kind: 'task-questions', id: String(args.id) }),
    binding: 'direct',
    operations: { taskQuestionsDispatch: TASK_QUESTION_OPERATION_REFS.taskQuestionsDispatch },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.taskQuestionsDispatch({
          params: { id: String(args.id) },
          body: { entryIds: args.entryIds },
        }),
      ),
  }),
  defineMcpTool({
    name: 'list_clarify_directives',
    title: 'Read the per-node clarify switches',
    description:
      'Which nodes on this task are allowed to keep asking. Answering with `directive: "stop"` flips the ' +
      'asking node’s switch here, so this is where you verify a stop actually took.',
    permissions: [],
    inputSchema: { id: taskId },
    audit: (args) => ({ kind: 'clarify-directives', id: String(args.id) }),
    binding: 'direct',
    operations: { clarifyDirectivesList: CLARIFY_DIRECTIVE_OPERATION_REFS.clarifyDirectivesList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.clarifyDirectivesList({
          params: { id: String(args.id) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'set_clarify_directive',
    title: 'Turn one node’s clarifying on or off',
    description:
      'Set whether a node may raise further clarify rounds, WITHOUT answering anything. The other way to ' +
      'reach the same switch is answer_clarify with `directive` — that one answers the round as well. ' +
      'Both write the same single source of truth.',
    permissions: ['tasks:update'],
    inputSchema: {
      id: taskId,
      nodeId: z.string().min(1),
      directive: z.enum(['continue', 'stop']),
    },
    audit: (args) => ({ kind: 'clarify-directives', id: String(args.id) }),
    binding: 'direct',
    operations: { clarifyDirectiveSet: CLARIFY_DIRECTIVE_OPERATION_REFS.clarifyDirectiveSet },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.clarifyDirectiveSet({
          params: { id: String(args.id), nodeId: String(args.nodeId) },
          body: { directive: args.directive },
        }),
      ),
  }),
  defineMcpTool({
    name: 'save_clarify_draft',
    title: 'Save a draft answer others can see',
    description:
      'Park a work-in-progress answer on one question so co-answerers see it before anyone submits. ' +
      'LAST WRITE WINS per question — there is no revision fence, so a concurrent editor (web or MCP) ' +
      'silently replaces your draft. Drafts are not answers: nothing is sealed and the run does not move.',
    permissions: ['tasks:execute'],
    inputSchema: {
      nodeRunId: z.string().min(1),
      roundId: z.string().min(1),
      questionId: z.string().min(1),
      selectedOptionIndices: z.array(z.number().int().nonnegative()).max(64).optional(),
      customText: z.string().check(utf16MaxLength(65536)).optional(),
      // RFC-490 — the two skip statuses are reachable from here too, so say what they do.
      decision: ClarifyDecisionSchema.optional().describe(
        'Optional notes on the answer. `status` marks it "decided" or "provisional", or skips the ' +
          'question: "deferred" (deliberately left undecided for now) or "not-applicable". A skip ' +
          'counts only with no selected option and empty customText; sent together with an answer, ' +
          'the answer is saved and the skip status is dropped.',
      ),
    },
    audit: (args) => ({ kind: 'clarify-draft', id: String(args.nodeRunId) }),
    binding: 'direct',
    operations: { clarifyDraftSave: CLARIFY_OPERATION_REFS.clarifyDraftSave },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.clarifyDraftSave({
          params: { nodeRunId: String(args.nodeRunId) },
          body: {
            roundId: args.roundId,
            questionId: args.questionId,
            selectedOptionIndices: args.selectedOptionIndices ?? [],
            customText: args.customText ?? '',
            decision: args.decision,
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'list_reviews',
    title: 'List reviews, pending or decided',
    description:
      'Reviews across tasks, filtered by status (pending by default; `all`, `approved`, `rejected`, `iterated`), ' +
      'task or workflow. Use it to find the review of a specific task, including ones already decided; ' +
      'list_pending_gates is the shortcut for "everything waiting on me right now".',
    permissions: [],
    inputSchema: {
      status: z.enum(REVIEW_LIST_STATUS).optional().describe('Default: pending'),
      taskId: z.string().min(1).optional(),
      workflowId: z.string().min(1).optional(),
      limit: z.number().int().positive().max(500).optional().describe('Default 100, max 500'),
    },
    audit: () => ({ kind: 'reviews' }),
    binding: 'direct',
    operations: { reviewsList: REVIEW_OPERATION_REFS.reviewsList },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.reviewsList({
          query: {
            status: typeof args.status === 'string' ? args.status : undefined,
            taskId: typeof args.taskId === 'string' ? args.taskId : undefined,
            workflowId: typeof args.workflowId === 'string' ? args.workflowId : undefined,
            limit: typeof args.limit === 'number' ? String(args.limit) : undefined,
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'get_review',
    title: 'Read a pending review',
    description:
      'The document awaiting review (`currentBody`), its comments so far and the current `reviewIteration` — ' +
      'pass that back to submit_review. In a multi-document round `currentBody` is only the FIRST document: ' +
      '`documents[]` lists every item with its `docVersionId`; read the others with get_review_document.',
    permissions: [],
    inputSchema: { nodeRunId: reviewNodeRunId },
    audit: reviewAudit,
    binding: 'direct',
    operations: { reviewGet: REVIEW_OPERATION_REFS.reviewGet },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.reviewGet({
          params: { nodeRunId: String(args.nodeRunId) },
        }),
      ),
  }),
  defineMcpTool({
    name: 'get_review_document',
    title: 'Read one review document version',
    description:
      'The full body of one document of a review — any item of a multi-document round, or any earlier version ' +
      'from list_review_history — together with the comments that were attached to it at the time.',
    permissions: [],
    inputSchema: {
      nodeRunId: reviewNodeRunId,
      docVersionId: z
        .string()
        .min(1)
        .describe('A `docVersionId` from get_review or list_review_history'),
    },
    audit: reviewAudit,
    binding: 'direct',
    operations: { reviewDocumentGet: REVIEW_OPERATION_REFS.reviewDocumentGet },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.reviewDocumentGet({
          params: {
            nodeRunId: String(args.nodeRunId),
            versionId: String(args.docVersionId),
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'list_review_history',
    title: 'List the earlier versions and rounds of a review',
    description:
      'Every document version this review has seen (each with its decision and archived comments) and, for ' +
      'multi-document reviews, the per-round grouping. Read a version body with get_review_document.',
    permissions: [],
    inputSchema: { nodeRunId: reviewNodeRunId },
    audit: reviewAudit,
    binding: 'composite',
    operations: {
      reviewVersionsList: REVIEW_OPERATION_REFS.reviewVersionsList,
      reviewRoundsList: REVIEW_OPERATION_REFS.reviewRoundsList,
    },
    handler: async (args, ctx) => {
      const [versions, rounds] = await Promise.all([
        ctx.operations.reviewVersionsList({
          params: { nodeRunId: String(args.nodeRunId) },
        }),
        ctx.operations.reviewRoundsList({
          params: { nodeRunId: String(args.nodeRunId) },
        }),
      ])
      return { versions: unwrap(versions), rounds: unwrap(rounds) }
    },
  }),
  defineMcpTool({
    name: 'add_review_comment',
    title: 'Comment on a passage of a review document',
    description:
      'Attach a comment to a passage. Locate it by copying the text VERBATIM from the document body into `quote` ' +
      '(markdown markers included); add `occurrence` (the global 1-based number) or `section` when the quote ' +
      'is ambiguous — the refusal lists the candidates. No locator at all = a document-level comment on the ' +
      'title. A multi-document round requires `docVersionId`. The response carries `warnings` when the quote sits ' +
      'in a code block, spans blocks, or lies in a link target / HTML comment (then the web page cannot ' +
      'highlight it, though the comment still counts).',
    permissions: ['tasks:execute'],
    inputSchema: {
      nodeRunId: reviewNodeRunId,
      commentText: REVIEW_COMMENT_TEXT,
      ...REVIEW_LOCATOR_INPUT_SCHEMA,
    },
    audit: reviewAudit,
    binding: 'direct',
    operations: { reviewCommentAdd: REVIEW_OPERATION_REFS.reviewCommentAdd },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.reviewCommentAdd({
          params: { nodeRunId: String(args.nodeRunId) },
          body: {
            commentText: args.commentText,
            quote: args.quote,
            occurrence: args.occurrence,
            section: args.section,
            docVersionId: args.docVersionId,
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'update_review_comment',
    title: 'Edit the text of a review comment',
    description:
      'Replace the body of a comment while the review is still pending. Only the author may edit it ' +
      '(the task owner and administrators excepted); the anchor is kept as it was.',
    permissions: ['tasks:execute'],
    inputSchema: {
      nodeRunId: reviewNodeRunId,
      commentId: z.string().min(1).describe('The comment `id` from get_review'),
      commentText: REVIEW_COMMENT_TEXT,
    },
    audit: reviewAudit,
    binding: 'direct',
    operations: { reviewCommentUpdate: REVIEW_OPERATION_REFS.reviewCommentUpdate },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.reviewCommentUpdate({
          params: {
            nodeRunId: String(args.nodeRunId),
            commentId: String(args.commentId),
          },
          body: { commentText: args.commentText },
        }),
      ),
  }),
  defineMcpTool({
    name: 'delete_review_comment',
    title: 'Delete a review comment',
    description:
      'Remove a comment from a pending review. Only the author may delete it (the task owner and ' +
      'administrators excepted). Comments already archived by a decision cannot be deleted.',
    permissions: ['tasks:execute'],
    inputSchema: {
      nodeRunId: reviewNodeRunId,
      commentId: z.string().min(1).describe('The comment `id` from get_review'),
    },
    audit: reviewAudit,
    binding: 'direct',
    operations: { reviewCommentDelete: REVIEW_OPERATION_REFS.reviewCommentDelete },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.reviewCommentDelete({
          params: {
            nodeRunId: String(args.nodeRunId),
            commentId: String(args.commentId),
          },
        }),
      ),
  }),
  defineMcpTool({
    name: 'set_review_document_selection',
    title: 'Accept or reject one document of a multi-document review',
    description:
      'Multi-document rounds only: mark one document `accepted` or `not_accepted`. This does not advance the ' +
      'task — submit_review does, and `approved` needs every document decided. The same choice can ride on ' +
      'submit_review as `selections[]` in one transaction.',
    permissions: ['tasks:execute'],
    inputSchema: {
      nodeRunId: reviewNodeRunId,
      docVersionId: z.string().min(1).describe('A `docVersionId` from get_review'),
      selection: z.enum(['accepted', 'not_accepted']),
    },
    audit: reviewAudit,
    binding: 'direct',
    operations: { reviewSelectionSet: REVIEW_OPERATION_REFS.reviewSelectionSet },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.reviewSelectionSet({
          params: {
            nodeRunId: String(args.nodeRunId),
            docVersionId: String(args.docVersionId),
          },
          body: { selection: args.selection },
        }),
      ),
  }),
  defineMcpTool({
    name: 'submit_review',
    title: 'Approve, iterate or reject a review',
    description:
      'Decide a pending review, optionally with comments and per-document selections in the same transaction: ' +
      'one invalid entry refuses the whole call and nothing is written. `rejected` requires `rejectReason`; ' +
      '`iterated` sends the comments back to the authoring agent for another round. `reviewIteration` must ' +
      'match what get_review returned, so a decision made against a stale version is refused rather than ' +
      'applied. If the call fails after a worktree rollback, re-issue the SAME decision — the rollback is ' +
      'idempotent and the documents are still pending.',
    permissions: ['tasks:execute'],
    inputSchema: SUBMIT_REVIEW_INPUT_SCHEMA,
    audit: reviewAudit,
    binding: 'direct',
    operations: { reviewSubmit: REVIEW_OPERATION_REFS.reviewSubmit },
    handler: async (args, ctx) =>
      unwrap(
        await ctx.operations.reviewSubmit({
          params: { nodeRunId: String(args.nodeRunId) },
          body: {
            decision: args.decision,
            rejectReason: args.rejectReason,
            reviewIteration: args.reviewIteration,
            comments: args.comments,
            selections: args.selections,
          },
        }),
      ),
  }),
]

export function createCollaborationMcpTools(deps: CollaborationMcpToolDependencies) {
  return mcpToolsByName([listPendingGatesTool(deps), ...GATE_TOOLS])
}
