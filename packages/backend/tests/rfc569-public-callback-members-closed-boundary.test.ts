// RFC-569 — 终态工作区回收策略（RFC-294 S9 第二十四步）。
//
// 行为：策略只在 `done` / `canceled` 被询问、入参原样交给它、结果原样交回；抛错时不回收；“永不回收”策略的结果。
// webhook 策略的判定由 `rfc370-terminal-workspace-policy-query` 等覆盖；public 合同上没有回调成员由一般规则管（public 面的偏差计数为零）。
import { describe, expect, test } from 'bun:test'
import type {
  TerminalWorkspacePruneCandidate,
  TerminalWorkspacePrunePolicy,
} from '../src/modules/task-execution/domain/terminalWorkspacePrune'
import {
  neverPruneTerminalWorkspaces,
  resolveTerminalWorkspacePruneDecision,
} from '../src/modules/task-execution/infrastructure/terminalWorkspacePrune'

describe('RFC-569 —— 回收策略的行为', () => {
  const row: TerminalWorkspacePruneCandidate = {
    taskId: 'task-1',
    spaceKind: 'remote',
    workspacePruningAt: null,
    workspacePruneCause: null,
    workspacePrunedAt: null,
  }

  test('只在 done / canceled 询问策略，入参原样交给它，结果原样交回', async () => {
    const asked: unknown[] = []
    const policy: TerminalWorkspacePrunePolicy = {
      async decide(candidate, to) {
        asked.push([candidate, to])
        return { prune: true, cause: 'webhook-terminal' }
      },
    }
    for (const to of ['running', 'failed', 'interrupted', 'awaiting_review'] as const)
      expect(await resolveTerminalWorkspacePruneDecision(policy, row, to)).toEqual({ prune: false })
    expect(asked).toEqual([])
    expect(await resolveTerminalWorkspacePruneDecision(policy, row, 'done')).toEqual({
      prune: true,
      cause: 'webhook-terminal',
    })
    expect(await resolveTerminalWorkspacePruneDecision(policy, row, 'canceled')).toEqual({
      prune: true,
      cause: 'webhook-terminal',
    })
    expect(asked).toEqual([
      [row, 'done'],
      [row, 'canceled'],
    ])
  })

  test('策略抛错（同步抛或拒绝）时不回收', async () => {
    const rejecting: TerminalWorkspacePrunePolicy = {
      decide: async () => {
        throw new Error('corrupt config')
      },
    }
    const throwing: TerminalWorkspacePrunePolicy = {
      decide() {
        throw new Error('corrupt config')
      },
    }
    expect(await resolveTerminalWorkspacePruneDecision(rejecting, row, 'done')).toEqual({
      prune: false,
    })
    expect(await resolveTerminalWorkspacePruneDecision(throwing, row, 'canceled')).toEqual({
      prune: false,
    })
  })

  test('“永不回收”策略：不回收，对象冻结', async () => {
    expect(await neverPruneTerminalWorkspaces.decide(row, 'done')).toEqual({ prune: false })
    expect(await neverPruneTerminalWorkspaces.decide(row, 'canceled')).toEqual({ prune: false })
    expect(Object.isFrozen(neverPruneTerminalWorkspaces)).toBe(true)
  })
})
