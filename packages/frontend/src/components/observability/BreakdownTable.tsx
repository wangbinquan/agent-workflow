// RFC-630 proposal §5.2 item 4 / §5.3 — the "按…看" table: one row per value of a dimension, each
// with the same measures as the scope, so a column means the same thing as the tile of the same
// name. The columns come from `aspectSpec.ts` at the grain of the rows (rows of a dimension inside
// the run are about that part of each run); a capability type's own columns are appended by the
// caller.
//
// Rows are sortable by any number column (`SortHeaderCell`); at first they follow the aspect's main
// metric, largest first, and stages follow the definition as a tree. Beyond the row limit the
// server merged the rest into one "其余" row, so the rows still add up to the totals; the cost
// aspect has a totals row. A row the caller can lead somewhere is a real link in its name cell,
// and a click anywhere on the row follows it (`shouldRowNavigate`).
//
// The base of the totals row and of the shares follows what the rows count (`breakdownBase`):
// rows of agents, models and system work count calls while a whole run, a stage or a cause counts
// executions, so there the totals row's 次数 is the scope's calls and "占全部时长" divides by the
// rows' own summed time — none where a call is under two models and the times overlap. The rows
// of system work are a part of the scope (only system work): their totals row is their own sum.
import { useMemo, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  OBSERVATION_BREAKDOWN_ROWS,
  observationMetricValue,
  observationTokenTotal,
  type ObservationAspect,
  type ObservationBreakdown,
  type ObservationBreakdownRow,
  type ObservationGrain,
  type ObservationMeasures,
  type ObservationType,
  type ProcessIdentity,
} from '@agent-workflow/shared'
import { EmptyState } from '@/components/EmptyState'
import { OwnerLabel } from '@/components/OwnerLabel'
import { SortHeaderCell, type SortState } from '@/components/SortHeaderCell'
import { TableViewport } from '@/components/TableViewport'
import { shouldRowNavigate } from '@/lib/row-nav'
import {
  OBSERVATION_TOKEN_CLASSES,
  breakdownColumns,
  breakdownDefaultSort,
  breakdownHasTotals,
  breakdownRowGrain,
  breakdownRunsAre,
  breakdownWording,
  type BreakdownColumnId,
  type ObservationTokenClass,
} from './aspectSpec'
import {
  DASH,
  count,
  metricLabel,
  metricText,
  percent,
  runtimeLabel,
  tokens,
  type ObservationWording,
  type Translate,
} from './observationFormat'
import type { ObservationPageLink } from './observationLinks'
import {
  breakdownRowName,
  dimensionName,
  stageTree,
  typeName,
  type ObservationNaming,
} from './observationNames'

export interface BreakdownExtraColumn {
  readonly key: string
  readonly label: string
  /** What the column means, shown as the description of its header. */
  readonly hint?: string
  readonly numeric?: boolean
  readonly cell: (row: ObservationBreakdownRow) => ReactNode
}

export interface BreakdownContext {
  /** Grain of the scope the table sits in; rows of a part dimension are always part grain. */
  readonly grain: ObservationGrain
  readonly runsAre: 'executions' | 'calls'
  readonly totals: ObservationMeasures
  readonly identities: readonly ProcessIdentity[]
  /** The scope's type, for names and type-specific wording; null above the type level. */
  readonly type: ObservationType | null
}

const ratio = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null)

const isTokenClass = (column: BreakdownColumnId): column is ObservationTokenClass =>
  (OBSERVATION_TOKEN_CLASSES as readonly string[]).includes(column)

/** What the shares of a table divide by, and what its totals row shows. */
export interface BreakdownBase {
  /** The scope's totals: what a cost share is of. */
  readonly totals: ObservationMeasures
  /** What "占全部时长" divides by; null where the rows' times overlap and no share is right. */
  readonly runMs: number | null
  /** The measures of the totals row, on the rows' own base. */
  readonly row: ObservationMeasures
}

/** Adds up what the totals row of the cost aspect shows: counts, tokens and cost. */
function summed(
  parts: readonly ObservationMeasures[],
  like: ObservationMeasures,
): ObservationMeasures {
  const add = (pick: (measures: ObservationMeasures) => number) =>
    parts.reduce((sum, part) => sum + pick(part), 0)
  return {
    ...like,
    tokens: {
      input: add((part) => part.tokens.input),
      cacheRead: add((part) => part.tokens.cacheRead),
      cacheWrite: add((part) => part.tokens.cacheWrite),
      output: add((part) => part.tokens.output),
    },
    costNano: add((part) => part.costNano),
    calls: add((part) => part.calls),
    unpricedCalls: add((part) => part.unpricedCalls),
    incompleteCalls: add((part) => part.incompleteCalls),
    runs: { ...like.runs, count: add((part) => part.runs.count) },
    runMs: { ...like.runMs, total: add((part) => part.runMs.total) },
  }
}

