import { closeProviderFixtureApplications } from './providerFixtureCleanup'
import { drainTaskLifecycleTestEffects } from './taskLifecycleEffectDrain'
// RFC-359 W5-T19e —— 双引擎测试 harness：**双引擎是缺省**（design.md §11.1）。
// RFC-397：派发视图包含失败 SQLSTATE 与 BEGIN；成功语句视图仍用于既有形状守卫。
//
// `describeEachProvider(name, body)` 把 body 各跑一遍：SQLite 用内存库；PostgreSQL 用
// `AW_TEST_POSTGRESQL_URL`（回退 `RFC357_DATABASE_URL`）指向的真库。PostgreSQL 缺 URL
// **不是 skip 而是 fail**——「无库则跳过」正是 `design/dual-provider-parity-audit-2026-09-04.md`
// 里 12 条 P0 穿过全部验收的机制。本地只想跑 SQLite 时显式 `AW_TEST_PROVIDERS=sqlite`；
// Ubuntu CI 分片带 postgres 服务容器并保持双引擎；macOS 与 Windows 原生平台 lane
// 没有 PostgreSQL 服务，显式选择 sqlite。
//
// body 拿到的是 `DatabaseSession` + `EngineCapabilities` + provider-中立客户端，**拿不到
// provider 名**。测试要按引擎分叉时只能走 capabilities（例如 `isolation === 'exclusive'`）。
//
// 默认安装 epoch-2 head、install-only seeds 与完整 meta；只有显式历史 prefix 使用 V1。
// SQLite 每例新建；PostgreSQL 每文件安装一次，每例恢复业务与 meta 的完整初始快照。

import { afterAll, afterEach, beforeAll, beforeEach, describe, test } from 'bun:test'
import { SQL } from 'bun'
import { randomUUID } from 'node:crypto'
import { getTableName, type Table } from 'drizzle-orm'

import { persistenceHead } from '@/bootstrap/persistenceHead'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { isPostgresqlSerializationFailure } from '@/platform/persistence/postgresqlSerializationRetry'
import type { EngineCapabilities } from '@/platform/persistence/capabilities'
import {
  databaseSessionFor,
  type DatabaseSession,
} from '@/platform/persistence/databaseTransaction'
import {
  resetPostgresqlGenerationWriteCacheForTests,
  type PostgresqlDatabaseClient,
} from '@/platform/persistence/postgresqlDatabaseClient'
import type {
  InstrumentedPostgresqlDatabaseRuntime,
  PostgresqlDatabaseRuntime,
  PostgresqlReservedConnection,
  PostgresqlTransactionConnection,
} from '@/platform/persistence/postgresqlRuntime'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import { createTestDb } from './testDatabase'
import {
  fixtureCacheKey,
  materializeTestFixtureBytes,
  TEST_FIXTURE_CACHE_ENV,
} from './testFixtureCache'
import {
  recordStatements as recordSqliteStatements,
  type RecordedStatement,
  type DispatchedConnection,
  type DispatchedStatement,
  statementFailureCode,
  tagDispatchedConnection,
  type StatementFilter,
  type StatementRecording,
} from './statementRecorder'

import type { queryRows as QueryRowsFn } from '@/platform/persistence/queryHelpers'
import type { frozenEpoch1Registry as FrozenEpoch1RegistryFn } from '@/platform/persistence/migration/epoch1/definitions'
import type { frozenEpoch1Contract as FrozenEpoch1ContractFn } from '@/platform/persistence/migration/epoch1/contract'
import type { migratePostgresqlSchema as MigratePostgresqlSchemaFn } from '@/platform/persistence/migration/legacy/postgresqlMigrator'
import type {
  createFrozenEpoch1Db as CreateFrozenEpoch1DbFn,
  createFrozenPostgresqlClient as CreateFrozenPostgresqlClientFn,
  frozenTableSets as FrozenTableSetsFn,
  FROZEN_MIGRATIONS as FrozenMigrationsVal,
} from '../migration-freeze'
import type { createPostgresqlDatabaseRuntime as CreatePostgresqlDatabaseRuntimeFn } from '@/platform/persistence/postgresqlRuntime'
import type { createPostgresqlDatabaseClient as CreatePostgresqlDatabaseClientFn } from '@/platform/persistence/postgresqlDatabaseClient'
import type { persistenceSchemaBinding as PersistenceSchemaBindingFn } from '@/bootstrap/persistenceSchema'
import type { createPostgresqlTestDatabase as CreatePostgresqlTestDatabaseFn } from './testDatabase'

const EPOCH2_META_DIGEST = digestSchemaContract(EPOCH2_META_TABLES)
const POSTGRESQL_TEMPLATE_BUSY_MAX_ATTEMPTS = 16
const POSTGRESQL_TEMPLATE_BUSY_BASE_DELAY_MS = 50
const POSTGRESQL_TEMPLATE_BUSY_MAX_DELAY_MS = 600
const POSTGRESQL_TEMPLATE_DRAIN_POLL_ATTEMPTS = 40
const POSTGRESQL_TEMPLATE_DRAIN_POLL_DELAY_MS = 25

let epoch1FreezeModulesPromise:
  | Promise<{
      queryRows: typeof QueryRowsFn
      frozenEpoch1Registry: typeof FrozenEpoch1RegistryFn
      frozenEpoch1Contract: typeof FrozenEpoch1ContractFn
      migratePostgresqlSchema: typeof MigratePostgresqlSchemaFn
      createFrozenEpoch1Db: typeof CreateFrozenEpoch1DbFn
      createFrozenPostgresqlClient: typeof CreateFrozenPostgresqlClientFn
      frozenTableSets: typeof FrozenTableSetsFn
      FROZEN_MIGRATIONS: typeof FrozenMigrationsVal
    }>
  | undefined

function loadEpoch1FreezeModules() {
  return (epoch1FreezeModulesPromise ??= (async () => {
    const [queryHelpers, epoch1Defs, epoch1Contract, pgMigrator, migrationFreeze] =
      await Promise.all([
        import('@/platform/persistence/queryHelpers'),
        import('@/platform/persistence/migration/epoch1/definitions'),
        import('@/platform/persistence/migration/epoch1/contract'),
        import('@/platform/persistence/migration/legacy/postgresqlMigrator'),
        import('../migration-freeze'),
      ])
    return {
      queryRows: queryHelpers.queryRows,
      frozenEpoch1Registry: epoch1Defs.frozenEpoch1Registry,
      frozenEpoch1Contract: epoch1Contract.frozenEpoch1Contract,
      migratePostgresqlSchema: pgMigrator.migratePostgresqlSchema,
      createFrozenEpoch1Db: migrationFreeze.createFrozenEpoch1Db,
      createFrozenPostgresqlClient: migrationFreeze.createFrozenPostgresqlClient,
      frozenTableSets: migrationFreeze.frozenTableSets,
      FROZEN_MIGRATIONS: migrationFreeze.FROZEN_MIGRATIONS,
    }
  })())
}

let pgHarnessModulesPromise:
  | Promise<{
      createPostgresqlDatabaseRuntime: typeof CreatePostgresqlDatabaseRuntimeFn
      createPostgresqlDatabaseClient: typeof CreatePostgresqlDatabaseClientFn
      persistenceSchemaBinding: typeof PersistenceSchemaBindingFn
      createPostgresqlTestDatabase: typeof CreatePostgresqlTestDatabaseFn
    }>
  | undefined

function loadPostgresqlHarnessModules() {
  return (pgHarnessModulesPromise ??= (async () => {
    const [pgRuntime, pgClient, persistenceSchema, testDatabase] = await Promise.all([
      import('@/platform/persistence/postgresqlRuntime'),
      import('@/platform/persistence/postgresqlDatabaseClient'),
      import('@/bootstrap/persistenceSchema'),
      import('./testDatabase'),
    ])
    return {
      createPostgresqlDatabaseRuntime: pgRuntime.createPostgresqlDatabaseRuntime,
      createPostgresqlDatabaseClient: pgClient.createPostgresqlDatabaseClient,
      persistenceSchemaBinding: persistenceSchema.persistenceSchemaBinding,
      createPostgresqlTestDatabase: testDatabase.createPostgresqlTestDatabase,
    }
  })())
}

export type TestProvider = 'sqlite' | 'postgresql'

const DEFAULT_PROVIDERS: readonly TestProvider[] = ['sqlite', 'postgresql']
const POSTGRESQL_URL_ENVS = ['AW_TEST_POSTGRESQL_URL', 'RFC357_DATABASE_URL'] as const
const GENERATION_ID = 'dbg_each_provider_harness'
const OPERATION_ID = 'lcop_each_provider_harness'
// 仅新增多库 setup/cleanup 使用独立预算；默认单库 hook 与业务 test 的原超时不变。
const POSTGRESQL_DATABASE_SETUP_TIMEOUT_MS = 60_000
// 为 30s 连接池关闭配置与一次 60s 语句窗口预留顺序清理预算。
const POSTGRESQL_DATABASE_CLEANUP_TIMEOUT_MS = 90_000
/**
 * 每个用例前的快照回滚预算。**必须显式给**：这个 `beforeEach` 做的是对一台真实
 * PostgreSQL 的整库快照恢复，而 bun 的默认 hook 预算是 5s——`beforeAll` / `afterAll`
 * 早就各自显式给了 60s / 90s，只有它一直吃默认值。CI 上 runner 一忙（同 job 里还并行着
 * 别的分片），一次回滚偶尔越过 5s，于是随机某个用例以
 * 「a beforeEach/afterEach hook timed out for this test」收场——与被测代码无关，
 * 2026-09-11 的 real-PostgreSQL 泳道就是这么红的（`rfc359-w14-legacy-mission-execution`）。
 * 判据不变（超时仍然会失败），变的只是预算与它实际要做的事相称。
 */
export const POSTGRESQL_DATABASE_RESET_TIMEOUT_MS = 30_000
/**
 * SQLite 泳道每个用例前的建库预算。**同样必须显式给**——上面那段注释只把 PG 泳道的
 * 5s 默认值修掉了，SQLite 这一侧一直吃默认值，于是同一类红在 2026-09-18 的
 * `Backend tests (macos-latest shard 4/6)` 上换个泳道又来了一次（`rfc258-file-symbols`
 * 的第一条用例以「a beforeEach/afterEach hook timed out for this test」收场，5254.97ms，
 * 与被测代码无关——同文件紧随其后的三条用例各自 393 / 113 / 120ms 就过了）。
 *
 * 成因不是「SQLite 建库慢」，而是**进程内第一次**建库要付一次性成本：本机实测同一进程里
 * 连续六次 `createInMemoryDb(MIGRATIONS)`（73 个迁移）是 354.0 / 3.0 / 2.7 / 2.8 / 2.9 / 2.7 ms
 * ——首次比之后贵两个数量级。`bun test --isolate` 每个文件一个新进程，于是**每个文件的第一条
 * 用例**都要付这一次；runner 一忙，这 354ms 越过 5s 并不需要多离谱的抖动。
 *
 * 判据不变（超时仍然失败），变的只是预算与它实际要做的事相称。
 */
const SQLITE_DATABASE_RESET_TIMEOUT_MS = 30_000

/** 纯函数：从环境解析要跑的引擎集合。缺省两个都跑；只接受 sqlite / postgresql。 */
export function resolveTestProviders(
  env: Readonly<Record<string, string | undefined>>,
): readonly TestProvider[] {
  const raw = env['AW_TEST_PROVIDERS']
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_PROVIDERS
  const out: TestProvider[] = []
  for (const part of raw.split(',')) {
    const name = part.trim()
    if (name.length === 0) continue
    if (name !== 'sqlite' && name !== 'postgresql') {
      throw new Error(`AW_TEST_PROVIDERS 只接受 sqlite / postgresql（逗号分隔），收到 '${name}'`)
    }
    if (!out.includes(name)) out.push(name)
  }
  if (out.length === 0) {
    throw new Error('AW_TEST_PROVIDERS 至少要列出一个引擎；不设它就是双引擎缺省')
  }
  return out
}

/** 持有 PostgreSQL URL 的环境变量**名**（runtime 按名读 URL，不接受裸 URL）。 */
export function resolvePostgresqlTestUrlEnv(
  env: Readonly<Record<string, string | undefined>>,
): (typeof POSTGRESQL_URL_ENVS)[number] | undefined {
  return POSTGRESQL_URL_ENVS.find((name) => (env[name] ?? '').length > 0)
}

/**
 * Application composition receives the actual selected mechanism, never a cast of the ORM client.
 * RFC-651: `legacyDaemonTestAccess` states the fixture's pre-RFC-221 daemon-token access ('ready' fixtures true,
 * 'required' false); a hand-built binding that omits it gets the HTTP helper's default.
 */
export type ProviderApplicationBinding =
  | Readonly<{ provider: 'sqlite'; db: DbClient; legacyDaemonTestAccess?: boolean }>
  | Readonly<{
      provider: 'postgresql'
      db: PostgresqlDatabaseClient
      runtime: InstrumentedPostgresqlDatabaseRuntime
      databaseConfig: Extract<DatabaseConfig, { provider: 'postgresql' }>
      legacyDaemonTestAccess?: boolean
    }>

