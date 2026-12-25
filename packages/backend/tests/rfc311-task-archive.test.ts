import { DrizzleNodeExecutionPersistence } from '@/modules/task-execution/infrastructure/nodeExecutionPersistence'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { o2Ports } from './helpers/o2Closure'
import {
  nodeRunFixture,
  readTaskFixtures,
  taskFixture,
  taskRepoFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { seedUnitRow } from './helpers/rfc633ProjectionFixtures'
// RFC-311 T19 — 终态任务树归档出库(proposal §5 C1,用户拍板「归档到归档目录、
// 从表里删除、界面不可见」)。
//
// 这是本 RFC 唯一**会删数据**的能力,所以锁的重点不是「归档成功」,而是那些
// 「不该发生的事一件都没发生」:
//   - 默认关闭(enabled=false / retentionDays=0 都不动任何数据);
//   - 排除条件:整树只要有一个任务非终态、或最近完成时间还在保留期内,整树不动;
//   - 原子性两分支(design §7.1 要求的 kill -9 注入):落盘后崩(rename 前)→ 库
//     里的行必须完好;rename 后崩(删库前)→ boot 恢复把 tmp 提升为正式目录;
//   - manifest 覆盖导出了什么,`db/*.jsonl` 行数与库里一致;runs/logs 目录是**挪移**
//     而不是复制(原地不得残留)。

import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { count, eq } from 'drizzle-orm'

import type { Hono } from 'hono'

import { SYSTEM_USER_ID } from '@agent-workflow/shared'

import { schemaFixtureDb } from './helpers/schemaFixture'
import { cascadeClosure, cascadeEdges, closureOverEdges } from './architecture/cascadeClosure'
import { taskArchiveV3Sections } from '@/modules/task-execution/infrastructure/taskArchiveWire'
import {
  createDrizzleTaskArchiveMaintenanceCommand,
  createFileTaskArchiveContent,
} from '@/modules/task-execution/composition/taskArchiveMaintenance'

const TOKEN = 'a'.repeat(64)

const DAY = 86_400_000
const NOW = 1_788_278_400_000

type Db = PersistenceDb

interface Dirs {
  archiveDir: string
  runsDir: string
  logsDir: string
}

function tmpDirs(): Dirs {
  const root = mkdtempSync(join(tmpdir(), 'aw-rfc311-archive-'))
  const dirs = {
    archiveDir: join(root, 'archive', 'tasks'),
    runsDir: join(root, 'runs'),
    logsDir: join(root, 'logs'),
  }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })
  return dirs
}

async function seedBase(db: Db): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id: 'u1',
    username: 'u1',
    displayName: 'u1',
    role: 'admin',
    createdAt: NOW,
    updatedAt: NOW,
  })
  await workflowFixture(db, { id: 'wf1', name: 'wf', definition: '{}' })
}

interface TaskSeed {
  id: string
  status: 'done' | 'failed' | 'canceled' | 'running' | 'awaiting_human'
  finishedAt: number | null
  parentTaskId?: string
}

async function addTask(
  db: Db,
  seed: TaskSeed,
  lineage?: { executionLineageId: string; lineageSlotPathJson: string },
): Promise<void> {
  await taskFixture(db, {
    id: seed.id,
    name: seed.id,
    workflowId: 'wf1',
    workflowSnapshot: '{}',
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read',
    baseBranch: 'main',
    branch: `agent-workflow/${seed.id}`,
    status: seed.status,
    inputs: '{}',
    startedAt: NOW - 200 * DAY,
    finishedAt: seed.finishedAt,
    runningMs: 0,
    ownerUserId: 'u1',
    launchOrigin: 'manual',
    parentTaskId: seed.parentTaskId ?? null,
    invocationDepth: seed.parentTaskId === undefined ? 0 : 1,
    ...lineage,
  })
  await taskRepoFixture(db, {
    taskId: seed.id,
    repoIndex: 0,
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read',
    branch: `agent-workflow/${seed.id}`,
  })
}

type FixtureLineage = {
  executionLineageId: string
  frames: { stableNodeKey: string; frozenOccurrenceKey: string; workflowRevision: null }[]
}

