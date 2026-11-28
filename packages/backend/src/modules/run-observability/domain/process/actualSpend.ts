// RFC-630 design §8 — "actual spend" (期间实际消耗) as pure rules: where the calls of a task
// belong, whether that place is inside the scope, the time buckets of the window, and the part
// of the totals that units started before the window spent.
//
// Actual spend is the one number on the page taken by the time each call started rather than
// by the time its unit started (proposal §6.1). A call belongs to the task it was made for. The
// task belongs to a unit: itself (a workflow, workgroup or single-agent task), or the case its
// round serves (a digital employee's internal host task). Or it belongs to no unit — a deleted
// task, a task of a retired kind (`unknown`, the retired code-review kind), the host task of a
// digital employee's agent or script action (it serves no case). Those calls are "detached":
// they are part of the scope "everything" only, and are reported there apart.

import {
  NO_OBSERVATION_TOKENS,
  OBSERVATION_BUCKET_MS,
  observationBucketStart,
  observationBucketsOf,
  observationTokenTotal,
  type ObservationActual,
  type ObservationBucket,
  type ObservationSpend,
  type ObservationType,
  type ObservationUnitType,
  type ProcessOrigin,
} from '@agent-workflow/shared'
import type { ProcessTaskLineageRow } from '@/platform/contracts/processFacts'
import { NO_KEY } from './breakdown'
import { capabilityKeyOf } from './model'

/** The "only" filters on the runs themselves; they are judged from the lineage. */
export type ActualAttributeKind = 'origin' | 'owner' | 'version'

export interface ActualScope {
  /** null: everything. */
  readonly type: ObservationType | null
  /** A capability id of `type`. */
  readonly capability: string | null
  /** An "only" filter on the runs; filters on a part of each run are call filters. */
  readonly attribute: { readonly kind: ActualAttributeKind; readonly key: string } | null
}

/** What the run-attribute filters look at. */
export interface ActualUnitAttributes {
  readonly origin: ProcessOrigin
  readonly ownerUserId: string | null
  readonly revision: number | null
}

/** The unit a task's calls count toward. */
export interface ActualUnit {
  /** `type:id`: one key per unit across types. */
  readonly key: string
  readonly type: ObservationUnitType
  /** The task id, or the case id. */
  readonly id: string
  /** The capability id the unit is grouped and addressed by (`capabilityKeyOf`). */
  readonly capability: string
  /** The name frozen on the task (a workgroup's, an agent's); null otherwise. */
  readonly subjectName: string | null
  /** When the unit started: the task's start, or the case's. */
  readonly startedAt: number
  /** null: not known (a case whose row was not read). Such a unit matches no attribute filter. */
  readonly attributes: ActualUnitAttributes | null
}

/** A case, as the round lookup and (when it was read) the case row describe it. */
export interface ActualCase {
  readonly caseId: string
  readonly employeeId: string
  readonly startedAt: number
  /** The viewer may read the case. */
  readonly visible: boolean
  readonly attributes: ActualUnitAttributes | null
}

/** What the lookups found for the internal host task of a digital employee. */
export type ActualHostCase =
  /** The host of an agent or script action: its round reference names no case. */
  | { readonly kind: 'none' }
  | { readonly kind: 'case'; readonly value: ActualCase }
  /** A case is named but cannot be read: it is gone, or the viewer may not read it. */
  | { readonly kind: 'unreadable' }

export type ActualPlace =
  | { readonly kind: 'unit'; readonly visible: boolean; readonly unit: ActualUnit }
  /** Belongs to no unit: a deleted task, a retired kind, an action host task, a task row that is gone. */
  | { readonly kind: 'detached'; readonly visible: boolean }

/** Task subject kinds whose tasks are units of their own capability. */
const UNIT_TASK_KINDS: ReadonlySet<string> = new Set(['workflow', 'workgroup', 'agent'])

/** The raw subject kind of a digital employee's internal host task. */
export const EMPLOYEE_HOST_KIND = 'digital-employee'

/** A task that serves a digital employee: its calls belong to a case, if it serves one. */
export function isEmployeeHost(row: ProcessTaskLineageRow): boolean {
  return !row.deleted && row.subjectKind === EMPLOYEE_HOST_KIND
}

