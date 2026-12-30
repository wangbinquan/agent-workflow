// RFC-310 mission progress driver.
//
// `runMissionReconcile` intentionally performs exactly one durable decision.
// That makes every transition auditable and independently replayable, but it
// is not by itself a production scheduler: requirement materialization,
// repository inspection, upload placement and delivery effects are synchronous
// steps and do not emit an external wake. A caller that invokes only one step
// leaves the mission parked forever after the first successful transition.
//
// The driver keeps the single-step primitive intact and advances only across
// transitions that have already settled synchronously. It stops at every true
// asynchronous boundary (Agent execution, deferred/manual wait, retry), every
// failure/terminal state, or a deduplicated fixed point. The hard step budget
// is a final guard against a bad redispatch cycle; exhausting it records a
// durable hint so the normal daemon sweep can resume without an unbounded
// request/callback stack.

import { ulid } from 'ulid'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'

import { runMissionReconcile, type ReconcileDeps, type ReconcileOutcome } from './missionReconciler'

export const MISSION_DRIVE_MAX_STEPS = 64

export type MissionDriveStop =
  | 'async-boundary'
  | 'fixed-point'
  | 'terminal'
  | 'failed-or-blocked'
  | 'not-found'
  | 'step-budget'
  /** RFC-714: the drive's signal aborted between two steps; a durable wake hint resumes it. */
  | 'aborted'

export interface MissionDriveOptions {
  readonly maxSteps?: number
  /**
   * RFC-714: checked before every step (each step is one committed durable decision, so stopping between two is safe).
   * An aborted drive records a wake hint before it settles — the sweep of whichever application serves next (the
   * reopened source, or the candidate after cutover) resumes it.
   */
  readonly signal?: AbortSignal
}

export interface MissionDriveOutcome {
  readonly steps: number
  readonly stop: MissionDriveStop
  readonly last: ReconcileOutcome
}

function continuationOf(outcome: ReconcileOutcome): boolean {
  if (outcome.kind === 'action-collect') {
    // A settled Agent result changes the durable facts/candidate and the next
    // platform-owned or playbook-owned step can run immediately. A fresh retry
    // has already launched another process. A failed playbook action must also
    // get one more reconcile so its explicit failure target is applied; legacy
    // actions have already blocked the Mission and converge on that next pass.
    return outcome.result.kind === 'action-collected' || outcome.result.kind === 'action-failed'
  }
  if (outcome.kind !== 'decided') return false
  return (
    outcome.handled === 'collected' ||
    outcome.handled === 'placement-done' ||
    outcome.handled === 'readiness-published'
  )
}

function stopOf(outcome: ReconcileOutcome): MissionDriveStop {
  if (outcome.kind === 'not-found') return 'not-found'
  if (outcome.kind === 'terminal-noop') return 'terminal'
  // T81：本条 Mission 仍是终态——后继是**另一条** Mission，本条的推进到此为止。
  if (outcome.kind === 'mission-reopened') return 'terminal'
  if (outcome.kind === 'deduped') return 'fixed-point'
  if (outcome.kind === 'fence-settled') {
    return outcome.result === 'canceled' ? 'terminal' : 'async-boundary'
  }
  if (outcome.kind === 'fence-pending') return 'async-boundary'
  if (outcome.kind === 'action-collect') {
    return outcome.result.kind === 'action-failed' ? 'failed-or-blocked' : 'async-boundary'
  }
  if (outcome.handled === 'terminal') return 'terminal'
  if (outcome.handled === 'blocked' || outcome.handled === 'action-launch-failed') {
    return 'failed-or-blocked'
  }
  return 'async-boundary'
}

async function recordResumeHint(
  deps: ReconcileDeps,
  missionId: string,
  source: 'mission-driver-budget' | 'mission-driver-interrupted',
): Promise<void> {
  const mission = await deps.store.getMission(missionId)
  if (mission === null) return
  await deps.store.recordWakeHint({
    id: ulid(),
    missionId,
    source,
    deliveryKey: `${source}:${missionId}:${mission.revision}`,
    now: deps.now(),
  })
}

export async function driveMission(
  deps: ReconcileDeps,
  missionId: string,
  options: MissionDriveOptions = {},
): Promise<MissionDriveOutcome> {
  const maxSteps = options.maxSteps ?? MISSION_DRIVE_MAX_STEPS
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error('mission driver maxSteps must be a positive integer')
  }

  let last: ReconcileOutcome = { kind: 'not-found' }
  for (let steps = 1; steps <= maxSteps; steps += 1) {
    if (options.signal?.aborted === true) {
      // RFC-714: stop between steps; the hint (idempotent per revision) is the durable resume point.
      await recordResumeHint(deps, missionId, 'mission-driver-interrupted')
      return { steps: steps - 1, stop: 'aborted', last }
    }
    last = await runMissionReconcile(deps, missionId)
    if (!continuationOf(last)) return { steps, stop: stopOf(last), last }
  }

  await recordResumeHint(deps, missionId, 'mission-driver-budget')
  return { steps: maxSteps, stop: 'step-budget', last }
}

