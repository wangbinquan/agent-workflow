// RFC-630 (design/RFC-630-observability-scope-aspect-navigation, design §13.2 last row): core
// observation API routes and the four proposal §2 questions ("运行观测与统计"). Companion secondary
// entries, custom time range, digital employee quality, phone width, pricing, and RBAC cases run
// in parallel in `e2e/rfc630-observability-aspects.spec.ts`.
import { expect, test, type Locator } from '@playwright/test'
import type {
  ObservationActual,
  ObservationCallPage,
  ObservationLive,
  ObservationScopes,
  ObservationSummary,
  ObservationUnitDetail,
  ObservationUnitPage,
  ProcessInsightView,
  ProcessWorkflowSummary,
  ProcessWorkgroupSummary,
} from '@agent-workflow/shared'
import { observationEn as en } from '../packages/frontend/src/i18n/observation'
import {
  formatObservationAmount,
  formatObservationCny,
} from '../packages/shared/src/schemas/observation'
import {
  aspectTab,
  breakdownTable,
  cellAt,
  choose,
  columnOf,
  costAtRates,
  costTile,
  escapeRegExp,
  expectAddress,
  fill,
  OBSERVATION,
  optionsOf,
  partsOf,
  priced,
  scopeBar,
  settled,
  startRfc630ObservabilityHarness,
  sum,
  summaryAnswer,
  summaryOf,
  tokenTotal,
  unitTile,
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
  harness = await startRfc630ObservabilityHarness({ includeHinted: true })
})
test.afterAll(async () => {
  if (harness !== undefined) await harness.stop()
})

// --- the eight routes ---------------------------------------------------------------------------

