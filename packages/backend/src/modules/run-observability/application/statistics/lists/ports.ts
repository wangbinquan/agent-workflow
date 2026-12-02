// RFC-633 §8.5–§8.8 — what the lists of the observation page ask the projection: the unit list
// (明细), the call table, "right now" (当前), the scope picker and actual spend. Every list covers
// every projected unit and is read a page at a time, so nothing here has a unit limit. The SQL
// behind these ports is in `infrastructure/statistics/lists/`; application code never touches a
// table (`rfc616-process-metrics-boundaries`).

import type {
  ObservationCoverage,
  ObservationSpend,
  ObservationTokens,
  ObservationUnitSort,
  ProcessGateKind,
} from '@agent-workflow/shared'
import type {
  ProjectedDefinitionRow,
  ProjectedUnitStatus,
  ProjectedUnitType,
} from '../../../domain/projection/rows'
import type { CallModelKey, CallModelRow, CallRow } from '../../ports/callStore'
import type { StatisticsViewer } from '../ports'

/** The coverage of the projection with the version of a scope (design §6, §8.10). */
export type ListCoverage = (now: number, scopeKey: string) => Promise<ObservationCoverage>

/** Units that started (or calls that started) in [from, to). */
export interface ListWindow {
  readonly from: number
  readonly to: number
}

/** An "only" filter on the runs themselves; the key `-` stands for "none" (no owner, no revision). */
export interface ListAttribute {
  readonly kind: 'origin' | 'owner' | 'version'
  readonly key: string
}

/** Which projected units a list reads (design §8.9: the viewer's own, or every unit). */
export interface ListScope {
  /** Empty: nothing (an account that may read no task). */
  readonly types: readonly ProjectedUnitType[]
  /** `capabilityKeyOf` of one capability (with exactly one type). */
  readonly capability: string | null
  readonly attribute: ListAttribute | null
  readonly viewer: StatisticsViewer
}

/**
 * Which units of a scope a list holds (`unitList.ts`):
 * - `window`: those that started in the window, archived ones included, of one status or any;
 * - `open`: those that have not ended, whenever they started, not archived — waiting for a
 *   person, running (queued ones included), or both;
 * - `interrupted`: the interrupted ones, whenever they started, not archived.
 */
export type ListPhase =
  | {
      readonly kind: 'window'
      readonly window: ListWindow
      readonly status?: 'succeeded' | 'failed' | 'canceled'
    }
  | { readonly kind: 'open'; readonly waiting?: boolean }
  | { readonly kind: 'interrupted' }

/** A projected unit as a list names and links it. */
export interface ListUnitRef {
  readonly unitId: string
  readonly unitKind: 'task' | 'case'
  readonly type: ProjectedUnitType
  readonly capability: string
  readonly subjectId: string | null
  readonly subjectRevision: number | null
  /** A workgroup's or an agent's name frozen on the task; null for workflows and cases. */
  readonly subjectNameFrozen: string | null
  readonly name: string
  readonly status: ProjectedUnitStatus
  readonly startedAt: number
  readonly ownerUserId: string | null
  /** RFC-633: the unit's facts were archived: only its statistics are kept. */
  readonly archived: boolean
}

/** What a scope's units in a phase are, before a run attribute, a status or a search narrows them. */
export interface ListSeen {
  readonly units: number
  /** The newest (start, then id, descending). */
  readonly newest: ListUnitRef | null
  /** The newest whose frozen subject name is not empty. */
  readonly newestNamed: {
    readonly name: string
    readonly startedAt: number
    readonly unitId: string
  } | null
}

/** What every list reads of the units themselves. */
export interface ListUnitReads {
  seen(scope: ListScope, phase: ListPhase): Promise<ListSeen>
  /** The newest units (start, then id, descending), at most `limit`. */
  newest(scope: ListScope, phase: ListPhase, limit: number): Promise<readonly ListUnitRef[]>
}

/** Which variant of the rows keyed by member a viewer reads (design §2.2 #7). */
export type ListVariant = 'raw' | 'folded'

// --- the unit list (design §8.5) ---------------------------------------------------------------

export interface UnitListQuery {
  readonly scope: ListScope
  readonly phase: ListPhase
  /** `toLocaleLowerCase` of the search: a part of the name or of the id. */
  readonly search: string | null
  readonly sort: ObservationUnitSort
  readonly direction: 'asc' | 'desc'
  readonly offset: number
  readonly limit: number
  /** "Now" for the lead time of units that have not ended, and for the live calls. */
  readonly asOf: number
}

