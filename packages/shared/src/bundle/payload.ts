// RFC-271 — `ResourceBundle` 的六类资源 payload。
//
// **逐字段对照正式 create/snapshot schema**（AC-B3b），不是「相对 Intent*Payload
// 的差异」。R7-P1-2 / R7-P2-10 各查出一处因为照抄 intent 版而丢字段的缺陷：
//
//     照抄 intent 版 ⇒ 导出再导入会静默回落成 'deny'，执行行为改变。
//   · plugin 的字段名 —— 正式是 `options`，intent 是 `optionsJson`。两处规范打架
//     会让 exporter/importer 各按一处实现 ⇒ 严格 parse 失败或选项丢失。
//     **本文件一律用正式名。**
//
// 引用槽存的是**该槽所属域的 wire 编码**（字符串/对象），由 ../ref/codecs 解码。
// 槽位分层是硬约束（R4-P2-9 / R8-P1-1）：
//   dependsOn / mcp / plugins   → BundleIdentityRef（local: | external: | builtin:）
//   skills                      → BundleAgentSkillRef（+ project:）← 第四个域
//   call 目标                   → BundleCallRef（+ name: / builtin:）

import { z } from 'zod'
import { utf16MaxLength } from '../schemas/utf16Length'
import { SKILL_FILE_PATH_LIMITS } from '../skill-path'
import {
  AgentInputPortsSchema,
  AgentOutputKindsMapSchema,
  AgentOutputWrapperPortNamesSchema,
  AgentPermissionSchema,
  AgentRoleSchema,
} from '../schemas/agent'
import { McpLocalConfigSchema, McpRemoteConfigSchema } from '../schemas/mcp'
import { PluginOptionsSchema, PluginSourceKindSchema } from '../schemas/plugin'
import type { AclResourceType } from '../schemas/resourceAcl'
import {
  WorkgroupModeSchema,
  WorkgroupOutputContractSchema,
  WorkgroupSwitchesSchema,
} from '../schemas/workgroup'
import {
  decodeBundleAgentSkillRef,
  decodeBundleCallRef,
  decodeBundleIdentityRef,
  type ResourceRefAst,
} from '../ref'

// --- 引用槽的 wire 形态（词法校验；语义解码在 ../ref/codecs） ---

/**
 * `local:<slug>` | `external:<token>` | `builtin:<type>/<name>`
 *
 * 第三种是框架 built-in（`agents` / `workflows` 有 `builtin` 列，owner 通常
 * `__system__`）。它**照常进包**（否则引用无从解释）但**不产 create op**，导入时
 * 按名字绑到对端自己 seed 的那一个 —— 复制一份只会在对端多出 owner 错、
 * `builtin=false` 的同名副本，而真正的 built-in 仍在原处。
 */
export const BundleIdentityRefWireSchema = z
  .string()
  .refine((wire) => decodeBundleIdentityRef(wire) !== null, {
    message: 'must be local:<slug>, external:<token> or builtin:<type>/<name>',
  })

/** 上面两种 + `project:<name>`。**仅** agent 的 `skills` 槽（R8-P1-1）。 */
export const BundleAgentSkillRefWireSchema = z
  .string()
  .refine((wire) => decodeBundleAgentSkillRef(wire) !== null, {
    message: 'must be local:/external:/project:',
  })

/** 上面两种 + `name:<type>/<name>`（late-bound）。仅 call 目标槽。 */
export const BundleCallRefWireSchema = z
  .string()
  .refine((wire) => decodeBundleCallRef(wire) !== null, {
    message: 'must be local:/external:/name:/builtin:',
  })

/**
 * Identity 域本身合法不等于具体槽合法。`builtin:` 自带声明类型，必须在
 * payload schema 边界就与槽位 expected type 对上；否则 `mcp: ['builtin:agent/x']`
 * 会得到 preview 假阳性，只在 lowering 才报错。
 */
