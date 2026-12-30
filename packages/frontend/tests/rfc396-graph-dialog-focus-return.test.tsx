// Locks where keyboard focus goes after a successful save in the graph-development workspace.
//
// The defect: the dialog of “补充 MR 观察” handed focus back to its trigger while that trigger was
// still disabled. `busy` was React Query's `isPending`, which reaches the page through a timer, so
// the dialog could be removed first; focus() on a disabled button does nothing and Dialog does not
// try again. A keyboard or screen-reader user was left on the page body.
// CI saw it as the focus assertion of e2e/rfc396-graph-care-repair.spec.ts: 20 jobs in 19 runs from
// 2026-12-14 to 2026-12-26 (first 49434206920; both attempts failed in 50221215645). The list is in
// docs/audit-backlog.md under that file name.
//
// Two shapes, each opened here on purpose instead of waiting for the race:
//   1. dialogs that close after the operation: React Query's notices are held back, so the close is
//      rendered before the notice that the operation has settled;
//   2. dialogs that closed inside the operation: the refresh that ends the operation is held back,
//      so an early close is rendered while the trigger is still disabled (lost every time).
// A third way to the page body: what opened the dialog is no longer on the page when it closes. The
// window of a repair (RFC-748) stays open when the task ends or a newer verification passes, and the
// notice with its button goes meanwhile.
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  defaultScheduler,
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import type {
  GraphAcceptanceReview,
  GraphElement,
  GraphObligationV2,
  GraphReviewItem,
  GraphVerificationRepair,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { GraphDesignWorkspace } from '@/features/development-automation/graph-development/GraphDesignWorkspace'
import type {
  GraphEvidenceData,
  GraphWorkspaceData,
} from '@/features/development-automation/graph-development/graphDesignModel'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}))
vi.mock('@tanstack/react-router', () => ({
  useBlocker: () => ({ status: 'idle' }),
  Link: ({ children }: { children: ReactNode }) => <a href="#fixture">{children}</a>,
}))
vi.mock('@/features/development-automation/graph-development/GraphModelView', () => ({
  GraphModelView: () => <div>diagram</div>,
}))
vi.mock('@/components/prose/Prose', () => ({
  Prose: ({ body }: { body: string }) => <div>{body}</div>,
}))

const DESIGN = '/api/development-designs/design'
const requirement: Extract<GraphElement, { kind: 'requirement' }> = {
  id: 'schedule',
  kind: 'requirement',
  label: '时段不重复',
  description: '同一时段只保留一个预约',
  revision: 1,
  sourceIds: [],
  obligationIds: ['pipeline', 'manual'],
}
const arrangement = {
  revision: 1,
  elementIds: ['schedule'],
  concernIds: [],
  expectation: { sourceIds: [], expected: '只有一个成功', pending: '', inference: '' },
}
const mrCheck: GraphObligationV2 = {
  ...arrangement,
  id: 'pipeline',
  stage: 'mergeRequest',
  statement: '合入前流水线通过',
  verification: {
    kind: 'mr',
    fact: 'current-pipeline',
    method: 'manual',
    scope: 'head',
    instructions: '打开流水线页面',
    requiredEvidence: '流水线记录',
  },
}
const manualCheck: GraphObligationV2 = {
  ...arrangement,
  id: 'manual',
  stage: 'candidate',
  statement: '两个窗口同时提交',
  verification: { kind: 'manual', owner: null, when: null, instructions: '同时提交两次' },
}

const failedCandidate: GraphVerificationRepair = {
  state: 'available',
  verificationId: 'verification',
  basisId: 'basis',
  reviewReceiptId: 'receipt',
  failures: [{ key: 'step-failed:unit', kind: 'step-failed', summary: 'checks@1 unit' }],
  forPeople: [],
  notRun: [],
  omitted: [],
  repairs: { rounds: 0, lastChangedNothing: false },
  unfinishedRound: false,
  published: false,
  limits: false,
}