/** One row of the unit list, its usage including the calls not projected yet (design §8.1). */
export interface ListUnitRow extends ListUnitRef {
  readonly origin: string
  readonly outcome: string
  readonly endedAt: number | null
  readonly waiting: boolean
  /** The time split of an ended unit; null while it has not ended. */
  readonly leadMs: number | null
  readonly autoMs: number | null
  readonly otherMs: number | null
  /** The unit's running-time record (`ProcessUnit.autoMs`). */
  readonly autoRecordMs: number | null
  readonly calls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  readonly tokenClasses: ObservationTokens
  readonly costNano: number
  readonly autoRetries: number
  readonly manualRetries: number
  readonly interventions: number
  readonly firstPass: boolean | null
  /** The kind's own numbers (workgroup and digital-employee row extras). */
  readonly typeJson: unknown
  readonly archived: boolean
}

/** A gate round of a unit (its own, or inherited from a task it started). */
export interface ListGateRow {
  readonly unitId: string
  readonly kind: ProcessGateKind
  readonly stageKey: string
  readonly instanceKey: string
  readonly ordinal: number
  readonly openedAt: number
  readonly closedAt: number | null
  readonly void: boolean
  readonly inherited: boolean
}

/** Where an ended unit waited, by kind (`splitUnitTime` waits). */
export interface ListWaitRow {
  readonly unitId: string
  readonly kind: ProcessGateKind
  readonly ms: number
}

export interface UnitListQueries extends ListUnitReads {
  page(
    query: UnitListQuery,
  ): Promise<{ readonly total: number; readonly rows: readonly ListUnitRow[] }>
  gates(unitIds: readonly string[], variant: ListVariant): Promise<readonly ListGateRow[]>
  waits(unitIds: readonly string[], variant: ListVariant): Promise<readonly ListWaitRow[]>
}

// --- the call table (design §8.7) --------------------------------------------------------------

/** An "only" filter on a part of each run, as the calls are told apart by it. */
export type ListCallPart =
  /** Calls placed on these stages (`call-place`). */
  | { readonly kind: 'stage'; readonly stageKeys: readonly string[] }
  /** Calls placed with one of these raw causes (`call-place`). */
  | { readonly kind: 'cause'; readonly causes: readonly string[] }
  /** System work of a kind (`call-place`: cause `system`, kind with `other` for none). */
  | { readonly kind: 'system'; readonly key: string }
  /** `agent_id`, or `~` + the agent name (the call ledger's agent key). */
  | { readonly kind: 'agent'; readonly key: string }
  /** Calls that used the model (`''`: also a call with no model row). */
  | { readonly kind: 'model'; readonly model: CallModelKey }

/** The calls of the units of a scope that started in a window, whenever the calls were made. */
export interface ListUnitCalls {
  readonly scope: ListScope
  readonly window: ListWindow
  readonly part: ListCallPart | null
}

/** Calls that belong to no task, made in a window (`callRows.ts` `platformConditionsOf`). */
export interface ListPlatformCalls {
  readonly window: ListWindow
  /** Every owner's calls, or the viewer's own. */
  readonly viewer: StatisticsViewer
  readonly agentKey: string | null
  readonly model: CallModelKey | null
  /** Calls recorded with exactly this system kind. */
  readonly systemKind: string | null
}

export interface CallTableQuery {
  readonly units: ListUnitCalls | null
  readonly platform: ListPlatformCalls | null
  readonly offset: number
  readonly limit: number
}

/** One call of the table, newest first, with where its unit's projection placed it. */
export interface ListCallRow {
  readonly call: CallRow
  readonly models: readonly CallModelRow[]
  /** null: a call that belongs to no task. */
  readonly place: {
    readonly unit: ListUnitRef
    readonly stageKey: string | null
    /** The raw cause (`ProcessCause`). */
    readonly cause: string | null
  } | null
}

export interface CallTableQueries extends ListUnitReads {
  page(
    query: CallTableQuery,
  ): Promise<{ readonly total: number; readonly rows: readonly ListCallRow[] }>
}

// --- "right now" (design §8.6) -----------------------------------------------------------------

export interface LiveCounts {
  readonly running: number
  readonly waiting: number
  readonly interrupted: number
  readonly openAlerts: number
}

/** An open gate round of an unfinished unit, the unit's own. */
export interface ListOpenRound {
  readonly unit: ListUnitRef
  readonly kind: ProcessGateKind
  readonly stageKey: string
  readonly instanceKey: string
  readonly ordinal: number
  readonly openedAt: number
}

export interface ListAlertRow {
  readonly id: string
  readonly rule: string
  readonly severity: string
  readonly detectedAt: number
  readonly resolvedAt: number | null
  readonly unit: ListUnitRef
}

export interface ListPageRequest {
  readonly offset: number
  readonly limit: number
}

