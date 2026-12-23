import { testTaskCommandContext } from './helpers/taskCommandContext'
import { localWorkspaceGitOperations } from './helpers/workspaceGitOperations'
import { testExecutionPermits } from './helpers/executionPermits'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { composeTaskReviewersPort } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure, o2Ports, o2TaskMembership } from './helpers/o2Closure'
// RFC-359 —— `TaskRouteOperations` / `TaskRouteLaunchOperations` 两对适配器的双引擎对拍。
//
// # 现状：`TaskRouteOperations` 这一对**已合一**（AC-1 第 13 刀）
//
// W7 当年判「不合」，理由是「两侧不是同一个算法的两份实现，是两台执行引擎」——SQLite 那 292 行
// 只是转发，真实现在 `services/task.ts`（带模块级可变全局、两处 `dbTxSync`、自己驱动进程内
// scheduler），PostgreSQL 那 2,048 行走的是端口化的另一套执行架构。**那条理由今天已经不成立**：
// 第 3–11 刀把列表 / 访问门 / 成员 / 删除 / 预览 / 前置门 / 修复 / retry / resume / cancel 逐个
// 合成一份端口化实现，第 13 刀收掉最后三处（手动执行门 / `syncWorkflow` / 启动参与者取用位置）。
// 两份 provider 前缀的**绑定**随之退役，只剩一个中立工厂 `createTaskRouteOperations`。
//
// # 这份对拍今天在锁什么
//
// 两条泳道现在是**同一个工厂、同一批替身**，唯一按引擎变的是库句柄（由 harness 给）。
// 合并之前这里是两个构造函数，喂的替身还不一样（SQLite 泳道的资源权威是空对象）——那种形状下
// 「两个引擎跑同一份代码」这句话在对拍里是假的。A 段是公共契约，B 段（原「实测分叉」）
// 已经没有一条按引擎分叉的断言，整段变成「不许再分家」的锁。

import {
  type NodeRunFixtureSpec,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  taskFixture,
  taskRepoFixture,
  workflowFixture,
  type TaskRepoFixtureSpec,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeAgentLaunchResourceOperations } from '@/modules/resource-catalog/composition/agentLaunchResources'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/providerOperations'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { monotonicFactory } from 'ulid'

