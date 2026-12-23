import { eq } from 'drizzle-orm'
// 2026-07-21 工作组实战夜的两条根治回归锁（配套 fc 预算豁免 67fa7cdc）。
//
// ① fc 只读成员盲派（实测：任务 01KY25DM…10B1 三次 ROLE MISROUTE）：
//    平台代领把落盘写活整批派给只读 agent（edit/write 双 deny），成员只能整批
//    报「NOT executable」→ 整批 attempt_count +1 → 反复错派烧穿 → failed。
//    修法：deriveWakeSet 的 1fc-b 新认领跳过只读成员（WakeInput.readonlyMemberIds，
//    引擎每 pass 从 agents.permission 推导）。边界（本文件逐条锁）：
//    - fc_initial（首轮拆解）与 message_turn 不过滤——只读角色的正当参与面；
//    - 恢复批（1fc-a dispatched 集结）不过滤——已派是既成事实，过滤=永久孤儿卡；
//    - roster 全只读 ⇒ 回退不过滤（宁可旧行为错派，绝不制造 fc-deadlock）；
//    - 回退判定看 roster 而非当下 idle 集：可写成员只是暂时忙 ⇒ 不回退、卡留
//      open 等人（2026-07-22 任务 01KY4VWED21MH6VAE5MSQGENNV 回归——按 idle 集
//      回退把写活反复盲派给唯一空闲的只读 auditor，4 卡各烧 3 次 attempt 预算、
//      刷 14 条 "reported failed by" 系统消息后硬失败）；
//    - 字段缺省 ⇒ 旧行为逐字不变。
//
// ② awaiting_human 成因链（用户实报困惑：wrap-up 停机被「等待回答」文案误导）：
//    引擎在返回 awaiting_human 前把 outcome.reason 写进 workgroup_task_state.
//    pause_reason（RFC-217 T2 出 JSON 槽，setPauseReason 单列写）；房间查询
//    （`createWorkgroupTaskRoomQueries().room`）输出它——读方门槛：仅任务当前停在
//    awaiting_human 时非 null，陈值永不外泄（列因此无需清理）。

import { taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { ulid } from 'ulid'
import {
  decodeTaskWorkgroupConfig,
  type TaskStatus,
  type WorkgroupAssignment,
  type WorkgroupRuntimeConfig,
} from '@agent-workflow/shared'
import { describeEachProvider } from './helpers/eachProvider'
// RFC-359 W4-D19c-tail：判据改指两个 provider 真正在跑的那份（中立驱动）；
// 夹具经 `wakeSnapshotOf` 翻成它要的 (snapshot, inflight)，断言原样保留。
import {
  deriveWakeSet,
  type WakeItem,
} from '@/modules/task-execution/engine/task/workgroup/workgroupTurns'
import { wakeSnapshotOf, type LegacyWakeInput as WakeInput } from './helpers/workgroupWake'
// RFC-359 W4-D19c-tail：「只读成员」判据（edit 与 write 均显式 deny）合一后住在中立的
// 回合持久化里，由它算出 `memberAgents[].readonly` 交给驱动。
import { readonlyPermission as isReadonlyAgentPermission } from '@/modules/task-execution/infrastructure/workgroupTurnsPersistence'
import type {
  WorkgroupOperationContext,
  WorkgroupTaskRoomSession,
  WorkgroupTaskRoomTaskParticipantInTx,
} from '@/modules/task-execution/application/ports/workgroupTaskRoom'
import { createWorkgroupTaskRoomQueries } from '@/modules/task-execution/application/workgroup/taskRoomQueries'
import { loadWorkgroupTaskState, setPauseReason } from './helpers/legacyWorkgroupState'
/** 旧夹具形状 → 中立驱动的两参调用（RFC-359 W4-D19c-tail）。 */
async function deriveWake(input: WakeInput) {
  const { snapshot, inflight } = await wakeSnapshotOf(input)
  return deriveWakeSet(snapshot, inflight)
}

// ---------------------------------------------------------------------------
// fixtures（形状照抄 rfc215-fc-dual-track.test.ts）
// ---------------------------------------------------------------------------

function fcCfg(overrides: Partial<WorkgroupRuntimeConfig> = {}): WorkgroupRuntimeConfig {
  return {
    workgroupId: 'wg1',
    workgroupName: 'squad',
    mode: 'free_collab',
    leaderMemberId: null,
    switches: { shareOutputs: true, directMessages: true, blackboard: true },
    maxRounds: 40,
    completionGate: false,
    instructions: 'x',
    goal: 'g',
    members: [
      {
        id: 'm-a',
        memberType: 'agent',
        agentName: 'a',
        userId: null,
        displayName: 'A',
        roleDesc: '',
      },
      {
        id: 'm-b',
        memberType: 'agent',
        agentName: 'b',
        userId: null,
        displayName: 'B',
        roleDesc: '',
      },
      {
        id: 'm-c',
        memberType: 'agent',
        agentName: 'c',
        userId: null,
        displayName: 'C',
        roleDesc: '',
      },
    ],
    ...overrides,
  }
}

let seq = 0
function asg(overrides: Partial<WorkgroupAssignment> = {}): WorkgroupAssignment {
  seq += 1
  return {
    id: `A${String(seq).padStart(6, '0')}`,
    taskId: 't1',
    round: 0,
    source: 'self_claim',
    createdByRunId: null,
    createdByUserId: null,
    assigneeMemberId: null,
    title: `task ${seq}`,
    briefMd: 'x',
    status: 'open',
    nodeRunId: null,
    resultMessageId: null,
    dedupKey: null,
    attemptCount: 0,
    createdAt: seq,
    updatedAt: seq,
    ...overrides,
  } as WorkgroupAssignment
}

function input(overrides: Partial<WakeInput> = {}): WakeInput {
  return {
    config: fcCfg(),
    assignments: [],
    messages: [],
    cursors: new Map(),
    inFlight: {
      leaderRunning: false,
      runningAssignmentIds: new Set(),
      messageTurnMemberIds: new Set(),
      taskTurnMemberIds: new Set(),
    },
    budgetUsed: 5,
    gate: { declaredDone: false, awaitingConfirmation: false, rejected: false },
    ...overrides,
  }
}

const claims = (items: readonly WakeItem[]) =>
  items.filter((i): i is Extract<WakeItem, { kind: 'fc-claim' }> => i.kind === 'fc-claim')

// ---------------------------------------------------------------------------
// ① isReadonlyAgentPermission —— 保守判定矩阵
// ---------------------------------------------------------------------------

describe('isReadonlyAgentPermission — 只有显式 edit+write 双 deny 才算只读', () => {
  test('本仓只读代理的既有形状 ⇒ true', () => {
    // task-completion-checker / code-auditor / refactor-analyst 的实际形状
    expect(
      isReadonlyAgentPermission({
        read: 'allow',
        edit: 'deny',
        write: 'deny',
        bash: { '*': 'deny', 'ls *': 'allow' },
        glob: 'allow',
        grep: 'allow',
      }),
    ).toBe(true)
  })

  test('缺省 / 单边 deny / ask / 对象形 / 非对象 ⇒ 一律可写（false）', () => {
    expect(isReadonlyAgentPermission({})).toBe(false)
    expect(isReadonlyAgentPermission({ edit: 'deny' })).toBe(false) // write 缺省
    expect(isReadonlyAgentPermission({ edit: 'deny', write: 'ask' })).toBe(false)
    expect(isReadonlyAgentPermission({ edit: { '*': 'deny' }, write: 'deny' })).toBe(false) // 对象形不展开
    expect(isReadonlyAgentPermission(null)).toBe(false)
    expect(isReadonlyAgentPermission(undefined)).toBe(false)
    expect(isReadonlyAgentPermission('deny')).toBe(false)
    expect(isReadonlyAgentPermission([])).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// ① deriveWakeSet —— 新认领跳过只读成员的四条边界
// ---------------------------------------------------------------------------

describe('fc 新认领跳过只读成员（2026-07-21 ROLE-MISROUTE 回归）', () => {
  test('只读成员不参与新认领：open 卡全部配给可写成员', async () => {
    const cards = [asg(), asg(), asg(), asg()]
    const w = await deriveWake(input({ assignments: cards, readonlyMemberIds: new Set(['m-a']) }))
    const got = claims(w.items)
    expect(got.length).toBeGreaterThan(0)
    expect(got.every((c) => c.memberId !== 'm-a')).toBe(true)
    // 4 张卡全部被 m-b / m-c 认领走，没有卡因过滤而滞留
    expect(got.flatMap((c) => c.assignmentIds).length).toBe(4)
  })

  test('全员只读 ⇒ 回退不过滤（绝不 fc-deadlock）——行为与缺省逐字一致', async () => {
    const cards = [asg(), asg()]
    const all = new Set(['m-a', 'm-b', 'm-c'])
    const filtered = await deriveWake(input({ assignments: cards, readonlyMemberIds: all }))
    const baseline = await deriveWake(input({ assignments: cards }))
    expect(claims(filtered.items)).toEqual(claims(baseline.items))
    expect(claims(filtered.items).length).toBeGreaterThan(0)
  })

  test('可写成员只是忙 ⇒ 不回退：open 卡滞留，零盲派（…QGENNV 盲派循环回归）', async () => {
    // 2026-07-22 实测形态：coder/tester（可写）整程在批里，wake 时唯一空闲的
    // 是只读成员——旧实现按「idle 集过滤后为空」回退不过滤，写活被反复盲派。
    const cards = [asg(), asg(), asg()]
    const w = await deriveWake(
      input({
        assignments: cards,
        readonlyMemberIds: new Set(['m-a']),
        inFlight: {
          leaderRunning: false,
          runningAssignmentIds: new Set(),
          messageTurnMemberIds: new Set(),
          taskTurnMemberIds: new Set(['m-b', 'm-c']), // 可写成员批在途
        },
      }),
    )
    expect(claims(w.items)).toEqual([])
  })

  test('roster 全只读 + 部分忙 ⇒ 仍回退给空闲只读成员（deadlock 防线不受 roster 判定影响）', async () => {
    const cards = [asg(), asg()]
    const w = await deriveWake(
      input({
        assignments: cards,
        readonlyMemberIds: new Set(['m-a', 'm-b', 'm-c']),
        inFlight: {
          leaderRunning: false,
          runningAssignmentIds: new Set(),
          messageTurnMemberIds: new Set(),
          taskTurnMemberIds: new Set(['m-b', 'm-c']),
        },
      }),
    )
    const got = claims(w.items)
    expect(got.length).toBe(1)
    expect(got[0]?.memberId).toBe('m-a')
    expect(got[0]?.assignmentIds.length).toBe(2)
  })

  test('恢复批（dispatched 集结）不过滤：只读 assignee 的既派卡照常恢复', async () => {
    const card = asg({ status: 'dispatched', assigneeMemberId: 'm-a' })
    const w = await deriveWake(input({ assignments: [card], readonlyMemberIds: new Set(['m-a']) }))
    const got = claims(w.items)
    expect(got.length).toBe(1)
    expect(got[0]?.memberId).toBe('m-a')
    expect(got[0]?.assignmentIds).toEqual([card.id])
  })

  test('fc_initial 首轮拆解不过滤：只读成员照常参与', async () => {
    const w = await deriveWake(
      input({ budgetUsed: 0, readonlyMemberIds: new Set(['m-a', 'm-b', 'm-c']) }),
    )
    const inits = w.items.filter((i) => i.kind === 'fc-initial')
    expect(inits.length).toBe(3)
  })

  test('字段缺省 ⇒ 旧行为逐字不变（roster 序均分含全部成员）', async () => {
    const cards = [asg(), asg(), asg()]
    const w = await deriveWake(input({ assignments: cards }))
    const members = claims(w.items).map((c) => c.memberId)
    expect(members).toEqual(['m-a', 'm-b', 'm-c'])
  })
})

// ---------------------------------------------------------------------------
// ② 房间响应的 pauseReason —— 读方门槛矩阵
// ---------------------------------------------------------------------------

/** What the room answers for a task in `status` whose state row still holds `stored` (its reads are doubles). */
async function roomPauseReason(status: TaskStatus, stored: string | null): Promise<unknown> {
  const room = {
    loadState: async () => ({
      gateStatus: 'idle',
      gateSummary: null,
      gateRejectedComment: null,
      pauseReason: stored,
      dw: null,
    }),
    listMessages: async () => [],
    listAssignmentsOrdered: async () => [],
  } as unknown as WorkgroupTaskRoomSession
  const participant = {
    loadVisible: async () => ({
      id: 't1',
      subject: { kind: 'workgroup', sourceId: 'wg1' },
      status,
      workgroupConfig: decodeTaskWorkgroupConfig(JSON.stringify(fcCfg())),
    }),
    listHostRuns: async () => [],
    loadClarifyProjection: async () => ({ askingNodeRunIds: [], stopDirectives: [] }),
  } as unknown as WorkgroupTaskRoomTaskParticipantInTx
  const answer = await createWorkgroupTaskRoomQueries((body) => body(room, participant)).room(
    { user: { id: 'u1' } } as unknown as WorkgroupOperationContext,
    { taskId: 't1' },
  )
  const projection = JSON.parse(answer.body) as { taskStatus: unknown; pauseReason: unknown }
  expect(projection.taskStatus).toBe(status)
  return projection.pauseReason
}

describe('房间响应的 pauseReason — 仅 awaiting_human 时外泄，陈值屏蔽', () => {
  test('awaiting_human + 有值 ⇒ reason', async () => {
    expect(await roomPauseReason('awaiting_human', 'max-rounds-wrapup')).toBe('max-rounds-wrapup')
  })

  test('非 awaiting_human ⇒ 恒 null（陈值屏蔽——running/done/interrupted 全覆盖）', async () => {
    for (const st of ['running', 'done', 'failed', 'interrupted', 'awaiting_review'] as const) {
      expect(await roomPauseReason(st, 'max-rounds-wrapup')).toBeNull()
    }
  })

  test('列空 / 空串 ⇒ null', async () => {
    expect(await roomPauseReason('awaiting_human', null)).toBeNull()
    expect(await roomPauseReason('awaiting_human', '')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// ② setPauseReason —— workgroup_task_state.pause_reason 单列写（DB 级）
// ---------------------------------------------------------------------------

describeEachProvider('setPauseReason — 状态表单列更新（DB 级）', (harness) => {
  test('写入/幂等覆盖 pause_reason；gate 列无损；无行时为空操作', async () => {
    const db = harness.db
    const wfId = ulid()
    const { workgroupTaskState } = tablesOf(db)
    await workflowFixture(db, { id: wfId, name: 'wf-pause', definition: '{}' })
    const taskId = ulid()
    await taskFixture(db, {
      id: taskId,
      name: 'pause-slot-task',
      workflowId: wfId,
      workflowSnapshot: '{}',
      repoPath: '/tmp/never-read',
      worktreePath: '/tmp/never-read-wt',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'awaiting_human',
      inputs: '{}',
      startedAt: Date.now(),
      workgroupConfigJson: JSON.stringify({ maxRounds: 9 }),
    })
    await db
      .update(workgroupTaskState)
      .set({ gateStatus: 'declared', gateSummary: 'done-ish', updatedAt: Date.now() })
      .where(eq(workgroupTaskState.taskId, taskId))

    await setPauseReason(db, taskId, 'max-rounds-wrapup')
    let st = await loadWorkgroupTaskState(db, taskId)
    expect(st.pauseReason).toBe('max-rounds-wrapup')
    expect(st.gateStatus).toBe('declared') // 兄弟列无损
    expect(st.gateSummary).toBe('done-ish')

    await setPauseReason(db, taskId, 'leader-idle')
    st = await loadWorkgroupTaskState(db, taskId)
    expect(st.pauseReason).toBe('leader-idle')

    // 无状态行（防御位）：更新是空操作、读回默认态
    const bareId = ulid()
    await setPauseReason(db, bareId, 'engine-stall')
    const bare = await loadWorkgroupTaskState(db, bareId)
    expect(bare.pauseReason).toBeNull()
    expect(bare.gateStatus).toBe('idle')
  })
})
