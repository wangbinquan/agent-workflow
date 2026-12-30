// RFC-748: a candidate that failed its verification. The page says what failed, offers to hand it to the implementing
// tool, and where that is not possible says why and what to do instead. These cases catch a button that leads nowhere,
// a state without a word, a text missing in one language, and somebody without the right to edit who gets the button.
// They also catch what somebody met who worked with the page: a task that is over and still "at work", advice that
// cannot be followed, a refusal without a reason, and a window that says two things at once.
import { QueryClient } from '@tanstack/react-query'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  GraphAcceptanceReview,
  GraphObligationV2,
  GraphVerificationFailure,
  GraphVerificationFailureKind,
  GraphVerificationPlan,
  GraphVerificationRepair,
} from '@agent-workflow/shared'
import { api, ApiError } from '@/api/client'
import { GraphDesignWorkspace } from '@/features/development-automation/graph-development/GraphDesignWorkspace'
import type {
  GraphEvidenceData,
  GraphWorkspaceData,
} from '@/features/development-automation/graph-development/graphDesignModel'
import i18n from '@/i18n'
import { renderWithMemoryRouter } from './helpers/memoryRouter'

const LANGUAGES = ['zh-CN', 'en-US'] as const
type Language = (typeof LANGUAGES)[number]

/** The approved sentences, written out here: a changed text has to be changed on purpose. */
const TEXT = {
  'zh-CN': {
    start: '把失败交给实现工具修复',
    verify: '重新验证候选',
    verifyCheck: '验证本次候选',
    incomplete: '整次候选验证尚未通过，请查看限制和缺口。补证后需重新验证。',
    both: '整次候选验证未通过：2 项可以交给实现工具修复，3 项需要人处理。',
    bothOfOne: '整次候选验证未通过：1 项可以交给实现工具修复，1 项需要人处理。',
    toolOnly: '整次候选验证未通过，2 项都可以交给实现工具修复。',
    toolOne: '整次候选验证未通过，有 1 项可以交给实现工具修复。',
    peopleOnly: '整次候选验证未通过，3 项都需要人处理。',
    peopleOne: '整次候选验证未通过，有 1 项需要人处理。',
    state: {
      requested: '已经有一个实现请求，做完后会自动重新验证。',
      busy: '任务正在进行，等这一步的结果。',
      superseded:
        '合并请求有了新的变化，这次失败可能已经过时。请到“概览”页签点“已处理，继续工作”，先处理它。',
      unverified: '上一轮已经做完，还没有验证结果。请到“概览”页签点“已处理，继续工作”。',
      unreadable: '失败的执行记录暂不可读，请先重新验证候选。',
      expired: '任务已超过时限，不能再继续。请新建任务，或直接在代码里修改。',
      conflict:
        '这次没通过的是合并冲突的修复。请在合并请求里解决冲突并推送，任务会重新读取；任务停着的话，还要到“概览”页签点“已处理，继续工作”。',
      unapproved:
        '这份实现依据的批准已经不能用：批准之后设计或代码基线变过，批准已撤回，或者后来的审核没有通过。请重新预览并提交审核，批准后再发起实现。',
    },
    outdated: '这次失败之后又有了新的改动或验证结果，请先看最新的。',
    alreadyRequested:
      '已经有一个实现请求，做完后会自动重新验证。停住了的话，请到“概览”页签点“已处理，继续工作”；那里没有这个按钮，就重新发起实现。',
    nothingToRepair: '这次验证没有可以交给工具修复的失败项。',
    ended: '任务已经结束。',
    pageOfEnded: '此任务已结束，设计和证据保留供查阅。',
    notApproved: '这份实现依据没有得到批准，请重新提交审核。',
    approvalGone: '这份批准已经撤回或读不出来，请重新提交审核。',
    basisStale: '原依据已失效，请重新预览并提交审核。',
    window: '修复失败的验证',
    description:
      '实现工具会在没通过的候选上继续，并拿到下面这些失败的日志与报告。完成后自动重新验证整个候选。',
    approved: '沿用已批准的依据，不需要重新审核。',
    clarifyFirst: '先在设计里澄清并确认预期，再重新审核。',
    checkEnvironment: '检查任务的执行环境，再重新验证候选。',
    forTool: '交给实现工具的',
    forPeople: '要由人处理的',
    confirmAgain: '代码与报告变化后，已作出的人工验收、对限制的裁决都要重新确认。',
    limits: '修复也计入任务的时长与 token 上限，用完任务就结束。',
    rounds: '已修复 2 轮，仍未通过。',
    changedNothing: '上一轮没有改动任何文件。',
    unfinishedRound: '上一次修复没有做完，它留下的改动会丢掉。',
    notRun: '第一个失败之后的步骤没有运行：checks@1 lint、checks@1 build。',
    omitted: '有 2 个文件太大或太多，没有放进去；仍可在证据里查看。',
    cancel: '取消',
    submit: '开始修复',
    stale: '原实现已不适用于当前设计。请重新预览、审核并实现。',
  },
  'en-US': {
    start: 'Hand the failures to the implementing tool',
    verify: 'Verify candidate again',
    verifyCheck: 'Verify this candidate',
    incomplete:
      'Candidate verification is blocked. Check the gaps and verify again after adding evidence.',
    both: 'Candidate verification failed: 2 items can go to the implementing tool, 3 to a person.',
    bothOfOne:
      'Candidate verification failed: 1 item can go to the implementing tool, 1 to a person.',
    toolOnly: 'Candidate verification failed. The implementing tool can take all 2 items.',
    toolOne: 'Candidate verification failed. 1 item can go to the implementing tool.',
    peopleOnly: 'Candidate verification failed. All 3 items need a person.',
    peopleOne: 'Candidate verification failed. 1 item needs a person.',
    state: {
      requested:
        'An implementation request is already in progress. The candidate is verified again when it finishes.',
      busy: 'The task is working. Wait for the result of this step.',
      superseded:
        'The merge request has changed, so this failure may be out of date. Choose “Resolved, continue work” on the “Overview” tab first.',
      unverified:
        'The last round finished but has no verification result yet. Choose “Resolved, continue work” on the “Overview” tab.',
      unreadable: 'The failed run cannot be read right now. Verify the candidate again first.',
      expired:
        'This task is past its time limit and cannot continue. Create a new task, or change the code directly.',
      conflict:
        'What failed is the repair of a merge conflict. Resolve the conflict in the merge request and push; the task reads it again. If the task has stopped, also choose “Resolved, continue work” on the “Overview” tab.',
      unapproved:
        'The approval of this basis no longer holds: the design or the code it starts from has changed since, the approval was withdrawn, or a later review did not approve it. Preview the basis again and request a new review. Once it is approved, start the implementation.',
    },
    outdated:
      'There are newer changes or a newer verification result. Look at the latest state first.',
    alreadyRequested:
      'An implementation request is already in progress. The candidate is verified again when it finishes. If it has stopped, choose “Resolved, continue work” on the “Overview” tab; if that button is not there, request the implementation again.',
    nothingToRepair: 'This verification has no failure the tool can repair.',
    ended: 'This task has ended.',
    pageOfEnded: 'This case has ended. Design and evidence remain available for inspection.',
    notApproved: 'This basis is not approved. Request a new review.',
    approvalGone: 'The approval was withdrawn or cannot be read. Request a new review.',
    basisStale: 'The basis is out of date. Preview it again and request a new review.',
    window: 'Repair the failed verification',
    description:
      'The implementing tool continues on the candidate that failed and gets the logs and reports of the failures below. The whole candidate is then verified again.',
    approved: 'The approved basis stays valid; no new review is needed.',
    clarifyFirst:
      'Clarify and confirm the expectation in the design first, then have it reviewed again.',
    checkEnvironment:
      'Check the execution environment of the task, then verify the candidate again.',
    forTool: 'For the implementing tool',
    forPeople: 'For a person',
    confirmAgain:
      'After the code and the report change, manual acceptances and rulings on limitations have to be given again.',
    limits:
      "The repair counts towards the task's time and token limits; the task ends when they are used up.",
    rounds: '2 repair rounds so far, still failing.',
    changedNothing: 'The last round changed no file.',
    unfinishedRound: 'The last repair did not finish; the changes it left will be dropped.',
    notRun: 'Steps after the first failure did not run: checks@1 lint, checks@1 build.',
    omitted:
      '2 files were left out because they are too large or too many. They remain available in the evidence.',
    cancel: 'Cancel',
    submit: 'Start repair',
    stale: 'The implementation is out of date. Preview, review and implement the updated design.',
  },
} satisfies Record<Language, unknown>

