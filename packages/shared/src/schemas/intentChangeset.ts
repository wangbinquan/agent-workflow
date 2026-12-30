// RFC-234 — intent-builder changeset contract (T1).
//
// The intent system agent's ONLY output channel is a `<workflow-output nonce>`
// envelope whose `changeset` port carries the JSON validated here. Everything
// in this file is deliberately model-facing-hostile:
//
//  - Cross-resource references may ONLY be session handles (`res#<type>#<n>`)
//    or same-changeset tempRefs (`$new:<slug>`). Raw ULIDs, resource names and
//    usernames are rejected so a hallucinated / enumerated id can never reach
//    the resolve seam (design §3.1, Codex design-gate P1-1).
//  - Payload sizes are bounded BELOW every transport limit (stdout cap 8 MiB,
//    envelope rolling cap 8 MiB) so no schema-legal changeset is unemittable
//    (design §3.2, design-gate P1-6). The invariant is locked by a golden test
//    that walks the maximum legal payload through generate→parse→apply.
//  - Secret-bearing slots only ever accept the sentinel (see
//    ../intentSecretSlots.ts); real values enter at confirm time via
//    server-issued slots, never through the model.
//
// Pure schema module: no IO, browser-safe (shared by backend validation and
// the frontend confirm UI).

import { z } from 'zod'
import { isProtectedSkillMainFile } from '../skill-md'
import {
  normalizeSkillFilePath,
  skillFileNames,
  skillFilePathInvalidText,
  skillPathConflictText,
} from '../skill-path'
import { utf8ByteLength } from '../utf8'
import { utf16MaxLength } from './utf16Length'
import { AgentOutputKindSchema } from './review'
import { AGENT_NAME_RE, AgentBranchPortsSchema } from './agent'
import { asIntentResourceType, INTENT_RESOURCE_TYPES, type IntentResourceType } from './resourceAcl'
import {
  isValidResourceDisplayName,
  normalizeResourceDisplayName,
  RESOURCE_DISPLAY_NAME_MSG,
  ResourceDisplayNameSchema,
} from './resourceName'

export const INTENT_CHANGESET_SCHEMA_VERSION = 1

// -----------------------------------------------------------------------------
// Reference grammar
// -----------------------------------------------------------------------------

/**
 * Session-scoped opaque resource handle minted by the platform (design §3.1).
 * The numeric suffix is a per-session counter; the mapping to a canonical id
 * lives ONLY in the server-side context manifest.
 *
 * RFC-271 T6b — 词法**只有一份**，定义在 `../ref/codecs`（决策 29：同一概念
 * 此前有六套实现）。这里 re-export 以保持既有 import 路径不变；**wire 逐字节
 * 不变**，`res#<type>#<n>` / `$new:<slug>` 一个字符都没动。
 */
export { INTENT_HANDLE_RE, INTENT_TEMP_REF_RE } from '../ref/codecs'
import { decodeIntentRef, INTENT_HANDLE_RE, INTENT_TEMP_REF_RE } from '../ref/codecs'

export const IntentHandleSchema = z
  .string()
  .regex(INTENT_HANDLE_RE, 'must be a session resource handle (res#<type>#<n>)')
export const IntentTempRefSchema = z
  .string()
  .regex(INTENT_TEMP_REF_RE, 'must be a tempRef ($new:<slug>)')

/** A reference slot inside a payload: handle or tempRef, nothing else. */
export const IntentRefSchema = z.union([IntentHandleSchema, IntentTempRefSchema])
export type IntentRef = z.infer<typeof IntentRefSchema>

export function intentHandleType(handle: string): IntentResourceType | null {
  // RFC-282 D3 — parse via the intent-domain codec, not a second regex read.
  const ast = decodeIntentRef(handle)
  if (ast?.k !== 'handle') return null
  // The ref AST admits any ACL resource — a reference to one is meaningful even
  // where creating one is not. This function answers the narrower question, so
  // a handle naming a capability template is "not an intent handle" rather than
  // a value `intent_provenance` cannot store.
  return asIntentResourceType(ast.type)
}

export function isIntentTempRef(ref: string): boolean {
  return decodeIntentRef(ref)?.k === 'local'
}

// -----------------------------------------------------------------------------
// Size invariants (design §3.2) — all bounds sit far below the 8 MiB transport
// ceiling; the canonical-JSON byte bound is enforced by parseIntentChangeset.
// -----------------------------------------------------------------------------

