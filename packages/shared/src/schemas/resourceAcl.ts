import { ClarifyDecisionSchema } from './clarifyDecision'
// RFC-099 — resource-level ownership ACL schemas.
//
// Every type in `ACL_RESOURCE_TYPES` below carries a single
// owner + a per-user grant list + a 'public' switch.
// (RFC-317 T66 — this line used to name six types by hand while the list had
// already grown to thirteen. The roster is one `as const` array a few lines
// down; a header that restates it can only ever be a second copy that rots.)
// RFC-324 — each grant now carries a LEVEL: `read` grantees can view and use;
// `write` grantees can additionally change the resource's CONTENT; owner and
// `resource-acl:bypass` holders can modify / delete /
// transfer / manage grants. Non-granted actors without bypass must not observe the resource at all
// (lists filter, detail 404s).
//
// TaskActorRole is the task-relationship role snapshot recorded on review
// comments / review decisions / clarify submissions (D7/D17): member identity
// wins over global bypass authority — legacy 'admin'/'manager' labels are only
// recorded when a non-member permission holder steps in. These snapshots are UI/audit-only and must never
// reach agent prompts.

import { z } from 'zod'
import { utf16MaxLength } from './utf16Length'
import { UserPublicSchema } from './user'

export const ACL_RESOURCE_TYPES = [
  'agent',
  'skill',
  'mcp',
  'plugin',
  'workflow',
  'workgroup', // RFC-164 — sixth resource type
  // RFC-304 T13/T57 → RFC-309 — ONE capability template type. RFC-304 kept two
  // because the department layer carried scripts that run as the daemon and the
  // group layer deliberately could not, so granting one had to not grant the
  // other. That property now lives one level down, as a field-level
  // `scripts:author` check inside a single row, which is what lets this be one
  // ACL type without handing template owners the daemon.
  'capability_template',
  // RFC-310 — five digital-employee configuration resources. Same row-level
  // owner/visibility/grants model; the dangerous fields inside two of them
  // (verification profile programs, adapter executables/secret projections)
  // are fenced by field-level `scripts:author` checks, mirroring the
  // capability_template precedent, so these stay ordinary ACL types.
  'action_template',
  'verification_profile',
  'digital_employee',
  'automation_policy',
  'development_adapter',
  // RFC-317 T8 / findings.md ACL-02 —— 数字员工 OS 的员工定义。它自建表起就带着
  // 完整的行级 ACL 列（owner_user_id / visibility / acl_revision + owner×name 唯一
  // 索引），却一直不在这张表里 ⇒ 三列完全惰性、全员可见全部员工定义。用户裁决
  // D2(a)：立为第 13 类，权限点复用既有的 digital-employees:* 前缀（见
  // resource-catalog inbound/http/resourceAclRoutes.ts 的 ACL_PERMISSION_PREFIX）。
  'employee_definition',
  // RFC-330 —— 数字员工 OS 的工具注册（第 14 类）与岗位模版（第 15 类）。两张表
  // 自 RFC-310 起只有一列 `owner_user_id` 做记录、不参与任何判定：持有
  // `digital-employees:update` 的任何账户都能改 / 发布 / 退休别人的工具与模版，
  // 也不存在私有工具。用户裁决 D1/D2：与 13 类同形（owner + visibility +
  // read/write 分档），权限点复用 digital-employees:* 前缀（D5）。
  'employee_tool',
  'employee_job_template',
] as const

/**
 * The resource types a CONFIG PACKAGE can carry.
 *
 * A subset of `AclResourceType`, and a separate constant on purpose. The two
 * sets were identical until RFC-304 added the capability template layers, which
 * have row-level ACLs but no bundle ops — T17a is the task that would add them,
 * and it is not done. Keying the bundle machinery off `AclResourceType` made
 * "has an ACL" and "can be packaged" the same claim; the first type where they
 * differ would otherwise have silently acquired a half-built export path that
 * type-checks and produces nothing.
 */
