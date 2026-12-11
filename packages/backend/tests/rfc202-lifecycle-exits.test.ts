import { humanGateBadgeViewer } from '@/modules/collaboration/application/humanGateBadges'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
import { deleteWorkflow } from './helpers/resourceCatalogDeletion'
// RFC-202 — lifecycle exits & terminal sweep locks (T2/T3/T5/T6).
//
// WHY THIS FILE EXISTS: the 2026-07-16 UX audit found dead tasks' clarify /
// review gates lingering forever in the inbox (R8), no cancel exit from
// awaiting_* (P1 F-15), silently orphaned schedules on workflow deletion
// (P1 F-12), and write paths that accepted answers/decisions into terminal
// tasks. These tests lock the fixes end-to-end at the service layer. If a
// refactor turns any of these red, one of those audit P0/P1s is back.

import {
  type NodeRunFixtureSpec,
  type TaskFixtureSpec,
  nodeRunFixture,
  readTaskFixtures,
  readWorkflowFixtures,
  taskFixture,
  workflowFixture,
  readClarifyRoundFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { insertClarifyRoundRaw } from './clarify-fixtures'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { createHumanGateTerminalSweepCommand } from '../src/modules/collaboration/infrastructure/humanGateTerminalSweep'
import { trySetTaskStatus } from '@/modules/task-execution/infrastructure/taskLifecycle'
import { installTaskLifecycleAfterCommitTestPump } from './helpers/taskLifecycleCommittedEvents'
import { cancelViaEngine } from './helpers/cancelEngine'
import { sealRoundQuestions } from './helpers/clarifyUseCases'
import { listReviewSummaries } from './helpers/reviewUseCases'
import { countPendingReviews } from '@/modules/collaboration/infrastructure/review/pendingReviewCount'
import { submitReviewDecision } from './helpers/reviewUseCases'
import { listClarifyRoundSummaries } from '../src/modules/collaboration/infrastructure/clarifyRounds'
import { scheduledRowsReferencingWorkflow } from '../src/modules/resource-catalog/infrastructure/legacy/workflow'
import { ConflictError } from '../src/platform/errors/domainErrors'
import { buildActor } from './helpers/auth/actor'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

type TaskStatusCol = TaskFixtureSpec['status']
type NodeRunStatusCol = NodeRunFixtureSpec['status']

async function seedTask(
  db: PersistenceDb,
  opts: { status?: TaskStatusCol; ownerUserId?: string | null } = {},
): Promise<{ taskId: string; workflowId: string }> {
  const workflowId = ulid()
  const taskId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: `wf-${taskId.slice(-6)}`,
    definition: '{}',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await taskFixture(db, {
    id: taskId,
    name: `task-${taskId.slice(-6)}`,
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: opts.status ?? 'running',
    inputs: '{}',
    startedAt: Date.now(),
    ownerUserId: opts.ownerUserId ?? null,
  })
  return { taskId, workflowId }
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  status: NodeRunStatusCol,
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    status,
    retryIndex: 0,
    iteration: 0,
    startedAt: Date.now(),
  })
  return id
}

async function seedClarifyRound(
  db: PersistenceDb,
  taskId: string,
  kind: 'self' | 'cross',
  intermediaryNodeRunId: string,
  status: PersistenceTables['clarifyRounds']['$inferInsert']['status'] = 'awaiting_human',
): Promise<string> {
  const id = ulid()
  await insertClarifyRoundRaw(db, {
    id,
    taskId,
    kind,
    askingNodeId: 'asker',
    askingNodeRunId: intermediaryNodeRunId,
    ...(kind === 'cross' ? { designerNodeId: 'designer' } : {}),
    intermediaryNodeId: kind === 'self' ? 'clarify_x' : 'xclarify_x',
    intermediaryNodeRunId,
    loopIter: 0,
    iteration: 0,
    questions: JSON.stringify([{ id: 'q1', question: 'which?' }]),
    status,
    createdAt: Date.now(),
  })
  return id
}

