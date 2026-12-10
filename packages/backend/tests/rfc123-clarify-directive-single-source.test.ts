import { CROSS_CLARIFY_SOURCE, AGENT_MECHANICS_SOURCE } from './helpers/executionMechanismSources'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { withO2Closure } from './helpers/o2Closure'
// RFC-123 — 反问 directive 双向单一事实源（RFC-122 修订）.
//
// 用户报（2026-06-29）：「我已经在反问页面选择要求停止反问了，为什么任务节点上的
// 反问开关还是继续反问」。根因 = 答题 stop 写 clarify_sessions/cross_clarify_sessions
// 的 directive，但画布开关只读 task_node_clarify_directives（RFC-122 故意并行）。
// 用户追问「两者本是一套语义」+ 拍板「也把重启用纳入」。
//
// 本文件锁定：
//   A. stop 写（self + cross）：答 directive='stop' 把 (task, asking-node) directive
//      写成 'stop'（画布开关单一事实源）；'continue' 不写（D1，golden-lock）。
//   B. 重启用 B1（prompt 路径）：buildPromptContext 收到 directiveOverride='continue'
//      时，即便最新已答轮 directive='stop'，ctx.directive 也被覆盖为 'continue'、
//      answersBlock 渲染 KEEP CLARIFYING（非 STOP）→ resolveEffectiveClarifyChannel
//      重新放行 ask-back。无 override ⇒ 读 rowDirective（golden-lock）。
//   C. 重启用 B2（cross 节点短路）：RFC-132 T7 起 questioner 节点的 node 级 directive 是唯一
//      事实源；toggle='continue'（写序晚于 stop）→ resolveCrossNodeStopped=false →
//      dispatchCrossClarifyNode 不再 short-circuit；directive='stop' / 无行 ⇒ 仍 short-circuit。
//   D. 源码 wiring 守卫：scheduler directiveOverride 泛化 + 两处 questioner toggle 闸 +
//      两写点存在（catches a refactor that drops the single-source wiring）。
//
// 若任一变红 = 双向单一事实源契约漂移，先查再放。

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { and, eq } from 'drizzle-orm'
import type {
  ClarifyAnswer,
  ClarifyQuestion,
  WorkflowDefinition,
  WorkflowNode,
} from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { encodeLineageSlotPath } from '../src/modules/task-execution/domain/executionIntent'
import { describeEachProvider } from './helpers/eachProvider'
import {
  autoDispatchClarifyRound,
  createClarifyRound,
  dispatchCrossClarifyNode,
  resolveCrossNodeStopped,
} from './helpers/clarifyUseCases'
import {
  getNodeClarifyDirective,
  listNodeClarifyDirectives,
  setNodeClarifyDirective,
} from './helpers/clarifyDirectives'

function makeQ(id = 'q1'): ClarifyQuestion {
  return {
    id,
    title: 'Which database?',
    kind: 'single',
    recommended: false,
    options: [
      { label: 'Postgres', description: '', recommended: false, recommendationReason: '' },
      { label: 'MySQL', description: '', recommended: false, recommendationReason: '' },
    ],
  }
}

function makeAns(qid = 'q1'): ClarifyAnswer {
  return { questionId: qid, selectedOptionIndices: [0], selectedOptionLabels: [], customText: '' }
}

