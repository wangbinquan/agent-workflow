// RFC-743 — what does not compile about an endpoint contract and about the route that answers it (design §2.8).
//
// The type check is the test: every wrong form carries `// @ts-expect-error`, and one that starts to compile makes the
// directive unused, which is an error of its own (precedent: `intent-teaching-exhaustive.test.ts`). The forms stand in
// functions nobody calls. The page's half is in `packages/frontend/tests/rfc743-call-endpoint.test.ts`.
//
// It is not in `packages/shared/tests`: shared's type check reads `src` only.

import { describe, expect, test } from 'bun:test'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { AgentSchema, changeNarrativeStatusSchema } from '@agent-workflow/shared'
import {
  defineEndpoint,
  type EndpointContract,
  type EndpointInput,
  type EndpointResponse,
  type PathParamName,
} from '@agent-workflow/shared/api/endpoint'
import { eventRoutingValueSchema } from '../src/modules/event-center/domain/model'
import { defineCommandOperation } from '../src/platform/operations/definitions'
import type { ScopedRouteRegistryHandle } from './helpers/scopedRouteRegistry'

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const same = <T extends true>(): T | undefined => undefined

const none = { query: null, body: null, response: null } as const
const item = z.object({ id: z.string(), state: z.enum(['open', 'done']), size: z.number() })

const listItems = defineEndpoint({
  method: 'GET',
  path: '/api/rfc743/items',
  query: z.object({ after: z.string().optional() }),
  body: null,
  response: z.object({ items: z.array(item), nextCursor: z.string().optional() }),
})
const addItem = defineEndpoint({
  method: 'POST',
  path: '/api/rfc743/items/:id/notes/:noteId',
  query: null,
  body: z.object({ text: z.string(), tags: z.array(z.string()).default([]) }),
  response: item,
})
const anyObject = defineEndpoint({
  ...none,
  method: 'GET',
  path: '/api/rfc743/any',
  response: z.record(z.string(), z.unknown()),
})
/** `ok` is a member of `Response` too, so a `Response` would fit these fields. */
const acknowledged = defineEndpoint({
  ...none,
  method: 'POST',
  path: '/api/rfc743/acknowledged',
  response: z.object({ ok: z.boolean() }),
})
const dropItem = defineEndpoint({ ...none, method: 'DELETE', path: '/api/rfc743/items/:id' })

// ---------------------------------------------------------------------------
// the contract
// ---------------------------------------------------------------------------

