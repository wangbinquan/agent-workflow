import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  currentTaskExecutionContext as currentProviderTaskExecutionContext,
  type TaskExecutionContext,
} from '../application/taskExecutionContext'

/**
 * RFC-359 AC-6：`db` 放宽到中立客户端。这份「兼容上下文」只是把 db 原样别在 `legacyConnection` /
 * `compatibility` 上给旧调用方取用（由 `infrastructure/taskDriverLifecycle.ts` 挂上）。名字里的 Sqlite
 * 暂留——它是 `rfc349-provider-cutover` 账本里那条边的键，改名要连账本一起动。
 */
export interface SqliteTaskExecutionContext extends TaskExecutionContext {
  readonly db: PersistenceDb
}

export function currentTaskExecutionContext(
  expectedTaskId?: string,
): SqliteTaskExecutionContext | undefined {
  const context = currentProviderTaskExecutionContext(expectedTaskId)
  if (context === undefined || context.legacyConnection === undefined) return undefined
  return context as SqliteTaskExecutionContext
}
