// Drives a managed worker by hand: exactly one turn of its loop, without waiting for its cadence.
import type { ManagedWorkerDefinition } from '@/platform/background/definitions'

/** The worker is told to stop while its first cycle runs: it finishes that cycle and returns. */
export async function runOneCycle(definition: Readonly<ManagedWorkerDefinition>): Promise<void> {
  const controller = new AbortController()
  const done = definition.run({ signal: controller.signal, daemonGeneration: 'one-cycle' })
  controller.abort()
  await done
}
