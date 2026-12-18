// RFC-344 — the single descriptor invocation pipeline shared by bindings.

import type { AppErrorCategory } from '@/platform/errors/errorCategory'
import type { PublicErrorCode } from '@/platform/errors/publicError'
import type { VersionedExactCodec } from '@/platform/operations/contracts'
import { DomainError, ValidationError } from '@/platform/errors/domainErrors'

interface InvokableOperation<I, O, C> {
  readonly id: string
  readonly input: VersionedExactCodec<I>
  readonly output: VersionedExactCodec<O>
  readonly publicErrors: ReadonlyArray<PublicErrorCode>
  invoke(context: C, input: I): Promise<O> | O
}

export class OperationContractViolation extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'OperationContractViolation'
  }
}

/**
 * The public code an error is checked against a descriptor's `publicErrors` with.
 * RFC-662: a domain error's category gives it; before RFC-662 its HTTP status
 * did (403 / 404 / 409 / 410 / 422 / 503), and this table keeps that result for
 * every category.
 */
const PUBLIC_CODE_BY_CATEGORY: Readonly<Partial<Record<AppErrorCategory, PublicErrorCode>>> =
  Object.freeze({
    forbidden: 'forbidden',
    'not-found': 'not-found',
    conflict: 'conflict',
    stale: 'conflict',
    gone: 'conflict',
    validation: 'validation-failed',
    unavailable: 'unavailable',
  })

/**
 * A foreign error (not a domain error) whose free-form `kind` happens to be one of these four category names is
 * classified by it rather than by its status. RFC-721: the account error that introduced the rule is a domain error now;
 * the rule stays for the outbound client error that also carries a `kind` (`CrewStationApiError`, whose `kind` is the
 * remote body's `error` field), so its classification does not move.
 */
const FOREIGN_KIND_CATEGORIES: ReadonlySet<unknown> = new Set([
  'conflict',
  'forbidden',
  'not-found',
  'validation',
] as const satisfies ReadonlyArray<AppErrorCategory>)

/**
 * Errors that are not domain errors but carry the HTTP status of a remote call (an outbound client error such as
 * `CrewStationApiError`) keep the classification they had before RFC-662: by that status. Not a category table — it
 * reads a foreign error's own status.
 */
function foreignStatusCode(status: unknown): PublicErrorCode {
  switch (status) {
    case 403:
      return 'forbidden'
    case 404:
      return 'not-found'
    case 409:
    case 410:
      return 'conflict'
    case 412:
      return 'resource-operation-stale'
    case 422:
      return 'validation-failed'
    case 503:
      return 'unavailable'
  }
  return 'internal-error'
}

function declaredErrorCode(error: unknown): PublicErrorCode {
  if (error instanceof DomainError)
    return PUBLIC_CODE_BY_CATEGORY[error.category] ?? 'internal-error'
  if (error !== null && typeof error === 'object') {
    const candidate = error as { readonly kind?: unknown; readonly status?: unknown }
    if (FOREIGN_KIND_CATEGORIES.has(candidate.kind))
      return PUBLIC_CODE_BY_CATEGORY[candidate.kind as AppErrorCategory] ?? 'internal-error'
    return foreignStatusCode(candidate.status)
  }
  return 'internal-error'
}

export async function invokeOperation<I, O, C>(
  descriptor: InvokableOperation<I, O, C>,
  context: C,
  untrustedInput: unknown,
): Promise<O> {
  let input: I
  try {
    input = descriptor.input.parse(untrustedInput)
  } catch {
    throw new ValidationError('validation-failed', `invalid input for operation '${descriptor.id}'`)
  }
  let output: O
  try {
    output = await descriptor.invoke(context, input)
  } catch (error) {
    const code = declaredErrorCode(error)
    if (descriptor.publicErrors.includes(code)) throw error
    throw new OperationContractViolation(
      `${descriptor.id}: undeclared public error category '${code}'`,
      { cause: error },
    )
  }
  try {
    return descriptor.output.parse(output)
  } catch (error) {
    throw new OperationContractViolation(`${descriptor.id}: invalid operation output`, {
      cause: error,
    })
  }
}
