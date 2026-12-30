import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { testExecutionPermits } from './helpers/executionPermits'
import { createFileWorkspaceUploadContentFactory } from '@/modules/source-control/composition'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { withLocalRepositoryPreparation } from './helpers/sourceControlTaskPorts'
import { taskStatusWriter } from './helpers/taskStatusWriter'
import { workspaceMaintenanceForTest } from './helpers/workspaceMaintenance'
// RFC-395 II-pre：GC 改接生产 workspaceMaintenance，断言其回执及实际目录 / 行状态。

import {
  patchNodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
  workflowFixture,
  readTaskRepoFixtures,
  readNodeRunFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  launchTestTask as launchTestTaskProduction,
  type TestTaskLaunchOptions,
} from './helpers/productionTaskLaunch'
import { workspaceMaintenanceFilesystemForTest } from './helpers/workspaceMaintenance'
import { createTaskRouteWorkspaceParticipant } from '@/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant'
import { DrizzleNodeRunLifecyclePersistence } from '@/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
// RFC-287 T13（G7 核心）—— 仓库准备推迟到任务行落库之后。
//
// 用户可见的问题：今天物化发生在落行**之前**，于是「克隆超时 / 远端不可达 / 认证
// 失败」这类问题**不留任何记录**——点了启动，转半天圈，最后一个 HTTP 错误，任务
// 列表里什么都没有，没法看原因、没法重试。G7 的修法是：同步段只留「填错了立刻
// 告诉你」的校验，任务先落 `pending`（**不新增状态**），准备在后台推进，失败转
// `failed` 且 git 原文留在行上。
//
// 只有 JSON-body 启动走这条：multipart 要把上传物写进工作树、preCreated 是调用方
// 已建好的树，两者必须保持预物化语义（proposal §G7）。
//
// 这里测的是**真行为**：真起一个指向不可达地址的启动，看任务行是否留下来、状态
// 是否转 failed、错误里有没有 git 的原话，以及**墓碑有没有被误打**（AC-15：打了
// 就再也重试不了准备）。

import { describe, expect, test, beforeAll, afterAll } from 'bun:test'

import { createRetryEngine } from './helpers/retryEngine'
import { createResumeEngine } from './helpers/resumeEngine'
import ts from 'typescript'
import { eq } from 'drizzle-orm'
import { mkdtempSync, rmSync, writeFileSync, readFileSync as readSrc } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'

import { runGit } from '@/platform/execution/local/gitProcess'
import { rememberVolatileRepoUrl } from '@/modules/source-control/infrastructure/repositoryUrlSealing'
import { ulid } from 'ulid'
import { REPO_PREP_NODE_ID } from '@agent-workflow/shared'
import { startGitHttpRemote } from './helpers/gitHttpRemote'
import { seedRepoGroup } from './helpers/repoGroupFixture'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import {
  integrationTriggerOptions,
  scheduledTaskRuntime,
  withIntegrationTriggerResources,
} from './helpers/integrationTriggerResourceBinding'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '../src/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'
import { composeAgentLaunchResourceOperations } from '../src/modules/resource-catalog/composition/agentLaunchResources'
import { createAgentLaunchReservation } from '../src/modules/resource-catalog/application/agents/agentLaunchReservation'
import {
  composeAgentResourceIntegrity,
  composeDatabaseAgentResourceInventorySource,
} from '../src/modules/resource-catalog/composition/agentResourceIntegrity'
import { composeResourceCatalogFor } from '../src/modules/resource-catalog/composition/providerResourceCatalog'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import { composeStandaloneTaskDeletionEffects } from './helpers/standaloneTaskDeletionEffects'
import { createWorkflowExecutionQueries } from './helpers/executionResourceQueries'
import { TEST_MEMBER_ADMISSION } from './helpers/memberAdmission'
import { createAccountDirectoryReads } from './helpers/accountDirectoryReads'

import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
import { testTasksListRealtimeTopic } from './helpers/realtimeTopics'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'
import { composeTestIdentityAccess } from './helpers/identityAccessRuntime'
// RFC-359 AC-6：`TestTaskLaunchOptions.db` 放宽到中立句柄之后，这里**仍然要窄回 `DbClient`**——
// 本夹具驱动的是 SQLite 那台执行引擎（`composeTaskExecutionTestRuntime`，W5-T19f 的
// `sqlite-execution-engine` 那一类），它按定义只收 bun:sqlite 库。约束写在这里而不是靠强转，
// 于是「哪个夹具真的需要 SQLite」在类型上说得出口。
function withRealSchedulerDriver<T extends { readonly db: DbClient }>(
  deps: T,
): T & Pick<TestTaskLaunchOptions, 'schedulerDriver'> {
  return {
    ...deps,
    schedulerDriver: createTaskExecutionTestTopology({ db: deps.db, driver: 'real' })
      .schedulerDriver,
  }
}

/** Every start fixture in this file explicitly selects the real test topology. */
function launchTestTask(
  input: Parameters<typeof launchTestTaskProduction>[0],
  deps: Omit<TestTaskLaunchOptions, 'schedulerDriver'> & { readonly db: DbClient },
): ReturnType<typeof launchTestTaskProduction> {
  return launchTestTaskProduction(input, withRealSchedulerDriver(deps))
}

/**
 * 等任务落到终态。
 *
 * G7 之后仓库准备在**后台**推进（proposal §2：任务行先落 pending，克隆/物化在后台
 * 进行），所以 `await launchTestTask(...)` 返回时准备通常还没开始跑完——本文件里凡是断言
 * 「准备后的状态」的用例都必须先等它落定，否则读到的是占位态。
 *
 * 落定还包括执行归属已释放（或从没有过归属）：驱动先把任务行写成终态，之后才释放归属，而启动清扫只收归属已释放的
 * 任务（`listAutoResumeCandidates`）。只等任务行，机器慢时清扫会赶在释放之前，看不见这个任务（CI run 51637201227）。
 */
async function settle(db: DbClient, taskId: string, budgetMs = 60_000): Promise<void> {
  const { taskExecutionOwners } = tablesOf(db)
  const t0 = Date.now()
  for (;;) {
    const st = (await readTaskFixtures(db, { id: taskId }))[0]?.status
    const [owner] = await db
      .select({ state: taskExecutionOwners.state })
      .from(taskExecutionOwners)
      .where(eq(taskExecutionOwners.taskId, taskId))
    const terminal = st === 'failed' || st === 'done' || st === 'canceled'
    if (terminal && (owner === undefined || owner.state === 'released')) return
    if (Date.now() - t0 > budgetMs)
      throw new Error(
        `task ${taskId} never settled (status=${st}, owner=${owner?.state ?? 'none'})`,
      )
    await new Promise((r) => setTimeout(r, 50))
  }
}

/**
 * 本文件所有启动共用的**临时** app home。
 *
 * 为什么必须显式给：`deps.appHome` 缺省会回落到 `Paths.root`，而它只认
 * `AGENT_WORKFLOW_HOME` —— 只有 `scripts/test-backend-sharded.ts` 会设它。于是
 * `bun test <file>` 与 `bun run test:backend:serial`（CLAUDE.md 记的诊断入口）
 * 下，这些用例会往**用户真实的 `~/.agent-workflow`** 里克隆、留下
 * `repos/<hash>-nope.partial-<ulid>/` 和 `scratch/<ulid>/`，且无人清理。
 * 三轮门测试有效性自查实测：真实 home 里已攒了 13 个残留目录。
 * `setup.ts` 的泄漏守卫盯的是 cwd，看不到这里。
 */
// RFC-478：`services/task.ts` 退役，下面这些接线锁读的延后仓库准备原样迁入 task-execution 的 infrastructure。
const DEFERRED_PREPARATION = resolve(
  import.meta.dir,
  '..',
  'src',
  'modules',
  'task-execution',
  'infrastructure',
  'deferredRepositoryPreparation.ts',
)
// RFC-725: the stale-preparation reclaim's new home (source-control's local infrastructure).
const STALE_PREPARATION_RECLAIM = resolve(
  import.meta.dir,
  '..',
  'src',
  'modules',
  'source-control',
  'infrastructure',
  'local',
  'stalePreparationReclaim.ts',
)
const TEST_HOME = mkdtempSync(join(tmpdir(), 'aw-rfc287-t13-home-'))

// RFC-631: local HTTP git failure/hang stub replacing unroutable black-hole `10.255.255.1:9`.
// `/fail-503/*` returns real HTTP 503 (classified `retryable-network` by `gitFailureClass.ts`)
// so git fails in ~20ms; `/hang/*` holds connections until aborted or explicitly released.
let localFailServer: ReturnType<typeof Bun.serve> | null = null
const hangingRequests = new Map<string, Set<() => void>>()
const armedToggleTags = new Set<string>()

function ensureLocalFailServer(): ReturnType<typeof Bun.serve> {
  if (localFailServer !== null) return localFailServer
  localFailServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url)
      const hangMatch = /^\/hang\/([^/]+)\.git(?:\/|$)/.exec(pathname)
      const toggleMatch = /^\/toggle\/([^/]+)\.git(?:\/|$)/.exec(pathname)
      const tag =
        hangMatch?.[1] ??
        (toggleMatch && armedToggleTags.has(toggleMatch[1]!) ? toggleMatch[1]! : null)
      if (tag !== null) {
        return new Promise<Response>((resolveResponse) => {
          let settled = false
          let bucket = hangingRequests.get(tag)
          if (!bucket) {
            bucket = new Set()
            hangingRequests.set(tag, bucket)
          }
          const finish = () => {
            if (settled) return
            settled = true
            bucket!.delete(finish)
            resolveResponse(new Response('Service Unavailable\n', { status: 503 }))
          }
          bucket.add(finish)
          req.signal.addEventListener('abort', finish, { once: true })
        })
      }
      return new Response('Service Unavailable\n', { status: 503 })
    },
  })
  return localFailServer
}

function fail503Url(name = 'nope.git', credentials = ''): string {
  const port = ensureLocalFailServer().port
  return `http://${credentials}127.0.0.1:${port}/fail-503/${name}`
}

function hangUrl(tag: string): string {
  const port = ensureLocalFailServer().port
  return `http://127.0.0.1:${port}/hang/${tag}.git`
}

function toggleUrl(tag: string): string {
  const port = ensureLocalFailServer().port
  return `http://127.0.0.1:${port}/toggle/${tag}.git`
}

function armToggleHang(tag: string): void {
  armedToggleTags.add(tag)
}

function releaseHang(tag: string): void {
  armedToggleTags.delete(tag)
  const bucket = hangingRequests.get(tag)
  if (!bucket) return
  for (const finish of [...bucket]) finish()
}

function stopLocalFailServer(): void {
  armedToggleTags.clear()
  for (const bucket of hangingRequests.values()) {
    for (const finish of [...bucket]) finish()
  }
  hangingRequests.clear()
  if (localFailServer !== null) {
    localFailServer.stop(true)
    localFailServer = null
  }
}

// 最小合法定义——本用例测的是「准备阶段」，节点跑不跑无关紧要（准备失败时压根
// 到不了调度）。形状照 gettask-multi-repo 的现成夹具。
const WF_DEF = { $schema_version: 1, inputs: [], nodes: [], edges: [] } as const

async function seed(db: DbClient): Promise<{ workflowId: string; userId: string }> {
  const userId = 'u_' + ulid()
  const workflowId = ulid()
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id: userId,
    username: userId,
    email: `${userId}@example.test`,
    displayName: 'tester',
    gitName: 'tester',
    role: 'admin',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify(WF_DEF),
    ownerUserId: userId,
  })
  return { workflowId, userId }
}

/**
 * RFC-359 AC-1（第 9 刀）：`retry` 两个引擎合一后，`__repo_prep__` 的真重跑由
 * 共用实现经 `repositoryPreparationRetry` 端口触发；测试把合并前 `retryNode` 内部用的
 * 那同一份 deps 交进来（`tests/helpers/retryEngine.ts` 在给了 `resumeWith` 时会调
 * 真的 `retryRepositoryPreparation`）。
 */
const REPO_PREP_DEPS = (
  db: DbClient,
  actorUserId: string,
  cloneTimeoutMs = 1_000,
): TestTaskLaunchOptions =>
  withRealSchedulerDriver({
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    db,
    actorUserId,
    appHome: TEST_HOME,
    launchProvenance: { kind: 'direct-json' as const, initiator: 'manual' as const },
    cloneTimeoutMs,
    gitBaselineSyncWindowMs: 0,
  })