function identityRefWireFor(expectedType: AclResourceType) {
  return BundleIdentityRefWireSchema.superRefine((wire, ctx) => {
    const decoded = decodeBundleIdentityRef(wire)
    if (decoded?.k !== 'builtin' || decoded.type === expectedType) return
    ctx.addIssue({
      code: 'custom',
      message: `builtin ref declares ${decoded.type}, but this slot expects ${expectedType}`,
    })
  })
}

const BundleAgentIdentityRefWireSchema = identityRefWireFor('agent')
const BundleFrameworkIdentityRefWireSchema = identityRefWireFor('capability_template')
const BundleMcpIdentityRefWireSchema = identityRefWireFor('mcp')
const BundlePluginIdentityRefWireSchema = identityRefWireFor('plugin')

function declaredTypeMatches(
  ref: ResourceRefAst,
  expected: 'agent' | 'workflow' | 'workgroup',
): boolean {
  return (ref.k !== 'name' && ref.k !== 'builtin') || ref.type === expected
}

/**
 * definition 内的 wire 槽不能因为外层是 `record` 就绕过域 codec。这里只校验
 * lowering 负责的三种引用字段；其余 workflow canonical 结构仍由正式 schema
 * 在 apply 时校验。
 */
export const BundleWorkflowDefinitionSchema = z
  .record(z.string(), z.unknown())
  .superRefine((definition, ctx) => {
    if (!Array.isArray(definition.nodes)) return
    const check = (
      node: Record<string, unknown>,
      index: number,
      field: 'agentRef' | 'workflowRef' | 'workgroupRef',
      expected: 'agent' | 'workflow' | 'workgroup',
    ): void => {
      const wire = node[field]
      if (wire === undefined) return
      const decoded =
        typeof wire !== 'string'
          ? null
          : field === 'agentRef'
            ? decodeBundleIdentityRef(wire)
            : decodeBundleCallRef(wire)
      if (decoded !== null && declaredTypeMatches(decoded, expected)) return
      ctx.addIssue({
        code: 'custom',
        path: ['nodes', index, field],
        message: `${field} must be a valid ${expected} bundle reference`,
      })
    }

    for (const [index, raw] of definition.nodes.entries()) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
      const node = raw as Record<string, unknown>
      // Bundle wire 必须只携带 portable ref。若允许 canonical id/name 字段夹带进来，
      // hand-built 包就能绕开 external/builtin 的 provider 解析、manifest 对照与预检面。
      for (const field of [
        'agentId',
        'workflowName',
        'workflowId',
        'workgroupName',
        'workgroupId',
      ] as const) {
        if (node[field] === undefined) continue
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', index, field],
          message: `${field} is canonical-only; bundle definitions must use *Ref fields`,
        })
      }
      check(node, index, 'agentRef', 'agent')
      check(node, index, 'workflowRef', 'workflow')
      check(node, index, 'workgroupRef', 'workgroup')

      const requiredRef =
        node.kind === 'agent-single'
          ? 'agentRef'
          : node.kind === 'call-workflow'
            ? 'workflowRef'
            : node.kind === 'call-workgroup'
              ? 'workgroupRef'
              : null
      if (requiredRef !== null && node[requiredRef] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', index, requiredRef],
          message: `${String(node.kind)} nodes require ${requiredRef} in bundle wire`,
        })
      }
    }
  })

// --- agent ---

