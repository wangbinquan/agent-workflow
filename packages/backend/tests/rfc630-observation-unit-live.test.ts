// RFC-630 design §7 (units/:type/:unitId, live) / §13.1 "装配" and "路由"
// (design/RFC-630-observability-scope-aspect-navigation) — one unit and "right now", over
// in-memory facts. Locks:
//   - one unit: not found for a task the viewer may not see, of another type than asked, and for
//     the host task of an agent or script action (no unit and part of none); the internal host
//     task of a case's round redirects to its case (named by the launch context, or found
//     through the round); a workflow a case runs as a tool answers like any workflow task; the
//     detail carries its own measures, the tasks it started (by reference), its course with
//     the children of a call node, every gate round (inherited ones marked with their task),
//     alerts open first, recovery events and operations; a member gets no decider or actor;
//   - "right now": a running parent whose child waits for a review counts one running and one
//     waiting and lists the round once; a delivery waits on the member it is assigned to, any
//     other round on the unit's owner, nobody for a member; the interrupted count is the
//     interrupted list; a part filter is refused; alerts follow one rule in every scope
//     (implementation gate, finding A3): the unresolved alerts on a visible unit of the scope are
//     counted and listed, newest first; an alert on a task that is no unit (deleted, gone) is in
//     neither.
//   - RFC-633 (design §8.6, proposal AC-1): no limit is left — every unfinished unit counts,
//     every unresolved alert counts, and the waiting rounds and the alerts are listed a page at a
//     time (`waiting` and `alerts` are pages with their totals); nothing says `truncated`.
import { describe, expect, test } from 'bun:test'
import {
  ObservationLiveQuerySchema,
  ObservationUnitsQuerySchema,
  type ObservationLive,
  type ObservationUnitDetail,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import type { ActualSpend } from '@/modules/run-observability/application/process/actualSpend'
import type {
  ObservationQueries,
  ObservationRedirect,
} from '@/modules/run-observability/application/process/observationApi'
import { createObservationQueries } from '@/modules/run-observability/application/process/observationQueries'
import {
  alertRow,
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

const admin = person('admin', 'admin')
const alice = person('alice', 'user')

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

async function detailOf(
  queries: ObservationQueries,
  params: Parameters<ObservationQueries['unit']>[1],
  query: Parameters<ObservationQueries['unit']>[2] = {},
  actor: Actor = admin,
): Promise<ObservationUnitDetail> {
  const detail = await queries.unit(actor, params, query)
  if (detail === null || 'redirect' in detail) throw new Error('the unit was expected')
  return detail
}

describe('RFC-630 one unit', () => {
  /**
   * P (wf-a) started C (wf-c) through a call node; C was reviewed. B is Bob's. Case K1 ran its
   * internal host task H1, a second internal host H2 whose launch context names no case, and
   * workflow T1 as a tool. A1 is the host of an action: it has a round reference and no case.
   */
  const world = (): Partial<FakeProcessData> => ({
    tasks: [
      workflowTask({ taskId: 'P', subjectId: 'wf-a', startedAt: 10 * H, finishedAt: 20 * H }),
      workflowTask({
        taskId: 'C',
        subjectId: 'wf-c',
        origin: 'subtask',
        startedAt: 11 * H,
        finishedAt: 15 * H,
      }),
      workflowTask({ taskId: 'B', subjectId: 'wf-a', ownerUserId: 'bob', startedAt: 30 * H }),
      workflowTask({
        taskId: 'T1',
        subjectId: 'wf-tool',
        origin: 'digital-employee',
        startedAt: 41 * H,
        finishedAt: 43 * H,
      }),
    ],
    cases: [
      { row: caseRow({ caseId: 'K1', createdAt: 40 * H, state: 'terminal', terminalAt: 45 * H }) },
    ],
    rounds: [
      employeeRound({ caseId: 'K1', roundId: 'r1', workItemRef: 'review', createdAt: 40 * H }),
      employeeRound({ caseId: 'K1', roundId: 'r2', workItemRef: 'fix', createdAt: 41 * H }),
      employeeRound({ caseId: 'K1', roundId: 'r3', workItemRef: 'implement', createdAt: 42 * H }),
    ],
    hostTasks: [
      { roundId: 'r1', taskId: 'H1' },
      { roundId: 'r2', taskId: 'H2', caseId: null },
      { roundId: 'r3', taskId: 'T1', subjectKind: 'workflow' },
      { roundId: 'action-1', taskId: 'A1', caseId: null },
    ],
    descendants: [{ unitTaskId: 'P', taskId: 'C', callNodeId: 'call', callNodeRunId: 'p-call' }],
    definitions: new Map([
      [
        'P',
        workflowDefinition([
          { id: 'design', kind: 'agent-single', title: 'Design' },
          { id: 'call', kind: 'call-workflow', title: 'Delegate' },
        ]),
      ],
    ]),
    nodeRuns: [
      nodeRun({
        taskId: 'P',
        nodeRunId: 'p-n1',
        nodeId: 'design',
        startedAt: 10 * H,
        finishedAt: 11 * H,
      }),
      nodeRun({
        taskId: 'P',
        nodeRunId: 'p-call',
        nodeId: 'call',
        startedAt: 11 * H,
        finishedAt: 15 * H,
      }),
      nodeRun({
        taskId: 'C',
        nodeRunId: 'c-n1',
        nodeId: 'draft',
        startedAt: 11 * H,
        finishedAt: 12 * H,
      }),
    ],
    callSlices: [
      callSlice({ taskId: 'P', nodeRunId: 'p-n1', input: 100, costNano: 1_000 }),
      callSlice({ taskId: 'C', nodeRunId: 'c-n1', input: 50, costNano: 500 }),
      callSlice({ taskId: 'H1', input: 30, costNano: 300 }),
      callSlice({ taskId: 'T1', input: 70, costNano: 700 }),
    ],
    gateRounds: [
      gateRound({
        taskId: 'P',
        stageNodeId: 'design',
        relatedNodeId: 'design',
        gateNodeRunId: 'p-review',
        openedAt: 10.5 * H,
        closedAt: 10.8 * H,
        deciderUserId: 'bob',
      }),
      gateRound({
        taskId: 'C',
        stageNodeId: 'check',
        relatedNodeId: 'draft',
        gateNodeRunId: 'c-review',
        openedAt: 12 * H,
        closedAt: 13 * H,
        deciderUserId: 'bob',
      }),
    ],
    operations: [
      {
        action: 'task.resume',
        subjectKind: 'task',
        subjectId: 'P',
        actorUserId: 'alice',
        firstAt: 16 * H,
        lastAt: 16 * H,
      },
    ],
    alerts: [
      alertRow({ id: 'al-res', taskId: 'P', detectedAt: 12 * H, resolvedAt: 13 * H }),
      alertRow({ id: 'al-open', taskId: 'P', detectedAt: 11 * H }),
    ],
    recoveryEvents: [
      {
        id: 're-2',
        taskId: 'P',
        nodeRunId: null,
        kind: 'limit-cancel',
        actor: 'system',
        reason: null,
        at: 18 * H,
      },
      {
        id: 're-1',
        taskId: 'P',
        nodeRunId: 'p-n1',
        kind: 'auto-resume',
        actor: 'system',
        reason: null,
        at: 17 * H,
      },
    ],
    identities: [
      { id: 'alice', username: 'alice', displayName: 'Alice' },
      { id: 'bob', username: 'bob', displayName: 'Bob' },
    ],
    workflowNames: new Map([
      ['wf-a', 'Flow A'],
      ['wf-c', 'Flow C'],
      ['wf-tool', 'Tool flow'],
    ]),
  })

  test('not found: a task the viewer may not see, another type, the host of an action', async () => {
    const queries = observationOf(world())
    expect(await queries.unit(alice, { type: 'workflow', unitId: 'B' }, {})).toBeNull()
    expect(await queries.unit(admin, { type: 'workgroup', unitId: 'P' }, {})).toBeNull()
    expect(await queries.unit(admin, { type: 'agent', unitId: 'P' }, {})).toBeNull()
    expect(await queries.unit(admin, { type: 'workflow', unitId: 'A1' }, {})).toBeNull()
    expect(await queries.unit(admin, { type: 'workflow', unitId: 'missing' }, {})).toBeNull()
    expect(
      await queries.unit(admin, { type: 'digital-employee', unitId: 'missing' }, {}),
    ).toBeNull()
    expect(
      await queries.unitCalls(admin, { type: 'workflow', unitId: 'A1' }, { page: 1 }),
    ).toBeNull()
  })

  test('the internal host task of a round is observed through its case', async () => {
    const queries = observationOf(world())
    const toCase: ObservationRedirect = { redirect: { type: 'digital-employee', unitId: 'K1' } }
    expect(await queries.unit(admin, { type: 'workflow', unitId: 'H1' }, {})).toEqual(toCase)
    // Its launch context names no case: the round does.
    expect(await queries.unit(admin, { type: 'workflow', unitId: 'H2' }, {})).toEqual(toCase)
    expect(await queries.unitCalls(admin, { type: 'workflow', unitId: 'H1' }, { page: 1 })).toEqual(
      toCase,
    )
  })

  test('a workflow a case runs as a tool answers like any workflow task', async () => {
    const queries = observationOf(world())
    const tool = await detailOf(queries, { type: 'workflow', unitId: 'T1' })
    expect(tool.scope).toEqual({
      type: 'workflow',
      capability: { type: 'workflow', id: 'wf-tool', name: 'Tool flow', deleted: false },
      unit: { type: 'workflow', id: 'T1', name: 'task T1', taskId: 'T1' },
      only: null,
    })
    expect(tool.unit).toMatchObject({ unitId: 'T1', origin: 'digital-employee', costNano: 700 })
    expect(tool.totals.costNano).toBe(700)

    // The case lists it among what it started; its own cost is its internal host's.
    const employee = await detailOf(queries, { type: 'digital-employee', unitId: 'K1' })
    expect(employee.totals.costNano).toBe(300)
    expect(employee.invoked?.units).toEqual([
      {
        type: 'workflow',
        id: 'T1',
        name: 'task T1',
        capabilityName: 'Tool flow',
        tokens: 70,
        costNano: 700,
        unpriced: false,
      },
    ])
    expect(employee.scope.unit).toEqual({
      type: 'digital-employee',
      id: 'K1',
      name: 'case K1',
      taskId: null,
    })
  })

  test('the detail of a task: its own numbers, its course, its rounds, alerts and recovery', async () => {
    const queries = observationOf(world())
    const detail = await detailOf(queries, { type: 'workflow', unitId: 'P' })
    expect(detail).toMatchObject({ grain: 'unit', runsAre: 'executions', viewerScope: 'all' })
    expect(detail.totals.costNano).toBe(1_000)
    expect(detail.invoked).toMatchObject({
      tasks: 1,
      costNano: 500,
      units: [
        {
          type: 'workflow',
          id: 'C',
          name: 'task C',
          capabilityName: 'Flow C',
          tokens: 50,
          costNano: 500,
        },
      ],
    })
    // The call node's line names the task it started.
    expect(detail.timeline.find((stage) => stage.key === 'call')?.children).toEqual([
      { type: 'workflow', id: 'C', name: 'task C' },
    ])
    expect(detail.timeline.find((stage) => stage.key === 'design')?.label).toBe('Design')
    // Its own review, and the child's marked as the child's.
    expect(
      detail.gateRounds.map((round) => [round.stageKey, round.inherited, round.child?.id ?? null]),
    ).toEqual([
      ['design', false, null],
      ['call', true, 'C'],
    ])
    expect(detail.gateRounds[0]!.deciderUserId).toBe('bob')
    expect(detail.totals.gates.find((gate) => gate.kind === 'review')?.rounds).toBe(1)
    expect(detail.alerts.map((alert) => alert.id)).toEqual(['al-open', 'al-res'])
    expect(detail.alerts[0]).toMatchObject({
      unit: { type: 'workflow', id: 'P', name: 'task P' },
      capabilityName: 'Flow A',
      resolvedAt: null,
    })
    expect(detail.recovery).toEqual([
      { kind: 'auto-resume', at: 17 * H },
      { kind: 'limit-cancel', at: 18 * H },
    ])
    expect(detail.operations).toEqual([
      { action: 'task.resume', actorUserId: 'alice', firstAt: 16 * H, lastAt: 16 * H },
    ])
    expect(detail.identities.map((identity) => identity.id).sort()).toEqual(['alice', 'bob'])
    expect(Object.keys(detail.breakdowns).sort()).toEqual([
      'agent',
      'cause',
      'model',
      'stage',
      'system',
    ])
    expect(detail.unit).toMatchObject({ unitId: 'P', type: 'workflow', costNano: 1_000 })
  })

  test('one part of the unit; filters of whole runs are refused here', async () => {
    const queries = observationOf(world())
    const design = await detailOf(
      queries,
      { type: 'workflow', unitId: 'P' },
      { onlyKind: 'stage', only: 'design' },
    )
    expect(design).toMatchObject({ grain: 'part', runsAre: 'executions' })
    expect(design.scope.only).toEqual({ kind: 'stage', key: 'design', label: 'Design' })
    expect(design.timeline.map((stage) => stage.key)).toEqual(['design'])
    expect(design.invoked).toBeNull()
    expect(Object.keys(design.breakdowns).sort()).toEqual(['agent', 'cause', 'model', 'system'])
    await expect(
      queries.unit(
        admin,
        { type: 'workflow', unitId: 'P' },
        { onlyKind: 'origin', only: 'manual' },
      ),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'only-not-allowed' } })
    await expect(
      queries.unit(admin, { type: 'workflow', unitId: 'P' }, { onlyKind: 'model', only: 'x' }),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'only-invalid' } })
  })

  test('a member sees its own unit without deciders, actors or identities', async () => {
    const queries = observationOf(world())
    const mine = await detailOf(queries, { type: 'workflow', unitId: 'P' }, {}, alice)
    expect(mine.viewerScope).toBe('own')
    expect(mine.unit.ownerUserId).toBeNull()
    expect(mine.gateRounds.every((round) => round.deciderUserId === null)).toBe(true)
    expect(mine.operations.every((operation) => operation.actorUserId === null)).toBe(true)
    expect(mine.identities).toEqual([])
  })
})

