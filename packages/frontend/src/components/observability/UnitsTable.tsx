// RFC-630 proposal §5.7 — the records of whole runs: every task and case of the scope, 25 a page.
//
//   · three column sets: 概要 (name, capability, status, origin, owner, start, lead time, where the
//     time went as a thin bar, tokens, cost, interventions, first pass), 用量 (calls and the four
//     token classes), 过程 (what only the type has; not offered in scope "all");
//   · search by name or id, the seven status filters — running, waiting and interrupted list the
//     unfinished ones, whatever the time range — and four sortable columns;
//   · the status is the object's own label (the task page's, the case page's); the origin says
//     "子任务" or "数字员工调用" for runs another run started;
//   · a row leads to that unit's whole course — except an archived one (RFC-633), which keeps only
//     its statistics: it says "已归档" and leads nowhere.
//
// RFC-633 §8.5: search and sort cover every unit of the window, and the unfinished ones of every
// time; there is no "only the newest N" any more.
//
// Everything is kept in the URL (search, filter, sort, columns, page).
import { useEffect, useState, type FormEvent, type ReactElement, type ReactNode } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  OBSERVATION_UNIT_FILTERS,
  observationLevel,
  type ObservationLevel,
  type ObservationType,
  type ObservationUnitFilter,
  type ObservationUnitRow,
  type ObservationUnitSort,
  type ObservationViewerScope,
} from '@agent-workflow/shared'
import { EmptyState } from '@/components/EmptyState'
import { FilterBar, FilterField } from '@/components/FilterBar'
import { TextInput } from '@/components/Form'
import { LoadingState } from '@/components/LoadingState'
import { OwnerLabel } from '@/components/OwnerLabel'
import { Pagination, pageCountOf } from '@/components/Pagination'
import { Segmented } from '@/components/Segmented'
import { SegmentedBar, SegmentedBarLegend } from '@/components/SegmentedBar'
import { SortHeaderCell, type SortState } from '@/components/SortHeaderCell'
import { TableViewport } from '@/components/TableViewport'
import { shouldRowNavigate } from '@/lib/row-nav'
import { ArchivedMark } from './ArchivedMark'
import { CapabilityName } from './CapabilityName'
import { ObservationQueryError } from './ObservationCoverage'
import type { ObservationUnitsArgs } from './observationClient'
import {
  DASH,
  coloredWaits,
  count,
  duration,
  labelText,
  pricedCost,
  scopeWords,
  shortDateTime,
  timeLegend,
  timeParts,
  tokens,
  type Translate,
} from './observationFormat'
import { pageLink, positionSearch, unitPosition, withFields } from './observationLinks'
import { originName } from './observationNames'
import { useObservationUnits } from './observationQueries'
import { UnitStatus } from './UnitStatus'
import {
  OBSERVATION_COLUMN_SETS,
  observationPositionOf,
  observationSortOf,
  observationSortParam,
  type ObservationColumnSet,
  type ObservationSearch,
} from './observationSearch'

export type UnitColumn =
  | 'capability'
  | 'status'
  | 'origin'
  | 'owner'
  | 'started'
  | 'lead'
  | 'split'
  | 'tokens'
  | 'cost'
  | 'interventions'
  | 'firstPass'
  | 'calls'
  | 'input'
  | 'cacheRead'
  | 'cacheWrite'
  | 'output'
  | 'reviewRounds'
  | 'clarifyRounds'
  | 'retries'
  | 'rounds'
  | 'assignments'
  | 'completion'
  | 'rework'

/** The 过程 columns of each type (proposal §5.7). */
const PROCESS_COLUMNS: Readonly<
  Record<Exclude<ObservationType, 'platform'>, readonly UnitColumn[]>
> = {
  workflow: ['reviewRounds', 'clarifyRounds', 'retries'],
  workgroup: ['rounds', 'assignments', 'completion'],
  'digital-employee': ['rework'],
  agent: ['clarifyRounds', 'retries'],
}

/** The column sets the table offers here: 过程 is about one type, so not in scope "all". */
export function unitColumnSets(level: ObservationLevel): readonly ObservationColumnSet[] {
  return level === 'all'
    ? OBSERVATION_COLUMN_SETS.filter((set) => set !== 'process')
    : OBSERVATION_COLUMN_SETS
}

