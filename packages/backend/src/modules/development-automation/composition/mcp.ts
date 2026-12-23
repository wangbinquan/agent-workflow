// RFC-672 (RFC-294 S18 step 3, part two): Development Automation's MCP contribution — the graph-limitation tool and the
// capability-template resource kind. It only re-exports; the composition root assembles the surface from it
// (`bootstrap/mcpToolContributions.ts`).
export { DEVELOPMENT_AUTOMATION_MCP_TOOLS } from '../inbound/mcp/graphLimitationTools'
export { CAPABILITY_TEMPLATE_MCP_RESOURCE_KIND } from '../inbound/mcp/resourceKinds'
