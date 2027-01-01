// What a person is told to do next about a task that has ended without being done, and whether the button it names is there.
//
// Until 2026-12-31 every hint named 继续任务, whatever kind of task it was. A group whose members take turns has no such button. In
// a task that another one has called it is there and refused. What a digital employee has started itself had the button too, and
// was refused as well; so was a task that merges skills, and one whose workspace had been cleaned up. The hint of a task canceled
// for being idle was shown nowhere, and named a button that no canceled task has. One hint sent people to the time limit of the
// node: there is only one for all nodes, in the settings. Another one advised a diagnosis that ends no process, or to restart
// the daemon.
//
// Now the hint of a failure says what to do about its cause, and how the task goes on is written once for each kind of task.
// Which kinds can be run again at all, the server says; the page has no rule of its own for it.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  REPO_PREP_NODE_ID,
  TASK_DEFINITION_HOSTS,
  type NodeRun,
  type Task,
} from '@agent-workflow/shared'

import i18n, { setLanguage } from '../src/i18n'
import { enUS } from '../src/i18n/en-US'
import { zhCN } from '../src/i18n/zh-CN'
import { describeTaskFailure, type TaskGoesOn } from '../src/lib/task-failure'
import { TASK_QUERY_KEYS } from '../src/lib/query-keys'
import { workgroupRoomKey } from '../src/lib/workgroup-room'
import { Route as TaskDetailRoute } from '../src/routes/tasks.detail'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { FAILURES, SUMMARIES } from './helpers/taskFailures'

// The task, its banners, both buttons and the drawer are the real ones. The panels beside them have nothing to do with it.
vi.mock('@/hooks/useTaskSync', () => ({ useTaskSync: vi.fn() }))
vi.mock('@/components/canvas/WorkflowCanvas', () => ({
  WorkflowCanvas: ({ onSelect }: { onSelect?: (it: { kind: 'node'; id: string }) => void }) => (
    <button type="button" onClick={() => onSelect?.({ kind: 'node', id: 'coder' })}>
      the node on the canvas
    </button>
  ),
}))
vi.mock('@/components/node-session/SessionTab', () => ({ SessionTab: () => null }))
vi.mock('@/components/tasks/RecoverySection', () => ({ RecoverySection: () => null }))
vi.mock('@/components/tasks/StuckTaskBanner', () => ({ StuckTaskBanner: () => null }))
vi.mock('@/components/tasks/WorkflowSyncBanner', () => ({ WorkflowSyncBanner: () => null }))
vi.mock('@/components/tasks/TaskFeedbackList', () => ({ TaskFeedbackList: () => null }))
vi.mock('@/components/tasks/TaskQuestionList', () => ({ TaskQuestionList: () => null }))
vi.mock('@/components/tasks/TaskMembersPanel', () => ({ TaskMembersDialogButton: () => null }))
vi.mock('@/components/tasks/TaskReviewersLinkButton', () => ({
  TaskReviewersLinkButton: () => null,
}))
vi.mock('@/components/tasks/ParentTaskLink', () => ({ ParentTaskLink: () => null }))
vi.mock('@/components/TaskSubjectLink', () => ({ TaskSubjectLink: () => null }))
vi.mock('@/components/TaskOutputPanel', () => ({
  collectPorts: () => [],
  TaskOutputPanel: () => null,
}))
vi.mock('@/components/WorktreeFilesPanel', () => ({ WorktreeFilesPanel: () => null }))
vi.mock('@/components/changes/ChangeReviewPanel', () => ({ ChangeReviewPanel: () => null }))
vi.mock('@/components/workgroup/room/WorkgroupRoom', () => ({ WorkgroupRoom: () => null }))
vi.mock('@/components/workgroup/DynamicWorkflowPanel', () => ({ DynamicWorkflowPanel: () => null }))

/**
 * `resume`: how the button is named in a sentence. `retry`: the button of a node. `line`: how many Latin letters the line below
 * the title holds beside the button, in a window of 1280 pixels.
 */
const LANGUAGES = [
  ['zh-CN', { texts: zhCN, resume: /继续任务/, retry: '重试节点', line: 96 }],
  ['en-US', { texts: enUS, resume: /\bResume\b/, retry: 'Retry node', line: 112 }],
] as const

