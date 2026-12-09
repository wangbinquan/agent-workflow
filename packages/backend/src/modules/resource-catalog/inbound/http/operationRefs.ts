// RFC-670 — the operations the workgroup task routes terminate that an MCP tool binds. Their ids keep
// the `collaboration.` prefix: it names the capability, not the module (renaming is out of scope).
// Pure values: `registerRoute` declares each one when its route is mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const WORKGROUP_TASK_OPERATION_REFS = Object.freeze({
  workgroupPendingList: httpOperationRef({
    id: 'collaboration.list-pending-workgroups.v1',
    method: 'GET',
    path: '/api/workgroup-tasks/pending',
  }),
  workgroupRoomGet: httpOperationRef({
    id: 'collaboration.get-workgroup-room.v1',
    method: 'GET',
    path: '/api/workgroup-tasks/:taskId/room',
  }),
  workgroupMessagePost: httpOperationRef({
    id: 'collaboration.post-workgroup-message.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/messages',
  }),
  workgroupStepConfirm: httpOperationRef({
    id: 'collaboration.confirm-workgroup-step.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/confirm',
  }),
  workgroupDynamicWorkflowConfirm: httpOperationRef({
    id: 'collaboration.confirm-dynamic-workflow.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-confirm',
  }),
  workgroupDynamicWorkflowSave: httpOperationRef({
    id: 'collaboration.save-dynamic-workflow.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
  }),
  workgroupAssignmentDeliver: httpOperationRef({
    id: 'collaboration.deliver-workgroup-assignment.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
  }),
  workgroupAssignmentCancel: httpOperationRef({
    id: 'collaboration.cancel-workgroup-assignment.v1',
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
  }),
})

// RFC-672 — the descriptor-backed catalog operations the MCP resource kinds bind (`../mcp/resourceKinds`).
// These are not route metadata: `registerOperationRoute` declares each from its descriptor; the MCP surface checks
// every ref against what the catalog declared for its id (method and path) when it registers
// (`registerMcpToolSurface`, platform/mcp/tools.ts).
export const AGENT_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'agent-catalog.list-agents.v1',
    method: 'GET',
    path: '/api/agents',
  }),
  get: httpOperationRef({
    id: 'agent-catalog.get-agent.v1',
    method: 'GET',
    path: '/api/agents/:id',
  }),
  create: httpOperationRef({
    id: 'agent-catalog.create-agent.v1',
    method: 'POST',
    path: '/api/agents',
  }),
  update: httpOperationRef({
    id: 'agent-catalog.update-agent.v1',
    method: 'PUT',
    path: '/api/agents/:id',
  }),
  delete: httpOperationRef({
    id: 'agent-catalog.delete-agent.v1',
    method: 'DELETE',
    path: '/api/agents/:id',
  }),
})

export const SKILL_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'skill-catalog.list-skills.v1',
    method: 'GET',
    path: '/api/skills',
  }),
  get: httpOperationRef({
    id: 'skill-catalog.get-skill.v1',
    method: 'GET',
    path: '/api/skills/:id',
  }),
  create: httpOperationRef({
    id: 'skill-catalog.create-skill.v1',
    method: 'POST',
    path: '/api/skills',
  }),
  update: httpOperationRef({
    id: 'skill-catalog.save-skill.v1',
    method: 'POST',
    path: '/api/skills/:id/save',
  }),
  delete: httpOperationRef({
    id: 'skill-catalog.delete-skill.v1',
    method: 'DELETE',
    path: '/api/skills/:id',
  }),
})

export const MCP_CATALOG_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'mcp-catalog.list-mcps.v1',
    method: 'GET',
    path: '/api/mcps',
  }),
  get: httpOperationRef({
    id: 'mcp-catalog.get-mcp.v1',
    method: 'GET',
    path: '/api/mcps/:id',
  }),
  create: httpOperationRef({
    id: 'mcp-catalog.create-mcp.v1',
    method: 'POST',
    path: '/api/mcps',
  }),
  update: httpOperationRef({
    id: 'mcp-catalog.update-mcp.v1',
    method: 'PUT',
    path: '/api/mcps/:id',
  }),
  delete: httpOperationRef({
    id: 'mcp-catalog.delete-mcp.v1',
    method: 'DELETE',
    path: '/api/mcps/:id',
  }),
})

export const PLUGIN_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'plugin-catalog.list-plugins.v1',
    method: 'GET',
    path: '/api/plugins',
  }),
  get: httpOperationRef({
    id: 'plugin-catalog.get-plugin.v1',
    method: 'GET',
    path: '/api/plugins/:id',
  }),
  create: httpOperationRef({
    id: 'plugin-catalog.create-plugin.v1',
    method: 'POST',
    path: '/api/plugins',
  }),
  update: httpOperationRef({
    id: 'plugin-catalog.update-plugin.v1',
    method: 'PUT',
    path: '/api/plugins/:id',
  }),
  delete: httpOperationRef({
    id: 'plugin-catalog.delete-plugin.v1',
    method: 'DELETE',
    path: '/api/plugins/:id',
  }),
})

export const WORKFLOW_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'workflow-catalog.list-workflows.v1',
    method: 'GET',
    path: '/api/workflows',
  }),
  get: httpOperationRef({
    id: 'workflow-catalog.get-workflow.v1',
    method: 'GET',
    path: '/api/workflows/:id',
  }),
  create: httpOperationRef({
    id: 'workflow-catalog.create-workflow.v1',
    method: 'POST',
    path: '/api/workflows',
  }),
  update: httpOperationRef({
    id: 'workflow-catalog.update-workflow.v1',
    method: 'PUT',
    path: '/api/workflows/:id',
  }),
  delete: httpOperationRef({
    id: 'workflow-catalog.delete-workflow.v1',
    method: 'DELETE',
    path: '/api/workflows/:id',
  }),
})

export const WORKGROUP_OPERATION_REFS = Object.freeze({
  list: httpOperationRef({
    id: 'workgroup-catalog.list-workgroups.v1',
    method: 'GET',
    path: '/api/workgroups',
  }),
  get: httpOperationRef({
    id: 'workgroup-catalog.get-workgroup.v1',
    method: 'GET',
    path: '/api/workgroups/:id',
  }),
  create: httpOperationRef({
    id: 'workgroup-catalog.create-workgroup.v1',
    method: 'POST',
    path: '/api/workgroups',
  }),
  update: httpOperationRef({
    id: 'workgroup-catalog.update-workgroup.v1',
    method: 'PUT',
    path: '/api/workgroups/:id',
  }),
  delete: httpOperationRef({
    id: 'workgroup-catalog.delete-workgroup.v1',
    method: 'DELETE',
    path: '/api/workgroups/:id',
  }),
})
