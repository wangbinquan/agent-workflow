// RFC-630 proposal §5.4 (design/RFC-630-observability-scope-aspect-navigation) — everything below
// the aspect tabs when the scope is one task or case. This is the one observation view of a unit:
// the task page, the case page and the node drawer all lead here.
//
//   · the basics (status with the object's own label, origin, owner, start and end, version,
//     first pass) and "打开任务页" / "打开交办页";
//   · per aspect: its tiles; the split charts (cost, time); the whole course (overview, time);
//     the "by" table over the unit's own breakdowns, with a picker of the five part dimensions;
//     what the tasks it started spent (cost); every gate round with "去处理" and the human
//     operations (human); reviews, confirmations and questions round by round (quality); the
//     alerts and the recovery records (stability); the call table (records);
//   · under an "only" part filter: the part's numbers for this unit, the matching rows of the
//     whole course and the matching calls.
//
// The unit is read over its whole course (no time range) and read again every 30 seconds while
// it has not ended. A task that runs one round of a digital employee is not a unit of its own: the
// server answers with its case and the scope is replaced with it. A unit that does not exist, or
// that the viewer may not see, gets a notice and a link one level up.
import { useEffect } from 'react'
import { Link, useRouterState } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import type {
  ObservationAspect,
  ObservationBy,
  ObservationGateRoundRow,
  ObservationOnly,
  ObservationPartKind,
  ObservationUnitDetail,
  ObservationUnitRow,
} from '@agent-workflow/shared'
import { ApiError } from '@/api/client'
import { Card } from '@/components/Card'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { MetricGrid, MetricTile } from '@/components/MetricTile'
import { NoticeBanner } from '@/components/NoticeBanner'
import { OwnerLabel } from '@/components/OwnerLabel'
import { Select } from '@/components/Select'
import { ownPageHref } from '@/lib/page-location'
import { BreakdownTable } from './BreakdownTable'
import { CallsTable } from './CallsTable'
import { CardNote } from './capabilityCardParts'
import { ObservationFacts, type ObservationFact } from './ObservationFacts'
import { ObservationSplit } from './ObservationSplit'
import { DASH, dateTime, pricedCost, scopeWords, tokens } from './observationFormat'
import { dimensionName, originName, versionName } from './observationNames'
import {
  observationUnitEnded,
  useObservationUnit,
  useObservationUnitCalls,
} from './observationQueries'
import {
  breakdownChoices,
  observationLink,
  observationOnlyOf,
  observationPositionOf,
  observationTimeAndPeriodOf,
  rowDrillable,
  validateObservationSearch,
  withAspect,
  withOnly,
  withPosition,
  type ObservationSearch,
} from './observationSearch'
import { stageTypeColumns } from './typeColumns'
import { UnitTimeline } from './UnitTimeline'
import { GateRoundsCard, OperationsCard, RecoveryCard, UnitAlertsCard } from './UnitRecords'
import { UnitStatus } from './UnitStatus'
import { unitHumanApplies, unitMeasures, unitTiles } from './unitViewModel'

type SearchUpdate = (next: ObservationSearch, options?: { replace?: boolean }) => void

function OpenPage({ unit }: { unit: ObservationUnitRow }) {
  const { t } = useTranslation()
  if (unit.type === 'digital-employee')
    return (
      <Link
        className="btn btn--sm"
        to="/tasks/employee-cases/$caseId"
        params={{ caseId: unit.unitId }}
      >
        {t('observation.unit.openCase')}
      </Link>
    )
  if (unit.taskId === null) return null
  return (
    <Link className="btn btn--sm" to="/tasks/$id" params={{ id: unit.taskId }}>
      {t('observation.unit.openTask')}
    </Link>
  )
}

