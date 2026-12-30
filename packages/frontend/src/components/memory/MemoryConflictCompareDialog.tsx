// RFC-041 PR4 / RFC-746 — a candidate beside the memory that its distillation
// named, be it a conflict, an update or a repetition.
//
// Neither side is a copy: the candidate is handed in as the queue has it now,
// the existing memory is read by its id. Either can change, or go, while the
// dialog is open. What keeps the candidate from taking the other's place is said
// in words, so that the grey button is never without a reason, and a refusal by
// the server is shown in here.

import { useQuery } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Memory, MemoryCandidatePromote } from '@agent-workflow/shared'
import { api, ApiError } from '@/api/client'
import { Dialog } from '@/components/Dialog'
import { ErrorBanner } from '@/components/ErrorBanner'
import { FeedbackStack } from '@/components/FeedbackStack'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { MEMORY_QUERY_KEYS } from '@/hooks/useMemoryWs'
import { replacementObstacle, type ReplacementObstacle } from '@/lib/memory'
import { useMemoryScopeOptions, type MemoryScopeOptions } from './useMemoryScopeOptions'
import { usePromoteCandidate } from './usePromoteCandidate'

export interface MemoryConflictCompareDialogProps {
  /** The candidate as the queue has it now; null once it has left the queue. */
  candidate: Memory | null
  /** The memory that the candidate names. */
  referenceMemoryId: string
  onClose: () => void
}

export function MemoryConflictCompareDialog({
  candidate,
  referenceMemoryId,
  onClose,
}: MemoryConflictCompareDialogProps) {
  const { t } = useTranslation()
  // The memory that the candidate names, until the user asks for its replacement.
  const [existingId, setExistingId] = useState(referenceMemoryId)
  const existing = useQuery<{ memory: Memory }>({
    queryKey: MEMORY_QUERY_KEYS.detail(existingId),
    queryFn: ({ signal }) =>
      api.get<{ memory: Memory }>(
        `/api/memories/${encodeURIComponent(existingId)}`,
        undefined,
        signal,
      ),
    // Read anew at every opening: what is decided on is the text of today.
    staleTime: 0,
    retry: false,
  })
  // An answer from before a failed read may still be there. It does not count.
  const existingMemory = existing.error === null ? existing.data?.memory : undefined
  const scopes = useMemoryScopeOptions(
    [existingMemory, candidate].flatMap((memory) => (memory == null ? [] : [memory.scopeType])),
  )
  const promote = usePromoteCandidate()

  const obstacle =
    candidate === null || existingMemory === undefined
      ? null
      : replacementObstacle(existingMemory, candidate)
  // Approved by somebody else a moment ago, the candidate is the replacement
  // itself until the queue has been read again.
  const replacementId =
    obstacle === 'superseded' && existingMemory?.supersededById !== candidate?.id
      ? (existingMemory?.supersededById ?? null)
      : null

  const decide = (id: string, body: MemoryCandidatePromote) =>
    promote.mutate({ id, body }, { onSuccess: onClose })

  return (
    <Dialog
      open
      onClose={onClose}
      // A refusal is shown in here, so the dialog stays until there is an answer.
      dismissDisabled={promote.isPending}
      title={t('memory.conflictDialog.title')}
      size="lg"
      // Two long texts and nothing in them that takes the focus: the keyboard scrolls them from here.
      bodyTabIndex={0}
      data-testid="memory-conflict-compare-dialog"
      panelClassName="memory-compare-dialog"
      footer={
        candidate?.canManage === true ? (
          <>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => decide(candidate.id, { action: 'reject' })}
              disabled={promote.isPending}
              data-testid="memory-compare-reject"
            >
              {t('memory.action.reject')}
            </button>
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={() =>
                decide(candidate.id, {
                  action: 'approve_and_supersede',
                  supersedeIds: [existingId],
                })
              }
              disabled={promote.isPending || existingMemory === undefined || obstacle !== null}
              data-testid="memory-compare-approve-supersede"
            >
              {t('memory.action.approveSupersede')}
            </button>
          </>
        ) : undefined
      }
    >
      {candidate === null ? (
        // The news of the user's own decision can be here before the answer to it.
        promote.isPending ? (
          <LoadingState size="compact" />
        ) : (
          <NoticeBanner tone="info" size="compact" testid="memory-compare-decided">
            {t('errors.memory-not-candidate')}
          </NoticeBanner>
        )
      ) : (
        <>
          <FeedbackStack>
            {promote.error !== null && (
              <ErrorBanner error={promote.error} testid="memory-compare-error" />
            )}
            {obstacle !== null && (
              <NoticeBanner
                tone="warning"
                size="compact"
                testid="memory-compare-obstacle"
                action={
                  replacementId !== null && (
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => {
                        promote.reset()
                        setExistingId(replacementId)
                      }}
                      disabled={promote.isPending}
                      data-testid="memory-compare-with-replacement"
                    >
                      {t('memory.conflictDialog.compareWithReplacement')}
                    </button>
                  )
                }
              >
                {obstacleText(obstacle, t)}
              </NoticeBanner>
            )}
          </FeedbackStack>
          <div className="memory-compare">
            <section className="memory-compare__col" data-testid="memory-compare-existing">
              <h3 className="memory-compare__col-title">{t('memory.conflictDialog.existing')}</h3>
              {existing.isLoading ? (
                <LoadingState size="compact" />
              ) : existing.error instanceof ApiError && existing.error.status === 404 ? (
                <NoticeBanner tone="warning" size="compact">
                  {t('memory.conflictDialog.existingDeleted')}
                </NoticeBanner>
              ) : existing.error !== null ? (
                <ErrorBanner error={existing.error} onRetry={() => void existing.refetch()} />
              ) : existingMemory !== undefined ? (
                <MemoryPreview memory={existingMemory} scopes={scopes} />
              ) : null}
            </section>
            <section className="memory-compare__col" data-testid="memory-compare-candidate">
              <h3 className="memory-compare__col-title">{t('memory.conflictDialog.candidate')}</h3>
              <MemoryPreview memory={candidate} scopes={scopes} />
            </section>
          </div>
        </>
      )}
    </Dialog>
  )
}

