import { skillRowPath } from '../databaseSkillTrees'
import {
  CreateAgentSchema,
  CreateMcpSchema,
  CreateWorkgroupSchema,
  UpdateAgentSchema,
  WorkgroupDraftSnapshotSchema,
  WorkflowDefinitionSchema,
  migrateWorkflowDefinitionToLatest,
  type Agent,
  type CreateAgent,
  type CreateMcp,
  type Mcp,
  type Skill,
  type WorkflowDefinition,
  type WorkgroupDraftSnapshot,
} from '@agent-workflow/shared'
import { createWorkflowMutationParticipant } from '../workflowMutationParticipant'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import type {
  IntentArtifactStage as StagedArtifactCapability,
  IntentPluginPublication as PostgresqlIntentPluginInstallResult,
  IntentPluginArtifactOwner as PostgresqlIntentPluginArtifactLifecycle,
  IntentSkillPublication as PostgresqlIntentSkillStageResult,
  IntentSkillArtifactOwner as PostgresqlIntentSkillArtifactLifecycle,
} from '../../application/intent/artifactOwners'
export type {
  IntentPluginPublication as PostgresqlIntentPluginInstallResult,
  IntentPluginArtifactOwner as PostgresqlIntentPluginArtifactLifecycle,
  IntentSkillPublication as PostgresqlIntentSkillStageResult,
  IntentSkillArtifactOwner as PostgresqlIntentSkillArtifactLifecycle,
} from '../../application/intent/artifactOwners'
import { withAgentSidecarsFrom } from '../../domain/agentSidecarBackfill'

import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
  staleConflictError,
} from '@/platform/errors/domainErrors'
import { encodeSkillToken } from '../../application/skills/skillToken'
import type { CatalogSelectorKind } from '../../domain/resourceKinds'
import type { VersionedIntentResourceChangesetPlan } from '../../public/types'
import { loadAgentPersistenceRow } from '../agentPersistence'
import { mcpConfigHash } from '../mcpPersistence'
import { pluginConfigHash } from '../pluginPersistence'
import type { McpTransactionLifecycle } from '../mcpRepository'
import { normalizeWorkgroupSnapshot, workgroupCreateSnapshot } from '../workgroupPersistence'
import type { ResourceCatalogAccountReadsFactory } from '../../application/ports/accountReads'
import { createWorkgroupMutationParticipant } from '../workgroupMutationParticipant'
import { createSkillMutationParticipant } from '../skillMutationParticipant'
import type {
  IntentApplyMutationPort,
  IntentApplyPrepareContext,
  IntentApplyResourcePorts,
  IntentApplyResourceSessionOptions,
  IntentResourceChangesetReceipt,
} from './intentApplyResourceParticipants'
import type { AgentMutationBatch } from '../../application/ports/agentMutation'
import {
  createAgentMutationParticipant,
  type AgentRuntimeLookupFactory,
} from '../agentMutationParticipant'
import { createMcpMutationParticipant } from '../mcpMutationParticipant'
import { createPluginMutationParticipant } from '../pluginMutationParticipant'

type PlanOf<K extends CatalogSelectorKind> = Extract<
  VersionedIntentResourceChangesetPlan,
  { readonly kind: K }
>
type UpdatePlanOf<K extends CatalogSelectorKind> = Extract<PlanOf<K>, { readonly action: 'update' }>
type ReceiptOf<K extends CatalogSelectorKind> = Extract<
  IntentResourceChangesetReceipt,
  { readonly kind: K }
>

export interface PostgresqlIntentResourceCommitEvent {
  readonly kind: 'workflow' | 'workgroup'
  readonly action: 'create' | 'update'
  readonly resourceId: string
  readonly revision: number
}

export interface IntentApplyResourcePortFactoryDependencies {
  readonly db: PersistenceDb
  /** RFC-659: identity-access's account reads (bootstrap binds the factory) for the workgroup write participant. */
  readonly accounts: ResourceCatalogAccountReadsFactory
  /** RFC-666: Runtime Management's in-transaction runtime lookup (the agent arm's runtime check), from bootstrap. */
  readonly runtimeLookup: AgentRuntimeLookupFactory
  readonly mcpLifecycle: McpTransactionLifecycle
  readonly pluginArtifacts: PostgresqlIntentPluginArtifactLifecycle
  readonly skillContentKind?: 'local-file' | 'database-bytes'
  readonly skillArtifacts: PostgresqlIntentSkillArtifactLifecycle<PersistenceTx>
  readonly id?: () => string
  readonly now?: () => number
  readonly committed?: (event: PostgresqlIntentResourceCommitEvent) => Promise<void> | void
}

