// RFC-225 — workgroup detail studio with one versioned autosave writer.

import { ResourcePackageExportButton } from '@/components/ResourcePackageExportButton'
import { ResourceActionItem, ResourceActionList } from '@/components/ResourceActionList'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createRoute, useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ulid } from 'ulid'
import type {
  SaveWorkgroupReceipt,
  WorkgroupDetail,
  WorkgroupDraftSnapshot,
} from '@agent-workflow/shared'
import {
  isValidResourceDisplayName,
  normalizeResourceDisplayName,
  workgroupLaunchReadiness,
} from '@agent-workflow/shared'
import { api, ApiError } from '@/api/client'
import { AclPanel } from '@/components/AclPanel'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Dialog } from '@/components/Dialog'
import { ErrorBanner } from '@/components/ErrorBanner'
import { FeedbackStack } from '@/components/FeedbackStack'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { PageHeader } from '@/components/PageHeader'
import { IntentProvenanceBadge } from '@/components/IntentProvenanceBadge'
import { observationLink } from '@/components/observability/observationSearch'
import { RenameDialog } from '@/components/RenameDialog'
import { UnsavedChangesGuard } from '@/components/split/UnsavedChangesGuard'
import {
  WorkgroupContextPanel,
  type WorkgroupPanelState,
  type WorkgroupTransientDraftState,
} from '@/components/workgroup/WorkgroupContextPanel'
import {
  WorkgroupDraftStatus,
  WorkgroupDraftStatusSummary,
  workgroupDraftHasNotice,
} from '@/components/workgroup/WorkgroupDraftStatus'
import { WorkgroupMemberGallery } from '@/components/workgroup/WorkgroupMemberGallery'
import { useOwnedEditScope } from '@/hooks/useOwnedEditScope'
import { useActor, usePermission } from '@/hooks/useActor'
import { useResourceAccess } from '@/hooks/useResourceAccess'
import { useWorkgroupAutosave, type WorkgroupSaveContext } from '@/hooks/useWorkgroupAutosave'
import { useWorkgroupSync } from '@/hooks/useWorkgroupSync'
import {
  editScopeReducer,
  type EditScopeSemanticEqual,
  type EditScopeState,
} from '@/lib/edit-scope'
import {
  addMember,
  buildCompositeUpdatePayload,
  patchMember,
  reconcileWorkgroupSaveResponse,
  removeMember,
  setLeader,
  workgroupToConfigDraft,
  workgroupToMembersState,
  type WorkgroupConfigDraft,
  type WorkgroupMemberRowState,
  type WorkgroupMembersState,
} from '@/lib/workgroup-form'
import { Route as RootRoute } from './__root'

export const Route = createRoute({
  getParentRoute: () => RootRoute,
  path: '/workgroups/$id',
  component: WorkgroupDetailPage,
  remountDeps: ({ params }) => params,
})

function focusCardButton(key: string): void {
  document
    .querySelector<HTMLElement>(`[data-member-key="${CSS.escape(key)}"] .workgroup-card__open`)
    ?.focus()
}

const workgroupMembersSemanticEqual: EditScopeSemanticEqual<WorkgroupMembersState> = (
  left,
  right,
) =>
  left.leaderKey === right.leaderKey &&
  left.members.length === right.members.length &&
  left.members.every((member, index) => {
    const other = right.members[index]
    return (
      other !== undefined &&
      member.key === other.key &&
      member.memberType === other.memberType &&
      member.agentId === other.agentId &&
      member.agentName === other.agentName &&
      member.userId === other.userId &&
      member.displayName === other.displayName &&
      member.roleDesc === other.roleDesc
    )
  })

const cleanTransient: WorkgroupTransientDraftState = {
  dirty: false,
  valid: true,
  discard: () => undefined,
}

interface WorkgroupResourceStatus {
  ok: boolean
  issues: Array<{
    code: string
    rootAgentId: string
    refKind: 'skill' | 'mcp' | 'plugin' | 'agent'
    direct: boolean
  }>
}

function settleScope<T>(
  state: EditScopeState<T>,
  submittedRevision: number,
  persisted: T,
  semanticEqual: EditScopeSemanticEqual<T>,
): EditScopeState<T> {
  const draft = state.revision === submittedRevision ? persisted : state.draft
  return {
    ...state,
    baseline: persisted,
    draft,
    dirty: !semanticEqual(draft, persisted),
    validity: 'valid',
    staleRemote: undefined,
    submitError: undefined,
  }
}

