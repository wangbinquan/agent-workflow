// RFC-349 — provider-neutral successor-daemon recovery orchestration.

import type { CodeHostProbeOutcome, CodeHostRecoveryDescriptor } from '../domain/codeHostRecovery'
import type { ExclusiveDaemonLockProof } from '../domain/ownership'
import { TaskExecutionError } from './taskExecutionError'
import { createLogger } from '@/platform/logging/logger'

const log = createLogger('task-execution.recovery')

/** Called outside the failed task's transaction. A conflicting task keeps its owner
 * fenced for reconciliation. Database, authority and process barrier failures still
 * stop boot, since we cannot establish which other tasks they affect. */
export function deferConflictingRecovery(
  deferred: Set<string>,
  taskId: string,
  phase: 'interrupt' | 'finalize',
  error: unknown,
): void {
  if (!(error instanceof TaskExecutionError)) throw error
  // At interruption a stale-owner refusal means prepare did not fence the
  // writer (e.g. a reused daemon generation, RFC-385). Do not reap its runs.
  // Finalization only visits owners already revoked or requiring recovery.
  const isolated =
    error.code === 'task-continuation-stale' ||
    (phase === 'finalize' &&
      (error.code === 'task-execution-stale-owner' ||
        error.code === 'task-execution-recovery-required'))
  if (!isolated) throw error
  deferred.add(taskId)
  log.warn('task boot recovery deferred', { taskId, phase, code: error.code, error: error.message })
}

export interface TaskExecutionRecoveryPreparation {
  readonly revokedTaskIds: readonly string[]
}

export interface TaskExecutionRecoveryFinalization {
  readonly releasedTaskIds: readonly string[]
  /** Unresolved remote writers and inconsistent task records retain their holds. */
  readonly deferredTaskIds?: readonly string[]
  readonly outcomeUnknownTaskIds: readonly string[]
  readonly recoveredProcessEffectIds: readonly string[]
  readonly recoveredCodeHostEffectIds: readonly string[]
  readonly retryAuthorizedCodeHostEffectIds: readonly string[]
}

export interface TaskExecutionProcessRecoveryEvidence extends Readonly<Record<string, unknown>> {
  readonly orphanReaperCompleted: true
}

/** Provider adapter owns candidate reads and every effect/intent/owner CAS.
 * Network probes remain outside its transaction and are returned as evidence
 * for a second fenced atomic phase. */
export interface TaskExecutionRecoveryPersistence {
  prepare(input: {
    readonly lockProof: ExclusiveDaemonLockProof
    readonly now?: number
  }): Promise<TaskExecutionRecoveryPreparation>
  finalize(input: {
    readonly lockProof: ExclusiveDaemonLockProof
    readonly processEvidence: TaskExecutionProcessRecoveryEvidence
    readonly deferredTaskIds?: readonly string[]
    readonly codeHostProbe?: (
      descriptor: CodeHostRecoveryDescriptor,
    ) => Promise<CodeHostProbeOutcome>
    readonly now?: number
  }): Promise<TaskExecutionRecoveryFinalization>
}

export async function prepareTaskExecutionRecovery(input: {
  readonly persistence: TaskExecutionRecoveryPersistence
  readonly lockProof: ExclusiveDaemonLockProof
  readonly now?: number
}): Promise<TaskExecutionRecoveryPreparation> {
  return await input.persistence.prepare({
    lockProof: input.lockProof,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

export async function finalizeTaskExecutionRecovery(input: {
  readonly persistence: TaskExecutionRecoveryPersistence
  readonly lockProof: ExclusiveDaemonLockProof
  readonly processEvidence: TaskExecutionProcessRecoveryEvidence
  readonly deferredTaskIds?: readonly string[]
  readonly codeHostProbe?: (descriptor: CodeHostRecoveryDescriptor) => Promise<CodeHostProbeOutcome>
  readonly now?: number
}): Promise<TaskExecutionRecoveryFinalization> {
  return await input.persistence.finalize({
    lockProof: input.lockProof,
    processEvidence: input.processEvidence,
    ...(input.deferredTaskIds === undefined ? {} : { deferredTaskIds: input.deferredTaskIds }),
    ...(input.codeHostProbe === undefined ? {} : { codeHostProbe: input.codeHostProbe }),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}
