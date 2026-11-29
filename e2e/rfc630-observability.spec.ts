// RFC-630 (design/RFC-630-observability-scope-aspect-navigation, design §13.2 last row): the page
// "运行观测与统计" on a real daemon and in a real browser — one scope bar, one time row, seven aspect
// tabs, and one observation view per task.
//
// A workflow task, a workgroup task, a workflow task left waiting on a review, and five tasks of one
// workflow whose reviews each kept them waiting for a while run for real, so every number below is
// the daemon's own. The stub runtime reports what each run used and the model the tasks run on has
// a CNY price, saved before any task started, so every cost and token count is a real, non-zero
// number: a sum that the page got wrong cannot pass as a sum of zeros. The four questions of
// proposal §2 each get a walk:
//   · 某个能力整体怎么样 — the workflow editor's entry → the capability's overview → its hint that
//     waiting for people dominates → the human aspect of the same capability and time range → the
//     text theme analysis started by hand;
//   · 某个任务怎么回事 — the task page's entry → the unit's facts and its whole course (one row per
//     stage, and the data table) → its cost tile against the API → its call table;
//   · 钱花在哪 — the sidebar → Everything › Cost, drilled type › capability › stage: at every level
//     the row that was clicked is the next level's cost tile, and the totals row is the tile;
//   · 人卡在哪 — Everything › Human steps → "Who is being waited for" → the unit's human aspect →
//     "Handle it" opens the review.
// Besides: the custom time range; the agent page's and the node drawer's entries; the workgroup
// page's entry with its mode, rounds and members; old addresses; viewers without `tasks:read` and
// viewers of their own tasks only; phone width in both themes; the eight routes through the daemon;
// the price lines of Settings › Runtime (the pricing routes did not change).
//
// A digital employee's assignment needs a code host and a repository to exist at all; its scope is
// driven with one summary shaped by the shared contract over the daemon's own employee type, so the
// duty map is the real one. Its case page entry, its card entry and the 409 of a case's internal
// host task are therefore not walked here (packages/frontend/tests/rfc630-observation-entries.test.tsx
// and the backend route tests hold them).
//
// The ten statistics routes RFC-630 removed are not requested: the nightly route journal fails on any
// /api request that matches no registered route (packages/backend/tests/architecture/
// rfc319-endpoint-coverage.test.ts, "反方向"), and their absence is locked at the registry by the
// same file's "RFC-630 run observation routes are mounted by the actual adapter".
//
// Replaces e2e/process-metrics.spec.ts (RFC-616) and e2e/rfc371-run-observability.spec.ts (RFC-371
// v2); their scenarios that the new page still has are carried over here.
import {
  expect,
  test,
  type Browser,
  type Locator,
  type Page,
  type Response as PageResponse,
} from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type {
  ObservationActual,
  ObservationBreakdown,
  ObservationCallPage,
  ObservationLive,
  ObservationMeasures,
  ObservationPrice,
  ObservationPricingDirectory,
  ObservationScopes,
  ObservationSummary,
  ObservationTokens,
  ObservationUnitDetail,
  ObservationUnitPage,
  ProcessEmployeeSummary,
  ProcessInsightView,
  ProcessStat,
  ProcessWorkflowSummary,
  ProcessWorkgroupSummary,
} from '@agent-workflow/shared'
import { observationEn as en } from '../packages/frontend/src/i18n/observation'
import { observationPricingEn as pricing } from '../packages/frontend/src/i18n/observationPricing'
import { PROCESS_CAUSE_GROUPS } from '../packages/shared/src/processCause'
import {
  formatObservationAmount,
  formatObservationCny,
  observationRateToMicro,
} from '../packages/shared/src/schemas/observation'
import { DEVELOPMENT_TYPE_PATH } from './development-type-ref'
import { startDaemon, type DaemonHandle } from './harness'

const OBSERVATION = '/api/observability'
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** ¥1 in nano-yuan. */
const YUAN = 1_000_000_000
const PASSWORD = 'longEnoughPassword'

/**
 * The CNY price, per million tokens, of the model every task runs on. A price applies to calls
 * that start after it was saved (domain/pricing.ts `selectPrice`), so it is saved before any task.
 * The rates are odd on purpose: a task's cost comes out above ¥1 with digits below the fen, where
 * an amount added up over calls is written to the fen (`formatObservationAmount`) and the cost of
 * one call keeps six decimals (`formatObservationCny`) — the two rules then read differently.
 */
const RATES = {
  input: '12345.678912',
  cacheRead: '1234.567891',
  cacheWrite: '15432.098765',
  output: '23456.789123',
} as const

/**
 * RFC-616's rule "waiting for people dominates" (`wait-dominant` in packages/backend/src/modules/
 * run-observability/domain/process/hints.ts) fires once at least `HINT_THRESHOLDS.minSucceededUnits`
 * (5) tasks of one capability succeeded and their waits on people are at least
 * `HINT_THRESHOLDS.waitShare` (half) of their lead time.
 */
const HINTED_TASKS = 5
/** The shortest time each of those tasks keeps its review open; see `seedHintedWorkflow`. */
const HOLD_MS = 10_000

interface WorkflowFixture {
  readonly id: string
  readonly name: string
  readonly agentId: string
  readonly agentName: string
  readonly taskId: string
  readonly taskName: string
  /** A node without a title is shown by its agent's name where the frozen definition carries one, else by its id. */
  readonly stageName: RegExp
}

interface GroupFixture {
  readonly id: string
  readonly name: string
  readonly taskId: string
  readonly taskName: string
}

interface ReviewFixture {
  readonly workflowId: string
  readonly workflowName: string
  readonly taskId: string
  readonly taskName: string
  /** The review's node run: what the review page is addressed by. */
  readonly nodeRunId: string
}

/** A reviewed workflow whose tasks all succeeded after their reviews kept them waiting. */
interface HintedFixture {
  readonly id: string
  readonly name: string
  readonly taskIds: readonly string[]
}

/** The price line the tasks' calls are priced by. */
interface PriceFixture {
  readonly runtimeId: string
  readonly model: string
}

let daemon: DaemonHandle
let price: PriceFixture
let workflow: WorkflowFixture
let group: GroupFixture
let review: ReviewFixture
let hinted: HintedFixture

test.setTimeout(180_000)

// --- the daemon ------------------------------------------------------------------------------

async function request(
  path: string,
  token = daemon.token,
  body?: unknown,
  method: 'GET' | 'POST' | 'PUT' = body === undefined ? 'GET' : 'POST',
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
      // A review node reads a markdown output.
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

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A task's open review: its node run, and the iteration a decision must name. */
interface OpenReview {
  readonly nodeRunId: string
  readonly reviewIteration: number
}

/** The review of a task once the task waits on it. */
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

/** The review node run of a task once it waits on its review. */
async function pendingReview(taskId: string): Promise<string> {
  const { nodeRunId } = await openReview(taskId)
  // "Right now" lists the open round, not only the task's status.
  await expect
    .poll(
      async () =>
        (await api<ObservationLive>(`${OBSERVATION}/live`)).waiting.some(
          (row) => row.unit.id === taskId,
        ),
      { timeout: 30_000, intervals: [250, 500, 1000] },
    )
    .toBe(true)
  return nodeRunId
}

/** A workflow whose one agent writes a document that a review then has to approve. */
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

/** A workflow whose task stops at a review and is left waiting there. */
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
 * Five tasks of one reviewed workflow, side by side, each approved only after its review has been
 * open three times as long as the task took to reach it, and at least `HOLD_MS`. A task's lead
 * time is its time before the review, the wait, and one output node after the approval, so every
 * task — and therefore their sum — waits on people for well over half of it: the hint
 * `wait-dominant` fires for this workflow for certain, and names the review as the longest wait.
 * Nobody writes anything: the approvals carry no comment.
 */
async function seedHintedWorkflow(): Promise<HintedFixture> {
  const flow = await createReviewWorkflow('Hinted flow')
  const taskIds = await Promise.all(
    Array.from({ length: HINTED_TASKS }, async (_, index) => {
      const launchedAt = Date.now()
      const task = await api<{ id: string }>('/api/tasks', {
        name: `Hinted task ${index + 1} ${randomUUID().slice(0, 8)}`,
        workflowId: flow.id,
        scratch: true,
        inputs: { topic: 'waiting on people' },
      })
      const { nodeRunId, reviewIteration } = await openReview(task.id)
      await pause(Math.max(HOLD_MS, 3 * (Date.now() - launchedAt)))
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

/**
 * Prices the model the harness configures for its OpenCode runtime — the one every task runs on —
 * before any task starts.
 */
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
    // Not optional: a task's git commit identity is its creator's account, and an account without
    // an email cannot start one (`git-identity-email-missing`). The user below starts a task.
    email: `${username}@example.com`,
    role,
    password: PASSWORD,
  })
  expect(created.status, `create ${username}`).toBe(201)
  const { id } = (await created.json()) as { id: string }
  return { id, token: await login(username) }
}

test.beforeAll(async () => {
  daemon = await startDaemon({
    // Each run reports what it used (packages/system-mocks/src/runtime/mode-basic.ts `reply`).
    extraEnv: { STUB_OPENCODE_USAGE: '1' },
    // No memory distillation: a system agent runs without a configured model, so its calls would
    // carry tokens without a price, at moments of their own — between two answers this file
    // compares, a cost could turn into "from ¥…" in one of them only.
    configOverrides: { memoryDistillerEnabled: false },
  })
  price = await priceTheModel()
  // Independent fixtures, seeded side by side; the hinted workflow takes longest, on purpose.
  const [flow, groupTask, waiting, waited] = await Promise.all([
    seedWorkflowTask(),
    seedWorkgroupTask(),
    seedReviewTask(),
    seedHintedWorkflow(),
  ])
  workflow = flow
  group = groupTask
  review = waiting
  hinted = waited
})
test.afterAll(async () => {
  if (daemon !== undefined) await daemon.stop()
})

// --- wording and numbers ---------------------------------------------------------------------

/** A sentence of the vocabulary with its `{{…}}` filled, as i18next fills it. */
function fill(template: string, values: Readonly<Record<string, string | number>> = {}): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) =>
    key in values ? String(values[key]) : whole,
  )
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * An amount added up over calls by the page's rule (observationFormat `pricedCost`): to the fen
 * from ¥1 up, exact below it, and unpriced tokens never read as free. One call's cost in a call
 * table is not one of these: it keeps its exact value (`formatObservationCny`).
 */
