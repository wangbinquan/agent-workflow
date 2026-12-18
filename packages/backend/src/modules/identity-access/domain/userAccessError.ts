// RFC-639 — the account administration error (RFC-305). It left `public/types.ts` when the auth and user routes moved
// into this module; no other module imports it.
// RFC-721 (RFC-294 W9-C2 step 1): a `DomainError` whose category is its `kind`, so every transport and every
// `instanceof DomainError` classification answers it like any other domain error (one error family, RFC-294 AC-4). The
// constructor, `kind`, `name` and the `details` shape are unchanged.
import { DomainError } from '@/platform/errors/domainErrors'

export type UserAccessErrorKind = 'forbidden' | 'validation' | 'conflict' | 'not-found'

export class UserAccessError extends DomainError {
  declare readonly details?: Readonly<Record<string, unknown>>

  constructor(
    readonly kind: UserAccessErrorKind,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(code, message, kind, details)
    this.name = 'UserAccessError'
  }
}
