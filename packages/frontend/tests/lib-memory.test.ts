// RFC-041 PR4 — pure helpers in lib/memory.ts.
//
// Locks in the i18n keys returned by promoteActionToLabel and the
// four-bucket grouping shape so any future rename of the keys (or
// reshuffle of buckets) trips this guard before reaching the UI tests.
//
// RFC-746 B: without a reference the label used to be "Conflicts with ?". It is
// a sentence of its own now, so the case that expected the "?" expects that.

import { describe, expect, test } from 'vitest'
import type { Memory, MemorySummary } from '@agent-workflow/shared'
import {
  buildConflictCompare,
  formatMemoryRow,
  groupCandidatesByScope,
  promoteActionToLabel,
  replacementObstacle,
  sortByRecency,
  sourceKindLabel,
} from '@/lib/memory'

function summary(overrides: Partial<MemorySummary> = {}): MemorySummary {
  return {
    id: 'mem_01',
    scopeType: 'workflow',
    scopeId: 'wf_x',
    title: 'Default',
    status: 'approved',
    tags: [],
    approvedAt: 1000,
    version: 1,
    distillAction: null,
    fusedIntoSkillId: null,
    ...overrides,
  }
}

describe('promoteActionToLabel', () => {
  test('new returns the new i18n key with empty params', () => {
    expect(promoteActionToLabel('new', null)).toEqual({
      i18nKey: 'memory.distillAction.new',
      params: {},
    })
  })

  test('update_of / duplicate_of / conflict_with include ref id in params', () => {
    expect(promoteActionToLabel('update_of', 'mem_42')).toEqual({
      i18nKey: 'memory.distillAction.updateOf',
      params: { id: 'mem_42' },
    })
    expect(promoteActionToLabel('duplicate_of', 'mem_43')).toEqual({
      i18nKey: 'memory.distillAction.duplicateOf',
      params: { id: 'mem_43' },
    })
    expect(promoteActionToLabel('conflict_with', 'mem_44')).toEqual({
      i18nKey: 'memory.distillAction.conflictWith',
      params: { id: 'mem_44' },
    })
  })

  test.each([null, undefined])(
    'without a reference (%s) each action has a sentence that asks for no id',
    (reference) => {
      expect(promoteActionToLabel('update_of', reference)).toEqual({
        i18nKey: 'memory.distillAction.updateOfUnknown',
        params: {},
      })
      expect(promoteActionToLabel('duplicate_of', reference)).toEqual({
        i18nKey: 'memory.distillAction.duplicateOfUnknown',
        params: {},
      })
      expect(promoteActionToLabel('conflict_with', reference)).toEqual({
        i18nKey: 'memory.distillAction.conflictWithUnknown',
        params: {},
      })
    },
  )
})

describe('replacementObstacle', () => {
  const candidate = { scopeType: 'agent', scopeId: 'agent-1' } as const

  test.each([
    ['approved', null],
    ['archived', 'archived'],
    ['superseded', 'superseded'],
    ['fused', 'fused'],
    ['candidate', 'not-in-use'],
    ['rejected', 'not-in-use'],
  ] as const)('a memory of the same scope that is %s: %s', (status, obstacle) => {
    expect(replacementObstacle({ ...candidate, status }, candidate)).toBe(obstacle)
  })

  test.each([
    { scopeType: 'agent', scopeId: 'agent-2' },
    { scopeType: 'workflow', scopeId: 'agent-1' },
    { scopeType: 'global', scopeId: null },
  ] as const)('one in use for $scopeType $scopeId is in another scope', (scope) => {
    expect(replacementObstacle({ ...scope, status: 'approved' }, candidate)).toBe('other-scope')
  })

  test('two global ones share their scope', () => {
    const scope = { scopeType: 'global', scopeId: null } as const
    expect(replacementObstacle({ ...scope, status: 'approved' }, scope)).toBeNull()
  })

  test('one that is no longer in use is not told apart by its scope', () => {
    const elsewhere = { scopeType: 'global', scopeId: null, status: 'archived' } as const
    expect(replacementObstacle(elsewhere, candidate)).toBe('archived')
  })
})