export const BundleAgentPayloadSchema = z
  .object({
    name: z.string().min(1).check(utf16MaxLength(128)),
    description: z.string().check(utf16MaxLength(4096)).default(''),
    outputs: z.array(z.string()).default([]),
    outputKinds: AgentOutputKindsMapSchema.optional(),
    inputs: AgentInputPortsSchema.optional(),
    outputWrapperPortNames: AgentOutputWrapperPortNamesSchema.optional(),
    role: AgentRoleSchema.optional(),
    syncOutputsOnIterate: z.boolean().default(true),
    /** runtime PROFILE NAME（不是资源引用——runtime 不是六类 ACL 资源之一）。
     *  它进 manifest.requirements.runtimes，导入方需自备同名执行档。 */
    runtime: z.string().min(1).check(utf16MaxLength(128)).optional(),
    permission: AgentPermissionSchema.default({}),
    /** 第四个槽位域：唯一允许 `project:` 的地方。 */
    skills: z.array(BundleAgentSkillRefWireSchema).max(64).default([]),
    dependsOn: z.array(BundleAgentIdentityRefWireSchema).max(64).default([]),
    mcp: z.array(BundleMcpIdentityRefWireSchema).max(64).default([]),
    plugins: z.array(BundlePluginIdentityRefWireSchema).max(64).default([]),
    frontmatterExtra: z.record(z.string(), z.unknown()).default({}),
    bodyMd: z.string().default(''),
  })
  .strict()
export type BundleAgentPayload = z.infer<typeof BundleAgentPayloadSchema>

// --- skill ---

const SKILL_FILE_PATH_MAX = SKILL_FILE_PATH_LIMITS.pathBytes
/** 前面那一截最长是 `skills/` + 64 字符的 slug + `/files/`。 */
const SKILL_FILE_REF_MAX = SKILL_FILE_PATH_MAX + 'skills/'.length + 64 + '/files/'.length

/** 技能文件是任意字节（含二进制），因此走**外部载体引用**而不是内联。 */
export const BundleSkillFileSchema = z
  .object({
    /**
     * 相对路径，不越界；**允许非 ASCII**（AC-B3b）。技能文件名的完整规则（`skill-path.ts`）不写在这里，而在读包时查：
     * 导出也用这份格式检查自己，写进来会让带着旧名字的技能导不出来。
     */
    path: z
      .string()
      .min(1)
      .check(utf16MaxLength(SKILL_FILE_PATH_MAX))
      .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), {
        error: ({ input }) =>
          `skill file path ${JSON.stringify(input)} must be relative and must not traverse`,
      }),
    /**
     * 载体引用：包内 zip 路径 / intent 的内联句柄。由 provider 的 readSkillFile 解。包里是 `skills/<slug>/files/<path>`，
     * 比 `path` 多出前面那一截；两者同一个上限时，一条规则收得下的长路径会让整个技能导不出来。
     */
    ref: z.string().min(1).check(utf16MaxLength(SKILL_FILE_REF_MAX)),
  })
  .strict()

export const BundleSkillPayloadSchema = z
  .object({
    name: z.string().min(1).check(utf16MaxLength(128)),
    description: z.string().check(utf16MaxLength(4096)).default(''),
    /** SKILL.md 的 frontmatter + 正文（正式形态，见 shared/skill-md.ts）。 */
    frontmatterExtra: z.record(z.string(), z.unknown()).default({}),
    bodyMd: z.string().default(''),
    /** 除 SKILL.md 外的辅助文件。 */
    files: z.array(BundleSkillFileSchema).max(2000).default([]),
  })
  .strict()
  .superRefine((payload, ctx) => {
    for (const key of ['path', 'ref'] as const) {
      const seen = new Set<string>()
      for (const [index, file] of payload.files.entries()) {
        if (!seen.has(file[key])) {
          seen.add(file[key])
          continue
        }
        ctx.addIssue({
          code: 'custom',
          path: ['files', index, key],
          message: `skill file ${key} must be unique`,
        })
      }
    }
  })
export type BundleSkillPayload = z.infer<typeof BundleSkillPayloadSchema>

// --- mcp ---

/** ⚠️ 保留 `McpLocalConfig` / `McpRemoteConfig` 的**原结构**：脱敏只换值不换形状，
 *  否则产物过不了自己的 schema（R2-D1：dump 投影把 oauth 变成字符串的教训）。 */
