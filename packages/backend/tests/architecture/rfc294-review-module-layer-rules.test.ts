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
//   schema-table-import     application/engine 不得 import `@/db/schema`（表属于 infrastructure）；
//   infrastructure-import   domain/application/engine 不得 import 本模块或他模块的 infrastructure/**。
// 存量逐条入 `MODULE_LAYER_RULE_DEBT`，只降不升；每条点名清偿波次；修掉后必须同批销账。
//
// RFC-661（RFC-294 S19；review-2026-12-06 F32）：`src/db/schema` 于 2026-10-26 删除后，表一律经
// `@/platform/persistence/sessionTables` 取，上面三条看不见。新增两条按持久化面（`PERSISTENCE_SURFACE`）判：
//   persistence-surface-import            domain / engine / inbound 不取持久化面（类型与值）；application 不取它的值；
//   application-persistence-type-import   application 以类型取持久化面——只许 rfc376 KNOWN 精确登记的条目。
// `schema-table-import` 的 `src/db/schema` 已是墓碑；`inbound-db-import` 与 `domain-adapter-import` 的 `src/db` 仍是活规则。

import { describe, expect, test } from 'bun:test'

import { sourceUnit, type SourceUnit } from './census'

import {
  createGateCorpus,
  moduleLayerViolations as detectModuleLayers,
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
  test('domain 导入 node:fs / @/db 会被报', () => {
    expect(
      moduleLayerViolations([
        sourceUnit(
          'packages/backend/src/modules/probe/domain/probe.ts',
          "import { readFileSync } from 'node:fs'\nimport type { DbClient } from '@/db/client'\n",
        ),
      ]).map((violation) => violation.specifier),
    ).toEqual(['@/db/client', 'node:fs'])
  })

  test('application 导入 @/db/schema 会被报，导入 @/db/txSync 事务合同不报', () => {
    expect(
      moduleLayerViolations([
        sourceUnit(
          'packages/backend/src/modules/probe/application/probe.ts',
          "import { tasks } from '@/db/schema'\nimport type { DbTxSync } from '@/db/txSync'\n",
        ),
      ]).map((violation) => violation.rule),
    ).toEqual(['schema-table-import'])
  })

  test('application / engine 导入 infrastructure 会被报（相对路径与 @/modules 两种写法）', () => {
    expect(
      moduleLayerViolations([
        sourceUnit(
          'packages/backend/src/modules/probe/application/adapters/probe.ts',
          "import { SqliteStore } from '../../infrastructure/sqliteStore'\n",
        ),
        sourceUnit(
          'packages/backend/src/modules/probe/engine/probe.ts',
          "import type { Registry } from '@/modules/probe/infrastructure/registry'\n",
        ),
      ]).map((violation) => `${violation.rule}:${violation.edgeKind}`),
    ).toEqual(['infrastructure-import:value', 'infrastructure-import:type'])
  })

  test('composition / infrastructure 层与合规的 application 文件不报', () => {
    expect(
      moduleLayerViolations([
        sourceUnit(
          'packages/backend/src/modules/probe/composition/probe.ts',
          "import { tasks } from '@/db/schema'\nimport { store } from '../infrastructure/store'\n",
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
        sourceUnit(path, "import '@/db'; import '@/modules/other/inbound/handler'"),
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
    expect(
      moduleLayerViolations([sourceUnit(path, "import type { X } from '../ports/neutral'")]),
    ).toEqual([])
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
    "import { frozenNativeTableSets } from '@/platform/persistence/migration/epoch1/tables'",
    "import { nativeTableSets } from '@/bootstrap/persistenceSchema'",
    "import { contentObjects } from '@/platform/content/infrastructure/persistence/schema'",
    "import { probes } from '@/modules/probe/composition/schema'",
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
    // inbound has no infrastructure rule for its own context, so its own table definitions are the surface too.
    expect(
      rules(
        'packages/backend/src/modules/probe/inbound/http/routes.ts',
        "import type { probes } from '../../infrastructure/persistence/schema'",
      ),
    ).toEqual(['persistence-surface-import'])
  })
  test('the two src/db table re-exports are surface: application and engine type imports are seen', () => {
    // RFC-661 implementation gate: `@/db/observation` and `@/db/graphDevelopment` re-export 8 tables; before they joined
    // the surface, a type import of one from application or engine matched no rule.
    for (const target of ['@/db/observation', '@/db/graphDevelopment']) {
      expect(
        rules(
          'packages/backend/src/modules/probe/application/ports/probe.ts',
          `import type { t } from '${target}'`,
        ),
      ).toEqual(['application-persistence-type-import'])
      expect(
        rules(
          'packages/backend/src/modules/probe/engine/probe.ts',
          `import type { t } from '${target}'`,
        ),
      ).toEqual(['persistence-surface-import'])
    }
    // Only those two joined: the rest of src/db (the client handle) keeps its own rules.
    expect(
      rules(
        'packages/backend/src/modules/probe/engine/probe.ts',
        "import type { DbClient } from '@/db/client'",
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
    expect(
      rules(
        'packages/backend/src/modules/probe/application/probe.ts',
        "import { probes } from '../infrastructure/persistence/schema'",
      ),
    ).toEqual(['infrastructure-import'])
    expect(
      rules(
        'packages/backend/src/modules/probe/application/probe.ts',
        "import { probes } from '../composition/schema'",
      ),
    ).toEqual(['application-composition-import'])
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
  test('inbound keeps the src/db rule: the client handle fails as a value and as a type', () => {
    for (const code of [
      "import { openDb } from '@/db/client'",
      "import type { DbClient } from '@/db/client'",
    ])
      expect(rules('packages/backend/src/modules/probe/inbound/probe.ts', code)).toEqual([
        'inbound-db-import',
      ])
  })
  test('report counts: route-to-db reads module inbound, transport-to-db reads the transports and server.ts', () => {
    const pairs = (path: string, code: string) => {
      const corpus = createGateCorpus([sourceUnit(path, code)])
      return {
        route: persistencePairs(corpus, INBOUND_PERSISTENCE_SOURCE).length,
        transport: persistencePairs(corpus, TRANSPORT_PERSISTENCE_SOURCE).length,
      }
    }
    const value = "import { tablesOf } from '@/platform/persistence/sessionTables'"
    const type = "import type { PersistenceTables } from '@/platform/persistence/sessionTables'"
    const handle = "import { openDb } from '@/db/client'"
    const handleType = "import type { DbClient } from '@/db/client'"
    const inbound = 'packages/backend/src/modules/probe/inbound/http/routes.ts'
    for (const code of [value, type, handle])
      expect([code, pairs(inbound, code)]).toEqual([code, { route: 1, transport: 0 }])
    for (const file of [
      'platform/http/probe.ts',
      'platform/websocket/probe.ts',
      'platform/mcp/probe.ts',
      'server.ts',
    ])
      for (const code of [value, type, handle])
        expect([file, code, pairs(`packages/backend/src/${file}`, code)]).toEqual([
          file,
          code,
          { route: 0, transport: 1 },
        ])
    // The client type is erased (only `src/db/` values count); other platform directories are not transports.
    expect(pairs(inbound, handleType)).toEqual({ route: 0, transport: 0 })
    expect(pairs('packages/backend/src/platform/events/probe.ts', value)).toEqual({
      route: 0,
      transport: 0,
    })
  })
})
