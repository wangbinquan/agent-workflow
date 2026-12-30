// RFC-210 T38-T42 — 后台定时刷新缓存仓 + submodule。
//
// 为什么这条测试存在：
//
// 缓存镜像此前只在两个时刻前进——起任务时的 warm fetch，或用户手点 Refresh。
// 一个一周没被起过任务的仓就是一周陈旧的，它的子仓同样。
//
// 锁两件事：
//  1. **选仓条件**。既要「该刷了」（从未自动刷过，或上次自动刷早于一个周期），
//     也要「最近还有人用」（last_fetched_at 在 onlyRecentDays 内）。第二条是防
//     网络风暴的：机器上常年累积一堆一次性实验留下的镜像，永远重新 fetch 它们
//     对谁都没好处。
//  2. **`last_auto_refresh_at` 与 `last_fetched_at` 分开**。后者会被起任务的
//     warm fetch 推进，若复用它做节流判据，任务频繁的仓就永远不会被后台刷到、
//     而这恰恰应该是无所谓的；反过来判据也会被任务流量污染。
//
// 循环本身遵循仓里既定样板（eventsArchive / gc）：{stop} 句柄、重入保护、
// 每 tick 读一次 config、错误只记日志不抛——后台刷新绝不能把 daemon 拖挂。
//
// RFC-747：选仓多答一份“还没到期、自上次自动刷新后也没有人手动取过”的仓，它们上次失败的事仍然算数；一轮怎么结束的报给守护进程。

import { recordRounds, uncheckedRounds } from './helpers/jobOutcomes'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { rawExec, rawRows } from '@/platform/persistence/queryHelpers'
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  DEFAULT_ONLY_RECENT_DAYS,
  DEFAULT_REFRESH_INTERVAL_MS,
  refreshDueRepos,
  selectDueRepos,
  startConfiguredSubmoduleRefreshLoop,
} from '@/modules/source-control/infrastructure/local/repositoryMirrorAutoRefresh'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '@/modules/source-control/infrastructure/repositoryWorkspaceStore'

const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000

async function seed(
  db: PersistenceDb,
  rows: Array<{ id: string; fetchedAt: number; autoRefreshAt: number | null }>,
): Promise<void> {
  for (const r of rows) {
    const { cachedRepos } = tablesOf(db)
    await rawExec(
      db,
      sql`
      INSERT INTO ${cachedRepos} (id, url_hash, url_redacted, local_path,
        last_fetched_at, created_at, last_auto_refresh_at)
      VALUES (${r.id}, ${r.id}, ${'https://x/' + r.id}, ${'/tmp/' + r.id},
        ${r.fetchedAt}, 0, ${r.autoRefreshAt})
    `,
    )
  }
}

describeEachProvider('RFC-210 background refresh — repo selection', (harness) => {
  test('picks repos never auto-refreshed, skips ones refreshed within the interval', async () => {
    const db = harness.db
    await seed(db, [
      { id: 'never', fetchedAt: NOW - DAY, autoRefreshAt: null },
      { id: 'stale', fetchedAt: NOW - DAY, autoRefreshAt: NOW - 12 * 60 * 60 * 1000 },
      { id: 'fresh', fetchedAt: NOW - DAY, autoRefreshAt: NOW - 60_000 },
      // Refreshed by hand since the loop last tried it.
      { id: 'by-hand', fetchedAt: NOW - 1_000, autoRefreshAt: NOW - 60_000 },
    ])
    const { due, waiting } = await selectDueRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        now: NOW,
        intervalMs: DEFAULT_REFRESH_INTERVAL_MS,
        onlyRecentDays: DEFAULT_ONLY_RECENT_DAYS,
      },
    )
    expect(due.map((r) => r.id).sort()).toEqual(['never', 'stale'])
    // RFC-747: what the loop failed at last time still holds only for a repository nobody has fetched since.
    expect(waiting.map((r) => r.id)).toEqual(['fresh'])
  })

  test('skips repos nobody has used lately, however stale they are', async () => {
    const db = harness.db
    await seed(db, [
      { id: 'recent', fetchedAt: NOW - 5 * DAY, autoRefreshAt: null },
      // Untouched for a year: refreshing it forever serves nobody.
      { id: 'abandoned', fetchedAt: NOW - 365 * DAY, autoRefreshAt: null },
      // The loop kept it fresh until a minute ago: what it failed at there is over too.
      { id: 'just-abandoned', fetchedAt: NOW - 31 * DAY, autoRefreshAt: NOW - 60_000 },
    ])
    const { due, waiting } = await selectDueRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        now: NOW,
        intervalMs: DEFAULT_REFRESH_INTERVAL_MS,
        onlyRecentDays: DEFAULT_ONLY_RECENT_DAYS,
      },
    )
    expect(due.map((r) => r.id)).toEqual(['recent'])
    expect(waiting).toEqual([])
  })

  test('the recency window is configurable', async () => {
    const db = harness.db
    await seed(db, [{ id: 'r', fetchedAt: NOW - 40 * DAY, autoRefreshAt: null }])
    const narrow = await selectDueRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        now: NOW,
        intervalMs: DEFAULT_REFRESH_INTERVAL_MS,
        onlyRecentDays: 30,
      },
    )
    expect(narrow.due).toHaveLength(0)
    const wide = await selectDueRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        now: NOW,
        intervalMs: DEFAULT_REFRESH_INTERVAL_MS,
        onlyRecentDays: 90,
      },
    )
    expect(wide.due).toHaveLength(1)
  })
})