// Original native seeds keep their trigger; provider seeds retain its measured values.
function createProviderTaskSeed() {
  const lineageByTaskId = new Map<string, FixtureLineage>()
  return async (db: Db, seed: TaskSeed): Promise<void> => {
    const parent =
      seed.parentTaskId === undefined ? undefined : lineageByTaskId.get(seed.parentTaskId)
    const frames = [
      ...(parent?.frames ?? []),
      {
        stableNodeKey: parent === undefined ? 'task-root' : 'child-task',
        frozenOccurrenceKey: seed.id,
        workflowRevision: null,
      },
    ]
    const executionLineageId = parent?.executionLineageId ?? seed.id
    await addTask(db, seed, { executionLineageId, lineageSlotPathJson: JSON.stringify(frames) })
    lineageByTaskId.set(seed.id, { executionLineageId, frames })
  }
}

async function addRunWithEvents(db: Db, taskId: string, runId: string, events: number) {
  const { nodeRunEvents } = tablesOf(db)
  await nodeRunFixture(db, {
    id: runId,
    taskId,
    nodeId: 'n1',
    status: 'done',
    startedAt: NOW - 200 * DAY,
    finishedAt: NOW - 199 * DAY,
  })
  for (let i = 0; i < events; i += 1) {
    await insertOne(db, nodeRunEvents, {
      nodeRunId: runId,
      ts: NOW - 200 * DAY + i,
      kind: 'text',
      payload: `line-${i}`,
    })
  }
}

async function taskCount(db: PersistenceDb): Promise<number> {
  const { tasks } = tablesOf(db)
  const r = await db.select({ n: count() }).from(tasks)
  return r[0]?.n ?? 0
}

