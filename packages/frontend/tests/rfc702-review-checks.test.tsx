import { afterEach, expect, test, vi } from 'vitest'
import {
  createRootRoute,
  createMemoryHistory,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import { QueryClientProvider, QueryClient } from '@tanstack/react-query'
import {
  reviewJudgmentGaps,
  checkEvidenceNames,
  emptyReviewCheck,
  missingReviewFields,
  pendingReviewReceipt,
  type ReviewCheckDetail,
  type ReviewTrial,
} from '@agent-workflow/shared'
import { CheckEffects, CheckTrialPanel } from '@/features/review-experiments/CheckTrials'
import type { CheckView } from '@/features/review-experiments/ReviewCheckWorkspace'
import { api } from '@/api/client'
import { PinnedCheck } from '@/features/review-experiments/CheckEvidence'
import { ReviewCheckEntry } from '@/features/review-experiments/ReviewCheckEntry'
import { CheckEditor, withSuggestions } from '@/features/review-experiments/CheckEditor'
import { MaterialSummary, term } from '@/features/review-experiments/ReviewMaterial'
import '@/i18n'
afterEach(cleanup)
function fixture(zh = true) {
  const trial: ReviewTrial = {
    id: 'one~attempt',
    revision: 1,
    receipt: pendingReviewReceipt(null),
    requestedAt: 10,
    requestedBy: 'reviewer',
    relation: 'independent',
    stale: false,
    cancelRequested: false,
    observation: null,
    judgments: [],
    methodDigest: 'method',
    budget: { maxDurationMs: 10000, maxTotalTokens: 1000 },
    target: {
      name: 'Trial task',
      taskId: 'task',
      repoId: 'repo',
      files: [],
      paths: [],
      inputDigest: 'input',
      baseline: 'base',
      candidate: 'candidate',
      family: 'family',
      digest: 'digest',
      ancestry: [],
      sourceRef: null,
      limitations: [],
    },
  }
  const content = {
    ...emptyReviewCheck(),
    name: 'delivery',
    counterexample: 'a:b',
    method: { kind: 'manual', steps: 'Run', requiredEvidence: 'log\nrecord' },
  }
  const check = {
    id: 'one',
    activeRevision: 1,
    revisions: [{ content, revision: 1 }],
    trials: [trial],
    stats: {
      attempts: 1,
      groups: [
        {
          id: 'group',
          trialIds: [trial.id],
          relation: trial.relation,
          classification: 'unverified',
          first: null,
          latest: null,
        },
      ],
    },
    canTrial: true,
    encounters: [],
  } as unknown as ReviewCheckDetail
  const view: CheckView = {
    zh,
    check,
    taskId: 'task',
    revision: 1,
    path: '/api/review-checks/one',
    send: vi.fn().mockResolvedValue(null),
    setDirty: vi.fn(),
    pick: vi.fn(),
    busy: false,
    command: { send: vi.fn(), busy: false, clear: vi.fn(), banner: () => null, error: null },
    refresh: vi.fn(),
  }
  return { view, trial }
}
test('pinned review evidence checks the original revision and digest without opening the editor or falling back to the latest', async () => {
  const { view } = fixture()
  const original = {
    ...view.check.revisions[0]!,
    digest: 'one-digest',
    events: [],
    author: 'reviewer',
    createdAt: 10,
    parent: null,
  }
  const latest = { ...original, revision: 2, content: { ...original.content, name: 'later edit' } }
  const data = {
    ...view.check,
    repoId: 'repo',
    sources: [],
    revisions: [original, latest],
    editHead: 2,
    activeRevision: 2,
  }
  const get = vi.spyOn(api, 'get').mockResolvedValue(data)
  try {
    const pin = { repoId: 'repo', id: 'one', revision: 1, digest: 'one-digest' }
    const client = new QueryClient()
    render(
      <QueryClientProvider client={client}>
        <PinnedCheck pinned={pin} />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /v1/ }))
    expect(await screen.findByRole('heading', { name: 'delivery · v1' })).toBeTruthy()
    expect(screen.queryByText('later edit')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    cleanup()
    for (const changed of [
      { digest: 'different' },
      { revision: 7 },
      { trialId: 'one~attempt', targetDigest: 'mismatch' },
      { trialId: 'one~attempt', sequence: 3 },
    ]) {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <PinnedCheck pinned={{ ...pin, ...changed }} />
        </QueryClientProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: /v[17]/ }))
      expect(
        await screen.findByText(/无法读取指定修订|pinned revision or trial is unavailable/),
      ).toBeTruthy()
      expect(screen.queryByText('later edit')).toBeNull()
      expect(screen.queryByText('delivery')).toBeNull()
      cleanup()
    }
  } finally {
    get.mockRestore()
  }
})

