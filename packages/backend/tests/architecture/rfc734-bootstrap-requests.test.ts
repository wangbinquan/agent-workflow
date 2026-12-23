// RFC-734 — negative controls for `bootstrapRequests.ts`: `bootstrap/` hands a request on, it reads nothing of it and
// builds no answer (RFC-733 design §1.1). The scan of the real tree is in `rfc629-shared-program-guards.test.ts`.
// The design gate found that the first version, a list of forbidden forms, let a function through that takes
// `Pick<Request, 'method' | 'url'>`: the natural way for a decision to come back. It is a list of allowed forms now, and
// every form the gate tried is a case below.
import { describe, expect, test } from 'bun:test'
import { nodeRunOrderVirtualProgram } from '../helpers/rfc629SharedProgramRules'
import { requestDecisions } from './bootstrapRequests'

const LIBRARY = {
  '/lib/globals.d.ts':
    'type Pick<T, K extends keyof T> = { [P in K]: T[P] }\n' +
    'type Readonly<T> = { readonly [P in keyof T]: T[P] }\n' +
    'interface AbortSignal { aborted: boolean }\n' +
    'interface Request { method: string; url: string; headers: object; body: object; signal: AbortSignal; json(): unknown; text(): string }\n' +
    'interface Response { status: number; json(): unknown; text(): string }\n' +
    'declare var Request: { new (from: string | Request, init?: object): Request }\n' +
    'declare var Response: { new (body?: unknown, init?: object): Response; json(value: unknown): Response; redirect(url: string): Response }\n' +
    'declare var Reflect: { get(target: object, key: string): unknown }\n' +
    'declare var Object: { entries(value: {}): unknown }\n' +
    'declare var Bun: { serve(options: object): unknown }\n',
  '/node_modules/hono/context.d.ts':
    'declare class HonoRequest { method: string; path: string; raw: Request; json(): unknown }\n' +
    'declare class Context { req: HonoRequest; res: Response; json(value: unknown): Response; text(value: string): Response; body(value: string): Response }\n' +
    'declare class HTTPException { constructor(status: number) }\n' +
    'declare class Hono { fetch(request: Request): Response; use(handler: (c: Context) => unknown): void; routes: { method: string; path: string } }\n' +
    'declare function getPath(request: Request): string\n' +
    'declare function getCookie(c: Context, name: string): string\n',
  // A module's step may take what it needs of a request; that is what it is there for.
  '/src/modules/steps.ts':
    'declare function admits(request: Pick<Request, "method" | "url">): boolean\n' +
    'declare function step(c: Context): unknown\n',
}

function decisionsIn(body: string): string[] {
  const program = nodeRunOrderVirtualProgram({
    ...LIBRARY,
    '/probe.ts':
      'declare const request: Request\n' +
      'declare const c: Context\n' +
      'declare const app: Hono\n' +
      'declare const child: { stdout: object }\n' +
      `${body}\nexport {}\n`,
  })
  return requestDecisions(program.getSourceFile('/probe.ts')!, program.getTypeChecker())
}

