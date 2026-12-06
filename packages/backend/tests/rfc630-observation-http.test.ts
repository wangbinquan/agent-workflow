// RFC-630 §7 (design/RFC-630-observability-scope-aspect-navigation/design.md) — the HTTP
// surface of the run-observation page.
//
// Locks:
//   · the eight read routes decode their query and path with the shared schemas and hand
//     exactly that to their use case (the actor first);
//   · invalid windows, a capability without a type, half an "only" filter and a version
//     comparison without its split are refused at the edge (422) before any work;
//   · `null` from a use case is 404 with the not-found code; a redirect is 409 carrying the
//     case to open; what a use case throws (`observationUnsupported`) passes through;
//   · the gate is `tasks:read` with tokens allowed, as for every statistics route before;
//   · the ten replaced routes (RFC-371 v2 statistics, RFC-616 process metrics) are gone,
//     while the three price routes and the two text-theme analysis routes keep their paths.
// Replaces rfc371-v2-observation-http.test.ts and rfc616-process-http.test.ts; their
// scenarios that still apply are carried over below.
//
// RFC-633: the summary decodes the page of its resolved alerts (`resolvedPage`, default 1) and
// the breakdowns it is asked for; "right now" the pages of its waiting rounds and open alerts
// (`waitingPage`, `alertsPage`, default 1); the three routes of statistic jobs share the gate.
import { describe, expect, test } from 'bun:test'
import { Hono, type MiddlewareHandler } from 'hono'
import {
  OBSERVATION_NO_CAPABILITY,
  PROCESS_NO_SUBJECT,
  observationModelKey,
} from '@agent-workflow/shared'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { InsightAnalyses } from '@/modules/run-observability/application/process/insightAnalyses'
import {
  OBSERVATION_HOST_TASK_CODE,
  OBSERVATION_NOT_FOUND_CODE,
  OBSERVATION_UNSUPPORTED_CODE,
  canReadTasks,
  observationUnsupported,
  viewerOf,
  type ObservationJobs,
  type ObservationQueries,
  type ObservationUnsupported,
} from '@/modules/run-observability/application/process/observationApi'
import {
  ObservationPriceError,
  type ObservationPricing,
} from '@/modules/run-observability/application/pricing'
import { mountInsightRoutes } from '@/modules/run-observability/inbound/http/insightRoutes'
import { mountObservabilityRoutes } from '@/modules/run-observability/inbound/http/observabilityRoutes'
import { mountPricingRoutes } from '@/modules/run-observability/inbound/http/pricingRoutes'
import { ValidationError } from '@/platform/errors/domainErrors'
import { errorHandler } from '@/platform/http/errorResponse'
import { allOperationRoutes } from '@/platform/operations/catalog'
import { lookupRouteMeta } from '@/platform/http/routeRegistry'
import { person } from './helpers/processMetricsFakes'

const DAY = 86_400_000
const window = `from=${DAY}&to=${8 * DAY}`
const decodedWindow = { from: DAY, to: 8 * DAY, tzOffset: 0 }
const BASE = '/api/observability'

interface Seen {
  readonly method: string
  readonly args: readonly unknown[]
}