const failure = (
  kind: GraphVerificationFailureKind,
  summary = `${kind} was found`,
): GraphVerificationFailure => ({ key: kind, kind, summary })
const STEP = failure('step-failed', 'checks@1 步骤 unit 退出码 3')
const UNTRACED = failure('requirement-untraced', '需求没有有效的代码追溯：界面名称（names）')
const ACCEPTANCE = failure('acceptance-pending', '还没有人工验收：名称读起来自然')
const LIMITATION = failure('limitation-reported', '工具声明的限制：没有覆盖夏令时')
const ENVIRONMENT = failure('environment-unknown', '执行端没有提供环境快照')
const UNCONFIRMED = failure('expectation-unconfirmed', '验收的预期还没有确认：名称读起来自然')

const FOR_TOOL = [
  'candidate-invalid',
  'step-failed',
  'step-timeout',
  'program-missing',
  'program-not-started',
  'behavior-failed',
  'trace-invalid',
  'requirement-untraced',
  'test-reference-missing',
  'acceptance-failed',
] as const satisfies readonly GraphVerificationFailureKind[]
const FOR_PEOPLE = [
  'acceptance-pending',
  'expectation-unconfirmed',
  'behavior-inconclusive',
  'check-names-no-test',
  'limitation-reported',
  'environment-unknown',
  'environment-changed',
  'profile-unavailable',
  'structure-invalid',
  'evidence-unreadable',
  'other',
] as const satisfies readonly GraphVerificationFailureKind[]

