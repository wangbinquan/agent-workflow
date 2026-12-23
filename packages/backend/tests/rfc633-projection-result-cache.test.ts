// RFC-633 §14 items 5–7 (design/RFC-633-observability-complete-live-statistics/design.md §8.10, §6,
// §7.1, §5.5) — the per-view result cache of the statistics pages, and what a response may cover.
//
// Why this test exists: with live statistics every open page refetches on every change. Without a
// per-view single flight, five people on one wide view are five full recomputations; without
// stale-while-revalidate a refetch waits for the slowest query; without the adaptive interval a
// slow view takes the whole page share (design §5.5 read model). And a result stored under a
// version newer than its data hides the change it missed until the next one. On the coverage side,
// a window the backfill has not reached must get no numbers at all (not partial ones), and a window
// that starts before the retention floor is cut there. This file locks:
//   - the key of an open window: its length, with the 30-second block of its start beside it (as the
//     start moves with now, the same entry and its next block every 30 s); a closed window as it is;
//   - one computation per view at a time; the last result given while the next is computed; a
//     view whose version has not moved served as it is; the interval max(1 s, 2 × duration) and a
//     longer minimum where asked (hints: once a minute);
//   - a result stored under the version read before its data;
//   - a failed first computation rejects and is retried; a failed refresh keeps the last result
//     and is reported; the least recently used views go first; `clear`;
//   - `coveredWindow`: before the floor → not covered (retention); across the floor → cut at it;
//     not reached by the backfill → not covered (backfill); `scopeKeyOf` names the version a
//     position reads, one the projection moves.
import { describe, expect, test } from 'bun:test'

import { OBSERVATION_NOT_COVERED_CODE, type ObservationCoverage } from '@agent-workflow/shared'
import { PROJECTION_RETENTION_MS } from '@/modules/run-observability/application/projection/jobs'
import {
  createPriorityGate,
  runWithQueryPriority,
  withQueryPriority,
} from '@/modules/run-observability/application/statistics/ports'
import { scopesOfUnit } from '@/modules/run-observability/application/projection/ports'
import {
  coveredWindow,
  retentionFloorOf,
  scopeKeyOf,
} from '@/modules/run-observability/application/statistics/coverage'
import {
  OPEN_END_MS,
  WINDOW_ALIGN_MS,
  createResultCache,
  windowCachePartsOf,
} from '@/modules/run-observability/application/statistics/resultCache'
import { ConflictError } from '@/platform/errors/domainErrors'
import {
  DAY_MS,
  SECOND,
  T0,
  deferred,
  handClock,
  macrotask,
} from './helpers/rfc633ProjectionFixtures'

describe('RFC-633 §8.10 — the key of a window', () => {
  test('an open window by its length and the 30-second block of its start; a closed one as it is', () => {
    expect(WINDOW_ALIGN_MS).toBe(30 * SECOND)
    const now = T0
    const week = 7 * DAY_MS
    const open = windowCachePartsOf({ from: now - week, to: now }, now)
    // The same 30-second block of starts is one view; a few seconds of length make no other one.
    expect(
      windowCachePartsOf({ from: now - week + 14 * SECOND, to: now + 5 * SECOND }, now),
    ).toEqual(open)
    expect(windowCachePartsOf({ from: now - week + 30 * SECOND, to: now }, now).bucket).toBe(
      open.bucket + 1,
    )
    // A fixed period moves on with now: the same entry, its next block every 30 seconds.
    const later = now + 30 * SECOND
    expect(windowCachePartsOf({ from: later - week, to: later }, later)).toEqual({
      key: open.key,
      bucket: open.bucket + 1,
    })
    // A window that ends within a minute of now is still open; one that ended earlier is closed.
    expect(windowCachePartsOf({ from: now - week, to: now - OPEN_END_MS }, now).bucket).toBe(
      open.bucket,
    )
    expect(windowCachePartsOf({ from: now - week, to: now - OPEN_END_MS - 1 }, now)).toEqual({
      key: `closed:${now - week}:${now - OPEN_END_MS - 1}`,
      bucket: 0,
    })
  })
})

