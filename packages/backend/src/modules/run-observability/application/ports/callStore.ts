import type {
  ObservationCallStatus,
  ObservationCostState,
  ObservationUsageState,
} from '@agent-workflow/shared'
import type { ModelUsage, UsageBuckets } from '../../domain/usage'

export interface NewCall {
  readonly id: string
  readonly purpose: 'task' | 'system'
  readonly taskId: string | null
  readonly nodeRunId: string | null
  readonly systemKind: string | null
  readonly systemLabel: string | null
  readonly ownerUserId: string | null
  readonly agentId: string | null
  readonly agentName: string
  readonly runtimeId: string | null
  readonly runtimeName: string | null
  readonly protocol: string
  readonly startedAt: number
}

export interface PricedModelUsage extends ModelUsage {
  readonly priceId: string | null
  readonly costNano: number | null
  readonly costState: ObservationCostState
}

/** One in-place replacement of a call's usage, optionally ending it. */
export interface CallUsageWrite {
  readonly usageState: ObservationUsageState
  readonly totals: UsageBuckets
  readonly costNano: number
  readonly costState: ObservationCostState
  readonly models: readonly PricedModelUsage[]
  readonly updatedAt: number
  readonly end?: {
    readonly status: Exclude<ObservationCallStatus, 'running'>
    readonly endedAt: number
  }
}

export interface CallPricingContext {
  readonly runtimeId: string | null
  readonly startedAt: number
}

/** Which calls a statistics query may see. Task ids are already visibility-checked. */
export type CallScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'tasks'; readonly taskIds: readonly string[] }
  /** Task-less system calls started by one user. */
  | { readonly kind: 'owner'; readonly userId: string }
  /** RFC-630: calls that belong to no task, of every owner. */
  | { readonly kind: 'detached' }

/**
 * RFC-630: one model of one runtime. `runtimeKey` is the price-line key (the
 * runtime registration id, or `builtin:<protocol>`). `model: ''` is the part no
 * model was attributed to: model rows the runtime reported without a model name,
 * and calls that have no model row at all (they ended or are still running
 * without any reported usage).
 */
export interface CallModelKey {
  readonly runtimeKey: string
  readonly model: string
}

export interface CallFilter {
  readonly from?: number
  readonly to?: number
  readonly scope: CallScope
  readonly purpose?: 'task' | 'system'
  readonly systemKind?: string
  /** RFC-630: `agent_id`, or `~` + the agent name snapshot when the call has no agent id. */
  readonly agentKey?: string
  /**
   * RFC-630: `aggregateModels` keeps only this model's part of the calls.
   * `aggregate` keeps the calls that used it (their whole totals).
   */
  readonly model?: CallModelKey
}

export type CallGroup = 'none' | 'purpose' | 'day' | 'bucket' | 'task' | 'agent' | 'kind'

/** RFC-630: the time buckets of the `'bucket'` group. */
export interface CallBucketOptions {
  /** Minutes east of UTC; buckets are aligned to local time at this offset. */
  readonly offsetMinutes: number
  /**
   * Width in milliseconds, a positive integer. A bucket starts at a local
   * multiple of the width: 86_400_000 gives local days, 3_600_000 local hours,
   * 10_800_000 local three-hour blocks starting at 00:00, 03:00, …
   */
  readonly bucketMs: number
}

/**
 * RFC-630: groups of `aggregateModels` besides runtime and model. `'kind'` is the
 * system kind a call was recorded with (platform calls by kind under a model filter).
 */
export type ModelGroup = 'none' | 'bucket' | 'task' | 'kind'

/** Additive totals of one group; merging two chunks is element-wise addition. */
export interface CallAggregate {
  readonly key: string | null
  readonly label: string | null
  readonly calls: number
  /** RFC-630: calls that have ended (the denominator of the call failure rate). */
  readonly endedCalls: number
  readonly incompleteCalls: number
  readonly failedCalls: number
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
  readonly costNano: number
  readonly unpricedCalls: number
  readonly durationMs: number
  readonly tasks: number
  readonly agents: number
}

export interface ModelAggregate extends Omit<CallAggregate, 'key' | 'label' | 'tasks' | 'agents'> {
  readonly runtimeId: string | null
  readonly runtimeName: string | null
  readonly protocol: string
  readonly model: string
}

