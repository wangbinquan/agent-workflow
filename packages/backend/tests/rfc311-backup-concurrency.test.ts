// RFC-311 §6.6 —— 「备份进行中，task-operations catalog 仍然快」。
//
// 这条验收此前**结构成立但零测试**（bench-results §G4 如实记账过），而它恰恰是本
// RFC 自己一度重新引入的形态：C5 把 WAL checkpoint 循环改成默认开，
// `PRAGMA wal_checkpoint(TRUNCATE)` 撞上备份的活跃 reader 时会阻塞满 busy_timeout
// （实测 5310ms），且跑在 daemon 的**同步主连接**上——那 5 秒整站冻结，正是 §6.6
// 要消灭的事。修复（快照期间 checkpoint 让路 + VACUUM INTO 移出主线程）落在实现门
// 里，但没有护栏：没有测试的话，下一个人把「快照在途」这层判断删掉
// 不会有任何信号。RFC-539：在途计数是被快照的那个库的（`fileSnapshotTrackerOf(db)`）。
// RFC-735：判断它的是维护服务的那一拍（排不排 Worker 的 `walCheckpoint` 作业），这里就驱动那一拍。
//
// 本文件锁三件事：
//   1. 快照进行中时 checkpoint 那一拍**跳过**而不是去撞快照的 reader；
//   2. 快照期间照常取页，且耗时不被快照拖住（真做一次 VACUUM INTO 计时）；
//   3. 快照结束后 checkpoint 恢复正常执行（让路是临时的，不是永久关闭）。

import { taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { fileSnapshotTrackerOf } from '@/platform/persistence/fileSnapshots'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildActor, type Actor } from './helpers/auth/actor'
import { openDb } from './helpers/sqliteDatabase'
import { vacuumIntoOffThread } from '../src/platform/persistence/sqlite/systemProviderBackup'
import { startCheckpointBeat } from './helpers/maintenanceCheckpointBeat'
import { withScopedSpy } from './helpers/scopedSpy'
import { listTaskOperationsPage } from './helpers/taskListPage'

function admin(): Actor {
  return buildActor({
    user: { id: 'admin', username: 'admin', displayName: 'admin', role: 'admin', status: 'active' },
    source: 'session',
  })
}

describe('RFC-311 §6.6 — a running backup must not freeze the task list', () => {
  // 墙钟预算（2026-11-02 CI 实测补，128e439d7 backend shard 16/44）：本例先顺序插 400 行再做一次离线程
  // VACUUM INTO 快照，此前四次运行 1.7～2.5s，这一次以 5013ms 越过 bun 默认 5s（同一分片总耗时反而比上一提交
  // 低约两成）。承重断言是快照期间取页 < 2s（②），整例预算放宽不削弱它；显式预算=墙钟允许量，不是对变慢的容忍。
  test('checkpoint yields during a snapshot, the page still answers, and checkpoint resumes after', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aw-rfc311-backup-'))
    try {
      const dbPath = join(home, 'db.sqlite')
      const db = openDb({ path: dbPath })
      const snapshots = fileSnapshotTrackerOf(db)
      const { users } = tablesOf(db)
      await insertOne(db, users, {
        id: 'admin',
        username: 'admin',
        displayName: 'admin',
        role: 'admin',
        createdAt: 1,
        updatedAt: 1,
      })
      await workflowFixture(db, { id: 'wf1', name: 'wf', definition: '{}' })
      // 够多的行，让 VACUUM INTO 真的要干活（而不是瞬间返回）。
      for (let i = 0; i < 400; i += 1) {
        await taskFixture(db, {
          id: `t${String(i).padStart(4, '0')}`,
          name: `task ${i}`,
          workflowId: 'wf1',
          workflowSnapshot: '{}',
          repoPath: '/tmp/never-read',
          worktreePath: '/tmp/never-read',
          baseBranch: 'main',
          branch: `agent-workflow/t${i}`,
          status: i % 3 === 0 ? 'running' : 'done',
          inputs: '{}',
          startedAt: 1_000 + i,
          finishedAt: i % 3 === 0 ? null : 2_000 + i,
          runningMs: 0,
          ownerUserId: 'admin',
          launchOrigin: 'manual',
          branchStartedAt: 1_000 + i,
          rootTaskId: `t${String(i).padStart(4, '0')}`,
        })
      }

      const checkpoints = await withScopedSpy((spies) =>
        startCheckpointBeat(snapshots.inFlight, spies),
      )
      expect(snapshots.inFlight()).toBe(false)
      expect(await checkpoints.look()).toBe('queued')

      // 真做一次快照，并在**快照进行中**打页面 + 打 checkpoint。
      const sqlite = new Database(dbPath)
      const dest = join(home, 'snapshot.sqlite')
      let duringSnapshot: { tick: string; pageMs: number; items: number } | null = null
      const snapshot = vacuumIntoOffThread(sqlite, dbPath, dest, snapshots).finally(() => {
        sqlite.close()
      })
      // 快照期间(计数器 >0)取一次页并给 checkpoint 一拍。
      while (!snapshots.inFlight()) await new Promise((r) => setTimeout(r, 1))
      const tick = await checkpoints.look()
      const t0 = performance.now()
      const page = await listTaskOperationsPage(db, admin(), { limit: '50' })
      const pageMs = performance.now() - t0
      duringSnapshot = { tick, pageMs, items: page.items.length }
      await snapshot

      // ① checkpoint 让路而不是阻塞满 busy_timeout。
      expect(duringSnapshot.tick).toBe('skipped')
      // ② 页面照常回答，且没有被快照拖住(阻塞形态是秒级；这里给 2s 的宽裕上限,
      //    它抓的是「冻结」而不是「慢一点」)。
      expect(duringSnapshot.items).toBe(50)
      expect(duringSnapshot.pageMs).toBeLessThan(2_000)
      // ③ 让路是临时的:快照结束后 checkpoint 必须恢复执行。
      expect(snapshots.inFlight()).toBe(false)
      expect(await checkpoints.look()).toBe('queued')
      await checkpoints.stop()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 20_000)
})