export const BUNDLE_RESOURCE_TYPES = [
  'agent',
  'skill',
  'mcp',
  'plugin',
  'workflow',
  'workgroup',
  // RFC-304 T17a → RFC-309 — one packaged template type. Importing one is host
  // code execution on the destination instance when its payload holds script
  // bodies, so the import path applies the same field-level `scripts:author`
  // check the HTTP route does — a package is only another way to write the same
  // row, and must not be a way around the rule.
  'capability_template',
] as const
export type BundleResourceType = (typeof BUNDLE_RESOURCE_TYPES)[number]
// `ResourcePackageType` in `./resourcePackage` is this same set, derived from
// this constant — the wire name for it. Two names, one list.

/**
 * The resource types an INTENT session can create.
 *
 * Narrower than `BUNDLE_RESOURCE_TYPES`: an intent conversation produces work
 * resources, not the platform's own capability templates.
 * `intent_provenance.resource_type` is stored against this set.
 */
export const INTENT_RESOURCE_TYPES = [
  'agent',
  'skill',
  'mcp',
  'plugin',
  'workflow',
  'workgroup',
] as const
export type IntentResourceType = (typeof INTENT_RESOURCE_TYPES)[number]

/**
 * Narrow an ACL type to one an Intent session can create, or null.
 *
 * Not the same question as "may a config package carry it": since RFC-304 T17a
 * packages carry the capability template layers and Intent sessions still
 * cannot create them. It returns null rather than throwing, so each caller can
 * phrase the refusal in its own terms.
 */
export function asIntentResourceType(value: AclResourceType): IntentResourceType | null {
  return (INTENT_RESOURCE_TYPES as readonly string[]).includes(value)
    ? (value as IntentResourceType)
    : null
}

export const AclResourceTypeSchema = z.enum(ACL_RESOURCE_TYPES)
export type AclResourceType = z.infer<typeof AclResourceTypeSchema>

/**
 * The resource types the GRANT TABLE can address.
 *
 * A superset of `AclResourceType`, and a separate constant for the same reason
 * `BUNDLE_RESOURCE_TYPES` is one: "has row-level ACL columns" and "can appear in
 * resource_grants" stopped being the same claim in RFC-324. A scheduled task has
 * an owner and can be granted, but it has no visibility column, no builtin
 * marker, no owner×name unique index, and it is neither packaged nor created by
 * Intent — folding it into `ACL_RESOURCE_TYPES` would have bought one shared
 * enum at the price of an exception branch in each of those four places.
 *
 * Keeping the two apart is what lets the compiler refuse
 * `canViewResource(db, actor, 'scheduled_task', row)`: the visibility oracle
 * takes `AclResourceType`, the grant lookups take `GrantResourceType`.
 */
export const GRANT_RESOURCE_TYPES = [...ACL_RESOURCE_TYPES, 'scheduled_task'] as const
export const GrantResourceTypeSchema = z.enum(GRANT_RESOURCE_TYPES)
export type GrantResourceType = z.infer<typeof GrantResourceTypeSchema>

/**
 * RFC-324 — how deep one grant reaches.
 *
 * `read` is what every grant meant before RFC-324 and what every migrated row
 * still means: see it, use it, reference it, launch it, copy it. `write` adds
 * exactly one thing on top — change its CONTENT. Renaming, deleting,
 * transferring ownership and editing the grant list are NOT expressible here;
 * they stay with the owner (and `resource-acl:bypass`), which is why this
 * domain is two values rather than three.
 */
export const ResourceGrantLevelSchema = z.enum(['read', 'write'])
export type ResourceGrantLevel = z.infer<typeof ResourceGrantLevelSchema>