function wrongContracts(anyPath: string, anyApiPath: `/api/${string}`) {
  const get = { ...none, method: 'GET' } as const
  const post = { ...none, method: 'POST' } as const
  return [
    // @ts-expect-error — a GET has no request body
    defineEndpoint({ ...get, path: '/api/x', body: z.object({ a: z.string() }) }),
    // @ts-expect-error — the path is written out, not computed
    defineEndpoint({ ...get, path: anyPath }),
    // @ts-expect-error — nor half computed
    defineEndpoint({ ...get, path: anyApiPath }),
    // @ts-expect-error — outside /api/
    defineEndpoint({ ...get, path: '/live' }),
    // @ts-expect-error — a wildcard
    defineEndpoint({ ...get, path: '/api/files/*' }),
    // @ts-expect-error — an optional parameter
    defineEndpoint({ ...get, path: '/api/files/:id?' }),
    // @ts-expect-error — a parameter with a pattern
    defineEndpoint({ ...get, path: '/api/files/:id{[0-9]+}' }),
    // @ts-expect-error — a parameter that is part of a segment
    defineEndpoint({ ...get, path: '/api/files/v:id' }),
    // @ts-expect-error — two parameters in one segment
    defineEndpoint({ ...get, path: '/api/files/:id:kind' }),
    // @ts-expect-error — a parameter without a name
    defineEndpoint({ ...get, path: '/api/files/:/x' }),
    // @ts-expect-error — a double slash
    defineEndpoint({ ...get, path: '/api/files//x' }),
    // @ts-expect-error — a slash at the end
    defineEndpoint({ ...get, path: '/api/files/' }),
    // @ts-expect-error — a fragment in the path
    defineEndpoint({ ...get, path: '/api/files#top' }),
    // @ts-expect-error — a blank in the path
    defineEndpoint({ ...get, path: '/api/my files' }),
    // @ts-expect-error — a query in the path
    defineEndpoint({ ...get, path: '/api/files?all=1' }),
    // @ts-expect-error — a member left out: `null` says there is none
    defineEndpoint({ method: 'GET', path: '/api/x', query: null, body: null }),
    // The message says which one is missing. It stands at the contract as a whole; one that blamed `path` or `body` would stand
    // on their lines, where nothing expects it.
    // @ts-expect-error — `response` left out
    defineEndpoint({
      method: 'GET',
      path: '/api/x',
      query: null,
      body: null,
    }),
    // @ts-expect-error — `body` left out
    defineEndpoint({
      method: 'POST',
      path: '/api/x',
      query: null,
      response: item,
    }),
    defineEndpoint({
      // @ts-expect-error — an unknown method, and nothing about the other members
      method: 'HEAD',
      path: '/api/x',
      query: null,
      body: null,
      response: null,
    }),
    // @ts-expect-error — a member too many: permissions stay with the route
    defineEndpoint({ ...get, path: '/api/x', permissions: ['tasks:read'] }),
    // @ts-expect-error — a copy of a contract with one part changed: another contract is written out
    defineEndpoint({ ...dropItem, path: '/api/x' }),
    // @ts-expect-error — an unknown method
    defineEndpoint({ ...none, method: 'HEAD', path: '/api/x' }),
    // @ts-expect-error — an answer that says nothing
    defineEndpoint({ ...get, path: '/api/x', response: z.unknown() }),
    // @ts-expect-error — the same, spelled `any`
    defineEndpoint({ ...get, path: '/api/x', response: z.any() }),
    // @ts-expect-error — an answer that may be left out: `.nullable()` is the form
    defineEndpoint({ ...get, path: '/api/x', response: item.optional() }),
    // @ts-expect-error — a body that says nothing
    defineEndpoint({ ...post, path: '/api/x', body: z.unknown() }),
    // @ts-expect-error — the same, spelled `any`
    defineEndpoint({ ...post, path: '/api/x', body: z.any() }),
    // @ts-expect-error — a body that may be left out
    defineEndpoint({ ...post, path: '/api/x', body: item.optional() }),
    // @ts-expect-error — a query value that is not text
    defineEndpoint({ ...get, path: '/api/x', query: z.object({ limit: z.number() }) }),
    // @ts-expect-error — nor a list of texts
    defineEndpoint({ ...get, path: '/api/x', query: z.object({ id: z.array(z.string()) }) }),
  ]
}

function rightContracts() {
  const get = { ...none, method: 'GET', path: '/api/x' } as const
  const post = { ...none, method: 'POST', path: '/api/x' } as const
  const digits = z.string().regex(/^\d+$/).transform(Number)
  return [
    defineEndpoint({ ...get, query: z.object({ limit: digits, all: z.string().optional() }) }),
    defineEndpoint({ ...get, response: item.nullable() }),
    defineEndpoint({ ...get, response: z.array(item) }),
    defineEndpoint({ ...get, response: z.record(z.string(), z.number()) }),
    defineEndpoint({ ...get, response: z.looseObject({ id: z.string() }) }),
    defineEndpoint({ ...get, response: z.string() }),
    defineEndpoint({ ...get, response: z.object({ anything: z.unknown() }) }),
    // An answer may carry defaults and transforms: both ends read what the schema gives out.
    defineEndpoint({ ...get, response: AgentSchema }),
    defineEndpoint({ ...get, response: changeNarrativeStatusSchema }),
    defineEndpoint({ ...post, body: z.union([z.string(), z.number()]) }),
    defineEndpoint({ ...post, body: item.nullable() }),
    defineEndpoint({ ...post, path: '/api/x/:id/y/:otherId/cancel' }),
    defineEndpoint({ ...post, method: 'PATCH', path: '/api/x/:id', body: item }),
  ]
}

