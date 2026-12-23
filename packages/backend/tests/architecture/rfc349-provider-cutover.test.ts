// RFC-395 II-pre：守卫改锁生产路径或删除后的精确存量，保留原扫描判据。
// RFC-349 T2/T5/T6 — provider cutover is a production architecture contract,
// not a collection of PostgreSQL adapter unit tests.  The migration is not
// source-complete while business/application/transport code still imports the
// SQLite DB surface or while a compiled daemon bypasses the verified generation
// pointer and opens db.sqlite directly.

import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, importEdges, moduleLocation, sourceUnit, type SourceUnit } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const units = backendUnits(REPO_ROOT)

/**
 * Exact legacy debt at the provider-neutral boundary.
 *
 * These entries are not approved examples. They pin every remaining place
 * where application/public/transport code names a concrete provider adapter,
 * so the inventory can only shrink. New code must accept an owner-defined
 * port from bootstrap instead of importing another SQLite/PostgreSQL factory.
 */
const PROVIDER_SPECIFIC_BUSINESS_DEPENDENCY_DEBT = [
  'packages/backend/src/modules/system-operations/application/databaseMigrationRunner.ts -> @/platform/persistence/postgresqlLogicalTarget :: PostgresqlLogicalTarget',
  'packages/backend/src/modules/system-operations/application/databaseMigrationRunner.ts -> @/platform/persistence/postgresqlPreflight :: preflightPostgresqlTarget',
  'packages/backend/src/modules/system-operations/application/databaseMigrationRunner.ts -> @/platform/persistence/postgresqlRuntime :: PostgresqlDatabaseRuntime',
  'packages/backend/src/modules/system-operations/application/databaseMigrationRunner.ts -> @/platform/persistence/sqliteLogicalSource :: SqliteLogicalSource,SqliteLogicalSourceSnapshot',
  // RFC-480：task-execution `public/participants.ts` 撤出 `assertTaskExecutionContext` / `createTaskExecutionContext` /
  // `runWithTaskExecutionContext` 三个转出（模块外零消费），public 不再取 composition 的 SQLite 上下文，这条债销账。
  // RFC-457：备份 VACUUM / quick_check 的 worker 入口迁入 `platform/persistence/sqlite`，与它包着的 provider 机制同目录，
  // 不再是业务层取 provider 机制，这条债销账。
  // RFC-468：`services/nodeRunMint.ts` 删除，铸行入口迁入 task-execution infrastructure（机制边界），这条债销账。
  // RFC-466：`services/resourceAcl.ts` 兼容 facade 退役（消费方改取 resource-catalog 自己的合同），这两条债销账。
  // RFC-367：`services/runtime/opencode/distillSessionCapture.ts` 随事后蒸馏会话走查一并删除
  // （记录改由 runSystemAgent 的实时事件流经 memory 自己的 sink 落库），这条债销账。
  // RFC-371：该只读边读取 OpenCode 原生文件格式，两种 AW provider 共用；随 runtime W9-D 一起迁移。
  // RFC-492：运行时驱动一族整族迁入 runtime-management 的 `infrastructure/drivers/`（适配层，不再是业务 / 传输层），
  // opencode 的 nativeUsage / sessionCapture / sessionWalk / subagentLiveCapture 取只读 SQLite 的四条债随之销账。
  // RFC-359 AC-1（plan §5hn 批次二 ①②）：`services/scheduleLaunch.ts` 已删除，这条债随之销账。
  // RFC-359 AC-6：`TaskContinuationDependencies.db` 放宽到中立句柄（被测的 `buildStartTaskDeps` 只把它原样
  // 透传，用例自己就断言 `expect(withCmd.db).toBe(db)`），类型来源随之换成同目录的
  // RFC-399 B6 已删除旧 transport 桶；原查询经 RepositoryPreparationLookup 注入。
  // RFC-478：`services/task.ts` 退役，延后准备的组解析改经 task 自有的准备绑定，这条债随之销账。
  // RFC-359 AC-1（plan §5hn 之后的盘点，第 2 / 3 刀）：纯读三件 + 列表三件合一，
  // `getTaskDiff` / `getNodeRunStdout` / `getNodeRunEvents` / `listTasks` / `listTaskItems`
  // 连同它们独占的 `gt` / `nodeRunEvents` / `SQL` / `count` / `isNull` / `lifecycleAlerts`
  // 一起从这条债里消失（债只降不升，这是连着两次收敛）。
  // RFC-359 AC-1（第 11 刀）：cancel 合一，`taskExecutionOwners` 随取消实现一起离开这条债
  //（回收任务持有者那一步现在只在共用的 `cancelTaskProjection` 里做）。债只降不升。
  // RFC-469：`services/taskAuthorization.ts` 删除（生产里只剩一行空导入），这两条债销账。
  // RFC-359 AC-1（plan §5hn 之后的盘点，第 5 刀的前置）：`taskDelete.ts` 的库句柄从
  // bun:sqlite 专有的 `LegacySqliteTaskDatabase` 放宽到中立别名——卡住它的只有五处 `.get()`
  // （bun:sqlite 独有的同步终结符），改写成 `await … .limit(1)` 之后整份实现就是普通
  // drizzle 查询 + 中立事务原语了。**债的形状变了但没长**：换的是同一条边上的一个类型名。
] as const