/**
 * The base of a breakdown's shares and totals row (proposal §5.2 item 4, §5.3 "运行里的一部分"):
 *
 *   · rows that count calls (agents, models, system work) in a scope whose totals count
 *     executions: the totals row's 次数 is the scope's calls; "占全部时长" divides by the rows'
 *     own summed time (with the "其余" row), and by nothing where a call that used two models is
 *     under both (`countsAdditive` false: the table says those columns do not add up);
 *   · rows of system work are a part of the scope, only its system work: their totals row is
 *     their own sum, so it says what they add up to;
 *   · otherwise the scope's totals, as the rows count what the scope counts (a wrapper stage is
 *     the subtotal of the stages inside it, so a sum of rows would count them twice).
 */
export function breakdownBase(
  breakdown: Pick<ObservationBreakdown, 'dimension' | 'rows' | 'rest' | 'countsAdditive'>,
  scope: { readonly runsAre: 'executions' | 'calls'; readonly totals: ObservationMeasures },
): BreakdownBase {
  const { totals } = scope
  const parts = [
    ...breakdown.rows.map((row) => row.measures),
    ...(breakdown.rest === null ? [] : [breakdown.rest.measures]),
  ]
  if (breakdown.dimension === 'system') {
    const row = summed(parts, totals)
    return { totals, runMs: row.runMs.total, row }
  }
  const callsOverExecutions =
    breakdownRunsAre(breakdown.dimension, scope.runsAre) === 'calls' &&
    scope.runsAre === 'executions'
  if (!callsOverExecutions) return { totals, runMs: totals.runMs.total, row: totals }
  return {
    totals,
    runMs: breakdown.countsAdditive ? summed(parts, totals).runMs.total : null,
    row: { ...totals, runs: { ...totals.runs, count: totals.calls } },
  }
}

/** The number a column shows for a set of measures; what the column is sorted by. */
export function breakdownColumnValue(
  column: BreakdownColumnId,
  measures: ObservationMeasures,
  base: BreakdownBase,
): number | null {
  if (isTokenClass(column)) return measures.tokens[column]
  const { totals } = base
  switch (column) {
    case 'costShare':
      // With unpriced calls in the scope a cost share would understate them: share of tokens.
      return totals.unpricedCalls > 0
        ? ratio(observationTokenTotal(measures.tokens), observationTokenTotal(totals.tokens))
        : ratio(measures.costNano, totals.costNano)
    case 'runShare':
      return base.runMs === null ? null : ratio(measures.runMs.total, base.runMs)
    case 'failureCodes':
      return measures.failureCodes[0]?.runs ?? null
    case 'reviewRounds':
      return measures.gates.reduce((sum, gate) => sum + gate.judged, 0)
    default:
      return observationMetricValue(measures, column)
  }
}

export function breakdownColumnLabel(
  column: BreakdownColumnId,
  t: Translate,
  wording: ObservationWording,
): string {
  if (isTokenClass(column)) return t(`observation.tokens.${column}`)
  switch (column) {
    case 'costShare':
      return t('observation.breakdown.col.costShare')
    case 'runShare':
      return t('observation.breakdown.col.runShare')
    case 'failureCodes':
      return t('observation.breakdown.col.failureCodes')
    case 'reviewRounds':
      return t('observation.breakdown.col.reviewRounds')
    default:
      return metricLabel(column, t, wording)
  }
}

function columnText(
  column: BreakdownColumnId,
  measures: ObservationMeasures,
  base: BreakdownBase,
  t: Translate,
  language: string,
): string {
  const value = breakdownColumnValue(column, measures, base)
  if (isTokenClass(column)) return tokens(value)
  switch (column) {
    case 'costShare':
    case 'runShare':
      return percent(value)
    case 'failureCodes':
      return measures.failureCodes.length === 0
        ? DASH
        : measures.failureCodes
            .slice(0, 3)
            .map((entry) =>
              t('observation.breakdown.failureCode', {
                code: entry.code,
                count: count(entry.runs, language),
              }),
            )
            .join(t('observation.page.listSeparator'))
    case 'reviewRounds':
      return count(value, language)
    default:
      return metricText(column, value, t, { unpriced: measures.unpricedCalls > 0, language })
  }
}

/** Keys of a row that are not values of the dimension: platform calls, and "not recorded". */
const PLATFORM_ROW = 'platform'
const NO_KEY = '-'