function priced(nano: number, unpriced: boolean): string {
  if (!unpriced) return formatObservationAmount(nano)
  return nano === 0 ? en.cost.unpriced : fill(en.cost.from, { cost: formatObservationAmount(nano) })
}

const tokenTotal = (tokens: ObservationTokens) =>
  tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output

const MICRO_RATES = {
  input: BigInt(observationRateToMicro(RATES.input)),
  cacheRead: BigInt(observationRateToMicro(RATES.cacheRead)),
  cacheWrite: BigInt(observationRateToMicro(RATES.cacheWrite)),
  output: BigInt(observationRateToMicro(RATES.output)),
}

/**
 * What one call of one model costs at `RATES`: tokens × micro-yuan per million ÷ 1000 nano-yuan,
 * rounded half up (domain/pricing.ts `modelCost`).
 */
function costAtRates(tokens: ObservationTokens): number {
  const product =
    BigInt(tokens.input) * MICRO_RATES.input +
    BigInt(tokens.cacheRead) * MICRO_RATES.cacheRead +
    BigInt(tokens.cacheWrite) * MICRO_RATES.cacheWrite +
    BigInt(tokens.output) * MICRO_RATES.output
  return Number((product + BigInt(500)) / BigInt(1000))
}

const sum = <T>(items: readonly T[], value: (item: T) => number) =>
  items.reduce((total, item) => total + value(item), 0)

/** Seven days up to a minute from now, buckets at UTC. */
function windowQuery(): string {
  const to = Date.now() + MINUTE
  return new URLSearchParams({
    from: String(to - 7 * DAY),
    to: String(to),
    tzOffset: '0',
  }).toString()
}

/** Every row of a breakdown and its "其余" row: what must add up to the totals. */
function partsOf(breakdown: ObservationBreakdown | undefined): ObservationMeasures[] {
  expect(breakdown, 'the breakdown is in the summary').toBeDefined()
  const { rows, rest } = breakdown!
  return [...rows.map((row) => row.measures), ...(rest === null ? [] : [rest.measures])]
}

// --- the browser -----------------------------------------------------------------------------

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
    const response = await route.fetch()
    const config = (await response.json()) as Record<string, unknown>
    await route.fulfill({ response, json: { ...config, language: 'en-US', theme } })
  })
}

/** A page of its own for another account (its context is closed by the caller). */
async function pageAs(browser: Browser, token: string): Promise<Page> {
  const context = await browser.newContext()
  const page = await context.newPage()
  await prime(page, 'light', token)
  return page
}

/**
 * How far anything reaches past the page's width. The app scrolls inside `.content`, not the
 * document, so the document never grows: both are measured, and a missing `.content` is itself
 * a failure (the probe must not pass by measuring nothing).
 */
const overflow = (page: Page) =>
  page.evaluate(() => {
    const content = document.querySelector<HTMLElement>('.content')
    if (content === null) return Number.POSITIVE_INFINITY
    return Math.max(
      content.scrollWidth - content.clientWidth,
      document.documentElement.scrollWidth - innerWidth,
    )
  })

const scopeBar = (page: Page) => page.getByRole('navigation', { name: en.scope.label, exact: true })
const aspectTab = (page: Page, name: string) =>
  page.getByRole('tablist', { name: en.aspect.label, exact: true }).getByRole('tab', {
    name,
    exact: true,
  })
const costTile = (page: Page) =>
  page.getByTestId('observation-tile-costNano').locator('.metric-tile__value')
const breakdownTable = (page: Page) =>
  page.getByTestId('observation-breakdown-table').getByRole('table')
/** A tile of one unit's own scope, by its name. */
const unitTile = (page: Page, label: string) =>
  page
    .getByTestId('observation-unit-tiles')
    .locator('.metric-tile')
    .filter({ has: page.locator('.metric-tile__label', { hasText: new RegExp(`^${label}$`) }) })
    .locator('.metric-tile__value')

