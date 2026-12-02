// RFC-630 proposal §5.4 / §5.7 — the call table: one runtime process a row, every number in full
// (no K or M). Columns: start, [task or case], stage, which execution, cause, agent, runtime, model,
// status, call time, usage state, the four token classes, cost; system work carries its kind. A
// totals row sits under it. One unit's table lists only its own calls; the tables that span units
// have a "任务或交办" column whose rows lead to that unit.
//
// RFC-633 §8.7: every call is listed, a page at a time — the list is never cut at a limit.
import type { ReactElement } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  NO_OBSERVATION_TOKENS,
  type ObservationCallPage,
  type ObservationCallRow,
  type ObservationTokens,
  type ObservationUnitRef,
} from '@agent-workflow/shared'
import { EmptyState } from '@/components/EmptyState'
import { LoadingState } from '@/components/LoadingState'
import { Pagination, pageCountOf } from '@/components/Pagination'
import { TableViewport } from '@/components/TableViewport'
import { shouldRowNavigate } from '@/lib/row-nav'
import { ArchivedMark } from './ArchivedMark'
import { OBSERVATION_TOKEN_CLASSES } from './aspectSpec'
import { ObservationQueryError } from './ObservationCoverage'
import {
  DASH,
  callCost,
  count,
  duration,
  fullNumber,
  pricedCost,
  runtimeLabel,
  shortDateTime,
  systemWorkLabel,
} from './observationFormat'
import type { ObservationPageLink } from './observationLinks'
import { causeName, onlyName, type ObservationNaming } from './observationNames'

/** The totals the footer shows when the caller knows them for every page, not just this one. */
export interface CallsTableTotals {
  readonly calls: number
  readonly tokens: ObservationTokens
  readonly costNano: number
  readonly unpriced: boolean
}

function callStage(call: ObservationCallRow, naming: ObservationNaming): string {
  const { t } = naming
  if (call.stageKey === null)
    return call.purpose === 'system'
      ? t('observation.records.calls.system', { kind: systemWorkLabel(call.systemKind, t) })
      : DASH
  return onlyName({ kind: 'stage', key: call.stageKey, label: call.stageLabel }, naming)
}

const pageTotals = (items: readonly ObservationCallRow[]): CallsTableTotals => ({
  calls: items.length,
  tokens: items.reduce<ObservationTokens>(
    (sum, call) => ({
      input: sum.input + call.input,
      cacheRead: sum.cacheRead + call.cacheRead,
      cacheWrite: sum.cacheWrite + call.cacheWrite,
      output: sum.output + call.output,
    }),
    NO_OBSERVATION_TOKENS,
  ),
  costNano: items.reduce((sum, call) => sum + call.costNano, 0),
  unpriced: items.some((call) => call.costState === 'unpriced' || call.costState === 'partial'),
})

