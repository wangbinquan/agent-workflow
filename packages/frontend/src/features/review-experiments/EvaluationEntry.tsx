import { lazy, Suspense, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  EvaluationCheckRef,
  EvaluationOrigin,
  EvaluationReportQuery,
} from '@agent-workflow/shared'
import { LoadingState } from '@/components/LoadingState'
const Workspace = lazy(() => import('./EvaluationWorkspace'))
export interface EvaluationEntryProps {
  workflowId?: string
  templateOnly?: boolean
  workflowRevision?: number
  origin?: EvaluationOrigin
  checkRef?: EvaluationCheckRef
  useExperience?: boolean
  checkId?: string
  scenario?: { groupId?: string; subjectId?: string; type?: string }
  evaluationId?: string
  candidateId?: string
  report?: number
  title?: string
  size?: 'md' | 'sm'
}
export interface EvaluationHistoryFilters {
  status: string
  page: number
  from: string
  to: string
  subject?: string
  revision?: number
}
export type EvaluationLocation = {
  id: string
  view: 'detail' | 'review' | 'report'
  revision?: number
  filters?: EvaluationReportQuery
  history?: EvaluationHistoryFilters
}
function restore(key: string) {
  try {
    const value = JSON.parse(
      window.sessionStorage.getItem(key) ?? 'null',
    ) as EvaluationLocation | null
    return value?.id && ['detail', 'report', 'review'].includes(value.view) ? value : null
  } catch {
    return null
  }
}
function entryKey(props: EvaluationEntryProps) {
  return [
    'workflow-evaluation',
    props.workflowId,
    props.templateOnly ? 'template' : '',
    props.workflowRevision,
    props.checkRef?.id,
    props.checkRef?.revision,
    props.checkRef?.trial?.id,
    props.useExperience,
    props.checkId,
    props.scenario?.groupId,
    props.scenario?.subjectId,
    props.scenario?.type,
    props.origin?.groupId,
    props.origin?.subjectId,
    props.origin?.theme,
    props.evaluationId,
    props.candidateId,
    props.report,
  ].join('/')
}

export function hasSavedEvaluation(entry: EvaluationEntryProps) {
  return !entry.candidateId && !!restore(entryKey(entry))
}

export function EvaluationDialog({
  entry,
  trigger,
  close,
}: {
  entry: EvaluationEntryProps
  trigger: RefObject<HTMLButtonElement | null>
  close: () => void
}) {
  const key = entryKey(entry)
  function keep(loc: EvaluationLocation | null) {
    try {
      if (entry.candidateId) return
      if (loc) window.sessionStorage.setItem(key, JSON.stringify(loc))
      else window.sessionStorage.removeItem(key)
    } catch {
      /* Optional navigation state */
    }
  }
  return (
    <Suspense fallback={<LoadingState size="compact" />}>
      <Workspace
        entry={entry}
        trigger={trigger}
        initial={entry.candidateId ? null : restore(key)}
        keep={keep}
        close={() => {
          keep(null)
          close()
        }}
      />
    </Suspense>
  )
}

// Keep the dialog mounted when creating the first workflow moves the button
// from the gallery's empty state to its header.
export function useEvaluationEntry(props: EvaluationEntryProps) {
  const { i18n } = useTranslation(),
    zh = (i18n.resolvedLanguage ?? i18n.language).startsWith('zh')
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(() => hasSavedEvaluation(props))
  return {
    button: (
      <button
        ref={trigger}
        type="button"
        className={props.size === 'md' ? 'btn' : 'btn btn--sm'}
        onClick={() => setOpen(true)}
        data-testid={props.candidateId ? 'evaluation-source' : 'evaluation-entry'}
      >
        {props.title ??
          (props.origin || props.checkRef
            ? zh
              ? '试一个改法'
              : 'Try a change'
            : zh
              ? '对照评测'
              : 'Compare workflows')}
      </button>
    ),
    dialog: open && (
      <EvaluationDialog entry={props} trigger={trigger} close={() => setOpen(false)} />
    ),
  }
}

export function EvaluationEntry(props: EvaluationEntryProps) {
  const { button, dialog } = useEvaluationEntry(props)
  return (
    <>
      {button}
      {dialog}
    </>
  )
}