// ---------------------------------------------------------------------------
// the route
// ---------------------------------------------------------------------------

const meta = { permissions: ['tasks:read'], tokenAccess: 'allow', summary: 'A fixture' } as const

function wrongRoutes(
  app: Hono,
  routes: ScopedRouteRegistryHandle,
  anyContract: EndpointContract,
  sizes: readonly number[],
) {
  const list = routes.registerEndpointRoute(app, listItems)
  const add = routes.registerEndpointRoute(app, addItem)
  const drop = routes.registerEndpointRoute(app, dropItem)
  const done = { id: 'a', state: 'done', size: 1 } as const

  // @ts-expect-error — a required field is missing
  add(meta, () => ({ id: 'a', state: 'done' }))
  // @ts-expect-error — the same from an async handler
  add(meta, async () => ({ id: 'a', state: 'done' }))
  // @ts-expect-error — the same inside a list
  list(meta, () => ({ items: [{ id: 'a', state: 'done' }] }))
  // @ts-expect-error — a field of another type
  add(meta, () => ({ ...done, size: '1' }))
  // @ts-expect-error — a value the enum does not have
  add(meta, () => ({ ...done, state: 'closed' }))
  // @ts-expect-error — a `Response` is not an answer
  add(meta, (c) => c.json(done))
  // @ts-expect-error — nor an awaited one
  add(meta, async (c) => c.json(done))
  // @ts-expect-error — not where the answer is any JSON object either
  routes.registerEndpointRoute(app, anyObject)(meta, (c) => c.json(done))
  // @ts-expect-error — nor where a `Response` happens to have the declared fields
  routes.registerEndpointRoute(app, acknowledged)(meta, (c) => c.json({ ok: true }))
  // @ts-expect-error — an answer is declared and none is returned
  add(meta, () => {})
  // @ts-expect-error — nor is `null` the declared answer
  add(meta, () => null)
  // @ts-expect-error — no answer is declared and one is returned
  drop(meta, () => done)
  // @ts-expect-error — the method comes from the contract
  add({ ...meta, method: 'PUT' }, () => done)
  // @ts-expect-error — and so does the path
  add({ ...meta, path: '/api/rfc743/other' }, () => done)
  // @ts-expect-error — the contract is given once
  add({ ...meta, contract: dropItem }, () => done)
  // @ts-expect-error — without an answer there is no status to choose
  drop({ ...meta, status: 200 }, () => null)
  // @ts-expect-error — 200, 201 or 202
  add({ ...meta, status: 204 }, () => done)
  // @ts-expect-error — a path parameter the path does not have
  add(meta, (c) => ({ ...done, id: c.req.param('itemId') }))
  // @ts-expect-error — a body field the contract does not have
  add(meta, (_c, { body }) => ({ ...done, id: body.title }))
  // @ts-expect-error — a query parameter the contract does not have
  list(meta, (_c, { query }) => ({ items: [], nextCursor: query.before }))
  // @ts-expect-error — the declaration alone: a plain route needs its handler
  add(meta)
  // @ts-expect-error — the wide type is no contract: it says nothing about the answer
  routes.registerEndpointRoute(app, anyContract)(meta, (): object => ({ anything: 1 }))
  const byHand = { ...none, method: 'DELETE', path: '/api/rfc743/items/:id' } as const
  // @ts-expect-error — nor is one written on the spot: only `defineEndpoint` returns one
  routes.registerEndpointRoute(app, byHand)
  const otherPath = { ...dropItem, path: '/api/rfc743/other/:id' } as const
  // @ts-expect-error — nor a copy with another path
  routes.registerEndpointRoute(app, otherPath)(meta, () => null)
  // The same three through a function that hands the contract on: it takes any, and is judged where it is called.
  const register = <C extends EndpointContract>(contract: C) =>
    routes.registerEndpointRoute(app, contract)
  // @ts-expect-error — the wide type
  register(anyContract)(meta, (): object => ({ anything: 1 }))
  // @ts-expect-error — written on the spot
  register(byHand)
  // @ts-expect-error — a copy with another path
  register(otherPath)(meta, () => null)
  const answer = { method: 'GET', path: '/api/x', query: null, body: null } as const
  const pair = defineEndpoint({ ...answer, response: z.tuple([z.string(), z.array(z.number())]) })
  // @ts-expect-error — a tuple keeps its places
  routes.registerEndpointRoute(app, pair)(meta, () => [sizes, 'a'])
  // @ts-expect-error — and their number
  routes.registerEndpointRoute(app, pair)(meta, () => ['a'])
  const openEnd = defineEndpoint({ ...answer, response: z.tuple([z.string()]).rest(z.number()) })
  // @ts-expect-error — also with an open end: the rest are numbers
  routes.registerEndpointRoute(app, openEnd)(meta, () => ['a', 'b'])
  const json = defineEndpoint({ ...answer, response: z.object({ value: z.json() }) })
  // @ts-expect-error — next to a JSON value a required field is still required
  routes.registerEndpointRoute(app, json)(meta, () => ({}))
  // @ts-expect-error — and a function is no JSON value
  routes.registerEndpointRoute(app, json)(meta, () => ({ value: () => 1 }))
}