function obstacleText(obstacle: ReplacementObstacle, t: TFunction): string {
  switch (obstacle) {
    case 'other-scope':
      return t('memory.conflictDialog.scopesDiffer')
    case 'archived':
      return t('memory.conflictDialog.existingArchived')
    case 'superseded':
      return t('memory.conflictDialog.existingSuperseded')
    case 'fused':
      return t('memory.conflictDialog.existingFused')
    case 'not-in-use':
      return t('errors.supersede-target-not-approved')
  }
}

/** Whose the memory is. Null for the global scope, and until the names are here. */
function scopeName(memory: Memory, scopes: MemoryScopeOptions): string | null {
  if (memory.scopeType === 'global') return null
  const { options, isLoading } = scopes[memory.scopeType]
  const target = options.find((option) => option.id === memory.scopeId)
  // Deleted, or not for this user to see: the id still tells two apart.
  return target?.label ?? (isLoading ? null : memory.scopeId)
}

function MemoryPreview({ memory, scopes }: { memory: Memory; scopes: MemoryScopeOptions }) {
  const { t } = useTranslation()
  const name = scopeName(memory, scopes)
  return (
    <div className="memory-compare__preview">
      <h4 className="memory-compare__title">{memory.title}</h4>
      <div className="memory-row__meta">
        <span className={`memory-row__scope memory-row__scope--${memory.scopeType}`}>
          {t(`memory.scope.${memory.scopeType}`)}
        </span>
        {name !== null && <span className="memory-compare__scope-name">{name}</span>}
        <span className={`memory-row__status memory-row__status--${memory.status}`}>
          {t(`memory.status.${memory.status}`)}
        </span>
        <span className="memory-row__version">v{memory.version}</span>
      </div>
      <pre className="memory-compare__body">{memory.bodyMd}</pre>
      <div className="memory-compare__tags-label muted">{t('memory.conflictDialog.tagsLabel')}</div>
      <div className="memory-compare__tags">
        {memory.tags.length === 0 ? (
          <span className="muted">{t('common.emDash')}</span>
        ) : (
          memory.tags.map((tag) => (
            <span key={tag} className="memory-row__tag">
              {tag}
            </span>
          ))
        )}
      </div>
    </div>
  )
}
