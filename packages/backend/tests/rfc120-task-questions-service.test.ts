import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { testExecutionPermits } from './helpers/executionPermits'
// RFC-120 T3 — integration test for the read-side service (lazy reconcile +
// handler resolution + list). Locks:
//   * self answered round → 1 self entry; handler resolved from the round's
//     consumed_by_consumer_run_id stamp; done+output → awaiting_confirm.
//   * cross answered designer-scoped → questioner + designer entries (the 两条).
//   * cross answered questioner-scoped → questioner only.
//   * cross UNanswered → questioner only, phase 'pending' (no designer entry,
//     scope unknown — design §3.1).
//   * reconcile is idempotent (listing twice does not duplicate rows).
//   * sourceNodeId + phase filters.

import {
  clarifyRoundFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  taskFixture,
  workflowFixture,
  type ClarifyRoundFixtureSpec,
} from './helpers/model'
import { goesByItself } from '@/modules/collaboration/domain/queuedQuestions'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  confirmTaskQuestion,
  listTaskQuestions,
  reassignTaskQuestion,
  stageTaskQuestion,
} from './helpers/questionUseCases'

const AGENT_SNAPSHOT = JSON.stringify({
  $schema_version: 3,
  inputs: [],
  nodes: [
    { id: 'designer', kind: 'agent-single', agentName: 'designer' },
    { id: 'coder', kind: 'agent-single', agentName: 'coder' },
    { id: 'fixer', kind: 'agent-single', agentName: 'fixer' },
    { id: 'auditor', kind: 'agent-single', agentName: 'auditor' },
    { id: 'c1', kind: 'clarify' },
  ],
  edges: [],
  outputs: [],
})

const ACTOR = { userId: 'u1', role: 'owner' }

const Q = (id: string) => ({
  id,
  title: `title-${id}`,
  kind: 'single' as const,
  recommended: false,
  options: [
    { label: 'A', description: '', recommended: false, recommendationReason: '' },
    { label: 'B', description: '', recommended: false, recommendationReason: '' },
  ],
})

async function seedTask(db: PersistenceDb, taskId = 'task-1') {
  await workflowFixture(db, {
    id: 'wf-1',
    name: 'wf',
    definition: '{}',
    description: '',
    version: 1,
    schemaVersion: 3,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'fixture',
    workflowId: 'wf-1',
    workflowSnapshot: AGENT_SNAPSHOT,
    repoPath: '/tmp/r',
    worktreePath: '',
    baseBranch: 'main',
    branch: 'b',
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return taskId
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  id: string,
  nodeId: string,
  over: {
    status?: 'done' | 'running' | 'failed' | 'pending'
    rerunCause?: string | null
    iteration?: number
    withOutput?: boolean
  } = {},
) {
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    status: over.status ?? 'done',
    rerunCause: over.rerunCause ?? null,
    iteration: over.iteration ?? 0,
    startedAt: Date.now(),
  })
  if (over.withOutput) {
    await nodeRunOutputFixture(db, { nodeRunId: id, portName: 'result', content: 'x' })
  }
}

async function seedRound(
  db: PersistenceDb,
  taskId: string,
  over: Partial<ClarifyRoundFixtureSpec> & {
    id: string
    kind: 'self' | 'cross'
    askingNodeId: string
    intermediaryNodeRunId: string
    questions: string
  },
) {
  // FK: clarify_rounds.asking_node_run_id + intermediary_node_run_id → node_runs.
  const askingRunId = `${over.id}-ask`
  await seedRun(db, taskId, askingRunId, over.askingNodeId)
  await seedRun(db, taskId, over.intermediaryNodeRunId, `${over.id}-intnode`)
  await clarifyRoundFixture(db, {
    taskId,
    askingNodeRunId: askingRunId,
    intermediaryNodeId: `${over.id}-int`,
    status: 'awaiting_human',
    ...over,
  })
}

