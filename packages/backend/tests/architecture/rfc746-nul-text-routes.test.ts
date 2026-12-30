// RFC-746 D — a NUL character (U+0000) in what a caller sends is answered 422 `text-nul-character`, with its place named,
// before a handler reads or writes anything. Before, SQLite stored it (201) and PostgreSQL answered 500; one row that held
// it stopped every later move to PostgreSQL.
//
// `registerRoute` puts the check into the chain of every route, so a new route is checked without doing anything for it.
// This file asks the composed application, route by route, whether that is so, and holds the only two lists of places that
// take the character on purpose. A third entry is a decision: it needs a reason somebody can disagree with.

import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { Hono } from 'hono'
import { mountCrewStationEventRoutes } from '@/modules/integration/inbound/http/crewstationEvents'
import { DomainError } from '@/platform/errors/domainErrors'
import { errorHandler } from '@/platform/http/errorResponse'
import type { NulTextException } from '@/platform/http/nulText'
import { allRouteMeta, RouteMetaError, type RouteMeta } from '@/platform/http/routeRegistry'
import { verifiedBodyLimit } from '@/platform/http/verifiedBodyLimit'
import { buildContractHarness, reqAsAdmin } from '../contracts/harness'
import { useScopedRouteRegistry } from '../helpers/scopedRouteRegistry'
import { backendUnits } from './census'

const REPO = resolve(import.meta.dir, '../../../..')

/** Nothing a caller typed: the bytes of a file, or what another program sent and will send again. */
const TAKEN_AS_THEY_ARE: Readonly<Record<string, string>> = {
  'POST /api/code/mission-input-uploads': 'the body is the bytes of a file',
  'POST /api/digital-employee-input-uploads': 'the body is the bytes of a file',
  'POST /integrations/crewstation/events':
    'the platform wrote the event and sends it again until it is taken',
  'POST /webhooks/:provider/:urlToken':
    'a code host wrote the delivery and can change nothing about it; its signature is over the bytes as they came',
}

const ANCHOR =
  'an anchor repeats the text of the reviewed document, which the reviewer cannot change'

/** Texts an agent or a model wrote, which a page sends back unchanged: refused, the person could never answer. */
const FIELDS_A_PAGE_SENDS_BACK: Readonly<Record<string, readonly [readonly string[], string]>> = {
  'POST /api/clarify/:nodeRunId/answers': [
    [
      'answers.*.questionId',
      'answers.*.selectedOptionLabels.*',
      'questionIds.*',
      'resubmitQuestionIds.*',
    ],
    'the page sends back the question ids and option texts an agent wrote; refused, such an option could never be chosen',
  ],
  'POST /api/clarify/:nodeRunId/followup': [
    ['parentQuestionId', 'categoryPath.*'],
    'the page sends back the id and the category an agent gave the question; whoever asks cannot see or change them',
  ],
  'POST /api/code/missions/:id/answers': [
    ['answers.*.questionId'],
    'the page sends back the question id an agent wrote; whoever answers cannot change it',
  ],
  'POST /api/intent-sessions/:id/answers': [
    ['answers.*.id', 'answers.*.picked.*'],
    'the page sends back the question ids and option texts the model wrote; they have to match the stored ones exactly',
  ],
  'POST /api/intent-sessions/:id/current-action': [
    ['answers.*.id', 'answers.*.picked.*', 'decisions.*.name'],
    'the page sends back question ids, option texts and resource names the model wrote; they have to match the stored ones exactly',
  ],
  'POST /api/intent-sessions/:id/mount-approvals': [
    ['decisions.*.name'],
    'the page sends back the resource names the model suggested; they have to match the stored ones exactly',
  ],
  'POST /api/reviews/:nodeRunId/comments': [
    ['anchor.selectedText', 'anchor.contextBefore', 'anchor.contextAfter'],
    ANCHOR,
  ],
  'POST /api/reviews/:nodeRunId/decision': [
    [
      'comments.*.anchor.selectedText',
      'comments.*.anchor.contextBefore',
      'comments.*.anchor.contextAfter',
    ],
    ANCHOR,
  ],
  'PUT /api/clarify/:nodeRunId/draft': [
    ['questionId'],
    'the page sends back the question id an agent wrote; whoever answers cannot change it',
  ],
}