describeEachProvider('RFC-210 background refresh — tick behaviour', (harness) => {
  test('disabled config makes the tick a no-op that touches nothing', async () => {
    const db = harness.db
    await seed(db, [{ id: 'r', fetchedAt: NOW - DAY, autoRefreshAt: null }])
    const rounds = recordRounds()
    const res = await refreshDueRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        submoduleAutoRefresh: { enabled: false },
      },
      rounds,
    )
    expect(res).toEqual({ refreshed: 0, failed: 0 })
    // Switched off, the job fails at nothing any more.
    expect(rounds.reports).toEqual(['ended'])
    const { cachedRepos } = tablesOf(db)
    const row = (await rawRows(
      db,
      sql`SELECT last_auto_refresh_at AS a FROM ${cachedRepos} WHERE id='r'`,
    )) as Array<{ a: number | null }>
    expect(row[0]?.a).toBeNull()
  })

  test('a repo whose local path is gone is counted failed, not thrown', async () => {
    // refreshCachedRepo raises repo-cache-corrupt for a missing cache dir. One
    // broken repo must not abort the whole sweep.
    const db = harness.db
    // Both times are now: `refreshDueRepos` reads the clock.
    const now = Date.now()
    await seed(db, [
      { id: 'gone', fetchedAt: now - DAY, autoRefreshAt: null },
      { id: 'waiting', fetchedAt: now - DAY, autoRefreshAt: now - 60_000 },
    ])
    const rounds = recordRounds()
    const res = await refreshDueRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        submoduleAutoRefresh: { enabled: true },
      },
      rounds,
    )
    expect(res.failed).toBe(1)
    expect(res.refreshed).toBe(0)
    // RFC-747: the administrator reads which repository it is, and one that was not due keeps what it failed at.
    expect(rounds.reports).toEqual([
      expect.stringMatching(/^https:\/\/x\/gone failed: /),
      'ended, open: https://x/waiting',
    ])
    const { cachedRepos } = tablesOf(db)
    // Still stamped, so a permanently broken repo cannot spin every tick.
    const row = (await rawRows(
      db,
      sql`SELECT last_auto_refresh_at AS a FROM ${cachedRepos} WHERE id='gone'`,
    )) as Array<{ a: number | null }>
    expect(row[0]?.a).not.toBeNull()
  })

  test('nothing due ⟹ no writes at all', async () => {
    const db = harness.db
    await seed(db, [{ id: 'fresh', fetchedAt: NOW - DAY, autoRefreshAt: Date.now() }])
    const res = await refreshDueRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        submoduleAutoRefresh: { enabled: true },
      },
      uncheckedRounds(),
    )
    expect(res).toEqual({ refreshed: 0, failed: 0 })
  })
})

describeEachProvider('RFC-210 background refresh — loop contract', (harness) => {
  test('returns a stop handle and does not fire synchronously', async () => {
    const db = harness.db
    let ticks = 0
    const loop = await startConfiguredSubmoduleRefreshLoop(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        read: () => {
          ticks += 1
          return { submoduleAutoRefresh: { enabled: false } }
        },
      },
      uncheckedRounds(),
      50,
    )
    try {
      expect(ticks).toBe(0) // no eager first run — matches gc/eventsArchive
      await new Promise((r) => setTimeout(r, 120))
      expect(ticks).toBeGreaterThan(0)
    } finally {
      loop.stop()
    }
    const after = ticks
    await new Promise((r) => setTimeout(r, 120))
    expect(ticks).toBe(after) // stop() really stops it
  })

  test('reconfigure applies the current enabled state without restarting', async () => {
    const db = harness.db
    let ticks = 0
    let enabled = true
    const loop = await startConfiguredSubmoduleRefreshLoop(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      {
        read: () => {
          ticks += 1
          return {
            submoduleAutoRefresh: { enabled, intervalMs: 20, onlyRecentDays: 30 },
          }
        },
      },
      uncheckedRounds(),
      20,
    )
    try {
      await new Promise((r) => setTimeout(r, 55))
      expect(ticks).toBeGreaterThan(0)

      enabled = false
      expect(await loop.reconfigure()).toBe(true)
      const afterDisable = ticks
      await new Promise((r) => setTimeout(r, 55))
      expect(ticks).toBe(afterDisable)
    } finally {
      loop.stop()
    }
  })
})
