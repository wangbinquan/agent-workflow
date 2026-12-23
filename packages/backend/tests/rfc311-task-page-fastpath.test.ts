// RFC-311 PR-4 — task-operations catalog default-view fast path oracle.
// RFC-359 W6-T27 起两个引擎各跑一遍。
//
// The default (filter-free) view used to pay O(all tasks) per page: full
// MATERIALIZED base + per-row correlated subqueries + two whole-forest
// recursive CTEs, LIMIT applied last (audit L2-1). The fast path scans the
// (branch_started_at, id) keyset index and enriches only the returned page.
//
// Oracle trick: passing statuses=<every status> forces the exhaustive
// pipeline while keeping its semantics identical to "no filter" (the IN
// predicate is vacuously true), so new-vs-old can be compared page by page on
// the same forest. The migration-0180 backfill statements compute
// branch_started_at exactly like the maintenance hook does, so running them
// over a hand-inserted forest also locks "backfill algorithm == fast-path
// sort-key assumption".
//
// RFC-359 W6-T27 —— 双引擎化时唯一必须改形状的地方：那两条回填 SQL 是 SQLite 方言
// （反引号 + `CREATE TEMP TABLE … WITH RECURSIVE`），PostgreSQL 上跑不了，而 PG 侧本来
// 也不跑迁移脚本里的数据语句（它的行是 RFC-349 逻辑复制带过来的）。改法是把回填复算成
// 一份引擎中立的纯函数（`helpers/taskForestBackfill.ts`）用于种数据，**同时**在 SQLite
// 那一侧保留「迁移 SQL 的结果与复算逐行相等」的对拍——那条锁没丢，只是换了个地方钉。

import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { TASK_STATUS, type TaskOperationsListItem } from '@agent-workflow/shared'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sql } from 'drizzle-orm'

