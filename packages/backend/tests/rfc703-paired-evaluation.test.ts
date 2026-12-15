// RFC-703 UX audit. Extra judgments must not buy adoption or obscure a first-attempt timeout.
import { expect, test, describe } from 'bun:test'
import {
  EvaluationReportQuerySchema,
  type EvaluationFactsSnapshot,
  type EvaluationReportQuery,
} from '@agent-workflow/shared'
import { projectEvaluation } from '@/modules/run-observability/domain/evaluationReport'
import {
  buildEvaluationPreview,
  type EvaluationInputs,
} from '@/modules/task-execution/domain/evaluationPreview'
import { spec, setup, handCalculation } from './helpers/workflowEvaluation'
import { method, source, manual, taskTarget } from './helpers/reviewExperiment'

const report = (data: EvaluationFactsSnapshot, query: Partial<EvaluationReportQuery> = {}) =>
  projectEvaluation(data, EvaluationReportQuerySchema.parse(query))
describe('RFC-703 paired MR fixture · independent arithmetic in plan §3', () => {
  test('a lower miss count is not a positive verdict, one new false positive and one timeout remain', () => {
    const data = handCalculation()
    const r = report(data)
    expect(r.planned).toBe(4)
    expect(r.complete).toBe(3)
    expect(r.decision).toBe('do-not-adopt')
    expect(r.reasons).toContain('false-positive-regression')
    expect(r.reasons).toContain('pairs-short')
    expect(r.metrics[0]).toMatchObject({
      criticalFound: 1,
      criticalTotal: 2,
      normalFalsePositives: 0,
      normalTotal: 2,
      firstQualified: 3,
      planned: 4,
      totalCost: 12,
      firstUnitCost: 4,
    })
    expect(r.metrics[1]).toMatchObject({
      criticalFound: 2,
      criticalTotal: 2,
      normalFalsePositives: 1,
      normalTotal: 1,
      firstQualified: 2,
      firstUnknown: 1,
      totalCost: 10,
      firstUnitCost: 5,
      timeouts: 1,
    })
    expect(r.differences).toMatchObject({
      criticalMisses: -1,
      falsePositives: 1,
      additionalFalsePositives: 1,
    })
    const paired = report(data, { scope: 'paired' })
    expect(paired.metrics[0]).toMatchObject({
      normalFalsePositives: 0,
      normalTotal: 1,
      pairedCost: 9,
      inScope: 3,
      firstUnitCost: 4,
    })
    expect(paired.metrics[1]).toMatchObject({
      normalFalsePositives: 1,
      normalTotal: 1,
      totalCost: 9,
      firstUnitCost: 5,
    })
    expect(paired.rows.find((s) => s.variant === 'B' && s.caseKey === 'Q4')).toMatchObject({
      reason: 'timeout',
      paired: false,
      quality: 'unknown',
    })
    expect(paired.decision).toBe(r.decision)
  })
  test('a tolerated false positive cannot cancel a required failure or a missing result', () => {
    const s = spec(3)
    s.policy.maxAdditionalFalsePositives = 1
    s.cases[2]!.oracle.requiredChecks = ['must-notify']
    const data = handCalculation(false, s)
    const arm = (key: 'A' | 'B') =>
      data.cells.find((c) => c.caseKey === 'Q3' && c.variant === key)!.attempts[0]!
    const pass = { id: 'must-notify', passed: true, observation: 'sent' }
    arm('A').receipt.output!.checks.push(pass)
    const candidate = arm('B').receipt.output!
    const row = () => report(data).rows.find((r) => r.variant === 'B' && r.caseKey === 'Q3')
    expect(row()).toMatchObject({
      quality: 'failed',
      missingChecks: ['must-notify'],
      falsePositives: ['f'],
    })
    expect(report(data).reasons).toContain('missing-check')
    expect(report(data).decision).toBe('insufficient')
    candidate.checks.push({ ...pass, passed: false, observation: 'not sent' })
    expect(row()).toMatchObject({ failedChecks: ['must-notify'], falsePositives: ['f'] })
    expect(report(data).reasons).toContain('required-regression')
    expect(report(data).decision).toBe('do-not-adopt')
    data.policy.maxAdditionalFalsePositives = 0
    expect(report(data).reasons).toEqual(
      expect.arrayContaining(['required-regression', 'false-positive-regression']),
    )
    data.policy.maxAdditionalFalsePositives = 1
    candidate.checks = [pass]
    expect(report(data).decision).toBe('consider')
  })
  test('dropping a required issue is a regression even when the baseline also raised a false alarm', () => {
    const s = spec(2)
    s.cases[0]!.oracle.issues[0]!.severity = 'required'
    const data = handCalculation(false, s)
    const arm = (key: 'A' | 'B') =>
      data.cells.find((c) => c.caseKey === 'Q1' && c.variant === key)!.attempts[0]!
    const a = arm('A'),
      b = arm('B')
    a.receipt.output!.findings = [
      { id: 'f', text: 'delivery missing' },
      { id: 'fp', text: 'duplicate' },
    ]
    a.verdicts[0]!.matches = [{ findingId: 'f', issueId: 'critical-Q1' }]
    a.verdicts[0]!.falsePositives = ['fp']
    b.receipt.output!.findings = []
    b.verdicts[0]!.matches = []
    const r = report(data)
    expect(r.reasons).toContain('required-regression')
    expect(r.effects.holdout.outcome).toBe('regression')
    expect(r.decision).toBe('do-not-adopt')
  })
  test('qualifications gained and lost on different normal cases must net out before adoption', () => {
    const data = handCalculation(false, spec(3))
    for (const sample of data.samples) {
      sample.oracle.normal = true
      sample.oracle.issues = []
    }
    function setAlarms(left: string[], right: string[], allowed: number) {
      data.policy.maxAdditionalFalsePositives = allowed
      for (const c of data.cells) {
        const a = c.attempts[0]!
        const hit = (c.variant === 'A' ? left : right).includes(c.caseKey)
        a.receipt.output!.findings = hit ? [{ id: 'f', text: 'false alarm' }] : []
        a.verdicts[0]!.matches = []
        a.verdicts[0]!.falsePositives = hit ? ['f'] : []
      }
      return report(data)
    }
    const tied = setAlarms(['Q1'], ['Q2'], 1)
    expect(tied.metrics.map((m) => [m.firstQualified, m.firstUnitCost, m.humanMs])).toEqual([
      [2, 4.5, 3600],
      [2, 4.5, 3600],
    ])
    expect(tied.effects.holdout).toMatchObject({
      complete: 3,
      improved: 1,
      regressed: 1,
      outcome: 'no-gain',
    })
    expect(tied.decision).toBe('insufficient')
    expect(tied.reasons).toContain('no-gain')
    const loss = setAlarms(['Q1'], ['Q2', 'Q3'], 2)
    expect(loss.effects.holdout).toMatchObject({
      improved: 1,
      regressed: 2,
      outcome: 'insufficient',
    })
    expect(loss.reasons).toContain('qualification-regression')
    expect(loss.decision).toBe('insufficient')
    for (const cell of data.cells.filter((c) => c.variant === 'B'))
      cell.attempts[0]!.receipt.modelCost = 0.01
    expect(report(data, { scope: 'paired', attempt: 'final' }).decision).toBe('insufficient')
    expect(setAlarms(['Q1'], ['Q2', 'Q3'], 0).decision).toBe('do-not-adopt')
    for (const cell of data.cells) cell.attempts[0]!.receipt.modelCost = 3
    expect(setAlarms(['Q1', 'Q2'], ['Q3'], 1)).toMatchObject({
      decision: 'consider',
      effects: { holdout: { improved: 2, regressed: 1, outcome: 'gain' } },
    })
  })
  test('only independent first-attempt gains can support adoption, even when drilling down', () => {
    const s = spec(2)
    s.policy.minPairs = 2
    Object.assign(s.cases[0]!, {
      partition: 'development',
      relation: 'original',
      usedForTuning: true,
    })
    const data = handCalculation(false, s)
    const r = report(data)
    expect(r.effects.development).toMatchObject({ outcome: 'gain', complete: 1 })
    expect(r.effects.holdout).toMatchObject({ outcome: 'no-gain', complete: 1, families: 1 })
    expect(r.reasons).toContain('no-holdout-gain')
    expect(r.decision).toBe('insufficient')
    const held = report(data, { sample: 'holdout', attempt: 'final', scope: 'paired' })
    expect(held.differences.firstQualified).toBe(0)
    expect(held.effects).toEqual(r.effects)
    expect(held.decision).toBe(r.decision)
    const b = data.cells.find((c) => c.caseKey === 'Q2' && c.variant === 'B')!.attempts[0]!
    b.receipt.modelCost = 2
    expect(report(data).effects.holdout.outcome).toBe('gain')
    expect(report(data).decision).toBe('consider')
    b.receipt.modelCost = 3
    data.samples[0]!.partition = 'exploratory'
    expect(report(data).effects.development.outcome).toBe('insufficient')
    expect(report(data).decision).toBe('insufficient')
  })
  test('comparable review time excludes supplemental edits on either arm, while actual effort is retained', () => {
    const v = spec(3)
    v.cases = [v.cases[2]!]
    const data = handCalculation(false, v)
    for (const c of data.cells) {
      const a = c.attempts[0]!
      a.receipt.modelCost = c.variant === 'A' ? 0.055753 : 0.056713
      a.receipt.output!.findings = []
      const j = a.verdicts[0]!
      j.falsePositives = []
      j.humanMs = 12000
    }
    for (const c of data.cells) {
      const a = c.attempts[0]!,
        j = a.verdicts[0]!
      a.verdicts = [
        { ...j, humanMs: 4000 },
        { ...j, sequence: 2 },
      ]
      expect(report(data).reasons).toContain('no-gain')
      expect(report(data).metrics.find((m) => m.key === c.variant)?.humanMs).toBe(16000)
      expect(report(data).basis.timePairs).toBe(0)
      a.verdicts = [j]
    }
    const right = data.cells.find((c) => c.variant === 'B')!.attempts[0]!
    right.verdicts[0]!.humanMs = 8000
    expect(report(data).decision).toBe('consider')
    expect(report(data).basis).toMatchObject({ timePairs: 1, reviewMs: [12000, 8000] })
    const balanced = structuredClone(data)
    for (const cell of data.cells) {
      const repeat = structuredClone(cell)
      repeat.id += '-repeat'
      repeat.repeat = 2
      const reviews = repeat.attempts[0]!.verdicts
      reviews[0]!.humanMs = cell.variant === 'A' ? 8000 : 12000
      if (cell.variant === 'B') reviews.push({ ...reviews[0]!, humanMs: 4000, sequence: 2 })
      balanced.cells.push(repeat)
    }
    expect(report(balanced).reasons).toContain('no-gain')
    expect(report(balanced).basis).toMatchObject({ complete: 2, timePairs: 1 })
    right.verdicts[0]!.humanMs = null
    expect(report(data).reasons).toContain('time-missing')
    right.verdicts[0]!.humanMs = 12000
    right.receipt.modelCost = 0.01
    expect(report(data).decision).toBe('consider')
  })
  test('retry increases cost and final qualifications without rewriting the first attempt', () => {
    const v = spec()
    v.policy.retries = 1
    const data = handCalculation(true, v)
    const r = report(data)
    expect(r.complete).toBe(3)
    expect(r.metrics[1]).toMatchObject({
      planned: 4,
      firstQualified: 2,
      finalQualified: 3,
      totalCost: 12,
      firstUnitCost: 6,
      finalUnitCost: 4,
    })
    const final = report(data, { attempt: 'final' })
    expect(final.complete).toBe(4)
    expect(final.metrics[1]?.firstQualified).toBe(2)
    expect(final.rows.find((s) => s.variant === 'B' && s.caseKey === 'Q4')?.attempts).toBe(2)
    expect(final.decision).toBe(r.decision)
    const q4 = final.rows.find((s) => s.variant === 'B' && s.caseKey === 'Q4')!
    expect(q4.byAttempt?.first).toMatchObject({ quality: 'unknown', reason: 'timeout', number: 1 })
    expect(q4.byAttempt?.final).toMatchObject({ quality: 'qualified', number: 2 })
  })
  test('unpaired critical misses, false positives, first passes and costs never affect paired differences', () => {
    const data = handCalculation()
    data.cells.find((c) => c.caseKey === 'Q1' && c.variant === 'B')!.attempts = []
    data.cells.find((c) => c.caseKey === 'Q3' && c.variant === 'A')!.attempts = []
    const all = report(data)
    expect(all.complete).toBe(1)
    expect(all.metrics[0]!.criticalMisses).toBe(1)
    expect(all.metrics[1]!.falsePositives).toBe(1)
    expect(all.differences).toEqual({
      criticalMisses: 0,
      falsePositives: 0,
      firstQualified: 0,
      knownCost: 0,
      additionalFalsePositives: 0,
      additionalCriticalMisses: 0,
    })
    expect(report(data, { scope: 'paired' }).differences).toEqual(all.differences)
    data.cells.find((c) => c.caseKey === 'Q2' && c.variant === 'A')!.attempts = []
    expect(report(data).differences).toEqual({
      criticalMisses: null,
      falsePositives: null,
      firstQualified: null,
      knownCost: null,
      additionalFalsePositives: null,
      additionalCriticalMisses: null,
    })
  })
  test('a pending decision cannot turn a confirmed false positive or failed check into an unknown', () => {
    const data = handCalculation(false, spec(3))
    const cell = data.cells.find((c) => c.variant === 'B' && c.caseKey === 'Q3')!.attempts[0]!
    cell.receipt.output!.findings.push({ id: 'extra', text: 'needs review' })
    cell.verdicts[0]!.unresolved = ['extra']
    const result = () => report(data).rows.find((c) => c.variant === 'B' && c.caseKey === 'Q3')
    expect(result()).toMatchObject({
      reason: 'false-positive',
      quality: 'failed',
      paired: false,
      pendingFindings: true,
    })
    expect(report(data).metrics[1]!.normalFalsePositives).toBe(1)
    cell.verdicts[0]!.falsePositives = []
    cell.verdicts[0]!.unresolved.push('f')
    expect(result()?.quality).toBe('unknown')
    data.samples[2]!.oracle.requiredChecks = ['required']
    cell.receipt.output!.checks.push({ id: 'required', passed: false, observation: 'did not run' })
    expect(result()).toMatchObject({ reason: 'check-failed', quality: 'failed', paired: false })
    cell.verdicts = []
    expect(result()).toMatchObject({
      reason: 'awaiting-review',
      quality: 'unknown',
      failedChecks: ['required'],
      paired: false,
    })
  })
  test('a single contrast with multiple changes or a changed environment cannot recommend adoption', () => {
    const data = handCalculation(false, spec(2))
    expect(report(data).decision).toBe('consider')
    // Permitting an unused edit must not overturn the result of an unchanged pair.
    const original = report(data)
    data.declared.push('steps')
    expect(report(data)).toEqual(original)
    const request = spec(2)
    request.declared.push('prompt')
    const warnings = buildEvaluationPreview(request, setup(request), []).preview.warnings.map(
      (w) => w.code,
    )
    expect(warnings).toContain('unused-dimension')
    expect(warnings).not.toContain('multiple-changes')
    data.variants[1]!.method.dimensions.steps = 'shorter'
    expect(report(data).reasons).toContain('multiple-changes')
    expect(report(data).decision).toBe('insufficient')
    data.declared = ['model']
    data.variants[1]!.method.dimensions.steps = data.variants[0]!.method.dimensions.steps
    const alt = data.variants[1]!
    alt.method.dimensions.environment = 'another-environment'
    for (const cell of data.cells.filter((c) => c.variant === 'B'))
      cell.attempts[0]!.receipt.environmentDigest = alt.method.dimensions.environment
    expect(report(data).reasons).toContain('environment-change')
    expect(report(data).decision).toBe('insufficient')
  })
  test('cost, time, unpriced buckets, zero qualifiers, pending evidence and missing checks stay distinct', () => {
    const data = handCalculation(false, spec(1))
    const a = data.cells[0]!.attempts[0]!,
      b = data.cells[1]!.attempts[0]!
    a.receipt.modelCost = null
    a.receipt.knownModelCost = 1.25
    a.verdicts[0]!.humanMs = null
    expect(report(data).metrics[0]).toMatchObject({
      modelCost: 1.25,
      totalCost: null,
      costGaps: 1,
      firstUnitCost: null,
      humanMs: null,
    })
    a.receipt.modelCost = 0
    expect(report(data).metrics[0]?.firstUnitCost).toBeNull()
    b.verdicts[0]!.blind = false
    expect(report(data).rows[1]?.reason).toBe('unblinded')
    b.verdicts[0]!.blind = true
    data.samples[0]!.oracle.requiredChecks = ['tests']
    expect(report(data).rows[1]?.reason).toBe('missing-check')
    b.receipt.output!.checks = [{ id: 'tests', passed: false, observation: 'did not run' }]
    expect(report(data).rows[1]?.reason).toBe('check-failed')
    b.receipt.models = ['unplanned-alias']
    expect(report(data).rows[1]?.reason).toBe('runtime-drift')
    expect(report(data).complete).toBe(0)
  })
  test('separate attribution on four arms, no invented interaction for a missing cell or B', () => {
    const data = handCalculation(false, spec(2, 'ABCD'))
    const pair = report(data, { pair: 'BC' })
    expect(pair.pairs).toEqual(['AB', 'BC', 'AD', 'DC'])
    expect(pair.interaction.map((i) => i.delta)).toEqual([-1, 0])
    expect(report(data, { pair: 'AB' }).decision).toBe('consider')
    expect(pair.decision).toBe('insufficient')
    data.cells.find((c) => c.variant === 'D' && c.caseKey === 'Q1')!.attempts = []
    expect(report(data, { pair: 'DC' }).interaction[0]?.delta).toBeNull()
    expect(report(data, { pair: 'BC' }).complete).toBe(2)
    const combined = handCalculation(false, spec(1, 'AC'))
    expect(report(combined).reasons).toContain('combined-only')
    expect(() => report(combined, { pair: 'AB' })).toThrow()
  })
  test('unpaired repeats never hide an explicitly failed sibling, critical losses cannot net out', () => {
    const v = spec(2)
    v.policy.repeats = 2
    const data = handCalculation(false, v)
    const missing = data.cells.find(
      (c) => c.variant === 'A' && c.repeat === 2 && c.caseKey === 'Q1',
    )!
    missing.attempts = []
    const bad = data.cells.find((c) => c.variant === 'B' && c.repeat === 2 && c.caseKey === 'Q2')!
    bad.attempts[0]!.verdicts[0]!.matches = []
    bad.attempts[0]!.receipt.output!.findings = []
    const r = report(data)
    expect(r.complete).toBe(3)
    expect(r.metrics[0]?.byCase[0]).toMatchObject({ quality: 'failed', passed: 0, planned: 2 })
    expect(r.differences.additionalCriticalMisses).toBe(1)
    expect(r.reasons).toContain('critical-regression')
    expect(report(data, { sample: 'development' }).planned).toBe(0)
    expect(report(data, { sample: 'new' }).planned).toBe(4)
  })
})
describe('RFC-703 fixed inputs, source families and declared differences', () => {
  function reasons(edit: (i: EvaluationInputs) => void) {
    const v = spec(3),
      inputs = setup(v)
    edit(inputs)
    return buildEvaluationPreview(v, inputs, []).preview.blockers.map((b) => b.code)
  }
  test('transitive groups, historical tuning and answer leakage', () => {
    expect(
      reasons((i) => {
        i.cases[0]!.target.ancestry = ['ancestor']
        i.cases[1]!.target.ancestry = ['ancestor']
        i.cases[2]!.item.family = i.cases[1]!.item.family
        i.cases[2]!.item.partition = 'development'
      }),
    ).toContain('family-split')
    expect(
      reasons((i) => {
        i.cases[1]!.item.usedForTuning = true
      }),
    ).toContain('used-for-tuning')
    expect(
      reasons((i) => {
        i.cases[0]!.files[0]!.content = 'Only visible  to the reviewer Q1'
      }),
    ).toContain('answer-in-input')
    expect(
      reasons((i) => {
        i.methods[1]!.variant.add = 'Independent specification Q1'
      }),
    ).toContain('answer-in-method')
    expect(
      reasons((i) => {
        i.cases[0]!.target.baseline = ''
      }),
    ).toContain('pre-fix-required')
    expect(
      reasons((i) => {
        i.cases[0]!.item.relation = 'unknown'
      }),
    ).toContain('unknown-origin')
  })
  test('short answers are checked in prompts and frozen files without matching Latin substrings', () => {
    expect(
      reasons((i) => {
        i.cases[0]!.item.oracle.issues[0]!.description = '重复扣款'
        i.methods[1]!.variant.add = '核实重复 扣款'
      }),
    ).toContain('answer-in-method')
    expect(
      reasons((i) => {
        i.cases[0]!.item.oracle.basis = '重复扣款'
        i.cases[1]!.files[0]!.content = '// 重复扣款'
      }),
    ).toContain('answer-in-input')
    expect(
      reasons((i) => {
        i.cases[0]!.item.oracle.basis = 'no op'
        i.methods[1]!.variant.add = 'Check for no op'
      }),
    ).toContain('answer-in-method')
    expect(
      reasons((i) => {
        i.cases[0]!.item.oracle.basis = 'no op'
        i.cases[1]!.files[0]!.path = 'case/no op.ts'
      }),
    ).toContain('answer-in-input')
    expect(
      reasons((i) => {
        i.cases[0]!.item.oracle.basis = 'no'
        i.cases[0]!.item.input = 'Inspect the notification'
      }),
    ).not.toContain('answer-in-input')
  })
  test('topic originals, descendants, merged check sources and linked text stay out of the holdout', () => {
    const v = spec(2)
    v.origin = {
      type: 'workflow',
      subjectId: 'A',
      theme: 'missed notifications',
      from: 0,
      to: 10,
      unitIds: ['Q1'],
    }
    const input = setup(v)
    const codes = () => buildEvaluationPreview(v, input, []).preview.blockers.map((b) => b.code)
    expect(codes()).toContain('theme-related')
    v.origin.unitIds = ['origin-id']
    input.cases[0]!.target.ancestry = ['origin-id']
    expect(codes()).toContain('theme-related')
    v.origin.unitIds = []
    const extra = {
      ...source,
      taskId: 'supplement',
      target: taskTarget('supplement'),
      comment: { ...source.comment, commentText: 'SECOND SECRET ANSWER' },
    }
    v.cases[0]!.checkRef = { id: 'review', revision: 1 }
    input.cases[0]!.check = { source, sources: [source, extra], content: manual, digest: 'test' }
    input.cases[0]!.target.ancestry = ['supplement']
    expect(codes()).toContain('check-related')
    input.cases[1]!.item.input = 'read the SECOND SECRET ANSWER and respond'
    expect(codes()).toContain('answer-in-input')
  })
  test('a registered runtime still needs explicit support for a tool-free review', () => {
    expect(method('A', 'model-20261201', '', 1, 0, false).method.limitations).toContain(
      'unsupported-runtime:inspect',
    )
  })
  test('runtime revision zero is pinned, negative revisions are unsupported', () => {
    expect(method('A', 'model-20261201', '', 1, 0).method.limitations).toEqual([])
    expect(method('A', 'model-20261201', '', 1, -1).method.limitations.join()).toContain(
      'unversioned-runtime',
    )
  })
  test('floating aliases, hidden tools, unsupported steps and absent required text block the preview', () => {
    for (const name of [' ', 'provider/auto ', 'vendor:Default', 'model-preview']) {
      expect(method('A', name).method.limitations).toContain('floating-model:inspect')
    }
    expect(
      reasons((i) => {
        i.methods[1]!.selected = method('B', 'vendor/latest')
      }),
    ).toContain('method-unavailable')
    expect(
      reasons((i) => {
        i.methods[1]!.selected = method('B')
        i.methods[1]!.selected.method.dimensions.tools = 'changed'
      }),
    ).toContain('undeclared-dimension')
    expect(
      reasons((i) => {
        i.methods[1]!.variant.remove = 'absent'
      }),
    ).toContain('remove-exactly-once')
    expect(
      reasons((i) => {
        i.methods[1]!.variant.remove = '{{reviewSample}}'
      }),
    ).toContain('remove-exactly-once')
    const v = spec(1, 'ABC')
    const longer = spec(1, 'ABC')
    longer.variants[2]!.remove = ''
    longer.variants[2]!.add = 'One more instruction'
    expect(buildEvaluationPreview(longer, setup(longer), []).preview.blockers).toContainEqual(
      expect.objectContaining({ code: 'simplification-only', field: 'C' }),
    )
    expect(buildEvaluationPreview(v, setup(v), []).preview.blockers).toEqual([])
    v.policy.requiredSteps = ['slow extra step']
    expect(
      buildEvaluationPreview(v, setup(v), []).preview.blockers.some(
        (b) => b.code === 'required-step-removed' && b.field === 'C',
      ),
    ).toBe(true)
  })
  test('a confirmed trial pins the check revision, latest judgment, original input and candidate, but not the reviewer evidence in execution', () => {
    const v = spec(1),
      input = setup(v),
      c = input.cases[0]!
    const trial = { id: 'trial', digest: c.target.digest, sequence: 2 }
    Object.assign(c.item, {
      input: manual.counterexample,
      partition: 'development',
      relation: 'related',
      checkRef: { id: 'check', revision: 2, trial },
    })
    c.check = {
      content: manual,
      source,
      sources: [source],
      digest: 'check-v2',
      trial: {
        ...trial,
        classification: 'new-finding',
        independentExpectation: 'Unique oracle',
        observedFailure: 'Receipt missing',
        explanation: 'Confirmed by observation',
        evidenceRefs: ['link'],
      },
    }
    const build = () => buildEvaluationPreview(v, input, [])
    expect(build().preview.blockers).toEqual([])
    expect(build().preview.samples[0]?.trialEvidence).toEqual(c.check.trial)
    expect(JSON.stringify(build().packages)).not.toContain('Receipt missing')
    for (const patch of [{ digest: 'changed' }, { sequence: 3 }, { id: 'wrong-trial' }]) {
      c.check.trial = { ...c.check.trial!, ...trial, ...patch }
      expect(build().preview.blockers.map((b) => b.code)).toContain('trial-changed')
    }
    c.check.trial = { ...c.check.trial!, ...trial }
    c.item.partition = 'holdout'
    expect(build().preview.blockers.map((b) => b.code)).toContain('used-for-tuning')
  })
  test('a confirmed check is an explicit development variable and neither patch nor reference enters the workflow', () => {
    const v = spec(2),
      ref = { id: 'review', revision: 1 }
    v.cases[0]!.partition = 'development'
    v.cases[0]!.checkRef = ref
    v.variants[1]!.experience = ref
    v.declared.push('memory')
    const input = setup(v)
    const check = { content: manual, source, sources: [source], digest: 'record' }
    input.cases[0]!.check = check
    input.methods[1]!.experience = check
    const built = buildEvaluationPreview(v, input, [])
    expect(built.preview.blockers).toEqual([])
    const visible = JSON.stringify(built.packages)
    expect(visible).toContain(manual.constraint)
    expect(visible).not.toContain(manual.repair)
    expect(visible).not.toContain(manual.expected)
    input.cases[1]!.target.ancestry = [source.taskId]
    expect(buildEvaluationPreview(v, input, []).preview.blockers.map((b) => b.code)).toContain(
      'experience-contamination',
    )
  })
})
