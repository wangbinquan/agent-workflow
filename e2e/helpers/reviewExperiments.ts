import { randomUUID } from 'node:crypto'
import type {
  ReviewCheckDetail,
  ReviewTrialPreview,
} from '../../packages/shared/src/schemas/reviewCheck'
import {
  type EvaluationDetail,
  type EvaluationPreview,
} from '../../packages/shared/src/schemas/workflowEvaluation'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import {
  reviewWorkflowTemplate,
  type ReviewTaskOption,
  type ReviewMethod,
} from '../../packages/shared/src/schemas/reviewExperiment'
import { initGitRepo, repoRemoteUrl } from '../command'
import type { DaemonHandle } from '../harness'

export function experimentApi(daemon: DaemonHandle, token = daemon.token) {
  return async <T>(path: string, input?: object): Promise<T> => {
    const r = await fetch(daemon.baseUrl + path, {
      method: input ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(input ? { body: JSON.stringify(input) } : {}),
    })
    const text = await r.text()
    expect(r.ok, path + ' ' + r.status + ' ' + text.slice(0, 900)).toBe(true)
    return JSON.parse(text) as T
  }
}
export async function setReviewLanguage(daemon: DaemonHandle, language: 'zh-CN' | 'en-US') {
  const response = await fetch(daemon.baseUrl + '/api/config', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + daemon.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ language }),
  })
  expect(response.ok, 'Selecting the administrator language: ' + response.status).toBe(true)
}
export async function reviewLogin(
  page: Page,
  daemon: DaemonHandle,
  language: 'en-US' | 'zh-CN',
  token = daemon.token,
) {
  if (language === 'zh-CN') await setReviewLanguage(daemon, language)
  await page.addInitScript(
    ({ baseUrl, token, language }) => {
      localStorage.setItem('agent-workflow.baseUrl', baseUrl)
      localStorage.setItem('agent-workflow.token', token)
      localStorage.setItem('aw-language', language)
    },
    { baseUrl: daemon.baseUrl, token, language },
  )
}
export async function selectReviewer(page: Page, tag: string, keyboard: boolean) {
  const name = 'review-' + tag
  const field = page.getByTestId('evaluation-reviewer-input')
  // The initial list is unfiltered. Wait for the search for this reviewer,
  // not just a matching row in the list that the debounced query replaces.
  const searched = page.waitForResponse((r) => {
    const url = new URL(r.url())
    return url.pathname === '/api/users/search' && url.searchParams.get('q') === name
  })
  await field.fill(name)
  expect((await searched).ok()).toBe(true)
  const option = page.getByTestId('evaluation-reviewer-option-' + name)
  await expect(option).toHaveAttribute('aria-selected', 'true')
  if (keyboard) await field.press('Enter')
  else await option.click()
  await expect(page.getByTestId('evaluation-reviewer-remove-' + name)).toBeVisible()
  await expect(page.getByTestId('evaluation-preview')).toBeEnabled()
}

