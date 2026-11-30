// RFC-633 proposal §4.1 / §4.2 (design/RFC-633-observability-complete-live-statistics/) — the line
// beside the time row that says how fresh the numbers on screen are:
//
//   · a fixed period: "实时 · 更新于 hh:mm:ss", the time the numbers were computed at; while the live
//     part of the background statistics is more than 30 seconds behind the latest changes,
//     "统计延迟（约 x 秒）" instead (proposal §10 item 4);
//   · a custom period, computed by a background job: "统计于 hh:mm", when its result was computed.
//
// How far behind the statistics are is the newer of what the response said (`coverage.lagMs`) and
// the channel's latest `observation.lag` frame.
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import type { ObservationCoverage } from '@agent-workflow/shared'
import { clockTime, duration } from './observationFormat'
import type { ObservationLiveState } from './observationLive'

/** Behind by more than this, the line says the statistics lag (proposal §10 item 4). */
export const OBSERVATION_LAG_NOTICE_MS = 30_000

/**
 * How far the live statistics are behind: the channel's latest frame when it arrived after the
 * response was computed, else the response's own word; null when neither says it is behind.
 */
export function observationLagMs(
  coverage: Pick<ObservationCoverage, 'lagMs'> | undefined,
  asOf: number | undefined,
  frame: ObservationLiveState['lag'],
): number | null {
  if (frame !== null && (asOf === undefined || frame.at >= asOf))
    return frame.lagMs > 0 ? frame.lagMs : null
  return coverage?.lagMs ?? null
}

export type ObservationFreshnessProps =
  | {
      readonly mode: 'live'
      /** When the numbers on screen were computed; undefined while there are none. */
      readonly asOf: number | undefined
      readonly lagMs: number | null
    }
  | {
      readonly mode: 'job'
      /** When the job's result on screen was computed; null while there is none. */
      readonly computedAt: number | null
    }

export function ObservationFreshness(props: ObservationFreshnessProps): ReactElement | null {
  const { t, i18n } = useTranslation()
  const language = i18n.language
  if (props.mode === 'job') {
    if (props.computedAt === null) return null
    return (
      <p
        className="muted observation-agg__note"
        data-testid="observation-freshness"
        data-state="computed"
      >
        {t('observation.freshness.computed', { time: clockTime(props.computedAt, language) })}
      </p>
    )
  }
  if (props.asOf === undefined) return null
  const updated = clockTime(props.asOf, language, { seconds: true })
  if (props.lagMs !== null && props.lagMs > OBSERVATION_LAG_NOTICE_MS)
    return (
      <p
        className="muted observation-agg__note"
        data-testid="observation-freshness"
        data-state="lag"
        title={t('observation.freshness.lagHint', { time: updated })}
      >
        {t('observation.freshness.lag', { duration: duration(props.lagMs, t) })}
      </p>
    )
  return (
    <p
      className="muted observation-agg__note"
      data-testid="observation-freshness"
      data-state="live"
    >
      {t('observation.freshness.live', { time: updated })}
    </p>
  )
}