export interface ProviderDatabaseHarness {
  /** provider-中立客户端：两个引擎上是同一套 drizzle query builder。 */
  readonly db: PersistenceDb
  readonly session: DatabaseSession
  readonly capabilities: EngineCapabilities
  /** Bootstrap-only test composition; the runtime and client share the original recorded pool. */
  readonly applicationBinding: ProviderApplicationBinding
  /** 仅测试夹具的 DDL：经本库 native/runtime 执行，不走业务客户端的 SQL 编译器。 */
  executeFixtureDdl(statement: string): Promise<void>
  /** Restore this database through the same complete fixture path used before each test. */
  restoreFixture(): Promise<void>
  /**
   * RFC-359 W6-T27 —— 录制其后**实际执行**的每条语句（含绑定参数与取回行数），两个引擎
   * 同一形状。SQLite 包 bun:sqlite 连接，PostgreSQL 包连接池，因此 drizzle 与裸 SQL
   * 两条路都抓得到。`stop()` 结束录制。
   *
   * 性能守卫靠它做「语句条数不随行数增长」「取回行数有界」这类**确定性**判据——
   * 那是比墙钟毫秒稳得多的性能形状信号（`docs/audit-backlog.md` §O(k²) 守卫那条）。
   */
  recordStatements(keeps?: StatementFilter): StatementRecording
  /**
   * 取一条已录到的语句在**当前引擎**上的执行计划文本。
   * SQLite 渲染 `EXPLAIN QUERY PLAN`，PostgreSQL 渲染 `EXPLAIN`；两侧都带**真实绑定参数**
   * ——字面量 / NULL 占位下引擎会选出生产里根本不存在的计划（RFC-311 实测）。
   * 引擎解释不了的语句返回空串，调用方据此跳过而不是假装审计过。
   */
  explain(statement: RecordedStatement): Promise<string>
}

export interface ProviderHarness extends ProviderDatabaseHarness {
  /** 同一个所选 provider 的独立真库；原有端口始终指向第 0 库。 */
  database(index: number): ProviderDatabaseHarness
}

export interface DescribeEachProviderOptions {
  /** Explicit fixture-source engines (for cross-provider copy tests); targets retain the environment defaults. */
  readonly providers?: readonly TestProvider[]
  /** Frozen SQLite migration prefix for historical-upgrade fixtures; PostgreSQL also opts into V1's frozen epoch-1 history. */
  readonly sqliteMigrationsFolder?: string
  /** 同 `createInMemoryDb` 的 `bootstrap`：'required' 时不把 auth_login_policy 标成已 bootstrap。 */
  readonly bootstrap?: 'required'
  /** 在 setup 中创建的独立数据库数量；每个用例分别重置，默认 1。 */
  readonly databaseCount?: number
  /**
   * 是否在每个 `test(...)` 之间复位数据库状态；默认 `true`。
   * 仅允许严格只读且在 `beforeAll` 一次性投影不可变世界的套件显式传 `false`（RFC-690）。
   */
  readonly resetBetweenTests?: boolean
  readonly lifecycleDiagnostics?: Readonly<{ sourceFile: string }>
}

export interface ProviderHarnessLifecycleIdentity {
  readonly sourceFile: string
  readonly suite: string
}

export interface ProviderHarnessLifecycleRecord {
  readonly phase: string
  readonly state: 'enter' | 'fulfilled' | 'rejected'
  readonly atMs: number
  readonly errorCode?: string | number
}

export interface ProviderHarnessLifecycleEvent extends ProviderHarnessLifecycleIdentity {
  readonly groupId: number
  readonly operationId: string
  readonly kind: 'near-deadline' | 'rejected' | 'settled'
  readonly elapsedMs: number
  readonly events: readonly ProviderHarnessLifecycleRecord[]
}

export interface ProviderHarnessLifecyclePorts {
  now(): number
  schedule(callback: () => void, delayMs: number): { unref(): void; clear(): void }
  report(event: ProviderHarnessLifecycleEvent): void
}

export interface ProviderHarnessLifecyclePhase {
  run<T>(phase: string, operation: () => T): T
}

export interface ProviderHarnessLifecycleObserver {
  run<T>(phase: string, operation: (context: ProviderHarnessLifecyclePhase) => T): T
}

let providerHarnessLifecycleGroup = 0

/** Passive metadata only: the 4750ms observation threshold does not replace a hook timeout. */
export function createProviderHarnessLifecycleObserver(
  identity: ProviderHarnessLifecycleIdentity,
  ports: ProviderHarnessLifecyclePorts = {
    now: () => performance.now(),
    schedule(callback, delayMs) {
      const timer = setTimeout(callback, delayMs)
      return {
        unref: () => {
          timer.unref()
        },
        clear: () => clearTimeout(timer),
      }
    },
    report: (event) => console.warn('[each-provider-lifecycle]', JSON.stringify(event)),
  },
): ProviderHarnessLifecycleObserver {
  const groupId = ++providerHarnessLifecycleGroup
  let invocation = 0
  const safely = (operation: () => void) => {
    try {
      operation()
    } catch {
      /* Observation cannot change the original operation. */
    }
  }
  const now = () => {
    try {
      return ports.now()
    } catch {
      return 0
    }
  }
  const codeOf = (error: unknown): string | number | undefined => {
    try {
      if (typeof error !== 'object' || error === null) return undefined
      const code: unknown = Reflect.get(error, 'code')
      return typeof code === 'string' || typeof code === 'number' ? code : undefined
    } catch {
      return undefined
    }
  }
  return {
    run<T>(phase: string, operation: (context: ProviderHarnessLifecyclePhase) => T): T {
      const operationId = `${groupId}:${++invocation}`
      const startedAt = now()
      const events: ProviderHarnessLifecycleRecord[] = []
      let reported = false
      let settled = false
      let timer: ReturnType<ProviderHarnessLifecyclePorts['schedule']> | undefined
      const record = (
        name: string,
        state: ProviderHarnessLifecycleRecord['state'],
        error?: unknown,
      ) => {
        safely(() => {
          if (events.length === 64) events.splice(1, 1)
          const errorCode = state === 'rejected' ? codeOf(error) : undefined
          events.push({
            phase: name,
            state,
            atMs: now(),
            ...(errorCode === undefined ? {} : { errorCode }),
          })
        })
      }
      const report = (kind: ProviderHarnessLifecycleEvent['kind']) => {
        reported = true
        safely(() =>
          ports.report({
            ...identity,
            groupId,
            operationId,
            kind,
            elapsedMs: Math.max(0, now() - startedAt),
            events: [...events],
          }),
        )
      }
      const finish = (
        name: string,
        root: boolean,
        state: 'fulfilled' | 'rejected',
        error?: unknown,
      ) => {
        record(name, state, error)
        if (!root) return
        settled = true
        safely(() => timer?.clear())
        if (state === 'rejected') report('rejected')
        else if (reported) report('settled')
      }
      const observe = <R>(name: string, root: boolean, original: () => R): R => {
        record(name, 'enter')
        let value: R
        try {
          value = original()
        } catch (error) {
          finish(name, root, 'rejected', error)
          throw error
        }
        // All observed async boundaries are native async-function Promises, never raw driver thenables.
        if (value instanceof Promise) {
          safely(() => {
            void value.then(
              () => {
                finish(name, root, 'fulfilled')
              },
              (error: unknown) => {
                finish(name, root, 'rejected', error)
              },
            )
          })
        } else finish(name, root, 'fulfilled')
        return value
      }
      safely(() => {
        timer = ports.schedule(() => {
          if (!settled) report('near-deadline')
        }, 4_750)
        try {
          timer.unref()
        } catch {
          safely(() => timer?.clear())
        }
      })
      const context: ProviderHarnessLifecyclePhase = {
        run: (name, original) => observe(name, false, original),
      }
      return observe(phase, true, () => operation(context))
    },
  }
}

function runProviderHarnessLifecycle<T>(
  observer: ProviderHarnessLifecycleObserver | undefined,
  phase: string,
  operation: (context?: ProviderHarnessLifecyclePhase) => T,
): T {
  return observer === undefined ? operation(undefined) : observer.run(phase, operation)
}

function runProviderHarnessLifecycleStep<T>(
  context: ProviderHarnessLifecyclePhase | undefined,
  phase: string,
  operation: () => T,
): T {
  return context === undefined ? operation() : context.run(phase, operation)
}

/** Bind an explicit caller without changing the original two-argument suite registrations. */
export function bindDescribeEachProviderLifecycle(
  diagnostics: Readonly<{ sourceFile: string }>,
): typeof describeEachProvider {
  return (name, body, options = {}) =>
    describeEachProvider(name, body, {
      ...options,
      lifecycleDiagnostics: diagnostics,
    })
}

interface HarnessState {
  close?: () => Promise<void>
  db?: PersistenceDb
  applicationBinding?: ProviderApplicationBinding
  session?: DatabaseSession
  record?: (keeps?: StatementFilter) => StatementRecording
  explain?: (statement: RecordedStatement) => Promise<string>
  fixtureDdl?: (statement: string) => Promise<void>
  restoreFixture?: () => Promise<void>
}

function databaseView(state: HarnessState): ProviderDatabaseHarness {
  const current = <K extends keyof HarnessState>(key: K): NonNullable<HarnessState[K]> => {
    const value = state[key]
    if (value === undefined) {
      throw new Error('ProviderHarness 只能在 test 体内读取（beforeEach 之后才有库）')
    }
    return value as NonNullable<HarnessState[K]>
  }
  return Object.freeze({
    get db() {
      return current('db')
    },
    get session() {
      return current('session')
    },
    get capabilities() {
      return current('session').engine
    },
    get applicationBinding() {
      return current('applicationBinding')
    },
    recordStatements: (keeps?: StatementFilter) => current('record')(keeps),
    explain: async (statement: RecordedStatement) => await current('explain')(statement),
    executeFixtureDdl: async (statement: string) => await current('fixtureDdl')(statement),
    restoreFixture: async () => await current('restoreFixture')(),
  })
}

function harnessView(states: readonly HarnessState[]): ProviderHarness {
  const databases = states.map(databaseView)
  const primary = databases[0]!
  return Object.freeze({
    get db() {
      return primary.db
    },
    get session() {
      return primary.session
    },
    get capabilities() {
      return primary.capabilities
    },
    get applicationBinding() {
      return primary.applicationBinding
    },
    recordStatements: (keeps?: StatementFilter) => primary.recordStatements(keeps),
    explain: async (statement: RecordedStatement) => await primary.explain(statement),
    executeFixtureDdl: async (statement: string) => await primary.executeFixtureDdl(statement),
    restoreFixture: async () => await primary.restoreFixture(),
    database(index: number) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= databases.length) {
        throw new RangeError(`ProviderHarness database index 必须在 0..${databases.length - 1}`)
      }
      return databases[index]!
    },
  })
}

function clearState(state: HarnessState): void {
  state.close = undefined
  state.db = undefined
  state.applicationBinding = undefined
  state.session = undefined
  state.record = undefined
  state.explain = undefined
  state.fixtureDdl = undefined
  state.restoreFixture = undefined
}

