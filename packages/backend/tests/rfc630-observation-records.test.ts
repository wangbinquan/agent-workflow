// RFC-630 design §7 details 2 and 3 / §13.1 "装配" (design/RFC-630-observability-scope-aspect-navigation)
// — the records of a scope: the unit list and the call tables, over in-memory facts. Locks:
//   - the unit list's seven status filters: the window's units for all, succeeded, failed and
//     canceled; the unfinished units whenever they started for running and waiting (split by
//     a status that waits for a person or an open gate round of the unit's own) and for
//     interrupted; search by name or id; the four sorts both ways; paging and `total`
//     (RFC-633: no limit and no truncation flag on either read — every unit is listed);
//     run-attribute filters filter the rows, a part filter is refused; the platform type has no
//     units;
//   - the call tables: an "only" stage that is a question stage lists the follow-up calls
//     placed on it by time; "only" cause = system lists the system calls without a node run and
//     the sessions of commit and push and of conflict resolution; "only" system kind lists the
//     calls of that kind and its sessions; each table holds as many calls as the summary of the
//     same scope counts; calls that belong to no task are merged into "everything" and paged on
//     their own; every row says its unit, stage, cause and which execution of its node it is;
//   - (RFC-630 implementation gate, finding A1) the calls that name no node run are listed under
//     the stage the facts place them on: the stage of other system work of a task (memory
//     extraction beside the graph) at a capability and for one unit, the work item of a case
//     (its internal host task's system work), and a task call without a node run on the stage of
//     the unattributed; a call recorded as a task call on a session's node run stays listed with
//     the session's system work, as the facts count it.
// The fixtures record the sessions of commit and push and of conflict resolution as the recorder
// does: system work of their kind on the session's node run (`taskAgentRun.ts`).
import { describe, expect, test } from 'bun:test'
import {
  ObservationCallsQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitsQuerySchema,
  type ObservationSummary,
  type ObservationUnitPage,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import type { ActualSpend } from '@/modules/run-observability/application/process/actualSpend'
import type { ObservationQueries } from '@/modules/run-observability/application/process/observationApi'
import { createObservationQueries } from '@/modules/run-observability/application/process/observationQueries'
import {
  callRow,
  callSlice,
  caseRow,
  employeeRound,
  fakeProcessSources,
  gateRound,
  nodeRun,
  person,
  taskUnit,
  workflowDefinition,
  type FakeProcessData,
  type FakeTask,
} from './helpers/processMetricsFakes'

const H = 3_600_000
const NOW = 2_000 * H
const WINDOW = { from: 0, to: 1_000 * H } as const

const admin = person('admin', 'admin')

const NO_ACTUAL: ActualSpend = {
  async actual() {
    throw new Error('actual spend is not under test here')
  },
}

function observationOf(seed: Partial<FakeProcessData>): ObservationQueries {
  return createObservationQueries({
    sources: fakeProcessSources({ usageSince: 0, ...seed }).sources,
    actual: NO_ACTUAL,
    clock: () => NOW,
  })
}

const workflowTask = (over: Parameters<typeof taskUnit>[0]): FakeTask => ({
  kind: 'workflow',
  row: taskUnit(over),
})

/** A summary of the in-memory engine (RFC-633: only the projected one may defer to a job). */
async function summaryOf(
  queries: ObservationQueries,
  over: Record<string, unknown>,
): Promise<ObservationSummary> {
  const summary = await queries.summary(
    admin,
    ObservationSummaryQuerySchema.parse({ ...WINDOW, ...over }),
  )
  if (summary === null || 'job' in summary) throw new Error('the summary was expected')
  return summary
}

async function pageOf(
  queries: ObservationQueries,
  over: Record<string, unknown> = {},
  actor: Actor = admin,
): Promise<ObservationUnitPage> {
  const page = await queries.units(actor, ObservationUnitsQuerySchema.parse({ ...WINDOW, ...over }))
  if (page === null) throw new Error('the scope was expected to exist')
  return page
}
const idsOf = (page: ObservationUnitPage) => page.items.map((row) => row.unitId)

describe('RFC-630 the unit list', () => {
  /** Six units started in the window and one that still runs and started after it. */
  const records = (): Partial<FakeProcessData> => ({
    tasks: [
      workflowTask({
        taskId: 'u-done',
        origin: 'scheduled',
        startedAt: 10 * H,
        finishedAt: 12 * H,
      }),
      workflowTask({
        taskId: 'u-failed',
        status: 'failed',
        ownerUserId: 'bob',
        startedAt: 11 * H,
        finishedAt: 16 * H,
      }),
      workflowTask({
        taskId: 'u-canceled',
        status: 'canceled',
        subjectRevision: 2,
        startedAt: 12 * H,
        finishedAt: 13 * H,
      }),
      workflowTask({
        taskId: 'u-wait',
        status: 'awaiting_review',
        startedAt: 13 * H,
        finishedAt: null,
      }),
      workflowTask({ taskId: 'u-gate', status: 'running', startedAt: 14 * H, finishedAt: null }),
      workflowTask({
        taskId: 'u-int',
        status: 'interrupted',
        startedAt: 15 * H,
        finishedAt: 16 * H,
      }),
      workflowTask({ taskId: 'u-run', status: 'running', startedAt: 1_500 * H, finishedAt: null }),
    ],
    callSlices: [
      callSlice({ taskId: 'u-done', input: 30, costNano: 300 }),
      callSlice({ taskId: 'u-failed', input: 10, costNano: 100 }),
      callSlice({ taskId: 'u-canceled', input: 20, costNano: 200 }),
      callSlice({ taskId: 'u-wait', input: 5, costNano: 50 }),
      callSlice({ taskId: 'u-int', input: 40, costNano: 400 }),
    ],
    gateRounds: [
      gateRound({ taskId: 'u-done', gateNodeRunId: 'd-1', openedAt: 10 * H, closedAt: 10.5 * H }),
      gateRound({ taskId: 'u-done', gateNodeRunId: 'd-2', openedAt: 11 * H, closedAt: 11.5 * H }),
      gateRound({ taskId: 'u-failed', gateNodeRunId: 'f-1', openedAt: 12 * H, closedAt: 12.5 * H }),
      // Still open: u-gate waits for a person although its status says it runs.
      gateRound({
        taskId: 'u-gate',
        gateNodeRunId: 'g-1',
        openedAt: 14.5 * H,
        closedAt: null,
        outcome: null,
      }),
    ],
    workflowNames: new Map([['wf-1', 'Flow one']]),
  })

  test('the seven status filters', async () => {
    const queries = observationOf(records())
    const all = await pageOf(queries)
    // Newest first; the unit that started after the window is not in it.
    expect(idsOf(all)).toEqual(['u-int', 'u-gate', 'u-wait', 'u-canceled', 'u-failed', 'u-done'])
    expect(all).toMatchObject({ total: 6, page: 1, pageSize: 25 })
    // RFC-633: no list is cut any more, so none says so.
    expect('truncated' in all).toBe(false)
    expect(idsOf(await pageOf(queries, { status: 'succeeded' }))).toEqual(['u-done'])
    expect(idsOf(await pageOf(queries, { status: 'failed' }))).toEqual(['u-failed'])
    expect(idsOf(await pageOf(queries, { status: 'canceled' }))).toEqual(['u-canceled'])
    // Unfinished units, whenever they started: one runs, two wait (a status, an open round).
    expect(idsOf(await pageOf(queries, { status: 'running' }))).toEqual(['u-run'])
    const waiting = await pageOf(queries, { status: 'waiting' })
    expect(idsOf(waiting)).toEqual(['u-gate', 'u-wait'])
    expect(waiting.items.every((row) => row.waiting)).toBe(true)
    expect(idsOf(await pageOf(queries, { status: 'interrupted' }))).toEqual(['u-int'])

    const done = all.items.find((row) => row.unitId === 'u-done')!
    expect(done).toMatchObject({
      type: 'workflow',
      capability: { type: 'workflow', id: 'wf-1', name: 'Flow one', deleted: false },
      status: 'succeeded',
      outcome: 'done',
      waiting: false,
      calls: 1,
      tokenClasses: { input: 30, cacheRead: 0, cacheWrite: 0, output: 0 },
      costNano: 300,
      interventions: 2,
      ownerUserId: 'alice',
    })
    expect(all.items.find((row) => row.unitId === 'u-int')).toMatchObject({
      status: 'interrupted',
      endedAt: null,
      leadMs: NOW - 15 * H,
    })
  })

  test('search matches the name or the id', async () => {
    const queries = observationOf(records())
    expect(idsOf(await pageOf(queries, { q: 'GATE' }))).toEqual(['u-gate'])
    expect(idsOf(await pageOf(queries, { q: 'task u-fail' }))).toEqual(['u-failed'])
    expect(await pageOf(queries, { q: 'nothing like it' })).toMatchObject({ items: [], total: 0 })
  })

  test('the four sorts, both ways', async () => {
    const queries = observationOf(records())
    expect(idsOf(await pageOf(queries, { sort: 'start', direction: 'asc' }))).toEqual([
      'u-done',
      'u-failed',
      'u-canceled',
      'u-wait',
      'u-gate',
      'u-int',
    ])
    // Lead time runs to now for every unit that has not ended (an interrupted one included).
    expect(idsOf(await pageOf(queries, { sort: 'lead' }))).toEqual([
      'u-wait',
      'u-gate',
      'u-int',
      'u-failed',
      'u-done',
      'u-canceled',
    ])
    expect(idsOf(await pageOf(queries, { sort: 'cost' }))).toEqual([
      'u-int',
      'u-done',
      'u-canceled',
      'u-failed',
      'u-wait',
      'u-gate',
    ])
    expect(idsOf(await pageOf(queries, { sort: 'cost', direction: 'asc' }))).toEqual([
      'u-gate',
      'u-wait',
      'u-failed',
      'u-canceled',
      'u-done',
      'u-int',
    ])
    // Ties are broken newest first.
    expect(idsOf(await pageOf(queries, { sort: 'interventions' }))).toEqual([
      'u-done',
      'u-failed',
      'u-int',
      'u-gate',
      'u-wait',
      'u-canceled',
    ])
  })

  test('filters of whole runs filter the rows; a part filter has no unit list', async () => {
    const queries = observationOf(records())
    expect(idsOf(await pageOf(queries, { onlyKind: 'origin', only: 'scheduled' }))).toEqual([
      'u-done',
    ])
    const owner = await pageOf(queries, { onlyKind: 'owner', only: 'bob' })
    expect(idsOf(owner)).toEqual(['u-failed'])
    expect(owner.scope.only).toEqual({ kind: 'owner', key: 'bob', label: null })
    expect(
      idsOf(
        await pageOf(queries, {
          type: 'workflow',
          capability: 'wf-1',
          onlyKind: 'version',
          only: '2',
        }),
      ),
    ).toEqual(['u-canceled'])
    await expect(
      queries.units(
        admin,
        ObservationUnitsQuerySchema.parse({ ...WINDOW, onlyKind: 'agent', only: 'agent-1' }),
      ),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'only-not-allowed' } })
    // Calls that belong to no task have no units.
    const platform = await pageOf(queries, { type: 'platform', capability: 'intent' })
    expect(platform).toMatchObject({ items: [], total: 0 })
    expect(platform.scope.capability).toEqual({
      type: 'platform',
      id: 'intent',
      name: null,
      deleted: false,
    })
    // A capability that never had a unit is not found.
    expect(
      await queries.units(
        admin,
        ObservationUnitsQuerySchema.parse({ ...WINDOW, type: 'workflow', capability: 'wf-none' }),
      ),
    ).toBeNull()
  })

  test('pages of 25, and the total of the matching rows', async () => {
    const queries = observationOf({
      tasks: Array.from({ length: 30 }, (_, index) =>
        workflowTask({
          taskId: `p-${String(index).padStart(2, '0')}`,
          startedAt: (index + 1) * H,
          finishedAt: (index + 2) * H,
        }),
      ),
    })
    const first = await pageOf(queries)
    expect(first).toMatchObject({ total: 30, page: 1, pageSize: 25 })
    expect(first.items).toHaveLength(25)
    expect(first.items[0]!.unitId).toBe('p-29')
    const second = await pageOf(queries, { page: 2 })
    expect(idsOf(second)).toEqual(['p-04', 'p-03', 'p-02', 'p-01', 'p-00'])
    expect(second).toMatchObject({ total: 30, page: 2 })
    expect(new Set([...idsOf(first), ...idsOf(second)]).size).toBe(30)
    expect((await pageOf(queries, { page: 3 })).items).toEqual([])
  })

  // RFC-633 (design §8.5, proposal AC-1): RFC-630 kept at most 500 unfinished units and the newest
  // 2,000 of a window and said `truncated`; every unit is listed now, the oldest included.
  test('no limit: more unfinished units than the old live limit, more units than the old summary limit', async () => {
    const running = observationOf({
      tasks: Array.from({ length: 501 }, (_, index) =>
        workflowTask({
          taskId: `r-${String(index).padStart(3, '0')}`,
          status: 'running',
          startedAt: (index + 1) * 1_000,
          finishedAt: null,
        }),
      ),
    })
    const open = await pageOf(running, { status: 'running' })
    expect(open.total).toBe(501)
    expect('truncated' in open).toBe(false)
    const lastOpen = await pageOf(running, { status: 'running', page: Math.ceil(501 / 25) })
    expect(lastOpen.items.at(-1)!.unitId).toBe('r-000')
    const many = observationOf({
      tasks: Array.from({ length: 2_001 }, (_, index) =>
        workflowTask({
          taskId: `w-${String(index).padStart(4, '0')}`,
          startedAt: (index + 1) * 1_000,
          finishedAt: (index + 2) * 1_000,
        }),
      ),
    })
    const page = await pageOf(many)
    expect(page.total).toBe(2_001)
    expect('truncated' in page).toBe(false)
    expect(page.items[0]!.unitId).toBe('w-2000')
    // The last page ends with the oldest unit, which RFC-630 left out.
    const last = await pageOf(many, { page: Math.ceil(2_001 / 25) })
    expect(last.items.at(-1)!.unitId).toBe('w-0000')
  })
})