describeEachProvider('RFC-120 T3 listTaskQuestions', (harness) => {
  test('self answered round → 1 self entry, done handler → awaiting_confirm', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRun(db, taskId, 'r-handler', 'designer', {
      rerunCause: 'clarify-answer',
      status: 'done',
      withOutput: true,
    })
    await seedRound(db, taskId, {
      id: 'c1',
      kind: 'self',
      askingNodeId: 'designer',
      intermediaryNodeRunId: 'c1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'answered',
      answers: JSON.stringify([
        {
          questionId: 'q1',
          selectedOptionIndices: [0],
          selectedOptionLabels: ['A'],
          customText: '',
        },
      ]),
    })
    // RFC-132: 相位派生自 entry 自身 dispatch 状态 — reconcile 建 entry 后 dispatch+bind 到
    // done+output handler(取代旧 consumption-stamp seed)。
    const [pre] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ dispatchedAt: Date.now(), triggerRunId: 'r-handler' })
      .where(eq(taskQuestions.id, pre!.id))

    const list = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(list).toHaveLength(1)
    expect(list[0]!.roleKind).toBe('self')
    expect(list[0]!.sourceNodeId).toBe('designer')
    expect(list[0]!.effectiveTargetNodeId).toBe('designer')
    expect(list[0]!.phase).toBe('awaiting_confirm')
    expect(list[0]!.answerSummary).toBe('A')
  })

  // Regression (RFC-733 implementation gate): the board had no stated order and showed table order. PostgreSQL moves a
  // row on every write, and each poll writes all of them, so cards changed places. The rounds are inserted youngest
  // first here; six questions share one millisecond, where random ids would be in order once in 720 times.
  test('cards: older rounds first, the questions of a round in the order asked, also after an edit', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    const asked = ['q-z', 'q-m', 'q-a', 'q-x', 'q-b', 'q-k']
    for (const round of [
      { id: 'younger', createdAt: 2_000 },
      { id: 'older', createdAt: 1_000 },
    ])
      await seedRound(db, taskId, {
        ...round,
        kind: 'self',
        askingNodeId: 'designer',
        intermediaryNodeRunId: `${round.id}-int`,
        questions: JSON.stringify(asked.map(Q)),
      })
    const cards = async () =>
      (await listTaskQuestions(db, taskExecutionParticipants, taskId)).map(
        (card) => `${card.originNodeRunId}/${card.questionId}`,
      )
    const expected = ['older', 'younger'].flatMap((round) => asked.map((q) => `${round}-int/${q}`))
    expect(await cards()).toEqual(expected)

    const [first] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ overrideTargetNodeId: 'coder' })
      .where(eq(taskQuestions.id, first!.id))
    expect(await cards()).toEqual(expected)
  })

  // RFC-162: a cross answered round is a SINGLE questioner card by default — NO designer entry
  // (scope / designer-by-default deleted). "Let the upstream revise" is a reassign (see below).
  test('RFC-162: cross answered → questioner single card, NO designer entry', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRound(db, taskId, {
      id: 'x1',
      kind: 'cross',
      askingNodeId: 'auditor', // questioner
      targetConsumerNodeId: 'coder', // graph designer (NOT auto-added anymore)
      intermediaryNodeRunId: 'x1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'answered',
      answers: JSON.stringify([
        {
          questionId: 'q1',
          selectedOptionIndices: [],
          selectedOptionLabels: [],
          customText: 'fix it',
        },
      ]),
    })

    const list = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(list.map((e) => e.roleKind)).toEqual(['questioner'])
    const questioner = list[0]!
    expect(questioner.defaultTargetNodeId).toBe('auditor')
    expect(questioner.answerSummary).toBe('fix it')
  })

  test('cross UNanswered → questioner only, pending (no designer entry)', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRound(db, taskId, {
      id: 'x3',
      kind: 'cross',
      askingNodeId: 'auditor',
      targetConsumerNodeId: 'coder',
      intermediaryNodeRunId: 'x3-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'awaiting_human',
    })
    const list = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(list).toHaveLength(1)
    expect(list[0]!.roleKind).toBe('questioner')
    expect(list[0]!.phase).toBe('pending')
    expect(list[0]!.answerSummary).toBeNull()
  })

  // Regression: design/test-guard-audit-2026-07-21 identified that the task-question
  // board was the only human-gate read model that did not hide terminal tasks. A dead
  // task therefore kept actionable pending cards even though clarify/review inboxes had
  // already filtered the same task. Filtering is read-only so failed/interrupted rows
  // can reappear after resume, and the ledger remains intact for audit.
  test('terminal tasks hide question cards without deleting them; resume makes them visible again', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRound(db, taskId, {
      id: 'terminal-question',
      kind: 'self',
      askingNodeId: 'designer',
      intermediaryNodeRunId: 'terminal-question-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'awaiting_human',
    })

    const { taskQuestions } = tablesOf(db)
    // The first board read happens only after the task is terminal. It must hide
    // the actionable card while still lazily materializing the audit ledger.
    await patchTaskFixture(db, { id: taskId }, { status: 'done' })
    expect(await listTaskQuestions(db, taskExecutionParticipants, taskId)).toEqual([])
    expect(
      await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId)),
    ).toHaveLength(1)

    for (const status of ['failed', 'canceled', 'interrupted'] as const) {
      await patchTaskFixture(db, { id: taskId }, { status })
      expect(await listTaskQuestions(db, taskExecutionParticipants, taskId), status).toEqual([])
      expect(
        await db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId)),
        `${status} must preserve the audit ledger`,
      ).toHaveLength(1)
    }

    await patchTaskFixture(db, { id: taskId }, { status: 'running' })
    expect(await listTaskQuestions(db, taskExecutionParticipants, taskId)).toHaveLength(1)
  })

  test('reconcile idempotent — listing twice does not duplicate', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRound(db, taskId, {
      id: 'c2',
      kind: 'self',
      askingNodeId: 'designer',
      intermediaryNodeRunId: 'c2-int',
      questions: JSON.stringify([Q('q1'), Q('q2')]),
      status: 'answered',
    })
    const first = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    const second = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)
    const { taskQuestions } = tablesOf(db)
    const rows = await db.select().from(taskQuestions)
    expect(rows.length).toBe(2)
  })

  test('sourceNodeId + phase filters', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRound(db, taskId, {
      id: 'a1',
      kind: 'self',
      askingNodeId: 'nodeA',
      intermediaryNodeRunId: 'a1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'awaiting_human',
    })
    await seedRound(db, taskId, {
      id: 'b1',
      kind: 'self',
      askingNodeId: 'nodeB',
      intermediaryNodeRunId: 'b1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'awaiting_human',
    })
    const onlyA = await listTaskQuestions(db, taskExecutionParticipants, taskId, {
      sourceNodeId: 'nodeA',
    })
    expect(onlyA.map((e) => e.sourceNodeId)).toEqual(['nodeA'])
    const pending = await listTaskQuestions(db, taskExecutionParticipants, taskId, {
      phase: 'pending',
    })
    expect(pending).toHaveLength(2)
    const processing = await listTaskQuestions(db, taskExecutionParticipants, taskId, {
      phase: 'processing',
    })
    expect(processing).toHaveLength(0)
  })
})