describe('RFC-633 §8.10 — one result per view', () => {
  test('one computation per view at a time: everyone waiting gets its result', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now })
    let computations = 0
    const gate = deferred<string>()
    const compute = async () => {
      computations++
      return await gate.promise
    }
    const first = cache.read('view', 1, compute)
    const second = cache.read('view', 1, compute)
    gate.resolve('v1')
    expect(await first).toEqual({ value: 'v1', version: 1, computedAt: T0 })
    expect(await second).toEqual({ value: 'v1', version: 1, computedAt: T0 })
    expect(computations).toBe(1)
  })

  test('a view whose version has not moved is served as it is', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now })
    await cache.read('view', 4, async () => 'v4')
    let computations = 0
    clock.advance(60 * SECOND)
    const compute = async () => {
      computations++
      return 'again'
    }
    expect((await cache.read('view', 4, compute)).value).toBe('v4')
    expect((await cache.read('view', 3, compute)).value).toBe('v4')
    expect(computations).toBe(0)
  })

  test('the last result while the next is computed, at most every max(1 s, 2 × its duration)', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now })
    // The first computation takes 3 seconds.
    await cache.read('view', 1, async () => {
      clock.advance(3 * SECOND)
      return 'v1'
    })
    let computations = 0
    const gate = deferred<string>()
    const compute = async () => {
      computations++
      return await gate.promise
    }
    clock.set(T0 + 5 * SECOND)
    expect(await cache.read('view', 2, compute)).toEqual({
      value: 'v1',
      version: 1,
      computedAt: T0,
    })
    expect(computations).toBe(0)
    clock.set(T0 + 6 * SECOND)
    expect((await cache.read('view', 2, compute)).value).toBe('v1')
    expect(computations).toBe(1)
    // While it is computed: the last result, no second computation.
    expect((await cache.read('view', 3, compute)).value).toBe('v1')
    expect(computations).toBe(1)
    gate.resolve('v2')
    await macrotask()
    expect(await cache.read('view', 2, compute)).toEqual({
      value: 'v2',
      version: 2,
      computedAt: T0 + 6 * SECOND,
    })
  })

  test('a fast view is computed again at most once a second; a longer minimum where asked', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<number>({ clock: clock.now })
    let computations = 0
    const compute = async () => ++computations
    await cache.read('view', 1, compute)
    clock.advance(999)
    await cache.read('view', 2, compute)
    expect(computations).toBe(1)
    clock.advance(1)
    await cache.read('view', 2, compute)
    expect(computations).toBe(2)

    const hints = createResultCache<number>({ clock: clock.now, minIntervalMs: 60 * SECOND })
    let hinted = 0
    const hint = async () => ++hinted
    await hints.read('capability', 1, hint)
    clock.advance(59 * SECOND)
    await hints.read('capability', 2, hint)
    expect(hinted).toBe(1)
    clock.advance(SECOND)
    await hints.read('capability', 2, hint)
    expect(hinted).toBe(2)
  })

  test('a result is stored under the version read before its data', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now })
    // The page read version 1, then the data; a change (version 2) landed in between.
    let dataVersion = 1
    await cache.read('view', 1, async () => {
      dataVersion = 2
      return `data@${dataVersion}`
    })
    expect((await cache.read('view', 1, async () => 'unused')).version).toBe(1)
    // A reader that saw version 2 does not take the result for it: it is computed again.
    clock.advance(SECOND)
    let computations = 0
    await cache.read('view', 2, async () => {
      computations++
      return 'data@2'
    })
    expect(computations).toBe(1)
    await macrotask()
    expect(await cache.read('view', 2, async () => 'unused')).toMatchObject({
      value: 'data@2',
      version: 2,
    })
  })

  test('a failed first computation rejects and is tried again; a failed refresh keeps the last result', async () => {
    const clock = handClock(T0)
    const reported: unknown[] = []
    const cache = createResultCache<string>({
      clock: clock.now,
      report: (error) => void reported.push(error),
    })
    await expect(
      cache.read('view', 1, async () => {
        throw new Error('the query failed')
      }),
    ).rejects.toThrow('the query failed')
    expect((await cache.read('view', 1, async () => 'v1')).value).toBe('v1')

    clock.advance(SECOND)
    expect(
      (
        await cache.read('view', 2, async () => {
          throw new Error('the refresh failed')
        })
      ).value,
    ).toBe('v1')
    await macrotask()
    expect(reported.map(String)).toEqual(['Error: the refresh failed'])
    expect(await cache.read('view', 1, async () => 'unused')).toMatchObject({
      value: 'v1',
      version: 1,
    })
    clock.advance(SECOND)
    await cache.read('view', 2, async () => 'v2')
    await macrotask()
    expect((await cache.read('view', 2, async () => 'unused')).value).toBe('v2')
  })

  test('the least recently used views go first; clear drops every view', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now, maxEntries: 2 })
    const computed: string[] = []
    const compute = (key: string) => async () => {
      computed.push(key)
      return key
    }
    await cache.read('a', 1, compute('a'))
    await cache.read('b', 1, compute('b'))
    await cache.read('a', 1, compute('a'))
    await cache.read('c', 1, compute('c'))
    expect(cache.size).toBe(2)
    await cache.read('a', 1, compute('a'))
    await cache.read('b', 1, compute('b'))
    expect(computed).toEqual(['a', 'b', 'c', 'b'])
    cache.clear()
    expect(cache.size).toBe(0)
    await cache.read('a', 1, compute('a'))
    expect(computed.at(-1)).toBe('a')
  })
})

