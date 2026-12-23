import { composeSubjectTaskReferencePort } from '@/modules/task-execution/composition'
import type { AclResourceType, UpdateResourceAclBody } from '@agent-workflow/shared'
import type { Actor, DaemonProviderCore } from './providerCore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  composeCapabilityTemplateOperations,
  createCapabilityTemplatePersistence,
} from '@/modules/development-automation/composition/capabilityTemplateOperations'
import {
  composeDevelopmentConfigOperationsFor,
  type DevelopmentConfigResourceAccess,
} from '@/modules/development-automation/composition/configOperations'
import {
  composeDigitalEmployeeAgentTemplateCatalogParticipant,
  createDigitalEmployeeResourceCatalogAclProviders,
} from '@/modules/digital-employee/composition'
import { createDevelopmentAdapterDefinitionRows } from '@/modules/development-automation/composition/developmentAdapterDefinitionRows'
import { composeDevelopmentAdapterConfigOperationsFor } from '@/modules/integration/composition/developmentAdapterConfigOperations'
import { createScheduledTaskReferenceFacts } from '@/modules/integration/composition/scheduledTaskReferenceFacts'
import { createAsyncSkillRestoreMembership } from '@/modules/knowledge-evolution/public/participants'
import { composeSkillMemoryFusionParticipantFactory } from '@/modules/memory/composition'
import { composeClassicCatalogs } from '@/modules/resource-catalog/composition/classicCatalogs'
import { composeDigitalEmployeeAgentTemplateCatalogFor } from '@/modules/resource-catalog/composition/digitalEmployeeAgentTemplateCatalog'
import { createRuntimeAvailabilityLookup } from '@/modules/runtime-management/composition/runtimeProfileRows'
import { composeResourceAclContributions } from '../resourceAclContributions'
import {
  composeMcpCatalog,
  mcpAclRuntimeTestLifecycle,
} from '@/modules/resource-catalog/composition/mcpOperations'
import { composeMcpProbeStore } from '@/modules/resource-catalog/composition/mcpProbeStore'
import { createMcpTransactionLifecycle } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import {
  composePluginCatalog,
  type PluginInstallerPort,
} from '@/modules/resource-catalog/composition/pluginOperations'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import {
  composeForeignResourceAclFor,
  composeOwnedResourceAclEndpoints,
} from '@/modules/resource-catalog/composition/resourceAcl'
import { composeSkillCatalogBoot } from '@/modules/resource-catalog/composition/skillCatalogBoot'
import { selectSkillContentDependencies } from '@/modules/resource-catalog/composition/skillContentBinding'
import { composeWorkgroupCatalog } from '@/modules/resource-catalog/composition/workgroupOperations'
import { type McpCatalogModule } from '@/modules/resource-catalog/public/operations'
import { type SkillCatalogBootParticipant } from '@/modules/resource-catalog/public/participants'
import {
  createAgentLaunchReservation,
  createBuiltinWorkflowCatalog,
  createResourceOperationCoordinator,
  getProbeByMcpId,
  mountAclEndpoints,
  type McpProbeEnvironment,
  type WorkflowsRealtimeTopic,
  type WorkgroupsRealtimeTopic,
} from '@/modules/resource-catalog/composition'

type ResourceAclRow = Parameters<
  ReturnType<typeof composeResourceCatalogFor>['authorization']['canViewResource']
>[2]
type DigitalEmployeeAclResourceType = Extract<
  AclResourceType,
  'employee_definition' | 'employee_tool' | 'employee_job_template'
>