const renameItem = defineCommandOperation({
  id: 'rfc743.rename-item.v1',
  summary: 'Rename an item',
  permissions: ['tasks:execute'],
  publicErrors: ['not-found'],
  inputSchema: z.object({ id: z.string(), text: z.string() }).strict(),
  outputSchema: item.strict(),
  invoke: (_context: { readonly actor: string }, input) => ({
    id: input.id,
    state: 'open' as const,
    size: input.text.length,
  }),
})

function wrongOperations(
  app: Hono,
  routes: ScopedRouteRegistryHandle,
  anyContract: EndpointContract,
) {
  const add = routes.registerEndpointRoute(app, addItem)
  const drop = routes.registerEndpointRoute(app, dropItem)
  const operation = {
    descriptor: renameItem,
    tokenAccess: 'allow',
    context: () => ({ actor: 'a' }),
  } as const
  const decode = () => ({ id: 'a', text: 'b' })

  // @ts-expect-error — a required field is missing
  add({ ...operation, decode, encode: (_c, output) => ({ id: output.id, size: output.size }) })
  // @ts-expect-error — a `Response` is not an answer
  add({ ...operation, decode, encode: (c, output) => c.json(output) })
  // @ts-expect-error — a value the enum does not have
  add({ ...operation, decode, encode: (_c, output) => ({ ...output, state: 'closed' }) })
  // @ts-expect-error — no answer is declared and one is returned
  drop({ ...operation, decode, encode: (_c, output) => output })
  // @ts-expect-error — the method comes from the contract
  add({ ...operation, method: 'PUT', decode, encode: (_c, output) => output })
  // @ts-expect-error — `mapError` throws another error; it does not answer
  add({ ...operation, decode, encode: (_c, output) => output, mapError: (_e, c) => c.json({}) })
  const wide = routes.registerEndpointRoute(app, anyContract)
  // @ts-expect-error — the wide type is no contract for an operation either
  wide({ ...operation, decode, encode: (): object => ({ anything: 1 }) })
}

interface NamedAnswer {
  readonly [key: string]: number
}
interface PlainAnswer {
  readonly a: number
}
/** A JSON value type written by hand, as several schemas of the repository have it. */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
const jsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValue),
    z.record(z.string(), jsonValue),
  ]),
)
interface JsonValues {
  readonly zod: z.output<ReturnType<typeof z.json>>
  readonly hand: JsonValue
  readonly event: z.output<typeof eventRoutingValueSchema>
}