/**
 * The resolved verdict for one actor against one row: `own > write > read > none`.
 *
 * This exists so the three questions the codebase actually asks — can they SEE
 * it, can they CHANGE it, can they GOVERN it — are three reads of one value
 * instead of three predicates that can drift apart. The four-value shape is the
 * single source; `canViewAccess` / `canEditAccess` / `canGovernAccess` are pure
 * projections of it.
 */
export const ResourceAccessSchema = z.enum(['none', 'read', 'write', 'own'])
export type ResourceAccess = z.infer<typeof ResourceAccessSchema>

/** One entry of a resource's grant list: who, and how deep. */
export const ResourceGrantSchema = z.object({
  user: UserPublicSchema,
  level: ResourceGrantLevelSchema,
})
export type ResourceGrant = z.infer<typeof ResourceGrantSchema>

export const ResourceVisibilitySchema = z.enum(['private', 'public'])
export type ResourceVisibility = z.infer<typeof ResourceVisibilitySchema>

// RFC-222/RFC-305 — an ACL-bypass actor acting on a task from outside its
// membership is attributed truthfully, not folded into 'admin'.
export const TaskActorRoleSchema = z.enum(['owner', 'user', 'admin', 'manager'])
export type TaskActorRole = z.infer<typeof TaskActorRoleSchema>

/** GET /api/{res}/:id/acl response. */
export const ResourceAclSchema = z.object({
  resourceType: AclResourceTypeSchema,
  resourceId: z.string().min(1),
  ownerUserId: z.string().min(1).nullable(),
  /** Public projection of the owner row; null when owner is '__system__' or the user row vanished. */
  owner: UserPublicSchema.nullable(),
  visibility: ResourceVisibilitySchema,
  /**
   * RFC-324 — the grant list, each entry carrying its level. This replaced a
   * bare `users: UserPublic[]`: a list of people with no depth attached is
   * precisely the shape that left both sides of a grant guessing what it gave.
   */
  grants: z.array(ResourceGrantSchema),
  /** True when the current actor may PUT this ACL (owner or `resource-acl:bypass`). */
  canManage: z.boolean(),
  /**
   * RFC-324 — true when the current actor may change this resource's CONTENT
   * (owner, `write` grantee, or `resource-acl:bypass`). Distinct from
   * `canManage`, which is about the ACL itself; the detail pages and the
   * workflow editor read THIS one to decide whether they render read-only.
   */
  canEdit: z.boolean(),
  /**
   * RFC-170 §8 — monotonic ACL revision. The client holds this from GET and
   * echoes it as `expectedAclRevision` on PUT; the server CAS-rejects (409) a
   * write whose expected revision no longer matches, so a stale request (e.g.
   * paused mid-edit while an admin transferred the owner) cannot silently
   * reinstate a revoked grant or re-take ownership.
   */
  aclRevision: z.number().int().nonnegative(),
})
export type ResourceAcl = z.infer<typeof ResourceAclSchema>

/**
 * PUT /api/{res}/:id/acl body. `grants` is full-replace semantics. At least
 * one field must be present. Owner transfer keeps the previous owner in the
 * grant list (server-side, at `read`) so they don't lock themselves out.
 *
 * RFC-324 replaced `userIds: string[]` outright rather than adding a parallel
 * optional field: two ways to express one list would have meant deciding what
 * `{userIds, grants}` together means on every request. This endpoint is
 * `tokenAccess: 'never'`, so no PAT could have been calling it.
 */
export const UpdateResourceAclBodySchema = z
  .object({
    ownerUserId: z.string().min(1).optional(),
    visibility: ResourceVisibilitySchema.optional(),
    grants: z
      .array(z.object({ userId: z.string().min(1), level: ResourceGrantLevelSchema }))
      .max(256)
      .optional(),
    /**
     * RFC-223 — mandatory OCC fence. Every mutation must bind the immutable
     * resource id and the exact ACL revision observed by the client. Optional
     * legacy last-write-wins would let a paused former owner mutate ACL state
     * after a concurrent transfer.
     */
    expectedResourceId: z.string().min(1),
    expectedAclRevision: z.number().int().nonnegative(),
  })
  .refine(
    (b) => b.ownerUserId !== undefined || b.visibility !== undefined || b.grants !== undefined,
    { message: 'at least one of ownerUserId / visibility / grants is required' },
  )
