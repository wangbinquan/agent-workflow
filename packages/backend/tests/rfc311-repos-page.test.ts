// RFC-311 T28 — /api/cached-repos O(页) 分页的语义等价与形状锁。
//
// 快路径(listCachedReposPage,SQL 下推)必须与旧全量管线(listCachedRepos +
// 前端 filterRepoOperations/repoOperationsFacets 的 JS 语义)逐 id 等价:
// 本文件用 108 组过滤组合 × limit=3 逐页走到底做 oracle 对比。tie(相同
// last_fetched_at)的次序旧管线未定义,canonical 定为 (ts DESC, id DESC)。
//
// C7(proposal §5):无参 GET 保持旧 `{items}` 全量形状;带任一参数才切分页
// 封套——两种形状都在 HTTP 层锁死。

import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { taskFixture, taskRepoFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { rawRows, rawExec } from '@/platform/persistence/queryHelpers'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sql } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { CachedRepo } from '@agent-workflow/shared'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  listCachedRepos,
  listCachedReposPage,
} from '../src/modules/source-control/infrastructure/local/repositoryMirrorCache'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createProviderHttpApplication,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'
import { ValidationError } from '../src/platform/errors/domainErrors'
import {
  composeRepositoryWorkspaceStore,
  type RepositoryWorkspaceStore,
} from '../src/modules/source-control/composition'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const TOKEN = 'a'.repeat(64)

const T0 = 1_700_000_000_000

interface RepoSeed {
  id: string
  urlRedacted: string
  localPath: string
  defaultBranch: string | null
  lastFetchedAt: number
  lastAutoRefreshAt: number | null
  hasSubmodules: boolean | null
  lastSubmoduleSyncOk: boolean | null
}

async function seed(db: PersistenceDb): Promise<RepoSeed[]> {
  // 12 仓覆盖:submodule true/false/null × sync ok/fail × autoRefresh 有/无 ×
  // q 命中面(urlRedacted/localPath/defaultBranch)× lastFetchedAt tie。
  const repos: RepoSeed[] = [
    r('r01', 'git@github.com:acme/gamma-api.git', '/repos/a1', 'main', T0 + 11_000, T0, true, true),
    r(
      'r02',
      'git@github.com:acme/beta.git',
      '/repos/delta-cache',
      'main',
      T0 + 10_000,
      null,
      true,
      false,
    ),
    r(
      'r03',
      'git@github.com:acme/web.git',
      '/repos/a3',
      'feat/epsilon',
      T0 + 9_000,
      T0,
      false,
      null,
    ),
    r('r04', 'git@github.com:acme/tools.git', '/repos/a4', null, T0 + 8_000, null, null, null),
    // tie 组:三行同一 lastFetchedAt,靠 id DESC 定序。
    r('r05', 'git@github.com:acme/tie-a.git', '/repos/a5', 'main', T0 + 7_000, T0, true, false),
    r('r06', 'git@github.com:acme/tie-b.git', '/repos/a6', 'main', T0 + 7_000, null, false, null),
    r('r07', 'git@github.com:acme/tie-c.git', '/repos/a7', 'dev', T0 + 7_000, T0, null, null),
    r(
      'r08',
      'git@github.com:acme/gamma-lib.git',
      '/repos/a8',
      'main',
      T0 + 6_000,
      null,
      true,
      true,
    ),
    r('r09', 'git@github.com:acme/ops.git', '/repos/a9', 'main', T0 + 5_000, T0, false, null),
    r('r10', 'git@github.com:acme/data.git', '/repos/a10', 'main', T0 + 4_000, null, true, false),
    r('r11', 'git@github.com:acme/edge.git', '/repos/a11', 'main', T0 + 3_000, T0, null, null),
    r('r12', 'git@github.com:acme/never-fetched.git', '/repos/a12', 'main', 0, null, null, null),
  ]
  for (const row of repos) {
    const { cachedRepos } = tablesOf(db)
    await insertOne(db, cachedRepos, {
      id: row.id,
      urlHash: row.id.padEnd(8, '0'),
      urlRedacted: row.urlRedacted,
      localPath: row.localPath,
      defaultBranch: row.defaultBranch,
      lastFetchedAt: row.lastFetchedAt,
      createdAt: T0,
      lastAutoRefreshAt: row.lastAutoRefreshAt,
      hasSubmodules: row.hasSubmodules,
      lastSubmoduleSyncOk: row.lastSubmoduleSyncOk,
      lastSubmoduleSyncError: row.lastSubmoduleSyncOk === false ? 'boom' : null,
    })
  }

  const { users, scheduledTasks } = tablesOf(db)
  // 引用面三源:
  //   r01 ← task_repos 两个不同 task(计 2)+ 下面 tD 的 task_repos 行(计 1)= 3
  //   r05 ← 仅 tasks.cachedRepoId(无 task_repos 行)(计 1)
  //   r08 ← 仅 scheduled payload 提及(计 1)
  //   r02 ← tasks.cachedRepoId 但该 task 有 task_repos 行(指向 r01)→ tasks 腿
  //         不计(锁 NOT EXISTS 细节),r02 保持 unused。
  await insertOne(db, users, {
    id: 'u1',
    username: 'u1',
    displayName: 'u1',
    role: 'admin',
    createdAt: T0,
    updatedAt: T0,
  })
  await workflowFixture(db, {
    id: 'wf1',
    name: 'wf',
    definition: '{"nodes":[],"edges":[],"inputs":[]}',
  })
  const mkTask = async (id: string, cachedRepoId: string | null): Promise<void> => {
    await taskFixture(db, {
      id,
      name: id,
      workflowId: 'wf1',
      workflowSnapshot: '{}',
      repoPath: `/tmp/${id}`,
      worktreePath: `/tmp/wt-${id}`,
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: 'done',
      inputs: '{}',
      startedAt: T0,
      finishedAt: T0 + 1,
      runningMs: 0,
      ownerUserId: 'u1',
      launchOrigin: 'manual',
      cachedRepoId,
      // Preserve the original SQLite trigger's physical values on both providers.
      executionLineageId: id,
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
      ]),
    })
  }
  await mkTask('tA', null)
  await mkTask('tB', null)
  await mkTask('tC', 'r05')
  await mkTask('tD', 'r02')
  const mkTaskRepo = async (taskId: string, cachedRepoId: string): Promise<void> => {
    await taskRepoFixture(db, {
      taskId,
      repoIndex: 0,
      repoPath: `/tmp/${taskId}`,
      worktreePath: `/tmp/wt-${taskId}`,
      cachedRepoId,
      branch: `agent-workflow/${taskId}`,
    })
  }
  await mkTaskRepo('tA', 'r01')
  await mkTaskRepo('tB', 'r01')
  await mkTaskRepo('tD', 'r01')
  await insertOne(db, scheduledTasks, {
    id: ulid(),
    name: 'sched-1',
    ownerUserId: 'u1',
    launchKind: 'workflow',
    launchPayload: JSON.stringify({ body: { repos: [{ cachedRepoId: 'r08' }] } }),
    scheduleSpec: '{}',
    createdAt: T0,
    updatedAt: T0,
  })
  return repos
}

