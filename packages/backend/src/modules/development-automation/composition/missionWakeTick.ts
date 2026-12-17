// RFC-714 — the `development-wake` handle's tick for bootstrap: recovery (when due), then the wake sweep, as the
// application's admitted, abortable work (`application/missionWakeTick.ts`).
export {
  createMissionWakeTick as createDevelopmentMissionWakeTick,
  MISSION_WAKE_SWEEP_WORK_KIND,
} from '../application/missionWakeTick'
