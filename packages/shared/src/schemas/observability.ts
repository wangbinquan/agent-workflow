import { z } from 'zod'
import { utf16MaxLength } from './utf16Length'
import { OBSERVATION_MAX_WINDOW_MS, type ObservationCall } from './observation'
import {
  PROCESS_COMPARE_MODES,
  type ProcessClarifySummary,
  type ProcessCompareInfo,
  type ProcessDataNote,
  type ProcessDecisionGate,
  type ProcessEmployeeSummary,
  type ProcessGateKind,
  type ProcessHintId,
  type ProcessHintSeverity,
  type ProcessIdentity,
  type ProcessMindmapSummary,
  type ProcessOperationAction,
  type ProcessPersonRow,
  type ProcessReviewSummary,
  type ProcessStageKind,
  type ProcessStat,
  type ProcessUnitRow,
  type ProcessUnitStageRow,
  type ProcessWorkflowSummary,
  type ProcessWorkgroupSummary,
} from './processMetrics'
import type { ProcessCauseGroup } from '../processCause'
import type { WorkgroupMode } from './workgroup'

// RFC-630 (design/RFC-630-observability-scope-aspect-navigation) — the HTTP
// contract of the run-observation page: one scope (everything, one capability
// type, one capability, one task or case), an optional single "only" filter,
// a time window, and seven fixed aspects that all read the same measures.
//
// Every task counts under its own capability (proposal §6.2), so the measures
// of a scope are the sum of the measures of its parts at every level. Durations
// are wall-clock milliseconds, tokens exact integers, cost CNY nano-yuan, rates
// fractions in [0, 1]; `null` always means "no sample", never zero.

// --- vocabulary -------------------------------------------------------------

/** `agent`: a task that runs one agent directly. `platform`: runtime calls that belong to no task. */
export const OBSERVATION_TYPES = [
  'workflow',
  'workgroup',
  'digital-employee',
  'agent',
  'platform',
] as const
export const ObservationTypeSchema = z.enum(OBSERVATION_TYPES)
export type ObservationType = z.infer<typeof ObservationTypeSchema>
/** The types whose runs are units (tasks and cases). */
export type ObservationUnitType = Exclude<ObservationType, 'platform'>

export const OBSERVATION_ASPECTS = [
  'overview',
  'cost',
  'time',
  'quality',
  'human',
  'stability',
  'records',
] as const
export type ObservationAspect = (typeof OBSERVATION_ASPECTS)[number]

/** What an "only" filter can narrow to. The first five narrow to a part of each run. */
export const OBSERVATION_ONLY_KINDS = [
  'stage',
  'agent',
  'model',
  'cause',
  'system',
  'origin',
  'owner',
  'version',
] as const
export const ObservationOnlyKindSchema = z.enum(OBSERVATION_ONLY_KINDS)
export type ObservationOnlyKind = z.infer<typeof ObservationOnlyKindSchema>

export const OBSERVATION_PART_KINDS = ['stage', 'agent', 'model', 'cause', 'system'] as const
export type ObservationPartKind = (typeof OBSERVATION_PART_KINDS)[number]

/** Dimensions a summary is broken down by. */
export const OBSERVATION_DIMENSIONS = [
  'type',
  'capability',
  'stage',
  'agent',
  'model',
  'cause',
  'system',
  'origin',
  'owner',
  'version',
] as const
export type ObservationDimension = (typeof OBSERVATION_DIMENSIONS)[number]

/**
 * What the "break down by" control of the page can select: the dimensions above,
 * the units themselves (served by the unit list), and two dimensions of human
 * gates that are read from the gate details rather than from a breakdown.
 */
export const OBSERVATION_BY = [...OBSERVATION_DIMENSIONS, 'unit', 'gate', 'handler'] as const
export type ObservationBy = (typeof OBSERVATION_BY)[number]

/**
 * How a unit ended, in five classes. `interrupted` is a task waiting for
 * someone to resume or cancel it; `active` is queued, running or waiting for
 * people. The success rate is succeeded ÷ (succeeded + failed + canceled).
 */
export const OBSERVATION_UNIT_STATUSES = [
  'succeeded',
  'failed',
  'canceled',
  'interrupted',
  'active',
] as const
export type ObservationUnitStatus = (typeof OBSERVATION_UNIT_STATUSES)[number]

/** Filters of the unit list. `running`, `waiting` and `interrupted` ignore the time window. */
export const OBSERVATION_UNIT_FILTERS = [
  'all',
  'running',
  'waiting',
  'interrupted',
  'succeeded',
  'failed',
  'canceled',
] as const
export type ObservationUnitFilter = (typeof OBSERVATION_UNIT_FILTERS)[number]

export const OBSERVATION_UNIT_SORTS = ['start', 'lead', 'cost', 'interventions'] as const
export type ObservationUnitSort = (typeof OBSERVATION_UNIT_SORTS)[number]

export const OBSERVATION_BUCKETS = ['1h', '3h', 'day', 'week'] as const
export type ObservationBucket = (typeof OBSERVATION_BUCKETS)[number]

// --- page sizes ---------------------------------------------------------------
//
// RFC-633: no statistic has a unit limit any more — every number covers every unit of the
// window. What remains are the sizes of the pages a list is read in.

/** Newest units offered by the scope picker of one capability. */
export const OBSERVATION_RECENT_UNITS = 50
export const OBSERVATION_UNIT_PAGE_SIZE = 25
export const OBSERVATION_CALL_PAGE_SIZE = 50
/** Rows of a page of the waiting list and of the alert lists. */
export const OBSERVATION_LIVE_PAGE_SIZE = 50
/** "By task and case" lists the costliest units only; the unit list has them all. */
export const OBSERVATION_UNIT_TOP = 50

/** The reserved capability id of units that have no source id. */
export const OBSERVATION_NO_CAPABILITY = '-'

// --- scope --------------------------------------------------------------------

export interface ObservationPosition {
  readonly type: ObservationType | null
  /** Source id; `-` for units without one; a system-work kind under `platform`. */
  readonly capability: string | null
  /** A task id or a case id. */
  readonly unit: string | null
}

export interface ObservationOnly {
  readonly kind: ObservationOnlyKind
  readonly key: string
}

export type ObservationLevel = 'all' | 'type' | 'capability' | 'unit'
export type ObservationViewerScope = 'all' | 'own'
export type ObservationGrain = 'unit' | 'part'

export function observationLevel(position: ObservationPosition): ObservationLevel {
  if (position.unit !== null) return 'unit'
  if (position.capability !== null) return 'capability'
  return position.type === null ? 'all' : 'type'
}

export function isObservationPartKind(kind: ObservationOnlyKind): kind is ObservationPartKind {
  return (OBSERVATION_PART_KINDS as readonly string[]).includes(kind)
}

/**
 * Whether the numbers are about whole runs or about a part of each run.
 * Platform calls have no runs, so they are always read at part grain.
 */