/** The page sends the launch form's JSON as a file, so its content is looked at like a text field. */
const JSON_SENT_AS_A_FILE: Readonly<Record<string, readonly string[]>> = {
  'POST /api/agents/:id/tasks': ['payload'],
  'POST /api/tasks': ['payload'],
}

const keyOf = (meta: Pick<RouteMeta, 'method' | 'path'>): string => `${meta.method} ${meta.path}`

/** The route's path with `values` for the parameters it names and `x` for the others, a wildcard included. */
function address(path: string, values: Readonly<Record<string, string>>): string {
  return path
    .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, name: string) => values[name] ?? 'x')
    .replace('*', values['*'] ?? 'x')
}

/** The routes of the standalone daemon, and the one a hosted deployment adds that is on a list here. */
async function composedApplication() {
  const registry = useScopedRouteRegistry({ reset: true })
  const harness = await buildContractHarness()
  mountCrewStationEventRoutes(new Hono(), {
    ingress: {
      receive: () => {
        throw new Error('no event is sent here')
      },
    },
    decode: () => {
      throw new Error('no event is sent here')
    },
    verifySource: async () => false,
  })
  return { harness, registry, routes: allRouteMeta() }
}

interface Refusal {
  readonly code?: string
  readonly details?: { readonly field?: string }
}

async function refusedField(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as Refusal
  return response.status === 422 && body.code === 'text-nul-character'
    ? String(body.details?.field)
    : `${response.status} ${body.code ?? ''}`
}

describe('RFC-746 — every route refuses a NUL character', () => {
  test('the places that take one are these, for these reasons', async () => {
    const { routes } = await composedApplication()
    const accepting = routes.flatMap((meta) =>
      meta.acceptsNul === undefined ? [] : [[keyOf(meta), meta.acceptsNul] as const],
    )
    const all: Record<string, string> = {}
    const some: Record<string, readonly [readonly string[], string]> = {}
    for (const [route, { fields, reason }] of accepting) {
      if (fields === 'everything') all[route] = reason
      else some[route] = [fields, reason]
    }
    expect(all).toEqual({ ...TAKEN_AS_THEY_ARE })
    expect(some).toEqual({ ...FIELDS_A_PAGE_SENDS_BACK } as never)
    expect(
      Object.fromEntries(
        routes.flatMap((meta) =>
          meta.jsonFormParts === undefined ? [] : [[keyOf(meta), meta.jsonFormParts]],
        ),
      ),
    ).toEqual({ ...JSON_SENT_AS_A_FILE } as never)
  })

  test('in a query value and in every path parameter, before the route looks anything up', async () => {
    const { harness, routes } = await composedApplication()
    const checked = routes.filter((meta) => TAKEN_AS_THEY_ARE[keyOf(meta)] === undefined)
    expect(checked.length).toBeGreaterThan(400)
    const wrong: string[] = []
    const ask = async (meta: RouteMeta, path: string, expected: string): Promise<void> => {
      const answer = await refusedField(await reqAsAdmin(harness.app, meta.method, path))
      if (answer !== expected) wrong.push(`${meta.method} ${path}: ${answer}, not ${expected}`)
    }
    // Whether a task is visible is decided before its routes are reached, by a check that calls the task `id`, whatever
    // the route calls it, and knows no other parameter.
    const named = (meta: RouteMeta, name: string, index: number): string =>
      meta.path.startsWith('/api/tasks/:') ? (index === 0 ? 'id' : 'path') : name
    for (const meta of checked) {
      await ask(meta, `${address(meta.path, {})}?probe=a%00b`, 'probe')
      for (const [index, [, name]] of [
        ...meta.path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g),
      ].entries())
        await ask(meta, address(meta.path, { [name!]: 'a%00b' }), named(meta, name!, index))
      // What a wildcard matched has no name of its own.
      if (meta.path.includes('*')) await ask(meta, address(meta.path, { '*': 'a%00b' }), 'path')
    }
    expect(wrong).toEqual([])
  }, 60_000)

  test('in the body, after the gate and before the handler', async () => {
    const { harness, routes } = await composedApplication()
    const checked = routes.filter(
      (meta) => meta.method !== 'GET' && TAKEN_AS_THEY_ARE[keyOf(meta)] === undefined,
    )
    expect(checked.length).toBeGreaterThan(150)
    const wrong: string[] = []
    for (const meta of checked) {
      const path = address(meta.path, {})
      const response = await reqAsAdmin(harness.app, meta.method, path, { probe: 'a\u0000b' })
      const answer = await refusedField(response)
      if (answer !== 'probe') wrong.push(`${meta.method} ${path}: ${answer}`)
    }
    expect(wrong).toEqual([])
  }, 60_000)
})

