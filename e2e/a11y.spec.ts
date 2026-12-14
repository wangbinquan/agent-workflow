// RFC-054 W2-6 / RFC-634 — accessibility (axe-core) sweep of the key pages.
//
// LOCKS: every page on the critical user journey passes axe-core's `wcag2a`
// + `wcag2aa` rule sets with ZERO `critical` or `serious` violations.
//
// RFC-634: clean light-theme routes run concurrently across 3 browser tabs against the shared
// daemon (preserving literal `page.goto(\`${daemon.baseUrl}/...\`)` callsites scanned by
// `rfc319-ui-sweep-coverage.test.ts`), while seeded/mutating routes and the dark-theme test run
// sequentially at the tail so first-run onboarding and theme isolation remain deterministic.

import { test, expect, type Page } from '@playwright/test'

import { startDaemon, type DaemonHandle } from './harness'
import {
  expectNoCriticalOrSeriousAxeViolations,
  postJson as postJsonToDaemon,
  primeAuth,
  seedTerminalTask as seedTerminalTaskOnDaemon,
  setDaemonTheme as setThemeOnDaemon,
} from './helpers/a11yObservability'
import { routePopulatedInbox } from './inbox-fixtures'

let daemon: DaemonHandle
let prefetchedTerminalTaskId: Promise<string> | undefined

function postJson(path: string, body: unknown): Promise<unknown> {
  return postJsonToDaemon(daemon, path, body)
}

function seedTerminalTask(label = 'detail'): Promise<string> {
  return seedTerminalTaskOnDaemon(daemon, label)
}

function ensureTerminalTaskId(): Promise<string> {
  return (prefetchedTerminalTaskId ??= seedTerminalTask('detail').catch((error) => {
    prefetchedTerminalTaskId = undefined
    throw error
  }))
}

function setDaemonTheme(theme: 'light' | 'dark'): Promise<void> {
  return setThemeOnDaemon(daemon, theme)
}

test.beforeAll(async () => {
  daemon = await startDaemon()
})

test.afterAll(async () => {
  await prefetchedTerminalTaskId?.catch(() => undefined)
  if (daemon !== undefined) await daemon.stop()
})