export function observationGrain(
  position: ObservationPosition,
  only: ObservationOnly | null,
): ObservationGrain {
  if (position.type === 'platform') return 'part'
  return only !== null && isObservationPartKind(only.kind) ? 'part' : 'unit'
}

/**
 * proposal §4.3 — where each "only" filter is offered.
 *
 * - stage: inside one capability or one unit, never for agent tasks (one stage) or platform calls;
 * - agent, model: anywhere;
 * - cause, system: anywhere except under platform calls (there the capability is the system kind);
 * - origin, owner: above the unit level, never under platform calls; owner needs the right to read every task;
 * - version: one workflow or one digital employee.
 */
export function observationOnlyAllowed(
  position: ObservationPosition,
  kind: ObservationOnlyKind,
  viewerScope: ObservationViewerScope,
): boolean {
  const level = observationLevel(position)
  const platform = position.type === 'platform'
  switch (kind) {
    case 'stage':
      return (level === 'capability' || level === 'unit') && !platform && position.type !== 'agent'
    case 'agent':
    case 'model':
      return true
    case 'cause':
    case 'system':
      return !platform
    case 'origin':
      return level !== 'unit' && !platform
    case 'owner':
      return level !== 'unit' && !platform && viewerScope === 'all'
    case 'version':
      return (
        level === 'capability' &&
        (position.type === 'workflow' || position.type === 'digital-employee')
      )
  }
}

/**
 * The dimensions a summary of this scope is broken down by, before the page
 * picks the ones an aspect shows. A dimension that already is the "only" filter
 * is left out.
 */
export function observationDimensionsOf(
  position: ObservationPosition,
  only: ObservationOnly | null,
  viewerScope: ObservationViewerScope,
): readonly ObservationDimension[] {
  const level = observationLevel(position)
  const dimensions: ObservationDimension[] = []
  if (level === 'all') dimensions.push('type')
  if (level === 'all' || level === 'type') dimensions.push('capability')
  for (const kind of OBSERVATION_ONLY_KINDS) {
    if (level === 'unit' && !isObservationPartKind(kind)) continue
    if (observationOnlyAllowed(position, kind, viewerScope)) dimensions.push(kind)
  }
  return dimensions.filter((dimension) => dimension !== only?.kind)
}

/**
 * Whether "actual spend" — what was spent inside the window, by the time of each call —
 * exists for a scope.
 *
 * - Not for one unit: it has no window.
 * - Not under platform calls: they belong to no task and are counted by their own start
 *   already, so the cost the scope shows is what was actually spent.
 * - Not for a part told apart only through executions: a stage or a cause.
 *
 * Every kind of system work is offered: each records its calls with its kind, the platform's
 * sessions inside a task (commit and push, conflict resolution) too, so the call ledger's kind
 * filter finds them.
 */
export function observationActualOffered(
  position: ObservationPosition,
  only: ObservationOnly | null,
): boolean {
  if (position.unit !== null || position.type === 'platform') return false
  return only === null || (only.kind !== 'stage' && only.kind !== 'cause')
}

/** The key an agent is grouped by: its id, or `~` + its name when a call carries no agent id. */
export function observationAgentKey(agentId: string | null, agentName: string): string {
  return agentId !== null && agentId !== '' ? agentId : `~${agentName}`
}

/** Both halves are percent-encoded, so the `/` between them cannot occur inside either. */
export function observationModelKey(runtimeKey: string, model: string): string {
  return `${encodeURIComponent(runtimeKey)}/${encodeURIComponent(model)}`
}

export function parseObservationModelKey(
  key: string,
): { readonly runtimeKey: string; readonly model: string } | null {
  const at = key.indexOf('/')
  if (at < 0 || key.indexOf('/', at + 1) >= 0) return null
  try {
    return {
      runtimeKey: decodeURIComponent(key.slice(0, at)),
      model: decodeURIComponent(key.slice(at + 1)),
    }
  } catch {
    return null
  }
}

// --- time ---------------------------------------------------------------------

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

export const OBSERVATION_BUCKET_MS = {
  '1h': HOUR_MS,
  '3h': 3 * HOUR_MS,
  day: DAY_MS,
  week: 7 * DAY_MS,
} as const satisfies Record<ObservationBucket, number>

/** Bucket of the trend charts (units by their start). The four presets give 3h, day, week, week. */
export function observationTrendBucket(spanMs: number): ObservationBucket {
  if (spanMs <= 12 * HOUR_MS) return '1h'
  if (spanMs <= 4 * DAY_MS) return '3h'
  if (spanMs <= 14 * DAY_MS) return 'day'
  return 'week'
}

/** Bucket of the actual-spend chart (calls by their start). The four presets give 3h, day, day, week. */
export function observationActualBucket(spanMs: number): ObservationBucket {
  if (spanMs <= 12 * HOUR_MS) return '1h'
  if (spanMs <= 4 * DAY_MS) return '3h'
  if (spanMs <= 62 * DAY_MS) return 'day'
  return 'week'
}

/**
 * Start of the bucket that holds `time`, aligned to local time at `tzOffset`
 * minutes east of UTC: whole hours, hours divisible by three, midnight, Monday
 * midnight.
 */
export function observationBucketStart(
  time: number,
  bucket: ObservationBucket,
  tzOffset: number,
): number {
  const shift = tzOffset * 60_000
  const local = time + shift
  if (bucket !== 'week') {
    const size = OBSERVATION_BUCKET_MS[bucket]
    return Math.floor(local / size) * size - shift
  }
  const day = Math.floor(local / DAY_MS)
  // Day 0 of the epoch was a Thursday; (day + 3) mod 7 is 0 on Mondays.
  const sinceMonday = (((day + 3) % 7) + 7) % 7
  return (day - sinceMonday) * DAY_MS - shift
}

/** The aligned buckets that cover `[from, to)`; the first and the last may be partial. */
export function observationBucketsOf(
  from: number,
  to: number,
  bucket: ObservationBucket,
  tzOffset: number,
): readonly { readonly start: number; readonly end: number }[] {
  const size = OBSERVATION_BUCKET_MS[bucket]
  const buckets: { start: number; end: number }[] = []
  for (let start = observationBucketStart(from, bucket, tzOffset); start < to; start += size) {
    buckets.push({ start, end: start + size })
  }
  return buckets
}

// --- hints --------------------------------------------------------------------

/** proposal §5.6 — the aspect a hint sends the reader to. */
export const OBSERVATION_HINT_ASPECT = {
  'wait-dominant': 'human',
  'gate-slow': 'human',
  'output-rejected': 'quality',
  'rework-cost': 'cost',
  'clarify-mostly-recommended': 'human',
  'options-unfit': 'human',
  'loop-capped': 'stability',
  'auto-retry-high': 'stability',
  'first-pass-low': 'quality',
  'coordination-high': 'cost',
  'completion-rejected': 'quality',
  'human-delivery-slow': 'human',
  'blocked-high': 'human',
  'work-item-repeated': 'time',
} as const satisfies Record<ProcessHintId, ObservationAspect>

