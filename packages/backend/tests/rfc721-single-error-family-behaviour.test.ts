// RFC-721 (RFC-294 W9-C2 step 1) — one error family: identity-access's `UserAccessError` becomes a `DomainError`, the
// shared state machine's transition refusal is translated by task-execution, and `platform/http` / `platform/errors`
// lose their account, task, node-run and skill special cases. Written first and run green on HEAD d3a145d73 (both
// engines) before the change; the cases marked “changed (design §1)” pin the value after it.
//
// Why this exists: the error handler, the operation pipeline and every place that classifies by `instanceof DomainError`
// answered account errors and transition refusals through duck-typed branches. Removing those branches must not move a
// status, a body, an MCP tool answer or a CLI line (AC-1), and the only visible change is the one design §1 lists: off
// the HTTP path an account error is recorded with its own code instead of the generic one (AC-5, RFC-294 design §4.4 F7).
//
// ① rendering: every category, every subclass, account errors of each kind (with and without details), forged look-alikes,
//    Drizzle-wrapped errors and unknown errors answer the same status and body on REST and on the in-process handler
//    chain MCP tools use;
// ② the operation pipeline admits each error by the same public code (a transition refusal: changed, design §1);
// ③ a transition refusal raised through both real call sites of the shared state machine (both engines) renders 422 with
//    the same body, and leaves the row untouched;
// ④ real routes (both engines): account errors of each kind (REST), the same over MCP where a tool exists (`launch_task`),
//    the five multipart launch errors, the task visibility middleware (REST and MCP `get_task`), the CLI user command;
// ⑤ the route coverage check still refuses an undeclared exact `/api/` ALL mount (its hint now names the owner
//    declaration: changed, design §1);
// ⑥ off the HTTP path: the launch guard's failure code for an account error (changed, design §1).
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { Hono as HonoApp } from 'hono'
import { DrizzleQueryError } from 'drizzle-orm'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { z } from 'zod'
import { APP_ERROR_CATEGORIES, type AppErrorCategory } from '@/platform/errors/errorCategory'
import {
  ConflictError,
  DomainError,
  ForbiddenError,
  GoneError,
  NotFoundError,
  staleConflictError,
  UnauthorizedError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import { SkillQuarantinedError } from '@/modules/resource-catalog/domain/skillQuarantinedError'
import { errorHandler } from '@/platform/http/errorResponse'
import { HTTP_STATUS_BY_CATEGORY } from '@/platform/http/errorStatus'
import { assertRouteMetaCoverage, RouteMetaError } from '@/platform/http/routeRegistry'
import { lookupDeclaredHttpOperation } from '@/platform/operations/catalog'
import { createBoundOperationInvoker } from '@/platform/operations/boundOperationInvoker'
import { defineQueryOperation } from '@/platform/operations/definitions'
import { invokeOperation, OperationContractViolation } from '@/platform/operations/invoke'
import { CrewStationApiError } from '@/platform/crewstation/platformApi'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { ConcurrentNodeRunTransition } from '@/modules/task-execution/domain/concurrentNodeRunTransition'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { UserAccessError } from '@/modules/identity-access/domain/userAccessError'
import { launchTask } from '@/modules/task-execution/application/launch/launchTask'
import { transitionNodeRunStatusTx } from '@/modules/task-execution/infrastructure/nodeRunLifecycleTransition'
import { DrizzleNodeRunLifecyclePersistence } from '@/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import { runUserCommand } from '../src/cli/userBootstrap'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import {
  composeIdentityAccess,
  createAuthRuntimeFor,
  hashPassword,
} from '@/modules/identity-access/composition'
import { composeIdentityUserOperations } from '@/modules/identity-access/composition/userOperations'
import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createPat } from './helpers/auth/patStore'
import { createSession } from './helpers/auth/sessionStore'
import { describeEachProvider } from './helpers/eachProvider'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { nodeRunFixture, patchAgentFixture, taskFixture, workflowFixture } from './helpers/model'
import { createAgent } from './helpers/model/resourceWrites'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'
import { createUser } from './helpers/userFixture'

// ---------------------------------------------------------------------------------------------------------------------
// ① rendering

interface Rendered {
  readonly status: number
  readonly body: unknown
}