export const INTENT_LIMITS = {
  maxOps: 64,
  maxSkillFiles: 32,
  maxSkillFileBytes: 128 * 1024,
  maxSkillFilesTotalBytes: 1024 * 1024,
  maxChangesetBytes: 2 * 1024 * 1024,
  maxBodyMdBytes: 256 * 1024,
  maxQuestions: 5,
  maxMountRequests: 16,
} as const

// -----------------------------------------------------------------------------
// Per-type payloads (portable form; canonicalization happens server-side in
// backend intent/application/resolveChangeset.ts — the single resolve seam)
// -----------------------------------------------------------------------------

const NameSchema = z
  .string()
  .min(1)
  .check(utf16MaxLength(128))
  .regex(AGENT_NAME_RE, 'name must start with [a-z0-9] and contain only [a-z0-9_-]')

const DescriptionSchema = z.string().check(utf16MaxLength(4096)).default('')

/** Repo-local (self-discovered) skill selector — the only non-handle skill
 *  form allowed, because project skills have no DB row to point a handle at. */
const IntentProjectSkillSchema = z
  .object({ kind: z.literal('project'), name: z.string().min(1).check(utf16MaxLength(128)) })
  .strict()

const IntentAgentSkillEntrySchema = z.union([IntentRefSchema, IntentProjectSkillSchema])

export const IntentAgentPayloadSchema = z
  .object({
    name: NameSchema,
    description: DescriptionSchema,
    /** Output port names; duplicates rejected at resolve time by CreateAgentSchema. */
    outputs: z
      .array(z.string().min(1).check(utf16MaxLength(128)))
      .max(64)
      .default([]),
    outputKinds: z.record(z.string(), AgentOutputKindSchema).optional(),
    /** RFC-348 D5 — RFC-306 branch ports; subset of `outputs`, validated at resolve
     *  (`assertBranchPortsDeclared`). Omitted on an update ⇒ stored value kept. */
    branchPorts: AgentBranchPortsSchema.optional(),
    inputs: z
      .array(
        z
          .object({
            name: z.string().min(1).check(utf16MaxLength(128)),
            // Canonical RFC-060 kind grammar — a free string here let models
            // invent kinds that then exploded inside prepareAgentCreate
            // (live-run 500, 2026-07-28). Fail at parse with the same message.
            kind: AgentOutputKindSchema,
            required: z.boolean().optional(),
            description: z.string().check(utf16MaxLength(1024)).optional(),
          })
          .strict(),
      )
      .max(64)
      .optional(),
    outputWrapperPortNames: z.record(z.string(), z.string().min(1)).optional(),
    role: z.enum(['normal', 'aggregator']).optional(),
    syncOutputsOnIterate: z.boolean().optional(),
    /** Runtime PROFILE NAME (not a resource handle — runtimes are not one of
     *  the six ACL types). Existence is validated at resolve time. */
    runtime: z.string().min(1).check(utf16MaxLength(128)).optional(),
    permission: z.record(z.string(), z.unknown()).optional(),
    skills: z.array(IntentAgentSkillEntrySchema).max(64).default([]),
    dependsOn: z.array(IntentRefSchema).max(64).default([]),
    mcp: z.array(IntentRefSchema).max(64).default([]),
    plugins: z.array(IntentRefSchema).max(64).default([]),
    frontmatterExtra: z.record(z.string(), z.unknown()).optional(),
    bodyMd: z
      .string()
      .refine((s) => utf8ByteLength(s) <= INTENT_LIMITS.maxBodyMdBytes, 'bodyMd exceeds 256 KiB')
      .default(''),
  })
  .strict()
export type IntentAgentPayload = z.infer<typeof IntentAgentPayloadSchema>

/**
 * Skill file path: the rule of every skill file (`skill-path.ts`) and already in its normal form, in plain ASCII. The
 * main file is not one of them, it is first-class `bodyMd` / `frontmatterExtra`.
 */
const IntentSkillFilePathSchema = z
  .string()
  .regex(/^[A-Za-z0-9._/-]*$/, 'path must be relative segments of [A-Za-z0-9._-]')
  .superRefine((path, ctx) => {
    const name = normalizeSkillFilePath(path)
    if (!name.ok) {
      ctx.addIssue({ code: 'custom', message: skillFilePathInvalidText(path, name.reason) })
    } else if (isProtectedSkillMainFile(path)) {
      ctx.addIssue({ code: 'custom', message: 'SKILL.md is authored via bodyMd, not files[]' })
    } else if (name.path !== path) {
      ctx.addIssue({ code: 'custom', message: `write the path as ${JSON.stringify(name.path)}` })
    }
  })