interface ShownRow {
  readonly row: ObservationBreakdownRow
  readonly depth: number
}

export function BreakdownTable(props: {
  breakdown: ObservationBreakdown
  aspect: ObservationAspect
  context: BreakdownContext
  /** Appended after the aspect's own columns. */
  extraColumns?: readonly BreakdownExtraColumn[]
  /** Where a row leads; absent, or null for a row, means the row is not a link. */
  linkOf?: (row: ObservationBreakdownRow) => ObservationPageLink | null
  testid?: string
}): ReactElement {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { breakdown, aspect, context } = props
  const language = i18n.language
  const dimension = breakdown.dimension
  const grain = breakdownRowGrain(dimension, context.grain)
  const wording = breakdownWording(dimension, context)
  const columns = breakdownColumns(aspect, grain)
  const extras = props.extraColumns ?? []
  const naming: ObservationNaming = {
    t,
    language,
    identities: context.identities,
    type: context.type,
  }
  const first = breakdownDefaultSort(aspect, dimension, context.grain)
  const initial: SortState | null = first === null ? null : { key: first, direction: 'desc' }
  // A header click holds for this dimension on this aspect; another one starts at its own default.
  const sortFor = `${aspect}:${dimension}`
  const [held, setHeld] = useState<{ readonly of: string; readonly sort: SortState | null }>({
    of: sortFor,
    sort: initial,
  })
  const sort = held.of === sortFor ? held.sort : initial
  const setSort = (next: SortState) => setHeld({ of: sortFor, sort: next })
  const base = useMemo(
    () => breakdownBase(breakdown, { runsAre: context.runsAre, totals: context.totals }),
    [breakdown, context.runsAre, context.totals],
  )

  const shown = useMemo<ShownRow[]>(() => {
    if (sort === null) {
      if (dimension !== 'stage') return breakdown.rows.map((row) => ({ row, depth: 0 }))
      // Stages keep the definition's order, a wrapper directly before what runs inside it.
      const ordered = [...breakdown.rows].sort(
        (a, b) => (a.stage?.order ?? 0) - (b.stage?.order ?? 0),
      )
      return stageTree(
        ordered.map((row) => ({ key: row.key, parentKey: row.stage?.parentKey ?? null, row })),
      ).map((entry) => ({ row: entry.stage.row, depth: entry.depth }))
    }
    const column = sort.key as BreakdownColumnId
    const sign = sort.direction === 'asc' ? 1 : -1
    return [...breakdown.rows]
      .map((row) => ({ row, value: breakdownColumnValue(column, row.measures, base) }))
      .sort((a, b) => {
        // No sample sorts last either way.
        if (a.value === null) return b.value === null ? 0 : 1
        if (b.value === null) return -1
        return (a.value - b.value) * sign
      })
      .map((entry) => ({ row: entry.row, depth: 0 }))
  }, [breakdown.rows, base, dimension, sort])

  const title = t('observation.breakdown.title', {
    dimension: dimensionName(dimension, t, context.type),
  })

  if (breakdown.rows.length === 0 && breakdown.rest === null)
    return (
      <EmptyState
        size="compact"
        title={t('observation.breakdown.empty')}
        data-testid={props.testid === undefined ? undefined : `${props.testid}-empty`}
      />
    )

  const rowName = (row: ObservationBreakdownRow): ReactNode => {
    if ((dimension === 'origin' || dimension === 'owner') && row.key === PLATFORM_ROW)
      return t('observation.breakdown.platformRow')
    if ((dimension === 'owner' || dimension === 'version') && row.key === NO_KEY)
      return t('observation.breakdown.noKey')
    if (dimension === 'owner') {
      const userId = row.userId ?? row.key
      return (
        <OwnerLabel
          ownerUserId={userId}
          owner={context.identities.find((identity) => identity.id === userId) ?? null}
        />
      )
    }
    return breakdownRowName(dimension, row, naming)
  }

  const subLine = (row: ObservationBreakdownRow): string | null => {
    if (dimension === 'capability')
      return context.type === null && row.capability !== undefined
        ? typeName(row.capability.type, t)
        : null
    if (dimension === 'model' && row.model !== undefined)
      return runtimeLabel(
        {
          runtimeId: row.model.runtimeKey,
          runtimeName: row.model.runtimeName,
          protocol: row.model.protocol,
        },
        t,
      )
    return row.sub
  }

  const numberCells = (
    measures: ObservationMeasures,
    baseline: ObservationBreakdownRow['baseline'],
  ) =>
    columns.map((column) => {
      let text = columnText(column, measures, base, t, language)
      // Stage rows under a comparison carry the baseline of their run time and tokens.
      if (baseline != null && (column === 'runMsP50' || column === 'tokens')) {
        const before = column === 'runMsP50' ? baseline.runMsP50 : baseline.tokens
        if (before !== null)
          text = t('observation.breakdown.baseline', {
            value: text,
            baseline: metricText(column, before, t, { language }),
          })
      }
      return (
        <td key={column} className="viz-num">
          {text}
        </td>
      )
    })

  const header = (column: BreakdownColumnId) => {
    const label = breakdownColumnLabel(column, t, wording)
    if (column === 'failureCodes')
      return (
        <th key={column} scope="col">
          {label}
        </th>
      )
    return (
      <SortHeaderCell
        key={column}
        label={label}
        sortKey={column}
        sort={sort}
        onSort={setSort}
        numeric
      />
    )
  }

  const totals = breakdownHasTotals(aspect)
  const priceNote = columns.includes('costShare') && context.totals.unpricedCalls > 0

  return (
    <div className="stack--sm" data-testid={props.testid}>
      <TableViewport label={title} minWidth="lg">
        <table className="data-table data-table--compact" aria-label={title}>
          <thead>
            <tr>
              <th scope="col">{t('observation.breakdown.col.name')}</th>
              {columns.map(header)}
              {extras.map((extra) => (
                <th
                  key={extra.key}
                  scope="col"
                  className={extra.numeric === true ? 'viz-num' : undefined}
                  title={extra.hint}
                >
                  {extra.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ row, depth }) => {
              const link = props.linkOf?.(row) ?? null
              const sub = subLine(row)
              const name = rowName(row)
              const unpricedModel =
                dimension === 'model' &&
                row.model !== undefined &&
                row.model.model !== '' &&
                row.measures.unpricedCalls > 0
              return (
                <tr
                  key={row.key}
                  data-row={row.key}
                  className={link === null ? undefined : 'data-table__row'}
                  onClick={
                    link === null
                      ? undefined
                      : (event) => {
                          if (shouldRowNavigate(event)) void navigate(link)
                        }
                  }
                >
                  <th
                    scope="row"
                    className={
                      depth === 0
                        ? 'observation-agg__name'
                        : 'observation-agg__name observation-agg__indent'
                    }
                    style={depth === 0 ? undefined : ({ '--depth': depth } as CSSProperties)}
                  >
                    {link === null ? (
                      name
                    ) : (
                      <Link className="data-table__link" to={link.to} search={link.search}>
                        {name}
                      </Link>
                    )}
                    {row.stage?.removed === true ? (
                      <span className="muted"> {t('observation.stages.removed')}</span>
                    ) : null}
                    {sub === null ? null : <span className="observation-agg__sub">{sub}</span>}
                    {unpricedModel ? (
                      <Link
                        to="/settings"
                        search={{ tab: 'runtime' }}
                        hash="token-cost"
                        className="btn btn--xs observation-agg__price"
                      >
                        {t('observation.breakdown.configurePrice')}
                      </Link>
                    ) : null}
                  </th>
                  {numberCells(row.measures, row.baseline)}
                  {extras.map((extra) => (
                    <td key={extra.key} className={extra.numeric === true ? 'viz-num' : undefined}>
                      {extra.cell(row)}
                    </td>
                  ))}
                </tr>
              )
            })}
          </tbody>
          {breakdown.rest !== null || totals ? (
            <tfoot>
              {breakdown.rest === null ? null : (
                <tr className="observation-agg__rest" data-row="rest">
                  <th scope="row">
                    {t('observation.breakdown.rest', { count: breakdown.rest.rows })}
                  </th>
                  {numberCells(breakdown.rest.measures, null)}
                  {extras.map((extra) => (
                    <td key={extra.key} />
                  ))}
                </tr>
              )}
              {totals ? (
                <tr className="observation-agg__total" data-row="total">
                  <th scope="row">{t('observation.breakdown.total')}</th>
                  {numberCells(base.row, null)}
                  {extras.map((extra) => (
                    <td key={extra.key} />
                  ))}
                </tr>
              ) : null}
            </tfoot>
          ) : null}
        </table>
      </TableViewport>
      {!breakdown.countsAdditive ? (
        <p className="muted observation-agg__note">
          {t('observation.breakdown.countsNotAdditive')}
        </p>
      ) : null}
      {breakdown.rest !== null ? (
        <p className="muted observation-agg__note">
          {t('observation.breakdown.truncated', { limit: OBSERVATION_BREAKDOWN_ROWS })}
        </p>
      ) : null}
      {priceNote ? (
        <p className="muted observation-agg__note">
          {t('observation.breakdown.costShareByTokens')}
        </p>
      ) : null}
    </div>
  )
}