describe('RFC-287 T13 — 延后准备（G7 核心）', () => {
  let db: DbClient
  let workflowId: string
  let userId: string

  beforeAll(async () => {
    await startGitHttpRemote()
    db = createInMemoryDb()
    const s = await seed(db)
    workflowId = s.workflowId
    userId = s.userId
  })

  test('准备失败时**任务行仍然留下来**，状态 failed 且 git 原文可见', async () => {
    const task = await launchTestTask(
      {
        workflowId,
        name: 'deferred-fail',
        // 本地 HTTP 503 桩：真实 git clone 必然失败，且失败发生在「落行之后」。
        repoUrl: fail503Url(),
        inputs: {},
      } as never,
      {
        db,
        actorUserId: userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 3_000,
        // 本用例验「失败留痕」而非重试——关掉 G6 窗口，否则会先退避重试满 60s。
        gitBaselineSyncWindowMs: 0,
      } as never,
    )

    await settle(db, task.id)
    const { nodeRuns } = tablesOf(db)
    const row = (await readTaskFixtures(db, { id: task.id }))[0]
    // ① 行必须存在——这正是 G7 相对现状的核心差别（现状：什么都不留）。
    expect(row).toBeDefined()
    expect(row?.status).toBe('failed')
    // ② 失败原因要能看到 git 说了什么，而不是一句「启动失败」。
    expect(String(row?.errorMessage ?? '') + String(row?.errorSummary ?? '')).toMatch(
      /repo preparation failed|clone|fatal|unable|timed out/i,
    )
    // ③ AC-15：**不得**打墓碑——打了 retryNode 就再也 CAS 不回 pending，
    //    「重试准备仓库」这条 G7 核心语义直接失效。
    expect(row?.workspacePrunedAt ?? null).toBeNull()

    // ④ 合成 `__repo_prep__` 行必须在，且失败原因落在它身上——没有这一行，
    //    用户看到的就是一个「pending 很久然后 failed」的任务，不知道卡在哪、
    //    也没有可点重试的对象（重试复用 retryNode，作用在这一行上）。
    const prepRuns = await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
    const prep = prepRuns.find((r) => r.nodeId === REPO_PREP_NODE_ID)
    expect(prep, '缺少 __repo_prep__ 合成行').toBeDefined()
    expect(prep?.status).toBe('failed')
    expect(String(prep?.errorMessage ?? '')).toMatch(/timed out|clone|fatal|unable/i)
  }, 60_000)

  test('准备成功后原子回填双仓行与 tasks 首仓兼容投影', async () => {
    const db2 = createInMemoryDb()
    const s = await seed(db2)
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc287-deferred-home-'))
    const sourceRepos = [
      mkdtempSync(join(tmpdir(), 'aw-rfc287-deferred-repo-a-')),
      mkdtempSync(join(tmpdir(), 'aw-rfc287-deferred-repo-b-')),
    ]

    try {
      for (const [index, repoPath] of sourceRepos.entries()) {
        await runGit(repoPath, ['init', '-q', '-b', 'main'])
        await runGit(repoPath, ['config', 'user.email', 'test@example.com'])
        await runGit(repoPath, ['config', 'user.name', 'Test'])
        writeFileSync(join(repoPath, 'README.md'), `# repo ${index}\n`)
        await runGit(repoPath, ['add', '.'])
        await runGit(repoPath, ['commit', '-q', '-m', 'init'])
      }

      const repoGroupId = await seedRepoGroup(db2, appHome, sourceRepos, {
        mountPaths: ['', 'vendor/sdk'],
        name: `deferred-group-${ulid()}`,
      })
      const task = await launchTestTask(
        {
          workflowId: s.workflowId,
          name: 'deferred-success',
          repoGroupId,
          inputs: {},
        } as never,
        {
          db: db2,
          appHome,
          actorUserId: s.userId,
          launchProvenance: { kind: 'direct-json', initiator: 'manual' },
          deferRepoPreparation: true,
          gitBaselineSyncWindowMs: 0,
          awaitScheduler: true,
        } as never,
      )

      expect(task.status).toBe('done')
      const { nodeRuns } = tablesOf(db2)
      const taskRow = (await readTaskFixtures(db2, { id: task.id }))[0]!
      const repoRows = await readTaskRepoFixtures(
        db2,
        { taskId: task.id },
        { orderBy: [{ field: 'repoIndex', direction: 'asc' }] },
      )

      expect(repoRows).toHaveLength(2)
      expect(taskRow.repoCount).toBe(2)
      expect(taskRow.spaceKind).toBe('remote')
      expect(taskRow.worktreePath).not.toBe('')

      // RFC-066：tasks 的兼容列必须逐字镜像 task_repos[0]。这组断言同时锁住
      // RFC-024 详情页的远端 URL 与 RFC-248 列表/详情的双仓计数。
      const head = repoRows[0]!
      expect(taskRow.repoPath).toBe(head.repoPath)
      expect(taskRow.repoUrl).toBe(head.repoUrl)
      expect(taskRow.repoUrl).toMatch(/^http:\/\/127\.0\.0\.1:/)
      expect(taskRow.cachedRepoId).toBe(head.cachedRepoId)
      expect(taskRow.cachedRepoId).not.toBeNull()
      expect(taskRow.baseBranch).toBe(head.baseBranch)
      expect(taskRow.branch).toBe(head.branch)
      expect(taskRow.baseCommit).toBe(head.baseCommit)
      expect(taskRow.worktreePath).toBe(head.worktreePath)

      const prepRuns = await db2.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
      const prep = prepRuns.find((run) => run.nodeId === REPO_PREP_NODE_ID)
      expect(prep?.status).toBe('done')
    } finally {
      rmSync(appHome, { recursive: true, force: true })
      for (const repoPath of sourceRepos) rmSync(repoPath, { recursive: true, force: true })
    }
  }, 60_000)

  test('默认（不开开关）逐字维持旧行为：预物化，失败不落行', async () => {
    let threw = false
    try {
      await launchTestTask(
        {
          workflowId,
          name: 'eager',
          repoUrl: fail503Url(),
          inputs: {},
        } as never,
        {
          db,
          actorUserId: userId,
          appHome: TEST_HOME,
          launchProvenance: { kind: 'direct-json', initiator: 'manual' },
          cloneTimeoutMs: 3_000,
          gitBaselineSyncWindowMs: 0,
        } as never,
      )
    } catch {
      threw = true
    }
    const { nodeRuns } = tablesOf(db)
    // 旧路径：物化在落行之前，失败直接抛给 HTTP（或落一条 failed 行）——
    // 无论哪种，都**不是**本 RFC 要改的对象；这里只锁「开关默认关闭时不变」。
    const rows = await readTaskFixtures(db)
    const eager = rows.find((r) => r.name === 'eager')
    // ⚠️ 原断言是 `expect(threw || eager !== undefined).toBe(true)` —— **恒真**：
    // 抛了为真，没抛就必然有行，二者必居其一。把 `deps.deferRepoPreparation === true`
    // 改成 `!== false`（即延后准备变成默认，正是本用例声称要防的回归）它照样全绿。
    //
    // 真正有判别力的是：**不开开关的启动不得产生 `__repo_prep__` 合成行**。那条行
    // 是延后准备独有的产物，走老路径的任务身上根本不该出现。
    if (eager !== undefined) {
      const prepRuns = (
        await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, eager.id))
      ).filter((r) => r.nodeId === REPO_PREP_NODE_ID)
      expect(prepRuns.length, '不开开关时不得走延后准备（不该有 __repo_prep__ 行）').toBe(0)
    } else {
      // 老路径的另一种收场：物化在落行之前失败，直接抛给调用方、不留任务行。
      expect(threw, '既没抛也没落行 —— 两条老路径都不成立').toBe(true)
    }
  }, 60_000)
})

// RFC-287 T13（G7）—— 准备期间的**孤儿回收豁免**。
//
// 这条不是「顺手加的」，是实测查出来的一个真风险：`__repo_prep__` 行没有 pid
// （准备由 launchTestTask 协程驱动、不 spawn 子进程）、没有子行、也不是 wrapper。而
// 周期孤儿回收器在 Codex 设计门 P1-1 之后**不再保守判活**——「无驱动」直接判死。
// 若无豁免，一个跑几分钟的大仓克隆会被中途回收，随后撞终态守卫、失败整个任务。
//
// 豁免来自 `activeTasks`：回收器最外层就 `if (hasDriver(taskId)) continue`，而
// G7 把 AbortController 的注册挪到了**准备开始之前**（同一刀里做的，理由是用户
// 在「正在准备仓库」阶段点取消要取消得到东西）。两件事因此共用同一个前提。
//
// 本测试锁的就是这个前提：注册时机一旦被挪回准备之后，长克隆会被误收。

describe('RFC-287 T13 — 准备期间不被孤儿回收器误收', () => {
  test('TaskDriveCoordinator 在准备开始之前完成 attach（回收器据此判活）', () => {
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'drive',
        'taskDriveCoordinator.ts',
      ),
      'utf8',
    )
    const attach = src.indexOf('const attached = await this.options.lifecycle.attach({')
    const startDrive = src.indexOf('const completion = this.driveAttached(')
    const prepare = src.indexOf('await this.options.repositoryPreparation.run(context)')
    const engine = src.indexOf('await this.options.engineOrchestrator.drive(context)')
    expect(attach, 'coordinator 必须 attach driver').toBeGreaterThan(-1)
    expect(startDrive, 'attach 后必须进入受控 drive').toBeGreaterThan(attach)
    expect(prepare, '受控 drive 必须执行 repository preparation').toBeGreaterThan(startDrive)
    expect(engine, 'engine 必须在 preparation ready 后执行').toBeGreaterThan(prepare)
  })

  test('回收器确实以 activeTasks 为豁免依据（判活单点未被绕过）', () => {
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'infrastructure',
        'local',
        'deadRunReconcile.ts',
      ),
      'utf8',
    )
    // 三处清扫各有一道豁免，存在性断言只要活一处就算过（五轮门自查实测：只反转第一处
    // 或只删掉第一处，用例照样绿——而任何一路丢掉豁免，准备窗口里的任务就会被误收）。
    // 按**基数**锁。RFC-747：两处按任务的清扫改成逐个任务各做各的函数，豁免在那里是 `return`。
    expect(
      [...src.matchAll(/if \(hasDriver\(taskId\)\) (?:continue|return)/g)],
      'orphanReconcile 的三处清扫都必须有驱动豁免',
    ).toHaveLength(3)
  })
})

// RFC-287 T13（G7 / AC-11）—— 重试 `__repo_prep__` = 重跑准备，复用既有 retryNode。
//
// 用户拍板过的语义：「重试就是重试当前状态，当前状态就是在准备仓库，那就重试准备
// 仓库」。做法上刻意**不造第二套重试**：合成行就是一条普通 node_run，点它的重试
// 走的还是 retryNode。本测试验的是这条路真的通——而不是「看起来应该通」。
describe('RFC-287 T13 — 重试准备（AC-11）', () => {
  test('准备失败后，__repo_prep__ 行可被 retryNode 接受（不被前置门挡掉）', async () => {
    const db2 = createInMemoryDb()
    const s = await seed(db2)
    const task = await launchTestTask(
      {
        workflowId: s.workflowId,
        name: 'retry-prep',
        repoUrl: fail503Url(),
        inputs: {},
      } as never,
      {
        db: db2,
        actorUserId: s.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 3_000,
        // 本用例验「失败留痕」而非重试——关掉 G6 窗口，否则会先退避重试满 60s。
        gitBaselineSyncWindowMs: 0,
      } as never,
    )
    // G7：launchTestTask 立刻返回，准备在后台推进——合成的 `__repo_prep__` 行是后台第一步铸的。
    // RFC-359 起 node run 的铸造走统一写事务（在新的事件循环任务里开始），这一行比 launchTestTask
    // 的返回晚一个宏任务落库；这里等它出现，而不是把「返回时已存在」当成契约。
    const prep = await (async () => {
      const t0 = Date.now()
      for (;;) {
        const runs = await readNodeRunFixtures(db2, { taskId: task.id })
        const row = runs.find((r) => r.nodeId === REPO_PREP_NODE_ID)
        if (row !== undefined) return row
        if (Date.now() - t0 > 10_000) return undefined
        await new Promise((r) => setTimeout(r, 25))
      }
    })()
    expect(prep).toBeDefined()

    // 前置门必须放行：任务已 failed（非 pending/running）、调度器已解绑
    // （准备失败那条路径 activeTasks.delete 过）。这两条是 retryNode 的硬门，
    // 任一不满足都会 409——那样「重试准备」就成了一句空话。
    let rejected: string | null = null
    try {
      await createRetryEngine(db2, {
        appHome: TEST_HOME,
        resumeWith: REPO_PREP_DEPS(db2, s.userId, 3_000),
      }).retry({
        taskId: task.id,
        nodeRunId: prep!.id,
        cascade: false,
      })
    } catch (err) {
      rejected = err instanceof Error ? err.message : String(err)
    }
    // 不要求重试**成功**（远端仍然不可达，注定再失败一次）——要求的是它
    // **没有被前置门拒之门外**：拒绝信息里不得出现 still-running 一类。
    expect(rejected ?? '').not.toMatch(/still-running|not found/i)
  }, 90_000)
})

// RFC-287 G6 —— 基线同步的窗口化重试。
//
// 交付的是「抖动不再直接打挂启动」：网络类失败在总容忍窗口内退避重试；鉴权 /
// 仓库不存在 / 无权限**不占窗口**，立刻失败。用总窗口而非固定次数，因为用户关心
// 的是「最多等多久」，不是「重试几次」。
describe('RFC-287 G6 — 基线同步窗口化重试', () => {
  // T14 改测法：原版测的是 `await launchTestTask(...)` 的**阻塞时长**——那恰恰是 G7 要
  // 消灭的行为（proposal §2 G7：任务行先落 pending，克隆/物化在后台推进）。启动
  // 异步化之后 launchTestTask 立刻返回，原断言必然失效；更要命的是，只要它还在，就等于
  // 把「启动接口同步阻塞」这个缺陷锁成了契约。
  //
  // 改成测**准备本身**耗多久：窗口大 ⇒ 任务更晚落 failed。这才是 G6 的语义，且与
  // 启动是同步还是异步无关。
  async function msUntilTerminal(db: DbClient, taskId: string): Promise<number> {
    const t0 = Date.now()
    for (;;) {
      const row = (await readTaskFixtures(db, { id: taskId }))[0]
      const st = row?.status
      if (st === 'failed' || st === 'done' || st === 'canceled') return Date.now() - t0
      if (Date.now() - t0 > 60_000) throw new Error(`task ${taskId} never settled`)
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  test('网络类失败会占用窗口（窗口越大，准备越晚收场）', async () => {
    const db3 = createInMemoryDb()
    const s = await seed(db3)
    const launch = async (windowMs: number, name: string): Promise<number> => {
      const task = await launchTestTask(
        {
          workflowId: s.workflowId,
          name,
          // 本地 HTTP 503 桩 ⇒ 真实 git 报错 503 ⇒ 分类为 retryable-network。
          repoUrl: fail503Url(),
          inputs: {},
        } as never,
        {
          db: db3,
          actorUserId: s.userId,
          appHome: TEST_HOME,
          launchProvenance: { kind: 'direct-json', initiator: 'manual' },
          deferRepoPreparation: true,
          cloneTimeoutMs: 1_000,
          gitBaselineSyncWindowMs: windowMs,
        } as never,
      )
      return await msUntilTerminal(db3, task.id)
    }
    const noWindow = await launch(0, 'g6-nowindow')
    const withWindow = await launch(4_000, 'g6-window')
    expect(withWindow).toBeGreaterThan(noWindow + 1_500)
  }, 90_000)

  // G7 的核心可观察行为：启动接口**不再**等工作树。
  test('G7：延后准备的启动立刻返回 pending 行，不等克隆完成', async () => {
    const dbA = createInMemoryDb()
    const s = await seed(dbA)
    const t0 = Date.now()
    try {
      const task = await launchTestTask(
        {
          workflowId: s.workflowId,
          name: 'g7-async',
          // 可控挂起桩：真同步等待会卡住直到释放/超时。
          repoUrl: hangUrl('g7-async'),
          inputs: {},
        } as never,
        {
          db: dbA,
          actorUserId: s.userId,
          appHome: TEST_HOME,
          launchProvenance: { kind: 'direct-json', initiator: 'manual' },
          deferRepoPreparation: true,
          cloneTimeoutMs: 3_000,
          gitBaselineSyncWindowMs: 0,
        } as never,
      )
      const elapsed = Date.now() - t0
      // 返回必须**远快于**准备本身。给 1.5s 余量：真同步的话至少 3s 起步。
      expect(elapsed).toBeLessThan(1_500)
      // 返回的是尚未准备的占位态——AC-10 把不变量从「有任务行就有工作树」改成
      // 「`__repo_prep__` 行 done 之后才有工作树」，正是为了这一刻。
      expect(task.status).toBe('pending')
      expect(task.worktreePath).toBe('')
      // 断言完非阻塞返回后立即释放挂起，快速落到 failed。
      releaseHang('g7-async')
      // 而准备确实在后台推进，并最终把任务落到 failed（远端不可达）。
      await msUntilTerminal(dbA, task.id)
      const { nodeRuns } = tablesOf(dbA)
      const after = (await readTaskFixtures(dbA, { id: task.id }))[0]
      expect(after?.status).toBe('failed')
      const prep = (await dbA.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))).find(
        (r) => r.nodeId === REPO_PREP_NODE_ID,
      )
      expect(prep?.status).toBe('failed')
    } finally {
      releaseHang('g7-async')
    }
  }, 90_000)

  test('窗口耗尽后仍按失败收场，且原因不被重试吞掉', async () => {
    const db4 = createInMemoryDb()
    const s = await seed(db4)
    const task = await launchTestTask(
      {
        workflowId: s.workflowId,
        name: 'g6-exhaust',
        repoUrl: fail503Url(),
        inputs: {},
      } as never,
      {
        db: db4,
        actorUserId: s.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 1_000,
        gitBaselineSyncWindowMs: 1_500,
      } as never,
    )
    await settle(db4, task.id)
    const row = (await readTaskFixtures(db4, { id: task.id }))[0]
    expect(row?.status).toBe('failed')
    expect(String(row?.errorMessage ?? '')).toMatch(/timed out|connect|clone|fatal/i)
  }, 90_000)
})