/** SQLite 的计划文本：`EXPLAIN QUERY PLAN` 的 detail 列逐行拼起来。 */
function sqliteExplain(db: PersistenceDb, statement: RecordedStatement): string {
  const raw = (
    db as unknown as {
      $client: {
        prepare(query: string): { all(...args: unknown[]): unknown[]; finalize(): void }
      }
    }
  ).$client
  try {
    const prepared = raw.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`)
    try {
      const rows = prepared.all(...statement.values) as { detail: string }[]
      return rows.map((row) => row.detail).join('\n')
    } finally {
      // EXPLAIN 的句柄也必须释放，否则后续 DROP TABLE 会遇到 SQLITE_LOCKED。
      prepared.finalize()
    }
  } catch {
    // CTE 里的临时构造等 EXPLAIN 解释不了的语句：返回空串，调用方跳过。
    return ''
  }
}

/**
 * 同一段断言在每个引擎上各跑一遍。describe 名后缀 `[sqlite]` / `[postgresql]` 只出现在报告里，
 * body 本身看不见 provider。
 */
export function describeEachProvider(
  name: string,
  body: (harness: ProviderHarness) => void,
  options: DescribeEachProviderOptions = {},
): void {
  const databaseCount = options.databaseCount === undefined ? 1 : options.databaseCount
  if (!Number.isSafeInteger(databaseCount) || databaseCount < 1) {
    throw new RangeError('DescribeEachProviderOptions.databaseCount 必须是正安全整数')
  }
  for (const provider of options.providers ?? resolveTestProviders(process.env)) {
    describe(`${name} [${provider}]`, () => {
      if (provider === 'sqlite') registerSqlite(body, options, databaseCount)
      else registerPostgresql(body, options, databaseCount, name)
    })
  }
}

function registerSqlite(
  body: (harness: ProviderHarness) => void,
  options: DescribeEachProviderOptions,
  databaseCount: number,
): void {
  const states: HarnessState[] = Array.from({ length: databaseCount }, () => ({}))
  const restoreDatabase = async (state: HarnessState) => {
    const fixture =
      options.sqliteMigrationsFolder === undefined
        ? await createTestDb({ provider: 'sqlite', ...options })
        : undefined
    const db = (fixture?.db ??
      (await loadEpoch1FreezeModules()).createFrozenEpoch1Db(
        options.sqliteMigrationsFolder,
        options,
      )) as DbClient
    state.close = async () => {
      await closeProviderFixtureApplications(db)
      await drainTaskLifecycleTestEffects(db)
      if (fixture) await fixture.close()
      else db.$client.close()
    }
    state.db = db
    state.applicationBinding = Object.freeze({
      provider: 'sqlite',
      db,
      legacyDaemonTestAccess: options.bootstrap !== 'required',
    })
    state.session = fixture?.session ?? databaseSessionFor(db)
    state.record = (keeps) => recordSqliteStatements(db.$client, keeps)
    state.explain = async (statement) => sqliteExplain(db, statement)
    state.fixtureDdl = async (statement) => {
      db.$client.exec(statement)
    }
    state.restoreFixture = async () => {
      await state.close?.()
      await restoreDatabase(state)
    }
  }
  if (options.resetBetweenTests === false) {
    beforeAll(async () => {
      try {
        for (const state of states) await restoreDatabase(state)
      } catch (error) {
        for (const state of states) await state.close?.()
        states.forEach(clearState)
        throw error
      }
    }, databaseCount * SQLITE_DATABASE_RESET_TIMEOUT_MS)
    afterAll(async () => {
      try {
        for (const state of states) await state.close?.()
      } finally {
        states.forEach(clearState)
      }
    }, databaseCount * SQLITE_DATABASE_RESET_TIMEOUT_MS)
  }
  beforeEach(async () => {
    if (options.resetBetweenTests === false) return
    try {
      for (const state of states) await restoreDatabase(state)
    } catch (error) {
      for (const state of states) await state.close?.()
      states.forEach(clearState)
      throw error
    }
  }, databaseCount * SQLITE_DATABASE_RESET_TIMEOUT_MS)
  afterEach(async () => {
    if (options.resetBetweenTests === false) {
      for (const state of states) {
        if (state.db) {
          await closeProviderFixtureApplications(state.db)
          await drainTaskLifecycleTestEffects(state.db)
        }
      }
      return
    }
    try {
      for (const state of states) await state.close?.()
    } finally {
      states.forEach(clearState)
    }
  })
  body(harnessView(states))
}

interface PostgresqlSeed {
  readonly table: string
  readonly schema: string
  /** 迁移刚种下的行，json 数组文本；每个用例前原样种回。 */
  readonly rowsJson: string
  /**
   * 种子表上次种下之后的行身份（`ctid:xmin` 列表）。复位时身份没变且未被父表级联清空就整表留着、
   * 不截不种。RFC-635 起对全部种子表生效（涵盖 4.2 MB `schema_history` 与小型种子表）。
   */
  stableIdentity?: string
  /** RFC-629 / RFC-635: marks seeds eligible for `stableIdentity` refresh on template-cloned DBs. */
  readonly stableSeedEligible?: boolean
}

export interface PostgresqlSequenceSnapshot {
  readonly schema: string
  readonly name: string
  /** Unquoted `schema.table` when owned (`deptype in ('a','i')`), or `null` for standalone sequences. */
  readonly owningTable: string | null
  readonly baselineLastValue: string
  readonly baselineIsCalled: boolean
}

interface PostgresqlSchemaSnapshot {
  readonly tables: readonly string[]
  readonly seeds: readonly PostgresqlSeed[]
  readonly hasLoginPolicy: boolean
  /** RFC-635: transitive parent -> descendant FK closure keyed by unquoted `schema.table`. */
  readonly fkDependents: Readonly<Record<string, readonly string[]>>
  /** RFC-635: all sequences in `('agent_workflow', 'agent_workflow_meta')` with exact baselines. */
  readonly sequences: readonly PostgresqlSequenceSnapshot[]
}

function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''")
}

function quoteSqlIdent(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

function unquoteQualifiedTable(quoted: string): string {
  const match = /^"([^"]+)"\."([^"]+)"$/.exec(quoted)
  if (match) return `${match[1]!}.${match[2]!}`
  return quoted.replaceAll('"', '')
}

function quoteQualifiedTableKey(key: string): string {
  const dot = key.indexOf('.')
  if (dot <= 0) return quoteSqlIdent(key)
  return `${quoteSqlIdent(key.slice(0, dot))}.${quoteSqlIdent(key.slice(dot + 1))}`
}

/**
 * RFC-635: compute transitive parent -> child FK closure so truncating a parent with CASCADE
 * accurately accounts for every descendant table (including any seeded descendant table).
 */
export function computeTransitiveFkDependents(
  edges: readonly { readonly parent: string; readonly child: string }[],
): Record<string, string[]> {
  const direct = new Map<string, Set<string>>()
  for (const { parent, child } of edges) {
    if (parent === child) continue
    let set = direct.get(parent)
    if (!set) {
      set = new Set<string>()
      direct.set(parent, set)
    }
    set.add(child)
  }
  const closure: Record<string, string[]> = {}
  for (const parent of direct.keys()) {
    const visited = new Set<string>()
    const queue = [...(direct.get(parent) ?? [])]
    while (queue.length > 0) {
      const current = queue.pop()!
      if (visited.has(current)) continue
      visited.add(current)
      for (const next of direct.get(current) ?? []) {
        if (!visited.has(next)) queue.push(next)
      }
    }
    closure[parent] = [...visited].sort((a, b) => a.localeCompare(b))
  }
  return closure
}

/** Expand dirty table keys through transitive FK CASCADE closure. */
export function expandTruncatedTableClosure(
  dirtyTableKeys: Iterable<string>,
  fkDependents: Readonly<Record<string, readonly string[]>>,
): Set<string> {
  const truncated = new Set<string>()
  for (const key of dirtyTableKeys) {
    truncated.add(key)
    const dependents = fkDependents[key]
    if (dependents) {
      for (const dep of dependents) truncated.add(dep)
    }
  }
  return truncated
}

async function batchSeedIdentities(
  raw: RawQuery,
  seeds: readonly PostgresqlSeed[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (seeds.length === 0) return out
  const parts = seeds.map((seed) => {
    const key = `${seed.schema}.${seed.table}`
    return (
      `select '${escapeSqlLiteral(key)}' as seed_key, ` +
      `coalesce(string_agg(ctid::text || ':' || xmin::text, ',' order by ctid), '') as identity ` +
      `from ${quoteSqlIdent(seed.schema)}.${quoteSqlIdent(seed.table)}`
    )
  })
  const result = await rows(raw, parts.join(' union all '))
  for (const row of result) {
    out.set(String(row['seed_key']), String(row['identity'] ?? ''))
  }
  return out
}

async function sampleSequenceStates(
  raw: RawQuery,
  sequences: readonly { readonly schema: string; readonly name: string }[],
): Promise<Map<string, { lastValue: string; isCalled: boolean }>> {
  const out = new Map<string, { lastValue: string; isCalled: boolean }>()
  if (sequences.length === 0) return out
  const parts = sequences.map((seq) => {
    const key = `${seq.schema}.${seq.name}`
    return (
      `select '${escapeSqlLiteral(key)}' as seq_key, ` +
      `last_value::text as last_value, is_called ` +
      `from ${quoteSqlIdent(seq.schema)}.${quoteSqlIdent(seq.name)}`
    )
  })
  const result = await rows(raw, parts.join(' union all '))
  for (const row of result) {
    out.set(String(row['seq_key']), {
      lastValue: String(row['last_value']),
      isCalled: Boolean(row['is_called']),
    })
  }
  return out
}

type RawQuery = (query: string, parameters?: readonly unknown[]) => Promise<unknown>

async function rows(raw: RawQuery, query: string): Promise<Record<string, unknown>[]> {
  return (await raw(query)) as Record<string, unknown>[]
}

async function snapshotSchema(raw: RawQuery): Promise<PostgresqlSchemaSnapshot> {
  const tables = (
    await rows(
      raw,
      "select schemaname, tablename from pg_tables where schemaname in ('agent_workflow', 'agent_workflow_meta') order by schemaname, tablename",
    )
  ).map((row) => ({ schema: String(row['schemaname']), table: String(row['tablename']) }))
  const seeds: PostgresqlSeed[] = []
  for (const { schema, table } of tables) {
    const [row] = await rows(
      raw,
      `select coalesce(json_agg(t), '[]'::json)::text as rows_json from ${quoteSqlIdent(schema)}.${quoteSqlIdent(table)} t`,
    )
    const rowsJson = String(row?.['rows_json'] ?? '[]')
    if (rowsJson !== '[]') seeds.push({ schema, table, rowsJson, stableSeedEligible: true })
  }
  const foreignKeys = await rows(
    raw,
    `select child_ns.nspname as child_schema, child.relname as child_table,
            parent_ns.nspname as parent_schema, parent.relname as parent_table
       from pg_constraint fk
       join pg_class child on child.oid = fk.conrelid
       join pg_namespace child_ns on child_ns.oid = child.relnamespace
       join pg_class parent on parent.oid = fk.confrelid
       join pg_namespace parent_ns on parent_ns.oid = parent.relnamespace
      where fk.contype = 'f'
        and child_ns.nspname in ('agent_workflow', 'agent_workflow_meta')
        and parent_ns.nspname in ('agent_workflow', 'agent_workflow_meta')`,
  )
  const keyOf = (schema: string, table: string) => `${schema}.${table}`
  const fkDependents = computeTransitiveFkDependents(
    foreignKeys.map((fk) => ({
      parent: keyOf(String(fk['parent_schema']), String(fk['parent_table'])),
      child: keyOf(String(fk['child_schema']), String(fk['child_table'])),
    })),
  )
  const pending = new Map(seeds.map((seed) => [keyOf(seed.schema, seed.table), seed]))
  const orderedSeeds: PostgresqlSeed[] = []
  // Includes the frozen source's logical_copy_operations -> database_generations FK.
  while (pending.size > 0) {
    const ready = [...pending].filter(([key]) =>
      foreignKeys.every((foreignKey) => {
        const child = keyOf(String(foreignKey.child_schema), String(foreignKey.child_table))
        const parent = keyOf(String(foreignKey.parent_schema), String(foreignKey.parent_table))
        return child !== key || child === parent || !pending.has(parent)
      }),
    )
    if (ready.length === 0)
      throw new Error(
        `snapshot seed tables form a foreign-key cycle: ${[...pending.keys()].join(', ')}`,
      )
    for (const [key, seed] of ready) {
      orderedSeeds.push(seed)
      pending.delete(key)
    }
  }
  // Discover all sequences in both managed schemas and map owning tables (`deptype in ('a','i')`).
  // PostgreSQL 17 `pg_sequences` has no `is_called` column, so sample exact `(last_value, is_called)`
  // directly from the sequence relations via a single batched UNION ALL query.
  const discoveredSeqs = (
    await rows(
      raw,
      `select schemaname, sequencename
         from pg_sequences
        where schemaname in ('agent_workflow', 'agent_workflow_meta')
        order by schemaname, sequencename`,
    )
  ).map((row) => ({ schema: String(row['schemaname']), name: String(row['sequencename']) }))
  const seqOwnerMap = new Map<string, string>()
  for (const row of await rows(
    raw,
    `select seq_ns.nspname as seq_schema, sequence.relname as seq_name,
            owner_ns.nspname as owner_schema, owner.relname as owner_table
       from pg_depend dependency
       join pg_class sequence on sequence.oid = dependency.objid and sequence.relkind = 'S'
       join pg_namespace seq_ns on seq_ns.oid = sequence.relnamespace
       join pg_class owner on owner.oid = dependency.refobjid
       join pg_namespace owner_ns on owner_ns.oid = owner.relnamespace
      where dependency.deptype in ('a', 'i')
        and seq_ns.nspname in ('agent_workflow', 'agent_workflow_meta')
        and owner_ns.nspname in ('agent_workflow', 'agent_workflow_meta')`,
  )) {
    seqOwnerMap.set(
      keyOf(String(row['seq_schema']), String(row['seq_name'])),
      keyOf(String(row['owner_schema']), String(row['owner_table'])),
    )
  }
  const seqStates = await sampleSequenceStates(raw, discoveredSeqs)
  const sequences: PostgresqlSequenceSnapshot[] = discoveredSeqs.map((seq) => {
    const key = keyOf(seq.schema, seq.name)
    const state = seqStates.get(key)
    if (!state) {
      throw new Error(`PostgreSQL snapshot missing sequence state for ${key}`)
    }
    return {
      schema: seq.schema,
      name: seq.name,
      owningTable: seqOwnerMap.get(key) ?? null,
      baselineLastValue: state.lastValue,
      baselineIsCalled: state.isCalled,
    }
  })

  const identities = await batchSeedIdentities(raw, orderedSeeds)
  for (const seed of orderedSeeds) {
    seed.stableIdentity = identities.get(keyOf(seed.schema, seed.table))
  }
  return {
    tables: tables.map(({ schema, table }) => `${quoteSqlIdent(schema)}.${quoteSqlIdent(table)}`),
    seeds: orderedSeeds,
    hasLoginPolicy: tables.some(
      ({ schema, table }) => schema === 'agent_workflow' && table === 'auth_login_policy',
    ),
    fkDependents,
    sequences,
  }
}

/**
 * RFC-359 —— 夹具复位的 `TRUNCATE` 要能扛住 `40P01`。
 *
 * 每文件一库消掉的是**跨文件**的争用；文件**内部**这一条还在：`createProviderHttpApplication`
 * 起的是真 HTTP 应用，维护 ticker 之类的后台作业会在用例之间继续读表。`TRUNCATE` 要在一条语句里
 * 拿下全部表的 AccessExclusiveLock，而后台读者手上已经攥着其中一张的 AccessShareLock 又要去拿
 * 另一张——锁序相反，PostgreSQL 判定 40P01 并挑一边杀掉。2026-09-11 CI ubuntu shard 6 实撞
 * （`tasks-multipart.test.ts`，两个 backend 在同一个库里对着 210529 / 210550 互等）。
 *
 * 40P01 是 PostgreSQL 明确要求调用方重试的错（同 40001，仓内 `retryPostgresqlSerialization`
 * 就是那一条的既有处置）。这里做**有界**重试：后台读者的那条语句最多跑到它自己结束，
 * 重试一次通常就拿得到锁。**不是「重跑就过了」**——被重试的是一条幂等的夹具 DDL，不是判据；
 * 次数用尽仍然原样抛出，红照样是红；非 40001/40P01 的错**一次都不重试**。
 *
 * 判据在 `tests/rfc359-w8-harness-truncate-retry.test.ts`（纯函数四条：一次成功 / 重试后成功 /
 * 非序列化错立即抛 / 预算耗尽照抛；另有一条锁尝试次数的上下界）。
 */
export async function retryOnPostgresqlSerializationFailure<T>(
  run: () => Promise<T>,
  options: {
    readonly maxAttempts: number
    readonly sleep: (ms: number) => Promise<void>
  },
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= options.maxAttempts || !isPostgresqlSerializationFailure(error)) throw error
      await options.sleep(25 * attempt)
    }
  }
}

/**
 * 尝试次数。每次 40P01 要等 PostgreSQL 的 `deadlock_timeout`（缺省 1s）才判出，所以次数
 * 约等于「能等多少秒」。4 次只够等后台读者的单条语句；2026-10-26 本机 CI 等价复跑实撞更长的一类：
 * `rfc359-w5hn-workflow-route-launch-provider-parity` 前一条用例经 HTTP 启动的任务，应用
 * dispose 之后它的驱动还在读写，直到约 3.4s 后被自己的写围栏终止；4 次尝试在约 3.2s 内
 * 全被判死锁，下一条用例的 beforeEach 因此失败。改为 10 次（最坏约 11s），仍在下面的
 * `POSTGRESQL_DATABASE_RESET_TIMEOUT_MS` 之内；上下界由 `rfc359-w8-harness-truncate-retry` 锁住。
 */
export const HARNESS_TRUNCATE_ATTEMPTS = 10

async function truncateAll(raw: RawQuery, tables: readonly string[]): Promise<void> {
  const statement = `truncate table ${tables.join(', ')} ` + `restart identity cascade`
  await retryOnPostgresqlSerializationFailure(async () => await raw(statement), {
    maxAttempts: HARNESS_TRUNCATE_ATTEMPTS,
    sleep: async (ms) => await new Promise((resolve) => setTimeout(resolve, ms)),
  })
}

async function restoreSequenceValue(raw: RawQuery, seq: PostgresqlSequenceSnapshot): Promise<void> {
  const qualified = `${quoteSqlIdent(seq.schema)}.${quoteSqlIdent(seq.name)}`
  await raw(
    `select setval('${escapeSqlLiteral(qualified)}', ${seq.baselineLastValue}::bigint, ${seq.baselineIsCalled ? 'true' : 'false'})`,
  )
}

async function reinsertSeedsAndRefresh(
  raw: RawQuery,
  snapshot: PostgresqlSchemaSnapshot,
  seedsToReinsert: readonly PostgresqlSeed[],
  options: DescribeEachProviderOptions,
): Promise<void> {
  for (const seed of seedsToReinsert) {
    // 不走绑定参数：Bun.SQL 会把字符串参数按 json 类型二次序列化成 JSON 标量（"[...]"），
    // json_populate_recordset 收到的就不是数组。用带唯一标签的美元引号把数组文本内联进去。
    if (seed.rowsJson.includes('$aw_seed$')) {
      throw new Error(`seed rows for ${seed.table} contain the dollar-quote tag`)
    }
    await raw(
      `insert into ${quoteSqlIdent(seed.schema)}.${quoteSqlIdent(seed.table)} ` +
        `select * from json_populate_recordset(null::${quoteSqlIdent(seed.schema)}.${quoteSqlIdent(seed.table)}, ` +
        `$aw_seed$${seed.rowsJson}$aw_seed$::json)`,
    )
  }
  const reinsertedKeys = new Set(seedsToReinsert.map((seed) => `${seed.schema}.${seed.table}`))
  if (
    options.bootstrap !== 'required' &&
    snapshot.hasLoginPolicy &&
    reinsertedKeys.has('agent_workflow.auth_login_policy')
  ) {
    await raw(
      `update "agent_workflow"."auth_login_policy" ` +
        `set bootstrap_completed_at = coalesce(bootstrap_completed_at, 0) where id = 'global'`,
    )
  }
  if (seedsToReinsert.length > 0) {
    const refreshed = await batchSeedIdentities(raw, seedsToReinsert)
    for (const seed of seedsToReinsert) {
      seed.stableIdentity = refreshed.get(`${seed.schema}.${seed.table}`)
    }
  }
}

async function resetToSnapshotFull(
  raw: RawQuery,
  snapshot: PostgresqlSchemaSnapshot,
  options: DescribeEachProviderOptions,
): Promise<void> {
  await truncateAll(raw, snapshot.tables)
  await reinsertSeedsAndRefresh(raw, snapshot, snapshot.seeds, options)
  for (const seq of snapshot.sequences) {
    if (
      seq.owningTable === null ||
      seq.baselineLastValue !== '1' ||
      seq.baselineIsCalled !== false
    ) {
      await restoreSequenceValue(raw, seq)
    }
  }
}

const POSTGRESQL_RAW_PRISTINE_STATE = new WeakMap<RawQuery, { isPristineFromTemplate: boolean }>()

async function resetToSnapshot(
  raw: RawQuery,
  snapshot: PostgresqlSchemaSnapshot,
  options: DescribeEachProviderOptions,
): Promise<void> {
  if (snapshot.tables.length === 0) return

  const pristineState = POSTGRESQL_RAW_PRISTINE_STATE.get(raw)
  if (pristineState?.isPristineFromTemplate === true) {
    pristineState.isPristineFromTemplate = false
    if (options.bootstrap !== 'required' && snapshot.hasLoginPolicy) {
      await raw(
        `update "agent_workflow"."auth_login_policy" ` +
          `set bootstrap_completed_at = coalesce(bootstrap_completed_at, 0) where id = 'global'`,
      )
      const loginPolicySeed = snapshot.seeds.find(
        (seed) => seed.schema === 'agent_workflow' && seed.table === 'auth_login_policy',
      )
      if (loginPolicySeed !== undefined) {
        const refreshed = await batchSeedIdentities(raw, [loginPolicySeed])
        loginPolicySeed.stableIdentity = refreshed.get('agent_workflow.auth_login_policy')
      }
    }
    return
  }

  const knownTableKeys = new Set(snapshot.tables.map(unquoteQualifiedTable))
  const seedTableKeys = new Set(snapshot.seeds.map((seed) => `${seed.schema}.${seed.table}`))
  const dirtyTableKeys = new Set<string>()
  const dirtyUnownedSequences: PostgresqlSequenceSnapshot[] = []
  let fallbackFull = false

  try {
    // 1. Non-seed tables with allocated heap pages (`pg_relation_size > 0`).
    // Strictly exclude `seedTableKeys` so untouched seed tables (including 4.2 MB
    // `agent_workflow_meta.schema_history`) are never marked dirty by relation size.
    const relationRows = await rows(
      raw,
      `select n.nspname as schemaname, c.relname as tablename, pg_relation_size(c.oid) as rel_bytes
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('agent_workflow', 'agent_workflow_meta')
          and c.relkind = 'r'`,
    )
    for (const row of relationRows) {
      const key = `${String(row['schemaname'])}.${String(row['tablename'])}`
      if (!knownTableKeys.has(key)) {
        fallbackFull = true
        break
      }
      if (!seedTableKeys.has(key) && Number(row['rel_bytes'] ?? 0) > 0) {
        dirtyTableKeys.add(key)
      }
    }

    // 2. Seed tables checked via exact `(ctid, xmin)` row identity in one batched query.
    if (!fallbackFull && snapshot.seeds.length > 0) {
      const currentIdentities = await batchSeedIdentities(raw, snapshot.seeds)
      for (const seed of snapshot.seeds) {
        const key = `${seed.schema}.${seed.table}`
        if (
          seed.stableIdentity === undefined ||
          currentIdentities.get(key) !== seed.stableIdentity
        ) {
          dirtyTableKeys.add(key)
        }
      }
    }

    // 3. All sequences across both managed schemas checked via exact `(last_value, is_called)`.
    if (!fallbackFull && snapshot.sequences.length > 0) {
      const currentSeqs = await sampleSequenceStates(raw, snapshot.sequences)
      for (const seq of snapshot.sequences) {
        const key = `${seq.schema}.${seq.name}`
        const current = currentSeqs.get(key)
        if (
          current === undefined ||
          current.lastValue !== seq.baselineLastValue ||
          current.isCalled !== seq.baselineIsCalled
        ) {
          if (seq.owningTable !== null) dirtyTableKeys.add(seq.owningTable)
          else dirtyUnownedSequences.push(seq)
        }
      }
    }
  } catch {
    fallbackFull = true
  }

  if (fallbackFull) {
    await resetToSnapshotFull(raw, snapshot, options)
    return
  }

  if (dirtyTableKeys.size === 0 && dirtyUnownedSequences.length === 0) {
    return
  }

  const truncatedTableKeys = expandTruncatedTableClosure(dirtyTableKeys, snapshot.fkDependents)

  if (dirtyTableKeys.size > 0) {
    const dirtyQuoted = [...dirtyTableKeys]
      .sort((a, b) => a.localeCompare(b))
      .map(quoteQualifiedTableKey)
    await truncateAll(raw, dirtyQuoted)
  }

  const affectedSeeds = snapshot.seeds.filter((seed) =>
    truncatedTableKeys.has(`${seed.schema}.${seed.table}`),
  )
  await reinsertSeedsAndRefresh(raw, snapshot, affectedSeeds, options)

  for (const seq of dirtyUnownedSequences) {
    await restoreSequenceValue(raw, seq)
  }
  for (const seq of snapshot.sequences) {
    if (
      seq.owningTable !== null &&
      truncatedTableKeys.has(seq.owningTable) &&
      (seq.baselineLastValue !== '1' || seq.baselineIsCalled !== false)
    ) {
      await restoreSequenceValue(raw, seq)
    }
  }
}

type SchemaTable = Table

/** 迁移刚种下的行：按外键拓扑顺序从 SQLite 内存库整表复制到 PostgreSQL。 */
async function seedFromSqliteSnapshot(target: PersistenceDb): Promise<void> {
  const {
    createFrozenEpoch1Db,
    FROZEN_MIGRATIONS,
    frozenTableSets,
    frozenEpoch1Registry,
    queryRows,
  } = await loadEpoch1FreezeModules()
  const source = createFrozenEpoch1Db(FROZEN_MIGRATIONS, { bootstrap: 'required' })
  const pending: Array<{
    name: string
    table: SchemaTable
    rows: Record<string, unknown>[]
    refs: string[]
  }> = []
  try {
    const sourceTables = frozenTableSets.sqlite
    const targetTables = frozenTableSets.postgresql
    for (const definition of frozenEpoch1Registry.tables) {
      const table = sourceTables[definition.schemaSymbol]
      const rows = queryRows(source.select().from(table)) as Record<string, unknown>[]
      if (rows.length === 0) continue
      const refs = definition.foreignKeys.map((key) => key.foreignTable)
      pending.push({
        name: getTableName(table),
        table: targetTables[definition.schemaSymbol],
        rows,
        refs,
      })
    }
  } finally {
    source.$client.close()
  }
  const seeded = new Set<string>()
  const names = new Set(pending.map((entry) => entry.name))
  while (pending.length > 0) {
    let progressed = false
    for (const entry of [...pending]) {
      const ready = entry.refs.every(
        (ref) => ref === entry.name || seeded.has(ref) || !names.has(ref),
      )
      if (!ready) continue
      for (let offset = 0; offset < entry.rows.length; offset += 200) {
        await target.insert(entry.table).values(entry.rows.slice(offset, offset + 200))
      }
      seeded.add(entry.name)
      pending.splice(pending.indexOf(entry), 1)
      progressed = true
    }
    if (!progressed) {
      throw new Error(
        `seed tables form a foreign-key cycle: ${pending.map((entry) => entry.name).join(', ')}`,
      )
    }
  }
}

/** PostgreSQL 的计划文本：`EXPLAIN`，带**真实**绑定参数（NULL 占位会选出别的计划）。 */
async function postgresqlExplain(raw: RawQuery, statement: RecordedStatement): Promise<string> {
  try {
    const rows = (await raw(`EXPLAIN ${statement.sql}`, statement.values)) as Record<
      string,
      unknown
    >[]
    return rows.map((row) => String(row['QUERY PLAN'])).join('\n')
  } catch {
    // 引擎解释不了的语句：返回空串，调用方跳过而不是假装审计过。
    return ''
  }
}

interface StatementSink extends Pick<StatementRecording, 'statements' | 'dispatched'> {
  readonly keeps?: StatementFilter
}
const keptBy = (sink: StatementSink): boolean => sink.keeps === undefined || sink.keeps()

function startRecording(sinks: Set<StatementSink>, keeps?: StatementFilter): StatementRecording {
  const sink: StatementSink = { statements: [], dispatched: [], keeps }
  sinks.add(sink)
  return {
    statements: sink.statements,
    dispatched: sink.dispatched,
    selects: () => sink.statements.filter((statement) => /^[\s(]*select/i.test(statement.sql)),
    stop: () => {
      sinks.delete(sink)
    },
  }
}

/** RFC-397：独占客户端也用同一录制器，竞争方的语句不会混入首次尝试判据。 */
export function recordPostgresqlStatements(runtime: InstrumentedPostgresqlDatabaseRuntime) {
  const sinks = new Set<StatementSink>()
  return { runtime: recordingRuntime(runtime, sinks), recording: startRecording(sinks) }
}

/**
 * 把 runtime 的连接池换成带录制的那一个。录制的是**连接**（池 + 预留连接）而不是 drizzle，
 * 所以 query builder 与裸 SQL 两条路都抓得到——与 SQLite 侧 `recordStatements` 同一层。
 */
function recordingRuntime(
  runtime: InstrumentedPostgresqlDatabaseRuntime,
  sinks: ReadonlySet<StatementSink>,
  onQuery?: (sql: string) => void,
): InstrumentedPostgresqlDatabaseRuntime {
  const pool = runtime.providerPool()
  type Connection = DispatchedConnection
  const dispatch = (
    sql: string,
    values: readonly unknown[] = [],
    connection: Connection = 'transaction',
  ) => {
    const entry: DispatchedStatement = { sql, values }
    tagDispatchedConnection(entry, connection)
    for (const sink of sinks) if (keptBy(sink)) sink.dispatched.push(entry)
    return entry
  }
  const failed = (entry: DispatchedStatement, error: unknown): void => {
    entry.failedWith = statementFailureCode(error) ?? 'unknown'
  }
  const wrap =
    (original: (query: string, parameters?: readonly unknown[]) => never, connection: Connection) =>
    (query: string, parameters?: readonly unknown[]) => {
      onQuery?.(query)
      if (sinks.size === 0) return original(query, parameters)
      const entry = dispatch(query, parameters, connection)
      // A filter is judged where the statement is issued: its rows arrive later, and a filtered recording that started
      // meanwhile must not take a statement it never judged.
      const kept = new Set([...sinks].filter(keptBy))
      let pending: PromiseLike<unknown> & { values(): Promise<readonly unknown[]> }
      try {
        pending = original(query, parameters)
      } catch (error) {
        failed(entry, error)
        throw error
      }
      const push = (rows: number): void => {
        for (const sink of sinks) {
          if (sink.keeps !== undefined && !kept.has(sink)) continue
          sink.statements.push({
            sql: query,
            params: parameters?.length ?? 0,
            rows,
            values: parameters ?? [],
          })
        }
      }
      return {
        then: (onOk: (value: unknown) => unknown, onError?: (error: unknown) => unknown) =>
          pending.then(
            (rows) => {
              push(Array.isArray(rows) ? rows.length : 0)
              return onOk(rows)
            },
            (error) => {
              failed(entry, error)
              if (onError) return onError(error)
              throw error
            },
          ),
        values: async () => {
          try {
            const rows = await pending.values()
            push(rows.length)
            return rows
          } catch (error) {
            failed(entry, error)
            throw error
          }
        },
      } as never
    }
  const boundary = (statement: string): void => {
    for (const sink of sinks)
      if (keptBy(sink)) sink.statements.push({ sql: statement, params: 0, rows: 0, values: [] })
  }
  const wrapTransaction = (
    connection: PostgresqlTransactionConnection,
  ): PostgresqlTransactionConnection => ({
    unsafe: wrap(connection.unsafe.bind(connection) as never, 'transaction'),
    async savepoint(body) {
      const savepoint = dispatch('SAVEPOINT')
      let entered = false
      let release: DispatchedStatement | undefined
      try {
        const value = await connection.savepoint(async (nested) => {
          entered = true
          boundary('SAVEPOINT')
          try {
            const result = await body(wrapTransaction(nested))
            release = dispatch('RELEASE SAVEPOINT')
            return result
          } catch (error) {
            dispatch('ROLLBACK TO SAVEPOINT')
            throw error
          }
        })
        boundary('RELEASE SAVEPOINT')
        return value
      } catch (error) {
        if (!entered) failed(savepoint, error)
        if (release !== undefined) {
          failed(release, error)
          dispatch('ROLLBACK TO SAVEPOINT')
        }
        boundary('ROLLBACK TO SAVEPOINT')
        throw error
      }
    },
  })
  const wrapReserved = (
    connection: PostgresqlReservedConnection,
  ): PostgresqlReservedConnection => ({
    unsafe: wrap(connection.unsafe.bind(connection) as never, 'reserved'),
    release: () => connection.release(),
    close: connection.close?.bind(connection),
    async begin(body) {
      const begin = dispatch('BEGIN')
      let entered = false
      let commit: DispatchedStatement | undefined
      try {
        const value = await connection.begin(async (transaction) => {
          entered = true
          boundary('BEGIN')
          try {
            const result = await body(wrapTransaction(transaction))
            // RFC-397：提交也可能报 40001；在交回驱动之前登记，失败不能落入成功视图。
            commit = dispatch('COMMIT')
            return result
          } catch (error) {
            dispatch('ROLLBACK')
            throw error
          }
        })
        boundary('COMMIT')
        return value
      } catch (error) {
        if (!entered) failed(begin, error)
        if (commit !== undefined) {
          failed(commit, error)
          dispatch('ROLLBACK')
        }
        boundary('ROLLBACK')
        throw error
      }
    },
  })
  const recordingPool = {
    unsafe: wrap(pool.unsafe.bind(pool) as never, 'root'),
    reserve: async (poolOptions?: { readonly signal?: AbortSignal }) =>
      wrapReserved(await pool.reserve(poolOptions)),
    close: (closeOptions?: { readonly timeout?: number }) => pool.close(closeOptions),
  }
  return { ...runtime, providerPool: () => recordingPool } as InstrumentedPostgresqlDatabaseRuntime
}

/**
 * RFC-359 W8 —— **每个测试文件一个 PostgreSQL 数据库**。
 *
 * 症状（合一前）：CI 的 `[postgresql]` 分片间歇报 `40P01 deadlock detected`，现场永远是
 * 「一边等 AccessExclusiveLock、另一边等 AccessShareLock」——前者是本文件 `beforeEach` 的
 * `TRUNCATE`，后者是**上一个测试文件还没排空的读**。成因是文件边界的重叠：`bun test --isolate`
 * 一个文件一个进程、基本顺序跑，但上一个文件的 afterAll / 连接池排空与下一个文件的 beforeAll
 * 会短暂交叠，而整个 lane 此前**共用同一个库**。比锁更严重的是另一半：重叠期间
 * `TRUNCATE … CASCADE` 会把另一个文件正在用的行整表清掉。
 *
 * 处置：每个 `describeEachProvider` 注册面在 beforeAll 建一个自己的库、afterAll 删掉。
 * 三样东西因此**结构上**分开，不再需要任何互斥：
 *   · 数据（`TRUNCATE` 只影响自己的库）；
 *   · DDL 锁（AccessExclusiveLock 按库）；
 *   · advisory lock（PostgreSQL 的 advisory lock **按数据库**——2026-09-11 实测更正了
 *     此前「集群级」的记载，见 `docs/dev-gotchas.md`；迁移器的 schema 准备锁因此也不再跨文件争用）。
 *
 * 成本实测：`CREATE DATABASE` ~83ms，而**迁移开销不是增量**——harness 本来就在每个文件
 * `drop schema … cascade` + 跑一次完整迁移（PG-only 单断言文件端到端 1.57–1.69s，
 * SQLite-only 0.54–0.55s，差出来的 ~1.05s 就是那份已经在付的开销）。改成每文件一库只是把它
 * 跑在自己的库上。选型过程见 `docs/audit-backlog.md`。
 *
 * 每次注册使用独立随机名字：Bun --isolate 仍复用 pid，超时的异步 cleanup 也可能继续执行。
 * 不重用或预先删除同 pid 的库，避免迟到的清理与下一文件互相影响。
 */
export interface PostgresqlTemplateCloneInfo {
  readonly templateName: string
  readonly staticSnapshot: PostgresqlSchemaSnapshot
}

export function postgresqlTemplateCacheIdentity(sourceUrl: string): {
  readonly key: string
  readonly templateName: string
  readonly inputs: {
    readonly format: 2
    readonly protocol: string
    readonly host: string
    readonly username: string
    readonly search: string
    readonly contractArtifactDigest: string
    readonly contractDigest: string
    readonly sqlitePlanDigest: string
    readonly postgresqlPlanDigest: string
    readonly metaDigest: string
  }
} {
  const parsedUrl = new URL(sourceUrl)
  const head = persistenceHead()
  // RFC-629 / RFC-635: WHATWG URL.origin is always "null" for postgresql://, and template DBs are
  // cluster-wide (independent of pathname), so key by cluster identity + full schema digests.
  // `format: 2` includes `fkDependents` and `sequences` snapshots for smart dirty-table reset.
  const inputs = {
    format: 2 as const,
    protocol: parsedUrl.protocol,
    host: parsedUrl.host,
    username: parsedUrl.username,
    search: parsedUrl.search,
    contractArtifactDigest: head.contract.digest,
    contractDigest: head.contract.contract.digest,
    sqlitePlanDigest: head.sqlite.digest,
    postgresqlPlanDigest: head.postgresql.digest,
    metaDigest: EPOCH2_META_DIGEST,
  }
  const key = fixtureCacheKey('pg-epoch2-template', inputs)
  return { key, templateName: `aw_tpl_${key.slice(0, 16)}`, inputs }
}

/**
 * RFC-635 Track B2: parse worker-dedicated PG template slot `0..7` from `AW_TEST_PG_TEMPLATE_SLOT`.
 * Rejects any out-of-range or non-integer string safely (returns `undefined`, using shared template).
 */
export function resolvePostgresqlTemplateSlot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | undefined {
  const raw = env.AW_TEST_PG_TEMPLATE_SLOT?.trim()
  if (raw === undefined || !/^[0-7]$/.test(raw)) return undefined
  return Number(raw)
}

function slotAdvisoryLockKey(slotTemplateName: string): number {
  let hash = 2166136261
  for (let i = 0; i < slotTemplateName.length; i++) {
    hash ^= slotTemplateName.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash | 0
}

const readySlotTemplates = new Set<string>()

async function ensurePostgresqlSlotTemplate(
  sourceUrl: string,
  baseTemplateName: string,
  slot: number,
): Promise<string> {
  const slotTemplateName = `${baseTemplateName}_s${slot}`
  if (readySlotTemplates.has(slotTemplateName)) return slotTemplateName
  const admin = createPostgresqlHarnessDropConnection(sourceUrl)
  const lockKey = slotAdvisoryLockKey(slotTemplateName)
  let lockHeld = false
  try {
    await admin.unsafe(`select pg_advisory_lock(${lockKey})`)
    lockHeld = true
    const existing = (await admin.unsafe(
      `select 1 as ok from pg_database where datname = '${escapeSqlLiteral(slotTemplateName)}'`,
    )) as readonly Record<string, unknown>[]
    if (existing.length > 0) {
      readySlotTemplates.add(slotTemplateName)
      return slotTemplateName
    }
    // Strictly clone from baseTemplateName — NEVER fall back to an empty `CREATE DATABASE`.
    for (let attempt = 1; attempt <= POSTGRESQL_TEMPLATE_BUSY_MAX_ATTEMPTS; attempt += 1) {
      try {
        await admin.unsafe(`create database "${slotTemplateName}" template "${baseTemplateName}"`)
        readySlotTemplates.add(slotTemplateName)
        return slotTemplateName
      } catch (error) {
        const code = postgresqlErrorCode(error)
        if (code === '42P04') {
          readySlotTemplates.add(slotTemplateName)
          return slotTemplateName
        }
        if (code === '55006' && attempt < POSTGRESQL_TEMPLATE_BUSY_MAX_ATTEMPTS) {
          const delayMs =
            Math.min(
              POSTGRESQL_TEMPLATE_BUSY_MAX_DELAY_MS,
              Math.round(POSTGRESQL_TEMPLATE_BUSY_BASE_DELAY_MS * Math.pow(1.28, attempt - 1)),
            ) +
            ((attempt * 29) % 43)
          await new Promise((resolve) => setTimeout(resolve, delayMs))
          continue
        }
        // Fail closed: remove any partial slot DB and fall back to reading baseTemplateName.
        try {
          await admin.unsafe(`drop database if exists "${slotTemplateName}" with (force)`)
        } catch {
          // ignore cleanup failure
        }
        return baseTemplateName
      }
    }
    return baseTemplateName
  } catch {
    try {
      await admin.unsafe(`drop database if exists "${slotTemplateName}" with (force)`)
    } catch {
      // ignore cleanup failure
    }
    return baseTemplateName
  } finally {
    if (lockHeld) {
      try {
        await admin.unsafe(`select pg_advisory_unlock(${lockKey})`)
      } catch {
        // ignore unlock failure
      }
    }
    await admin.close({ timeout: 5 })
  }
}

function postgresqlErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as {
    readonly code?: unknown
    readonly errno?: unknown
    readonly cause?: unknown
  }
  if (typeof record.code === 'string' && record.code.length > 0) return record.code
  if (typeof record.errno === 'string' && record.errno.length > 0) return record.errno
  return record.cause !== undefined ? postgresqlErrorCode(record.cause) : undefined
}

export async function createPostgresqlDatabaseFromTemplateWithFallback(
  admin: PostgresqlHarnessDropConnection,
  databaseName: string,
  templateName: string,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<'cloned' | 'fallback'> {
  for (let attempt = 1; attempt <= POSTGRESQL_TEMPLATE_BUSY_MAX_ATTEMPTS; attempt += 1) {
    try {
      await admin.unsafe(`create database "${databaseName}" template "${templateName}"`)
      return 'cloned'
    } catch (error) {
      const code = postgresqlErrorCode(error)
      if (code === '3D000') {
        await admin.unsafe(`create database "${databaseName}"`)
        return 'fallback'
      }
      if (code === '55006' && attempt < POSTGRESQL_TEMPLATE_BUSY_MAX_ATTEMPTS) {
        const delayMs =
          Math.min(
            POSTGRESQL_TEMPLATE_BUSY_MAX_DELAY_MS,
            Math.round(POSTGRESQL_TEMPLATE_BUSY_BASE_DELAY_MS * Math.pow(1.28, attempt - 1)),
          ) +
          ((attempt * 29) % 43)
        await sleep(delayMs)
        continue
      }
      if (code === '55006') {
        await admin.unsafe(`create database "${databaseName}"`)
        return 'fallback'
      }
      throw error
    }
  }
  await admin.unsafe(`create database "${databaseName}"`)
  return 'fallback'
}

async function waitForZeroPostgresqlBackends(
  admin: PostgresqlHarnessDropConnection,
  databaseName: string,
): Promise<void> {
  for (let attempt = 0; attempt < POSTGRESQL_TEMPLATE_DRAIN_POLL_ATTEMPTS; attempt += 1) {
    const result = (await admin.unsafe(
      `select count(*)::int as cnt from pg_stat_activity where datname = '${databaseName}' and pid <> pg_backend_pid()`,
    )) as readonly Record<string, unknown>[]
    const activeCount = Number(result[0]?.['cnt'] ?? 0)
    if (activeCount === 0) return
    await new Promise((resolve) => setTimeout(resolve, POSTGRESQL_TEMPLATE_DRAIN_POLL_DELAY_MS))
  }
}

async function ensurePostgresqlEpoch2Template(
  sourceUrl: string,
): Promise<PostgresqlTemplateCloneInfo> {
  const { templateName, inputs } = postgresqlTemplateCacheIdentity(sourceUrl)
  const { bytes } = await materializeTestFixtureBytes({
    kind: 'pg-epoch2-snapshot',
    inputs,
    buildBytes: async () => {
      const { createPostgresqlDatabaseRuntime, createPostgresqlTestDatabase } =
        await loadPostgresqlHarnessModules()
      const admin = createPostgresqlHarnessDropConnection(sourceUrl)
      try {
        await admin.unsafe(
          `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${templateName}' and pid <> pg_backend_pid()`,
        )
        await waitForZeroPostgresqlBackends(admin, templateName)
        await admin.unsafe(`drop database if exists "${templateName}"`)
        await admin.unsafe(`create database "${templateName}"`)
        const templateUrl = new URL(sourceUrl)
        templateUrl.pathname = `/${templateName}`
        const templateRuntime = createPostgresqlDatabaseRuntime({
          config: {
            provider: 'postgresql',
            urlEnv: 'AW_TEST_POSTGRESQL_URL',
            poolMax: 16,
            connectTimeoutMs: 10_000,
            statementTimeoutMs: 60_000,
            idleTimeoutMs: 30_000,
          },
          generationId: GENERATION_ID,
          env: { AW_TEST_POSTGRESQL_URL: templateUrl.toString() },
        })
        let snapshot: PostgresqlSchemaSnapshot
        try {
          const pool = templateRuntime.providerPool()
          const query: RawQuery = async (text, parameters) =>
            parameters === undefined
              ? await pool.unsafe(text)
              : await pool.unsafe(text, [...parameters])
          await createPostgresqlTestDatabase(templateRuntime, { bootstrap: 'required' })
          snapshot = await snapshotSchema(query)
        } finally {
          await templateRuntime.close()
        }
        await admin.unsafe(
          `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${templateName}' and pid <> pg_backend_pid()`,
        )
        await waitForZeroPostgresqlBackends(admin, templateName)
        const serialized: PostgresqlSchemaSnapshot = {
          tables: snapshot.tables,
          seeds: snapshot.seeds.map((seed) => ({
            table: seed.table,
            schema: seed.schema,
            rowsJson: seed.rowsJson,
            stableSeedEligible: true,
          })),
          hasLoginPolicy: snapshot.hasLoginPolicy,
          fkDependents: snapshot.fkDependents,
          sequences: snapshot.sequences,
        }
        return new TextEncoder().encode(JSON.stringify(serialized))
      } finally {
        await admin.close({ timeout: 5 })
      }
    },
  })
  const staticSnapshot = JSON.parse(new TextDecoder().decode(bytes)) as PostgresqlSchemaSnapshot
  const slot = resolvePostgresqlTemplateSlot(process.env)
  const effectiveTemplateName =
    slot !== undefined
      ? await ensurePostgresqlSlotTemplate(sourceUrl, templateName, slot)
      : templateName
  return { templateName: effectiveTemplateName, staticSnapshot }
}

