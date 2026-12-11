// RFC-632 Track A3: shared accessibility (axe-core) helpers for e2e/a11y.spec.ts,
// e2e/a11y-observability-light.spec.ts, and e2e/a11y-observability-dark.spec.ts.
import { expect, type BrowserContext, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

import { observationEn } from '../../packages/frontend/src/i18n/observation'
import type { DaemonHandle } from '../harness'

export async function postJson(
  daemon: DaemonHandle,
  path: string,
  body: unknown,
): Promise<unknown> {
  const response = await fetch(`${daemon.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  expect(response.ok, `failed to seed ${path} (${response.status})`).toBe(true)
  return response.json()
}

export async function seedTerminalTask(daemon: DaemonHandle, label = 'detail'): Promise<string> {
  const agentName = `a11y-task-${label}-agent`
  const agent = (await postJson(daemon, '/api/agents', {
    name: agentName,
    description: 'RFC-201 task detail accessibility fixture',
    outputs: ['answer'],
    readonly: true,
    bodyMd: '',
  })) as { id: string }
  const workflow = (await postJson(daemon, '/api/workflows', {
    name: `a11y-task-${label}-workflow`,
    description: 'RFC-201 task detail accessibility fixture',
    definition: {
      $schema_version: 1,
      inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
        {
          id: 'agent_1',
          kind: 'agent-single',
          agentId: agent.id,
          agentName,
          promptTemplate: 'Explain {{topic}} briefly.',
          position: { x: 320, y: 0 },
        },
        {
          id: 'out_1',
          kind: 'output',
          ports: [{ name: 'answer', bind: { nodeId: 'agent_1', portName: 'answer' } }],
          position: { x: 640, y: 0 },
        },
      ],
      edges: [
        {
          id: 'e_in_agent',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'agent_1', portName: 'topic' },
        },
        {
          id: 'e_agent_out',
          source: { nodeId: 'agent_1', portName: 'answer' },
          target: { nodeId: 'out_1', portName: 'answer' },
        },
      ],
    },
  })) as { id: string }
  const task = (await postJson(daemon, '/api/tasks', {
    workflowId: workflow.id,
    name: `A11y task ${label}`,
    scratch: true,
    inputs: { topic: 'accessible page sections' },
  })) as { id: string }

  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const response = await fetch(`${daemon.baseUrl}/api/tasks/${task.id}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    })
    if (response.ok) {
      const current = (await response.json()) as { status: string }
      if (current.status === 'done') return task.id
      if (['failed', 'canceled', 'interrupted'].includes(current.status)) {
        throw new Error(`a11y task fixture reached ${current.status}`)
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('a11y task fixture did not finish in 30s')
}

export async function primeAuth(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.addInitScript(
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
}

export async function setDaemonTheme(daemon: DaemonHandle, theme: 'light' | 'dark'): Promise<void> {
  const response = await fetch(`${daemon.baseUrl}/api/config`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ theme }),
  })
  expect(response.ok).toBe(true)
}

const KNOWN_VIOLATIONS = new Set<string>()

export async function expectNoCriticalOrSeriousAxeViolations(
  page: Page,
  pageLabel: string,
): Promise<{ moderate: number; minor: number; seenKeys: Set<string> }> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa'])
    .exclude('.react-flow__renderer')
    .exclude('.react-flow__attribution')
    .analyze()

  const critical = results.violations.filter((v) => v.impact === 'critical')
  const serious = results.violations.filter((v) => v.impact === 'serious')
  const moderate = results.violations.filter((v) => v.impact === 'moderate')
  const minor = results.violations.filter((v) => v.impact === 'minor')

  const seenKeys = new Set<string>()
  const blocking: typeof results.violations = []
  for (const v of [...critical, ...serious]) {
    const key = `${pageLabel}::${v.id}`
    seenKeys.add(key)
    if (!KNOWN_VIOLATIONS.has(key)) blocking.push(v)
  }

  if (blocking.length > 0) {
    const lines = blocking.map(
      (v) =>
        `  [${v.impact}] ${v.id} (${v.nodes.length} node${v.nodes.length === 1 ? '' : 's'}): ${v.help}\n     ${v.helpUrl}\n` +
        v.nodes
          .map(
            (n) =>
              `       at: ${n.target.join(' ')}\n       ${n.failureSummary?.slice(0, 200) ?? ''}`,
          )
          .join('\n'),
    )
    throw new Error(
      `axe-core found ${blocking.length} unallowlisted critical+serious violations on ${pageLabel}:\n${lines.join('\n')}\n\nIf this is an intentional regression please fix the UI; if it's a known issue, add the key '<route>::<rule-id>' to KNOWN_VIOLATIONS with a TODO and tracking comment.`,
    )
  }
  return { moderate: moderate.length, minor: minor.length, seenKeys }
}