describe('RFC-734 what bootstrap/ may not do with a request', () => {
  const reported: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ['reads its method', "export const get = request.method === 'GET'", ['request.method']],
    ['reads its URL by name', "export const url = request['url']", ["request['url']"]],
    ['reads its headers', 'export const headers = request.headers', ['request.headers']],
    [
      'reads its body',
      'export const all = [request.body, request.json(), request.text()]',
      ['request.body', 'request.json', 'request.text'],
    ],
    [
      'reads it under another name and without an annotation',
      'export const handlers: { serve(request: Request): string } = { serve: (it) => it.url }',
      ['it.url'],
    ],
    [
      'keeps it under another name',
      'const same = request; export const url = same.url',
      ['same = request', 'same.url'],
    ],
    [
      'reads it through an assertion',
      'export const url = (request as object as { url: string }).url',
      ['(request as object as { url: string }).url'],
    ],
    ['reads one that may be absent', 'export const url = (it?: Request) => it?.url', ['it?.url']],
    [
      'reads one whose type is a parameter',
      'export const url = <R extends Request>(it: R) => it.url',
      ['it.url'],
    ],
    [
      'takes it apart in a parameter',
      'export const get = ({ method, url }: Request) => method + url',
      ['{ method, url }'],
    ],
    [
      'takes it apart in a declaration',
      'const { headers: sent } = request; export const headers = sent',
      ['{ headers: sent } = request'],
    ],
    [
      'takes it apart in an assignment',
      'let method: string; ({ method } = request); export const get = method',
      ['{ method } = request'],
    ],
    ['copies it', 'export const copy = { ...request }', ['...request']],
    [
      'copies it into another request',
      "export const copy = new Request(request, { method: 'GET' })",
      ["copy = new Request(request, { method: 'GET' })", "new Request(request, { method: 'GET' })"],
    ],
    ['puts it into an object', 'export const kept = { request }', ['request']],
    [
      'hands it to its own function by a part of its type',
      "const get = (it: Pick<Request, 'method' | 'url'>) => it.method; export const answer = get(request)",
      ["it: Pick<Request, 'method' | 'url'>", 'get(request)'],
    ],
    [
      'hands it to its own function as anything',
      'const get = (it: unknown) => it; export const answer = get(request)',
      ['get(request)'],
    ],
    [
      'has a function that takes a part of one, without a request in sight',
      "export const get = ({ method }: { readonly method: string }) => method === 'GET'",
      ['{ method }: { readonly method: string }'],
    ],
    [
      'the same behind a type parameter',
      'export const get = <R extends { method: string }>(it: R) => it.method',
      ['it: R'],
    ],
    [
      'the same with the wrapped type',
      'export const get = (it?: Readonly<Request>) => it?.method',
      ['it?: Readonly<Request>'],
    ],
    [
      'the same for a context',
      'app.use((it: { req: { path: string } }) => it.req.path)',
      ['it: { req: { path: string } }'],
    ],
    [
      'reads one of a derived type',
      'interface Named extends Request { user: string }; export const url = (it: Named) => it.url',
      ['it.url'],
    ],
    [
      'has a library read it',
      "export const all = [Reflect.get(request, 'method'), Object.entries(request), getPath(request), getCookie(c, 'session')]",
      [
        "Reflect.get(request, 'method')",
        'Object.entries(request)',
        'getPath(request)',
        "getCookie(c, 'session')",
      ],
    ],
    [
      'walks over it',
      'export const keys = () => { for (const key in request) return key }',
      ['for (const key in request) return key'],
    ],
    [
      'answers by path and method before the application is asked',
      "Bun.serve({ routes: { '/health': (it: Request) => app.fetch(it) } })",
      ["routes: { '/health': (it: Request) => app.fetch(it) }"],
    ],
    ["reads the request of Hono's context", 'export const path = c.req.path', ['c.req.path']],
    ['the same by name', "export const path = c['req'].path", ["c['req'].path"]],
    [
      'takes the request out of the context',
      'app.use(({ req }) => req.path)',
      ['{ req }', 'req.path'],
    ],
    [
      'answers through the context',
      "export const answers = [c.json({}), c.text(''), c.body('')]",
      ['c.json', 'c.text', 'c.body'],
    ],
    [
      'builds a response',
      "export const refused = new Response('', { status: 503 })",
      ["new Response('', { status: 503 })"],
    ],
    [
      'builds one with a static method',
      "export const answers = [Response.json({}), Response.redirect('/')]",
      ['Response.json', 'Response.redirect'],
    ],
    ['takes the static method out', 'export const { json } = Response', ['{ json } = Response']],
    [
      'builds one of a derived class',
      'class Refusal extends Response {}; export const refused = new Refusal()',
      ['Response', 'new Refusal()'],
    ],
    [
      "throws Hono's answer",
      'export const refuse = () => { throw new HTTPException(503) }',
      ['new HTTPException(503)'],
    ],
  ]
  for (const [what, code, expected] of reported)
    test(`reported: ${what}`, () => {
      expect(decisionsIn(code)).toEqual([...expected])
    })

  const allowed: ReadonlyArray<readonly [string, string]> = [
    ['a request that is handed on', 'export const answer = app.fetch(request)'],
    ['a context that is handed on', 'app.use((it) => step(it))'],
    [
      "a request handed to a module's step that takes a part of it",
      'export const admitted = admits(request)',
    ],
    [
      "a request handed to bootstrap's own function as a request",
      'const hand = (it: Request) => app.fetch(it); export const answer = hand(request)',
    ],
    ['one of two requests', 'export const answer = (it?: Request) => app.fetch(it ?? request)'],
    ['a cancellation', 'export const stop = (options: { signal: AbortSignal }) => options.signal'],
    ['what kind of answer came', 'export const answered = (it: unknown) => it instanceof Response'],
    [
      'the answer of a request that was handed on',
      'export const status = app.fetch(request).status',
    ],
    [
      'the route table of the application',
      'export const route = app.routes.method + app.routes.path',
    ],
    ['a stream read as text', 'export const output = new Response(child.stdout).text()'],
  ]
  for (const [what, code] of allowed)
    test(`not reported: ${what}`, () => {
      expect(decisionsIn(code)).toEqual([])
    })

  test('not reported: a type of the repository that only shares the name', () => {
    const program = nodeRunOrderVirtualProgram({
      ...LIBRARY,
      '/probe.ts':
        'interface Request { database: string }\n' +
        'export const kind = (request: Request) => request.database\n',
    })
    expect(requestDecisions(program.getSourceFile('/probe.ts')!, program.getTypeChecker())).toEqual(
      [],
    )
  })
})