describeEachProvider('RFC-311 T19 — task archive', (harness) => {
  test('is off by default: neither disabled nor zero-retention touches any row', async () => {
    const db = harness.db
    const addTask = createProviderTaskSeed()
    const dirs = tmpDirs()
    await seedBase(db)
    await addTask(db, { id: 'old', status: 'done', finishedAt: NOW - 300 * DAY })

    expect(
      (
        await createDrizzleTaskArchiveMaintenanceCommand(
          db,
          o2Ports(db).collaborationReads.archive,
          o2Ports(db).recoveryEvents,
          { content: createFileTaskArchiveContent() },
        ).runSweep({ enabled: false, retentionDays: 90 }, { ...dirs, now: NOW })
      ).archived,
    ).toHaveLength(0)
    expect(
      (
        await createDrizzleTaskArchiveMaintenanceCommand(
          db,
          o2Ports(db).collaborationReads.archive,
          o2Ports(db).recoveryEvents,
          { content: createFileTaskArchiveContent() },
        ).runSweep({ enabled: true, retentionDays: 0 }, { ...dirs, now: NOW })
      ).archived,
    ).toHaveLength(0)
    expect(await taskCount(db)).toBe(1)
    expect(readdirSync(dirs.archiveDir)).toEqual([])
  })

  test('a whole tree is excluded when any member is non-terminal or still inside the window', async () => {
    const db = harness.db
    const addTask = createProviderTaskSeed()
    await seedBase(db)
    // ① 有一个后代仍在运行 ⇒ 整树不动。
    await addTask(db, { id: 'r1', status: 'done', finishedAt: NOW - 300 * DAY })
    await addTask(db, {
      id: 'r1-child',
      status: 'running',
      finishedAt: null,
      parentTaskId: 'r1',
    })
    // ② 全终态但后代最近才完成 ⇒ 整树不动(root 自己早已超期)。
    await addTask(db, { id: 'r2', status: 'done', finishedAt: NOW - 300 * DAY })
    await addTask(db, {
      id: 'r2-child',
      status: 'done',
      finishedAt: NOW - 2 * DAY,
      parentTaskId: 'r2',
    })
    // ③ 干净的可归档树。
    await addTask(db, { id: 'r3', status: 'failed', finishedAt: NOW - 300 * DAY })

    const trees = await createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      { content: createFileTaskArchiveContent() },
    ).preview({
      retentionDays: 90,
      maxTrees: 10,
      now: NOW,
    })
    expect(trees.map((t) => t.rootTaskId)).toEqual(['r3'])
  })

  test('archiving exports the tree, moves runs/logs, and clears the rows', async () => {
    const db = harness.db
    const addTask = createProviderTaskSeed()
    const dirs = tmpDirs()
    await seedBase(db)
    await addTask(db, { id: 'root', status: 'done', finishedAt: NOW - 300 * DAY })
    await addTask(db, {
      id: 'child',
      status: 'done',
      finishedAt: NOW - 299 * DAY,
      parentTaskId: 'root',
    })
    await addRunWithEvents(db, 'root', 'run-root', 3)
    await addRunWithEvents(db, 'child', 'run-child', 2)
    const nodes = new DrizzleNodeExecutionPersistence(db)
    await nodes.patch({
      nodeRunId: 'run-root',
      values: { config: { promptText: 'p'.repeat(70_000) } },
    })
    await nodes.upsertOutputs({
      nodeRunId: 'run-child',
      outputs: [{ portName: 'out', content: 'o'.repeat(70_000) }],
    })

    const { reviewNodeReviewers, nodeRunEvents, taskExecutionMaintenanceClaims } = tablesOf(db)
    const { nodeRuns } = tablesOf(db)
    await insertOne(db, reviewNodeReviewers, {
      taskId: 'root',
      reviewNodeId: 'review-node',
      reviewerUserId: 'u1',
      assignedByUserId: 'u1',
      assignedAt: NOW - 250 * DAY,
    })
    // RFC-731: the change narrative is for online reading only; it goes with the task and is not exported.
    await insertOne(db, tablesOf(db).changeNarratives, {
      taskId: 'root',
      narrativeJson: null,
      attemptId: 'digest:attempt',
      attemptState: 'failed',
      attemptStartedAt: NOW - 300 * DAY,
      attemptFinishedAt: NOW - 300 * DAY,
      attemptErrorCode: 'narrative-failed',
      attemptError: 'x',
    })
    for (const id of ['root', 'child']) {
      mkdirSync(join(dirs.runsDir, id), { recursive: true })
      writeFileSync(join(dirs.runsDir, id, 'prompt.md'), `prompt of ${id}`, 'utf-8')
      mkdirSync(join(dirs.logsDir, id), { recursive: true })
      writeFileSync(join(dirs.logsDir, id, 'x.jsonl'), '{}\n', 'utf-8')
    }

    // Exercise the active provider-neutral pipeline, not the retired service implementation.
    const archived = await createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      { content: createFileTaskArchiveContent() },
    ).runSweep({ enabled: true, retentionDays: 90 }, { ...dirs, now: NOW })
    expect(archived.archived).toHaveLength(1)
    const publications = await db.select().from(tablesOf(db).contentPublications)
    expect(
      publications.filter(
        (row) => row.owner === 'node-run-output' || row.owner === 'node-run-prompt',
      ),
    ).toHaveLength(2)
    expect(publications.every((row) => row.state === 'releasing')).toBe(true)

    const result = archived.archived[0]!

    // 库里清空。
    expect(await taskCount(db)).toBe(0)
    const runsLeft = await db.select({ n: count() }).from(nodeRuns)
    expect(runsLeft[0]?.n ?? 0).toBe(0)
    const eventsLeft = await db.select({ n: count() }).from(nodeRunEvents)
    expect(eventsLeft[0]?.n ?? 0).toBe(0)
    expect(await db.select().from(tablesOf(db).changeNarratives)).toEqual([])

    // 目录自描述:manifest + 逐表 JSONL。
    const dir = join(dirs.archiveDir, 'root')
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')) as {
      schemaVersion: number
      taskIds: string[]
      rows: Record<string, number>
      digest: string
      terminalMaintenance: {
        claim: { id: string; state: string; memberSetDigest: string }
        members: Array<{ taskId: string }>
      }
    }
    expect(manifest.schemaVersion).toBe(3)
    expect(manifest.taskIds.sort()).toEqual(['child', 'root'])
    expect(manifest.rows.tasks).toBe(2)
    expect(manifest.rows.node_runs).toBe(2)
    expect(manifest.rows.node_run_events).toBe(5)
    // RFC-371 v2: run-observation calls are accounting facts outside the task
    // tree (no FK); archival neither copies nor deletes them.
    expect(manifest.rows.task_execution_observation_sources).toBeUndefined()
    expect(manifest.rows.change_narratives).toBeUndefined()
    expect(manifest.rows.task_repository_mounts).toBe(2)
    expect(manifest.rows.review_node_reviewers).toBe(1)
    expect(manifest.rows.task_execution_owners).toBe(0)
    expect(manifest.rows.task_execution_intents).toBe(0)
    expect(manifest.rows.task_execution_effects).toBe(0)
    expect(manifest.rows.task_execution_effect_attempts).toBe(0)
    expect(manifest.rows.task_execution_effect_fences).toBe(0)
    expect(manifest.rows.task_execution_lineage_operation_records).toBe(0)
    expect(manifest.terminalMaintenance.claim).toMatchObject({ state: 'claimed' })
    expect(manifest.terminalMaintenance.claim.memberSetDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(manifest.terminalMaintenance.members.map((member) => member.taskId)).toEqual([
      'child',
      'root',
    ])
    expect(manifest.digest).toMatch(/^[a-f0-9]{64}$/)

    const durableClaim = (
      await db
        .select()
        .from(taskExecutionMaintenanceClaims)
        .where(eq(taskExecutionMaintenanceClaims.id, manifest.terminalMaintenance.claim.id))
    )[0]
    expect(durableClaim?.state).toBe('completed')

    const taskLines = readFileSync(join(dir, 'db', 'tasks.jsonl'), 'utf-8')
      .trim()
      .split('\n')
    expect(taskLines).toHaveLength(2)
    expect(JSON.parse(taskLines[0]!)).toMatchObject({ rootTaskId: 'root' })
    const definitions = readFileSync(join(dir, 'db', 'task_definitions.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(definitions).toHaveLength(2)
    expect(
      definitions.every((row) => row.subjectKind === 'workflow' && row.sourceId === 'wf1'),
    ).toBe(true)
    const eventLines = readFileSync(join(dir, 'db', 'node_run_events.jsonl'), 'utf-8')
      .trim()
      .split('\n')
    expect(eventLines).toHaveLength(5)
    expect(
      JSON.parse(readFileSync(join(dir, 'db', 'review_node_reviewers.jsonl'), 'utf-8').trim()),
    ).toMatchObject({ taskId: 'root', reviewNodeId: 'review-node', reviewerUserId: 'u1' })

    // runs/logs 是**挪移**:归档目录里有、原地没有。
    expect(readFileSync(join(dir, 'runs', 'root', 'prompt.md'), 'utf-8')).toBe('prompt of root')
    expect(existsSync(join(dirs.runsDir, 'root'))).toBe(false)
    expect(existsSync(join(dirs.logsDir, 'child'))).toBe(false)
    expect(result.dir).toBe(dir)
  })

  test('boot recovery promotes a post-rename crash and discards a pre-delete one (crash branch B)', async () => {
    const db = harness.db
    const addTask = createProviderTaskSeed()
    const dirs = tmpDirs()
    await seedBase(db)
    await addTask(db, { id: 'still-here', status: 'done', finishedAt: NOW - 300 * DAY })

    // 残留 tmp ①:对应任务仍在库里(说明崩在删库之前)⇒ 丢弃,下轮重做。
    mkdirSync(join(dirs.archiveDir, '.tmp-still-here', 'db'), { recursive: true })
    // 残留 tmp ②:对应任务已不在库里(崩在 rename 与删库之间的窗口,行已删)⇒
    // 提升为正式目录,否则数据就真的没了。
    mkdirSync(join(dirs.archiveDir, '.tmp-gone', 'db'), { recursive: true })
    writeFileSync(
      join(dirs.archiveDir, '.tmp-gone', 'manifest.json'),
      '{"schemaVersion":2}',
      'utf-8',
    )

    // RFC-359 W3-T15-B：`.tmp-*` 收尾在模块的 SQLite 适配器里（与 PostgreSQL 共用一份规则），
    // legacy 的 recoverInterruptedArchives 只续做 RFC-328 认领并交出 claimedRoots。
    const recovered = await createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      { content: createFileTaskArchiveContent() },
    ).recover(dirs)
    expect(recovered.promoted).toEqual(['gone'])
    expect(recovered.discarded).toEqual(['still-here'])
    expect(existsSync(join(dirs.archiveDir, 'gone', 'manifest.json'))).toBe(true)
    expect(existsSync(join(dirs.archiveDir, '.tmp-still-here'))).toBe(false)
    // 库里的行没被恢复流程碰过。
    expect(await taskCount(db)).toBe(1)
  })

  test('the sweep is bounded per tick and reports failures without touching the database', async () => {
    const db = harness.db
    const addTask = createProviderTaskSeed()
    const dirs = tmpDirs()
    await seedBase(db)
    for (let i = 0; i < 3; i += 1) {
      await addTask(db, { id: `t${i}`, status: 'done', finishedAt: NOW - 300 * DAY })
    }
    const result = await createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      { content: createFileTaskArchiveContent() },
    ).runSweep({ enabled: true, retentionDays: 90, maxTreesPerSweep: 2 }, { ...dirs, now: NOW })
    expect(result.archived).toHaveLength(2)
    expect(result.skipped).toBe(0)
    // 有界:剩下的那棵留给下一拍。
    expect(await taskCount(db)).toBe(1)
    const rest = await readTaskFixtures(db).then((rows) => rows.map((row) => ({ id: row.id })))
    expect(rest).toHaveLength(1)
    expect(
      await readTaskFixtures(db, { id: rest[0]!.id }).then((rows) =>
        rows.map((row) => ({ id: row.id })),
      ),
    ).toHaveLength(1)
  })
})