export const IntentSkillPayloadSchema = z
  .object({
    name: NameSchema,
    description: DescriptionSchema,
    frontmatterExtra: z.record(z.string(), z.unknown()).optional(),
    bodyMd: z
      .string()
      .refine((s) => utf8ByteLength(s) <= INTENT_LIMITS.maxBodyMdBytes, 'bodyMd exceeds 256 KiB'),
    /** Auxiliary TEXT files (D20). Binary content cannot ride an envelope. */
    files: z
      .array(
        z
          .object({
            path: IntentSkillFilePathSchema,
            content: z
              .string()
              .refine(
                (s) => utf8ByteLength(s) <= INTENT_LIMITS.maxSkillFileBytes,
                'file exceeds 128 KiB',
              ),
          })
          .strict(),
      )
      .max(INTENT_LIMITS.maxSkillFiles)
      .default([])
      .superRefine((files, ctx) => {
        const names = skillFileNames(['SKILL.md'])
        let total = 0
        for (const { path, content } of files) {
          total += utf8ByteLength(content)
          if (isProtectedSkillMainFile(path)) continue
          const conflict = names.conflictWith(path)
          if (names.has(path)) {
            ctx.addIssue({ code: 'custom', message: `duplicate file path: ${path}` })
          } else if (conflict !== null) {
            ctx.addIssue({ code: 'custom', message: skillPathConflictText(path, conflict) })
          }
          names.add(path)
        }
        if (total > INTENT_LIMITS.maxSkillFilesTotalBytes) {
          ctx.addIssue({ code: 'custom', message: 'skill files exceed 1 MiB total' })
        }
      }),
  })
  .strict()
export type IntentSkillPayload = z.infer<typeof IntentSkillPayloadSchema>

/** MCP payload mirrors McpLocal/RemoteConfig bounds (schemas/mcp.ts) but stays
 *  its own schema: secret-bearing positions additionally pass the closed-slot
 *  scanner in ../intentSecretSlots.ts (sentinel-or-reject). */
export const IntentMcpOAuthConfigSchema = z
  .object({
    clientId: z.string().check(utf16MaxLength(1024)).optional(),
    clientSecret: z.string().check(utf16MaxLength(1024)).optional(),
    scope: z.string().check(utf16MaxLength(1024)).optional(),
    redirectUri: z.string().check(utf16MaxLength(2048)).optional(),
  })
  .strict()
export const IntentMcpOAuthSchema = z.union([IntentMcpOAuthConfigSchema, z.literal(false)])
export type IntentMcpOAuth = z.infer<typeof IntentMcpOAuthSchema>

export const IntentMcpPayloadSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('local'),
      name: NameSchema,
      description: DescriptionSchema,
      enabled: z.boolean().optional(),
      config: z
        .object({
          command: z
            .array(z.string().min(1).check(utf16MaxLength(1024)))
            .min(1)
            .max(64),
          env: z
            .record(z.string().check(utf16MaxLength(128)), z.string().check(utf16MaxLength(1024)))
            .optional(),
          timeoutMs: z.number().int().positive().optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal('remote'),
      name: NameSchema,
      description: DescriptionSchema,
      enabled: z.boolean().optional(),
      config: z
        .object({
          url: z
            .string()
            .min(1)
            .check(utf16MaxLength(2048))
            .refine(
              (u) => u.startsWith('http://') || u.startsWith('https://'),
              'url must start with http:// or https://',
            ),
          headers: z
            .record(z.string().check(utf16MaxLength(128)), z.string().check(utf16MaxLength(1024)))
            .optional(),
          /** RFC-348 D2 (user decision ②) — same keys as the platform's
           *  `McpOAuthConfigSchema`; `clientSecret` is a secret carrier: only the
           *  ‹secret› sentinel (a confirm-time slot) or '' is accepted, see
           *  `findNonSentinelSecretCarriers`. `false` disables OAuth; omitted on
           *  create = runtime auto-discovery, omitted on update = keep stored. */
          oauth: IntentMcpOAuthSchema.optional(),
          timeoutMs: z.number().int().positive().optional(),
        })
        .strict(),
    })
    .strict(),
])
export type IntentMcpPayload = z.infer<typeof IntentMcpPayloadSchema>

export const IntentPluginPayloadSchema = z
  .object({
    name: NameSchema,
    /** npm specifier / git URL. Scanned for embedded credentials (design §8). */
    spec: z.string().min(1).check(utf16MaxLength(1024)),
    optionsJson: z.record(z.string(), z.unknown()).optional(),
    description: DescriptionSchema,
    enabled: z.boolean().optional(),
  })
  .strict()
export type IntentPluginPayload = z.infer<typeof IntentPluginPayloadSchema>