/** Hints about one fixed kind of human gate; `gate-slow` names its kind in its parameters. */
export const OBSERVATION_HINT_GATE = {
  'clarify-mostly-recommended': 'clarify',
  'options-unfit': 'clarify',
  'human-delivery-slow': 'delivery',
  'blocked-high': 'blocked',
} as const satisfies Partial<Record<ProcessHintId, ProcessGateKind>>

/** The rules that apply to tasks running one agent directly (proposal §5.6). */
export const OBSERVATION_AGENT_HINTS: readonly ProcessHintId[] = [
  'wait-dominant',
  'gate-slow',
  'clarify-mostly-recommended',
  'options-unfit',
  'auto-retry-high',
  'first-pass-low',
]

// --- queries ------------------------------------------------------------------

const idText = (max: number) => z.string().min(1).check(utf16MaxLength(max))
const scopeShape = {
  type: ObservationTypeSchema.optional(),
  capability: idText(200).optional(),
}
const onlyShape = {
  onlyKind: ObservationOnlyKindSchema.optional(),
  only: idText(600).optional(),
}
const windowShape = {
  from: z.coerce.number().int().min(0),
  to: z.coerce.number().int().min(1),
  /** Minutes east of UTC used to align time buckets. */
  tzOffset: z.coerce.number().int().min(-840).max(840).default(0),
}
const pageShape = { page: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1) }

const validWindow = (v: { from: number; to: number }) =>
  v.to > v.from && v.to - v.from <= OBSERVATION_MAX_WINDOW_MS
const validScope = (v: { type?: ObservationType; capability?: string }) =>
  v.capability === undefined || v.type !== undefined
const validOnly = (v: { onlyKind?: ObservationOnlyKind; only?: string }) =>
  (v.onlyKind === undefined) === (v.only === undefined)

export const ObservationScopesQuerySchema = z
  .object({ ...scopeShape, ...windowShape })
  .refine(validWindow, { message: 'invalid-window' })
  .refine(validScope, { message: 'capability-needs-type' })
export type ObservationScopesQuery = z.infer<typeof ObservationScopesQuerySchema>

export const ObservationSummaryQuerySchema = z
  .object({
    ...scopeShape,
    ...onlyShape,
    ...windowShape,
    compare: z.enum(PROCESS_COMPARE_MODES).default('off'),
    /** With `compare=version`: units of a revision below it are the baseline. */
    split: z.coerce.number().int().min(0).optional(),
    /**
     * RFC-633 §8.4: the breakdowns to return besides stage and cause (always returned where
     * offered), comma-separated. Omitted: every dimension the scope offers.
     */
    breakdowns: z
      .string()
      .check(utf16MaxLength(200))
      .transform((value) => value.split(',').filter((item) => item !== ''))
      .pipe(z.array(z.enum(OBSERVATION_DIMENSIONS)))
      .optional(),
    /**
     * RFC-633: the page of resolved alerts. A page after the first is answered with that page
     * alone (`resolvedAlertsOnly`): the rest of the summary is not computed again.
     */
    resolvedPage: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
  })
  .refine(validWindow, { message: 'invalid-window' })
  .refine(validScope, { message: 'capability-needs-type' })
  .refine(validOnly, { message: 'only-incomplete' })
  .refine((v) => v.compare !== 'version' || v.split !== undefined, { message: 'split-required' })
export type ObservationSummaryQuery = z.infer<typeof ObservationSummaryQuerySchema>

export const ObservationUnitsQuerySchema = z
  .object({
    ...scopeShape,
    ...onlyShape,
    ...windowShape,
    ...pageShape,
    status: z.enum(OBSERVATION_UNIT_FILTERS).default('all'),
    /** Matches the name or the id. */
    q: z.string().trim().min(1).check(utf16MaxLength(200)).optional(),
    sort: z.enum(OBSERVATION_UNIT_SORTS).default('start'),
    direction: z.enum(['asc', 'desc']).default('desc'),
  })
  .refine(validWindow, { message: 'invalid-window' })
  .refine(validScope, { message: 'capability-needs-type' })
  .refine(validOnly, { message: 'only-incomplete' })
export type ObservationUnitsQuery = z.infer<typeof ObservationUnitsQuerySchema>

export const ObservationCallsQuerySchema = z
  .object({ ...scopeShape, ...onlyShape, ...windowShape, ...pageShape })
  .refine(validWindow, { message: 'invalid-window' })
  .refine(validScope, { message: 'capability-needs-type' })
  .refine(validOnly, { message: 'only-incomplete' })
export type ObservationCallsQuery = z.infer<typeof ObservationCallsQuerySchema>

export const ObservationUnitParamsSchema = z.object({
  type: z.enum(['workflow', 'workgroup', 'digital-employee', 'agent']),
  unitId: idText(200),
})
export type ObservationUnitParams = z.infer<typeof ObservationUnitParamsSchema>

export const ObservationUnitQuerySchema = z
  .object({ ...onlyShape })
  .refine(validOnly, { message: 'only-incomplete' })
export type ObservationUnitQuery = z.infer<typeof ObservationUnitQuerySchema>

export const ObservationUnitCallsQuerySchema = z
  .object({ ...onlyShape, ...pageShape })
  .refine(validOnly, { message: 'only-incomplete' })
export type ObservationUnitCallsQuery = z.infer<typeof ObservationUnitCallsQuerySchema>

/** "Right now": no window. Only filters of whole runs (origin, owner, version) are accepted. */
export const ObservationLiveQuerySchema = z
  .object({
    ...scopeShape,
    ...onlyShape,
    /** RFC-633: pages of the waiting list and of the open alerts. */
    waitingPage: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
    alertsPage: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
  })
  .refine(validScope, { message: 'capability-needs-type' })
  .refine(validOnly, { message: 'only-incomplete' })
export type ObservationLiveQuery = z.infer<typeof ObservationLiveQuerySchema>

export const ObservationActualQuerySchema = z
  .object({ ...scopeShape, ...onlyShape, ...windowShape })
  .refine(validWindow, { message: 'invalid-window' })
  .refine(validScope, { message: 'capability-needs-type' })
  .refine(validOnly, { message: 'only-incomplete' })
export type ObservationActualQuery = z.infer<typeof ObservationActualQuerySchema>

// --- measures -------------------------------------------------------------------

export type ObservationLabel = string | { readonly 'zh-CN': string; readonly 'en-US': string }

export interface ObservationTokens {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  /** Includes reasoning. */
  readonly output: number
}

export const NO_OBSERVATION_TOKENS: ObservationTokens = {
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
}

export function observationTokenTotal(tokens: ObservationTokens): number {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output
}

export type ObservationStatusCounts = Readonly<Record<ObservationUnitStatus, number>>

