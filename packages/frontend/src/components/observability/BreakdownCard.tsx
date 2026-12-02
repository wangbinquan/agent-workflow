// RFC-630 proposal §4.3 / §5.2 item 4 — the "按…看" card of an aspect: a picker among the
// dimensions this scope offers (`breakdownChoices`, kept in `search.by`) and the table of the chosen
// one. "By unit" (the cost aspect) reads the 50 most expensive units from the unit list, and the
// human aspect's two gate dimensions read the gate measures.
//
// RFC-633 §8.4: the summary carries the dimension this card shows (`observationLazyBreakdowns`
// asks for the same one, `shownBreakdown`) with stage and cause, and every row of it — none is
// merged away, the table sorts them all. Picking another dimension asks the server for it; until
// it arrives the card says it is loading, over the numbers of a moment ago.
//
// Clicking a row (proposal §4.3): type, capability and unit rows move the scope and keep the "only"
// filter; rows of the other dimensions set the "only" filter while none is active, and are not
// links while one is (they then show both conditions at once); gate kinds and handlers never are.
// An archived task or case leads nowhere: only its statistics are kept.
import { useState, type ReactElement } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  OBSERVATION_UNIT_TOP,
  observationLevel,
  observationTokenTotal,
  type ObservationAspect,
  type ObservationBreakdownRow,
  type ObservationBy,
  type ObservationGateMeasure,
  type ObservationMeasures,
  type ObservationOnlyKind,
  type ObservationSummary,
  type ObservationType,
  type ObservationUnitRow,
  type ObservationViewerScope,
  type ProcessIdentity,
  type ProcessPersonRow,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { OwnerLabel } from '@/components/OwnerLabel'
import { Select } from '@/components/Select'
import { SortHeaderCell, type SortState } from '@/components/SortHeaderCell'
import { TableViewport } from '@/components/TableViewport'
import { shouldRowNavigate } from '@/lib/row-nav'
import {
  GATE_KIND_COLUMNS,
  HANDLER_COLUMNS,
  aspectWording,
  shownBreakdown,
  type HandlerColumn,
} from './aspectSpec'
import { BreakdownTable, type BreakdownContext, type BreakdownExtraColumn } from './BreakdownTable'
import { CapabilityName } from './CapabilityName'
import { ObservationQueryError } from './ObservationCoverage'
import type { ObservationUnitsArgs } from './observationClient'
import {
  count,
  duration,
  metricLabel,
  metricText,
  percent,
  pricedCost,
  tokens,
} from './observationFormat'
import {
  onlySearch,
  pageLink,
  positionSearch,
  unitPosition,
  withFields,
  type ObservationPageLink,
} from './observationLinks'
import { dimensionName, gateName, onlyFilterText } from './observationNames'
import { useObservationUnits } from './observationQueries'
import {
  breakdownChoices,
  observationOnlyOf,
  observationPositionOf,
  rowDrillable,
  withAspect,
  type ObservationSearch,
} from './observationSearch'
import { capabilityTypeColumns, stageTypeColumns } from './typeColumns'
import { ArchivedMark } from './ArchivedMark'

const ratio = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null)

/** Keys of a row that are not values of the dimension: platform calls, and "not recorded". */
const PLATFORM_ROW = 'platform'
const NO_KEY = '-'

/** Where a breakdown row leads under proposal §4.3, or null when it is not a link. */
export function breakdownRowLink(
  by: ObservationBy,
  row: ObservationBreakdownRow,
  search: ObservationSearch,
  viewerScope: ObservationViewerScope,
): ObservationPageLink | null {
  const only = observationOnlyOf(search)
  if (!rowDrillable(by, only)) return null
  switch (by) {
    case 'type':
      return pageLink(
        positionSearch(
          search,
          { type: row.key as ObservationType, capability: null, unit: null },
          viewerScope,
        ),
      )
    case 'capability':
      return row.capability === undefined
        ? null
        : pageLink(
            positionSearch(
              search,
              { type: row.capability.type, capability: row.capability.id, unit: null },
              viewerScope,
            ),
          )
    case 'unit':
    case 'gate':
    case 'handler':
      return null
    default:
      if (!row.drill) return null
      if ((by === 'origin' || by === 'owner') && row.key === PLATFORM_ROW) return null
      if ((by === 'owner' || by === 'version') && row.key === NO_KEY) return null
      return pageLink(
        onlySearch(search, { kind: by as ObservationOnlyKind, key: row.key }, viewerScope),
      )
  }
}