// 「鉴权不占窗口」在真行为层不好造（需要一个会拒绝鉴权的真实远端），故在**接线层**
// 锁：准备段必须以 `isRetryableGitFailure` 为唯一放行判据，且判在窗口检查之前。
// 删掉它 = 所有失败都进窗口，鉴权失败要白等满 60 秒才报「你没权限」。
describe('RFC-287 G6 — 只有网络类占窗口（接线锁）', () => {
  test('重试判据是 isRetryableGitFailure，且在窗口检查之前', () => {
    const src = readSrc(DEFERRED_PREPARATION, 'utf8')
    // T14 改锚：准备段已从 startTaskImpl 的函数体提成模块级
    // `runDeferredRepoPreparation`——AC-11 的「重试准备」要走**同一份**实现，抄第二套
    // 的话这段里的窗口重试、两种失败形态、回填同事务、租约换真会各自走散。锁的语义
    // 不变（判据先于窗口），只是射程跟着结构挪到新函数体内。
    const fnStart = src.indexOf('async function runDeferredRepoPreparation(')
    expect(fnStart, '准备段应已收敛为单一实现').toBeGreaterThan(-1)
    const body = src.slice(fnStart, src.indexOf('\n}\n', fnStart))
    const guard = body.indexOf('isRetryableGitFailure(prepared.earlyError)')
    const window = body.indexOf('windowDeadline - Date.now()')
    expect(guard, '准备段必须以 isRetryableGitFailure 决定是否重试').toBeGreaterThan(-1)
    expect(window).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(window)
  })

  test('git 输出被强制 C locale（否则分类器在中文环境全灭）', () => {
    // RFC-591: the non-interactive git environment moved with runGit into platform's execution layer.
    const src = readSrc(
      resolve(import.meta.dir, '..', 'src', 'platform', 'execution', 'local', 'gitProcess.ts'),
      'utf8',
    )
    expect(src).toMatch(/LC_ALL: 'C'/)
    expect(src).toMatch(/LANG: 'C'/)
  })
})

// RFC-287 实现门自审补 —— scratch 启动**不走**延后准备。
//
// 为什么：临时空间没有远端要克隆，G7 要解决的「拉不动远端时什么都不留」在它身上
// 根本不存在，延后零收益。而占位行必须先认领一个 spaceKind，写 'remote' 对 scratch
// 就是错的，直到回填才纠正。今天下游恰好不敏感（gc 只处理终态任务、taskDelete 的
// 分支不涉及），但那是运气不是保证——任何将来按 spaceKind 分流的非终态读点都会
// 踩中这段窗口。
describe('RFC-287 — scratch 启动排除在延后准备之外', () => {
  test('开着 deferRepoPreparation 时，scratch 任务仍立刻拿到正确的 spaceKind', async () => {
    const db5 = createInMemoryDb()
    const s = await seed(db5)
    const task = await launchTestTask(
      {
        workflowId: s.workflowId,
        name: 'scratch-not-deferred',
        scratch: true,
        inputs: {},
      } as never,
      {
        db: db5,
        actorUserId: s.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        // 开关开着——但 scratch 必须绕开它。
        deferRepoPreparation: true,
      } as never,
    )
    const { nodeRuns } = tablesOf(db5)
    const row = (await readTaskFixtures(db5, { id: task.id }))[0]
    // 关键断言：spaceKind 必须是 'scratch'，绝不能是占位的 'remote'。
    expect(row?.spaceKind).toBe('scratch')
    // 且工作区立刻可用（预物化语义保住）。
    expect(row?.worktreePath ?? '').not.toBe('')
    // 不该有 __repo_prep__ 合成行——它压根没走延后那条路。
    const runs = await db5.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
    expect(runs.find((r) => r.nodeId === REPO_PREP_NODE_ID)).toBeUndefined()
  }, 60_000)
})

// RFC-287 G7 / AC-11 + AC-16 —— 重试「准备仓库」。
//
// 修复前 `retryNode` 完全不认识合成的 `__repo_prep__` 行：它被当成普通工作流节点，
// 铸个 placeholder 就交给 `runTask`，而 runTask 只驱动快照内的节点——空 scope 直接
// 收尾，**把任务标成 done**。于是「重试准备」的实际效果是：一个没有工作树、没有
// task_repos 的任务变成成功。那不是功能缺失，是会造出坏数据。（T14 实现门实测。）
//
// AC-11 要求重试作用于任务**当前所处阶段**，所以准备行走自己的路径：重建来源 →
// CAS 回 pending → 重跑同一份准备实现。来源能重建的前提是 `cachedRepoId` 在占位
// **之前**就已落定（tasks.repo_url 按设计脱敏、不可驱动 relaunch）。
describe('RFC-287 AC-11/AC-16 — 重试准备仓库', () => {
  async function launchFailingPrep(
    db: DbClient,
    s: { workflowId: string; userId: string },
    name: string,
  ): Promise<string> {
    const task = await launchTestTask(
      {
        workflowId: s.workflowId,
        name,
        repoUrl: fail503Url(),
        inputs: {},
      } as never,
      {
        db,
        actorUserId: s.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 1_000,
        gitBaselineSyncWindowMs: 0,
      } as never,
    )
    await settle(db, task.id)
    return task.id
  }

  // exact-SHA CI（git-protocols e2e）抓到的：占位行没存 repoUrl，于是 201 响应里
  // `task.repoUrl` 为空。这不只是测试问题——准备窗口内以及准备失败之后，任务详情
  // 完全看不到仓库地址：用户既不知道自己在等哪个仓，失败后也无从判断是不是地址
  // 填错了。请求里本来就有 URL，落库前按既有规则脱敏即可（RFC-054 W3-4：repo_url
  // 存脱敏形，只用于显示、不能驱动 relaunch）。
  test('占位行必须带上（脱敏的）repoUrl，否则准备期间看不到自己在等哪个仓', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const task = await launchTestTask(
      {
        workflowId: s.workflowId,
        name: 'ac10-repourl',
        repoUrl: fail503Url('nope.git', 'u:secret@'),
        inputs: {},
      } as never,
      {
        db,
        actorUserId: s.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 1_000,
        gitBaselineSyncWindowMs: 0,
      } as never,
    )
    // 201 那一刻就要有——不能等准备完成才出现。
    expect(task.repoUrl ?? '').not.toBe('')
    // 且必须是脱敏形：凭据绝不能出现在这一列上。
    expect(task.repoUrl ?? '').not.toContain('secret')
    expect(task.repoUrl ?? '').toContain('***')
    // 准备失败之后依然留着（失败任务同样要能看出是哪个仓）。
    await settle(db, task.id)
    const row = (await readTaskFixtures(db, { id: task.id }))[0]
    expect(row?.status).toBe('failed')
    expect(row?.repoUrl ?? '').not.toBe('')
    expect(row?.repoUrl ?? '').not.toContain('secret')
  }, 90_000)

  test('占位行必须已带 cachedRepoId（否则重试无从重建来源）', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep(db, s, 'ac11-identity')
    const { cachedRepos } = tablesOf(db)
    const row = (await readTaskFixtures(db, { id }))[0]
    // 这一条是 AC-11 的地基：身份在**克隆之前**就落定了，所以哪怕克隆从未成功，
    // 来源依然找得回来。
    expect(row?.cachedRepoId ?? '').not.toBe('')
    // 而且它指向一个真实存在的 cached_repos 行。
    const cached = await db.select().from(cachedRepos).where(eq(cachedRepos.id, row!.cachedRepoId!))
    expect(cached.length).toBe(1)
    // 该行以 last_fetched_at=0 标记「尚未取回内容」——这个哨兵同时让它不被后台保鲜
    // 选中、并让冷路径领养而不是删掉重建。
    expect(cached[0]?.lastFetchedAt).toBe(0)
  }, 90_000)

  test('重试准备行 = 重跑准备，绝不把任务静默标成 done', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep(db, s, 'ac11-retry')
    const { nodeRuns } = tablesOf(db)
    const prep = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, id))).find(
      (r) => r.nodeId === REPO_PREP_NODE_ID,
    )
    expect(prep?.status).toBe('failed')

    await createRetryEngine(db, {
      appHome: TEST_HOME,
      resumeWith: REPO_PREP_DEPS(db, s.userId),
    }).retry({
      taskId: id,
      nodeRunId: prep!.id,
      cascade: false,
    })
    await settle(db, id)
    const after = (await readTaskFixtures(db, { id }))[0]
    // 远端仍不可达 ⇒ 必然再失败一次。**关键是它不能是 done**：那正是修复前的坏行为。
    expect(after?.status).not.toBe('done')
    expect(after?.status).toBe('failed')
    // 而且确实重跑过准备——工作树仍然没有（不是「假装成功」）。
    expect(after?.worktreePath ?? '').toBe('')

    // ⚠️ 上面三条**在重试之前就已经全部成立**（launchFailingPrep 已经 settle 成
    // failed 且无工作树），所以它们区分不了「重跑了准备又失败一次」与「retryNode
    // 什么都没做」——把 retryRepoPreparation 换成裸 return 时它们照样全绿（二轮
    // 门自查实测）。真正有判别力的是**准备行的条数**：每跑一次准备都会
    // `mintNodeRun(REPO_PREP_NODE_ID)`，所以重跑过就必然从 1 变 2。
    const prepRunsAfter = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, id))).filter(
      (r) => r.nodeId === REPO_PREP_NODE_ID,
    )
    expect(prepRunsAfter.length, '重试必须真的重跑准备（应铸出第二条准备行）').toBe(2)
  }, 120_000)

  test('AC-16：对 done 的准备行重试被拒（不得对已有工作树的任务再物化）', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep(db, s, 'ac16-done')
    const { nodeRuns } = tablesOf(db)
    const prep = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, id))).find(
      (r) => r.nodeId === REPO_PREP_NODE_ID,
    )
    // 把准备行改成 done 模拟「已准备好的任务」。
    await patchNodeRunFixture(db, { id: prep!.id }, { status: 'done' })
    let msg = ''
    try {
      await createRetryEngine(db, {
        appHome: TEST_HOME,
        resumeWith: REPO_PREP_DEPS(db, s.userId),
      }).retry({
        taskId: id,
        nodeRunId: prep!.id,
        cascade: false,
      })
    } catch (err) {
      // ⚠️ 判据必须是 `.code`：DomainError / ValidationError 把错误码放在 `.code`，
      // **message 里一个字都没有**。三轮门测试有效性自查实证：按 message 写的
      // `not.toMatch(/repo-prep-source-unavailable/i)` 是**空断言**——把
      // retryRepoPreparation 改成无条件抛该码，用例照样全绿；而按 message 写的
      // 正面断言只能匹配到英文散文那一支，改个措辞就误红。
      msg = (err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err))
    }
    expect(msg).toBe('repo-prep-not-retryable')
  }, 90_000)

  // daemon 在准备窗口内重启时，boot reap 把任务翻 interrupted、把 running 的准备行
  // mark-interrupted。判据若只认 `failed`，这类任务会**永久不可恢复**：resume 撞
  // `existsSync('')` 得 410（且文案错误归因成「工作区已被 GC 回收」）、本重试撞 409、
  // 前端仍劝「另起任务」；开了 autoResumeOnBoot 还会每次 boot 吃一个 410 直到熔断。
  // 唯一出路变成删任务重开。（T14 第二轮门实测。）
  // 二轮实现门 B-F3：以 `cachedRepoId` 启动是**公开支持**的路径（RFC-204 之后公开面
  // 传的就是它而不是 URL）。占位时若不把它落进 tasks.cached_repo_id，准备失败后点
  // 「重试准备」会撞 `repo-prep-source-unavailable`——AC-11 对这条路完全失效。
  test('以 cachedRepoId 启动时，占位行同样带上来源（否则 AC-11 对这条路失效）', async () => {
    const db = createInMemoryDb()
    const s2 = await seed(db)
    const cachedId = ulid()
    const now = Date.now()
    const { cachedRepos, nodeRuns } = tablesOf(db)
    insertOne(db, cachedRepos, {
      id: cachedId,
      urlHash: 'bf3hash',
      urlRedacted: fail503Url(),
      urlEnc: null,
      localPath: '/tmp/aw-bf3-mirror',
      lastFetchedAt: 0,
      createdAt: now,
    })
    const task = await launchTestTask(
      { workflowId: s2.workflowId, name: 'bf3', cachedRepoId: cachedId, inputs: {} } as never,
      {
        db,
        actorUserId: s2.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 1_000,
        gitBaselineSyncWindowMs: 0,
      } as never,
    )
    expect(task.cachedRepoId, '占位行必须带上 cachedRepoId').toBe(cachedId)
    await settle(db, task.id)
    // 重试不得因「无可重建来源」被拒。
    const prep = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))).find(
      (r) => r.nodeId === REPO_PREP_NODE_ID,
    )
    let msg = ''
    try {
      await createRetryEngine(db, {
        appHome: TEST_HOME,
        resumeWith: REPO_PREP_DEPS(db, s2.userId),
      }).retry({
        taskId: task.id,
        nodeRunId: prep!.id,
        cascade: false,
      })
    } catch (err) {
      // ⚠️ 判据必须是 `.code`：DomainError / ValidationError 把错误码放在 `.code`，
      // **message 里一个字都没有**。三轮门测试有效性自查实证：按 message 写的
      // `not.toMatch(/repo-prep-source-unavailable/i)` 是**空断言**——把
      // retryRepoPreparation 改成无条件抛该码，用例照样全绿；而按 message 写的
      // 正面断言只能匹配到英文散文那一支，改个措辞就误红。
      msg = (err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err))
    }
    expect(msg).not.toBe('repo-prep-source-unavailable')
  }, 120_000)

  test('AC-16 反面：interrupted 的准备行必须可重试（否则 daemon 重启 = 任务报废）', async () => {
    const db = createInMemoryDb()
    const s2 = await seed(db)
    const id = await launchFailingPrep(db, s2, 'ac16-interrupted')
    const { nodeRuns } = tablesOf(db)
    const prep = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, id))).find(
      (r) => r.nodeId === REPO_PREP_NODE_ID,
    )
    // 模拟 boot reap 的处置：任务与准备行都落 interrupted。
    await patchNodeRunFixture(db, { id: prep!.id }, { status: 'interrupted' })
    await patchTaskFixture(db, { id }, { status: 'interrupted' })

    let msg = ''
    try {
      await createRetryEngine(db, {
        appHome: TEST_HOME,
        resumeWith: REPO_PREP_DEPS(db, s2.userId),
      }).retry({
        taskId: id,
        nodeRunId: prep!.id,
        cascade: false,
      })
    } catch (err) {
      // ⚠️ 判据必须是 `.code`：DomainError / ValidationError 把错误码放在 `.code`，
      // **message 里一个字都没有**。三轮门测试有效性自查实证：按 message 写的
      // `not.toMatch(/repo-prep-source-unavailable/i)` 是**空断言**——把
      // retryRepoPreparation 改成无条件抛该码，用例照样全绿；而按 message 写的
      // 正面断言只能匹配到英文散文那一支，改个措辞就误红。
      msg = (err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err))
    }
    // 关键：**不得**被 AC-16 的守卫拒掉。远端仍不可达所以最终还会失败，但那是
    // 重跑之后的结果，不是「不让你重试」。
    expect(msg).not.toBe('repo-prep-not-retryable')
    await settle(db, id)
    const after = (await readTaskFixtures(db, { id }))[0]
    expect(after?.status).toBe('failed')
  }, 120_000)

  test('任务只在 tasks.cached_repo_id 上引用时，删除仍须被拒', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep(db, s, 'refcount-blindspot')
    const { cachedRepos } = tablesOf(db)
    const row = (await readTaskFixtures(db, { id }))[0]
    const repoId = row!.cachedRepoId!
    expect(repoId).not.toBe('')
    // 前提复核：该任务确实**没有** task_repos 行（守卫的旧判据在此为 0）。
    expect((await readTaskRepoFixtures(db, { taskId: id })).length).toBe(0)

    const { deleteCachedRepo } =
      await import('@/modules/source-control/infrastructure/local/repositoryMirrorCache')
    let code = ''
    try {
      await deleteCachedRepo(
        { store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)) },
        repoId,
      )
    } catch (err) {
      code = (err as { code?: string }).code ?? (err as Error).message
    }
    expect(code, '在用镜像必须拒删（否则任务的 cached_repo_id 悬空）').toMatch(
      /reference|in-use|has-references/i,
    )
    expect((await db.select().from(cachedRepos).where(eq(cachedRepos.id, repoId))).length).toBe(1)
  }, 90_000)
})

