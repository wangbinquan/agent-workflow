// RFC-515 / RFC-737 / RFC-739 — 装配文件只装配（RFC-294 design §3 常驻规则 8；§14「composition 内实现（除装配）」）。
//
// 范围是全部装配文件（`wiringFiles.ts`）：每个模块的 `composition.ts` 与 `composition/`，以及 `bootstrap/` 里除登记的程序文件之外的全部。规则在
// `assemblyRules.ts`，逐条见 RFC-737 design §3.1：没有循环、`switch`、`try`、`throw`、类，不碰数据库、文件系统、进程与网络，没有编解码与校验；装配
// 函数自己只能问“给了没有”“选了哪一种”，交出去的函数里没有判断、最多等一次、不把一条记录逐个成员抄成另一个对象。认不出的写法写在那个文件的开头。
// 没有例外清单：实测为 0，谁违反谁红。（RFC-515 只看循环、`switch`、`try`、`throw` 与禁止的 import，范围不含 `bootstrap/`；
// 按模块的分支计数 `composition-control-flow-*` 由这条规则取代。RFC-737 只把 `bootstrap/daemonModules/` 算进来，其余当作程序，RFC-739 改正。）
//
// 另钉 RFC-515 唯一的归位（design D2）：`loadSkillOperationState` 只在 resource-catalog 的 `infrastructure/skills/skillOperationStateQuery.ts` 声明，
// `composition/intentApply.ts` 引用它。
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { assemblyFindings } from './assemblyRules'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import { isWiringFile } from './wiringFiles'

const ROOT = resolve(import.meta.dir, '../../../..')
const MODULES = 'packages/backend/src/modules/'
const UNITS = backendUnits(ROOT)

const violations = (units: readonly SourceUnit[]): string[] =>
  units
    .filter((unit) => isWiringFile(unit.path))
    .flatMap((unit) =>
      assemblyFindings(unit.source).map(
        ({ rule, line, text }) => `${unit.path}:${line} ${rule}: ${text}`,
      ),
    )

const FILE = MODULES + 'probe/composition/fabricated.ts'
const rulesOf = (body: string): string[] => [
  ...new Set(assemblyFindings(sourceUnit(FILE, body).source).map(({ rule }) => rule)),
]

test('live corpus: every file that puts parts together only does that', () => {
  expect(UNITS.length).toBeGreaterThanOrEqual(2000)
  const wiring = UNITS.filter((unit) => isWiringFile(unit.path)).map((unit) => unit.path)
  expect(wiring.length).toBeGreaterThanOrEqual(330)
  expect(wiring.filter((path) => path.endsWith('/composition.ts')).length).toBeGreaterThanOrEqual(
    15,
  )
  expect(wiring.filter((path) => path.includes('/src/bootstrap/')).length).toBeGreaterThanOrEqual(
    60,
  )
  expect(violations(UNITS)).toEqual([])
})

