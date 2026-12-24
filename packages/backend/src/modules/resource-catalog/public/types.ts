export type { ResourcePackageApplyArtifactRecoveryPort } from '../application/resourcePackageMaintenance'
export type { ResourcePackageRecoveryEffectsFactory } from '../application/package/recoveryContentEffects'
export type { PluginGenerationFilesystemGcPort } from '../application/ports/pluginGenerationGc'
// RFC-487: native skill / plugin content records this module produces for a task agent's local material compiler.
export type { NativeSkillContent, RuntimePlugin } from '../domain/nativeAgentMaterialContents'

// RFC-352 T9 —— `resource-acl:bypass` 判定经 public 暴露。
// 由来：memory 的两个 provider 此前从**不同地方**取同一个谓词——SQLite 侧走 legacy
// `@/services/resourceAcl`、PostgreSQL 侧直接深入 `resource-catalog/domain/resourceAccess`
// （跨 context 内部 import，RFC-317 R2 入账）。同一判据两个来源正是本 RFC 反复撞到的漂移形状，
// 因此由 owner（resource-catalog）在 public 面给出唯一出口。
export { hasResourceAclBypass } from '../domain/resourceAccess'
// RFC-438：访问档位的两个纯投影同样由 owner 在 public 面给出——integration 的定时任务服务与管理面此前经 legacy
// `@/services/resourceAcl` 取。
export { canEditAccess, canGovernAccess } from '../domain/resourceAccess'

import type {
  Agent,
  BundleResourceType,
  CreateMcp,
  DeleteMcp,
  IntentOp,
  IntentResourceType,
  Mcp,
  McpOperationResource,
  Plugin,
  PluginOperationResource,
  GrantResourceType,
  ResourceAccess,
  ResourceVisibility,
  RenameMcpRequest,
  Skill,
  SkillContent,
  SkillVersion,
  SkillVersionContent,
  SkillVersionDiff,
  UpdateMcpRequest,
  WorkflowCandidateHash,
  WorkflowDetail,
  WorkflowDefinition,
  WorkflowValidationContextHash,
  WorkflowValidationIssue,
  Workgroup,
  WorkgroupDetail,
} from '@agent-workflow/shared'
import type { WorkflowValidationCandidateOverlays } from '../domain/workflowValidationOverlays'

/** Closed public kind rosters alias the shared wire contracts directly. */
export type CatalogSelectorKind = IntentResourceType
/** Closed identity-only references owned by the Resource Catalog public surface. */
export interface ResourceRef<K extends GrantResourceType = GrantResourceType> {
  readonly kind: K
  readonly id: string
}

export type PackageResourceRef<K extends BundleResourceType = BundleResourceType> = ResourceRef<K>
export type CatalogResourceRef<K extends CatalogSelectorKind = CatalogSelectorKind> = ResourceRef<K>

interface ResourceSummaryRevisionByKind {
  readonly agent: {
    readonly kind: 'agent'
    readonly updatedAt: number
    readonly aclRevision: number
  }
  readonly skill: { readonly kind: 'skill'; readonly token: string }
  readonly mcp: { readonly kind: 'mcp'; readonly configHash: string }
  readonly plugin: { readonly kind: 'plugin'; readonly configHash: string }
  readonly workflow: { readonly kind: 'workflow'; readonly version: number }
  readonly workgroup: { readonly kind: 'workgroup'; readonly version: number }
}

/** Equality-only catalog projection; aggregate commands retain their exact fences. */
export type ResourceSummaryRevision<K extends CatalogSelectorKind = CatalogSelectorKind> =
  ResourceSummaryRevisionByKind[K]

declare const resourceCatalogCursorBrand: unique symbol

export type ResourceCatalogCursor = string & {
  readonly [resourceCatalogCursorBrand]: 'resource-catalog-cursor'
}

interface ResourceSummaryOf<K extends CatalogSelectorKind> {
  readonly ref: CatalogResourceRef<K>
  readonly kind: K
  readonly name: string
  readonly description: string | null
  readonly revision: ResourceSummaryRevision<K>
  readonly visibilityHint: 'public' | 'private'
}