/** Totals of the executions (or calls) that ran for one cause. */
export interface ObservationCauseMeasure {
  readonly cause: ProcessCauseGroup
  readonly tokens: number
  readonly costNano: number
  readonly runs: number
  /** Summed duration of those runs. */
  readonly activeMs: number
}

export interface ObservationSystemMeasure {
  /** A `ProcessSystemWorkKind`, or the kind a call was recorded with. */
  readonly kind: string
  readonly tokens: number
  readonly costNano: number
  readonly calls: number
}

/** Closed, non-void rounds of one kind of human gate. */
export interface ObservationGateMeasure {
  readonly kind: ProcessGateKind
  readonly rounds: number
  readonly waitMs: ProcessStat
  readonly waitTotalMs: number
  /** Rounds that ended in a decision (review, completion, plan confirmation, approval). */
  readonly judged: number
  /** Judged rounds that did not approve. */
  readonly rejected: number
}

/**
 * One set of measures. The summary of a scope, its comparison baseline and every
 * row of every breakdown have this shape, so a number means the same thing
 * wherever it is shown. Ratios are derived by `observationMetricValue`.
 *
 * At part grain (an "only" filter on a stage, agent, model, cause or system
 * kind, or platform calls) the fields that describe whole runs are `null`.
 */
export interface ObservationMeasures {
  /** Unit grain: units of the group. Part grain: units that have something in the part. */
  readonly units: number
  readonly statuses: ObservationStatusCounts | null
  /** Usage of every unit, running ones up to now. */
  readonly tokens: ObservationTokens
  readonly costNano: number
  readonly calls: number
  readonly endedCalls: number
  /** Ended calls that failed or were interrupted. */
  readonly failedCalls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  /** Totals over ended units that have a usage record; the per-unit means divide by `sample`. */
  readonly perUnit: {
    readonly sample: number
    readonly tokens: number
    readonly costNano: number
  } | null
  /** Lead time of succeeded units. */
  readonly lead: ProcessStat | null
  /** Sums over succeeded units that have a running-time record. */
  readonly time: {
    readonly sample: number
    readonly leadMs: number
    readonly autoMs: number
    readonly waitMs: number
    readonly otherMs: number
    readonly waits: readonly { readonly kind: ProcessGateKind; readonly ms: number }[]
  } | null
  /** Succeeded units, and those among them that passed first time. */
  readonly firstPass: { readonly sample: number; readonly passed: number } | null
  /** Sums over ended units; the per-unit mean divides by `sample`. */
  readonly interventions: {
    readonly sample: number
    readonly gates: number
    readonly manualRetries: number
    readonly operations: number
  } | null
  /** Six groups, totals; their tokens and cost add up to `tokens` and `costNano`. */
  readonly causes: readonly ObservationCauseMeasure[]
  /** What the `system` cause was spent on, largest first. */
  readonly system: readonly ObservationSystemMeasure[]
  /** Executions; calls when the summary says `runsAre: 'calls'`. */
  readonly runs: {
    readonly count: number
    readonly ended: number
    readonly failed: number
    readonly retries: number
    readonly interrupted: number
  }
  /**
   * The duration of those runs summed per unit: the median and P90 over succeeded units
   * (RFC-616's sample); `total` over every unit, like `runs.count` and the token totals.
   */
  readonly runMs: ProcessStat & { readonly total: number }
  /** Failure codes of the executions, most frequent first, at most ten. */
  readonly failureCodes: readonly { readonly code: string; readonly runs: number }[]
  readonly gates: readonly ObservationGateMeasure[]
  /** Waiting time of every closed, non-void round of any kind. */
  readonly gateWaitMs: ProcessStat & { readonly total: number }
  readonly review: { readonly firstRounds: number; readonly firstPassed: number } | null
  readonly clarify: {
    /** Units that asked at least once. */
    readonly units: number
    readonly rounds: number
  } | null
  readonly stability: {
    readonly recoveries: number
    readonly manualRetries: number
    readonly limitCancellations: number
    readonly repairs: number
  } | null
}

// --- metrics derived from measures ------------------------------------------------

export const OBSERVATION_METRIC_IDS = [
  'units',
  'succeededUnits',
  'failedUnits',
  'canceledUnits',
  'interruptedUnits',
  'activeUnits',
  'successRate',
  'costNano',
  'tokens',
  'calls',
  'costNanoPerUnit',
  'tokensPerUnit',
  'costNanoPerRun',
  'leadP50',
  'leadP90',
  'flowEfficiency',
  'waitShare',
  'otherShare',
  'firstPassRate',
  'reviewFirstPassRate',
  'reviewRejectRate',
  'gateRejectRate',
  'wasteShare',
  'wasteRunShare',
  'systemShare',
  'interventionsPerUnit',
  'gateRounds',
  'gateWaitP50',
  'gateWaitP90',
  'gateWaitTotal',
  'reviewWaitP50',
  'reviewWaitP90',
  'clarifyAnswerP50',
  'runs',
  'runsPerUnit',
  'failedRuns',
  'retries',
  'interruptedRuns',
  'runFailureRate',
  'retryRate',
  'runMsP50',
  'runMsP90',
  'runMsTotal',
] as const
export type ObservationMetricId = (typeof OBSERVATION_METRIC_IDS)[number]

/** Which way is an improvement; `neutral` metrics get a direction but no verdict. */
export const OBSERVATION_METRIC_BETTER = {
  units: 'neutral',
  succeededUnits: 'neutral',
  failedUnits: 'down',
  canceledUnits: 'neutral',
  interruptedUnits: 'down',
  activeUnits: 'neutral',
  successRate: 'up',
  costNano: 'down',
  tokens: 'down',
  calls: 'neutral',
  costNanoPerUnit: 'down',
  tokensPerUnit: 'down',
  costNanoPerRun: 'down',
  leadP50: 'down',
  leadP90: 'down',
  flowEfficiency: 'up',
  waitShare: 'down',
  otherShare: 'down',
  firstPassRate: 'up',
  reviewFirstPassRate: 'up',
  reviewRejectRate: 'down',
  gateRejectRate: 'down',
  wasteShare: 'down',
  wasteRunShare: 'down',
  systemShare: 'neutral',
  interventionsPerUnit: 'down',
  gateRounds: 'neutral',
  gateWaitP50: 'down',
  gateWaitP90: 'down',
  gateWaitTotal: 'down',
  reviewWaitP50: 'down',
  reviewWaitP90: 'down',
  clarifyAnswerP50: 'down',
  runs: 'neutral',
  runsPerUnit: 'down',
  failedRuns: 'down',
  retries: 'down',
  interruptedRuns: 'down',
  runFailureRate: 'down',
  retryRate: 'down',
  runMsP50: 'down',
  runMsP90: 'down',
  runMsTotal: 'neutral',
} as const satisfies Record<ObservationMetricId, 'up' | 'down' | 'neutral'>

