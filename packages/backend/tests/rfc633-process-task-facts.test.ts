// RFC-633 (design/RFC-633-observability-complete-live-statistics/design.md §3.3, §4 step 2, §5.3,
// §5.4, §6): the task facts the statistics projection reads, on both providers. None of them takes a
// viewer: the projection projects every task and applies visibility itself when it is read.
//
// What this file locks:
//   - projectionLookup: a unit row (the very row `unit` builds, any status) for workflow, workgroup and
//     agent tasks, a workflow an employee ran as a tool included; the case and round of a digital
//     employee's internal host task; the basics and raw kind of any other task (retired kind, no
//     definition row); nothing for a missing or soft-deleted task, and no viewer filter;
//   - viewers: the owner, the collaborators and the observers of each task — exactly the people the
//     task visibility rule (`taskAuthorization.ts`) lets read it, one row per (task, person, role);
//   - ancestors: the parent chain nearest first, through soft-deleted tasks, bounded like one task
//     tree, ending before a corrupt cycle repeats;
//   - page: every task newest first by (started_at, id), strictly before the cursor, from notBefore on;
//   - runningTaskIds / unfinishedTaskIds / interruptedTaskIds: by status, any age and any kind, by id
//     after the cursor (`interrupted` is terminal, so it is not unfinished);
//   - terminalBetween: terminal statuses with their finish time in [from, to), oldest first, after the
//     cursor;
//   - the id batch rule, and that a list read with no room reads nothing.
import { describe, expect, test } from 'bun:test'
import { createReviewRunFacts } from '@/modules/task-execution/infrastructure/reviewRuns'
import { createTaskExecutionOwnReadModels } from '@/modules/task-execution/infrastructure/taskExecutionReadModels'
import { createTaskKnowledgeQueries } from '@/modules/task-execution/infrastructure/taskKnowledgeQueries'
import { repositoryExistsExpression } from '@/modules/source-control/infrastructure/repositoryIdentityQueries'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TASK_DEFINITION_HOSTS } from '@agent-workflow/shared'
import { createProcessTaskFacts } from '@/modules/task-execution/composition/processFacts'
import { visibleTaskIdsFor } from '@/modules/task-execution/infrastructure/taskAuthorization'
import {
  PROCESS_FACT_ID_BATCH,
  type ProcessTaskFacts,
  type ProcessViewer,
} from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'
import {
  nodeRunFixture,
  patchTaskFixture,
  taskFixture,
  workflowFixture,
  type TaskFixtureSpec,
} from './helpers/model'
import { taskChildrenFixture } from './helpers/model/taskChildren'
import { processTaskMembership, taskMembershipSubquery } from './helpers/taskMembershipFacts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 10, 1)
const NOW = T0 + 30 * DAY
/** The definition anchor a digital employee's synthesized host task is launched on. */
const HOST = TASK_DEFINITION_HOSTS['digital-employee'].id

const ALL: ProcessViewer = { userId: 'u-admin', canReadAll: true }
const as = (userId: string): ProcessViewer => ({ userId, canReadAll: false })

const factsOf = (db: PersistenceDb): ProcessTaskFacts =>
  createProcessTaskFacts(db, processTaskMembership, () => NOW)

const USERS = ['u-admin', 'u-owner', 'u-peer', 'u-other', 'u-watch']

