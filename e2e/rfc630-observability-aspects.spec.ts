// RFC-630 / RFC-634: secondary observation entries, custom time ranges, digital employee quality
// duty map, phone width, pricing history, and RBAC visibility. Companion to
// `e2e/rfc630-observability.spec.ts` so Playwright runs both halves in parallel.
import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type {
  ObservationLive,
  ObservationMeasures,
  ObservationPrice,
  ObservationPricingDirectory,
  ObservationSummary,
  ObservationUnitPage,
  ProcessEmployeeSummary,
  ProcessStat,
} from '@agent-workflow/shared'
import { observationEn as en } from '../packages/frontend/src/i18n/observation'
import { observationPricingEn as pricing } from '../packages/frontend/src/i18n/observationPricing'
import { PROCESS_CAUSE_GROUPS } from '../packages/shared/src/processCause'
import { DEVELOPMENT_TYPE_PATH } from './development-type-ref'
import {
  aspectTab,
  breakdownTable,
  DAY,
  escapeRegExp,
  expectAddress,
  fill,
  HOUR,
  MINUTE,
  OBSERVATION,
  optionsOf,
  overflow,
  scopeBar,
  settled,
  startRfc630ObservabilityHarness,
  windowQuery,
  YUAN,
  type Rfc630Harness,
} from './helpers/rfc630Observability'

let harness: Rfc630Harness

test.setTimeout(180_000)

test.beforeAll(async () => {
  // The harness starts a daemon, runs real tasks to their end and waits for the statistics to
  // take them in; its own waits are 90 s for a task, 90 s for the review and 60 s for the
  // statistics. A hook gets the configured 90 s unless it says otherwise (the 180 s above is for
  // the tests), so on a slow runner it was cut before any of those waits could say what was slow:
  // "beforeAll hook timeout of 90000ms exceeded" on e2e-cross-os-nightly run 47001613404 (macOS
  // shard 4/4, 2026-12-03), where the same setup then took under 60 s on the retry.
  test.setTimeout(300_000)
  harness = await startRfc630ObservabilityHarness({ includeHinted: false })
})
test.afterAll(async () => {
  if (harness !== undefined) await harness.stop()
})

// --- time -----------------------------------------------------------------------------------------

