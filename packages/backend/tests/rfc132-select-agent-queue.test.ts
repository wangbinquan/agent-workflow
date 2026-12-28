import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
// RFC-132 PR-1 / T2 — selectAgentQueue + bindTriggerRun (the unified selection + derived-aging
// helper, DRY-extracted from buildClarifyNodeQueueContext ≈ buildNodeQueueExternalFeedback).
//
// Locks the extracted contract so PR-2 (T3) can route both legacy injectors through it without
// drift:
//   - ONE query, ALL roles (self/questioner/designer) projected by effectiveTarget(override??default)
//     — the "consumerKind 消失" of design §2 (a node that is both self-asker AND designer sees both).
//   - sealed OR manual filter (manual §15 has no seal but still injects its body).
//   - RFC-131 derived aging (isTargetNodeConsumed) as the SOLE criterion: done+output ages;
//     done-no-output / failed do NOT age; a round-N+1 entry bound after a prior output is NOT falsely
//     aged (trigger id-order anchor); review-superseded canceled+output ages.
//   - bindTriggerRun is an independent write that only stamps rows not already pinned to this run.
//
// selectAgentQueue is UNWIRED in PR-1 (no scheduler caller); these are direct DB fixtures.

import {
  clarifyRoundFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchNodeRunFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { monotonicFactory } from 'ulid'

import {
  bindTriggerRun,
  selectAgentQueue,
} from '@/modules/collaboration/infrastructure/clarify/queue'
import { reconcileRoundEntriesTx } from '@/modules/collaboration/infrastructure/questions/taskQuestionEntries'
import type { ClarifyQuestion } from '@agent-workflow/shared'

const ulid = monotonicFactory()

const P = 'P' // self-asking agent / consumer
const Q = 'Q' // cross questioner agent / consumer
const D = 'D' // designer agent / consumer
const X = 'X' // override target
const CL = 'CL' // self clarify node
const CC = 'CC' // cross-clarify node

function opt(label: string) {
  return { label, description: '', recommended: false, recommendationReason: '' }
}
function mkQ(id: string, title: string): ClarifyQuestion {
  return { id, title, kind: 'single', recommended: false, options: [opt('A'), opt('B')] }
}
function ans(qid: string) {
  return {
    questionId: qid,
    selectedOptionIndices: [0],
    selectedOptionLabels: ['A'],
    customText: '',
  }
}

async function seedTask(db: PersistenceDb, taskId: string): Promise<void> {
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'stub',
    description: '',
    definition: '{}',
    version: 1,
    schemaVersion: 4,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'fixture',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: '{}',
    repoPath: '/tmp/aw-rfc132',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  over: {
    status?: string
    iteration?: number
    hasOutput?: boolean
    errorMessage?: string
    supersededByReview?: 'iterated' | 'rejected'
    shardKey?: string // RFC-172: fan-out shard identity (workgroup __wg_member__ = assignment id)
  } = {},
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    status: (over.status ?? 'done') as 'done',
    retryIndex: 0,
    iteration: over.iteration ?? 0,
    ...(over.errorMessage ? { errorMessage: over.errorMessage } : {}),
    ...(over.supersededByReview ? { supersededByReview: over.supersededByReview } : {}),
    ...(over.shardKey !== undefined ? { shardKey: over.shardKey } : {}),
  })
  if (over.hasOutput) {
    await nodeRunOutputFixture(db, { nodeRunId: id, portName: 'out', content: 'x' })
  }
  return id
}

