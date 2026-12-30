// RFC-743 (design §3.2, 3 to 8) — the endpoint contracts in `packages/shared/src/api/` and who uses them.
//
// A contract is worth writing only while both ends read it. Locked here, for every export of that folder:
// ③ it is a contract, its name ends in `Endpoint`, and exactly one entry of `contracts/registry.ts` refers to it;
// ④ it is written as `defineEndpoint({…})` (the type rules hold nothing else), its path has lower-case hyphenated segments and
//    parameters of different names;
// ⑤ what it takes and what it answers survives JSON: no `Date`, `Map`, `Set`, `bigint`, `NaN` and the like at any depth;
// ⑦ the page's production code imports it as a value.
// Of the three packages: ⑧ nothing outside that folder names `defineEndpoint`. A call and a registration take only what that
// function returned, unchanged (the compiler sees to it), so, but for the detours of RFC-743 design §3.4, this is the one way
// left to write a contract none of the above sees.
// And of the backend: ⑥ only `platform/http/endpointRoute.ts` puts a contract on a route. Written by hand next to
// `registerRoute`, it would make the oracle green while nothing checks the handler's answer.
//
// ① and ② (every new endpoint has a contract or a reason; the route is bound to the entry's contract) ask the composed
// application, in `rfc317-route-contract-oracle.test.ts`.
//
// Coverage: every source file of the three packages. What it cannot see is in RFC-743 design §3.4.
import { describe, expect, test } from 'bun:test'
import { basename, resolve } from 'node:path'
import ts from 'typescript'
import { z } from 'zod'
import { defineEndpoint, type EndpointContract } from '@agent-workflow/shared/api/endpoint'
import { ENDPOINTS, type EndpointSpec } from '../contracts/registry'
import {
  backendUnits,
  mayName,
  packageSrcUnits,
  packageUnits,
  sourceUnit,
  type SourceUnit,
} from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const API = 'packages/shared/src/api/'
const API_SPECIFIER = '@agent-workflow/shared/api/'
const ENDPOINT_ROUTE = 'packages/backend/src/platform/http/endpointRoute.ts'
/** The first scan reads and parses every production file. */
const CORPUS_TIMEOUT = 30_000

/** `packages/shared/src/api/<module>.ts` files, without the one that defines what a contract is. */
const contractUnits = (): SourceUnit[] =>
  packageUnits(REPO_ROOT, API).filter((unit) => unit.path !== `${API}endpoint.ts`)

/** One exported value: `<file>#<name>`. */
interface Exported {
  readonly id: string
  readonly value: unknown
}

async function exportedContracts(): Promise<Exported[]> {
  const found: Exported[] = []
  for (const unit of contractUnits()) {
    const file = basename(unit.path, '.ts')
    // By the specifier everybody uses, so that the values are the ones the registry and the routes hold.
    const module = (await import(`${API_SPECIFIER}${file}`)) as Record<string, unknown>
    for (const [name, value] of Object.entries(module)) found.push({ id: `${file}#${name}`, value })
  }
  return found
}

const isContract = (value: unknown): value is EndpointContract =>
  typeof value === 'object' &&
  value !== null &&
  ['method', 'path', 'query', 'body', 'response'].every((member) => Object.hasOwn(value, member))

// ── ③ ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function entryProblems(exported: readonly Exported[], entries: readonly EndpointSpec[]): string[] {
  const values = new Set(exported.map(({ value }) => value))
  return [
    ...exported.flatMap(({ id, value }) => {
      if (!isContract(value)) return [`${id}: not a contract`]
      const count = entries.filter((entry) => entry.contract === value).length
      return [
        ...(id.endsWith('Endpoint') ? [] : [`${id}: its name does not end in Endpoint`]),
        ...(count === 1 ? [] : [`${id}: ${count} entries refer to it, not one`]),
      ]
    }),
    ...entries
      .filter((entry) => entry.contract !== undefined && !values.has(entry.contract))
      .map((entry) => `${entry.method} ${entry.path}: its contract is not exported from ${API}`),
  ]
}

