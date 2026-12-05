// RFC-639 — the account administration error (RFC-305). It left `public/types.ts` when the auth and user routes moved
// into this module: no other module imports it (`platform/errors/domainErrors.ts` maps it by name).
export type UserAccessErrorKind = 'forbidden' | 'validation' | 'conflict' | 'not-found'

export class UserAccessError extends Error {
  constructor(
    readonly kind: UserAccessErrorKind,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'UserAccessError'
  }
}
