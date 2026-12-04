// RFC-359 W2 —— 统一事务原语：一个事务体，两个 provider。
//
// # 它解决的是什么
//
// 本仓有 153 对 `sqliteX.ts` / `postgresqlX.ts` 成对适配器（SQLite 侧 30,135 行 / PG 侧 49,288 行）。
// 它们存在的**唯一**技术原因是事务：`bun:sqlite` 的 `Database.transaction` 是同步包装器——async
// 回调在第一个 `await` 处被它当作「已返回」并当场 COMMIT（`db/txSync.ts` 头注释记录了这个行为，
// RFC-093 因此在类型层把 Promise 回调塌成 `never`）；而 PostgreSQL 客户端是 async。于是一个事务体
// 没法同时跑在两侧，业务逻辑只能抄两遍——RFC-350 的 `taskIdleTimeoutPersistence.ts` 之所以能
// 「一份实现两个 provider 共用」，正是因为它**没有事务**，其头注释把这一点写得很明白。
//
// # 为什么现在可以合一
//
// RFC-093 的结论只对**那个包装器**成立，不是 SQLite 事务的固有性质。自己用显式语句划边界即可
// （2026-09-04 实测，经 drizzle 的 `sql.raw`）：
//
//   形态                                                        体内抛错后残留
//   db.transaction(async () => …)                               ["A1","A2"]  ← 零原子性
//   BEGIN IMMEDIATE + async 体 + COMMIT/ROLLBACK                []           ← 真回滚
//   同上，体内跨真实事件循环 tick（setTimeout）                  正常提交
//
// 仓内先例是 `platform/persistence/sqliteLogicalTarget.ts:222,287` 的 `exec('BEGIN IMMEDIATE')`
// （RFC-359 W8 已删——那个逻辑恢复目标零生产装配点；上表的实测结论不依赖它，本文件即现行形态）。
//
// # 代价与护栏
//
// 显式边界让事务体里可以 `await`，也就打开了一个事件循环让渡窗口。三条护栏：
//   · 同一客户端上的写事务由 `writerLease` 串行化（见该文件头注释）；
//   · **旁观者隔离**（W2-T11d，2026-09-05 CI 实撞后补）：事务在**新的事件循环任务**里开始。
//     await 只让渡到微任务队列，而 Bun 在每个宏任务回调之后把微任务队列排空（实测：immediate /
//     timer / 嵌套 immediate 三种形态都如此）；所以只要事务体只 await 数据库操作（bun:sqlite 是
//     同步驱动，drizzle 的 thenable 当场执行、微任务里 resolve），BEGIN 到 COMMIT 之间就**没有
//     任何**别的上下文能插进来。反例正是 CI 撞到的形态：driver 释放序列在 `registry.release`
//     唤醒了取消路径 / webhook 终态控制，它们的续体和事务体的续体排在同一条微任务队列里交错，
//     旁观者的 `dbTxSync` 撞上开着的事务。拿到租约后先 `setImmediate` 让出本任务，被唤醒的
//     同步写者先跑完，事务在干净的任务里开始。
//   · 事务体**只应 await 数据库操作**。await 网络 / 子进程 / 文件系统会跨出本任务，隔离随之失效：
//     旁观者语句由 `db/client.ts` 的 `guardForeignStatements` 拦成明确错误，事务本身在 COMMIT 时
//     记一条带调用栈的 error 日志（`watchEventLoopYield`）——不抛，因为跨任务的检出只能在下一轮
//     事件循环观测，抛会把它变成时序相关的假红。

import { sql } from 'drizzle-orm'
import {
  databaseHandleContext,
  boundEngineOf,
  engineForHandle,
  inheritDatabaseHandle,
  type PersistenceTables,
} from './sessionTables'
import { AsyncLocalStorage } from 'node:async_hooks'

