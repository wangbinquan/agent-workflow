// RFC-395 I-a: schema-only composition root.
export {
  schemaContribution,
  agents,
  mcpProbes,
  mcpRuntimeTestCreateReceipts,
  mcpRuntimeTestEvents,
  mcpRuntimeTestSessionLeases,
  mcpRuntimeTestSessions,
  mcpRuntimeTestTurns,
  mcps,
  pluginArtifactGenerations,
  plugins,
  resourceBundleApplies,
  skillContentEntries,
  skillOperationLocks,
  skillOperations,
  skillVersions,
  skills,
  workflows,
  workgroupMembers,
  workgroups,
} from './infrastructure/persistence/schema'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeRealtimeResourceAclPort } from './application/adapters/runtime-management-adapter'
import { createRealtimeResourceAcl } from './infrastructure/realtimeResourceAcl'

export function composeRealtimeResourceAcl(db: PersistenceDb) {
  return composeRealtimeResourceAclPort(createRealtimeResourceAcl(db))
}

import { composeReviewUpstreamAgentPort } from './application/adapters/collaboration-adapter'
import { createReviewUpstreamAgentQuery } from './infrastructure/reviewUpstreamAgent'

export function composeReviewUpstreamAgents(db: PersistenceDb) {
  return composeReviewUpstreamAgentPort(createReviewUpstreamAgentQuery(db))
}

export { createMcpRuntimeTestEventRetentionPhase } from './infrastructure/retentionPhase'
// RFC-567: the same-statement workflow name fragment, for bootstrap to hand to Task Execution's task read models (the task
// list page, the task list route, the lifecycle WS projection and the human-gate badge condition).
// RFC-568: and the two execution resource query factories — bootstrap hands them over as factory references (each call
// site passes the handle it holds, so a read inside a transaction stays inside it).
export {
  createAgentExecutionQueries,
  createWorkflowExecutionQueries,
  workflowNameExpression,
} from './infrastructure/executionResourceQueries'

import { composeCollaborationTaskRolePolicy as bindCollaborationTaskRolePolicy } from './application/adapters/collaboration-adapter'
import { resolveTaskRole } from './application/resourceDefaults'
import { hasResourceAclBypass } from './domain/resourceAccess'

export function composeCollaborationTaskRolePolicy() {
  return bindCollaborationTaskRolePolicy({ resolveTaskRole, hasResourceAclBypass })
}

// RFC-399 B1: bootstrap's maintenance job table takes these handlers via composition.
export { createResourceCatalogMaintenanceJobHandlers } from './application/maintenanceJobs'

// RFC-448: MCP probe use cases, the operation coordinators, and the probe-record read the MCP write clock needs.
// RFC-538: the probe options and clock are one application's probe environment. RFC-706: so are the coordinators —
// bootstrap builds each application's MCP and plugin coordinator with this factory.
export {
  composeMcpProbeOperations,
  createMcpProbeEnvironment,
  type McpProbeEnvironment,
  type McpProbeOptions,
} from './composition/mcpProbeOperations'
export { createResourceOperationCoordinator } from './composition/resourceOperationCoordinators'
export { getProbeByMcpId } from './application/mcps/probeRecords'
// RFC-706: each application's resource-catalog bundle builds its agent-launch reservation with this factory.
export { createAgentLaunchReservation } from './application/agents/agentLaunchReservation'

// RFC-504: the built-in workflow catalog lives in infrastructure; bootstrap takes it via composition.
export { createBuiltinWorkflowCatalog } from './infrastructure/builtinWorkflowCatalog'

// RFC-518: the CrewStation / task-image adapters live in infrastructure/crewstation; bootstrap takes them here.
export { composeCrewStationResourceArtifacts } from './infrastructure/crewstation/crewstationArtifacts'
export { createHostedNativePluginReader } from './infrastructure/crewstation/crewstationNativePlugin'
export { executeTaskImagePlugin } from './infrastructure/crewstation/taskImagePlugin'

// RFC-580: the workflow and resource-package HTTP bindings live in this module's inbound layer; server.ts mounts them
// through here (RFC-678: the workgroup task-room binding moved to task-execution with the room).
export { mountWorkflowRoutes } from './inbound/http/workflowRoutes'
export { registerResourcePackageRoutes } from './inbound/http/resourcePackageRoutes'
// RFC-678: the workgroup task room (task-execution's) takes this module's two parts of it — the agent visibility check
// for added members (bound to the room's transaction) and the dynamic-workflow revalidation / save-as; bootstrap hands
// them over (task-execution declares the ports; neither implementation imports task-execution).
export { createWorkgroupRoomAgentVisibility } from './infrastructure/workgroupRoomAgentVisibility'
export { createWorkgroupTaskRoomDynamicWorkflow } from './application/workgroups/taskRoomCollaborators'
// RFC-581: the MCP, skill and plugin HTTP bindings joined this module's inbound layer.
export { mountMcpRoutes } from './inbound/http/mcpRoutes'
export { mountPluginRoutes } from './inbound/http/pluginRoutes'
export { mountSkillRoutes } from './inbound/http/skillRoutes'
// RFC-589: the agent and workgroup bindings (their launch endpoints are task-execution's bindings).
export { mountAgentRoutes } from './inbound/http/agentRoutes'
export { mountWorkgroupRoutes } from './inbound/http/workgroupRoutes'
// RFC-641: the generic GET/PUT `{base}/:id/acl` endpoint mount joined this module's inbound layer (routes/ is empty).
export { mountAclEndpoints } from './inbound/http/resourceAclRoutes'

// RFC-668: the three realtime topics this context publishes on; bootstrap builds each once per daemon application.
export {
  createMcpRuntimeTestsRealtimeTopic,
  createWorkflowsRealtimeTopic,
  createWorkgroupsRealtimeTopic,
  type McpRuntimeTestsRealtimeTopic,
  type WorkflowsRealtimeTopic,
  type WorkgroupsRealtimeTopic,
} from './infrastructure/realtimeTopics'