export const PG_DDL_MUTATION_PATTERN =
  /\b(?:CREATE|DROP|ALTER|REINDEX|CLUSTER)\s+(?:UNIQUE\s+|CONCURRENTLY\s+|TEMP\s+|TEMPORARY\s+|OR\s+REPLACE\s+)?(?:TABLE|INDEX|TRIGGER|FUNCTION|VIEW|SCHEMA|CONSTRAINT|SEQUENCE|EXTENSION|TYPE|RULE|POLICY)\b/i

const PG_SHARED_BATCH_PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,48}$/

/** RFC-690 P1-9: detects schema-mutating PostgreSQL DDL (ignoring read/planner-only `ANALYZE`). */
export function isPostgresqlDdlMutation(statement: string): boolean {
  if (/^\s*ANALYZE\b/i.test(statement)) return false
  return PG_DDL_MUTATION_PATTERN.test(statement)
}

/** RFC-690 P1-9: validates `AW_TEST_PG_SHARED_BATCH_PREFIX` for deterministic prefix cleanup. */
export function resolvePostgresqlSharedBatchPrefix(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const raw = env.AW_TEST_PG_SHARED_BATCH_PREFIX?.trim()
  if (raw === undefined || !PG_SHARED_BATCH_PREFIX_PATTERN.test(raw)) return undefined
  return raw
}

