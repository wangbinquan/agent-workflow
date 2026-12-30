// RFC-743 — a route registered by its contract, asked over a real Hono application (design §2.4, §8.2).
//
// Locked here: the request is parsed by the contract (defaults and conversions included) before the handler runs; what does
// not fit is the one 422 of every such endpoint, and an operation's `mapError` can neither reword nor replace it; the
// answer is sent with the endpoint's one success status, or 204 where the contract has none. Plain routes and operations
// with a descriptor are held to the same. The sample in production (canceling the change narrative) has neither body nor
// answer, so the contracts here are made up.

import { beforeEach, describe, expect, test } from 'bun:test'
import { Hono, type MiddlewareHandler } from 'hono'
import { z } from 'zod'
import {
  defineEndpoint,
  endpointPath,
  type EndpointContract,
} from '@agent-workflow/shared/api/endpoint'
import { ConflictError, DomainError, NotFoundError } from '../src/platform/errors/domainErrors'
import { errorHandler } from '../src/platform/http/errorResponse'
import { REQUEST_PRINCIPAL_KEY, type RequestPrincipal } from '../src/platform/http/requestPrincipal'
import { RouteMetaError } from '../src/platform/http/routeRegistry'
import { defineCommandOperation } from '../src/platform/operations/definitions'
import { routeDeclaration } from './helpers/routeDeclarations'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'

beforeEach(() => {
  useScopedRouteRegistry({ reset: true })
})

const none = { query: null, body: null, response: null } as const
const meta = {
  permissions: [],
  publicReason: 'rfc743 fixture',
  tokenAccess: 'allow',
  summary: 'An RFC-743 fixture',
} as const

/** The number form design §2.2 recommends: digits first, then the conversion. */
const digits = z.string().regex(/^\d+$/, 'digits only').transform(Number)

const noteBody = z.object({ text: z.string().min(1), tags: z.array(z.string()).default([]) })
const note = z.object({
  id: z.string(),
  text: z.string(),
  tags: z.array(z.string()),
  limit: z.number(),
})
const addNote = defineEndpoint({
  method: 'POST',
  path: '/api/rfc743/tasks/:taskId/notes',
  query: z.object({ limit: digits.default(20) }),
  body: noteBody,
  response: note,
})
const dropNote = defineEndpoint({
  ...none,
  method: 'DELETE',
  path: '/api/rfc743/tasks/:taskId/notes/:noteId',
})

function application(): Hono {
  const app = new Hono()
  app.onError(errorHandler)
  return app
}

const json = (body: unknown, method = 'POST'): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

interface Refusal {
  readonly code: string
  readonly message: string
  readonly details?: { readonly issues?: ReadonlyArray<{ readonly path: readonly unknown[] }> }
}
async function refusal(response: Response): Promise<[number, string, unknown]> {
  const body = (await response.json()) as Refusal
  return [response.status, body.code, body.details?.issues?.map((issue) => issue.path.join('.'))]
}

/** The three requests a contract refuses, and the answer to each. */
const REFUSED: ReadonlyArray<
  readonly [string, string, unknown, readonly [number, string, unknown]]
> = [
  ['a query that does not fit', '?limit=abc', { text: 'x' }, [422, 'validation-failed', ['limit']]],
  ['a body that does not fit', '', { text: 1 }, [422, 'validation-failed', ['text']]],
  ['a body without a required field', '', {}, [422, 'validation-failed', ['text']]],
  ['a body that is no JSON', '', '{"text":', [422, 'invalid-json', undefined]],
  ['no body at all', '', '', [422, 'invalid-json', undefined]],
]