/** Metrics that are fractions: a change is stated in percentage points. */
export const OBSERVATION_RATE_METRICS: ReadonlySet<ObservationMetricId> = new Set([
  'successRate',
  'flowEfficiency',
  'waitShare',
  'otherShare',
  'firstPassRate',
  'reviewFirstPassRate',
  'reviewRejectRate',
  'gateRejectRate',
  'wasteShare',
  'wasteRunShare',
  'systemShare',
  'runFailureRate',
  'retryRate',
])

/** The metrics a trend point carries. */
export const OBSERVATION_TREND_METRICS = [
  'units',
  'successRate',
  'costNano',
  'tokens',
  'costNanoPerUnit',
  'tokensPerUnit',
  'leadP50',
  'waitShare',
  'firstPassRate',
  'interventionsPerUnit',
  'runs',
  'runFailureRate',
  'retryRate',
  'runMsP50',
  'wasteRunShare',
  'gateRounds',
] as const satisfies readonly ObservationMetricId[]
export type ObservationTrendMetric = (typeof OBSERVATION_TREND_METRICS)[number]

/** The causes that are rework or retries: tokens spent doing something again. */
export const OBSERVATION_WASTE_CAUSES: readonly ProcessCauseGroup[] = [
  'review-rework',
  'auto-retry',
  'other-rerun',
]

const ratio = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null)
const gateOf = (measures: ObservationMeasures, kind: ProcessGateKind) =>
  measures.gates.find((gate) => gate.kind === kind) ?? null

/**
 * The one definition of every headline number: tiles, table columns and trend
 * points all go through it. `null` means the measure has no sample at this
 * grain or in this group.
 */
export function observationMetricValue(
  measures: ObservationMeasures,
  id: ObservationMetricId,
): number | null {
  const statuses = measures.statuses
  const tokens = observationTokenTotal(measures.tokens)
  const wasteOf = (pick: (cause: ObservationCauseMeasure) => number) =>
    measures.causes
      .filter((cause) => OBSERVATION_WASTE_CAUSES.includes(cause.cause))
      .reduce((sum, cause) => sum + pick(cause), 0)
  switch (id) {
    case 'units':
      return measures.units
    case 'succeededUnits':
      return statuses?.succeeded ?? null
    case 'failedUnits':
      return statuses?.failed ?? null
    case 'canceledUnits':
      return statuses?.canceled ?? null
    case 'interruptedUnits':
      return statuses?.interrupted ?? null
    case 'activeUnits':
      return statuses?.active ?? null
    case 'successRate':
      return statuses === null
        ? null
        : ratio(statuses.succeeded, statuses.succeeded + statuses.failed + statuses.canceled)
    case 'costNano':
      return measures.costNano
    case 'tokens':
      return tokens
    case 'calls':
      return measures.calls
    case 'costNanoPerUnit':
      return measures.perUnit === null
        ? null
        : ratio(measures.perUnit.costNano, measures.perUnit.sample)
    case 'tokensPerUnit':
      return measures.perUnit === null
        ? null
        : ratio(measures.perUnit.tokens, measures.perUnit.sample)
    case 'costNanoPerRun':
      return ratio(measures.costNano, measures.runs.count)
    case 'leadP50':
      return measures.lead?.p50 ?? null
    case 'leadP90':
      return measures.lead?.p90 ?? null
    case 'flowEfficiency':
      return measures.time === null ? null : ratio(measures.time.autoMs, measures.time.leadMs)
    case 'waitShare':
      return measures.time === null ? null : ratio(measures.time.waitMs, measures.time.leadMs)
    case 'otherShare':
      return measures.time === null ? null : ratio(measures.time.otherMs, measures.time.leadMs)
    case 'firstPassRate':
      return measures.firstPass === null
        ? null
        : ratio(measures.firstPass.passed, measures.firstPass.sample)
    case 'reviewFirstPassRate':
      return measures.review === null
        ? null
        : ratio(measures.review.firstPassed, measures.review.firstRounds)
    case 'reviewRejectRate': {
      const review = gateOf(measures, 'review')
      return review === null ? null : ratio(review.rejected, review.judged)
    }
    case 'gateRejectRate':
      return ratio(
        measures.gates.reduce((sum, gate) => sum + gate.rejected, 0),
        measures.gates.reduce((sum, gate) => sum + gate.judged, 0),
      )
    case 'wasteShare':
      return ratio(
        wasteOf((cause) => cause.tokens),
        tokens,
      )
    case 'wasteRunShare':
      return ratio(
        wasteOf((cause) => cause.runs),
        measures.causes.reduce((sum, cause) => sum + cause.runs, 0),
      )
    case 'systemShare':
      return ratio(measures.causes.find((cause) => cause.cause === 'system')?.tokens ?? 0, tokens)
    case 'interventionsPerUnit':
      return measures.interventions === null
        ? null
        : ratio(
            measures.interventions.gates +
              measures.interventions.manualRetries +
              measures.interventions.operations,
            measures.interventions.sample,
          )
    case 'gateRounds':
      return measures.gates.reduce((sum, gate) => sum + gate.rounds, 0)
    case 'gateWaitP50':
      return measures.gateWaitMs.p50
    case 'gateWaitP90':
      return measures.gateWaitMs.p90
    case 'gateWaitTotal':
      return measures.gateWaitMs.total
    case 'reviewWaitP50':
      return gateOf(measures, 'review')?.waitMs.p50 ?? null
    case 'reviewWaitP90':
      return gateOf(measures, 'review')?.waitMs.p90 ?? null
    case 'clarifyAnswerP50':
      return gateOf(measures, 'clarify')?.waitMs.p50 ?? null
    case 'runs':
      return measures.runs.count
    case 'runsPerUnit':
      return ratio(measures.runs.count, measures.units)
    case 'failedRuns':
      return measures.runs.failed
    case 'retries':
      return measures.runs.retries
    case 'interruptedRuns':
      return measures.runs.interrupted
    case 'runFailureRate':
      return ratio(measures.runs.failed, measures.runs.ended)
    case 'retryRate':
      // Over the runs inside the scope. That is `runs.count`, except for a wrapper: its count
      // is its own invocations, while the retries are those of what ran inside it.
      return ratio(
        measures.runs.retries,
        measures.causes.reduce((sum, cause) => sum + cause.runs, 0),
      )
    case 'runMsP50':
      return measures.runMs.p50
    case 'runMsP90':
      return measures.runMs.p90
    case 'runMsTotal':
      return measures.runMs.total
  }
}

// --- responses: common pieces -------------------------------------------------------

export interface ObservationUnitRef {
  readonly type: ObservationUnitType
  readonly id: string
  readonly name: string
  /** RFC-633 §7.3: the unit was archived — only its statistics are kept; it cannot be opened. */
  readonly archived?: boolean
}

export interface ObservationCapabilityRef {
  readonly type: ObservationType
  /** `-` for units without a source id. */
  readonly id: string
  /** null: the capability no longer exists, or the units have no source. */
  readonly name: string | null
  readonly deleted: boolean
}