/**
 * Where a task's calls belong. `lineage` is undefined when no task row answers for the id any
 * more; `host` is what the round and case lookups found (only read for internal host tasks).
 */
export function placeOfTask(
  lineage: ProcessTaskLineageRow | undefined,
  host: ActualHostCase,
  canReadAll: boolean,
): ActualPlace {
  // A call whose task row is gone: only a viewer who may read every task may see it.
  if (lineage === undefined) return { kind: 'detached', visible: canReadAll }
  if (lineage.deleted) return { kind: 'detached', visible: lineage.visible }
  if (UNIT_TASK_KINDS.has(lineage.subjectKind)) {
    const type = lineage.subjectKind as ObservationUnitType
    return {
      kind: 'unit',
      visible: lineage.visible,
      unit: {
        key: `${type}:${lineage.taskId}`,
        type,
        id: lineage.taskId,
        capability: capabilityKeyOf({
          type,
          subjectId: lineage.subjectId,
          subjectName: lineage.subjectName,
        }),
        subjectName: lineage.subjectName,
        startedAt: lineage.startedAt,
        attributes: {
          origin: lineage.origin,
          ownerUserId: lineage.ownerUserId,
          revision: lineage.subjectRevision,
        },
      },
    }
  }
  if (lineage.subjectKind === EMPLOYEE_HOST_KIND) {
    if (host.kind === 'none') return { kind: 'detached', visible: lineage.visible }
    if (host.kind === 'unreadable') return { kind: 'detached', visible: canReadAll }
    const found = host.value
    // The case is the unit: whether its calls count is the case's visibility, not the host task's.
    return {
      kind: 'unit',
      visible: found.visible,
      unit: {
        key: `digital-employee:${found.caseId}`,
        type: 'digital-employee',
        id: found.caseId,
        capability: found.employeeId,
        subjectName: null,
        startedAt: found.startedAt,
        attributes: found.attributes,
      },
    }
  }
  // `unknown` (no definition row), the retired code-review kind, any kind this build does not know.
  return { kind: 'detached', visible: lineage.visible }
}

/** The breakdown key of a unit under a run-attribute dimension (the same keys the summary uses). */
function attributeKeyOf(attributes: ActualUnitAttributes, kind: ActualAttributeKind): string {
  switch (kind) {
    case 'origin':
      return attributes.origin
    case 'owner':
      return attributes.ownerUserId ?? NO_KEY
    case 'version':
      return attributes.revision === null ? NO_KEY : String(attributes.revision)
  }
}

/**
 * Calls that belong to no unit, and calls that belong to no task, count in the scope
 * "everything" without a run-attribute filter. (Platform calls alone have no actual spend:
 * `observationActualOffered`.)
 */
export function detachedInScope(scope: ActualScope): boolean {
  return scope.type === null && scope.attribute === null
}

/** Whether the calls of a task in this place count in the scope. */
export function placeInScope(place: ActualPlace, scope: ActualScope): boolean {
  if (!place.visible) return false
  if (place.kind === 'detached') return detachedInScope(scope)
  const unit = place.unit
  if (scope.type !== null && unit.type !== scope.type) return false
  if (scope.capability !== null && unit.capability !== scope.capability) return false
  if (scope.attribute === null) return true
  return (
    unit.attributes !== null &&
    attributeKeyOf(unit.attributes, scope.attribute.kind) === scope.attribute.key
  )
}

// --- spend ----------------------------------------------------------------------------------

export const NO_SPEND: ObservationSpend = {
  calls: 0,
  failedCalls: 0,
  incompleteCalls: 0,
  unpricedCalls: 0,
  tokens: NO_OBSERVATION_TOKENS,
  costNano: 0,
}

export function addSpend(a: ObservationSpend, b: ObservationSpend): ObservationSpend {
  return {
    calls: a.calls + b.calls,
    failedCalls: a.failedCalls + b.failedCalls,
    incompleteCalls: a.incompleteCalls + b.incompleteCalls,
    unpricedCalls: a.unpricedCalls + b.unpricedCalls,
    tokens: {
      input: a.tokens.input + b.tokens.input,
      cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
      cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
      output: a.tokens.output + b.tokens.output,
    },
    costNano: a.costNano + b.costNano,
  }
}

