// RFC-633 §6 / proposal §4.4 (design/RFC-633-observability-complete-live-statistics/) — what the
// page says about the history backfill. After an upgrade the backfill works back from the newest
// units; a window it has not reached yet has no numbers — the server refuses it (409
// `observation-not-covered`) rather than give incomplete ones — and the page says how far the
// backfill has got instead: "历史统计建立中 x%", with the reason, where the numbers would be. While
// the backfill runs the data notes say so once at the top as well (`ObservationNotes`).
//
// The progress is the newest the page knows: the channel's latest `observation.backfill` frame,
// else what the refusal itself reported.
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import { EmptyState, type EmptyStateSize } from '@/components/EmptyState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { ProgressBar, progressPercent } from '@/components/ProgressBar'
import { observationNotCoveredOf, type ObservationNotCovered } from './observationClient'
import { dateTime } from './observationFormat'
import { useObservationLiveState, type ObservationLiveState } from './observationLive'

/** The whole percent of the backfill: the newest frame's, else the given progress's. */
export function observationBackfillPercent(
  backfill: { readonly done: number; readonly total: number },
  frame: ObservationLiveState['backfill'],
): number {
  const latest = frame ?? backfill
  return progressPercent(latest.done, latest.total) ?? 0
}

/** "历史统计建立中 x%" in place of the numbers of a window the backfill has not reached. */
export function ObservationNotCoveredState(props: {
  notCovered: ObservationNotCovered
  size?: EmptyStateSize
  'data-testid'?: string
}): ReactElement {
  const { t, i18n } = useTranslation()
  const live = useObservationLiveState()
  const percent = observationBackfillPercent(props.notCovered, live.backfill)
  const coveredFrom = live.backfill?.coveredFrom ?? props.notCovered.coveredFrom
  // "Right now" has no time range to wait for: the units that have not ended are projected first
  // after an upgrade, in moments — how far the history has got says nothing about them.
  if (props.notCovered.unfinished)
    return (
      <EmptyState
        size={props.size}
        title={t('observation.coverage.unfinishedTitle')}
        description={t('observation.coverage.unfinished')}
        action={
          <div className="observation-coverage__progress">
            <ProgressBar
              label={t('observation.coverage.unfinishedProgressLabel')}
              percent={null}
              showPercent={false}
            />
          </div>
        }
        data-testid={props['data-testid'] ?? 'observation-not-covered'}
      />
    )
  return (
    <EmptyState
      size={props.size}
      title={t('observation.coverage.building', { percent })}
      description={
        coveredFrom === null
          ? t('observation.coverage.notStarted')
          : t('observation.coverage.notCovered', { time: dateTime(coveredFrom, i18n.language) })
      }
      action={
        <div className="observation-coverage__progress">
          <ProgressBar
            label={t('observation.coverage.progressLabel')}
            percent={percent}
            showPercent={false}
          />
        </div>
      }
      data-testid={props['data-testid'] ?? 'observation-not-covered'}
    />
  )
}

/**
 * The error of a statistics read: a window not covered yet says so in words (it is not a
 * failure, and asking again would not help until the backfill reaches it); any other error is the
 * shared error banner with its retry.
 */
export function ObservationQueryError(props: {
  error: unknown
  onRetry?: () => void
  size?: EmptyStateSize
  testid?: string
}): ReactElement {
  const notCovered = observationNotCoveredOf(props.error)
  if (notCovered !== null)
    return (
      <ObservationNotCoveredState
        notCovered={notCovered}
        size={props.size}
        {...(props.testid === undefined ? {} : { 'data-testid': props.testid })}
      />
    )
  return <ErrorBanner error={props.error} onRetry={props.onRetry} testid={props.testid} />
}