export const BundleMcpPayloadSchema = z.discriminatedUnion('type', [
  z
    .object({
      name: z.string().min(1).check(utf16MaxLength(128)),
      description: z.string().check(utf16MaxLength(4096)).default(''),
      type: z.literal('local'),
      enabled: z.boolean().default(true),
      config: McpLocalConfigSchema,
    })
    .strict(),
  z
    .object({
      name: z.string().min(1).check(utf16MaxLength(128)),
      description: z.string().check(utf16MaxLength(4096)).default(''),
      type: z.literal('remote'),
      enabled: z.boolean().default(true),
      config: McpRemoteConfigSchema,
    })
    .strict(),
])
export type BundleMcpPayload = z.infer<typeof BundleMcpPayloadSchema>

// --- plugin ---

export const BundlePluginPayloadSchema = z
  .object({
    name: z.string().min(1).check(utf16MaxLength(128)),
    /** ⚠️ 正式字段名是 `options`（intent 版叫 `optionsJson`）—— R7-P2-10。 */
    options: PluginOptionsSchema.default({}),
    spec: z.string().min(1).check(utf16MaxLength(512)),
    description: z.string().check(utf16MaxLength(4096)).default(''),
    enabled: z.boolean().default(true),
    sourceKind: PluginSourceKindSchema,
    // 决策 13：不带 cachedPath / resolvedVersion / installedAt（机器本地产物）。
  })
  .strict()
export type BundlePluginPayload = z.infer<typeof BundlePluginPayloadSchema>

// --- workflow ---

/** 节点里的引用槽已经被 lowering 成 wire 形态；definition 其余部分原样。 */
export const BundleWorkflowPayloadSchema = z
  .object({
    name: z.string().min(1).check(utf16MaxLength(256)),
    description: z.string().check(utf16MaxLength(4096)).default(''),
    definition: BundleWorkflowDefinitionSchema,
  })
  .strict()
export type BundleWorkflowPayload = z.infer<typeof BundleWorkflowPayloadSchema>

// --- workgroup ---

/**
 * 成员。agent 成员走 identity 域；human 成员带 **username**（跨实例标识）——
 * intent 版只有占位符（模型不许绑人），包必须能带。
 */
export const BundleWorkgroupMemberSchema = z.discriminatedUnion('memberType', [
  z
    .object({
      memberType: z.literal('agent'),
      agentRef: BundleAgentIdentityRefWireSchema,
      displayName: z.string().min(1).check(utf16MaxLength(64)),
      roleDesc: z.string().check(utf16MaxLength(2048)).default(''),
      sortOrder: z.number().int(),
    })
    .strict(),
  z
    .object({
      memberType: z.literal('human'),
      username: z.string().min(1).check(utf16MaxLength(64)),
      displayName: z.string().min(1).check(utf16MaxLength(64)),
      roleDesc: z.string().check(utf16MaxLength(2048)).default(''),
      sortOrder: z.number().int(),
    })
    .strict(),
])

export const BundleWorkgroupPayloadSchema = z
  .object({
    name: z.string().min(1).check(utf16MaxLength(256)),
    description: z.string().check(utf16MaxLength(4096)).default(''),
    instructions: z.string().check(utf16MaxLength(65536)).default(''),
    mode: WorkgroupModeSchema,
    /** Optional only for packages exported before RFC-274. */
    outputContract: WorkgroupOutputContractSchema.optional(),
    switches: WorkgroupSwitchesSchema,
    maxRounds: z.number().int().positive(),
    completionGate: z.boolean(),
    clarifyBudget: z.number().int().min(0).max(50).optional(),
    fanOut: z.boolean().optional(),
    members: z.array(BundleWorkgroupMemberSchema).max(64).default([]),
    /** `leaderMemberId` 是本地行 id，不可移植；组内 displayName 唯一，可作稳定键。 */
    leaderDisplayName: z.string().min(1).check(utf16MaxLength(64)).nullable(),
  })
  .strict()
export type BundleWorkgroupPayload = z.infer<typeof BundleWorkgroupPayloadSchema>

