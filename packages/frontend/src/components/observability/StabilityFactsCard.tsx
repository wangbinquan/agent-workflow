// RFC-630 proposal §5.3 (stability) — the counts: failure retries, interrupted executions,
// recoveries, manual retries, cancellations at a limit, resumes and repairs; one workgroup adds
// its protocol retry rate. They describe whole runs, so they exist only at whole-run grain
// (`totals.stability`).
//
// Carried over from the stability card of process-metrics/ProcessOverview.tsx; the failure codes
// are the split chart of the stability aspect.
import { useTranslation } from 'react-i18next'
import type { ObservationSummary } from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { MetricGrid, MetricTile } from '@/components/MetricTile'
import { ownCapability, typeMetricDelta } from './capabilityCardsModel'
import { count, percent } from './observationFormat'

export function StabilityFactsCard({ summary }: { summary: ObservationSummary }) {
  const { t, i18n } = useTranslation()
  const stability = summary.totals.stability
  if (stability === null) return null
  const runs = summary.totals.runs
  const figures = [
    ['autoRetries', runs.retries],
    ['interruptions', runs.interrupted],
    ['recoveries', stability.recoveries],
    ['manualRetries', stability.manualRetries],
    ['limitCancellations', stability.limitCancellations],
    ['repairs', stability.repairs],
  ] as const
  const own = ownCapability(summary)
  const protocol = own?.kind === 'workgroup' ? own.metrics.protocolRetryRate : undefined
  return (
    <Card title={t('observation.unit.stability.title')} data-testid="observation-stability-facts">
      <MetricGrid compact>
        {figures.map(([key, value]) => (
          <MetricTile
            key={key}
            label={t(`observation.unit.stability.${key}`)}
            value={count(value, i18n.language)}
            detail={t(`observation.unit.stability.${key}Hint`)}
          />
        ))}
        {own?.kind === 'workgroup' ? (
          <MetricTile
            label={t('observation.metric.protocolRetryRate.label')}
            value={percent(protocol?.value ?? null)}
            detail={t('observation.metric.protocolRetryRate.detail')}
            delta={typeMetricDelta('protocolRetryRate', protocol, summary, t)}
          />
        ) : null}
      </MetricGrid>
    </Card>
  )
}
