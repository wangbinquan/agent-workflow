// RFC-630 / RFC-634: shared daemon fixture and browser helpers for
// `e2e/rfc630-observability.spec.ts` and `e2e/rfc630-observability-aspects.spec.ts`.
import {
  expect,
  type Browser,
  type Locator,
  type Page,
  type Response as PageResponse,
} from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type {
  ObservationBreakdown,
  ObservationLive,
  ObservationMeasures,
  ObservationPricingDirectory,
  ObservationSummary,
  ObservationTokens,
} from '@agent-workflow/shared'
import { observationEn as en } from '../../packages/frontend/src/i18n/observation'
import {
  formatObservationAmount,
  observationRateToMicro,
} from '../../packages/shared/src/schemas/observation'
import { startDaemon, type DaemonHandle } from '../harness'

export const OBSERVATION = '/api/observability'
export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
/** ¥1 in nano-yuan. */
export const YUAN = 1_000_000_000
export const PASSWORD = 'longEnoughPassword'

/**
 * The CNY price, per million tokens, of the model every task runs on. A price applies to calls
 * that start after it was saved (domain/pricing.ts `selectPrice`), so it is saved before any task.
 */
export const RATES = {
  input: '12345.678912',
  cacheRead: '1234.567891',
  cacheWrite: '15432.098765',
  output: '23456.789123',
} as const

/**
 * RFC-616's rule "waiting for people dominates" (`wait-dominant`) fires once at least
 * `HINT_THRESHOLDS.minSucceededUnits` (5) tasks of one capability succeeded and their waits on
 * people are at least `HINT_THRESHOLDS.waitShare` (half) of their lead time.
 */
export const HINTED_TASKS = 5
/** Shortest hold per hinted task; see `seedHintedWorkflow`. */
const HOLD_MS = 2_000

export interface WorkflowFixture {
  readonly id: string
  readonly name: string
  readonly agentId: string
  readonly agentName: string
  readonly taskId: string
  readonly taskName: string
  readonly stageName: RegExp
}

export interface GroupFixture {
  readonly id: string
  readonly name: string
  readonly taskId: string
  readonly taskName: string
}

export interface ReviewFixture {
  readonly workflowId: string
  readonly workflowName: string
  readonly taskId: string
  readonly taskName: string
  readonly nodeRunId: string
}

export interface HintedFixture {
  readonly id: string
  readonly name: string
  readonly taskIds: readonly string[]
}

export interface PriceFixture {
  readonly runtimeId: string
  readonly model: string
}