export type UpdateResourceAclBody = z.infer<typeof UpdateResourceAclBodySchema>

/** Per-question attribution entry (clarify collaborative drafts, D8/D14). */
export const ClarifyAnswerAttributionSchema = z.object({
  userId: z.string().min(1),
  role: TaskActorRoleSchema,
  updatedAt: z.number().int().nonnegative(),
})
export type ClarifyAnswerAttribution = z.infer<typeof ClarifyAnswerAttributionSchema>

/** Record<questionId, attribution> — the shape stored in clarify_rounds.answer_attributions_json. */
export const ClarifyAnswerAttributionsSchema = z.record(z.string(), ClarifyAnswerAttributionSchema)
export type ClarifyAnswerAttributions = z.infer<typeof ClarifyAnswerAttributionsSchema>

/**
 * PUT /api/clarify/:nodeRunId/draft body — one question per call. The last
 * write of a question wins (D14), unless it says with `ifUpdatedAt` what it was
 * made on (RFC-750). The value mirrors the ClarifyAnswer user-state shape
 * (option indices + custom text); labels are refilled server-side at submit
 * like the answers path.
 */
export const ClarifyDraftSaveBodySchema = z.object({
  confirmedBasis: z.string().check(utf16MaxLength(128)).optional(),
  decision: ClarifyDecisionSchema.optional(),
  roundId: z.string().min(1),
  questionId: z.string().min(1),
  selectedOptionIndices: z.array(z.number().int().nonnegative()).max(64).default([]),
  customText: z.string().check(utf16MaxLength(65536)).default(''),
  /**
   * RFC-750: write only if the stored draft of this question still has this `updatedAt`; null: only if none is stored.
   * Omitted: last write wins (RFC-099 D14).
   */
  ifUpdatedAt: z.number().int().nonnegative().nullable().optional(),
})
export type ClarifyDraftSaveBody = z.infer<typeof ClarifyDraftSaveBodySchema>

/** Per-question draft value stored in clarify_rounds.draft_answers_json. */
export const ClarifyDraftValueSchema = z.object({
  confirmedBasis: z.string().check(utf16MaxLength(128)).optional(),
  decision: ClarifyDecisionSchema.optional(),
  selectedOptionIndices: z.array(z.number().int().nonnegative()).default([]),
  customText: z.string().default(''),
})
export type ClarifyDraftValue = z.infer<typeof ClarifyDraftValueSchema>

/** RFC-750: the `details` of a refused conditional draft save, which is what is stored now. */
export const ClarifyDraftRefusalSchema = z.discriminatedUnion('state', [
  z.object({
    resource: z.literal('clarify-draft'),
    questionId: z.string(),
    state: z.literal('draft'),
    answer: ClarifyDraftValueSchema,
    updatedAt: z.number().int().nonnegative(),
    editor: z.object({ userId: z.string(), role: TaskActorRoleSchema }).nullable(),
  }),
  z.object({
    resource: z.literal('clarify-draft'),
    questionId: z.string(),
    state: z.literal('none'),
  }),
  z.object({
    resource: z.literal('clarify-draft'),
    questionId: z.string(),
    state: z.literal('submitted'),
    answer: ClarifyDraftValueSchema,
  }),
])
export type ClarifyDraftRefusal = z.infer<typeof ClarifyDraftRefusalSchema>

/** 422 payload listing references the editor may not use (D15 save-time check). */
export const AclMissingRefSchema = z.object({
  type: AclResourceTypeSchema,
  name: z.string().min(1),
})
export type AclMissingRef = z.infer<typeof AclMissingRefSchema>
