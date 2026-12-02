// RFC-633: the in-memory fact sources (`helpers/processMetricsFakes.ts`) answer the statistics
// projection's reads the way the real adapters do (rfc633-process-task-facts.test.ts and
// rfc633-process-employee-facts.test.ts lock those on both providers): no viewer, a deleted unit is
// gone, ids in byte order, keyset cursors that are strict, a limit with no room reads nothing, and the
// id batch rule. Tests of the projection built on these fakes can trust these answers.
import { describe, expect, test } from 'bun:test'
import { PROCESS_FACT_ID_BATCH } from '@/platform/contracts/processFacts'
import {
  caseRow,
  employeeRound,
  fakeProcessSources,
  nodeRun,
  taskUnit,
} from './helpers/processMetricsFakes'

const HOUR = 3_600_000

function seeded() {
  return fakeProcessSources({
    tasks: [
      {
        kind: 'workflow',
        row: taskUnit({
          taskId: 'f-flow',
          status: 'running',
          startedAt: 3 * HOUR,
          finishedAt: null,
        }),
        collaborators: ['bob'],
      },
      {
        kind: 'workgroup',
        row: taskUnit({
          taskId: 'f-group',
          ownerUserId: null,
          startedAt: 2 * HOUR,
          finishedAt: 20,
        }),
      },
      {
        kind: 'workflow',
        row: taskUnit({
          taskId: 'f-kid',
          status: 'interrupted',
          startedAt: 4 * HOUR,
          finishedAt: 30,
        }),
      },
      {
        kind: 'workflow',
        row: taskUnit({ taskId: 'f-gone', status: 'running', startedAt: 5 * HOUR }),
        deleted: true,
      },
    ],
    hostTasks: [
      {
        roundId: 'round-1',
        taskId: 'f-host',
        caseId: 'case-1',
        ownerUserId: 'carol',
        startedAt: HOUR,
        status: 'pending',
      },
      {
        roundId: 'round-2',
        taskId: 'f-review',
        subjectKind: 'code-round',
        caseId: null,
        ownerUserId: null,
        startedAt: 0,
        status: 'canceled',
        finishedAt: 10,
      },
    ],
    descendants: [
      { unitTaskId: 'f-flow', taskId: 'f-kid', callNodeId: 'call', callNodeRunId: 'run-1' },
      { unitTaskId: 'f-flow', taskId: 'f-grand', callNodeId: 'call', callNodeRunId: 'run-1' },
      { unitTaskId: 'f-kid', taskId: 'f-grand', callNodeId: 'inner', callNodeRunId: 'run-2' },
    ],
    cases: [
      { row: caseRow({ caseId: 'case-1', createdAt: HOUR }), members: ['dave'] },
      {
        row: caseRow({
          caseId: 'case-2',
          ownerUserId: null,
          state: 'waiting',
          createdAt: 2 * HOUR,
        }),
      },
      {
        row: caseRow({ caseId: 'case-3', state: 'terminal', terminalAt: 50, createdAt: 3 * HOUR }),
      },
      {
        row: caseRow({ caseId: 'case-4', state: 'terminal', terminalAt: 50, createdAt: 4 * HOUR }),
      },
    ],
    // The host task's round belongs to case-1: its members see the host task.
    rounds: [employeeRound({ caseId: 'case-1', roundId: 'round-1', workItemRef: 'item-1' })],
    pendingOutboxCases: ['case-1'],
  })
}

