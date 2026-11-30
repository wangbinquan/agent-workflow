// RFC-630 proposal §5.2 — everything under the aspect tabs when the scope is not one unit, in the
// same order on every aspect:
//
//   "right now" (the overview's strip, the human aspect's waiting list) · the workgroup's mode ·
//   the tiles · the hints (overview) · the split beside the trend · the stage overview · the
//   "按…看" card · the aspect's own common cards (actual spend, alerts) · the type-specific cards.
//
// The records aspect is the unit table at whole-run grain and the call table otherwise
// (`RecordsView`). All statistic aspects read the one summary the page fetched; "right now" is
// fetched here, every 30 seconds while the page is visible, only on the overview, human and
// stability aspects and never with a part filter (`observationLiveEnabled`).
//
// RFC-633: the waiting list, the open alerts and the resolved alerts are read a page at a time;
// the pages are this view's own state and start again at the first when the scope changes. For a
// custom period the actual spend is the one its statistic job computed with the summary.
import { useState, type ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ObservationActual,
  ObservationMetricId,
  ObservationSummary,
  ObservationViewerScope,
} from '@agent-workflow/shared'
import { EmptyState } from '@/components/EmptyState'
import { ActualSpendCard } from './ActualSpendCard'
import { AlertsCard } from './AlertsCard'
import { aspectCards } from './aspectSpec'
import { BreakdownCard } from './BreakdownCard'
import { CallsTable } from './CallsTable'
import { CapabilityCards, ScopeFacts } from './CapabilityCards'
import { HintsCard } from './HintsCard'
import { LiveStrip } from './LiveStrip'
import { pageLink, positionSearch, unitPosition, withFields } from './observationLinks'
import {
  observationLiveEnabled,
  useObservationActual,
  useObservationCalls,
  useObservationLive,
  useObservationResolvedAlerts,
  type ObservationArgs,
} from './observationQueries'
import {
  observationOnlyOf,
  observationPositionOf,
  rowDrillable,
  withOnly,
  type ObservationSearch,
} from './observationSearch'
import { ObservationSplit } from './ObservationSplit'
import { ObservationTiles } from './ObservationTiles'
import { ObservationTrend } from './ObservationTrend'
import { StageOverview } from './StageOverview'
import { UnitsTable } from './UnitsTable'
import { WaitingList } from './WaitingList'

export interface AggregateViewProps {
  readonly search: ObservationSearch
  readonly onSearch: (next: ObservationSearch) => void
  readonly viewerScope: ObservationViewerScope
  readonly args: ObservationArgs
  readonly summary: ObservationSummary
  /**
   * RFC-633: the actual spend a statistic job computed with the summary (null: none for this
   * scope); undefined where the card reads it itself.
   */
  readonly actual?: ObservationActual | null
  /** RFC-633: the summary on screen is a moment old while another dimension is read. */
  readonly pending?: boolean
}

/** The records aspect above one unit: the unit table at whole-run grain, the call table otherwise. */
export function RecordsView(props: {
  search: ObservationSearch
  onSearch: (next: ObservationSearch) => void
  viewerScope: ObservationViewerScope
  args: ObservationArgs
  /** The summary of the same scope, for the totals under the call table; undefined while it loads. */
  summary: ObservationSummary | undefined
}): ReactElement {
  const { search, viewerScope, args } = props
  const calls = useObservationCalls(args.calls)
  if (args.units !== null)
    return (
      <UnitsTable
        search={search}
        onSearch={props.onSearch}
        viewerScope={viewerScope}
        args={args.units}
      />
    )
  const totals = props.summary?.totals
  return (
    <CallsTable
      page={calls.data}
      loading={calls.query.isLoading}
      error={calls.query.error}
      onRetry={() => void calls.query.refetch()}
      showUnit
      pageNumber={search.page ?? 1}
      onPage={(page) =>
        props.onSearch(withFields(search, { page: page <= 1 ? undefined : page }, viewerScope))
      }
      // Inside one capability's scope a call's unit is of that capability: the address keeps it.
      unitLink={(unit) =>
        pageLink(
          positionSearch(
            search,
            unitPosition(unit, observationPositionOf(search).capability),
            viewerScope,
          ),
        )
      }
      {...(totals === undefined
        ? {}
        : {
            totals: {
              calls: totals.calls,
              tokens: totals.tokens,
              costNano: totals.costNano,
              unpriced: totals.unpricedCalls > 0,
            },
          })}
    />
  )
}

interface ListPages {
  /** The scope the pages are of: another scope starts every list at its first page. */
  readonly of: string
  readonly waiting: number
  readonly alerts: number
  readonly resolved: number
}