/** Seed an answered clarify round; returns its intermediary node_run id (= entries' originNodeRunId). */
async function seedAnsweredRound(
  db: PersistenceDb,
  taskId: string,
  opts: {
    kind: 'self' | 'cross'
    askingNodeId: string
    questions: ClarifyQuestion[]
    status?: 'answered' | 'awaiting_human' | 'canceled' | 'abandoned'
    iteration?: number
    noAnswers?: boolean
    askingShardKey?: string // RFC-172: the shard this round was asked on (workgroup member)
  },
): Promise<string> {
  const askingRunId = await seedRun(db, taskId, opts.askingNodeId, {
    status: 'awaiting_human',
    iteration: opts.iteration ?? 0,
    ...(opts.askingShardKey !== undefined ? { shardKey: opts.askingShardKey } : {}),
  })
  const intRunId = await seedRun(db, taskId, opts.kind === 'self' ? CL : CC, {
    status: 'awaiting_human',
    ...(opts.askingShardKey !== undefined ? { shardKey: opts.askingShardKey } : {}),
  })
  await clarifyRoundFixture(db, {
    id: ulid(),
    taskId,
    kind: opts.kind,
    askingNodeId: opts.askingNodeId,
    askingNodeRunId: askingRunId,
    intermediaryNodeId: opts.kind === 'self' ? CL : CC,
    intermediaryNodeRunId: intRunId,
    targetConsumerNodeId: opts.kind === 'cross' ? D : null,
    iteration: opts.iteration ?? 0,
    questions: JSON.stringify(opts.questions),
    answers: opts.noAnswers ? null : JSON.stringify(opts.questions.map((q) => ans(q.id))),
    directive: 'continue',
    status: opts.status ?? 'answered',
    answeredAt: Date.now(),
    ...(opts.askingShardKey !== undefined ? { askingShardKey: opts.askingShardKey } : {}),
  })
  return intRunId
}

interface EntrySeed {
  originNodeRunId: string
  questionId: string
  roleKind: 'self' | 'questioner' | 'designer'
  sourceKind?: 'self' | 'cross' | 'manual'
  defaultTargetNodeId: string | null
  overrideTargetNodeId?: string | null
  sealed?: boolean
  dispatchedAt?: number | null
  triggerRunId?: string | null
  manualTitle?: string | null
  manualBody?: string | null
}