let data: GraphWorkspaceData
let review: GraphAcceptanceReview & { snapshot: GraphEvidenceData }
/** What the design of the first version says about a failed verification; the second says it in its review. */
let repair: GraphVerificationRepair | null
let refreshGate: Promise<void> | null
let refreshRequested: boolean
const clients: QueryClient[] = []

function workspaceFixture(): GraphWorkspaceData {
  return {
    document: {
      schemaVersion: 1,
      id: 'design',
      caseId: 'case',
      revision: 3,
      repositoryId: 'repo',
      repositoryBaseline: null,
      title: '预约设计',
      goals: ['避免重复预约'],
      concerns: [],
      elements: [requirement],
      relations: [],
      models: [],
      views: [],
      sources: [],
      obligations: [],
    },
    currentRevision: 3,
    presentationRevision: 1,
    presentation: {},
    host: {
      caseId: 'case',
      state: 'waiting',
      executionRef: null,
      workItemRef: null,
      editableClarify: null,
    },
    revisions: [{ revision: 3, createdAt: 10 }],
    proposals: [],
    requests: [],
    bases: [],
    executionLinks: [],
  }
}

/** The design reviewed by requirement, with `check` as the one that is selected. */
function reviewByRequirement(check: GraphObligationV2) {
  data.document.schemaVersion = 2
  data.document.obligations = [mrCheck, manualCheck]
  const item: GraphReviewItem = {
    obligation: check,
    state: 'pending',
    reasons: [],
    binding: check.stage === 'mergeRequest' ? 'binding' : null,
    observed: [],
    receipts: [],
    evidence: [],
  }
  review = {
    target: {
      revision: 3,
      basisId: 'basis',
      basisDigest: 'digest',
      candidateTreeOid: 'tree',
      commitSha: 'commit',
      mergeRequestRef: 'repo!42',
      status: 'active',
      targetSha: 'target',
      webUrl: null,
      compareId: null,
    },
    verification: {
      state: 'ready',
      binding: { implementationRoundRef: 'round', basisId: 'basis', basisDigest: 'digest' },
      checks: [{ id: 'manual', statement: '两个窗口同时提交', requirements: ['时段不重复'] }],
      outcome: 'not-run',
    },
    requirements: [
      {
        requirement,
        sources: [],
        items: [item],
        traces: [],
        blockers: [],
        changed: false,
        requiresAttention: true,
      },
    ],
    excluded: [],
    decisionChanges: [
      {
        watch: {
          id: 'watch',
          requirementId: 'schedule',
          anchor: 'retain',
          premise: '保留事件',
          source: { id: 'old', revision: 1, digest: '0'.repeat(64) },
          decision: { label: '沿用唯一约束', description: '', rationale: '', tradeoff: '' },
          revisitWhen: '并发变大',
          alternatives: '排队处理',
          dependencyIds: ['schedule'],
          paths: [],
          fingerprints: [],
          blobs: [],
        },
        state: 'changed',
        reasons: [],
        dependencyDigest: 'next',
        judgments: [],
      },
    ],
    verificationGaps: [],
    comparisonUnavailable: false,
    delivery: { mergeRequest: true, pipeline: true },
    attention: 1,
    blockers: 0,
    waiting: 0,
    snapshot: {
      evidence: [],
      traces: [],
      obligations: [],
      candidate: {
        basisId: 'basis',
        basisDigest: 'digest',
        candidateTreeOid: 'tree',
        obligationIds: ['manual'],
      },
      repair: null,
    },
  }
}

