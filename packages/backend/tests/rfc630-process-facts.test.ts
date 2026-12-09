// RFC-630 design §3.2: facts for scopes of several capability types
// (design/RFC-630-observability-scope-aspect-navigation/design.md §3.2, §5.1, §13.1 "事实").
//
// Every task counts under its own capability (proposal §6.2), so the task facts
// now answer for scopes that span capability types. This file locks, on both
// providers, what the scope assembly relies on:
//   - units: one read across the three unit kinds (workflow, workgroup, single
//     agent), each row with its kind and the name frozen at launch; the internal
//     host task of a digital employee's round and retired kinds are not units;
//   - activeUnits: the tasks that have not ended, whenever they started, split
//     into `open` (pending, running, awaiting review, awaiting a person) and
//     `interrupted`; visible, not deleted, newest first, at most `limit`;
//   - unit: workflow, workgroup and agent tasks are units; an internal host task
//     points at its case and round; a workflow an employee runs as a tool is a
//     unit of that workflow; an invisible task is not found;
//   - reactionHostTasks: each host row says which of the two host kinds it is;
//   - lineage: name, kind, source, origin, employee ids, visible and deleted for
//     every task that exists, and nothing for an id with no task.
//   - attempts: which execution of its node each node run is, as its record says
//     (the call tables' "第几次执行", proposal §5.4), in mint order.
import { describe, expect, test } from 'bun:test'
import { TASK_DEFINITION_HOSTS } from '@agent-workflow/shared'
import { createProcessTaskFacts } from '@/modules/task-execution/composition/processFacts'
import {
  PROCESS_FACT_ID_BATCH,
  type ProcessTaskFacts,
  type ProcessTaskUnitKind,
  type ProcessViewer,
} from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, workflowFixture, type TaskFixtureSpec } from './helpers/model'
import { taskChildrenFixture } from './helpers/model/taskChildren'
import { processTaskMembership } from './helpers/taskMembershipFacts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 10, 1)
const WINDOW = { from: T0, to: T0 + 7 * DAY }
const NOW = T0 + 30 * DAY
const UNIT_KINDS: readonly ProcessTaskUnitKind[] = ['workflow', 'workgroup', 'agent']
/** The definition anchor a digital employee's synthesized host task is launched on. */
const HOST = TASK_DEFINITION_HOSTS['digital-employee'].id

const ALL: ProcessViewer = { userId: 'u-admin', canReadAll: true }
const as = (userId: string): ProcessViewer => ({ userId, canReadAll: false })

const factsOf = (db: PersistenceDb): ProcessTaskFacts =>
  createProcessTaskFacts(db, processTaskMembership, () => NOW)

async function seedBase(db: PersistenceDb): Promise<void> {
  const { users } = tablesOf(db)
  for (const id of ['u-admin', 'u-owner', 'u-peer', 'u-other'])
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: id === 'u-admin' ? ('admin' as const) : ('user' as const),
      status: 'active' as const,
      createdAt: T0,
      updatedAt: T0,
    })
  await workflowFixture(db, { id: 'wf-a', name: 'wf-a', definition: '{}' })
}

async function seedTask(
  db: PersistenceDb,
  id: string,
  spec: Partial<TaskFixtureSpec> = {},
): Promise<void> {
  await taskFixture(db, {
    id,
    name: `task ${id}`,
    workflowId: 'wf-a',
    workflowSnapshot: '{}',
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'done',
    inputs: '{}',
    startedAt: T0 + HOUR,
    ...spec,
  })
}

/** A digital employee's internal host task of a round (synthesized host subject). */
const internalHost = (roundId: string, caseId: string | null): Partial<TaskFixtureSpec> => ({
  workflowId: HOST,
  catalogVisibility: 'internal',
  digitalEmployeeRoundId: roundId,
  ...(caseId === null ? {} : { digitalEmployeeCaseId: caseId }),
})

/** A workflow a digital employee runs as a tool in a round: an ordinary workflow task. */
const toolWorkflow = (roundId: string, caseId: string): Partial<TaskFixtureSpec> => ({
  catalogVisibility: 'internal',
  digitalEmployeeRoundId: roundId,
  digitalEmployeeCaseId: caseId,
})

const groupConfig = (): string =>
  JSON.stringify({
    workgroupId: 'wg-1',
    workgroupName: 'release squad',
    mode: 'leader_worker',
    leaderMemberId: 'm-lead',
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds: 10,
    completionGate: false,
    instructions: '',
    goal: 'ship the release',
    members: [
      {
        id: 'm-lead',
        memberType: 'agent',
        agentName: 'planner',
        agentId: 'agent-lead',
        userId: null,
        displayName: 'lead',
        roleDesc: '',
      },
    ],
  })

