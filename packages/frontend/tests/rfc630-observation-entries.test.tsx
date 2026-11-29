// RFC-630 §9.6 / proposal §9 (design/RFC-630-observability-scope-aspect-navigation) — the
// entries of other pages into "运行观测与统计", AC-13.
//
// Locks:
//   · where each entry lands (components/observability/observationEntries.ts): a task, or for the
//     internal host task of a digital-employee round its case; no entry for a code-review task;
//     the node drawer of the task page: this task, only this stage, on the records (the case, no
//     filter, for an internal host task); the node drawer of the workgroup room: this task, no
//     filter, on the records; the agent page: every scope, only this agent, keyed as the call
//     ledger keys it — and every target passes the page's own address validator unchanged;
//   · a link built from a target lands on /observability with exactly that search;
//   · the node drawer's statistics tab renders "查看观测" with its target, and nothing without one
//     (the caller passes none to a viewer without `tasks:read`); the tab names its numbers in the
//     wording of proposal §7;
//   · the wiring of the seven entry files and the workgroup room (they are large route
//     components, so they are locked at source level like the entries before them): each is
//     gated by the permission the navigation names for /observability, calls `observationLink(`
//     exactly once, labels the entry "查看观测" (the three renamed entries with their hint), and
//     sends the target above. Replaces rfc616-process-entry-links.test.tsx.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Link,
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type AnyRouter,
} from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { TASK_DEFINITION_HOSTS, type NodeRun } from '@agent-workflow/shared'
import { NodeDetailDrawer } from '../src/components/NodeDetailDrawer'
import {
  agentObservationTarget,
  nodeObservationTarget,
  taskObservationTarget,
  workgroupRoomObservationTarget,
  type ObservationTaskFields,
} from '../src/components/observability/observationEntries'
import {
  observationLink,
  type ObservationLinkTarget,
} from '../src/components/observability/observationSearch'
import i18n from '../src/i18n'
import { navPermissionForPath } from '../src/lib/nav'
import { validateObservationSearch } from '../src/routes/observability'
import { seqFromId } from './node-run-seq.helpers'

const read = (file: string) =>
  readFileSync(resolve(import.meta.dirname, '..', 'src', ...file.split('/')), 'utf8')

function between(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start)
  const endIndex = source.indexOf(end, startIndex + start.length)
  expect(startIndex, `missing source boundary: ${start}`).toBeGreaterThanOrEqual(0)
  expect(endIndex, `missing source boundary: ${end}`).toBeGreaterThan(startIndex)
  return source.slice(startIndex, endIndex + end.length)
}

const count = (source: string, token: string) => source.split(token).length - 1

const task = (over: Partial<ObservationTaskFields> = {}): ObservationTaskFields => ({
  id: 't-1',
  workflowId: 'wf-1',
  workgroupId: null,
  sourceAgentName: null,
  codeRoundId: null,
  digitalEmployeeCaseId: null,
  ...over,
})