test('a late suggestion keeps newer check state, never shortens the history or crosses checks', () => {
  const { view } = fixture()
  const current = { ...view.check, version: 3, editHead: 2, suggestions: [] }
  const late = {
    ...current,
    version: 1,
    editHead: 1,
    trials: [],
    suggestions: [{ revision: 1, fields: { expected: 'two deliveries' }, error: null, at: 100 }],
  }
  const updated = withSuggestions(current, late)
  expect(updated).toEqual({ ...current, suggestions: late.suggestions })
  expect(updated.trials).toBe(current.trials)
  expect(withSuggestions(updated, current)).toBe(updated)
  expect(withSuggestions(current, { ...late, id: 'another' })).toBe(current)
})

test.each([true, false])(
  'correct a declaration only with a reason and keep the original judgment zh=%s',
  async (zh) => {
    const { view, trial } = fixture(zh)
    view.check.canManage = true
    view.check.version = 7
    trial.relation = 'regression'
    trial.currentRelation = 'regression'
    trial.automaticRelation = 'independent'
    trial.relationHistory = [{ actor: 'reviewer', at: 10, reason: '', related: true }]
    const client = new QueryClient()
    const router = createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })
    const panel = () => (
      <RouterContextProvider router={router}>
        <QueryClientProvider client={client}>
          <CheckTrialPanel view={view} trialId={trial.id} go={vi.fn()} />
        </QueryClientProvider>
      </RouterContextProvider>
    )
    const { rerender } = render(panel())
    const action = { name: zh ? '更正同源声明' : 'Correct declaration' }
    fireEvent.click(screen.getByRole('button', action))
    const confirm = screen.getByRole('button', {
      name: zh ? '保存声明变更' : 'Save declaration change',
    })
    expect(confirm).toHaveProperty('disabled', true)
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), {
      target: { value: '  Different tickets  ' },
    })
    view.busy = true
    rerender(panel())
    expect(confirm).toHaveProperty('disabled', true)
    expect(within(screen.getByRole('dialog')).getByRole('textbox').closest('[inert]')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    view.busy = false
    rerender(panel())
    fireEvent.click(confirm)
    view.command.banner = (refresh) => (
      <button type="button" onClick={refresh}>
        409 · Refresh
      </button>
    )
    rerender(panel())
    fireEvent.click(within(screen.getByRole('dialog')).getByText('409 · Refresh'))
    expect(view.refresh).toHaveBeenCalledOnce()
    view.check.version = 8
    rerender(panel())
    expect(confirm).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: zh ? /保留理由/ : /Keep reason/ }))
    vi.mocked(view.send).mockResolvedValueOnce(view.check)
    fireEvent.click(confirm)
    expect(view.send).toHaveBeenLastCalledWith(view.path + '/actions', {
      action: 'correct-relation',
      expectedVersion: 8,
      trialId: trial.id,
      related: false,
      reason: 'Different tickets',
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    trial.currentRelation = 'independent'
    trial.relationHistory.push({
      actor: 'author',
      at: 20,
      reason: 'Different tickets',
      related: false,
    })
    rerender(panel())
    expect(
      screen.getByText(zh ? /按更正后的关系统计/ : /Counted using the corrected relationship/),
    ).toBeTruthy()
    expect(screen.queryByText(zh ? /不计独立收益/ : /exclude this trial/)).toBeNull()
    fireEvent.click(screen.getByText(zh ? /同源声明与更正记录/ : /Declaration history/))
    expect(screen.getByText(/Different tickets/)).toBeTruthy()
    trial.judgments.push({
      actor: 'reviewer',
      at: 24,
      requestId: 'j',
      expectedSequence: 0,
      classification: 'new-finding',
      effective: 'new-finding',
      missing: [],
      explanation: 'confirmed',
      observedFailure: 'failed',
      independentExpectation: 'expected',
      originalCheckEvidence: 'passed',
      originalCandidate: 'candidate',
      evidenceRefs: ['before'],
      replacementReason: '',
      confirmed: true,
    })
    trial.receipt.state = 'completed'
    view.check.sourceAvailable = true
    rerender(panel())
    expect(screen.getByText(zh ? /试用缺少可回放/ : /No replayable candidate files/)).toBeTruthy()
    trial.target.files = [{ path: 'notice.ts', bytes: 5, digest: 'receipt' }]
    trial.target.paths = ['notice.ts']
    rerender(panel())
    expect(screen.getByRole('button', { name: zh ? '选入评测' : 'Add to evaluation' })).toBeTruthy()
    trial.currentRelation = 'regression'
    trial.relationHistory.push({
      actor: 'author',
      at: 30,
      reason: 'shared after all',
      related: true,
    })
    rerender(panel())
    expect(screen.getAllByText(term(zh, 'unverified')).length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('#1 · ' + term(zh, 'new-finding'))).toBeTruthy()
    expect(screen.queryByText(term(zh, 'new-finding'))).toBeNull()
    trial.automaticRelation = 'original'
    trial.currentRelation = 'original'
    rerender(panel())
    expect(screen.queryByRole('button', { name: zh ? '声明同源' : 'Declare related' })).toBeNull()
    expect(screen.queryByRole('button', action)).toBeNull()
  },
)
test.each([true, false])('show the current and initial trial relation zh=%s', (zh) => {
  const { view, trial } = fixture(zh)
  trial.currentRelation = 'original'
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CheckTrialPanel view={view} trialId={trial.id} go={vi.fn()} />
    </QueryClientProvider>,
  )
  expect(screen.getByText(zh ? /按最新来源统计/ : /Current sources exclude/).textContent).toContain(
    term(zh, 'independent'),
  )
  expect(screen.getByText(term(zh, 'original'))).toBeTruthy()
})
test.each([true, false])(
  'the pending group distinguishes history from its current classification zh=%s',
  (zh) => {
    const { view } = fixture(zh)
    view.check.stats.unjudged = 1
    Object.assign(view.check.stats.groups[0]!, {
      first: 'new-finding',
      latest: 'new-finding',
      relation: 'original',
    })
    render(<CheckEffects view={view} />)
    fireEvent.click(screen.getByRole('button', { name: zh ? /待判目标/ : /Unjudged/ }))
    const group = screen.getByText(zh ? /首次有效/ : /First verified/)
    expect(group.textContent).toContain(term(zh, 'new-finding') + ' → ')
    expect(group.textContent).toContain((zh ? '当前' : 'Current') + ' · ' + term(zh, 'unverified'))
  },
)
test('manual evidence is counted by distinct required name, not by keystrokes', () => {
  expect(checkEvidenceNames('log\n log \n\nrecord')).toEqual(['log', 'record'])
  expect(
    missingReviewFields({
      ...emptyReviewCheck(),
      method: { kind: 'manual', steps: 'run', requiredEvidence: '' },
    }),
  ).toContain('requiredEvidence')
  const { view, trial } = fixture()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CheckTrialPanel view={view} trialId={trial.id} go={vi.fn()} />
    </QueryClientProvider>,
  )
  const send = screen.getByRole('button', { name: '提交人工观察' })
  expect(send).toHaveProperty('disabled', true)
  for (const name of [/实测情况/, /log/])
    fireEvent.change(screen.getByRole('textbox', { name }), { target: { value: '1 sent' } })
  expect(send).toHaveProperty('disabled', true)
  fireEvent.change(screen.getByRole('textbox', { name: /record/ }), {
    target: { value: '2 expected' },
  })
  fireEvent.click(send)
  expect(view.send).toHaveBeenCalledWith(
    '/api/check-trials/one~attempt/observations',
    expect.objectContaining({
      result: 'inconclusive',
      evidence: [
        { name: 'log', content: '1 sent' },
        { name: 'record', content: '2 expected' },
      ],
    }),
  )
})
test.each(['预约只允许一次', '通知应分别投递', '权限变更需要确认'])(
  'RFC-702 %s uses actual proof and candidate identity',
  (constraint) => {
    const { trial } = fixture()
    trial.receipt.state = 'completed'
    trial.observation = {
      actor: 'a',
      at: 10,
      requestId: 'read',
      expectedSequence: 0,
      actual: constraint,
      result: 'failed',
      evidence: [],
    }
    const judgment = {
      classification: 'new-finding' as const,
      expectedSequence: 0,
      confirmed: true,
      explanation: 'mark',
      observedFailure: constraint,
      independentExpectation: 'contract',
      originalCheckEvidence: 'missed',
      originalCandidate: trial.target.candidate,
      evidenceRefs: ['receipt'],
      replacementReason: '',
    }
    expect(reviewJudgmentGaps('independent', trial, judgment)).toEqual([])
    expect(reviewJudgmentGaps('regression', trial, judgment)).toEqual(['independent-target'])
    expect(
      reviewJudgmentGaps('independent', trial, {
        ...judgment,
        evidenceRefs: [],
        originalCandidate: 'other',
      }),
    ).toEqual(['original-evidence', 'same-candidate'])
    expect(
      reviewJudgmentGaps('independent', trial, {
        ...judgment,
        classification: 'not-applicable',
        evidenceRefs: [],
      }),
    ).toEqual([])
  },
)
test('material, results and historical trial navigation stay distinct in English', () => {
  const { view, trial } = fixture(false)
  const { container } = render(
    <>
      <MaterialSummary
        target={{ ...trial.target, files: [{ path: 'same.ts', digest: 'f', bytes: 14 }] }}
        files={[{ path: 'same.ts', digest: 'f', content: 'booking status' }]}
        zh={false}
      />
      <CheckEffects view={view} />
    </>,
  )
  expect(screen.getByText(/Candidate digest/)).toBeDefined()
  expect(screen.getByText('booking status')).toBeDefined()
  fireEvent.click(within(container).getByRole('button', { name: /Manual steps/ }))
  expect(view.pick).toHaveBeenCalledWith('one', 'trial', trial.id)
})
test('an unsubmitted comment cannot open a draft', () => {
  render(<ReviewCheckEntry taskId="task" docVersionId="doc" commentId="comment" pending />)
  expect(screen.queryByRole('button')).toBeNull()
})

