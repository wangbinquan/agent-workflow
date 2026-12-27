import { test, expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDaemon, type DaemonHandle } from './harness'
import {
  experimentApi,
  reviewLogin,
  setReviewLanguage,
  nativeReview,
  secondReviewer,
  selectReviewer,
  reviewMethod,
} from './helpers/reviewExperiments'
import {
  defaultEvaluationPolicy,
  type EvaluationDetail,
  type EvaluationBlindQueue,
  type EvaluationPreview,
  type EvaluationReport,
  type EvaluationSpec,
  type CapabilityGroups,
} from '../packages/shared/src/schemas/workflowEvaluation'
import type { ReviewMethod } from '../packages/shared/src/schemas/reviewExperiment'
import type { ObservationScopes } from '../packages/shared/src/schemas/observability'

test.setTimeout(360000)
const entry = '/api/workflow-evaluations'
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
const ref = ({ id, revision, digest }: ReviewMethod) => ({ id, revision, digest })
async function openHistory(
  page: Page,
  daemon: DaemonHandle,
  token = daemon.token,
  lang: 'zh-CN' | 'en-US' = 'en-US',
) {
  await reviewLogin(page, daemon, lang, token)
  await page.goto(daemon.baseUrl + '/workflows')
  await page.getByTestId('evaluation-entry').press('Enter')
}
async function choose(page: Page, name: string, choice: RegExp) {
  await page.getByRole('combobox', { name, exact: true }).press('Enter')
  await page.getByRole('option', { name: choice }).first().click()
}
async function fits(page: Page) {
  const modal = page.getByRole('dialog').last()
  await expect(modal).toBeVisible()
  expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
}

test('RFC-703 first review template survives the empty gallery, refreshes runtimes and selects the saved revision @nightly', async ({
  page,
}) => {
  const daemon = await startDaemon()
  const api = experimentApi(daemon)
  const tag = randomUUID().slice(0, 8)
  const name = 'first-review-' + tag
  const runtime = 'review-local-' + tag
  // Simulate an empty gallery, unavailable registry options and a stale catalog.
  // All writes and final method resolution hit the daemon.
  let emptyGallery = true
  let newRuntime = false
  try {
    await page.route(/\/api\/workflows(?:\?.*)?$/, (route) =>
      emptyGallery && route.request().method() === 'GET'
        ? route.fulfill({ json: [] })
        : route.continue(),
    )
    await page.route(/\/api\/runtimes(?:\?.*)?$/, (route) =>
      !newRuntime && route.request().method() === 'GET'
        ? route.fulfill({
            json: {
              runtimes: [
                {
                  name: 'disabled',
                  model: 'fixture/review-202612',
                  protocol: 'opencode',
                  enabled: false,
                },
                { name: 'unfixed', model: 'vendor/latest', protocol: 'opencode', enabled: true },
              ],
            },
          })
        : route.continue(),
    )
    await reviewLogin(page, daemon, 'en-US')
    await page.goto(daemon.baseUrl + '/workflows')
    const entryButton = page.getByTestId('evaluation-entry')
    await expect(entryButton).toHaveText('Past evaluations and assigned reviews')
    await entryButton.press('Enter')
    await page.getByTestId('evaluation-create').press('Enter')
    const batch = page.getByRole('textbox', { name: /Evaluation name/ })
    await batch.fill('First comparison')
    const firstTemplate = button(page, 'New review template · A · Review workflow')
    await button(page, 'A · Review workflow').press('Enter')
    await expect(firstTemplate).toBeFocused()
    await firstTemplate.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'New review template' })
    const workflowName = dialog.getByRole('textbox', { name: /Workflow name/ })
    await workflowName.fill(name)
    await expect(dialog.getByText('No eligible review runtime')).toBeVisible()
    await expect(dialog.getByRole('link', { name: 'Open runtime settings' })).toHaveAttribute(
      'target',
      '_blank',
    )
    await expect(dialog.getByRole('combobox', { name: 'Runtime' })).toHaveCount(0)
    await expect(button(page, 'Save new workflow')).toBeDisabled()
    await dialog.screenshot({ path: test.info().outputPath('first-template-runtime.png') })
    await api('/api/runtimes', {
      name: runtime,
      protocol: 'opencode',
      binaryPath: daemon.stubOpencode,
      probe: false,
      model: 'fixture/review-202612',
    })
    newRuntime = true
    await button(page, 'Refresh runtimes').press('Enter')
    await expect(workflowName).toHaveValue(name)
    const agent = dialog.getByRole('textbox', { name: /Agent name/ })
    await agent.fill('Invalid name')
    await expect(dialog.getByText(/Start with a lowercase letter/)).toBeVisible()
    await agent.fill('first-inspector-' + tag)
    await choose(page, 'Runtime', new RegExp(runtime))
    await button(page, 'Create and select agent').press('Enter')
    await expect(dialog.getByText(/Agent saved/)).toBeVisible()
    await dialog
      .getByRole('textbox', { name: /General review instructions/ })
      .fill('Inspect both subscriptions')
    emptyGallery = false
    let stale = true
    await page.route('**/api/review-runs/methods', async (route) => {
      if (!stale) return route.continue()
      const response = await route.fetch()
      const { items } = (await response.json()) as { items: ReviewMethod[] }
      const current = items.find((m) => m.name === name)
      if (!current) return route.fulfill({ response })
      // Neither a namesake nor a later revision may replace the just-saved choice.
      return route.fulfill({
        json: {
          items: [
            { ...current, id: 'a-different-workflow' },
            { ...current, revision: current.revision + 1 },
          ],
        },
      })
    })
    await button(page, 'Save new workflow').press('Enter')
    await expect(dialog.getByRole('link', { name: 'Open workflow editor' })).toBeVisible()
    await expect(entryButton).toHaveText('Compare workflows')
    await expect(dialog.getByText(/saved revision is unavailable/)).toBeVisible()
    await expect(button(page, 'Use this revision')).toHaveCount(0)
    stale = false
    await button(page, 'Refresh review workflows').press('Enter')
    await expect(button(page, 'Use this revision')).toBeEnabled()
    const methods = (await api<{ items: ReviewMethod[] }>('/api/review-runs/methods')).items
    const live = methods.filter((m) => m.name === name)
    expect(live).toHaveLength(1)
    expect(live[0]?.limitations).toEqual([])
    expect(live[0]?.agents[0]?.runtime).toBe(runtime)
    await button(page, 'Use this revision').press('Enter')
    await expect(firstTemplate).toBeFocused()
    await expect(batch).toHaveValue('First comparison')
    for (const key of ['A', 'B'])
      await expect(page.getByRole('combobox', { name: key + ' · Review workflow' })).toContainText(
        name + ' · v1',
      )
    await page.setViewportSize({ width: 390, height: 844 })
    const comparison = page.getByRole('dialog', { name: 'New comparison' })
    await firstTemplate.scrollIntoViewIfNeeded()
    await expect(firstTemplate).toBeInViewport()
    await expect
      .poll(() => comparison.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1)
    await page.screenshot({ path: test.info().outputPath('first-template-selected.png') })
    await page.keyboard.press('Escape')
    await button(page, 'Discard').press('Enter')
    await expect(entryButton).toBeFocused()
  } finally {
    await daemon.stop()
  }
})

