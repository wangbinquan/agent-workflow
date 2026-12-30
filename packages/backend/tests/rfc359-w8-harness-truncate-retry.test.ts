// RFC-359 W8 —— 夹具复位 `TRUNCATE` 的 40P01 重试策略。
//
// 这条用例锁的是 2026-09-11 CI ubuntu shard 6 的那次红：`tasks-multipart.test.ts` 的
// `[postgresql]` 半边报 `40P01 deadlock detected`，现场是同一个库里两个 backend 互等
// （一个要 AccessExclusiveLock、一个要 AccessShareLock）。成因不是跨文件争用（每文件一库
// 已经消掉那一类），而是**文件内部**：真 HTTP 应用的后台维护作业在用例之间继续读表，
// 与 `beforeEach` 的整表 `TRUNCATE` 锁序相反。
//
// 处置是有界重试，而重试最容易退化成「重跑就过了」。所以判据写在**纯函数**上，逐条钉死：
// 非序列化错一次都不重试、预算耗尽照样抛、重试次数有上限。改宽任何一条都会在这里红。
//
// 2026-10-26（RFC-395 II-b 的 CI 等价复跑）又撞到更长的一类：前一条用例经 HTTP 启动的任务，
// 应用 dispose 后驱动还在读写约 3.4s，4 次尝试全被判死锁。尝试次数因此放宽，上下界见最后一条。
//
// 2026-12-30 又加一组：从模板库拷一个库，模板正被别的连接用着（55006）就等一等再拷，模板不在（3D000）就建一个空库。
// 五份夹具各抄了一遍“先看 `code`、再看 `errno`”的读法，而 Bun.SQL 的 `code` 恒为通用值，两条从来没有走到过：一忙就直接红。
// 现在都用产品的 `postgresqlSqlState`；下面用真的错误形状钉住。
import { describe, expect, test } from 'bun:test'

import {
  createPostgresqlDatabaseFromTemplateWithFallback,
  HARNESS_TRUNCATE_ATTEMPTS,
  POSTGRESQL_DATABASE_RESET_TIMEOUT_MS,
  retryOnPostgresqlSerializationFailure,
} from './helpers/eachProvider'

/** Bun.SQL 的 `PostgresError` 形状：SQLSTATE 在 `errno`，`code` 恒为通用值。 */
function postgresError(sqlState: string): Error {
  return Object.assign(new Error(`postgres ${sqlState}`), {
    errno: sqlState,
    code: 'ERR_POSTGRES_SERVER_ERROR',
  })
}

const noSleep = async (): Promise<void> => undefined

