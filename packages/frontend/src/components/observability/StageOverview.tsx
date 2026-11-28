// RFC-630 proposal §5.2 item 3 (design/RFC-630-observability-scope-aspect-navigation) — the stage
// overview of one capability: the canvas of a workflow, the duty map of a digital employee (its
// regions and lanes), the member table of a workgroup. Every stage is coloured by one metric of
// the aspect — its main metric unless the reader picks another — and the value is printed on the
// node, the card or the cell, so colour never carries it alone. Picking a stage narrows the scope
// to "only this stage"; the old "selected node" card is gone, because the seven aspects then show
// every number of that stage.
//
// Nothing is drawn for an agent (one stage), above the capability level, or while a part filter
// is active: the overview is about the whole run of one capability. Under a filter on the runs
// (来源, 发起人, 版本) it is drawn but cannot be picked from, like the rows of "按环节看" in that
// state (proposal §4.3): picking a stage would replace that filter and change every number. It
// says so with the note the table uses.
//
// Carried over from process-metrics/ProcessStages.tsx (canvas heat), ProcessDuties.tsx (duty
// map) and ProcessMembers.tsx (member table); the values now come from the "by stage" breakdown.
import { useMemo, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import {
  isObservationPartKind,
  observationMetricValue,
  type ObservationAspect,
  type ObservationBreakdownRow,
  type ObservationMetricId,
  type ObservationSummary,
  type ObservationType,
  type ProcessEmployeeSummary,
  type ProcessStageRow,
  type ProcessWorkflowSummary,
  type ProcessWorkgroupSummary,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { HeatScale, heatClassName } from '@/components/HeatScale'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { Segmented } from '@/components/Segmented'
import { TableViewport } from '@/components/TableViewport'
import { WorkflowCanvas } from '@/components/canvas/WorkflowCanvas'
import type { CanvasNodeHeat } from '@/components/canvas/nodes/types'
import { EmployeeCapabilityPanorama } from '@/components/digital-employees/EmployeeCapabilityPanorama'
import type { EmployeeTypePackage } from '@/components/digital-employees/types'
import { shouldRowNavigate } from '@/lib/row-nav'
import { stageColorMetrics } from './aspectSpec'
import { DASH, metricLabel, metricText, type Translate } from './observationFormat'
import { dimensionName, memberName, onlyFilterText } from './observationNames'
import { stageHeat, stageRowsByKey, type StageHeat } from './stageHeat'

export type StageOverviewDetail =
  | ProcessWorkflowSummary
  | ProcessWorkgroupSummary
  | ProcessEmployeeSummary

/**
 * The capability detail the overview draws, or null when there is none to draw: the scope is not
 * one workflow, workgroup or digital employee, it is one unit, or a part filter is active.
 */
export function stageOverviewDetail(summary: ObservationSummary): StageOverviewDetail | null {
  const { scope } = summary
  if (scope.unit !== null || scope.capability === null) return null
  if (summary.grain === 'part') return null
  if (scope.only !== null && isObservationPartKind(scope.only.kind)) return null
  const detail = summary.capability
  if (detail === null) return null
  if (
    (detail.kind === 'workflow' ||
      detail.kind === 'workgroup' ||
      detail.kind === 'digital-employee') &&
    detail.kind === scope.type
  )
    return detail
  return null
}

/** The metric the stages are coloured by: the one asked for when the aspect offers it, else its first. */
export function stageColorMetricOf(
  metrics: readonly ObservationMetricId[],
  asked: ObservationMetricId | undefined,
): ObservationMetricId | null {
  if (asked !== undefined && metrics.includes(asked)) return asked
  return metrics[0] ?? null
}

/** A stage of a workflow that the canvas draws: platform work and removed nodes are not on it. */
export function onCanvas(stage: Pick<ProcessStageRow, 'kind' | 'removed'>): boolean {
  return !stage.removed && stage.kind !== 'system' && stage.kind !== 'unattributed'
}

/** The printed value of a stage on the colour metric; a dash where it has none. */
function heatTextOf(
  heat: StageHeat,
  rows: ReadonlyMap<string, ObservationBreakdownRow>,
  metric: ObservationMetricId,
  t: Translate,
  language: string,
): (key: string) => string {
  return (key) =>
    metricText(metric, heat.byKey.get(key)?.value ?? null, t, {
      unpriced: (rows.get(key)?.measures.unpricedCalls ?? 0) > 0,
      language,
    })
}

/**
 * The heat of a workflow's nodes for the canvas: an entry for every node that has a step, its
 * value as the label. Nodes without a value, platform work and removed nodes get no entry, so
 * the canvas leaves them as they are.
 */
export function canvasNodeHeat(
  stages: readonly ProcessStageRow[],
  heat: StageHeat,
  text: (key: string) => string,
): Record<string, CanvasNodeHeat> {
  const map: Record<string, CanvasNodeHeat> = {}
  for (const stage of stages) {
    const entry = heat.byKey.get(stage.key)
    if (entry === undefined || entry.level === 0 || !onCanvas(stage)) continue
    map[stage.key] = { level: entry.level, label: text(stage.key) }
  }
  return map
}

/** What the colour means: the lowest and the highest value, and how the steps are cut. */
function HeatLegend(props: { heat: StageHeat; metric: ObservationMetricId; metricName: string }) {
  const { t, i18n } = useTranslation()
  if (props.heat.min === null)
    return (
      <EmptyState
        size="compact"
        title={t('observation.stages.noHeat', { metric: props.metricName })}
      />
    )
  const format = (value: number | null) =>
    metricText(props.metric, value, t, { language: i18n.language })
  return (
    <HeatScale
      lowLabel={t('observation.stages.heat.low', { value: format(props.heat.min) })}
      highLabel={t('observation.stages.heat.high', { value: format(props.heat.max) })}
      note={t('observation.stages.heat.note')}
      testid="observation-stage-heat-scale"
    />
  )
}

/** Narrows to "only this stage"; null while another "only" filter is active (nothing to pick). */
type PickStage = ((stageKey: string) => void) | null

function WorkflowStages(props: {
  detail: ProcessWorkflowSummary
  rows: ReadonlyMap<string, ObservationBreakdownRow>
  metric: ObservationMetricId
  onPickStage: PickStage
}) {
  const { t, i18n } = useTranslation()
  const { detail, rows, metric, onPickStage } = props
  const heat = useMemo(() => {
    const drawn = new Set(detail.stages.filter(onCanvas).map((stage) => stage.key))
    return stageHeat(
      detail.stages.map((stage) => stage.key),
      rows,
      metric,
      (key) => drawn.has(key),
    )
  }, [detail.stages, rows, metric])
  const text = useMemo(
    () => heatTextOf(heat, rows, metric, t, i18n.language),
    [heat, rows, metric, t, i18n.language],
  )
  // One identity per colouring: the canvas rebuilds its nodes whenever this map changes.
  const nodeHeat = useMemo(() => canvasNodeHeat(detail.stages, heat, text), [detail, heat, text])
  const pickable = useMemo(
    () => new Set([...detail.stages.map((stage) => stage.key), ...rows.keys()]),
    [detail.stages, rows],
  )
  // A wrapper's row is the subtotal of what runs inside it: say so wherever one is coloured.
  const wrapperColoured = detail.stages.some(
    (stage) => stage.kind.startsWith('wrapper-') && (heat.byKey.get(stage.key)?.level ?? 0) > 0,
  )
  return (
    <>
      <HeatLegend
        heat={heat}
        metric={metric}
        metricName={metricLabel(metric, t, {
          type: 'workflow',
          runsAre: 'executions',
          grain: 'part',
        })}
      />
      <p className="muted observation-stage__note">{t('observation.stages.canvasHint')}</p>
      {wrapperColoured ? (
        <p className="muted observation-stage__note">{t('observation.stages.wrapperSubtotal')}</p>
      ) : null}
      {detail.definition === null ? (
        <NoticeBanner tone="info">{t('observation.stages.noDefinition')}</NoticeBanner>
      ) : (
        <div className="canvas-frame observation-stage__canvas">
          <WorkflowCanvas
            surface="task"
            definition={detail.definition}
            readOnly
            nodeHeat={nodeHeat}
            onSelect={
              onPickStage === null
                ? undefined
                : (selection) => {
                    if (selection?.kind === 'node' && pickable.has(selection.id))
                      onPickStage(selection.id)
                  }
            }
          />
        </div>
      )}
    </>
  )
}

function DutyMap(props: {
  detail: ProcessEmployeeSummary
  rows: ReadonlyMap<string, ObservationBreakdownRow>
  metric: ObservationMetricId
  onPickStage: PickStage
}) {
  const { t, i18n } = useTranslation()
  const { detail, rows, metric, onPickStage } = props
  const typeRef =
    detail.typeId === null || detail.typeRevision === null
      ? null
      : `${detail.typeId}@${detail.typeRevision}`
  // The duty map is the employee type's own; an account that may not read employee types simply
  // gets the table below.
  const type = useQuery<EmployeeTypePackage>({
    queryKey: ['digital-employee-type', typeRef, 'observation'],
    enabled: typeRef !== null,
    retry: false,
    queryFn: ({ signal }) =>
      api.get(
        `/api/digital-employee-types/${encodeURIComponent(typeRef ?? '')}`,
        undefined,
        signal,
      ),
  })
  const heat = useMemo(
    () =>
      stageHeat(
        detail.workItems.map((item) => item.key),
        rows,
        metric,
      ),
    [detail.workItems, rows, metric],
  )
  const text = useMemo(
    () => heatTextOf(heat, rows, metric, t, i18n.language),
    [heat, rows, metric, t, i18n.language],
  )
  let map: ReactNode
  if (typeRef === null)
    map = <NoticeBanner tone="info">{t('observation.stages.noManifest')}</NoticeBanner>
  else if (type.isLoading) map = <LoadingState size="compact" />
  else if (type.data === undefined)
    map = <NoticeBanner tone="info">{t('observation.stages.noMap')}</NoticeBanner>
  else
    map = (
      <EmployeeCapabilityPanorama
        type={type.data}
        language={i18n.language}
        selectedWorkItemRef={null}
        onSelect={(workItemRef) => onPickStage?.(workItemRef)}
        // With a filter already set a work item cannot be picked: its card stays as context and
        // is not a control.
        workItemsReadOnly={onPickStage === null}
        compactChrome
        cardIdPrefix="observation-duty"
        toolState={(tool) => {
          const entry = heat.byKey.get(tool.workItemRef)
          const value = entry === undefined || entry.value === null ? DASH : text(tool.workItemRef)
          return {
            state: 'neutral',
            detail: value,
            compactDetail: value,
            ...(entry === undefined || entry.level === 0 ? {} : { heat: entry.level }),
          }
        }}
        // A work item with a human review is one card here: the review is measured under "human steps".
        reviewToolState={() => ({ active: false, state: 'neutral', detail: '' })}
      />
    )
  return (
    <>
      <HeatLegend
        heat={heat}
        metric={metric}
        metricName={metricLabel(metric, t, {
          type: 'digital-employee',
          runsAre: 'executions',
          grain: 'part',
        })}
      />
      <p className="muted observation-stage__note">{t('observation.stages.dutyHint')}</p>
      {map}
    </>
  )
}

function MemberTable(props: {
  detail: ProcessWorkgroupSummary
  rows: ReadonlyMap<string, ObservationBreakdownRow>
  metrics: readonly ObservationMetricId[]
  metric: ObservationMetricId
  onPickStage: PickStage
}) {
  const { t, i18n } = useTranslation()
  const { detail, rows, metrics, metric, onPickStage } = props
  const keys = useMemo(() => detail.members.map((member) => member.key), [detail.members])
  const heat = useMemo(() => stageHeat(keys, rows, metric), [keys, rows, metric])
  const wording = {
    type: 'workgroup' as ObservationType,
    runsAre: 'executions' as const,
    grain: 'part' as const,
  }
  const label = t('observation.stages.title')
  if (detail.members.length === 0)
    return <EmptyState size="compact" title={t('observation.stages.empty')} />
  return (
    <>
      <HeatLegend heat={heat} metric={metric} metricName={metricLabel(metric, t, wording)} />
      <TableViewport label={label} minWidth="md">
        <table className="data-table data-table--compact" aria-label={label}>
          <thead>
            <tr>
              <th scope="col">{dimensionName('stage', t, 'workgroup')}</th>
              <th scope="col">{t('observation.stages.role')}</th>
              {metrics.map((id) => (
                <th key={id} scope="col" className="viz-num">
                  {metricLabel(id, t, wording)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {detail.members.map((member) => {
              const row = rows.get(member.key)
              const pick = onPickStage === null ? null : () => onPickStage(member.key)
              return (
                <tr
                  key={member.key}
                  className={pick === null ? undefined : 'data-table__row'}
                  onClick={
                    pick === null
                      ? undefined
                      : (event) => {
                          if (shouldRowNavigate(event)) pick()
                        }
                  }
                >
                  <th scope="row">
                    {pick === null ? (
                      memberName(member, t)
                    ) : (
                      <button type="button" className="link link--button" onClick={pick}>
                        {memberName(member, t)}
                      </button>
                    )}
                  </th>
                  <td>
                    {t(`observation.member.${member.role}`)}
                    {member.roleNote ? <span className="muted"> · {member.roleNote}</span> : null}
                  </td>
                  {metrics.map((id) => {
                    // Only the colour metric's column is painted; every column prints its value.
                    const level = id === metric ? (heat.byKey.get(member.key)?.level ?? 0) : 0
                    return (
                      <td key={id} className={`viz-num ${heatClassName(level)}`.trim()}>
                        {metricText(
                          id,
                          row === undefined ? null : observationMetricValue(row.measures, id),
                          t,
                          {
                            unpriced: (row?.measures.unpricedCalls ?? 0) > 0,
                            language: i18n.language,
                          },
                        )}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </TableViewport>
    </>
  )
}

export function StageOverview(props: {
  summary: ObservationSummary
  aspect: ObservationAspect
  /** The metric the stages are coloured by; undefined = the aspect's default. Kept by the page (not in the URL). */
  colorMetric: ObservationMetricId | undefined
  onColorMetric: (metric: ObservationMetricId) => void
  /**
   * Narrow to "only this stage"; null while an "only" filter on the runs is active, when nothing
   * can be picked (the caller applies the rule of the "按…看" rows, `rowDrillable`).
   */
  onPickStage: PickStage
}) {
  const { t, i18n } = useTranslation()
  const { summary, aspect, onPickStage } = props
  const detail = stageOverviewDetail(summary)
  const metrics = detail === null ? [] : stageColorMetrics(aspect, summary.scope.type)
  const metric = stageColorMetricOf(metrics, props.colorMetric)
  const rows = useMemo(
    () => stageRowsByKey(summary.breakdowns.stage?.rows),
    [summary.breakdowns.stage],
  )
  if (detail === null || metric === null) return null
  const wording = {
    type: summary.scope.type,
    runsAre: 'executions' as const,
    grain: 'part' as const,
  }
  const metricName = metricLabel(metric, t, wording)
  const only = summary.scope.only
  const locked = onPickStage === null
  return (
    <Card
      title={t('observation.stages.title')}
      header={
        <>
          <p className="muted observation-stage__note">
            {t(locked ? 'observation.stages.hintLocked' : 'observation.stages.hint', {
              metric: metricName,
            })}
          </p>
          {locked && only !== null ? (
            <p className="muted observation-stage__note" data-testid="observation-stage-locked">
              {t('observation.breakdown.notClickable', {
                only: onlyFilterText(
                  only,
                  {
                    t,
                    language: i18n.language,
                    identities: summary.identities,
                    type: summary.scope.type,
                  },
                  summary.scope.type,
                ),
              })}
            </p>
          ) : null}
        </>
      }
      data-testid="observation-stage-overview"
    >
      {metrics.length > 1 ? (
        <div className="page-filter observation-stage__picker">
          <Segmented<ObservationMetricId>
            value={metric}
            ariaLabel={t('observation.stages.colorBy')}
            options={metrics.map((id) => ({ value: id, label: metricLabel(id, t, wording) }))}
            onChange={props.onColorMetric}
          />
        </div>
      ) : null}
      {detail.kind === 'workflow' ? (
        <WorkflowStages detail={detail} rows={rows} metric={metric} onPickStage={onPickStage} />
      ) : detail.kind === 'digital-employee' ? (
        <DutyMap detail={detail} rows={rows} metric={metric} onPickStage={onPickStage} />
      ) : (
        <MemberTable
          detail={detail}
          rows={rows}
          metrics={metrics}
          metric={metric}
          onPickStage={onPickStage}
        />
      )}
    </Card>
  )
}
