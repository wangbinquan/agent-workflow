import type {
  GraphDesignDocument,
  GraphMrFact,
  GraphObligationV2,
  GraphSource,
} from '@agent-workflow/shared'

export type CandidateCheck = Extract<GraphObligationV2, { stage: 'candidate' }>
export type MrCheck = Extract<GraphObligationV2, { stage: 'mergeRequest' }>
export const factNames: Record<GraphMrFact, [string, string]> = {
  'current-pipeline': ['当前提交的流水线', 'Current pipeline'],
  'first-failure': ['首次流水线失败', 'First pipeline failed'],
  repair: ['修复及后继提交', 'Repair and next commit'],
  'retained-evidence': ['首次流水线产物可读', 'First run artifacts retained'],
  'single-mr': ['交付期间只有一个 MR', 'One MR throughout delivery'],
  merged: ['已合入', 'Merged'],
  'merged-or-closed': ['已合入或关闭', 'Merged or closed'],
}
export const observationScope = (fact: GraphMrFact) =>
  fact === 'current-pipeline'
    ? ('head' as const)
    : fact === 'single-mr'
      ? ('delivery' as const)
      : ('event' as const)
export function createMrCheck(item: GraphObligationV2, fact: GraphMrFact): MrCheck {
  return {
    ...item,
    stage: 'mergeRequest',
    verification: {
      kind: 'mr',
      fact,
      scope: observationScope(fact),
      method: 'care',
      instructions: '',
      requiredEvidence: '',
    },
  }
}
export function sourceName(source: GraphSource, zh: boolean) {
  switch (source.kind) {
    case 'material':
      return !zh &&
        source.id === 'request-material' &&
        source.label === '完整原始需求与参考材料清单'
        ? 'Original requirement and reference materials'
        : source.label
    case 'code':
      return source.path + ' · ' + source.commitSha.slice(0, 9)
    case 'clarify':
      return [
        source.questionId,
        source.answer?.selectedOptionLabels.join(' '),
        source.answer?.customText ?? source.originalAnswer,
      ]
        .filter(Boolean)
        .join(' · ')
    case 'review':
      return source.receiptId + ' · ' + source.decision
    case 'model':
      return (zh ? '模型推断' : 'Model inference') + ' · ' + source.invocationRef
    case 'evidence':
      return source.artifactRef
  }
}
export function splitGraphCheck(
  document: GraphDesignDocument,
  item: CandidateCheck,
  candidate: string,
  observations: MrCheck[],
) {
  if (!observations.length || !candidate.trim() || observations.some((o) => !o.statement.trim()))
    throw new Error('graph-incomplete-split')
  const original = { id: item.id, revision: item.revision, statement: item.statement }
  const check: CandidateCheck = {
    ...item,
    statement: candidate.trim(),
    expectation: { ...item.expectation, expected: candidate.trim() },
    splitFrom: original,
    verification:
      item.verification.kind === 'manual'
        ? { ...item.verification, when: null, instructions: candidate.trim() }
        : item.verification,
  }
  const rows = [check, ...observations.map((o) => ({ ...o, splitFrom: original }))]
  for (const row of rows) delete row.confirmation
  document.obligations = document.obligations.flatMap((o) => (o.id === item.id ? rows : [o]))
  for (const element of document.elements) {
    if (element.kind === 'requirement' && item.elementIds.includes(element.id))
      element.obligationIds.push(...observations.map((o) => o.id))
  }
}
