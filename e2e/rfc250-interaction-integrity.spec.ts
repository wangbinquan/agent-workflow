// RFC-250 T36/T37 — Clarify durability real-browser interaction-integrity closure.
// Companion default-daemon surface cases (Memory, Scheduled, Changes, Inbox) run in
// `e2e/rfc250-interaction-integrity-surfaces.spec.ts` using `sharedBasicTest` (RFC-696 T3c).

import { expect, test, type Page } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { initGitRepo, repoRemoteUrl } from './command'
import { startDaemon, type DaemonHandle } from './harness'

let daemon: DaemonHandle | undefined
let ownedTempDirs: string[] = []

function requireDaemon(): DaemonHandle {
  if (daemon === undefined) throw new Error('RFC-250 interaction daemon is not running')
  return daemon
}

function authHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${requireDaemon().token}`,
    'Content-Type': 'application/json',
  }
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${requireDaemon().baseUrl}${path}`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    throw new Error(`RFC-250 fixture POST ${path}: ${response.status} ${await response.text()}`)
  }
  return (await response.json()) as T
}

async function primePage(
  page: Page,
  options: {
    viewport?: { width: number; height: number }
    language?: 'en-US' | 'zh-CN'
  } = {},
): Promise<void> {
  const d = requireDaemon()
  await page.setViewportSize(options.viewport ?? { width: 1280, height: 800 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(
    ({ baseUrl, token, language }) => {
      window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
      window.localStorage.setItem('agent-workflow.token', token)
      window.localStorage.setItem('aw-language', language)
    },
    { baseUrl: d.baseUrl, token: d.token, language: options.language ?? 'en-US' },
  )
}

interface DeferredGate {
  wait: Promise<void>
  release: () => void
}

function deferredGate(): DeferredGate {
  let resolveGate!: () => void
  let released = false
  const wait = new Promise<void>((resolvePromise) => {
    resolveGate = resolvePromise
  })
  return {
    wait,
    release: () => {
      if (released) return
      released = true
      resolveGate()
    },
  }
}

async function waitForTaskStatus(taskId: string, expected: string): Promise<void> {
  const d = requireDaemon()
  await expect
    .poll(
      async () => {
        const response = await fetch(`${d.baseUrl}/api/tasks/${taskId}`, {
          headers: { Authorization: `Bearer ${d.token}` },
        })
        if (!response.ok) return `http-${response.status}`
        return ((await response.json()) as { status: string }).status
      },
      { timeout: 30_000 },
    )
    .toBe(expected)
}

async function createAgent(name: string, outputs: string[] = ['answer']): Promise<string> {
  const created = await postJson<{ id: string }>('/api/agents', {
    name,
    description: 'Deterministic RFC-250 interaction fixture',
    outputs,
    outputKinds: Object.fromEntries(outputs.map((output) => [output, 'markdown'])),
    readonly: true,
    bodyMd: '',
  })
  return created.id
}

async function seedClarifySession(): Promise<string> {
  const repoDir = mkdtempSync(join(tmpdir(), 'aw-rfc250-interaction-clarify-'))
  ownedTempDirs.push(repoDir)
  writeFileSync(join(repoDir, 'README.md'), '# RFC-250 clarify interaction fixture\n', 'utf8')
  initGitRepo(repoDir)

  const agentId = await createAgent('rfc250-interaction-clarify-designer', ['design'])
  const workflow = await postJson<{ id: string }>('/api/workflows', {
    name: 'rfc250-interaction-clarify-workflow',
    description: 'Deterministic Clarify generation fixture',
    definition: {
      $schema_version: 3,
      inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
        {
          id: 'designer',
          kind: 'agent-single',
          agentId,
          agentName: 'rfc250-interaction-clarify-designer',
          promptTemplate: 'Design for {{topic}}.',
          position: { x: 320, y: 0 },
        },
        {
          id: 'clarify_1',
          kind: 'clarify',
          title: 'Clarify design',
          description: 'Ask before producing the document.',
          position: { x: 560, y: 160 },
        },
        {
          id: 'review_design',
          kind: 'review',
          title: 'Review design',
          description: '',
          inputSource: { nodeId: 'designer', portName: 'design' },
          rerunnableOnReject: [],
          rerunnableOnIterate: [],
          rollbackFilesOnReject: false,
          rollbackFilesOnIterate: false,
          position: { x: 640, y: 0 },
        },
        {
          id: 'out_1',
          kind: 'output',
          ports: [{ name: 'doc', bind: { nodeId: 'review_design', portName: 'approved_doc' } }],
          position: { x: 960, y: 0 },
        },
      ],
      edges: [
        {
          id: 'e_in_designer',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'designer', portName: 'topic' },
        },
        {
          id: 'e_clarify_ask',
          source: { nodeId: 'designer', portName: '__clarify__' },
          target: { nodeId: 'clarify_1', portName: 'questions' },
        },
        {
          id: 'e_clarify_answer',
          source: { nodeId: 'clarify_1', portName: 'answers' },
          target: { nodeId: 'designer', portName: '__clarify_response__' },
        },
        {
          id: 'e_designer_review',
          source: { nodeId: 'designer', portName: 'design' },
          target: { nodeId: 'review_design', portName: '__review_input__' },
        },
        {
          id: 'e_review_output',
          source: { nodeId: 'review_design', portName: 'approved_doc' },
          target: { nodeId: 'out_1', portName: 'doc' },
        },
      ],
    },
  })

  const task = await postJson<{ id: string }>('/api/tasks', {
    workflowId: workflow.id,
    name: 'RFC-250 latest Clarify generation',
    repoUrl: repoRemoteUrl(repoDir),
    ref: 'main',
    inputs: { topic: 'durable interaction state' },
  })
  await waitForTaskStatus(task.id, 'awaiting_human')

  const d = requireDaemon()
  const response = await fetch(
    `${d.baseUrl}/api/clarify?status=awaiting_human&taskId=${encodeURIComponent(task.id)}`,
    { headers: { Authorization: `Bearer ${d.token}` } },
  )
  if (!response.ok) throw new Error(`RFC-250 Clarify fixture failed: ${response.status}`)
  const sessions = (await response.json()) as Array<{ intermediaryNodeRunId: string }>
  const nodeRunId = sessions[0]?.intermediaryNodeRunId
  if (nodeRunId === undefined) throw new Error('RFC-250 Clarify fixture produced no session')
  return nodeRunId
}