beforeEach(() => {
  data = workspaceFixture()
  repair = null
  refreshGate = null
  refreshRequested = false
  vi.spyOn(api, 'get').mockImplementation((async (path: string) => {
    if (path.endsWith('/case/design')) return { id: 'design' }
    if (path.endsWith('/verification-profiles')) return []
    if (path.endsWith('/evidence')) return { evidence: [], traces: [], obligations: [], repair }
    if (path.endsWith('/acceptance-review')) return review
    if (path.startsWith(DESIGN + '/bases/')) {
      const id = path.slice((DESIGN + '/bases/').length)
      return {
        basis: { id, digest: `digest-of-${id}`, document: data.document, files: [] },
        staleIds: [],
      }
    }
    if (path.startsWith(DESIGN + '/proposals/'))
      return {
        id: 'feedback',
        kind: 'code-feedback',
        status: 'proposed',
        invocationRef: 'build',
        readSet: [],
        plan: null,
        explanation: '实现报告限制',
        document: data.document,
      }
    if (path === DESIGN) {
      if (refreshGate) {
        refreshRequested = true
        await refreshGate
      }
      return data
    }
    throw new Error(`unexpected fixture query:${path}`)
  }) as typeof api.get)
  vi.spyOn(api, 'post').mockRejectedValue(new Error('unexpected fixture command'))
})
afterEach(() => {
  notifyManager.setScheduler(defaultScheduler)
  cleanup()
  for (const client of clients.splice(0)) client.clear()
  vi.restoreAllMocks()
})

function open({ executionAvailable = true } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  clients.push(client)
  render(
    <QueryClientProvider client={client}>
      <GraphDesignWorkspace caseId="case" canOperate executionAvailable={executionAvailable} />
    </QueryClientProvider>,
  )
}

const button = (name: string | RegExp, scope?: HTMLElement) =>
  (scope ? within(scope) : screen).getByRole<HTMLButtonElement>('button', { name })
const dialogGone = (name: string) =>
  waitFor(() => expect(screen.queryByRole('dialog', { name })).toBeNull())
const focusReturnsTo = (trigger: HTMLElement) =>
  waitFor(() => expect(document.activeElement).toBe(trigger))

async function dialogWithFocus(name: string) {
  const dialog = await screen.findByRole('dialog', { name })
  // Focus has to have left the trigger, otherwise its return would prove nothing.
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
  return dialog
}

/** Opens a dialog the way a keyboard user does: from the focused trigger. */
async function openFrom(trigger: HTMLElement, name: string) {
  trigger.focus()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(trigger)
  return dialogWithFocus(name)
}

/** The next command stays unanswered until the test settles it, even before it has been sent. */
function holdCommand() {
  let answer!: (value: unknown) => void
  let fail!: (error: Error) => void
  const answered = new Promise<unknown>((resolve, reject) => {
    answer = resolve
    fail = reject
  })
  vi.mocked(api.post).mockImplementationOnce(() => answered)
  return { answer, fail }
}

/** The refresh after a successful command stays open, and with it the operation. */
function holdRefresh() {
  let release!: () => void
  refreshRequested = false
  refreshGate = new Promise((resolve) => {
    release = () => {
      refreshGate = null
      resolve()
    }
  })
  return { release: () => release() }
}

/** Shape 1: the close is rendered before React Query reports that the operation has settled. */
async function saveBeforeNotice(submit: HTMLElement, trigger: HTMLButtonElement, dialog: string) {
  const command = holdCommand()
  fireEvent.click(submit)
  await waitFor(() => expect(trigger.disabled).toBe(true))
  const notices: Array<() => void> = []
  notifyManager.setScheduler((notice) => {
    notices.push(notice)
  })
  try {
    command.answer({})
    await dialogGone(dialog)
  } finally {
    notifyManager.setScheduler(defaultScheduler)
    act(() => {
      for (const notice of notices.splice(0)) notice()
    })
  }
}

/** Shape 2: whatever closes inside the operation is rendered while the operation still runs. */
async function saveBeforeRefresh(
  submit: HTMLElement,
  busyButton: HTMLButtonElement,
  dialog: string,
  response: unknown,
) {
  const command = holdCommand()
  fireEvent.click(submit)
  await waitFor(() => expect(busyButton.disabled).toBe(true))
  const refresh = holdRefresh()
  try {
    command.answer(response)
    await waitFor(() => expect(refreshRequested).toBe(true))
    // Leaving act() renders everything queued so far, an early close included.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  } finally {
    refresh.release()
  }
  await dialogGone(dialog)
}