async function renderRest(error: unknown): Promise<Rendered> {
  const app = new Hono()
  app.get('/', () => {
    throw error
  })
  app.onError(errorHandler)
  const response = await app.request('/')
  return { status: response.status, body: await response.json() }
}

const INTERNAL = { ok: false, code: 'internal-error', message: 'internal server error' } as const

/** [label, error, HEAD status, HEAD body] — every value below is what HEAD d3a145d73 answered. */
function renderingCases(): Array<readonly [string, () => unknown, number, unknown]> {
  const cases: Array<readonly [string, () => unknown, number, unknown]> = []
  for (const category of APP_ERROR_CATEGORIES) {
    cases.push([
      `DomainError ${category}`,
      () => new DomainError(`c-${category}`, `m ${category}`, category),
      HTTP_STATUS_BY_CATEGORY[category],
      { ok: false, code: `c-${category}`, message: `m ${category}` },
    ])
    cases.push([
      `DomainError ${category} with details`,
      () => new DomainError(`c-${category}`, `m ${category}`, category, { at: category }),
      HTTP_STATUS_BY_CATEGORY[category],
      { ok: false, code: `c-${category}`, message: `m ${category}`, details: { at: category } },
    ])
  }
  cases.push(
    [
      'NotFoundError',
      () => new NotFoundError('n', 'm', { d: 1 }),
      404,
      { ok: false, code: 'n', message: 'm', details: { d: 1 } },
    ],
    [
      'ValidationError',
      () => new ValidationError('v', 'm'),
      422,
      { ok: false, code: 'v', message: 'm' },
    ],
    [
      'ConflictError',
      () => new ConflictError('c', 'm', [1]),
      409,
      { ok: false, code: 'c', message: 'm', details: [1] },
    ],
    [
      'UnauthorizedError default',
      () => new UnauthorizedError(),
      401,
      { ok: false, code: 'unauthorized', message: 'missing or invalid token' },
    ],
    [
      'ForbiddenError default',
      () => new ForbiddenError(),
      403,
      { ok: false, code: 'forbidden', message: 'forbidden' },
    ],
    [
      'ForbiddenError coded',
      () => new ForbiddenError('not-reviewer', 'no', { requiredPermission: 'x' }),
      403,
      { ok: false, code: 'not-reviewer', message: 'no', details: { requiredPermission: 'x' } },
    ],
    ['GoneError', () => new GoneError('g', 'm'), 410, { ok: false, code: 'g', message: 'm' }],
    [
      'SkillQuarantinedError',
      () => new SkillQuarantinedError('s1', { skillId: 'k' }),
      409,
      {
        ok: false,
        code: 'skill-quarantined',
        message:
          "skill 's1' is not available this boot (snapshot unverified or quarantined); it cannot be injected",
        details: { skillId: 'k' },
      },
    ],
    [
      'ConcurrentNodeRunTransition',
      () => new ConcurrentNodeRunTransition('nr', 'pending', 'mark-running'),
      409,
      {
        ok: false,
        code: 'concurrent-node-run-transition',
        message:
          "node_run nr status changed concurrently (expected 'pending', event 'mark-running')",
      },
    ],
  )
  for (const resource of [
    'agent',
    'memory',
    'skill',
    'mcp',
    'plugin',
    'workflow',
    'workgroup',
    'repo_group',
  ] as const)
    cases.push([
      `staleConflictError ${resource}`,
      () => staleConflictError(resource, `${resource} changed`, { expectedRevision: 1 }),
      409,
      {
        ok: false,
        code: 'resource-operation-stale',
        message: `${resource} changed`,
        details: { resource, expectedRevision: 1 },
      },
    ])
  const KINDS = [
    ['validation', 422],
    ['conflict', 409],
    ['forbidden', 403],
    ['not-found', 404],
  ] as const
  for (const [kind, status] of KINDS) {
    cases.push([
      `UserAccessError ${kind}`,
      () => new UserAccessError(kind, `u-${kind}`, `account ${kind}`),
      status,
      { ok: false, code: `u-${kind}`, message: `account ${kind}` },
    ])
    cases.push([
      `UserAccessError ${kind} with details`,
      () => new UserAccessError(kind, `u-${kind}`, `account ${kind}`, { field: 'email' }),
      status,
      { ok: false, code: `u-${kind}`, message: `account ${kind}`, details: { field: 'email' } },
    ])
    cases.push([
      `Drizzle-wrapped UserAccessError ${kind}`,
      () =>
        new DrizzleQueryError(
          'select 2',
          [],
          new DrizzleQueryError('select 1', [], new UserAccessError(kind, `w-${kind}`, 'm')),
        ),
      status,
      { ok: false, code: `w-${kind}`, message: 'm' },
    ])
  }
  cases.push(
    // Forged look-alikes: a plain Error that borrows the account error's name was never an account error.
    [
      'forged name, internal kind',
      () => Object.assign(new Error('x'), { name: 'UserAccessError', kind: 'internal', code: 'c' }),
      500,
      INTERNAL,
    ],
    [
      'forged name, unknown kind',
      () => Object.assign(new Error('x'), { name: 'UserAccessError', kind: 'odd', code: 'c' }),
      500,
      INTERNAL,
    ],
    [
      'forged name, no kind',
      () => Object.assign(new Error('x'), { name: 'UserAccessError' }),
      500,
      INTERNAL,
    ],
    [
      'forged name, kind without code',
      () => Object.assign(new Error('x'), { name: 'UserAccessError', kind: 'conflict' }),
      500,
      INTERNAL,
    ],
    [
      'another name with a kind',
      () => Object.assign(new Error('x'), { name: 'OtherError', kind: 'conflict', code: 'c' }),
      500,
      INTERNAL,
    ],
    [
      'an outbound error with a kind and a status',
      () => new CrewStationApiError(409, 'conflict', 'remote', {}),
      500,
      INTERNAL,
    ],
    [
      'Drizzle-wrapped DomainError',
      () => new DrizzleQueryError('select 1', [], new ConflictError('w', 'm')),
      409,
      { ok: false, code: 'w', message: 'm' },
    ],
    [
      'Drizzle-wrapped plain error',
      () => new DrizzleQueryError('select 1', [], new Error('driver failed')),
      500,
      INTERNAL,
    ],
    ['unknown error', () => new Error('boom'), 500, INTERNAL],
    ['a TypeError', () => new TypeError('bad'), 500, INTERNAL],
  )
  return cases
}