/** RFC-690 P1-9: six mandatory entry gates for in-process pooled PostgreSQL fixture databases. */
export function isPostgresqlSharedBatchEligible(
  options: DescribeEachProviderOptions,
  databaseCount: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    env.AW_TEST_PG_SHARED_BATCH === '1' &&
    databaseCount === 1 &&
    options.sqliteMigrationsFolder === undefined &&
    options.bootstrap !== 'required' &&
    options.providers === undefined &&
    options.resetBetweenTests !== false
  )
}

interface SharedBatchPgTaintWatch {
  active: boolean
  onDdl: () => void
}

interface SharedBatchPgHandle {
  readonly baseUrl: string
  readonly fileDatabase: {
    readonly url: string | undefined
    readonly drop: () => Promise<void>
    readonly clonedFromTemplate?: PostgresqlTemplateCloneInfo
  }
  readonly database: PostgresqlHarnessDatabase
  tainted: boolean
  readonly taintWatch: SharedBatchPgTaintWatch
}

const sharedBatchPgIdlePool: SharedBatchPgHandle[] = []
let sharedBatchPgSequence = 0

function checkoutSharedBatchPgHandle(baseUrl: string): SharedBatchPgHandle | undefined {
  for (let index = sharedBatchPgIdlePool.length - 1; index >= 0; index -= 1) {
    if (sharedBatchPgIdlePool[index]!.baseUrl === baseUrl) {
      const [handle] = sharedBatchPgIdlePool.splice(index, 1)
      return handle
    }
  }
  return undefined
}

