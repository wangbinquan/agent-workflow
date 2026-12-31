// An audit behind a git wrapper has a question that only the coder in the wrapper can answer. The wrapper has finished by
// then. Giving the coder the question used to be refused; now the page says beforehand what will run again, and once the
// answer is sent the wrapper goes on.
//
// Only the built program shows all of it at once: the sentence comes from what the server knows about the runs, the
// wrapper is run by the real scheduler, and the run history names its second run. That the coder hears the answer, and
// that the audit gets the files of both runs, is checked by the plan of the stand-in below: a prompt without them fails
// the task.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

import { initGitRepo, repoRemoteUrl } from './command'
import { startDaemon, type DaemonHandle } from './harness'

test.setTimeout(300_000)

const CODER = 'finished-wrapper-coder'
const AUDITOR = 'finished-wrapper-auditor'
const WRAPPER_TITLE = '编码与自检'
const QUESTION = {
  id: 'q-canceled-order',
  title: '订单取消之后，地址还能改吗？',
  options: ['不能改', '可以改'],
}
const FIRST_FILE = 'src/order.ts'
const SECOND_FILE = 'src/order-state.ts'
const GOES_ON = `这个节点在“${WRAPPER_TITLE}”里，那里已经跑完。下发后“${WRAPPER_TITLE}”接着跑：这个节点和它后面的节点再执行一次，然后是“${WRAPPER_TITLE}”后面用到它结果的节点。其中的评审会再问一次，已经通过的也一样。`

const PLAN = {
  version: 1,
  agents: {
    [CODER]: [
      {
        writeFiles: { [FIRST_FILE]: 'export const addressEditable = true\n' },
        output: { summary: 'the address can be changed' },
      },
      {
        requirePrompt: [QUESTION.title, `User chose: "${QUESTION.options[0]}"`],
        writeFiles: { [SECOND_FILE]: 'export const closed = ["canceled"]\n' },
        output: { summary: 'the address of a canceled order stays' },
      },
    ],
    [AUDITOR]: [
      {
        requirePrompt: [FIRST_FILE],
        clarify: { questions: [{ ...QUESTION, kind: 'single', recommended: false }] },
      },
      { requirePrompt: [FIRST_FILE, SECOND_FILE], output: { verdict: 'pass' } },
    ],
  },
}

let daemon: DaemonHandle
let root = ''
let taskId = ''
let clarifyRunId = ''

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${daemon.baseUrl}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
  })
  const body = await res.text()
  expect(res.ok, `${path}: ${res.status} ${body}`).toBe(true)
  return JSON.parse(body) as T
}

const post = <T>(path: string, payload: unknown): Promise<T> =>
  api<T>(path, { method: 'POST', body: JSON.stringify(payload) })

