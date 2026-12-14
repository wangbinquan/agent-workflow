// LOCKS: RFC-165 T12 (§11.22 / §11.25) — the /tasks/new unified wizard.
//
//   W1 workflow arm end-to-end: pick → remote URL → name+inputs → confirm →
//      POST /api/tasks with the composed body, then navigate to the task.
//   W2 agent deep link (?kind=agent&agentId=…) lands on Step 2; scratch space;
//      POSTs /api/agents/:id/tasks with scratch:true + description.
//   W3 workgroup arm POSTs /api/workgroups/:id/tasks with goal; a not-ready
//      group renders as a disabled option (Step-1 filtering).
//   W4 gating: object/URL/name gates hold Next disabled per step.
//   W5 confirm-page backlinks jump to the owning step.
//   W6 ?schedule=1 swaps the primary/secondary actions and saving creates the
//      schedule with the agent kind envelope (launchKind + agentId).
//   W7 ?editScheduled seeds a kind-locked, fully pre-filled wizard and PUTs
//      the rebuilt payload back.
//   W8 Step-1 filtering: builtin workflows/agents never appear as options.
//
// RFC-198 (D8) regression lock: initial schedule/inventory failures must be
// recoverable, while background failures preserve an already seeded draft or
// stale inventory rows. Relaunch task/member failures retry through the same
// one-shot freshness barrier instead of stranding the wizard.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { getToken, setBaseUrl, setToken } from '../src/stores/auth'
import { meQueryOptions, type MeResponse } from '../src/hooks/useActor'
import { taskWizardDraftKey, taskWizardNewDraftSourceId } from '../src/lib/task-wizard-draft'
import '../src/i18n'
import type { ExecutionStatus, Permission } from '@agent-workflow/shared'
import { ExecutionStatusContext } from '../src/hooks/useExecutionAvailability'

const permissionHarness = {
  permissions: new Set<Permission>(),
  gitCommitIdentity: { name: 'Me', email: 'me@example.test' } as {
    name: string
    email: string
  } | null,
}

function buildActor(): MeResponse {
  return {
    user: { id: 'me', username: 'me', displayName: 'Me', role: 'user', status: 'active' },
    profile: {
      displayName: 'Me',
      gitName: 'Me',
      email: 'me@example.test',
      gitCommitIdentity: permissionHarness.gitCommitIdentity,
    },
    source: 'session',
    permissions: [...permissionHarness.permissions],
    linkedIdentities: [],
    pats: [],
  }
}

interface FetchCall {
  url: string
  method: string
  body: unknown
}

const WF_DETAIL = {
  id: 'wf-1',
  name: 'My WF',
  ownerUserId: 'owner-workflow',
  version: 1,
  definition: {
    inputs: [{ key: 'topic', label: 'Topic', kind: 'text', required: true }],
    nodes: [],
  },
}
const WORKFLOWS = [
  { id: 'wf-1', name: 'My WF', ownerUserId: 'owner-workflow' },
  { id: 'wf-host', name: '__agent_host__', ownerUserId: '__system__', builtin: true },
]
const AGENTS = [
  { id: 'agent-auditor', name: 'auditor', ownerUserId: 'owner-agent' },
  { id: 'agent-builder', name: 'builder', ownerUserId: 'owner-agent' },
  {
    id: 'agent-system',
    name: '__sys_reviewer__',
    ownerUserId: '__system__',
    builtin: true,
  },
]
const WORKGROUPS = [
  {
    id: 'workgroup-core',
    name: 'core',
    ownerUserId: 'owner-workgroup',
    version: 4,
    mode: 'free_collab',
    leaderMemberId: null,
    members: [{ id: 'm1', memberType: 'agent', agentId: 'agent-auditor' }],
  },
  {
    id: 'workgroup-hollow',
    name: 'hollow',
    ownerUserId: 'owner-workgroup',
    version: 1,
    mode: 'free_collab',
    leaderMemberId: null,
    members: [],
  },
  // RFC-187 TRAP-1 advisory tier — launchable but leader-only (Codex P2:
  // the wizard must surface the warning, not just the detail-page banner).
  {
    id: 'workgroup-solo',
    name: 'solo',
    ownerUserId: 'owner-workgroup',
    version: 2,
    mode: 'leader_worker',
    leaderMemberId: 'm1',
    members: [{ id: 'm1', memberType: 'agent', agentId: 'agent-auditor' }],
  },
]

const DIGITAL_EMPLOYEE = {
  id: 'employee-fixed-repository',
  name: 'Fixed repository employee',
  typeRef: { typeId: 'development', revision: 9 },
  configuration: {
    displayName: 'Fixed repository employee',
    jobTemplateRef: { id: 'development-job', revision: 1 },
    workScope: { kind: 'repository', repositoryId: 'repo-fixed' },
    toolOverrides: [],
    collaborationOverrides: [],
  },
  revision: 1,
  workScope: { kind: 'repository', repositoryId: 'repo-fixed' },
  definition: {
    displayName: 'Fixed repository employee',
    workScopeSummary: 'Repository selected when the employee was created',
    exactToolBindings: [],
    exactCollaborationBindings: [],
    exactOrderedDispatchConfigurations: [],
    exactReactionLaneOrder: [],
    enabledWorkItemRefs: [],
  },
}

const TASK_SCOPED_DIGITAL_EMPLOYEE = {
  ...DIGITAL_EMPLOYEE,
  id: 'employee-task-scoped',
  name: 'Task-scoped employee',
  configuration: {
    ...DIGITAL_EMPLOYEE.configuration,
    displayName: 'Task-scoped employee',
    workScope: { kind: 'task' },
  },
  workScope: { kind: 'task' },
  definition: {
    ...DIGITAL_EMPLOYEE.definition,
    displayName: 'Task-scoped employee',
    workScopeSummary: 'Choose a repository when starting each task',
  },
}

const DIGITAL_EMPLOYEE_TYPE = {
  displayName: { 'zh-CN': '开发数字员工', 'en-US': 'Development employee' },
  workIntakeAuthoring: {
    acceptedKinds: ['body'],
    kindRequirements: [],
    executionOptions: [],
    advancedOptions: [
      {
        optionRef: 'working-branch',
        control: 'repository-branch',
        label: { 'zh-CN': '工作分支', 'en-US': 'Working branch' },
        description: {
          'zh-CN': '留空时自动生成',
          'en-US': 'Leave blank to generate a branch',
        },
      },
    ],
    targetFields: [
      {
        fieldRef: 'repositoryId',
        label: { 'zh-CN': '目标仓库', 'en-US': 'Target repository' },
        description: { 'zh-CN': '代码仓库', 'en-US': 'Code repository' },
        inputKind: 'repository-picker',
        required: true,
        placeholder: null,
      },
    ],
    body: {
      label: { 'zh-CN': '需求正文', 'en-US': 'Request body' },
      description: { 'zh-CN': '需求正文', 'en-US': 'Request body' },
      placeholder: { 'zh-CN': '输入需求', 'en-US': 'Describe the request' },
      maxBytes: 100_000,
    },
    files: {
      label: { 'zh-CN': '文件', 'en-US': 'Files' },
      description: { 'zh-CN': '文件', 'en-US': 'Files' },
      maxFiles: 10,
      maxFileBytes: 10_000_000,
      targetPathRequired: true,
      placementModes: ['repository', 'temporary'],
    },
    externalId: {
      label: { 'zh-CN': '需求 ID', 'en-US': 'Requirement ID' },
      description: { 'zh-CN': '需求 ID', 'en-US': 'Requirement ID' },
      placeholder: { 'zh-CN': '输入 ID', 'en-US': 'Enter ID' },
    },
  },
}

const SCHEDULE_AGENT = {
  id: 'sched-a',
  name: 'nightly audit',
  ownerUserId: 'me',
  launchKind: 'agent',
  launchPayload: {
    agentId: 'agent-auditor',
    agentName: 'auditor',
    name: 'nightly',
    description: 'audit the repo',
    allowClarify: false,
    scratch: true,
    // Codex P2 lock: a NON-whole-minute limit must survive a no-op save
    // byte-exactly (the wizard keeps fractional minutes in state).
    maxDurationMs: 123456,
  },
  scheduleSpec: { kind: 'daily', at: '09:00', timezone: 'UTC' },
  enabled: true,
  nextRunAt: null,
  lastRunAt: null,
  lastStatus: null,
  lastError: null,
  lastTaskId: null,
  consecutiveFailures: 0,
  createdAt: 1,
  updatedAt: 1,
}

const SCHEDULE_WORKFLOW = {
  ...SCHEDULE_AGENT,
  id: 'sched-wf',
  name: 'nightly workflow',
  launchKind: 'workflow',
  launchPayload: {
    workflowId: 'wf-1',
    name: 'nightly workflow run',
    inputs: { topic: 'scheduled topic' },
    scratch: true,
    // Legacy/accidental contamination: editing the schedule must rebuild the
    // payload without preserving an immediate-launch point-in-time guard.
    expectedWorkflowVersion: 99,
  },
}

// RFC-175 relaunch source: a completed agent/scratch task whose params the
// wizard reconstructs from persisted columns (no schedule row involved).
const RELAUNCH_TASK = {
  id: 'relaunch-task',
  name: 'prior audit',
  status: 'done',
  spaceKind: 'scratch',
  repos: [],
  repoCount: 1,
  inputs: { description: 'audit the auth module' },
  sourceAgentName: 'auditor',
  sourceAgentId: 'agent-auditor',
  workgroupId: null,
  workgroupName: null,
  goal: null,
  workflowId: null,
  workflowSnapshot: { nodes: [{ kind: 'agent-single' }] },
  errorSummary: null,
  errorMessage: null,
  failedNodeId: null,
  gitUserName: null,
  gitUserEmail: null,
  workingBranch: null,
  autoCommitPush: false,
  maxDurationMs: null,
  maxTotalTokens: null,
}
// RFC-324 —— 成员列表带档位；重启只继承 collaborator（观察者不该被升成协作者）。
const RELAUNCH_MEMBERS = {
  owner: { id: 'me', username: 'me', displayName: 'Me', role: 'user', status: 'active' },
  members: [],
}