type PreparedAgent =
  | Readonly<{
      kind: 'create'
      input: CreateAgent
      batch: AgentMutationBatch
    }>
  | Readonly<{
      kind: 'update'
      patch: Readonly<Record<string, unknown>>
      batch: AgentMutationBatch
    }>

type PreparedMcp = Readonly<{ input: CreateMcp }>

interface PreparedPlugin {
  readonly install: StagedArtifactCapability<PostgresqlIntentPluginInstallResult> | null
  staged: PostgresqlIntentPluginInstallResult | null
}

interface PreparedSkill {
  readonly stage: StagedArtifactCapability<PostgresqlIntentSkillStageResult<PersistenceTx>>
  staged:
    | (PostgresqlIntentSkillStageResult<PersistenceTx> & {
        readonly contentKind?: 'local-file' | 'database-bytes'
      })
    | null
  /** RFC-401 T5：提交时判定内容不变，没有写入新版本。 */
  noop?: boolean
}

type PreparedWorkflow = Readonly<{ definition: WorkflowDefinition }>
type PreparedWorkgroup = Readonly<{ snapshot: WorkgroupDraftSnapshot }>

function exactActor(options: IntentApplyResourceSessionOptions): DirectAuthenticatedAuthority {
  return options.actor
}

function agentReceipt(
  plan: PlanOf<'agent'>,
  revision: ReceiptOf<'agent'>['revision'],
): ReceiptOf<'agent'> {
  return Object.freeze({
    kind: 'agent',
    operationId: plan.operationId,
    resourceId: plan.resourceId,
    action: plan.action,
    revision,
  })
}

function skillReceipt(
  plan: PlanOf<'skill'>,
  revision: ReceiptOf<'skill'>['revision'],
): ReceiptOf<'skill'> {
  return Object.freeze({
    kind: 'skill',
    operationId: plan.operationId,
    resourceId: plan.resourceId,
    action: plan.action,
    revision,
  })
}

function mcpReceipt(plan: PlanOf<'mcp'>, revision: ReceiptOf<'mcp'>['revision']): ReceiptOf<'mcp'> {
  return Object.freeze({
    kind: 'mcp',
    operationId: plan.operationId,
    resourceId: plan.resourceId,
    action: plan.action,
    revision,
  })
}

function pluginReceipt(
  plan: PlanOf<'plugin'>,
  revision: ReceiptOf<'plugin'>['revision'],
): ReceiptOf<'plugin'> {
  return Object.freeze({
    kind: 'plugin',
    operationId: plan.operationId,
    resourceId: plan.resourceId,
    action: plan.action,
    revision,
  })
}

function workflowReceipt(
  plan: PlanOf<'workflow'>,
  revision: ReceiptOf<'workflow'>['revision'],
): ReceiptOf<'workflow'> {
  return Object.freeze({
    kind: 'workflow',
    operationId: plan.operationId,
    resourceId: plan.resourceId,
    action: plan.action,
    revision,
  })
}

function workgroupReceipt(
  plan: PlanOf<'workgroup'>,
  revision: ReceiptOf<'workgroup'>['revision'],
): ReceiptOf<'workgroup'> {
  return Object.freeze({
    kind: 'workgroup',
    operationId: plan.operationId,
    resourceId: plan.resourceId,
    action: plan.action,
    revision,
  })
}

function notFound(kind: CatalogSelectorKind, id: string): NotFoundError {
  return new NotFoundError(`${kind}-not-found`, `${kind} '${id}' not found`)
}

function requireOwner(
  actor: DirectAuthenticatedAuthority,
  kind: CatalogSelectorKind,
  row: {
    readonly id: string
    readonly ownerUserId?: string | null
    readonly builtin?: boolean
  },
): void {
  if (row.builtin === true) {
    throw new ForbiddenError('builtin-readonly', `built-in ${kind} '${row.id}' is read-only`)
  }
  if (row.ownerUserId !== actor.user.id) {
    throw new ForbiddenError(
      'resource-govern-owner-only',
      `updating ${kind} '${row.id}' through Intent is reserved for its owner`,
    )
  }
}