const repairOf = (change: Partial<GraphVerificationRepair> = {}): GraphVerificationRepair => ({
  state: 'available',
  verificationId: 'verification:round-1',
  basisId: 'basis:approved',
  reviewReceiptId: 'receipt-1',
  failures: [STEP, UNTRACED],
  forPeople: [],
  notRun: [],
  omitted: [],
  repairs: { rounds: 0, lastChangedNothing: false },
  unfinishedRound: false,
  published: false,
  limits: false,
  ...change,
})

// ---------------------------------------------------------------- the page
const DESIGN = '/api/development-designs/design'
const requirement = {
  id: 'booking',
  kind: 'requirement' as const,
  label: '预约',
  description: '同一时段最多一笔',
  revision: 1,
  sourceIds: [],
  obligationIds: ['unique'],
}
const check: GraphObligationV2 = {
  id: 'unique',
  stage: 'candidate',
  revision: 1,
  statement: '并发只有一笔成功',
  elementIds: ['booking'],
  concernIds: [],
  expectation: { sourceIds: [], expected: '只有一笔成功', pending: '', inference: '' },
  verification: { kind: 'manual', owner: null, when: null, instructions: '同时提交两次' },
}
function workspace(schemaVersion: 1 | 2, state: string): GraphWorkspaceData {
  // The first version has no candidate checks of its own.
  const checks = schemaVersion === 2 ? [check] : []
  return {
    document: {
      schemaVersion,
      id: 'design',
      caseId: 'case',
      revision: 3,
      repositoryId: 'repo',
      repositoryBaseline: null,
      title: '预约设计',
      goals: ['避免重复预约'],
      concerns: [],
      elements: [{ ...requirement, obligationIds: checks.map((item) => item.id) }],
      relations: [],
      models: [],
      views: [],
      sources: [],
      obligations: checks,
    } as GraphWorkspaceData['document'],
    currentRevision: 3,
    presentationRevision: 1,
    presentation: {},
    host: {
      caseId: 'case',
      state,
      executionRef: null,
      workItemRef: 'verify-change',
      editableClarify: null,
    },
    revisions: [{ revision: 3, createdAt: 10 }],
    proposals: [],
    requests: [],
    bases: [],
    executionLinks: [],
  }
}
const evidence = (repair: GraphVerificationRepair | null): GraphEvidenceData => ({
  evidence: [],
  traces: [],
  obligations: [],
  candidate: {
    basisId: 'basis:approved',
    basisDigest: 'digest',
    candidateTreeOid: 'tree',
    obligationIds: ['unique'],
  },
  repair,
})
function acceptanceReview(
  repair: GraphVerificationRepair | null,
  verification: Partial<GraphVerificationPlan>,
): GraphAcceptanceReview & { snapshot: GraphEvidenceData } {
  return {
    target: {
      revision: 3,
      basisId: 'basis:approved',
      basisDigest: 'digest',
      candidateTreeOid: 'tree',
      commitSha: null,
      mergeRequestRef: null,
      status: null,
      targetSha: null,
      webUrl: null,
      compareId: null,
    },
    verification: {
      state: 'ready',
      binding: {
        implementationRoundRef: 'round-1',
        basisId: 'basis:approved',
        basisDigest: 'digest',
      },
      checks: [{ id: 'unique', statement: '并发只有一笔成功', requirements: ['预约'] }],
      outcome: 'blocked',
      ...verification,
    },
    requirements: [
      {
        requirement,
        sources: [],
        items: [
          {
            obligation: check,
            state: 'pending',
            reasons: [],
            binding: null,
            observed: [],
            receipts: [],
            evidence: [],
          },
        ],
        traces: [],
        blockers: [],
        changed: false,
        requiresAttention: true,
      },
    ],
    excluded: [],
    decisionChanges: [],
    verificationGaps: [],
    comparisonUnavailable: false,
    delivery: { mergeRequest: false, pipeline: false },
    attention: 1,
    blockers: 1,
    waiting: 0,
    snapshot: evidence(repair),
  }
}