/** Closed classic-six selection row; no persistence or provider type escapes. */
export type ResourceSummary =
  | ResourceSummaryOf<'agent'>
  | ResourceSummaryOf<'skill'>
  | ResourceSummaryOf<'mcp'>
  | ResourceSummaryOf<'plugin'>
  | ResourceSummaryOf<'workflow'>
  | ResourceSummaryOf<'workgroup'>

export interface ResourceSummaryQuery {
  readonly kinds?: readonly CatalogSelectorKind[]
  readonly search?: string
  readonly cursor?: ResourceCatalogCursor
  readonly limit: number
}

export interface ResourceSummaryPage {
  readonly items: readonly ResourceSummary[]
  readonly nextCursor: ResourceCatalogCursor | null
}

/** RFC-580: exported for the workflow contracts that moved into `application/`; the kept inputs here use it too. */
export interface JsonBodySubmission {
  readonly kind: 'json-body'
  readonly body: string
}

/** Public operation DTOs. Transport parsing and persistence rows stay behind adapters. */
export interface GetResourceAclCatalogInput {
  readonly id: string
}

export interface UpdateResourceAclCatalogInput {
  readonly id: string
  readonly submission: JsonBodySubmission
}

export type CreateMcpCatalogInput = CreateMcp

export interface UpdateMcpCatalogInput {
  readonly id: string
  readonly update: UpdateMcpRequest
}

export interface DeleteMcpCatalogInput {
  readonly id: string
  readonly deletion: DeleteMcp
}

export interface RenameMcpCatalogInput {
  readonly id: string
  readonly rename: RenameMcpRequest
}

export interface DeleteMcpCatalogReceipt {
  readonly deleted: McpOperationResource
}

/** T5-A aggregate contract. SQLite rows and raw transport values stay private. */
export type AgentCatalogResource = Agent

export interface GetAgentCatalogInput {
  readonly id: string
}

/** RFC-477 — the disabled MCP / plugin disposition table (the runtime self-check reports it); was services/execution/resourcePolicy.ts. */
export {
  DISABLED_RESOURCE_POLICY,
  notModeledDisabledKinds,
  type DisableableResourceKind,
} from '../domain/disabledResourcePolicy'
/** Closed multi-root integrity projection used by Workgroup authoring. */
export interface GetAgentResourceClosureStatusInput {
  readonly rootAgentIds: readonly string[]
}

/** Closed provider persistence projection for one MCP probe. */
// RFC-448 — the MCP probe use cases behind the HTTP probe endpoints.

/** T5-S aggregate contract. Filesystem roots and persistence rows stay private. */
export type SkillCatalogResource = Skill
export type SkillCatalogContent = SkillContent
export type SkillCatalogVersion = SkillVersion
export type SkillCatalogVersionContent = SkillVersionContent
export type SkillCatalogVersionDiff = SkillVersionDiff

export interface GetSkillCatalogInput {
  readonly id: string
}

export interface GetSkillContentCatalogInput {
  readonly id: string
}

export interface ListSkillFilesCatalogInput {
  readonly id: string
}

export interface ReadSkillFileCatalogInput {
  readonly id: string
  readonly path: string
}

export interface ListSkillVersionsCatalogInput {
  readonly id: string
}

export interface DiffSkillVersionsCatalogInput {
  readonly id: string
  readonly from: string
  readonly to: string
}

export interface GetSkillVersionContentCatalogInput {
  readonly id: string
  readonly version: string
}

/** T5-WF aggregate contract. Persistence rows and raw submissions stay private. */
export type WorkflowCatalogDetail = WorkflowDetail

export interface GetWorkflowCatalogInput {
  readonly id: string
}

export type {
  WorkflowValidationAgentOverlay,
  WorkflowValidationCandidateOverlays,
  WorkflowValidationWorkflowOverlay,
} from '../domain/workflowValidationOverlays'

