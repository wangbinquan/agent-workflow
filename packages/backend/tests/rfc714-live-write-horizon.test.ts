// RFC-714 (design §0 第 3.1 / 3.2 条, §2.2; RFC-349 I9 / §11.6 / §12.1) — the live-write horizon: which PostgreSQL writes
// stamp a moved-in generation's first-live-write marker and close its instant-rollback window.
//
// Why: before RFC-714 the daemon's PostgreSQL client counted every write statement (0 rows included) from composition
// on. A candidate's own boot step (`transport-projections`, a 0-row DELETE) stamped the marker 459 ms before
// `accepting-writes`, so an instant rollback was never eligible (RFC-349 promises it until the first *business*
// write); a serving instance's derived writes (maintenance, projections, the auth last-used touch) closed it within
// ~30 ms even when the start-up was excluded. Now: nothing before the session starts serving, nothing inside the
// uncounted scope; the first counted write's commit closes the window (once).
import { describe, expect, test } from 'bun:test'
import {
  createLiveWriteHorizon,
  insideUncountedWrites,
  runUncountedWrites,
} from '@/platform/persistence/liveWriteHorizon'

describe('the horizon', () => {
  test('a runtime no daemon session holds counts every write from the start (a CLI command, a hosted release job)', () => {
    // Implementation gate: a CLI `user create` on a moved-in generation must close its window — a rollback that does not
    // see it restores the source and loses the user.
    const horizon = createLiveWriteHorizon({ rollbackWindow: true })
    expect(horizon.countsAsLiveWrite()).toBe(true)
    expect(horizon.isServing()).toBe(true)
  })

  test('nothing counts between the hold and serving or inside the uncounted scope, including what the scope awaits and schedules', async () => {
    const horizon = createLiveWriteHorizon({ rollbackWindow: true })
    horizon.holdUntilServing()
    expect(horizon.countsAsLiveWrite()).toBe(false)
    horizon.startServing()
    expect(horizon.countsAsLiveWrite()).toBe(true)
    const seen: boolean[] = []
    await runUncountedWrites(async () => {
      seen.push(horizon.countsAsLiveWrite())
      await Promise.resolve()
      seen.push(horizon.countsAsLiveWrite())
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          seen.push(horizon.countsAsLiveWrite())
          resolve()
        }, 1),
      )
    })
    expect(seen).toEqual([false, false, false])
    // The caller's frame is restored after the scope.
    expect(insideUncountedWrites()).toBe(false)
    expect(horizon.countsAsLiveWrite()).toBe(true)
  })

  test('the window closes once, with the first reason; a late listener hears it at once', () => {
    const horizon = createLiveWriteHorizon({ rollbackWindow: true })
    const heard: string[] = []
    horizon.onWindowClosed((reason) => heard.push(`a:${reason}`))
    const unsubscribe = horizon.onWindowClosed((reason) => heard.push(`b:${reason}`))
    unsubscribe()
    expect(horizon.rollbackWindowOpen()).toBe(true)
    horizon.firstLiveWriteCommitted()
    horizon.closeWindow('finalized')
    expect(horizon.rollbackWindowOpen()).toBe(false)
    expect(heard).toEqual(['a:first-live-write'])
    horizon.onWindowClosed((reason) => heard.push(`c:${reason}`))
    expect(heard).toEqual(['a:first-live-write', 'c:first-live-write'])
  })

  test('a runtime without a window is closed from the start', () => {
    const horizon = createLiveWriteHorizon({ rollbackWindow: false })
    expect(horizon.rollbackWindowOpen()).toBe(false)
    const heard: string[] = []
    horizon.onWindowClosed((reason) => heard.push(reason))
    expect(heard).toHaveLength(1)
  })
})
