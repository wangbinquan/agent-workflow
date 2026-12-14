import {
  defaultEvaluationPolicy,
  EvaluationSpecSchema,
  type EvaluationCase,
  type EvaluationSpec,
  type EvaluationVariantKey,
  type EvaluationFactsSnapshot,
  type EvaluationVerdictInput,
  type ReviewRunPlan,
  type ReviewRunReceipt,
} from '@agent-workflow/shared'
import {
  buildEvaluationPreview,
  type EvaluationInputs,
} from '@/modules/task-execution/domain/evaluationPreview'
import { reviewDigest } from '@/modules/task-execution/domain/reviewExperiment'
import {
  newEvaluation,
  nextExecution,
  recordReceipt,
  evaluationFacts,
  retryEvaluation,
  judge,
} from '@/modules/task-execution/domain/workflowEvaluation'
import { method, taskTarget, settled, prepared } from './reviewExperiment'

export const baseline = method('A', 'model-20261201', 'slow extra step')
export const modelUpgrade = method('B', 'model-20261208', 'slow extra step')
export function cases(n: number): EvaluationCase[] {
  return Array.from({ length: n }, (_, i) => {
    const key = 'Q' + (i + 1)
    return {
      key,
      title: 'Question ' + key,
      target: { taskId: key, repoId: 'repo', paths: ['main.ts'] },
      input: 'Review input ' + key,
      scenario: 'Delivery ' + key,
      family: key,
      partition: 'holdout' as const,
      relation: 'new' as const,
      usedForTuning: false,
      preFixVerified: true,
      oracle: {
        version: 1,
        owner: 'author',
        applies: 'All deliveries',
        basis: 'Independent specification ' + key,
        normal: i >= 2,
        issues:
          i >= 2
            ? []
            : [
                {
                  id: 'critical-' + key,
                  severity: 'critical' as const,
                  description: 'Only visible to the reviewer ' + key,
                },
              ],
        requiredChecks: [],
      },
    }
  })
}
export function spec(n = 4, keys = 'AB'): EvaluationSpec {
  return EvaluationSpecSchema.parse({
    name: 'Evaluate deliveries',
    datasetId: 'delivery',
    datasetRevision: 1,
    reviewerId: 'reviewer',
    template: keys === 'AB' ? 'change' : keys === 'AC' ? 'combined' : 'upgrade',
    declared: keys === 'AB' ? ['model'] : ['model', 'prompt'],
    cases: cases(n),
    policy: defaultEvaluationPolicy(),
    variants: [...keys].map((key) => {
      const { id, digest, revision } =
        key === 'A' || key === 'D' ? baseline.method : modelUpgrade.method
      return {
        key,
        method: { id, revision, digest },
        add: '',
        remove: key === 'C' || key === 'D' ? 'slow extra step' : '',
      }
    }),
  })
}
export function material(key: string) {
  const content = 'const sample = "' + key + '"'
  return {
    target: taskTarget(key, ['main.ts']),
    files: [{ path: 'main.ts', content, digest: reviewDigest(content) }],
  }
}
export function setup(value: EvaluationSpec): EvaluationInputs {
  return {
    cases: value.cases.map((item) => ({ item, ...material(item.key) })),
    methods: value.variants.map((variant) => ({
      variant,
      selected: variant.method.id === 'A' ? baseline : modelUpgrade,
      prices: [
        {
          model: variant.method.id === 'A' ? 'model-20261201' : 'model-20261208',
          runtime: variant.method.id,
          priceId: 'price-1',
          maxRate: 0.0001,
        },
      ],
    })),
  }
}
export function receipt(
  plan: ReviewRunPlan,
  n: number,
  key: EvaluationVariantKey,
  retry = false,
): ReviewRunReceipt {
  const hit = n === 2 || (n === 1 && key !== 'A') || (n === 3 && key === 'B')
  const timed = n === 4 && key === 'B' && !retry
  return settled(plan, {
    modelCost: retry ? 2 : key === 'B' ? (timed ? 1 : 3) : 3,
    state: timed ? 'timeout' : 'completed',
    output: timed
      ? null
      : {
          schemaVersion: 1,
          sampleId: plan.sampleId,
          status: 'completed',
          actual: hit ? 'check' : 'no findings',
          checks: [],
          artifacts: [],
          findings: hit ? [{ id: 'f', text: 'delivery not sent' }] : [],
        },
  })
}
export function verdict(
  reviewId: string,
  n: number,
  hit: boolean,
  version = 1,
): EvaluationVerdictInput {
  return {
    requestId: 'judge-' + reviewId,
    reviewId,
    oracleVersion: version,
    expectedSequence: 0,
    reason: '',
    basis: 'Read contract',
    abstain: false,
    humanMs: 1200,
    matches: hit && n < 3 ? [{ findingId: 'f', issueId: 'critical-Q' + n }] : [],
    falsePositives: hit && n === 3 ? ['f'] : [],
    unresolved: [],
  }
}
export function handCalculation(retry = false, value = spec()): EvaluationFactsSnapshot {
  const built = buildEvaluationPreview(value, setup(value), [])
  if (built.preview.blockers.length) throw Error(JSON.stringify(built.preview.blockers))
  const row = newEvaluation('batch', 'author', value, built.preview, built.series, 100)
  let n = 0
  const allocate = () => ({ nonce: 'nonce' + n, taskId: 'task' + n++, now: 101 + n })
  function finish(id: string) {
    const c = row.cells.find((c) => c.id === id)!,
      a = c.attempts.at(-1)!
    const plan = {
      ...prepared(a.receipt.taskId!, 'sample', taskTarget(c.caseKey)),
      method: row.preview.variants.find((v) => v.key === c.variant)!.method,
    }
    recordReceipt(
      row,
      id,
      a.receipt,
      receipt(plan, Number(c.caseKey.slice(1)), c.variant, a.number > 1),
      n + 120,
    )
  }
  for (let j = 0; j < row.cells.length; j++) finish(nextExecution(row, allocate())!)
  if (retry) {
    const c = row.cells.find((c) => c.variant === 'B' && c.caseKey === 'Q4')!
    retryEvaluation(row, c.id, 1, 'author', allocate())
    finish(c.id)
  }
  for (const c of row.cells) {
    for (const a of c.attempts)
      if (a.receipt.output)
        judge(
          row,
          verdict(a.reviewId, Number(c.caseKey.slice(1)), !!a.receipt.output.findings.length),
          'reviewer',
          500 + n++,
        )
  }
  return evaluationFacts(row)
}