/** The scope a response was computed for, with the names the page shows. */
export interface ObservationScopeEcho {
  readonly type: ObservationType | null
  readonly capability: ObservationCapabilityRef | null
  readonly unit: (ObservationUnitRef & { readonly taskId: string | null }) | null
  readonly only: (ObservationOnly & { readonly label: ObservationLabel | null }) | null
}

/**
 * RFC-633 §6 / §5.5 — how complete and how fresh the statistics behind a response are. A window
 * not yet covered by the history backfill is answered with `observation-not-covered` instead of
 * numbers (`OBSERVATION_NOT_COVERED_CODE`).
 */
export interface ObservationCoverage {
  /** Units that started at or after it are all projected; null before the backfill started. */
  readonly coveredFrom: number | null
  /** The history backfill has reached the start of the retention period. */
  readonly complete: boolean
  readonly backfill: { readonly done: number; readonly total: number }
  /** How far behind the live part of the projection is; null when it is not behind. */
  readonly lagMs: number | null
  /** Units whose statistics could not be computed (they count with their last numbers, or not at all). */
  readonly failedUnits: number
  /**
   * Every unit that has not ended has been projected once (design §5.4, §6): until then "right
   * now" has no numbers (`observation-not-covered`).
   */
  readonly unfinishedProjected: boolean
  /**
   * The version of the scope the numbers are of (`observation.changed` frames carry the same
   * numbers): a refetch that comes back older than a frame already seen is fetched once more.
   */
  readonly version: number
}

/** The error code of a window the history backfill has not reached yet (HTTP 409). */
export const OBSERVATION_NOT_COVERED_CODE = 'observation-not-covered'

interface ObservationEnvelope {
  readonly asOf: number
  readonly scope: ObservationScopeEcho
  /** `all`: every unit; `own`: units the viewer owns or takes part in. */
  readonly viewerScope: ObservationViewerScope
  readonly identities: readonly ProcessIdentity[]
  readonly coverage: ObservationCoverage
}

export interface ObservationAlert {
  readonly id: string
  readonly rule: string
  readonly severity: string
  readonly detectedAt: number
  readonly resolvedAt: number | null
  readonly unit: ObservationUnitRef
  readonly capabilityName: string | null
  /** RFC-633: the unit's facts were archived — only its statistics are kept; it cannot be opened. */
  readonly archived?: boolean
}

export interface ObservationHint {
  readonly id: ProcessHintId
  readonly severity: ProcessHintSeverity
  /** Numbers and names the localized sentence is filled with. */
  readonly params: Readonly<Record<string, string | number | null>>
  /** The capability the hint is about; null when the scope is that capability. */
  readonly capability: ObservationCapabilityRef | null
  readonly aspect: ObservationAspect
  /** The kind of human gate to show in the human aspect. */
  readonly gate: ProcessGateKind | null
  /**
   * The stage the hint's sentence names (`params.stageKey`), with what the page needs to name
   * it — also when the hint is about another capability than the scope's. Null when the hint
   * names no stage, or the stage is not in that capability's catalogue.
   */
  readonly stage: {
    readonly key: string
    readonly label: ObservationLabel
    readonly kind: ProcessStageKind
  } | null
}

/** What tasks started by the units of a scope spent; never part of a total. */
export interface ObservationInvoked {
  readonly tasks: number
  readonly tokens: number
  readonly costNano: number
  readonly unpriced: boolean
  /** By the stage that started them (a call node, or a work item that used a workflow as a tool). */
  readonly byStage: readonly {
    readonly stageKey: string
    readonly tasks: number
    readonly tokens: number
    readonly costNano: number
    /** Some calls of these tasks have no price: the cost is a lower bound. */
    readonly unpriced: boolean
  }[]
}

// --- responses: scopes --------------------------------------------------------------

export interface ObservationScopes {
  readonly asOf: number
  readonly from: number
  readonly to: number
  readonly viewerScope: ObservationViewerScope
  readonly coverage: ObservationCoverage
  readonly types: readonly {
    readonly type: ObservationType
    /** Units started in the window; calls for `platform`. */
    readonly units: number
    readonly capabilities: readonly (ObservationCapabilityRef & { readonly units: number })[]
  }[]
  /** With `capability`: its newest units, for the picker. */
  readonly recentUnits:
    | readonly {
        readonly id: string
        readonly name: string
        readonly startedAt: number
        readonly status: ObservationUnitStatus
        /** RFC-633: archived — only its statistics are kept; it cannot be opened. */
        readonly archived?: boolean
      }[]
    | null
  /** With a workflow or digital-employee `capability`: revisions seen in the window, newest first. */
  readonly revisions: readonly { readonly revision: number; readonly units: number }[] | null
}

// --- responses: summary -------------------------------------------------------------

export interface ObservationTrendPoint {
  readonly start: number
  readonly end: number
  readonly values: Readonly<Record<ObservationTrendMetric, number | null>>
  readonly tokens: ObservationTokens
}

/** Columns only one capability type has, on the rows of a breakdown by capability. */
export interface ObservationCapabilityExtra {
  readonly mode?: WorkgroupMode | null
  readonly roundsPerUnit?: number | null
  readonly assignmentsPerUnit?: number | null
  readonly coordinationShare?: number | null
  readonly mergeRate?: number | null
  readonly blockedRate?: number | null
}

export interface ObservationBreakdownRow {
  readonly key: string
  /** null: the page names the key itself (type, cause, system kind, origin, version). */
  readonly label: ObservationLabel | null
  /** A second line: the capability's type, the model's runtime. */
  readonly sub: string | null
  /**
   * false: an "only" filter is active and this row shows both conditions at
   * once, so clicking it would replace the filter and change the numbers.
   */
  readonly drill: boolean
  readonly measures: ObservationMeasures
  readonly capability?: ObservationCapabilityRef
  readonly stage?: {
    readonly kind: ProcessStageKind
    readonly parentKey: string | null
    readonly order: number
    readonly removed: boolean
  }
  readonly model?: {
    readonly runtimeKey: string
    readonly runtimeName: string | null
    readonly protocol: string
    readonly model: string
  }
  readonly userId?: string
  readonly extra?: ObservationCapabilityExtra
  /**
   * A stage that started other tasks: what those tasks spent. Not part of any total. `unpriced`:
   * some of their calls have no price, so the cost is a lower bound.
   */
  readonly invoked?: {
    readonly tasks: number
    readonly tokens: number
    readonly costNano: number
    readonly unpriced: boolean
  }
  /** Stage rows under a comparison. */
  readonly baseline?: { readonly runMsP50: number | null; readonly tokens: number | null } | null
}

export interface ObservationBreakdown {
  readonly dimension: ObservationDimension
  /** RFC-633: every value of the dimension, none merged away. */
  readonly rows: readonly ObservationBreakdownRow[]
  /** false: counts and durations of the rows overlap (a call that used two models is under both). */
  readonly countsAdditive: boolean
}