describe('RFC-630 right now', () => {
  const liveOf = async (
    queries: ObservationQueries,
    over: Record<string, unknown> = {},
    actor: Actor = admin,
  ): Promise<ObservationLive> => {
    const live = await queries.live(actor, ObservationLiveQuerySchema.parse(over))
    if (live === null) throw new Error('the scope was expected to exist')
    return live
  }

  /**
   * Pl runs and started Cl, which waits for a review; Il is interrupted; workgroup task Wl waits
   * for Carol to deliver; Xl was deleted while it ran. Alerts: one on Pl, one on Cl, one resolved,
   * one on a task that is gone, one on the deleted task.
   */
  const world = (): Partial<FakeProcessData> => ({
    tasks: [
      workflowTask({
        taskId: 'Pl',
        subjectId: 'wf-a',
        status: 'running',
        startedAt: 10 * H,
        finishedAt: null,
      }),
      workflowTask({
        taskId: 'Cl',
        subjectId: 'wf-c',
        status: 'awaiting_review',
        origin: 'subtask',
        startedAt: 11 * H,
        finishedAt: null,
      }),
      workflowTask({ taskId: 'Il', subjectId: 'wf-a', status: 'interrupted', startedAt: 9 * H }),
      {
        kind: 'workgroup',
        row: taskUnit({
          taskId: 'Wl',
          subjectId: 'wg-1',
          subjectName: 'Squad',
          engineKind: 'workgroup-turns',
          status: 'running',
          startedAt: 12 * H,
          finishedAt: null,
        }),
      },
      // Long finished: not "right now".
      workflowTask({ taskId: 'Dl', subjectId: 'wf-a', startedAt: 1 * H, finishedAt: 2 * H }),
      // Deleted: no unit, still in the lineage.
      {
        ...workflowTask({
          taskId: 'Xl',
          subjectId: 'wf-a',
          status: 'running',
          startedAt: 5 * H,
          finishedAt: null,
        }),
        deleted: true,
      },
    ],
    descendants: [{ unitTaskId: 'Pl', taskId: 'Cl', callNodeId: 'call', callNodeRunId: 'pl-call' }],
    definitions: new Map([
      [
        'Cl',
        workflowDefinition([
          { id: 'draft', kind: 'agent-single', title: 'Draft' },
          { id: 'check', kind: 'review', title: 'Check' },
        ]),
      ],
    ]),
    gateRounds: [
      gateRound({
        taskId: 'Cl',
        stageNodeId: 'check',
        relatedNodeId: 'draft',
        gateNodeRunId: 'cl-review',
        openedAt: 12 * H,
        closedAt: null,
        outcome: null,
      }),
    ],
    rosters: [
      {
        taskId: 'Wl',
        mode: 'free_collab',
        leaderMemberId: null,
        members: [
          {
            id: 'm-h',
            memberType: 'human',
            displayName: 'Carol',
            agentId: null,
            agentName: null,
            userId: 'carol',
            roleNote: null,
          },
        ],
        maxRounds: null,
        pauseReason: null,
        configRevision: 1,
        planRejections: 0,
      },
    ],
    assignments: [
      {
        taskId: 'Wl',
        assignmentId: 'as-1',
        round: 1,
        source: 'leader',
        assigneeMemberId: 'm-h',
        status: 'open',
        createdAt: 13 * H,
        updatedAt: 13 * H,
        deliveredAt: null,
        deliveredByUserId: null,
      },
    ],
    alerts: [
      alertRow({ id: 'al-pl', taskId: 'Pl', detectedAt: 20 * H }),
      alertRow({ id: 'al-cl', taskId: 'Cl', detectedAt: 21 * H }),
      alertRow({ id: 'al-done', taskId: 'Cl', detectedAt: 19 * H, resolvedAt: 22 * H }),
      alertRow({ id: 'al-gone', taskId: 'no-such-task', detectedAt: 23 * H }),
      alertRow({ id: 'al-del', taskId: 'Xl', detectedAt: 24 * H }),
    ],
    identities: [
      { id: 'alice', username: 'alice', displayName: 'Alice' },
      { id: 'carol', username: 'carol', displayName: 'Carol' },
    ],
    workflowNames: new Map([
      ['wf-a', 'Flow A'],
      ['wf-c', 'Flow C'],
    ]),
  })

  test('a running parent and its child waiting for a review: one each, the round listed once', async () => {
    const queries = observationOf(world())
    const live = await liveOf(queries)
    expect(live.counts).toEqual({ running: 1, waiting: 2, interrupted: 1, openAlerts: 2 })
    expect('truncated' in live).toBe(false)
    expect(live.longestWaitMs).toBe(NOW - 12 * H)
    expect(live.waiting).toMatchObject({ total: 2, page: 1, pageSize: 50 })
    expect(
      live.waiting.items.map((row) => [
        row.unit.id,
        row.kind,
        row.stageKey,
        row.stageLabel,
        row.handlerUserId,
      ]),
    ).toEqual([
      ['Cl', 'review', 'check', 'Check', 'alice'],
      // A delivery waits on the member it is assigned to.
      ['Wl', 'delivery', 'member:m-h', 'Carol', 'carol'],
    ])
    expect(live.waiting.items[0]).toMatchObject({
      capability: { type: 'workflow', id: 'wf-c', name: 'Flow C', deleted: false },
      since: 12 * H,
      ordinal: 1,
    })
    expect(live.identities.map((identity) => identity.id).sort()).toEqual(['alice', 'carol'])
  })

  test('the interrupted count is the interrupted list', async () => {
    const queries = observationOf(world())
    const live = await liveOf(queries)
    const list = await queries.units(
      admin,
      ObservationUnitsQuerySchema.parse({ from: 0, to: 1_000 * H, status: 'interrupted' }),
    )
    expect(list!.items.map((row) => row.unitId)).toEqual(['Il'])
    expect(live.counts.interrupted).toBe(list!.total)
    const waiting = await queries.units(
      admin,
      ObservationUnitsQuerySchema.parse({ from: 0, to: 1_000 * H, status: 'waiting' }),
    )
    expect(live.counts.waiting).toBe(waiting!.total)
  })

  test('a member: no handler, no identities; its own units only', async () => {
    const queries = observationOf(world())
    const live = await liveOf(queries, {}, alice)
    expect(live.viewerScope).toBe('own')
    expect(live.waiting.items.map((row) => row.unit.id)).toEqual(['Cl', 'Wl'])
    expect(live.waiting.items.every((row) => row.handlerUserId === null)).toBe(true)
    // Without per-person detail every human member is one row.
    expect(live.waiting.items[1]!.stageKey).toBe('member-human')
    expect(live.identities).toEqual([])
    // The alerts on the units it may see, the same rule as for everybody.
    expect(live.counts.openAlerts).toBe(2)
    expect(live.alerts.items).toHaveLength(2)
    expect(live.alerts.total).toBe(2)
  })

  test('alerts: one set for the count and the list, in every scope', async () => {
    const queries = observationOf(world())
    const all = await liveOf(queries)
    // Neither the alert on a task that is gone nor the one on the deleted task: no unit holds them.
    expect(all.alerts.items.map((alert) => alert.id)).toEqual(['al-cl', 'al-pl'])
    expect(all.counts.openAlerts).toBe(all.alerts.total)
    expect(all.alerts.total).toBe(all.alerts.items.length)
    const flow = await liveOf(queries, { type: 'workflow', capability: 'wf-a' })
    expect(flow.alerts.items.map((alert) => alert.id)).toEqual(['al-pl'])
    expect(flow.counts.openAlerts).toBe(1)
    expect(flow.alerts.items[0]).toMatchObject({
      unit: { type: 'workflow', id: 'Pl', name: 'task Pl' },
      capabilityName: 'Flow A',
    })
    expect(flow.counts).toMatchObject({ running: 1, waiting: 0, interrupted: 1 })
    const group = await liveOf(queries, { type: 'workgroup' })
    expect(group.counts).toEqual({ running: 0, waiting: 1, interrupted: 0, openAlerts: 0 })
    expect(group.alerts).toEqual({ items: [], total: 0, page: 1, pageSize: 50 })
  })

  // RFC-633 (design §8.6): RFC-630 considered the newest 500 unresolved alerts and listed 50;
  // every one counts now, and every one is listed, a page at a time, the oldest on the last page.
  test('every unresolved alert counts and is listed a page at a time, past the old limits', async () => {
    const open = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        workflowTask({
          taskId: `a-${String(index).padStart(3, '0')}`,
          subjectId: index % 2 === 0 ? 'wf-even' : 'wf-odd',
          status: 'running',
          startedAt: (index + 1) * 1_000,
          finishedAt: null,
        }),
      )
    const alerts = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        alertRow({
          id: `al-${String(index).padStart(3, '0')}`,
          taskId: `a-${String(index).padStart(3, '0')}`,
          detectedAt: (index + 1) * 1_000,
        }),
      )
    const many = observationOf({ tasks: open(501), alerts: alerts(501) })
    const all = await liveOf(many)
    expect('truncated' in all).toBe(false)
    expect(all.counts.openAlerts).toBe(501)
    expect(all.alerts).toMatchObject({ total: 501, page: 1, pageSize: 50 })
    // The first page is the newest fifty.
    expect(all.alerts.items).toHaveLength(50)
    expect(all.alerts.items[0]!.id).toBe('al-500')
    // The last page holds the oldest, which RFC-630 did not consider.
    const last = await liveOf(many, { alertsPage: Math.ceil(501 / 50) })
    expect(last.alerts.items.map((alert) => alert.id)).toEqual(['al-000'])
    expect(last.alerts.total).toBe(501)
    // In a narrower scope alike: a-000 … a-500 even are 251 tasks, every one of them counted.
    const even = await liveOf(many, { type: 'workflow', capability: 'wf-even' })
    expect(even.counts.openAlerts).toBe(251)
    expect(even.alerts.total).toBe(251)
    expect(even.alerts.items.every((alert) => Number(alert.id.slice(3)) % 2 === 0)).toBe(true)
  })

  // RFC-633 (design §8.6): RFC-630 kept 500 unfinished units of each phase and flagged the rest;
  // every one counts now.
  test('every unfinished unit of both phases counts, past the old limit; a part filter has no "right now"', async () => {
    const queries = observationOf({
      tasks: [
        ...Array.from({ length: 501 }, (_, index) =>
          workflowTask({
            taskId: `o-${String(index).padStart(3, '0')}`,
            status: 'running',
            startedAt: (index + 1) * 1_000,
            finishedAt: null,
          }),
        ),
        ...Array.from({ length: 501 }, (_, index) =>
          workflowTask({
            taskId: `i-${String(index).padStart(3, '0')}`,
            status: 'interrupted',
            startedAt: (index + 1) * 1_000,
          }),
        ),
      ],
    })
    const live = await liveOf(queries)
    expect('truncated' in live).toBe(false)
    expect(live.counts).toMatchObject({ running: 501, waiting: 0, interrupted: 501 })
    await expect(
      queries.live(admin, ObservationLiveQuerySchema.parse({ onlyKind: 'agent', only: 'agent-1' })),
    ).rejects.toMatchObject({ category: 'validation', details: { reason: 'live-part' } })
    // Calls that belong to no task have nothing "right now".
    expect(await liveOf(queries, { type: 'platform' })).toMatchObject({
      counts: { running: 0, waiting: 0, interrupted: 0, openAlerts: 0 },
      waiting: { items: [], total: 0 },
      alerts: { items: [], total: 0 },
    })
  })
})