// design §7.1 的第二半:「另有 admin API + 设置页维护区『按条件批量归档』手动入口
// (审计行记录操作者与数量)」。审计行是这条路径唯一的事后证据——归档把任务行删了,
// 之后除了 task_archive_audit,库里再没有任何地方能回答「谁在什么时候删了什么」。
async function auditRows(db: PersistenceDb) {
  const { taskArchiveAudit } = tablesOf(db)
  return db.select().from(taskArchiveAudit)
}

describeEachProviderHttpApplication(
  'RFC-311 T19 — 手动批量归档入口与审计行',
  {
    token: TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 17,
    tempPrefix: 'aw-rfc311-manual-',
  },
  (scope) => {
    /**
     * RFC-359 AC-6：app home 与 `AGENT_WORKFLOW_HOME` 归作用域（`open()` 现建、afterEach 删）。
     * 用例仍然要拿到那个 home——归档产物（`archive/tasks/<id>/manifest.json`）就落在它下面。
     * 要改配置的用例走 `open({ config })`：应用读的是作用域现建的 configPath，
     * 自己往别处写 config.json 会被整份绕开。
     */
    async function appWith(
      config?: Readonly<Record<string, unknown>>,
    ): Promise<{ db: PersistenceDb; app: Hono; home: string }> {
      const opened = await scope.open(config === undefined ? undefined : { config })
      return { db: scope.harness.db, app: opened.app, home: opened.appHome }
    }

    async function post(app: Hono, body: unknown): Promise<Response> {
      return app.request('/api/tasks/archive', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    }

    /** RFC-633 §7.2: mark manually seeded archived-candidate tasks as projected before calling POST /api/tasks/archive. */
    async function seedProjected(db: Db, id: string, terminalAt: number): Promise<void> {
      await seedUnitRow(db, {
        unitId: id,
        subjectId: 'wf1',
        terminalAt,
        startedAt: terminalAt,
        endedAt: terminalAt,
        lastProjectedAt: terminalAt,
        finalAt: terminalAt,
      })
    }

    test('dry-run 是默认:给出预览,但一行不删、一条审计都不写', async () => {
      const { db, app } = await appWith()
      await seedBase(db)
      await addTask(db, { id: 'old', status: 'done', finishedAt: NOW - 300 * DAY })
      await addTask(db, {
        id: 'kid',
        status: 'done',
        finishedAt: NOW - 299 * DAY,
        parentTaskId: 'old',
      })
      await seedProjected(db, 'old', NOW - 300 * DAY)
      await seedProjected(db, 'kid', NOW - 299 * DAY)

      const res = await post(app, { retentionDays: 90 })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { dryRun: boolean; treeCount: number; taskCount: number }
      expect(body.dryRun).toBe(true)
      expect(body.treeCount).toBe(1)
      // 单位是整棵树:root + 后代都算进去。
      expect(body.taskCount).toBe(2)
      expect(await taskCount(db)).toBe(2)
      expect(await auditRows(db)).toHaveLength(0)
    })

    test('dryRun:false 才真删,并留下带操作者与数量的审计行', async () => {
      const { db, app, home } = await appWith()
      await seedBase(db)
      await addTask(db, { id: 'old', status: 'done', finishedAt: NOW - 300 * DAY })
      await addTask(db, {
        id: 'kid',
        status: 'done',
        finishedAt: NOW - 299 * DAY,
        parentTaskId: 'old',
      })
      await seedProjected(db, 'old', NOW - 300 * DAY)
      await seedProjected(db, 'kid', NOW - 299 * DAY)

      const res = await post(app, { retentionDays: 90, dryRun: false })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { dryRun: boolean; treeCount: number; taskCount: number }
      expect(body.dryRun).toBe(false)
      expect(body.treeCount).toBe(1)
      expect(body.taskCount).toBe(2)
      expect(await taskCount(db)).toBe(0)
      expect(existsSync(join(home, 'archive', 'tasks', 'old', 'manifest.json'))).toBe(true)

      const audit = await auditRows(db)
      expect(audit).toHaveLength(1)
      expect(audit[0]!.source).toBe('manual')
      expect(audit[0]!.actorUserId).toBe(SYSTEM_USER_ID)
      expect(audit[0]!.treeCount).toBe(1)
      expect(audit[0]!.taskCount).toBe(2)
      expect(audit[0]!.retentionDays).toBe(90)
      expect(JSON.parse(audit[0]!.rootTaskIdsJson)).toEqual(['old'])
    })

    test('手动入口在自动开关关着时照样可用(它本来就是给关着的部署用的)', async () => {
      // 配置里显式关掉自动归档,只留保留期。
      const { db, app } = await appWith({ taskArchive: { enabled: false, retentionDays: 90 } })
      await seedBase(db)
      await addTask(db, { id: 'old', status: 'done', finishedAt: NOW - 300 * DAY })
      await seedProjected(db, 'old', NOW - 300 * DAY)

      // 不传 retentionDays 时回落到配置值。
      const res = await post(app, { dryRun: false })
      expect(res.status).toBe(200)
      expect(await taskCount(db)).toBe(0)
      expect((await auditRows(db))[0]!.retentionDays).toBe(90)
    })

    test('载荷不合法时 422 task-archive-invalid,而不是拿默认值蒙混执行', async () => {
      const { db, app } = await appWith()
      await seedBase(db)
      await addTask(db, { id: 'old', status: 'done', finishedAt: NOW - 300 * DAY })

      // 天数不是整数 / 棵数越界 / dryRun 不是布尔——三种都必须拒绝:这条路径的
      // 「宽容解析」等于拿一个没人要求过的参数去做不可逆删除。
      for (const bad of [
        { retentionDays: 1.5, dryRun: false },
        { retentionDays: 90, maxTrees: 0, dryRun: false },
        { retentionDays: 90, dryRun: 'yes' },
      ]) {
        const res = await post(app, bad)
        expect(res.status).toBe(422)
        expect(((await res.json()) as { code: string }).code).toBe('task-archive-invalid')
      }
      expect(await taskCount(db)).toBe(1)
      expect(await auditRows(db)).toHaveLength(0)
    })

    test('配置成 0(=不归档)时手动入口拒绝执行,而不是把 0 天当成「全归档」', async () => {
      const { db, app, home } = await appWith()
      // retentionDays=0 在配置语义里是「关」。若手动入口把它当 cutoff=now 用,
      // 这台机器上**每一棵终态树**都会被立刻不可逆地删掉。
      writeFileSync(
        join(home, 'config.json'),
        JSON.stringify({ taskArchive: { enabled: false, retentionDays: 0 } }),
      )
      await seedBase(db)
      await addTask(db, { id: 'fresh', status: 'done', finishedAt: NOW - 1_000 })

      const res = await post(app, { dryRun: false })
      expect(res.status).toBe(422)
      expect(((await res.json()) as { code: string }).code).toBe('task-archive-retention-unset')
      expect(await taskCount(db)).toBe(1)
      expect(await auditRows(db)).toHaveLength(0)
    })
  },
)

// RFC-359 AC-6：这一块本来嵌在上面那个 describe 里；上面整块迁进 HTTP 作用域之后，
// 它必须**提到顶层**——provider 块套 provider 块会开两套 harness（两个 PG 库），直接炸。
describeEachProvider('ordinary sweep audit persistence', (harness) => {
  test('sweeper 的审计行归给系统(无操作者),且空转不写行', async () => {
    const db = harness.db
    const addTask = createProviderTaskSeed()
    const dirs = tmpDirs()
    await seedBase(db)
    // 还在保留期内 ⇒ 这一拍什么都没归档 ⇒ 不该留下噪音审计行。
    await addTask(db, { id: 'fresh', status: 'done', finishedAt: NOW - 1 * DAY })
    await createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      {
        content: createFileTaskArchiveContent(),
      },
    ).runSweep({ enabled: true, retentionDays: 90 }, { ...dirs, now: NOW })
    expect(await auditRows(db)).toHaveLength(0)

    await addTask(db, { id: 'old', status: 'done', finishedAt: NOW - 300 * DAY })
    await createDrizzleTaskArchiveMaintenanceCommand(
      db,
      o2Ports(db).collaborationReads.archive,
      o2Ports(db).recoveryEvents,
      {
        content: createFileTaskArchiveContent(),
      },
    ).runSweep({ enabled: true, retentionDays: 90 }, { ...dirs, now: NOW })
    const audit = await auditRows(db)
    expect(audit).toHaveLength(1)
    expect(audit[0]!.source).toBe('sweep')
    expect(audit[0]!.actorUserId).toBeNull()
    expect(JSON.parse(audit[0]!.rootTaskIdsJson)).toEqual(['old'])
    const { taskExecutionMaintenanceClaims } = tablesOf(db)
    expect(
      await db
        .select({
          operation: taskExecutionMaintenanceClaims.operation,
          state: taskExecutionMaintenanceClaims.state,
        })
        .from(taskExecutionMaintenanceClaims),
    ).toContainEqual({ operation: 'retention', state: 'completed' })
  })
})

