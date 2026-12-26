// RFC-630 §9.2 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the page
// "运行观测与统计", top to bottom:
//
//   the header (title, "数据截至 …", refresh) · the scope bar · the time row · the seven aspect tabs ·
//   the basis sentence and the data notes (the only place on the page for either) · the content:
//   `UnitView` for one task or case, `AggregateView` (or the records) for every other scope.
//
// The summary is fetched once here and shared by the six statistic aspects. A response is shown only
// for the scope it answers. Once the server says the viewer may see only their own tasks, the
// address is validated again for such a viewer (no owner filter, no handler breakdown).
//
// "数据截至" is the time the numbers on screen were computed at — the `asOf` of the response they
// come from (the summary; the table on the records aspect; the unit, which an unfinished one
// refreshes every 30 seconds) — not the anchor, which is only where the window ends.
//
// RFC-633 (design/RFC-633-observability-complete-live-statistics/) — every number covers every unit
// of the window, and the page follows the data while it is open (superseding RFC-630 §5.9's "one
// batch until 刷新"):
//   · the page listens on `/ws/observation` (`useObservationLiveRefresh`) and shares what the
//     channel says through `ObservationLiveContext`; the time row says "实时 · 更新于 hh:mm:ss", or
//     "统计延迟（约 x 秒）" when the background statistics lag;
//   · a custom period is computed by a background statistic job: its progress bar with "取消"
//     until it has numbers, then the numbers with "统计于 hh:mm", and "统计之后有新变化" with
//     "重新统计" when the window changed after; its tables are read directly;
//   · a window the history backfill has not reached says "历史统计建立中 x%" where the numbers would
//     be; a window wholly before the 366-day retention has none at all.
import { useEffect, useRef, type ReactElement } from 'react'
import { Link, useRouterState } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  OBSERVATION_ASPECTS,
  OBSERVATION_RECENT_UNITS,
  observationLevel,
  type ObservationAspect,
  type ObservationCoverage,
} from '@agent-workflow/shared'
import { ApiError } from '@/api/client'
import { EmptyState } from '@/components/EmptyState'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { CapabilityEntry } from '@/features/review-experiments/CapabilityEntry'
import { PageHeader } from '@/components/PageHeader'
import { TabBar, tabDomIds } from '@/components/TabBar'
import { useLastResolvedPermissions } from '@/hooks/useActor'
import { ownPageHref } from '@/lib/page-location'
import { AggregateView, RecordsView } from './AggregateView'
import type { ObservationScopesArgs } from './observationClient'
import { ObservationQueryError } from './ObservationCoverage'
import { ObservationFreshness, observationLagMs } from './ObservationFreshness'
import { dateTime, scopeWords } from './observationFormat'
import { ObservationJobNotes, ObservationJobPanel } from './ObservationJob'
import { pageLink, positionSearch } from './observationLinks'
import { ObservationLiveContext, useObservationLiveRefresh } from './observationLive'
import {
  observationArgs,
  useObservationAnchor,
  useObservationCalls,
  useObservationFetching,
  useObservationScopes,
  useObservationStatistics,
  useObservationUnit,
  useObservationUnits,
} from './observationQueries'
import {
  observationPositionOf,
  observationRetentionOf,
  observationWindow,
  validateObservationSearch,
  withAspect,
  type ObservationSearch,
} from './observationSearch'
import { ObservationNotes } from './ObservationNotes'
import { ObservationScopeBar } from './ObservationScopeBar'
import { ObservationTimeRow } from './ObservationTimeRow'
import { WrapperFactsCard } from './TypeFactsCards'
import { UnitView } from './UnitView'

/** Two searches that say the same thing, whatever order their fields came in. */
export function sameObservationSearch(a: ObservationSearch, b: ObservationSearch): boolean {
  const left = a as unknown as Record<string, unknown>
  const right = b as unknown as Record<string, unknown>
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) if (left[key] !== right[key]) return false
  return true
}

const notFound = (error: unknown) => error instanceof ApiError && error.status === 404

