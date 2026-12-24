// RFC-164 PR-2 — workgroup runtime shapes: the task-level config snapshot,
// assignment / message DTO enums, and the group-specific envelope port
// payloads (design §1.3-1.5 / §5).
//
// The engine (PR-3) mints member runs whose protocol block is generated from
// these schemas — a member agent's own `outputs` declaration does NOT apply
// inside a workgroup task; the workgroup port set below replaces it.
//
// Member addressing inside payloads uses `displayName` tokens (never user
// ids — RFC-099 prompt-isolation invariant, design §11).

import { z } from 'zod'
import { utf16MaxLength } from './utf16Length'
import {
  buildBatchShardKey,
  buildMsgShardKey,
  parseBatchShardKey,
  parseMsgShardKey,
  WorkgroupMemberDisplayNameSchema,
  WorkgroupMemberTypeSchema,
  WorkgroupModeSchema,
  WorkgroupOutputContractSchema,
  WorkgroupSwitchesSchema,
} from './workgroup'
export { buildBatchShardKey, buildMsgShardKey, parseBatchShardKey, parseMsgShardKey }

// ---------------------------------------------------------------------------
// Task-level config snapshot (tasks.workgroup_config_json, design §1.3)
// ---------------------------------------------------------------------------

export const WorkgroupRuntimeMemberSchema = z.object({
  /** Member id frozen at launch (workgroup_members.id at snapshot time). */
  id: z.string().min(1),
  memberType: WorkgroupMemberTypeSchema,
  agentName: z.string().nullable(),
  /**
   * RFC-223 (PR-3a) — the CANONICAL agent reference frozen at launch, taken
   * from the workgroup member and checked to exist (backend task-execution/application/launch/taskLaunchArms.ts).
   * The engine resolves the member's agent BY THIS ID (rename-safe, ABA-safe); `agentName` is kept for
   * display only. Optional so pre-RFC-223 task config snapshots still parse;
   * migration 0113 stamps it (real id never re-derivable → the quarantine
   * sentinel). A member with no `agentId` is unresolvable (fails closed).
   */
  agentId: z.string().nullable().optional(),
  /** Human member's users.id — server-side routing/audit only, never injected. */
  userId: z.string().nullable(),
  displayName: WorkgroupMemberDisplayNameSchema,
  roleDesc: z.string(),
})
export type WorkgroupRuntimeMember = z.infer<typeof WorkgroupRuntimeMemberSchema>

/**
 * The runtime copy the task owns (launch snapshot + mid-run edits, design
 * §8.4). The engine reads THIS, never the workgroups resource row.
 */
export const WorkgroupRuntimeConfigSchema = z.object({
  workgroupId: z.string().min(1),
  workgroupName: z.string().min(1),
  mode: WorkgroupModeSchema,
  /** Optional only so pre-RFC-274 frozen task snapshots remain readable. */
  outputContract: WorkgroupOutputContractSchema.optional(),
  /** Member id (of `members[]`) — non-null iff mode='leader_worker'. */
  leaderMemberId: z.string().nullable(),
  switches: WorkgroupSwitchesSchema,
  maxRounds: z.number().int().positive(),
  completionGate: z.boolean(),
  // RFC-207「反问预算」— optional so pre-RFC-207 task snapshots (no field) still
  // parse; the ONE fallback lives in resolveClarifyBudget (schemas/workgroup.ts),
  // never a bare `?? 3` at a read site — the dispatch-time invite gate and the
  // envelope-time accept gate must never disagree.
  clarifyBudget: z.number().int().min(0).max(50).optional(),
  // RFC-185 D4 — opt-in leader fan-out; optional so pre-RFC-185 task snapshots
  // parse as fan-out-off (protocol render site coalesces `=== true`).
  fanOut: z.boolean().optional(),
  instructions: z.string(),
  /** Launch goal text — the group's mission statement, injected every turn. */
  goal: z.string(),
  members: z.array(WorkgroupRuntimeMemberSchema).min(1),
})
export type WorkgroupRuntimeConfig = z.infer<typeof WorkgroupRuntimeConfigSchema>

