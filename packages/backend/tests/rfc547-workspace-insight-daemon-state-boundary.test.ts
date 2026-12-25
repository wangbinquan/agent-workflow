// RFC-547 — workspace-insight 的索引缓存与导读的中止表归各自的组合（RFC-294 S12 第二十六步）。
//
// 行为：同一次组合共用一份索引缓存，两次组合各有各的；导读的中止表由各自的组合持有，在一份里中止不影响另一份里同名的那一次。
// RFC-731：「哪个任务在生成、上次怎样结束」原来也在这份进程内状态里，现在是数据库里的一行；进程内只剩这张中止表。跨应用的取消见
// `rfc731-change-narrative-two-applications.test.ts`。
// 顶层没有单例由一般规则管（RFC-376 的模块级可变单例判据）。
import { describe, expect, test } from 'bun:test'
import { composeStructuralDeepIndexing } from '@/modules/workspace-insight/composition/structuralDeepIndexing'
import { createRunningNarratives } from '@/modules/workspace-insight/application/changeNarrativeRuns'
import { ScipIndexCache } from '@/modules/workspace-insight/infrastructure/deep/scipIndexCache'

describe('RFC-547 — 状态随组合走', () => {
  test('同一次组合共用一份索引缓存；两次组合各有各的', () => {
    const deep = composeStructuralDeepIndexing()
    const cache = deep.indexCache()
    expect(cache).toBeInstanceOf(ScipIndexCache)
    expect(deep.indexCache()).toBe(cache)
    expect(composeStructuralDeepIndexing().indexCache()).not.toBe(cache)
  })

  test('导读的中止表各自独立：在一份里中止，另一份里同名的那一次不停；准入中止时它跟着停', () => {
    const admission = new AbortController()
    const first = createRunningNarratives()
    const second = createRunningNarratives()
    const inFirst = first.start('a-1', admission.signal)
    const inSecond = second.start('a-1', admission.signal)
    first.abort('a-1')
    expect([inFirst.aborted, inSecond.aborted]).toEqual([true, false])
    admission.abort('application-work-closed')
    expect([inSecond.aborted, inSecond.reason]).toEqual([true, 'application-work-closed'])
  })
})
