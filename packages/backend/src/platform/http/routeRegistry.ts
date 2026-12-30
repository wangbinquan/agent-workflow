// RFC-247 T1 — the route metadata registry.
//
// WHY THIS EXISTS
//
// Before RFC-247, "which permission does this endpoint need" was spread across
// three unrelated places: middleware mounted by path prefix in the HTTP application,
// `requirePermission(...)` calls inside individual route files, and ad-hoc ACL
// checks inside handlers. Nothing could answer the question for an arbitrary
// route, which had two consequences:
//
//   1. Whole domains shipped with NO coarse gate at all (workgroups, reviews,
//      clarify, and the PUT/DELETE half of scheduled-tasks) — a narrowed token
//      could not be narrowed away from them because there was no point to
//      strip. Recorded at docs/audit-backlog.md:60.
//   2. An accurate, non-drifting API document was impossible to produce, and
//      "the security doc is subtly wrong" is the worst kind of wrong.
//
// So: every route declares its own metadata, the framework derives the gate
// from that declaration, and a startup self-check refuses to boot when the
// declaration set and the mounted route set disagree — in EITHER direction.
// The whole legacy layer that used to hold those three mechanisms
// (`backend/src/auth/permissions.ts`: `requirePermission` / `requireAdmin` /
// `requireResourceAdmin` / `ensurePermission` / `resourcePermissionGate` /
// `verbForRoute`) is DELETED, so there is exactly one route gate to reason
// about. `tests/route-gate-single-source.test.ts` keeps it that way.
//
// The reverse direction matters as much as the forward one: a permission point
// that no route references still shows up on the account page's token matrix,
// where it tells the user that ticking it grants a capability. That is the
// authorization UI lying to its user, and it is much harder to notice than a
// missing gate. Two such points were found while writing this RFC (`repos:update`
// and `skills:execute`, both produced by "every resource gets four verbs"
// symmetry rather than by any real route) and deliberately never created.

import type { Handler, Hono, MiddlewareHandler } from 'hono'
import type { BlankEnv } from 'hono/types'
import {
  ROUTE_BACKED_POINTS,
  ExecutionGroupSchema,
  type ExecutionGroup,
  type Permission,
  type ProcessOperationAction,
  type ProcessOperationSubjectKind,
} from '@agent-workflow/shared'
import type { EndpointContract } from '@agent-workflow/shared/api/endpoint'
import { assertExecutionAvailable } from '@/platform/http/executionAvailability'
import { createLogger } from '@/platform/logging/logger'
import { refuseNulInAddress, refuseNulInBody, type NulTextException } from './nulText'
import { requestTransportOf, tryRequestPrincipalOf } from './requestPrincipal'
import {
  declareHttpOperation,
  registerHttpOperationProjection,
} from '@/platform/operations/catalog'
import type { HttpOperationRef } from '@/platform/operations/contracts'
import {
  registerBoundOperationHandler,
  registerBoundOperationMiddleware,
} from '@/platform/operations/boundOperationInvoker'
import { ForbiddenError, UnauthorizedError } from '@/platform/errors/domainErrors'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/**
 * Whether a Personal Access Token may reach this route at all.
 *
 * `'never'` is a gate INDEPENDENT of permission points, and it exists because
 * two RFC-247 decisions cannot be expressed as points:
 *
 *   D6 — a token must not be able to mint another token. Everything under
 *        `/api/auth/*` is therefore closed to tokens outright; no combination
 *        of matrix ticks reopens it.
 *   D5 — a token must never change owner / grants / visibility. That invariant
 *        has FOUR distinct URL shapes, not one, and the RFC's first draft only
 *        listed the obvious one:
 *          · `PUT /api/{res}/:id/acl`            (the six ACL'd resources)
 *          · `PUT /api/tasks/:id/members`        (tasks carry their own ACL:
 *            `modules/collaboration/application/taskMembership.ts` accepts `{ownerUserId, members}` — RFC-324
 *            put a grade on each member (`collaborator` / `observer`) — and task
 *            membership IS the review/clarify answering boundary — and the
 *            grant survives revoking the token that made it)
 *          · `PUT /api/workgroup-tasks/:taskId/config` (its `addMembers` writes
 *            `task_collaborators` rows, and it kicks the engine besides)
 */
