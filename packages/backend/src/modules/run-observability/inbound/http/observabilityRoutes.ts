// RFC-630 §7 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the read
// surface of the run-observation page: eight routes over one scope, one optional "only"
// filter, one window and one set of measures. RFC-633 §9 adds the three routes of statistic
// jobs (a custom window computed in the background), and a summary may answer 202 with one.
//
// Same gate as every statistics route before them: `tasks:read`, tokens allowed. What a
// caller may see is narrowed in the use cases by its `tasks:read:all` / `tasks:read:own`
// scope. The routes only decode the request and map the outcomes that are not a result:
//   · a request the shared schemas reject            → 422 `invalid-query`
//   · `null` (not found, or not visible)              → 404 `observation-not-found`
//   · a redirect (the task hosts a case's round)      → 409 with `{ type, unitId }` of the case
//   · what the use cases throw (`observationUnsupported`) passes through (422 with its reason)
//   · a window the statistics do not cover yet (`observationNotCovered`) passes through (409)
//   · a summary computed by a statistic job                   → 202 with `{ job }`

import type { Context, Hono } from 'hono'
import type { z } from 'zod'
import {
  ObservationActualQuerySchema,
  ObservationCallsQuerySchema,
  ObservationJobParamsSchema,
  ObservationJobRequestSchema,
  ObservationLiveQuerySchema,
  ObservationScopesQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitCallsQuerySchema,
  ObservationUnitParamsSchema,
  ObservationUnitQuerySchema,
  ObservationUnitsQuerySchema,
  type ObservationUnitParams,
} from '@agent-workflow/shared'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { registerRoute } from '@/platform/http/routeRegistry'
import {
  OBSERVATION_HOST_TASK_CODE,
  OBSERVATION_NOT_FOUND_CODE,
  isObservationRedirect,
  type ObservationJobs,
  type ObservationQueries,
  type ObservationRedirect,
} from '../../application/process/observationApi'

export interface ObservabilityRouteDependencies {
  readonly queries: ObservationQueries
  /** RFC-633 §9: statistic jobs. */
  readonly jobs: ObservationJobs
}

/** The body of a request, as JSON; an unreadable body is an invalid one. */
async function bodyOf(c: Context): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    return undefined
  }
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value)
  if (!parsed.success)
    throw new ValidationError('invalid-query', 'Invalid observation query', parsed.error.flatten())
  return parsed.data
}

/** The task or case of the unit routes, from the path. */
function unitOf(c: Context): ObservationUnitParams {
  return parse(ObservationUnitParamsSchema, c.req.param())
}

/** A capability, task or case that does not exist answers like one the caller may not see. */
function found<T>(value: T | null): T {
  if (value === null)
    throw new NotFoundError(OBSERVATION_NOT_FOUND_CODE, 'Nothing to observe at this scope')
  return value
}

/** The internal host task of a digital-employee round is observed through its case. */
function opened<T extends object>(value: T | ObservationRedirect | null): T {
  const result = found(value)
  if (isObservationRedirect(result))
    throw new ConflictError(
      OBSERVATION_HOST_TASK_CODE,
      'The task hosts a round of a digital-employee case; observe the case',
      result.redirect,
    )
  return result
}

export function mountObservabilityRoutes(app: Hono, deps: ObservabilityRouteDependencies): void {
  const gate = { permissions: ['tasks:read'] as const, tokenAccess: 'allow' as const }
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/scopes',
      summary: 'Unit counts per capability type and capability in a window, for the scope picker',
    },
    async (c) =>
      c.json(
        await deps.queries.scopes(
          requestPrincipalOf<Actor>(c),
          parse(ObservationScopesQuerySchema, c.req.query()),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/summary',
      summary: 'Measures, trend, breakdowns, human gates and hints of one scope in a window',
    },
    async (c) => {
      const result = found(
        await deps.queries.summary(
          requestPrincipalOf<Actor>(c),
          parse(ObservationSummaryQuerySchema, c.req.query()),
        ),
      )
      // RFC-633 §8.1: computed in the background; the page follows the job.
      return 'job' in result ? c.json(result, 202) : c.json(result)
    },
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'POST',
      path: '/api/observability/jobs',
      summary: 'Start (or join) the background computation of a summary and its actual spend',
    },
    async (c) =>
      c.json(
        await deps.jobs.request(
          requestPrincipalOf<Actor>(c),
          parse(ObservationJobRequestSchema, await bodyOf(c)),
        ),
        202,
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/jobs/:id',
      summary: 'State, progress and result of a statistic job',
    },
    async (c) =>
      c.json(
        found(
          await deps.jobs.get(
            requestPrincipalOf<Actor>(c),
            parse(ObservationJobParamsSchema, c.req.param()).id,
          ),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'DELETE',
      path: '/api/observability/jobs/:id',
      summary: 'Stop following a statistic job; the last follower stops it',
    },
    async (c) =>
      c.json(
        found(
          await deps.jobs.cancel(
            requestPrincipalOf<Actor>(c),
            parse(ObservationJobParamsSchema, c.req.param()).id,
          ),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/units',
      summary: 'Tasks and cases of one scope with their measures, filtered, sorted and paged',
    },
    async (c) =>
      c.json(
        found(
          await deps.queries.units(
            requestPrincipalOf<Actor>(c),
            parse(ObservationUnitsQuerySchema, c.req.query()),
          ),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/calls',
      summary: 'Runtime calls of one scope in a window, newest first, paged',
    },
    async (c) =>
      c.json(
        found(
          await deps.queries.calls(
            requestPrincipalOf<Actor>(c),
            parse(ObservationCallsQuerySchema, c.req.query()),
          ),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/units/:type/:unitId',
      summary: 'Measures, breakdowns, timeline, gate rounds and alerts of one visible task or case',
    },
    async (c) =>
      c.json(
        opened(
          await deps.queries.unit(
            requestPrincipalOf<Actor>(c),
            unitOf(c),
            parse(ObservationUnitQuerySchema, c.req.query()),
          ),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/units/:type/:unitId/calls',
      summary: 'Runtime calls of one visible task or case, paged',
    },
    async (c) =>
      c.json(
        opened(
          await deps.queries.unitCalls(
            requestPrincipalOf<Actor>(c),
            unitOf(c),
            parse(ObservationUnitCallsQuerySchema, c.req.query()),
          ),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/live',
      summary:
        'Units running, waiting for people or interrupted right now, open gate rounds and alerts',
    },
    async (c) =>
      c.json(
        found(
          await deps.queries.live(
            requestPrincipalOf<Actor>(c),
            parse(ObservationLiveQuerySchema, c.req.query()),
          ),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/actual',
      summary: 'What one scope spent inside a window, by the start of each call, per time bucket',
    },
    async (c) =>
      c.json(
        found(
          await deps.queries.actual(
            requestPrincipalOf<Actor>(c),
            parse(ObservationActualQuerySchema, c.req.query()),
          ),
        ),
      ),
  )
}