/** RFC-358 —— 无既有工作流行的候选校验（意图链路）。 */
export interface ValidateWorkflowCandidateCatalogInput {
  readonly definition: WorkflowDefinition
  /**
   * 候选自己的身份。**必填**：自调用判据读 `name`、环走查以 `id` 为根，不传这两条规则
   * 会静默失效（draft 绿、apply 红）。create op 传预铸 / 占位 id + 变更集里的名字，
   * update op 传真实行的 id 与本次的最终名字。
   */
  readonly currentWorkflow: { readonly id: string; readonly name: string }
  readonly overlays?: WorkflowValidationCandidateOverlays
}

/** Closed input for the provider-owned workflow validation inventory. */
export interface ValidateStoredWorkflowCatalogInput {
  readonly workflow: WorkflowCatalogDetail
}

/** Closed draft validation input; transport parsing stays outside the module. */
export interface ValidateWorkflowDraftCatalogInput {
  readonly workflow: WorkflowCatalogDetail
  readonly definition: WorkflowDefinition
  readonly claimedCandidateHash: WorkflowCandidateHash
}

export interface WorkflowCatalogValidationResult {
  readonly validationContextHash: WorkflowValidationContextHash
  readonly ok: boolean
  readonly issues: readonly WorkflowValidationIssue[]
}

export interface WorkflowCatalogDraftValidationResult extends WorkflowCatalogValidationResult {
  readonly candidateHash: WorkflowCandidateHash
}

/** T5-M aggregate contract. Persistence rows and transport contexts stay private. */
export type McpCatalogResource = McpOperationResource

export interface GetMcpCatalogInput {
  readonly id: string
}

/** Purpose-specific identity used by the generic ACL transport adapter. */
export interface McpAclIdentity {
  readonly id: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly visibility: ResourceVisibility
  readonly aclRevision: number
  readonly updatedAt: number
}

/** T5-P aggregate contract. Installer artifacts and SQLite rows stay private. */
export type PluginCatalogResource = PluginOperationResource

export interface GetPluginCatalogInput {
  readonly id: string
}

/** T5-WG aggregate contract. Roster persistence and SQLite rows stay private. */
export type WorkgroupCatalogDetail = WorkgroupDetail

export interface GetWorkgroupCatalogInput {
  readonly id: string
}

export type TaskExecutionAgentSnapshot = Pick<
  Agent,
  | 'id'
  | 'name'
  | 'description'
  | 'outputs'
  | 'outputKinds'
  | 'branchPorts'
  | 'inputs'
  | 'outputWrapperPortNames'
  | 'role'
  | 'syncOutputsOnIterate'
  | 'runtime'
  | 'permission'
  | 'skills'
  | 'dependsOn'
  | 'mcp'
  | 'plugins'
  | 'frontmatterExtra'
  | 'bodyMd'
  | 'schemaVersion'
  | 'createdAt'
  | 'updatedAt'
>

type TaskExecutionMcpSnapshotOf<T extends Mcp> = Pick<
  T,
  | 'id'
  | 'name'
  | 'description'
  | 'type'
  | 'config'
  | 'enabled'
  | 'schemaVersion'
  | 'createdAt'
  | 'updatedAt'
>

export type TaskExecutionMcpSnapshot =
  | TaskExecutionMcpSnapshotOf<Extract<Mcp, { type: 'local' }>>
  | TaskExecutionMcpSnapshotOf<Extract<Mcp, { type: 'remote' }>>

export interface TaskExecutionPluginSnapshot {
  readonly id: string
  readonly name: string
  readonly options: Plugin['options']
  readonly enabled: boolean
  /** Runtime-ready locator; the storage/cache path remains infrastructure-private. */
  readonly runtimeSpecifier: string
  readonly resolvedVersion: string | null
}

type TaskExecutionSkillSnapshot =
  | {
      readonly kind: 'managed'
      readonly skillId: string
      readonly name: string
      readonly contentVersion: number
    }
  | { readonly kind: 'project'; readonly name: string }

