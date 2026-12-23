// RFC-359 W2-T10 —— 统一事务原语的原子性对拍（AC-3）。
//
// 这条测试锁的是本 RFC 的技术前提：**一个事务体可以同时跑在两个 provider 上**。
// 216 份成对适配器的唯一技术成因是「bun:sqlite 的同步事务包装器 vs PostgreSQL 的异步事务」；
// 若下面「前提」那一组变绿（即包装器忽然有原子性了），说明 bun:sqlite 行为变了，
// 先确认再改判据，不要直接删这组断言。
//
// PostgreSQL 侧的同一组断言由真库 lane 承担（W5-T21），本文件只跑 SQLite——
// 因为需要被证明「从不可能变为可能」的正是 SQLite 这一侧。

import { AsyncLocalStorage } from 'node:async_hooks'
import { rawExec, rawRows } from '@/platform/persistence/queryHelpers'
import { describe, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { CrossContextTransactionError } from '@/platform/persistence/sqlite/transactionScope'
import { dbTxSync } from '@/platform/persistence/sqlite/txSync'
import {
  createSqliteDatabaseSession,
  databaseTransactionIsActive,
  queueAfterCommit,
} from '@/platform/persistence/databaseTransaction'
import { recordedFailure } from '@/platform/persistence/queryErrorCause'
import { acquireWriterLease, WriterLeaseTimeoutError } from '@/platform/persistence/writerLease'
import { withScopedLogger } from './helpers/scopedLogger'

function scratchDb(): DbClient {
  const db = createInMemoryDb()
  rawExec(db, sql.raw('create table rfc359_scratch(id integer primary key, v text)'))
  return db
}

const values = (db: DbClient): string[] =>
  rawRows<{ v: string }>(db, sql.raw('select v from rfc359_scratch order by id')).map(
    (row) => row.v,
  )

const insert = (db: DbClient, v: string): void => {
  rawExec(db, sql.raw(`insert into rfc359_scratch(v) values ('${v}')`))
}

describe('RFC-359 —— 统一事务原语（SQLite）', () => {
  test('前提：bun:sqlite 的同步包装器 + async 回调确实零原子性', async () => {
    const db = scratchDb()
    // drizzle 的 `transaction(fn)` 直接执行并返回 Promise（不同于裸 bun:sqlite 返回可调用体）。
    await expect(
      db.transaction(async () => {
        insert(db, 'A1')
        await Promise.resolve()
        insert(db, 'A2')
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(
      values(db),
      'bun:sqlite 的包装器忽然有原子性了 ⇒ 本 RFC 的技术前提变了，先确认再改判据',
    ).toEqual(['A1', 'A2'])
  })

  test('体内抛错 ⇒ 整笔回滚，且跨真实事件循环 tick 仍然成立', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    await expect(
      session.transaction(async () => {
        insert(db, 'B1')
        await new Promise((resolve) => setTimeout(resolve, 3))
        insert(db, 'B2')
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(values(db)).toEqual([])
  })

  test('正常返回 ⇒ 提交；体内自读看得见未提交的自身写入', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    const seenInside = await session.transaction(async () => {
      insert(db, 'C1')
      await new Promise((resolve) => setTimeout(resolve, 3))
      insert(db, 'C2')
      return values(db)
    })
    expect(seenInside).toEqual(['C1', 'C2'])
    expect(values(db)).toEqual(['C1', 'C2'])
  })

  test('单写者租约：并发事务不交错', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    const one = session.transaction(async () => {
      insert(db, 'D1a')
      await new Promise((resolve) => setTimeout(resolve, 8))
      insert(db, 'D1b')
    })
    const two = session.transaction(async () => {
      insert(db, 'D2a')
      await new Promise((resolve) => setTimeout(resolve, 1))
      insert(db, 'D2b')
    })
    await Promise.all([one, two])
    // 交错的话会出现 D1a,D2a,… 的形状；串行化保证每笔的两条相邻。
    expect(values(db)).toEqual(['D1a', 'D1b', 'D2a', 'D2b'])
  })

  // 显式超时：重入检出一旦回归，内层会等外层持有的写者租约 ⇒ 死锁。没有超时的话 CI 上
  // 表现为整个分片挂住而不是一条可归因的红（2026-09-04 变异验证实测到这个形态）。
  test('重入：嵌套调用复用外层事务，不死锁、不双开、随外层一起回滚', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    await expect(
      session.transaction(async () => {
        insert(db, 'E1')
        await session.transaction(async () => {
          insert(db, 'E2')
        })
        throw new Error('outer boom')
      }),
    ).rejects.toThrow('outer boom')
    expect(values(db), '内层写入必须随外层一起回滚——它们本就是同一笔事务').toEqual([])
  }, 5_000)

  test('重入的正向：内外都提交后一起可见', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    await session.transaction(async () => {
      insert(db, 'F1')
      await session.transaction(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2))
        insert(db, 'F2')
      })
    })
    expect(values(db)).toEqual(['F1', 'F2'])
  }, 5_000)
})

