// RFC-672 (RFC-294 S18 step 3, part two): Resource Catalog's MCP contribution — the workgroup-room tools, the six catalog resource kinds, and the two refs other owners' composite tools read (`launch_task`: the workflow read; `list_pending_gates`: the pending workgroup rooms). It only re-exports; the composition
// root assembles the surface from it (`bootstrap/mcpToolContributions.ts`).
export { RESOURCE_CATALOG_MCP_TOOLS } from '../inbound/mcp/workgroupRoomTools'
export { RESOURCE_CATALOG_MCP_RESOURCE_KINDS } from '../inbound/mcp/resourceKinds'
export {
  WORKFLOW_OPERATION_REFS,
  WORKGROUP_TASK_OPERATION_REFS,
} from '../inbound/http/operationRefs'