export type TokenAccess = 'allow' | 'never'

/**
 * RFC-616 §5.4 — declares that a successful call of this route is something a
 * person did and that process metrics should know about it. Declaring it is
 * all a route does: the registry records who did it and when, for HTTP and for
 * bound (MCP) invocations alike, and the handler contains no bookkeeping.
 *
 * Only what the ledgers do not already hold is declared (opening a review,
 * retrying a node, resuming a case, …). A decision or a submitted answer has
 * its author and time in the gate's own ledger and is not declared here.
 */
export interface RouteObservation {
  readonly action: ProcessOperationAction
  /** What the operation was done to, and the path parameter that carries its id. */
  readonly subject: { readonly kind: ProcessOperationSubjectKind; readonly param: string }
  /**
   * `session`: repeats by the same person on the same subject within 30 minutes
   * are one record (a page that polls). `each`: every call is a record.
   */
  readonly mode: 'session' | 'each'
}

/** One recorded operation, as handed to the sink. */
export interface RouteOperationRecord {
  readonly action: ProcessOperationAction
  readonly subjectKind: ProcessOperationSubjectKind
  readonly subjectId: string
  readonly mode: 'session' | 'each'
  readonly actorUserId: string
  readonly transport: 'http' | 'mcp'
  readonly at: number
}

/** Where recorded operations go. Bound per app by the composition root. */
export interface RouteOperationSink {
  record(operation: RouteOperationRecord): Promise<void>
}

// The sink rides on the app it serves, like the execution status reader: there is no process-level table.
const ROUTE_OPERATION_SINK = Symbol('route-operation-sink')

function routeOperationSinkOf(app: object): RouteOperationSink | undefined {
  return Object.hasOwn(app, ROUTE_OPERATION_SINK)
    ? (app as { readonly [ROUTE_OPERATION_SINK]: RouteOperationSink })[ROUTE_OPERATION_SINK]
    : undefined
}

/** Bind the sink before routes are mounted. An app without one (tests, tools) records nothing. */
export function attachRouteOperationSink(app: object, sink: RouteOperationSink): void {
  if (routeOperationSinkOf(app) !== undefined) throw new Error('route-operation-sink-already-bound')
  Object.defineProperty(app, ROUTE_OPERATION_SINK, { value: sink })
}

const operationLog = createLogger('route-operations')

export interface RouteMeta<P extends string = string> {
  readonly method: HttpMethod
  /** Hono path template, byte-identical to the string passed at registration. */
  readonly path: P
  /** RFC-370 v2 H7: a route that starts execution names its group and is
   * refused (503) while this instance is not active. Resource reads, edits and
   * cancellations have no group and keep working on a standby instance. */
  readonly executionGroup?: ExecutionGroup
  /**
   * Points required to pass. The array is an **AND** — every entry must be held.
   *
   * AND (rather than "the one point for this resource") is required by the
   * cross-domain side-effect family: routes whose real effect lands in a
   * different domain than their URL implies. Five are known:
   *
   *   · `POST /api/scheduled-tasks`                        arms a future launch
   *   · `POST /api/workgroup-tasks/:id/dw-save-as-workflow` creates a workflow
   *   · `POST /api/fusions`                                 runs an agent
   *   · `POST /api/fusions/:id/approve`                     rewrites a skill
   *   · `POST /api/memory-distill-jobs/:id/retry`           spawns an LLM run
   *
   * Each is gated on BOTH its surface domain and the domain it actually
   * touches, so a token holding only the former cannot use the latter through
   * the back door.
   *
   * An empty array is legal ONLY together with `publicReason`.
   */
  readonly permissions: ReadonlyArray<Permission>
  /** Required when `permissions` is empty: why this route needs no point. */
  readonly publicReason?: string
  readonly tokenAccess: TokenAccess
  /** One-line English summary; feeds the generated API documentation. */
  readonly summary: string
  /** RFC-616: a successful call is a human operation process metrics record. */
  readonly observe?: RouteObservation
  /**
   * RFC-670: the operation this route terminates, named by its owner. Registration
   * declares it before projecting the route, so an id a tool binds is declared by the route that
   * serves it, whatever loads first. Its method and path must be this route's (`NoInfer`: the path
   * is inferred from `path` alone, so a ref with another path does not compile). A route no tool
   * binds leaves it out and keeps the derived `http.*` id.
   */
  readonly operation?: HttpOperationRef<NoInfer<P>>
  /**
   * RFC-743: the shared contract this route answers. Only `endpointRoute.ts` writes it (`registerEndpointRoute`): the types
   * of the handler come from the contract there, and a route that names one any other way is checked by nothing.
   */
  readonly contract?: EndpointContract
  /** RFC-746: every route refuses a NUL character in what it is sent; this one takes it here, for this reason. */
  readonly acceptsNul?: NulTextException
  /** RFC-746: form parts that hold JSON. A page may send one as a file, and it is checked all the same. */
  readonly jsonFormParts?: readonly string[]
}

