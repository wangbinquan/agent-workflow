// RFC-294 review 2026-08-30 §B2 —— design.md §3「新增常驻规则 1～3」的模块内分层门。
//
// 为什么存在（design/RFC-294-backend-layered-target-architecture/review-2026-08-30.md §B2）：
// design §3 写了 domain 禁 `hono|drizzle|@/db|node:fs|@/ws|@/routes|@/server`、application 禁具体
// DB table 并禁 `infrastructure/**`，但 `.dependency-cruiser.cjs` 只有 routes/transport/util/auth/
// services/circular 六条规则，RFC-317 outbound census 也只盯 `@/services|@/routes|@/ws|@/mcp`
// 与 `drizzle-orm|hono` 包——`@/db/schema`（Drizzle 表）与 `infrastructure/**` 从
// application/engine/domain 被直接 import 无人看守：committed HEAD 上 application 有 17 个文件
// value-import `@/db/schema`、6 个文件 import 自己的 infrastructure；domain 层当前为 0（守卫在零基线上封住）。
//
// 三条规则（与 RFC-317 outbound census 不重叠：drizzle-orm/hono 包级导入仍由后者记账）：
//   domain-adapter-import   domain/** 不得 import adapter / vendor / 进程全局；
//   schema-table-import     application/engine 不得 import `@/db/schema`（表属于 infrastructure；RFC-733 随 src/db/ 退役，见文末）；
//   infrastructure-import   domain/application/engine 不得 import 本模块或他模块的 infrastructure/**。
// 存量逐条入 `MODULE_LAYER_RULE_DEBT`，只降不升；每条点名清偿波次；修掉后必须同批销账。
//
// RFC-661（RFC-294 S19；review-2026-12-06 F32）：`src/db/schema` 于 2026-10-26 删除后，表一律经
// `@/platform/persistence/sessionTables` 取，上面三条看不见。新增两条按持久化面（`PERSISTENCE_SURFACE`）判：
//   persistence-surface-import            domain / engine / inbound 不取持久化面（类型与值）；application 不取它的值；
//   application-persistence-type-import   application 以类型取持久化面——只许 rfc376 KNOWN 精确登记的条目。
// RFC-733：`src/db/` 迁入 `platform/persistence/sqlite/`。`inbound-db-import` 与 `domain-adapter-import` 改认该目录；
// `schema-table-import` 只认早已删除的 `src/db/schema`，目录不在后永远不会命中，规则删除，由上面两条接管。
//
// RFC-735：里面两层另有一条（`outwardLayerImports`）——domain 与 public 不向外取。RFC-736：存量清零；它多问一件事，application 也在内：
// 从平台取的值，不许连同它再载入的东西碰文件、进程、网络或数据库客户端。
//
// RFC-737：本模块之内谁可以取谁，改由一张表判（`rfc294Target.ts` 的 `MODULE_LAYERS`，与总纲 §3 的矩阵同一组名字），违例一律叫 `own-layer-import`；
// 原先只问单个方向的四条——`infrastructure-import`、`application-composition-import` 与 `outwardLayerImports` 的本模块那半、
// `inbound-own-adapter-import`、`own-inbound-import`——并进它。漏掉的一个方向（infrastructure → composition）因此也有人问。`unknown-layer`：模块目录里只许有表里的七层。

import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import { sourceUnit, type SourceUnit } from './census'

import {
  createGateCorpus,
  moduleLayerViolations as detectModuleLayers,
  outwardLayerImports,
  INSTALLATION_FILES,
  exactAllowlist,
  persistencePairs,
  INBOUND_PERSISTENCE_SOURCE,
  TRANSPORT_PERSISTENCE_SOURCE,
  type ModuleLayerRule,
  type ModuleLayerViolation,
} from './rfc294Gates'

interface ModuleLayerDebt {
  readonly rule: ModuleLayerRule
  readonly file: string
  readonly specifier: string
  readonly why: string
  readonly removeAfterWave: string
}
export function moduleLayerViolations(units: readonly SourceUnit[]): ModuleLayerViolation[] {
  return detectModuleLayers(createGateCorpus(units))
}

