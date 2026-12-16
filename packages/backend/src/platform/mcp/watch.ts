// RFC-247 §4.2 T17 — the blocking watch behind `watch_task`.
//
// A model that launches a task has nothing useful to do until it finishes.
// Polling `get_task` in a loop works but costs a turn each time and teaches the
// model to poll; blocking in one call is both cheaper and what the MCP progress
// protocol is for.
//
// Three constraints shape it:
//
//   · **240s cap.** Long enough to cover most runs, short enough to stay inside
//     the timeouts every HTTP intermediary has an opinion about.
//   · **≤10s heartbeat.** opencode's MCP client sets `resetTimeoutOnProgress`,
//     so a progress notification refreshes ITS timeout too — a heartbeat well
//     inside the client's 30s default keeps a legitimately slow task from being
//     killed by the client while it is still being watched (docs/dev-gotchas.md).
//   · **A timeout is not an error (F8).** Returning `stillRunning: true` with
//     the latest snapshot lets the model decide whether to wait again; an error
//     would tell it something went wrong when nothing did.
//
// RFC-672: this is the mechanism only. The tool's owner hands in how to read the
// subject, when it has settled and what a heartbeat says (Task Execution's
// `watch_task`, `modules/task-execution/inbound/mcp/watchTask.ts`).

/** Hard cap on one watch call. */
export const WATCH_MAX_MS = 240_000
/** Upper bound between heartbeats. */
export const WATCH_HEARTBEAT_MS = 10_000
/** How often the subject is re-read. */
export const WATCH_POLL_MS = 2_000

export interface WatchDeps {
  /** Injected so tests can drive a fake clock instead of waiting 240 seconds. */
  readonly now: () => number
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
}

const REAL: WatchDeps = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      // An `abort` listener added to an already-aborted signal never fires: without this check the sleep would run its
      // full length and the watch would keep polling after its signal was aborted.
      if (signal.aborted) {
        reject(new Error('aborted'))
        return
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(new Error('aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }),
}

export interface WatchOutcome<T> {
  /** The latest read. */
  readonly value: T
  readonly stillRunning: boolean
  readonly waitedMs: number
}

export interface WatchInput<T> {
  /** One read of the subject; a read failure propagates (waiting longer will not help). */
  readonly read: () => Promise<T>
  /** Whether this read means "stop watching". */
  readonly settled: (value: T) => boolean
  /** The heartbeat text for this read, after `elapsedMs`. */
  readonly heartbeat: (value: T, elapsedMs: number) => string
  /** Progress notification; a no-op when the client sent no progressToken. */
  readonly progress: (message: string) => Promise<void>
  readonly signal: AbortSignal
  readonly deps?: WatchDeps
}

export async function watchUntilSettled<T>(input: WatchInput<T>): Promise<WatchOutcome<T>> {
  const deps = input.deps ?? REAL
  const started = deps.now()
  let lastBeat = started

  for (;;) {
    const value = await input.read()
    if (input.settled(value)) {
      return { value, stillRunning: false, waitedMs: deps.now() - started }
    }

    const elapsed = deps.now() - started
    if (elapsed >= WATCH_MAX_MS) {
      return { value, stillRunning: true, waitedMs: elapsed }
    }

    if (deps.now() - lastBeat >= WATCH_HEARTBEAT_MS) {
      lastBeat = deps.now()
      // Progress carries the subject's state so a heartbeat is informative rather
      // than just proof of life.
      await input.progress(input.heartbeat(value, elapsed))
    }

    // RFC-712: the signal may have been aborted while the read or the heartbeat was in flight (a provider switch
    // closing the application's work admission, or the client going away). The abort event has already fired, so a
    // sleep would not see it: end now, like the cap.
    if (input.signal.aborted) {
      return { value, stillRunning: true, waitedMs: deps.now() - started }
    }

    // Never sleep past the cap — otherwise a 2s poll on a 239s-old watch would
    // return at 241s and the "≤240s" promise would be approximate.
    const remaining = WATCH_MAX_MS - (deps.now() - started)
    try {
      await deps.sleep(Math.min(WATCH_POLL_MS, Math.max(remaining, 0)), input.signal)
    } catch (error) {
      // RFC-712: an aborted watch (a provider switch closing the application's work admission, or the client going
      // away) ends like the cap — the latest snapshot and `stillRunning`, not an error; the caller may watch again.
      if (input.signal.aborted) {
        return { value, stillRunning: true, waitedMs: deps.now() - started }
      }
      throw error
    }
  }
}