async function insertEntry(db: PersistenceDb, taskId: string, e: EntrySeed): Promise<string> {
  const id = ulid()
  const sourceKind = e.sourceKind ?? (e.roleKind === 'self' ? 'self' : 'cross')
  const { taskQuestions } = tablesOf(db)
  await insertOne(db, taskQuestions, {
    id,
    taskId,
    originNodeRunId: e.originNodeRunId,
    questionId: e.questionId,
    questionTitle: e.manualTitle ?? e.questionId,
    sourceKind,
    roleKind: e.roleKind,
    iteration: 0,
    loopIter: 0,
    defaultTargetNodeId: e.defaultTargetNodeId,
    overrideTargetNodeId: e.overrideTargetNodeId ?? null,
    sealedAt: e.sealed ? Date.now() : null,
    sealedBy: e.sealed ? 'u1' : null,
    dispatchedAt: e.dispatchedAt ?? null,
    dispatchedBy: e.dispatchedAt ? 'u1' : null,
    triggerRunId: e.triggerRunId ?? null,
    manualBody: e.manualBody ?? null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return id
}

function entryRow(db: PersistenceDb, id: string) {
  const { taskQuestions } = tablesOf(db)
  return db.select().from(taskQuestions).where(eq(taskQuestions.id, id))
}

// ===========================================================================
// selectAgentQueue — selection + projection + resolution
// ===========================================================================
describeEachProvider('RFC-132 T2 — selectAgentQueue selection', (harness) => {
  test('positive: a dispatched+sealed self entry resolves to a render-ready Q&A', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 'DB choice')],
    })
    const rerun = await seedRun(db, taskId, P, { status: 'running' })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
    })
    const q = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: rerun,
    })
    expect(q).toHaveLength(1)
    const render = q[0]!.render
    expect('question' in render && render.question.title).toBe('DB choice')
    expect('question' in render && render.answer?.selectedOptionLabels).toEqual(['A'])
  })

  // Regression (RFC-733 implementation gate): the entries come from the real reconcile here, not from this file's
  // monotonic fixture ids. Production made a round's ids with plain ulid() in one millisecond, so the prompt listed the
  // questions in a random order (six of them in the right one once in 720 times).
  test('the questions of one round reach the prompt in the order asked', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const asked = ['q-z', 'q-m', 'q-a', 'q-x', 'q-b', 'q-k']
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: asked.map((id) => mkQ(id, id)),
    })
    const { clarifyRounds, taskQuestions } = tablesOf(db)
    const [round] = await db
      .select()
      .from(clarifyRounds)
      .where(eq(clarifyRounds.intermediaryNodeRunId, origin))
    await databaseSessionFor(db).transaction((tx) => reconcileRoundEntriesTx(tx, round!))
    await db
      .update(taskQuestions)
      .set({ sealedAt: 1, dispatchedAt: 2 })
      .where(eq(taskQuestions.originNodeRunId, origin))
    const queue = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: await seedRun(db, taskId, P, { status: 'running' }),
    })
    expect(queue.map((entry) => entry.questionId)).toEqual(asked)
  })

  test('inline-session delta keeps unbound/current-run entries and excludes earlier transcript entries', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const priorRun = await seedRun(db, taskId, P, { status: 'done' })
    const currentRun = await seedRun(db, taskId, P, { status: 'running' })
    const fixtures = [
      { id: 'old', triggerRunId: priorRun },
      { id: 'replay', triggerRunId: currentRun },
      { id: 'new', triggerRunId: null },
    ] as const
    for (const fixture of fixtures) {
      const origin = await seedAnsweredRound(db, taskId, {
        kind: 'self',
        askingNodeId: P,
        questions: [mkQ(fixture.id, `${fixture.id} question`)],
      })
      await insertEntry(db, taskId, {
        originNodeRunId: origin,
        questionId: fixture.id,
        roleKind: 'self',
        defaultTargetNodeId: P,
        sealed: true,
        dispatchedAt: Date.now(),
        triggerRunId: fixture.triggerRunId,
      })
    }

    const full = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: currentRun,
    })
    expect(full.map((entry) => entry.questionId).sort()).toEqual(['new', 'old', 'replay'])

    const delta = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: currentRun,
      currentRunOnly: true,
    })
    expect(delta.map((entry) => entry.questionId).sort()).toEqual(['new', 'replay'])
  })

  // RFC-172 (route 2): shard SELECTION isolation. Two members share the one __wg_member__ home
  // node P, separated only by node_runs.shard_key. selectAgentQueue({shardKey}) must return ONLY
  // the entries whose origin round was asked on that shard; `undefined` = today's node-only
  // (golden-lock). Without this, member B's rerun would inject member A's answered Q&A.
  test('shardKey scopes SELECTION to the asking shard; undefined = all (golden-lock)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const originA = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('qa', 'A question')],
      askingShardKey: 'shard-A',
    })
    const originB = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('qb', 'B question')],
      askingShardKey: 'shard-B',
    })
    const rerunA = await seedRun(db, taskId, P, { status: 'running', shardKey: 'shard-A' })
    for (const [origin, qid] of [
      [originA, 'qa'],
      [originB, 'qb'],
    ] as const) {
      await insertEntry(db, taskId, {
        originNodeRunId: origin,
        questionId: qid,
        roleKind: 'self',
        defaultTargetNodeId: P,
        sealed: true,
        dispatchedAt: Date.now(),
      })
    }
    const onlyA = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: rerunA,
      shardKey: 'shard-A',
    })
    expect(onlyA.map((e) => e.questionId)).toEqual(['qa'])
    const onlyB = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: rerunA,
      shardKey: 'shard-B',
    })
    expect(onlyB.map((e) => e.questionId)).toEqual(['qb'])
    // golden-lock: no shardKey → both (today's node-only behavior,普通节点/leader 零回归)
    const both = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: rerunA,
    })
    expect(both.map((e) => e.questionId).sort()).toEqual(['qa', 'qb'])
  })

  // RFC-172 (route 2): shard AGING isolation. A sibling shard's done+output run must NOT age this
  // shard's entry when shardKey-scoped — the aging window is narrowed to node_runs.shard_key.
  test('shardKey scopes the AGING window — a sibling shard output does not age this shard', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const originA = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('qa', 'A question')],
      askingShardKey: 'shard-A',
    })
    const rerunA = await seedRun(db, taskId, P, { status: 'running', shardKey: 'shard-A' })
    await insertEntry(db, taskId, {
      originNodeRunId: originA,
      questionId: 'qa',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: rerunA,
    })
    // A LATER sibling shard-B done+output run (ULID > rerunA) on the same node P.
    await seedRun(db, taskId, P, { status: 'done', hasOutput: true, shardKey: 'shard-B' })
    // Unscoped (golden-lock): the sibling output is in the node-wide window → A's entry ages out.
    const unscoped = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: rerunA,
    })
    expect(unscoped).toHaveLength(0)
    // Shard-scoped: the sibling B output is excluded from A's window → A's entry survives.
    const scopedA = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: rerunA,
      shardKey: 'shard-A',
    })
    expect(scopedA.map((e) => e.questionId)).toEqual(['qa'])
  })

  test('unified query: self + designer entries on the SAME node come back in ONE queue (consumerKind 消失)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    // Node D self-clarifies AND is the designer — both roles project to D.
    const selfOrigin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: D,
      questions: [mkQ('sq', 'SELF-Q')],
    })
    const crossOrigin = await seedAnsweredRound(db, taskId, {
      kind: 'cross',
      askingNodeId: Q,
      questions: [mkQ('dq', 'DESIGNER-Q')],
    })
    const rerun = await seedRun(db, taskId, D, { status: 'running' })
    await insertEntry(db, taskId, {
      originNodeRunId: selfOrigin,
      questionId: 'sq',
      roleKind: 'self',
      defaultTargetNodeId: D,
      sealed: true,
      dispatchedAt: Date.now(),
    })
    await insertEntry(db, taskId, {
      originNodeRunId: crossOrigin,
      questionId: 'dq',
      roleKind: 'designer',
      defaultTargetNodeId: D,
      sealed: true,
      dispatchedAt: Date.now(),
    })
    const q = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: D,
      dispatchedRunId: rerun,
    })
    expect(q.map((e) => e.roleKind).sort()).toEqual(['designer', 'self'])
  })

  test('sealed 过滤: a dispatched but UNSEALED non-manual entry is excluded', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 't')],
      status: 'awaiting_human',
    })
    const rerun = await seedRun(db, taskId, P, { status: 'running' })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: false, // NOT sealed
      dispatchedAt: Date.now(),
    })
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId: rerun,
      }),
    ).toHaveLength(0)
  })

  test('manual 无 seal 仍入选: a dispatched manual (§15) entry with no seal injects its body', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const rerun = await seedRun(db, taskId, D, { status: 'running' })
    await insertEntry(db, taskId, {
      originNodeRunId: ulid(), // §15 H4 synthetic origin — no clarify round
      questionId: ulid(),
      roleKind: 'designer',
      sourceKind: 'manual',
      defaultTargetNodeId: D,
      sealed: false, // manual carries no seal
      dispatchedAt: Date.now(),
      manualTitle: 'Deadline',
      manualBody: 'Ship by Friday.',
    })
    const q = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: D,
      dispatchedRunId: rerun,
    })
    expect(q).toHaveLength(1)
    const render = q[0]!.render
    expect('manualBody' in render && render.manualBody).toBe('Ship by Friday.')
  })

  test('not-dispatched entry is excluded (park state)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 't')],
    })
    const rerun = await seedRun(db, taskId, P, { status: 'running' })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: null, // sealed but NOT dispatched
    })
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId: rerun,
      }),
    ).toHaveLength(0)
  })

  test('effectiveTarget(override ?? default) projection: override wins, default ignored when override set', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'cross',
      askingNodeId: Q,
      questions: [mkQ('q1', 'REASSIGNED')],
    })
    const rerunX = await seedRun(db, taskId, X, { status: 'running' })
    const rerunP = await seedRun(db, taskId, P, { status: 'running' })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'designer',
      defaultTargetNodeId: P, // graph default P ...
      overrideTargetNodeId: X, // ... but reassigned to X
      sealed: true,
      dispatchedAt: Date.now(),
    })
    // Consumer X (the override) sees it.
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: X,
        dispatchedRunId: rerunX,
      }),
    ).toHaveLength(1)
    // Consumer P (the default) does NOT — override supersedes default.
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId: rerunP,
      }),
    ).toHaveLength(0)
  })

  test('unrenderable: a dispatched+sealed entry whose round was canceled is dropped', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 't')],
      status: 'canceled',
    })
    const rerun = await seedRun(db, taskId, P, { status: 'running' })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
    })
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId: rerun,
      }),
    ).toHaveLength(0)
  })
})

