// RFC-630 proposal §5.2 item 1 / §5.3 — the tiles of an aspect: at most six, read from the
// summary's measures through `observationMetricValue`, named by `metricLabel` in the wording of
// the scope. With a comparison every tile carries its change against the baseline: rates in
// percentage points, everything else in percent; counts and the system-work share give a
// direction without calling it better or worse (`metricDelta`). The overview's tiles each lead
// to their own aspect. Which tiles an aspect has is `aspectSpec.ts`'s business, not this file's.
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import {
  OBSERVATION_UNIT_STATUSES,
  observationLevel,
  observationMetricValue,
  observationTokenTotal,
  type ObservationAspect,
  type ObservationLive,
  type ObservationMeasures,
  type ObservationMetricId,
  type ObservationSummary,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import { MetricGrid, MetricTile, type MetricTileLink } from '@/components/MetricTile'
import {
  OBSERVATION_TOKEN_CLASSES,
  aspectTiles,
  aspectWording,
  type AspectTile,
  type TileDetail,
} from './aspectSpec'
import {
  DASH,
  count,
  duration,
  metricDelta,
  metricDetail,
  metricLabel,
  metricText,
  percent,
  tokens,
  type ObservationWording,
  type Translate,
} from './observationFormat'
import { openAlertsTile } from './LiveStrip'
import { observationPositionOf, withAspect, type ObservationSearch } from './observationSearch'

/** The line under a metric tile. */
export function tileDetailText(
  detail: TileDetail,
  metric: ObservationMetricId,
  measures: ObservationMeasures,
  t: Translate,
  language: string,
  wording: ObservationWording,
): string {
  const number = (value: number) => count(value, language)
  const medianP90 = (p90: number | null) =>
    t('observation.duration.medianP90', { p90: duration(p90, t) })
  switch (detail) {
    case 'definition':
      return metricDetail(metric, t, wording)
    case 'statuses': {
      const statuses = measures.statuses
      if (statuses === null) return metricDetail(metric, t, wording)
      return OBSERVATION_UNIT_STATUSES.map(
        (status) => `${t(`observation.status.${status}`)} ${number(statuses[status])}`,
      ).join(' · ')
    }
    case 'tokens':
      return t('observation.tokens.amount', {
        value: tokens(observationTokenTotal(measures.tokens)),
      })
    case 'tokenClasses':
      return OBSERVATION_TOKEN_CLASSES.map(
        (kind) => `${t(`observation.tokens.${kind}`)} ${tokens(measures.tokens[kind])}`,
      ).join(' · ')
    case 'interventions': {
      const interventions = measures.interventions
      if (interventions === null) return metricDetail(metric, t, wording)
      return t('observation.metric.interventionsPerUnit.parts', {
        gates: number(interventions.gates),
        retries: number(interventions.manualRetries),
        operations: number(interventions.operations),
      })
    }
    case 'leadP90':
      return medianP90(measures.lead?.p90 ?? null)
    case 'runP90':
      return medianP90(measures.runMs.p90)
    case 'gateWaitP90':
      return medianP90(measures.gateWaitMs.p90)
    case 'reviewWaitP90':
      return medianP90(observationMetricValue(measures, 'reviewWaitP90'))
    case 'failedRuns':
      return `${metricLabel('failedRuns', t, wording)} ${number(measures.runs.failed)}`
    case 'retries':
      return `${metricLabel('retries', t, wording)} ${number(measures.runs.retries)}`
  }
}

export function ObservationTiles(props: {
  summary: ObservationSummary
  aspect: ObservationAspect
  search: ObservationSearch
  viewerScope: ObservationViewerScope
  /** "Right now"; undefined while it loads or where it is not shown. */
  live: ObservationLive | undefined
}): ReactElement | null {
  const { t, i18n } = useTranslation()
  const { summary, aspect, search } = props
  const position = observationPositionOf(search)
  const scope = {
    aspect,
    grain: summary.grain,
    type: position.type,
    runsAre: summary.runsAre,
    level: observationLevel(position),
  }
  const tiles = aspectTiles(scope)
  if (tiles.length === 0) return null
  const wording = aspectWording(scope)
  const { totals, baseline } = summary
  const mode = summary.compare.mode === 'version' ? 'version' : 'period'
  const unpriced = totals.unpricedCalls > 0
  const language = i18n.language
  const linkTo = (go: ObservationAspect): MetricTileLink => ({
    label: t(`observation.aspect.go.${go}`),
    to: '/observability',
    search: { ...withAspect(search, go, props.viewerScope) },
  })

  const render = (entry: AspectTile) => {
    switch (entry.kind) {
      case 'metric': {
        const value = observationMetricValue(totals, entry.metric)
        const before = baseline === null ? null : observationMetricValue(baseline, entry.metric)
        return (
          <MetricTile
            key={entry.metric}
            label={metricLabel(entry.metric, t, wording)}
            value={metricText(entry.metric, value, t, { unpriced, language })}
            detail={tileDetailText(entry.detail, entry.metric, totals, t, language, wording)}
            delta={metricDelta(entry.metric, value, before, t, mode)}
            {...(entry.go === undefined ? {} : { link: linkTo(entry.go) })}
            testid={`observation-tile-${entry.metric}`}
          />
        )
      }
      case 'live': {
        const live = props.live
        if (entry.live === 'waiting')
          return (
            <MetricTile
              key="live-waiting"
              label={t('observation.unit.tile.waitingNow')}
              value={live === undefined ? DASH : count(live.counts.waiting, language)}
              detail={
                live?.longestWaitMs !== null && live?.longestWaitMs !== undefined
                  ? [
                      t('observation.live.longest', { duration: duration(live.longestWaitMs, t) }),
                      t('observation.live.now'),
                    ]
                  : t('observation.live.now')
              }
              testid="observation-tile-live-waiting"
            />
          )
        const alerts = live === undefined ? null : openAlertsTile(live, t, language)
        return (
          <MetricTile
            key="live-alerts"
            label={t('observation.live.openAlerts')}
            value={alerts === null ? DASH : alerts.value}
            detail={
              alerts?.detail === undefined
                ? t('observation.live.now')
                : [alerts.detail, t('observation.live.now')]
            }
            testid="observation-tile-live-alerts"
          />
        )
      }
      case 'topFailureCode': {
        const top = totals.failureCodes[0]
        return (
          <MetricTile
            key="top-failure-code"
            label={t('observation.breakdown.col.failureCodes')}
            value={top === undefined ? DASH : <code>{top.code}</code>}
            {...(top === undefined
              ? {}
              : {
                  detail: t('observation.breakdown.failureCode', {
                    code: top.code,
                    count: count(top.runs, language),
                  }),
                })}
            testid="observation-tile-failure-code"
          />
        )
      }
      case 'mergeRate': {
        const detail = summary.capability
        const compared = detail?.kind === 'digital-employee' ? detail.metrics.mergeRate : undefined
        const value = compared?.value ?? null
        return (
          <MetricTile
            key="merge-rate"
            label={t('observation.metric.mergeRate.label')}
            value={percent(value)}
            detail={t('observation.metric.mergeRate.detail')}
            // The merge rate is a fraction where up is better, the rule `successRate` follows.
            delta={metricDelta('successRate', value, compared?.baseline ?? null, t, mode)}
            testid="observation-tile-merge-rate"
          />
        )
      }
    }
  }

  return <MetricGrid testid="observation-tiles">{tiles.map(render)}</MetricGrid>
}
