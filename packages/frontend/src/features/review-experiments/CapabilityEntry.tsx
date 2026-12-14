import { lazy, Suspense, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LoadingState } from '@/components/LoadingState'
import type { ObservationScopesQuery } from '@agent-workflow/shared'
const Workspace = lazy(() => import('./CapabilityWorkspace'))
export function CapabilityEntry(props: { window: ObservationScopesQuery }) {
  const { i18n } = useTranslation()
  const zh = (i18n.resolvedLanguage ?? i18n.language).startsWith('zh')
  const [range, show] = useState<ObservationScopesQuery>()
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button
        type="button"
        className="btn btn--sm"
        ref={trigger}
        data-testid="capability-entry"
        onClick={() => {
          const { from, to, tzOffset } = props.window
          show({ from, to, tzOffset })
        }}
      >
        {zh ? '能力分组' : 'Capability groups'}
      </button>
      {range && (
        <Suspense fallback={<LoadingState size="compact" />}>
          <Workspace zh={zh} range={range} trigger={trigger} close={() => show(undefined)} />
        </Suspense>
      )}
    </>
  )
}
