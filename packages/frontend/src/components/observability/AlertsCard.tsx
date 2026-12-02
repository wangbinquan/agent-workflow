// RFC-630 proposal §5.5 item 3 — the alerts of the stability aspect: first the open alerts of this
// scope right now (their total, and the newest ones), which no time range limits; then the alerts
// that were resolved on the tasks and cases started in the window. A row leads to that task's or
// case's own stability aspect. Rule names are the task page's own names for them; the alert list of
// one unit's scope names its rules and severities with the same two parts.
//
// RFC-633 §8.4 / §8.6: both lists cover every alert — the open ones of the scope, the resolved ones
// of the window — a page at a time, with page numbers (`Pagination`); the total of the open ones is
// exact, never a lower bound.
import type { ReactElement } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type {
  ObservationAlert,
  ObservationAlertPage,
  ObservationLive,
  ObservationViewerScope,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { LoadingState } from '@/components/LoadingState'
import { Pagination, pageCountOf } from '@/components/Pagination'
import { StatusChip } from '@/components/StatusChip'
import { TableViewport } from '@/components/TableViewport'
import { labelForCode } from '@/i18n/errors'
import { shouldRowNavigate } from '@/lib/row-nav'
import { ObservationQueryError } from './ObservationCoverage'
import { count, scopeWords, shortDateTime } from './observationFormat'
import { pageLink, positionSearch, unitPosition } from './observationLinks'
import { observationPositionOf, type ObservationSearch } from './observationSearch'
import { ArchivedMark } from './ArchivedMark'

/** An alert rule by the task page's own name for it (`tasks.diagnose.rule.<rule>`). */
export function AlertRuleName({ rule }: { rule: ObservationAlert['rule'] }) {
  return <>{labelForCode('tasks.diagnose.rule', rule)}</>
}

/** An alert's severity as a chip: an error reads as danger, anything else as a warning. */
export function AlertSeverityChip({ severity }: { severity: ObservationAlert['severity'] }) {
  const { t } = useTranslation()
  return (
    <StatusChip kind={severity === 'error' ? 'danger' : 'warn'} size="sm">
      {t(`observation.alerts.severity.${severity}`, { defaultValue: severity })}
    </StatusChip>
  )
}

function AlertTable(props: {
  label: string
  alerts: readonly ObservationAlert[]
  search: ObservationSearch
  viewerScope: ObservationViewerScope
  testid: string
}) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  return (
    <TableViewport label={props.label} minWidth="md">
      <table
        className="data-table data-table--compact"
        aria-label={props.label}
        data-testid={props.testid}
      >
        <thead>
          <tr>
            <th scope="col">{t('observation.alerts.col.rule')}</th>
            <th scope="col">{t('observation.alerts.col.severity')}</th>
            <th scope="col">{t('observation.alerts.col.unit')}</th>
            <th scope="col">{t('observation.alerts.col.detectedAt')}</th>
            <th scope="col">{t('observation.alerts.col.status')}</th>
          </tr>
        </thead>
        <tbody>
          {props.alerts.map((alert) => {
            // An alert does not name its capability. Inside one capability's scope it is that
            // capability (the address keeps it, and with it a split at a revision for the way
            // back up); anywhere else the unit's own answer finds it.
            const link = pageLink(
              positionSearch(
                props.search,
                unitPosition(alert.unit, observationPositionOf(props.search).capability),
                props.viewerScope,
                'stability',
              ),
            )
            const resolved = alert.resolvedAt !== null
            // RFC-633 §7.3: the unit of an archived task keeps only its statistics: no way in.
            const archived = alert.archived === true
            return (
              <tr
                key={alert.id}
                className={archived ? undefined : 'data-table__row'}
                onClick={(event) => {
                  if (!archived && shouldRowNavigate(event)) void navigate(link)
                }}
              >
                <th scope="row">
                  <AlertRuleName rule={alert.rule} />
                </th>
                <td>
                  <AlertSeverityChip severity={alert.severity} />
                </td>
                <td className="observation-agg__name">
                  {archived ? (
                    <>
                      {alert.unit.name}
                      <ArchivedMark />
                    </>
                  ) : (
                    <Link className="data-table__link" to={link.to} search={link.search}>
                      {alert.unit.name}
                    </Link>
                  )}
                  {alert.capabilityName === null ? null : (
                    <span className="observation-agg__sub">{alert.capabilityName}</span>
                  )}
                </td>
                <td className="data-table__nowrap">
                  {shortDateTime(alert.detectedAt, i18n.language)}
                </td>
                <td>
                  {t(
                    resolved
                      ? 'observation.alerts.state.resolved'
                      : 'observation.alerts.state.open',
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </TableViewport>
  )
}

/** A page of an alert list and its page numbers when there is more than one page. */
function AlertPageTable(props: {
  label: string
  page: ObservationAlertPage
  onPage: ((page: number) => void) | undefined
  search: ObservationSearch
  viewerScope: ObservationViewerScope
  testid: string
}) {
  const pages = pageCountOf(props.page)
  return (
    <>
      <AlertTable
        label={props.label}
        alerts={props.page.items}
        search={props.search}
        viewerScope={props.viewerScope}
        testid={props.testid}
      />
      {(pages > 1 || props.page.page > 1) && props.onPage !== undefined ? (
        <Pagination
          page={props.page.page}
          pageCount={pages}
          onPageChange={props.onPage}
          data-testid={`${props.testid}-pages`}
        />
      ) : null}
    </>
  )
}

export function AlertsCard(props: {
  /** false where "right now" is not shown (a part filter): only the resolved alerts are listed. */
  showOpen: boolean
  live: ObservationLive | undefined
  error: unknown
  onRetry: () => void
  /** Another page of the open alerts. */
  onOpenPage?: (page: number) => void
  /** A page of the alerts resolved on the units of the window; undefined while it loads. */
  resolved: ObservationAlertPage | undefined
  resolvedError?: unknown
  onResolvedRetry?: () => void
  /** Another page of the resolved alerts. */
  onResolvedPage?: (page: number) => void
  search: ObservationSearch
  viewerScope: ObservationViewerScope
}): ReactElement {
  const { t, i18n } = useTranslation()
  const { live, resolved } = props
  const openLabel = t('observation.alerts.open')
  const resolvedLabel = t('observation.alerts.resolved', {
    noun: scopeWords(props.search.type ?? null, t).noun,
  })
  return (
    <Card title={t('observation.alerts.title')} data-testid="observation-alerts">
      <div className="stack--md">
        {props.showOpen ? (
          <section className="stack--sm" aria-label={openLabel}>
            <p className="observation-agg__subhead">{openLabel}</p>
            {live === undefined ? (
              props.error ? (
                <ObservationQueryError error={props.error} onRetry={props.onRetry} size="compact" />
              ) : (
                <LoadingState size="compact" />
              )
            ) : live.alerts.total === 0 ? (
              <EmptyState size="compact" title={t('observation.alerts.empty')} />
            ) : (
              <>
                <p className="muted observation-agg__note" data-testid="observation-alerts-count">
                  {t('observation.alerts.openCount', {
                    count: count(live.counts.openAlerts, i18n.language),
                  })}
                </p>
                <AlertPageTable
                  label={openLabel}
                  page={live.alerts}
                  onPage={props.onOpenPage}
                  search={props.search}
                  viewerScope={props.viewerScope}
                  testid="observation-alerts-open"
                />
              </>
            )}
          </section>
        ) : null}
        <section className="stack--sm" aria-label={resolvedLabel}>
          <p className="observation-agg__subhead">{resolvedLabel}</p>
          {resolved === undefined ? (
            props.resolvedError ? (
              <ObservationQueryError
                error={props.resolvedError}
                onRetry={props.onResolvedRetry}
                size="compact"
              />
            ) : (
              <LoadingState size="compact" />
            )
          ) : resolved.total === 0 ? (
            <EmptyState size="compact" title={t('observation.alerts.empty')} />
          ) : (
            <AlertPageTable
              label={resolvedLabel}
              page={resolved}
              onPage={props.onResolvedPage}
              search={props.search}
              viewerScope={props.viewerScope}
              testid="observation-alerts-resolved"
            />
          )}
        </section>
      </div>
    </Card>
  )
}
