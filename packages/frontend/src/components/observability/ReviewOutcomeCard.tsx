// RFC-630 proposal §5.3 (quality) — the *results* of reviews: how they were decided, how many
// comments a round and a person raised, how the comments changed over the rounds, how many
// documents were adopted and how long rework took. The waiting and handling of the same reviews
// are under "human steps" (GateDetails); each number has one place.
//
// Carried over from the review card of process-metrics/ProcessGates.tsx.
import { useTranslation } from 'react-i18next'
import type { ProcessReviewSummary } from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { ColumnChart } from '@/components/ColumnChart'
import { EmptyState } from '@/components/EmptyState'
import { MetricGrid, MetricTile } from '@/components/MetricTile'
import { SegmentedBar, SegmentedBarLegend, type SegmentedBarPart } from '@/components/SegmentedBar'
import { CardNote, CardSubtitle } from './capabilityCardParts'
import { decimal, duration, percent } from './observationFormat'

const DECISION_FILLS = [
  ['approved', 'good'],
  ['iterated', 'warn'],
  ['rejected', 'crit'],
] as const

export function ReviewOutcomeCard({ review }: { review: ProcessReviewSummary }) {
  const { t } = useTranslation()
  const decisions: SegmentedBarPart[] = DECISION_FILLS.map(([key, fill]) => ({
    key,
    label: t(`observation.gates.reviewOutcome.decision.${key}`),
    amount: review.decisions[key],
    valueText: t('observation.gates.times', { count: review.decisions[key] }),
    fill,
  }))
  const decided = decisions.reduce((sum, part) => sum + part.amount, 0)
  const byRound = review.commentsByRound.filter((entry) => entry.rounds > 0)
  const decisionsLabel = t('observation.gates.reviewOutcome.decisions')
  const convergenceLabel = t('observation.gates.reviewOutcome.convergence')
  return (
    <Card
      title={t('observation.gates.reviewOutcome.title')}
      header={<CardNote>{t('observation.gates.reviewOutcome.subtitle')}</CardNote>}
      data-testid="observation-review-outcome"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.reviewOutcome.commentsPerRound')}
          value={decimal(review.commentsPerRound)}
          detail={t('observation.gates.reviewOutcome.commentsHint', {
            perPerson: decimal(review.commentsPerCommenter),
            people: decimal(review.commentersPerRound),
          })}
        />
        <MetricTile
          label={t('observation.gates.reviewOutcome.perPerson')}
          value={decimal(review.commentsPerCommenter)}
        />
        <MetricTile
          label={t('observation.gates.reviewOutcome.documentAccept')}
          value={percent(review.documentAcceptRate)}
          detail={
            review.documentAcceptRate === null
              ? undefined
              : t('observation.gates.reviewOutcome.documentAcceptHint', {
                  rate: percent(review.documentAcceptRate),
                })
          }
        />
        <MetricTile
          label={t('observation.gates.reviewOutcome.rework')}
          value={duration(review.reworkMs.p50, t)}
          detail={t('observation.gates.reviewOutcome.reworkHint')}
        />
      </MetricGrid>
      <div className="observation-cap__grid2">
        <div className="stack--sm">
          <CardSubtitle>{decisionsLabel}</CardSubtitle>
          {decided === 0 ? (
            <EmptyState size="compact" title={t('observation.gates.reviewOutcome.noDecisions')} />
          ) : (
            <>
              <SegmentedBar parts={decisions} label={decisionsLabel} />
              <SegmentedBarLegend parts={decisions} />
            </>
          )}
        </div>
        <div className="stack--sm">
          <CardSubtitle>{convergenceLabel}</CardSubtitle>
          {byRound.length === 0 ? (
            <EmptyState size="compact" title={t('observation.gates.reviewOutcome.noComments')} />
          ) : (
            <ColumnChart
              label={convergenceLabel}
              items={byRound.map((entry) => ({
                key: String(entry.ordinal),
                label: t('observation.rounds.round', { round: entry.ordinal }),
                value: entry.comments / entry.rounds,
                valueText: decimal(entry.comments / entry.rounds),
                note: t('observation.gates.reviewOutcome.roundsCount', { count: entry.rounds }),
              }))}
            />
          )}
        </div>
      </div>
    </Card>
  )
}