test.describe('RFC-054 W2-6 — accessibility (axe-core) on key pages', () => {
  test('clean light routes pass a11y across 3 concurrent tabs', async ({ browser }) => {
    // RFC-691 T2b / H7: Share ONE authenticated BrowserContext (HTTP + V8 bytecode cache)
    // across the 8 read-only authenticated routes (3 reusable Page workers), while keeping
    // `/auth` (unauthenticated) and `/onboarding` (clicks guide-start-first-task which writes
    // `aw-tour` / `aw-tour-seen` to localStorage) in dedicated isolated BrowserContexts so
    // SpotlightTour overlays can never pollute sibling pages.
    // All literal `page.goto(\`${daemon.baseUrl}/...\`)` callsites are preserved verbatim for
    // `rfc319-ui-sweep-coverage.test.ts`.
    const runAuthPageScan = async () => {
      const context = await browser.newContext()
      const page = await context.newPage()
      try {
        // Visit /auth WITHOUT priming auth — the gate page itself must pass a11y.
        await page.goto(`${daemon.baseUrl}/auth`)
        await expect(page.getByRole('heading', { name: /sign in|connect/i }).first()).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/auth')
      } finally {
        await context.close()
      }
    }

    const runOnboardingTourScan = async () => {
      const context = await browser.newContext()
      const page = await context.newPage()
      try {
        await primeAuth(page, daemon)
        await page.goto(`${daemon.baseUrl}/onboarding`)
        await expect(page.getByTestId('guide-page')).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/onboarding (launcher)')
        await page.getByTestId('guide-start-first-task').click()
        await expect(page.getByTestId('spotlight-tour-bubble')).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/onboarding (guided tour)')
      } finally {
        await context.close()
      }
    }

    const readOnlyAuthedScans: Array<(page: Page) => Promise<void>> = [
      // Clean daemon `/` renders first-run Onboarding first; as soon as this scan finishes,
      // kick off `seedTerminalTask()` concurrently in the background while the remaining
      // read-only Axe tabs continue scanning (RFC-704 T2d).
      async (page) => {
        await page.goto(`${daemon.baseUrl}/`)
        await expect(page.getByTestId('onboarding-hero')).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/ (onboarding)')
        void ensureTerminalTaskId().catch(() => undefined)
      },
      async (page) => {
        await page.goto(`${daemon.baseUrl}/agents`)
        await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/agents')
      },
      async (page) => {
        await page.goto(`${daemon.baseUrl}/agents/new`)
        await expect(page.getByRole('tab', { name: 'Basics', exact: true })).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/agents/new')
        await page.getByRole('tab', { name: 'Advanced', exact: true }).click()
        await expectNoCriticalOrSeriousAxeViolations(page, '/agents/new (Advanced tab)')
        await page.getByRole('tab', { name: 'Capabilities & collaboration', exact: true }).click()
        await expectNoCriticalOrSeriousAxeViolations(
          page,
          '/agents/new (Capabilities & collaboration tab)',
        )
        const skills = page.getByRole('combobox', { name: 'Skills' })
        await skills.click()
        await skills.fill('demo-skill')
        await skills.press('Enter')
        await skills.click()
        await expect(page.getByRole('listbox')).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/agents/new (Resources picker open)')
      },
      async (page) => {
        await page.goto(`${daemon.baseUrl}/workflows`)
        await expect(page.getByRole('heading', { name: 'Workflows', exact: true })).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/workflows')
      },
      async (page) => {
        await page.goto(`${daemon.baseUrl}/repos`)
        await expect(page.getByRole('heading', { name: /repos/i }).first()).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/repos')
      },
      async (page) => {
        await page.goto(`${daemon.baseUrl}/memory`)
        await expect(page.getByRole('heading', { name: /memor/i }).first()).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/memory')
      },
      async (page) => {
        await page.goto(`${daemon.baseUrl}/settings`)
        await expect(page.getByRole('heading', { name: /settings/i }).first()).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/settings')
      },
      async (page) => {
        await page.goto(`${daemon.baseUrl}/skills/new`)
        await expect(page.getByRole('tab', { name: 'Manual creation', exact: true })).toBeVisible()
        await expectNoCriticalOrSeriousAxeViolations(page, '/skills/new (manual)')
        await page.getByRole('tab', { name: 'Import ZIP', exact: true }).click()
        await expectNoCriticalOrSeriousAxeViolations(page, '/skills/new (ZIP)')
      },
    ]

    const sharedContext = await browser.newContext()
    try {
      await sharedContext.addInitScript(
        ({ baseUrl, token }) => {
          try {
            window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
            window.localStorage.setItem('agent-workflow.token', token)
            window.localStorage.setItem('aw-language', 'en-US')
          } catch {
            /* ignore */
          }
        },
        { baseUrl: daemon.baseUrl, token: daemon.token },
      )
      let nextIndex = 0
      const runSharedWorker = async () => {
        const page = await sharedContext.newPage()
        try {
          while (true) {
            const index = nextIndex++
            if (index >= readOnlyAuthedScans.length) return
            await readOnlyAuthedScans[index]!(page)
          }
        } finally {
          await page.close()
        }
      }
      await Promise.all([
        runAuthPageScan(),
        runOnboardingTourScan(),
        runSharedWorker(),
        runSharedWorker(),
        runSharedWorker(),
      ])
    } finally {
      await sharedContext.close()
    }
  })

  test('/agents inbox dialog open passes a11y', async ({ page }) => {
    // Render both populated kind chips and a partial-error banner so the scan
    // covers the contrast/name risks hidden by a clean empty daemon.
    await routePopulatedInbox(page, { rows: 6, workgroupError: true })
    await primeAuth(page, daemon)
    await page.goto(`${daemon.baseUrl}/agents`)
    await page.getByTestId('inbox-footer-button').click()

    const dialog = page.getByRole('dialog', { name: 'Inbox' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('aria-modal', 'true')
    await expect(page.getByTestId('inbox-row-clarify-visual-clarify-0')).toBeVisible()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await expectNoCriticalOrSeriousAxeViolations(page, '/agents (inbox dialog open)')
  })

  test('/mcps detail tabs pass a11y', async ({ page }) => {
    const mcp = (await postJson('/api/mcps', {
      name: 'a11y-mcp',
      description: 'RFC-201 MCP accessibility fixture',
      type: 'local',
      config: { command: ['bun', '--version'] },
      enabled: true,
    })) as { id: string }
    await primeAuth(page, daemon)
    await page.goto(`${daemon.baseUrl}/mcps/${mcp.id}`)
    await expect(page.getByRole('heading', { name: 'a11y-mcp', exact: true })).toBeVisible()
    await expectNoCriticalOrSeriousAxeViolations(page, '/mcps/a11y-mcp')
  })

  // RFC-190: the capability-portal homepage (pipeline hero SVG + tiles +
  // task feed) only renders non-first-run — seed one agent + workflow so
  // the axe gate actually covers it. Runs AFTER the clean light onboarding
  // sweep above so onboarding still sees the clean daemon.
  test('/ (homepage / dashboard, seeded) passes a11y', async ({ page }) => {
    const headers = {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    }
    await fetch(`${daemon.baseUrl}/api/agents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'a11y-stub-agent',
        description: 'e2e seed',
        outputs: ['answer'],
        readonly: true,
        bodyMd: '',
      }),
    })
    await fetch(`${daemon.baseUrl}/api/workflows`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'a11y-stub-workflow',
        description: 'e2e seed',
        definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
      }),
    })
    await primeAuth(page, daemon)
    await page.goto(`${daemon.baseUrl}/`)
    await expect(page.locator('[data-testid="homepage"]')).toBeVisible()
    await expectNoCriticalOrSeriousAxeViolations(page, '/ (seeded homepage)')
  })

  test('/tasks/:id grouped page sections pass a11y', async ({ page }) => {
    const taskId = await ensureTerminalTaskId()
    await primeAuth(page, daemon)
    await page.goto(`${daemon.baseUrl}/tasks/${taskId}`)
    await expect(page.getByRole('heading', { name: /^A11y task detail/ })).toBeVisible()
    await expectNoCriticalOrSeriousAxeViolations(page, '/tasks/:id')
  })

  // Dark-theme toggle mutates daemon config; keep it last so no light-theme scan observes dark.
  test('/settings mobile dark table and OIDC form dialog pass a11y', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: 'light' })
    await setDaemonTheme('dark')
    await page.route(/\/api\/oidc\/providers(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue()
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'a11y-provider',
            slug: 'a11y-provider',
            displayName: 'Accessibility identity provider',
            issuerUrl: 'https://identity.example.test',
            clientId: 'a11y-client',
            scopes: 'openid profile email',
            provisioning: 'invite',
            allowedEmailDomains: [],
            iconUrl: null,
            enabled: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ]),
      })
    })
    await primeAuth(page, daemon)
    await page.goto(`${daemon.baseUrl}/settings?tab=authentication`)
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(page.locator('.table-viewport__scroller')).toBeVisible()
    await expectNoCriticalOrSeriousAxeViolations(page, '/settings auth table (390 dark)')

    await page.getByTestId('oidc-add-provider').click()
    const providerDialog = page.getByRole('dialog', { name: 'Add OIDC provider' })
    await expect(providerDialog).toBeVisible()
    await expect(providerDialog.locator('fieldset.settings-card')).toHaveCount(4)
    for (const name of ['Provider', 'Manual endpoints (optional)', 'Credentials', 'Behavior']) {
      await expect(providerDialog.getByRole('group', { name, exact: true })).toBeVisible()
    }
    await expectNoCriticalOrSeriousAxeViolations(page, '/settings OIDC dialog (390 dark)')
  })
})
