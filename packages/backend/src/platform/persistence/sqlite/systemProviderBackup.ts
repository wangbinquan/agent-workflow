// RFC-311 / RFC-349 — the off-thread SQLite mechanisms of a backup: `VACUUM INTO` and `PRAGMA quick_check` on a worker
// thread (main-thread fallback). RFC-716: the backup use case that used to live here (`createBackup`) moved to System
// Operations (`modules/system-operations/infrastructure/local/sqliteBackupSnapshot.ts` + the backup publication);
// this file keeps the neutral mechanisms (also used by the provider-move safety backup).

import type { Database } from 'bun:sqlite'
import { join } from 'node:path'
import type { FileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import { readDatabaseGeneration } from '@/platform/persistence/generationStore'
import { quickCheckSqlite } from './systemBackupVacuum'
import { createLogger } from '@/platform/logging/logger'

const log = createLogger('backup')

declare const AW_COMPILED_BUILD: boolean | undefined

const BACKUP_VACUUM_WORKER_ENTRY =
  typeof AW_COMPILED_BUILD === 'boolean' && AW_COMPILED_BUILD
    ? './platform/persistence/sqlite/backupVacuumWorker.ts'
    : new URL('./backupVacuumWorker.ts', import.meta.url).href

/** RFC-311 — see backupVacuumWorker.ts: the copy runs off-thread so the
 *  daemon's synchronous connection keeps serving during a backup.
 *
 *  实现门 P0-1:`bun build --compile` 只打包 `mainEntry` 这一个入口,worker 文件
 *  既不是入口也不被 bundler 追踪,于是**发布版单二进制里 worker 必然
 *  ModuleNotFound**——备份能力在所有 release 上归零(dev 下 `bun run` 直接解析
 *  `.ts` 所以测试全绿,二进制 smoke 只跑 `version`)。两道修:①构建脚本把 worker
 *  加为额外入口(见 scripts/build-binary.ts 的 WORKER_ENTRIES);②这里对**任何**
 *  worker 失败都回落到同线程 VACUUM INTO——丢的只是「不冻结主线程」这个优化,
 *  绝不丢备份本身。 */
function runBackupWorker(request: unknown, label: string): Promise<void> {
  const worker = new Worker(BACKUP_VACUUM_WORKER_ENTRY)
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const settle = (fn: () => void): void => {
      worker.terminate()
      fn()
    }
    worker.onmessage = (event: MessageEvent<{ ok: boolean; error?: string }>) => {
      if (event.data.ok) settle(() => resolvePromise())
      else settle(() => rejectPromise(new Error(`backup ${label} failed: ${event.data.error}`)))
    }
    worker.onerror = (event) => {
      settle(() => rejectPromise(new Error(`backup ${label} worker error: ${event.message}`)))
    }
    worker.postMessage(request)
  })
}

function vacuumIntoWorker(dbPath: string, dest: string): Promise<void> {
  return runBackupWorker({ dbPath, dest }, 'vacuum')
}

/* RFC-311 实现门 P0-2:备份的只读快照会在库上持续 30–90 秒,而 C5 把 WAL
 *  checkpoint 循环改成了默认开——`PRAGMA wal_checkpoint(TRUNCATE)` 撞上活跃
 *  reader 时会调 busy handler 并**阻塞整个 busy_timeout(本仓 5 秒)**,而它跑在
 *  daemon 的同步主连接上,这 5 秒里全站冻结。也就是 §6.6 要消灭的那件事被本 RFC
 *  的另一半重新引入了。计数器让 checkpoint 循环在快照期间跳过这一拍。
 *  RFC-539:计数器是被快照的那个库的(句柄上下文的 `fileSnapshots`),两个快照函数收它,
 *  `createBackup` 取 `opts.db` 的那一份。 */

/**
 * RFC-349 —— `PRAGMA quick_check` 也走 worker。
 *
 * 它要把整个多 GB 文件读一遍（本机 4.2GB 实测 4.4 秒）且 bun:sqlite 是同步的，
 * 留在主线程上就是全站冻结这么久。一次数据库迁移的安全备份原本要跑两遍
 * （临时文件一遍、改名后的目标一遍），本机全量取证实测 daemon 事件循环停顿 18.1 秒、
 * 托管 Linux 上 11.1 秒，期间 100 个客户端的 status 轮询集体超时。
 *
 * 回落规则与 `vacuumIntoOffThread` 一致（RFC-311 P0-2）：worker 起不来就在主线程上
 * 跑同一条校验——丢的只是「不冻结主线程」这个优化，**校验本身绝不能没**。
 */
export async function quickCheckOffThread(
  dbPath: string,
  snapshots: FileSnapshotTracker,
): Promise<{ offThread: boolean }> {
  return await snapshots.track(async () => {
    try {
      await runBackupWorker({ quickCheckPath: dbPath }, 'quick-check')
      return { offThread: true }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('backup quick-check failed:'))
        throw error
      log.warn('backup quick-check worker unavailable; falling back to the main thread', {
        error: error instanceof Error ? error.message : String(error),
      })
      quickCheckSqlite({ dbPath })
      return { offThread: false }
    }
  })
}

export async function vacuumIntoOffThread(
  sqlite: Pick<Database, 'exec'>,
  dbPath: string,
  dest: string,
  snapshots: FileSnapshotTracker,
): Promise<{ offThread: boolean }> {
  return await snapshots.track(() => vacuumIntoOffThreadInner(sqlite, dbPath, dest))
}

async function vacuumIntoOffThreadInner(
  sqlite: Pick<Database, 'exec'>,
  dbPath: string,
  dest: string,
): Promise<{ offThread: boolean }> {
  try {
    await vacuumIntoWorker(dbPath, dest)
    return { offThread: true }
  } catch (error) {
    // 回落必须是**能力等价**的:同一条 VACUUM INTO,只是跑在主连接上。
    log.warn('backup vacuum worker unavailable; falling back to the main thread', {
      error: error instanceof Error ? error.message : String(error),
    })
    sqlite.exec(`VACUUM INTO '${dest.replaceAll("'", "''")}'`)
    return { offThread: false }
  }
}

/**
 * The live SQLite generation a backup snapshots (RFC-716: the brand check stays in this SQLite layer; the System
 * Operations adapter only calls it).
 */
export function readLiveSqliteGeneration(
  appHome: string,
  expectedSchemaDigest: string,
): ReturnType<typeof readDatabaseGeneration> {
  const generation = readDatabaseGeneration({
    pointerPath: join(appHome, 'database-generation.json'),
    migrationsDir: join(appHome, 'database-migrations'),
    expectedSchemaDigest,
  })
  if (generation.payload.provider !== 'sqlite')
    throw new Error('backup: the SQLite adapter cannot snapshot a live PostgreSQL generation')
  return generation
}
