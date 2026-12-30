// RFC-714 (design §0 第 2.5 条; design gate S6 / N4) — the `development-wake` handle's tick and the recovery it runs.
//
// The tick runs as the application's admitted, abortable work (`mission-wake-sweep`):
//   - refused while the admission is closed (the session still starting, or frozen), nothing runs and it answers `false`
//     — recovery stays due for the next tick (the session keeps the flag);
//   - admitted, it recovers first when recovery is due and then sweeps, both with the work's signal;
//   - a freeze closing the admission aborts that signal, and the drain waits for the tick to settle (as for the route
//     drives: a sweep never holds a freeze past its deadline unnoticed, nor runs on after it);
//   - a rejection propagates (the handle logs it and leaves recovery due); a failed recovery does not skip the sweep;
//   - one mission's failure never ends a pass (sweep or recovery) for the missions after it: each pass keeps going and
//     reports its failures together at the end (implementation gate — before, a mission whose drive threw on every tick
//     ended every pass at that mission, and the missions after it were never swept again).
// Before RFC-714's implementation the gate's simulation ran recovery in the handle's `beforeStart` (start-up and every
// resume waited for all of it) and the sweep under the handle's own signal (a route drive coalesced behind a sweep drive
// held the drain until the sweep finished on its own).
//
// `recoverMissions` takes the tick's signal: aborted, it stops before its next mission (it used to have no signal).
//
// RFC-747: what these joined failures say is shown to the administrator. On PostgreSQL the message of a failed query is its
// statement, so each one is unwrapped before it is joined.
import { DrizzleQueryError } from 'drizzle-orm'
import { describe, expect, test } from 'bun:test'
import { createApplicationWork } from '@/platform/background/applicationWork'
import {
  createMissionWakeTick,
  MISSION_WAKE_SWEEP_WORK_KIND,
} from '@/modules/development-automation/application/missionWakeTick'
import { recoverMissions } from '@/modules/development-automation/application/missionRecovery'
import { sweepMissionWakes } from '@/modules/development-automation/application/missionWakeSweep'
import { inFlightOfLatestAttempts } from '@/modules/development-automation/infrastructure/reconcilerReaders'
import { createMissionExecutionTerminalObserver } from '@/modules/development-automation/application/executionTerminalObserver'
import {
  createMissionPassFailures,
  type MissionDriveOptions,
} from '@/modules/development-automation/application/missionDriver'
import type { ReconcileDeps } from '@/modules/development-automation/application/missionReconciler'
import { workInFlight } from './helpers/applicationWorkFixture'

