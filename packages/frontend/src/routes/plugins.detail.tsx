// Plugin detail: exact saved-revision Check / Upgrade / Reinstall UX (RFC-169 / RFC-201 / RFC-746).

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createRoute, useNavigate } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  PluginOperationResource,
  PluginUpdateCheck,
  PluginUpgradeResult,
} from '@agent-workflow/shared'
import { reinstallPluginEndpoint } from '@agent-workflow/shared/api/resourceCatalog'
import { api, ApiError } from '@/api/client'
import { callEndpoint } from '@/api/endpoint'
import { ResourcePackageExportButton } from '@/components/ResourcePackageExportButton'
import { DetailHeaderActions } from '@/components/DetailHeaderActions'
import { IntentEntryButton } from '@/components/IntentEntryButton'
import { IntentProvenanceBadge } from '@/components/IntentProvenanceBadge'
import { EmptyState } from '@/components/EmptyState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { FeedbackStack } from '@/components/FeedbackStack'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { PluginFields, focusFirstPluginFieldError } from '@/components/PluginFields'
import { TabBar, type TabDef } from '@/components/TabBar'
import { TabPanels } from '@/components/split/TabPanels'
import {
  useReportSplitDirty,
  useSplitDirty,
  type SplitBusyRelease,
} from '@/components/split/splitDirty'
import { useDraftFromQuery } from '@/hooks/useDraftFromQuery'
import {
  PLUGIN_UPDATES_KEY,
  pluginUpdateAvailable,
  pluginUpdateCacheKey,
  pluginUpdateEntry,
  type PluginUpdateEntry,
  type PluginUpdatesCache,
} from '@/lib/plugin-updates'
import {
  buildUpdatePayload,
  EMPTY_PLUGIN_FORM,
  pluginToForm,
  type PluginFormState,
} from '@/lib/plugin-form'
import { stableStringify } from '@/lib/stable-stringify'
import { usePermission } from '@/hooks/useActor'
import { useResourceAccess } from '@/hooks/useResourceAccess'
import { Route as pluginsRoute } from './plugins'

export const Route = createRoute({
  getParentRoute: () => pluginsRoute,
  path: '/$id',
  component: PluginDetailPage,
  remountDeps: ({ params }) => params,
})

type PluginTab = 'config' | 'updates'
type OperationKind = 'check' | 'upgrade' | 'reinstall'
interface ActiveOperation {
  requestId: number
  expectedHash: string
  kind: OperationKind
}
type OperationVariables = ActiveOperation & { release: SplitBusyRelease }

const NOOP_RELEASE: SplitBusyRelease = () => {}
const EXACT_OPERATION_HASH_RE = /^[a-f0-9]{64}$/

function exactOperationHashOf(resource: PluginOperationResource | undefined): string | null {
  const candidate = (resource as { operationConfigHash?: unknown } | undefined)?.operationConfigHash
  return typeof candidate === 'string' && EXACT_OPERATION_HASH_RE.test(candidate) ? candidate : null
}