describeEachProvider('RFC-202 T2 — terminal sweep', (provider) => {
  let db: PersistenceDb
  let uninstallAfterCommitPump: (() => void) | null = null
  beforeEach(() => {
    db = provider.db
  })
  afterEach(async () => {
    uninstallAfterCommitPump?.()
  })

  test('mixed self+cross sweep: self→canceled, cross→abandoned (0031 CHECK safe), review parks canceled, one call', async () => {
    const { taskId } = await seedTask(db, { status: 'canceled' })
    const selfRun = await seedRun(db, taskId, 'clarify_x', 'awaiting_human')
    const crossRun = await seedRun(db, taskId, 'xclarify_x', 'awaiting_human')
    const reviewRun = await seedRun(db, taskId, 'rev_x', 'awaiting_review')
    await seedClarifyRound(db, taskId, 'self', selfRun)
    await seedClarifyRound(db, taskId, 'cross', crossRun)

    const sweep = createHumanGateTerminalSweepCommand(db, taskExecutionParticipants)
    const result = await sweep.run({ taskId, cause: 'task-canceled' })
    expect(result.sealedSelfRounds).toBe(1)
    expect(result.abandonedCrossRounds).toBe(1)

    const { clarifyRounds, nodeRuns } = tablesOf(db)
    const rounds = await db.select().from(clarifyRounds).where(eq(clarifyRounds.taskId, taskId))
    expect(rounds.find((r) => r.kind === 'self')?.status).toBe('canceled')
    const cross = rounds.find((r) => r.kind === 'cross')
    expect(cross?.status).toBe('abandoned')
    expect(cross?.abandonedAt).not.toBeNull()

    const runs = await db
      .select(nodeRunFixtureColumns(db))
      .from(nodeRuns)
      .where(eq(nodeRuns.taskId, taskId))
    expect(runs.find((r) => r.id === selfRun)?.status).toBe('canceled')
    expect(runs.find((r) => r.id === crossRun)?.status).toBe('canceled')
    expect(runs.find((r) => r.id === reviewRun)?.status).toBe('canceled')
    expect(runs.find((r) => r.id === reviewRun)?.errorMessage).toBe('task-canceled')

    const sessions = await db
      .select()
      .from(clarifyRounds)
      .where(and(eq(clarifyRounds.taskId, taskId), eq(clarifyRounds.kind, 'self')))

    expect(sessions[0]?.status).toBe('canceled')
    const xsessions = await db
      .select()
      .from(clarifyRounds)
      .where(and(eq(clarifyRounds.taskId, taskId), eq(clarifyRounds.kind, 'cross')))

    expect(xsessions[0]?.status).toBe('abandoned')

    // idempotent: second sweep is a no-op
    const again = await sweep.run({ taskId, cause: 'task-canceled' })
    expect(again.sealedSelfRounds).toBe(0)
    expect(again.abandonedCrossRounds).toBe(0)
    expect(again.canceledRuns.length).toBe(0)
  })

  test('terminal hook fires on done/canceled, not on failed; hook failure never blocks the transition', async () => {
    const calls: Array<{ taskId: string; to: string }> = []
    uninstallAfterCommitPump = installTaskLifecycleAfterCommitTestPump(db, {
      onTerminalTask(_db, taskId, to) {
        calls.push({ taskId, to })
        throw new Error('projector boom — must not block')
      },
    })
    const a = await seedTask(db, { status: 'running' })
    const won = await trySetTaskStatus({
      db,
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      taskId: a.taskId,
      to: 'canceled',
      allowedFrom: ['running'],
      reason: 'test',
    })
    expect(won).toBe(true)
    const row = (await readTaskFixtures(db, { id: a.taskId }))[0]!
    expect(row.status).toBe('canceled')
    expect(calls).toEqual([{ taskId: a.taskId, to: 'canceled' }])

    const b = await seedTask(db, { status: 'running' })
    await trySetTaskStatus({
      db,
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      taskId: b.taskId,
      to: 'failed',
      allowedFrom: ['running'],
      reason: 'test',
    })
    // failed is revivable — no sweep
    expect(calls.length).toBe(1)
  })
})

describeEachProvider('RFC-202 T3 — cancel from awaiting_*', (provider) => {
  let db: PersistenceDb
  let uninstallAfterCommitPump: (() => void) | null = null
  // RFC-359 W4-B3：终态清扫只有一份异步实现（统一事务原语），提交后钩子里是 fire-and-forget；
  // 用例要断言清扫结果就得等它落定，而不是假设 SQLite 侧仍是同步完成。
  let terminalSweeps: Promise<unknown>[] = []
  beforeEach(() => {
    db = provider.db
    terminalSweeps = []
    uninstallAfterCommitPump = installTaskLifecycleAfterCommitTestPump(db, {
      onTerminalTask(hookDb, taskId) {
        terminalSweeps.push(
          createHumanGateTerminalSweepCommand(hookDb, taskExecutionParticipants).run({
            taskId,
            cause: 'task-canceled',
          }),
        )
        return Promise.all(terminalSweeps)
      },
    })
  })
  afterEach(() => {
    uninstallAfterCommitPump?.()
  })

  test('awaiting_human task cancels via the fallback CAS and its open round is sealed', async () => {
    const { taskId } = await seedTask(db, { status: 'awaiting_human' })
    const run = await seedRun(db, taskId, 'clarify_x', 'awaiting_human')
    await seedClarifyRound(db, taskId, 'self', run)
    const out = await cancelViaEngine(db, taskId)
    expect(out.status).toBe('canceled')
    await Promise.all(terminalSweeps)
    const { clarifyRounds, nodeRuns } = tablesOf(db)
    const round = (
      await db.select().from(clarifyRounds).where(eq(clarifyRounds.taskId, taskId))
    )[0]!
    expect(round.status).toBe('canceled')
    const runRow = (
      await db.select(nodeRunFixtureColumns(db)).from(nodeRuns).where(eq(nodeRuns.id, run))
    )[0]!
    expect(runRow.status).toBe('canceled')
    // RFC-328 cancels live node rows inside the task-status transaction. The
    // post-commit terminal sweep must still retain its transition-time cause
    // so historical clarify detail does not fall back to a generic banner.
    expect(runRow.errorMessage).toBe('task-canceled')
  })

  test('awaiting_review task cancels', async () => {
    const { taskId } = await seedTask(db, { status: 'awaiting_review' })
    await seedRun(db, taskId, 'rev_x', 'awaiting_review')
    const out = await cancelViaEngine(db, taskId)
    expect(out.status).toBe('canceled')
  })

  test('terminal task still 409s with the terminal wording', async () => {
    const { taskId } = await seedTask(db, { status: 'done' })
    await expect(cancelViaEngine(db, taskId)).rejects.toThrow(/already terminal/)
  })
})

