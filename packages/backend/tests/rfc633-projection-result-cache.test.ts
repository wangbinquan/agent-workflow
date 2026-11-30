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
//   - the key of an open window: its start aligned to 30 seconds (a new key every 30 s as the start
//     moves with now); a closed window as it is;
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
  windowKeyOf,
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
  test('an open window by its start aligned to 30 seconds; a closed one as it is', () => {
    expect(WINDOW_ALIGN_MS).toBe(30 * SECOND)
    const now = T0
    const week = 7 * DAY_MS
    const open = windowKeyOf({ from: now - week, to: now }, now)
    // The same 30-second block of starts is one view, whatever its end up to now.
    expect(windowKeyOf({ from: now - week + 29 * SECOND, to: now + 5 * SECOND }, now)).toBe(open)
    expect(windowKeyOf({ from: now - week, to: now - OPEN_END_MS }, now)).toBe(open)
    expect(windowKeyOf({ from: now - week + 30 * SECOND, to: now }, now)).not.toBe(open)
    // A fixed period moves on with now: a new view every 30 seconds.
    const later = now + 30 * SECOND
    expect(windowKeyOf({ from: later - week, to: later }, later)).not.toBe(open)
    // A window that ended before now is a closed view.
    expect(windowKeyOf({ from: now - week, to: now - OPEN_END_MS - 1 }, now)).toBe(
      `closed:${now - week}:${now - OPEN_END_MS - 1}`,
    )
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
      status: 409,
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
})