import type { Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createRootTaskLaunchPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { composeTaskRouteOperations } from '@/modules/task-execution/composition/taskRouteOperations'
import { createTaskRouteLaunchOperations } from '@/modules/task-execution/application/launch/taskRouteLaunchOperations'
import type { TaskRouteOperations } from '@/modules/task-execution/public/commands'
import type {
  AgentRouteTaskLaunchOperations,
  WorkgroupRouteTaskLaunchOperations,
} from '@/modules/task-execution/application/ports/subjectTaskLaunch'
import { DEFAULT_UPLOAD_LIMITS } from '@/modules/task-execution/domain/uploads'
import {
  REPO_PREP_NODE_ID,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-workflow/shared'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { composeStandaloneTaskDeletionEffects } from './helpers/standaloneTaskDeletionEffects'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  createFileRepositoryWorkspaceReadQueries,
  createFileWorkspaceUploadContentFactory,
} from '@/modules/source-control/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { TEST_MEMBER_ADMISSION } from './helpers/memberAdmission'
import { testTasksListRealtimeTopic } from './helpers/realtimeTopics'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const ulid = monotonicFactory()

const WRITER = 'writer'
const REVIEW = 'rv'

let APP_HOME = ''

beforeAll(() => {
  APP_HOME = mkdtempSync(join(tmpdir(), 'aw-rfc359-w7-taskroute-'))
})
beforeEach(() => {
  scopedEnv.set('AGENT_WORKFLOW_HOME', APP_HOME)
})

afterAll(() => {
  if (APP_HOME !== '') rmSync(APP_HOME, { recursive: true, force: true })
})

// ─────────────────────────────────────────────────────────────────────────────
// actor 夹具
// ─────────────────────────────────────────────────────────────────────────────

function actorOf(
  id: string,
  permissions: readonly string[] = [],
  role: 'admin' | 'user' = 'user',
): Actor {
  return {
    user: {
      id,
      username: id,
      displayName: id,
      role,
      status: 'active',
    },
    source: 'session',
    permissions: new Set(permissions),
  } as unknown as Actor
}

const OWNER = 'u_owner'
const COLLABORATOR = 'u_collab'
const OBSERVER = 'u_observer'
const STRANGER = 'u_stranger'

// ─────────────────────────────────────────────────────────────────────────────
// 两个引擎各自装配它自己的生产实现（合一之前只能这么对拍）
// ─────────────────────────────────────────────────────────────────────────────

/** A19 用它把「有活进程」喂进去；默认空集，用例按需 add / clear。 */
const activeTaskIds = new Set<string>()

function unusedDependency(name: string): never {
  throw new Error(`rfc359-w7 对拍不驱动 ${name}`)
}

/**
 * 两条泳道**共用**的资源权威替身：读的是同一张 `workflows` 表（生产里由 resource-catalog 提供）。
 *
 * RFC-359 AC-1（第 13 刀）：SQLite 泳道此前这一格是 `() => ({}) as never`，因为那一侧的
 * `assertManualExecutionAllowed` 是本地实现、根本不碰资源权威。合一之后两侧走同一份实现，
 * 替身也必须是同一个——**不然「两个引擎跑同一份代码」这句话在对拍里就是假的**。
 */
function resourceAuthorityFor(db: PersistenceDb): () => never {
  return () =>
    ({
      resources: {
        async loadAuthorized(
          _authority: unknown,
          requests: readonly { kind: string; workflowId: string }[],
        ) {
          const request = requests[0]
          if (request === undefined) return []
          const { workflows } = tablesOf(db)
          const rows = await db
            .select()
            .from(workflows)
            .where(eq(workflows.id, request.workflowId))
            .limit(1)
          const row = rows[0]
          if (row === undefined) {
            throw Object.assign(new Error('workflow-not-found'), {
              code: 'workflow-not-found',
            })
          }
          return [
            {
              kind: 'workflow-launch',
              workflow: {
                id: row.id,
                name: row.name,
                version: row.version,
                definition: JSON.parse(row.definition) as WorkflowDefinition,
              },
            },
          ]
        },
        async freezeCallClosure() {
          return null
        },
      },
    }) as never
}

/**
 * RFC-359 AC-1（第 13 刀收尾）—— **两条泳道现在是同一个工厂、同一批替身**。
 *
 * 合并之前这里有两个构造函数，各自喂各自那份绑定，而且喂的替身还不一样（SQLite 泳道的
 * 资源权威是空对象、`children` 根本不存在）。那种形状下「两个引擎跑同一份代码」这句话
 * 在对拍里是假的：真被驱动的是两份不同的装配。
 *
 * 只把本对拍不驱动的协作者换成替身：资源权威读的是同一张 `workflows` 表
 *（生产里由 resource-catalog 提供）。库句柄是**唯一**按引擎变的东西，而它由 harness 给。
 */
function operations(harness: ProviderHarness): TaskRouteOperations {
  const db = harness.db
  return composeTaskRouteOperations(
    withO2Closure({
      executionPermits: testExecutionPermits,
      taskMembership: o2TaskMembership(db),
      taskDeletionCollaboration: createTaskDeletionCollaborationParticipantInTx,
      // RFC-671: a deletion announces on a tasks-list topic (nothing reads it in this parity run).
      tasksList: testTasksListRealtimeTopic(),
      memorySnapshots: composeTaskMemorySnapshotPort(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      clarifyNav: o2Ports(db).collaborationReads.clarifyNav,
      db,
      createWorkflowExecutionQueries,
      // RFC-567: Resource Catalog's workflow name fragment for the task list rows.
      workflowName: workflowNameExpression,
      memberTaskIds: taskMembershipSubquery,
      // RFC-526: the route operations' prompt operations and deletion effects are required — the local ones they used to
      // build (no app home here, so prompts under `Paths.runsDir`).
      nodeRunPrompts: composeNodeRunPromptOperations(createFileNodeRunPromptContent(Paths.runsDir)),
      effects: composeStandaloneTaskDeletionEffects(),
      // RFC-527: the route operations' workspace reads are required — the local ones they used to build.
      workspaceReads: createFileRepositoryWorkspaceReadQueries({ appHome: Paths.root }),
      workspaceGitOperations: localWorkspaceGitOperations,
      collaboration: {} as never,
      reviewers: composeTaskReviewersPort({} as never, {} as never),
      owners: composeOwnerIdentityQueries(db),
      // RFC-359 AC-1（第 5 刀）：活跃度是**注入的参与者**了，于是 A19 终于能在两个引擎上
      // 把 `task-active` 那道门喂出来——合并前 SQLite 侧读模块全局，对拍驱不动。
      activity: {
        isActive: (taskId: string) => activeTaskIds.has(taskId),
        awaitReleasedSettled: async () => {},
      },
      // 本对拍只驱动到前置门为止，这几样一次也不会被调到。
      validateHostWorkflow: async () => ({ ok: true, issues: [] }),
      // RFC-466: workflow visibility is the production seam (resource-catalog's view policy on the same db).
      canViewWorkflow: composeAgentLaunchResourceOperations({ db }).canViewWorkflow,
      // RFC-470: the workflow row through the same production seam.
      readWorkflow: composeAgentLaunchResourceOperations({ db }).readWorkflow,
      resourceAuthorityFor: resourceAuthorityFor(db),
      launches: { launch: async () => unusedDependency('launches.launch') } as never,
      persistence: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }),
      children: {
        resume: async () => unusedDependency('children.resume'),
        assertResumableWorkspace: async () => unusedDependency('children.assertResumableWorkspace'),
        cancel: async () => unusedDependency('children.cancel'),
      },
      topology: {} as never,
      resumeRuntimeFor: () => ({}) as never,
      repositoryPreparationRetry: {
        // B5：retry 对 `__repo_prep__` 行不做任何过期判定，整条转交给这个命令。
        async retry() {
          throw Object.assign(new Error('repository preparation retry invoked'), {
            code: 'rfc359-w7-repository-preparation-retry-called',
          })
        },
      },
      repair: {
        collaborationRuntime: {} as never,
        clarify: {} as never,
        review: {} as never,
      },
      appHome: APP_HOME,
    }),
  )
}

/** `TaskRouteLaunchOperations` 这一对：两侧的 agent / workgroup 两条臂。 */
interface LaunchArms {
  readonly agent: AgentRouteTaskLaunchOperations
  readonly workgroup: WorkgroupRouteTaskLaunchOperations
}

