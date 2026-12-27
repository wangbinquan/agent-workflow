// RFC-257 T10 / UX closure — webhook ingress endpoints.
//
// Endpoints are the first business step in the webhook journey. The surface
// uses the shared Card / QueryState / Dialog / ConfirmDialog / NoticeBanner
// primitives, keeps one-time secrets visible only in the explicit reveal
// dialog, and requires a consequence-aware confirmation before rotation.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { WebhookEndpoint } from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Card } from '@/components/Card'
import { ConfirmButton } from '@/components/ConfirmButton'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Dialog } from '@/components/Dialog'
import { EmptyState } from '@/components/EmptyState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { FeedbackStack } from '@/components/FeedbackStack'
import { Field, Switch, TextInput } from '@/components/Form'
import { NoticeBanner } from '@/components/NoticeBanner'
import { QueryState } from '@/components/QueryState'
import { RelativeTime } from '@/components/RelativeTime'
import { Segmented } from '@/components/Segmented'
import { StatusChip } from '@/components/StatusChip'
import {
  authoritySettled,
  hasPermissionAtRequest,
  useAuthSessionRevision,
  usePermission,
} from '@/hooks/useActor'
import { copyText } from '@/lib/clipboard'
import { getAuthSessionRevision } from '@/stores/auth'
import { isGatewayIdentity } from '@/stores/deployment'

type EndpointWire = WebhookEndpoint & { ingressUrl: string | null }
type EndpointWithSecret = EndpointWire & { secret: string }
type CopyState = 'idle' | 'ok' | 'failed'
type Provider = WebhookEndpoint['provider']

interface ManagementRequest<T> {
  session: number
  authRevision: number
  input: T
}

const QUERY_KEY = ['webhook-endpoints']

/** 平台专名不进 i18n（两个 locale 同形）。 */
const PROVIDER_NAMES: Record<Provider, string> = { gitlab: 'GitLab', github: 'GitHub' }

/**
 * RFC-260/RFC-305：canManage=false 渲染只读视图——无新建/轮换/删除/开关；hook URL 由后端
 * 响应分层脱敏（urlToken/ingressUrl 为 null），这里只负责把掩码 hint 渲染出来。
 */