/** Workflow definition rides as the platform's definition JSON with ONE
 *  deviation: agent-single nodes carry `agentRef` (handle | tempRef) instead of
 *  `agentId`/`agentName`. The definition is otherwise passthrough here; full
 *  structural validation runs after resolve via services/workflow.validator.ts
 *  (design §9.2). collectIntentWorkflowAgentRefs() is the single walker both
 *  the schema refine and the resolve seam use. */
export const IntentWorkflowNodeSchema = z
  .object({
    id: z.string().min(1).check(utf16MaxLength(128)),
    kind: z.string().min(1).check(utf16MaxLength(64)),
    agentRef: IntentRefSchema.optional(),
    /**
     * RFC-291 面 E — call node targets, in the SAME handle/tempRef domain as
     * `agentRef`. The canonical `workflowId` / `workgroupId` caches never reach
     * the model (they are ULIDs), so a call edge is expressed as a session
     * handle and rehydrated at the resolve seam.
     */
    workflowRef: IntentRefSchema.optional(),
    workgroupRef: IntentRefSchema.optional(),
  })
  .passthrough()

export const IntentWorkflowDefinitionSchema = z
  .object({
    $schema_version: z.number().int().positive(),
    inputs: z.array(z.unknown()).max(64).default([]),
    nodes: z.array(IntentWorkflowNodeSchema).max(256),
    edges: z.array(z.unknown()).max(1024).default([]),
    outputs: z.unknown().optional(),
  })
  .passthrough()

export interface IntentWorkflowRefViolation {
  nodeId: string
  reason: 'agent-id-forbidden' | 'agent-name-forbidden' | 'agent-ref-missing'
}

/** Walk a definition: return the agentRefs of agent-single nodes plus any
 *  identity-form violations (raw agentId / agentName are model-forbidden). */
export function collectIntentWorkflowAgentRefs(definition: {
  nodes: Array<Record<string, unknown>>
}): { refs: string[]; violations: IntentWorkflowRefViolation[] } {
  const refs: string[] = []
  const violations: IntentWorkflowRefViolation[] = []
  for (const node of definition.nodes) {
    const nodeId = typeof node.id === 'string' ? node.id : '<unknown>'
    if (node.kind !== 'agent-single') continue
    if (typeof node.agentId === 'string' && node.agentId.length > 0) {
      violations.push({ nodeId, reason: 'agent-id-forbidden' })
      continue
    }
    if (typeof node.agentName === 'string' && node.agentName.length > 0) {
      violations.push({ nodeId, reason: 'agent-name-forbidden' })
      continue
    }
    const ref = node.agentRef
    if (typeof ref !== 'string' || !IntentRefSchema.safeParse(ref).success) {
      violations.push({ nodeId, reason: 'agent-ref-missing' })
      continue
    }
    refs.push(ref)
  }
  return { refs, violations }
}

export interface IntentWorkflowCallViolation {
  nodeId: string
  reason: 'call-id-forbidden'
}

/**
 * RFC-291 面 E — call-node targets, walked by the same single walker the schema
 * refine and the resolve seam share.
 *
 * Rules (deliberately ASYMMETRIC to the agent-single ones):
 *  - the canonical id cache (`workflowId` / `workgroupId`) is model-FORBIDDEN:
 *    it is a ULID, and the whole handle system exists so the model never sees
 *    or invents one.
 *  - `*Ref` is OPTIONAL, unlike `agentRef`. A call selector is authoritative by
 *    NAME (RFC-243 §5.3): creating an edge by name alone is legal and stays
 *    dangle-tolerant — launch resolves it, and the ACL fence checks the name.
 *    The handle is the PRECISE form: it says which of two same-named rows this
 *    edge binds to, which a name cannot express. Requiring it would break every
 *    by-name creation path the intent doc has always taught.
 */
export function collectIntentWorkflowCallRefs(definition: {
  nodes: Array<Record<string, unknown>>
}): {
  workflowRefs: string[]
  workgroupRefs: string[]
  violations: IntentWorkflowCallViolation[]
} {
  const workflowRefs: string[] = []
  const workgroupRefs: string[] = []
  const violations: IntentWorkflowCallViolation[] = []
  for (const node of definition.nodes) {
    const nodeId = typeof node.id === 'string' ? node.id : '<unknown>'
    const isWorkflowCall = node.kind === 'call-workflow'
    const isWorkgroupCall = node.kind === 'call-workgroup'
    if (!isWorkflowCall && !isWorkgroupCall) continue
    const idField = isWorkflowCall ? node.workflowId : node.workgroupId
    if (typeof idField === 'string' && idField.length > 0) {
      violations.push({ nodeId, reason: 'call-id-forbidden' })
      continue
    }
    const ref = isWorkflowCall ? node.workflowRef : node.workgroupRef
    // Absent ref = by-name edge (legal, dangle-tolerant). Only a MALFORMED ref
    // is a problem, and the field schema already rejects that shape.
    if (typeof ref !== 'string' || !IntentRefSchema.safeParse(ref).success) continue
    if (isWorkflowCall) workflowRefs.push(ref)
    else workgroupRefs.push(ref)
  }
  return { workflowRefs, workgroupRefs, violations }
}