function launchOperations(harness: ProviderHarness): LaunchArms {
  const configPath = join(APP_HOME, 'config.json')
  // RFC-486: the route launch takes ports instead of the raw db and config path; the C segment drives only the upload
  // limits and the replay visibility, so the composition-built ports are all it needs (same factory on both providers).
  return createTaskRouteLaunchOperations(
    createRootTaskLaunchPorts({
      memberTaskIds: taskMembershipSubquery,
      memberAdmission: TEST_MEMBER_ADMISSION,
      workspaceUploads: createFileWorkspaceUploadContentFactory(),
      inputFiles: null,
      db: harness.db,
      configPath,
    }) as never,
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// 夹具
// ─────────────────────────────────────────────────────────────────────────────

function definition(): WorkflowDefinition {
  const nodes: WorkflowNode[] = [
    { id: WRITER, kind: 'agent-single', agentName: 'agent-writer' } as WorkflowNode,
    { id: REVIEW, kind: 'review', title: 'Review' } as unknown as WorkflowNode,
  ]
  return {
    $schema_version: 4,
    inputs: [],
    nodes,
    edges: [
      {
        id: 'e_writer_review',
        source: { nodeId: WRITER, portName: 'out' },
        target: { nodeId: REVIEW, portName: 'in' },
      },
    ],
    outputs: [],
  } as unknown as WorkflowDefinition
}

/** `tasks.owner_user_id` 在 SQLite 上带 FK，所以每个夹具先把这四个用户种好（幂等）。 */
async function seedUsers(db: PersistenceDb): Promise<void> {
  const now = Date.now()
  const { users } = tablesOf(db)
  await db
    .insert(users)
    .values(
      [OWNER, COLLABORATOR, OBSERVER, STRANGER].map((id) => ({
        id,
        username: id,
        displayName: id,
        role: 'user' as const,
        status: 'active' as const,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .onConflictDoNothing()
}

async function seedWorkflow(
  db: PersistenceDb,
  options: { builtin?: boolean; name?: string } = {},
): Promise<string> {
  const id = `wf_${ulid()}`
  await workflowFixture(db, {
    id,
    name: options.name ?? 'rfc359-w7-taskroute',
    description: '',
    definition: JSON.stringify(definition()),
    version: 1,
    schemaVersion: 4,
    ...(options.builtin === true ? { builtin: true } : {}),
  })
  return id
}

interface SeedTaskOptions {
  readonly workflowId?: string
  readonly status?: string
  readonly ownerUserId?: string | null
  readonly startedAt?: number
  readonly parentTaskId?: string | null
  readonly parentNodeRunId?: string | null
  readonly spaceKind?: string
  readonly worktreePath?: string
  readonly baseCommit?: string | null
  readonly name?: string
  /** RFC-359 第 6 刀：`taskExecutionKind` 的判别列——置上它就是一个 agent 任务，不是工作流任务。 */
  readonly sourceAgentName?: string
}

async function seedTask(db: PersistenceDb, options: SeedTaskOptions = {}): Promise<string> {
  const id = `t_${ulid()}`
  await seedUsers(db)
  const workflowId = options.workflowId ?? (await seedWorkflow(db))
  await taskFixture(db, {
    id,
    name: options.name ?? 'rfc359 w7 task',
    workflowId,
    workflowSnapshot: JSON.stringify(definition()),
    workflowVersion: 1,
    repoPath: '/tmp/aw-rfc359-w7',
    worktreePath: options.worktreePath ?? '',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    baseCommit: options.baseCommit ?? null,
    status: (options.status ?? 'done') as 'done',
    inputs: '{}',
    startedAt: options.startedAt ?? Date.now(),
    ownerUserId: options.ownerUserId === undefined ? OWNER : options.ownerUserId,
    spaceKind: (options.spaceKind ?? 'local') as 'local',
    parentTaskId: options.parentTaskId ?? null,
    parentNodeRunId: options.parentNodeRunId ?? null,
    sourceAgentName: options.sourceAgentName ?? null,
    executionLineageId: id,
  })
  return id
}

async function seedMembers(
  db: PersistenceDb,
  taskId: string,
  rows: ReadonlyArray<{ userId: string; role: 'owner' | 'collaborator' | 'observer' }>,
): Promise<void> {
  if (rows.length === 0) return
  const { taskCollaborators } = tablesOf(db)
  await db
    .insert(taskCollaborators)
    .values(rows.map((row) => ({ taskId, ...row, addedBy: OWNER, addedAt: Date.now() })))
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  values: Partial<NodeRunFixtureSpec> & { nodeId: string },
): Promise<string> {
  const id = `nr_${ulid()}`
  await nodeRunFixture(db, {
    id,
    taskId,
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    ...values,
  })
  return id
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    const value =
      error !== null && typeof error === 'object' && 'code' in error
        ? Reflect.get(error, 'code')
        : null
    return typeof value === 'string' ? value : `no-code:${String(error)}`
  }
  return 'no-throw'
}

// ═════════════════════════════════════════════════════════════════════════════
// A 段 —— 两个引擎必须给出同一个答案
// ═════════════════════════════════════════════════════════════════════════════

describeEachProvider('rfc359-w7 task route · A 段公共契约', (harness) => {
  test('A1 get：未知任务回 null；仓库/目录节点/失败码按行投影', async () => {
    const ops = operations(harness)
    expect(await ops.get('t_missing')).toBeNull()

    const failedNode = 'writer'
    const taskId = await seedTask(harness.db, { status: 'failed', name: 'A1' })
    await patchTaskFixture(
      harness.db,
      { id: taskId },
      { failedNodeId: failedNode, errorSummary: 'boom' },
    )
    await seedRun(harness.db, taskId, {
      nodeId: failedNode,
      status: 'failed',
      failureCode: 'agent-nonzero-exit',
    })

    const task = await ops.get(taskId)
    expect(task).not.toBeNull()
    expect(task?.id).toBe(taskId)
    expect(task?.status).toBe('failed')
    expect(task?.failureCode).toBe('agent-nonzero-exit')
    // task_repos 为空时两侧都合成一条兜底 repo（legacy 行 / 准备失败的任务）。
    expect(task?.repos.length).toBe(1)
    expect(task?.repos[0]?.repoIndex).toBe(0)
    expect(task?.spaceNodes?.map((node) => node.path)).toEqual([''])
  })

  test('A2 get：workflowName 投影自 workflows 行（弱侧抬齐）', async () => {
    const ops = operations(harness)
    const workflowId = await seedWorkflow(harness.db, { name: 'named-workflow' })
    const taskId = await seedTask(harness.db, { workflowId })
    expect((await ops.get(taskId))?.workflowName).toBe('named-workflow')
    const summaries = await ops.list({ limit: 50 })
    expect(summaries.find((row) => row.id === taskId)?.workflowName).toBe('named-workflow')
  })

  test('A3 list：状态 / workflow / 父子 / 可见性筛选与 startedAt 倒序', async () => {
    const ops = operations(harness)
    const workflowId = await seedWorkflow(harness.db)
    const older = await seedTask(harness.db, { workflowId, startedAt: 1_000, status: 'done' })
    const newer = await seedTask(harness.db, { workflowId, startedAt: 2_000, status: 'failed' })
    const child = await seedTask(harness.db, {
      workflowId,
      startedAt: 1_500,
      parentTaskId: newer,
      ownerUserId: STRANGER,
    })

    const all = await ops.list({ workflowId })
    expect(all.map((row) => row.id)).toEqual([newer, child, older])

    expect((await ops.list({ workflowId, status: 'failed' })).map((row) => row.id)).toEqual([newer])
    expect((await ops.list({ workflowId, topLevelOnly: true })).map((row) => row.id)).toEqual([
      newer,
      older,
    ])
    expect((await ops.list({ workflowId, parentTaskId: newer })).map((row) => row.id)).toEqual([
      child,
    ])
    expect((await ops.list({ workflowId, limit: 1 })).map((row) => row.id)).toEqual([newer])

    // 可见性：'mine' = 自己拥有 ∪ 自己是成员；'shared' = 是成员但不是 owner。
    await seedMembers(harness.db, older, [{ userId: STRANGER, role: 'collaborator' }])
    const mine = await ops.list({
      workflowId,
      visibility: { actorUserId: STRANGER, scope: 'mine' },
    })
    expect(new Set(mine.map((row) => row.id))).toEqual(new Set([child, older]))
    const shared = await ops.list({
      workflowId,
      visibility: { actorUserId: STRANGER, scope: 'shared' },
    })
    expect(shared.map((row) => row.id)).toEqual([older])
  })

  test('A4 list：openAlertCount 只数未解决的告警', async () => {
    const ops = operations(harness)
    const workflowId = await seedWorkflow(harness.db)
    const taskId = await seedTask(harness.db, { workflowId })
    const { lifecycleAlerts } = tablesOf(harness.db)
    await harness.db.insert(lifecycleAlerts).values([
      {
        id: `al_${ulid()}`,
        taskId,
        rule: 'stuck',
        severity: 'warn',
        detail: '',
        detectedAt: 1,
        resolvedAt: null,
      },
      {
        id: `al_${ulid()}`,
        taskId,
        rule: 'stuck',
        severity: 'warn',
        detail: '',
        detectedAt: 2,
        resolvedAt: 5,
      },
    ])
    const summary = (await ops.list({ workflowId })).find((row) => row.id === taskId)
    expect(summary?.openAlertCount).toBe(1)
  })

  test('A5 listItems：owner 身份 + 本 actor 可见的直接子任务数', async () => {
    const ops = operations(harness)
    await seedUsers(harness.db)
    const workflowId = await seedWorkflow(harness.db)
    const parent = await seedTask(harness.db, { workflowId, startedAt: 3_000 })
    await seedTask(harness.db, { workflowId, startedAt: 2_000, parentTaskId: parent })
    await seedTask(harness.db, {
      workflowId,
      startedAt: 1_000,
      parentTaskId: parent,
      ownerUserId: STRANGER,
    })

    const unfiltered = await ops.listItems({ workflowId, topLevelOnly: true })
    const row = unfiltered.find((item) => item.id === parent)
    expect(row?.ownerUserId).toBe(OWNER)
    expect(row?.owner?.username).toBe(OWNER)
    expect(row?.childCount).toBe(2)

    const scoped = await ops.listItems({
      workflowId,
      topLevelOnly: true,
      visibility: { actorUserId: OWNER, scope: 'mine' },
    })
    expect(scoped.find((item) => item.id === parent)?.childCount).toBe(1)
  })

  test('A6 assertVisible：owner / 成员 / 观察者可见，陌生人 404', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    await seedMembers(harness.db, taskId, [
      { userId: COLLABORATOR, role: 'collaborator' },
      { userId: OBSERVER, role: 'observer' },
    ])
    expect(await code(ops.assertVisible(actorOf(OWNER), taskId))).toBe('no-throw')
    expect(await code(ops.assertVisible(actorOf(COLLABORATOR), taskId))).toBe('no-throw')
    // RFC-324：观察者被加进来就是为了看，所以可见性判据数**任意**成员行。
    expect(await code(ops.assertVisible(actorOf(OBSERVER), taskId))).toBe('no-throw')
    expect(await code(ops.assertVisible(actorOf(STRANGER), taskId))).toBe('task-not-found')
    expect(await code(ops.assertVisible(actorOf(STRANGER, ['tasks:read:all']), taskId))).toBe(
      'no-throw',
    )
  })

  test('A7 requireOperator：owner / collaborator / bypass 放行，observer 拒绝', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    await seedMembers(harness.db, taskId, [
      { userId: COLLABORATOR, role: 'collaborator' },
      { userId: OBSERVER, role: 'observer' },
    ])
    expect(await code(ops.requireOperator(actorOf(OWNER), taskId))).toBe('no-throw')
    expect(await code(ops.requireOperator(actorOf(COLLABORATOR), taskId))).toBe('no-throw')
    expect(
      await code(ops.requireOperator(actorOf(STRANGER, ['resource-acl:bypass']), taskId)),
    ).toBe('no-throw')
    // 观察者只读——两侧都拒（错误码不同，见 B 段）。
    expect(await code(ops.requireOperator(actorOf(OBSERVER), taskId))).not.toBe('no-throw')
    expect(await code(ops.requireOperator(actorOf(STRANGER), taskId))).not.toBe('no-throw')
  })

  test('A8 getMembers：owner 行不进列表，canManage / canOperate 分档', async () => {
    const ops = operations(harness)
    await seedUsers(harness.db)
    const taskId = await seedTask(harness.db)
    await seedMembers(harness.db, taskId, [
      { userId: OWNER, role: 'owner' },
      { userId: COLLABORATOR, role: 'collaborator' },
      { userId: OBSERVER, role: 'observer' },
    ])

    const asOwner = await ops.getMembers(actorOf(OWNER), taskId)
    expect(asOwner.taskId).toBe(taskId)
    expect(asOwner.ownerUserId).toBe(OWNER)
    expect(asOwner.owner?.username).toBe(OWNER)
    expect(asOwner.members.map((member) => [member.user.id, member.role]).sort()).toEqual([
      [COLLABORATOR, 'collaborator'],
      [OBSERVER, 'observer'],
    ])
    expect(asOwner.canManage).toBe(true)
    expect(asOwner.canOperate).toBe(true)

    const asCollaborator = await ops.getMembers(actorOf(COLLABORATOR), taskId)
    expect(asCollaborator.canManage).toBe(false)
    expect(asCollaborator.canOperate).toBe(true)

    const asObserver = await ops.getMembers(actorOf(OBSERVER), taskId)
    expect(asObserver.canManage).toBe(false)
    expect(asObserver.canOperate).toBe(false)

    expect(await code(ops.getMembers(actorOf(OWNER), 't_missing'))).toBe('task-not-found')
  })

  test('A9 assertReplayVisible：看不见与不存在同形（都 404）', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    expect(await code(ops.assertReplayVisible(actorOf(OWNER), taskId))).toBe('no-throw')
    expect(await code(ops.assertReplayVisible(actorOf(STRANGER), taskId))).toBe('task-not-found')
    expect(await code(ops.assertReplayVisible(actorOf(OWNER), 't_missing'))).toBe('task-not-found')
  })

  test('A10 events：跨任务的 node_run 一律 404；since 游标 + 上限口径一致', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    const otherTaskId = await seedTask(harness.db)
    const runId = await seedRun(harness.db, taskId, { nodeId: WRITER })
    const { nodeRunEvents } = tablesOf(harness.db)
    await harness.db.insert(nodeRunEvents).values(
      [1, 2, 3].map((index) => ({
        id: index,
        nodeRunId: runId,
        ts: index,
        kind: 'text' as const,
        payload: JSON.stringify({ n: index }),
      })),
    )

    expect(await code(ops.events(otherTaskId, runId, {}))).toBe('node-run-not-found')
    expect(await code(ops.events(taskId, 'nr_missing', {}))).toBe('node-run-not-found')

    const page = await ops.events(taskId, runId, {})
    expect(page.events.map((event) => event.id)).toEqual([1, 2, 3])
    expect(page.cursor).toBe(3)
    expect(page.events[0]?.payload).toEqual({ n: 1 })

    const tail = await ops.events(taskId, runId, { since: 1, limit: 1 })
    expect(tail.events.map((event) => event.id)).toEqual([2])
    expect(tail.cursor).toBe(2)
  })

  test('A11 stdout：stderr 不进正文，顺序按 id 升序（弱侧抬齐后口径一致）', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    const runId = await seedRun(harness.db, taskId, { nodeId: WRITER })
    const { nodeRunEvents } = tablesOf(harness.db)
    await harness.db.insert(nodeRunEvents).values([
      { id: 1, nodeRunId: runId, ts: 1, kind: 'text' as const, payload: 'alpha' },
      { id: 2, nodeRunId: runId, ts: 2, kind: 'stderr' as const, payload: 'noise' },
      { id: 3, nodeRunId: runId, ts: 3, kind: 'text' as const, payload: 'beta' },
    ])
    expect(await ops.stdout(taskId, runId)).toBe('alpha\nbeta')
    expect(await code(ops.stdout(taskId, 'nr_missing'))).toBe('node-run-not-found')
  })

  test('A12 nodeRuns：未知任务 404；未启动的行排最前；端口输出随行返回', async () => {
    const ops = operations(harness)
    expect(await code(ops.nodeRuns('t_missing'))).toBe('task-not-found')

    const taskId = await seedTask(harness.db)
    const started = await seedRun(harness.db, taskId, {
      nodeId: WRITER,
      startedAt: 5_000,
      finishedAt: 6_000,
    })
    const pending = await seedRun(harness.db, taskId, { nodeId: 'later', status: 'pending' })
    await nodeRunOutputFixture(harness.db, {
      nodeRunId: started,
      portName: 'out',
      content: 'value',
      kind: 'text',
    })

    const result = await ops.nodeRuns(taskId)
    expect(result.runs.map((run) => run.id)).toEqual([pending, started])
    expect(result.outputs).toEqual([
      { nodeRunId: started, port: 'out', value: 'value', kind: 'text' },
    ])
  })

  test('A13 nodeRuns：评审行按轮次锚点重排（弱侧抬齐）', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    // 评审槽位先开（started_at 很早），它评审的内容随后才产出。
    const reviewRun = await seedRun(harness.db, taskId, {
      nodeId: REVIEW,
      status: 'awaiting_review',
      startedAt: 1_000,
      reviewIteration: 0,
    })
    const writerRun = await seedRun(harness.db, taskId, {
      nodeId: WRITER,
      startedAt: 2_000,
      finishedAt: 3_000,
    })
    const { docVersions } = tablesOf(harness.db)
    await insertOne(harness.db, docVersions, {
      id: `dv_${ulid()}`,
      taskId,
      reviewNodeId: REVIEW,
      reviewNodeRunId: reviewRun,
      sourceNodeId: WRITER,
      sourcePortName: 'out',
      versionIndex: 1,
      reviewIteration: 0,
      ...contentRowColumns(
        legacyContentRef('review-body-path', 'local-file', `reviews/${taskId}/v1.md`),
      ),
      commentsJson: '[]',
      decision: 'pending',
      createdAt: 4_000,
    })

    const result = await ops.nodeRuns(taskId)
    // RFC-078：评审行的时间线锚是它这一轮的内容时间，不是槽位首次打开的 started_at。
    expect(result.runs.map((run) => run.id)).toEqual([writerRun, reviewRun])
  })

  test('A14 diff：缺 base commit → 409；工作树不存在 → 410', async () => {
    const ops = operations(harness)
    const noBase = await seedTask(harness.db, { baseCommit: null })
    expect(await code(ops.diff(noBase))).toBe('task-no-base-commit')

    const missing = await seedTask(harness.db, {
      baseCommit: 'deadbeef',
      worktreePath: join(APP_HOME, 'worktrees', 'nope'),
    })
    expect(await code(ops.diff(missing))).toBe('task-worktree-missing')

    expect(await code(ops.diff('t_missing'))).toBe('task-not-found')
  })

  test('A15 diff：多仓一个可用 base commit 都没有 → 409（弱侧抬齐）', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db, { worktreePath: APP_HOME, baseCommit: null })
    await taskRepoFixture(
      harness.db,
      [0, 1].map((index) => repoRow(taskId, index)),
    )
    expect(await code(ops.diff(taskId))).toBe('task-no-base-commit')
  })

  test('A16 assertManualExecutionAllowed：内置工作流 403 builtin-readonly（判据缺口 01a）', async () => {
    const ops = operations(harness)
    const builtinWorkflowId = await seedWorkflow(harness.db, { builtin: true })
    const builtinTask = await seedTask(harness.db, { workflowId: builtinWorkflowId })
    expect(await code(ops.assertManualExecutionAllowed(actorOf(OWNER), builtinTask))).toBe(
      'builtin-readonly',
    )

    const ordinaryTask = await seedTask(harness.db)
    expect(await code(ops.assertManualExecutionAllowed(actorOf(OWNER), ordinaryTask))).toBe(
      'no-throw',
    )
    // 任务不存在时两侧都不拦（路由随后自己 404）。
    expect(await code(ops.assertManualExecutionAllowed(actorOf(OWNER), 't_missing'))).toBe(
      'no-throw',
    )
  })

  test('A17 syncWorkflow：内置工作流 403 builtin-readonly（判据缺口 01b）', async () => {
    const ops = operations(harness)
    const builtinWorkflowId = await seedWorkflow(harness.db, { builtin: true })
    const taskId = await seedTask(harness.db, {
      workflowId: builtinWorkflowId,
      worktreePath: join(APP_HOME, 'wt', 'sync'),
    })
    expect(
      await code(
        ops.syncWorkflow({
          context: testTaskCommandContext(),
          actor: actorOf(OWNER),
          taskId,
          expectedVersion: 1,
        }),
      ),
    ).toBe('builtin-readonly')
  })

  test('A18 retry：父调用行已终结的子任务拒绝重试（判据缺口 02）', async () => {
    const ops = operations(harness)
    const parentTaskId = await seedTask(harness.db)
    const callRunId = await seedRun(harness.db, parentTaskId, {
      nodeId: 'call',
      status: 'done',
    })
    const childTaskId = await seedTask(harness.db, {
      parentTaskId,
      parentNodeRunId: callRunId,
      status: 'failed',
    })
    const childRunId = await seedRun(harness.db, childTaskId, {
      nodeId: WRITER,
      status: 'failed',
    })
    expect(
      await code(
        ops.retry({
          context: testTaskCommandContext(),
          actor: actorOf(OWNER),
          taskId: childTaskId,
          nodeRunId: childRunId,
          cascade: false,
        }),
      ),
    ).toBe('call-row-finalized')
  })

  test('A19 delete：非终态 / 框架内部 / 非终态子任务 / 非终态父任务四道前置门', async () => {
    const ops = operations(harness)
    expect(await code(ops.delete('t_missing', testTaskCommandContext()))).toBe('task-not-found')

    const running = await seedTask(harness.db, { status: 'running' })
    expect(await code(ops.delete(running, testTaskCommandContext()))).toBe('task-not-terminal')

    const internal = await seedTask(harness.db, { spaceKind: 'internal' })
    expect(await code(ops.delete(internal, testTaskCommandContext()))).toBe('task-internal')

    const parent = await seedTask(harness.db)
    await seedTask(harness.db, { parentTaskId: parent, status: 'running' })
    expect(await code(ops.delete(parent, testTaskCommandContext()))).toBe(
      'task-has-active-children',
    )

    const liveParent = await seedTask(harness.db, { status: 'running' })
    const child = await seedTask(harness.db, { parentTaskId: liveParent })
    expect(await code(ops.delete(child, testTaskCommandContext()))).toBe('task-parent-active')
  })

  // RFC-359 AC-1（plan §5hn 之后的盘点，第 5 刀）：**合并解锁的两格覆盖**。
  // 合并前 SQLite 的活跃度读的是模块级全局 `isTaskActive`，对拍驱不动，所以 A19 一直
  // 只有四道门；`delete` 两个引擎共用一份、活跃度改成注入的参与者之后才喂得出来。
  // RFC-359 AC-1（plan §5hn 之后的盘点，第 6 刀）：预览的 `task-active` 门此前**零覆盖**——
  // 把它变异掉（`if (false)`）一条用例都不红。它原本是 PG 独有的，合并之后落到两个引擎的
  // 共用路径上，按「改动自带测试」补上。判据：进程内还在跑时横幅必须说不可同步，
  // 否则用户点下去稳定 409（这正是当初给 PG 加这道门的理由）。
  test('A21 workflowSyncPreview：进程内仍在跑 → task-active，不给出可同步横幅', async () => {
    const ops = operations(harness)
    activeTaskIds.clear()
    const workflowId = await seedWorkflow(harness.db)
    const taskId = await seedTask(harness.db, { workflowId })

    activeTaskIds.add(taskId)
    const active = await ops.workflowSyncPreview(actorOf(OWNER), taskId)
    expect(active.reason, '进程内活跃 ⇒ 不可同步').toBe('task-active')
    expect(active.syncable).toBe(false)

    activeTaskIds.clear()
    const settled = await ops.workflowSyncPreview(actorOf(OWNER), taskId)
    expect(settled.reason, '进程退出后这道门必须让开——否则横幅永远不可同步').not.toBe('task-active')
  })

  // RFC-359 AC-1（plan §5hn 之后的盘点，第 7 刀）：`syncWorkflow` 前置门里的 `isActive`
  // 此前**零覆盖**（变异掉不红）——与第 6 刀预览那两道门同一类盲区：它原本只有 PG 有，
  // 而 A/B 结构里「一侧有、另一侧没有」的门两边都不进。按「改动自带测试」补。
  test('A23 syncWorkflow：进程内仍在跑 → 409 task-not-syncable', async () => {
    const ops = operations(harness)
    activeTaskIds.clear()
    const workflowId = await seedWorkflow(harness.db)
    const taskId = await seedTask(harness.db, {
      workflowId,
      worktreePath: join(APP_HOME, 'wt', 'live'),
    })

    activeTaskIds.add(taskId)
    expect(
      await code(
        ops.syncWorkflow({
          context: testTaskCommandContext(),
          actor: actorOf(OWNER),
          taskId,
          expectedVersion: 1,
        }),
      ),
      '进程内还在跑时改工作流定义会和正在跑的节点抢同一棵工作树',
    ).toBe('task-not-syncable')

    activeTaskIds.clear()
    expect(
      await code(
        ops.syncWorkflow({
          context: testTaskCommandContext(),
          actor: actorOf(OWNER),
          taskId,
          expectedVersion: 1,
        }),
      ),
      '进程退出后这道门必须让开——否则任务永远同步不了',
    ).not.toBe('task-not-syncable')
  })

  // 同上：非工作流任务那道门此前也是零覆盖（变异掉不红）。
  test('A22 workflowSyncPreview：非工作流任务（agent）不给同步横幅', async () => {
    const ops = operations(harness)
    activeTaskIds.clear()
    const agentTask = await seedTask(harness.db, { sourceAgentName: 'reviewer' })
    const preview = await ops.workflowSyncPreview(actorOf(OWNER), agentTask)
    expect(preview.reason, 'agent 任务没有可同步的工作流定义').toBe('workflow-deleted')
    expect(preview.syncable).toBe(false)
  })

  test('A19b delete：task-active 门，且它排在 task-internal 之后（两门同时失败时报 internal）', async () => {
    const ops = operations(harness)
    activeTaskIds.clear()

    const active = await seedTask(harness.db)
    activeTaskIds.add(active)
    expect(
      await code(ops.delete(active, testTaskCommandContext())),
      '终态但仍有活进程 → 先取消',
    ).toBe('task-active')

    // **两门同时失败**——这是唯一能观测到次序的那一格（没有它，把两道门对调的变异会
    // 静静绿过去；`diff` 那一刀实撞过同样的事）。判据：先报永久性的主因。
    const internalAndActive = await seedTask(harness.db, { spaceKind: 'internal' })
    activeTaskIds.add(internalAndActive)
    expect(
      await code(ops.delete(internalAndActive, testTaskCommandContext())),
      '框架内部是「永远不能直接删」，活进程只是「先取消再来」——先报前者',
    ).toBe('task-internal')

    activeTaskIds.clear()
  })

  test('A20 events：缺省 500 条 / 上限 1000 条（弱侧抬齐）', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    const runId = await seedRun(harness.db, taskId, { nodeId: WRITER })
    const total = 1_200
    const { nodeRunEvents } = tablesOf(harness.db)
    await harness.db.insert(nodeRunEvents).values(
      Array.from({ length: total }, (_unused, index) => ({
        id: index + 1,
        nodeRunId: runId,
        ts: index + 1,
        kind: 'text' as const,
        payload: `line-${index + 1}`,
      })),
    )

    // 缺省页：两侧都必须是 500（此前 PG 是 1000）。
    const first = await ops.events(taskId, runId, {})
    expect(first.events.length).toBe(500)
    expect(first.cursor).toBe(500)

    // 上限：调用方要 3000 条，两侧都只给 1000（此前 PG 上限是 5000，会一次给 1200 条）。
    const capped = await ops.events(taskId, runId, { limit: 3_000 })
    expect(capped.events.length).toBe(1_000)
    expect(capped.cursor).toBe(1_000)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// B 段 —— 实测分叉。**不是**弱侧欠账，是两台执行引擎结构不同的后果；钉住现状，
// 让将来任何一侧单方面改动都要先来改这里。
// ═════════════════════════════════════════════════════════════════════════════

describeEachProvider('rfc359-w7 task route · B 段实测分叉', (harness) => {
  // RFC-359 AC-1（第 13 刀）：**B 段已经没有一条按引擎分叉的断言了**——原来那句
  // `const isPostgresql = () => harness.capabilities.provider === 'postgresql'` 随最后一条
  // （B3 手动执行门）销账而删除。本段现在整段是「不许再分家」的锁：每条都对两个引擎断言
  // 同一个值，任何一侧单方面改动都要先来改这里。段名保留，好让历史读得出它曾经量的是什么。

  // **账已销**（RFC-359 AC-1，plan §5hn 之后的盘点第 4 刀）：访问门 + 成员四件两个引擎共用
  // `taskCollab` 那一份之后，下面两条从「实测分叉」变成「不许再分家」的锁。
  //
  // 原 B1：拒绝时的错误码。SQLite 走 `requireTaskOperator`（RFC-324 的观察者只读文案），
  // PG 自带一句泛化的 `not-task-member`。前端按 code 选提示语——对一个**确实是成员、只是
  // 只读**的人说「你不是成员」是错的答案，所以取 RFC-324 那一档。
  test('B1→A requireOperator 拒绝时两侧同一个错误码：观察者拿 RFC-324 只读文案', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    await seedMembers(harness.db, taskId, [{ userId: OBSERVER, role: 'observer' }])
    expect(
      await code(ops.requireOperator(actorOf(OBSERVER), taskId)),
      '观察者是成员、只是只读——文案必须说这件事，不能说「你不是成员」',
    ).toBe('task-observer-read-only')
  })

  // 原 B2：任务不存在时的门。SQLite 取不到行就**不判**、静默放行（靠路由随后自己 404），
  // PG 不存在即 404。两侧最终 HTTP 状态相同，但方法层面的契约不同——一道对不存在的 id
  // 说「行」的门，在别的调用方手里就是个谎。取 404 那一档。
  test('B2→A 任务不存在时两侧同一个契约：可见性门与操作权门都 404', async () => {
    const ops = operations(harness)
    expect(await code(ops.assertVisible(actorOf(STRANGER), 't_missing'))).toBe('task-not-found')
    expect(await code(ops.requireOperator(actorOf(STRANGER), 't_missing'))).toBe('task-not-found')
  })

  // **账已销**（RFC-359 AC-1 第 13 刀）：手动执行门两侧共用同一份实现之后，
  // 「工作流现在还在不在」这道判据两个引擎同一档。合并取的是强的那一半——
  // RFC-285 起 `tasks.workflow_id` 是软链，SQLite 那份本地实现用 `getWorkflow` 拿到 null
  // 就放行，于是同一个「工作流已被删」的任务在 SQLite 上能手动执行、在 PG 上 404。
  test('B3→A assertManualExecutionAllowed：工作流已不在时两侧同一档（404）', async () => {
    const ops = operations(harness)
    const workflowId = await seedWorkflow(harness.db)
    const taskId = await seedTask(harness.db, { workflowId })
    const { workflows } = tablesOf(harness.db)
    await harness.db.delete(workflows).where(eq(workflows.id, workflowId))
    expect(await code(ops.assertManualExecutionAllowed(actorOf(OWNER), taskId))).toBe(
      'workflow-not-found',
    )
  })

  // **账已销**（RFC-359 AC-1，plan §5hn 之后的盘点第 7 刀）：`syncWorkflow` 的七道前置门
  // 两个引擎共用 `assertTaskWorkflowSyncable` 之后，工作区判据也只剩一档。
  // 原来的分叉是：SQLite 只判 `worktreePath === ''`，一个已回收（pruned）但路径还在的任务
  // 会**穿过**这道门继续往下走、要到 resumeKick 才撞上；PG 在前置门就 409。
  // **取 PG 那一档**，判据与 `delete` 那一刀一致：工作区已回收是确定的「这条路走不通」，
  // 让它穿过去到 resumeKick 才报，错误来得更晚、现场更难读。
  test('B4→A syncWorkflow 的工作区判据两侧同一档：已回收的工作区在前置门就 409', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db, {
      worktreePath: join(APP_HOME, 'wt', 'pruned'),
    })
    await patchTaskFixture(harness.db, { id: taskId }, { workspacePrunedAt: Date.now() })
    expect(
      await code(
        ops.syncWorkflow({
          context: testTaskCommandContext(),
          actor: actorOf(OWNER),
          taskId,
          expectedVersion: 1,
        }),
      ),
      '合并前只有 PG 在前置门拦，SQLite 穿过去到 resumeKick 才报',
    ).toBe('worktree-missing')
  })

  // **账已销**（RFC-359 AC-1，第 9 刀）：`retry` 两个引擎共用一份实现之后，
  // `__repo_prep__` 这条路上的三道门（不可重试的状态 / 过期的准备行 / 任务已有工作树）
  // 随合并从退役那份移植进来。合并前 PG 只有一句「整条转交给 `RepositoryPreparationRetryCommand`」
  // （它自己只认最新那一行），于是点一条早已被取代的准备行也会照跑——**对一个已经准备好、
  // 工作树就在那儿的任务重做准备**。这条从 B 段（实测分叉）变成了相等断言。
  test('B5→A 过期的仓库准备行两侧同样被拒（三道门随合并补齐）', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db, { status: 'failed' })
    const stale = await seedRun(harness.db, taskId, {
      nodeId: REPO_PREP_NODE_ID,
      status: 'failed',
      retryIndex: 0,
    })
    await seedRun(harness.db, taskId, {
      nodeId: REPO_PREP_NODE_ID,
      status: 'done',
      retryIndex: 1,
    })
    expect(
      await code(
        ops.retry({
          context: testTaskCommandContext(),
          actor: actorOf(OWNER),
          taskId,
          nodeRunId: stale,
          cascade: false,
        }),
      ),
      '两个引擎都必须拒——合并前 PG 会照跑，等于对一个已准备好的任务重做准备',
    ).toBe('repo-prep-superseded')
  })

  // **账已销**（RFC-359 AC-1，plan §5hn 之后的盘点第 3 刀）：`get` 两个引擎共用
  // `loadTaskProjection` 之后，行投影的严格度也只剩一档。原来的分叉是：PG 走
  // `TaskSchema.parse`，枚举外的 `space_kind` 让整条详情 500；SQLite 走 `rowToTask`
  // 不解析，原样上线。epoch-2 将合法枚举纳入库级 CHECK；写入拒绝且原投影保持不变。
  // 这条从 B 段（实测分叉）变成了相等断言，留在这里作为「不许再分家」的锁。
  test('B6→A 任务行投影的严格度两侧同一档：枚举外的 space_kind 一律拒绝', async () => {
    const ops = operations(harness)
    const taskId = await seedTask(harness.db)
    // Epoch-2 rejects this retired storage shape before it can reach either read projection.
    await expect(
      patchTaskFixture(harness.db, { id: taskId }, { spaceKind: 'isolated' as 'local' }),
    ).rejects.toThrow()
    expect(await ops.get(taskId)).toMatchObject({ spaceKind: 'local' })
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// C 段 —— `TaskRouteLaunchOperations` 这一对。
//
// 这一对的 `launch` **驱不动**：它两侧各自要一整台启动机器（SQLite = `startExecution` →
// `startTask` / `startAgentTask` / `startWorkgroupTask` 加工作区物化 + git worktree；
// PG = `createRootTaskLaunchKernel` 的 `createRootLaunch`），落到磁盘和 git 上，
// 不是一个对拍能覆盖的面。端口上**判据型**的两个方法可以，而它们恰好就是这一对唯一自带
// 判据的部分——其余全是转发。
// ═════════════════════════════════════════════════════════════════════════════

describeEachProvider('rfc359-w7 task route launch · C 段可驱动面', (harness) => {
  test('C1 uploadLimits：两侧同一份配置解析（缺配置回同一组缺省值）', async () => {
    const launch = launchOperations(harness)
    expect(launch.agent.uploadLimits()).toEqual({ ...DEFAULT_UPLOAD_LIMITS })
  })

  test('C2 assertReplayVisible：owner / 成员 / tasks:read:all 放行，其余与不存在同形 404', async () => {
    const launch = launchOperations(harness)
    const taskId = await seedTask(harness.db)
    await seedMembers(harness.db, taskId, [{ userId: OBSERVER, role: 'observer' }])

    for (const arm of [launch.agent, launch.workgroup]) {
      expect(await code(arm.assertReplayVisible(actorOf(OWNER), taskId))).toBe('no-throw')
      // RFC-324 观察者也能看见 —— 重放读的是任务冻结的 `task_repos` 构成，判据同可见性。
      expect(await code(arm.assertReplayVisible(actorOf(OBSERVER), taskId))).toBe('no-throw')
      expect(
        await code(arm.assertReplayVisible(actorOf(STRANGER, ['tasks:read:all']), taskId)),
      ).toBe('no-throw')
      // RFC-248 H9：不可见与不存在同形，调用方不能靠错误码区分。
      expect(await code(arm.assertReplayVisible(actorOf(STRANGER), taskId))).toBe('task-not-found')
      expect(await code(arm.assertReplayVisible(actorOf(OWNER), 't_missing'))).toBe(
        'task-not-found',
      )
    }
  })
})

function repoRow(taskId: string, index: number): TaskRepoFixtureSpec {
  return {
    taskId,
    repoIndex: index,
    repoPath: `/tmp/aw-rfc359-w7/repo-${index}`,
    repoUrl: null,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    worktreePath: join(APP_HOME, 'worktrees', taskId, `repo-${index}`),
    mountPath: `repo-${index}`,
    subdir: '',
    readonly: false,
    baseCommit: null,
  }
}