describe('RFC-359 —— 写者租约的有界等待', () => {
  test('等不到租约时抛可诊断的错误，而不是无界挂住', async () => {
    const client = {}
    const held = await acquireWriterLease(client)
    await expect(acquireWriterLease(client, 20)).rejects.toBeInstanceOf(WriterLeaseTimeoutError)
    held()
  })

  test('超时的等待者会放行链条，不把一处故障放大成全进程停摆', async () => {
    const client = {}
    const held = await acquireWriterLease(client)
    await expect(acquireWriterLease(client, 20)).rejects.toThrow(WriterLeaseTimeoutError)
    // 持有者正常释放后，后来的等待者必须仍能取到——超时者已把自己从链上放行。
    held()
    const next = await acquireWriterLease(client, 1_000)
    expect(typeof next).toBe('function')
    next()
  })

  test('release 幂等：重复调用不会把链条提前放行', async () => {
    const client = {}
    const first = await acquireWriterLease(client)
    first()
    first()
    const second = await acquireWriterLease(client, 1_000)
    second()
    expect(true).toBe(true)
  })
})

// 过渡期里 `dbTxSync` 与统一原语跑在同一条连接上。这一组锁的是它们的共存语义——
// 尤其是那个**静默**的危险形态：旁观者的写入被卷进别人开着的事务并随它回滚。
describe('RFC-359 —— 与 dbTxSync 的共存', () => {
  test('同一上下文里嵌套 dbTxSync 合法，且随外层一起回滚', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    await expect(
      session.transaction(async () => {
        insert(db, 'G1')
        await new Promise((resolve) => setTimeout(resolve, 2))
        dbTxSync(db, (tx) => {
          rawExec(tx, sql.raw("insert into rfc359_scratch(v) values ('G2')"))
          return 1
        })
        throw new Error('outer boom')
      }),
    ).rejects.toThrow('outer boom')
    expect(values(db), 'bun:sqlite 对已开事务走 SAVEPOINT——内层必须随外层一起回滚').toEqual([])
  })

  test('跨上下文的旁观者写入被拦下，而不是被静默卷入并回滚', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    let bystander: unknown = null
    const outer = session.transaction(async () => {
      insert(db, 'H1')
      await new Promise((resolve) => setTimeout(resolve, 30))
      throw new Error('outer boom')
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    try {
      // 另一个 async 上下文：它不知道有事务开着，也不持有租约。
      dbTxSync(db, (tx) => {
        rawExec(tx, sql.raw("insert into rfc359_scratch(v) values ('H2')"))
        return 1
      })
    } catch (error) {
      bystander = error
    }
    await expect(outer).rejects.toThrow('outer boom')
    expect(
      bystander,
      '旁观者必须拿到明确错误。放它过去的话它会落进别人的事务并随之回滚——不报错、行消失',
    ).toBeInstanceOf(CrossContextTransactionError)
    expect(values(db)).toEqual([])
  })

  test('事务结束后旁观者恢复正常', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    await session.transaction(async () => {
      insert(db, 'I1')
    })
    dbTxSync(db, (tx) => {
      rawExec(tx, sql.raw("insert into rfc359_scratch(v) values ('I2')"))
      return 1
    })
    expect(values(db)).toEqual(['I1', 'I2'])
  })
})

