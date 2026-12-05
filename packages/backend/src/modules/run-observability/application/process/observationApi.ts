// RFC-630 design §7 — the read use cases of the observation page, as the HTTP layer sees
// them. One interface, so the routes, the composition and the use cases are written and
// tested apart.
//
// What a caller may see follows its scope: an account that may read every task sees every
// unit; any other account sees the units it owns or takes part in, and never per-person
// detail.
//
// Outcomes that are not a result:
// - `null`: the capability, task or case does not exist or is not visible to the caller.
//   The route answers 404, in the same shape as for something that does not exist.
// - `ObservationRedirect`: the task is the internal host task of a digital-employee round.
//   The unit to open is its case; the route answers 409 with the reference.
// - `observationUnsupported(…)`: the scope cannot offer what was asked (an "only" filter
//   that is not available at this position, a card that does not exist for this scope).
//   The route answers 422.

import type {
  ObservationActual,
  ObservationActualQuery,
  ObservationCallPage,
  ObservationCallsQuery,
  ObservationJob,
  ObservationJobRequest,
  ObservationSummaryDeferred,
  ObservationLive,
  ObservationLiveQuery,
  ObservationScopes,
  ObservationScopesQuery,
  ObservationSummary,
  ObservationSummaryQuery,
  ObservationUnitCallsQuery,
  ObservationUnitDetail,
  ObservationUnitPage,
  ObservationUnitParams,
  ObservationUnitQuery,
  ObservationUnitRedirect,
  ObservationUnitsQuery,
} from '@agent-workflow/shared'
import type { Actor } from '../ports/actor'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { ProcessViewer } from '@/platform/contracts/processFacts'

export interface ObservationRedirect {
  readonly redirect: ObservationUnitRedirect
}

export const isObservationRedirect = (value: object): value is ObservationRedirect =>
  'redirect' in value

export interface ObservationQueries {
  scopes(actor: Actor, query: ObservationScopesQuery): Promise<ObservationScopes>
  /**
   * RFC-633 §8.1 / §8.9: a scope too large for a page read of an account that sees only some units
   * is answered with the statistic job that computes it (`ObservationSummaryDeferred`, HTTP 202).
   */
  summary(
    actor: ObservationCaller,
    query: ObservationSummaryQuery,
  ): Promise<ObservationSummary | ObservationSummaryDeferred | null>
  units(actor: Actor, query: ObservationUnitsQuery): Promise<ObservationUnitPage | null>
  calls(actor: Actor, query: ObservationCallsQuery): Promise<ObservationCallPage | null>
  unit(
    actor: Actor,
    params: ObservationUnitParams,
    query: ObservationUnitQuery,
  ): Promise<ObservationUnitDetail | ObservationRedirect | null>
  unitCalls(
    actor: Actor,
    params: ObservationUnitParams,
    query: ObservationUnitCallsQuery,
  ): Promise<ObservationCallPage | ObservationRedirect | null>
  live(actor: Actor, query: ObservationLiveQuery): Promise<ObservationLive | null>
  actual(actor: ObservationCaller, query: ObservationActualQuery): Promise<ObservationActual | null>
}

/** RFC-633 §9 — statistic jobs as the HTTP layer sees them. */
export interface ObservationJobs {
  /** Join the job of the same request and visibility, or start one. */
  request(actor: Actor, body: ObservationJobRequest): Promise<ObservationJob>
  /** Null: no such job, or one of another visibility (the route answers 404). */
  get(actor: Actor, jobId: string): Promise<ObservationJob | null>
  /** Stop following the job; the last one to leave stops it. */
  cancel(actor: Actor, jobId: string): Promise<ObservationJob | null>
}

export const OBSERVATION_UNSUPPORTED = [
  /** The "only" filter is not offered at this position, or not to this caller. */
  'only-not-allowed',
  /** The value of the "only" filter cannot be read (a model key that does not parse). */
  'only-invalid',
  /** "Right now" does not exist for a part of each run. */
  'live-part',
  /** Actual spend does not exist for one unit, or for a stage or a cause. */
  'actual-scope',
  /** A comparison by version exists only for one workflow or one digital employee. */
  'compare-version',
] as const
export type ObservationUnsupported = (typeof OBSERVATION_UNSUPPORTED)[number]

export const OBSERVATION_UNSUPPORTED_CODE = 'observation-unsupported'
export const OBSERVATION_NOT_FOUND_CODE = 'observation-not-found'
export const OBSERVATION_HOST_TASK_CODE = 'observation-unit-is-host-task'

/** The error a use case throws for a request its scope cannot offer. */
export function observationUnsupported(reason: ObservationUnsupported): ValidationError {
  return new ValidationError(
    OBSERVATION_UNSUPPORTED_CODE,
    'The observation scope does not offer this',
    { reason },
  )
}

export type ObservationReadPermission = 'tasks:read:all' | 'tasks:read:own'

/** Structural read caller: satisfied by any `Actor` or a persisted statistic-job viewer. */
export interface ObservationCaller {
  readonly user: { readonly id: string }
  readonly permissions: { has(permission: ObservationReadPermission): boolean }
}

export function viewerOf(actor: ObservationCaller): ProcessViewer {
  return { userId: actor.user.id, canReadAll: actor.permissions.has('tasks:read:all') }
}

/** false: the caller may read no task at all; every answer is then empty. */
export const canReadTasks = (actor: ObservationCaller): boolean =>
  actor.permissions.has('tasks:read:all') || actor.permissions.has('tasks:read:own')
