// RFC-675 (RFC-294 S15 batch 2) — the rules of lifecycle repair: the option table, the terminal and activity-gated sets,
// the action descriptors a preflight hands to the use case, and the readers of an alert's detail. Pure: no IO, no
// clock, no persistence. Moved verbatim from `infrastructure/taskRouteRepairOperations.ts` (RFC-359 cut 8 merged the
// two repair implementations into that file); the use case is `application/taskRepair.ts`, the rows behind
// `application/ports/taskRepairStore.ts`.
import {
  CANCELABLE_TASK_STATUSES,
  WorkflowDefinitionSchema,
  migrateWorkflowDefinitionToLatest,
  type LifecycleAlertRule,
  type NodeRunStatus,
  type RepairOption,
  type RepairOptionId,
  type RepairOptionMeta,
  type TaskStatus,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-workflow/shared'
import type { WorkspaceRef } from '@/modules/source-control/public/types'

export type RepairAction =
  | Readonly<{ kind: 'acknowledge' }>
  | Readonly<{
      kind: 'task-transition'
      from: readonly TaskStatus[]
      to: TaskStatus
      allowTerminal?: boolean
      resume: boolean
      finishedAt: 'now' | 'clear'
    }>
  | Readonly<{
      kind: 'node-transition'
      nodeRunId: string
      from: readonly NodeRunStatus[]
      to: NodeRunStatus
      allowTerminal?: boolean
    }>
  | Readonly<{
      kind: 'node-and-task-resume'
      nodeRunId: string
      nodeFrom: readonly NodeRunStatus[]
      nodeTo: NodeRunStatus
      taskFrom: readonly TaskStatus[]
    }>
  | Readonly<{
      kind: 'review-complete'
      docVersionId: string
      nodeRunId: string
      nodeFrom: readonly NodeRunStatus[]
      resume: boolean
    }>
  | Readonly<{ kind: 'review-unapprove'; docVersionId: string; nodeRunId: string }>
  | Readonly<{
      kind: 'clarify-reopen'
      roundId: string
      nodeRunId: string
      expectedStatus: 'answered' | 'canceled' | 'abandoned'
    }>
  | Readonly<{
      kind: 'cancel-superseded-runs'
      keep: string
      cancel: readonly string[]
      reason: string
    }>
  | Readonly<{
      kind: 'review-dispatch'
      definition: WorkflowDefinition
      node: WorkflowNode
      containerRunId: string | null
      iteration: number
      scopeRoot: WorkspaceRef | ''
    }>

export type Preflight =
  | Readonly<{
      available: false
      unavailableReasonKey: string
      previewSteps: readonly string[]
    }>
  | Readonly<{
      available: true
      previewSteps: readonly string[]
      action: RepairAction
    }>

export interface OptionDefinition extends RepairOptionMeta {
  readonly id: RepairOptionId
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 8 刀）：导出供注册表对拍使用。
 *
 * 这张表与 classic 侧 `taskLifecycleRepair.ts` 的 `REPAIR_OPTIONS`
 * 是**两份各自手写的元数据**（这边用模板工厂派生 i18n key，那边逐个写字面量）。选项 **id 集合**
 * 早就锚在 shared 的 `REPAIR_OPTION_IDS` 上，但 `labelKey` / `descriptionKey` / `risk` /
 * `destructive` / `revivesExecution` / `autoApplyEligible` 这几格**此前没有任何东西在比**
 * ——同一条告警在两个部署上可以给出风险等级不同、甚至按钮文案不同的修复选项。
 * `rfc359-w8b-repair-option-registry-parity` 逐格钉住它。
 */
export const OPTION_DEFINITIONS = {
  'R1.approve-run': option('R1.approve-run', 'R1', 'approveRun', 'low', false, true),
  'R1.unapprove-doc': option('R1.unapprove-doc', 'R1', 'unapproveDoc', 'medium', false),
  'R1.mark-task-failed': option('R1.mark-task-failed', 'R1', 'markTaskFailed', 'high', true),
  'R2.demote-run-to-awaiting': option(
    'R2.demote-run-to-awaiting',
    'R2',
    'demoteRunToAwaiting',
    'medium',
    false,
  ),
  'R2.mark-task-failed': option('R2.mark-task-failed', 'R2', 'markTaskFailed', 'high', true),
  'C1.resume-run': option('C1.resume-run', 'C1', 'resumeRun', 'low', false),
  'C1.reopen-session': option('C1.reopen-session', 'C1', 'reopenSession', 'medium', false),
  'T1.demote-task': option('T1.demote-task', 'T1', 'demoteTask', 'low', false, true),
  'T1.resurrect-review-run': option(
    'T1.resurrect-review-run',
    'T1',
    'resurrectReviewRun',
    'medium',
    false,
    true,
  ),
  'T2.demote-task': option('T2.demote-task', 'T2', 'demoteTask', 'low', false, true),
  'T2.resurrect-clarify-run': option(
    'T2.resurrect-clarify-run',
    'T2',
    'resurrectClarifyRun',
    'medium',
    false,
    true,
  ),
  'T3.demote-task': option('T3.demote-task', 'T3', 'demoteTask', 'medium', false, true),
  'T3.mark-task-failed': option('T3.mark-task-failed', 'T3', 'markTaskFailed', 'high', true),
  'U1.cancel-older-keep-newest': option(
    'U1.cancel-older-keep-newest',
    'U1',
    'cancelOlderKeepNewest',
    'low',
    false,
  ),
  'U1.cancel-newer-keep-oldest': option(
    'U1.cancel-newer-keep-oldest',
    'U1',
    'cancelNewerKeepOldest',
    'medium',
    false,
  ),
  'CR-1.acknowledge': option('CR-1.acknowledge', 'CR-1', 'acknowledge', 'low', false),
  'CR-1.retry-designer-rerun': option(
    'CR-1.retry-designer-rerun',
    'CR-1',
    'retryDesignerRerun',
    'medium',
    false,
    true,
  ),
  'S1.recreate-doc-version': option(
    'S1.recreate-doc-version',
    'S1',
    'recreateDocVersion',
    'low',
    false,
  ),
  'S1.demote-task': option('S1.demote-task', 'S1', 'demoteTask', 'medium', false, true),
  'S2.demote-task': option('S2.demote-task', 'S2', 'demoteTask', 'medium', false, true),
  'S2.reopen-session': option('S2.reopen-session', 'S2', 'reopenSession', 'medium', false),
  'S3.resurrect-review-run': option(
    'S3.resurrect-review-run',
    'S3',
    'resurrectReviewRun',
    'low',
    false,
    true,
  ),
  'S3.resurrect-clarify-run': option(
    'S3.resurrect-clarify-run',
    'S3',
    'resurrectClarifyRun',
    'low',
    false,
    true,
  ),
  'S3.demote-task': option('S3.demote-task', 'S3', 'demoteTask', 'medium', false, true),
  'S3.mark-task-failed': option('S3.mark-task-failed', 'S3', 'markTaskFailed', 'high', true),
  'S4.kick-task': {
    ...option('S4.kick-task', 'S4', 'kickTask', 'low', false, true),
    autoApplyEligible: true,
  },
  'S4.cancel-task': option('S4.cancel-task', 'S4', 'cancelTask', 'high', true),
  'S5.acknowledge': option('S5.acknowledge', 'S5', 'acknowledge', 'low', false),
  'S6.acknowledge': option('S6.acknowledge', 'S6', 'acknowledge', 'low', false),
} as const satisfies Record<RepairOptionId, OptionDefinition>

function option(
  id: RepairOptionId,
  rule: LifecycleAlertRule,
  key: string,
  risk: RepairOptionMeta['risk'],
  destructive: boolean,
  revivesExecution = false,
): OptionDefinition {
  const namespace = rule === 'CR-1' ? 'CR1' : rule
  return {
    id,
    rule,
    labelKey: `diagnose.repair.${namespace}.${key}.label`,
    descriptionKey: `diagnose.repair.${namespace}.${key}.desc`,
    risk,
    destructive,
    ...(revivesExecution ? { revivesExecution: true } : {}),
  }
}

export const TERMINAL_NON_DONE = [
  'failed',
  'canceled',
  'interrupted',
  'exhausted',
] as const satisfies readonly NodeRunStatus[]
export const TERMINAL_NON_DONE_SET: ReadonlySet<NodeRunStatus> = new Set(TERMINAL_NON_DONE)
export const NON_TERMINAL_TASKS: readonly TaskStatus[] = CANCELABLE_TASK_STATUSES
export const ACTIVITY_GATED_OPTIONS: ReadonlySet<RepairOptionId> = new Set<RepairOptionId>([
  'R1.mark-task-failed',
  'R2.mark-task-failed',
  'T1.demote-task',
  'T2.demote-task',
  'T3.demote-task',
  'T3.mark-task-failed',
  'CR-1.retry-designer-rerun',
  'S1.demote-task',
  'S2.demote-task',
  'S3.resurrect-review-run',
  'S3.resurrect-clarify-run',
  'S3.demote-task',
  'S3.mark-task-failed',
  'S4.kick-task',
  'S4.cancel-task',
])

export function recordValue(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return Reflect.get(value, key)
}

export function detailString(
  detail: Readonly<Record<string, unknown>>,
  key: string,
): string | null {
  const value = detail[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function detailStrings(
  detail: Readonly<Record<string, unknown>>,
  key: string,
): readonly string[] | null {
  const value = detail[key]
  if (!Array.isArray(value)) return null
  const strings = value.filter((item): item is string => typeof item === 'string')
  return strings.length === value.length ? strings : null
}

export function repairHintNodeRunId(detail: Readonly<Record<string, unknown>>): string | null {
  const hint = detail['repairHint']
  const value = recordValue(hint, 'nodeRunId')
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function unavailable(reason: string): Preflight {
  return { available: false, unavailableReasonKey: reason, previewSteps: [] }
}

export function available(action: RepairAction, ...previewSteps: readonly string[]): Preflight {
  return { available: true, action, previewSteps }
}

export function parseDefinition(raw: string): WorkflowDefinition | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  const parsed = WorkflowDefinitionSchema.safeParse(value)
  return parsed.success ? migrateWorkflowDefinitionToLatest(parsed.data) : null
}

export function isReviewNode(node: WorkflowNode): boolean {
  return node.kind === 'review'
}

export function isClarifyNode(node: WorkflowNode): boolean {
  return node.kind === 'clarify' || node.kind === 'clarify-cross-agent'
}

/**
 * An alert row's `detail` column, as the repair reads it: the parsed JSON object, or `{ raw }` when the text is not a
 * JSON object (moved from the former `loadAlert`).
 */
export function parseAlertDetail(raw: string): Readonly<Record<string, unknown>> {
  let detail: unknown
  try {
    detail = JSON.parse(raw)
  } catch {
    detail = { raw }
  }
  return detail !== null && typeof detail === 'object' && !Array.isArray(detail)
    ? Object.fromEntries(Object.entries(detail))
    : { raw }
}

export function optionForPreflight(definition: OptionDefinition, result: Preflight): RepairOption {
  return {
    ...definition,
    available: result.available,
    previewSteps: result.previewSteps,
    ...(!result.available ? { unavailableReasonKey: result.unavailableReasonKey } : {}),
  }
}
