// RFC-041/RFC-305 PR4 — row-level permission-gated approval queue.
//
// Lists every status='candidate' memory and exposes [Approve] / [Reject], and
// [Compare] where the distillation named an existing memory. Rows expose
// server-computed `canManage`; action buttons fail closed when it is false.

import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Memory } from '@agent-workflow/shared'
import { api } from '@/api/client'
import { EmptyState } from '@/components/EmptyState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { FeedbackStack } from '@/components/FeedbackStack'
import { LoadingState } from '@/components/LoadingState'
import { MemoryConflictCompareDialog } from './MemoryConflictCompareDialog'
import { MemoryEditDialog } from './MemoryEditDialog'
import { usePromoteCandidate } from './usePromoteCandidate'
import { promoteActionToLabel, sourceKindLabel } from '@/lib/memory'

interface ListResponse {
  items: Memory[]
}

export function MemoryApprovalQueue() {
  const { t } = useTranslation()
  // `include=body` widens the list rows to full Memory shape so the card can
  // render bodyMd / sourceKind / sourceEventId / referenceMemoryId inline — without
  // it admins would approve candidates blind. See backend memory/inbound/http/memoryRoutes.ts.
  const candidates = useQuery<ListResponse>({
    queryKey: ['memories', 'candidates'],
    queryFn: ({ signal }) =>
      api.get<ListResponse>('/api/memories', { status: 'candidate', include: 'body' }, signal),
  })
  const promote = usePromoteCandidate()

  // Ids, not the row that was clicked: the comparison shows the candidate as the
  // queue has it now.
  const [comparing, setComparing] = useState<{
    candidateId: string
    referenceMemoryId: string
  } | null>(null)
  // RFC-201: clicking Edit mounts its stable loading/error/retry dialog shell
  // immediately; the dialog owns the canonical detail fetch.
  const [editingId, setEditingId] = useState<string | null>(null)
  const candidatesError = candidates.error !== null && candidates.error !== undefined
  if (candidates.data === undefined) {
    if (candidates.isLoading) return <LoadingState />
    if (candidatesError) {
      return <ErrorBanner error={candidates.error} onRetry={() => void candidates.refetch()} />
    }
    return <LoadingState />
  }
  const { items } = candidates.data
  // The list and badge share the exact server annotation oracle. Visible but
  // non-manageable candidates are not approval work for this actor.
  const rows = items.filter((memory) => memory.canManage === true)
  const approveError = promote.error !== null && (
    <div data-testid="memory-approve-error">
      <ErrorBanner error={promote.error} />
    </div>
  )

  return (
    <>
      {rows.length === 0 ? (
        <>
          <FeedbackStack variant="section">
            {candidatesError && (
              <ErrorBanner error={candidates.error} onRetry={() => void candidates.refetch()} />
            )}
            {approveError}
          </FeedbackStack>
          <EmptyState
            title={t('memory.emptyStates.candidates')}
            description={t('memory.emptyStates.candidatesDescription')}
            data-testid="memory-approval-queue-empty"
          />
        </>
      ) : (
        <div className="memory-approval-queue" data-testid="memory-approval-queue">
          {candidatesError && (
            <ErrorBanner error={candidates.error} onRetry={() => void candidates.refetch()} />
          )}
          <ul className="memory-approval-queue__list">
            {rows.map((mem) => (
              <CandidateCard
                key={mem.id}
                candidate={mem}
                canManage={mem.canManage === true}
                disabled={promote.isPending}
                onApprove={() => promote.mutate({ id: mem.id, body: { action: 'approve' } })}
                onReject={() => promote.mutate({ id: mem.id, body: { action: 'reject' } })}
                onCompare={(referenceMemoryId) =>
                  setComparing({ candidateId: mem.id, referenceMemoryId })
                }
                onEdit={mem.canManage === true ? () => setEditingId(mem.id) : undefined}
              />
            ))}
          </ul>
          {approveError}
        </div>
      )}
      {/* Beside the list, not in it: the last candidate can leave the queue while
          its dialog is open. */}
      {comparing !== null && (
        <MemoryConflictCompareDialog
          candidate={items.find((memory) => memory.id === comparing.candidateId) ?? null}
          referenceMemoryId={comparing.referenceMemoryId}
          onClose={() => setComparing(null)}
        />
      )}
      {editingId !== null && (
        <MemoryEditDialog open onClose={() => setEditingId(null)} memoryId={editingId} />
      )}
    </>
  )
}

interface CandidateCardProps {
  candidate: Memory
  canManage: boolean
  disabled: boolean
  onApprove: () => void
  onReject: () => void
  onCompare: (referenceMemoryId: string) => void
  /** RFC-201: present only when the server says this row is manageable. */
  onEdit?: () => void
}