async function openObservation() {
  reviewByRequirement(mrCheck)
  open()
  const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: '补充 MR 观察' })
  const dialog = await openFrom(trigger, '提交 MR 观察材料')
  fireEvent.change(within(dialog).getByRole('textbox', { name: /流水线记录/ }), {
    target: { value: '流水线 42 全部通过' },
  })
  fireEvent.change(within(dialog).getByRole('textbox', { name: /观察摘要/ }), {
    target: { value: '通过' },
  })
  return { trigger, dialog, save: button('保存观察', dialog) }
}

test('saving an MR observation returns focus to its trigger even when the close is rendered first', async () => {
  const { trigger, save } = await openObservation()
  await saveBeforeNotice(save, trigger, '提交 MR 观察材料')
  await focusReturnsTo(trigger)
  expect(vi.mocked(api.post).mock.calls.map(([path]) => path)).toEqual([
    `${DESIGN}/mr-observations`,
  ])
})

test('saving an architecture judgment returns focus to its trigger even when the close is rendered first', async () => {
  reviewByRequirement(mrCheck)
  open()
  const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: '记录判断' })
  const dialog = await openFrom(trigger, '沿用唯一约束')
  fireEvent.change(within(dialog).getByRole('textbox', { name: /理由和依据/ }), {
    target: { value: '还缺并发数据' },
  })
  await saveBeforeNotice(button('保存判断', dialog), trigger, '沿用唯一约束')
  await focusReturnsTo(trigger)
  expect(vi.mocked(api.post).mock.calls[0]).toEqual([
    `${DESIGN}/decision-watches`,
    expect.objectContaining({ action: 'judge', reason: '还缺并发数据' }),
  ])
})

test('saving a manual acceptance returns focus to its trigger even when the close is rendered first', async () => {
  reviewByRequirement(manualCheck)
  open()
  const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: '记录人工验收' })
  const dialog = await openFrom(trigger, '记录候选的人工验收')
  fireEvent.change(within(dialog).getByRole('textbox', { name: '操作与观察结果' }), {
    target: { value: '两个窗口都成功了' },
  })
  fireEvent.click(within(dialog).getByRole('combobox', { name: '结论' }))
  fireEvent.mouseDown(await screen.findByRole('option', { name: '未通过' }))
  await saveBeforeNotice(button('保存验收结论', dialog), trigger, '记录候选的人工验收')
  await focusReturnsTo(trigger)
  expect(vi.mocked(api.post).mock.calls[0]).toEqual([
    `${DESIGN}/acceptance`,
    expect.objectContaining({ result: 'failed' }),
  ])
})

interface Opened {
  trigger: HTMLButtonElement
  dialog: HTMLElement
  submit: HTMLButtonElement
}
interface DialogCase {
  what: string
  dialog: string
  path: string
  response: unknown
  open: () => Promise<Opened>
  /** Leaves the dialog that the success opens, if there is one. */
  leave?: () => Promise<void>
}

async function openVerification(triggerName: string): Promise<Opened> {
  reviewByRequirement(manualCheck)
  open()
  const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: triggerName })
  const dialog = await openFrom(trigger, '重新验证整个候选？')
  return { trigger, dialog, submit: button('提交验证', dialog) }
}
async function openRequest(triggerName: string, title: string): Promise<Opened> {
  open()
  const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: triggerName })
  const dialog = await openFrom(trigger, title)
  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '补充取消规则' } })
  return { trigger, dialog, submit: button('提交请求', dialog) }
}
async function openScope(): Promise<Opened> {
  open()
  const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: '预览实现依据' })
  const dialog = await openFrom(trigger, '选择本次实现范围')
  return { trigger, dialog, submit: button('生成可审核预览', dialog) }
}
/** A new basis is shown right after its scope: the scope trigger is where focus belongs. */
async function openBasisFromScope(submitName: string): Promise<Opened> {
  data.executionLinks = [
    {
      receipt: {
        id: 'receipt',
        basisDigest: 'digest-of-created',
        taskId: 'task',
        decision: 'approved',
        reason: '可以实现',
        decidedAt: 1,
      },
    },
  ]
  const { trigger, submit: preview } = await openScope()
  vi.mocked(api.post).mockResolvedValueOnce({ basis: { id: 'created' } })
  fireEvent.click(preview)
  const dialog = await dialogWithFocus('实现依据')
  const submit = button(submitName, dialog)
  await waitFor(() => expect(submit.disabled).toBe(false))
  vi.mocked(api.post).mockClear()
  return { trigger, dialog, submit }
}

