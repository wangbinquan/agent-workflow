// RFC-633 §6 / §7.1 — what a response may cover. The projection keeps a unit until a year and a
// day after it ended (`PROJECTION_RETENTION_MS`), and the history backfill fills it from the
// newest units back (`coveredFrom`). A window that starts before the retention floor is cut at
// the floor (its note says so); a window the backfill has not reached yet gets no numbers at all,
// but `observation-not-covered` (HTTP 409) with the coverage, so the page can show the progress.

import {
  OBSERVATION_NOT_COVERED_CODE,
  type ObservationCoverage,
  type ObservationPosition,
} from '@agent-workflow/shared'
import { ConflictError } from '@/platform/errors/domainErrors'
import { PROJECTION_RETENTION_MS } from '../projection/jobs'

/** The earliest start a window may have now: older units may already have been cleaned up. */
export const retentionFloorOf = (now: number): number => now - PROJECTION_RETENTION_MS

/**
 * `retention`: the window lies before what is kept. `backfill`: the history backfill has not
 * reached its start. `unfinished`: the read has no window — it lists the units that have not
 * ended — and not all of those are projected yet (design §5.4, §6).
 */
export type NotCoveredReason = 'retention' | 'backfill' | 'unfinished'

/** The error a read throws for a window the projection does not cover (yet). */
export function observationNotCovered(
  coverage: ObservationCoverage,
  reason: NotCoveredReason,
): ConflictError {
  return new ConflictError(
    OBSERVATION_NOT_COVERED_CODE,
    reason === 'retention'
      ? 'The window lies before the statistics retention period'
      : reason === 'unfinished'
        ? 'The statistics of the units that have not ended are still being built'
        : 'The statistics of this window are still being built',
    { reason, coverage },
  )
}

/**
 * The window a read covers: [max(from, floor), to). Throws when nothing of it is kept any more,
 * or when the backfill has not reached its start.
 */
export function coveredWindow(
  window: { readonly from: number; readonly to: number },
  coverage: ObservationCoverage,
  now: number,
): { readonly from: number; readonly to: number; readonly cut: boolean } {
  const floor = retentionFloorOf(now)
  if (window.to <= floor) throw observationNotCovered(coverage, 'retention')
  const from = Math.max(window.from, floor)
  if (coverage.coveredFrom === null || from < coverage.coveredFrom)
    throw observationNotCovered(coverage, 'backfill')
  return { from, to: window.to, cut: from > window.from }
}

/**
 * The version key of the scope a position reads (`scopesOfUnit` in `projection/ports.ts`): a
 * capability, a type, or everything. A unit reads its capability's key; platform calls are part
 * of everything.
 */
export function scopeKeyOf(position: ObservationPosition): string {
  if (position.type === null || position.type === 'platform') return 'all'
  if (position.capability === null) return `type:${position.type}`
  return `capability:${position.type}:${position.capability}`
}