/**
 * RFC-630: a model aggregate of one group. `key` is the bucket start as an
 * epoch-millisecond string (`'bucket'`), the task id (`'task'`), the system kind
 * (`'kind'`; null for calls recorded without one), or null (`'none'`).
 */
export interface GroupedModelAggregate extends ModelAggregate {
  readonly key: string | null
}

export interface CallRow extends NewCall {
  readonly status: ObservationCallStatus
  readonly endedAt: number | null
  readonly usageState: ObservationUsageState
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
  readonly costNano: number
  readonly costState: ObservationCostState
}

export interface CallModelRow extends ModelUsage {
  readonly callId: string
  readonly costNano: number | null
  readonly costState: ObservationCostState
}

/** RFC-616: one system call of a task, for attribution by time. */
export interface SystemCallSlice {
  /** RFC-630: the call id, so calls attributed by time can be listed. */
  readonly id: string
  readonly taskId: string
  readonly startedAt: number
  readonly endedAt: number | null
  readonly tokens: number
  readonly costNano: number
}

/** RFC-630: calls of one (task, node run, purpose, system kind, agent, runtime). */
export interface CallSlice {
  readonly taskId: string
  readonly nodeRunId: string | null
  readonly purpose: 'task' | 'system'
  readonly systemKind: string | null
  /** `agent_id`, or `~` + the agent name snapshot when the call has no agent id (same key as the `agent` group today). */
  readonly agentKey: string
  readonly agentName: string
  /** The runtime registration id, or `builtin:<protocol>` when there is none (same key the price lines use). */
  readonly runtimeKey: string
  readonly calls: number
  /** Calls that have ended. */
  readonly endedCalls: number
  /** Ended calls whose status is failed or interrupted. */
  readonly failedCalls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  /** Summed end − start of the ended calls. */
  readonly durationMs: number
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly costNano: number
}

/**
 * RFC-630: the part of those calls that one model produced. A call that used two
 * models appears under both. A call without any model row appears once under
 * `model: ''` with its own totals (zero for every call the recorder writes), so
 * the tokens and cost of a task's model slices always add up to its call totals.
 */
export interface ModelSlice {
  readonly taskId: string
  readonly nodeRunId: string | null
  readonly purpose: 'task' | 'system'
  readonly systemKind: string | null
  readonly agentKey: string
  readonly runtimeKey: string
  readonly runtimeName: string | null
  readonly protocol: string
  readonly model: string
  /** Calls that used this model, and of those the ended and the failed-or-interrupted ones, and their summed duration. */
  readonly calls: number
  readonly endedCalls: number
  readonly failedCalls: number
  readonly durationMs: number
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  /** Cost of the priced part; unpriced model rows contribute 0. */
  readonly costNano: number
  readonly unpricedCalls: number
}

/**
 * RFC-633 §8.1: the projection stores the calls that had ended when it read them; the queries add
 * every other call. `endedAtOrBefore` keeps only calls ended at or before that moment.
 */
export interface CallSliceOptions {
  readonly endedAtOrBefore?: number
}

/** RFC-633 §3.2 `call-place`: one call of a task, with what places it inside its unit. */
export interface CallIndexRow {
  readonly id: string
  readonly taskId: string
  readonly nodeRunId: string | null
  readonly purpose: 'task' | 'system'
  readonly systemKind: string | null
  readonly startedAt: number
  readonly endedAt: number | null
}

/** RFC-630: the calls of one task recorded without a node run, with one purpose and system kind. */
export interface CallsWithoutRun {
  readonly taskId: string
  readonly purpose: 'task' | 'system'
  /** As recorded: null matches only calls recorded without a system kind. */
  readonly systemKind: string | null
}