function stubDelegatingSessionStorage(overrides: Partial<Storage>): void {
  const nativeStorage = window.sessionStorage
  // Route code resolves sessionStorage at call time. Give it one explicit
  // Storage double instead of spying on happy-dom's wrapper prototype: the
  // latter can be replaced while a shuffled CI worker restores global state.
  const storage: Storage = {
    get length() {
      return overrides.length ?? nativeStorage.length
    },
    clear: overrides.clear ?? (() => nativeStorage.clear()),
    getItem: overrides.getItem ?? ((key) => nativeStorage.getItem(key)),
    key: overrides.key ?? ((index) => nativeStorage.key(index)),
    removeItem: overrides.removeItem ?? ((key) => nativeStorage.removeItem(key)),
    setItem: overrides.setItem ?? ((key, value) => nativeStorage.setItem(key, value)),
  }
  vi.stubGlobal('sessionStorage', storage)
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
  permissionHarness.permissions = new Set([
    'tasks:read',
    'tasks:execute',
    'development-missions:launch',
    'repos:read',
    'scheduled-tasks:read',
    'scheduled-tasks:create',
    'scheduled-tasks:update',
    'users:search',
  ])
  permissionHarness.gitCommitIdentity = { name: 'Me', email: 'me@example.test' }
  window.localStorage.clear()
  window.sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function installFetch(): FetchCall[] {
  const calls: FetchCall[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      const method = init?.method ?? 'GET'
      let body: unknown = undefined
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body)
        } catch {
          body = init.body
        }
      }
      calls.push({ url, method, body })
      const json = jsonResponse
      if (url.includes('/api/scheduled-tasks/sched-wf') && method === 'PUT')
        return json({ ...SCHEDULE_WORKFLOW, updatedAt: 2 })
      if (url.includes('/api/scheduled-tasks/sched-wf')) return json(SCHEDULE_WORKFLOW)
      if (url.includes('/api/scheduled-tasks/sched-a') && method === 'PUT')
        return json({ ...SCHEDULE_AGENT, updatedAt: 2 })
      if (url.includes('/api/scheduled-tasks/sched-a')) return json(SCHEDULE_AGENT)
      if (url.includes('/api/scheduled-tasks') && method === 'POST')
        return json({ id: 'sched-new' }, 201)
      if (url.includes('/api/tasks/relaunch-task/members')) return json(RELAUNCH_MEMBERS)
      if (url.includes('/api/tasks/relaunch-task')) return json(RELAUNCH_TASK)
      if (url.includes('/api/users/search'))
        return json([
          {
            id: 'collaborator-1',
            username: 'collaborator',
            displayName: 'Collaborator One',
            role: 'user',
            status: 'active',
          },
        ])
      if (url.includes('/api/users/lookup')) return json([])
      if (url.includes('/api/digital-employees/launchable'))
        return json({ items: [DIGITAL_EMPLOYEE, TASK_SCOPED_DIGITAL_EMPLOYEE] })
      if (
        url.includes('/api/digital-employees/employee-fixed-repository/cases') &&
        method === 'POST'
      )
        return json({ case: { id: 'employee-case-created' } }, 201)
      if (decodeURIComponent(url).includes('/api/digital-employee-types/development@9'))
        return json(DIGITAL_EMPLOYEE_TYPE)
      if (url.includes('/api/cached-repos')) return json({ items: [] })
      if (url.includes('/api/workflows/wf-1')) return json(WF_DETAIL)
      if (url.includes('/api/workflows')) return json(WORKFLOWS)
      if (url.includes('/api/agents/agent-auditor/tasks') && method === 'POST')
        return json({ id: 'task-a' }, 201)
      if (url.includes('/api/agents')) return json(AGENTS)
      if (url.includes('/api/workgroups/workgroup-core/tasks') && method === 'POST')
        return json({ id: 'task-g' }, 201)
      if (url.includes('/api/workgroups')) return json(WORKGROUPS)
      if (url.endsWith('/api/tasks') && method === 'POST') return json({ id: 'task-w' }, 201)
      return json({})
    },
  )
  return calls
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function deferredResponse() {
  let resolve!: (value: Response) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<Response>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function renderWizard(
  initialUrl: string,
  options: {
    waitForWizard?: boolean
    seedQueries?: (queryClient: QueryClient) => void
    onTaskPageRender?: () => void
    execution?: ExecutionStatus
  } = {},
) {
  const mod = await import('../src/routes/tasks.new')
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const wizard = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/new',
    component: mod.TaskWizardRoute.options.component,
    validateSearch: mod.TaskWizardRoute.options.validateSearch,
  })
  const taskPage = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/$id',
    component: () => {
      options.onTaskPageRender?.()
      return <div data-testid="task-page" />
    },
  })
  const employeeCasePage = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/employee-cases/$caseId',
    component: () => <div data-testid="employee-case-page" />,
  })
  const scheduledDetail = createRoute({
    getParentRoute: () => rootRoute,
    path: '/scheduled/$id',
    component: () => <div data-testid="scheduled-detail-page" />,
  })
  const scheduledList = createRoute({
    getParentRoute: () => rootRoute,
    path: '/scheduled',
    component: () => <div data-testid="scheduled-list-page" />,
  })
  const workflowEditor = createRoute({
    getParentRoute: () => rootRoute,
    path: '/workflows/$id',
    component: () => <div data-testid="workflow-editor-page" />,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      wizard,
      taskPage,
      employeeCasePage,
      scheduledDetail,
      scheduledList,
      workflowEditor,
    ]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  qc.setQueryData(meQueryOptions(getToken()).queryKey, buildActor())
  options.seedQueries?.(qc)
  render(
    <QueryClientProvider client={qc}>
      <ExecutionStatusContext.Provider
        value={options.execution ?? { mode: 'standalone', state: 'active', reason: null }}
      >
        <RouterProvider router={router} />
      </ExecutionStatusContext.Provider>
    </QueryClientProvider>,
  )
  // Router mount is async — wait for the wizard shell before interacting.
  if (options.waitForWizard !== false) await screen.findByTestId('task-wizard')
  return { qc, router }
}

const next = () => fireEvent.click(screen.getByTestId('stepper-next'))

const AGENT_NEW_URL = '/tasks/new?kind=agent&agentId=agent-auditor'
const AGENT_NEW_DRAFT_KEY = taskWizardDraftKey({
  actorId: 'me',
  flow: 'new',
  sourceId: taskWizardNewDraftSourceId({
    scheduled: false,
    entry: { kind: 'agent', resourceId: 'agent-auditor' },
  }),
})
const GENERIC_NEW_DRAFT_KEY = taskWizardDraftKey({
  actorId: 'me',
  flow: 'new',
  sourceId: taskWizardNewDraftSourceId({
    scheduled: false,
    entry: { kind: 'picker', preferredKind: 'agent' },
  }),
})

function readAgentNewDraft(): Record<string, unknown> | null {
  const raw = window.sessionStorage.getItem(AGENT_NEW_DRAFT_KEY)
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>)
}

function materialFieldset(): HTMLFieldSetElement {
  const fieldset = screen.getByTestId('task-wizard').querySelector('fieldset.task-wizard__material')
  if (!(fieldset instanceof HTMLFieldSetElement)) throw new Error('material fieldset not found')
  return fieldset
}

async function fillAgentDraft(name: string, description: string, goToConfirm = false) {
  await screen.findByTestId('wizard-scratch-hint')
  await waitFor(() =>
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
  )
  next()
  fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: name } })
  fireEvent.change(screen.getByTestId('wizard-description'), { target: { value: description } })
  await waitFor(() => {
    const draft = readAgentNewDraft()
    expect((draft?.values as { taskName?: string } | undefined)?.taskName).toBe(name)
  })
  if (goToConfirm) {
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    await screen.findByTestId('wizard-launch')
  }
}

async function chooseManualRepoUrl() {
  fireEvent.click(await screen.findByTestId('repo-source-recent-urls-0'))
  fireEvent.mouseDown(await screen.findByRole('option', { name: /^Enter a new Git URL…$/ }))
}

