import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type {
  EvaluationDetail,
  EvaluationReport,
  EvaluationMetrics,
  ReviewMethodRef,
  ReviewCheckDetail,
} from '@agent-workflow/shared'
import {
  comparableRevisions,
  importCase,
  applyTemplate,
  initialPlan,
  initialCase,
  updateVariant,
} from '@/features/review-experiments/evaluationModel'
import { evaluationGaps, sampleGap } from '@/features/review-experiments/evaluationGuidance'
import {
  AnswerConflictNotice,
  ReportView,
  attemptRows,
  reportHeadline,
} from '@/features/review-experiments/EvaluationReport'
import { independentCopy } from '@/features/review-experiments/EvaluationRun'
import { api } from '@/api/client'
import { ImportCheck, OracleFields } from '@/features/review-experiments/EvaluationCases'
import { EvaluationEntry } from '@/features/review-experiments/EvaluationEntry'
import { canUseTemplateRuntime } from '@/features/review-experiments/EvaluationCandidate'
import { FrozenSummary } from '@/features/review-experiments/EvaluationWizard'
import '@/i18n'

afterEach(cleanup)
const base: ReviewMethodRef = { id: 'first', revision: 1, digest: 'a'.repeat(64) }
test('selecting a v2 trial never substitutes the original Case or an unjudged active v3', () => {
  const ref = { id: 'check', revision: 2, trial: { id: 'old', sequence: 1, digest: 'bytes' } }
  const origin = { taskId: 'private', sourceCaseId: 'case' }
  const row = {
    id: 'check',
    repoId: 'repo',
    activeRevision: 3,
    sources: [origin, { taskId: 'another' }],
    revisions: [2, 3].map((revision) => ({
      revision,
      content: {
        name: 'name' + revision,
        counterexample: 'sample' + revision,
        expected: 'expected',
        expectationSource: 'basis',
        applies: 'all',
      },
    })),
    trials: [
      {
        id: 'old',
        revision: 2,
        target: { taskId: 'production', paths: ['notice.ts'], digest: 'bytes' },
        judgments: [
          { independentExpectation: 'ledger', confirmed: true, effective: 'new-finding' },
        ],
      },
      { id: 'latest', revision: 3, judgments: [] },
    ],
  } as unknown as ReviewCheckDetail
  const blank = initialCase('author', 1)
  expect(importCase(blank, row, ref)).toMatchObject({
    title: 'name2',
    input: 'sample2',
    target: { taskId: 'production', paths: ['notice.ts'] },
    oracle: { basis: 'ledger' },
    partition: 'development',
    usedForTuning: false,
    preFixVerified: false,
  })
  for (const effective of [
    'no-issue',
    'false-positive',
    'not-applicable',
    'design-change',
  ] as const) {
    row.trials[0]!.judgments[0]!.effective = effective
    expect(importCase(blank, row, ref).oracle).toMatchObject({
      normal: effective === 'no-issue' || effective === 'false-positive',
      issues: [],
    })
  }
  expect(importCase(blank, row, { ...ref, revision: 3 })).toBe(blank)
  expect(importCase(blank, row, { id: 'check', revision: 3 }).target.taskId).toBe('')
  expect(importCase(blank, row, { ...ref, trial: { ...ref.trial, digest: 'changed' } })).toBe(blank)
})
test('RFC-703 capability entry only selects an observed replayable workflow revision', () => {
  const methods = [
    { ...base, limitations: [] },
    { ...base, revision: 2, limitations: ['unsupported'] },
  ]
  expect(comparableRevisions('first', [2, null, 1], methods)).toEqual([1])
  expect(comparableRevisions('ordinary', [1], methods)).toEqual([])
  expect(comparableRevisions('first', [null], methods)).toEqual([])
})
test('RFC-703 copying an unblinded correction starts from the edited oracle with no inherited reviewer', () => {
  const value = initialPlan('owner', base)
  value.reviewerId = 'previous'
  const draft = { ...value.cases[0]!.oracle, basis: 'new expectation', version: 2 }
  const copy = independentCopy(value, 11, true, 'Q1', draft)
  expect(copy.cases[0]?.oracle).toEqual(draft)
  expect(copy.reviewerId).toBe('')
  expect(copy.name).toContain('v11')
  expect(value.cases[0]?.oracle.basis).not.toBe('new expectation')
  expect(value.reviewerId).toBe('previous')
})
test('RFC-703 a first template only offers enabled, pinned OpenCode runtimes without extra arguments', () => {
  const pinned = { name: 'r', enabled: true, model: 'fixture/review-202612', protocol: 'opencode' }
  expect(canUseTemplateRuntime(pinned)).toBe(true)
  for (const model of [
    null,
    '',
    ' ',
    'auto',
    'vendor/latest',
    'model-Preview ',
    'vendor:default',
  ]) {
    expect(canUseTemplateRuntime({ ...pinned, model })).toBe(false)
  }
  expect(canUseTemplateRuntime({ ...pinned, enabled: false })).toBe(false)
  expect(canUseTemplateRuntime({ ...pinned, protocol: 'claude-code' })).toBe(false)
  expect(canUseTemplateRuntime({ ...pinned, extraArgs: ['extra'] })).toBe(false)
})