function r(
  id: string,
  urlRedacted: string,
  localPath: string,
  defaultBranch: string | null,
  lastFetchedAt: number,
  lastAutoRefreshAt: number | null,
  hasSubmodules: boolean | null,
  lastSubmoduleSyncOk: boolean | null,
): RepoSeed {
  return {
    id,
    urlRedacted,
    localPath,
    defaultBranch,
    lastFetchedAt,
    lastAutoRefreshAt,
    hasSubmodules,
    lastSubmoduleSyncOk,
  }
}

// --- JS 语义镜像(与前端 lib/operations-filters.ts 逐行对齐) ---------------
type View = 'all' | 'referenced' | 'attention' | 'unused'
type Subs = 'all' | 'with' | 'without'
type Auto = 'all' | 'refreshed' | 'never'

function needsAttention(row: CachedRepo): boolean {
  return row.hasSubmodules === true && row.lastSubmoduleSyncOk === false
}
function jsFilter(
  items: CachedRepo[],
  f: { view: View; q: string; submodules: Subs; autoRefresh: Auto },
): CachedRepo[] {
  const query = f.q.trim().toLowerCase()
  return items.filter((row) => {
    if (f.view === 'referenced' && !(row.referencingTaskCount > 0)) return false
    if (f.view === 'attention' && !needsAttention(row)) return false
    if (f.view === 'unused' && row.referencingTaskCount !== 0) return false
    if (
      f.submodules !== 'all' &&
      (f.submodules === 'with' ? row.hasSubmodules !== true : row.hasSubmodules !== false)
    ) {
      return false
    }
    if (
      f.autoRefresh !== 'all' &&
      (f.autoRefresh === 'refreshed'
        ? row.lastAutoRefreshAt === null
        : row.lastAutoRefreshAt !== null)
    ) {
      return false
    }
    if (query === '') return true
    return [row.urlRedacted, row.localPath, row.defaultBranch].some(
      (v) => v?.toLowerCase().includes(query) === true,
    )
  })
}

