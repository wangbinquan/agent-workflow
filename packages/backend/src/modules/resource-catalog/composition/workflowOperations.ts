import type { SubjectScheduleReferencePort, SubjectTaskReferencePort } from './required-ports'
import type { Workflow, WorkflowDefinition, WorkflowValidationResult } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { WorkflowsRealtimeTopic } from '../infrastructure/realtimeTopics'
import { composeProviderResourceAclOperationApplication } from './resourceAcl'
import type { ResourceAclChangeNotice } from '../application/ports/resourceAclChangeNotice'
import type { ProviderResourceCatalogComposition } from './providerResourceCatalog'
import { assertNotBuiltin, excludeBuiltinWorkflows } from '../domain/systemResources'
import { createWorkflowApplication } from '../application/workflows/workflowApplication'
import { createWorkflowValidationApplication } from '../application/workflows/workflowValidation'
import type {
  WorkflowAccessPort,
  WorkflowAccessRow,
  WorkflowPolicyPort,
  WorkflowReferenceAdmissionPort,
  WorkflowRepository,
  WorkflowValidationPort,
} from '../application/workflows/ports'
import { createBuiltinWorkflowCatalog } from '../infrastructure/builtinWorkflowCatalog'
import { loadWorkflowValidationContext } from '../infrastructure/workflowValidationContext'
import { validateWorkflowDef, type ValidatorContext } from '../domain/workflowValidator'
import {
  createWorkflowRepository,
  type WorkflowPersistenceSemantics,
} from '../infrastructure/workflowRepository'
import { createWorkflowPersistenceSemantics } from '../infrastructure/workflowPersistenceSemantics'
import { createSkillContentAvailability } from '../infrastructure/skills/skillContentAvailability'
import type {
  SkillContentAvailability,
  SkillVersionPresenceQueries,
} from '../application/skills/contentAvailability'
import { createWorkflowOperationDescriptors } from '../application/catalogOperationDescriptors'
import type { WorkflowOperationContext } from '../public/participants'
import {
  createWorkflowReferenceAdmissionPort,
  createWorkflowValidationPort,
} from '../infrastructure/workflowValidation'
import type { WorkflowCatalogModule } from '../application/catalogModules'

type WorkflowAclOperationApplication = Parameters<typeof createWorkflowOperationDescriptors>[2]

export interface WorkflowCatalogAdapterCompositionDependencies {
  readonly repository: WorkflowRepository
  readonly access: WorkflowAccessPort
  readonly policy: WorkflowPolicyPort
  readonly acl: WorkflowAclOperationApplication
  readonly validation: WorkflowValidationPort
  readonly admission: WorkflowReferenceAdmissionPort
}

export interface WorkflowCatalogCompositionDependencies {
  readonly db: PersistenceDb
  readonly persistence: WorkflowPersistenceSemantics
  readonly skillContent: SkillContentAvailability
  readonly resourceCatalog: Pick<ProviderResourceCatalogComposition, 'authorization' | 'acl'>
  /** RFC-649: announced after every committed ACL write. */
  readonly aclChangeNotice: ResourceAclChangeNotice
  /** RFC-668: the application's `/ws/workflows` topic (the ACL-updated frame). */
  readonly realtime: WorkflowsRealtimeTopic
}

export function composeWorkflowCatalogFromAdapters(
  input: WorkflowCatalogAdapterCompositionDependencies,
): WorkflowCatalogModule {
  const application = createWorkflowApplication({
    repository: input.repository,
    access: input.access,
    policy: input.policy,
  })
  const operations = createWorkflowOperationDescriptors(
    application.commands,
    application.queries,
    input.acl,
  )
  const validationQueries = createWorkflowValidationApplication({
    validation: input.validation,
    admission: input.admission,
  })
  return Object.freeze({ queries: application.queries, validationQueries, operations })
}

/** 一份装配，两个 provider 共用（RFC-359 W4-D15）：仓库 / 语义 / 校验 / ACL 应用都已是中立实现。 */
export function composeWorkflowCatalog(
  input: WorkflowCatalogCompositionDependencies,
): WorkflowCatalogModule {
  const repository = createWorkflowRepository({
    db: input.db,
    semantics: input.persistence,
  })
  const access = Object.freeze({
    filterVisible: (authority: WorkflowOperationContext, rows: readonly Workflow[]) =>
      input.resourceCatalog.authorization.filterVisibleRows(authority, 'workflow', rows),
    canView: (authority: WorkflowOperationContext, row: WorkflowAccessRow) =>
      input.resourceCatalog.authorization.canViewResource(authority, 'workflow', row),
    requireResourceEdit: async (authority: WorkflowOperationContext, row: WorkflowAccessRow) => {
      await input.resourceCatalog.authorization.requireResourceEdit(authority, 'workflow', row)
    },
    requireResourceGovern: (authority: WorkflowOperationContext, row: WorkflowAccessRow) =>
      input.resourceCatalog.authorization.requireResourceGovern(authority, 'workflow', row),
  } satisfies WorkflowAccessPort)
  const policy = Object.freeze({
    excludeBuiltin: (rows: readonly Workflow[]) => excludeBuiltinWorkflows([...rows]),
    assertMutable: (row: WorkflowAccessRow) => assertNotBuiltin('workflow', row),
  } satisfies WorkflowPolicyPort)
  const acl = composeProviderResourceAclOperationApplication<
    WorkflowOperationContext,
    'workflow',
    WorkflowAccessRow
  >({
    ...input.resourceCatalog,
    type: 'workflow',
    load: (id) => repository.getAclIdentity(id),
    aclChangeNotice: input.aclChangeNotice,
    afterUpdated: (workflowId) => {
      input.realtime.publish({
        type: 'workflow.acl.updated',
        workflowId,
      })
    },
  })
  return composeWorkflowCatalogFromAdapters({
    repository,
    access,
    policy,
    acl,
    validation: createWorkflowValidationPort({
      db: input.db,
      skillContent: input.skillContent,
    }),
    admission: createWorkflowReferenceAdmissionPort({
      db: input.db,
      authorization: input.resourceCatalog.authorization,
    }),
  })
}