function returnSharedBatchPgHandle(handle: SharedBatchPgHandle): void {
  const pristineState = POSTGRESQL_RAW_PRISTINE_STATE.get(handle.database.raw)
  if (pristineState !== undefined) pristineState.isPristineFromTemplate = false
  sharedBatchPgIdlePool.push(handle)
}

export function sharedBatchPostgresqlPoolSize(): number {
  return sharedBatchPgIdlePool.length
}

/** Drains and drops every idle pooled PostgreSQL database in the current process. */
export async function drainSharedBatchPostgresqlPool(): Promise<void> {
  const handles = sharedBatchPgIdlePool.splice(0)
  const errors: unknown[] = []
  for (const handle of handles) {
    handle.taintWatch.active = false
    try {
      await closePostgresqlFixtureDatabases([handle.database.runtime], [handle.fileDatabase])
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, 'Shared-batch PostgreSQL pool drain failed')
}

export async function createPostgresqlFileDatabase(
  sourceUrl: string | undefined,
  ordinal = 1,
  connect: typeof createPostgresqlHarnessDropConnection = createPostgresqlHarnessDropConnection,
  templateOptions?: Pick<DescribeEachProviderOptions, 'sqliteMigrationsFolder'> & {
    readonly databaseNamePrefix?: string
  },
): Promise<{
  readonly url: string | undefined
  readonly drop: () => Promise<void>
  readonly clonedFromTemplate?: PostgresqlTemplateCloneInfo
}> {
  if (sourceUrl === undefined) return { url: undefined, drop: async () => undefined }
  const validPrefix =
    templateOptions?.databaseNamePrefix !== undefined &&
    PG_SHARED_BATCH_PREFIX_PATTERN.test(templateOptions.databaseNamePrefix)
      ? templateOptions.databaseNamePrefix
      : undefined
  const name =
    validPrefix !== undefined
      ? `${validPrefix}${String(++sharedBatchPgSequence)}_${randomUUID().replaceAll('-', '').slice(0, 8)}`.slice(
          0,
          63,
        )
      : `aw_t_${String(process.pid)}_${String(ordinal)}_${randomUUID().replaceAll('-', '')}`
  let clonedFromTemplate: PostgresqlTemplateCloneInfo | undefined
  const shouldUseTemplate =
    templateOptions !== undefined &&
    templateOptions.sqliteMigrationsFolder === undefined &&
    Boolean(process.env[TEST_FIXTURE_CACHE_ENV]) &&
    connect === createPostgresqlHarnessDropConnection
  const preparedTemplate = shouldUseTemplate
    ? await ensurePostgresqlEpoch2Template(sourceUrl)
    : undefined
  const admin = connect(sourceUrl)
  try {
    if (preparedTemplate) {
      const outcome = await createPostgresqlDatabaseFromTemplateWithFallback(
        admin,
        name,
        preparedTemplate.templateName,
      )
      if (outcome === 'cloned') clonedFromTemplate = preparedTemplate
    } else {
      await admin.unsafe(`create database "${name}"`)
    }
  } finally {
    await admin.close({ timeout: 5 })
  }
  const url = new URL(sourceUrl)
  url.pathname = `/${name}`
  return {
    url: url.toString(),
    ...(clonedFromTemplate ? { clonedFromTemplate } : {}),
    drop: async () => {
      const connection = connect(sourceUrl)
      try {
        // 本文件的连接此刻已经全关（本函数只在 closeAll 之后被调用），但别人的诊断连接
        // 可能还挂着；先踢掉再删，否则 `drop database` 会因「正在被访问」失败。
        await connection.unsafe(
          `select pg_terminate_backend(pid) from pg_stat_activity ` +
            `where datname = '${name}' and pid <> pg_backend_pid()`,
        )
        await connection.unsafe(`drop database if exists "${name}"`)
      } finally {
        await connection.close({ timeout: 5 })
      }
    },
  }
}

/** Close every owned pool before dropping its databases, even when an earlier close/drop fails. */
export async function closePostgresqlFixtureDatabases(
  runtimes: readonly { close(): Promise<void> }[],
  databases: readonly { drop(): Promise<void> }[],
): Promise<void> {
  const errors: unknown[] = []
  for (const operation of [
    ...runtimes.map((runtime) => () => runtime.close()),
    ...databases.map((database) => () => database.drop()),
  ]) {
    try {
      await operation()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'PostgreSQL fixture cleanup failed')
}

interface PostgresqlHarnessDatabase {
  readonly runtime: PostgresqlDatabaseRuntime
  readonly applicationBinding: Extract<ProviderApplicationBinding, { provider: 'postgresql' }>
  readonly client: PostgresqlDatabaseClient
  readonly raw: RawQuery
  readonly snapshot: PostgresqlSchemaSnapshot
  readonly sinks: Set<StatementSink>
  readonly dropObservation: PostgresqlDropObservation
  readonly createDropConnection: () => PostgresqlHarnessDropConnection
}

/** 每个真库都走原有的一次初始化：迁移、生成代、迁移种子与录制客户端；命中集群模板时直接复用克隆与静态快照。 */
async function createPostgresqlHarnessDatabase(
  urlEnv: (typeof POSTGRESQL_URL_ENVS)[number],
  env?: Readonly<Record<string, string | undefined>>,
  phase?: ProviderHarnessLifecyclePhase,
  options: DescribeEachProviderOptions = {},
  clonedFromTemplate?: PostgresqlTemplateCloneInfo,
  taintWatch?: SharedBatchPgTaintWatch,
): Promise<PostgresqlHarnessDatabase> {
  const {
    createPostgresqlDatabaseRuntime,
    createPostgresqlDatabaseClient,
    persistenceSchemaBinding,
    createPostgresqlTestDatabase,
  } = await loadPostgresqlHarnessModules()
  const sinks = new Set<StatementSink>()
  const sourceUrl = (env ?? process.env)[urlEnv]
  const databaseConfig = {
    provider: 'postgresql',
    urlEnv,
    // RFC-359 W6-T27 实撞：**并发扇出宽于 poolMax 时，排队的那条查询会挂死**。
    // 现场（本文件此前用 poolMax: 4）：`/api/overview` 的 `Promise.all` 一次发 13 条
    // count（9 条资源计数 + 内层 4 条任务状态计数），其中一条永远拿不到连接，一直挂到
    // 连接池的 idle timeout 才以 `ERR_POSTGRES_IDLE_TIMEOUT` 抛出——把 idleTimeoutMs
    // 从 30s 调到 10min，挂死时间就跟着变成 10min（错误文案里的时长是**设置值**，不是
    // 真实空闲时长）。同一段代码在 poolMax=16 下 12 轮全绿、每轮 4ms。
    // 这里取 16 —— 与生产默认（`shared/src/schemas/config.ts` 的 `poolMax.default(16)`）
    // 一致，harness 因此也更像生产。**注意这只是把 harness 挪出雷区，不是修复**：
    // 平台侧没有任何「取连接超时」上界，poolMax 被配小（schema 允许到 1）或将来出现更宽的
    // 扇出，生产上就会复现同一个挂死。
    poolMax: 16,
    connectTimeoutMs: 10_000,
    statementTimeoutMs: 60_000,
    idleTimeoutMs: 30_000,
  } satisfies Extract<DatabaseConfig, { provider: 'postgresql' }>
  const runtime = createPostgresqlDatabaseRuntime({
    config: databaseConfig,
    generationId: GENERATION_ID,
    ...(env === undefined ? {} : { env }),
  })
  try {
    const pool = runtime.providerPool()
    const query: RawQuery = async (text, parameters) =>
      parameters === undefined ? await pool.unsafe(text) : await pool.unsafe(text, [...parameters])
    const applicationRuntime = recordingRuntime(
      runtime,
      sinks,
      taintWatch === undefined
        ? undefined
        : (sql) => {
            if (taintWatch.active && isPostgresqlDdlMutation(sql)) taintWatch.onDdl()
          },
    )
    let client: PostgresqlDatabaseClient
    let snapshot: PostgresqlSchemaSnapshot
    if (clonedFromTemplate !== undefined && options.sqliteMigrationsFolder === undefined) {
      // RFC-629: DB was cloned from `aw_tpl_<id>` with GENERATION_ID and epoch-2 seeds intact.
      // RFC-651: the binding below carries the fixture's daemon-token access from options.bootstrap.
      client = createPostgresqlDatabaseClient(applicationRuntime, {
        liveSchema: persistenceSchemaBinding,
      })
      const clonedSeeds: PostgresqlSeed[] = clonedFromTemplate.staticSnapshot.seeds.map((seed) => ({
        table: seed.table,
        schema: seed.schema,
        rowsJson: seed.rowsJson,
        stableSeedEligible: true,
      }))
      const identities = await batchSeedIdentities(query, clonedSeeds)
      for (const seed of clonedSeeds) {
        seed.stableIdentity = identities.get(`${seed.schema}.${seed.table}`)
      }
      snapshot = {
        tables: [...clonedFromTemplate.staticSnapshot.tables],
        seeds: clonedSeeds,
        hasLoginPolicy: clonedFromTemplate.staticSnapshot.hasLoginPolicy,
        fkDependents: clonedFromTemplate.staticSnapshot.fkDependents ?? {},
        sequences: clonedFromTemplate.staticSnapshot.sequences ?? [],
      }
    } else {
      // 与 rfc357 / rfc359 的真库用例同一套姿势：清干净、按基线迁移、自己登记一个活跃生成代
      // （客户端的业务写围栏按 runtime.generationId 核对 database_generations）。
      await runProviderHarnessLifecycleStep(phase, 'schema.drop-application', () =>
        query('drop schema if exists agent_workflow cascade'),
      )
      await runProviderHarnessLifecycleStep(phase, 'schema.drop-metadata', () =>
        query('drop schema if exists agent_workflow_meta cascade'),
      )
      if (options.sqliteMigrationsFolder !== undefined) {
        const { frozenEpoch1Contract, migratePostgresqlSchema, createFrozenPostgresqlClient } =
          await loadEpoch1FreezeModules()
        // An explicit historical prefix selects V1 on both engines.
        await runProviderHarnessLifecycleStep(phase, 'schema.migrate', () =>
          migratePostgresqlSchema({ headContract: frozenEpoch1Contract, runtime }),
        )
        await query(
          'insert into "agent_workflow_meta"."logical_copy_operations" ' +
            '(operation_id, source_generation_id, contract_digest, plan_digest, stage, created_at, updated_at) ' +
            `values ('${OPERATION_ID}', 'dbg_each_provider_source', 'digest', 'plan', 'prepared', 1, 1)`,
        )
        await query(
          'insert into "agent_workflow_meta"."database_generations" ' +
            '(generation_id, operation_id, source_generation_id, contract_digest, state, activated_at, first_live_write_at) ' +
            `values ('${GENERATION_ID}', '${OPERATION_ID}', 'dbg_each_provider_source', 'digest', 'active', 1, 1)`,
        )
        client = createFrozenPostgresqlClient(
          applicationRuntime,
        ) as unknown as PostgresqlDatabaseClient
        await runProviderHarnessLifecycleStep(phase, 'fixture.seed', () =>
          seedFromSqliteSnapshot(client),
        )
      } else {
        const fixture = await runProviderHarnessLifecycleStep(
          phase,
          'schema.install-target-head',
          () => createPostgresqlTestDatabase(applicationRuntime, { bootstrap: 'required' }),
        )
        client = fixture.db
      }
      snapshot = await runProviderHarnessLifecycleStep(phase, 'fixture.snapshot', () =>
        snapshotSchema(query),
      )
    }
    POSTGRESQL_RAW_PRISTINE_STATE.set(query, { isPristineFromTemplate: true })
    return {
      runtime,
      applicationBinding: Object.freeze({
        provider: 'postgresql',
        db: client,
        runtime: applicationRuntime,
        databaseConfig,
        legacyDaemonTestAccess: options.bootstrap !== 'required',
      }),
      client,
      raw: query,
      snapshot,
      sinks,
      dropObservation: createPostgresqlDropObservation(sourceUrl),
      createDropConnection: () => createPostgresqlHarnessDropConnection(sourceUrl),
    }
  } catch (error) {
    try {
      await runProviderHarnessLifecycleStep(phase, 'setup.failure-close', () => runtime.close())
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'PostgreSQL harness setup and close failed')
    }
    throw error
  }
}

interface PostgresqlHarnessDropConnection {
  unsafe(statement: string): PromiseLike<unknown>
  close(options: { readonly timeout: number }): Promise<void>
}

/** Bun 1.4's pool idle timer also kills active DDL without socket activity.
 * DROP can wait for PostgreSQL's checkpointer, so it owns a connection that is
 * closed immediately after this statement instead of entering an idle pool.
 * Keep the existing connect/SQL/close budgets; business runtimes are unchanged. */
export function createPostgresqlHarnessDropConnection(
  sourceUrl: string | undefined,
  createConnection: (options: {
    readonly url: string
    readonly max: number
    readonly idleTimeout: number
    readonly connectionTimeout: number
  }) => PostgresqlHarnessDropConnection = (options) => new SQL(options),
): PostgresqlHarnessDropConnection {
  if (sourceUrl === undefined) throw new Error('PostgreSQL DROP connection URL is unavailable')
  const url = new URL(sourceUrl)
  url.searchParams.set('application_name', 'aw-each-provider-cleanup')
  url.searchParams.set('options', '-c statement_timeout=60000 -c lock_timeout=60000')
  return createConnection({
    url: url.toString(),
    max: 1,
    idleTimeout: 0,
    connectionTimeout: 10,
  })
}

interface PostgresqlDropObservationEvent {
  readonly databaseName: string
  readonly statement: string
  readonly elapsedMs: number
  readonly phase: 'started' | 'snapshot' | 'failed' | 'close-failed'
  readonly snapshot?: unknown
  readonly error?: unknown
}

interface PostgresqlDropObservation {
  schedule(onSlow: () => void): () => void
  start(input: { readonly databaseName: string; readonly statement: string }): {
    readonly result: Promise<unknown>
    close(): Promise<void>
  }
  report(event: PostgresqlDropObservationEvent): void
}

// A single read on an independent connection distinguishes a server-side
// CheckpointStart/CheckpointDone wait from a DROP absent from pg_stat_activity.
// These limits belong only to the observer; DROP has its own statement and close budgets.
function createPostgresqlDropObservation(sourceUrl: string | undefined): PostgresqlDropObservation {
  return {
    schedule(onSlow) {
      const timer = setTimeout(onSlow, 1_000)
      timer.unref()
      return () => clearTimeout(timer)
    },
    start({ databaseName, statement }) {
      if (sourceUrl === undefined) throw new Error('PostgreSQL observation URL is unavailable')
      const url = new URL(sourceUrl)
      url.searchParams.set('application_name', 'aw-each-provider-cleanup-observer')
      url.searchParams.set('options', '-c statement_timeout=1000 -c lock_timeout=1000')
      const observer = new SQL({
        url: url.toString(),
        max: 1,
        connectionTimeout: 1,
        idleTimeout: 1,
      })
      let cancelQuery = () => {}
      const result = (async () => {
        const query = observer.unsafe(
          `select clock_timestamp()::text as observed_at,
             exists(select 1 from pg_database where datname = $1) as target_database_exists,
             coalesce((select json_agg(activity) from (
               select pid, datname, backend_type, state, wait_event_type, wait_event,
                 pg_blocking_pids(pid) as blocked_by,
                 extract(epoch from (clock_timestamp() - query_start)) * 1000 as query_age_ms,
                 case when query = $2 then 'drop' else lower(split_part(ltrim(query), ' ', 1)) end
                   as statement,
                 query = $2 as is_observed_drop
               from pg_stat_activity
               where pid <> pg_backend_pid()
                 and (datname = current_database() or datname = $1 or backend_type = 'checkpointer')
               order by pid limit 100
             ) activity), '[]'::json) as activity`,
          [databaseName, statement],
        )
        cancelQuery = () => {
          void query.cancel() // result already observes this same query's settlement.
        }
        return await query
      })()
      return {
        result,
        async close() {
          try {
            cancelQuery()
          } finally {
            // Bun 1.4 pool.close({ timeout: 0 }) enters its graceful branch.
            // Cancel first and bound only this diagnostic pool's shutdown.
            await observer.close({ timeout: 1 })
          }
        },
      }
    },
    report(event) {
      console.warn(
        '[each-provider-cleanup-observation]',
        JSON.stringify({
          ...event,
          ...(event.error === undefined ? {} : { error: String(event.error) }),
        }),
      )
    },
  }
}

async function dropPostgresqlHarnessDatabase(
  database: {
    readonly raw: RawQuery
    readonly createDropConnection?: () => PostgresqlHarnessDropConnection
  },
  databaseName: string,
  observation: PostgresqlDropObservation | undefined,
): Promise<void> {
  const statement = `drop database if exists "${databaseName}"`
  const connection = database.createDropConnection?.()
  const errors: unknown[] = []
  const startedAt = performance.now()
  let stopped = false
  let observed: ReturnType<PostgresqlDropObservation['start']> | undefined
  const report = (event: Pick<PostgresqlDropObservationEvent, 'phase' | 'snapshot' | 'error'>) => {
    if (stopped) return
    try {
      observation?.report({
        databaseName,
        statement,
        elapsedMs: performance.now() - startedAt,
        ...event,
      })
    } catch {
      // A diagnostic sink must not change the DROP result.
    }
  }
  const closeObserver = () => {
    const resource = observed
    observed = undefined
    if (resource === undefined) return
    try {
      void resource.close().catch((error: unknown) => report({ phase: 'close-failed', error }))
    } catch (error) {
      report({ phase: 'close-failed', error })
    }
  }
  let cancelTimer = () => {}
  try {
    cancelTimer =
      observation?.schedule(() => {
        if (stopped) return
        report({ phase: 'started' })
        try {
          observed = observation.start({ databaseName, statement })
          void observed.result.then(
            (snapshot) => {
              report({ phase: 'snapshot', snapshot })
              closeObserver()
            },
            (error: unknown) => {
              report({ phase: 'failed', error })
              closeObserver()
            },
          )
        } catch (error) {
          report({ phase: 'failed', error })
          closeObserver()
        }
      }) ?? cancelTimer
  } catch (error) {
    report({ phase: 'failed', error })
  }
  try {
    if (connection === undefined) await database.raw(statement)
    else await connection.unsafe(statement)
  } catch (error) {
    errors.push(error)
  } finally {
    stopped = true
    try {
      cancelTimer()
    } catch {
      // The original operation has already settled.
    }
    closeObserver()
    if (connection !== undefined) {
      try {
        await connection.close({ timeout: 30 })
      } catch (error) {
        errors.push(error)
      }
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, 'PostgreSQL harness DROP and close failed')
}

export async function closePostgresqlHarnessDatabases(
  databases: readonly {
    readonly runtime: Pick<PostgresqlDatabaseRuntime, 'close'>
    readonly raw: RawQuery
    readonly createDropConnection?: () => PostgresqlHarnessDropConnection
  }[],
  createdDatabaseNames: readonly string[],
  observation?: PostgresqlDropObservation,
): Promise<void> {
  const errors: unknown[] = []
  for (const [index, database] of [...databases.entries()].slice(1).reverse()) {
    try {
      await database.runtime.close()
    } catch (error) {
      errors.push(
        new Error(`PostgreSQL harness cleanup: close additional runtime at index ${index}`, {
          cause: error,
        }),
      )
    }
  }
  const primary = databases[0]
  if (primary !== undefined) {
    // 这里只清理本次成功 CREATE 的附加库；主 URL 指向的库从不被 DROP。
    for (const name of [...createdDatabaseNames].reverse()) {
      try {
        await dropPostgresqlHarnessDatabase(primary, name, observation)
      } catch (error) {
        errors.push(
          new Error(`PostgreSQL harness cleanup: drop additional database ${name}`, {
            cause: error,
          }),
        )
      }
    }
    try {
      await primary.runtime.close()
    } catch (error) {
      errors.push(new Error('PostgreSQL harness cleanup: close primary runtime', { cause: error }))
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'PostgreSQL harness cleanup failed')
}

function registerPostgresql(
  body: (harness: ProviderHarness) => void,
  options: DescribeEachProviderOptions,
  databaseCount: number,
  suite: string,
): void {
  const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
  if (urlEnv === undefined) {
    // 设计上的硬判据：缺库即红，不是 skip。
    test('PostgreSQL 未配置——双引擎是缺省，缺库即红', () => {
      throw new Error(
        '把 AW_TEST_POSTGRESQL_URL（或 RFC357_DATABASE_URL）指向一个可以被整个清空的 PostgreSQL 库；' +
          '只想跑 SQLite 时显式 AW_TEST_PROVIDERS=sqlite（Ubuntu CI 保持双引擎）',
      )
    })
    return
  }
  const lifecycle =
    options.lifecycleDiagnostics === undefined
      ? undefined
      : createProviderHarnessLifecycleObserver({
          sourceFile: options.lifecycleDiagnostics.sourceFile,
          suite,
        })
  const states: HarnessState[] = Array.from({ length: databaseCount }, () => ({}))
  const databases: PostgresqlHarnessDatabase[] = []
  const createdDatabaseNames: string[] = []
  let initialization: Promise<void> | undefined
  let cleanup: Promise<void> | undefined
  let fileDatabase:
    | {
        readonly url: string | undefined
        readonly drop: () => Promise<void>
        readonly clonedFromTemplate?: PostgresqlTemplateCloneInfo
      }
    | undefined
  const additionalFileDatabases: Array<{ readonly drop: () => Promise<void> }> = []
  let restoreUrlEnv: (() => void) | undefined
  // Inline gate + typeof guard keeps `rfc359-w39-provider-harness-lifecycle-diagnostics.test.ts`
  // synthetic `new Function` registration free of extra bindings when default options run.
  const useSharedBatchPg =
    process.env.AW_TEST_PG_SHARED_BATCH === '1' &&
    databaseCount === 1 &&
    options.sqliteMigrationsFolder === undefined &&
    options.bootstrap !== 'required' &&
    options.providers === undefined &&
    options.resetBetweenTests !== false &&
    typeof checkoutSharedBatchPgHandle === 'function'
  let sharedBatchHandle: SharedBatchPgHandle | undefined
  let sharedBatchReleased = false
  const closeAll = () =>
    (cleanup ??= closePostgresqlHarnessDatabases(
      databases,
      createdDatabaseNames,
      databases[0]?.dropObservation,
    ))

  const bindPostgresqlState = (index: number, database: PostgresqlHarnessDatabase): void => {
    const { client, raw, snapshot, sinks, applicationBinding } = database
    const state = states[index]!
    const query = raw
    state.db = client
    state.applicationBinding = applicationBinding
    state.session = databaseSessionFor(client)
    state.record = (keeps) => startRecording(sinks, keeps)
    state.explain = async (statement) => await postgresqlExplain(query, statement)
    state.fixtureDdl = async (statement) => {
      if (sharedBatchHandle !== undefined && !/^\s*ANALYZE\b/i.test(statement)) {
        sharedBatchHandle.tainted = true
      }
      await query(statement)
    }
    state.restoreFixture = async () => {
      const pristineState = POSTGRESQL_RAW_PRISTINE_STATE.get(query)
      if (pristineState !== undefined) pristineState.isPristineFromTemplate = false
      await resetToSnapshot(query, snapshot, options)
      resetPostgresqlGenerationWriteCacheForTests(database.applicationBinding.runtime)
    }
  }

  const initializeDatabases = (): Promise<void> =>
    runProviderHarnessLifecycle(lifecycle, 'beforeAll.setup', async (phase): Promise<void> => {
      try {
        // 本文件自己的库：数据 / DDL 锁 / advisory lock 三样都随之与别的文件分开
        // （见 createPostgresqlFileDatabase 头注）。先捕获基础 URL 供多库复用。
        const baseUrl = process.env[urlEnv]
        if (useSharedBatchPg) {
          const existing = checkoutSharedBatchPgHandle(baseUrl ?? '')
          if (existing !== undefined) {
            // RFC-696 T1a: rebuild a fresh Drizzle client wrapper & DatabaseHandleContext around
            // the pooled runtime (~0.1ms pure JS, zero DB/DDL I/O) so WeakMap/databaseStateKey
            // caches (clarifyHistoryProjection, dispositionArchive, resourceAcl, factChanges, etc.)
            // never leak across files sharing a pooled PG database.
            const { createPostgresqlDatabaseClient, persistenceSchemaBinding } =
              await loadPostgresqlHarnessModules()
            const freshClient = createPostgresqlDatabaseClient(
              existing.database.applicationBinding.runtime,
              { liveSchema: persistenceSchemaBinding },
            )
            const freshBinding = Object.freeze({
              ...existing.database.applicationBinding,
              db: freshClient,
              legacyDaemonTestAccess: options.bootstrap !== 'required',
            })
            const checkedOutDatabase: PostgresqlHarnessDatabase = {
              ...existing.database,
              client: freshClient,
              applicationBinding: freshBinding,
            }
            sharedBatchHandle = existing
            existing.tainted = false
            existing.taintWatch.onDdl = () => {
              if (sharedBatchHandle !== undefined) sharedBatchHandle.tainted = true
            }
            existing.taintWatch.active = true
            fileDatabase = existing.fileDatabase
            if (existing.fileDatabase.url !== undefined) {
              const before = process.env[urlEnv]
              process.env[urlEnv] = existing.fileDatabase.url
              restoreUrlEnv = () => {
                if (before === undefined) delete process.env[urlEnv]
                else process.env[urlEnv] = before
              }
            }
            databases.push(checkedOutDatabase)
            return
          }
          const prefix = resolvePostgresqlSharedBatchPrefix(process.env)
          fileDatabase = await runProviderHarnessLifecycleStep(phase, 'database.create', () =>
            createPostgresqlFileDatabase(
              baseUrl,
              databaseCount,
              undefined,
              prefix === undefined ? options : { ...options, databaseNamePrefix: prefix },
            ),
          )
          const sourceUrl = fileDatabase.url
          if (sourceUrl !== undefined) {
            const before = process.env[urlEnv]
            process.env[urlEnv] = sourceUrl
            restoreUrlEnv = () => {
              if (before === undefined) delete process.env[urlEnv]
              else process.env[urlEnv] = before
            }
          }
          const taintWatch: SharedBatchPgTaintWatch = { active: false, onDdl: () => {} }
          const primary = await runProviderHarnessLifecycleStep(phase, 'factory.prepare', () =>
            createPostgresqlHarnessDatabase(
              urlEnv,
              undefined,
              phase,
              options,
              fileDatabase?.clonedFromTemplate,
              taintWatch,
            ),
          )
          const createdHandle: SharedBatchPgHandle = {
            baseUrl: baseUrl ?? '',
            fileDatabase,
            database: primary,
            tainted: false,
            taintWatch,
          }
          taintWatch.onDdl = () => {
            createdHandle.tainted = true
          }
          taintWatch.active = true
          sharedBatchHandle = createdHandle
          databases.push(primary)
          return
        }
        fileDatabase = await runProviderHarnessLifecycleStep(phase, 'database.create', () =>
          createPostgresqlFileDatabase(baseUrl, databaseCount, undefined, options),
        )
        const sourceUrl = fileDatabase.url
        // **把环境变量也指过去**：本仓有一批测试自己从 `process.env[urlEnv]` 建 PG runtime
        // （`rfc359-w8-logical-source-conformance` 等），它们默认「env 指的就是 harness 那个库」。
        // 合一前两者天然同一个库；改成每文件一库后必须显式对齐，否则那些测试会连到 base 库、
        // 看到一个空的 schema。`--isolate` 下一个文件一个进程，改 `process.env` 是文件级安全的；
        // afterAll 原样还原。
        if (sourceUrl !== undefined) {
          const before = process.env[urlEnv]
          process.env[urlEnv] = sourceUrl
          restoreUrlEnv = () => {
            if (before === undefined) delete process.env[urlEnv]
            else process.env[urlEnv] = before
          }
        }
        const primary = await runProviderHarnessLifecycleStep(phase, 'factory.prepare', () =>
          createPostgresqlHarnessDatabase(
            urlEnv,
            undefined,
            phase,
            options,
            fileDatabase?.clonedFromTemplate,
          ),
        )
        databases.push(primary)
        for (let index = 1; index < databaseCount; index += 1) {
          const extraDatabase = await createPostgresqlFileDatabase(
            baseUrl,
            index + 1,
            undefined,
            options,
          )
          additionalFileDatabases.push(extraDatabase)
          databases.push(
            await createPostgresqlHarnessDatabase(
              urlEnv,
              { [urlEnv]: extraDatabase.url },
              undefined,
              options,
              extraDatabase.clonedFromTemplate,
            ),
          )
        }
        if (options.resetBetweenTests === false) {
          for (let index = 0; index < databases.length; index += 1) {
            const database = databases[index]!
            await runProviderHarnessLifecycleStep(phase, 'fixture.reset', () =>
              resetToSnapshot(database.raw, database.snapshot, options),
            )
            resetPostgresqlGenerationWriteCacheForTests(database.applicationBinding.runtime)
            bindPostgresqlState(index, database)
          }
        }
      } catch (error) {
        if (sharedBatchHandle !== undefined) {
          sharedBatchHandle.tainted = true
          sharedBatchHandle.taintWatch.active = false
          sharedBatchHandle = undefined
        }
        const failures: unknown[] = [error]
        try {
          await runProviderHarnessLifecycleStep(phase, 'setup.cleanup', () => closeAll())
        } catch (cleanupError) {
          failures.push(cleanupError)
        } finally {
          restoreUrlEnv?.()
          restoreUrlEnv = undefined
          const dropTargets = [
            ...additionalFileDatabases.splice(0).reverse(),
            ...(fileDatabase ? [fileDatabase] : []),
          ]
          fileDatabase = undefined
          for (const target of dropTargets) {
            try {
              await target.drop()
            } catch (dropError) {
              failures.push(dropError)
            }
          }
        }
        if (failures.length === 1) throw failures[0]
        throw new AggregateError(failures, 'PostgreSQL harness setup cleanup failed')
      }
    })
  const setupDatabases = () => (initialization ??= initializeDatabases())
  // 预算**无条件**给：`setupDatabases` 要现建一个 PostgreSQL 库并跑完整套迁移，本机实测到第一条
  // 用例约 1.5s，CI 上容器化的库加上同 job 的其它负载会更久。此前只有 `databaseCount !== 1` 才用
  // 这个常量，单库（绝大多数文件）反而吃 bun 的 5s 默认值——于是 real-PostgreSQL 泳道偶发
  // 「a beforeEach/afterEach hook timed out」，还记在一条 `(unnamed)` 用例头上（bun 把失败的
  // `beforeAll` 这样归属）。常量本身早就写着 60s，只是没用在最常见的那条路上。
  beforeAll(setupDatabases, databaseCount * POSTGRESQL_DATABASE_SETUP_TIMEOUT_MS)

  beforeEach(
    () =>
      runProviderHarnessLifecycle(lifecycle, 'beforeEach.reset', async (phase) => {
        if (databases.length !== databaseCount) {
          throw new Error('PostgreSQL harness 未完成装配（beforeAll 失败）')
        }
        if (options.resetBetweenTests === false) return
        try {
          for (const [index, database] of databases.entries()) {
            const { raw, snapshot } = database
            await runProviderHarnessLifecycleStep(phase, 'fixture.reset', () =>
              resetToSnapshot(raw, snapshot, options),
            )
            resetPostgresqlGenerationWriteCacheForTests(database.applicationBinding.runtime)
            const state = states[index]!
            state.applicationBinding = database.applicationBinding
            bindPostgresqlState(index, database)
          }
        } catch (error) {
          if (sharedBatchHandle !== undefined) sharedBatchHandle.tainted = true
          databases.forEach(({ sinks }) => sinks.clear())
          states.forEach(clearState)
          throw error
        }
      }),
    databaseCount * POSTGRESQL_DATABASE_RESET_TIMEOUT_MS,
  )

  afterEach(async () => {
    try {
      for (const state of states) {
        if (state.db) {
          await closeProviderFixtureApplications(state.db)
          await drainTaskLifecycleTestEffects(state.db)
        }
      }
      databases.forEach(({ sinks }) => sinks.clear())
      if (options.resetBetweenTests !== false) {
        states.forEach(clearState)
      }
    } catch (error) {
      if (sharedBatchHandle !== undefined) sharedBatchHandle.tainted = true
      throw error
    }
  })

  const cleanupDatabases = (): Promise<void> =>
    runProviderHarnessLifecycle(lifecycle, 'afterAll.cleanup', async (phase): Promise<void> => {
      try {
        // Hook 超时不取消初始化 Promise；等它收束，避免关闭主库后仍产生未登记的子 runtime。
        await runProviderHarnessLifecycleStep(phase, 'cleanup.wait-initialization', () =>
          initialization?.catch(() => undefined),
        )
        if (sharedBatchHandle !== undefined && !sharedBatchReleased) {
          sharedBatchReleased = true
          const handle = sharedBatchHandle
          sharedBatchHandle = undefined
          handle.taintWatch.active = false
          handle.database.sinks.clear()
          restoreUrlEnv?.()
          restoreUrlEnv = undefined
          if (!handle.tainted) {
            databases.length = 0
            fileDatabase = undefined
            returnSharedBatchPgHandle(handle)
            return
          }
        }
        await runProviderHarnessLifecycleStep(phase, 'cleanup.close', () => closeAll())
      } finally {
        if (options.resetBetweenTests === false) {
          states.forEach(clearState)
        }
        // **必须在 closeAll 之后**：`drop database` 要求库上没有连接，而 closeAll 才关掉
        // 本文件的全部 runtime（附加库也在那一步里由主库连接删掉）。
        await runProviderHarnessLifecycleStep(phase, 'database.drop', async () => {
          restoreUrlEnv?.()
          restoreUrlEnv = undefined
          const dropTargets = [
            ...additionalFileDatabases.splice(0).reverse(),
            ...(fileDatabase ? [fileDatabase] : []),
          ]
          fileDatabase = undefined
          const dropErrors: unknown[] = []
          for (const target of dropTargets) {
            try {
              await target.drop()
            } catch (dropError) {
              dropErrors.push(dropError)
            }
          }
          if (dropErrors.length === 1) throw dropErrors[0]
          if (dropErrors.length > 1)
            throw new AggregateError(dropErrors, 'PostgreSQL file database cleanup failed')
        })
      }
    })
  // 同上：拆库同样是真库操作，单库路径此前也吃 5s 默认值。
  afterAll(cleanupDatabases, databaseCount * POSTGRESQL_DATABASE_CLEANUP_TIMEOUT_MS)

  body(harnessView(states))
}
