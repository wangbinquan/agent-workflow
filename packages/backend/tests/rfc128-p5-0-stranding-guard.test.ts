import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { withO2Closure } from './helpers/o2Closure'
// RFC-132 PR-B UPDATE: the P5-0 stranding guard is REMOVED (universal deferred model). A
// self/questioner FULL seal no longer strands — every task has the park + control-channel dispatch
// release path — so this file now locks that a full seal SUCCEEDS (parks + dispatch mints the
// continuation), not that it 409s. The partial-seal / designer-continue / opt-in blocks below are
// unchanged (they always succeeded). Original P5-0 rationale kept below for history.
//
// RFC-128 P5-0 — hotfix stranding guard（self/questioner 全 seal 防御，service 层 SoT）。
//
// 背景（P5 feasibility 研究发现的 latent bug，现状已可触发）：
//   控制通道（POST /api/clarify/:id/answers defer=true，或 sealRoundQuestions 直调）seal 时
//   NOT mint 续跑。对 DESIGNER-scope cross 轮没问题——§18 designer park
//   (loadUndispatchedDesignerTargets) 把持 deferred 任务，等看板 dispatch mint 借壳 designer
//   续跑（P3，已交付）。但一条 SELF 轮、或带任一 questioner-scope 题的 CROSS 轮，全题 seal 时
//   需要 self/questioner CONTINUATION 续跑（快通道 mint clarify-answer / cross-clarify-
//   questioner-rerun），而**没有 self/q 未下发 park 源**——于是 full seal 会关闭中介 node_run、
//   翻 answered 释放 asking-run park、却 mint 不出任何续跑 → 任务越过提问节点推进、续跑永不
//   触发（stranding，数据/进度丢失）。self/questioner 逐题重跑 + park 是 RFC-128 P5-B/C。
//
// P5-0：在 sealRoundQuestions 加 opt-in guard（`rejectSelfQuestionerFullSeal`，API 路由开启），
// 当一次 seal 会令 self/questioner 续跑型轮 roundFullySealed=true 时拒绝（409
// clarify-selfq-full-seal-unsupported-pre-p5）。约束：
//   - PARTIAL seal 仍允许（轮停 awaiting_human、OPEN session 兜 park，不 strand）。
//   - DESIGNER 域 full seal 完全不受影响（P0-P4 designer 主线照常 dispatch）。
//   - 判定按轮 KIND + 逐题 SCOPE（self 轮、或 cross 任一题 questioner-scope），**不看 directive**
//     ——与 reconcileDesiredEntries 的 self/questioner vs designer 切分一致。
//   - guard 是 opt-in：flag 不开（原始存储原语 / P1 黄金锁 / 未来 P5-B/C 调用方）行为不变。
//
// 本文件锁 service 层 guard 逻辑全矩阵（route 层「路由开启 guard」覆盖在
// rfc128-p2-per-question-endpoint.test.ts 的 P5-0 块）。任一断言变红 = guard 行为被改，
// 须确认是 P5-B/C 有意放开（届时把锁迁移到逐题重跑语义），而非误删。

import {
  nodeRunFixture,
  readNodeRunFixtures,
  taskFixture,
  workflowFixture,
  readClarifyRoundFixtures,
} from './helpers/model'
import { createClarifyRound } from '../src/modules/collaboration/infrastructure/clarify/service'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { sealRoundQuestions } from '@/modules/collaboration/infrastructure/clarify/seal'
import { listTaskQuestions } from '../src/modules/collaboration/infrastructure/taskQuestions'
import { resetBroadcastersForTests } from '../src/platform/websocket/broadcaster'
import type {
  ClarifyAnswer,
  ClarifyQuestion,
  WorkflowDefinition,
  WorkflowNode,
} from '@agent-workflow/shared'

beforeEach(() => {
  resetBroadcastersForTests()
})
afterAll(() => {
  resetBroadcastersForTests()
})