// ===========================================================================
// selectAgentQueue — RFC-131 derived aging (sole criterion)
// ===========================================================================
describeEachProvider('RFC-132 T2 — selectAgentQueue derived aging', (harness) => {
  test('done+output → aged (excluded)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 'AGED')],
    })
    const prodRerun = await seedRun(db, taskId, P, { status: 'done', hasOutput: true })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: prodRerun,
    })
    const laterRerun = await seedRun(db, taskId, P, { status: 'running' })
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId: laterRerun,
      }),
    ).toHaveLength(0)
  })

  test('done WITHOUT output → NOT aged (still injected)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 'KEPT')],
    })
    const doneNoOut = await seedRun(db, taskId, P, { status: 'done', hasOutput: false })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: doneNoOut,
    })
    const laterRerun = await seedRun(db, taskId, P, { status: 'running' })
    const q = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: laterRerun,
    })
    expect(q).toHaveLength(1)
  })

  test('failed (even with stray output) → NOT aged (revivable)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 'REVIVE')],
    })
    const failedRerun = await seedRun(db, taskId, P, { status: 'failed', hasOutput: true })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: failedRerun,
    })
    const reviveRerun = await seedRun(db, taskId, P, { status: 'running' })
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId: reviveRerun,
      }),
    ).toHaveLength(1)
  })

  test('round N+1 id-order anchor: a new entry bound AFTER a prior output is NOT falsely aged', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    // Round 1 — trigger = prodRerun (done+output) → aged.
    const r1 = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      iteration: 0,
      questions: [mkQ('r1q', 'ROUND1-AGED')],
    })
    const prodRerun = await seedRun(db, taskId, P, { status: 'done', hasOutput: true })
    await insertEntry(db, taskId, {
      originNodeRunId: r1,
      questionId: 'r1q',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: prodRerun,
    })
    // Round 2 — trigger = curRerun minted AFTER the output → its id > prodRerun.
    const r2 = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      iteration: 1,
      questions: [mkQ('r2q', 'ROUND2-FRESH')],
    })
    const curRerun = await seedRun(db, taskId, P, { status: 'running' })
    const r2eid = await insertEntry(db, taskId, {
      originNodeRunId: r2,
      questionId: 'r2q',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: curRerun,
    })
    const q = await selectAgentQueue({
      taskExecutionParticipants,
      db,
      taskId,
      consumerNodeId: P,
      dispatchedRunId: curRerun,
    })
    // Round 1 aged (trigger=prodRerun done+output, id>=trigger); round 2 kept (prodRerun.id<curRerun).
    expect(q.map((e) => e.id)).toEqual([r2eid])
  })

  // A loop that failed in a later round starts over with its first, so what was sent for the failed round is bound to a
  // run of another round. RFC-374 looked that run up among the runs of this round only, instead of comparing ids: the
  // first round of the pass that failed, done before the question was sent, counted as its answer, and no run of the new
  // pass was told.
  test('bound to a run of a later round: this round done BEFORE it does not age the entry, done AFTER it does', async () => {
    const db = harness.db
    const taskId = ulid()
    await seedTask(db, taskId)
    await seedRun(db, taskId, P, { hasOutput: true, iteration: 0 })
    const triggerRunId = await seedRun(db, taskId, P, { status: 'failed', iteration: 1 })
    const entry = await insertEntry(db, taskId, {
      originNodeRunId: ulid(),
      questionId: 'm1',
      roleKind: 'designer',
      sourceKind: 'manual',
      defaultTargetNodeId: P,
      dispatchedAt: 100,
      triggerRunId,
      manualTitle: 'Cap the retries',
      manualBody: 'at three',
    })
    const queueOf = async (dispatchedRunId: string) =>
      (
        await selectAgentQueue({
          taskExecutionParticipants,
          db,
          taskId,
          consumerNodeId: P,
          dispatchedRunId,
        })
      ).map((picked) => picked.id)

    const startedOver = await seedRun(db, taskId, P, { status: 'running', iteration: 0 })
    expect(await queueOf(startedOver)).toEqual([entry])

    await patchNodeRunFixture(db, { id: startedOver }, { status: 'done' })
    await nodeRunOutputFixture(db, { nodeRunId: startedOver, portName: 'out', content: 'x' })
    const later = await seedRun(db, taskId, P, { status: 'running', iteration: 0 })
    expect(await queueOf(later)).toEqual([])
  })

  // The rounds of an inner loop are numbered from 0 again in every round of the outer one. The rule asks per number: a
  // round is told until one of its number has finished after the run that took the entry, which a flat loop does as well
  // (each of its rounds has a number of its own). RFC-131 did this too; RFC-374 did not.
  test('loops in a loop: the next outer round tells the entry once per inner round, except to the number that answered it', async () => {
    const db = harness.db
    const taskId = ulid()
    await seedTask(db, taskId)
    await seedRun(db, taskId, P, { hasOutput: true, iteration: 0 })
    const triggerRunId = await seedRun(db, taskId, P, { hasOutput: true, iteration: 1 })
    const entry = await insertEntry(db, taskId, {
      originNodeRunId: ulid(),
      questionId: 'm1',
      roleKind: 'designer',
      sourceKind: 'manual',
      defaultTargetNodeId: P,
      dispatchedAt: 100,
      triggerRunId,
      manualTitle: 'Cap the retries',
      manualBody: 'at three',
    })
    const told: string[] = []
    for (const round of ['outer 2, inner 0', 'outer 2, inner 1', 'outer 3, inner 0']) {
      const dispatchedRunId = await seedRun(db, taskId, P, {
        status: 'running',
        iteration: Number(round.at(-1)),
      })
      const queue = await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId,
      })
      if (queue.some((picked) => picked.id === entry)) told.push(round)
      await patchNodeRunFixture(db, { id: dispatchedRunId }, { status: 'done' })
      await nodeRunOutputFixture(db, { nodeRunId: dispatchedRunId, portName: 'out', content: 'x' })
    }
    expect(told).toEqual(['outer 2, inner 0'])
  })

  // A turn of a workgroup leaves no stored output, so the queue reads which of them ended with a question instead.
  test('a workgroup: a turn that asked back does not age what it was told, the one that got the answer does', async () => {
    const db = harness.db
    const taskId = ulid()
    await seedTask(db, taskId)
    const leader = '__wg_leader__'
    const asked = await seedRun(db, taskId, leader, {})
    const entry = await insertEntry(db, taskId, {
      originNodeRunId: ulid(),
      questionId: 'm1',
      roleKind: 'designer',
      sourceKind: 'manual',
      defaultTargetNodeId: leader,
      dispatchedAt: 100,
      triggerRunId: asked,
      manualTitle: 'Cap the retries',
      manualBody: 'at three',
    })
    await clarifyRoundFixture(db, {
      id: ulid(),
      taskId,
      kind: 'self',
      askingNodeId: leader,
      askingNodeRunId: asked,
      intermediaryNodeId: CL,
      intermediaryNodeRunId: await seedRun(db, taskId, CL),
      targetConsumerNodeId: null,
      iteration: 0,
      questions: JSON.stringify([mkQ('q1', 'which?')]),
      answers: JSON.stringify([ans('q1')]),
      directive: 'continue',
      status: 'answered',
      answeredAt: Date.now(),
    })
    const queueOf = async (dispatchedRunId: string) =>
      (
        await selectAgentQueue({
          taskExecutionParticipants,
          db,
          taskId,
          consumerNodeId: leader,
          dispatchedRunId,
        })
      ).map((picked) => picked.id)
    const answered = await seedRun(db, taskId, leader, { status: 'running' })
    expect(await queueOf(answered)).toEqual([entry])
    await patchNodeRunFixture(db, { id: answered }, { status: 'done' })
    expect(await queueOf(await seedRun(db, taskId, leader, { status: 'running' }))).toEqual([])
  })

  test('review-superseded canceled+output → aged (design §74: reject flips done+output to canceled)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 'SUPERSEDED')],
    })
    const superseded = await seedRun(db, taskId, P, {
      status: 'canceled',
      hasOutput: true,
      // RFC-145：老化判据读结构化列；errorMessage 仅人读 breadcrumb。
      supersededByReview: 'rejected',
      errorMessage: 'superseded-by-review-rejected: Replaced by retry_index 1',
    })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: superseded,
    })
    const laterRerun = await seedRun(db, taskId, P, { status: 'running' })
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId: laterRerun,
      }),
    ).toHaveLength(0)
  })

  test('plain canceled (no review marker) + output → NOT aged', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('q1', 'PLAIN-CANCEL')],
    })
    const canceled = await seedRun(db, taskId, P, { status: 'canceled', hasOutput: true })
    await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'q1',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: canceled,
    })
    const laterRerun = await seedRun(db, taskId, P, { status: 'running' })
    expect(
      await selectAgentQueue({
        taskExecutionParticipants,
        db,
        taskId,
        consumerNodeId: P,
        dispatchedRunId: laterRerun,
      }),
    ).toHaveLength(1)
  })
})