export const IntentWorkflowPayloadSchema = z
  .object({
    // RFC-264: same rule (and same normalizer) as every other workflow-name
    // entry point — this payload writes straight through to the row.
    name: ResourceDisplayNameSchema,
    description: DescriptionSchema,
    definition: IntentWorkflowDefinitionSchema.superRefine((def, ctx) => {
      const { violations } = collectIntentWorkflowAgentRefs(
        def as { nodes: Array<Record<string, unknown>> },
      )
      for (const v of violations) {
        ctx.addIssue({
          code: 'custom',
          message: `node ${v.nodeId}: ${v.reason} (agent-single nodes must use agentRef = handle|tempRef)`,
        })
      }
      // RFC-291 面 E — same rule for call nodes: handle in, canonical id out.
      const call = collectIntentWorkflowCallRefs(def as { nodes: Array<Record<string, unknown>> })
      for (const v of call.violations) {
        ctx.addIssue({
          code: 'custom',
          message: `node ${v.nodeId}: ${v.reason} (call nodes must use workflowRef/workgroupRef = handle|tempRef, never a canonical id)`,
        })
      }
    }),
  })
  .strict()
export type IntentWorkflowPayload = z.infer<typeof IntentWorkflowPayloadSchema>

/** Workgroup members: agent members reference by handle/tempRef; human members
 *  are PLACEHOLDERS ONLY (displayName + roleDesc, D16) — binding to a real
 *  user happens in the confirm UI via server-issued slots, never in the model
 *  payload. */
export const IntentWorkgroupMemberSchema = z.discriminatedUnion('memberType', [
  z
    .object({
      memberType: z.literal('agent'),
      agentRef: IntentRefSchema,
      displayName: z.string().min(1).check(utf16MaxLength(64)),
      roleDesc: z.string().check(utf16MaxLength(1024)).default(''),
    })
    .strict(),
  z
    .object({
      memberType: z.literal('human'),
      displayName: z.string().min(1).check(utf16MaxLength(64)),
      roleDesc: z.string().check(utf16MaxLength(1024)).default(''),
    })
    .strict(),
])
export type IntentWorkgroupMember = z.infer<typeof IntentWorkgroupMemberSchema>

export const IntentWorkgroupPayloadSchema = z
  .object({
    // RFC-264: same rule / normalizer as every other workgroup-name entry point.
    name: ResourceDisplayNameSchema,
    description: DescriptionSchema,
    instructions: z.string().check(utf16MaxLength(65536)).default(''),
    mode: z.enum(['leader_worker', 'free_collab', 'dynamic_workflow']),
    outputContract: z.enum(['files', 'discussion']).optional(),
    leaderDisplayName: z.string().min(1).check(utf16MaxLength(64)).optional(),
    switches: z
      .object({
        shareOutputs: z.boolean().default(true),
        directMessages: z.boolean().default(false),
        blackboard: z.boolean().default(false),
      })
      .strict()
      .optional(),
    maxRounds: z.number().int().min(1).max(1000).optional(),
    completionGate: z.boolean().optional(),
    clarifyBudget: z.number().int().min(0).max(50).optional(),
    fanOut: z.boolean().optional(),
    members: z.array(IntentWorkgroupMemberSchema).max(64).default([]),
  })
  .strict()
  .superRefine((wg, ctx) => {
    const seen = new Set<string>()
    for (const m of wg.members) {
      const key = m.displayName.toLowerCase()
      if (seen.has(key)) {
        ctx.addIssue({ code: 'custom', message: `duplicate member displayName: ${m.displayName}` })
      }
      seen.add(key)
    }
    if (wg.leaderDisplayName !== undefined) {
      const leader = wg.members.find((m) => m.displayName === wg.leaderDisplayName)
      if (!leader) {
        ctx.addIssue({ code: 'custom', message: 'leaderDisplayName does not match any member' })
      } else if (leader.memberType !== 'agent') {
        ctx.addIssue({ code: 'custom', message: 'leader must be an agent member' })
      }
    }
    if (wg.mode === 'dynamic_workflow' && wg.members.some((m) => m.memberType === 'human')) {
      ctx.addIssue({ code: 'custom', message: 'dynamic_workflow forbids human members' })
    }
  })
