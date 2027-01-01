// RFC-099 (D8/D14) — collaborative answer drafts + attribution freeze. RFC-693 (RFC-294 S15 batch 11): the draft save,
// moved from HEAD fccd590's `infrastructure/clarifyRounds.ts` (`saveClarifyDraft`) and the admission of
// `infrastructure/clarifyAnswerWrite.ts` (`saveDraft`'s round hold, round read and four refusals). The one transaction is
// the runner of the draft's dependencies (forwarding inline to `databaseSessionFor(db).transaction`); the callback below
// is HEAD's transaction body up to the question-key advisory lock, every refusal thrown inside it, and the write from
// that lock on is the answer write port's (`writeDraft`). After the runner returns the draft frame is published.
// All of this is UI/audit plumbing: none of these columns are read by the prompt builders (locked by the rfc099
// prompt-isolation tests).
import {
  withoutStaleClarifySkip,
  type ClarifyDraftRefusal,
  type ClarifyQuestion,
} from '@agent-workflow/shared'
import { ConflictError, NotFoundError, staleConflictError } from '@/platform/errors/domainErrors'
import type { ClarifyDraftDependencies } from '../ports/clarifyDraft'
import type {
  SaveClarifyDraftInput,
  SaveClarifyDraftResult,
} from '../ports/collaborationRouteOperations'

/**
 * Per-question draft save. The target adapter updates only that question's draft
 * and attribution, under a shared round hold; sealing and follow-ups take the round
 * fence. RFC-750: a save that names the version it was typed on (`ifUpdatedAt`) is
 * refused when that is not what is stored, and the refusal carries what is; without
 * it the later writer wins.
 *
 * RFC-490 design §2.2: HTTP and MCP drafts both arrive here. A draft that carries a real
 * answer next to a skip status is stored as that answer, without the status.
 */
export async function saveClarifyDraft(
  dependencies: ClarifyDraftDependencies,
  args: SaveClarifyDraftInput,
): Promise<SaveClarifyDraftResult> {
  const input = { ...args, value: withoutStaleClarifySkip(args.value) }
  const {
    taskId,
    updatedAt: now,
    renewed,
  } = await dependencies.transaction(async (session) => {
    await session.holdRound(input.roundId)
    const [round] = await session.round(input.roundId)
    if (!round || round.intermediaryNodeRunId !== input.intermediaryNodeRunId)
      throw new NotFoundError(
        'clarify-round-not-found',
        `clarify round '${input.roundId}' not found`,
      )
    if (round.status !== 'awaiting_human')
      throw new ConflictError(
        'clarify-round-not-awaiting',
        `clarify round '${input.roundId}' is no longer awaiting_human`,
      )
    const questions = JSON.parse(round.questionsJson) as ClarifyQuestion[]
    if (!questions.some((q) => q.id === input.questionId))
      throw new NotFoundError(
        'clarify-question-not-found',
        `question '${input.questionId}' not in round '${input.roundId}'`,
      )
    if (questions.filter((q) => q.id === input.questionId).length !== 1)
      throw new ConflictError(
        'clarify-question-ambiguous',
        'Historical duplicate question cannot be edited.',
      )
    const written = await session.writeDraft(round, input)
    if (written.kind === 'refused') {
      const details: ClarifyDraftRefusal = {
        resource: 'clarify-draft',
        questionId: input.questionId,
        ...written.stored,
      }
      throw staleConflictError(
        'clarify-draft',
        `question '${input.questionId}' changed since this answer was typed; the answer was not saved`,
        details,
      )
    }
    return written
  })
  // Live-sync other members' open forms ("X just edited question N"). The same answer again is nobody's edit.
  if (!renewed)
    await dependencies.draftEvents.publish({
      taskId,
      nodeRunId: args.intermediaryNodeRunId,
      roundId: args.roundId,
      questionId: args.questionId,
      editor: args.editor,
      occurredAt: now,
    })
  return { roundId: args.roundId, questionId: args.questionId, updatedAt: now }
}
