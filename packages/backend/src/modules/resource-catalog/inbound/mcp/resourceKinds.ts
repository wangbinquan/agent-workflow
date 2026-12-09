// RFC-672 (RFC-294 S18 step 3, part two) — Resource Catalog's six MCP resource kinds, moved from
// `platform/mcp/tools.ts` (operations, presentation) and `platform/mcp/resourceSchemas.ts` (body schemas). The refs
// are this module's descriptor-backed catalog operations (`../http/operationRefs`); the schemas are the same zod
// objects the routes validate with. The composition root lists the kinds in their `resource_read` enum order
// (`bootstrap/mcpToolContributions.ts`).

import {
  CombinedSaveSkillSchema,
  CreateAgentSchema,
  CreateManagedSkillSchema,
  CreateMcpSchema,
  CreatePluginSchema,
  CreateWorkflowSchema,
  CreateWorkgroupSchema,
  UpdateAgentRequestSchema,
  UpdateMcpRequestSchema,
  UpdatePluginRequestSchema,
  UpdateWorkflowSchema,
  UpdateWorkgroupSchema,
} from '@agent-workflow/shared'
import type { McpResourceKindDef } from '@/platform/mcp/tools'
import {
  AGENT_OPERATION_REFS,
  MCP_CATALOG_OPERATION_REFS,
  PLUGIN_OPERATION_REFS,
  SKILL_OPERATION_REFS,
  WORKFLOW_OPERATION_REFS,
  WORKGROUP_OPERATION_REFS,
} from '../http/operationRefs'

export const RESOURCE_CATALOG_MCP_RESOURCE_KINDS = Object.freeze({
  agents: {
    kind: 'agents',
    operations: AGENT_OPERATION_REFS,
    bodySchemas: { create: CreateAgentSchema, update: UpdateAgentRequestSchema },
    presentation: {
      note: 'Updates and deletes are fenced: include `expectedUpdatedAt` and `expectedAclRevision` from a prior read.',
    },
  },
  skills: {
    kind: 'skills',
    operations: SKILL_OPERATION_REFS,
    bodySchemas: { create: CreateManagedSkillSchema, update: CombinedSaveSkillSchema },
    presentation: {
      note:
        'Updates go through the combined-save endpoint and are fenced: include the `expectedToken` ' +
        'from a prior read. Deletes need `expectedToken` + `expectedAclRevision`.',
    },
  },
  mcps: {
    kind: 'mcps',
    operations: MCP_CATALOG_OPERATION_REFS,
    bodySchemas: { create: CreateMcpSchema, update: UpdateMcpRequestSchema },
  },
  plugins: {
    kind: 'plugins',
    operations: PLUGIN_OPERATION_REFS,
    bodySchemas: { create: CreatePluginSchema, update: UpdatePluginRequestSchema },
  },
  workflows: {
    kind: 'workflows',
    operations: WORKFLOW_OPERATION_REFS,
    bodySchemas: { create: CreateWorkflowSchema, update: UpdateWorkflowSchema },
    presentation: {
      note: 'Updates and deletes are fenced: include the `expectedVersion` from a prior read.',
    },
  },
  workgroups: {
    kind: 'workgroups',
    operations: WORKGROUP_OPERATION_REFS,
    bodySchemas: { create: CreateWorkgroupSchema, update: UpdateWorkgroupSchema },
    presentation: {
      note: 'Updates and deletes are fenced: include the `expectedVersion` from a prior read.',
    },
  },
} satisfies Readonly<Record<string, McpResourceKindDef>>)
