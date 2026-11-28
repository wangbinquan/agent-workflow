// RFC-630 proposal §5.4 (design/RFC-630-observability-scope-aspect-navigation) — the lists of one
// task or case:
//   · every gate round: stage, kind, round, when the wait began, how long, outcome, comments or
//     questions, the handler when the viewer may see people. The rounds of the tasks it started
//     are listed and marked "在子任务里" (with a link to that task when the viewer may see it);
//     they count toward waiting time only. A round still waiting has "去处理";
//   · the human operations; the alerts of the unit; its recovery records.
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type {
  ObservationAlert,
  ObservationGateRoundRow,
  ObservationOperationRow,
  ObservationRecoveryRow,
  ObservationUnitDetail,
} from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { OwnerLabel } from '@/components/OwnerLabel'
import { StatusChip } from '@/components/StatusChip'
import { TableViewport } from '@/components/TableViewport'
import { CardNote } from './capabilityCardParts'
import { AlertRuleName, AlertSeverityChip } from './AlertsCard'
import { DASH, count, duration, shortDateTime, type Translate } from './observationFormat'
import { gateName, onlyName, operationName, type ObservationNaming } from './observationNames'
import {
  observationLink,
  observationTimeAndPeriodOf,
  type ObservationSearch,
} from './observationSearch'
import { gateOutcomeName } from './UnitTimeline'
import { handleTargetOf, type UnitHandleTarget } from './unitViewModel'

function identityOf(detail: ObservationUnitDetail, userId: string) {
  return detail.identities.find((identity) => identity.id === userId) ?? null
}

/** A person, or "任务成员" for a viewer who may not see people (proposal §5.5). */
function Person(props: { detail: ObservationUnitDetail; userId: string | null }) {
  const { t } = useTranslation()
  if (props.detail.viewerScope === 'own') return <>{t('observation.live.members')}</>
  if (props.userId === null) return <>{DASH}</>
  return <OwnerLabel ownerUserId={props.userId} owner={identityOf(props.detail, props.userId)} />
}

function HandleLink({ target }: { target: UnitHandleTarget }) {
  const { t } = useTranslation()
  const label = t('observation.unit.gateRounds.handle')
  if (target.to === '/reviews')
    return (
      <Link className="btn btn--sm" to="/reviews">
        {label}
      </Link>
    )
  if (target.to === '/reviews/$nodeRunId')
    return (
      <Link className="btn btn--sm" to="/reviews/$nodeRunId" params={target.params}>
        {label}
      </Link>
    )
  if (target.to === '/tasks/$id')
    return (
      <Link className="btn btn--sm" to="/tasks/$id" params={target.params} search={target.search}>
        {label}
      </Link>
    )
  return (
    <Link className="btn btn--sm" to="/tasks/employee-cases/$caseId" params={target.params}>
      {label}
    </Link>
  )
}

function roundOrdinal(round: ObservationGateRoundRow, t: Translate): string {
  return round.void
    ? t('observation.unit.gateRounds.void')
    : t('observation.live.round', { ordinal: round.ordinal })
}