export interface Rfc630Harness {
  readonly daemon: DaemonHandle
  readonly price: PriceFixture
  readonly workflow: WorkflowFixture
  readonly group: GroupFixture
  readonly review: ReviewFixture
  hinted: HintedFixture | undefined
  ensureHinted(): Promise<HintedFixture>
  request(
    path: string,
    token?: string,
    body?: unknown,
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE',
  ): Promise<Response>
  api<T>(path: string, body?: unknown, token?: string): Promise<T>
  seedAgent(name: string, token?: string, markdown?: boolean): Promise<string>
  seedReviewTask(token?: string): Promise<ReviewFixture>
  createAccount(role: 'user' | 'guest'): Promise<{ id: string; token: string }>
  prime(page: Page, theme?: 'light' | 'dark', token?: string): Promise<void>
  pageAs(browser: Browser, token: string): Promise<Page>
  stop(): Promise<void>
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

interface OpenReview {
  readonly nodeRunId: string
  readonly reviewIteration: number
}

export async function startRfc630ObservabilityHarness(options: {
  includeHinted: boolean
}): Promise<Rfc630Harness> {
  const daemon = await startDaemon({
    // Each run reports what it used (packages/system-mocks/src/runtime/mode-basic.ts `reply`).
    extraEnv: { STUB_OPENCODE_USAGE: '1' },
    // No memory distillation: a system agent runs without a configured model, so its calls would
    // carry tokens without a price, at moments of their own. `maxConcurrentNodes: 8` lets all
    // seeded tasks run side-by-side without queueing behind the default 4-slot cap.
    configOverrides: { memoryDistillerEnabled: false, maxConcurrentNodes: 8 },
  })

  async function request(
    path: string,
    token = daemon.token,
    body?: unknown,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' = body === undefined ? 'GET' : 'POST',
  ): Promise<Response> {
    return fetch(`${daemon.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  async function api<T>(path: string, body?: unknown, token = daemon.token): Promise<T> {
    const response = await request(path, token, body)
    expect(
      response.ok,
      `${path}: ${response.status} ${response.ok ? '' : await response.text()}`,
    ).toBe(true)
    return (await response.json()) as T
  }

  async function finished(taskId: string): Promise<void> {
    await expect
      .poll(async () => (await api<{ status: string }>(`/api/tasks/${taskId}`)).status, {
        timeout: 90_000,
        intervals: [250, 500, 1000],
      })
      .toBe('done')
  }

  async function seedAgent(name: string, token = daemon.token, markdown = false): Promise<string> {
    const agent = await api<{ id: string }>(
      '/api/agents',
      {
        name,
        description: 'RFC-630 observation browser fixture',
        outputs: ['answer'],
        ...(markdown ? { outputKinds: { answer: 'markdown' } } : {}),
        readonly: true,
        bodyMd: '',
      },
      token,
    )
    return agent.id
  }

  async function seedWorkflowTask(): Promise<WorkflowFixture> {
    const tag = randomUUID().slice(0, 8)
    const agentName = `observation-flow-${tag}`
    const agentId = await seedAgent(agentName)
    const name = `Observed flow ${tag}`
    const created = await api<{ id: string }>('/api/workflows', {
      name,
      description: 'One agent call',
      definition: {
        $schema_version: 1,
        inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
        nodes: [
          { id: 'input', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
          {
            id: 'explain',
            kind: 'agent-single',
            agentId,
            promptTemplate: 'Explain {{topic}}.',
            position: { x: 300, y: 0 },
          },
          {
            id: 'output',
            kind: 'output',
            ports: [{ name: 'answer', bind: { nodeId: 'explain', portName: 'answer' } }],
            position: { x: 600, y: 0 },
          },
        ],
        edges: [
          {
            id: 'in',
            source: { nodeId: 'input', portName: 'topic' },
            target: { nodeId: 'explain', portName: 'topic' },
          },
          {
            id: 'out',
            source: { nodeId: 'explain', portName: 'answer' },
            target: { nodeId: 'output', portName: 'answer' },
          },
        ],
      },
    })
    const taskName = `Observed task ${tag}`
    const task = await api<{ id: string }>('/api/tasks', {
      name: taskName,
      workflowId: created.id,
      scratch: true,
      inputs: { topic: 'run observation' },
    })
    await finished(task.id)
    return {
      id: created.id,
      name,
      agentId,
      agentName,
      taskId: task.id,
      taskName,
      stageName: new RegExp(`^(explain|${agentName})$`),
    }
  }

  async function seedWorkgroupTask(): Promise<GroupFixture> {
    const tag = randomUUID().slice(0, 8)
    const leadAgentId = await seedAgent(`observation-lead-${tag}`)
    const workerAgentId = await seedAgent(`observation-worker-${tag}`)
    const name = `Observed group ${tag}`
    const created = await api<{ id: string }>('/api/workgroups', {
      name,
      description: 'RFC-630 observation browser fixture',
      mode: 'leader_worker',
      instructions: 'Close the task once the goal is met.',
      leaderDisplayName: 'Lead',
      maxRounds: 4,
      members: [
        { memberType: 'agent', agentId: leadAgentId, displayName: 'Lead', roleDesc: 'Coordinates' },
        { memberType: 'agent', agentId: workerAgentId, displayName: 'Worker', roleDesc: 'Builds' },
      ],
    })
    const taskName = `Observed group task ${tag}`
    const task = await api<{ id: string }>(`/api/workgroups/${created.id}/tasks`, {
      name: taskName,
      goal: 'ship the observation fixture',
      scratch: true,
    })
    await finished(task.id)
    return { id: created.id, name, taskId: task.id, taskName }
  }

  async function openReview(taskId: string): Promise<OpenReview> {
    let found: OpenReview | undefined
    await expect
      .poll(
        async () => {
          const rows = await api<Array<OpenReview & { taskId: string; awaitingReview: boolean }>>(
            '/api/reviews?status=pending',
          )
          found = rows.find((row) => row.taskId === taskId && row.awaitingReview)
          return found !== undefined
        },
        { timeout: 90_000, intervals: [250, 500, 1000], message: 'the task waits on its review' },
      )
      .toBe(true)
    return found!
  }

  async function pendingReview(taskId: string): Promise<string> {
    const { nodeRunId } = await openReview(taskId)
    await expect
      .poll(
        async () =>
          (await api<ObservationLive>(`${OBSERVATION}/live`)).waiting.items.some(
            (row) => row.unit.id === taskId,
          ),
        { timeout: 30_000, intervals: [250, 500, 1000] },
      )
      .toBe(true)
    return nodeRunId
  }

  async function createReviewWorkflow(
    label: string,
    token = daemon.token,
  ): Promise<{ readonly id: string; readonly name: string }> {
    const tag = randomUUID().slice(0, 8)
    const agentName = `observation-writer-${tag}`
    const agentId = await seedAgent(agentName, token, true)
    const name = `${label} ${tag}`
    const created = await api<{ id: string }>(
      '/api/workflows',
      {
        name,
        description: 'RFC-630 observation human-gate fixture',
        definition: {
          $schema_version: 2,
          inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
          nodes: [
            { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
            {
              id: 'agent_1',
              kind: 'agent-single',
              agentId,
              agentName,
              promptTemplate: 'Write a design for {{topic}}.',
              position: { x: 320, y: 0 },
            },
            {
              id: 'review_1',
              kind: 'review',
              title: 'design review',
              description: '',
              inputSource: { nodeId: 'agent_1', portName: 'answer' },
              rerunnableOnReject: [],
              rerunnableOnIterate: [],
              rollbackFilesOnReject: false,
              rollbackFilesOnIterate: false,
              position: { x: 640, y: 0 },
            },
            {
              id: 'out_1',
              kind: 'output',
              ports: [{ name: 'doc', bind: { nodeId: 'review_1', portName: 'approved_doc' } }],
              position: { x: 960, y: 0 },
            },
          ],
          edges: [
            {
              id: 'e1',
              source: { nodeId: 'in_1', portName: 'topic' },
              target: { nodeId: 'agent_1', portName: 'topic' },
            },
            {
              id: 'e2',
              source: { nodeId: 'agent_1', portName: 'answer' },
              target: { nodeId: 'review_1', portName: '__review_input__' },
            },
            {
              id: 'e3',
              source: { nodeId: 'review_1', portName: 'approved_doc' },
              target: { nodeId: 'out_1', portName: 'doc' },
            },
          ],
        },
      },
      token,
    )
    return { id: created.id, name }
  }

  async function seedReviewTask(token = daemon.token): Promise<ReviewFixture> {
    const flow = await createReviewWorkflow('Reviewed flow', token)
    const taskName = `Waiting task ${randomUUID().slice(0, 8)}`
    const task = await api<{ id: string }>(
      '/api/tasks',
      { name: taskName, workflowId: flow.id, scratch: true, inputs: { topic: 'human gates' } },
      token,
    )
    return {
      workflowId: flow.id,
      workflowName: flow.name,
      taskId: task.id,
      taskName,
      nodeRunId: await pendingReview(task.id),
    }
  }

  /**
   * Five tasks of one reviewed workflow, side by side, each held open long enough that human wait
   * clearly exceeds 50% of its actual lead time (with `maxConcurrentNodes: 8` eliminating the old
   * 4-slot queue wait amplification).
   */
  async function seedHintedWorkflow(): Promise<HintedFixture> {
    const flow = await createReviewWorkflow('Hinted flow')
    const taskIds = await Promise.all(
      Array.from({ length: HINTED_TASKS }, async (_, index) => {
        const launchedAt = Date.now()
        const task = await api<{ id: string; createdAt?: number; startedAt?: number | null }>(
          '/api/tasks',
          {
            name: `Hinted task ${index + 1} ${randomUUID().slice(0, 8)}`,
            workflowId: flow.id,
            scratch: true,
            inputs: { topic: 'waiting on people' },
          },
        )
        const { nodeRunId, reviewIteration } = await openReview(task.id)
        const reviewOpenedAt = Date.now()
        // Measure each task's actual pre-review elapsed time from task launch/start rather than
        // multiplying queue contention by 3x; 1.6x + 600ms (min HOLD_MS) leaves safe margin above
        // post-review execution so wait share stays clearly > 50%.
        const preReviewMs = Math.max(
          0,
          reviewOpenedAt - (task.startedAt ?? task.createdAt ?? launchedAt),
        )
        await pause(Math.max(HOLD_MS, Math.ceil(preReviewMs * 1.6) + 600))
        const decided = await request(`/api/reviews/${nodeRunId}/decision`, daemon.token, {
          decision: 'approved',
          reviewIteration,
        })
        const refused = decided.ok ? '' : await decided.text()
        expect(decided.status, `approve the review ${nodeRunId}: ${refused}`).toBe(200)
        await finished(task.id)
        return task.id
      }),
    )
    return { ...flow, taskIds }
  }

  async function priceTheModel(): Promise<PriceFixture> {
    const directory = await api<ObservationPricingDirectory>(`${OBSERVATION}/pricing`)
    const runtime = directory.runtimes.find(
      (entry) => entry.protocol === 'opencode' && !entry.builtin,
    )
    const model = runtime?.configuredModel ?? null
    expect(model, 'the harness configures a model for its OpenCode runtime').not.toBeNull()
    const saved = await request(
      `${OBSERVATION}/pricing/${encodeURIComponent(runtime!.runtimeId)}`,
      daemon.token,
      {
        model,
        rates: RATES,
        effectiveFrom: 0,
        note: 'RFC-630 browser fixture: the model the tasks run on',
        expectedLatestId: null,
      },
    )
    expect(saved.status, `price ${model}: ${saved.ok ? '' : await saved.text()}`).toBe(201)
    return { runtimeId: runtime!.runtimeId, model: model! }
  }

  async function login(username: string): Promise<string> {
    const response = await fetch(`${daemon.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: PASSWORD }),
    })
    expect(response.ok, `login ${username}: ${response.status}`).toBe(true)
    return ((await response.json()) as { sessionToken: string }).sessionToken
  }

  async function createAccount(role: 'user' | 'guest'): Promise<{ id: string; token: string }> {
    const username = `rfc630-${role}-${randomUUID().slice(0, 8)}`
    const created = await request('/api/users', daemon.token, {
      username,
      displayName: `RFC-630 ${role}`,
      email: `${username}@example.com`,
      role,
      password: PASSWORD,
    })
    expect(created.status, `create ${username}`).toBe(201)
    const { id } = (await created.json()) as { id: string }
    return { id, token: await login(username) }
  }

  async function prime(page: Page, theme: 'light' | 'dark' = 'light', token = daemon.token) {
    await page.addInitScript(
      ({ baseUrl, sessionToken }) => {
        localStorage.setItem('agent-workflow.baseUrl', baseUrl)
        localStorage.setItem('agent-workflow.token', sessionToken)
        localStorage.setItem('aw-language', 'en-US')
      },
      { baseUrl: daemon.baseUrl, sessionToken: token },
    )
    await page.route('**/api/config', async (route) => {
      try {
        const response = await route.fetch()
        const config = (await response.json()) as Record<string, unknown>
        await route.fulfill({ response, json: { ...config, language: 'en-US', theme } })
      } catch (error) {
        // A config request can still be on its way when a test ends and its page closes. The
        // callback then fails with "Target page, context or browser has been closed", and
        // Playwright reports the test as failed after every assertion of it has passed
        // (e2e-cross-os-nightly run 46995582033, Windows shard 3/4, 2026-12-02: passed on retry,
        // which made the run's timings unusable). Only that one error is let go.
        if (!/Target page, context or browser has been closed/.test(String(error))) throw error
      }
    })
  }

  async function pageAs(browser: Browser, token: string): Promise<Page> {
    const context = await browser.newContext()
    const page = await context.newPage()
    await prime(page, 'light', token)
    return page
  }

  /**
   * RFC-633: the statistics are read from the projection, which takes the seeded units in within
   * seconds. Wait until it holds all of them and nothing is waiting to be projected, so every
   * test reads final numbers.
   */
  async function statisticsSettled(units: number): Promise<void> {
    const deadline = Date.now() + 60_000
    const DAY_MS = 24 * 60 * 60 * 1_000
    const tzOffset = -new Date().getTimezoneOffset()
    for (;;) {
      const now = Date.now()
      const queries = [
        `${OBSERVATION}/summary?${windowQuery()}&breakdowns=,`,
        // Also warm/flush the exact default 30d & 7d cached summary keys (`tzOffset` + `compare=off`
        // + `breakdowns=type`) so RFC-633 SWR never serves a pre-seed snapshot to a subsequent spec
        // sharing this worker daemon.
        `${OBSERVATION}/summary?from=${now - 30 * DAY_MS}&to=${now}&tzOffset=${tzOffset}&compare=off&breakdowns=type`,
        `${OBSERVATION}/summary?from=${now - 7 * DAY_MS}&to=${now}&tzOffset=${tzOffset}&compare=off&breakdowns=type`,
      ]
      let allSettled = true
      for (const path of queries) {
        const answer = await request(path)
        if (answer.status !== 200) {
          allSettled = false
          break
        }
        const summary = (await answer.json()) as ObservationSummary
        if (summary.coverage.lagMs !== null || summary.totals.units < units) {
          allSettled = false
          break
        }
      }
      if (allSettled) return
      if (Date.now() > deadline) throw new Error(`statistics did not take in ${units} units`)
      await pause(100)
    }
  }

  try {
    const price = await priceTheModel()
    const [workflow, group, review, initialHinted] = await Promise.all([
      seedWorkflowTask(),
      seedWorkgroupTask(),
      seedReviewTask(),
      options.includeHinted ? seedHintedWorkflow() : Promise.resolve(undefined),
    ])
    let seededUnits = 3 + (initialHinted?.taskIds.length ?? 0)
    await statisticsSettled(seededUnits)
    let hintedPromise: Promise<HintedFixture> | undefined = initialHinted
      ? Promise.resolve(initialHinted)
      : undefined
    const harness: Rfc630Harness = {
      daemon,
      price,
      workflow,
      group,
      review,
      hinted: initialHinted,
      ensureHinted() {
        if (hintedPromise === undefined) {
          hintedPromise = (async () => {
            const seeded = await seedHintedWorkflow()
            seededUnits += seeded.taskIds.length
            await statisticsSettled(seededUnits)
            harness.hinted = seeded
            return seeded
          })()
        }
        return hintedPromise
      },
      request,
      api,
      seedAgent,
      async seedReviewTask(token?: string) {
        const seeded = await seedReviewTask(token)
        seededUnits += 1
        await statisticsSettled(seededUnits)
        return seeded
      },
      createAccount,
      prime,
      pageAs,
      stop: () => daemon.stop(),
    }
    return harness
  } catch (error) {
    await daemon.stop()
    throw error
  }
}