test('a custom time range is applied, an end before the start is refused in the row, and a preset brings the default back', async ({
  page,
}) => {
  await harness.prime(page)
  await page.goto(`${harness.daemon.baseUrl}/observability`)
  await settled(page)
  const time = page.getByRole('radiogroup', { name: en.range.label, exact: true })
  await time.getByRole('radio', { name: en.range.custom, exact: true }).click()
  const from = page.getByTestId('observation-range-from')
  const to = page.getByTestId('observation-range-to')
  await expect(from).toBeVisible()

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

  await to.fill(typed.beforeFrom)
  await page.getByRole('button', { name: en.range.apply, exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: en.range.error.order })).toBeVisible()
  await expectAddress(page, custom)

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
  const { daemon, workflow } = harness
  await harness.prime(page)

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
  await expect(page.getByTestId('observation-tile-runs')).toBeVisible()
  await expect(page.getByTestId('observation-live')).toHaveCount(0)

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
  const { daemon, group } = harness
  await harness.prime(page)
  await page.goto(`${daemon.baseUrl}/workgroups/${group.id}`)
  await page.getByTestId('workgroup-more-actions').click()
  const actions = page.getByTestId('workgroup-actions-dialog')
  await expect(actions).toBeVisible()
  await actions.getByTestId('workgroup-observation-entry').click()
  await expectAddress(page, { aspect: 'overview', type: 'workgroup', cap: group.id })
  await expect(
    scopeBar(page).getByRole('link', { name: en.scope.open.workgroup, exact: true }),
  ).toHaveAttribute('href', `/workgroups/${group.id}`)

  await expect(
    page.getByText(fill(en.typeFacts.modeNote, { mode: en.mode.leader_worker }), { exact: true }),
  ).toBeVisible()
  const members = page
    .getByTestId('observation-stage-overview')
    .getByRole('table', { name: en.stages.title, exact: true })
  await expect(members.getByRole('cell', { name: new RegExp(`^${en.member.leader}`) })).toHaveCount(
    1,
  )
  const compare = page.getByRole('radiogroup', { name: en.compare.label, exact: true })
  await expect(compare.getByRole('radio', { name: en.compare.period, exact: true })).toBeVisible()
  await expect(compare.getByRole('radio', { name: en.compare.version, exact: true })).toHaveCount(0)

  await aspectTab(page, en.aspect.time).click()
  await expectAddress(page, { aspect: 'time', type: 'workgroup', cap: group.id })
  const rounds = page.getByTestId('observation-rounds')
  await expect(
    rounds
      .getByRole('table', { name: en.rounds.title, exact: true })
      .getByRole('rowheader', { name: fill(en.rounds.round, { round: 1 }), exact: true }),
  ).toBeVisible()

  await aspectTab(page, en.aspect.cost).click()
  await expectAddress(page, { aspect: 'cost', type: 'workgroup', cap: group.id })
  await expect(
    page
      .getByTestId('observation-type-facts')
      .getByText(en.metric.coordination.label, { exact: true }),
  ).toBeVisible()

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
  const { daemon, workflow } = harness
  await harness.prime(page)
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

function employeeSummary(
  type: EmployeeType,
  typeRef: { typeId: string; revision: number },
): ObservationSummary {
  const items = type.authoringManifest.workItems.slice(0, 5)
  const now = Date.now()
  const note = {
    units: 8,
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
    // RFC-633: complete statistics, caught up.
    coverage: {
      coveredFrom: 0,
      complete: true,
      backfill: { done: 1, total: 1 },
      lagMs: null,
      failedUnits: 0,
      unfinishedProjected: true,
      version: 1,
    },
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
        countsAdditive: true,
      },
    },
    candidates: {},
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
    resolvedAlerts: { items: [], total: 0, page: 1, pageSize: 50 },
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
  const type = await harness.api<EmployeeType>(
    `/api/digital-employee-types/${DEVELOPMENT_TYPE_PATH}`,
  )
  expect(type.authoringManifest.workItems.length).toBeGreaterThanOrEqual(5)
  const summary = employeeSummary(type, { typeId, revision: Number(revision) })
  const items = type.authoringManifest.workItems.slice(0, 5)

  for (const theme of ['light', 'dark'] as const) {
    await harness.prime(page, theme)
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
        `${harness.daemon.baseUrl}/observability?aspect=quality&type=digital-employee&cap=${EMPLOYEE}`,
      )
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      const bar = scopeBar(page)
      await expect(
        bar.getByRole('combobox', { name: `${EMPLOYEE_NAME}, ${en.scope.pick.capability}` }),
      ).toBeVisible()
      await expect(
        bar.getByRole('link', { name: en.scope.open['digital-employee'], exact: true }),
      ).toHaveAttribute('href', new RegExp(`/digital-employees/${typeId}(%40|@)${revision}$`))

      await expect(page.getByTestId('observation-tile-merge-rate')).toBeVisible()
      await expect(page.getByRole('group', { name: en.split.outcome.title })).toBeVisible()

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

      await expect(
        page.getByTestId('observation-breakdown').getByRole('heading', {
          name: fill(en.breakdown.title, { dimension: en.dimension.stageOf['digital-employee'] }),
          exact: true,
        }),
      ).toBeVisible()
      await expect(breakdownTable(page).locator('tbody th')).toHaveText(
        items.map((item) => item.label['en-US']),
      )
      expect(await overflow(page)).toBe(0)
    }
    await page.unrouteAll()
  }
})

// --- phone width ----------------------------------------------------------------------------------

test('at phone width in both themes no scope of the page scrolls sideways', async ({ browser }) => {
  const { daemon, workflow, group } = harness
  const addresses = [
    '',
    `?type=workflow&cap=${workflow.id}`,
    `?type=workflow&unit=${workflow.taskId}`,
    `?aspect=time&type=workgroup&cap=${group.id}`,
    `?aspect=records&type=workflow&cap=${workflow.id}`,
  ]
  await Promise.all(
    (['light', 'dark'] as const).map(async (theme) => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
      try {
        const page = await context.newPage()
        await harness.prime(page, theme)
        for (const address of addresses) {
          await page.goto(`${daemon.baseUrl}/observability${address}`)
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
          await expect(page.getByTestId('observation-page')).toBeVisible()
          await settled(page)
          expect(await overflow(page), `${theme} ${address || '(everything)'}`).toBe(0)
        }
      } finally {
        await context.close()
      }
    }),
  )
})

// The "only" picker is a narrow trigger at the right end of the scope bar, and its list is wider
// than it. The list was placed from the trigger's left edge, so part of it lay past the right edge
// of the viewport; it made the document wider, and when its search box took focus the browser
// scrolled the whole page sideways — the sidebar was cut off for as long as the list was open
// (user report, 2026-12-02: "弹出的时候会把界面压坏"). Fixed in the shared `usePopoverPosition`.
test('the "only" picker opens inside the viewport and the page does not move sideways', async ({
  page,
}) => {
  const { daemon } = harness
  await harness.prime(page, 'light')
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport)
    await page.goto(`${daemon.baseUrl}/observability`)
    await expect(page.getByTestId('observation-page')).toBeVisible()
    await settled(page)

    const picker = scopeBar(page).getByRole('combobox', { name: en.only.pickerLabel, exact: true })
    await picker.click()
    const listbox = page.getByRole('listbox', { name: en.only.pickerLabel, exact: true })
    await expect(listbox).toBeVisible()
    // The list takes focus on a timer after it opens: that is when the page used to move.
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.closest('[role="listbox"]') !== null))
      .toBe(true)

    const at = `${viewport.width}px`
    const trigger = (await picker.boundingBox())!
    const list = (await listbox.boundingBox())!
    expect(list.x, `${at}: the list starts inside the viewport`).toBeGreaterThanOrEqual(0)
    expect(list.x + list.width, `${at}: the list ends inside the viewport`).toBeLessThanOrEqual(
      viewport.width,
    )
    // This is the case that broke: from the trigger's left edge the list would not fit. It ends
    // where its trigger ends instead.
    expect(
      trigger.x + list.width,
      `${at}: from the trigger's left edge the list would cross the right edge`,
    ).toBeGreaterThan(viewport.width - 8)
    expect(
      Math.abs(list.x + list.width - (trigger.x + trigger.width)),
      `${at}: the list ends at the right edge of its trigger`,
    ).toBeLessThanOrEqual(1)
    expect(await page.evaluate(() => scrollX), `${at}: the page did not scroll sideways`).toBe(0)
    expect(await overflow(page), `${at}: nothing is wider than the page`).toBe(0)

    await page.keyboard.press('Escape')
    await expect(listbox).toHaveCount(0)
  }
  await page.unrouteAll()
})

