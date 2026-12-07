// RFC-630 proposal §6.1 — "期间实际消耗", the one place on the page that counts by when each call
// ran rather than by when its task started: what the calls inside the window cost, how many failed
// or were interrupted, the part spent by tasks and cases that started earlier, in scope "all" the
// calls of deleted tasks and retired kinds (counted in the total), one column per time bucket, and
// a sentence on how it relates to the cost above. It follows the scope and the "only" filter; the
// page does not ask for it for one unit, a stage or a cause filter, or platform calls (counted by
// call time already), and says why in its place (`observationActualOffered`).
//
// RFC-633 §8.8: it covers every call of the window — no read budget cuts it to a subset any more;
// for a custom period it comes from the background statistic job with the summary.
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import {
  observationTokenTotal,
  type ObservationActual,
  type ObservationType,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { ColumnChart } from '@/components/ColumnChart'
import { EmptyState } from '@/components/EmptyState'
import { LoadingState } from '@/components/LoadingState'
import { MetricGrid, MetricTile } from '@/components/MetricTile'
import { ObservationQueryError } from './ObservationCoverage'
import { count, metricLabel, pricedCost, scopeWords, tokens } from './observationFormat'
import { bucketLabel, tokenColumnParts } from './ObservationTrend'

export function ActualSpendCard(props: {
  actual: ObservationActual | undefined
  error: unknown
  onRetry: () => void
  /** The scope's type; null above the type level. */
  type: ObservationType | null
}): ReactElement {
  const { t, i18n } = useTranslation()
  const { actual } = props
  const language = i18n.language
  const title = t('observation.actual.title')
  const { noun } = scopeWords(props.type, t)

  let body: ReactElement
  if (actual === undefined)
    body = props.error ? (
      <ObservationQueryError error={props.error} onRetry={props.onRetry} size="compact" />
    ) : (
      <LoadingState size="compact" />
    )
  else if (actual.totals.calls === 0)
    body = <EmptyState size="compact" title={t('observation.actual.empty')} />
  else {
    const { totals } = actual
    const unpriced = totals.unpricedCalls > 0
    // Charted by tokens stacked by the four classes (matching `ObservationTrend`), falling back
    // to cost only when the window recorded cost with zero tokens.
    const byCost = observationTokenTotal(totals.tokens) === 0 && totals.costNano > 0
    const chartLabel = t('observation.actual.chart', {
      bucket: t(`observation.trend.bucket.${actual.bucket}`),
    })
    const items = actual.buckets.map((bucket) => {
      const spent = bucket.spend
      const tokenTotal = observationTokenTotal(spent.tokens)
      return {
        key: String(bucket.start),
        label: bucketLabel(bucket.start, actual.bucket, language),
        value: byCost ? spent.costNano : tokenTotal,
        valueText: byCost
          ? pricedCost(spent.costNano, spent.unpricedCalls > 0, t)
          : tokens(tokenTotal),
        note: t('observation.actual.bar', {
          start: bucketLabel(bucket.start, actual.bucket, language),
          calls: count(spent.calls, language),
          input: tokens(spent.tokens.input),
          cacheRead: tokens(spent.tokens.cacheRead),
          cacheWrite: tokens(spent.tokens.cacheWrite),
          output: tokens(spent.tokens.output),
          cost: pricedCost(spent.costNano, spent.unpricedCalls > 0, t),
        }),
        ...(byCost ? {} : { parts: tokenColumnParts(spent.tokens, t) }),
      }
    })
    body = (
      <div className="stack--sm">
        <MetricGrid compact testid="observation-actual-tiles">
          <MetricTile
            label={metricLabel('costNano', t)}
            value={pricedCost(totals.costNano, unpriced, t)}
            detail={t('observation.tokens.amount', {
              value: tokens(observationTokenTotal(totals.tokens)),
            })}
            testid="observation-actual-cost"
          />
          <MetricTile
            label={metricLabel('calls', t)}
            value={count(totals.calls, language)}
            detail={t('observation.actual.failedCalls', { count: totals.failedCalls })}
            testid="observation-actual-calls"
          />
        </MetricGrid>
        <p className="muted observation-agg__note" data-testid="observation-actual-earlier">
          {actual.earlier.units === 0
            ? t('observation.actual.earlierNone', { noun })
            : t('observation.actual.earlier', {
                // A share that spent nothing is ¥0.00, not "unpriced".
                cost: pricedCost(actual.earlier.costNano, unpriced && actual.earlier.tokens > 0, t),
                tokens: tokens(actual.earlier.tokens),
                units: count(actual.earlier.units, language),
                noun,
              })}
        </p>
        {actual.detached === null || actual.detached.calls === 0 ? null : (
          <p className="muted observation-agg__note" data-testid="observation-actual-detached">
            {t('observation.actual.detached', {
              cost: pricedCost(actual.detached.costNano, unpriced && actual.detached.tokens > 0, t),
              tokens: tokens(actual.detached.tokens),
            })}
          </p>
        )}
        <p className="observation-agg__subhead">{chartLabel}</p>
        <ColumnChart items={items} label={chartLabel} testid="observation-actual-chart" />
      </div>
    )
  }

  return (
    <Card
      title={title}
      header={
        <div className="observation-agg__notes">
          <p className="muted observation-agg__note">{t('observation.actual.subtitle')}</p>
          <p className="muted observation-agg__note">
            {t('observation.actual.relation', { noun })}
          </p>
        </div>
      }
      data-testid="observation-actual"
    >
      {body}
    </Card>
  )
}