/** The fields of the page's address that are given; null means "absent". */
async function expectAddress(page: Page, expected: Readonly<Record<string, string | null>>) {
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

/** Nothing on the aspect is still being computed. */
async function settled(page: Page) {
  const panel = page.getByRole('tabpanel')
  await expect(panel).toHaveAttribute('aria-busy', 'false')
  await expect(panel.getByTestId('loading-state')).toHaveCount(0)
}

/**
 * The next summary answer for a scope; register it before the click that asks for it, so the
 * numbers on screen are known to come from the scope asked for, not the one before.
 */
function summaryAnswer(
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

async function summaryOf(answer: Promise<PageResponse>): Promise<ObservationSummary> {
  const response = await answer
  expect(response.status()).toBe(200)
  return (await response.json()) as ObservationSummary
}

/** The index of a column of a table by its header text (a sortable header names its button). */
async function columnOf(table: Locator, label: string): Promise<number> {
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

const cellAt = (row: Locator, index: number) => row.locator(':scope > th, :scope > td').nth(index)

/** Picks an option of one of the page's `Select`s. */
async function choose(page: Page, combobox: Locator, option: string) {
  await combobox.click()
  await page.getByRole('listbox').getByRole('option', { name: option, exact: true }).click()
}

/** The labels a `Select` offers, read with its listbox open, then closed again. */
async function optionsOf(page: Page, combobox: Locator): Promise<string[]> {
  await combobox.click()
  const listbox = page.getByRole('listbox')
  await expect(listbox).toBeVisible()
  // The label only: the selected option also carries a check mark.
  const labels = await listbox.locator('[role="option"] .select__option-label').allInnerTexts()
  await page.keyboard.press('Escape')
  await expect(listbox).toHaveCount(0)
  return labels.map((label) => label.trim())
}

// --- the eight routes ---------------------------------------------------------------------------

test('the eight routes answer for the real tasks, scope "all" adds up, and a wrong unit is not found', async () => {
  const range = windowQuery()

  // scopes: the capabilities of each type with their units, and one capability's newest units.
  const scopes = await api<ObservationScopes>(`${OBSERVATION}/scopes?${range}`)
  expect(scopes.viewerScope).toBe('all')
  const capabilitiesOf = (type: string) =>
    scopes.types.find((entry) => entry.type === type)?.capabilities ?? []
  expect(capabilitiesOf('workflow').find((ref) => ref.id === workflow.id)).toMatchObject({
    name: workflow.name,
    units: 1,
    deleted: false,
  })
  expect(capabilitiesOf('workflow').find((ref) => ref.id === hinted.id)).toMatchObject({
    name: hinted.name,
    units: hinted.taskIds.length,
  })
  expect(capabilitiesOf('workgroup').find((ref) => ref.id === group.id)).toMatchObject({
    name: group.name,
    units: 1,
  })
  // No code host, so no digital employee has a case.
  expect(capabilitiesOf('digital-employee')).toEqual([])
  const oneFlow = await api<ObservationScopes>(
    `${OBSERVATION}/scopes?type=workflow&capability=${workflow.id}&${range}`,
  )
  expect(oneFlow.recentUnits?.map((unit) => [unit.id, unit.name, unit.status])).toEqual([
    [workflow.taskId, workflow.taskName, 'succeeded'],
  ])

  // summary of "all": the type rows add up to the totals, and each type to its capabilities —
  // sums of real money and tokens, of parts that differ, so a wrong part cannot pass.
  const all = await api<ObservationSummary>(`${OBSERVATION}/summary?${range}`)
  expect(all).toMatchObject({ grain: 'unit', viewerScope: 'all', scope: { type: null } })
  expect(all.totals.units).toBeGreaterThanOrEqual(3)
  expect(all.totals.costNano).toBeGreaterThan(0)
  expect(tokenTotal(all.totals.tokens)).toBeGreaterThan(0)
  const typeParts = partsOf(all.breakdowns.type)
  expect(sum(typeParts, (measures) => measures.costNano)).toBe(all.totals.costNano)
  expect(sum(typeParts, (measures) => tokenTotal(measures.tokens))).toBe(
    tokenTotal(all.totals.tokens),
  )
  const typeMeasures = (key: string) =>
    all.breakdowns.type?.rows.find((row) => row.key === key)?.measures
  for (const key of ['workflow', 'workgroup']) {
    expect(typeMeasures(key)?.costNano, `the cost of the ${key} row`).toBeGreaterThan(0)
    expect(tokenTotal(typeMeasures(key)!.tokens), `the tokens of the ${key} row`).toBeGreaterThan(0)
  }
  expect(typeMeasures('workflow')?.costNano).not.toBe(typeMeasures('workgroup')?.costNano)
  const flows = await api<ObservationSummary>(`${OBSERVATION}/summary?type=workflow&${range}`)
  const capabilityParts = partsOf(flows.breakdowns.capability)
  expect(sum(capabilityParts, (measures) => measures.units)).toBe(flows.totals.units)
  expect(sum(capabilityParts, (measures) => measures.costNano)).toBe(flows.totals.costNano)
  expect(sum(capabilityParts, (measures) => tokenTotal(measures.tokens))).toBe(
    tokenTotal(flows.totals.tokens),
  )
  // The observed flow, the reviewed flow and the hinted flow each spent, not all the same.
  const capabilityCosts = capabilityParts
    .map((measures) => measures.costNano)
    .filter((costNano) => costNano > 0)
  expect(capabilityCosts.length).toBeGreaterThanOrEqual(3)
  expect(new Set(capabilityCosts).size).toBeGreaterThanOrEqual(2)
  const workflowRow = all.breakdowns.type?.rows.find((row) => row.key === 'workflow')
  expect(workflowRow?.measures.units).toBe(flows.totals.units)
  expect(workflowRow?.measures.costNano).toBe(flows.totals.costNano)

  // summary of one workflow: its frozen definition draws the canvas; one stage executed once.
  const flow = await api<ObservationSummary>(
    `${OBSERVATION}/summary?type=workflow&capability=${workflow.id}&${range}`,
  )
  expect(flow).toMatchObject({
    grain: 'unit',
    runsAre: 'executions',
    scope: { type: 'workflow', capability: { id: workflow.id, name: workflow.name } },
    totals: {
      units: 1,
      statuses: { succeeded: 1, failed: 0, canceled: 0, interrupted: 0 },
      // Every call of it is priced.
      unpricedCalls: 0,
    },
  })
  expect(flow.totals.costNano).toBeGreaterThan(0)
  const detail = flow.capability as ProcessWorkflowSummary
  expect(detail.kind).toBe('workflow')
  expect(detail.definition?.nodes.map((node) => node.id)).toEqual(['input', 'explain', 'output'])
  const explain = flow.breakdowns.stage?.rows.find((row) => row.key === 'explain')
  expect(explain?.measures.runs).toMatchObject({ count: 1, failed: 0 })
  expect(flow.totals.lead?.p50).toBeGreaterThan(0)

  // summary of one workgroup: one round, the leader among the members; no versions to split at.
  const groupSummary = await api<ObservationSummary>(
    `${OBSERVATION}/summary?type=workgroup&capability=${group.id}&${range}`,
  )
  const groupDetail = groupSummary.capability as ProcessWorkgroupSummary
  expect(groupDetail).toMatchObject({ kind: 'workgroup', mode: 'leader_worker' })
  expect(groupDetail.rounds.map((round) => [round.round, round.units])).toEqual([[1, 1]])
  expect(groupDetail.members.map((member) => member.role)).toContain('leader')
  const split = await request(
    `${OBSERVATION}/summary?type=workgroup&capability=${group.id}&compare=version&split=1&${range}`,
  )
  expect(split.status).toBe(422)
  expect(await split.json()).toMatchObject({
    code: 'observation-unsupported',
    details: { reason: 'compare-version' },
  })

  // units: the workflow's one task.
  const units = await api<ObservationUnitPage>(
    `${OBSERVATION}/units?type=workflow&capability=${workflow.id}&${range}`,
  )
  expect(units.items.map((row) => [row.unitId, row.name, row.status])).toEqual([
    [workflow.taskId, workflow.taskName, 'succeeded'],
  ])

  // one unit: its whole course and its own calls — one call per runtime process. The stub reports
  // what the run used and its model has a price, so the call is priced exactly by that line, and
  // the unit's cost is what its calls cost.
  const unit = await api<ObservationUnitDetail>(`${OBSERVATION}/units/workflow/${workflow.taskId}`)
  expect(unit.unit).toMatchObject({
    unitId: workflow.taskId,
    taskId: workflow.taskId,
    type: 'workflow',
    status: 'succeeded',
  })
  expect(unit.timeline.find((stage) => stage.key === 'explain')?.runs).toHaveLength(1)
  const unitCalls = await api<ObservationCallPage>(
    `${OBSERVATION}/units/workflow/${workflow.taskId}/calls`,
  )
  expect(unitCalls.items).toHaveLength(unit.unit.calls)
  const ownCalls = unitCalls.items.filter((call) => call.purpose === 'task')
  expect(ownCalls).toHaveLength(1)
  const ownCall = ownCalls[0]!
  expect(ownCall).toMatchObject({
    nodeId: 'explain',
    stageKey: 'explain',
    attempt: 1,
    agentId: workflow.agentId,
    status: 'done',
    runtimeId: price.runtimeId,
    usageState: 'complete',
    costState: 'priced',
    cacheRead: 0,
    cacheWrite: 0,
  })
  expect(ownCall.endedAt).not.toBeNull()
  expect(ownCall.models.map((model) => model.model)).toEqual([price.model])
  expect(ownCall.input).toBeGreaterThan(0)
  expect(ownCall.output).toBeGreaterThan(0)
  expect(ownCall.costNano).toBe(costAtRates(ownCall))
  expect(unit.unit.costNano).toBe(sum(unitCalls.items, (call) => call.costNano))

  // calls of a part: only this agent, within the workflow.
  const agentCalls = await api<ObservationCallPage>(
    `${OBSERVATION}/calls?type=workflow&capability=${workflow.id}&onlyKind=agent&only=${encodeURIComponent(workflow.agentId)}&${range}`,
  )
  expect(agentCalls.items.map((call) => call.unit?.id)).toContain(workflow.taskId)
  expect(agentCalls.items.every((call) => call.agentId === workflow.agentId)).toBe(true)

  // live: the task left at its review is waited for; "right now" has no part of each run.
  const live = await api<ObservationLive>(`${OBSERVATION}/live`)
  expect(live.counts.waiting).toBeGreaterThanOrEqual(1)
  // A handful of units: no phase of "right now" was cut at its limit.
  expect(live.truncated).toEqual({ open: false, interrupted: false, alerts: false })
  expect(live.waiting.find((row) => row.unit.id === review.taskId)).toMatchObject({
    kind: 'review',
    capability: { id: review.workflowId, name: review.workflowName },
  })
  const livePart = await request(
    `${OBSERVATION}/live?type=workflow&capability=${workflow.id}&onlyKind=stage&only=explain`,
  )
  expect(livePart.status).toBe(422)
  expect(await livePart.json()).toMatchObject({
    code: 'observation-unsupported',
    details: { reason: 'live-part' },
  })

  // actual: what was spent inside the window, by the start of each call; seven days go by day.
  const actual = await api<ObservationActual>(`${OBSERVATION}/actual?${range}`)
  expect(actual.totals.calls).toBeGreaterThanOrEqual(1)
  expect(actual.totals.costNano).toBeGreaterThan(0)
  expect(actual.bucket).toBe('day')
  expect(actual.buckets.length).toBeGreaterThanOrEqual(1)
  expect(sum(actual.buckets, (bucket) => bucket.spend.costNano)).toBe(actual.totals.costNano)
  // Platform calls are counted by the time of each call already: no second basis for them.
  const platformActual = await request(`${OBSERVATION}/actual?type=platform&${range}`)
  expect(platformActual.status).toBe(422)
  expect(await platformActual.json()).toMatchObject({ code: 'observation-unsupported' })

  // A unit that does not exist, and a workflow task asked for as a workgroup unit.
  const missing = await request(`${OBSERVATION}/units/workflow/does-not-exist`)
  expect(missing.status).toBe(404)
  expect(await missing.json()).toMatchObject({ code: 'observation-not-found' })
  expect((await request(`${OBSERVATION}/units/workgroup/${workflow.taskId}`)).status).toBe(404)

  // The text theme analysis kept its path: no person wrote anything, so asking queues nothing.
  const window = Object.fromEntries(new URLSearchParams(range))
  const insightPath = `${OBSERVATION}/process/subjects/workflow/${workflow.id}/insight`
  const insightRange = new URLSearchParams({ from: window.from!, to: window.to! })
  expect(await api<ProcessInsightView>(`${insightPath}?${insightRange}`)).toMatchObject({
    schedule: 'manual',
    result: null,
    active: null,
    failure: null,
  })
  const asked = await request(insightPath, daemon.token, {
    from: Number(window.from),
    to: Number(window.to),
  })
  expect(asked.status).toBe(202)
  expect(await asked.json()).toEqual({ id: '', status: 'empty' })
})

// --- the four questions --------------------------------------------------------------------------

test('某个能力整体怎么样: the workflow editor leads to the capability overview, and its hint to the human aspect of the same scope and time', async ({
  page,
}) => {
  await prime(page)
  await page.goto(`${daemon.baseUrl}/workflows/${hinted.id}`)
  await page.getByTestId('workflow-more-actions').click()
  const actions = page.getByTestId('workflow-actions-dialog')
  await expect(actions).toBeVisible()
  await actions.getByTestId('workflow-observation-entry').click()
  await expectAddress(page, { aspect: 'overview', type: 'workflow', cap: hinted.id, unit: null })

  // 全部 › 工作流 › the workflow, with the way to the workflow's own page.
  const bar = scopeBar(page)
  const capability = bar.getByRole('combobox', {
    name: `${hinted.name}, ${en.scope.pick.capability}`,
  })
  await expect(bar.getByRole('button', { name: en.scope.all, exact: true })).toBeVisible()
  await expect(bar.getByRole('button', { name: en.scope.type.workflow, exact: true })).toBeVisible()
  await expect(capability).toBeVisible()
  await expect(
    bar.getByRole('link', { name: en.scope.open.workflow, exact: true }),
  ).toHaveAttribute('href', `/workflows/${hinted.id}`)
  await expect(page.getByRole('heading', { name: en.page.title, level: 1 })).toBeVisible()
  await expect(page.getByTestId('observation-tiles')).toBeVisible()
  await expect(page.getByTestId('observation-basis')).toHaveText(
    fill(en.page.basis.preset, { range: en.range['30d'], noun: en.scope.noun.task }),
  )
  await settled(page)

  await expect(page.getByTestId('observation-tile-leadP50')).toBeVisible()

  // The canvas is coloured by the overview's metric: the agent node, which executed, has a step,
  // and keeps one when coloured by another metric (nothing failed: a rate of 0 is still a value).
  const overview = page.getByTestId('observation-stage-overview')
  await expect(overview.getByRole('heading', { name: en.stages.title })).toBeVisible()
  const heated = overview.locator('.react-flow__node[data-id="agent_1"] [data-heat]')
  await expect(heated).toHaveCount(1)
  await overview
    .getByRole('radiogroup', { name: en.stages.colorBy, exact: true })
    .getByRole('radio', { name: en.metric.runFailureRate.label, exact: true })
    .click()
  await expect(heated).toHaveCount(1)

  // The last 7 days rather than the default 30: the hint's way out must keep the time range too.
  const week = summaryAnswer(page, { type: 'workflow', capability: hinted.id })
  await page
    .getByRole('radiogroup', { name: en.range.label, exact: true })
    .getByRole('radio', { name: en.range['7d'], exact: true })
    .click()
  await expectAddress(page, { aspect: 'overview', cap: hinted.id, range: '7d' })
  const summary = await summaryOf(week)
  await settled(page)

  // Five succeeded tasks that each waited on their review for most of their lead time: the hint
  // that waiting for people dominates fires, with the share the summary reports.
  const fired = summary.hints.find((hint) => hint.id === 'wait-dominant')
  expect(
    fired,
    `the hints of ${hinted.name}: ${summary.hints.map((hint) => hint.id).join(', ') || 'none'}`,
  ).toMatchObject({ aspect: 'human', gate: 'review', capability: null })
  const hint = page.getByTestId('observation-hints').locator('[data-hint="wait-dominant"]')
  await expect(hint.locator('.observation-agg__hint-title')).toHaveText(
    fill(en.hints.hint['wait-dominant'].title, {
      share: `${Math.round(Number(fired!.params.share) * 100)}%`,
    }),
  )
  await hint
    .getByRole('link', { name: fill(en.hints.go, { aspect: en.aspect.human }), exact: true })
    .click()

  // Its button leads to the human aspect of the same workflow over the same 7 days, with the kind
  // of gate it names selected.
  await expectAddress(page, {
    aspect: 'human',
    type: 'workflow',
    cap: hinted.id,
    unit: null,
    range: '7d',
    gate: 'review',
  })
  await expect(aspectTab(page, en.aspect.human)).toHaveAttribute('aria-selected', 'true')
  await expect(capability).toBeVisible()
  await expect(page.getByTestId('observation-basis')).toHaveText(
    fill(en.page.basis.preset, { range: en.range['7d'], noun: en.scope.noun.task }),
  )
  // Every one of its reviews was handled: nobody is being waited for now.
  await expect(
    page.getByTestId('observation-waiting').getByText(en.live.waitingEmpty, { exact: true }),
  ).toBeVisible()

  // The text theme analysis of one capability lives on its human aspect; nobody wrote anything.
  const themes = page.getByTestId('observation-themes')
  await expect(themes.getByText(en.themes.never, { exact: true })).toBeVisible()
  const asked = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
        `${OBSERVATION}/process/subjects/workflow/${hinted.id}/insight` &&
      response.request().method() === 'POST',
  )
  await themes.getByRole('button', { name: en.themes.run, exact: true }).click()
  expect((await asked).status()).toBe(202)
  await expect(themes.getByText(en.themes.nothing, { exact: true })).toBeVisible()
})

test('某个任务怎么回事: the task page leads to its whole course, its cost and its calls', async ({
  page,
}) => {
  const detail = await api<ObservationUnitDetail>(
    `${OBSERVATION}/units/workflow/${workflow.taskId}`,
  )
  const ownCall = (
    await api<ObservationCallPage>(`${OBSERVATION}/units/workflow/${workflow.taskId}/calls`)
  ).items.find((call) => call.purpose === 'task')
  expect(ownCall, "the agent node's call").toBeDefined()
  // The fixture's rates put the cost above ¥1 with digits below the fen, where an amount added up
  // over calls and the cost of one call are written differently.
  expect(ownCall!.costNano, 'the call costs more than ¥1').toBeGreaterThan(YUAN)
  expect(
    formatObservationAmount(ownCall!.costNano),
    'RATES leave digits below the fen in this cost',
  ).not.toBe(formatObservationCny(ownCall!.costNano))
  await prime(page)
  await page.goto(`${daemon.baseUrl}/tasks/${workflow.taskId}`)
  await page.getByTestId('task-observation-entry').click()
  await expectAddress(page, { aspect: 'overview', type: 'workflow', unit: workflow.taskId })

  // The facts row, and the way back to the task page; one unit has no time range.
  const facts = page.getByTestId('observation-unit-facts')
  await expect(facts.getByRole('heading', { name: en.unit.facts.title })).toBeVisible()
  await expect(facts.locator('dt')).toHaveText([
    en.unit.facts.status,
    en.unit.facts.origin,
    en.unit.facts.owner,
    en.unit.facts.started,
    en.unit.facts.ended,
    en.unit.facts.version,
    en.unit.facts.firstPass,
  ])
  await expect(facts.getByRole('link', { name: en.unit.openTask, exact: true })).toHaveAttribute(
    'href',
    `/tasks/${workflow.taskId}`,
  )
  await expect(page.getByTestId('observation-time-row')).toHaveText(
    fill(en.page.basis.unit, { noun: en.scope.one.task }),
  )
  await expect(
    scopeBar(page).getByRole('combobox', {
      name: `${workflow.taskName}, ${fill(en.scope.pick.unit, { noun: en.scope.one.task })}`,
    }),
  ).toBeVisible()

  // 全过程: one row per stage, and the same segments as a table.
  const timeline = page.getByTestId('observation-unit-timeline')
  const lanes = timeline.getByRole('table', { name: en.unit.timeline.title, exact: true })
  await expect(lanes.locator('tbody tr')).toHaveCount(detail.timeline.length)
  await expect(lanes.getByRole('rowheader', { name: workflow.stageName })).toBeVisible()
  await timeline.getByText('Show data table', { exact: true }).click()
  const segments = timeline.getByRole('table', {
    name: `${en.unit.timeline.title} (data table)`,
    exact: true,
  })
  await expect(segments.locator('tbody tr')).toHaveCount(
    sum(detail.timeline, (stage) => stage.runs.length + stage.waits.length),
  )

  // 成本: the cost tile is the unit's own cost as the API reports it, to the fen.
  await aspectTab(page, en.aspect.cost).click()
  await expectAddress(page, { aspect: 'cost', type: 'workflow', unit: workflow.taskId })
  expect(detail.unit.costNano).toBeGreaterThan(0)
  await expect(unitTile(page, en.unit.tile.cost)).toHaveText(
    priced(detail.unit.costNano, detail.unit.unpriced),
  )

  // 明细: one row per call of its own; the cost of one call is exact, not rounded to the fen.
  await aspectTab(page, en.aspect.records).click()
  await expectAddress(page, { aspect: 'records', type: 'workflow', unit: workflow.taskId })
  const calls = page.getByRole('table', { name: en.records.calls.title, exact: true })
  await expect(calls.locator('tbody tr')).toHaveCount(detail.unit.calls)
  await expect(calls.locator(`tbody tr[data-call="${ownCall!.id}"] > td`).last()).toHaveText(
    formatObservationCny(ownCall!.costNano),
  )
  // The agent node's call names its execution, taken from the node run.
  await expect(
    calls.getByText(fill(en.records.calls.attempt, { n: 1 }), { exact: true }).first(),
  ).toBeVisible()
  await expect(
    page.getByTestId('observation-calls').getByText(en.records.calls.ownOnly, { exact: true }),
  ).toBeVisible()
})

test('钱花在哪: Everything › Cost drilled type › capability › stage, every clicked row is the next tile and every total is the tile', async ({
  page,
}) => {
  await prime(page)
  await page.goto(`${daemon.baseUrl}/tasks`)
  const everything = summaryAnswer(page, {})
  await page.getByTestId('shell-navigation-desktop').locator('a[href="/observability"]').click()
  await expectAddress(page, { aspect: 'overview', type: null, cap: null })
  await expect(scopeBar(page).locator('li[aria-current="location"]')).toHaveText(en.scope.all)
  const all = await summaryOf(everything)
  // The actual spend is asked for by the cost aspect only, so its first answer follows this click.
  const spentAnswer = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      url.pathname === `${OBSERVATION}/actual` &&
      response.request().method() === 'GET' &&
      url.searchParams.get('type') === null
    )
  })
  await aspectTab(page, en.aspect.cost).click()
  await expectAddress(page, { aspect: 'cost', type: null })
  await settled(page)

  /**
   * The tile and the totals row of a level, both equal to the summary that was answered — real
   * money at every level, so neither can pass by showing ¥0.00 twice.
   */
  const level = async (summary: ObservationSummary, dimension: string | null) => {
    expect(summary.totals.costNano, 'the cost of the scope').toBeGreaterThan(0)
    expect(tokenTotal(summary.totals.tokens), 'the tokens of the scope').toBeGreaterThan(0)
    const expected = priced(summary.totals.costNano, summary.totals.unpricedCalls > 0)
    await expect(costTile(page)).toHaveText(expected)
    if (dimension !== null)
      await expect(
        page.getByTestId('observation-breakdown').getByRole('heading', {
          name: fill(en.breakdown.title, { dimension }),
          exact: true,
        }),
      ).toBeVisible()
    const table = breakdownTable(page)
    const cost = await columnOf(table, en.metric.costNano.label)
    await expect(cellAt(table.locator('tfoot tr[data-row="total"]'), cost)).toHaveText(expected)
    return { table, cost }
  }
  /** Clicks a row's link and returns the next level's summary, after its tile shows the row. */
  const drill = async (
    at: { table: Locator; cost: number },
    row: Locator,
    link: Locator,
    next: Parameters<typeof summaryAnswer>[1],
  ) => {
    const clicked = (await cellAt(row, at.cost).innerText()).trim()
    const answer = summaryAnswer(page, next)
    await link.click()
    const summary = await summaryOf(answer)
    await settled(page)
    await expect(costTile(page)).toHaveText(clicked)
    return summary
  }

  // 全部 › 成本, by capability type; the actual spend by call time is its own card.
  await expect(
    page.getByTestId('observation-breakdown').getByRole('heading', {
      name: fill(en.breakdown.title, { dimension: en.dimension.type }),
    }),
  ).toBeVisible()
  await expect(page.getByRole('heading', { name: en.actual.title, exact: true })).toBeVisible()
  const spentResponse = await spentAnswer
  expect(spentResponse.status()).toBe(200)
  const spent = (await spentResponse.json()) as ObservationActual
  expect(spent.totals.costNano).toBeGreaterThan(0)
  await expect(
    page.getByTestId('observation-actual-cost').locator('.metric-tile__value'),
  ).toHaveText(priced(spent.totals.costNano, spent.totals.unpricedCalls > 0))
  const top = await level(all, en.dimension.type)
  // Each type row is the API's, and the two types spent differently: had the page put one type's
  // money on the other's row, it would show.
  const typeRows = all.breakdowns.type?.rows ?? []
  for (const key of ['workflow', 'workgroup']) {
    const measures = typeRows.find((row) => row.key === key)?.measures
    expect(measures?.costNano, `the cost of the ${key} row`).toBeGreaterThan(0)
    await expect(cellAt(top.table.locator(`tbody tr[data-row="${key}"]`), top.cost)).toHaveText(
      priced(measures!.costNano, measures!.unpricedCalls > 0),
    )
  }
  expect(typeRows.find((row) => row.key === 'workflow')?.measures.costNano).not.toBe(
    typeRows.find((row) => row.key === 'workgroup')?.measures.costNano,
  )
  const typeRow = top.table.locator('tbody tr[data-row="workflow"]')
  const flows = await drill(
    top,
    typeRow,
    typeRow.getByRole('link', { name: en.scope.type.workflow, exact: true }),
    { type: 'workflow' },
  )
  await expectAddress(page, { aspect: 'cost', type: 'workflow', cap: null })

  // 工作流 › by capability: rows that spent, and not all the same.
  const byCapability = await level(flows, en.dimension.capability)
  const capabilityCosts = (flows.breakdowns.capability?.rows ?? [])
    .map((row) => row.measures.costNano)
    .filter((costNano) => costNano > 0)
  expect(new Set(capabilityCosts).size).toBeGreaterThanOrEqual(2)
  const capabilityRow = byCapability.table
    .locator('tbody tr')
    .filter({ has: page.getByRole('link', { name: workflow.name, exact: true }) })
  const one = await drill(
    byCapability,
    capabilityRow,
    capabilityRow.getByRole('link', { name: workflow.name, exact: true }),
    { type: 'workflow', capability: workflow.id },
  )
  await expectAddress(page, { aspect: 'cost', type: 'workflow', cap: workflow.id })

  // The workflow › by stage (its nodes).
  await choose(
    page,
    page.getByTestId('observation-breakdown').getByRole('combobox', { name: en.dimension.pick }),
    en.dimension.stageOf.workflow,
  )
  await expectAddress(page, { aspect: 'cost', cap: workflow.id, by: 'stage' })
  const byStage = await level(one, en.dimension.stageOf.workflow)
  const stageRow = byStage.table.locator('tbody tr[data-row="explain"]')
  const stage = await drill(byStage, stageRow, stageRow.getByRole('link').first(), {
    type: 'workflow',
    capability: workflow.id,
    onlyKind: 'stage',
    only: 'explain',
  })
  await expectAddress(page, { aspect: 'cost', cap: workflow.id, only: 'stage:explain' })
  expect(stage.grain).toBe('part')

  // Only this stage, by agent: the totals row is still the tile.
  await choose(
    page,
    page.getByTestId('observation-breakdown').getByRole('combobox', { name: en.dimension.pick }),
    en.dimension.agent,
  )
  await expectAddress(page, { only: 'stage:explain', by: 'agent' })
  await level(stage, en.dimension.agent)
})

