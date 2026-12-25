import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-359 W2-T11b —— 能力矩阵的闭集纪律：**每一项在两个引擎上各有一次真实执行**。
//
// 这是矩阵存在的意义：一份实现按能力提需求，边界按引擎渲染。渲染对不对不能靠读代码，
// 要在真引擎上执行——本轮对账里 int8 回字符串、SQLSTATE 在 errno 不在 code，都是脚本化
// runtime 看不见、只有真引擎才暴露的形态。
//
// SQLite 侧用内存库；PostgreSQL 侧按环境门控（无 URL 时 skip，与 rfc357-postgresql-page 同一约定；
// RFC-359 W5-T21 落地后由全量 PG lane 保证「有库时必跑」）。
//
// RFC-731 加了 `foreign-key-violation` 一类：占用变更导读那一行时任务可能刚被删掉，调用方要据此答「任务不存在」，
// 而不是把外键冲突当成未知错误；两个引擎报这件事的形态不同，所以两侧各撞一次真的外键。

import { decodeRawValue, rawExec, rawRows } from '@/platform/persistence/queryHelpers'

import { insertOne } from '@/platform/persistence/singleInsert'
import { describe, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import {
  createPostgresqlCapabilities,
  createSqliteCapabilities,
  type EngineCapabilities,
} from '@/platform/persistence/capabilities'
import {
  createPostgresqlDatabaseSession,
  createSqliteDatabaseSession,
} from '@/platform/persistence/databaseTransaction'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { createPostgresqlTestDatabase } from './helpers/testDatabase'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'

const render = (q: ReturnType<typeof sql>): string => new SQLiteSyncDialect().sqlToQuery(q).sql

// ─── 引擎无关的部分：两个 provider 必须给出完全相同的答案 ────────────────────────────

describe('RFC-359 能力矩阵 —— 引擎无关项在两侧逐字一致', () => {
  const both: readonly EngineCapabilities[] = [
    createSqliteCapabilities(),
    createPostgresqlCapabilities(),
  ]

  test('stable read lock renders inside the dialect boundary', () => {
    expect(
      new SQLiteSyncDialect().sqlToQuery(createSqliteCapabilities().stableReadLockClause()).sql,
    ).toBe('')
    expect(
      new PgDialect().sqlToQuery(createPostgresqlCapabilities().stableReadLockClause()).sql,
    ).toBe('for share')
  })

  test('likeEscape：转义符、% 与 _ 都被转义，且顺序正确（先转义转义符本身）', () => {
    for (const cap of both) {
      const out = cap.likeEscape('a\\b%c_d')
      expect(out.escape).toBe('\\')
      expect(out.pattern).toBe('%a\\\\b\\%c\\_d%')
    }
  })

  test('raw codecs：数字与数字串归一，非数值抛错而不是静默 NaN', () => {
    expect(decodeRawValue('int', 42, 'x')).toBe(42)
    expect(decodeRawValue('epochMs', '1788278410000', 'x')).toBe(1788278410000)
    expect(() => decodeRawValue('epochMs', 'abc', 'started_at')).toThrow('started_at')
  })
})

// ─── SQLite：真实执行 ───────────────────────────────────────────────────────────

describe('RFC-359 能力矩阵 —— SQLite 真实执行', () => {
  const cap = createSqliteCapabilities()
  function scratch(): DbClient {
    const db = createInMemoryDb()
    rawExec(
      db,
      sql.raw('create table cap_scratch(id integer primary key, name text unique, v integer)'),
    )
    return db
  }

  test('stable read uses the transaction writer reservation on SQLite', async () => {
    const db = scratch()
    await rawExec(db, sql`insert into cap_scratch(name, v) values ('stable', 7)`)
    await createSqliteDatabaseSession(db).transaction(async (tx) => {
      expect(
        await rawRows(
          tx,
          sql`select v from cap_scratch where name = 'stable' ${cap.stableReadLockClause()}`,
          { v: 'int' },
        ),
      ).toEqual([{ v: 7 }])
    })
  })

  test('isolation 与参数上限', () => {
    expect(cap.provider).toBe('sqlite')
    expect(cap.isolation).toBe('exclusive')
    expect(cap.maxBindParameters).toBe(32_766)
  })

  // RFC-359 W6-T25 —— batchInsertMax 的真实执行断言在
  // `tests/rfc359-t25-batch-insert.test.ts`（双引擎 harness，含跨批 / 回滚 / 对拍）。
  // 这里只钉「参数预算 ÷ 列数」与「行数甜点」的取小关系，避免两处各写一份推导。
  test('batchInsertMax 取「参数预算 ÷ 列数」与行数甜点的较小值', () => {
    expect(cap.batchInsertMax(7)).toBe(500)
    expect(cap.batchInsertMax(100)).toBe(Math.floor(32_766 / 100))
    expect(cap.batchInsertMax(40_000)).toBe(1)
    expect(() => cap.batchInsertMax(0)).toThrow('positive column count')
  })

  test('lockAggregateRoot 与 advisoryLock 是 no-op，claimLockClause 为空', async () => {
    const db = scratch()
    const session = createSqliteDatabaseSession(db)
    await session.transaction(async (tx) => {
      const { tasks } = tablesOf(tx)
      await cap.lockAggregateRoot(tx, tasks, tasks.id, 'nope')
      await cap.advisoryLock(tx, 'k')
      // RFC-370 v3：共享孪生在 SQLite 上同样是 no-op（BEGIN IMMEDIATE 已独占）。
      await cap.holdAggregateRoot(tx, tasks, tasks.id, 'nope')
      await cap.advisoryLockShared(tx, 'k')
    })
    expect(render(cap.claimLockClause())).toBe('')
  })

  test('NULL 排序：ASC 默认 NULL 最前、DESC 默认 NULL 最后（矩阵不加修饰即正确）', async () => {
    const db = scratch()
    for (const v of [2, null, 1]) await rawExec(db, sql`insert into cap_scratch(v) values (${v})`)
    const col = sql.raw('v')
    const asc = await rawRows<{ v: number | null }>(
      db,
      sql`select v from cap_scratch order by ${cap.ascNullsFirst(col)}`,
      { v: 'int' },
    )
    const desc = await rawRows<{ v: number | null }>(
      db,
      sql`select v from cap_scratch order by ${cap.descNullsLast(col)}`,
      { v: 'int' },
    )
    expect(asc.map((r) => r.v)).toEqual([null, 1, 2])
    expect(desc.map((r) => r.v)).toEqual([2, 1, null])
  })

  test('likeCaseInsensitive：ASCII 不敏感，且显式 ESCAPE 让 % _ \\ 按字面匹配', async () => {
    const db = scratch()
    for (const n of ['Hello World', 'C:\\build\\out', 'C:build', '100%']) {
      await rawExec(db, sql`insert into cap_scratch(name) values (${n})`)
    }
    const find = async (term: string): Promise<string[]> => {
      const { pattern, escape } = cap.likeEscape(term)
      return (
        await rawRows<{
          name: string
        }>(
          db,
          sql`select name from cap_scratch where ${cap.likeCaseInsensitive(sql.raw('name'), pattern, escape)}`,
        )
      ).map((r) => r.name)
    }
    expect(await find('hello')).toEqual(['Hello World'])
    expect(await find('C:\\build')).toEqual(['C:\\build\\out'])
    expect(await find('100%')).toEqual(['100%'])
  })

  test('indexHint 渲染 INDEXED BY；reclaimScrubbedStorage 真跑 secure_delete + checkpoint + VACUUM', async () => {
    const db = scratch()
    expect(render(cap.indexHint('idx_cap_scratch'))).toBe('INDEXED BY "idx_cap_scratch"')
    rawExec(db, sql.raw('create index idx_cap_scratch on cap_scratch(v)'))
    expect(
      await rawRows<{ v: number | null }>(
        db,
        sql`select v from cap_scratch ${cap.indexHint('idx_cap_scratch')} where v is null`,
        { v: 'int' },
      ),
    ).toEqual([])
    await cap.reclaimScrubbedStorage(db)
    expect(
      (
        await rawRows<{ secure_delete: number }>(db, sql`PRAGMA secure_delete`, {
          secure_delete: 'int',
        })
      )[0]?.secure_delete,
    ).toBe(1)
  })

  test('classifyError：结构化 code 单独就能判——不靠 message 正则兜底', () => {
    // 变异验证发现：去掉 SQLITE_CONSTRAINT_UNIQUE 判据后正则兜底照样接住，结构化分支等于没被测。
    // 这里喂一个只有 code、message 不含关键字的错误，锁住结构化路径本身。
    const structuredOnly = new Error('Failed to run the query', {
      cause: Object.assign(new Error('opaque'), { code: 'SQLITE_CONSTRAINT_UNIQUE' }),
    })
    expect(cap.classifyError(structuredOnly)).toBe('unique-violation')
    const busy = new Error('x', {
      cause: Object.assign(new Error('y'), { code: 'SQLITE_BUSY_SNAPSHOT' }),
    })
    expect(cap.classifyError(busy)).toBe('busy')
    const foreignKey = new Error('x', {
      cause: Object.assign(new Error('y'), { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }),
    })
    expect(cap.classifyError(foreignKey)).toBe('foreign-key-violation')
  })

  test('classifyError：真实 UNIQUE 冲突被分类为 unique-violation', async () => {
    const db = scratch()
    await rawExec(db, sql`insert into cap_scratch(name) values ('dup')`)
    let caught: unknown
    try {
      await rawExec(db, sql`insert into cap_scratch(name) values ('dup')`)
    } catch (error) {
      caught = error
    }
    expect(cap.classifyError(caught)).toBe('unique-violation')
    expect(cap.classifyError(new Error('anything else'))).toBe('other')
  })

  test('classifyError：真实外键冲突被分类为 foreign-key-violation', async () => {
    const db = scratch()
    await rawExec(
      db,
      sql.raw('create table cap_child(parent_id integer not null references cap_scratch(id))'),
    )
    let caught: unknown
    try {
      await rawExec(db, sql`insert into cap_child(parent_id) values (404)`)
    } catch (error) {
      caught = error
    }
    expect(cap.classifyError(caught)).toBe('foreign-key-violation')
  })

  test('readRowSync：驱动本身同步，直接给行 / 无行给 null；uniqueViolationTarget 给撞上的列', async () => {
    const db = scratch()
    await rawExec(db, sql`insert into cap_scratch(name, v) values ('row', 7)`)
    expect(cap.readRowSync(db, sql`select name, v from cap_scratch where name = ${'row'}`)).toEqual(
      { name: 'row', v: 7 },
    )
    expect(cap.readRowSync(db, sql`select name from cap_scratch where name = ${'none'}`)).toBeNull()
    let caught: unknown
    try {
      await rawExec(db, sql`insert into cap_scratch(name) values ('row')`)
    } catch (error) {
      caught = error
    }
    expect(cap.uniqueViolationTarget(caught)).toBe('cap_scratch.name')
    expect(cap.uniqueViolationTarget(new Error('anything else'))).toBeUndefined()
  })

  test('orderedRank：单组、分组、多键分组与空集都按最近秩 ⌈p·n⌉ 返回精确分位数', async () => {
    const db = scratch()
    const ranks = [
      { alias: 'p50', numerator: 1, denominator: 2 },
      { alias: 'p90', numerator: 9, denominator: 10 },
    ] as const
    // Empty set -> 0 rows for both ungrouped and grouped
    expect(
      await rawRows(
        db,
        cap.orderedRank({
          values: sql`select v from cap_scratch`,
          groupColumns: [],
          ranks,
        }),
      ),
    ).toEqual([])
    expect(
      await rawRows(
        db,
        cap.orderedRank({
          values: sql`select name as g, v from cap_scratch`,
          groupColumns: ['g'],
          ranks,
        }),
      ),
    ).toEqual([])

    const values = sql`
      select 'a' as g, 'x' as k, 10 as v
      union all select 'a', 'x', 20
      union all select 'a', 'x', 30
      union all select 'a', 'x', 40
      union all select 'a', 'x', 50
      union all select 'a', 'x', 60
      union all select 'a', 'x', 70
      union all select 'a', 'x', 80
      union all select 'a', 'x', 90
      union all select 'a', 'x', 100
      union all select 'a', 'x', null
      union all select 'b', 'y', 7
      union all select 'b', 'y', 7
      union all select 'b', 'y', 25
    `
    const grouped = (await rawRows(
      db,
      sql`select * from (${cap.orderedRank({ values, groupColumns: ['g'], ranks })}) t order by g`,
    )) as Record<string, unknown>[]
    expect(
      grouped.map((row) => ({
        g: String(row.g),
        n: Number(row.n),
        total: Number(row.total),
        p50: Number(row.p50),
        p90: Number(row.p90),
      })),
    ).toEqual([
      { g: 'a', n: 10, total: 550, p50: 50, p90: 90 },
      { g: 'b', n: 3, total: 39, p50: 7, p90: 25 },
    ])
    const keyed = (await rawRows(
      db,
      sql`select * from (${cap.orderedRank({ values, groupColumns: ['g', 'k'], ranks })}) t order by g, k`,
    )) as Record<string, unknown>[]
    expect(
      keyed.map((row) => ({
        g: String(row.g),
        k: String(row.k),
        n: Number(row.n),
        p50: Number(row.p50),
        p90: Number(row.p90),
      })),
    ).toEqual([
      { g: 'a', k: 'x', n: 10, p50: 50, p90: 90 },
      { g: 'b', k: 'y', n: 3, p50: 7, p90: 25 },
    ])
    const ungrouped = (await rawRows(
      db,
      cap.orderedRank({ values, groupColumns: [], ranks }),
    )) as Record<string, unknown>[]
    expect(
      ungrouped.map((row) => ({
        n: Number(row.n),
        total: Number(row.total),
        p50: Number(row.p50),
        p90: Number(row.p90),
      })),
    ).toEqual([{ n: 13, total: 589, p50: 40, p90: 90 }])
  })
})

// ─── PostgreSQL：真实执行 ─────────────────────────────────────────────────────
//
// 环境门控是**过渡形态**（RFC-359 design §11.1 明确它是反面教材）：无 URL 时 skip 而非 fail。
// 之所以此刻还这么写：CI 的普通 backend 分片今天没有真库，改成 fail 会直接推红主干；
// 真库 lane（ci.yml `test-backend-postgresql`）有一道 grep——本用例一旦 skip 即 lane 红，所以
// 「有库时必跑」是成立的。skip 计 1 次登记进 test-suite-policy 账本。W5-T19e 的
// `describeEachProvider` 落地后本文件迁入并删掉这段门控。
//
// 七个场景收成一个 test：账本只记 1 次 skip，且 lane 的 `(skip).*real PostgreSQL` 必跑判据
// 能覆盖到它（名字里带 real PostgreSQL）。

const PG_URL = process.env['RFC359_DATABASE_URL'] ?? process.env['RFC357_DATABASE_URL']
const PG_URL_ENV =
  process.env['RFC359_DATABASE_URL'] !== undefined ? 'RFC359_DATABASE_URL' : 'RFC357_DATABASE_URL'
const GENERATION_ID = 'dbg_rfc359_capabilities_01'
const realTest = PG_URL === undefined ? test.skip : test

describe('RFC-359 能力矩阵 —— PostgreSQL 真实执行', () => {
  const cap = createPostgresqlCapabilities()

  realTest(
    'every capability executes against real PostgreSQL',
    async () => {
      const runtime = createPostgresqlDatabaseRuntime({
        config: {
          provider: 'postgresql',
          urlEnv: PG_URL_ENV,
          poolMax: 4,
          connectTimeoutMs: 10_000,
          statementTimeoutMs: 60_000,
          idleTimeoutMs: 30_000,
        },
        generationId: GENERATION_ID,
      })
      const pool = runtime.providerPool()
      const raw = (q: string) => pool.unsafe(q)
      try {
        // 与 rfc357-postgresql-page 同一套姿势：清干净、按基线迁移，然后**自己登记一个活跃生成代**——
        // 客户端的业务写围栏按 runtime.generationId 核对 database_generations，迁移器不替测试登记它。
        await raw('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await raw('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        await createPostgresqlTestDatabase(runtime)
        // 进程级 provider 投影必须还原：一个 bun 进程跑多个文件，留着会渗进后面的文件（本仓有前科）。
        await raw('drop table if exists public.cap_child')
        await raw('drop table if exists public.cap_scratch')
        await raw(
          'create table public.cap_scratch(id serial primary key, name text unique, v bigint)',
        )
        const db = createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding })
        const session = createPostgresqlDatabaseSession(db)

        await rawExec(db, sql`insert into cap_scratch(name, v) values ('stable', 7)`)
        await session.transaction(async (tx) => {
          expect(
            await rawRows(
              tx,
              sql`select v from cap_scratch where name = 'stable' ${cap.stableReadLockClause()}`,
              { v: 'int' },
            ),
          ).toEqual([{ v: 7 }])
        })
        await rawExec(db, sql`delete from cap_scratch`)

        // ① 静态形态
        expect(cap.provider).toBe('postgresql')
        expect(cap.isolation).toBe('read-committed')
        expect(cap.maxBindParameters).toBe(65_535)
        // RFC-359 W6-T25 —— 与 SQLite 侧同一条关系；真实执行断言在 rfc359-t25-batch-insert。
        expect(cap.batchInsertMax(7)).toBe(500)
        expect(cap.batchInsertMax(200)).toBe(Math.floor(65_535 / 200))
        expect(cap.batchInsertMax(80_000)).toBe(1)
        expect(() => cap.batchInsertMax(0)).toThrow('positive column count')

        // ② 行锁与 advisory lock 真的执行
        await session.transaction(async (tx) => {
          await rawExec(tx, sql`insert into cap_scratch(name, v) values ('row', 1)`)
          await cap.advisoryLock(tx, 'rfc359-cap')
          await rawExec(tx, sql`select 1 from cap_scratch where name = 'row' for update`)
        })

        // ③ SKIP LOCKED 真的跳过被另一事务锁住的行
        await rawExec(db, sql`insert into cap_scratch(name, v) values ('a', 2), ('b', 3)`)
        let release!: () => void
        const held = new Promise<void>((r) => (release = r))
        const holder = session.transaction(async (tx) => {
          await rawExec(tx, sql`select 1 from cap_scratch where name = 'a' for update`)
          await held
        })
        await new Promise((r) => setTimeout(r, 30))
        const claimed = await session.transaction(async (tx) => {
          const rows = await rawRows<{ name: string }>(
            tx,
            sql`select name from cap_scratch where name in ('a','b') order by v ${cap.claimLockClause()} limit 1`,
          )
          return rows.map((r) => r.name)
        })
        release()
        await holder
        expect(claimed).toEqual(['b'])

        // ④ NULL 排序：矩阵把 PG 默认（NULL 最大）改回 SQLite 语义
        await rawExec(db, sql`delete from cap_scratch`)
        await rawExec(db, sql`insert into cap_scratch(v) values (2), (null), (1)`)
        const col = sql.raw('v')
        const asc = await rawRows<{ v: number | null }>(
          db,
          sql`select v from cap_scratch order by ${cap.ascNullsFirst(col)}`,
          { v: 'int' },
        )
        const desc = await rawRows<{ v: number | null }>(
          db,
          sql`select v from cap_scratch order by ${cap.descNullsLast(col)}`,
          { v: 'int' },
        )
        expect(asc.map((r) => r.v)).toEqual([null, 1, 2])
        expect(desc.map((r) => r.v)).toEqual([2, 1, null])

        // ⑤ ilike + 显式 ESCAPE，与 SQLite 侧同一组输入同一组答案
        await rawExec(db, sql`delete from cap_scratch`)
        for (const n of ['Hello World', 'C:\\build\\out', 'C:build', '100%']) {
          await rawExec(db, sql`insert into cap_scratch(name) values (${n})`)
        }
        const find = async (term: string): Promise<string[]> => {
          const { pattern, escape } = cap.likeEscape(term)
          const rows = await rawRows<{ name: string }>(
            db,
            sql`select name from cap_scratch where ${cap.likeCaseInsensitive(sql.raw('name'), pattern, escape)}`,
          )
          return rows.map((r) => r.name)
        }
        expect(await find('hello')).toEqual(['Hello World'])
        expect(await find('C:\\build')).toEqual(['C:\\build\\out'])
        expect(await find('100%')).toEqual(['100%'])

        // ⑥ 真实 23505 被识别——SQLSTATE 在 errno 不在 code（F-I-13 的形态）
        await rawExec(db, sql`insert into cap_scratch(name) values ('dup')`)
        let caught: unknown
        try {
          await rawExec(db, sql`insert into cap_scratch(name) values ('dup')`)
        } catch (error) {
          caught = error
        }
        expect(cap.classifyError(caught)).toBe('unique-violation')
        // ⑩ 唯一冲突的目标是约束名；同步读在网络驱动上不可用（undefined，调用方退回缓存）
        expect(cap.uniqueViolationTarget(caught)).toBe('cap_scratch_name_key')
        expect(cap.uniqueViolationTarget(new Error('anything else'))).toBeUndefined()
        expect(cap.readRowSync(db, sql`select 1 as one`)).toBeUndefined()

        // ⑫ RFC-731：真实 23503（引用的行不存在）自成一类，不落进 other
        await raw(
          'create table public.cap_child(parent_name text not null references public.cap_scratch(name))',
        )
        let orphan: unknown
        try {
          await rawExec(db, sql`insert into cap_child(parent_name) values ('absent')`)
        } catch (error) {
          orphan = error
        }
        expect(cap.classifyError(orphan)).toBe('foreign-key-violation')
        await raw('drop table public.cap_child')

        // ⑧ serializable()：两个并发事务对同一行读—改—写，SERIALIZABLE 下必有一方 40001；
        //    重试后两次自增都落地。这条证明 opt-in 的重试路径真的在真库上工作。
        await rawExec(db, sql`delete from cap_scratch`)
        await rawExec(db, sql`insert into cap_scratch(name, v) values ('counter', 0)`)
        const bump = () =>
          session.serializable(async (tx) => {
            const [row] = await rawRows<{ v: number | null }>(
              tx,
              sql`select v from cap_scratch where name = 'counter'`,
              { v: 'int' },
            )
            const next = row!.v! + 1
            await new Promise((r) => setTimeout(r, 15)) // 让两笔交叠
            await rawExec(tx, sql`update cap_scratch set v = ${next} where name = 'counter'`)
          })
        await Promise.all([bump(), bump()])
        const [after] = await rawRows<{ v: number | null }>(
          db,
          sql`select v from cap_scratch where name = 'counter'`,
          { v: 'int' },
        )
        expect(after!.v).toBe(2)

        // ⑨ 索引提示在 PG 上为空（planner 自己选）；擦除后的存储回收是 no-op（autovacuum 负责）
        expect(render(cap.indexHint('idx_cap_scratch'))).toBe('')
        await cap.reclaimScrubbedStorage(db)

        // ⑦ bigint 经驱动回来是字符串，raw codec 归一成 number
        await rawExec(db, sql`delete from cap_scratch`)
        await rawExec(db, sql`insert into cap_scratch(v) values (1788278410000)`)
        const [row] = await rawRows<{ v: number | null }>(db, sql`select v from cap_scratch`, {
          v: 'int',
        })
        expect(typeof row!.v).toBe('number')
        expect(row!.v!).toBe(1788278410000)

        const { hostedExecutionControl } = tablesOf(db)
        // ⑪ RFC-370 v3 —— holdAggregateRoot（FOR KEY SHARE）与 advisoryLockShared：
        //    持有者之间互不等待；原地改非键列（续租）不等持有者；FOR UPDATE（转移）
        //    与排他 advisory lock 都要等全部持有者提交。
        await insertOne(db, hostedExecutionControl, {
          id: 'global',
          epoch: 1,
          owner: 'holder',
          phase: 'active',
          leaseId: 'lease',
          expiresAt: 1,
          updatedAt: 1,
        })
        const root = [hostedExecutionControl, hostedExecutionControl.id, 'global'] as const
        const waitingAfter = async (operation: Promise<unknown>, ms = 300) =>
          await Promise.race([
            operation.then(() => 'done' as const),
            new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), ms)),
          ])
        let releaseKeyHolder!: () => void
        const keyHolderReleased = new Promise<void>((resolve) => (releaseKeyHolder = resolve))
        let keyHolderReady!: () => void
        const keyHolderHolding = new Promise<void>((resolve) => (keyHolderReady = resolve))
        const keyHolder = session.transaction(async (tx) => {
          await cap.advisoryLockShared(tx, 'rfc370-cap-window')
          await cap.holdAggregateRoot(tx, ...root)
          keyHolderReady()
          await keyHolderReleased
        })
        await keyHolderHolding
        try {
          const secondHolder = session.transaction(async (tx) => {
            await cap.advisoryLockShared(tx, 'rfc370-cap-window')
            await cap.holdAggregateRoot(tx, ...root)
          })
          expect(await waitingAfter(secondHolder)).toBe('done')
          const inPlace = session.transaction(async (tx) => {
            const { hostedExecutionControl } = tablesOf(tx)
            await tx
              .update(hostedExecutionControl)
              .set({ expiresAt: 2 })
              .where(eq(hostedExecutionControl.id, 'global'))
          })
          expect(await waitingAfter(inPlace)).toBe('done')
          const exclusive = session.transaction(async (tx) => {
            await cap.advisoryLock(tx, 'rfc370-cap-window')
          })
          const transition = session.transaction(async (tx) => {
            await cap.lockAggregateRoot(tx, ...root)
          })
          expect(await waitingAfter(exclusive)).toBe('waiting')
          expect(await waitingAfter(transition)).toBe('waiting')
          releaseKeyHolder()
          await keyHolder
          await Promise.all([exclusive, transition])
        } finally {
          releaseKeyHolder()
          await keyHolder
        }
        let releaseStable!: () => void
        let stableReady!: () => void
        const stableReleased = new Promise<void>((resolve) => {
          releaseStable = resolve
        })
        const stableHolding = new Promise<void>((resolve) => {
          stableReady = resolve
        })
        const stable = session.transaction(async (tx) => {
          await rawRows(tx, sql`select v from cap_scratch ${cap.stableReadLockClause()}`, {
            v: 'int',
          })
          stableReady()
          await stableReleased
        })
        await stableHolding
        const update = session.transaction(async (tx) => {
          await rawExec(tx, sql`update cap_scratch set v = 9`)
        })
        try {
          expect(await waitingAfter(update)).toBe('waiting')
        } finally {
          releaseStable()
          await stable
          await update
        }

        // RFC-633 T2: orderedRank via percentile_disc(ARRAY[...]) WITHIN GROUP (ORDER BY v)
        const ranks = [
          { alias: 'p50', numerator: 1, denominator: 2 },
          { alias: 'p90', numerator: 9, denominator: 10 },
        ] as const
        expect(
          await rawRows(
            db,
            cap.orderedRank({
              values: sql`select v from cap_scratch where 1 = 0`,
              groupColumns: [],
              ranks,
            }),
          ),
        ).toEqual([])
        const rankValues = sql`
          select 'a'::text as g, 'x'::text as k, 10::bigint as v
          union all select 'a'::text, 'x'::text, 20::bigint
          union all select 'a'::text, 'x'::text, 30::bigint
          union all select 'a'::text, 'x'::text, 40::bigint
          union all select 'a'::text, 'x'::text, 50::bigint
          union all select 'a'::text, 'x'::text, 60::bigint
          union all select 'a'::text, 'x'::text, 70::bigint
          union all select 'a'::text, 'x'::text, 80::bigint
          union all select 'a'::text, 'x'::text, 90::bigint
          union all select 'a'::text, 'x'::text, 100::bigint
          union all select 'a'::text, 'x'::text, null::bigint
          union all select 'b'::text, 'y'::text, 7::bigint
          union all select 'b'::text, 'y'::text, 7::bigint
          union all select 'b'::text, 'y'::text, 25::bigint
        `
        const pgGrouped = (await rawRows(
          db,
          sql`select * from (${cap.orderedRank({ values: rankValues, groupColumns: ['g'], ranks })}) t order by g`,
        )) as Record<string, unknown>[]
        expect(
          pgGrouped.map((row) => ({
            g: String(row.g),
            n: Number(row.n),
            total: Number(row.total),
            p50: Number(row.p50),
            p90: Number(row.p90),
          })),
        ).toEqual([
          { g: 'a', n: 10, total: 550, p50: 50, p90: 90 },
          { g: 'b', n: 3, total: 39, p50: 7, p90: 25 },
        ])
        const pgKeyed = (await rawRows(
          db,
          sql`select * from (${cap.orderedRank({ values: rankValues, groupColumns: ['g', 'k'], ranks })}) t order by g, k`,
        )) as Record<string, unknown>[]
        expect(
          pgKeyed.map((row) => ({
            g: String(row.g),
            k: String(row.k),
            n: Number(row.n),
            p50: Number(row.p50),
            p90: Number(row.p90),
          })),
        ).toEqual([
          { g: 'a', k: 'x', n: 10, p50: 50, p90: 90 },
          { g: 'b', k: 'y', n: 3, p50: 7, p90: 25 },
        ])
        const pgUngrouped = (await rawRows(
          db,
          cap.orderedRank({ values: rankValues, groupColumns: [], ranks }),
        )) as Record<string, unknown>[]
        expect(
          pgUngrouped.map((row) => ({
            n: Number(row.n),
            total: Number(row.total),
            p50: Number(row.p50),
            p90: Number(row.p90),
          })),
        ).toEqual([{ n: 13, total: 589, p50: 40, p90: 90 }])
      } finally {
        try {
          await raw('drop table if exists public.cap_scratch')
        } catch {
          // 清理失败不掩盖测试本身的结果
        }
        await runtime.close()
      }
    },
    60_000,
  )
})