/** What the service answers now; a test changes it as time goes by. */
const service: {
  version: 1 | 2
  task: 'blocked' | 'terminal'
  repair: GraphVerificationRepair | null
  verification: Partial<GraphVerificationPlan>
  /** The records of the review cannot be read. */
  unreadable: boolean
} = { version: 2, task: 'blocked', repair: null, verification: {}, unreadable: false }
let client: QueryClient
beforeEach(() => {
  Object.assign(service, {
    version: 2,
    task: 'blocked',
    repair: repairOf(),
    verification: {},
    unreadable: false,
  })
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  vi.spyOn(api, 'get').mockImplementation((async (path: string) => {
    if (path === '/api/employee-cases/case/design') return { id: 'design' }
    if (path === DESIGN) return workspace(service.version, service.task)
    if (path === `${DESIGN}/verification-profiles`) return []
    if (path === `${DESIGN}/evidence`) return evidence(service.repair)
    if (path === `${DESIGN}/acceptance-review`) {
      if (service.unreadable) throw new ApiError(503, 'http-503', 'gone')
      return acceptanceReview(service.repair, service.verification)
    }
    throw new Error(`unexpected fixture query:${path}`)
  }) as typeof api.get)
  vi.spyOn(api, 'post').mockRejectedValue(new Error('unexpected fixture command'))
})
afterEach(() => {
  cleanup()
  client.clear()
})

/** What the page of the task passes in; `give` changes it later. */
type Given = { canOperate: boolean; executionAvailable: boolean }
let give: (change: Partial<Given>) => void
function Page({ initial }: { initial: Given }) {
  const [given, setGiven] = useState(initial)
  give = (change) => setGiven((before) => ({ ...before, ...change }))
  return <GraphDesignWorkspace caseId="case" {...given} />
}
async function render(language: Language, given: Partial<Given> = {}) {
  await i18n.changeLanguage(language)
  renderWithMemoryRouter(
    <Page initial={{ canOperate: true, executionAvailable: true, ...given }} />,
    { queryClient: client },
  )
}
async function open(language: Language, given?: Partial<Given>): Promise<HTMLElement> {
  await render(language, given)
  return await screen.findByTestId('graph-repair-notice')
}
const button = (name: string, scope?: HTMLElement) =>
  (scope ? within(scope) : screen).getByRole<HTMLButtonElement>('button', { name })
const noButton = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull()
async function openWindow(language: Language) {
  const text = TEXT[language]
  await open(language)
  const trigger = button(text.start)
  trigger.focus()
  fireEvent.click(trigger)
  const dialog = await screen.findByRole('dialog', { name: text.window })
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
  return { trigger, dialog, submit: button(text.submit, dialog) }
}
const windowGone = (language: Language) =>
  waitFor(() => expect(screen.queryByRole('dialog', { name: TEXT[language].window })).toBeNull())
/** The page reads its records again every few seconds; here on request. */
async function readAgain(change: Partial<typeof service>) {
  Object.assign(service, change)
  await client.invalidateQueries()
}
/** Once the page knows that the task is over it does not read the review again: what it has of it stays as it was. */
async function taskEnds() {
  service.task = 'terminal'
  await client.invalidateQueries({
    predicate: ({ queryKey }) => queryKey.includes('workspace'),
  })
}