async function seedBase(db: PersistenceDb): Promise<void> {
  const { users } = tablesOf(db)
  for (const id of USERS)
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

async function seedMember(
  db: PersistenceDb,
  taskId: string,
  userId: string,
  role: 'owner' | 'collaborator' | 'observer',
): Promise<void> {
  const { taskCollaborators } = tablesOf(db)
  await insertOne(db, taskCollaborators, {
    taskId,
    userId,
    role,
    addedBy: 'u-owner',
    addedAt: T0,
  })
}

/** A digital employee's internal host task of a round (synthesized host subject). */
const internalHost = (roundId: string, caseId: string | null): Partial<TaskFixtureSpec> => ({
  workflowId: HOST,
  catalogVisibility: 'internal',
  digitalEmployeeRoundId: roundId,
  ...(caseId === null ? {} : { digitalEmployeeCaseId: caseId }),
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

describeEachProvider('RFC-633 process task facts for the statistics projection', (harness) => {
  test('RFC-702/703 target search treats user input as case-insensitive text on both providers', async () => {
    const db = harness.db
    await seedBase(db)
    for (const [id, name] of [
      ['literal', 'Delivery 30%_OK'],
      ['other', 'Delivery 302Xok'],
    ] as const)
      await seedTask(db, id, {
        name,
        repos: [
          {
            repoIndex: 0,
            repoPath: '/tmp/never-read',
            branch: 'review',
            worktreePath: '/tmp/never-read',
          },
        ],
      })
    const facts = createReviewRunFacts(db, createTaskExecutionOwnReadModels(db).executionOutcome)
    expect((await facts.choices({ q: 'DELIVERY' })).map((row) => row.id)).toEqual([
      'literal',
      'other',
    ])
    expect((await facts.choices({ q: '30%_ok' })).map((row) => row.id)).toEqual(['literal'])
    expect((await facts.choices({ q: 'other' })).map((row) => row.id)).toEqual(['other'])
  })
  test('RFC-702/703: only production reaches backfill, live statistics, injection and distillation', async () => {
    const db = harness.db
    await seedBase(db)
    const { tasks } = tablesOf(db)
    const ids = ['production', 'check-trial', 'evaluation'] as const
    for (const purpose of ids) {
      await seedTask(db, purpose, {
        ownerUserId: 'u-owner',
        finishedAt: T0 + 2 * HOUR,
        // Exercise the legacy column default for ordinary tasks.
        executionPurpose: purpose === 'production' ? undefined : purpose,
      })
    }
    const facts = factsOf(db)
    const memory = createTaskKnowledgeQueries(db, repositoryExistsExpression)
    const all = await db.select({ purpose: tasks.executionPurpose }).from(tasks)
    expect(all.map((row) => row.purpose).sort()).toEqual([...ids].sort())
    expect(
      (await facts.page({ before: null, notBefore: T0, limit: 100 })).map((r) => r.taskId),
    ).toEqual(['production'])
    expect((await facts.projectionLookup([...ids])).map((r) => r.taskId)).toEqual(['production'])
    expect(
      (await facts.terminalBetween({ from: T0, to: NOW, after: null, limit: 100 })).map(
        (r) => r.taskId,
      ),
    ).toEqual(['production'])
    expect((await memory.distillationSources(ids)).map((r) => r.id)).toEqual(['production'])
    expect(await memory.injectionContext('production')).not.toBeNull()
    for (const id of ids.slice(1)) {
      expect(await facts.unit(ALL, id)).toBeNull()
      expect(await memory.injectionContext(id)).toBeNull()
      expect(await memory.distillationScope(id)).toBeNull()
    }
  })
  describe('projection lookup', () => {
    test('a unit row of any status, the case of a host task, the basics of any other kind; nothing for a missing or deleted task', async () => {
      const db = harness.db
      await seedBase(db)
      // Owned by someone else: no viewer narrows this read.
      await seedTask(db, 'p-flow', {
        ownerUserId: 'u-other',
        status: 'running',
        startedAt: T0 + 1 * HOUR,
        runningSince: NOW - 5 * MINUTE,
        workflowVersion: 4,
      })
      await seedTask(db, 'p-group', {
        ownerUserId: 'u-owner',
        status: 'failed',
        startedAt: T0 + 2 * HOUR,
        finishedAt: T0 + 3 * HOUR,
        runningMs: 20 * MINUTE,
        workgroupId: 'wg-1',
        workgroupConfigJson: groupConfig(),
      })
      await seedTask(db, 'p-agent', {
        ownerUserId: 'u-owner',
        status: 'interrupted',
        startedAt: T0 + 3 * HOUR,
        finishedAt: T0 + 4 * HOUR,
        sourceAgentName: 'planner',
        sourceAgentId: 'agent-planner',
      })
      // A workflow the employee ran as a tool is a unit of that workflow.
      await seedTask(db, 'p-tool', {
        ownerUserId: 'u-owner',
        startedAt: T0 + 4 * HOUR,
        catalogVisibility: 'internal',
        digitalEmployeeRoundId: 'round-1',
        digitalEmployeeCaseId: 'case-1',
      })
      await seedTask(db, 'p-host', {
        ownerUserId: 'u-owner',
        status: 'running',
        startedAt: T0 + 5 * HOUR,
        ...internalHost('round-1', 'case-1'),
      })
      // The host of an agent or script action carries only its round reference.
      await seedTask(db, 'p-action', {
        status: 'done',
        startedAt: T0 + 6 * HOUR,
        finishedAt: T0 + 7 * HOUR,
        ...internalHost('action-run-1', null),
      })
      await taskChildrenFixture(db, [
        { id: 'p-review', status: 'canceled', startedAt: T0 + 7 * HOUR, subjectKind: 'code-round' },
        // No definition row at all: the historical unknown kind.
        { id: 'p-bare', status: 'done', startedAt: T0 + 8 * HOUR },
      ])
      await seedTask(db, 'p-deleted', {
        ownerUserId: 'u-owner',
        startedAt: T0 + 9 * HOUR,
        deletedAt: T0 + 10 * HOUR,
      })

      const facts = factsOf(db)
      const asked = [
        'p-tool',
        'p-flow',
        'p-group',
        'p-agent',
        'p-host',
        'p-action',
        'p-review',
        'p-bare',
        'p-deleted',
        'p-missing',
      ]
      const rows = await facts.projectionLookup(asked)
      expect(rows.map((row) => [row.taskId, row.kind])).toEqual([
        ['p-action', 'employee-host'],
        ['p-agent', 'unit'],
        ['p-bare', 'other'],
        ['p-flow', 'unit'],
        ['p-group', 'unit'],
        ['p-host', 'employee-host'],
        ['p-review', 'other'],
        ['p-tool', 'unit'],
      ])
      const byId = new Map(rows.map((row) => [row.taskId, row]))

      // The unit rows are the rows `unit` builds for a viewer who reads every task.
      for (const id of ['p-flow', 'p-group', 'p-agent', 'p-tool']) {
        const found = await facts.unit(ALL, id)
        if (found === null || !('unit' in found))
          throw new Error(`a viewer who reads every task finds the unit ${id}`)
        expect([id, byId.get(id)]).toEqual([id, { taskId: id, kind: 'unit', unit: found.unit }])
      }
      expect(byId.get('p-flow')).toMatchObject({
        unit: {
          subjectKind: 'workflow',
          subjectRevision: 4,
          status: 'running',
          ownerUserId: 'u-other',
          autoMs: 5 * MINUTE,
        },
      })
      expect(byId.get('p-group')).toMatchObject({
        unit: { subjectKind: 'workgroup', subjectName: 'release squad', status: 'failed' },
      })
      expect(byId.get('p-agent')).toMatchObject({
        unit: { subjectKind: 'agent', subjectName: 'planner', status: 'interrupted' },
      })
      expect(byId.get('p-tool')).toMatchObject({
        unit: { subjectKind: 'workflow', origin: 'digital-employee' },
      })
      // No viewer: a task its viewer could not read is answered all the same.
      expect(await facts.unit(as('u-owner'), 'p-flow')).toBeNull()

      expect(byId.get('p-host')).toEqual({
        taskId: 'p-host',
        kind: 'employee-host',
        ownerUserId: 'u-owner',
        startedAt: T0 + 5 * HOUR,
        status: 'running',
        finishedAt: null,
        caseId: 'case-1',
        roundId: 'round-1',
      })
      // The same case and round `unit` points at.
      expect(await facts.unit(ALL, 'p-host')).toEqual({
        employeeHost: { caseId: 'case-1', roundId: 'round-1' },
      })
      expect(byId.get('p-action')).toEqual({
        taskId: 'p-action',
        kind: 'employee-host',
        ownerUserId: null,
        startedAt: T0 + 6 * HOUR,
        status: 'done',
        finishedAt: T0 + 7 * HOUR,
        caseId: null,
        roundId: 'action-run-1',
      })
      expect(byId.get('p-review')).toEqual({
        taskId: 'p-review',
        kind: 'other',
        ownerUserId: null,
        startedAt: T0 + 7 * HOUR,
        status: 'canceled',
        finishedAt: null,
        subjectKind: 'code-round',
      })
      expect(byId.get('p-bare')).toEqual({
        taskId: 'p-bare',
        kind: 'other',
        ownerUserId: null,
        startedAt: T0 + 8 * HOUR,
        status: 'done',
        finishedAt: null,
        subjectKind: 'unknown',
      })
    })
  })

  describe('viewers', () => {
    test('the owner, collaborators and observers of each task: exactly whom the visibility rule lets read it', async () => {
      const db = harness.db
      await seedBase(db)
      // The launch writes an owner membership row next to the owner column: one viewer row, not two.
      await seedTask(db, 'v-shared', { ownerUserId: 'u-owner' })
      await seedMember(db, 'v-shared', 'u-owner', 'owner')
      await seedMember(db, 'v-shared', 'u-peer', 'collaborator')
      await seedMember(db, 'v-shared', 'u-watch', 'observer')
      await seedTask(db, 'v-solo', { ownerUserId: 'u-other' })
      // An owner that is also listed as a collaborator stands in both roles.
      await seedTask(db, 'v-both', { ownerUserId: 'u-owner' })
      await seedMember(db, 'v-both', 'u-owner', 'collaborator')
      await seedTask(db, 'v-ownerless', { ownerUserId: null })
      await seedMember(db, 'v-ownerless', 'u-peer', 'collaborator')
      await seedTask(db, 'v-nobody', { ownerUserId: null })
      // The rule does not look at deletion, so neither does this read.
      await seedTask(db, 'v-deleted', { ownerUserId: 'u-owner', deletedAt: T0 + 2 * HOUR })
      await seedMember(db, 'v-deleted', 'u-peer', 'observer')
      const tasks = ['v-shared', 'v-solo', 'v-both', 'v-ownerless', 'v-nobody', 'v-deleted']

      const facts = factsOf(db)
      const rows = await facts.viewers([...tasks, 'v-missing'])
      expect(rows).toEqual([
        { unitId: 'v-both', userId: 'u-owner', role: 'owner' },
        { unitId: 'v-both', userId: 'u-owner', role: 'collaborator' },
        { unitId: 'v-deleted', userId: 'u-owner', role: 'owner' },
        { unitId: 'v-deleted', userId: 'u-peer', role: 'observer' },
        { unitId: 'v-ownerless', userId: 'u-peer', role: 'collaborator' },
        { unitId: 'v-shared', userId: 'u-owner', role: 'owner' },
        { unitId: 'v-shared', userId: 'u-peer', role: 'collaborator' },
        { unitId: 'v-shared', userId: 'u-watch', role: 'observer' },
        { unitId: 'v-solo', userId: 'u-other', role: 'owner' },
      ])

      // Whoever the rows name may read the task, and nobody else may: the rule's own answer.
      const named = new Set(rows.map((row) => `${row.unitId}|${row.userId}`))
      for (const userId of USERS) {
        const readable = await visibleTaskIdsFor(
          db,
          taskMembershipSubquery,
          { userId, canReadAllTasks: false },
          tasks,
        )
        for (const taskId of tasks)
          expect([taskId, userId, named.has(`${taskId}|${userId}`)]).toEqual([
            taskId,
            userId,
            readable.has(taskId),
          ])
      }
    })
  })

  describe('ancestors', () => {
    test('the tasks above each task, nearest first, through a soft-deleted parent; a root has none; a missing id is absent', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'a-root', { startedAt: T0 + 1 * HOUR })
      await seedTask(db, 'a-kid', { parentTaskId: 'a-root', startedAt: T0 + 2 * HOUR })
      await seedTask(db, 'a-grand', { parentTaskId: 'a-kid', startedAt: T0 + 3 * HOUR })
      await seedTask(db, 'a-great', { parentTaskId: 'a-grand', startedAt: T0 + 4 * HOUR })
      await seedTask(db, 'a-gone', {
        parentTaskId: 'a-root',
        startedAt: T0 + 5 * HOUR,
        deletedAt: T0 + 6 * HOUR,
      })
      await seedTask(db, 'a-under-gone', { parentTaskId: 'a-gone', startedAt: T0 + 6 * HOUR })

      expect(
        await factsOf(db).ancestors([
          'a-great',
          'a-kid',
          'a-root',
          'a-missing',
          'a-under-gone',
          'a-great',
        ]),
      ).toEqual([
        { taskId: 'a-great', ancestorIds: ['a-grand', 'a-kid', 'a-root'] },
        { taskId: 'a-kid', ancestorIds: ['a-root'] },
        { taskId: 'a-root', ancestorIds: [] },
        { taskId: 'a-under-gone', ancestorIds: ['a-gone', 'a-root'] },
      ])
    })

    test('a chain is followed to the bound of one task tree, and a corrupt cycle ends before it repeats', async () => {
      const db = harness.db
      await seedBase(db)
      const name = (level: number) => `chain-${String(level).padStart(2, '0')}`
      await taskChildrenFixture(
        db,
        Array.from({ length: 70 }, (_, level) => ({
          id: name(level),
          status: 'done' as const,
          startedAt: T0 + level,
          parentTaskId: level === 0 ? null : name(level - 1),
          subjectKind: 'workflow' as const,
        })),
      )
      // Two tasks that name each other as parent: only corrupt data can do that.
      await taskChildrenFixture(db, [
        { id: 'cyc-a', status: 'done', startedAt: T0, subjectKind: 'workflow' },
        {
          id: 'cyc-b',
          status: 'done',
          startedAt: T0,
          parentTaskId: 'cyc-a',
          subjectKind: 'workflow',
        },
      ])
      await patchTaskFixture(db, { id: 'cyc-a' }, { parentTaskId: 'cyc-b' })

      const facts = factsOf(db)
      const [deep, shallow] = await facts.ancestors([name(69), name(10)])
      // The archive walk's bound on one tree is 64 levels.
      expect(deep).toEqual({
        taskId: name(69),
        ancestorIds: Array.from({ length: 64 }, (_, index) => name(68 - index)),
      })
      expect(shallow).toEqual({
        taskId: name(10),
        ancestorIds: Array.from({ length: 10 }, (_, index) => name(9 - index)),
      })
      expect(await facts.ancestors(['cyc-a', 'cyc-b'])).toEqual([
        { taskId: 'cyc-a', ancestorIds: ['cyc-b'] },
        { taskId: 'cyc-b', ancestorIds: ['cyc-a'] },
      ])
    })
  })

  describe('task lists', () => {
    test('page: every task newest first by (started_at, id), strictly before the cursor, none before notBefore', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'g-old', { startedAt: T0 - 1 })
      await seedTask(db, 'g-from', { startedAt: T0 })
      // Started in the same millisecond: the id decides.
      await seedTask(db, 'g-tie-a', { startedAt: T0 + HOUR })
      await seedTask(db, 'g-tie-b', { startedAt: T0 + HOUR })
      // Every kind: a called task, a retired kind, an internal host task.
      await seedTask(db, 'g-kid', { parentTaskId: 'g-from', startedAt: T0 + 2 * HOUR })
      await taskChildrenFixture(db, {
        id: 'g-review',
        status: 'done',
        startedAt: T0 + 3 * HOUR,
        subjectKind: 'code-round',
      })
      await seedTask(db, 'g-host', {
        startedAt: T0 + 4 * HOUR,
        ...internalHost('round-1', 'case-1'),
      })
      await seedTask(db, 'g-deleted', { startedAt: T0 + 5 * HOUR, deletedAt: T0 + 6 * HOUR })
      await seedTask(db, 'g-new', { startedAt: T0 + 6 * HOUR })

      const facts = factsOf(db)
      const everything = [
        { taskId: 'g-new', startedAt: T0 + 6 * HOUR },
        { taskId: 'g-host', startedAt: T0 + 4 * HOUR },
        { taskId: 'g-review', startedAt: T0 + 3 * HOUR },
        { taskId: 'g-kid', startedAt: T0 + 2 * HOUR },
        { taskId: 'g-tie-b', startedAt: T0 + HOUR },
        { taskId: 'g-tie-a', startedAt: T0 + HOUR },
        { taskId: 'g-from', startedAt: T0 },
      ]
      expect(await facts.page({ before: null, notBefore: T0, limit: 100 })).toEqual(everything)

      // Walked page by page, the cursor being the last row of the page before.
      const walked: { taskId: string; startedAt: number }[] = []
      let before: { startedAt: number; taskId: string } | null = null
      for (let pages = 0; pages < 10; pages++) {
        const page: readonly { readonly taskId: string; readonly startedAt: number }[] =
          await facts.page({ before, notBefore: T0, limit: 2 })
        if (!page.length) break
        expect(page.length).toBeLessThanOrEqual(2)
        walked.push(...page)
        const last = page[page.length - 1]!
        before = { startedAt: last.startedAt, taskId: last.taskId }
      }
      expect(walked).toEqual(everything)

      // Strictly before the cursor, also inside a tie.
      expect(
        await facts.page({
          before: { startedAt: T0 + HOUR, taskId: 'g-tie-b' },
          notBefore: T0,
          limit: 100,
        }),
      ).toEqual([
        { taskId: 'g-tie-a', startedAt: T0 + HOUR },
        { taskId: 'g-from', startedAt: T0 },
      ])
      expect(await facts.page({ before: null, notBefore: T0 - 1, limit: 100 })).toHaveLength(8)
      expect(await facts.page({ before: null, notBefore: T0, limit: 0 })).toEqual([])
      expect(await facts.page({ before: null, notBefore: T0, limit: -1 })).toEqual([])
    })

    test('running, unfinished and interrupted tasks of any age and kind, by id after the cursor', async () => {
      const db = harness.db
      await seedBase(db)
      const statuses = {
        's-pending': 'pending',
        's-running': 'running',
        's-review': 'awaiting_review',
        's-human': 'awaiting_human',
        's-done': 'done',
        's-failed': 'failed',
        's-canceled': 'canceled',
        's-interrupted': 'interrupted',
      } as const
      for (const [id, status] of Object.entries(statuses)) await seedTask(db, id, { status })
      // Any age.
      await seedTask(db, 's-running-old', { status: 'running', startedAt: T0 - 400 * DAY })
      await seedTask(db, 's-interrupted-old', { status: 'interrupted', startedAt: T0 - 400 * DAY })
      // Any kind.
      await seedTask(db, 's-host-running', { status: 'running', ...internalHost('round-1', null) })
      await taskChildrenFixture(db, {
        id: 's-review-kind',
        status: 'running',
        startedAt: T0,
        subjectKind: 'code-round',
      })
      // Soft-deleted tasks are gone from every list.
      await seedTask(db, 's-running-deleted', { status: 'running', deletedAt: T0 + 2 * HOUR })
      await seedTask(db, 's-interrupted-deleted', {
        status: 'interrupted',
        deletedAt: T0 + 2 * HOUR,
      })
      await seedTask(db, 's-pending-deleted', { status: 'pending', deletedAt: T0 + 2 * HOUR })

      const facts = factsOf(db)
      expect(await facts.runningTaskIds(100)).toEqual([
        's-host-running',
        's-review-kind',
        's-running',
        's-running-old',
      ])
      expect(await facts.runningTaskIds(2)).toEqual(['s-host-running', 's-review-kind'])

      // `interrupted` is terminal in the shared lifecycle: not unfinished.
      const unfinished = [
        's-host-running',
        's-human',
        's-pending',
        's-review',
        's-review-kind',
        's-running',
        's-running-old',
      ]
      expect(await facts.unfinishedTaskIds(null, 100)).toEqual(unfinished)
      expect(await facts.unfinishedTaskIds('s-pending', 2)).toEqual(['s-review', 's-review-kind'])
      expect(await facts.unfinishedTaskIds('s-running-old', 100)).toEqual([])

      expect(await facts.interruptedTaskIds(null, 100)).toEqual([
        's-interrupted',
        's-interrupted-old',
      ])
      expect(await facts.interruptedTaskIds('s-interrupted', 100)).toEqual(['s-interrupted-old'])
      expect(await facts.interruptedTaskIds(null, 1)).toEqual(['s-interrupted'])

      for (const limit of [0, -1]) {
        expect(await facts.runningTaskIds(limit)).toEqual([])
        expect(await facts.unfinishedTaskIds(null, limit)).toEqual([])
        expect(await facts.interruptedTaskIds(null, limit)).toEqual([])
      }

      // Takeover review (2026-12-02), A-F4: the 60-second sweep read the first 5,000 running
      // tasks and nothing after them. Running tasks are paged like the other two lists.
      expect(await facts.runningTaskIds(2, 's-review-kind')).toEqual(['s-running', 's-running-old'])
      expect(await facts.runningTaskIds(100, 's-host-running')).toEqual([
        's-review-kind',
        's-running',
        's-running-old',
      ])
      expect(await facts.runningTaskIds(100, 's-running-old')).toEqual([])
      expect(await facts.runningTaskIds(100, null)).toHaveLength(4)
    })

    // Takeover review (2026-12-02), A-F6: what the history backfill has to cover, so its progress
    // is the share of the history there is and not of the whole retention period.
    test('the oldest start at or after a moment; a deleted task is not part of the history', async () => {
      const db = harness.db
      await seedBase(db)
      const facts = factsOf(db)
      expect(await facts.oldestStartedAt(T0 - 500 * DAY)).toBeNull()
      await seedTask(db, 'o-new', { startedAt: T0 + 5 * HOUR })
      await seedTask(db, 'o-mid', { startedAt: T0 + 2 * HOUR })
      await seedTask(db, 'o-mid-twin', { startedAt: T0 + 2 * HOUR })
      await seedTask(db, 'o-ancient', { startedAt: T0 - 400 * DAY })
      await seedTask(db, 'o-deleted', { startedAt: T0 + HOUR, deletedAt: T0 + 3 * HOUR })
      expect(await facts.oldestStartedAt(T0)).toBe(T0 + 2 * HOUR)
      expect(await facts.oldestStartedAt(T0 + 2 * HOUR)).toBe(T0 + 2 * HOUR)
      expect(await facts.oldestStartedAt(T0 + 2 * HOUR + 1)).toBe(T0 + 5 * HOUR)
      expect(await facts.oldestStartedAt(T0 - 500 * DAY)).toBe(T0 - 400 * DAY)
      expect(await facts.oldestStartedAt(T0 + 6 * HOUR)).toBeNull()
    })

    // Takeover review (2026-12-02), D-F1: a human operation recorded against a node run (opening
    // a review, a comment, a clarify follow-up) told the statistics that "the task" with the node
    // run's id had changed — a task that does not exist, left behind as a tombstone row, while the
    // real task was never marked.
    test('the task each node run belongs to; a node run that does not exist is absent', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'n-one')
      await seedTask(db, 'n-two')
      const run = (id: string, taskId: string) =>
        nodeRunFixture(db, {
          id,
          taskId,
          nodeId: 'design',
          status: 'done',
          startedAt: T0 + HOUR,
          finishedAt: T0 + 2 * HOUR,
        })
      await run('n-run-a', 'n-one')
      await run('n-run-b', 'n-one')
      await run('n-run-c', 'n-two')
      const facts = factsOf(db)
      const byRun = (rows: readonly { nodeRunId: string; taskId: string }[]) =>
        Object.fromEntries(rows.map((row) => [row.nodeRunId, row.taskId]))
      expect(
        byRun(await facts.tasksOfNodeRuns(['n-run-a', 'n-run-c', 'n-run-missing', 'n-run-a'])),
      ).toEqual({ 'n-run-a': 'n-one', 'n-run-c': 'n-two' })
      expect(await facts.tasksOfNodeRuns(['n-one'])).toEqual([])
      expect(await facts.tasksOfNodeRuns([])).toEqual([])
      // More ids than one statement binds.
      const many = [
        ...Array.from({ length: PROCESS_FACT_ID_BATCH + 5 }, (_, index) => `n-none-${index}`),
        'n-run-b',
      ]
      expect(byRun(await facts.tasksOfNodeRuns(many))).toEqual({ 'n-run-b': 'n-one' })
    })

    test('terminalBetween: terminal statuses finished in [from, to), oldest first, strictly after the cursor', async () => {
      const db = harness.db
      await seedBase(db)
      const from = T0 + DAY
      const to = T0 + 2 * DAY
      await seedTask(db, 't-before', { status: 'failed', finishedAt: from - 1 })
      await seedTask(db, 't-at-from', { status: 'done', finishedAt: from })
      // Interrupted is a terminal status: its finish time is its terminal moment.
      await seedTask(db, 't-interrupted', { status: 'interrupted', finishedAt: from + HOUR })
      // Finished in the same millisecond: the id decides.
      await seedTask(db, 't-tie-b', { status: 'canceled', finishedAt: from + 2 * HOUR })
      await seedTask(db, 't-tie-a', { status: 'done', finishedAt: from + 2 * HOUR })
      await seedTask(db, 't-at-to', { status: 'canceled', finishedAt: to })
      // Not terminal although stamped, terminal without a stamp, deleted.
      await seedTask(db, 't-running-stamped', { status: 'running', finishedAt: from + 3 * HOUR })
      await seedTask(db, 't-done-unstamped', { status: 'done', finishedAt: null })
      await seedTask(db, 't-deleted', {
        status: 'done',
        finishedAt: from + 4 * HOUR,
        deletedAt: from + 5 * HOUR,
      })

      const facts = factsOf(db)
      const all = [
        { taskId: 't-at-from', terminalAt: from },
        { taskId: 't-interrupted', terminalAt: from + HOUR },
        { taskId: 't-tie-a', terminalAt: from + 2 * HOUR },
        { taskId: 't-tie-b', terminalAt: from + 2 * HOUR },
      ]
      expect(await facts.terminalBetween({ from, to, after: null, limit: 100 })).toEqual(all)
      expect(await facts.terminalBetween({ from, to, after: null, limit: 2 })).toEqual(
        all.slice(0, 2),
      )
      expect(
        await facts.terminalBetween({
          from,
          to,
          after: { at: from + HOUR, taskId: 't-interrupted' },
          limit: 100,
        }),
      ).toEqual(all.slice(2))
      // Strictly after the cursor, also inside a tie.
      expect(
        await facts.terminalBetween({
          from,
          to,
          after: { at: from + 2 * HOUR, taskId: 't-tie-a' },
          limit: 100,
        }),
      ).toEqual([{ taskId: 't-tie-b', terminalAt: from + 2 * HOUR }])
      expect(
        await facts.terminalBetween({ from: to, to: to + 1, after: null, limit: 100 }),
      ).toEqual([{ taskId: 't-at-to', terminalAt: to }])
      expect(await facts.terminalBetween({ from, to, after: null, limit: 0 })).toEqual([])
    })
  })

  describe('id lists', () => {
    test('more than 500 ids are refused, an empty list reads nothing, a repeated id is read once', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'batch', { ownerUserId: 'u-owner' })
      await seedTask(db, 'batch-kid', { parentTaskId: 'batch', ownerUserId: 'u-owner' })

      const facts = factsOf(db)
      const tooMany = Array.from({ length: PROCESS_FACT_ID_BATCH + 1 }, (_, index) => `id-${index}`)
      const atLimit = tooMany.slice(1)
      const readers: Record<string, (ids: readonly string[]) => Promise<readonly unknown[]>> = {
        projectionLookup: (ids) => facts.projectionLookup(ids),
        viewers: (ids) => facts.viewers(ids),
        ancestors: (ids) => facts.ancestors(ids),
      }
      for (const [name, read] of Object.entries(readers)) {
        await expect(read(tooMany), name).rejects.toBeInstanceOf(RangeError)
        // Exactly at the limit is a legal batch.
        expect(await read(atLimit), name).toEqual([])
        expect(await read([]), name).toEqual([])
      }
      const thrice = (id: string) => [id, id, id]
      expect(await facts.projectionLookup(thrice('batch'))).toHaveLength(1)
      expect(await facts.viewers(thrice('batch'))).toEqual([
        { unitId: 'batch', userId: 'u-owner', role: 'owner' },
      ])
      expect(await facts.ancestors(thrice('batch-kid'))).toEqual([
        { taskId: 'batch-kid', ancestorIds: ['batch'] },
      ])
    })
  })

  describe('descendants unbound child lookup', () => {
    test('scopes node_runs lookup by parent task_id so SQLite never full-scans node_runs under mostly-NULL child_task_id ANALYZE stats', async () => {
      const db = harness.db
      await seedBase(db)
      await seedTask(db, 'd-parent', { startedAt: T0 + 1 * HOUR })
      await seedTask(db, 'd-other', { startedAt: T0 + 1 * HOUR })
      await seedTask(db, 'd-child', { parentTaskId: 'd-parent', startedAt: T0 + 2 * HOUR })
      await seedTask(db, 'd-orphan', { parentTaskId: 'd-parent', startedAt: T0 + 3 * HOUR })

      // Decoy run on an unrelated parent must not place `d-child`; the earliest run on `d-parent` wins.
      await nodeRunFixture(db, {
        id: 'd-run-decoy',
        taskId: 'd-other',
        nodeId: 'wrong-call',
        status: 'done',
        childTaskId: 'd-child',
        startedAt: T0 + 1 * HOUR,
        finishedAt: T0 + 2 * HOUR,
      })
      await nodeRunFixture(db, {
        id: 'd-run-first',
        taskId: 'd-parent',
        nodeId: 'call-a',
        status: 'done',
        childTaskId: 'd-child',
        startedAt: T0 + 2 * HOUR,
        finishedAt: T0 + 3 * HOUR,
      })
      await nodeRunFixture(db, {
        id: 'd-run-second',
        taskId: 'd-parent',
        nodeId: 'call-b',
        status: 'done',
        childTaskId: 'd-child',
        startedAt: T0 + 3 * HOUR,
        finishedAt: T0 + 4 * HOUR,
      })

      const rawSqlite =
        harness.applicationBinding.provider === 'sqlite'
          ? (
              db as unknown as {
                $client: {
                  exec(sql: string): void
                  prepare(sql: string): unknown
                  query(sql: string): { all(...params: unknown[]): unknown[] }
                }
              }
            ).$client
          : null

      const capturedNodeRunQueries: string[] = []
      let restoreCapture: (() => void) | null = null
      if (rawSqlite !== null) {
        rawSqlite.exec(`
          ANALYZE;
          INSERT OR REPLACE INTO sqlite_stat1(tbl, idx, stat) VALUES
            ('node_runs', 'idx_node_runs_child_task', '3000000 3000000'),
            ('node_runs', 'idx_node_runs_task_seq', '3000000 30 1'),
            ('node_runs', 'idx_node_runs_task', '3000000 30 1 1 1'),
            ('node_runs', 'idx_node_runs_container', '3000000 30 30 1 1');
          ANALYZE sqlite_master;
        `)
        const origPrepare = rawSqlite.prepare.bind(rawSqlite)
        const origQuery = rawSqlite.query.bind(rawSqlite)
        const record = (statement: string) => {
          if (/from\s+"?node_runs"?/iu.test(statement) && /child_task_id/iu.test(statement)) {
            capturedNodeRunQueries.push(statement)
          }
        }
        rawSqlite.prepare = (statement: string) => {
          record(statement)
          return origPrepare(statement)
        }
        rawSqlite.query = (statement: string) => {
          record(statement)
          return origQuery(statement)
        }
        restoreCapture = () => {
          rawSqlite.prepare = origPrepare
          rawSqlite.query = origQuery
        }
      }

      let found: Awaited<ReturnType<ProcessTaskFacts['descendants']>>
      try {
        found = await factsOf(db).descendants(['d-parent'])
      } finally {
        restoreCapture?.()
      }

      expect(found).toEqual([
        {
          unitTaskId: 'd-parent',
          taskId: 'd-child',
          callNodeId: 'call-a',
          callNodeRunId: 'd-run-first',
        },
        {
          unitTaskId: 'd-parent',
          taskId: 'd-orphan',
          callNodeId: null,
          callNodeRunId: null,
        },
      ])

      if (rawSqlite !== null) {
        expect(capturedNodeRunQueries.length).toBeGreaterThan(0)
        for (const statement of capturedNodeRunQueries) {
          const paramCount = (statement.match(/\?/gu) ?? []).length
          const plan = rawSqlite
            .query(`EXPLAIN QUERY PLAN ${statement}`)
            .all(...Array.from({ length: paramCount }, () => 'x')) as { detail: string }[]
          const summary = plan.map((row) => row.detail).join(' | ')
          expect(summary).toContain('SEARCH node_runs USING INDEX')
          expect(summary).not.toContain('SCAN node_runs')
        }
      }
    })
  })
})

// The keyset cursors must stay row-value comparisons: spelled out as `a < ? OR (a = ? AND id < ?)`,
// SQLite picks a multi-index OR under bound parameters and sorts every row (RFC-311, measured on the
// task list page). Results are the same either way, so only the source can tell.
test('RFC-633 process facts: the keyset cursors are row-value comparisons', () => {
  const read = (path: string) =>
    readFileSync(resolve(import.meta.dir, '../src/modules', path), 'utf8')
  const tasks = read('task-execution/infrastructure/processTaskFacts.ts')
  expect(tasks).toContain('sql`(${tasks.startedAt}, ${tasks.id}) < (')
  expect(tasks).toContain('sql`(${tasks.finishedAt}, ${tasks.id}) > (')
  const cases = read('digital-employee/infrastructure/processEmployeeFacts.ts')
  expect(cases).toContain('sql`(${employeeCases.terminalAt}, ${employeeCases.id}) > (')
})