const REGISTRY = new Map<string, RouteMeta>()

function key(method: string, path: string): string {
  return `${method} ${path}`
}

/** Everything registered so far. The doc generator and the self-check read this. */
export function allRouteMeta(): ReadonlyArray<RouteMeta> {
  return [...REGISTRY.values()]
}

export class RouteMetaError extends Error {}

// Compared field by field: every `createApp` builds fresh declaration objects, so two identical
// declarations are never the same reference.
function sameObservation(
  a: RouteObservation | undefined,
  b: RouteObservation | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return (
    a.action === b.action &&
    a.mode === b.mode &&
    a.subject.kind === b.subject.kind &&
    a.subject.param === b.subject.param
  )
}

function sameOperation(a: HttpOperationRef | undefined, b: HttpOperationRef | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.id === b.id && a.method === b.method && a.path === b.path
}

function sameNulCheck(a: RouteMeta, b: RouteMeta): boolean {
  const declared = ({ acceptsNul, jsonFormParts }: RouteMeta) =>
    JSON.stringify([acceptsNul?.fields, acceptsNul?.reason, jsonFormParts])
  return declared(a) === declared(b)
}

/** Two declarations describe the same contract. */
function sameMeta(a: RouteMeta, b: RouteMeta): boolean {
  return (
    a.tokenAccess === b.tokenAccess &&
    a.publicReason === b.publicReason &&
    a.summary === b.summary &&
    a.executionGroup === b.executionGroup &&
    sameObservation(a.observe, b.observe) &&
    sameOperation(a.operation, b.operation) &&
    // One contract is one exported value, so it is compared by reference.
    a.contract === b.contract &&
    sameNulCheck(a, b) &&
    a.permissions.length === b.permissions.length &&
    a.permissions.every((p, i) => p === b.permissions[i])
  )
}