import { buildActor, type Actor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { isDefaultView } from '../src/modules/task-execution/infrastructure/taskListPage/query'
import { taskListViewerOf } from '../src/modules/task-execution/infrastructure/taskListPage/authorization'
import { describeEachProvider } from './helpers/eachProvider'
import { computeForestBackfill } from './helpers/taskForestBackfill'
import { listTaskOperationsPage } from './helpers/taskListPage'

const MIGRATIONS = resolve(import.meta.dir, '..', 'db', 'migrations')

type Db = PersistenceDb

function actor(id: string, role: 'admin' | 'user' = 'user'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

async function seedBase(db: Db): Promise<void> {
  const now = 1_788_278_400_000
  const { users } = tablesOf(db)
  await db.insert(users).values(
    ['admin', 'alice', 'bob'].map((id) => ({
      id,
      username: id,
      displayName: id,
      role: id === 'admin' ? ('admin' as const) : ('user' as const),
      createdAt: now,
      updatedAt: now,
    })),
  )
  await workflowFixture(db, {
    id: 'wf1',
    name: 'wf',
    definition: JSON.stringify({ nodes: [], edges: [], inputs: [] }),
  })
}

interface SeedTask {
  id: string
  owner: string
  status: 'pending' | 'running' | 'awaiting_review' | 'done' | 'failed' | 'canceled'
  startedAt: number
  parent?: string
}

async function insertForest(db: Db, rows: SeedTask[]): Promise<void> {
  const backfill = computeForestBackfill(
    rows.map((r) => ({ id: r.id, startedAt: r.startedAt, parentTaskId: r.parent ?? null })),
  )
  const values = rows.map((r) => ({
    id: r.id,
    name: r.id,
    workflowId: 'wf1',
    workflowSnapshot: '{}',
    repoPath: `/tmp/${r.id}`,
    worktreePath: `/tmp/wt-${r.id}`,
    baseBranch: 'main',
    branch: `agent-workflow/${r.id}`,
    status: r.status,
    inputs: '{}',
    startedAt: r.startedAt,
    finishedAt: r.status === 'done' || r.status === 'failed' ? r.startedAt + 10 : null,
    runningMs: 0,
    ownerUserId: r.owner,
    parentTaskId: r.parent ?? null,
    invocationDepth: r.parent === undefined ? 0 : 1,
    launchOrigin: 'manual' as const,
    branchStartedAt: backfill.branchStartedAt.get(r.id) ?? r.startedAt,
    rootTaskId: backfill.rootTaskId.get(r.id) ?? r.id,
  }))
  for (let offset = 0; offset < values.length; offset += 100) {
    await taskFixture(db, values.slice(offset, offset + 100))
  }
}

/** 迁移 0180 里那两条回填语句（SQLite 方言）。只有 SQLite 那侧的对拍用得到。 */
function branchBackfillStatements(): string[] {
  return readFileSync(join(MIGRATIONS, '0180_rfc311_perf_indexes.sql'), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.replace(/^--.*$/gm, '').trim())
    .filter(
      (statement) =>
        statement.includes('_rfc311_branch_backfill') ||
        statement.startsWith('UPDATE `tasks` SET `branch_started_at`'),
    )
}

/** Deterministic pseudo-random forest — varied owners, states, depths. */
function buildForest(count: number): SeedTask[] {
  const owners = ['alice', 'bob', 'admin']
  const statuses: SeedTask['status'][] = [
    'pending',
    'running',
    'awaiting_review',
    'done',
    'failed',
    'canceled',
  ]
  const rows: SeedTask[] = []
  let seed = 42
  const rand = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed % n
  }
  for (let i = 0; i < count; i += 1) {
    const id = `t${String(i).padStart(3, '0')}`
    const canParent = rows.filter((r) => r.parent === undefined || rand(3) === 0)
    const parent = i > 0 && rand(3) === 0 ? canParent[rand(canParent.length)]?.id : undefined
    rows.push({
      id,
      owner: owners[rand(owners.length)]!,
      status: statuses[rand(statuses.length)]!,
      startedAt: 1_000 + i * 37 + rand(20),
      ...(parent !== undefined ? { parent } : {}),
    })
  }
  return rows
}

function normalize(items: TaskOperationsListItem[]): unknown[] {
  return items.map((item) => ({ ...item }))
}

async function collectPages(
  db: Db,
  who: Actor,
  extraQuery: Record<string, string>,
  limit: number,
  // RFC-311 G1：过滤视图也有了快路径，慢侧必须**显式**钉在旧管线上，否则
  // 两侧被同一条实现服务，oracle 退化成快-vs-快、恒等。
  pipeline: 'auto' | 'exhaustive' = 'auto',
): Promise<{ items: TaskOperationsListItem[]; facets: unknown }> {
  const items: TaskOperationsListItem[] = []
  let cursor: string | undefined
  let facets: unknown
  for (let page = 0; page < 20; page += 1) {
    const result = await listTaskOperationsPage(
      db as never,
      who,
      {
        ...extraQuery,
        limit: String(limit),
        ...(cursor !== undefined ? { cursor } : {}),
      },
      { pipeline },
    )
    items.push(...result.items)
    if (result.kind === 'root' && facets === undefined) facets = result.facets
    if (result.nextCursor === null) break
    cursor = result.nextCursor
  }
  return { items, facets }
}

describeEachProvider('RFC-311 — default-view fast path === exhaustive pipeline', (harness) => {
  test('whole paged sequence and facets match on a random forest, per actor', async () => {
    const db = harness.db
    await seedBase(db)
    await insertForest(db, buildForest(60))
    const { taskCollaborators } = tablesOf(db)
    await insertOne(db, taskCollaborators, {
      taskId: 't005',
      userId: 'bob',
      role: 'collaborator',
      addedBy: 'alice',
      addedAt: 1,
    })

    const allStatuses = TASK_STATUS.join(',')
    for (const who of [actor('admin', 'admin'), actor('alice'), actor('bob')]) {
      const fast = await collectPages(db, who, {}, 7)
      const slow = await collectPages(db, who, { statuses: allStatuses }, 7, 'exhaustive')
      expect(normalize(fast.items)).toEqual(normalize(slow.items))
      expect(fast.facets).toEqual(slow.facets)
      expect(fast.items.length).toBeGreaterThan(0)
    }
  })

  test('fast path answers a mid-sequence cursor identically', async () => {
    const db = harness.db
    await seedBase(db)
    await insertForest(db, buildForest(25))
    const who = actor('admin', 'admin')
    const first = await listTaskOperationsPage(db as never, who, { limit: '5' })
    expect(first.kind).toBe('root')
    expect(first.nextCursor).not.toBeNull()
    const second = await listTaskOperationsPage(db as never, who, {
      limit: '5',
      cursor: first.nextCursor!,
    })
    const firstIds = new Set(first.items.map((item) => item.id))
    for (const item of second.items) expect(firstIds.has(item.id)).toBe(false)
  })

  // RFC-311 基准实测回归:keyset 断点写成展开的 `a < ? OR (a = ? AND id < ?)`
  // 时,SQLite 在**绑定参数**下会选 MULTI-INDEX OR 并回落 TEMP B-TREE 排序,
  // 把全部根行物化排一遍(10 万任务库实测翻页 197ms vs 首页 30ms)。行值形式
  // `(a, id) < (?, ?)` 才落成一次有序 SEARCH。EXPLAIN 用**字面量**看不出差异
  // (字面量下反而选对索引),所以这条断言必须用 `?` 占位符。
  // 迁移 0180 的回填只在 SQLite 上跑得动（反引号 + TEMP TABLE）。这条对拍保证上面用来种
  // 数据的 TypeScript 复算与那份 SQL 逐行一致——「回填算法 == 快路径排序键假设」这条锁
  // 因此仍然成立，只是从「直接跑迁移」换成了「跑迁移再和复算比」。
  test('the shipped 0180 backfill agrees with the engine-neutral recomputation', async () => {
    if (harness.capabilities.provider !== 'sqlite') return
    const db = harness.db
    await seedBase(db)
    const forest = buildForest(60)
    // 故意种错的 branch_started_at，只有迁移自己的回填能把它算对。
    for (let offset = 0; offset < forest.length; offset += 100) {
      await taskFixture(
        db,
        forest.slice(offset, offset + 100).map((r) => ({
          id: r.id,
          name: r.id,
          workflowId: 'wf1',
          workflowSnapshot: '{}',
          repoPath: `/tmp/${r.id}`,
          worktreePath: `/tmp/wt-${r.id}`,
          baseBranch: 'main',
          branch: `agent-workflow/${r.id}`,
          status: r.status,
          inputs: '{}',
          startedAt: r.startedAt,
          finishedAt: r.status === 'done' || r.status === 'failed' ? r.startedAt + 10 : null,
          runningMs: 0,
          ownerUserId: r.owner,
          parentTaskId: r.parent ?? null,
          invocationDepth: r.parent === undefined ? 0 : 1,
          launchOrigin: 'manual' as const,
          branchStartedAt: 0,
        })),
      )
    }
    for (const statement of branchBackfillStatements()) {
      ;(db as unknown as { run(query: unknown): unknown }).run(sql.raw(statement))
    }
    const expected = computeForestBackfill(
      forest.map((r) => ({ id: r.id, startedAt: r.startedAt, parentTaskId: r.parent ?? null })),
    )
    const got = await readTaskFixtures(db).then((rows) =>
      rows.map((row) => ({ id: row.id, bsa: row.branchStartedAt })),
    )
    expect(got.length).toBe(forest.length)
    for (const row of got)
      expect([row.id, row.bsa]).toEqual([row.id, expected.branchStartedAt.get(row.id)!])
  })

  test('the paging boundary keeps an ordered index seek (no TEMP B-TREE)', () => {
    if (harness.capabilities.provider !== 'sqlite') return
    const db = createInMemoryDb()
    const plan = rawRows<{ detail: string }>(
      db,
      sql.raw(
        `EXPLAIN QUERY PLAN SELECT t.id FROM tasks t
             WHERE (t.parent_task_id IS NULL
               OR NOT EXISTS (SELECT 1 FROM tasks p WHERE p.id = t.parent_task_id))
               AND (t.branch_started_at, t.id) < (?, ?)
             ORDER BY t.branch_started_at DESC, t.id DESC LIMIT 51`,
      ),
    )
      .map((row) => row.detail)
      .join('\n')
    expect(plan).toContain('idx_tasks_branch_started_id')
    expect(plan).not.toContain('TEMP B-TREE')
    // 源码层守卫:两处断点都必须是行值形式,任何一处退回 OR 展开都在这里红。
    // RFC-357 把这份查询从 `services/taskOperations.ts` 平移进
    // `modules/task-execution/infrastructure/taskListPage/`，两处断点一起落在 query.ts。
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'infrastructure',
        'taskListPage',
        'query.ts',
      ),
      'utf8',
    )
    // 注:插值变量是 camelCase(`${parsed.cursor.branchStartedAt}`),此前这条正则
    // 写成 snake_case 永不匹配 ⇒ 恒真(实现门 P2-9)。
    expect(src).not.toMatch(/branchStartedAt\} AND [a-z]+\.id </)
    expect(src.match(/branch_started_at, [a-z]+\.id\) < \(/g)).toHaveLength(2)
  })

  // 实现门 P0-2:oracle 比的是「快路径 vs 旧管线」,一旦 isDefaultView 恒 false 就
  // 退化成 slow-vs-slow 的恒真比较——RFC 的头号交付可以被静默关掉而 CI 全绿。
  // 这里直接把分流判据本身锁住(顺带锁 PR-4 的范围修正:受限 actor 不得走快路径)。
  test('the fast path is actually selected for the admin default view only', () => {
    const defaults = {
      view: 'all' as const,
      statuses: [],
      subject: 'all' as const,
      scope: 'all' as const,
      origin: 'all' as const,
    }
    expect(isDefaultView(taskListViewerOf(actor('admin', 'admin')), defaults)).toBe(true)
    // 受限 actor:分支聚合按可见性裁剪树算,共享物化列答不了它的排序。
    expect(
      isDefaultView(taskListViewerOf(actor('alice', 'user')), { ...defaults, scope: 'mine' }),
    ).toBe(false)
    // 任一过滤位被动过就必须回旧管线。
    expect(
      isDefaultView(taskListViewerOf(actor('admin', 'admin')), { ...defaults, view: 'active' }),
    ).toBe(false)
    expect(
      isDefaultView(taskListViewerOf(actor('admin', 'admin')), {
        ...defaults,
        statuses: ['running'],
      }),
    ).toBe(false)
    expect(
      isDefaultView(taskListViewerOf(actor('admin', 'admin')), { ...defaults, origin: 'webhook' }),
    ).toBe(false)
    expect(
      isDefaultView(taskListViewerOf(actor('admin', 'admin')), { ...defaults, subject: 'agent' }),
    ).toBe(false)
    expect(isDefaultView(taskListViewerOf(actor('admin', 'admin')), { ...defaults, q: 'x' })).toBe(
      false,
    )
  })
})