test('RFC-703 manual dataset, review both approvals blind, fixed report, candidate and overlapping groups @nightly', async ({
  page,
  browser,
}) => {
  const tag = randomUUID().slice(0, 8),
    daemon = await startDaemon({
      extraEnv: { STUB_OPENCODE_USAGE: '1' },
      configOverrides: { memoryDistillerEnabled: false },
    })
  const other = await browser.newPage({ viewport: { width: 410, height: 900 } })
  const world = await nativeReview(daemon, tag)
  try {
    const api = experimentApi(daemon)
    const source = await world.launch('paired-input')
    const person = await secondReviewer(daemon, tag)
    const method = await reviewMethod(daemon, tag, 'fixture/review-202612')
    await api('/api/observability/pricing/' + method.agents[0]!.runtimeId, {
      model: method.agents[0]!.model,
      expectedLatestId: null,
      effectiveFrom: 0,
      rates: { input: '24', cacheRead: '20', cacheWrite: '12', output: '25' },
      note: 'paired test',
    })
    await openHistory(page, daemon)
    await page.getByTestId('evaluation-create').press('Enter')
    const fill = async (name: RegExp, value: string) =>
      page.getByRole('textbox', { name }).fill(value)
    await button(page, 'Evaluation name').press('Enter')
    await expect(page.getByRole('textbox', { name: /Evaluation name/ })).toBeFocused()
    await fill(/Evaluation name/, 'Check delivery ' + tag)
    await button(page, 'A · Review workflow').press('Enter')
    await expect(page.getByRole('combobox', { name: 'A · Review workflow' })).toBeFocused()
    await choose(page, 'A · Review workflow', new RegExp(method.name))
    await fill(/Append instructions/, 'Examine independent delivery in detail.')
    await page.getByTestId('stepper-next').press('Enter')
    // The new step has the focus, also when the pressed button got disabled or left
    // the page: the dialog must not have the last word with its first control.
    await expect(page.getByRole('group', { name: 'Choose samples' })).toBeFocused()
    // A gap in another sample must both select it and focus its actual control.
    await button(page, 'Add sample').press('Enter')
    await button(page, 'Q1 · Case name').press('Enter')
    await expect(page.getByRole('textbox', { name: /Case name/ })).toBeFocused()
    await fill(/Case name/, 'A normal delivery')
    await button(page, 'Q2 · Case name').press('Enter')
    await expect(page.getByRole('textbox', { name: /Case name/ })).toHaveValue('')
    await expect(page.getByRole('textbox', { name: /Case name/ })).toBeFocused()
    await button(page, 'Remove sample').press('Enter')
    await button(page, 'Remove').press('Enter')
    await expect(page.getByRole('textbox', { name: /Case name/ })).toHaveValue('A normal delivery')
    await fill(/^Scenario/, 'delivery')
    await fill(/^Source family/, 'unique-' + tag)
    await choose(page, 'Relationship', /New task/)
    await page.getByRole('radio', { name: 'Holdout' }).press('Enter')
    await choose(page, 'Source task', /paired-input/)
    await fill(/Candidate files/, 'notify.ts')
    await fill(/Execution input/, 'Check delivery count.')
    await page.getByText('I verified these are the pre-fix materials').click()
    await fill(/^Applicability/, 'valid input')
    await fill(/Independent reference/, 'ORACLE-ONLY-MARKER')
    await page.getByText('Normal case with no expected findings').click()
    await page.getByTestId('stepper-next').press('Enter')
    await expect(page.getByRole('group', { name: 'Review and run' })).toBeFocused()
    await button(page, 'Select a different reviewer').press('Enter')
    await expect(page.getByTestId('evaluation-reviewer-input')).toBeFocused()
    const total = page.getByRole('spinbutton', { name: /Total token limit/ })
    await total.fill('1000000001')
    await button(page, 'Total token limit').press('Enter')
    await expect(total).toBeFocused()
    await expect(page.getByTestId('evaluation-preview')).toBeDisabled()
    await total.fill('300000')
    const repeats = page.getByRole('spinbutton', { name: /Repeats per case/ })
    const seconds = page.getByRole('spinbutton', { name: /Seconds per run/ })
    await repeats.fill('10')
    await seconds.fill('86400')
    const retries = page.getByRole('spinbutton', { name: /Extra retries per cell/ })
    await retries.fill('1')
    await expect(button(page, 'Cover all attempts')).toBeDisabled()
    await expect(page.getByText(/Check repeats, retries and per-run limits/)).toBeVisible()
    await seconds.fill('300')
    await repeats.fill('1')
    await retries.fill('0')
    await expect(button(page, 'Cover all attempts')).toBeEnabled()
    await selectReviewer(page, tag, true)
    await page.getByTestId('evaluation-preview').press('Enter')
    await page.getByTestId('evaluation-ack').press('Space')
    await expect(page.getByTestId('evaluation-run')).toBeEnabled()
    await page.screenshot({ path: test.info().outputPath('paired-preview.png') })
    await page.getByTestId('stepper-back').press('Enter')
    await fill(/Execution input/, 'Check delivery count again.')
    await page.getByTestId('stepper-next').press('Enter')
    await expect(page.getByTestId('evaluation-run')).toHaveCount(0)
    await page.getByTestId('evaluation-preview').press('Enter')
    await page.getByTestId('evaluation-ack').press('Space')
    const created = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith(entry),
    )
    await page.getByTestId('evaluation-run').press('Enter')
    const response = await created
    expect(response.ok()).toBeTruthy()
    const batch = (await response.json()) as EvaluationDetail
    const path = entry + '/' + batch.id
    await expect
      .poll(async () => (await api<EvaluationDetail>(path)).status, { timeout: 120000 })
      .toBe('completed')
    await page.reload()
    await expect(page.getByText('Settled 2 / 2')).toBeVisible()
    await openHistory(other, daemon, person.token, 'zh-CN')
    await other.getByRole('button', { name: /待复核 · 2/ }).press('Enter')
    await expect(other.getByText(/未提出问题/)).toBeVisible()
    await expect(other.getByRole('dialog').getByText(method.name)).toHaveCount(0)
    await fits(other)
    await other.screenshot({ path: test.info().outputPath('blind-review-mobile.png') })
    for (let i = 0; i < 2; i++) {
      await other.getByText('核对原始材料', { exact: false }).first().click()
      await expect(other.getByText(/export const notify/)).toBeVisible()
      await other.getByRole('textbox', { name: /复核依据/ }).fill('读过独立材料 ' + i)
      await other.getByRole('spinbutton', { name: /本次人工复核秒数/ }).fill('12')
      if (i === 0) {
        // Another tab completes the currently selected item. It is moved to the end
        // of the queue, but this page must retain the original receipt and notes.
        const reviewerApi = experimentApi(daemon, person.token)
        const original = (await reviewerApi<EvaluationBlindQueue>(path + '/reviews')).items[0]!
        await reviewerApi(path + '/verdicts', {
          requestId: randomUUID(),
          reviewId: original.reviewId,
          expectedSequence: 0,
          oracleVersion: 1,
          matches: [],
          falsePositives: [],
          unresolved: [],
          abstain: false,
          basis: '另一页已保存',
          reason: '',
          humanMs: 4000,
        })
        await other.getByTestId('evaluation-verdict').press('Enter')
        await expect(other.getByText('另一页已保存')).toBeVisible()
        await expect(other.getByRole('textbox', { name: /复核依据/ })).toHaveValue('读过独立材料 0')
        await expect(other.getByTestId('evaluation-verdict')).toBeDisabled()
        await button(other, '保留依据，重新匹配').press('Enter')
        await other.getByRole('textbox', { name: /改判原因/ }).fill('补充材料')
      }
      await other.getByTestId('evaluation-verdict').press('Enter')
      // The other tab's save has raised the count already, so after the first result it
      // does not say that this page has gone on. The empty form of the next one does.
      if (i === 0) await expect(other.getByRole('textbox', { name: /复核依据/ })).toHaveValue('')
      await expect(other.getByText('已复核 ' + (i + 1) + ' / 2')).toBeVisible()
    }
    await button(other, '解盲并查看报告').press('Enter')
    await other
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: '解盲并查看报告' })
      .press('Enter')
    await expect(other.getByText(/完整配对 · 1 \/ 1/)).toBeVisible()
    await fits(other)
    await other.screenshot({ path: test.info().outputPath('paired-report-zh-mobile.png') })
    await other.getByRole('button', { name: /B · 正常题误报/ }).press('Enter')
    await expect(other.getByText(/Q1 · B/).first()).toBeVisible()
    await other.getByRole('button', { name: '返回报告', exact: true }).press('Enter')
    await expect(other.getByRole('button', { name: /B · 正常题误报/ })).toBeFocused()
    await setReviewLanguage(daemon, 'en-US')
    await page
      .getByRole('dialog')
      .first()
      .getByRole('button', { name: 'Refresh', exact: true })
      .click()
    await page.getByRole('tab', { name: 'Report', exact: true }).press('Enter')
    await expect(page.getByText('Complete pairs · 1 / 1')).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('paired-report.png') })
    await button(page, 'B · Normal with FP 0/1').press('Enter')
    await expect(page.getByText(/Q1 · B/).first()).toBeVisible()
    await button(page, 'Back to report').press('Enter')
    await page.getByRole('radio', { name: 'Complete pairs' }).press('Enter')
    await button(page, 'Save as candidate').press('Enter')
    await expect(page.getByText(/Confirm to create a separate copy/)).toBeVisible()
    const before = await api<{ version: number; definition: unknown }>(
      '/api/workflows/' + method.id,
    )
    const copyName = 'delivery-review-' + tag
    await fill(/New workflow name/, copyName)
    const creating = page.waitForResponse(
      (r) => r.url().endsWith('/api/workflows') && r.request().method() === 'POST',
    )
    await button(page, 'Confirm new workflow').press('Enter')
    const copyResponse = await creating
    expect(copyResponse.ok()).toBe(true)
    const savedWorkflow = (await copyResponse.json()) as { id: string; name: string }
    expect(savedWorkflow.id).not.toBe(method.id)
    expect(savedWorkflow.name).toBe(copyName)
    await expect(page.getByRole('link', { name: 'Open workflow editor' })).toHaveAttribute(
      'href',
      '/workflows/' + savedWorkflow.id,
    )
    const copy = await api<{ definition: Record<string, unknown>; version: number }>(
      '/api/workflows/' + savedWorkflow.id,
    )
    const renamed = await fetch(daemon.baseUrl + '/api/workflows/' + savedWorkflow.id, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + daemon.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: copy.version,
        clientMutationId: '0' + randomUUID().replaceAll('-', '').toUpperCase().slice(0, 25),
        snapshot: {
          // Editing can neither lose nor replace the original pinned report.
          definition: {
            ...copy.definition,
            evaluationSource: { id: 'unrelated', report: 20, variant: 'C' },
          },
          name: copyName + '-renamed',
          description: 'Edited by the new owner',
        },
      }),
    })
    expect(renamed.ok, await renamed.text()).toBe(true)
    expect(JSON.stringify(copy.definition)).toContain('Examine independent delivery in detail.')
    expect(JSON.stringify(copy.definition)).not.toContain('reviewFrozenAgent')
    const after = await api<{ version: number; definition: unknown }>('/api/workflows/' + method.id)
    expect(after.version).toBe(before.version)
    expect(after.definition).toEqual(before.definition)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    const evidence = await api<EvaluationReport>(
      '/api/observability/evaluations/' + batch.id + '/report',
    )
    expect(evidence.metrics[0]?.firstQualified).toBe(1)
    expect(evidence.metrics.map((m) => m.humanMs).sort()).toEqual([12000, 16000])
    expect(evidence.metrics[1]?.totalCost).toBeGreaterThan(0)
    // The gallery and version-level entry reach the same record. Keep Launch and More
    // visible on the 1280px canvas and never stack a comparison on top of the actions list.
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(daemon.baseUrl + '/workflows/' + method.id)
    const more = page.getByTestId('workflow-more-actions')
    await expect(more).toBeInViewport({ ratio: 1 })
    await more.press('Enter')
    await page.getByTestId('evaluation-entry').press('Enter')
    await expect(page.getByTestId('workflow-actions-dialog')).toHaveCount(0)
    await expect(page.getByTestId('evaluation-create')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await expect(page.getByText('Check delivery ' + tag, { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(more).toBeFocused()
    const window = { from: Date.now() - 3600000, to: Date.now() + 1000, tzOffset: 0 }
    const scopePath =
      '/api/observability/scopes?from=' + window.from + '&to=' + window.to + '&tzOffset=0'
    await expect
      .poll(
        async () =>
          (await api<ObservationScopes>(scopePath)).types.find((t) => t.type === 'workflow')?.units,
        { timeout: 90000 },
      )
      .toBe(1)
    await page.goto(daemon.baseUrl + '/observability')
    await page.getByTestId('capability-entry').press('Enter')
    for (const name of ['Delivery', 'Escalation']) {
      await page.getByTestId('capability-new').press('Enter')
      await fill(/^Group name/, name)
      await page.getByRole('combobox', { name: 'Select resources' }).click()
      await page.getByRole('option', { name: new RegExp('source-' + tag) }).click()
      await page.getByRole('textbox', { name: /Group name/ }).focus()
      await fill(/Proposed change/, 'Try a single review step')
      await page.getByTestId('capability-preview').press('Enter')
      await page.getByRole('button', { name: /Save revision/ }).press('Enter')
      await expect(page.getByRole('tab', { name })).toBeVisible()
    }
    const groups = await api<CapabilityGroups>(scopePath.replace('/scopes?', '/capability-groups?'))
    expect(groups.teamTotal).toBe(1)
    await expect(page.getByRole('button', { name: /Choose review template/ })).toBeVisible()
    await expect(page.getByText(/Try a single review step/)).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('capability-groups.png') })
    expect(groups.overlaps.map((u) => u.taskId)).toEqual([source.taskId])
    await page.getByRole('button', { name: /Open runs/ }).press('Enter')
    await expect(page.getByRole('link', { name: /paired-input/ })).toBeVisible()
    await button(page, 'Back to group').press('Enter')
    await expect(page.getByText(/Saved snapshot v1/)).toBeVisible()
    const prior = await api<EvaluationDetail>(path)
    const sample = prior.preview.samples[0]!
    const corrected = await api<EvaluationDetail>(path + '/oracle', {
      requestId: randomUUID(),
      expectedVersion: prior.version,
      caseKey: sample.key,
      oracle: { ...sample.oracle, version: 2, basis: sample.input },
      reason: 'Corrected reference',
    })
    expect(corrected.pendingReviews).toBe(2)
    expect(corrected.answerConflicts).toContainEqual({
      caseKey: sample.key,
      field: sample.key,
      code: 'answer-in-input',
    })
    const fixed = await api<EvaluationReport>(
      '/api/observability/evaluations/' + batch.id + '/report?revision=' + evidence.report.revision,
    )
    expect(fixed.metrics).toEqual(evidence.metrics)
    await openHistory(page, daemon)
    await choose(page, 'Status', /Completed/)
    await button(page, 'View report').first().press('Enter')
    const conflict = page.getByText('Revised oracle requires a fresh run')
    await expect(conflict).toBeVisible()
    await choose(page, 'Report revision', new RegExp('^v' + fixed.report.revision + ' '))
    await expect(conflict).toBeHidden()
    await page.getByRole('radio', { name: 'Complete pairs', exact: true }).press('Enter')
    await page.getByRole('tab', { name: 'Manifest', exact: true }).press('Enter')
    await expect(conflict).toBeHidden()
    await page.locator('summary').filter({ hasText: 'Q1 · A normal delivery' }).click()
    await page.locator('summary').filter({ hasText: 'Frozen materials' }).click()
    await expect(page.getByText(/export const notify =/)).toBeVisible()
    await expect(page.getByText(/Oracle v1 · Latest oracle v2/)).toBeVisible()
    await page.getByRole('tab', { name: 'Runs and evidence' }).press('Enter')
    await expect(page.getByRole('button', { name: /Revise oracle/ })).toHaveCount(0)
    await page.getByRole('tab', { name: 'Report', exact: true }).press('Enter')
    await expect(page.getByRole('combobox', { name: 'Report revision' })).toContainText(
      'v' + fixed.report.revision + ' ',
    )
    await expect(page.getByRole('radio', { name: 'Complete pairs', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await expect(page.getByText('Complete pairs · 1 / 1')).toBeVisible()
    await page.getByRole('button', { name: /Copy as new plan/ }).click()
    await page.getByRole('button', { name: /Return to source report/ }).click()
    await expect(page.getByText(/Oracle v1 · Latest oracle v2/)).toBeVisible()
    await expect(page.getByText('Complete pairs · 1 / 1')).toBeVisible()
    await button(page, 'All evaluations').press('Enter')
    await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toContainText(
      'Completed',
    )
    const duplicate = await fetch(daemon.baseUrl + path + '/finish', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + daemon.token, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: corrected.version, requestId: randomUUID() }),
    })
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({ code: 'evaluation-not-finished' })
    await page.keyboard.press('Escape')
    await page.goto(daemon.baseUrl + '/workflows/' + savedWorkflow.id)
    await page.getByTestId('workflow-more-actions').press('Enter')
    await page.getByTestId('evaluation-source').press('Enter')
    await expect(page.getByRole('combobox', { name: 'Report revision' })).toContainText(
      'v' + fixed.report.revision + ' ',
    )
    await page.keyboard.press('Escape')
    await page.goto(daemon.baseUrl + '/workflows')
    await button(page, 'From B · Report v' + fixed.report.revision).click()
    await expect(page.getByRole('combobox', { name: 'Report revision' })).toContainText(
      'v' + fixed.report.revision + ' ',
    )
    await page.keyboard.press('Escape')
    await page.goto(daemon.baseUrl + '/observability')
    await page.getByTestId('capability-entry').press('Enter')
    await page.getByRole('tab', { name: 'Escalation' }).click()
    await button(page, 'Choose review template').press('Enter')
    await expect(page.getByRole('combobox', { name: 'A · Review workflow' })).toBeVisible()
    const scopedName = 'Verify downstream delivery ' + tag
    await fill(/Evaluation name/, scopedName)
    await choose(page, 'A · Review workflow', new RegExp(method.name))
    await fill(/Append instructions/, 'Check number of subscribers.')
    await page.getByTestId('stepper-next').press('Enter')
    await fill(/Case name/, 'Delivery of both alerts')
    await fill(/^Scenario/, 'one to many')
    await fill(/^Source family/, 'delivery-' + tag)
    await choose(page, 'Relationship', /Original/)
    await choose(page, 'Source task', /paired-input/)
    await fill(/Candidate files/, 'notify.ts')
    await fill(/Execution input/, 'Check delivery to all subscribers.')
    await page.getByText('I verified these are the pre-fix materials').click()
    await fill(/^Applicability/, 'valid input')
    await fill(/Independent reference/, 'ORACLE-ONLY-MARKER')
    await page.getByText('Normal case with no expected findings').click()
    await page.getByTestId('stepper-next').press('Enter')
    await selectReviewer(page, tag, true)
    const pr = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/preview'),
    )
    await page.getByTestId('evaluation-preview').press('Enter')
    expect(((await (await pr).json()) as EvaluationPreview).blockers).toEqual([])
    await page.getByTestId('evaluation-ack').press('Space')
    const post = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith(entry),
    )
    await page.getByTestId('evaluation-run').press('Enter')
    const rb = (await (await post).json()) as EvaluationDetail
    const ep = entry + '/' + rb.id

    await expect
      .poll(async () => (await api<EvaluationDetail>(ep)).status, { timeout: 90000 })
      .toBe('completed')
    const groupId = groups.items.find((g) => g.name === 'Escalation')!.id
    expect(rb.spec.origin).toMatchObject({
      groupId,
      subjectId: world.workflowId,
      templateOnly: true,
    })
    await page.keyboard.press('Escape')
    await button(page, 'Scenario history').press('Enter')
    await expect(page.getByText(scopedName, { exact: true })).toBeVisible()
    await expect(page.getByText('Template evaluation', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByRole('tab', { name: 'Delivery' }).click()
    await button(page, 'Scenario history').press('Enter')
    await expect(page.getByText(scopedName, { exact: true })).toHaveCount(0)
    expect(
      (await api<CapabilityGroups>(scopePath.replace('/scopes?', '/capability-groups?'))).teamTotal,
    ).toBe(1)
  } finally {
    await other.close()
    await daemon.stop()
    rmSync(world.repoDir, { recursive: true, force: true })
  }
})

