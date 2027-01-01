// A question that nobody would hear is refused with the reason, where a person gives it to a node: another one can be
// chosen at once. It is not refused any more where it is sent. The task may have gone on since then, past the last chance
// of that node, and a question that can neither be sent nor taken back would hold the task for good.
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
  // Its question cannot be sent before the node has run once, and it runs only behind another one that has a question.
  if (reach.isNewInAFinishedWrapper(target)) {
    const asked = await nodesWithAQuestion(reads, taskId, about.moved)
    if (reach.needARerun(new Set([...batch.nodes, ...asked])).has(target)) {
      throw new ValidationError(
        'manual-question-target-never-run',
        `node '${target}' has not run yet, and nothing before it is to run again. Give the question to a node that has run.`,
        { nodeId: target },
      )
    }
  }
}

/**
 * Those of the nodes that need a rerun which wait for another one of them all the same: it is before them, or before a
 * wrapper around them. A rerun that such a node has got already has not started, and will not before the other one is done.
 */
export function waitingForAnother(
  started: ReadonlySet<string>,
  reach: RerunReach,
): readonly string[] {
  // Without those whose rerun waits until a wrapper around them starts anew.
  const others = [...started].filter((nodeId) => !reach.waitsForItsWrapper(nodeId))
  return [...started].filter((nodeId) => {
    const before = reach.waitsFor(nodeId)
    return others.some((other) => before.has(other))
  })
}

/**
 * Those of the nodes that are at work, each with that run. What such a node is sent has to wait until it is through: a run
 * for it would take the place of that one, and what the node has done would be lost. A run that has asked something itself
 * is not at work: it rests, and its change with it, until it has its answer.
 */
export async function nodesAtWork(
  reads: {
    rounds(taskId: string): PromiseLike<readonly { readonly askingNodeRunId: string }[]>
  },
  taskId: string,
  reach: RerunReach,
  nodeIds: Iterable<string>,
): Promise<readonly { readonly nodeId: string; readonly runId: string }[]> {
  const atWork = [...nodeIds].flatMap((nodeId) => {
    const last = reach.lastRun(nodeId)
    return last?.isAtWork === true ? [{ nodeId, runId: last.id }] : []
  })
  if (atWork.length === 0) return []
  const asked = new Set((await reads.rounds(taskId)).map((round) => round.askingNodeRunId))
  return atWork.filter(({ runId }) => !asked.has(runId))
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
  return new ConflictError(
    TASK_QUESTION_CONFLICT.targetWillNotRerun,
    `node '${found.nodeId}' will not run again: its branch was not taken, or the loop around it has used up its rounds. Give the question to another node.`,
    found,
  )
}

/** Those with a question on the board that is not sent yet. */
async function nodesWithAQuestion(
  reads: Pick<TaskQuestionBoardReads, 'entries'>,
  taskId: string,
  moved: TaskQuestionKey | undefined,
): Promise<Set<string>> {
  const asked = new Set<string>()
  for (const card of await reads.entries(taskId)) {
    const target = effectiveTarget(card)
    if (target === null || card.dispatchedAt !== null || card.confirmation !== 'open') continue
    if (
      card.roleKind === 'designer' &&
      card.originNodeRunId === moved?.originNodeRunId &&
      card.questionId === moved.questionId
    )
      continue
    asked.add(target)
  }
  return asked
}

/** Those, and the ones that an open review can send its document back to. */
async function nodesSomebodyCanStart(
  reads: Pick<TaskQuestionBoardReads, 'entries'>,
  taskId: string,
  definition: WorkflowDefinition,
  rows: readonly TaskRunPlace[],
  moved: TaskQuestionKey | undefined,
): Promise<Set<string>> {
  const startable = await nodesWithAQuestion(reads, taskId, moved)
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