export function fill(
  template: string,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) =>
    key in values ? String(values[key]) : whole,
  )
}

export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function priced(nano: number, unpriced: boolean): string {
  if (!unpriced) return formatObservationAmount(nano)
  return nano === 0 ? en.cost.unpriced : fill(en.cost.from, { cost: formatObservationAmount(nano) })
}

export const tokenTotal = (tokens: ObservationTokens) =>
  tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output

const MICRO_RATES = {
  input: BigInt(observationRateToMicro(RATES.input)),
  cacheRead: BigInt(observationRateToMicro(RATES.cacheRead)),
  cacheWrite: BigInt(observationRateToMicro(RATES.cacheWrite)),
  output: BigInt(observationRateToMicro(RATES.output)),
}

export function costAtRates(tokens: ObservationTokens): number {
  const product =
    BigInt(tokens.input) * MICRO_RATES.input +
    BigInt(tokens.cacheRead) * MICRO_RATES.cacheRead +
    BigInt(tokens.cacheWrite) * MICRO_RATES.cacheWrite +
    BigInt(tokens.output) * MICRO_RATES.output
  return Number((product + BigInt(500)) / BigInt(1000))
}

export const sum = <T>(items: readonly T[], value: (item: T) => number) =>
  items.reduce((total, item) => total + value(item), 0)