/**
 * The columns after the name. The capability is named above one capability only; the owner only
 * for viewers who may see every task (per-person detail is theirs alone, proposal §6.4).
 */
export function unitColumns(
  set: ObservationColumnSet,
  type: ObservationType | null,
  level: ObservationLevel,
  viewerScope: ObservationViewerScope,
): readonly UnitColumn[] {
  if (set === 'usage')
    return ['calls', 'input', 'cacheRead', 'cacheWrite', 'output', 'tokens', 'cost']
  if (set === 'process') return type === null || type === 'platform' ? [] : PROCESS_COLUMNS[type]
  const columns: UnitColumn[] = []
  if (level === 'all' || level === 'type') columns.push('capability')
  columns.push('status', 'origin')
  if (viewerScope === 'all') columns.push('owner')
  columns.push('started', 'lead', 'split', 'tokens', 'cost', 'interventions', 'firstPass')
  return columns
}

/** The four columns the table sorts by, and the sort each stands for. */
export const UNIT_SORT_COLUMN: Readonly<Partial<Record<UnitColumn, ObservationUnitSort>>> = {
  started: 'start',
  lead: 'lead',
  cost: 'cost',
  interventions: 'interventions',
}

const NUMERIC: ReadonlySet<UnitColumn> = new Set([
  'started',
  'lead',
  'tokens',
  'cost',
  'interventions',
  'calls',
  'input',
  'cacheRead',
  'cacheWrite',
  'output',
  'reviewRounds',
  'clarifyRounds',
  'retries',
  'rounds',
  'assignments',
])

// Eleven columns share the row: without a width of its own a capability's name was broken
// every two characters and a person's handle in the middle.
const cellClass = (column: UnitColumn): string | undefined =>
  NUMERIC.has(column)
    ? 'viz-num'
    : column === 'origin' || column === 'completion' || column === 'owner'
      ? 'data-table__nowrap'
      : column === 'capability'
        ? 'observation-records__capability'
        : undefined

const roundsOf = (row: ObservationUnitRow, kind: string) =>
  row.gateRounds.find((entry) => entry.kind === kind)?.rounds ?? 0

/** What the completion column says about one workgroup task. */
export function completionText(row: ObservationUnitRow, t: Translate): string {
  if (row.capped) return t('observation.records.units.capped')
  if (row.completionRejections === null) return DASH
  return row.completionRejections === 0
    ? t('observation.records.units.confirmedDirectly')
    : t('observation.records.units.rejections', { count: row.completionRejections })
}

