// RFC-679 (RFC-294 S15 batch 3) — the workgroup task room's pure rules, moved verbatim out of
// `infrastructure/workgroupTaskRoom.ts` (HEAD 0f5f7719): the five request schemas, the runtime-configuration parse, the
// resumable states, the card title, mention resolution, the stored mention list, and which cards a dismissal requeues
// (and where they go). No IO, no clock, no ids: the use cases in `application/workgroup/` call them.
import {
  WorkgroupOutputContractSchema,
  WorkflowNameSchema,
  WORKGROUP_MAX_ROUNDS_LIMIT,
  parseBatchShardKey,
  parseMsgShardKey,
  type WorkgroupAssignmentStatus,
  type WorkgroupRuntimeConfig,
  type TaskWorkgroupRuntimeConfig,
  utf16MaxLength,
} from '@agent-workflow/shared'
import { z } from 'zod'

const JsonObjectSchema = z.record(z.string(), z.unknown())
export const PostMessageSchema = z.object({
  body: z.string().trim().min(1).check(utf16MaxLength(65_536)),
})
export const DeliverSchema = z
  .object({
    body: z.string().trim().min(1).check(utf16MaxLength(65_536)).optional(),
    summary: z.string().trim().min(1).check(utf16MaxLength(16_384)).optional(),
    detail: z.string().check(utf16MaxLength(65_536)).optional(),
  })
  .refine((input) => input.body !== undefined || input.summary !== undefined, {
    message: 'body or summary is required',
  })
export const ConfirmSchema = z
  .object({
    decision: z.enum(['approve', 'reject']),
    comment: z.string().trim().check(utf16MaxLength(65_536)).optional(),
  })
  .refine(
    (input) =>
      input.decision !== 'reject' || (input.comment !== undefined && input.comment.length > 0),
    { message: 'reject requires a comment' },
  )
export const SaveAsWorkflowSchema = z.object({
  name: WorkflowNameSchema,
  description: z.string().check(utf16MaxLength(4096)).optional(),
})
export const ConfigPatchSchema = z.object({
  switches: z
    .object({
      shareOutputs: z.boolean(),
      directMessages: z.boolean(),
      blackboard: z.boolean(),
    })
    .optional(),
  maxRounds: z.number().int().positive().max(WORKGROUP_MAX_ROUNDS_LIMIT).optional(),
  completionGate: z.boolean().optional(),
  clarifyBudget: z.number().int().min(0).max(50).optional(),
  fanOut: z.boolean().optional(),
  outputContract: WorkgroupOutputContractSchema.optional(),
  addMembers: z
    .array(
      z
        .object({
          memberType: z.enum(['agent', 'human']),
          agentId: z.string().min(1).optional(),
          userId: z.string().min(1).optional(),
          displayName: z.string().trim().min(1).check(utf16MaxLength(64)),
          roleDesc: z.string().check(utf16MaxLength(2048)).default(''),
        })
        .strict()
        .superRefine((member, context) => {
          if (member.memberType === 'agent' && member.agentId === undefined) {
            context.addIssue({ code: 'custom', message: 'agent member requires agentId' })
          }
          if (member.memberType === 'agent' && member.userId !== undefined) {
            context.addIssue({ code: 'custom', message: 'agent member must not carry userId' })
          }
          if (member.memberType === 'human' && member.userId === undefined) {
            context.addIssue({ code: 'custom', message: 'human member requires userId' })
          }
          if (member.memberType === 'human' && member.agentId !== undefined) {
            context.addIssue({ code: 'custom', message: 'human member must not carry agentId' })
          }
        }),
    )
    .max(16)
    .optional(),
  removeMemberIds: z.array(z.string().min(1)).max(64).optional(),
})

export function parseConfig(value: TaskWorkgroupRuntimeConfig | null | undefined): {
  readonly config: WorkgroupRuntimeConfig
  readonly raw: Record<string, unknown>
} | null {
  if (value == null || value.config === null) return null
  try {
    const raw = JsonObjectSchema.parse(value.raw)
    return { config: value.config, raw }
  } catch {
    return null
  }
}

export function isResumable(status: string): status is 'awaiting_human' | 'interrupted' {
  return status === 'awaiting_human' || status === 'interrupted'
}

export function firstLine(body: string): string {
  const line = body.split('\n')[0]?.trim() ?? ''
  return line.length > 120 ? `${line.slice(0, 117)}…` : line.length > 0 ? line : '(untitled)'
}

export function mentions(body: string, config: WorkgroupRuntimeConfig) {
  const byName = new Map(config.members.map((member) => [member.displayName, member]))
  const resolved = new Map<string, WorkgroupRuntimeConfig['members'][number]>()
  for (const match of body.matchAll(/@([^\s@,]+)/gu)) {
    const member = byName.get(match[1] ?? '')
    if (member !== undefined) resolved.set(member.id, member)
  }
  return [...resolved.values()]
}

export function mentionIds(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json)
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

/**
 * The cards a dismissal hands back (its assignment shards: a card id, or a batch's card ids; message shards are not
 * cards), in first-seen order without repeats — the requeue's `IN (…)` list.
 */
export function dismissedAssignmentIds(shardKeys: readonly string[]): readonly string[] {
  const ids = new Set<string>()
  for (const shardKey of shardKeys) {
    if (parseMsgShardKey(shardKey) !== null) continue
    const batch = parseBatchShardKey(shardKey)
    for (const id of batch?.assignmentIds ?? [shardKey]) ids.add(id)
  }
  return [...ids]
}

/**
 * Where a requeued card goes: back on the shared list in free collaboration (its assignee cleared), back to its assignee
 * otherwise. The session writes it as told (the requeue statement decides nothing).
 */
export function requeuedAssignment(
  mode: WorkgroupRuntimeConfig['mode'],
): Readonly<{ status: WorkgroupAssignmentStatus; clearAssignee: boolean }> {
  return mode === 'free_collab'
    ? { status: 'open', clearAssignee: true }
    : { status: 'dispatched', clearAssignee: false }
}