describe('RFC-633 §6 / §7.1 — what a response may cover', () => {
  const NOW = T0 + 400 * DAY_MS
  const FLOOR = NOW - PROJECTION_RETENTION_MS
  const coverage = (coveredFrom: number | null): ObservationCoverage => ({
    coveredFrom,
    complete: false,
    backfill: { done: 0, total: PROJECTION_RETENTION_MS },
    lagMs: null,
    failedUnits: 0,
    unfinishedProjected: true,
    version: 3,
  })
  const notCovered = (window: { from: number; to: number }, covered: ObservationCoverage) => {
    try {
      coveredWindow(window, covered, NOW)
    } catch (error) {
      return error
    }
    throw new Error('the window was covered')
  }

  test('the retention floor is a year and a day back', () => {
    expect(PROJECTION_RETENTION_MS).toBe(366 * DAY_MS)
    expect(retentionFloorOf(NOW)).toBe(FLOOR)
  })

  test('a window entirely before the floor has nothing kept: not covered, for retention', () => {
    const error = notCovered({ from: FLOOR - 10 * DAY_MS, to: FLOOR }, coverage(FLOOR))
    expect(error).toBeInstanceOf(ConflictError)
    expect(error).toMatchObject({
      code: OBSERVATION_NOT_COVERED_CODE,
      category: 'conflict',
      details: { reason: 'retention', coverage: coverage(FLOOR) },
    })
  })

  test('a window that starts before the floor is cut there, and says so', () => {
    expect(
      coveredWindow({ from: FLOOR - DAY_MS, to: FLOOR + DAY_MS }, coverage(FLOOR), NOW),
    ).toEqual({
      from: FLOOR,
      to: FLOOR + DAY_MS,
      cut: true,
    })
    expect(coveredWindow({ from: NOW - DAY_MS, to: NOW }, coverage(FLOOR), NOW)).toEqual({
      from: NOW - DAY_MS,
      to: NOW,
      cut: false,
    })
  })

  test('a window the backfill has not reached gets no numbers at all', () => {
    for (const [window, covered] of [
      [{ from: NOW - DAY_MS, to: NOW }, coverage(null)],
      [{ from: NOW - 2 * DAY_MS, to: NOW }, coverage(NOW - DAY_MS)],
      // Cut at the floor, still before what the backfill has reached.
      [{ from: FLOOR - DAY_MS, to: NOW }, coverage(FLOOR + DAY_MS)],
    ] as const) {
      expect(notCovered(window, covered)).toMatchObject({
        code: OBSERVATION_NOT_COVERED_CODE,
        details: { reason: 'backfill' },
      })
    }
    expect(coveredWindow({ from: NOW - DAY_MS, to: NOW }, coverage(NOW - DAY_MS), NOW).cut).toBe(
      false,
    )
  })

  test('the version a position reads is one the projection moves', () => {
    expect(scopeKeyOf({ type: null, capability: null, unit: null })).toBe('all')
    expect(scopeKeyOf({ type: 'platform', capability: 'commit', unit: null })).toBe('all')
    expect(scopeKeyOf({ type: 'workflow', capability: null, unit: null })).toBe('type:workflow')
    expect(scopeKeyOf({ type: 'workflow', capability: 'wf-1', unit: null })).toBe(
      'capability:workflow:wf-1',
    )
    const moved = scopesOfUnit({ type: 'digital-employee', capability: 'emp-1' })
    for (const position of [
      { type: null, capability: null, unit: null },
      { type: 'digital-employee', capability: null, unit: null },
      { type: 'digital-employee', capability: 'emp-1', unit: null },
    ] as const)
      expect(moved).toContain(scopeKeyOf(position))
  })

  test('RFC-633 P1-1/P1-2: open-span SWR survives 30s bucket slides and schedules deferred refresh after cooldown', async () => {
    const week = 7 * DAY_MS
    const a = windowCachePartsOf({ from: NOW - week, to: NOW }, NOW)
    const b = windowCachePartsOf(
      { from: NOW + 35 * SECOND - week, to: NOW + 35 * SECOND },
      NOW + 35 * SECOND,
    )
    expect(a.key).toBe(b.key)
    expect(b.bucket).toBe(a.bucket + 1)

    // Real-clock deferred refresh: a version change arriving inside cooldown is scheduled and runs
    // automatically once the cooldown elapses (never silently dropped).
    const cache = createResultCache<string>({ clock: Date.now, minIntervalMs: 30 })
    let runs = 0
    expect((await cache.read(a.key, 1, async () => `v${++runs}`, a.bucket)).value).toBe('v1')
    // Arrives immediately inside 30ms cooldown: returns stale v1 now and arms deferred timer.
    expect((await cache.read(a.key, 2, async () => `v${++runs}`, b.bucket)).value).toBe('v1')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect((await cache.read(a.key, 2, async () => `v${++runs}`, b.bucket)).value).toBe('v2')
    expect(runs).toBe(2)
    cache.clear()
  })

  test('RFC-633 2B P2-1: bucket monotonicity prevents downgrade, preserves higher pending version, and reschedules early timer wakeups', async () => {
    // 1. Older open-window bucket from a lagging tab must not downgrade or trigger recompute.
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now, minIntervalMs: 20 })
    let runs = 0
    expect((await cache.read('open-7d', 2, async () => `run-${++runs}`, 10)).value).toBe('run-1')
    clock.advance(100)
    expect((await cache.read('open-7d', 2, async () => `run-${++runs}`, 9)).value).toBe('run-1')
    expect(runs).toBe(1)

    // 2. While inflight, a lower version with a newer bucket must not overwrite a higher pending version.
    const gate = deferred<string>()
    expect(
      (
        await cache.read(
          'open-7d',
          3,
          async () => {
            runs++
            return await gate.promise
          },
          10,
        )
      ).value,
    ).toBe('run-1')
    expect(runs).toBe(2)
    // Queue pending version 5 (bucket 10), then send older version 4 (bucket 11): v5 must win.
    await cache.read('open-7d', 5, async () => `v5-${++runs}`, 10)
    await cache.read('open-7d', 4, async () => `v4-${++runs}`, 11)
    gate.resolve('v3')
    await macrotask()
    // 3. Early wakeup reschedule: timer fires while `clock()` is still inside cooldown, reschedules,
    //    and executes once `clock()` advances past `minIntervalMs` (never silently stranded).
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect((await cache.read('open-7d', 3, async () => 'unused', 10)).value).toBe('v3')
    clock.advance(25)
    await new Promise((resolve) => setTimeout(resolve, 45))
    expect(await cache.read('open-7d', 5, async () => 'unused', 10)).toMatchObject({
      value: 'v5-3',
      version: 5,
    })
    cache.clear()
  })

  test('RFC-633 §5.5: maxConcurrent serializes view turns, prioritizes cold loads, adopts newer pending versions, and excludes queue wait from cooldown duration', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({
      clock: clock.now,
      minIntervalMs: 1_000,
      maxConcurrent: 1,
    })
    // Warm two views first.
    await cache.read('slow', 1, async () => 'slow-v1')
    await cache.read('fast', 1, async () => 'fast-v1')
    clock.advance(2_000)

    const order: string[] = []
    const slowGate = deferred<string>()
    const fastGate = deferred<string>()
    // Kick off a slow refresh (takes the sole slot), then queue a background refresh for `fast`
    // (v2, later upgraded to v3 while waiting in queue), then a cold load (`cold`) that must jump
    // ahead of the queued background refresh.
    await cache.read('slow', 2, async () => {
      order.push('slow-v2')
      clock.advance(3_000)
      return await slowGate.promise
    })
    await cache.read('fast', 2, async () => {
      order.push('fast-v2-superseded')
      return 'fast-v2'
    })
    await cache.read('fast', 3, async () => {
      order.push('fast-v3')
      clock.advance(200)
      return await fastGate.promise
    })
    const coldRead = cache.read('cold', 1, async () => {
      order.push('cold-v1')
      return 'cold-v1'
    })
    // Only `slow` is executing so far.
    expect(order).toEqual(['slow-v2'])
    slowGate.resolve('slow-v2')
    expect((await coldRead).value).toBe('cold-v1')
    // `cold` jumped ahead of `fast`, and `fast` adopted v3 directly (skipping superseded v2).
    expect(order).toEqual(['slow-v2', 'cold-v1', 'fast-v3'])
    fastGate.resolve('fast-v3')
    await macrotask()
    expect(await cache.read('fast', 3, async () => 'unused')).toMatchObject({
      value: 'fast-v3',
      version: 3,
    })
    // `fast` ran for 200ms (not 3,200ms including queue wait behind `slow`), so after 1,000ms
    // (`minIntervalMs`) it can refresh again immediately without convoy-inflated cooldown!
    clock.advance(1_000)
    let refreshed = false
    await cache.read('fast', 4, async () => {
      refreshed = true
      return 'fast-v4'
    })
    expect(refreshed).toBe(true)
    cache.clear()
  })

  test('RFC-633 §5.5: refreshQueue runs faster views ahead of heavy views with linear aging so heavy views never starve', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({
      clock: clock.now,
      minIntervalMs: 1_000,
      maxConcurrent: 1,
    })
    // Warm three views with distinct durations: active=1s, heavy=8s, light=1s.
    await cache.read('active', 1, async () => {
      clock.advance(1_000)
      return 'a1'
    })
    await cache.read('heavy', 1, async () => {
      clock.advance(8_000)
      return 'h1'
    })
    await cache.read('light', 1, async () => {
      clock.advance(1_000)
      return 'l1'
    })
    clock.advance(20_000)

    const runOrder: string[] = []
    const activeGate = deferred<string>()
    await cache.read('active', 2, async () => {
      runOrder.push('active')
      return await activeGate.promise
    })
    // Queue `heavy` (8s) BEFORE `light` (1s): `light` must run first once `active` finishes.
    await cache.read('heavy', 2, async () => {
      runOrder.push('heavy')
      return 'h2'
    })
    await cache.read('light', 2, async () => {
      runOrder.push('light')
      return 'l2'
    })
    activeGate.resolve('a2')
    await macrotask()
    await macrotask()
    expect(runOrder).toEqual(['active', 'light', 'heavy'])
    cache.clear()
  })

  test('RFC-633 §5.5: version-changed refreshes preempt bucket-only clock slides and maxHeavyConcurrent keeps fast lane open', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({
      clock: clock.now,
      minIntervalMs: 1_000,
      maxConcurrent: 2,
      maxFastConcurrent: 1,
      maxHeavyConcurrent: 1,
      heavyThresholdMs: 4_000,
    })
    // Warm two heavy views (6s, 7s) and two fast views (1s, 1s).
    await cache.read(
      'heavy-a',
      1,
      async () => {
        clock.advance(6_000)
        return 'ha1'
      },
      1,
    )
    await cache.read(
      'heavy-b',
      1,
      async () => {
        clock.advance(7_000)
        return 'hb1'
      },
      1,
    )
    await cache.read(
      'fast-slide',
      1,
      async () => {
        clock.advance(1_000)
        return 'fs1'
      },
      1,
    )
    await cache.read(
      'fast-live',
      1,
      async () => {
        clock.advance(1_000)
        return 'fl1'
      },
      1,
    )
    await cache.read(
      'fast-hold',
      1,
      async () => {
        clock.advance(1_000)
        return 'fh0'
      },
      1,
    )
    clock.advance(20_000)

    const started: string[] = []
    const heavyAGate = deferred<string>()
    const fastHoldGate = deferred<string>()
    // 1. Start heavy-a (takes heavy slot) + heavy-b (must queue because maxHeavyConcurrent=1).
    await cache.read(
      'heavy-a',
      2,
      async () => {
        started.push('heavy-a')
        return await heavyAGate.promise
      },
      1,
    )
    await cache.read(
      'heavy-b',
      2,
      async () => {
        started.push('heavy-b')
        return 'hb2'
      },
      1,
    )
    // Only heavy-a should be running; heavy-b must NOT take the second slot!
    expect(started).toEqual(['heavy-a'])

    // 2. A fast view can start IMMEDIATELY alongside heavy-a in the fast lane!
    await cache.read(
      'fast-hold',
      2,
      async () => {
        started.push('fast-hold')
        return await fastHoldGate.promise
      },
      1,
    )
    expect(started).toEqual(['heavy-a', 'fast-hold'])

    // 3. Queue a pure bucket-slide refresh (`fast-slide`, v1 bucket 2) BEFORE a live version-bump
    //    refresh (`fast-live`, v2 bucket 1); fast-live must jump ahead when fast-hold frees the slot!
    await cache.read(
      'fast-slide',
      1,
      async () => {
        started.push('fast-slide')
        return 'fs2'
      },
      2,
    )
    await cache.read(
      'fast-live',
      2,
      async () => {
        started.push('fast-live')
        return 'fl2'
      },
      1,
    )
    fastHoldGate.resolve('fh1')
    await macrotask()
    await macrotask()
    expect(started).toEqual(['heavy-a', 'fast-hold', 'fast-live', 'fast-slide'])

    // 4. Releasing heavy-a finally admits heavy-b.
    heavyAGate.resolve('ha2')
    await macrotask()
    expect(started).toEqual(['heavy-a', 'fast-hold', 'fast-live', 'fast-slide', 'heavy-b'])
    cache.clear()
  })

  test('RFC-633 §5.5: statement-level priority gate preempts heavy queries without 1-for-1 interleaving', async () => {
    const gate = createPriorityGate(1)
    const order: string[] = []
    let inflight = 0
    let maxInflight = 0
    const exec = async (label: string, ms: number) =>
      await runWithQueryPriority(async () => {
        inflight += 1
        maxInflight = Math.max(maxInflight, inflight)
        order.push(label)
        await new Promise((resolve) => setTimeout(resolve, ms))
        inflight -= 1
      })

    const heavy = withQueryPriority(gate, 30, async () => {
      for (let i = 0; i < 4; i += 1) await exec(`heavy-${i}`, 25)
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const fast = withQueryPriority(gate, 7, async () => {
      for (let i = 0; i < 4; i += 1) await exec(`fast-${i}`, 5)
    })
    await Promise.all([heavy, fast])

    expect(maxInflight).toBe(1)
    expect(order).toEqual([
      'heavy-0',
      'fast-0',
      'fast-1',
      'fast-2',
      'fast-3',
      'heavy-1',
      'heavy-2',
      'heavy-3',
    ])

    // Equal-priority callers also avoid 1-for-1 interleaving (earlier-started caller finishes first).
    order.length = 0
    const a = withQueryPriority(gate, 7, async () => {
      for (let i = 0; i < 3; i += 1) await exec(`a-${i}`, 10)
    })
    await new Promise((resolve) => setTimeout(resolve, 2))
    const b = withQueryPriority(gate, 7, async () => {
      for (let i = 0; i < 3; i += 1) await exec(`b-${i}`, 10)
    })
    await Promise.all([a, b])
    expect(order).toEqual(['a-0', 'a-1', 'a-2', 'b-0', 'b-1', 'b-2'])
  })

  test('RFC-633 §8.10: monotonicClock isolates compute duration from wall-clock jumps', async () => {
    const wall = handClock(T0)
    let mono = 100
    const cache = createResultCache<string>({
      clock: wall.now,
      monotonicClock: () => mono,
      minIntervalMs: 1_000,
    })
    // Simulate a +35s wall-clock step while compute actually took only 200ms on monotonic clock.
    await cache.read('v', 1, async () => {
      wall.advance(35_000)
      mono += 200
      return 'r1'
    })
    // Advance wall clock by 1.5s (> max(1s, 2 * 200ms) = 1s, << 2 * 35s = 70s): refresh must start now!
    wall.advance(1_500)
    let refreshed = false
    await cache.read('v', 2, async () => {
      refreshed = true
      mono += 100
      return 'r2'
    })
    await macrotask()
    expect(refreshed).toBe(true)
    cache.clear()
  })

  test('RFC-633 §5.5: explicit heavy lane override prevents transient slowdowns from demoting fast views', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({
      clock: clock.now,
      minIntervalMs: 1_000,
      maxConcurrent: 2,
      maxFastConcurrent: 1,
      maxHeavyConcurrent: 1,
      heavyThresholdMs: 4_000,
    })
    // Warm a fast-classified view (`heavy: false`) with a transient 10s cold-disk spike (> 4s threshold),
    // and a heavy-classified view (`heavy: true`) that happened to warm quickly (1s < 4s threshold).
    await cache.read(
      'week-view',
      1,
      async () => {
        clock.advance(10_000)
        return 'w1'
      },
      1,
      { heavy: false },
    )
    await cache.read(
      'month-view',
      1,
      async () => {
        clock.advance(1_000)
        return 'm1'
      },
      1,
      { heavy: true },
    )
    clock.advance(25_000)

    const started: string[] = []
    const monthGate = deferred<string>()
    await cache.read(
      'month-view',
      2,
      async () => {
        started.push('month-view')
        return await monthGate.promise
      },
      1,
      { heavy: true },
    )
    // Even though week-view's previous durationMs was 10s (>= heavyThresholdMs), `heavy: false`
    // keeps it in the fast lane so it starts immediately alongside `month-view`!
    await cache.read(
      'week-view',
      2,
      async () => {
        started.push('week-view')
        return 'w2'
      },
      1,
      { heavy: false },
    )
    expect(started).toEqual(['month-view', 'week-view'])
    monthGate.resolve('m2')
    await macrotask()
    cache.clear()
  })

  test('RFC-633 R3 P2-1: lexicographic (version, bucket) staleness blocks lower-version higher-bucket downgrade and lane-only caps drain queue', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({
      clock: clock.now,
      minIntervalMs: 1_000,
      maxFastConcurrent: 1,
    })

    // Path A: cached `(v=3, b=10)` ignores late `(v=2, b=11)` request (no downgrade recompute).
    let calls = 0
    const first = await cache.read(
      'k',
      3,
      async () => {
        calls += 1
        return 'v3-b10'
      },
      10,
      { heavy: false },
    )
    expect(first.value).toBe('v3-b10')
    clock.advance(5_000)
    const staleLowerVersion = await cache.read(
      'k',
      2,
      async () => {
        calls += 1
        return 'v2-b11'
      },
      11,
      { heavy: false },
    )
    await macrotask()
    expect(staleLowerVersion.value).toBe('v3-b10')
    expect(staleLowerVersion.version).toBe(3)
    expect(calls).toBe(1)

    // Path B: while `start(4, 10)` is inflight, `(v=3, b=12)` arrives -> queued pending must NOT
    // trigger a downgrade refresh after `(4, 10)` settles.
    clock.advance(5_000)
    const inflightGate = deferred<string>()
    await cache.read(
      'k',
      4,
      async () => {
        calls += 1
        return await inflightGate.promise
      },
      10,
      { heavy: false },
    )
    await cache.read(
      'k',
      3,
      async () => {
        calls += 1
        return 'v3-b12'
      },
      12,
      { heavy: false },
    )
    inflightGate.resolve('v4-b10')
    await macrotask()
    clock.advance(5_000)
    await new Promise((r) => setTimeout(r, 30))
    const after = await cache.read('k', 4, async () => 'unexpected', 10, { heavy: false })
    expect(after.value).toBe('v4-b10')
    expect(after.version).toBe(4)
    expect(calls).toBe(2)

    // Lane cap (`maxFastConcurrent: 1`) WITHOUT `maxConcurrent` must still drain queued refreshes.
    const aGate = deferred<string>()
    await cache.read('a', 1, async () => 'a1', 1, { heavy: false })
    await cache.read('b', 1, async () => 'b1', 1, { heavy: false })
    clock.advance(5_000)
    const order: string[] = []
    await cache.read(
      'a',
      2,
      async () => {
        order.push('a')
        return await aGate.promise
      },
      1,
      { heavy: false },
    )
    await cache.read(
      'b',
      2,
      async () => {
        order.push('b')
        return 'b2'
      },
      1,
      { heavy: false },
    )
    expect(order).toEqual(['a'])
    aGate.resolve('a2')
    await macrotask()
    expect(order).toEqual(['a', 'b'])
    cache.clear()
  })
})