function validate(meta: RouteMeta): void {
  if (
    meta.executionGroup !== undefined &&
    !ExecutionGroupSchema.safeParse(meta.executionGroup).success
  )
    throw new RouteMetaError(`${key(meta.method, meta.path)}: unknown execution group`)
  if (meta.permissions.length === 0 && meta.publicReason === undefined) {
    throw new RouteMetaError(
      `${key(meta.method, meta.path)}: permissions is empty — declare publicReason explaining why this route needs no permission point`,
    )
  }
  if (meta.permissions.length > 0 && meta.publicReason !== undefined) {
    throw new RouteMetaError(
      `${key(meta.method, meta.path)}: publicReason is only for routes with no permission point`,
    )
  }
  if (meta.summary.trim() === '') {
    throw new RouteMetaError(
      `${key(meta.method, meta.path)}: summary is required (it is published)`,
    )
  }
  if (
    meta.observe !== undefined &&
    !meta.path.split('/').includes(`:${meta.observe.subject.param}`)
  ) {
    throw new RouteMetaError(
      `${key(meta.method, meta.path)}: observe.subject.param '${meta.observe.subject.param}' is not a parameter of the path`,
    )
  }
  if (
    meta.operation !== undefined &&
    (meta.operation.method !== meta.method || meta.operation.path !== meta.path)
  ) {
    throw new RouteMetaError(
      `${key(meta.method, meta.path)}: operation ${meta.operation.id} names ${key(meta.operation.method, meta.operation.path)}`,
    )
  }
  if (
    meta.contract !== undefined &&
    (meta.contract.method !== meta.method || meta.contract.path !== meta.path)
  ) {
    throw new RouteMetaError(
      `${key(meta.method, meta.path)}: its contract is the one of ${key(meta.contract.method, meta.contract.path)}`,
    )
  }
  if (
    meta.acceptsNul !== undefined &&
    (meta.acceptsNul.reason.trim() === '' || meta.acceptsNul.fields.length === 0)
  ) {
    throw new RouteMetaError(
      `${key(meta.method, meta.path)}: acceptsNul needs the fields it is about and a reason`,
    )
  }
}

/**
 * The gate derived from a declaration. Ordering is deliberate and load-bearing:
 *
 *   1. `tokenAccess: 'never'`  — refuse before any permission maths, so a token
 *      can never reach an auth/ACL surface no matter how its matrix is filled.
 *   2. permission points        — every entry of the AND.
 *
 * Both run BEFORE the handler, so the refusal is free of side effects.
 */
export function routeMetaGate(meta: RouteMeta): MiddlewareHandler {
  return async (c, next) => {
    // A route declared with `publicReason` answers BEFORE any identity exists —
    // the login flow and the bootstrap gate are in multiAuth's
    // PUBLIC_PATH_PREFIXES, so no actor is on the context at all. Demanding one
    // here would turn every public route into a 401 and make logging in
    // impossible. Use the optional lookup and let the declaration decide:
    // no points declared ⇒ no identity needed.
    const actor = tryRequestPrincipalOf(c)
    if (actor === null) {
      if (meta.permissions.length === 0) {
        await next()
        return
      }
      throw new UnauthorizedError()
    }
    if (meta.tokenAccess === 'never' && actor.source === 'pat') {
      throw new ForbiddenError(
        'token-forbidden-route',
        'personal access tokens cannot reach this endpoint',
        { route: key(meta.method, meta.path) },
      )
    }
    // RFC-247 D2 — the purpose gate. A token issued for MCP use only must not
    // become a general REST credential just because it authenticates.
    //
    // Ordered AFTER the `never` check on purpose: an `mcp_only` token hitting
    // `/api/auth/me` should be told it cannot reach that endpoint AT ALL rather
    // than that it is the wrong kind of token — the permanent reason wins, and
    // the answer stays stable if the same matrix is later reissued as
    // `general`. A bound MCP invocation reuses the route-owned handler chain,
    // so its explicit transport marker bypasses only this REST-purpose check.
    if (actor.source === 'pat' && actor.purpose === 'mcp_only' && requestTransportOf(c) !== 'mcp') {
      throw new ForbiddenError(
        'token-mcp-only',
        'this token was issued for MCP use only and cannot call the REST API',
        { route: key(meta.method, meta.path) },
      )
    }
    for (const perm of meta.permissions) {
      if (!actor.permissions.has(perm)) {
        throw new ForbiddenError('forbidden', `missing permission: ${perm}`, {
          requiredPermission: perm,
        })
      }
    }
    await next()
  }
}

/**
 * Register a route together with its metadata and mount the derived gate.
 *
 * Replaces the "register the handler here, mount its middleware over there"
 * pair, so a route physically cannot exist without a declaration — which is what
 * makes the forward self-check meaningful rather than aspirational.
 */
