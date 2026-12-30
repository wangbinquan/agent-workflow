import { afterEach, test, expect, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { GraphAcceptanceReview, GraphDesignDocument } from '@agent-workflow/shared'
import { GraphDesignEditDialog } from '@/features/development-automation/graph-development/GraphDesignEditors'
import { graphExpectationConfirmed } from '@agent-workflow/shared'
import {
  GraphDecisionReview,
  EditDecision,
  WatchSource,
  type ReviewControls,
} from '@/features/development-automation/graph-development/GraphDecisionReview'
import { GraphRequirementReview } from '@/features/development-automation/graph-development/GraphRequirementReview'
import {
  ArrangementSummary,
  GraphArrangementEditor,
} from '@/features/development-automation/graph-development/GraphArrangements'
import {
  createMrCheck,
  splitGraphCheck,
  type CandidateCheck,
} from '@/features/development-automation/graph-development/graphCheckModel'

afterEach(cleanup)
function fixture() {
  const check: CandidateCheck = {
    id: 'time',
    stage: 'candidate',
    revision: 1,
    elementIds: ['alert'],
    concernIds: [],
    statement: '保留事件；首次流水线应失败',
    expectation: { sourceIds: [], expected: '可以查看记录', pending: '时限待澄清', inference: '' },
    verification: { kind: 'manual', owner: null, when: 'MR 创建后', instructions: '实际观察' },
  }
  const requirement = {
    kind: 'requirement' as const,
    id: 'alert',
    revision: 1,
    description: '短暂中断',
    label: '告警可见',
    sourceIds: [],
    obligationIds: ['time'],
  }
  const document: GraphDesignDocument = {
    id: 'graph',
    caseId: 'case',
    schemaVersion: 2,
    revision: 3,
    title: '业务',
    repositoryId: 'repo',
    repositoryBaseline: null,
    goals: [],
    sources: [],
    views: [],
    models: [],
    relations: [],
    concerns: [],
    elements: [requirement],
    obligations: [check],
  }
  const review: GraphAcceptanceReview = {
    target: {
      revision: 3,
      basisDigest: 'digest',
      basisId: 'basis',
      candidateTreeOid: 'tree',
      mergeRequestRef: null,
      targetSha: null,
      webUrl: null,
      status: null,
      commitSha: null,
      compareId: 'old',
    },
    requirements: [
      {
        requirement,
        sources: [],
        traces: [],
        blockers: ['time'],
        changed: false,
        requiresAttention: true,
        items: [
          {
            obligation: check,
            state: 'pending',
            binding: null,
            observed: [],
            reasons: ['expectation-unconfirmed'],
            receipts: [],
            evidence: [],
          },
        ],
      },
    ],
    excluded: [],
    decisionChanges: [],
    delivery: { mergeRequest: true, pipeline: false },
    verificationGaps: [],
    comparisonUnavailable: false,
    attention: 1,
    blockers: 1,
    waiting: 0,
  }
  return { check, document, review }
}
test.each([9, 20])(
  'RFC-701 narrow list of %i checks returns to the exact scenario',
  async (count) => {
    const { review, document: doc } = fixture()
    const row = review.requirements[0]!
    row.items = Array.from({ length: count }, (_, i) => ({
      ...row.items[0]!,
      obligation: { ...row.items[0]!.obligation, id: 'scenario-' + i, statement: '检查项 ' + i },
    }))
    const media = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList)
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <GraphRequirementReview
            review={review}
            document={doc}
            target={review.target}
            jump={0}
            bases={[]}
            onCompare={vi.fn()}
            compare=""
            submit={vi.fn()}
            base="/fixture"
            zh
            error={null}
            busy={false}
            canEdit
            canRecord
            canVerify
            verifyDisabled={false}
            failure={null}
            onLocate={vi.fn()}
            onBasis={vi.fn()}
            onVerify={vi.fn()}
            onEdit={vi.fn()}
            onRead={vi.fn()}
            clarify={vi.fn()}
            actions={{ open: vi.fn(), accept: vi.fn(), showHistory: vi.fn() }}
          />
        </QueryClientProvider>,
      )
      for (const i of [0, Math.floor(count / 2), count - 1]) {
        const trigger = screen.getByRole('button', {
          name: new RegExp('候选 · 检查项 ' + i + '(?![0-9])'),
        })
        fireEvent.click(trigger)
        await waitFor(() =>
          expect(document.activeElement).toBe(screen.getByRole('heading', { name: '检查项 ' + i })),
        )
        fireEvent.click(screen.getByRole('button', { name: '返回所选检查' }))
        expect(document.activeElement).toBe(trigger)
      }
    } finally {
      media.mockRestore()
    }
  },
)
test('split keeps original text and id, stages are distinct, cancel does not touch draft', () => {
  const { document: doc, check } = fixture()
  const update = vi.fn()
  render(<GraphArrangementEditor draft={doc} item={check} zh update={update} />)
  fireEvent.click(screen.getByRole('button', { name: '拆开检查' }))
  fireEvent.click(screen.getByRole('button', { name: '取消拆分' }))
  expect(update).not.toHaveBeenCalled()
  expect(doc.obligations[0]!.statement).toBe(check.statement)
  const row = {
    ...createMrCheck(check, 'first-failure'),
    id: 'first',
    statement: '首次流水线应失败',
  }
  splitGraphCheck(doc, check, '保留事件', [row])
  expect(doc.obligations.map((o) => [o.id, o.stage, o.splitFrom?.statement])).toEqual([
    ['time', 'candidate', check.statement],
    ['first', 'mergeRequest', check.statement],
  ])
  expect(doc.elements[0]).toMatchObject({ obligationIds: ['time', 'first'] })
  expect(doc.obligations[0]!.verification).toMatchObject({ when: null })
})
test('a reconsideration retains its condition through anchor selection and links the confirmed revision back to the check', async () => {
  const { document, review } = fixture()
  const marker = '[review-check/one/2/proposal]'
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  client.setQueryData(['graph-decision-source', 'graph', { id: 'graph', revision: 2 }], {
    id: 'graph',
    revision: 2,
    revisions: [1, 2],
    title: 'Earlier design',
    paths: [],
    decisions: [
      {
        id: 'retain',
        label: 'Retain',
        description: 'retain receipts',
        decision: { revisitWhen: 'old condition' },
      },
    ],
  })
  const submit = vi.fn<ReviewControls['submit']>(async () => true)
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const { unmount } = render(
    <RouterContextProvider router={router}>
      <QueryClientProvider client={client}>
        <EditDecision
          controls={{
            base: '/design',
            document,
            target: review.target,
            zh: false,
            canEdit: true,
            canRecord: true,
            busy: false,
            error: null,
            clarify: vi.fn(),
            submit,
          }}
          suggestion={{
            body: 'Use separate keys',
            premise: 'one key per user',
            condition: 'delivery repeated',
            marker,
          }}
          form={{ action: 'link', revision: 3, requirementId: 'alert' }}
          changes={[]}
          close={vi.fn()}
        />
      </QueryClientProvider>
    </RouterContextProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Use earlier revision' }))
  fireEvent.click(await screen.findByRole('combobox', { name: 'Decision anchor' }))
  fireEvent.mouseDown(await screen.findByRole('option', { name: 'Retain' }))
  expect(screen.getByRole('textbox', { name: 'When to reconsider' })).toHaveProperty(
    'value',
    'delivery repeated',
  )
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Save link' }))
  expect(submit).toHaveBeenCalledWith(
    'decision-watches',
    expect.objectContaining({
      expectedRevision: 3,
      sourceRevision: 2,
      anchor: 'retain',
      revisitWhen: 'delivery repeated',
      alternatives: 'Use separate keys\n' + marker,
    }),
    expect.any(Function),
  )
  unmount()
  render(<WatchSource repository="repo" value={'Use separate keys\n' + marker} />)
  expect(screen.getByRole('button', { name: /v2/ })).toBeTruthy()
})

function watched() {
  const { document, review } = fixture()
  review.decisionChanges = [
    {
      watch: {
        id: 'watch',
        requirementId: 'alert',
        anchor: 'retain',
        premise: 'retain events',
        source: { id: 'old', revision: 1, digest: '0'.repeat(64) },
        decision: { label: 'Keep', description: 'events', rationale: '', tradeoff: '' },
        revisitWhen: 'event loss',
        alternatives: 'other store',
        dependencyIds: ['alert'],
        paths: [],
        fingerprints: [],
        blobs: [],
      },
      state: 'unchanged',
      reasons: [],
      needsFollowUp: true,
      dependencyDigest: 'next',
      judgments: [],
    },
  ]
  return { document, review }
}
test.each([true, false])(
  'terminal assessment without edits or automatic follow-on zh=%s',
  async (zh) => {
    const { document, review } = watched()
    const clarify = vi.fn()
    const submit = vi.fn<ReviewControls['submit']>(async (_path, _input, saved) => {
      saved?.({ requestId: 'saved-judgment' })
      return true
    })
    const controls: ReviewControls = {
      base: '/design',
      canEdit: false,
      canRecord: true,
      zh,
      busy: false,
      error: null,
      document,
      target: review.target,
      submit,
      clarify,
    }
    const router = createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })
    const client = new QueryClient()
    const panel = () => (
      <RouterContextProvider router={router}>
        <QueryClientProvider client={client}>
          <GraphDecisionReview
            controls={controls}
            changes={review.decisionChanges}
            requirementId="alert"
          />
        </QueryClientProvider>
      </RouterContextProvider>
    )
    const { rerender } = render(panel())
    const assess = { name: zh ? '记录判断' : 'Assess' }
    expect(screen.queryByRole('button', { name: zh ? '解除关联' : 'Unlink' })).toBeNull()
    fireEvent.click(screen.getByRole('button', assess))
    expect(
      screen.getByRole('button', { name: zh ? '保存判断' : 'Save assessment' }),
    ).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('combobox', { name: zh ? '复核判断' : 'Assessment' }))
    fireEvent.mouseDown(await screen.findByRole('option', { name: zh ? '重议' : 'Reconsider' }))
    fireEvent.change(
      screen.getByRole('textbox', { name: zh ? '理由和依据' : 'Rationale and evidence' }),
      { target: { value: 'review new evidence' } },
    )
    const save = screen.getByRole('button', {
      name: zh ? '记录并起草后续工作' : 'Record and draft follow-on work',
    })
    controls.busy = true
    rerender(panel())
    expect(save).toHaveProperty('disabled', true)
    controls.busy = false
    rerender(panel())
    fireEvent.click(save)
    await waitFor(() =>
      expect(clarify).toHaveBeenCalledWith(
        'alert',
        expect.stringContaining('review new evidence'),
        'saved-judgment',
      ),
    )
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      'decision-watches',
      {
        action: 'judge',
        expectedRevision: 3,
        dependencyDigest: 'next',
        watchId: 'watch',
        result: 'reconsider',
        reason: 'review new evidence',
      },
      expect.any(Function),
    )
    controls.canRecord = false
    rerender(panel())
    expect(screen.queryByRole('button', assess)).toBeNull()
    expect(
      screen.getByText(zh ? /架构问题待负责人复核/ : /Pending assessment by the owner/),
    ).toBeTruthy()
  },
)
test.each([true, false])(
  'requirement gap, unavailable comparison and hidden issue recovery zh=%s',
  (zh) => {
    const { document, review } = watched()
    const clarify = vi.fn(),
      onVerify = vi.fn()
    render(
      <QueryClientProvider client={new QueryClient()}>
        <GraphRequirementReview
          review={review}
          target={review.target}
          document={document}
          bases={[]}
          jump={0}
          onCompare={vi.fn()}
          compare="old"
          submit={vi.fn()}
          base="/fixture"
          zh={zh}
          error={null}
          busy={false}
          canEdit
          canRecord
          canVerify
          verifyDisabled={false}
          failure={null}
          onLocate={vi.fn()}
          onBasis={vi.fn()}
          onVerify={onVerify}
          onEdit={vi.fn()}
          onRead={vi.fn()}
          clarify={clarify}
          actions={{ open: vi.fn(), accept: vi.fn(), showHistory: vi.fn() }}
        />
      </QueryClientProvider>,
    )
    expect(
      screen.getByText(
        zh ? '此检查暂无单独的代码引用。' : 'No code reference is linked to this check.',
      ),
    ).toBeTruthy()
    expect(
      screen.getByText(zh ? /上次提出的架构问题/ : /architecture question is still open/),
    ).toBeTruthy()
    fireEvent.click(screen.getByLabelText(zh ? '只看变化' : 'Changes only'))
    expect(
      screen.queryByRole('button', { name: zh ? '记录人工验收' : 'Record acceptance' }),
    ).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh ? '显示全部' : 'Show all' }))
    fireEvent.click(screen.getByRole('button', { name: zh ? '请求澄清' : 'Request clarification' }))
    expect(clarify).toHaveBeenCalledWith('alert', expect.stringContaining('时限待澄清'))
    fireEvent.click(
      screen.getByRole('button', { name: zh ? '验证本次候选' : 'Verify this candidate' }),
    )
    expect(onVerify).toHaveBeenCalledOnce()
  },
)