test('RFC-703 real time limit, stop, resume, manual retry and two attempts with one planned denominator @nightly', async ({
  page,
}) => {
  const tag = randomUUID().slice(0, 8)
  const markers = mkdtempSync(join(tmpdir(), 'aw-evaluation-'))
  const daemon = await startDaemon({
    extraEnv: { STUB_OPENCODE_USAGE: '1', STUB_OPENCODE_REVIEW_DELAY_ONCE_DIR: markers },
    configOverrides: { memoryDistillerEnabled: false },
  })
  const world = await nativeReview(daemon, tag)
  try {
    const api = experimentApi(daemon),
      task = await world.launch('timeout-source'),
      who = await secondReviewer(daemon, tag)
    const method = await reviewMethod(daemon, tag, 'fixture/review-202612')
    const value: EvaluationSpec = {
      name: 'Timeout ' + tag,
      datasetId: 'time',
      datasetRevision: 1,
      reviewerId: who.id,
      template: 'change',
      declared: ['prompt'],
      variants: [
        { key: 'A', method: ref(method), add: '', remove: '' },
        { key: 'B', method: ref(method), add: 'RFC703-WAIT-ONCE', remove: '' },
      ],
      cases: [
        {
          key: 'Q4',
          title: 'Timeout',
          input: 'Inspect the normal case',
          scenario: 'delivery',
          partition: 'holdout',
          family: 'delivery',
          relation: 'new',
          usedForTuning: false,
          preFixVerified: true,
          target: { taskId: task.taskId, repoId: task.repoId, paths: ['notify.ts'] },
          oracle: {
            normal: true,
            issues: [],
            version: 1,
            applies: 'normal',
            basis: 'ORACLE-ONLY-MARKER',
            owner: 'author',
            requiredChecks: [],
          },
        },
      ],
      policy: {
        ...defaultEvaluationPolicy(),
        retries: 1,
        budget: { maxDurationMs: 12000, maxTotalTokens: 90000 },
        totalTokens: 500000,
      },
    }
    const preview = await api<EvaluationPreview>(entry + '/preview', value)
    expect(preview.blockers).toEqual([])
    const created = await api<EvaluationDetail>(entry, {
      requestId: randomUUID(),
      spec: value,
      previewDigest: preview.digest,
      budgetConfirmed: true,
    })
    const path = entry + '/' + created.id
    await api(path + '/stop', { expectedVersion: created.version, requestId: randomUUID() })
    await openHistory(page, daemon, daemon.token, 'zh-CN')
    await button(page, '查看批次').press('Enter')
    await page.getByTestId('evaluation-resume').press('Enter')
    await page
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: '续跑未开始项' })
      .press('Enter')
    const read = () => api<EvaluationDetail>(path)
    await expect
      .poll(async () => (await read()).cells[1]?.attempts[0]?.receipt.state, { timeout: 110000 })
      .toBe('timeout')
    await page.getByTestId('evaluation-retry').press('Enter')
    await page.getByRole('dialog').last().getByRole('button', { name: '重试此项' }).press('Enter')
    await expect.poll(async () => (await read()).status, { timeout: 90000 }).toBe('completed')
    const final = await read()
    expect(final.planned).toBe(2)
    expect(final.cells[1]?.attempts.map((a) => a.receipt.state)).toEqual(['timeout', 'completed'])
    expect(new Set(final.cells.flatMap((c) => c.attempts.map((a) => a.receipt.taskId))).size).toBe(
      3,
    )
    await page.getByRole('tab', { name: '对照报告' }).press('Enter')
    await page.getByRole('radio', { name: '最终' }).press('Enter')
    await expect(page.getByText(/全体尝试/).first()).toBeVisible()
  } finally {
    await daemon.stop()
    rmSync(world.repoDir, { recursive: true, force: true })
    rmSync(markers, { recursive: true, force: true })
  }
})

