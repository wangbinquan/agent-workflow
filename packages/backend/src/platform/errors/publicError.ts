// RFC-294 W0-R — the public error codes an operation descriptor declares (`publicErrors`) and the
// category each stands for. The operation pipeline (`platform/operations/invoke.ts`) checks a thrown
// error against them; the catalog publishes them.
//
// RFC-721 (RFC-294 W9-C2 step 1): the unused second mapping (`toPublicError` / `PublicErrorDTO`, a
// DTO builder no transport ever called) is deleted. The one mapping is the category → status table
// (`platform/http/errorStatus.ts`) that the REST and MCP inbound adapters render with
// (`platform/http/errorResponse.ts`).

import type { AppErrorCategory } from './errorCategory'

export const PUBLIC_ERROR_DEFINITIONS = {
  'not-found': { category: 'not-found', message: 'The requested resource was not found.' },
  forbidden: { category: 'forbidden', message: 'Access is forbidden.' },
  'validation-failed': { category: 'validation', message: 'The request is invalid.' },
  'resource-operation-stale': {
    category: 'stale',
    message: 'The resource changed; refresh and try again.',
  },
  conflict: { category: 'conflict', message: 'The operation conflicts with current state.' },
  unavailable: { category: 'unavailable', message: 'The operation is temporarily unavailable.' },
  'internal-error': { category: 'internal', message: 'An internal error occurred.' },
} as const satisfies Readonly<
  Record<string, { readonly category: AppErrorCategory; readonly message: string }>
>

export type PublicErrorCode = keyof typeof PUBLIC_ERROR_DEFINITIONS
