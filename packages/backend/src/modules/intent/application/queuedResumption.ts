import type { Config } from '@agent-workflow/shared'
import type { Logger } from '@/platform/logging/logger'

export interface QueuedIntentResumptionDependencies {
  readonly readConfiguration: () => Config | Promise<Config>
  /**
   * Resume the sessions' queued working-set changes. RFC-713: may resolve with the sessions the application's closed
   * work admission deferred (their changes stay queued); the resumption retries those while its handle runs, and keeps
   * them for its next start when stopped.
   */
  readonly resume: (
    sessionIds: readonly string[],
    config: Config,
  ) => Promise<readonly string[] | void>
  /**
   * RFC-713: list the sessions that still have a queued working-set change. When present, a restarted handle (a source
   * reopened after a failed provider switch) admits them: the changes a freeze left queued are resumed there, not only
   * at the next boot. The first start relies on the boot recovery's notification, as before.
   */
  readonly relist?: () => Promise<readonly string[]>
  readonly onError: (error: unknown) => void | Promise<void>
  /** RFC-713: the pause between retries of deferred sessions (default 1 s). */
  readonly retryMs?: number
}

/** A round that failed is told, not raised: its sessions stay queued. */
export function reportFailedResumption(
  log: Pick<Logger, 'warn'>,
): QueuedIntentResumptionDependencies['onError'] {
  return (error) =>
    log.warn('queued intent working-set admission failed', {
      error: error instanceof Error ? error.message : String(error),
    })
}

interface ResumptionBatch {
  readonly sessionIds: readonly string[]
  admitted: boolean
  readonly done: Promise<void>
}

interface ResumptionLifetime {
  stopped: boolean
  readonly batches: Set<ResumptionBatch>
  readonly reportingFailures: unknown[]
  /** RFC-713: wakes a batch waiting to retry deferred sessions (on stop). */
  readonly wakers: Set<() => void>
}

const DEFAULT_RETRY_MS = 1_000

/** Own only queued admission, not the subsequently dispatched Intent turns. */
export function createQueuedIntentResumption(input: QueuedIntentResumptionDependencies) {
  const pending = new Set<string>()
  let current: ResumptionLifetime | null = null
  let starts = 0
  const retryMs = input.retryMs ?? DEFAULT_RETRY_MS

  const pause = (lifetime: ResumptionLifetime): Promise<void> =>
    new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer)
        lifetime.wakers.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, retryMs)
      lifetime.wakers.add(wake)
    })

  const admit = (
    lifetime: ResumptionLifetime,
    sessionIds: readonly string[],
    relist?: () => Promise<readonly string[]>,
  ): void => {
    const ids = Object.freeze([...sessionIds])
    const batch: ResumptionBatch = {
      sessionIds: ids,
      admitted: false,
      // Register the complete lifetime before either the selected read or the
      // admission can run, including a synchronous reader or rejection.
      done: Promise.resolve()
        .then(async () => {
          if (lifetime.stopped) return
          const config = await input.readConfiguration()
          if (lifetime.stopped) return
          batch.admitted = true
          let targets: readonly string[] = ids
          if (relist !== undefined) {
            const listed = await relist()
            targets = Object.freeze([...new Set([...ids, ...listed])])
            if (targets.length === 0) return
          }
          let deferred = (await input.resume(targets, config)) ?? []
          // RFC-713: the application's work admission refused these (it is closed for a freeze, or not yet reopened
          // on a starting session); their changes are still queued. Retry while this handle runs; once stopped, keep
          // them for the next start.
          while (deferred.length > 0) {
            if (lifetime.stopped) {
              for (const sessionId of deferred) pending.add(sessionId)
              return
            }
            await pause(lifetime)
            if (lifetime.stopped) {
              for (const sessionId of deferred) pending.add(sessionId)
              return
            }
            deferred = (await input.resume(deferred, await input.readConfiguration())) ?? []
          }
        })
        .catch(async (error: unknown) => {
          try {
            await input.onError(error)
          } catch (reportingError) {
            lifetime.reportingFailures.push(reportingError)
          }
        })
        .finally(() => {
          lifetime.batches.delete(batch)
        }),
    }
    lifetime.batches.add(batch)
  }

  return Object.freeze({
    enqueue(sessionIds: readonly string[]): void {
      if (sessionIds.length === 0) return
      if (current === null || current.stopped) {
        for (const sessionId of sessionIds) pending.add(sessionId)
        return
      }
      admit(current, sessionIds)
    },
    start() {
      if (current !== null) throw new Error('intent-queued-resumption-already-started')
      const lifetime: ResumptionLifetime = {
        stopped: false,
        batches: new Set(),
        reportingFailures: [],
        wakers: new Set(),
      }
      current = lifetime
      starts += 1
      const handle = Object.freeze({
        stop(): void {
          if (lifetime.stopped) return
          lifetime.stopped = true
          for (const wake of [...lifetime.wakers]) wake()
          // Retain unread/unadmitted IDs for this same composition's rollback.
          // Already admitted work settles against its original provider.
          for (const batch of lifetime.batches) {
            if (!batch.admitted) {
              for (const sessionId of batch.sessionIds) pending.add(sessionId)
            }
          }
        },
        async drain(): Promise<void> {
          if (!lifetime.stopped) throw new Error('intent-queued-resumption-drain-before-stop')
          await Promise.all([...lifetime.batches].map((batch) => batch.done))
          if (lifetime.reportingFailures.length > 0) {
            throw new AggregateError(
              lifetime.reportingFailures,
              'intent queued resumption error reporting failed',
            )
          }
          if (current === lifetime) current = null
        },
      })
      // RFC-713: a restart lists what is still queued (the first start has the boot recovery's notification).
      const relist = starts > 1 ? input.relist : undefined
      if (pending.size > 0 || relist !== undefined) {
        const sessionIds = [...pending]
        pending.clear()
        admit(lifetime, sessionIds, relist)
      }
      return handle
    },
  })
}