function CandidateCard({
  candidate,
  canManage,
  disabled,
  onApprove,
  onReject,
  onCompare,
  onEdit,
}: CandidateCardProps) {
  const { t } = useTranslation()
  const label =
    candidate.distillAction !== null
      ? promoteActionToLabel(candidate.distillAction, candidate.referenceMemoryId)
      : null
  const referenceMemoryId =
    candidate.distillAction === 'new' ? null : (candidate.referenceMemoryId ?? null)
  const unnamed = candidate.distillAction !== 'new' && referenceMemoryId === null
  return (
    <li className="memory-candidate-card" data-testid={`memory-candidate-${candidate.id}`}>
      <header className="memory-candidate-card__head">
        <span
          className={`memory-row__scope memory-row__scope--${candidate.scopeType}`}
          data-testid={`memory-candidate-scope-${candidate.id}`}
        >
          {t(`memory.scope.${candidate.scopeType}`)}
        </span>
        <h3 className="memory-candidate-card__title">{candidate.title}</h3>
        {label !== null && (
          <span
            className={
              `memory-candidate-card__action-tag memory-candidate-card__action-tag--${candidate.distillAction}` +
              (unnamed ? ' memory-candidate-card__action-tag--unnamed' : '')
            }
          >
            {t(label.i18nKey, label.params)}
          </span>
        )}
      </header>
      <CollapsibleBody bodyMd={candidate.bodyMd} candidateId={candidate.id} />
      {candidate.tags.length > 0 && (
        <div className="memory-candidate-card__tags">
          {candidate.tags.map((tag) => (
            <span key={tag} className="memory-row__tag">
              {tag}
            </span>
          ))}
        </div>
      )}
      <div className="memory-candidate-card__meta muted">
        <code>{candidate.id}</code>
        {candidate.sourceEventId !== null && (
          <span>
            {t('memory.candidate.from', {
              kind: t(sourceKindLabel(candidate.sourceKind)),
              id: candidate.sourceEventId,
            })}
          </span>
        )}
      </div>
      <footer className="memory-candidate-card__actions">
        {onEdit !== undefined && (
          <button
            type="button"
            className="btn btn--sm"
            onClick={onEdit}
            disabled={!canManage || disabled}
            data-testid={`memory-candidate-${candidate.id}-edit`}
          >
            {t('memory.action.edit')}
          </button>
        )}
        {referenceMemoryId !== null && (
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => onCompare(referenceMemoryId)}
            data-testid={`memory-candidate-${candidate.id}-compare`}
          >
            {t('memory.action.compare')}
          </button>
        )}
        <button
          type="button"
          className="btn btn--sm"
          onClick={onReject}
          disabled={!canManage || disabled}
          data-testid={`memory-candidate-${candidate.id}-reject`}
        >
          {t('memory.action.reject')}
        </button>
        <button
          type="button"
          className="btn btn--sm btn--primary"
          onClick={onApprove}
          disabled={!canManage || disabled}
          data-testid={`memory-candidate-${candidate.id}-approve`}
        >
          {t('memory.action.approve')}
        </button>
      </footer>
    </li>
  )
}

/**
 * Approval card body: shows up to {@link COLLAPSE_LINE_THRESHOLD} lines by
 * default, with a [Show full body] / [Collapse] toggle when the body is longer.
 * Short bodies render fully and the toggle is omitted.
 *
 * The threshold is line-count based (newline-separated) rather than character
 * count: a single long paragraph wraps onto multiple visual lines via the CSS
 * `white-space: pre-wrap` rule on `.memory-candidate-card__body`, so once the
 * source has ≤ 8 newlines we trust the CSS to clamp visual height with
 * `max-height` (no toggle). Above the threshold we hide the rest behind the
 * toggle so the queue stays scannable when many candidates are queued.
 */
const COLLAPSE_LINE_THRESHOLD = 8

function countLines(s: string): number {
  let n = 1
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 10) n++
  }
  return n
}

function CollapsibleBody({ bodyMd, candidateId }: { bodyMd: string; candidateId: string }) {
  const { t } = useTranslation()
  const lineCount = countLines(bodyMd)
  const needsToggle = lineCount > COLLAPSE_LINE_THRESHOLD
  const [expanded, setExpanded] = useState(false)
  if (!needsToggle) {
    return (
      <pre
        className="memory-candidate-card__body"
        data-testid={`memory-candidate-${candidateId}-body`}
      >
        {bodyMd}
      </pre>
    )
  }
  return (
    <div className="memory-candidate-card__body-wrap">
      <pre
        className={`memory-candidate-card__body${expanded ? '' : ' memory-candidate-card__body--clamped'}`}
        data-testid={`memory-candidate-${candidateId}-body`}
        data-expanded={expanded ? 'true' : 'false'}
      >
        {bodyMd}
      </pre>
      <button
        type="button"
        className="btn btn--xs memory-candidate-card__body-toggle"
        onClick={() => setExpanded((v) => !v)}
        data-testid={`memory-candidate-${candidateId}-body-toggle`}
      >
        {expanded ? t('memory.action.collapseBody') : t('memory.action.expandBody')}
      </button>
    </div>
  )
}
