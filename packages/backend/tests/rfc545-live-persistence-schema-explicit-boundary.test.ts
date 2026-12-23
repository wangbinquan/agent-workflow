// RFC-545 — live 持久化 schema 由组合根交给 provider 构造（RFC-294 S12 第二十五步）。
//
// 行为：带 live 绑定的句柄 `tablesOf` 返回原生表集（继承句柄随之）；没有 live 绑定、或表集不是 live 里这个引擎的那一份，照旧报
// “no epoch-2 table set”；bootstrap 的 live 绑定常量就是它导出的原生表集与行规则错误码。
// 顶层没有登记由一般规则管（RFC-376 的模块级可变单例判据）。
import { describe, expect, test } from 'bun:test'
import {
  nativeTableSets,
  persistenceSchemaBinding,
  rowRuleCodes,
} from '@/bootstrap/persistenceSchema'
import {
  createPostgresqlCapabilities,
  createSqliteCapabilities,
} from '@/platform/persistence/capabilities'
import {
  bindDatabaseHandle,
  inheritDatabaseHandle,
  tablesOf,
} from '@/platform/persistence/sessionTables'

describe('RFC-545 — live 绑定随句柄交入', () => {
  test('bootstrap 的 live 绑定常量就是它导出的原生表集与行规则错误码，且冻结', () => {
    expect(persistenceSchemaBinding.nativeTables).toBe(nativeTableSets)
    expect(persistenceSchemaBinding.rowRuleCodes).toBe(rowRuleCodes)
    expect(Object.isFrozen(persistenceSchemaBinding)).toBe(true)
  })

  test('带 live 绑定的句柄取得原生表集，继承句柄随之；没有 live 绑定或表集不对照旧报错', () => {
    for (const engine of [createSqliteCapabilities(), createPostgresqlCapabilities()]) {
      const tables = nativeTableSets[engine.provider]
      const live = bindDatabaseHandle({}, tables, engine, persistenceSchemaBinding)
      expect(tablesOf(live)).toBe(tables)
      expect(tablesOf(inheritDatabaseHandle({}, live))).toBe(tables)
      const withoutLive = bindDatabaseHandle({}, tables, engine)
      expect(() => tablesOf(withoutLive)).toThrow('no epoch-2 table set')
      const other =
        engine.provider === 'sqlite' ? nativeTableSets.postgresql : nativeTableSets.sqlite
      const mismatched = bindDatabaseHandle({}, other as never, engine, persistenceSchemaBinding)
      expect(() => tablesOf(mismatched)).toThrow('no epoch-2 table set')
    }
  })
})
