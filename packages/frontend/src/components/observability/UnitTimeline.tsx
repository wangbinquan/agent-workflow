// RFC-630 proposal §5.4 "全过程" (design/RFC-630-observability-scope-aspect-navigation) — the
// whole course of one task or case on the shared time axis: one row per stage in definition
// order; a block per execution, filled by its cause, a failed one marked without colour, a
// running one open at its right end; waiting for a person hatched. A call node's row stands for
// the task it started: it links to that task's own scope, and the waiting inside the child is
// drawn on it. The ruler and the table show real dates and times; pointing at or focusing a
// block shows its cause, start and end, agent and models, tokens and cost — or the gate's kind,
// round and outcome.
import type { CSSProperties } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  PROCESS_CAUSE_GROUPS,
  type ObservationTimelineRun,
  type ObservationTimelineWait,
  type ObservationUnitDetail,
  type ObservationUnitRef,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import {
  ExecutionSwimlane,
  type ExecutionSwimlaneLegendItem,
  type ExecutionSwimlaneRow,
  type ExecutionSwimlaneSegment,
} from '@/components/ExecutionSwimlane'
import { CardNote } from './capabilityCardParts'
import { DASH, pricedCost, shortDateTime, tokens, type Translate } from './observationFormat'
import { causeName, dimensionName, gateName, stageName } from './observationNames'
import {
  observationLink,
  observationTimeAndPeriodOf,
  type ObservationSearch,
} from './observationSearch'
import { OBSERVATION_CAUSE_FILL as CAUSE_FILL } from './ObservationSplit'
import {
  unitTimelineNeedsSeconds,
  unitTimelineRows,
  unitTimelineSpan,
  type UnitTimelineRow,
} from './unitViewModel'

/** A gate outcome as people read it; an outcome the vocabulary does not know is shown as recorded. */
export function gateOutcomeName(outcome: string, t: Translate): string {
  return t(`observation.unit.gateOutcome.${outcome}`, { defaultValue: outcome })
}

function runSegment(
  run: ObservationTimelineRun,
  t: Translate,
  language: string,
): ExecutionSwimlaneSegment {
  const cause = causeName(run.cause, t)
  const from = shortDateTime(run.startedAt, language)
  const base =
    run.endedAt === null
      ? t('observation.unit.timeline.runOpen', { cause, from })
      : t('observation.unit.timeline.run', {
          cause,
          from,
          to: shortDateTime(run.endedAt, language),
        })
  const mark = run.failed
    ? run.failureCode === null
      ? t('observation.unit.timeline.failed')
      : t('observation.unit.timeline.failedCode', { code: run.failureCode })
    : run.interrupted
      ? t('observation.unit.timeline.interrupted')
      : null
  return {
    id: `run:${run.id}`,
    start: run.startedAt,
    end: run.endedAt,
    fill: CAUSE_FILL[run.cause],
    kind: 'run',
    failed: run.failed,
    open: run.endedAt === null,
    // The accessible name says "failed" itself: the mark on the block is not the only carrier.
    description: mark === null ? base : `${base} · ${mark}`,
    detail: [
      t('observation.unit.timeline.runDetail', {
        agent: run.agentName ?? DASH,
        models:
          run.models.length === 0 ? DASH : run.models.join(t('observation.page.listSeparator')),
        tokens: tokens(run.tokens),
        cost: pricedCost(run.costNano, run.unpriced, t),
      }),
    ],
  }
}

function waitSegment(
  wait: ObservationTimelineWait,
  key: string,
  t: Translate,
  language: string,
): ExecutionSwimlaneSegment {
  const gate = gateName(wait.kind, t)
  const from = shortDateTime(wait.startedAt, language)
  const base =
    wait.endedAt === null
      ? t('observation.unit.timeline.waitOpen', { gate, ordinal: wait.ordinal, from })
      : t('observation.unit.timeline.wait', {
          gate,
          ordinal: wait.ordinal,
          from,
          to: shortDateTime(wait.endedAt, language),
        })
  return {
    id: key,
    start: wait.startedAt,
    end: wait.endedAt,
    fill: 'wait',
    kind: 'wait',
    open: wait.endedAt === null,
    description: wait.inherited ? `${base} · ${t('observation.unit.timeline.inChild')}` : base,
    detail:
      wait.outcome === null
        ? []
        : [t('observation.unit.timeline.outcome', { outcome: gateOutcomeName(wait.outcome, t) })],
  }
}

