import { withTargetMintIdentity } from './helpers/rfc395Mint'
import { withO2Closure } from './helpers/o2Closure'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-182 T1 —— 房间执行体验后端锁（runHistory 派生锁在
// rfc179-member-current-run.test.ts 的 RFC-182 describe；引擎 mint→pending 帧
// 锁在 rfc164-workgroup-engine.test.ts）。本文件锁：
//   - 外部 mint 点（问题派发，RFC-689 起在 application/questions/questionDispatch.ts）对 wg 宿主节点的 pending 帧（设计门
//     P2：clarify-answer 续跑经 adoptedRunId 进引擎、引擎侧不再发帧，而
//     clarify.answered 不失效房间 key——不在外部 mint 发帧，续跑开跑前对房间
//     不可见）。源级锁：广播块存在 + 引擎 broadcastPendingMint 恒「一 mint 一帧」
//     （1 定义 + 3 调用，全部位于真 mint 分支内）。
//   - taskNodeRunsProjection 响应 mapper 带出 rerunCause（P1-3 勘误缝位：routes 是薄
//     委托、无 select 可加——wire 缝在 services/task.ts 的手写 mapper）。

import { taskFixture, workflowFixture } from './helpers/model'
import { taskNodeRunsProjection } from '@/modules/task-execution/application/taskRoutes/taskRouteQueries'
import { taskRouteReadsFor } from './helpers/taskRouteReads'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import { mintNodeRun } from '../src/modules/task-execution/infrastructure/legacyNodeRunMint'

import { describeEachProvider } from './helpers/eachProvider'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
const SRC = (p: string): string => readFileSync(resolve(import.meta.dir, '..', 'src', p), 'utf8')

describe('RFC-182 — pending 帧源级锁', () => {
  test('问题派发：wg 宿主 pending 投影随提交事件在 commit 后发布', () => {
    // RFC-689: the question dispatch moved to collaboration's application layer; it publishes through its after-commit
    // dependency (the store forwards `publishCommittedEventsAfterCommit` with the root handle).
    const src = SRC('modules/collaboration/application/questions/questionDispatch.ts')
    const block = src.slice(src.indexOf('if (!committed) return EMPTY_RESULT'))
    expect(src).toContain('const pendingProjectionNodeChanges = mintPlans')
    expect(src).toContain('plan.input.nodeId === WG_LEADER_NODE_ID')
    expect(src).toContain('plan.input.nodeId === WG_MEMBER_NODE_ID')
    expect(src).toContain("status: 'pending' as const")
    expect(src).toContain('nodeChanges: pendingProjectionNodeChanges')
    expect(block).toContain('dependencies.publishAfterCommit(committedEventRefs)')
    expect(
      SRC('modules/collaboration/infrastructure/questions/questionDispatchStore.ts'),
    ).toContain('return publishCommittedEventsAfterCommit(db, eventRefs)')
  })

  test('pending 帧：真 mint 恒 1 处广播，adopted 不重发', () => {
    // RFC-217 T3：四个 driver 的真 mint 收编进同一段回合骨架——广播点随之唯一。
    // RFC-359 W4-D19c：骨架合一进中立驱动，广播收成宿主的可选能力（host.broadcastNodeStatus），
    // 由两个 bootstrap 接同一条生产广播。锚点随之移到驱动里的那一处**新铸**分支：
    // 采纳既有 run 的分支不经过它，所以 adopted 不会重发一帧 pending。
    const driver = SRC('modules/task-execution/engine/task/workgroup/workgroupTurns.ts')
    expect(
      driver.split("broadcastNodeStatus?.(run.runId, spec.nodeId, 'pending')").length - 1,
    ).toBe(1)
    // 它必须待在新铸分支里：紧跟着 mint 的登记回调，而不是循环体开头。
    expect(driver).toMatch(
      /spec\.registerMint\?\.\(run\.runId\)\s*\n\s*spec\.host\.broadcastNodeStatus\?\./,
    )
  })
})

describeEachProvider('RFC-182 P1-3 — taskNodeRunsProjection 响应带 rerunCause', (harness) => {
  test('mapper 透出 mint cause（wg 历轮标签的 wire 依据）', async () => {
    const db = harness.db
    const taskId = ulid()
    const wfId = ulid()
    await workflowFixture(db, { id: wfId, name: `wf-${wfId}`, definition: '{}' })
    await taskFixture(db, {
      id: taskId,
      name: 'rfc182-wire',
      workflowId: wfId,
      workflowSnapshot: '{}',
      repoPath: '/tmp/never-read',
      worktreePath: '/tmp/never-read-wt',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
      // The original SQLite trigger stored this exact root lineage JSON.
      executionLineageId: taskId,
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
      ]),
    })
    const runId = await mintNodeRun(
      db,
      withTargetMintIdentity({
        role: 'synthetic',
        syntheticKind: 'workgroup-host',
        taskId,
        nodeId: '__wg_member__',
        status: 'pending',
        cause: 'wg-message-turn',
        overrides: {
          identity: {
            shardKey: 'msg:m-x:0',
          },
        },
      }),
    )
    const { runs } = await taskNodeRunsProjection(
      withO2Closure({
        nodeRunPrompts: composeNodeRunPromptOperations(
          createFileNodeRunPromptContent(Paths.runsDir),
        ),
        db,
        createWorkflowExecutionQueries,
        reads: taskRouteReadsFor(db, { createWorkflowExecutionQueries }),
      }),
      taskId,
    )
    const run = runs.find((r) => r.id === runId)
    expect(run?.rerunCause).toBe('wg-message-turn')
  })
})