describeEachProvider('RFC-120 PR-B writes (confirm / reassign / stage)', (harness) => {
  async function seedSelfAwaitingConfirm(db: PersistenceDb) {
    const taskId = await seedTask(db)
    await seedRun(db, taskId, 'r-handler', 'designer', {
      rerunCause: 'clarify-answer',
      status: 'done',
      withOutput: true,
    })
    await seedRound(db, taskId, {
      id: 'c1',
      kind: 'self',
      askingNodeId: 'designer',
      intermediaryNodeRunId: 'c1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'answered', // answered but never dispatched (legacy / data-lost round)
    })
    // RFC-132: dispatch+bind 取代 consumption-stamp seed(相位读 entry 自身 dispatch 状态)。
    const [pre] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ dispatchedAt: Date.now(), triggerRunId: 'r-handler' })
      .where(eq(taskQuestions.id, pre!.id))
    return taskId
  }

  test('confirm: awaiting_confirm → done with confirmedBy', async () => {
    const db = harness.db
    const taskId = await seedSelfAwaitingConfirm(db)
    const [entry] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(entry!.phase).toBe('awaiting_confirm')
    await confirmTaskQuestion(db, taskExecutionParticipants, entry!.id, ACTOR)
    const [after] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(after!.phase).toBe('done')
    expect(after!.confirmation).toBe('confirmed')
    expect(after!.confirmedBy).toBe('u1')
  })

  test('confirm: rejects when not awaiting_confirm', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRound(db, taskId, {
      id: 'p1',
      kind: 'self',
      askingNodeId: 'designer',
      intermediaryNodeRunId: 'p1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'awaiting_human',
    })
    const [entry] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(entry!.phase).toBe('pending')
    await expect(
      confirmTaskQuestion(db, taskExecutionParticipants, entry!.id, ACTOR),
    ).rejects.toThrow()
  })

  /** Seed an answered cross round (one questioner card per question) and return its taskId. */
  async function seedAnsweredCross(db: PersistenceDb) {
    const taskId = await seedTask(db)
    await seedRound(db, taskId, {
      id: 'x1',
      kind: 'cross',
      askingNodeId: 'auditor', // questioner
      targetConsumerNodeId: 'coder', // graph designer (not auto-added)
      intermediaryNodeRunId: 'x1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'answered',
      answers: JSON.stringify([
        {
          questionId: 'q1',
          selectedOptionIndices: [],
          selectedOptionLabels: [],
          customText: 'x',
        },
      ]),
    })
    return taskId
  }

  // RFC-162 AC-2 — reassign a cross question to an UPSTREAM node ADDS a designer handler row
  // targeting it, and KEEPS the asker's questioner entry (no strand → no echo needed).
  test('RFC-162: reassign-to-upstream adds a designer handler and keeps the asker', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const before = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(before.map((e) => e.roleKind)).toEqual(['questioner'])
    const questioner = before[0]!

    const action = await reassignTaskQuestion(
      db,
      taskExecutionParticipants,
      questioner.id,
      'coder',
      ACTOR,
    )
    expect(action).toBe('added-designer')

    const after = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    // The asker (questioner) entry is UNTOUCHED — the asker always reruns + gets the Q&A.
    const askerAfter = after.find((e) => e.roleKind === 'questioner')!
    expect(askerAfter.id).toBe(questioner.id)
    expect(askerAfter.effectiveTargetNodeId).toBe('auditor')
    // A designer handler now targets the upstream node.
    const designer = after.find((e) => e.roleKind === 'designer')!
    expect(designer.defaultTargetNodeId).toBe('coder')
    expect(designer.effectiveTargetNodeId).toBe('coder')
    expect(after.map((e) => e.roleKind).sort()).toEqual(['designer', 'questioner'])
  })

  // RFC-162 (Codex impl-gate P1) — a designer added AFTER a PARTIAL (per-question) seal must
  // inherit the asker's sealed state, not derive from whole-round status. RFC-128 P1 lets a
  // question be individually sealed while the round stays 'awaiting_human' (clarifySeal.ts:22);
  // keying the new designer's sealedAt only on round.status==='answered' would leave it NULL and
  // unstageable forever (no later seal re-includes an already-sealed question) → stranded handler.
  test('RFC-162: reassign after a PARTIAL seal — designer inherits the asker sealedAt (not stranded)', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    // UNANSWERED cross round — status stays 'awaiting_human' (the partial-seal state).
    await seedRound(db, taskId, {
      id: 'x1',
      kind: 'cross',
      askingNodeId: 'auditor',
      targetConsumerNodeId: 'coder',
      intermediaryNodeRunId: 'x1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'awaiting_human',
    })
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(questioner!.roleKind).toBe('questioner')
    // Simulate RFC-128 P1 per-question seal: stamp the asker entry sealedAt while the round
    // stays 'awaiting_human' (a partial seal is a pure derived state — clarifySeal.ts:22).
    const sealTs = Date.now()
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ sealedAt: sealTs })
      .where(eq(taskQuestions.id, questioner!.id))

    const action = await reassignTaskQuestion(
      db,
      taskExecutionParticipants,
      questioner!.id,
      'coder',
      ACTOR,
    )
    expect(action).toBe('added-designer')

    // The new designer row inherits the asker's sealedAt → stageable, NOT stranded at NULL.
    const designer = (await db.select().from(taskQuestions)).find((r) => r.roleKind === 'designer')!
    expect(designer.sealedAt).not.toBeNull()
    expect(designer.sealedAt).toBe(sealTs)
  })

  // RFC-163 —「答完/asker 已下发后让上游修订」是一等流程（quick 通道答完即自动下发 asker，
  // 用户决定要上游修订时 asker 几乎总是已下发）：改派仍 ADD 一条**未下发** designer 行（它在
  // 看板成为自己的待指派单卡——groupBoardEntries case-4，分组只合并未下发兄弟），asker 条目
  // 原样不动。初版曾加 409 守卫禁掉此流、打红 19 个存量 cross-designer 场景——此测锁定不再回退。
  test('RFC-163: reassign on a DISPATCHED asker still ADDS an undispatched designer (revision flow)', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    const dispatchedAt = Date.now()
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ dispatchedAt, dispatchedBy: 'u1' })
      .where(eq(taskQuestions.id, questioner!.id))

    const action = await reassignTaskQuestion(
      db,
      taskExecutionParticipants,
      questioner!.id,
      'coder',
      ACTOR,
    )
    expect(action).toBe('added-designer')
    const rows = await db.select().from(taskQuestions)
    const designer = rows.find((r) => r.roleKind === 'designer')
    // The designer materializes UNDISPATCHED (its own 待指派 card; a later dispatch reruns the
    // asker via the normal cascade). The dispatched asker row is untouched.
    expect(designer).toBeDefined()
    expect(designer!.dispatchedAt).toBeNull()
    const asker = rows.find((r) => r.id === questioner!.id)!
    expect(asker.dispatchedAt).toBe(dispatchedAt)
  })

  // RFC-163 — the REMOVE direction likewise works on a dispatched asker: reassigning back to
  // the asking node withdraws the pending revision (deletes the undispatched designer row).
  test('RFC-163: dispatched asker + undispatched designer → reassign back to asker still removes the designer', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    // Add the designer first (asker still undispatched), then dispatch the asker.
    await reassignTaskQuestion(db, taskExecutionParticipants, questioner!.id, 'coder', ACTOR)
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ dispatchedAt: Date.now(), dispatchedBy: 'u1' })
      .where(eq(taskQuestions.id, questioner!.id))

    const action = await reassignTaskQuestion(
      db,
      taskExecutionParticipants,
      questioner!.id,
      'auditor',
      ACTOR,
    )
    expect(action).toBe('removed-designer')
    const rows = await db.select().from(taskQuestions)
    expect(rows.some((r) => r.roleKind === 'designer')).toBe(false)
  })

  // 用户 2026-07-10 bug —「在待下发里修改问题节点，会生成在待指派里，且按钮是移出待下发」：
  // 在 STAGED asker 上改派，新 designer 行必须继承 staged 态（stage 是 RFC-163 组级动作，新
  // 成员随组进待下发），否则组内混 staged+pending → 分组卡被防御逻辑落回待指派、按钮却显
  // 「移出待下发」。此测先红后绿。
  test('RFC-163: reassign on a STAGED asker → designer inherits stagedAt/stagedBy (group stays 待下发)', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    const stagedAt = Date.now() - 5_000
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ stagedAt, stagedBy: 'u9', sealedAt: stagedAt })
      .where(eq(taskQuestions.id, questioner!.id))

    const action = await reassignTaskQuestion(
      db,
      taskExecutionParticipants,
      questioner!.id,
      'coder',
      ACTOR,
    )
    expect(action).toBe('added-designer')
    const designer = (await db.select().from(taskQuestions)).find((r) => r.roleKind === 'designer')!
    expect(designer.stagedAt).toBe(stagedAt) // 随组进待下发
    expect(designer.stagedBy).toBe('u9')
    expect(designer.sealedAt).not.toBeNull()
  })

  // 排着队等自动下发的回答（“反问”页提交时，提问的节点恰好又在执行）：新的处理节点一起排队。不然回答自己先发走，
  // 增派的这一份留在看板上，提问节点做完、任务做完，它从没听到（2026-12-31）。
  const QUEUED_AT = 1_700_000_000_000
  test.each([
    ['回答还排着', '一起排队', null, QUEUED_AT],
    ['回答已经发走', '由人来发', QUEUED_AT + 1, null],
  ] as const)(
    '给在“反问”页答过的一条增派处理节点，%s：%s',
    async (_, _outcome, dispatchedAt, autoDispatchDeferredAt) => {
      const db = harness.db
      const { taskQuestions } = tablesOf(db)
      const taskId = await seedAnsweredCross(db)
      const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
      await db
        .update(taskQuestions)
        .set({
          stagedAt: QUEUED_AT,
          stagedBy: 'u9',
          sealedAt: QUEUED_AT,
          autoDispatchDeferredAt: QUEUED_AT,
          dispatchedAt,
        })
        .where(eq(taskQuestions.id, questioner!.id))
      await reassignTaskQuestion(db, taskExecutionParticipants, questioner!.id, 'coder', ACTOR)
      const rows = await db.select().from(taskQuestions)
      const designer = rows.find((row) => row.roleKind === 'designer')
      expect(designer).toMatchObject({ stagedAt: QUEUED_AT, autoDispatchDeferredAt })
      // 看板上写着“自动下发排队中”的，只有还排着的：回答发走时标记没有抹掉。
      const isQueued = dispatchedAt === null
      expect(
        (await listTaskQuestions(db, taskExecutionParticipants, taskId)).map(
          (entry) => entry.autoDispatchDeferred,
        ),
      ).toEqual([isQueued, isQueued])
    },
  )

  // 系统只替人发排在待下发里的。旧版本移出时没有抹掉标记，那样的一条要人来发。
  test('只有已下发过、还没发走、仍在待下发里的，才会自己发', () => {
    const queued = { autoDispatchDeferredAt: 1, dispatchedAt: null, stagedAt: 1 }
    expect(goesByItself(queued)).toBe(true)
    expect(goesByItself({ ...queued, stagedAt: null })).toBe(false)
    expect(goesByItself({ ...queued, dispatchedAt: 1 })).toBe(false)
    expect(goesByItself({ ...queued, autoDispatchDeferredAt: null })).toBe(false)
  })

  // 对照：pending（未 staged）asker 改派 → designer 不带 staged（行为不变）。
  test('RFC-163: reassign on a PENDING asker → designer has NO stagedAt', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    await reassignTaskQuestion(db, taskExecutionParticipants, questioner!.id, 'coder', ACTOR)
    const { taskQuestions } = tablesOf(db)
    const designer = (await db.select().from(taskQuestions)).find((r) => r.roleKind === 'designer')!
    expect(designer.stagedAt).toBeNull()
  })

  // RFC-162 — reassign creates NO echo row (echo deleted; the asker keeps its own entry).
  test('RFC-162: reassign never materializes an echo row', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    await reassignTaskQuestion(db, taskExecutionParticipants, questioner!.id, 'coder', ACTOR)
    const { taskQuestions } = tablesOf(db)
    const rows = await db.select().from(taskQuestions)
    expect(rows.some((r) => (r.roleKind as string) === 'echo')).toBe(false)
  })

  // RFC-162 — re-targeting the added designer to another agent updates its handler node in place.
  test('RFC-162: re-targeting an added designer moves the designer handler', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    await reassignTaskQuestion(db, taskExecutionParticipants, questioner!.id, 'coder', ACTOR)
    const designer = (await listTaskQuestions(db, taskExecutionParticipants, taskId)).find(
      (e) => e.roleKind === 'designer',
    )!
    await reassignTaskQuestion(db, taskExecutionParticipants, designer.id, 'fixer', ACTOR)
    const list = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    // Still exactly one designer, now on 'fixer'; the asker is still present (single group).
    expect(list.filter((e) => e.roleKind === 'designer')).toHaveLength(1)
    const after = list.find((e) => e.roleKind === 'designer')!
    expect(after.effectiveTargetNodeId).toBe('fixer')
    expect(list.some((e) => e.roleKind === 'questioner')).toBe(true)
  })

  // RFC-751 — the asker waits inside a wrapper that has not finished, and `coder` comes before that wrapper. This used to be
  // refused until the asker had its answer. Now the wrapper stands aside for the node and goes on after it
  // (tests/open-wrapper-stands-aside.test.ts), so either card of the question may go there, at any time.
  test('a handler before the open wrapper of the asker is taken, by either card, before and after the answer is sent', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const { nodes } = JSON.parse(AGENT_SNAPSHOT) as { nodes: unknown[] }
    const box = { id: 'box', kind: 'wrapper-loop', nodeIds: ['auditor', 'fixer'] }
    const edge = {
      id: 'e1',
      source: { nodeId: 'coder', portName: 'out' },
      target: { nodeId: 'auditor', portName: 'doc' },
    }
    await patchTaskFixture(
      db,
      { id: taskId },
      {
        workflowSnapshot: JSON.stringify({
          $schema_version: 3,
          inputs: [],
          nodes: [...nodes, box],
          edges: [edge],
        }),
      },
    )
    await seedRun(db, taskId, 'y1-coder', 'coder')
    await nodeRunFixture(db, { id: 'y2-box', taskId, nodeId: 'box', status: 'awaiting_human' })
    await nodeRunFixture(db, {
      id: 'y3-auditor',
      taskId,
      nodeId: 'auditor',
      status: 'done',
      containerRunId: 'y2-box',
    })
    const card = async (roleKind: 'questioner' | 'designer') =>
      (await listTaskQuestions(db, taskExecutionParticipants, taskId)).find(
        (entry) => entry.roleKind === roleKind,
      )!
    const move = async (roleKind: 'questioner' | 'designer', to: string) =>
      reassignTaskQuestion(db, taskExecutionParticipants, (await card(roleKind)).id, to, ACTOR)

    expect(await move('questioner', 'coder')).toBe('added-designer')
    expect((await card('designer')).effectiveTargetNodeId).toBe('coder')
    for (const to of ['fixer', 'coder']) {
      await move('designer', to)
      expect((await card('designer')).effectiveTargetNodeId).toBe(to)
    }

    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ dispatchedAt: Date.now() })
      .where(eq(taskQuestions.id, (await card('questioner')).id))
    for (const to of ['fixer', 'coder']) {
      await move('designer', to)
      expect((await card('designer')).effectiveTargetNodeId).toBe(to)
    }
  })

  // RFC-162 — reassigning back to the ASKING node removes the designer (back to single card).
  test('RFC-162: reassign to the asking node removes the designer (single card)', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    await reassignTaskQuestion(db, taskExecutionParticipants, questioner!.id, 'coder', ACTOR)
    expect(
      (await listTaskQuestions(db, taskExecutionParticipants, taskId)).some(
        (e) => e.roleKind === 'designer',
      ),
    ).toBe(true)
    // Target == the asking node (auditor) → remove the designer handler.
    const action = await reassignTaskQuestion(
      db,
      taskExecutionParticipants,
      questioner!.id,
      'auditor',
      ACTOR,
    )
    expect(action).toBe('removed-designer')
    const list = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(list.map((e) => e.roleKind)).toEqual(['questioner'])
  })

  // A non-agent target (a clarify node) is still rejected for any reassign.
  test('reassign: non-agent target rejected', async () => {
    const db = harness.db
    const taskId = await seedAnsweredCross(db)
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    await expect(
      reassignTaskQuestion(db, taskExecutionParticipants, questioner!.id, 'c1', ACTOR),
    ).rejects.toThrow()
  })

  test('stage / unstage toggles the 待下发 phase', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRound(db, taskId, {
      id: 's1',
      kind: 'self',
      askingNodeId: 'designer',
      intermediaryNodeRunId: 's1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'awaiting_human',
    })
    const [entry] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(entry!.phase).toBe('pending')
    const { taskQuestions } = tablesOf(db)
    // RFC-128 P2 §11 — 待下发 gate: a question must be SEALED before it can be staged. Stamp
    // the per-question seal marker directly (a partial control-channel seal leaves the round
    // awaiting_human, so the entry stays 'pending' yet is now stageable). Without this the
    // stage below would (correctly) reject with `task-question-not-sealed`.
    await db
      .update(taskQuestions)
      .set({ sealedAt: Date.now() })
      .where(eq(taskQuestions.id, entry!.id))
    await stageTaskQuestion(db, testExecutionPermits, entry!.id, true, ACTOR)
    expect((await listTaskQuestions(db, taskExecutionParticipants, taskId))[0]!.phase).toBe(
      'staged',
    )
    await stageTaskQuestion(db, testExecutionPermits, entry!.id, false, ACTOR)
    expect((await listTaskQuestions(db, taskExecutionParticipants, taskId))[0]!.phase).toBe(
      'pending',
    )
  })
})

