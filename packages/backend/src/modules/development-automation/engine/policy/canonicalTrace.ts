// RFC-310 T12 —— DecisionReceipt canonical core（design.md §4.6）。
//
// 可回放性的字节合同：`canonicalDigest` 只覆盖
// policy/employee/facts/work-set/guard trace/rule trace/selected decision 的
// canonical core；receipt id 与 decidedAt 不参与——时钟与数据库 id 不得混进
// 确定性结论。

import { canonicalDigest } from '../../domain/canonicalJson'
import type { NextDecision } from '../../domain/decision'
import type { GuardTraceNode, RuleTraceNode } from './evaluatePolicy'

export interface DecisionCanonicalCore {
  readonly policyRef: string
  readonly employeeRef: string | null
  readonly factDigest: string
  readonly workSetDigest: string | null
  readonly guardTrace: readonly GuardTraceNode[]
  readonly ruleTrace: readonly RuleTraceNode[]
  readonly selected: NextDecision
}

export function canonicalDecisionDigest(core: DecisionCanonicalCore): string {
  return canonicalDigest(core)
}
