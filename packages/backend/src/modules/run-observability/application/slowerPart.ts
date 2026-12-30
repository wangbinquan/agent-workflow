// RFC-747 (design §3.2) — a part of a job that is tried less often than its rounds come: a sweep once a minute in a loop that
// looks every second. While its last try failed, a round that did the rest is no success; it would clear a failure that
// still stands. The count grows with every failed try, and a try that succeeds clears it.
export interface SlowerPart {
  /** The last try failed. */
  readonly failing: () => boolean
  /** Does `work` if `everyMs` have passed since it was last tried, whatever became of that try. */
  readonly run: (now: number, work: () => Promise<unknown>) => Promise<void>
}

export function createSlowerPart(everyMs: number): SlowerPart {
  let triedAt = 0
  let failing = false
  return {
    failing: () => failing,
    async run(now, work) {
      if (now - triedAt < everyMs) return
      triedAt = now
      failing = true
      await work()
      failing = false
    },
  }
}
