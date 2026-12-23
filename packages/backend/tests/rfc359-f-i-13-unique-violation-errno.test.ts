// RFC-359 —— 对账 F-I-13 的回归防护。
//
// 为什么这条测试存在：唯一冲突的判据此前只看 `code === '23505'`，而 Bun.SQL 把
// SQLSTATE 放在 `errno`、`code` 恒为 `ERR_POSTGRES_SERVER_ERROR`（2026-09-04 对本机 postgres:17.11
// 实测，形状逐字如下）。于是它在真 PostgreSQL 上恒返回 false，并发同名新建/重命名拿到的是
// 500 internal-error 而不是 409 `*-name-in-use`。本仓在 postgresqlSerializationRetry.ts 早已按
// errno 修好 40001——这一处漏改，是「同一类陷阱修过一次仍漏一处」的样本。
//
// 修复前本文件第一条必红（先红后绿）；真库上的 23505 由 rfc359-engine-capabilities ⑥ 覆盖。
// RFC-735：资源目录的仓库与写入参与者都经能力矩阵的 `uniqueViolationTarget` 认冲突，本文件测的就是这一份。

import { describe, expect, test } from 'bun:test'

import { createPostgresqlCapabilities } from '@/platform/persistence/capabilities'

const postgresql = createPostgresqlCapabilities()

/** 逐字复刻 Bun.SQL 的 PostgresError 形状（keys: name,code,errno,detail,…,constraint,…）。 */
function bunSqlUniqueViolation(constraint: string): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint'), {
    name: 'PostgresError',
    code: 'ERR_POSTGRES_SERVER_ERROR',
    errno: '23505',
    constraint,
  })
}

describe('F-I-13 —— 唯一冲突判据必须看 errno（Bun.SQL 的 SQLSTATE 在这里）', () => {
  test('真实形状：code 是 ERR_*、errno 是 23505 ⇒ 必须判为唯一冲突', () => {
    const error = bunSqlUniqueViolation('workflows_owner_name_unique')
    expect(postgresql.uniqueViolationTarget(error)).toBe('workflows_owner_name_unique')
    expect(postgresql.classifyError(error)).toBe('unique-violation')
  })

  test('撞上别的约束 ⇒ 给出那条约束自己的名字，调用方不会把它认成同名冲突', () => {
    const error = bunSqlUniqueViolation('other_constraint')
    expect(postgresql.uniqueViolationTarget(error)).toBe('other_constraint')
  })

  test('包在 cause 链里（drizzle 或调用方再包一层）也能识别', () => {
    const wrapped = new Error('Failed query', { cause: bunSqlUniqueViolation('c1') })
    expect(postgresql.uniqueViolationTarget(wrapped)).toBe('c1')
    expect(postgresql.classifyError(wrapped)).toBe('unique-violation')
  })

  test('不是唯一冲突的 PG 错误 ⇒ 没有约束名', () => {
    const other = Object.assign(new Error('x'), {
      code: 'ERR_POSTGRES_SERVER_ERROR',
      errno: '42P01',
    })
    expect(postgresql.uniqueViolationTarget(other)).toBeUndefined()
    expect(postgresql.classifyError(other)).toBe('other')
  })
})