test('人卡在哪: Everything › Human steps lists the waiting review, leads to its human aspect, and "Handle it" opens the review', async ({
  page,
}) => {
  await prime(page)
  await page.goto(`${daemon.baseUrl}/observability`)
  await settled(page)
  await aspectTab(page, en.aspect.human).click()
  await expectAddress(page, { aspect: 'human', type: null })
  await expect(page.getByTestId('observation-note-own')).toHaveCount(0)

  // 现在在等谁: the task, its capability, the kind of gate, and — for a viewer of every task — a name.
  const waiting = page
    .getByTestId('observation-waiting')
    .getByRole('table', { name: en.live.waitingTitle, exact: true })
  const row = waiting
    .locator('tbody tr')
    .filter({ has: page.getByRole('link', { name: review.taskName, exact: true }) })
  await expect(row).toHaveCount(1)
  await expect(row.locator('td').nth(0)).toHaveText(review.workflowName)
  await expect(row.locator('td').nth(2)).toContainText(en.gate.review)
  await expect(row.locator('td').nth(4)).not.toHaveText(en.live.members)
  await expect(row.locator('td').nth(4)).not.toHaveText('')

  // A viewer of every task may break the human aspect down by kind of gate, handler and starter.
  const by = await optionsOf(
    page,
    page.getByTestId('observation-breakdown').getByRole('combobox', { name: en.dimension.pick }),
  )
  expect(by).toEqual(
    expect.arrayContaining([en.dimension.gate, en.dimension.handler, en.dimension.owner]),
  )

  await row.getByRole('link', { name: review.taskName, exact: true }).click()
  await expectAddress(page, {
    aspect: 'human',
    type: 'workflow',
    cap: review.workflowId,
    unit: review.taskId,
  })
  const rounds = page.getByTestId('observation-unit-gate-rounds')
  await expect(rounds.getByRole('heading', { name: en.unit.gateRounds.title })).toBeVisible()
  const open = rounds.locator('tbody tr').filter({ hasText: en.unit.gateRounds.waiting })
  await expect(open).toHaveCount(1)
  await expect(open.locator('td').first()).toHaveText(en.gate.review)
  await open.getByRole('link', { name: en.unit.gateRounds.handle, exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/reviews/${escapeRegExp(review.nodeRunId)}$`))
})

// --- time -----------------------------------------------------------------------------------------

test('a custom time range is applied, an end before the start is refused in the row, and a preset brings the default back', async ({
  page,
}) => {
  await prime(page)
  await page.goto(`${daemon.baseUrl}/observability`)
  await settled(page)
  const time = page.getByRole('radiogroup', { name: en.range.label, exact: true })
  await time.getByRole('radio', { name: en.range.custom, exact: true }).click()
  const from = page.getByTestId('observation-range-from')
  const to = page.getByTestId('observation-range-to')
  await expect(from).toBeVisible()

  // The browser's own local time, to the minute, as a `datetime-local` field takes it.
  const typed = await page.evaluate(() => {
    const local = (at: number) => {
      const date = new Date(at)
      const two = (value: number) => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(
        date.getHours(),
      )}:${two(date.getMinutes())}`
    }
    const now = Date.now()
    return {
      from: local(now - 3 * 86_400_000),
      to: local(now - 3_600_000),
      beforeFrom: local(now - 4 * 86_400_000),
    }
  })
  await from.fill(typed.from)
  await to.fill(typed.to)
  await page.getByRole('button', { name: en.range.apply, exact: true }).click()

  // The address carries both ends; the basis sentence names them as the page writes a time.
  const shown = await page.evaluate(
    ({ start, end }) => {
      const options = {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      } as const
      const at = (text: string) => new Date(text).getTime()
      return {
        from: at(start),
        to: at(end),
        fromText: new Date(at(start)).toLocaleString('en-US', options),
        toText: new Date(at(end)).toLocaleString('en-US', options),
      }
    },
    { start: typed.from, end: typed.to },
  )
  const custom = { range: 'custom', from: String(shown.from), to: String(shown.to) }
  await expectAddress(page, custom)
  await expect(page.getByTestId('observation-basis')).toHaveText(
    fill(en.page.basis.custom, {
      from: shown.fromText,
      to: shown.toText,
      noun: en.scope.noun.both,
    }),
  )
  await settled(page)

  // An end before the start is said in the row; the range on screen stays as it was.
  await to.fill(typed.beforeFrom)
  await page.getByRole('button', { name: en.range.apply, exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: en.range.error.order })).toBeVisible()
  await expectAddress(page, custom)

  // A preset drops both ends.
  await time.getByRole('radio', { name: en.range['7d'], exact: true }).click()
  await expectAddress(page, { range: '7d', from: null, to: null })
  await expect(page.getByTestId('observation-basis')).toHaveText(
    fill(en.page.basis.preset, { range: en.range['7d'], noun: en.scope.noun.both }),
  )
  await expect(page.getByTestId('observation-range-from')).toHaveCount(0)
})