const HOST = TASK_DEFINITION_HOSTS['digital-employee'].id

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('RFC-630 entries: where they land', () => {
  test('a task is observed as itself, by its kind', () => {
    expect(taskObservationTarget(task())).toEqual({ type: 'workflow', unit: 't-1' })
    expect(taskObservationTarget(task({ workgroupId: 'wg-1' }))).toEqual({
      type: 'workgroup',
      unit: 't-1',
    })
    expect(taskObservationTarget(task({ sourceAgentName: 'coder' }))).toEqual({
      type: 'agent',
      unit: 't-1',
    })
    // A workflow a digital employee used as a tool is a task of that workflow.
    expect(taskObservationTarget(task({ digitalEmployeeCaseId: 'case-1' }))).toEqual({
      type: 'workflow',
      unit: 't-1',
    })
  })

  test('the internal host task of a digital-employee round leads to its case', () => {
    expect(
      taskObservationTarget(task({ workflowId: HOST, digitalEmployeeCaseId: 'case-1' })),
    ).toEqual({ type: 'digital-employee', unit: 'case-1' })
    // A host task that belongs to no case is no unit: no entry.
    expect(taskObservationTarget(task({ workflowId: HOST }))).toBeNull()
  })

  test('a code-review task has no entry', () => {
    expect(taskObservationTarget(task({ codeRoundId: 'round-1' }))).toBeNull()
    expect(nodeObservationTarget(task({ codeRoundId: 'round-1' }), 'coder')).toBeNull()
  })

  test('the node drawer of the task page: this task, only this stage, on the records', () => {
    expect(nodeObservationTarget(task(), 'coder')).toEqual({
      type: 'workflow',
      unit: 't-1',
      only: { kind: 'stage', key: 'coder' },
      aspect: 'records',
    })
    // The case of an internal host task, without the host task's stage.
    expect(
      nodeObservationTarget(task({ workflowId: HOST, digitalEmployeeCaseId: 'case-1' }), 'coder'),
    ).toEqual({ type: 'digital-employee', unit: 'case-1', aspect: 'records' })
    expect(nodeObservationTarget(task(), null)).toEqual({
      type: 'workflow',
      unit: 't-1',
      aspect: 'records',
    })
  })

  // B4 (implementation gate): a dynamic-workflow workgroup task shows a generated graph on the task
  // page, but a workgroup's stages are its leader and members — a graph node id matched none of
  // them and the drawer landed on an empty view (proposal §9: the task, without "只看").
  test('the node drawer of a workgroup task on the task page: the task, without a stage', () => {
    const workgroup = task({ workgroupId: 'wg-1' })
    expect(taskObservationTarget(workgroup)).toEqual({ type: 'workgroup', unit: 't-1' })
    expect(nodeObservationTarget(workgroup, 'gen-node-3')).toEqual({
      type: 'workgroup',
      unit: 't-1',
      aspect: 'records',
    })
    expect(observationLink(nodeObservationTarget(workgroup, 'gen-node-3')!).search).toEqual({
      aspect: 'records',
      range: '30d',
      type: 'workgroup',
      unit: 't-1',
    })
  })

  test('the node drawer of the workgroup room: this task, no filter, on the records', () => {
    expect(workgroupRoomObservationTarget('t-wg')).toEqual({
      type: 'workgroup',
      unit: 't-wg',
      aspect: 'records',
    })
  })

  test('the agent page: every scope, only this agent, by the id the call ledger records', () => {
    expect(agentObservationTarget('agent-1', 'coder')).toEqual({
      only: { kind: 'agent', key: 'agent-1' },
    })
    // Without an id the ledger keys the agent by name.
    expect(agentObservationTarget('', 'coder')).toEqual({ only: { kind: 'agent', key: '~coder' } })
  })

  test('every target passes the address validator unchanged', () => {
    const targets: [ObservationLinkTarget, Record<string, unknown>][] = [
      [
        { type: 'workflow', capability: 'wf-1' },
        { aspect: 'overview', range: '30d', type: 'workflow', cap: 'wf-1' },
      ],
      [
        { type: 'workgroup', capability: 'wg-1' },
        { aspect: 'overview', range: '30d', type: 'workgroup', cap: 'wg-1' },
      ],
      [
        { type: 'digital-employee', capability: 'emp-1' },
        { aspect: 'overview', range: '30d', type: 'digital-employee', cap: 'emp-1' },
      ],
      [
        taskObservationTarget(task())!,
        { aspect: 'overview', range: '30d', type: 'workflow', unit: 't-1' },
      ],
      [
        { type: 'digital-employee', unit: 'case-1' },
        { aspect: 'overview', range: '30d', type: 'digital-employee', unit: 'case-1' },
      ],
      [
        nodeObservationTarget(task(), 'coder')!,
        { aspect: 'records', range: '30d', type: 'workflow', unit: 't-1', only: 'stage:coder' },
      ],
      [
        workgroupRoomObservationTarget('t-wg'),
        { aspect: 'records', range: '30d', type: 'workgroup', unit: 't-wg' },
      ],
      [
        agentObservationTarget('agent-1', 'coder'),
        { aspect: 'overview', range: '30d', only: 'agent:agent-1' },
      ],
    ]
    for (const [target, search] of targets) {
      const link = observationLink(target)
      expect(link).toEqual({ to: '/observability', search })
      expect(validateObservationSearch(link.search)).toEqual(link.search)
    }
    // An agent task has a single stage: the validator does not offer a stage filter there.
    expect(
      observationLink(nodeObservationTarget(task({ sourceAgentName: 'coder' }), 'agent_1')!).search,
    ).toEqual({ aspect: 'records', range: '30d', type: 'agent', unit: 't-1' })
  })
})

