// RFC-530 — 任务执行模块按代次构造（RFC-294 S12 第十一步）。
//
// 行为：SQLite 的执行绑定按交入的代次构造执行模块，每次一份，认领走这一份；关停一个会话只封存它自己的模块。
// 模块不在 import 期构造由一般规则管（RFC-376 的模块级可变单例判据）。
import { describe, expect, test } from 'bun:test'
import { composeProcessTaskExecutionBinding } from '@/modules/task-execution/composition/taskExecutionBinding'

describe('RFC-530 — SQLite 的执行绑定在绑定时构造', () => {
  test('按交入的代次构造，每次一份；认领走这一份', async () => {
    const db = {} as never
    const first = composeProcessTaskExecutionBinding({ db, daemonGeneration: 'rfc530-generation' })
    const second = composeProcessTaskExecutionBinding({ db, daemonGeneration: 'rfc530-generation' })
    expect(first.module).not.toBe(second.module)
    expect(first.module.runtimeRegistry).not.toBe(second.module.runtimeRegistry)
    expect(first.module.daemonGeneration).toBe('rfc530-generation')
    expect(first.legacyConnection).toBe(db)
    const calls: unknown[] = []
    ;(first.module as unknown as { claim: (input: unknown) => Promise<unknown> }).claim = async (
      input,
    ) => {
      calls.push(input)
      return 'claimed'
    }
    expect(await first.claim('intent-1')).toBe('claimed' as never)
    expect(calls).toEqual([{ db, intentId: 'intent-1' }])
  })

  // Regression for the singleton's latent defect: session close disposes (one-way seals) the execution module, and the
  // SQLite binding used to hand every session the process-level instance — so after a provider switch closed a SQLite
  // session, a SQLite session opened later in the same process got the sealed module and every claim was refused.
  test('关停一个会话只封存它自己的模块；之后的绑定拿到未封存的闸门', async () => {
    const db = {} as never
    const closed = composeProcessTaskExecutionBinding({ db, daemonGeneration: 'rfc530-generation' })
    await closed.module.dispose('rfc530-provider-switch')
    expect(closed.module.claimGate.isSealed).toBe(true)
    const next = composeProcessTaskExecutionBinding({ db, daemonGeneration: 'rfc530-generation' })
    expect(next.module.claimGate.isSealed).toBe(false)
    expect(next.module.claimGate.isPaused).toBe(false)
  })
})
