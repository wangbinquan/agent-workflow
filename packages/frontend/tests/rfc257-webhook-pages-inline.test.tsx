// RFC-257 UI 修订 — /webhooks 单页（route-ux-inventory 的 owner）。
// 锁：具备相应权限时三 tab（端点/触发器/投递）渲染与切换、
// triggers/deliveries 面板行，以及缺少写权限时的只读态。
// 2026-08-14 视觉层级回归锁：事件、目标形态与执行空间必须留在各自的路径卡片里，
// 不能脱离「响应事件 / 启动目标」后平铺成一组无法辨认归属的标签。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import i18n from '../src/i18n'
import { meQueryOptions } from '../src/hooks/useActor'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { askAccountAgain } from './helpers/accountAnswer'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const WEBHOOK_WRITE_PERMISSIONS = [
  'webhook-endpoints:manage',
  'event-automation-rules:create',
  'event-automation-rules:update',
  'event-automation-rules:delete',
] as const
let permissions: string[] = [...WEBHOOK_WRITE_PERMISSIONS]
let triggers: unknown[] = []
let deliveries: unknown[] = []
let endpoints: unknown[] = []
let triggerWriteCount = 0

function meResponse() {
  return {
    user: { id: 'u1', username: 'root', displayName: 'root', role: 'user', status: 'active' },
    source: 'session',
    permissions,
    linkedIdentities: [],
    pats: [],
  }
}