describe('RFC-714 — the development-wake tick is admitted, abortable work', () => {
  test('refused while the admission is closed: nothing runs and the tick answers false', async () => {
    const admission = createApplicationWork()
    admission.control.close('provider-switch')
    const calls: string[] = []
    const tick = createMissionWakeTick({
      work: admission.work,
      recover: async () => {
        calls.push('recover')
      },
      sweepWakes: async () => {
        calls.push('sweep')
      },
    })
    expect(await tick({ recover: true })).toBe(false)
    expect(calls).toEqual([])
  })

  test('admitted: recovery when due, then the sweep, with the work signal, counted as mission-wake-sweep', async () => {
    const admission = createApplicationWork()
    const calls: Array<{ readonly name: string; readonly signal: AbortSignal }> = []
    let inFlightDuringRecovery: Readonly<Record<string, number>> = {}
    const tick = createMissionWakeTick({
      work: admission.work,
      recover: async ({ signal }) => {
        inFlightDuringRecovery = await workInFlight(admission.control)
        calls.push({ name: 'recover', signal })
      },
      sweepWakes: async ({ signal }) => {
        calls.push({ name: 'sweep', signal })
      },
    })
    expect(await tick({ recover: true })).toBe(true)
    expect(calls.map(({ name }) => name)).toEqual(['recover', 'sweep'])
    expect(calls[0]!.signal).toBe(calls[1]!.signal)
    expect(inFlightDuringRecovery).toEqual({ [MISSION_WAKE_SWEEP_WORK_KIND]: 1 })
    expect(await workInFlight(admission.control)).toEqual({})

    calls.length = 0
    expect(await tick({ recover: false })).toBe(true)
    expect(calls.map(({ name }) => name)).toEqual(['sweep'])
  })

  test('a freeze closing the admission aborts the tick; the drain waits for it to settle', async () => {
    const admission = createApplicationWork()
    let release = (): void => undefined
    const stillSettling = new Promise<void>((resolve) => {
      release = resolve
    })
    let abortedWith: unknown = null
    const tick = createMissionWakeTick({
      work: admission.work,
      recover: async () => undefined,
      sweepWakes: async ({ signal }) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        abortedWith = signal.reason
        // A drive stops between steps and records its hint before it settles: the drain waits for that.
        await stillSettling
      },
    })
    const running = tick({ recover: false })
    admission.control.close('provider-switch')
    let drainSettled = false
    const drained = admission.control.drain(Date.now() + 5_000).then((result) => {
      drainSettled = true
      return result
    })
    await Bun.sleep(30)
    expect(abortedWith).not.toBeNull()
    expect(drainSettled).toBe(false)
    expect(await workInFlight(admission.control)).toEqual({ [MISSION_WAKE_SWEEP_WORK_KIND]: 1 })
    release()
    expect(await drained).toEqual({ drained: true })
    expect(await running).toBe(true)
  })

  test('a rejected tick propagates (the handle logs it and leaves recovery due)', async () => {
    const admission = createApplicationWork()
    const tick = createMissionWakeTick({
      work: admission.work,
      recover: async () => {
        throw new Error('recovery failed')
      },
      sweepWakes: async () => undefined,
    })
    await expect(tick({ recover: true })).rejects.toThrow('recovery failed')
    expect(await workInFlight(admission.control)).toEqual({})
  })
})

describe('RFC-714 — recoverMissions honours the tick signal', () => {
  function recoveryWorld(dueWakes: readonly string[]) {
    const fired: string[] = []
    const driven: Array<{ readonly missionId: string; readonly options?: MissionDriveOptions }> = []
    const deps = {
      now: () => 1_000,
      store: {
        // Untouched when the signal is aborted: a call would throw (no such method on this stand-in).
        listDueWakes: async () =>
          dueWakes.map((missionId, index) => ({ id: `wake-${index}`, missionId })),
        fireWake: async (id: string) => {
          fired.push(id)
          return true
        },
      },
    } as unknown as ReconcileDeps
    const readers = {
      listFencedMissionIds: async () => [] as string[],
      listPreparedEffectRows: async () => [],
      missionEpochsOf: async () => new Map<string, number>(),
    }
    return { deps, readers, fired, driven }
  }

  test('each due wake is driven with the signal; an abort stops recovery before its next mission', async () => {
    const world = recoveryWorld(['m-1', 'm-2', 'm-3'])
    const controller = new AbortController()
    const report = await recoverMissions(
      world.deps,
      world.readers,
      async (missionId, options) => {
        world.driven.push({ missionId, ...(options === undefined ? {} : { options }) })
        // The freeze closes the admission while the first mission is driven.
        controller.abort('application-work-closed')
        return { steps: 1, stop: 'aborted', last: { kind: 'not-found' } } as never
      },
      controller.signal,
    )
    expect(world.driven.map(({ missionId }) => missionId)).toEqual(['m-1'])
    expect(world.driven[0]!.options?.signal).toBe(controller.signal)
    expect(world.fired).toEqual(['wake-0'])
    expect(report.firedWakes).toBe(1)
  })

  test('already aborted: no wake is fired and nothing is driven', async () => {
    const world = recoveryWorld(['m-1'])
    const controller = new AbortController()
    controller.abort('application-work-shutdown')
    const report = await recoverMissions(
      world.deps,
      world.readers,
      async (missionId) => {
        world.driven.push({ missionId })
        return { steps: 0, stop: 'aborted', last: { kind: 'not-found' } } as never
      },
      controller.signal,
    )
    expect(world.driven).toEqual([])
    expect(world.fired).toEqual([])
    expect(report).toEqual({
      settledFences: 0,
      pendingFences: 0,
      invalidatedEffects: 0,
      firedWakes: 0,
    })
  })
})

