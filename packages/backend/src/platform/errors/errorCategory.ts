// RFC-662 (RFC-294 W9-C step 1). Its own file, so a module that names the category type does not take a dependency on
// the public-error contract (`publicError.ts`), which import allowlists such as RFC-371's and RFC-377's keep closed.

/**
 * RFC-662 — the one transport-neutral error vocabulary. A `DomainError` names
 * one of these; only the inbound adapter (`platform/http/errorResponse.ts`)
 * turns it into a transport status. Several categories may share a status.
 */
export const APP_ERROR_CATEGORIES = Object.freeze([
  'conflict',
  'forbidden',
  'gone',
  'internal',
  'invalid-request',
  'not-found',
  'payload-too-large',
  'range-not-satisfiable',
  'rate-limited',
  'stale',
  'unauthenticated',
  'unavailable',
  'unsupported-media-type',
  'upstream-failed',
  'upstream-timeout',
  'validation',
] as const)

export type AppErrorCategory = (typeof APP_ERROR_CATEGORIES)[number]
