// RFC-633 §8.10 — results by view. Each view (the request, normalized; the viewer; the window
// span or closed range) is computed once at a time: while it is computed again, the last result is
// given (the page shows when it was taken); a view is computed again at most every
// max(1 s, 2 × its last duration), so a slow view cannot take the whole page share; a view whose
// scope's version and 30-second window bucket have not moved is served as it is.
//
// When a newer version or window bucket arrives during the cooldown window (or while a previous
// recomputation is already in flight), a single deferred timer is scheduled so the update is never
// dropped (design §8.10 / §10).
//
// The version is read before the data: a result is stored under the version it started with, so
// data newer than its version can never hide behind an older version.
//
// "The last result" stands in only for a view that is being watched. A view nobody has read for a
// while (`maxStaleMs`) is computed before it is answered, like one never read: its last result
// may be hours old and describe another window altogether.

export interface CachedResult<T> {
  readonly value: T
  /** The scope version the value was computed at. */
  readonly version: number
  /** When it was computed (the page's "更新于"). */
  readonly computedAt: number
}

export interface ResultCacheOptions {
  readonly clock: () => number
  /**
   * Monotonic clock for measuring elapsed compute duration (`durationMs`), immune to wall-clock
   * adjustments (NTP steps or simulated clock jumps). Defaults to `clock` for deterministic tests.
   */
  readonly monotonicClock?: () => number
  /** Views kept (least recently used dropped first). */
  readonly maxEntries?: number
  /** The shortest time between two computations of one view. */
  readonly minIntervalMs?: number
  /**
   * Maximum views executing `compute()` at once (design §5.5: views take turns on the page share
   * instead of interleaving sub-queries into a single-reader convoy). Cold loads (`value ===
   * undefined`) take priority over background SWR refreshes. Omit for unlimited concurrency.
   */
  readonly maxConcurrent?: number
  /**
   * Cap on simultaneously executing fast warm views (`durationMs < heavyThresholdMs`), preventing
   * two fast views from interleaving on a shared single-slot task gate and doubling their cooldowns.
   */
  readonly maxFastConcurrent?: number
  /**
   * Cap on simultaneously executing heavy views (`durationMs >= heavyThresholdMs`), keeping a
   * fast-view slot open so 30d/90d refreshes never head-of-line block 7d live refreshes.
   */
  readonly maxHeavyConcurrent?: number
  /** Duration threshold (ms) above which a warm view is classified as heavy (default 4,000 ms). */
  readonly heavyThresholdMs?: number
  /**
   * A result older than this — or than four times the time the view takes, when that is longer —
   * is not given while a newer one is computed: the caller waits for the new one. Omit to always
   * give the last result.
   */
  readonly maxStaleMs?: number
  readonly report?: (error: unknown) => void
}

/** How a read asks for its view. */
export interface ResultCacheReadOptions {
  /** Classify the view as heavy (or not) whatever its last duration. */
  readonly heavy?: boolean
  /**
   * The computation to run when the caller is not waiting for it (a refresh behind the last
   * result), e.g. at a lower priority. The caller's own `compute` runs when it waits.
   */
  readonly background?: () => Promise<unknown>
}

/**
 * A refresh that has waited this long for its turn goes ahead of everything that has waited less,
 * whatever it is of: a window that only slid would otherwise wait behind the refreshes of changed
 * versions for as long as busier views keep coming (design §5.5: views take turns).
 */
const REFRESH_PATIENCE_MS = 30_000

interface PendingRefresh<T> {
  readonly version: number
  readonly bucket: number
  /** The computation of a refresh nobody waits for. */
  readonly compute: () => Promise<T>
  /** The same computation as the caller that asked for it would run it while waiting. */
  readonly own: () => Promise<T>
}