/**
 * RFC-304 T17a — the DEPARTMENT template in a config package.
 *
 * Carries script bodies, which is what makes this payload different from every
 * other one here: importing it is host code execution on the destination
 * instance. The import path therefore requires `scripts:author` on top of the
 * ordinary create/update point (see `requiredImportPermissions`) — the same
 * two-factor rule the HTTP route enforces, because a package is just another
 * way to write the same row.
 */
export const BundleCapabilityFrameworkPayloadSchema = z
  .object({
    name: z.string().min(1).check(utf16MaxLength(200)),
    description: z.string().check(utf16MaxLength(4096)).default(''),
    capability: z.string().min(1).check(utf16MaxLength(64)),
    /** `{entry,collect,classify,arbitrate,select}` → {language, script, env?}. */
    scripts: z.record(z.string(), z.unknown()).default({}),
    hooks: z.array(z.record(z.string(), z.unknown())).max(64).default([]),
    paramSchema: z.array(z.record(z.string(), z.unknown())).max(50).default([]),
    paramDefaults: z.record(z.string(), z.unknown()).default({}),
    stageContractVer: z.number().int().positive().default(1),
  })
  .strict()
export type BundleCapabilityFrameworkPayload = z.infer<
  typeof BundleCapabilityFrameworkPayloadSchema
>

/**
 * RFC-304 T17a — the GROUP template in a config package.
 *
 * Deliberately carries NO scripts and NO hooks, exactly like the HTTP write
 * schema: the absence is the layer boundary, and a package that could smuggle
 * them would be a way around the permission model rather than a second way to
 * use it.
 *
 * `frameworkRef` is an identity ref rather than a raw id, so the closure can
 * resolve it against whatever the framework became on the destination — a raw
 * id would point at a row that only exists on the source instance.
 */
export const BundleCapabilityBindingPayloadSchema = z
  .object({
    name: z.string().min(1).check(utf16MaxLength(200)),
    description: z.string().check(utf16MaxLength(4096)).default(''),
    frameworkRef: BundleFrameworkIdentityRefWireSchema,
    agentBySlot: z.record(z.string(), BundleAgentIdentityRefWireSchema).default({}),
    promptBySlot: z.record(z.string(), z.string()).default({}),
    params: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
export type BundleCapabilityBindingPayload = z.infer<typeof BundleCapabilityBindingPayloadSchema>

/**
 * RFC-309 T10 — the merged template in a config package.
 *
 * Carries both halves, because a template IS both halves now. The two legacy
 * payloads above are KEPT and still importable (AC-12): a package exported
 * before the merge is a file somebody already has, and refusing it would make
 * this RFC delete their backups. Export only ever produces this one.
 *
 * Scripts and hooks travel in it, so importing one can be host code execution
 * on the destination instance — the apply path runs the same field-level
 * `scripts:author` check the HTTP route does. A package must be another way to
 * write the same row, never a way around the rule.
 */
export const BundleCapabilityTemplatePayloadSchema = z
  .object({
    name: z.string().min(1).check(utf16MaxLength(200)),
    description: z.string().check(utf16MaxLength(4096)).default(''),
    capability: z.string().min(1).check(utf16MaxLength(64)),
    scripts: z.record(z.string(), z.unknown()).default({}),
    hooks: z.array(z.record(z.string(), z.unknown())).max(64).default([]),
    paramSchema: z.array(z.record(z.string(), z.unknown())).max(50).default([]),
    paramDefaults: z.record(z.string(), z.unknown()).default({}),
    agentBySlot: z.record(z.string(), BundleAgentIdentityRefWireSchema).default({}),
    promptBySlot: z.record(z.string(), z.string()).default({}),
    params: z.record(z.string(), z.unknown()).default({}),
    stageContractVer: z.number().int().positive().default(1),
  })
  .strict()
export type BundleCapabilityTemplatePayload = z.infer<typeof BundleCapabilityTemplatePayloadSchema>