/** Only these roots may resolve the durable provider generation. */
const PROVIDER_SELECTION_SITES = [
  'packages/backend/src/bootstrap/daemonStart.ts',
  'packages/backend/src/cli/dbCompact.ts',
  'packages/backend/src/cli/migrationReport.ts',
  'packages/backend/src/modules/system-operations/infrastructure/local/doctorDiagnostics.ts',
] as const

function isBusinessOrTransport(unit: SourceUnit): boolean {
  const location = moduleLocation(unit.path)
  if (location !== null) {
    const layer = location.rest.split('/')[0]
    // RFC-661 (review-2026-12-06 F32 class): module inbound adapters are today's transports (`routes/` was emptied by RFC-641).
    return (
      layer === 'application' ||
      layer === 'domain' ||
      layer === 'engine' ||
      layer === 'public' ||
      layer === 'inbound'
    )
  }
  // `auth` predates the bounded-context module layout. Its provider adapters
  // and root composition are infrastructure even though the directory itself
  // sits beside the transport folders. Keep the application and compatibility
  // facades in the negative corpus; only the explicit provider-owning surfaces
  // are exempt from the transport rule.
  if (/\/src\/auth\/infrastructure\//.test(unit.path)) return false
  if (/\/src\/auth\/composition\.ts$/.test(unit.path)) return false
  // RFC-644: the MCP transport moved into platform/mcp; it stays a transport for this rule. RFC-661: `platform/http` and
  // the HTTP application (`server.ts` until RFC-734) are transports too; `mcp`, `routes`, `services` and `ws` no longer exist
  // and stay as tombstones.
  return (
    /\/src\/(?:auth|mcp|platform\/http|platform\/mcp|platform\/websocket|routes|services|ws)\//.test(
      unit.path,
    ) || /\/src\/bootstrap\/http(?:Application|Routes)\.ts$/.test(unit.path)
  )
}

/** The SQLite client by any path, alias or relative. */
const SQLITE_CLIENT_IMPORT = /from\s+['"][^'"]*\/sqlite\/databaseClient['"]/

function isDatabaseMechanism(specifier: string): boolean {
  return (
    /^@\/platform\/persistence\/sqlite(?:\/|$)/.test(specifier) ||
    specifier === 'bun:sqlite' ||
    specifier === 'drizzle-orm' ||
    specifier.startsWith('drizzle-orm/')
  )
}

/**
 * Exact mechanism edges that crossed into a provider-neutral layer. Keeping
 * syntax and value/type kind in the finding makes static imports, type-only
 * aliases, re-exports, dynamic imports and require() independently auditable.
 */
function databaseMechanismDependencies(source: SourceUnit): string[] {
  if (!isBusinessOrTransport(source)) return []
  return importEdges(source)
    .filter((edge) => isDatabaseMechanism(edge.specifier))
    .map((edge) => `${source.path} -> ${edge.specifier} :: ${edge.syntax}:${edge.kind}`)
    .sort()
}

function isProviderSpecificSpecifier(specifier: string): boolean {
  const basename = specifier.split('/').at(-1) ?? ''
  return /sqlite|postgresql/i.test(basename)
}