function exactAgentPatch(plan: UpdatePlanOf<'agent'>): Readonly<Record<string, unknown>> {
  const { name: _name, ...patch } = plan.payload
  return patch
}

function applyAgentPatch(current: Agent, patch: Readonly<Record<string, unknown>>) {
  // RFC-358 T9：判据搬进 domain，与 create/copy 分支、以及另一个 provider 共用一份。
  return UpdateAgentSchema.parse(withAgentSidecarsFrom(patch, current))
}

/** RFC-401 A1：批内事实交给唯一的 agent 写入参与者（design §9.2）。 */
function agentBatchOf(context: IntentApplyPrepareContext): AgentMutationBatch {
  return Object.freeze({
    pendingDependencies: (id: string) => context.agentDependencies.get(id),
    // 本批新建的资源 id；只有其中的 managed skill 会被闭包校验命中（ULID 跨类型唯一）。
    stagedSkillIds: context.pendingIds,
  })
}

function createAgentPort(
  options: IntentApplyResourceSessionOptions,
  runtimeLookup: AgentRuntimeLookupFactory,
  now: () => number,
): IntentApplyMutationPort<'agent', PreparedAgent> {
  const actor = exactActor(options)
  const owner = Object.freeze({ kind: 'actor' as const, actor })
  return Object.freeze({
    async prepare(plan, context) {
      if (plan.action === 'create') {
        return Object.freeze({
          kind: 'create',
          input: CreateAgentSchema.parse(plan.payload),
          batch: agentBatchOf(context),
        })
      }
      return Object.freeze({
        kind: 'update',
        patch: exactAgentPatch(plan),
        batch: agentBatchOf(context),
      })
    },
    async commitInTransaction({ transaction, plan, prepared }) {
      const agents = createAgentMutationParticipant(transaction, { runtimeLookup, now })
      if (prepared.kind === 'create') {
        // RFC-358 T9（B-5）—— copy 把 update 归一成 create，而此前 create 分支不回填
        // sidecar，于是「复制一个 builtin agent 再改」会静默丢掉分支端口 / 输出 kind /
        // 角色 / fanout 重命名。源行只有在事务里才读得到，所以回填落在这里而不是
        // prepare（那时还没有 transaction）。判据本身在 domain，两个 provider 共用。
        let input = prepared.input
        const copiedFrom = plan.action === 'create' ? plan.copiedFromResourceId : undefined
        if (copiedFrom !== undefined) {
          const { agents: agentRows } = tablesOf(transaction)
          const sourceRow = await first(
            transaction.select().from(agentRows).where(eq(agentRows.id, copiedFrom)),
          )
          if (sourceRow !== undefined) {
            input = CreateAgentSchema.parse(
              withAgentSidecarsFrom(
                plan.payload,
                await loadAgentPersistenceRow(transaction, sourceRow),
              ),
            )
          }
        }
        const created = await agents.create(owner, {
          id: plan.resourceId,
          agent: input,
          batch: prepared.batch,
        })
        return agentReceipt(plan, {
          kind: 'agent',
          updatedAt: created.updatedAt,
          aclRevision: created.aclRevision ?? 0,
        })
      }
      if (plan.action !== 'update') {
        throw new Error('agent prepared action does not match changeset plan')
      }
      const updated = await agents.update(owner, {
        id: plan.resourceId,
        fence: {
          expectedUpdatedAt: plan.expectedRevision.updatedAt,
          expectedAclRevision: plan.expectedRevision.aclRevision,
        },
        // 场景规则：Intent 只允许 owner 原地修改、builtin 只读，原地改名只能走 copy 的 finalName 或改名流程。
        guard(current) {
          requireOwner(actor, 'agent', current)
          if (plan.payload.name !== current.name) {
            throw new ValidationError(
              'intent-rename-unsupported',
              'renaming via intent update is not supported; use the finalName slot on a copy, or the rename flow',
            )
          }
        },
        patch: (current) => applyAgentPatch(current, prepared.patch),
        batch: prepared.batch,
      })
      return agentReceipt(plan, {
        kind: 'agent',
        updatedAt: updated.updatedAt,
        aclRevision: updated.aclRevision ?? 0,
      })
    },
  } satisfies IntentApplyMutationPort<'agent', PreparedAgent>)
}

