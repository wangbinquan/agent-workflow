// RFC-714 (RFC-294 P1, third batch; RFC-349 I9 / §11.6 / §12.1) — the live-write horizon of one provider runtime.
//
// RFC-349 closes the instant-rollback window at a generation's first *business* write. The PostgreSQL business client
// stamps the generation's first-write marker before every counted write statement (same transaction); this horizon
// decides which writes count:
//   - nothing between a daemon session's composition (`holdUntilServing`) and its `resume` starting to serve
//     (composition, boot steps, recovery — a moved-in candidate composes and boots before it admits anything;
//     CrewStation's hosted barrier is the same rule). A process that never composes a session (a CLI command, a hosted
//     release job) counts every write from the start, as before RFC-714: its writes are business writes (a user
//     created with `agent-workflow user create` is lost by a rollback that does not see it — implementation gate);
//   - nothing inside `runUncountedWrites` (derived and bookkeeping writes the source recomputes on its own: handle
//     start-up repairs, the post-ready reverify, run observation projections, statistics and retention, the
//     authentication last-used touch). Default counted, explicit exemption: an exemption that hides a write the source
//     cannot recompute makes a rollback lossy, so each one is declared by its writer and locked by a guard.
// It also carries the rollback window of a moved-in generation (open while the retained previous pointer exists, the
// marker is empty and the operation is not finalized): the window closes at the first counted write's commit, on
// finalize or on rollback, and listeners hear it once (the provider-switch controller drops its standby source, the
// maintenance service starts).
//
// The uncounted scope is an `AsyncLocalStorage` frame (the same mechanism as the transaction frame,
// `databaseTransaction.ts`). Bun 1.4 propagates it through `await`, timers, intervals and microtasks and restores the
// caller's frame after `run`; a synchronous listener runs in its dispatcher's frame, so a writer that dispatches to
// other modules' listeners from inside its scope exempts their writes too (none of the declared writers does).

import { AsyncLocalStorage } from 'node:async_hooks'

export type LiveWriteWindowCloseReason =
  | 'first-live-write'
  | 'finalized'
  | 'rolled-back'
  | 'stopped'

export interface LiveWriteHorizon {
  /** Whether a write statement now counts as the generation's first live write. */
  countsAsLiveWrite(): boolean
  /**
   * A daemon session composes on this runtime: nothing counts until its `resume` starts serving. Called once, before the
   * session's first boot step. A runtime nobody holds (the CLI, a hosted release job) counts from the start.
   */
  holdUntilServing(): void
  /** The runtime session started serving (`resume`): later writes count unless exempted. Idempotent. */
  startServing(): void
  isServing(): boolean
  /** The rollback window of a moved-in generation is still open (no counted write, not finalized, not rolled back). */
  rollbackWindowOpen(): boolean
  /** Hear the window close once; a closed window calls back at once. Returns the unsubscribe. */
  onWindowClosed(listener: (reason: LiveWriteWindowCloseReason) => void): () => void
  /** Close the window (idempotent: the first reason wins). */
  closeWindow(reason: LiveWriteWindowCloseReason): void
  /** The PostgreSQL client committed its first counted write on this runtime. */
  firstLiveWriteCommitted(): void
}

const uncountedWrites = new AsyncLocalStorage<true>()

/**
 * Run `work` in the uncounted scope: its writes (and the writes of everything it awaits or schedules) never stamp the
 * first-live-write marker. Only for derived or bookkeeping writes the source recomputes itself — the writers are
 * locked by `tests/rfc714-provider-switch-after-freeze-guard.test.ts`.
 */
export function runUncountedWrites<T>(work: () => T): T {
  return uncountedWrites.run(true, work)
}

export function insideUncountedWrites(): boolean {
  return uncountedWrites.getStore() === true
}

export function createLiveWriteHorizon(input: {
  readonly rollbackWindow: boolean
}): LiveWriteHorizon {
  // Counted from the start: only a daemon session's composition holds it until its `resume` serves.
  let serving = true
  let closedFor: LiveWriteWindowCloseReason | null = input.rollbackWindow
    ? null
    : 'first-live-write'
  const listeners = new Set<(reason: LiveWriteWindowCloseReason) => void>()
  const closeWindow = (reason: LiveWriteWindowCloseReason): void => {
    if (closedFor !== null) return
    closedFor = reason
    const heard = [...listeners]
    listeners.clear()
    for (const listener of heard) {
      try {
        listener(reason)
      } catch {
        // A listener's failure is its own (it logs); the window is closed either way.
      }
    }
  }
  return Object.freeze({
    countsAsLiveWrite: () => serving && !insideUncountedWrites(),
    holdUntilServing() {
      serving = false
    },
    startServing() {
      serving = true
    },
    isServing: () => serving,
    rollbackWindowOpen: () => closedFor === null,
    onWindowClosed(listener: (reason: LiveWriteWindowCloseReason) => void) {
      if (closedFor !== null) {
        listener(closedFor)
        return () => undefined
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    closeWindow,
    firstLiveWriteCommitted() {
      closeWindow('first-live-write')
    },
  })
}

/** A runtime without a rollback window (SQLite; a generation that was never moved in): every serving write counts. */
export function closedLiveWriteHorizon(): LiveWriteHorizon {
  return createLiveWriteHorizon({ rollbackWindow: false })
}