export function registerRoute<P extends string>(
  app: Hono,
  meta: RouteMeta<P>,
  // Generic over the path literal so Hono's `c.req.param('id')` inference
  // survives the indirection — without it every migrated handler would see
  // `string | undefined` and the migration would trade a real type guarantee
  // for the registry's bookkeeping.
  ...handlers: Array<Handler<BlankEnv, P>>
): void {
  validate(meta)
  const k = key(meta.method, meta.path)
  const existing = REGISTRY.get(k)
  if (existing !== undefined && !sameMeta(existing, meta)) {
    throw new RouteMetaError(
      `${k}: already declared with DIFFERENT metadata — a route has exactly one authorization contract`,
    )
  }
  // Re-declaring the same contract is a no-op rather than an error: the registry
  // describes the CODEBASE's route inventory, which is static, while `createApp`
  // is legitimately called many times in one process (every backend test that
  // builds a fresh app). Throwing on the second identical declaration would make
  // the registry unusable in exactly the place its guarantees matter most.
  // A CONFLICTING re-declaration is still an error — that is the real mistake
  // this check exists to catch.
  // RFC-670: an owner-named operation is declared before the projection, as
  // `registerOperationRoute` does for descriptors; an identical earlier
  // declaration (the MCP binding table, another app) is a no-op.
  if (meta.operation !== undefined) {
    declareHttpOperation({
      id: meta.operation.id,
      method: meta.method,
      path: meta.path,
      implementation: 'route',
    })
  }
  REGISTRY.set(k, meta)
  const operation = registerHttpOperationProjection(meta)
  const authorize = routeMetaGate(meta)
  const admit: MiddlewareHandler = (c, next) =>
    authorize(c, async () => {
      assertExecutionAvailable(app, meta.executionGroup)
      await next()
    })
  const gate = meta.observe === undefined ? admit : observed(app, meta.observe, admit)
  const chain = withNulCheck(meta, handlers)
  registerBoundOperationHandler({
    app,
    operationId: operation.operationId,
    method: meta.method,
    path: meta.path,
    gate,
    handlers: chain,
  })
  // `app.on(method, path, ...)` rather than `app.get`/`app.post`/… : the latter
  // are generic over a literal path type, which a runtime `meta.path` cannot
  // satisfy. `on` takes the method as data, which is exactly what a registry
  // needs — and it keeps this switch-free, so a future HttpMethod addition
  // cannot silently fall through.
  app.on(meta.method, meta.path, gate, ...chain)
}

/**
 * RFC-746 — the address is looked at before the route's own middleware, which may already look something up by it;
 * the body after that middleware, so that a size limit answers first, and right before the handler.
 */
function withNulCheck<P extends string>(
  meta: RouteMeta<P>,
  handlers: ReadonlyArray<Handler<BlankEnv, P>>,
): Array<Handler<BlankEnv, P>> {
  const accepts = meta.acceptsNul?.fields ?? []
  if (accepts === 'everything') return [...handlers]
  return [
    async (c, next) => {
      refuseNulInAddress(c)
      await next()
    },
    ...handlers.slice(0, -1),
    ...(meta.method === 'GET'
      ? []
      : [refuseNulInBody({ accepts, jsonParts: meta.jsonFormParts ?? [] })]),
    ...handlers.slice(-1),
  ]
}

/**
 * RFC-616 §5.4 — wrap a route's gate so a successful call is recorded.
 *
 * The wrapper sits where the HTTP router and the bound (MCP) invoker both
 * enter, so one declaration covers both transports. A failed call is never
 * recorded, on either transport: over HTTP Hono turns a thrown error into a
 * response before control returns here (`c.error` is set, the status is ≥ 400);
 * a bound invocation lets the error propagate past this frame.
 *
 * Recording is strictly an afterthought of the operation: it runs after the
 * handler has produced its response and its failure is logged and dropped.
 */