describe('RFC-743 a plain route', () => {
  function notes(status?: 200 | 201 | 202): { app: Hono; calls: () => number } {
    const app = application()
    let calls = 0
    useScopedRouteRegistry().registerEndpointRoute(app, addNote)(
      { ...meta, ...(status === undefined ? {} : { status }) },
      async (c, { query, body }) => {
        calls += 1
        return { id: c.req.param('taskId'), ...body, limit: query.limit }
      },
    )
    return { app, calls: () => calls }
  }
  const PATH = '/api/rfc743/tasks/t1/notes'

  test('the handler gets the parsed request: defaults filled in, text converted, unknown fields gone', async () => {
    const { app } = notes()
    const defaults = await app.request(PATH, json({ text: 'x', unknown: true }))
    expect([defaults.status, await defaults.json()]).toEqual([
      200,
      { id: 't1', text: 'x', tags: [], limit: 20 },
    ])
    const given = await app.request(`${PATH}?limit=7`, json({ text: 'x', tags: ['a'] }))
    expect(await given.json()).toEqual({ id: 't1', text: 'x', tags: ['a'], limit: 7 })
  })

  test('a repeated query parameter counts once: the first one', async () => {
    const answer = await notes().app.request(`${PATH}?limit=1&limit=2`, json({ text: 'x' }))
    expect(await answer.json()).toMatchObject({ limit: 1 })
  })

  test('the success status is the declared one', async () => {
    for (const status of [200, 201, 202] as const) {
      const answer = await notes(status).app.request(PATH, json({ text: 'x' }))
      expect([answer.status, answer.headers.get('content-type')]).toEqual([
        status,
        'application/json',
      ])
      useScopedRouteRegistry({ reset: true })
    }
  })

  for (const [name, search, body, expected] of REFUSED)
    test(`${name} is refused before the handler runs`, async () => {
      const { app, calls } = notes()
      expect(await refusal(await app.request(PATH + search, json(body)))).toEqual([...expected])
      expect(calls()).toBe(0)
    })

  test('a check that is itself asynchronous is awaited, in the query and in the body', async () => {
    const app = application()
    const known = async (value: string) => value !== 'unknown'
    const contract = defineEndpoint({
      method: 'PATCH',
      path: '/api/rfc743/checked',
      query: z.object({ at: z.string().refine(known, 'not known') }),
      body: z.object({ text: z.string().refine(known, 'not known') }),
      response: z.object({ text: z.string() }),
    })
    let calls = 0
    useScopedRouteRegistry().registerEndpointRoute(app, contract)(meta, (_c, { query, body }) => {
      calls += 1
      return { text: `${query.at} ${body.text}` }
    })
    const ask = (at: string, text: string) =>
      app.request(`/api/rfc743/checked?at=${at}`, json({ text }, 'PATCH'))
    const right = await ask('a', 'b')
    expect([right.status, await right.json()]).toEqual([200, { text: 'a b' }])
    expect(await refusal(await ask('unknown', 'b'))).toEqual([422, 'validation-failed', ['at']])
    expect(await refusal(await ask('a', 'unknown'))).toEqual([422, 'validation-failed', ['text']])
    expect(calls).toBe(1)
  })

  for (const [name, at, text] of [
    ['a check in the query that throws', 'broken', 'b'],
    ['a check in the body that rejects', 'a', 'broken'],
  ] as const)
    test(`${name} is an internal error, never taken for passed`, async () => {
      const app = application()
      const check = (value: string) => {
        if (value === 'broken') throw new Error('the check itself failed')
        return true
      }
      const contract = defineEndpoint({
        method: 'PATCH',
        path: '/api/rfc743/checked',
        query: z.object({ at: z.string().refine(check) }),
        body: z.object({ text: z.string().refine(async (value) => check(value)) }),
        response: z.object({ text: z.string() }),
      })
      let calls = 0
      useScopedRouteRegistry().registerEndpointRoute(app, contract)(meta, (_c, { query, body }) => {
        calls += 1
        return { text: `${query.at} ${body.text}` }
      })
      const ask = (search: string, body: unknown) =>
        app.request(`/api/rfc743/checked?at=${search}`, json(body, 'PATCH'))
      expect((await ask('a', { text: 'b' })).status).toBe(200)
      expect(await refusal(await ask(at, { text }))).toEqual([500, 'internal-error', undefined])
      expect(calls).toBe(1)
    })

  test('without an answer: 204 and nothing in it, and the request body is not read', async () => {
    const app = application()
    let input: unknown
    useScopedRouteRegistry().registerEndpointRoute(app, dropNote)(meta, (_c, given) => {
      input = given
      return null
    })
    const answer = await app.request('/api/rfc743/tasks/t1/notes/n1', json('{"broken":', 'DELETE'))
    expect([answer.status, await answer.text()]).toEqual([204, ''])
    expect(input).toEqual({ query: null, body: null })
  })

  test('an answer that may be `null` is sent as JSON, with the declared status', async () => {
    const app = application()
    const contract = defineEndpoint({
      ...none,
      method: 'GET',
      path: '/api/rfc743/latest',
      response: note.nullable(),
    })
    useScopedRouteRegistry().registerEndpointRoute(app, contract)(meta, () => null)
    const answer = await app.request('/api/rfc743/latest')
    expect([answer.status, await answer.text()]).toEqual([200, 'null'])
  })

  test('the gate comes before the parsing, and an error of the handler is answered as on any route', async () => {
    const app = application()
    const reader: RequestPrincipal = {
      user: { id: 'u-743' },
      source: 'session',
      permissions: new Set(['tasks:read']),
    }
    const inject: MiddlewareHandler = async (c, next) => {
      c.set(REQUEST_PRINCIPAL_KEY, reader)
      await next()
    }
    app.use('*', inject)
    const routes = useScopedRouteRegistry()
    routes.registerEndpointRoute(app, addNote)(
      { permissions: ['tasks:execute'], tokenAccess: 'allow', summary: 'Refused' },
      () => {
        throw new Error('must not run')
      },
    )
    routes.registerEndpointRoute(app, dropNote)(
      { permissions: ['tasks:read'], tokenAccess: 'allow', summary: 'Missing' },
      async () => {
        throw new NotFoundError('rfc743-note-not-found', 'no such note')
      },
    )
    expect(await refusal(await app.request(PATH, json('{"broken":')))).toEqual([
      403,
      'forbidden',
      undefined,
    ])
    const missing = await app.request('/api/rfc743/tasks/t1/notes/n1', { method: 'DELETE' })
    expect(await refusal(missing)).toEqual([404, 'rfc743-note-not-found', undefined])
  })
})