describe.each(LANGUAGES)('RFC-748 a failed candidate, in %s', (language) => {
  const text = TEXT[language]

  test.each<
    [
      'both' | 'bothOfOne' | 'toolOnly' | 'toolOne' | 'peopleOnly' | 'peopleOne',
      Partial<GraphVerificationRepair>,
      boolean,
    ]
  >([
    ['both', { forPeople: [ACCEPTANCE, LIMITATION, ENVIRONMENT] }, true],
    ['bothOfOne', { failures: [STEP], forPeople: [ENVIRONMENT] }, true],
    ['toolOnly', {}, true],
    ['toolOne', { failures: [STEP] }, true],
    ['peopleOne', { state: 'nothing-to-repair', failures: [], forPeople: [ENVIRONMENT] }, false],
    [
      'peopleOnly',
      {
        state: 'nothing-to-repair',
        failures: [],
        forPeople: [ACCEPTANCE, LIMITATION, ENVIRONMENT],
      },
      false,
    ],
  ])(
    'the notice counts what the tool can take and what needs a person: %s',
    async (sentence, change, offered) => {
      service.repair = repairOf(change)
      const notice = await open(language)
      expect(within(notice).getByText(text[sentence])).toBeTruthy()
      expect(screen.queryByText(text.incomplete)).toBeNull()
      if (offered) expect(button(text.start, notice).disabled).toBe(false)
      else noButton(text.start)
    },
  )

  test('while only an acceptance is missing the sentence of before stays, without a button', async () => {
    service.repair = repairOf({
      state: 'nothing-to-repair',
      failures: [],
      forPeople: [ACCEPTANCE],
    })
    const notice = await open(language)
    expect(notice.textContent).toBe(text.incomplete)
    noButton(text.start)
  })

  test.each(Object.keys(text.state) as (keyof typeof text.state)[])(
    'a repair that cannot start now says why in place of the button: %s',
    async (state) => {
      service.repair = repairOf({ state })
      const notice = await open(language)
      expect(within(notice).getByText(text.state[state])).toBeTruthy()
      noButton(text.start)
      // An accepted repair verifies by itself; a verification asked for now would judge a candidate about to be replaced.
      // Past its time limit the task runs nothing any more.
      const verifies = state !== 'requested' && state !== 'expired'
      expect(button(text.verify).disabled).toBe(!verifies)
      expect(button(text.verifyCheck).disabled).toBe(!verifies)
    },
  )

  test.each(['expired', 'conflict', 'unapproved'] as const)(
    'where only a person can go on, nothing is said to be for the tool: %s',
    async (state) => {
      service.repair = repairOf({ state, forPeople: [ENVIRONMENT] })
      const notice = await open(language)
      expect(within(notice).getByText(text.peopleOnly)).toBeTruthy()
      for (const { summary } of [STEP, UNTRACED, ENVIRONMENT])
        expect(within(notice).getByText(summary)).toBeTruthy()
    },
  )

  test('what to do about a failure is said only while nothing else has to be done first', async () => {
    service.repair = repairOf({ forPeople: [ENVIRONMENT] })
    const notice = await open(language)
    expect(notice.textContent).toContain(text.checkEnvironment)
    await readAgain({ repair: repairOf({ state: 'superseded', forPeople: [ENVIRONMENT] }) })
    await waitFor(() => expect(notice.textContent).toContain(text.state.superseded))
    expect(notice.textContent).toContain(ENVIRONMENT.summary)
    expect(notice.textContent).not.toContain(text.checkEnvironment)
  })

  // Nobody can accept what is expected while the design has not settled it.
  test('for an expectation that nobody confirmed the way leads to the design, not to an acceptance', async () => {
    service.repair = repairOf({
      state: 'nothing-to-repair',
      failures: [],
      forPeople: [UNCONFIRMED],
    })
    const notice = await open(language)
    expect(within(notice).getByText(text.peopleOne)).toBeTruthy()
    expect(within(notice).getByText(UNCONFIRMED.summary)).toBeTruthy()
    expect(notice.textContent).toContain(text.clarifyFirst)
    expect(screen.queryByText(text.incomplete)).toBeNull()
  })

  test('every kind of failure has a name, and for people what to do about it', async () => {
    service.repair = repairOf({
      failures: FOR_TOOL.map((kind) => failure(kind)),
      forPeople: FOR_PEOPLE.map((kind) => failure(kind)),
    })
    const { dialog } = await openWindow(language)
    const listed = (group: string) =>
      within(within(dialog).getByRole('group', { name: group }))
        .getAllByRole('listitem')
        .filter((item) => item.querySelector('strong'))
        .map((item) => ({
          name: item.querySelector('strong')!.textContent!,
          // Behind the name and before the list of what was found.
          todo: [...item.childNodes]
            .slice(1, -1)
            .map((node) => node.textContent)
            .join(''),
          found: item.querySelector('ul')!.textContent,
        }))
    const tool = listed(text.forTool)
    const people = listed(text.forPeople)
    expect(tool.map((item) => item.found)).toEqual(FOR_TOOL.map((kind) => `${kind} was found`))
    expect(people.map((item) => item.found)).toEqual(FOR_PEOPLE.map((kind) => `${kind} was found`))
    const names = [...tool, ...people].map((item) => item.name)
    expect(new Set(names).size).toBe(FOR_TOOL.length + FOR_PEOPLE.length)
    // A text that is missing shows its key.
    expect(names.join()).not.toContain('graphRepair')
    expect(tool.map((item) => item.todo)).toEqual(FOR_TOOL.map(() => ''))
    for (const { todo } of people) {
      expect(todo.length).toBeGreaterThan(5)
      expect(todo).not.toContain('graphRepair')
    }
  })

  test('the window says what the tool gets and what a repair costs', async () => {
    service.repair = repairOf({
      forPeople: [ENVIRONMENT],
      notRun: [
        { profile: 'checks@1', step: 'lint' },
        { profile: 'checks@1', step: 'build' },
      ],
      omitted: [
        { path: 'reports/coverage.xml', bytes: 5 * 1024 * 1024, reason: 'too-large' },
        { path: 'reports/last.txt', bytes: 900, reason: 'too-many' },
      ],
      repairs: { rounds: 2, lastChangedNothing: true },
      unfinishedRound: true,
      limits: true,
    })
    const { dialog } = await openWindow(language)
    const shown = dialog.textContent
    for (const sentence of [
      text.description,
      text.approved,
      text.notRun,
      text.omitted,
      text.rounds,
      text.changedNothing,
      text.unfinishedRound,
      text.confirmAgain,
      text.limits,
      'reports/coverage.xml · 5 MiB',
      'reports/last.txt · 900 B',
      STEP.summary,
      ENVIRONMENT.summary,
    ])
      expect(shown).toContain(sentence)
    // A long list pushes everything behind it out of sight, and the start is always in sight.
    const lists = shown.indexOf(text.forTool)
    for (const sentence of [
      text.rounds,
      text.changedNothing,
      text.unfinishedRound,
      text.confirmAgain,
      text.limits,
    ])
      expect(shown.indexOf(sentence)).toBeLessThan(lists)
  })

  test('the window leaves out what does not apply', async () => {
    const { dialog } = await openWindow(language)
    expect(dialog.textContent).toContain(text.confirmAgain)
    expect(within(dialog).queryByRole('group', { name: text.forPeople })).toBeNull()
    expect(dialog.querySelector('details')).toBeNull()
    for (const sentence of [text.changedNothing, text.unfinishedRound, text.limits])
      expect(dialog.textContent).not.toContain(sentence)
    expect(dialog.textContent).not.toContain(text.rounds.slice(-8))
    expect(dialog.textContent).not.toContain(text.notRun.slice(0, 12))
  })

  test('a start sends the failed verification with its approval, and the page goes on by itself', async () => {
    const { submit } = await openWindow(language)
    vi.mocked(api.post).mockImplementationOnce(async () => {
      service.repair = repairOf({ state: 'requested' })
      return { eventId: 'event', caseId: 'case', queued: true }
    })
    fireEvent.click(submit)
    await windowGone(language)
    expect(vi.mocked(api.post).mock.calls).toEqual([
      [
        `${DESIGN}/implementation-requests`,
        {
          requestId: expect.any(String),
          basisId: 'basis:approved',
          reviewReceiptId: 'receipt-1',
          repair: { verificationId: 'verification:round-1' },
        },
      ],
    ])
    const notice = screen.getByTestId('graph-repair-notice')
    expect(within(notice).getByText(text.state.requested)).toBeTruthy()
    noButton(text.start)
    expect(button(text.verify).disabled).toBe(true)
    // The button that opened the window is gone, so the focus goes to the part of the page that says how it goes on.
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement?.contains(notice)).toBe(true)
    })
  })

  test.each([
    ['graph-repair-already-requested', text.alreadyRequested],
    ['graph-repair-busy', text.state.busy],
    ['graph-repair-verification-outdated', text.outdated],
    ['graph-repair-nothing-to-repair', text.nothingToRepair],
    ['graph-repair-evidence-unreadable', text.state.unreadable],
    ['graph-case-expired', text.state.expired],
    ['graph-case-terminal', text.ended],
    ['graph-basis-stale', text.basisStale],
    ['graph-implementation-not-approved', text.notApproved],
    ['graph-review-no-longer-valid', text.approvalGone],
  ])('a refused start is explained in the window: %s', async (code, sentence) => {
    const { trigger, dialog, submit } = await openWindow(language)
    vi.mocked(api.post).mockRejectedValue(new ApiError(409, code, 'what the service wrote'))
    fireEvent.click(submit)
    expect(await within(dialog).findByText(sentence)).toBeTruthy()
    await waitFor(() => expect(submit.disabled).toBe(false))
    // Another try is the same request, not a second one.
    fireEvent.click(submit)
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.post).mock.calls[1]).toEqual(vi.mocked(api.post).mock.calls[0])
    const cancel = button(text.cancel, dialog)
    await waitFor(() => expect(cancel.disabled).toBe(false))
    fireEvent.click(cancel)
    await windowGone(language)
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    // Neither the page nor the next window keeps the old error.
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(button(text.verify))
    expect((await screen.findByRole('dialog')).textContent).not.toContain(sentence)
  })

  test('a start that was refused reads the records again, and what they say replaces the answer', async () => {
    const { dialog, submit } = await openWindow(language)
    vi.mocked(api.post).mockImplementationOnce(async () => {
      service.repair = repairOf({ state: 'unapproved' })
      throw new ApiError(409, 'graph-review-no-longer-valid', 'what the service wrote')
    })
    expect(dialog.textContent).toContain(text.approved)
    fireEvent.click(submit)
    // At once, not when the page next reads its records by itself.
    const said = await within(dialog).findByText(text.state.unapproved, undefined, {
      timeout: 3_000,
    })
    expect(said).toBeTruthy()
    expect(within(dialog).queryByRole('alert')).toBeNull()
    expect(dialog.textContent).not.toContain(text.approved)
    expect(submit.disabled).toBe(true)
    fireEvent.click(button(text.cancel, dialog))
    await windowGone(language)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test.each([1, 2] as const)(
    'an open window says that the task has ended: design of version %i',
    async (version) => {
      service.version = version
      const { dialog, submit } = await openWindow(language)
      await taskEnds()
      expect(await within(dialog).findByText(text.ended)).toBeTruthy()
      expect(dialog.textContent).not.toContain(text.outdated)
      expect(submit.disabled).toBe(true)
      fireEvent.click(button(text.cancel, dialog))
      await windowGone(language)
      expect(screen.queryByTestId('graph-repair-notice')).toBeNull()
    },
  )

  test.each<[string, Partial<GraphVerificationRepair> | null, string]>([
    ['another repair was started', { state: 'requested' }, text.state.requested],
    ['the merge request changed', { state: 'superseded' }, text.state.superseded],
    [
      'the last thing for the tool was settled',
      { state: 'nothing-to-repair', failures: [], forPeople: [ENVIRONMENT] },
      text.nothingToRepair,
    ],
    ['a newer verification failed', { verificationId: 'verification:round-2' }, text.outdated],
    ['a newer verification passed', null, text.outdated],
  ])(
    'an open window notices that its failure is no longer the one to repair: %s',
    async (_what, change, sentence) => {
      const { dialog, submit } = await openWindow(language)
      expect(submit.disabled).toBe(false)
      await readAgain({ repair: change && repairOf(change) })
      expect(await within(dialog).findByText(sentence)).toBeTruthy()
      expect(submit.disabled).toBe(true)
      expect(api.post).not.toHaveBeenCalled()
    },
  )
})