/** RFC-630: which calls `callsOf` lists. */
export interface CallListFilter {
  /** Calls of these tasks (any number of ids; chunk internally), or task-less calls in a time range. */
  readonly scope:
    | { readonly kind: 'tasks'; readonly taskIds: readonly string[] }
    | { readonly kind: 'detached'; readonly from: number; readonly to: number }
    | {
        readonly kind: 'owner'
        readonly userId: string
        readonly from: number
        readonly to: number
      }
  readonly agentKey?: string
  /** A call matches when it has a model row for this runtime key and model (`''`: also a call with no model row). */
  readonly model?: CallModelKey
  /** When present, a call must match at least one of the given conditions. */
  readonly any?: {
    readonly nodeRunIds?: readonly string[]
    readonly callIds?: readonly string[]
    /** purpose = 'system'. */
    readonly system?: boolean
    readonly systemKind?: string
    /** Calls without a node run that are one of these (task, purpose, system kind). */
    readonly withoutRun?: readonly CallsWithoutRun[]
  }
  readonly order: 'asc' | 'desc'
}

export interface CallListPage {
  readonly offset: number
  readonly limit: number
  /** At most this many of the newest matching calls are kept before paging. */
  readonly cap: number
}

export interface CallList {
  readonly calls: readonly CallRow[]
  /** Model rows of the returned calls. */
  readonly models: readonly CallModelRow[]
  /** Matching calls kept (at most `cap`). */
  readonly total: number
  /** More than `cap` calls matched. */
  readonly truncated: boolean
}

export interface CallStore {
  insert(call: NewCall, at: number): Promise<void>
  pricingContext(callId: string): Promise<CallPricingContext | null>
  /** Replaces usage of a running call; ignored once the call has ended. */
  writeUsage(callId: string, write: CallUsageWrite): Promise<void>
  /** Ends a running call without a usage snapshot (pending usage becomes `none`). */
  end(callId: string, end: NonNullable<CallUsageWrite['end']>, at: number): Promise<void>
  /** Calls still running from before this daemon started can no longer report. */
  /** RFC-633: with the tasks of the calls it ended, so their units are projected again. */
  interruptRunning(
    bootAt: number,
    at: number,
  ): Promise<{
    readonly calls: number
    readonly taskIds: readonly string[]
    readonly platform: boolean
  }>
  /** Distinct task ids with a call started in the window (at most `limit`). */
  windowTaskIds(from: number, to: number, limit: number): Promise<readonly string[]>
  /**
   * Group keys: `'day'` the local day index; `'bucket'` the bucket start as an
   * epoch-millisecond string; `'task'` the task id; `'agent'` the agent key;
   * `'purpose'` and `'kind'` their values. The third argument is the day offset
   * in minutes for `'day'` (default 0) and is required as bucket options for `'bucket'`.
   */
  aggregate(
    filter: CallFilter,
    group: CallGroup,
    options?: number | CallBucketOptions,
  ): Promise<readonly CallAggregate[]>
  /**
   * Model tokens and model cost (not call totals) per runtime key and model, and
   * with a group per bucket start, task or system kind as well. `options` is
   * required for `'bucket'`.
   */
  aggregateModels(
    filter: CallFilter,
    group?: ModelGroup,
    options?: CallBucketOptions,
  ): Promise<readonly GroupedModelAggregate[]>
  /** Models each runtime has reported, for the price directory. */
  runtimeModels(): Promise<
    readonly { readonly runtimeId: string; readonly model: string; readonly calls: number }[]
  >
  /** RFC-630: every call of the tasks (≤ 500), by node run, purpose, system kind, agent and runtime. */
  callSlices(taskIds: readonly string[], options?: CallSliceOptions): Promise<readonly CallSlice[]>
  /** RFC-630: every call of the tasks (≤ 500) split by model, by the same keys plus the model. */
  modelSlices(
    taskIds: readonly string[],
    options?: CallSliceOptions,
  ): Promise<readonly ModelSlice[]>
  /** RFC-633: every call of the tasks (≤ 500), one row each, oldest first. */
  callIndex(taskIds: readonly string[]): Promise<readonly CallIndexRow[]>
  /**
   * RFC-630: filter first, keep the newest `cap` matching calls (start time, id as
   * tie-break), order them as asked, return `[offset, offset + limit)`.
   */
  callsOf(filter: CallListFilter, page: CallListPage): Promise<CallList>
  /** RFC-616: the system calls of one kind made for the tasks (≤ 500), oldest first. */
  systemCalls(
    taskIds: readonly string[],
    systemKind: string,
    options?: CallSliceOptions,
  ): Promise<readonly SystemCallSlice[]>
  /** RFC-616: start of the oldest recorded call; null when nothing was ever recorded. */
  usageSince(): Promise<number | null>
}