describe('RFC-743 an operation with a descriptor', () => {
  const add = defineCommandOperation({
    id: 'rfc743.add-note.v1',
    summary: 'Add a note',
    permissions: [],
    publicReason: 'rfc743 fixture',
    publicErrors: ['conflict', 'validation-failed'],
    inputSchema: z
      .object({ taskId: z.string().max(8), limit: z.number(), ...noteBody.shape })
      .strict(),
    outputSchema: note.strict(),
    invoke: (_context: { readonly actor: string }, { taskId, ...input }) => {
      if (input.text === 'taken') throw new ConflictError('rfc743-taken', 'taken')
      return { id: taskId, ...input }
    },
  })

  function operation(options: { status?: 201; mapError?: (error: unknown) => never } = {}) {
    const app = application()
    const order: string[] = []
    useScopedRouteRegistry().registerEndpointRoute(
      app,
      addNote,
    )({
      descriptor: add,
      tokenAccess: 'allow',
      ...options,
      middleware: async (_c, next) => {
        order.push('middleware')
        await next()
      },
      context: () => {
        order.push('context')
        return { actor: 'a' }
      },
      decode: (c, { query, body }) => {
        order.push('decode')
        return { taskId: c.req.param('taskId'), limit: query.limit, ...body }
      },
      // The answer may depend on the request, as `pluginRoutes.ts` does with the caller's credential.
      encode: (c, output) => ({ ...output, id: `${c.req.header('x-prefix') ?? ''}${output.id}` }),
    })
    return { app, order }
  }
  const PATH = '/api/rfc743/tasks/t1/notes'

  test('contract, descriptor and encode in turn; encode reads the request', async () => {
    const { app, order } = operation({ status: 201 })
    const request = json({ text: 'x' })
    const answer = await app.request(PATH, {
      ...request,
      headers: { ...request.headers, 'x-prefix': 'p-' },
    })
    expect([answer.status, await answer.json()]).toEqual([
      201,
      { id: 'p-t1', text: 'x', tags: [], limit: 20 },
    ])
    expect(order).toEqual(['middleware', 'context', 'decode'])
  })

  test('`decode` gets the query as the contract reads it: text converted; without `status` it is 200', async () => {
    const answer = await operation().app.request(
      `${PATH}?limit=7`,
      json({ text: 'x', tags: ['a'] }),
    )
    expect([answer.status, await answer.json()]).toEqual([
      200,
      { id: 't1', text: 'x', tags: ['a'], limit: 7 },
    ])
  })

  test('the declared status is also the one of an `encode` that is asynchronous', async () => {
    const app = application()
    useScopedRouteRegistry().registerEndpointRoute(
      app,
      addNote,
    )({
      descriptor: add,
      tokenAccess: 'allow',
      status: 201,
      context: () => ({ actor: 'a' }),
      decode: (_c, { query, body }) => ({ taskId: 't1', limit: query.limit, ...body }),
      encode: async (_c, output) => output,
    })
    const answer = await app.request(PATH, json({ text: 'x' }))
    expect([answer.status, await answer.json()]).toEqual([
      201,
      { id: 't1', text: 'x', tags: [], limit: 20 },
    ])
  })

  test('without an answer: 204', async () => {
    const app = application()
    const drop = defineCommandOperation({
      id: 'rfc743.drop-note.v1',
      summary: 'Drop a note',
      permissions: [],
      publicReason: 'rfc743 fixture',
      publicErrors: ['not-found'],
      inputSchema: z.object({ id: z.string() }).strict(),
      outputSchema: z.object({ dropped: z.boolean() }).strict(),
      invoke: () => ({ dropped: true }),
    })
    useScopedRouteRegistry().registerEndpointRoute(
      app,
      dropNote,
    )({
      descriptor: drop,
      tokenAccess: 'allow',
      context: () => ({}),
      decode: (c) => ({ id: c.req.param('noteId') }),
      encode: async () => null,
    })
    const answer = await app.request('/api/rfc743/tasks/t1/notes/n1', { method: 'DELETE' })
    expect([answer.status, await answer.text()]).toEqual([204, ''])
  })

  const replaceEverything = (seen: unknown[]) => (error: unknown) => {
    seen.push(error)
    throw new DomainError('rfc743-replaced', 'replaced', 'conflict')
  }

  for (const [name, search, body, expected] of REFUSED)
    test(`${name} is refused the same way, and \`mapError\` does not get it`, async () => {
      const seen: unknown[] = []
      for (const options of [{}, { mapError: replaceEverything(seen) }]) {
        const { app, order } = operation(options)
        expect(await refusal(await app.request(PATH + search, json(body)))).toEqual([...expected])
        expect(order).toEqual(['middleware', 'context'])
      }
      expect(seen).toEqual([])
    })

  test('`mapError` gets every other error: of the use case, and of the descriptor’s own input check', async () => {
    const seen: unknown[] = []
    const { app } = operation({ mapError: replaceEverything(seen) })
    expect(await refusal(await app.request(PATH, json({ text: 'taken' })))).toEqual([
      409,
      'rfc743-replaced',
      undefined,
    ])
    const tooLong = await app.request('/api/rfc743/tasks/too-long-an-id/notes', json({ text: 'x' }))
    expect(await refusal(tooLong)).toEqual([409, 'rfc743-replaced', undefined])
    expect(seen.map((error) => (error as DomainError).code)).toEqual([
      'rfc743-taken',
      'validation-failed',
    ])
    // Without one, the error is answered as it is.
    useScopedRouteRegistry({ reset: true })
    const plain = await operation().app.request(PATH, json({ text: 'taken' }))
    expect(await refusal(plain)).toEqual([409, 'rfc743-taken', undefined])
  })

  test('`mapError` gets an error `encode` throws at once, as on a route without a contract', async () => {
    const seen: unknown[] = []
    const app = application()
    useScopedRouteRegistry().registerEndpointRoute(
      app,
      addNote,
    )({
      descriptor: add,
      tokenAccess: 'allow',
      context: () => ({ actor: 'a' }),
      decode: (_c, { query, body }) => ({ taskId: 't1', limit: query.limit, ...body }),
      encode: () => {
        throw new ConflictError('rfc743-encode', 'encode')
      },
      mapError: replaceEverything(seen),
    })
    const answer = await app.request(PATH, json({ text: 'x' }))
    expect(await refusal(answer)).toEqual([409, 'rfc743-replaced', undefined])
    expect(seen.map((error) => (error as DomainError).code)).toEqual(['rfc743-encode'])
  })

  test('`mapError` does not get what an asynchronous `encode` rejects with, as on a route without a contract', async () => {
    const seen: unknown[] = []
    const app = application()
    useScopedRouteRegistry().registerEndpointRoute(
      app,
      addNote,
    )({
      descriptor: add,
      tokenAccess: 'allow',
      context: () => ({ actor: 'a' }),
      decode: (_c, { query, body }) => ({ taskId: 't1', limit: query.limit, ...body }),
      encode: async () => {
        throw new ConflictError('rfc743-encode', 'encode')
      },
      mapError: replaceEverything(seen),
    })
    const answer = await app.request(PATH, json({ text: 'x' }))
    expect(await refusal(answer)).toEqual([409, 'rfc743-encode', undefined])
    expect(seen).toEqual([])
  })

  test('the route’s metadata carries the contract', () => {
    operation()
    expect(routeDeclaration('POST', addNote.path)?.contract).toBe(addNote)
  })

  test('the execution group reaches the metadata', () => {
    useScopedRouteRegistry().registerEndpointRoute(
      application(),
      addNote,
    )({
      descriptor: add,
      tokenAccess: 'allow',
      executionGroup: 'task',
      context: () => ({ actor: 'a' }),
      decode: (_c, { query, body }) => ({ taskId: 't1', limit: query.limit, ...body }),
      encode: (_c, output) => output,
    })
    expect(routeDeclaration('POST', addNote.path)?.executionGroup).toBe('task')
  })
})