/** The rows the shared swimlane draws, and the legend of the fills they use. */
export function unitSwimlane(
  rows: readonly UnitTimelineRow[],
  label: (row: UnitTimelineRow) => ExecutionSwimlaneRow['label'],
  t: Translate,
  language: string,
): { rows: ExecutionSwimlaneRow[]; legend: ExecutionSwimlaneLegendItem[] } {
  const causes = new Set(rows.flatMap((row) => row.runs.map((run) => run.cause)))
  const waits = rows.some((row) => row.waits.length > 0)
  const legend: ExecutionSwimlaneLegendItem[] = [
    ...PROCESS_CAUSE_GROUPS.filter((cause) => causes.has(cause)).map((cause) => ({
      key: cause,
      label: causeName(cause, t),
      fill: CAUSE_FILL[cause],
    })),
    ...(waits
      ? [{ key: 'wait', label: t('observation.unit.timeline.legend.wait'), fill: 'wait' as const }]
      : []),
  ]
  return {
    rows: rows.map((row) => ({
      id: row.stage.key,
      label: label(row),
      segments: [
        ...row.runs.map((run) => runSegment(run, t, language)),
        ...row.waits.map((wait, index) =>
          waitSegment(wait, `wait:${row.stage.key}:${index}`, t, language),
        ),
      ],
    })),
    legend,
  }
}

function ChildLinks(props: { units: readonly ObservationUnitRef[]; search: ObservationSearch }) {
  const { t } = useTranslation()
  const one = props.units.length === 1
  return (
    <span className="observation-unit__children">
      {props.units.map((child) => (
        <Link
          key={child.id}
          className="link"
          title={child.name}
          {...observationLink({
            type: child.type,
            unit: child.id,
            aspect: props.search.aspect,
            ...observationTimeAndPeriodOf(props.search),
          })}
        >
          {one
            ? t('observation.unit.timeline.child')
            : `${t('observation.unit.timeline.child')} · ${child.name}`}
        </Link>
      ))}
    </span>
  )
}

/** Under an "only" filter the server sends the rows of the part; they are drawn as they come. */
export function UnitTimeline(props: { detail: ObservationUnitDetail; search: ObservationSearch }) {
  const { t, i18n } = useTranslation()
  const { detail, search } = props
  const language = i18n.language
  const rows = unitTimelineRows(detail.timeline)
  const title = t('observation.unit.timeline.title')
  if (rows.length === 0)
    return (
      <Card title={title} data-testid="observation-unit-timeline">
        <EmptyState size="compact" title={t('observation.unit.timeline.empty')} />
      </Card>
    )
  const span = unitTimelineSpan(detail, rows)
  const seconds = unitTimelineNeedsSeconds(span)
  const lane = unitSwimlane(
    rows,
    (row) => (
      <span className="observation-unit__lane" style={{ '--depth': row.depth } as CSSProperties}>
        <span>{stageName(row.stage, t, language)}</span>
        {row.children.length > 0 ? <ChildLinks units={row.children} search={search} /> : null}
      </span>
    ),
    t,
    language,
  )
  return (
    <Card
      title={title}
      header={<CardNote>{t('observation.unit.timeline.hint')}</CardNote>}
      data-testid="observation-unit-timeline"
    >
      <ExecutionSwimlane
        label={title}
        rowHeading={dimensionName('stage', t, detail.unit.type)}
        timeHeading={t('observation.unit.timeline.axis')}
        from={span.from}
        to={span.to}
        rows={lane.rows}
        legend={lane.legend}
        formatTick={(time) => shortDateTime(time, language, { seconds })}
        testid="observation-unit-swimlane"
      />
    </Card>
  )
}