/** RFC-633 §8.4 — a value an "only" filter can be set to, as the scope bar offers it. */
export interface ObservationOnlyCandidate {
  readonly key: string
  readonly label: ObservationLabel | null
  readonly sub: string | null
  readonly userId?: string
  readonly model?: ObservationBreakdownRow['model']
  readonly stage?: ObservationBreakdownRow['stage']
}

/** A page of alerts, newest first. */
export interface ObservationAlertPage {
  readonly items: readonly ObservationAlert[]
  readonly total: number
  readonly page: number
  readonly pageSize: number
}

/** Detail of each kind of human gate, in the shapes RFC-616 introduced. */
export interface ObservationGateDetails {
  readonly review: ProcessReviewSummary | null
  readonly clarify: ProcessClarifySummary | null
  readonly mindmap: ProcessMindmapSummary | null
  readonly completion: ProcessDecisionGate | null
  readonly planConfirm: ProcessDecisionGate | null
  /** null when the viewer may not see per-person detail. */
  readonly people: readonly ProcessPersonRow[] | null
}

/** A task that runs one agent directly has one stage and may ask questions. */
export interface ObservationAgentDetail {
  readonly kind: 'agent'
}

/**
 * What only one capability type has: stage rows with loops and fan-outs and the
 * canvas, rounds and members, the duty map and work items. The page reads the
 * type-specific parts of these shapes; headline numbers come from the measures.
 */
export type ObservationCapabilityDetail =
  | ProcessWorkflowSummary
  | ProcessWorkgroupSummary
  | ProcessEmployeeSummary
  | ObservationAgentDetail

export const OBSERVATION_NOT_APPLICABLE = [
  /** Platform calls have no runs, reviews or human gates. */
  'platform',
  /** The part has no human gate of its own (a model, a cause, a system kind). */
  'no-gates',
] as const
export type ObservationNotApplicable = (typeof OBSERVATION_NOT_APPLICABLE)[number]

export interface ObservationSummary extends ObservationEnvelope {
  readonly from: number
  readonly to: number
  readonly note: ProcessDataNote
  readonly grain: ObservationGrain
  readonly runsAre: 'executions' | 'calls'
  /** Aspects that have nothing to show for this scope, and why. */
  readonly notApplicable: Readonly<Partial<Record<ObservationAspect, ObservationNotApplicable>>>
  readonly totals: ObservationMeasures
  /** null when comparison is off or the baseline has no unit. */
  readonly baseline: ObservationMeasures | null
  readonly compare: ProcessCompareInfo
  readonly trend: {
    readonly bucket: ObservationBucket
    readonly points: readonly ObservationTrendPoint[]
  }
  /** RFC-633: stage and cause, and the dimensions the request asked for (`breakdowns`). */
  readonly breakdowns: Readonly<Partial<Record<ObservationDimension, ObservationBreakdown>>>
  /** RFC-633 §8.4: the values each offered "only" filter can take, inside the active filter. */
  readonly candidates: Readonly<
    Partial<Record<ObservationOnlyKind, readonly ObservationOnlyCandidate[]>>
  >
  readonly gates: ObservationGateDetails
  /** One capability of a type that has a detail; null otherwise. */
  readonly capability: ObservationCapabilityDetail | null
  /** One capability: what the tasks its units started spent. */
  readonly invoked: ObservationInvoked | null
  readonly hints: readonly ObservationHint[]
  /** Alerts of the units in the window that have been resolved, newest first, a page of them. */
  readonly resolvedAlerts: ObservationAlertPage
  /** Revisions seen in the window, newest first, for the "split at revision" control. */
  readonly revisions: readonly { readonly revision: number; readonly units: number }[]
  /**
   * RFC-633 §8.4: present on a page of the resolved alerts after the first (`resolvedPage > 1`).
   * Such a response carries that page of alerts and nothing else: its totals, trend, breakdowns,
   * gates and hints are empty — they are read with the first page, and are not computed again
   * for every page of the list.
   */
  readonly resolvedAlertsOnly?: true
}

// --- responses: units ---------------------------------------------------------------

export interface ObservationUnitRow extends ProcessUnitRow {
  readonly type: ObservationUnitType
  readonly capability: ObservationCapabilityRef
  /** Not finished, and a person has to act: its status says so, or it has an open gate round. */
  readonly waiting: boolean
  readonly calls: number
  readonly tokenClasses: ObservationTokens
  /** Closed gate rounds of its own, manual retries and operations. */
  readonly interventions: number
  /** RFC-633: archived — only its statistics are kept; its whole course cannot be opened. */
  readonly archived: boolean
}

export interface ObservationUnitPage extends ObservationEnvelope {
  readonly from: number
  readonly to: number
  readonly items: readonly ObservationUnitRow[]
  /** Units that match, of those the list considers. */
  readonly total: number
  readonly page: number
  readonly pageSize: number
  /** Labels of the rework work items the rows refer to. */
  readonly stageLabels: Readonly<Record<string, ObservationLabel>>
}

// --- responses: calls ---------------------------------------------------------------

export interface ObservationCallRow extends ObservationCall {
  /** null for a call that belongs to no task. */
  readonly unit: ObservationUnitRef | null
  readonly capabilityName: string | null
  readonly stageKey: string | null
  readonly stageLabel: ObservationLabel | null
  readonly cause: ProcessCauseGroup | null
}

export interface ObservationCallPage extends ObservationEnvelope {
  readonly items: readonly ObservationCallRow[]
  readonly total: number
  readonly page: number
  readonly pageSize: number
}

// --- responses: one unit ------------------------------------------------------------

export interface ObservationTimelineRun {
  readonly id: string
  readonly cause: ProcessCauseGroup
  readonly startedAt: number
  /** null while it runs. */
  readonly endedAt: number | null
  readonly failed: boolean
  readonly interrupted: boolean
  readonly failureCode: string | null
  readonly agentName: string | null
  readonly models: readonly string[]
  readonly tokens: number
  readonly costNano: number
  /** Some calls of this execution have no price: the cost is a lower bound. */
  readonly unpriced: boolean
}

export interface ObservationTimelineWait {
  readonly kind: ProcessGateKind
  readonly ordinal: number
  readonly startedAt: number
  /** null while it waits. */
  readonly endedAt: number | null
  readonly outcome: string | null
  /** The round happened in a task this unit started; it counts toward waiting time only. */
  readonly inherited: boolean
}

export interface ObservationTimelineStage {
  readonly key: string
  readonly label: ObservationLabel
  readonly kind: ProcessStageKind
  readonly parentKey: string | null
  readonly runs: readonly ObservationTimelineRun[]
  readonly waits: readonly ObservationTimelineWait[]
  /** Tasks this stage started (a call node, a work item that used a workflow as a tool). */
  readonly children: readonly ObservationUnitRef[]
}