beforeEach(async () => {
  if (!i18n.isInitialized)
    await new Promise<void>((resolve) => i18n.on('initialized', () => resolve()))
})
afterEach(() => setLanguage('zh-CN'))

describe.each(LANGUAGES)('what the hints say (%s)', (language, { texts, resume, retry, line }) => {
  beforeEach(() => setLanguage(language))
  const hintsFor = (goesOn?: TaskGoesOn) =>
    FAILURES.map(
      ([key, failure]) => [key, describeTaskFailure({ ...failure, goesOn }).hint] as const,
    )
  const naming = (what: RegExp, goesOn?: TaskGoesOn) =>
    hintsFor(goesOn).filter(([, hint]) => hint !== undefined && what.test(hint))
  const { failure, resumeButton } = texts.tasks
  const words = failure as Record<string, string> &
    Record<'summary' | 'goesOn', Record<string, string>>

  test('every failure is looked at, and every text is said of one', () => {
    const { generic: _generic, summary, goesOn: _goesOn, ...codes } = words
    const keys = [...Object.keys(codes), ...Object.keys(summary).map((key) => `summary.${key}`)]
    expect(keys.filter((key) => !key.includes('__')).sort()).toEqual(
      FAILURES.map(([key]) => key).sort(),
    )
    const said = new Set(FAILURES.map(([key]) => key))
    const more = keys.filter((key) => key.includes('__'))
    expect(more.length).toBeGreaterThan(15)
    expect(more.filter((key) => !said.has(key.slice(0, key.indexOf('__'))))).toEqual([])
    for (const [key, input] of FAILURES)
      expect([key, describeTaskFailure(input).title]).toEqual([key, i18n.t(`tasks.failure.${key}`)])
  })

  test('the button is named only where the task has it, and only as it is called there', () => {
    expect(resumeButton).toMatch(resume)
    expect(naming(resume, 'here').length).toBeGreaterThan(10)
    for (const goesOn of [undefined, 'not', 'through-its-caller', 'by-its-node'] as const)
      expect([goesOn, naming(resume, goesOn)]).toEqual([goesOn, []])
  })

  test('where a task does not go on, or it is not said which kind it is, the hint is about the cause alone', () => {
    expect(hintsFor('not')).toEqual(hintsFor())
    expect(Object.fromEntries(hintsFor())).toMatchObject({
      'envelope-missing': words['envelope-missing__hint'],
      'runtime-stream-interrupted': undefined,
      'summary.outcomeUnknown': undefined,
      'summary.workgroupMaxRounds': words.summary.workgroupMaxRounds__hint,
    })
  })

  test('otherwise it ends with the way on, which is the same for every failure', () => {
    const { here, throughItsCaller, byItsNode } = words.goesOn
    const own = ['summary.outcomeUnknown', 'summary.mergeFailed']
    for (const [goesOn, way] of [
      ['here', here!],
      ['through-its-caller', throughItsCaller!],
      ['by-its-node', byItsNode!],
    ] as const) {
      const ending = hintsFor(goesOn).filter(([, hint]) => hint?.endsWith(way))
      expect(ending.length).toBe(goesOn === 'here' ? 12 : 14)
      for (const [key, hint] of ending) {
        const cause = describeTaskFailure(Object.fromEntries(FAILURES)[key]!).hint
        const between = language === 'zh-CN' ? '' : ' '
        expect([key, hint]).toEqual([key, cause === undefined ? way : `${cause}${between}${way}`])
      }
    }
    // Pressing the button does something else after these two, so they say it themselves.
    expect(naming(/retry_node/, 'here').map(([key]) => key)).toEqual(own)
  })

  // On 2026-12-31 a hint ended in “…” just where it said what to do.
  test('a hint fits into its line', () => {
    // A Chinese character is as wide as two Latin letters.
    const width = (text = '') => text.replaceAll(/[^\x20-\xff]/g, '··').length
    for (const goesOn of ['here', 'through-its-caller', 'not'] as const)
      expect(hintsFor(goesOn).filter(([, hint]) => width(hint) > line)).toEqual([])
  })

  test('what a hint points at is called the same where it is', () => {
    const hint = (key: string, goesOn?: TaskGoesOn) => Object.fromEntries(hintsFor(goesOn))[key]!
    const { settingsForm, common, nodeDrawer, settings } = texts
    const limit = settingsForm.perNodeTimeout.replace(' (ms)', '')
    expect(hint('summary.nodeTimeout')).toContain(limit)
    expect(hint('summary.schedulerStalled')).toContain(common.details)
    expect(hint('summary.liveChildSurvived')).toContain(common.details)
    const idle = language === 'zh-CN' ? '任务不活跃超时' : 'ask idle timeout'
    expect(settings.cardGroups.taskIdleTimeoutTitle).toContain(idle)
    expect(hint('summary.idleTimeout')).toContain(idle)
    expect(nodeDrawer.retryButton).toBe(retry)
    expect(naming(new RegExp(retry), 'by-its-node')).toHaveLength(14)
    expect(naming(new RegExp(retry), 'here')).toEqual([])
    // The settings say it as well, to whoever turns the limit on.
    expect(settingsForm.taskIdleTimeoutIdleHoursHint).not.toMatch(resume)
    expect(settingsForm.taskIdleTimeoutIdleHoursHint).toContain(
      language === 'zh-CN' ? '重试被取消的节点' : 'retry its canceled node',
    )
    // Not every node of the canvas has that button (`canvasOffersRetry`).
    expect(settingsForm.taskIdleTimeoutIdleHoursHint).toContain('retry_node')
  })
})