export function UnitsTable(props: {
  search: ObservationSearch
  onSearch: (next: ObservationSearch) => void
  viewerScope: ObservationViewerScope
  /** The unit list's request for this address; null where the scope has no unit table. */
  args: ObservationUnitsArgs | null
}): ReactElement {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { search, viewerScope } = props
  const language = i18n.language
  const position = observationPositionOf(search)
  const level = observationLevel(position)
  const { noun } = scopeWords(position.type, t)
  const units = useObservationUnits(props.args)
  const data = units.data
  const sets = unitColumnSets(level)
  const set: ObservationColumnSet =
    search.cols !== undefined && sets.includes(search.cols) ? search.cols : 'summary'
  const columns = unitColumns(set, position.type, level, viewerScope)
  const status: ObservationUnitFilter = search.status ?? 'all'
  const unfinished = status === 'running' || status === 'waiting' || status === 'interrupted'
  const sortNow = observationSortOf(search)
  const sort: SortState = { key: sortNow.sort, direction: sortNow.direction }
  const [draft, setDraft] = useState(search.q ?? '')
  useEffect(() => setDraft(search.q ?? ''), [search.q])

  const change = (fields: Parameters<typeof withFields>[1]) =>
    props.onSearch(withFields(search, { ...fields, page: undefined }, viewerScope))

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const q = draft.trim()
    change({ q: q === '' ? undefined : q })
  }

  const rows = data?.items ?? []
  const identities = data?.identities ?? []
  // Colours are shared by the bars that are drawn: a row without a running-time record draws
  // none, and its kinds of waiting must not take a colour or appear in the legend.
  const barRows = rows.filter((row) => row.autoMs !== null)
  const scheme = coloredWaits(barRows)
  const legend = timeLegend(barRows, t, scheme)
  const label = t('observation.aspect.records')

  const cell = (row: ObservationUnitRow, column: UnitColumn): ReactNode => {
    switch (column) {
      case 'capability':
        // Its own page, where it has one; the row itself leads to the unit.
        return <CapabilityName capability={row.capability} />
      case 'status':
        return <UnitStatus row={row} />
      case 'origin':
        return originName(row.origin, t)
      case 'owner':
        return (
          <OwnerLabel
            ownerUserId={row.ownerUserId}
            owner={
              row.ownerUserId === null
                ? null
                : (identities.find((identity) => identity.id === row.ownerUserId) ?? null)
            }
          />
        )
      case 'started':
        return shortDateTime(row.startedAt, language)
      case 'lead':
        return duration(row.leadMs, t)
      case 'split':
        return row.autoMs === null ? (
          <span className="muted">{t('observation.records.units.noRuntime')}</span>
        ) : (
          <SegmentedBar
            variant="thin"
            parts={timeParts(row, t, scheme)}
            label={t('observation.records.units.col.split')}
          />
        )
      case 'tokens':
        return (
          <>
            {tokens(row.tokens)}
            {row.usageLowerBound ? (
              <span className="muted" title={t('observation.notes.usageLowerBound')}>
                {' '}
                +
              </span>
            ) : null}
          </>
        )
      case 'cost':
        return pricedCost(row.costNano, row.unpriced, t)
      case 'interventions':
        return count(row.interventions, language)
      case 'firstPass':
        return row.firstPass === null
          ? DASH
          : t(row.firstPass ? 'observation.records.units.yes' : 'observation.records.units.no')
      case 'calls':
        return count(row.calls, language)
      case 'input':
      case 'cacheRead':
      case 'cacheWrite':
      case 'output':
        return tokens(row.tokenClasses[column])
      case 'reviewRounds':
        return count(roundsOf(row, 'review'), language)
      case 'clarifyRounds':
        return count(roundsOf(row, 'clarify'), language)
      case 'retries':
        return count(row.autoRetries + row.manualRetries, language)
      case 'rounds':
        return row.rounds === null ? DASH : count(row.rounds, language)
      case 'assignments':
        return row.assignments === null ? DASH : count(row.assignments, language)
      case 'completion':
        return completionText(row, t)
      case 'rework':
        return row.rework.length === 0
          ? DASH
          : row.rework
              .map((entry) =>
                t('observation.records.units.reworkEntry', {
                  name: labelText(data?.stageLabels[entry.key] ?? entry.key, language),
                  rounds: entry.rounds,
                }),
              )
              .join(' · ')
    }
  }

  const header = (column: UnitColumn) => {
    const name = t(`observation.records.units.col.${column}`)
    const sortBy = UNIT_SORT_COLUMN[column]
    if (sortBy === undefined)
      return (
        <th key={column} scope="col" className={cellClass(column)}>
          {name}
        </th>
      )
    return (
      <SortHeaderCell
        key={column}
        label={name}
        sortKey={sortBy}
        sort={sort}
        numeric
        onSort={(next) =>
          change({
            sort: observationSortParam({
              sort: next.key as ObservationUnitSort,
              direction: next.direction,
            }),
          })
        }
      />
    )
  }

  let body: ReactElement
  if (data === undefined)
    body = units.query.error ? (
      <ObservationQueryError error={units.query.error} onRetry={() => void units.query.refetch()} />
    ) : (
      <LoadingState />
    )
  else if (rows.length === 0)
    body = (
      <>
        {/* A page past the end of a list that shrank (or of another range) is not an empty list:
            it says so, and keeps the way back. */}
        <EmptyState
          title={
            data.total > 0
              ? t('observation.records.units.pastEnd', {
                  page: count(data.page, i18n.language),
                  count: count(data.total, i18n.language),
                  noun,
                })
              : t('observation.records.units.empty', { noun })
          }
        />
        {data.total > 0 ? (
          <Pagination
            page={data.page}
            pageCount={pageCountOf(data)}
            onPageChange={(page) =>
              props.onSearch(
                withFields(search, { page: page <= 1 ? undefined : page }, viewerScope),
              )
            }
            data-testid="observation-units-pages"
          />
        ) : null}
      </>
    )
  else
    body = (
      <>
        <TableViewport label={label} minWidth="lg">
          <table className="data-table" aria-label={label} data-testid="observation-units-table">
            <thead>
              <tr>
                <th scope="col">{t('observation.records.units.col.name')}</th>
                {columns.map(header)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                // A row leads to the unit's whole course (proposal §5.7); an archived one has
                // none any more (RFC-633 §7.3).
                const link = row.archived
                  ? null
                  : pageLink(
                      positionSearch(
                        search,
                        unitPosition({ type: row.type, id: row.unitId }, row.capability.id),
                        viewerScope,
                        'overview',
                      ),
                    )
                return (
                  <tr
                    key={row.unitId}
                    data-unit={row.unitId}
                    className={link === null ? undefined : 'data-table__row'}
                    onClick={
                      link === null
                        ? undefined
                        : (event) => {
                            if (shouldRowNavigate(event)) void navigate(link)
                          }
                    }
                  >
                    <th scope="row" className="observation-records__name">
                      {link === null ? (
                        row.name
                      ) : (
                        <Link
                          className="data-table__link"
                          to={link.to}
                          search={link.search}
                          title={t('observation.records.units.open', { name: row.name })}
                        >
                          {row.name}
                        </Link>
                      )}
                      {row.archived ? <ArchivedMark /> : null}
                    </th>
                    {columns.map((column) => (
                      <td key={column} className={cellClass(column)}>
                        {cell(row, column)}
                      </td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </TableViewport>
        <Pagination
          page={data.page}
          pageCount={pageCountOf(data)}
          onPageChange={(page) =>
            props.onSearch(withFields(search, { page: page <= 1 ? undefined : page }, viewerScope))
          }
          data-testid="observation-units-pages"
        />
      </>
    )

  return (
    <div className="stack--md" data-testid="observation-units">
      <FilterBar
        ariaLabel={t('observation.aspect.records')}
        density="compact"
        trailing={
          columns.includes('split') && legend.length > 0 ? (
            <SegmentedBarLegend parts={legend} layout="row" />
          ) : undefined
        }
      >
        <form role="search" className="observation-records__search" onSubmit={submit}>
          <FilterField label={t('observation.records.units.search')}>
            <TextInput
              type="search"
              value={draft}
              onChange={setDraft}
              placeholder={t('observation.records.units.searchPlaceholder')}
              aria-label={t('observation.records.units.searchPlaceholder')}
              data-testid="observation-units-search"
            />
          </FilterField>
          <button type="submit" className="btn btn--sm">
            {t('observation.records.units.search')}
          </button>
        </form>
        <FilterField label={t('observation.records.units.filterLabel')}>
          <div className="page-filter observation-agg__picker">
            <Segmented<ObservationUnitFilter>
              value={status}
              ariaLabel={t('observation.records.units.filterLabel')}
              testidPrefix="observation-units-filter"
              options={OBSERVATION_UNIT_FILTERS.map((value) => ({
                value,
                label: t(`observation.records.units.filter.${value}`),
              }))}
              onChange={(value) => change({ status: value === 'all' ? undefined : value })}
            />
          </div>
        </FilterField>
        <FilterField label={t('observation.records.units.columnSet')}>
          <div className="page-filter observation-agg__picker">
            <Segmented<ObservationColumnSet>
              value={set}
              ariaLabel={t('observation.records.units.columnSet')}
              testidPrefix="observation-units-cols"
              options={sets.map((value) => ({
                value,
                label: t(`observation.records.units.columnSets.${value}`),
              }))}
              onChange={(value) =>
                props.onSearch(
                  withFields(
                    search,
                    { cols: value === 'summary' ? undefined : value },
                    viewerScope,
                  ),
                )
              }
            />
          </div>
        </FilterField>
      </FilterBar>
      {data === undefined ? null : (
        <p className="muted observation-agg__note" data-testid="observation-units-total">
          {t('observation.records.units.total', { count: data.total })}
        </p>
      )}
      {body}
      <div className="observation-agg__notes">
        {unfinished ? (
          <p className="muted observation-agg__note">{t('observation.records.units.liveList')}</p>
        ) : null}
        <p className="muted observation-agg__note">{t('observation.records.units.openHint')}</p>
      </div>
    </div>
  )
}
