// RFC-672 — the assembled MCP tool surface, for tests.
//
// The named tools and resource kinds moved from `platform/mcp/tools.ts` to their owners (`modules/<owner>/inbound/mcp/`)
// and the composition root assembles them (`bootstrap/mcpToolContributions.ts`). Tests take the surface from that one
// assembly, built once per test process (pure data: no catalog registration, no routes), and read it through the names
// they used before: `ALL_TOOLS`, `MCP_RESOURCE_KINDS`, `toolsFor`, `describeResource`, `describeCapabilities`,
// `KINDS_WITH_BODY_SCHEMAS` and the per-kind schema conversions.

import { composeMcpToolSurface } from '@/bootstrap/mcpToolContributions'
import {
  bodySchemasFor as bodySchemasOf,
  querySchemaFor as querySchemaOf,
  type ResourceBodySchemas,
} from '@/platform/mcp/resourceSchemas'
import type {
  McpCapabilities,
  McpPrincipal,
  McpResourceDescription,
  McpResourceKindDef,
  McpToolContext,
  McpToolDef,
} from '@/platform/mcp/tools'
import type { HttpOperationRef, OperationId } from '@/platform/operations/contracts'

export const MCP_TOOL_SURFACE = composeMcpToolSurface()

export const ALL_TOOLS: ReadonlyArray<McpToolDef> = MCP_TOOL_SURFACE.tools

export const MCP_RESOURCE_KINDS: ReadonlyArray<string> = MCP_TOOL_SURFACE.kinds.map(
  (entry) => entry.kind,
)

export function toolsFor(actor: McpPrincipal): ReadonlyArray<McpToolDef> {
  return MCP_TOOL_SURFACE.toolsFor(actor)
}

export function describeResource(kind: string): McpResourceDescription {
  return MCP_TOOL_SURFACE.describeResource(kind)
}

export function toolNamed(name: string): McpToolDef {
  const tool = MCP_TOOL_SURFACE.tools.find((entry) => entry.name === name)
  if (tool === undefined) throw new Error(`${name}: no such MCP tool`)
  return tool
}

/** What the `describe_capabilities` tool answers this actor. */
export async function describeCapabilities(actor: McpPrincipal): Promise<McpCapabilities> {
  const context = { actor } as McpToolContext
  return (await toolNamed('describe_capabilities').handler({}, context)) as McpCapabilities
}

function kindNamed(kind: string): McpResourceKindDef {
  const entry = MCP_TOOL_SURFACE.kinds.find((candidate) => candidate.kind === kind)
  if (entry === undefined) throw new Error(`${kind}: no such MCP resource kind`)
  return entry
}

/** Which kinds report a body schema — the coverage the schema locks iterate. */
export const KINDS_WITH_BODY_SCHEMAS: ReadonlyArray<string> = MCP_TOOL_SURFACE.kinds
  .filter((entry) => entry.bodySchemas !== undefined)
  .map((entry) => entry.kind)

export function bodySchemasFor(kind: string): ResourceBodySchemas {
  return bodySchemasOf(kindNamed(kind).bodySchemas)
}

export function querySchemaFor(kind: string): unknown | undefined {
  return querySchemaOf(kindNamed(kind).querySchema)
}

/** Every operation ref the surface names (tools' named refs and kinds' refs), by id. */
export function operationRefById(id: OperationId): HttpOperationRef | undefined {
  for (const tool of MCP_TOOL_SURFACE.tools)
    for (const ref of Object.values(tool.operations)) if (ref.id === id) return ref
  for (const entry of MCP_TOOL_SURFACE.kinds)
    for (const ref of Object.values(entry.operations)) if (ref?.id === id) return ref
  return undefined
}
