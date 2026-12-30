// RFC-739 — the rounds of the `development-wake` job. RFC-714: the first admitted round after each start recovers fences,
// stale effects and due wakes before it sweeps. That recovery is not done while the job starts, which would hold daemon
// start-up, a candidate's resume and the reopen after a failed freeze behind every recovered drive (design gate S6).
import type { createMissionWakeTick } from './missionWakeTick'

export interface MissionWakeRounds {
  /** The job starts (again): its recovery is due once more. */
  startPeriod(): void
  /**
   * One tick. A round that was not admitted, or that failed, has recovered nothing: the recovery stays due. `not-due`: it
   * was not admitted, so it tried nothing at all.
   */
  run(): Promise<'not-due' | void>
}

export function createMissionWakeRounds(
  tick: ReturnType<typeof createMissionWakeTick>,
): MissionWakeRounds {
  let recoveryDue = true
  return Object.freeze({
    startPeriod() {
      recoveryDue = true
    },
    async run() {
      if (!(await tick({ recover: recoveryDue }))) return 'not-due'
      recoveryDue = false
    },
  })
}
