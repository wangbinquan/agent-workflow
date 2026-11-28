// RFC-630 proposal §5.3 (time, one workgroup) — a workgroup by round. Only leader dispatch runs
// in rounds: a round is the leader reading the state and dispatching, until that batch of cards
// has a result. Per round k: the tasks that reached it, the cards dispatched in it, its time, its
// tokens and the leader's share. Free collaboration has no rounds and shows the member run budget
// instead; a dynamic workflow says what stands in for rounds.
//
// Carried over from process-metrics/ProcessRounds.tsx.
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProcessWorkgroupSummary } from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { ColumnChart } from '@/components/ColumnChart'
import { EmptyState } from '@/components/EmptyState'
import { MeterBar } from '@/components/MeterBar'
import { MetricGrid, MetricTile } from '@/components/MetricTile'
import { NoticeBanner } from '@/components/NoticeBanner'
import { TableViewport } from '@/components/TableViewport'
import { CardNote, CardSubtitle } from './capabilityCardParts'
import { count, decimal, duration, tokens } from './observationFormat'

export function RoundsCard({ detail }: { detail: ProcessWorkgroupSummary }) {
  const { t, i18n } = useTranslation()
  const title = t('observation.rounds.title')
  let body: ReactNode
  if (detail.mode === null) {
    // No task in the range: there is no mode to explain, only nothing to show.
    body = <EmptyState size="compact" title={t('observation.rounds.empty')} />
  } else if (detail.mode !== 'leader_worker') {
    body = (
      <>
        <NoticeBanner tone="info">
          {t(
            detail.mode === 'dynamic_workflow'
              ? 'observation.rounds.dynamic'
              : 'observation.rounds.free',
          )}
        </NoticeBanner>
        {detail.budget === null ? null : (
          <>
            <CardSubtitle>{t('observation.rounds.budgetTitle')}</CardSubtitle>
            <MetricGrid compact>
              <MetricTile
                label={t('observation.rounds.budgetUsed')}
                value={decimal(detail.budget.usedMean)}
                detail={t('observation.rounds.budgetUsedHint')}
              />
              <MetricTile
                label={t('observation.rounds.budgetLimit')}
                value={decimal(detail.budget.limitMean)}
                detail={t('observation.rounds.budgetLimitHint')}
              />
            </MetricGrid>
          </>
        )}
      </>
    )
  } else if (detail.rounds.length === 0) {
    body = <EmptyState size="compact" title={t('observation.rounds.empty')} />
  } else {
    const roundLabel = (round: number) => t('observation.rounds.round', { round })
    const chartTitle = t('observation.rounds.chartTitle')
    body = (
      <>
        <CardSubtitle>{chartTitle}</CardSubtitle>
        <CardNote>{t('observation.rounds.chartHint')}</CardNote>
        <ColumnChart
          label={chartTitle}
          items={detail.rounds.map((row) => ({
            key: String(row.round),
            label: roundLabel(row.round),
            value: row.assignmentsMean,
            valueText: decimal(row.assignmentsMean),
            note: t('observation.rounds.reached', { count: row.units }),
          }))}
        />
        <TableViewport label={title} minWidth="md">
          <table className="data-table data-table--compact" aria-label={title}>
            <thead>
              <tr>
                <th scope="col">{t('observation.rounds.col.round')}</th>
                <th scope="col" className="viz-num">
                  {t('observation.rounds.col.units')}
                </th>
                <th scope="col" className="viz-num">
                  {t('observation.rounds.col.assignments')}
                </th>
                <th scope="col" className="viz-num">
                  {t('observation.rounds.col.duration')}
                </th>
                <th scope="col" className="viz-num">
                  {t('observation.rounds.col.tokens')}
                </th>
                <th scope="col">{t('observation.rounds.col.leaderShare')}</th>
              </tr>
            </thead>
            <tbody>
              {detail.rounds.map((row) => (
                <tr key={row.round}>
                  <th scope="row">{roundLabel(row.round)}</th>
                  <td className="viz-num">{count(row.units, i18n.language)}</td>
                  <td className="viz-num">{decimal(row.assignmentsMean)}</td>
                  <td className="viz-num">{duration(row.durationMs, t)}</td>
                  <td className="viz-num">{tokens(row.tokens)}</td>
                  <td>
                    <MeterBar share={row.leaderTokenShare} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableViewport>
      </>
    )
  }
  return (
    <Card
      title={title}
      header={<CardNote>{t('observation.rounds.hint')}</CardNote>}
      data-testid="observation-rounds"
    >
      {body}
    </Card>
  )
}