const closedInsideTheOperation: DialogCase[] = [
  {
    what: 'candidate verification, from the selected check',
    dialog: '重新验证整个候选？',
    path: '/verification-requests',
    response: {},
    // This trigger was even taken out of the page while busy, not only disabled.
    open: () => openVerification('验证本次候选'),
  },
  {
    what: 'candidate verification, from the panel header',
    dialog: '重新验证整个候选？',
    path: '/verification-requests',
    response: {},
    open: () => openVerification('重新验证候选'),
  },
  {
    what: 'design call',
    dialog: '生成设计提案',
    path: '/actions',
    response: {},
    open: () => openRequest('调整图组合', '生成设计提案'),
  },
  {
    what: 'further clarification',
    dialog: '补充澄清',
    path: '/clarification-requests',
    response: { caseId: 'case' },
    open: () => openRequest('围绕此处继续澄清', '补充澄清'),
  },
  {
    what: 'implementation scope, through the basis it opens',
    dialog: '选择本次实现范围',
    path: '/baseline-previews',
    response: { basis: { id: 'created' } },
    open: openScope,
    leave: async () => {
      const basis = await dialogWithFocus('实现依据')
      expect(await within(basis).findByText('digest-of-created')).toBeTruthy()
      fireEvent.click(button('common.close', basis))
      await dialogGone('实现依据')
    },
  },
  {
    what: 'human review of a new basis',
    dialog: '实现依据',
    path: '/review-requests',
    response: {},
    open: () => openBasisFromScope('请求人工审核'),
  },
  {
    what: 'implementation of a new basis',
    dialog: '实现依据',
    path: '/implementation-requests',
    response: {},
    open: () => openBasisFromScope('按此依据发起实现'),
  },
]

test.each(closedInsideTheOperation)(
  'success returns focus to the trigger: $what',
  async ({ dialog, path, response, open: openDialog, leave }) => {
    const { trigger, submit } = await openDialog()
    await saveBeforeRefresh(submit, trigger, dialog, response)
    await leave?.()
    await focusReturnsTo(trigger)
    expect(vi.mocked(api.post).mock.calls.map(([url]) => url)).toEqual([DESIGN + path])
  },
)

test.each(closedInsideTheOperation)(
  'failure keeps the dialog, shows the error and allows another try: $what',
  async ({ open: openDialog }) => {
    const { trigger, dialog, submit } = await openDialog()
    const command = holdCommand()
    fireEvent.click(submit)
    await waitFor(() => expect(trigger.disabled).toBe(true))
    command.fail(new Error('服务暂时不可用'))
    expect(await within(dialog).findByText('服务暂时不可用')).toBeTruthy()
    await waitFor(() => expect(submit.disabled).toBe(false))
    expect(dialog.isConnected).toBe(true)
    expect(trigger.isConnected).toBe(true)
    expect(trigger.disabled).toBe(false)
  },
)

// These two also close inside the operation, but the button that opens them is never disabled by
// it. They were not changed; the cases say that focus does return there.
test('applying a proposal returns focus to its trigger', async () => {
  data.proposals = [{ id: 'feedback', status: 'proposed', createdAt: 1 }]
  open()
  const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: /查看提案差异/ })
  const dialog = await openFrom(trigger, '比较设计提案')
  const apply = button('应用此提案', dialog)
  await waitFor(() => expect(apply.disabled).toBe(false))
  await saveBeforeRefresh(apply, apply, '比较设计提案', { status: 'accepted' })
  await focusReturnsTo(trigger)
})

