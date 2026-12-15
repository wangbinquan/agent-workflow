import { useQuery } from '@tanstack/react-query'
import type {
  DocVersion,
  DocVersionWithBodyAndComments,
  ReviewSummary,
  ReviewTaskOption,
  ReviewCheckSource,
  ReviewCheckSummary,
  ReviewCheckSourceRef,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Field, TextInput } from '@/components/Form'
import { Select } from '@/components/Select'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { taskReviewBase, term } from './ReviewMaterial'

export const emptySelection = { q: '', run: '', taskId: '', docVersionId: '', commentId: '' }
type Selection = typeof emptySelection
export function sourceRef(
  repoId: string,
  { taskId, docVersionId, commentId }: Selection,
): ReviewCheckSourceRef {
  return { taskId, repoId, docVersionId, commentId }
}
export function useArchivedComment(ref: ReviewCheckSourceRef, enabled: boolean) {
  return useQuery({
    queryKey: ['review-source', ref],
    enabled: enabled && !!ref.commentId && !!ref.repoId,
    retry: false,
    queryFn: ({ signal }) =>
      api.get<{ source: ReviewCheckSource; existing: ReviewCheckSummary | null }>(
        '/api/review-checks/source',
        ref,
        signal,
      ),
  })
}
export function ArchivedCommentPicker({
  zh,
  repoId,
  value,
  change,
}: {
  zh: boolean
  repoId: string
  value: Selection
  change: (v: Selection) => void
}) {
  const { q, run, docVersionId, commentId } = value

  const list = useQuery({
    queryKey: ['review-check-archives', repoId],
    queryFn: ({ signal }) => api.get<ReviewSummary[]>('/api/reviews', { status: 'all' }, signal),
  })
  const ids = [...new Set(list.data?.map((r) => r.taskId))]
  const tasks = useQuery({
    queryKey: ['reviewed-targets', repoId, ids],
    enabled: !!list.data,
    queryFn: async ({ signal }) => {
      const items: ReviewTaskOption[] = []
      for (let i = 0; i < ids.length; i += 50) {
        const batch = await api.get<{ items: ReviewTaskOption[] }>(
          taskReviewBase + '/targets',
          { repoId, taskIds: ids.slice(i, i + 50).join(',') },
          signal,
        )
        items.push(...batch.items)
      }
      return { items }
    },
  })
  const path = '/api/reviews/' + encodeURIComponent(run) + '/versions'
  const versions = useQuery({
    queryKey: ['reviews', 'versions', run],
    enabled: !!run,
    queryFn: ({ signal }) => api.get<DocVersion[]>(path, undefined, signal),
  })
  const doc = useQuery({
    queryKey: ['reviews', 'version-body', run, docVersionId],
    enabled: !!docVersionId,
    queryFn: ({ signal }) =>
      api.get<DocVersionWithBodyAndComments>(
        path + '/' + encodeURIComponent(docVersionId),
        undefined,
        signal,
      ),
  })
  const inRepo = new Set(
    tasks.data?.items.filter((t) => t.repos.some((r) => r.id === repoId)).map((t) => t.id),
  )
  const reviews = (list.data ?? []).filter(
    (r) =>
      inRepo.has(r.taskId) &&
      [r.taskName, r.title, r.taskId].some((v) =>
        v.toLowerCase().includes(q.trim().toLowerCase()),
      ) &&
      (!r.awaitingReview || r.currentVersionIndex > 1),
  )
  const decided =
    versions.data?.filter((v) => ['approved', 'rejected', 'iterated'].includes(v.decision)) ?? []
  const error = [tasks, list, versions, doc].find((r) => r.error)
  const taskLabel = zh ? '已提交评审' : 'Submitted review',
    versionLabel = zh ? '已决定版本' : 'Decided version',
    commentLabel = zh ? '归档评语' : 'Archived comment'
  return (
    <div className="review-experiment__stack">
      <Field label={zh ? '搜索本仓任务' : 'Find repository task'}>
        <TextInput value={q} onChange={(q) => change({ ...emptySelection, q })} />
      </Field>
      {error ? (
        <ErrorBanner error={error.error} onRetry={() => void error.refetch()} />
      ) : tasks.isLoading || list.isLoading ? (
        <LoadingState size="compact" />
      ) : !reviews.length ? (
        <p>
          {zh
            ? '未找到已提交评审，试试搜索其他任务。'
            : 'No submitted reviews found. Search for another task.'}
        </p>
      ) : (
        <>
          <Field group label={taskLabel}>
            <Select
              ariaLabel={taskLabel}
              value={run}
              options={reviews.map((r) => ({
                value: r.nodeRunId,
                label: r.taskName + ' · ' + r.title,
                description: r.taskId + ' · ' + r.reviewNodeId,
              }))}
              onChange={(run) =>
                change({
                  ...emptySelection,
                  q,
                  run,
                  taskId: reviews.find((r) => r.nodeRunId === run)!.taskId,
                })
              }
            />
          </Field>
          {run &&
            (versions.isLoading ? (
              <LoadingState size="compact" />
            ) : decided.length ? (
              <Field group label={versionLabel}>
                <Select
                  ariaLabel={versionLabel}
                  value={docVersionId}
                  options={decided.map((v) => ({
                    value: v.id,
                    label: 'v' + v.versionIndex + ' · ' + term(zh, v.decision),
                    description: v.sourcePortName + ' · ' + v.id,
                  }))}
                  onChange={(docVersionId) => change({ ...value, docVersionId, commentId: '' })}
                />
              </Field>
            ) : (
              <span>{zh ? '没有已决定的版本' : 'No decided versions'}</span>
            ))}
          {docVersionId &&
            (doc.isLoading ? (
              <LoadingState size="compact" />
            ) : doc.data?.comments.length ? (
              <Field group label={commentLabel}>
                <Select
                  ariaLabel={commentLabel}
                  value={commentId}
                  options={doc.data.comments.map((c) => ({
                    value: c.id,
                    label: c.commentText,
                    description: [c.anchor.sectionPath, c.anchor.selectedText, c.author, c.id].join(
                      ' · ',
                    ),
                  }))}
                  onChange={(commentId) => change({ ...value, commentId })}
                />
              </Field>
            ) : (
              <span>{zh ? '此版本没有已提交评语' : 'No archived comments for this version'}</span>
            ))}
        </>
      )}
    </div>
  )
}
