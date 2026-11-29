// RFC-630 proposal §5.2 item 2 — the trend chart of an aspect: one column per time bucket of the
// window, by when the units started, with a picker among the aspect's trend metrics. A bucket
// without a sample is a gap, never a zero; the token trend is stacked by the four classes. The
// buckets follow the length of the window (`summary.trend.bucket`, proposal §5.2): every hour,
// every three hours, every day, every week from Monday.
import { useState, type ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ObservationAspect,
  ObservationBucket,
  ObservationSummary,
  ObservationTokens,
  ObservationTrendMetric,
  ObservationType,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { ColumnChart, type ColumnChartPart } from '@/components/ColumnChart'
import { EmptyState } from '@/components/EmptyState'
import { Segmented } from '@/components/Segmented'
import { OBSERVATION_TOKEN_CLASSES, aspectTrends, aspectWording } from './aspectSpec'
import {
  DASH,
  metricLabel,
  metricText,
  scopeWords,
  tokens,
  type Translate,
} from './observationFormat'

/** The fills of the four token classes, in the order they stack from the bottom. */
const TOKEN_FILL = {
  input: 'cat-1',
  cacheRead: 'cat-2',
  cacheWrite: 'cat-3',
  output: 'cat-4',
} as const

/** A bucket as its axis label: the hour within a day, the day otherwise. */
export function bucketLabel(start: number, bucket: ObservationBucket, language: string): string {
  const options: Intl.DateTimeFormatOptions =
    bucket === '1h'
      ? { hour: '2-digit', minute: '2-digit' }
      : bucket === '3h'
        ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
        : { month: '2-digit', day: '2-digit' }
  return new Intl.DateTimeFormat(language, options).format(new Date(start))
}

/** The four token classes of one column, stacked. */
export function tokenColumnParts(value: ObservationTokens, t: Translate): ColumnChartPart[] {
  return OBSERVATION_TOKEN_CLASSES.map((kind) => ({
    key: kind,
    label: t(`observation.tokens.${kind}`),
    amount: value[kind],
    valueText: tokens(value[kind]),
    fill: TOKEN_FILL[kind],
  }))
}

export function ObservationTrend(props: {
  summary: ObservationSummary
  aspect: ObservationAspect
  /** The scope's type; null above the type level. */
  type: ObservationType | null
}): ReactElement | null {
  const { t, i18n } = useTranslation()
  const { summary } = props
  const metrics = aspectTrends({ aspect: props.aspect, grain: summary.grain })
  const [picked, setPicked] = useState<ObservationTrendMetric | null>(null)
  const metric = picked !== null && metrics.includes(picked) ? picked : (metrics[0] ?? null)
  if (metric === null) return null
  const wording = aspectWording({
    type: props.type,
    runsAre: summary.runsAre,
    grain: summary.grain,
  })
  const name = (id: ObservationTrendMetric) => metricLabel(id, t, wording)
  const title = t('observation.trend.title', { metric: name(metric) })
  const { bucket, points } = summary.trend
  const unpriced = summary.totals.unpricedCalls > 0
  const items = points.map((point) => {
    const value = point.values[metric]
    return {
      key: String(point.start),
      label: bucketLabel(point.start, bucket, i18n.language),
      value,
      valueText:
        value === null ? DASH : metricText(metric, value, t, { unpriced, language: i18n.language }),
      ...(metric === 'tokens' && value !== null
        ? { parts: tokenColumnParts(point.tokens, t) }
        : {}),
    }
  })
  const known = items.some((item) => item.value !== null)
  return (
    <Card
      title={title}
      header={
        <p className="muted observation-agg__note">
          {
            // Platform calls belong to no task; the server buckets them by their own start —
            // alone in their own type, and among the units under "everything".
            props.type === 'platform'
              ? t('observation.trend.subtitleCalls', {
                  bucket: t(`observation.trend.bucket.${bucket}`),
                })
              : t(
                  props.type === null
                    ? 'observation.trend.subtitleAll'
                    : 'observation.trend.subtitle',
                  {
                    noun: scopeWords(props.type, t).noun,
                    bucket: t(`observation.trend.bucket.${bucket}`),
                  },
                )
          }
        </p>
      }
      data-testid="observation-trend"
    >
      <div className="stack--sm">
        {metrics.length > 1 ? (
          <div className="page-filter observation-agg__picker">
            <Segmented<ObservationTrendMetric>
              value={metric}
              ariaLabel={t('observation.trend.metricLabel')}
              testidPrefix="observation-trend-metric"
              options={metrics.map((value) => ({ value, label: name(value) }))}
              onChange={setPicked}
            />
          </div>
        ) : null}
        {known ? (
          <ColumnChart items={items} label={title} testid="observation-trend-chart" />
        ) : (
          <EmptyState size="compact" title={t('observation.trend.empty')} />
        )}
      </div>
    </Card>
  )
}