// --- the other entries --------------------------------------------------------------------------

test('the agent page lands on Everything with only that agent; the node drawer lands on the task, only that stage, its records', async ({
  page,
}) => {
  await prime(page)

  // Agent page → 全部, 只看 this agent, 概况.
  await page.goto(`${daemon.baseUrl}/agents/${workflow.agentId}`)
  await page.getByTestId('agent-observation-entry').click()
  await expectAddress(page, {
    aspect: 'overview',
    type: null,
    only: `agent:${workflow.agentId}`,
  })
  const bar = scopeBar(page)
  await expect(bar.locator('li[aria-current="location"]')).toHaveText(en.scope.all)
  await expect(
    bar.getByText(fill(en.only.chip, { dimension: en.dimension.agent, name: workflow.agentName }), {
      exact: true,
    }),
  ).toBeVisible()
  await expect(
    bar.getByRole('button', { name: fill(en.only.clear, { name: workflow.agentName }) }),
  ).toBeVisible()
  await expect(aspectTab(page, en.aspect.overview)).toHaveAttribute('aria-selected', 'true')
  // A part of each run: its own tiles, "right now" is not shown.
  await expect(page.getByTestId('observation-tile-runs')).toBeVisible()
  await expect(page.getByTestId('observation-live')).toHaveCount(0)

  // Node drawer of the task page, statistics tab → this task, 只看 this stage, 明细.
  await page.goto(`${daemon.baseUrl}/tasks/${workflow.taskId}`)
  const node = page.locator('.canvas-node--agent').first()
  await expect(node).toBeVisible()
  await node.click()
  await page
    .locator('.tabs--inspector')
    .getByRole('tab', { name: /^Stats/ })
    .click()
  await page.getByTestId('node-drawer-observation-entry').click()
  await expectAddress(page, {
    aspect: 'records',
    type: 'workflow',
    unit: workflow.taskId,
    only: 'stage:explain',
  })
  await expect(aspectTab(page, en.aspect.records)).toHaveAttribute('aria-selected', 'true')
  await expect(
    bar.getByText(
      new RegExp(
        `^${escapeRegExp(fill(en.only.chip, { dimension: en.dimension.stageOf.workflow, name: '' }))}`,
      ),
    ),
  ).toBeVisible()
  await expect(bar.getByRole('button', { name: /^Clear only / })).toBeVisible()
  const calls = page.getByRole('table', { name: en.records.calls.title, exact: true })
  await expect(calls.locator('tbody tr')).not.toHaveCount(0)
})