/** RFC-395: launch facts remain fixed while the task-owned runtime copy can be edited. */
export const WorkgroupLaunchConfigSchema = WorkgroupRuntimeConfigSchema.pick({
  workgroupId: true,
  workgroupName: true,
  mode: true,
  goal: true,
  leaderMemberId: true,
})
export type WorkgroupLaunchConfig = z.infer<typeof WorkgroupLaunchConfigSchema>

/** Individual launch fields retain the existing tolerant display/dispatch reads. */
export interface TaskWorkgroupLaunchConfig {
  readonly workgroupId: WorkgroupLaunchConfig['workgroupId'] | null
  readonly workgroupName: WorkgroupLaunchConfig['workgroupName'] | null
  readonly mode: string | null
  readonly goal: WorkgroupLaunchConfig['goal'] | null
  readonly leaderMemberId: WorkgroupLaunchConfig['leaderMemberId']
}

type TaskWorkgroupJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly TaskWorkgroupJsonValue[]
  | TaskWorkgroupJsonObject

interface TaskWorkgroupJsonObject {
  readonly [key: string]: TaskWorkgroupJsonValue
}

export interface TaskWorkgroupRuntimeConfig {
  readonly config: WorkgroupRuntimeConfig | null
  /** Keep unknown fields for room edits and partial historical configs for clarify. */
  readonly raw: TaskWorkgroupJsonObject | null
  /** II-a CAS token is the exact stored text, including whitespace and unknown keys. */
  readonly revision: string | null
}

export interface TaskWorkgroupConfig {
  readonly launch: TaskWorkgroupLaunchConfig
  readonly runtime: TaskWorkgroupRuntimeConfig
}

function parseTaskWorkgroupJson(stored: string | null | undefined): TaskWorkgroupJsonObject | null {
  try {
    const value: unknown = stored == null ? null : JSON.parse(stored)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as TaskWorkgroupJsonObject)
      : null
  } catch {
    // Missing/corrupt configuration keeps each consumer's existing fallback.
    return null
  }
}

function projectTaskWorkgroupLaunch(
  raw: TaskWorkgroupJsonObject | null,
): TaskWorkgroupLaunchConfig {
  const text = (key: keyof WorkgroupLaunchConfig): string | null => {
    const value = raw?.[key]
    return typeof value === 'string' && value.length > 0 ? value : null
  }
  return {
    workgroupId: text('workgroupId'),
    workgroupName: text('workgroupName'),
    mode: typeof raw?.mode === 'string' ? raw.mode : null,
    goal: text('goal'),
    leaderMemberId: text('leaderMemberId'),
  }
}

/** Lists read launch display fields without validating the editable runtime document. */
export function decodeTaskWorkgroupLaunchConfig(
  stored: string | null | undefined,
): TaskWorkgroupLaunchConfig {
  return projectTaskWorkgroupLaunch(parseTaskWorkgroupJson(stored))
}

/** Pure source reader, also usable by the II-b converter without a database. */
export function decodeTaskWorkgroupConfig(stored: string | null | undefined): TaskWorkgroupConfig {
  const raw = parseTaskWorkgroupJson(stored)
  const runtime = WorkgroupRuntimeConfigSchema.safeParse(raw)
  return {
    launch: projectTaskWorkgroupLaunch(raw),
    runtime: {
      config: runtime.success ? runtime.data : null,
      raw,
      revision: stored ?? null,
    },
  }
}

/** Epoch-1 whole-row adapter shared by the task and workgroup contexts. */
export function taskWorkgroupConfigFromRow(row: { readonly workgroupConfigJson?: string | null }) {
  return decodeTaskWorkgroupConfig(row.workgroupConfigJson)
}