function mcpConfigWithPreservedOauth(submitted: CreateMcp, current: Mcp): CreateMcp['config'] {
  if (submitted.type !== 'remote' || current.type !== 'remote') return submitted.config
  if (submitted.config.oauth !== undefined || current.config.oauth === undefined) {
    return submitted.config
  }
  return Object.freeze({ ...submitted.config, oauth: current.config.oauth })
}

function createMcpPort(
  options: IntentApplyResourceSessionOptions,
  lifecycle: McpTransactionLifecycle,
  now: () => number,
): IntentApplyMutationPort<'mcp', PreparedMcp> {
  const actor = exactActor(options)
  return Object.freeze({
    async prepare(plan) {
      return Object.freeze({ input: CreateMcpSchema.parse(plan.payload) })
    },
    async commitInTransaction({ transaction, plan, prepared }) {
      const mcps = createMcpMutationParticipant(transaction, { lifecycle, now })
      if (plan.action === 'create') {
        const created = await mcps.create({
          id: plan.resourceId,
          ownerUserId: actor.user.id,
          input: prepared.input,
        })
        return mcpReceipt(plan, { kind: 'mcp', configHash: mcpConfigHash(created) })
      }
      const updated = await mcps.update({
        id: plan.resourceId,
        expectedConfigHash: plan.expectedRevision.configHash,
        guard: (current) => requireOwner(actor, 'mcp', current),
        // 场景规则：模型改写时省略的 `oauth` 沿用库里的值（RFC-348 D2）；提交的配置整份替换库里的配置。
        patch: (current) => ({
          type: prepared.input.type,
          description: prepared.input.description,
          enabled: prepared.input.enabled,
          config: mcpConfigWithPreservedOauth(prepared.input, current),
        }),
      })
      return mcpReceipt(plan, { kind: 'mcp', configHash: mcpConfigHash(updated) })
    },
  } satisfies IntentApplyMutationPort<'mcp', PreparedMcp>)
}

function createPluginPort(
  options: IntentApplyResourceSessionOptions,
  db: PersistenceDb,
  artifacts: PostgresqlIntentPluginArtifactLifecycle,
  now: () => number,
): IntentApplyMutationPort<'plugin', PreparedPlugin> {
  const actor = exactActor(options)
  return Object.freeze({
    async prepare(plan) {
      const current =
        plan.action === 'update'
          ? await artifactsForPluginUpdate(db, artifacts, plan)
          : await artifacts.planInstall({
              pluginId: plan.resourceId,
              operationId: plan.operationId,
              spec: plan.payload.spec,
            })
      return { install: current, staged: null }
    },
    async prestage(_plan, prepared, context) {
      if (prepared.install === null) return
      await context.recordArtifact(prepared.install.artifact)
      prepared.staged = await prepared.install.stage()
    },
    async commitInTransaction({ transaction, plan, prepared }) {
      const plugins = createPluginMutationParticipant(transaction, { now })
      if (plan.action === 'create') {
        if (prepared.staged === null) throw new Error('plugin install result missing')
        const created = await plugins.create({
          id: plan.resourceId,
          ownerUserId: actor.user.id,
          input: {
            name: plan.payload.name,
            spec: plan.payload.spec,
            options: plan.payload.optionsJson ?? {},
            description: plan.payload.description,
            enabled: plan.payload.enabled ?? true,
          },
          installation: prepared.staged,
        })
        return pluginReceipt(plan, { kind: 'plugin', configHash: pluginConfigHash(created) })
      }
      const updated = await plugins.update({
        id: plan.resourceId,
        expectedConfigHash: plan.expectedRevision.configHash,
        guard(current) {
          requireOwner(actor, 'plugin', current)
          if (plan.payload.name !== current.name) {
            throw new ValidationError(
              'intent-rename-unsupported',
              'renaming via intent update is not supported',
            )
          }
        },
        patch: () => ({
          spec: plan.payload.spec,
          options: plan.payload.optionsJson ?? {},
          ...(plan.payload.description === undefined
            ? {}
            : { description: plan.payload.description }),
          ...(plan.payload.enabled === undefined ? {} : { enabled: plan.payload.enabled }),
        }),
        // 规格不变时 prepare 不安装（`artifactsForPluginUpdate`），沿用当前安装。
        installation: prepared.staged,
      })
      return pluginReceipt(plan, { kind: 'plugin', configHash: pluginConfigHash(updated) })
    },
    afterCommitted: async ({ prepared }) => {
      await prepared.install?.complete()
    },
    rollForwardCommitted: async ({ prepared }) => {
      await prepared.install?.rollForward()
    },
    abortPrepared: async ({ prepared, databaseCommitted }) => {
      if (prepared.install === null) return
      if (databaseCommitted) await prepared.install.rollForward()
      else await prepared.install.compensate()
    },
  } satisfies IntentApplyMutationPort<'plugin', PreparedPlugin>)
}

