// RFC-630 proposal §5.2 item 2 / §5.3 — the split chart of an aspect ("…由什么组成"), drawn from
// one set of measures: how the units ended (overview), what the tokens were spent on (cost), where
// the time went (time), how the ended ones finished (quality), which human gates the waiting went
// to (human), the main failure codes (stability); at part grain the tokens or the run time of the
// part by cause. One digital employee splits its outcomes and its delivery time its own way.
//
// Every part's value is in the legend next to the bar and the cause split carries a table, so
// nothing depends on seeing the colours. Which split an aspect has is `aspectSpec.ts`'s business.
import type { ReactElement, ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  observationTokenTotal,
  type ObservationAspect,
  type ObservationCapabilityDetail,
  type ObservationGrain,
  type ObservationMeasures,
  type ObservationType,
  type ProcessCauseGroup,
  type ProcessEmployeeSummary,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import {
  SegmentedBar,
  SegmentedBarLegend,
  type SegmentedBarPart,
  type VizFill,
} from '@/components/SegmentedBar'
import { TableViewport } from '@/components/TableViewport'
import { aspectSplits, type SplitKind } from './aspectSpec'
import {
  count,
  duration,
  percent,
  pricedCost,
  scopeWords,
  systemWorkLabel,
  timeParts,
  tokens,
  type Translate,
} from './observationFormat'
import { causeName, stageName } from './observationNames'

/** Colour follows the cause, never its rank, so a cause is the same colour on every chart. */
export const OBSERVATION_CAUSE_FILL: Readonly<Record<ProcessCauseGroup, VizFill>> = {
  first: 'cat-1',
  'review-rework': 'cat-2',
  'clarify-rerun': 'cat-3',
  'auto-retry': 'cat-4',
  // Reruns nobody asked for by name are usually a sliver: the muted fill.
  'other-rerun': 'other',
  system: 'cat-5',
}

function SplitCard(props: {
  title: string
  subtitle?: string
  parts: readonly SegmentedBarPart[]
  empty: string
  children?: ReactNode
  testid: string
}): ReactElement {
  const total = props.parts.reduce((sum, part) => sum + Math.max(0, part.amount), 0)
  return (
    <Card
      title={props.title}
      header={
        props.subtitle === undefined ? undefined : (
          <p className="muted observation-agg__note">{props.subtitle}</p>
        )
      }
      data-testid={props.testid}
    >
      {total <= 0 ? (
        <EmptyState size="compact" title={props.empty} />
      ) : (
        <div className="stack--sm">
          <SegmentedBar parts={props.parts} label={props.title} />
          <SegmentedBarLegend parts={props.parts} />
          {props.children}
        </div>
      )}
    </Card>
  )
}

/** Tokens by why the execution ran, with what they cost. */
export function causeTokenParts(
  measures: ObservationMeasures,
  t: Translate,
  unpriced: boolean,
): SegmentedBarPart[] {
  return measures.causes.map((slice) => ({
    key: slice.cause,
    label: causeName(slice.cause, t),
    amount: slice.tokens,
    // A slice with no tokens cost nothing; one with tokens and no price is unpriced.
    valueText: `${tokens(slice.tokens)} · ${pricedCost(slice.costNano, unpriced && slice.tokens > 0, t)}`,
    fill: OBSERVATION_CAUSE_FILL[slice.cause],
  }))
}

/** What the two causes mean whose names do not say it, and where system work is set up. */
function CauseNotes({ measures }: { measures: ObservationMeasures }) {
  const { t } = useTranslation()
  const spent = (cause: ProcessCauseGroup) =>
    (measures.causes.find((slice) => slice.cause === cause)?.tokens ?? 0) > 0
  const other = spent('other-rerun')
  const system = spent('system')
  if (!other && !system) return null
  return (
    <div className="observation-agg__notes" data-testid="observation-cause-notes">
      {other ? (
        <p className="muted observation-agg__note">{t('observation.cause.note.otherRerun')}</p>
      ) : null}
      {system ? (
        <>
          <p className="muted observation-agg__note">
            {t('observation.cause.note.system', {
              kinds: measures.system
                .map((slice) => `${systemWorkLabel(slice.kind, t)} ${tokens(slice.tokens)}`)
                .join(t('observation.page.listSeparator')),
            })}
          </p>
          <p className="muted observation-agg__note">
            {t('observation.systemWork.tune')}{' '}
            <Link to="/settings" search={{ tab: 'systemAgents' }} className="link">
              {t('observation.systemWork.settingsLink')}
            </Link>
          </p>
        </>
      ) : null}
    </div>
  )
}

/** The cause split as a table, with the system-work kinds as rows of their own under it. */
function CauseTable({ measures, unpriced }: { measures: ObservationMeasures; unpriced: boolean }) {
  const { t } = useTranslation()
  const label = t('observation.split.cost.tableLabel')
  const total = observationTokenTotal(measures.tokens)
  const share = (value: number) => percent(total > 0 ? value / total : null)
  return (
    <details className="viz-table-toggle">
      <summary>{t('observation.split.showTable')}</summary>
      <TableViewport label={label} minWidth="sm">
        <table className="data-table data-table--compact" aria-label={label}>
          <thead>
            <tr>
              <th scope="col">{t('observation.split.cost.col.cause')}</th>
              <th scope="col" className="viz-num">
                {t('observation.split.cost.col.tokens')}
              </th>
              <th scope="col" className="viz-num">
                {t('observation.split.cost.col.cost')}
              </th>
              <th scope="col" className="viz-num">
                {t('observation.split.cost.col.share')}
              </th>
            </tr>
          </thead>
          <tbody>
            {measures.causes.flatMap((slice) => [
              <tr key={slice.cause}>
                <th scope="row">{causeName(slice.cause, t)}</th>
                <td className="viz-num">{tokens(slice.tokens)}</td>
                <td className="viz-num">
                  {pricedCost(slice.costNano, unpriced && slice.tokens > 0, t)}
                </td>
                <td className="viz-num">{share(slice.tokens)}</td>
              </tr>,
              ...(slice.cause === 'system'
                ? measures.system.map((work) => (
                    <tr key={`system:${work.kind}`}>
                      <th scope="row" className="observation-agg__indent">
                        {systemWorkLabel(work.kind, t)}
                      </th>
                      <td className="viz-num">{tokens(work.tokens)}</td>
                      <td className="viz-num">
                        {pricedCost(work.costNano, unpriced && work.tokens > 0, t)}
                      </td>
                      <td className="viz-num">{share(work.tokens)}</td>
                    </tr>
                  ))
                : []),
            ])}
          </tbody>
        </table>
      </TableViewport>
    </details>
  )
}

function cycleParts(
  detail: ProcessEmployeeSummary,
  t: Translate,
  language: string,
): { parts: SegmentedBarPart[]; empty: string } {
  const cycle = detail.cycle
  if (cycle === null) return { parts: [], empty: t('observation.split.cycle.empty') }
  if (
    cycle.beforeBoundaryMs === null ||
    cycle.afterBoundaryMs === null ||
    cycle.boundaryKey === null
  )
    return { parts: [], empty: t('observation.split.cycle.noBoundary') }
  const item = detail.workItems.find((row) => row.key === cycle.boundaryKey)
  const boundary =
    item === undefined
      ? cycle.boundaryKey
      : stageName({ key: item.key, label: item.label, kind: item.kind }, t, language)
  return {
    parts: [
      {
        key: 'before',
        label: t('observation.split.cycle.before', { boundary }),
        amount: cycle.beforeBoundaryMs,
        valueText: duration(cycle.beforeBoundaryMs, t),
        fill: 'cat-1',
      },
      {
        key: 'after',
        label: t('observation.split.cycle.after', { boundary }),
        amount: cycle.afterBoundaryMs,
        valueText: duration(cycle.afterBoundaryMs, t),
        fill: 'cat-2',
      },
    ],
    empty: '',
  }
}

export function ObservationSplit(props: {
  aspect: ObservationAspect
  measures: ObservationMeasures
  grain: ObservationGrain
  runsAre: 'executions' | 'calls'
  type: ObservationType | null
  /** One capability: the type's own summary (a digital employee splits outcomes and delivery time its own way). */
  detail: ObservationCapabilityDetail | null
}): ReactElement | null {
  const { t, i18n } = useTranslation()
  const { measures } = props
  const language = i18n.language
  const employee = props.detail?.kind === 'digital-employee' ? props.detail : null
  const kinds = aspectSplits({
    aspect: props.aspect,
    grain: props.grain,
    employee: employee !== null,
  })
  if (kinds.length === 0) return null
  const { noun } = scopeWords(props.type, t)
  const number = (value: number) => count(value, language)
  const unpriced = measures.unpricedCalls > 0
  const empty = t('observation.split.empty')

  const time = measures.time
  const timeSplit = () =>
    time === null
      ? []
      : timeParts({ autoMs: time.autoMs, waits: time.waits, otherMs: time.otherMs }, t)
  const timeSubtitle =
    time === null
      ? undefined
      : t('observation.split.time.subtitle', {
          count: time.sample,
          noun,
          lead: duration(time.leadMs, t),
        })

  const render = (kind: SplitKind): ReactNode => {
    switch (kind) {
      case 'outcomes': {
        const statuses = measures.statuses
        const fills = {
          succeeded: 'good',
          failed: 'crit',
          canceled: 'other',
          interrupted: 'warn',
          active: 'cat-1',
        } as const
        return (
          <SplitCard
            key={kind}
            testid="observation-split-outcomes"
            title={t('observation.split.overview.title')}
            subtitle={t('observation.split.overview.subtitle', { count: measures.units, noun })}
            parts={
              statuses === null
                ? []
                : (Object.keys(fills) as (keyof typeof fills)[]).map((status) => ({
                    key: status,
                    label: t(`observation.status.${status}`),
                    amount: statuses[status],
                    valueText: number(statuses[status]),
                    fill: fills[status],
                  }))
            }
            empty={empty}
          />
        )
      }
      case 'ended': {
        const statuses = measures.statuses
        const passed = measures.firstPass?.passed ?? 0
        const succeeded = statuses?.succeeded ?? 0
        const ended =
          statuses === null ? 0 : statuses.succeeded + statuses.failed + statuses.canceled
        const rows = [
          ['firstPass', passed, 'good'],
          ['reworked', Math.max(0, succeeded - passed), 'cat-4'],
          ['failed', statuses?.failed ?? 0, 'crit'],
          ['canceled', statuses?.canceled ?? 0, 'other'],
        ] as const
        return (
          <SplitCard
            key={kind}
            testid="observation-split-ended"
            title={t('observation.split.quality.title')}
            subtitle={t('observation.split.quality.subtitle', { count: ended, noun })}
            parts={rows.map(([key, amount, fill]) => ({
              key,
              label: t(`observation.split.quality.${key}`),
              amount,
              valueText: number(amount),
              fill,
            }))}
            empty={empty}
          />
        )
      }
      case 'employeeOutcomes': {
        const outcomes = employee?.outcomes
        const rows = [
          ['merged', outcomes?.merged ?? 0, 'good'],
          ['noChange', outcomes?.noChange ?? 0, 'other'],
          ['otherFinished', outcomes?.otherFinished ?? 0, 'warn'],
          ['failed', outcomes?.failed ?? 0, 'crit'],
        ] as const
        return (
          <SplitCard
            key={kind}
            testid="observation-split-employee-outcomes"
            title={t('observation.split.outcome.title')}
            subtitle={t('observation.split.outcome.subtitle', {
              count: rows.reduce((sum, [, amount]) => sum + amount, 0),
            })}
            parts={rows.map(([key, amount, fill]) => ({
              key,
              label: t(`observation.split.outcome.${key}`),
              amount,
              valueText: number(amount),
              fill,
            }))}
            empty={empty}
          />
        )
      }
      case 'causes':
        return (
          <SplitCard
            key={kind}
            testid="observation-split-causes"
            title={t('observation.split.cost.title')}
            subtitle={t('observation.split.cost.subtitle', {
              tokens: tokens(observationTokenTotal(measures.tokens)),
              cost: pricedCost(measures.costNano, unpriced, t),
            })}
            parts={causeTokenParts(measures, t, unpriced)}
            empty={empty}
          >
            <CauseNotes measures={measures} />
            <CauseTable measures={measures} unpriced={unpriced} />
          </SplitCard>
        )
      case 'time':
        return (
          <SplitCard
            key={kind}
            testid="observation-split-time"
            title={t('observation.split.time.title')}
            {...(timeSubtitle === undefined ? {} : { subtitle: timeSubtitle })}
            parts={timeSplit()}
            empty={empty}
          />
        )
      case 'employeeCycle': {
        // One card: the delivery time split at the first duty region, then where the time went.
        const cycle = employee === null ? null : cycleParts(employee, t, language)
        const timeBar = timeSplit()
        return (
          <Card
            key={kind}
            title={t('observation.split.cycle.title')}
            header={
              employee?.cycle == null ? undefined : (
                <p className="muted observation-agg__note">
                  {t('observation.split.cycle.subtitle', {
                    count: employee.cycle.sampleUnits,
                    wait: duration(employee.cycle.waitMs, t),
                  })}
                </p>
              )
            }
            data-testid="observation-split-employee-cycle"
          >
            <div className="stack--sm">
              {cycle === null || cycle.parts.length === 0 ? (
                <EmptyState size="compact" title={cycle?.empty ?? empty} />
              ) : (
                <>
                  <SegmentedBar parts={cycle.parts} label={t('observation.split.cycle.title')} />
                  <SegmentedBarLegend parts={cycle.parts} />
                </>
              )}
              <p className="observation-agg__subhead">{t('observation.split.time.title')}</p>
              {timeSubtitle === undefined ? null : (
                <p className="muted observation-agg__note">{timeSubtitle}</p>
              )}
              {timeBar.reduce((sum, part) => sum + part.amount, 0) <= 0 ? (
                <EmptyState size="compact" title={empty} />
              ) : (
                <>
                  <SegmentedBar parts={timeBar} label={t('observation.split.time.title')} />
                  <SegmentedBarLegend parts={timeBar} />
                </>
              )}
            </div>
          </Card>
        )
      }
      case 'runTime':
        return (
          <SplitCard
            key={kind}
            testid="observation-split-run-time"
            title={t(
              props.runsAre === 'calls'
                ? 'observation.split.runTime.callTitle'
                : 'observation.split.runTime.title',
            )}
            subtitle={t('observation.split.runTime.subtitle', {
              total: duration(measures.runMs.total, t),
            })}
            parts={measures.causes.map((slice) => ({
              key: slice.cause,
              label: causeName(slice.cause, t),
              amount: slice.activeMs,
              valueText: duration(slice.activeMs, t),
              fill: OBSERVATION_CAUSE_FILL[slice.cause],
            }))}
            empty={empty}
          />
        )
      case 'gates': {
        // Whole runs: the waiting of succeeded units by kind (the same sums as the time split).
        // A part: the closed rounds of the gates that belong to it.
        const waits =
          props.grain === 'part'
            ? measures.gates.map((gate) => ({ kind: gate.kind, ms: gate.waitTotalMs }))
            : (time?.waits ?? [])
        const total = waits.reduce((sum, wait) => sum + wait.ms, 0)
        return (
          <SplitCard
            key={kind}
            testid="observation-split-gates"
            title={t('observation.split.human.title')}
            subtitle={
              props.grain === 'part'
                ? t('observation.split.human.subtitlePart', { wait: duration(total, t) })
                : t('observation.split.human.subtitle', { noun, wait: duration(total, t) })
            }
            parts={timeParts({ autoMs: null, waits, otherMs: 0 }, t).filter(
              (part) => part.amount > 0,
            )}
            empty={empty}
          />
        )
      }
      case 'failureCodes': {
        const label = t('observation.split.stability.title')
        return (
          <Card
            key={kind}
            title={label}
            header={
              <p className="muted observation-agg__note">
                {t('observation.split.stability.subtitle', { count: 10 })}
              </p>
            }
            data-testid="observation-split-failure-codes"
          >
            {measures.failureCodes.length === 0 ? (
              <EmptyState size="compact" title={empty} />
            ) : (
              <TableViewport label={label} minWidth="none">
                <table className="data-table data-table--compact" aria-label={label}>
                  <thead>
                    <tr>
                      <th scope="col">{t('observation.split.stability.code')}</th>
                      <th scope="col" className="viz-num">
                        {t('observation.split.stability.runs')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {measures.failureCodes.map((entry) => (
                      <tr key={entry.code}>
                        <th scope="row">
                          <code>{entry.code}</code>
                        </th>
                        <td className="viz-num">{number(entry.runs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableViewport>
            )}
          </Card>
        )
      }
    }
  }

  return <>{kinds.map(render)}</>
}