// RFC-287 G6 —— **warm 路径**的失败也必须能进窗口（三轮门 AC 对账挖出的真缺口）。
//
// design §9.2 写的 G6 位置就是「gitRepoCache.ts **warm path** 的 fetch 失败分支」，
// 也就是「镜像已经在了、这次 fetch 更新失败」——那才是稳态生产路径。可 warm 路径抛的
// 是 `DomainError('repo-fetch-failed', '…refusing to launch from a stale cache', 502,
// { url, stderr })`：**git 的原话在 details 里，message 里一个字都没有**。而窗口重试
// 的判据只看 message ⇒ 判 unknown ⇒ 不可重试 ⇒ 窗口一秒不用。
//
// 现有 G6 用例全绿只是因为它们用**全新 URL**，走的是 cold clone 那条（它的 message
// 自带 stderr）。本用例直接按分类器的输入面锁：warm 那句的完整诊断必须可判为网络类。
describe('RFC-287 G6 —— warm 路径失败同样进窗口', () => {
  test('warm 的 repo-fetch-failed 带上 details.stderr 后可判为可重试', async () => {
    const { classifyGitFailure } = await import('@agent-workflow/shared')
    // warm 路径的 message —— 单看它永远是 unknown（这正是缺口）。
    const msg =
      'repository fetch failed for https://e.com/x.git; refusing to launch from a stale cache'
    expect(classifyGitFailure(msg)).toBe('unknown')
    // 但把 details.stderr 拼进去之后，就该按 git 的原话判。
    const stderr = 'fatal: unable to access: Could not resolve host: e.com'
    expect(classifyGitFailure(`${msg}\n${stderr}`)).toBe('retryable-network')
    // 反向：鉴权类仍不占窗口。
    const authErr = 'remote: Invalid username or password.\nfatal: Authentication failed'
    expect(classifyGitFailure(`${msg}\n${authErr}`)).toBe('permanent')
  })

  test('准备段确实把 details.stderr 折进了 earlyError（否则上一条锁的是空气）', () => {
    const src = readSrc(DEFERRED_PREPARATION, 'utf8')
    const taskSource = ts.createSourceFile(
      'deferredRepositoryPreparation.ts',
      src,
      ts.ScriptTarget.Latest,
      true,
    )
    const importedDiagnostics = taskSource.statements
      .filter(ts.isImportDeclaration)
      .filter(
        (statement) =>
          ts.isStringLiteral(statement.moduleSpecifier) &&
          statement.moduleSpecifier.text === '@/platform/errors/domainErrors',
      )
      .flatMap((statement) => {
        const clause = statement.importClause
        const bindings = clause?.namedBindings
        if (clause?.isTypeOnly || bindings === undefined || !ts.isNamedImports(bindings)) return []
        return bindings.elements
          .filter((binding) => !binding.isTypeOnly && binding.name.text === 'diagnosticTextOf')
          .map((binding) => binding.propertyName?.text ?? binding.name.text)
      })
    expect(importedDiagnostics).toEqual(['diagnosticTextOf'])
    const diagnosticSource = ts.createSourceFile(
      'domainErrors.ts',
      readSrc(
        resolve(import.meta.dir, '..', 'src', 'platform', 'errors', 'domainErrors.ts'),
        'utf8',
      ),
      ts.ScriptTarget.Latest,
      true,
    )
    const diagnostic = diagnosticSource.statements.find(
      (statement) =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === 'diagnosticTextOf',
    )
    // 准备段绑定到真实导出的折叠函数，而不是同名文本或裸 message。
    expect(diagnostic?.getText(diagnosticSource) ?? '').toMatch(
      /^export function diagnosticTextOf\(err: unknown\): string/,
    )
    const i = src.indexOf('async function runDeferredRepoPreparation')
    const j = src.indexOf('\n}\n', i)
    const body = src.slice(i, j)
    expect(body, '准备段必须用完整诊断').toContain('earlyError: diagnosticTextOf(err)')
    expect(body, '不得退回裸 message').not.toMatch(
      /earlyError: err instanceof Error \? err\.message/,
    )
  })
})

// RFC-287 G7 的**覆盖面**：proposal §G7 最后一句是「定时任务与 webhook 触发同一套
// 语义」，可实现只在 `POST /api/tasks` 那一条路由上把 `deferRepoPreparation` 打开
// （三轮门 AC 对账实测）。于是一次拉不动远端的**定时**触发压根不铸任务行：用户在
// 任务列表里什么都看不到，只能去翻触发历史里的一句错误，也没有任何可重试的对象
// ——AC-11「重试作用于任务当前所处阶段」在这条路径上作用面为空。
//
// 这条按**行为**判（不是源码文本锁）：真起一次 fireSchedule，断言它不再抛、并且
// 留下了带 `__repo_prep__` 失败行的任务。变异实证：拿掉 scheduleLaunch 里那一行，
// fireSchedule 直接抛、taskId 无从取得 ⇒ 本条红。
describe('RFC-287 G7 —— 定时触发与手动启动同一套语义', () => {
  test('定时触发的准备失败也留下任务行 + __repo_prep__ 失败行（而不是什么都不留）', async () => {
    const { createScheduledTask, fireSchedule, getScheduledTaskRow } =
      await import('@/modules/integration/application/scheduledTasks')
    // RFC-359 AC-1（plan §5hn 批次二 ①②）：`services/scheduleLaunch.ts` 已删除
    // ——它是 `startExecution` 三分支 switch 的第三份写法。定时启动改走与路由同一份编排，
    // 本条的判据面（「失败也留任务行 + `__repo_prep__` 失败行」）一字未动。
    const { createRootTaskLaunchPorts } =
      await import('@/modules/task-execution/composition/taskRouteLaunch')
    const { createTaskExecutionLaunchParticipant } =
      await import('@/modules/task-execution/application/launch/taskExecutionLaunchParticipant')
    const { createBuildScheduleLaunch, createTaskExecutionTriggerParticipant } =
      await import('@/modules/task-execution/infrastructure/taskExecutionTrigger')
    const { composeWorkgroupLaunchResourceOperations } =
      await import('@/modules/resource-catalog/composition/workgroupLaunchResources')
    const { composeDeferredRepositoryPreparation } =
      await import('@/modules/task-execution/composition/deferredRepositoryPreparation')
    const { createTestTaskDriveCoordinator } = await import('./helpers/legacyTaskDrive')
    const { buildActor } = await import('./helpers/auth/actor')

    const db2 = createInMemoryDb()
    const s = await seed(db2)
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc287-sched-'))
    process.env.AGENT_WORKFLOW_HOME = home
    const cfgPath = join(home, 'config.json')
    // 走配置面把两个窗口按到最短：本条验「失败留痕」而非重试，不然要白等 60s 退避。
    writeFileSync(
      cfgPath,
      JSON.stringify({ $schema_version: 1, gitBaselineSyncWindowMs: 0, gitCloneTimeoutMs: 3000 }),
    )
    const actor = buildActor({
      user: {
        id: s.userId,
        username: `u-${s.userId.slice(-4)}`,
        displayName: 'U',
        role: 'admin',
        status: 'active',
      },
      source: 'daemon',
    } as never)

    const created = await createScheduledTask(
      scheduledTaskRuntime(db2).operations,
      {
        name: 'nightly',
        launchKind: 'workflow',
        launchPayload: {
          workflowId: s.workflowId,
          name: 'sched-prep-fail',
          inputs: {},
          // 本地 HTTP 503 桩：克隆必然失败，且（接线正确时）失败发生在落行**之后**。
          repoUrl: fail503Url(),
        },
        scheduleSpec: { kind: 'daily', at: '09:00', timezone: 'UTC' },
        enabled: true,
      } as never,
      integrationTriggerOptions(db2, actor),
    )
    const row = (await getScheduledTaskRow(scheduledTaskRuntime(db2).operations, created.id))!

    // ① 不再抛：接线前，准备在落行之前跑，克隆一失败 fireSchedule 就整个抛出去。
    const resourceCatalog = composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db: db2,
    })
    const agentIntegrity = composeAgentResourceIntegrity(
      composeDatabaseAgentResourceInventorySource({
        db: db2,
        authorization: resourceCatalog.authorization,
      }),
    )
    const identityAccess2 = composeTestIdentityAccess(db2)
    const schedulerDriver2 = createTaskExecutionTestTopology({
      db: db2,
      driver: 'real',
    }).schedulerDriver
    // RFC-710: the restarted application's lease table — its route workspace and both bindings share it.
    const materializingSpaces2 = createMaterializingSpaces()
    const scheduleLaunch = createBuildScheduleLaunch(
      createTaskExecutionTriggerParticipant({
        launches: createTaskExecutionLaunchParticipant({
          ...createRootTaskLaunchPorts({
            memberTaskIds: taskMembershipSubquery,
            memberAdmission: TEST_MEMBER_ADMISSION,
            workspaceUploads: createFileWorkspaceUploadContentFactory(),
            inputFiles: null,
            db: db2,
            configPath: cfgPath,
          }),
          gitCommitIdentity: identityAccess2.getUserGitCommitIdentity,
          agent: Object.freeze({
            resources: composeAgentLaunchResourceOperations({ db: db2 }),
            integrity: agentIntegrity.launch,
            // RFC-706: the restarted application's own reservation.
            agentLaunches: createAgentLaunchReservation(),
          }),
          workgroup: composeWorkgroupLaunchResourceOperations({
            db: db2,
            integrity: agentIntegrity.launch,
          }),
          workspace: createTaskRouteWorkspaceParticipant({
            db: db2,
            sourceContexts: identityAccess2.taskPreparationContext,
            repositoryPreparation: composeRepositoryPreparation(
              withLocalRepositoryPreparation({
                db: db2,
                appHome: home,
                materializingSpaces: materializingSpaces2,
              }),
            ),
            appHome: home,
            materializingSpaces: materializingSpaces2,
          }),
          coordinator: createTestTaskDriveCoordinator({
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            deps: { db: db2, schedulerDriver: schedulerDriver2, configPath: cfgPath },
            appHome: home,
            repositoryPreparation: composeDeferredRepositoryPreparation({
              repositoryPreparation: composeRepositoryPreparation(
                withLocalRepositoryPreparation({
                  db: db2,
                  appHome: home,
                  materializingSpaces: materializingSpaces2,
                  cloneTimeoutMs: 3000,
                }),
              ),
              db: db2,
              createWorkflowExecutionQueries,
              runtimeLifecycle: taskStatusWriter(db2),
              nodeRuns: new DrizzleNodeRunLifecyclePersistence(db2),
              gitBaselineSyncWindowMs: 0,
              cloneTimeoutMs: 3000,
            }),
            engineFailureMessage: 'rfc287 G7 scheduled drive threw',
            failureReporter: { report: () => undefined },
          }),
        }),
        cancellation: Object.freeze({ cancel: async () => undefined }),
      }),
    )
    const { taskId } = await fireSchedule(
      scheduledTaskRuntime(db2).operations,
      row,
      scheduleLaunch,
      Date.now(),
      withIntegrationTriggerResources(db2, identityAccess2),
      { kind: 'manual' },
    )
    expect(taskId).toBeTruthy()

    await settle(db2, taskId)
    const { nodeRuns } = tablesOf(db2)
    // ② 任务行留下来了，且是 failed（G7 明确不新增状态）。
    const task = (await readTaskFixtures(db2, { id: taskId }))[0]
    expect(task).toBeDefined()
    expect(task?.status).toBe('failed')
    // ③ AC-15：不得打墓碑，否则重试准备这条语义直接失效。
    expect(task?.workspacePrunedAt ?? null).toBeNull()
    // ④ 卡在哪一步要看得见 —— 合成准备行在，且带着 git 原话。
    const runs = await db2.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    const prep = runs.find((r) => r.nodeId === REPO_PREP_NODE_ID)
    expect(prep, '定时触发同样要铸 __repo_prep__ 行').toBeDefined()
    expect(prep?.status).toBe('failed')
    expect(String(prep?.errorMessage ?? '')).toMatch(
      /clone|fatal|unable|timed out|repo preparation failed/i,
    )
    // ⑤ AC-11 的前提：重试要能找回来源 —— cached_repo_id 已先行落定。
    expect(task?.cachedRepoId ?? null).not.toBeNull()

    rmSync(home, { recursive: true, force: true })
  }, 120_000)

  test('webhook 派发也把延后准备打开（与定时同源的接线）', () => {
    // webhook 那条要造一整个 provider 签名 + 渲染链才跑得起来，成本远高于它锁到的
    // 东西；而两条路径的接线完全同形（都在自己的 launchDeps 里加同一个 flag），
    // 上面那条已经把「打开之后行为对不对」验完了。这里只锁「webhook 也打开了」。
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'integration',
        'infrastructure',
        'webhookExecutionRuntime.ts',
      ),
      'utf8',
    )
    expect(src).toContain('readonly taskExecutions: WebhookTaskExecutionParticipant<')
    expect(src).toContain('await dependencies.taskExecutions.launch({')
  })
})