test('RFC-703 the experience selector declares the chosen change and reports missing permissions on step one', () => {
  const v = initialPlan('owner')
  const updated = updateVariant(v, { ...v.variants[1]!, experience: { id: 'check', revision: 2 } })
  expect(updated.declared).toEqual(['memory'])
  expect(evaluationGaps({ ...updated, declared: ['prompt'] }, 0, 'owner', false)).toContainEqual(
    expect.objectContaining({ field: 'declared', label: expect.stringContaining('experience') }),
  )
  const both = updateVariant(updated, { ...updated.variants[1]!, add: 'Look for delayed alerts' })
  expect(both.declared).toContain('prompt')
  expect(both.declared).toContain('memory')
  expect(updateVariant(both, { ...both.variants[1]!, experience: undefined }).declared).toEqual([
    'prompt',
  ])
})

test('RFC-703 upgrading B keeps C aligned, copies simplification to D and retains the original baseline', () => {
  const initial = initialPlan('owner', base)
  expect(evaluationGaps(initial, 0, 'owner', false).map((g) => g.field)).toEqual(['name'])
  expect(evaluationGaps(initial, 1, 'owner', false).map((g) => g.sample)).toEqual(['Q1'])
  const v = applyTemplate(initial, 'upgrade', true)
  expect(v.variants.map((r) => r.key)).toEqual(['A', 'B', 'C', 'D'])
  const upgraded = updateVariant(v, {
    ...v.variants[1]!,
    method: { id: 'second', revision: 1, digest: 'b'.repeat(64) },
  })
  expect(upgraded.variants.map((r) => r.method.id)).toEqual(['first', 'second', 'second', 'first'])
  const result = updateVariant(upgraded, { ...upgraded.variants[2]!, remove: 'unneeded review' })
  expect(result.variants.map((r) => r.remove)).toEqual([
    '',
    '',
    'unneeded review',
    'unneeded review',
  ])
  expect(applyTemplate(result, 'combined').variants.map((r) => r.key)).toEqual(['A', 'C'])
})
test('RFC-703 the next field follows each sample and the exact missing reviewer-only finding', () => {
  const spec = initialPlan('owner')
  const first = spec.cases[0]!
  const second = initialCase('owner', 2)
  spec.cases.push(second)
  second.title = 'Delivery'
  expect(evaluationGaps(spec, 1, 'owner', true)).toEqual([
    { field: 'title', sample: 'Q1', label: 'Q1 · 题目名称' },
    { field: 'scenario', sample: 'Q2', label: 'Q2 · 场景' },
  ])
  Object.assign(first, {
    title: 'A',
    scenario: 'Counterexample',
    input: 'Send a notice',
    target: { taskId: 'task', repoId: 'repo', paths: [] },
  })
  first.oracle.applies = 'Subscribed'
  first.oracle.basis = 'contract'
  first.oracle.issues[0]!.description = 'First finding'
  first.oracle.issues.push({ id: 'second', severity: 'required', description: '' })
  expect(sampleGap(first, false)?.label).toBe('Q1 · Candidate files')
  first.target.paths = ['notify.ts']
  expect(sampleGap(first, true)?.field).toBe('preFixVerified')
  first.preFixVerified = true
  expect(sampleGap(first, false)?.field).toBe('oracle.issues.1')
  first.oracle.issues[1]!.description = 'Second finding'
  expect(sampleGap(first, true)).toBeUndefined()
  first.oracle.normal = true
  first.oracle.issues = []
  expect(sampleGap(first, true)).toBeUndefined()
  first.target.paths = ['a'.repeat(1001)]
  expect(sampleGap(first, true)?.field).toBe('target.paths')
})