describeEachProvider('RFC-311 T28 — listCachedReposPage oracle', (harness) => {
  let store: RepositoryWorkspaceStore
  beforeEach(async () => {
    store = composeRepositoryWorkspaceStore(harness.db, composeRepositoryWorkspacePorts(harness.db))
    await seed(harness.db)
  })

  test('every filter combination pages to the same ids/counts as the legacy JS pipeline', async () => {
    const full = await listCachedRepos(store)
    // canonical 全序:(lastFetchedAt DESC, id DESC)。旧管线对 tie 未定序,
    // oracle 端显式重排后对比。ISO 字符串比较与 epoch 数值比较同序。
    const reference = [...full].sort((a, b) =>
      a.lastFetchedAt === b.lastFetchedAt
        ? b.id.localeCompare(a.id)
        : b.lastFetchedAt.localeCompare(a.lastFetchedAt),
    )
    const views: View[] = ['all', 'referenced', 'attention', 'unused']
    const subs: Subs[] = ['all', 'with', 'without']
    const autos: Auto[] = ['all', 'refreshed', 'never']
    const queries = ['', 'gamma', 'DELTA', 'epsilon', 'zzz-no-match']
    let combos = 0
    for (const view of views) {
      for (const submodules of subs) {
        for (const autoRefresh of autos) {
          for (const q of queries) {
            combos += 1
            const expected = jsFilter(reference, { view, q, submodules, autoRefresh })
            const got: CachedRepo[] = []
            let cursor: string | undefined
            let facetsSeen: Record<string, number> | undefined
            for (let hop = 0; hop < 20; hop += 1) {
              const page = await listCachedReposPage(store, {
                view,
                q,
                submodules,
                autoRefresh,
                limit: 3,
                ...(cursor === undefined ? {} : { cursor }),
              })
              got.push(...page.items)
              facetsSeen = page.facets
              if (page.nextCursor === null) break
              cursor = page.nextCursor
            }
            const label = `${view}/${submodules}/${autoRefresh}/q=${q}`
            expect(
              got.map((x) => x.id),
              label,
            ).toEqual(expected.map((x) => x.id))
            expect(
              got.map((x) => x.referencingTaskCount),
              label,
            ).toEqual(expected.map((x) => x.referencingTaskCount))
            // facets 恒等于全量视角(不随过滤变化)。
            expect(facetsSeen, label).toEqual({
              all: full.length,
              referenced: full.filter((x) => x.referencingTaskCount > 0).length,
              attention: full.filter(needsAttention).length,
              unused: full.filter((x) => x.referencingTaskCount === 0).length,
            })
          }
        }
      }
    }
    expect(combos).toBe(180)
    // seed 的引用面预期本身也锁一遍(防 fixture 退化成全 0):
    const byId = new Map(full.map((x) => [x.id, x.referencingTaskCount]))
    expect(byId.get('r01')).toBe(3)
    expect(byId.get('r05')).toBe(1)
    expect(byId.get('r08')).toBe(1)
    expect(byId.get('r02')).toBe(0)
  })

  test('malformed cursor is rejected', async () => {
    await expect(listCachedReposPage(store, { cursor: 'not-a-cursor' })).rejects.toThrow(
      ValidationError,
    )
    await expect(listCachedReposPage(store, { cursor: '12.' })).rejects.toThrow(ValidationError)
  })
})

