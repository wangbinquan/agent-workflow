// RFC-490 — the clarify follow-up store's read (the "can append" rule and its refusals) and append (the round lock, the
// re-read under it and the append's refusals). RFC-693 (RFC-294 S15 batch 11): moved from HEAD fccd590's
// `infrastructure/clarifyFollowupStore.ts`. The read runs on whichever reader it is given — the root handle's for the
// store's `read` and the append's first read, the append's session for the re-read under the round lock (one reader port,
// as RFC-689's shard resolution shares one); the append's one transaction is the runner of the dependencies (forwarding
// inline to `databaseSessionFor(db).transaction`), the callback below HEAD's transaction body, every refusal thrown inside
// it. After the commit the follow-up frame is published, also for an idempotent replay of the same request.
import {
  clarifyCategoryPaths,
  ClarifyMindmapConfigSchema,
  clarifyContentKey,
  clarifyFollowupContext,
  isMindmapRound,
  type ClarifyFollowup,
  type ClarifyFollowupTarget,
  type ClarifyQuestion,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import { appendClarifyQuestions, clarifyQuestionsRevision } from '../../domain/clarifyQuestions'
import type {
  ClarifyFollowupReader,
  ClarifyFollowupSnapshot,
  ClarifyFollowupStoreDependencies,
} from '../ports/clarifyFollowup'
import type { SaveClarifyDraftInput } from '../ports/collaborationRouteOperations'

export async function readClarifyFollowup(
  reader: ClarifyFollowupReader,
  nodeRunId: string,
  target: ClarifyFollowupTarget,
): Promise<ClarifyFollowupSnapshot> {
  const round = (await reader.round(nodeRunId))[0]
  if (!round) throw new NotFoundError('clarify-round-not-found', 'Clarify round not found.')
  const task = (await reader.taskDefinitions(round.taskId))[0]
  const questions = JSON.parse(round.questionsJson) as ClarifyQuestion[]
  if (!isMindmapRound(questions))
    throw new ConflictError('clarify-followup-mode', 'Follow-up is only available in mindmap mode.')
  if (!task) throw new NotFoundError('task-not-found', 'Task not found.')
  const definition = JSON.parse(task.workflowSnapshot) as WorkflowDefinition
  const gate = definition.nodes.find((n) => n.id === round.intermediaryNodeId)
  const config = ClarifyMindmapConfigSchema.safeParse(gate?.mindmap)
  const categoryPaths = config.success ? clarifyCategoryPaths(config.data.categories) : []
  const targetIds =
    typeof target === 'string'
      ? [target]
      : clarifyFollowupContext(questions, {}, target).map(({ question }) => question.id)
  // RFC-490 design §3: a configured category nobody has asked about yet is a gap the first
  // round can fill in place. Later rounds are separate maps, where "no question here" may
  // only mean the category was covered earlier, so there it stays an unknown target.
  const emptyCategory =
    typeof target !== 'string' &&
    target.length > 0 &&
    targetIds.length === 0 &&
    round.iteration === 0 &&
    categoryPaths.some((path) => target.every((name, index) => path[index] === name))
  if (!emptyCategory && (!targetIds.length || !questions.some((q) => q.id === targetIds[0])))
    throw new NotFoundError('clarify-question-not-found', 'Question or category not found.')
  const sealed = await reader.sealedQuestionIds(nodeRunId)
  const sealedIds = new Set(sealed.map((row) => row.questionId))

  return {
    canAppend:
      round.status === 'awaiting_human' &&
      task.status !== 'done' &&
      task.status !== 'canceled' &&
      // An empty category has no question of its own to be sealed, so it follows the
      // map as a whole: open while any question of the round is still unsealed.
      (emptyCategory ? questions : targetIds.map((id) => ({ id }))).some(
        (question) => !sealedIds.has(question.id),
      ),
    roundId: round.id,
    taskId: round.taskId,
    askingNodeRunId: round.askingNodeRunId!,
    questions,
    categoryPaths,
    drafts: (await reader.answerProjection(round)).requireEffectiveAnswers(),
    instruction:
      typeof gate?.mindmap === 'object' && gate.mindmap
        ? String((gate.mindmap as { instructions?: string }).instructions ?? '')
        : '',
  }
}

export async function appendClarifyFollowup(
  dependencies: ClarifyFollowupStoreDependencies,
  nodeRunId: string,
  request: ClarifyFollowup,
  additions: ClarifyQuestion[],
  signal: AbortSignal,
  editor: SaveClarifyDraftInput['editor'],
): Promise<void> {
  const target = request.parentQuestionId ?? request.categoryPath!
  const first = await readClarifyFollowup(dependencies.reads, nodeRunId, target)
  await dependencies.transaction(async (session) => {
    await session.lockRound(first.roundId)
    const current = await readClarifyFollowup(session, nodeRunId, target)
    if (!current.canAppend)
      throw new ConflictError(
        'clarify-followup-closed',
        'This question no longer accepts follow-ups.',
      )
    if (signal.aborted) throw new ConflictError('clarify-followup-canceled', 'Follow-up canceled.')
    const existing = current.questions.filter((q) => q.mindmap?.requestId === request.requestId)
    if (existing.length) {
      if (existing.some((q) => q.mindmap?.requestBasis !== clarifyContentKey(request)))
        throw new ConflictError('clarify-followup-request-conflict', 'Request ID was reused.')
      return
    }
    if (
      clarifyContentKey(clarifyFollowupContext(current.questions, current.drafts, target)) !==
      request.basis
    )
      throw new ConflictError(
        'clarify-followup-stale',
        'The branch changed while generating. Retry with the current answers.',
      )
    const revision = appendClarifyQuestions(clarifyQuestionsRevision(current.questions), additions)
    const error = revision.error
    if (error) throw new ConflictError('clarify-followup-invalid', error)
    await session.appendQuestions(current.roundId, revision)
  })
  await dependencies.events.publish({
    taskId: first.taskId,
    nodeRunId,
    roundId: first.roundId,
    questionId: request.parentQuestionId ?? additions[0]!.id,
    editor,
    occurredAt: Date.now(),
  })
}