function UnitFacts({ detail }: { detail: ObservationUnitDetail }) {
  const { t, i18n } = useTranslation()
  const { unit } = detail
  const language = i18n.language
  const facts: ObservationFact[] = [
    { key: 'status', label: t('observation.unit.facts.status'), value: <UnitStatus row={unit} /> },
    { key: 'origin', label: t('observation.unit.facts.origin'), value: originName(unit.origin, t) },
    {
      key: 'owner',
      label: t('observation.unit.facts.owner'),
      value: (
        <OwnerLabel
          ownerUserId={unit.ownerUserId}
          owner={
            unit.ownerUserId === null
              ? null
              : (detail.identities.find((identity) => identity.id === unit.ownerUserId) ?? null)
          }
        />
      ),
    },
    {
      key: 'started',
      label: t('observation.unit.facts.started'),
      value: dateTime(unit.startedAt, language),
    },
    {
      key: 'ended',
      label: t('observation.unit.facts.ended'),
      value:
        unit.endedAt === null
          ? t('observation.unit.facts.notEnded')
          : dateTime(unit.endedAt, language),
    },
    {
      key: 'version',
      label: t('observation.unit.facts.version'),
      value: unit.revision === null ? DASH : versionName(unit.revision, unit.type),
    },
    {
      key: 'firstPass',
      label: t('observation.unit.facts.firstPass'),
      value:
        unit.firstPass === null
          ? DASH
          : t(unit.firstPass ? 'observation.records.units.yes' : 'observation.records.units.no'),
    },
  ]
  return (
    <Card
      title={t('observation.unit.facts.title')}
      actions={<OpenPage unit={unit} />}
      header={
        observationUnitEnded(unit) ? undefined : <CardNote>{t('observation.unit.live')}</CardNote>
      }
      data-testid="observation-unit-facts"
    >
      <ObservationFacts facts={facts} />
    </Card>
  )
}

function UnitTiles(props: {
  aspect: ObservationAspect
  detail: ObservationUnitDetail
  search: ObservationSearch
}) {
  const { t, i18n } = useTranslation()
  const tiles = unitTiles(props.aspect, props.detail, t, i18n.language)
  if (tiles.length === 0) return null
  return (
    <MetricGrid testid="observation-unit-tiles">
      {tiles.map((tile) => (
        <MetricTile
          key={tile.key}
          label={tile.label}
          value={tile.status === true ? <UnitStatus row={props.detail.unit} /> : tile.value}
          detail={tile.detail}
          link={
            tile.go === undefined
              ? undefined
              : {
                  label: t(`observation.aspect.go.${tile.go}`),
                  to: '/observability',
                  search: withAspect(props.search, tile.go),
                }
          }
        />
      ))}
    </MetricGrid>
  )
}