/** Answers that hold a JSON value type: it is made of lists and records of itself. */
function rightJsonRoutes(
  app: Hono,
  routes: ScopedRouteRegistryHandle,
  { zod, hand, event }: JsonValues,
  sizes: readonly number[],
) {
  const get = { ...none, method: 'GET', path: '/api/x' } as const
  const zodTop = defineEndpoint({ ...get, response: z.json() })
  routes.registerEndpointRoute(app, zodTop)(meta, () => zod)
  routes.registerEndpointRoute(app, zodTop)(meta, async () => ({ a: [1, { b: null }] }))
  const zodNested = defineEndpoint({
    ...get,
    response: z.object({ value: z.json(), list: z.array(z.json()), more: z.json().optional() }),
  })
  routes.registerEndpointRoute(app, zodNested)(meta, () => ({ value: zod, list: [zod, [1, 'x']] }))
  const handTop = defineEndpoint({ ...get, response: jsonValue })
  routes.registerEndpointRoute(app, handTop)(meta, () => hand)
  const handNested = defineEndpoint({ ...get, response: z.object({ value: jsonValue }) })
  routes.registerEndpointRoute(app, handNested)(meta, async () => ({ value: hand }))
  const eventTop = defineEndpoint({ ...get, response: eventRoutingValueSchema })
  routes.registerEndpointRoute(app, eventTop)(meta, () => event)
  const eventNested = defineEndpoint({
    ...get,
    response: z.object({ rules: z.array(z.object({ equals: eventRoutingValueSchema })) }),
  })
  routes.registerEndpointRoute(app, eventNested)(meta, () => ({ rules: [{ equals: event }] }))

  const pair = defineEndpoint({ ...get, response: z.tuple([z.string(), z.array(z.number())]) })
  routes.registerEndpointRoute(app, pair)(meta, () => ['a', sizes])
  const held: readonly [string, readonly number[]] = ['a', sizes]
  routes.registerEndpointRoute(app, pair)(meta, () => held)
  // read-only at every depth: rows that hold a read-only list, a list of lists
  const rows: readonly { readonly id: string; readonly tags: readonly string[] }[] = []
  const grid: readonly (readonly number[])[] = [sizes]
  const deep = defineEndpoint({
    ...get,
    response: z.object({
      rows: z.array(z.object({ id: z.string(), tags: z.array(z.string()) })),
      grid: z.array(z.array(z.number())),
    }),
  })
  routes.registerEndpointRoute(app, deep)(meta, () => ({ rows, grid }))
  const openEnd = defineEndpoint({ ...get, response: z.tuple([z.string()]).rest(z.json()) })
  routes.registerEndpointRoute(app, openEnd)(meta, () => ['a', 1, zod])
}