test('the eight routes answer for the real tasks, scope "all" adds up, and a wrong unit is not found', async () => {
  const { daemon, price, workflow, group, review } = harness
  const hinted = harness.hinted!
  const range = windowQuery()

  const scopes = await harness.api<ObservationScopes>(`${OBSERVATION}/scopes?${range}`)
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
  expect(capabilitiesOf('digital-employee')).toEqual([])
  const oneFlow = await harness.api<ObservationScopes>(
    `${OBSERVATION}/scopes?type=workflow&capability=${workflow.id}&${range}`,
  )
  expect(oneFlow.recentUnits?.map((unit) => [unit.id, unit.name, unit.status])).toEqual([
    [workflow.taskId, workflow.taskName, 'succeeded'],
  ])

  const all = await harness.api<ObservationSummary>(`${OBSERVATION}/summary?${range}`)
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
  const flows = await harness.api<ObservationSummary>(
    `${OBSERVATION}/summary?type=workflow&${range}`,
  )
  const capabilityParts = partsOf(flows.breakdowns.capability)
  expect(sum(capabilityParts, (measures) => measures.units)).toBe(flows.totals.units)
  expect(sum(capabilityParts, (measures) => measures.costNano)).toBe(flows.totals.costNano)
  expect(sum(capabilityParts, (measures) => tokenTotal(measures.tokens))).toBe(
    tokenTotal(flows.totals.tokens),
  )
  const capabilityCosts = capabilityParts
    .map((measures) => measures.costNano)
    .filter((costNano) => costNano > 0)
  expect(capabilityCosts.length).toBeGreaterThanOrEqual(3)
  expect(new Set(capabilityCosts).size).toBeGreaterThanOrEqual(2)
  const workflowRow = all.breakdowns.type?.rows.find((row) => row.key === 'workflow')
  expect(workflowRow?.measures.units).toBe(flows.totals.units)
  expect(workflowRow?.measures.costNano).toBe(flows.totals.costNano)

  const flow = await harness.api<ObservationSummary>(
    `${OBSERVATION}/summary?type=workflow&capability=${workflow.id}&${range}`,
  )
  expect(flow).toMatchObject({
    grain: 'unit',
    runsAre: 'executions',
    scope: { type: 'workflow', capability: { id: workflow.id, name: workflow.name } },
    totals: {
      units: 1,
      statuses: { succeeded: 1, failed: 0, canceled: 0, interrupted: 0 },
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

  const groupSummary = await harness.api<ObservationSummary>(
    `${OBSERVATION}/summary?type=workgroup&capability=${group.id}&${range}`,
  )
  const groupDetail = groupSummary.capability as ProcessWorkgroupSummary
  expect(groupDetail).toMatchObject({ kind: 'workgroup', mode: 'leader_worker' })
  expect(groupDetail.rounds.map((round) => [round.round, round.units])).toEqual([[1, 1]])
  expect(groupDetail.members.map((member) => member.role)).toContain('leader')
  const split = await harness.request(
    `${OBSERVATION}/summary?type=workgroup&capability=${group.id}&compare=version&split=1&${range}`,
  )
  expect(split.status).toBe(422)
  expect(await split.json()).toMatchObject({
    code: 'observation-unsupported',
    details: { reason: 'compare-version' },
  })

  const units = await harness.api<ObservationUnitPage>(
    `${OBSERVATION}/units?type=workflow&capability=${workflow.id}&${range}`,
  )
  expect(units.items.map((row) => [row.unitId, row.name, row.status])).toEqual([
    [workflow.taskId, workflow.taskName, 'succeeded'],
  ])

  const unit = await harness.api<ObservationUnitDetail>(
    `${OBSERVATION}/units/workflow/${workflow.taskId}`,
  )
  expect(unit.unit).toMatchObject({
    unitId: workflow.taskId,
    taskId: workflow.taskId,
    type: 'workflow',
    status: 'succeeded',
  })
  expect(unit.timeline.find((stage) => stage.key === 'explain')?.runs).toHaveLength(1)
  const unitCalls = await harness.api<ObservationCallPage>(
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

  const agentCalls = await harness.api<ObservationCallPage>(
    `${OBSERVATION}/calls?type=workflow&capability=${workflow.id}&onlyKind=agent&only=${encodeURIComponent(workflow.agentId)}&${range}`,
  )
  expect(agentCalls.items.map((call) => call.unit?.id)).toContain(workflow.taskId)
  expect(agentCalls.items.every((call) => call.agentId === workflow.agentId)).toBe(true)

  const live = await harness.api<ObservationLive>(`${OBSERVATION}/live`)
  expect(live.counts.waiting).toBeGreaterThanOrEqual(1)
  expect(live.waiting.items.find((row) => row.unit.id === review.taskId)).toMatchObject({
    kind: 'review',
    capability: { id: review.workflowId, name: review.workflowName },
  })
  const livePart = await harness.request(
    `${OBSERVATION}/live?type=workflow&capability=${workflow.id}&onlyKind=stage&only=explain`,
  )
  expect(livePart.status).toBe(422)
  expect(await livePart.json()).toMatchObject({
    code: 'observation-unsupported',
    details: { reason: 'live-part' },
  })

  const actual = await harness.api<ObservationActual>(`${OBSERVATION}/actual?${range}`)
  expect(actual.totals.calls).toBeGreaterThanOrEqual(1)
  expect(actual.totals.costNano).toBeGreaterThan(0)
  expect(actual.bucket).toBe('day')
  expect(actual.buckets.length).toBeGreaterThanOrEqual(1)
  expect(sum(actual.buckets, (bucket) => bucket.spend.costNano)).toBe(actual.totals.costNano)
  const platformActual = await harness.request(`${OBSERVATION}/actual?type=platform&${range}`)
  expect(platformActual.status).toBe(422)
  expect(await platformActual.json()).toMatchObject({ code: 'observation-unsupported' })

  const missing = await harness.request(`${OBSERVATION}/units/workflow/does-not-exist`)
  expect(missing.status).toBe(404)
  expect(await missing.json()).toMatchObject({ code: 'observation-not-found' })
  expect((await harness.request(`${OBSERVATION}/units/workgroup/${workflow.taskId}`)).status).toBe(
    404,
  )

  const window = Object.fromEntries(new URLSearchParams(range))
  const insightPath = `${OBSERVATION}/process/subjects/workflow/${workflow.id}/insight`
  const insightRange = new URLSearchParams({ from: window.from!, to: window.to! })
  expect(await harness.api<ProcessInsightView>(`${insightPath}?${insightRange}`)).toMatchObject({
    schedule: 'manual',
    result: null,
    active: null,
    failure: null,
  })
  const asked = await harness.request(insightPath, daemon.token, {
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
  const { daemon } = harness
  const hinted = harness.hinted!
  await harness.prime(page)
  await page.goto(`${daemon.baseUrl}/workflows/${hinted.id}`)
  await page.getByTestId('workflow-more-actions').click()
  const actions = page.getByTestId('workflow-actions-dialog')
  await expect(actions).toBeVisible()
  await actions.getByTestId('workflow-observation-entry').click()
  await expectAddress(page, { aspect: 'overview', type: 'workflow', cap: hinted.id, unit: null })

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

  const overview = page.getByTestId('observation-stage-overview')
  await expect(overview.getByRole('heading', { name: en.stages.title })).toBeVisible()
  const heated = overview.locator('.react-flow__node[data-id="agent_1"] [data-heat]')
  await expect(heated).toHaveCount(1)
  await overview
    .getByRole('radiogroup', { name: en.stages.colorBy, exact: true })
    .getByRole('radio', { name: en.metric.runFailureRate.label, exact: true })
    .click()
  await expect(heated).toHaveCount(1)

  const week = summaryAnswer(page, { type: 'workflow', capability: hinted.id })
  await page
    .getByRole('radiogroup', { name: en.range.label, exact: true })
    .getByRole('radio', { name: en.range['7d'], exact: true })
    .click()
  await expectAddress(page, { aspect: 'overview', cap: hinted.id, range: '7d' })
  const summary = await summaryOf(week)
  await settled(page)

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
  await expect(
    page.getByTestId('observation-waiting').getByText(en.live.waitingEmpty, { exact: true }),
  ).toBeVisible()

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
  const { daemon, workflow } = harness
  const detail = await harness.api<ObservationUnitDetail>(
    `${OBSERVATION}/units/workflow/${workflow.taskId}`,
  )
  const ownCall = (
    await harness.api<ObservationCallPage>(`${OBSERVATION}/units/workflow/${workflow.taskId}/calls`)
  ).items.find((call) => call.purpose === 'task')
  expect(ownCall, "the agent node's call").toBeDefined()
  expect(ownCall!.costNano, 'the call costs more than ¥1').toBeGreaterThan(YUAN)
  expect(
    formatObservationAmount(ownCall!.costNano),
    'RATES leave digits below the fen in this cost',
  ).not.toBe(formatObservationCny(ownCall!.costNano))
  await harness.prime(page)
  await page.goto(`${daemon.baseUrl}/tasks/${workflow.taskId}`)
  await page.getByTestId('task-observation-entry').click()
  await expectAddress(page, { aspect: 'overview', type: 'workflow', unit: workflow.taskId })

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

  await aspectTab(page, en.aspect.cost).click()
  await expectAddress(page, { aspect: 'cost', type: 'workflow', unit: workflow.taskId })
  expect(detail.unit.costNano).toBeGreaterThan(0)
  await expect(unitTile(page, en.unit.tile.cost)).toHaveText(
    priced(detail.unit.costNano, detail.unit.unpriced),
  )

  await aspectTab(page, en.aspect.records).click()
  await expectAddress(page, { aspect: 'records', type: 'workflow', unit: workflow.taskId })
  const calls = page.getByRole('table', { name: en.records.calls.title, exact: true })
  await expect(calls.locator('tbody tr')).toHaveCount(detail.unit.calls)
  await expect(calls.locator(`tbody tr[data-call="${ownCall!.id}"] > td`).last()).toHaveText(
    formatObservationCny(ownCall!.costNano),
  )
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
  const { daemon, workflow } = harness
  await harness.prime(page)
  await page.goto(`${daemon.baseUrl}/tasks`)
  const everything = summaryAnswer(page, {})
  await page.getByTestId('shell-navigation-desktop').locator('a[href="/observability"]').click()
  await expectAddress(page, { aspect: 'overview', type: null, cap: null })
  await expect(scopeBar(page).locator('li[aria-current="location"]')).toHaveText(en.scope.all)
  const all = await summaryOf(everything)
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

  await choose(
    page,
    page.getByTestId('observation-breakdown').getByRole('combobox', { name: en.dimension.pick }),
    en.dimension.agent,
  )
  await expectAddress(page, { only: 'stage:explain', by: 'agent' })
  await settled(page)
  await level(stage, en.dimension.agent)
})

test('人卡在哪: Everything › Human steps lists the waiting review, leads to its human aspect, and "Handle it" opens the review', async ({
  page,
}) => {
  const { daemon, review } = harness
  await harness.prime(page)
  await page.goto(`${daemon.baseUrl}/observability`)
  await settled(page)
  await aspectTab(page, en.aspect.human).click()
  await expectAddress(page, { aspect: 'human', type: null })
  await expect(page.getByTestId('observation-note-own')).toHaveCount(0)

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