export function windowQuery(): string {
  const to = Date.now() + MINUTE
  return new URLSearchParams({
    from: String(to - 7 * DAY),
    to: String(to),
    tzOffset: '0',
  }).toString()
}

export function partsOf(breakdown: ObservationBreakdown | undefined): ObservationMeasures[] {
  expect(breakdown, 'the breakdown is in the summary').toBeDefined()
  return breakdown!.rows.map((row) => row.measures)
}

export const overflow = (page: Page) =>
  page.evaluate(() => {
    const content = document.querySelector<HTMLElement>('.content')
    if (content === null) return Number.POSITIVE_INFINITY
    return Math.max(
      content.scrollWidth - content.clientWidth,
      document.documentElement.scrollWidth - innerWidth,
    )
  })

export const scopeBar = (page: Page) =>
  page.getByRole('navigation', { name: en.scope.label, exact: true })

export const aspectTab = (page: Page, name: string) =>
  page.getByRole('tablist', { name: en.aspect.label, exact: true }).getByRole('tab', {
    name,
    exact: true,
  })

export const costTile = (page: Page) =>
  page.getByTestId('observation-tile-costNano').locator('.metric-tile__value')

export const breakdownTable = (page: Page) =>
  page.getByTestId('observation-breakdown-table').getByRole('table')