export function CallsTable(props: {
  page: ObservationCallPage | undefined
  loading: boolean
  error: unknown
  onRetry: () => void
  /** The "任务或交办" column, for lists that span units. */
  showUnit: boolean
  pageNumber: number
  onPage: (page: number) => void
  /** Optional: where a row's unit leads (with `showUnit`); without it the unit is plain text. */
  unitLink?: (unit: ObservationUnitRef) => ObservationPageLink | null
  /** Optional: the totals over every page; without them the footer sums the rows shown. */
  totals?: CallsTableTotals
}): ReactElement {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const language = i18n.language
  const { page } = props
  const label = t('observation.records.calls.title')

  if (page === undefined)
    return props.error ? (
      <ObservationQueryError error={props.error} onRetry={props.onRetry} />
    ) : (
      <LoadingState />
    )
  if (page.items.length === 0)
    return (
      <div className="stack--sm" data-testid="observation-calls">
        {/* A page past the end of a list that shrank (or of another range) is not an empty list:
            it says so, and keeps the way back. */}
        <EmptyState
          title={
            page.total > 0
              ? t('observation.records.calls.pastEnd', {
                  page: count(props.pageNumber, language),
                  count: count(page.total, language),
                })
              : t('observation.records.calls.empty')
          }
        />
        {page.total > 0 ? (
          <Pagination
            page={props.pageNumber}
            pageCount={pageCountOf(page)}
            onPageChange={props.onPage}
            data-testid="observation-calls-pages"
          />
        ) : null}
        {props.showUnit ? null : (
          <p className="muted observation-agg__note">{t('observation.records.calls.ownOnly')}</p>
        )}
      </div>
    )

  const naming: ObservationNaming = {
    t,
    language,
    identities: page.identities,
    type: page.scope.type,
  }
  const totals = props.totals ?? pageTotals(page.items)
  const summed = props.totals === undefined
  const when = (at: number) => shortDateTime(at, language, { seconds: true })
  const number = (value: number) => fullNumber(value, language)
  // The footer's label sits under "开始"; its count spans the unit column and stage … usage state.
  const spanned = (props.showUnit ? 1 : 0) + 9

  return (
    <div className="stack--sm" data-testid="observation-calls">
      <p className="muted observation-agg__note">
        {t('observation.records.calls.totalCount', { count: count(page.total, language) })}
      </p>
      <TableViewport label={label} minWidth="lg">
        <table className="data-table data-table--compact" aria-label={label}>
          <thead>
            <tr>
              <th scope="col">{t('observation.records.calls.col.start')}</th>
              {props.showUnit ? (
                <th scope="col">{t('observation.records.calls.col.unit')}</th>
              ) : null}
              <th scope="col">{t('observation.records.calls.col.stage')}</th>
              <th scope="col">{t('observation.records.calls.col.attempt')}</th>
              <th scope="col">{t('observation.records.calls.col.cause')}</th>
              <th scope="col">{t('observation.records.calls.col.agent')}</th>
              <th scope="col">{t('observation.records.calls.col.runtime')}</th>
              <th scope="col">{t('observation.records.calls.col.model')}</th>
              <th scope="col">{t('observation.records.calls.col.status')}</th>
              <th scope="col" className="viz-num">
                {t('observation.records.calls.col.duration')}
              </th>
              <th scope="col">{t('observation.records.calls.col.usage')}</th>
              {OBSERVATION_TOKEN_CLASSES.map((kind) => (
                <th key={kind} scope="col" className="viz-num">
                  {t(`observation.records.calls.col.${kind}`)}
                </th>
              ))}
              <th scope="col" className="viz-num">
                {t('observation.records.calls.col.cost')}
              </th>
            </tr>
          </thead>
          <tbody>
            {page.items.map((call) => {
              // RFC-633 §7.3: an archived unit's whole course is gone — its name is not a link.
              const archived = call.unit?.archived === true
              const link =
                props.showUnit && call.unit !== null && !archived
                  ? (props.unitLink?.(call.unit) ?? null)
                  : null
              return (
                <tr
                  key={call.id}
                  data-call={call.id}
                  className={link === null ? undefined : 'data-table__row'}
                  onClick={
                    link === null
                      ? undefined
                      : (event) => {
                          if (shouldRowNavigate(event)) void navigate(link)
                        }
                  }
                >
                  <th scope="row" className="data-table__nowrap">
                    {when(call.startedAt)}
                  </th>
                  {props.showUnit ? (
                    <td className="observation-records__name">
                      {call.unit === null ? (
                        t('observation.origin.platform')
                      ) : link === null ? (
                        call.unit.name
                      ) : (
                        <Link className="data-table__link" to={link.to} search={link.search}>
                          {call.unit.name}
                        </Link>
                      )}
                      {archived ? <ArchivedMark /> : null}
                      {call.capabilityName === null ? null : (
                        <span className="observation-agg__sub">{call.capabilityName}</span>
                      )}
                    </td>
                  ) : null}
                  <td>
                    {callStage(call, naming)}
                    {call.purpose === 'system' && call.stageKey !== null ? (
                      <span className="observation-agg__sub">
                        {t('observation.records.calls.system', {
                          kind: systemWorkLabel(call.systemKind, t),
                        })}
                      </span>
                    ) : null}
                  </td>
                  <td className="data-table__nowrap">
                    {call.attempt === null
                      ? DASH
                      : t('observation.records.calls.attempt', { n: call.attempt })}
                  </td>
                  <td>{call.cause === null ? DASH : causeName(call.cause, t)}</td>
                  <td>{call.agentName === '' ? DASH : call.agentName}</td>
                  <td>{runtimeLabel(call, t)}</td>
                  <td>
                    {call.models.length === 0
                      ? DASH
                      : call.models
                          .map(
                            (model) =>
                              model.model || t('observation.records.calls.unattributedModel'),
                          )
                          .join(t('observation.page.listSeparator'))}
                  </td>
                  <td>{t(`observation.records.calls.status.${call.status}`)}</td>
                  <td className="viz-num">
                    {duration(Math.max(0, (call.endedAt ?? page.asOf) - call.startedAt), t)}
                  </td>
                  <td>{t(`observation.records.calls.usageState.${call.usageState}`)}</td>
                  {OBSERVATION_TOKEN_CLASSES.map((kind) => (
                    <td key={kind} className="viz-num">
                      {number(call[kind])}
                    </td>
                  ))}
                  <td className="viz-num">{callCost(call, t)}</td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr className="observation-records__total" data-row="total">
              <th scope="row">{t('observation.records.calls.total')}</th>
              <td colSpan={spanned}>
                {t('observation.records.calls.totalCount', {
                  count: count(totals.calls, language),
                })}
              </td>
              {OBSERVATION_TOKEN_CLASSES.map((kind) => (
                <td key={kind} className="viz-num">
                  {number(totals.tokens[kind])}
                </td>
              ))}
              <td className="viz-num">{pricedCost(totals.costNano, totals.unpriced, t)}</td>
            </tr>
          </tfoot>
        </table>
      </TableViewport>
      <Pagination
        page={props.pageNumber}
        pageCount={pageCountOf(page)}
        onPageChange={props.onPage}
        data-testid="observation-calls-pages"
      />
      <div className="observation-agg__notes">
        {summed && page.total > page.items.length ? (
          <p className="muted observation-agg__note">
            {t('observation.records.calls.pageTotal', { count: page.items.length })}
          </p>
        ) : null}
        {props.showUnit ? null : (
          <p className="muted observation-agg__note">{t('observation.records.calls.ownOnly')}</p>
        )}
      </div>
    </div>
  )
}
