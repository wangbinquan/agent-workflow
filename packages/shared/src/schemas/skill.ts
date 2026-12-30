// Skill schemas — fs is source of truth; DB holds index only.
// Mirrors design/proposal.md §3.2 and design/design.md §3 (skills table).

import { z } from 'zod'
import { utf16MaxLength } from './utf16Length'
import { ResourceVisibilitySchema } from './resourceAcl'

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/

export const SkillNameSchema = z
  .string()
  .min(1, 'name is required')
  .check(utf16MaxLength(128, 'name too long'))
  .regex(SKILL_NAME_RE, 'name must start with [a-z0-9] and contain only [a-z0-9_-]')

// RFC-178: skills are managed-only (external / parent-directory sources removed).
// The single-member enum is retained (rather than dropping the field) so the DTO
// stays stable and existing `sourceKind` reads keep compiling.
export const SkillSourceKindSchema = z.enum(['managed'])
export type SkillSourceKind = z.infer<typeof SkillSourceKindSchema>

/** Skill row response. RFC-178: managed-only; `managedPath` is the files/ root. */
export const SkillSchema = z.object({
  id: z.string(),
  name: SkillNameSchema,
  description: z.string(),
  /** RFC-099 ACL — owner (users.id or '__system__'); null until first owner write. */
  ownerUserId: z.string().nullable().optional(),
  /** RFC-099 ACL — 'public' = every user; 'private' = owner + grants. Absent ⇒ 'public'. */
  visibility: ResourceVisibilitySchema.optional(),
  /** Monotonic ACL generation; participates in ordinary-mutation OCC fences. */
  aclRevision: z.number().int().nonnegative().optional(),
  sourceKind: SkillSourceKindSchema,
  managedPath: z.string().optional(),
  schemaVersion: z.number().int(),
  /** RFC-101: monotonic content version; equals the latest skill_versions row. */
  contentVersion: z.number().int(),
  /** Metadata generation used with content/ACL generations for exact export fencing. */
  metaRevision: z.number().int().nonnegative(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
export type Skill = z.infer<typeof SkillSchema>

/** POST /api/skills — create a managed skill. Writes SKILL.md to disk. */
export const CreateManagedSkillSchema = z.object({
  name: SkillNameSchema,
  description: z.string().default(''),
  bodyMd: z.string().default(''),
  frontmatterExtra: z.record(z.string(), z.unknown()).default({}),
})
export type CreateManagedSkill = z.infer<typeof CreateManagedSkillSchema>

/**
 * Parsed SKILL.md content. `frontmatterExtra` holds frontmatter keys other
 * than `name` and `description` so they round-trip through edits.
 */
export const SkillContentSchema = z.object({
  name: SkillNameSchema,
  description: z.string(),
  bodyMd: z.string(),
  frontmatterExtra: z.record(z.string(), z.unknown()),
  /**
   * RFC-170 §2/T3 — opaque composite precondition token
   * (base64url of [skillId, contentVersion, metaRevision]). The client holds it
   * from this read and echoes it on the eventual combined-save (T4) so the server
   * can OCC-reject a write racing another writer / a delete-recreate ABA. Optional
   * for backward compatibility: readers that predate T4 simply ignore it.
   */
  token: z.string().optional(),
  /**
   * 这一份正文**自己那一版**的数值 revision。
   *
   * `token` 对前端是**不透明**的（见 `skillToken.ts` 的契约），所以前端无法从它判断
   * 「我手上这份正文是哪一版」。而详情页的 metadata 与 content 是**两个独立查询**：
   * 慢到达的 content v1 可以和已经刷新的 metadata v2 并存，页面显示 v1 正文、导出却
   * 按 metadata 的 v2 三维 revision 发 fence，后端如实导出 v2 —— 用户看到的和导出的
   * 不是同一版（实现门第四轮 P2-5）。
   *
   * 加这两个数值让页面能**在不解码 token 的前提下**发现「两个查询不同版」并停手。
   * `optional` 是向后兼容：旧客户端忽略它即可。
   */
  contentVersion: z.number().int().nonnegative().optional(),
  metaRevision: z.number().int().nonnegative().optional(),
})
export type SkillContent = z.infer<typeof SkillContentSchema>

/**
 * PUT /api/skills/:id/content — overwrite SKILL.md frontmatter + body.
 *
 * 裁决（2026-08-12，用户拍板 D4）：**skill 是六类资源中唯一没有改名通道的，
 * 这是设计而非欠账**——skill 的名字同时是 FS 目录名（`~/.agent-workflow/skills/
 * {name}/`）、opencode registry key 与 SKILL.md frontmatter 身份，改名等于一次
 * 跨三面的身份迁移（含 content-revision token 与引用方），不是一次字段更新。
 * 因此本 schema 刻意没有 `name` 字段，保存技能的用例（`application/skills/skillWrites.ts`）强制回写
 * `name: skill.name`。将来若产品需要改名，按独立 RFC 走身份迁移设计，
 * 不要在这里加 name 字段"顺手支持"。
 */
export const UpdateSkillContentSchema = z.object({
  description: z.string().optional(),
  bodyMd: z.string().optional(),
  frontmatterExtra: z.record(z.string(), z.unknown()).optional(),
})
export type UpdateSkillContent = z.infer<typeof UpdateSkillContentSchema>

/**
 * RFC-170 §2/T4 — POST /api/skills/:id/save. Combined description+body save
 * gated by the composite precondition token from the detail read (T3). A stale
 * token → 409 (resource-operation-stale — RFC-285 B5 归一，原 skill-version-conflict); malformed → 400 (skill-token-invalid).
 */
export const CombinedSaveSkillSchema = UpdateSkillContentSchema.extend({
  expectedToken: z.string().min(1),
})
export type CombinedSaveSkill = z.infer<typeof CombinedSaveSkillSchema>

/** DELETE /api/skills/:id — type-to-confirm plus exact composite revision. */
export const DeleteSkillSchema = z
  .object({
    confirm: z.string().optional(),
    expectedToken: z.string().min(1),
    expectedAclRevision: z.number().int().nonnegative(),
  })
  .strict()
export type DeleteSkill = z.infer<typeof DeleteSkillSchema>

/** One node in the file-tree response. */
export const FileNodeSchema = z.object({
  /** Path relative to the skill's files/ root, with forward slashes. */
  path: z.string(),
  type: z.enum(['file', 'dir']),
  size: z.number().int().nonnegative().optional(),
  modifiedAt: z.number().int().optional(),
})
export type FileNode = z.infer<typeof FileNodeSchema>

/** PUT /api/skills/:id/file?path=... body. Text-only in v1. */
export const WriteSkillFileSchema = z.object({
  content: z.string(),
  // RFC-170 F3: the composite precondition token from the detail read. When
  // present the write is OCC-fenced in the version-bump tx (same fence as
  // combined-save); the response returns the fresh token so the client's single
  // canonical token store advances. Optional for backward compatibility.
  expectedToken: z.string().min(1).optional(),
})
export type WriteSkillFile = z.infer<typeof WriteSkillFileSchema>

// ---------------------------------------------------------------------------
// RFC-019: ZIP batch import. parse end-point returns the candidate list +
// per-candidate errors; commit end-point takes a decision map keyed by
// candidate name and replays the same zip against the user's selections.
// ---------------------------------------------------------------------------

export const SkillZipErrorCodeSchema = z.enum([
  'zip-decode-failed',
  'zip-limit-exceeded',
  'zip-traversal',
  'no-skill-found',
  'skill-md-missing',
  'skill-name-invalid',
  'skill-name-duplicated-in-zip',
  // RFC-746: a text of SKILL.md holds a NUL character.
  'text-nul-character',
  'skill-file-path-invalid',
  'skill-file-path-conflict',
])
export type SkillZipErrorCode = z.infer<typeof SkillZipErrorCodeSchema>

export const SkillZipErrorSchema = z.object({
  path: z.string(),
  code: SkillZipErrorCodeSchema,
  message: z.string(),
})
export type SkillZipError = z.infer<typeof SkillZipErrorSchema>

// RFC-178: skills are managed-only, so a same-name conflict is always managed.
export const SkillZipCandidateConflictSchema = z.enum(['managed'])
export type SkillZipCandidateConflict = z.infer<typeof SkillZipCandidateConflictSchema>

/**
 * RFC-223 AC19 — one exact existing skill that the current actor may overwrite.
 * `skillId` is the identity; owner/visibility and both revision fences are a
 * preview snapshot that apply must re-check before and inside the version tx.
 */
export const SkillZipOverwriteCandidateSchema = z.object({
  skillId: z.string().min(1),
  ownerUserId: z.string().nullable(),
  visibility: ResourceVisibilitySchema,
  expectedAclRevision: z.number().int().nonnegative(),
  expectedToken: z.string().min(1),
})
export type SkillZipOverwriteCandidate = z.infer<typeof SkillZipOverwriteCandidateSchema>

/** One row in the parse response: a skill the zip could become. */
export const SkillZipCandidateViewSchema = z.object({
  name: SkillNameSchema,
  description: z.string(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
  /**
   * A conflict means the actor's own `(ownerUserId,name)` slot is occupied.
   * Cross-owner rows never turn an ordinary import into a conflict.
   */
  conflict: SkillZipCandidateConflictSchema.optional(),
  /**
   * Exact targets the actor may overwrite. Owners see their own target;
   * actors with `resource-acl:bypass` may see multiple same-named cross-owner targets and must
   * choose one by id. An empty list is fail-closed.
   */
  overwriteCandidates: z.array(SkillZipOverwriteCandidateSchema),
})
export type SkillZipCandidateView = z.infer<typeof SkillZipCandidateViewSchema>

export const ParseSkillZipResponseSchema = z.object({
  skills: z.array(SkillZipCandidateViewSchema),
  errors: z.array(SkillZipErrorSchema),
})
export type ParseSkillZipResponse = z.infer<typeof ParseSkillZipResponseSchema>

/** Per-candidate decision applied at commit time. */
export const SkillZipDecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('skip') }),
  z.object({
    action: z.literal('overwrite'),
    skillId: z.string().min(1),
    expectedOwnerUserId: z.string().nullable(),
    expectedVisibility: ResourceVisibilitySchema,
    expectedAclRevision: z.number().int().nonnegative(),
    expectedToken: z.string().min(1),
  }),
  z.object({ action: z.literal('rename'), newName: SkillNameSchema }),
  z.object({ action: z.literal('import') }), // explicit new (no conflict)
])
export type SkillZipDecision = z.infer<typeof SkillZipDecisionSchema>

