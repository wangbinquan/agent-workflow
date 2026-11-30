// RFC-630 proposal §5.5 item 2 — "现在在等谁" at the top of the human aspect: every human gate that
// is open right now, the longest waiting first, not limited by the time range. A row leads to that
// task's or case's own human aspect. Who it waits for is a name only for viewers who may see every
// task; everyone else reads "任务成员" (any member can handle it).
//
// RFC-633 §8.6: every open gate is listed — a page at a time, with page numbers (`Pagination`);
// there is no "the longest 50" any more.
import type { ReactElement } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type { ObservationLive, ObservationViewerScope } from '@agent-workflow/shared'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { LoadingState } from '@/components/LoadingState'
import { OwnerLabel } from '@/components/OwnerLabel'
import { Pagination } from '@/components/Pagination'
import { TableViewport } from '@/components/TableViewport'
import { shouldRowNavigate } from '@/lib/row-nav'
import { CapabilityName } from './CapabilityName'
import { ObservationQueryError } from './ObservationCoverage'
import { duration } from './observationFormat'
import { pageLink, positionSearch, unitPosition } from './observationLinks'
import { gateName, onlyName } from './observationNames'
import type { ObservationSearch } from './observationSearch'

/** The number of pages of a paged list; one even when it is empty. */
export function pageCountOf(page: { readonly total: number; readonly pageSize: number }): number {
  return Math.max(1, Math.ceil(page.total / Math.max(1, page.pageSize)))
}

export function WaitingList(props: {
  /** Undefined while it loads (or after an error). */
  live: ObservationLive | undefined
  error: unknown
  onRetry: () => void
  /** Another page of the list; absent where the list is not paged. */
  onPage?: (page: number) => void
  search: ObservationSearch
  viewerScope: ObservationViewerScope
}): ReactElement {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { live } = props
  const title = t('observation.live.waitingTitle')
  let body: ReactElement
  if (live === undefined)
    body = props.error ? (
      <ObservationQueryError error={props.error} onRetry={props.onRetry} size="compact" />
    ) : (
      <LoadingState size="compact" />
    )
  else if (live.waiting.total === 0)
    body = <EmptyState size="compact" title={t('observation.live.waitingEmpty')} />
  else {
    const naming = {
      t,
      language: i18n.language,
      identities: live.identities,
      type: props.search.type ?? null,
    }
    const pages = pageCountOf(live.waiting)
    body = (
      <div className="stack--sm">
        <p className="muted observation-agg__note" data-testid="observation-waiting-count">
          {t('observation.live.waitingCount', { count: live.waiting.total })}
        </p>
        <TableViewport label={title} minWidth="lg">
          <table className="data-table data-table--compact" aria-label={title}>
            <thead>
              <tr>
                <th scope="col">{t('observation.live.col.unit')}</th>
                <th scope="col">{t('observation.live.col.capability')}</th>
                <th scope="col">{t('observation.live.col.stage')}</th>
                <th scope="col">{t('observation.live.col.kind')}</th>
                <th scope="col" className="viz-num">
                  {t('observation.live.col.since')}
                </th>
                <th scope="col">{t('observation.live.col.handler')}</th>
              </tr>
            </thead>
            <tbody>
              {live.waiting.items.map((row) => {
                const link = pageLink(
                  positionSearch(
                    props.search,
                    unitPosition(row.unit, row.capability.id),
                    props.viewerScope,
                    'human',
                  ),
                )
                const named = live.viewerScope === 'all' && row.handlerUserId !== null
                return (
                  <tr
                    key={`${row.unit.id}:${row.stageKey}:${row.kind}:${row.ordinal}`}
                    className="data-table__row"
                    onClick={(event) => {
                      if (shouldRowNavigate(event)) void navigate(link)
                    }}
                  >
                    <th scope="row" className="observation-agg__name">
                      <Link className="data-table__link" to={link.to} search={link.search}>
                        {row.unit.name}
                      </Link>
                    </th>
                    <td>
                      <CapabilityName capability={row.capability} />
                    </td>
                    <td>
                      {onlyName(
                        { kind: 'stage', key: row.stageKey, label: row.stageLabel },
                        naming,
                      )}
                    </td>
                    <td>
                      {gateName(row.kind, t)}
                      {row.ordinal > 0 ? (
                        <span className="observation-agg__sub">
                          {t('observation.live.round', { ordinal: row.ordinal })}
                        </span>
                      ) : null}
                    </td>
                    <td className="viz-num">{duration(Math.max(0, live.asOf - row.since), t)}</td>
                    <td>
                      {named ? (
                        <OwnerLabel
                          ownerUserId={row.handlerUserId}
                          owner={
                            live.identities.find((identity) => identity.id === row.handlerUserId) ??
                            null
                          }
                        />
                      ) : (
                        t('observation.live.members')
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </TableViewport>
        {pages > 1 && props.onPage !== undefined ? (
          <Pagination
            page={live.waiting.page}
            pageCount={pages}
            onPageChange={props.onPage}
            data-testid="observation-waiting-pages"
          />
        ) : null}
      </div>
    )
  }
  return (
    <Card
      title={title}
      header={<p className="muted observation-agg__note">{t('observation.live.waitingHint')}</p>}
      data-testid="observation-waiting"
    >
      {body}
    </Card>
  )
}