// RFC-359 AC-6 —— 本文件其余部分已跑双引擎；**只有这一块留单引擎**，因为它断言的东西
// 只在 SQLite 上存在，不是「还没迁」：
//   ① 判据文本是 `EXPLAIN QUERY PLAN` 的 detail 列（`idx_cached_repos_fetched_id` /
//      `TEMP B-TREE`）——PostgreSQL 的 `EXPLAIN` 输出是另一套词汇，同一条断言换引擎后
//      锁的不是同一件事；
//   ② 手写 SQL 用的是 SQLite 的位置占位符 `?`（PostgreSQL 是 `$1`），而实现门 P2-4 恰恰
//      要求用**绑定参数**看计划——字面量下看不出展开式的退化。
// 想给 PostgreSQL 补一条同类守卫，走 `harness.explain()`（它按引擎各自渲染计划并带真实
// 绑定参数），而不是把这两条改成双引擎。
describe('RFC-311 T28 — listCachedReposPage oracle (SQLite query plans)', () => {
  let db: DbClient
  beforeEach(async () => {
    db = createInMemoryDb()
    await seed(db)
  })
  afterEach(() => {
    db.$client.close()
  })

  // 实现门 P2-4:断点必须是行值比较——展开式在**绑定参数**下会退化成
  // MULTI-INDEX OR + TEMP B-TREE 全排序(字面量 EXPLAIN 看不出来,必须用 ?)。
  test('the cursor boundary keeps an ordered index seek under bound parameters', () => {
    const detail = rawRows<{ detail: string }>(
      db,
      sql.raw(
        `EXPLAIN QUERY PLAN SELECT * FROM cached_repos
             WHERE (last_fetched_at, id) < (?, ?)
             ORDER BY last_fetched_at DESC, id DESC LIMIT 4`,
      ),
    )
      .map((row) => row.detail)
      .join('\n')
    expect(detail).toContain('idx_cached_repos_fetched_id')
    expect(detail).not.toContain('TEMP B-TREE')
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'repositoryWorkspaceSqlStore.ts',
      ),
      'utf8',
    )
    // 源码守卫:任何人改回展开式都在这里红(plan 断言本身打的是手写 SQL,
    // 绑不到实现,见实现门 P2-9 的同类判据)。
    expect(src).toMatch(/lastFetchedAt\}, \$\{cachedRepos\.id\}\s*\) < \(/)
    expect(src).not.toMatch(/lastFetchedAt\} = \$\{query\.cursor\.lastFetchedAt\} and/)
  })

  test('page query drives the keyset index, not a full sort', () => {
    const detail = rawRows<{ detail: string }>(
      db,
      sql.raw(
        'EXPLAIN QUERY PLAN SELECT * FROM cached_repos ORDER BY last_fetched_at DESC, id DESC LIMIT 4',
      ),
    )
      .map((row) => row.detail)
      .join('\n')
    expect(detail).toContain('idx_cached_repos_fetched_id')
    expect(detail).not.toContain('TEMP B-TREE')
  })
})