export function ObservationPage(props: {
  search: ObservationSearch
  onSearch: (next: ObservationSearch, options?: { readonly replace?: boolean }) => void
}): ReactElement {
  const { t, i18n } = useTranslation()
  const raw = props.search
  const language = i18n.language
  const { anchor, refresh, refreshedAt } = useObservationAnchor(raw)

  // One unit is asked for by its id alone; its answer names the capability it belongs to.
  const base = observationArgs(raw, anchor)
  const unitQuery = useObservationUnit(base.unit)
  const unitDetail = unitQuery.data?.kind === 'detail' ? unitQuery.data.detail : undefined
  const rawPosition = observationPositionOf(raw)
  const scopesArgs: ObservationScopesArgs = {
    position: {
      type: rawPosition.type,
      capability:
        rawPosition.capability ??
        (rawPosition.unit !== null ? (unitDetail?.scope.capability?.id ?? null) : null),
      unit: null,
    },
    window: base.window,
  }
  const scopes = useObservationScopes(scopesArgs)

  // What this viewer may be offered: a viewer of their own tasks has no owner filter or handler
  // breakdown, so the address is validated again once the server has said so. A window the
  // statistics do not cover yet is refused before the server says it (RFC-633 §6): then what the
  // account was last known to be allowed stands in, so the page is not laid out for a viewer of
  // everything. Only a resolved answer does — while it is unknown the address is left as it is.
  const authority = useLastResolvedPermissions()
  const ownOnly = authority.resolved && !authority.permissions.has('tasks:read:all')
  const viewerScope =
    scopes.data?.viewerScope ??
    unitDetail?.viewerScope ??
    (scopes.error !== null && ownOnly ? 'own' : 'all')
  const validated = viewerScope === 'own' ? validateObservationSearch(raw, 'own') : raw
  const adjusted = !sameObservationSearch(validated, raw)
  const search = adjusted ? validated : raw
  const args = viewerScope === 'own' ? observationArgs(search, anchor, viewerScope) : base
  const { onSearch } = props
  // True as soon as a navigation to another page is pending; this page is still mounted then, and
  // a correction of its address would undo the user's click.
  const leaving = useRouterState({
    select: (state) => ownPageHref(state.location, '/observability') === null,
  })
  const replaced = useRef<string | null>(null)
  useEffect(() => {
    if (!adjusted || leaving) return
    // Replace the address once per correction, not on every render until the router catches up.
    const key = JSON.stringify(validated)
    if (replaced.current === key) return
    replaced.current = key
    onSearch(validated, { replace: true })
  }, [adjusted, leaving, validated, onSearch])

  const position = observationPositionOf(search)
  const level = observationLevel(position)
  const aspect = search.aspect
  const window = observationWindow(search, anchor)
  // RFC-633 §7.1: a window wholly before the retention has no numbers left to read.
  const outside = level !== 'unit' && observationRetentionOf(window, anchor) === 'outside'
  const statistics = useObservationStatistics(outside ? null : args.summary)
  const summaryData = statistics.summary
  const job = statistics.job
  // The records' own table, read for its `asOf` (the table asks for the same key: one request).
  const units = useObservationUnits(aspect === 'records' && !outside ? args.units : null)
  const calls = useObservationCalls(aspect === 'records' && !outside ? args.calls : null)
  const { noun } = scopeWords(position.type, t)
  const shownScope = summaryData?.viewerScope ?? unitDetail?.viewerScope ?? scopes.data?.viewerScope
  const live = useObservationLiveRefresh({ enabled: true, viewerScope: shownScope })
  // Any statistic of the page: after another filter, search, sort or page of a table the rows
  // of the previous reading stay until the new ones arrive, and "正在刷新…" says they are being
  // replaced (the unit view's own call table included); so does "刷新" until what it asked for
  // arrives. The refetches the page makes by itself do not (RFC-633).
  const fetching = useObservationFetching(refreshedAt)
  const go = (next: ObservationSearch) => onSearch(next)
  const ids = tabDomIds('observation-aspect', aspect)
  const asOf =
    level === 'unit'
      ? unitDetail?.asOf
      : aspect === 'records'
        ? (units.data?.asOf ?? calls.data?.asOf)
        : summaryData?.asOf
  // How complete the statistics behind the page are, from whichever answer is on screen.
  const coverage: ObservationCoverage | undefined =
    level === 'unit'
      ? unitDetail?.coverage
      : (summaryData?.coverage ??
        units.data?.coverage ??
        calls.data?.coverage ??
        scopes.data?.coverage)

  const when = (at: number) => dateTime(at, language)
  const basis =
    level === 'unit'
      ? null
      : position.type === 'platform'
        ? t('observation.page.basis.platform')
        : search.range === 'custom'
          ? t('observation.page.basis.custom', {
              from: when(window.from),
              to: when(window.to),
              noun,
            })
          : t('observation.page.basis.preset', {
              range: t(`observation.range.${search.range}`),
              noun,
            })

  let content: ReactElement
  if (level === 'unit') content = <UnitView search={search} onSearch={onSearch} />
  else if (outside)
    content = (
      <EmptyState
        title={t('observation.coverage.outsideTitle')}
        description={t('observation.coverage.outside')}
        data-testid="observation-outside-retention"
      />
    )
  else if (summaryData === undefined && notFound(statistics.error)) {
    // A capability that cannot be found (or may not be seen): say so, and offer the level above.
    const up = pageLink(
      positionSearch(search, { type: position.type, capability: null, unit: null }, viewerScope),
    )
    content = (
      <NoticeBanner
        tone="info"
        testid="observation-not-found"
        action={
          <Link className="btn btn--sm" to={up.to} search={up.search}>
            {t('observation.notFound.up')}
          </Link>
        }
      >
        {t('observation.notFound.capability')}
      </NoticeBanner>
    )
  } else if (aspect === 'records')
    // The tables of a custom period are read directly, without waiting for its job.
    content = (
      <RecordsView
        search={search}
        onSearch={go}
        viewerScope={viewerScope}
        args={args}
        summary={summaryData}
      />
    )
  else if (summaryData === undefined)
    content =
      job !== null ? (
        <ObservationJobPanel
          view={job}
          error={statistics.error}
          onRetry={statistics.retry}
          noun={noun}
        />
      ) : statistics.error ? (
        <ObservationQueryError error={statistics.error} onRetry={statistics.retry} />
      ) : (
        <LoadingState label={t('observation.page.computing')} />
      )
  else {
    const reason = summaryData.notApplicable[aspect]
    content =
      reason === undefined ? (
        <AggregateView
          search={search}
          onSearch={go}
          viewerScope={viewerScope}
          args={args}
          summary={summaryData}
          actual={statistics.actual}
          pending={statistics.pending}
        />
      ) : (
        <NoticeBanner
          tone="info"
          title={t('observation.notApplicable.title')}
          testid="observation-not-applicable"
        >
          {t(`observation.notApplicable.${reason}`)}
        </NoticeBanner>
      )
  }

  const records = pageLink(withAspect(search, 'records', viewerScope))
  const status =
    level === 'unit' || outside ? null : job !== null ? (
      <ObservationFreshness mode="job" computedAt={job.computedAt} />
    ) : (
      <ObservationFreshness
        mode="live"
        asOf={asOf}
        lagMs={observationLagMs(coverage, asOf, live.lag)}
      />
    )

  return (
    <ObservationLiveContext.Provider value={live}>
      <div className="page" data-testid="observation-page">
        <PageHeader
          title={t('observation.page.title')}
          meta={
            asOf === undefined ? undefined : (
              <span className="muted" data-testid="observation-as-of">
                {t('observation.page.asOf', { time: when(asOf) })}
              </span>
            )
          }
          actions={
            <>
              {level !== 'unit' && !outside && <CapabilityEntry window={args.window} />}
              {fetching ? (
                <span className="muted" role="status" aria-live="polite">
                  {t('observation.page.refreshing')}
                </span>
              ) : null}
              <button
                type="button"
                className="btn btn--sm"
                onClick={refresh}
                title={t('observation.page.autoRefresh', { noun })}
              >
                {t('observation.page.refresh')}
              </button>
            </>
          }
        />
        <div className="stack--sm observation-page__controls">
          <ObservationScopeBar
            search={search}
            onSearch={go}
            viewerScope={viewerScope}
            scopes={scopes.data}
            summary={summaryData}
            unit={unitDetail}
          />
          {level === 'capability' && position.type !== 'platform' ? (
            <p className="muted observation-page__recent">
              {t('observation.scope.recent', { count: OBSERVATION_RECENT_UNITS })}{' '}
              <Link className="link" to={records.to} search={records.search}>
                {t('observation.aspect.go.records')}
              </Link>
            </p>
          ) : null}
          <ObservationTimeRow
            search={search}
            onSearch={go}
            viewerScope={viewerScope}
            anchor={anchor}
            future={args.future}
            summary={summaryData}
            status={status}
          />
        </div>
        <TabBar<ObservationAspect>
          tabs={OBSERVATION_ASPECTS.map((key) => ({
            key,
            label: t(`observation.aspect.${key}`),
            testid: `observation-aspect-${key}`,
          }))}
          active={aspect}
          onSelect={(next) => go(withAspect(search, next, viewerScope))}
          ariaLabel={t('observation.aspect.label')}
          idPrefix="observation-aspect"
        />
        <div
          role="tabpanel"
          id={ids.panelId}
          aria-labelledby={ids.tabId}
          aria-busy={fetching}
          className="stack--md observation-page__panel"
        >
          {basis === null ? null : (
            <p className="muted observation-page__basis" data-testid="observation-basis">
              {basis}
            </p>
          )}
          <ObservationNotes
            note={level === 'unit' ? unitDetail?.note : summaryData?.note}
            coverage={coverage}
            viewerScope={shownScope}
            type={position.type}
          />
          {/* The job behind the numbers on screen: out of date, or a new run computing. */}
          {job !== null && summaryData !== undefined ? <ObservationJobNotes view={job} /> : null}
          {/* Only one wrapper of the workflow: its own rounds, shards and span, on every aspect. */}
          {level !== 'unit' && summaryData !== undefined ? (
            <WrapperFactsCard summary={summaryData} />
          ) : null}
          {content}
        </div>
      </div>
    </ObservationLiveContext.Provider>
  )
}