test.describe('RFC-250 interaction-integrity browser closure', () => {
  test.describe.configure({ mode: 'serial' })
  test.setTimeout(120_000)

  test.describe('Clarify durability', () => {
    test.beforeAll(async () => {
      ownedTempDirs = []
      const stubState = mkdtempSync(join(tmpdir(), 'aw-rfc250-interaction-clarify-state-'))
      ownedTempDirs.push(stubState)
      daemon = await startDaemon({
        stubMode: 'clarify',
        extraEnv: { CLARIFY_STUB_STATE: stubState },
      })
    })

    test.afterAll(async () => {
      const active = daemon
      daemon = undefined
      if (active !== undefined) await active.stop()
      for (const path of ownedTempDirs) rmSync(path, { recursive: true, force: true })
      ownedTempDirs = []
    })

    test('Clarify late ack cannot bless the latest generation; retry preserves and saves it', async ({
      page,
    }) => {
      const nodeRunId = await seedClarifySession()
      const firstPutGate = deferredGate()
      const putBodies: Array<{ selectedOptionIndices: number[]; questionId: string }> = []
      await page.route(`**/api/clarify/${nodeRunId}/draft`, async (route) => {
        if (route.request().method() !== 'PUT') {
          await route.continue()
          return
        }
        const body = route.request().postDataJSON() as {
          selectedOptionIndices: number[]
          questionId: string
        }
        putBodies.push(body)
        if (putBodies.length === 1) {
          await firstPutGate.wait
          await route.fulfill({ json: { ok: true } })
          return
        }
        if (putBodies.length === 2) {
          await route.fulfill({
            status: 503,
            json: { code: 'draft-sync-unavailable', message: 'draft sync unavailable' },
          })
          return
        }
        await route.continue()
      })

      try {
        await primePage(page)
        await page.goto(`${requireDaemon().baseUrl}/clarify/${nodeRunId}`)
        const indicator = page.getByTestId('clarify-draft-indicator')
        await expect(indicator).toHaveAttribute('data-draft-status', 'saved')

        const postgres = page.getByRole('radio', { name: 'Postgres', exact: true })
        const sqlite = page.getByRole('radio', { name: 'SQLite', exact: true })
        await postgres.click()
        await expect.poll(() => putBodies.length).toBe(1)

        // Queue a newer answer while the first generation is still in flight.
        await sqlite.click()
        await expect(sqlite).toBeChecked()
        firstPutGate.release()

        await expect.poll(() => putBodies.length).toBe(2)
        await expect(page.getByTestId('clarify-draft-local-only')).toBeVisible()
        await expect(indicator).toHaveAttribute('data-draft-status', 'local-only')
        await expect(sqlite).toBeChecked()
        await expect(postgres).not.toBeChecked()
        expect(putBodies.map((body) => body.selectedOptionIndices)).toEqual([[0], [1]])
        expect(putBodies.every((body) => body.questionId === 'q-db')).toBe(true)

        await page.getByTestId('clarify-draft-server-retry').click()
        await expect.poll(() => putBodies.length).toBe(3)
        expect(putBodies[2]?.selectedOptionIndices).toEqual([1])
        await expect(indicator).toHaveAttribute('data-draft-status', 'saved')
        await expect(page.getByTestId('clarify-draft-local-only')).toBeHidden()
        await expect(sqlite).toBeChecked()
      } finally {
        firstPutGate.release()
      }
    })
  })
})
