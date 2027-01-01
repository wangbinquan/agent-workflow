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

import { dispatchTaskQuestionsWithDecision } from '@/modules/collaboration/application/questions/questionDispatch'
import { createQuestionDispatchCommand } from '@/modules/collaboration/infrastructure/questionDispatchCommand'
import { createQuestionDispatchDependencies } from '@/modules/collaboration/infrastructure/questions/questionDispatchStore'
import { createTaskDagCollaborationOperations } from '@/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import { dispatchTaskQuestions, stageTaskQuestion } from './helpers/questionUseCases'
import { describeEachProvider } from './helpers/eachProvider'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { testExecutionPermits } from './helpers/executionPermits'
import { o2Ports } from './helpers/o2Closure'
import {
  ASKER,
  DESIGNER,
  DISPATCH_ACTOR as actor,
  entryById,
  freshTaskId,
  insertEntry,
  liveDef,
  mkQ,
  OTHER,
  seedMixedBatch,
  seedRound,
  seedRun,
  seedTask,
} from './helpers/questionDispatchFixture'
import { groupConfig, groupTask, LEADER, MEMBER } from './helpers/questionGroup'
import { ASKING_PERSON, PERSON, sendQuestions } from './helpers/questionTurns'
import { rejectionOf } from './helpers/rejectionOf'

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
    expect((await ops.loadQuestionTargets(taskId)).parked).toEqual(new Set())
  })

  // 页面发的都在待下发里；经接口或 MCP 点名下发的可以不在。以前这样的扣下之后没有谁再发，看板上也看不出来（2026-12-31）。
  test('不在待下发里、点名下发的，扣下时排进去，轮到时照样补发', async () => {
    const db = harness.db
    const taskId = freshTaskId()
    const { selfIds, designerIds } = await seedMixedBatch(db, taskId)
    const { taskQuestions, nodeRuns } = tablesOf(db)
    const [takenOut, inTheQueue] = designerIds as [string, string]
    await db
      .update(taskQuestions)
      .set({ stagedAt: null, stagedBy: null })
      .where(eq(taskQuestions.id, takenOut))
    const queuedAt = (await entryById(db, inTheQueue))!.stagedAt

    const sent = await dispatchTaskQuestions(
      db,
      taskExecutionParticipants,
      taskId,
      [...selfIds, ...designerIds],
      { ...actor, userId: 'someone-else' },
    )
    expect(sent.deferred.map((d) => d.entryId).sort()).toEqual([...designerIds].sort())
    expect(await entryById(db, takenOut)).toMatchObject({
      autoDispatchDeferredAt: expect.any(Number),
      stagedAt: expect.any(Number),
      stagedBy: 'someone-else',
    })
    expect(await entryById(db, inTheQueue)).toMatchObject({ stagedAt: queuedAt, stagedBy: 'u1' })

    const pending = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))).find(
      (r) => r.status === 'pending',
    )!
    await db
      .update(taskQuestions)
      .set({ triggerRunId: pending.id })
      .where(inArray(taskQuestions.id, selfIds))
    await patchNodeRunFixture(db, { id: pending.id }, { status: 'done' })
    await createTaskDagCollaborationOperations(
      db,
      taskExecutionParticipants,
    ).autoDispatchDeferredQuestions(taskId, new Set())
    for (const id of designerIds)
      expect((await entryById(db, id))!.dispatchedAt).toEqual(expect.any(Number))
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
  // - 它自己又提了一个问题：先带着那个回答往下做。给别的问题另起一次运行，它占着位置，回答就发不出去。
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

    // 任务停下来了，只剩排着队的：没有谁再来补发，页面上排着队的又没有按钮（2026-12-31）。
    test('排着队的交还给人：都留在待下发里，不再写着会自己发', async () => {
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
      const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
      await ops.handBackDeferredQuestions(taskId)
      for (const id of designerIds)
        expect(await entryById(db, id)).toMatchObject({
          dispatchedAt: null,
          stagedAt: expect.any(Number),
          autoDispatchDeferredAt: null,
        })
      // 已经发走的不动。
      for (const id of selfIds)
        expect(await entryById(db, id)).toMatchObject({ dispatchedAt: expect.any(Number) })
    })

    // 人把一轮的几个问题交给别的节点，那几份和提问节点自己的回答一起排着队。要么都发，要么都留给人：拆开的话，提问节点带着回答
    // 先往下做，交出去的还没有人发；答的是“停止反问”时，就没有什么再拦着任务结束，那几份谁也听不到（RFC-163 AC-3）。
    describe('一轮的几份不拆开', () => {
      const LATE = 'late'
      /** 排在 `OTHER` 后面，还从没执行过：给它的单独发不出去。 */
      const hasLate = async (db: typeof harness.db, taskId: string) => {
        const before = liveDef()
        const fromOther = {
          id: 'e_late',
          source: { nodeId: OTHER, portName: 'out' },
          target: { nodeId: LATE, portName: 'in' },
        }
        await patchTaskFixture(
          db,
          { id: taskId },
          {
            workflowSnapshot: JSON.stringify({
              ...before,
              nodes: [...before.nodes, { id: LATE, kind: 'agent-single' }],
              edges: [...before.edges, fromOther],
            }),
          },
        )
      }
      /** 排着队的一行。没有 `origin` 的是人自己写的问题，不属于哪一轮。先给过别的节点、又改派的，原来那个记在 `firstGivenTo`。 */
      const queued = async (
        db: typeof harness.db,
        taskId: string,
        {
          origin,
          questionId,
          roleKind,
          sourceKind,
          nodeId,
          firstGivenTo,
        }: {
          origin?: string
          questionId: string
          roleKind: 'self' | 'questioner' | 'designer'
          sourceKind?: 'self' | 'cross'
          nodeId: string
          firstGivenTo?: string
        },
      ) => {
        const id = await insertEntry(db, taskId, {
          originNodeRunId: origin ?? `manual-${taskId}`,
          questionId,
          roleKind,
          sourceKind: sourceKind ?? 'self',
          defaultTargetNodeId: firstGivenTo ?? nodeId,
          stagedAt: Date.now(),
        })
        const { taskQuestions } = tablesOf(db)
        await db
          .update(taskQuestions)
          .set({
            autoDispatchDeferredAt: Date.now(),
            ...(origin === undefined ? { sourceKind: 'manual' as const } : {}),
            ...(firstGivenTo === undefined ? {} : { overrideTargetNodeId: nodeId }),
          })
          .where(eq(taskQuestions.id, id))
        return id
      }
      const sendsByItself = async (db: typeof harness.db, taskId: string) =>
        await createTaskDagCollaborationOperations(
          db,
          taskExecutionParticipants,
        ).autoDispatchDeferredQuestions(taskId, new Set())
      const SENT = { dispatchedBy: '__system__' }
      const STILL_QUEUED = { dispatchedAt: null, autoDispatchDeferredAt: expect.any(Number) }
      const LEFT_TO_A_PERSON = {
        dispatchedAt: null,
        stagedAt: expect.any(Number),
        autoDispatchDeferredAt: null,
      }
      const are = async (db: typeof harness.db, ids: readonly string[], state: object) => {
        for (const id of ids) expect(await entryById(db, id)).toMatchObject(state)
      }

      // 以前整队都退出来，别的问题也要人再点一次，页面上没有哪里说为什么（2026-12-31）。
      test('一轮的两个问题交给了两个节点：这一轮整个交还给人，队里别的照发', async () => {
        const db = harness.db
        const taskId = freshTaskId()
        await seedThree(db, taskId)
        const { origin } = await seedRound(db, taskId, 'self', [mkQ('q1'), mkQ('q2')])
        // 它被人重试过，这一次刚做完。
        await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
        const round = [
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'self',
            nodeId: DESIGNER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q2',
            roleKind: 'self',
            nodeId: DESIGNER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'designer',
            nodeId: ASKER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q2',
            roleKind: 'designer',
            nodeId: OTHER,
          }),
        ]
        const beside = await queued(db, taskId, {
          questionId: 'own',
          roleKind: 'designer',
          nodeId: OTHER,
        })
        await sendsByItself(db, taskId)
        await are(db, [beside], SENT)
        await are(db, round, LEFT_TO_A_PERSON)
      })

      // 只退出被拒的那张卡，另一个问题的回答就先走了；把队里的回答都退出来，别的提问节点就白等人来点。
      test('一轮的两个问题只有一个交给了从没执行过的节点：另一个问题的回答也留给人，别的轮次照发', async () => {
        const db = harness.db
        const taskId = freshTaskId()
        await seedThree(db, taskId)
        await hasLate(db, taskId)
        const { origin } = await seedRound(db, taskId, 'self', [mkQ('q1'), mkQ('q2')])
        const another = await seedRound(db, taskId, 'cross', [mkQ('q3')])
        for (const nodeId of [DESIGNER, ASKER])
          await seedRun(db, taskId, nodeId, { status: 'done', hasOutput: true })
        const round = [
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'self',
            nodeId: DESIGNER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q2',
            roleKind: 'self',
            nodeId: DESIGNER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'designer',
            nodeId: LATE,
          }),
        ]
        const beside = await queued(db, taskId, {
          origin: another.origin,
          questionId: 'q3',
          roleKind: 'questioner',
          sourceKind: 'cross',
          nodeId: ASKER,
        })
        await sendsByItself(db, taskId)
        await are(db, [beside], SENT)
        await are(db, round, LEFT_TO_A_PERSON)
      })

      // 提问节点的改动还没有合并，它自己的那份先等着；交出去的那份发不出去。只退后一份，前一份过后就自己先走了。
      test('发不出去的那份退出队列时，同一轮里还在等的那份也一起退', async () => {
        const db = harness.db
        const taskId = freshTaskId()
        await seedThree(db, taskId)
        await hasLate(db, taskId)
        const { origin } = await seedRound(db, taskId, 'self', [mkQ('q1')])
        const again = await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
        await patchNodeRunFixture(db, { id: again }, { mergeState: 'pending-merge' })
        const round = [
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'self',
            nodeId: DESIGNER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'designer',
            nodeId: LATE,
          }),
        ]
        await sendsByItself(db, taskId)
        await are(db, round, LEFT_TO_A_PERSON)
      })

      // 交出去的两份都先等着，就没有哪一份被拒。以前提问节点带着自己的回答先走了，人后来才发现这一轮要先统一成一个节点
      // （2026-12-31）。旁边的各归各：发得出去的当场发，要等的照旧排着。
      test.each([
        ['两份都排着', true],
        ['有一份不在队里，是经接口点名下发的', false],
      ])(
        '一轮的两个问题交给了两个节点，这两个都还有事没完，%s：这一轮先整个留给人，旁边的各归各',
        async (_, areBothQueued) => {
          const db = harness.db
          const taskId = freshTaskId()
          const run = await seedThree(db, taskId)
          const { origin } = await seedRound(db, taskId, 'self', [mkQ('q1'), mkQ('q2')])
          const another = await seedRound(db, taskId, 'cross', [mkQ('q3')])
          await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
          for (const nodeId of [ASKER, OTHER])
            await patchNodeRunFixture(db, { id: run.get(nodeId)! }, { mergeState: 'pending-merge' })
          const round = [
            await queued(db, taskId, {
              origin,
              questionId: 'q1',
              roleKind: 'self',
              nodeId: DESIGNER,
            }),
            await queued(db, taskId, {
              origin,
              questionId: 'q2',
              roleKind: 'self',
              nodeId: DESIGNER,
            }),
            await queued(db, taskId, {
              origin,
              questionId: 'q1',
              roleKind: 'designer',
              nodeId: ASKER,
            }),
          ]
          if (areBothQueued)
            round.push(
              await queued(db, taskId, {
                origin,
                questionId: 'q2',
                roleKind: 'designer',
                nodeId: OTHER,
                firstGivenTo: ASKER,
              }),
            )
          else
            await insertEntry(db, taskId, {
              originNodeRunId: origin,
              questionId: 'q2',
              roleKind: 'designer',
              sourceKind: 'self',
              defaultTargetNodeId: OTHER,
            })
          const goes = await queued(db, taskId, {
            questionId: 'own',
            roleKind: 'designer',
            nodeId: DESIGNER,
          })
          const waits = await queued(db, taskId, {
            origin: another.origin,
            questionId: 'q3',
            roleKind: 'designer',
            sourceKind: 'cross',
            nodeId: OTHER,
          })
          await sendsByItself(db, taskId)
          await are(db, round, LEFT_TO_A_PERSON)
          await are(db, [goes], SENT)
          await are(db, [waits], STILL_QUEUED)
        },
      )

      // 一轮退出队列之后，只因为排在它后面才等着的就不用再等。不重新算，这一轮里能发的那份先走，要等的下一趟才发现发不出去。
      test('前面的那一轮退回给人，排在它后面才等着的重新算：也发不出去，它那一轮同样整个留给人', async () => {
        const db = harness.db
        const taskId = freshTaskId()
        const run = await seedThree(db, taskId)
        await hasLate(db, taskId)
        const { origin } = await seedRound(db, taskId, 'self', [mkQ('q1'), mkQ('q2')])
        const another = await seedRound(db, taskId, 'cross', [mkQ('q3')])
        for (const nodeId of [DESIGNER, ASKER])
          await seedRun(db, taskId, nodeId, { status: 'done', hasOutput: true })
        await patchNodeRunFixture(db, { id: run.get(OTHER)! }, { mergeState: 'pending-merge' })
        const inFront = [
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'self',
            nodeId: DESIGNER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q2',
            roleKind: 'self',
            nodeId: DESIGNER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'designer',
            nodeId: ASKER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q2',
            roleKind: 'designer',
            nodeId: OTHER,
          }),
        ]
        const ofAnother = { origin: another.origin, questionId: 'q3', sourceKind: 'cross' } as const
        const behind = [
          await queued(db, taskId, { ...ofAnother, roleKind: 'questioner', nodeId: ASKER }),
          await queued(db, taskId, { ...ofAnother, roleKind: 'designer', nodeId: LATE }),
        ]
        await sendsByItself(db, taskId)
        await are(db, [...inFront, ...behind], LEFT_TO_A_PERSON)
      })

      test('前面的那一轮是被拒才退回给人的，排在它后面才等着的同样重新算：当趟就发出去', async () => {
        const db = harness.db
        const taskId = freshTaskId()
        await seedThree(db, taskId)
        await hasLate(db, taskId)
        const { origin } = await seedRound(db, taskId, 'self', [mkQ('q1')])
        const again = await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
        await patchNodeRunFixture(db, { id: again }, { mergeState: 'pending-merge' })
        const inFront = [
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'self',
            nodeId: DESIGNER,
          }),
          await queued(db, taskId, {
            origin,
            questionId: 'q1',
            roleKind: 'designer',
            nodeId: LATE,
          }),
        ]
        const behind = await queued(db, taskId, {
          questionId: 'own',
          roleKind: 'designer',
          nodeId: ASKER,
        })
        await sendsByItself(db, taskId)
        await are(db, inFront, LEFT_TO_A_PERSON)
        await are(db, [behind], SENT)
      })
    })

    // 队里有一条发不出去，别的就跟着等：那个节点还欠着一次运行，做完了再一起发。可它被同步拿掉了（或者进了分片，那里的节点不读
    // 问题），那次运行就不会再有。以前谁的也不再发，任务停在“等人”，页面上却没有一件事可做（2026-12-31）。
    describe('它欠着的那次运行不会再有', () => {
      const LAST = 'last'
      /** 这个节点带着一条问题的那次运行失败了，或者还没有结束。 */
      const owes = async (
        db: typeof harness.db,
        taskId: string,
        nodeId: string,
        status: 'failed' | 'running' = 'failed',
      ) => {
        const earlier = await insertEntry(db, taskId, {
          originNodeRunId: `manual-${taskId}-earlier`,
          questionId: 'own',
          roleKind: 'designer',
          defaultTargetNodeId: nodeId,
        })
        const { taskQuestions } = tablesOf(db)
        await db
          .update(taskQuestions)
          .set({
            sourceKind: 'manual',
            dispatchedAt: Date.now(),
            triggerRunId: await seedRun(db, taskId, nodeId, { status }),
          })
          .where(eq(taskQuestions.id, earlier))
      }
      const seedOwed = async (db: typeof harness.db, taskId: string) => {
        await seedThree(db, taskId)
        const sent = await seedHeldBack(db, taskId)
        await owes(db, taskId, OTHER)
        const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
        await ops.autoDispatchDeferredQuestions(taskId, new Set())
        expect(await sent()).toEqual([])
        return { sent, ops }
      }
      const isNow = async (
        db: typeof harness.db,
        taskId: string,
        { nodes, edges = [] }: { nodes: readonly object[]; edges?: readonly object[] },
      ) => {
        const before = liveDef()
        const workflowSnapshot = JSON.stringify({
          ...before,
          nodes,
          edges: [...before.edges, ...edges],
        })
        await patchTaskFixture(db, { id: taskId }, { workflowSnapshot })
      }
      const inAFanOut = { id: 'parts', kind: 'wrapper-fanout', nodeIds: [OTHER] }

      test.each([
        ['节点不在了', liveDef().nodes.filter(({ id }) => id !== OTHER)],
        ['节点进了分片', [...liveDef().nodes, inAFanOut]],
      ])('%s：它的那条留在原处，别的照发', async (_, nodes) => {
        const db = harness.db
        const taskId = freshTaskId()
        const { sent, ops } = await seedOwed(db, taskId)
        await isNow(db, taskId, { nodes })
        await ops.autoDispatchDeferredQuestions(taskId, new Set())
        expect(await sent()).toEqual([DESIGNER, ASKER])
      })

      // 排着队的那个在它前面：那个先执行，它的那条路才会重新选。两边互相等，就谁也不动了。前面那个后来又执行过一次，可中间还
      // 隔着决定走哪条路的节点，它也在等：只看“前面有谁又执行过”，会以为它还会来。
      test('它的那条路没有选到，要等排着队的那个执行过才会再选：不等它', async () => {
        const db = harness.db
        const taskId = freshTaskId()
        await seedThree(db, taskId)
        const sent = await seedHeldBack(db, taskId)
        await owes(db, taskId, ASKER)
        await seedRun(db, taskId, ASKER, { status: 'skipped' })
        await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
        await createTaskDagCollaborationOperations(
          db,
          taskExecutionParticipants,
        ).autoDispatchDeferredQuestions(taskId, new Set())
        expect(await sent()).toEqual([DESIGNER, OTHER])
      })

      // 排在前面的那个用不着等它。中间还隔着一个没有问题的，也一样。
      test('它排在队里某个节点的后面，中间隔着一个：不等它，只有它的那条留着', async () => {
        const db = harness.db
        const taskId = freshTaskId()
        await seedThree(db, taskId)
        const sent = await seedHeldBack(db, taskId)
        await owes(db, taskId, ASKER, 'running')
        await seedRun(db, taskId, 'middle', { status: 'done', hasOutput: true })
        const before = liveDef()
        const link = (from: string, to: string) => ({
          id: `e_${from}_${to}`,
          source: { nodeId: from, portName: 'out' },
          target: { nodeId: to, portName: 'in' },
        })
        await patchTaskFixture(
          db,
          { id: taskId },
          {
            workflowSnapshot: JSON.stringify({
              ...before,
              nodes: [...before.nodes, { id: 'middle', kind: 'agent-single' }],
              edges: [
                ...before.edges.filter(({ id }) => id !== 'e_dataflow'),
                link(DESIGNER, 'middle'),
                link('middle', ASKER),
              ],
            }),
          },
        )
        await createTaskDagCollaborationOperations(
          db,
          taskExecutionParticipants,
        ).autoDispatchDeferredQuestions(taskId, new Set())
        expect(await sent()).toEqual([DESIGNER, OTHER])
      })

      test('排在它后面、还没有执行过的，也不等它：单独发不到，交还给人；别的照发', async () => {
        const db = harness.db
        const taskId = freshTaskId()
        await seedOwed(db, taskId)
        await isNow(db, taskId, {
          nodes: [...liveDef().nodes, inAFanOut, { id: LAST, kind: 'agent-single' }],
          edges: [
            {
              id: 'e_last',
              source: { nodeId: 'parts', portName: 'out' },
              target: { nodeId: LAST, portName: 'in' },
            },
          ],
        })
        const { taskQuestions } = tablesOf(db)
        await db
          .update(taskQuestions)
          .set({ overrideTargetNodeId: LAST })
          .where(eq(taskQuestions.overrideTargetNodeId, ASKER))
        await createTaskDagCollaborationOperations(
          db,
          taskExecutionParticipants,
        ).autoDispatchDeferredQuestions(taskId, new Set())
        const now = Object.fromEntries(
          (
            await db.select().from(taskQuestions).where(eq(taskQuestions.questionId, 'own'))
          ).flatMap((entry) =>
            entry.overrideTargetNodeId === null
              ? []
              : [
                  [
                    entry.overrideTargetNodeId,
                    {
                      isSent: entry.dispatchedAt !== null,
                      isStaged: entry.stagedAt !== null,
                      isQueued: entry.autoDispatchDeferredAt !== null,
                    },
                  ],
                ],
          ),
        )
        expect(now).toMatchObject({
          [DESIGNER]: { isSent: true },
          [LAST]: { isSent: false, isStaged: true, isQueued: false },
          [OTHER]: { isSent: false, isStaged: true, isQueued: true },
        })
      })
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

  // 任务在等人的时候，旁边的节点照样往下做（RFC-333）。人这时给它发一个问题，新的一次运行会顶掉正在做的那一次，做了一半的
  // 白做；正在合并的，合并还会被拒，任务失败（2026-12-31，`docs/audit-backlog.md` 第 43 条；真的跑见
  // `a-question-for-a-node-at-work.test.ts`）。
  describe('人直接把问题发给一个节点，它的上一次运行', () => {
    /** `owner`：推进这个任务的服务的归属记录；没有的话谁也没有推进过它。 */
    const seedQuestion = async (
      db: typeof harness.db,
      last: {
        readonly status: string
        readonly mergeState: string | null
        readonly owner?: 'claimed' | 'released'
        /** 它以前做完过一次。 */
        readonly isAnotherOne?: true
      },
    ) => {
      const taskId = freshTaskId()
      await seedTask(db, taskId)
      if (last.isAnotherOne) await seedRun(db, taskId, OTHER, { status: 'done', hasOutput: true })
      const now = Date.now()
      if (last.owner !== undefined)
        await db.insert(tablesOf(db).taskExecutionOwners).values({
          taskId,
          ownerId: 'engine',
          daemonGeneration: 'engine',
          epoch: 1,
          state: last.owner,
          leaseUntil: now + 60_000,
          revision: 1,
          lastHeartbeatAt: now,
          updatedAt: now,
        })
      const runId = await seedRun(db, taskId, OTHER, { status: last.status })
      await patchNodeRunFixture(db, { id: runId }, { mergeState: last.mergeState as never })
      return { taskId, runId, id: await seedManual(db, taskId, OTHER) }
    }
    /** 人写给这个节点的一条问题，排在待下发里。 */
    const seedManual = async (db: typeof harness.db, taskId: string, nodeId: string) => {
      const id = await insertEntry(db, taskId, {
        originNodeRunId: `manual-${taskId}-${nodeId}`,
        questionId: 'own',
        roleKind: 'designer',
        defaultTargetNodeId: null,
        stagedAt: Date.now(),
      })
      const { taskQuestions } = tablesOf(db)
      await db
        .update(taskQuestions)
        .set({ sourceKind: 'manual', overrideTargetNodeId: nodeId })
        .where(eq(taskQuestions.id, id))
      return id
    }
    const send = ({ taskId, id }: { readonly taskId: string; readonly id: string }) =>
      sendQuestions(harness.db, taskId, [id])

    const AT_WORK = [
      ['running', 'isolating'],
      ['running', null],
      ['pending', 'isolating'],
      ['done', 'isolating'],
      ['done', 'pending-merge'],
    ] as const
    test.each(AT_WORK)(
      '还在做，或者改动还在合并（%s，%s）：先不收，写明是哪个节点',
      async (status, mergeState) => {
        const db = harness.db
        const seeded = await seedQuestion(db, { status, mergeState, owner: 'claimed' })
        expect(await rejectionOf(send(seeded))).toMatchObject({
          code: 'task-question-node-dispatch-in-flight',
          details: { nodeId: OTHER, runId: seeded.runId, isAtWork: true },
        })
        expect(await entryById(db, seeded.id)).toMatchObject({
          dispatchedAt: null,
          autoDispatchDeferredAt: null,
        })
      },
    )

    // 服务重启过、任务停在那里等人：等它做完是等不来的。收下，任务接着做，做完了自己发出去。
    test.each([
      ...AT_WORK.map((last) => [...last, 'released'] as const),
      ['pending', 'isolating', undefined],
    ] as const)(
      '同上（%s，%s），可是没有服务在推进任务（%s）：收下，等它做完',
      async (status, mergeState, owner) => {
        const db = harness.db
        const seeded = await seedQuestion(db, { status, mergeState, ...(owner && { owner }) })
        expect(await send(seeded)).toMatchObject({
          reruns: [],
          dispatchedEntryIds: [],
          deferred: [{ entryId: seeded.id, homeNodeId: OTHER }],
        })
        expect(await entryById(db, seeded.id)).toMatchObject({
          dispatchedAt: null,
          autoDispatchDeferredAt: expect.any(Number),
        })
      },
    )

    /** 之前发给它的一条问题，这一次运行就是为它起的，还没有做完；`null`：那条还排着，等它的下一次运行带上。 */
    const seedOwed = async (
      db: typeof harness.db,
      taskId: string,
      nodeId: string,
      triggerRunId: string | null,
    ) => {
      const { taskQuestions } = tablesOf(db)
      const earlier = await insertEntry(db, taskId, {
        originNodeRunId: `manual-${taskId}`,
        questionId: `earlier-${nodeId}`,
        // 同一类的两条，它下一次运行会一起带上。
        roleKind: triggerRunId === null ? 'self' : 'designer',
        defaultTargetNodeId: nodeId,
      })
      await db
        .update(taskQuestions)
        .set({ dispatchedAt: 1, dispatchedBy: 'u1', triggerRunId })
        .where(eq(taskQuestions.id, earlier))
    }
    // 它还欠着之前那条问题的一次运行。没有服务在推进的时候，那一次谁也不会去做：它失败了，或者被打断了，或者排在这样一个节点
    // 后面，而任务在等人。2026-12-31 以前照旧不收，页面上每点一次“全部下发”都被拒（`docs/audit-backlog.md`；真的跑见
    // `held-back-questions.test.ts`）。收下，任务才接着做。
    const OWED = ['pending', 'failed', 'interrupted', 'canceled'] as const
    const seedOwing = async (
      db: typeof harness.db,
      status: (typeof OWED)[number],
      owner: 'claimed' | 'released',
    ) => {
      const seeded = await seedQuestion(db, { status, mergeState: 'isolating', owner })
      await seedOwed(db, seeded.taskId, OTHER, seeded.runId)
      return seeded
    }
    test.each(OWED)(
      '它还欠着之前那条问题的一次运行（%s），有服务在推进：先不收',
      async (status) => {
        const db = harness.db
        const seeded = await seedOwing(db, status, 'claimed')
        expect(await rejectionOf(send(seeded))).toMatchObject({
          code: 'task-question-node-dispatch-in-flight',
          details: { nodeId: OTHER, runId: seeded.runId, runStatus: status },
        })
        expect(await entryById(db, seeded.id)).toMatchObject({
          dispatchedAt: null,
          autoDispatchDeferredAt: null,
        })
      },
    )

    const waitsInTheQueue = async (
      db: typeof harness.db,
      { taskId, ids }: { readonly taskId: string; readonly ids: readonly string[] },
    ) => {
      const { reruns, dispatchedEntryIds, deferred } = await sendQuestions(db, taskId, ids)
      expect({ reruns, dispatchedEntryIds }).toEqual({ reruns: [], dispatchedEntryIds: [] })
      expect(deferred.map(({ entryId }) => entryId).sort()).toEqual([...ids].sort())
      for (const id of ids)
        expect(await entryById(db, id)).toMatchObject({
          dispatchedAt: null,
          autoDispatchDeferredAt: expect.any(Number),
        })
    }
    test.each(OWED)('同上（%s），没有服务在推进：收下，排着', async (status) => {
      const db = harness.db
      const { taskId, id } = await seedOwing(db, status, 'released')
      await waitsInTheQueue(db, { taskId, ids: [id] })
    })

    test('之前发给它的那条还排着，是另一类，它自己没有要做的运行；没有服务在推进：也收下', async () => {
      const db = harness.db
      const { taskId, id } = await seedQuestion(db, { status: 'done', mergeState: 'merged' })
      await seedOwed(db, taskId, OTHER, null)
      await waitsInTheQueue(db, { taskId, ids: [id] })
    })

    test('没有服务在推进，两个节点里一个还在做，另一个欠着之前那条问题的一次运行：两条都收下', async () => {
      const db = harness.db
      const { taskId, id } = await seedQuestion(db, { status: 'running', mergeState: 'isolating' })
      await seedOwed(
        db,
        taskId,
        DESIGNER,
        await seedRun(db, taskId, DESIGNER, { status: 'failed' }),
      )
      await waitsInTheQueue(db, { taskId, ids: [await seedManual(db, taskId, DESIGNER), id] })
    })

    test('没有服务在推进，发给它的有两类：两类都收下，一条不落', async () => {
      const db = harness.db
      const taskId = freshTaskId()
      const { selfIds, designerIds } = await seedMixedBatch(db, taskId)
      const last = await seedRun(db, taskId, DESIGNER, { status: 'running' })
      await patchNodeRunFixture(db, { id: last }, { mergeState: 'isolating' })
      const all = [...selfIds, ...designerIds]
      const { reruns, deferred } = await sendQuestions(db, taskId, all)
      expect(reruns).toEqual([])
      expect(deferred.map(({ entryId }) => entryId).sort()).toEqual([...all].sort())
      for (const id of all)
        expect(await entryById(db, id)).toMatchObject({
          dispatchedAt: null,
          autoDispatchDeferredAt: expect.any(Number),
        })
    })

    /** 任务接着做，又停下来等人；它这时已经做完。 */
    const goesOnAndWaits = async (
      db: typeof harness.db,
      { taskId, runId }: { readonly taskId: string; readonly runId: string },
    ) => {
      const { taskExecutionIntents } = tablesOf(db)
      await db
        .update(taskExecutionIntents)
        .set({ state: 'completed', completedAt: Date.now() })
        .where(eq(taskExecutionIntents.taskId, taskId))
      await patchTaskFixture(db, { id: taskId }, { status: 'awaiting_human' })
      await patchNodeRunFixture(db, { id: runId }, { status: 'done', mergeState: 'merged' })
    }

    // 收下的那一条，人可能又从待下发里移出、再加进去，就不在自动下发的队里了。再按一次“全部下发”，问的还是同一条，
    // 从前答的是上一次的回执，一条也不发，再按多少次都一样（2026-12-31）。
    describe('收下之后，人把它移出待下发、又加进去，再发一次', () => {
      const heldBackAndMoved = async (
        db: typeof harness.db,
        options: { readonly key?: string },
      ) => {
        const seeded = await seedQuestion(db, { status: 'running', mergeState: 'isolating' })
        const again = () =>
          createQuestionDispatchCommand(db, o2Ports(db).taskLock, {
            taskExecutionParticipants,
            historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
          }).dispatch({
            actor: PERSON,
            actorRole: ASKING_PERSON.role,
            taskId: seeded.taskId,
            entryIds: [seeded.id],
            ...(options.key === undefined ? {} : { idempotencyKey: options.key }),
          })
        const first = await again()
        expect(first).toMatchObject({ reruns: [], deferred: [{ entryId: seeded.id }] })
        for (const isStaged of [false, true])
          await stageTaskQuestion(db, testExecutionPermits, seeded.id, isStaged, ASKING_PERSON)
        expect(await entryById(db, seeded.id)).toMatchObject({
          stagedAt: expect.any(Number),
          autoDispatchDeferredAt: null,
        })
        await goesOnAndWaits(db, seeded)
        return { ...seeded, first, again }
      }

      test('当场发给它', async () => {
        const db = harness.db
        const { id, again } = await heldBackAndMoved(db, {})
        const sent = await again()
        expect(sent).toMatchObject({
          receipt: { replayed: false },
          reruns: [{ targetNodeId: OTHER, entryIds: [id] }],
          deferred: [],
        })
        expect(await entryById(db, id)).toMatchObject({ dispatchedAt: expect.any(Number) })
        // 发过了，再问就是问它的结果。
        expect(await again()).toMatchObject({ receipt: { replayed: true }, reruns: sent.reruns })
      })

      test('请求带着自己的编号：是同一次请求，答的是那一次的回执', async () => {
        const db = harness.db
        const { id, first, again } = await heldBackAndMoved(db, { key: 'the-same-request' })
        expect(await again()).toEqual({
          ...first,
          receipt: { ...first.receipt, replayed: true },
        })
        expect(await entryById(db, id)).toMatchObject({ dispatchedAt: null })
      })
    })

    test('还排在队里、一时发不出去的时候再发一次：答的还是那一次的回执，不报错', async () => {
      const db = harness.db
      const seeded = await seedQuestion(db, { status: 'running', mergeState: 'isolating' })
      const first = await send(seeded)
      const again = await sendQuestions(db, seeded.taskId, [seeded.id], () => true)
      expect(again).toEqual({ ...first, receipt: { ...first.receipt, replayed: true } })
      // 移出去再加进来，它就不在队里了：照实说发不出去。
      for (const isStaged of [false, true])
        await stageTaskQuestion(db, testExecutionPermits, seeded.id, isStaged, ASKING_PERSON)
      expect(
        await rejectionOf(sendQuestions(db, seeded.taskId, [seeded.id], () => true)),
      ).toMatchObject({
        code: 'task-question-node-dispatch-in-flight',
        details: { nodeId: OTHER, isAtWork: true },
      })
    })

    // 没有什么可发的了：不另记一次空的下发。
    test('排着的已经自己发出去了，再发一次：答的是那一次的回执', async () => {
      const db = harness.db
      const seeded = await seedQuestion(db, { status: 'running', mergeState: 'isolating' })
      const first = await send(seeded)
      await goesOnAndWaits(db, seeded)
      await createTaskDagCollaborationOperations(
        db,
        taskExecutionParticipants,
      ).autoDispatchDeferredQuestions(seeded.taskId, new Set())
      expect(await entryById(db, seeded.id)).toMatchObject({
        dispatchedAt: expect.any(Number),
        dispatchedBy: '__system__',
      })
      expect(await sendQuestions(db, seeded.taskId, [seeded.id])).toEqual({
        ...first,
        receipt: { ...first.receipt, replayed: true },
      })
    })

    // 扣下两条，人把其中一条移出又放回：它已经不在队里，谁也不会替人发它。不能因为另一条还排着、或者已经自己发走了，
    // 就答“收下了”（2026-12-31 的一位检视人种错时看见，没有一条用例拦得住）。
    test('扣下的两条里有一条移出过又放回，同一批再发：还发不出去时照实说，发得出去时发给它', async () => {
      const db = harness.db
      const { taskId, id, runId } = await seedQuestion(db, {
        status: 'running',
        mergeState: 'isolating',
      })
      const other = await seedRun(db, taskId, DESIGNER, { status: 'running' })
      const moved = await seedManual(db, taskId, DESIGNER)
      const sendBoth = (isDriven?: () => boolean) =>
        sendQuestions(db, taskId, [id, moved], isDriven)
      expect((await sendBoth()).deferred).toHaveLength(2)
      for (const isStaged of [false, true])
        await stageTaskQuestion(db, testExecutionPermits, moved, isStaged, ASKING_PERSON)
      expect(await rejectionOf(sendBoth(() => true))).toMatchObject({
        code: 'task-question-node-dispatch-in-flight',
      })

      for (const run of [runId, other]) await goesOnAndWaits(db, { taskId, runId: run })
      await createTaskDagCollaborationOperations(
        db,
        taskExecutionParticipants,
      ).autoDispatchDeferredQuestions(taskId, new Set())
      expect(await entryById(db, id)).toMatchObject({ dispatchedAt: expect.any(Number) })
      expect(await entryById(db, moved)).toMatchObject({ dispatchedAt: null })
      expect(await sendBoth()).toMatchObject({
        receipt: { replayed: false },
        reruns: [{ targetNodeId: DESIGNER, entryIds: [moved] }],
      })
    })

    const seedGroup = async (db: typeof harness.db) => {
      const taskId = freshTaskId()
      await seedTask(db, taskId)
      const { snapshot, columns } = groupTask(
        groupConfig({ lead: 'lead', writer: 'writer' }, false),
      )
      await patchTaskFixture(
        db,
        { id: taskId },
        { workflowSnapshot: JSON.stringify(snapshot), ...columns },
      )
      return taskId
    }

    // 工作组里主持人和成员轮流做，谁的回合都不会被顶掉；也没有谁会替它再发一次。
    test('它是工作组的主持人，正在做：照旧当场给它一次运行', async () => {
      const db = harness.db
      const taskId = await seedGroup(db)
      const last = await seedRun(db, taskId, LEADER, { status: 'running' })
      await patchNodeRunFixture(db, { id: last }, { mergeState: 'isolating' })
      const id = await seedManual(db, taskId, LEADER)
      expect(await sendQuestions(db, taskId, [id], () => true)).toMatchObject({
        reruns: [{ targetNodeId: LEADER, entryIds: [id] }],
        deferred: [],
      })
    })

    // 正因为没有谁会替它再发一次：放进自动下发的队里，就永远发不出去了。
    test('它是工作组的主持人，还欠着之前那条问题的一次运行，同一批里还有给成员的回答：都不收，都留着', async () => {
      const db = harness.db
      const taskId = await seedGroup(db)
      const owed = await seedRun(db, taskId, LEADER, { status: 'pending' })
      await seedOwed(db, taskId, LEADER, owed)
      const forLeader = await seedManual(db, taskId, LEADER)
      const card = await seedRun(db, taskId, MEMBER, { status: 'done' })
      await patchNodeRunFixture(db, { id: card }, { shardKey: 'card' })
      const { roundId, origin } = await seedRound(db, taskId, 'self', [mkQ('q1')])
      await patchClarifyRoundFixture(db, { id: roundId }, { askingShardKey: 'card' })
      const forMember = await insertEntry(db, taskId, {
        originNodeRunId: origin,
        questionId: 'q1',
        roleKind: 'self',
        sourceKind: 'self',
        defaultTargetNodeId: MEMBER,
        stagedAt: Date.now(),
      })
      expect(await rejectionOf(sendQuestions(db, taskId, [forLeader, forMember]))).toMatchObject({
        code: 'task-question-node-dispatch-in-flight',
        details: { nodeId: LEADER, runId: owed },
      })
      for (const question of [forLeader, forMember])
        expect(await entryById(db, question)).toMatchObject({
          dispatchedAt: null,
          autoDispatchDeferredAt: null,
        })
      // 单发给成员的那一条，发得出去。
      expect(await sendQuestions(db, taskId, [forMember])).toMatchObject({
        reruns: [{ targetNodeId: MEMBER, entryIds: [forMember] }],
        deferred: [],
      })
    })

    test.each([
      ...[
        ['done', 'merged'],
        ['done', null],
      ],
      // 没有人在做，也不会自己了结：人要它再做一次，就再做一次。
      ...[
        ['done', 'conflict-human'],
        ['done', 'merge-failed'],
        ['failed', 'isolating'],
        ['interrupted', 'isolating'],
        ['canceled', 'isolating'],
      ],
    ] as const)('已经停下（%s，%s）：当场给它一次运行', async (status, mergeState) => {
      const seeded = await seedQuestion(harness.db, { status, mergeState })
      const { reruns } = await send(seeded)
      expect(reruns.map(({ targetNodeId }) => targetNodeId)).toEqual([OTHER])
    })

    test.each([
      ['第一次', {}],
      ['再一次', { isAnotherOne: true }],
    ] as const)('排着队、还没有开始（%s）：不另起一次，问题由它带着跑', async (_, which) => {
      const db = harness.db
      const seeded = await seedQuestion(db, { status: 'pending', mergeState: null, ...which })
      expect(await send(seeded)).toMatchObject({
        reruns: [],
        deferred: [],
        dispatchedEntryIds: [seeded.id],
      })
      expect(await entryById(db, seeded.id)).toMatchObject({
        dispatchedAt: expect.any(Number),
        triggerRunId: null,
      })
    })

    // 它开始时就把发给它的问题都读走了，晚到的这一条不在里面。
    test('排着队，可是在这条写下之前开始了：它没有带上，做完再给它一次', async () => {
      const db = harness.db
      const { taskId, runId, id } = await seedQuestion(db, { status: 'pending', mergeState: null })
      const dependencies = createQuestionDispatchDependencies({ db, taskExecutionParticipants })
      const transaction: typeof dependencies.store.transaction = async (body) => {
        await patchNodeRunFixture(db, { id: runId }, { status: 'running', mergeState: 'isolating' })
        return dependencies.store.transaction(body)
      }
      expect(
        await dispatchTaskQuestionsWithDecision(
          { ...dependencies, store: { ...dependencies.store, transaction } },
          taskId,
          [id],
          actor,
          {},
          o2Ports(db).taskLock,
          { historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions },
        ),
      ).toMatchObject({ reruns: [], deferred: [], dispatchedEntryIds: [id] })
      const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([OTHER]))).toBe(false)

      await patchNodeRunFixture(
        db,
        { id: runId },
        { status: 'done', mergeState: 'merged', finishedAt: Date.now() },
      )
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([OTHER]))).toBe(true)
    })

    test('提了问题、在等回答：它的改动留在自己的目录里，不算在合并，当场给它一次运行', async () => {
      const db = harness.db
      const seeded = await seedQuestion(db, { status: 'done', mergeState: 'isolating' })
      const { roundId } = await seedRound(db, seeded.taskId, 'self', [mkQ('q1')], {
        status: 'awaiting_human',
      })
      await patchClarifyRoundFixture(
        db,
        { id: roundId },
        { askingNodeId: OTHER, askingNodeRunId: seeded.runId },
      )
      const { reruns } = await send(seeded)
      expect(reruns.map(({ targetNodeId }) => targetNodeId)).toEqual([OTHER])
    })
  })

  // 一批里只有最前面的节点当场重跑，后面的等它跑完再跟着跑。同步之后它可能已经没有了，那就再没有谁带后面的去跑
  // （2026-12-31）。前面还有没有人要跑，由调度器看（`what-was-sent-is-heard-after-a-sync.test.ts`）；这里只管给谁补。
  describe('发出之后没有谁再带它跑的节点', () => {
    const SENT_AT = 2_000
    /** ASKER 这样跑过之后，有一条问题发给了它。 */
    const seedSent = async (
      db: typeof harness.db,
      runs: readonly {
        readonly status: 'done' | 'failed' | 'skipped'
        readonly finishedAt: number
      }[],
    ) => {
      const { nodeRuns, taskQuestions } = tablesOf(db)
      const taskId = freshTaskId()
      await seedTask(db, taskId)
      await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
      for (const { status, finishedAt } of runs)
        await patchNodeRunFixture(
          db,
          { id: await seedRun(db, taskId, ASKER, { status }) },
          { finishedAt },
        )
      const id = await insertEntry(db, taskId, {
        originNodeRunId: `manual-${taskId}`,
        questionId: 'own',
        roleKind: 'designer',
        defaultTargetNodeId: null,
        stagedAt: 1,
      })
      const change = async (over: Partial<typeof taskQuestions.$inferInsert>) => {
        await db.update(taskQuestions).set(over).where(eq(taskQuestions.id, id))
      }
      await change({
        sourceKind: 'manual',
        overrideTargetNodeId: ASKER,
        dispatchedAt: SENT_AT,
        dispatchedBy: 'u1',
      })
      return {
        taskId,
        id,
        change,
        ops: createTaskDagCollaborationOperations(db, taskExecutionParticipants),
        waiting: async () =>
          (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))).filter(
            (run) => run.status === 'pending',
          ),
      }
    }
    const DONE_BEFORE = { status: 'done', finishedAt: SENT_AT - 1 } as const

    test.each([
      ['它跑过一次', [DONE_BEFORE]],
      ['它先失败过，重试成功了', [{ status: 'failed', finishedAt: 1 }, DONE_BEFORE]],
      ['发出时它正在做，没有读到', [{ status: 'done', finishedAt: SENT_AT + 1 }]],
      ['它的分支上一次没有被选中', [{ status: 'skipped', finishedAt: SENT_AT - 1 }]],
    ] as const)('%s：补一次运行，谁在什么时候发的照旧', async (_, runs) => {
      const db = harness.db
      const { taskId, id, ops, waiting } = await seedSent(db, runs)
      expect(await ops.loadQuestionTargets(taskId)).toEqual({
        parked: new Set(),
        queued: new Set(),
        owed: new Set([ASKER]),
        untold: new Set([ASKER]),
      })
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([OTHER]))).toBe(false)
      expect(await waiting()).toEqual([])

      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([ASKER, OTHER]))).toBe(true)
      const [run, ...more] = await waiting()
      expect(more).toEqual([])
      expect(run).toMatchObject({ nodeId: ASKER, rerunCause: 'cross-clarify-answer' })
      // 这条记在那一次名下了：欠着的只剩做完它。
      expect(await entryById(db, id)).toMatchObject({
        dispatchedAt: SENT_AT,
        dispatchedBy: 'u1',
        triggerRunId: run!.id,
      })
      expect(await ops.loadQuestionTargets(taskId)).toEqual({
        parked: new Set(),
        queued: new Set(),
        owed: new Set([ASKER]),
        untold: new Set(),
      })
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([ASKER]))).toBe(false)
      expect(await waiting()).toHaveLength(1)
      // 做完了就不再补，哪怕它没有读到这一条（内容读不出来了之类）：从前它每做完一次就又补一次，没有尽头。
      await patchNodeRunFixture(db, { id: run!.id }, { status: 'done', finishedAt: SENT_AT + 2 })
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([ASKER]))).toBe(false)
      expect(await waiting()).toEqual([])
    })

    // 同步工作流时编号不变，节点可以换成别的种类。只有代理读得到发给它的话。
    test.each(['script', 'call-workflow', 'code-host-call'])('它现在是 %s：不补', async (kind) => {
      const db = harness.db
      const { taskId, ops, waiting } = await seedSent(db, [DONE_BEFORE])
      const definition = liveDef()
      const nodes = definition.nodes.map((node) => (node.id === ASKER ? { ...node, kind } : node))
      const workflowSnapshot = JSON.stringify({ ...definition, nodes })
      await patchTaskFixture(db, { id: taskId }, { workflowSnapshot })
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([ASKER]))).toBe(false)
      expect(await waiting()).toEqual([])
    })

    test.each([
      ['发出之后它的分支又没有被选中', [{ status: 'skipped', finishedAt: SENT_AT + 1 }]],
      ['它最后一次没有做完，自己会再跑', [DONE_BEFORE, { status: 'failed', finishedAt: 1 }]],
      ['它还没有跑过', []],
    ] as const)('%s：不补', async (_, runs) => {
      const { taskId, ops, waiting } = await seedSent(harness.db, runs)
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([ASKER]))).toBe(false)
      expect(await waiting()).toEqual([])
    })

    // 撤回一轮提问时，已经发出的那几条留在看板上；它们的回答谁也读不到了。
    test.each([
      ['answered', 'self', '补'],
      ['canceled', 'self', '不补'],
      ['answered', 'cross', '补'],
      ['abandoned', 'cross', '不补'],
    ] as const)(
      '发出的是一轮提问的回答，那一轮现在是 %s（%s）：%s',
      async (status, kind, outcome) => {
        const db = harness.db
        const isGiven = outcome === '补'
        const { taskId, change, ops, waiting } = await seedSent(db, [DONE_BEFORE])
        const { roundId, origin } = await seedRound(db, taskId, kind, [mkQ('own')])
        await change({ sourceKind: kind, originNodeRunId: origin })
        await patchClarifyRoundFixture(db, { id: roundId }, { status })
        expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([ASKER]))).toBe(isGiven)
        expect(await waiting()).toHaveLength(isGiven ? 1 : 0)
      },
    )

    test('人已经把这条关掉：不补', async () => {
      const { taskId, change, ops, waiting } = await seedSent(harness.db, [DONE_BEFORE])
      await change({ confirmation: 'confirmed' })
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([ASKER]))).toBe(false)
      expect(await waiting()).toEqual([])
    })

    test('任务已经结束：不补，也不报错', async () => {
      const { taskId, ops, waiting } = await seedSent(harness.db, [DONE_BEFORE])
      await patchTaskFixture(harness.db, { id: taskId }, { status: 'done' })
      expect(await ops.dispatchQuestionsLeftBehind(taskId, new Set([ASKER]))).toBe(false)
      expect(await waiting()).toEqual([])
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
    expect((await ops.loadQuestionTargets(taskId)).parked).toEqual(new Set([DESIGNER]))
    await dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [id], actor)
    expect((await ops.loadQuestionTargets(taskId)).parked).toEqual(new Set())
  })

  // 从前一律算作等人：排着的问题等的那个节点失败了，任务却说在等人，而人没有什么可做的（2026-12-31）。
  test('park 投影：排着队、会自己发出去的问题也让节点停着，只是不用人处理；同一个节点上还有一条要人发的，就要', async () => {
    const db = harness.db
    const taskId = freshTaskId()
    await seedTask(db, taskId)
    await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
    const cross = await seedRound(db, taskId, 'cross', [mkQ('dq1'), mkQ('dq2')])
    const add = (questionId: string) =>
      insertEntry(db, taskId, {
        originNodeRunId: cross.origin,
        questionId,
        roleKind: 'designer',
        defaultTargetNodeId: DESIGNER,
        stagedAt: Date.now(),
      })
    const { taskQuestions } = tablesOf(db)
    const change = (id: string, columns: { stagedAt?: null; autoDispatchDeferredAt?: number }) =>
      db.update(taskQuestions).set(columns).where(eq(taskQuestions.id, id))
    const ops = createTaskDagCollaborationOperations(db, taskExecutionParticipants)
    const held = async () => {
      const { parked, queued } = await ops.loadQuestionTargets(taskId)
      return { parked: [...parked], queued: [...queued] }
    }

    const first = await add('dq1')
    expect(await held()).toEqual({ parked: [DESIGNER], queued: [] })
    await change(first, { autoDispatchDeferredAt: 1 })
    expect(await held()).toEqual({ parked: [DESIGNER], queued: [DESIGNER] })
    const second = await add('dq2')
    expect(await held()).toEqual({ parked: [DESIGNER], queued: [] })
    await change(second, { autoDispatchDeferredAt: 1 })
    expect(await held()).toEqual({ parked: [DESIGNER], queued: [DESIGNER] })
    // 只有登记、不在待下发里的，没有谁替人发。
    await change(second, { stagedAt: null })
    expect(await held()).toEqual({ parked: [DESIGNER], queued: [] })
  })
})
