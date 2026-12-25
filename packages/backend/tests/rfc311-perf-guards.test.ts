import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { persistenceSchema, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { getTableColumns, sql } from 'drizzle-orm'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
// RFC-311 —— 数据库性能的**结构性**防护网。**RFC-359 W6-T27 起两个引擎各跑一遍。**
//
// 背景：生产 2.2GB 库上「所有操作都慢」的六路审计里，真正咬人的不是某条慢 SQL，
// 而是四类**形状**问题：①N+1（每行再查一次）；②全表扫 / 排序（缺索引或排序键与
// 索引不匹配）；③无界 `IN (…)`（SQLite 32766 绑定参数硬上限，超了直接抛）；
// ④全列投影（把只在详情页读的大字段塞进列表）。它们的共同点是**加数据才现形**，
// 单元测试在 5 行的库上永远绿。
//
// 现有防护为什么不够：
//   - CI 的 `Perf microbenchmark gate` 只跑纯 CPU 函数（workflow parse / envelope /
//     redact / safe-join），**数据库面零覆盖**；
//   - 既有的计划断言把 SQL **字面量抄进测试**，只能锁住抄进去的那一条，实现换了
//     形状照样绿，而且没人会记得给新查询补断言。
//
// 这里换一条路：让被测代码正常跑，用 `harness.recordStatements()` 把它**实际执行**的
// 每条语句连同绑定参数抓下来，再对**每一条**做统一审计。新增查询自动进入审计面。
//
// 四条不变量，全部**确定性**（不看墙钟，因此可以进每次 PR 的门禁而不 flaky）：
//   1. **语句条数不随行数增长**：同一路径在两种规模的库上执行的语句数必须**完全
//      相等**。这是 N+1 的充要形态，且不需要写死任何魔数。
//   3. **绑定参数有界**：任何一条语句的参数个数不得超过 900，离 SQLite 32766 的悬崖
//      足够远（PostgreSQL 的上限是 65535，同一个数对两个引擎都安全）。
//   4. **取回的行数不随行数增长**：形状对了不代表体量对了。一条走索引、只发一次的
//      SELECT 照样能把整张表搬进内存——旧的 `listMissionSummaries` 正是如此，它在
//      只看计划的前三条判据下**完全干净**（实测过：塞进注册表 7 pass 0 fail）。这条
//      是 RFC-311 立项动机（/tasks 2000 行、/repos 280 行就卡）的直接判据。
//   5. **列表查询不碰重列**：行数有界、走索引，仍可能每行搬回 10KB——RFC-311 审计
//      的 L2「窄投影」正是这一类（node_runs 平均每行 10.5KB，其中 prompt_text 占
//      57%，而它只在详情页被读）。重列**按命名派生**而非人工枚举（`*_json` /
//      `*_snapshot` / `*_text` / stdout / inputs / outputs…），所以新加的列自动纳入，
//      判据不会因为有人忘了登记而失效。
//
// 第②条（计划审计：不许扫大表、不许临时排序）**只在 SQLite 上跑**，见下面
// `assertPlans` 的注释——PostgreSQL 侧的计划审计由
// `rfc359-w6-t26-postgresql-plan-audit.test.ts` 在一万行语料上用真 `EXPLAIN (ANALYZE,
// BUFFERS)` 承担。在这里 500 行的语料上断言 PostgreSQL 的计划，断的是「表小」不是「缺索引」。
//
// 两种规模**都要大到连被过滤后的子集也超过页上限**（200 / 500，各路径上限最大 50，
// 而过滤视图只有 1/3 的行命中）：分页路径两次都只取回一页，无界路径才会跟着库长。
// 规模取小了会把「返回 min(limit, N)」这种正确行为误判成增长——前两版判据先后栽在
// 这两处（4/40 太小、80/200 对过滤视图仍太小）。
//
// 另：计划审计**不只看 SELECT**。历史上最恶劣的一次是归档器的 DELETE（无界 IN 撞
// 32766 上限死循环），写语句的计划同样要审。
//
// # AC-11 的诊断支撑；不替代原 P95 验收
//
// 以下跨引擎结构比较锁语句条数、取回行数和单条语句最大绑定参数，防止重复往返、
// 无界物化等回归。它们不衡量端点时延，不能证明 proposal AC-11 要求的
// 「PostgreSQL 各端点 P95 不劣于 SQLite」已经成立；原条款仍未闭合。
//
// 两引擎在本文件 500 行语料上的 P95 继续采集打印，作为定位线索；九次采样的 P95
// 实为最大样本，不能冒充完整 RFC-311 基准库上的端点验收。唯一带毫秒的断言只是
// 离噪声极远的塌方阈值（见 CATASTROPHE_RATIO），通过也不代表原时延条款通过。
// 各路径实际调用的函数见 GUARDED，生产装配覆盖与结构成本必须分别核验。

import {
  type TaskFixtureSpec,
  type TaskRepoFixtureSpec,
  bulkSeedTasksWithReposFixture,
  patchTaskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { setDefaultTimeout, afterAll, describe, expect, test } from 'bun:test'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'

import { OverviewResponseSchema } from '@agent-workflow/shared'
import { buildActor, type Actor } from './helpers/auth/actor'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import {
  listMissionSummariesPage,
  listMissionTerminalOutcomeGroups,
} from '../src/modules/development-automation/infrastructure/missionReadModels'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '../src/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { archiveEvents } from './helpers/taskEventArchive'
import { listCachedReposPage } from '../src/modules/source-control/infrastructure/local/repositoryMirrorCache'
import { runLifecycleInvariants } from '../src/modules/task-execution/application/lifecycleAlerts/lifecycleInvariants'
import {
  describeEachProvider,
  resolveTestProviders,
  type ProviderHarness,
} from './helpers/eachProvider'
import { runProductionOverview } from './helpers/productionOverview'
import { listTaskOperationsPage } from './helpers/taskListPage'
import type { RecordedStatement } from './helpers/statementRecorder'
import { collectG1PerformanceDiagnostics } from './helpers/rfc615G1Diagnostics'

// Slowest case took 4.28 s on CI run 40433510287 including hooks (3.48 s before RFC-395 II-b); allow 20 s.
setDefaultTimeout(20_000)

const T0 = 1_700_000_000_000
const LEGACY_TERMINAL_STATUSES = [
  'merged',
  'completed-no-change',
  'closed-unmerged',
  'canceled',
  'failed',
] as const

/**
 * 会无界增长的表。列表页碰它们必须走索引；扫这些表 = 生产上随数据量线性变慢。
 * 配置类小表（users / workflows / settings…）不在此列，扫它们是合理的。
 */
const UNBOUNDED_TABLES = [
  'tasks',
  'task_repository_mounts',
  'task_definitions',
  'task_launch_contexts',
  'task_workspaces',
  'task_execution_generations',
  'task_space_nodes',
  'node_run_configs',
  'node_run_runtime_states',
  'node_run_results',
  'node_run_selections',
  'node_run_inputs',
  'node_run_repo_checkpoints',
  'node_runs',
  'cached_repos',
  'development_missions',
] as const

const MAX_BOUND_PARAMS = 900
/** 单条语句一次最多取回多少行——分块的证据。超过它说明这一拍把表整片搬了。 */
const MAX_CHUNK_ROWS = 5_000

function actorOf(id: string, role: 'admin' | 'user' = 'admin'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

async function seed(db: PersistenceDb, n: number): Promise<void> {
  const { users, cachedRepos, developmentMissions } = tablesOf(db)
  await insertOne(db, users, {
    id: 'admin',
    username: 'admin',
    displayName: 'admin',
    role: 'admin',
    createdAt: 1,
    updatedAt: 1,
  })
  await workflowFixture(db, { id: 'wf1', name: 'nightly', definition: '{}' })
  const taskRows: TaskFixtureSpec[] = []
  const repoRows: TaskRepoFixtureSpec[] = []
  const cacheRows: PersistenceTables['cachedRepos']['$inferInsert'][] = []
  const missionRows: PersistenceTables['developmentMissions']['$inferInsert'][] = []
  for (let i = 0; i < n; i += 1) {
    const id = `t${String(i).padStart(4, '0')}`
    taskRows.push({
      id,
      name: `task ${id}`,
      workflowId: 'wf1',
      workflowSnapshot: '{}',
      repoPath: `/repos/r${i % 7}`,
      repoUrl: `git@github.com:acme/r${i % 7}.git`,
      worktreePath: `/tmp/wt-${id}`,
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: i % 3 === 0 ? 'running' : 'done',
      inputs: '{}',
      startedAt: T0 + i * 1_000,
      finishedAt: i % 3 === 0 ? null : T0 + i * 1_000 + 10,
      runningMs: 0,
      ownerUserId: 'admin',
      parentTaskId: null,
      invocationDepth: 0,
      launchOrigin: 'manual',
      branchStartedAt: T0 + i * 1_000,
      // 根任务自指:0183 的准入闸门要求全库无未落根行,否则整条退回旧管线,
      // 那样这套防护就在审计一条生产上不会走的路径。
      rootTaskId: id,
    })
    repoRows.push({
      taskId: id,
      repoIndex: 0,
      repoPath: `/repos/r${i % 7}`,
      repoUrl: `git@github.com:acme/r${i % 7}.git`,
      worktreePath: `/tmp/wt-${id}`,
      branch: `agent-workflow/${id}`,
      baseBranch: 'main',
    })
    cacheRows.push({
      id: `repo${String(i).padStart(4, '0')}`,
      urlHash: `hash-${i}`,
      urlRedacted: `git@github.com:acme/c${i}.git`,
      localPath: `/cache/c${i}`,
      defaultBranch: 'main',
      lastFetchedAt: T0 + i * 1_000,
      createdAt: T0,
      // facets 里有一格数「子模块同步失败」——播出两种取值，否则那条谓词永远命中
      // 空集，索引用没用上都看不出来。
      hasSubmodules: i % 4 === 0,
      lastSubmoduleSyncOk: i % 8 !== 0,
    })
    missionRows.push({
      id: `m${String(i).padStart(4, '0')}`,
      revision: 1,
      status: LEGACY_TERMINAL_STATUSES[i % LEGACY_TERMINAL_STATUSES.length]!,
      automationMode: 'auto',
      transitionFence: 'none',
      repositoryId: `repo${String(i).padStart(4, '0')}`,
      sourceKind: 'direct-input',
      deliveryKind: 'merge-request',
      employeeId: `employee-${i % 10}`,
      terminalAt: T0 + i * 1_000,
      createdAt: T0 + i * 1_000,
      updatedAt: T0 + i * 1_000,
    })
  }
  // 分批插：PostgreSQL 的绑定参数上限是 65535，逐行插又会把整条 lane 拖成分钟级。
  const batch = 200
  await bulkSeedTasksWithReposFixture(db, taskRows, repoRows, { chunkSize: batch })
  for (let offset = 0; offset < cacheRows.length; offset += batch) {
    await db.insert(cachedRepos).values(cacheRows.slice(offset, offset + batch))
    await db.insert(developmentMissions).values(missionRows.slice(offset, offset + batch))
  }
}

/**
 * 两种规模要在**同一个库**上先后铺开（harness 每个用例只给一个库），所以两次之间要
 * 清空。顺序按外键依赖从叶到根；受防护路径自己写的表（归档器碰 events、巡检可能落
 * lifecycle_alerts）也要清，否则第二次测量会带上第一次的残留。
 */
async function clearCorpus(db: PersistenceDb): Promise<void> {
  const { lifecycleAlerts, nodeRunEvents, developmentMissions, cachedRepos, workflows, users } =
    tablesOf(db)
  const { nodeRuns, taskRepositoryMounts: taskRepos, tasks } = tablesOf(db)
  await db.delete(lifecycleAlerts)
  await db.delete(nodeRunEvents)
  await db.delete(nodeRuns)
  await db.delete(developmentMissions)
  await db.delete(taskRepos)
  await db.delete(tasks)
  await db.delete(cachedRepos)
  await db.delete(workflows)
  await db.delete(users)
}

interface GuardedPath {
  readonly name: string
  /**
   * - `list`：分页/计数读面，受全部四条约束。
   * - `sweep`：周期维护（归档器、巡检…）。它**天生就是 O(全表)**——那正是它的职责，
   *   所以豁免「取回行数不随库增长」；但**每一拍必须分块**，因此仍受「单条语句取回
   *   行数有上界」「绑定参数有界」约束。历史上最恶劣的一次事故正是归档器把无界 id
   *   列表塞进 `IN (…)` 撞 32766 上限死循环。
   * - `detail`：详情读面，按定义要读重列，豁免第五条。
   */
  readonly kind?: 'list' | 'sweep' | 'detail'
  // RFC-395 II-b O1: the approved two-step query enumerates repo IDs, never Task rows.
  readonly repositoryReferenceCensus?: true
  /**
   * 仅 sweep 可用：**每行允许发多少条语句**的上界。写在这里等于公开承认「这条路径
   * 还是 O(行数) 条语句」，并把它钉成只许降不许升的棘轮——比让它豁免诚实，也比假装
   * 它是 O(1) 有用。填这个字段必须同时写清为什么还没消。
   */
  readonly maxStatementsPerRow?: number
  run(db: PersistenceDb): Promise<unknown>
}

/**
 * 重列：按**命名约定**派生，不是人工清单——新加的 `*_json` 自动是重列，判据不会
 * 因为有人忘了登记而悄悄失效。
 */
/**
 * 从一份 schema 源码里挑出「重列」。**纯函数**——扫描与 RFC-317 T14 的
 * 「matcher 自证」共用它，避免判据长出第二份实现。
 */
function heavyColumnsIn(schema: string | readonly string[]): string[] {
  const cols = new Set(
    typeof schema === 'string'
      ? Array.from(schema.matchAll(/text\('([a-z0-9_]+)'\)/g), (m) => m[1]!)
      : schema,
  )
  return [...cols].filter(
    (c) =>
      /(_json|_snapshot|_text|_body|_md|_yaml|_bytes)$/.test(c) ||
      ['stdout', 'stderr', 'inputs', 'outputs', 'definition'].includes(c),
  )
}

/** Remove only the renderer's type-checked scalar text expression, never arbitrary JSON extraction.
 * Both the document and member must match across the validity/type checks and returned value. */
function withoutScalarJsonReads(statement: string): string {
  return statement
    .replace(
      /CASE\s+WHEN\s+json_valid\(([\s\S]*?)\)\s+THEN\s+CASE\s+WHEN\s+json_type\(\1,\s*('\$\.[A-Za-z_][A-Za-z0-9_.]*')\)\s*=\s*'text'\s+THEN\s+json_extract\(\1,\s*\2\)\s+ELSE\s+NULL\s+END\s+ELSE\s+NULL\s+END/gi,
      'scalar_json_text',
    )
    .replace(
      /CASE\s+WHEN\s+pg_input_is_valid\(([\s\S]*?),\s*'jsonb'\)\s+THEN\s+CASE\s+WHEN\s+jsonb_typeof\(\(\1\)::jsonb\s*->\s*('[A-Za-z_][A-Za-z0-9_]*')\)\s*=\s*'string'\s+THEN\s+\(\1\)::jsonb\s*->>\s*\2\s+ELSE\s+NULL\s+END\s+ELSE\s+NULL\s+END/gi,
      'scalar_json_text',
    )
}

test('heavy projection guard accepts only checked scalar text and retains full documents, arrays and unchecked extractions', () => {
  const field = '"workgroup_config_json"'
  const document = `(select ${field} from task_definitions)`
  const sqlite = `CASE WHEN json_valid(${document}) THEN CASE WHEN json_type(${document}, '$.workgroupName') = 'text' THEN json_extract(${document}, '$.workgroupName') ELSE NULL END ELSE NULL END`
  const postgresql = `CASE WHEN pg_input_is_valid(${document}, 'jsonb') THEN CASE WHEN jsonb_typeof((${document})::jsonb -> 'workgroupName') = 'string' THEN (${document})::jsonb ->> 'workgroupName' ELSE NULL END ELSE NULL END`
  for (const checked of [sqlite, postgresql]) {
    expect(withoutScalarJsonReads(`select ${checked}`)).not.toContain(field)
    expect(withoutScalarJsonReads(`select ${checked}, ${field}`)).toContain(field)
    expect(withoutScalarJsonReads(checked.replace(/'text'|'string'/, "'array'"))).toContain(field)
    expect(
      withoutScalarJsonReads(
        checked.replace(/THEN\s+(json_extract|\()/, 'THEN ' + field + ' + $1'),
      ),
    ).toContain(field)
  }
  for (const whole of [
    field,
    `json_extract(${field}, '$')`,
    `json_extract(${field}, '$.workgroupName')`,
    `(${field})::jsonb ->> 'workgroupName'`,
    '"content_inline_bytes"',
  ]) {
    expect(withoutScalarJsonReads(`select ${whole}`)).toContain(whole)
  }
})

function heavyColumns(): string[] {
  return heavyColumnsIn(
    Object.values(persistenceSchemaBinding.nativeTables.sqlite).flatMap((table) =>
      Object.values(getTableColumns(table)).map((column) => column.name),
    ),
  )
}

/**
 * 受防护的读路径。**新增列表 / 计数端点请加进来**——加一行的成本远低于再来一次
 * 「生产上所有操作都慢」的审计。
 */
const GUARDED: GuardedPath[] = [
  {
    name: 'task-operations catalog — 默认视图首页',
    run: (db) => listTaskOperationsPage(db as never, actorOf('admin'), {}),
  },
  {
    name: 'task-operations catalog — 过滤视图（G1 快路径）',
    run: (db) => listTaskOperationsPage(db as never, actorOf('admin'), { statuses: 'running' }),
  },
  {
    name: '/api/cached-repos — keyset 首页',
    repositoryReferenceCensus: true,
    run: (db) =>
      listCachedReposPage(
        composeSqliteRepositoryWorkspaceStore(
          db as never,
          composeRepositoryWorkspacePorts(db as never),
        ),
        { limit: 20 },
      ),
  },
  {
    name: '/api/code/missions — keyset 首页',
    run: async (db) => listMissionSummariesPage(db as never, { limit: 20 }),
  },
  {
    name: '/api/code/missions/outcome-summaries — 员工终态分组',
    run: async (db) => listMissionTerminalOutcomeGroups(db as never),
  },
  {
    // 各 provider 的生产查询入口：SQLite buildOverview / PG composeSystemOverviewQuery。
    // 五组 owner 端口均读真库；这里覆盖 in-process 查询，不启动 HTTP daemon。
    name: '/api/overview — 计数面板',
    run: (db) => runProductionOverview(db, actorOf('admin')),
  },
  // 周期任务：历史事故密度最高的地方（归档器无界 IN 撞 32766 死循环、备份 VACUUM
  // 全站冻结 30-90 秒），而它们此前一条都没被防护网跑到。
  {
    name: '事件归档器（小时级 sweep）',
    kind: 'sweep',
    run: async (db) => {
      const logsDir = mkdtempSync(join(tmpdir(), 'aw-perf-guard-logs-'))
      try {
        return await archiveEvents(
          db as never,
          {
            eventsArchiveThresholds: {
              perNodeRunRows: 5,
              globalRows: 10,
              perNodeRunBytes: 0,
              globalBytes: 0,
            },
          },
          logsDir,
        )
      } finally {
        rmSync(logsDir, { recursive: true, force: true })
      }
    },
  },
  {
    name: '生命周期不变量巡检（sweep）',
    kind: 'sweep',
    // 实测 500 行发 1503 条 ≈ 3.0 条/行——这是 RFC-311 T14 明确**延后**的那笔债
    // （「invariants 七规则集合化延后；分块 + 让出已消掉坏死与长冻结」）。分块已经
    // 让它不再冻结主连接，但每条规则仍逐任务查一次。集合化之前，先把比率钉住。
    maxStatementsPerRow: 3.1,
    run: (db) =>
      runLifecycleInvariants({
        operations: taskRecoveryOperations(db as never),
        scope: { all: true },
      }),
  },
]

const SMALL = 200
const LARGE = 500

/** P95 采样次数。取奇数，`sorted[ceil(0.95*n)-1]` 落在最后一个样本上。 */
const P95_SAMPLES = 9

/**
 * 唯一带毫秒的断言：PostgreSQL 的 P95 不得超过 SQLite 的这个倍数。
 *
 * 它**不是**性能 SLA，是塌方探测器——离噪声极远，只有「某条页查询在 PG 上退化成
 * 全表扫描 / 每行再查一次」这种量级的回归才够得着。50 倍这个数怎么来的：500 行语料上
 * PG 的每条语句都要付一次本机网络往返（约 0.3–1ms），而 SQLite 是同进程函数调用，
 * 便宜路径上 PG 天然就慢一个量级；实测比值 1.4–30 倍（`/api/overview` 13 条语句最差）。
 * 结构对比只防护查询成本；原 AC-11 的端点 P95 要求仍须单独取得证据。
 */
const CATASTROPHE_RATIO = 50
/**
 * 倍数之外还有一条**绝对下限**：最便宜的路径 SQLite 侧只要 0.2ms，50 倍也才 10ms，
 * 而满载 runner 上 PostgreSQL 光是几次本机往返就能吃掉那个预算——判据会在没有任何回归时红。
 * 250ms 在 500 行语料上是够不着的（实测最贵的一条也只有 31ms），而真塌方是秒级。
 */
const CATASTROPHE_FLOOR_MS = 250

interface Measurement {
  readonly statements: number
  readonly rows: number
  readonly maxParams: number
  readonly p95Ms: number
}

/** 两条 lane 共用的跨引擎测量表：`路径 → 引擎 → 测量`。 */
const MEASURED = new Map<string, Map<string, Measurement>>()
let comparisons = 0

function percentile95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1))
  return sorted[index] ?? 0
}

async function recordPathRun(
  harness: ProviderHarness,
  path: GuardedPath,
): Promise<RecordedStatement[]> {
  const recording = harness.recordStatements()
  try {
    await path.run(harness.db)
  } finally {
    recording.stop()
  }
  return recording.statements
}

/**
 * PostgreSQL plans from table statistics, and what is measured here must be planned for the corpus
 * that was just seeded — not for whatever the tables held when autovacuum last looked.
 *
 * Autovacuum visits a database once a minute. When its ANALYZE lands between `clearCorpus` and
 * `seed`, it records the tables as empty, and every query on the rows inserted afterwards is
 * planned for empty tables until the next visit. The filtered task catalog (G1) then takes 6–14
 * seconds a run on 500 rows instead of about 13 ms, and the collapse detector below fires although
 * no query changed: CI runs 46383978103 (nine samples of 5.7 s) and 46913454862 (four of 14 s,
 * then 13–25 ms once the tables were analysed — the diagnostic's `last_autoanalyze` falls exactly
 * between the two). Reproduced on 2026-12-02 with autovacuum off and one ANALYZE run at that
 * moment: nine samples of 8.8–9.0 s.
 *
 * The detector is for a query that got structurally worse, so the statistics are made current
 * after every seed. SQLite plans without them.
 */
async function refreshPlannerStatistics(harness: ProviderHarness): Promise<void> {
  if (harness.capabilities.provider !== 'postgresql') return
  await rawRows(harness.db, sql`ANALYZE`)
}

async function capture(
  harness: ProviderHarness,
  n: number,
  path: GuardedPath,
): Promise<RecordedStatement[]> {
  await clearCorpus(harness.db)
  await seed(harness.db, n)
  await refreshPlannerStatistics(harness)
  return recordPathRun(harness, path)
}

/** RFC-395 II-b O1: assert the exact approved census cost before comparing bounded page rows. */
function repositoryReferenceCensusRows(
  statements: readonly RecordedStatement[],
  expectedCandidates: number,
): number {
  const registry = statements.filter((statement) =>
    /^\s*SELECT (?:(?:"[^"]+"\.)?"cached_repos"\.)"id" AS id FROM (?:(?:"[^"]+"\.)?"cached_repos")\s*$/i.test(
      statement.sql,
    ),
  )
  expect(registry).toHaveLength(1)
  expect(registry[0]!.params).toBe(0)
  expect(registry[0]!.rows).toBe(expectedCandidates)
  const probes = statements.filter(
    (statement) =>
      /^\s*WITH candidates\(id\) AS \(VALUES/i.test(statement.sql) &&
      /AS requested_only/i.test(statement.sql),
  )
  expect(probes).toHaveLength(Math.ceil(expectedCandidates / 500))
  for (const probe of probes) {
    expect(probe.params).toBeGreaterThan(0)
    expect(probe.params).toBeLessThanOrEqual(500)
    expect(probe.rows).toBe(probe.params)
    expect(probe.sql).not.toContain('cached_repos')
    expect(probe.sql.match(/limit 1/gi)).toHaveLength(2)
  }
  const candidates = probes.flatMap((probe) => probe.values)
  expect([...candidates].sort()).toEqual(
    Array.from(
      { length: expectedCandidates },
      (_, index) => `repo${String(index).padStart(4, '0')}`,
    ),
  )
  return registry[0]!.rows + probes.reduce((sum, probe) => sum + probe.rows, 0)
}

/**
 * 计划审计（不变量②：不许扫大表、不许临时排序）——**只在 SQLite 上有意义**。
 *
 * `EXPLAIN QUERY PLAN` 是 SQLite 方言，PostgreSQL 的 `EXPLAIN` 是另一套词汇；更要紧的是
 * 语料规模：这里是 500 行，PostgreSQL 在这个体量上会（完全正确地）偏好顺序扫描，
 * 断言「不许 Seq Scan」断的是「表小」而不是「缺索引」。PostgreSQL 侧的计划审计因此
 * 独立成 `rfc359-w6-t26-postgresql-plan-audit.test.ts`：一万行语料 + 真
 * `EXPLAIN (ANALYZE, BUFFERS)` + 一本只降不升的缺口账。
 */
function unindexedScans(plan: string): string[] {
  return UNBOUNDED_TABLES.filter((table) => new RegExp(`SCAN ${table}(?! USING)\\b`).test(plan))
}

test('plan audit catches target mounts and companion scans and accepts indexed scans', () => {
  const targetTables = [
    'task_repository_mounts',
    'task_definitions',
    'task_launch_contexts',
    'task_workspaces',
    'task_execution_generations',
    'task_space_nodes',
    'node_run_configs',
    'node_run_runtime_states',
    'node_run_results',
    'node_run_selections',
    'node_run_inputs',
    'node_run_repo_checkpoints',
  ]
  for (const table of targetTables) {
    expect(unindexedScans(`SCAN ${table}`)).toEqual([table])
    expect(unindexedScans(`SCAN ${table} USING COVERING INDEX selected`)).toEqual([])
    expect(unindexedScans(`SEARCH ${table} USING INDEX selected (task_id=?)`)).toEqual([])
  }
})

async function assertPlans(
  harness: ProviderHarness,
  statements: readonly RecordedStatement[],
): Promise<void> {
  const offenders: string[] = []
  // 读写都审：归档器那次死循环就在 DELETE 上。
  // Preserve HEAD's audited statements and include the O1 candidate probes. Other
  // WITH pipelines (including the unchanged catalog CTE) have their own plan contracts.
  for (const stmt of statements.filter(
    (s) =>
      /^\s*(select|delete|update)/i.test(s.sql) ||
      /^\s*WITH candidates\(id\) AS \(VALUES/i.test(s.sql),
  )) {
    const plan = await harness.explain(stmt)
    if (plan.length === 0) continue // EXPLAIN 解释不了的（CTE 里的临时构造等）跳过
    for (const table of unindexedScans(plan))
      offenders.push(
        `SCAN ${table}（裸表扫描）\n  SQL: ${stmt.sql.replace(/\s+/g, ' ').slice(0, 160)}`,
      )
    if (/USE TEMP B-TREE/.test(plan))
      offenders.push(
        `TEMP B-TREE\n  SQL: ${stmt.sql.replace(/\s+/g, ' ').slice(0, 160)}\n  PLAN: ${plan}`,
      )
  }
  expect(offenders, `这些语句会随数据量线性变慢：\n${offenders.join('\n')}`).toEqual([])
}

describeEachProvider('RFC-311 性能防护 —— 每条受防护读路径的结构性不变量', (harness) => {
  // 独立于原 200/500 行性能语料及计时：五组 owner 查询都要读到真实非空数据。
  test('生产 overview 的五组查询在写入后重新计数', async () => {
    const db = harness.db
    await seed(db, 3)
    const { scheduledTasks, memories, cachedRepos } = tablesOf(db)
    await insertOne(db, scheduledTasks, {
      id: 'overview-schedule',
      name: 'nightly',
      ownerUserId: 'admin',
      launchKind: 'workflow',
      launchPayload: JSON.stringify({ workflowId: 'wf1', name: 'nightly', inputs: {} }),
      scheduleSpec: JSON.stringify({ kind: 'cron', expression: '0 0 * * *', timezone: 'UTC' }),
      enabled: true,
      createdAt: T0,
      updatedAt: T0,
    })
    await insertOne(db, memories, {
      id: 'overview-memory',
      scopeType: 'global',
      scopeId: null,
      title: 'Overview count fixture',
      bodyMd: 'An approved memory counted by the production catalog.',
      status: 'approved',
      sourceKind: 'manual',
      approvedByUserId: 'admin',
      approvedAt: T0,
      createdAt: T0,
    })
    const overview = GUARDED.find((path) => path.name === '/api/overview — 计数面板')
    if (overview === undefined) throw new Error('overview-benchmark-not-registered')

    const firstStartedAt = Date.now()
    const first = OverviewResponseSchema.parse(await overview.run(db))
    const firstCompletedAt = Date.now()
    expect(first.resources).toEqual({
      agents: 0,
      skills: 0,
      mcps: 0,
      plugins: 0,
      workflows: 1,
      workgroups: 0,
      repos: 3,
      scheduled: 1,
      memories: 1,
    })
    expect(first.tasks).toEqual({ running: 1, awaiting: 0, done7d: 0, failed7d: 0 })
    expect(Date.parse(first.generatedAt)).toBeGreaterThanOrEqual(firstStartedAt)
    expect(Date.parse(first.generatedAt)).toBeLessThanOrEqual(firstCompletedAt)

    await workflowFixture(db, { id: 'wf2', name: 'daily', definition: '{}' })
    await insertOne(db, cachedRepos, {
      id: 'overview-extra-repo',
      urlHash: 'overview-extra-hash',
      urlRedacted: 'https://example.test/overview.git',
      localPath: '/cache/overview-extra',
      defaultBranch: 'main',
      lastFetchedAt: T0,
      createdAt: T0,
    })
    await db.delete(scheduledTasks).where(eq(scheduledTasks.id, 'overview-schedule'))
    await db.update(memories).set({ status: 'archived' }).where(eq(memories.id, 'overview-memory'))
    await patchTaskFixture(db, { id: 't0000' }, { status: 'done', finishedAt: Date.now() })

    const secondStartedAt = Date.now()
    const second = OverviewResponseSchema.parse(await overview.run(db))
    const secondCompletedAt = Date.now()
    expect(second.resources).toEqual({
      agents: 0,
      skills: 0,
      mcps: 0,
      plugins: 0,
      workflows: 2,
      workgroups: 0,
      repos: 4,
      scheduled: 0,
      memories: 0,
    })
    expect(second.tasks).toEqual({ running: 0, awaiting: 0, done7d: 1, failed7d: 0 })
    expect(Date.parse(second.generatedAt)).toBeGreaterThanOrEqual(secondStartedAt)
    expect(Date.parse(second.generatedAt)).toBeLessThanOrEqual(secondCompletedAt)
  })

  const verifyGuardedPath = async (
    path: GuardedPath,
    small: readonly RecordedStatement[],
    large: readonly RecordedStatement[],
    caseStartedAt: number,
  ): Promise<void> => {
    const name = path.name
    // ① N+1：语句条数必须与行数无关。
    const summarize = (s: readonly RecordedStatement[]): string[] =>
      s.map((x) => x.sql.replace(/\s+/g, ' ').slice(0, 90))
    if (path.maxStatementsPerRow === undefined) {
      expect(
        large.length,
        `${name}: 语句条数随行数增长（${SMALL} 行 ${small.length} 条 → ${LARGE} 行 ${large.length} 条）= N+1。\n` +
          `${LARGE} 行时执行的语句：\n${summarize(large).join('\n')}`,
      ).toBe(small.length)
    } else {
      // 已知仍是 O(行数) 条的 sweep：钉住比率，只许降不许升。
      const perRow = large.length / LARGE
      expect(
        perRow,
        `${name}: 每行语句数从记录的 ${path.maxStatementsPerRow} 涨到了 ${perRow.toFixed(2)}` +
          `（${LARGE} 行发了 ${large.length} 条）。这条路径本就欠着集合化，别让它更差。`,
      ).toBeLessThanOrEqual(path.maxStatementsPerRow)
    }

    // ④a 分块：任何**单条**语句一次取回的行数有上界。对 sweep 这是唯一可查的
    //     「有没有分块」信号；对 list 它是④的兜底。
    const widest = large.reduce((m, x) => Math.max(m, x.rows), 0)
    expect(
      widest,
      `${name}: 有语句一次取回 ${widest} 行——这一拍把表整片搬进了内存，没有分块。`,
    ).toBeLessThanOrEqual(MAX_CHUNK_ROWS)

    // ④b 体量：取回的**总**行数不随库里行数增长。这是「无界结果集」唯一的可靠
    //     信号，与①正交（①数**发了几条**，④数**搬回来多少行**）。
    //     sweep 豁免——它的职责就是遍历全表，见 GuardedPath.kind 的注释。
    const rowsOf = (s: readonly RecordedStatement[]): number => s.reduce((n, x) => n + x.rows, 0)
    const smallCensus = path.repositoryReferenceCensus
      ? repositoryReferenceCensusRows(small, SMALL)
      : 0
    const largeCensus = path.repositoryReferenceCensus
      ? repositoryReferenceCensusRows(large, LARGE)
      : 0
    if ((path.kind ?? 'list') !== 'sweep')
      expect(
        rowsOf(large) - largeCensus,
        `${name}: 取回行数随库增长（${SMALL} 行库取回 ${rowsOf(small)} 行 → ${LARGE} 行库取回 ${rowsOf(large)} 行）：\n` +
          `这条路径没有上界，库长大就会把整张表搬进内存（RFC-311 的立项动机）。\n` +
          large
            .filter((x) => x.rows > 0)
            .map((x) => `  ${x.rows} 行 ← ${x.sql.replace(/\s+/g, ' ').slice(0, 110)}`)
            .join('\n'),
      ).toBe(rowsOf(small) - smallCensus)

    // ⑤ 列表查询不碰重列（详情路径豁免——它本来就是去读正文的）。
    if ((path.kind ?? 'list') === 'list') {
      const heavy = heavyColumns()
      const touched = new Set<string>()
      for (const stmt of large) {
        for (const col of heavy) {
          if (new RegExp(`"${col}"`).test(withoutScalarJsonReads(stmt.sql))) touched.add(col)
        }
      }
      expect(
        [...touched].sort(),
        `${name}: 列表路径读了重列：这些字段只在详情页用，却让每一行都跟着读溢出页\n` +
          `（RFC-311 审计的 L2「窄投影」类）。把投影收窄到列表 DTO 真正用到的列。`,
      ).toEqual([])
    }

    // ③ 绑定参数有界（SQLite 硬上限 32766 / PostgreSQL 65535，无界 IN(…) 会在生产上直接抛）。
    const worst = large.reduce((m, s) => Math.max(m, s.params), 0)
    expect(
      worst,
      `${name}: 某条语句绑定了 ${worst} 个参数，逼近 SQLite 的 32766 上限`,
    ).toBeLessThanOrEqual(MAX_BOUND_PARAMS)

    // ② 计划审计——见 assertPlans 的注释，PostgreSQL 侧另有专门的一份。
    if (harness.capabilities.provider === 'sqlite') await assertPlans(harness, large)

    // —— AC-11 的采集面 ——
    // P95 墙钟：两个引擎各取各的基线（RFC-359 AC-11）。只打印、不作判据。
    const samples: number[] = []
    for (let i = 0; i < P95_SAMPLES; i += 1) {
      const startedAt = performance.now()
      await path.run(harness.db)
      samples.push(performance.now() - startedAt)
    }
    const engine = harness.capabilities.provider
    if (name === 'task-operations catalog — 过滤视图（G1 快路径）') {
      console.info(
        `[rfc311-perf G1 samples] ${JSON.stringify({ provider: engine, samplesMs: samples })}`,
      )
      const binding = harness.applicationBinding
      // PG may run before SQLite. Capture while this fixture still exists,
      // whenever a later 50x/250ms comparison could possibly reject it.
      if (binding.provider === 'postgresql' && Math.max(...samples) > CATASTROPHE_FLOOR_MS) {
        const evidence = await collectG1PerformanceDiagnostics({
          database: binding.databaseConfig,
          statements: large,
          samplesMs: samples,
          deadline: caseStartedAt + 180_000,
        })
        console.warn(`[rfc615-g1-diagnostic] ${JSON.stringify(evidence)}`)
      }
    }
    const measurement: Measurement = {
      statements: large.length,
      rows: rowsOf(large),
      maxParams: worst,
      p95Ms: percentile95(samples),
    }
    const byEngine = MEASURED.get(name) ?? new Map<string, Measurement>()
    byEngine.set(engine, measurement)
    MEASURED.set(name, byEngine)
    console.info(
      `[rfc311-perf ${engine}] ${name}: ${measurement.statements} 条语句 / ` +
        `${measurement.rows} 行 / 最大 ${measurement.maxParams} 参数 / ` +
        `P95 ${measurement.p95Ms.toFixed(2)}ms（${LARGE} 行语料）`,
    )

    // 结构成本对照。两条 lane 在同一个进程里跑，**后跑到的那一条**做比较——
    // 这样断言与 describe / test 的执行顺序无关（CI 用 `bun test --randomize`）。
    const sqlite = byEngine.get('sqlite')
    const postgresql = byEngine.get('postgresql')
    if (sqlite !== undefined && postgresql !== undefined) {
      comparisons += 1
      expect(
        postgresql.statements,
        `AC-11 (${name})：同一条路径在 PostgreSQL 上发了 ${postgresql.statements} 条语句，` +
          `SQLite 只发 ${sqlite.statements} 条。多发的每一条在 PG 上都是一次网络往返——` +
          `这是「PG 更慢」最直接的因，而且与机器负载无关。`,
      ).toBeLessThanOrEqual(sqlite.statements)
      expect(
        postgresql.rows,
        `AC-11 (${name})：同一条路径在 PostgreSQL 上取回 ${postgresql.rows} 行，SQLite 只取回 ${sqlite.rows} 行。`,
      ).toBeLessThanOrEqual(sqlite.rows)
      expect(
        postgresql.maxParams,
        `AC-11 (${name})：同一条路径在 PostgreSQL 上单条语句最多绑定 ${postgresql.maxParams} 个参数，` +
          `SQLite 是 ${sqlite.maxParams} 个。`,
      ).toBeLessThanOrEqual(sqlite.maxParams)
      console.info(
        `[rfc311-perf AC-11] ${name}: P95 sqlite ${sqlite.p95Ms.toFixed(2)}ms / ` +
          `postgresql ${postgresql.p95Ms.toFixed(2)}ms（比值 ` +
          `${(postgresql.p95Ms / Math.max(sqlite.p95Ms, 0.001)).toFixed(1)}×，只作诊断）`,
      )
      // 塌方探测器，不是 SLA。见 CATASTROPHE_RATIO 的注释。
      expect(
        postgresql.p95Ms,
        `AC-11 塌方探测 (${name})：PostgreSQL 的 P95 ${postgresql.p95Ms.toFixed(2)}ms 是 SQLite ` +
          `${sqlite.p95Ms.toFixed(2)}ms 的 ${(postgresql.p95Ms / Math.max(sqlite.p95Ms, 0.001)).toFixed(1)} 倍。\n` +
          `这个倍数远超「每条语句多一次本机网络往返」能解释的范围，多半是某条查询在 PG 上\n` +
          `退化成了全表扫描 / 每行再查一次。去看 rfc359-w6-t26-postgresql-plan-audit 的账本。`,
      ).toBeLessThanOrEqual(Math.max(sqlite.p95Ms * CATASTROPHE_RATIO, CATASTROPHE_FLOOR_MS))
    }
  }

  test('read-only list paths on shared SMALL/LARGE corpora', async () => {
    const readOnlyPaths = GUARDED.filter((p) => (p.kind ?? 'list') !== 'sweep')
    await clearCorpus(harness.db)
    await seed(harness.db, SMALL)
    await refreshPlannerStatistics(harness)
    const smallByName = new Map<string, RecordedStatement[]>()
    for (const path of readOnlyPaths) {
      smallByName.set(path.name, await recordPathRun(harness, path))
    }

    await clearCorpus(harness.db)
    await seed(harness.db, LARGE)
    await refreshPlannerStatistics(harness)
    for (const path of readOnlyPaths) {
      const caseStartedAt = performance.now()
      const large = await recordPathRun(harness, path)
      await verifyGuardedPath(path, smallByName.get(path.name)!, large, caseStartedAt)
    }
  }, 180_000)

  test.each(GUARDED.filter((p) => p.kind === 'sweep').map((p) => [p.name, p] as const))(
    '%s',
    async (_name, path) => {
      const caseStartedAt = performance.now()
      const small = await capture(harness, SMALL, path)
      const large = await capture(harness, LARGE, path)
      await verifyGuardedPath(path, small, large, caseStartedAt)
    },
    180_000,
  )
})

// 两条 lane 都跑过之后：AC-11 到底比没比。放 afterAll 而不是最后一个 test，
// 是因为 CI 用 `bun test --randomize`——写成 test 会被排到前面去，counter 恒 0 而空洞绿。
afterAll(() => {
  if (!resolveTestProviders(process.env).includes('postgresql')) return
  if (comparisons < GUARDED.length) {
    throw new Error(
      `AC-11 只完成了 ${comparisons} / ${GUARDED.length} 条路径的跨引擎对比——` +
        '说明有 lane 没跑到，「PG 不劣于 SQLite」这句话此刻没有证据。',
    )
  }
})

// 枚举型守卫必须先断言自己的枚举面（本仓已有的定式：不然「没找到违规」和「没扫到
// 东西」同形）。
describe('RFC-311 性能防护 —— 防护面本身不许缩水', () => {
  test('guarded read paths stay registered', () => {
    expect(GUARDED.length).toBeGreaterThanOrEqual(5)
    expect(new Set(GUARDED.map((p) => p.name)).size).toBe(GUARDED.length)
    expect(UNBOUNDED_TABLES.length).toBeGreaterThanOrEqual(6)
  })

  test('两个 overview 性能入口都执行实际生产查询组合', () => {
    const sourceOf = (name: string): ts.SourceFile => {
      const path = resolve(import.meta.dir, name)
      return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
    }
    for (const [file, registry] of [
      ['rfc311-perf-guards.test.ts', 'GUARDED'],
      ['rfc359-w6-t26-postgresql-plan-audit.test.ts', 'AUDITED'],
    ] as const) {
      const source = sourceOf(file)
      const declaration = source.statements
        .filter(ts.isVariableStatement)
        .flatMap((statement) => statement.declarationList.declarations)
        .find((node) => node.name.getText(source) === registry)
      if (
        declaration?.initializer === undefined ||
        !ts.isArrayLiteralExpression(declaration.initializer)
      )
        throw new Error(`missing-overview-registry: ${file}`)
      const overview = declaration.initializer.elements
        .filter(ts.isObjectLiteralExpression)
        .find((entry) =>
          entry.properties.some(
            (property) =>
              ts.isPropertyAssignment(property) &&
              property.name.getText(source) === 'name' &&
              ts.isStringLiteral(property.initializer) &&
              property.initializer.text === '/api/overview — 计数面板',
          ),
        )
      const run = overview?.properties.find(
        (property) => ts.isPropertyAssignment(property) && property.name.getText(source) === 'run',
      )
      if (
        run === undefined ||
        !ts.isPropertyAssignment(run) ||
        !ts.isArrowFunction(run.initializer)
      )
        throw new Error(`missing-overview-run: ${file}`)
      const body = run.initializer.body
      expect(ts.isCallExpression(body), `${file}: overview 必须直接执行生产装配`).toBe(true)
      if (!ts.isCallExpression(body)) throw new Error(`legacy-overview-benchmark: ${file}`)
      expect(body.expression.getText(source)).toBe('runProductionOverview')
      expect(body.arguments.map((argument) => argument.getText(source))).toEqual([
        'db',
        "actorOf('admin')",
      ])
    }

    // RFC-359 W57：这条断言**翻了向**。它原来钉的是「helper 里有一条 `if (isPostgresql(db))`，
    // PG 分支走 composeSystemOverviewQuery、SQLite 分支走 buildOverview」——当时的意图是
    // 「性能用例要走各 provider 的真实生产入口」，合理；副作用是把**分叉本身**写进了守卫。
    // `/api/overview` 收成一份之后，正确的判据是「这里没有 provider 分叉」。
    const helper = sourceOf('helpers/productionOverview.ts')
    const entry = helper.statements
      .filter(ts.isFunctionDeclaration)
      .find((node) => node.name?.text === 'runProductionOverview')
    if (entry?.body === undefined) throw new Error('missing-run-production-overview')
    expect(
      entry.body.statements.some(ts.isIfStatement),
      'runProductionOverview 不得按 provider 分叉：两个引擎走同一份装配（RFC-359 §5i）',
    ).toBe(false)
    // 判据走 **AST 里的标识符**，不是全文文本：文本匹配会把讲述历史的注释也算成命中
    // （本仓已有前科——`rfc359-w5-t19d-coverage-parity` 曾因头注释里写了一句文件名而虚高）。
    const identifiers = new Set<string>()
    const collect = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) identifiers.add(node.text)
      ts.forEachChild(node, collect)
    }
    collect(helper)
    for (const forbidden of ['isPostgresql', 'buildOverview', 'assertSqlite']) {
      expect(
        identifiers.has(forbidden),
        `helpers/productionOverview.ts 不得再引用 \`${forbidden}\`——它是旧的一引擎一份实现的残留`,
      ).toBe(false)
    }
    expect(
      identifiers.has('composeSystemOverviewQuery'),
      '两个引擎都必须打 composeSystemOverviewQuery 这一份装配',
    ).toBe(true)
  })
})

// 注册表是**主动登记**的：它只保护有人记得加进来的路径。新写一处整表读，不会被它看见，所以另给
// 暴露面上一份**精确名单**：对会涨的表，凡是既没有条数上限、也没有点名要哪些行的读，都登记在下面，
// 写明是什么把它限住的。多一处红，少一处也红。
//
// 2026-12-24 改写。原来的判据是文本 `.from(<表>)….all()`，配一个只许减的上限 40。存储改成异步之后
// 生产代码不再这样写，它一处也认不出（实测 0 处），怎么加都不会红。现在按语法树认今天的写法。
//
// 不算的：有 `limit`；`where` 里按某个 `…Id`、`id`、`…Hash` 列取相等或在集合内；子查询；不分组的聚合。
// 看不见的：`sql` 模板里手写的整条语句；分两处写的语句（先把 `select().from(…)` 存进变量，`limit` 或条件后面再接，或者反过来
// 一直没接）；把表当参数交给一个助手去读。那些由上面实际跑一遍的路径和 PostgreSQL 的计划审计看着。
const ROW_KEY = /(?:^id|Id|Hash)$/
const TAKES_A_QUERY = new Set([
  'inArray',
  'notInArray',
  'exists',
  'notExists',
  'eq',
  'union',
  'unionAll',
  'from',
  'innerJoin',
  'leftJoin',
  'as',
])
const ONE_ROW = /^(?:coalesce\()?\s*(?:count|countDistinct|max|min|sum|avg)\s*\(/i

const nameOf = (node: ts.Node | undefined): string =>
  node === undefined
    ? ''
    : ts.isIdentifier(node)
      ? node.text
      : ts.isPropertyAccessExpression(node)
        ? node.name.text
        : ''

const allTables = new Set<string>(persistenceSchema.tables.map((table) => table.schemaSymbol))

/** `<外层函数> · <表>`，每处一个；`tables` 是表在代码里的名字。 */
function openReads(source: string, tables: ReadonlySet<string>): string[] {
  const file = ts.createSourceFile('read.ts', source, ts.ScriptTarget.Latest, true)
  // 一张表换了名字再用：`const { taskRepositoryMounts: mounts } = tablesOf(db)`、`const run = tables.nodeRuns`、`alias(tasks, …)`。
  const renamed = new Map<string, string>()
  const collect = (node: ts.Node): void => {
    if (ts.isBindingElement(node) && node.propertyName !== undefined && ts.isIdentifier(node.name))
      renamed.set(node.name.text, nameOf(node.propertyName))
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const from = node.initializer
      const table = nameOf(ts.isCallExpression(from) ? from.arguments[0] : from)
      if (tables.has(table)) renamed.set(node.name.text, table)
    }
    ts.forEachChild(node, collect)
  }
  collect(file)
  const conditions = (node: ts.Expression | undefined): ts.Expression[] =>
    node === undefined
      ? []
      : ts.isParenthesizedExpression(node)
        ? conditions(node.expression)
        : ts.isCallExpression(node) && nameOf(node.expression) === 'and'
          ? node.arguments.flatMap((part) => conditions(part))
          : [node]
  const ownerOf = (node: ts.Node): string => {
    for (let at = node.parent; at !== undefined; at = at.parent) {
      if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name)
        return nameOf(at.name)
      if (
        (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) &&
        (ts.isVariableDeclaration(at.parent) ||
          ts.isPropertyAssignment(at.parent) ||
          ts.isPropertyDeclaration(at.parent))
      )
        return nameOf(at.parent.name)
    }
    return ''
  }
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit)
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
    if (node.expression.name.text !== 'from') return
    const named = nameOf(node.arguments[0])
    const table = tables.has(named) ? named : (renamed.get(named) ?? '')
    if (!tables.has(table)) return
    let shape: ts.Expression | undefined
    let selects = false
    let before: ts.Expression = node.expression.expression
    while (ts.isCallExpression(before) && ts.isPropertyAccessExpression(before.expression)) {
      if (before.expression.name.text.startsWith('select')) {
        selects = true
        shape = before.arguments[0]
      }
      before = before.expression.expression
    }
    if (!selects) return
    const steps = new Map<string, ts.CallExpression>()
    let whole: ts.Node = node
    for (;;) {
      const up = whole.parent
      if (
        ts.isPropertyAccessExpression(up) &&
        up.expression === whole &&
        ts.isCallExpression(up.parent)
      ) {
        steps.set(up.name.text, up.parent)
        whole = up.parent
      } else if (
        ts.isParenthesizedExpression(up) ||
        ts.isAsExpression(up) ||
        ts.isNonNullExpression(up)
      )
        whole = up
      else break
    }
    if (steps.has('limit') || steps.has('as') || steps.has('getSQL')) return
    if (ts.isTemplateSpan(whole.parent)) return
    if (ts.isCallExpression(whole.parent) && TAKES_A_QUERY.has(nameOf(whole.parent.expression)))
      return
    // 与另一张表的列相比是连接条件，不是点名。
    const columnOfTable = (value: ts.Expression | undefined): boolean =>
      value !== undefined &&
      ts.isPropertyAccessExpression(value) &&
      (allTables.has(nameOf(value.expression)) || renamed.has(nameOf(value.expression)))
    const names = conditions(steps.get('where')?.arguments[0]).some(
      (condition) =>
        ts.isCallExpression(condition) &&
        ['eq', 'inArray'].includes(nameOf(condition.expression)) &&
        ROW_KEY.test(nameOf(condition.arguments[0])) &&
        !columnOfTable(condition.arguments[1]),
    )
    if (names) return
    if (
      !steps.has('groupBy') &&
      shape !== undefined &&
      ts.isObjectLiteralExpression(shape) &&
      shape.properties.length > 0 &&
      shape.properties.every(
        (property) =>
          ts.isPropertyAssignment(property) &&
          ONE_ROW.test(property.initializer.getText(file).replace(/^sql(?:<[^>]*>)?`/, '')),
      )
    )
      return
    found.push(`${ownerOf(node)} · ${table}`)
  }
  visit(file)
  return found
}

/** 每一处开着口的读：在哪、是什么把它限住的。 */
const OPEN_READS: Readonly<Record<string, string>> = {
  'modules/development-automation/infrastructure/missionReadModels.ts · listMissionSummaries · developmentMissions':
    '接口不带分页参数时的老应答，照旧给全部；页面走分页',
  'modules/development-automation/infrastructure/missionReadModels.ts · missionCounts · developmentMissions':
    '按状态分组，一个状态一行',
  'modules/development-automation/infrastructure/missionReadModels.ts · missionFacets · developmentMissions':
    '按状态分组，一个状态一行',
  'modules/development-automation/infrastructure/reconcilerReaders.ts · listFencedMissionIds · developmentMissions':
    '状态转移做到一半的使命',
  'modules/development-automation/infrastructure/reconcilerReaders.ts · listInFlightAttempts · developmentMissions':
    '没结束、而且有动作在跑的使命',
  'modules/task-execution/infrastructure/childTaskBudgetQueries.ts · listCountedChildTaskIds · tasks':
    '占着名额的子任务',
  'modules/task-execution/infrastructure/crewstation/bootRecovery.ts · putBackWaitingRuns · nodeRuns':
    '等着给定的这几次执行的运行（`waitingFor` 按 id 取）',
  'modules/task-execution/infrastructure/crewstation/bootRecovery.ts · tasksWaitingFor · nodeRuns':
    '等着给定的这几次执行的运行（`waitingFor` 按 id 取）',
  'modules/task-execution/infrastructure/crewstation/volumeActivity.ts · activeVolumeOwners · tasks':
    '没结束的任务',
  'modules/task-execution/infrastructure/local/worktreeArchive.ts · captureWorktrees · tasks':
    '工作树还活着的任务，备份时读一次',
  'modules/task-execution/infrastructure/nodeExecutionPersistence.ts · load · nodeRuns':
    '一个任务的运行（`whereQuery` 总带任务 id）',
  'modules/task-execution/infrastructure/nodeRunQueries.ts · listFields · nodeRuns':
    '调用方点名的任务或运行（`nodeRunFactsWhere`）',
  'modules/task-execution/infrastructure/nodeRunQueries.ts · readNodeRunRowsInSnapshot · nodeRuns':
    '调用方点名的任务或运行（`nodeRunFactsWhere`）',
  'modules/task-execution/infrastructure/restoreNormalization.ts · normalize · nodeRuns':
    '恢复备份之后读一次，只取正在跑的',
  'modules/task-execution/infrastructure/restoreNormalization.ts · normalize · tasks':
    '恢复备份之后读一次，只取正在跑的',
  'modules/task-execution/infrastructure/sourceTerminationTargets.ts · listSourceTerminationTargets · taskLaunchContexts':
    '同一个来源启动的任务',
  'modules/task-execution/infrastructure/subjectTaskReferences.ts · nonTerminalTaskIds · tasks':
    '一个代理、工作流或工作组还没结束的任务',
  'modules/task-execution/infrastructure/taskAuthorization.ts · visibleTaskIdsFor · tasks':
    '给定的任务 id，分块取',
  'modules/task-execution/infrastructure/taskExecutionShutdownOperations.ts · listRunningTaskIds · tasks':
    '正在跑的任务，停机时读一次',
  'modules/task-execution/infrastructure/taskIdleTimeoutPersistence.ts · listIdleCandidateRoots · tasks':
    '没结束的任务',
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts · listAutoResumeCandidates · tasks ×2':
    '被重启打断的任务，启动时读一次',
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts · listPeriodicReconcileCandidates · nodeRuns':
    '正在跑、而且开始得够早的运行',
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts · listStalledRunningChildren · nodeRuns':
    '正在跑、而且有进程号的运行',
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts · loadBootOrphanSnapshot · nodeRuns':
    '启动时还写着在跑或在等的运行',
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts · loadBootOrphanSnapshot · tasks':
    '启动时还写着在跑或在等的任务',
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts · loadLifecycleInvariantSnapshots · tasks':
    '不变量巡检：启动后全量一次（分批让出事件循环），之后只看近期的',
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts · loadStuckTaskSnapshots · tasks':
    '没结束的任务，或给定的任务 id',
  'modules/task-execution/infrastructure/taskRepositoryUsage.ts · listSources · taskRepositoryMounts':
    '封存仓库地址里的凭据时读一次，启动与备份之前',
  'modules/task-execution/infrastructure/taskRepositoryUsage.ts · listSources · tasks':
    '封存仓库地址里的凭据时读一次，启动与备份之前',
  'modules/task-execution/infrastructure/taskResourceLimitFacts.ts · listRunningTasks · tasks':
    '正在跑的任务',
  'modules/task-execution/infrastructure/taskRouteReads.ts · listItems · tasks':
    '列表这一页的任务各有几个子任务（条件里总带父任务 id），一个父任务一行',
  'modules/task-execution/infrastructure/workgroupHostLedgerParticipant.ts · loadSnapshot · nodeRuns':
    '一个任务的主持人与成员运行（`hostRunsOf` 总带任务 id）',
}

describe('RFC-311 性能防护 —— 会涨的表，开着口的读逐处登记', () => {
  const camel = (name: string): string =>
    name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())
  const tables = new Set(UNBOUNDED_TABLES.map(camel))

  test('名单里的表都在今天的结构里', () => {
    expect([...tables].filter((table) => !allTables.has(table))).toEqual([])
  })

  test('每一处没有上限、也没点名要哪些行的读，都在名单里', () => {
    const src = resolve(import.meta.dir, '..', 'src')
    const hits = new Map<string, number>()
    let scanned = 0
    let reads = 0
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!entry.name.endsWith('.ts')) continue
        scanned += 1
        const text = readFileSync(full, 'utf-8')
        if (!text.includes('.from(')) continue
        reads += 1
        const path = relative(src, full).replaceAll('\\', '/')
        for (const read of openReads(text, tables)) {
          const key = `${path} · ${read}`
          hits.set(key, (hits.get(key) ?? 0) + 1)
        }
      }
    }
    walk(src)

    // 失败关闭：扫描面本身要有下界，否则「没找到」与「没扫到」同形。
    expect(scanned).toBeGreaterThan(200)
    expect(reads, '带 `.from(` 的文件太少：写法又变了，判据要跟着改').toBeGreaterThan(450)
    expect(
      [...hits].map(([key, times]) => (times === 1 ? key : `${key} ×${times}`)).sort(),
      '开着口的读变了。新增的：加上限，或在 where 里点名要哪些行；确实限得住的，连同理由登记。少了的：从名单里删掉。',
    ).toEqual(Object.keys(OPEN_READS).sort())
  })

  test('判据认得出该登记的，也不误报', () => {
    const read = (body: string): string[] =>
      openReads(
        `import { tables } from 'x'\nasync function page(db, ids) {\n  const { tasks, nodeRuns: runs } = tablesOf(db)\n  const parent = alias(tasks, 'parent')\n  ${body}\n}`,
        tables,
      )
    // 整表读；只按状态取；按名字之外的列取；分组的计数；换了名字的表。
    expect(read('return await db.select().from(tasks)')).toEqual(['page · tasks'])
    expect(read('return db.select().from(tables.tasks).orderBy(tasks.id)')).toEqual([
      'page · tasks',
    ])
    expect(read("return await db.select().from(tasks).where(eq(tasks.status, 'done'))")).toEqual([
      'page · tasks',
    ])
    expect(
      read(
        'return await db.select({ s: tasks.status, n: count() }).from(tasks).groupBy(tasks.status)',
      ),
    ).toEqual(['page · tasks'])
    expect(read('return await db.selectDistinct({ id: runs.taskId }).from(runs)')).toEqual([
      'page · nodeRuns',
    ])
    expect(read('return await db.select().from(parent)')).toEqual(['page · tasks'])
    // 键不在合取的最外层，就没有限住：另一支照样取回整表。
    expect(
      read(
        "return await db.select().from(tasks).where(or(eq(tasks.id, ids), eq(tasks.status, 'x')))",
      ),
    ).toEqual(['page · tasks'])

    expect(
      read(
        'return await db.select().from(runs).innerJoin(tasks, x).where(eq(runs.taskId, tasks.id))',
      ),
    ).toEqual(['page · nodeRuns'])

    // 有上限；点名要哪些行；子查询；一行的聚合；另一张表。
    expect(read('return await db.select().from(tasks).limit(50)')).toEqual([])
    expect(read('return await db.select().from(tasks).where(inArray(tasks.id, ids))')).toEqual([])
    expect(
      read(
        "return await db.select().from(runs).where(and(eq(runs.status, 'x'), eq(runs.taskId, ids)))",
      ),
    ).toEqual([])
    expect(
      read(
        'return await db.delete(x).where(inArray(x.taskId, db.select({ id: tasks.id }).from(tasks)))',
      ),
    ).toEqual([])
    expect(read('return await db.select({ n: count() }).from(tasks)')).toEqual([])
    expect(read('return await db.select().from(workflows)')).toEqual([])
    expect(read('return Array.from(tasks)')).toEqual([])
  })
})

// RFC-317 T14 —— 负 fixture：把伪造的 schema 源码喂给**扫描用的同一份判据**。
//
// 「重列不得出现在列表读路径」这条守卫的强度完全取决于 `heavyColumnsIn` 认得出
// 哪些列。正则或后缀表一旦漏掉一类（新加的 `_yaml`、或 drizzle 换了列声明写法），
// 重列就不在集合里，「读路径没选重列」于是永远成立——与「真的没选」同形。
describe('RFC-317 T14 —— matcher 自证：重列识别必须还认得出重列', () => {
  test('六种后缀 + 五个具名列都识别得出', () => {
    const fabricated = [
      "  configurationJson: text('configuration_json')",
      "  preSnapshot: text('pre_snapshot')",
      "  promptText: text('prompt_text')",
      "  bodyMd: text('body_md')",
      "  noteBody: text('note_body')",
      "  policyYaml: text('policy_yaml')",
      "  stdout: text('stdout')",
      "  stderr: text('stderr')",
      "  inputs: text('inputs')",
      "  outputs: text('outputs')",
      "  definition: text('definition')",
    ].join('\n')
    expect(heavyColumnsIn(fabricated).sort()).toEqual(
      [
        'body_md',
        'configuration_json',
        'definition',
        'inputs',
        'note_body',
        'outputs',
        'policy_yaml',
        'pre_snapshot',
        'prompt_text',
        'stderr',
        'stdout',
      ].sort(),
    )
  })

  test('轻列不被误判成重列（否则守卫会把正常读路径也拦下）', () => {
    const fabricated = [
      "  id: text('id')",
      "  taskId: text('task_id')",
      "  status: text('status')",
      "  ownerUserId: text('owner_user_id')",
    ].join('\n')
    expect(heavyColumnsIn(fabricated)).toEqual([])
  })
})