describeEachProvider('RFC-202 T2-4 — write-path terminal guards', (provider) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = provider.db
  })

  test('sealRoundQuestions refuses answers into a done/canceled task BEFORE persisting', async () => {
    const { taskId } = await seedTask(db, { status: 'done' })
    const run = await seedRun(db, taskId, 'clarify_x', 'awaiting_human')
    await seedClarifyRound(db, taskId, 'self', run)
    await expect(
      sealRoundQuestions({
        taskExecutionParticipants,
        db,
        originNodeRunId: run,
        answers: [
          {
            questionId: 'q1',
            selectedOptionIndices: [],
            selectedOptionLabels: [],
            customText: 'x',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'task-terminal' })
    // answers were NOT persisted
    const round = (await readClarifyRoundFixtures(db, { taskId }))[0]!
    expect(round.status).toBe('awaiting_human')
    expect(round.answers ?? null).toBeNull()
  })

  test('submitReviewDecision refuses decisions on a canceled task', async () => {
    const { taskId } = await seedTask(db, { status: 'canceled' })
    const run = await seedRun(db, taskId, 'rev_x', 'awaiting_review')
    const { docVersions } = tablesOf(db)
    await insertOne(db, docVersions, {
      id: ulid(),
      taskId,
      reviewNodeId: 'rev_x',
      reviewNodeRunId: run,
      sourceNodeId: 'src',
      sourcePortName: 'doc',
      reviewIteration: 0,
      versionIndex: 1,
      ...contentRowColumns(
        legacyContentRef('review-body-path', 'local-file', '/tmp/nonexistent.md'),
      ),
      decision: 'pending',
      createdAt: Date.now(),
    })

    await expect(
      submitReviewDecision(
        withO2Closure({
          db,
          appHome: '/tmp',
          nodeRunId: run,
          decision: 'approved',
          expectedReviewIteration: 0,
        }),
      ),
    ).rejects.toMatchObject({ code: 'task-terminal' })
  })
})

describeEachProvider('RFC-202 T6 — inbox terminal filtering (before pagination)', (provider) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = provider.db
  })

  test('clarify awaiting list drops terminal-task rounds even when zombies fill the page window', async () => {
    // 3 zombie rounds on a FAILED task (newer), 1 live round on a running task (older).
    const dead = await seedTask(db, { status: 'failed' })
    const live = await seedTask(db, { status: 'running' })
    const liveRun = await seedRun(db, live.taskId, 'clarify_x', 'awaiting_human')
    await seedClarifyRound(db, live.taskId, 'self', liveRun)
    await Bun.sleep(2) // ensure zombies sort newer (createdAt desc)
    for (let i = 0; i < 3; i++) {
      const r = await seedRun(db, dead.taskId, `clarify_z${i}`, 'awaiting_human')
      await seedClarifyRound(db, dead.taskId, 'self', r)
    }
    // limit=2 < zombie count: without filter-before-slice the live round vanishes.
    const page = await listClarifyRoundSummaries(db, taskExecutionParticipants, {
      status: 'awaiting_human',
      limit: 2,
    })
    expect(page.length).toBe(1)
    expect(page[0]!.taskId).toBe(live.taskId)
    // explicit historical query stays unfiltered
    const all = await listClarifyRoundSummaries(db, taskExecutionParticipants, {
      status: 'all',
      limit: 100,
    })
    expect(all.length).toBe(4)
  })

  test('review pending list + count drop terminal-task rounds; count is exact past the page size', async () => {
    const mk = async (status: TaskStatusCol) => {
      const t = await seedTask(db, { status })
      const run = await seedRun(db, t.taskId, 'rev_x', 'awaiting_review')
      const { docVersions } = tablesOf(db)
      await insertOne(db, docVersions, {
        id: ulid(),
        taskId: t.taskId,
        reviewNodeId: 'rev_x',
        reviewNodeRunId: run,
        sourceNodeId: 'src',
        sourcePortName: 'doc',
        reviewIteration: 0,
        versionIndex: 1,
        ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', '/tmp/x.md')),
        decision: 'pending',
        createdAt: Date.now(),
      })

      return t.taskId
    }
    const liveIds = [await mk('running'), await mk('awaiting_review'), await mk('running')]
    await mk('canceled')
    await mk('failed')
    const pending = await listReviewSummaries(db, taskExecutionParticipants, {
      status: 'pending',
      limit: 100,
    })
    expect(pending.map((p) => p.taskId).sort()).toEqual([...liveIds].sort())
    // pagination window: limit 2 returns 2 LIVE rounds (zombies must not consume the window)
    const page = await listReviewSummaries(db, taskExecutionParticipants, {
      status: 'pending',
      limit: 2,
    })
    expect(page.length).toBe(2)
    expect(page.every((p) => liveIds.includes(p.taskId))).toBe(true)
    expect(await countPendingReviews(db, taskExecutionParticipants, humanGateBadgeViewer())).toBe(3)
  })
})