function mountRouted(page: () => ReactElement) {
  const root = createRootRoute({ component: () => <Outlet /> })
  const home = createRoute({ getParentRoute: () => root, path: '/', component: page })
  const observability = createRoute({
    getParentRoute: () => root,
    path: '/observability',
    validateSearch: (raw: Record<string, unknown>) => validateObservationSearch(raw),
    component: () => <p data-testid="landed">observation</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([home, observability]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(<RouterProvider router={router as AnyRouter} />)
  return router
}

describe('RFC-630 entries: a link lands on its target', () => {
  test('the href carries the whole target and the page reads it back unchanged', async () => {
    const target = nodeObservationTarget(task(), 'coder')!
    const router = mountRouted(() => (
      <Link {...observationLink(target)}>{i18n.t('observation.entry.label')}</Link>
    ))
    const link = await screen.findByRole('link', { name: '查看观测' })
    const href = new URL(link.getAttribute('href') ?? '', 'http://frontend.test')
    expect(href.pathname).toBe('/observability')
    expect(Object.fromEntries(href.searchParams)).toEqual({
      aspect: 'records',
      range: '30d',
      type: 'workflow',
      unit: 't-1',
      only: 'stage:coder',
    })
    fireEvent.click(link)
    await screen.findByTestId('landed')
    expect(router.state.location.search).toEqual(observationLink(target).search)
  })
})

function run(partial: Partial<NodeRun> & { id: string }): NodeRun {
  return {
    seq: partial.seq ?? seqFromId(partial.id),
    id: partial.id,
    taskId: 't-1',
    nodeId: partial.nodeId ?? 'coder',
    parentNodeRunId: partial.parentNodeRunId ?? null,
    iteration: 0,
    shardKey: partial.shardKey ?? null,
    retryIndex: partial.retryIndex ?? 0,
    wgRound: null,
    rerunCause: partial.rerunCause ?? null,
    containerRunId: null,
    scopePath: '',
    reviewIteration: partial.reviewIteration ?? 0,
    status: partial.status ?? 'done',
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_065_000,
    pid: null,
    exitCode: 0,
    errorMessage: null,
    supersededByReview: null,
    rolledBack: null,
    promptText: null,
    tokInput: 1200,
    tokOutput: 300,
    tokTotal: 1900,
    tokCacheCreate: 100,
    tokCacheRead: 300,
    opencodeSessionId: null,
  }
}

function mountDrawer(
  observation: ObservationLinkTarget | null,
  runs = [run({ id: 'r1' })],
  lineageRuns?: NodeRun[],
) {
  // The session and events tabs read the server; neither is under test here.
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          events: [],
          tree: {
            sessionId: 's',
            parentSessionId: null,
            agentName: null,
            captureComplete: true,
            messages: [],
          },
        }),
        // The API client reads a body as JSON only when the response says it is.
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const last = runs[runs.length - 1]!
  return mountRouted(() => (
    <QueryClientProvider client={client}>
      <NodeDetailDrawer
        taskId="t-1"
        taskStatus="done"
        nodeRunId={last.id}
        nodeId={last.nodeId}
        workflowNodeKind="agent-single"
        agentId={null}
        runs={runs}
        lineageRuns={lineageRuns}
        outputs={[]}
        onClose={() => {}}
        observation={observation}
      />
    </QueryClientProvider>
  ))
}

const statsTab = async () => {
  fireEvent.click(await screen.findByRole('tab', { name: i18n.t('nodeDrawer.tabStats') }))
}

describe('RFC-630 entries: the node drawer', () => {
  test('from the task page: "查看观测" for this task, only this stage, on the records', async () => {
    const router = mountDrawer(nodeObservationTarget(task(), 'coder'))
    await statsTab()
    const link = await screen.findByRole('link', { name: '查看观测' })
    const href = new URL(link.getAttribute('href') ?? '', 'http://frontend.test')
    expect(Object.fromEntries(href.searchParams)).toEqual({
      aspect: 'records',
      range: '30d',
      type: 'workflow',
      unit: 't-1',
      only: 'stage:coder',
    })
    fireEvent.click(link)
    await screen.findByTestId('landed')
    expect(router.state.location.search).toMatchObject({ only: 'stage:coder', aspect: 'records' })
  })

  test('from the workgroup room: this task, without a filter', async () => {
    mountDrawer(workgroupRoomObservationTarget('t-1'))
    await statsTab()
    const link = await screen.findByRole('link', { name: '查看观测' })
    const search = Object.fromEntries(
      new URL(link.getAttribute('href') ?? '', 'http://frontend.test').searchParams,
    )
    expect(search).toEqual({ aspect: 'records', range: '30d', type: 'workgroup', unit: 't-1' })
    expect(search.only).toBeUndefined()
  })

  test('without a target (no `tasks:read`) the tab has no entry', async () => {
    mountDrawer(null)
    await statsTab()
    expect(await screen.findByText(i18n.t('observation.tokens.input'))).toBeTruthy()
    expect(screen.queryByRole('link', { name: '查看观测' })).toBeNull()
  })

  // Implementation gate of the local-check fixes, round 2 (P1): the statistics took the retry
  // count from the run history, which keeps top-level rows only; a fan-out shard hangs off its
  // wrapper's run, found no earlier attempts and read 1 for every retry.
  test('a retried fan-out shard shows how many retries it is', async () => {
    const shard = { nodeId: 'audit', parentNodeRunId: 'w-1', shardKey: 'src/a.ts' } as const
    mountDrawer(null, [
      run({ id: 'w-1', nodeId: 'audit', rerunCause: 'initial' }),
      run({ id: 's-0', ...shard, rerunCause: 'fanout-shard', status: 'failed' }),
      run({ id: 's-1', ...shard, rerunCause: 'process-retry', retryIndex: 1, status: 'failed' }),
      run({ id: 's-2', ...shard, rerunCause: 'process-retry', retryIndex: 2 }),
    ])
    await statsTab()
    const panel = await screen.findByRole('tabpanel')
    const retries = within(panel).getByText(i18n.t('nodeDrawer.statRetry'), { selector: 'dt' })
    expect(retries.nextElementSibling?.textContent).toBe('2')
  })

  // Implementation gate of the local-check fixes, round 3 (P2): the workgroup room scopes the
  // drawer's runs to one member, and a card's answer turn is attributed to no member. Derived
  // from that list, its protocol retry lost "反问后续跑 #1"; the labels come from every run.
  test('a member-scoped drawer derives its labels from every run of the task', async () => {
    const member = { nodeId: '__wg_member__', shardKey: 'card-1' } as const
    const turn = run({ id: 'm-1', ...member, rerunCause: 'wg-assignment' })
    const answer = run({ id: 'm-2', ...member, rerunCause: 'clarify-answer' })
    const protocol = run({ id: 'm-3', ...member, rerunCause: 'wg-protocol-retry' })
    mountDrawer(null, [turn, protocol], [turn, answer, protocol])
    await statsTab()
    const history = within(await screen.findByRole('tabpanel')).getByTestId('stats-history-list')
    expect(history.textContent).toContain('反问后续跑 #1 · 失败重试 #1')
  })

  // Round 4 (P2): the "重试" value counts the failure retries of the answer turn's lineage, not
  // of the member's list (the session picker's half is in session-attempts-picker.test.tsx).
  test('a member-scoped drawer counts retries over every run', async () => {
    const member = { nodeId: '__wg_member__', shardKey: 'card-1' } as const
    const turn = run({ id: 'm-1', ...member, rerunCause: 'wg-assignment' })
    const asking = run({ id: 'm-2', ...member, rerunCause: 'wg-protocol-retry' })
    const answer = run({ id: 'm-3', ...member, rerunCause: 'clarify-answer' })
    const retry = run({ id: 'm-4', ...member, rerunCause: 'wg-protocol-retry' })
    mountDrawer(null, [turn, asking, retry], [turn, asking, answer, retry])
    // From the member's list alone this retry would be the second in a row.
    await statsTab()
    const panel = await screen.findByRole('tabpanel')
    const retries = within(panel).getByText(i18n.t('nodeDrawer.statRetry'), { selector: 'dt' })
    expect(retries.nextElementSibling?.textContent).toBe('1')
  })

  test('the workgroup room hands the drawer every run of the task for its labels', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '..', 'src/components/workgroup/room/WorkgroupRoom.tsx'),
      'utf8',
    )
    expect(src).toContain('runs={drawerRuns}')
    expect(src).toContain('lineageRuns={nodeRuns.data.runs}')
  })

  test('the statistics tab names its numbers as the observation page does (proposal §7)', async () => {
    mountDrawer(null, [
      run({ id: 'r0', status: 'failed' }),
      run({ id: 'r1', retryIndex: 1 }),
      run({ id: 'r2', reviewIteration: 1 }),
    ])
    await statsTab()
    const panel = await screen.findByRole('tabpanel')
    for (const name of ['执行时长', '输入', '缓存读取', '缓存写入', '输出', 'Token'])
      expect(within(panel).getByText(name, { selector: 'dt' })).toBeTruthy()
    for (const old of ['耗时', '输入 tokens', '输出 tokens', '总 tokens', '缓存创建'])
      expect(within(panel).queryByText(old, { selector: 'dt' })).toBeNull()
    // The causes of an execution in the run history.
    const history = within(panel).getByTestId('stats-history-list')
    expect(history.textContent).toContain('首次执行')
    expect(history.textContent).toContain('失败重试 #1')
    expect(history.textContent).toContain('评审返工 #1')
    expect(history.textContent).not.toMatch(/初次|重试#|评审#/)
  })
})