export function GateRoundsCard(props: {
  detail: ObservationUnitDetail
  rounds: readonly ObservationGateRoundRow[]
  title: string
  /** Rounds still waiting get "去处理" (human steps). */
  handle: boolean
  search: ObservationSearch
}) {
  const { t, i18n } = useTranslation()
  const { detail, search } = props
  const language = i18n.language
  const naming: ObservationNaming = {
    t,
    language,
    identities: detail.identities,
    type: detail.unit.type,
  }
  const inherited = props.rounds.some((round) => round.inherited)
  return (
    <Card
      title={props.title}
      header={inherited ? <CardNote>{t('observation.unit.gateRounds.hint')}</CardNote> : undefined}
      data-testid="observation-unit-gate-rounds"
    >
      {props.rounds.length === 0 ? (
        <EmptyState size="compact" title={t('observation.unit.gateRounds.empty')} />
      ) : (
        <TableViewport label={props.title} minWidth="lg">
          <table className="data-table data-table--compact" aria-label={props.title}>
            <thead>
              <tr>
                <th scope="col">{t('observation.unit.gateRounds.col.stage')}</th>
                <th scope="col">{t('observation.unit.gateRounds.col.kind')}</th>
                <th scope="col">{t('observation.unit.gateRounds.col.ordinal')}</th>
                <th scope="col" className="viz-num">
                  {t('observation.unit.gateRounds.col.openedAt')}
                </th>
                <th scope="col" className="viz-num">
                  {t('observation.unit.gateRounds.col.waited')}
                </th>
                <th scope="col">{t('observation.unit.gateRounds.col.outcome')}</th>
                <th scope="col" className="viz-num">
                  {t('observation.unit.gateRounds.col.items')}
                </th>
                <th scope="col">{t('observation.unit.gateRounds.col.decider')}</th>
              </tr>
            </thead>
            <tbody>
              {props.rounds.map((round, index) => {
                const waiting = round.closedAt === null && !round.void
                const target = props.handle ? handleTargetOf(round, detail.unit) : null
                return (
                  <tr
                    key={`${round.stageKey}\u0000${round.kind}\u0000${round.openedAt}\u0000${index}`}
                    data-inherited={round.inherited ? 'true' : undefined}
                  >
                    <th scope="row">
                      {onlyName(
                        { kind: 'stage', key: round.stageKey, label: round.stageLabel },
                        naming,
                      )}
                      {round.inherited ? (
                        <span className="observation-unit__in-child">
                          {' '}
                          {round.child === null ? (
                            <span className="muted">
                              {t('observation.unit.gateRounds.inChild')}
                            </span>
                          ) : (
                            <Link
                              className="link"
                              title={round.child.name}
                              {...observationLink({
                                type: round.child.type,
                                unit: round.child.id,
                                aspect: search.aspect,
                                ...observationTimeAndPeriodOf(search),
                              })}
                            >
                              {t('observation.unit.gateRounds.inChild')}
                            </Link>
                          )}
                        </span>
                      ) : null}
                    </th>
                    <td>{gateName(round.kind, t)}</td>
                    <td>{roundOrdinal(round, t)}</td>
                    <td className="viz-num">{shortDateTime(round.openedAt, language)}</td>
                    <td className="viz-num">
                      {duration((round.closedAt ?? detail.asOf) - round.openedAt, t)}
                    </td>
                    <td>
                      {waiting ? (
                        <span className="observation-unit__waiting">
                          <StatusChip kind="warn">
                            {t('observation.unit.gateRounds.waiting')}
                          </StatusChip>
                          {target === null ? null : <HandleLink target={target} />}
                        </span>
                      ) : round.outcome === null ? (
                        DASH
                      ) : (
                        gateOutcomeName(round.outcome, t)
                      )}
                    </td>
                    <td className="viz-num">
                      {count(round.kind === 'clarify' ? round.questions : round.comments, language)}
                    </td>
                    <td>
                      <Person detail={detail} userId={round.deciderUserId} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </TableViewport>
      )}
    </Card>
  )
}

export function OperationsCard(props: {
  detail: ObservationUnitDetail
  operations: readonly ObservationOperationRow[]
}) {
  const { t, i18n } = useTranslation()
  const title = t('observation.unit.operations.title')
  return (
    <Card title={title} data-testid="observation-unit-operations">
      {props.operations.length === 0 ? (
        <EmptyState size="compact" title={t('observation.unit.operations.empty')} />
      ) : (
        <TableViewport label={title} minWidth="md">
          <table className="data-table data-table--compact" aria-label={title}>
            <thead>
              <tr>
                <th scope="col">{t('observation.unit.operations.col.action')}</th>
                <th scope="col">{t('observation.unit.operations.col.actor')}</th>
                <th scope="col" className="viz-num">
                  {t('observation.unit.operations.col.firstAt')}
                </th>
                <th scope="col" className="viz-num">
                  {t('observation.unit.operations.col.lastAt')}
                </th>
              </tr>
            </thead>
            <tbody>
              {props.operations.map((operation, index) => (
                <tr key={`${operation.action}\u0000${operation.firstAt}\u0000${index}`}>
                  <th scope="row">{operationName(operation.action, t)}</th>
                  <td>
                    <Person detail={props.detail} userId={operation.actorUserId} />
                  </td>
                  <td className="viz-num">{shortDateTime(operation.firstAt, i18n.language)}</td>
                  <td className="viz-num">{shortDateTime(operation.lastAt, i18n.language)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableViewport>
      )}
    </Card>
  )
}

export function UnitAlertsCard({ alerts }: { alerts: readonly ObservationAlert[] }) {
  const { t, i18n } = useTranslation()
  const title = t('observation.unit.alerts.title')
  return (
    <Card title={title} data-testid="observation-unit-alerts">
      {alerts.length === 0 ? (
        <EmptyState size="compact" title={t('observation.unit.alerts.empty')} />
      ) : (
        <TableViewport label={title} minWidth="md">
          <table className="data-table data-table--compact" aria-label={title}>
            <thead>
              <tr>
                <th scope="col">{t('observation.alerts.col.rule')}</th>
                <th scope="col">{t('observation.alerts.col.severity')}</th>
                <th scope="col" className="viz-num">
                  {t('observation.alerts.col.detectedAt')}
                </th>
                <th scope="col">{t('observation.alerts.col.status')}</th>
              </tr>
            </thead>
            <tbody>
              {alerts.map((alert) => (
                <tr key={alert.id}>
                  <th scope="row">
                    <AlertRuleName rule={alert.rule} />
                  </th>
                  <td>
                    <AlertSeverityChip severity={alert.severity} />
                  </td>
                  <td className="viz-num">{shortDateTime(alert.detectedAt, i18n.language)}</td>
                  <td>
                    {alert.resolvedAt === null ? (
                      <StatusChip kind="danger">{t('observation.alerts.state.open')}</StatusChip>
                    ) : (
                      <StatusChip kind="neutral">
                        {t('observation.alerts.state.resolved')}
                      </StatusChip>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableViewport>
      )}
    </Card>
  )
}

export function RecoveryCard({ recovery }: { recovery: readonly ObservationRecoveryRow[] }) {
  const { t, i18n } = useTranslation()
  const title = t('observation.unit.recovery.title')
  return (
    <Card title={title} data-testid="observation-unit-recovery">
      {recovery.length === 0 ? (
        <EmptyState size="compact" title={t('observation.unit.recovery.empty')} />
      ) : (
        <TableViewport label={title} minWidth="sm">
          <table className="data-table data-table--compact" aria-label={title}>
            <thead>
              <tr>
                <th scope="col">{t('observation.unit.recovery.col.kind')}</th>
                <th scope="col" className="viz-num">
                  {t('observation.unit.recovery.col.at')}
                </th>
              </tr>
            </thead>
            <tbody>
              {recovery.map((entry, index) => (
                <tr key={`${entry.kind}\u0000${entry.at}\u0000${index}`}>
                  <th scope="row">
                    <code>{entry.kind}</code>
                  </th>
                  <td className="viz-num">{shortDateTime(entry.at, i18n.language)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableViewport>
      )}
    </Card>
  )
}
