// RFC-151 PR-4 — shared shell of the two admin memory dialogs.
//
// <MemoryNewDialog> (POST /api/memories) and <MemoryEditDialog>
// (diff → PATCH /api/memories/:id) forked the exact same chrome: Dialog
// skeleton + cancel/save footer, the scope options (fetched only while open,
// useMemoryScopeOptions) and the validate-before-submit gate. This shell owns
// all of that; the dialogs keep only what genuinely differs — form seeding, the
// submit payload (create vs diff + eager cache write) and error-text mapping.
//
// The caller owns the mutation, so:
//   - `pending` drives the disabled states + the close guard,
//   - `errorText` is the already-mapped message (Edit special-cases
//     memory-terminal-status before falling back to describeApiError),
//   - `onSubmit` fires only when the form validates and nothing is in
//     flight (same double-guard the dialogs used to carry themselves).

import { useTranslation } from 'react-i18next'
import { Dialog } from '@/components/Dialog'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { SCOPE_TABS } from '@/lib/memory'
import { MemoryFormFields, validateMemoryForm, type useMemoryFormState } from './MemoryFormFields'
import { useMemoryScopeOptions } from './useMemoryScopeOptions'

export interface MemoryDialogShellProps {
  open: boolean
  onClose: () => void
  /** Resolved dialog title (memory.newDialogTitle / memory.editDialogTitle). */
  title: string
  /** Testid base — 'memory-new-dialog' | 'memory-edit-dialog'; the footer
   *  buttons and error box derive `-cancel` / `-save` / `-error` from it. */
  testid: string
  /** The caller-seeded form handle (create: empty; edit: entity seed). */
  form: ReturnType<typeof useMemoryFormState>
  /** True while the caller's mutation is in flight. */
  pending: boolean
  /** Already-mapped mutation error message, or null when clean. */
  errorText: string | null
  onSubmit: () => void
  /** Freeze scope independently from content fields (approved/archived edit). */
  scopeDisabled?: boolean
  scopeDisabledReason?: string
  /** Keeps this Dialog mounted while an edit detail request resolves. */
  contentState?: { status: 'loading' } | { status: 'error'; error: unknown; onRetry: () => void }
}

export function MemoryDialogShell(props: MemoryDialogShellProps) {
  const { t } = useTranslation()
  const errors = validateMemoryForm(
    props.form.state,
    t as (k: string, o?: Record<string, unknown>) => string,
  )
  const isInvalid = Object.keys(errors).length > 0

  const scopes = useMemoryScopeOptions(
    props.open && props.contentState === undefined ? SCOPE_TABS : [],
  )

  return (
    <Dialog
      open={props.open}
      onClose={() => {
        if (props.pending) return
        props.onClose()
      }}
      title={props.title}
      size="md"
      data-testid={props.testid}
      footer={
        <>
          <button
            type="button"
            className="btn btn--sm"
            onClick={props.onClose}
            disabled={props.pending}
            data-testid={`${props.testid}-cancel`}
          >
            {t('memory.formCancel')}
          </button>
          {props.contentState === undefined && (
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={() => {
                if (isInvalid || props.pending) return
                props.onSubmit()
              }}
              disabled={isInvalid || props.pending}
              data-testid={`${props.testid}-save`}
            >
              {t('memory.formSave')}
            </button>
          )}
        </>
      }
    >
      {props.contentState?.status === 'loading' ? (
        <LoadingState label={t('memory.loadingEdit')} />
      ) : props.contentState?.status === 'error' ? (
        <ErrorBanner error={props.contentState.error} onRetry={props.contentState.onRetry} />
      ) : (
        <>
          {props.errorText !== null && (
            <ErrorBanner error={props.errorText} testid={`${props.testid}-error`} />
          )}
          <MemoryFormFields
            state={props.form.state}
            errors={errors}
            onScopeType={props.form.setScopeType}
            onScopeId={props.form.setScopeId}
            onTitle={props.form.setTitle}
            onBodyMd={props.form.setBodyMd}
            onTags={props.form.setTags}
            agents={scopes.agent.options}
            workflows={scopes.workflow.options}
            repos={scopes.repo.options}
            repoGroups={scopes.repo_group.options}
            disabled={props.pending}
            scopeDisabled={props.scopeDisabled}
            scopeDisabledReason={props.scopeDisabledReason}
          />
        </>
      )}
    </Dialog>
  )
}