describe('RFC-743 what a registration says about the contract', () => {
  test('the metadata carries the contract itself, and no success status', () => {
    const app = application()
    useScopedRouteRegistry().registerEndpointRoute(app, addNote)({ ...meta, status: 201 }, () => ({
      id: 'a',
      text: 'x',
      tags: [],
      limit: 1,
    }))
    const declared = routeDeclaration('POST', addNote.path)
    expect(declared?.contract).toBe(addNote)
    expect(declared).toEqual({
      ...meta,
      permissions: [],
      method: 'POST',
      path: addNote.path,
      contract: addNote,
    })
  })

  test('the execution group and the observation reach the metadata', () => {
    const observe = {
      action: 'task.cancel',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'session',
    } as const
    const { publicReason: _public, ...declared } = meta
    useScopedRouteRegistry().registerEndpointRoute(application(), dropNote)(
      { ...declared, permissions: ['tasks:read'], executionGroup: 'task', observe },
      () => null,
    )
    expect(routeDeclaration('DELETE', dropNote.path)).toMatchObject({
      executionGroup: 'task',
      observe,
    })
  })

  test('a route whose method or path is not the contract’s does not register', () => {
    const routes = useScopedRouteRegistry()
    const answer = () => new Response()
    for (const other of [
      { method: 'PUT', path: dropNote.path },
      { method: 'DELETE', path: '/api/rfc743/other' },
    ] as const)
      expect(() =>
        routes.registerRoute(application(), { ...meta, ...other, contract: dropNote }, answer),
      ).toThrow(RouteMetaError)
    expect(() =>
      routes.registerRoute(
        application(),
        { ...meta, method: 'DELETE', path: dropNote.path, contract: dropNote },
        answer,
      ),
    ).not.toThrow()
  })

  test('the same contract registers again (another application); another one for the same route does not', () => {
    const routes = useScopedRouteRegistry()
    const register = (contract: typeof dropNote) => () =>
      routes.registerEndpointRoute(application(), contract)(meta, () => null)
    expect(register(dropNote)).not.toThrow()
    expect(register(dropNote)).not.toThrow()
    expect(register({ ...dropNote })).toThrow(/already declared with DIFFERENT metadata/)
    // Nor does the same route without its contract.
    expect(() =>
      routes.registerRoute(
        application(),
        { ...meta, method: 'DELETE', path: dropNote.path },
        () => new Response(),
      ),
    ).toThrow(/already declared with DIFFERENT metadata/)
  })

  test('a function that passes a contract on compiles and registers', async () => {
    const app = application()
    const routes = useScopedRouteRegistry()
    const register = <C extends EndpointContract>(contract: C) =>
      routes.registerEndpointRoute(app, contract)
    register(dropNote)(meta, async () => null)
    const path = endpointPath(dropNote, { taskId: 'a/b', noteId: 'ü ?' })
    expect(path).toBe('/api/rfc743/tasks/a%2Fb/notes/%C3%BC%20%3F')
    expect((await app.request(path, { method: 'DELETE' })).status).toBe(204)
  })
})