export function workgroupLaunchMode(config: TaskWorkgroupLaunchConfig | null | undefined) {
  const mode = WorkgroupModeSchema.safeParse(config?.mode)
  return mode.success ? mode.data : null
}

// ---------------------------------------------------------------------------
// Assignment / message enums + DTOs (workgroup_assignments / _messages)
// ---------------------------------------------------------------------------

export const WORKGROUP_ASSIGNMENT_STATUSES = [
  'open', // fc: on the shared list, unclaimed
  'dispatched', // assigned, member run not started yet (human: awaiting delivery)
  'running', // agent member run in flight
  'awaiting_human', // agent run parked on a clarify round
  'delivered', // human member delivered; result awaits next-turn consumption
  'done',
  'failed',
  'canceled',
] as const
export const WorkgroupAssignmentStatusSchema = z.enum(WORKGROUP_ASSIGNMENT_STATUSES)
export type WorkgroupAssignmentStatus = z.infer<typeof WorkgroupAssignmentStatusSchema>

export const WORKGROUP_ASSIGNMENT_SOURCES = ['leader', 'human', 'self_claim', 'system'] as const
export const WorkgroupAssignmentSourceSchema = z.enum(WORKGROUP_ASSIGNMENT_SOURCES)
export type WorkgroupAssignmentSource = z.infer<typeof WorkgroupAssignmentSourceSchema>

export const WorkgroupAssignmentSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  round: z.number().int().nonnegative(),
  source: WorkgroupAssignmentSourceSchema,
  createdByRunId: z.string().nullable(),
  /** Audit-only (source='human'); never injected into prompts (design §11). */
  createdByUserId: z.string().nullable(),
  assigneeMemberId: z.string().nullable(),
  title: z.string(),
  briefMd: z.string(),
  status: WorkgroupAssignmentStatusSchema,
  nodeRunId: z.string().nullable(),
  resultMessageId: z.string().nullable(),
  dedupKey: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type WorkgroupAssignment = z.infer<typeof WorkgroupAssignmentSchema>

export const WORKGROUP_MESSAGE_AUTHOR_KINDS = ['member', 'human', 'system'] as const
export const WorkgroupMessageAuthorKindSchema = z.enum(WORKGROUP_MESSAGE_AUTHOR_KINDS)
export type WorkgroupMessageAuthorKind = z.infer<typeof WorkgroupMessageAuthorKindSchema>

export const WORKGROUP_MESSAGE_KINDS = [
  'chat', // plain talk (blackboard / directed via mentions)
  'dispatch', // assignment card anchor (leader / human @-dispatch)
  'result', // agent member result summary
  'delivery', // human member delivery
  'decision', // leader decision (done summary)
  'system', // round markers, config changes, gate events, warnings
  // RFC-217 D3/§7 — leader idle-nudge marker. Previously a 'system' message
  // whose EXACT bodyMd equalled WG_NUDGE_BODY doubled as the idle-round
  // counter (string-equality protocol); a copy tweak would silently reset the
  // leader-idle park. The counter now keys on this kind; the body is free text.
  'nudge',
] as const
export const WorkgroupMessageKindSchema = z.enum(WORKGROUP_MESSAGE_KINDS)
export type WorkgroupMessageKind = z.infer<typeof WorkgroupMessageKindSchema>

export const WORKGROUP_SYSTEM_TEMPLATE_KEYS = [
  'assignmentAgentUnresolvable',
  'assignmentFailed',
  'assignmentProtocolViolation',
  'assignmentReportedFailed',
  'assignmentCanceledByMember',
  'messageTurnFailed',
  'freeCollabConverged',
  'freeCollabConvergedEmpty',
  'leaderNudge',
  'maxRoundsFailed',
  'freeCollabDeadlock',
  'internalDriveError',
  'completionGateWaiting',
  'zeroDeltaDone',
  'leaderAgentUnresolvable',
  'roundCapDispatchIgnored',
  'tasksAddRejected',
  'duplicateTasksDropped',
  'visibilityMessagesDropped',
  'batchAgentUnresolvable',
  'batchFailed',
  'batchProtocolViolation',
] as const
export const WorkgroupSystemTemplateKeySchema = z.enum(WORKGROUP_SYSTEM_TEMPLATE_KEYS)
export type WorkgroupSystemTemplateKey = z.infer<typeof WorkgroupSystemTemplateKeySchema>