describe('RFC-714 — the sweep and the terminal observation honour the work signal (implementation gate)', () => {
  const sweepDeps = {
    now: () => 1_000,
    store: { listDueWakes: async () => [], fireWake: async () => false },
  } as unknown as ReconcileDeps
  const readers = {
    listUnconsumedWakeHintMissionIds: async () => ['m-1', 'm-2'],
    listInFlightAttempts: async () => [],
  }

  test('the sweep drives with the signal and stops before its next mission once it aborts', async () => {
    const controller = new AbortController()
    const driven: Array<{ readonly missionId: string; readonly signal?: AbortSignal }> = []
    await sweepMissionWakes(sweepDeps, readers, {
      signal: controller.signal,
      drive: async (missionId, options) => {
        driven.push({
          missionId,
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        })
        controller.abort('application-work-closed')
        return { steps: 0, stop: 'aborted', last: { kind: 'not-found' } } as never
      },
    })
    expect(driven.map(({ missionId }) => missionId)).toEqual(['m-1'])
    expect(driven[0]!.signal).toBe(controller.signal)
  })

  test('the terminal observation drives with its work signal', async () => {
    const controller = new AbortController()
    const seen: Array<AbortSignal | undefined> = []
    const observer = createMissionExecutionTerminalObserver({
      store: { recordWakeHint: async () => ({ accepted: true }) } as never,
      missionIdOfExecutionRef: async () => 'm-1',
      drive: async (_missionId, options) => {
        seen.push(options?.signal)
        return { steps: 0, stop: 'fixed-point' }
      },
      log: { warn: () => {} },
      newId: () => 'hint-1',
      now: () => 1_000,
    })
    await observer.agent('exec-1', { signal: controller.signal })
    expect(seen).toEqual([controller.signal])
  })
})