describeEachProvider('RFC-120 Codex impl-gate regressions (F1/F2/F3)', (harness) => {
  test('F1 (RFC-132): answered round, entry never dispatched → pending (板上待补 dispatch,不猜 run)', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    // a LATER unrelated clarify-answer rerun on the same node must NOT be bound/guessed.
    await seedRun(db, taskId, 'r-later', 'designer', {
      rerunCause: 'clarify-answer',
      status: 'running',
    })
    await seedRound(db, taskId, {
      id: 'c1',
      kind: 'self',
      askingNodeId: 'designer',
      intermediaryNodeRunId: 'c1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'answered',
    })
    // RFC-132 统一模型:相位一律派生自 entry 自身 dispatch 状态。answered-undispatched(迁移
    // 垫片 skip 的数据损轮)→ pending(可经 board dispatch 补救),不再是旧 consumption-stamp
    // 语义下的永久 processing;'r-later' 依然绝不被猜绑。
    const [entry] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    expect(entry!.phase).toBe('pending')
  })

  // F2(旧「stamp 指 fanout CHILD run 也认」)随 consumption-stamp 一起删除(RFC-132):统一
  // 模型下 trigger 恒由 dispatch/bind 绑到 top-level anchor(resolveHandlerRun lineage 只扫
  // parentNodeRunId===null),fanout 的 awaiting_confirm 靠 parent 聚合输出(T3 已覆盖)。

  test('F3: reassign rejects a terminal (done) entry', async () => {
    const db = harness.db
    const taskId = await seedTask(db)
    await seedRun(db, taskId, 'h', 'coder', {
      rerunCause: 'cross-clarify-answer',
      withOutput: true,
    })
    await seedRound(db, taskId, {
      id: 'x1',
      kind: 'cross',
      askingNodeId: 'auditor',
      targetConsumerNodeId: 'coder',
      intermediaryNodeRunId: 'x1-int',
      questions: JSON.stringify([Q('q1')]),
      status: 'answered',
    })
    // RFC-162: a designer handler is created by a reassign (adds a designer row targeting the
    // upstream node), not by scope. Add one, then dispatch + bind it to the done+output handler
    // run 'h' so it reaches awaiting_confirm, confirm it (→ done), and lock the terminal reject.
    const [questioner] = await listTaskQuestions(db, taskExecutionParticipants, taskId)
    await reassignTaskQuestion(db, taskExecutionParticipants, questioner!.id, 'coder', ACTOR)
    let designer = (await listTaskQuestions(db, taskExecutionParticipants, taskId)).find(
      (e) => e.roleKind === 'designer',
    )!
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ dispatchedAt: Date.now(), triggerRunId: 'h' })
      .where(eq(taskQuestions.id, designer.id))
    designer = (await listTaskQuestions(db, taskExecutionParticipants, taskId)).find(
      (e) => e.roleKind === 'designer',
    )!
    expect(designer.phase).toBe('awaiting_confirm')
    await confirmTaskQuestion(db, taskExecutionParticipants, designer.id, ACTOR)
    expect(
      (await listTaskQuestions(db, taskExecutionParticipants, taskId)).find(
        (e) => e.roleKind === 'designer',
      )!.phase,
    ).toBe('done')
    await expect(
      reassignTaskQuestion(db, taskExecutionParticipants, designer.id, 'fixer', ACTOR),
    ).rejects.toThrow()
  })
})
