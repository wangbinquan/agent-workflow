// RFC-633 §8.10 — results by view. Each view (the request, normalized; the viewer; the window
// start aligned to 30 seconds) is computed once at a time: while it is computed again, the last
// result is given (the page shows when it was taken); a view is computed again at most every
// max(1 s, 2 × its last duration), so a slow view cannot take the whole page share; a view whose
// scope's version has not moved is served as it is.
//
// The version is read before the data: a result is stored under the version it started with, so
// data newer than its version can never hide behind an older version.

export interface CachedResult<T> {
  readonly value: T
  /** The scope version the value was computed at. */
  readonly version: number
  /** When it was computed (the page's "更新于"). */
  readonly computedAt: number
}

export interface ResultCacheOptions {
  readonly clock: () => number
  /** Views kept (least recently used dropped first). */
  readonly maxEntries?: number
  /** The shortest time between two computations of one view. */
  readonly minIntervalMs?: number
  readonly report?: (error: unknown) => void
}

interface Entry<T> {
  value: T | undefined
  version: number
  computedAt: number
  durationMs: number
  startedAt: number
  inflight: Promise<T> | null
}

/** Windows that end within this of now are "up to now": their end is not part of the key. */
export const OPEN_END_MS = 60_000
/** Design §8.10: the window start of an open window is aligned to this. */
export const WINDOW_ALIGN_MS = 30_000

/** The key part of a window: an open window by its aligned start, a closed one as it is. */
export function windowKeyOf(
  window: { readonly from: number; readonly to: number },
  now: number,
  alignMs: number = WINDOW_ALIGN_MS,
): string {
  if (window.to >= now - OPEN_END_MS) return `open:${Math.floor(window.from / alignMs)}`
  return `closed:${window.from}:${window.to}`
}

export function createResultCache<T>(options: ResultCacheOptions) {
  const { clock } = options
  const maxEntries = options.maxEntries ?? 200
  const minIntervalMs = options.minIntervalMs ?? 1_000
  const entries = new Map<string, Entry<T>>()

  const touch = (key: string, entry: Entry<T>) => {
    entries.delete(key)
    entries.set(key, entry)
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  function start(entry: Entry<T>, version: number, compute: () => Promise<T>): Promise<T> {
    const startedAt = clock()
    entry.startedAt = startedAt
    const run = (async () => {
      try {
        const value = await compute()
        entry.value = value
        entry.version = version
        entry.computedAt = startedAt
        entry.durationMs = Math.max(0, clock() - startedAt)
        return value
      } finally {
        entry.inflight = null
      }
    })()
    entry.inflight = run
    return run
  }

  return {
    /**
     * The view's result for `version`. A stale result is returned at once while a newer one is
     * computed (unless it was computed too recently); with no result yet, the caller waits.
     */
    async read(key: string, version: number, compute: () => Promise<T>): Promise<CachedResult<T>> {
      let entry = entries.get(key)
      if (entry === undefined) {
        entry = { value: undefined, version: -1, computedAt: 0, durationMs: 0, startedAt: 0, inflight: null }
        touch(key, entry)
      } else touch(key, entry)
      if (entry.value === undefined) {
        const value = await (entry.inflight ?? start(entry, version, compute))
        return { value, version: entry.version, computedAt: entry.computedAt }
      }
      if (entry.version >= version || entry.inflight !== null)
        return { value: entry.value, version: entry.version, computedAt: entry.computedAt }
      const interval = Math.max(minIntervalMs, 2 * entry.durationMs)
      if (clock() - entry.startedAt >= interval) {
        start(entry, version, compute).catch((error: unknown) => options.report?.(error))
      }
      return { value: entry.value, version: entry.version, computedAt: entry.computedAt }
    },
    /** Drop every view (a deletion that the versions do not describe, tests). */
    clear(): void {
      entries.clear()
    },
    get size(): number {
      return entries.size
    },
  }
}
