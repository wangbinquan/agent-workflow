// RFC-662 — the only category → HTTP status table. A `DomainError` names a
// transport-neutral category (`platform/errors`); the inbound adapters render it
// with this table (`errorResponse.ts`), and the few formats that carry an HTTP
// status across a process or release boundary convert at their edge with the two
// lookups below. Type-only imports: this file loads nothing, so leaf modules (the
// git primitives, RFC-377) may use it.

import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AppErrorCategory } from '@/platform/errors/errorCategory'

/** Several categories may share a status; the table is not reversible by itself. */
export const HTTP_STATUS_BY_CATEGORY = Object.freeze({
  'invalid-request': 400,
  unauthenticated: 401,
  forbidden: 403,
  'not-found': 404,
  conflict: 409,
  stale: 409,
  gone: 410,
  'payload-too-large': 413,
  'unsupported-media-type': 415,
  'range-not-satisfiable': 416,
  validation: 422,
  'rate-limited': 429,
  internal: 500,
  'upstream-failed': 502,
  unavailable: 503,
  'upstream-timeout': 504,
} as const satisfies Readonly<Record<AppErrorCategory, ContentfulStatusCode>>)

export function httpStatusOf(error: { readonly category: AppErrorCategory }): ContentfulStatusCode {
  return HTTP_STATUS_BY_CATEGORY[error.category]
}

/**
 * The category a wire `status` stands for, for formats that carry an HTTP status
 * across a process or release boundary (the CrewStation workspace helper, the
 * repository-preparation receipt). Each status in the table maps back to the
 * first category that names it; a status outside the table falls back by class
 * (4xx → invalid-request, otherwise internal), which no release produces.
 */
export function categoryOfHttpStatus(status: number): AppErrorCategory {
  for (const [category, mapped] of Object.entries(HTTP_STATUS_BY_CATEGORY))
    if (mapped === status) return category as AppErrorCategory
  return status >= 400 && status < 500 ? 'invalid-request' : 'internal'
}