describe('RFC-630 entries: wiring (source level)', () => {
  const permission = navPermissionForPath('/observability')
  const gate = `const canOpenObservation = usePermission('${permission}')`

  test('the observation page is gated by `tasks:read`, and so is every entry', () => {
    expect(permission).toBe('tasks:read')
  })

  test('workflow editor: one gated action in the More dialog, for this workflow', () => {
    const source = read('routes/workflows.edit.tsx')
    expect(source).toContain(gate)
    expect(count(source, 'observationLink(')).toBe(1)
    const entry = between(
      source,
      '{canOpenObservation && (',
      'data-testid="workflow-observation-entry"',
    )
    expect(entry).toContain('<ResourceActionItem')
    expect(entry).toContain("label={t('observation.entry.label')}")
    expect(entry).toContain("description={t('observation.entry.hint.workflow')}")
    expect(entry).toContain(
      "void navigate(observationLink({ type: 'workflow', capability: workflowId }))",
    )
    // The dialog closes first: leaving with unsaved changes opens a confirmation.
    expect(entry.indexOf("setModalSurface('none')")).toBeGreaterThan(-1)
    expect(entry.indexOf("setModalSurface('none')")).toBeLessThan(entry.indexOf('void navigate('))
  })

  test('workgroup page: one gated action in the More dialog, for this workgroup', () => {
    const source = read('routes/workgroups.detail.tsx')
    expect(source).toContain(gate)
    expect(count(source, 'observationLink(')).toBe(1)
    const entry = between(
      source,
      '{canOpenObservation && (',
      'data-testid="workgroup-observation-entry"',
    )
    expect(entry).toContain('<ResourceActionItem')
    expect(entry).toContain("label={t('observation.entry.label')}")
    expect(entry).toContain("description={t('observation.entry.hint.workgroup')}")
    expect(entry).toContain(
      "void navigate(observationLink({ type: 'workgroup', capability: props.initial.id }))",
    )
    expect(entry.indexOf('setHeaderSurface(null)')).toBeGreaterThan(-1)
    expect(entry.indexOf('setHeaderSurface(null)')).toBeLessThan(entry.indexOf('void navigate('))
  })

  test('digital employee card: one gated link among the card actions, for this employee', () => {
    const source = read('routes/digital-employees.$typeRef.tsx')
    expect(count(source, 'observationLink(')).toBe(1)
    const panel = source.slice(source.indexOf('function EmployeesPanel('))
    expect(panel).toContain(gate)
    const entry = between(panel, '{canOpenObservation ? (', ') : null}')
    expect(entry).toContain(
      "{...observationLink({ type: 'digital-employee', capability: employee.id })}",
    )
    expect(entry).toContain('className="btn btn--sm"')
    expect(entry).toContain("title={t('observation.entry.hint.digital-employee')}")
    expect(entry).toContain("{t('observation.entry.label')}")
    expect(count(entry, '<Link')).toBe(1)
  })

  test('task page: a gated header action for the task or its case, and the drawer’s target', () => {
    const source = read('routes/tasks.detail.tsx')
    expect(count(source, 'observationLink(')).toBe(1)
    // The page's own permission snapshot, like the rest of the page.
    expect(source).toContain("const canOpenObservation = resolvedPermissions.has('tasks:read')")
    expect(source).toContain(
      'const observationTarget = canOpenObservation ? taskObservationTarget(tk) : null',
    )
    const actions = between(source, 'actions={', '/>\n      <ConfirmDialog')
    const entry = between(
      actions,
      '{observationTarget !== null && (',
      'data-testid="task-observation-entry"',
    )
    expect(entry).toContain('{...observationLink(observationTarget)}')
    const link = between(actions, 'data-testid="task-observation-entry"', '</Link>')
    expect(link).toContain("{t('observation.entry.label')}")
    // The drawer on the canvas gets this task and the picked stage, for the same viewers.
    const drawer = between(source, '<NodeDetailDrawer\n                      taskId={id}', '/>')
    expect(drawer).toContain('canOpenObservation')
    expect(drawer).toContain('nodeObservationTarget(')
    expect(drawer).toContain('resolveNodeIdFromRuns(nodeRuns.data.runs, selectedNodeRunId)')
  })

  test('case page: a gated header action for this case', () => {
    const source = read('routes/employee-cases.$caseId.tsx')
    expect(source).toContain(gate)
    expect(count(source, 'observationLink(')).toBe(1)
    const entry = between(source, '{canOpenObservation ? (', ') : null}')
    expect(entry).toContain("{...observationLink({ type: 'digital-employee', unit: caseId })}")
    expect(entry).toContain("{t('observation.entry.label')}")
    expect(entry).toContain('className="btn"')
  })

  test('agent page: a gated header action, every scope, only this agent', () => {
    const source = read('routes/agents.detail.tsx')
    expect(source).toContain(gate)
    expect(count(source, 'observationLink(')).toBe(1)
    const entry = between(source, '{canOpenObservation && (', '</Link>')
    expect(entry).toContain(
      "{...observationLink(agentObservationTarget(id, query.data?.name ?? ''))}",
    )
    expect(entry).toContain("{t('observation.entry.label')}")
  })

  test('node drawer: one link, shown only with a target the caller passes', () => {
    const source = read('components/NodeDetailDrawer.tsx')
    expect(count(source, 'observationLink(')).toBe(1)
    const entry = between(source, '{observation !== null && (', '</Link>')
    expect(entry).toContain('{...observationLink(observation)}')
    expect(entry).toContain("{t('observation.entry.label')}")
  })

  test('workgroup room: the drawer gets this task, gated like every entry', () => {
    const source = read('components/workgroup/room/WorkgroupRoom.tsx')
    expect(source).toContain(gate)
    expect(source).toContain(
      'observation={canOpenObservation ? workgroupRoomObservationTarget(taskId) : null}',
    )
    expect(count(source, 'observationLink(')).toBe(0)
  })
})