test('a closed observation and a changed judgment retain unsent evidence until reconciled', () => {
  const { trial, view } = fixture(false)
  const client = new QueryClient()
  const panel = () => (
    <QueryClientProvider client={client}>
      <CheckTrialPanel view={view} trialId={trial.id} go={vi.fn()} />
    </QueryClientProvider>
  )
  const page = render(panel())
  fireEvent.change(screen.getByRole('textbox', { name: /Actual behavior/ }), {
    target: { value: 'local observation' },
  })
  trial.receipt.state = 'completed'
  trial.observation = {
    at: 20,
    actor: 'reviewer',
    expectedSequence: 0,
    requestId: 'another',
    result: 'failed',
    actual: 'saved elsewhere',
    evidence: [],
  }
  page.rerender(panel())
  expect(screen.getByText(/^local observation/)).toBeTruthy()
  expect(screen.getByText('saved elsewhere')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Submit manual observation' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Discard local observation' }))
  const input = screen.getByRole('textbox', { name: /Explanation/ })
  fireEvent.change(input, { target: { value: 'local explanation' } })
  trial.judgments.push({
    classification: 'unverified',
    explanation: 'remote explanation',
    observedFailure: '',
    independentExpectation: '',
    originalCheckEvidence: '',
    originalCandidate: '',
    evidenceRefs: [],
    replacementReason: '',
    confirmed: false,
    expectedSequence: 0,
    actor: 'reviewer',
    at: 30,
    effective: 'unverified',
    requestId: 'judgment',
    missing: [],
  })
  page.rerender(panel())
  expect(screen.getByRole('textbox', { name: /Explanation/ })).toHaveProperty(
    'value',
    'local explanation',
  )
  const save = screen.getByRole('button', { name: 'Save revised judgment' })
  expect(save).toHaveProperty('disabled', true)
  fireEvent.click(screen.getByRole('button', { name: 'Keep input and revise latest' }))
  const why = screen.getByRole('textbox', { name: /reason|revise|revision|change/i })
  fireEvent.change(why, { target: { value: 'additional proof' } })
  fireEvent.click(save)
  expect(view.send).toHaveBeenCalledWith(
    expect.stringContaining('/judgments'),
    expect.objectContaining({
      expectedSequence: 1,
      explanation: 'local explanation',
      confirmed: false,
    }),
  )
})

