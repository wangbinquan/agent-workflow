// RFC-672 (RFC-294 S18 step 3, part two): Task Execution's MCP contribution — the task tools (`createTaskExecutionMcpTools`). It only re-exports; the composition
// root assembles the surface from it (`bootstrap/mcpToolContributions.ts`).
// RFC-678: and the workgroup room's tools with the ref `list_pending_gates` reads (the pending workgroup rooms), moved
// here from resource-catalog with the room.
export { createTaskExecutionMcpTools } from '../inbound/mcp/taskTools'
export { WORKGROUP_ROOM_MCP_TOOLS } from '../inbound/mcp/workgroupRoomTools'
export { WORKGROUP_TASK_OPERATION_REFS } from '../inbound/http/operationRefs'