/**
 * 存量分层违规（RFC-376 阶段 B，committed HEAD `2a70c9328` 重算）。
 * 每条一个 `rule|file|specifier`；只降不升。
 */
// RFC-553: the last entry (knowledge-evolution's fusion routes took task-execution's inbound projection) is settled; the
// projection now reaches them through their own port, bound by bootstrap.
export const MODULE_LAYER_RULE_DEBT: readonly ModuleLayerDebt[] = []

function key(entry: { rule: string; file: string; specifier: string }): string {
  return `${entry.rule}|${entry.file}|${entry.specifier}`
}

// RFC-629: the live-corpus `moduleLayerViolations` scan runs identically inside
// `architecture/rfc376-structural-guards.test.ts` (via `gateViolationSets`); this
// file retains the debt metadata check and all isolated negative fixtures.
describe('RFC-294 review §B2 —— 模块内分层规则（债务账本元数据）', () => {
  test('每条债务都点名清偿波次与理由', () => {
    const bad = MODULE_LAYER_RULE_DEBT.filter(
      (entry) => !/(?:W\d|RFC-\d)/.test(entry.removeAfterWave) || entry.why.trim().length < 20,
    ).map(key)
    expect(bad).toEqual([])
  })
})

describe('RFC-294 review §B2 —— 负 fixture：三条规则各自咬得动', () => {
  test('domain 导入 node:fs / SQLite 客户端会被报', () => {
    expect(
      moduleLayerViolations([
        sourceUnit(
          'packages/backend/src/modules/probe/domain/probe.ts',
          "import { readFileSync } from 'node:fs'\nimport type { DbClient } from '@/platform/persistence/sqlite/databaseClient'\n",
        ),
      ]).map((violation) => violation.specifier),
    ).toEqual(['@/platform/persistence/sqlite/databaseClient', 'node:fs'])
  })

  test('application 导入表会被报，导入 txSync 的事务合同不报', () => {
    expect(
      moduleLayerViolations([
        sourceUnit(
          'packages/backend/src/modules/probe/application/probe.ts',
          "import { tasks } from '@/bootstrap/persistenceSchema'\nimport type { DbTxSync } from '@/platform/persistence/sqlite/txSync'\n",
        ),
      ]).map((violation) => violation.rule),
    ).toEqual(['persistence-surface-import'])
  })

  test('application / engine 导入 infrastructure 会被报：本模块的（相对路径与 @/modules 两种写法），别的模块的', () => {
    const from = (module: string) =>
      moduleLayerViolations([
        sourceUnit(
          'packages/backend/src/modules/probe/application/adapters/probe.ts',
          module === 'probe'
            ? "import { SqliteStore } from '../../infrastructure/sqliteStore'\n"
            : `import { SqliteStore } from '@/modules/${module}/infrastructure/sqliteStore'\n`,
        ),
        sourceUnit(
          'packages/backend/src/modules/probe/engine/probe.ts',
          `import type { Registry } from '@/modules/${module}/infrastructure/registry'\n`,
        ),
      ]).map((violation) => `${violation.rule}:${violation.edgeKind}`)
    expect(from('probe')).toEqual(['own-layer-import:value', 'own-layer-import:type'])
    expect(from('other')).toEqual(['infrastructure-import:value', 'infrastructure-import:type'])
  })

  test('composition / infrastructure 层与合规的 application 文件不报', () => {
    expect(
      moduleLayerViolations([
        sourceUnit(
          'packages/backend/src/modules/probe/composition/probe.ts',
          "import { openDb } from '@/platform/persistence/sqlite/databaseClient'\nimport { store } from '../infrastructure/store'\n",
        ),
        sourceUnit(
          'packages/backend/src/modules/probe/application/clean.ts',
          "import type { ProbePort } from './ports/probePort'\n",
        ),
      ]),
    ).toEqual([])
  })
})

