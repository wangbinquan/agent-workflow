/**
 * RFC-395 II-pre：跨工作区参与者共享的进程内物化租约。
 * 物化开始前登记，任务提交或清理结束后释放；维护扫描据此跳过在制目录。
 * 这里只存进程状态，不依赖业务上下文、数据库或文件系统。
 *
 * RFC-710（RFC-294 S20，platform/workspace）：租约挡的是应用 home 下的物化目录，提供方切换的源与候选共用同一个 home，
 * 所以由部署配置每个进程造一份（宿主状态组 `hostState.materializingSpaces`），交给会话的维护快照、应用的工作区准备与
 * source-control 的物化；分别组合的配置各用各的。维护 Worker 只认准入时的快照；跨进程由持久的准备日志与终态维护认领决定。
 */
export interface MaterializingSpace {
  readonly dir: string
  readonly startedAt: number
}

/** Task id → the lease taken before its materialization (the maintenance scan reads only the keys). */
export type MaterializingSpaces = Map<string, MaterializingSpace>

export function createMaterializingSpaces(): MaterializingSpaces {
  return new Map<string, MaterializingSpace>()
}
