// RFC-547 — workspace-insight 的索引缓存与叙述状态归各自的组合（RFC-294 S12 第二十六步）。
//
// 行为：同一次组合共用一份索引缓存，两次组合各有各的；叙述状态由各自的组合持有，一份状态里的生成中记录不影响另一份。
// 顶层没有单例由一般规则管（RFC-376 的模块级可变单例判据）。
import { describe, expect, test } from 'bun:test'
import { composeStructuralDeepIndexing } from '@/modules/workspace-insight/composition/structuralDeepIndexing'
import {
  createChangeNarrativeState,
  getChangeNarrativeStatus,
} from '@/modules/workspace-insight/application/changeNarrative'
import type { CodeReviewArtifactStore } from '@/modules/workspace-insight/application/ports/codeReviewArtifacts'
import { ScipIndexCache } from '@/modules/workspace-insight/infrastructure/deep/scipIndexCache'

describe('RFC-547 — 状态随组合走', () => {
  test('同一次组合共用一份索引缓存；两次组合各有各的', () => {
    const deep = composeStructuralDeepIndexing()
    const cache = deep.indexCache()
    expect(cache).toBeInstanceOf(ScipIndexCache)
    expect(deep.indexCache()).toBe(cache)
    expect(composeStructuralDeepIndexing().indexCache()).not.toBe(cache)
  })

  test('叙述状态各自独立：一份里的生成中记录不影响另一份', async () => {
    const artifacts = { readNarrative: async () => null } as unknown as CodeReviewArtifactStore
    const first = createChangeNarrativeState()
    const second = createChangeNarrativeState()
    expect(first.generating).not.toBe(second.generating)
    first.generating.set('t-1', { startedAt: 7, promise: Promise.resolve() })
    expect(await getChangeNarrativeStatus(first, 't-1', artifacts)).toEqual({
      status: 'generating',
      startedAt: 7,
    })
    expect(await getChangeNarrativeStatus(second, 't-1', artifacts)).toBeNull()
  })
})