// 三轮门（Codex 契约面）P1：G7 把 G5 的权威拒绝点推进了后台，于是以 `cachedRepoId`
// 启动一个指向 `file://` 的**存量镜像**时，调用方拿到的是 201 Created，稳定错误码
// 只出现在几秒后的任务失败里。proposal §G7 明确把「地址格式」留在同步段
// （「填错了立刻告诉你」），§7 也写明这是「明确的参数校验失败」——延后与之相反。
describe('RFC-287 G5×G7 —— 生产延后准备的地址拒绝', () => {
  // RFC-395 II-pre：生产同步段保存来源快照；存量镜像地址在实际准备时解析并留下失败行。
  test('cachedRepoId 指向 file:// 镜像：生产准备拒绝并保留失败任务', async () => {
    const db = createInMemoryDb()
    const seeded = await seed(db)
    const cachedRepoId = ulid(),
      url = 'file:///srv/private/repo'
    const { cachedRepos, nodeRuns } = tablesOf(db)
    await insertOne(db, cachedRepos, {
      id: cachedRepoId,
      urlHash: `h_${cachedRepoId}`,
      urlRedacted: url,
      localPath: `/tmp/mirror-${cachedRepoId}`,
      lastFetchedAt: 0,
      createdAt: Date.now(),
    })
    rememberVolatileRepoUrl(db, cachedRepoId, url)
    const task = await launchTestTask(
      {
        workflowId: seeded.workflowId,
        name: 'file-cache',
        cachedRepoId,
        inputs: {},
      },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db,
        actorUserId: seeded.userId,
        deferRepoPreparation: true,
        appHome: TEST_HOME,
        gitBaselineSyncWindowMs: 0,
      },
    )
    await settle(db, task.id)
    const [stored] = await readTaskFixtures(db, { id: task.id })
    expect(stored).toMatchObject({ status: 'failed', cachedRepoId, workspacePrunedAt: null })
    const runs = await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
    const preparation = runs.find((run) => run.nodeId === REPO_PREP_NODE_ID)
    expect(preparation?.status).toBe('failed')
    expect(preparation?.errorMessage).toContain('file://')
    expect(await readTaskRepoFixtures(db, { taskId: task.id })).toHaveLength(0)
  })

  test('url_redacted 为 NULL 时预筛放行（不解密、交给唯一权威拒绝点）', async () => {
    // 密钥轮换等原因导致脱敏列缺失时，预筛拿不到 scheme。此时**不得**乱报
    // file 错误（那会把用户引向错误的修复方向），而是放行给后台解封后再判。
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = ulid()
    const { cachedRepos } = tablesOf(db)
    await insertOne(db, cachedRepos, {
      id,
      urlHash: 'h_' + id,
      urlRedacted: null,
      localPath: '/tmp/mirror-' + id,
      lastFetchedAt: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as never)
    let code = ''
    try {
      await launchTestTask(
        { workflowId: s.workflowId, name: 'y', cachedRepoId: id, inputs: {} } as never,
        {
          db,
          actorUserId: s.userId,
          launchProvenance: { kind: 'direct-json', initiator: 'manual' },
          deferRepoPreparation: true,
          appHome: TEST_HOME,
        } as never,
      )
    } catch (err) {
      code = (err as { code?: string }).code ?? String(err)
    }
    expect(code, '预筛不得对未知 scheme 报 file 错误').not.toBe('repo-url-file-scheme-unsupported')
  })
})

/** 与 AC-11 那组同款，但提到顶层供后加的用例复用。 */
async function launchFailingPrep2(
  db: DbClient,
  s: { workflowId: string; userId: string },
  name: string,
  repoUrl = fail503Url(),
): Promise<string> {
  const task = await launchTestTask(
    {
      workflowId: s.workflowId,
      name,
      repoUrl,
      inputs: {},
    } as never,
    {
      db,
      actorUserId: s.userId,
      appHome: TEST_HOME,
      launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      deferRepoPreparation: true,
      cloneTimeoutMs: 1_000,
      gitBaselineSyncWindowMs: 0,
    } as never,
  )
  await settle(db, task.id)
  return task.id
}

// 三轮门（Codex 契约面）P1：AC-11 的重试原本 `await` 整个准备。单次 clone 默认可跑
// 30 分钟，而 Bun 的入站连接 **255 秒**无响应就关闭——一次 270 秒的 clone 会让客户端
// 收到断连，而 clone 与任务其实还在后台跑并可能成功，制造「客户端认为失败、任务仍在
// 推进」的未知态。首启早就是后台推进了，重试必须同语义。
describe('RFC-287 AC-11 —— 重试立刻返回，准备在后台推进', () => {
  test('retryNode 不等准备跑完（否则长克隆必然撞连接超时）', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep2(db, s, 'ac11-async', toggleUrl('ac11-async'))
    const { nodeRuns } = tablesOf(db)
    const prep = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, id))).find(
      (r) => r.nodeId === REPO_PREP_NODE_ID,
    )
    armToggleHang('ac11-async')
    try {
      const t0 = Date.now()
      const returned = await createRetryEngine(db, {
        appHome: TEST_HOME,
        resumeWith: REPO_PREP_DEPS(db, s.userId, 3_000),
      }).retry({
        taskId: id,
        nodeRunId: prep!.id,
        cascade: false,
      })
      const elapsed = Date.now() - t0
      expect(elapsed, '重试请求必须立刻返回，不能等准备跑完').toBeLessThan(1_500)
      // 而且返回的是「重新准备中」的任务视图：CAS 回 pending 已同步完成。
      expect(returned.status).toBe('pending')
      // 断言完非阻塞返回后释放挂起，让后台准备快速落定。
      releaseHang('ac11-async')
      // 后台确实在推进：等它落定后仍是 failed（远端不可达），且铸出了第二条准备行。
      await settle(db, id)
      const runs = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, id))).filter(
        (r) => r.nodeId === REPO_PREP_NODE_ID,
      )
      expect(runs.length, '后台确实重跑了准备').toBe(2)
    } finally {
      releaseHang('ac11-async')
    }
  }, 120_000)

  // 三轮门（Codex 契约面）P2：重试铸出的准备行原本写死 `retryIndex:0 / 'initial'`，
  // 于是连续三次尝试在库里、API 里、UI 的「重试」列里全都是「第 0 次、首次」。
  // 执行本身是对的，但历史被永久写成假事实——审计、诊断、按 retryIndex 排序的
  // 调用方全被打乱。
  test('重试铸出的准备行必须递增 retryIndex 并标 retry-node', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep2(db, s, 'ac11-retryindex')
    const retryOnce = async (): Promise<void> => {
      const latest = (await readNodeRunFixtures(db, { taskId: id }))
        .filter((r) => r.nodeId === REPO_PREP_NODE_ID)
        .sort((a, b) => a.retryIndex - b.retryIndex)
        .at(-1)!
      await createRetryEngine(db, {
        appHome: TEST_HOME,
        resumeWith: REPO_PREP_DEPS(db, s.userId),
      }).retry({
        taskId: id,
        nodeRunId: latest.id,
        cascade: false,
      })
      await settle(db, id)
    }
    await retryOnce()
    await retryOnce()

    const prepRuns = (await readNodeRunFixtures(db, { taskId: id }))
      .filter((r) => r.nodeId === REPO_PREP_NODE_ID)
      .sort((a, b) => a.retryIndex - b.retryIndex)
    expect(prepRuns.length).toBe(3)
    expect(
      prepRuns.map((r) => r.retryIndex),
      '三次尝试必须是 0/1/2',
    ).toEqual([0, 1, 2])
    expect(prepRuns.map((r) => r.rerunCause)).toEqual(['initial', 'retry-node', 'retry-node'])
  }, 180_000)
})

// RFC-287 AC-14 —— 取消 / 删除在**准备窗口内**生效。
//
// 三轮门 AC 对账发现这条 AC 一条测试都没有。它不是锦上添花：G7 之前「有任务行就有
// 工作树」，取消面对的永远是一个已经物化好的任务；G7 之后出现了一段**新的窗口**
// ——任务行已在、工作树还没有、后台正卡在 clone 上。这段窗口里点取消，如果只改了
// DB 状态而没打断底层 git，用户看到「已取消」而机器还在拉一个几 GB 的仓，取消就是
// 假的（proposal AC-14 原话要求「底层 git 子进程确实终止」）。
describe('RFC-287 AC-14 —— 准备窗口内的取消', () => {
  test('准备中取消：任务落 canceled，且准备行不是永远 running 的孤儿', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const { cancelViaEngine } = await import('./helpers/cancelEngine')
    const task = await launchTestTask(
      {
        workflowId: s.workflowId,
        name: 'ac14-cancel',
        // 本地挂起桩 + 长超时：确保取消发生在 clone **还在跑**的时候，而不是失败之后。
        repoUrl: hangUrl('ac14-cancel'),
        inputs: {},
      } as never,
      {
        db,
        actorUserId: s.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 60_000,
        gitBaselineSyncWindowMs: 0,
      } as never,
    )
    // 等准备真的开跑（合成行出现即证明已进入窗口），再取消。
    for (let i = 0; i < 200; i++) {
      const { nodeRuns } = tablesOf(db)
      const runs = await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
      if (runs.some((r) => r.nodeId === REPO_PREP_NODE_ID)) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const t0 = Date.now()
    await cancelViaEngine(db, task.id)
    const cancelMs = Date.now() - t0
    // 取消不得等到 clone 自己超时才回来（60s）——那等于没打断。
    //
    // ⚠️ 这条耗时断言**判别力有限**（四轮门测试有效性自查实测）：把 runGit 的 signal
    // 分支整个关掉、abort 完全不杀 git，它照样绿——因为 `cancelTask` 有约 5 秒的兜底，
    // 到点就把任务写成 canceled，与子进程死没死无关。真正锁「子进程确实被打断」的是
    // `rfc287-t13-git-abort.test.ts`（同一变异在那里红，2 fails / 30s 超时），那是
    // runGit 原语层。这里保留耗时只作粗筛，判别力交给下面的错误码断言。
    expect(cancelMs, '取消必须打断正在跑的 git，而不是等它自己超时').toBeLessThan(20_000)

    const { nodeRuns } = tablesOf(db)
    const row = (await readTaskFixtures(db, { id: task.id }))[0]
    expect(row?.status).toBe('canceled')
    // 准备行不得停在 running：那样恢复扫描与 UI 都会把它当「还在跑」。
    const prep = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))).find(
      (r) => r.nodeId === REPO_PREP_NODE_ID,
    )
    expect(prep, '准备行应已铸出').toBeDefined()
    expect(prep?.status, '取消后准备行不得停在 running').not.toBe('running')
    // AC-15 同样适用：取消不打墓碑，否则之后连重试都 CAS 不回来。
    expect(row?.workspacePrunedAt ?? null).toBeNull()
  }, 120_000)
})

// RFC-287 AC-15 —— 准备失败**不得**被打上工作区墓碑。
//
// 为什么这条要独立锁：墓碑（`workspacePrunedAt`）一旦落下，重试准备与任务修复都会以 410
// `workspace-pruned` 拒绝，AC-11 的「重试准备仓库」当场作废——而准备失败的任务恰恰是最需要重试的那一类。
// 真正危险的是**补写**：启动对账与周期回收发现终态任务的工作区目录不存在，就给它补墓碑。
// 准备失败的任务 worktreePath 是空串——工作区还没建过，不是被回收了——所以补写的两处必须先认出「未绑定」。
// 谁把判据改成「路径为空也算工作区没了」，看起来更严谨，实际会把 AC-11 整条打死。
//
// RFC-734：这里此前驱动的是活写点复活终态任务的那条分支（它也会惰性补墓碑）；那条分支生产里没有人走，已删，活写点不再写墓碑。
// 重试准备自己的准入（`admitRepositoryPreparationRetry`）由上面 AC-11 那组端到端覆盖。
describe('RFC-287 AC-15 —— 准备失败不打墓碑（AC-11 的地基）', () => {
  test('端到端：准备失败的任务上没有墓碑，启动对账与周期回收都不给它补', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep2(db, s, 'ac15-no-tombstone')
    const before = (await readTaskFixtures(db, { id }))[0]
    expect(before?.status).toBe('failed')
    expect(before?.worktreePath ?? '').toBe('')
    expect(before?.workspacePrunedAt ?? null, '准备失败不得打墓碑').toBeNull()

    const maintenance = workspaceMaintenanceForTest(db)
    const boot = await maintenance.recover({ activeTaskIds: [], webhookClaims: 'all' })
    expect(await boot.healed, '启动对账：空路径不是「工作区没了」').toBe(0)
    expect((await readTaskFixtures(db, { id }))[0]).toEqual(before)
    const sweep = await maintenance.runGcPhase({
      phase: 'worktree',
      activeTaskIds: [],
      gitCloneTimeoutMs: 1_000,
      now: Date.now() + 365 * 24 * 60 * 60 * 1_000,
      worktreeAutoGc: { enabled: true, olderThanDays: 1 },
    })
    expect(sweep, '周期回收看见了它、没有动它').toEqual({ scanned: 1, removed: 0, skipped: 1 })
    expect((await readTaskFixtures(db, { id }))[0]).toEqual(before)
  }, 120_000)
})

// RFC-287 AC-10 —— 不变量从「有任务行就有工作树」改成「`__repo_prep__` done 之后才
// 有」，**服务端的读点必须跟上**。三轮门 AC 对账查到前端已经靠合成行分出了第四态，
// 后端这一半还停在老不变量上。
describe('RFC-287 AC-10 —— 准备阶段的 resume 归因与 auto-resume 跳过', () => {
  test('resume 准备失败的任务：报 task-repo-prep-incomplete，而不是「被 GC 回收」', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep2(db, s, 'ac10-resume')
    let code = ''
    let msg = ''
    try {
      await createResumeEngine(db, {
        appHome: TEST_HOME,
        schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
        actorUserId: s.userId,
      }).resume(id)
    } catch (err) {
      code = (err as { code?: string }).code ?? ''
      msg = err instanceof Error ? err.message : String(err)
    }
    // 老行为：`existsSync('')` 恒 false ⇒ 410 `task-worktree-missing`，文案写
    // 「likely reclaimed by worktree GC」。工作树从来没建出来过，谈不上被回收；
    // 而且它把用户指向「另起任务」，与 AC-11 的「重试准备」正好相反。
    expect(code).toBe('task-repo-prep-incomplete')
    expect(msg, '不得再把没建出来说成被回收').not.toMatch(/reclaimed by worktree GC/i)
    expect(msg, '要指向重试准备这一步').toMatch(/preparation/i)
  }, 120_000)

  // ⚠️ 本条的口径在四轮门被**翻面**了。原来锁的是「跳过且不烧熔断」——那是我按
  // 「boot 时自动重跑一次可能很贵的 clone」的顾虑做的保守选择，但 plan.md T13⑥
  // 白纸黑字要求「boot reap / auto-resume 识别『准备未完成』**改重跑准备**」
  // （Codex 并发面按固定 plan 对出来的）。用户重启 daemon 时期望的是它把仓库继续
  // 准备好，而不是留一个要手点重试的任务。
  //
  // 现在的契约：不传 `retryRepoPrep` ⇒ 退回跳过（老调用方不受影响）；传了 ⇒ 走重跑，
  // 并且**计熔断**（一个永远拉不动的远端应当在 N 次后被隔离，否则每次 boot 白跑一轮）。
  test('不传 retryRepoPrep 时退回跳过（向后兼容）', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep2(db, s, 'ac10-autoresume')
    // `settle` 的归属条件（本条与下一条都靠它）：任务行已是终态、归属还没释放时必须继续等，释放之后才返回。
    const { taskExecutionOwners } = tablesOf(db)
    const ownerOf = eq(taskExecutionOwners.taskId, id)
    await db.update(taskExecutionOwners).set({ state: 'claimed' }).where(ownerOf)
    let settled = false
    const settling = settle(db, id).then(() => {
      settled = true
    })
    await new Promise((r) => setTimeout(r, 300))
    expect(settled, '归属没有释放，settle 不得返回').toBe(false)
    await db.update(taskExecutionOwners).set({ state: 'released' }).where(ownerOf)
    await settling
    // 造成 boot reap 之后的形态：任务 interrupted + daemon-restart 摘要。
    const { DAEMON_RESTART_ERROR_SUMMARY } = await import('@agent-workflow/shared')
    await patchTaskFixture(
      db,
      { id },
      { status: 'interrupted', errorSummary: DAEMON_RESTART_ERROR_SUMMARY },
    )

    const { autoResumeInterruptedTasks } =
      await import('@/modules/task-execution/application/recovery/autoResume')
    let resumeCalls = 0
    const operations = taskRecoveryOperations(db)
    const r = await autoResumeInterruptedTasks({
      operations,
      breaker: { maxPerWindow: 3, windowMs: 60_000 },
      resume: async () => {
        resumeCalls += 1
      },
      now: () => Date.now(),
    })
    // 关键：连 resume 都不该被调用——调用了就必然失败、就会被熔断器计数，
    // 每次 boot 烧一次，N 次之后这行任务被隔离，且恢复审计里全是归因错误的告警。
    expect(resumeCalls, 'auto-resume 不得对准备阶段任务发起 resume').toBe(0)
    expect(r.resumed).not.toContain(id)
    expect(r.skipped).toContain(id)
    // 「不烧熔断」这半原来只在标题里、没有断言（四轮门自查实测：在 skip 之前插一句
    // recordAutoRecoveryAttempt，用例照样全绿，而那正是它要防的损害）。跑满
    // maxPerWindow+1 轮，任务必须仍在 skipped、且从未被隔离。
    const { isAutoRecoverySuspended } =
      await import('@/modules/task-execution/application/recovery/autoRecoveryBreaker')
    for (let i = 0; i < 4; i++) {
      const again = await autoResumeInterruptedTasks({
        operations,
        breaker: { maxPerWindow: 3, windowMs: 60_000 },
        resume: async () => {
          resumeCalls += 1
        },
        now: () => Date.now(),
      })
      expect(again.skipped).toContain(id)
    }
    expect(await isAutoRecoverySuspended(operations, id), '退回跳过时不得烧熔断').toBe(false)
  }, 120_000)

  test('传了 retryRepoPrep 时改重跑准备（plan T13⑥），且不走 resume', async () => {
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep2(db, s, 'ac10-boot-reprep')
    const { DAEMON_RESTART_ERROR_SUMMARY } = await import('@agent-workflow/shared')
    await patchTaskFixture(
      db,
      { id },
      { status: 'interrupted', errorSummary: DAEMON_RESTART_ERROR_SUMMARY },
    )

    const { autoResumeInterruptedTasks } =
      await import('@/modules/task-execution/application/recovery/autoResume')
    let resumeCalls = 0
    const prepped: string[] = []
    const operations = taskRecoveryOperations(db)
    const r = await autoResumeInterruptedTasks({
      operations,
      breaker: { maxPerWindow: 3, windowMs: 60_000 },
      resume: async () => {
        resumeCalls += 1
      },
      retryRepoPrep: async (taskId: string) => {
        prepped.push(taskId)
      },
      now: () => Date.now(),
    })
    // 关键：走的是重跑准备那条，**不是** resume（resume 对它必然
    // `task-repo-prep-incomplete`）。
    expect(prepped, '应当重跑准备').toContain(id)
    expect(resumeCalls, '不得走 resume').toBe(0)
    expect(r.resumed).toContain(id)

    // 「熔断仍然计」这半原来零覆盖（五轮门自查实测：把 autoResume 里的
    // isAutoRecoverySuspended + recordAutoRecoveryAttempt 两道门整段删掉，用例全绿
    // ——而那正是「每次 boot 对一个永远拉不动的远端白跑一轮克隆」）。
    const { isAutoRecoverySuspended } =
      await import('@/modules/task-execution/application/recovery/autoRecoveryBreaker')
    const before = prepped.length
    for (let i = 0; i < 5; i++) {
      await autoResumeInterruptedTasks({
        operations,
        breaker: { maxPerWindow: 3, windowMs: 60_000 },
        resume: async () => {
          resumeCalls += 1
        },
        retryRepoPrep: async (taskId: string) => {
          prepped.push(taskId)
        },
        now: () => Date.now(),
      })
    }
    expect(await isAutoRecoverySuspended(operations, id), '超过窗口配额必须隔离').toBe(true)
    expect(prepped.length - before, '隔离之后不得继续白跑克隆').toBeLessThan(5)
  }, 120_000)
})