export interface LiveQueries extends ListUnitReads {
  counts(scope: ListScope): Promise<LiveCounts>
  /** When the oldest open round of the scope opened; null when no round is open. */
  oldestOpenRound(scope: ListScope, variant: ListVariant): Promise<number | null>
  /**
   * The open rounds a page holds, by opening time, with every round that opened at the same
   * millisecond as the first or the last of the page: the caller orders those ties by name
   * (`localeCompare`, as `liveState.ts` does) and cuts the page. `before`: rounds that opened
   * earlier than every returned row.
   */
  openRounds(
    scope: ListScope,
    variant: ListVariant,
    page: ListPageRequest,
  ): Promise<{
    readonly total: number
    readonly before: number
    readonly rows: readonly ListOpenRound[]
  }>
  /** Unresolved alerts of the scope's units that are not archived, newest first. */
  openAlerts(scope: ListScope, page: ListPageRequest): Promise<readonly ListAlertRow[]>
}

// --- the scope picker (design §8.8) ------------------------------------------------------------

export interface ListCapabilityCount {
  readonly type: ProjectedUnitType
  readonly capability: string
  readonly units: number
  readonly newest: ListUnitRef
  /** The newest non-empty frozen subject name of the capability's units. */
  readonly newestFrozenName: string | null
}

export interface ScopeListQueries extends ListUnitReads {
  capabilities(scope: ListScope, window: ListWindow): Promise<readonly ListCapabilityCount[]>
  revisions(
    scope: ListScope,
    window: ListWindow,
  ): Promise<readonly { readonly revision: number; readonly units: number }[]>
}

// --- actual spend (design §8.8) ----------------------------------------------------------------

export interface ActualSpendQuery {
  /** Calls that started in it. */
  readonly window: ListWindow
  /** Units that started before it are the `earlier` part. */
  readonly earlierThan: number
  /** The store bucket a call's start falls in (`actualStoreBucketMs`). */
  readonly storeBucket: { readonly offsetMinutes: number; readonly bucketMs: number }
  readonly viewer: StatisticsViewer
  readonly types: readonly ProjectedUnitType[]
  readonly capability: string | null
  readonly attribute: ListAttribute | null
  /** "Everything" without a run attribute: detached calls and calls of no task count too. */
  readonly everything: boolean
  readonly agentKey: string | null
  /** System work recorded with exactly this kind. */
  readonly systemKind: string | null
  /** The model's own part of the calls (`aggregateModels`). */
  readonly model: CallModelKey | null
  /** A capability whose echo needs what the window's calls saw of it. */
  readonly seenCapability: { readonly type: ProjectedUnitType; readonly capability: string } | null
  /** At most this many unmapped task ids are returned. */
  readonly missingLimit: number
}

export interface ActualSpendResult {
  /** By store bucket start: what the scope counts. */
  readonly buckets: readonly { readonly start: number; readonly spend: ObservationSpend }[]
  readonly earlier: { readonly units: number; readonly tokens: number; readonly costNano: number }
  readonly detached: { readonly calls: number; readonly tokens: number; readonly costNano: number }
  /**
   * Tasks with a call in the window that maps to no projected, non-unit or tombstone row yet, and
   * whose statistics were not given up (design §6). Their calls are in no part of the answer:
   * while the history backfill runs the window is not covered until they are projected; after it
   * they are units about to be projected for the first time, and count from then on.
   */
  readonly missingTaskIds: readonly string[]
  readonly seen: { readonly units: number; readonly newestFrozenName: string | null } | null
}

export interface ActualQueries {
  spend(query: ActualSpendQuery): Promise<ActualSpendResult>
}

// --- all of them --------------------------------------------------------------------------------

export type ListDefinitions = (
  keys: readonly Pick<ProjectedDefinitionRow, 'subjectKind' | 'subjectId' | 'revision'>[],
) => Promise<readonly ProjectedDefinitionRow[]>

/** One projected workgroup roster member row (`wg-roster`), readable after archive (design §7.2). */
export interface ListWorkgroupRosterEntry {
  readonly unitId: string
  readonly stage: string
  readonly position: number
  readonly memberId: string | null
  readonly displayName: string | null
  readonly agentName: string | null
}

export type ListWorkgroupRosters = (
  unitIds: readonly string[],
  variant: ListVariant,
) => Promise<readonly ListWorkgroupRosterEntry[]>

/** A projected digital-employee case's type revision (`observation_units.type_json`). */
export interface ListEmployeeTypeRef {
  readonly unitId: string
  readonly typeId: string
  readonly typeRevision: number
}

export type ListEmployeeTypes = (
  unitIds: readonly string[],
) => Promise<readonly ListEmployeeTypeRef[]>

/** The SQL adapters of the lists, bound once by the composition. */
export interface ProjectedListQueries {
  readonly units: UnitListQueries
  readonly calls: CallTableQueries
  readonly live: LiveQueries
  readonly scopes: ScopeListQueries
  readonly actual: ActualQueries
  readonly definitions: ListDefinitions
  readonly workgroupRosters?: ListWorkgroupRosters
  readonly employeeTypes?: ListEmployeeTypes
}