function task(overrides: Partial<Task>): Task {
  return {
    id: 'task-1',
    name: 'Nightly',
    workflowId: 'workflow-1',
    workflowName: 'Fixture workflow',
    repoGroupId: null,
    repoGroupName: null,
    workflowSnapshot: {
      $schema_version: 4,
      inputs: [],
      nodes: [{ id: 'coder', kind: 'agent-single', agentId: 'agent-1', agentName: 'coder' }],
      edges: [],
    },
    workflowVersion: 1,
    repoPath: '/repo',
    repoUrl: null,
    cachedRepoId: null,
    worktreePath: '/worktrees/task-1',
    baseBranch: 'main',
    branch: 'agent-workflow/task-1',
    workingBranch: null,
    autoCommitPush: false,
    baseCommit: null,
    status: 'failed',
    inputs: {},
    maxDurationMs: null,
    maxTotalTokens: null,
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_001_000,
    errorSummary: SUMMARIES.nodeTimeout!,
    errorMessage: null,
    failedNodeId: null,
    expiresAt: null,
    deletedAt: null,
    schemaVersion: 1,
    gitUserName: null,
    gitUserEmail: null,
    repoCount: 1,
    repos: [],
    scheduledTaskId: null,
    workgroupId: null,
    workgroupName: null,
    goal: null,
    sourceAgentId: null,
    sourceAgentName: null,
    spaceKind: 'remote',
    ...overrides,
  }
}

const run = (status: NodeRun['status']): NodeRun =>
  ({
    seq: 0,
    id: 'run-1',
    taskId: 'task-1',
    nodeId: 'coder',
    parentNodeRunId: null,
    iteration: 0,
    shardKey: null,
    retryIndex: 0,
    wgRound: null,
    rerunCause: null,
    containerRunId: null,
    scopePath: '',
    reviewIteration: 0,
    status,
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_001_000,
    pid: null,
    exitCode: null,
    errorMessage: null,
    supersededByReview: null,
    rolledBack: null,
    promptText: null,
    tokInput: null,
    tokOutput: null,
    tokTotal: null,
    tokCacheCreate: null,
    tokCacheRead: null,
    opencodeSessionId: null,
  }) satisfies NodeRun

/** What the page asks for beside the task and its runs. */
const ANSWERS: ReadonlyArray<readonly [RegExp, unknown]> = [
  [/^\/api\/(agents|workflows|tasks\/[^/]+\/questions)$/, []],
  [/^\/api\/auth\/me$/, { user: { id: 'person-1', status: 'active' }, permissions: [] }],
  [/\/events$/, { events: [], cursor: null }],
]

const clients: QueryClient[] = []

type Mode = 'free_collab' | 'dynamic_workflow'