describe('RFC-630 the call tables', () => {
  /**
   * One workflow task Q: an execution of `a`, a rerun of `a` after a question, a question round
   * held at `ask`, two follow-up calls (one while the round was open), a memory extraction
   * without a node run, and the sessions of commit and push and of conflict resolution. Two
   * calls belong to no task.
   */
  const ledger = (): Partial<FakeProcessData> => ({
    tasks: [
      workflowTask({ taskId: 'Q', subjectId: 'wf-q', startedAt: 10 * H, finishedAt: 13 * H }),
    ],
    definitions: new Map([
      [
        'Q',
        workflowDefinition([
          { id: 'a', kind: 'agent-single', title: 'Author' },
          { id: 'ask', kind: 'clarify', title: 'Ask' },
        ]),
      ],
    ]),
    nodeRuns: [
      nodeRun({
        taskId: 'Q',
        nodeRunId: 'r-a',
        nodeId: 'a',
        seq: 1,
        startedAt: 10 * H,
        finishedAt: 10.5 * H,
      }),
      nodeRun({
        taskId: 'Q',
        nodeRunId: 'r-a2',
        nodeId: 'a',
        rerunCause: 'clarify-answer',
        seq: 2,
        startedAt: 11.6 * H,
        finishedAt: 11.7 * H,
      }),
      nodeRun({
        taskId: 'Q',
        nodeRunId: 'cp',
        nodeId: '__commit_push__:main',
        rerunCause: 'commit-push-session',
        seq: 3,
        startedAt: 12 * H,
        finishedAt: 12.1 * H,
      }),
      nodeRun({
        taskId: 'Q',
        nodeRunId: 'mr',
        nodeId: '__merge_resolve__',
        rerunCause: 'merge-resolve',
        seq: 4,
        startedAt: 12.2 * H,
        finishedAt: 12.3 * H,
      }),
    ],
    gateRounds: [
      gateRound({
        taskId: 'Q',
        kind: 'clarify',
        stageNodeId: 'ask',
        relatedNodeId: 'a',
        gateNodeRunId: 'ask-run',
        openedAt: 10.5 * H,
        closedAt: 11.5 * H,
        outcome: 'continue',
      }),
    ],
    callSlices: [
      callSlice({ taskId: 'Q', nodeRunId: 'r-a', input: 100, costNano: 1_000 }),
      callSlice({ taskId: 'Q', nodeRunId: 'r-a2', input: 20, costNano: 200 }),
      callSlice({
        taskId: 'Q',
        nodeRunId: 'cp',
        purpose: 'system',
        systemKind: 'commit-push',
        input: 5,
        costNano: 50,
      }),
      callSlice({
        taskId: 'Q',
        nodeRunId: 'mr',
        purpose: 'system',
        systemKind: 'merge-resolve',
        input: 6,
        costNano: 60,
      }),
      callSlice({
        taskId: 'Q',
        purpose: 'system',
        systemKind: 'memory-distill',
        input: 7,
        costNano: 70,
      }),
      // The store reports both follow-up calls as one system slice without a node run.
      callSlice({
        taskId: 'Q',
        purpose: 'system',
        systemKind: 'clarify-followup',
        calls: 2,
        endedCalls: 2,
        input: 60,
        costNano: 600,
      }),
    ],
    followups: [
      {
        id: 'f1',
        taskId: 'Q',
        startedAt: 11 * H,
        endedAt: 11 * H + 60_000,
        tokens: 45,
        costNano: 450,
      },
      {
        id: 'f2',
        taskId: 'Q',
        startedAt: 11.8 * H,
        endedAt: 11.8 * H + 60_000,
        tokens: 15,
        costNano: 150,
      },
    ],
    callRows: [
      callRow({
        id: 'c-a',
        taskId: 'Q',
        nodeRunId: 'r-a',
        startedAt: 10 * H,
        input: 100,
        costNano: 1_000,
      }),
      callRow({
        id: 'c-a2',
        taskId: 'Q',
        nodeRunId: 'r-a2',
        startedAt: 11.6 * H,
        input: 20,
        costNano: 200,
      }),
      callRow({
        id: 'c-cp',
        taskId: 'Q',
        nodeRunId: 'cp',
        purpose: 'system',
        systemKind: 'commit-push',
        startedAt: 12 * H,
        input: 5,
        costNano: 50,
      }),
      callRow({
        id: 'c-mr',
        taskId: 'Q',
        nodeRunId: 'mr',
        purpose: 'system',
        systemKind: 'merge-resolve',
        startedAt: 12.2 * H,
        input: 6,
        costNano: 60,
      }),
      callRow({
        id: 's-mem',
        taskId: 'Q',
        purpose: 'system',
        systemKind: 'memory-distill',
        startedAt: 12.5 * H,
        input: 7,
        costNano: 70,
      }),
      callRow({
        id: 'f1',
        taskId: 'Q',
        purpose: 'system',
        systemKind: 'clarify-followup',
        startedAt: 11 * H,
        input: 45,
        costNano: 450,
      }),
      callRow({
        id: 'f2',
        taskId: 'Q',
        purpose: 'system',
        systemKind: 'clarify-followup',
        startedAt: 11.8 * H,
        input: 15,
        costNano: 150,
      }),
      callRow({
        id: 'd1',
        purpose: 'system',
        systemKind: 'memory-distill',
        agentId: null,
        agentName: 'aw-memory',
        startedAt: 50 * H,
        input: 3,
        costNano: 30,
      }),
      callRow({
        id: 'd2',
        purpose: 'system',
        systemKind: 'intent',
        agentId: null,
        agentName: 'aw-intent',
        startedAt: 51 * H,
        input: 4,
        costNano: 40,
      }),
    ],
    workflowNames: new Map([['wf-q', 'Questions']]),
  })

  const callsOf = async (queries: ObservationQueries, over: Record<string, unknown>) => {
    const page = await queries.calls(
      admin,
      ObservationCallsQuerySchema.parse({ ...WINDOW, ...over }),
    )
    if (page === null) throw new Error('the scope was expected to exist')
    return page
  }
  const summaryCalls = async (queries: ObservationQueries, over: Record<string, unknown>) =>
    (await summaryOf(queries, over)).totals.calls
  const capability = { type: 'workflow', capability: 'wf-q' } as const

  test('only a question stage: the follow-up calls placed on it by time', async () => {
    const queries = observationOf(ledger())
    const scope = { ...capability, onlyKind: 'stage', only: 'ask' }
    const page = await callsOf(queries, scope)
    expect(page.items.map((row) => row.id)).toEqual(['f1'])
    expect(page.items[0]).toMatchObject({
      unit: { type: 'workflow', id: 'Q', name: 'task Q' },
      capabilityName: 'Questions',
      stageKey: 'ask',
      stageLabel: 'Ask',
      cause: 'system',
      nodeId: null,
      attempt: null,
    })
    expect(page.total).toBe(await summaryCalls(queries, scope))
    expect(page.scope.only).toEqual({ kind: 'stage', key: 'ask', label: 'Ask' })

    const author = { ...capability, onlyKind: 'stage', only: 'a' }
    const executions = await callsOf(queries, author)
    // Newest first; the rerun is the second execution of its node.
    expect(executions.items.map((row) => [row.id, row.cause, row.nodeId, row.attempt])).toEqual([
      ['c-a2', 'clarify-rerun', 'a', 2],
      ['c-a', 'first', 'a', 1],
    ])
    expect(executions.total).toBe(await summaryCalls(queries, author))
  })

  test('only system work: system calls without a node run and the platform’s sessions', async () => {
    const queries = observationOf(ledger())
    const scope = { ...capability, onlyKind: 'cause', only: 'system' }
    const page = await callsOf(queries, scope)
    expect(page.items.map((row) => row.id).sort()).toEqual(['c-cp', 'c-mr', 'f1', 'f2', 's-mem'])
    expect(page.total).toBe(5)
    expect(page.total).toBe(await summaryCalls(queries, scope))
    expect(page.items.find((row) => row.id === 'c-cp')).toMatchObject({
      stageKey: 'system:commit-push',
      cause: 'system',
      nodeId: '__commit_push__:main',
      attempt: 1,
    })
    expect(page.items.find((row) => row.id === 's-mem')).toMatchObject({
      stageKey: 'system:other',
      cause: 'system',
    })

    for (const [kind, ids] of [
      ['commit-push', ['c-cp']],
      ['merge-resolve', ['c-mr']],
      ['clarify-followup', ['f1', 'f2']],
      ['memory-distill', ['s-mem']],
    ] as const) {
      const kindScope = { ...capability, onlyKind: 'system', only: kind }
      const kindPage = await callsOf(queries, kindScope)
      expect([kind, kindPage.items.map((row) => row.id).sort()]).toEqual([kind, [...ids]])
      expect([kind, kindPage.total]).toEqual([kind, await summaryCalls(queries, kindScope)])
    }
  })

  test('"everything" merges the calls that belong to no task, newest first', async () => {
    const queries = observationOf(ledger())
    const scope = { onlyKind: 'cause', only: 'system' }
    const page = await callsOf(queries, scope)
    expect(page.total).toBe(7)
    expect(page.total).toBe(await summaryCalls(queries, scope))
    expect(page.items.slice(0, 2).map((row) => [row.id, row.unit, row.cause])).toEqual([
      ['d2', null, 'system'],
      ['d1', null, 'system'],
    ])
    // Without a filter, every call of the scope.
    const every = await callsOf(queries, {})
    expect(every.total).toBe(9)
    expect(every.total).toBe(await summaryCalls(queries, {}))
  })

  test('the platform type: its calls paged, and one kind of system work', async () => {
    const queries = observationOf({
      callRows: Array.from({ length: 55 }, (_, index) =>
        callRow({
          id: `pc-${String(index).padStart(2, '0')}`,
          purpose: 'system',
          systemKind: index % 5 === 0 ? 'intent' : 'memory-distill',
          startedAt: (index + 1) * H,
          input: 1,
          costNano: 10,
        }),
      ),
    })
    const first = await callsOf(queries, { type: 'platform' })
    expect(first).toMatchObject({ total: 55, page: 1, pageSize: 50 })
    expect(first.items).toHaveLength(50)
    expect(first.items[0]!.id).toBe('pc-54')
    const second = await callsOf(queries, { type: 'platform', page: 2 })
    expect(second.items).toHaveLength(5)
    expect(new Set([...first.items, ...second.items].map((row) => row.id)).size).toBe(55)
    expect(first.total).toBe(await summaryCalls(queries, { type: 'platform' }))
    const intent = await callsOf(queries, { type: 'platform', capability: 'intent' })
    expect(intent.total).toBe(11)
    expect(intent.items.every((row) => row.systemKind === 'intent' && row.unit === null)).toBe(true)
  })

  test('one unit’s calls, in the order they ran, with the same filters', async () => {
    const queries = observationOf(ledger())
    const page = await queries.unitCalls(admin, { type: 'workflow', unitId: 'Q' }, { page: 1 })
    if (page === null || 'redirect' in page) throw new Error('the unit was expected')
    expect(page.items.map((row) => row.id)).toEqual([
      'c-a',
      'f1',
      'c-a2',
      'f2',
      'c-cp',
      'c-mr',
      's-mem',
    ])
    expect(page.scope).toMatchObject({
      type: 'workflow',
      capability: { type: 'workflow', id: 'wf-q', name: 'Questions', deleted: false },
      unit: { type: 'workflow', id: 'Q', name: 'task Q', taskId: 'Q' },
    })
    const ask = await queries.unitCalls(
      admin,
      { type: 'workflow', unitId: 'Q' },
      { page: 1, onlyKind: 'stage', only: 'ask' },
    )
    if (ask === null || 'redirect' in ask) throw new Error('the unit was expected')
    expect(ask.items.map((row) => row.id)).toEqual(['f1'])
    await expect(
      queries.unitCalls(
        admin,
        { type: 'workflow', unitId: 'Q' },
        { page: 1, onlyKind: 'origin', only: 'manual' },
      ),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'only-not-allowed' } })
  })

  /** The calls of one unit under one filter, and what its own view counts for the same filter. */
  const unitCallsOf = async (
    queries: ObservationQueries,
    params: { readonly type: 'workflow' | 'digital-employee'; readonly unitId: string },
    only: { readonly onlyKind: 'stage' | 'cause' | 'system'; readonly only: string },
  ) => {
    const page = await queries.unitCalls(admin, params, { page: 1, ...only })
    const detail = await queries.unit(admin, params, only)
    if (page === null || 'redirect' in page || detail === null || 'redirect' in detail)
      throw new Error('the unit was expected')
    return { page, counted: detail.totals.calls }
  }

  test('only the stage of other system work: the calls without a node run the facts place there', async () => {
    const queries = observationOf(ledger())
    const scope = { ...capability, onlyKind: 'stage', only: 'system:other' }
    const page = await callsOf(queries, scope)
    // Memory extraction beside the graph, and the follow-up call that fell into no round.
    expect(page.items.map((row) => [row.id, row.stageKey, row.cause])).toEqual([
      ['s-mem', 'system:other', 'system'],
      ['f2', 'system:other', 'system'],
    ])
    expect(page.total).toBe(2)
    expect(page.total).toBe(await summaryCalls(queries, scope))

    // One unit, the same filter: its calls in the order they ran, as many as it counts.
    const unit = await unitCallsOf(
      queries,
      { type: 'workflow', unitId: 'Q' },
      { onlyKind: 'stage', only: 'system:other' },
    )
    expect(unit.page.items.map((row) => row.id)).toEqual(['f2', 's-mem'])
    expect(unit.page.total).toBe(unit.counted)
  })

  test('every row of every part breakdown: the call table holds the calls the summary counts', async () => {
    const queries = observationOf(ledger())
    const summary = await summaryOf(queries, capability)
    let checked = 0
    for (const dimension of ['stage', 'agent', 'model', 'cause', 'system'] as const) {
      const breakdown = summary.breakdowns[dimension]
      expect([dimension, breakdown === undefined]).toEqual([dimension, false])
      for (const row of breakdown!.rows) {
        const scope = { ...capability, onlyKind: dimension, only: row.key }
        const counted = await summaryCalls(queries, scope)
        expect([dimension, row.key, (await callsOf(queries, scope)).total]).toEqual([
          dimension,
          row.key,
          counted,
        ])
        checked++
      }
    }
    // Stages a, ask, the two sessions and other system work at least; three causes; four kinds.
    expect(checked).toBeGreaterThanOrEqual(5 + 1 + 1 + 3 + 4)
  })

  test('a case: the system work of its internal host task without a node run is on the work item', async () => {
    const queries = observationOf({
      cases: [{ row: caseRow({ caseId: 'K', createdAt: 20 * H }) }],
      rounds: [
        employeeRound({
          caseId: 'K',
          roundId: 'rk',
          workItemRef: 'implement',
          createdAt: 20 * H,
          settledAt: 22 * H,
        }),
      ],
      hostTasks: [{ roundId: 'rk', taskId: 'HK' }],
      callSlices: [
        callSlice({ taskId: 'HK', nodeRunId: 'hk-1', input: 10, costNano: 100 }),
        callSlice({
          taskId: 'HK',
          purpose: 'system',
          systemKind: 'memory-distill',
          input: 2,
          costNano: 20,
        }),
      ],
      callRows: [
        callRow({
          id: 'k-work',
          taskId: 'HK',
          nodeRunId: 'hk-1',
          startedAt: 20.5 * H,
          input: 10,
          costNano: 100,
        }),
        callRow({
          id: 'k-mem',
          taskId: 'HK',
          purpose: 'system',
          systemKind: 'memory-distill',
          startedAt: 21 * H,
          input: 2,
          costNano: 20,
        }),
      ],
    })
    const employee = { type: 'digital-employee', capability: 'emp-1' } as const
    const scope = { ...employee, onlyKind: 'stage', only: 'implement' }
    const page = await callsOf(queries, scope)
    expect(page.items.map((row) => [row.id, row.stageKey, row.cause])).toEqual([
      ['k-mem', 'implement', 'system'],
      ['k-work', 'implement', 'first'],
    ])
    expect(page.total).toBe(2)
    expect(page.total).toBe(await summaryCalls(queries, scope))
    for (const only of [
      { onlyKind: 'cause', only: 'system' },
      { onlyKind: 'cause', only: 'first' },
      { onlyKind: 'system', only: 'memory-distill' },
    ] as const) {
      const filtered = { ...employee, ...only }
      expect([only.only, (await callsOf(queries, filtered)).total]).toEqual([
        only.only,
        await summaryCalls(queries, filtered),
      ])
    }

    const unit = await unitCallsOf(
      queries,
      { type: 'digital-employee', unitId: 'K' },
      { onlyKind: 'stage', only: 'implement' },
    )
    expect(unit.page.items.map((row) => row.id)).toEqual(['k-work', 'k-mem'])
    expect(unit.page.total).toBe(unit.counted)
  })

  test('a task call without a node run, and a task call on a session’s node run', async () => {
    const queries = observationOf({
      tasks: [
        workflowTask({ taskId: 'L', subjectId: 'wf-l', startedAt: 10 * H, finishedAt: 13 * H }),
      ],
      definitions: new Map([
        ['L', workflowDefinition([{ id: 'a', kind: 'agent-single', title: 'Author' }])],
      ]),
      nodeRuns: [
        nodeRun({
          taskId: 'L',
          nodeRunId: 'l-a',
          nodeId: 'a',
          seq: 1,
          startedAt: 10 * H,
          finishedAt: 11 * H,
        }),
        nodeRun({
          taskId: 'L',
          nodeRunId: 'l-cp',
          nodeId: '__commit_push__:main',
          rerunCause: 'commit-push-session',
          seq: 2,
          startedAt: 12 * H,
          finishedAt: 12.1 * H,
        }),
      ],
      callSlices: [
        callSlice({ taskId: 'L', nodeRunId: 'l-a', input: 10, costNano: 100 }),
        callSlice({ taskId: 'L', input: 3, costNano: 30 }),
        // The recorder writes a session's calls as system work of its kind; this one was not.
        callSlice({ taskId: 'L', nodeRunId: 'l-cp', input: 4, costNano: 40 }),
      ],
      callRows: [
        callRow({ id: 'l-work', taskId: 'L', nodeRunId: 'l-a', startedAt: 10 * H, input: 10 }),
        callRow({ id: 'l-loose', taskId: 'L', startedAt: 11.5 * H, input: 3 }),
        callRow({ id: 'l-session', taskId: 'L', nodeRunId: 'l-cp', startedAt: 12 * H, input: 4 }),
      ],
      workflowNames: new Map([['wf-l', 'Loose']]),
    })
    const flow = { type: 'workflow', capability: 'wf-l' } as const
    const listed = async (only: { readonly onlyKind: string; readonly only: string }) => {
      const scope = { ...flow, ...only }
      const page = await callsOf(queries, scope)
      expect([only.only, page.total]).toEqual([only.only, await summaryCalls(queries, scope)])
      return page.items.map((row) => [row.id, row.stageKey, row.cause])
    }
    // A task call without a node run is on the stage of the unattributed, as a first execution.
    expect(await listed({ onlyKind: 'stage', only: 'unattributed' })).toEqual([
      ['l-loose', 'unattributed', 'first'],
    ])
    expect(await listed({ onlyKind: 'cause', only: 'first' })).toEqual([
      ['l-loose', 'unattributed', 'first'],
      ['l-work', 'a', 'first'],
    ])
    // A call made for the session is the session's system work, as the facts count it.
    expect(await listed({ onlyKind: 'system', only: 'commit-push' })).toEqual([
      ['l-session', 'system:commit-push', 'system'],
    ])
    expect(await listed({ onlyKind: 'cause', only: 'system' })).toEqual([
      ['l-session', 'system:commit-push', 'system'],
    ])
  })
})
