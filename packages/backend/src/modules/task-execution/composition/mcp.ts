// RFC-672 (RFC-294 S18 step 3, part two): Task Execution's MCP contribution — the task tools (`createTaskExecutionMcpTools`). It only re-exports; the composition
// root assembles the surface from it (`bootstrap/mcpToolContributions.ts`).
export { createTaskExecutionMcpTools } from '../inbound/mcp/taskTools'