async function insertTask(db: PersistenceDb, def: WorkflowDefinition): Promise<string> {
  const taskId = `task_${Math.random().toString(36).slice(2, 8)}`
  const workflowId = `wf_${taskId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'rfc123',
    description: '',
    definition: JSON.stringify(def),
    version: 1,
    schemaVersion: 4,
  })
  await taskFixture(db, {
    // Historical checkpoints keep their real root mount after workspace removal.
    repos: [
      {
        repoIndex: 0,
        mountPath: '',
        repoPath: '/tmp/aw-rfc123/repo',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        worktreePath: '',
      },
    ],
    id: taskId,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    name: 'rfc123-fixture',
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/aw-rfc123/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return taskId
}

function selfDef(): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes: [
      { id: 'designer', kind: 'agent-single', agentName: 'designer' } as WorkflowNode,
      { id: 'clarify1', kind: 'clarify', title: 'Clarify' } as WorkflowNode,
    ],
    edges: [
      {
        id: 'e1',
        source: { nodeId: 'designer', portName: '__clarify__' },
        target: { nodeId: 'clarify1', portName: 'questions' },
      },
      {
        id: 'e2',
        source: { nodeId: 'clarify1', portName: 'answers' },
        target: { nodeId: 'designer', portName: '__clarify_response__' },
      },
    ],
    outputs: [],
  }
}

function crossDef(): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes: [
      { id: 'designer', kind: 'agent-single', agentName: 'designer' },
      { id: 'qA', kind: 'agent-single', agentName: 'questioner' },
      { id: 'cross1', kind: 'clarify-cross-agent' },
    ],
    edges: [
      {
        id: 'e_qA_cross1',
        source: { nodeId: 'qA', portName: '__clarify__' },
        target: { nodeId: 'cross1', portName: 'questions' },
      },
      {
        id: 'e_c1_d',
        source: { nodeId: 'cross1', portName: 'to_designer' },
        target: { nodeId: 'designer', portName: '__external_feedback__' },
      },
    ],
    outputs: [],
  }
}

async function seedSelfStopAnswered(
  db: PersistenceDb,
  taskId: string,
  opts: {
    directive: 'stop' | 'continue'
    answeredBy?: string
    iterationIndex?: number
    srcId?: string
    now?: () => number
  },
): Promise<void> {
  const srcId = opts.srcId ?? 'nr_src'
  await nodeRunFixture(db, {
    id: srcId,
    taskId,
    nodeId: 'designer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
  })
  const { intermediaryNodeRunId: clarifyNodeRunId } = await createClarifyRound(
    withO2Closure({
      kind: 'self',
      db,
      taskId,
      askingNodeId: 'designer',
      askingNodeRunId: srcId,
      askingShardKey: null,
      intermediaryNodeId: 'clarify1',
      iteration: opts.iterationIndex ?? 0,
      questions: [makeQ()],
    }),
  )
  await autoDispatchClarifyRound({
    taskExecutionParticipants,
    db,
    memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
    originNodeRunId: clarifyNodeRunId,
    answers: [makeAns()],
    directive: opts.directive,
    actor: { userId: opts.answeredBy ?? 'u1', role: 'owner' },
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  })
}

async function seedCrossStopAnswered(
  db: PersistenceDb,
  taskId: string,
  directive: 'stop' | 'continue',
): Promise<void> {
  // designer run needed for the 'continue' path's designer rerun (the auto-dispatch inherits it).
  await nodeRunFixture(db, {
    id: 'nr_designer',
    taskId,
    nodeId: 'designer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    checkpoints: [{ mountPath: '', preSnapshot: 'snap-rfc123' }],
  })
  await nodeRunFixture(db, {
    id: 'nr_qA',
    taskId,
    nodeId: 'qA',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
  })
  const { intermediaryNodeRunId: crossClarifyNodeRunId } = await createClarifyRound(
    withO2Closure({
      kind: 'cross',
      db,
      taskId,
      intermediaryNodeId: 'cross1',
      askingNodeId: 'qA',
      askingNodeRunId: 'nr_qA',
      targetConsumerNodeId: 'designer',
      loopIter: 0,
      questions: [makeQ()],
    }),
  )
  await autoDispatchClarifyRound({
    taskExecutionParticipants,
    db,
    memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
    originNodeRunId: crossClarifyNodeRunId,
    answers: [makeAns()],
    directive,
    actor: { userId: 'u1', role: 'owner' },
  })
}

describeEachProvider(
  'RFC-359 rfc123-clarify-directive-single-source database behavior',
  (harness) => {
    // ---------------------------------------------------------------------------
    // A. stop 写（self + cross）— 答 stop 回写画布开关单一事实源
    // ---------------------------------------------------------------------------
    describe('RFC-123 A: 答 stop 回写 task_node_clarify_directives', () => {
      test('self-clarify 答 stop → asking 节点 directive=stop（setBy=answeredBy）', async () => {
        const db = harness.db
        const taskId = await insertTask(db, selfDef())
        await seedSelfStopAnswered(db, taskId, { directive: 'stop', answeredBy: 'user_x' })

        expect(await getNodeClarifyDirective(db, taskId, 'designer')).toBe('stop')
        const { taskNodeClarifyDirectives } = tablesOf(db)
        const row = (
          await db
            .select()
            .from(taskNodeClarifyDirectives)
            .where(
              and(
                eq(taskNodeClarifyDirectives.taskId, taskId),
                eq(taskNodeClarifyDirectives.nodeId, 'designer'),
              ),
            )
        )[0]
        expect(row?.setBy).toBe('user_x')
      })

      test('self-clarify 答 continue → 不写该表（golden-lock）', async () => {
        const db = harness.db
        const taskId = await insertTask(db, selfDef())
        await seedSelfStopAnswered(db, taskId, { directive: 'continue' })

        expect(await getNodeClarifyDirective(db, taskId, 'designer')).toBeUndefined()
      })

      test('cross-clarify 答 stop → questioner 节点 directive=stop', async () => {
        const db = harness.db
        const taskId = await insertTask(db, crossDef())
        await seedCrossStopAnswered(db, taskId, 'stop')

        expect(await getNodeClarifyDirective(db, taskId, 'qA')).toBe('stop')
      })

      test('cross-clarify 答 continue → questioner 节点不写该表（golden-lock）', async () => {
        const db = harness.db
        const taskId = await insertTask(db, crossDef())
        await seedCrossStopAnswered(db, taskId, 'continue')

        expect(await getNodeClarifyDirective(db, taskId, 'qA')).toBeUndefined()
      })

      test('幂等：手点 continue 后答 stop → 行终值 stop', async () => {
        const db = harness.db
        const taskId = await insertTask(db, selfDef())
        await setNodeClarifyDirective(db, taskId, 'designer', 'continue', 'manual')
        await seedSelfStopAnswered(db, taskId, { directive: 'stop' })

        expect(await getNodeClarifyDirective(db, taskId, 'designer')).toBe('stop')
      })
    })

    // ---------------------------------------------------------------------------
    // B. 重启用 B1（prompt 路径）— directiveOverride='continue' 覆盖 stale stop
    // ---------------------------------------------------------------------------

    // ---------------------------------------------------------------------------
    // C. 重启用 B2（cross 节点短路）— questioner node 级 directive last-write-wins（RFC-132 T7）
    // ---------------------------------------------------------------------------
    describe('RFC-123 C: questioner node 级 directive 决定 cross 节点短路（RFC-132 T7 last-write-wins）', () => {
      async function seedRejectedCross(db: PersistenceDb, taskId: string): Promise<void> {
        await seedCrossStopAnswered(db, taskId, 'stop')
        // sanity: the questioner node's node-level directive is 'stop'.
        expect(await resolveCrossNodeStopped(db, taskExecutionParticipants, taskId, 'qA')).toBe(
          true,
        )
      }

      async function dispatchFresh(db: PersistenceDb, taskId: string) {
        const freshId = `nr_cross1_${Math.random().toString(36).slice(2, 6)}`
        await nodeRunFixture(db, {
          id: freshId,
          taskId,
          nodeId: 'cross1',
          status: 'pending',
          retryIndex: 0,
          iteration: 0,
        })
        const { nodeRuns } = tablesOf(db)
        const ret = await dispatchCrossClarifyNode({
          taskExecutionParticipants,
          db,
          taskId,
          crossClarifyNodeId: 'cross1',
          nodeRunId: freshId,
          definition: crossDef(),
        })
        const finalRun = (await db.select().from(nodeRuns).where(eq(nodeRuns.id, freshId)))[0]
        return { ret, finalStatus: finalRun?.status }
      }

      test('答 stop 写了 toggle=stop → short-circuit-stop', async () => {
        // seedCrossStopAnswered(stop) 走 submit，按 RFC-123 改动 A 顺带写 questioner toggle=stop。
        const db = harness.db
        const taskId = await insertTask(db, crossDef())
        await seedRejectedCross(db, taskId)

        const { ret, finalStatus } = await dispatchFresh(db, taskId)
        expect(ret.kind).toBe('short-circuit-stop')
        expect(finalStatus).toBe('done')
      })

      test('questioner toggle=continue → 不再 short-circuit（awaiting；node_run 留 pending）', async () => {
        const db = harness.db
        const taskId = await insertTask(db, crossDef())
        await seedRejectedCross(db, taskId)
        // 用户手点画布开关把 questioner 翻回 continue（重启用）。
        await setNodeClarifyDirective(db, taskId, 'qA', 'continue', 'user_x')

        const { ret, finalStatus } = await dispatchFresh(db, taskId)
        expect(ret.kind).not.toBe('short-circuit-stop')
        expect(finalStatus).toBe('pending')
      })

      test('questioner toggle=stop → 仍 short-circuit（不影响 stop 方向）', async () => {
        const db = harness.db
        const taskId = await insertTask(db, crossDef())
        await seedRejectedCross(db, taskId)
        await setNodeClarifyDirective(db, taskId, 'qA', 'stop', 'user_x')

        const { ret } = await dispatchFresh(db, taskId)
        expect(ret.kind).toBe('short-circuit-stop')
      })
    })

    // ---------------------------------------------------------------------------
    // E. recency 闸 — stale 'continue' toggle 不得重启用更晚的 stop（Codex impl-gate P2）
    // ---------------------------------------------------------------------------

    // ---------------------------------------------------------------------------
    // RFC-207 — per-asker stop. A workgroup runs every member assignment on ONE host
    // node id, so a node-level directive would silence every worker at once; and a
    // node-level "continue" has to be able to undo a per-asker stop, or stopping
    // becomes a one-way door with no UI to reverse it.
    // ---------------------------------------------------------------------------

    describe('RFC-207 — 逐提问方的停止反问', () => {
      let db2: PersistenceDb
      let T: string

      beforeEach(async () => {
        db2 = harness.db
        T = await insertTask(db2, { $schema_version: 4, inputs: [], nodes: [], edges: [] })
      })

      test('停一个提问方不影响另一个；节点级行作为回落', async () => {
        await setNodeClarifyDirective(db2, T, '__wg_member__', 'stop', 'u1', 'asg:A')
        expect(await getNodeClarifyDirective(db2, T, '__wg_member__', 'asg:A')).toBe('stop')
        expect(await getNodeClarifyDirective(db2, T, '__wg_member__', 'asg:B')).toBeUndefined()

        // A node-level row applies to askers with no row of their own.
        await setNodeClarifyDirective(db2, T, '__wg_member__', 'stop', 'u1', null)
        expect(await getNodeClarifyDirective(db2, T, '__wg_member__', 'asg:B')).toBe('stop')
      })

      test('节点级 continue 清掉该节点全部分片行（否则停了就恢复不了）', async () => {
        await setNodeClarifyDirective(db2, T, '__wg_member__', 'stop', 'u1', 'asg:A')
        await setNodeClarifyDirective(db2, T, '__wg_member__', 'stop', 'u1', 'mem:m1')
        await setNodeClarifyDirective(db2, T, '__wg_member__', 'continue', 'u1', null)
        expect(await getNodeClarifyDirective(db2, T, '__wg_member__', 'asg:A')).toBe('continue')
        expect(await getNodeClarifyDirective(db2, T, '__wg_member__', 'mem:m1')).toBe('continue')
      })

      test('画布视图只看节点级行——分片停止不该染色整个节点', async () => {
        await setNodeClarifyDirective(db2, T, 'n1', 'stop', 'u1', 'shard-9')
        expect(await listNodeClarifyDirectives(db2, T)).toEqual({})
        await setNodeClarifyDirective(db2, T, 'n1', 'stop', 'u1', null)
        expect(await listNodeClarifyDirectives(db2, T)).toEqual({ n1: 'stop' })
      })
    })
  },
)

// ---------------------------------------------------------------------------
// D. 源码 wiring 守卫 — 锁定单一事实源接线，防 refactor 漂移
// ---------------------------------------------------------------------------
describe('RFC-123 D: 源码 wiring 守卫', () => {
  const nodeMechanicsSrc = AGENT_MECHANICS_SOURCE
  // RFC-683: the seal's transaction body is application's; the directive write is its session's member.
  const sealSrc = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'collaboration',
      'application',
      'clarify',
      'sealRound.ts',
    ),
    'utf8',
  )
  const sealStoreSrc = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'collaboration',
      'infrastructure',
      'clarify',
      'sealStore.ts',
    ),
    'utf8',
  )
  // RFC-217 T9: crossClarify.ts merged into the unified clarify service. RFC-684: the oracle moved to collaboration's
  // application (`clarify/crossClarifyShortCircuit.ts`), its directive read to the round store's read port.
  const crossSrc = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'collaboration',
      'application',
      'clarify',
      'crossClarifyShortCircuit.ts',
    ),
    'utf8',
  )
  const roundStoreSrc = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'collaboration',
      'infrastructure',
      'clarify',
      'roundStore.ts',
    ),
    'utf8',
  )

  test('node mechanics：directive 收敛为 per-node clarify 状态（nodeDirective 喂 oracle，非 per-round override）', () => {
    const norm = (s: string) => s.replace(/\s+/g, ' ')
    // RFC-132 (PR-C §7): 站定 directive = per-node clarify 状态。node mechanics 读 nodeDirective 并喂进
    // resolveEffectiveClarifyChannel；'continue' toggle 因 nodeStopOverride 翻 false 而重开通道。
    // per-round 注入器 override plumbing（directiveOverride/directiveOverrideAt/applyLatestDirective）
    // 随平铺注入器一起删除。
    expect(nodeMechanicsSrc).toContain('const nodeDirective = nodeDirectiveRow')
    expect(norm(nodeMechanicsSrc)).toContain('contextDirective: nodeDirective')
    expect(nodeMechanicsSrc).not.toContain('directiveOverride')
    expect(nodeMechanicsSrc).not.toContain('applyLatestDirective')
  })

  test('node mechanics + Collaboration port：cross 短路读取 questioner node 级 directive 单一事实源', () => {
    const norm = (s: string) => s.replace(/\s+/g, ' ')
    // RFC-132 T7: node mechanics 传 questioner 节点（reenableQuestionerNodeId），非 cross node.id；
    // resolveCrossNodeStopped 收敛为只读 questioner 节点的 node 级 directive（node last-write-wins
    // 天然等价 RFC-123 recency gate）。旧 recency 闸（latestPersistentStopAt + stopAt 比较）已删。
    // RFC-482 改锚：引擎直接读 task-execution 自己的指令表（持久化包的 clarifyDirectives），
    // collaboration 的判定经装配期绑定取指令持久化；读的仍是 questioner 节点的 node 级 directive。
    expect(norm(CROSS_CLARIFY_SOURCE)).toContain(
      "(await ports.clarifyDirectives.get(taskId, reenableQuestionerNodeId)) === 'stop'",
    )
    expect(crossSrc).toContain('export async function resolveCrossNodeStopped')
    expect(crossSrc).toContain('await reads.questionerDirective(taskId, questionerNodeId)')
    expect(norm(roundStoreSrc)).toContain(
      '.createTaskClarifyDirectivePersistence(db) .getRow(taskId, questionerNodeId)',
    )
    expect(crossSrc).toContain("return row?.directive === 'stop'")
    expect(crossSrc).not.toContain('latestPersistentStopAt')
    expect(crossSrc).not.toContain('function hasPersistentStop')
  })

  test('clarifySeal：答 stop 的唯一写点在 seal tx 内原子闭合', () => {
    // RFC-132 ②b: legacy submit* 两写点随 immediate-mint 删除,统一 seal 原语
    // (sealRoundQuestions) 是唯一「答 stop → 节点 directive」写点(self 的 asking = 自身、
    // cross 的 asking = questioner——同一字段覆盖两 kind)。RFC-341 将它收进同一个 seal
    // dbTxSync，避免 answer 已提交但 stop directive 丢失。prettier 可能换行,归一化匹配。
    const norm = (s: string) => s.replace(/\s+/g, ' ')
    // RFC-683 改锚：事务体在 application（`sealRound.ts`），写点是会话的 `setDirective` 成员，成员体在
    // `sealStore.ts` 里用同一个事务句柄构造 task-execution 的指令持久化再 setInTx；仍在 seal 事务内、
    // afterCommit 之前，且只有一处。
    const txAt = sealSrc.indexOf('const committed = await store.transaction(async (session) => {')
    const directiveAt = sealSrc.indexOf('await session.setDirective(', txAt)
    const afterCommitAt = sealSrc.indexOf('await args.afterCommit?.()', directiveAt)

    expect(txAt).toBeGreaterThan(-1)
    expect(directiveAt).toBeGreaterThan(txAt)
    expect(afterCommitAt).toBeGreaterThan(directiveAt)
    expect(sealSrc.match(/\.setDirective\(/g)).toHaveLength(1)
    expect(sealStoreSrc.match(/\.createTaskClarifyDirectivePersistence\(/g)).toHaveLength(1)
    expect(sealStoreSrc.match(/\.setInTx\(/g)).toHaveLength(1)
    expect(norm(sealStoreSrc)).toContain(
      '.createTaskClarifyDirectivePersistence(tx) .setInTx(taskId, nodeId, directive, setBy, shardKey, now)',
    )
    expect(norm(sealSrc)).toContain(
      // RFC-207 — the call gained a 6th arg: WHICH asker to stop. Without it a
      // workgroup stop would silence every member sharing the host node.
      "await session.setDirective( round.taskId, round.askingNodeId, 'stop', args.sealedBy ?? 'local', wgClarifyAskerKeyForRound(round.askingNodeId, round.askingShardKey ?? null), ts, )",
    )
    for (const source of [sealSrc, sealStoreSrc]) {
      expect(source).not.toContain('setNodeClarifyDirectiveTx')
      expect(source).not.toContain('await setNodeClarifyDirective(')
    }
  })
})