describe("RFC-714 — one mission's failure never ends a pass for the others (implementation gate)", () => {
  const fixedPoint = { steps: 1, stop: 'fixed-point', last: { kind: 'not-found' } } as never

  test('the sweep drives and probes every mission, then reports the ones that failed', async () => {
    const driven: string[] = []
    const deps = {
      now: () => 1_000,
      store: {
        listDueWakes: async () => [],
        fireWake: async () => false,
        listAttempts: async (actionRunId: string) => {
          if (actionRunId === 'a-3') throw new Error('attempt unreadable')
          return []
        },
      },
    } as unknown as ReconcileDeps
    const sweep = sweepMissionWakes(
      deps,
      {
        listUnconsumedWakeHintMissionIds: async () => ['m-1', 'm-2'],
        listInFlightAttempts: async () => [
          { missionId: 'm-3', actionRunId: 'a-3' },
          { missionId: 'm-4', actionRunId: 'a-4' },
        ],
      },
      {
        drive: async (missionId) => {
          driven.push(missionId)
          if (missionId === 'm-1') throw new Error('corrupt mission row')
          return fixedPoint
        },
      },
    )
    await expect(sweep).rejects.toThrow(
      'mission wake sweep: 2 mission(s) failed (m-1: corrupt mission row; m-3: attempt unreadable)',
    )
    expect(driven).toEqual(['m-1', 'm-2', 'm-4'])
  })

  test('recovery drives every due wake, then reports the one that failed', async () => {
    const driven: string[] = []
    const deps = {
      now: () => 1_000,
      store: {
        listDueWakes: async () => [
          { id: 'wake-0', missionId: 'm-1' },
          { id: 'wake-1', missionId: 'm-2' },
        ],
        fireWake: async () => true,
      },
    } as unknown as ReconcileDeps
    const readers = {
      listFencedMissionIds: async () => [] as string[],
      listPreparedEffectRows: async () => [],
      missionEpochsOf: async () => new Map<string, number>(),
    }
    await expect(
      recoverMissions(deps, readers, async (missionId) => {
        driven.push(missionId)
        if (missionId === 'm-1') throw new Error('drive failed')
        return fixedPoint
      }),
    ).rejects.toThrow('mission recovery: 1 mission(s) failed (m-1: drive failed)')
    expect(driven).toEqual(['m-1', 'm-2'])
  })

  test('a failed recovery does not skip the sweep; the tick still rejects, so recovery stays due', async () => {
    const admission = createApplicationWork()
    const calls: string[] = []
    const tick = createMissionWakeTick({
      work: admission.work,
      recover: async () => {
        calls.push('recover')
        throw new Error('recovery failed')
      },
      sweepWakes: async () => {
        calls.push('sweep')
      },
    })
    await expect(tick({ recover: true })).rejects.toThrow('recovery failed')
    expect(calls).toEqual(['recover', 'sweep'])
  })

  test('recovery and sweep both failing: the tick reports both', async () => {
    const admission = createApplicationWork()
    const tick = createMissionWakeTick({
      work: admission.work,
      recover: async () => {
        throw new Error('recovery failed')
      },
      sweepWakes: async () => {
        throw new Error('sweep failed')
      },
    })
    await expect(tick({ recover: true })).rejects.toThrow('recovery failed; sweep failed')
  })

  test('a query that failed is joined with the words of the database, not with its statement', async () => {
    const failedQuery = (table: string) =>
      new DrizzleQueryError(
        `select "id" from "${table}"`,
        [],
        new Error(`relation "${table}" does not exist`),
      )
    const tick = createMissionWakeTick({
      work: createApplicationWork().work,
      recover: async () => {
        throw failedQuery('mission_wakes')
      },
      sweepWakes: async () => {
        throw failedQuery('missions')
      },
    })
    const whole = await tick({ recover: true }).catch((error: unknown) => error)
    expect((whole as Error).message).toBe(
      'relation "mission_wakes" does not exist; relation "missions" does not exist',
    )

    const pass = createMissionPassFailures('mission wake sweep')
    await pass.each('m-1', async () => {
      throw failedQuery('mission_attempts')
    })
    expect(() => pass.settle()).toThrow(
      'mission wake sweep: 1 mission(s) failed (m-1: relation "mission_attempts" does not exist)',
    )
  })
})

describe("RFC-714 — the in-flight reader takes each mission's latest attempt (implementation gate)", () => {
  // The sweep re-derives a collect from the row collect reads: the latest attempt of the current action. An earlier
  // attempt still marked claimed (a retried action) must not make the mission look in flight, and a latest one must.
  const row = (
    missionId: string,
    rerunSeq: number,
    attemptSeq: number,
    status: string,
    executionRef: string | null = `exec-${missionId}-${rerunSeq}-${attemptSeq}`,
  ) => ({ missionId, actionRunId: `run-${missionId}`, rerunSeq, attemptSeq, status, executionRef })

  test('the latest attempt decides; rerun_seq before attempt_seq; no execution, no in-flight', () => {
    expect(
      inFlightOfLatestAttempts([
        // m-1: an earlier attempt still claimed, the latest one failed → not in flight.
        row('m-1', 0, 0, 'claimed'),
        row('m-1', 0, 1, 'failed'),
        // m-2: the latest attempt runs → in flight.
        row('m-2', 0, 1, 'running'),
        row('m-2', 0, 0, 'failed'),
        // m-3: a rerun's first attempt is later than the previous run's second.
        row('m-3', 0, 2, 'failed'),
        row('m-3', 1, 0, 'claimed'),
        // m-4: claimed but never launched (no execution) → nothing to probe.
        row('m-4', 0, 0, 'claimed', null),
      ]),
    ).toEqual([
      { missionId: 'm-2', actionRunId: 'run-m-2' },
      { missionId: 'm-3', actionRunId: 'run-m-3' },
    ])
  })
})