export type IntentWorkgroupPayload = z.infer<typeof IntentWorkgroupPayloadSchema>

// -----------------------------------------------------------------------------
// Ops + changeset
// -----------------------------------------------------------------------------

export const IntentOpIdSchema = z.string().regex(/^op-[1-9][0-9]{0,3}$/, 'opId must be op-<n>')

const opBase = {
  opId: IntentOpIdSchema,
  /** Optional one-line rationale surfaced on the change card. */
  note: z.string().check(utf16MaxLength(512)).optional(),
}

// `IntentResourceType`, not `AclResourceType`: an Intent session produces work
// resources, never the platform's own capability templates. Typed by the wider
// set, adding a template layer would silently declare it Intent-creatable while
// `intent_provenance` cannot store the value.
function opPair<T extends IntentResourceType, P extends z.ZodType>(resourceType: T, payload: P) {
  const create = z
    .object({
      ...opBase,
      action: z.literal('create'),
      resourceType: z.literal(resourceType),
      tempRef: IntentTempRefSchema,
      payload,
    })
    .strict()
  const update = z
    .object({
      ...opBase,
      action: z.literal('update'),
      resourceType: z.literal(resourceType),
      /** Handle of a manifest (dumped) resource; MUST match resourceType. */
      target: IntentHandleSchema,
      payload,
    })
    .strict()
  return [create, update] as const
}

export const IntentOpSchema = z.union([
  ...opPair('agent', IntentAgentPayloadSchema),
  ...opPair('skill', IntentSkillPayloadSchema),
  ...opPair('mcp', IntentMcpPayloadSchema),
  ...opPair('plugin', IntentPluginPayloadSchema),
  ...opPair('workflow', IntentWorkflowPayloadSchema),
  ...opPair('workgroup', IntentWorkgroupPayloadSchema),
])
export type IntentOp = z.infer<typeof IntentOpSchema>

export const IntentChangesetSchema = z
  .object({
    $schema_version: z.literal(INTENT_CHANGESET_SCHEMA_VERSION),
    ops: z.array(IntentOpSchema).min(1).max(INTENT_LIMITS.maxOps),
  })
  .strict()
  .superRefine((cs, ctx) => {
    const opIds = new Set<string>()
    const tempRefs = new Set<string>()
    const updateTargets = new Set<string>()
    for (const op of cs.ops) {
      if (opIds.has(op.opId)) {
        ctx.addIssue({ code: 'custom', message: `duplicate opId: ${op.opId}` })
      }
      opIds.add(op.opId)
      if (op.action === 'create') {
        if (tempRefs.has(op.tempRef)) {
          ctx.addIssue({ code: 'custom', message: `duplicate tempRef: ${op.tempRef}` })
        }
        tempRefs.add(op.tempRef)
      } else {
        if (intentHandleType(op.target) !== op.resourceType) {
          ctx.addIssue({
            code: 'custom',
            message: `${op.opId}: target handle type does not match resourceType`,
          })
        }
        if (updateTargets.has(op.target)) {
          ctx.addIssue({ code: 'custom', message: `duplicate update target: ${op.target}` })
        }
        updateTargets.add(op.target)
      }
    }
    // Every tempRef referenced anywhere must be declared by a create op.
    const referenced = collectChangesetRefs(cs as IntentChangeset)
    for (const ref of referenced) {
      if (isIntentTempRef(ref) && !tempRefs.has(ref)) {
        ctx.addIssue({ code: 'custom', message: `undeclared tempRef referenced: ${ref}` })
      }
    }
  })
export type IntentChangeset = z.infer<typeof IntentChangesetSchema>

/** Every handle/tempRef reference reachable from op payloads (dedup, stable
 *  order). Single source shared by the schema refine, the resolve seam and the
 *  UI dependency preview. */
export function collectChangesetRefs(cs: IntentChangeset): string[] {
  const out: string[] = []
  const push = (ref: string) => {
    if (!out.includes(ref)) out.push(ref)
  }
  for (const op of cs.ops) {
    switch (op.resourceType) {
      case 'agent': {
        for (const s of op.payload.skills) if (typeof s === 'string') push(s)
        for (const r of op.payload.dependsOn) push(r)
        for (const r of op.payload.mcp) push(r)
        for (const r of op.payload.plugins) push(r)
        break
      }
      case 'workflow': {
        const { refs } = collectIntentWorkflowAgentRefs(
          op.payload.definition as { nodes: Array<Record<string, unknown>> },
        )
        for (const r of refs) push(r)
        break
      }
      case 'workgroup': {
        for (const m of op.payload.members) {
          if (m.memberType === 'agent') push(m.agentRef)
        }
        break
      }
      default:
        break
    }
  }
  return out
}

