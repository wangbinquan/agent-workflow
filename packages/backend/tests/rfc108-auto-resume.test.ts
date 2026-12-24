import { rmSync } from 'node:fs'
import { eq } from 'drizzle-orm'
import { REPO_PREP_NODE_ID, TaskRecoveryEventsResponseSchema } from '@agent-workflow/shared'
import { recovery } from './helpers/recoveryAdministration'
import { composeTaskAutoResumeCommand } from '@/modules/task-execution/composition/taskAutoResume'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { closeProviderFixtureApplications } from './helpers/providerFixtureCleanup'
import { buildContractHarness, reqAsAdmin } from './contracts/harness'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-108 T18 (AR-03) — boot auto-resume (default OFF).
//
// 为什么这条测试存在：boot auto-resume 一旦开启，必须只重跑「daemon-restart 致
// interrupted」的任务、且穿过全部护栏。本测试锁定：① 只选 interrupted+daemon-restart
// （放过其它状态/其它 errorSummary）；② 每条成功 resume 记 auto-resume recovery_event；
// ③ 已隔离任务跳过；④ resume 抛错不中断循环、计入熔断；⑤ 熔断触顶后续跳过。
// RFC-707 补充：单条任务在派发前检查失败，也必须让其余候选继续。

import { nodeRunFixture, patchTaskFixture, taskFixture, workflowFixture } from './helpers/model'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, expect, test } from 'bun:test'
import { ulid } from 'ulid'

import { autoResumeInterruptedTasks } from '../src/modules/task-execution/application/recovery/autoResume'
import { __clearDriverLeasesForTest } from './helpers/driverLease'
import {
  listRecoveryEventsForTask,
  recordRecoveryEvent,
} from '../src/modules/task-execution/application/recovery/recoveryEvents'
import { __resetRecoveryCountersForTest } from '../src/platform/health/recoveryCounters'
import {
  clearAutoRecoverySuspension,
  recordAutoRecoveryAttempt,
} from '../src/modules/task-execution/application/recovery/autoRecoveryBreaker'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

const BREAKER = { maxPerWindow: 3, windowMs: 60 * 60 * 1000 }

afterEach(() => {
  __clearDriverLeasesForTest()
  __resetRecoveryCountersForTest()
})

async function seedTask(
  db: PersistenceDb,
  status: string,
  errorSummary: string | null,
  workgroup?: { workgroupId: string; mode: string },
): Promise<string> {
  const wfId = ulid()
  const taskId = ulid()
  const def = { $schema_version: 1, inputs: [], nodes: [], edges: [] }
  await workflowFixture(db, { id: wfId, name: 'w', definition: JSON.stringify(def) })
  await taskFixture(db, {
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    id: taskId,
    name: 't',
    workflowId: wfId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp',
    worktreePath: '/tmp',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: status as 'interrupted',
    errorSummary,
    inputs: '{}',
    startedAt: Date.now(),
    ...(workgroup !== undefined
      ? {
          workgroupId: workgroup.workgroupId,
          workgroupConfigJson: JSON.stringify({ mode: workgroup.mode }),
        }
      : {}),
  })
  return taskId
}