const TemplateTitleSchema = z.string().check(utf16MaxLength(200))
const TemplateMemberSchema = z.string().check(utf16MaxLength(64))
const TemplateDetailSchema = z.string().check(utf16MaxLength(65536))

export const WorkgroupSystemTemplateSchema = z.discriminatedUnion('key', [
  z.object({
    key: z.literal('assignmentAgentUnresolvable'),
    params: z.object({ title: TemplateTitleSchema, member: TemplateMemberSchema }).strict(),
  }),
  z.object({
    key: z.literal('assignmentFailed'),
    params: z.object({ title: TemplateTitleSchema, detail: TemplateDetailSchema }).strict(),
  }),
  z.object({
    key: z.literal('assignmentProtocolViolation'),
    params: z.object({ title: TemplateTitleSchema, detail: TemplateDetailSchema }).strict(),
  }),
  z.object({
    key: z.literal('assignmentReportedFailed'),
    params: z
      .object({
        title: TemplateTitleSchema,
        member: TemplateMemberSchema,
        detail: TemplateDetailSchema,
      })
      .strict(),
  }),
  z.object({
    key: z.literal('assignmentCanceledByMember'),
    params: z.object({ title: TemplateTitleSchema }).strict(),
  }),
  z.object({
    key: z.literal('messageTurnFailed'),
    params: z.object({ member: TemplateMemberSchema, detail: TemplateDetailSchema }).strict(),
  }),
  z.object({
    key: z.literal('freeCollabConverged'),
    params: z
      .object({ count: z.number().int().positive(), details: TemplateDetailSchema })
      .strict(),
  }),
  z.object({ key: z.literal('freeCollabConvergedEmpty'), params: z.object({}).strict() }),
  z.object({ key: z.literal('leaderNudge'), params: z.object({}).strict() }),
  z.object({
    key: z.literal('maxRoundsFailed'),
    params: z.object({ maxRounds: z.number().int().positive() }).strict(),
  }),
  z.object({ key: z.literal('freeCollabDeadlock'), params: z.object({}).strict() }),
  z.object({
    key: z.literal('internalDriveError'),
    params: z.object({ item: TemplateTitleSchema, detail: TemplateDetailSchema }).strict(),
  }),
  z.object({
    key: z.literal('completionGateWaiting'),
    params: z.object({ summary: TemplateDetailSchema }).strict(),
  }),
  z.object({
    key: z.literal('zeroDeltaDone'),
    params: z.object({ count: z.number().int().positive() }).strict(),
  }),
  z.object({
    key: z.literal('leaderAgentUnresolvable'),
    params: z.object({ member: TemplateMemberSchema }).strict(),
  }),
  z.object({ key: z.literal('roundCapDispatchIgnored'), params: z.object({}).strict() }),
  z.object({
    key: z.literal('tasksAddRejected'),
    params: z.object({ member: TemplateMemberSchema, detail: TemplateDetailSchema }).strict(),
  }),
  z.object({
    key: z.literal('duplicateTasksDropped'),
    params: z.object({ count: z.number().int().positive(), member: TemplateMemberSchema }).strict(),
  }),
  z.object({
    key: z.literal('visibilityMessagesDropped'),
    params: z.object({ count: z.number().int().positive(), member: TemplateMemberSchema }).strict(),
  }),
  z.object({
    key: z.literal('batchAgentUnresolvable'),
    params: z.object({ member: TemplateMemberSchema }).strict(),
  }),
  z.object({
    key: z.literal('batchFailed'),
    params: z
      .object({
        count: z.number().int().positive(),
        member: TemplateMemberSchema,
        detail: TemplateDetailSchema,
      })
      .strict(),
  }),
  z.object({
    key: z.literal('batchProtocolViolation'),
    params: z.object({ member: TemplateMemberSchema, detail: TemplateDetailSchema }).strict(),
  }),
])
export type WorkgroupSystemTemplate = z.infer<typeof WorkgroupSystemTemplateSchema>

