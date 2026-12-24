// RFC-418: provider-session background control: the tasks a daemon goes on with at its start, and the serialized pause /
// resume / stop / close of the task drivers. RFC-737: the periodic work became jobs of the daemon's lifecycle program
// (`periodicRounds.ts`); that program stops them around this control.
import {
  DAEMON_SHUTDOWN_ABORT_REASON,
  PROVIDER_SESSION_CLOSE_ABORT_REASON,
  PROVIDER_SESSION_PAUSE_ABORT_REASON,
} from '@agent-workflow/shared'

import { createLogger } from '@/platform/logging/logger'
import type { TaskBackgroundConfigurationQuery } from './ports/taskBackgroundConfiguration'
import type {
  ProviderBackgroundControl,
  TaskExecutionProviderBackgroundPorts,
} from './ports/providerBackground'

const log = createLogger('task-execution.provider-background')

/** Pause is reversible; stop and close are the only sealing operations. */
export function createTaskExecutionProviderBackground<
  TTicket extends { readonly token: { readonly taskId: string } },
>(runtime: TaskExecutionProviderBackgroundPorts<TTicket>): ProviderBackgroundControl {
  let started = false
  let stopped = false
  let startupRun: Promise<void> | null = null
  let serialized: Promise<unknown> = Promise.resolve()

  async function drainTickets(tickets: readonly TTicket[]): Promise<readonly string[]> {
    await Promise.all(tickets.map((ticket) => runtime.module.runtimeRegistry.awaitStopped(ticket)))
    return Object.freeze(tickets.map((ticket) => ticket.token.taskId))
  }

  const queue = async <T>(operation: () => Promise<T>): Promise<T> => {
    const result = serialized.then(operation, operation)
    serialized = result.then(
      () => undefined,
      () => undefined,
    )
    return await result
  }

  return Object.freeze({
    async start(configuration: TaskBackgroundConfigurationQuery) {
      if (started) throw new Error('task-execution-provider-background-already-started')
      if (stopped) throw new Error('task-execution-provider-background-stopped')
      started = true
      // Startup reads are part of the same drain boundary as auto-resume. Pause
      // and stop cannot overtake a pending selected configuration read.
      const currentRead = (async () => await configuration.read())()
      const run = currentRead
        .then(async (current) => {
          if (!current.autoResumeOnBoot) return
          await runtime.autoResume
            .run({
              breaker: {
                maxPerWindow: current.maxAutoRecoveriesPerWindow,
                windowMs: current.autoRecoveryWindowMs,
              },
            })
            .then(() => undefined)
            .catch((error) => {
              log.warn('boot auto-resume failed', {
                error: error instanceof Error ? error.message : String(error),
              })
            })
        })
        .catch(() => undefined)
        .finally(() => {
          if (startupRun === run) startupRun = null
        })
      startupRun = run
      // Startup must know the selected settings, but auto-resume keeps its
      // original detached behavior; the full run remains tracked for draining.
      // A read failure propagates here; the drain promise observes it as well.
      await currentRead
    },
    async pause(reason?: 'provider-switch' | 'daemon-shutdown') {
      // On a shutdown the drivers hear of it before anything is waited for: what is waited for may be waiting for one.
      const tickets =
        reason === 'daemon-shutdown'
          ? runtime.module.pause(DAEMON_SHUTDOWN_ABORT_REASON)
          : undefined
      await queue(async () => {
        if (startupRun !== null) await startupRun
        await drainTickets(
          await (tickets ?? runtime.module.pause(PROVIDER_SESSION_PAUSE_ABORT_REASON)),
        )
      })
    },
    async resume() {
      await queue(async () => {
        if (stopped) throw new Error('task-execution-provider-background-stopped')
        runtime.module.resume()
      })
    },
    async stop() {
      await queue(async () => {
        if (stopped) return
        stopped = true
        if (startupRun !== null) await startupRun
        await drainTickets(await runtime.module.dispose(PROVIDER_SESSION_CLOSE_ABORT_REASON))
      })
      runtime.driverLifecycle.stop()
    },
    async close(reason: string) {
      const drained = await queue(async () => {
        if (!stopped) {
          stopped = true
          if (startupRun !== null) await startupRun
        }
        return await drainTickets(await runtime.module.dispose(reason))
      })
      runtime.driverLifecycle.stop()
      return drained
    },
    async awaitIdle() {
      await serialized
      if (startupRun !== null) await startupRun
      await runtime.module.awaitIdle()
    },
  })
}
