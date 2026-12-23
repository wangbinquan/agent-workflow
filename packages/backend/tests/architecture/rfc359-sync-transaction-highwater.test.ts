// RFC-359 —— 生产代码不开**同步** SQLite 事务。
//
// `dbTxSync`（以及它之上的 `withOwnedTaskTx`）是 bun:sqlite 独有的事务面，PostgreSQL 上不存在：建在它上面的路径天然只有
// 一个引擎能走，另一个要么另写一份（覆盖倒挂、行为漂移），要么干脆没有。事务一律走两个引擎共用的原语
// （`platform/persistence/databaseTransaction.ts` 的 `databaseSessionFor(db).transaction`、`withTaskExecutionWrite` 等）。
//
// 这里原是一本 129 个调用点的高水位账本，W10 起为空；逐条销账的理由在
// `design/RFC-359-database-provider-unification/plan.md` 与本文件的提交历史里。
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { backendUnits } from './census'

const REPO = resolve(import.meta.dir, '..', '..', '..', '..')
/** 原语自己的家；它剩下的读者是测试，与 SQLite 事务句柄的类型。 */
const PRIMITIVE = 'platform/persistence/sqlite/txSync.ts'

/** 同步事务的调用点数。写明结果类型的调用（`dbTxSync<T>(…)`）也是调用点，早先的判据漏过五处。 */
const synchronousTransactions = (text: string): number =>
  (text.match(/\b(?:dbTxSync|withOwnedTaskTx)[<(]/g) ?? []).length

describe('RFC-359 —— 生产代码不开同步 SQLite 事务', () => {
  test('没有一个调用点（用两个引擎共用的事务原语）', () => {
    const units = backendUnits(REPO)
    expect(units.length).toBeGreaterThanOrEqual(2000)
    expect(
      units
        .filter((unit) => !unit.path.endsWith(PRIMITIVE) && synchronousTransactions(unit.text) > 0)
        .map((unit) => `${unit.path}: ${synchronousTransactions(unit.text)}`),
    ).toEqual([])
  })

  test('负对照：带与不带结果类型的调用都数得到，提到名字不算', () => {
    expect(synchronousTransactions('dbTxSync(db, (tx) => save(tx))')).toBe(1)
    expect(synchronousTransactions('return dbTxSync<Row>(db, (tx) => load(tx))')).toBe(1)
    expect(synchronousTransactions('await withOwnedTaskTx({ db, run: () => undefined })')).toBe(1)
    expect(
      synchronousTransactions("import type { DbTxSync } from './txSync' // dbTxSync (…)"),
    ).toBe(0)
  })
})