export interface TaskExecutionWorkflowSnapshot {
  readonly id: string
  readonly name: string
  readonly version: number
  readonly definition: WorkflowDefinition
}

export type TaskExecutionWorkgroupSnapshot = Pick<
  Workgroup,
  | 'id'
  | 'name'
  | 'description'
  | 'instructions'
  | 'mode'
  | 'outputContract'
  | 'leaderMemberId'
  | 'switches'
  | 'maxRounds'
  | 'completionGate'
  | 'clarifyBudget'
  | 'fanOut'
  | 'members'
  | 'version'
>

export type TaskExecutionResourceRequest =
  | { readonly kind: 'workflow-launch'; readonly workflowId: string }
  | { readonly kind: 'agent-injection'; readonly agentId: string }
  | {
      readonly kind: 'call-workflow'
      readonly sourceWorkflowId: string
      readonly nodeId: string
      readonly name: string
      readonly idHint?: string
    }
  | {
      readonly kind: 'call-workgroup'
      readonly sourceWorkflowId: string
      readonly nodeId: string
      readonly name: string
      readonly idHint?: string
    }

export type FrozenTaskExecutionResourceSnapshot =
  | {
      readonly kind: 'workflow-launch'
      readonly workflow: TaskExecutionWorkflowSnapshot
    }
  | {
      readonly kind: 'agent-injection'
      readonly root: TaskExecutionAgentSnapshot
      readonly dependents: readonly TaskExecutionAgentSnapshot[]
      readonly skills: readonly TaskExecutionSkillSnapshot[]
      readonly mcps: readonly TaskExecutionMcpSnapshot[]
      readonly plugins: readonly TaskExecutionPluginSnapshot[]
    }
  | {
      readonly kind: 'call-workflow'
      readonly sourceWorkflowId: string
      readonly nodeId: string
      readonly workflow: TaskExecutionWorkflowSnapshot
    }
  | {
      readonly kind: 'call-workgroup'
      readonly sourceWorkflowId: string
      readonly nodeId: string
      readonly workgroup: TaskExecutionWorkgroupSnapshot
    }

type IntentPayloadFor<K extends CatalogSelectorKind> = Extract<
  IntentOp,
  { resourceType: K }
>['payload']

type IntentCreateResourcePlan<K extends CatalogSelectorKind> = {
  readonly kind: K
  readonly operationId: string
  readonly action: 'create'
  readonly resourceId: string
  readonly fromCopy: boolean
  readonly copiedFromResourceId?: string
  readonly payload: Readonly<IntentPayloadFor<K>>
}

type IntentUpdateResourcePlan<K extends CatalogSelectorKind> = {
  readonly kind: K
  readonly operationId: string
  readonly action: 'update'
  readonly resourceId: string
  readonly expectedRevision: ResourceSummaryRevision<K>
  readonly payload: Readonly<IntentPayloadFor<K>>
}

type VersionedIntentResourceChangesetPlanOf<K extends CatalogSelectorKind> =
  K extends CatalogSelectorKind ? IntentCreateResourcePlan<K> | IntentUpdateResourcePlan<K> : never

export type VersionedIntentResourceChangesetPlan =
  VersionedIntentResourceChangesetPlanOf<CatalogSelectorKind>

// RFC-359 —— `IntentResourceChangesetReceipt` 搬出 `public/`。
//
// 它是 Intent apply 资源会话**提交臂的返回值**。两台 apply 引擎合一之前，那个句柄由
// `public/participants.ts` 的 `IntentApplyResourceParticipantInTx` 声明，于是收据也得从
// `public/` 出；现行会话交出的是 `IntentApplyResourceTransactionAttempt`
// （RC 自己的 infrastructure 类型），收据跟着它走。公共面只降不升——没有跨上下文消费者的
// 符号不该留在 `public/`。声明现在在
// `infrastructure/aggregateAdapters/intentApplyResourceParticipants.ts`。
//
// （`VersionedIntentResourceChangesetPlan` 留在这里：intent 的
// `application/intentResourcePlan.ts` 按值构造它，是真的跨上下文合同。）

