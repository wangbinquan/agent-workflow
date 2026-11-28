// RFC-630 proposal §5.3 "类型特有的内容" (design/RFC-630-observability-scope-aspect-navigation) —
// the small cards only one capability type has, each in the one aspect it belongs to:
//
//   cost     · "它调起的任务另花了 …" (what the tasks its units started spent; never in a total)
//            · one workgroup: coordination share and tokens by role
//   time     · one workgroup: rounds and the cap rate, cards per task by source
//   quality  · one digital employee: merge rate and how its cases ended
//   human    · one workgroup: messages and cards people sent, configuration changes
//            · one digital employee: review comments people left on the MR
//   every    · one wrapper of a workflow (only=stage:<a loop, fan-out or Git wrapper>): its own
//              rounds and how often it hit its limit, its shards, its own span — the numbers the
//              "by stage" columns give it, which no aspect shows under such a filter otherwise
//
// Carried over from the type-specific tiles of process-metrics/ProcessOverview.tsx and the
// workgroup and digital-employee cards of ProcessGates.tsx.
import { useTranslation } from 'react-i18next'
import type {
  ObservationInvoked,
  ObservationSummary,
  ProcessEmployeeSummary,
  ProcessWorkgroupSummary,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { MetricGrid, MetricTile } from '@/components/MetricTile'
import { SegmentedBar, SegmentedBarLegend, type SegmentedBarPart } from '@/components/SegmentedBar'
import { CardNote, CardSubtitle } from './capabilityCardParts'
import { filteredWrapper, typeMetricDelta } from './capabilityCardsModel'
import { DASH, count, decimal, percent, pricedCost, scopeWords, tokens } from './observationFormat'
import { stageName, typeName } from './observationNames'
import { loopCapRateText, loopRoundsText, shardsText, wrapperSpanText } from './typeColumns'

/**
 * "只看一个包装器" (proposal §5.3): the counts and durations on the page are the wrapper's own runs,
 * and this card gives what only a wrapper has — a loop's rounds per task (mean, and the most any
 * took) and how often it hit its limit, a fan-out's shards per task, and any wrapper's own span.
 * Nothing for any other scope.
 */
export function WrapperFactsCard({ summary }: { summary: ObservationSummary }) {
  const { t, i18n } = useTranslation()
  const stage = filteredWrapper(summary)
  if (stage === null) return null
  const tile = (metric: 'loopRounds' | 'loopCapRate' | 'shards' | 'wrapperSpan', value: string) => (
    <MetricTile
      key={metric}
      label={t(`observation.metric.${metric}.label`)}
      value={value}
      detail={t(`observation.metric.${metric}.detail`)}
      testid={`observation-wrapper-${metric}`}
    />
  )
  return (
    <Card
      title={t('observation.typeFacts.wrapperTitle', {
        name: stageName(stage, t, i18n.language),
      })}
      header={<CardNote>{t('observation.typeFacts.wrapperNote')}</CardNote>}
      data-testid="observation-wrapper-facts"
    >
      <MetricGrid compact>
        {stage.kind === 'wrapper-loop'
          ? [
              tile('loopRounds', loopRoundsText(stage, t)),
              tile('loopCapRate', loopCapRateText(stage, t)),
            ]
          : null}
        {stage.kind === 'wrapper-fanout' ? tile('shards', shardsText(stage)) : null}
        {tile('wrapperSpan', wrapperSpanText(stage, t))}
      </MetricGrid>
    </Card>
  )
}

/** "它调起的任务另花了 ¥x": a line of its own, never added to the cost above it. */
export function InvokedCard({ invoked }: { invoked: ObservationInvoked }) {
  const { t } = useTranslation()
  return (
    <Card
      title={t('observation.invoked.line', {
        cost: pricedCost(invoked.costNano, invoked.unpriced, t),
      })}
      data-testid="observation-invoked"
    >
      <CardNote>
        {t('observation.invoked.detail', { count: invoked.tasks, tokens: tokens(invoked.tokens) })}
      </CardNote>
    </Card>
  )
}

const ACTOR_FILL = {
  leader: 'cat-1',
  member: 'cat-2',
  system: 'cat-3',
  unattributed: 'other',
} as const

/** Cost, one workgroup: how much of its tokens the leader spent coordinating, and tokens by role. */
export function WorkgroupCostCard(props: {
  detail: ProcessWorkgroupSummary
  summary: ObservationSummary
}) {
  const { t } = useTranslation()
  const { detail, summary } = props
  const coordination = detail.metrics.coordinationShare
  const actors: SegmentedBarPart[] = detail.actors.map((slice) => ({
    key: slice.actor,
    label: t(`observation.split.actor.${slice.actor}`),
    amount: slice.tokens,
    valueText: tokens(slice.tokens),
    fill: ACTOR_FILL[slice.actor],
  }))
  const actorTitle = t('observation.split.actor.title')
  return (
    <Card
      title={t('observation.typeFacts.title', { type: typeName('workgroup', t) })}
      data-testid="observation-type-facts"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.metric.coordination.label')}
          value={percent(coordination?.value ?? null)}
          detail={t('observation.metric.coordination.detail')}
          delta={typeMetricDelta('coordinationShare', coordination, summary, t)}
        />
      </MetricGrid>
      <CardSubtitle>{actorTitle}</CardSubtitle>
      {actors.some((part) => part.amount > 0) ? (
        <>
          <SegmentedBar parts={actors} label={actorTitle} />
          <SegmentedBarLegend parts={actors} />
        </>
      ) : (
        <CardNote>{t('observation.split.empty')}</CardNote>
      )}
    </Card>
  )
}

/** Time, one workgroup: rounds and the cap rate, and where the cards came from. */
export function WorkgroupTimeFacts(props: {
  detail: ProcessWorkgroupSummary
  summary: ObservationSummary
}) {
  const { t } = useTranslation()
  const { detail, summary } = props
  const { noun } = scopeWords('workgroup', t)
  const rounds = detail.metrics.roundsPerUnit
  const cap = detail.metrics.roundCapRate
  const cards = detail.metrics.assignmentsPerUnit
  const roundsValue = rounds?.value ?? null
  const cardsValue = cards?.value ?? null
  const sources = detail.assignmentSources
  return (
    <Card
      title={t('observation.typeFacts.title', { type: typeName('workgroup', t) })}
      header={
        detail.mode === null ? undefined : (
          <CardNote>
            {t('observation.typeFacts.modeNote', { mode: t(`observation.mode.${detail.mode}`) })}
          </CardNote>
        )
      }
      data-testid="observation-type-facts"
    >
      <MetricGrid compact>
        {/* Free collaboration and dynamic workflows have no leader rounds (the rounds card says so). */}
        {detail.mode === 'leader_worker' ? (
          <MetricTile
            label={t('observation.metric.rounds.label')}
            value={
              roundsValue === null
                ? DASH
                : t('observation.typeFacts.roundsValue', { value: decimal(roundsValue) })
            }
            detail={t('observation.metric.rounds.detail', { rate: percent(cap?.value ?? null) })}
            delta={typeMetricDelta('roundsPerUnit', rounds, summary, t)}
          />
        ) : null}
        <MetricTile
          label={t('observation.metric.assignments.label')}
          value={
            cardsValue === null
              ? DASH
              : t('observation.typeFacts.assignmentsValue', {
                  value: decimal(cardsValue),
                  unit: noun,
                })
          }
          detail={t('observation.metric.assignments.detail', {
            leader: decimal(sources.leader),
            human: decimal(sources.human),
            self: decimal(sources.self),
          })}
          delta={typeMetricDelta('assignmentsPerUnit', cards, summary, t)}
        />
      </MetricGrid>
    </Card>
  )
}

/** Quality, one digital employee: its merge rate and how its cases ended. */
export function EmployeeQualityCard(props: {
  detail: ProcessEmployeeSummary
  summary: ObservationSummary
}) {
  const { t, i18n } = useTranslation()
  const { detail, summary } = props
  const merge = detail.metrics.mergeRate
  const number = (value: number) => count(value, i18n.language)
  const outcomes = (['merged', 'noChange', 'otherFinished', 'failed'] as const)
    .map((key) => `${t(`observation.split.outcome.${key}`)} ${number(detail.outcomes[key])}`)
    .join(' · ')
  return (
    <Card
      title={t('observation.typeFacts.title', { type: typeName('digital-employee', t) })}
      data-testid="observation-type-facts"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.metric.mergeRate.label')}
          value={percent(merge?.value ?? null)}
          detail={[t('observation.metric.mergeRate.detail'), outcomes]}
          delta={typeMetricDelta('mergeRate', merge, summary, t)}
        />
      </MetricGrid>
      {detail.firstPassApplicable ? (
        <CardNote>{t('observation.typeFacts.firstPassEmployee')}</CardNote>
      ) : (
        <CardNote>{t('observation.typeFacts.firstPassUndeclared')}</CardNote>
      )}
    </Card>
  )
}

/** Human steps, one workgroup: the messages and cards people sent, and configuration changes. */
export function WorkgroupHumanCard({ detail }: { detail: ProcessWorkgroupSummary }) {
  const { t } = useTranslation()
  const human = detail.human
  return (
    <Card
      title={t('observation.gates.human.title')}
      header={
        <CardNote>
          {t('observation.gates.human.subtitle', { per: scopeWords('workgroup', t).per })}
        </CardNote>
      }
      data-testid="observation-workgroup-human"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.human.messages')}
          value={decimal(human.messagesPerUnit)}
          detail={t('observation.gates.human.messagesHint')}
        />
        <MetricTile
          label={t('observation.gates.human.direct')}
          value={decimal(human.directAssignmentsPerUnit)}
          detail={t('observation.gates.human.directHint')}
        />
        <MetricTile
          label={t('observation.gates.human.config')}
          value={decimal(human.configChangesPerUnit)}
          detail={t('observation.gates.human.configHint')}
        />
      </MetricGrid>
    </Card>
  )
}

/** Human steps, one digital employee: the review comments people left on the merge request. */
export function MergeRequestCard({ detail }: { detail: ProcessEmployeeSummary }) {
  const { t } = useTranslation()
  const { noun } = scopeWords('digital-employee', t)
  return (
    <Card
      title={t('observation.gates.mergeRequest.title')}
      header={<CardNote>{t('observation.gates.mergeRequest.subtitle')}</CardNote>}
      data-testid="observation-merge-request"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.mergeRequest.feedback')}
          value={
            detail.feedbackPerUnit === null
              ? t('observation.notApplicable.title')
              : t('observation.gates.mergeRequest.feedbackValue', {
                  value: decimal(detail.feedbackPerUnit),
                  unit: noun,
                })
          }
          detail={t(
            detail.feedbackPerUnit === null
              ? 'observation.gates.mergeRequest.feedbackUndeclared'
              : 'observation.gates.mergeRequest.feedbackHint',
          )}
        />
      </MetricGrid>
    </Card>
  )
}