export async function secondReviewer(daemon: DaemonHandle, tag: string) {
  const api = experimentApi(daemon),
    username = 'review-' + tag,
    password = 'Testing-Review-702-Long!'
  const account = await api<{ id: string }>('/api/users', {
    username,
    displayName: username,
    email: username + '@example.com',
    role: 'admin',
    password,
  })
  const login = await api<{ sessionToken: string }>('/api/auth/login', { username, password })
  return { id: account.id, token: login.sessionToken }
}
export async function nativeReview(daemon: DaemonHandle, tag: string, existingUrl?: string) {
  const api = experimentApi(daemon)
  const repoDir = existingUrl ? '' : mkdtempSync(join(tmpdir(), 'aw-review-' + tag + '-'))
  if (!existingUrl) {
    writeFileSync(
      join(repoDir, 'notify.ts'),
      'export const notify = (a:string,b:string) => a + ":" + b\n',
    )
    initGitRepo(repoDir)
  }
  const name = 'designer-' + tag
  const agent = await api<{ id: string }>('/api/agents', {
    name,
    description: 'native review',
    outputs: ['answer'],
    outputKinds: { answer: 'markdown' },
    bodyMd: '',
  })
  const workflow = await api<{ id: string }>('/api/workflows', {
    name: 'source-' + tag,
    description: 'native review',
    definition: {
      $schema_version: 3,
      inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
      nodes: [
        { id: 'in', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
        {
          id: 'design',
          kind: 'agent-single',
          agentName: name,
          agentId: agent.id,
          promptTemplate: existingUrl
            ? 'RFC702-SOURCE-FIXTURE Design for {{topic}}.'
            : 'Design for {{topic}}.',
          position: { x: 320, y: 0 },
        },
        {
          id: 'review',
          kind: 'review',
          inputSource: { nodeId: 'design', portName: 'answer' },
          rerunnableOnReject: ['design'],
          rerunnableOnIterate: ['design'],
          position: { x: 640, y: 0 },
        },
      ],
      edges: [
        {
          id: 'topic',
          source: { nodeId: 'in', portName: 'topic' },
          target: { nodeId: 'design', portName: 'topic' },
        },
      ],
    },
  })
  async function launch(topic: string, relaunchFromTaskId?: string) {
    const task = await api<{ id: string }>('/api/tasks', {
      name: topic + ' ' + tag,
      workflowId: workflow.id,
      repoUrl: existingUrl ?? repoRemoteUrl(repoDir),
      ref: 'main',
      inputs: { topic },
      ...(relaunchFromTaskId ? { relaunchFromTaskId } : {}),
    })
    const pending = async () =>
      (
        await api<
          { taskId: string; nodeRunId: string; reviewIteration: number; awaitingReview: boolean }[]
        >('/api/reviews?status=pending')
      ).find((r) => r.taskId === task.id && r.awaitingReview)
    await expect.poll(pending, { timeout: 120000 }).toBeDefined()
    const review = (await pending())!
    const path = '/api/reviews/' + review.nodeRunId
    const origin = await api<{ currentVersion: { id: string }; currentBody: string }>(path)
    const quote = origin.currentBody.trim().split(/\s+/u)[0]!
    const comment = await api<{ id: string }>(path + '/comments', {
      quote,
      commentText: 'RFC702-NOTIFICATION · notify both subscribers',
    })
    await api(path + '/decision', { decision: 'approved', reviewIteration: review.reviewIteration })
    const option = (
      await api<{ items: ReviewTaskOption[] }>('/api/review-runs/targets?taskId=' + task.id)
    ).items[0]!
    expect(option.repos).toHaveLength(1)
    return {
      taskId: task.id,
      docVersionId: origin.currentVersion.id,
      commentId: comment.id,
      repoId: option.repos[0]!.id,
      nodeRunId: review.nodeRunId,
    }
  }
  return { repoDir, launch, workflowId: workflow.id }
}
export async function reviewMethod(daemon: DaemonHandle, tag: string, model: string, extra = '') {
  const api = experimentApi(daemon)
  const runtime = 'runtime-' + tag,
    name = 'inspect-' + tag
  await api('/api/runtimes', {
    name: runtime,
    protocol: 'opencode',
    binaryPath: daemon.stubOpencode,
    probe: false,
    model,
  })
  const agent = await api<{ id: string }>('/api/agents', {
    name,
    description: 'review fixture',
    runtime,
    permission: { '*': 'deny' },
    inputs: [{ name: 'reviewSample', kind: 'string' }],
    outputs: ['reviewResult'],
    bodyMd: 'Isolated reviewer',
  })
  const definition = reviewWorkflowTemplate(
    { id: agent.id, name },
    'RFC703-REVIEW-FIXTURE ' + extra,
  )
  const row = await api<{ id: string }>('/api/workflows', {
    name: 'workflow-' + tag,
    description: 'review fixture',
    definition,
  })
  const value = (await api<{ items: ReviewMethod[] }>('/api/review-runs/methods')).items.find(
    (r) => r.id === row.id,
  )
  expect(value?.limitations).toEqual([])
  return value!
}

// A design comment is provenance only. Carry its original document through
// a separately mounted public task, a reviewed trial and a frozen pair.
export async function compareDesignComment(
  page: Page,
  daemon: DaemonHandle,
  repositoryUrl: string,
  repoId: string,
  caseId: string,
  reviewId: string,
  commentId: string,
) {
  const api = experimentApi(daemon)
  const tag = randomUUID().slice(0, 8)
  await page.goto(daemon.baseUrl + '/reviews/' + reviewId)
  await page.getByRole('button', { name: 'Check next time' }).first().click()
  const dialog = page.getByRole('dialog').last()
  await expect(dialog).toContainText('This design comment is a source only')
  const posted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/review-checks'),
  )
  await dialog.getByRole('button', { name: 'Save source' }).press('Enter')
  const draft = (await (await posted).json()) as ReviewCheckDetail
  expect(draft.sources[0]).toMatchObject({
    repoId,
    sourceCaseId: caseId,
    nodeRunId: reviewId,
    commentId,
    decision: 'approved',
  })
  expect(await api('/api/review-runs/targets?taskId=' + draft.sources[0]!.taskId)).toMatchObject({
    items: [],
  })
  await expect(page.getByRole('link', { name: /Review document v/ })).toHaveAttribute(
    'href',
    /version=/,
  )
  const path = '/api/review-checks/' + draft.id
  const method = await reviewMethod(daemon, tag, 'fixture/reviewer-202612')
  const reviewer = await secondReviewer(daemon, tag)
  const { launch } = await nativeReview(daemon, tag, repositoryUrl)
  const target = await launch('missed-delivery')
  expect(target.repoId).toBe(repoId)
  const content = {
    ...draft.revisions[0]!.content,
    name: 'Delivery after recovery',
    constraint: 'Inspect each recipient',
    counterexample: 'Inspect recovery with simultaneous alerts',
    expected: 'Separate messages for both contacts',
    expectationSource: 'Contract 5',
    observed: 'One message',
    repair: 'Do not merge subscribers',
    applies: 'Active subscriptions',
    exceptions: 'Disabled contact',
    method: { kind: 'manual', steps: 'Count deliveries', requiredEvidence: 'log' },
  }
  const revised = await api<ReviewCheckDetail>(path + '/revisions', {
    content,
    expectedRevision: 1,
    expectedVersion: draft.version,
    requestId: randomUUID(),
  })
  const live = await api<ReviewCheckDetail>(path + '/actions', {
    action: 'confirm',
    expectedRevision: 2,
    activeRevision: null,
    expectedVersion: revised.version,
    requestId: randomUUID(),
  })
  const request = {
    revision: 2,
    target: { taskId: target.taskId, repoId, paths: ['README.md'] },
    budget: { maxTotalTokens: 100000, maxDurationMs: 60000 },
  }
  const plan = await api<ReviewTrialPreview>(path + '/trials/preview', request)
  expect(plan.limitations).toEqual([])
  expect(plan.relation).toBe('independent')
  const { trialId } = await api<{ trialId: string }>(path + '/trials', {
    ...request,
    requestId: randomUUID(),
    expectedVersion: live.version,
    targetDigest: plan.target.digest,
    methodDigest: plan.methodDigest,
  })
  const trial = '/api/check-trials/' + encodeURIComponent(trialId)
  await api(trial + '/observations', {
    requestId: randomUUID(),
    expectedSequence: 0,
    result: 'failed',
    actual: 'one delivery',
    evidence: [{ name: 'log', content: 'one recipient' }],
  })
  const judged = await api<ReviewCheckDetail>(trial + '/judgments', {
    requestId: randomUUID(),
    expectedSequence: 0,
    classification: 'new-finding',
    explanation: 'Only one delivery reached a recipient',
    observedFailure: 'One receipt missing',
    independentExpectation: 'Delivery contract 5',
    originalCheckEvidence: 'old tests passed',
    originalCandidate: plan.target.candidate,
    evidenceRefs: ['log'],
    replacementReason: '',
    confirmed: true,
  })
  expect(judged.stats.newFindings).toBe(1)
  const third = await api<ReviewCheckDetail>(path + '/revisions', {
    content: { ...content, name: 'Later edit' },
    expectedRevision: 2,
    expectedVersion: judged.version,
    requestId: randomUUID(),
  })
  await api(path + '/actions', {
    action: 'confirm',
    expectedRevision: 3,
    activeRevision: 2,
    expectedVersion: third.version,
    requestId: randomUUID(),
  })
  await page.reload()
  await page.getByRole('radio', { name: 'Results', exact: true }).press('Enter')
  await page.getByRole('button', { name: 'Add to evaluation' }).press('Enter')
  const wizard = page.getByRole('dialog', { name: 'New comparison' })
  await expect(wizard.getByRole('textbox', { name: /Evaluation name/ })).toHaveValue(content.name)
  await wizard.getByRole('combobox', { name: 'A · Review workflow' }).press('Enter')
  await page
    .getByRole('option', { name: new RegExp(method.name) })
    .first()
    .click()
  await wizard.getByRole('textbox', { name: /Append instructions/ }).fill('Examine recovery events')
  await wizard.getByTestId('stepper-next').press('Enter')
  await expect(wizard.getByText('Linked check · v2 · ' + draft.id)).toBeVisible()
  await expect(wizard.getByRole('textbox', { name: /Candidate files/ })).toHaveValue('README.md')
  await expect(wizard.getByRole('textbox', { name: /Execution input/ })).toHaveValue(
    content.counterexample,
  )
  await expect(wizard.getByRole('textbox', { name: /Independent reference/ })).toHaveValue(
    'Delivery contract 5',
  )
  await wizard.getByText('I verified these are the pre-fix materials').click()
  await wizard.getByTestId('stepper-next').press('Enter')
  await selectReviewer(page, tag, true)
  const base = '/api/workflow-evaluations'
  const previewed = page.waitForResponse(
    (r) => r.url().endsWith(base + '/preview') && r.request().method() === 'POST',
  )
  await wizard.getByTestId('evaluation-preview').press('Enter')
  expect(((await (await previewed).json()) as EvaluationPreview).blockers).toEqual([])
  await wizard.getByTestId('evaluation-ack').press('Space')
  const frozen = page.waitForResponse(
    (r) => r.url().endsWith(base) && r.request().method() === 'POST',
  )
  await wizard.getByTestId('evaluation-run').press('Enter')
  const batch = (await (await frozen).json()) as EvaluationDetail
  expect(batch.spec.reviewerId).toBe(reviewer.id)
  const trialRef = {
    id: draft.id,
    revision: 2,
    trial: { id: trialId, sequence: 1, digest: plan.target.digest },
  }
  expect(batch.spec.cases[0]).toMatchObject({
    checkRef: trialRef,
    partition: 'development',
    target: request.target,
  })
  const archived = await api<EvaluationDetail>(base + '/' + batch.id + '?materials=1')
  expect(archived.preview.samples[0]).toMatchObject({
    checkRef: trialRef,
    snapshot: { digest: plan.target.digest },
    trialEvidence: { id: trialId, observedFailure: 'One receipt missing' },
  })
  expect(archived.preview.materials?.[0]?.files[0]?.content).toContain('Existing repository')
  expect(await api(base + '?checkId=' + draft.id)).toMatchObject({
    total: 1,
    items: [{ id: batch.id }],
  })
  await page.getByRole('tab', { name: 'Manifest', exact: true }).press('Enter')
  await page
    .locator('summary')
    .filter({ hasText: 'Q1 · ' + content.name })
    .click()
  await page.getByRole('button', { name: 'View check v2' }).press('Enter')
  const pinned = page.getByRole('dialog').last()
  await expect(pinned.getByRole('heading', { name: content.name + ' · v2' })).toBeVisible()
  await expect(pinned.getByRole('button', { name: 'Save draft' })).toHaveCount(0)
  await expect(pinned.getByRole('link', { name: /Review document v/ })).toHaveAttribute(
    'href',
    new RegExp('/reviews/' + reviewId + '\\?version='),
  )
  await page.keyboard.press('Escape')
  await expect(page.getByRole('tab', { name: 'Manifest', exact: true })).toBeVisible()
  await page.locator('summary').filter({ hasText: 'Selected trial and judgment' }).click()
  await page.getByRole('button', { name: 'View trial v2' }).press('Enter')
  await expect(pinned.getByRole('heading', { name: content.name + ' · v2' })).toBeVisible()
  // The collapsed raw receipt also contains the observation text.
  await expect(
    pinned.getByText('one delivery', { exact: true }).filter({ visible: true }),
  ).toBeVisible()
  const evidence = pinned
    .locator('details')
    .filter({ has: page.locator('summary', { hasText: /^log$/ }) })
  await evidence.locator('summary').click()
  await expect(evidence.getByText('one recipient', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
}