// ── ④ ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Exports of a contract file that are not `export const <name> = defineEndpoint(…)`. */
function otherExports(unit: SourceUnit): string[] {
  const file = basename(unit.path, '.ts')
  const isExported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
  return unit.source.statements.flatMap((statement) => {
    const refused = `${file}: ${statement.getText(unit.source).split('\n')[0]}`
    if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) return [refused]
    if (!isExported(statement)) return []
    if (!ts.isVariableStatement(statement)) return [refused]
    return statement.declarationList.declarations
      .filter(
        ({ initializer }) =>
          initializer === undefined ||
          !ts.isCallExpression(initializer) ||
          initializer.expression.getText(unit.source) !== 'defineEndpoint' ||
          !initializer.arguments.some(ts.isObjectLiteralExpression),
      )
      .map(({ name }) => `${file}#${name.getText(unit.source)}: not written as defineEndpoint({…})`)
  })
}

function pathProblems({ id, value }: Exported): string[] {
  if (!isContract(value)) return []
  const segments = value.path.replace(/^\/api\//, '').split('/')
  const parameters = segments.filter((segment) => segment.startsWith(':'))
  return [
    ...segments
      .filter((segment) => !/^(?:[a-z0-9]+(?:-[a-z0-9]+)*|:[A-Za-z][A-Za-z0-9]*)$/.test(segment))
      .map((segment) => `${id}: path segment '${segment}'`),
    ...(new Set(parameters).size === parameters.length ? [] : [`${id}: a parameter name twice`]),
  ]
}

// ── ⑤ ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Kinds of a zod schema whose value is another one, or an error, after a trip through JSON. */
const NOT_JSON = new Set([
  'bigint',
  'date',
  'file',
  'function',
  'map',
  'nan',
  'promise',
  'set',
  'symbol',
])

/**
 * The kinds above that occur anywhere in what the schema reads (`input`) or gives out (`output`). What a map or a set holds is
 * not looked at. A coercing schema (`z.coerce.date()`) reads text, so it is no loss on the way in.
 */
function kindsLostInJson(schema: z.ZodType | null, io: 'input' | 'output'): string[] {
  if (schema === null) return []
  const found = new Set<string>()
  z.toJSONSchema(schema, {
    io,
    unrepresentable: 'any',
    override: ({ zodSchema }) => {
      const { def } = zodSchema._zod
      if (NOT_JSON.has(def.type) && !(io === 'input' && 'coerce' in def && def.coerce === true))
        found.add(def.type)
      if (def.type === 'literal' && def.values.some((value) => typeof value === 'bigint'))
        found.add('bigint')
    },
  })
  return [...found].sort()
}

const membersLostInJson = ({ id, value }: Exported): string[] =>
  isContract(value)
    ? (
        [
          ['query', 'input'],
          ['body', 'input'],
          ['response', 'output'],
        ] as const
      ).flatMap(([member, io]) =>
        kindsLostInJson(value[member], io).map((kind) => `${id}: ${member} ${kind}`),
      )
    : []

// ── ⑥ ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const REGISTRATIONS = ['registerRoute', 'registerOperationRoute']

/** Files that write a `contract` into what they register, in place. */
function contractWriters(units: readonly SourceUnit[]): string[] {
  const found = new Set<string>()
  for (const unit of units) {
    if (!mayName(unit.text, /contract/) || !mayName(unit.text, /register(?:Operation)?Route/))
      continue
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : ts.isIdentifier(node.expression)
            ? node.expression.text
            : ''
        if (
          REGISTRATIONS.includes(callee) &&
          node.arguments.some(
            (argument) =>
              ts.isObjectLiteralExpression(argument) &&
              argument.properties.some(
                ({ name }) =>
                  name !== undefined &&
                  (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) &&
                  name.text === 'contract',
              ),
          )
        )
          found.add(unit.path)
      }
      node.forEachChild(visit)
    }
    visit(unit.source)
  }
  return [...found].sort()
}

// ── ⑦ ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The contracts one file imports by name as values: `<file>#<name>`. */
function importedContracts(unit: SourceUnit): string[] {
  return unit.source.statements.flatMap((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.startsWith(API_SPECIFIER)
    )
      return []
    const file = statement.moduleSpecifier.text.slice(API_SPECIFIER.length)
    const clause = statement.importClause
    const names = clause?.namedBindings
    // `endpoint.ts` says what a contract is; it has none.
    if (file === 'endpoint' || clause === undefined || clause.isTypeOnly) return []
    if (names === undefined || !ts.isNamedImports(names)) return []
    return names.elements
      .filter((element) => !element.isTypeOnly)
      .map(({ propertyName, name }) => `${file}#${(propertyName ?? name).text}`)
  })
}