describeEachProvider('RFC-108 T18 — boot auto-resume', (harness) => {
  test('resumes only interrupted+daemon-restart; records an auto-resume event each', async () => {
    const db = harness.db
    const a = await seedTask(db, 'interrupted', 'daemon-restart')
    const b = await seedTask(db, 'interrupted', 'daemon-restart')
    await seedTask(db, 'interrupted', 'node-timeout') // other errorSummary → skipped
    await seedTask(db, 'failed', 'daemon-restart') // other status → skipped
    const operations = createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    const resumedCalls: string[] = []
    const res = await autoResumeInterruptedTasks({
      operations,
      breaker: BREAKER,
      resume: async (id) => {
        resumedCalls.push(id)
      },
    })
    expect(res.resumed.sort()).toEqual([a, b].sort())
    expect(resumedCalls.sort()).toEqual([a, b].sort())
    expect(
      (await listRecoveryEventsForTask(operations, a)).some((e) => e.kind === 'auto-resume'),
    ).toBe(true)
  })

  test('RFC-186 PR-2: turn-engine workgroup tasks ALSO auto-resume (were previously excluded)', async () => {
    const db = harness.db
    const lw = await seedTask(db, 'interrupted', 'daemon-restart', {
      workgroupId: 'wg-lw',
      mode: 'leader_worker',
    })
    const fc = await seedTask(db, 'interrupted', 'daemon-restart', {
      workgroupId: 'wg-fc',
      mode: 'free_collab',
    })
    const dyn = await seedTask(db, 'interrupted', 'daemon-restart', {
      workgroupId: 'wg-dyn',
      mode: 'dynamic_workflow',
    })
    const operations = createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    const res = await autoResumeInterruptedTasks({
      operations,
      breaker: BREAKER,
      resume: async () => {},
    })
    // RFC-186 PR-2 (audit §5 F1): leader_worker / free_collab are no longer left
    // `interrupted` forever — resumeTask → runWorkgroupEngine re-enters. All three
    // turn/DAG modes now resume. (The prior lock asserted ONLY dynamic_workflow;
    // that exclusion was the direct cause of permanently-wedged production tasks.)
    expect(res.resumed.sort()).toEqual([lw, fc, dyn].sort())
  })

  test('skips a quarantined task', async () => {
    const db = harness.db
    const a = await seedTask(db, 'interrupted', 'daemon-restart')
    const operations = createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    // Trip the breaker for `a` (4 attempts > maxPerWindow 3 → suspended).
    for (let i = 0; i < 4; i++) {
      await recordAutoRecoveryAttempt(operations, a, BREAKER, 1000)
    }
    const res = await autoResumeInterruptedTasks({
      operations,
      breaker: BREAKER,
      resume: async () => {},
    })
    expect(res.resumed).not.toContain(a)
    expect(res.skipped).toContain(a)
    // clearing the quarantine makes it eligible again
    await clearAutoRecoverySuspension(operations, a)
    const res2 = await autoResumeInterruptedTasks({
      operations,
      breaker: BREAKER,
      resume: async () => {},
    })
    expect(res2.resumed).toContain(a)
  })

  test('a throwing resume does not abort the loop and is not counted as resumed', async () => {
    const db = harness.db
    const a = await seedTask(db, 'interrupted', 'daemon-restart')
    const b = await seedTask(db, 'interrupted', 'daemon-restart')
    const operations = createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    }).recoveryAdministration
    const res = await autoResumeInterruptedTasks({
      operations,
      breaker: BREAKER,
      resume: async (id) => {
        if (id === a) throw new Error('snapshot-lost')
      },
    })
    expect(res.resumed).toEqual([b])
    expect(res.skipped).toContain(a)
  })
})

// RFC-707 AC-03..05. An answered continuation can be interrupted while the task
// still awaits a human. Observe the task before dispatch and through the HTTP reader.
const breaker = { maxPerWindow: 1, windowMs: 1000 }
const t = 1_800_000_000_000

async function seed(
  db: PersistenceDb,
  kind: 'ordinary' | 'answered' | 'twice' | 'waiting' | 'unrelated' | 'prep' = 'ordinary',
) {
  const id = ulid()
  const workflowId = ulid()
  const definition = JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] })
  await workflowFixture(db, { id: workflowId, name: workflowId, definition })
  const interrupted = kind === 'ordinary' || kind === 'prep'
  await taskFixture(db, {
    id,
    workflowId,
    workflowSnapshot: definition,
    name: id,
    repoPath: '/tmp',
    worktreePath: kind === 'prep' ? '' : '/tmp',
    baseBranch: 'main',
    branch: id,
    status: interrupted ? 'interrupted' : 'awaiting_human',
    errorSummary: interrupted ? 'daemon-restart' : null,
    inputs: '{}',
    startedAt: t - 1,
    executionLineageId: id,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
    ]),
  })
  if (kind !== 'ordinary') {
    for (let i = 0; i < (kind === 'twice' ? 2 : 1); i++) {
      await nodeRunFixture(db, {
        id: ulid(),
        taskId: id,
        nodeId: kind === 'prep' ? REPO_PREP_NODE_ID : 'member-' + i,
        status: kind === 'waiting' ? 'awaiting_human' : 'interrupted',
        rerunCause:
          kind === 'waiting'
            ? 'clarify-park'
            : kind === 'unrelated'
              ? 'wg-assignment'
              : kind === 'prep'
                ? null
                : i
                  ? 'cross-clarify-questioner-rerun'
                  : 'clarify-answer',
        iteration: 0,
        retryIndex: 0,
        startedAt: t - 1,
      })
    }
  }
  return id
}