test('a saved draft follows the edit head without replacing the local form or altering a fixed older revision', () => {
  const { view } = fixture(false)
  const check = view.check
  const v1 = {
    ...check.revisions[0]!,
    parent: null,
    author: 'writer',
    createdAt: 1,
    digest: 'one',
    events: [{ state: 'draft' as const, reason: '', actor: 'writer', at: 1 }],
  }
  const v2 = { ...v1, parent: 1, revision: 2, digest: 'two' }
  Object.assign(check, {
    version: 2,
    editHead: 2,
    status: 'open',
    canManage: true,
    sourceAvailable: true,
    activeRevision: null,
    sources: [],
    state: 'draft',
    suggestions: [],
    handoffs: [],
    revisions: [v1, v2],
  })
  view.revision = 2
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const editor = () => (
    <QueryClientProvider client={client}>
      <CheckEditor view={view} go={(fn) => fn()} />
    </QueryClientProvider>
  )
  const page = render(editor())
  fireEvent.change(screen.getByRole('textbox', { name: /Business constraint/ }), {
    target: { value: 'local copy' },
  })
  check.revisions.push({
    ...v2,
    parent: 2,
    revision: 3,
    content: { ...v2.content, constraint: 'remote copy', method: { kind: 'unassigned' } },
  })
  check.editHead = 3
  check.version = 3
  page.rerender(editor())
  expect(screen.getByRole('textbox', { name: /Business constraint/ })).toHaveProperty(
    'value',
    'local copy',
  )
  fireEvent.click(screen.getByRole('button', { name: 'Keep my edits' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save new draft' }))
  expect(view.send).toHaveBeenCalledWith(
    expect.stringContaining('/revisions'),
    expect.objectContaining({
      expectedVersion: 3,
      expectedRevision: 3,
      content: expect.objectContaining({ constraint: 'local copy' }),
    }),
  )
  check.version = 4
  page.rerender(editor())
  fireEvent.click(screen.getByRole('button', { name: 'Load latest' }))
  expect(screen.getByRole('textbox', { name: /Business constraint/ })).toHaveProperty(
    'value',
    'remote copy',
  )
  expect(screen.getByRole('combobox', { name: 'How to check' }).textContent).toContain(
    'Not selected',
  )
  expect(screen.queryByRole('textbox', { name: /Required evidence/ })).toBeNull()
  page.unmount()
  render(editor())
  expect(screen.queryByRole('textbox', { name: /Business constraint/ })).toBeNull()
})

test('localized limitations keep the node id and a reason in both languages', () => {
  for (const code of [
    'unversioned-runtime',
    'disconnected-node',
    'unsupported-output',
    'missing-agent',
    'sample-id-mismatch',
    'missing-review-result',
    'invalid-review-result',
  ]) {
    expect(term(true, code + ':N1')).toMatch(/[\u4e00-\u9fff].*N1/)
    expect(term(false, code + ':N1')).not.toContain(code)
  }
})