const unusedByThePage = (
  exported: readonly Exported[],
  frontend: readonly SourceUnit[],
): string[] => {
  const used = new Set(frontend.flatMap(importedContracts))
  return exported.map(({ id }) => id).filter((id) => !used.has(id))
}

// ── ⑧ ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Files that name `defineEndpoint` in their code; one that mentions it in a comment or in a text does not. */
function namingDefineEndpoint(units: readonly SourceUnit[]): string[] {
  const names = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && node.text === 'defineEndpoint') || (node.forEachChild(names) ?? false)
  return units
    .filter((unit) => mayName(unit.text, /defineEndpoint/) && names(unit.source))
    .map(({ path }) => path)
}

const namingItOutsideTheFolder = (units: readonly SourceUnit[]): string[] =>
  namingDefineEndpoint(units).filter((path) => !path.startsWith(API))

describe('RFC-743 the endpoint contracts of the repository', () => {
  test('there are contracts to look at', async () => {
    expect(contractUnits().length).toBeGreaterThan(0)
    expect((await exportedContracts()).length).toBeGreaterThanOrEqual(contractUnits().length)
  })

  test('③ each export is a contract that one entry refers to, and each entry’s contract is one of them', async () => {
    expect(
      entryProblems(await exportedContracts(), ENDPOINTS),
      '合同与登记一一对应：在 packages/backend/tests/contracts/registry.ts 写一条 { ...ofContract(<合同>) }',
    ).toEqual([])
  })

  test('④ each is written as defineEndpoint({…}), with a plain path', async () => {
    expect(contractUnits().flatMap(otherExports)).toEqual([])
    expect((await exportedContracts()).flatMap(pathProblems)).toEqual([])
  })

  test('⑤ each query, body and answer survives JSON', async () => {
    expect(
      (await exportedContracts()).flatMap(membersLostInJson),
      '查询、请求体或应答里有过不了 JSON 的类型：时间写成数字或字符串，集合写成数组',
    ).toEqual([])
  })

  test(
    '⑥ only endpointRoute.ts puts a contract on a route',
    () => {
      const units = backendUnits(REPO_ROOT)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      // Exact: that file does write it, so an empty result would mean the reading stopped working.
      expect(
        contractWriters(units),
        '用 registerEndpointRoute(app, <合同>)(…) 登记，不要自己写 contract',
      ).toEqual([ENDPOINT_ROUTE])
    },
    CORPUS_TIMEOUT,
  )

  test(
    '⑦ the page uses each of them',
    async () => {
      const frontend = packageSrcUnits(REPO_ROOT, 'frontend')
      expect(frontend.length).toBeGreaterThanOrEqual(500)
      expect(
        unusedByThePage(await exportedContracts(), frontend),
        '前端没有用到这份合同：页面用 callEndpoint(<合同>, …) 调用；前端不用的端点不写合同，登记里写 noContract',
      ).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test(
    '⑧ only that folder names defineEndpoint',
    () => {
      const units = (['frontend', 'backend', 'shared'] as const).flatMap((pkg) =>
        packageSrcUnits(REPO_ROOT, pkg),
      )
      const read = (pkg: string) => units.filter(({ path }) => path.startsWith(`packages/${pkg}/`))
      expect(read('frontend').length).toBeGreaterThanOrEqual(500)
      expect(read('backend').length).toBeGreaterThanOrEqual(3000)
      expect(read('shared').length).toBeGreaterThanOrEqual(100)
      // It is written there, so an empty reading would mean it stopped working.
      expect(namingDefineEndpoint(units)).toContain(`${API}endpoint.ts`)
      expect(
        namingItOutsideTheFolder(units),
        '合同只写在 packages/shared/src/api/<后台模块>.ts，页面与后端从 @agent-workflow/shared/api/<后台模块> 按名字引入',
      ).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

// ── the predicates, on made-up input ─────────────────────────────────────────────────────────────────────────────────

describe('RFC-743 what the checks above recognize', () => {
  const contract = defineEndpoint({
    method: 'GET',
    path: '/api/rfc743/things/:id',
    query: null,
    body: null,
    response: z.object({ id: z.string() }),
  })
  const exported = (value: unknown, id = 'made#oneEndpoint'): Exported => ({ id, value })
  const entry = { method: contract.method, path: contract.path, contract } as const
  const file = (path: string, text: string) => sourceUnit(path, text)

  test('③ no entry, two entries, another name, no contract, an entry with a contract of its own', () => {
    expect(entryProblems([exported(contract)], [entry])).toEqual([])
    expect(entryProblems([exported(contract)], [])).toEqual([
      'made#oneEndpoint: 0 entries refer to it, not one',
    ])
    expect(entryProblems([exported(contract)], [entry, entry])).toEqual([
      'made#oneEndpoint: 2 entries refer to it, not one',
    ])
    expect(entryProblems([exported(contract, 'made#one')], [entry])).toEqual([
      'made#one: its name does not end in Endpoint',
    ])
    expect(entryProblems([exported({ path: '/api/x' })], [])).toEqual([
      'made#oneEndpoint: not a contract',
    ])
    expect(entryProblems([], [entry])).toEqual([
      `GET /api/rfc743/things/:id: its contract is not exported from ${API}`,
    ])
  })

  test('④ an export of another form', () => {
    const others = (text: string) => otherExports(file(`${API}made.ts`, text))
    expect(
      others(
        "const shape = z.object({})\nexport const aEndpoint = defineEndpoint({ method: 'GET' })\n",
      ),
    ).toEqual([])
    // The last: what a variable holds may be typed by the five wide members only, and then `defineEndpoint` checks nothing.
    for (const other of ["{ method: 'GET' }", 'make({})', 'defineEndpoint(shape)'])
      expect(others(`export const aEndpoint = ${other}\n`)).toEqual([
        'made#aEndpoint: not written as defineEndpoint({…})',
      ])
    expect(others('export function build() {}\n')).toEqual(['made: export function build() {}'])
    expect(others('export type A = 1\n')).toEqual(['made: export type A = 1'])
    expect(others("export { aEndpoint } from './other'\n")).toEqual([
      "made: export { aEndpoint } from './other'",
    ])
    expect(others('export default defineEndpoint({})\n')).toEqual([
      'made: export default defineEndpoint({})',
    ])
  })

  test('④ a segment with capitals or an underscore, a parameter name twice', () => {
    const at = (path: `/api/${string}`) => pathProblems(exported({ ...contract, path }))
    expect(at('/api/code-host/v2/:id/work-items/:itemId')).toEqual([])
    expect(at('/api/codeHost/work_items/-x')).toEqual([
      "made#oneEndpoint: path segment 'codeHost'",
      "made#oneEndpoint: path segment 'work_items'",
      "made#oneEndpoint: path segment '-x'",
    ])
    expect(at('/api/a/:id/b/:id')).toEqual(['made#oneEndpoint: a parameter name twice'])
  })

  test('⑤ a Date in a list, a Map in a union, a bigint in a record or as a literal, NaN; a conversion that gives text out is fine', () => {
    const lost = (schema: z.ZodType | null) => kindsLostInJson(schema, 'output')
    expect(lost(z.object({ items: z.array(z.object({ at: z.date() })) }))).toEqual(['date'])
    expect(lost(z.union([z.string(), z.map(z.string(), z.number()).nullable()]))).toEqual(['map'])
    expect(lost(z.record(z.string(), z.bigint().optional()))).toEqual(['bigint'])
    expect(lost(z.object({ size: z.union([z.number(), z.nan()]) }))).toEqual(['nan'])
    expect(lost(z.object({ size: z.literal([1, 2n]) }))).toEqual(['bigint'])
    expect(lost(z.object({ at: z.coerce.date() }))).toEqual(['date'])
    expect(lost(z.object({ at: z.number(), one: z.literal([1, 'a', null]) }))).toEqual([])
    expect(lost(z.object({ any: z.unknown(), json: z.json() }))).toEqual([])
    expect(lost(z.object({ at: z.date().transform(String).pipe(z.string()) }))).toEqual([])
    expect(lost(null)).toEqual([])
  })

  test('⑤ the same in a query and in a body: what is sent counts, not what it is converted into', () => {
    const made = (members: Partial<EndpointContract>) =>
      membersLostInJson(exported({ ...contract, ...members }))
    expect(made({})).toEqual([])
    expect(made({ body: z.object({ due: z.date().optional() }) })).toEqual([
      'made#oneEndpoint: body date',
    ])
    expect(made({ body: z.object({ ids: z.set(z.string()), big: z.literal(1n) }) })).toEqual([
      'made#oneEndpoint: body bigint',
      'made#oneEndpoint: body set',
    ])
    // The type asks for text there; `z.any()` in front of it is what gets past the type.
    expect(made({ query: z.object({ at: z.any().or(z.date()) }) })).toEqual([
      'made#oneEndpoint: query date',
    ])
    const text = z.string().transform((value) => new Date(value))
    expect(made({ query: z.object({ at: text }), body: z.object({ at: text }) })).toEqual([])
    // A transform is opaque from both sides; a pipe is not.
    const piped = z.string().pipe(z.coerce.date())
    expect(made({ query: z.object({ at: piped }), body: z.object({ at: piped }) })).toEqual([])
    expect(made({ body: z.object({ at: z.coerce.date() }) })).toEqual([])
    expect(made({ response: z.object({ at: z.date() }) })).toEqual([
      'made#oneEndpoint: response date',
    ])
    // In an answer it is what is given out that counts.
    expect(made({ response: z.object({ at: z.coerce.date() }) })).toEqual([
      'made#oneEndpoint: response date',
    ])
  })

  test('⑥ a contract written in place, in each form', () => {
    const route = (text: string) =>
      contractWriters([file('packages/backend/src/modules/x/inbound/http/xRoutes.ts', text)]).length
    expect(route("registerRoute(app, { method: 'GET', contract }, handler)")).toBe(1)
    expect(route('registerOperationRoute(app, { descriptor, contract: aEndpoint })')).toBe(1)
    expect(route("registry.registerRoute(app, { 'contract': aEndpoint }, handler)")).toBe(1)
    expect(route('registerEndpointRoute(app, aEndpoint)({ summary }, handler)')).toBe(0)
    expect(route("// contract\nregisterRoute(app, { method: 'GET' }, handler)")).toBe(0)
    expect(route('registerRoute(app, { method }, () => ({ contract }))')).toBe(0)
  })

  test('⑦ not imported, imported as a type, under another name, from another file', () => {
    const page = (text: string) => [file('packages/frontend/src/features/x/request.ts', text)]
    const unused = (text: string) => unusedByThePage([exported(contract)], page(text))
    const from = "from '@agent-workflow/shared/api/made'"
    const UNUSED = ['made#oneEndpoint']
    expect(unused(`import { oneEndpoint } ${from}`)).toEqual([])
    expect(unused(`import { oneEndpoint as one } ${from}`)).toEqual([])
    expect(unused("import { api } from '@/api/client'")).toEqual(UNUSED)
    expect(unused(`import type { oneEndpoint } ${from}`)).toEqual(UNUSED)
    expect(unused(`import { type oneEndpoint } ${from}`)).toEqual(UNUSED)
    expect(unused(`import { twoEndpoint as oneEndpoint } ${from}`)).toEqual(UNUSED)
    expect(unused("import { oneEndpoint } from '@agent-workflow/shared/api/other'")).toEqual(UNUSED)
  })

  test('⑧ in a page, a backend module and another shared file; under another name, handed on, through a namespace', () => {
    const PAGE = 'packages/frontend/src/features/x/request.ts'
    const naming = (text: string, path = PAGE) => namingItOutsideTheFolder([file(path, text)])
    const from = "from '@agent-workflow/shared/api/endpoint'"
    const define = `import { defineEndpoint } ${from}\nexport const aEndpoint = defineEndpoint({})\n`
    for (const path of [
      PAGE,
      'packages/backend/src/modules/x/inbound/http/xRoutes.ts',
      'packages/shared/src/api.ts',
    ])
      expect(naming(define, path)).toEqual([path])
    expect(naming(define, `${API}made.ts`)).toEqual([])

    expect(naming(`import { defineEndpoint as write } ${from}\nwrite({})`)).toEqual([PAGE])
    expect(naming(`export { defineEndpoint } ${from}`)).toEqual([PAGE])
    expect(naming(`export { defineEndpoint as write } ${from}`)).toEqual([PAGE])
    expect(naming(`import * as shared ${from}\nshared.defineEndpoint({})`)).toEqual([PAGE])
    expect(
      naming(
        `import * as shared ${from}\nexport function own() { return shared.defineEndpoint({}) }`,
      ),
    ).toEqual([PAGE])
    expect(
      naming("const { defineEndpoint } = await import('@agent-workflow/shared/api/endpoint')"),
    ).toEqual([PAGE])

    expect(
      naming("// defineEndpoint({}) lives in shared\nexport const hint = 'defineEndpoint({})'"),
    ).toEqual([])
    expect(naming("import { aEndpoint } from '@agent-workflow/shared/api/made'")).toEqual([])
  })
})