// RFC-376 G7 extends the original domain/schema/infrastructure rules without changing their scope.
describe('RFC-376 G7 added layer rules', () => {
  const file = 'packages/backend/src/modules/probe/application/probe.ts'
  test('application composition values fail, but required-port types are erased', () => {
    expect(
      moduleLayerViolations([
        sourceUnit(file, "import { x } from '@/modules/other/composition'"),
      ]).map(key),
    ).toHaveLength(1)
    expect(
      moduleLayerViolations([
        sourceUnit(file, "import type { X } from '@/modules/other/composition/required-ports'"),
      ]),
    ).toEqual([])
    expect(
      moduleLayerViolations([
        sourceUnit(file, "import type { X } from '@/modules/other/composition/other'"),
      ]),
    ).toHaveLength(1)
  })
  test('inbound cannot reach DB or another context internals, but can reach public', () => {
    const path = 'packages/backend/src/modules/probe/inbound/route.ts'
    expect(
      moduleLayerViolations([
        sourceUnit(
          path,
          "import '@/platform/persistence/sqlite/databaseClient'; import '@/modules/other/inbound/handler'",
        ),
      ]).map((item) => item.rule),
    ).toEqual(['inbound-context-internal-import', 'inbound-db-import'])
    expect(
      moduleLayerViolations([
        sourceUnit(
          path,
          "import '@/modules/other/public/commands'; import '../application/handler'",
        ),
      ]),
    ).toEqual([])
  })
  // RFC-737: every pair of layers of one module, by value and by type, in every way a file can take another. The answers
  // are written out here and not read from the table, so that a change of the table shows up as a change of this list.
  // (RFC-735 asked single directions: a binding takes no adapter of its module, only the assembly takes a binding.)
  test('inside a module each layer takes what the design says, and nothing else', () => {
    const LAYERS = [
      'domain',
      'application',
      'engine',
      'infrastructure',
      'inbound',
      'public',
      'composition',
    ]
    const ALLOWED: Record<string, { value: string[]; type?: string[] }> = {
      domain: { value: ['domain'] },
      application: { value: ['domain', 'application', 'engine'], type: ['public'] },
      engine: { value: ['domain', 'application', 'engine'] },
      infrastructure: { value: ['domain', 'application', 'infrastructure'], type: ['public'] },
      inbound: { value: ['domain', 'application', 'inbound', 'public'] },
      public: { value: ['domain', 'application', 'public'] },
      composition: { value: LAYERS },
    }
    const refused = (from: string, code: string) =>
      moduleLayerViolations([sourceUnit(`packages/backend/src/modules/probe/${from}`, code)]).map(
        (item) => item.rule,
      )
    const VALUES = [
      "import { x } from '%'",
      "export { x } from '%'",
      "import '%'",
      "const x = await import('%')",
    ]
    const TYPES = [
      "import type { X } from '%'",
      "export type { X } from '%'",
      "type X = import('%').X",
    ]
    for (const from of LAYERS)
      for (const to of LAYERS) {
        const target = `@/modules/probe/${to}/other`
        const value = ALLOWED[from]!.value.includes(to)
        const type = value || (ALLOWED[from]!.type ?? []).includes(to)
        for (const [forms, allowed] of [
          [VALUES, value],
          [TYPES, type],
        ] as const)
          for (const form of forms)
            expect([
              from,
              to,
              form,
              refused(`${from}/probe.ts`, form.replace('%', target)),
            ]).toEqual([from, to, form, allowed ? [] : ['own-layer-import']])
      }
    // A relative path reaches the same file; `composition.ts` is the assembly as much as the folder beside it.
    expect(
      refused('infrastructure/local/probe.ts', "import { x } from '../../composition'"),
    ).toEqual(['own-layer-import'])
    expect(refused('composition.ts', "import { x } from './inbound/http/routes'")).toEqual([])
    // What a module asks of others is declared for its own inner layers too: a type, from that one file.
    const ports = '@/modules/probe/composition/required-ports'
    for (const from of ['application', 'infrastructure']) {
      expect([from, refused(`${from}/a.ts`, `import type { X } from '${ports}'`)]).toEqual([
        from,
        [],
      ])
      expect([from, refused(`${from}/a.ts`, `import { x } from '${ports}'`)]).toEqual([
        from,
        ['own-layer-import'],
      ])
    }
    for (const from of ['domain', 'engine', 'inbound', 'public'])
      expect([from, refused(`${from}/a.ts`, `import type { X } from '${ports}'`)]).toEqual([
        from,
        ['own-layer-import'],
      ])
  })
  test('within one module application and engine call each other one way: the rarer direction is reported', () => {
    const inwards = (module: string, name: string) =>
      sourceUnit(
        `packages/backend/src/modules/${module}/engine/${name}.ts`,
        "import { rule } from '../application/rule'",
      )
    const outwards = (module: string, name: string) =>
      sourceUnit(
        `packages/backend/src/modules/${module}/application/${name}.ts`,
        "import type { Engine } from '../engine/run'",
      )
    const reported = (...units: SourceUnit[]) =>
      moduleLayerViolations(units).map((item) => `${item.rule} ${item.file.split('/modules/')[1]}`)
    // Two modules, each one way: nothing to report.
    expect(reported(inwards('a', 'x'), inwards('a', 'y'), outwards('b', 'x'))).toEqual([])
    expect(reported(inwards('a', 'x'), inwards('a', 'y'), outwards('a', 'z'))).toEqual([
      'own-layer-import a/application/z.ts',
    ])
    expect(reported(inwards('a', 'x'), outwards('a', 'y'), outwards('a', 'z'))).toEqual([
      'own-layer-import a/engine/x.ts',
    ])
  })
  test('a module has the seven layers and no other folder', () => {
    const reported = (rest: string) =>
      moduleLayerViolations([
        sourceUnit(`packages/backend/src/modules/probe/${rest}`, 'export const x = 1'),
      ]).map((item) => `${item.rule} ${item.specifier}`)
    for (const rest of [
      'domain/x.ts',
      'application/ports/x.ts',
      'engine/x.ts',
      'infrastructure/x.ts',
      'inbound/http/x.ts',
      'public/types.ts',
      'composition/x.ts',
      'composition.ts',
    ])
      expect([rest, reported(rest)]).toEqual([rest, []])
    expect(reported('ports/x.ts')).toEqual(['unknown-layer ports/x'])
    expect(reported('helpers.ts')).toEqual(['unknown-layer helpers'])
    // A name every object has is no layer.
    expect(reported('constructor/x.ts')).toEqual(['unknown-layer constructor/x'])
  })
  // RFC-739: the entries had held to it but for one function, and no guard asked.
  test('a public entry declares types and constants; what is done is declared in domain or application', () => {
    const declared = (layer: string, code: string) =>
      moduleLayerViolations([
        sourceUnit(`packages/backend/src/modules/probe/${layer}/probe.ts`, code),
      ]).map(({ rule, specifier }) => `${rule} ${specifier}`)
    for (const code of [
      'export function read(path: string): string { return path }',
      'export async function read() {}',
      'export const read = (path: string) => path',
      'export const read = function (path: string) { return path }',
      'export const read = ((path: string) => path) satisfies Reader',
      'function read() {}\nexport { read }',
      'export class read {}',
      // The decision in a member of what is handed out.
      'export const read = { of(path: string) { return path } }',
      'export const read = Object.freeze({ of: (path: string) => path })',
      'export const read = { by: { path: (path: string) => path } } as const',
      'export const read = { get now() { return Date.now() } }',
      'export const read = [(path: string) => path]',
      "export const read = new Map([['path', (path: string) => path]])",
    ])
      expect([code, declared('public', code)]).toEqual([code, ['public-behaviour read']])
    for (const code of [
      'export default function (path: string) { return path }',
      'export default class {}',
      'export default (path: string) => path',
      'export default { of(path: string) { return path } }',
    ])
      expect([code, declared('public', code)]).toEqual([code, ['public-behaviour default']])
    for (const code of [
      'export interface Reader { read(path: string): string }',
      'export type Read = (path: string) => string',
      "export const EVENT = { type: 'probe.read', version: 1 } as const",
      "export const EVENTS = Object.freeze({ read: { type: 'probe.read' }, list: ['a'] })",
      "export const catalog = JSON.stringify({ events: ['probe.read'] })",
      "export const EVENTS = new Set(['probe.read'])",
      "export default { type: 'probe.read' }",
      "export { read } from '../application/read'",
      "import { read as own } from '../application/read'\nexport const read = own",
    ])
      expect([code, declared('public', code)]).toEqual([code, []])
    expect(declared('application', 'export function read() {}')).toEqual([])
  })
  // RFC-735: the lock of development-automation was the only one that asked this; the rule asks every module.
  test('domain and public take nothing from outside their module but what the design names', () => {
    const outward = (layer: string, code: string) =>
      outwardLayerImports(
        createGateCorpus([
          sourceUnit(`packages/backend/src/modules/probe/${layer}/probe.ts`, code),
        ]),
      ).map((entry) => entry.split('|')[1])
    const OUTWARD = {
      domain: [
        ['import { x } from', '@/modules/other/public/queries'],
        ['import type { X } from', '@/modules/other/domain/x'],
        ['import { x } from', '@/platform/logging/logger'],
      ],
      public: [
        ['export { x } from', '@/modules/other/public/queries'],
        ['export { x } from', '@/platform/contracts/hash'],
        ['import { x } from', '@/platform/persistence/databaseProviders'],
      ],
    } as const
    for (const [layer, imports] of Object.entries(OUTWARD))
      for (const [words, target] of imports)
        expect([layer, target, outward(layer, `${words} '${target}'`)]).toEqual([
          layer,
          target,
          [target],
        ])
    const inward = {
      domain: [
        "import { x } from './x'",
        "import type { X } from '@agent-workflow/shared'",
        "import { z } from 'zod'",
        "import { sha256Hex } from '@/platform/contracts/hash'",
        "import { ConflictError } from '@/platform/errors/domainErrors'",
        "import type { WorkspaceRef } from '@/modules/other/public/types'",
      ],
      public: [
        "export { x } from '../domain/x'",
        "export type { X } from '../application/ports/x'",
        "import type { Y } from '@/modules/other/public/types'",
        "export type { Z } from '@/platform/contracts/processFacts'",
        "export { SCHEMA } from '@agent-workflow/shared'",
      ],
    }
    for (const [layer, imports] of Object.entries(inward))
      expect([layer, outward(layer, imports.join('\n'))]).toEqual([layer, []])
    // Inside the module the table of the layers answers; and no other layer is asked.
    expect(outward('domain', "import { x } from '../infrastructure/x'")).toEqual([])
    expect(outward('public', "export { x } from '../engine/x'")).toEqual([])
    expect(outward('application', "import type { X } from '@/modules/other/public/types'")).toEqual(
      [],
    )
  })
  // RFC-736: a layer that loads an effect with a platform value depends on it as much as if it named the package itself.
  test('domain and application load no effect with a platform value, however far behind it stands', () => {
    const platform = Object.entries({
      'content/reader': "import { readFileSync } from 'node:fs'\nexport const read = readFileSync",
      'content/behind': "import { read } from './reader'\nexport const behind = () => read",
      'contracts/rules': "import type { read } from '../content/reader'\nexport const rule = 1",
      'persistence/client': "import { SQL } from 'bun'\nexport const client = SQL",
      'events/spawner': 'export const run = () => Bun.spawn([])',
      'logging/logger':
        "import { appendFileSync } from 'node:fs'\nexport const log = appendFileSync",
      'events/noted': "import { log } from '../logging/logger'\nexport const noted = () => log",
      'persistence/migration/freeze/source':
        "import { statSync } from 'node:fs'\nexport const at = statSync",
    }).map(([path, code]) => sourceUnit(`packages/backend/src/platform/${path}.ts`, code))
    const reported = (module: string, layer: string, code: string) =>
      outwardLayerImports(
        createGateCorpus([
          sourceUnit(`packages/backend/src/modules/${module}/${layer}/probe.ts`, code),
          ...platform,
        ]),
      ).map((entry) => entry.split('|')[1])
    const LOADED = [
      ['import { read } from', '@/platform/content/reader'],
      ['import { type Read, read } from', '@/platform/content/reader'],
      ['export { read } from', '@/platform/content/reader'],
      ['import', '@/platform/content/reader'],
      ['import { behind } from', '@/platform/content/behind'],
      ['import { client } from', '@/platform/persistence/client'],
      ['import { run } from', '@/platform/events/spawner'],
      ['import { at } from', '@/platform/persistence/migration/freeze/source'],
    ] as const
    for (const layer of ['domain', 'application']) {
      for (const [words, target] of LOADED)
        expect([layer, words, reported('probe', layer, `${words} '${target}'`)]).toEqual([
          layer,
          words,
          [target],
        ])
      expect([
        layer,
        reported('probe', layer, "const read = await import('@/platform/content/reader')"),
      ]).toEqual([layer, ['@/platform/content/reader']])
      const quiet = [
        "import type { read } from '@/platform/content/reader'",
        "import { rule } from '@/platform/contracts/rules'",
      ]
      expect([layer, reported('probe', layer, quiet.join('\n'))]).toEqual([layer, []])
      // The upgrade sources of past releases stay as they were released; System Operations runs them.
      const upgrade = "import { at } from '@/platform/persistence/migration/freeze/source'"
      expect([layer, reported('system-operations', layer, upgrade)]).toEqual([layer, []])
    }
    // Writing a log line is no dependency on the file it ends in; a rule writes none.
    const noted = "import { noted } from '@/platform/events/noted'"
    expect(reported('probe', 'application', noted)).toEqual([])
    expect(reported('probe', 'domain', noted)).toEqual(['@/platform/events/noted'])
    const logger = "import { log } from '@/platform/logging/logger'"
    expect(reported('probe', 'application', logger)).toEqual([])
    // The layers whose work this is are not asked.
    for (const layer of ['infrastructure', 'composition'])
      expect(reported('probe', layer, "import { read } from '@/platform/content/reader'")).toEqual(
        [],
      )
  })
  // RFC-486 and RFC-505 said this of single modules; their locks left with RFC-735.
  test('the inner layers do not take the installation itself: its paths, a transaction, a committed event', () => {
    const outward = (layer: string, code: string) =>
      outwardLayerImports(
        createGateCorpus([
          ...INSTALLATION_FILES.map((path) => sourceUnit(path, 'export const x = 1')),
          sourceUnit(
            'packages/backend/src/platform/contracts/behind.ts',
            "import { x } from '../configuration/installationPaths'\nexport const y = x",
          ),
          sourceUnit(`packages/backend/src/modules/probe/${layer}/probe.ts`, code),
        ]),
      ).map((entry) => entry.split('|')[1])
    const names = INSTALLATION_FILES.map((path) =>
      path.replace('packages/backend/src/', '@/').replace(/\.ts$/, ''),
    )
    for (const layer of ['domain', 'application', 'public'])
      for (const name of [...names, '@/platform/contracts/behind'])
        expect([layer, outward(layer, `import { x } from '${name}'`)]).toEqual([layer, [name]])
    for (const name of names)
      expect([name, outward('application', `import type { X } from '${name}'`)]).toEqual([name, []])
    // The list names files that exist.
    const root = resolve(import.meta.dir, '../../../..')
    expect(INSTALLATION_FILES.filter((path) => !existsSync(resolve(root, path)))).toEqual([])
  })
  test('domain fs and process variants, including type/import/export/require syntax, fail', () => {
    const path = 'packages/backend/src/modules/probe/domain/model.ts'
    for (const code of [
      "import 'fs'",
      "import type { X } from 'node:fs/promises'",
      "export * from 'child_process'",
      "const x = require('node:child_process')",
      "const x = import('fs/promises')",
      "type X = import('node:fs').X",
      "import x = require('fs')",
    ])
      expect(moduleLayerViolations([sourceUnit(path, code)])).toHaveLength(1)
    expect(moduleLayerViolations([sourceUnit(path, "import type { X } from './neutral'")])).toEqual(
      [],
    )
  })
  test('allowlist mutations expose missing and stale layer exceptions', () => {
    const observed = moduleLayerViolations([
      sourceUnit(file, "import '@/modules/other/composition'"),
    ]).map(key)
    expect(exactAllowlist(observed, []).unregistered).toEqual(observed)
    expect(exactAllowlist(observed, [...observed, 'fabricated/expired.ts']).stale).toEqual([
      'fabricated/expired.ts',
    ])
  })
})

