import { lazy, Suspense, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LoadingState } from '@/components/LoadingState'

const Workspace = lazy(() => import('./ReviewCheckWorkspace'))
export interface CheckEntryProps {
  taskId: string
  docVersionId?: string
  commentId?: string
  pending?: boolean
  pinned?: CheckLocation
}
export interface CheckLocation {
  repoId: string
  id: string
  trialId: string
  revision: number | null
}
function restore(key: string) {
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return null
    const item = JSON.parse(raw) as CheckLocation
    return typeof item.id === 'string' && typeof item.repoId === 'string' ? item : null
  } catch {
    return null
  }
}
/** Mounted on an archived bubble or a task. No network request until opened. */
export function ReviewCheckEntry(props: CheckEntryProps) {
  const { i18n } = useTranslation()
  const zh = (i18n.resolvedLanguage ?? i18n.language).startsWith('zh')
  const key = ['review-check', props.taskId, props.docVersionId, props.commentId].join('/')
  const trigger = useRef<HTMLButtonElement>(null)
  const [initial] = useState(() => restore(key))
  const [open, setOpen] = useState(!props.pinned && !!initial)
  const keep = (loc: CheckLocation | null) => {
    if (props.pinned) return
    try {
      if (loc) window.sessionStorage.setItem(key, JSON.stringify(loc))
      else window.sessionStorage.removeItem(key)
    } catch {
      /* optional navigation state */
    }
  }
  if (props.pending)
    return (
      <span className="muted">
        {zh
          ? '提交后可引用同仓评语，试用需另选可用快照'
          : 'Reuse submitted repository comments with an available trial snapshot'}
      </span>
    )
  return (
    <span onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        ref={trigger}
        className={props.commentId ? 'btn btn--xs' : 'btn'}
        onClick={(event) => {
          event.stopPropagation()
          setOpen(true)
        }}
      >
        {props.pinned
          ? (props.pinned.trialId
              ? zh
                ? '查看试用 v'
                : 'View trial v'
              : zh
                ? '查看冻结检查 v'
                : 'View check v') + props.pinned.revision
          : props.commentId
            ? zh
              ? '下次也检查'
              : 'Check next time'
            : zh
              ? '同仓检查'
              : 'Repository checks'}
      </button>
      {open && (
        <Suspense fallback={<LoadingState size="compact" />}>
          <Workspace
            entry={props}
            trigger={trigger}
            initial={props.pinned ?? restore(key)}
            keep={keep}
            close={() => {
              keep(null)
              setOpen(false)
            }}
          />
        </Suspense>
      )}
    </span>
  )
}