/**
 * Provider-specific import declarations in layers that must consume closed
 * ports. Infrastructure/composition/bootstrap are deliberately outside this
 * matcher: explicit adapter names are correct at the mechanism boundary.
 */
function providerSpecificDependencies(source: SourceUnit): string[] {
  if (!isBusinessOrTransport(source)) return []
  const findings: string[] = []
  for (const statement of source.source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text
      const specifierIsSpecific = isProviderSpecificSpecifier(specifier)
      const bindings: string[] = []
      const clause = statement.importClause
      if (clause === undefined) {
        if (specifierIsSpecific) bindings.push('side-effect')
      } else {
        if (
          clause.name !== undefined &&
          (specifierIsSpecific || /Sqlite|Postgresql/.test(clause.name.text))
        ) {
          bindings.push(`default:${clause.name.text}`)
        }
        const named = clause.namedBindings
        if (named !== undefined && ts.isNamespaceImport(named)) {
          if (specifierIsSpecific || /Sqlite|Postgresql/.test(named.name.text)) {
            bindings.push(`*:${named.name.text}`)
          }
        } else if (named !== undefined) {
          for (const element of named.elements) {
            const imported = (element.propertyName ?? element.name).text
            if (specifierIsSpecific || /Sqlite|Postgresql/.test(imported)) {
              bindings.push(imported)
            }
          }
        }
      }
      if (bindings.length > 0) {
        findings.push(`${source.path} -> ${specifier} :: ${bindings.sort().join(',')}`)
      }
    }

    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      const specifier = statement.moduleSpecifier.text
      const specifierIsSpecific = isProviderSpecificSpecifier(specifier)
      const bindings: string[] = []
      if (statement.exportClause === undefined) {
        if (specifierIsSpecific) bindings.push('export:*')
      } else if (ts.isNamespaceExport(statement.exportClause)) {
        if (specifierIsSpecific || /Sqlite|Postgresql/.test(statement.exportClause.name.text)) {
          bindings.push(`export:*:${statement.exportClause.name.text}`)
        }
      } else {
        for (const element of statement.exportClause.elements) {
          const imported = (element.propertyName ?? element.name).text
          if (specifierIsSpecific || /Sqlite|Postgresql/.test(imported)) {
            bindings.push(`export:${imported}`)
          }
        }
      }
      if (bindings.length > 0) {
        findings.push(`${source.path} -> ${specifier} :: ${bindings.sort().join(',')}`)
      }
    }

    if (
      ts.isImportEqualsDeclaration(statement) &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      statement.moduleReference.expression !== undefined &&
      ts.isStringLiteralLike(statement.moduleReference.expression)
    ) {
      const specifier = statement.moduleReference.expression.text
      if (isProviderSpecificSpecifier(specifier) || /Sqlite|Postgresql/.test(statement.name.text)) {
        findings.push(`${source.path} -> ${specifier} :: import-equals:${statement.name.text}`)
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]!) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const specifier = node.arguments[0]!.text
      if (isProviderSpecificSpecifier(specifier)) {
        findings.push(
          `${source.path} -> ${specifier} :: ${
            node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'dynamic-import' : 'require'
          }`,
        )
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source.source)
  return [...new Set(findings)].sort()
}

function importsProviderSelector(source: SourceUnit): boolean {
  for (const statement of source.source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteralLike(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.endsWith('platform/persistence/databaseProviderRuntime')
    ) {
      continue
    }
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || ts.isNamespaceImport(bindings)) continue
    if (
      bindings.elements.some((element) =>
        /^resolveDatabaseProvider(?:Runtime|Selection)$/.test(
          (element.propertyName ?? element.name).text,
        ),
      )
    ) {
      return true
    }
  }
  return false
}

function providerSelectionSites(corpus: readonly SourceUnit[]): string[] {
  return corpus
    .filter(importsProviderSelector)
    .map((source) => source.path)
    .sort()
}

function topLevelFunctionText(source: SourceUnit, name: string): string {
  const declaration = source.source.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  if (declaration === undefined) throw new Error(`missing top-level function ${name}`)
  return declaration.getText(source.source)
}

function unit(path: string): SourceUnit {
  const found = units.find((candidate) => candidate.path === path)
  if (found === undefined) throw new Error(`missing production source ${path}`)
  return found
}