// RFC-661 (RFC-294 S19; review-2026-12-06 F32): the persistence surface rules. Each layer has its own negative control;
// the live corpus (one registered application type use) is checked by rfc376-structural-guards.
describe('RFC-661 persistence surface (review-2026-12-06 F32)', () => {
  const rules = (path: string, code: string) =>
    moduleLayerViolations([sourceUnit(path, code)]).map((item) => item.rule)
  const SURFACE_IMPORTS = [
    "import { tablesOf } from '@/platform/persistence/sessionTables'",
    "import type { PersistenceTables } from '@/platform/persistence/sessionTables'",
    "import type { NativeTableSets } from '@/platform/persistence/schema/tables'",
    "import { materializeDrizzle } from '@/platform/persistence/schema/drizzle'",
    "import { materializeTableSets } from '@/platform/persistence/schema/nativeTables'",
    "import { nativeTableSets } from '@/bootstrap/persistenceSchema'",
    "import { contentObjects } from '@/platform/content/infrastructure/persistence/schema'",
    "export * from '@/platform/persistence/sessionTables'",
    "const tables = import('@/platform/persistence/sessionTables')",
    "type Tables = import('@/platform/persistence/sessionTables').PersistenceTables",
  ]
  test('domain, engine and inbound: every way into the surface is reported, type or value', () => {
    for (const layer of ['domain', 'engine', 'inbound'])
      for (const code of SURFACE_IMPORTS)
        expect([
          layer,
          code,
          rules(`packages/backend/src/modules/probe/${layer}/probe.ts`, code),
        ]).toEqual([layer, code, ['persistence-surface-import']])
    // A relative path reaches the same file.
    expect(
      rules(
        'packages/backend/src/modules/probe/engine/probe.ts',
        "import { tablesOf } from '../../../platform/persistence/sessionTables'",
      ),
    ).toEqual(['persistence-surface-import'])
    // The tables of another module, taken by a binding: the surface, and the inside of that module.
    expect(
      rules(
        'packages/backend/src/modules/probe/inbound/http/routes.ts',
        "import type { probes } from '@/modules/other/infrastructure/persistence/schema'",
      ),
    ).toEqual(['inbound-context-internal-import', 'persistence-surface-import'])
  })
  test('the SQLite client is not the surface: it has its own rules (rfc349-provider-cutover holds application and engine)', () => {
    // RFC-733: the two table re-exports that were surface (`src/db/{observation,graphDevelopment}`) had no reader and are
    // gone; what moved to platform/persistence/sqlite/ exports no table.
    expect(
      rules(
        'packages/backend/src/modules/probe/engine/probe.ts',
        "import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'",
      ),
    ).toEqual([])
  })
  test('application: values are reported; type uses are the separate, registrable rule', () => {
    const path = 'packages/backend/src/modules/probe/application/ports/probe.ts'
    expect(rules(path, "import { tablesOf } from '@/platform/persistence/sessionTables'")).toEqual([
      'persistence-surface-import',
    ])
    expect(
      rules(path, "import type { PersistenceTables } from '@/platform/persistence/sessionTables'"),
    ).toEqual(['application-persistence-type-import'])
    expect(
      rules(path, "import { type PersistenceTables } from '@/platform/persistence/sessionTables'"),
    ).toEqual(['application-persistence-type-import'])
    // A registered type use does not cover a value import of the same file: they are different keys.
    const both = moduleLayerViolations([
      sourceUnit(
        path,
        "import type { PersistenceTables } from '@/platform/persistence/sessionTables'\nimport { tablesOf } from '@/platform/persistence/sessionTables'",
      ),
    ]).map(key)
    expect(
      exactAllowlist(both, [
        `application-persistence-type-import|${path}|@/platform/persistence/sessionTables`,
      ]).unregistered,
    ).toEqual([`persistence-surface-import|${path}|@/platform/persistence/sessionTables`])
  })
  test('edges another rule already reports are not reported twice', () => {
    const application = (target: string) =>
      rules(
        'packages/backend/src/modules/probe/application/probe.ts',
        `import { probes } from '${target}'`,
      )
    expect(application('../infrastructure/persistence/schema')).toEqual(['own-layer-import'])
    expect(application('../composition/schema')).toEqual(['own-layer-import'])
    expect(application('@/modules/other/infrastructure/persistence/schema')).toEqual([
      'infrastructure-import',
    ])
    expect(application('@/modules/other/composition/schema')).toEqual([
      'application-composition-import',
    ])
    for (const layer of ['domain', 'engine', 'inbound'])
      expect([
        layer,
        rules(
          `packages/backend/src/modules/probe/${layer}/probe.ts`,
          "import { probes } from '../infrastructure/persistence/schema'",
        ),
      ]).toEqual([layer, ['own-layer-import']])
  })
  test('persistence mechanisms are not the surface: migration vocabulary, providers, dialect, canonical, handle types', () => {
    for (const layer of ['domain', 'application', 'engine'])
      for (const code of [
        "import type { PersistenceTx } from '@/platform/persistence/persistenceDb'",
        "import { canonicalJson } from '@/platform/persistence/schema/canonical'",
        "import type { MigrationRunId } from '@/platform/persistence/migration/run/types'",
        "import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'",
        "import { sqliteDialect } from '@/platform/persistence/nativeDialect'",
      ])
        expect([
          layer,
          code,
          rules(`packages/backend/src/modules/probe/${layer}/probe.ts`, code),
        ]).toEqual([layer, code, []])
  })
  test('composition and infrastructure may take the surface', () => {
    for (const layer of ['composition', 'infrastructure'])
      expect(
        rules(
          `packages/backend/src/modules/probe/${layer}/probe.ts`,
          "import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'",
        ),
      ).toEqual([])
  })
  test('inbound keeps the client rule: the client handle fails as a value and as a type', () => {
    for (const code of [
      "import { openDb } from '@/platform/persistence/sqlite/databaseClient'",
      "import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'",
    ])
      expect(rules('packages/backend/src/modules/probe/inbound/probe.ts', code)).toEqual([
        'inbound-db-import',
      ])
  })
  test('report counts: route-to-db reads module inbound, transport-to-db reads the transports and the HTTP application', () => {
    const pairs = (path: string, code: string) => {
      const corpus = createGateCorpus([sourceUnit(path, code)])
      return {
        route: persistencePairs(corpus, INBOUND_PERSISTENCE_SOURCE).length,
        transport: persistencePairs(corpus, TRANSPORT_PERSISTENCE_SOURCE).length,
      }
    }
    const value = "import { tablesOf } from '@/platform/persistence/sessionTables'"
    const type = "import type { PersistenceTables } from '@/platform/persistence/sessionTables'"
    const handle = "import { openDb } from '@/platform/persistence/sqlite/databaseClient'"
    const handleType =
      "import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'"
    const inbound = 'packages/backend/src/modules/probe/inbound/http/routes.ts'
    for (const code of [value, type, handle])
      expect([code, pairs(inbound, code)]).toEqual([code, { route: 1, transport: 0 }])
    for (const file of [
      'platform/http/probe.ts',
      'platform/websocket/probe.ts',
      'platform/mcp/probe.ts',
      'bootstrap/httpApplication.ts',
      'bootstrap/httpRoutes.ts',
    ])
      for (const code of [value, type, handle])
        expect([file, code, pairs(`packages/backend/src/${file}`, code)]).toEqual([
          file,
          code,
          { route: 0, transport: 1 },
        ])
    // The client type is erased (only its values count); other platform directories are not transports.
    expect(pairs(inbound, handleType)).toEqual({ route: 0, transport: 0 })
    expect(pairs('packages/backend/src/platform/events/probe.ts', value)).toEqual({
      route: 0,
      transport: 0,
    })
  })
})
