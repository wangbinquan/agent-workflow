// RFC-715 — the administration port (`AdminRestoreCoordinatorPort`: plan, stage, status, cancel, cold activation)
// over the restore operation use cases. The plan stays the provider's read-only inspection (unchanged dry run); every
// physical restore — staged or cold — is one restore operation.
import {
  acquireLock,
  isProcessAlive,
  readLivePidFromLock,
  type readPidFromLock,
} from '@/platform/execution/local/daemonLock'
import type { AdminRestoreCoordinatorPort } from '../../application/ports/adminRestoreCoordinator'
import type { RestoreOperationsApplication } from '../../application/restoreOperations'
import type {
  AdminRestoreOperationView,
  AdminRestorePlan,
  RestoreDirection,
} from '../../domain/recovery'
import {
  canCancelRestore,
  restoreGuidance,
  type RestoreOperation,
  type RestoreRollbackEligibility,
} from '../../domain/restoreOperation'
import type { RestoreArtifactPathResolver } from '../restoreArtifactIngress'
import { join } from 'node:path'
import { listLegacyFailedRestores } from './fileRestoreOperationJournal'

export function projectRestoreOperationView(
  operation: RestoreOperation,
  rollback: RestoreRollbackEligibility | null,
): AdminRestoreOperationView {
  const p = operation.payload
  return Object.freeze({
    operationId: p.operationId,
    mode: p.mode,
    provider: p.provider,
    phase: p.phase,
    status: p.status,
    previousGenerationId: p.boundGenerationId,
    generationId: p.generationId,
    acceptedAt: p.times.acceptedAt,
    stagedAt: p.times.stagedAt,
    replacedAt: p.times.replacedAt,
    verifiedAt: p.times.verifiedAt,
    endedAt: p.times.endedAt,
    endReason: p.endReason,
    owner:
      p.owner === null
        ? null
        : Object.freeze({ pid: p.owner.pid, host: p.owner.host, at: p.owner.at }),
    failure:
      p.failure === null
        ? null
        : Object.freeze({
            phase: p.failure.phase,
            step: p.failure.step,
            code: p.failure.code,
            message: p.failure.message,
            at: p.failure.at,
          }),
    cancelable: canCancelRestore(operation),
    rollbackEligible: rollback?.eligible === true,
    guidance: p.status === 'open' ? restoreGuidance(operation) : null,
    // RFC-723: the accepting request, only when the journal recorded one (the other fields are unchanged).
    ...(p.request === undefined
      ? {}
      : {
          request: Object.freeze({ origin: p.request.origin, requestId: p.request.requestId }),
        }),
  })
}

const directionOf = (operation: RestoreOperation, fallback: RestoreDirection): RestoreDirection =>
  operation.payload.staged?.direction ?? fallback

export interface RestoreOperationCoordinatorMechanisms {
  readonly readPidFromLock: typeof readPidFromLock
  readonly isProcessAlive: typeof isProcessAlive
  readonly acquireLock: typeof acquireLock
}

export function createRestoreOperationCoordinator(input: {
  readonly operations: () => RestoreOperationsApplication
  readonly plan: (
    artifactPath: string,
    options: Readonly<{ skipIntegrityCheck: boolean }>,
  ) => Promise<AdminRestorePlan>
  readonly artifacts: RestoreArtifactPathResolver
  readonly appHome: string
  readonly lockPath: string
  readonly mechanisms?: Partial<RestoreOperationCoordinatorMechanisms>
}): AdminRestoreCoordinatorPort {
  const mechanisms: RestoreOperationCoordinatorMechanisms = {
    readPidFromLock: readLivePidFromLock,
    isProcessAlive,
    acquireLock,
    ...input.mechanisms,
  }
  const coordinator: AdminRestoreCoordinatorPort = {
    plan: (artifactRef, options) => input.plan(input.artifacts.pathOf(artifactRef), options),

    async stage(artifactRef, options, context) {
      const outcome = await input.operations().request({
        artifactPath: input.artifacts.pathOf(artifactRef),
        mode: 'staged',
        options,
        ...(context === undefined ? {} : { request: context }),
      })
      return Object.freeze({
        direction:
          outcome.kind === 'accepted' ? outcome.direction : directionOf(outcome.operation, 'same'),
        operationId: outcome.operation.payload.operationId,
        outcome: outcome.kind === 'duplicate' ? ('duplicate' as const) : ('accepted' as const),
      })
    },

    async status() {
      let status: Awaited<ReturnType<RestoreOperationsApplication['status']>>
      try {
        status = await input.operations().status()
      } catch (error) {
        // The panel stays usable when a journal is unreadable (the boot itself fails closed on it).
        if ((error as { code?: unknown } | null)?.code !== 'restore-operation-corrupt') throw error
        return Object.freeze({
          pending: null,
          failed: [
            ...listLegacyFailedRestores(input.appHome),
            Object.freeze({
              dir: join(input.appHome, 'restore-operations'),
              failedAt: null,
              error: error instanceof Error ? error.message : String(error),
            }),
          ],
          operation: null,
        })
      }
      const operation = status.operation
      const pending =
        operation !== null &&
        operation.payload.status === 'open' &&
        operation.payload.mode === 'staged' &&
        operation.payload.phase === 'accepted'
          ? Object.freeze({
              requestedAt: operation.payload.times.acceptedAt,
              stagedBytes: operation.payload.artifactBytes,
              noMigrate: operation.payload.options.noMigrate,
              skipIntegrityCheck: operation.payload.options.skipIntegrityCheck,
            })
          : null
      return Object.freeze({
        pending,
        failed: listLegacyFailedRestores(input.appHome),
        operation:
          operation === null ? null : projectRestoreOperationView(operation, status.rollback),
      })
    },

    async cancel() {
      return Object.freeze({ cleared: (await input.operations().cancel()).cleared })
    },

    async activateLocal(artifactRef, options, context) {
      const pid = mechanisms.readPidFromLock(input.lockPath)
      if (pid !== null && mechanisms.isProcessAlive(pid)) return { status: 'daemon-running', pid }
      let lock: ReturnType<typeof acquireLock>
      try {
        lock = mechanisms.acquireLock(input.lockPath)
      } catch {
        return { status: 'lock-unavailable' }
      }
      try {
        const outcome = await input.operations().request({
          artifactPath: input.artifacts.pathOf(artifactRef),
          mode: 'cold',
          options,
          ...(context === undefined ? {} : { request: context }),
        })
        const p = outcome.operation.payload
        return {
          status: 'completed',
          direction: directionOf(outcome.operation, 'same'),
          safetyBackupPath: p.staged?.safetyBackupPath ?? null,
          migrated: p.staged?.migrated ?? false,
          restored: {
            db: true,
            config: p.staged?.restoredConfig ?? false,
            skills: p.staged?.restoredSkills ?? false,
          },
          operationId: p.operationId,
          outcome: outcome.kind === 'duplicate' ? 'duplicate' : 'completed',
          generationId: p.generationId,
          previousGenerationId: p.boundGenerationId,
        }
      } finally {
        lock.release()
      }
    },
  }
  return Object.freeze(coordinator)
}
