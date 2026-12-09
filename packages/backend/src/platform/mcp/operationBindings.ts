// RFC-344 / RFC-672 — the closed operation dependency of one MCP tool.
//
// A binding names the operations a tool may invoke and nothing else. RFC-672 (RFC-294 S18 step 3) moved the tables
// out: the owners name their operations with refs declared next to their routes (`HttpOperationRef`), define their
// tools from them, and the composition root assembles the surface. What stays here is the mechanism — the four
// binding shapes and the membership test the bound handles enforce. URL templates and HTTP verbs never reach a
// handler: it invokes refs and supplies typed path / query / body values.

import { operationId } from '@/platform/operations/catalog'
import type {
  HttpOperationRef,
  McpOperationBinding,
  OperationId,
} from '@/platform/operations/contracts'

export function directBinding(toolName: string, operation: HttpOperationRef): McpOperationBinding {
  return Object.freeze({ kind: 'mcp-direct', toolName, operationId: operation.id })
}

export function compositeBinding(
  toolName: string,
  operations: ReadonlyArray<HttpOperationRef>,
): McpOperationBinding {
  return Object.freeze({
    kind: 'mcp-composite',
    toolName,
    dependencies: Object.freeze([...new Set(operations.map((entry) => entry.id))]),
  })
}

export function parameterizedBinding(
  toolName: string,
  cases: ReadonlyArray<{ readonly selector: string; readonly operation: HttpOperationRef }>,
): McpOperationBinding {
  return Object.freeze({
    kind: 'mcp-parameterized',
    toolName,
    cases: Object.freeze(
      cases.map((entry) =>
        Object.freeze({ selector: entry.selector, operationId: entry.operation.id }),
      ),
    ),
  })
}

export function localBinding(toolName: string, id: string): McpOperationBinding {
  return Object.freeze({ kind: 'mcp-local', toolName, operationId: operationId(id) })
}

export function bindingAllows(binding: McpOperationBinding, id: OperationId): boolean {
  switch (binding.kind) {
    case 'mcp-direct':
    case 'mcp-local':
      return binding.operationId === id
    case 'mcp-composite':
      return binding.dependencies.includes(id)
    case 'mcp-parameterized':
      return binding.cases.some((entry) => entry.operationId === id)
  }
}