test('judging a reported gap returns focus to the trigger of its proposal', async () => {
  data.proposals = [{ id: 'feedback', status: 'proposed', createdAt: 1 }]
  open()
  const trigger = await screen.findByRole<HTMLButtonElement>('button', { name: /查看提案差异/ })
  const proposal = await openFrom(trigger, '比较设计提案')
  fireEvent.click(await within(proposal).findByRole('button', { name: '判定不构成缺口' }))
  const dialog = await dialogWithFocus('判定不构成缺口')
  fireEvent.change(within(dialog).getByRole('textbox', { name: /判定理由/ }), {
    target: { value: '属于明确排除的范围' },
  })
  const save = button('保存判定', dialog)
  await saveBeforeRefresh(save, save, '判定不构成缺口', {})
  await dialogGone('比较设计提案')
  await focusReturnsTo(trigger)
})

test('the buttons are disabled from the click until the operation has ended', async () => {
  const { trigger, dialog, save } = await openObservation()
  const buttons = [trigger, save, button('取消', dialog), button('编辑设计与验证安排')]
  const disabled = () => buttons.map((item) => item.disabled)
  expect(disabled()).toEqual([false, false, false, false])
  const command = holdCommand()
  fireEvent.click(save)
  // In the render of the click itself, not one timer later.
  expect(disabled()).toEqual([true, true, true, true])
  const refresh = holdRefresh()
  try {
    command.answer({})
    await waitFor(() => expect(refreshRequested).toBe(true))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    // Saved, but the page still shows the records from before: the operation has not ended.
    expect(dialog.isConnected).toBe(true)
    expect(disabled()).toEqual([true, true, true, true])
  } finally {
    refresh.release()
  }
  await dialogGone('提交 MR 观察材料')
  expect(trigger.disabled).toBe(false)
  expect(button('编辑设计与验证安排').disabled).toBe(false)
})

// Pins the counter behind the flag: with a plain on/off flag the first operation to end would
// enable the buttons while the second still runs. Two separate click events cannot get here,
// because each click is rendered, and the button with it disabled, before the next one arrives.
test('two saves in one batch keep the buttons disabled until both have ended', async () => {
  const { trigger, save } = await openObservation()
  const first = holdCommand()
  const second = holdCommand()
  act(() => {
    save.click()
    save.click()
  })
  await waitFor(() => expect(vi.mocked(api.post)).toHaveBeenCalledTimes(2))
  expect([trigger.disabled, save.disabled]).toEqual([true, true])
  first.fail(new Error('服务暂时不可用'))
  // Leaving act() renders everything the failure has queued.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect([trigger.disabled, save.disabled]).toEqual([true, true])
  second.answer({})
  await dialogGone('提交 MR 观察材料')
  expect(trigger.disabled).toBe(false)
  await focusReturnsTo(trigger)
})

// “验证本次候选” is on the page exactly while the candidate can be verified. A running operation
// only disables it: a button taken away could not get the focus back.
test('the verify button of the selected check stays in place, disabled, while an operation runs', async () => {
  const { dialog, submit } = await openVerification('重新验证候选')
  const verify = button('验证本次候选')
  expect(verify.disabled).toBe(false)
  const command = holdCommand()
  fireEvent.click(submit)
  expect(button('验证本次候选')).toBe(verify)
  expect(verify.disabled).toBe(true)
  command.fail(new Error('服务暂时不可用'))
  expect(await within(dialog).findByText('服务暂时不可用')).toBeTruthy()
  await waitFor(() => expect(verify.disabled).toBe(false))
  expect(button('验证本次候选')).toBe(verify)
})