function makeQ(id: string, title = `q-${id}`): ClarifyQuestion {
  return {
    id,
    title,
    kind: 'single',
    recommended: false,
    options: [
      { label: 'A', description: '', recommended: false, recommendationReason: '' },
      { label: 'B', description: '', recommended: false, recommendationReason: '' },
    ],
  }
}

function makeAns(qid: string, idx = 0): ClarifyAnswer {
  return { questionId: qid, selectedOptionIndices: [idx], selectedOptionLabels: [], customText: '' }
}

function selfDef(): WorkflowDefinition {
  return {
    $schema_version: 3,
    inputs: [],
    nodes: [
      { id: 'designer', kind: 'agent-single', agentName: 'designer' } as WorkflowNode,
      { id: 'clarify1', kind: 'clarify', title: 'Clarify' } as WorkflowNode,
    ],
    edges: [],
    outputs: [],
  }
}

function crossDef(): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes: [
      { id: 'designer', kind: 'agent-single', agentName: 'designer' },
      { id: 'questioner', kind: 'agent-single', agentName: 'questioner' },
      { id: 'cross1', kind: 'clarify-cross-agent' },
    ],
    edges: [],
    outputs: [],
  }
}

async function seedTask(db: PersistenceDb, def: WorkflowDefinition): Promise<{ taskId: string }> {
  const taskId = `task_${Math.random().toString(36).slice(2, 8)}`
  const workflowId = `wf_${taskId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'stub',
    description: '',
    definition: JSON.stringify(def),
    version: 1,
    schemaVersion: def.$schema_version,
  })
  await taskFixture(db, {
    // Historical checkpoints keep their real root mount after workspace removal.
    repos: [
      {
        repoIndex: 0,
        mountPath: '',
        repoPath: '/tmp/aw-rfc128-p5-0',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        worktreePath: '',
      },
    ],
    id: taskId,
    name: 'fixture',
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/aw-rfc128-p5-0',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: JSON.stringify({}),
    startedAt: Date.now(),
  })
  return { taskId }
}

async function seedSelfRound(
  db: PersistenceDb,
  questions: ClarifyQuestion[],
): Promise<{ taskId: string; originNodeRunId: string }> {
  const { taskId } = await seedTask(db, selfDef())
  const sourceRunId = `nr_src_${Math.random().toString(36).slice(2, 8)}`
  await nodeRunFixture(db, {
    id: sourceRunId,
    taskId,
    nodeId: 'designer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    checkpoints: [{ mountPath: '', preSnapshot: '' }],
  })
  const { intermediaryNodeRunId: clarifyNodeRunId } = await createClarifyRound({
    ...withO2Closure({
      kind: 'self',
      db,
      taskId,
      askingNodeId: 'designer',
      askingNodeRunId: sourceRunId,
      askingShardKey: null,
      intermediaryNodeId: 'clarify1',
      iteration: 0,
      questions,
    }),
    taskExecutionParticipants,
  })
  return { taskId, originNodeRunId: clarifyNodeRunId }
}

async function seedCrossRound(
  db: PersistenceDb,
  questions: ClarifyQuestion[],
): Promise<{ taskId: string; originNodeRunId: string }> {
  const { taskId } = await seedTask(db, crossDef())
  const questionerRunId = `nr_q_${Math.random().toString(36).slice(2, 8)}`
  await nodeRunFixture(db, [
    { id: questionerRunId, taskId, nodeId: 'questioner', status: 'done', iteration: 0 },
    {
      id: `nr_d_${Math.random().toString(36).slice(2, 8)}`,
      taskId,
      nodeId: 'designer',
      status: 'done',
      iteration: 0,
      checkpoints: [{ mountPath: '', preSnapshot: 'stub' }],
    },
  ])
  const { intermediaryNodeRunId: crossClarifyNodeRunId } = await createClarifyRound({
    ...withO2Closure({
      kind: 'cross',
      db,
      taskId,
      intermediaryNodeId: 'cross1',
      askingNodeId: 'questioner',
      askingNodeRunId: questionerRunId,
      targetConsumerNodeId: 'designer',
      loopIter: 0,
      questions,
    }),
    taskExecutionParticipants,
  })
  return { taskId, originNodeRunId: crossClarifyNodeRunId }
}

function roundOf(db: PersistenceDb, taskId: string) {
  return readClarifyRoundFixtures(db, { taskId })
}

function nodeRunStatusOf(db: PersistenceDb, id: string) {
  return readNodeRunFixtures(db, { id }).then((rows) => rows.map((row) => ({ status: row.status })))
}

/** Seal via the route's call shape, capturing the thrown error (or undefined on success).
 *  (The former `rejectSelfQuestionerFullSeal: true` opt-in was deleted with the guard —
 *  flag audit W0, design/flag-audit-2026-07-07.md §3 — so this is now the plain primitive.
 *  RFC-162: the per-question `scopes` arg is gone too — scope deleted, cross unified with self.) */
async function sealGuarded(
  db: PersistenceDb,
  originNodeRunId: string,
  answers: ClarifyAnswer[],
): Promise<{ error?: unknown; result?: Awaited<ReturnType<typeof sealRoundQuestions>> }> {
  try {
    const result = await sealRoundQuestions({
      taskExecutionParticipants,
      db,
      originNodeRunId,
      answers,
    })
    return { result }
  } catch (error) {
    return { error }
  }
}

// ---------------------------------------------------------------------------
// RFC-132 PR-B (universal deferred model): the P5-0 stranding guard is REMOVED. A self/questioner
// FULL seal no longer strands — EVERY task now has the self/questioner park source
// (loadUndispatchedParkTargets) + control-channel dispatch release path, so a full seal PARKS
// (round answered, intermediary node closed, entries sealed-undispatched) until dispatch mints the
// continuation. These tests (formerly asserting a 409 guard) now assert the full seal SUCCEEDS.
// ---------------------------------------------------------------------------

describeEachProvider('RFC-128 full-seal behavior providers', (harness) => {
  describe('RFC-132 PR-B — self/questioner full seal now ALLOWED (P5-0 guard removed)', () => {
    test('SELF 轮全题 seal → 成功（roundFullySealed=true、轮 answered、中介 node_run 关）', async () => {
      const db = harness.db
      const { taskId, originNodeRunId } = await seedSelfRound(db, [makeQ('q1'), makeQ('q2')])

      const { error, result } = await sealGuarded(db, originNodeRunId, [
        makeAns('q1'),
        makeAns('q2'),
      ])
      expect(error).toBeUndefined()
      expect(result?.roundFullySealed).toBe(true)
      // full seal commits: round answered + intermediary node closed. The entries are sealed-
      // undispatched → the park source holds the asking node until dispatch mints the continuation.
      const [round] = await roundOf(db, taskId)
      expect(round?.status).toBe('answered')
      expect(round?.answers ?? null).not.toBeNull()
      expect((await nodeRunStatusOf(db, originNodeRunId))[0]?.status).toBe('done')
    })

    test('CROSS 轮全题 seal（2 题一次）→ 成功（park 等 dispatch，不 strand）', async () => {
      const db = harness.db
      const { taskId, originNodeRunId } = await seedCrossRound(db, [makeQ('q1'), makeQ('q2')])

      const { error, result } = await sealGuarded(db, originNodeRunId, [
        makeAns('q1'),
        makeAns('q2'),
      ])
      expect(error).toBeUndefined()
      expect(result?.roundFullySealed).toBe(true)
      expect((await roundOf(db, taskId))[0]?.status).toBe('answered')
    })

    test('CROSS 轮全题 seal — 跨多次 seal 累计成全题（partial 后补最后一题）→ 末次成功（轮 answered）', async () => {
      const db = harness.db
      const { taskId, originNodeRunId } = await seedCrossRound(db, [makeQ('q1'), makeQ('q2')])

      // First seal q1 — PARTIAL, allowed (round stays awaiting_human).
      const first = await sealGuarded(db, originNodeRunId, [makeAns('q1')])
      expect(first.error).toBeUndefined()
      expect(first.result?.roundFullySealed).toBe(false)
      expect((await roundOf(db, taskId))[0]?.status).toBe('awaiting_human')

      // Sealing the LAST question completes the round → full seal now SUCCEEDS (guard removed).
      const second = await sealGuarded(db, originNodeRunId, [makeAns('q2')])
      expect(second.error).toBeUndefined()
      expect(second.result?.roundFullySealed).toBe(true)
      expect((await roundOf(db, taskId))[0]?.status).toBe('answered')
    })
  })

  // ---------------------------------------------------------------------------
  // PARTIAL seal 仍允许（轮停 awaiting_human，OPEN session 兜 park，不 strand）
  // ---------------------------------------------------------------------------

  describe('RFC-128 P5-0 — partial seal 仍允许（self/questioner）', () => {
    test('SELF 轮 partial seal（2 题答 1）→ 允许：roundFullySealed=false、轮 awaiting_human', async () => {
      const db = harness.db
      const { taskId, originNodeRunId } = await seedSelfRound(db, [makeQ('q1'), makeQ('q2')])

      const { error, result } = await sealGuarded(db, originNodeRunId, [makeAns('q1')])
      expect(error).toBeUndefined()
      expect(result?.roundFullySealed).toBe(false)
      expect(result?.sealedQuestionIds).toEqual(['q1'])
      // OPEN session still parks the asking run (loadOpenClarify) → no strand.
      expect((await roundOf(db, taskId))[0]?.status).toBe('awaiting_human')
      expect((await nodeRunStatusOf(db, originNodeRunId))[0]?.status).toBe('awaiting_human')
    })

    test('CROSS 轮 partial seal（2 题答 1）→ 允许', async () => {
      const db = harness.db
      const { taskId, originNodeRunId } = await seedCrossRound(db, [makeQ('q1'), makeQ('q2')])

      const { error, result } = await sealGuarded(db, originNodeRunId, [makeAns('q1')])
      expect(error).toBeUndefined()
      expect(result?.roundFullySealed).toBe(false)
      expect((await roundOf(db, taskId))[0]?.status).toBe('awaiting_human')
    })
  })

  // ---------------------------------------------------------------------------
  // CROSS full seal（continue / stop）照常翻 answered + 关中介 node_run。RFC-162: scope 删除后
  // 一切 cross 轮统一——reconcile 只产 questioner（asker）条目，从不产 designer 条目（designer
  // handler 只来自人工改派）。directive=stop 依旧持久化 + reconcile 不产 designer（本就不产）。
  // ---------------------------------------------------------------------------

  describe('RFC-128 P5-0 — CROSS full seal 照常 (continue / stop)', () => {
    test('CROSS 轮全题 seal（2 题）→ roundFullySealed=true、轮 answered、node_run 关', async () => {
      const db = harness.db
      const { taskId, originNodeRunId } = await seedCrossRound(db, [makeQ('q1'), makeQ('q2')])

      const { error, result } = await sealGuarded(db, originNodeRunId, [
        makeAns('q1'),
        makeAns('q2'),
      ])
      expect(error).toBeUndefined()
      expect(result?.roundFullySealed).toBe(true)
      // full seal 翻 answered + 关中介 node_run（park 把持任务，等看板 dispatch）。
      expect((await roundOf(db, taskId))[0]?.status).toBe('answered')
      expect((await nodeRunStatusOf(db, originNodeRunId))[0]?.status).toBe('done')
    })

    test('CROSS 轮单题 full seal → 照常允许（roundFullySealed=true、answered）', async () => {
      const db = harness.db
      const { taskId, originNodeRunId } = await seedCrossRound(db, [makeQ('q1')])

      const { error, result } = await sealGuarded(db, originNodeRunId, [makeAns('q1')])
      expect(error).toBeUndefined()
      expect(result?.roundFullySealed).toBe(true)
      expect((await roundOf(db, taskId))[0]?.status).toBe('answered')
    })

    test('RFC-132 PR-B：CROSS full seal + directive=stop → 现成功（guard 移除）', async () => {
      // Formerly (P5-0) a cross-stop full seal was rejected — the stop branch needed a questioner stop
      // rerun the control channel could not provide → strand. Under the universal deferred model the
      // questioner park + dispatch release path exists, so a full seal now COMMITS: round answered,
      // directive=stop persisted, intermediary node closed; the questioner stop rerun mints at dispatch.
      const db = harness.db
      const { taskId, originNodeRunId } = await seedCrossRound(db, [makeQ('q1')])

      const result = await sealRoundQuestions({
        taskExecutionParticipants,
        db,
        originNodeRunId,
        answers: [makeAns('q1')],
        directive: 'stop',
      })
      expect(result.roundFullySealed).toBe(true)
      expect((await roundOf(db, taskId))[0]?.status).toBe('answered')
      expect((await roundOf(db, taskId))[0]?.directive).toBe('stop')
      expect((await nodeRunStatusOf(db, originNodeRunId))[0]?.status).toBe('done')
    })

    test('raw 原语 CROSS full seal + stop → 照旧成功 + directive=stop 持久化 + 无 designer 条目（Codex P2-2 现状, 不破)', async () => {
      // The raw primitive still threads directive on full seal (RFC-128 P2 Codex P2-2).
      const db = harness.db
      const { taskId, originNodeRunId } = await seedCrossRound(db, [makeQ('q1')])

      const result = await sealRoundQuestions({
        taskExecutionParticipants,
        db,
        originNodeRunId,
        answers: [makeAns('q1')],
        directive: 'stop',
      })
      expect(result.roundFullySealed).toBe(true)
      expect((await roundOf(db, taskId))[0]?.directive).toBe('stop')
      // RFC-162: reconcile ALWAYS produces just the questioner (asker) entry — NO designer entry
      // (designer handlers come only from a human reassign). The "no designer entry" lock holds for
      // every cross round now, stop or continue.
      const dtos = await listTaskQuestions(db, taskExecutionParticipants, taskId)
      expect(dtos.some((d) => d.roleKind === 'designer')).toBe(false)
      expect(dtos.some((d) => d.roleKind === 'questioner')).toBe(true)
    })
  })

  // ---------------------------------------------------------------------------
  // 原始存储原语行为不变（P1 黄金锁）+ 死旗标不得复活（flag audit W0）
  // ---------------------------------------------------------------------------

  describe('RFC-128 P5-0 尾声 — 原始原语黄金锁 + 死旗标删除锁', () => {
    test('SELF 轮全题 seal（原始原语）→ 照旧成功（roundFullySealed=true、answered）——P1 黄金锁不破', async () => {
      const db = harness.db
      const { taskId, originNodeRunId } = await seedSelfRound(db, [makeQ('q1'), makeQ('q2')])

      const result = await sealRoundQuestions({
        taskExecutionParticipants,
        db,
        originNodeRunId,
        answers: [makeAns('q1'), makeAns('q2')],
      })
      expect(result.roundFullySealed).toBe(true)
      expect((await roundOf(db, taskId))[0]?.status).toBe('answered')
    })
  })
})

describe('RFC-128 P5-0 尾声 — 原始原语黄金锁 + 死旗标删除锁', () => {
  test('W0（flag-audit §3-2）：rejectSelfQuestionerFullSeal 死旗标已删除，不得复活', () => {
    // RFC-132 拆除守卫后该 arg 是纯 no-op（0 读取、2 调用点传 true、docstring 描述已不存在的行为）。
    // 本断言锁定源码层删除——若有人重新引入同名旗标，必须带真实读取逻辑并更新本测试。
    // RFC-375：源码锁指向 collaboration 中仍在使用的实现。
    const src = readFileSync(
      resolve(import.meta.dir, '../src/modules/collaboration/infrastructure/clarify/seal.ts'),
      'utf8',
    )
    expect(src).not.toContain('rejectSelfQuestionerFullSeal')
  })
})
