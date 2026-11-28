// RFC-630 proposal §5.2 item 3 (design/RFC-630-observability-scope-aspect-navigation) — the
// heat of the stage overview: one metric of every stage, binned into five steps, and the two
// ends the legend names. Carried over from `process-metrics/processHeat.ts`; the bins still come
// from the shared rank rule, so the canvas, the duty map and the member table bin the same way.
//
// A stage's value is read from its row of the "by stage" breakdown through the one metric
// definition (`observationMetricValue`), so the colour of a node and the number in the table
// below it are the same number. A stage that has no row, no sample, or spent nothing on a token
// or cost metric is "not applicable": it takes no step of the scale and sets neither end.
import {
  observationMetricValue,
  processRankBins,
  type ObservationBreakdownRow,
  type ObservationMetricId,
} from '@agent-workflow/shared'
import type { HeatLevel } from '@/components/HeatScale'
import { OBSERVATION_METRIC_KIND } from './observationFormat'

export interface HeatColumn {
  /** One level per value; 0 = the metric does not apply to that one. */
  readonly levels: readonly (HeatLevel | 0)[]
  readonly min: number | null
  readonly max: number | null
}

export function heatColumn(values: readonly (number | null)[]): HeatColumn {
  const known = values.filter((value): value is number => value !== null)
  return {
    levels: processRankBins(values) as (HeatLevel | 0)[],
    min: known.length === 0 ? null : Math.min(...known),
    max: known.length === 0 ? null : Math.max(...known),
  }
}

/**
 * The value a stage is coloured by: its breakdown row's measures through the one metric
 * definition. Nothing spent is not a value on a token or cost scale (an input node, a wrapper
 * that calls nothing): it would otherwise take the lightest step and read as "cheap".
 */
export function stageMetricValue(
  row: Pick<ObservationBreakdownRow, 'measures'> | undefined,
  metric: ObservationMetricId,
): number | null {
  if (row === undefined) return null
  const value = observationMetricValue(row.measures, metric)
  if (value === null || !Number.isFinite(value)) return null
  const kind = OBSERVATION_METRIC_KIND[metric]
  if ((kind === 'tokens' || kind === 'cost') && value === 0) return null
  return value
}

export interface StageHeatEntry {
  readonly level: HeatLevel | 0
  readonly value: number | null
}

export interface StageHeat {
  readonly byKey: ReadonlyMap<string, StageHeatEntry>
  readonly min: number | null
  readonly max: number | null
}

/**
 * The heat of a list of stages on one metric. Only `eligible` stages are ranked: a stage the
 * overview does not draw (platform work, a node removed from the definition) must neither take a
 * step of the scale nor set the values its two ends name.
 */
export function stageHeat(
  keys: readonly string[],
  rows: ReadonlyMap<string, Pick<ObservationBreakdownRow, 'measures'>>,
  metric: ObservationMetricId,
  eligible: (key: string) => boolean = () => true,
): StageHeat {
  const values = keys.map((key) => (eligible(key) ? stageMetricValue(rows.get(key), metric) : null))
  const column = heatColumn(values)
  const byKey = new Map<string, StageHeatEntry>()
  keys.forEach((key, index) => {
    byKey.set(key, { level: column.levels[index] ?? 0, value: values[index] ?? null })
  })
  return { byKey, min: column.min, max: column.max }
}

/** The rows of the "by stage" breakdown, by stage key. */
export function stageRowsByKey(
  rows: readonly ObservationBreakdownRow[] | undefined,
): ReadonlyMap<string, ObservationBreakdownRow> {
  return new Map((rows ?? []).map((row) => [row.key, row]))
}
