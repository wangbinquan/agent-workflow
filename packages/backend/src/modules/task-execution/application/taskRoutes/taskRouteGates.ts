// RFC-681 (RFC-294 S15 batch 4a) — the reads and gates the task route commands share, moved from
// `infrastructure/taskRouteOperations.ts` (HEAD 68a8a1b0) with their bodies unchanged except that each statement became
// a call of the commands' read port (`application/ports/taskRouteCommands.ts`): the task row with its 404, the frozen
// definition decode, the manual-execution gate and the visible-workflow read.
import {
  WorkflowDefinitionSchema,
  migrateWorkflowDefinitionToLatest,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { FrozenTaskExecutionResourceSnapshot } from '@/modules/resource-catalog/public/types'
import { assertNotBuiltin } from '@/modules/resource-catalog/public/types'
import { NotFoundError } from '@/platform/errors/domainErrors'
import { decodeTaskWorkgroupLaunchConfig } from '../../domain/taskWorkgroupConfig'
import { isTurnEngineTaskSubject, taskSubjectFromDefinition } from '../../domain/taskSubject'
import type { Actor } from '../ports/actor'
import type { TaskExecutionResourceAuthority } from '../ports/taskExecutionResourceSnapshots'
import type { TaskRouteCommandReads, TaskRouteTaskRow } from '../ports/taskRouteCommands'

function parseJson(raw: string | null | undefined, fallback: unknown): unknown {
  if (raw === null || raw === undefined || raw === '') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function definitionOf(value: unknown): WorkflowDefinition {
  return migrateWorkflowDefinitionToLatest(WorkflowDefinitionSchema.parse(value))
}

/** The frozen workflow definition of a task row (`definitionOf(parseJson(snapshot, null))`). */
export function frozenDefinitionOf(
  row: Pick<TaskRouteTaskRow, 'workflowSnapshot'>,
): WorkflowDefinition {
  return definitionOf(parseJson(row.workflowSnapshot, null))
}

export async function requireTaskRow(
  reads: Pick<TaskRouteCommandReads, 'findTaskRow'>,
  taskId: string,
): Promise<TaskRouteTaskRow> {
  const rows = await reads.findTaskRow(taskId)
  const row = rows[0]
  if (row === undefined) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  return row
}

function workflowLaunchSnapshot(snapshots: readonly FrozenTaskExecutionResourceSnapshot[]) {
  const snapshot = snapshots[0]
  if (snapshot?.kind !== 'workflow-launch') {
    throw new Error('task-execution-resource-kind-mismatch:workflow-launch')
  }
  return snapshot.workflow
}

/**
 * RFC-359 AC-1（第 13 刀）—— `assertManualExecutionAllowed` 的**唯一**实现，两个引擎共用。
 *
 * 合并之前这是 `TaskRouteOperations` 这一对里三处真分叉之一：SQLite 那半是本地 27 行
 *（`getTask` + bun:sqlite 的同步读 `.all()[0]` 取 `workgroup_config_json` + `getWorkflow`
 * 判内置），PostgreSQL 那半多一道**工作流当前可见 / 仍在**的判据（`rfc359-w7` 的 B3 当年
 * 就是为这条差异开的账）。
 *
 * **取强的那一半**：内置判据两侧本来就有，多出来的那道门回答的是「这个工作流现在还在不在、
 * 我还看不看得见」——手动执行要按当前定义跑，工作流已被删 / 已不可见时放行只会在更靠后的
 * 地方炸，而且两个引擎给出的答案不一样，正是本 RFC 要消灭的形状。
 *
 * RFC-681: the task detail, the task row and the workflow identity come through the commands' read port; the
 * workgroup launch mode is decoded from the row by the domain decoder (`taskWorkgroupConfigFromRow(row).launch` is
 * exactly `decodeTaskWorkgroupLaunchConfig(row.workgroupLaunchConfigJson)`).
 */
export async function assertManualExecutionAllowedProjection(
  dependencies: Readonly<{
    readonly reads: Pick<TaskRouteCommandReads, 'loadTask' | 'findTaskRow' | 'workflowIdentity'>
    readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
  }>,
  actor: Actor,
  taskId: string,
): Promise<void> {
  const task = await dependencies.reads.loadTask(taskId)
  if (task === null) return
  const frozenTask = await requireTaskRow(dependencies.reads, taskId)
  const subject = taskSubjectFromDefinition(frozenTask)
  const kind = subject.kind
  if (kind === 'agent' || kind === 'code-round') return
  if (
    kind === 'workgroup' &&
    !isTurnEngineTaskSubject(
      subject,
      decodeTaskWorkgroupLaunchConfig(frozenTask.workgroupLaunchConfigJson).mode,
    )
  ) {
    return
  }
  // 合成定义沿用宿主存在时的只读错误；不再读取 catalog 占位行。
  if (kind !== 'workflow') assertNotBuiltin('workflow', { builtin: true })
  // 判据缺口账本 01a —— 内置工作流不可被手动执行（403 `builtin-readonly`）。
  const candidate = await dependencies.reads.workflowIdentity(task.workflowId)
  if (candidate !== null) assertNotBuiltin('workflow', candidate)
  const authority = dependencies.resourceAuthorityFor(actor)
  workflowLaunchSnapshot(
    await authority.resources.loadAuthorized(authority, [
      { kind: 'workflow-launch', workflowId: task.workflowId },
    ]),
  )
}

export async function loadVisibleWorkflow(
  dependencies: Readonly<{
    readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
  }>,
  actor: Actor,
  workflowId: string,
) {
  const authority = dependencies.resourceAuthorityFor(actor)
  return {
    authority,
    workflow: workflowLaunchSnapshot(
      await authority.resources.loadAuthorized(authority, [
        { kind: 'workflow-launch', workflowId },
      ]),
    ),
  }
}
