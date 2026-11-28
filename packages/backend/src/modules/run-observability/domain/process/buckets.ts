// RFC-630 §5.6 — the trend: units by the time they started, in aligned buckets
// (whole hours, three-hour blocks, local days, weeks from Monday; the shared bucket
// functions), each bucket one set of measures read through the shared metric
// definitions. Platform calls, which have no unit, fall in buckets by the time each
// call started; the caller hands them in already bucketed.

import {
  OBSERVATION_TREND_METRICS,
  observationBucketStart,
  observationBucketsOf,
  observationMetricValue,
  type ObservationBucket,
  type ObservationTrendMetric,
  type ObservationTrendPoint,
} from '@agent-workflow/shared'
import {
  addPlatformSamples,
  measuresOf,
  samplesOf,
  type MeasureSpec,
  type PlatformCallTotals,
} from './measures'
import type { ProcessUnitNumbers } from './unitSummary'

export interface TrendInput {
  /** The units of the scope; restricted to the part already when an "only" part filter is active. */
  readonly units: readonly ProcessUnitNumbers[]
  readonly spec: MeasureSpec
  readonly from: number
  readonly to: number
  /** Minutes east of UTC the buckets are aligned to. */
  readonly tzOffset: number
  readonly bucket: ObservationBucket
  /** Platform calls by the start of the bucket they fall in. */
  readonly platform?: readonly {
    readonly start: number
    readonly rows: readonly PlatformCallTotals[]
  }[]
}

/** One point per bucket of `[from, to)`, empty buckets included. */
export function trendPointsOf(input: TrendInput): ObservationTrendPoint[] {
  const byBucket = new Map<number, ProcessUnitNumbers[]>()
  for (const item of input.units) {
    const start = observationBucketStart(item.facts.unit.startedAt, input.bucket, input.tzOffset)
    const list = byBucket.get(start)
    if (list) list.push(item)
    else byBucket.set(start, [item])
  }
  const platform = new Map<number, PlatformCallTotals[]>()
  for (const entry of input.platform ?? []) {
    const start = observationBucketStart(entry.start, input.bucket, input.tzOffset)
    const list = platform.get(start)
    if (list) list.push(...entry.rows)
    else platform.set(start, [...entry.rows])
  }
  return observationBucketsOf(input.from, input.to, input.bucket, input.tzOffset).map(
    ({ start, end }): ObservationTrendPoint => {
      const samples = samplesOf(byBucket.get(start) ?? [], input.spec)
      const rows = platform.get(start)
      if (rows !== undefined) addPlatformSamples(samples, rows, input.spec)
      const measures = measuresOf(samples, input.spec)
      const values = {} as Record<ObservationTrendMetric, number | null>
      for (const id of OBSERVATION_TREND_METRICS) values[id] = observationMetricValue(measures, id)
      return { start, end, values, tokens: measures.tokens }
    },
  )
}
