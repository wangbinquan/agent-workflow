// RFC-341 — continuous owner of already-admitted RFC-333 gate continuations.

import type { HumanGateArtifactRecovery } from './recoverHumanGateOperations'
import {
  defineManagedWorker,
  type ManagedWorkerDefinition,
} from '@/platform/background/definitions'
import { createWakeLatch, runRounds } from '@/platform/events/committed/workerDefinitions'
import { createLogger } from '@/platform/logging/logger'

const log = createLogger('human-gate-continuation')

export type PendingHumanGateContinuation = Readonly<{
  taskId: string
  continuationRef: string
}>

/** RFC-747: where the worker says how each round ended, and which tasks it could not carry on. */
export interface HumanGateContinuationRounds {
  ended(): void
  failed(error: unknown): void
  pieceFailed(taskId: string, error: unknown): void
}

export function createHumanGateContinuationWorkerDefinition(input: {
  /** RFC-431: `null` (standalone) — the deployment has no artifact recovery. */
  readonly artifacts?: HumanGateArtifactRecovery | null
  readonly listPending: () => Promise<readonly PendingHumanGateContinuation[]>
  readonly drive: (continuation: PendingHumanGateContinuation) => Promise<void>
  readonly rounds: HumanGateContinuationRounds
  readonly reconcileMs?: number
  readonly now?: () => number
  readonly onError?: (input: PendingHumanGateContinuation & { error: unknown }) => void
}): Readonly<{
  definition: Readonly<ManagedWorkerDefinition>
  nudge: () => void
}> {
  const now = input.now ?? Date.now
  const reconcileMs = input.reconcileMs ?? 1_000
  const latch = createWakeLatch()
  let artifactRecoveryAt = Number.NEGATIVE_INFINITY

  /** Has a pace of its own, and its failure keeps no continuation waiting. */
  const recoverArtifacts = async (): Promise<void> => {
    if (input.artifacts === undefined || input.artifacts === null) return
    if (now() - artifactRecoveryAt < 60_000) return
    artifactRecoveryAt = now()
    try {
      const { errors } = await input.artifacts.runOnce()
      if (errors.length > 0) log.warn('human-gate artifact recovery failed', { errors })
    } catch (error) {
      log.warn('human-gate artifact recovery failed', {
        errors: [error instanceof Error ? error.message : String(error)],
      })
    }
  }

  /** The next round waits for the pause or a nudge. */
  const round = async (): Promise<false> => {
    await recoverArtifacts()
    for (const continuation of await input.listPending()) {
      try {
        await input.drive(continuation)
      } catch (error) {
        input.rounds.pieceFailed(continuation.taskId, error)
        input.onError?.({ ...continuation, error })
      }
    }
    return false
  }

  const definition = defineManagedWorker({
    id: 'human-gate-continuation',
    owner: 'collaboration',
    kind: 'long-running',
    phase: 'after-ready',
    dependencies: ['task-execution'],
    run: (context) =>
      runRounds({
        signal: context.signal,
        round,
        pause: () => latch.wait(reconcileMs, context.signal),
        onRound: input.rounds,
        onError: ({ code, message }) =>
          log.warn('human-gate continuation round failed', {
            errorCode: code,
            errorSummary: message,
          }),
      }),
    stop() {
      latch.wake()
    },
  })
  return { definition, nudge: () => latch.wake() }
}