describeEachProvider('RFC-202 T5 — deleteWorkflow scheduled-task guard', (provider) => {
  let db: PersistenceDb
  beforeEach(() => {
    db = provider.db
  })

  async function seedSchedule(workflowId: string, owner: string, name: string): Promise<string> {
    const id = ulid()
    const { scheduledTasks } = tablesOf(db)
    await insertOne(db, scheduledTasks, {
      id,
      name,
      ownerUserId: owner,
      enabled: true,
      scheduleSpec: JSON.stringify({ kind: 'interval', everyMinutes: 60 }),
      launchKind: 'workflow',
      launchPayload: JSON.stringify({ workflowId, name: 'x', inputs: {} }),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    return id
  }

  test('pure helper: matches workflow payloads, skips other kinds and malformed JSON', () => {
    const rows = [
      { id: 'a', launchKind: 'workflow', launchPayload: JSON.stringify({ workflowId: 'W1' }) },
      { id: 'b', launchKind: 'agent', launchPayload: JSON.stringify({ workflowId: 'W1' }) },
      { id: 'c', launchKind: 'workflow', launchPayload: '{not json' },
      { id: 'd', launchKind: 'workflow', launchPayload: JSON.stringify({ workflowId: 'W2' }) },
    ]
    expect(scheduledRowsReferencingWorkflow(rows, 'W1').map((r) => r.id)).toEqual(['a'])
  })

  test('delete is 409-blocked; details list only principal-visible schedules + hiddenCount', async () => {
    const owner = 'user-owner'
    const { workflowId } = await (async () => {
      const workflowId = ulid()
      await workflowFixture(db, {
        id: workflowId,
        name: 'wf-guarded',
        definition: '{}',
        version: 1,
        ownerUserId: owner,
        visibility: 'public',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })

      return { workflowId }
    })()
    await seedSchedule(workflowId, owner, 'mine-daily')
    await seedSchedule(workflowId, 'user-other', 'their-private')

    const actor = buildActor({
      user: { id: owner, username: 'o', displayName: 'o', role: 'user', status: 'active' },
      source: 'session',
    })
    try {
      await deleteWorkflow(
        db,
        workflowId,
        { expectedVersion: 1, clientMutationId: ulid() },
        { kind: 'actor', actor },
      )
      throw new Error('expected ConflictError')
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictError)
      const ce = err as ConflictError
      expect(ce.code).toBe('workflow-scheduled-referenced')
      const details = ce.details as {
        scheduledCount: number
        visibleScheduled: Array<{ id: string; name: string }>
        hiddenCount: number
      }
      expect(details.scheduledCount).toBe(2)
      expect(details.visibleScheduled.map((v) => v.name)).toEqual(['mine-daily'])
      expect(details.hiddenCount).toBe(1)
    }
    // workflow still present
    expect((await readWorkflowFixtures(db, { id: workflowId })).length).toBe(1)
  })

  test('no referencing schedules → delete proceeds', async () => {
    const workflowId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: 'wf-free',
      definition: '{}',
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    await deleteWorkflow(
      db,
      workflowId,
      { expectedVersion: 1, clientMutationId: ulid() },
      { kind: 'system', reason: 'test' },
    )
    expect((await readWorkflowFixtures(db, { id: workflowId })).length).toBe(0)
  })
})
