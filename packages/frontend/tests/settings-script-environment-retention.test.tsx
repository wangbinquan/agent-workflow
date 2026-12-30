// RFC-746 C2 — the box "Script environment retention (days)" (Settings → GC → retention).
//
// The number was in every configuration and nothing read it; now it decides when the packages of script nodes are deleted.
//
// What these cases catch: a number that looks saved and is not (the key missing from what the tab may write); 0, which means
// "never delete", refused or taken for "not set"; the box shown on a hosted page, where such environments do not exist; and
// a hosted page that can no longer save this tab because of a number it does not show.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_CONFIG, type Config } from '@agent-workflow/shared'
import { GcTab } from '../src/routes/settings'
import i18n from '../src/i18n'
import { clearToken, setBaseUrl, setToken } from '../src/stores/auth'
import { DEPLOYMENT_META_NAME, resetDeploymentModeForTest } from '../src/stores/deployment'

function deployedAs(mode: 'standalone' | 'crewstation') {
  document.head.querySelector(`meta[name="${DEPLOYMENT_META_NAME}"]`)?.remove()
  if (mode === 'crewstation') {
    const meta = document.createElement('meta')
    meta.setAttribute('name', DEPLOYMENT_META_NAME)
    meta.setAttribute('content', mode)
    document.head.appendChild(meta)
  }
  resetDeploymentModeForTest()
}

async function open(overrides: Partial<Config> = {}) {
  const config: Config = { ...DEFAULT_CONFIG, ...overrides }
  const saved: Array<Record<string, unknown>> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.includes('/api/config') && init?.method === 'PUT') {
      const patch = JSON.parse(String(init.body)) as Record<string, unknown>
      saved.push(patch)
      return Response.json({ ...config, ...patch })
    }
    return Response.json({})
  })
  const root = createRootRoute({ component: Outlet })
  const index = createRoute({
    getParentRoute: () => root,
    path: '/',
    component: () => <GcTab config={config} />,
  })
  const router = createRouter({
    routeTree: root.addChildren([index]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
  // A neighbour in the same card: the tab is there, whatever it shows of ours.
  await screen.findByRole('spinbutton', { name: /Event stream retention \(days\)/ })
  return saved
}

const NAME = /Script environment retention \(days\)/
const box = () => screen.getByRole<HTMLInputElement>('spinbutton', { name: NAME })
const neighbour = () =>
  screen.getByRole<HTMLInputElement>('spinbutton', { name: /Event stream retention \(days\)/ })
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Save$/ })

function type(into: HTMLInputElement, value: string) {
  act(() => {
    fireEvent.change(into, { target: { value } })
  })
}

async function save() {
  await waitFor(() => expect(saveButton().disabled).toBe(false))
  act(() => {
    fireEvent.click(saveButton())
  })
}

beforeEach(async () => {
  deployedAs('standalone')
  setBaseUrl(`http://settings-script-environments-${crypto.randomUUID()}.test`)
  setToken('tok')
  await i18n.changeLanguage('en-US')
})
afterEach(() => {
  cleanup()
  // First: on a hosted page, dropping the token reloads the page.
  deployedAs('standalone')
  clearToken()
  vi.restoreAllMocks()
})

describe('the box "Script environment retention (days)"', () => {
  test('shows the number in use, and saves a new one and nothing else', async () => {
    const saved = await open()
    expect(box().value).toBe('30')
    type(box(), '45')
    await save()
    await waitFor(() => expect(saved).toEqual([{ scriptEnvTtlDays: 45 }]))
  })

  test('0, never delete, is a number like any other: it is shown, it is saved, and it stays a 0', async () => {
    const saved = await open()
    type(box(), '0')
    await save()
    await waitFor(() => expect(saved).toEqual([{ scriptEnvTtlDays: 0 }]))
    await waitFor(() => expect(box().value).toBe('0'))
    expect(box().getAttribute('aria-invalid')).toBeNull()
  })

  test('a configuration that says 10000 is shown as it is, and marked: only up to 3650 can be saved', async () => {
    const saved = await open({ scriptEnvTtlDays: 10_000 })
    expect(box().value).toBe('10000')
    expect(box().getAttribute('aria-invalid')).toBe('true')
    type(box(), '3651')
    expect(saveButton().disabled).toBe(true)
    type(box(), '3650')
    await save()
    await waitFor(() => expect(saved).toEqual([{ scriptEnvTtlDays: 3650 }]))
  })

  test('is not on a hosted page, and a number that page does not show does not keep the tab from being saved', async () => {
    deployedAs('crewstation')
    const saved = await open({ scriptEnvTtlDays: 10_000 })
    expect(screen.queryByRole('spinbutton', { name: NAME })).toBeNull()
    type(neighbour(), '7')
    await save()
    await waitFor(() => expect(saved).toEqual([{ eventStreamRetentionDays: 7 }]))
  })

  test('says in both languages what is deleted, what it costs, and what 0 means', async () => {
    expect(i18n.t('settingsForm.scriptEnvTtlDays')).toBe('Script environment retention (days)')
    expect(i18n.t('settingsForm.scriptEnvTtlDaysHint')).toBe(
      'Package environments of script nodes that no run has used for this long are deleted. The next run installs them again and needs the package source for that. 0 = never delete.',
    )
    await i18n.changeLanguage('zh-CN')
    expect(i18n.t('settingsForm.scriptEnvTtlDays')).toBe('脚本依赖环境保留（天）')
    expect(i18n.t('settingsForm.scriptEnvTtlDaysHint')).toBe(
      '脚本节点装好的依赖环境，超过这么多天没有运行用到就删除；下次用到会重新安装，需要连得上包源。0 = 不删除。',
    )
  })
})
