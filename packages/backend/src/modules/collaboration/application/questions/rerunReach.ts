// A question that nobody would hear is refused with the reason, where a person gives it to a node: another one can be
// chosen at once. It is not refused any more where it is sent. The task may have gone on since then, past the last chance
// of that node, and a question that can neither be sent nor taken back would hold the task for good.
//
// What is refused where questions are sent is a rerun that would leave another one of the batch behind.
import {
  resolveWorkflowSourceRef,
  reviewInputSource,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import {
  createRerunReach,
  createRunHistorySnapshot,
  type RerunReach,
} from '@/modules/task-execution/public/queries'
import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'
import { effectiveTarget } from '../../domain/questionDispatchPlan'
import { nodesRunAgainBy, REVIEW_DECISION_POLICY } from '../../domain/reviewDecisionPolicy'
import { TASK_QUESTION_CONFLICT } from '../../domain/taskQuestionConflicts'
import type {
  TaskQuestionBoardReads,
  TaskQuestionKey,
  TaskRunPlace,
} from '../ports/taskQuestionBoard'

const NOBODY: ReadonlySet<string> = new Set()

/** The task's runs, the oldest first. */
async function taskRuns(
  reads: Pick<TaskQuestionBoardReads, 'runPlaces'>,
  taskId: string,
): Promise<readonly TaskRunPlace[]> {
  return createRunHistorySnapshot(taskId, await reads.runPlaces(taskId)).familyHistory(taskId, {})
}

/** Throws when nothing would come of the reruns that a question for `target` needs: its own, and that of the asker. */
export async function assertQuestionWillBeHeard(
  reads: Pick<TaskQuestionBoardReads, 'runPlaces' | 'entries'>,
  taskId: string,
  definition: WorkflowDefinition,
  target: string,
  about: {
    /** The node that asked, when its own answer is still to be sent as well. */
    readonly asker?: string
    /** The question that is just being given to the node: where its card is until then does not count. */
    readonly moved?: TaskQuestionKey
  } = {},
): Promise<void> {
  const rows = await taskRuns(reads, taskId)
  const reach = createRerunReach(definition, rows)
  const batch = {
    nodes: new Set([target, ...(about.asker === undefined ? [] : [about.asker])]),
    given: new Set([target]),
  }
  let found = reach.outOfReach({ ...batch, startable: NOBODY })
  if (found?.reason === 'will-not-rerun') {
    const startable = await nodesSomebodyCanStart(reads, taskId, definition, rows, about.moved)
    found = reach.outOfReach({ ...batch, startable })
  }
  if (found !== null) throw refusal(found)
}

/** Throws when one of the nodes that are to run again would leave another one behind. */
export function assertNoneIsLeftBehind(reach: RerunReach, nodes: ReadonlySet<string>): void {
  const found = reach.outOfReach({ nodes, given: NOBODY, startable: NOBODY })
  if (found !== null) throw refusal(found)
}

/** What the task's runs say about reruns in it. */
export async function rerunReachOf(
  reads: Pick<TaskQuestionBoardReads, 'runPlaces'>,
  taskId: string,
  definition: WorkflowDefinition,
): Promise<RerunReach> {
  return createRerunReach(definition, await taskRuns(reads, taskId))
}

function refusal(
  found: NonNullable<ReturnType<RerunReach['outOfReach']>>,
): ConflictError | ValidationError {
  if (found.reason === 'in-a-fan-out') {
    return new ValidationError(
      TASK_QUESTION_CONFLICT.targetInFanOut,
      `node '${found.nodeId}' is in the fan-out '${found.wrapperNodeId}', whose parts read no questions. Give the question to another node.`,
      found,
    )
  }
  if (found.reason === 'will-not-rerun') {
    return new ConflictError(
      TASK_QUESTION_CONFLICT.targetWillNotRerun,
      found.wrapperNodeId === null
        ? `node '${found.nodeId}' will not run again: its branch was not taken. Give the question to another node.`
        : `node '${found.nodeId}' will not run again: the wrapper '${found.wrapperNodeId}' around it has finished, and nothing starts it anew. Give the question to another node.`,
      found,
    )
  }
  return new ConflictError(
    TASK_QUESTION_CONFLICT.openWrapperBehindTarget,
    `node '${found.nodeId}' waits inside the wrapper '${found.wrapperNodeId}', which has not finished: node '${found.beforeNodeId}' before the wrapper cannot run again together with it. Give the question to a node inside the wrapper, or back to the node that asked it.`,
    found,
  )
}

/** Those with a question on the board that is not sent yet, and those that an open review can send its document back to. */
async function nodesSomebodyCanStart(
  reads: Pick<TaskQuestionBoardReads, 'entries'>,
  taskId: string,
  definition: WorkflowDefinition,
  rows: readonly TaskRunPlace[],
  moved: TaskQuestionKey | undefined,
): Promise<Set<string>> {
  const startable = new Set<string>()
  for (const card of await reads.entries(taskId)) {
    const target = effectiveTarget(card)
    if (target === null || card.dispatchedAt !== null || card.confirmation !== 'open') continue
    if (
      card.roleKind === 'designer' &&
      card.originNodeRunId === moved?.originNodeRunId &&
      card.questionId === moved.questionId
    )
      continue
    startable.add(target)
  }
  const statuses = new Map(rows.map((run) => [run.nodeId, run.status]))
  for (const review of definition.nodes) {
    if (review.kind !== 'review' || statuses.get(review.id) !== 'awaiting_review') continue
    const input = reviewInputSource(definition, review.id)
    if (input === null) continue
    const shown = resolveWorkflowSourceRef(definition, input, review.id).source.nodeId
    for (const { rerun } of [REVIEW_DECISION_POLICY.rejected, REVIEW_DECISION_POLICY.iterated]) {
      for (const nodeId of nodesRunAgainBy(review, rerun, shown)) startable.add(nodeId)
    }
  }
  return startable
}