function WorkgroupDetailPage() {
  const { id } = Route.useParams()
  const query = useQuery<WorkgroupDetail>({
    queryKey: ['workgroups', id],
    queryFn: ({ signal }) =>
      api.get(`/api/workgroups/${encodeURIComponent(id)}`, undefined, signal),
  })

  if (query.data === undefined) {
    if (query.error !== null && query.error !== undefined) {
      return (
        <div className="page">
          <PageHeader title={id} />
          <ErrorBanner error={query.error} onRetry={() => void query.refetch()} />
        </div>
      )
    }
    return (
      <div className="page">
        <PageHeader title={id} />
        <LoadingState />
      </div>
    )
  }

  return (
    <WorkgroupEditor
      key={query.data.id}
      resourceId={id}
      initial={query.data}
      observed={query.data}
      queryError={query.error}
      refetch={() => query.refetch().then((result) => result.data)}
    />
  )
}

export function WorkgroupEditor(props: {
  resourceId: string
  initial: WorkgroupDetail
  observed: WorkgroupDetail
  queryError: unknown
  refetch: () => Promise<WorkgroupDetail | undefined>
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const actor = useActor()
  // RFC-324 —— 写权 = 方法级权限点 ∧ 行级授权档。权限点在 user 预设里人人都有，
  // 所以只看它等于「看得见就编辑得动」：非 owner 一路填完表单，保存才吃 403
  // （docs/audit-backlog.md:108 记的就是这个）。删除挂 canManage 而不是 canEdit：
  // 删除是治理动作，可编辑授权不覆盖。
  const resourceAccess = useResourceAccess(`/api/workgroups/${props.resourceId}`)
  // 权限面板的入口挂**方法级权限点**，不挂行级档位：面板本身对只读者是只读视图
  // （内部按 canManage 决定），把它藏起来等于让被授权者看不到自己是被谁、以什么
  // 档位授权的——RFC-324 的第一版就这么藏了，rfc099 的 e2e 当场变红。
  const canManageAcl = usePermission('workgroups:update')
  const canUpdate = canManageAcl && resourceAccess.canEdit
  const canCreate = usePermission('workgroups:create')
  const canDelete = usePermission('workgroups:delete') && resourceAccess.canManage
  const canExecuteTasks = usePermission('tasks:execute')
  const canWriteIntent = usePermission('intent:write')
  // RFC-616 / RFC-630 —— 「查看观测」入口只给打得开运行观测页的人：与 lib/nav.ts 里
  // /observability 那一项同一个权限点。没有它的人点进去只会看到无权限页。
  const canOpenObservation = usePermission('tasks:read')
  const config = useOwnedEditScope(workgroupToConfigDraft(props.initial))
  const members = useOwnedEditScope(
    workgroupToMembersState(props.initial),
    workgroupMembersSemanticEqual,
  )
  const [panel, setPanel] = useState<WorkgroupPanelState>({ kind: 'config' })
  const [focusOn, setFocusOn] = useState<'field' | 'title' | 'none'>('field')
  const panelRef = useRef(panel)
  panelRef.current = panel
  const transientRef = useRef(cleanTransient)
  const [transient, setTransient] = useState(cleanTransient)
  const resumeAutosaveRef = useRef<() => void>(() => undefined)
  const dirtyRef = useRef<string | null>(null)
  const busyRef = useRef(false)
  const lastSettledScopeRevisionRef = useRef({
    version: props.initial.version,
    snapshotHash: props.initial.snapshotHash,
  })

  const built = buildCompositeUpdatePayload(config.state.draft, members.state.draft, props.initial)
  const blockReason = transient.dirty
    ? ('transient-member' as const)
    : !built.ok
      ? ('invalid' as const)
      : null

  const reportTransient = useCallback((next: WorkgroupTransientDraftState) => {
    const wasDirty = transientRef.current.dirty
    transientRef.current = next
    setTransient((current) =>
      current.dirty === next.dirty && current.valid === next.valid ? current : next,
    )
    if (wasDirty && !next.dirty) queueMicrotask(() => resumeAutosaveRef.current())
  }, [])

  const publishDetail = useCallback(
    (detail: WorkgroupDetail) => {
      queryClient.setQueryData(['workgroups', detail.id], detail)
      void queryClient.invalidateQueries({ queryKey: ['workgroups'], exact: true })
    },
    [queryClient],
  )

  const settleReceipt = useCallback(
    (receipt: SaveWorkgroupReceipt, context: WorkgroupSaveContext | undefined) => {
      const submitted = context?.membersSubmitted as WorkgroupMembersState | undefined
      const reconciled =
        submitted === undefined
          ? null
          : reconcileWorkgroupSaveResponse(receipt.snapshot, submitted, receipt.workgroup)
      const persistedConfig =
        reconciled?.ok === true ? reconciled.config : workgroupToConfigDraft(receipt.workgroup)
      const persistedMembers =
        reconciled?.ok === true ? reconciled.members : workgroupToMembersState(receipt.workgroup)

      if (context === undefined) {
        config.replace(
          settleScope(
            config.ref.current,
            config.ref.current.revision,
            persistedConfig,
            config.semanticEqual,
          ),
        )
        members.replace(
          settleScope(
            members.ref.current,
            members.ref.current.revision,
            persistedMembers,
            members.semanticEqual,
          ),
        )
      } else {
        config.replace(
          settleScope(
            config.ref.current,
            context.configRevision,
            persistedConfig,
            config.semanticEqual,
          ),
        )
        members.replace(
          settleScope(
            members.ref.current,
            context.membersRevision,
            persistedMembers,
            members.semanticEqual,
          ),
        )
      }
      lastSettledScopeRevisionRef.current = receipt.revision
      publishDetail(receipt.workgroup)
    },
    [config, members, publishDetail],
  )

  const [connection, setConnection] = useState({ connected: false, connectionEpoch: 0 })
  const [copyIntent, setCopyIntent] = useState<WorkgroupDraftSnapshot | null>(null)
  const [copyName, setCopyName] = useState('')
  const [copyDescription, setCopyDescription] = useState('')
  const copyTriggerRef = useRef<HTMLButtonElement | null>(null)
  const controller = useWorkgroupAutosave({
    initial: props.initial,
    blockReason,
    connected: connection.connected,
    connectionEpoch: connection.connectionEpoch,
    onReceipt: settleReceipt,
    onRemoteDetail: publishDetail,
    onIntent: (intent) => {
      if (!canCreate || intent.type !== 'save-copy') return
      setCopyIntent(intent.snapshot)
      setCopyName(intent.suggestedName.slice(0, 128))
      setCopyDescription(intent.snapshot.description)
    },
  })
  const { remoteInaccessible } = controller
  const sync = useWorkgroupSync({
    workgroupId: props.initial.id,
    currentVersion: controller.state.serverRevision.version,
    inFlightMutationId: controller.inFlightMutationId,
    onFrame: controller.remoteFrame,
  })
  const resourceStatusQuery = useQuery<WorkgroupResourceStatus>({
    queryKey: [
      'workgroups',
      props.resourceId,
      'resource-status',
      controller.state.serverRevision.version,
    ],
    queryFn: ({ signal }) =>
      api.get(
        `/api/workgroups/${encodeURIComponent(props.resourceId)}/resource-status`,
        undefined,
        signal,
      ),
  })

  useEffect(() => {
    setConnection((current) =>
      current.connected === sync.connected && current.connectionEpoch === sync.connectionEpoch
        ? current
        : { connected: sync.connected, connectionEpoch: sync.connectionEpoch },
    )
  }, [sync.connected, sync.connectionEpoch])

  useEffect(() => {
    controller.remoteDetail(props.observed)
    if (
      props.observed.version === lastSettledScopeRevisionRef.current.version &&
      props.observed.snapshotHash === lastSettledScopeRevisionRef.current.snapshotHash
    ) {
      return
    }
    if (config.ref.current.dirty || members.ref.current.dirty || transientRef.current.dirty) {
      return
    }
    config.replace(
      editScopeReducer(config.ref.current, {
        type: 'discard',
        baseline: workgroupToConfigDraft(props.observed),
      }),
    )
    members.replace(
      editScopeReducer(
        members.ref.current,
        { type: 'discard', baseline: workgroupToMembersState(props.observed) },
        members.semanticEqual,
      ),
    )
    lastSettledScopeRevisionRef.current = {
      version: props.observed.version,
      snapshotHash: props.observed.snapshotHash,
    }
    // Controller callbacks and ref-backed scope owners are stable; the query
    // receipt is the only observation trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.observed])

  useEffect(() => {
    if (
      controller.state.phase !== 'clean' ||
      props.observed.version !== controller.state.serverRevision.version ||
      props.observed.snapshotHash !== controller.state.serverRevision.snapshotHash ||
      (lastSettledScopeRevisionRef.current.version === props.observed.version &&
        lastSettledScopeRevisionRef.current.snapshotHash === props.observed.snapshotHash) ||
      (!config.ref.current.dirty && !members.ref.current.dirty)
    ) {
      return
    }
    transientRef.current.discard()
    transientRef.current = cleanTransient
    setTransient(cleanTransient)
    config.replace(
      editScopeReducer(config.ref.current, {
        type: 'discard',
        baseline: workgroupToConfigDraft(props.observed),
      }),
    )
    members.replace(
      editScopeReducer(
        members.ref.current,
        { type: 'discard', baseline: workgroupToMembersState(props.observed) },
        members.semanticEqual,
      ),
    )
    lastSettledScopeRevisionRef.current = {
      version: props.observed.version,
      snapshotHash: props.observed.snapshotHash,
    }
  }, [
    config,
    controller.state.phase,
    controller.state.serverRevision.snapshotHash,
    controller.state.serverRevision.version,
    members,
    props.observed,
  ])

  useEffect(() => {
    if (isAccessLoss(props.queryError)) remoteInaccessible(props.queryError)
  }, [props.queryError, remoteInaccessible])

  function applyValidity(
    configState: EditScopeState<WorkgroupConfigDraft>,
    memberState: EditScopeState<WorkgroupMembersState>,
  ) {
    const candidate = buildCompositeUpdatePayload(
      configState.draft,
      memberState.draft,
      props.initial,
    )
    const errorKeys = candidate.ok ? [] : Object.keys(candidate.errors)
    const configInvalid =
      errorKeys.includes('mode') ||
      errorKeys.includes('maxRounds') ||
      errorKeys.some((key) => !key.startsWith('member-') && key !== 'leader')
    const membersInvalid =
      errorKeys.includes('leader') || errorKeys.some((key) => key.startsWith('member-'))
    return {
      configState: editScopeReducer(configState, {
        type: 'validity',
        validity: configInvalid ? 'invalid' : 'valid',
        ...(configInvalid ? { firstInvalidTarget: 'workgroup-config' } : {}),
      }),
      membersState: editScopeReducer(memberState, {
        type: 'validity',
        validity: membersInvalid ? 'invalid' : 'valid',
        ...(membersInvalid ? { firstInvalidTarget: 'workgroup-members' } : {}),
      }),
      candidate,
    }
  }

  function commitPrepared(prepared: ReturnType<typeof applyValidity>, immediate: boolean): void {
    if (!prepared.candidate.ok || transientRef.current.dirty) return
    controller.commit(
      prepared.candidate.payload,
      {
        configRevision: prepared.configState.revision,
        membersRevision: prepared.membersState.revision,
        configWasDirty: prepared.configState.dirty,
        membersWasDirty: prepared.membersState.dirty,
        membersSubmitted: prepared.membersState.draft,
      },
      { immediate },
    )
  }

  function editDrafts(
    next: { config?: WorkgroupConfigDraft; members?: WorkgroupMembersState },
    immediate = false,
  ): void {
    if (!canUpdate) return
    let configState = config.ref.current
    let memberState = members.ref.current
    if (next.config !== undefined) {
      configState = editScopeReducer(configState, { type: 'edit', draft: next.config })
    }
    if (next.members !== undefined) {
      memberState = editScopeReducer(
        memberState,
        { type: 'edit', draft: next.members },
        members.semanticEqual,
      )
    }
    const prepared = applyValidity(configState, memberState)
    config.replace(prepared.configState)
    members.replace(prepared.membersState)
    commitPrepared(prepared, immediate)
  }

  resumeAutosaveRef.current = () => {
    const prepared = applyValidity(config.ref.current, members.ref.current)
    config.replace(prepared.configState)
    members.replace(prepared.membersState)
    commitPrepared(prepared, true)
  }

  const effectivePanel: WorkgroupPanelState =
    panel.kind === 'member' &&
    !members.state.draft.members.some((member) => member.key === panel.key)
      ? { kind: 'config' }
      : panel

  function applyPanel(
    next: WorkgroupPanelState,
    focus: 'field' | 'title' | 'none' = 'field',
  ): void {
    setFocusOn(focus)
    setPanel(next)
  }

  function closePanel(): void {
    const previous = panelRef.current
    applyPanel({ kind: 'config' })
    if (previous.kind === 'member') focusCardButton(previous.key)
    else if (previous.kind === 'add') {
      document
        .querySelector<HTMLElement>(
          `[data-testid="workgroup-add-${previous.memberType === 'agent' ? 'agent' : 'human'}-member"]`,
        )
        ?.focus()
    }
  }

  function onSelectCard(key: string): void {
    if (panel.kind === 'member' && panel.key === key) closePanel()
    else applyPanel({ kind: 'member', key })
  }

  function onSetLeader(key: string): void {
    if (!canUpdate) return
    editDrafts({ members: setLeader(members.ref.current.draft, key) }, true)
  }

  async function onRemoveMember(key: string): Promise<void> {
    if (!canUpdate) return
    const current = members.ref.current.draft
    const index = current.members.findIndex((member) => member.key === key)
    const next = removeMember(current, key)
    applyPanel({ kind: 'config' })
    editDrafts({ members: next }, true)
    const neighbor = next.members[Math.min(Math.max(index, 0), next.members.length - 1)]
    if (neighbor !== undefined) setTimeout(() => focusCardButton(neighbor.key), 0)
  }

  async function onAddMember(row: WorkgroupMemberRowState): Promise<void> {
    if (!canUpdate) return
    editDrafts({ members: addMember(members.ref.current.draft, row) }, true)
    applyPanel({ kind: 'member', key: row.key }, 'title')
  }

  const del = useMutation({
    mutationFn: async (confirm: string) => {
      const saved = await controller.ensureSaved()
      if (!controller.isSavedDraftCurrent(saved)) throw new Error('workgroup changed before delete')
      await api.deleteJson(`/api/workgroups/${encodeURIComponent(props.resourceId)}`, {
        confirm,
        expectedVersion: saved.server.version,
        clientMutationId: ulid(),
      })
    },
    onSuccess: () => {
      dirtyRef.current = null
      busyRef.current = false
      void queryClient.invalidateQueries({ queryKey: ['workgroups'] })
      void navigate({ to: '/workgroups' })
    },
    onError: () => {
      busyRef.current = false
    },
  })

  const launch = useMutation({
    mutationFn: async () => {
      const saved = await controller.ensureSaved()
      if (!controller.isSavedDraftCurrent(saved)) throw new Error('workgroup changed before launch')
      return saved
    },
    onSuccess: (saved) => {
      dirtyRef.current = null
      busyRef.current = false
      void navigate({
        to: '/tasks/new',
        search: {
          kind: 'workgroup',
          workgroupId: props.resourceId,
          workgroupVersion: saved.server.version,
        },
      })
    },
    onError: () => {
      busyRef.current = false
    },
  })

  const saveCopy = useMutation({
    mutationFn: async () => {
      if (copyIntent === null) throw new Error('missing workgroup copy draft')
      return api.post<WorkgroupDetail>('/api/workgroups', {
        ...copyIntent,
        // RFC-264: send the FOLDED name (what the server will store anyway).
        name: normalizeResourceDisplayName(copyName),
        description: copyDescription,
      })
    },
    onSuccess: (created) => {
      dirtyRef.current = null
      busyRef.current = false
      publishDetail(created)
      setCopyIntent(null)
      void navigate({ to: '/workgroups/$id', params: { id: created.id } })
    },
    onError: () => {
      busyRef.current = false
    },
  })

  const copyResource = useMutation({
    mutationFn: async () => {
      const saved = await controller.ensureSaved()
      if (!controller.isSavedDraftCurrent(saved)) {
        throw new Error(t('editor.actionDraftChanged'))
      }
      return api.post<WorkgroupDetail>(
        `/api/workgroups/${encodeURIComponent(props.resourceId)}/copy`,
        {
          expectedVersion: saved.server.version,
          expectedSnapshotHash: saved.server.snapshotHash,
        },
      )
    },
    onSuccess: (created) => {
      dirtyRef.current = null
      busyRef.current = false
      publishDetail(created)
      setHeaderSurface(null)
      void navigate({ to: '/workgroups/$id', params: { id: created.id } })
    },
    onError: (error) => {
      busyRef.current = false
      if (error instanceof ApiError && error.code === 'resource-operation-stale') {
        void props.refetch()
      }
    },
  })

  const [headerSurface, setHeaderSurface] = useState<
    'actions' | 'rename' | 'acl' | 'delete' | null
  >(null)
  const [exportActionBusy, setExportActionBusy] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDescription, setNewDescription] = useState('')
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null)
  // RFC-264: one shared verdict on the FOLDED name (the server normalizes
  // before validating), replacing the hand-rolled length + regex combo.
  const renameNameValid = isValidResourceDisplayName(normalizeResourceDisplayName(newName))
  const renameCanSave =
    renameNameValid &&
    (newName !== config.state.draft.name || newDescription !== config.state.draft.description)

  const readiness = workgroupLaunchReadiness({
    mode: config.state.draft.mode,
    leaderMemberId: members.state.draft.leaderKey,
    members: members.state.draft.members.map((member) => ({
      id: member.key,
      memberType: member.memberType,
    })),
  })
  const configErrors = built.ok ? {} : built.errors
  const unsafe =
    config.state.dirty ||
    members.state.dirty ||
    transient.dirty ||
    controller.state.phase !== 'clean'
  const busy =
    controller.state.phase === 'saving' ||
    controller.state.phase === 'reconciling' ||
    del.isPending ||
    launch.isPending ||
    saveCopy.isPending ||
    copyResource.isPending
  dirtyRef.current = unsafe ? props.resourceId : null
  busyRef.current = busy
  const deleteDisabled =
    blockReason !== null ||
    controller.state.phase !== 'clean' ||
    controller.state.transport === 'offline' ||
    del.isPending ||
    launch.isPending
  const launchDisabled =
    blockReason !== null ||
    controller.state.transport === 'offline' ||
    controller.state.phase === 'error' ||
    controller.state.phase === 'conflict' ||
    controller.state.phase === 'inaccessible' ||
    controller.state.phase === 'deleted' ||
    resourceStatusQuery.data?.ok === false ||
    del.isPending ||
    launch.isPending

  return (
    <div className="page page--split">
      <PageHeader
        className="editor-page-header editor-page-header--workgroup"
        title={config.state.draft.name || props.initial.name}
        meta={
          <div className="editor-resource-meta">
            <span className="editor-resource-meta__revision">
              <code className="editor-resource-meta__id">{props.initial.id}</code>
              <span className="editor-resource-meta__version">
                {' · v'}
                {controller.state.serverRevision.version}
              </span>
            </span>
            <WorkgroupDraftStatusSummary state={controller.state} />
            <IntentProvenanceBadge resourceType="workgroup" resourceId={props.initial.id} />
          </div>
        }
        actions={
          <>
            {canExecuteTasks && (
              <button
                type="button"
                className="btn btn--primary"
                disabled={!readiness.ready || launchDisabled}
                onClick={() => {
                  busyRef.current = true
                  launch.mutate()
                }}
                data-testid="workgroup-launch-button"
              >
                {launch.isPending ? t('common.saving') : t('workgroups.launchButton')}
              </button>
            )}
            <button
              ref={moreTriggerRef}
              type="button"
              className="btn"
              onClick={() => setHeaderSurface('actions')}
              data-testid="workgroup-more-actions"
            >
              {t('common.more')}
            </button>
          </>
        }
      />

      <FeedbackStack variant="section">
        {[del.error, launch.error, saveCopy.error]
          .filter((error) => error !== null && error !== undefined)
          .map((error, index) => (
            <ErrorBanner error={error} key={index} />
          ))}

        {props.queryError !== null &&
          props.queryError !== undefined &&
          !isAccessLoss(props.queryError) && (
            <ErrorBanner error={props.queryError} onRetry={() => void props.refetch()} />
          )}
      </FeedbackStack>

      <div className="workgroup-editor-status-stack" data-testid="workgroup-status-stack">
        {workgroupDraftHasNotice(controller.state) && (
          <WorkgroupDraftStatus
            state={controller.state}
            onRetryNow={controller.retry}
            onSaveCopy={controller.requestCopy}
            onLoadRemote={async () => {
              transientRef.current.discard()
              transientRef.current = cleanTransient
              setTransient(cleanTransient)
              await controller.confirmLoadRemote()
            }}
            onOverwriteRemote={controller.confirmOverwrite}
            onReturnToList={() => void navigate({ to: '/workgroups' })}
            canSaveCopy={canCreate}
            canOverwrite={canUpdate}
          />
        )}

        <FeedbackStack>
          {(!readiness.ready || readiness.warnings.length > 0) && (
            <NoticeBanner tone="warning" size="compact" testid="workgroup-readiness-banner">
              <div className="workgroup-readiness">
                {readiness.reasons.map((reason) => (
                  <span key={reason}>
                    {reason === 'no-agent-member'
                      ? t('workgroups.readiness.noAgentMember')
                      : t('workgroups.readiness.leaderMissing')}
                  </span>
                ))}
                {readiness.warnings.map((warning) => (
                  <span key={warning}>{t('workgroups.readiness.noNonLeaderWorker')}</span>
                ))}
              </div>
            </NoticeBanner>
          )}
          {resourceStatusQuery.data?.ok === false && (
            <NoticeBanner tone="error" size="compact" testid="workgroup-resource-integrity-banner">
              {t('workgroups.readiness.resourcesInvalid', {
                count: resourceStatusQuery.data.issues.length,
              })}
            </NoticeBanner>
          )}
        </FeedbackStack>
      </div>

      <div className="split">
        <aside className="split__list">
          <div className="workgroup-rail__head">
            <span className="workgroup-rail__title">{t('workgroups.sectionMembers')}</span>
            <span className="workgroup-rail__count">{members.state.draft.members.length}</span>
          </div>
          <button
            type="button"
            className={
              'btn btn--primary workgroup-config-entry' +
              (effectivePanel.kind === 'config' ? ' is-selected' : '')
            }
            aria-expanded={effectivePanel.kind === 'config'}
            aria-controls="workgroup-context-panel"
            onClick={() => applyPanel({ kind: 'config' })}
            data-testid="workgroup-config-entry"
          >
            <span className="split-card__name">
              <span aria-hidden="true">⚙ </span>
              {t('workgroups.panelConfigTitle')}
            </span>
          </button>
          <div
            className="split__cards"
            data-testid="workgroup-member-scroll"
            onClick={(event) => {
              if (effectivePanel.kind !== 'member') return
              const target = event.target as HTMLElement
              if (target.closest('[data-member-key], button, a, input') !== null) return
              closePanel()
            }}
          >
            <WorkgroupMemberGallery
              group={props.observed}
              membersState={members.state.draft}
              selectedKey={effectivePanel.kind === 'member' ? effectivePanel.key : null}
              onSelectCard={onSelectCard}
            />
          </div>
          {canUpdate && (
            <div className="workgroup-rail__add">
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => applyPanel({ kind: 'add', memberType: 'agent' })}
                data-testid="workgroup-add-agent-member"
              >
                {t('workgroups.addAgentMember')}
              </button>
              {config.state.draft.mode !== 'dynamic_workflow' && (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => applyPanel({ kind: 'add', memberType: 'human' })}
                  data-testid="workgroup-add-human-member"
                >
                  {t('workgroups.addHumanMember')}
                </button>
              )}
            </div>
          )}
        </aside>
        <section className="split__detail" data-testid="split-detail">
          <WorkgroupContextPanel
            group={{ ...props.observed, mode: config.state.draft.mode }}
            panel={effectivePanel}
            focusOn={focusOn}
            applying={controller.state.phase === 'saving'}
            applyError={controller.state.phase === 'error' ? controller.state.error : null}
            onClose={closePanel}
            configDraft={config.state.draft}
            configErrors={configErrors}
            onConfigChange={(next, meta) => editDrafts({ config: next }, meta?.immediate ?? false)}
            membersState={members.state.draft}
            onPatchMember={(key, patch) =>
              editDrafts({ members: patchMember(members.ref.current.draft, key, patch) })
            }
            onSetLeader={onSetLeader}
            onRemoveMember={onRemoveMember}
            onAddMember={onAddMember}
            onTransientDraftState={reportTransient}
            readOnly={!canUpdate}
          />
        </section>
      </div>

      <Dialog
        open={headerSurface === 'actions'}
        onClose={() => setHeaderSurface(null)}
        title={t('workgroups.actionsTitle')}
        triggerRef={moreTriggerRef}
        dismissDisabled={exportActionBusy}
        data-testid="workgroup-actions-dialog"
      >
        {copyResource.error !== null && copyResource.error !== undefined && (
          <ErrorBanner error={copyResource.error} />
        )}
        <ResourceActionList onBusyChange={setExportActionBusy}>
          {canCreate && (
            <button
              type="button"
              className="resource-action-list__item"
              disabled={
                blockReason !== null ||
                controller.state.transport === 'offline' ||
                controller.state.phase === 'error' ||
                controller.state.phase === 'conflict' ||
                controller.state.phase === 'inaccessible' ||
                controller.state.phase === 'deleted' ||
                del.isPending ||
                launch.isPending ||
                saveCopy.isPending ||
                copyResource.isPending
              }
              onClick={() => {
                copyResource.reset()
                busyRef.current = true
                copyResource.mutate()
              }}
              data-testid="workgroup-copy-action"
            >
              <strong>{copyResource.isPending ? t('workgroups.copying') : t('common.copy')}</strong>
              <span>{t('workgroups.copyActionHint')}</span>
            </button>
          )}
          <ResourcePackageExportButton
            type="workgroup"
            id={props.initial.id}
            name={controller.state.server.name}
            fence={{ expectedVersion: controller.state.serverRevision.version }}
            variant="action"
            disabled={unsafe || busy}
            disabledReason={t('resourcePackage.saveBeforeExport')}
          />
          {canWriteIntent && (
            <button
              type="button"
              className="resource-action-list__item"
              onClick={() => {
                setHeaderSurface(null)
                void navigate({
                  to: '/intent',
                  search: {
                    create: true,
                    mountType: 'workgroup',
                    mountId: props.initial.id,
                  },
                })
              }}
              data-testid="workgroup-intent-entry"
            >
              <strong>{t('intent.entryModify')}</strong>
              <span>{t('intent.entryModifyHint')}</span>
            </button>
          )}
          {canOpenObservation && (
            <ResourceActionItem
              label={t('observation.entry.label')}
              description={t('observation.entry.hint.workgroup')}
              onClick={() => {
                // 与上面的意图入口同一个顺序：先收起动作弹窗，再离开本页。
                setHeaderSurface(null)
                void navigate(observationLink({ type: 'workgroup', capability: props.initial.id }))
              }}
              data-testid="workgroup-observation-entry"
            />
          )}
          {canUpdate && (
            <button
              type="button"
              className="resource-action-list__item"
              disabled={
                controller.state.phase === 'inaccessible' || controller.state.phase === 'deleted'
              }
              onClick={() => {
                setNewName(config.ref.current.draft.name)
                setNewDescription(config.ref.current.draft.description)
                setHeaderSurface('rename')
              }}
              data-testid="workgroup-rename-button"
            >
              <strong>{t('workgroups.renameButton')}</strong>
              <span>{t('workgroups.renameActionHint')}</span>
            </button>
          )}
          {/* RFC-324 —— 权限入口挂方法级点，不挂行级档位：面板对只读者是只读视图，
              藏起来等于让被授权者看不到自己是被谁、以什么档位授权的。 */}
          {canManageAcl &&
            actor.data !== null &&
            actor.data !== undefined &&
            actor.data.source !== 'daemon' && (
              <button
                type="button"
                className="resource-action-list__item"
                disabled={
                  controller.state.phase === 'inaccessible' || controller.state.phase === 'deleted'
                }
                onClick={() => setHeaderSurface('acl')}
                data-testid="workgroup-acl-button"
              >
                <strong>{t('acl.title')}</strong>
                <span>{t('workgroups.aclActionHint')}</span>
              </button>
            )}
          {canDelete && (
            <button
              type="button"
              className="resource-action-list__item resource-action-list__item--danger"
              disabled={deleteDisabled}
              onClick={() => setHeaderSurface('delete')}
              data-testid="workgroup-delete-button"
            >
              <strong>{t('common.delete')}</strong>
              <span>{t('workgroups.deleteActionHint')}</span>
            </button>
          )}
        </ResourceActionList>
      </Dialog>

      {/* 入口按钮挂 canManageAcl，弹窗本体也必须挂同一个守卫：只读被授权者要看得见
          自己是以什么档位被授权的。两个守卫不一致 = 按钮点得到、面板弹不出来。 */}
      {canManageAcl && (
        <Dialog
          open={headerSurface === 'acl'}
          onClose={() => setHeaderSurface(null)}
          title={t('acl.title')}
          triggerRef={moreTriggerRef}
          data-testid="workgroup-acl-dialog"
        >
          <AclPanel
            resourceBaseUrl={`/api/workgroups/${encodeURIComponent(props.resourceId)}`}
            invalidateKey={['workgroups']}
            onSaved={() => setHeaderSurface(null)}
            onCancel={() => setHeaderSurface(null)}
          />
        </Dialog>
      )}

      {canDelete && (
        <ConfirmDialog
          open={headerSurface === 'delete'}
          onClose={() => setHeaderSurface(null)}
          title={t('common.deleteConfirm.title', { name: controller.state.server.name })}
          description={t('common.deleteConfirm.body')}
          confirmLabel={t('common.delete')}
          tone="danger"
          triggerRef={moreTriggerRef}
          confirmInput={{
            expected: controller.state.server.name,
            label: t('common.deleteConfirm.inputLabel', {
              name: controller.state.server.name,
            }),
            placeholder: controller.state.server.name,
          }}
          onConfirm={(context) => {
            busyRef.current = true
            return del.mutateAsync(context?.typedConfirm ?? '')
          }}
        />
      )}

      {canUpdate && (
        <RenameDialog
          open={headerSurface === 'rename'}
          onClose={() => setHeaderSurface(null)}
          title={t('workgroups.renameTitle')}
          testidPrefix="workgroup"
          nameLabel={t('workgroups.renameField')}
          nameHint={t('workgroups.fieldNameHint')}
          name={newName}
          onNameChange={setNewName}
          descriptionLabel={t('workgroups.fieldDescription')}
          description={newDescription}
          onDescriptionChange={setNewDescription}
          descriptionMaxLength={4096}
          canSave={renameCanSave}
          pending={false}
          onSave={() => {
            if (!renameCanSave) return
            editDrafts(
              {
                config: {
                  ...config.ref.current.draft,
                  // RFC-264: store the FOLDED name — the server folds on write, so
                  // keeping the raw value here would leave the draft permanently
                  // "dirty" against the persisted row.
                  name: normalizeResourceDisplayName(newName),
                  description: newDescription,
                },
              },
              true,
            )
            setHeaderSurface(null)
          }}
          triggerRef={moreTriggerRef}
        />
      )}

      {canCreate && (
        <RenameDialog
          open={copyIntent !== null}
          onClose={() => setCopyIntent(null)}
          title={t('editor.draftStatus.saveCopy')}
          testidPrefix="workgroup-copy"
          nameLabel={t('workgroups.fieldName')}
          nameHint={t('workgroups.fieldNameHint')}
          name={copyName}
          onNameChange={setCopyName}
          descriptionLabel={t('workgroups.fieldDescription')}
          description={copyDescription}
          onDescriptionChange={setCopyDescription}
          descriptionMaxLength={4096}
          canSave={
            copyIntent !== null &&
            isValidResourceDisplayName(normalizeResourceDisplayName(copyName))
          }
          pending={saveCopy.isPending}
          submitError={saveCopy.error === null ? undefined : String(saveCopy.error)}
          onSave={() => {
            busyRef.current = true
            saveCopy.mutate()
          }}
          triggerRef={copyTriggerRef}
        />
      )}

      <UnsavedChangesGuard
        dirtyRef={dirtyRef}
        busyRef={busyRef}
        onDiscard={() => {
          if (busyRef.current) return false
          transientRef.current.discard()
          config.replace(editScopeReducer(config.ref.current, { type: 'discard' }))
          members.replace(
            editScopeReducer(members.ref.current, { type: 'discard' }, members.semanticEqual),
          )
          transientRef.current = cleanTransient
          dirtyRef.current = null
          return true
        }}
      />
    </div>
  )
}

function isAccessLoss(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 403 || error.status === 404)
}