// ===========================================================================
// bindTriggerRun — independent write
// ===========================================================================
describeEachProvider('RFC-132 T2 — bindTriggerRun', (harness) => {
  test('binds only rows NOT already pinned to this run (unbound + earlier-lineage rebind)', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const origin = await seedAnsweredRound(db, taskId, {
      kind: 'self',
      askingNodeId: P,
      questions: [mkQ('a', 't'), mkQ('b', 't'), mkQ('c', 't')],
    })
    const thisRun = await seedRun(db, taskId, P, { status: 'running' })
    const otherRun = await seedRun(db, taskId, P, { status: 'done' })
    const unbound = await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'a',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: null,
    })
    const boundElsewhere = await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'b',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: otherRun,
    })
    const alreadyBound = await insertEntry(db, taskId, {
      originNodeRunId: origin,
      questionId: 'c',
      roleKind: 'self',
      defaultTargetNodeId: P,
      sealed: true,
      dispatchedAt: Date.now(),
      triggerRunId: thisRun,
    })
    const before = (await entryRow(db, alreadyBound))[0]!.updatedAt

    const bound = await bindTriggerRun(db, [unbound, boundElsewhere, alreadyBound], thisRun)
    expect(bound.sort()).toEqual([unbound, boundElsewhere].sort())

    // All three now point at thisRun ...
    expect((await entryRow(db, unbound))[0]!.triggerRunId).toBe(thisRun)
    expect((await entryRow(db, boundElsewhere))[0]!.triggerRunId).toBe(thisRun)
    expect((await entryRow(db, alreadyBound))[0]!.triggerRunId).toBe(thisRun)
    // ... but the already-pinned row was NOT rewritten (no updated_at churn).
    expect((await entryRow(db, alreadyBound))[0]!.updatedAt).toBe(before)
  })

  test('empty id list → no-op, returns []', async () => {
    const db = harness.db
    const taskId = `t_${ulid()}`
    await seedTask(db, taskId)
    const run = await seedRun(db, taskId, P, { status: 'running' })
    expect(await bindTriggerRun(db, [], run)).toEqual([])
  })
})