describe('what an assembly may not contain', () => {
  test('work of its own: loops, `switch`, `try`, `throw`, classes, storage and processes, codecs and schemas', () => {
    for (const [body, rule] of [
      ['export function f(xs: number[]) { for (const x of xs) void x }', 'loop'],
      ['export function f() { while (Math.random() > 2) break }', 'loop'],
      ['export function f() { do {} while (false) }', 'loop'],
      ['export function f(k: string) { switch (k) { default: return k } }', 'switch'],
      ['export const f = () => { try { return 1 } finally { void 0 } }', 'try'],
      ['export function f() { throw new Error("logic") }', 'throw'],
      ['export class Store { read() { return 1 } }', 'class'],
      ["import { eq } from 'drizzle-orm'", 'import:drizzle-orm'],
      ["import type { Database } from 'bun:sqlite'", 'import:bun:sqlite'],
      [
        "export { first } from '@/platform/persistence/queryHelpers'",
        'import:@/platform/persistence/queryHelpers',
      ],
      ["export const f = () => import('node:fs/promises')", 'import:node:fs/promises'],
      ["import { spawn } from 'child_process'", 'import:child_process'],
      ['export const f = (db: never) => tablesOf(db)', 'call:tablesOf'],
      ["export const f = () => Bun.spawn(['true'])", 'call:Bun.spawn'],
      ["export const f = () => Bun.file('a').text()", 'call:Bun.file'],
      ["export const f = () => Bun.write('a', 'b')", 'call:Bun.write'],
      ['export const f = () => Bun.$`ls`', 'call:Bun.$'],
      ["export const f = () => fetch('https://a.example')", 'call:fetch'],
      ['export function f(xs: number[]) { xs.forEach((x) => void x) }', 'loop'],
      ['export const f = (text: string) => JSON.parse(text)', 'codec'],
      ['export const f = (value: object) => JSON.stringify(value)', 'codec'],
      ['export const createF = (input: { s: never }) => input.s.safeParse(1)', 'codec'],
      ["import { z } from 'zod'", 'codec'],
      // the same in other words
      ['export const f = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0)', 'loop'],
      ['export const f = () => load().catch(() => null)', 'try'],
      ['export const f = () => load().then(done, () => null)', 'try'],
      ['export const f = () => load().finally(done)', 'try'],
      ['export const f = () => Promise.reject(new Error("logic"))', 'throw'],
      ["import { spawn } from 'bun'", 'import:bun'],
      ["const fs = require('node:fs')", 'import:node:fs'],
      [
        "import { tablesOf } from '../../../platform/persistence/sessionTables'",
        'import:../../../platform/persistence/sessionTables',
      ],
      ["import { z } from 'zod/v4'", 'codec'],
      ["export const f = () => Bun.spawnSync(['true'])", 'call:Bun.spawnSync'],
      ['export const f = () => Bun.serve({ fetch: done })', 'call:Bun.serve'],
      ["export const f = () => globalThis.fetch('https://a.example')", 'call:globalThis.fetch'],
    ] as const)
      expect([body, rulesOf(body)]).toEqual([body, [rule]])
  })

  test('a choice by value, where only “is it given” and “which kind” may be asked', () => {
    for (const condition of [
      'input.count > 3',
      'input.names.length === 0',
      'input.mode === other',
      "input.names.includes('a')",
      "input.kind === 'local' && input.count > 3",
    ])
      for (const body of [
        `export function composeF(input: any, other: string) { if (${condition}) return createA(); return createB() }`,
        `export const composeF = (input: any, other: string) => ((${condition}) ? createA() : createB())`,
      ])
        expect([body, rulesOf(body)]).toEqual([body, ['branch']])
  })

  test('a decision inside what is handed out, however it got there', () => {
    for (const body of [
      // a method of the object an assembling function returns
      'export function composeF(input: any) { return { run(request: any) { if (request.id === undefined) return null; return input.run(request) } } }',
      'export const composeF = (input: any) => ({ run: (request: any) => (request.id === undefined ? null : input.run(request)) })',
      'export const composeF = (input: any) => ({ open: (actor: any) => actor.admin || input.open(actor) })',
      'export const composeF = (input: any) => ({ open: (actor: any) => actor.known && input.open(actor) })',
      'export const composeF = (input: any) => ({ open(actor: any) { let may = actor.known; may &&= actor.member; return input.open(actor, may) } })',
      'export const composeF = (input: any) => ({ open(actor: any) { let may = actor.known; may ||= actor.admin; return input.open(actor, may) } })',
      // leaving something out by any other question than “was it given”
      'export const composeF = (input: any) => ({ run: (turn: any) => input.run({ ...(turn.seq > 1 ? { last: turn.last } : {}) }) })',
      "export const composeF = (input: any) => ({ run: (request: any) => input.run({ ...(request.kind === 'a' ? { a: 1 } : {}) }) })",
      'export const composeF = (input: any) => ({ run: (turn: any) => input.run({ ...(turn.seq > 1 && turn.last !== null ? { last: turn.last } : {}) }) })',
      // a private function that only handed-out functions use
      'const pick = (request: any) => (request.id === undefined ? null : request.id)\nexport const composeF = (input: any) => ({ run: (request: any) => input.run(pick(request)) })',
      // an exported function that is not named for putting something together
      'export function runF(request: any) { if (request.id === undefined) return null; return request.id }',
      // a method of an object at the top of the file
      'export const defaults = { run(request: any) { return request.id === undefined ? null : request.id } }',
    ])
      expect([body, rulesOf(body)]).toEqual([body, ['branch']])
  })

  test('two steps in a row, and a record repeated member by member', () => {
    for (const [body, rule] of [
      [
        'export const composeF = (input: any) => ({ async run(id: string) { const row = await input.read(id); return await input.write(row) } })',
        'steps',
      ],
      [
        'export const composeF = (input: any) => ({ run: async (id: string) => input.write(await input.read(id), await input.now()) })',
        'steps',
      ],
      [
        'export const composeF = (input: any) => ({ run: (id: string) => input.read(id).then(input.write).then(input.tell) })',
        'steps',
      ],
      [
        'export const composeF = () => ({ view: (row: any) => ({ id: row.id, name: row.name }) })',
        'copy',
      ],
      [
        'export const composeF = () => ({ view(row: any) { return Object.freeze({ id: row.id, at: row.at ?? 0 }) } })',
        'copy',
      ],
      [
        'export const composeF = () => ({ async view(input: any) { const row = await input.read(); return { id: row.id, name: row.meta.name } } })',
        'copy',
      ],
    ] as const)
      expect([body, rulesOf(body)]).toEqual([body, [rule]])
  })
})