export function WebhookEndpointCard({
  // fail-closed（评审门 F-8）：漏传按只读渲染；管理视图必须显式声明。
  canManage: requestedCanManage = false,
}: { canManage?: boolean } = {}): React.ReactElement {
  const { t } = useTranslation()
  const client = useQueryClient()
  const liveCanManage = usePermission('webhook-endpoints:manage')
  const authRevision = useAuthSessionRevision()
  const canManage = requestedCanManage && liveCanManage
  const hosted = isGatewayIdentity()
  const [error, setError] = useState<unknown>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [provider, setProvider] = useState<Provider>('gitlab')
  const [protocol, setProtocol] = useState<'http' | 'ssh'>('http')
  const [rotateTarget, setRotateTarget] = useState<EndpointWire | null>(null)
  const [urlCopyState, setUrlCopyState] = useState<CopyState>('idle')
  const [secretCopyState, setSecretCopyState] = useState<CopyState>('idle')
  // One-time secret flows can replace the confirmation/create Dialog before
  // it restores focus. Keep the originating control explicitly so the final
  // Done action has a stable destination (not <body>, especially on WebKit).
  const secretTriggerRef = useRef<HTMLButtonElement | null>(null)
  /** One-time secret reveal (the only frontend state allowed to hold plaintext). */
  const [minted, setMinted] = useState<EndpointWithSecret | null>(null)
  const managementSessionRef = useRef(0)
  const previousCanManageRef = useRef(canManage)
  const activeAuthRevisionRef = useRef(authRevision)
  const resetMutationsRef = useRef<() => void>(() => {})

  const query = useQuery({
    queryKey: [...QUERY_KEY, authRevision, canManage ? 'manage' : 'viewer'],
    queryFn: ({ signal }) => api.get<EndpointWire[]>('/api/webhook-endpoints', undefined, signal),
  })
  const invalidate = () => void client.invalidateQueries({ queryKey: QUERY_KEY })
  const requestIsCurrent = (session: number, expectedAuthRevision: number): boolean =>
    expectedAuthRevision === getAuthSessionRevision() &&
    session === managementSessionRef.current &&
    hasPermissionAtRequest(client, 'webhook-endpoints:manage')

  const create = useMutation({
    mutationFn: async ({
      input,
      session,
      authRevision: requestAuthRevision,
    }: ManagementRequest<{ name: string; provider: Provider; protocol: 'http' | 'ssh' }>) => {
      await authoritySettled(client)
      if (!requestIsCurrent(session, requestAuthRevision)) {
        throw new Error('Webhook endpoint management permission changed')
      }
      const created = await api.post<EndpointWithSecret>('/api/webhook-endpoints', {
        name: input.name,
        provider: input.provider,
        preferredCloneProtocol: input.protocol,
      })
      // MutationCache must never retain the one-time plaintext. Consume it in
      // the request function, publish only to the dedicated reveal state while
      // this management session is still current, and resolve with no data.
      if (requestIsCurrent(session, requestAuthRevision)) {
        setSecretCopyState('idle')
        setMinted(created)
      }
    },
    onSuccess: (_result, request) => {
      if (!requestIsCurrent(request.session, request.authRevision)) return
      setError(null)
      setCreateOpen(false)
      setName('')
      invalidate()
    },
    onError: (nextError, request) => {
      if (requestIsCurrent(request.session, request.authRevision)) setError(nextError)
    },
  })
  const rotateSecret = useMutation({
    mutationFn: async ({
      input: id,
      session,
      authRevision: requestAuthRevision,
    }: ManagementRequest<string>) => {
      await authoritySettled(client)
      if (!requestIsCurrent(session, requestAuthRevision)) {
        throw new Error('Webhook endpoint management permission changed')
      }
      const rotated = await api.post<EndpointWithSecret>(
        `/api/webhook-endpoints/${encodeURIComponent(id)}/rotate-secret`,
      )
      if (requestIsCurrent(session, requestAuthRevision)) {
        setSecretCopyState('idle')
        setMinted(rotated)
      }
    },
    onSuccess: (_result, request) => {
      if (!requestIsCurrent(request.session, request.authRevision)) return
      setError(null)
      invalidate()
    },
    onError: (nextError, request) => {
      if (requestIsCurrent(request.session, request.authRevision)) setError(nextError)
    },
  })
  const toggle = useMutation({
    mutationFn: async ({
      input,
      session,
      authRevision: requestAuthRevision,
    }: ManagementRequest<{ id: string; enabled: boolean }>) => {
      await authoritySettled(client)
      if (!requestIsCurrent(session, requestAuthRevision)) {
        throw new Error('Webhook endpoint management permission changed')
      }
      return api.put<EndpointWire>(`/api/webhook-endpoints/${encodeURIComponent(input.id)}`, {
        enabled: input.enabled,
      })
    },
    onSuccess: (_updated, request) => {
      if (!requestIsCurrent(request.session, request.authRevision)) return
      setError(null)
      invalidate()
    },
    onError: (nextError, request) => {
      if (requestIsCurrent(request.session, request.authRevision)) setError(nextError)
    },
  })
  const remove = useMutation({
    mutationFn: async ({
      input: id,
      session,
      authRevision: requestAuthRevision,
    }: ManagementRequest<string>) => {
      await authoritySettled(client)
      if (!requestIsCurrent(session, requestAuthRevision)) {
        throw new Error('Webhook endpoint management permission changed')
      }
      return api.delete(`/api/webhook-endpoints/${encodeURIComponent(id)}`)
    },
    onSuccess: (_deleted, request) => {
      if (!requestIsCurrent(request.session, request.authRevision)) return
      setError(null)
      invalidate()
    },
    onError: (nextError, request) => {
      if (requestIsCurrent(request.session, request.authRevision)) setError(nextError)
    },
  })
  resetMutationsRef.current = () => {
    create.reset()
    rotateSecret.reset()
    toggle.reset()
    remove.reset()
  }

  useLayoutEffect(() => {
    const lostManagement = previousCanManageRef.current && !canManage
    previousCanManageRef.current = canManage
    const previousAuthRevision = activeAuthRevisionRef.current
    const authChanged = previousAuthRevision !== authRevision
    activeAuthRevisionRef.current = authRevision
    if (!canManage || authChanged) {
      if (lostManagement || authChanged) managementSessionRef.current += 1
      if (lostManagement || authChanged) {
        client.removeQueries({
          queryKey: [...QUERY_KEY, previousAuthRevision, 'manage'],
          exact: true,
        })
      }
      setError(null)
      setCreateOpen(false)
      setName('')
      setProvider('gitlab')
      setProtocol('http')
      setRotateTarget(null)
      setUrlCopyState('idle')
      setSecretCopyState('idle')
      setMinted(null)
      resetMutationsRef.current()
    }
  }, [authRevision, canManage, client])

  const managementSession = managementSessionRef.current

  const openCreate = (trigger: HTMLButtonElement) => {
    if (!requestIsCurrent(managementSession, authRevision)) return
    secretTriggerRef.current = trigger
    setError(null)
    setCreateOpen(true)
  }
  const createAction = (
    <button
      type="button"
      className="btn btn--primary event-source-create-action"
      onClick={(event) => openCreate(event.currentTarget)}
      data-testid="webhook-endpoint-add"
    >
      {t('settings.webhookEndpoints.add')}
    </button>
  )
  const copyUrl = async (value: string): Promise<void> => {
    if (!requestIsCurrent(managementSession, authRevision)) return
    setUrlCopyState((await copyText(value)) ? 'ok' : 'failed')
  }
  const copySecret = async (value: string): Promise<void> => {
    if (!requestIsCurrent(managementSession, authRevision)) return
    setSecretCopyState((await copyText(value)) ? 'ok' : 'failed')
  }

  return (
    <section className="webhook-panel" data-testid="webhook-endpoints">
      <div className="webhook-panel__intro">
        <div>
          <span className="webhook-panel__eyebrow">{t('settings.webhookEndpoints.eyebrow')}</span>
          <h2>{t('settings.webhookEndpoints.title')}</h2>
          <p>{t('settings.webhookEndpoints.hint')}</p>
        </div>
        {canManage && createAction}
      </div>

      <FeedbackStack variant="section">
        {error !== null && <ErrorBanner error={error} />}
        {urlCopyState === 'ok' && (
          <NoticeBanner
            tone="success"
            size="compact"
            dismiss={{
              label: t('common.close'),
              onDismiss: () => setUrlCopyState('idle'),
            }}
          >
            {t('settings.webhookEndpoints.urlCopied')}
          </NoticeBanner>
        )}
        {urlCopyState === 'failed' && (
          <NoticeBanner
            tone="error"
            size="compact"
            dismiss={{
              label: t('common.close'),
              onDismiss: () => setUrlCopyState('idle'),
            }}
          >
            {t('settings.webhookEndpoints.copyFailed')}
          </NoticeBanner>
        )}
      </FeedbackStack>

      <QueryState
        query={query}
        data={
          canManage
            ? (query.data ?? [])
            : (query.data ?? []).map((row) => ({
                ...row,
                urlToken: null,
                ingressUrl: null,
              }))
        }
        empty={
          <EmptyState
            title={t('settings.webhookEndpoints.empty')}
            description={
              canManage
                ? t('settings.webhookEndpoints.emptyDescription')
                : t('settings.webhookEndpoints.emptyReadonlyDescription')
            }
            action={canManage ? createAction : undefined}
          />
        }
      >
        {(rows) => (
          <div className="webhook-card-grid" data-testid="webhook-endpoint-list">
            {rows.map((row) => (
              <Card
                key={row.id}
                className="webhook-endpoint-card"
                title={row.name}
                actions={
                  <StatusChip kind={row.enabled ? 'success' : 'neutral'} size="sm">
                    {t(
                      row.enabled
                        ? 'settings.webhookEndpoints.enabled'
                        : 'settings.webhookEndpoints.disabled',
                    )}
                  </StatusChip>
                }
                footer={
                  canManage ? (
                    <div className="webhook-card__footer">
                      <Switch
                        checked={row.enabled}
                        onChange={(enabled) =>
                          toggle.mutate({
                            session: managementSession,
                            authRevision,
                            input: { id: row.id, enabled },
                          })
                        }
                        disabled={toggle.isPending}
                        label={t('settings.webhookEndpoints.enabledSwitch')}
                      />
                      <div className="page__actions">
                        <button
                          type="button"
                          className="btn btn--sm"
                          onClick={(event) => {
                            secretTriggerRef.current = event.currentTarget
                            setRotateTarget(row)
                          }}
                          disabled={rotateSecret.isPending}
                          data-testid={`webhook-endpoint-rotate-${row.id}`}
                        >
                          {t('settings.webhookEndpoints.rotateSecret')}
                        </button>
                        <ConfirmButton
                          label={t('common.delete')}
                          confirmLabel={t('settings.webhookEndpoints.deleteConfirm')}
                          variant="danger"
                          size="sm"
                          confirmationKey={row.id}
                          onConfirm={() =>
                            remove.mutateAsync({
                              session: managementSession,
                              authRevision,
                              input: row.id,
                            })
                          }
                        />
                      </div>
                    </div>
                  ) : undefined
                }
                data-testid={`webhook-endpoint-${row.id}`}
              >
                <dl className="webhook-facts">
                  <div>
                    <dt>{t('settings.webhookEndpoints.providerLabel')}</dt>
                    <dd data-testid={`webhook-endpoint-provider-${row.id}`}>
                      {PROVIDER_NAMES[row.provider]}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('settings.webhookEndpoints.protocolLabel')}</dt>
                    <dd>{row.preferredCloneProtocol.toUpperCase()}</dd>
                  </div>
                  <div>
                    <dt>{t('settings.webhookEndpoints.secretLabel')}</dt>
                    <dd>
                      <code>•••• {row.secretHint ?? '????'}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>{t('settings.webhookEndpoints.lastDeliveryLabel')}</dt>
                    <dd>
                      {row.lastDeliveryAt === null ? (
                        t('settings.webhookEndpoints.neverDelivered')
                      ) : (
                        <RelativeTime ts={row.lastDeliveryAt} />
                      )}
                    </dd>
                  </div>
                </dl>

                {hosted ? (
                  // RFC-370 v3 V8：托管部署只经 CrewStation 事件投递，没有直连地址可展示；
                  // 运维把仓库绑定到这里给出的端点 ID 上（AW_EVENT_SOURCES）。
                  <NoticeBanner
                    tone="info"
                    size="compact"
                    title={t('hostedEvents.endpointTitle')}
                    testid={`webhook-endpoint-hosted-${row.id}`}
                  >
                    <p>{t('hostedEvents.endpoint')}</p>
                    <p>
                      <span>{t('hostedEvents.endpointId')}</span>{' '}
                      <code data-testid={`webhook-endpoint-id-${row.id}`}>{row.id}</code>
                    </p>
                  </NoticeBanner>
                ) : row.urlToken === null ? (
                  // RFC-260：脱敏 viewer——后端响应里就没有明文，这里只渲染掩码。
                  <div className="webhook-endpoint__url">
                    <div>
                      <span>{t('settings.webhookEndpoints.urlLabel')}</span>
                      <code data-testid={`webhook-endpoint-url-masked-${row.id}`}>
                        {`/webhooks/${row.provider}/•••• ${row.urlTokenHint ?? '????'}`}
                      </code>
                    </div>
                    <span className="muted">{t('settings.webhookEndpoints.urlMaskedHint')}</span>
                  </div>
                ) : row.ingressUrl !== null ? (
                  <div className="webhook-endpoint__url">
                    <div>
                      <span>{t('settings.webhookEndpoints.urlLabel')}</span>
                      <code data-testid={`webhook-endpoint-url-${row.id}`}>{row.ingressUrl}</code>
                    </div>
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => void copyUrl(row.ingressUrl ?? '')}
                      data-testid={`webhook-endpoint-copy-url-${row.id}`}
                    >
                      {t('settings.webhookEndpoints.copyUrl')}
                    </button>
                  </div>
                ) : (
                  <NoticeBanner tone="warning" size="compact">
                    <strong>{t('settings.webhookEndpoints.noPublicBaseUrlTitle')}</strong>
                    <p>
                      {t('settings.webhookEndpoints.noPublicBaseUrl', {
                        path: `/webhooks/${row.provider}/${row.urlToken}`,
                      })}
                    </p>
                  </NoticeBanner>
                )}
              </Card>
            ))}
          </div>
        )}
      </QueryState>

      <Dialog
        open={canManage && createOpen}
        onClose={() => setCreateOpen(false)}
        title={t('settings.webhookEndpoints.addTitle')}
        size="md"
        dismissDisabled={create.isPending}
        triggerRef={secretTriggerRef}
        data-testid="webhook-endpoint-create-dialog"
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={create.isPending}
              onClick={() => setCreateOpen(false)}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={name.trim() === '' || create.isPending}
              onClick={() =>
                create.mutate({
                  session: managementSession,
                  authRevision,
                  input: { name, provider, protocol },
                })
              }
              data-testid="webhook-endpoint-create-submit"
            >
              {t('settings.webhookEndpoints.createSubmit')}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <p className="muted">{t('settings.webhookEndpoints.createDescription')}</p>
          <Field label={t('settings.webhookEndpoints.nameLabel')} required>
            <TextInput
              value={name}
              onChange={setName}
              data-testid="webhook-endpoint-name"
              placeholder={t('settings.webhookEndpoints.namePlaceholder')}
            />
          </Field>
          <Field
            label={t('settings.webhookEndpoints.providerLabel')}
            hint={
              provider === 'github'
                ? t('settings.webhookEndpoints.providerHintGithub')
                : t('settings.webhookEndpoints.providerHintGitlab')
            }
            group
          >
            <Segmented<Provider>
              value={provider}
              onChange={setProvider}
              ariaLabel={t('settings.webhookEndpoints.providerLabel')}
              options={[
                { value: 'gitlab', label: PROVIDER_NAMES.gitlab },
                { value: 'github', label: PROVIDER_NAMES.github },
              ]}
            />
          </Field>
          <Field
            label={t('settings.webhookEndpoints.protocolLabel')}
            hint={t('settings.webhookEndpoints.protocolHint')}
            group
          >
            <Segmented<'http' | 'ssh'>
              value={protocol}
              onChange={setProtocol}
              ariaLabel={t('settings.webhookEndpoints.protocolLabel')}
              options={[
                { value: 'http', label: 'HTTP' },
                { value: 'ssh', label: 'SSH' },
              ]}
            />
          </Field>
        </div>
      </Dialog>

      <ConfirmDialog
        open={canManage && rotateTarget !== null}
        title={t('settings.webhookEndpoints.rotateConfirmTitle')}
        description={t('settings.webhookEndpoints.rotateConfirmDescription', {
          name: rotateTarget?.name ?? '',
        })}
        confirmLabel={t('settings.webhookEndpoints.rotateConfirmAction')}
        tone="danger"
        triggerRef={secretTriggerRef}
        onClose={() => setRotateTarget(null)}
        onConfirm={async () => {
          if (rotateTarget === null) return
          await rotateSecret.mutateAsync({
            session: managementSession,
            authRevision,
            input: rotateTarget.id,
          })
        }}
      />

      <Dialog
        open={canManage && minted !== null}
        onClose={() => {}}
        title={t('settings.webhookEndpoints.secretTitle')}
        size="md"
        dismissDisabled
        triggerRef={secretTriggerRef}
        data-testid="webhook-endpoint-secret-dialog"
        footer={
          <button type="button" className="btn btn--primary" onClick={() => setMinted(null)}>
            {t('settings.webhookEndpoints.secretDone')}
          </button>
        }
      >
        {minted !== null && (
          <div className="form-grid">
            <NoticeBanner tone="warning">
              <strong>{t('settings.webhookEndpoints.secretOnceTitle')}</strong>
              <p>
                {t('settings.webhookEndpoints.secretOnce', {
                  provider: PROVIDER_NAMES[minted.provider],
                })}
              </p>
            </NoticeBanner>
            <Field label={t('settings.webhookEndpoints.secretLabel')} group>
              <code className="token-reveal" data-testid="webhook-endpoint-secret-value">
                {minted.secret}
              </code>
              <div className="token-reveal__actions">
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void copySecret(minted.secret)}
                >
                  {t('settings.webhookEndpoints.copySecret')}
                </button>
                {secretCopyState === 'ok' && (
                  <span className="token-reveal__status" role="status">
                    {t('settings.webhookEndpoints.secretCopied')}
                  </span>
                )}
                {secretCopyState === 'failed' && (
                  <span className="token-reveal__status token-reveal__status--error" role="status">
                    {t('settings.webhookEndpoints.copyFailed')}
                  </span>
                )}
              </div>
            </Field>
            {minted.ingressUrl !== null && (
              <Field label={t('settings.webhookEndpoints.urlLabel')}>
                <code className="webhook-secret-dialog__url">{minted.ingressUrl}</code>
              </Field>
            )}
            <p className="muted" data-testid="webhook-endpoint-paste-hint">
              {minted.provider === 'github'
                ? t('settings.webhookEndpoints.secretPasteHintGithub')
                : t('settings.webhookEndpoints.secretPasteHintGitlab')}
            </p>
          </div>
        )}
      </Dialog>
    </section>
  )
}
