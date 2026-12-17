// RFC-715 — one physical recovery operation per installation at a time. A restore (cold or staged), a provider move
// and an epoch switch see each other: each start asks this check first, and a conflict names the open operation and
// the command that continues or ends it.
import { DomainError } from '@/platform/errors/domainErrors'
import type { OpenPhysicalOperation } from '../domain/restoreOperation'
import type { PhysicalOperationsView } from './ports/restoreOperations'

export type PhysicalOperationKind = OpenPhysicalOperation['kind']

export function recoveryOperationOpenError(open: OpenPhysicalOperation): DomainError {
  return new DomainError(
    'recovery-operation-open',
    `another physical recovery operation is open: ${open.kind} ${open.operationId} (${open.phase}); ${open.next}`,
    'conflict',
    { kind: open.kind, operationId: open.operationId, phase: open.phase, next: open.next },
  )
}

/** Refuse when an operation of another kind is open (each kind keeps its own one-at-a-time rule). */
export async function assertNoConflictingPhysicalOperation(input: {
  readonly kind: PhysicalOperationKind
  readonly view: PhysicalOperationsView
}): Promise<void> {
  const conflict = (await input.view.open()).find((operation) => operation.kind !== input.kind)
  if (conflict !== undefined) throw recoveryOperationOpenError(conflict)
}