describe('RFC-748 where the notice is', () => {
  const text = TEXT['zh-CN']

  test.each([1, 2] as const)(
    'who may not edit sees what failed but gets no button: design of version %i',
    async (version) => {
      service.version = version
      const notice = await open('zh-CN', { canOperate: false })
      expect(within(notice).getByText(text.toolOnly)).toBeTruthy()
      noButton(text.start)
      noButton(text.verify)
    },
  )

  test('without anything to run on, the button is there but cannot be used', async () => {
    await open('zh-CN', { executionAvailable: false })
    expect(button(text.start).disabled).toBe(true)
  })

  test('a design of the first version has the same notice, window and rule', async () => {
    service.version = 1
    const { submit } = await openWindow('zh-CN')
    vi.mocked(api.post).mockImplementationOnce(async () => {
      service.repair = repairOf({ state: 'requested' })
      return {}
    })
    fireEvent.click(submit)
    await windowGone('zh-CN')
    expect(vi.mocked(api.post).mock.calls[0]).toMatchObject([
      `${DESIGN}/implementation-requests`,
      { repair: { verificationId: 'verification:round-1' } },
    ])
    expect(screen.getByText(text.state.requested)).toBeTruthy()
    expect(button(text.verify).disabled).toBe(true)
  })

  test('the view of all evidence does not say it a second time', async () => {
    await open('zh-CN')
    fireEvent.click(button('全部证据'))
    expect(await screen.findByText('结构检查')).toBeTruthy()
    expect(screen.getAllByTestId('graph-repair-notice')).toHaveLength(1)
  })

  test('records that could not be read again offer no start', async () => {
    await open('zh-CN')
    expect(button(text.start).disabled).toBe(false)
    await readAgain({ unreadable: true })
    await waitFor(() => noButton(text.start))
    expect(screen.getByTestId('graph-repair-notice').textContent).toContain(text.toolOnly)
  })

  // What the page read last says "at work", "offered" or "go on", and none of it is so any more.
  test.each(['available', 'requested', 'superseded'] as const)(
    'nothing is said about a repair once the task has ended: %s',
    async (state) => {
      service.repair = repairOf({ state })
      const notice = await open('zh-CN')
      await taskEnds()
      expect(await screen.findByText(text.pageOfEnded)).toBeTruthy()
      expect(notice.isConnected).toBe(false)
    },
  )

  // The page is newer than the service while an upgrade is on its way.
  test.each([
    [1, 0],
    [2, 1],
  ] as const)(
    'a service that does not know of repairs yet: design of version %i',
    async (version, sentencesOfBefore) => {
      service.version = version
      service.repair = undefined as unknown as null
      await render('zh-CN')
      expect(
        (await screen.findByRole<HTMLButtonElement>('button', { name: text.verify })).disabled,
      ).toBe(false)
      expect(screen.queryByTestId('graph-repair-notice')).toBeNull()
      expect(screen.queryAllByText(text.incomplete)).toHaveLength(sentencesOfBefore)
    },
  )

  test('a design that changed after its approval is reviewed again, not repaired', async () => {
    service.verification = { state: 'stale', binding: null, checks: [], outcome: 'not-run' }
    await render('zh-CN')
    expect(await screen.findByText(text.stale)).toBeTruthy()
    expect(screen.queryByTestId('graph-repair-notice')).toBeNull()
  })

  // The candidate before it is still the one on the page, and that one had passed.
  test('work that gave no candidate can be repaired although the last candidate passed', async () => {
    service.verification = { outcome: 'passed' }
    service.repair = repairOf({
      failures: [failure('candidate-invalid', '没有形成候选：与基线相比没有任何改动')],
    })
    const notice = await open('zh-CN')
    expect(button(text.start, notice).disabled).toBe(false)
  })

  // The merge request moved on without a pass, and the task waits for something else.
  test.each([
    [1, 0],
    [2, 1],
  ] as const)(
    'a failure that holds nothing up any more has no notice: design of version %i',
    async (version, sentencesOfBefore) => {
      service.version = version
      const notice = await open('zh-CN')
      await readAgain({ repair: null })
      await waitFor(() => expect(notice.isConnected).toBe(false))
      noButton(text.start)
      // The review by requirement still says that the candidate has not passed.
      expect(screen.queryAllByText(text.incomplete)).toHaveLength(sentencesOfBefore)
      expect(button(text.verify).disabled).toBe(false)
    },
  )

  test('after a passed verification there is no notice', async () => {
    const notice = await open('zh-CN')
    await readAgain({ repair: null, verification: { outcome: 'passed' } })
    await waitFor(() => expect(notice.isConnected).toBe(false))
    noButton(text.start)
    expect(button(text.verify).disabled).toBe(false)
  })
})