async function artifactsForPluginUpdate(
  db: PersistenceDb,
  artifacts: PostgresqlIntentPluginArtifactLifecycle,
  plan: UpdatePlanOf<'plugin'>,
): Promise<StagedArtifactCapability<PostgresqlIntentPluginInstallResult> | null> {
  const { plugins } = tablesOf(db)
  const row = await first(
    db.select({ spec: plugins.spec }).from(plugins).where(eq(plugins.id, plan.resourceId)),
  )
  if (row === undefined) throw notFound('plugin', plan.resourceId)
  if (row.spec === plan.payload.spec) return null
  return artifacts.planInstall({
    pluginId: plan.resourceId,
    operationId: plan.operationId,
    spec: plan.payload.spec,
  })
}

function createSkillPort(
  options: IntentApplyResourceSessionOptions,
  db: PersistenceDb,
  artifacts: PostgresqlIntentSkillArtifactLifecycle<PersistenceTx>,
  nextId: () => string,
  now: () => number,
  contentKind?: 'local-file' | 'database-bytes',
): IntentApplyMutationPort<'skill', PreparedSkill> {
  const actor = exactActor(options)
  return Object.freeze({
    async prepare(plan) {
      if (plan.action === 'create') {
        return {
          stage: await artifacts.planCreate({
            authority: actor,
            operationId: plan.operationId,
            skillId: plan.resourceId,
            payload: plan.payload,
          }),
          staged: null,
          noop: false,
        }
      }
      const { skills } = tablesOf(db)
      const row = await first(db.select().from(skills).where(eq(skills.id, plan.resourceId)))
      if (row === undefined) throw notFound('skill', plan.resourceId)
      const current = skillFromRow(row)
      requireOwner(actor, 'skill', current)
      assertSkillToken(current, plan.expectedRevision.token)
      if (plan.payload.name !== current.name) {
        throw new ValidationError(
          'intent-rename-unsupported',
          'renaming via intent update is not supported',
        )
      }
      return {
        stage: await artifacts.planUpdate({
          authority: actor,
          operationId: plan.operationId,
          current,
          payload: plan.payload,
        }),
        staged: null,
      }
    },
    async prestage(_plan, prepared, context) {
      await context.recordArtifact(prepared.stage.artifact)
      prepared.staged = await prepared.stage.stage()
    },
    async commitInTransaction({ transaction, plan, prepared }) {
      if (prepared.staged === null) throw new Error('skill stage result missing')
      const at = now()
      const skillWrites = createSkillMutationParticipant(transaction)
      const kind = contentKind ?? prepared.staged.contentKind ?? 'local-file'
      if (plan.action === 'create') {
        await prepared.staged.commitInTransaction(transaction, 1)
        await skillWrites.create({
          id: plan.resourceId,
          name: plan.payload.name,
          description: plan.payload.description,
          ownerUserId: actor.user.id,
          contentKind: kind,
          contentHash: prepared.staged.contentHash,
          livePath: prepared.staged.managedPath,
          versionPath: prepared.staged.filesPath,
          authorUserId: actor.user.id,
          now: at,
        })
        return skillReceipt(plan, { kind: 'skill', token: skillToken(plan.resourceId, 1, 0) })
      }

      const { skills } = tablesOf(transaction)
      const row = await first(
        transaction.select().from(skills).where(eq(skills.id, plan.resourceId)),
      )
      if (row === undefined) throw notFound('skill', plan.resourceId)
      const current = skillFromRow(row)
      requireOwner(actor, 'skill', current)
      assertSkillToken(current, plan.expectedRevision.token)
      const versionIndex = current.contentVersion + 1
      await prepared.staged.commitInTransaction(transaction, versionIndex)
      const written = await skillWrites.version({
        skillId: current.id,
        versionIndex,
        contentKind: kind,
        contentHash: prepared.staged.contentHash,
        livePath: prepared.staged.managedPath,
        versionPath: prepared.staged.filesPath,
        fence: {
          expectedSkillId: current.id,
          expectedVersion: current.contentVersion,
          expectedMetaRevision: current.metaRevision ?? 0,
          expectedAclRevision: current.aclRevision ?? 0,
          staleMessage: `skill '${current.id}' changed`,
        },
        source: 'editor',
        summary: null,
        fusionId: null,
        restoredFromVersion: null,
        authorUserId: actor.user.id,
        description: plan.payload.description,
        now: at,
      })
      // 内容不变（design §10.2）：没有新版本，提交后丢弃暂存树而不是发布。
      prepared.noop = written.outcome === 'already-current'
      return skillReceipt(plan, {
        kind: 'skill',
        token: skillToken(current.id, written.versionIndex, written.metaRevision),
      })
    },
    afterCommitted: async ({ prepared }) => {
      if (prepared.noop) await prepared.stage.compensate()
      else await prepared.stage.complete()
    },
    rollForwardCommitted: async ({ prepared }) => {
      if (prepared.noop) await prepared.stage.compensate()
      else await prepared.stage.rollForward()
    },
    abortPrepared: async ({ prepared, databaseCommitted }) => {
      if (databaseCommitted && !prepared.noop) await prepared.stage.rollForward()
      else await prepared.stage.compensate()
    },
  } satisfies IntentApplyMutationPort<'skill', PreparedSkill>)
}