test('the workgroup page leads to its overview with its mode, members and rounds, comparing periods only', async ({
  page,
}) => {
  await prime(page)
  await page.goto(`${daemon.baseUrl}/workgroups/${group.id}`)
  await page.getByTestId('workgroup-more-actions').click()
  const actions = page.getByTestId('workgroup-actions-dialog')
  await expect(actions).toBeVisible()
  await actions.getByTestId('workgroup-observation-entry').click()
  await expectAddress(page, { aspect: 'overview', type: 'workgroup', cap: group.id })
  await expect(
    scopeBar(page).getByRole('link', { name: en.scope.open.workgroup, exact: true }),
  ).toHaveAttribute('href', `/workgroups/${group.id}`)

  // One workgroup: its mode above the tiles, its members as the stage overview.
  await expect(
    page.getByText(fill(en.typeFacts.modeNote, { mode: en.mode.leader_worker }), { exact: true }),
  ).toBeVisible()
  const members = page
    .getByTestId('observation-stage-overview')
    .getByRole('table', { name: en.stages.title, exact: true })
  await expect(members.getByRole('cell', { name: new RegExp(`^${en.member.leader}`) })).toHaveCount(
    1,
  )
  // A workgroup compares periods only: it has no versions to split at.
  const compare = page.getByRole('radiogroup', { name: en.compare.label, exact: true })
  await expect(compare.getByRole('radio', { name: en.compare.period, exact: true })).toBeVisible()
  await expect(compare.getByRole('radio', { name: en.compare.version, exact: true })).toHaveCount(0)

  // 效率: the rounds of the leader.
  await aspectTab(page, en.aspect.time).click()
  await expectAddress(page, { aspect: 'time', type: 'workgroup', cap: group.id })
  const rounds = page.getByTestId('observation-rounds')
  await expect(
    rounds
      .getByRole('table', { name: en.rounds.title, exact: true })
      .getByRole('rowheader', { name: fill(en.rounds.round, { round: 1 }), exact: true }),
  ).toBeVisible()

  // 成本: the coordination cost of one workgroup.
  await aspectTab(page, en.aspect.cost).click()
  await expectAddress(page, { aspect: 'cost', type: 'workgroup', cap: group.id })
  await expect(
    page
      .getByTestId('observation-type-facts')
      .getByText(en.metric.coordination.label, { exact: true }),
  ).toBeVisible()

  // The workgroup type: the capabilities carry their mode.
  await scopeBar(page).getByRole('button', { name: en.scope.type.workgroup, exact: true }).click()
  await expectAddress(page, { aspect: 'cost', type: 'workgroup', cap: null })
  await aspectTab(page, en.aspect.overview).click()
  await settled(page)
  const groupRow = breakdownTable(page)
    .locator('tbody tr')
    .filter({ has: page.getByRole('link', { name: group.name, exact: true }) })
  await expect(groupRow).toContainText(en.mode.leader_worker)
})

test('old addresses land on Everything › Overview without an error', async ({ page }) => {
  await prime(page)
  for (const old of [
    `tab=tasks&task=${workflow.taskId}`,
    `tab=process&kind=workflow&subject=${workflow.id}`,
  ]) {
    await page.goto(`${daemon.baseUrl}/observability?${old}`)
    await expect(aspectTab(page, en.aspect.overview)).toHaveAttribute('aria-selected', 'true')
    const bar = scopeBar(page)
    await expect(bar.locator('li[aria-current="location"]')).toHaveText(en.scope.all)
    await expect(bar.getByRole('button', { name: en.scope.type.workflow })).toHaveCount(0)
    await expect(page.getByTestId('observation-tiles')).toBeVisible()
    await expect(page.getByTestId('observation-basis')).toHaveText(
      fill(en.page.basis.preset, { range: en.range['30d'], noun: en.scope.noun.both }),
    )
    await expect(page.getByTestId('observation-not-found')).toHaveCount(0)
    await expect(page.getByTestId('observation-unit-not-found')).toHaveCount(0)
  }
})

// --- a digital employee ---------------------------------------------------------------------------

interface EmployeeType {
  readonly authoringManifest: {
    readonly lifecycleRegions: readonly {
      readonly regionId: string
      readonly label: { readonly 'zh-CN': string; readonly 'en-US': string }
      readonly order: number
      readonly responsibilityLanes: readonly {
        readonly laneId: string
        readonly label: { readonly 'zh-CN': string; readonly 'en-US': string }
        readonly order: number
        readonly kind: 'spine' | 'branch'
      }[]
    }[]
    readonly workItems: readonly {
      readonly workItemRef: string
      readonly regionId: string
      readonly responsibilityLaneId: string | null
      readonly order: number
      readonly label: { readonly 'zh-CN': string; readonly 'en-US': string }
      readonly nodeKind: 'business-tool' | 'system' | 'collaboration'
    }[]
  }
}

const EMPLOYEE = 'employee-fixture'
const EMPLOYEE_NAME = 'Fixture employee'

const stat = (p50: number | null, n = 4): ProcessStat => ({
  n: p50 === null ? 0 : n,
  p50,
  p90: p50 === null ? null : p50 * 2,
  mean: p50,
})

/** Measures of whole assignments: eight of them, ¥328, 3.2M tokens. */
function measures(over: Partial<ObservationMeasures> = {}): ObservationMeasures {
  return {
    units: 8,
    statuses: { succeeded: 6, failed: 1, canceled: 0, interrupted: 0, active: 1 },
    tokens: { input: 2_000_000, cacheRead: 600_000, cacheWrite: 100_000, output: 500_000 },
    costNano: 328 * YUAN,
    calls: 40,
    endedCalls: 39,
    failedCalls: 1,
    incompleteCalls: 0,
    unpricedCalls: 0,
    perUnit: { sample: 7, tokens: 2_800_000, costNano: 287 * YUAN },
    lead: stat(26 * HOUR),
    time: {
      sample: 5,
      leadMs: 130 * HOUR,
      autoMs: 40 * HOUR,
      waitMs: 60 * HOUR,
      otherMs: 30 * HOUR,
      waits: [{ kind: 'review', ms: 60 * HOUR }],
    },
    firstPass: { sample: 6, passed: 3 },
    interventions: { sample: 7, gates: 9, manualRetries: 0, operations: 1 },
    causes: PROCESS_CAUSE_GROUPS.map((cause) => ({
      cause,
      tokens: cause === 'first' ? 3_200_000 : 0,
      costNano: cause === 'first' ? 328 * YUAN : 0,
      runs: cause === 'first' ? 30 : 0,
      activeMs: cause === 'first' ? 40 * HOUR : 0,
    })),
    system: [],
    runs: { count: 30, ended: 29, failed: 1, retries: 2, interrupted: 0 },
    runMs: { ...stat(20 * MINUTE), total: 40 * HOUR },
    failureCodes: [],
    gates: [
      {
        kind: 'review',
        rounds: 9,
        waitMs: stat(2 * HOUR),
        waitTotalMs: 60 * HOUR,
        judged: 9,
        rejected: 2,
      },
    ],
    gateWaitMs: { ...stat(2 * HOUR), total: 60 * HOUR },
    review: { firstRounds: 6, firstPassed: 4 },
    clarify: null,
    stability: { recoveries: 0, manualRetries: 0, limitCancellations: 0, repairs: 0 },
    ...over,
  }
}