export const unitTile = (page: Page, label: string) =>
  page
    .getByTestId('observation-unit-tiles')
    .locator('.metric-tile')
    .filter({ has: page.locator('.metric-tile__label', { hasText: new RegExp(`^${label}$`) }) })
    .locator('.metric-tile__value')

export async function expectAddress(page: Page, expected: Readonly<Record<string, string | null>>) {
  await expect
    .poll(
      () => {
        const url = new URL(page.url())
        return {
          path: url.pathname,
          ...Object.fromEntries(
            Object.keys(expected).map((key) => [key, url.searchParams.get(key)]),
          ),
        }
      },
      { message: 'the address of the observation page' },
    )
    .toEqual({ path: '/observability', ...expected })
}

export async function settled(page: Page) {
  const panel = page.getByRole('tabpanel')
  await expect(panel).toHaveAttribute('aria-busy', 'false')
  await expect(panel.getByTestId('loading-state')).toHaveCount(0)
}

export function summaryAnswer(
  page: Page,
  scope: {
    readonly type?: string
    readonly capability?: string
    readonly onlyKind?: string
    readonly only?: string
  },
): Promise<PageResponse> {
  return page.waitForResponse((response) => {
    const url = new URL(response.url())
    if (url.pathname !== `${OBSERVATION}/summary` || response.request().method() !== 'GET')
      return false
    return (['type', 'capability', 'onlyKind', 'only'] as const).every(
      (key) => (url.searchParams.get(key) ?? undefined) === scope[key],
    )
  })
}