export const WorkgroupMessageSchema = z
  .object({
    id: z.string(),
    taskId: z.string(),
    round: z.number().int().nonnegative(),
    authorKind: WorkgroupMessageAuthorKindSchema,
    authorMemberId: z.string().nullable(),
    /** Audit/UI only; the room shows the user, prompts see nothing (design §11). */
    authorUserId: z.string().nullable(),
    kind: WorkgroupMessageKindSchema,
    bodyMd: z.string(),
    /** Rolling-deploy wire: unknown future keys remain renderable via bodyMd fallback. */
    templateKey: z.string().min(1).check(utf16MaxLength(64)).nullable().optional(),
    templateParams: z.record(z.string(), z.unknown()).nullable().optional(),
    /** Parsed @-mention member ids. */
    mentionMemberIds: z.array(z.string()),
    assignmentId: z.string().nullable(),
    /** RFC-229 — direct parent message for message-triggered member output. */
    triggerMessageId: z.string().nullable().default(null),
    createdAt: z.number().int(),
  })
  .superRefine((message, ctx) => {
    const key = message.templateKey ?? null
    const params = message.templateParams ?? null
    if ((key === null) !== (params === null)) {
      ctx.addIssue({ code: 'custom', message: 'templateKey and templateParams must pair' })
    }
    if (key !== null && message.authorKind !== 'system') {
      ctx.addIssue({ code: 'custom', message: 'only system messages may carry a template' })
    }
  })
export type WorkgroupMessage = z.infer<typeof WorkgroupMessageSchema>

// ---------------------------------------------------------------------------
// Per-member current run (RFC-179) — room runtime visibility. Derived + read-only:
// maps a member to its current / most-recent host node_run so the room can make
// each member clickable (→ Session drawer) and show an executing indicator.
// Never enters a prompt (design §11 prompt-isolation) — UI/room rendering only.
// ---------------------------------------------------------------------------

/** Which turn kind a host run represents (rerun_cause classification). */
export const WORKGROUP_RUN_KINDS = ['leader-round', 'assignment', 'message-turn'] as const
export const WorkgroupRunKindSchema = z.enum(WORKGROUP_RUN_KINDS)
export type WorkgroupRunKind = z.infer<typeof WorkgroupRunKindSchema>

/**
 * A member's current session run (RFC-179 §2.1). `running` wins; else the most
 * recent terminal run; else the member has none (`memberRuns[id]` is null).
 * `triggerMessageId` is the @-mention that woke a message-turn (null otherwise),
 * driving the room's per-message「执行中」pill (design §5).
 */
export const WorkgroupMemberCurrentRunSchema = z.object({
  nodeRunId: z.string(),
  status: z.string(),
  kind: WorkgroupRunKindSchema,
  triggerMessageId: z.string().nullable(),
})
export type WorkgroupMemberCurrentRun = z.infer<typeof WorkgroupMemberCurrentRunSchema>

/**
 * RFC-182 — one host turn in the room's full execution history (`runHistory`
 * on the room aggregate, ascending by NodeRun mint seq (legacy NULL rows use id)). Derived +
 * read-only; NEVER enters a prompt. `memberRuns` is a projection of this list
 * (running wins, else newest), so the two can never drift.
 */