/** One in-process route: the handler chain the MCP tools invoke (`createBoundOperationInvoker`). */
function boundRenderer(): (error: unknown) => Promise<Rendered> {
  const app = new Hono()
  let next: unknown
  useScopedRouteRegistry().registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/rfc721-render',
      permissions: [],
      publicReason: 'rfc721-test-fixture',
      tokenAccess: 'allow',
      summary: 'RFC-721 rendering fixture',
    },
    () => {
      throw next
    },
  )
  app.onError(errorHandler)
  const operation = lookupDeclaredHttpOperation('GET', '/api/rfc721-render')!
  const actor = {
    user: { id: 'u-rfc721', role: 'admin', status: 'active' },
    source: 'daemon',
    permissions: new Set(),
  }
  const invoke = createBoundOperationInvoker(app, actor as never)
  return async (error) => {
    next = error
    const result = await invoke(operation.id, {})
    return { status: result.status, body: result.body }
  }
}

describe('RFC-721 ① every error renders the HEAD status and body (REST and the MCP handler chain)', () => {
  test('the matrix', async () => {
    const bound = boundRenderer()
    const cases = renderingCases()
    expect(cases.length).toBeGreaterThanOrEqual(60)
    for (const [label, make, status, body] of cases) {
      expect([label, await renderRest(make())]).toEqual([label, { status, body }])
      expect([label, await bound(make())]).toEqual([label, { status, body }])
    }
  })

  test('account errors keep their constructor, kind, name and details shape', () => {
    const error = new UserAccessError('conflict', 'u', 'm', { a: 1 })
    expect(error).toBeInstanceOf(UserAccessError)
    expect(error).toBeInstanceOf(Error)
    expect([error.name, error.kind, error.code, error.message, error.details]).toEqual([
      'UserAccessError',
      'conflict',
      'u',
      'm',
      { a: 1 },
    ])
    expect(new UserAccessError('validation', 'u', 'm').details).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ② the operation pipeline

const DECLARABLE = [
  'forbidden',
  'not-found',
  'conflict',
  'validation-failed',
  'resource-operation-stale',
  'unavailable',
  'internal-error',
] as const

/** The one public code under which `invokeOperation` lets the error through (null: none of them). */
async function admittedAs(error: unknown): Promise<string | null> {
  const admitted: string[] = []
  for (const declared of DECLARABLE) {
    const operation = defineQueryOperation({
      id: 'rfc721.probe.v1',
      summary: 'probe',
      permissions: [],
      publicReason: 'test-only fixture',
      publicErrors: [declared],
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({}).strict(),
      invoke: () => {
        throw error
      },
    })
    const outcome = await invokeOperation(operation, {}, {}).catch((thrown: unknown) => thrown)
    if (outcome === error) admitted.push(declared)
    else expect(outcome).toBeInstanceOf(OperationContractViolation)
  }
  expect(admitted.length).toBeLessThanOrEqual(1)
  return admitted[0] ?? null
}

describe('RFC-721 ② the operation pipeline admits each error under the same public code', () => {
  test('domain errors, account errors, foreign kinds and statuses (HEAD values)', async () => {
    const HEAD: Readonly<Record<AppErrorCategory, string>> = {
      forbidden: 'forbidden',
      'not-found': 'not-found',
      conflict: 'conflict',
      stale: 'conflict',
      gone: 'conflict',
      validation: 'validation-failed',
      unavailable: 'unavailable',
      'invalid-request': 'internal-error',
      unauthenticated: 'internal-error',
      'payload-too-large': 'internal-error',
      'unsupported-media-type': 'internal-error',
      'range-not-satisfiable': 'internal-error',
      'rate-limited': 'internal-error',
      internal: 'internal-error',
      'upstream-failed': 'internal-error',
      'upstream-timeout': 'internal-error',
    }
    for (const category of APP_ERROR_CATEGORIES)
      expect([category, await admittedAs(new DomainError('c', 'm', category))]).toEqual([
        category,
        HEAD[category],
      ])
    const table: Array<readonly [string, unknown, string]> = [
      [
        'UserAccessError validation',
        new UserAccessError('validation', 'u', 'm'),
        'validation-failed',
      ],
      ['UserAccessError conflict', new UserAccessError('conflict', 'u', 'm'), 'conflict'],
      ['UserAccessError forbidden', new UserAccessError('forbidden', 'u', 'm'), 'forbidden'],
      ['UserAccessError not-found', new UserAccessError('not-found', 'u', 'm'), 'not-found'],
      [
        'forged account kind',
        Object.assign(new Error('x'), { kind: 'internal' }),
        'internal-error',
      ],
      // CrewStation's free-form `kind`: one of the four category names classifies by it, any other by its status.
      ['CrewStation conflict / 503', new CrewStationApiError(503, 'conflict', 'r', {}), 'conflict'],
      [
        'CrewStation validation / 409',
        new CrewStationApiError(409, 'validation', 'r', {}),
        'validation-failed',
      ],
      [
        'CrewStation forbidden / 500',
        new CrewStationApiError(500, 'forbidden', 'r', {}),
        'forbidden',
      ],
      [
        'CrewStation not-found / 409',
        new CrewStationApiError(409, 'not-found', 'r', {}),
        'not-found',
      ],
      ['CrewStation stale / 409', new CrewStationApiError(409, 'stale', 'r', {}), 'conflict'],
      [
        'CrewStation http-412',
        new CrewStationApiError(412, 'http-412', 'r', {}),
        'resource-operation-stale',
      ],
      [
        'CrewStation unavailable / 422',
        new CrewStationApiError(422, 'unavailable', 'r', {}),
        'validation-failed',
      ],
      [
        'CrewStation object-storage / 500',
        new CrewStationApiError(500, 'object-storage', 'r', {}),
        'internal-error',
      ],
      ['foreign 403', Object.assign(new Error('x'), { status: 403 }), 'forbidden'],
      ['foreign 410', Object.assign(new Error('x'), { status: 410 }), 'conflict'],
      ['foreign 503', Object.assign(new Error('x'), { status: 503 }), 'unavailable'],
      ['plain error', new Error('x'), 'internal-error'],
    ]
    for (const [label, error, code] of table)
      expect([label, await admittedAs(error)]).toEqual([label, code])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ③ a transition refusal through both real call sites (both engines)

async function seedRun(db: PersistenceDb, status: 'running' | 'done'): Promise<string> {
  const workflowId = `wf_${ulid()}`
  await workflowFixture(db, { id: workflowId, name: 'w', definition: '{}' })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp',
    worktreePath: '/tmp',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: 1,
  })
  const nodeRunId = ulid()
  await nodeRunFixture(db, {
    id: nodeRunId,
    taskId,
    nodeId: 'n',
    iteration: 0,
    retryIndex: 0,
    status,
    startedAt: 1,
  })
  return nodeRunId
}

async function refusalOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected a refusal')
}

describeEachProvider('RFC-721 ③ a transition refusal from the shared state machine', (harness) => {
  test('both call sites refuse with the same code and message; REST answers 422 with the same body', async () => {
    const db = harness.db
    const running = await seedRun(db, 'running')
    const done = await seedRun(db, 'done')
    const viaTransaction = await refusalOf(() =>
      databaseSessionFor(db).transaction((tx) =>
        transitionNodeRunStatusTx({ tx, nodeRunId: running, event: { kind: 'approve-review' } }),
      ),
    )
    const viaPersistence = await refusalOf(() =>
      new DrizzleNodeRunLifecyclePersistence(db).transition({
        nodeRunId: done,
        event: { kind: 'mark-running' },
      }),
    )
    expect(await renderRest(viaTransaction)).toEqual({
      status: 422,
      body: {
        ok: false,
        code: 'illegal-node-run-transition',
        message: "illegal node_run transition: from='running' via event='approve-review'",
      },
    })
    expect(await renderRest(viaPersistence)).toEqual({
      status: 422,
      body: {
        ok: false,
        code: 'illegal-node-run-transition',
        message:
          "illegal node_run transition: from='done' via event='mark-running' (cur is terminal)",
      },
    })
    // The three catch sites that tolerate a refusal read only its code (resolveSchedulerRunRow, wrapperRunLedger,
    // runScope); the code is unchanged.
    for (const refusal of [viaTransaction, viaPersistence])
      expect((refusal as { code?: unknown }).code).toBe('illegal-node-run-transition')
    const { nodeRuns } = tablesOf(db)
    const rows = await db.select({ id: nodeRuns.id, status: nodeRuns.status }).from(nodeRuns)
    expect(rows.find((row) => row.id === running)?.status).toBe('running')
    expect(rows.find((row) => row.id === done)?.status).toBe('done')
  })

  test('changed (design §1): the refusal is a validation error, admitted by the pipeline as validation-failed', async () => {
    const db = harness.db
    const running = await seedRun(db, 'running')
    const refusal = await refusalOf(() =>
      databaseSessionFor(db).transaction((tx) =>
        transitionNodeRunStatusTx({ tx, nodeRunId: running, event: { kind: 'approve-review' } }),
      ),
    )
    expect(refusal).toBeInstanceOf(ValidationError)
    expect(await admittedAs(refusal)).toBe('validation-failed')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ④ real routes, both engines

const DAEMON_TOKEN = 'r'.repeat(64)

async function call(
  app: HonoApp,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Rendered> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  if (typeof init.body === 'string' && !headers.has('content-type'))
    headers.set('content-type', 'application/json')
  const response = await app.request(path, { ...init, headers })
  const text = await response.text()
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) }
}

async function mcpTool(
  app: HonoApp,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const response = await app.request('/api/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  expect(response.status).toBe(200)
  const line = (await response.text()).split('\n').find((l) => l.startsWith('data: '))!
  return (JSON.parse(line.slice('data: '.length)) as { result: unknown }).result
}

function multipart(fields: ReadonlyArray<readonly [string, string | Blob]>): FormData {
  const form = new FormData()
  for (const [name, value] of fields) form.append(name, value)
  return form
}

describeEachProviderHttpApplication(
  'RFC-721 ④ real routes answer as before',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-rfc721-routes-',
  },
  (scope) => {
    test('account errors of each kind through the user routes and the profile route (REST)', async () => {
      const db = scope.harness.db
      const app = (await scope.open()).app
      const admin = await createUser(db, {
        username: 'rfc721-admin',
        email: 'admin@example.test',
        displayName: 'Admin',
        role: 'admin',
        password: 'longEnoughPassword',
      })
      const adminToken = (await createSession({ db, userId: admin.id })).token
      const bob = await createUser(db, {
        username: 'rfc721-bob',
        email: 'bob@example.test',
        displayName: 'Bob',
        role: 'user',
        password: 'longEnoughPassword',
      })
      const bobToken = (await createSession({ db, userId: bob.id })).token
      const missing = `u_${ulid()}`
      const transcript = {
        notFound: await call(app, adminToken, `/api/users/${missing}`, {
          method: 'PATCH',
          body: JSON.stringify({ displayName: 'x' }),
        }),
        systemUser: await call(app, adminToken, '/api/users/__system__', {
          method: 'PATCH',
          body: JSON.stringify({ displayName: 'x' }),
        }),
        stale: await call(app, adminToken, `/api/users/${bob.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            access: { role: 'user', additionalPermissions: [], expectedRevision: 99 },
          }),
        }),
        selfDisable: await call(app, adminToken, `/api/users/${admin.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'disabled' }),
        }),
        taken: await call(app, adminToken, '/api/users', {
          method: 'POST',
          body: JSON.stringify({
            username: 'rfc721-bob',
            displayName: 'Bob again',
            role: 'user',
            password: 'longEnoughPassword',
          }),
        }),
        daemonAccess: await call(app, DAEMON_TOKEN, `/api/users/${bob.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            access: { role: 'user', additionalPermissions: [], expectedRevision: 0 },
          }),
        }),
        profileEmail: await call(app, bobToken, '/api/auth/me/profile', {
          method: 'PATCH',
          body: JSON.stringify({ displayName: 'Bob', gitName: 'Bob', email: 'admin@example.test' }),
        }),
      }
      expect(transcript).toEqual({
        notFound: {
          status: 404,
          body: { ok: false, code: 'user-not-found', message: 'user not found' },
        },
        systemUser: {
          status: 422,
          body: {
            ok: false,
            code: 'system-user-immutable',
            message: 'cannot modify the system user',
          },
        },
        stale: {
          status: 409,
          body: {
            ok: false,
            code: 'user-access-stale',
            message: 'user access changed',
            details: { currentRevision: 0 },
          },
        },
        selfDisable: {
          status: 422,
          body: {
            ok: false,
            code: 'self-disable-forbidden',
            message: 'cannot disable your own account',
          },
        },
        taken: {
          status: 409,
          body: { ok: false, code: 'username-taken', message: 'username already exists' },
        },
        daemonAccess: {
          status: 403,
          body: {
            ok: false,
            code: 'user-access-management-forbidden',
            message: 'user access management requires an active session with users:write',
          },
        },
        profileEmail: {
          status: 409,
          body: {
            ok: false,
            code: 'profile-email-conflict',
            message: 'email already belongs to another user',
          },
        },
      })
    })

    test('a launch by an account without a commit email: REST and the MCP launch_task tool', async () => {
      const db = scope.harness.db
      await seedTestDefaultOpencodeRuntime(db)
      const app = (await scope.open()).app
      const carol = await createUser(db, {
        username: 'rfc721-carol',
        displayName: 'Carol',
        role: 'user',
        password: 'longEnoughPassword',
      })
      const carolToken = (await createSession({ db, userId: carol.id })).token
      const agent = await createAgent(db, {
        name: 'rfc721-launch',
        description: '',
        outputs: [],
        syncOutputsOnIterate: true,
        permission: {},
        skills: [],
        dependsOn: [],
        mcp: [],
        plugins: [],
        frontmatterExtra: {},
        bodyMd: 'do the thing',
      })
      await patchAgentFixture(db, { id: agent.id }, { visibility: 'public' })
      const rest = await call(app, carolToken, `/api/agents/${agent.id}/tasks`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'no email',
          description: 'launch',
          scratch: true,
          allowClarify: false,
        }),
      })
      expect(rest).toEqual({
        status: 422,
        body: {
          ok: false,
          code: 'git-identity-email-missing',
          message: 'configure an account email before creating a task',
        },
      })
      const workflowId = `wf_${ulid()}`
      await workflowFixture(db, {
        id: workflowId,
        name: 'rfc721-mcp',
        definition: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
        ownerUserId: carol.id,
      })
      const { token: mcpToken } = await createPat({
        db,
        userId: carol.id,
        name: 'mcp',
        scopes: ['tasks:execute'],
        purpose: 'mcp_only',
      })
      expect(
        await mcpTool(app, mcpToken, 'launch_task', {
          workflowId,
          name: 'no email',
          scratch: true,
        }),
      ).toEqual({
        isError: true,
        content: [
          {
            type: 'text',
            text: 'git-identity-email-missing: configure an account email before creating a task',
          },
        ],
      })
    })

    test('the five multipart launch errors', async () => {
      const app = (await scope.open()).app
      const post = (form: FormData) =>
        call(app, DAEMON_TOKEN, '/api/tasks', { method: 'POST', body: form })
      const payload = JSON.stringify({ workflowId: 'wf_none', name: 'x', scratch: true })
      const transcript = {
        invalid: await call(app, DAEMON_TOKEN, '/api/tasks', {
          method: 'POST',
          body: 'not a form',
          headers: { 'content-type': 'multipart/form-data; boundary=missing' },
        }),
        payloadMissing: await post(multipart([['files[a][]', new Blob(['x'])]])),
        payloadInvalid: await post(multipart([['payload', '{not json']])),
        unknownField: await post(
          multipart([
            ['payload', payload],
            ['other', 'x'],
          ]),
        ),
        stringNotFile: await post(
          multipart([
            ['payload', payload],
            ['files[a][]', 'text'],
          ]),
        ),
      }
      expect(
        Object.fromEntries(
          Object.entries(transcript).map(([key, value]) => [
            key,
            { status: value.status, code: (value.body as { code?: unknown } | null)?.code },
          ]),
        ),
      ).toEqual({
        invalid: { status: 422, code: 'task-multipart-invalid' },
        payloadMissing: { status: 422, code: 'task-multipart-payload-missing' },
        payloadInvalid: { status: 422, code: 'task-multipart-payload-invalid' },
        unknownField: { status: 422, code: 'task-multipart-unknown-field' },
        stringNotFile: { status: 422, code: 'task-multipart-string-not-file' },
      })
      expect(transcript.payloadMissing.body).toEqual({
        ok: false,
        code: 'task-multipart-payload-missing',
        message: 'multipart body must include a "payload" field with the launch JSON',
      })
      expect(transcript.unknownField.body).toEqual({
        ok: false,
        code: 'task-multipart-unknown-field',
        message: "unexpected multipart field 'other'; expected 'payload' or 'files[<key>][]'",
      })
      expect(transcript.stringNotFile.body).toEqual({
        ok: false,
        code: 'task-multipart-string-not-file',
        message: "field 'files[a][]' must carry a file, got string",
      })
    })

    test('the task visibility middleware: an invisible task is a 404 on REST and on MCP get_task', async () => {
      const db = scope.harness.db
      const app = (await scope.open()).app
      const owner = await createUser(db, {
        username: 'rfc721-owner',
        email: 'owner@example.test',
        displayName: 'Owner',
        role: 'user',
        password: 'longEnoughPassword',
      })
      const dave = await createUser(db, {
        username: 'rfc721-dave',
        email: 'dave@example.test',
        displayName: 'Dave',
        role: 'user',
        password: 'longEnoughPassword',
      })
      const daveToken = (await createSession({ db, userId: dave.id })).token
      const { token: davePat } = await createPat({
        db,
        userId: dave.id,
        name: 'mcp',
        scopes: [],
        purpose: 'mcp_only',
      })
      const workflowId = `wf_${ulid()}`
      await workflowFixture(db, { id: workflowId, name: 'w', definition: '{}' })
      const taskId = ulid()
      await taskFixture(db, {
        id: taskId,
        name: 'private',
        workflowId,
        workflowSnapshot: '{}',
        repoPath: '/tmp',
        worktreePath: '/tmp',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'running',
        ownerUserId: owner.id,
        inputs: '{}',
        startedAt: 1,
      })
      const notFound = {
        status: 404,
        body: { ok: false, code: 'task-not-found', message: `task '${taskId}' not found` },
      }
      expect(await call(app, daveToken, `/api/tasks/${taskId}`)).toEqual(notFound)
      expect(await call(app, daveToken, `/api/tasks/${taskId}/children`)).toEqual(notFound)
      expect(await mcpTool(app, davePat, 'get_task', { id: taskId })).toEqual({
        isError: true,
        content: [{ type: 'text', text: `task-not-found: task '${taskId}' not found` }],
      })
      // The owner sees it (the middleware lets visible tasks through).
      const ownerToken = (await createSession({ db, userId: owner.id })).token
      expect((await call(app, ownerToken, `/api/tasks/${taskId}`)).status).toBe(200)
      const { tasks } = tablesOf(db)
      expect(
        (await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId))).length,
      ).toBe(1)
    })
  },
)

describeEachProvider(
  'RFC-721 ④ the CLI user command prints the account error as before',
  (harness) => {
    test('a taken username, a missing account and a self-disable', async () => {
      const db = harness.db
      const auth = createAuthRuntimeFor({ db, onCredentialRevoked: () => undefined })
      const identityAccess = composeIdentityAccess(db, composeDisabledOwnerRuntimeTests())
      const operations = composeIdentityUserOperations({ auth, identityAccess })
      const principal = { userId: SYSTEM_USER_ID, source: 'cli' } as const
      const run = (args: string[]) =>
        runUserCommand(args, {
          auth,
          hashPassword,
          identity: {
            operations,
            commandContext: () =>
              identityAccess.contexts.fromAuthenticatedPrincipal(principal, 'cli'),
            queryContext: () =>
              identityAccess.contexts.queryFromAuthenticatedPrincipal(principal, 'cli'),
          },
        })
      await createUser(db, {
        username: 'rfc721-erin',
        email: 'erin@example.test',
        displayName: 'Erin',
        role: 'admin',
        password: 'longEnoughPassword',
      })
      expect(
        await run(['create', '--username', 'rfc721-erin', '--password', 'longEnoughPassword']),
      ).toEqual({ output: 'error: username already exists\n', status: 'error' })
      expect(
        await run(['create', '--username', '__system__', '--password', 'longEnoughPassword']),
      ).toEqual({
        output: "error: invalid input for operation 'identity-access.create-user.v1'\n",
        status: 'error',
      })
      expect(await run(['enable', '--username', 'rfc721-nobody'])).toEqual({
        output: 'user rfc721-nobody not found\n',
        status: 'error',
      })
    })
  },
)

// ---------------------------------------------------------------------------------------------------------------------
// ⑤ the route coverage check

describe('RFC-721 ⑤ an undeclared exact /api/ ALL mount still fails the startup check', () => {
  test('ALL /api/rfc721-undeclared is named in the refusal', () => {
    useScopedRouteRegistry({ reset: true })
    let thrown: unknown
    try {
      assertRouteMetaCoverage([{ method: 'ALL', path: '/api/rfc721-undeclared' }])
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(RouteMetaError)
    expect(String(thrown)).toContain('ALL /api/rfc721-undeclared')
  })

  // Implementation gate N1: the refusal's hint is the operator-visible text design §1 lists for the EXEMPT_MOUNTS row.
  test('changed (design §1): the refusal points to the owner declaration', () => {
    useScopedRouteRegistry({ reset: true })
    let thrown: unknown
    try {
      assertRouteMetaCoverage([{ method: 'ALL', path: '/api/rfc721-undeclared' }])
    } catch (error) {
      thrown = error
    }
    expect(String(thrown)).toContain('registerRouteMiddleware(…, { exactPathReason })')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑥ off the HTTP path

async function guardCodeFor(error: unknown): Promise<string[]> {
  const failed: string[] = []
  await launchTask({
    preflight: async () => {
      throw error
    },
    prepare: async () => {
      throw new Error('unreachable')
    },
    initialInputs: () => ({}),
    applyUploads: async () => undefined,
    admit: async () => {
      throw new Error('unreachable')
    },
    rollback: async () => undefined,
    uploadFailure: (failure: unknown) => failure,
    publish: async () => undefined,
    submit: async () => undefined,
    guard: {
      taskCommitted: async () => undefined,
      launchSettled: async () => undefined,
      failed: async (code: string) => {
        failed.push(code)
      },
      release: () => undefined,
    },
  }).catch((thrown: unknown) => {
    expect(thrown).toBe(error)
  })
  return failed
}

describe('RFC-721 ⑥ off the HTTP path', () => {
  test('changed (design §1): a launch guard records an account error under its own code, as HTTP answers it', async () => {
    expect(
      await guardCodeFor(
        new UserAccessError(
          'validation',
          'git-identity-email-missing',
          'configure an account email',
        ),
      ),
    ).toEqual(['git-identity-email-missing'])
    // Unchanged: domain errors keep their code, anything else is the generic code.
    expect(await guardCodeFor(new ConflictError('webhook-mr-launch-terminal', 'm'))).toEqual([
      'webhook-mr-launch-terminal',
    ])
    expect(await guardCodeFor(new Error('boom'))).toEqual(['launch-failed'])
  })
})
