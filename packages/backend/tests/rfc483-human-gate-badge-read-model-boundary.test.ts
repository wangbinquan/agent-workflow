// RFC-483 — 评审与澄清徽标的读模型（RFC-294 S9 第五步）。
//
// 行为：查看者判定的三种形态；双引擎下经 application 用例与绑定的读模型，看全部任务的数全部、属主与协作者各数到自己那条、无关用户数不到。
// SQL 片段不经 public 交出由一般规则管（public 面的偏差计数为零）。
import { describe, expect, test } from 'bun:test'
import { ulid } from 'ulid'
import { buildActor, type Actor } from './helpers/auth/actor'
import { describeEachProvider } from './helpers/eachProvider'
import { clarifyRoundFixture, nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import {
  countAwaitingClarifyBadge,
  countPendingReviewBadge,
  humanGateBadgeViewer,
} from '@/modules/collaboration/application/humanGateBadges'
import type { HumanGateBadgeReadModel } from '@/modules/collaboration/application/ports/humanGateBadgeReadModel'
import { countAwaitingClarifyRounds } from '@/modules/collaboration/infrastructure/clarifyRounds'
import { countPendingReviews } from '@/modules/collaboration/infrastructure/review/pendingReviewCount'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

describe('RFC-483 —— 查看者判定在 application，读模型端口只收 DTO', () => {
  test('查看者判定的三种形态', () => {
    expect(humanGateBadgeViewer()).toEqual({ kind: 'all-tasks' })
    expect(humanGateBadgeViewer(actorOf('root', 'admin'))).toEqual({ kind: 'all-tasks' })
    expect(humanGateBadgeViewer(actorOf('alice'))).toEqual({ kind: 'task-member', userId: 'alice' })
  })
})

function actorOf(id: string, role: 'admin' | 'user' = 'user'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

const NOW = 1_788_278_400_000

async function addTask(
  db: PersistenceDb,
  id: string,
  ownerUserId: string,
  status: 'awaiting_human' | 'canceled',
): Promise<void> {
  await taskFixture(db, {
    id,
    name: id,
    workflowId: 'wf',
    workflowSnapshot: JSON.stringify({ nodes: [], edges: [], inputs: [] }),
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status,
    inputs: '{}',
    startedAt: NOW,
    ownerUserId,
  })
}

async function addRound(
  db: PersistenceDb,
  taskId: string,
  status: 'awaiting_human' | 'answered',
): Promise<void> {
  const runId = ulid()
  await nodeRunFixture(db, {
    id: runId,
    taskId,
    nodeId: 'ask',
    status: 'running',
    retryIndex: 0,
    iteration: 0,
    startedAt: NOW,
  })
  await clarifyRoundFixture(db, {
    id: ulid(),
    taskId,
    kind: 'self',
    askingNodeId: 'ask',
    askingNodeRunId: runId,
    intermediaryNodeId: 'ask',
    intermediaryNodeRunId: runId,
    questions: '[]',
    status,
  })
}

/** 与 `rfc359-w57-clarify-badge-round-trip-budget` 同一份语料：属主 / 协作者可见、他人不可见、终态任务丢弃、已答不计。 */
async function seed(db: PersistenceDb): Promise<void> {
  const { users, taskCollaborators } = tablesOf(db)
  await db.insert(users).values(
    ['admin', 'alice', 'bob', 'carol'].map((id) => ({
      id,
      username: id,
      displayName: id,
      role: id === 'admin' ? ('admin' as const) : ('user' as const),
      createdAt: NOW,
      updatedAt: NOW,
    })),
  )
  await workflowFixture(db, {
    id: 'wf',
    name: 'wf',
    definition: JSON.stringify({ nodes: [], edges: [], inputs: [] }),
  })
  await addTask(db, 'c-live', 'alice', 'awaiting_human')
  await addRound(db, 'c-live', 'awaiting_human')
  await addRound(db, 'c-live', 'answered')
  await insertOne(db, taskCollaborators, {
    taskId: 'c-live',
    userId: 'carol',
    role: 'collaborator',
    addedBy: 'alice',
    addedAt: NOW,
  })
  await addTask(db, 'c-done', 'alice', 'canceled')
  await addRound(db, 'c-done', 'awaiting_human')
  await addTask(db, 'c-bob', 'bob', 'awaiting_human')
  await addRound(db, 'c-bob', 'awaiting_human')
}

describeEachProvider('RFC-483 —— 经 application 用例与绑定的徽标读模型', (harness) => {
  test('澄清徽标：看全部任务的数全部、属主与协作者各数到自己那条、无关用户数不到；评审徽标在无待审时为 0', async () => {
    const db = harness.db
    await seed(db)
    const badges: HumanGateBadgeReadModel = {
      countPendingReviews: (viewer) => countPendingReviews(db, taskExecutionParticipants, viewer),
      countAwaitingClarifyRounds: (viewer) =>
        countAwaitingClarifyRounds(db, taskExecutionParticipants, viewer),
    }
    expect(await countAwaitingClarifyBadge(badges, actorOf('admin', 'admin'))).toBe(2)
    expect(await countAwaitingClarifyBadge(badges, actorOf('alice'))).toBe(1)
    expect(await countAwaitingClarifyBadge(badges, actorOf('carol'))).toBe(1)
    expect(await countAwaitingClarifyBadge(badges, actorOf('bob'))).toBe(1)
    expect(await countPendingReviewBadge(badges)).toBe(0)
    expect(await countPendingReviewBadge(badges, actorOf('alice'))).toBe(0)
  })
})
