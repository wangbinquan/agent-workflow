// Two cards of the settings page write times of the daemon's background work: the maintenance card in the time zone its
// daily schedule is set in, the card of what keeps failing in the browser's.

import type { MaintenanceSchedule } from '@agent-workflow/shared'

export function browserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** The time zone the maintenance card writes its times in. */
export function maintenanceTimezone(schedule: MaintenanceSchedule): string {
  return schedule.kind === 'daily' ? schedule.timezone : browserTimezone()
}