test('RFC-703 missing controls are named on the step where they can be corrected', () => {
  const v = initialPlan('owner')
  v.name = 'Improvement'
  v.declared = []
  v.policy.requiredSteps = ['x'.repeat(201)]
  expect(evaluationGaps(v, 0, 'owner', false).map((g) => g.field)).toEqual([
    'A',
    'B',
    'declared',
    'requiredSteps',
  ])
  v.datasetRevision = 0
  expect(evaluationGaps(v, 1, 'owner', true)[0]?.label).toBe('题集版本')
  const plan = initialPlan('owner', base)
  plan.name = 'Ready'
  plan.reviewerId = 'owner'
  const item = plan.cases[0]!
  Object.assign(item, {
    title: 'First',
    scenario: 'Notification',
    input: 'Send',
    target: { taskId: 'test', repoId: 'repo', paths: ['n.ts'] },
    preFixVerified: true,
  })
  Object.assign(item.oracle, { normal: true, issues: [], applies: 'Active', basis: 'Acceptance' })
  plan.policy.totalTokens = 1000000001
  plan.policy.totalDurationMs = 2147483648
  expect(evaluationGaps(plan, 2, 'owner', true).map((g) => g.label)).toEqual([
    '另选一名复核人',
    '总 Token 上限',
    '总时长上限',
  ])
  plan.policy.totalTokens = 1000000000
  plan.policy.totalDurationMs = 2147483647
  plan.reviewerId = 'reviewer'
  expect(evaluationGaps(plan, 2, 'owner', false)).toHaveLength(0)
})
test('RFC-703 a missing result is separate from the arithmetic difference, Chinese and English', () => {
  const data = {
    metrics: [{ key: 'A' }, { key: 'B', timeouts: 1 }] as EvaluationMetrics[],
    differences: { criticalMisses: -1, additionalFalsePositives: 1 },
  } as EvaluationReport
  expect(reportHeadline(true, data)).toContain('少漏 1 个关键问题，新增 1 次误报，1 题超时')
  expect(reportHeadline(false, data)).toContain(
    '1 fewer critical miss, 1 additional false positive, 1 timed out',
  )
})
test('RFC-703 normal oracle removes issue slots and never creates a synthetic finding', () => {
  const change = vi.fn()
  render(<OracleFields zh value={initialPlan('owner').cases[0]!.oracle} change={change} />)
  fireEvent.click(screen.getByRole('checkbox', { name: /正常题/ }))
  expect(change).toHaveBeenCalledWith(expect.objectContaining({ normal: true, issues: [] }))
})
test('RFC-703 blockers link back to the affected case, absent prices remain unknown', () => {
  const jump = vi.fn()
  const preview = {
    samples: [],
    variants: [],
    blockers: [{ code: 'family-split', field: 'Q1' }],
    warnings: [{ code: 'price-unknown', field: 'B' }],
    datasetDigest: 'a',
    digest: 'b',
    oracleDigest: 'c',
    reservationTokens: 100,
    reservationMs: 500,
    maxCost: null,
    cells: 2,
    maxAttempts: 2,
    holdoutFamilies: 0,
    seedControl: 'unsupported' as const,
  }
  render(<FrozenSummary zh preview={preview} jump={jump} />)
  fireEvent.click(screen.getByRole('button', { name: /Q1/ }))
  expect(jump).toHaveBeenCalledWith('Q1')
  expect(screen.getByText(/缺少完整单价/)).toBeTruthy()
  expect(screen.getByText(/最高单价/).textContent).toContain('—')
})
test('RFC-703 a theme has no read or execution effect before the user enters it', () => {
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <EvaluationEntry
        origin={{
          type: 'workflow',
          subjectId: 'A',
          theme: 'Opinion',
          unitIds: ['Q1'],
          from: 2,
          to: 10,
        }}
      />
    </QueryClientProvider>,
  )
  expect(screen.getByTestId('evaluation-entry')).toBeTruthy()
  expect(client.isFetching()).toBe(0)
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('RFC-703 find a check past the first fifty records, clear the selection and recover an empty search', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const get = vi.spyOn(api, 'get').mockImplementation((async (
    _path: string,
    params?: { page?: number; q?: string },
  ) => ({
    total: params?.q ? 0 : 57,
    items: params?.q ? [] : [{ id: 'check', name: 'record ' + params?.page, activeRevision: 2 }],
  })) as typeof api.get)
  try {
    const value = initialPlan('owner').cases[0]!
    value.target.repoId = 'repo'
    render(
      <QueryClientProvider client={client}>
        <ImportCheck zh={false} value={value} change={vi.fn()} />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByText('Import a repository check'))
    const jump = await screen.findByRole('spinbutton')
    fireEvent.change(jump, { target: { value: '6' } })
    fireEvent.submit(jump.closest('form')!)
    await screen.findByRole('combobox', { name: 'Confirmed check' })
    expect(get.mock.calls.some((call) => (call[1] as { page?: number })?.page === 6)).toBe(true)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'none' } })
    expect(await screen.findByText('No matching confirmed checks')).toBeTruthy()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
    expect((await screen.findByRole('spinbutton')) as HTMLInputElement).toHaveProperty('value', '1')
  } finally {
    get.mockRestore()
  }
})