/** The page of the task, opened at the canvas; `mode`: of its group; `more`: of its only run, and the phase of the group. */
async function open(
  overrides: Partial<Task>,
  mode?: Mode,
  { phase = 'executing', ...more }: Partial<NodeRun> & { readonly phase?: string } = {},
) {
  const row = task(overrides)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  clients.push(qc)
  qc.setQueryData(['tasks', row.id], row)
  qc.setQueryData(TASK_QUERY_KEYS.nodeRuns(row.id), {
    runs: [{ ...run(row.status === 'canceled' ? 'canceled' : 'failed'), ...more }],
    outputs: [],
  })
  if (mode !== undefined)
    qc.setQueryData(workgroupRoomKey(row.id), {
      taskId: row.id,
      taskStatus: row.status,
      config: { mode, members: [] },
      dw: mode === 'dynamic_workflow' ? { phase } : null,
    })
  const root = createRootRoute({ component: () => <Outlet /> })
  const route = createRoute({
    getParentRoute: () => root,
    path: '/tasks/$id',
    validateSearch: TaskDetailRoute.options.validateSearch,
    remountDeps: TaskDetailRoute.options.remountDeps,
    component: TaskDetailRoute.options.component,
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [`/tasks/${row.id}?tab=workflow-status`] }),
  })
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  await screen.findByRole('heading', { name: /Nightly/ })
  // Until it is known what the person may see, there is only the name.
  await waitFor(() => expect(screen.queryByText(zhCN.tasks.loadingTask)).toBeNull())
}

