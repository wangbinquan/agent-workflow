// RFC-310 PR-4 T42/T49 —— AgentAttempt 的两级预算锁（§7.7 分类表）与 baseline ref 编码。
//
// RFC-735：状态转移表（`checkAttemptTransition`）与结构化反馈 schema 从未被生产读取，随名字删除；
// 「已结算的 attempt 不再被收取」与「重试 prompt 带上一次的拒绝原因」由
// `rfc310-pr4-orchestrator.test.ts` 在生产的收取路径上断言。

import { describe, expect, test } from 'bun:test'

import {
  encodeAgentAttemptBaselineRef,
  nonceDigestOf,
  planNextAttempt,
} from '../src/modules/development-automation/domain/agentAttempt'

describe('rfc310 pr4 — attempt budgets and refs', () => {
  test('protocol failures retry same-session until the budget, then go fresh with attemptSeq reset', () => {
    const budget = { sameSession: 2, freshSession: 1 }
    expect(planNextAttempt({ failure: 'protocol', budget, rerunSeq: 0, attemptSeq: 0 })).toEqual({
      kind: 'same-session',
      rerunSeq: 0,
      attemptSeq: 1,
    })
    expect(planNextAttempt({ failure: 'protocol', budget, rerunSeq: 0, attemptSeq: 2 })).toEqual({
      kind: 'fresh-session',
      rerunSeq: 1,
      attemptSeq: 0,
    })
    expect(planNextAttempt({ failure: 'protocol', budget, rerunSeq: 1, attemptSeq: 2 })).toEqual({
      kind: 'exhausted',
      blockCode: 'agent-contract-exhausted',
    })
  })

  test('boundary violations never retry same-session', () => {
    const budget = { sameSession: 5, freshSession: 1 }
    expect(
      planNextAttempt({ failure: 'boundary-violation', budget, rerunSeq: 0, attemptSeq: 0 }),
    ).toEqual({ kind: 'fresh-session', rerunSeq: 1, attemptSeq: 0 })
    expect(
      planNextAttempt({ failure: 'boundary-violation', budget, rerunSeq: 1, attemptSeq: 0 }),
    ).toEqual({ kind: 'exhausted', blockCode: 'agent-contract-exhausted' })
  })

  test('evidence-unavailable and superseded are forbidden outright', () => {
    const budget = { sameSession: 5, freshSession: 5 }
    expect(
      planNextAttempt({ failure: 'evidence-unavailable', budget, rerunSeq: 0, attemptSeq: 0 }),
    ).toEqual({ kind: 'forbidden', blockCode: 'evidence-unavailable' })
    expect(planNextAttempt({ failure: 'superseded', budget, rerunSeq: 0, attemptSeq: 0 })).toEqual({
      kind: 'forbidden',
      blockCode: 'attempt-superseded',
    })
  })

  test('baseline composite ref carries the snapshot, the seed and the prior change sets', () => {
    const baseline = {
      repositorySnapshotRef: 'git:' + 'a'.repeat(40),
      seedChangeRef: 'seed-1',
      priorChangeSetRefs: ['cs-1', 'cs-2'],
    }
    const ref = encodeAgentAttemptBaselineRef(baseline)
    expect(ref.startsWith('ab1:')).toBe(true)
    expect(JSON.parse(Buffer.from(ref.slice('ab1:'.length), 'base64url').toString('utf8'))).toEqual(
      baseline,
    )
  })

  test('nonce ledger form is a digest', () => {
    expect(nonceDigestOf('nonce-0123456789abcdef')).toMatch(/^[0-9a-f]{64}$/)
  })
})
