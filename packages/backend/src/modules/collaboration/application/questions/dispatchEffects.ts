// What sending a question does to the wrappers of the workflow. The board says it before somebody sends the question, so
// it asks the rules that the scheduler goes by, and has none of its own.
import type { TaskQuestionDispatchEffects, WorkflowDefinition } from '@agent-workflow/shared'
import { createRerunReach, type NodeRunFactSnapshot } from '@/modules/task-execution/public/queries'
import { effectiveTarget } from '../../domain/questionDispatchPlan'
import type { HoldingQuestions, TaskQuestionEntry } from '../ports/taskQuestionBoard'

const NOTHING: TaskQuestionDispatchEffects = { goesOn: null, stepsAside: [] }

const NOBODY: ReadonlySet<string> = new Set()
const NOTHING_ELSE = {
  sentAlong: NOBODY,
  heldBack: NOBODY,
  askingRunIds: NOBODY,
  canBeSent: NOBODY,
}

/** An entry that is not sent, with the node that hears it once it is. */
interface UnsentEntry {
  readonly entry: TaskQuestionEntry
  readonly nodeId: string
}

function unsentOf(entries: readonly TaskQuestionEntry[]): readonly UnsentEntry[] {
  return entries.flatMap((entry) => {
    const nodeId = effectiveTarget(entry)
    const isUnsent = entry.dispatchedAt === null && entry.confirmation === 'open'
    return isUnsent && nodeId !== null ? [{ entry, nodeId }] : []
  })
}

/** The entries of one question are on one card, and the board sends them together: who asked it, and who got it. */
const isOnTheCardOf = (entry: TaskQuestionEntry, other: TaskQuestionEntry): boolean =>
  other.originNodeRunId === entry.originNodeRunId && other.questionId === entry.questionId

/**
 * Two questions of one round that were given to two nodes: the dispatch takes neither before one node has them all
 * (`task-question-round-multi-target`).
 */
const isRefusedWith = (entry: TaskQuestionEntry, other: TaskQuestionEntry): boolean =>
  entry.roleKind === 'designer' &&
  other.roleKind === 'designer' &&
  other.originNodeRunId === entry.originNodeRunId

/**
 * Answers for every entry of one task's board. The board may have many of them, and the task thousands of runs: the runs
 * are sorted once, and entries that get the same answer share it.
 */
export async function dispatchEffectsOf(
  entries: readonly TaskQuestionEntry[],
  runs: readonly NodeRunFactSnapshot[],
  read: {
    readonly definition: () => Promise<WorkflowDefinition | null>
    readonly holdingQuestions: () => Promise<HoldingQuestions>
  },
): Promise<(entry: TaskQuestionEntry) => TaskQuestionDispatchEffects> {
  const unsent = unsentOf(entries)
  const definition = unsent.length === 0 ? null : await read.definition()
  if (definition === null) return () => NOTHING
  const reach = createRerunReach(definition, runs)

  const isInAFinishedWrapper = ({ nodeId }: UnsentEntry) =>
    reach.goesOnAround(nodeId, NOTHING_ELSE) !== null
  const { entryIds: holding, askingRunIds } = unsent.some(isInAFinishedWrapper)
    ? await read.holdingQuestions()
    : { entryIds: NOBODY, askingRunIds: NOBODY }

  const nodesOf = (some: readonly UnsentEntry[]) => new Set(some.map(({ nodeId }) => nodeId))
  const answers = new Map<string, TaskQuestionDispatchEffects>()
  const answerFor = ({ entry, nodeId }: UnsentEntry): TaskQuestionDispatchEffects => {
    const others = unsent.filter(
      (other) => !isOnTheCardOf(entry, other.entry) && !isRefusedWith(entry, other.entry),
    )
    const sentAlong = nodesOf(unsent.filter((other) => isOnTheCardOf(entry, other.entry)))
    const heldBack = nodesOf(others.filter((other) => holding.has(other.entry.id)))
    const canBeSent = nodesOf(others)
    const key = JSON.stringify([nodeId, ...[sentAlong, heldBack, canBeSent].map((of) => [...of])])
    const answer = answers.get(key) ?? {
      goesOn: reach.goesOnAround(nodeId, { sentAlong, heldBack, askingRunIds, canBeSent }),
      stepsAside: reach.stepsAsideFor(nodeId),
    }
    answers.set(key, answer)
    return answer
  }

  const byEntry = new Map(unsent.map((one) => [one.entry.id, one]))
  return (entry) => {
    const one = byEntry.get(entry.id)
    return one === undefined ? NOTHING : answerFor(one)
  }
}