/** 目录变更向 `/ws/workflows` 的广播：两个 provider 同一份事件接线（RFC-668：发到应用的那一个主题）。 */
export function workflowBroadcastEvents(
  realtime: WorkflowsRealtimeTopic,
): NonNullable<Parameters<typeof createWorkflowPersistenceSemantics>[0]['events']> {
  return {
    created(created) {
      realtime.publish({
        type: 'workflow.created',
        workflowId: created.id,
        name: created.name,
        version: created.version,
      })
    },
    updated(receipt) {
      realtime.publish({
        type: 'workflow.updated',
        workflowId: receipt.revision.workflowId,
        clientMutationId: receipt.clientMutationId,
        version: receipt.revision.version,
        snapshotHash: receipt.revision.snapshotHash,
        updatedAt: receipt.revision.updatedAt,
      })
    },
    deleted(workflowId, deletedVersion, deletion, audience) {
      // 受众随帧旁路带给注册表（不进客户端线协议）：冷缓存的私有观众靠它收到 delete 帧。
      realtime.publish(
        {
          type: 'workflow.deleted',
          workflowId,
          clientMutationId: deletion.clientMutationId,
          deletedVersion,
        },
        {
          kind: 'workflow.deleted-audience',
          workflowId,
          visibility: audience.visibility,
          ownerUserId: audience.ownerUserId,
          grantedUserIds: audience.grantedUserIds,
        },
      )
    },
  }
}

/** The built-in workflows (a digital employee's graphs): a new one is announced like any other. */
export function composeBuiltinWorkflowCatalog(
  db: PersistenceDb,
  realtime: WorkflowsRealtimeTopic,
): ReturnType<typeof createBuiltinWorkflowCatalog> {
  const { created } = workflowBroadcastEvents(realtime)
  return createBuiltinWorkflowCatalog(db, { created: created! })
}

/** managed skill 可用性判据只有一份；bootstrap 经这里取，不碰 infrastructure。 */
export function composeSkillContentAvailability(input: {
  /** RFC-652: the session database (its attached skill boot availability). */
  readonly db: PersistenceDb
  /** RFC-525: the deployment's version presence (the daemon takes it from its content binding). */
  readonly versionPresence: SkillVersionPresenceQueries
}): SkillContentAvailability {
  return createSkillContentAvailability({ db: input.db, versionPresence: input.versionPresence })
}

/**
 * Bootstrap 装配：从数据库句柄直接装出 Workflow 目录——语义层与广播事件在这里接，bootstrap 不碰 infrastructure
 * （RFC-294 §3.1 的 offered 边只允许 bootstrap → composition）。
 */
export function composeDatabaseWorkflowCatalog(input: {
  readonly taskReferences: SubjectTaskReferencePort
  readonly scheduleReferences: SubjectScheduleReferencePort
  readonly db: PersistenceDb
  readonly resourceCatalog: Pick<ProviderResourceCatalogComposition, 'authorization' | 'acl'>
  readonly skillContent: SkillContentAvailability
  readonly aclChangeNotice: ResourceAclChangeNotice
  /** RFC-668: the application's `/ws/workflows` topic. */
  readonly realtime: WorkflowsRealtimeTopic
}): WorkflowCatalogModule {
  return composeWorkflowCatalog({
    db: input.db,
    persistence: createWorkflowPersistenceSemantics({
      taskReferences: input.taskReferences,
      scheduleReferences: input.scheduleReferences,
      authorization: input.resourceCatalog.authorization,
      events: workflowBroadcastEvents(input.realtime),
    }),
    skillContent: input.skillContent,
    resourceCatalog: input.resourceCatalog,
    aclChangeNotice: input.aclChangeNotice,
    realtime: input.realtime,
  })
}

/** RFC-382: both providers load the complete database-backed validation context. */
export function composeDynamicWorkflowValidationContext(db: PersistenceDb): Readonly<{
  load(): Promise<ValidatorContext>
}> {
  return Object.freeze({
    load: () => loadWorkflowValidationContext(db),
  })
}

/**
 * RFC-410 — the dynamic-workflow generation engine's layer-one validation (task-execution's
 * `DynamicWorkflowLayerOneValidation` port): one inventory load per generation pass, then the generic
 * validator over that inventory. The engine sees the validator only, never the inventory type.
 */
export function composeDynamicWorkflowLayerOneValidation(db: PersistenceDb): Readonly<{
  load(): Promise<(definition: WorkflowDefinition) => WorkflowValidationResult>
}> {
  return Object.freeze({
    async load() {
      const context = await loadWorkflowValidationContext(db)
      return (definition: WorkflowDefinition) => validateWorkflowDef(definition, context)
    },
  })
}
