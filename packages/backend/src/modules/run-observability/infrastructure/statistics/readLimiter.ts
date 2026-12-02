// RFC-633 §8.1 — PostgreSQL: the statistics are read in this process over the connection pool, so
// instead of moving them off the event loop their calls are capped per purpose: the page's reads at
// most four at a time, the statistic jobs' at most two (the projection takes another two), out of a
// pool of sixteen by default (`packages/shared/src/schemas/config.ts`). A call over the cap waits
// for its turn, first come first served. One call may run a few statements at once (`Promise.all`
// inside a query), so the cap is on calls, not on connections.
//
// Paused or closed, the limited ports answer "统计暂不可用" at once, as a read Worker's do, and the
// calls still waiting fail the same way; calls already running finish, and `pause()` / `close()`
// resolve once they have.

import { AsyncLocalStorage } from 'node:async_hooks'
import { statisticsReadPortShape } from './readWorker/protocol'
import type { StatisticsReadPorts } from './readWorker/readPorts'
import { statisticsUnavailable } from './readWorker/unavailable'

export interface LimitedStatisticsReadPorts {
  /** The same ports, at most `limit` calls at once. */
  readonly ports: StatisticsReadPorts
  state(): 'ready' | 'paused' | 'closed'
  /** Calls running and waiting now. */
  load(): { readonly running: number; readonly waiting: number }
  /** Takes no calls until resumed, fails the waiting ones, resolves once the running ones ended. */
  pause(): Promise<void>
  resume(): void
  /** `pause()`, for good. */
  close(): Promise<void>
}

interface Waiting {
  readonly start: () => void
  readonly reject: (error: unknown) => void
}

type Method = (...args: unknown[]) => Promise<unknown>

export function limitStatisticsReadPorts(
  ports: StatisticsReadPorts,
  limit: number,
  options: { readonly startPaused?: boolean } = {},
): LimitedStatisticsReadPorts {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError(`a statistics read limit is a positive integer, not ${limit}`)
  const waiting: Waiting[] = []
  const running = new Set<Promise<unknown>>()
  let paused = options.startPaused ?? false
  let closed = false

  function admitNext(): void {
    while (!paused && !closed && running.size < limit && waiting.length > 0)
      waiting.shift()!.start()
  }

  function run(task: () => Promise<unknown>): Promise<unknown> {
    if (closed) return Promise.reject(statisticsUnavailable('closed'))
    if (paused) return Promise.reject(statisticsUnavailable('paused'))
    return new Promise<unknown>((resolve, reject) => {
      // Capture caller's async context (e.g. live-summary SQL priority) so a call admitted later
      // from another caller's `release()` keeps its own scheduling priority.
      const inCallerContext = AsyncLocalStorage.snapshot()
      const start = () => {
        let work: Promise<unknown>
        try {
          work = Promise.resolve(inCallerContext(task))
        } catch (error) {
          work = Promise.reject(error)
        }
        running.add(work)
        // The slot is free, and the next call admitted, before this call's caller hears back.
        const release = () => {
          running.delete(work)
          admitNext()
        }
        work.then(
          (value) => {
            release()
            resolve(value)
          },
          (error: unknown) => {
            release()
            reject(error)
          },
        )
      }
      // Nobody overtakes a call that already waits.
      if (waiting.length === 0 && running.size < limit) start()
      else waiting.push({ start, reject })
    })
  }

  function rejectWaiting(reason: 'paused' | 'closed'): void {
    for (const call of waiting.splice(0)) call.reject(statisticsUnavailable(reason))
  }

  /** The calls running now have ended (their callers heard back either way). */
  async function runningEnded(): Promise<void> {
    await Promise.allSettled([...running])
  }

  const limited: Record<string, Readonly<Record<string, Method>>> = {}
  for (const [portName, methods] of Object.entries(statisticsReadPortShape(ports))) {
    const port = (ports as unknown as Readonly<Record<string, Readonly<Record<string, Method>>>>)[
      portName
    ]!
    const wrapped: Record<string, Method> = {}
    for (const method of methods) wrapped[method] = (...args) => run(() => port[method]!(...args))
    limited[portName] = Object.freeze(wrapped)
  }

  return Object.freeze({
    ports: Object.freeze(limited) as unknown as StatisticsReadPorts,
    state: () => (closed ? 'closed' : paused ? 'paused' : 'ready'),
    load: () => ({ running: running.size, waiting: waiting.length }),
    pause(): Promise<void> {
      if (!closed && !paused) {
        paused = true
        rejectWaiting('paused')
      }
      return runningEnded()
    },
    resume(): void {
      if (closed || !paused) return
      paused = false
      admitNext()
    },
    close(): Promise<void> {
      closed = true
      rejectWaiting('closed')
      return runningEnded()
    },
  })
}