describeEachProvider('RFC-311 T28 — /api/cached-repos C7 双形状', (harness) => {
  // Dispose this complete application before the outer harness resets its database.
  describe('complete application lifetime', () => {
    let db: PersistenceDb
    let app: Hono
    let application: ProviderHttpApplication | undefined
    let tmp: string | undefined
    let previousAppHome: string | undefined
    beforeEach(async () => {
      previousAppHome = process.env.AGENT_WORKFLOW_HOME
      application = undefined
      tmp = mkdtempSync(join(tmpdir(), 'aw-rfc311-repos-'))
      const appHome = join(tmp, 'home')
      mkdirSync(appHome, { recursive: true })
      scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
      db = harness.db
      await seed(db)
      application = await createProviderHttpApplication(harness, {
        token: TOKEN,
        configPath: join(tmp, 'config.json'),
        opencodeVersion: '1.14.25',
        dbVersion: 17,
        appHome,
      })
      app = application.app
    })
    afterEach(async () => {
      try {
        await application?.dispose()
      } finally {
        if (previousAppHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
        else scopedEnv.set('AGENT_WORKFLOW_HOME', previousAppHome)
        if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true })
      }
    })

    async function get(path: string): Promise<Response> {
      return app.request(path, { headers: { Authorization: `Bearer ${TOKEN}` } })
    }

    test('no-arg call keeps the legacy full `{items}` shape (C7)', async () => {
      const res = await get('/api/cached-repos')
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(Array.isArray(body.items)).toBe(true)
      expect((body.items as unknown[]).length).toBe(12)
      expect('nextCursor' in body).toBe(false)
      expect('facets' in body).toBe(false)
    })

    test('any paging param switches to the `{items, nextCursor, facets}` envelope', async () => {
      const res = await get('/api/cached-repos?limit=5')
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        items: Array<{ id: string }>
        nextCursor: string | null
        facets: Record<string, number>
      }
      expect(body.items.length).toBe(5)
      expect(typeof body.nextCursor).toBe('string')
      expect(body.facets.all).toBe(12)
      const res2 = await get(
        `/api/cached-repos?limit=5&cursor=${encodeURIComponent(body.nextCursor!)}`,
      )
      const body2 = (await res2.json()) as { items: Array<{ id: string }> }
      expect(body2.items[0]?.id).not.toBe(body.items[0]?.id)
    })

    test('empty-string params are treated as absent (C7 stays intact for `?q=`)', async () => {
      // 外部脚本拼出的空值不得把全量兼容面悄悄换成分页首页。
      const res = await get('/api/cached-repos?q=&limit=')
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect((body.items as unknown[]).length).toBe(12)
      expect('nextCursor' in body).toBe(false)
    })

    // 实现门 P0-3(变异 #17:路由把 ?submodules / ?auto_refresh 原地丢弃,25 个
    // 用例全绿)——180 组 oracle 打的是 service 函数,HTTP 层的参数接线此前只锁了
    // limit/cursor/view。过滤已全部下推服务端,这里漏一个就等于「用户点了筛选、
    // 后端当没看见」。
    test('every filter parameter is actually wired through the route', async () => {
      const all = (await (await get('/api/cached-repos?limit=100')).json()) as {
        items: Array<{ id: string }>
      }
      expect(all.items).toHaveLength(12)

      const withSubs = (await (
        await get('/api/cached-repos?limit=100&submodules=with')
      ).json()) as {
        items: Array<{ id: string; hasSubmodules: boolean | null }>
      }
      expect(withSubs.items.length).toBeGreaterThan(0)
      expect(withSubs.items.length).toBeLessThan(12)
      expect(withSubs.items.every((r) => r.hasSubmodules === true)).toBe(true)

      const never = (await (
        await get('/api/cached-repos?limit=100&auto_refresh=never')
      ).json()) as {
        items: Array<{ lastAutoRefreshAt: string | null }>
      }
      expect(never.items.length).toBeGreaterThan(0)
      expect(never.items.length).toBeLessThan(12)
      expect(never.items.every((r) => r.lastAutoRefreshAt === null)).toBe(true)

      const searched = (await (await get('/api/cached-repos?limit=100&q=gamma')).json()) as {
        items: Array<{ id: string }>
      }
      expect(searched.items.map((r) => r.id).sort()).toEqual(['r01', 'r08'])

      const attention = (await (
        await get('/api/cached-repos?limit=100&view=attention')
      ).json()) as {
        items: Array<{ id: string }>
      }
      expect(attention.items.length).toBeGreaterThan(0)
      expect(attention.items.length).toBeLessThan(12)
    })

    test('invalid enum values are rejected with 422', async () => {
      expect((await get('/api/cached-repos?view=bogus')).status).toBe(422)
      expect((await get('/api/cached-repos?limit=0')).status).toBe(422)
      expect((await get('/api/cached-repos?limit=999')).status).toBe(422)
      expect((await get('/api/cached-repos?cursor=broken')).status).toBe(422)
    })

    // RFC-311 G4 —— facets 与 scheduled 引用集是**每页都要付的全量成本**(前者三条
    // count、其中 referenced 每行两次 EXISTS;后者全表扫 scheduled_tasks 并对 JSON
    // 跑正则),而两者都与过滤无关、恒为全量视角。加了短 TTL 缓存后,这条锁两件事:
    // ①TTL 内确实走缓存(否则加了等于没加);②写路径显式失效,本进程自己的写不会被
    // 自己的缓存挡住(否则用户删了仓、计数还挂着旧值,像"没删掉")。
    test('facets are served from a short-TTL cache that write paths invalidate', async () => {
      const first = (await (await get('/api/cached-repos?limit=1')).json()) as {
        facets: { all: number }
      }
      expect(first.facets.all).toBe(12)

      // 绕过写路径(不触发失效)直接插一行:TTL 内应仍看到旧计数。
      await rawExec(
        db,
        sql.raw(`INSERT INTO cached_repos (id, url_hash, url_redacted, local_path, last_fetched_at, created_at)
               VALUES ('r99', 'hash-r99', 'git@github.com:acme/late.git', '/repos/late', ${T0}, ${T0})`),
      )
      const cached = (await (await get('/api/cached-repos?limit=1')).json()) as {
        facets: { all: number }
      }
      expect(cached.facets.all, 'TTL 内应命中缓存').toBe(12)

      // RFC-548: a write through any store on this database retires the app store's cached facets.
      composeRepositoryWorkspaceStore(
        db,
        composeRepositoryWorkspacePorts(db),
      ).invalidateCachedRepoFacets()
      const fresh = (await (await get('/api/cached-repos?limit=1')).json()) as {
        facets: { all: number }
      }
      expect(fresh.facets.all, '失效后必须重算').toBe(13)
    })
  })
})