/** Decision map serialised by the frontend; key = original candidate name. */
export const SkillZipDecisionMapSchema = z.record(z.string(), SkillZipDecisionSchema)
export type SkillZipDecisionMap = z.infer<typeof SkillZipDecisionMapSchema>

export const SkillZipCommitFailureCodeSchema = z.enum([
  'skill-rename-conflict',
  'skill-write-failed',
  'skill-md-missing',
  'skill-name-invalid',
  'skill-file-path-invalid',
  'skill-file-path-conflict',
  // RFC-102/RFC-305: overwrite requested but the actor is neither owner nor ACL-bypass holder.
  'skill-overwrite-forbidden',
  // RFC-223 AC19: preview target or owner/ACL/content generation drifted.
  'resource-operation-stale', // RFC-285 B5：原 skill-overwrite-stale 入族归一
  // RFC-746: a text of SKILL.md holds a NUL character.
  'text-nul-character',
])
export type SkillZipCommitFailureCode = z.infer<typeof SkillZipCommitFailureCodeSchema>

export const SkillZipCommitFailureSchema = z.object({
  name: z.string(),
  code: SkillZipCommitFailureCodeSchema,
  message: z.string(),
})
export type SkillZipCommitFailure = z.infer<typeof SkillZipCommitFailureSchema>

export const SkillZipCommitSkippedSchema = z.object({
  name: z.string(),
  reason: z.string(),
})
export type SkillZipCommitSkipped = z.infer<typeof SkillZipCommitSkippedSchema>

export const CommitSkillZipResponseSchema = z.object({
  created: z.array(SkillSchema),
  updated: z.array(SkillSchema),
  skipped: z.array(SkillZipCommitSkippedSchema),
  failed: z.array(SkillZipCommitFailureSchema),
})
export type CommitSkillZipResponse = z.infer<typeof CommitSkillZipResponseSchema>
