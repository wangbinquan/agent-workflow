// RFC-723 (RFC-294 W9-C2, third step) — the one derivation of the request context a backup attempt and a restore
// operation record, from the command context the transport handed in (RFC-716's backup-only derivation, now shared).
import type { OperationRequestContext } from '../domain/operationRequest'

/** The command's request id (an HTTP command's correlation id), else the caller's origin without one (the CLI). */
export function operationRequestContextOf(
  context: unknown,
  fallback: OperationRequestContext['origin'],
): OperationRequestContext {
  const correlationId = (context as { correlationId?: unknown } | null)?.correlationId
  return typeof correlationId === 'string' && correlationId.length > 0
    ? { origin: 'http', requestId: correlationId.slice(0, 200) }
    : { origin: fallback, requestId: null }
}