test('add a candidate check to an uncovered requirement, focus it and preserve the gap until expectations are confirmed', () => {
  const { document: doc } = fixture()
  doc.obligations = []
  const requirement = doc.elements.find((e) => e.kind === 'requirement')!
  if (requirement.kind !== 'requirement') throw new Error('missing requirement')
  requirement.obligationIds = []
  const save = vi.fn().mockResolvedValue(false)
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(
    <RouterContextProvider router={router}>
      <GraphDesignEditDialog
        document={doc}
        targetId="alert"
        selectedIds={['alert']}
        profiles={[]}
        onSave={save}
        onClose={vi.fn()}
        busy={false}
        zh
        onReload={vi.fn()}
      />
    </RouterContextProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: /添加候选检查/ }))
  expect(document.activeElement?.getAttribute('aria-label')).toBe('短暂中断')
  const expected = screen.getByRole('textbox', { name: '已确认的预期' })
  fireEvent.change(expected, { target: { value: '及时' } })
  expect(expected.closest('details')?.open).toBe(true)
  fireEvent.change(expected, { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: '预览修改' }))
  fireEvent.click(screen.getByRole('button', { name: '保存这些修改' }))
  const draft = save.mock.calls[0]![0] as GraphDesignDocument
  expect(draft.obligations).toHaveLength(1)
  const next = draft.obligations[0]!
  expect(next).toMatchObject({
    stage: 'candidate',
    elementIds: ['alert'],
    verification: { kind: 'unassigned' },
  })
  expect(draft.elements[0]).toMatchObject({ obligationIds: [next.id] })
  expect(graphExpectationConfirmed(draft, next)).toBe(false)
  expect(doc.obligations).toEqual([])
})
test('manual event checks need a tracked run, but manual head checks do not', () => {
  const { check } = fixture()
  const items = (['first-failure', 'retained-evidence', 'repair', 'current-pipeline'] as const).map(
    (fact) => {
      const item = createMrCheck({ ...check, id: fact }, fact)
      item.verification.method = 'manual'
      item.verification.instructions = '核对'
      item.verification.requiredEvidence = '回执'
      return item
    },
  )
  render(
    <ArrangementSummary
      items={items}
      pipeline={false}
      mergeRequest
      zh
      confirmed={[]}
      onChange={() => {}}
    />,
  )
  expect(screen.getAllByText(/需要关联首次流水线运行/)).toHaveLength(3)
  for (const item of items) {
    const box = screen.getByRole('checkbox', { name: '确认时点和取证方式 · ' + item.id })
    expect((box as HTMLInputElement).disabled).toBe(item.id !== 'current-pipeline')
  }
})