test('RFC-703 theme to four replayable variants, blocked origin and late baseline drift @nightly', async ({
  page,
}) => {
  const tag = randomUUID().slice(0, 8)
  const daemon = await startDaemon({
    extraEnv: { STUB_OPENCODE_USAGE: '1' },
    configOverrides: { memoryDistillerEnabled: false },
  })
  const world = await nativeReview(daemon, tag)
  try {
    const api = experimentApi(daemon)
    const themeA = await world.launch('theme-a')
    const themeB = await world.launch('theme-b')
    const person = await secondReviewer(daemon, tag)
    const reviewerApi = experimentApi(daemon, person.token)
    const passage = 'Check the delivery key twice.'
    const oldModel = await reviewMethod(daemon, tag + 'a', 'fixture/review-202611', passage)
    const newModel = await reviewMethod(daemon, tag + 'b', 'fixture/review-202612', passage)
    await reviewLogin(page, daemon, 'en-US')
    await page.goto(
      daemon.baseUrl +
        '/observability?aspect=human&type=workflow&cap=' +
        world.workflowId +
        '&range=7d&gate=review',
    )
    const themes = page.getByTestId('observation-themes')
    await themes.getByRole('button', { name: 'Analyze', exact: true }).press('Enter')
    await expect(themes.getByText('Duplicate delivery keys', { exact: true })).toBeVisible({
      timeout: 90000,
    })
    const independent = await world.launch('independent-example')
    await themes.getByRole('button', { name: 'Try a change' }).press('Enter')
    const modal = page.getByRole('dialog').last()
    await expect(modal.getByText('From a process theme')).toBeVisible()
    for (const task of [themeA, themeB]) {
      await expect(modal.getByRole('link', { name: task.taskId })).toHaveAttribute(
        'href',
        '/tasks/' + task.taskId,
      )
    }
    const fill = async (name: RegExp, value: string) =>
      modal.getByRole('textbox', { name }).fill(value)
    await fill(/Evaluation name/, 'Upgrade and simplify ' + tag)
    await modal.getByRole('radio', { name: 'Model upgrade and simplification' }).press('Enter')
    await choose(page, 'A · Review workflow', new RegExp(oldModel.name))
    await choose(page, 'B · Review workflow', new RegExp(newModel.name))
    await expect(modal.getByRole('combobox', { name: 'C · Review workflow' })).toContainText(
      newModel.name,
    )
    await fill(/Remove exact passage/, passage)
    await modal.getByText('Include D to compare simplification on both models').click()
    await expect(modal.getByRole('combobox', { name: 'D · Review workflow' })).toContainText(
      oldModel.name,
    )
    await expect(modal.getByRole('textbox', { name: /Remove exact passage/ }).last()).toHaveValue(
      passage,
    )
    await page.getByTestId('stepper-next').press('Enter')
    await fill(/Case name/, 'Independent delivery')
    await fill(/^Scenario/, 'delivery')
    await fill(/^Source family/, 'new-family-' + tag)
    await choose(page, 'Source task', /Theme · theme-a/)
    await expect(modal.getByRole('radio', { name: 'Development', exact: true })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await choose(page, 'Relationship', /New task/)
    await modal.getByRole('radio', { name: 'Holdout' }).press('Enter')
    await fill(/Candidate files/, 'notify.ts')
    await fill(/Execution input/, 'Review the deliveries')
    await modal.getByText('I verified these are the pre-fix materials').click()
    await fill(/^Applicability/, 'valid input')
    await fill(/Independent reference/, 'ORACLE-ONLY-MARKER')
    await modal.getByText('Normal case with no expected findings').click()
    await page.getByTestId('stepper-next').press('Enter')
    await selectReviewer(page, tag, false)
    await page.getByTestId('evaluation-preview').press('Enter')
    await expect(modal.getByText(/Mark the theme example/)).toBeVisible()
    await expect(page.getByTestId('evaluation-ack')).toHaveCount(0)
    await button(page, 'Q1 · Edit').first().press('Enter')
    await choose(page, 'Source task', /independent-example/)
    await modal.getByText('I verified these are the pre-fix materials').click()
    await page.getByTestId('stepper-next').press('Enter')
    const resolve = page.waitForResponse((r) => r.url().endsWith(entry + '/preview'))
    await page.getByTestId('evaluation-preview').press('Enter')
    const preview = (await (await resolve).json()) as EvaluationPreview
    expect(preview.blockers).toEqual([])
    expect(preview.variants.map((v) => v.changes)).toEqual([
      [],
      ['model'],
      ['model', 'prompt'],
      ['prompt'],
    ])
    expect(preview.samples[0]?.target.taskId).toBe(independent.taskId)
    expect(preview.materials?.[0]?.files[0]?.content).toBeTruthy()
    expect(preview.materials?.[0]?.files[0]?.digest).toBe(
      preview.samples[0]?.snapshot.files[0]?.digest,
    )
    expect(JSON.stringify(preview.materials)).not.toContain(preview.samples[0]!.oracle.basis)
    await page.getByTestId('evaluation-ack').press('Space')
    const frozen = page.waitForResponse(
      (r) => r.url().endsWith(entry) && r.request().method() === 'POST',
    )
    await page.getByTestId('evaluation-run').press('Enter')
    const batch = (await (await frozen).json()) as EvaluationDetail
    expect(batch.spec.origin?.unitIds.slice().sort()).toEqual([themeA.taskId, themeB.taskId].sort())
    expect(batch.planned).toBe(4)
    const path = entry + '/' + batch.id
    await expect
      .poll(async () => (await api<EvaluationDetail>(path)).status, { timeout: 130000 })
      .toBe('completed')
    const queue = await reviewerApi<EvaluationBlindQueue>(path + '/reviews')
    expect(queue.remaining).toBe(4)
    for (const item of queue.items) {
      expect(item.blind).toBe(true)
      expect(item.findings).toHaveLength(0)
      await reviewerApi(path + '/verdicts', {
        requestId: randomUUID(),
        reviewId: item.reviewId,
        expectedSequence: 0,
        oracleVersion: 1,
        matches: [],
        falsePositives: [],
        unresolved: [],
        abstain: false,
        basis: 'Verified both recipients',
        reason: '',
        humanMs: 5000,
      })
    }
    await page.reload()
    await page.getByRole('tab', { name: 'Report', exact: true }).press('Enter')
    await expect(modal.getByText('Complete pairs · 1 / 1')).toBeVisible()
    for (const pair of ['A / B', 'B / C', 'A / D', 'D / C']) {
      await modal.getByRole('radio', { name: pair, exact: true }).press('Enter')
      await expect(modal.getByText(new RegExp(pair[4] + ' vs ' + pair[0] + ' ·'))).toBeVisible()
    }
    await modal.getByRole('radio', { name: 'B / C', exact: true }).press('Enter')
    await expect(modal.getByText('Q1 · #1 · 0', { exact: true })).toBeVisible()
    await expect(modal.getByText('B → C · Prompt', { exact: true })).toBeVisible()
    await expect(modal.getByText(/baseline A → C · Model · Prompt/)).toBeVisible()
    await modal.getByText('Does simplification depend on the model?').scrollIntoViewIfNeeded()
    await page.screenshot({ path: test.info().outputPath('four-way-comparison.png') })
    await button(page, 'Save as candidate').press('Enter')
    await expect(modal.getByText(/Confirm to create a separate copy/)).toBeVisible()
    await fill(/New workflow name/, 'copy-' + tag)
    const url = daemon.baseUrl + '/api/workflows/' + oldModel.id
    const current = await api<{ name: string; version: number; definition: unknown }>(
      '/api/workflows/' + oldModel.id,
    )
    const updated = await fetch(url, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + daemon.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: current.version,
        clientMutationId: '01JM0000000000000000000001',
        snapshot: {
          name: current.name,
          definition: current.definition,
          description: 'Changed while the dialog was open',
        },
      }),
    })
    expect(updated.ok, await updated.text()).toBe(true)
    const drift = page.waitForResponse((r) => r.url().endsWith(path + '/candidate'))
    await button(page, 'Confirm new workflow').press('Enter')
    expect((await drift).status()).toBe(409)
    await expect(modal.getByText(/Workflow or agent changed/)).toBeVisible()
    await expect(modal.getByText(/A · Frozen v1 .*Current v2/)).toBeVisible()
    await expect(modal.getByRole('link', { name: /Open the current workflow/ })).toHaveAttribute(
      'href',
      '/workflows/' + oldModel.id,
    )
    await expect(button(page, 'Confirm new workflow')).toBeDisabled()
    await expect(modal.getByRole('textbox', { name: /New workflow name/ })).toHaveValue(
      'copy-' + tag,
    )
    await page.screenshot({ path: test.info().outputPath('candidate-drift.png') })
    await expect(modal.getByRole('link', { name: 'Open workflow editor' })).toHaveCount(0)
    const methods = await api<{ items: ReviewMethod[] }>('/api/review-runs/methods')
    expect(methods.items.some((row) => row.name === 'copy-' + tag)).toBe(false)
  } finally {
    await daemon.stop()
    rmSync(world.repoDir, { recursive: true, force: true })
  }
})