// Takeover review (2026-12-02) — found in the first implementation:
//   - M3 / B1-F5: the last result of a view stood in for the next one however old it was. A view
//     opened again after hours answered with the numbers — and the time range — of the last time
//     someone looked, until the page's next refetch;
//   - E-F4: a refresh that only slides the window waited behind every refresh of a changed
//     version, so a quiet view never moved while busier views kept the lane;
//   - B1-F5: a refresh nobody waits for ran at the priority of the request that happened to
//     trigger it.
describe('RFC-633 §8.10 — the last result stands in only for a view that is watched', () => {
  const MAX_STALE = 120_000

  test('a result older than `maxStaleMs` is not given: the caller waits for the new one', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now, maxStaleMs: MAX_STALE })
    await cache.read('view', 1, async () => 'first', 1)

    // A minute later the window has slid on: the last result at once, a new one behind it.
    clock.advance(60_000)
    const gate = deferred<string>()
    expect((await cache.read('view', 1, () => gate.promise, 3)).value).toBe('first')
    gate.resolve('second')
    await macrotask()

    // Nobody reads the view for three minutes: what it last showed is not an answer any more.
    clock.advance(180_000)
    let computed = 0
    const third = await cache.read(
      'view',
      1,
      async () => {
        computed++
        return 'third'
      },
      9,
    )
    expect(third).toEqual({ value: 'third', version: 1, computedAt: T0 + 240_000 })
    expect(computed).toBe(1)

    // The very same view (version and window unchanged) is what it is, however old.
    clock.advance(10 * 60_000)
    expect((await cache.read('view', 1, async () => 'never', 9)).value).toBe('third')
    cache.clear()
  })

  test('a computation already in flight is waited for, not started twice', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now, maxStaleMs: MAX_STALE })
    await cache.read('view', 1, async () => 'first', 1)
    clock.advance(10 * 60_000)
    const gate = deferred<string>()
    const started: string[] = []
    const one = cache.read(
      'view',
      1,
      async () => {
        started.push('one')
        return await gate.promise
      },
      20,
    )
    const two = cache.read(
      'view',
      1,
      async () => {
        started.push('two')
        return 'two'
      },
      21,
    )
    await macrotask()
    expect(started).toEqual(['one'])
    gate.resolve('fresh')
    expect((await one).value).toBe('fresh')
    expect((await two).value).toBe('fresh')
    cache.clear()
  })

  test('a slow view keeps its last result for four times the time it takes', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now, maxStaleMs: MAX_STALE })
    // A view that takes a minute.
    await cache.read(
      'slow',
      1,
      async () => {
        clock.advance(60_000)
        return 'first'
      },
      1,
    )
    // 200 seconds after it was computed: past `maxStaleMs`, inside four times its minute.
    clock.set(T0 + 200_000)
    const gate = deferred<string>()
    expect((await cache.read('slow', 1, () => gate.promise, 7)).value).toBe('first')
    // 250 seconds: too old now — the caller waits for the refresh that is running.
    clock.set(T0 + 250_000)
    const waited = cache.read('slow', 1, async () => 'never', 8)
    let settled = false
    void waited.then(() => {
      settled = true
    })
    await macrotask()
    expect(settled).toBe(false)
    gate.resolve('second')
    expect((await waited).value).toBe('second')
    cache.clear()
  })

  test('without `maxStaleMs` the last result is always given', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now })
    await cache.read('view', 1, async () => 'first', 1)
    clock.advance(10 * DAY_MS)
    const gate = deferred<string>()
    expect((await cache.read('view', 2, () => gate.promise, 99)).value).toBe('first')
    gate.resolve('second')
    await macrotask()
    cache.clear()
  })

  test('the refresh nobody waits for runs `background`; a caller that waits runs its own', async () => {
    const clock = handClock(T0)
    const cache = createResultCache<string>({ clock: clock.now, maxStaleMs: MAX_STALE })
    const ran: string[] = []
    const own = (name: string) => async () => {
      ran.push(`own:${name}`)
      return name
    }
    const background = (name: string) => async () => {
      ran.push(`background:${name}`)
      return name
    }
    // Never read: the caller waits.
    expect((await cache.read('v', 1, own('a'), 1, { background: background('a') })).value).toBe('a')
    // The last result stands in: the refresh is nobody's.
    clock.advance(10_000)
    expect((await cache.read('v', 2, own('b'), 1, { background: background('b') })).value).toBe('a')
    await macrotask()
    // Too old to stand in: the caller waits again.
    clock.advance(10 * 60_000)
    expect((await cache.read('v', 3, own('c'), 1, { background: background('c') })).value).toBe('c')
    expect(ran).toEqual(['own:a', 'background:b', 'own:c'])
    cache.clear()
  })
})

