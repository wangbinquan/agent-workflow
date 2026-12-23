// RFC-542 — 行规则错误翻译与单行写入按句柄登记（RFC-294 S12 第二十三步）。
//
// 行为：两个库各记各的单行写入，派生对象、包着根库的代理与没登记的库走普通写入；同一会话只套一次行规则翻译（重复绑定不再包一层），事务进入时
// 套上。代理一条是集中验证查出的缺陷的回归锁：最初按 `Object.hasOwn` 认根库，而代理的默认 trap 把属性读转发给根库，包着根库的代理（测试里用它
// 拦截 insert 或模拟写失败，如 `rfc359-w7-resource-limit-conformance` 的“audit sink is down”）在已标记代际的 PostgreSQL 库上会拿到根库的围栏
// 写入、绕过拦截；按身份键的旧表从不认代理。现在槽里记登记时的对象本身，只认它。
// 顶层没有登记表由一般规则管（RFC-376 的模块级可变单例判据）。
import { describe, expect, test } from 'bun:test'
import { bindSingleInsert, insertOne } from '@/platform/persistence/singleInsert'
import { bindSchemaRowRuleErrors } from '@/platform/persistence/schema/rowRules'

type FakeTable = Parameters<typeof insertOne>[1]
const TABLE = {} as FakeTable
/** A fake handle whose ordinary insert records itself. */
function fakeDatabase(name: string, log: string[]) {
  return {
    insert: () => ({
      values: () => ({
        run: () => {
          log.push(`${name}:ordinary`)
          return { changes: 1 }
        },
      }),
    }),
  } as unknown as Parameters<typeof insertOne>[0]
}

describe('RFC-542 — 侧表随对象走的行为', () => {
  test('两个库各记各的单行写入；派生对象、包着根库的代理与没登记的库走普通写入', async () => {
    const log: string[] = []
    const first = fakeDatabase('first', log)
    const second = fakeDatabase('second', log)
    const third = fakeDatabase('third', log)
    bindSingleInsert(first, async () => {
      log.push('first:fenced')
      return { count: 1 }
    })
    bindSingleInsert(second, async () => {
      log.push('second:fenced')
      return { count: 1 }
    })
    await insertOne(first, TABLE, {} as never)
    await insertOne(second, TABLE, {} as never)
    // A derived handle (a transaction is another object) keeps the ordinary insert of what it derives from.
    await insertOne(Object.create(first) as typeof first, TABLE, {} as never)
    // A proxy forwards property reads to the root, yet it is another object: it keeps the ordinary insert.
    await insertOne(new Proxy(first, {}), TABLE, {} as never)
    await insertOne(third, TABLE, {} as never)
    expect(log).toEqual([
      'first:fenced',
      'second:fenced',
      'first:ordinary',
      'first:ordinary',
      'third:ordinary',
    ])
  })

  test('拦截 insert 的代理照旧拦得住（不会被根库的围栏写入绕过）', () => {
    const root = fakeDatabase('root', [])
    bindSingleInsert(root, async () => ({ count: 1 }))
    const failing = new Proxy(root, {
      get(target, property) {
        if (property === 'insert')
          return () => {
            throw new Error('audit sink is down')
          }
        return Reflect.get(target, property) as unknown
      },
    })
    expect(() => insertOne(failing, TABLE, {} as never)).toThrow('audit sink is down')
  })

  test('同一会话只套一次行规则翻译；事务进入时给事务的会话套上', () => {
    const calls: string[] = []
    const txSession: Record<string, unknown> = { run: () => calls.push('tx:run') }
    const session: Record<string, unknown> = {
      run: () => calls.push('run'),
      transaction: (body: (tx: object) => unknown) => body({ session: txSession }),
    }
    const handle = { session }
    const codes = new Map<string, string>()
    bindSchemaRowRuleErrors(handle, codes)
    const wrapped = session.run
    bindSchemaRowRuleErrors(handle, codes)
    expect(session.run).toBe(wrapped)
    ;(session.run as () => unknown)()
    expect(calls).toEqual(['run'])
    const txRun = txSession.run
    ;(
      session.transaction as (
        body: (tx: { session: Record<string, unknown> }) => unknown,
      ) => unknown
    )((tx) => (tx.session.run as () => unknown)())
    expect(txSession.run).not.toBe(txRun)
    expect(calls).toEqual(['run', 'tx:run'])
  })
})
