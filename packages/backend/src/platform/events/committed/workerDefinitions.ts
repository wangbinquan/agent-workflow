// RFC-341 — W3-owned managed definitions.  W9 may register these definitions
// globally later without changing either worker body.

import {
  defineManagedWorker,
  type ManagedWorkerDefinition,
} from '@/platform/background/definitions'
import type { CommittedEventDispatcher } from './dispatcherWorker'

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

export function createCommittedEventDispatcherWorkerDefinition(input: {
  readonly dispatcher: CommittedEventDispatcher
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
    async run(context) {
      while (!context.signal.aborted) {
        const result = await input.dispatcher.drain(32)
        if (!result.madeProgress) await latch.wait(reconcileMs, context.signal)
      }
    },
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