/** "它调起的任务另花了 ¥x": never part of the unit's cost; each task it started has its own scope. */
function UnitInvoked({
  detail,
  search,
}: {
  detail: ObservationUnitDetail
  search: ObservationSearch
}) {
  const { t } = useTranslation()
  const invoked = detail.invoked
  if (invoked === null || invoked.tasks === 0) return null
  return (
    <Card
      title={t('observation.invoked.line', {
        cost: pricedCost(invoked.costNano, invoked.unpriced, t),
      })}
      data-testid="observation-invoked"
    >
      <CardNote>
        {t('observation.invoked.detail', { count: invoked.tasks, tokens: tokens(invoked.tokens) })}
      </CardNote>
      {invoked.units.length > 0 ? (
        <ul className="observation-unit__invoked">
          {invoked.units.map((child) => (
            <li key={child.id}>
              <Link
                className="link"
                {...observationLink({
                  type: child.type,
                  unit: child.id,
                  aspect: 'cost',
                  ...observationTimeAndPeriodOf(search),
                })}
              >
                {child.name}
              </Link>
              <span className="muted">
                {' · '}
                {[child.capabilityName, pricedCost(child.costNano, child.unpriced, t)]
                  .filter((part): part is string => part !== null && part !== '')
                  .join(' · ')}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </Card>
  )
}

/** The dimensions the unit's "by" table can show, in display order, and the one it shows. */
export function unitByChoices(
  aspect: ObservationAspect,
  search: ObservationSearch,
  detail: ObservationUnitDetail,
): { readonly choices: readonly ObservationPartKind[]; readonly by: ObservationPartKind | null } {
  const position = observationPositionOf(search)
  const only = observationOnlyOf(search)
  const choices = breakdownChoices(aspect, position, only, detail.viewerScope, detail.grain).filter(
    (by: ObservationBy): by is ObservationPartKind =>
      (by === 'stage' || by === 'agent' || by === 'model' || by === 'cause' || by === 'system') &&
      detail.breakdowns[by] !== undefined,
  )
  const asked = search.by
  const by =
    asked !== undefined && (choices as readonly string[]).includes(asked)
      ? (asked as ObservationPartKind)
      : (choices[0] ?? null)
  return { choices, by }
}

function UnitBreakdown(props: {
  aspect: ObservationAspect
  detail: ObservationUnitDetail
  search: ObservationSearch
  onSearch: SearchUpdate
}) {
  const { t, i18n } = useTranslation()
  const { aspect, detail, search } = props
  const only = observationOnlyOf(search)
  const { choices, by } = unitByChoices(aspect, search, detail)
  if (by === null) return null
  const breakdown = detail.breakdowns[by]
  if (breakdown === undefined) return null
  const type = detail.unit.type
  return (
    <Card
      title={t('observation.breakdown.title', { dimension: dimensionName(by, t, type) })}
      actions={
        choices.length > 1 ? (
          <Select<ObservationPartKind>
            value={by}
            ariaLabel={t('observation.dimension.pick')}
            options={choices.map((choice) => ({
              value: choice,
              label: dimensionName(choice, t, type),
            }))}
            onChange={(next) =>
              props.onSearch(validateObservationSearch({ ...search, by: next }, detail.viewerScope))
            }
          />
        ) : undefined
      }
      data-testid="observation-unit-breakdown"
    >
      <BreakdownTable
        breakdown={breakdown}
        aspect={aspect}
        context={{
          grain: detail.grain,
          runsAre: detail.runsAre,
          totals: detail.totals,
          identities: detail.identities,
          type,
        }}
        extraColumns={
          by === 'stage'
            ? stageTypeColumns({
                aspect,
                type,
                detail: null,
                unitStages: detail.stages,
                t,
                language: i18n.language,
              })
            : undefined
        }
        linkOf={(row) =>
          row.drill && rowDrillable(by, only)
            ? {
                to: '/observability' as const,
                search: withOnly(search, { kind: by, key: row.key }, detail.viewerScope),
              }
            : null
        }
        testid="observation-unit-breakdown-table"
      />
    </Card>
  )
}

const QUALITY_GATES: ReadonlySet<ObservationGateRoundRow['kind']> = new Set([
  'review',
  'completion',
  'plan-confirm',
  'clarify',
])

function UnitAspect(props: {
  aspect: ObservationAspect
  detail: ObservationUnitDetail
  only: ObservationOnly | null
  search: ObservationSearch
  onSearch: SearchUpdate
}) {
  const { t } = useTranslation()
  const { aspect, detail, only, search, onSearch } = props
  const position = observationPositionOf(search)
  const unfinished = !observationUnitEnded(detail.unit)
  const callsArgs =
    aspect === 'records' &&
    position.type !== null &&
    position.type !== 'platform' &&
    position.unit !== null
      ? { type: position.type, unitId: position.unit, only, page: search.page ?? 1 }
      : null
  const calls = useObservationUnitCalls(callsArgs, { unfinished })

  if (aspect === 'human' && !unitHumanApplies(only))
    return (
      <NoticeBanner tone="info" title={t('observation.notApplicable.title')}>
        {t('observation.notApplicable.no-gates')}
      </NoticeBanner>
    )
  if (aspect === 'records')
    return (
      <CallsTable
        page={calls.data}
        loading={calls.query.isLoading}
        error={calls.query.error}
        onRetry={() => void calls.query.refetch()}
        showUnit={false}
        pageNumber={search.page ?? 1}
        onPage={(page) =>
          onSearch(validateObservationSearch({ ...search, page }, detail.viewerScope))
        }
        // The footer totals every call of the unit, not only the page shown.
        totals={{
          calls: detail.totals.calls,
          tokens: detail.totals.tokens,
          costNano: detail.totals.costNano,
          unpriced: detail.totals.unpricedCalls > 0,
        }}
      />
    )

  const split = (splitAspect: 'cost' | 'time') => (
    <ObservationSplit
      aspect={splitAspect}
      measures={unitMeasures(detail)}
      grain={detail.grain}
      runsAre={detail.runsAre}
      type={detail.unit.type}
      detail={null}
    />
  )
  const timeline = <UnitTimeline detail={detail} search={search} />
  const breakdown = (
    <UnitBreakdown aspect={aspect} detail={detail} search={search} onSearch={onSearch} />
  )
  const tiles = <UnitTiles aspect={aspect} detail={detail} search={search} />
  switch (aspect) {
    case 'overview':
      return (
        <>
          {tiles}
          {timeline}
          {breakdown}
        </>
      )
    case 'cost':
      return (
        <>
          {tiles}
          {split('cost')}
          <UnitInvoked detail={detail} search={search} />
          {breakdown}
        </>
      )
    case 'time':
      return (
        <>
          {tiles}
          {split('time')}
          {timeline}
          {breakdown}
        </>
      )
    case 'quality':
      return (
        <>
          {tiles}
          {breakdown}
          {detail.grain === 'unit' ? (
            <GateRoundsCard
              detail={detail}
              rounds={detail.gateRounds.filter((round) => QUALITY_GATES.has(round.kind))}
              title={t('observation.unit.gateRounds.qualityTitle')}
              handle={false}
              search={search}
            />
          ) : null}
        </>
      )
    case 'human':
      return (
        <>
          {tiles}
          <GateRoundsCard
            detail={detail}
            rounds={detail.gateRounds}
            title={t('observation.unit.gateRounds.title')}
            handle
            search={search}
          />
          {detail.grain === 'unit' ? (
            <OperationsCard detail={detail} operations={detail.operations} />
          ) : null}
        </>
      )
    case 'stability':
      return (
        <>
          {tiles}
          {breakdown}
          <UnitAlertsCard alerts={detail.alerts} />
          <RecoveryCard recovery={detail.recovery} />
        </>
      )
  }
}

export function UnitView(props: {
  search: ObservationSearch
  onSearch: (next: ObservationSearch, options?: { replace?: boolean }) => void
}) {
  const { t } = useTranslation()
  const { search, onSearch } = props
  const position = observationPositionOf(search)
  const only = observationOnlyOf(search)
  const args =
    position.type !== null && position.type !== 'platform' && position.unit !== null
      ? { type: position.type, unitId: position.unit, only }
      : null
  const unit = useObservationUnit(args)
  const redirect = unit.data?.kind === 'redirect' ? unit.data.redirect : null
  // As in ObservationPage: not while a navigation to another page is pending.
  const leaving = useRouterState({
    select: (state) => ownPageHref(state.location, '/observability') === null,
  })

  // An internal host task of a digital-employee round: open its case instead, in place of this
  // address. The case is a different unit, so a stage of the host task does not carry over.
  useEffect(() => {
    if (redirect === null || leaving) return
    onSearch(
      withOnly(
        withPosition(search, { type: redirect.type, capability: null, unit: redirect.unitId }),
        null,
      ),
      { replace: true },
    )
  }, [leaving, redirect, search, onSearch])

  const words = scopeWords(position.type, t)
  if (args === null) return <LoadingState />
  if (redirect !== null)
    return (
      <div className="stack--md">
        <NoticeBanner tone="info">{t('observation.unit.redirected')}</NoticeBanner>
        <LoadingState />
      </div>
    )
  const error = unit.query.error
  if (error !== null && unit.data === undefined) {
    if (error instanceof ApiError && error.status === 404)
      return (
        <NoticeBanner
          tone="info"
          action={
            <Link
              className="btn btn--sm"
              to="/observability"
              search={withPosition(search, {
                type: position.type,
                capability: position.capability,
                unit: null,
              })}
            >
              {t('observation.notFound.up')}
            </Link>
          }
          testid="observation-unit-not-found"
        >
          {t('observation.notFound.unit', { noun: words.noun })}
        </NoticeBanner>
      )
    return <ErrorBanner error={error} onRetry={() => void unit.query.refetch()} />
  }
  const detail = unit.data?.kind === 'detail' ? unit.data.detail : undefined
  if (detail === undefined) return <LoadingState />
  return (
    <div className="stack--md">
      <UnitFacts detail={detail} />
      <UnitAspect
        aspect={search.aspect}
        detail={detail}
        only={only}
        search={search}
        onSearch={onSearch}
      />
    </div>
  )
}
