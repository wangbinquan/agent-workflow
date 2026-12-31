import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
// RFC-359 W1-T1（P0-7）—— 延迟提问的自动派发在两个引擎上各跑一遍。
//
// 这是 dual-provider-parity-audit-2026-09-04 里第一条被真机实证的 P0：PostgreSQL 上每个调度 tick
// 抛 `deferred-question-dispatcher-not-bound`，任务的 node_runs 永远是 0 行。派发管线现在跑在
// `DatabaseSession` 上（`taskQuestionDispatch.ts`），`createTaskDagCollaborationOperations`
// 两个 provider 共用。场景移植自 `rfc140-one-click-dispatch-all.test.ts`（SQLite 黄金锁，仍保留）。

import { patchClarifyRoundFixture, patchNodeRunFixture, patchTaskFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'

import { createTaskDagCollaborationOperations } from '@/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import { dispatchTaskQuestions } from './helpers/questionUseCases'
import { describeEachProvider } from './helpers/eachProvider'
import {
  ASKER,
  DESIGNER,
  DISPATCH_ACTOR as actor,
  entryById,
  freshTaskId,
  insertEntry,
  mkQ,
  OTHER,
  seedMixedBatch,
  seedRound,
  seedRun,
  seedTask,
} from './helpers/questionDispatchFixture'

describeEachProvider('RFC-359 T1 —— 延迟提问自动派发（P0-7）', (harness) => {
  test('混批 defer 盖列 → 承接 rerun done 后 autoDispatch 补发（__system__）并铸造 rerun', async () => {
    const db = harness.db
    const taskId = freshTaskId()
    const { selfIds, designerIds } = await seedMixedBatch(db, taskId)
    const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)

    const res = await dispatchTaskQuestions(
      db,
      taskExecutionParticipants,
      taskId,
      [...selfIds, ...designerIds],
      actor,
    )
    expect(res.dispatchedEntryIds).toEqual(selfIds)
    expect(res.deferred.map((d) => d.entryId).sort()).toEqual([...designerIds].sort())
    for (const id of designerIds) {
      const row = (await entryById(db, id))!
      expect(row.autoDispatchDeferredAt).not.toBeNull()
      expect(row.dispatchedAt).toBeNull()
    }
    // self continuation 仍 pending → in-flight gate 挡住补发（retryable，登记保留）。
    await ops.autoDispatchDeferredQuestions(taskId, new Set())
    expect((await entryById(db, designerIds[0]!))!.dispatchedAt).toBeNull()
    expect((await entryById(db, designerIds[0]!))!.autoDispatchDeferredAt).not.toBeNull()

    const { nodeRuns, taskQuestions } = tablesOf(db)
    const pending = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))).find(
      (r) => r.status === 'pending',
    )!
    expect(pending, 'dispatch 必须铸出 self continuation').toBeDefined()
    await db
      .update(taskQuestions)
      .set({ triggerRunId: pending.id })
      .where(inArray(taskQuestions.id, selfIds))
    await patchNodeRunFixture(db, { id: pending.id }, { status: 'done' })
    // rerun 已 done，改动还在合并：节点仍在干活，一条也不发，登记保留。别的节点在干活不挡。
    await ops.autoDispatchDeferredQuestions(taskId, new Set(['other', DESIGNER]))
    for (const id of designerIds) {
      const row = (await entryById(db, id))!
      expect(row.dispatchedAt).toBeNull()
      expect(row.autoDispatchDeferredAt).not.toBeNull()
    }
    await ops.autoDispatchDeferredQuestions(taskId, new Set(['other']))
    for (const id of designerIds) {
      const row = (await entryById(db, id))!
      expect(row.dispatchedAt).not.toBeNull()
      expect(row.dispatchedBy).toBe('__system__')
    }
    const minted = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))).filter(
      (r) => r.rerunCause === 'cross-clarify-answer',
    )
    expect(minted, 'designer home 上铸出一条 cross-clarify-answer rerun').toHaveLength(1)
    expect(await ops.loadUndispatchedParkTargets(taskId)).toEqual(new Set())
  })

  test('扣下的问题转给了别的节点：等的是转给的那一个干完活，不是原来的那个', async () => {
    const db = harness.db
    const taskId = freshTaskId()
    await seedTask(db, taskId)
    await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
    const cross = await seedRound(db, taskId, 'cross', [mkQ('dq1')])
    const id = await insertEntry(db, taskId, {
      originNodeRunId: cross.origin,
      questionId: 'dq1',
      roleKind: 'designer',
      defaultTargetNodeId: OTHER,
      stagedAt: Date.now(),
    })
    const { taskQuestions } = tablesOf(db)
    await db
      .update(taskQuestions)
      .set({ overrideTargetNodeId: DESIGNER, autoDispatchDeferredAt: Date.now() })
      .where(eq(taskQuestions.id, id))
    const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)

    await ops.autoDispatchDeferredQuestions(taskId, new Set([DESIGNER]))
    expect(await entryById(db, id)).toMatchObject({
      dispatchedAt: null,
      autoDispatchDeferredAt: expect.any(Number),
    })
    await ops.autoDispatchDeferredQuestions(taskId, new Set([OTHER]))
    expect((await entryById(db, id))!.dispatchedBy).toBe('__system__')
  })

  // designer → asker，other 在旁边。没有人在干活，可某个节点的上一次运行还没有了结（2026-12-30，RFC-751 的门）：
  // - 它的改动还没进任务目录：服务停在合并之前，或者合并正等人处理。再起一次运行会顶掉那一次，它的改动就没了。
  // - 它自己又提了一个问题。那次驱动里新起的运行要等到有了回答才开始，而它占着位置，回答就发不出去。
  describe('上一次运行还没有了结', () => {
    /** 三个节点各有一条扣下的问题；返回按节点取“发出去没有”的函数。 */
    const seedHeldBack = async (db: typeof harness.db, taskId: string) => {
      const { taskQuestions } = tablesOf(db)
      const ids: string[] = []
      for (const nodeId of [DESIGNER, ASKER, OTHER]) {
        const id = await insertEntry(db, taskId, {
          originNodeRunId: `manual-${taskId}-${nodeId}`,
          questionId: 'own',
          roleKind: 'designer',
          defaultTargetNodeId: null,
          stagedAt: Date.now(),
        })
        await db
          .update(taskQuestions)
          .set({
            sourceKind: 'manual',
            overrideTargetNodeId: nodeId,
            autoDispatchDeferredAt: Date.now(),
          })
          .where(eq(taskQuestions.id, id))
        ids.push(id)
      }
      return async () => {
        const sent: string[] = []
        for (const id of ids) {
          const row = (await entryById(db, id))!
          if (row.dispatchedAt !== null) sent.push(row.overrideTargetNodeId!)
          else expect(row.autoDispatchDeferredAt).not.toBeNull()
        }
        return sent
      }
    }
    const seedThree = async (db: typeof harness.db, taskId: string) => {
      await seedTask(db, taskId)
      const run = new Map<string, string>()
      for (const nodeId of [DESIGNER, ASKER, OTHER])
        run.set(nodeId, await seedRun(db, taskId, nodeId, { status: 'done', hasOutput: true }))
      return run
    }

    test.each([
      ['它的问题先等着，排在它后面的一起等，旁边的照发', DESIGNER, 'pending-merge', [OTHER]],
      [
        '它前面的照发：有包装器时，要等前面的做完才轮得到合并',
        ASKER,
        'conflict-human',
        [DESIGNER, OTHER],
      ],
    ] as const)('%s', async (_, nodeId, mergeState, sentAtOnce) => {
      const db = harness.db
      const taskId = freshTaskId()
      const run = await seedThree(db, taskId)
      const sent = await seedHeldBack(db, taskId)
      await patchNodeRunFixture(db, { id: run.get(nodeId)! }, { mergeState })
      const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)

      await ops.autoDispatchDeferredQuestions(taskId, new Set())
      expect(await sent()).toEqual([...sentAtOnce])
      await patchNodeRunFixture(db, { id: run.get(nodeId)! }, { mergeState: 'merged' })
      const { nodeRuns } = tablesOf(db)
      for (const { id } of await db
        .select({ id: nodeRuns.id })
        .from(nodeRuns)
        .where(eq(nodeRuns.taskId, taskId)))
        await patchNodeRunFixture(db, { id }, { status: 'done' })
      await ops.autoDispatchDeferredQuestions(taskId, new Set())
      expect(await sent()).toEqual([DESIGNER, ASKER, OTHER])
    })

    test('只有其中一个节点还在干活：谁的也不发，一批不拆开', async () => {
      const db = harness.db
      const taskId = freshTaskId()
      await seedThree(db, taskId)
      const sent = await seedHeldBack(db, taskId)
      const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
      await ops.autoDispatchDeferredQuestions(taskId, new Set([OTHER]))
      expect(await sent()).toEqual([])
      await ops.autoDispatchDeferredQuestions(taskId, new Set())
      expect(await sent()).toEqual([DESIGNER, ASKER, OTHER])
    })

    // 没有隔离目录的任务，提过问的那一次看不出合并状态，只能从轮次知道。
    test('它自己又提了一个问题：等它带着回答跑完，再发原来扣下的', async () => {
      const db = harness.db
      const taskId = freshTaskId()
      await seedThree(db, taskId)
      const sent = await seedHeldBack(db, taskId)
      const { roundId } = await seedRound(db, taskId, 'self', [mkQ('sq1')], {
        status: 'awaiting_human',
      })
      const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
      await ops.autoDispatchDeferredQuestions(taskId, new Set())
      expect(await sent()).toEqual([OTHER])

      await patchClarifyRoundFixture(db, { id: roundId }, { status: 'answered' })
      await ops.autoDispatchDeferredQuestions(taskId, new Set())
      expect(await sent()).toEqual([OTHER])

      await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
      await ops.autoDispatchDeferredQuestions(taskId, new Set())
      expect(await sent()).toEqual([DESIGNER, ASKER, OTHER])
    })

    test('那个问题已经撤回：不等', async () => {
      const db = harness.db
      const taskId = freshTaskId()
      await seedThree(db, taskId)
      const sent = await seedHeldBack(db, taskId)
      const { roundId } = await seedRound(db, taskId, 'self', [mkQ('sq1')])
      await patchClarifyRoundFixture(db, { id: roundId }, { status: 'canceled' })
      await createTaskDagCollaborationOperations(
        db,
        taskExecutionParticipants,
      ).autoDispatchDeferredQuestions(taskId, new Set())
      expect(await sent()).toEqual([DESIGNER, ASKER, OTHER])
    })
  })

  test('越权防护：staged 未点发（无登记）不被自动下发', async () => {
    const db = harness.db
    const taskId = freshTaskId()
    await seedTask(db, taskId)
    await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
    const cross = await seedRound(db, taskId, 'cross', [mkQ('dq1')])
    const id = await insertEntry(db, taskId, {
      originNodeRunId: cross.origin,
      questionId: 'dq1',
      roleKind: 'designer',
      defaultTargetNodeId: DESIGNER,
      stagedAt: Date.now(),
    })
    await createTaskDagCollaborationOperations(
      db,
      taskExecutionParticipants,
    ).autoDispatchDeferredQuestions(taskId, new Set())
    expect((await entryById(db, id))!.dispatchedAt).toBeNull()
  })

  test('不可恢复 Conflict（task-terminal）→ 清登记 + 不再重试（回手动轨道）', async () => {
    const db = harness.db
    const taskId = freshTaskId()
    const { selfIds, designerIds } = await seedMixedBatch(db, taskId)
    await dispatchTaskQuestions(
      db,
      taskExecutionParticipants,
      taskId,
      [...selfIds, ...designerIds],
      actor,
    )
    expect((await entryById(db, designerIds[0]!))!.autoDispatchDeferredAt).not.toBeNull()
    await patchTaskFixture(db, { id: taskId }, { status: 'done' })
    await createTaskDagCollaborationOperations(
      db,
      taskExecutionParticipants,
    ).autoDispatchDeferredQuestions(taskId, new Set())
    for (const id of designerIds) {
      const row = (await entryById(db, id))!
      expect(row.autoDispatchDeferredAt).toBeNull()
      expect(row.dispatchedAt).toBeNull()
      expect(row.stagedAt).not.toBeNull()
    }
  })

  test('park 投影：未派发的 designer 条目让其 home 停车；派发后释放', async () => {
    const db = harness.db
    const taskId = freshTaskId()
    await seedTask(db, taskId)
    await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
    const cross = await seedRound(db, taskId, 'cross', [mkQ('dq1')])
    const id = await insertEntry(db, taskId, {
      originNodeRunId: cross.origin,
      questionId: 'dq1',
      roleKind: 'designer',
      defaultTargetNodeId: DESIGNER,
      stagedAt: Date.now(),
    })
    const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
    expect(await ops.loadUndispatchedParkTargets(taskId)).toEqual(new Set([DESIGNER]))
    await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [id], actor)
    expect(await ops.loadUndispatchedParkTargets(taskId)).toEqual(new Set())
  })
})