function skillFromRow(row: PersistenceTables['skills']['$inferSelect']): Skill {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sourceKind: 'managed',
    managedPath: skillRowPath(row, row.id, 'live') ?? undefined,
    ownerUserId: row.ownerUserId,
    visibility: row.visibility,
    schemaVersion: row.schemaVersion,
    contentVersion: row.contentVersion,
    aclRevision: row.aclRevision,
    metaRevision: row.metaRevision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function skillToken(skillId: string, contentVersion: number, metaRevision: number): string {
  return encodeSkillToken({ skillId, contentVersion, metaRevision })
}

function assertSkillToken(skill: Skill, expected: string): void {
  if (skillToken(skill.id, skill.contentVersion, skill.metaRevision) === expected) return
  throw staleConflictError('skill', `skill '${skill.name}' changed; reload and retry`)
}

/**
 * RFC-401 A3：workflow 经唯一的写入参与者写入（design §9.4）。Intent 只保留自己的规则：owner-only 与禁止改名；
 * 批内新建的 workflow / workgroup 名称交给参与者视为可见。不再判重名，提交时也不做完整图校验（proposal §5 第 2、8 项）。
 */
function createWorkflowPort(
  options: IntentApplyResourceSessionOptions,
  committed: IntentApplyResourcePortFactoryDependencies['committed'],
  now: () => number,
): IntentApplyMutationPort<'workflow', PreparedWorkflow> {
  const actor = exactActor(options)
  return Object.freeze({
    async prepare(plan) {
      const definition = migrateWorkflowDefinitionToLatest(
        WorkflowDefinitionSchema.parse(plan.payload.definition),
      )
      return Object.freeze({ definition })
    },
    async commitInTransaction({ transaction, plan, prepared, context }) {
      const workflows = createWorkflowMutationParticipant(transaction, { now })
      const owner = { kind: 'actor', actor } as const
      const batch = Object.freeze({ createdNames: context.bundleCreatedNames })
      const content = {
        name: plan.payload.name,
        description: plan.payload.description,
        definition: prepared.definition,
      }
      if (plan.action === 'create') {
        const created = await workflows.create(owner, { id: plan.resourceId, content, batch })
        return workflowReceipt(plan, { kind: 'workflow', version: created.version })
      }
      const saved = await workflows.update(owner, {
        id: plan.resourceId,
        expectedVersion: plan.expectedRevision.version,
        patch: () => content,
        guard: (current, submittedName) => {
          requireOwner(actor, 'workflow', current)
          if (submittedName !== current.name) {
            throw new ValidationError(
              'intent-rename-unsupported',
              'renaming via intent update is not supported',
            )
          }
          return submittedName
        },
        batch,
      })
      return workflowReceipt(plan, { kind: 'workflow', version: saved.workflow.version })
    },
    afterCommitted: async ({ plan, receipt: result }) => {
      await committed?.({
        kind: 'workflow',
        action: plan.action,
        resourceId: plan.resourceId,
        revision: result.revision.version,
      })
    },
  } satisfies IntentApplyMutationPort<'workflow', PreparedWorkflow>)
}

/**
 * RFC-401 A3b：workgroup 经唯一的写入参与者写入（design §9.5）。Intent 只保留自己的规则：owner-only 与禁止改名。更新省略的
 * 输出合同沿用当前值（普通编辑的规则）。
 */
function createWorkgroupPort(
  options: IntentApplyResourceSessionOptions,
  committed: IntentApplyResourcePortFactoryDependencies['committed'],
  accounts: ResourceCatalogAccountReadsFactory,
  nextId: () => string,
  now: () => number,
): IntentApplyMutationPort<'workgroup', PreparedWorkgroup> {
  const actor = exactActor(options)
  return Object.freeze({
    async prepare(plan) {
      const snapshot =
        plan.action === 'create'
          ? workgroupCreateSnapshot(CreateWorkgroupSchema.parse(plan.payload))
          : WorkgroupDraftSnapshotSchema.parse(plan.payload)
      return Object.freeze({ snapshot })
    },
    async commitInTransaction({ transaction, plan, prepared }) {
      const workgroups = createWorkgroupMutationParticipant(transaction, {
        now,
        memberId: nextId,
        accounts,
      })
      if (plan.action === 'create') {
        const created = await workgroups.create(actor, {
          id: plan.resourceId,
          snapshot: prepared.snapshot,
        })
        return workgroupReceipt(plan, { kind: 'workgroup', version: created.version })
      }
      const saved = await workgroups.update(actor, {
        id: plan.resourceId,
        expectedVersion: plan.expectedRevision.version,
        patch: (current) => normalizeWorkgroupSnapshot(prepared.snapshot, current.outputContract),
        guard: (current, submittedName) => {
          requireOwner(actor, 'workgroup', current)
          if (submittedName !== current.name) {
            throw new ValidationError(
              'intent-rename-unsupported',
              'renaming via intent update is not supported',
            )
          }
          return submittedName
        },
      })
      return workgroupReceipt(plan, { kind: 'workgroup', version: saved.workgroup.version })
    },
    afterCommitted: async ({ plan, receipt: result }) => {
      await committed?.({
        kind: 'workgroup',
        action: plan.action,
        resourceId: plan.resourceId,
        revision: result.revision.version,
      })
    },
  } satisfies IntentApplyMutationPort<'workgroup', PreparedWorkgroup>)
}

/**
 * The concrete Resource Catalog owner factory. Callers inject only provider
 * lifecycles (MCP transition + filesystem artifacts); all six database arms
 * are fixed here and consume the transaction reserved by Intent.
 */
export function createIntentApplyResourcePortFactory(
  input: IntentApplyResourcePortFactoryDependencies,
): Readonly<{
  create(
    options: IntentApplyResourceSessionOptions,
  ): IntentApplyResourcePorts<
    PreparedAgent,
    PreparedSkill,
    PreparedMcp,
    PreparedPlugin,
    PreparedWorkflow,
    PreparedWorkgroup
  >
}> {
  const nextId = input.id ?? ulid
  const now = input.now ?? Date.now
  return Object.freeze({
    create(options) {
      return Object.freeze({
        agent: createAgentPort(options, input.runtimeLookup, now),
        skill: createSkillPort(
          options,
          input.db,
          input.skillArtifacts,
          nextId,
          now,
          input.skillContentKind,
        ),
        mcp: createMcpPort(options, input.mcpLifecycle, now),
        plugin: createPluginPort(options, input.db, input.pluginArtifacts, now),
        workflow: createWorkflowPort(options, input.committed, now),
        workgroup: createWorkgroupPort(options, input.committed, input.accounts, nextId, now),
      })
    },
  })
}
