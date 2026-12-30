// RFC-341 — W3-owned managed definitions.  W9 may register these definitions
// globally later without changing either worker body.

import {
  defineManagedWorker,
  type ManagedWorkerDefinition,
} from '@/platform/background/definitions'
import type { JobOutcomeReporter } from '@/platform/background/jobOutcomes'
import { createLogger } from '@/platform/logging/logger'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'
import type { CommittedEventDispatcher } from './dispatcherWorker'

const log = createLogger('committed-event-dispatcher')

interface WakeLatch {
  wait(ms: number, signal: AbortSignal): Promise<void>
  wake(): void
}

export function createWakeLatch(): WakeLatch {
  let waiter: (() => void) | null = null
  let pending = false
  return {
    wait(ms, signal) {
      if (pending || signal.aborted) {
        pending = false
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        let settled = false
        const settle = (): void => {
          if (settled) return
          settled = true
          waiter = null
          clearTimeout(timer)
          signal.removeEventListener('abort', settle)
          resolve()
        }
        const timer = setTimeout(settle, ms)
        waiter = settle
        signal.addEventListener('abort', settle, { once: true })
      })
    },
    wake() {
      pending = true
      waiter?.()
    },
  }
}

/** RFC-747: where a worker says what each of its rounds came to. */
type WorkerRounds = Pick<JobOutcomeReporter, 'failed'> & { ended(): void }

/**
 * The loop of a managed worker: one round after another until the daemon stops it. A round that throws is reported, and the
 * next one follows after the pause. Nothing starts a worker again before the daemon itself, so a database that was gone for a
 * moment must not end it.
 */
export async function runRounds(input: {
  readonly signal: AbortSignal
  /** `true`: there may be more to do at once. */
  readonly round: () => Promise<boolean>
  readonly pause: () => Promise<void>
  readonly onRound: WorkerRounds
  readonly onError: (failure: ReturnType<typeof recordedFailure>) => void
}): Promise<void> {
  while (!input.signal.aborted) {
    let more = false
    try {
      more = await input.round()
      input.onRound.ended()
    } catch (error) {
      input.onRound.failed(error)
      input.onError(recordedFailure(error, 'worker-round-error'))
    }
    if (!more) await input.pause()
  }
}

export function createCommittedEventDispatcherWorkerDefinition(input: {
  readonly dispatcher: CommittedEventDispatcher
  readonly rounds: WorkerRounds
  readonly reconcileMs?: number
}): Readonly<{
  definition: Readonly<ManagedWorkerDefinition>
  nudge: () => void
}> {
  const reconcileMs = input.reconcileMs ?? 1_000
  const latch = createWakeLatch()

  const definition = defineManagedWorker({
    id: 'committed-event-dispatcher',
    owner: 'platform.events.committed',
    kind: 'long-running',
    phase: 'after-ready',
    dependencies: ['sqlite', 'event-center'],
    run: (context) =>
      runRounds({
        signal: context.signal,
        round: async () => (await input.dispatcher.drain(32)).madeProgress,
        pause: () => latch.wait(reconcileMs, context.signal),
        onRound: input.rounds,
        onError: ({ code, message }) =>
          log.warn('committed event round failed', { errorCode: code, errorSummary: message }),
      }),
    stop() {
      latch.wake()
    },
  })
  return { definition, nudge: () => latch.wake() }
}

export function startManagedWorkerDefinition(
  definition: Readonly<ManagedWorkerDefinition>,
  daemonGeneration: string,
): Readonly<{
  stop(reason?: string): Promise<void>
  done: Promise<void>
}> {
  const controller = new AbortController()
  const done = definition.run({ signal: controller.signal, daemonGeneration })
  return {
    async stop(reason = 'daemon-stopping') {
      if (!controller.signal.aborted) controller.abort(reason)
      await definition.stop(reason)
      await done
    },
    done,
  }
}