import { observeDbTransaction, type DbClient } from '@/db/client'
import { createLogger } from '@/platform/logging/logger'
import type { PersistenceDb, PersistenceTx } from './persistenceDb'
import { retryPostgresqlSerialization } from '@/platform/persistence/postgresqlSerializationRetry'
import { retrySqliteWrite } from '@/platform/persistence/sqliteWriteRetry'
import { runInExplicitTransactionScope } from '@/db/transactionScope'
import type { PostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import type { EngineCapabilities } from './capabilities'
import { unhandledDatabaseProvider } from './databaseProviders'
import type { DatabaseProvider } from './schemaContract'
import { acquireWriterLease } from './writerLease'

const log = createLogger('db-tx')

/** 让出当前事件循环任务；续体在一个微任务队列为空的新任务里运行（见头注释「旁观者隔离」）。 */
function yieldEventLoopTask(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

/**
 * 事务体跨出事件循环任务的检出。BEGIN 前排一个 immediate：事务体若只 await 数据库操作，COMMIT
 * 一定先于它；它先跑到就说明事务体 await 了别的东西。只记日志（带 BEGIN 处的调用栈），理由见头注释。
 */
function watchEventLoopYield(): { readonly stop: () => void } {
  let yielded = false
  const site = new Error('explicit SQLite transaction opened here')
  const immediate = setImmediate(() => {
    yielded = true
  })
  return {
    stop() {
      clearImmediate(immediate)
      if (yielded) {
        log.error(
          'explicit SQLite transaction yielded to the event loop: the body awaited something that is not a database operation; bystander statements were rejected meanwhile [RFC-359]',
          { stack: site.stack ?? '' },
        )
      }
    },
  }
}

// 每个引擎一份能力矩阵单例：`session.engine` 与 `engineOf(tx)` 拿到的是同一个对象。

/**
 * 事务句柄（或客户端）背后的引擎能力。一份实现在事务体里只拿得到 `tx`，按能力提需求时从这里取。
 *
 * 能力随原生句柄绑定；事务与 savepoint 继承同一份会话元数据，不再根据 SQLite 的 resultKind 推断引擎。
 */
export function engineOf(handle: PersistenceTx): EngineCapabilities {
  return engineForHandle(handle)
}

export { affectedRows } from './queryHelpers'

export interface DatabaseSession {
  readonly tables: PersistenceTables
  /**
   * 引擎能力矩阵（RFC-359 §5）：一份实现按能力提需求（行锁 / 认领锁子句 / advisory lock / NULL 排序 /
   * 大小写不敏感 LIKE / 错误分类……），由边界按引擎渲染最优 SQL。实现里永远不出现 provider 名。
   */
  readonly engine: EngineCapabilities
  /**
   * 写事务。两个 provider 上语义相同：体内抛错 ⇒ 整笔回滚；正常返回 ⇒ 提交；
   * 体内跨事件循环 tick 仍在同一事务内。
   *
   * **重入是安全的**：同一客户端上嵌套调用会复用外层事务句柄，不会再开一层、也不会自死锁。
   */
  transaction<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T>
  /**
   * 显式 opt-in 的 SERIALIZABLE 事务。**默认不要用它**——`docs/dev-gotchas.md` 第 6 条实测：小表上
   * SERIALIZABLE 的 predicate lock 是索引页粒度，8 并发满速冲突率 81.2%；READ COMMITTED + 聚合根
   * `FOR UPDATE`（capabilities.lockAggregateRoot）后 0%。只给确实需要谓词级隔离的少数路径。
   * PG：SET TRANSACTION ISOLATION LEVEL SERIALIZABLE + 40001/40P01 退避重试；SQLite：与 `transaction`
   * 相同（BEGIN IMMEDIATE 本就完全串行）。重入时复用外层事务，不再抬升隔离级别。
   */
  serializable<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T>
  /**
   * 只读快照事务：体内的多次读要互相一致（典型是「冻结调用闭包」这类递归取数）。
   * PG：`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`；
   * SQLite：与 `transaction` 相同（`BEGIN IMMEDIATE` 本来就是全库独占的一致视图，
   * 也正是合一前 `dbTxSync` 给这些读路径的同一条边界）。重入时复用外层事务。
   */
  snapshotRead<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T>
}

/** RFC-633 D8 — one callback queued on a transaction: it runs once the transaction has committed. */
type AfterCommitRun = () => void

interface TransactionFrame {
  readonly client: object
  readonly tx: PersistenceTx
  /**
   * RFC-633 D8 — what `queueAfterCommit` queued while this transaction was open. A frame exists
   * only for the outermost transaction of a client (a nested call reuses it), so the queue runs
   * when that one commits; a rolled-back or replayed attempt drops its own queue with its frame.
   */
  readonly afterCommit: AfterCommitRun[]
}

/** 当前 async 上下文里已打开的事务帧。用于重入检出。 */
const frames = new AsyncLocalStorage<readonly TransactionFrame[]>()

function reuseFrame(client: object): PersistenceTx | undefined {
  return frames.getStore()?.find((frame) => frame.client === client)?.tx
}

/** A durable receipt cannot be returned from an outer transaction that has not committed. */
export function databaseTransactionIsActive(handle: PersistenceTx): boolean {
  const identity = databaseHandleContext(handle).identity
  return (
    frames
      .getStore()
      ?.some(
        (frame) =>
          frame.client === identity ||
          frame.tx === handle ||
          databaseHandleContext(frame.tx).identity === identity,
      ) ?? false
  )
}

/** The handle's identity, or undefined for an object no provider constructed (a test double). */
function boundIdentityOf(handle: object): object | undefined {
  try {
    return databaseHandleContext(handle).identity
  } catch {
    return undefined
  }
}

/** The open transaction frame `handle` belongs to in this async context (its client's outermost one). */
function afterCommitFrameOf(handle: object): TransactionFrame | undefined {
  const open = frames.getStore()
  if (open === undefined || open.length === 0) return undefined
  const identity = boundIdentityOf(handle)
  return open.find(
    (frame) =>
      frame.tx === handle ||
      (identity !== undefined &&
        (frame.client === identity || boundIdentityOf(frame.tx) === identity)),
  )
}

/** Runs committed callbacks in queue order; one that throws is logged and the rest still run. */
function runAfterCommit(queue: readonly AfterCommitRun[]): void {
  for (const run of queue) {
    try {
      run()
    } catch (error) {
      log.warn('after-commit callback failed [RFC-633]', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/**
 * RFC-633 D8 — runs `run` after the transaction `handle` belongs to has committed.
 *
 * Inside a transaction opened by `databaseSessionFor(...).transaction / serializable /
 * snapshotRead` (in this async context, nested calls included), `run` is queued on the outermost
 * transaction of that client: it runs right after that transaction commits — after the SQLite
 * writer lease is released — and is dropped when the transaction rolls back or an attempt is
 * replayed (SQLite writer contention, PostgreSQL serialization failure). Outside a transaction
 * the write is already committed, so `run` runs right away.
 *
 * `run` is synchronous and must not throw; one that throws is logged and never fails the commit.
 * This is how a write site inside a transaction someone else owns tells a reader about a
 * committed change without ever exposing an uncommitted state (`platform/contracts/processFactChanges`).
 */
export function queueAfterCommit(handle: object, run: () => void): void {
  const frame = afterCommitFrameOf(handle)
  if (frame === undefined) {
    runAfterCommit([run])
    return
  }
  frame.afterCommit.push(run)
}

function withFrame<T>(
  client: object,
  tx: PersistenceTx,
  afterCommit: AfterCommitRun[],
  run: () => Promise<T>,
): Promise<T> {
  const next: readonly TransactionFrame[] = [
    ...(frames.getStore() ?? []),
    { client, tx, afterCommit },
  ]
  // 同时登记进 `db/transactionScope`：`dbTxSync` 据此判断「有事务开着且我不在它的上下文里」，
  // 把过渡期最危险的那个形态（旁观者写入被静默卷入并回滚）变成一条明确的错误。
  return runInExplicitTransactionScope(client, async () => await frames.run(next, run))
}

/**
 * SQLite 会话。显式 `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`，配单写者租约。
 *
 * `BEGIN IMMEDIATE`（而不是默认的 deferred）沿用 RFC-338 AC-2 的既有不变量：写事务必须先预占
 * writer，再取读快照——deferred 事务的读→写升级会以 `SQLITE_BUSY_SNAPSHOT` 立即失败并绕过
 * `busy_timeout`（RFC-351 记录了它在 HTTP 边界被兜成 500 的实测）。
 */
/**
 * SQLite 写事务的跨进程写锁重试。进程内单写者由租约保证，但另一个进程（备份 / vacuum / CLI）
 * 仍可能正持有写锁：`busy_timeout` 到期或 `SQLITE_BUSY_*` / `SQLITE_LOCKED*` 扩展码会绕过等待直接
 * 失败。判据直接复用 RFC-111 PR-D 的 `retrySqliteWrite`（只重试写者并发码，其余 fail-fast）。
 *
 * 重试的单位是**整笔事务**（BEGIN → 体 → COMMIT）：撞锁最常见在 BEGIN IMMEDIATE，但 COMMIT 与
 * 体内语句在极端情形（checkpoint / 恢复期）同样可能回 BUSY；失败的一笔已经 ROLLBACK、没有留下
 * 任何效果，事务体又只允许 await 数据库操作，整笔重跑不会重复副作用。这也是此前 SQLite 适配器
 * 用 `retrySqliteWrite` 包住整个 `dbTxSync` 的语义，合一后不能丢。
 */
const SQLITE_TRANSACTION_MAX_ATTEMPTS = 3
/**
 * 同客户端写事务批量排空预算（ms）。多个并发写事务共享一次 `setImmediate` 干净宏任务，
 * 避免高并发下 N 笔排队写入逐笔持租约让渡整轮事件循环（2026-12-04 maintenance-soak-nightly
 * 47340322433 实测：单笔 SQLite 写 <1ms、事件循环最大间隔 192.6ms，但逐笔让渡把 20 写者排队
 * 推到 1100.6ms）。超过预算时释放租约并让出下一轮事件循环，防事件循环饥饿并保持租约公平。
 */
const SQLITE_TRANSACTION_BATCH_BUDGET_MS = 8

interface QueuedSqliteTransaction {
  readonly body: (tx: PersistenceTx) => Promise<unknown>
  readonly runInCallerContext: <T>(fn: () => T) => T
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
}

interface CompletedSqliteTransaction {
  readonly entry: QueuedSqliteTransaction
  readonly ok: boolean
  readonly value: unknown
  readonly error: unknown
  readonly lockHeldMs: number
  readonly committed: AfterCommitRun[] | null
}

export function createSqliteDatabaseSession(db: DbClient): DatabaseSession {
  const client: object = databaseHandleContext(db).identity
  const pending: QueuedSqliteTransaction[] = []
  let draining = false

  const executeQueued = async (
    entry: QueuedSqliteTransaction,
  ): Promise<CompletedSqliteTransaction> => {
    const tx: PersistenceTx = db
    // 计时从 BEGIN 起：租约、让出与重试退避的等待都不占写锁，RFC-311 的事务时长守卫看的是持锁时间。
    let startedAt = performance.now()
    let lockHeldMs = 0
    // RFC-633 D8：只有 COMMIT 成功的那一次尝试的队列会被执行；回滚或被重放的尝试连同帧一起丢掉。
    const outcome: { committed: AfterCommitRun[] | null } = { committed: null }
    try {
      const value = await retrySqliteWrite(
        async () => {
          startedAt = performance.now()
          const afterCommit: AfterCommitRun[] = []
          try {
            db.run(sql.raw('BEGIN IMMEDIATE'))
            const yieldWatch = watchEventLoopYield()
            try {
              let result: unknown
              try {
                result = await entry.runInCallerContext(() =>
                  withFrame(client, tx, afterCommit, async () => await entry.body(tx)),
                )
              } catch (error) {
                // ROLLBACK 自身失败意味着连接状态不可知——不吞，让它盖过原错误往上抛，
                // 由调用方按「连接不可用」处置。静默继续会把后续语句留在一个开着的事务里。
                db.run(sql.raw('ROLLBACK'))
                throw error
              }
              db.run(sql.raw('COMMIT'))
              outcome.committed = afterCommit
              return result
            } finally {
              yieldWatch.stop()
            }
          } finally {
            lockHeldMs += performance.now() - startedAt
          }
        },
        {
          maxAttempts: SQLITE_TRANSACTION_MAX_ATTEMPTS,
          onRetry: (info) =>
            log.warn('sqlite transaction retried after writer contention', { ...info }),
        },
      )
      return {
        entry,
        ok: true,
        value,
        error: undefined,
        lockHeldMs,
        committed: outcome.committed,
      }
    } catch (error) {
      return {
        entry,
        ok: false,
        value: undefined,
        error,
        lockHeldMs,
        committed: null,
      }
    }
  }

  const scheduleDrain = (): void => {
    if (draining) return
    draining = true
    void drainLoop().catch((error) => {
      log.error('sqlite transaction drain loop failed unexpectedly', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  const drainLoop = async (): Promise<void> => {
    try {
      while (pending.length > 0) {
        let release: (() => void) | undefined
        try {
          release = await acquireWriterLease(client)
        } catch (error) {
          const failed = pending.shift()
          failed?.reject(error)
          continue
        }
        const completed: CompletedSqliteTransaction[] = []
        let flushTimer: ReturnType<typeof setImmediate> | null = null
        const flushCompleted = (): void => {
          if (flushTimer !== null) {
            clearImmediate(flushTimer)
            flushTimer = null
          }
          if (completed.length === 0) return
          const batch = completed.splice(0, completed.length)
          for (const item of batch) {
            // 与 dbTxSync 同一个观测点（RFC-311 的事务时长守卫读它），迁过来的事务不能从指标里消失。
            observeDbTransaction(db, item.lockHeldMs)
            // RFC-633 D8：提交之后、租约释放之后、在调用方的 async 上下文里（帧已不在）执行。
            if (item.committed !== null) {
              item.entry.runInCallerContext(() => runAfterCommit(item.committed!))
            }
            if (item.ok) item.entry.resolve(item.value)
            else item.entry.reject(item.error)
          }
        }
        try {
          // 旁观者隔离（头注释）：本批让出一次，把原宏任务里唤醒的同步写者排空后，在干净的任务里
          // 依次执行多笔短事务；批内各笔的 resolve 与 afterCommit 统一延迟到租约释放后发出，
          // 既消除每笔一次事件循环的排队放大，又阻止上一笔调用方续体插进下一笔的微任务链。
          await yieldEventLoopTask()
          const batchStartedAt = performance.now()
          while (pending.length > 0) {
            // 若批内已有已提交事务且下一笔体违规 await 计时器/外部信号，在下一轮事件循环先放行
            // 前面已提交的调用方，避免后笔等待前笔调用方触发信号而死锁。
            if (completed.length > 0 && flushTimer === null) {
              flushTimer = setImmediate(flushCompleted)
            }
            const entry = pending.shift()!
            const outcome = await executeQueued(entry)
            completed.push(outcome)
            if (performance.now() - batchStartedAt >= SQLITE_TRANSACTION_BATCH_BUDGET_MS) break
          }
        } finally {
          release()
          flushCompleted()
        }
      }
    } finally {
      draining = false
      if (pending.length > 0) scheduleDrain()
    }
  }

  const transaction = async <T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T> => {
    const reused = reuseFrame(client)
    if (reused !== undefined) return await body(reused)
    const runInCallerContext = AsyncLocalStorage.snapshot()
    return await new Promise<T>((resolve, reject) => {
      pending.push({
        body,
        runInCallerContext,
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      scheduleDrain()
    })
  }
  // BEGIN IMMEDIATE 下整个库独占，已是最强隔离；serializable 与 transaction 是同一条路。
  // （写成同一个局部函数而不是 `this.transaction(...)` 自调：S-10 / RFC-317 T37 守卫按词法扫
  // `.transaction(`，自调会被误记成一处绕过 dbTxSync 的裸 drizzle 事务。）
  return Object.freeze({
    engine: engineForHandle(db),
    tables: databaseHandleContext(db).tables,
    transaction,
    serializable: transaction,
    // BEGIN IMMEDIATE 已经是全库独占的一致视图；合一前这些读路径走的 `dbTxSync` 也是同一条边界。
    snapshotRead: transaction,
  })
}

/** PostgreSQL 会话。驱动自带异步事务，不需要应用层单写者（每笔事务一条独立连接）。 */
export function createPostgresqlDatabaseSession(db: PostgresqlDatabaseClient): DatabaseSession {
  const client: object = databaseHandleContext(db).identity
  return Object.freeze({
    engine: engineForHandle(db),
    tables: databaseHandleContext(db).tables,
    async transaction<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T> {
      const reused = reuseFrame(client)
      if (reused !== undefined) return await body(reused)
      // RFC-633 D8：驱动的事务回调返回即已提交；抛错则已回滚，队列随之丢弃。
      const afterCommit: AfterCommitRun[] = []
      const result = await db.transaction(async (tx) => {
        const handle = inheritDatabaseHandle(tx, db)
        return await withFrame(client, handle, afterCommit, async () => await body(handle))
      })
      runAfterCommit(afterCommit)
      return result
    },
    async snapshotRead<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T> {
      const reused = reuseFrame(client)
      if (reused !== undefined) return await body(reused)
      const afterCommit: AfterCommitRun[] = []
      const result = await db.transaction(
        async (tx) => {
          const handle = inheritDatabaseHandle(tx, db) as unknown as PersistenceTx
          return await withFrame(client, handle, afterCommit, async () => await body(handle))
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      )
      runAfterCommit(afterCommit)
      return result
    },
    async serializable<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T> {
      const reused = reuseFrame(client)
      if (reused !== undefined) return await body(reused)
      // 蓝本：modules/task-execution/infrastructure/postgresqlTaskLifecycleTransaction.ts 的
      // withSerializableTaskExecution。整笔事务作为重试单元——body 必须可重放。
      for (let attempt = 0; ; attempt += 1) {
        // RFC-633 D8：每次尝试一个新队列；被重放的尝试已回滚，它排的提交后回调一条都不执行。
        const afterCommit: AfterCommitRun[] = []
        let result: T
        try {
          result = await db.transaction(
            async (tx) => {
              const handle = inheritDatabaseHandle(tx, db) as unknown as PersistenceTx
              return await withFrame(client, handle, afterCommit, async () => await body(handle))
            },
            { isolationLevel: 'serializable' },
          )
        } catch (error) {
          if (await retryPostgresqlSerialization(attempt, error)) continue
          throw error
        }
        runAfterCommit(afterCommit)
        return result
      }
    },
  })
}

const sessions = new WeakMap<object, DatabaseSession>()

/**
 * 句柄所属的 provider。RFC-395 I-b 起以句柄上绑定的引擎能力为准：原生客户端构造时绑定，事务与
 * savepoint 句柄随之继承——PostgreSQL 的事务句柄不带 `$provider` 品牌，嵌套调用方又会拿它开会话
 * （例如 MCP 测试租约在外层事务里再开 `runResourceCatalogTransaction`），只看品牌会把它误判成 SQLite。
 * 没有绑定的对象才退回品牌：带 `$provider` 的按品牌，否则是 bun:sqlite。第三个 provider 必须在
 * 下面的分派里得到自己的分支——残余分支是 `unhandledDatabaseProvider` 的 never 汇。
 */
function databaseProviderOf(client: object): DatabaseProvider {
  const engine = boundEngineOf(client)
  if (engine !== undefined) return engine.provider
  const brand = (client as { readonly $provider?: unknown }).$provider
  return brand === undefined ? 'sqlite' : (brand as DatabaseProvider)
}

/**
 * 按客户端句柄取会话（按客户端记忆化）。这是全仓看 provider 的唯一地方之一：业务代码拿到的是
 * DatabaseSession，看不见 provider。
 *
 * 传**客户端**，不要传事务句柄——重入靠 AsyncLocalStorage 帧按客户端识别，事务句柄不是帧的 key，
 * 拿它开会话会在一笔开着的事务里再发一次 BEGIN。
 */
export function databaseSessionFor(db: PersistenceDb): DatabaseSession {
  const client = db as object
  const cached = sessions.get(client)
  if (cached !== undefined) return cached
  const provider = databaseProviderOf(client)
  const session =
    provider === 'postgresql'
      ? createPostgresqlDatabaseSession(db as unknown as PostgresqlDatabaseClient)
      : provider === 'sqlite'
        ? createSqliteDatabaseSession(db as unknown as DbClient)
        : unhandledDatabaseProvider(provider)
  sessions.set(client, session)
  return session
}
