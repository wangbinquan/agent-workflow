// RFC-630 proposal §5.4 (design/RFC-630-observability-scope-aspect-navigation) — the pure rules
// of the view of one task or case: its six tiles per aspect (whole run or, under an "only" part
// filter, the part), the rows of its whole course, the rounds still waiting for a person and
// where "去处理" leads for each of them.
//
// A unit's numbers are its own: the rounds of the tasks it started are listed (marked "在子任务里")
// and counted toward its waiting time only, never toward its counts.
import {
  OBSERVATION_WASTE_CAUSES,
  observationMetricValue,
  type ObservationAspect,
  type ObservationGateRoundRow,
  type ObservationMeasures,
  type ObservationMetricId,
  type ObservationOnly,
  type ObservationTokens,
  type ObservationTimelineRun,
  type ObservationTimelineStage,
  type ObservationTimelineWait,
  type ObservationUnitDetail,
  type ObservationUnitRef,
  type ObservationUnitRow,
} from '@agent-workflow/shared'
import type { TaskDetailTab } from '@/lib/task-detail-tabs'
import {
  DASH,
  count,
  duration,
  metricDetail,
  metricLabel,
  metricText,
  percent,
  pricedCost,
  tokens,
  type ObservationWording,
  type Translate,
} from './observationFormat'
import { gateName, stageTree } from './observationNames'
import { observationUnitEnded } from './observationQueries'

/** The unit's own waiting for people, every kind together. */
export function unitWaitMs(unit: Pick<ObservationUnitRow, 'waits'>): number {
  return unit.waits.reduce((sum, wait) => sum + wait.ms, 0)
}

/**
 * The measures the split charts read. A unit's time split is its own wall clock whatever its
 * status (proposal §5.4), while the measures only split the time of units that succeeded; the
 * unit row has the split of this one, so it stands in for it at whole-run grain.
 */
export function unitMeasures(detail: ObservationUnitDetail): ObservationMeasures {
  const { unit, totals } = detail
  if (detail.grain === 'part' || unit.autoMs === null) return totals
  const waitMs = unitWaitMs(unit)
  return {
    ...totals,
    time: {
      sample: 1,
      leadMs: unit.leadMs,
      autoMs: unit.autoMs,
      waitMs,
      otherMs: unit.otherMs ?? Math.max(0, unit.leadMs - unit.autoMs - waitMs),
      waits: unit.waits,
    },
  }
}

// --- the whole course ------------------------------------------------------------------------

export interface UnitTimelineRow {
  readonly stage: ObservationTimelineStage
  readonly depth: number
  readonly runs: readonly ObservationTimelineRun[]
  readonly waits: readonly ObservationTimelineWait[]
  readonly children: readonly ObservationUnitRef[]
}

/**
 * The rows of the whole course, one per stage in definition order (a wrapper before what runs
 * inside it). Under an "only" filter the server has already kept the rows that belong to the
 * part (proposal §5.4 "全过程只保留相关的行") — for a stage, what runs inside it and the reviews of
 * its output, which sit on the review node's row; for an agent, its executions and the reviews and
 * questions of the stages it worked on; for a model (the unnamed one too), a cause or a kind of
 * system work, the executions of it — so the page draws exactly those, and filters nothing again:
 * the page cannot tell an execution's agent by name or an unnamed model, and it would drop the
 * waits the server kept. A stage whose parent is not among them starts at the left.
 */
export function unitTimelineRows(timeline: readonly ObservationTimelineStage[]): UnitTimelineRow[] {
  return stageTree(timeline).map(({ stage, depth }) => ({
    stage,
    depth,
    runs: stage.runs,
    waits: stage.waits,
    children: stage.children,
  }))
}

/**
 * Whether the ruler of the whole course needs seconds: its five ticks are a quarter of the span
 * apart, and ticks less than a minute apart all read the same minute (RFC-630 local check,
 * 2026-11-28, real data: a task of a minute and a half read "22:21, 22:22, 22:22, 22:22, 22:23").
 */
export function unitTimelineNeedsSeconds(span: { readonly from: number; readonly to: number }) {
  return (span.to - span.from) / 4 < 60_000
}

