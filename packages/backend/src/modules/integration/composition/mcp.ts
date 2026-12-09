// RFC-672 (RFC-294 S18 step 3, part two): Integration's MCP contribution — the scheduled-task resource kind. It only re-exports; the composition
// root assembles the surface from it (`bootstrap/mcpToolContributions.ts`).
export { SCHEDULED_TASK_MCP_RESOURCE_KIND } from '../inbound/mcp/resourceKinds'