// RFC-359 W2-T11d —— 旁观者隔离（2026-09-05 CI 实撞：6efee254f 全分片红）。
//
// 撞上的形态：driver 释放序列里 `registry.release` 唤醒了取消路径 / webhook 终态控制，
// 它们的续体和紧接着开的统一事务的续体排在**同一条微任务队列**里交错，旁观者的 `dbTxSync`
// 撞上开着的显式事务 → CrossContextTransactionError（RFC-268 取消 500、RFC-303 终态控制
// 落成 retryable）。修法：事务在新的事件循环任务里开始；只 await 数据库操作的事务体从此
// 不可能被任何别的上下文插进来。这组用例把「唤醒 + 立刻开事务」的形态复现出来锁住。
describe('RFC-359 W2-T11d —— 旁观者隔离：事务在新的事件循环任务里开始', () => {
  test('被同一轮唤醒的同步写者先跑完，再开事务：两边都落库、无人报错', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    let wake!: () => void
    const woken = new Promise<void>((resolve) => {
      wake = resolve
    })
    // 旁观者：等着被唤醒，然后立刻做一笔同步写事务——修复前它会在事务体第一个 await 处插进来。
    const bystander = woken.then(() =>
      dbTxSync(db, (tx) => {
        rawExec(tx, sql.raw("insert into rfc359_scratch(v) values ('bystander')"))
        return 1
      }),
    )
    // 本上下文：唤醒旁观者后**同一个宏任务里**开事务，事务体只 await 数据库操作。
    wake()
    await session.transaction(async (tx) => {
      insert(db, 'T1')
      await tx.select({ n: sql<number>`count(*)` }).from(sql.raw('rfc359_scratch'))
      insert(db, 'T2')
    })
    await expect(bystander).resolves.toBe(1)
    // 旁观者先跑（它在事务开始前的那轮微任务里），事务体随后在干净的任务里整体执行。
    expect(values(db)).toEqual(['bystander', 'T1', 'T2'])
  })

  test('只 await 数据库操作的事务体：BEGIN 到 COMMIT 之间没有别的上下文能跑', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    const observed: string[] = []
    let inside = false
    // 一个持续排队的微任务链：若事务体的微任务与它交错，它会观测到 inside=true。
    let spins = 0
    const spinner = (async () => {
      while (spins < 200) {
        await Promise.resolve()
        spins += 1
        if (inside) observed.push('interleaved')
      }
    })()
    await session.transaction(async (tx) => {
      inside = true
      for (let i = 0; i < 5; i++) {
        await tx.select({ n: sql<number>`count(*)` }).from(sql.raw('rfc359_scratch'))
      }
      insert(db, 'Z')
      inside = false
    })
    await spinner
    expect(
      observed,
      '事务体的微任务链与别的上下文交错了——旁观者隔离失效（事务不再在新的宏任务里开始？）',
    ).toEqual([])
    expect(values(db)).toEqual(['Z'])
  })

  test('事务体 await 了非数据库操作（跨宏任务）：旁观者的裸语句也被拦下，且事务记 error 日志', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    const lines: string[] = []
    await withScopedLogger(
      async (scopedLogger) => {
        scopedLogger.setStdoutWriter((line) => {
          lines.push(line)
        })
        let bystander: unknown = null
        const outer = session.transaction(async () => {
          insert(db, 'Y1')
          // 违反约定：await 一个真正的事件循环 tick。隔离随之失效，旁观者会跑进来。
          await new Promise((resolve) => setTimeout(resolve, 20))
          insert(db, 'Y2')
        })
        await new Promise((resolve) => setTimeout(resolve, 5))
        try {
          // 不是 dbTxSync，是一条裸语句——同样会落进别人开着的事务，同样必须被拦。
          insert(db, 'bystander')
        } catch (error) {
          bystander = error
        }
        await outer
        // drizzle 把语句层的错误包成 DrizzleError，守卫错误在 cause 上。
        const cause = (bystander as { cause?: unknown }).cause
        expect(cause).toBeInstanceOf(CrossContextTransactionError)
        expect((cause as Error).message).toContain('a statement was executed')
        expect(values(db)).toEqual(['Y1', 'Y2'])
        expect(
          lines.some((line) =>
            line.includes('explicit SQLite transaction yielded to the event loop'),
          ),
          '跨宏任务的事务体必须留下一条带调用栈的 error 日志，否则违规不可归因',
        ).toBe(true)
      },
      { reset: true },
    )
  })

  test('只 await 数据库操作的事务体不记 yield 日志', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    const lines: string[] = []
    await withScopedLogger(
      async (scopedLogger) => {
        scopedLogger.setStdoutWriter((line) => {
          lines.push(line)
        })
        await session.transaction(async (tx) => {
          insert(db, 'Q1')
          await tx.select({ n: sql<number>`count(*)` }).from(sql.raw('rfc359_scratch'))
          insert(db, 'Q2')
        })
        // 检出用的 immediate 在下一轮事件循环才跑；等它过去再断言。
        await new Promise((resolve) => setImmediate(resolve))
        expect(lines.filter((line) => line.includes('yielded to the event loop'))).toEqual([])
        expect(values(db)).toEqual(['Q1', 'Q2'])
      },
      { reset: true },
    )
  })
})

