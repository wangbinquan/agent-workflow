// RFC-672 (RFC-294 S18 step 3, part two): Collaboration's MCP contribution — the human-gate tools (`createCollaborationMcpTools`). It only re-exports; the composition
// root assembles the surface from it (`bootstrap/mcpToolContributions.ts`).
export { createCollaborationMcpTools } from '../inbound/mcp/gateTools'