export type IntegrationTriggerResourceRequest =
  | { readonly kind: 'scheduled-workflow'; readonly workflowId: string }
  | { readonly kind: 'scheduled-agent'; readonly agentId: string }
  | { readonly kind: 'scheduled-workgroup'; readonly workgroupId: string }
  | { readonly kind: 'webhook-workflow'; readonly workflowId: string }
  | {
      readonly kind: 'webhook-digital-employee'
      readonly employeeDefinitionId: string
    }

export interface DigitalEmployeeTriggerSnapshot {
  readonly employeeDefinitionId: string
  readonly currentRevision: number
  readonly typeId: string
  readonly typeRevision: number
  readonly intake: Readonly<{
    readonly acceptedKinds: readonly ('body' | 'files' | 'body-and-files' | 'external-id')[]
    readonly targetFields: readonly Readonly<{ fieldRef: string; required: boolean }>[]
  }>
}

export type FrozenIntegrationTriggerResourceSnapshot =
  | {
      readonly kind: 'scheduled-workflow'
      readonly workflow: TaskExecutionWorkflowSnapshot
    }
  | { readonly kind: 'scheduled-agent'; readonly agent: TaskExecutionAgentSnapshot }
  | {
      readonly kind: 'scheduled-workgroup'
      readonly workgroup: TaskExecutionWorkgroupSnapshot
    }
  | { readonly kind: 'webhook-workflow'; readonly workflow: TaskExecutionWorkflowSnapshot }
  | {
      readonly kind: 'webhook-digital-employee'
      readonly employee: DigitalEmployeeTriggerSnapshot
    }

export type ResourceMemoryScopeRef =
  | { readonly kind: 'agent'; readonly id: string }
  | { readonly kind: 'workflow'; readonly id: string }

export type ResourceScopeAccess = ResourceAccess

// RFC-359（apply 引擎合一，plan §5dy）—— `ResourcePackageApplyScenarioPlan` 随
// `ResourcePackageApplyScenarioProvider` 一起退役：它描述的是**通用 bundle 引擎**
// 「把一份 scenario（幂等键 + 串行键 + op 列表）交给引擎」的形状。统一 apply 引擎里
// 幂等键固定是 `('package', importId)`、串行键由场景提供给 `platform/atomic-apply/keyedLock`，
// op 列表直接由编排层持有，没有一个中间的 plan 对象要跨公共面。

/**
 * T6 package transport contract. Multipart files, ZIP bytes, filesystem paths
 * and secret values are staged by the composition adapter and never cross the
 * public operation surface.
 */
export interface StagedResourcePackageSubmission {
  readonly kind: 'staged-resource-package'
  readonly handle: string
}

export interface InspectResourcePackage {
  readonly submission: StagedResourcePackageSubmission
}

export interface ApplyResourcePackage {
  readonly submission: StagedResourcePackageSubmission
  readonly idempotencyKey: string
}

export interface ExportResourcePackage {
  readonly submission: StagedResourcePackageSubmission
}

// Durable artifact data consumed by Intent and its owner-specific adapters.
export type { IntentApplyArtifact } from '../application/intent/artifactOwners'
export {
  SKILL_FUSION_WORKFLOW_ID,
  SKILL_FUSION_WORKFLOW_NAME,
  SKILL_MERGER_AGENT_ID,
  SKILL_MERGER_AGENT_NAME,
  assertNotBuiltin,
} from '../domain/systemResources'
// RFC-454 — the stored call-closure shapes (`domain/callClosure.ts`).
// RFC-477: `FrozenCallClosure` left with `parseCallClosure` (it was public only as that function's result type).
export type { FrozenWorkgroupGroup, FrozenWorkgroupRef } from '../domain/callClosure'
// RFC-668: the delivery contexts the realtime channel table's frame gates read beside this context's frames.
export type {
  McpRuntimeTestBroadcastContext,
  WorkflowsBroadcastContext,
  WorkgroupsBroadcastContext,
} from '../application/ports/realtimeContexts'
