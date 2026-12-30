// RFC-198 PR4 / RFC-201 — rendered /settings URL-section and config-query
// continuity regressions.
//
// These tests mount the production SettingsPage under its real route id. They
// lock browser-history semantics (user tab changes push; canonicalization
// replaces), adjacent-search preservation, the legacy #runtime one-shot, and
// shared initial/stale config states. Source-only tests cannot catch a URL and
// visible panel drifting apart after Back/Forward.
//
// RFC-746: the last block reads the rendered Limits section. It catches a box or a sentence that promises a limit nobody
// enforces, as three boxes there did.
//
// RFC-747: every tab also reads which background jobs keep failing. None does unless a test says so, and the tests that look
// at what the page asked the daemon for look past that read.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { DEFAULT_CONFIG, type Config, type MaintenanceStatus } from '@agent-workflow/shared'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import { RUNTIMES_QUERY_KEY } from '../src/components/RuntimeList'
import { getConfigQueryKey } from '../src/lib/config-resource'
import { Route as SettingsRoute, validateSettingsSearch } from '../src/routes/settings'
import { setBaseUrl, setToken } from '../src/stores/auth'

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const MAINTENANCE_STATUS_PATH = '/api/maintenance/status'
const NOTHING_FAILING: MaintenanceStatus = {
  version: 1,
  worker: { state: 'ready', lastHeartbeatAt: 1, error: null },
  schedule: { kind: 'hourly' },
  nextRunAt: null,
  active: null,
  last: null,
  backlog: [],
  failingJobs: [],
}

/** Answers the page's requests, and hands out the paths it asked for besides the failing background jobs. */
function installFetch(
  handler: (path: string) => Response | Promise<Response> | undefined,
  maintenance: MaintenanceStatus = NOTHING_FAILING,
): () => string[] {
  const requested: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (request: RequestInfo | URL) => {
    const path = new URL(request.toString()).pathname
    if (path === MAINTENANCE_STATUS_PATH) return json(maintenance)
    requested.push(path)
    const response = handler(path)
    if (response !== undefined) return response
    throw new Error(`unexpected fetch in settings route harness: ${path}`)
  })
  return () => requested
}

function renderSettingsRoute(
  initialEntries: string[],
  options: {
    config?: Config
    staleTime?: number
  } = {},
) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: options.staleTime ?? Number.POSITIVE_INFINITY },
    },
  })
  if (options.config !== undefined) qc.setQueryData(getConfigQueryKey(), options.config)
  qc.setQueryData(RUNTIMES_QUERY_KEY, [])

  // SettingsPage calls hooks on its production Route object. A cloned route
  // with the same /settings id supplies that match while avoiding AppShell and
  // auth concerns in this focused harness.
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    validateSearch: validateSettingsSearch,
    component: SettingsRoute.options.component,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([settingsRoute]),
    history: createMemoryHistory({ initialEntries }),
  })
  const view = render(
    <QueryClientProvider client={qc}>
      {/* The test route tree intentionally differs from the generated app tree. */}
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
  return { qc, router, view }
}

class DesktopResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}

  observe = (target: Element) => {
    this.callback(
      [
        {
          target,
          contentRect: { width: 1024 },
          contentBoxSize: [{ inlineSize: 1024 }],
        } as unknown as ResizeObserverEntry,
      ],
      this as unknown as ResizeObserver,
    )
  }

  disconnect = () => {}
  unobserve = () => {}
}

function sectionDestination(tab: string): HTMLAnchorElement {
  const link = Array.from(
    document.querySelectorAll<HTMLAnchorElement>('.page-section-nav__leaf'),
  ).find((candidate) => new URL(candidate.href).searchParams.get('tab') === tab)
  if (link === undefined) throw new Error(`missing Settings destination for ${tab}`)
  return link
}

function activePanel(tab: string): HTMLElement {
  const panel = document.querySelector<HTMLElement>(`.settings-section-panel--${tab}`)
  if (panel === null) throw new Error(`missing active Settings panel for ${tab}`)
  return panel
}

function expectActivePanel(tab: string): void {
  expect(sectionDestination(tab).getAttribute('aria-current')).toBe('page')
  expect(activePanel(tab).getAttribute('aria-labelledby')).toBe(`settings-section-title-${tab}`)
  expect(document.querySelectorAll('.settings-section-panel')).toHaveLength(1)
}

