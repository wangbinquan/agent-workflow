// RFC-310 T18 —— 两层确定性选择：员工与模板路由（design.md §3.8/§3.6）。
//
// 员工：explicit > assignment > selection-policy first-match，每级 0/1 个结果，
// 多义与无 fallback 都是显式阻断。一次动作处理哪些评论 / 门禁 / 失败不在这里：
// 那由各自的事实给出（feedbackLedger 的可选集、pipelineFacts、verificationFacts）。

import { evaluatePredicate, type MissionFactSnapshot } from '../../domain/facts'
import type { FactPredicate } from '../../domain/predicate'

// ------------------------------------------------------- employee selection

export interface EmployeeSelectionRule {
  readonly ruleId: string
  readonly when: readonly FactPredicate[]
  readonly employeeRef: string
}

export interface AdmissionAssignmentInput {
  readonly scope: 'repository' | 'repository-group' | 'global-default'
  readonly employeeRef: string | null
  readonly selectionRules: readonly EmployeeSelectionRule[] | null
  readonly executionPolicyRef: string | null
  readonly defaultRequirementSourceKey: string | null
}

export type EmployeeSelectionOutcome =
  | {
      readonly outcome: 'selected'
      readonly employeeRef: string
      readonly selectionMode: 'explicit' | 'assignment' | 'rule' | 'fallback'
      readonly matchedRuleId: string | null
      readonly indeterminateFact: null
    }
  | {
      readonly outcome: 'blocked'
      readonly reason: 'no-employee-match' | 'selection-indeterminate'
      readonly indeterminateFact: string | null
    }

/** §3.8：explicit > assignment.employee > assignment.selectionRules first-match > fallback。 */
export function resolveEmployeeSelection(input: {
  readonly explicitEmployeeRef: string | null
  readonly assignment: AdmissionAssignmentInput | null
  readonly explicitFallbackRef: string | null
  readonly snapshot: MissionFactSnapshot
}): EmployeeSelectionOutcome {
  if (input.explicitEmployeeRef !== null) {
    return {
      outcome: 'selected',
      employeeRef: input.explicitEmployeeRef,
      selectionMode: 'explicit',
      matchedRuleId: null,
      indeterminateFact: null,
    }
  }
  const assignment = input.assignment
  if (assignment !== null) {
    if (assignment.employeeRef !== null) {
      return {
        outcome: 'selected',
        employeeRef: assignment.employeeRef,
        selectionMode: 'assignment',
        matchedRuleId: null,
        indeterminateFact: null,
      }
    }
    for (const rule of assignment.selectionRules ?? []) {
      let matched = true
      for (const predicate of rule.when) {
        const r = evaluatePredicate(input.snapshot, predicate)
        if (r.value === 'indeterminate') {
          return {
            outcome: 'blocked',
            reason: 'selection-indeterminate',
            indeterminateFact: r.indeterminateFact,
          }
        }
        if (r.value === false) {
          matched = false
          break
        }
      }
      if (matched) {
        return {
          outcome: 'selected',
          employeeRef: rule.employeeRef,
          selectionMode: 'rule',
          matchedRuleId: rule.ruleId,
          indeterminateFact: null,
        }
      }
    }
  }
  if (input.explicitFallbackRef !== null) {
    return {
      outcome: 'selected',
      employeeRef: input.explicitFallbackRef,
      selectionMode: 'fallback',
      matchedRuleId: null,
      indeterminateFact: null,
    }
  }
  return { outcome: 'blocked', reason: 'no-employee-match', indeterminateFact: null }
}

// ---------------------------------------------------------- template routes

export interface CapabilityRouteRule {
  readonly ruleId: string
  readonly when: readonly FactPredicate[]
  readonly templateRef: string
}

export type TemplateRouteOutcome =
  | {
      readonly outcome: 'selected'
      readonly templateRef: string
      readonly matchedRuleId: string | null
    }
  | {
      readonly outcome: 'blocked'
      readonly reason: 'no-route-match' | 'route-indeterminate'
      readonly indeterminateFact: string | null
    }

/** 员工内 capability route first-match；fallback 必须显式（design §3.6）。 */
export function selectActionTemplate(input: {
  readonly rules: readonly CapabilityRouteRule[]
  readonly fallbackTemplateRef: string | null
  readonly snapshot: MissionFactSnapshot
}): TemplateRouteOutcome {
  for (const rule of input.rules) {
    let matched = true
    for (const predicate of rule.when) {
      const r = evaluatePredicate(input.snapshot, predicate)
      if (r.value === 'indeterminate') {
        return {
          outcome: 'blocked',
          reason: 'route-indeterminate',
          indeterminateFact: r.indeterminateFact,
        }
      }
      if (r.value === false) {
        matched = false
        break
      }
    }
    if (matched) {
      return { outcome: 'selected', templateRef: rule.templateRef, matchedRuleId: rule.ruleId }
    }
  }
  if (input.fallbackTemplateRef !== null) {
    return { outcome: 'selected', templateRef: input.fallbackTemplateRef, matchedRuleId: null }
  }
  return { outcome: 'blocked', reason: 'no-route-match', indeterminateFact: null }
}