// 归档 = 导出 + 删库。删库靠 FK 级联,而级联是**跟着 schema 长的**:以后任何人给
// tasks / node_runs 挂一张新的 cascade 子表,那张表的行就会随归档一起消失。如果它
// 不在导出清单里,这就是一次静默丢失——目录里没有、库里也没有,而且没有任何报错。
// 这条守卫把「schema 里有什么」和「归档导出了什么」直接对上,新表要么进清单、要么
// 进豁免清单(并写明为什么)。
//
// RFC-317 CC-01 订正:原来这里只走**一跳**(`if (target !== 'tasks' && target !==
// 'node_runs') continue`),于是跨两跳才够到根的表一律被判成「够不着」。而
// `ON DELETE CASCADE` 是**传递**的:删 tasks 带走 doc_versions,带走 doc_versions
// 又带走 review_comments。`review_comments` 就是这么被静默删掉的——它既不在导出
// 清单也不在豁免清单,而守卫全绿。现在改用不动点闭包 `cascadeClosure`,新表挂在
// 任何一张已可达的表上都会自动进入分母。
describe('RFC-311 T19 / RFC-317 R8 — 级联闭包与导出清单的对账', () => {
  const ROOTS = ['tasks', 'node_runs'] as const

  /** 归档真的写出去的表：manifest 逐段列出的那一份。 */
  const ARCHIVED_TABLES = Object.values(taskArchiveV3Sections()).flatMap(
    (section) => section.tables,
  )

  /** 会随删库级联消失、但**故意**不归档的表。豁免是有代价的（数据真的没了），所以清单必须短且逐条有理由：
   *  `runtime_session_leases` 是「哪个进程当前持有该原生会话」的活跃运行态租约，对一棵整树终态的
   *  任务没有任何事后价值，归档它等于归档一把过期的锁。
   *  `change_narratives` 是任务的变更导读：只供在线查看，归档后任务不能在线打开（RFC-731 proposal §4 第 8 行，
   *  用户确认不进归档）。 */
  const ARCHIVE_EXEMPT_TABLES = ['runtime_session_leases', 'change_narratives']

  test('每一张随 tasks/node_runs **传递**级联删除的表,要么被归档,要么显式豁免', () => {
    const reachable = cascadeClosure(tablesOf(schemaFixtureDb()), ROOTS)
    for (const root of ROOTS) reachable.delete(root)

    // 语料非空:闭包算出 0 张表说明 schema 反射或 roots 名字变了,本用例此刻零预言力。
    expect(reachable.size, '级联闭包扫到 0 张表——反射口径已失效,不是「真的没有」').toBeGreaterThan(
      10,
    )

    const covered = new Set([...ARCHIVED_TABLES, ...ARCHIVE_EXEMPT_TABLES])
    const uncovered = [...reachable].filter((name) => !covered.has(name)).sort()
    expect(
      uncovered,
      `这些表会随归档删库消失,却既不在 ARCHIVED_TABLES 也不在 ARCHIVE_EXEMPT_TABLES 里:${uncovered.join(', ')}`,
    ).toEqual([])
  })

  test('闭包确实比一跳更宽——review_comments 只有闭包看得见', () => {
    // 这条是上面那条的**预言力证明**:它锁死「闭包 ⊋ 一跳」,并点名当初漏掉的那张表。
    // 如果哪天有人把 cascadeClosure 改回一跳,这里会红,而不是让守卫悄悄退化。
    const oneHop = new Set<string>()
    for (const edge of cascadeEdges(tablesOf(schemaFixtureDb()))) {
      if ((ROOTS as readonly string[]).includes(edge.parent)) oneHop.add(edge.child)
    }
    const closure = cascadeClosure(tablesOf(schemaFixtureDb()), ROOTS)
    for (const root of ROOTS) closure.delete(root)

    const onlyInClosure = [...closure].filter((name) => !oneHop.has(name)).sort()
    expect(onlyInClosure, '闭包必须真的比一跳宽,否则这次修复没有任何效果').toContain(
      'review_comments',
    )
    expect(ARCHIVED_TABLES).toContain('review_comments')
  })

  test('合成孙表 fixture:闭包会报,一跳不会（RFC-317 R8 的算法证明）', () => {
    // 不往真 schema 里塞故意的违规——用一份**手写边集**喂给同一个纯算法。
    // `cascadeEdges` 已经把「非 cascade 的外键」过滤掉了,所以这里的边集按定义
    // 只含 cascade 边;要证的是「传递」这一点。
    const edges = [
      { child: 'child', parent: 'tasks' },
      { child: 'grandchild', parent: 'child' },
      { child: 'unrelated', parent: 'some_other_root' },
    ] as const

    const closure = closureOverEdges(edges, ['tasks'])
    expect([...closure].sort()).toEqual(['child', 'grandchild', 'tasks'])

    const oneHop = edges.filter((edge) => edge.parent === 'tasks').map((edge) => edge.child)
    expect(oneHop, '一跳看不见孙表——这正是 review_comments 当初逃掉的机制').toEqual(['child'])
    expect(closure.has('unrelated'), '闭包不能过宽:够不到的根不该被拉进来').toBe(false)
  })
})