// -----------------------------------------------------------------------------
// Envelope port payloads (questions / requests) — design §3.3
// -----------------------------------------------------------------------------

export const IntentQuestionSchema = z
  .object({
    id: z.string().min(1).check(utf16MaxLength(64)),
    question: z.string().min(1).check(utf16MaxLength(2048)),
    options: z
      .array(z.string().min(1).check(utf16MaxLength(512)))
      .min(2)
      .max(4),
    multiSelect: z.boolean().default(false),
  })
  .strict()
export type IntentQuestion = z.infer<typeof IntentQuestionSchema>

export const IntentQuestionsSchema = z
  .array(IntentQuestionSchema)
  .min(1)
  .max(INTENT_LIMITS.maxQuestions)
  .superRefine((qs, ctx) => {
    const seen = new Set<string>()
    for (const q of qs) {
      if (seen.has(q.id))
        ctx.addIssue({ code: 'custom', message: `duplicate question id: ${q.id}` })
      seen.add(q.id)
    }
  })

/** Mount request = SUGGESTION ONLY (design-gate P1-4): the platform surfaces it
 *  for explicit user approval; nothing is auto-mounted. `name` is matched
 *  against the actor-visible inventory server-side; unknown names surface as
 *  not-found suggestions without existence disclosure beyond the actor's own
 *  visibility. */
export const IntentMountRequestSchema = z
  .object({
    resourceType: z.enum(INTENT_RESOURCE_TYPES),
    name: z.string().min(1).check(utf16MaxLength(200)),
    reason: z.string().check(utf16MaxLength(512)).optional(),
  })
  .strict()
export type IntentMountRequest = z.infer<typeof IntentMountRequestSchema>

export const IntentMountRequestsSchema = z
  .array(IntentMountRequestSchema)
  .min(1)
  .max(INTENT_LIMITS.maxMountRequests)

// -----------------------------------------------------------------------------
// Canonical JSON + byte-bound entry point
// -----------------------------------------------------------------------------

/** Deterministic JSON: object keys sorted, no whitespace. The backend hashes
 *  this exact string (sha-256) into intent_drafts.draft_hash; keeping the
 *  canonicalizer here means frontend previews and backend fences agree. */
export function canonicalIntentJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort)
    if (v !== null && typeof v === 'object') {
      const src = v as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(src).sort()) out[k] = sort(src[k])
      return out
    }
    return v
  }
  return JSON.stringify(sort(value))
}

export type IntentChangesetParseResult =
  | {
      ok: true
      changeset: IntentChangeset
      canonicalJson: string
      bytes: number
      jsonRepair?: IntentChangesetJsonRepair
    }
  | { ok: false; errors: string[] }

export interface IntentChangesetJsonRepair {
  kind: 'missing-final-op-object-close'
  /** UTF-16 string offset where the single `}` was inserted. */
  offset: number
}

/** The single entry point the turn engine uses on the `changeset` port text. */
/**
 * Flatten zod issues into agent-actionable `path: message` lines. Plain-union
 * failures (IntentOpSchema is a 12-branch union) collapse to a bare "Invalid
 * input" by default — useless for the model self-fix loop (live deepseek run,
 * 2026-07-28). For invalid_union we recurse into the branch with the FEWEST
 * issues (almost always the intended variant) so the errors name the exact
 * offending fields. Output is capped — INTENT.md replays these verbatim.
 */
const MAX_CHANGESET_ERRORS = 12
/**
 * Codex impl-gate P1-5 — server-issued `finalName` slot values must satisfy
 * the SAME grammar as the changeset's own name field for that resource type
 * (the overlay happens AFTER schema parse, so without this a confirm-time
 * rename could smuggle arbitrary strings past canonical validation).
 * Returns null when valid, else the rejection message.
 */
export function validateFinalNameForType(
  resourceType: 'agent' | 'skill' | 'mcp' | 'plugin' | 'workflow' | 'workgroup',
  value: string,
): string | null {
  if (resourceType === 'workflow' || resourceType === 'workgroup') {
    // RFC-264: the canonical human-readable rule, not a third private one.
    // These ops write straight through to the row, so a laxer grammar here
    // could mint a name the rest of the product cannot represent (a `_`-prefixed
    // framework-shaped name, or one past the 128-code-point bound).
    return isValidResourceDisplayName(normalizeResourceDisplayName(value))
      ? null
      : RESOURCE_DISPLAY_NAME_MSG
  }
  if (value.length < 1 || value.length > 128) return 'name must be 1..128 characters'
  if (!AGENT_NAME_RE.test(value)) {
    return 'name must start with [a-z0-9] and contain only [a-z0-9_-]'
  }
  return null
}