/** Waits for the state, and stops at once with the task's own message when it can no longer be reached. */
async function waitForTask(status: 'awaiting_human' | 'done'): Promise<void> {
  let task = { status: 'pending', errorMessage: null as string | null }
  await expect
    .poll(
      async () => {
        task = await api<typeof task>(`/api/tasks/${taskId}`)
        return [status, 'failed', 'canceled', 'interrupted', 'done'].includes(task.status)
      },
      { timeout: 180_000, message: `the task did not get to ${status}` },
    )
    .toBe(true)
  expect(task.status, task.errorMessage ?? undefined).toBe(status)
}

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aw-finished-wrapper-'))
  const planFile = join(root, 'plan.json')
  const stateDir = join(root, 'state')
  const repoDir = join(root, 'repo')
  mkdirSync(stateDir)
  mkdirSync(repoDir)
  writeFileSync(planFile, JSON.stringify(PLAN))
  writeFileSync(join(repoDir, 'README.md'), '# orders\n')
  initGitRepo(repoDir)

  daemon = await startDaemon({
    stubMode: 'runtime-scenario',
    extraEnv: { SCENARIO_PLAN_FILE: planFile, SCENARIO_STATE_DIR: stateDir },
    // A second try would take the next step of the plan and hide a prompt that lacks something.
    configOverrides: { defaultNodeRetries: 0, sessionRestartBudget: 0 },
  })

  // An administrator's page follows the language of the service, whatever the browser remembers.
  await api('/api/config', { method: 'PUT', body: JSON.stringify({ language: 'zh-CN' }) })

  const coder = await post<{ id: string }>('/api/agents', {
    name: CODER,
    description: 'writes the change',
    outputs: ['summary'],
    outputKinds: { summary: 'string' },
    readonly: false,
    bodyMd: 'Write the change.',
  })
  const auditor = await post<{ id: string }>('/api/agents', {
    name: AUDITOR,
    description: 'audits the change',
    outputs: ['verdict'],
    outputKinds: { verdict: 'string' },
    readonly: true,
    bodyMd: 'Audit the change.',
  })
  // The scope of a call, by which the plan counts, is the node: its folder is another one in every run.
  const prompt = (nodeId: string, text: string) =>
    `AW_SCENARIO_TASK={{__task_id__}}\nAW_SCENARIO_NODE=${nodeId}\n${text}`
  const workflow = await post<{ id: string }>('/api/workflows', {
    name: 'question-to-finished-wrapper',
    description: 'A git wrapper around the coder, and an audit of what it changed.',
    definition: {
      $schema_version: 4,
      inputs: [{ kind: 'text', key: 'request', label: 'Request', required: true }],
      nodes: [
        { id: 'request', kind: 'input', inputKey: 'request', position: { x: 20, y: 180 } },
        {
          id: 'build',
          kind: 'wrapper-git',
          title: WRAPPER_TITLE,
          nodeIds: ['code'],
          position: { x: 260, y: 80 },
          size: { width: 420, height: 280 },
        },
        {
          id: 'code',
          kind: 'agent-single',
          title: '编码',
          agentId: coder.id,
          promptTemplate: prompt('code', 'request={{request}}'),
          position: { x: 350, y: 170 },
        },
        {
          id: 'audit',
          kind: 'agent-single',
          title: '审计',
          agentId: auditor.id,
          promptTemplate: prompt('audit', 'changed files:\n{{changed}}'),
          position: { x: 780, y: 180 },
        },
        { id: 'ask', kind: 'clarify', title: '审计的问题', position: { x: 780, y: 420 } },
        {
          id: 'result',
          kind: 'output',
          ports: [{ name: 'verdict', bind: { nodeId: 'audit', portName: 'verdict' } }],
          position: { x: 1120, y: 180 },
        },
      ],
      edges: [
        {
          id: 'request-code',
          source: { nodeId: 'request', portName: 'request' },
          target: { nodeId: 'code', portName: 'request' },
        },
        {
          id: 'build-audit',
          source: { nodeId: 'build', portName: 'git_diff' },
          target: { nodeId: 'audit', portName: 'changed' },
        },
        {
          id: 'audit-ask',
          source: { nodeId: 'audit', portName: '__clarify__' },
          target: { nodeId: 'ask', portName: 'questions' },
        },
        {
          id: 'ask-audit',
          source: { nodeId: 'ask', portName: 'answers' },
          target: { nodeId: 'audit', portName: '__clarify_response__' },
        },
        {
          id: 'audit-result',
          source: { nodeId: 'audit', portName: 'verdict' },
          target: { nodeId: 'result', portName: 'verdict' },
        },
      ],
    },
  })
  const task = await post<{ id: string }>('/api/tasks', {
    name: 'question-to-finished-wrapper',
    workflowId: workflow.id,
    repoUrl: repoRemoteUrl(repoDir),
    ref: 'main',
    inputs: { request: 'let customers change the address of an order' },
  })
  taskId = task.id
  await waitForTask('awaiting_human')
  const rounds = await api<Array<{ intermediaryNodeRunId: string }>>(
    `/api/clarify?status=awaiting_human&taskId=${encodeURIComponent(taskId)}`,
  )
  clarifyRunId = rounds[0]!.intermediaryNodeRunId
})