// 三轮实现门**并发面**（我自己那路）抓到的四条，逐条上锁。两条 P0 各自能把任务打成
// 「不可重试、不可恢复、不可删除，只能重启 daemon」的永久楔死态，且都落在 G7 准备
// 窗口这条**每次 JSON-body 启动都要经过**的路径上。
describe('RFC-287 三轮门并发面 —— 准备窗口的两条 P0', () => {
  test('F2：优雅停机不得被当成用户取消（否则任务永久楔死）', async () => {
    // 停机与用户取消**共用同一个 AbortSignal**，只有 `reason` 不同。上一版的取消分支
    // 只判 `aborted`，于是 daemon 优雅停机时准备行落**终态 canceled**；随后 boot reap
    // 把任务翻 interrupted 却改不动已终态的行，而 RETRYABLE_PREP_STATUSES 只认
    // failed/interrupted ⇒ 重试撞 repo-prep-not-retryable、resume 撞
    // task-repo-prep-incomplete、auto-resume 按设计跳过，只剩删任务重开。
    // 这恰好把 AC-16 那扇刚修好的门（认 interrupted）从 canceled 这一侧又打开。
    const db = createInMemoryDb()
    const s = await seed(db)
    const { DAEMON_SHUTDOWN_ABORT_REASON } = await import('@agent-workflow/shared')
    // 用 `abortAllActiveTasks`（RFC-478 起在 `tests/helpers/taskDriverRegistry.ts`）——它与生产停机
    // （`taskExecutionModule.dispose(reason)`）调同一个 `runtimeRegistry.abortAll(reason)`。
    const { abortAllActiveTasks } = await import('./helpers/taskDriverRegistry')

    const task = await launchTestTask(
      {
        workflowId: s.workflowId,
        name: 'f2-shutdown',
        repoUrl: hangUrl('f2-shutdown'),
        inputs: {},
      } as never,
      {
        db,
        actorUserId: s.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 60_000,
        gitBaselineSyncWindowMs: 0,
      } as never,
    )
    // 等准备真的开跑，再模拟优雅停机（带 reason 的 abort）。
    for (let i = 0; i < 200; i++) {
      const { nodeRuns } = tablesOf(db)
      const runs = await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))
      if (runs.some((r) => r.nodeId === REPO_PREP_NODE_ID)) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const aborted = abortAllActiveTasks(DAEMON_SHUTDOWN_ABORT_REASON)
    expect(aborted, '前提不成立：准备段没被 abort 到，本用例此刻零预言力').toContain(task.id)

    // 等准备行落终态。
    let prep: { status: string } | undefined
    for (let i = 0; i < 400; i++) {
      const { nodeRuns } = tablesOf(db)
      prep = (await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, task.id))).find(
        (r) => r.nodeId === REPO_PREP_NODE_ID,
      )
      if (prep !== undefined && prep.status !== 'running' && prep.status !== 'pending') break
      await new Promise((r) => setTimeout(r, 25))
    }
    // 关键：停机 ⇒ interrupted（可重试），**不是** canceled（终态且不可重试）。
    expect(prep?.status, '停机中断的准备行必须可恢复').toBe('interrupted')
    expect(prep?.status).not.toBe('canceled')
    // 且它确实落在 AC-16 的可重试集里——这才是「不楔死」的实际含义。
    expect(['failed', 'interrupted']).toContain(prep!.status)
  }, 120_000)

  test('F1：任务离开准备窗口时必须还租约（否则 isTaskActive 恒真、只能重启 daemon）', async () => {
    // `runDeferredRepoPreparation` 的 branch-3（物化成功但任务已离开 pending）此前
    // 只清物化产物就 return，**不还租约**。首启侥幸被外层闭包的 finally 兜住，而
    // 重试路径没有那层（它把 runTask 用 void 发出去，不能无条件在闭包里 release）。
    // 漏掉之后 `isTaskActive` 恒真 ⇒ retryNode/resume 409 task-still-running、
    // deleteTask 409 task-active、gc 与 orphanReconcile 永久跳过、
    // awaitTaskDriverStopped 永不 resolve。
    const src = readSrc(DEFERRED_PREPARATION, 'utf8')
    // 判据已扩成「状态离开 pending **或**信号已 abort」——取消是「先 abort、5 秒后
    // 才写状态」，只看状态会漏掉「物化恰好在这段窗口里成功」的那一支。
    const i = src.indexOf("if (stillPending !== 'pending' || signal.aborted) {")
    expect(i, 'branch-3 应存在').toBeGreaterThan(-1)
    const body = src.slice(i, src.indexOf('\n  }\n', i))
    // F4 同处：准备行不得留在 running（恢复扫描会把它当还在跑）。
    expect(body, '该出口必须终结准备行').toMatch(
      /deps\.nodeRuns\.set\(\{[\s\S]{0,300}nodeRunId: prepRunId/,
    )
    expect(body).toContain('repo-prep-task-left-window')
    // RFC-332：租约释放成为 coordinator 的唯一 finally，不再由准备分支各自释放。
    const coordinator = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'drive',
        'taskDriveCoordinator.ts',
      ),
      'utf8',
    )
    expect(coordinator).toMatch(
      /finally \{[\s\S]{0,180}this\.options\.lifecycle\.releaseAndFinalize\(/,
    )
  })

  test('F3：冷克隆在 INSERT 前必须复读（两把锁分家后会撞 UNIQUE）', () => {
    // 身份登记走独立的 withIdentityLock（刻意的：共用会让第二次启动堵满整个克隆
    // 超时）。代价是克隆期间身份行可能被插进来，冷路径若照旧 INSERT 就撞
    // cached_repos.url_hash 唯一索引，抛一句无错误码的裸 SQLite 串。
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'local',
        'repositoryMirrorCache.ts',
      ),
      'utf8',
    )
    expect(src).toMatch(/const adoptId =[\s\S]{0,400}findCachedRepoByHash\(hash\)/)
    expect(src, '领养分支要用复读到的 id').toMatch(/if \(adoptId !== null\)/)
    // F5：那句「与 resolveCachedRepo 共用同一把 per-URL 锁」在拆锁后是假命题，
    // 正是它让 F3 在评审里隐形。不得复辟。
    expect(src, '不得再声称两者共用同一把锁').not.toContain(
      '与 `resolveCachedRepo` 共用同一把 per-URL 锁',
    )
  })
})

// RFC-287 AC-14 —— 取消必须**穿透到子模块同步**（三轮门 Codex 并发面 P1；我自己
// 那路漏了这条，两路互补才补全）。
//
// `git.ts` 建树那一步传了 signal，紧接着进 `syncSubmodules` 就断线——本模块此前
// 一个 `signal` 都没有。于是 `worktree add` 成功之后（大子模块的 checkout 可以跑
// 很久）取消只 abort 了 controller：5 秒兜底把任务写成 canceled，而 git 还活着、
// 准备行还是 running、租约还被持有 ⇒ 重试 409 task-still-running、删除 409
// task-active。AC-14 原话要求「底层 git 子进程确实终止」。
describe('RFC-287 AC-14 —— 终止条件必须穿透子模块同步', () => {
  test('syncSubmodules 把 signal 注入每一次 git 调用', async () => {
    const { syncSubmodules } =
      await import('@/modules/source-control/infrastructure/local/gitSubmodule')
    const seen: Array<{ args: string; signal: AbortSignal | undefined }> = []
    const ac = new AbortController()
    await syncSubmodules('/tmp/does-not-matter', {
      mode: 'always',
      jobs: 1,
      signal: ac.signal,
      runGitImpl: (async (_cwd: string, args: string[], o?: { signal?: AbortSignal }) => {
        seen.push({ args: args.join(' '), signal: o?.signal })
        // ⚠️ 必须返回 **0**：四轮门测试有效性自查实测，桩一旦返回 1，`syncSubmodules`
        // 在 `submodule sync` 那一步就走失败分支 return，`seen` 只有一条 ⇒ 下面的
        // for 循环只跑一次迭代。于是「把注入拆掉、只在第一次调用手动带上 signal」
        // 这种变异**全绿**，而真正的 AC-14 危险点 `submodule update --checkout`
        // （那次长 checkout 才是取消要杀的东西）根本没被观测到。
        return { exitCode: 0, stdout: '', stderr: '' }
      }) as never,
    } as never)
    // 至少要走到 `submodule update`，否则这条锁不到 AC-14 的危险点。
    expect(seen.length, 'sync + update 两步都要被观测到').toBeGreaterThanOrEqual(2)
    expect(
      seen.some((s) => s.args.includes('submodule update')),
      '必须观测到 submodule update（长 checkout 才是取消要杀的那步）',
    ).toBe(true)
    // 关键：每一次都带上了同一个 signal——注入点在 `run` 那一层，覆盖全部调用。
    for (const s of seen) expect(s.signal).toBe(ac.signal)
  })

  test('不给 signal 时行为逐字不变（不得顺手改变既有调用面）', async () => {
    const { syncSubmodules } =
      await import('@/modules/source-control/infrastructure/local/gitSubmodule')
    const seen: Array<unknown> = []
    await syncSubmodules('/tmp/does-not-matter', {
      mode: 'always',
      jobs: 1,
      runGitImpl: (async (_cwd: string, _args: string[], o?: unknown) => {
        seen.push(o)
        return { exitCode: 1, stdout: '', stderr: 'stub' }
      }) as never,
    } as never)
    expect(seen.length).toBeGreaterThan(0)
    // 没给终止条件时应当**原样**透传调用方自己的 opts（这里是 undefined），
    // 而不是被包装成一个空对象——包装层在这种情况下必须整个短路掉。
    expect(seen[0]).toBeUndefined()
  })

  test('建树调用点确实把 signal 传给了子模块同步', () => {
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'local',
        'gitRepository.ts',
      ),
      'utf8',
    )
    const i = src.indexOf('return await syncSubmodules(worktreePath, {')
    expect(i).toBeGreaterThan(-1)
    // 边界取**同缩进的收尾行**，不能用第一个 `})`——内层 `{ remote: true }` 的
    // 那个会先命中，切出来的片段根本没到 signal 那行（实撞）。
    const body = src.slice(i, src.indexOf('\n      })', i))
    expect(body, '建树成功后这一段必须继续受取消约束').toContain('signal: opts.signal')
  })

  test('URL 锁临界区里的子模块同步必须有界（否则永久占住该 URL 的队列）', () => {
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'local',
        'repositoryMirrorCache.ts',
      ),
      'utf8',
    )
    // 两处都在 withUrlLock 里：warm 复用路径与手动刷新路径。
    const hits = [...src.matchAll(/syncSubmodules\(row\.localPath, \{[\s\S]{0,1400}?\n {4,6}\}\)/g)]
    expect(hits.length, '应有两处（warm 复用 + 手动刷新）').toBe(2)
    for (const h of hits) expect(h[0]).toContain('timeoutMs:')
    // warm 复用那一处还必须接上 signal——上一笔只补了 timeout，于是 warm 镜像路径上
    // 取消依旧杀不掉 git（四轮门 Codex 实测）。cold 那处的 signal 由 resolveCachedRepo
    // 的调用方给，这里只锁 warm。
    // ⚠️ 必须**按位置**判，不能 `.some()`（五轮门自查实测：把 signal 从 warm 挪到手动
    // 刷新点——正是四轮门 Codex 抓的那条 P1——`.some()` 照样绿）。文件序：warm 复用在前、
    // 手动刷新在后。
    // RFC-713 (I-11)：调用方的 signal 经 `workSignal` 到达 warm 复用路径——它同时带着超时的中止（超时改为中止它
    // 约束的工作并等它结算），所以锁住两半：warm 这一处用 `workSignal`，`workSignal` 由 `deps.signal` 与超时合成。
    expect(hits[0]?.[0], 'warm 复用路径必须把 signal 传进子模块同步').toContain(
      'signal: workSignal',
    )
    expect(src).toContain('AbortSignal.any([deps.signal, timeoutAbort.signal])')
  })
})