/**
 * RFC-714 — one drive per mission at a time, per application. A drive asked for while one runs marks the mission dirty
 * and waits for one more round after it (the round takes the latest caller's options; a caller without a signal keeps
 * the signal the round already has — a child mission's drive from a parent's step carries none, and must not make a
 * round a freeze could abort unabortable): a wake that arrives mid-drive is never lost, and two concurrent collects never
 * settle the same attempt twice (`settleAttempt` is an unconditional update). It is an instance the composition builds,
 * never module state.
 */
export function createMissionDriveCoalescer(
  drive: (missionId: string, options: MissionDriveOptions) => Promise<MissionDriveOutcome>,
): (missionId: string, options?: MissionDriveOptions) => Promise<MissionDriveOutcome> {
  interface Flight {
    readonly current: Promise<MissionDriveOutcome>
    next: { promise: Promise<MissionDriveOutcome>; options: MissionDriveOptions } | null
  }
  const flights = new Map<string, Flight>()
  const start = (missionId: string, options: MissionDriveOptions): Promise<MissionDriveOutcome> => {
    const current = drive(missionId, options)
    const flight: Flight = { current, next: null }
    flights.set(missionId, flight)
    const settle = (): void => {
      if (flights.get(missionId) === flight && flight.next === null) flights.delete(missionId)
    }
    void current.then(settle, settle)
    return current
  }
  return (missionId, options = {}) => {
    const flight = flights.get(missionId)
    if (flight === undefined) return start(missionId, options)
    if (flight.next !== null) {
      // Already dirty: the pending round takes the latest options, keeping its signal when the latest caller has none.
      const signal = options.signal ?? flight.next.options.signal
      flight.next.options = signal === undefined ? options : { ...options, signal }
      return flight.next.promise
    }
    const pending: { promise: Promise<MissionDriveOutcome>; options: MissionDriveOptions } = {
      promise: Promise.resolve(undefined as unknown as MissionDriveOutcome),
      options,
    }
    pending.promise = flight.current.then(
      () => start(missionId, pending.options),
      () => start(missionId, pending.options),
    )
    flight.next = pending
    return pending.promise
  }
}

/**
 * RFC-714 (implementation gate) — a pass over many missions (the wake sweep, recovery) that one mission's failure does not
 * end: before, a mission whose drive threw on every tick ended every pass at that mission, and the missions after it were
 * never swept again. `each` runs one mission's work and keeps its failure; `settle` throws them together once the pass is
 * over — the `development-wake` handle logs it. RFC-747: a mission woken by its own due wake is tried again at the next
 * tick, because only a drive that went through uses the wake up.
 */
export function createMissionPassFailures(pass: string): {
  each<T>(missionId: string, work: () => Promise<T>): Promise<T | undefined>
  /** This mission failed earlier in the pass. */
  has(missionId: string): boolean
  settle(): void
} {
  const failures: Array<{ readonly missionId: string; readonly error: unknown }> = []
  return {
    async each(missionId, work) {
      try {
        return await work()
      } catch (error) {
        failures.push({ missionId, error })
        return undefined
      }
    },
    has: (missionId) => failures.some((failure) => failure.missionId === missionId),
    settle() {
      if (failures.length === 0) return
      // RFC-747: a failed query names its statement; what an administrator needs is what the database said.
      const detail = failures
        .map(
          ({ missionId, error }) => `${missionId}: ${recordedFailure(error, 'job-failed').message}`,
        )
        .join('; ')
      throw new AggregateError(
        failures.map(({ error }) => error),
        `${pass}: ${failures.length} mission(s) failed (${detail})`,
      )
    },
  }
}

/**
 * RFC-310 PR-12 —— 延迟绑定的 drive 句柄。
 *
 * child Mission participant 要能驱动子 Mission，而它自己又是 `ReconcileDeps` 的一部分：
 * 装配期两者必然有一个先于另一个存在。「先声明指针、装配完成后再绑定、未绑定即拒」
 * 是这条互引用关系的生命周期语义，属应用层；composition 只做 `bind`
 * （RFC-294 §2 装配层不写业务分支，由 `rfc310-architecture-lock` 机械锁定）。
 */
export function createDeferredMissionDrive(): {
  readonly bind: (
    drive: (missionId: string, options?: MissionDriveOptions) => Promise<MissionDriveOutcome>,
  ) => void
  readonly drive: (missionId: string) => Promise<MissionDriveOutcome>
} {
  let bound:
    | ((missionId: string, options?: MissionDriveOptions) => Promise<MissionDriveOutcome>)
    | null = null
  return {
    // RFC-714: bound to the composition's single-flight drive (not to the bare driver), so a child Mission's drive from a
    // parent's step joins any drive of that child already in flight.
    bind: (drive): void => {
      bound = drive
    },
    drive: async (missionId: string): Promise<MissionDriveOutcome> => {
      const drive = bound
      // 装配未完成就被调用 = 接线漏了一步，绝不静默空转。
      if (drive === null) throw new Error('development-automation-composition-incomplete')
      return drive(missionId)
    },
  }
}
