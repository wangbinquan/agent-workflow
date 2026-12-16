import type { SubjectScheduleReferencePort, SubjectTaskReferencePort } from './required-ports'
import type { ResourceCatalogAccountReadsFactory } from '../application/ports/accountReads'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { createAgentPersistenceSemantics } from '../infrastructure/agentPersistenceSemantics'
import type { AgentLaunchReservation } from '../application/agents/agentLaunchReservation'
import type { AgentRuntimeProfileLookup } from '../infrastructure/agentMutationParticipant'
import type {
  SkillContentAvailability,
  SkillVersionPresenceQueries,
} from '../application/skills/contentAvailability'
import type { SkillRestoreMembershipPort } from '../infrastructure/legacy/skillVersion'
import { composeAgentImportQueries } from './agentImportQueries'
import {
  composeAgentResourceIntegrity,
  composeDatabaseAgentResourceInventorySource,
  type AgentResourceIntegrityComposition,
} from './agentResourceIntegrity'
import { composeAgentCatalog } from './agentOperations'
import type { ProviderResourceCatalogComposition } from './providerResourceCatalog'
import type { WorkflowsRealtimeTopic } from '../infrastructure/realtimeTopics'
import { composeSkillCatalog, type SkillCatalogCompositionDependencies } from './skillOperations'
import {
  composeDatabaseWorkflowCatalog,
  composeSkillContentAvailability,
} from './workflowOperations'
import type {
  AgentCatalogModule,
  SkillCatalogModule,
  WorkflowCatalogModule,
} from '../application/catalogModules'

export interface ClassicCatalogBundle {
  readonly agent: AgentCatalogModule
  readonly skill: SkillCatalogModule
  readonly workflow: WorkflowCatalogModule
  readonly agentResourceIntegrity: AgentResourceIntegrityComposition
  /**
   * RFC-359 W4-D23c：技能内容可用性。此前这里是 PostgreSQL 私有的 873 行内容生命周期
   * （ZIP 导入 / 工作流校验 / 启动装配共用），随原生技能实现一并退役；剩下真正被外部需要的
   * 只是「这个技能的内容在不在」，由 AW 的共同启动判据与所选存储事实回答。
   */
  readonly skillContent: SkillContentAvailability
}

/**
 * The shared agent, skill and workflow composition for both daemon providers.
 *
 * `appHome` is the managed Resource Catalog artifact root. Callers never bind
 * filesystem/journal mechanics or persistence semantics themselves.
 */
export interface ClassicCatalogCompositionDependencies extends Omit<
  SkillCatalogCompositionDependencies,
  'db' | 'appHome' | 'restoreMembership'
> {
  readonly db: PersistenceDb
  /** RFC-659: identity-access's account reads (bootstrap binds the factory): agent import and the skill ACL. */
  readonly accounts: ResourceCatalogAccountReadsFactory
  readonly appHome: string
  readonly restoreMembership: SkillRestoreMembershipPort
  readonly taskReferences: SubjectTaskReferencePort
  /** RFC-660: integration's scheduled tasks for the agent and workflow delete checks (bootstrap binds the factory). */
  readonly scheduleReferences: SubjectScheduleReferencePort
  readonly runtimeProfiles: AgentRuntimeProfileLookup
  readonly resourceCatalog: Pick<ProviderResourceCatalogComposition, 'authorization' | 'acl'>
  readonly versionPresence: SkillVersionPresenceQueries
  /** RFC-668: the application's `/ws/workflows` topic (the workflow catalog's change frames). */
  readonly workflowsRealtime: WorkflowsRealtimeTopic
  /** RFC-706: the application's agent-launch reservation, read by the agent delete check. */
  readonly agentLaunches: AgentLaunchReservation
}

export function composeClassicCatalogs(
  input: ClassicCatalogCompositionDependencies,
): ClassicCatalogBundle {
  const skillContent = composeSkillContentAvailability({
    db: input.db,
    versionPresence: input.versionPresence,
  })
  const agentResourceInventory = composeDatabaseAgentResourceInventorySource({
    db: input.db,
    authorization: input.resourceCatalog.authorization,
  })
  const agentResourceIntegrity = composeAgentResourceIntegrity(agentResourceInventory)
  const agent = composeAgentCatalog({
    db: input.db,
    persistence: createAgentPersistenceSemantics({
      taskReferences: input.taskReferences,
      scheduleReferences: input.scheduleReferences,
      db: input.db,
      authorization: input.resourceCatalog.authorization,
      agentLaunches: input.agentLaunches,
    }),
    runtimeProfiles: input.runtimeProfiles,
    resourceCatalog: input.resourceCatalog,
    importQueries: composeAgentImportQueries(input.db, input.accounts),
    resourceIntegrityQueries: agentResourceIntegrity.queries,
    aclChangeNotice: input.aclChangeNotice,
  })
  const skill = composeSkillCatalog({
    db: input.db,
    accounts: input.accounts,
    appHome: input.appHome,
    restoreMembership: input.restoreMembership,
    content: input.content,
    versionReader: input.versionReader,
    lifecycleContent: input.lifecycleContent,
    deletionContent: input.deletionContent,
    versionContent: input.versionContent,
    creationContent: input.creationContent,
    aclChangeNotice: input.aclChangeNotice,
  })
  const workflow = composeDatabaseWorkflowCatalog({
    taskReferences: input.taskReferences,
    scheduleReferences: input.scheduleReferences,
    db: input.db,
    resourceCatalog: input.resourceCatalog,
    skillContent,
    aclChangeNotice: input.aclChangeNotice,
    realtime: input.workflowsRealtime,
  })
  return Object.freeze({ agent, skill, workflow, agentResourceIntegrity, skillContent })
}
