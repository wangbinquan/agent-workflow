// RFC-670 — the operations this module's review, clarify, question and clarify-directive routes
// terminate that an MCP tool binds. Pure values: `registerRoute` declares each one when its route is
// mounted (method and path must match).
import { httpOperationRef } from '@/platform/operations/catalog'

export const REVIEW_OPERATION_REFS = Object.freeze({
  reviewsList: httpOperationRef({
    id: 'collaboration.list-reviews.v1',
    method: 'GET',
    path: '/api/reviews',
  }),
  reviewGet: httpOperationRef({
    id: 'collaboration.get-review.v1',
    method: 'GET',
    path: '/api/reviews/:nodeRunId',
  }),
  reviewDocumentGet: httpOperationRef({
    id: 'collaboration.get-review-document.v1',
    method: 'GET',
    path: '/api/reviews/:nodeRunId/versions/:versionId',
  }),
  reviewVersionsList: httpOperationRef({
    id: 'collaboration.list-review-versions.v1',
    method: 'GET',
    path: '/api/reviews/:nodeRunId/versions',
  }),
  reviewRoundsList: httpOperationRef({
    id: 'collaboration.list-review-rounds.v1',
    method: 'GET',
    path: '/api/reviews/:nodeRunId/rounds',
  }),
  reviewCommentAdd: httpOperationRef({
    id: 'collaboration.add-review-comment.v1',
    method: 'POST',
    path: '/api/reviews/:nodeRunId/comments',
  }),
  reviewCommentUpdate: httpOperationRef({
    id: 'collaboration.update-review-comment.v1',
    method: 'PATCH',
    path: '/api/reviews/:nodeRunId/comments/:commentId',
  }),
  reviewCommentDelete: httpOperationRef({
    id: 'collaboration.delete-review-comment.v1',
    method: 'DELETE',
    path: '/api/reviews/:nodeRunId/comments/:commentId',
  }),
  reviewSelectionSet: httpOperationRef({
    id: 'collaboration.set-review-selection.v1',
    method: 'PATCH',
    path: '/api/reviews/:nodeRunId/documents/:docVersionId/selection',
  }),
  reviewSubmit: httpOperationRef({
    id: 'collaboration.submit-review.v1',
    method: 'POST',
    path: '/api/reviews/:nodeRunId/decision',
  }),
})

export const CLARIFY_OPERATION_REFS = Object.freeze({
  clarifyList: httpOperationRef({
    id: 'collaboration.list-clarify-rounds.v1',
    method: 'GET',
    path: '/api/clarify',
  }),
  clarifyGet: httpOperationRef({
    id: 'collaboration.get-clarify-round.v1',
    method: 'GET',
    path: '/api/clarify/:nodeRunId',
  }),
  clarifyAnswer: httpOperationRef({
    id: 'collaboration.answer-clarify-round.v1',
    method: 'POST',
    path: '/api/clarify/:nodeRunId/answers',
  }),
  clarifyDraftSave: httpOperationRef({
    id: 'collaboration.save-clarify-draft.v1',
    method: 'PUT',
    path: '/api/clarify/:nodeRunId/draft',
  }),
})

export const TASK_QUESTION_OPERATION_REFS = Object.freeze({
  taskQuestionsList: httpOperationRef({
    id: 'collaboration.list-task-questions.v1',
    method: 'GET',
    path: '/api/tasks/:id/questions',
  }),
  taskQuestionRaise: httpOperationRef({
    id: 'collaboration.raise-task-question.v1',
    method: 'POST',
    path: '/api/tasks/:id/questions/manual',
  }),
  taskQuestionConfirm: httpOperationRef({
    id: 'collaboration.confirm-task-question.v1',
    method: 'POST',
    path: '/api/tasks/:id/questions/:entryId/confirm',
  }),
  taskQuestionReassign: httpOperationRef({
    id: 'collaboration.reassign-task-question.v1',
    method: 'POST',
    path: '/api/tasks/:id/questions/:entryId/reassign',
  }),
  taskQuestionStage: httpOperationRef({
    id: 'collaboration.stage-task-question.v1',
    method: 'POST',
    path: '/api/tasks/:id/questions/:entryId/stage',
  }),
  taskQuestionsDispatch: httpOperationRef({
    id: 'collaboration.dispatch-task-questions.v1',
    method: 'POST',
    path: '/api/tasks/:id/questions/dispatch',
  }),
})

export const CLARIFY_DIRECTIVE_OPERATION_REFS = Object.freeze({
  clarifyDirectivesList: httpOperationRef({
    id: 'collaboration.list-clarify-directives.v1',
    method: 'GET',
    path: '/api/tasks/:id/clarify-directives',
  }),
  clarifyDirectiveSet: httpOperationRef({
    id: 'collaboration.set-clarify-directive.v1',
    method: 'POST',
    path: '/api/tasks/:id/nodes/:nodeId/clarify-directive',
  }),
})
