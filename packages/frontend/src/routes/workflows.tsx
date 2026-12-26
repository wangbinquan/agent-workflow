// Workflows list — RFC-191 card gallery. Each card opens the xyflow editor
// at /workflows/$id (whole card = stretched link);「启动」deep-links the task
// wizard with the workflow preselected. Creation stays the QUICK-CREATE
// dialog (name + description only — the definition starts empty; all canvas
// editing happens on the editor page), mirroring the RFC-164 pattern.
// Delete / export live in the EDITOR header (RFC-191: no list-level delete).

import { EvaluationEntry, useEvaluationEntry } from '@/features/review-experiments/EvaluationEntry'
import { ResourcePackageImportDialog } from '@/components/ResourcePackageImportDialog'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { createRoute, redirect, useNavigate, useRouterState } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CreateWorkflow, WorkflowDetail, WorkflowListItem } from '@agent-workflow/shared'
import { api } from '@/api/client'
import { useResourceList } from '@/hooks/useResourceList'
import { ownPageHref } from '@/lib/page-location'
import { describeApiError } from '@/i18n'
import { QuickCreateDialog } from '@/components/QuickCreateDialog'
import { ResourceBadges } from '@/components/ResourceBadges'
import { ResourceGalleryPage, type GalleryCardItem } from '@/components/gallery/ResourceGalleryPage'
import { WORKFLOW_ICON } from '@/components/icons/resourceIcons'
import { buildQuickCreateWorkflowPayload } from '@/lib/workflow-form'
import { IntentEntryButton } from '@/components/IntentEntryButton'
import { useActor, usePermission } from '@/hooks/useActor'
import { Route as RootRoute } from './__root'

export interface WorkflowsSearch extends Record<string, unknown> {
  create?: boolean
}

export function validateWorkflowsSearch(raw: Record<string, unknown>): WorkflowsSearch {
  const out: WorkflowsSearch = { ...raw }
  if (raw.create === true || raw.create === 1 || raw.create === '1') out.create = true
  else delete out.create
  return out
}

export function withoutWorkflowCreate(search: WorkflowsSearch): WorkflowsSearch {
  const next = { ...search }
  delete next.create
  return next
}

export const Route = createRoute({
  getParentRoute: () => RootRoute,
  path: '/workflows',
  component: WorkflowsPage,
  validateSearch: validateWorkflowsSearch,
})

// Retired creation URL — the full-page creator is gone, but old bookmarks /
// browser history may still open it. Redirect to the list page (the dialog
// lives there); registered before '/workflows/$id' so "new" never resolves
// as a workflow id.
export const NewRedirectRoute = createRoute({
  getParentRoute: () => RootRoute,
  path: '/workflows/new',
  beforeLoad: () => {
    throw redirect({ to: '/workflows' })
  },
})

function WorkflowsPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const routeNavigate = Route.useNavigate()
  const search = Route.useSearch()
  // True as soon as a navigation to another page is pending; this component is
  // still mounted then and must not write /workflows back over it.
  const leaving = useRouterState({
    select: (state) => ownPageHref(state.location, '/workflows') === null,
  })
  const qc = useQueryClient()
  const actor = useActor()
  const authoritySettled = actor.status === 'success' && actor.fetchStatus === 'idle'
  const canCreate = usePermission('workflows:create')
  // RFC-151 PR-3 — shared list shell: query + owner lookup. The delete
  // mutation is unused here since RFC-191 (delete lives in the editor header).
  const { data, isLoading, error, owners } = useResourceList<WorkflowListItem>({
    queryKey: ['workflows'],
    endpoint: '/api/workflows',
  })

  // Quick create — name + description only; navigate straight into the
  // editor (where the empty definition gets built out) on success.
  const [createSurface, setCreateSurface] = useState<'none' | 'quick' | 'package'>('none')
  const [createName, setCreateName] = useState('')
  const [createDescription, setCreateDescription] = useState('')
  const createTriggerRef = useRef<HTMLButtonElement | null>(null)
  // Mirrors createOpen for the mutation callback: dismissing the dialog while
  // a slow POST is in flight must NOT yank the user into the editor when the
  // response lands later (the card still appears via the list invalidation).
  const createOpenRef = useRef(false)
  const setCreateSurfaceTracked = useCallback((surface: 'none' | 'quick' | 'package'): void => {
    createOpenRef.current = surface === 'quick'
    setCreateSurface(surface)
  }, [])
  const create = useMutation({
    mutationFn: (body: CreateWorkflow): Promise<WorkflowDetail> => api.post('/api/workflows', body),
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: ['workflows'] })
      qc.setQueryData(['workflows', created.id], created)
      if (!createOpenRef.current) return
      setCreateSurfaceTracked('none')
      navigate({ to: '/workflows/$id', params: { id: created.id } })
    },
  })
  const builtCreate = buildQuickCreateWorkflowPayload({
    name: createName,
    description: createDescription,
  })

  const resetCreate = create.reset
  const openCreate = useCallback((): void => {
    if (!canCreate) return
    setCreateName('')
    setCreateDescription('')
    resetCreate()
    setCreateSurfaceTracked('quick')
  }, [canCreate, resetCreate, setCreateSurfaceTracked])

  // RFC-198 one-shot deep action. Replacing the flagged entry means closing,
  // refreshing the canonical URL, Back, and Forward cannot replay the dialog.
  // Functional search preserves adjacent/future search keys.
  const deepCreateConsumedRef = useRef(false)
  useEffect(() => {
    if (search.create !== true) {
      deepCreateConsumedRef.current = false
      return
    }
    // Permission hooks fail closed while /api/auth/me is pending. Do not
    // consume a one-shot deep action during that transient state: doing so
    // would canonicalize the URL without ever opening the authorized dialog.
    if (!authoritySettled) return
    // The user has already left for another page: the request to create goes with them.
    if (leaving) return
    if (deepCreateConsumedRef.current) return
    deepCreateConsumedRef.current = true
    openCreate()
    void routeNavigate({
      search: (previous) => withoutWorkflowCreate(previous),
      replace: true,
    })
  }, [authoritySettled, leaving, openCreate, routeNavigate, search.create])

  // Gallery items — updatedAt desc (freshest first). RFC-311 (C2): the list
  // API now sends a server-computed nodeCount instead of every definition.
  const items = useMemo<GalleryCardItem[] | undefined>(
    () =>
      data === undefined
        ? undefined
        : data
            .slice()
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map((w) => ({
              key: w.id,
              kind: 'workflow' as const,
              title: w.name,
              subtitle: w.description === '' ? undefined : w.description,
              searchText: [
                `v${w.version}`,
                t('workflows.cardNodes', { count: w.nodeCount }),
                w.visibility === 'private' ? t('acl.privateChip') : '',
                w.ownerUserId != null
                  ? (owners.get(w.ownerUserId)?.displayName ?? w.ownerUserId)
                  : '',
              ].join(' '),
              subtitleFallback: t('workflows.noDescription'),
              badges: (
                <ResourceBadges
                  visibility={w.visibility}
                  ownerUserId={w.ownerUserId}
                  owners={owners}
                />
              ),
              meta: (
                <>
                  <span className="chip chip--tight">
                    {t('workflows.cardNodes', { count: w.nodeCount })}
                  </span>
                  <span className="chip chip--tight">v{w.version}</span>
                </>
              ),
              updatedAt: w.updatedAt,
              to: '/workflows/$id' as const,
              params: { id: w.id },
              launch: { kind: 'workflow' as const, workflow: w.id },
              secondaryAction: w.evaluationSource && (
                <EvaluationEntry
                  candidateId={w.id}
                  evaluationId={w.evaluationSource.id}
                  report={w.evaluationSource.report}
                  title={t('workflows.sourceReport', {
                    variant: w.evaluationSource.variant,
                    report: w.evaluationSource.report,
                  })}
                />
              ),
              testid: `workflow-card-${w.name}`,
            })),
    [data, owners, t],
  )

  // The same stable primary action moves between the header (items / no-match)
  // and the genuine-empty state. Keeping one element also keeps Dialog focus
  // restoration pointed at whichever trigger is currently connected.
  const createAction = (
    <button
      type="button"
      className="btn btn--primary"
      ref={createTriggerRef}
      onClick={openCreate}
      data-testid="workflow-new-button"
    >
      {t('workflows.newButton')}
    </button>
  )

  const emptyGallery = canCreate && !isLoading && items?.length === 0
  const evaluation = useEvaluationEntry(
    emptyGallery ? { title: t('workflows.evaluationHistory') } : { size: 'md' },
  )
  return (
    <ResourceGalleryPage
      title={t('workflows.title')}
      headerActions={
        <>
          {evaluation.button}
          <IntentEntryButton
            variant="create"
            hint="workflow"
            data-testid="workflows-intent-entry"
          />
          {canCreate && createAction}
        </>
      }
      emptyAction={canCreate ? createAction : undefined}
      emptyIcon={WORKFLOW_ICON}
      items={items}
      isLoading={isLoading}
      error={error}
      onRetry={() => void qc.invalidateQueries({ queryKey: ['workflows'] })}
      onClearSearch={() => undefined}
      clearSearchLabel={t('common.clearSearch')}
      searchPlaceholder={t('common.searchCards')}
      emptyListText={t('workflows.emptyList')}
      emptyDescription={t('workflows.emptyDescription')}
      emptyTestid="workflows-empty"
      loadingTestid="workflows-loading"
    >
      {/* Without a workflow, creation stays the only empty-state CTA. Reviewers can
          still retrieve batches assigned before the last workflow disappeared. */}
      {emptyGallery && <div className="form-actions">{evaluation.button}</div>}
      {evaluation.dialog}
      {canCreate && (
        <QuickCreateDialog
          open={createSurface === 'quick'}
          onClose={() => setCreateSurfaceTracked('none')}
          title={t('editor.newTitle')}
          createLabel={t('workflows.createButton')}
          nameLabel={t('editor.fieldName')}
          nameHint={t('workflows.fieldNameHint')}
          descriptionLabel={t('editor.fieldDescription')}
          name={createName}
          onNameChange={setCreateName}
          description={createDescription}
          onDescriptionChange={setCreateDescription}
          nameError={
            createName !== '' && !builtCreate.ok && builtCreate.errors.name !== undefined
              ? t(builtCreate.errors.name)
              : undefined
          }
          canCreate={builtCreate.ok}
          pending={create.isPending}
          submitError={
            create.error !== null && create.error !== undefined
              ? describeApiError(create.error)
              : undefined
          }
          onCreate={() => {
            if (builtCreate.ok) create.mutate(builtCreate.payload)
          }}
          triggerRef={createTriggerRef}
          testidPrefix="workflow"
          alternativeAction={{
            label: t('resourcePackage.importTitle'),
            description: t('resourcePackage.createMethodHint'),
            testid: 'workflow-create-package',
            onSelect: () => {
              setCreateSurfaceTracked('package')
            },
          }}
        />
      )}
      {canCreate && (
        <ResourcePackageImportDialog
          expectedRootType="workflow"
          open={createSurface === 'package'}
          onClose={() => setCreateSurfaceTracked('quick')}
          triggerRef={createTriggerRef}
        />
      )}
    </ResourceGalleryPage>
  )
}