// RFC-287（三轮门 Codex 并发面 P1 后半）—— 半成品镜像目录此前**只有生产者、零消费者**。
// 冷克隆先写 `repos/<hash>-<slug>.partial-<ULID>/` 再原子 rename；SIGKILL 落在中途时
// 目录留在磁盘上，而全仓没有任何扫描认这个命名。本 session 实测：真实 home 的
// `repos/` 下攒了 13 个 `…-nope.partial-*`，全是测试留下的。
describe('RFC-287 —— 半成品镜像目录的回收', () => {
  test('到龄的 .partial-* 被清掉，未到龄的与正常镜像一律不动', async () => {
    const { mkdirSync, existsSync, utimesSync } = await import('node:fs')
    const home = mkdtempSync(join(tmpdir(), 'aw-partialgc-'))
    const repos = join(home, 'repos')
    mkdirSync(repos, { recursive: true })

    const stale = join(repos, 'abc12345-myrepo~partial~01KZZZZZZZZZZZZZZZZZZZZZZZ')
    const fresh = join(repos, 'abc12345-myrepo~partial~01KZZZZZZZZZZZZZZZZZZZZZZA')
    const canonical = join(repos, 'abc12345-myrepo')
    for (const d of [stale, fresh, canonical]) mkdirSync(d, { recursive: true })
    // 把 stale 的 mtime 推到 48 小时前。
    const old = new Date(Date.now() - 48 * 3600_000)
    utimesSync(stale, old, old)

    const r = await workspaceMaintenanceFilesystemForTest(home).runPartialCloneGc(
      Date.now(),
      30 * 60 * 1000,
    )
    expect(existsSync(stale), '到龄的半成品必须被清掉').toBe(false)
    expect(existsSync(fresh), '未到龄的可能正在被写入，不得删').toBe(true)
    expect(existsSync(canonical), '正常镜像目录一律不碰').toBe(true)
    expect(r.removed).toBe(1)
    // 扫描面只认带 `.partial-` 的目录，canonical 不计入。
    expect(r.scanned).toBe(2)

    rmSync(home, { recursive: true, force: true })
  })

  // 四轮门 Codex 实测的**数据丢失级**缺陷：判据一度是 `name.includes('.partial-')`，
  // 而 `cacheSlug` 刻意保留点与横线，于是一个名字里本来就带 `.partial-` 的**合法**
  // 仓库（`https://host/org/foo.partial-bar.git` ⇒ `<hash>-foo.partial-bar`）会被整个
  // 删掉——而 `cached_repos.local_path` 还指着它，既存运行任务的工作树跟着失效。
  test('名字里带 .partial- 的合法镜像不得被误删（ULID 必须锚在结尾）', async () => {
    const { mkdirSync, existsSync, utimesSync } = await import('node:fs')
    const home = mkdtempSync(join(tmpdir(), 'aw-partialgc-lookalike-'))
    const repos = join(home, 'repos')
    mkdirSync(repos, { recursive: true })
    // 合法镜像：仓库名自带 `.partial-bar`，结尾**不是** ULID。
    const legit = join(repos, 'abc12345-foo.partial-bar')
    // 真半成品：结尾是 26 位 Crockford base32。
    const real = join(repos, 'abc12345-foo~partial~01KZZZZZZZZZZZZZZZZZZZZZZZ')
    for (const d of [legit, real]) mkdirSync(d, { recursive: true })
    const old = new Date(Date.now() - 48 * 3600_000)
    utimesSync(legit, old, old)
    utimesSync(real, old, old)

    const r = await workspaceMaintenanceFilesystemForTest(home).runPartialCloneGc(
      Date.now(),
      30 * 60 * 1000,
    )
    expect(existsSync(legit), '合法镜像绝不能被删').toBe(true)
    expect(existsSync(real)).toBe(false)
    expect(r.scanned, '只有真半成品进扫描面').toBe(1)
  })

  test('年龄阈值随配置的克隆超时放大（长超时下不得删掉仍在写的 partial）', async () => {
    const { mkdirSync, existsSync, utimesSync } = await import('node:fs')
    const home = mkdtempSync(join(tmpdir(), 'aw-partialgc-timeout-'))
    const repos = join(home, 'repos')
    mkdirSync(repos, { recursive: true })
    const dir = join(repos, 'abc12345-slow~partial~01KZZZZZZZZZZZZZZZZZZZZZZZ')
    mkdirSync(dir, { recursive: true })
    // 30 小时前建的：默认 24h 判据会删，但配置了 48h 克隆超时时它可能还在写
    // （顶层 mtime 不随 .git/objects/pack 的写入更新）。
    const old = new Date(Date.now() - 30 * 3600_000)
    utimesSync(dir, old, old)

    expect(
      (
        await workspaceMaintenanceFilesystemForTest(home).runPartialCloneGc(
          Date.now(),
          48 * 3600_000,
        )
      ).removed,
    ).toBe(0)
    expect(existsSync(dir), '长克隆超时下不得删').toBe(true)
    // 不给超时（或超时很短）时仍按 24h 收。
    expect(
      (
        await workspaceMaintenanceFilesystemForTest(home).runPartialCloneGc(
          Date.now(),
          30 * 60 * 1000,
        )
      ).removed,
    ).toBe(1)
    expect(existsSync(dir)).toBe(false)

    rmSync(home, { recursive: true, force: true })
  })

  test('repos 目录不存在时安全返回（首次启动 / 从未克隆过）', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-partialgc-empty-'))
    expect(
      await workspaceMaintenanceFilesystemForTest(home).runPartialCloneGc(
        Date.now(),
        30 * 60 * 1000,
      ),
    ).toEqual({ scanned: 0, removed: 0 })
    rmSync(home, { recursive: true, force: true })
  })

  test('已挂进每小时 GC（否则函数写了也没人调）', () => {
    // RFC-399 B1：作业体从 platform 分派器迁到 owner；RFC-724：`worktreeGc` 随回收协议归 task-execution
    // 的 application/maintenanceJobs.ts，partial 段经 source-control 的公开命令执行。bootstrap 装配表按作业键挂上、
    // 并把 source-control 的命令交进去；两处都要在，才算「挂进每小时 GC」。
    const bindings = readSrc(
      resolve(import.meta.dir, '..', 'src', 'bootstrap', 'maintenanceJobBindings.ts'),
      'utf8',
    )
    expect(bindings).toContain('...createTaskExecutionMaintenanceJobHandlers(')
    expect(bindings).toContain('sourceControlWorkspace: commands.workspace')
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'maintenanceJobs.ts',
      ),
      'utf8',
    )
    // 光有实现不算数——二轮门自查的老教训：判据算得对 ≠ 有人用。
    const i = src.indexOf('async worktreeGc(input) {')
    expect(i, 'GC ticker 应存在').toBeGreaterThan(-1)
    const ticker = src.slice(i, i + 1600)
    expect(ticker).toContain('commands.sourceControlWorkspace.runGcPhase({')
    // 两个参数都得接上：年龄阈值要随配置的克隆超时放大（否则长超时下会删掉仍在写的
    // partial），而删除必须 await（同步 rmSync 一个接近完整镜像体量的目录会把 Bun 的
    // 单事件循环冻住，取消请求与 timer 全排在它后面）。
    expect(ticker, '必须把 gitCloneTimeoutMs 传下去').toContain('gitCloneTimeoutMs:')
    expect(ticker, '调用点要 await').toMatch(/await commands\.sourceControlWorkspace\.runGcPhase\(/)
    // ⚠️ 上面那条测的是**调用点**的 await，与「删除原语是不是同步的」完全两码事
    // ——五轮门自查实测：把函数体里的 `await rm` 改回 `rmSync`，用例全绿（函数是
    // async，rmSync 照样过 typecheck）。真正要防的是同步递归删除冻住 Bun 的单事件
    // 循环，所以锁必须落在函数体本身。
    const gcSrc = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'nodeWorkspaceMaintenanceFilesystem.ts',
      ),
      'utf8',
    )
    const at = gcSrc.indexOf('async runPartialCloneGc(')
    const fn = gcSrc.slice(at, gcSrc.indexOf('\n    },', at))
    // RFC-356 T5：同上，删除走 `removeDirectoryWithRetry`（异步 + 退避）。
    expect(fn, '必须用异步删除原语').toMatch(/await removeDirectoryWithRetry\(path/)
    expect(fn, '不得退回同步 rmSync').not.toMatch(/rmSync\(path/)
  })
})

// RFC-287 第五轮门 · 对抗面的两条 P1。两条都精确落在**本 RFC 新增的面**上，且都
// 是「我上一轮的修复没关上」——不是原始需求没做。
describe('RFC-287 五轮门 —— 对抗输入', () => {
  test('F1：合法仓库名不得与半成品目录同形（分隔符必须是 slug 产不出的字符）', async () => {
    const { gitUrlCacheKeyWith, parseGitUrl } = await import('@agent-workflow/shared')
    const { sha1Hex } = await import('@/platform/contracts/hash')
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'nodeWorkspaceMaintenanceFilesystem.ts',
      ),
      'utf8',
    )
    const m = src.match(/const PARTIAL_CLONE_DIRECTORY = (\/.+\/)\n/)
    expect(m, 'GC 应有半成品判据').not.toBeNull()
    const re = new RegExp(m![1]!.slice(1, -1))

    // 四轮门那版判据（`.partial-<ULID>` 锚结尾）在这个输入上**误命中**：
    // cacheSlug 的白名单是 [A-Za-z0-9._-]，既产得出 `.partial-` 也产得出 26 位
    // Crockford base32，于是这个**正常**仓库的 canonical 镜像目录与半成品逐字同形，
    // 会被整个 rm -rf，而 cached_repos.local_path 还指着它。
    const hostile = 'https://github.com/acme/foo.partial-01ARZ3NDEKTSV4RRFFQ69G5FAV.git'
    const k = gitUrlCacheKeyWith(parseGitUrl(hostile) as never, sha1Hex)
    const canonical = `${k.hash}-${k.slug}`
    expect(canonical, '前提复核：这个仓库名确实产出带 .partial-<ULID> 的目录').toMatch(
      /\.partial-[0-9A-HJKMNP-TV-Z]{26}$/,
    )
    expect(re.test(canonical), '合法镜像目录绝不能被判成半成品').toBe(false)

    // 反向：真半成品仍必须被认出来。分隔符取自生产者本身，避免两边各写各的。
    const cache = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'local',
        'repositoryMirrorCache.ts',
      ),
      'utf8',
    )
    const sep = cache.match(/\$\{slug\}(.+?)\$\{ulid\(\)\}/)
    expect(sep, '生产者应有半成品目录命名').not.toBeNull()
    expect(re.test(`abc12345-any${sep![1]!}01ARZ3NDEKTSV4RRFFQ69G5FAV`)).toBe(true)
    // 分隔符必须用 slug **产不出**的字符——这才是结构性正解（正则收窄只是缩小窗口）。
    expect(sep![1]!, '分隔符必须落在 [A-Za-z0-9._-] 之外').toMatch(/[^A-Za-z0-9._-]/)
  })

  test('F2：ref 不得被当成 git 选项（--lock 会让工作树永久锁死、AC-11 承诺失效）', () => {
    // `git rev-parse` 对不认识的 flag **以 exit 0 原样回显**，于是 ref="--lock" 会一路
    // 穿到 `worktree add` 的 argv 里被当成选项：工作树建成且被锁，prune exit 0 但不清、
    // remove --force 128 ⇒ AC-11 重试永久撞 "missing but locked worktree"，而本 RFC 新加
    // 的 reclaimStalePrepArtifacts 三步全 exit 0、对锁定注册项完全免疫。
    // 本 RFC 还把 ref 持久化进 base_branch 并在每次重试/boot 重放 ⇒ 一次性输入变永久毒化。
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'local',
        'gitRepository.ts',
      ),
      'utf8',
    )
    const i = src.indexOf('const baseRev = await runGit(')
    expect(i).toBeGreaterThan(-1)
    const call = src.slice(i, src.indexOf('\n  )', i) + 4)
    expect(call, '必须 --verify（拒绝非 revision）').toContain("'--verify'")
    expect(call, '必须 ^{commit}（强制解析到提交）').toContain('^{commit}')
    expect(call, '必须 -- 终结选项解析').toMatch(/,\s*'--'\s*\]/)
    expect(call, '不得退回裸 rev-parse').not.toMatch(/\['rev-parse', base\]/)
  })
})

// RFC-287 五轮门 · Codex「专审第四轮修复」抓到的 6 条新回归 + 1 条没修净的老问题。
// 共同点:全部是**修复自身的收尾**没做干净,不是原始需求没做。
describe('RFC-287 五轮门 —— 第四轮修复的收尾', () => {
  // RFC-725: the reclaim moved verbatim into source-control (with the `{appHome}/worktrees` layout it scans).
  const reclaim = (): string => {
    const src = readSrc(STALE_PREPARATION_RECLAIM, 'utf8')
    const i = src.indexOf('async function reclaimStalePrepArtifacts(')
    expect(i, '应有 reclaimStalePrepArtifacts').toBeGreaterThan(-1)
    return src.slice(i, src.indexOf('\n}\n', i))
  }

  test('F8：准备行的「更新的尝试」判据用 retryIndex，不用 id 序', () => {
    // `nodeRunMint` 用普通 `ulid()` 而非 monotonicFactory —— 实测同毫秒 2000 对里
    // 989 对「后生成的反而更小」。一度为了让 G8 ratchet 变绿改用 id 序比较器，
    // 结果同毫秒铸出的两条准备行会被判反、两边都点不动。
    // `__repo_prep__` 没有 clarify/parent/iteration 分叉，retryIndex 就是因果序。
    // RFC-359 AC-1（第 9 刀）改锚：`retry` 两份实现合一，这道门随之搬进**留下的那一份**
    // （`taskRouteOperations.ts` 的 `retryNodeProjection`，两个 provider 共用）。
    // 判据一个字没改，锚跟着实现走——不改锚的后果是**假绿**：`indexOf` 取不到就是 -1，
    // 上面那条 `toBeGreaterThan(-1)` 会红（这次红了），但下面那条 `not.toContain` 会永远绿。
    // RFC-681 改锚：retry 迁入 task-execution 的 application（`application/taskRoutes/retryNode.ts`）。
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'taskRoutes',
        'retryNode.ts',
      ),
      'utf8',
    )
    const i = src.indexOf("'repo-prep-superseded'")
    expect(i).toBeGreaterThan(-1)
    const around = src.slice(Math.max(0, i - 1200), i)
    // RFC-395 II-a A3 moved the comparison into the oracle; lock both the argument and its implementation.
    expect(around, '必须按 retryIndex 判').toContain('attemptIndexGreaterThan: target.retryIndex')
    const picker = readSrc(
      join(
        import.meta.dir,
        '../src/modules/task-execution/infrastructure/migration/oracle/pickers.ts',
      ),
      'utf8',
    )
    expect(picker, 'oracle 必须严格比较 retryIndex').toContain(
      'row.retryIndex > filter.attemptIndexGreaterThan',
    )
    expect(around, '不得用 id 序比较器（ULID 同毫秒不单调）').not.toContain('isFresherNodeRun(')
  })

  test('F4：删除残留 worktree 必须异步（本函数在请求路径上）', () => {
    // 它跑在 retryRepoPreparation 的后台分叉**之前**，同步递归删除一个几十 GB 的
    // 残留 worktree 会把 Bun 的单事件循环冻到遍历结束。
    // RFC-356 T4：删除原语收敛成全仓唯一的 `removeDirectoryWithRetry`（内部 await
    // `fs/promises.rm`，并在 Windows 上退避重试）。守卫锁的判据不变——必须 await、
    // 不得退回同步递归删除——只是跟着换了拼写。
    const body = reclaim()
    expect(body).toMatch(/await removeDirectoryWithRetry\(leaf/)
    expect(body, '不得退回同步 rmSync').not.toMatch(/rmSync\(leaf/)
  })

  test('F5：目录扫描抛出不得穿出去（否则租约泄漏、任务永久卡 pending）', () => {
    // 本函数在 CAS 回 pending + attach 租约之后、后台补偿闭包之前。readdirSync 裸在
    // try 外时，把 worktrees 换成普通文件就能让它抛 ENOTDIR ⇒ 无人 release 租约。
    const body = reclaim()
    const at = body.indexOf('readdirSync(')
    expect(at).toBeGreaterThan(-1)
    // readdirSync 之前必须已经进了 try。
    const before = body.slice(0, at)
    expect(before.lastIndexOf('try {'), 'readdirSync 必须在 try 内').toBeGreaterThan(
      before.lastIndexOf('} catch'),
    )
  })

  test('F6：worktree prune 必须持 registry 锁（与 add/remove 同一把）', () => {
    // prune 会改 common-dir registry：不持锁时会观察并删掉另一个任务正在 add 的
    // 半初始化注册项。util/git.ts 的锁注释里记着这类真实事故。
    // RFC-593 / RFC-725: the reclaim is source-control's own; its prune holds the registry lock inline.
    const body = reclaim()
    expect(body).toMatch(
      /await withWorktreeRegistryLock\(localPath, \(\) => runGit\(localPath, \['worktree', 'prune'\]\)\)/,
    )
  })

  test('F1：引用计数必须用领养后的真实行 id（不是可能为幽灵的那个）', () => {
    const src = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'local',
        'repositoryMirrorCache.ts',
      ),
      'utf8',
    )
    // 冷路径返回处的计数与 `cached.id` 同源。
    expect(src).toMatch(/await deps\.store\.cachedRepoReferenceCount\(rowId\)/)
    expect(src, '不得对幽灵 id 计数').not.toMatch(
      /await deps\.store\.cachedRepoReferenceCount\(id\)/,
    )
  })
})

