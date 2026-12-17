// RFC-714 (design §0 第 2.2 / 2.6 条, §2.1) — the mission driver's stop between steps and the per-application,
// per-mission single flight.
//
// Why: before RFC-714 a drive that a provider switch's freeze interrupted kept writing the frozen source (36 writes
// measured, a whole task launch included) and nothing durable woke the mission again; two drives of one mission could
// collect the same attempt twice (`settleAttempt` is an unconditional update). The driver now checks its signal before
// every step and records a `mission-driver-interrupted:<id>:<revision>` hint when it stops; the composition routes every
// drive (route, observer, sweep, recovery, child) through one coalescer: a drive asked for while one runs waits for one
// more round, with the latest caller's signal.
import { describe, expect, test } from 'bun:test'
import {
  createMissionDriveCoalescer,
  driveMission,
  type MissionDriveOptions,
  type MissionDriveOutcome,
} from '@/modules/development-automation/application/missionDriver'
import type { ReconcileDeps } from '@/modules/development-automation/application/missionReconciler'

function outcome(stop: MissionDriveOutcome['stop']): MissionDriveOutcome {
  return { steps: 1, stop, last: { kind: 'not-found' } }
}

describe('driveMission stops between steps on its signal', () => {
  function fakeDeps(revision = 7) {
    const hints: Array<{ missionId: string; source: string; deliveryKey: string }> = []
    const deps = {
      now: () => 1_000,
      store: {
        async getMission(id: string) {
          return id === 'missing' ? null : { id, revision }
        },
        async recordWakeHint(input: { missionId: string; source: string; deliveryKey: string }) {
          hints.push({
            missionId: input.missionId,
            source: input.source,
            deliveryKey: input.deliveryKey,
          })
        },
      },
    } as unknown as ReconcileDeps
    return { deps, hints }
  }

  test('an already-aborted signal runs no step and records the interrupted hint', async () => {
    const { deps, hints } = fakeDeps()
    const controller = new AbortController()
    controller.abort('application-work-closed')
    const result = await driveMission(deps, 'm1', { signal: controller.signal })
    expect(result.stop).toBe('aborted')
    expect(result.steps).toBe(0)
    expect(hints).toEqual([
      {
        missionId: 'm1',
        source: 'mission-driver-interrupted',
        deliveryKey: 'mission-driver-interrupted:m1:7',
      },
    ])
  })

  test('a vanished mission records nothing', async () => {
    const { deps, hints } = fakeDeps()
    const controller = new AbortController()
    controller.abort()
    expect((await driveMission(deps, 'missing', { signal: controller.signal })).stop).toBe(
      'aborted',
    )
    expect(hints).toEqual([])
  })
})

describe('the per-mission single flight', () => {
  test('a drive asked for mid-drive waits for exactly one more round; other missions run in parallel', async () => {
    const started: Array<{ missionId: string; signal: AbortSignal | undefined }> = []
    const gates: Array<ReturnType<typeof Promise.withResolvers<MissionDriveOutcome>>> = []
    const drive = createMissionDriveCoalescer((missionId: string, options: MissionDriveOptions) => {
      started.push({ missionId, signal: options.signal })
      const gate = Promise.withResolvers<MissionDriveOutcome>()
      gates.push(gate)
      return gate.promise
    })
    const first = new AbortController()
    const second = new AbortController()
    const third = new AbortController()
    const a = drive('m1', { signal: first.signal })
    const b = drive('m1', { signal: second.signal })
    const c = drive('m1', { signal: third.signal })
    const other = drive('m2')
    // One round per mission in flight; the dirty round has not started.
    expect(started.map((entry) => entry.missionId)).toEqual(['m1', 'm2'])
    expect(b).toBe(c)
    gates[0]!.resolve(outcome('async-boundary'))
    expect(await a).toEqual(outcome('async-boundary'))
    await Promise.resolve()
    await Promise.resolve()
    // The extra round started once, with the latest caller's signal.
    expect(started.map((entry) => entry.missionId)).toEqual(['m1', 'm2', 'm1'])
    expect(started[2]!.signal).toBe(third.signal)
    gates[2]!.resolve(outcome('fixed-point'))
    expect(await b).toEqual(outcome('fixed-point'))
    gates[1]!.resolve(outcome('terminal'))
    expect(await other).toEqual(outcome('terminal'))
    // Idle again: the next drive starts at once.
    const d = drive('m1')
    expect(started).toHaveLength(4)
    gates[3]!.resolve(outcome('terminal'))
    await d
  })

  test('a caller without a signal keeps the pending round abortable (implementation gate)', async () => {
    // A child mission's drive from a parent's step carries no signal; joining a pending round it used to replace the
    // round's signal, so a freeze could no longer abort that round.
    const started: Array<AbortSignal | undefined> = []
    const gates: Array<ReturnType<typeof Promise.withResolvers<MissionDriveOutcome>>> = []
    const drive = createMissionDriveCoalescer(
      (_missionId: string, options: MissionDriveOptions) => {
        started.push(options.signal)
        const gate = Promise.withResolvers<MissionDriveOutcome>()
        gates.push(gate)
        return gate.promise
      },
    )
    const work = new AbortController()
    const running = drive('m1')
    const pending = drive('m1', { signal: work.signal, maxSteps: 4 })
    expect(drive('m1')).toBe(pending)
    gates[0]!.resolve(outcome('async-boundary'))
    await running
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toEqual([undefined, work.signal])
    gates[1]!.resolve(outcome('fixed-point'))
    expect(await pending).toEqual(outcome('fixed-point'))
  })

  test('a failed round still runs the pending one, and the failure reaches only its own callers', async () => {
    const rounds: string[] = []
    let call = 0
    const drive = createMissionDriveCoalescer(async (missionId) => {
      call += 1
      rounds.push(missionId)
      if (call === 1) {
        await Promise.resolve()
        throw new Error('first round failed')
      }
      return outcome('async-boundary')
    })
    const a = drive('m1')
    const b = drive('m1')
    await expect(a).rejects.toThrow('first round failed')
    expect(await b).toEqual(outcome('async-boundary'))
    expect(rounds).toEqual(['m1', 'm1'])
  })
})