describe('RFC-349 provider cutover', () => {
  test('production source corpus stays non-empty', () => {
    expect(units.length).toBeGreaterThanOrEqual(1_500)
  })

  test('business, application, public and transport surfaces own ports instead of DB mechanisms', () => {
    const violations = units.flatMap(databaseMechanismDependencies).sort()

    expect(violations).toEqual([])
  })

  test("negative fixture (RFC-661): today's transports — module inbound, platform/http, the HTTP application — are covered", () => {
    for (const path of [
      'packages/backend/src/modules/orders/inbound/http/orderRoutes.ts',
      'packages/backend/src/platform/http/orders.ts',
      'packages/backend/src/bootstrap/httpApplication.ts',
      'packages/backend/src/bootstrap/httpRoutes.ts',
    ]) {
      expect(
        databaseMechanismDependencies(
          sourceUnit(path, "import { client } from '@/platform/persistence/sqlite/databaseClient'"),
        ),
      ).toEqual([`${path} -> @/platform/persistence/sqlite/databaseClient :: static-import:value`])
    }
    expect(
      databaseMechanismDependencies(
        sourceUnit(
          'packages/backend/src/modules/orders/infrastructure/orderStore.ts',
          "import { client } from '@/platform/persistence/sqlite/databaseClient'",
        ),
      ),
    ).toEqual([])
  })

  test('negative fixture: every DB import syntax is rejected outside infrastructure', () => {
    const service = sourceUnit(
      'packages/backend/src/services/orders.ts',
      [
        "import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'",
        "export { dbTxSync } from '@/platform/persistence/sqlite/txSync'",
        "const dialect = await import('drizzle-orm/pg-core')",
        "const sqlite = require('bun:sqlite')",
      ].join('\n'),
    )
    expect(databaseMechanismDependencies(service)).toEqual([
      'packages/backend/src/services/orders.ts -> @/platform/persistence/sqlite/databaseClient :: static-import:type',
      'packages/backend/src/services/orders.ts -> @/platform/persistence/sqlite/txSync :: export:value',
      'packages/backend/src/services/orders.ts -> bun:sqlite :: require:value',
      'packages/backend/src/services/orders.ts -> drizzle-orm/pg-core :: dynamic-import:value',
    ])

    const adapter = sourceUnit(
      'packages/backend/src/modules/orders/infrastructure/sqliteOrders.ts',
      "import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'\n",
    )
    expect(databaseMechanismDependencies(adapter)).toEqual([])
  })

  test('provider-specific business dependencies are exact legacy debt and cannot grow', () => {
    const observed = units.flatMap(providerSpecificDependencies).sort()
    expect(observed).toEqual([...PROVIDER_SPECIFIC_BUSINESS_DEPENDENCY_DEBT].sort())
  })

  test('the durable database provider is selected only at bootstrap and system-operation roots', () => {
    expect(providerSelectionSites(units)).toEqual([...PROVIDER_SELECTION_SITES].sort())
  })

  test('the HTTP application boundary mounts closed ports without selecting a provider', () => {
    const server = unit('packages/backend/src/bootstrap/httpRoutes.ts')
    const assembly = topLevelFunctionText(server, 'composeProviderAppDeps')

    expect(assembly).not.toMatch(/\b(?:compose|create)(?:Sqlite|Postgresql)/)
    expect(assembly).not.toMatch(/\b(?:DbClient|PostgresqlDatabaseClient)\b/)
    expect(assembly).not.toMatch(/input\.core\.provider\s*(?:===|!==|==|!=)/)
    expect(assembly).toContain('core: input.core')
  })

  test('negative fixture: a business provider factory and a second selector are both rejected', () => {
    const hardcoded = sourceUnit(
      'packages/backend/src/services/orders.ts',
      "import { composePostgresqlOrders } from '@/modules/orders/composition'\n",
    )
    expect(providerSpecificDependencies(hardcoded)).toEqual([
      'packages/backend/src/services/orders.ts -> @/modules/orders/composition :: composePostgresqlOrders',
    ])

    const reexport = sourceUnit(
      'packages/backend/src/modules/orders/public/operations.ts',
      "export { createSqliteOrders } from '../infrastructure/sqliteOrders'\n",
    )
    expect(providerSpecificDependencies(reexport)).toEqual([
      'packages/backend/src/modules/orders/public/operations.ts -> ../infrastructure/sqliteOrders :: export:createSqliteOrders',
    ])

    const dynamic = sourceUnit(
      'packages/backend/src/services/orderArchive.ts',
      "const adapter = await import('@/modules/orders/infrastructure/postgresqlOrders')\n",
    )
    expect(providerSpecificDependencies(dynamic)).toEqual([
      'packages/backend/src/services/orderArchive.ts -> @/modules/orders/infrastructure/postgresqlOrders :: dynamic-import',
    ])

    const selector = sourceUnit(
      'packages/backend/src/routes/orders.ts',
      "import { resolveDatabaseProviderRuntime } from '@/platform/persistence/databaseProviderRuntime'\n",
    )
    expect(providerSelectionSites([selector])).toEqual(['packages/backend/src/routes/orders.ts'])
  })

  test('daemon bootstrap selects the verified provider and mounts live migration admission', () => {
    const source = unit('packages/backend/src/bootstrap/daemonStart.ts').text

    expect(source).not.toMatch(SQLITE_CLIENT_IMPORT) // provider factory owns SQLite
    expect(source).toContain('resolveDatabaseProviderRuntime')
    expect(source).toContain('createDatabaseMigrationDaemonAdmission')
    const application = unit('packages/backend/src/bootstrap/daemonApplication.ts').text
    const session = unit('packages/backend/src/bootstrap/daemonSession.ts').text
    expect(session).toContain('composeDatabaseMigrationModule({')
    expect(application).toMatch(
      /composeProviderAppComposition\(\{[\s\S]*?databaseMigration: input.databaseMigration,/,
    )
    expect(application).toContain('taskExecution: taskExecutionModules')
    expect(source).toContain('.runBusinessRequest(')
  })

  test('standalone CLI bootstraps do not silently reopen SQLite after PostgreSQL cutover', () => {
    const source = unit('packages/backend/src/main.ts').text

    expect(source).not.toMatch(SQLITE_CLIENT_IMPORT) // user/package/ops share provider bootstrap
    expect(source).not.toMatch(/\bopenDb\s*\(/)
    // RFC-427: the command bootstraps moved from `main.ts` to bootstrap/; the same rule follows them.
    const bootstraps = unit('packages/backend/src/bootstrap/commandBootstraps.ts').text
    expect(bootstraps).not.toMatch(SQLITE_CLIENT_IMPORT)
    expect(bootstraps).not.toMatch(/\bopenDb\s*\(/)
    expect(bootstraps).toContain('prepareDatabaseProviderForBoot')
    // The CLI report owns provider resolution after command extraction. Keep both entry surfaces SQLite-free.
    const report = unit('packages/backend/src/cli/migrationReport.ts').text
    expect(report).not.toMatch(SQLITE_CLIENT_IMPORT)
    expect(report).not.toMatch(/\bopenDb\s*\(/)
    expect(report).toContain('resolveDatabaseProviderRuntime')
    expect(source).toContain('migrationReportCommand')
  })

  /**
   * The SQLite twin of every one of these adapters is synchronous (`dbTxSync`),
   * so a dropped `await` changes nothing there and everything here: the caller
   * resolves while the PostgreSQL transaction is still open, later reads race
   * it, and a failure surfaces as an unhandled rejection instead of the
   * operation's error. Two runtime-test persistence writers
   * (`markCaptureTerminal`, `failBeforeRun`) shipped exactly that shape.
   */
  test('every PostgreSQL transaction is awaited or returned, never fired and forgotten', () => {
    const floating: string[] = []
    for (const candidate of units) {
      if (!candidate.path.startsWith('packages/backend/src/')) continue
      const lines = candidate.text.split('\n')
      lines.forEach((line, index) => {
        if (!/^\s*runPostgresql[A-Za-z]*Transaction\s*\(/.test(line)) return
        // A concise arrow body (`… =>` on the line above) is a return.
        const previous = lines
          .slice(0, index)
          .reverse()
          .find((candidateLine) => candidateLine.trim().length > 0)
        if (previous !== undefined && /=>\s*$/.test(previous)) return
        floating.push(`${candidate.path}:${index + 1}`)
      })
    }
    expect(floating).toEqual([])
  })
})