export const WorkgroupRunEntrySchema = z.object({
  nodeRunId: z.string(),
  memberId: z.string(),
  /** Frozen at derivation; null when the member was removed mid-run
   *  (design-gate P2 — the UI renders a tombstone label, never a blank). */
  displayName: z.string().nullable(),
  kind: WorkgroupRunKindSchema,
  status: z.string(),
  /** Leader rounds carry their 1-based ordinal (countRoundsUsed semantics) so
   *  the room timeline can place the card under its round divider; others null. */
  round: z.number().int().nullable(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  triggerMessageId: z.string().nullable(),
  /** kind==='assignment' → the assignment id (= shardKey); else null. */
  assignmentId: z.string().nullable(),
  /** RFC-181 C — a clarify-forbidden closure surfaced as a display note
   *  (backend derives it from the run's failure columns; the protocol string
   *  never crosses the wire). */
  note: z.enum(['clarify-suppressed']).nullable(),
})
export type WorkgroupRunEntry = z.infer<typeof WorkgroupRunEntrySchema>

// ---------------------------------------------------------------------------
// Envelope ports (design §5) — generated protocol replaces agent outputs
// ---------------------------------------------------------------------------

export const WG_PORT_ASSIGNMENTS = 'wg_assignments'
export const WG_PORT_MESSAGES = 'wg_messages'
export const WG_PORT_DECISION = 'wg_decision'
export const WG_PORT_RESULT = 'wg_result'
export const WG_PORT_TASKS_ADD = 'wg_tasks_add'
/** RFC-215 — fc 任务批 run 的逐卡汇报端口（wg_result 仍属消息回合/lw worker）。 */
export const WG_PORT_TASK_RESULTS = 'wg_task_results'

/** RFC-215 — fc 批量认领单批上限（design §2.2；v1 常数，后续可升级为配置）。 */
export const WG_FC_CLAIM_BATCH_LIMIT = 5

/** Per-turn safety caps (design §12 消息风暴). */
export const WG_MAX_ASSIGNMENTS_PER_TURN = 16
export const WG_MAX_MESSAGES_PER_TURN = 16
export const WG_MAX_TASKS_ADD_PER_TURN = 32

/**
 * RFC-185 端到端实测暴露的普适摩擦（task 01KXFXVEBDS8SRGRPGFCDP7BXB）：roster
 * 块把成员渲染成 `- @writer (…)`、dispatch 消息也是 @member 风格，模型照抄时
 * 给 member/to 带上 `@` 前缀，而 displayName schema 禁 @ → 整 port 被拒、白烧
 * 一次协议重试（实测中重试轮输出进一步崩坏直接 fatal）。展示格式诱导的前缀在
 * schema 管道里剥除后再走原校验（displayName 自身不允许含 @，无歧义）；
 * roster / fan-out-dup 校验因此都在规范化后的裸名上进行。
 */
const WgMemberRefSchema = z
  .string()
  .transform((s) => s.replace(/^@/, ''))
  .pipe(WorkgroupMemberDisplayNameSchema)

export const WgAssignmentItemSchema = z.object({
  /** Target member displayName (roster token; a copied leading @ is stripped). */
  member: WgMemberRefSchema,
  title: z.string().trim().min(1).check(utf16MaxLength(200)),
  /** Task brief — objective / expected output / boundaries (design §5). */
  brief: z.string().min(1).check(utf16MaxLength(16384)),
})
export type WgAssignmentItem = z.infer<typeof WgAssignmentItemSchema>
export const WgAssignmentsPortSchema = z
  .array(WgAssignmentItemSchema)
  .max(WG_MAX_ASSIGNMENTS_PER_TURN)

export const WgMessageItemSchema = z.object({
  /** Target member displayName, or null = blackboard broadcast. */
  to: WgMemberRefSchema.nullable(),
  body: z.string().trim().min(1).check(utf16MaxLength(8192)),
})
export type WgMessageItem = z.infer<typeof WgMessageItemSchema>
export const WgMessagesPortSchema = z.array(WgMessageItemSchema).max(WG_MAX_MESSAGES_PER_TURN)

export const WgDecisionSchema = z
  .object({
    action: z.enum(['continue', 'done']),
    /** Group summary — REQUIRED when action='done' (becomes the decision message). */
    summary: z.string().trim().check(utf16MaxLength(65536)).optional(),
  })
  .superRefine((d, ctx) => {
    if (d.action === 'done' && (d.summary === undefined || d.summary.length === 0)) {
      ctx.addIssue({ code: 'custom', message: "decision 'done' requires a non-empty summary" })
    }
  })
export type WgDecision = z.infer<typeof WgDecisionSchema>

export const WgResultSchema = z.object({
  summary: z.string().trim().min(1).check(utf16MaxLength(16384)),
  detail: z.string().check(utf16MaxLength(65536)).optional(),
})
export type WgResult = z.infer<typeof WgResultSchema>

/**
 * RFC-215 — 批 run 的逐卡结果（design §6.1）。`task` 是 prompt 里 `### Task k`
 * 的批内序号（1 起），不让模型抄 ULID；`status:'failed'` = agent 自报该卡无法
 * 完成（回 open 计预算），缺省 done。
 */
export const WgTaskResultItemSchema = z.object({
  task: z.number().int().min(1),
  status: z.enum(['done', 'failed']).default('done'),
  summary: z.string().trim().min(1).check(utf16MaxLength(16384)),
  detail: z.string().check(utf16MaxLength(65536)).optional(),
})
export type WgTaskResultItem = z.infer<typeof WgTaskResultItemSchema>
export const WgTaskResultsPortSchema = z.array(WgTaskResultItemSchema).max(WG_FC_CLAIM_BATCH_LIMIT)

export const WgTaskAddItemSchema = z.object({
  title: z.string().trim().min(1).check(utf16MaxLength(200)),
  brief: z.string().check(utf16MaxLength(16384)).default(''),
})
export type WgTaskAddItem = z.infer<typeof WgTaskAddItemSchema>
export const WgTasksAddPortSchema = z.array(WgTaskAddItemSchema).max(WG_MAX_TASKS_ADD_PER_TURN)

// ---------------------------------------------------------------------------
// Port parsing (JSON text from the envelope → validated payload)
// ---------------------------------------------------------------------------

export type WgPortParseResult<T> = { ok: true; value: T } | { ok: false; errors: string[] }

function parseJsonPort<S extends z.ZodType>(
  schema: S,
  raw: string,
): WgPortParseResult<z.output<S>> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return {
      ok: false,
      errors: [`invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
    }
  }
  const r = schema.safeParse(parsed)
  if (!r.success) {
    return {
      ok: false,
      errors: r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    }
  }
  return { ok: true, value: r.data as z.output<S> }
}

/**
 * Validate member displayName references against the roster. Unknown names
 * reject the WHOLE port (dispatch atomicity, design §5) — the engine turns
 * this into a malformed-retry with the error list injected.
 */
function unknownMembers(
  names: ReadonlyArray<string | null>,
  roster: ReadonlySet<string>,
): string[] {
  const missing = new Set<string>()
  for (const n of names) {
    if (n !== null && !roster.has(n)) missing.add(n)
  }
  return [...missing]
}

export function parseWgAssignmentsPort(
  raw: string,
  rosterDisplayNames: ReadonlySet<string>,
  opts: { allowSameMemberFanOut?: boolean } = {},
): WgPortParseResult<WgAssignmentItem[]> {
  // @-prefix tolerance lives in WgMemberRefSchema — `r.value` is already
  // normalized to bare roster names here.
  const r = parseJsonPort(WgAssignmentsPortSchema, raw)
  if (!r.ok) return r
  const missing = unknownMembers(
    r.value.map((a) => a.member),
    rosterDisplayNames,
  )
  if (missing.length > 0) {
    return { ok: false, errors: missing.map((m) => `unknown member '${m}'`) }
  }
  // RFC-185 D4 (Codex T6 impl-gate P1) — fan-out OFF is a HARD guarantee, not
  // a prompt suggestion: unless the group opted in (the engine passes
  // allowSameMemberFanOut from the frozen config's fanOut), a leader emitting
  // the SAME member twice is a protocol violation rejected whole — the same
  // malformed-retry channel as unknown members — so the fixed one-entry-per-
  // member mode can never be broken by model self-restraint failing. Deny is
  // the DEFAULT so a future call site that forgets the flag fails closed.
  if (opts.allowSameMemberFanOut !== true) {
    const seen = new Set<string>()
    const dup = new Set<string>()
    for (const a of r.value) {
      if (seen.has(a.member)) dup.add(a.member)
      seen.add(a.member)
    }
    if (dup.size > 0) {
      return {
        ok: false,
        errors: [...dup].map(
          (m) =>
            `duplicate member '${m}' — fan-out is disabled in this group; dispatch at most ONE assignment per member per turn`,
        ),
      }
    }
  }
  return r
}

export function parseWgMessagesPort(
  raw: string,
  rosterDisplayNames: ReadonlySet<string>,
): WgPortParseResult<WgMessageItem[]> {
  // @-prefix tolerance lives in WgMemberRefSchema (null = blackboard).
  const r = parseJsonPort(WgMessagesPortSchema, raw)
  if (!r.ok) return r
  const missing = unknownMembers(
    r.value.map((m) => m.to),
    rosterDisplayNames,
  )
  if (missing.length > 0) {
    return { ok: false, errors: missing.map((m) => `unknown member '${m}'`) }
  }
  return r
}

export function parseWgDecisionPort(raw: string): WgPortParseResult<WgDecision> {
  return parseJsonPort(WgDecisionSchema, raw)
}

export function parseWgResultPort(raw: string): WgPortParseResult<WgResult> {
  return parseJsonPort(WgResultSchema, raw)
}

export function parseWgTasksAddPort(raw: string): WgPortParseResult<WgTaskAddItem[]> {
  return parseJsonPort(WgTasksAddPortSchema, raw)
}

/**
 * RFC-215 — 批 run 逐卡汇报解析（design §6.1）。序号越界/重复整 port 拒绝
 * （malformed-retry 语义，与派单原子性同理）；**缺卡不是解析错误**——`missing`
 * 列出 [1..batchSize] 中未覆盖的序号，由 drive 层决定协议重试还是回 open。
 */
export type WgTaskResultsParse =
  | { ok: true; value: WgTaskResultItem[]; missing: number[] }
  | { ok: false; errors: string[] }

export function parseWgTaskResultsPort(raw: string, batchSize: number): WgTaskResultsParse {
  const r = parseJsonPort(WgTaskResultsPortSchema, raw)
  if (!r.ok) return r
  const errors: string[] = []
  const seen = new Set<number>()
  for (const item of r.value) {
    if (item.task > batchSize) {
      errors.push(`task ${item.task} out of range (batch has ${batchSize})`)
      continue
    }
    if (seen.has(item.task)) errors.push(`duplicate entry for task ${item.task}`)
    seen.add(item.task)
  }
  if (errors.length > 0) return { ok: false, errors }
  const missing: number[] = []
  for (let k = 1; k <= batchSize; k++) if (!seen.has(k)) missing.push(k)
  return { ok: true, value: r.value, missing }
}

// Batch shard key codec (RFC-215 §3.1) — the single codec every consumer of a
// `batch:` shardKey shares (engine registration, reconcile, autonomous requeue,
// room classification, AND clarify asker key). memberId is ENCODED so recovery
// paths never depend on a DB back-reference the autonomous requeue nulls out
// (design §12-4). It now LIVES in workgroup.ts (re-exported above) so the sixth
// consumer wgClarifyAskerKey can use it without the workgroup→workgroupRuntime
// import cycle — see design §9.

/**
 * free_collab duplicate-task guard key (design §7.3): NFKC + lower + strip
 * whitespace/punctuation. Near-synonym duplicates are out of scope (v1
 * documented limitation — humans can cancel redundant cards in the room).
 */
export function normalizeWgTaskTitle(title: string): string {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}