describe('what the page of a task offers, and what it says', () => {
  const CAUSE = zhCN.tasks.failure as {
    summary: Record<string, string>
    goesOn: Record<string, string>
  }
  const resumeButton = () => screen.queryByRole('button', { name: '继续任务' })
  const retryButton = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'the node on the canvas' }))
    await screen.findByText('/ run-1')
    return screen.queryByRole('button', { name: '重试节点' })
  }
  const banner = () => within(screen.getByRole('alert'))
  const cause = CAUSE.summary.nodeTimeout__hint!

  beforeEach(() => {
    setLanguage('zh-CN')
    setBaseUrl('http://daemon.test')
    setToken('tok')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) => {
      const { pathname } = new URL(request.toString())
      return Response.json(ANSWERS.find(([path]) => path.test(pathname))?.[1] ?? {})
    })
  })
  afterEach(() => {
    cleanup()
    for (const client of clients.splice(0)) client.clear()
    vi.restoreAllMocks()
  })

  test.each([
    ['a workflow', {}, undefined],
    ['an agent', { sourceAgentName: 'coder' }, undefined],
    ['a group that has drawn a workflow', { workgroupId: 'group-1' }, 'dynamic_workflow'],
  ] as const)('%s that has failed: the button is there, and named', async (_what, more, mode) => {
    await open(more, mode)
    expect(resumeButton()).not.toBeNull()
    expect(banner().getByText(`${cause}${CAUSE.goesOn.here}`)).toBeTruthy()
    expect(await retryButton()).not.toBeNull()
  })

  test('one that another task has called: the hint leads there', async () => {
    await open({ parentTaskId: 'task-0' })
    expect(banner().getByText(`${cause}${CAUSE.goesOn.throughItsCaller}`)).toBeTruthy()
  })

  /** What the server says of the tasks that it does not let run again. */
  const refused = { canRunAgain: false } as const
  const employee = {
    ...refused,
    workflowId: TASK_DEFINITION_HOSTS['digital-employee'].id,
    spaceKind: 'internal',
  } as const
  const group = { ...refused, workgroupId: 'group-1' } as const
  // It merges skills. Its workflow looks like any other, but it is a built-in one.
  const fusion = {
    ...refused,
    workflowId: '00000000000000000000000002',
    workflowName: 'aw-skill-fusion',
    spaceKind: 'internal',
  } as const

  test.each([
    ['a digital employee', employee],
    ['a task that merges skills', fusion],
    ['a task whose workspace is gone', { workspaceState: 'pruned' }],
  ] as const)('%s: neither button, and none is named', async (_what, more) => {
    await open(more)
    expect(resumeButton()).toBeNull()
    expect(banner().getByText(cause)).toBeTruthy()
    expect(await retryButton()).toBeNull()
  })

  const launchAnew = () => screen.queryByRole('link', { name: zhCN.tasks.resumeLaunchLink })

  // The wizard refuses what the platform has launched itself. The header does not offer it there; this banner did.
  test.each([
    ['a workflow', 'is', {}],
    ['a task that merges skills', 'is not', fusion],
    ['a digital employee', 'is not', employee],
  ] as const)('%s that never had a workspace %s to be launched anew', async (_what, is, more) => {
    const isOffered = is === 'is'
    await open({ ...more, worktreePath: '' })
    expect(resumeButton()).toBeNull()
    expect(launchAnew() !== null).toBe(isOffered)
    expect(screen.queryByTestId('task-detail-relaunch') !== null).toBe(isOffered)
  })

  test('a group whose members take turns: no button, and the notice says what to do instead', async () => {
    await open(group, 'free_collab')
    expect(resumeButton()).toBeNull()
    expect(banner().getByText(cause)).toBeTruthy()
    expect(screen.getByText(zhCN.tasks.resumeUnavailableWorkgroup, { exact: false })).toBeTruthy()
    expect(launchAnew()).not.toBeNull()
  })

  // The preparation of a repository is run again through the endpoint that runs a node again.
  test.each([
    ['a workflow', 'its button', {}, undefined],
    ['a group that draws a workflow', 'its button', { workgroupId: 'group-1' }, 'dynamic_workflow'],
    ['a group whose members take turns', 'a new launch', group, 'free_collab'],
    ['a digital employee', 'nothing', employee, undefined],
  ] as const)(
    '%s whose repository could not be prepared is offered %s',
    async (_what, offered, more, mode) => {
      await open({ ...more, worktreePath: '', errorSummary: 'repo preparation failed' }, mode, {
        nodeId: REPO_PREP_NODE_ID,
      })
      const again = screen.queryByRole('button', { name: zhCN.tasks.retryRepoPrep })
      expect([again !== null, launchAnew() !== null]).toEqual([
        offered === 'its button',
        offered === 'a new launch',
      ])
    },
  )

  // RFC-350 AC-7: the page says why, and what to do. It said only why.
  test('a task canceled for being idle: its canceled node can be retried, and the details say so', async () => {
    await open({ status: 'canceled', errorSummary: SUMMARIES.idleTimeout! })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(resumeButton()).toBeNull()
    const { idleTimeout, idleTimeout__hint } = CAUSE.summary
    const row = screen.getByText(idleTimeout!)
    expect(row.textContent).toBe(`${idleTimeout}${idleTimeout__hint}${CAUSE.goesOn.byItsNode}`)
    expect(await retryButton()).not.toBeNull()
  })

  // The canvas is there, and the node on it, but nobody finds the button that they are told of.
  const called = {
    workflowSnapshot: {
      $schema_version: 4,
      inputs: [],
      nodes: [{ id: 'coder', kind: 'call-workflow', workflowId: 'workflow-2' }],
      edges: [],
    },
  }
  test.each([
    ['a group whose members take turns', group, 'free_collab', {}],
    [
      'a group that has not drawn its workflow yet',
      { workgroupId: 'group-1' },
      'dynamic_workflow',
      { phase: 'generating' },
    ],
    ['a task that waited for one it had called', called, undefined, {}],
    ['a task whose node had done its work', {}, undefined, { status: 'done' }],
  ] as const)(
    '%s, canceled for being idle, does not go on that way',
    async (_what, more, mode, run) => {
      await open({ status: 'canceled', errorSummary: SUMMARIES.idleTimeout!, ...more }, mode, run)
      const { idleTimeout, idleTimeout__hint } = CAUSE.summary
      expect(screen.getByText(idleTimeout!).textContent).toBe(`${idleTimeout}${idleTimeout__hint}`)
    },
  )

  test('an interrupted task has no banner either: its details say why, and what to do', async () => {
    await open({ status: 'interrupted', errorSummary: SUMMARIES.outcomeUnknown! })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(resumeButton()).not.toBeNull()
    const { outcomeUnknown, outcomeUnknown__here } = CAUSE.summary
    expect(screen.getByText(outcomeUnknown!).textContent).toBe(
      `${outcomeUnknown}${outcomeUnknown__here}`,
    )
  })

  test('a task that has failed says it in the banner alone', async () => {
    await open({})
    expect(screen.getAllByText(CAUSE.summary.nodeTimeout!)).toHaveLength(2)
    expect(screen.getAllByText(`${cause}${CAUSE.goesOn.here}`)).toHaveLength(1)
  })
})
