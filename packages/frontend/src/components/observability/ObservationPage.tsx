// RFC-630 §9.2 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the page
// "运行观测与统计", top to bottom:
//
//   the header (title, "数据截至 …", refresh) · the scope bar · the time row · the seven aspect tabs ·
//   the basis sentence and the data notes (the only place on the page for either) · the content:
//   `UnitView` for one task or case, `AggregateView` (or the records) for every other scope.
//
// The summary is fetched once here and shared by the six statistic aspects: switching aspect or
// "按…看" dimension asks the server nothing. The end of the window (the anchor) moves only when the
// page opens, the time range changes or "刷新" is pressed, so the numbers before and after a
// drill-down are the same batch. A response is shown only for the scope it answers. Once the server
// says the viewer may see only their own tasks, the address is validated again for such a viewer
// (no owner filter, no handler breakdown).
//
// "数据截至" is the time the numbers on screen were computed at — the `asOf` of the response they
// come from (the summary; the table on the records aspect; the unit, which an unfinished one
// refreshes every 30 seconds) — not the anchor, which is only where the window ends.
import { useEffect, useRef, type ReactElement } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  OBSERVATION_ASPECTS,
  OBSERVATION_RECENT_UNITS,
  OBSERVATION_UNIT_LIMIT,
  observationLevel,
  type ObservationAspect,
} from '@agent-workflow/shared'
import { ApiError } from '@/api/client'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { PageHeader } from '@/components/PageHeader'
import { TabBar, tabDomIds } from '@/components/TabBar'
import { AggregateView, RecordsView } from './AggregateView'
import type { ObservationScopesArgs } from './observationClient'
import { count, dateTime, scopeWords } from './observationFormat'
import { pageLink, positionSearch } from './observationLinks'
import {
  observationArgs,
  useObservationAnchor,
  useObservationCalls,
  useObservationFetching,
  useObservationScopes,
  useObservationSummary,
  useObservationUnit,
  useObservationUnits,
} from './observationQueries'
import {
  observationPositionOf,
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
  const { anchor, refresh } = useObservationAnchor(raw)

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
  // breakdown, so the address is validated again once the server has said so.
  const viewerScope = scopes.data?.viewerScope ?? unitDetail?.viewerScope ?? 'all'
  const validated = viewerScope === 'own' ? validateObservationSearch(raw, 'own') : raw
  const adjusted = !sameObservationSearch(validated, raw)
  const search = adjusted ? validated : raw
  const args = adjusted ? observationArgs(search, anchor) : base
  const { onSearch } = props
  const replaced = useRef<string | null>(null)
  useEffect(() => {
    if (!adjusted) return
    // Replace the address once per correction, not on every render until the router catches up.
    const key = JSON.stringify(validated)
    if (replaced.current === key) return
    replaced.current = key
    onSearch(validated, { replace: true })
  }, [adjusted, validated, onSearch])

  const summary = useObservationSummary(args.summary)
  const summaryData = summary.data
  const position = observationPositionOf(search)
  const level = observationLevel(position)
  const aspect = search.aspect
  // The records' own table, read for its `asOf` (the table asks for the same key: one request).
  const units = useObservationUnits(aspect === 'records' ? args.units : null)
  const calls = useObservationCalls(aspect === 'records' ? args.calls : null)
  const { noun } = scopeWords(position.type, t)
  const shownScope = summaryData?.viewerScope ?? unitDetail?.viewerScope ?? scopes.data?.viewerScope
  // Any statistic of the page: after another filter, search, sort or page of a table the rows
  // of the previous reading stay until the new ones arrive, and "正在刷新…" says they are being
  // replaced (the unit view's own call table included).
  const fetching = useObservationFetching()
  const go = (next: ObservationSearch) => onSearch(next)
  const ids = tabDomIds('observation-aspect', aspect)
  const asOf =
    level === 'unit'
      ? unitDetail?.asOf
      : aspect === 'records'
        ? (units.data?.asOf ?? calls.data?.asOf)
        : summaryData?.asOf

  const when = (at: number) => dateTime(at, language)
  const window = observationWindow(search, anchor)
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
  else if (summaryData === undefined && summary.query.error && notFound(summary.query.error)) {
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
    content = summary.query.error ? (
      <ErrorBanner error={summary.query.error} onRetry={() => void summary.query.refetch()} />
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

  return (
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
        {scopes.data?.partial === true ? (
          // The pickers of the bar list counts; past the limit they are of the newest units only.
          <p className="muted observation-page__recent" data-testid="observation-scopes-partial">
            {t('observation.scope.partial', { limit: count(OBSERVATION_UNIT_LIMIT, language) })}
          </p>
        ) : null}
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
          viewerScope={shownScope}
          type={position.type}
        />
        {/* Only one wrapper of the workflow: its own rounds, shards and span, on every aspect. */}
        {level !== 'unit' && summaryData !== undefined ? (
          <WrapperFactsCard summary={summaryData} />
        ) : null}
        {content}
      </div>
    </div>
  )
}