/** The axis of the whole course: from the unit's start (or its first segment) to its end or now. */
export function unitTimelineSpan(
  detail: Pick<ObservationUnitDetail, 'unit' | 'asOf'>,
  rows: readonly UnitTimelineRow[],
): { readonly from: number; readonly to: number } {
  const starts = rows.flatMap((row) => [
    ...row.runs.map((run) => run.startedAt),
    ...row.waits.map((wait) => wait.startedAt),
  ])
  const ends = rows.flatMap((row) => [
    ...row.runs.map((run) => run.endedAt ?? detail.asOf),
    ...row.waits.map((wait) => wait.endedAt ?? detail.asOf),
  ])
  const from = Math.min(detail.unit.startedAt, ...starts)
  const to = Math.max(detail.unit.endedAt ?? detail.asOf, ...ends, from + 1)
  return { from, to }
}

// --- rounds that wait ------------------------------------------------------------------------

/** The unit's own rounds still waiting for a person (a round of a child task is the child's). */
export function openRounds(rounds: readonly ObservationGateRoundRow[]): ObservationGateRoundRow[] {
  return rounds.filter((round) => round.closedAt === null && !round.void && !round.inherited)
}

export type UnitHandleTarget =
  | { readonly to: '/reviews' }
  | { readonly to: '/reviews/$nodeRunId'; readonly params: { readonly nodeRunId: string } }
  | {
      readonly to: '/tasks/$id'
      readonly params: { readonly id: string }
      readonly search: { readonly tab: TaskDetailTab }
    }
  | { readonly to: '/tasks/employee-cases/$caseId'; readonly params: { readonly caseId: string } }

/**
 * design §9.6 — where "去处理" leads for a round still waiting: a review to the review page,
 * a question to the task's question board, a workgroup's completion confirmation and a human
 * member's delivery to the task room, a plan confirmation to the orchestration panel, an external
 * approval and a block to the case page. A round of a child task leads to that task. Null for a
 * round that does not wait any more.
 */
export function handleTargetOf(
  round: ObservationGateRoundRow,
  unit: Pick<ObservationUnitRow, 'type' | 'unitId' | 'taskId'>,
): UnitHandleTarget | null {
  if (round.closedAt !== null || round.void) return null
  const child = round.inherited ? round.child : null
  const caseId =
    child?.type === 'digital-employee'
      ? child.id
      : unit.type === 'digital-employee' && child === null
        ? unit.unitId
        : null
  const taskId = round.inherited
    ? child !== null && child.type !== 'digital-employee'
      ? child.id
      : null
    : unit.taskId
  const casePage =
    caseId === null ? null : ({ to: '/tasks/employee-cases/$caseId', params: { caseId } } as const)
  const taskPage = (tab: TaskDetailTab): UnitHandleTarget | null =>
    taskId === null ? casePage : { to: '/tasks/$id', params: { id: taskId }, search: { tab } }
  switch (round.kind) {
    case 'review':
      // The review itself when the round says which node run holds it; the list otherwise.
      return round.gateNodeRunId === null
        ? { to: '/reviews' }
        : { to: '/reviews/$nodeRunId', params: { nodeRunId: round.gateNodeRunId } }
    case 'clarify':
      return taskPage('task-questions')
    case 'completion':
    case 'delivery':
      return taskPage('chatroom')
    case 'plan-confirm':
      return taskPage('dw-orchestration')
    case 'approval':
    case 'blocked':
      return casePage
  }
}

// --- tiles ------------------------------------------------------------------------------------

export interface UnitTile {
  readonly key: string
  readonly label: string
  readonly value: string
  readonly detail?: string | readonly string[]
  /** The aspect the tile leads to (the overview's tiles each open their own aspect). */
  readonly go?: ObservationAspect
  /** The value is the unit's status: the page shows it with the object's own label. */
  readonly status?: boolean
}

/** The metrics of a part of the run, per aspect (proposal §5.3 "运行里的一部分", for one unit). */
export const UNIT_PART_TILES: Readonly<Record<ObservationAspect, readonly ObservationMetricId[]>> =
  {
    overview: ['runs', 'costNano', 'runMsTotal', 'runFailureRate', 'wasteRunShare'],
    cost: ['costNano', 'tokens', 'costNanoPerRun', 'wasteShare'],
    time: ['runMsTotal', 'runs'],
    quality: ['wasteRunShare', 'gateRejectRate', 'wasteShare'],
    human: ['gateRounds', 'gateWaitTotal', 'gateRejectRate'],
    stability: ['runFailureRate', 'retryRate', 'failedRuns'],
    records: [],
  }