describe('RFC-633 §5.5 — views take turns', () => {
  const warm = async (
    cache: ReturnType<typeof createResultCache<string>>,
    clock: ReturnType<typeof handClock>,
    key: string,
    durationMs: number,
  ) =>
    await cache.read(
      key,
      1,
      async () => {
        clock.advance(durationMs)
        return `${key}-1`
      },
      1,
    )

  /**
   * One lane. `hold` takes it; a refresh that only slides its window queues, then — after
   * `waitBeforeLive` — a refresh of a changed version. The order they run in once the lane is free.
   */
  async function order(
    waitBeforeLive: number,
    durations: { readonly slide: number; readonly live: number } = { slide: 1_000, live: 1_000 },
  ): Promise<string[]> {
    const clock = handClock(T0)
    const cache = createResultCache<string>({
      clock: clock.now,
      minIntervalMs: 1_000,
      maxFastConcurrent: 1,
    })
    await warm(cache, clock, 'hold', 1_000)
    await warm(cache, clock, 'slide', durations.slide)
    await warm(cache, clock, 'live', durations.live)
    clock.advance(20_000)
    const started: string[] = []
    const gate = deferred<string>()
    // `hold` takes the lane.
    await cache.read(
      'hold',
      2,
      async () => {
        started.push('hold')
        return await gate.promise
      },
      1,
    )
    // A refresh that only slides the window queues first…
    await cache.read(
      'slide',
      1,
      async () => {
        started.push('slide')
        return 'slide-2'
      },
      2,
    )
    clock.advance(waitBeforeLive)
    // …and a refresh of a changed version after it.
    await cache.read(
      'live',
      2,
      async () => {
        started.push('live')
        return 'live-2'
      },
      1,
    )
    gate.resolve('hold-2')
    await macrotask()
    await macrotask()
    await macrotask()
    cache.clear()
    return started
  }

  test('a changed version goes ahead of a window that only slid', async () => {
    expect(await order(0)).toEqual(['hold', 'live', 'slide'])
    expect(await order(29_000)).toEqual(['hold', 'live', 'slide'])
  })

  test('…but not for good: what has waited 30 seconds takes the next turn', async () => {
    expect(await order(30_000)).toEqual(['hold', 'slide', 'live'])
  })

  // The implementation gate of 2026-12-02: once overdue, the slide only joined the changed
  // versions and was still ordered among them by how fast each view is — a slow view kept losing
  // to quick ones for a minute or two more. Overdue is overdue, however slow the view.
  test('however slow the view that waited is, and however quick the one that came later', async () => {
    const durations = { slide: 3_500, live: 200 }
    expect(await order(29_000, durations)).toEqual(['hold', 'live', 'slide'])
    expect(await order(30_000, durations)).toEqual(['hold', 'slide', 'live'])
  })
})

