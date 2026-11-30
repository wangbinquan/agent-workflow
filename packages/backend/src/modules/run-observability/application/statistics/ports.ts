// RFC-633 §8 — what the query layer asks the projection. Every figure of a page is read through
// these ports; the implementation computes it in SQL over all projected units (design §8.1), so
// nothing here has a unit limit.

import type {
  ObservationBucket,
  ObservationPartKind,
  ObservationUnitStatus,
} from '@agent-workflow/shared'
import type { MeasureAggregates } from '../../domain/process/measureAggregates'
import type { MeasureSpec } from '../../domain/process/measures'
import type { ProjectedUnitType } from '../../domain/projection/rows'

export interface StatisticsViewer {
  readonly userId: string
  /** `tasks:read:all`: every unit is visible. */
  readonly canReadAll: boolean
}

/** Which units a statistic covers: by start time, type, capability and run attributes. */
export interface StatisticsScope {
  /** Units that started in [from, to). */
  readonly from: number
  readonly to: number
  /** Non-empty. */
  readonly types: readonly ProjectedUnitType[]
  /** `capabilityKeyOf` of one capability (with exactly one type). */
  readonly capability: string | null
  /** One unit. */
  readonly unitId: string | null
  /** An "only" filter on a run attribute; the key `-` stands for "none" (no owner, no revision). */
  readonly attribute: {
    readonly kind: 'origin' | 'owner' | 'version'
    readonly key: string
  } | null
  /** A revision split (compare by version): at or above it, or below it (or unknown). */
  readonly revision: { readonly side: 'current' | 'baseline'; readonly split: number } | null
  readonly viewer: StatisticsViewer
  /** Only units of the token sample (ended, with a usage record): RFC-616's per-unit cost rules. */
  readonly tokenSample?: boolean
}

/** One "only" filter on a part of each run (`domain/process/parts.ts`). */
export interface PartRestriction {
  readonly kind: ObservationPartKind
  readonly key: string
  /** A stage: the stage and, for a wrapper, every stage under it. */
  readonly stageKeys?: readonly string[]
}

/** One row of a breakdown by stage: the stage and what it holds. */
export interface StageRowRestriction {
  readonly key: string
  readonly stageKeys: readonly string[]
  /** A wrapper: its own invocations are what is counted when no other part narrows it. */
  readonly wrapper: boolean
}

/** How the samples are grouped. */
export type SampleGrouping =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'unit'
      readonly dimension: 'type' | 'capability' | 'origin' | 'owner' | 'version'
    }
  | { readonly kind: 'bucket'; readonly bucket: ObservationBucket; readonly tzOffset: number }
  | { readonly kind: 'stage'; readonly rows: readonly StageRowRestriction[] }
  | { readonly kind: 'agent' }
  | { readonly kind: 'model' }
  | { readonly kind: 'cause' }
  | { readonly kind: 'system' }

export interface SampleQuery {
  readonly scope: StatisticsScope
  readonly parts: readonly PartRestriction[]
  readonly spec: MeasureSpec
  readonly grouping: SampleGrouping
  /** The moment the numbers are of: running calls are added up to it (design §8.1). */
  readonly asOf: number
}

/** A group of a part dimension, with what the page names it by. */
export interface SampleGroupMeta {
  /** Agent rows: the name of the first slice seen; model rows: the runtime's name and protocol. */
  readonly agentName?: string | null
  readonly model?: {
    readonly runtimeKey: string
    readonly runtimeName: string | null
    readonly protocol: string
    readonly model: string
  }
}

export interface SampleResult {
  /** By group key: '' with no grouping; the unit attribute, the bucket start, the part key. */
  readonly groups: ReadonlyMap<string, MeasureAggregates>
  readonly meta: ReadonlyMap<string, SampleGroupMeta>
}

export interface StatisticsQueries {
  samples(query: SampleQuery): Promise<SampleResult>
}

/** Unit statuses in the order the shared schema lists them. */
export const SAMPLE_STATUSES: readonly ObservationUnitStatus[] = [
  'succeeded',
  'failed',
  'canceled',
  'interrupted',
  'active',
]

// --- RFC-633 §8: the rest of what a summary reads from the projection ------------------------

/** What tasks a set of units started (design §2.2 #12, #15): once per task, read live. */
export interface InvokedTotals {
  readonly tasks: number
  readonly tokens: number
  readonly costNano: number
  readonly unpriced: boolean
  readonly byStage: readonly {
    readonly stageKey: string
    readonly tasks: number
    readonly tokens: number
    readonly costNano: number
    readonly unpriced: boolean
  }[]
}

/** A unit as a summary names it. */
export interface ScopeUnitRef {
  readonly unitId: string
  readonly type: ProjectedUnitType
  readonly subjectId: string | null
  readonly subjectRevision: number | null
  readonly subjectNameFrozen: string | null
  readonly capability: string
  readonly name: string
  readonly startedAt: number
}

/** The data note of a scope (`summaryBase.ts` `dataNoteOf`, without the removed limit). */
export interface ScopeNote {
  readonly units: number
  readonly unitsWithoutUsage: number
  readonly unitsWithoutRuntime: number
  readonly runsWithoutCause: number
}

/** A resolved alert as a page lists it, with its unit. */
export interface ScopeAlert {
  readonly id: string
  readonly rule: string
  readonly severity: string
  readonly detectedAt: number
  readonly resolvedAt: number | null
  readonly unit: ScopeUnitRef
  /** The unit's facts were archived: it cannot be opened. */
  readonly archived: boolean
}

/** The values an "only" filter can take inside the parts (design §8.4). */
export interface CandidateKey {
  readonly key: string
  /** Agent rows: the first name seen; model rows: the runtime. */
  readonly agentName?: string | null
  readonly model?: SampleGroupMeta['model']
}
