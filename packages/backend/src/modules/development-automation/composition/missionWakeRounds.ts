// RFC-714 / RFC-739 — the `development-wake` job's rounds: mission recovery and the wake sweep as the application's admitted,
// abortable work (`application/missionWakeTick.ts`), with the recovery due once per start.
import { createMissionWakeRounds, type MissionWakeRounds } from '../application/missionWakeRounds'
import { createMissionWakeTick } from '../application/missionWakeTick'

export function createDevelopmentMissionWakeRounds(
  input: Parameters<typeof createMissionWakeTick>[0],
): MissionWakeRounds {
  return createMissionWakeRounds(createMissionWakeTick(input))
}