async function state(db: PersistenceDb, id: string) {
  const { tasks } = tablesOf(db)
  const [row] = await db
    .select({
      status: tasks.status,
      attempts: tasks.autoRecoveryAttempts,
      start: tasks.autoRecoveryWindowStartedAt,
      suspended: tasks.autoRecoverySuspended,
    })
    .from(tasks)
    .where(eq(tasks.id, id))
  if (!row) throw new Error('missing task ' + id)
  const events = await recovery(db).listEventsForTask(id, 50)
  return { ...row, events }
}

async function dispatch(db: PersistenceDb, id: string) {
  await patchTaskFixture(db, { id }, { status: 'pending' })
}

describeEachProvider('RFC-707 recovery selection, cost and history', (harness) => {
  for (const scope of ['omitted', 'empty', 'A', 'A twice and unknown'] as const) {
    test('AC-03 scope ' + scope, async () => {
      const { db } = harness
      const a = await seed(db),
        b = await seed(db),
        c = await seed(db, 'waiting')
      const before = await Promise.all([a, b, c].map((id) => state(db, id)))
      const calls: string[] = []
      const result = await composeTaskAutoResumeCommand({
        recovery: recovery(db),
        resume: {
          async resume(id) {
            calls.push(id)
            await dispatch(db, id)
          },
        },
        repositoryPreparation: {
          async retry() {
            throw new Error('unexpected preparation')
          },
        },
      }).run({
        breaker,
        ...(scope === 'omitted'
          ? {}
          : { taskIds: scope === 'empty' ? [] : scope === 'A' ? [a] : [a, 'unknown', a] }),
      })
      const expected = scope === 'omitted' ? [a, b] : scope === 'empty' ? [] : [a]
      expect(calls.sort()).toEqual(expected.sort())
      expect([...result.resumed].sort()).toEqual(expected)
      expect(result.skipped).toEqual([])
      for (const [i, id] of [a, b, c].entries()) {
        const after = await state(db, id)
        if (!expected.includes(id)) expect(after).toEqual(before[i]!)
        else {
          expect(after).toMatchObject({ status: 'pending', attempts: 1, suspended: false })
          expect(after.events.map((e) => [e.taskId, e.kind])).toEqual([[id, 'auto-resume']])
        }
      }
    })
  }

  test('AC-03 targeted recovery leaves answered and preparing tasks alone until selected', async () => {
    const { db } = harness
    const plain = await seed(db)
    const answered = await seed(db, 'answered')
    const prep = await seed(db, 'prep')
    const excluded = () => Promise.all([state(db, answered), state(db, prep)])
    const before = await excluded()
    const resumed: string[] = []
    const retried: string[] = []
    const command = composeTaskAutoResumeCommand({
      recovery: recovery(db),
      resume: {
        async resume(id) {
          resumed.push(id)
          await dispatch(db, id)
        },
      },
      repositoryPreparation: {
        async retry(id) {
          retried.push(id)
          await dispatch(db, id)
        },
      },
    })

    for (const taskIds of [[plain], []]) {
      const result = await command.run({ taskIds, breaker })
      expect({ resumed, retried }).toEqual({ resumed: [plain], retried: [] })
      expect(result).toEqual({ resumed: taskIds, skipped: [] })
      expect(await excluded()).toEqual(before)
    }

    // Both excluded tasks must actually be eligible, and take different paths.
    const result = await command.run({ taskIds: [answered, prep], breaker })
    expect([...result.resumed].sort()).toEqual([answered, prep].sort())
    expect(result.skipped).toEqual([])
    expect({ resumed, retried }).toEqual({ resumed: [plain, answered], retried: [prep] })
    for (const id of [answered, prep]) {
      const after = await state(db, id)
      expect(after).toMatchObject({ status: 'pending', attempts: 1, suspended: false })
      expect(after.events).toHaveLength(1)
      expect(after.events[0]).toMatchObject({
        taskId: id,
        kind: 'auto-resume',
        reason: id === prep ? 'autoResumeOnBoot:repo-prep' : 'autoResumeOnBoot',
      })
      expect(JSON.parse(after.events[0]!.beforeJson!)).toEqual({
        status: id === prep ? 'interrupted' : 'awaiting_human',
      })
    }
  })

  test('AC-03 first dispatch failure costs one attempt and does not abort its sibling', async () => {
    const { db } = harness
    const ids = [await seed(db), await seed(db)]
    const calls: string[] = []
    const result = await autoResumeInterruptedTasks({
      operations: recovery(db),
      breaker,
      async resume(id) {
        calls.push(id)
        if (calls.length === 1) throw new Error('dispatch unavailable')
        await dispatch(db, id)
      },
    })
    expect([...calls].sort()).toEqual(ids.sort())
    const [failed, ok] = calls as [string, string]
    expect(result).toEqual({ resumed: [ok], skipped: [failed] })
    expect(await state(db, failed)).toMatchObject({
      status: 'interrupted',
      attempts: 1,
      suspended: false,
      events: [],
    })
    const success = await state(db, ok)
    expect(success).toMatchObject({ status: 'pending', attempts: 1, suspended: false })
    expect(success.events.map((e) => [e.taskId, e.kind])).toEqual([[ok, 'auto-resume']])
  })

  test('AC-03 bad suspension and attempt rows do not starve later resumes or preparation', async () => {
    const { db } = harness
    const bad = await seed(db)
    const badPrep = await seed(db, 'prep')
    const good = await seed(db)
    const goodPrep = await seed(db, 'prep')
    const operations = recovery(db)
    const rows = await operations.listAutoResumeCandidates()
    const ordered = [bad, badPrep, good, goodPrep].map((id) => rows.find((row) => row.id === id)!)
    const calls: string[] = []
    const result = await autoResumeInterruptedTasks({
      operations: {
        ...operations,
        listAutoResumeCandidates: async () => ordered,
        async isAutoRecoverySuspended(id) {
          if (id === bad) throw new Error('unreadable suspension')
          return operations.isAutoRecoverySuspended(id)
        },
        async recordAutoRecoveryAttempt(input) {
          if (input.taskId === badPrep) throw new Error('bad counter')
          return operations.recordAutoRecoveryAttempt(input)
        },
      },
      breaker,
      async resume(id) {
        calls.push('resume:' + id)
        await dispatch(db, id)
      },
      async retryRepoPrep(id) {
        calls.push('prep:' + id)
        await dispatch(db, id)
      },
    })
    expect(result).toEqual({ resumed: [good, goodPrep], skipped: [bad, badPrep] })
    expect(calls).toEqual(['resume:' + good, 'prep:' + goodPrep])
    for (const id of [bad, badPrep])
      expect(await state(db, id)).toMatchObject({ attempts: 0, status: 'interrupted', events: [] })
    for (const id of [good, goodPrep])
      expect(await state(db, id)).toMatchObject({ attempts: 1, status: 'pending' })
  })

  test('boot auto-resume still reports a failed candidate scan', async () => {
    const failure = new Error('scan unavailable')
    await expect(
      autoResumeInterruptedTasks({
        operations: {
          ...recovery(harness.db),
          async listAutoResumeCandidates() {
            throw failure
          },
        },
        breaker,
        async resume() {},
      }),
    ).rejects.toBe(failure)
  })

  test('AC-04 999 / 1000 / 1001 ms from the first attempt', async () => {
    const { db } = harness
    const operations = recovery(db)
    const ids = [await seed(db), await seed(db), await seed(db)]
    const calls: string[] = []
    const scan = (taskIds: string[], now: number) =>
      autoResumeInterruptedTasks({
        operations,
        breaker,
        taskIds,
        now: () => now,
        async resume(id) {
          calls.push(id)
        },
      })
    await scan(ids, t)
    expect(calls.splice(0).sort()).toEqual([...ids].sort())
    for (const [i, id] of ids.entries()) {
      const now = t + 999 + i
      const result = await scan([id], now)
      const paused = i === 0
      expect(calls.splice(0)).toEqual(paused ? [] : [id])
      expect(result).toEqual(
        paused ? { resumed: [], skipped: [id] } : { resumed: [id], skipped: [] },
      )
      const row = await state(db, id)
      expect(row).toMatchObject({
        status: 'interrupted',
        start: paused ? t : now,
        attempts: paused ? 2 : 1,
        suspended: paused,
      })
      expect(row.events.map((e) => [e.taskId, e.kind, e.createdAt])).toEqual([
        [id, paused ? 'quarantine' : 'auto-resume', now],
        [id, 'auto-resume', t],
      ])
    }
  })

  test('AC-04 N=2, N+1, repeat beyond expiry and clear only A', async () => {
    const { db } = harness
    const a = await seed(db),
      b = await seed(db)
    const operations = recovery(db)
    const calls: string[] = []
    const scan = (now: number) =>
      autoResumeInterruptedTasks({
        operations,
        breaker: { ...breaker, maxPerWindow: 2 },
        now: () => now,
        async resume(id) {
          calls.push(id)
        },
      })
    for (const now of [t, t + 1]) {
      await scan(now)
      expect(calls.splice(0).sort()).toEqual([a, b].sort())
      for (const id of [a, b])
        expect(await state(db, id)).toMatchObject({
          attempts: now - t + 1,
          suspended: false,
          start: t,
        })
    }
    await scan(t + 2)
    const snapshots = await Promise.all([a, b].map((id) => state(db, id)))
    for (const row of snapshots) {
      expect(row).toMatchObject({ attempts: 3, suspended: true, start: t })
      expect(row.events.map((e) => e.kind)).toEqual(['quarantine', 'auto-resume', 'auto-resume'])
    }
    await scan(t + 2000)
    expect(await Promise.all([a, b].map((id) => state(db, id)))).toEqual(snapshots)
    await clearAutoRecoverySuspension(operations, a)
    expect(await state(db, a)).toEqual({
      ...snapshots[0]!,
      start: null,
      attempts: 0,
      suspended: false,
    })
    expect(await state(db, b)).toEqual(snapshots[1]!)
    expect(calls).toEqual([])
    expect(await scan(t + 2001)).toEqual({ resumed: [a], skipped: [b] })
    expect(calls).toEqual([a])
    expect(await state(db, a)).toMatchObject({ attempts: 1, suspended: false, start: t + 2001 })
    expect(await state(db, b)).toEqual(snapshots[1]!)
  })

  test('AC-05 event uses selected task status even after dispatch, deduplicates, keeps historical JSON', async () => {
    const { db } = harness
    const operations = recovery(db)
    const ordinary = await seed(db),
      answered = await seed(db, 'answered'),
      twice = await seed(db, 'twice')
    const untouched = [await seed(db, 'waiting'), await seed(db, 'unrelated')]
    const prep = await seed(db, 'prep')
    await recordRecoveryEvent(operations, {
      taskId: answered,
      kind: 'auto-resume',
      reason: 'legacy',
      before: { status: 'interrupted' },
      now: t - 1,
    })
    const history = (await state(db, answered)).events
    expect(history).toHaveLength(1)
    const initial = new Map<string, Awaited<ReturnType<typeof state>>>()
    for (const id of [ordinary, answered, twice, prep, ...untouched])
      initial.set(id, await state(db, id))
    const calls: string[] = [],
      retries: string[] = []
    await autoResumeInterruptedTasks({
      operations,
      breaker,
      now: () => t,
      async resume(id) {
        calls.push(id)
        await dispatch(db, id)
      },
      async retryRepoPrep(id) {
        retries.push(id)
        await dispatch(db, id)
      },
    })
    expect(calls.sort()).toEqual([ordinary, answered, twice].sort())
    expect(retries).toEqual([prep])
    for (const id of untouched) expect(await state(db, id)).toEqual(initial.get(id)!)
    for (const id of [ordinary, prep, answered, twice]) {
      const before = initial.get(id)!
      expect(before.status).toBe(id === ordinary || id === prep ? 'interrupted' : 'awaiting_human')
      const row = await state(db, id)
      expect(row).toMatchObject({ status: 'pending', attempts: 1, suspended: false })
      expect(row.events.slice(1)).toEqual([...before.events])
      expect(row.events[0]).toMatchObject({
        taskId: id,
        kind: 'auto-resume',
        reason: id === prep ? 'autoResumeOnBoot:repo-prep' : 'autoResumeOnBoot',
        actor: 'system',
        createdAt: t,
      })
      expect(JSON.parse(row.events[0]!.beforeJson!)).toEqual({ status: before.status })
      expect(JSON.parse(row.events[0]!.afterJson!)).toEqual({ status: 'pending' })
    }
  })

  test('AC-05 missing preparation entry costs nothing, failed preparation leaves no success', async () => {
    const { db } = harness
    const id = await seed(db, 'prep')
    const before = await state(db, id)
    const calls: string[] = []
    const options = {
      operations: recovery(db),
      breaker,
      async resume(taskId: string) {
        calls.push(taskId)
      },
    }
    expect(await autoResumeInterruptedTasks(options)).toEqual({ resumed: [], skipped: [id] })
    expect(await state(db, id)).toEqual(before)
    await autoResumeInterruptedTasks({
      ...options,
      async retryRepoPrep(taskId) {
        calls.push('prep:' + taskId)
        throw new Error('offline')
      },
    })
    expect(calls).toEqual(['prep:' + id])
    expect(await state(db, id)).toMatchObject({ status: 'interrupted', attempts: 1, events: [] })
  })
})