export function composeDaemonResourceCatalogModules(input: {
  readonly db: PersistenceDb
  /** RFC-659: identity-access's account reads (the provider core's factory reference). */
  readonly accounts: DaemonProviderCore['accountReads']
  /** RFC-525: the deployment's content binding and plugin installer (both always selected). */
  readonly skillContent: Parameters<typeof selectSkillContentDependencies>[0]
  readonly pluginInstaller: PluginInstallerPort
  readonly runtimeProfiles: Parameters<typeof composeClassicCatalogs>[0]['runtimeProfiles']
  readonly mcpRuntime: Parameters<typeof composeMcpCatalog>[0]['runtime']
  /** RFC-538: the application's MCP probe environment; MCP writes read its clock (one timeline with the probes). */
  readonly mcpProbe: McpProbeEnvironment
  /** RFC-706: the application's MCP operation coordinator (built beside the probe environment; the runtime tests share it). */
  readonly mcpOperationCoordinator: ReturnType<typeof createResourceOperationCoordinator>
  /** RFC-649: the application's WebSocket revalidation, bound as resource-catalog's ACL change notice. */
  readonly aclChangeNotice: Parameters<typeof composeOwnedResourceAclEndpoints>[1]
  /** RFC-668: the application's `/ws/workflows` and `/ws/workgroups` topics. */
  readonly realtime: {
    readonly workflows: WorkflowsRealtimeTopic
    readonly workgroups: WorkgroupsRealtimeTopic
  }
}) {
  const aclChangeNotice = input.aclChangeNotice
  const db = input.db
  const accounts = input.accounts
  const mcpOperationCoordinator = input.mcpOperationCoordinator
  // RFC-706 (RFC-294 S20): this application's plugin operation coordinator and agent-launch reservation, built once here.
  const pluginOperationCoordinator = createResourceOperationCoordinator()
  const agentLaunches = createAgentLaunchReservation()
  const resourceCatalog = composeResourceCatalogFor({
    db,
    accounts,
    lifecycle: mcpAclRuntimeTestLifecycle(accounts),
    // RFC-667: the ACL types other contexts own (capability templates, development automation's four) — their owners
    // answer the identity rows on the catalog's transactions.
    aclContributions: composeResourceAclContributions(),
  })
  const classicCatalogs = composeClassicCatalogs({
    taskReferences: composeSubjectTaskReferencePort,
    db,
    accounts,
    // RFC-660: integration's scheduled tasks for the delete checks (each check binds its catalog transaction).
    scheduleReferences: createScheduledTaskReferenceFacts,
    ...selectSkillContentDependencies(input.skillContent),
    runtimeProfiles: input.runtimeProfiles,
    // The owner of memory membership supplies the same restore participant to
    // both providers; constructing this bundle performs no database or file IO.
    restoreMembership: createAsyncSkillRestoreMembership(
      composeSkillMemoryFusionParticipantFactory(),
    ),
    resourceCatalog,
    aclChangeNotice,
    workflowsRealtime: input.realtime.workflows,
    agentLaunches,
  })
  // RFC-668: the built-in workflow catalog (digital employee's graph resources) announces on the same workflows topic.
  const builtinWorkflowCatalog = createBuiltinWorkflowCatalog(db, input.realtime.workflows)
  const skillCatalogBoot: SkillCatalogBootParticipant = composeSkillCatalogBoot({
    db,
    ...selectSkillContentDependencies(input.skillContent),
  })
  const digitalEmployeeAgentTemplates = composeDigitalEmployeeAgentTemplateCatalogFor(
    db,
    composeDigitalEmployeeAgentTemplateCatalogParticipant,
    // RFC-666: Runtime Management's in-transaction runtime lookup (runtime-management owns `runtimes`).
    createRuntimeAvailabilityLookup,
  )

  const mcpProbeStore = composeMcpProbeStore(db)
  const mcpTransactionLifecycle = createMcpTransactionLifecycle()
  const mcpCatalog: McpCatalogModule = composeMcpCatalog({
    db,
    lifecycle: mcpTransactionLifecycle,
    resourceCatalog,
    coordinator: mcpOperationCoordinator,
    nextMutationTimestamp: async (mcp) => {
      const persisted = await getProbeByMcpId(mcpProbeStore, mcp.id)
      return mcpOperationCoordinator.nextCausalTimestamp(mcp.id, input.mcpProbe.clock(), [
        mcp.updatedAt + 1,
        (persisted?.startedAt ?? 0) + 1,
        mcpOperationCoordinator.activeLastStartedAt(mcp.id) + 1,
      ])
    },
    runtime: input.mcpRuntime,
    aclChangeNotice,
  })
  const agentCatalog = classicCatalogs.agent
  const skillCatalog = classicCatalogs.skill
  const pluginCatalog = composePluginCatalog({
    db,
    resourceCatalog,
    coordinator: pluginOperationCoordinator,
    installer: input.pluginInstaller,
    aclChangeNotice,
  })
  const workflowCatalog = classicCatalogs.workflow
  const workgroupCatalog = composeWorkgroupCatalog({
    db,
    accounts,
    resourceCatalog,
    taskReferences: composeSubjectTaskReferencePort,
    scheduleReferences: createScheduledTaskReferenceFacts,
    aclChangeNotice,
    realtime: input.realtime.workgroups,
  })
  const capabilityTemplateAccess: Parameters<
    typeof composeCapabilityTemplateOperations
  >[0]['access'] = {
    filterVisible(actor, rows) {
      return resourceCatalog.authorization.filterVisibleRows(actor, 'capability_template', rows)
    },
    canView(actor, row) {
      return resourceCatalog.authorization.canViewResource(actor, 'capability_template', row)
    },
    requireEdit(actor, row) {
      return resourceCatalog.authorization.requireResourceEdit(actor, 'capability_template', row)
    },
    requireGovern(actor, row) {
      return resourceCatalog.authorization.requireResourceGovern(actor, 'capability_template', row)
    },
    assertNameUnchangedForEditor: resourceCatalog.authorization.assertNameUnchangedForEditor,
  }
  const capabilityTemplateOperations = composeCapabilityTemplateOperations({
    db,
    access: capabilityTemplateAccess,
  })
  const developmentConfigAccess: DevelopmentConfigResourceAccess = {
    filterVisible(actor, type, rows) {
      return resourceCatalog.authorization.filterVisibleRows(actor, type, rows)
    },
    canView(actor, type, row) {
      return resourceCatalog.authorization.canViewResource(actor, type, row)
    },
    requireEdit(actor, type, row) {
      return resourceCatalog.authorization.requireResourceEdit(actor, type, row)
    },
    requireGovern(actor, type, row) {
      return resourceCatalog.authorization.requireResourceGovern(actor, type, row)
    },
    assertNameUnchangedForEditor: resourceCatalog.authorization.assertNameUnchangedForEditor,
  }
  // RFC-359 W4-D6：development-adapter 配置一份装配，两个 provider 共用。
  // RFC-680: the definition rows are development automation's (its factory, on the same handle).
  const developmentAdapterConfigOperations = composeDevelopmentAdapterConfigOperationsFor({
    db,
    access: developmentConfigAccess,
    grants: resourceCatalog.persistence.grants,
    definitions: createDevelopmentAdapterDefinitionRows,
  })
  const developmentConfigOperations = composeDevelopmentConfigOperationsFor({
    db,
    developmentAdapter: developmentAdapterConfigOperations,
    access: developmentConfigAccess,
  })
  const ownedAcl = composeOwnedResourceAclEndpoints(resourceCatalog, aclChangeNotice)
  const capabilityTemplatePersistence = createCapabilityTemplatePersistence(db)
  const capabilityTemplateAcl = Object.freeze({
    load: (id: string) => capabilityTemplatePersistence.load(id),
    canView: (actor: Actor, row: ResourceAclRow) =>
      resourceCatalog.authorization.canViewResource(actor, 'capability_template', row),
    read: (actor: Actor, row: ResourceAclRow) =>
      ownedAcl.getResourceAcl(actor, 'capability_template', row),
    update: (actor: Actor, row: ResourceAclRow, body: UpdateResourceAclBody, updatedAt?: number) =>
      ownedAcl.updateResourceAcl(actor, 'capability_template', row, body, {
        ...(updatedAt === undefined ? {} : { updatedAt }),
      }),
  })
  const developmentAdapterAcl = composeForeignResourceAclFor({
    db,
    accounts,
    identity: developmentAdapterConfigOperations.resourceAclIdentity,
    aclChangeNotice,
  })
  const digitalEmployeeAclIdentityProviders = createDigitalEmployeeResourceCatalogAclProviders(db)
  const digitalEmployeeAcl = Object.freeze({
    employee_definition: composeForeignResourceAclFor({
      db,
      accounts,
      identity: digitalEmployeeAclIdentityProviders.employeeDefinition,
      aclChangeNotice,
    }),
    employee_tool: composeForeignResourceAclFor({
      db,
      accounts,
      identity: digitalEmployeeAclIdentityProviders.employeeTool,
      aclChangeNotice,
    }),
    employee_job_template: composeForeignResourceAclFor({
      db,
      accounts,
      identity: digitalEmployeeAclIdentityProviders.employeeJobTemplate,
      aclChangeNotice,
    }),
  })
  const developmentAclRoutes = Object.freeze({
    mount(request: {
      readonly app: Parameters<typeof mountAclEndpoints>[0]
      readonly type: AclResourceType
      readonly base: string
      readonly notFoundCode: string
      readonly load: (id: string) => Promise<ResourceAclRow | null>
    }) {
      mountAclEndpoints(request.app, {
        type: request.type,
        base: request.base,
        param: 'id',
        load: request.load,
        canView: (actor, row) =>
          resourceCatalog.authorization.canViewResource(actor, request.type, row),
        read: (actor, row) => {
          const type = request.type
          if (type === 'development_adapter')
            return developmentAdapterAcl.getResourceAcl(actor, type, row)
          if (isDigitalEmployeeAclType(type))
            return digitalEmployeeAcl[type].getResourceAcl(actor, type, row)
          return ownedAcl.getResourceAcl(actor, type, row)
        },
        update: (actor, row, body, updatedAt) => {
          const type = request.type
          const options = { ...(updatedAt === undefined ? {} : { updatedAt }) }
          if (type === 'development_adapter')
            return developmentAdapterAcl.updateResourceAcl(actor, type, row, body, options)
          if (isDigitalEmployeeAclType(type))
            return digitalEmployeeAcl[type].updateResourceAcl(actor, type, row, body, options)
          return ownedAcl.updateResourceAcl(actor, type, row, body, options)
        },
        notFoundCode: request.notFoundCode,
      })
    },
  })
  return Object.freeze({
    resourceCatalog,
    classicCatalogs,
    agentResourceIntegrity: classicCatalogs.agentResourceIntegrity,
    // RFC-706: TaskExecution's single-agent launch arm holds the same reservation the agent delete check reads.
    agentLaunches,
    skillCatalogBoot,
    mcpProbeStore,
    mcpProbe: input.mcpProbe,
    // RFC-706: the probe use cases (HTTP composition) take the application's MCP coordinator from here.
    mcpOperationCoordinator,
    mcpTransactionLifecycle,
    mcpCatalog,
    agentCatalog,
    skillCatalog,
    pluginCatalog,
    workflowCatalog,
    builtinWorkflowCatalog,
    workgroupCatalog,
    capabilityTemplateOperations,
    capabilityTemplateAcl,
    developmentAdapterConfigOperations,
    developmentConfigOperations,
    developmentAdapterAcl,
    digitalEmployeeAcl,
    developmentAclRoutes,
    digitalEmployeeAgentTemplates,
  })
}

function isDigitalEmployeeAclType(type: string): type is DigitalEmployeeAclResourceType {
  return (
    type === 'employee_definition' || type === 'employee_tool' || type === 'employee_job_template'
  )
}
export type DaemonResourceCatalogModules = ReturnType<typeof composeDaemonResourceCatalogModules>
