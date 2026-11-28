// RFC-630 proposal §5.5 item 3 — the alerts of the stability aspect: first the open alerts of this
// scope right now (their total, and the newest ones), which no time range limits; then the alerts
// that were resolved on the tasks and cases started in the window. A row leads to that task's or
// case's own stability aspect. Rule names are the task page's own names for them; the alert list of
// one unit's scope names its rules and severities with the same two parts.
import type { ReactElement } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type {
  ObservationAlert,
  ObservationLive,
  ObservationViewerScope,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { StatusChip } from '@/components/StatusChip'
import { TableViewport } from '@/components/TableViewport'
import { labelForCode } from '@/i18n/errors'
import { shouldRowNavigate } from '@/lib/row-nav'
import { scopeWords, shortDateTime } from './observationFormat'
import { pageLink, positionSearch, unitPosition } from './observationLinks'
import { observationPositionOf, type ObservationSearch } from './observationSearch'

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
            return (
              <tr
                key={alert.id}
                className="data-table__row"
                onClick={(event) => {
                  if (shouldRowNavigate(event)) void navigate(link)
                }}
              >
                <th scope="row">
                  <AlertRuleName rule={alert.rule} />
                </th>
                <td>
                  <AlertSeverityChip severity={alert.severity} />
                </td>
                <td className="observation-agg__name">
                  <Link className="data-table__link" to={link.to} search={link.search}>
                    {alert.unit.name}
                  </Link>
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

export function AlertsCard(props: {
  /** false where "right now" is not shown (a part filter): only the resolved alerts are listed. */
  showOpen: boolean
  live: ObservationLive | undefined
  error: unknown
  onRetry: () => void
  /** Alerts resolved on the units of the window, from the summary. */
  resolved: readonly ObservationAlert[]
  search: ObservationSearch
  viewerScope: ObservationViewerScope
}): ReactElement {
  const { t } = useTranslation()
  const { live } = props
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
                <ErrorBanner error={props.error} onRetry={props.onRetry} />
              ) : (
                <LoadingState size="compact" />
              )
            ) : live.alerts.length === 0 ? (
              <EmptyState size="compact" title={t('observation.alerts.empty')} />
            ) : (
              <>
                <p className="muted observation-agg__note" data-testid="observation-alerts-count">
                  {/* More open alerts than the server considered: the total is a lower bound. */}
                  {t(
                    live.truncated.alerts
                      ? 'observation.alerts.openCountLowerBound'
                      : 'observation.alerts.openCount',
                    { count: live.counts.openAlerts, shown: live.alerts.length },
                  )}
                </p>
                <AlertTable
                  label={openLabel}
                  alerts={live.alerts}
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
          {props.resolved.length === 0 ? (
            <EmptyState size="compact" title={t('observation.alerts.empty')} />
          ) : (
            <AlertTable
              label={resolvedLabel}
              alerts={props.resolved}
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