/** One answer in the shape of the shared contract, over the work items of the daemon's own type. */
function employeeSummary(
  type: EmployeeType,
  typeRef: { typeId: string; revision: number },
): ObservationSummary {
  const items = type.authoringManifest.workItems.slice(0, 5)
  const now = Date.now()
  const note = {
    units: 8,
    partial: false,
    unitLimit: 2_000,
    unitsWithoutUsage: 0,
    unitsWithoutRuntime: 0,
    runsWithoutCause: 0,
    usageLowerBound: false,
    unpriced: false,
  }
  const compared = (value: number | null) => ({ value, baseline: null })
  const capability: ProcessEmployeeSummary = {
    asOf: now,
    from: now - 30 * DAY,
    to: now,
    scope: 'all',
    kind: 'digital-employee',
    subjectId: EMPLOYEE,
    subjectName: EMPLOYEE_NAME,
    note,
    identities: [],
    compare: { mode: 'off', split: null, baselineUnits: 0 },
    counts: { total: 8, succeeded: 6, failed: 1, canceled: 0, interrupted: 0, active: 1 },
    time: { sampleUnits: 0, leadMs: null, autoMs: 0, waits: [], otherMs: 0 },
    causes: [],
    systemWork: [],
    interventions: { gates: [], manualRetriesPerUnit: 0, operationsPerUnit: 0 },
    trend: [],
    stability: {
      failureCodes: [],
      autoRetries: 2,
      interruptions: 0,
      recoveries: 0,
      manualRetries: 0,
      limitCancellations: 0,
      operations: 0,
    },
    hints: [],
    revisions: [{ revision: typeRef.revision, units: 8 }],
    metrics: {
      units: compared(8),
      successRate: compared(0.86),
      leadP50: compared(26 * HOUR),
      leadP90: compared(60 * HOUR),
      tokensPerUnit: compared(2_800_000),
      costNanoPerUnit: compared(41 * YUAN),
      firstPassRate: compared(0.5),
      mergeRate: compared(0.71),
      blockedRate: compared(0.14),
    },
    typeId: typeRef.typeId,
    typeRevision: typeRef.revision,
    employeeTypeRef: { typeId: typeRef.typeId, revision: typeRef.revision },
    outcomes: { merged: 5, noChange: 1, otherFinished: 0, failed: 1 },
    cycle: {
      sampleUnits: 5,
      beforeBoundaryMs: 3 * HOUR,
      afterBoundaryMs: 22 * HOUR,
      waitMs: 4 * HOUR,
      boundaryKey: items[0]!.workItemRef,
    },
    firstPassApplicable: true,
    regions: type.authoringManifest.lifecycleRegions.map((region) => ({
      regionId: region.regionId,
      label: region.label,
      order: region.order,
      lanes: region.responsibilityLanes.map((lane) => ({
        laneId: lane.laneId,
        label: lane.label,
        order: lane.order,
        kind: lane.kind,
      })),
    })),
    workItems: items.map((item, index) => ({
      key: item.workItemRef,
      label: item.label,
      kind: item.nodeKind === 'system' ? 'work-item-system' : 'work-item-tool',
      regionId: item.regionId,
      laneId: item.responsibilityLaneId,
      order: item.order,
      rework: false,
      units: 8,
      roundsPerUnit: 1 + index / 2,
      roundMs: stat((index + 1) * 10 * MINUTE),
      attemptsPerRound: 1,
      tokensPerUnit: (index + 1) * 400_000,
      failureRate: index / 20,
      autoRetryRate: 0,
      gateRoundsPerUnit: null,
      gateWaitMsPerUnit: null,
    })),
    review: null,
    feedbackPerUnit: 3.5,
    approvals: { perUnit: null, waitMs: stat(null) },
    blocked: {
      units: 1,
      perUnit: 0.1,
      durationMs: stat(2 * HOUR),
      resumes: 1,
      terminations: 0,
      current: [],
    },
  }
  return {
    asOf: now,
    scope: {
      type: 'digital-employee',
      capability: { type: 'digital-employee', id: EMPLOYEE, name: EMPLOYEE_NAME, deleted: false },
      unit: null,
      only: null,
    },
    viewerScope: 'all',
    identities: [],
    from: now - 30 * DAY,
    to: now,
    note,
    grain: 'unit',
    runsAre: 'executions',
    notApplicable: {},
    totals: measures(),
    baseline: null,
    compare: { mode: 'off', split: null, baselineUnits: 0 },
    trend: { bucket: 'week', points: [] },
    breakdowns: {
      // Five work items whose review sends back 0, 1, … 4 of 4 rounds: the quality aspect colours
      // the duty map by that rate, so the five take the five steps, lowest to highest.
      stage: {
        dimension: 'stage',
        rows: items.map((item, index) => ({
          key: item.workItemRef,
          label: item.label,
          sub: null,
          drill: true,
          stage: {
            kind: item.nodeKind === 'system' ? 'work-item-system' : 'work-item-tool',
            parentKey: null,
            order: index,
            removed: false,
          },
          measures: measures({
            statuses: null,
            perUnit: null,
            lead: null,
            time: null,
            firstPass: null,
            interventions: null,
            review: null,
            clarify: null,
            stability: null,
            gates: [
              {
                kind: 'review',
                rounds: 4,
                waitMs: stat(HOUR),
                waitTotalMs: 4 * HOUR,
                judged: 4,
                rejected: index,
              },
            ],
          }),
        })),
        rest: null,
        countsAdditive: true,
      },
    },
    gates: {
      review: null,
      clarify: null,
      mindmap: null,
      completion: null,
      planConfirm: null,
      people: [],
    },
    capability,
    invoked: null,
    hints: [],
    resolvedAlerts: [],
    revisions: [{ revision: typeRef.revision, units: 8 }],
  }
}

test("a digital employee's quality: the outcome split, the type's own duty map coloured step by step, and the work-item rows", async ({
  page,
}) => {
  const [typeId, revision] = decodeURIComponent(DEVELOPMENT_TYPE_PATH).split('@') as [
    string,
    string,
  ]
  const type = await api<EmployeeType>(`/api/digital-employee-types/${DEVELOPMENT_TYPE_PATH}`)
  expect(type.authoringManifest.workItems.length).toBeGreaterThanOrEqual(5)
  const summary = employeeSummary(type, { typeId, revision: Number(revision) })
  const items = type.authoringManifest.workItems.slice(0, 5)

  for (const theme of ['light', 'dark'] as const) {
    await prime(page, theme)
    // Only the summary comes from this file; the employee type and everything else is the daemon's.
    // It answers for the window the page asked for, as the daemon does: the page shows an answer
    // only for the window it asked for (never another range's numbers under this range's label).
    await page.route(
      (url) =>
        url.pathname === `${OBSERVATION}/summary` &&
        url.searchParams.get('type') === 'digital-employee' &&
        url.searchParams.get('capability') === EMPLOYEE,
      (route) => {
        const asked = new URL(route.request().url()).searchParams
        return route.fulfill({
          json: { ...summary, from: Number(asked.get('from')), to: Number(asked.get('to')) },
        })
      },
    )
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await page.goto(
        `${daemon.baseUrl}/observability?aspect=quality&type=digital-employee&cap=${EMPLOYEE}`,
      )
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      const bar = scopeBar(page)
      await expect(
        bar.getByRole('combobox', { name: `${EMPLOYEE_NAME}, ${en.scope.pick.capability}` }),
      ).toBeVisible()
      await expect(
        bar.getByRole('link', { name: en.scope.open['digital-employee'], exact: true }),
      ).toHaveAttribute('href', new RegExp(`/digital-employees/${typeId}(%40|@)${revision}$`))

      // The merge rate in place of the review rates, and how the assignments ended.
      await expect(page.getByTestId('observation-tile-merge-rate')).toBeVisible()
      await expect(page.getByRole('group', { name: en.split.outcome.title })).toBeVisible()

      // The duty map is the type's own; five distinct values take the five steps.
      const map = page.getByTestId('observation-stage-overview')
      await expect(map.locator('[data-work-item-ref][data-heat]').first()).toBeVisible()
      const steps = await Promise.all(
        items.map((item) =>
          map
            .locator(`[data-work-item-ref="${item.workItemRef}"]`)
            .first()
            .getAttribute('data-heat'),
        ),
      )
      expect(steps).toEqual(['1', '2', '3', '4', '5'])
      const scale = map.getByTestId('observation-stage-heat-scale')
      await expect(
        scale.getByText(fill(en.stages.heat.low, { value: '0%' }), { exact: true }),
      ).toBeVisible()
      await expect(
        scale.getByText(fill(en.stages.heat.high, { value: '100%' }), { exact: true }),
      ).toBeVisible()

      // "按工作项看": one row per work item, by the type's own names.
      await expect(
        page.getByTestId('observation-breakdown').getByRole('heading', {
          name: fill(en.breakdown.title, { dimension: en.dimension.stageOf['digital-employee'] }),
          exact: true,
        }),
      ).toBeVisible()
      await expect(breakdownTable(page).locator('tbody th')).toHaveText(
        items.map((item) => item.label['en-US']),
      )
      // The page scrolls only vertically; the duty map and the tables scroll in their own frames.
      expect(await overflow(page)).toBe(0)
    }
    await page.unrouteAll()
  }
})

