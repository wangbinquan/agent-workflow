import { ReviewCommentSchema, type ReviewComment } from '@agent-workflow/shared'

/** Live comments are removed on decision. Never search by text or position. */
export function committedReviewComment(
  row: { taskId: string; id: string; decision: string; commentsJson: string } | undefined,
  key: { taskId: string; docVersionId: string; commentId: string },
): ReviewComment | null {
  if (
    !row ||
    row.taskId !== key.taskId ||
    row.id !== key.docVersionId ||
    !['approved', 'rejected', 'iterated'].includes(row.decision) ||
    !key.commentId
  )
    return null
  try {
    const archive = ReviewCommentSchema.array().safeParse(JSON.parse(row.commentsJson))
    if (!archive.success) return null
    const matches = archive.data.filter((c) => c.id === key.commentId)
    const match = matches[0]
    return matches.length === 1 && match?.docVersionId === row.id ? match : null
  } catch {
    return null
  }
}