function observed(
  app: object,
  observation: RouteObservation,
  admit: MiddlewareHandler,
): MiddlewareHandler {
  return async (c, next) => {
    const sink = routeOperationSinkOf(app)
    if (sink === undefined) return admit(c, next)
    await admit(c, next)
    if (c.error !== undefined || c.res.status >= 400) return
    const actor = tryRequestPrincipalOf(c)
    // The daemon's own calls are not a person's.
    if (actor === null || actor.source === 'daemon') return
    const subjectId = c.req.param(observation.subject.param)
    if (subjectId === undefined || subjectId === '') return
    try {
      await sink.record({
        action: observation.action,
        subjectKind: observation.subject.kind,
        subjectId,
        mode: observation.mode,
        actorUserId: actor.user.id,
        transport: requestTransportOf(c),
        at: Date.now(),
      })
    } catch (error) {
      operationLog.warn('route operation not recorded', {
        action: observation.action,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

export interface RouteMiddlewareOptions {
  /**
   * RFC-721 (RFC-294 W9-C2 step 1): a middleware mounted on an exact `/api/` path is not an endpoint, but the startup
   * coverage check cannot tell it from an `app.all` endpoint by its shape (`isUndeclaredApiAllMount`). Its owner declares
   * it here with the reason; the declaration lives with the application's middleware table and the composition root
   * hands it to `assertRouteMetaCoverage`. An undeclared one still fails the boot.
   */
  readonly exactPathReason?: string
}

/**
 * Register non-transport route middleware on both the HTTP router and the
 * direct operation handler table. This preserves route-owned visibility or
 * projection behaviour when MCP invokes the same operation without routing.
 */
export function registerRouteMiddleware<P extends string>(
  app: Hono,
  path: P,
  handler: MiddlewareHandler<BlankEnv, P>,
  options: RouteMiddlewareOptions = {},
): void {
  const reason = options.exactPathReason
  if (reason !== undefined && (reason.trim() === '' || !isUndeclaredApiAllMount(path)))
    throw new RouteMetaError(
      `${path}: an exact-path middleware declaration needs a reason and an exact /api/ path`,
    )
  // It runs before the route itself is reached, so an address no route would take is refused here already: otherwise
  // the answer would depend on what this middleware makes of it for the caller.
  const checked: MiddlewareHandler<BlankEnv, P> = async (c, next) => {
    refuseNulInAddress(c)
    return handler(c, next)
  }
  registerBoundOperationMiddleware({
    app,
    path,
    handler: checked,
    ...(reason === undefined ? {} : { exactPathReason: reason }),
  })
  app.use(path, checked)
}

export interface RouteMetaRegistrySnapshot {
  readonly entries: ReadonlyArray<readonly [string, RouteMeta]>
}

/**
 * RFC-696 T2c: Test-only snapshot of the process-global route metadata registry.
 * Paired with `restoreRouteMetaRegistryForTests` (and `OperationCatalog`'s snapshot hooks)
 * so route-registry tests can run inside shared backend batches without leaking state.
 */
export function captureRouteMetaRegistryForTests(): RouteMetaRegistrySnapshot {
  return { entries: [...REGISTRY.entries()] }
}

/** RFC-696 T2c: Test-only restoration of a snapshot captured by `captureRouteMetaRegistryForTests`. */
export function restoreRouteMetaRegistryForTests(snapshot: RouteMetaRegistrySnapshot): void {
  REGISTRY.clear()
  for (const [k, meta] of snapshot.entries) {
    REGISTRY.set(k, meta)
  }
}

// -----------------------------------------------------------------------------
// RFC-247 T4 — startup exhaustiveness self-check, in BOTH directions.
//
// Forward: a route with no declaration would run ungated. That is the failure
// this whole layer exists to make impossible, so it must be impossible to ship,
// not merely discouraged.
//
// Reverse: a permission point that no route references still appears on the
// account page's token matrix, where it tells the user that ticking it grants
// a capability. The authorization UI lying to its user is harder to notice than
// a missing gate and just as wrong. Four such points were caught while writing
// this RFC — `repos:update`, `skills:execute`, `agents:execute`,
// `workgroups:execute` — every one of them produced by the symmetric intuition
// "each resource gets each verb" rather than by any real route.
//
// Range points are exempt from the reverse check because handlers consume them
// directly through `actor.permissions.has(...)` and they never appear in a
// declaration; `RANGE_POINTS` carries the file:line of each consumer so that
// exemption cannot quietly become a dumping ground.
// -----------------------------------------------------------------------------

export interface RouteMetaCoverage {
  /** Mounted on the app but carrying no declaration. */
  readonly undeclaredRoutes: ReadonlyArray<string>
  /** Declared in the catalog but referenced by no declaration. */
  readonly unroutedPoints: ReadonlyArray<Permission>
}

/**
 * Compare the declaration set against the app's mounted routes and the
 * permission catalog. Pure — callers decide what to do with the result.
 *
 * RFC-721: `declaredMiddleware` are the exact-path middleware mounts their owners declared
 * (`registerRouteMiddleware(…, { exactPathReason })`); their `ALL` mount passes, nothing else at that path does.
 */
export function routeMetaCoverage(
  mountedRoutes: ReadonlyArray<{ method: string; path: string }>,
  declaredMiddleware: ReadonlyArray<{ readonly path: string }> = [],
): RouteMetaCoverage {
  const declared = new Set(allRouteMeta().map((m) => key(m.method, m.path)))
  const declaredMiddlewarePaths = new Set(declaredMiddleware.map((mount) => mount.path))
  const undeclaredRoutes = mountedRoutes
    // Hono reports `app.use(...)` middleware in the same table as endpoints,
    // with method 'ALL'. Middleware is not an endpoint and has no permission
    // contract of its own — the request logger, multiAuth, and the task
    // visibility filter all land here. Filtering on the METHOD is a structural
    // distinction; adding each of them to EXEMPT_MOUNTS by path would be a
    // hand-maintained list that silently grows into a hole.
    //
    // ⚠️ RFC-317 T53（findings TP-02）—— 但**「method 是 ALL」不等于「不是端点」**。
    // `platform/mcp/server.ts`（RFC-644 前在 `mcp/`）的 `app.all('/api/mcp', handler)` 就是一个真正处理请求的端点，
    // 作者当时也知道，所以又把它塞进了 EXEMPT_MOUNTS 兜一道。换句话说：任何未来的
    // `app.all('/api/x', handler)` 都会**无声地绕过声明检查**，`assertRouteMetaCoverage`
    // 不会拒绝启动——而这条自检存在的全部意义就是「未声明的路由会 UNGATED 运行」。
    //
    // 现在按**路径**而不是按动词区分：`/api/` 前缀下的 ALL 挂载必须显式入
    // EXEMPT_MOUNTS；`/api/` 之外的中间件（日志、鉴权、SPA fallback）仍按动词放行。
    // 中间件与端点的真实区别是「挂在哪」，不是「用什么动词挂」。
    .filter((r) => r.method.toUpperCase() !== 'ALL' || isUndeclaredApiAllMount(r.path))
    .filter((r) => r.method.toUpperCase() !== 'ALL' || !declaredMiddlewarePaths.has(r.path))
    .filter((r) => !EXEMPT_MOUNTS.has(r.path))
    .filter((r) => !declared.has(key(r.method.toUpperCase(), r.path)))
    .map((r) => `${r.method.toUpperCase()} ${r.path}`)
    .sort()

  const referenced = new Set<string>()
  for (const m of allRouteMeta()) for (const p of m.permissions) referenced.add(p)
  const unroutedPoints = ROUTE_BACKED_POINTS.filter((p) => !referenced.has(p))
    .slice()
    .sort()

  return { undeclaredRoutes, unroutedPoints }
}

/**
 * `/api/` 前缀判定——ALL 挂载是否落在 API 面上。
 *
 * 通配中间件（`/api/tasks/*` 这类）也算：它们如果真的处理请求，同样该有声明；
 * 不处理请求的那些进 EXEMPT_MOUNTS，各带一条可审的理由。
 */
function isApiPath(path: string): boolean {
  return path.startsWith('/api/') || path === '/api'
}

/**
 * 一条 method='ALL' 的挂载是否**需要**声明。
 *
 * 判据换成了「挂在哪」而不是「用什么动词挂」：
 *   · 不在 `/api/` 下 —— 请求日志、鉴权、SPA fallback，一律不是端点；
 *   · 在 `/api/` 下但路径以 `*` 收尾 —— **通配中间件**（`/api/*` 的 multiAuth、
 *     `/api/tasks/:id/*` 的任务可见性过滤）。通配段本身就是「我拦一片，不是我处理某个
 *     资源」的结构性表达；
 *   · 在 `/api/` 下且是**精确路径** —— 必须要么有声明、要么显式入 EXEMPT_MOUNTS，
 *     要么（RFC-721）是 owner 经 `registerRouteMiddleware(…, { exactPathReason })` 声明的中间件挂载。
 *     `app.all('/api/mcp', handler)` 正是这一类：它是真正处理请求的端点，
 *     此前只因为「动词是 ALL」就被整条判据放过了。
 */
function isUndeclaredApiAllMount(path: string): boolean {
  return isApiPath(path) && !path.endsWith('*')
}

/**
 * Mounted paths that are deliberately not API endpoints and therefore carry no
 * declaration. Kept explicit and tiny — every entry is a hole in the forward
 * check, so each needs a reason a reader can audit. Only the platform's own
 * mounts are listed (RFC-721): a module's exact-path middleware is declared by
 * its owner (`registerRouteMiddleware(…, { exactPathReason })`).
 *
 * RFC-317 T53（findings TP-02）—— 导出并被测试冻结：这份名单每涨一条都是一个洞，
 * 涨它必须是一次**有署名的编辑**，而不是某人顺手加一行。
 */
export const EXEMPT_MOUNTS = new Set<string>([
  // The embedded SPA fallback: serves index.html for client-side routes. It is
  // not an API surface and explicitly 404s anything under /api/ or /ws/.
  '*',
  // RFC-247 §4.1 — the MCP transport. It carries no permission point because it
  // is not an endpoint with a capability: it is a pipe, and authorization
  // happens per TOOL against the same declarations `tools/list` filters on.
  // Its own gates (PAT-only, surface switch) run before any tool does.
  //
  // Listed explicitly even though `app.all` mounts register as method ALL and
  // are already skipped above. Relying on that would make the exemption an
  // accident of how the route happens to be mounted rather than a decision.
  '/api/mcp',
])

/** Throw when either direction of the coverage check fails. */
export function assertRouteMetaCoverage(
  mountedRoutes: ReadonlyArray<{ method: string; path: string }>,
  declaredMiddleware: ReadonlyArray<{ readonly path: string }> = [],
): void {
  const { undeclaredRoutes, unroutedPoints } = routeMetaCoverage(mountedRoutes, declaredMiddleware)
  const problems: string[] = []
  if (undeclaredRoutes.length > 0) {
    problems.push(
      `${undeclaredRoutes.length} route(s) mounted without a RouteMeta declaration — they would run UNGATED:\n` +
        undeclaredRoutes.map((r) => `    ${r}`).join('\n') +
        '\n  Register them with registerRoute(), declare an exact-path middleware mount with registerRouteMiddleware(…, { exactPathReason }), or add a reasoned entry to EXEMPT_MOUNTS.',
    )
  }
  if (unroutedPoints.length > 0) {
    problems.push(
      `${unroutedPoints.length} permission point(s) reference no route — they would appear on the token matrix advertising a capability that maps to no endpoint:\n` +
        unroutedPoints.map((p) => `    ${p}`).join('\n') +
        '\n  Delete them, or declare the route that uses them.',
    )
  }
  if (problems.length > 0) {
    throw new RouteMetaError(`RFC-247 route metadata coverage failed.\n  ${problems.join('\n  ')}`)
  }
}
