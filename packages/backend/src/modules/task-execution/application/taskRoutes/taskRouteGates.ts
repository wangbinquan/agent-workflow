// RFC-681 (RFC-294 S15 batch 4a) — the reads and gates the task route commands share, moved from
// `infrastructure/taskRouteOperations.ts` (HEAD 68a8a1b0) with their bodies unchanged except that each statement became
// a call of the commands' read port (`application/ports/taskRouteCommands.ts`): the task row with its 404, the frozen
// definition decode, the manual-execution gate and the visible-workflow read. RFC-694: the frozen task trigger preflight
// (moved verbatim from the deleted `infrastructure/frozenTaskTriggerPreflight.ts`, HEAD c5d064a) reads its row through
// the same port.
import {
  WorkflowDefinitionSchema,
  migrateWorkflowDefinitionToLatest,
  parseTriggerContextJson,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { assertTriggerPreflight } from '@/modules/resource-catalog/public/queries'
import type { FrozenTaskExecutionResourceSnapshot } from '@/modules/resource-catalog/public/types'
import { assertNotBuiltin } from '@/modules/resource-catalog/public/types'
import { NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { decodeTaskWorkgroupLaunchConfig } from '../../domain/taskWorkgroupConfig'
import { isTurnEngineTaskSubject, taskSubjectFromDefinition } from '../../domain/taskSubject'
import type { Actor } from '../ports/actor'
import type { TaskExecutionResourceAuthority } from '../ports/taskExecutionResourceSnapshots'
import type {
  FrozenTaskTriggerRow,
  TaskRouteCommandReads,
  TaskRouteTaskRow,
} from '../ports/taskRouteCommands'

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

/** 调用方可以给一份候选 root+closure（syncWorkflow 换定义时用），但绝不能替换 trigger 源。 */
export type FrozenTaskTriggerCandidate = Pick<
  FrozenTaskTriggerRow,
  'workflowSnapshot' | 'refClosureJson'
>

/**
 * RFC-292 —— resume / retry / syncWorkflow 的任务行权威预检。
 *
 * webhook 上下文永远从 **durable 任务行**重读；它必须落在准入 CAS **之前**，否则一个注定
 * 被拒的重试 / 同步会先把任务状态推走、铸出「queued for retry」的假尝试，然后才拒绝。
 *
 * RFC-359 W8：一份实现，两个 provider 共用（此前两份逐字相同的私有副本）。RFC-694：判据与 422 在这里，
 * 那一行读是命令读端口的 `frozenTrigger`（根句柄）；与续跑私有的 `validateFrozenTrigger` 不是孪生——坏快照加
 * 非法触发器时续跑吞掉错误继续，这里先抛 422；任务行缺失时这里静默返回。
 */
export async function assertFrozenTaskTriggerPreflight(
  reads: Pick<TaskRouteCommandReads, 'frozenTrigger'>,
  taskId: string,
  candidate?: FrozenTaskTriggerCandidate,
): Promise<void> {
  const frozen = (await reads.frozenTrigger(taskId))[0]
  if (frozen === undefined) return

  const source = parseTriggerContextJson(frozen.triggerContextJson)
  if (source.kind === 'invalid') {
    throw new ValidationError(
      'trigger-context-invalid',
      'the frozen task trigger context is invalid',
    )
  }
  const selected = candidate ?? frozen
  try {
    const root = migrateWorkflowDefinitionToLatest(
      WorkflowDefinitionSchema.parse(JSON.parse(selected.workflowSnapshot)),
    )
    assertTriggerPreflight({ root, closureJson: selected.refClosureJson, source })
  } catch (error) {
    // 历史上损坏的工作流快照保留既有的恢复姿势；来自**合法**快照的 trigger 失败是权威的，
    // 必须先于任何生命周期 / 调度副作用发生。
    if (error instanceof ValidationError && error.code.startsWith('trigger-')) throw error
  }
}
