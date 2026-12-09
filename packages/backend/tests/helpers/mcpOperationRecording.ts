// RFC-672: tools, bindings and operation refs come from the assembled surface (./mcpToolSurface), not from the
// operation catalog — a pure tool test mounts no routes, so nothing has declared the operations it records.
import { OperationCatalogError } from '@/platform/operations/catalog'
import type {
  HttpOperationInput,
  HttpMethod,
  OperationId,
  OperationInvoker,
  OperationResult,
} from '@/platform/operations/contracts'
import {
  createBoundMcpOperationHandles,
  type McpOperationHandles,
} from '@/platform/mcp/operationClient'
import type { Actor } from './auth/actor'
import { operationRefById, toolNamed } from './mcpToolSurface'

export interface RecordedOperationCall {
  readonly operationId: OperationId
  readonly method: HttpMethod
  readonly path: string
  readonly body?: unknown
  readonly query?: Record<string, string | undefined>
}

/** Test-only stand-in for the already-selected MCP transport door. */
export function mcpTestOperationActor(actor: Actor): Actor {
  return { ...actor, purpose: undefined }
}

function pathFor(template: string, input: HttpOperationInput): string {
  return template.replace(/:([A-Za-z0-9_]+)/g, (_match, name: string) => {
    const value = input.params?.[name]
    if (value === undefined) throw new Error(`${template}: missing ${name}`)
    return encodeURIComponent(String(value))
  })
}

export function recordingOperationInvoker(
  calls: RecordedOperationCall[],
  respond: (call: RecordedOperationCall) => unknown = () => ({}),
): OperationInvoker {
  return async (operationId, input = {}): Promise<OperationResult> => {
    const operation = operationRefById(operationId)
    if (operation === undefined)
      throw new OperationCatalogError(`unknown operation '${operationId}'`)
    const query =
      input.query === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(input.query).map(([name, value]) => [
              name,
              value === undefined ? undefined : String(value),
            ]),
          )
    const call: RecordedOperationCall = {
      operationId,
      method: operation.method,
      path: pathFor(operation.path, input),
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(query === undefined ? {} : { query }),
    }
    calls.push(call)
    return { status: 200, body: respond(call) }
  }
}

export function forwardingOperationInvoker(
  calls: RecordedOperationCall[],
  forward: (call: RecordedOperationCall) => Promise<OperationResult> | OperationResult,
): OperationInvoker {
  return async (operationId, input = {}) => {
    let recorded: RecordedOperationCall | undefined
    await recordingOperationInvoker([], (call) => {
      recorded = call
      return null
    })(operationId, input)
    if (recorded === undefined) throw new Error(`operation '${operationId}' was not recorded`)
    calls.push(recorded)
    return forward(recorded)
  }
}

export function recordingOperationHandles(
  toolName: string,
  calls: RecordedOperationCall[],
  respond: (call: RecordedOperationCall) => unknown = () => ({}),
): McpOperationHandles {
  const tool = toolNamed(toolName)
  return createBoundMcpOperationHandles({
    binding: tool.binding,
    operations: tool.operations,
    invoke: recordingOperationInvoker(calls, respond),
    observe: () => undefined,
  })
}

export function forwardingOperationHandles(
  toolName: string,
  calls: RecordedOperationCall[],
  forward: (call: RecordedOperationCall) => Promise<OperationResult> | OperationResult,
): McpOperationHandles {
  const tool = toolNamed(toolName)
  return createBoundMcpOperationHandles({
    binding: tool.binding,
    operations: tool.operations,
    invoke: forwardingOperationInvoker(calls, forward),
    observe: () => undefined,
  })
}

export function operationHandlesForInvoker(
  toolName: string,
  invoke: OperationInvoker,
): McpOperationHandles {
  const tool = toolNamed(toolName)
  return createBoundMcpOperationHandles({
    binding: tool.binding,
    operations: tool.operations,
    invoke,
    observe: () => undefined,
  })
}
