// RFC-630 §9.6 / proposal §9 (design/RFC-630-observability-scope-aspect-navigation) — where the
// entries of other pages into "运行观测与统计" land. Each entry page turns one of these targets into
// its single `observationLink(…)`; the targets are pure so they can be checked without the pages.
//
//   · task page            this task › 概况; the internal host task of a digital-employee round (a
//                          digital-employee kind that carries its case) is observed as that case;
//                          a code-review task has no entry.
//   · node drawer          from the task page: this task, only this stage › 明细; an internal host
//                          task: the case, no filter › 明细; a workgroup task (a dynamic-workflow
//                          one has a generated graph on the task page): the task, no filter ›
//                          明细, because a workgroup's stages are its leader and members, not the
//                          nodes of a graph. From the workgroup task room: this task, no filter ›
//                          明细 (the room's turns are not stages of a definition).
//   · agent page           scope "all", only this agent › 概况, keyed as the call ledger keys it.
import {
  observationAgentKey,
  taskExecutionKind,
  type ObservationUnitType,
  type Task,
} from '@agent-workflow/shared'
import type { ObservationLinkTarget } from './observationSearch'

/** The fields of a task that decide where its observation is. */
export type ObservationTaskFields = Pick<
  Task,
  'id' | 'workflowId' | 'workgroupId' | 'sourceAgentName' | 'codeRoundId' | 'digitalEmployeeCaseId'
>

/** The task or case a task is observed as; null when it has no observation of its own. */
export function taskObservationTarget(task: ObservationTaskFields): ObservationLinkTarget | null {
  const kind = taskExecutionKind(task)
  if (kind === 'code-round') return null
  if (kind === 'digital-employee') {
    // An internal host task is one round of a case; the case is the unit.
    const caseId = task.digitalEmployeeCaseId
    return caseId === null || caseId === undefined || caseId === ''
      ? null
      : { type: 'digital-employee', unit: caseId }
  }
  const type: ObservationUnitType = kind
  return { type, unit: task.id }
}

/** The node drawer of the task page: this task, only this stage, on the records. */
export function nodeObservationTarget(
  task: ObservationTaskFields,
  nodeId: string | null,
): ObservationLinkTarget | null {
  const unit = taskObservationTarget(task)
  if (unit === null) return null
  // The case is a different unit: a stage of its host task does not carry over. A workgroup's
  // stages are its leader and members: a node id of its generated graph names none of them.
  if (
    unit.type === 'digital-employee' ||
    unit.type === 'workgroup' ||
    nodeId === null ||
    nodeId === ''
  )
    return { ...unit, aspect: 'records' }
  return { ...unit, only: { kind: 'stage', key: nodeId }, aspect: 'records' }
}

/** The node drawer of a workgroup task room: this task, no filter, on the records. */
export function workgroupRoomObservationTarget(taskId: string): ObservationLinkTarget {
  return { type: 'workgroup', unit: taskId, aspect: 'records' }
}

/**
 * The agent page: every scope, only this agent. The call ledger records the agent's id (the id of
 * the agent page) when it has one, and `~name` otherwise (`observationAgentKey`).
 */
export function agentObservationTarget(agentId: string, agentName: string): ObservationLinkTarget {
  return { only: { kind: 'agent', key: observationAgentKey(agentId, agentName) } }
}