test.afterAll(async () => {
  if (daemon !== undefined) await daemon.stop()
  if (root !== '') rmSync(root, { recursive: true, force: true })
})

test('a question for the coder in a finished git wrapper: the page says what runs again, and the wrapper goes on', async ({
  page,
}) => {
  await page.addInitScript(
    ({ baseUrl, token }) => {
      window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
      window.localStorage.setItem('agent-workflow.token', token)
      window.localStorage.setItem('aw-language', 'zh-CN')
    },
    { baseUrl: daemon.baseUrl, token: daemon.token },
  )
  await page.setViewportSize({ width: 1536, height: 900 })
  const open = (path: string) => page.goto(`${daemon.baseUrl}${path}`)
  const answerPage = `/clarify/${encodeURIComponent(clarifyRunId)}`
  const board = `/tasks/${encodeURIComponent(taskId)}?tab=task-questions`
  const hints = page.locator('[data-testid^="tq-dispatch-hint-"]')
  const question = page.getByTestId(`clarify-question-${QUESTION.id}`)
  const picker = page.getByTestId(`clarify-handler-${QUESTION.id}`).getByRole('combobox')

  await test.step('the answer page says it as soon as the coder is chosen', async () => {
    await open(answerPage)
    await expect(question).toBeVisible({ timeout: 30_000 })
    await expect(picker).toContainText('审计')
    const hint = page.getByTestId(`clarify-handler-hint-${QUESTION.id}`)
    await expect(hint, 'the audit answers its own question: nothing goes on').toHaveCount(0)

    await picker.click()
    await page
      .locator('ul[role="listbox"].select__listbox--portal')
      .getByRole('option', { name: '编码', exact: true })
      .click()
    await expect(picker).toContainText('编码')
    await expect(hint).toHaveText(GOES_ON)
  })

  await test.step('the board says it on the row of the coder, and only there', async () => {
    const entries = await api<Array<{ id: string; roleKind: string }>>(
      `/api/tasks/${taskId}/questions`,
    )
    const given = entries.find((entry) => entry.roleKind === 'designer')
    expect(given, 'the question was not given to the coder').toBeDefined()

    await open(board)
    await expect(page.getByTestId(`tq-dispatch-hint-${given!.id}`)).toHaveText(GOES_ON, {
      timeout: 30_000,
    })
    await expect(hints).toHaveCount(1)
  })

  await test.step('the answered question waits on the board; sent from there, the task gets done', async () => {
    await open(answerPage)
    await question.locator('input[data-option-idx="0"]').check({ timeout: 30_000 })
    await page.getByTestId('clarify-submit-stop').click()
    await page.getByTestId('clarify-stop-confirm').click()
    // The page leaves once the answer is saved. The task then looks for work, finds the question unsent and waits again;
    // before that nothing can be sent.
    await page.waitForURL(`**/tasks/${encodeURIComponent(taskId)}**`, { timeout: 60_000 })
    await waitForTask('awaiting_human')

    await open(board)
    await expect(hints, 'the last look before sending').toHaveText(GOES_ON, { timeout: 30_000 })
    await page.getByTestId('tq-batch-dispatch').click()
    await expect(hints, 'what is sent needs no announcement').toHaveCount(0, {
      timeout: 60_000,
    })
    await waitForTask('done')
  })

  await test.step('the wrapper has two runs, and the history says that the second went on', async () => {
    await open(`/tasks/${encodeURIComponent(taskId)}`)
    const wrapper = page.locator('.react-flow__node[data-id="build"]')
    await expect(wrapper.locator('.canvas-node__title')).toHaveText(WRAPPER_TITLE, {
      timeout: 30_000,
    })
    await wrapper.locator('.canvas-node__header').click()
    await page.locator('aside.inspector').getByRole('tab', { name: '统计', exact: true }).click()
    await expect(
      page.getByTestId('stats-history-list').getByRole('button'),
      'the first run and the one that went on',
    ).toHaveText([/^首次执行/, /^接着跑/])
  })
})