describe('RFC-165 T12 — /tasks/new wizard', () => {
  test('resource-only retains the complete draft and scheduled save while disabling immediate launch', async () => {
    const calls = installFetch()
    await renderWizard(AGENT_NEW_URL, {
      execution: { mode: 'crewstation', state: 'standby', reason: null },
    })
    fireEvent.click(await screen.findByTestId('wizard-space-scratch'))
    await fillAgentDraft('保存资源后接入执行', 'Retain this task configuration', true)
    const launch = screen.getByTestId('wizard-launch') as HTMLButtonElement
    expect(launch.disabled).toBe(true)
    expect(launch.title).toContain('Workflow tasks')
    fireEvent.click(launch)
    expect(calls.filter((call) => call.method === 'POST' && /\/tasks$/.test(call.url))).toEqual([])
    expect(screen.getByTestId('wizard-save-scheduled')).toBeTruthy()
    expect(readAgentNewDraft()?.values).toMatchObject({
      taskName: '保存资源后接入执行',
      description: 'Retain this task configuration',
    })
  })

  test('switching execution cards stays in one creation session and never reopens draft recovery', async () => {
    installFetch()
    await renderWizard('/tasks/new')
    // Wait for initial agent inventory seed & draft baseline initialization
    // before switching execution cards so the card switch marks the draft dirty.
    await waitFor(() => expect(materialFieldset().disabled).toBe(false))

    fireEvent.click(screen.getByTestId('wizard-kind-workflow'))
    await waitFor(() => expect(window.sessionStorage.length).toBeGreaterThan(0))
    fireEvent.click(screen.getByTestId('wizard-kind-digital-employee'))
    expect(screen.queryByTestId('wizard-draft-recovery')).toBeNull()
    fireEvent.click(await screen.findByTestId('wizard-kind-workflow'))

    expect(screen.queryByTestId('wizard-draft-recovery')).toBeNull()
    expect(screen.getByTestId('task-wizard')).toBeTruthy()
  })

  test('digital employee selection starts empty and a fixed repository is injected read-only', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?kind=digital-employee')

    const employeePicker = await screen.findByRole('combobox', { name: 'Digital employee' })
    expect(employeePicker.textContent).toContain('Select…')
    expect(employeePicker.textContent).not.toContain(DIGITAL_EMPLOYEE.name)
    expect(screen.queryByText(DIGITAL_EMPLOYEE.definition.workScopeSummary)).toBeNull()
    expect(calls.some((call) => call.url.includes('/api/digital-employee-types/'))).toBe(false)
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(employeePicker)
    const listbox = await screen.findByRole('listbox')
    fireEvent.mouseDown(within(listbox).getByRole('option', { name: /Fixed repository employee/ }))
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )

    next()
    const repository = await screen.findByTestId('repo-source-recent-urls-0')
    expect((repository as HTMLButtonElement).disabled).toBe(true)
    expect(repository.textContent).toContain('repo-fixed')
    const workingBranch = screen.getByTestId('wizard-working-branch') as HTMLInputElement
    expect(workingBranch.value).toBe('')
    expect(workingBranch.closest('details')).toBeNull()
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false)
  })

  test('digital employee creation requires and submits an operator-defined task name', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?kind=digital-employee')

    fireEvent.click(await screen.findByRole('combobox', { name: 'Digital employee' }))
    fireEvent.mouseDown(
      within(await screen.findByRole('listbox')).getByRole('option', {
        name: /Fixed repository employee/,
      }),
    )
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    await screen.findByTestId('repo-source-recent-urls-0')
    next()

    const taskName = await screen.findByTestId('wizard-task-name')
    expect((taskName as HTMLInputElement).value).toBe('')
    fireEvent.change(screen.getByPlaceholderText('Describe the request'), {
      target: { value: 'Repair the login failure and add a regression test.' },
    })
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(taskName, { target: { value: '修复登录失败' } })
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    expect(screen.getByTestId('employee-case-summary-name').textContent).toContain('修复登录失败')

    fireEvent.click(screen.getByTestId('wizard-launch'))
    expect(await screen.findByTestId('employee-case-page')).toBeTruthy()
    const body = calls.find(
      (call) =>
        call.method === 'POST' &&
        call.url.includes('/api/digital-employees/employee-fixed-repository/cases'),
    )?.body as { name?: string; advanced?: Record<string, unknown> }
    expect(body).toMatchObject({ name: '修复登录失败' })
    expect(body.advanced).not.toHaveProperty('typeOptions')
  })

  test('digital employee submits four advanced options without an auto-commit switch', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?kind=digital-employee')

    fireEvent.click(await screen.findByRole('combobox', { name: 'Digital employee' }))
    fireEvent.mouseDown(
      within(await screen.findByRole('listbox')).getByRole('option', {
        name: /Fixed repository employee/,
      }),
    )
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    await screen.findByTestId('repo-source-recent-urls-0')
    const workingBranch = screen.getByTestId('wizard-working-branch')
    expect(workingBranch.closest('details')).toBeNull()
    fireEvent.change(workingBranch, {
      target: { value: 'feature/rfc336-options' },
    })
    next()

    fireEvent.change(await screen.findByTestId('wizard-task-name'), {
      target: { value: 'Advanced employee task' },
    })
    fireEvent.change(screen.getByPlaceholderText('Describe the request'), {
      target: { value: 'Implement the approved advanced options.' },
    })
    fireEvent.change(screen.getByTestId('wizard-max-duration'), { target: { value: '15' } })
    fireEvent.change(screen.getByTestId('wizard-max-tokens'), { target: { value: '12345' } })
    fireEvent.mouseDown(screen.getByTestId('wizard-collaborators-input'))
    fireEvent.click(await screen.findByTestId('wizard-collaborators-option-collaborator'))

    expect(screen.queryByRole('checkbox', { name: /commit.*push/i })).toBeNull()
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    expect(screen.getByTestId('wizard-summary-working-branch').textContent).toContain(
      'feature/rfc336-options',
    )
    expect(screen.getByTestId('wizard-summary-advanced').textContent).not.toContain(
      'feature/rfc336-options',
    )
    fireEvent.click(screen.getByTestId('wizard-launch'))
    await screen.findByTestId('employee-case-page')

    const body = calls.find(
      (call) =>
        call.method === 'POST' &&
        call.url.includes('/api/digital-employees/employee-fixed-repository/cases'),
    )?.body as { advanced?: Record<string, unknown> }
    expect(body.advanced).toEqual({
      collaboratorUserIds: ['collaborator-1'],
      maxDurationMs: 900_000,
      maxTotalTokens: 12_345,
      typeOptions: { 'working-branch': 'feature/rfc336-options' },
    })
    expect(body.advanced).not.toHaveProperty('autoCommitPush')
  })

  test('a task-scoped employee loads repository choices without waiting for a disabled group query', async () => {
    installFetch()
    await renderWizard('/tasks/new?kind=digital-employee')

    fireEvent.click(await screen.findByRole('combobox', { name: 'Digital employee' }))
    fireEvent.mouseDown(
      within(await screen.findByRole('listbox')).getByRole('option', {
        name: /Task-scoped employee/,
      }),
    )
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )

    next()
    const repository = await screen.findByTestId('repo-source-recent-urls-0')
    expect((repository as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByText('Loading…')).toBeNull()
  })

  test('tasks:execute alone keeps launch usable without probing or exposing extra capabilities', async () => {
    permissionHarness.permissions = new Set(['tasks:execute'])
    const calls = installFetch()
    await renderWizard(AGENT_NEW_URL, {
      seedQueries: (qc) => {
        // Permission loss must fence previously cached privileged projections,
        // not merely disable their next network request.
        qc.setQueryData(['cached-repos'], {
          items: [{ id: 'cached-secret', urlRedacted: 'https://private.example/secret.git' }],
        })
        qc.setQueryData(
          ['users', 'lookup', ['owner-agent', 'owner-workflow', 'owner-workgroup']],
          [
            {
              id: 'owner-agent',
              username: 'secret-owner',
              displayName: 'Secret Owner',
              role: 'user',
              status: 'active',
            },
          ],
        )
      },
    })

    fireEvent.click(await screen.findByTestId('wizard-space-remote'))
    const repoUrl = await screen.findByTestId('repo-source-url-0')
    expect(screen.queryByTestId('repo-source-recent-urls-0')).toBeNull()
    fireEvent.change(repoUrl, { target: { value: 'https://github.com/public/example.git' } })
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()

    expect(screen.queryByTestId('wizard-collaborators-input')).toBeNull()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), {
      target: { value: 'Public task' },
    })
    fireEvent.change(screen.getByTestId('wizard-description'), {
      target: { value: 'Read and summarize the public repository' },
    })
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()

    expect(await screen.findByTestId('wizard-launch')).toBeTruthy()
    expect(screen.queryByTestId('wizard-save-scheduled')).toBeNull()
    expect(screen.queryByText(/Secret Owner/)).toBeNull()
    expect(
      calls.filter((call) =>
        [
          '/api/cached-repos',
          '/api/repo-groups',
          '/api/scheduled-tasks',
          '/api/users/search',
          '/api/users/lookup',
        ].some((path) => call.url.includes(path)),
      ),
    ).toEqual([])
  })

  test('RFC-320 missing account email blocks an immediate task and links to account settings', async () => {
    permissionHarness.gitCommitIdentity = null
    installFetch()
    await renderWizard(AGENT_NEW_URL)

    const warning = await screen.findByTestId('wizard-git-identity-missing')
    expect(warning.textContent).toContain('email')
    expect(screen.getByTestId('wizard-git-identity-fix').getAttribute('href')).toBe(
      '/account?section=codePush',
    )

    await fillAgentDraft('Needs identity', 'Do not launch without an account email')
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true),
    )
  })

  test('RFC-320 schedule saves resolve owner identity at fire time while Run now stays fenced', async () => {
    permissionHarness.gitCommitIdentity = null
    installFetch()
    await renderWizard('/tasks/new?schedule=1&kind=agent&agentId=agent-auditor')
    await screen.findByTestId('wizard-scratch-hint')
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), {
      target: { value: 'Future audit' },
    })
    fireEvent.change(screen.getByTestId('wizard-description'), {
      target: { value: 'Resolve the schedule owner when the task fires' },
    })
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    await screen.findByTestId('wizard-launch')

    expect(screen.getByTestId('wizard-summary-git-identity').textContent).toContain(
      'schedule owner',
    )
    expect((screen.getByTestId('wizard-save-scheduled') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('wizard-launch') as HTMLButtonElement).disabled).toBe(true)
  })

  test.each([
    ['/tasks/new?editScheduled=sched-a', '/api/scheduled-tasks/sched-a'],
    ['/tasks/new?relaunchFrom=relaunch-task', '/api/tasks/relaunch-task'],
    ['/tasks/new?schedule=1', '/api/scheduled-tasks'],
  ])('an unauthorized capability deep link %s is request-free', async (url, protectedPath) => {
    permissionHarness.permissions = new Set(['tasks:execute'])
    const calls = installFetch()
    await renderWizard(url, { waitForWizard: false })

    expect(await screen.findByTestId('wizard-capability-error')).toBeTruthy()
    expect(screen.queryByTestId('task-wizard')).toBeNull()
    expect(calls.some((call) => call.url.includes(protectedPath))).toBe(false)
  })

  test('W1+W4+W5: workflow arm — gating, backlink, launch POST /api/tasks', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new')
    expect(screen.getByRole('heading', { level: 1 }).className).toContain('page__title')

    // Step 1 — the default kind is now AGENT (用户 2026-07-11); switch to
    // workflow first. Next gated until an object is picked; builtin
    // workflows hidden (W8).
    fireEvent.click(await screen.findByTestId('wizard-kind-workflow'))
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(await screen.findByTestId('wizard-object-workflow'))
    const listbox = await screen.findByRole('listbox')
    expect(within(listbox).queryByText('__agent_host__')).toBeNull()
    fireEvent.mouseDown(within(listbox).getByRole('option', { name: /My WF/ }))
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false)
    next()

    // Step 2 — scratch is the default space now; pick remote and opt into the
    // manual URL field, then Next is gated until the URL parses (W4).
    fireEvent.click(await screen.findByTestId('wizard-space-remote'))
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
    await chooseManualRepoUrl()
    const urlInput = await screen.findByTestId('repo-source-url-0')
    const workingBranch = screen.getByTestId('wizard-working-branch') as HTMLInputElement
    expect(workingBranch.value).toBe('')
    expect(workingBranch.closest('details')).toBeNull()
    fireEvent.change(urlInput, { target: { value: 'https://github.com/o/r.git' } })
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.change(workingBranch, { target: { value: 'feature with spaces' } })
    expect(screen.getByTestId('wizard-branch-error')).toBeTruthy()
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(workingBranch, { target: { value: '' } })
    expect(screen.queryByTestId('wizard-branch-error')).toBeNull()
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false)
    next()

    // Step 3 — name + required input gate Next.
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'T1' } })
    // User feedback 2026-08-07: the authored label is the user-facing parameter
    // name. Do not append its internal key — the red * already conveys required.
    const topicInput = await screen.findByLabelText(/Topic/)
    const topicLabel = topicInput.closest('label')?.querySelector('.form-field__label')
    expect(topicLabel?.textContent).toBe('Topic *')
    expect(topicLabel?.querySelector('.form-field__required')).not.toBeNull()
    fireEvent.change(topicInput, {
      target: { value: 'hello' },
    })
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()

    // Step 4 — summary shows the picks; backlink returns to Step 2 (W5).
    expect(screen.getByTestId('wizard-summary-space').textContent).toContain(
      'https://github.com/o/r.git',
    )
    fireEvent.click(screen.getByTestId('wizard-summary-edit-1'))
    expect(await screen.findByTestId('wizard-space-remote')).toBeTruthy()
    fireEvent.click(screen.getByTestId('stepper-step-confirm')) // visited → clickable
    fireEvent.click(await screen.findByTestId('wizard-launch'))

    await waitFor(() => expect(screen.queryByTestId('task-page')).toBeTruthy())
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/tasks'))!
    expect(post.body).toEqual({
      workflowId: 'wf-1',
      name: 'T1',
      inputs: { topic: 'hello' },
      repoUrl: 'https://github.com/o/r.git',
      // RFC-075 pref default: auto commit&push starts ON.
      autoCommitPush: true,
      expectedWorkflowVersion: 1,
    })
  })

  test('RFC-199 cached vN still waits for first fresh detail and rejects server vN+1', async () => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    const freshDetail = deferredResponse()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      if (url.includes('/api/workflows/wf-1')) {
        return freshDetail.promise
      }
      return base(input, init)
    })

    await renderWizard('/tasks/new?kind=workflow&workflow=wf-1&workflowVersion=1', {
      seedQueries: (queryClient) => {
        queryClient.setQueryData(['workflows', 'wf-1'], WF_DETAIL)
      },
    })
    // The shared cache is display-only until this mount's forced fetch wins.
    expect(screen.queryByLabelText(/Topic/)).toBeNull()
    freshDetail.resolve(jsonResponse({ ...WF_DETAIL, version: 2 }))
    const mismatch = await screen.findByTestId('wizard-workflow-version-mismatch')
    expect(mismatch.textContent).toMatch(/v1/)
    expect(mismatch.textContent).toMatch(/v2/)

    // Deep links start on workspace. The stale cached definition never seeds
    // fields, and the fresh mismatch keeps progression blocked.
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'T1' } })
    expect(screen.queryByLabelText(/Topic/)).toBeNull()
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId('wizard-workflow-version-recover'))
    await waitFor(() => expect(screen.queryByTestId('workflow-editor-page')).toBeTruthy())
  })

  test('RFC-199 background vN+1 keeps the captured vN fields, values, kinds, and File objects visible', async () => {
    const v1 = {
      ...WF_DETAIL,
      definition: {
        inputs: [
          { key: 'removed', label: 'Removed text', kind: 'text', required: true },
          { key: 'changed', label: 'Changed text', kind: 'text' },
          {
            key: 'asset',
            label: 'Asset upload',
            kind: 'upload',
            required: true,
            targetDir: 'assets',
          },
        ],
        nodes: [],
      },
    }
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation((input, init) =>
      input.toString().includes('/api/workflows/wf-1')
        ? Promise.resolve(jsonResponse(v1))
        : base(input, init),
    )
    const rendered = await renderWizard('/tasks/new?kind=workflow&workflow=wf-1&workflowVersion=1')

    next()
    const removed = (await screen.findByLabelText(/Removed text/)) as HTMLInputElement
    const changed = screen.getByLabelText(/Changed text/) as HTMLInputElement
    fireEvent.change(screen.getByTestId('wizard-task-name'), { target: { value: 'T1' } })
    fireEvent.change(removed, { target: { value: 'keep removed value' } })
    fireEvent.change(changed, { target: { value: 'keep text kind' } })
    const file = new File(['payload'], 'artifact.txt', { type: 'text/plain' })
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    fireEvent.change(fileInput!, { target: { files: [file] } })
    expect(await screen.findByText('artifact.txt')).toBeTruthy()

    act(() => {
      rendered.qc.setQueryData(['workflows', 'wf-1'], {
        ...v1,
        version: 2,
        definition: {
          inputs: [
            {
              key: 'changed',
              label: 'Changed enum',
              kind: 'enum',
              choices: ['new-only'],
            },
            { key: 'asset', label: 'Asset text', kind: 'text' },
          ],
          nodes: [],
        },
      })
    })
    expect((await screen.findByTestId('wizard-workflow-version-mismatch')).textContent).toMatch(
      /v1.*v2|v2.*v1/s,
    )

    // No silent reseed: deleted fields, the old widget kind, typed bytes and
    // non-serializable File stay visible until the user explicitly recovers.
    expect((screen.getByLabelText(/Removed text/) as HTMLInputElement).value).toBe(
      'keep removed value',
    )
    const preservedChanged = screen.getByLabelText(/Changed text/) as HTMLInputElement
    expect(preservedChanged.tagName).toBe('INPUT')
    expect(preservedChanged.value).toBe('keep text kind')
    expect(screen.getByText('artifact.txt')).toBeTruthy()
    expect(screen.queryByLabelText(/Changed enum/)).toBeNull()
    expect(screen.queryByLabelText(/Asset text/)).toBeNull()
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
  })

  test('RFC-199 POST version mismatch is an alert and explicitly adopts a fresh workflow before retry', async () => {
    const v2 = {
      ...WF_DETAIL,
      version: 2,
      definition: {
        inputs: [
          ...WF_DETAIL.definition.inputs,
          { key: 'review', label: 'Review note', kind: 'text', required: true },
        ],
        nodes: [],
      },
    }
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    let detailVersion = 1
    const postedBodies: Record<string, unknown>[] = []
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = input.toString()
      const method = init?.method ?? 'GET'
      if (url.includes('/api/workflows/wf-1')) {
        return jsonResponse(detailVersion === 1 ? WF_DETAIL : v2)
      }
      if (url.endsWith('/api/tasks') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        postedBodies.push(body)
        if (postedBodies.length === 1) {
          detailVersion = 2
          return jsonResponse(
            {
              code: 'workflow-version-mismatch',
              message: 'workflow changed',
              details: { expectedVersion: 1, currentVersion: 2 },
            },
            409,
          )
        }
        return jsonResponse({ id: 'task-w' }, 201)
      }
      return base(input, init)
    })

    await renderWizard('/tasks/new?kind=workflow&workflow=wf-1')
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'T1' } })
    fireEvent.change(await screen.findByLabelText(/Topic/), {
      target: { value: 'hello' },
    })
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    fireEvent.click(screen.getByTestId('wizard-launch'))

    const errorSurface = await screen.findByTestId('wizard-workflow-submit-version-error')
    expect(within(errorSurface).getByRole('alert')).toBeTruthy()
    expect(errorSurface.textContent).toMatch(/没有创建任务|no task was created/)
    expect(postedBodies[0]).toMatchObject({ expectedWorkflowVersion: 1 })

    fireEvent.click(screen.getByTestId('wizard-workflow-submit-version-recover'))
    const review = (await screen.findByLabelText(/Review note/)) as HTMLInputElement
    expect((screen.getByLabelText(/Topic/) as HTMLInputElement).value).toBe('hello')
    expect(screen.queryByTestId('wizard-workflow-submit-version-error')).toBeNull()
    fireEvent.change(review, { target: { value: 'checked' } })
    next()
    fireEvent.click(screen.getByTestId('wizard-launch'))
    await waitFor(() => expect(screen.queryByTestId('task-page')).toBeTruthy())
    expect(postedBodies[1]).toMatchObject({
      expectedWorkflowVersion: 2,
      inputs: { topic: 'hello', review: 'checked' },
    })
  })

  test('W2: agent deep link lands on Step 2; scratch launch hits the agent endpoint', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?kind=agent&agentId=agent-auditor')

    // Deep link (D9): starts on the space step with the object pre-picked.
    const spaceStep = await screen.findByTestId('stepper-step-space')
    expect(spaceStep.getAttribute('aria-current')).toBe('step')

    fireEvent.click(screen.getByTestId('wizard-space-scratch'))
    expect(await screen.findByTestId('wizard-scratch-hint')).toBeTruthy()
    next()

    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'TA' } })
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true) // description required
    fireEvent.change(screen.getByTestId('wizard-description'), {
      target: { value: 'fix the flaky test' },
    })
    next()

    // Scratch + defaults: the advanced summary row must NOT render just
    // because the autoCommitPush pref defaults ON (it is remote-only).
    expect(screen.queryByTestId('wizard-summary-advanced')).toBeNull()

    fireEvent.click(await screen.findByTestId('wizard-launch'))
    await waitFor(() => expect(screen.queryByTestId('task-page')).toBeTruthy())
    const post = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/api/agents/agent-auditor/tasks'),
    )!
    // 单 agent 全新启动默认「不允许反问」（用户 2026-07-14, tasks.new.tsx allowClarify=false）：
    // the fresh clarify switch is OFF, so buildAgentStartBody stamps allowClarify:false on the
    // wire (the switch was never touched here). Locks the flipped default at the wire level.
    expect(post.body).toEqual({
      name: 'TA',
      description: 'fix the flaky test',
      scratch: true,
      allowClarify: false,
      expectedAgentId: 'agent-auditor',
    })
  })

  // RFC-175 (impl-gate F1-followup-2): a relaunch (?relaunchFrom=) reconstructs
  // the full launch params from the SOURCE TASK's persisted columns and can
  // re-fire. The submit gate opens only after the seed effect applies
  // (relaunchApplied) — so a successful launch here proves the seed reached the
  // wire, not the empty default form.
  test('W13: relaunch (?relaunchFrom) reconstructs the source task and re-launches with the seeded body', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?relaunchFrom=relaunch-task')

    // Seed lands the wizard on Step 1 with agent + scratch + description
    // pre-filled; Next only enables once the object seeds in (relaunchApplied).
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next() // mode → space (scratch seeded)
    next() // space → content (name + description seeded)
    next() // content → confirm
    fireEvent.click(await screen.findByTestId('wizard-launch'))
    await waitFor(() => expect(screen.queryByTestId('task-page')).toBeTruthy())

    const post = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/api/agents/agent-auditor/tasks'),
    )!
    // Reconstructed from the task: name + description + scratch, and allowClarify
    // false (the agent-single snapshot proves clarify was off). The frozen
    // sourceAgentId selects the exact resource; no name lookup participates.
    // Keep the source identity even on a scratch relaunch. It is distinct from copying a workspace.
    expect(post.body).toEqual({
      name: 'prior audit',
      relaunchFromTaskId: 'relaunch-task',
      description: 'audit the auth module',
      scratch: true,
      allowClarify: false,
      expectedAgentId: 'agent-auditor',
    })
  })

  test('RFC-223 PR-7: a historical name-only agent relaunch fails closed until an id is picked', async () => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = input.toString()
      if (url.includes('/api/tasks/legacy-relaunch/members')) return jsonResponse(RELAUNCH_MEMBERS)
      if (url.includes('/api/tasks/legacy-relaunch')) {
        return jsonResponse({
          ...RELAUNCH_TASK,
          id: 'legacy-relaunch',
          sourceAgentId: null,
          sourceAgentName: 'auditor',
        })
      }
      return base(input, init)
    })

    await renderWizard('/tasks/new?relaunchFrom=legacy-relaunch')
    expect(await screen.findByTestId('wizard-seed-degraded')).toBeTruthy()
    // The current same-named row is NOT adopted. An explicit canonical-id pick
    // is required before the wizard can leave Step 1.
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(await screen.findByTestId('wizard-object-agent'))
    fireEvent.mouseDown(await screen.findByRole('option', { name: /auditor/ }))
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
  })

  test('W3: workgroup arm — not-ready group disabled; goal launch hits the group endpoint', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new')

    fireEvent.click(screen.getByTestId('wizard-kind-workgroup'))
    fireEvent.click(await screen.findByTestId('wizard-object-workgroup'))
    const listbox = await screen.findByRole('listbox')
    const hollow = within(listbox).getByRole('option', { name: /hollow/ })
    expect(hollow.getAttribute('aria-disabled')).toBe('true')
    // RFC-187 TRAP-1 (Codex P2): leader-only roster stays SELECTABLE but the
    // option carries the advisory copy — the wizard shares the same readiness
    // oracle as the detail-page banner.
    const solo = within(listbox).getByRole('option', { name: /solo/ })
    expect(solo.getAttribute('aria-disabled')).not.toBe('true')
    expect(solo.textContent).toContain('Roster is leader-only')
    fireEvent.mouseDown(within(listbox).getByRole('option', { name: /core/ }))
    next()

    fireEvent.click(await screen.findByTestId('wizard-space-remote'))
    await chooseManualRepoUrl()
    fireEvent.change(await screen.findByTestId('repo-source-url-0'), {
      target: { value: 'https://github.com/o/r.git' },
    })
    next()

    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'TG' } })
    fireEvent.change(screen.getByTestId('wizard-goal'), { target: { value: 'ship the feature' } })
    next()

    fireEvent.click(await screen.findByTestId('wizard-launch'))
    await waitFor(() => expect(screen.queryByTestId('task-page')).toBeTruthy())
    const post = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/api/workgroups/workgroup-core/tasks'),
    )!
    expect(post.body).toEqual({
      name: 'TG',
      goal: 'ship the feature',
      repoUrl: 'https://github.com/o/r.git',
      autoCommitPush: true,
      expectedWorkgroupId: 'workgroup-core',
      expectedWorkgroupVersion: 4,
    })
  })

  test('W6: ?schedule=1 makes save-as-scheduled primary and stamps the agent envelope', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?schedule=1&kind=agent&agentId=agent-auditor')

    // Deep link lands on Step 2 — pick scratch and move on.
    fireEvent.click(await screen.findByTestId('wizard-space-scratch'))
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'TS' } })
    fireEvent.change(screen.getByTestId('wizard-description'), { target: { value: 'poll it' } })
    next()

    // Primary (btn--primary) is save-as-scheduled; launch is secondary.
    const saveBtn = await screen.findByTestId('wizard-save-scheduled')
    expect(saveBtn.className).toContain('btn--primary')
    expect(screen.getByTestId('wizard-launch').className).not.toContain('btn--primary')

    fireEvent.click(saveBtn)
    fireEvent.change(await screen.findByTestId('schedule-name'), { target: { value: 'poller' } })
    fireEvent.click(screen.getByTestId('schedule-save'))

    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/scheduled-tasks'))
      expect(post).toBeTruthy()
      expect(post!.body).toMatchObject({
        name: 'poller',
        launchKind: 'agent',
        launchPayload: {
          agentId: 'agent-auditor',
          name: 'TS',
          description: 'poll it',
          scratch: true,
        },
        enabled: true,
      })
    })
  })

  test('RFC-199 T6.6: scheduled workflow creation explains latest-at-run and persists no version guard', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?schedule=1&kind=workflow&workflow=wf-1&workflowVersion=1')

    expect((await screen.findByTestId('wizard-scheduled-workflow-policy')).textContent).toMatch(
      /计划执行时使用最新工作流|Scheduled runs use the latest workflow/,
    )

    // Editor deep links land on workspace; scratch is already selected.
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), {
      target: { value: 'scheduled workflow run' },
    })
    fireEvent.change(await screen.findByLabelText(/Topic/), {
      target: { value: 'scheduled topic' },
    })
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()

    fireEvent.click(await screen.findByTestId('wizard-save-scheduled'))
    expect((await screen.findByTestId('schedule-dialog-workflow-policy')).textContent).toMatch(
      /计划执行时使用最新工作流|Scheduled runs use the latest workflow/,
    )
    fireEvent.change(screen.getByTestId('schedule-name'), {
      target: { value: 'nightly workflow' },
    })
    fireEvent.click(screen.getByTestId('schedule-save'))

    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/scheduled-tasks'))
      expect(post).toBeTruthy()
      const launchPayload = (post!.body as { launchPayload: Record<string, unknown> }).launchPayload
      expect(launchPayload).toEqual({
        workflowId: 'wf-1',
        name: 'scheduled workflow run',
        inputs: { topic: 'scheduled topic' },
        scratch: true,
      })
      expect('expectedWorkflowVersion' in launchPayload).toBe(false)
    })
  })

  test('W7: ?editScheduled seeds a kind-locked wizard and PUTs the rebuilt payload', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?editScheduled=sched-a')

    // Seeds land: kind locked to agent, fields pre-filled, all steps reachable.
    expect(await screen.findByText(/编辑定时任务配置|Edit schedule config/)).toBeTruthy()
    // Seeding lands on Step 2 — go back to Step 1 to check the lock.
    fireEvent.click(await screen.findByTestId('stepper-step-mode'))
    const kindSeg = await screen.findByTestId('wizard-kind-agent')
    await waitFor(() => expect(kindSeg.getAttribute('aria-checked')).toBe('true'))
    expect((kindSeg as HTMLButtonElement).disabled).toBe(true)
    // Codex P1: only the KIND locks — the object selector stays usable so a
    // degraded seed can be repaired / repointed within the same kind.
    expect((screen.getByTestId('wizard-object-agent') as HTMLButtonElement).disabled).toBe(false)

    // Jump straight to confirm (fully seeded → reachable) and save.
    fireEvent.click(screen.getByTestId('stepper-step-confirm'))
    const save = await screen.findByTestId('wizard-save-config')
    fireEvent.click(save)

    await waitFor(() => {
      const put = calls.find(
        (c) => c.method === 'PUT' && c.url.endsWith('/api/scheduled-tasks/sched-a'),
      )
      expect(put).toBeTruthy()
      expect((put!.body as { launchPayload: unknown }).launchPayload).toEqual({
        agentId: 'agent-auditor',
        name: 'nightly',
        description: 'audit the repo',
        allowClarify: false,
        scratch: true,
        maxDurationMs: 123456,
      })
    })
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/tasks'))).toBe(false)
    await waitFor(() => expect(screen.queryByTestId('scheduled-detail-page')).toBeTruthy())
  })

  test('RFC-199 T6.6: workflow schedule editing keeps latest-at-run visible and removes a stale guard', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?editScheduled=sched-wf')

    expect((await screen.findByTestId('wizard-scheduled-workflow-policy')).textContent).toMatch(
      /计划执行时使用最新工作流|Scheduled runs use the latest workflow/,
    )
    fireEvent.click(await screen.findByTestId('stepper-step-confirm'))
    const save = await screen.findByTestId('wizard-save-config')
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(save)

    await waitFor(() => {
      const put = calls.find(
        (c) => c.method === 'PUT' && c.url.endsWith('/api/scheduled-tasks/sched-wf'),
      )
      expect(put).toBeTruthy()
      const launchPayload = (put!.body as { launchPayload: Record<string, unknown> }).launchPayload
      expect(launchPayload).toEqual({
        workflowId: 'wf-1',
        name: 'nightly workflow run',
        inputs: { topic: 'scheduled topic' },
        scratch: true,
      })
      expect('expectedWorkflowVersion' in launchPayload).toBe(false)
    })
  })

  test('W8: builtin agents are filtered out of the object picker', async () => {
    installFetch()
    await renderWizard('/tasks/new?kind=agent')

    // kind param without an object → still Step 1, agent pre-selected.
    expect((await screen.findByTestId('wizard-kind-agent')).getAttribute('aria-checked')).toBe(
      'true',
    )
    fireEvent.click(await screen.findByTestId('wizard-object-agent'))
    const listbox = await screen.findByRole('listbox')
    expect(within(listbox).queryByText('__sys_reviewer__')).toBeNull()
    const auditor = within(listbox).getByRole('option', { name: /auditor/ })
    expect(auditor.textContent).toContain('owner-agent')
  })

  test('W11: invalid numeric limits gate the content step (Codex P2)', async () => {
    installFetch()
    await renderWizard('/tasks/new?kind=agent&agentId=agent-auditor')
    fireEvent.click(await screen.findByTestId('wizard-space-scratch'))
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'T' } })
    fireEvent.change(screen.getByTestId('wizard-description'), { target: { value: 'd' } })
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.change(screen.getByTestId('wizard-max-tokens'), { target: { value: '2.5' } })
    expect(screen.getByTestId('wizard-limits-error')).toBeTruthy()
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId('wizard-max-tokens'), { target: { value: '2000' } })
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.change(screen.getByTestId('wizard-max-tokens'), {
      target: { value: String(Number.MAX_SAFE_INTEGER + 1) },
    })
    expect(screen.getByTestId('wizard-limits-error')).toBeTruthy()
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId('wizard-max-tokens'), { target: { value: '2000' } })
    fireEvent.change(screen.getByTestId('wizard-max-duration'), { target: { value: '0.000001' } })
    expect(screen.getByTestId('wizard-limits-error')).toBeTruthy()
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
  })

  test('W12: defaults — agent kind pre-selected, scratch space, clarify switch outside the advanced fold (用户 2026-07-11)', async () => {
    installFetch()
    await renderWizard('/tasks/new')

    // Agent is the default kind and the first option.
    const agentSeg = await screen.findByTestId('wizard-kind-agent')
    expect(agentSeg.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(await screen.findByTestId('wizard-object-agent'))
    fireEvent.mouseDown(await screen.findByRole('option', { name: /auditor/ }))
    next()

    // Scratch is the default space.
    expect(await screen.findByTestId('wizard-scratch-hint')).toBeTruthy()
    next()

    // The clarify switch renders in the main content block, NOT inside the
    // advanced <details> fold.
    const clarify = await screen.findByText(/允许反问|Allow follow-up questions/)
    expect(clarify.closest('details')).toBeNull()

    // 单 agent 全新启动默认「不允许反问」（用户 2026-07-14）——开关默认未勾选，用户可按需打开。
    const clarifySwitch = screen.getByRole('checkbox', {
      name: /允许反问|Allow follow-up questions/,
    })
    expect((clarifySwitch as HTMLInputElement).checked).toBe(false)
  })

  // 单 agent 反问默认关（用户 2026-07-14）后，确认页「高级」摘要改为「偏离默认才提示」：
  // 默认关 → 不显示（W2 断言 scratch+默认无高级行）；用户「打开」反问才显示「Follow-up
  // questions on」。同时验证 ON ⇒ buildAgentStartBody 省略 allowClarify（omit-on-true 契约，
  // 后端 default(true) 承接），与 W2 的 OFF ⇒ 显式 false 互为镜像。
  test('W14: opting INTO clarify surfaces in the confirm summary + omits allowClarify on the wire', async () => {
    const calls = installFetch()
    await renderWizard('/tasks/new?kind=agent&agentId=agent-auditor')

    fireEvent.click(await screen.findByTestId('wizard-space-scratch'))
    next()

    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'TC' } })
    fireEvent.change(screen.getByTestId('wizard-description'), { target: { value: 'ask me' } })
    // Turn the (now-off-by-default) clarify switch ON.
    const clarifySwitch = screen.getByRole('checkbox', {
      name: /允许反问|Allow follow-up questions/,
    })
    fireEvent.click(clarifySwitch)
    expect((clarifySwitch as HTMLInputElement).checked).toBe(true)
    next()

    // The advanced summary row now renders BECAUSE clarify was opted into.
    const advanced = await screen.findByTestId('wizard-summary-advanced')
    expect(advanced.textContent).toMatch(/反问已开启|Follow-up questions on/)

    fireEvent.click(await screen.findByTestId('wizard-launch'))
    await waitFor(() => expect(screen.queryByTestId('task-page')).toBeTruthy())
    const post = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/api/agents/agent-auditor/tasks'),
    )!
    // ON ⇒ omitted (RFC-175 wire anchor: absent ⟺ true; backend default(true) applies).
    expect(post.body).toEqual({
      name: 'TC',
      description: 'ask me',
      scratch: true,
      expectedAgentId: 'agent-auditor',
    })
    expect('allowClarify' in (post.body as object)).toBe(false)
  })

  test('W10: a 422 workgroup-not-ready launch renders the friendly reason copy', async () => {
    const calls = installFetch()
    // Override just the workgroup launch POST with a 422 (migrated from the
    // retired /workgroups/launch page test — same copy contract).
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = input.toString()
      if (
        url.includes('/api/workgroups/workgroup-core/tasks') &&
        (init?.method ?? 'GET') === 'POST'
      ) {
        calls.push({ url, method: 'POST', body: JSON.parse(String(init?.body)) })
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'workgroup-not-ready',
            message: 'workgroup is not launch-ready',
            details: { reasons: ['leader-missing'] },
          }),
          { status: 422, headers: { 'content-type': 'application/json' } },
        )
      }
      return base(input, init)
    })
    await renderWizard('/tasks/new?kind=workgroup&workgroupId=workgroup-core')

    fireEvent.click(await screen.findByTestId('wizard-space-scratch'))
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'TG' } })
    fireEvent.change(screen.getByTestId('wizard-goal'), { target: { value: 'g' } })
    next()
    fireEvent.click(await screen.findByTestId('wizard-launch'))

    const errorEl = await screen.findByTestId('wizard-submit-error')
    // Friendly localized copy, not the raw code.
    expect(errorEl.textContent).not.toContain('workgroup-not-ready')
    expect(errorEl.textContent?.length ?? 0).toBeGreaterThan(0)
  })

  // RFC-203 PR-2 实现门 P1：workflow 启动被 422 workflow-invalid 驳回时，
  // details.issues（节点/边定位）必须经富横幅渲染出来——此前 footer 的
  // describeApiError 字符串壳把 issues 整个丢掉，词条精确化后只剩一句
  // 「工作流内容不合法」，用户无从定位要修哪个节点。任务创建界面只应
  // 展示真正阻断启动的 error；warning 仍留在工作流编辑器里，避免把提示
  // 数量误呈现成“还有很多问题无法创建”。
  test('workflow launch 422 workflow-invalid renders blocking issues without warning advisories', async () => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = input.toString()
      if (url.includes('/api/tasks') && (init?.method ?? 'GET') === 'POST') {
        return jsonResponse(
          {
            ok: false,
            code: 'workflow-invalid',
            message:
              "workflow 'wf-1' failed static validation (1 error); fix issues before starting a task",
            details: {
              issues: [
                {
                  code: 'input-orphan-declared',
                  message:
                    "workflow.inputs[] declares key 'unused' but no input node references it",
                  severity: 'warning',
                },
                {
                  code: 'wrapper-loop-max-iterations',
                  message: "wrapper-loop 'nd-loop' missing maxIterations (integer >= 1)",
                },
              ],
            },
          },
          422,
        )
      }
      return base(input, init)
    })
    await renderWizard('/tasks/new?kind=workflow&workflow=wf-1')
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), { target: { value: 'T1' } })
    fireEvent.change(await screen.findByLabelText(/Topic/), {
      target: { value: 'hello' },
    })
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    fireEvent.click(screen.getByTestId('wizard-launch'))

    const errorEl = await screen.findByTestId('wizard-submit-error')
    expect(within(errorEl).getByRole('alert')).toBeTruthy()
    // 精确 L1 标题（zh/en 任一 locale 下都必须是本地化句子，不是裸 code）
    expect(errorEl.textContent).toMatch(/工作流内容不合法|Invalid workflow payload/)
    // 校验 issue 本地化行 + 定位原文进可展开折叠块（不是 hover title）
    expect(errorEl.textContent).toMatch(/循环包装器缺少最大迭代次数|missing maxIterations/)
    expect(within(errorEl).getByText(/wrapper-loop 'nd-loop' missing maxIterations/)).toBeTruthy()
    expect(errorEl.textContent).not.toMatch(
      /工作流声明的输入没有任何输入节点引用|referenced by no input node|unused/,
    )
  })

  test('RFC-198: editScheduled initial loading/error retries into a seeded wizard', async () => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    let resolveInitial: ((response: Response) => void) | undefined
    let scheduleAttempts = 0
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      const method = init?.method ?? 'GET'
      if (url.includes('/api/scheduled-tasks/sched-a') && method === 'GET') {
        scheduleAttempts += 1
        if (scheduleAttempts === 1) {
          return new Promise<Response>((resolve) => {
            resolveInitial = resolve
          })
        }
      }
      return base(input, init)
    })

    await renderWizard('/tasks/new?editScheduled=sched-a', { waitForWizard: false })
    expect(await screen.findByTestId('loading-state')).toBeTruthy()
    expect(screen.queryByTestId('task-wizard')).toBeNull()

    await act(async () => {
      resolveInitial?.(jsonResponse({ message: 'schedule unavailable' }, 503))
    })
    const alert = await screen.findByRole('alert')
    expect(screen.queryByTestId('task-wizard')).toBeNull()
    fireEvent.click(within(alert).getByRole('button', { name: /重试|Retry/i }))

    expect(await screen.findByTestId('task-wizard')).toBeTruthy()
    fireEvent.click(await screen.findByTestId('stepper-step-content'))
    expect(((await screen.findByTestId('wizard-task-name')) as HTMLInputElement).value).toBe(
      'nightly',
    )
  })

  test('RFC-198: editScheduled stale refetch failure preserves the edited draft and retries inline', async () => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    let scheduleShouldFail = false
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      const method = init?.method ?? 'GET'
      if (scheduleShouldFail && url.includes('/api/scheduled-tasks/sched-a') && method === 'GET')
        return Promise.resolve(jsonResponse({ message: 'stale schedule refresh failed' }, 503))
      return base(input, init)
    })

    const { qc } = await renderWizard('/tasks/new?editScheduled=sched-a')
    fireEvent.click(await screen.findByTestId('stepper-step-content'))
    const name = (await screen.findByTestId('wizard-task-name')) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'keep my local edit' } })

    scheduleShouldFail = true
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['scheduled-tasks', 'detail', 'sched-a'] })
    })
    const staleError = await screen.findByTestId('wizard-schedule-stale-error')
    expect(screen.getByTestId('task-wizard')).toBeTruthy()
    expect((screen.getByTestId('wizard-task-name') as HTMLInputElement).value).toBe(
      'keep my local edit',
    )

    scheduleShouldFail = false
    fireEvent.click(within(staleError).getByRole('button', { name: /重试|Retry/i }))
    await waitFor(() => expect(screen.queryByTestId('wizard-schedule-stale-error')).toBeNull())
    expect((screen.getByTestId('wizard-task-name') as HTMLInputElement).value).toBe(
      'keep my local edit',
    )
  })

  test.each([
    {
      label: 'source task',
      matches: (url: string) =>
        url.includes('/api/tasks/relaunch-task') && !url.includes('/members'),
    },
    {
      label: 'source members',
      matches: (url: string) => url.includes('/api/tasks/relaunch-task/members'),
    },
  ])('RFC-198: relaunch $label error retries and resumes seeding', async ({ matches }) => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    let shouldFail = true
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      if (shouldFail && (init?.method ?? 'GET') === 'GET' && matches(url)) {
        shouldFail = false
        return Promise.resolve(jsonResponse({ message: 'relaunch source unavailable' }, 503))
      }
      return base(input, init)
    })

    await renderWizard('/tasks/new?relaunchFrom=relaunch-task')
    const relaunchError = await screen.findByTestId('wizard-relaunch-error')
    expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(relaunchError).getByRole('button', { name: /重试|Retry/i }))

    await waitFor(() => {
      expect(screen.queryByTestId('wizard-relaunch-error')).toBeNull()
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false)
    })
    next()
    next()
    expect(((await screen.findByTestId('wizard-task-name')) as HTMLInputElement).value).toBe(
      'prior audit',
    )
    expect((screen.getByTestId('wizard-description') as HTMLTextAreaElement).value).toBe(
      'audit the auth module',
    )
  })

  test.each([
    {
      kind: 'workflow',
      endpoint: '/api/workflows',
      queryKey: ['workflows'],
      selectorTestId: 'wizard-object-workflow',
    },
    {
      kind: 'agent',
      endpoint: '/api/agents',
      queryKey: ['agents'],
      selectorTestId: 'wizard-object-agent',
    },
    {
      kind: 'workgroup',
      endpoint: '/api/workgroups',
      queryKey: ['workgroups'],
      selectorTestId: 'wizard-object-workgroup',
    },
  ] as const)(
    'RFC-198: $kind inventory distinguishes loading/error/empty and preserves stale rows',
    async ({ kind, endpoint, queryKey, selectorTestId }) => {
      installFetch()
      const base = vi.mocked(globalThis.fetch).getMockImplementation()!
      let mode: 'pending' | 'error' | 'success' = 'pending'
      let resolveInitial: ((response: Response) => void) | undefined
      vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
        const url = input.toString()
        const method = init?.method ?? 'GET'
        if (method === 'GET' && new URL(url).pathname === endpoint) {
          if (mode === 'pending') {
            return new Promise<Response>((resolve) => {
              resolveInitial = resolve
            })
          }
          if (mode === 'error')
            return Promise.resolve(jsonResponse({ message: `${kind} inventory unavailable` }, 503))
        }
        return base(input, init)
      })

      const { qc } = await renderWizard(`/tasks/new?kind=${kind}`)
      expect(await screen.findByTestId('wizard-object-loading')).toBeTruthy()
      expect(screen.queryByTestId('wizard-object-empty')).toBeNull()

      mode = 'error'
      await act(async () => {
        resolveInitial?.(jsonResponse({ message: `${kind} inventory unavailable` }, 503))
      })
      let inventoryError = await screen.findByTestId('wizard-object-load-error')
      expect(screen.queryByTestId('wizard-object-empty')).toBeNull()

      mode = 'success'
      fireEvent.click(within(inventoryError).getByRole('button', { name: /重试|Retry/i }))
      expect(await screen.findByTestId(selectorTestId)).toBeTruthy()
      await waitFor(() => expect(screen.queryByTestId('wizard-object-load-error')).toBeNull())

      mode = 'error'
      await act(async () => {
        await qc.invalidateQueries({ queryKey: [...queryKey] })
      })
      inventoryError = await screen.findByTestId('wizard-object-load-error')
      expect(screen.getByTestId(selectorTestId)).toBeTruthy()
      expect(screen.queryByTestId('wizard-object-empty')).toBeNull()

      mode = 'success'
      fireEvent.click(within(inventoryError).getByRole('button', { name: /重试|Retry/i }))
      await waitFor(() => expect(screen.queryByTestId('wizard-object-load-error')).toBeNull())
      expect(screen.getByTestId(selectorTestId)).toBeTruthy()
    },
  )

  test('RFC-250: material controls stay locked until the authoritative seed becomes the baseline', async () => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    const inventory = deferredResponse()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      if (new URL(url).pathname === '/api/agents' && (init?.method ?? 'GET') === 'GET') {
        return inventory.promise
      }
      return base(input, init)
    })

    await renderWizard(AGENT_NEW_URL)
    expect(materialFieldset().disabled).toBe(true)
    expect(materialFieldset().contains(screen.getByTestId('stepper-next'))).toBe(true)

    await act(async () => {
      inventory.resolve(jsonResponse(AGENTS))
      await inventory.promise
    })
    await waitFor(() => expect(materialFieldset().disabled).toBe(false))

    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), {
      target: { value: 'First post-seed edit' },
    })
    await waitFor(() => {
      const draft = readAgentNewDraft()
      expect((draft?.values as { taskName?: string } | undefined)?.taskName).toBe(
        'First post-seed edit',
      )
    })
  })

  test('RFC-250: an unreadable recovery slot stays locked and retries the read before any edit', async () => {
    installFetch()
    const storage = window.sessionStorage
    let readable = false
    stubDelegatingSessionStorage({
      getItem: (key) => {
        if (key === AGENT_NEW_DRAFT_KEY && !readable) {
          throw new DOMException('storage blocked', 'SecurityError')
        }
        return storage.getItem(key)
      },
    })

    await renderWizard(AGENT_NEW_URL)
    expect(await screen.findByTestId('wizard-draft-read-error')).toBeTruthy()
    expect(materialFieldset().disabled).toBe(true)
    expect(materialFieldset().contains(screen.getByTestId('stepper-next'))).toBe(true)

    readable = true
    fireEvent.click(
      within(screen.getByTestId('wizard-draft-read-error')).getByRole('button', {
        name: /recovery state|恢复状态/i,
      }),
    )
    await waitFor(() => expect(screen.queryByTestId('wizard-draft-read-error')).toBeNull())
    expect(materialFieldset().disabled).toBe(false)
  })

  test('RFC-250: a generic workflow draft fences vN inputs and requires explicit adoption of vN+1', async () => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    let workflowVersion = 1
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      if (new URL(url).pathname === '/api/workflows/wf-1') {
        return Promise.resolve(
          jsonResponse({
            ...WF_DETAIL,
            version: workflowVersion,
            definition: {
              ...WF_DETAIL.definition,
              inputs: [
                {
                  ...WF_DETAIL.definition.inputs[0],
                  sensitive: false,
                },
              ],
            },
          }),
        )
      }
      return base(input, init)
    })

    await renderWizard('/tasks/new')
    fireEvent.click(await screen.findByTestId('wizard-kind-workflow'))
    fireEvent.click(await screen.findByTestId('wizard-object-workflow'))
    fireEvent.mouseDown(
      within(await screen.findByRole('listbox')).getByRole('option', { name: /My WF/ }),
    )
    await waitFor(() =>
      expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
    )
    next()
    await screen.findByTestId('wizard-scratch-hint')
    next()
    fireEvent.change(await screen.findByTestId('wizard-task-name'), {
      target: { value: 'Version-fenced run' },
    })
    fireEvent.change(await screen.findByLabelText(/Topic/), {
      target: { value: 'Keep this input' },
    })
    await waitFor(() => {
      const raw = window.sessionStorage.getItem(GENERIC_NEW_DRAFT_KEY)
      expect(raw).not.toBeNull()
      const saved = JSON.parse(raw ?? '{}') as {
        values?: { selectedWorkflowVersion?: number }
      }
      expect(saved.values?.selectedWorkflowVersion).toBe(1)
    })

    cleanup()
    workflowVersion = 2
    await renderWizard('/tasks/new')
    expect(await screen.findByTestId('wizard-draft-recovery')).toBeTruthy()
    fireEvent.click(screen.getByTestId('wizard-draft-restore'))

    expect(await screen.findByTestId('wizard-workflow-version-mismatch')).toBeTruthy()
    expect(materialFieldset().disabled).toBe(true)
    expect(((await screen.findByTestId('wizard-task-name')) as HTMLInputElement).value).toBe(
      'Version-fenced run',
    )

    fireEvent.click(screen.getByTestId('wizard-workflow-version-recover'))
    await waitFor(() => expect(materialFieldset().disabled).toBe(false))
    expect((screen.getByTestId('wizard-task-name') as HTMLInputElement).value).toBe(
      'Version-fenced run',
    )
    expect((screen.getByLabelText(/Topic/) as HTMLInputElement).value).toBe('Keep this input')
  })

  test('RFC-250: a same actor/flow/source draft is offered and restored without losing material values', async () => {
    installFetch()
    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('Recovered audit', 'Inspect the recovery boundary')
    expect(readAgentNewDraft()?.baselineFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/)

    cleanup()
    await renderWizard(AGENT_NEW_URL)

    const recoveryDialog = await screen.findByTestId('wizard-draft-recovery')
    expect(recoveryDialog).toBeTruthy()
    expect(
      within(recoveryDialog).getByText('Continue filling out your previous task?'),
    ).toBeTruthy()
    expect(
      within(recoveryDialog).getByText(/You entered task details here but did not create the task/),
    ).toBeTruthy()
    expect(within(recoveryDialog).getByText('Recovered audit')).toBeTruthy()
    expect(
      within(recoveryDialog).getByRole('button', { name: 'Continue filling out' }),
    ).toBeTruthy()
    expect(within(recoveryDialog).getByRole('button', { name: 'Start over' })).toBeTruthy()
    expect(materialFieldset().disabled).toBe(true)
    fireEvent.click(screen.getByTestId('wizard-draft-restore'))

    await waitFor(() => expect(screen.queryByTestId('wizard-draft-recovery')).toBeNull())
    expect(((await screen.findByTestId('wizard-task-name')) as HTMLInputElement).value).toBe(
      'Recovered audit',
    )
    expect((screen.getByTestId('wizard-description') as HTMLTextAreaElement).value).toBe(
      'Inspect the recovery boundary',
    )
    expect(materialFieldset().disabled).toBe(false)
  })

  test('RFC-250: deep-link resource, revision, and schedule identities never cross-restore material values', async () => {
    installFetch()
    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('Agent A only', 'Do not leak this prompt')
    await waitFor(() =>
      expect((readAgentNewDraft()?.values as { taskName?: string } | undefined)?.taskName).toBe(
        'Agent A only',
      ),
    )
    const sourceARaw = window.sessionStorage.getItem(AGENT_NEW_DRAFT_KEY)
    expect(sourceARaw).not.toBeNull()

    const distinctSources = [
      {
        label: 'another agent',
        url: '/tasks/new?kind=agent&agentId=agent-builder',
        contentTestId: 'wizard-description',
      },
      {
        label: 'the same agent in schedule mode',
        url: '/tasks/new?schedule=1&kind=agent&agentId=agent-auditor',
        contentTestId: 'wizard-description',
      },
      {
        label: 'an exact workflow revision',
        url: '/tasks/new?kind=workflow&workflow=wf-1&workflowVersion=1',
        contentTestId: 'wizard-task-name',
      },
      {
        label: 'an exact workgroup revision',
        url: '/tasks/new?kind=workgroup&workgroupId=workgroup-core&workgroupVersion=4',
        contentTestId: 'wizard-goal',
      },
    ]

    for (const source of distinctSources) {
      cleanup()
      await renderWizard(source.url)
      await waitFor(() =>
        expect((screen.getByTestId('stepper-next') as HTMLButtonElement).disabled).toBe(false),
      )
      expect(screen.queryByTestId('wizard-draft-recovery'), source.label).toBeNull()
      await waitFor(() => expect(materialFieldset().disabled, source.label).toBe(false))
      expect(materialFieldset().disabled, source.label).toBe(false)
      next()
      await screen.findByTestId(source.contentTestId)
      expect((screen.getByTestId('wizard-task-name') as HTMLInputElement).value, source.label).toBe(
        '',
      )
      const sourceAdvancedSummary = screen.getByTestId('wizard-advanced').querySelector('summary')
      if (!(sourceAdvancedSummary instanceof HTMLElement)) {
        throw new Error(`advanced summary not found for ${source.label}`)
      }
      fireEvent.click(sourceAdvancedSummary)
      expect(screen.queryByTestId('wizard-git-user-name'), source.label).toBeNull()
      expect(window.sessionStorage.getItem(AGENT_NEW_DRAFT_KEY), source.label).toBe(sourceARaw)
    }
  })

  test('RFC-250: discarding a same actor/flow/source recovery synchronously clears it and keeps the clean seed', async () => {
    installFetch()
    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('Discard me', 'This should not return')

    cleanup()
    await renderWizard(AGENT_NEW_URL)
    expect(await screen.findByTestId('wizard-draft-recovery')).toBeTruthy()

    fireEvent.click(screen.getByTestId('wizard-draft-discard'))
    expect(window.sessionStorage.getItem(AGENT_NEW_DRAFT_KEY)).toBeNull()
    await waitFor(() => expect(screen.queryByTestId('wizard-draft-recovery')).toBeNull())
    expect(materialFieldset().disabled).toBe(false)
    expect(await screen.findByTestId('wizard-scratch-hint')).toBeTruthy()

    next()
    expect(((await screen.findByTestId('wizard-task-name')) as HTMLInputElement).value).toBe('')
    expect((screen.getByTestId('wizard-description') as HTMLTextAreaElement).value).toBe('')
  })

  test('RFC-250: pending submission freezes every material control', async () => {
    const calls = installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    const pending = deferredResponse()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      const method = init?.method ?? 'GET'
      if (url.includes('/api/agents/agent-auditor/tasks') && method === 'POST') {
        calls.push({ url, method, body: JSON.parse(String(init?.body)) })
        return pending.promise
      }
      return base(input, init)
    })

    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('Pending audit', 'Hold the submitted snapshot', true)
    fireEvent.click(screen.getByTestId('wizard-launch'))

    await waitFor(() =>
      expect(
        calls.filter(
          (call) => call.method === 'POST' && call.url.includes('/api/agents/agent-auditor/tasks'),
        ),
      ).toHaveLength(1),
    )
    await waitFor(() => expect(materialFieldset().disabled).toBe(true))
    const fieldset = materialFieldset()
    expect(fieldset.getAttribute('aria-busy')).toBe('true')
    // A disabled fieldset disables every descendant form control except those
    // in its first legend. Lock the structural contract too, so a future
    // material control cannot accidentally move outside the freeze boundary.
    expect(fieldset.querySelector('legend')).toBeNull()
    const wizardControls = Array.from(
      screen
        .getByTestId('task-wizard')
        .querySelectorAll<
          HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
        >('button, input, select, textarea'),
    )
    expect(wizardControls.length).toBeGreaterThan(0)
    expect(wizardControls.every((control) => fieldset.contains(control))).toBe(true)
    expect((screen.getByTestId('wizard-launch') as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      pending.resolve(jsonResponse({ id: 'task-a' }, 201))
      await pending.promise
    })
    expect(await screen.findByTestId('task-page')).toBeTruthy()
  })

  test('RFC-250: reconciliation marker storage failure blocks the non-idempotent request', async () => {
    const calls = installFetch()
    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('Do not duplicate', 'The marker must land before POST', true)

    const storage = window.sessionStorage
    stubDelegatingSessionStorage({
      setItem: (key, value) => {
        const parsed = JSON.parse(value) as { reconciliation?: unknown }
        if (key === AGENT_NEW_DRAFT_KEY && parsed.reconciliation !== undefined) {
          throw new DOMException('quota', 'QuotaExceededError')
        }
        storage.setItem(key, value)
      },
    })

    fireEvent.click(screen.getByTestId('wizard-launch'))

    expect(await screen.findByTestId('wizard-draft-write-error')).toBeTruthy()
    expect(
      calls.filter(
        (call) => call.method === 'POST' && call.url.includes('/api/agents/agent-auditor/tasks'),
      ),
    ).toHaveLength(0)
    expect(materialFieldset().disabled).toBe(false)
    expect((screen.getByTestId('wizard-launch') as HTMLButtonElement).disabled).toBe(false)
    expect(readAgentNewDraft()?.reconciliation).toBeUndefined()
  })

  test('RFC-250: scheduled create writes its marker first and freezes both wizard and dialog until success', async () => {
    const calls = installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    const pending = deferredResponse()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/scheduled-tasks') && method === 'POST') {
        calls.push({ url, method, body: JSON.parse(String(init?.body)) })
        return pending.promise
      }
      return base(input, init)
    })

    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('Pending schedule', 'Freeze every submitted value', true)
    fireEvent.click(screen.getByTestId('wizard-save-scheduled'))
    fireEvent.change(await screen.findByTestId('schedule-name'), {
      target: { value: 'pending nightly' },
    })
    fireEvent.click(screen.getByTestId('schedule-save'))

    await waitFor(() =>
      expect(
        calls.filter((call) => call.method === 'POST' && call.url.endsWith('/api/scheduled-tasks')),
      ).toHaveLength(1),
    )
    expect(readAgentNewDraft()?.reconciliation).toEqual(
      expect.objectContaining({
        operation: 'create-scheduled-task',
        taskName: 'Pending schedule',
      }),
    )
    expect(materialFieldset().disabled).toBe(true)

    const dialog = screen.getByTestId('schedule-dialog')
    const dialogFieldset = dialog.querySelector('fieldset.schedule-dialog__fieldset')
    if (!(dialogFieldset instanceof HTMLFieldSetElement)) {
      throw new Error('schedule material fieldset missing')
    }
    expect(dialogFieldset.disabled).toBe(true)
    expect((screen.getByTestId('schedule-save') as HTMLButtonElement).disabled).toBe(true)
    expect((dialog.querySelector('.dialog__close') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.mouseDown(dialog)
    expect(screen.getByTestId('schedule-dialog')).toBeTruthy()

    await act(async () => {
      pending.resolve(jsonResponse({ id: 'schedule-created' }, 201))
      await pending.promise
    })
    expect(await screen.findByTestId('scheduled-list-page')).toBeTruthy()
    expect(window.sessionStorage.getItem(AGENT_NEW_DRAFT_KEY)).toBeNull()
  })

  test('RFC-250: schedule marker storage failure sends no POST and keeps the dialog editable', async () => {
    const calls = installFetch()
    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('No schedule duplicate', 'Marker failure must fail closed', true)
    fireEvent.click(screen.getByTestId('wizard-save-scheduled'))
    fireEvent.change(await screen.findByTestId('schedule-name'), {
      target: { value: 'safe nightly' },
    })

    const storage = window.sessionStorage
    stubDelegatingSessionStorage({
      setItem: (key, value) => {
        const parsed = JSON.parse(value) as {
          reconciliation?: { operation?: string }
        }
        if (
          key === AGENT_NEW_DRAFT_KEY &&
          parsed.reconciliation?.operation === 'create-scheduled-task'
        ) {
          throw new DOMException('quota', 'QuotaExceededError')
        }
        storage.setItem(key, value)
      },
    })

    fireEvent.click(screen.getByTestId('schedule-save'))

    expect(await screen.findByTestId('wizard-draft-write-error')).toBeTruthy()
    expect(
      calls.filter((call) => call.method === 'POST' && call.url.endsWith('/api/scheduled-tasks')),
    ).toHaveLength(0)
    expect(materialFieldset().disabled).toBe(false)
    expect((screen.getByTestId('schedule-save') as HTMLButtonElement).disabled).toBe(false)
    expect(readAgentNewDraft()?.reconciliation).toBeUndefined()
  })

  test('RFC-250: unknown scheduled create closes the dialog into frozen inventory reconciliation without retry', async () => {
    const calls = installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/scheduled-tasks') && method === 'POST') {
        calls.push({ url, method, body: JSON.parse(String(init?.body)) })
        return Promise.resolve(
          jsonResponse(
            { ok: false, code: 'schedule-response-lost', message: 'may have committed' },
            503,
          ),
        )
      }
      return base(input, init)
    })

    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('Unknown schedule', 'Inspect scheduled inventory first', true)
    fireEvent.click(screen.getByTestId('wizard-save-scheduled'))
    fireEvent.change(await screen.findByTestId('schedule-name'), {
      target: { value: 'unknown nightly' },
    })
    fireEvent.click(screen.getByTestId('schedule-save'))

    const inventory = await screen.findByTestId('wizard-reconcile-inventory')
    const warning = inventory.closest('.notice-banner')
    if (!(warning instanceof HTMLElement)) throw new Error('schedule outcome warning missing')
    expect(screen.queryByTestId('schedule-dialog')).toBeNull()
    expect(materialFieldset().disabled).toBe(true)
    expect(inventory.getAttribute('href')).toBe('/scheduled')
    expect(within(warning).queryByRole('button', { name: /重试|retry|try again/i })).toBeNull()
    expect(readAgentNewDraft()?.reconciliation).toEqual(
      expect.objectContaining({
        operation: 'create-scheduled-task',
        taskName: 'Unknown schedule',
      }),
    )
    expect(
      calls.filter((call) => call.method === 'POST' && call.url.endsWith('/api/scheduled-tasks')),
    ).toHaveLength(1)
  })

  test('RFC-250: a definitive 4xx keeps the draft and unlocks editing', async () => {
    installFetch()
    const base = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = input.toString()
      if (url.includes('/api/agents/agent-auditor/tasks') && (init?.method ?? 'GET') === 'POST') {
        return Promise.resolve(
          jsonResponse(
            { ok: false, code: 'invalid-task', message: 'task was definitively rejected' },
            422,
          ),
        )
      }
      return base(input, init)
    })

    await renderWizard(AGENT_NEW_URL)
    await fillAgentDraft('Rejected audit', 'Keep these inputs', true)
    fireEvent.click(screen.getByTestId('wizard-launch'))

    expect(await screen.findByTestId('wizard-submit-error')).toBeTruthy()
    await waitFor(() => expect(materialFieldset().disabled).toBe(false))
    const persisted = readAgentNewDraft()
    expect(persisted?.reconciliation).toBeUndefined()
    expect((persisted?.values as { taskName?: string } | undefined)?.taskName).toBe(
      'Rejected audit',
    )

    const contentStep = screen.getByTestId('stepper-step-content') as HTMLButtonElement
    expect(contentStep.matches(':disabled')).toBe(false)
    fireEvent.click(contentStep)
    expect(((await screen.findByTestId('wizard-task-name')) as HTMLInputElement).value).toBe(
      'Rejected audit',
    )
    expect((screen.getByTestId('wizard-description') as HTMLTextAreaElement).value).toBe(
      'Keep these inputs',
    )
    expect((screen.getByTestId('wizard-task-name') as HTMLInputElement).matches(':disabled')).toBe(
      false,
    )
  })

  test.each([
    {
      failure: 'HTTP 503',
      response: () =>
        Promise.resolve(
          jsonResponse(
            { ok: false, code: 'daemon-failed', message: 'server may have committed' },
            503,
          ),
        ),
    },
    {
      failure: 'transport rejection',
      response: () => Promise.reject(new TypeError('Failed to fetch')),
    },
  ])(
    'RFC-250: $failure freezes an outcome-unknown snapshot, never blind-retries, and restores its marker',
    async ({ response }) => {
      const calls = installFetch()
      const base = vi.mocked(globalThis.fetch).getMockImplementation()!
      vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
        const url = input.toString()
        const method = init?.method ?? 'GET'
        if (url.includes('/api/agents/agent-auditor/tasks') && method === 'POST') {
          calls.push({ url, method, body: JSON.parse(String(init?.body)) })
          return response()
        }
        return base(input, init)
      })

      await renderWizard(AGENT_NEW_URL)
      await fillAgentDraft('Unknown audit', 'Reconcile before retrying', true)
      fireEvent.click(screen.getByTestId('wizard-launch'))

      const reconcileInventory = await screen.findByTestId('wizard-reconcile-inventory')
      const unknown = reconcileInventory.closest('.notice-banner')
      if (!(unknown instanceof HTMLElement)) throw new Error('outcome-unknown banner not found')
      expect(materialFieldset().disabled).toBe(true)
      expect(within(unknown).queryByRole('button', { name: /重试|retry|try again/i })).toBeNull()
      const persisted = readAgentNewDraft()
      expect(persisted?.reconciliation).toEqual(
        expect.objectContaining({ operation: 'create-task', taskName: 'Unknown audit' }),
      )
      const launch = screen.getByTestId('wizard-launch') as HTMLButtonElement
      expect(launch.matches(':disabled')).toBe(true)
      fireEvent.click(launch)
      expect(
        calls.filter(
          (call) => call.method === 'POST' && call.url.includes('/api/agents/agent-auditor/tasks'),
        ),
      ).toHaveLength(1)

      cleanup()
      await renderWizard(AGENT_NEW_URL)
      expect(await screen.findByTestId('wizard-draft-recovery')).toBeTruthy()
      expect(materialFieldset().disabled).toBe(true)
      expect(readAgentNewDraft()?.reconciliation).toEqual(
        expect.objectContaining({ operation: 'create-task', taskName: 'Unknown audit' }),
      )

      fireEvent.click(screen.getByTestId('wizard-draft-restore'))
      expect(await screen.findByTestId('wizard-reconcile-inventory')).toBeTruthy()
      expect(materialFieldset().disabled).toBe(true)
      expect((screen.getByTestId('wizard-launch') as HTMLButtonElement).matches(':disabled')).toBe(
        true,
      )
      expect(
        calls.filter(
          (call) => call.method === 'POST' && call.url.includes('/api/agents/agent-auditor/tasks'),
        ),
      ).toHaveLength(1)
    },
  )

  test('RFC-250: success clears the envelope synchronously before task-page navigation renders', async () => {
    installFetch()
    const storageSeenByTaskPage: Array<string | null> = []
    await renderWizard(AGENT_NEW_URL, {
      onTaskPageRender: () => {
        storageSeenByTaskPage.push(window.sessionStorage.getItem(AGENT_NEW_DRAFT_KEY))
      },
    })
    await fillAgentDraft('Successful audit', 'Clear before navigating', true)
    expect(window.sessionStorage.getItem(AGENT_NEW_DRAFT_KEY)).not.toBeNull()

    fireEvent.click(screen.getByTestId('wizard-launch'))
    expect(await screen.findByTestId('task-page')).toBeTruthy()
    expect(storageSeenByTaskPage.length).toBeGreaterThan(0)
    expect(storageSeenByTaskPage.every((value) => value === null)).toBe(true)
    expect(window.sessionStorage.getItem(AGENT_NEW_DRAFT_KEY)).toBeNull()
  })
})