/** One row of a call aggregate or a model aggregate, as spend. */
export function spendOfAggregate(row: {
  readonly calls: number
  readonly failedCalls: number
  readonly incompleteCalls: number
  readonly unpricedCalls: number
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly costNano: number
}): ObservationSpend {
  return {
    calls: row.calls,
    failedCalls: row.failedCalls,
    incompleteCalls: row.incompleteCalls,
    unpricedCalls: row.unpricedCalls,
    tokens: {
      input: row.input,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      output: row.output,
    },
    costNano: row.costNano,
  }
}

/** Sum the spend of rows that share a key (rows of several chunks, of several models). */
export function spendByKey(
  rows: readonly { readonly key: string | null; readonly spend: ObservationSpend }[],
): Map<string | null, ObservationSpend> {
  const merged = new Map<string | null, ObservationSpend>()
  for (const row of rows) merged.set(row.key, addSpend(merged.get(row.key) ?? NO_SPEND, row.spend))
  return merged
}

// --- buckets --------------------------------------------------------------------------------

export interface ActualWindow {
  readonly from: number
  readonly to: number
  /** Minutes east of UTC. */
  readonly tzOffset: number
  readonly bucket: ObservationBucket
}

/**
 * The width the call store groups by. A store bucket is a multiple of its width from the epoch,
 * and the epoch began on a Thursday, so weeks are read as local days and folded here.
 */
export function actualStoreBucketMs(bucket: ObservationBucket): number {
  return bucket === 'week' ? OBSERVATION_BUCKET_MS.day : OBSERVATION_BUCKET_MS[bucket]
}

/**
 * Every bucket of the window, empty ones with zeros so the columns line up. `rows` are keyed by
 * the start of the store bucket a call started in (a local day when the window is read by week);
 * each is folded into the window bucket that holds it.
 */
export function actualBucketsOf(
  rows: readonly { readonly start: number; readonly spend: ObservationSpend }[],
  window: ActualWindow,
): ObservationActual['buckets'] {
  const byStart = new Map<number, ObservationSpend>()
  for (const row of rows) {
    const start = observationBucketStart(row.start, window.bucket, window.tzOffset)
    byStart.set(start, addSpend(byStart.get(start) ?? NO_SPEND, row.spend))
  }
  return observationBucketsOf(window.from, window.to, window.bucket, window.tzOffset).map(
    ({ start, end }) => ({ start, end, spend: byStart.get(start) ?? NO_SPEND }),
  )
}

/** The totals are the sum of the buckets, so the columns always add up to the headline. */
export function spendOfBuckets(buckets: ObservationActual['buckets']): ObservationSpend {
  return buckets.reduce((sum, bucket) => addSpend(sum, bucket.spend), NO_SPEND)
}

// --- parts of the totals --------------------------------------------------------------------

/**
 * Units that started before the window and spent inside it: how many, and what they spent inside
 * it. `spend` holds the window's spend of the in-scope tasks, by task.
 */
export function earlierOf(
  spend: ReadonlyMap<string, ObservationSpend>,
  places: ReadonlyMap<string, ActualPlace>,
  from: number,
): ObservationActual['earlier'] {
  const units = new Set<string>()
  let tokens = 0
  let costNano = 0
  for (const [taskId, taskSpend] of spend) {
    const place = places.get(taskId)
    if (place?.kind !== 'unit' || place.unit.startedAt >= from) continue
    units.add(place.unit.key)
    tokens += observationTokenTotal(taskSpend.tokens)
    costNano += taskSpend.costNano
  }
  return { units: units.size, tokens, costNano }
}

/** What the in-scope tasks that belong to no unit spent. */
export function detachedOf(
  spend: ReadonlyMap<string, ObservationSpend>,
  places: ReadonlyMap<string, ActualPlace>,
): NonNullable<ObservationActual['detached']> {
  let calls = 0
  let tokens = 0
  let costNano = 0
  for (const [taskId, taskSpend] of spend) {
    if (places.get(taskId)?.kind !== 'detached') continue
    calls += taskSpend.calls
    tokens += observationTokenTotal(taskSpend.tokens)
    costNano += taskSpend.costNano
  }
  return { calls, tokens, costNano }
}