export async function summaryOf(answer: Promise<PageResponse>): Promise<ObservationSummary> {
  const response = await answer
  expect(response.status()).toBe(200)
  return (await response.json()) as ObservationSummary
}

export async function columnOf(table: Locator, label: string): Promise<number> {
  await expect(table.locator('thead th').first()).toBeVisible()
  const names = await table
    .locator('thead th')
    .evaluateAll((cells) =>
      cells.map(
        (cell) =>
          (cell.querySelector('.data-table__sort-button > span') ?? cell).textContent?.trim() ?? '',
      ),
    )
  const index = names.indexOf(label)
  expect(index, `"${label}" among the columns ${names.join(' | ')}`).toBeGreaterThan(0)
  return index
}

export const cellAt = (row: Locator, index: number) =>
  row.locator(':scope > th, :scope > td').nth(index)

export async function choose(page: Page, combobox: Locator, option: string) {
  await combobox.click()
  await page.getByRole('listbox').getByRole('option', { name: option, exact: true }).click()
}

export async function optionsOf(page: Page, combobox: Locator): Promise<string[]> {
  await combobox.click()
  const listbox = page.getByRole('listbox')
  await expect(listbox).toBeVisible()
  const labels = await listbox.locator('[role="option"] .select__option-label').allInnerTexts()
  await page.keyboard.press('Escape')
  await expect(listbox).toHaveCount(0)
  return labels.map((label) => label.trim())
}