test('RFC-707 AC-05 SQLite HTTP returns the selected task snapshot once per task', async () => {
  const { db, app, homePath } = await buildContractHarness()
  try {
    const normal = await seed(db),
      answered = await seed(db, 'twice')
    const operations = recovery(db)
    await recordRecoveryEvent(operations, {
      taskId: answered,
      kind: 'auto-resume',
      reason: 'historical',
      before: { status: 'interrupted' },
      now: t - 1,
    })
    const legacy = (await state(db, answered)).events
    expect(legacy).toHaveLength(1)
    await autoResumeInterruptedTasks({
      operations,
      breaker,
      taskIds: [normal, answered],
      now: () => t,
      resume: (id) => dispatch(db, id),
    })
    for (const id of [normal, answered]) {
      const response = await reqAsAdmin(app, 'GET', '/api/tasks/' + id + '/recovery-events')
      expect(response.status).toBe(200)
      const { events, suspended } = TaskRecoveryEventsResponseSchema.parse(await response.json())
      expect(suspended).toBe(false)
      expect(events.slice(1)).toEqual(id === normal ? [] : [...legacy])
      expect(events[0]).toMatchObject({
        taskId: id,
        kind: 'auto-resume',
        reason: 'autoResumeOnBoot',
        createdAt: t,
      })
      expect(JSON.parse(events[0]!.beforeJson!)).toEqual({
        status: id === normal ? 'interrupted' : 'awaiting_human',
      })
      expect(JSON.parse(events[0]!.afterJson!)).toEqual({ status: 'pending' })
    }
  } finally {
    await closeProviderFixtureApplications(db)
    rmSync(homePath, { recursive: true, force: true })
  }
}, 30000)