// 五轮门 F2（用户拍板）：准备行置 done 必须与回填**同事务**。
// 分成两个事务时存在一段必经中间态（三张投影表已提交、prep 还是 running），崩溃落在
// 那里 ⇒ 任务能跑完全部业务节点而审计历史永久停在「准备被中断」，且违反 AC-10。
describe('RFC-287 五轮门 —— 回填与准备行 done 的原子性', () => {
  test('回填与 setNodeRunStatusTx 共用一个事务回调（不是事务后的下一次 await）', () => {
    const src = readSrc(DEFERRED_PREPARATION, 'utf8')
    // 无 effect 上下文时由中立写事务消费该回调；有上下文时走 closed
    // workspace-preparation settlement DTO，由 provider infrastructure 把 effect 与
    // 同一份投影写进一个事务，不能把事务句柄暴露到 application port。
    //
    // RFC-359 W10：回调的签名从 bun:sqlite 专属的同步 `(tx: LegacySqliteTaskTransaction): void`
    // 换成中立的 `async (tx: PersistenceTx): Promise<void>`，消费它的边界从 `dbTxSync`
    // 换成 `withTaskExecutionWrite`。本条守卫锁的**意图**没变（回填与 prep 置 done 必须同事务），
    // 只是锚点跟着改名走；行为判据在
    // `tests/rfc359-w10-task-execution-sync-transaction-cutover.test.ts` ⑥⑦（两引擎各一遍，
    // 含「最后一步失败时前三张表全部回滚」）。
    const at = src.indexOf(
      'const persistPreparedProjection = async (tx: PersistenceTx): Promise<void> => {',
    )
    expect(at, '应有唯一的准备投影事务回调').toBeGreaterThan(-1)
    // 回调体用**括号配平**切（内层还有多个 `})`，取第一个会切在半路）。
    const open = src.indexOf('{', at)
    let depth = 1
    let i = open + 1
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === '{') depth++
      else if (src[i] === '}') depth--
    }
    const tx = src.slice(open + 1, i - 1)
    const txEnd = i
    // RFC-359 W10：中立事务里每条语句都要 await，prettier 于是把 `tx.update(tasks)` 折成
    // `await tx\n  .update(tasks)`；锚点跟着放宽到「同一条语句里 tx 后面接 .update(tasks)」。
    expect(tx, '任务投影回填必须在事务回调内').toMatch(
      /await createTaskPreparationParticipantInTx\(tx\)\.writeWorkspace\(/,
    )
    const participant = readSrc(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules/task-execution/infrastructure/taskPreparationParticipant.ts',
      ),
      'utf8',
    )
    expect(participant, '同一事务句柄内仍写 Task 投影').toMatch(/await tx\s*\.update\(tasks\)/)
    expect(participant, '同一事务句柄内仍写挂载行').toMatch(
      /await tx\.insert\(taskRepositoryMounts\)/,
    )
    expect(participant, '同一事务句柄内仍写显式目录').toMatch(
      /await writeTaskWorkspaceDirectoriesInTx\(\s*tx,/,
    )

    expect(tx, 'prep 置 done 必须在事务内').toMatch(
      /setNodeRunStatusInTransaction\(\{[\s\S]{0,200}nodeRunId: prepRunId[\s\S]{0,120}to: 'done'/,
    )
    // 两条执行路径都保持原子性；effect 路径只能传 closed projection，不能把
    // SQLite transaction callback 穿过 provider-neutral contract。
    const after = src.slice(txEnd)
    expect(after.slice(0, 900), '兼容路径必须把完整回调交给中立写事务').toMatch(
      /await withTaskExecutionWrite\(deps\.db, persistPreparedProjection\)/,
    )
    expect(after.slice(0, 1_800), 'effect 路径必须调用具名 workspace settlement port').toMatch(
      /await prepEffect\.succeedWorkspacePreparation\([\s\S]{0,1400}repositories: preparedRepoRows/,
    )
    expect(after.slice(0, 1_800), 'effect 路径不得透传事务回调').not.toMatch(
      /succeedWorkspacePreparation\([\s\S]{0,1400}persistPreparedProjection/,
    )
    // 反向：事务**之后**不得再有一次异步的 prep-done 写入（那就是旧形态）。
    expect(after.slice(0, 600), '事务后不得再异步置 done').not.toMatch(
      /await deps\.nodeRuns\.set\(\{[\s\S]{0,200}nodeRunId: prepRunId[\s\S]{0,120}to: 'done'/,
    )
  })
})

// AC-9 的**正向**那半：「网络类失败在窗口内重试并最终成功」。
// 五轮门终局对账点名它零用例——现有 G6 夹具全是黑洞地址（永不可能成功），所以把
// 整个重试循环删掉也不会翻红，G6 的价值从未被兑现过。
// 这里造一个 **fail-once** 远端：先关着端口让首次克隆失败，2.5 秒后在同一端口起真
// git smart-HTTP，窗口内的下一次退避重试就该成功。
describe('RFC-287 AC-9 —— 网络类失败在窗口内重试并最终成功', () => {
  // AC-9 的**正向**那半。五轮门终局对账点名它零用例——既有 G6 夹具全是黑洞地址
  // （永不可能成功），所以把整个重试循环删掉也不会翻红，G6 的价值从未被兑现。
  //
  // ⚠️ 为什么不用「真远端先挂后起」的夹具（试了三版，全部在 CI 与本地都不稳）：
  //   ①路径 404 被分类器判 **permanent**（合理），压根不进窗口；
  //   ②连接被拒那次尝试**握着 `withUrlLock`**，后续尝试撞 `resolveCachedRepo(...)
  //     timed out`，那是锁等待超时、不是网络失败；
  //   ③「先 listen(0) 拿端口再 close」的端口在 4 分片并发的 CI 上会被别的测试抢走
  //     （实撞：ubuntu 18ms 就红，连首次克隆都没跑到）。
  // 三者叠在一起，夹具是在和生产的锁/超时机制正面打架，而不是在验 G6。
  //
  // 改为**按窗口循环的判据面**验，这正是「重试并最终成功」依赖的那一条：只要一次
  // 失败被判为可重试且窗口还有余量，循环就必须再跑一轮 —— 删掉 `isRetryableGitFailure`
  // 那道判据或把循环改成单次，下面的断言立刻红（已变异实证）。
  test('可重试 + 窗口有余 ⇒ 必须再跑一轮（重试循环的存续判据）', () => {
    const src = readSrc(DEFERRED_PREPARATION, 'utf8')
    const at = src.indexOf('let backoffMs = 1_000')
    expect(at, '应有窗口重试循环').toBeGreaterThan(-1)
    const loop = src.slice(at, src.indexOf('\n  if (prepared.earlyError !== null', at))
    // ①循环体存在且真的会重跑物化（不是只算一遍）。
    // RFC-359 AC-1（plan §5hn 批次二 ①）：被调用者改名——`materializeSpace` 是 SQLite 适配壳
    // （`repositoryWorkspace` 缺省回落到 `composeSqliteRepositoryWorkspaceStore`），
    // 延后准备这一步收成两个引擎共用之后直接打中立面 `materializeSpaceWithProvider`。
    // 判据要锁的是「循环里真的会再物化一次」，所以两个名字都接受。
    expect(loop).toMatch(/for \(;;\) \{/)
    // RFC-363: each iteration enters the durable participant; pre-journal Tasks
    // retain the original materializer. Both calls must remain inside this loop.
    // RFC-478: the moved loop calls the same function from its definition site
    // (`infrastructure/durableRepositoryPreparation.ts`) instead of a re-export in the composition.
    expect(loop).toContain('await prepareDurableRepositoryWorkspace(')
    expect(loop).toMatch(/prepared\s*=\s*durable\s*\?\?\s*\(await prepareLegacyDeferredWorkspace\(/)
    expect(src).toContain('deps.repositoryPreparation.legacy.prepare')
    // ②成功即出（earlyError 为 null 就 break）——否则会白转满窗口。
    expect(loop).toMatch(/if \(prepared\.earlyError === null\) break/)
    // ③**先判可重试、再看窗口**：反过来会让永久失败也白耗一次退避。
    const retryAt = loop.indexOf('isRetryableGitFailure(')
    const windowAt = loop.indexOf('windowDeadline - Date.now()')
    expect(retryAt, '必须有可重试判据').toBeGreaterThan(-1)
    expect(windowAt, '必须有窗口判据').toBeGreaterThan(-1)
    expect(retryAt, '先判可重试、再看窗口').toBeLessThan(windowAt)
    // ④退避睡穿窗口时不再起新一轮（「最多等 W」这句话才成立）。
    expect(loop).toMatch(/if \(backoffMs >= remaining\) break/)
    // ⑤退避真的在增长（固定间隔会把窗口耗成密集重试）。
    expect(loop).toMatch(/backoffMs = Math\.min\(backoffMs \* 2/)
  })

  // 分类器那一半（「什么算网络类」）由 `shared/tests/rfc287-git-failure-class.test.ts`
  // 按行为直测，含 5xx/429/HTTP 版本形态与 permanent-first 顺序；两边合起来覆盖
  // 「网络类失败 → 进窗口 → 再跑一轮 → 成功即出」的完整链路。
  test('分类器与窗口判据同源（两边不得各判各的）', async () => {
    const { isRetryableGitFailure } = await import('@agent-workflow/shared')
    // 窗口循环里用的就是这个函数——真实的瞬时态必须判可重试。
    expect(isRetryableGitFailure('fatal: unable to access: Could not resolve host: x')).toBe(true)
    expect(isRetryableGitFailure('error: RPC failed; HTTP 502 curl 22')).toBe(true)
    // 反向：鉴权类不得占窗口。
    expect(isRetryableGitFailure('fatal: Authentication failed for x')).toBe(false)
  })
})

// 五轮门终局对账点名的两处「有代码零测试」。
describe('RFC-287 五轮门 —— 补齐零测试的两处', () => {
  test('S4：准备窗口内的 pending 不按 5 分钟判卡死，且文案不再说「调度器没认领」', async () => {
    const { runStuckTaskDetector } =
      await import('@/modules/task-execution/application/lifecycleAlerts/stuckTaskDetector')
    const db = createInMemoryDb()
    const s = await seed(db)
    const id = await launchFailingPrep2(db, s, 's4-exempt')
    // 造回准备窗口形态：pending + 空路径 + 无墓碑，且已经等了 10 分钟。
    await patchTaskFixture(
      db,
      { id },
      { status: 'pending', startedAt: Date.now() - 10 * 60_000, finishedAt: null },
    )

    const operations = taskRecoveryOperations(db)
    const r = await runStuckTaskDetector({ operations, taskIdFilter: [id] })
    const s4 = r.openAlerts.filter((a) => a.rule === 'S4')
    // 10 分钟 < 45 分钟的准备阈值 ⇒ 不该报。
    expect(s4.length, '准备窗口内不得按 5 分钟判卡死').toBe(0)

    // 反向前提复核：把它挪出准备窗口（给个工作树）之后，同样 10 分钟必须**报**
    // ——否则上面那条零断言可能只是因为探测器压根没扫到它。
    await patchTaskFixture(db, { id }, { worktreePath: '/tmp/wt-probe' })
    const r2 = await runStuckTaskDetector({ operations, taskIdFilter: [id] })
    expect(
      r2.openAlerts.filter((a) => a.rule === 'S4').length,
      '前提复核：非准备窗口的同龄 pending 应当报 S4',
    ).toBeGreaterThan(0)
  }, 120_000)

  test('AC-14「删除」这一格已划掉：准备中删除仍 409 并提示先取消', async () => {
    // 用户 2026-08-15 拍板保持该语义：删除要清工作区，而准备中的任务持有驱动租约、
    // git 在跑；先取消（现在能真杀 git）再删是安全的两步。
    const db = createInMemoryDb()
    const s = await seed(db)
    const task = await launchTestTask(
      {
        workflowId: s.workflowId,
        name: 'ac14-delete',
        repoUrl: hangUrl('ac14-delete'),
        inputs: {},
      } as never,
      {
        db,
        actorUserId: s.userId,
        appHome: TEST_HOME,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        cloneTimeoutMs: 30_000,
        gitBaselineSyncWindowMs: 0,
      } as never,
    )
    const { deleteTask } = await import('./helpers/taskDelete')
    let code = ''
    try {
      await deleteTask(db, task.id, {
        effects: composeStandaloneTaskDeletionEffects(),
        executionPermits: testExecutionPermits,
        collaboration: createTaskDeletionCollaborationParticipantInTx,
        activity: { isActive: () => false, awaitReleasedSettled: async () => {} },
        tasksList: testTasksListRealtimeTopic(),
      })
    } catch (err) {
      code = (err as { code?: string }).code ?? String(err)
    }
    expect(code, '准备中的任务不可直接删除').toBe('task-not-terminal')
    // 收尾：取消掉，别把后台克隆留到别的用例里。
    const { cancelViaEngine } = await import('./helpers/cancelEngine')
    await cancelViaEngine(db, task.id).catch(() => {})
  }, 120_000)
})

// 收尾：停止本地桩服务并清理临时 home（见 TEST_HOME 注释）。
afterAll(() => {
  stopLocalFailServer()
  rmSync(TEST_HOME, { recursive: true, force: true })
})