// --- phone width ----------------------------------------------------------------------------------

test('at phone width in both themes no scope of the page scrolls sideways', async ({ page }) => {
  const addresses = [
    '',
    `?type=workflow&cap=${workflow.id}`,
    `?type=workflow&unit=${workflow.taskId}`,
    `?aspect=time&type=workgroup&cap=${group.id}`,
    `?aspect=records&type=workflow&cap=${workflow.id}`,
  ]
  for (const theme of ['light', 'dark'] as const) {
    await prime(page, theme)
    await page.setViewportSize({ width: 390, height: 844 })
    for (const address of addresses) {
      await page.goto(`${daemon.baseUrl}/observability${address}`)
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await expect(page.getByTestId('observation-page')).toBeVisible()
      await settled(page)
      expect(await overflow(page), `${theme} ${address || '(everything)'}`).toBe(0)
    }
    await page.unrouteAll()
  }
})

// --- prices --------------------------------------------------------------------------------------

test('a CNY price per runtime model is saved and survives reopening its history', async ({
  page,
}) => {
  const directory = await api<ObservationPricingDirectory>(`${OBSERVATION}/pricing`)
  // A registration, not the built-in line that unregistered system calls price on.
  const runtime = directory.runtimes.find(
    (entry) => entry.protocol === 'opencode' && !entry.builtin,
  )
  expect(runtime).toBeDefined()
  if (!runtime) throw new Error('The real daemon did not register its OpenCode runtime')
  const model = `browser/fixture-${randomUUID().slice(0, 8)}`
  const note = `RFC-630 browser price ${randomUUID()}`
  await prime(page)
  await page.goto(`${daemon.baseUrl}/settings?tab=runtime`)
  const section = page.getByRole('region', {
    name: fill(pricing.runtimeModels, { name: runtime.name }),
    exact: true,
  })
  await section.getByRole('button', { name: pricing.addModel, exact: true }).click()
  const editor = page.getByRole('dialog')
  await editor.getByLabel(pricing.model, { exact: true }).fill(model)
  await editor.getByLabel(pricing.input, { exact: true }).fill('1.25')
  await editor.getByLabel(pricing.cacheRead, { exact: true }).fill('0')
  await editor.getByLabel(pricing.output, { exact: true }).fill('4.5')
  await editor.getByLabel(pricing.note, { exact: true }).fill(note)
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
        `${OBSERVATION}/pricing/${encodeURIComponent(runtime.runtimeId)}` &&
      response.request().method() === 'POST',
  )
  await editor.getByRole('button', { name: pricing.save, exact: true }).click()
  const response = await saved
  expect(response.status()).toBe(201)
  expect((await response.json()) as ObservationPrice).toMatchObject({
    runtimeId: runtime.runtimeId,
    model,
    rates: { input: '1.25', cacheRead: '0', cacheWrite: null, output: '4.5' },
    note,
  })
  await expect(editor).toHaveCount(0)
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    const row = section.getByRole('row').filter({ hasText: model })
    await expect(row).toContainText(`${pricing.input} ${fill(pricing.rate, { rate: '1.25' })}`)
    const history = row.getByRole('button', { name: pricing.history, exact: true })
    await history.click()
    const dialog = page.getByRole('dialog')
    const priceRow = dialog.locator('tbody tr').filter({ hasText: note })
    await expect(priceRow).toHaveCount(1)
    await expect(priceRow.locator('td').nth(1)).toHaveText(fill(pricing.rate, { rate: '1.25' }))
    await expect(priceRow.locator('td').nth(2)).toHaveText(fill(pricing.rate, { rate: '0' }))
    await expect(priceRow.locator('td').nth(3)).toHaveText(pricing.unpriced)
    await expect(priceRow.locator('td').nth(4)).toHaveText(fill(pricing.rate, { rate: '4.5' }))
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(history).toBeFocused()
  }
})

// --- who may see what ---------------------------------------------------------------------------

test('without tasks:read there is no entry and the routes refuse; a viewer of their own tasks sees only theirs, without people', async ({
  browser,
}) => {
  const range = windowQuery()

  // A guest: public resources to look at, no task statistics.
  const guest = await createAccount('guest')
  const tag = randomUUID().slice(0, 8)
  const publicAgentId = await seedAgent(`observation-public-${tag}`)
  const publicFlow = await api<{ id: string }>('/api/workflows', {
    name: `Public flow ${tag}`,
    description: 'RFC-630 guest fixture',
    definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
  })
  for (const [kind, id] of [
    ['agents', publicAgentId],
    ['workflows', publicFlow.id],
  ] as const) {
    const shared = await request(
      `/api/${kind}/${id}/acl`,
      daemon.token,
      { visibility: 'public', expectedResourceId: id, expectedAclRevision: 0 },
      'PUT',
    )
    expect(shared.status, `make ${kind}/${id} public`).toBe(200)
  }
  for (const path of [
    `${OBSERVATION}/scopes?${range}`,
    `${OBSERVATION}/summary?${range}`,
    `${OBSERVATION}/units?${range}`,
    `${OBSERVATION}/calls?${range}`,
    `${OBSERVATION}/units/workflow/${workflow.taskId}`,
    `${OBSERVATION}/units/workflow/${workflow.taskId}/calls`,
    `${OBSERVATION}/live`,
    `${OBSERVATION}/actual?${range}`,
  ])
    expect((await request(path, guest.token)).status, path).toBe(403)

  const guestPage = await pageAs(browser, guest.token)
  const asked: string[] = []
  guestPage.on('request', (sent) => {
    const path = new URL(sent.url()).pathname
    if (path.startsWith(`${OBSERVATION}/`) && !path.startsWith(`${OBSERVATION}/pricing`))
      asked.push(path)
  })
  await guestPage.goto(`${daemon.baseUrl}/agents/${publicAgentId}`)
  await expect(
    guestPage.getByRole('heading', { name: `observation-public-${tag}`, exact: true }),
  ).toBeVisible()
  await expect(guestPage.getByTestId('agent-observation-entry')).toHaveCount(0)
  await guestPage.goto(`${daemon.baseUrl}/workflows/${publicFlow.id}`)
  await expect(
    guestPage.getByRole('heading', { name: `Public flow ${tag}`, exact: true }),
  ).toBeVisible()
  const more = guestPage.getByTestId('workflow-more-actions')
  if ((await more.count()) > 0) {
    await more.click()
    await expect(guestPage.getByTestId('workflow-actions-dialog')).toBeVisible()
  }
  await expect(guestPage.getByTestId('workflow-observation-entry')).toHaveCount(0)
  // The menu stays a complete map, but the page itself does not mount and asks nothing.
  await guestPage.goto(`${daemon.baseUrl}/observability`)
  await expect(guestPage.getByTestId('app-shell-main').locator(':scope > *')).toHaveCount(0)
  await expect(guestPage.getByTestId('observation-page')).toHaveCount(0)
  expect(asked).toEqual([])
  await guestPage.context().close()

  // A user: their own task waits on a review; the administrator's tasks are not theirs.
  const user = await createAccount('user')
  const own = await seedReviewTask(user.token)

  const summary = await api<ObservationSummary>(
    `${OBSERVATION}/summary?${range}`,
    undefined,
    user.token,
  )
  expect(summary.viewerScope).toBe('own')
  expect(summary.totals.units).toBe(1)
  expect(summary.breakdowns.owner).toBeUndefined()
  expect(summary.gates.people).toBeNull()
  const units = await api<ObservationUnitPage>(
    `${OBSERVATION}/units?${range}`,
    undefined,
    user.token,
  )
  expect(units.items.map((row) => row.unitId)).toEqual([own.taskId])
  const live = await api<ObservationLive>(`${OBSERVATION}/live`, undefined, user.token)
  expect(live.waiting.map((row) => [row.unit.id, row.handlerUserId])).toEqual([[own.taskId, null]])
  const foreign = await request(`${OBSERVATION}/units/workflow/${workflow.taskId}`, user.token)
  expect(foreign.status).toBe(404)
  expect(await foreign.json()).toMatchObject({ code: 'observation-not-found' })

  const userPage = await pageAs(browser, user.token)
  await userPage.goto(`${daemon.baseUrl}/observability?aspect=human`)
  await expect(userPage.getByTestId('observation-note-own')).toHaveText(en.notes.own)
  const waiting = userPage
    .getByTestId('observation-waiting')
    .getByRole('table', { name: en.live.waitingTitle, exact: true })
  const ownRow = waiting
    .locator('tbody tr')
    .filter({ has: userPage.getByRole('link', { name: own.taskName, exact: true }) })
  await expect(ownRow.locator('td').nth(4)).toHaveText(en.live.members)
  await expect(waiting.getByRole('link', { name: review.taskName, exact: true })).toHaveCount(0)
  // No breakdown by person for a viewer of their own tasks.
  const by = await optionsOf(
    userPage,
    userPage
      .getByTestId('observation-breakdown')
      .getByRole('combobox', { name: en.dimension.pick }),
  )
  expect(by).toContain(en.dimension.gate)
  expect(by).not.toContain(en.dimension.handler)
  expect(by).not.toContain(en.dimension.owner)
  // The records list their own task only.
  await aspectTab(userPage, en.aspect.records).click()
  const records = userPage.getByTestId('observation-units-table')
  await expect(records.getByRole('link', { name: own.taskName, exact: true })).toBeVisible()
  await expect(records.getByRole('link', { name: workflow.taskName, exact: true })).toHaveCount(0)
  await expect(records.getByRole('link', { name: review.taskName, exact: true })).toHaveCount(0)
  await userPage.context().close()
})
