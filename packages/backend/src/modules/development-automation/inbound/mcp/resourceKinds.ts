// RFC-672 (RFC-294 S18 step 3, part two) — the capability templates' MCP resource kind, moved from `platform/mcp/tools.ts`.
// The refs are the ones this module declares next to its capability-template routes (`../http/operationRefs`).
// RFC-304 — the GROUP layer only. `capability-frameworks` is deliberately absent: authoring one is host code
// execution, and an agent editing the templates that configure agents is a loop nobody asked for.

import type { McpResourceKindDef } from '@/platform/mcp/tools'
import { CAPABILITY_TEMPLATE_OPERATION_REFS } from '../http/operationRefs'

export const CAPABILITY_TEMPLATE_MCP_RESOURCE_KIND = Object.freeze({
  kind: 'capability-templates',
  operations: CAPABILITY_TEMPLATE_OPERATION_REFS,
  presentation: {
    note:
      'RFC-309: a capability template is the whole configuration for one capability — the ' +
      'scripts and hooks it runs, the parameters it declares, and which agent and prompt fills ' +
      'each AI slot. Writing `scripts` or `hooks` additionally requires `scripts:author`: those ' +
      'run with the daemon’s own credentials, and a write that changes them without it is ' +
      'rejected whole rather than silently stripped. ' +
      'There is deliberately no tool for capability FRAMEWORKS — authoring one is host code ' +
      'execution, gated on `scripts:author`, and never reachable from a tool surface.',
  },
} satisfies McpResourceKindDef)
