// RFC-311 T20 —— `agent-workflow db compact`：停机回收 DB 内部空洞。
//
// 删除大批行（事件归档、保留期清理、终态任务归档）之后，那些页留在文件里不还给
// 文件系统；只有 VACUUM 能收回它，而 VACUUM 会持写锁重写整个库：几 GB 的库上是
// 分钟级，跑在 daemon 的单条同步连接上等于全站冻结那么久。所以这条**只提供 CLI、
// 只在 daemon 停止时执行**，不做「设置页一键」——一键会让用户在不知情的情况下把
// 生产冻住。
//
// 与 `backup`/`restore` 同一条闸门：先看 PID 文件，daemon 在跑就拒绝并告诉用户
// 先 `agent-workflow stop`。压缩本身由 bootstrap 交入（`compactDatabase`，机制在
// `platform/persistence/offlineCompaction.ts`）；本处理器只管闸门与回执。

import type { OfflineCompaction } from '@/platform/persistence/offlineCompaction'
import { readLivePidFromLock } from '@/platform/execution/local/daemonLock'
import { Paths } from '@/platform/configuration/installationPaths'

export interface DbCompactResult {
  status: 'ok' | 'daemon-running' | 'no-db'
  output: string
}

function mib(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

export async function dbCompactCommand(
  compactDatabase: () => Promise<OfflineCompaction>,
): Promise<DbCompactResult> {
  const pid = readLivePidFromLock(Paths.lock)
  if (pid !== null) {
    return {
      status: 'daemon-running',
      output:
        `daemon is running (pid ${pid}) — VACUUM rewrites the whole database while holding\n` +
        `the write lock, which would freeze every request for the duration.\n` +
        `Stop it first:  agent-workflow stop\n`,
    }
  }
  const result = await compactDatabase()
  switch (result.kind) {
    case 'no-database':
      return { status: 'no-db', output: `no database at ${result.path}\n` }
    case 'not-supported':
      return { status: 'ok', output: result.explanation }
    case 'compacted':
      return {
        status: 'ok',
        output:
          `compacted ${result.path}\n` +
          `  reported reclaimable: ${mib(result.freePages * result.pageSize)} (${result.freePages} free pages × ${result.pageSize}B)\n` +
          `  file size: ${mib(result.bytesBefore)} → ${mib(result.bytesAfter)} (freed ${mib(Math.max(0, result.bytesBefore - result.bytesAfter))})\n` +
          `  took ${(result.elapsedMs / 1000).toFixed(1)}s\n`,
      }
  }
}