function appFor(
  actor: Actor,
  overrides: {
    queries?: Partial<ObservationQueries>
    jobs?: Partial<ObservationJobs>
    insights?: Partial<InsightAnalyses>
    pricing?: Partial<ObservationPricing>
  } = {},
) {
  const seen: Seen[] = []
  // The actor is the first argument of every use case; the rest is what the route decoded.
  // Price lines take no actor, so they are recorded whole.
  const record =
    <T>(method: string, result: T, skip = 1) =>
    async (...args: unknown[]) => {
      seen.push({ method, args: args.slice(skip) })
      return result
    }
  const queries = {
    scopes: record('scopes', { asOf: 1, types: [] }),
    summary: record('summary', { asOf: 1, grain: 'unit' }),
    units: record('units', { asOf: 1, items: [], total: 0 }),
    calls: record('calls', { asOf: 1, items: [], total: 0 }),
    unit: record('unit', { asOf: 1, unit: { unitId: 't-1' } }),
    unitCalls: record('unitCalls', { asOf: 1, items: [], total: 0 }),
    live: record('live', { asOf: 1, waiting: [] }),
    actual: record('actual', { asOf: 1, buckets: [] }),
    ...overrides.queries,
  } as unknown as ObservationQueries
  // RFC-633 §9: statistic jobs; recorded like the reads.
  const jobs = {
    request: record('jobRequest', { id: 'j1', state: 'pending' }),
    get: record('jobGet', { id: 'j1', state: 'done' }),
    cancel: record('jobCancel', { id: 'j1', state: 'canceled' }),
    ...overrides.jobs,
  } as unknown as ObservationJobs
  const insights = {
    view: record('view', { result: null }),
    request: record('request', { id: 'a1', status: 'pending' }),
    ...overrides.insights,
  } as unknown as InsightAnalyses
  const pricing = {
    directory: record('directory', { runtimes: [] }, 0),
    history: record('history', { items: [] }, 0),
    save: record('save', { id: 'p1' }, 0),
    ...overrides.pricing,
  } as unknown as ObservationPricing
  const app = new Hono()
  const inject: MiddlewareHandler = async (c, next) => {
    c.set('actor', actor)
    await next()
  }
  app.use('*', inject)
  app.onError(errorHandler)
  mountObservabilityRoutes(app, { queries, jobs })
  mountPricingRoutes(app, { pricing })
  mountInsightRoutes(app, { insights })
  return { app, seen }
}

const member = person('alice', 'user')
const admin = person('root', 'admin')
const outsider = person('ghost', 'user', [])

