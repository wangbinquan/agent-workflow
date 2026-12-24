// RFC-359 W58 —— 工作流同步预览的两条判据：两个 provider 必须给同一个答案。
//
// 为什么这条测试存在（`rfc109-sync-route` 迁成双引擎当天红出来的两条）：
//
// ① **内置工作流**。SQLite 侧 `computeWorkflowSyncPreview` 一上来就看 `workflow.builtin`，
//    回 `builtin-workflow`——RFC-104 下内置工作流永远不能被手动 sync，前端据此隐藏同步横幅
//    （Codex impl-gate F4）。PostgreSQL 侧压根不看这一列，而它装载工作流走的是**可启动性**
//    授权，内置工作流在那里就被挡下，异常被兜成 `workflow-deleted`：横幅上写的是「工作流已被
//    删除」，而工作流好端端地在那儿。
//
// ② **可同步与否**。SQLite 侧看的是**持久化**的任务状态（`allowedFromForTaskEvent`）与工作树；
//    PostgreSQL 侧看的是**进程内**活跃表 `activity.isActive`。于是一个持久化状态就是 `running`
//    的任务——守护进程刚重启、或任务由另一个进程在跑——在 PG 上预览成 `syncable: true`，而真
//    点下去，`syncWorkflow` 用的又是状态判据，稳定 409 `task-not-syncable`。
//
// 两条判据现在都只有一份实现，在 `domain/workflowSyncPreview.ts`。行为面的双引擎覆盖在
// `rfc109-sync-route.test.ts`；这里锁纯函数契约与「不许再各写一份」。

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Task } from '@agent-workflow/shared'

import {
  builtinWorkflowSyncPreview,
  notSyncableWorkflowPreview,
  workflowSyncGateReason,
} from '@/modules/task-execution/domain/workflowSyncPreview'

const TASK = {
  workflowId: 'wf-1',
  workflowName: 'wf',
  workflowVersion: 1,
} as unknown as Task

describe('RFC-359 W58 —— 可同步判据（纯函数）', () => {
  test('终态任务 + 工作树在 ⇒ ok', () => {
    expect(workflowSyncGateReason({ status: 'failed', worktreeMissing: false })).toBe('ok')
    expect(workflowSyncGateReason({ status: 'done', worktreeMissing: false })).toBe('ok')
  })

  test('非终态任务 ⇒ task-active（判据是**持久化状态**，不是进程内活跃表）', () => {
    expect(workflowSyncGateReason({ status: 'running', worktreeMissing: false })).toBe(
      'task-active',
    )
    expect(workflowSyncGateReason({ status: 'pending', worktreeMissing: false })).toBe(
      'task-active',
    )
  })

  test('工作树没了 ⇒ worktree-missing，且它盖过 task-active（与 SQLite 侧原有次序一致）', () => {
    expect(workflowSyncGateReason({ status: 'failed', worktreeMissing: true })).toBe(
      'worktree-missing',
    )
    expect(workflowSyncGateReason({ status: 'running', worktreeMissing: true })).toBe(
      'worktree-missing',
    )
  })
})

describe('RFC-359 W58 —— 内置工作流的预览投影（纯函数）', () => {
  test('理由是 builtin-workflow、不可同步、不显示差异', () => {
    const preview = builtinWorkflowSyncPreview(TASK, 7)
    expect(preview.reason).toBe('builtin-workflow')
    expect(preview.syncable).toBe(false)
    expect(preview.differs).toBe(false)
    expect(preview.invalid).toBe(false)
  })

  test('与通用否定投影只差 latestVersion：上游版本号照给（前端仍显示「已到 vN」）', () => {
    expect(builtinWorkflowSyncPreview(TASK, 7)).toEqual({
      ...notSyncableWorkflowPreview(TASK, 'builtin-workflow'),
      latestVersion: 7,
    })
    expect(notSyncableWorkflowPreview(TASK, 'builtin-workflow').latestVersion).toBeNull()
  })
})

describe('RFC-359 W58 —— 预览只有一份，且它从共用判据取（源代码层兜底）', () => {
  const read = (relative: string): string =>
    readFileSync(resolve(import.meta.dir, '..', 'src', relative), 'utf8')
  // RFC-681: the preview use case moved to task-execution's application with the sync.
  const routes = read('modules/task-execution/application/taskRoutes/syncWorkflow.ts')
  // RFC-478: the one shared preview implementation left services/task.ts for task-execution application.
  const sqlite = read('modules/task-execution/application/workflowSyncPreviewQuery.ts')

  // RFC-359 AC-1（plan §5hn 之后的盘点，第 6 刀）：**这条锁的形状被合并超越了**。
  // 它原来锁「两侧各自都接上那两条共用判据、谁都别再内联一份」；预览合成一份之后，
  // 「两侧」已经不存在——两个组合根调的是同一个 `taskWorkflowSyncPreviewProjection`。
  // 判据换成等价但更强的一条：**唯一那份预览必须委托给 `computeWorkflowSyncPreview`**，
  // 而后者必须从共用判据取。内联回去的负向锁原样保留。
  test('唯一那份预览委托给共用实现，没有第二份自己算的', () => {
    expect(routes, '路由层又自己算预览了 ⇒ 两份实现必然再次漂移（这正是合并前的形状）。').toContain(
      'computeWorkflowSyncPreview(',
    )
    // RFC-466：可见性判定改经 `AgentLaunchResourceOperations.canViewWorkflow` 注入（原先直调 `services/resourceAcl` facade），
    // 实现处仍是同一条 `canViewResource`（RFC-737 起由该数据库句柄绑定的授权给出）——两处一起锁，才等价于原来那一条。
    expect(
      routes,
      '预览又走可启动性授权了 ⇒ 内置工作流会被 loadAuthorized 挡住、横幅内容直接是错的。',
    ).toContain('await dependencies.canViewWorkflow(actor, workflow)')
    // RFC-470：实现迁入 resource-catalog（按结构满足 task-execution 的端口），判定仍是同一条。
    expect(
      read('modules/resource-catalog/infrastructure/agentLaunchResourceOperations.ts'),
      '注入的可见性判定不再是 canViewResource ⇒ 预览又可能走可启动性授权。',
    ).toContain("authorization.canViewResource(actor, 'workflow', workflow)")
  })

  test('共用实现接的是那两条判据（不是又抄了一份）', () => {
    expect(
      sqlite,
      '共用预览又不看 `workflows.builtin` 了 ⇒ 内置工作流的任务会拿到 workflow-deleted。',
    ).toContain('builtinWorkflowSyncPreview(')
    expect(sqlite, '共用预览又只看进程内活跃表了 ⇒ 横幅说能同步、按钮必然 409。').toContain(
      'workflowSyncGateReason(',
    )
    expect(sqlite, '可同步判据又被内联回去了：与 domain 那一份必然漂移。').not.toMatch(
      /const\s+statusSyncable\s*=/,
    )
  })
})