describe('RFC-748 the window while it is open', () => {
  const text = TEXT['zh-CN']

  test('a refused verification says how an implementation that stopped goes on, and the window of the repair does not begin with that error', async () => {
    await open('zh-CN')
    vi.mocked(api.post).mockRejectedValue(new ApiError(409, 'graph-repair-already-requested', 'no'))
    fireEvent.click(button(text.verify))
    const verify = await screen.findByRole('dialog')
    fireEvent.click(button('提交验证', verify))
    expect((await within(verify).findByRole('alert')).textContent).toContain(text.alreadyRequested)
    const cancel = button(text.cancel, verify)
    await waitFor(() => expect(cancel.disabled).toBe(false))
    fireEvent.click(cancel)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(button(text.start))
    const dialog = await screen.findByRole('dialog', { name: text.window })
    expect(within(dialog).queryByRole('alert')).toBeNull()
  })

  test('while the start is on its way it stays open, takes no input and does not warn of its own start', async () => {
    const { dialog, submit } = await openWindow('zh-CN')
    let accept: (answer: unknown) => void = () => undefined
    vi.mocked(api.post).mockReturnValueOnce(new Promise((resolve) => (accept = resolve)))
    fireEvent.click(submit)
    await waitFor(() => expect(submit.disabled).toBe(true))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(dialog.isConnected).toBe(true)
    expect(
      within(dialog).getByRole('group', { name: text.forTool }).closest('[inert]'),
    ).toBeTruthy()
    await readAgain({ repair: repairOf({ state: 'requested' }) })
    await waitFor(() =>
      expect(screen.getByTestId('graph-repair-notice').textContent).toContain(text.state.requested),
    )
    expect(dialog.textContent).not.toContain(text.state.requested)
    accept({})
    await windowGone('zh-CN')
  })

  test('it cannot start any more once the right to act or the place to run is gone', async () => {
    const { submit } = await openWindow('zh-CN')
    for (const lost of [{ executionAvailable: false }, { canOperate: false }]) {
      expect(submit.disabled).toBe(false)
      give(lost)
      await waitFor(() => expect(submit.disabled).toBe(true))
      give({ canOperate: true, executionAvailable: true })
      await waitFor(() => expect(submit.disabled).toBe(false))
    }
  })

  // Nothing in a list of failures takes the focus, so the keyboard reaches the end of a long one only this way.
  test('its text can be scrolled with the keyboard', async () => {
    const { dialog } = await openWindow('zh-CN')
    expect(dialog.querySelector<HTMLElement>('.dialog__body')?.tabIndex).toBe(0)
  })
})