describe('groupCandidatesByScope', () => {
  test('partitions rows into 4 scope buckets', () => {
    const rows: MemorySummary[] = [
      summary({ id: 'a1', scopeType: 'agent', scopeId: 'a' }),
      summary({ id: 'w1', scopeType: 'workflow', scopeId: 'w' }),
      summary({ id: 'r1', scopeType: 'repo', scopeId: 'r' }),
      summary({ id: 'g1', scopeType: 'global', scopeId: null }),
      summary({ id: 'a2', scopeType: 'agent', scopeId: 'a' }),
    ]
    const grouped = groupCandidatesByScope(rows)
    expect(grouped.agent.map((m) => m.id)).toEqual(['a1', 'a2'])
    expect(grouped.workflow.map((m) => m.id)).toEqual(['w1'])
    expect(grouped.repo.map((m) => m.id)).toEqual(['r1'])
    expect(grouped.global.map((m) => m.id)).toEqual(['g1'])
  })

  test('empty input → 5 empty buckets', () => {
    // RFC-248 把 scope 从 4 种扩到 5 种（新增 repo_group：绑在仓库组上的记忆，
    // 用组启动的任务会连同组内各成员仓的 repo 记忆一起注入）。这条断言故意用
    // 全等而不是子集匹配——桶少一个就意味着某一档记忆在 UI 上整档消失。
    const grouped = groupCandidatesByScope([])
    expect(grouped).toEqual({ agent: [], workflow: [], repo: [], repo_group: [], global: [] })
  })
})

describe('formatMemoryRow', () => {
  test('returns scope label key and pass-through fields', () => {
    const row = formatMemoryRow(
      summary({
        id: 'mem_99',
        scopeType: 'agent',
        title: 'Prefer plural collections',
        tags: ['api-naming'],
        approvedAt: 1700000000000,
      }),
    )
    expect(row).toEqual({
      id: 'mem_99',
      scopeLabelKey: 'memory.scope.agent',
      title: 'Prefer plural collections',
      tags: ['api-naming'],
      approvedAt: 1700000000000,
    })
  })
})

describe('sourceKindLabel', () => {
  test('maps each kind to its i18n key', () => {
    expect(sourceKindLabel('clarify')).toBe('memory.candidate.source.clarify')
    expect(sourceKindLabel('review')).toBe('memory.candidate.source.review')
    expect(sourceKindLabel('feedback')).toBe('memory.candidate.source.feedback')
    expect(sourceKindLabel('manual')).toBe('memory.candidate.source.manual')
  })
})

describe('sortByRecency', () => {
  test('sorts by approvedAt DESC and falls back to createdAt', () => {
    const rows = [
      { id: 'a', approvedAt: null, createdAt: 200 },
      { id: 'b', approvedAt: 100, createdAt: 50 },
      { id: 'c', approvedAt: 300, createdAt: 1 },
    ]
    const sorted = sortByRecency(rows)
    expect(sorted.map((r) => r.id)).toEqual(['c', 'a', 'b'])
  })
})

describe('buildConflictCompare', () => {
  test('emits stable left=existing / right=candidate slots', () => {
    const existing = mem({ id: 'old', title: 'Existing rule', bodyMd: 'old body', tags: ['t1'] })
    const candidate = mem({
      id: 'new',
      title: 'Refined rule',
      bodyMd: 'new body',
      tags: ['t1', 't2'],
    })
    const cmp = buildConflictCompare(existing, candidate)
    expect(cmp.left.id).toBe('old')
    expect(cmp.right.id).toBe('new')
    expect(cmp.left.tags).toEqual(['t1'])
    expect(cmp.right.tags).toEqual(['t1', 't2'])
  })
})

function mem(overrides: Partial<Memory>): Memory {
  return {
    id: overrides.id ?? 'mem_01',
    scopeType: 'workflow',
    scopeId: 'wf_x',
    title: overrides.title ?? 'X',
    bodyMd: overrides.bodyMd ?? 'body',
    tags: overrides.tags ?? [],
    status: 'approved',
    sourceKind: 'clarify',
    sourceEventId: null,
    sourceTaskId: null,
    distillJobId: null,
    distillAction: null,
    supersedesId: null,
    supersededById: null,
    approvedByUserId: null,
    approvedAt: 1000,
    createdAt: 500,
    version: 1,
    fusedIntoSkillId: null,
  }
}
