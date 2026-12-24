import type { Agent, CreateAgent, UpdateAgent } from '@agent-workflow/shared'

import { EXECUTION_CONTRACT_RESULT_PORT } from '@agent-workflow/shared'

interface ManagedContractPort {
  readonly name: string
  readonly kind: string | null
}

/** One contract that an agent declares in its extra frontmatter. */
export interface DeclaredExecutionContract {
  readonly contractId: string
  readonly version: number
  readonly outputPort: string
  readonly outputKind: string | null
}

/**
 * The contracts an agent declares, read entry by entry like the agent form reads them: an entry that names no contract
 * is skipped and the others count. `null` means that the agent has no such list.
 */
export function declaredExecutionContracts(
  frontmatterExtra: Readonly<Record<string, unknown>>,
): readonly DeclaredExecutionContract[] | null {
  const declarations = frontmatterExtra.executionContracts
  if (!Array.isArray(declarations)) return null
  const declared: DeclaredExecutionContract[] = []
  for (const declaration of declarations as readonly unknown[]) {
    if (declaration === null || typeof declaration !== 'object') continue
    const value = declaration as Record<string, unknown>
    if (typeof value.contractId !== 'string' || value.contractId.length === 0) continue
    if (typeof value.version !== 'number') continue
    if (!Number.isInteger(value.version) || value.version <= 0) continue
    declared.push({
      contractId: value.contractId,
      version: value.version,
      outputPort: nonEmptyString(value.outputPort) ?? EXECUTION_CONTRACT_RESULT_PORT,
      outputKind: nonEmptyString(value.outputKind),
    })
  }
  return declared
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function executionContractPorts(
  frontmatterExtra: Readonly<Record<string, unknown>>,
): ManagedContractPort[] {
  const ports = new Map<string, ManagedContractPort>()
  for (const { outputPort: name, outputKind: kind } of declaredExecutionContracts(
    frontmatterExtra,
  ) ?? []) {
    ports.set(name, { name, kind: ports.get(name)?.kind ?? kind })
  }
  return [...ports.values()]
}

function canonicalOutputs(
  outputs: readonly string[],
  before: readonly ManagedContractPort[],
  after: readonly ManagedContractPort[],
): string[] {
  const managed = new Set([...before, ...after].map((port) => port.name))
  const ordinary = outputs.filter((port) => !managed.has(port))
  return [...new Set([...ordinary, ...after.map((port) => port.name)])]
}

function reconcileManagedMap<T extends string>(
  patched: Record<string, T> | undefined,
  existing: Record<string, T> | undefined,
  before: readonly ManagedContractPort[],
  after: readonly ManagedContractPort[],
  managedValues?: ReadonlyMap<string, T>,
): Record<string, T> | undefined {
  const source = patched ?? existing
  if (source === undefined && (managedValues?.size ?? 0) === 0) return undefined
  const next = { ...(source ?? {}) }
  for (const port of [...before, ...after]) delete next[port.name]
  for (const [name, value] of managedValues ?? []) next[name] = value
  return next
}

function withoutManagedBranchPorts(
  patched: string[] | undefined,
  existing: string[] | undefined,
  before: readonly ManagedContractPort[],
  after: readonly ManagedContractPort[],
): string[] | undefined {
  const source = patched ?? existing
  if (source === undefined) return undefined
  const managed = new Set([...before, ...after].map((port) => port.name))
  return source.filter((port) => !managed.has(port))
}

/**
 * The execution-contract platform owns its Agent result port. A create path
 * may not persist a declaration without that port, duplicate it, or attach
 * editable output sidecars to it.
 */
export function reconcileCreatedAgentExecutionContractPorts(input: CreateAgent): CreateAgent {
  const after = executionContractPorts(input.frontmatterExtra)
  if (after.length === 0) return input
  const outputKinds = new Map(
    after.flatMap((port) => (port.kind === null ? [] : [[port.name, port.kind] as const])),
  )
  return {
    ...input,
    outputs: canonicalOutputs(input.outputs, [], after),
    outputKinds: reconcileManagedMap(input.outputKinds, undefined, [], after, outputKinds),
    outputWrapperPortNames: reconcileManagedMap(input.outputWrapperPortNames, undefined, [], after),
    branchPorts: withoutManagedBranchPorts(input.branchPorts, undefined, [], after),
  }
}

/**
 * Reconcile the sparse update against the persisted Agent. While at least one
 * contract is declared, `agent-result` is present exactly once and has no
 * independently editable sidecars. Removing the final declaration removes the
 * managed port in the same write.
 */
export function reconcileUpdatedAgentExecutionContractPorts(
  existing: Agent,
  patch: UpdateAgent,
): UpdateAgent {
  const before = executionContractPorts(existing.frontmatterExtra)
  const after = executionContractPorts(patch.frontmatterExtra ?? existing.frontmatterExtra)
  if (before.length === 0 && after.length === 0) return patch
  const outputKindsByPort = new Map(
    after.flatMap((port) => (port.kind === null ? [] : [[port.name, port.kind] as const])),
  )

  const next: UpdateAgent = {
    ...patch,
    outputs: canonicalOutputs(patch.outputs ?? existing.outputs, before, after),
  }
  const outputKinds = reconcileManagedMap(
    patch.outputKinds,
    existing.outputKinds,
    before,
    after,
    outputKindsByPort,
  )
  const outputWrapperPortNames = reconcileManagedMap(
    patch.outputWrapperPortNames,
    existing.outputWrapperPortNames,
    before,
    after,
  )
  const branchPorts = withoutManagedBranchPorts(
    patch.branchPorts,
    existing.branchPorts,
    before,
    after,
  )
  if (outputKinds !== undefined) next.outputKinds = outputKinds
  if (outputWrapperPortNames !== undefined) next.outputWrapperPortNames = outputWrapperPortNames
  if (branchPorts !== undefined) next.branchPorts = branchPorts
  return next
}
