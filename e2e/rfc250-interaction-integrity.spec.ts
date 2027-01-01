// RFC-250 T36/T37 — Clarify durability real-browser interaction-integrity closure.
// Companion default-daemon surface cases (Memory, Scheduled, Changes, Inbox) run in
// `e2e/rfc250-interaction-integrity-surfaces.spec.ts` using `sharedBasicTest` (RFC-696 T3c).
//
// RFC-750 §8.5 — an answer the server has not confirmed stays in the browser that wrote it, comes
// back when the page is opened again, and never replaces an answer its writer has not seen. With the
// real IndexedDB and the real server: a case only decides what becomes of the request in between.

import type { Page } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { initGitRepo, repoRemoteUrl } from './command'
import {
  deferredGate,
  leaveForTask,
  onDraftSave,
  replyUnavailable,
  unconfirmedAnswers,
} from './helpers/clarifySaves'
import { expect, sharedClarifyTest as test, type DaemonHandle } from './shared-clarify-fixture'

let daemon: DaemonHandle | undefined
let ownedTempDirs: string[] = []

function requireDaemon(): DaemonHandle {
  if (daemon === undefined) throw new Error('RFC-250 interaction daemon is not running')
  return daemon
}

async function requestJson<T>(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
  token = requireDaemon().token,
): Promise<T> {
  const response = await fetch(`${requireDaemon().baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    throw new Error(
      `RFC-250 fixture ${method} ${path}: ${response.status} ${await response.text()}`,
    )
  }
  return (await response.json()) as T
}

function postJson<T>(path: string, body: unknown): Promise<T> {
  return requestJson('POST', path, body)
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

interface ClarifyFixture {
  taskId: string
  roundId: string
  nodeRunId: string
}

/** The stub asks once per agent name, and a daemon takes a name once: one of its own per case. */
async function seedClarifySession(agentName: string): Promise<ClarifyFixture> {
  const repoDir = mkdtempSync(join(tmpdir(), 'aw-rfc250-interaction-clarify-'))
  ownedTempDirs.push(repoDir)
  writeFileSync(join(repoDir, 'README.md'), '# RFC-250 clarify interaction fixture\n', 'utf8')
  initGitRepo(repoDir)

  const agentId = await createAgent(agentName, ['design'])
  const workflow = await postJson<{ id: string }>('/api/workflows', {
    name: `${agentName}-workflow`,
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
          agentName,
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

  const [session] = await requestJson<Array<{ id: string; intermediaryNodeRunId: string }>>(
    'GET',
    `/api/clarify?status=awaiting_human&taskId=${encodeURIComponent(task.id)}`,
  )
  if (session === undefined) throw new Error('RFC-250 Clarify fixture produced no session')
  return { taskId: task.id, roundId: session.id, nodeRunId: session.intermediaryNodeRunId }
}

/** A second person who may answer the rounds of this task; returns the token of the session. */
async function signInCollaborator(taskId: string, username: string): Promise<string> {
  const password = 'Rfc750-colleague!'
  const { id: userId } = await postJson<{ id: string }>('/api/users', {
    username,
    email: `${username}@example.com`,
    displayName: username,
    role: 'user',
    password,
  })
  await requestJson('PUT', `/api/tasks/${taskId}/members`, {
    members: [{ userId, role: 'collaborator' }],
  })
  const { sessionToken } = await postJson<{ sessionToken: string }>('/api/auth/login', {
    username,
    password,
  })
  return sessionToken
}

interface StoredDraft {
  selectedOptionIndices: number[]
  customText: string
  updatedAt: number | undefined
}

/** What the server holds of the round, by question. */
async function storedDrafts(nodeRunId: string): Promise<Record<string, StoredDraft>> {
  const { draftAnswers, answerAttributions } = await requestJson<{
    draftAnswers?: Record<string, Omit<StoredDraft, 'updatedAt'>> | null
    answerAttributions?: Record<string, { updatedAt: number }> | null
  }>('GET', `/api/clarify/${nodeRunId}`)
  return Object.fromEntries(
    Object.entries(draftAnswers ?? {}).map(([questionId, draft]) => [
      questionId,
      { ...draft, updatedAt: answerAttributions?.[questionId]?.updatedAt },
    ]),
  )
}

async function openRound(page: Page, nodeRunId: string): Promise<void> {
  await page.goto(`${requireDaemon().baseUrl}/clarify/${nodeRunId}`)
}

const databaseOption = (page: Page, name: 'Postgres' | 'SQLite') =>
  page.getByRole('radio', { name, exact: true })

const draftIndicator = (page: Page) => page.getByTestId('clarify-draft-indicator')

test.describe('RFC-250 interaction-integrity browser closure', () => {
  test.describe.configure({ mode: 'serial' })
  test.setTimeout(120_000)

  test.describe('Clarify durability', () => {
    test.beforeAll(async ({ clarifyDaemon }) => {
      ownedTempDirs = []
      daemon = clarifyDaemon
    })

    test.afterAll(async () => {
      daemon = undefined
      for (const path of ownedTempDirs) rmSync(path, { recursive: true, force: true })
      ownedTempDirs = []
    })

    test('Clarify late ack cannot bless the latest generation; retry preserves and saves it', async ({
      page,
    }) => {
      const { nodeRunId } = await seedClarifySession('rfc250-interaction-clarify-designer')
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

    test('Clarify answer whose save failed after leaving is restored and resent on reopening', async ({
      page,
    }) => {
      const { taskId, nodeRunId } = await seedClarifySession('rfc750-clarify-failed-after-leaving')
      const left = deferredGate()
      const resend = deferredGate()
      const saves = await onDraftSave(page, nodeRunId, async (route, nth) => {
        if (nth === 2) {
          await left.wait
          await replyUnavailable(route)
          return
        }
        if (nth > 2) await resend.wait
        await route.continue()
      })

      try {
        await primePage(page)
        await openRound(page, nodeRunId)
        await databaseOption(page, 'Postgres').click()
        await expect.poll(() => saves.length).toBe(1)
        await expect(draftIndicator(page)).toHaveAttribute('data-draft-status', 'saved')
        const { 'q-db': first } = await storedDrafts(nodeRunId)
        expect(first?.selectedOptionIndices).toEqual([0])

        await databaseOption(page, 'SQLite').click()
        await expect.poll(() => saves.length).toBe(2)
        await leaveForTask(page, taskId)
        const failed = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/clarify/${nodeRunId}/draft`) && response.status() === 503,
        )
        left.release()
        await failed

        await openRound(page, nodeRunId)
        // The server has an answer to this question too: the one that was stored before.
        await expect(databaseOption(page, 'SQLite')).toBeChecked()
        await expect.poll(() => saves.length).toBe(3)
        expect(saves[2]).toMatchObject({
          questionId: 'q-db',
          selectedOptionIndices: [1],
          ifUpdatedAt: first?.updatedAt,
        })
        await expect(draftIndicator(page)).toHaveAttribute('data-draft-status', 'saving')

        resend.release()
        await expect(draftIndicator(page)).toHaveAttribute('data-draft-status', 'saved')
        await expect(databaseOption(page, 'SQLite')).toBeChecked()
        await expect(page.getByTestId('clarify-kept-summary')).toHaveCount(0)
        await expect.poll(() => unconfirmedAnswers(page, nodeRunId)).toEqual([])
        expect((await storedDrafts(nodeRunId))['q-db']?.selectedOptionIndices).toEqual([1])
        expect(saves).toHaveLength(3)
      } finally {
        left.release()
        resend.release()
      }
    })

    test('Clarify edits made in two tabs both survive failed saves', async ({ page, context }) => {
      const { nodeRunId } = await seedClarifySession('rfc750-clarify-two-tabs')
      let reachable = false
      await onDraftSave(context, nodeRunId, (route) =>
        reachable ? route.continue() : replyUnavailable(route),
      )
      const other = await context.newPage()
      // Both are open before either is edited: neither tab shows what the other one writes.
      for (const tab of [page, other]) {
        await primePage(tab)
        await openRound(tab, nodeRunId)
        await expect(draftIndicator(tab)).toHaveAttribute('data-draft-status', 'saved')
      }
      const typescript = (tab: Page) =>
        tab.getByRole('checkbox', { name: 'TypeScript', exact: true })

      await databaseOption(page, 'Postgres').click()
      await expect(page.getByTestId('clarify-draft-local-only')).toBeVisible()
      await typescript(other).click()
      await expect(other.getByTestId('clarify-draft-local-only')).toBeVisible()
      expect(await storedDrafts(nodeRunId)).toEqual({})

      await other.close()
      reachable = true
      await openRound(page, nodeRunId)
      await expect(databaseOption(page, 'Postgres')).toBeChecked()
      await expect(typescript(page)).toBeChecked()
      await expect(draftIndicator(page)).toHaveAttribute('data-draft-status', 'saved')
      await expect.poll(() => unconfirmedAnswers(page, nodeRunId)).toEqual([])
      expect(await storedDrafts(nodeRunId)).toMatchObject({
        'q-db': { selectedOptionIndices: [0] },
        'q-lang': { selectedOptionIndices: [0] },
      })
    })

    test('Clarify save that reached the server without a reply is recognised on reopening', async ({
      page,
    }) => {
      // Blanks and line breaks as they were typed: an answer that has been through the server must
      // still count as the same one.
      const note = '  keep the order\n\n\tand what is around it  \n'
      const { taskId, nodeRunId } = await seedClarifySession('rfc750-clarify-unanswered-save')
      const left = deferredGate()
      let unanswered = 0
      const saves = await onDraftSave(page, nodeRunId, async (route) => {
        await left.wait
        await requestJson('PUT', `/api/clarify/${nodeRunId}/draft`, route.request().postDataJSON())
        await replyUnavailable(route)
        unanswered += 1
      })
      const languages = page.getByTestId('clarify-question-q-lang')

      try {
        await primePage(page)
        await openRound(page, nodeRunId)
        await databaseOption(page, 'SQLite').click()
        await languages.getByTestId('clarify-custom-checkbox').check()
        await languages.getByTestId('clarify-custom-textarea').fill(note)
        await expect.poll(() => saves.length).toBe(2)
        // They arrive only now. A page that is still open hears of them over the WebSocket, and that
        // settles them as well.
        await leaveForTask(page, taskId)
        left.release()
        await expect.poll(() => unanswered).toBe(2)
        expect(await storedDrafts(nodeRunId)).toMatchObject({
          'q-db': { selectedOptionIndices: [1] },
          'q-lang': { customText: note },
        })
        const kept = await unconfirmedAnswers(page, nodeRunId)
        expect(
          kept.map(({ questionId }) => questionId).sort(),
          'nobody told this browser that they were stored, so it must still keep both',
        ).toEqual(['q-db', 'q-lang'])

        await openRound(page, nodeRunId)
        await expect(databaseOption(page, 'SQLite')).toBeChecked()
        await expect(languages.getByTestId('clarify-custom-textarea')).toHaveValue(note)
        await expect(draftIndicator(page)).toHaveAttribute('data-draft-status', 'saved')
        await expect(page.getByTestId('clarify-kept-summary')).toHaveCount(0)
        await expect.poll(() => unconfirmedAnswers(page, nodeRunId)).toEqual([])
        // Nothing had to be sent once more to find that out.
        expect(saves).toHaveLength(2)
      } finally {
        left.release()
      }
    })

    test('Clarify answer a colleague changed meanwhile is offered, not overwritten', async ({
      page,
    }) => {
      const theirs = 'the colleague wrote this meanwhile'
      const { taskId, roundId, nodeRunId } = await seedClarifySession('rfc750-clarify-colleague')
      const colleague = await signInCollaborator(taskId, 'rfc750-colleague')
      let reachable = true
      const saves = await onDraftSave(page, nodeRunId, (route) =>
        reachable ? route.continue() : replyUnavailable(route),
      )

      await primePage(page)
      await openRound(page, nodeRunId)
      await databaseOption(page, 'Postgres').click()
      await expect.poll(() => saves.length).toBe(1)
      await expect(draftIndicator(page)).toHaveAttribute('data-draft-status', 'saved')
      reachable = false
      await databaseOption(page, 'SQLite').click()
      await expect(page.getByTestId('clarify-draft-local-only')).toBeVisible()
      await leaveForTask(page, taskId)
      await requestJson(
        'PUT',
        `/api/clarify/${nodeRunId}/draft`,
        { roundId, questionId: 'q-db', selectedOptionIndices: [], customText: theirs },
        colleague,
      )
      reachable = true

      await openRound(page, nodeRunId)
      const customText = page
        .getByTestId('clarify-question-q-db')
        .getByTestId('clarify-custom-textarea')
      await expect(customText).toHaveValue(theirs)
      const offer = page.getByTestId('clarify-kept-answers-q-db')
      await expect(offer).toContainText('the server now holds a different answer')
      await expect(offer).toContainText('SQLite')
      const { 'q-db': held } = await storedDrafts(nodeRunId)
      expect(held?.customText).toBe(theirs)
      expect(saves).toHaveLength(2)

      await offer.getByRole('button', { name: 'Use this answer', exact: true }).click()
      await expect.poll(() => saves.length).toBe(3)
      // The answer they saw, and no later one.
      expect(saves[2]).toMatchObject({
        questionId: 'q-db',
        selectedOptionIndices: [1],
        customText: '',
        ifUpdatedAt: held?.updatedAt,
      })
      await expect(databaseOption(page, 'SQLite')).toBeChecked()
      await expect(draftIndicator(page)).toHaveAttribute('data-draft-status', 'saved')
      await expect(offer).toHaveCount(0)
      await expect.poll(() => unconfirmedAnswers(page, nodeRunId)).toEqual([])
      expect((await storedDrafts(nodeRunId))['q-db']).toMatchObject({
        selectedOptionIndices: [1],
        customText: '',
      })
    })
  })
})