// --- prices --------------------------------------------------------------------------------------

test('a CNY price per runtime model is saved and survives reopening its history', async ({
  page,
}) => {
  const directory = await harness.api<ObservationPricingDirectory>(`${OBSERVATION}/pricing`)
  const runtime = directory.runtimes.find(
    (entry) => entry.protocol === 'opencode' && !entry.builtin,
  )
  expect(runtime).toBeDefined()
  if (!runtime) throw new Error('The real daemon did not register its OpenCode runtime')
  const model = `browser/fixture-${randomUUID().slice(0, 8)}`
  const note = `RFC-630 browser price ${randomUUID()}`
  await harness.prime(page)
  await page.goto(`${harness.daemon.baseUrl}/settings?tab=runtime`)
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
  const { daemon, workflow, review } = harness
  const range = windowQuery()

  const guest = await harness.createAccount('guest')
  const tag = randomUUID().slice(0, 8)
  const publicAgentId = await harness.seedAgent(`observation-public-${tag}`)
  const publicFlow = await harness.api<{ id: string }>('/api/workflows', {
    name: `Public flow ${tag}`,
    description: 'RFC-630 guest fixture',
    definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
  })
  for (const [kind, id] of [
    ['agents', publicAgentId],
    ['workflows', publicFlow.id],
  ] as const) {
    const shared = await harness.request(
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
    expect((await harness.request(path, guest.token)).status, path).toBe(403)

  const guestPage = await harness.pageAs(browser, guest.token)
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
  await guestPage.goto(`${daemon.baseUrl}/observability`)
  await expect(guestPage.getByTestId('app-shell-main').locator(':scope > *')).toHaveCount(0)
  await expect(guestPage.getByTestId('observation-page')).toHaveCount(0)
  expect(asked).toEqual([])
  await guestPage.context().close()

  const user = await harness.createAccount('user')
  const own = await harness.seedReviewTask(user.token)

  const summary = await harness.api<ObservationSummary>(
    `${OBSERVATION}/summary?${range}`,
    undefined,
    user.token,
  )
  expect(summary.viewerScope).toBe('own')
  expect(summary.totals.units).toBe(1)
  expect(summary.breakdowns.owner).toBeUndefined()
  expect(summary.gates.people).toBeNull()
  const units = await harness.api<ObservationUnitPage>(
    `${OBSERVATION}/units?${range}`,
    undefined,
    user.token,
  )
  expect(units.items.map((row) => row.unitId)).toEqual([own.taskId])
  const live = await harness.api<ObservationLive>(`${OBSERVATION}/live`, undefined, user.token)
  expect(live.waiting.items.map((row) => [row.unit.id, row.handlerUserId])).toEqual([
    [own.taskId, null],
  ])
  const foreign = await harness.request(
    `${OBSERVATION}/units/workflow/${workflow.taskId}`,
    user.token,
  )
  expect(foreign.status).toBe(404)
  expect(await foreign.json()).toMatchObject({ code: 'observation-not-found' })

  const userPage = await harness.pageAs(browser, user.token)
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
  const by = await optionsOf(
    userPage,
    userPage
      .getByTestId('observation-breakdown')
      .getByRole('combobox', { name: en.dimension.pick }),
  )
  expect(by).toContain(en.dimension.gate)
  expect(by).not.toContain(en.dimension.handler)
  expect(by).not.toContain(en.dimension.owner)
  await aspectTab(userPage, en.aspect.records).click()
  const records = userPage.getByTestId('observation-units-table')
  await expect(records.getByRole('link', { name: own.taskName, exact: true })).toBeVisible()
  await expect(records.getByRole('link', { name: workflow.taskName, exact: true })).toHaveCount(0)
  await expect(records.getByRole('link', { name: review.taskName, exact: true })).toHaveCount(0)
  await userPage.context().close()
})
