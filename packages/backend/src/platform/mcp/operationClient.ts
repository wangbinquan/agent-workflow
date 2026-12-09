// RFC-344 / RFC-672 — binding-scoped typed handles exposed to MCP tool adapters.
//
// A tool names the operations it calls (`McpToolSpec.operations`, refs from its owner); each name becomes a handle,
// and `dependency` reaches any operation of the binding by its ref (the composite and parameterized tools). Every
// call is checked against the binding before the invoker runs.

import { bindingAllows } from '@/platform/mcp/operationBindings'
import type {
  HttpOperationInput,
  HttpOperationRef,
  McpOperationBinding,
  OperationInvoker,
  OperationResult,
} from '@/platform/operations/contracts'

/** The operations a tool names, keyed by the handle name its handler calls. */
export type McpOperationRefs = Readonly<Record<string, HttpOperationRef>>

export type McpOperationHandle = (input?: HttpOperationInput) => Promise<OperationResult>

export type McpOperationHandles<R extends McpOperationRefs = McpOperationRefs> = {
  readonly [K in keyof R]: McpOperationHandle
} & {
  /** Closed composite/parameterized dependency selected from the binding. */
  readonly dependency: (
    operation: HttpOperationRef,
    input?: HttpOperationInput,
  ) => Promise<OperationResult>
}

export function createBoundMcpOperationHandles<R extends McpOperationRefs>(input: {
  readonly binding: McpOperationBinding
  readonly operations: R
  readonly invoke: OperationInvoker
  readonly observe: (result: OperationResult) => void
}): McpOperationHandles<R> {
  const run = async (
    operation: HttpOperationRef,
    operationInput?: HttpOperationInput,
  ): Promise<OperationResult> => {
    if (!bindingAllows(input.binding, operation.id)) {
      throw new Error(
        `${input.binding.toolName}: undeclared operation dependency '${operation.id}'`,
      )
    }
    const result = await input.invoke(operation.id, operationInput)
    input.observe(result)
    return result
  }
  const named = Object.fromEntries(
    Object.entries(input.operations).map(([name, operation]) => [
      name,
      (operationInput?: HttpOperationInput) => run(operation, operationInput),
    ]),
  )
  return Object.freeze({
    ...named,
    dependency: run,
  }) as McpOperationHandles<R>
}