test.each([
  { why: 'execution is not available', executionAvailable: false, state: 'ready' as const },
  { why: 'the candidate is out of date', executionAvailable: true, state: 'stale' as const },
])('the selected check has no verify button when $why', async ({ executionAvailable, state }) => {
  reviewByRequirement(manualCheck)
  review.verification!.state = state
  open({ executionAvailable })
  // Its neighbour in the same row is there, so the row has been rendered.
  expect(await screen.findByRole('button', { name: '记录人工验收' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: '验证本次候选' })).toBeNull()
})

test('a failed observation shows its error, keeps the input and enables the buttons again', async () => {
  const { trigger, dialog, save } = await openObservation()
  const command = holdCommand()
  fireEvent.click(save)
  await waitFor(() => expect(trigger.disabled).toBe(true))
  command.fail(new Error('服务暂时不可用'))
  expect(await within(dialog).findByText('服务暂时不可用')).toBeTruthy()
  await waitFor(() => expect(save.disabled).toBe(false))
  expect(button('取消', dialog).disabled).toBe(false)
  expect(trigger.disabled).toBe(false)
  expect(within(dialog).getByRole('textbox', { name: /观察摘要/ })).toHaveProperty('value', '通过')
  // The second try is the same business request and ends like a first one.
  await saveBeforeNotice(save, trigger, '提交 MR 观察材料')
  await focusReturnsTo(trigger)
  const calls = vi.mocked(api.post).mock.calls
  expect(calls).toHaveLength(2)
  expect(calls[1]).toEqual(calls[0])
})

// The basis dialog may be left while its request runs. Closing after the operation must not take
// away another basis that the user has opened meanwhile.
test('a finished basis request does not close a basis opened after it', async () => {
  data.bases = [
    { id: 'first', createdAt: 1 },
    { id: 'second', createdAt: 2 },
  ]
  open()
  const [first, second] = await screen.findAllByRole<HTMLButtonElement>('button', {
    name: /查看依据/,
  })
  const dialog = await openFrom(first!, '实现依据')
  const submit = button('请求人工审核', dialog)
  await waitFor(() => expect(submit.disabled).toBe(false))
  const command = holdCommand()
  fireEvent.click(submit)
  await waitFor(() => expect(submit.disabled).toBe(true))
  fireEvent.click(button('common.close', dialog))
  await dialogGone('实现依据')
  const next = await openFrom(second!, '实现依据')
  expect(await within(next).findByText('digest-of-second')).toBeTruthy()
  command.answer({})
  await waitFor(() => expect(button('请求人工审核', next).disabled).toBe(false))
  expect(within(next).getByText('digest-of-second')).toBeTruthy()
})

test.each([
  { version: 1, meanwhile: 'the task has ended' },
  { version: 1, meanwhile: 'a newer verification has passed' },
  { version: 2, meanwhile: 'the task has ended' },
  { version: 2, meanwhile: 'a newer verification has passed' },
] as const)(
  'a repair window whose notice is gone gives focus to the part of the page around it: design of version $version, $meanwhile',
  async ({ version, meanwhile }) => {
    const say = (next: GraphVerificationRepair | null) => {
      if (version === 1) repair = next
      else review = { ...review, snapshot: { ...review.snapshot, repair: next } }
    }
    if (version === 2) reviewByRequirement(manualCheck)
    say(failedCandidate)
    open()
    const trigger = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'graphRepair.start',
    })
    const notice = screen.getByTestId('graph-repair-notice')
    const around = notice.closest<HTMLElement>('[tabindex="-1"]')
    const dialog = await openFrom(trigger, 'graphRepair.window.title')
    if (meanwhile === 'the task has ended')
      data = { ...data, host: { ...data.host, state: 'terminal' } }
    else say(null)
    await act(() => clients[0]!.invalidateQueries())
    await waitFor(() => expect(notice.isConnected).toBe(false))
    expect(dialog.isConnected).toBe(true)
    fireEvent.click(button('common.cancel', dialog))
    await dialogGone('graphRepair.window.title')
    expect(around).toBeTruthy()
    await focusReturnsTo(around!)
  },
)
