// RFC-346 — recovery administration facts. RFC-715 (RFC-294 W9-E): the restore itself is one durable operation
// (`restoreOperation.ts`); these are the administration views over it.

import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { OperationRequestOrigin } from './operationRequest'

export type RestoreDirection = 'same' | 'forward' | 'downgrade'

export interface AdminRestorePlan {
  readonly backupKind: string | null
  readonly backupMigrationCreatedAt: number | null
  readonly binaryMigrationCreatedAt: number
  readonly direction: RestoreDirection
  /** RFC-716: the receipt whose digest equals the archive's (beside it or in the local catalog), or null. */
  readonly receipt: {
    readonly backupId: string
    readonly kind: string
    readonly verifiedAt: number
  } | null
}

export interface AdminRestoreOperationView {
  readonly operationId: string
  readonly mode: 'cold' | 'staged'
  readonly provider: DatabaseProvider
  readonly phase: 'accepted' | 'staged' | 'replaced' | 'verified'
  readonly status: 'open' | 'verified' | 'canceled' | 'rolled-back'
  readonly previousGenerationId: string | null
  readonly generationId: string
  readonly acceptedAt: number
  readonly stagedAt: number | null
  readonly replacedAt: number | null
  readonly verifiedAt: number | null
  readonly endedAt: number | null
  readonly endReason: 'requested' | 'stale-binding' | 'rollback' | null
  readonly owner: Readonly<{ pid: number; host: string; at: number }> | null
  readonly failure: Readonly<{
    phase: string
    step: string
    code: string
    message: string
    at: number
  }> | null
  readonly cancelable: boolean
  readonly rollbackEligible: boolean
  readonly guidance: string | null
  /** RFC-723: the request that accepted the operation (absent when its journal recorded none). */
  readonly request?: Readonly<{ origin: OperationRequestOrigin; requestId: string | null }>
}

export interface AdminRecoveryStatus {
  readonly pending: Readonly<{
    requestedAt: number
    stagedBytes: number | null
    noMigrate: boolean
    skipIntegrityCheck: boolean
  }> | null
  readonly failed: ReadonlyArray<
    Readonly<{
      dir: string
      failedAt: number | null
      error: string | null
    }>
  >
  readonly operation: AdminRestoreOperationView | null
}

export type LocalRestoreActivation =
  | Readonly<{
      status: 'completed'
      direction: RestoreDirection
      safetyBackupPath: string | null
      migrated: boolean
      restored: Readonly<{ db: boolean; config: boolean; skills: boolean }>
      operationId: string
      outcome: 'completed' | 'duplicate'
      generationId: string
      previousGenerationId: string | null
    }>
  | Readonly<{ status: 'daemon-running'; pid: number }>
  | Readonly<{ status: 'lock-unavailable' }>

export function projectAdminRecoveryStatus(status: AdminRecoveryStatus): AdminRecoveryStatus {
  return Object.freeze({
    pending:
      status.pending === null
        ? null
        : Object.freeze({
            requestedAt: status.pending.requestedAt,
            stagedBytes: status.pending.stagedBytes,
            noMigrate: status.pending.noMigrate,
            skipIntegrityCheck: status.pending.skipIntegrityCheck,
          }),
    failed: Object.freeze(
      status.failed.map((failure) =>
        Object.freeze({
          dir: failure.dir,
          failedAt: failure.failedAt,
          error: failure.error,
        }),
      ),
    ),
    operation:
      status.operation === null
        ? null
        : Object.freeze({
            ...status.operation,
            owner:
              status.operation.owner === null ? null : Object.freeze({ ...status.operation.owner }),
            failure:
              status.operation.failure === null
                ? null
                : Object.freeze({ ...status.operation.failure }),
          }),
  })
}