describe('RFC-746 — what the check does to a request', () => {
  /** One route on an application of its own; `seen` is what reached the handler. */
  function probe(
    options: {
      readonly acceptsNul?: NulTextException
      readonly jsonFormParts?: readonly string[]
      readonly maxSize?: number
      readonly read?: (request: Request, form: () => Promise<FormData>) => Promise<unknown>
    } = {},
  ) {
    const app = new Hono()
    app.onError(errorHandler)
    const seen: unknown[] = []
    useScopedRouteRegistry().registerRoute(
      app,
      {
        method: 'POST',
        path: '/probe',
        permissions: [],
        publicReason: 'a route of this test',
        tokenAccess: 'allow',
        summary: 'Take a body',
        ...(options.acceptsNul === undefined ? {} : { acceptsNul: options.acceptsNul }),
        ...(options.jsonFormParts === undefined ? {} : { jsonFormParts: options.jsonFormParts }),
      },
      ...(options.maxSize === undefined
        ? []
        : [
            verifiedBodyLimit({
              maxSize: options.maxSize,
              tooLarge: () => new DomainError('probe-too-large', 'too large', 'payload-too-large'),
            }),
          ]),
      async (c) => {
        const form = () => c.req.formData() as unknown as Promise<FormData>
        seen.push(
          options.read === undefined ? await c.req.json() : await options.read(c.req.raw, form),
        )
        return c.json({ ok: true })
      },
    )
    const send = async (body: string | Uint8Array<ArrayBuffer> | FormData, type?: string) =>
      app.request('/probe', {
        method: 'POST',
        body,
        ...(type === undefined ? {} : { headers: { 'content-type': type } }),
      })
    return { app, seen, send, json: (body: string) => send(body, 'application/json') }
  }

  test('a body without the character reaches the handler, readable as JSON and as the same bytes', async () => {
    const asJson = probe()
    expect((await asJson.json('{ "a": "x",\n "b": [1] }')).status).toBe(200)
    expect(asJson.seen).toEqual([{ a: 'x', b: [1] }])

    const bytes = new Uint8Array([0, 255, 10, 0, 65])
    const asBytes = probe({ read: async (raw) => [...new Uint8Array(await raw.arrayBuffer())] })
    expect((await asBytes.send(bytes, 'application/octet-stream')).status).toBe(200)
    expect(asBytes.seen).toEqual([[...bytes]])
  })

  test('the answer names the place, and the handler is not reached', async () => {
    const { json, seen } = probe()
    const response = await json(
      JSON.stringify({ definition: { inputs: [{ label: 'boom\u0000bang' }] } }),
    )
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      ok: false,
      code: 'text-nul-character',
      message:
        'field \'definition.inputs.0.label\' contains the NUL character (U+0000), which text cannot hold: "boom␀bang"',
      details: {
        field: 'definition.inputs.0.label',
        near: 'boom␀bang',
        issues: [
          {
            path: ['definition', 'inputs', 0, 'label'],
            message: 'contains the NUL character (U+0000): "boom␀bang"',
          },
        ],
      },
    })
    expect(seen).toEqual([])
  })

  test('the six characters after an escaped backslash are plain text; a broken body is the handler’s to answer', async () => {
    const plain = probe()
    expect((await plain.json('{"a":"\\\\u0000"}')).status).toBe(200)
    expect(plain.seen).toEqual([{ a: '\\u0000' }])

    const broken = probe({ read: (raw) => raw.text() })
    expect((await broken.json('{"a":"\\u0000"')).status).toBe(200)
    expect(broken.seen).toEqual(['{"a":"\\u0000"'])
  })

  test('a request without a body still has none for the handler, and one with an empty body still has that', async () => {
    // A route may take the absence for an answer of its own: a hosted backup is asked for that way.
    const { app, seen } = probe({
      read: async (raw) => [raw.body === null, await raw.text()],
    })
    for (const init of [{}, { headers: { 'content-type': 'application/json' } }, { body: '' }])
      expect((await app.request('/probe', { method: 'POST', ...init })).status).toBe(200)
    expect(seen).toEqual([
      [true, ''],
      [true, ''],
      [false, ''],
    ])
  })

  test('the size limit of a route answers before the text is looked at', async () => {
    const { json, seen } = probe({ maxSize: 40 })
    const refused = await json(JSON.stringify({ a: `\u0000${'x'.repeat(60)}` }))
    expect([refused.status, ((await refused.json()) as Refusal).code]).toEqual([
      413,
      'probe-too-large',
    ])
    expect((await json('{"a":"small"}')).status).toBe(200)
    expect(seen).toEqual([{ a: 'small' }])
  })

  test('only the listed members are taken as they are', async () => {
    const { json, seen } = probe({
      acceptsNul: { fields: ['answers.*.questionId'], reason: 'a page sends it back' },
    })
    const taken = { answers: [{ questionId: 'q\u0000', text: 'fine' }] }
    expect((await json(JSON.stringify(taken))).status).toBe(200)
    expect(seen).toEqual([taken])
    const refused = await json(
      JSON.stringify({ answers: [{ questionId: 'q\u0000', text: 't\u0000' }] }),
    )
    expect(await refusedField(refused)).toBe('answers.0.text')
    const deeper = await json(JSON.stringify({ answers: [{ questionId: { x: '\u0000' } }] }))
    expect(await refusedField(deeper)).toBe('answers.0.questionId.x')
  })

  test('an exception that names no field or no reason cannot be declared', () => {
    expect(() => probe({ acceptsNul: { fields: ['a'], reason: ' ' } })).toThrow(RouteMetaError)
    expect(() => probe({ acceptsNul: { fields: [], reason: 'because' } })).toThrow(RouteMetaError)
  })

  test('a form is parsed once; its files arrive as they were sent', async () => {
    let parsed = 0
    const read = async (_: Request, form: () => Promise<FormData>) => {
      const fields = await form()
      const file = fields.get('files') as unknown as File
      return { title: fields.get('title'), file: await file.text() }
    }
    const { app, seen } = probe({ read, jsonFormParts: ['payload'] })
    const form = new FormData()
    form.append('title', 'fine')
    // JSON inside an uploaded file is the file's content.
    form.append('files', new File(['{"a":"\\u0000"}\u0000'], 'data.json'))
    const request = new Request('http://localhost/probe', { method: 'POST', body: form })
    const original = request.formData.bind(request)
    Object.defineProperty(request, 'formData', {
      value: () => {
        parsed += 1
        return original()
      },
    })
    expect((await app.request(request)).status).toBe(200)
    expect(seen).toEqual([{ title: 'fine', file: '{"a":"\\u0000"}\u0000' }])
    expect(parsed).toBe(1)
  })

  test('JSON that calls itself a form without being one still reaches the handler, and is checked', async () => {
    const { send, seen } = probe()
    expect((await send('{"a":"x"}', 'multipart/form-data')).status).toBe(200)
    expect(seen).toEqual([{ a: 'x' }])
    expect(await refusedField(await send('{"a":"\\u0000"}', 'multipart/form-data'))).toBe('a')
  })

  test('a form’s texts are checked, and the JSON in them, sent as a text or as a file', async () => {
    const { send, seen } = probe({ read: async () => null, jsonFormParts: ['payload'] })
    const payload = JSON.stringify({ name: 'a\u0000b' })
    const formOf = (name: string, value: string | File): FormData => {
      const form = new FormData()
      form.append(name, value)
      return form
    }
    const answers = [
      await send(formOf('title', 'a\u0000b')),
      await send(formOf('decisions', payload)),
      await send(formOf('payload', payload)),
      await send(formOf('payload', new File([payload], 'payload.json'))),
    ]
    expect(await Promise.all(answers.map(refusedField))).toEqual([
      'title',
      'decisions.name',
      'payload.name',
      'payload.name',
    ])
    expect(seen).toEqual([])
  })
})

describe('RFC-746 — a form is read the way the check leaves it', () => {
  /** A second parse would hold every uploaded file twice, and a read body cannot be parsed again at all. */
  const parsesAgain = (text: string): boolean => /\braw\.formData\(/.test(text)
  const units = backendUnits(REPO)

  test('no handler parses the raw request', () => {
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(units.filter((unit) => parsesAgain(unit.text)).map((unit) => unit.path)).toEqual([])
    expect(parsesAgain('const form = await c.req.raw.formData()')).toBe(true)
  })
})
