// RFC-630 proposal §5.5 item 1 — the "当前" strip at the top of the overview: what in this scope
// is running, waiting for a person (and the longest wait), interrupted, and how many alerts are
// open — right now, not limited by the time range. Each number leads on: running and interrupted
// to the records filtered to them, waiting to the human aspect, alerts to the stability aspect.
// RFC-633: every number is exact — no phase and no alert list is cut at a limit any more.
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ObservationAspect,
  ObservationLive,
  ObservationUnitFilter,
  ObservationViewerScope,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { LoadingState } from '@/components/LoadingState'
import { MetricGrid, MetricTile, type MetricTileLink } from '@/components/MetricTile'
import { ObservationQueryError } from './ObservationCoverage'
import { count, duration } from './observationFormat'
import { withFields } from './observationLinks'
import { withAspect, type ObservationSearch } from './observationSearch'

/** The open-alert number of "right now": the strip's tile and the stability aspect's. */
export function openAlertsTile(
  live: Pick<ObservationLive, 'counts'>,
  language: string,
): { readonly value: string } {
  return { value: count(live.counts.openAlerts, language) }
}

export function LiveStrip(props: {
  /** Undefined while it loads (or after an error). */
  live: ObservationLive | undefined
  error: unknown
  onRetry: () => void
  search: ObservationSearch
  viewerScope: ObservationViewerScope
}): ReactElement {
  const { t, i18n } = useTranslation()
  const { live, search, viewerScope } = props
  const go = (
    aspect: ObservationAspect,
    status?: Exclude<ObservationUnitFilter, 'all'>,
  ): MetricTileLink => {
    const moved = withAspect(search, aspect, viewerScope)
    const next = status === undefined ? moved : withFields(moved, { status }, viewerScope)
    return {
      label: t(`observation.aspect.go.${aspect}`),
      to: '/observability',
      search: { ...next },
    }
  }
  const number = (value: number) => count(value, i18n.language)
  return (
    <Card
      title={t('observation.live.title')}
      header={<p className="muted observation-agg__note">{t('observation.live.now')}</p>}
      data-testid="observation-live"
    >
      {live === undefined ? (
        props.error ? (
          <ObservationQueryError error={props.error} onRetry={props.onRetry} size="compact" />
        ) : (
          <LoadingState size="compact" />
        )
      ) : (
        <div className="stack--sm">
          <MetricGrid compact>
            <MetricTile
              label={t('observation.live.running')}
              value={number(live.counts.running)}
              link={go('records', 'running')}
              testid="observation-live-running"
            />
            <MetricTile
              label={t('observation.live.waiting')}
              value={number(live.counts.waiting)}
              {...(live.longestWaitMs === null
                ? {}
                : {
                    detail: t('observation.live.longest', {
                      duration: duration(live.longestWaitMs, t),
                    }),
                  })}
              link={go('human')}
              testid="observation-live-waiting"
            />
            <MetricTile
              label={t('observation.live.interrupted')}
              value={number(live.counts.interrupted)}
              link={go('records', 'interrupted')}
              testid="observation-live-interrupted"
            />
            <MetricTile
              label={t('observation.live.openAlerts')}
              {...openAlertsTile(live, i18n.language)}
              link={go('stability')}
              testid="observation-live-alerts"
            />
          </MetricGrid>
        </div>
      )}
    </Card>
  )
}
