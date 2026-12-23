// RFC-341 — continuous owner of already-admitted RFC-333 gate continuations.

import type { HumanGateArtifactRecovery } from './recoverHumanGateOperations'
import {
  defineManagedWorker,
  type ManagedWorkerDefinition,
} from '@/platform/background/definitions'
import { createWakeLatch } from '@/platform/events/committed/workerDefinitions'

export type PendingHumanGateContinuation = Readonly<{
  taskId: string
  continuationRef: string
}>

export function createHumanGateContinuationWorkerDefinition(input: {
  /** RFC-431: `null` (standalone) — the deployment has no artifact recovery. */
  readonly artifacts?: HumanGateArtifactRecovery | null
  readonly listPending: () => Promise<readonly PendingHumanGateContinuation[]>
  readonly drive: (continuation: PendingHumanGateContinuation) => Promise<void>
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
  let readiness: 'starting' | 'ready' | 'stopped' | 'degraded' = 'stopped'
  let lastError: string | null = null
  let artifactRecoveryAt = Number.NEGATIVE_INFINITY

  const runCycle = async (): Promise<void> => {
    if (
      input.artifacts !== undefined &&
      input.artifacts !== null &&
      now() - artifactRecoveryAt >= 60_000
    ) {
      const report = await input.artifacts.runOnce()
      artifactRecoveryAt = now()
      if (report.failed > 0) lastError = report.errors.join('; ')
    }
    for (const continuation of await input.listPending()) {
      try {
        await input.drive(continuation)
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        input.onError?.({ ...continuation, error })
      }
    }
  }

  const definition = defineManagedWorker({
    id: 'human-gate-continuation',
    owner: 'collaboration',
    kind: 'long-running',
    phase: 'after-ready',
    dependencies: ['task-execution'],
    start() {
      readiness = 'starting'
    },
    async run(context) {
      readiness = 'ready'
      try {
        while (!context.signal.aborted) {
          await runCycle()
          await latch.wait(reconcileMs, context.signal)
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        readiness = 'degraded'
        throw error
      } finally {
        if (readiness !== 'degraded') readiness = 'stopped'
      }
    },
    stop() {
      latch.wake()
      readiness = 'stopped'
    },
    health() {
      return {
        status:
          readiness === 'stopped' ? 'stopped' : readiness === 'degraded' ? 'unhealthy' : 'healthy',
        checkedAt: new Date(now()).toISOString(),
        ...(lastError === null ? {} : { reason: lastError }),
      }
    },
  })
  return { definition, nudge: () => latch.wake() }
}