test('what an assembly is made of stays allowed', () => {
  for (const body of [
    // the two questions, in each way they are asked
    'export function composeF(input: any) { return input.probe === undefined ? createA() : createB(input.probe) }',
    "export function composeF(input: any) { if (input.kind === 'local') return createLocal(input); return createHosted(input) }",
    "export const composeF = (selected: any) => ('hosted' in selected ? createHosted(selected) : createLocal(selected))",
    'export const composeF = (selected: any) => (isHosted(selected) ? createHosted(selected) : createLocal(selected))',
    'export const composeF = (input: any) => ({ log: input.log && createLog(input.log), on: !!input.probe })',
    // leaving out what is absent, also in what is handed out
    'export const composeF = (input: any) => ({ run: (request: any) => input.run({ ...(request.now === undefined ? {} : { now: request.now }), id: request.id }) })',
    'export const composeF = (input: any) => ({ run: (request: any) => input.run({ ...(request.signal ? { signal: request.signal } : {}), ...(request.a !== null && request.b !== undefined ? { a: 1 } : {}) }) })',
    "export const composeF = (input: any) => createF({ ...(input.kind === 'local' ? { local: true } : {}) })",
    // reading a time is no codec
    'export const composeF = (input: any) => ({ at: (request: any) => input.at(Date.parse(request.at)) })',
    // one instance per key
    'export function composeF(build: any) { const parts = new Map(); return (key: string) => { const known = parts.get(key); if (known !== undefined) return known; const made = build(key); parts.set(key, made); return made } }',
    // one step; waiting for the part itself is none
    'export const composeF = (input: any) => ({ run: async (id: string) => await input.read(id) })',
    'export const composeF = (resolve: any) => ({ run: async (id: string) => { await (await resolve()).start(id) } })',
    // a record with a part made on the spot in it
    'export const composeF = () => ({ open: (request: any) => ({ id: request.id, name: request.name, runner: createRunner(request) }) })',
    // only the shape of a schema library
    "import type { z } from 'zod'",
    // a private function used while assembling
    'const pick = (input: any) => (input.a === undefined ? createA() : input.a)\nexport const composeF = (input: any) => ({ part: pick(input) })',
  ])
    expect([body, rulesOf(body)]).toEqual([body, []])
})

test('only the files that put parts together are judged, wherever they stand', () => {
  const body = 'export function f() { throw 1 }'
  for (const inside of [
    FILE,
    MODULES + 'probe/composition/hosted/deeper.ts',
    MODULES + 'probe/composition.ts',
    'packages/backend/src/bootstrap/daemonModules/probe.ts',
    'packages/backend/src/bootstrap/probe.ts',
  ])
    expect(violations([sourceUnit(inside, body)])).toEqual([`${inside}:1 throw: throw 1`])
  for (const outside of [
    MODULES + 'probe/application/x.ts',
    MODULES + 'probe/infrastructure/composition.ts',
    // the daemon's program, held to its own rules in rfc739-bootstrap-programs
    'packages/backend/src/bootstrap/daemonStart.ts',
    'packages/backend/src/cli/probe.ts',
  ])
    expect(violations([sourceUnit(outside, body)])).toEqual([])
})

test('RFC-515 D2: the operation state read lives in infrastructure; the composition only references it', () => {
  const declaring = UNITS.filter((unit) => {
    let found = false
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'loadSkillOperationState')
        found = true
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
    return found
  }).map((unit) => unit.path)
  expect(declaring).toEqual([
    MODULES + 'resource-catalog/infrastructure/skills/skillOperationStateQuery.ts',
  ])
  const intentApply = UNITS.find(
    (unit) => unit.path === MODULES + 'resource-catalog/composition/intentApply.ts',
  )!
  expect(intentApply.text).toContain(
    "import { loadSkillOperationState } from '../infrastructure/skills/skillOperationStateQuery'",
  )
})