/** The aspect tabs of the observation page, in their order. */
export const OBSERVATION_ASPECTS = (
  ['overview', 'cost', 'time', 'quality', 'human', 'stability', 'records'] as const
).map((key) => observationEn.aspect[key])

/** One scope of the observation page: its name in the scan's report and its URL search. */
export interface ObservationScanScope {
  readonly label: string
  readonly search: string
}

const observationScopesByDaemon = new WeakMap<
  DaemonHandle,
  Promise<readonly ObservationScanScope[]>
>()

/** "All", one workflow and one of its tasks — seeded once per worker daemon (idempotent WeakMap). */
export function seedObservationScopes(
  daemon: DaemonHandle,
): Promise<readonly ObservationScanScope[]> {
  let pending = observationScopesByDaemon.get(daemon)
  if (!pending) {
    pending = (async () => {
      const taskId = await seedTerminalTask(daemon, 'observations')
      const response = await fetch(`${daemon.baseUrl}/api/tasks/${taskId}`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      })
      expect(response.ok).toBe(true)
      const { workflowId } = (await response.json()) as { workflowId: string }
      return [
        { label: 'all', search: 'aspect=overview' },
        { label: 'workflow', search: `type=workflow&cap=${workflowId}` },
        { label: 'task', search: `type=workflow&unit=${taskId}` },
      ] as const
    })().catch((error) => {
      observationScopesByDaemon.delete(daemon)
      throw error
    })
    observationScopesByDaemon.set(daemon, pending)
  }
  return pending
}

async function scanOneObservationScope(
  page: Page,
  daemon: DaemonHandle,
  scope: ObservationScanScope,
  variant: string,
): Promise<void> {
  const panel = page.getByRole('tabpanel')
  const ready = async () => {
    await expect(panel).toHaveAttribute('aria-busy', 'false')
    await expect(panel.getByTestId('loading-state')).toHaveCount(0)
  }
  // Keep the literal `page.goto(`${daemon.baseUrl}/observability?` shape so the
  // RFC-319 sweep-coverage guard statically verifies `/observability` is scanned.
  await page.goto(`${daemon.baseUrl}/observability?${scope.search}`)
  if (variant.includes('dark')) {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  }
  await expect(
    page.getByRole('heading', { name: observationEn.page.title, level: 1 }),
  ).toBeVisible()
  for (const aspect of OBSERVATION_ASPECTS) {
    const tab = page
      .getByRole('tablist', { name: observationEn.aspect.label, exact: true })
      .getByRole('tab', { name: aspect, exact: true })
    if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await ready()
    await expectNoCriticalOrSeriousAxeViolations(
      page,
      `/observability ${scope.label} · ${aspect} (${variant})`,
    )
  }
}

/**
 * Scan all three observability scopes (`all`, `workflow`, `task`) concurrently across
 * three isolated Playwright pages in the same browser context (one page per scope),
 * running every aspect tab and WCAG 2A/2AA axe assertion with zero assertion reduction.
 */
export async function scanObservationScopesConcurrently(
  primaryPage: Page,
  daemon: DaemonHandle,
  scopes: readonly ObservationScanScope[],
  variant: string,
  viewport: { width: number; height: number },
): Promise<void> {
  const context: BrowserContext = primaryPage.context()
  const extraPages: Page[] = []
  try {
    for (let i = 1; i < scopes.length; i++) {
      extraPages.push(await context.newPage())
    }
    const pages = [primaryPage, ...extraPages]
    await Promise.all(
      scopes.map(async (scope, index) => {
        const page = pages[index]!
        await primeAuth(page, daemon)
        await page.setViewportSize(viewport)
        await scanOneObservationScope(page, daemon, scope, variant)
      }),
    )
  } finally {
    await Promise.allSettled(extraPages.map((p) => p.close()))
  }
}