/**
 * Under an "only" filter on a model, a cause or a kind of system work the part has no human gate
 * of its own: the human aspect does not apply (proposal §5.3).
 */
export function unitHumanApplies(only: ObservationOnly | null): boolean {
  return only === null || (only.kind !== 'model' && only.kind !== 'cause' && only.kind !== 'system')
}

function tokenClasses(classes: ObservationTokens, t: Translate): string {
  return (['input', 'cacheRead', 'cacheWrite', 'output'] as const)
    .map((key) => `${t(`observation.tokens.${key}`)} ${tokens(classes[key])}`)
    .join(' · ')
}

/** The tiles of one unit in an aspect: at most six, the whole run's or the part's. */
export function unitTiles(
  aspect: ObservationAspect,
  detail: ObservationUnitDetail,
  t: Translate,
  language: string,
): UnitTile[] {
  const { unit, totals } = detail
  const wording: ObservationWording = {
    type: unit.type,
    runsAre: detail.runsAre,
    grain: detail.grain,
  }
  const metric = (id: ObservationMetricId): UnitTile => ({
    key: id,
    label: metricLabel(id, t, wording),
    value: metricText(id, observationMetricValue(totals, id), t, {
      unpriced: totals.unpricedCalls > 0,
      language,
    }),
    detail: id === 'tokens' ? tokenClasses(totals.tokens, t) : metricDetail(id, t, wording),
  })
  if (detail.grain === 'part') return UNIT_PART_TILES[aspect].map(metric)

  const lead = unit.leadMs
  const waitMs = unitWaitMs(unit)
  const share = (part: number | null) =>
    part === null || lead <= 0
      ? undefined
      : t('observation.unit.tile.share', { share: percent(part / lead) })
  const ended = observationUnitEnded(unit)
  const tiles = {
    lead: (): UnitTile => ({
      key: 'lead',
      label: t('observation.unit.tile.lead'),
      value: duration(lead, t),
      ...(ended ? {} : { detail: t('observation.unit.tile.leadSoFar') }),
      go: 'time',
    }),
    auto: (detailText?: string): UnitTile => ({
      key: 'auto',
      label: t('observation.unit.tile.auto'),
      value: duration(unit.autoMs, t),
      ...(detailText === undefined ? {} : { detail: detailText }),
      go: 'time',
    }),
    wait: (): UnitTile => ({
      key: 'wait',
      label: t('observation.unit.tile.wait'),
      // No running-time record and no gate: nothing is known about the waiting.
      value: unit.autoMs === null && unit.waits.length === 0 ? DASH : duration(waitMs, t),
      detail:
        unit.waits.length === 0
          ? share(waitMs)
          : unit.waits.map((wait) => `${gateName(wait.kind, t)} ${duration(wait.ms, t)}`),
      go: 'human',
    }),
    cost: (): UnitTile => ({
      key: 'cost',
      label: t('observation.unit.tile.cost'),
      value: pricedCost(unit.costNano, unit.unpriced, t),
      detail: `${t('observation.tokens.total')} ${tokens(unit.tokens)}`,
      go: 'cost',
    }),
  }
  const reworkRuns = totals.causes
    .filter((cause) => OBSERVATION_WASTE_CAUSES.includes(cause.cause))
    .reduce((sum, cause) => sum + cause.runs, 0)
  const judged = totals.gates.reduce((sum, gate) => sum + gate.judged, 0)
  const rejected = totals.gates.reduce((sum, gate) => sum + gate.rejected, 0)
  const open = openRounds(detail.gateRounds)
  const longest =
    open.length === 0 ? null : Math.max(...open.map((round) => detail.asOf - round.openedAt))
  const unresolved = detail.alerts.filter((alert) => alert.resolvedAt === null).length

  switch (aspect) {
    case 'overview':
      return [
        tiles.lead(),
        tiles.auto(share(unit.autoMs)),
        tiles.wait(),
        tiles.cost(),
        {
          key: 'runs',
          label: t('observation.unit.tile.runs'),
          value: count(totals.runs.count, language),
          detail: t('observation.unit.tile.runsRework', { count: reworkRuns }),
          go: 'quality',
        },
        {
          key: 'failures',
          label: t('observation.unit.tile.failures'),
          value: t('observation.unit.tile.failuresValue', {
            failed: count(totals.runs.failed, language),
            alerts: count(detail.alerts.length, language),
          }),
          go: 'stability',
        },
      ]
    case 'cost':
      return [
        { ...tiles.cost(), go: undefined },
        {
          key: 'tokens',
          label: metricLabel('tokens', t, wording),
          value: tokens(unit.tokens),
          detail: tokenClasses(unit.tokenClasses, t),
        },
        metric('wasteShare'),
        metric('systemShare'),
      ]
    case 'time':
      return [
        { ...tiles.lead(), go: undefined },
        {
          ...tiles.auto(
            unit.autoMs === null || lead <= 0
              ? undefined
              : `${metricLabel('flowEfficiency', t, wording)} ${percent(unit.autoMs / lead)}`,
          ),
          go: undefined,
        },
        { ...tiles.wait(), go: undefined },
        {
          key: 'other',
          label: t('observation.unit.tile.other'),
          value: duration(unit.otherMs, t),
          ...(unit.otherMs === null ? {} : { detail: share(unit.otherMs) }),
        },
      ]
    case 'quality':
      return [
        {
          key: 'outcome',
          label: t('observation.unit.tile.outcome'),
          value: t(`observation.status.${unit.status}`),
          status: true,
        },
        {
          key: 'firstPass',
          label: t('observation.unit.facts.firstPass'),
          value:
            unit.firstPass === null
              ? DASH
              : t(
                  unit.firstPass ? 'observation.records.units.yes' : 'observation.records.units.no',
                ),
          detail: t('observation.metric.firstPassRate.detail'),
        },
        metric('wasteRunShare'),
        {
          key: 'judged',
          label: t('observation.breakdown.col.reviewRounds'),
          value: count(judged, language),
          detail: t('observation.unit.tile.judgedDetail', { rejected: count(rejected, language) }),
        },
      ]
    case 'human':
      return [
        {
          key: 'interventions',
          label: t('observation.unit.tile.interventions'),
          value: count(unit.interventions, language),
          ...(totals.interventions === null
            ? {}
            : {
                detail: t('observation.unit.tile.interventionsDetail', {
                  gates: count(totals.interventions.gates, language),
                  retries: count(totals.interventions.manualRetries, language),
                  operations: count(totals.interventions.operations, language),
                }),
              }),
        },
        { ...tiles.wait(), go: undefined },
        {
          key: 'waitingNow',
          label: t('observation.unit.tile.waitingNow'),
          value: count(open.length, language),
          ...(longest !== null
            ? { detail: t('observation.live.longest', { duration: duration(longest, t) }) }
            : unit.waiting
              ? { detail: t('observation.status.waiting') }
              : {}),
        },
      ]
    case 'stability':
      return [
        {
          key: 'failedRuns',
          label: metricLabel('failedRuns', t, wording),
          value: count(totals.runs.failed, language),
          detail: `${metricLabel('runFailureRate', t, wording)} ${metricText(
            'runFailureRate',
            observationMetricValue(totals, 'runFailureRate'),
            t,
          )}`,
        },
        {
          key: 'retries',
          label: metricLabel('retries', t, wording),
          value: count(totals.runs.retries, language),
          detail: metricDetail('retries', t, wording),
        },
        {
          key: 'manual',
          label: t('observation.unit.tile.manualRecoveries'),
          value: count(unit.manualRetries + (totals.stability?.repairs ?? 0), language),
          detail: `${t('observation.unit.stability.manualRetries')} ${count(
            unit.manualRetries,
            language,
          )} · ${t('observation.unit.stability.repairs')} ${count(
            totals.stability?.repairs ?? 0,
            language,
          )}`,
        },
        {
          key: 'alerts',
          label: t('observation.unit.alerts.title'),
          value: count(detail.alerts.length, language),
          detail: t('observation.unit.tile.alertsOpen', { count: unresolved }),
        },
      ]
    case 'records':
      return []
  }
}