// The implementation gate of 2026-12-02: a reader that has to wait must not wait behind a
// computation that runs "when everything else lets it" (the hints' refresh runs at the lowest
// priority of the page). With the last result too old to stand in, such a reader would hang for as
// long as the page is busy — where it used to get the last hints at once.
describe('RFC-633 §8.10 — a reader never waits behind a background computation', () => {
  const MAX_STALE = 120_000
  function world(options: { readonly maxConcurrent?: number } = {}) {
    const clock = handClock(T0)
    const cache = createResultCache<string>({
      clock: clock.now,
      maxStaleMs: MAX_STALE,
      ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }),
    })
    const ran: string[] = []
    const own = (name: string) => async () => {
      ran.push(`own:${name}`)
      return name
    }
    return { clock, cache, ran, own }
  }

  test('too old to stand in, but its refresh is a background one in flight: the last result, at once', async () => {
    const { clock, cache, ran, own } = world()
    await cache.read('hints', 1, own('a'), 1)
    // A refresh behind the last result starts, at background priority — and does not get its turn.
    clock.advance(10_000)
    const starved = deferred<string>()
    const background = async () => {
      ran.push('background:b')
      return await starved.promise
    }
    expect((await cache.read('hints', 2, own('b'), 1, { background })).value).toBe('a')
    // Ten minutes on, the page is still busy: the reader is answered, not parked.
    clock.advance(10 * 60_000)
    const answered = await cache.read('hints', 3, own('c'), 1, {
      background: async () => {
        ran.push('background:c')
        return 'c'
      },
    })
    expect(answered.value).toBe('a')
    expect(ran).toEqual(['own:a', 'background:b'])
    // When the refresh gets its turn at last, its result is there for the next reader.
    starved.resolve('b')
    await macrotask()
    expect((await cache.read('hints', 2, own('never'), 1)).value).toBe('b')
    cache.clear()
  })

  test('a start somebody waits for runs the newest request as its caller would, not as a background one', async () => {
    const { clock, cache, ran, own } = world({ maxConcurrent: 1 })
    await cache.read('view', 1, own('a'), 1, { background: own('never') })
    // Another view holds the only turn.
    const hold = deferred<string>()
    const other = cache.read('other', 1, () => hold.promise)
    clock.advance(10 * 60_000)
    const background = (name: string) => async () => {
      ran.push(`background:${name}`)
      return name
    }
    // Too old to stand in: both readers wait; the second asks for a newer version meanwhile.
    const first = cache.read('view', 2, own('b'), 1, { background: background('b') })
    const second = cache.read('view', 3, own('c'), 1, { background: background('c') })
    await macrotask()
    expect(ran).toEqual(['own:a'])
    hold.resolve('x')
    await other
    expect((await first).value).toBe('c')
    expect((await second).value).toBe('c')
    expect(ran).toEqual(['own:a', 'own:c'])
    cache.clear()
  })
})