interface Entry<T> {
  value: T | undefined
  version: number
  bucket: number
  computedAt: number
  durationMs: number
  startedAt: number
  heavyOverride?: boolean
  inflight: Promise<T> | null
  /** The computation in flight runs as a background one (`ResultCacheReadOptions.background`). */
  inflightBackground: boolean
  pending: PendingRefresh<T> | null
  timer: ReturnType<typeof setTimeout> | null
  evicted: boolean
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

/**
 * Splits a window into a stable cache entry key and a 30-second freshness bucket.
 *
 * For an open fixed-period window (`window.to >= now - OPEN_END_MS`), keying by the logical span
 * keeps the warm entry across 30-second bucket advances so the page returns the previous result
 * immediately (SWR) while refreshing the new bucket in the background instead of forcing a cold
 * synchronous miss every 30 seconds (design §8.10).
 */
export function windowCachePartsOf(
  window: { readonly from: number; readonly to: number },
  now: number,
  alignMs: number = WINDOW_ALIGN_MS,
): { readonly key: string; readonly bucket: number } {
  if (window.to >= now - OPEN_END_MS) {
    const spanSteps = Math.max(1, Math.round((window.to - window.from) / alignMs))
    return { key: `open-span:${spanSteps}`, bucket: Math.floor(window.from / alignMs) }
  }
  return { key: `closed:${window.from}:${window.to}`, bucket: 0 }
}

export function createResultCache<T>(options: ResultCacheOptions) {
  const { clock } = options
  const monotonicClock = options.monotonicClock ?? clock
  const maxEntries = options.maxEntries ?? 200
  const minIntervalMs = options.minIntervalMs ?? 1_000
  const maxConcurrent = options.maxConcurrent
  const maxFastConcurrent = options.maxFastConcurrent
  const maxHeavyConcurrent = options.maxHeavyConcurrent
  const heavyThresholdMs = options.heavyThresholdMs ?? 4_000
  const maxStaleMs = options.maxStaleMs
  const entries = new Map<string, Entry<T>>()
  let activeComputes = 0
  let activeFast = 0
  let activeHeavy = 0
  const coldQueue: (() => void)[] = []
  interface QueuedRefresh {
    readonly entry: Entry<T>
    readonly version: number
    readonly queuedAt: number
    readonly grant: () => void
  }
  const refreshQueue: QueuedRefresh[] = []

  const isHeavyEntry = (entry: Entry<T>): boolean =>
    entry.heavyOverride !== undefined ? entry.heavyOverride : entry.durationMs >= heavyThresholdMs
  const isVersionStale = (item: QueuedRefresh): boolean =>
    item.version > item.entry.version ||
    (item.entry.pending !== null && item.entry.pending.version > item.entry.version)

  const canAdmit = (cold: boolean, heavy: boolean): boolean => {
    if (maxConcurrent !== undefined && activeComputes >= maxConcurrent) return false
    if (cold) return true
    if (heavy) return maxHeavyConcurrent === undefined || activeHeavy < maxHeavyConcurrent
    return maxFastConcurrent === undefined || activeFast < maxFastConcurrent
  }

  const popNextRefresh = (): (() => void) | undefined => {
    if (refreshQueue.length === 0) return undefined
    const now = clock()
    // Priority order:
    // 1. Respect `maxFastConcurrent` / `maxHeavyConcurrent` so fast views never convoy with each
    //    other and heavy views (30d/90d) never occupy the fast-view lane.
    // 2. What has waited `REFRESH_PATIENCE_MS` or longer, the longest wait first.
    // 3. Version-advanced refreshes (live data changed) ahead of pure clock-bucket slides.
    // 4. Shortest-Job-First with gentle linear aging (`durationMs - 0.05 * waitedMs`) so fast
    //    views (7d) run ahead of heavy views (30d/90d) without starving heavy views.
    let bestIndex = -1
    let bestRank = -1
    let bestScore = Infinity
    for (let i = 0; i < refreshQueue.length; i += 1) {
      const item = refreshQueue[i]!
      if (!canAdmit(false, isHeavyEntry(item.entry))) continue
      const waited = Math.max(0, now - item.queuedAt)
      const overdue = waited >= REFRESH_PATIENCE_MS
      const rank = overdue ? 2 : isVersionStale(item) ? 1 : 0
      const score = overdue ? -waited : item.entry.durationMs - 0.05 * waited
      if (bestIndex === -1 || rank > bestRank || (rank === bestRank && score < bestScore)) {
        bestIndex = i
        bestRank = rank
        bestScore = score
      }
    }
    if (bestIndex === -1) return undefined
    return refreshQueue.splice(bestIndex, 1)[0]!.grant
  }

  const admitNext = (): void => {
    while (maxConcurrent === undefined || activeComputes < maxConcurrent) {
      const next = coldQueue.shift() ?? popNextRefresh()
      if (next === undefined) break
      next()
    }
  }

  const releaseSlot = (cold: boolean, heavy: boolean): void => {
    activeComputes -= 1
    if (!cold) {
      if (heavy) activeHeavy -= 1
      else activeFast -= 1
    }
    admitNext()
  }

  const cancelTimer = (entry: Entry<T>) => {
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  const touch = (key: string, entry: Entry<T>) => {
    entries.delete(key)
    entries.set(key, entry)
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      const victim = entries.get(oldest)
      if (victim !== undefined) {
        victim.evicted = true
        cancelTimer(victim)
      }
      entries.delete(oldest)
    }
  }

  const isStale = (entry: Entry<T>, version: number, bucket: number): boolean =>
    version > entry.version || (version === entry.version && bucket > entry.bucket)

  /** The last result is too old to stand in while a newer one is computed. */
  const outlived = (entry: Entry<T>): boolean =>
    maxStaleMs !== undefined &&
    clock() - entry.computedAt > Math.max(maxStaleMs, 4 * entry.durationMs)

  const queuePending = (
    entry: Entry<T>,
    version: number,
    bucket: number,
    compute: () => Promise<T>,
    own: () => Promise<T>,
  ): void => {
    if (
      entry.pending === null ||
      version > entry.pending.version ||
      (version === entry.pending.version && bucket > entry.pending.bucket)
    ) {
      entry.pending = { version, bucket, compute, own }
    }
  }

  function schedulePending(entry: Entry<T>): void {
    if (entry.evicted || entry.inflight !== null || entry.pending === null || entry.timer !== null)
      return
    if (!isStale(entry, entry.pending.version, entry.pending.bucket)) {
      entry.pending = null
      return
    }
    const interval = Math.max(minIntervalMs, 2 * entry.durationMs)
    const remaining = Math.max(10, interval - (clock() - entry.startedAt))
    const handle = setTimeout(() => {
      entry.timer = null
      if (entry.evicted || entry.inflight !== null || entry.pending === null) return
      const next = entry.pending
      if (!isStale(entry, next.version, next.bucket)) {
        entry.pending = null
        return
      }
      const currentInterval = Math.max(minIntervalMs, 2 * entry.durationMs)
      if (clock() - entry.startedAt < currentInterval) {
        schedulePending(entry)
        return
      }
      start(entry, next.version, next.bucket, next.compute, next.own, false).catch(
        (error: unknown) => options.report?.(error),
      )
    }, remaining)
    handle.unref?.()
    entry.timer = handle
  }

  /**
   * `compute` is what runs when nobody waits (a refresh behind the last result); `own` is the
   * same computation as its caller runs it while waiting. A start somebody waits for (`awaited`,
   * or a view never read) runs `own`, also for a newer request it adopts on the way.
   */
  function start(
    entry: Entry<T>,
    initialVersion: number,
    initialBucket: number,
    initialCompute: () => Promise<T>,
    initialOwn: () => Promise<T>,
    awaited: boolean,
  ): Promise<T> {
    cancelTimer(entry)
    entry.pending = null
    // A caller waits for it: it takes its turn as a view never read does.
    const cold = entry.value === undefined || awaited
    const heavy = !cold && isHeavyEntry(entry)
    entry.inflightBackground = !cold && initialCompute !== initialOwn
    entry.startedAt = clock()
    const run = (async () => {
      if (!canAdmit(cold, heavy)) {
        await new Promise<void>((resolve) => {
          const grant = () => {
            activeComputes += 1
            if (!cold) {
              if (heavy) activeHeavy += 1
              else activeFast += 1
            }
            resolve()
          }
          if (cold) coldQueue.push(grant)
          else refreshQueue.push({ entry, version: initialVersion, queuedAt: clock(), grant })
        })
      } else {
        activeComputes += 1
        if (!cold) {
          if (heavy) activeHeavy += 1
          else activeFast += 1
        }
      }
      try {
        if (entry.evicted && !cold) return entry.value as T
        // If a newer `(version, bucket)` arrived while waiting for a turn slot, adopt it directly
        // so we never waste a reader turn computing a superseded version.
        let version = initialVersion
        let bucket = initialBucket
        let compute = cold ? initialOwn : initialCompute
        if (
          entry.pending !== null &&
          (entry.pending.version > version ||
            (entry.pending.version === version && entry.pending.bucket > bucket))
        ) {
          version = entry.pending.version
          bucket = entry.pending.bucket
          compute = cold ? entry.pending.own : entry.pending.compute
          entry.pending = null
        }
        const startedAt = clock()
        const monoStartedAt = monotonicClock()
        entry.startedAt = startedAt
        const value = await compute()
        entry.value = value
        entry.version = version
        entry.bucket = bucket
        entry.computedAt = startedAt
        entry.durationMs = Math.max(0, monotonicClock() - monoStartedAt)
        return value
      } finally {
        releaseSlot(cold, heavy)
        entry.inflight = null
        entry.inflightBackground = false
        if (entry.pending !== null) schedulePending(entry)
      }
    })()
    entry.inflight = run
    return run
  }

  return {
    /**
     * The view's result for `(version, bucket)`. A stale result is returned at once while a newer
     * one is computed (immediately when outside the cooldown interval, or via a deferred timer once
     * the cooldown elapses); with no result yet, the caller waits.
     */
    async read(
      key: string,
      version: number,
      compute: () => Promise<T>,
      bucket = 0,
      readOptions?: ResultCacheReadOptions,
    ): Promise<CachedResult<T>> {
      const behind = (readOptions?.background as (() => Promise<T>) | undefined) ?? compute
      let entry = entries.get(key)
      if (entry === undefined) {
        entry = {
          value: undefined,
          version: -1,
          bucket,
          computedAt: 0,
          durationMs: 0,
          startedAt: 0,
          ...(readOptions?.heavy === undefined ? {} : { heavyOverride: readOptions.heavy }),
          inflight: null,
          inflightBackground: false,
          pending: null,
          timer: null,
          evicted: false,
        }
        touch(key, entry)
      } else {
        if (readOptions?.heavy !== undefined) entry.heavyOverride = readOptions.heavy
        touch(key, entry)
      }
      if (entry.value === undefined) {
        const value = await (entry.inflight ?? start(entry, version, bucket, behind, compute, true))
        return { value, version: entry.version, computedAt: entry.computedAt }
      }
      if (!isStale(entry, version, bucket))
        return { value: entry.value, version: entry.version, computedAt: entry.computedAt }
      // Nobody has read this view for a while: its last result is not given. The caller waits for
      // the computation in flight (a newer request is kept for after it), or for its own — but
      // never behind a background computation, which runs when everything else lets it: then the
      // last result is what there is, as for any view being refreshed.
      if (outlived(entry) && !(entry.inflight !== null && entry.inflightBackground)) {
        if (entry.inflight !== null) queuePending(entry, version, bucket, behind, compute)
        const value = await (entry.inflight ?? start(entry, version, bucket, behind, compute, true))
        return { value, version: entry.version, computedAt: entry.computedAt }
      }
      if (entry.inflight !== null) {
        queuePending(entry, version, bucket, behind, compute)
        return { value: entry.value, version: entry.version, computedAt: entry.computedAt }
      }
      const interval = Math.max(minIntervalMs, 2 * entry.durationMs)
      if (clock() - entry.startedAt >= interval) {
        start(entry, version, bucket, behind, compute, false).catch((error: unknown) =>
          options.report?.(error),
        )
      } else {
        queuePending(entry, version, bucket, behind, compute)
        schedulePending(entry)
      }
      return { value: entry.value, version: entry.version, computedAt: entry.computedAt }
    },
    /** Drop every view (a deletion that the versions do not describe, tests). */
    clear(): void {
      for (const entry of entries.values()) {
        entry.evicted = true
        cancelTimer(entry)
      }
      entries.clear()
    },
    get size(): number {
      return entries.size
    },
  }
}
