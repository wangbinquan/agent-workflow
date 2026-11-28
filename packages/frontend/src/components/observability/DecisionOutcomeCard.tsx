// RFC-630 proposal §5.3 (quality) — the *results* of completion confirmation and plan
// confirmation: how often a person rejected, how many times, and how many more rounds ran after
// a rejection. How long they waited is under "human steps" (GateDetails).
//
// Carried over from the decision-gate card of process-metrics/ProcessGates.tsx.
import { useTranslation } from 'react-i18next'
import type { ProcessDecisionGate } from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { MetricGrid, MetricTile } from '@/components/MetricTile'
import { CardNote, CardSubtitle } from './capabilityCardParts'
import { DASH, count, decimal, percent } from './observationFormat'

function DecisionOutcome(props: { gate: ProcessDecisionGate; title: string; hint: string }) {
  const { t, i18n } = useTranslation()
  const { gate } = props
  return (
    <section className="stack--sm" aria-label={props.title}>
      <CardSubtitle>{props.title}</CardSubtitle>
      <CardNote>{props.hint}</CardNote>
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.decisionGate.rejectRate')}
          value={percent(gate.rejectRate)}
          detail={t('observation.gates.decisionGate.rejectHint', {
            rejections: gate.rejections,
            rounds: gate.rounds,
          })}
        />
        <MetricTile
          label={t('observation.gates.decisionGate.rejections')}
          value={count(gate.rejections, i18n.language)}
        />
        <MetricTile
          label={t('observation.gates.decisionGate.extraRounds')}
          value={
            gate.extraRoundsAfterReject === null
              ? DASH
              : t('observation.typeFacts.roundsValue', {
                  value: decimal(gate.extraRoundsAfterReject),
                })
          }
          detail={t('observation.gates.decisionGate.extraHint')}
        />
      </MetricGrid>
    </section>
  )
}

export function DecisionOutcomeCard(props: {
  completion: ProcessDecisionGate | null
  planConfirm: ProcessDecisionGate | null
}) {
  const { t } = useTranslation()
  const completion =
    props.completion !== null && props.completion.rounds > 0 ? props.completion : null
  const planConfirm =
    props.planConfirm !== null && props.planConfirm.rounds > 0 ? props.planConfirm : null
  if (completion === null && planConfirm === null) return null
  return (
    <Card
      title={t('observation.gates.decisionGate.outcomeTitle')}
      data-testid="observation-decision-outcome"
    >
      <div className="stack--md">
        {completion === null ? null : (
          <DecisionOutcome
            gate={completion}
            title={t('observation.gates.decisionGate.completion')}
            hint={t('observation.gates.decisionGate.completionHint')}
          />
        )}
        {planConfirm === null ? null : (
          <DecisionOutcome
            gate={planConfirm}
            title={t('observation.gates.decisionGate.planConfirm')}
            hint={t('observation.gates.decisionGate.planConfirmHint')}
          />
        )}
      </div>
    </Card>
  )
}