const post = (app: Hono, path: string, body: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

/** One request per statistics route, each with a valid query. */
const STATISTICS_REQUESTS = [
  `${BASE}/scopes?${window}`,
  `${BASE}/summary?${window}`,
  `${BASE}/units?${window}`,
  `${BASE}/calls?${window}`,
  `${BASE}/units/workflow/t-1`,
  `${BASE}/units/workflow/t-1/calls`,
  `${BASE}/live`,
  `${BASE}/actual?${window}`,
] as const

const STATISTICS_ROUTES = [
  '/api/observability/scopes',
  '/api/observability/summary',
  '/api/observability/units',
  '/api/observability/calls',
  '/api/observability/units/:type/:unitId',
  '/api/observability/units/:type/:unitId/calls',
  '/api/observability/live',
  '/api/observability/actual',
] as const

/** RFC-630 §7: replaced by the eight routes above. */
const REPLACED_ROUTES = [
  ['/api/observability/overview', `${BASE}/overview?${window}`],
  ['/api/observability/tasks', `${BASE}/tasks?${window}`],
  ['/api/observability/tasks/:id', `${BASE}/tasks/t-1`],
  ['/api/observability/agents', `${BASE}/agents?${window}`],
  ['/api/observability/models', `${BASE}/models?${window}`],
  ['/api/observability/system', `${BASE}/system?${window}`],
  ['/api/observability/process/subjects', `${BASE}/process/subjects?kind=workflow&${window}`],
  [
    '/api/observability/process/subjects/:kind/:subjectId',
    `${BASE}/process/subjects/workflow/wf-1?${window}`,
  ],
  [
    '/api/observability/process/subjects/:kind/:subjectId/units',
    `${BASE}/process/subjects/workflow/wf-1/units?${window}`,
  ],
  ['/api/observability/process/units/:kind/:unitId', `${BASE}/process/units/workflow/t-1`],
] as const

describe('RFC-630 observation routes: decoding', () => {
  test('the scope picker takes a window and optionally a type and a capability', async () => {
    const { app, seen } = appFor(member)
    expect((await app.request(`${BASE}/scopes?${window}`)).status).toBe(200)
    expect(
      (await app.request(`${BASE}/scopes?${window}&type=workflow&capability=wf-1&tzOffset=480`))
        .status,
    ).toBe(200)
    expect(seen).toEqual([
      { method: 'scopes', args: [decodedWindow] },
      {
        method: 'scopes',
        args: [{ type: 'workflow', capability: 'wf-1', from: DAY, to: 8 * DAY, tzOffset: 480 }],
      },
    ])
  })

  test('a summary decodes the scope, the "only" filter, the window and the comparison', async () => {
    const { app, seen } = appFor(member)
    expect((await app.request(`${BASE}/summary?${window}`)).status).toBe(200)
    expect(
      (
        await app.request(
          `${BASE}/summary?${window}&tzOffset=480&type=workflow&capability=wf-1&onlyKind=stage&only=n-review&compare=version&split=3`,
        )
      ).status,
    ).toBe(200)
    expect((await app.request(`${BASE}/summary?${window}&type=agent&compare=period`)).status).toBe(
      200,
    )
    expect(seen).toEqual([
      // RFC-633: the first page of the resolved alerts unless another is asked for.
      { method: 'summary', args: [{ ...decodedWindow, compare: 'off', resolvedPage: 1 }] },
      {
        method: 'summary',
        args: [
          {
            type: 'workflow',
            capability: 'wf-1',
            onlyKind: 'stage',
            only: 'n-review',
            from: DAY,
            to: 8 * DAY,
            tzOffset: 480,
            compare: 'version',
            split: 3,
            resolvedPage: 1,
          },
        ],
      },
      {
        method: 'summary',
        args: [{ ...decodedWindow, type: 'agent', compare: 'period', resolvedPage: 1 }],
      },
    ])
  })

  test('RFC-633: a summary decodes the breakdowns it is asked for and the page of its resolved alerts', async () => {
    const { app, seen } = appFor(member)
    expect(
      (await app.request(`${BASE}/summary?${window}&breakdowns=agent,owner&resolvedPage=3`)).status,
    ).toBe(200)
    expect(seen).toEqual([
      {
        method: 'summary',
        args: [
          { ...decodedWindow, compare: 'off', breakdowns: ['agent', 'owner'], resolvedPage: 3 },
        ],
      },
    ])
    // An unknown dimension and a page below one are refused at the edge.
    for (const path of [
      `${BASE}/summary?${window}&breakdowns=colour`,
      `${BASE}/summary?${window}&resolvedPage=0`,
      `${BASE}/live?waitingPage=0`,
      `${BASE}/live?alertsPage=abc`,
    ])
      expect([path, (await app.request(path)).status]).toEqual([path, 422])
  })

  test('`-` names the units without a source id and reaches the use case as is', async () => {
    const { app, seen } = appFor(member)
    await app.request(
      `${BASE}/summary?${window}&type=workflow&capability=${OBSERVATION_NO_CAPABILITY}`,
    )
    await app.request(
      `${BASE}/units?${window}&type=workgroup&capability=${OBSERVATION_NO_CAPABILITY}`,
    )
    expect(
      seen.map((entry) => [entry.method, (entry.args[0] as { capability: string }).capability]),
    ).toEqual([
      ['summary', '-'],
      ['units', '-'],
    ])
  })

  test('the unit list decodes its filter, search, sort, direction and page, with defaults', async () => {
    const { app, seen } = appFor(member)
    expect((await app.request(`${BASE}/units?${window}`)).status).toBe(200)
    expect(
      (
        await app.request(
          `${BASE}/units?${window}&type=workgroup&capability=wg-1&onlyKind=origin&only=scheduled&status=waiting&q=nightly&sort=cost&direction=asc&page=2`,
        )
      ).status,
    ).toBe(200)
    expect(seen).toEqual([
      {
        method: 'units',
        args: [{ ...decodedWindow, page: 1, status: 'all', sort: 'start', direction: 'desc' }],
      },
      {
        method: 'units',
        args: [
          {
            ...decodedWindow,
            type: 'workgroup',
            capability: 'wg-1',
            onlyKind: 'origin',
            only: 'scheduled',
            page: 2,
            status: 'waiting',
            q: 'nightly',
            sort: 'cost',
            direction: 'asc',
          },
        ],
      },
    ])
  })

  test('the call list decodes the scope and the page; platform calls are named by system kind', async () => {
    const { app, seen } = appFor(member)
    expect((await app.request(`${BASE}/calls?${window}`)).status).toBe(200)
    expect(
      (await app.request(`${BASE}/calls?${window}&type=platform&capability=intent&page=3`)).status,
    ).toBe(200)
    expect(seen).toEqual([
      { method: 'calls', args: [{ ...decodedWindow, page: 1 }] },
      {
        method: 'calls',
        args: [{ ...decodedWindow, type: 'platform', capability: 'intent', page: 3 }],
      },
    ])
  })

  test('the unit routes decode the type and id from the path and the "only" filter from the query', async () => {
    const { app, seen } = appFor(member)
    // A model key holds two percent-encoded halves; it survives a second encoding in the URL.
    const model = observationModelKey('builtin:opencode', 'claude/sonnet')
    expect(
      (await app.request(`${BASE}/units/digital-employee/case-1?onlyKind=agent&only=agent-1`))
        .status,
    ).toBe(200)
    expect((await app.request(`${BASE}/units/agent/t-9`)).status).toBe(200)
    expect(
      (
        await app.request(
          `${BASE}/units/workflow/t-1/calls?page=2&onlyKind=model&only=${encodeURIComponent(model)}`,
        )
      ).status,
    ).toBe(200)
    expect((await app.request(`${BASE}/units/workgroup/t-2/calls`)).status).toBe(200)
    expect(seen).toEqual([
      {
        method: 'unit',
        args: [
          { type: 'digital-employee', unitId: 'case-1' },
          { onlyKind: 'agent', only: 'agent-1' },
        ],
      },
      { method: 'unit', args: [{ type: 'agent', unitId: 't-9' }, {}] },
      {
        method: 'unitCalls',
        args: [
          { type: 'workflow', unitId: 't-1' },
          { onlyKind: 'model', only: model, page: 2 },
        ],
      },
      { method: 'unitCalls', args: [{ type: 'workgroup', unitId: 't-2' }, { page: 1 }] },
    ])
  })

  test('"right now" takes a scope and an "only" filter but no window', async () => {
    const { app, seen } = appFor(member)
    expect((await app.request(`${BASE}/live`)).status).toBe(200)
    expect(
      (
        await app.request(
          `${BASE}/live?type=workgroup&capability=wg-1&onlyKind=owner&only=u-1&from=${DAY}`,
        )
      ).status,
    ).toBe(200)
    // RFC-633: the first page of the waiting rounds and of the open alerts unless asked otherwise.
    expect(seen).toEqual([
      { method: 'live', args: [{ waitingPage: 1, alertsPage: 1 }] },
      {
        method: 'live',
        args: [
          {
            type: 'workgroup',
            capability: 'wg-1',
            onlyKind: 'owner',
            only: 'u-1',
            waitingPage: 1,
            alertsPage: 1,
          },
        ],
      },
    ])
  })

  test('actual spend decodes the scope, the "only" filter and the window with its offset', async () => {
    const { app, seen } = appFor(member)
    expect(
      (await app.request(`${BASE}/actual?${window}&tzOffset=-300&onlyKind=agent&only=~auditor`))
        .status,
    ).toBe(200)
    expect(seen).toEqual([
      {
        method: 'actual',
        args: [{ from: DAY, to: 8 * DAY, tzOffset: -300, onlyKind: 'agent', only: '~auditor' }],
      },
    ])
  })

  test('a result is answered as the use case returned it', async () => {
    const detail = { asOf: 7, unit: { unitId: 't-1', name: 'nightly' }, timeline: [] }
    const { app } = appFor(member, { queries: { unit: async () => detail as never } })
    const response = await app.request(`${BASE}/units/workflow/t-1`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(detail)
  })
})

describe('RFC-630 observation routes: refusals at the edge', () => {
  test('invalid windows, scopes, "only" filters, comparisons and pages are 422 before any work', async () => {
    const { app, seen } = appFor(member)
    for (const path of [
      // The window: missing, empty, reversed, longer than 366 days, unreadable, offset out of range.
      `${BASE}/summary`,
      `${BASE}/summary?from=${DAY}&to=${DAY}`,
      `${BASE}/summary?from=${2 * DAY}&to=${DAY}`,
      `${BASE}/summary?from=0&to=${367 * DAY}`,
      `${BASE}/summary?from=abc&to=${DAY}`,
      `${BASE}/summary?${window}&tzOffset=900`,
      `${BASE}/scopes`,
      `${BASE}/scopes?from=${2 * DAY}&to=${DAY}`,
      `${BASE}/units?from=0&to=${367 * DAY}`,
      `${BASE}/calls?to=${DAY}`,
      `${BASE}/actual`,
      `${BASE}/actual?from=0&to=${367 * DAY}`,
      // A capability needs its type; types and ids are bounded.
      `${BASE}/scopes?${window}&capability=wf-1`,
      `${BASE}/summary?${window}&capability=wf-1`,
      `${BASE}/units?${window}&capability=wf-1`,
      `${BASE}/calls?${window}&capability=wf-1`,
      `${BASE}/live?capability=wf-1`,
      `${BASE}/actual?${window}&capability=wf-1`,
      `${BASE}/summary?${window}&type=robot`,
      `${BASE}/summary?${window}&type=workflow&capability=${'c'.repeat(201)}`,
      // Half an "only" filter, an unknown kind, an over-long key.
      `${BASE}/summary?${window}&onlyKind=stage`,
      `${BASE}/summary?${window}&only=n-1`,
      `${BASE}/summary?${window}&onlyKind=colour&only=red`,
      `${BASE}/summary?${window}&onlyKind=agent&only=${'a'.repeat(601)}`,
      `${BASE}/units?${window}&onlyKind=origin`,
      `${BASE}/calls?${window}&only=agent-1`,
      `${BASE}/units/workflow/t-1?onlyKind=stage`,
      `${BASE}/units/workflow/t-1/calls?only=n-1`,
      `${BASE}/live?onlyKind=owner`,
      `${BASE}/actual?${window}&only=agent-1`,
      // A comparison by version needs the revision it splits at; unknown modes are refused.
      `${BASE}/summary?${window}&type=workflow&capability=wf-1&compare=version`,
      `${BASE}/summary?${window}&compare=yearly`,
      // Unit list filters, sorts, searches and pages.
      `${BASE}/units?${window}&status=unsuccessful`,
      `${BASE}/units?${window}&sort=name`,
      `${BASE}/units?${window}&direction=up`,
      `${BASE}/units?${window}&page=0`,
      `${BASE}/units?${window}&q=${'x'.repeat(201)}`,
      `${BASE}/calls?${window}&page=-1`,
      `${BASE}/units/workflow/t-1/calls?page=0`,
      // Platform calls have no units; unknown types are not units either.
      `${BASE}/units/platform/x`,
      `${BASE}/units/robot/t-1`,
      `${BASE}/units/platform/x/calls`,
    ]) {
      const response = await app.request(path)
      expect([path, response.status]).toEqual([path, 422])
      expect(await response.json()).toMatchObject({ ok: false, code: 'invalid-query' })
    }
    expect(seen).toEqual([])
  })

  test('the refusal names the rule that failed', async () => {
    const { app } = appFor(member)
    for (const [path, rule] of [
      [`${BASE}/summary?from=${2 * DAY}&to=${DAY}`, 'invalid-window'],
      [`${BASE}/summary?${window}&capability=wf-1`, 'capability-needs-type'],
      [`${BASE}/summary?${window}&onlyKind=stage`, 'only-incomplete'],
      [`${BASE}/summary?${window}&type=workflow&capability=wf-1&compare=version`, 'split-required'],
      [`${BASE}/live?capability=wf-1`, 'capability-needs-type'],
      [`${BASE}/units/workflow/t-1?only=n-1`, 'only-incomplete'],
    ] as const) {
      const body = (await (await app.request(path)).json()) as {
        details: { formErrors: string[] }
      }
      expect([path, body.details.formErrors]).toEqual([path, expect.arrayContaining([rule])])
    }
  })
})

describe('RFC-630 observation routes: outcomes that are not a result', () => {
  test('a scope, task or case that does not exist or is hidden is 404 with the not-found code', async () => {
    const asked: string[] = []
    const none = (method: string) => async () => {
      asked.push(method)
      return null
    }
    const { app } = appFor(member, {
      queries: {
        summary: none('summary'),
        units: none('units'),
        calls: none('calls'),
        unit: none('unit'),
        unitCalls: none('unitCalls'),
        live: none('live'),
        actual: none('actual'),
      },
    })
    for (const path of [
      `${BASE}/summary?${window}&type=workflow&capability=wf-gone`,
      `${BASE}/units?${window}&type=workflow&capability=wf-gone`,
      `${BASE}/calls?${window}&type=workflow&capability=wf-gone`,
      `${BASE}/units/workflow/t-hidden`,
      `${BASE}/units/workflow/t-hidden/calls`,
      `${BASE}/live?type=workflow&capability=wf-gone`,
      `${BASE}/actual?${window}&type=workflow&capability=wf-gone`,
    ]) {
      const response = await app.request(path)
      expect([path, response.status]).toEqual([path, 404])
      expect(await response.json()).toMatchObject({ ok: false, code: OBSERVATION_NOT_FOUND_CODE })
    }
    // The use cases were asked: 404 is their answer, not the route's guess.
    expect(asked).toEqual(['summary', 'units', 'calls', 'unit', 'unitCalls', 'live', 'actual'])
    // The scope picker always answers: an unknown capability simply has no units.
    expect(
      (await app.request(`${BASE}/scopes?${window}&type=workflow&capability=wf-gone`)).status,
    ).toBe(200)
  })

  test('the internal host task of a case answers 409 with the case to open', async () => {
    const redirect = { redirect: { type: 'digital-employee', unitId: 'case-7' } } as const
    const { app } = appFor(member, {
      queries: { unit: async () => redirect, unitCalls: async () => redirect },
    })
    for (const path of [
      `${BASE}/units/workflow/t-host`,
      `${BASE}/units/workflow/t-host/calls?page=2`,
    ]) {
      const response = await app.request(path)
      expect([path, response.status]).toEqual([path, 409])
      expect(await response.json()).toMatchObject({
        ok: false,
        code: OBSERVATION_HOST_TASK_CODE,
        details: { type: 'digital-employee', unitId: 'case-7' },
      })
    }
  })

  test('a request the scope cannot offer is 422 with the reason the use case gives', async () => {
    const refuse = (reason: ObservationUnsupported) => async () => {
      throw observationUnsupported(reason)
    }
    for (const [path, use, reason] of [
      [`${BASE}/summary?${window}&onlyKind=stage&only=n-1`, 'summary', 'only-not-allowed'],
      [`${BASE}/summary?${window}&onlyKind=model&only=broken`, 'summary', 'only-invalid'],
      [
        `${BASE}/summary?${window}&type=workgroup&capability=wg-1&compare=version&split=2`,
        'summary',
        'compare-version',
      ],
      [`${BASE}/units?${window}&onlyKind=agent&only=agent-1`, 'units', 'only-not-allowed'],
      [`${BASE}/calls?${window}&onlyKind=owner&only=u-1`, 'calls', 'only-not-allowed'],
      [`${BASE}/units/workflow/t-1?onlyKind=origin&only=api`, 'unit', 'only-not-allowed'],
      [`${BASE}/units/workflow/t-1/calls?onlyKind=version&only=3`, 'unitCalls', 'only-not-allowed'],
      [`${BASE}/live?onlyKind=agent&only=agent-1`, 'live', 'live-part'],
      [`${BASE}/actual?${window}&onlyKind=stage&only=n-1`, 'actual', 'actual-scope'],
    ] as const) {
      const { app } = appFor(member, {
        queries: { [use]: refuse(reason) } as unknown as Partial<ObservationQueries>,
      })
      const response = await app.request(path)
      expect([path, response.status]).toEqual([path, 422])
      expect(await response.json()).toMatchObject({
        ok: false,
        code: OBSERVATION_UNSUPPORTED_CODE,
        details: { reason },
      })
    }
  })

  test('other errors of a use case keep their own status', async () => {
    const { app } = appFor(member, {
      queries: {
        summary: async () => {
          throw new ValidationError('invalid-query', 'A workgroup has no revisions to split at')
        },
        units: async () => {
          throw new Error('store unavailable')
        },
      },
    })
    expect((await app.request(`${BASE}/summary?${window}`)).status).toBe(422)
    const failed = await app.request(`${BASE}/units?${window}`)
    expect(failed.status).toBe(500)
    expect(await failed.json()).toMatchObject({ ok: false, code: 'internal-error' })
  })
})

describe('RFC-630 observation routes: gate', () => {
  test('every statistics route needs the task read permission', async () => {
    const { app, seen } = appFor(outsider)
    for (const path of STATISTICS_REQUESTS)
      expect([path, (await app.request(path)).status]).toEqual([path, 403])
    expect(seen).toEqual([])
  })

  test('a member and a general personal access token read them', async () => {
    const token = buildActor({
      user: {
        id: 'u-token',
        username: 'token',
        displayName: 'Token',
        role: 'user',
        status: 'active',
      },
      source: 'pat',
      patPurpose: 'general',
    })
    for (const actor of [member, token]) {
      const { app, seen } = appFor(actor)
      for (const path of STATISTICS_REQUESTS)
        expect([path, (await app.request(path)).status]).toEqual([path, 200])
      expect(seen.map((entry) => entry.method)).toEqual([
        'scopes',
        'summary',
        'units',
        'calls',
        'unit',
        'unitCalls',
        'live',
        'actual',
      ])
    }
  })

  test('each use case gets the caller itself, whose task read scope decides what it sees', async () => {
    // The route adds no visibility rule of its own: the use case derives the viewer from the actor.
    const callers: unknown[] = []
    const capture = async (actor: unknown) => {
      callers.push(actor)
      return { asOf: 1 }
    }
    const queries = Object.fromEntries(
      ['scopes', 'summary', 'units', 'calls', 'unit', 'unitCalls', 'live', 'actual'].map(
        (method) => [method, capture],
      ),
    ) as unknown as Partial<ObservationQueries>
    const allTasks = person('auditor', 'user', ['tasks:read', 'tasks:read:all'])
    const ownTasks = person('alice', 'user', ['tasks:read', 'tasks:read:own'])
    const noTasks = person('viewer', 'user', ['tasks:read'])
    for (const actor of [allTasks, ownTasks, noTasks]) {
      const { app } = appFor(actor, { queries })
      for (const path of STATISTICS_REQUESTS)
        expect([path, (await app.request(path)).status]).toEqual([path, 200])
    }
    const perActor = STATISTICS_REQUESTS.length
    expect(callers).toHaveLength(3 * perActor)
    expect(
      callers.every(
        (caller, index) => caller === [allTasks, ownTasks, noTasks][Math.floor(index / perActor)],
      ),
    ).toBe(true)
    expect(viewerOf(allTasks)).toEqual({ userId: 'auditor', canReadAll: true })
    expect(viewerOf(ownTasks)).toEqual({ userId: 'alice', canReadAll: false })
    // Passes the gate, but may read no task: its answers are empty rather than an error.
    expect(canReadTasks(noTasks)).toBe(false)
  })

  test('the eight routes are declared with the task read gate and are open to tokens', () => {
    appFor(member)
    for (const path of STATISTICS_ROUTES) {
      const route = allOperationRoutes().find(
        (candidate) => candidate.method === 'GET' && candidate.path === path,
      )
      expect([path, route?.permissions, route?.tokenAccess]).toEqual([
        path,
        ['tasks:read'],
        'allow',
      ])
    }
    // RFC-633 §9: the routes of statistic jobs have the same gate.
    for (const [method, path] of [
      ['POST', '/api/observability/jobs'],
      ['GET', '/api/observability/jobs/:id'],
      ['DELETE', '/api/observability/jobs/:id'],
    ] as const) {
      const route = allOperationRoutes().find(
        (candidate) => candidate.method === method && candidate.path === path,
      )
      expect([method, path, route?.permissions, route?.tokenAccess]).toEqual([
        method,
        path,
        ['tasks:read'],
        'allow',
      ])
    }
  })
})

describe('RFC-630 observation routes: what was replaced and what stays', () => {
  test('the ten replaced routes are neither mounted nor declared', async () => {
    const { app, seen } = appFor(admin)
    for (const [template, path] of REPLACED_ROUTES) {
      expect([path, (await app.request(path)).status]).toEqual([path, 404])
      expect([template, lookupRouteMeta('GET', template)]).toEqual([template, undefined])
    }
    expect(seen).toEqual([])
  })

  test('price lines keep their paths: settings write, validated saves, mapped conflicts, the author recorded', async () => {
    const price = {
      model: 'sonnet',
      rates: { input: '3', cacheRead: '0.3', cacheWrite: null, output: '15' },
      effectiveFrom: 0,
      note: '',
      expectedLatestId: null,
    }
    const save = (app: Hono, body: unknown, runtime = 'rt-1') =>
      post(app, `${BASE}/pricing/${runtime}`, body)

    const reader = appFor(member)
    expect((await reader.app.request(`${BASE}/pricing`)).status).toBe(403)
    expect((await save(reader.app, price)).status).toBe(403)
    expect(reader.seen).toEqual([])

    const writer = appFor(admin)
    expect((await writer.app.request(`${BASE}/pricing`)).status).toBe(200)
    const created = await save(writer.app, price)
    expect(created.status).toBe(201)
    expect(writer.seen.at(-1)).toEqual({ method: 'save', args: ['rt-1', price, 'root'] })
    expect((await writer.app.request(`${BASE}/pricing/rt-1/history`)).status).toBe(422)
    expect((await writer.app.request(`${BASE}/pricing/rt-1/history?model=sonnet`)).status).toBe(200)
    expect(writer.seen.at(-1)).toEqual({ method: 'history', args: ['rt-1', 'sonnet'] })

    for (const body of [
      { ...price, rates: { ...price.rates, input: '-1' } },
      { ...price, rates: { ...price.rates, input: '1.1234567' } },
      { ...price, model: '' },
      { ...price, extra: true },
      'not json',
    ]) {
      const response = await save(writer.app, body)
      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ code: 'invalid-price' })
    }

    for (const [code, status] of [
      ['runtime-not-found', 404],
      ['price-conflict', 409],
    ] as const) {
      const failing = appFor(admin, {
        pricing: {
          save: async () => {
            throw new ObservationPriceError(code, code)
          },
        },
      })
      const response = await save(failing.app, price)
      expect(response.status).toBe(status)
      expect(await response.json()).toMatchObject({ code })
    }

    for (const [method, path] of [
      ['GET', '/api/observability/pricing'],
      ['GET', '/api/observability/pricing/:runtimeId/history'],
      ['POST', '/api/observability/pricing/:runtimeId'],
    ] as const) {
      const route = allOperationRoutes().find(
        (candidate) => candidate.method === method && candidate.path === path,
      )
      expect([path, route?.permissions, route?.tokenAccess]).toEqual([
        path,
        ['settings:write'],
        'allow',
      ])
    }
  })

  test('text-theme analyses keep their paths: a GET with a window, a POST answered with 202', async () => {
    const { app, seen } = appFor(member)
    const subject = `${BASE}/process/subjects/workflow/wf-1/insight`
    expect((await app.request(`${subject}?${window}`)).status).toBe(200)
    const accepted = await post(app, subject, { from: DAY, to: 8 * DAY })
    expect(accepted.status).toBe(202)
    expect(await accepted.json()).toEqual({ id: 'a1', status: 'pending' })
    // `-` stands for the units that have no source id.
    const none = `${BASE}/process/subjects/workgroup/${PROCESS_NO_SUBJECT}/insight`
    await app.request(`${none}?${window}`)
    await post(app, none, { from: DAY, to: 8 * DAY })
    expect(seen).toEqual([
      { method: 'view', args: ['workflow', 'wf-1', { from: DAY, to: 8 * DAY }] },
      { method: 'request', args: ['workflow', 'wf-1', { from: DAY, to: 8 * DAY }] },
      { method: 'view', args: ['workgroup', null, { from: DAY, to: 8 * DAY }] },
      { method: 'request', args: ['workgroup', null, { from: DAY, to: 8 * DAY }] },
    ])
  })

  test('an analysis request without a readable window or kind is 422 and queues nothing', async () => {
    const { app, seen } = appFor(member)
    const subject = `${BASE}/process/subjects/workflow/wf-1/insight`
    expect((await app.request(subject)).status).toBe(422)
    expect((await app.request(`${BASE}/process/subjects/agent/a-1/insight?${window}`)).status).toBe(
      422,
    )
    for (const body of ['', 'not json', '{}', JSON.stringify({ from: 5, to: 5 })]) {
      const response = await post(app, subject, body)
      expect([body, response.status]).toEqual([body, 422])
    }
    expect(seen).toEqual([])
  })

  test('the analysis routes need the task read permission and are open to tokens', async () => {
    const { app, seen } = appFor(outsider)
    const subject = `${BASE}/process/subjects/workflow/wf-1/insight`
    expect((await app.request(`${subject}?${window}`)).status).toBe(403)
    expect((await post(app, subject, { from: DAY, to: 8 * DAY })).status).toBe(403)
    expect(seen).toEqual([])
    for (const method of ['GET', 'POST'] as const) {
      const route = allOperationRoutes().find(
        (candidate) =>
          candidate.method === method &&
          candidate.path === '/api/observability/process/subjects/:kind/:subjectId/insight',
      )
      expect([method, route?.permissions, route?.tokenAccess]).toEqual([
        method,
        ['tasks:read'],
        'allow',
      ])
    }
  })
})