export function formatChangesetIssues(issues: readonly z.ZodIssue[]): string[] {
  const lines = expandIssues(issues, [])
  if (lines.length <= MAX_CHANGESET_ERRORS) return lines
  return [
    ...lines.slice(0, MAX_CHANGESET_ERRORS),
    `… ${lines.length - MAX_CHANGESET_ERRORS} more issues truncated`,
  ]
}

function expandIssues(issues: readonly z.ZodIssue[], prefix: readonly PropertyKey[]): string[] {
  const out: string[] = []
  for (const issue of issues) {
    const path = [...prefix, ...issue.path]
    if (issue.code === 'invalid_union') {
      const branches = issue.errors
      let best: string[] | null = null
      for (const branch of branches) {
        const expanded = expandIssues(branch, path)
        if (best === null || expanded.length < best.length) best = expanded
      }
      out.push(...(best ?? [`${path.join('.') || '$'}: no union branch matched`]))
      continue
    }
    out.push(`${path.join('.') || '$'}: ${issue.message}`)
  }
  return out
}

/**
 * Recover the one malformed shape observed repeatedly from GLM 5.2 in live
 * Intent Workflow generation:
 *
 *   valid:   ... "edges":[...] } } } ] }
 *   emitted: ... "edges":[...] } }   ] }
 *                                  ^ final op object close is missing
 *
 * This is deliberately NOT a general JSON repairer. It inserts exactly one
 * object closer only when a structural scan proves that:
 *   - strings/escapes are complete;
 *   - the only mismatch is the final `ops` array close while the final op
 *     object remains open;
 *   - the remaining non-whitespace suffix is exactly the root object close;
 *   - the repaired bytes parse as JSON and later pass the full strict schema.
 *
 * EOF truncation, unterminated strings, multiple missing closers and any
 * mid-document mismatch remain hard errors.
 */
function repairMissingFinalOpObjectClose(
  portText: string,
): { text: string; repair: IntentChangesetJsonRepair } | null {
  const stack: Array<'{' | '['> = []
  let inString = false
  let escaped = false
  let repairOffset = -1

  for (let i = 0; i < portText.length; i++) {
    const ch = portText[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch)
      continue
    }
    if (ch === '}') {
      if (stack.pop() !== '{') return null
      continue
    }
    if (ch !== ']') continue

    if (stack.at(-1) === '[') {
      stack.pop()
      continue
    }

    const isFinalOpMismatch =
      repairOffset === -1 &&
      stack.length === 3 &&
      stack[0] === '{' &&
      stack[1] === '[' &&
      stack[2] === '{' &&
      portText.slice(i + 1).trim() === '}'
    if (!isFinalOpMismatch) return null

    repairOffset = i
    stack.pop() // synthetic `}` closes the final op object
    stack.pop() // the observed `]` closes the ops array
  }

  if (inString || escaped || stack.length !== 0 || repairOffset < 0) return null
  const text = `${portText.slice(0, repairOffset)}}${portText.slice(repairOffset)}`
  try {
    JSON.parse(text)
  } catch {
    return null
  }
  return {
    text,
    repair: { kind: 'missing-final-op-object-close', offset: repairOffset },
  }
}

export function parseIntentChangeset(portText: string): IntentChangesetParseResult {
  let raw: unknown
  let jsonRepair: IntentChangesetJsonRepair | undefined
  try {
    raw = JSON.parse(portText)
  } catch (err) {
    const repaired = repairMissingFinalOpObjectClose(portText)
    if (repaired === null) {
      return { ok: false, errors: [`changeset-json-invalid: ${(err as Error).message}`] }
    }
    raw = JSON.parse(repaired.text)
    jsonRepair = repaired.repair
  }
  const parsed = IntentChangesetSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, errors: formatChangesetIssues(parsed.error.issues) }
  }
  const canonicalJson = canonicalIntentJson(parsed.data)
  const bytes = utf8ByteLength(canonicalJson)
  if (bytes > INTENT_LIMITS.maxChangesetBytes) {
    return {
      ok: false,
      errors: [
        `changeset-too-large: ${bytes} bytes > ${INTENT_LIMITS.maxChangesetBytes} (split into multiple submissions)`,
      ],
    }
  }
  return {
    ok: true,
    changeset: parsed.data,
    canonicalJson,
    bytes,
    ...(jsonRepair === undefined ? {} : { jsonRepair }),
  }
}
