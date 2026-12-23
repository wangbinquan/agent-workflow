import { testExecutionPermits } from './helpers/executionPermits'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-311 实现门 P1-6 / P2-3 —— `tasks.branch_started_at` 的维护面。
//
// 该列是 task-operations catalog provider 默认视图(快路径)的排序键,语义是「子树 max(started_at)」。
// 变异检验发现两件事:
//   ① 把 task.ts 的父链传播整段短路后,47 个既有用例仍全绿——真启动路径造出来的
//      父子任务从没有人断言过父行被抬升(rfc311 的两个文件都是跑 migration 回填
//      语句造数据);
//   ② 删掉一个终态子任务后,父行**永久**停在被删子树的时间戳上——同一份数据在
//      默认视图与任一过滤视图之间行序不同且永不收敛(design §4.1 承诺的 invariants
//      自愈规则尚未实现,所以没有任何兜底)。
// 这里用真启动路径 + 真删除路径把两件事都锁住。

import {
  nodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import type { StartTask } from '@agent-workflow/shared'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { launchTestTask } from './helpers/productionTaskLaunch'
import type { MaterializedSpace } from '@/modules/source-control/infrastructure/workspaceMaterializer'

import { deleteTask } from './helpers/taskDelete'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { composeStandaloneTaskDeletionEffects } from './helpers/standaloneTaskDeletionEffects'
import { clearTaskDriverLifecycleForTesting } from './helpers/taskDriverLifecycle'
import { testTasksListRealtimeTopic } from './helpers/realtimeTopics'
import { repoRef, wsRef } from './helpers/workspaceRefs'

const EMPTY_DEF = JSON.stringify({ $schema_version: 4, inputs: [], nodes: [], edges: [] })

async function branchStartedAt(db: DbClient, id: string): Promise<number> {
  const row = (
    await readTaskFixtures(db, { id }).then((rows) =>
      rows.map((row) => ({ v: row.branchStartedAt, started: row.startedAt })),
    )
  )[0]
  return row?.v ?? -1
}

function spaceFor(taskId: string, root: string): MaterializedSpace {
  return {
    kind: 'single',
    spaceKind: 'inherited',
    taskId,
    worktreePath: wsRef(root),
    branch: `agent-workflow/${taskId}`,
    baseCommit: null,
    earlyError: null,
    resolvedSources: [
      {
        repoPath: repoRef(root),
        baseBranch: 'main',
        repoUrl: null,
        cachedRepoId: null,
        pathFetchError: null,
        ffWarnings: [],
      },
    ],
    repos: [
      {
        repoIndex: 0,
        repoPath: repoRef(root),
        worktreePath: wsRef(root),
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        baseCommit: null,
        repoUrl: null,
        cachedRepoId: null,
        worktreeDirName: '',
        mountPath: '',
        subdir: '',
        readonly: false,
        submoduleInitOk: true,
        submoduleInitError: null,
        hasSubmodules: false,
      },
    ],
    nodePaths: [],
    cleanup: { taskId, ownedRoot: null, worktrees: [], state: 'owned', report: null },
  }
}

describe('RFC-311 — branch_started_at is maintained by the real paths', () => {
  test('a child launched through launchTestTask lifts its ancestors, and deleting it converges them back', async () => {
    const db = createInMemoryDb()
    const now = Date.now()
    const { users } = tablesOf(db)
    await insertOne(db, users, {
      id: 'u1',
      username: 'u1',
      displayName: 'u1',
      role: 'admin',
      createdAt: now,
      updatedAt: now,
    })
    const wf = ulid()
    await workflowFixture(db, { id: wf, name: `wf-${wf.slice(-6)}`, definition: EMPTY_DEF })

    const parentId = ulid()
    const parentStartedAt = now - 60_000
    await taskFixture(db, {
      id: parentId,
      name: 'parent',
      workflowId: wf,
      workflowSnapshot: EMPTY_DEF,
      repoPath: '/tmp/never-read',
      worktreePath: '/tmp/never-read',
      baseBranch: 'main',
      branch: `agent-workflow/${parentId}`,
      status: 'running',
      inputs: '{}',
      startedAt: parentStartedAt,
      runningMs: 0,
      ownerUserId: 'u1',
      launchOrigin: 'manual',
      branchStartedAt: parentStartedAt,
    })
    const callRun = ulid()
    await nodeRunFixture(db, {
      id: callRun,
      taskId: parentId,
      nodeId: 'n1',
      status: 'running',
      startedAt: parentStartedAt,
      // RFC-359 W8-A：铸子任务的准入门要求这条调用行确实预留了这个子任务
      // （`child-task-reservation-mismatch`），真实调用节点在启动前就 stamp 了它。
      childTaskId: 'placeholder',
    })

    // ① 真启动路径:子任务的 started_at 晚于父,父行必须被抬升到子的时间。
    const childRoot = mkdtempSync(join(tmpdir(), 'aw-rfc311-branch-'))
    let childId: string
    try {
      const started = await launchTestTask(
        { workflowId: wf, name: 'child', inputs: {} } as StartTask,
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          materializedSpace: spaceFor('placeholder', childRoot),
          // RFC-328: let the real scheduler release its durable owner before this
          // maintenance-path test overwrites terminal fixtures.
          awaitScheduler: true,
          callLaunch: {
            parentTaskId: parentId,
            parentNodeRunId: callRun,
            invocationDepth: 1,
            launchActorUserId: 'u1',
            frozenSnapshotJson: EMPTY_DEF,
            refClosureJson: null,
          },
        },
      )
      childId = started.id
      const childBranch = await branchStartedAt(db, childId)
      const parentAfterLaunch = await branchStartedAt(db, parentId)
      expect(childBranch).toBeGreaterThan(parentStartedAt)
      // 关键:父行被子任务抬升(变异把这段传播短路后,这里会退回 parentStartedAt)。
      expect(parentAfterLaunch).toBe(childBranch)

      // ② 真删除路径:删掉子任务后父行必须收敛回自己的 started_at,
      // 否则默认视图(物化列)与过滤视图(现算)会永远给出不同行序。
      await patchTaskFixture(db, { id: childId }, { status: 'done', finishedAt: Date.now() })
      // launchTestTask 注册了活动任务(真实路径的副作用),删除前解除——这里要测的是
      // 删除对物化列的影响,不是活动闸门。
      // 删子任务要求父也已终态(deleteTask 的既有闸门)——正是报告里的场景:
      // 「两者终态后管理员删掉 C」。
      await patchTaskFixture(db, { id: parentId }, { status: 'done', finishedAt: Date.now() })
      clearTaskDriverLifecycleForTesting()
      await deleteTask(db, childId, {
        effects: composeStandaloneTaskDeletionEffects(),
        executionPermits: testExecutionPermits,
        collaboration: createTaskDeletionCollaborationParticipantInTx,
        activity: { isActive: () => false, awaitReleasedSettled: async () => {} },
        tasksList: testTasksListRealtimeTopic(),
      })
      expect(await branchStartedAt(db, parentId)).toBe(parentStartedAt)
    } finally {
      rmSync(childRoot, { recursive: true, force: true })
    }
  })

  // RFC-311 G1 —— root_task_id 由同一个铸行点一次写定。它是过滤视图快路径的
  // 分组键:写错 = 该任务从此挂在错误的分支下(或自成一根),而 parent_task_id
  // 铸行后不可变,所以这一列此后没有任何路径会修正它。
  test('root_task_id is stamped through the real launch path and chains across depths', async () => {
    const db = createInMemoryDb()
    const now = Date.now()
    const { users } = tablesOf(db)
    await insertOne(db, users, {
      id: 'u1',
      username: 'u1',
      displayName: 'u1',
      role: 'admin',
      createdAt: now,
      updatedAt: now,
    })
    const wf = ulid()
    await workflowFixture(db, { id: wf, name: `wf-${wf.slice(-6)}`, definition: EMPTY_DEF })

    const rootDir = mkdtempSync(join(tmpdir(), 'aw-rfc311-root-'))
    try {
      // 顶层任务:根是自己。
      const rootId = ulid()
      const root = await launchTestTask({ workflowId: wf, name: 'root', inputs: {} } as StartTask, {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db,
        schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
        coordinator: { submit: async ({ taskId }) => ({ kind: 'accepted', taskId }) },
        materializedSpace: spaceFor(rootId, rootDir),
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      })
      expect(await rootTaskIdOf(db, root.id)).toBe(root.id)

      // 子任务的铸行闸门要求父处于 running(既有语义,与本测试无关)。
      const markRunning = async (taskId: string): Promise<void> => {
        await patchTaskFixture(db, { id: taskId }, { status: 'running' })
      }
      // RFC-359 W8-A：调用行必须预留它要铸的那个子任务 id，否则铸行准入门直接拒。
      const runOf = async (taskId: string, childTaskId: string): Promise<string> => {
        const id = ulid()
        await nodeRunFixture(db, {
          id,
          taskId,
          nodeId: 'n1',
          status: 'running',
          startedAt: Date.now(),
          childTaskId,
        })
        return id
      }

      await markRunning(root.id)
      const childId = ulid()
      const child = await launchTestTask(
        { workflowId: wf, name: 'child', inputs: {} } as StartTask,
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          coordinator: { submit: async ({ taskId }) => ({ kind: 'accepted', taskId }) },
          materializedSpace: spaceFor(childId, rootDir),
          callLaunch: {
            parentTaskId: root.id,
            parentNodeRunId: await runOf(root.id, childId),
            invocationDepth: 1,
            launchActorUserId: '__system__',
            frozenSnapshotJson: EMPTY_DEF,
            refClosureJson: null,
          },
        },
      )
      expect(await rootTaskIdOf(db, child.id)).toBe(root.id)

      // 孙子:继承的是**父的根**,而不是父自己——两者只在深度 ≥2 时才分得开。
      await markRunning(child.id)
      const grandchildId = ulid()
      const grandchild = await launchTestTask(
        { workflowId: wf, name: 'grandchild', inputs: {} } as StartTask,
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          coordinator: { submit: async ({ taskId }) => ({ kind: 'accepted', taskId }) },
          materializedSpace: spaceFor(grandchildId, rootDir),
          callLaunch: {
            parentTaskId: child.id,
            parentNodeRunId: await runOf(child.id, grandchildId),
            invocationDepth: 2,
            launchActorUserId: '__system__',
            frozenSnapshotJson: EMPTY_DEF,
            refClosureJson: null,
          },
        },
      )
      expect(await rootTaskIdOf(db, grandchild.id)).toBe(root.id)
      clearTaskDriverLifecycleForTesting()
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })
})

async function rootTaskIdOf(
  db: ReturnType<typeof createInMemoryDb>,
  id: string,
): Promise<string | null> {
  const row = await readTaskFixtures(db, { id }).then((rows) =>
    rows.map((row) => ({ rootTaskId: row.rootTaskId })),
  )
  return row[0]?.rootTaskId ?? null
}