describeEachProvider('RFC-630 process facts for scopes of several capability types', (harness) => {
  describe('units', () => {
    test('one read across workflow, workgroup and single-agent tasks, each with its kind and frozen name', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'k-flow', { startedAt: T0 + 1 * HOUR, workflowVersion: 3 })
      await seedTask(db, 'k-group', {
        startedAt: T0 + 2 * HOUR,
        workgroupId: 'wg-1',
        workgroupConfigJson: groupConfig(),
      })
      await seedTask(db, 'k-agent', {
        startedAt: T0 + 3 * HOUR,
        sourceAgentName: 'planner',
        sourceAgentId: 'agent-planner',
      })
      // A single-agent task from before agents were referenced by id: only the frozen name.
      await seedTask(db, 'k-agent-legacy', {
        startedAt: T0 + 4 * HOUR,
        sourceAgentName: 'reviewer',
      })
      // Not units: the internal host task of a round, and a retired kind.
      await seedTask(db, 'k-host', {
        startedAt: T0 + 5 * HOUR,
        ...internalHost('round-1', 'case-1'),
      })
      await taskChildrenFixture(db, {
        id: 'k-review',
        status: 'done',
        startedAt: T0 + 6 * HOUR,
        subjectKind: 'code-round',
      })

      const facts = factsOf(db)
      const all = await facts.units(ALL, { ...WINDOW, kinds: UNIT_KINDS, limit: 50 })
      expect(
        all.map((unit) => [unit.taskId, unit.subjectKind, unit.subjectId, unit.subjectName]),
      ).toEqual([
        ['k-agent-legacy', 'agent', null, 'reviewer'],
        ['k-agent', 'agent', 'agent-planner', 'planner'],
        ['k-group', 'workgroup', 'wg-1', 'release squad'],
        ['k-flow', 'workflow', 'wf-a', null],
      ])
      expect(all.find((unit) => unit.taskId === 'k-agent')).toMatchObject({
        engineKind: 'dag',
        origin: 'manual',
        status: 'done',
      })
      expect(all.find((unit) => unit.taskId === 'k-flow')?.subjectRevision).toBe(3)

      const ids = async (query: {
        readonly kinds: readonly ProcessTaskUnitKind[]
        readonly subjectId?: string | null
        readonly limit?: number
      }) => (await facts.units(ALL, { ...WINDOW, limit: 50, ...query })).map((unit) => unit.taskId)
      expect(await ids({ kinds: ['agent'] })).toEqual(['k-agent-legacy', 'k-agent'])
      // One subject of one kind; an agent task without an id is the kind's "no source" subject.
      expect(await ids({ kinds: ['agent'], subjectId: 'agent-planner' })).toEqual(['k-agent'])
      expect(await ids({ kinds: ['agent'], subjectId: null })).toEqual(['k-agent-legacy'])
      expect(await ids({ kinds: ['workflow', 'agent'] })).toEqual([
        'k-agent-legacy',
        'k-agent',
        'k-flow',
      ])
      // The limit keeps the newest across the kinds; a repeated kind reads once.
      expect(await ids({ kinds: UNIT_KINDS, limit: 2 })).toEqual(['k-agent-legacy', 'k-agent'])
      expect(await ids({ kinds: ['agent', 'agent'] })).toEqual(['k-agent-legacy', 'k-agent'])
      expect(await ids({ kinds: [] })).toEqual([])
    })
  })

  describe('active units', () => {
    test('open and interrupted tasks of any start time, visible, not deleted, newest first, up to the limit', async () => {
      const db = harness.db
      await seedBase(db)
      const own = { ownerUserId: 'u-owner' }
      await seedTask(db, 'a-pending', { ...own, status: 'pending', startedAt: T0 + 1 * HOUR })
      await seedTask(db, 'a-running', {
        ...own,
        status: 'running',
        startedAt: T0 + 2 * HOUR,
        runningSince: NOW - HOUR,
        sourceAgentName: 'planner',
        sourceAgentId: 'agent-planner',
      })
      await seedTask(db, 'a-review', {
        ...own,
        status: 'awaiting_review',
        startedAt: T0 + 3 * HOUR,
        workgroupId: 'wg-1',
        workgroupConfigJson: groupConfig(),
      })
      await seedTask(db, 'a-human', {
        ownerUserId: 'u-other',
        status: 'awaiting_human',
        startedAt: T0 + 4 * HOUR,
      })
      // Started long before any window a page would ask for: still open now.
      await seedTask(db, 'a-old', { ...own, status: 'running', startedAt: T0 - 365 * DAY })
      await seedTask(db, 'a-interrupted', {
        ...own,
        status: 'interrupted',
        startedAt: T0 + 5 * HOUR,
      })
      await seedTask(db, 'a-interrupted-old', {
        ...own,
        status: 'interrupted',
        startedAt: T0 - 30 * DAY,
      })
      // Ended, deleted, or not a unit: never listed.
      for (const status of ['done', 'failed', 'canceled'] as const)
        await seedTask(db, `a-${status}`, { ...own, status, startedAt: T0 + 6 * HOUR })
      await seedTask(db, 'a-deleted', {
        ...own,
        status: 'running',
        startedAt: T0 + 7 * HOUR,
        deletedAt: T0 + 8 * HOUR,
      })
      await seedTask(db, 'a-host', {
        ...own,
        status: 'running',
        startedAt: T0 + 9 * HOUR,
        ...internalHost('round-1', 'case-1'),
      })
      await taskChildrenFixture(db, {
        id: 'a-review-round',
        status: 'running',
        startedAt: T0 + 10 * HOUR,
        subjectKind: 'code-round',
      })

      const facts = factsOf(db)
      const ids = async (
        viewer: ProcessViewer,
        query: {
          readonly phase: 'open' | 'interrupted'
          readonly kinds?: readonly ProcessTaskUnitKind[]
          readonly subjectId?: string | null
          readonly limit?: number
        },
      ) =>
        (await facts.activeUnits(viewer, { kinds: UNIT_KINDS, limit: 50, ...query })).map(
          (unit) => unit.taskId,
        )

      expect(await ids(ALL, { phase: 'open' })).toEqual([
        'a-human',
        'a-review',
        'a-running',
        'a-pending',
        'a-old',
      ])
      expect(await ids(ALL, { phase: 'interrupted' })).toEqual([
        'a-interrupted',
        'a-interrupted-old',
      ])
      // Callers ask for one more than they keep, to tell a full list from a cut one.
      expect(await ids(ALL, { phase: 'open', limit: 3 })).toEqual([
        'a-human',
        'a-review',
        'a-running',
      ])
      expect(await ids(ALL, { phase: 'interrupted', limit: 1 })).toEqual(['a-interrupted'])
      // The viewer's own tasks only.
      expect(await ids(as('u-owner'), { phase: 'open' })).toEqual([
        'a-review',
        'a-running',
        'a-pending',
        'a-old',
      ])
      expect(await ids(as('u-peer'), { phase: 'open' })).toEqual([])
      expect(await ids(as('u-peer'), { phase: 'interrupted' })).toEqual([])
      // Kinds and subject narrow like they do for `units`.
      expect(await ids(ALL, { phase: 'open', kinds: ['agent'] })).toEqual(['a-running'])
      expect(await ids(ALL, { phase: 'open', kinds: ['workflow'], subjectId: 'wf-a' })).toEqual([
        'a-human',
        'a-pending',
        'a-old',
      ])
      expect(await ids(ALL, { phase: 'open', kinds: [] })).toEqual([])

      // The rows are full unit rows, with the open running stretch measured against now.
      const [agent] = await facts.activeUnits(ALL, { kinds: ['agent'], phase: 'open', limit: 1 })
      expect(agent).toMatchObject({
        taskId: 'a-running',
        subjectKind: 'agent',
        subjectName: 'planner',
        status: 'running',
        finishedAt: null,
        autoMs: HOUR,
      })
    })
  })

  describe('one unit', () => {
    test('a unit for workflow, agent and tool workflow tasks; the case for an internal host task; null when invisible', async () => {
      const db = harness.db
      await seedBase(db)
      const own = { ownerUserId: 'u-owner' }
      await seedTask(db, 'u-flow', own)
      await seedTask(db, 'u-agent', {
        ...own,
        sourceAgentName: 'planner',
        sourceAgentId: 'agent-planner',
      })
      await seedTask(db, 'u-host', { ...own, ...internalHost('round-1', 'case-1') })
      // The host of an agent or script action carries only its round reference.
      await seedTask(db, 'u-action-host', { ...own, ...internalHost('action-run-1', null) })
      await seedTask(db, 'u-tool', { ...own, ...toolWorkflow('round-1', 'case-1') })

      const facts = factsOf(db)
      expect(await facts.unit(ALL, 'u-flow')).toMatchObject({
        unit: { taskId: 'u-flow', subjectKind: 'workflow', subjectId: 'wf-a', subjectName: null },
      })
      expect(await facts.unit(as('u-owner'), 'u-agent')).toMatchObject({
        unit: {
          taskId: 'u-agent',
          subjectKind: 'agent',
          subjectId: 'agent-planner',
          subjectName: 'planner',
          engineKind: 'dag',
        },
      })
      expect(await facts.unit(ALL, 'u-host')).toEqual({
        employeeHost: { caseId: 'case-1', roundId: 'round-1' },
      })
      expect(await facts.unit(as('u-owner'), 'u-host')).toEqual({
        employeeHost: { caseId: 'case-1', roundId: 'round-1' },
      })
      expect(await facts.unit(ALL, 'u-action-host')).toEqual({
        employeeHost: { caseId: null, roundId: 'action-run-1' },
      })
      // A workflow the employee ran as a tool is that workflow's unit, with its origin told.
      expect(await facts.unit(ALL, 'u-tool')).toMatchObject({
        unit: { taskId: 'u-tool', subjectKind: 'workflow', origin: 'digital-employee' },
      })
      // Not visible: not found, whatever the task is.
      for (const id of ['u-flow', 'u-agent', 'u-host', 'u-action-host', 'u-tool'])
        expect([id, await facts.unit(as('u-peer'), id)]).toEqual([id, null])
      expect(await facts.unit(ALL, 'u-missing')).toBeNull()
    })
  })

  describe('host tasks of rounds', () => {
    test('each host row carries its subject kind: the internal host or a workflow run as a tool', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'r-host', { ...internalHost('round-1', 'case-1'), startedAt: T0 + HOUR })
      await seedTask(db, 'r-tool', {
        ...toolWorkflow('round-1', 'case-1'),
        startedAt: T0 + 2 * HOUR,
      })
      await seedTask(db, 'r-other', { ...internalHost('round-2', 'case-2'), startedAt: T0 + HOUR })

      expect(await factsOf(db).reactionHostTasks(['round-1', 'round-2', 'round-none'])).toEqual([
        { roundId: 'round-1', taskId: 'r-host', subjectKind: 'digital-employee' },
        { roundId: 'round-1', taskId: 'r-tool', subjectKind: 'workflow' },
        { roundId: 'round-2', taskId: 'r-other', subjectKind: 'digital-employee' },
      ])
    })
  })

  describe('lineage', () => {
    test('kind, source, origin, employee ids, visible and deleted for every existing task; a missing id is absent', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'l-flow', {
        ownerUserId: 'u-owner',
        workflowVersion: 4,
        launchOrigin: 'scheduled',
        startedAt: T0 + 1 * HOUR,
      })
      await seedTask(db, 'l-agent', {
        ownerUserId: 'u-owner',
        sourceAgentName: 'planner',
        sourceAgentId: 'agent-planner',
        startedAt: T0 + 2 * HOUR,
      })
      await seedTask(db, 'l-group', {
        ownerUserId: 'u-other',
        workgroupId: 'wg-1',
        workgroupConfigJson: groupConfig(),
        startedAt: T0 + 3 * HOUR,
      })
      await seedTask(db, 'l-host', {
        ownerUserId: 'u-owner',
        ...internalHost('round-1', 'case-1'),
        startedAt: T0 + 4 * HOUR,
      })
      await seedTask(db, 'l-called', {
        ownerUserId: 'u-owner',
        parentTaskId: 'l-flow',
        startedAt: T0 + 5 * HOUR,
      })
      await seedTask(db, 'l-deleted', {
        ownerUserId: 'u-owner',
        startedAt: T0 + 6 * HOUR,
        deletedAt: T0 + 7 * HOUR,
      })
      await taskChildrenFixture(db, [
        { id: 'l-review', status: 'done', startedAt: T0 + 8 * HOUR, subjectKind: 'code-round' },
        // A task without a definition row says nothing about its subject.
        { id: 'l-bare', status: 'done', startedAt: T0 + 9 * HOUR },
      ])
      const ids = [
        'l-flow',
        'l-agent',
        'l-group',
        'l-host',
        'l-called',
        'l-deleted',
        'l-review',
        'l-bare',
        'l-missing',
      ]

      const facts = factsOf(db)
      const rows = await facts.lineage(as('u-owner'), ids)
      const shape = Object.fromEntries(
        rows.map((row) => [
          row.taskId,
          [
            row.subjectKind,
            row.subjectId,
            row.subjectName,
            row.origin,
            row.ownerUserId,
            row.employeeRoundId,
            row.employeeCaseId,
            row.visible,
            row.deleted,
          ],
        ]),
      )
      expect(shape).toEqual({
        'l-flow': ['workflow', 'wf-a', null, 'scheduled', 'u-owner', null, null, true, false],
        'l-agent': [
          'agent',
          'agent-planner',
          'planner',
          'manual',
          'u-owner',
          null,
          null,
          true,
          false,
        ],
        'l-group': [
          'workgroup',
          'wg-1',
          'release squad',
          'manual',
          'u-other',
          null,
          null,
          false,
          false,
        ],
        'l-host': [
          'digital-employee',
          null,
          null,
          'digital-employee',
          'u-owner',
          'round-1',
          'case-1',
          true,
          false,
        ],
        'l-called': ['workflow', 'wf-a', null, 'subtask', 'u-owner', null, null, true, false],
        'l-deleted': ['workflow', 'wf-a', null, 'manual', 'u-owner', null, null, true, true],
        'l-review': ['code-round', null, null, 'manual', null, null, null, false, false],
        'l-bare': ['unknown', null, null, 'manual', null, null, null, false, false],
      })
      expect(rows.find((row) => row.taskId === 'l-flow')).toMatchObject({
        subjectRevision: 4,
        startedAt: T0 + 1 * HOUR,
      })
      // Every row names its task (references to tasks a unit started read it), whatever its kind.
      expect(Object.fromEntries(rows.map((row) => [row.taskId, row.name]))).toEqual({
        'l-flow': 'task l-flow',
        'l-agent': 'task l-agent',
        'l-group': 'task l-group',
        'l-host': 'task l-host',
        'l-called': 'task l-called',
        'l-deleted': 'task l-deleted',
        'l-review': 'l-review',
        'l-bare': 'l-bare',
      })
      // A viewer who may read every task sees every existing row as visible.
      const everything = await facts.lineage(ALL, ids)
      expect(everything.map((row) => row.taskId).sort()).toEqual(ids.slice(0, -1).sort())
      expect(everything.every((row) => row.visible)).toBe(true)
      // The contract's id batch rule.
      const tooMany = Array.from({ length: PROCESS_FACT_ID_BATCH + 1 }, (_, index) => `id-${index}`)
      await expect(facts.lineage(ALL, tooMany)).rejects.toBeInstanceOf(RangeError)
      expect(await facts.lineage(ALL, tooMany.slice(1))).toEqual([])
      expect(await facts.lineage(ALL, [])).toEqual([])
      expect(await facts.lineage(ALL, ['l-flow', 'l-flow'])).toHaveLength(1)
    })
  })

  describe('attempts', () => {
    test('each node run with the retry index its record carries, in mint order', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'a-flow')
      await seedTask(db, 'a-other')
      // Two executions of `plan` (the second a retry), one of `code`; another task's run.
      await nodeRunFixture(db, {
        id: 'a-plan-0',
        taskId: 'a-flow',
        nodeId: 'plan',
        status: 'failed',
      })
      await nodeRunFixture(db, {
        id: 'a-plan-1',
        taskId: 'a-flow',
        nodeId: 'plan',
        status: 'done',
        retryIndex: 1,
      })
      await nodeRunFixture(db, { id: 'a-code-0', taskId: 'a-flow', nodeId: 'code', status: 'done' })
      await nodeRunFixture(db, {
        id: 'o-plan-0',
        taskId: 'a-other',
        nodeId: 'plan',
        status: 'done',
      })
      const facts = factsOf(db)

      expect(await facts.attempts(['a-flow'])).toEqual([
        { taskId: 'a-flow', nodeRunId: 'a-plan-0', nodeId: 'plan', retryIndex: 0 },
        { taskId: 'a-flow', nodeRunId: 'a-plan-1', nodeId: 'plan', retryIndex: 1 },
        { taskId: 'a-flow', nodeRunId: 'a-code-0', nodeId: 'code', retryIndex: 0 },
      ])
      expect(
        (await facts.attempts(['a-flow', 'a-other', 'no-such-task']))
          .map((row) => row.nodeRunId)
          .sort(),
      ).toEqual(['a-code-0', 'a-plan-0', 'a-plan-1', 'o-plan-0'])
      // The contract's id batch rule.
      const tooMany = Array.from({ length: PROCESS_FACT_ID_BATCH + 1 }, (_, index) => `id-${index}`)
      await expect(facts.attempts(tooMany)).rejects.toBeInstanceOf(RangeError)
      expect(await facts.attempts([])).toEqual([])
    })
  })
})
