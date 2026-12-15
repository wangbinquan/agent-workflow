import { rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { sharedBasicTest as test, expect } from './shared-basic-fixture'
import {
  nativeReview,
  reviewLogin,
  setReviewLanguage,
  experimentApi,
  reviewMethod,
  secondReviewer,
} from './helpers/reviewExperiments'
import type {
  ReviewCheckDetail,
  ReviewTrialPreview,
} from '../packages/shared/src/schemas/reviewCheck'

test.setTimeout(300000)
test('RFC-702 archived comment to manual evidence and an isolated run by another reviewer @nightly', async ({
  daemon,
  page,
  browser,
}) => {
  const tag = randomUUID().slice(0, 8)
  const world = await nativeReview(daemon, tag)
  const other = await browser.newPage({ viewport: { width: 430, height: 940 } })
  try {
    const source = await world.launch('source')
    const target = await world.launch('notifications-missing')
    expect(target.repoId).toBe(source.repoId)
    const actor = await secondReviewer(daemon, tag)
    await reviewLogin(page, daemon, 'en-US')
    await page.goto(daemon.baseUrl + '/reviews/' + source.nodeRunId)
    const use = page.getByRole('button', { name: 'Check next time' })
    await expect(use).toBeVisible()
    await use.press('Enter')
    await page.getByRole('button', { name: 'Save source' }).press('Enter')
    const editor = page.getByRole('dialog').first()
    await expect(
      editor.getByText('RFC702-NOTIFICATION · notify both subscribers').first(),
    ).toBeVisible()
    const ask = editor.getByRole('button', { name: 'Ask agent to draft' })
    await ask.focus()
    for (const key of ['a', 'i', 'j', 'k', 'r']) await page.keyboard.press(key)
    await expect(page.getByTestId('review-decision-dialog')).toHaveCount(0)
    await expect(ask).toBeFocused()
    // Delay only the return to the page, not the real agent or the database.
    let release!: () => void
    const written = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(
      '**/review-checks/*/suggestions',
      async (route) => {
        const response = await route.fetch()
        await written
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    // The POST contains the actual suggestion. A delayed detail read must not
    // hide it or force the writer to reload a form that contains unsaved fields.
    let releaseReads!: () => void
    const details = new Promise<void>((resolve) => {
      releaseReads = resolve
    })
    await page.route(
      /\/api\/review-checks\/[0-9A-Z]{26}$/,
      async (route) => {
        if (route.request().method() === 'GET') await details
        await route.continue()
      },
      { times: 1 },
    )
    await ask.press('Enter')
    const fields = [
      ['Business constraint', 'Notify both'],
      ['Failing input or counterexample', 'notifications-missing'],
      ['Expected behavior', 'Two deliveries'],
      ['Independent expectation source', 'ORACLE-ONLY-MARKER'],
      ['Original observation', 'one delivery'],
      ['Applies when', 'colon allowed'],
      ['Exceptions', 'colon forbidden'],
    ]
    for (const [label, text] of fields)
      await editor.getByRole('textbox', { name: new RegExp(label!, 'i') }).fill(text!)
    release()
    try {
      await expect(editor.getByText(/Agent draft only/)).toBeVisible()
    } finally {
      releaseReads()
    }
    await expect(editor.getByRole('textbox', { name: /Expected behavior/ })).toHaveValue(
      'Two deliveries',
    )
    await editor.getByRole('combobox', { name: 'How to check' }).press('Enter')
    await page.getByRole('option', { name: 'Manual steps' }).click()
    await editor.getByRole('textbox', { name: /Steps/ }).fill('Count actual deliveries')
    await editor.getByRole('textbox', { name: /Required evidence/ }).fill('delivery log')
    await editor.getByRole('combobox', { name: 'How to check' }).press('Enter')
    await page.getByRole('option', { name: 'Published workflow' }).click()
    const template = editor.getByRole('button', { name: 'New review template · Workflow revision' })
    await template.press('Enter')
    await expect(page.getByRole('dialog', { name: 'New review template' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(template).toBeFocused()
    await expect(editor.getByRole('textbox', { name: /Expected behavior/ })).toHaveValue(
      'Two deliveries',
    )
    await editor.getByRole('combobox', { name: 'How to check' }).press('Enter')
    await page.getByRole('option', { name: 'Manual steps' }).click()
    await expect(editor.getByRole('textbox', { name: /Steps/ })).toHaveValue(
      'Count actual deliveries',
    )
    await expect(editor.getByRole('textbox', { name: /Required evidence/ })).toHaveValue(
      'delivery log',
    )
    await editor.getByRole('button', { name: 'Save new draft' }).press('Enter')
    const activate = editor.getByRole('button', { name: 'Confirm for this repository' })
    await expect(activate).toBeEnabled()
    await editor.screenshot({ path: test.info().outputPath('check-editor.png') })
    await activate.press('Enter')
    await page.getByRole('button', { name: 'Activate', exact: true }).press('Enter')
    await expect(editor.getByRole('button', { name: 'Preview trial' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(use).toBeFocused()
    await use.press('Enter')
    await expect(page.getByRole('button', { name: /View check/ })).toBeVisible()
    await reviewLogin(other, daemon, 'zh-CN', actor.token)
    await other.goto(daemon.baseUrl + '/tasks/' + target.taskId)
    await other.getByRole('button', { name: '同仓检查' }).press('Enter')
    await other.getByRole('button', { name: '为什么适用' }).first().press('Enter')
    await other.getByRole('button', { name: '预览试用' }).press('Enter')
    await expect(other.getByText('独立目标', { exact: true })).toBeVisible()
    await other.getByText('已核对目标、来源关系和方法').click()
    const begin = other.getByRole('button', { name: '开始人工观察' })
    await expect(begin).toBeEnabled()
    await other.getByRole('textbox', { name: /候选文件/ }).fill('notify.ts')
    await expect(begin).toHaveCount(0)
    await other.getByRole('button', { name: '预览试用' }).press('Enter')
    await expect(begin).toBeDisabled()
    const relatedChoice = other.getByText('我确认这是复制或派生的同源任务，按复验计算')
    await relatedChoice.click()
    await expect(other.getByText('同源复验', { exact: true })).toBeVisible()
    await expect(other.getByText('独立目标', { exact: true })).toBeHidden()
    await expect(other.getByText(/本次不计独立新增/)).toBeVisible()
    await other.getByText('已核对目标、来源关系和方法').click()
    await relatedChoice.click()
    await expect(begin).toBeDisabled()
    await expect(other.getByText('独立目标', { exact: true })).toBeVisible()
    await relatedChoice.click()
    await other.getByText('已核对目标、来源关系和方法').click()
    // The backend accepts the request but the page never gets its reply.
    // Re-enter the same frozen preview after a real reload and recover that attempt.
    let submitted = ''
    await other.route(
      '**/review-checks/*/trials',
      async (route) => {
        const response = await route.fetch()
        submitted = (await response.json()).trialId
        await route.abort('failed')
      },
      { times: 1 },
    )
    const failed = other.waitForEvent('requestfailed', (request) =>
      request.url().endsWith('/trials'),
    )
    await begin.press('Enter')
    await failed
    expect(submitted).toBeTruthy()
    await other.reload()
    await other.getByRole('textbox', { name: /候选文件/ }).fill('notify.ts')
    await other.getByRole('button', { name: '预览试用' }).press('Enter')
    await expect(other.getByText(/该目标已有同源声明/)).toBeVisible()
    await expect(other.getByText(/影响已有试用 1/)).toBeVisible()
    await other.getByText('已核对目标、来源关系和方法').click()
    await begin.press('Enter')
    const save = other.getByRole('button', { name: '提交人工观察' })
    await expect(save).toBeDisabled()
    await other.getByRole('textbox', { name: /实测情况/ }).fill('1 of 2 delivered')
    await other.getByRole('combobox', { name: '观察结果' }).press('Enter')
    await other.getByRole('option', { name: '失败' }).click()
    await expect(save).toBeDisabled()
    await other.getByRole('textbox', { name: /delivery log/ }).fill('one delivery')
    let releaseObservation!: () => void
    const saving = new Promise<void>((resolve) => {
      releaseObservation = resolve
    })
    await other.route(
      '**/check-trials/*/observations',
      async (route) => {
        await saving
        await route.continue()
      },
      { times: 1 },
    )
    await save.press('Enter')
    try {
      await expect(save.locator('xpath=ancestor::*[@inert][1]')).toHaveAttribute(
        'aria-busy',
        'true',
      )
    } finally {
      releaseObservation()
    }
    await expect(other.getByText('人工观察完成', { exact: true })).toBeVisible()
    await other.getByRole('combobox', { name: '分类' }).press('Enter')
    await other.getByRole('option', { name: '新增发现' }).click()
    await other.getByRole('textbox', { name: /判断理由/ }).fill('same key')
    await other.getByRole('button', { name: '提交判断' }).press('Enter')
    await expect(other.getByText(/待补齐/)).toBeVisible()
    await other
      .getByRole('dialog')
      .last()
      .screenshot({ path: test.info().outputPath('check-judgment-mobile.png') })
    await other.reload()
    await expect(other.getByRole('button', { name: '补证或改判' })).toBeVisible()
    const api = experimentApi(daemon),
      checkApi = experimentApi(daemon, actor.token)
    const list = await api<{ items: ReviewCheckDetail[] }>(
      '/api/review-checks?repoId=' + source.repoId,
    )
    expect(list.items).toHaveLength(1)
    const path = '/api/review-checks/' + list.items[0]!.id
    const recovered = await api<ReviewCheckDetail>(path)
    expect(recovered.trials).toHaveLength(1)
    expect(recovered.trials[0]).toMatchObject({
      id: submitted,
      relation: 'regression',
      currentRelation: 'regression',
    })
    const record = await api<ReviewCheckDetail>(path + '/actions', {
      action: 'correct-relation',
      trialId: submitted,
      related: false,
      expectedVersion: recovered.version,
      requestId: randomUUID(),
      reason: 'Separate ticket and input confirmed',
    })
    await other.reload()
    await expect(other.getByText(/按更正后的关系统计/)).toBeVisible()
    expect(record.trials).toHaveLength(1)
    expect(record.trials[0]?.id).toBe(submitted)
    expect(record.trials[0]?.requestedBy).toBe(actor.id)
    expect(record.stats.automatic).toBe(0)
    expect(record.stats.newFindings).toBe(0)
    // A clue by itself was saved as unverified. Supply all independent
    // evidence, confirm the replacement and trace the count to both records.
    await other.getByRole('button', { name: '补证或改判' }).press('Enter')
    for (const [name, value] of [
      ['判断理由', '实发记录和契约均已核实'],
      ['实际失败表现', '两个订阅者中仅一人收到通知'],
      ['独立预期及出处', '通知契约第五条要求两人均收到'],
      ['原检查未发现的证据', '原版回归未报警'],
      ['原检查对应的候选摘要', record.trials[0]!.target.candidate],
      ['改判理由', '已补齐通知日志和原检查记录'],
    ] as const)
      await other.getByRole('textbox', { name: new RegExp(name) }).fill(value)
    const proof = other.getByRole('textbox', { name: '证据引用' })
    await proof.fill('original.log')
    await proof.press('Enter')
    await other.getByText('我已核对观察、独立预期和所列证据').click()
    await other.getByRole('button', { name: '保存新判断' }).press('Enter')
    await expect(other.getByText(/改判理由 · 已补齐通知日志/)).toBeVisible()
    await other.getByRole('radio', { name: '后续效果' }).press('Enter')
    await other.getByRole('button', { name: /新增发现\s*1/ }).press('Enter')
    await expect(other.getByText('新增发现 · 1', { exact: true })).toBeVisible()
    await other.getByRole('button', { name: /人工.*新增发现/ }).press('Enter')
    await expect(other.getByText(/· same key$/)).toBeVisible()
    await expect(other.getByText(/改判理由 · 已补齐通知日志/)).toBeVisible()
    const revised = await api<ReviewCheckDetail>(path)
    expect(revised.stats.newFindings).toBe(1)
    expect(revised.trials[0]?.judgments).toHaveLength(2)
    // A manual attempt has no engine task to cancel. It remains visible
    // after cancellation and cannot supply a business verdict by itself.
    const a = record.trials[0]!
    const manualInput = {
      revision: a.revision,
      target: { taskId: target.taskId, repoId: target.repoId, paths: a.target.paths },
      budget: a.budget,
    }
    const again = await checkApi<ReviewTrialPreview>(path + '/trials/preview', manualInput)
    const relaunch = await world.launch('changed requirement after relaunch', source.taskId)
    const replay = await checkApi<ReviewTrialPreview>(path + '/trials/preview', {
      ...manualInput,
      target: { ...manualInput.target, taskId: relaunch.taskId },
    })
    expect(replay.target.ancestry).toContain(source.taskId)
    expect(replay.relation).toBe('regression')
    expect(replay.reasons).toContain('shared-ancestor')
    expect(again.relation).toBe('independent')
    expect(replay.target.family).toBe(record.sources[0]!.target.family)
    const repeated = await world.launch('notifications-missing', target.taskId)
    const repeatedInput = {
      ...manualInput,
      target: { ...manualInput.target, taskId: repeated.taskId },
    }
    const next = await checkApi<ReviewTrialPreview>(path + '/trials/preview', repeatedInput)
    expect(next.target.family).toBe(again.target.family)
    expect(next.target.inputDigest).toBe(again.target.inputDigest)
    expect(next.target.candidate).toBe(again.target.candidate)
    expect(next.relation).toBe('independent')
    expect(next.priorTrialId).toBe(submitted)
    const second = await checkApi<{ trialId: string }>(path + '/trials', {
      ...repeatedInput,
      requestId: randomUUID(),
      expectedVersion: record.version,
      targetDigest: next.target.digest,
      methodDigest: next.methodDigest,
    })
    const trialPath = '/api/check-trials/' + encodeURIComponent(second.trialId)
    await checkApi(trialPath + '/cancel', { requestId: randomUUID() })
    expect(await checkApi(trialPath)).toMatchObject({
      id: second.trialId,
      receipt: { state: 'canceled', taskId: null },
    })
    const attempts = await api<ReviewCheckDetail>(path)
    expect(attempts.stats).toMatchObject({ independent: 1, attempts: 2, newFindings: 1 })
    const awaiting = await checkApi<{ trialId: string }>(path + '/trials', {
      ...manualInput,
      requestId: randomUUID(),
      expectedVersion: record.version,
      targetDigest: again.target.digest,
      methodDigest: again.methodDigest,
    })
    const { id, revision, digest } = await reviewMethod(daemon, tag, 'fixture/reviewer-202612')
    const draft = await api<ReviewCheckDetail>(path + '/revisions', {
      requestId: randomUUID(),
      expectedVersion: record.version,
      expectedRevision: record.editHead,
      content: {
        ...record.revisions.at(-1)!.content,
        method: { kind: 'workflow', workflow: { id, revision, digest } },
      },
    })
    await setReviewLanguage(daemon, 'en-US')
    await page.getByRole('button', { name: /View check/ }).press('Enter')
    await expect(page.getByText('Active and selected revisions')).toBeVisible()
    await expect(page.getByRole('button', { name: /Try active revision v2/ })).toBeVisible()
    // Drafts are not evidence for a comparison. Only the confirmed revision may be reused.
    await expect(page.getByRole('button', { name: 'Try a change' })).toHaveCount(0)
    const live = await api<ReviewCheckDetail>(path + '/actions', {
      requestId: randomUUID(),
      action: 'confirm',
      expectedVersion: draft.version,
      expectedRevision: draft.editHead,
      activeRevision: draft.activeRevision,
    })
    const sample = {
      revision: live.editHead,
      target: { taskId: target.taskId, repoId: source.repoId, paths: ['notify.ts'] },
      budget: { maxTotalTokens: 100000, maxDurationMs: 60000 },
    }
    const preview = await checkApi<ReviewTrialPreview>(path + '/trials/preview', sample)
    const request = {
      ...sample,
      requestId: randomUUID(),
      expectedVersion: live.version,
      targetDigest: preview.target.digest,
      methodDigest: preview.methodDigest,
    }
    const launched = await checkApi<{ trialId: string }>(path + '/trials', request)
    expect((await checkApi<{ trialId: string }>(path + '/trials', request)).trialId).toBe(
      launched.trialId,
    )
    const read = async () => (await api<ReviewCheckDetail>(path)).trials.at(-1)!
    await expect
      .poll(async () => (await read()).receipt.state, { timeout: 120000 })
      .toBe('completed')
    const result = await read()
    expect(result.receipt.output?.actual).toBe('sent one')
    expect(result.receipt.taskId).not.toBe(target.taskId)
    const beforeComparison = await api<ReviewCheckDetail>(path)
    expect(beforeComparison.stats.automatic).toBe(1)
    // Open a comparison from the confirmed repository check. Preserve the
    // independent oracle on the reviewer side and never promote the original
    // example to the holdout set. Leaving this draft must return to the check.
    await page.reload()
    const compare = page.getByRole('button', { name: 'Try a change', exact: true })
    await compare.press('Enter')
    const wizard = page.getByRole('dialog', { name: 'New comparison' })
    await expect(wizard.getByRole('textbox', { name: /Evaluation name/ })).toHaveValue(live.name)
    await wizard.getByRole('combobox', { name: 'A · Review workflow' }).press('Enter')
    await page
      .getByRole('option', { name: new RegExp('workflow-' + tag) })
      .first()
      .click()
    await wizard.getByRole('textbox', { name: /Append instructions/ }).fill('Compare deliveries')
    await wizard.getByTestId('stepper-next').press('Enter')
    await expect(
      wizard.getByText('Linked check · v' + live.activeRevision + ' · ' + live.id),
    ).toBeVisible()
    await expect(wizard.getByRole('combobox', { name: 'Relationship' })).toContainText('Original')
    await expect(wizard.getByRole('radio', { name: 'Development' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    const executionInput = wizard.getByRole('textbox', { name: /Execution input/ })
    await expect(executionInput).toHaveValue('notifications-missing')
    await expect(wizard.getByRole('textbox', { name: /Independent reference/ })).toHaveValue(
      'ORACLE-ONLY-MARKER',
    )
    await expect(wizard.getByRole('textbox', { name: /Expected finding/ })).toHaveValue(
      'Two deliveries',
    )
    await wizard.getByRole('button', { name: 'Q1 · Candidate files' }).press('Enter')
    const paths = wizard.getByRole('textbox', { name: /Candidate files/ })
    await expect(paths).toBeFocused()
    await paths.fill('notify.ts')
    await wizard.getByRole('button', { name: 'Q1 · Confirm pre-fix materials' }).press('Enter')
    await expect(
      wizard.getByRole('checkbox', { name: /I verified these are the pre-fix materials/ }),
    ).toBeFocused()
    await wizard.screenshot({ path: test.info().outputPath('confirmed-check-comparison.png') })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Keep editing' }).press('Enter')
    await expect(executionInput).toHaveValue('notifications-missing')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Discard', exact: true }).press('Enter')
    await expect(wizard).toHaveCount(0)
    await expect(compare).toBeFocused()
    await expect(page.getByRole('button', { name: /Try active revision v3/ })).toBeVisible()
    const afterComparison = await api<ReviewCheckDetail>(path)
    expect(afterComparison.version).toBe(beforeComparison.version)
    expect(afterComparison.stats).toEqual(beforeComparison.stats)

    // Disable while a manual receipt from a previous revision is still in
    // the history. Read back both the workflow and the independent finding.
    await page.getByRole('combobox', { name: 'Action', exact: true }).press('Enter')
    await page.getByRole('option', { name: 'Hand off materials', exact: true }).click()
    await page.getByRole('textbox', { name: /Handoff text/ }).fill('Regression materials for QA')
    const changeAction = async (name: string) => {
      await page.getByRole('combobox', { name: 'Action', exact: true }).press('Enter')
      await page.getByRole('option', { name, exact: true }).click()
    }
    await changeAction('Disable')
    await expect(page.getByRole('textbox', { name: /^Reason/ })).toHaveValue('')
    await expect(page.getByRole('button', { name: 'Disable', exact: true })).toBeDisabled()
    await changeAction('Hand off materials')
    await expect(page.getByRole('textbox', { name: /Handoff text/ })).toHaveValue(
      'Regression materials for QA',
    )
    await changeAction('Add source')
    await page.getByRole('combobox', { name: 'Submitted review' }).click()
    await page.getByRole('option').filter({ hasText: source.taskId }).click()
    await page.getByRole('combobox', { name: 'Decided version' }).click()
    await page.getByRole('option', { name: /v1/ }).first().click()
    await page.getByRole('combobox', { name: 'Archived comment' }).click()
    await page
      .getByRole('option', { name: /RFC702-NOTIFICATION/ })
      .first()
      .click()
    await expect(page.getByRole('button', { name: /View existing check/ })).toBeVisible()
    await changeAction('Disable')
    await page.getByRole('textbox', { name: /^Reason/ }).fill('Retire after verification')
    await page.getByRole('button', { name: 'Disable', exact: true }).press('Enter')
    await page.getByRole('button', { name: 'Confirm', exact: true }).press('Enter')
    await expect(page.getByRole('button', { name: /Try active revision/ })).toHaveCount(0)
    await page.getByRole('radio', { name: 'Trials and judgments' }).press('Enter')
    await expect(page.getByText('No active revision')).toBeVisible()
    await page.getByRole('combobox', { name: 'Choose trial' }).press('Enter')
    await page.getByRole('option', { name: /v2 .*Awaiting observation/ }).click()
    await expect(page.getByRole('button', { name: 'Submit manual observation' })).toBeVisible()
    // All v2 attempts on this frozen family, including the relaunched task,
    // share one declaration even after the active revision changes.
    for (const related of [true, false]) {
      await page
        .getByRole('button', {
          name: related ? 'Declare related' : 'Correct declaration',
          exact: true,
        })
        .press('Enter')
      const edit = page.getByRole('dialog', {
        name: related ? 'Declare related' : 'Correct declaration',
      })
      const save = edit.getByRole('button', { name: 'Save declaration change' })
      await expect(save).toBeDisabled()
      await edit
        .getByRole('textbox', { name: /Reason and evidence/ })
        .fill(related ? 'Found a possible shared source' : 'Confirmed independent tickets')
      await save.press('Enter')
      await expect(edit).toBeHidden()
      const snapshot = await api<ReviewCheckDetail>(path)
      expect(
        snapshot.trials.filter((t) => t.revision === a.revision).map((t) => t.currentRelation),
      ).toEqual(Array(3).fill(related ? 'regression' : 'independent'))
      expect(snapshot.stats.newFindings).toBe(related ? 0 : 1)
    }
    await page.getByText(/Declaration history/).click()
    await expect(page.getByText(/Confirmed independent tickets/)).toBeVisible()
    await checkApi('/api/check-trials/' + encodeURIComponent(awaiting.trialId) + '/cancel', {
      requestId: randomUUID(),
    })
    await page.getByRole('radio', { name: 'Results', exact: true }).press('Enter')
    await page.getByRole('button', { name: /Automatic\s*1/ }).press('Enter')
    await page.getByRole('button', { name: /Workflow.*Completed/i }).press('Enter')
    await expect(page.getByText(/sent one/).first()).toBeVisible()
    expect((await api<ReviewCheckDetail>(path)).stats.newFindings).toBe(1)
    expect((await api<{ status: string }>('/api/tasks/' + target.taskId)).status).toBe('done')
  } finally {
    await setReviewLanguage(daemon, 'en-US')
    await other.close()
    rmSync(world.repoDir, { recursive: true, force: true })
  }
})