describe('RFC-633 process fact fakes', () => {
  test('task reads: lookup, viewers, ancestors, the lists and the terminal window', async () => {
    const { tasks } = seeded().sources

    const lookup = await tasks.projectionLookup(['f-review', 'f-host', 'f-gone', 'f-flow', 'none'])
    expect(lookup.map((row) => [row.taskId, row.kind])).toEqual([
      ['f-flow', 'unit'],
      ['f-host', 'employee-host'],
      ['f-review', 'other'],
    ])
    expect(lookup[1]).toEqual({
      taskId: 'f-host',
      kind: 'employee-host',
      ownerUserId: 'carol',
      startedAt: HOUR,
      status: 'pending',
      finishedAt: null,
      caseId: 'case-1',
      roundId: 'round-1',
    })
    expect(lookup[2]).toMatchObject({
      kind: 'other',
      subjectKind: 'code-round',
      status: 'canceled',
    })

    // A host task is seen by its owner and the members of its round's case, as `unit` decides.
    expect(await tasks.viewers(['f-host', 'f-flow', 'f-group'])).toEqual([
      { unitId: 'f-flow', userId: 'alice', role: 'owner' },
      { unitId: 'f-flow', userId: 'bob', role: 'collaborator' },
      { unitId: 'f-host', userId: 'carol', role: 'owner' },
      { unitId: 'f-host', userId: 'dave', role: 'collaborator' },
    ])

    expect(await tasks.ancestors(['f-grand', 'f-flow', 'none'])).toEqual([
      { taskId: 'f-grand', ancestorIds: ['f-kid', 'f-flow'] },
      { taskId: 'f-flow', ancestorIds: [] },
    ])

    expect(await tasks.page({ before: null, notBefore: HOUR, limit: 10 })).toEqual([
      { taskId: 'f-kid', startedAt: 4 * HOUR },
      { taskId: 'f-flow', startedAt: 3 * HOUR },
      { taskId: 'f-group', startedAt: 2 * HOUR },
      { taskId: 'f-host', startedAt: HOUR },
    ])
    expect(
      await tasks.page({
        before: { startedAt: 3 * HOUR, taskId: 'f-flow' },
        notBefore: 0,
        limit: 2,
      }),
    ).toEqual([
      { taskId: 'f-group', startedAt: 2 * HOUR },
      { taskId: 'f-host', startedAt: HOUR },
    ])

    expect(await tasks.runningTaskIds(10)).toEqual(['f-flow'])
    expect(await tasks.unfinishedTaskIds(null, 10)).toEqual(['f-flow', 'f-host'])
    expect(await tasks.unfinishedTaskIds('f-flow', 10)).toEqual(['f-host'])
    expect(await tasks.interruptedTaskIds(null, 10)).toEqual(['f-kid'])
    expect(await tasks.terminalBetween({ from: 10, to: 30, after: null, limit: 10 })).toEqual([
      { taskId: 'f-review', terminalAt: 10 },
      { taskId: 'f-group', terminalAt: 20 },
    ])
    expect(
      await tasks.terminalBetween({
        from: 0,
        to: 100,
        after: { at: 20, taskId: 'f-group' },
        limit: 10,
      }),
    ).toEqual([{ taskId: 'f-kid', terminalAt: 30 }])
    expect(await tasks.runningTaskIds(0)).toEqual([])
    expect(await tasks.page({ before: null, notBefore: 0, limit: -1 })).toEqual([])

    // Takeover review (2026-12-02): the reads added then, as the real adapters answer them.
    expect(await tasks.runningTaskIds(10, 'a')).toEqual(['f-flow'])
    expect(await tasks.runningTaskIds(10, 'f-flow')).toEqual([])
    // Every task row counts, whatever its kind; a deleted one does not.
    expect(await tasks.oldestStartedAt(0)).toBe(0)
    expect(await tasks.oldestStartedAt(1)).toBe(HOUR)
    expect(await tasks.oldestStartedAt(4 * HOUR + 1)).toBeNull()
  })

  test('the task of each node run', async () => {
    const { tasks } = fakeProcessSources({
      nodeRuns: [
        nodeRun({ taskId: 'f-flow', nodeRunId: 'run-a', nodeId: 'design', seq: 1 }),
        nodeRun({ taskId: 'f-kid', nodeRunId: 'run-b', nodeId: 'design', seq: 1 }),
      ],
    }).sources
    expect(await tasks.tasksOfNodeRuns(['run-b', 'run-missing', 'run-a'])).toEqual([
      { nodeRunId: 'run-a', taskId: 'f-flow' },
      { nodeRunId: 'run-b', taskId: 'f-kid' },
    ])
    expect(await tasks.tasksOfNodeRuns([])).toEqual([])
  })

  test('case reads: by id, viewers, the page, the lists, the terminal window and the outbox', async () => {
    const { employees } = seeded().sources

    expect(
      (await employees.casesByIds(['case-3', 'case-1', 'none'])).map((row) => row.caseId),
    ).toEqual(['case-1', 'case-3'])
    expect(await employees.caseViewers(['case-1', 'case-2'])).toEqual([
      { unitId: 'case-1', userId: 'alice', role: 'owner' },
      { unitId: 'case-1', userId: 'dave', role: 'member' },
    ])
    expect(await employees.casePage({ before: 'case-4', notBefore: 2 * HOUR, limit: 10 })).toEqual([
      { caseId: 'case-3', createdAt: 3 * HOUR },
      { caseId: 'case-2', createdAt: 2 * HOUR },
    ])
    expect(await employees.activeCaseIds(10)).toEqual(['case-1'])
    expect(await employees.unfinishedCaseIds(null, 10)).toEqual(['case-1', 'case-2'])
    expect(
      await employees.caseTerminalBetween({ from: 50, to: 51, after: null, limit: 10 }),
    ).toEqual([
      { caseId: 'case-3', terminalAt: 50 },
      { caseId: 'case-4', terminalAt: 50 },
    ])
    expect(
      await employees.caseTerminalBetween({
        from: 0,
        to: 100,
        after: { at: 50, caseId: 'case-3' },
        limit: 10,
      }),
    ).toEqual([{ caseId: 'case-4', terminalAt: 50 }])
    expect(await employees.outboxPending(['case-1', 'case-2'])).toEqual(new Set(['case-1']))
    expect(await employees.activeCaseIds(0)).toEqual([])

    // Takeover review (2026-12-02): the reads added then.
    expect(await employees.activeCaseIds(10, 'case-0')).toEqual(['case-1'])
    expect(await employees.activeCaseIds(10, 'case-1')).toEqual([])
    expect(await employees.oldestCaseCreatedAt(0)).toBe(HOUR)
    expect(await employees.oldestCaseCreatedAt(2 * HOUR + 1)).toBe(3 * HOUR)
    expect(await employees.oldestCaseCreatedAt(4 * HOUR + 1)).toBeNull()
  })

  test('the id batch rule', async () => {
    const { tasks, employees } = seeded().sources
    const tooMany = Array.from({ length: PROCESS_FACT_ID_BATCH + 1 }, (_, index) => `id-${index}`)
    const reads: Record<string, (ids: readonly string[]) => Promise<unknown>> = {
      projectionLookup: (ids) => tasks.projectionLookup(ids),
      viewers: (ids) => tasks.viewers(ids),
      ancestors: (ids) => tasks.ancestors(ids),
      casesByIds: (ids) => employees.casesByIds(ids),
      caseViewers: (ids) => employees.caseViewers(ids),
      outboxPending: (ids) => employees.outboxPending(ids),
    }
    for (const [name, read] of Object.entries(reads))
      await expect(read(tooMany), name).rejects.toBeInstanceOf(RangeError)
  })
})