/** By its label: which box comes first has changed (RFC-746 took two out in front of this one). */
function nodeTimeout(): HTMLInputElement {
  return within(activePanel('limits')).getByRole<HTMLInputElement>('spinbutton', {
    name: /单节点超时|Per-node timeout/,
  })
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', DesktopResizeObserver)
  setBaseUrl('http://daemon.test')
  setToken('tok')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('/settings rendered URL-backed tabs', () => {
  test('a directly typed value above the shared max is inline-invalid and cannot be saved', async () => {
    const requested = installFetch(() => undefined)
    renderSettingsRoute(['/settings?tab=limits'], { config: DEFAULT_CONFIG })

    await waitFor(() => expectActivePanel('limits'))
    const panel = within(activePanel('limits'))
    const timeout = nodeTimeout()
    fireEvent.change(timeout, { target: { value: '2147483648' } })

    await waitFor(() => {
      expect(timeout.getAttribute('aria-invalid')).toBe('true')
      expect(panel.getByRole('alert').textContent).toContain('2147483647')
      expect((panel.getByRole('button', { name: /保存|Save/ }) as HTMLButtonElement).disabled).toBe(
        true,
      )
    })
    expect(requested()).toEqual([])
  })

  test('a Config draft survives active-panel unmount and browser tab history', async () => {
    installFetch(() => undefined)
    const { router } = renderSettingsRoute(['/settings?tab=limits&focus=keep'], {
      config: DEFAULT_CONFIG,
    })

    await waitFor(() => expectActivePanel('limits'))
    const timeout = nodeTimeout()
    fireEvent.change(timeout, { target: { value: '424242' } })
    expect(timeout.value).toBe('424242')
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /Limits.*(unsaved|未保存)/i })).toBeTruthy()
    })

    fireEvent.click(sectionDestination('network'))
    await waitFor(() => {
      expectActivePanel('network')
      expect(screen.getByRole('link', { name: /Limits.*(unsaved|未保存)/i })).toBeTruthy()
    })
    fireEvent.click(sectionDestination('limits'))
    await waitFor(() => {
      expectActivePanel('limits')
      expect(nodeTimeout().value).toBe('424242')
    })

    router.history.back()
    await waitFor(() => expectActivePanel('network'))
    router.history.forward()
    await waitFor(() => {
      expectActivePanel('limits')
      expect(nodeTimeout().value).toBe('424242')
      expect(router.state.location.search).toEqual({ tab: 'limits', focus: 'keep' })
    })
  })

  test('tab clicks push and Back/Forward preserve adjacent search parameters', async () => {
    installFetch(() => undefined)
    const { router } = renderSettingsRoute(['/settings?tab=limits&focus=runtime-card&trace=2'], {
      config: DEFAULT_CONFIG,
    })

    await waitFor(() => expectActivePanel('limits'))
    fireEvent.click(sectionDestination('appearance'))
    await waitFor(() => {
      expect(router.state.location.search).toEqual({
        focus: 'runtime-card',
        trace: 2,
        tab: 'appearance',
      })
      expectActivePanel('appearance')
    })

    router.history.back()
    await waitFor(() => {
      expect(router.state.location.search).toEqual({
        focus: 'runtime-card',
        trace: 2,
        tab: 'limits',
      })
      expectActivePanel('limits')
    })

    router.history.forward()
    await waitFor(() => {
      expect(router.state.location.search.tab).toBe('appearance')
      expectActivePanel('appearance')
    })
  })

  test('an invalid tab canonicalizes with replace and keeps the previous history entry', async () => {
    installFetch(() => undefined)
    const { router } = renderSettingsRoute(
      ['/before', '/settings?tab=not-a-tab&focus=keep&trace=3'],
      { config: DEFAULT_CONFIG },
    )

    await waitFor(() => {
      expect(router.state.location.search).toEqual({ focus: 'keep', trace: 3, tab: 'runtime' })
      expectActivePanel('runtime')
    })

    router.history.back()
    await waitFor(() => expect(router.state.location.pathname).toBe('/before'))
  })

  test('#runtime is consumed once and its flash does not replay after tab history', async () => {
    installFetch(() => undefined)
    const { router } = renderSettingsRoute(['/settings?focus=keep#runtime'], {
      config: DEFAULT_CONFIG,
    })

    await waitFor(() => {
      expect(router.state.location.search).toEqual({ focus: 'keep', tab: 'runtime' })
      expect(router.state.location.hash).toBe('')
      expect(document.querySelector('.runtime-status-anchor')?.getAttribute('data-flash')).toBe('1')
    })

    fireEvent.click(sectionDestination('appearance'))
    await waitFor(() => expectActivePanel('appearance'))
    router.history.back()
    await waitFor(() => {
      expectActivePanel('runtime')
      expect(router.state.location.hash).toBe('')
      expect(document.querySelector('.runtime-status-anchor')?.getAttribute('data-flash')).toBe('0')
    })
  })
})

