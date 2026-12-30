// RFC-239 §G7 / RFC-731 — the manually-triggered AI change narrative. What the
// last generation came to (running / failed / interrupted / canceled), an
// outdated narrative and a refused request are lines at the TOP of the card:
// outside the fold and outside the bounded scroll area, so none of them can be
// hidden. The narrative itself (overview + reading order; group sentences
// render in the sidebar group headers) stays readable through all of them.
// Members trigger; everyone reads. A digest mismatch against the CURRENT
// structural response marks the narrative stale (both values are
// backend-computed — the frontend only compares).

import { useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type {
  ChangeNarrative,
  ChangeNarrativeLastAttempt,
  ChangeNarrativeStatus,
} from '@agent-workflow/shared'
import { cancelChangeNarrativeEndpoint } from '@agent-workflow/shared/api/workspaceInsight'
import { api, ApiError } from '@/api/client'
import { callEndpoint } from '@/api/endpoint'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { useExecutionAvailability } from '@/hooks/useExecutionAvailability'
import { resolveApiError } from '@/i18n/errors'

/** localStorage key remembering the fold, per task. */
const collapseKey = (taskId: string): string => `aw:changes-narrative-collapsed:${taskId}`

const narrativeKey = (taskId: string) => ['tasks', taskId, 'change-narrative'] as const
const narrativePath = (taskId: string): string =>
  `/api/tasks/${encodeURIComponent(taskId)}/change-narrative`

/** Read whether or not there is a diff: a narrative outlives the worktree it describes (RFC-731). */
export function useChangeNarrative(taskId: string) {
  return useQuery<ChangeNarrativeStatus | null>({
    queryKey: narrativeKey(taskId),
    queryFn: async ({ signal }) => {
      try {
        return await api.get<ChangeNarrativeStatus>(narrativePath(taskId), undefined, signal)
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null // button state
        throw err
      }
    },
    refetchInterval: (q) => (q.state.data?.status === 'generating' ? 2000 : false),
    retry: false,
  })
}

/** What the card is told about reading the status, the same for everyone who draws it. */
export function narrativeReadState(query: ReturnType<typeof useChangeNarrative>) {
  return {
    status: query.data,
    readError: query.error,
    onRetryRead: () => void query.refetch(),
    // Reading again clears the error of a query that has no data yet. The count of failures tells this from the very
    // first read, for which nothing is drawn.
    rereading: query.data === undefined && query.isFetching && query.errorUpdateCount > 0,
  }
}

/** The narrative to show, also while another is generated. */
function narrativeOf(
  status: ChangeNarrativeStatus | null | undefined,
): ChangeNarrative | undefined {
  if (status == null) return undefined
  switch (status.status) {
    case 'ready':
    case 'generating':
      return status.narrative
    case 'failed':
    case 'interrupted':
    case 'canceled':
      return undefined
    default: {
      const unhandled: never = status
      return unhandled
    }
  }
}

/** How the last generation ended when it left no new narrative, with or without an earlier one. */
function lastAttemptOf(
  status: ChangeNarrativeStatus | null | undefined,
): ChangeNarrativeLastAttempt | undefined {
  if (status == null) return undefined
  switch (status.status) {
    case 'ready':
      return status.lastAttempt
    case 'generating':
      return undefined
    case 'failed':
      return { outcome: 'failed', code: status.code, message: status.message, at: status.at }
    case 'interrupted':
    case 'canceled':
      return { outcome: status.status, at: status.at }
    default: {
      const unhandled: never = status
      return unhandled
    }
  }
}

/** The stored code in the reader's language; the original text stays in the banner's details. */
function NarrativeFailure({
  attempt,
  action,
}: {
  attempt: Extract<ChangeNarrativeLastAttempt, { outcome: 'failed' }>
  action: ReactNode
}) {
  const { t } = useTranslation()
  const error = new ApiError(0, attempt.code, attempt.message)
  return (
    <ErrorBanner
      error={error}
      action={action}
      testid="change-narrative-failed"
      message={t('tasks.changesNarrativeFailed', { reason: resolveApiError(error).title })}
    />
  )
}

/** What the last generation came to, one line at the top of the card. */
function LastAttemptLine({
  attempt,
  retry,
}: {
  attempt: ChangeNarrativeLastAttempt
  retry: ReactNode
}) {
  const { t } = useTranslation()
  switch (attempt.outcome) {
    case 'failed':
      return <NarrativeFailure attempt={attempt} action={retry} />
    case 'interrupted':
      return (
        <NoticeBanner
          tone="warning"
          size="compact"
          action={retry}
          testid="change-narrative-interrupted"
        >
          {t('tasks.changesNarrativeInterrupted')}
        </NoticeBanner>
      )
    case 'canceled':
      return (
        <NoticeBanner tone="info" size="compact" testid="change-narrative-canceled">
          {t('tasks.changesNarrativeCanceled')}
        </NoticeBanner>
      )
    default: {
      const unhandled: never = attempt
      return unhandled
    }
  }
}

export function ChangeNarrativeCard({
  taskId,
  status,
  contentDigest,
  onJumpToRef,
  readError,
  onRetryRead,
  canGenerate = true,
  rereading = false,
}: {
  taskId: string
  status: ChangeNarrativeStatus | null | undefined
  /** The CURRENT structural response's digest (backend-computed). */
  contentDigest?: string
  /** Jump to a reading-order ref (group key or file path). */
  onJumpToRef?: (ref: string) => void
  /** The status could not be read; whatever was read before stays visible. */
  readError?: unknown
  onRetryRead?: () => void
  /** false when no change can be listed (or the worktree is gone): no button that generates. Canceling is not one. */
  canGenerate?: boolean
  /** The first read failed and is being repeated: keep the card and show that it loads. */
  rereading?: boolean
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const execution = useExecutionAvailability('task')
  // One mutation for both commands: a refusal of either is replaced by the next click on any of them.
  const command = useMutation<unknown, unknown, 'generate' | 'cancel'>({
    mutationFn: async (kind) => {
      // Canceling only changes the record, so it needs no execution authority.
      if (kind === 'cancel')
        return callEndpoint(cancelChangeNarrativeEndpoint, { params: { id: taskId } })
      execution.assertAvailable()
      return api.post(narrativePath(taskId), { scope: 'task' })
    },
    onSettled: () => qc.invalidateQueries({ queryKey: narrativeKey(taskId) }),
  })
  // Collapsible (user feedback: the walkthrough box eats vertical space once
  // read). Folded state is remembered per task.
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(collapseKey(taskId)) === '1'
    } catch {
      return false
    }
  })
  const toggleCollapsed = (): void =>
    setCollapsed((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(collapseKey(taskId), next ? '1' : '0')
      } catch {
        /* private mode — session-only fold */
      }
      return next
    })

  const hasReadError = readError !== null && readError !== undefined
  // Nothing to show: the first read is still out, or nothing was ever generated and nothing can be.
  if (!hasReadError && !rereading && (status === undefined || (status === null && !canGenerate))) {
    return null
  }

  const narrative = narrativeOf(status)
  const attempt = lastAttemptOf(status)
  const generating = status?.status === 'generating'
  const stale =
    !generating &&
    narrative !== undefined &&
    contentDigest !== undefined &&
    narrative.inputDigest !== contentDigest
  // A failed or interrupted generation offers "Retry" on its own line.
  const offersRetry = attempt !== undefined && attempt.outcome !== 'canceled'

  const generateButton = (label: string, size: 'btn--xs' | 'btn--sm' = 'btn--xs'): ReactNode =>
    canGenerate ? (
      <button
        type="button"
        className={`btn ${size}`}
        disabled={generating || command.isPending || !execution.available}
        title={execution.unavailableReason}
        onClick={() => command.mutate('generate')}
      >
        {label}
      </button>
    ) : undefined

  return (
    <div
      className="changes__narrative"
      data-testid={narrative === undefined ? 'change-narrative-empty' : 'change-narrative'}
    >
      {hasReadError && (
        <ErrorBanner error={readError} onRetry={onRetryRead} testid="change-narrative-read-error" />
      )}
      {rereading && !hasReadError && <LoadingState size="compact" />}
      {generating && (
        <NoticeBanner
          tone="info"
          size="compact"
          testid="change-narrative-generating"
          action={
            <button
              type="button"
              className="btn btn--xs"
              disabled={command.isPending}
              onClick={() => command.mutate('cancel')}
            >
              {t('common.cancel')}
            </button>
          }
        >
          {t('tasks.changesNarrativeGenerating')}
        </NoticeBanner>
      )}
      {attempt !== undefined && (
        <LastAttemptLine
          attempt={attempt}
          retry={generateButton(t('tasks.changesNarrativeRetry'))}
        />
      )}
      {stale && (
        // No button of its own: "Regenerate" is next to the title, right below.
        <NoticeBanner tone="warning" size="compact" testid="change-narrative-stale">
          {t('tasks.changesNarrativeStale')}
        </NoticeBanner>
      )}
      {command.error !== null && (
        <ErrorBanner error={command.error} testid="change-narrative-rejected" />
      )}

      {narrative !== undefined && (
        <div className="changes__narrative-head">
          <button
            type="button"
            className="changes__outline-fold changes__narrative-fold"
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
          >
            {collapsed ? '▸' : '▾'} {t('tasks.changesNarrativeTitle')}
          </button>
          {generateButton(t('tasks.changesNarrativeRegenerate'))}
        </div>
      )}
      {narrative !== undefined && !collapsed && (
        <div className="changes__narrative-body">
          <div className="changes__narrative-overview">{narrative.overview}</div>
          {narrative.readingOrder.length > 0 && (
            <ol className="changes__narrative-order">
              {narrative.readingOrder.map((step, i) => (
                <li key={`${step.ref}-${i}`}>
                  {onJumpToRef !== undefined ? (
                    <button
                      type="button"
                      className="changes__narrative-ref"
                      onClick={() => onJumpToRef(step.ref)}
                    >
                      {step.ref}
                    </button>
                  ) : (
                    <span className="changes__narrative-ref">{step.ref}</span>
                  )}
                  <span className="changes__narrative-why">{step.why}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      {/* Never generated, or canceled with nothing earlier to return to. */}
      {status !== undefined &&
        narrative === undefined &&
        !generating &&
        !offersRetry &&
        canGenerate && (
          <div className="changes__narrative-head">
            {generateButton(t('tasks.changesNarrativeGenerate'), 'btn--sm')}
          </div>
        )}
    </div>
  )
}

/** RFC-731 — the narrative by itself, read-only, where no diff can be drawn at all. */
export function StandaloneChangeNarrative({ taskId }: { taskId: string }) {
  const narrative = useChangeNarrative(taskId)
  return (
    <ChangeNarrativeCard taskId={taskId} {...narrativeReadState(narrative)} canGenerate={false} />
  )
}

/** Group-key → sentence map for the sidebar group headers. */
export function narrativeGroupSummaries(
  status: ChangeNarrativeStatus | null | undefined,
): ReadonlyMap<string, string> {
  return new Map((narrativeOf(status)?.groups ?? []).map((g) => [g.key, g.summary]))
}