/** Sorts a small table by one numeric column; no sample sorts last. */
function sortRows<T>(
  rows: readonly T[],
  sort: SortState | null,
  value: (row: T, key: string) => number | null,
): T[] {
  if (sort === null) return [...rows]
  const sign = sort.direction === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const left = value(a, sort.key)
    const right = value(b, sort.key)
    if (left === null) return right === null ? 0 : 1
    if (right === null) return -1
    return (left - right) * sign
  })
}

function gateValue(gate: ObservationGateMeasure, column: string): number | null {
  switch (column) {
    case 'gateRounds':
      return gate.rounds
    case 'gateWaitP50':
      return gate.waitMs.p50
    case 'gateWaitP90':
      return gate.waitMs.p90
    case 'gateWaitTotal':
      return gate.waitTotalMs
    case 'gateRejectRate':
      return ratio(gate.rejected, gate.judged)
    default:
      return null
  }
}

/** The human aspect "按人工门的种类": one row per kind of human gate that occurred. */
function GateKindTable(props: {
  totals: ObservationMeasures
  type: ObservationType | null
  runsAre: 'executions' | 'calls'
}) {
  const { t, i18n } = useTranslation()
  const [sort, setSort] = useState<SortState | null>({ key: 'gateWaitTotal', direction: 'desc' })
  const rows = props.totals.gates.filter((gate) => gate.rounds > 0 || gate.waitTotalMs > 0)
  const wording = aspectWording({ type: props.type, runsAre: props.runsAre, grain: 'unit' })
  const title = t('observation.breakdown.title', { dimension: t('observation.dimension.gate') })
  if (rows.length === 0) return <EmptyState size="compact" title={t('observation.gates.empty')} />
  return (
    <TableViewport label={title} minWidth="md">
      <table className="data-table data-table--compact" aria-label={title}>
        <thead>
          <tr>
            <th scope="col">{t('observation.dimension.gate')}</th>
            {GATE_KIND_COLUMNS.map((column) => (
              <SortHeaderCell
                key={column}
                label={metricLabel(column, t, wording)}
                sortKey={column}
                sort={sort}
                onSort={setSort}
                numeric
              />
            ))}
          </tr>
        </thead>
        <tbody>
          {sortRows(rows, sort, gateValue).map((gate) => (
            <tr key={gate.kind} data-row={gate.kind}>
              <th scope="row">{gateName(gate.kind, t)}</th>
              {GATE_KIND_COLUMNS.map((column) => (
                <td key={column} className="viz-num">
                  {metricText(column, gateValue(gate, column), t, { language: i18n.language })}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </TableViewport>
  )
}

const HANDLER_LABEL: Readonly<Record<HandlerColumn, string>> = {
  decisions: 'observation.breakdown.col.handled',
  comments: 'observation.breakdown.col.comments',
  answers: 'observation.breakdown.col.answers',
  responseP50: 'observation.breakdown.col.response',
}

/** The human aspect "按处理人": rounds handled, comments, answers and response time per person. */
function HandlerTable(props: {
  people: readonly ProcessPersonRow[] | null
  identities: readonly ProcessIdentity[]
}) {
  const { t, i18n } = useTranslation()
  const [sort, setSort] = useState<SortState | null>({ key: 'decisions', direction: 'desc' })
  if (props.people === null)
    return <NoticeBanner tone="info">{t('observation.gates.people.hidden')}</NoticeBanner>
  if (props.people.length === 0)
    return <EmptyState size="compact" title={t('observation.gates.empty')} />
  const title = t('observation.breakdown.title', { dimension: t('observation.dimension.handler') })
  const value = (row: ProcessPersonRow, column: string): number | null =>
    column === 'responseP50'
      ? row.responseP50
      : (row[column as Exclude<HandlerColumn, 'responseP50'>] ?? null)
  return (
    <TableViewport label={title} minWidth="md">
      <table className="data-table data-table--compact" aria-label={title}>
        <thead>
          <tr>
            <th scope="col">{t('observation.dimension.handler')}</th>
            {HANDLER_COLUMNS.map((column) => (
              <SortHeaderCell
                key={column}
                label={t(HANDLER_LABEL[column])}
                sortKey={column}
                sort={sort}
                onSort={setSort}
                numeric
              />
            ))}
          </tr>
        </thead>
        <tbody>
          {sortRows(props.people, sort, value).map((row) => (
            <tr key={row.userId} data-row={row.userId}>
              <th scope="row">
                <OwnerLabel
                  ownerUserId={row.userId}
                  owner={props.identities.find((identity) => identity.id === row.userId) ?? null}
                />
              </th>
              {HANDLER_COLUMNS.map((column) => (
                <td key={column} className="viz-num">
                  {column === 'responseP50'
                    ? duration(row.responseP50, t)
                    : count(row[column], i18n.language)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </TableViewport>
  )
}

/** The cost aspect "按任务与交办看": the most expensive units, each a way into its own scope. */
function UnitsTop(props: {
  units: ObservationUnitsArgs | null
  search: ObservationSearch
  viewerScope: ObservationViewerScope
  totals: ObservationMeasures
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const first: ObservationUnitsArgs | null =
    props.units === null
      ? null
      : { ...props.units, status: 'all', q: null, sort: 'cost', direction: 'desc', page: 1 }
  const page1 = useObservationUnits(first)
  const more = page1.data !== undefined && page1.data.total > page1.data.pageSize
  const page2 = useObservationUnits(first !== null && more ? { ...first, page: 2 } : null)
  const query = page1.query
  if (first === null) return null
  if (page1.data === undefined)
    return query.error ? (
      <ObservationQueryError
        error={query.error}
        onRetry={() => void query.refetch()}
        size="compact"
      />
    ) : (
      <LoadingState size="compact" />
    )
  const rows: ObservationUnitRow[] = [...page1.data.items, ...(page2.data?.items ?? [])].slice(
    0,
    OBSERVATION_UNIT_TOP,
  )
  if (rows.length === 0)
    return <EmptyState size="compact" title={t('observation.breakdown.empty')} />
  const unpricedScope = props.totals.unpricedCalls > 0
  const share = (row: ObservationUnitRow) =>
    unpricedScope
      ? ratio(row.tokens, observationTokenTotal(props.totals.tokens))
      : ratio(row.costNano, props.totals.costNano)
  const title = t('observation.breakdown.title', { dimension: t('observation.dimension.unit') })
  const records = pageLink(
    withFields(
      withAspect(props.search, 'records', props.viewerScope),
      { sort: 'cost' },
      props.viewerScope,
    ),
  )
  return (
    <div className="stack--sm">
      <TableViewport label={title} minWidth="md">
        <table className="data-table data-table--compact" aria-label={title}>
          <thead>
            <tr>
              <th scope="col">{t('observation.records.units.col.name')}</th>
              <th scope="col">{t('observation.records.units.col.capability')}</th>
              <th scope="col" className="viz-num">
                {t('observation.records.units.col.tokens')}
              </th>
              <th scope="col" className="viz-num">
                {t('observation.records.units.col.cost')}
              </th>
              <th scope="col" className="viz-num">
                {t('observation.breakdown.col.costShare')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              // RFC-633: an archived unit keeps only its statistics; its whole course is gone.
              const link = row.archived
                ? null
                : pageLink(
                    positionSearch(
                      props.search,
                      unitPosition({ type: row.type, id: row.unitId }, row.capability.id),
                      props.viewerScope,
                    ),
                  )
              return (
                <tr
                  key={row.unitId}
                  data-row={row.unitId}
                  className={link === null ? undefined : 'data-table__row'}
                  onClick={
                    link === null
                      ? undefined
                      : (event) => {
                          if (shouldRowNavigate(event)) void navigate(link)
                        }
                  }
                >
                  <th scope="row" className="observation-agg__name">
                    {link === null ? (
                      row.name
                    ) : (
                      <Link className="data-table__link" to={link.to} search={link.search}>
                        {row.name}
                      </Link>
                    )}
                    {row.archived ? <ArchivedMark /> : null}
                  </th>
                  <td>
                    <CapabilityName capability={row.capability} />
                  </td>
                  <td className="viz-num">{tokens(row.tokens)}</td>
                  <td className="viz-num">{pricedCost(row.costNano, row.unpriced, t)}</td>
                  <td className="viz-num">{percent(share(row))}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </TableViewport>
      <p className="muted observation-agg__note">
        {t('observation.breakdown.unitTop', { count: OBSERVATION_UNIT_TOP })}{' '}
        <Link className="link" to={records.to} search={records.search}>
          {t('observation.aspect.go.records')}
        </Link>
      </p>
    </div>
  )
}

export function BreakdownCard(props: {
  summary: ObservationSummary
  aspect: ObservationAspect
  search: ObservationSearch
  onSearch: (next: ObservationSearch) => void
  viewerScope: ObservationViewerScope
  /** The unit list's request for this scope ("by unit"); null where there is none. */
  units: ObservationUnitsArgs | null
  /**
   * RFC-633: the summary on screen is a reading of a moment ago while the one with the dimension
   * just picked is read; a dimension it does not carry is then on its way, not empty.
   */
  pending?: boolean
}): ReactElement | null {
  const { t, i18n } = useTranslation()
  const { summary, aspect, search, viewerScope } = props
  const position = observationPositionOf(search)
  const only = observationOnlyOf(search)
  const level = observationLevel(position)
  const choices = breakdownChoices(aspect, position, only, viewerScope, summary.grain)
  const by = shownBreakdown(aspect, choices, search.by)
  if (by === null) return null
  // Inside one capability a stage keeps its own word (节点 / 成员 / 工作项).
  const capabilityType = level === 'capability' ? position.type : null
  const title = t('observation.breakdown.title', {
    dimension: dimensionName(by, t, capabilityType),
  })
  const context: BreakdownContext = {
    grain: summary.grain,
    runsAre: summary.runsAre,
    totals: summary.totals,
    identities: summary.identities,
    type: position.type,
  }

  let extras: readonly BreakdownExtraColumn[] = []
  if (by === 'stage')
    extras = stageTypeColumns({
      aspect,
      type: position.type,
      detail: summary.capability,
      unitStages: null,
      t,
      language: i18n.language,
    })
  else if (by === 'capability') extras = capabilityTypeColumns({ aspect, type: position.type, t })

  const onlyText =
    only === null
      ? ''
      : onlyFilterText(
          { kind: only.kind, key: only.key, label: summary.scope.only?.label ?? null },
          { t, language: i18n.language, identities: summary.identities, type: position.type },
          capabilityType,
        )
  const drillable = rowDrillable(by, only)
  const fixed = by === 'gate' || by === 'handler'

  let body: ReactElement
  if (by === 'unit')
    body = (
      <UnitsTop
        units={props.units}
        search={search}
        viewerScope={viewerScope}
        totals={summary.totals}
      />
    )
  else if (by === 'gate')
    body = <GateKindTable totals={summary.totals} type={position.type} runsAre={summary.runsAre} />
  else if (by === 'handler')
    body = <HandlerTable people={summary.gates.people} identities={summary.identities} />
  else {
    const breakdown = summary.breakdowns[by]
    body =
      breakdown === undefined ? (
        props.pending === true ? (
          <LoadingState size="compact" data-testid="observation-breakdown-loading" />
        ) : (
          <EmptyState size="compact" title={t('observation.breakdown.empty')} />
        )
      ) : (
        <BreakdownTable
          // A new dimension or aspect starts again at its own default order.
          key={`${aspect}:${by}`}
          breakdown={breakdown}
          aspect={aspect}
          context={context}
          extraColumns={extras}
          linkOf={(row) => breakdownRowLink(by, row, search, viewerScope)}
          testid="observation-breakdown-table"
        />
      )
  }

  return (
    <Card
      title={title}
      actions={
        <Select<ObservationBy>
          value={by}
          ariaLabel={t('observation.dimension.pick')}
          data-testid="observation-breakdown-by"
          options={choices.map((choice) => ({
            value: choice,
            label: dimensionName(choice, t, capabilityType),
          }))}
          onChange={(next) => props.onSearch(withFields(search, { by: next }, viewerScope))}
        />
      }
      data-testid="observation-breakdown"
    >
      <div className="stack--sm">
        {fixed ? (
          <p className="muted observation-agg__note">{t('observation.breakdown.notDrillable')}</p>
        ) : drillable ? (
          <p className="muted observation-agg__note">{t('observation.breakdown.clickHint')}</p>
        ) : (
          <p className="muted observation-agg__note" data-testid="observation-breakdown-locked">
            {t('observation.breakdown.notClickable', { only: onlyText })}
          </p>
        )}
        {body}
      </div>
    </Card>
  )
}