function rightRoutes(
  app: Hono,
  routes: ScopedRouteRegistryHandle,
  readonlyItems: readonly z.output<typeof item>[],
) {
  const list = routes.registerEndpointRoute(app, listItems)
  // literals, a promise of one, read-only lists as ports return them, an optional field present or absent
  list(meta, () => ({ items: [{ id: 'a', state: 'done', size: 1 }] }))
  list(meta, async () => ({ items: [{ id: 'a', state: 'done', size: 1 }], nextCursor: 'b' }))
  list(meta, () => ({ items: readonlyItems }))
  list({ ...meta, status: 202 }, async (_c, { query }) => ({
    items: readonlyItems,
    nextCursor: query.after,
  }))

  routes.registerEndpointRoute(app, addItem)({ ...meta, status: 201 }, (c, { body }) => ({
    id: c.req.param('noteId'),
    state: body.tags.length === 0 ? 'open' : 'done',
    size: body.text.length,
  }))
  routes.registerEndpointRoute(app, dropItem)(meta, async () => null)
  routes.registerEndpointRoute(app, acknowledged)(meta, () => ({ ok: true }))

  const get = { ...none, method: 'GET', path: '/api/x' } as const
  const union = defineEndpoint({
    ...get,
    response: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), a: z.string() }),
      z.object({ kind: z.literal('b'), b: z.number() }),
    ]),
  })
  routes.registerEndpointRoute(app, union)(meta, (c) =>
    c.req.query('b') === undefined ? { kind: 'a', a: 'x' } : { kind: 'b', b: 1 },
  )
  const nullable = defineEndpoint({ ...get, response: item.nullable() })
  routes.registerEndpointRoute(app, nullable)(meta, () => null)
  routes.registerEndpointRoute(app, nullable)(meta, () => readonlyItems[0] ?? null)
  const text = defineEndpoint({ ...get, response: z.string() })
  routes.registerEndpointRoute(app, text)(meta, () => 'x')
  const count = defineEndpoint({ ...get, response: z.number() })
  routes.registerEndpointRoute(app, count)(meta, async () => 1)
  const byName = defineEndpoint({ ...get, response: z.record(z.string(), z.number()) })
  routes.registerEndpointRoute(app, byName)(meta, (): NamedAnswer => ({ a: 1 }))
  // A value typed by an `interface` has no index signature: it is spread once.
  const plain: PlainAnswer = { a: 1 }
  routes.registerEndpointRoute(app, byName)(meta, () => ({ ...plain }))
  const loose = defineEndpoint({ ...get, response: z.looseObject({ a: z.number() }) })
  routes.registerEndpointRoute(app, loose)(meta, () => ({ ...plain, more: 'x' }))
  const agent = defineEndpoint({ ...get, response: AgentSchema })
  routes.registerEndpointRoute(app, agent)(meta, () => AgentSchema.parse({}))
  const narrative = defineEndpoint({ ...get, response: changeNarrativeStatusSchema })
  routes.registerEndpointRoute(app, narrative)(meta, () => ({ status: 'generating', startedAt: 1 }))

  // A function that hands a contract on takes any of them, for a plain route and for an operation.
  const register = <C extends EndpointContract>(contract: C) =>
    routes.registerEndpointRoute(app, contract)
  register(dropItem)(meta, async () => null)
  register(addItem)({
    descriptor: renameItem,
    tokenAccess: 'allow',
    context: () => ({ actor: 'a' }),
    decode: (c, { body }) => ({ id: c.req.param('id'), text: body.text }),
    encode: (_c, output) => output,
  })

  routes.registerEndpointRoute(
    app,
    addItem,
  )({
    descriptor: renameItem,
    tokenAccess: 'allow',
    status: 201,
    context: () => ({ actor: 'a' }),
    decode: (c, { body }) => ({ id: c.req.param('id'), text: body.text }),
    encode: (c, output) => ({ ...output, id: c.req.param('noteId') }),
    mapError: (error) => {
      throw error
    },
  })
}

// ---------------------------------------------------------------------------
// what the types say
// ---------------------------------------------------------------------------

function derivedTypes(context: Context) {
  same<Same<PathParamName<'/api/x/:id/y/:otherId'>, 'id' | 'otherId'>>()
  same<Same<PathParamName<'/api/x'>, never>>()
  // The handler receives the default filled in.
  same<Same<EndpointInput<typeof addItem>['body'], { text: string; tags: string[] }>>()
  same<Same<EndpointInput<typeof dropItem>, { readonly query: null; readonly body: null }>>()
  same<Same<EndpointResponse<typeof dropItem>, null>>()
  return context
}

describe('RFC-743 — the compiler holds a route against its contract', () => {
  test('the forms are resident; the type check judges them', () => {
    const forms = [
      wrongContracts,
      rightContracts,
      wrongRoutes,
      wrongOperations,
      rightRoutes,
      rightJsonRoutes,
      derivedTypes,
    ]
    expect(forms.map((form) => typeof form)).toEqual(forms.map(() => 'function'))
    expect(rightContracts()).toHaveLength(13)
  })
})