describe('RFC-359 —— serializable() opt-in（SQLite 侧等于 transaction）', () => {
  test('抛错回滚、正常提交、重入复用，与 transaction 同一语义', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    await expect(
      session.serializable(async () => {
        insert(db, 'S1')
        await new Promise((resolve) => setTimeout(resolve, 2))
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(values(db)).toEqual([])
    await session.serializable(async () => {
      insert(db, 'S2')
      await session.transaction(async () => {
        insert(db, 'S3')
      })
    })
    expect(values(db)).toEqual(['S2', 'S3'])
  })
})

describe('RFC-359 W4-B1 —— 写事务的跨进程写锁重试（整笔重跑，沿用 RFC-111 PR-D 判据）', () => {
  function sqliteError(code: string): Error {
    const error = new Error('database is locked') as Error & { code: string }
    error.name = 'SQLiteError'
    error.code = code
    return error
  }

  function beginFailingDb(db: DbClient, failures: readonly string[]) {
    const pending = [...failures]
    let beginAttempts = 0
    const proxied = new Proxy(db, {
      get(target, property) {
        if (property === 'run') {
          return (...args: Parameters<DbClient['run']>) => {
            if (JSON.stringify(args[0]).includes('BEGIN IMMEDIATE')) {
              beginAttempts += 1
              const code = pending.shift()
              if (code !== undefined) throw sqliteError(code)
            }
            return rawExec(target, ...args)
          }
        }
        const value = Reflect.get(target, property, target) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as DbClient
    return { proxied, attempts: () => beginAttempts }
  }

  test('第一次 BEGIN 撞 SQLITE_BUSY：重试后事务照常提交', async () => {
    const db = scratchDb()
    const { proxied, attempts } = beginFailingDb(db, ['SQLITE_BUSY'])
    const session = createSqliteDatabaseSession(proxied)
    await session.transaction(async () => {
      insert(db, 'retried')
    })
    expect(attempts()).toBe(2)
    expect(values(db)).toEqual(['retried'])
  })

  test('扩展码（SQLITE_BUSY_SNAPSHOT）同样重试；非并发码（SQLITE_CONSTRAINT）不重试直接抛', async () => {
    const db = scratchDb()
    const snapshot = beginFailingDb(db, ['SQLITE_BUSY_SNAPSHOT'])
    await createSqliteDatabaseSession(snapshot.proxied).transaction(async () => undefined)
    expect(snapshot.attempts()).toBe(2)

    const constraint = beginFailingDb(db, ['SQLITE_CONSTRAINT'])
    await expect(
      createSqliteDatabaseSession(constraint.proxied).transaction(async () => undefined),
    ).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT' })
    expect(constraint.attempts()).toBe(1)
  })

  test('体内语句撞 BUSY：整笔回滚后重跑，最终只提交一次', async () => {
    const db = scratchDb()
    let bodyRuns = 0
    let failNextInsert = true
    const session = createSqliteDatabaseSession(db)
    await session.transaction(async () => {
      bodyRuns += 1
      insert(db, `attempt-${bodyRuns}`)
      if (failNextInsert) {
        failNextInsert = false
        throw sqliteError('SQLITE_BUSY')
      }
    })
    expect(bodyRuns).toBe(2)
    // 第一笔已回滚：只剩第二笔的行。
    expect(values(db)).toEqual(['attempt-2'])
  })

  test('连续三次 BUSY：放弃并抛出最后一次的错误，租约随之释放', async () => {
    const db = scratchDb()
    const { proxied, attempts } = beginFailingDb(db, ['SQLITE_BUSY', 'SQLITE_BUSY', 'SQLITE_BUSY'])
    const session = createSqliteDatabaseSession(proxied)
    await expect(session.transaction(async () => undefined)).rejects.toMatchObject({
      code: 'SQLITE_BUSY',
    })
    expect(attempts()).toBe(3)
    // 租约已释放：后续事务不被上一次的失败挡住。
    await session.transaction(async () => {
      insert(db, 'after-giving-up')
    })
    expect(values(db)).toEqual(['after-giving-up'])
  })
})

// 事务已经不在了还去 ROLLBACK，抛出的就成了「cannot rollback - no transaction is active」：库写满时，调用方、日志与死信
// 都看不到真正的原因。反过来，没提交成的 COMMIT 会把事务留在唯一的写连接上，之后每一次写都失败，直到守护进程重启。
describe('RFC-294 AC-17 —— 失败留下真正的原因，不留下开着的事务（2026-12-22）', () => {
  const run = (db: DbClient, text: string) =>
    createSqliteDatabaseSession(db).transaction(async () => {
      rawExec(db, sql.raw(text))
    })

  test.each([
    [
      '库写满',
      // 模板库有空闲页，先收掉再封顶。写法要紧：又写多行、又可能自己失败的语句只撤自己，事务还开着；单行的写才整笔回滚。
      `vacuum; pragma max_page_count = 1`,
      'insert into rfc359_scratch(v) values (hex(randomblob(500000)))',
      { code: 'SQLITE_FULL', message: 'database or disk is full' },
    ],
    [
      '触发器自己回滚',
      `create trigger t before insert on rfc359_scratch begin select raise(rollback, 'refused'); end`,
      `insert into rfc359_scratch(v) values ('x')`,
      { code: 'SQLITE_CONSTRAINT_TRIGGER', message: 'refused' },
    ],
  ])('%s：SQLite 已自己回滚，原因照样抛出', async (_name, prepare, statement, reason) => {
    const db = scratchDb()
    db.$client.exec(prepare)
    const failure = await run(db, statement).catch((error: unknown) => error)
    expect(recordedFailure(failure, 'write-failed')).toEqual(reason)
    expect(values(db)).toEqual([])
  })

  test('COMMIT 没成：原因抛出，事务收掉，下一次写照常', async () => {
    const db = scratchDb()
    db.$client.exec(
      'create table child(p integer references rfc359_scratch(id) deferrable initially deferred)',
    )
    const failure = await run(db, 'insert into child values (7)').catch((error: unknown) => error)
    expect(recordedFailure(failure, 'write-failed')).toEqual({
      code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
      message: 'FOREIGN KEY constraint failed',
    })
    expect(db.$client.inTransaction).toBe(false)
    await run(db, `insert into rfc359_scratch(v) values ('next')`)
    expect(values(db)).toEqual(['next'])
  })
})

// 2026-12-04 maintenance-soak-nightly 47340322433 回归防护：
// 原实现每笔并发 SQLite 写事务在持有 writerLease 期间各自 `await setImmediate`，100 并发下
// 20 个写者排队叠加成 N 轮完整事件循环延迟（PUT /api/tasks/:id/members max 1100.6ms >= 1000ms，
// 尽管事件循环最大间隔仅 192.6ms、最慢 SQL 仅 116.2ms）。同客户端短事务改为共享一次干净宏任务
// 批量排空（有界预算），同时保留旁观者隔离、外部 writerLease 互斥、caller ALS 与 after-commit 语义。
describe('SQLite 写事务批量排空（maintenance-soak-nightly 47340322433 回归防护）', () => {
  test('多笔并发短事务共享干净宏任务排空：顺序执行、不按笔数线性累加事件循环轮次、旁观者仍先跑完', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    let wakeBystander!: () => void
    const bystanderGate = new Promise<void>((resolve) => {
      wakeBystander = resolve
    })
    const bystander = bystanderGate.then(() =>
      dbTxSync(db, (tx) => {
        rawExec(tx, sql.raw("insert into rfc359_scratch(v) values ('bystander-before-batch')"))
        return 1
      }),
    )

    let immediateTicks = 0
    let done = false
    const tick = (): void => {
      if (done) return
      immediateTicks += 1
      setImmediate(tick)
    }
    setImmediate(tick)

    wakeBystander()
    const count = 20
    const results = await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        session.transaction(async (tx) => {
          await tx.select({ n: sql<number>`count(*)` }).from(sql.raw('rfc359_scratch'))
          insert(db, `batch-${idx}`)
          return idx
        }),
      ),
    )
    done = true
    await expect(bystander).resolves.toBe(1)
    expect(results).toEqual(Array.from({ length: count }, (_, idx) => idx))
    expect(values(db)).toEqual([
      'bystander-before-batch',
      ...Array.from({ length: count }, (_, idx) => `batch-${idx}`),
    ])
    // 20 笔短事务（<8ms）必须在远少于 20 轮的事件循环内完成（旧实现至少 20 轮）。
    expect(immediateTicks).toBeLessThan(6)
  })

  test('批内保留调用方 AsyncLocalStorage、after-commit 顺序、外部 writerLease 阻塞与异常隔离', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    const als = new AsyncLocalStorage<string>()
    const observed: string[] = []

    // 外部直接持有 writerLease 时，批量排空必须等待释放后才进入。
    const releaseExternal = await acquireWriterLease(db)
    let firstEntered = false
    const first = als.run('ctx-1', () =>
      session.transaction(async (tx) => {
        firstEntered = true
        observed.push(`body-1:${als.getStore()}`)
        insert(db, 'K1')
        queueAfterCommit(tx, () => {
          observed.push(`after-1:${als.getStore()}:active=${databaseTransactionIsActive(tx)}`)
        })
        return 'r1'
      }),
    )
    const failing = als.run('ctx-2', () =>
      session.transaction(async (tx) => {
        insert(db, 'K2-rolled-back')
        queueAfterCommit(tx, () => {
          observed.push('after-2-must-not-run')
        })
        throw new Error('tx-2-boom')
      }),
    )
    const third = als.run('ctx-3', () =>
      session.transaction(async (tx) => {
        observed.push(`body-3:${als.getStore()}`)
        insert(db, 'K3')
        queueAfterCommit(tx, () => {
          observed.push(`after-3:${als.getStore()}:active=${databaseTransactionIsActive(tx)}`)
        })
        return 'r3'
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(firstEntered).toBe(false)
    const settled = Promise.allSettled([first, failing, third])
    releaseExternal()

    const [r1, r2, r3] = await settled
    expect(r1).toEqual({ status: 'fulfilled', value: 'r1' })
    expect(r2.status).toBe('rejected')
    expect((r2 as PromiseRejectedResult).reason).toBeInstanceOf(Error)
    expect(((r2 as PromiseRejectedResult).reason as Error).message).toBe('tx-2-boom')
    expect(r3).toEqual({ status: 'fulfilled', value: 'r3' })
    expect(values(db)).toEqual(['K1', 'K3'])
    expect(observed).toEqual([
      'body-1:ctx-1',
      'after-1:ctx-1:active=false',
      'body-3:ctx-3',
      'after-3:ctx-3:active=false',
    ])
  })

  test('前笔调用方的提交后微任务续体在后笔开始前已跑完（防止 workgroupTurns 误认领刚铸 run）', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    let registeredInMemory = false
    let secondSawRegistered = false

    const first = session
      .transaction(async () => {
        insert(db, 'M1')
      })
      .then(async () => {
        // 模拟 commit → retryingWriteTransaction → driveWakeItem 多跳 await 后的内存登记
        await Promise.resolve()
        await Promise.resolve()
        registeredInMemory = true
      })

    const second = session.snapshotRead(async () => {
      const rows = values(db)
      if (rows.includes('M1')) secondSawRegistered = registeredInMemory
    })

    await Promise.all([first, second])
    expect(secondSawRegistered).toBe(true)
  })

  test('后一笔事务体违规 await 依赖前一笔调用方的信号时不死锁', async () => {
    const db = scratchDb()
    const session = createSqliteDatabaseSession(db)
    let releaseSecond!: () => void
    const secondCanFinish = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    const first = session
      .transaction(async () => {
        insert(db, 'L1')
        return 'first-done'
      })
      .then((value) => {
        releaseSecond()
        return value
      })
    const second = session.transaction(async () => {
      await secondCanFinish
      insert(db, 'L2')
      return 'second-done'
    })
    await expect(Promise.all([first, second])).resolves.toEqual(['first-done', 'second-done'])
    expect(values(db)).toEqual(['L1', 'L2'])
  }, 5_000)
})
