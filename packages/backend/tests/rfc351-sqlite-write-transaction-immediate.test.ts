// RFC-351 —— SQLite 写事务必须先预占 writer。
//
// 这条测试锁的是 2026-09-02 主干 CI run `33638907352` 上那次「玄学红」：
// `e2e/rfc319-digital-employee-p1.spec.ts` 的 beforeAll 两次
// `POST …/work-items/…/tools/{id}/publish` 都返回 500 `internal-error`，而绿的
// `78dcc5999` 与红的 `f663be47c` 之间生产代码 diff 只有一段注释。
//
// 机制：store 层用的是**裸 deferred** 事务（`db.transaction((tx) => …)`）。它先 SELECT
// 取读快照，再 INSERT/UPDATE 去升级；只要另一个连接在这中间完成一次短提交，升级就以
// `SQLITE_BUSY_SNAPSHOT` **立即**失败——它会**绕过 busy_timeout**（RFC-338 AC-2），
// 实测 0ms。裸 `SQLiteError` 不是 `DomainError`，于是
// `platform/errors/domainErrors.ts` 把它兜成 500 `internal-error`，调用方只看到「内部服务器错误」。
//
// 统一事务原语（`platform/persistence/databaseTransaction.ts`）发的是 `BEGIN IMMEDIATE`，在事务边界就取
// writer：竞争者还在写时它在 BEGIN 处等（此时 busy_timeout 生效），拿到锁后读到的是最新快照，不存在升级这一步。
//
// 改造前本文件红（publishTool 抛 SQLITE_BUSY_SNAPSHOT），改造后绿。
//
// RFC-370 CI run 38023183230：原 Worker 未在三次 BEGIN IMMEDIATE 等待内释放 writer。
// 夹具改为当前 handler 内等待原 100ms，保留真实 WAL 竞争、全部原断言和 1s 上限；
// 日志没有记录 timer callback 时间，不能据此认定具体调度根因。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { queryRows } from '@/platform/persistence/queryHelpers'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDb } from './helpers/sqliteDatabase'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { createDigitalEmployeeAuthoringPersistence } from '@/modules/digital-employee/infrastructure/authoringStore'

const TOOL_ID = 'rfc351-contended'

/** 与出事路径同形的最小 publish 载荷：一条草稿 + 一次发布。 */
function publishInput() {
  const content = {
    schemaVersion: 1 as const,
    typeRef: { typeId: 'development', revision: 10 },
    workItemRef: 'analyze-implement',
    workContractRef: { contractId: 'development.implement-change', version: 1 },
    roleRef: 'primary',
    displayName: 'RFC-351 contended tool',
    description: 'fixture',
    implementation: { kind: 'agent' as const, agentRef: { id: 'agent-1', revision: 1 } },
    connectionRef: null,
  }
  return {
    ref: { id: TOOL_ID, revision: 1 },
    content,
    contentDigest: 'sha256:fixture',
    validationReceipt: {
      schemaVersion: 1 as const,
      status: 'valid' as const,
      checks: [],
      contractRef: { contractId: 'development.implement-change', version: 1 },
      implementationDigest: 'sha256:impl',
      receiptDigest: 'sha256:receipt',
      checkedAt: 1,
    },
    state: 'published' as const,
    publishedAt: 2,
    publishedBy: null,
  }
}