describe('/settings rendered config-query states', () => {
  test('initial loading becomes a retryable error, then retry restores the requested panel', async () => {
    const first = deferred<Response>()
    let attempts = 0
    const requested = installFetch((path) => {
      if (path !== '/api/config') return undefined
      attempts += 1
      return attempts === 1 ? first.promise : json(DEFAULT_CONFIG)
    })
    const { router } = renderSettingsRoute(['/settings?tab=appearance&focus=keep'])

    await screen.findByTestId('loading-state')
    expectActivePanel('appearance')

    await act(async () => {
      first.resolve(json({ code: 'config-down', message: 'config unavailable' }, 503))
      await first.promise
    })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('config unavailable')

    fireEvent.click(screen.getByRole('button', { name: /重试|Retry/ }))
    await waitFor(() => {
      expect(requested()).toEqual(['/api/config', '/api/config'])
      expect(screen.queryByRole('alert')).toBeNull()
      expect(router.state.location.search).toEqual({ tab: 'appearance', focus: 'keep' })
      expectActivePanel('appearance')
    })
  })

  test('a failed stale refetch keeps the cached panel visible beside the error', async () => {
    const requested = installFetch((path) =>
      path === '/api/config'
        ? json({ code: 'stale-config', message: 'refresh failed' }, 503)
        : undefined,
    )
    const { qc } = renderSettingsRoute(['/settings?tab=appearance'], {
      config: DEFAULT_CONFIG,
      staleTime: 0,
    })

    await waitFor(() => {
      expect(requested()).toContain('/api/config')
      expect(screen.getByRole('alert').textContent).toContain('refresh failed')
      expectActivePanel('appearance')
      expect(document.querySelector('.settings-section-panel--appearance .form-grid')).toBeTruthy()
    })
    expect(qc.getQueryData(getConfigQueryKey())).toEqual(DEFAULT_CONFIG)
  })
})

describe('/settings Limits section', () => {
  test('its cards promise what their boxes do: limits for one node and a log level, none for a whole task or for the texts it leaves', async () => {
    const language = i18n.language
    installFetch(() => undefined)
    try {
      for (const { spoken, about, node, log } of [
        {
          spoken: 'en-US',
          about:
            'Set node timeout, concurrency, and retry guardrails shared by workflows and digital employees.',
          node: {
            title: 'Node time & retries',
            hint: 'How long one node may run, and how often a failed one is tried again.',
            boxes: [
              'Per-node timeout (ms) *',
              'Default node retries *',
              'Session restart budget *',
            ],
          },
          log: {
            title: 'Logging',
            hint: "How detailed the daemon's own log is.",
            boxes: ['Log level'],
          },
        },
        {
          spoken: 'zh-CN',
          about: '统一设置工作流与数字员工的节点超时、并发和重试边界。',
          node: {
            title: '节点时长与重试',
            hint: '每个节点最多运行多久、失败后最多再试几次。',
            boxes: ['单节点超时 (ms) *', '默认节点重试次数 *', '会话重启预算 *'],
          },
          log: { title: '日志', hint: 'daemon 自己的日志写多细。', boxes: ['日志级别'] },
        },
      ]) {
        await i18n.changeLanguage(spoken)
        renderSettingsRoute(['/settings?tab=limits'], { config: DEFAULT_CONFIG })
        await waitFor(() => expectActivePanel('limits'))
        expect(screen.getAllByText(about).length).toBeGreaterThan(0)
        for (const { title, hint, boxes } of [node, log]) {
          const card = within(activePanel('limits')).getByRole('region', { name: title })
          expect(card.querySelector('.settings-hint')?.textContent).toBe(hint)
          expect(
            Array.from(card.querySelectorAll('.form-field__label'), (label) => label.textContent),
          ).toEqual(boxes)
        }
        cleanup()
      }
    } finally {
      await i18n.changeLanguage(language)
    }
  })
})

// The scheduled tasks stand still because nobody can read the configuration: that is when the list is needed.
test('RFC-747: the jobs that keep failing stand above the sections, also while the configuration cannot be read', async () => {
  let readable = false
  installFetch(
    (path) => {
      if (path !== '/api/config') return undefined
      return readable
        ? json(DEFAULT_CONFIG)
        : json({ code: 'internal', message: 'the file cannot be read' }, 500)
    },
    {
      ...NOTHING_FAILING,
      failingJobs: [
        {
          job: 'scheduled-tasks',
          failures: 3,
          firstFailedAt: 0,
          lastFailedAt: 60_000,
          reason: { code: 'job-failed', message: 'the file cannot be read' },
        },
      ],
    },
  )
  const { router } = renderSettingsRoute(['/settings?tab=appearance'])
  expect((await screen.findByRole('alert')).textContent).toContain('the file cannot be read')
  const card = await screen.findByTestId('failing-jobs-card')
  const follows = (element: Element) =>
    (card.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
  expect(follows(sectionDestination('appearance'))).toBe(true)

  readable = true
  fireEvent.click(screen.getByRole('button', { name: /重试|Retry/ }))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  await act(() => router.navigate({ to: '/settings', search: { tab: 'limits' } }))
  await waitFor(() => expectActivePanel('limits'))
  expect(screen.getByTestId('failing-jobs-card')).toBe(card)
})