describe('RFC-359 W8 —— 夹具 TRUNCATE 的序列化失败重试', () => {
  test('一次就成功时不重试，也不睡', async () => {
    let calls = 0
    let slept = 0
    const value = await retryOnPostgresqlSerializationFailure(
      async () => {
        calls += 1
        return 'ok'
      },
      {
        maxAttempts: 4,
        sleep: async () => {
          slept += 1
        },
      },
    )
    expect(value).toBe('ok')
    expect(calls).toBe(1)
    expect(slept).toBe(0)
  })

  test('40P01 / 40001 会重试，退避随尝试次数增长', async () => {
    for (const sqlState of ['40P01', '40001']) {
      let calls = 0
      const delays: number[] = []
      const value = await retryOnPostgresqlSerializationFailure(
        async () => {
          calls += 1
          if (calls < 3) throw postgresError(sqlState)
          return calls
        },
        {
          maxAttempts: 4,
          sleep: async (ms) => {
            delays.push(ms)
          },
        },
      )
      expect(value).toBe(3)
      expect(calls).toBe(3)
      expect(delays).toEqual([25, 50])
    }
  })

  test('包在 drizzle 的 `cause` 链里也认得出来（只看最外层的判据一次都不会命中）', async () => {
    let calls = 0
    const wrapped = Object.assign(new Error('Failed query'), {
      cause: postgresError('40P01'),
    })
    await retryOnPostgresqlSerializationFailure(
      async () => {
        calls += 1
        if (calls === 1) throw wrapped
        return calls
      },
      { maxAttempts: 4, sleep: noSleep },
    )
    expect(calls).toBe(2)
  })

  test('非序列化失败一次都不重试，原样抛出', async () => {
    let calls = 0
    const boom = postgresError('23503')
    await expect(
      retryOnPostgresqlSerializationFailure(
        async () => {
          calls += 1
          throw boom
        },
        { maxAttempts: 4, sleep: noSleep },
      ),
    ).rejects.toBe(boom)
    expect(calls).toBe(1)
  })

  test('预算耗尽照样抛——重试不是「重跑就过了」的许可证', async () => {
    let calls = 0
    const boom = postgresError('40P01')
    await expect(
      retryOnPostgresqlSerializationFailure(
        async () => {
          calls += 1
          throw boom
        },
        { maxAttempts: 4, sleep: noSleep },
      ),
    ).rejects.toBe(boom)
    expect(calls).toBe(4)
  })

  test('夹具的尝试次数等得过残留的任务驱动，最坏情况仍在复位预算之内', () => {
    // 每次 40P01 要等 PostgreSQL 的 deadlock_timeout（缺省 1000ms）才判出。
    const deadlockTimeoutMs = 1_000
    let worstCaseMs = 0
    for (let attempt = 1; attempt <= HARNESS_TRUNCATE_ATTEMPTS; attempt += 1) {
      worstCaseMs += deadlockTimeoutMs + (attempt < HARNESS_TRUNCATE_ATTEMPTS ? 25 * attempt : 0)
    }
    // 2026-10-26 实测残留驱动约 3.4s 后才被自己的写围栏终止；至少留一倍余量。
    expect(HARNESS_TRUNCATE_ATTEMPTS * deadlockTimeoutMs).toBeGreaterThanOrEqual(2 * 3_400)
    expect(worstCaseMs).toBeLessThan(POSTGRESQL_DATABASE_RESET_TIMEOUT_MS)
  })
})

describe('从模板库拷一个库', () => {
  /** 前几条建库语句依次失败，之后都成功；记下每一条语句。 */
  function adminThatFails(...sqlStates: readonly string[]) {
    const statements: string[] = []
    return {
      statements,
      unsafe: async (statement: string): Promise<void> => {
        statements.push(statement)
        const sqlState = sqlStates[statements.length - 1]
        if (sqlState !== undefined) throw postgresError(sqlState)
      },
      close: async (): Promise<void> => undefined,
    }
  }
  const CLONE = 'create database "copy" template "base"'
  const EMPTY = 'create database "copy"'

  test('模板正被别的连接用着：等一等再拷', async () => {
    const admin = adminThatFails('55006', '55006')
    const waits: number[] = []
    const outcome = await createPostgresqlDatabaseFromTemplateWithFallback(
      admin,
      'copy',
      'base',
      async (ms) => {
        waits.push(ms)
      },
    )
    expect(outcome).toBe('cloned')
    expect(admin.statements).toEqual([CLONE, CLONE, CLONE])
    expect(waits).toHaveLength(2)
    expect(waits.every((ms) => ms > 0)).toBe(true)
  })

  test('模板不在，或者一直没有空下来：建一个空库', async () => {
    const missing = adminThatFails('3D000')
    expect(
      await createPostgresqlDatabaseFromTemplateWithFallback(missing, 'copy', 'base', noSleep),
    ).toBe('fallback')
    expect(missing.statements).toEqual([CLONE, EMPTY])

    const busy = adminThatFails(...Array.from({ length: 16 }, () => '55006'))
    expect(
      await createPostgresqlDatabaseFromTemplateWithFallback(busy, 'copy', 'base', noSleep),
    ).toBe('fallback')
    expect(busy.statements).toEqual([...Array.from({ length: 16 }, () => CLONE), EMPTY])
  })

  test('别的错一次都不重试，原样抛出', async () => {
    const admin = adminThatFails('53300')
    await expect(
      createPostgresqlDatabaseFromTemplateWithFallback(admin, 'copy', 'base', noSleep),
    ).rejects.toMatchObject({ errno: '53300' })
    expect(admin.statements).toEqual([CLONE])
  })
})
