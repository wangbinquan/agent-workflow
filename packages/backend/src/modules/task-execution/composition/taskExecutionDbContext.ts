import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  currentTaskExecutionContext as currentProviderTaskExecutionContext,
  type TaskExecutionContext,
} from '../application/taskExecutionContext'

/**
 * 带着数据库句柄的执行上下文。这份「兼容上下文」只是把 db 原样别在 `legacyConnection` /
 * `compatibility` 上给旧调用方取用（由 `infrastructure/taskDriverLifecycle.ts` 挂上）。
 */
export interface TaskExecutionDbContext extends TaskExecutionContext {
  readonly db: PersistenceDb
}

export function currentTaskExecutionContext(
  expectedTaskId?: string,
): TaskExecutionDbContext | undefined {
  const context = currentProviderTaskExecutionContext(expectedTaskId)
  if (context === undefined || context.legacyConnection === undefined) return undefined
  return context as TaskExecutionDbContext
}
