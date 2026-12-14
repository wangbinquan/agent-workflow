import { lazy, Suspense, useRef, useState } from 'react'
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
  workflowRevision?: number
  origin?: EvaluationOrigin
  checkRef?: EvaluationCheckRef
  evaluationId?: string
  report?: number
  title?: string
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
export function EvaluationEntry(props: EvaluationEntryProps) {
  const { i18n } = useTranslation(),
    zh = (i18n.resolvedLanguage ?? i18n.language).startsWith('zh')
  const trigger = useRef<HTMLButtonElement>(null)
  const key = [
    'workflow-evaluation',
    props.workflowId,
    props.workflowRevision,
    props.checkRef?.id,
    props.checkRef?.revision,
    props.origin?.subjectId,
    props.origin?.theme,
    props.evaluationId,
    props.report,
  ].join('/')
  const [open, setOpen] = useState(() => !!restore(key))
  function keep(loc: EvaluationLocation | null) {
    try {
      if (loc) window.sessionStorage.setItem(key, JSON.stringify(loc))
      else window.sessionStorage.removeItem(key)
    } catch {
      /* Optional navigation state */
    }
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="btn btn--sm"
        onClick={() => setOpen(true)}
        data-testid="evaluation-entry"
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
      {open && (
        <Suspense fallback={<LoadingState size="compact" />}>
          <Workspace
            entry={props}
            trigger={trigger}
            initial={restore(key)}
            keep={keep}
            close={() => {
              keep(null)
              setOpen(false)
            }}
          />
        </Suspense>
      )}
    </>
  )
}