describe('RFC-351 —— 竞争提交下的 store 写事务', () => {
  test('工具发布在另一连接提交的窗口里不再以 SQLITE_BUSY_SNAPSHOT 收场', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rfc351-contention-'))
    const dbPath = join(root, 'db.sqlite')
    const db = openDb({
      path: dbPath,

      skipIntegrityCheck: true,
      slowQueryMs: 0,
      // 竞争者只持锁 100ms；1s 足够 BEGIN IMMEDIATE 等到它释放，
      // 又不至于让「真的卡住」这种回归悄悄拖成慢测试。
      busyTimeoutMs: 1_000,
    })
    const { employeeToolRegistrations } = tablesOf(db)
    insertOne(db, employeeToolRegistrations, {
      id: TOOL_ID,
      typeId: 'development',
      typeRevision: 10,
      workItemRef: 'analyze-implement',
      draftJson: JSON.stringify({ content: publishInput().content, validationReceipt: null }),
      name: 'RFC-351 contended tool',
      createdAt: 1,
      updatedAt: 1,
    })

    const store = createDigitalEmployeeAuthoringPersistence(db)
    const worker = new Worker(
      new URL('./fixtures/rfc351-write-contention-worker.ts', import.meta.url).href,
    )
    const nextMessage = (): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => resolve(event.data)
        worker.onerror = (event) => reject(new Error(event.message))
      })

    try {
      const locked = nextMessage()
      worker.postMessage({ dbPath })
      expect(await locked).toEqual({ type: 'locked' })

      const released = nextMessage()
      const startedAt = performance.now()
      // 改造前：这里抛 SQLiteError code=SQLITE_BUSY_SNAPSHOT（0ms，不等 busy_timeout），
      // 经 platform/errors/domainErrors.ts 兜底就是一个没有任何解释的 500。
      // RFC-359 W4-D6c：publish 是异步的统一事务原语；BEGIN IMMEDIATE 仍在 busy_timeout 内等竞争者释放。
      const publish = store.publishTool(publishInput())
      expect(await released).toEqual({ type: 'released' })
      await expect(publish).resolves.toBeUndefined()
      expect(performance.now() - startedAt).toBeLessThan(1_000)

      const rows = queryRows(
        db
          .select({ publishedRevision: employeeToolRegistrations.publishedRevision })
          .from(employeeToolRegistrations),
      )
      expect(rows[0]?.publishedRevision).toBe(1)
    } finally {
      worker.terminate()
      ;(db as unknown as { $client: { close(): void } }).$client.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// RFC-351 —— store 的写事务会**互相嵌套**：外层在自己的事务里再调一个自带事务的方法。
// BEGIN 只由最外层发，内层并进同一笔——这条测试把该语义钉死：嵌套照常提交，内层抛错整体回滚。
describeEachProvider('RFC-351 —— 嵌套的 store 写事务', (harness) => {
  test('嵌套的写事务仍是一个原子单位：一起提交，内层抛错一起回滚', async () => {
    const { db, session } = harness
    const setRevision = async (
      tx: PersistenceTx,
      id: string,
      publishedRevision: number,
    ): Promise<void> => {
      const { employeeToolRegistrations } = tablesOf(tx)
      await tx
        .update(employeeToolRegistrations)
        .set({ publishedRevision })
        .where(eq(employeeToolRegistrations.id, id))
    }
    const seed = async (id: string, revision: number | null): Promise<void> => {
      const { employeeToolRegistrations } = tablesOf(db)
      await insertOne(db, employeeToolRegistrations, {
        id,
        typeId: 'development',
        typeRevision: 10,
        workItemRef: 'analyze-implement',
        draftJson: '{}',
        publishedRevision: revision,
        name: id,
        createdAt: 1,
        updatedAt: 1,
      })
    }
    const publishedRevisions = async (): Promise<Array<number | null>> => {
      const { employeeToolRegistrations } = tablesOf(db)
      const rows = await db
        .select({ v: employeeToolRegistrations.publishedRevision })
        .from(employeeToolRegistrations)
      return rows.map((row) => row.v).sort()
    }

    await seed('outer', null)
    await seed('inner', null)

    await session.transaction(async (outer) => {
      await setRevision(outer, 'outer', 1)
      await session.transaction(async (inner) => {
        await setRevision(inner, 'inner', 2)
      })
    })
    expect(await publishedRevisions()).toEqual([1, 2])

    await expect(
      session.transaction(async (outer) => {
        await setRevision(outer, 'outer', 9)
        await session.transaction(async () => {
          throw new Error('inner fails')
        })
      }),
    ).rejects.toThrow('inner fails')
    // 内层失败必须把外层那次写一起带走，否则就是半提交。
    expect(await publishedRevisions()).toEqual([1, 2])
  })
})
