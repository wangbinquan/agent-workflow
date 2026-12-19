// RFC-723 (RFC-294 W9-C2, third step) — the request that started an operation: a backup attempt (RFC-716: the attempt
// record and the receipt) and a restore operation (its journal, recorded once at acceptance). One shape for both; the
// backup receipt's field and values are RFC-716's unchanged.

import { z } from 'zod'

/**
 * Where a request came from. Restores are accepted over HTTP (`POST /api/restore`) or by the CLI (`restore --stage`,
 * `restore --yes`); the other origins are the backup writers' (the scheduler, the boot's pre-migration copy, a
 * restore's safety copies, the hosted platform).
 */
export const OPERATION_REQUEST_ORIGINS = [
  'cli',
  'http',
  'scheduled',
  'boot',
  'restore',
  'internal',
] as const
export type OperationRequestOrigin = (typeof OPERATION_REQUEST_ORIGINS)[number]

export const OperationRequestContextSchema = z
  .object({
    origin: z.enum(OPERATION_REQUEST_ORIGINS),
    /** The command's request id (HTTP / CLI), when the caller had one. */
    requestId: z.string().min(1).max(200).nullable(),
  })
  .strict()
export type OperationRequestContext = z.infer<typeof OperationRequestContextSchema>

/**
 * The request a scheduled backup records (RFC-716's value): the scheduler, without a request id. One definition for the
 * SQLite and PostgreSQL scheduled backups (RFC-723 implementation gate S1).
 */
export const SCHEDULED_REQUEST_CONTEXT: OperationRequestContext = Object.freeze({
  origin: 'scheduled',
  requestId: null,
})