function PluginDetailPage() {
  const { t } = useTranslation()
  const { id } = Route.useParams()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { beginBusy, report } = useSplitDirty()
  // RFC-324 —— 写权 = 方法级权限点 ∧ 行级授权档。权限点在 user 预设里人人都有，
  // 所以只看它等于「看得见就编辑得动」：非 owner 一路填完表单，保存才吃 403
  // （docs/audit-backlog.md:108 记的就是这个）。删除挂 canManage 而不是 canEdit：
  // 删除是治理动作，可编辑授权不覆盖。
  const resourceAccess = useResourceAccess(`/api/plugins/${id}`)
  // 权限面板的入口挂**方法级权限点**，不挂行级档位：面板本身对只读者是只读视图
  // （内部按 canManage 决定），把它藏起来等于让被授权者看不到自己是被谁、以什么
  // 档位授权的——RFC-324 的第一版就这么藏了，rfc099 的 e2e 当场变红。
  const canManageAcl = usePermission('plugins:update')
  const canUpdate = canManageAcl && resourceAccess.canEdit
  const canDelete = usePermission('plugins:delete') && resourceAccess.canManage
  const canExecute = usePermission('plugins:execute')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [tab, setTab] = useState<PluginTab>('config')
  const [operationNotice, setOperationNotice] = useState<
    | 'update-ready'
    | 'no-change'
    | 'identity-unknown'
    | 'draft-changed'
    | 'stale'
    | 'upgraded'
    | 'reinstalled'
    | null
  >(null)
  const [lastOperationKind, setLastOperationKind] = useState<OperationKind>('check')
  const operationSequence = useRef(0)
  const activeOperation = useRef<ActiveOperation | null>(null)

  const query = useQuery<PluginOperationResource>({
    queryKey: ['plugins', id],
    queryFn: ({ signal }) =>
      api.get<PluginOperationResource>(`/api/plugins/${encodeURIComponent(id)}`, undefined, signal),
  })

  const {
    draft: form,
    setDraft: setForm,
    loaded,
    dirty,
    commitSaved,
  } = useDraftFromQuery(query.data, pluginToForm, { followWhenClean: true })
  const formRef = useRef(form)
  formRef.current = form
  useReportSplitDirty(id, dirty)

  const dropUpdateEntries = () =>
    qc.setQueryData<PluginUpdatesCache>(PLUGIN_UPDATES_KEY, (previous) => {
      if (previous === undefined) return previous
      const next = Object.fromEntries(
        Object.entries(previous).filter(([key]) => !key.startsWith(`${id}:`)),
      )
      return Object.keys(next).length === Object.keys(previous).length ? previous : next
    })

  const publishResource = (resource: PluginOperationResource) => {
    qc.setQueryData<PluginOperationResource>(['plugins', id], resource)
    qc.setQueryData<PluginOperationResource[]>(['plugins'], (rows) =>
      rows === undefined ? rows : rows.map((row) => (row.id === id ? resource : row)),
    )
  }

  const handleOperationError = (error: unknown) => {
    if (!(error instanceof ApiError) || error.code !== 'resource-operation-stale') return
    setOperationNotice('stale')
    dropUpdateEntries()
    void qc.invalidateQueries({ queryKey: ['plugins', id], exact: true })
    void qc.invalidateQueries({ queryKey: ['plugins'], exact: true })
  }

  const save = useMutation({
    mutationFn: ({ snapshot }: { snapshot: PluginFormState; release: SplitBusyRelease }) => {
      if (query.data === undefined) return Promise.reject(new Error('not loaded'))
      const built = buildUpdatePayload(snapshot, query.data)
      if (!built.ok) return Promise.reject(new Error('invalid form'))
      return api.put<PluginOperationResource>(`/api/plugins/${encodeURIComponent(id)}`, {
        ...built.payload,
        expectedConfigHash: query.data.operationConfigHash,
      })
    },
    onSuccess: async (resource, { snapshot }) => {
      await qc.cancelQueries({ queryKey: ['plugins', id], exact: true })
      await qc.cancelQueries({ queryKey: ['plugins'], exact: true })
      publishResource(resource)
      void qc.invalidateQueries({ queryKey: ['plugins'], exact: true })
      dropUpdateEntries()
      commitSaved(snapshot, pluginToForm(resource))
    },
    onSettled: (_resource, _error, { release }) => release(),
  })

  const del = useMutation({
    mutationFn: ({ confirm, release: _release }: { confirm: string; release: SplitBusyRelease }) =>
      query.data === undefined
        ? Promise.reject(new Error('plugin revision is unavailable'))
        : api.deleteJson(`/api/plugins/${encodeURIComponent(id)}`, {
            confirm,
            expectedConfigHash: query.data.operationConfigHash,
          }),
    onSuccess: async (_deleted, { release }) => {
      report(id, false)
      await qc.cancelQueries({ queryKey: ['plugins'], exact: true })
      qc.setQueryData<PluginOperationResource[]>(['plugins'], (rows) =>
        rows === undefined ? rows : rows.filter((row) => row.id !== id),
      )
      void qc.invalidateQueries({ queryKey: ['plugins'], exact: true })
      dropUpdateEntries()
      release()
      navigate({ to: '/plugins' })
    },
    onSettled: (_deleted, _error, { release }) => release(),
  })

  const rememberCheck = (entry: PluginUpdateEntry) =>
    qc.setQueryData<PluginUpdatesCache>(PLUGIN_UPDATES_KEY, (previous) => ({
      ...(previous ?? {}),
      [pluginUpdateCacheKey(id, entry.configHashUsed)]: entry,
    }))

  const finishOperation = (variables: OperationVariables) => {
    if (activeOperation.current?.requestId === variables.requestId) activeOperation.current = null
    variables.release()
  }

  /** Shows the plugin an upgrade or a reinstallation answered with, unless the page has moved on to another revision. */
  const acceptResource = (
    receipt: { configHashUsed: string; resource: PluginOperationResource },
    variables: OperationVariables,
  ): boolean => {
    const active = activeOperation.current
    let accepted = false
    qc.setQueryData<PluginOperationResource>(['plugins', id], (current) => {
      if (
        active?.requestId !== variables.requestId ||
        active.kind !== variables.kind ||
        active.expectedHash !== variables.expectedHash ||
        receipt.configHashUsed !== variables.expectedHash ||
        current?.operationConfigHash !== receipt.configHashUsed
      ) {
        return current
      }
      accepted = true
      return receipt.resource
    })
    if (!accepted) {
      setOperationNotice('stale')
      void qc.invalidateQueries({ queryKey: ['plugins', id], exact: true })
      return false
    }
    qc.setQueryData<PluginOperationResource[]>(['plugins'], (rows) =>
      rows?.map((row) =>
        row.id === id && row.operationConfigHash === receipt.configHashUsed
          ? receipt.resource
          : row,
      ),
    )
    void qc.invalidateQueries({ queryKey: ['plugins'], exact: true })
    return true
  }

  const checkUpdate = useMutation({
    mutationFn: (variables: OperationVariables) =>
      api.post<PluginUpdateCheck>(`/api/plugins/${encodeURIComponent(id)}/check-update`, {
        expectedConfigHash: variables.expectedHash,
      }),
    onSuccess: (receipt, variables) => {
      const active = activeOperation.current
      const current = qc.getQueryData<PluginOperationResource>(['plugins', id])
      if (
        active?.requestId !== variables.requestId ||
        active.kind !== 'check' ||
        active.expectedHash !== variables.expectedHash ||
        receipt.configHashUsed !== variables.expectedHash ||
        current?.operationConfigHash !== receipt.configHashUsed
      ) {
        setOperationNotice('stale')
        void qc.invalidateQueries({ queryKey: ['plugins', id], exact: true })
        return
      }
      rememberCheck({
        configHashUsed: receipt.configHashUsed,
        available: receipt.available,
        latest: receipt.latest,
        identityStatus: receipt.identityStatus,
      })
      setOperationNotice(
        receipt.identityStatus === 'unknown'
          ? 'identity-unknown'
          : receipt.available
            ? 'update-ready'
            : 'no-change',
      )
    },
    onError: handleOperationError,
    onSettled: (_receipt, _error, variables) => finishOperation(variables),
  })

  const upgrade = useMutation({
    mutationFn: (variables: OperationVariables) =>
      api.post<PluginUpgradeResult>(`/api/plugins/${encodeURIComponent(id)}/upgrade`, {
        expectedConfigHash: variables.expectedHash,
      }),
    onSuccess: (receipt, variables) => {
      if (!acceptResource(receipt, variables)) return
      if (receipt.outcome === 'already-current') {
        rememberCheck({
          configHashUsed: receipt.configHashUsed,
          available: false,
          latest: receipt.resource.resolvedVersion,
          identityStatus: 'known',
        })
        setOperationNotice('no-change')
        return
      }
      dropUpdateEntries()
      setOperationNotice('upgraded')
    },
    onError: handleOperationError,
    onSettled: (_receipt, _error, variables) => finishOperation(variables),
  })

  const reinstall = useMutation({
    mutationFn: (variables: OperationVariables & { previousVersion: string | null }) =>
      callEndpoint(reinstallPluginEndpoint, {
        params: { id },
        body: { expectedConfigHash: variables.expectedHash },
      }),
    onSuccess: (receipt, variables) => {
      if (!acceptResource(receipt, variables)) return
      dropUpdateEntries()
      setOperationNotice('reinstalled')
    },
    onError: handleOperationError,
    onSettled: (_receipt, _error, variables) => finishOperation(variables),
  })

  const operationBusy = checkUpdate.isPending || upgrade.isPending || reinstall.isPending
  // Only the last operation has something to report: an earlier check that failed says nothing about the reinstallation
  // that worked after it.
  const operationError = { check: checkUpdate, upgrade, reinstall }[lastOperationKind].error

  function validateSnapshot(snapshot: PluginFormState): boolean {
    if (query.data === undefined) return false
    const built = buildUpdatePayload(snapshot, query.data)
    if (built.ok) {
      setErrors({})
      return true
    }
    setErrors(built.errors)
    setTab('config')
    save.reset()
    focusFirstPluginFieldError(built.errors)
    return false
  }

  function submitSave() {
    if (
      query.data === undefined ||
      form === undefined ||
      save.isPending ||
      del.isPending ||
      operationBusy
    )
      return
    if (!validateSnapshot(form)) return
    save.mutate({ snapshot: form, release: beginBusy(id) })
  }

  async function runCheck(): Promise<void> {
    if (
      query.data === undefined ||
      form === undefined ||
      save.isPending ||
      del.isPending ||
      operationBusy ||
      query.data.sourceKind === 'file'
    )
      return
    const release = beginBusy(id)
    let basis = query.data
    if (dirty) {
      const snapshot = form
      if (!validateSnapshot(snapshot)) {
        release()
        return
      }
      try {
        basis = await save.mutateAsync({ snapshot, release: NOOP_RELEASE })
      } catch {
        release()
        return
      }
      if (stableStringify(formRef.current) !== stableStringify(snapshot)) {
        setOperationNotice('draft-changed')
        release()
        return
      }
    }
    const expectedHash = exactOperationHashOf(basis)
    if (expectedHash === null) {
      setOperationNotice('stale')
      void qc.invalidateQueries({ queryKey: ['plugins', id], exact: true })
      release()
      return
    }
    const request: ActiveOperation = {
      requestId: ++operationSequence.current,
      expectedHash,
      kind: 'check',
    }
    activeOperation.current = request
    setLastOperationKind('check')
    setOperationNotice(null)
    try {
      await checkUpdate.mutateAsync({ ...request, release })
    } catch {
      // ErrorBanner renders the exact mutation error; onSettled releases busy.
    }
  }

  /** Both work on the saved plugin, so neither starts while the draft differs from it. */
  function runInstall(kind: 'upgrade' | 'reinstall') {
    const current = query.data
    const expectedHash = exactOperationHashOf(current)
    if (
      current === undefined ||
      expectedHash === null ||
      dirty ||
      save.isPending ||
      del.isPending ||
      operationBusy ||
      current.sourceKind === 'file'
    )
      return
    const request: ActiveOperation = {
      requestId: ++operationSequence.current,
      expectedHash,
      kind,
    }
    activeOperation.current = request
    setLastOperationKind(kind)
    setOperationNotice(null)
    const variables = { ...request, release: beginBusy(id) }
    if (kind === 'upgrade') upgrade.mutate(variables)
    else reinstall.mutate({ ...variables, previousVersion: current.resolvedVersion })
  }

  function retryLastOperation() {
    if (lastOperationKind === 'check') void runCheck()
    else runInstall(lastOperationKind)
  }

  if (form === undefined) {
    if (query.isLoading) return <LoadingState data-testid="plugin-detail-loading" />
    if (query.error !== null && query.error !== undefined)
      return <ErrorBanner error={query.error} onRetry={() => void query.refetch()} />
    return null
  }

  const resource = query.data
  const displayName = resource?.name ?? id
  const exactResourceHash = exactOperationHashOf(resource)
  const updateCache = qc.getQueryData<PluginUpdatesCache>(PLUGIN_UPDATES_KEY) ?? {}
  const currentUpdate =
    resource === undefined || exactResourceHash === null
      ? undefined
      : pluginUpdateEntry(updateCache, resource)
  const updateReady = resource !== undefined && pluginUpdateAvailable(currentUpdate, resource)
  const installBlocked =
    dirty || save.isPending || del.isPending || operationBusy || exactResourceHash === null

  const tabs: Array<TabDef<PluginTab>> = [
    { key: 'config', label: t('plugins.detailTabConfig'), testid: 'plugin-tab-config' },
    { key: 'updates', label: t('plugins.detailTabUpdates'), testid: 'plugin-tab-updates' },
  ]

  const updatesPanel = (
    <div className="plugin-updates">
      {resource !== undefined && (
        <NoticeBanner
          tone={dirty ? 'warning' : 'info'}
          title={
            dirty ? t('plugins.executionBasisDirtyTitle') : t('plugins.executionBasisSavedTitle')
          }
          size="compact"
        >
          {dirty ? t('plugins.executionBasisDirtyBody') : t('plugins.executionBasisSavedBody')}{' '}
          <code>{exactResourceHash?.slice(0, 12) ?? t('common.emDash')}</code>
        </NoticeBanner>
      )}
      <div className="plugin-updates__row">
        <span className="muted">{t('plugins.colVersion')}</span>
        <code>{resource?.resolvedVersion ?? t('common.emDash')}</code>
      </div>

      {resource?.sourceKind === 'file' ? (
        <NoticeBanner tone="info" size="compact" title={t('plugins.externalManagedTitle')}>
          {t('plugins.externalManagedBody')}
        </NoticeBanner>
      ) : canExecute || canUpdate ? (
        <div className="form-actions">
          {canExecute && (
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => void runCheck()}
              disabled={
                save.isPending ||
                del.isPending ||
                operationBusy ||
                (!dirty && exactResourceHash === null)
              }
              data-testid="plugin-check-update"
            >
              {checkUpdate.isPending
                ? t('plugins.checking')
                : dirty
                  ? t('plugins.saveAndCheckButton')
                  : t('plugins.checkUpdateButton')}
            </button>
          )}
          {canUpdate && (
            <>
              <button
                type="button"
                className="btn btn--sm btn--primary"
                onClick={() => runInstall('upgrade')}
                disabled={installBlocked || !updateReady}
                data-testid="plugin-upgrade"
              >
                {upgrade.isPending ? t('plugins.upgrading') : t('plugins.upgradeButton')}
              </button>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => runInstall('reinstall')}
                disabled={installBlocked}
                data-testid="plugin-reinstall"
              >
                {reinstall.isPending ? t('plugins.reinstalling') : t('plugins.reinstallButton')}
              </button>
            </>
          )}
        </div>
      ) : null}
      {resource !== undefined && resource.sourceKind !== 'file' && canUpdate && (
        <p className="form-field__hint">{t('plugins.reinstallHint')}</p>
      )}

      {operationBusy && <LoadingState size="compact" data-testid="plugin-operation-loading" />}
      {!operationBusy &&
        operationNotice === null &&
        operationError === null &&
        resource?.sourceKind !== 'file' && (
          <EmptyState
            size="compact"
            title={t('plugins.notCheckedTitle')}
            description={t('plugins.notCheckedBody')}
            data-testid="plugin-update-empty"
          />
        )}
      {operationNotice === 'update-ready' && (
        <NoticeBanner tone="success" size="compact" title={t('plugins.updateReadyTitle')}>
          {t('plugins.updateReadyBody', { version: currentUpdate?.latest ?? t('common.emDash') })}
        </NoticeBanner>
      )}
      {operationNotice === 'no-change' && (
        <NoticeBanner tone="success" size="compact">
          {t('plugins.noUpdateAvailable')}
        </NoticeBanner>
      )}
      {operationNotice === 'identity-unknown' && (
        <NoticeBanner tone="warning" size="compact" title={t('plugins.identityUnknownTitle')}>
          {t('plugins.identityUnknownBody')}
        </NoticeBanner>
      )}
      {operationNotice === 'draft-changed' && (
        <NoticeBanner tone="warning" size="compact">
          {t('plugins.draftChangedDuringSave')}
        </NoticeBanner>
      )}
      {operationNotice === 'stale' && (
        <NoticeBanner tone="warning" size="compact">
          {t('plugins.staleOperationResult')}
        </NoticeBanner>
      )}
      {operationNotice === 'upgraded' && upgrade.data !== undefined && (
        <NoticeBanner tone="success" size="compact">
          {t('plugins.upgradeSuccess', {
            version: upgrade.data.resource.resolvedVersion ?? t('common.emDash'),
          })}
        </NoticeBanner>
      )}
      {operationNotice === 'reinstalled' && reinstall.data !== undefined && (
        <NoticeBanner tone="success" size="compact">
          {reinstall.data.resource.resolvedVersion === reinstall.variables.previousVersion
            ? t('plugins.reinstallSuccess', {
                version: reinstall.data.resource.resolvedVersion ?? t('common.emDash'),
              })
            : t('plugins.reinstallSuccessOther', {
                version: reinstall.data.resource.resolvedVersion ?? t('common.emDash'),
                previous: reinstall.variables.previousVersion ?? t('common.emDash'),
              })}
        </NoticeBanner>
      )}
      {operationError !== null && (
        <ErrorBanner
          error={operationError}
          onRetry={
            (lastOperationKind === 'check' ? canExecute : canUpdate)
              ? retryLastOperation
              : undefined
          }
        />
      )}
    </div>
  )

  return (
    <fieldset className="detail-freeze" disabled={del.isPending}>
      <DetailHeaderActions
        title={displayName}
        headingLevel={2}
        acl={
          canManageAcl
            ? {
                resourceBaseUrl: `/api/plugins/${encodeURIComponent(id)}`,
                invalidateKey: ['plugins'],
              }
            : undefined
        }
        save={
          canUpdate
            ? {
                label: save.isPending ? t('plugins.saving') : t('plugins.saveButton'),
                onClick: submitSave,
                disabled: save.isPending || del.isPending || operationBusy || !loaded,
                testid: 'plugin-save-button',
              }
            : undefined
        }
        del={
          canDelete
            ? {
                label: t('common.delete'),
                confirmName: displayName,
                resourceType: 'plugin',
                onConfirm: (ctx) => {
                  if (save.isPending || del.isPending || operationBusy) return Promise.resolve()
                  return del.mutateAsync({
                    confirm: ctx?.typedConfirm ?? '',
                    release: beginBusy(id),
                  })
                },
                disabled: del.isPending || save.isPending || operationBusy,
              }
            : undefined
        }
        extra={
          <>
            <IntentProvenanceBadge resourceType="plugin" resourceId={id} />
            <IntentEntryButton
              variant="modify"
              mount={{ resourceType: 'plugin', resourceId: id }}
              data-testid="plugin-intent-entry"
            />
          </>
        }
        moreActions={
          <ResourcePackageExportButton
            type="plugin"
            id={id}
            name={displayName}
            // ⚠️ 不能写成 `?? ''`：空的 fence 值不是「不做保护」，服务端会 422 拒绝
            // （显式传了空 = 调用方以为自己有「所见非所得」保护，实际什么都没有——
            // 静默降级比报错糟得多）。所以没拿到 hash 时**禁用导出**，而不是发一个
            // 空 fence 过去。`!loaded` 已覆盖绝大多数情况，这里把它变成由构造保证。
            fence={{ expectedConfigHash: query.data?.operationConfigHash ?? '' }}
            variant="action"
            disabled={
              dirty ||
              save.isPending ||
              del.isPending ||
              operationBusy ||
              !loaded ||
              query.data?.operationConfigHash === undefined
            }
            disabledReason={t('resourcePackage.saveBeforeExport')}
          />
        }
        errors={[save.error, del.error]}
      />

      <FeedbackStack variant="section">
        {query.error !== null && query.error !== undefined && (
          <ErrorBanner error={query.error} onRetry={() => void query.refetch()} />
        )}
      </FeedbackStack>

      <div className="agent-form">
        <TabBar
          tabs={tabs}
          active={tab}
          onSelect={setTab}
          ariaLabel={t('plugins.title')}
          idPrefix="plugins-detail"
        />
        <TabPanels
          active={tab}
          idPrefix="plugins-detail"
          className="split__detail-body agent-form__panel"
          panels={[
            {
              key: 'config',
              testid: 'plugin-panel-config',
              content: (
                <PluginFields
                  value={form ?? EMPTY_PLUGIN_FORM}
                  onChange={canUpdate ? setForm : () => undefined}
                  nameLocked
                  errors={errors}
                />
              ),
            },
            { key: 'updates', testid: 'plugin-panel-updates', content: updatesPanel },
          ]}
        />
      </div>
    </fieldset>
  )
}
