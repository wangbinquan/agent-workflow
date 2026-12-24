// RFC-326/RFC-333 — collaboration's public queries.
// RFC-587: the task feedback reads moved to application/taskFeedbackOperations.ts with their only caller (the feedback binding).

import { requireCommittedReviewArtifactReader } from '../application/commandContext'
import type { CollaborationCommandContext } from './types'

export function readCommittedReviewArtifactBody(
  context: CollaborationCommandContext,
  finalPath: string,
): Promise<string> {
  return requireCommittedReviewArtifactReader(context).read(finalPath)
}

export { resolveCollaborationTaskAccess } from '../application/queryEntries'

export type { ClarifyAnswerQueries } from '../application/ports/clarifyAnswerQueries'
// RFC-657: the review and feedback sources memory distills (the implementation is handed by bootstrap).
export type {
  ArchivedReviewQueries,
  ReviewFeedbackSourceQueries,
} from '../application/ports/reviewFeedbackSourceQueries'
export { clarifyAnswerContentForPrompt } from '../domain/clarifyAnswerContent'
