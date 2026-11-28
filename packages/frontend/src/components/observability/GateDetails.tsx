// RFC-630 proposal §5.3 (human steps, "所选一类人工门的细项") — the details of one kind of
// human gate, the one picked with "人工门的种类":
//
//   review              · review time (median and P90), response wait and handling time, rounds
//                         per unit, by review node — the *waiting and handling*; the results are
//                         in quality (ReviewOutcomeCard)
//   clarify             · trigger rate, rounds per unit, questions per round, answer time,
//                         response wait and handling time, how people answered, the rate of
//                         recommended answers, the stop rate, by clarify node; and the mind map
//   completion, plan    · waiting time and rounds (the rejections are in quality)
//   human delivery      · delivery time
//   external approval   · how many, how long they waited
//   blocked             · blocked rate, blocks, blocked time, the reasons of the cases blocked
//                         now, resumes and terminations
//
// The rich details of one capability come from its type's summary and the gate details of the
// summary (RFC-616 shapes). A kind with no such detail in this scope (above one capability, or a
// type that does not provide it) still has its rounds and waiting from the measures. Per-person
// numbers are the "by handler" dimension of the breakdown card, not repeated here.
//
// Carried over from process-metrics/ProcessGates.tsx.
import { useTranslation } from 'react-i18next'
import type {
  ObservationSummary,
  ProcessClarifySummary,
  ProcessDecisionGate,
  ProcessEmployeeBlocked,
  ProcessGateKind,
  ProcessMindmapSummary,
  ProcessReviewSummary,
  ProcessStat,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { MeterBar } from '@/components/MeterBar'
import { MetricGrid, MetricTile } from '@/components/MetricTile'
import { SegmentedBar, SegmentedBarLegend, type SegmentedBarPart } from '@/components/SegmentedBar'
import { TableViewport } from '@/components/TableViewport'
import { CardNote, CardSubtitle } from './capabilityCardParts'
import { stageNamesOf, typeMetricDelta } from './capabilityCardsModel'
import {
  DASH,
  count,
  decimal,
  duration,
  metricDetail,
  metricLabel,
  metricText,
  percent,
  scopeWords,
  tokens,
  type Translate,
} from './observationFormat'
import { gateName, type ObservationNaming } from './observationNames'

/** "37 分；P90 为 6 小时 20 分" under a median. */
function p90Line(stat: ProcessStat, t: Translate): string | undefined {
  return stat.p90 === null
    ? undefined
    : t('observation.duration.medianP90', { p90: duration(stat.p90, t) })
}

function ReviewWaitCard(props: {
  review: ProcessReviewSummary
  employee: boolean
  per: string
  /** Whether the table by review node is shown: only from one capability down. */
  byNode: boolean
  stageName: (key: string) => string
}) {
  const { t } = useTranslation()
  const { review, employee, per } = props
  // A digital employee's plan is reviewed at a work item, and the work item is what was reviewed:
  // its table has no "reviewed node" column.
  const byStage = t(
    employee ? 'observation.gates.planReview.byStage' : 'observation.gates.review.byStage',
  )
  return (
    <Card
      title={t(employee ? 'observation.gates.planReview.title' : 'observation.gates.review.title')}
      header={
        <CardNote>
          {t(
            employee
              ? 'observation.gates.planReview.subtitle'
              : 'observation.gates.review.subtitle',
          )}
        </CardNote>
      }
      data-testid="observation-gate-details"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.review.duration')}
          value={duration(review.durationMs.p50, t)}
          detail={p90Line(review.durationMs, t)}
        />
        <MetricTile
          label={t('observation.gates.response')}
          value={duration(review.responseMs.p50, t)}
          detail={t('observation.gates.responseHint')}
        />
        <MetricTile
          label={t('observation.gates.handling')}
          value={duration(review.handlingMs.p50, t)}
          detail={t('observation.gates.handlingHint')}
        />
        <MetricTile
          label={t('observation.gates.review.roundsPerUnit', { per })}
          value={decimal(review.roundsPerUnit)}
          detail={t('observation.gates.review.roundsHint', { count: review.rounds })}
        />
      </MetricGrid>
      {review.voidRounds > 0 ? (
        <CardNote>
          {t('observation.gates.review.voidRounds', { count: review.voidRounds })}
        </CardNote>
      ) : null}
      {props.byNode && review.byStage.length > 0 ? (
        <>
          <CardSubtitle>{byStage}</CardSubtitle>
          <TableViewport label={byStage} minWidth="md">
            <table className="data-table data-table--compact" aria-label={byStage}>
              <thead>
                <tr>
                  <th scope="col">
                    {t(
                      employee
                        ? 'observation.gates.planReview.stage'
                        : 'observation.gates.review.col.stage',
                    )}
                  </th>
                  {employee ? null : (
                    <th scope="col">{t('observation.gates.review.col.related')}</th>
                  )}
                  <th scope="col" className="viz-num">
                    {t('observation.gates.review.col.rounds', { per })}
                  </th>
                  <th scope="col" className="viz-num">
                    {t('observation.gates.review.col.duration')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {review.byStage.map((row) => (
                  <tr key={row.stageKey}>
                    <th scope="row">{props.stageName(row.stageKey)}</th>
                    {employee ? null : (
                      <td>
                        {row.relatedStageKey === null || row.relatedStageKey === row.stageKey
                          ? DASH
                          : props.stageName(row.relatedStageKey)}
                      </td>
                    )}
                    <td className="viz-num">{decimal(row.roundsPerUnit)}</td>
                    <td className="viz-num">
                      {row.durationMs.p50 === null
                        ? DASH
                        : t('observation.duration.spread', {
                            p50: duration(row.durationMs.p50, t),
                            p90: duration(row.durationMs.p90, t),
                          })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableViewport>
        </>
      ) : null}
    </Card>
  )
}

const ANSWER_FILLS = [
  ['recommended', 'ord-1'],
  ['other', 'ord-2'],
  ['custom', 'ord-3'],
  ['skipped', 'other'],
] as const

function ClarifyCard(props: {
  clarify: ProcessClarifySummary
  summary: ObservationSummary
  noun: string
  per: string
  /** Whether the table by asking node is shown: only from one capability down. */
  byNode: boolean
  stageName: (key: string) => string
}) {
  const { t } = useTranslation()
  const { clarify, summary, per } = props
  const answers: SegmentedBarPart[] = ANSWER_FILLS.map(([key, fill]) => ({
    key,
    label: t(`observation.gates.clarify.answer.${key}`),
    amount: clarify.answers[key],
    valueText: t('observation.gates.clarify.questions', { count: clarify.answers[key] }),
    fill,
  }))
  const answered = answers.reduce((sum, part) => sum + part.amount, 0)
  const workgroup = summary.capability?.kind === 'workgroup' ? summary.capability : null
  const byAsker = workgroup?.clarifyByAsker ?? null
  const byStage = t('observation.gates.clarify.byStage')
  return (
    <Card
      title={t('observation.gates.clarify.title')}
      header={<CardNote>{t('observation.gates.clarify.subtitle')}</CardNote>}
      data-testid="observation-gate-details"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.clarify.triggerRate')}
          value={percent(clarify.triggerRate)}
          detail={t('observation.gates.clarify.triggerHint', {
            count: clarify.unitsAsking,
            unit: props.noun,
          })}
        />
        <MetricTile
          label={t('observation.gates.clarify.roundsPerUnit', { per })}
          value={decimal(clarify.roundsPerUnit)}
          detail={
            byAsker === null
              ? t('observation.gates.clarify.roundsHint', { count: clarify.rounds })
              : t('observation.gates.clarify.byAsker', {
                  leader: decimal(byAsker.leader),
                  member: decimal(byAsker.member),
                })
          }
        />
        <MetricTile
          label={t('observation.gates.clarify.questionsPerRound')}
          value={decimal(clarify.questionsPerRound)}
          detail={t('observation.gates.clarify.questionsHint')}
        />
        <MetricTile
          label={t('observation.gates.clarify.answerTime')}
          value={duration(clarify.answerMs.p50, t)}
          detail={p90Line(clarify.answerMs, t)}
        />
        <MetricTile
          label={t('observation.gates.response')}
          value={duration(clarify.responseMs.p50, t)}
          detail={t('observation.gates.responseHint')}
        />
        <MetricTile
          label={t('observation.gates.handling')}
          value={duration(clarify.handlingMs.p50, t)}
          detail={t('observation.gates.handlingHint')}
        />
        <MetricTile
          label={t('observation.gates.clarify.recommendedRate')}
          value={percent(clarify.recommendedRate)}
          detail={
            clarify.recommendedRate === null
              ? undefined
              : t('observation.gates.clarify.recommendedRateHint', {
                  rate: percent(clarify.recommendedRate),
                })
          }
        />
        <MetricTile
          label={t('observation.gates.clarify.stopRate')}
          value={percent(clarify.stopRate)}
          detail={t('observation.gates.clarify.stopHint')}
        />
      </MetricGrid>
      <CardSubtitle>{t('observation.gates.clarify.answers')}</CardSubtitle>
      {answered === 0 ? (
        <EmptyState size="compact" title={t('observation.gates.clarify.noAnswers')} />
      ) : (
        <>
          <SegmentedBar parts={answers} label={t('observation.gates.clarify.answers')} />
          <SegmentedBarLegend parts={answers} />
          <CardNote>{t('observation.gates.clarify.answersHint')}</CardNote>
        </>
      )}
      {clarify.voidRounds > 0 ? (
        <CardNote>
          {t('observation.gates.clarify.voidRounds', { count: clarify.voidRounds })}
        </CardNote>
      ) : null}
      {props.byNode && clarify.byStage.length > 0 && workgroup === null ? (
        <>
          <CardSubtitle>{byStage}</CardSubtitle>
          <TableViewport label={byStage} minWidth="sm">
            <table className="data-table data-table--compact" aria-label={byStage}>
              <thead>
                <tr>
                  <th scope="col">{t('observation.gates.clarify.col.stage')}</th>
                  <th scope="col">{t('observation.gates.clarify.col.asking')}</th>
                  <th scope="col" className="viz-num">
                    {t('observation.gates.clarify.col.rounds', { per })}
                  </th>
                </tr>
              </thead>
              <tbody>
                {clarify.byStage.map((row) => (
                  <tr key={`${row.stageKey}\u0000${row.askingStageKey ?? ''}`}>
                    <th scope="row">{props.stageName(row.stageKey)}</th>
                    <td>
                      {row.askingStageKey === null ? DASH : props.stageName(row.askingStageKey)}
                    </td>
                    <td className="viz-num">{decimal(row.roundsPerUnit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableViewport>
        </>
      ) : null}
    </Card>
  )
}

const MATURITY_FILLS = [
  ['decided', 'ord-3'],
  ['provisional', 'ord-2'],
  ['unmarked', 'ord-1'],
  ['skipped', 'other'],
] as const

function MindmapCard({ mindmap }: { mindmap: ProcessMindmapSummary }) {
  const { t } = useTranslation()
  const maturity: SegmentedBarPart[] = MATURITY_FILLS.map(([key, fill]) => ({
    key,
    label: t(`observation.gates.mindmap.maturity.${key}`),
    amount: mindmap.maturity[key],
    valueText: t('observation.gates.clarify.questions', { count: mindmap.maturity[key] }),
    fill,
  }))
  const marked = maturity.reduce((sum, part) => sum + part.amount, 0)
  return (
    <Card
      title={t('observation.gates.mindmap.title')}
      header={<CardNote>{t('observation.gates.mindmap.subtitle')}</CardNote>}
      data-testid="observation-gate-mindmap"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.mindmap.depth')}
          value={
            mindmap.depthMean === null
              ? DASH
              : t('observation.gates.mindmap.levels', { value: decimal(mindmap.depthMean) })
          }
          detail={t('observation.gates.mindmap.depthHint', { max: decimal(mindmap.depthMax, 0) })}
        />
        <MetricTile
          label={t('observation.gates.mindmap.mapsPerNode')}
          value={decimal(mindmap.mapsPerNode)}
          detail={t('observation.gates.mindmap.mapsHint', { count: mindmap.maps })}
        />
        <MetricTile
          label={t('observation.gates.mindmap.followups')}
          value={decimal(mindmap.followupsPerMap)}
          detail={t('observation.gates.mindmap.followupsHint')}
        />
        <MetricTile
          label={t('observation.gates.mindmap.questions')}
          value={decimal(mindmap.questionsPerMap)}
          detail={t('observation.gates.mindmap.questionsHint', {
            initial: decimal(mindmap.initialQuestionsPerMap),
            followup: decimal(mindmap.followupQuestionsPerMap),
          })}
        />
        <MetricTile
          label={t('observation.gates.mindmap.duration')}
          value={duration(mindmap.durationMs.p50, t)}
          detail={t('observation.gates.mindmap.durationHint')}
        />
        <MetricTile
          label={t('observation.gates.mindmap.generation')}
          value={duration(mindmap.followupGenerationMs, t)}
          detail={t('observation.gates.mindmap.generationHint', {
            tokens: tokens(mindmap.followupGenerationTokens),
          })}
        />
        <MetricTile
          label={t('observation.gates.mindmap.coverage')}
          value={percent(mindmap.categoryCoverage)}
          detail={
            mindmap.categoryCoverage === null
              ? undefined
              : t('observation.gates.mindmap.coverageHint', {
                  rate: percent(mindmap.categoryCoverage),
                })
          }
        />
      </MetricGrid>
      <CardSubtitle>{t('observation.gates.mindmap.maturityTitle')}</CardSubtitle>
      {marked === 0 ? (
        <EmptyState size="compact" title={t('observation.gates.clarify.noAnswers')} />
      ) : (
        <>
          <SegmentedBar parts={maturity} label={t('observation.gates.mindmap.maturityTitle')} />
          <SegmentedBarLegend parts={maturity} />
        </>
      )}
    </Card>
  )
}

function DecisionWaitCard(props: { gate: ProcessDecisionGate; title: string; hint: string }) {
  const { t, i18n } = useTranslation()
  return (
    <Card
      title={props.title}
      header={<CardNote>{props.hint}</CardNote>}
      data-testid="observation-gate-details"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.decisionGate.wait')}
          value={duration(props.gate.waitMs.p50, t)}
          detail={p90Line(props.gate.waitMs, t)}
        />
        <MetricTile
          label={t('observation.gates.decisionGate.rounds')}
          value={count(props.gate.rounds, i18n.language)}
        />
      </MetricGrid>
    </Card>
  )
}

function DeliveryCard({ deliveryMs }: { deliveryMs: ProcessStat }) {
  const { t } = useTranslation()
  return (
    <Card title={t('observation.gates.delivery.title')} data-testid="observation-gate-details">
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.delivery.duration')}
          value={duration(deliveryMs.p50, t)}
          detail={[t('observation.gates.delivery.durationHint'), p90Line(deliveryMs, t)]}
        />
      </MetricGrid>
    </Card>
  )
}

function ApprovalCard(props: {
  approvals: { readonly perUnit: number | null; readonly waitMs: ProcessStat }
  noun: string
}) {
  const { t } = useTranslation()
  const { approvals } = props
  return (
    <Card title={t('observation.gates.approval.title')} data-testid="observation-gate-details">
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.approval.count')}
          value={
            approvals.perUnit === null
              ? DASH
              : t('observation.gates.approval.countValue', {
                  value: decimal(approvals.perUnit),
                  unit: props.noun,
                })
          }
        />
        <MetricTile
          label={t('observation.gates.approval.wait')}
          value={duration(approvals.waitMs.p50, t)}
          detail={p90Line(approvals.waitMs, t)}
        />
      </MetricGrid>
    </Card>
  )
}

function BlockedCard(props: {
  blocked: ProcessEmployeeBlocked
  summary: ObservationSummary
  noun: string
}) {
  const { t, i18n } = useTranslation()
  const { blocked, summary } = props
  const employee = summary.capability?.kind === 'digital-employee' ? summary.capability : null
  const rate = employee?.metrics.blockedRate
  const blockedNow = blocked.current.reduce((sum, entry) => sum + entry.units, 0)
  const reasonLabel = t('observation.gates.blocked.current')
  return (
    <Card
      title={t('observation.gates.blocked.title')}
      header={<CardNote>{t('observation.gates.blocked.subtitle')}</CardNote>}
      data-testid="observation-gate-details"
    >
      <MetricGrid compact>
        <MetricTile
          label={t('observation.gates.blocked.rate')}
          value={percent(rate?.value ?? null)}
          detail={t('observation.gates.blocked.unitsHint', {
            count: blocked.units,
            unit: props.noun,
          })}
          delta={typeMetricDelta('blockedRate', rate, summary, t)}
        />
        <MetricTile
          label={t('observation.gates.blocked.perUnit')}
          value={decimal(blocked.perUnit)}
        />
        <MetricTile
          label={t('observation.gates.blocked.duration')}
          value={duration(blocked.durationMs.p50, t)}
          detail={t('observation.gates.blocked.durationHint')}
        />
        <MetricTile
          label={t('observation.gates.blocked.resumes')}
          value={count(blocked.resumes, i18n.language)}
          detail={t('observation.gates.blocked.resumesHint', { count: blocked.terminations })}
        />
      </MetricGrid>
      {blocked.current.length > 0 ? (
        <>
          <CardSubtitle>{reasonLabel}</CardSubtitle>
          <TableViewport label={reasonLabel} minWidth="sm">
            <table className="data-table data-table--compact" aria-label={reasonLabel}>
              <thead>
                <tr>
                  <th scope="col">{t('observation.gates.blocked.col.reason')}</th>
                  <th scope="col" className="viz-num">
                    {t('observation.gates.blocked.col.units')}
                  </th>
                  <th scope="col">{t('observation.gates.blocked.col.share')}</th>
                </tr>
              </thead>
              <tbody>
                {blocked.current.map((entry) => (
                  <tr key={entry.reason}>
                    <th scope="row">{entry.reason}</th>
                    <td className="viz-num">{count(entry.units, i18n.language)}</td>
                    <td>
                      <MeterBar share={blockedNow === 0 ? null : entry.units / blockedNow} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableViewport>
          <CardNote>{t('observation.gates.blocked.reasonHint')}</CardNote>
        </>
      ) : null}
    </Card>
  )
}

/**
 * A kind without a detail of its own in this scope: its rounds, waiting and, when people decide
 * it, how often they sent it back — straight from the measures.
 */
function GateMeasureCard(props: { kind: ProcessGateKind; summary: ObservationSummary }) {
  const { t, i18n } = useTranslation()
  const { kind, summary } = props
  const gate = summary.totals.gates.find((entry) => entry.kind === kind)
  const wording = { type: summary.scope.type, runsAre: summary.runsAre, grain: summary.grain }
  const tile = (
    id: 'gateRounds' | 'gateWaitP50' | 'gateWaitP90' | 'gateWaitTotal' | 'gateRejectRate',
    value: number | null,
  ) => (
    <MetricTile
      key={id}
      label={metricLabel(id, t, wording)}
      value={metricText(id, value, t, { language: i18n.language })}
      detail={metricDetail(id, t, wording)}
    />
  )
  return (
    <Card title={gateName(kind, t)} data-testid="observation-gate-details">
      {gate === undefined ? (
        <EmptyState size="compact" title={t('observation.gates.empty')} />
      ) : (
        <MetricGrid compact>
          {tile('gateRounds', gate.rounds)}
          {tile('gateWaitP50', gate.waitMs.p50)}
          {tile('gateWaitP90', gate.waitMs.p90)}
          {tile('gateWaitTotal', gate.waitTotalMs)}
          {gate.judged > 0 ? tile('gateRejectRate', gate.rejected / gate.judged) : null}
        </MetricGrid>
      )}
    </Card>
  )
}

/** The details of the selected kind of human gate. */
export function GateDetails(props: { kind: ProcessGateKind; summary: ObservationSummary }) {
  const { t, i18n } = useTranslation()
  const { kind, summary } = props
  const naming: ObservationNaming = {
    t,
    language: i18n.language,
    identities: summary.identities,
    type: summary.scope.type,
  }
  const words = scopeWords(summary.scope.type, t)
  const stageName = stageNamesOf(summary, naming)
  const detail = summary.capability
  const workgroup = detail?.kind === 'workgroup' ? detail : null
  const employee = detail?.kind === 'digital-employee' ? detail : null
  // A node belongs to one capability's definition. Above it, a node id two workflows share would
  // be one row named by that id: the tables by node are shown from one capability down.
  const byNode = summary.scope.capability !== null
  const generic = <GateMeasureCard kind={kind} summary={summary} />
  switch (kind) {
    case 'review':
      return summary.gates.review === null ? (
        generic
      ) : (
        <ReviewWaitCard
          review={summary.gates.review}
          employee={employee !== null}
          per={words.per}
          byNode={byNode}
          stageName={stageName}
        />
      )
    case 'clarify':
      return (
        <>
          {summary.gates.clarify === null ? (
            generic
          ) : (
            <ClarifyCard
              clarify={summary.gates.clarify}
              summary={summary}
              noun={words.noun}
              per={words.per}
              byNode={byNode}
              stageName={stageName}
            />
          )}
          {summary.gates.mindmap === null || summary.gates.mindmap.maps === 0 ? null : (
            <MindmapCard mindmap={summary.gates.mindmap} />
          )}
        </>
      )
    case 'completion': {
      const gate = summary.gates.completion ?? workgroup?.completion ?? null
      return gate === null ? (
        generic
      ) : (
        <DecisionWaitCard
          gate={gate}
          title={t('observation.gates.decisionGate.completion')}
          hint={t('observation.gates.decisionGate.completionHint')}
        />
      )
    }
    case 'plan-confirm': {
      const gate = summary.gates.planConfirm ?? workgroup?.planConfirm ?? null
      return gate === null ? (
        generic
      ) : (
        <DecisionWaitCard
          gate={gate}
          title={t('observation.gates.decisionGate.planConfirm')}
          hint={t('observation.gates.decisionGate.planConfirmHint')}
        />
      )
    }
    case 'delivery':
      return workgroup === null ? generic : <DeliveryCard deliveryMs={workgroup.human.deliveryMs} />
    case 'approval':
      return employee === null ? (
        generic
      ) : (
        <ApprovalCard approvals={employee.approvals} noun={words.noun} />
      )
    case 'blocked':
      return employee === null ? (
        generic
      ) : (
        <BlockedCard blocked={employee.blocked} summary={summary} noun={words.noun} />
      )
  }
}