async function renderWebhooks(initialSearch = '') {
  const mod = await import('../src/routes/webhooks')
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const pageRoute = { ...mod.Route, options: mod.Route.options }
  // createRoute 已绑定 RootRoute（真 __root）；memory router 需要重新挂树 —
  // 直接复用组件与 validateSearch 构一个同路径 route。
  const { createRoute } = await import('@tanstack/react-router')
  void pageRoute
  const hosted = createRoute({
    getParentRoute: () => rootRoute,
    path: '/webhooks',
    validateSearch: mod.validateWebhooksSearch,
    component: mod.Route.options.component!,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([hosted]),
    history: createMemoryHistory({ initialEntries: [`/webhooks${initialSearch}`] }),
  })
  render(
    <QueryClientProvider client={qc}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
  return qc
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  setBaseUrl(`http://webhooks-page-${crypto.randomUUID()}.test`)
  setToken('tok')
  permissions = [...WEBHOOK_WRITE_PERMISSIONS]
  triggers = []
  deliveries = []
  endpoints = [
    {
      id: 'ep1',
      name: 'Internal GitLab',
      provider: 'gitlab',
      urlToken: 'aw_whk_tok1',
      enabled: true,
      preferredCloneProtocol: 'http',
      hasSecret: true,
      secretHint: 'ab12',
      lastDeliveryAt: null,
      createdAt: 1,
      updatedAt: 1,
      ingressUrl: 'https://aw.example.com/webhooks/gitlab/aw_whk_tok1',
    },
  ]
  triggerWriteCount = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL | Request).toString()
    const method = init?.method ?? 'GET'
    if (url.includes('/api/auth/me')) return jsonResponse(meResponse())
    if (url.includes('/api/webhook-triggers')) {
      if (method !== 'GET') triggerWriteCount += 1
      return jsonResponse(triggers)
    }
    if (url.includes('/api/webhook-endpoints')) return jsonResponse(endpoints)
    // RFC-261：列表响应封套化；/repos 是仓库过滤下拉的选项源。
    if (url.includes('/api/webhook-deliveries/repos')) return jsonResponse([])
    if (url.includes('/api/webhook-deliveries'))
      return jsonResponse({
        items: deliveries,
        total: deliveries.length,
        page: 1,
        pageCount: 1,
      })
    if (url.includes('/api/workflows')) return jsonResponse([])
    if (url.includes('/api/agents')) return jsonResponse([])
    if (url.includes('/api/workgroups')) return jsonResponse([])
    return jsonResponse([])
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('RFC-257 · /webhooks page (write-capable actor)', () => {
  test('renders the header, the three tabs, and the endpoints tab by default', async () => {
    await renderWebhooks()
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Webhook Automation' })).toBeTruthy()
    })
    expect(await screen.findByTestId('webhooks-tab-endpoints')).toBeTruthy()
    expect(screen.getByTestId('webhooks-tab-triggers')).toBeTruthy()
    expect(screen.getByTestId('webhooks-tab-deliveries')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('webhook-endpoints')).toBeTruthy())
  })

  test('triggers tab renders the panel with a trigger row', async () => {
    triggers = [
      {
        id: 'tr1',
        name: '修到绿',
        endpointId: 'ep1',
        ownerUserId: 'u1',
        enabled: true,
        repoScope: { kind: 'prefix', prefix: 'platform/' },
        eventTypes: ['pipeline_failed'],
        branchFilter: null,
        commandPrefix: null,
        ignoreUsernames: ['aw-bot'],
        launchKind: 'workflow',
        launchRefId: 'wf1',
        launchPayload: { inputs: {} },
        migrationError: null,
        maxConsecutiveFires: 3,
        autoRegisterRepos: true,
        lastFiredAt: null,
        lastStatus: 'launched',
        lastError: null,
        lastTaskId: null,
        consecutiveFailures: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    await renderWebhooks('?tab=triggers')
    await waitFor(() => expect(screen.getByTestId('webhook-triggers-panel')).toBeTruthy())
    const triggerCard = await screen.findByTestId('webhook-trigger-tr1')
    expect(screen.getByText(/platform\/\*/)).toBeTruthy()
    const eventsGroup = within(triggerCard).getByRole('group', { name: 'Respond to' })
    const targetGroup = within(triggerCard).getByRole('group', { name: 'Launch target' })
    expect(within(eventsGroup).getByText('Pipeline failed')).toBeTruthy()
    expect(within(eventsGroup).queryByText('Workflow')).toBeNull()
    expect(within(targetGroup).getByText('Workflow')).toBeTruthy()
    expect(within(targetGroup).getByTestId('webhook-trigger-space-tr1').textContent).toBe(
      'Event repository',
    )
    expect(within(targetGroup).queryByText('Pipeline failed')).toBeNull()
  })

  test('corrupt trigger keeps only the corrupt badge and does not guess an execution space', async () => {
    triggers = [
      {
        id: 'tr-corrupt',
        name: 'Broken rule',
        endpointId: 'ep1',
        ownerUserId: 'u1',
        enabled: false,
        repoScope: null,
        eventTypes: null,
        branchFilter: null,
        commandPrefix: null,
        ignoreUsernames: null,
        launchKind: 'workflow',
        launchRefId: 'wf1',
        launchPayload: null,
        migrationError: { launchPayload: 'launch-payload-invalid' },
        maxConsecutiveFires: 3,
        autoRegisterRepos: false,
        lastFiredAt: null,
        lastStatus: null,
        lastError: null,
        lastTaskId: null,
        consecutiveFailures: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    await renderWebhooks('?tab=triggers')
    await screen.findByTestId('webhook-trigger-tr-corrupt')
    expect(screen.getByText('Corrupt config')).toBeTruthy()
    expect(screen.queryByTestId('webhook-trigger-space-tr-corrupt')).toBeNull()
  })

  test('deliveries tab renders the audit panel; rejected replay disabled', async () => {
    deliveries = [
      {
        id: 'd1',
        endpointId: 'ep1',
        eventUuid: 'u-1',
        attemptCount: 1,
        gitlabEventHeader: 'Pipeline Hook',
        objectKind: 'pipeline',
        eventType: 'pipeline_failed',
        repoPath: 'platform/api',
        streamHint: 'platform/api|mr:42',
        status: 'rejected',
        statusReason: 'invalid-token',
        replayedFromDeliveryId: null,
        receivedAt: Date.now(),
      },
    ]
    await renderWebhooks('?tab=deliveries')
    await waitFor(() => expect(screen.getByTestId('webhook-deliveries-panel')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('webhook-delivery-d1')).toBeTruthy())
    const row = screen.getByTestId('webhook-delivery-d1')
    expect(within(row).getByText('Rejected')).toBeTruthy()
    expect((screen.getByTestId('webhook-delivery-replay-d1') as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  test('tab switching via the TabBar reaches the triggers panel', async () => {
    await renderWebhooks()
    await waitFor(() => expect(screen.getByTestId('webhooks-tab-triggers')).toBeTruthy())
    fireEvent.click(screen.getByTestId('webhooks-tab-triggers'))
    await waitFor(() => expect(screen.getByTestId('webhook-triggers-panel')).toBeTruthy())
  })

  test('new rule is a gated four-step flow and protects an unsaved draft on close', async () => {
    await renderWebhooks('?tab=triggers')
    await screen.findByTestId('webhook-trigger-new')
    await waitFor(() =>
      expect((screen.getByTestId('webhook-trigger-new') as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByTestId('webhook-trigger-new'))

    expect(await screen.findByTestId('webhook-trigger-stepper')).toBeTruthy()
    expect(screen.getByTestId('stepper-step-scope')).toBeTruthy()
    expect(screen.getByTestId('stepper-step-events')).toBeTruthy()
    expect(screen.getByTestId('stepper-step-target')).toBeTruthy()
    expect(screen.getByTestId('stepper-step-review')).toBeTruthy()
    expect(screen.getByTestId('webhook-trigger-step-scope')).toBeTruthy()
    expect(screen.queryByTestId('webhook-trigger-step-events')).toBeNull()

    const next = screen.getByTestId('stepper-next') as HTMLButtonElement
    expect(next.disabled).toBe(true)
    fireEvent.change(screen.getByTestId('wt-name'), { target: { value: 'Repair failures' } })
    fireEvent.change(screen.getByTestId('wt-scope-prefix'), { target: { value: 'platform/' } })
    await waitFor(() => expect(next.disabled).toBe(false))
    fireEvent.click(next)
    expect(await screen.findByTestId('webhook-trigger-step-events')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(await screen.findByRole('heading', { name: 'Discard unsaved changes?' })).toBeTruthy()
    expect(screen.getByTestId('webhook-trigger-dialog')).toBeTruthy()
  })

  test('asking for the account again keeps an open rule draft', async () => {
    const client = await renderWebhooks('?tab=triggers')
    await waitFor(() =>
      expect((screen.getByTestId('webhook-trigger-new') as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByTestId('webhook-trigger-new'))
    await screen.findByTestId('webhook-trigger-dialog')
    const name = () => screen.getByTestId('wt-name') as HTMLInputElement
    fireEvent.change(name(), { target: { value: 'Repair' } })

    const asked = await askAccountAgain(client)
    fireEvent.change(name(), { target: { value: 'Repair failures' } })
    expect(name().value).toBe('Repair failures')
    await asked.answer(meResponse())
    expect(name().value).toBe('Repair failures')
  })

  test('permission revocation clears a draft and an invoked connected stale toggle sends zero write', async () => {
    triggers = [
      {
        id: 'tr1',
        name: 'rule',
        endpointId: 'ep1',
        ownerUserId: 'u1',
        enabled: true,
        repoScope: { kind: 'all' },
        eventTypes: ['push'],
        branchFilter: null,
        commandPrefix: null,
        ignoreUsernames: [],
        launchKind: 'workflow',
        launchRefId: 'wf1',
        launchPayload: { inputs: {} },
        migrationError: null,
        maxConsecutiveFires: 3,
        autoRegisterRepos: true,
        lastFiredAt: null,
        lastStatus: null,
        lastError: null,
        lastTaskId: null,
        consecutiveFailures: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    const client = await renderWebhooks('?tab=triggers')
    const newTrigger = (await screen.findByTestId('webhook-trigger-new')) as HTMLButtonElement
    await waitFor(() => expect(newTrigger.disabled).toBe(false))
    fireEvent.click(newTrigger)
    expect(await screen.findByTestId('webhook-trigger-dialog')).toBeTruthy()

    act(() => {
      permissions = []
      client.setQueryData(meQueryOptions('tok').queryKey, meResponse())
    })
    await waitFor(() => expect(screen.queryByTestId('webhook-trigger-dialog')).toBeNull())
    expect(screen.queryByTestId('webhook-trigger-new')).toBeNull()

    act(() => {
      permissions = [...WEBHOOK_WRITE_PERMISSIONS]
      client.setQueryData(meQueryOptions('tok').queryKey, meResponse())
    })
    // Asked for again, and still allowed: the switch waits for the answer and then writes.
    const asked = await askAccountAgain(client)
    fireEvent.click(await screen.findByTestId('webhook-trigger-enable-tr1'))
    await act(async () => new Promise((later) => setTimeout(later, 20)))
    expect(triggerWriteCount).toBe(0)
    await asked.answer(meResponse())
    await waitFor(() => expect(triggerWriteCount).toBe(1))
    triggerWriteCount = 0

    const staleToggle = (await screen.findByTestId('webhook-trigger-enable-tr1')) as HTMLElement
    let invocations = 0
    staleToggle.addEventListener('click', () => {
      invocations += 1
    })
    act(() => {
      permissions = []
      client.setQueryData(meQueryOptions('tok').queryKey, meResponse())
      fireEvent.click(staleToggle)
    })
    expect(invocations).toBe(1)
    expect(triggerWriteCount).toBe(0)
    await waitFor(() => expect(screen.queryByTestId('webhook-trigger-enable-tr1')).toBeNull())
  })
})

describe('RFC-260 · /webhooks page (read-only actor)', () => {
  // RFC-260 显式改判为「读面开放、写面按具体权限」；同一个 user 预设主体在
  // 撤掉显式写权限后仍看到只读视图，证明角色不是授权轴。
  test('an actor without write permissions sees zero configuration actions', async () => {
    permissions = []
    await renderWebhooks()
    await waitFor(() => expect(screen.getByTestId('webhooks-tab')).toBeTruthy())
    expect(screen.queryByTestId('webhooks-forbidden')).toBeNull()
    expect(screen.getByTestId('webhook-endpoints')).toBeTruthy()
    // 端点 tab：无新建入口
    expect(screen.queryByTestId('webhook-endpoint-add')).toBeNull()
  })
})