export function AggregateView(props: AggregateViewProps): ReactElement {
  const { t } = useTranslation()
  const { search, summary, args, viewerScope } = props
  const aspect = search.aspect
  const position = observationPositionOf(search)
  const cards = aspectCards(aspect)
  const liveOn = observationLiveEnabled(search) && args.live !== null

  // The pages of the three lists, kept per scope and window.
  const pagesOf = JSON.stringify([position, search.only ?? null, args.window.range ?? null])
  const [held, setHeld] = useState<ListPages>({ of: pagesOf, waiting: 1, alerts: 1, resolved: 1 })
  const pages = held.of === pagesOf ? held : { of: pagesOf, waiting: 1, alerts: 1, resolved: 1 }
  const turn = (list: 'waiting' | 'alerts' | 'resolved') => (page: number) => {
    const to = Math.max(1, page)
    setHeld({
      of: pages.of,
      waiting: list === 'waiting' ? to : pages.waiting,
      alerts: list === 'alerts' ? to : pages.alerts,
      resolved: list === 'resolved' ? to : pages.resolved,
    })
  }

  const live = useObservationLive(
    args.live === null
      ? null
      : { ...args.live, waitingPage: pages.waiting, alertsPage: pages.alerts },
    { enabled: liveOn },
  )
  const resolved = useObservationResolvedAlerts(
    cards.alerts ? args.summary : null,
    pages.resolved,
    summary.resolvedAlerts,
  )
  // `observationActualOffered` decides where the actual spend exists; where it does not, the card's
  // place says why (platform calls are counted by call time already; a stage or a cause is told
  // apart only through executions). A job's result already holds it.
  const fromJob = props.actual !== undefined
  // A job that computed no actual spend for this scope has none to show.
  const actualOn = cards.actual && args.actual !== null && !(fromJob && props.actual === null)
  const actual = useObservationActual(actualOn && !fromJob ? args.actual : null)
  // Picking a stage sets the "only" filter: not while one is active (proposal §4.3).
  const pickStage = rowDrillable('stage', observationOnlyOf(search))
    ? (stageKey: string) =>
        props.onSearch(withOnly(search, { kind: 'stage', key: stageKey }, viewerScope))
    : null
  // The stage overview's colour metric is kept per aspect for as long as the page is open.
  const [color, setColor] = useState<{ aspect: string; metric: ObservationMetricId } | null>(null)
  const colorMetric = color?.aspect === aspect ? color.metric : undefined

  const liveData = liveOn ? live.data : undefined
  const liveError = live.query.error
  const retryLive = () => void live.query.refetch()
  const empty = summary.totals.units === 0 && summary.totals.calls === 0

  const now =
    !liveOn || cards.now === null ? null : cards.now === 'strip' ? (
      <LiveStrip
        live={liveData}
        error={liveError}
        onRetry={retryLive}
        search={search}
        viewerScope={viewerScope}
      />
    ) : (
      <WaitingList
        live={liveData}
        error={liveError}
        onRetry={retryLive}
        onPage={turn('waiting')}
        search={search}
        viewerScope={viewerScope}
      />
    )
  const alerts = cards.alerts ? (
    <AlertsCard
      showOpen={liveOn}
      live={liveData}
      error={liveError}
      onRetry={retryLive}
      onOpenPage={turn('alerts')}
      resolved={resolved.data}
      resolvedError={resolved.query.error}
      onResolvedRetry={() => void resolved.query.refetch()}
      onResolvedPage={turn('resolved')}
      search={search}
      viewerScope={viewerScope}
    />
  ) : null

  if (empty)
    // Nothing started in the window; what is happening right now still shows.
    return (
      <div className="stack--md" data-testid="observation-aggregate">
        {now}
        <EmptyState title={t('observation.breakdown.empty')} data-testid="observation-empty" />
        {alerts}
      </div>
    )

  return (
    <div className="stack--md" data-testid="observation-aggregate">
      {now}
      {cards.scopeFacts ? <ScopeFacts summary={summary} /> : null}
      <ObservationTiles
        summary={summary}
        aspect={aspect}
        search={search}
        viewerScope={viewerScope}
        live={liveData}
      />
      {cards.hints ? (
        <HintsCard summary={summary} search={search} viewerScope={viewerScope} />
      ) : null}
      <div className="observation-agg__pair">
        <ObservationSplit
          aspect={aspect}
          measures={summary.totals}
          grain={summary.grain}
          runsAre={summary.runsAre}
          type={position.type}
          detail={summary.capability}
        />
        <ObservationTrend key={aspect} summary={summary} aspect={aspect} type={position.type} />
      </div>
      <StageOverview
        summary={summary}
        aspect={aspect}
        colorMetric={colorMetric}
        onColorMetric={(metric) => setColor({ aspect, metric })}
        onPickStage={pickStage}
      />
      <BreakdownCard
        summary={summary}
        aspect={aspect}
        search={search}
        onSearch={props.onSearch}
        viewerScope={viewerScope}
        units={args.units}
        pending={props.pending === true}
      />
      {actualOn ? (
        <ActualSpendCard
          actual={fromJob ? (props.actual ?? undefined) : actual.data}
          error={fromJob ? null : actual.query.error}
          onRetry={() => void actual.query.refetch()}
          type={position.type}
        />
      ) : cards.actual ? (
        // The card exists for this aspect but not for this scope: say why it is missing.
        <p className="muted observation-agg__note" data-testid="observation-actual-unavailable">
          {t(
            position.type === 'platform'
              ? 'observation.actual.platform'
              : 'observation.actual.unavailable',
          )}
        </p>
      ) : null}
      <CapabilityCards
        summary={summary}
        aspect={aspect}
        search={search}
        onSearch={props.onSearch}
        window={{ from: args.window.from, to: args.window.to }}
      />
      {/* Last: the alert list can be fifty rows long, and what follows it would be hard to find. */}
      {alerts}
    </div>
  )
}