test.each([true, false])(
  'show conflict locations and recovery only for the selected oracle revision zh=%s',
  (zh) => {
    const { rerender } = render(
      <AnswerConflictNotice
        zh={zh}
        conflicts={[
          { caseKey: 'Q1', field: 'Q2', code: 'answer-in-input' },
          { caseKey: 'Q1', field: 'B', code: 'answer-in-method' },
          { caseKey: 'Q1', field: 'Q3', code: 'answer-in-path' },
        ]}
      />,
    )
    expect(screen.getByText(zh ? /复制为新方案/ : /Copy as new plan/)).toBeTruthy()
    expect(screen.getByText(zh ? /题目 Q2/ : /Case Q2/)).toBeTruthy()
    expect(screen.getByText(zh ? /变体 B/ : /Variant B/)).toBeTruthy()
    expect(screen.getByText(zh ? /文件路径/ : /file path/)).toBeTruthy()
    rerender(<AnswerConflictNotice zh={zh} conflicts={[]} />)
    expect(screen.queryByText(zh ? /复制为新方案/ : /Copy as new plan/)).toBeNull()
  },
)
test('RFC-703 a known false positive with another finding pending remains a failure outside critical counts', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  })
  const query = { attempt: 'first', scope: 'all', sample: 'all', revision: 1 } as const
  const evidence: EvaluationReport = {
    id: 'batch',
    report: {
      revision: 1,
      oracleDigest: '1234',
      createdAt: 1,
      reason: 'completed',
      provisional: false,
    },
    pair: 'AB',
    pairs: ['AB'],
    complete: 0,
    planned: 1,
    reasons: ['unresolved'],
    query,
    decision: 'insufficient',
    basis: {
      timePairs: 0,
      reviewMs: [null, null],
      extraMs: [0, 0],
      unitCost: [null, null],
      complete: 0,
      planned: 1,
      improved: 0,
      regressed: 0,
      criticalDelta: 0,
      fpDelta: 0,
    },
    effects: {
      development: {
        improved: 1,
        regressed: 0,
        outcome: 'gain',
        planned: 1,
        complete: 1,
        families: 1,
        reasons: [],
      },
      holdout: {
        improved: 1,
        regressed: 1,
        outcome: 'no-gain',
        planned: 2,
        complete: 2,
        families: 1,
        reasons: ['no-gain'],
      },
    },
    differences: {
      criticalMisses: null,
      additionalFalsePositives: null,
      firstQualified: null,
      falsePositives: null,
      knownCost: null,
      additionalCriticalMisses: null,
    },
    interaction: [],
    rows: [
      {
        variant: 'A',
        cellId: 'c1',
        first: 'failed',
        final: 'failed',
        normal: false,
        taskId: null,
        attempts: 1,
        priceIds: [],
        verdict: 1,
        caseKey: 'Q1',
        scenario: 'Delivery',
        repeat: 1,
        quality: 'failed',
        execution: 'completed',
        confirmed: true,
        critical: ['miss'],
        partition: 'holdout',
        relation: 'new',
        family: 'f',
        paired: false,
        pendingFindings: true,
        reason: 'false-positive',
        falsePositives: ['fp'],
        failedChecks: ['must-notify'],
        missingChecks: ['must-retain'],
        detected: [],
        missed: [],
        evidence: [],
      },
    ],
    metrics: (['A', 'B'] as const).map((key) => ({
      planned: 1,
      inScope: 1,
      allFirstQualified: 0,
      allFinalQualified: 0,
      ran: 1,
      judged: 1,
      unjudged: 0,
      notStarted: 0,
      failed: 0,
      timeouts: 0,
      canceled: 0,
      normalFalsePositives: 0,
      normalTotal: 0,
      firstQualified: 0,
      firstUnknown: 0,
      finalQualified: 0,
      finalUnknown: 0,
      costGaps: 0,
      tokens: 0,
      key,
      criticalFound: 0,
      criticalTotal: 0,
      criticalMisses: 0,
      falsePositives: key === 'A' ? 1 : 0,
      byCase: [],
      humanMs: 0,
      waitMs: 0,
      modelCost: 0,
      toolCost: 0,
      totalCost: 0,
      firstUnitCost: null,
      finalUnitCost: null,
      pairedCost: null,
      runtimeMs: 0,
    })),
  }
  const selected = evidence.rows[0]!
  const first = {
    ...selected,
    number: 1,
    quality: 'unknown' as const,
    execution: 'timeout',
    reason: 'timeout',
    confirmed: false,
  }
  const final = { ...selected, number: 2, quality: 'qualified' as const, reason: null }
  const retry = {
    ...selected,
    byAttempt: { first, final },
    evidence: [1, 2].map((number) => ({
      number,
      state: number === 1 ? 'timeout' : 'completed',
      taskId: 'task' + number,
      modelCost: null,
      toolCost: null,
      priceRevision: null,
      digest: null,
      models: [],
      verdicts: 0,
    })),
  }
  expect(attemptRows([retry], 'first')[0]).toMatchObject({
    quality: 'unknown',
    reason: 'timeout',
    evidence: [{ taskId: 'task1' }],
  })
  expect(attemptRows([retry], 'final')[0]).toMatchObject({
    quality: 'qualified',
    reason: null,
    evidence: [{ taskId: 'task2' }],
  })
  client.setQueryData(['evaluation-report', 'batch', 'reviewer', query], evidence)
  const row = {
    id: 'batch',
    version: 1,
    reports: [evidence.report],
    owner: 'author',
  } as unknown as EvaluationDetail
  render(
    <QueryClientProvider client={client}>
      <ReportView
        zh
        user="reviewer"
        row={row}
        remember={vi.fn()}
        setFilters={vi.fn()}
        refresh={vi.fn()}
      />
    </QueryClientProvider>,
  )
  expect(screen.getByText('开发集回归 · 有改善')).toBeTruthy()
  expect(screen.getByText('独立新题 · 没有明确改善')).toBeTruthy()
  expect(screen.getByText('独立新题 · 没有明确改善').parentElement?.textContent).toContain(
    '转合格 1 · 转不合格 1',
  )
  expect(
    screen.getByRole('button', { name: /A · 未配对.*已确认.*1 次误报.*1 项必要检查失败/ }),
  ).toBeTruthy()
  const result = screen.getByRole('row', { name: /Q1/ })
  expect(result.textContent).toContain('must-notify')
  expect(result.textContent).toContain('must-retain')
  const columns = within(result).getAllByRole('cell')
  expect(columns[3]?.textContent).toContain('仍有待裁决项')
  expect(columns[5]?.textContent).toBe('—')
  expect(columns[6]?.textContent).toBe('1')
  fireEvent.click(screen.getByRole('button', { name: /A · 关键问题发现/ }))
  const detail = within(await screen.findByRole('dialog'))
  expect(detail.getByText('该口径暂无样本')).toBeTruthy()
  expect(detail.getByText('未计入及原因')).toBeTruthy()
  expect(detail.getByText(/仍有待裁决项/)).toBeTruthy()
})