export interface ObservationGateRoundRow {
  readonly stageKey: string
  readonly stageLabel: ObservationLabel
  readonly kind: ProcessGateKind
  /** 0 for a void round. */
  readonly ordinal: number
  readonly void: boolean
  readonly inherited: boolean
  /** With `inherited`: the task the round happened in. */
  readonly child: ObservationUnitRef | null
  readonly openedAt: number
  readonly closedAt: number | null
  readonly outcome: string | null
  readonly comments: number
  readonly questions: number
  /** null when nobody decided, or the viewer may not see per-person detail. */
  readonly deciderUserId: string | null
  /**
   * The node run the gate is held on, when it is held on one: what the page that handles a
   * review is addressed by. Null for a gate of a case (an approval, a block) and for a round
   * of a task the caller may not see.
   */
  readonly gateNodeRunId: string | null
}

export interface ObservationOperationRow {
  readonly action: ProcessOperationAction
  /** null when the viewer may not see per-person detail. */
  readonly actorUserId: string | null
  readonly firstAt: number
  readonly lastAt: number
}

export interface ObservationRecoveryRow {
  readonly kind: string
  readonly at: number
}

export interface ObservationUnitDetail extends ObservationEnvelope {
  readonly unit: ObservationUnitRow
  readonly note: ProcessDataNote
  readonly grain: ObservationGrain
  readonly runsAre: 'executions' | 'calls'
  readonly totals: ObservationMeasures
  readonly invoked:
    | (ObservationInvoked & {
        readonly units: readonly (ObservationUnitRef & {
          readonly capabilityName: string | null
          readonly tokens: number
          readonly costNano: number
          /** Some calls of this task have no price: its cost is a lower bound. */
          readonly unpriced: boolean
        })[]
      })
    | null
  /** By stage, agent, model, cause and system kind: the same shape the summary uses. */
  readonly breakdowns: Readonly<Partial<Record<ObservationPartKind, ObservationBreakdown>>>
  /** What only this unit's type has per stage (comments, questions, …). */
  readonly stages: readonly ProcessUnitStageRow[]
  readonly timeline: readonly ObservationTimelineStage[]
  readonly gateRounds: readonly ObservationGateRoundRow[]
  readonly operations: readonly ObservationOperationRow[]
  readonly alerts: readonly ObservationAlert[]
  readonly recovery: readonly ObservationRecoveryRow[]
}

/** A task that is an internal host of a digital-employee round: the unit to open is its case. */
export interface ObservationUnitRedirect {
  readonly type: 'digital-employee'
  readonly unitId: string
}

// --- responses: live ----------------------------------------------------------------

export interface ObservationWaitingRow {
  readonly unit: ObservationUnitRef
  readonly capability: ObservationCapabilityRef
  readonly stageKey: string
  readonly stageLabel: ObservationLabel
  readonly kind: ProcessGateKind
  readonly ordinal: number
  /** When the round opened. */
  readonly since: number
  /** The member a delivery is assigned to, otherwise the unit's owner; null when the viewer may not see people. */
  readonly handlerUserId: string | null
}

export interface ObservationLive extends ObservationEnvelope {
  readonly counts: {
    /** Unfinished units that are not waiting for a person (queued ones included). */
    readonly running: number
    readonly waiting: number
    readonly interrupted: number
    /** Unresolved alerts on units of the scope. */
    readonly openAlerts: number
  }
  /** Age of the oldest open gate round; null when nothing waits on a gate. */
  readonly longestWaitMs: number | null
  /** Open gate rounds, oldest first: one page of them. */
  readonly waiting: {
    readonly items: readonly ObservationWaitingRow[]
    readonly total: number
    readonly page: number
    readonly pageSize: number
  }
  /** Unresolved alerts, newest first: one page of them. */
  readonly alerts: ObservationAlertPage
}

// --- responses: actual spend ----------------------------------------------------------

export interface ObservationSpend {
  readonly calls: number
  readonly failedCalls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  readonly tokens: ObservationTokens
  readonly costNano: number
}

/** What was spent inside the window, by the time each call started. */
export interface ObservationActual extends ObservationEnvelope {
  readonly from: number
  readonly to: number
  readonly totals: ObservationSpend
  /** The part of the totals spent by units that started before the window. */
  readonly earlier: { readonly units: number; readonly tokens: number; readonly costNano: number }
  /** Scope "all" only: calls of deleted tasks and of retired task kinds; included in the totals. */
  readonly detached: {
    readonly calls: number
    readonly tokens: number
    readonly costNano: number
  } | null
  readonly bucket: ObservationBucket
  readonly buckets: readonly {
    readonly start: number
    readonly end: number
    readonly spend: ObservationSpend
  }[]
}

// --- RFC-633: statistic jobs (custom periods) ------------------------------------------

export const OBSERVATION_JOB_STATES = ['pending', 'running', 'done', 'failed', 'canceled'] as const
export type ObservationJobState = (typeof OBSERVATION_JOB_STATES)[number]

/**
 * RFC-633 §9 — what a statistic job computes: the summary of one scope in one window (every
 * aspect and every breakdown at once, so switching aspects never runs it again) and, where the
 * scope offers it, the actual spend of the window.
 */
export const ObservationJobRequestSchema = z
  .object({
    ...scopeShape,
    ...onlyShape,
    ...windowShape,
    compare: z.enum(PROCESS_COMPARE_MODES).default('off'),
    split: z.coerce.number().int().min(0).optional(),
    /** Explicit rerun ("重新统计"): bypass the 10 s reuse throttle when an existing result is stale. */
    force: z.boolean().optional(),
  })
  .refine(validWindow, { message: 'invalid-window' })
  .refine(validScope, { message: 'capability-needs-type' })
  .refine(validOnly, { message: 'only-incomplete' })
  .refine((v) => v.compare !== 'version' || v.split !== undefined, { message: 'split-required' })
export type ObservationJobRequest = z.infer<typeof ObservationJobRequestSchema>

export const ObservationJobParamsSchema = z.object({ id: idText(64) })
export type ObservationJobParams = z.infer<typeof ObservationJobParamsSchema>

export interface ObservationJobResult {
  readonly summary: ObservationSummary
  /** null when the scope offers no actual spend. */
  readonly actual: ObservationActual | null
}

/**
 * RFC-633 §8.1 / §9 — a summary the server decided to compute in the background (a custom period,
 * or a large scope of an account that sees only some units): HTTP 202 with the job to follow.
 */
export interface ObservationSummaryDeferred {
  readonly job: ObservationJob
}

export interface ObservationJob {
  readonly id: string
  readonly state: ObservationJobState
  readonly progress: {
    readonly done: number
    readonly total: number
    /** The step being computed, as a key the page translates. */
    readonly step: string | null
  }
  readonly createdAt: number
  readonly startedAt: number | null
  readonly finishedAt: number | null
  /** When the result is dropped; null while it is computed. */
  readonly expiresAt: number | null
  /** Units of the window changed after the job finished: "统计之后有新变化". */
  readonly stale: boolean
  readonly result: ObservationJobResult | null
  /** Why it failed, as a key the page translates. */
  readonly error: string | null
}
