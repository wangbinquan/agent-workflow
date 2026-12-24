// RFC-350 —— 不活跃超时收割的装配出口（bootstrap 唯一入口）。
//
// `cancelTask` 由调用方注入。RFC-359 AC-1（第 11 刀）之后两个 daemon 传的是**同一份**取消
// 实现（`composeTaskCancellation(db).cancel`）——SQLite 那侧原本是懒 import `services/task.ts`
// 的 legacy 桥，实现搬进本模块后那层顾虑消失，改回普通静态装配。这里仍**不伪造任何 provider
// 兜底**——RFC-349 的准入纪律。

import type {
  TaskIdleTimeoutOperations,
  TaskIdleTimeoutPersistence,
} from '../application/ports/taskIdleTimeoutPersistence'

export { runTaskIdleTimeoutSweep } from '../application/taskIdleTimeoutReaper'
// RFC-359 W4-B1：实现只有一份，两个 provider 共用。
export { createTaskIdleTimeoutPersistence } from '../infrastructure/taskIdleTimeoutPersistence'
export { killIdleRunProcessTree } from '../infrastructure/idleRunProcessTree'
export type { TaskIdleTimeoutOperations } from '../application/ports/taskIdleTimeoutPersistence'

/** 把 persistence、注入的 cancelTask 与进程终止组装成收割器要的 operations。守护进程交 `killIdleRunProcessTree`。 */
export function composeTaskIdleTimeoutOperations(input: {
  readonly persistence: TaskIdleTimeoutPersistence
  readonly cancelTask: TaskIdleTimeoutOperations['cancelTask']
  readonly killRunProcessTree: TaskIdleTimeoutOperations['killRunProcessTree']
}): TaskIdleTimeoutOperations {
  return Object.freeze({
    persistence: input.persistence,
    cancelTask: input.cancelTask,
    killRunProcessTree: input.killRunProcessTree,
  })
}
