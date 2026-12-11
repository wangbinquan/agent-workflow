// RFC-634: shared workflow editor E2E harness for `e2e/workflow-editor.spec.ts`
// and `e2e/workflow-editor-inspector.spec.ts`.

import { expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startDaemon, type DaemonHandle } from '../harness'
import { initGitRepo } from '../command'

export interface WorkflowEditorSuite {
  setup(sharedDaemon?: DaemonHandle): Promise<void>
  beforeEach(): Promise<void>
  teardown(): Promise<void>
  getDaemon(): DaemonHandle
  getWorkflowId(): string
  setWorkflowId(id: string): void
  getSeededAgentAId(): string
  seedWorkflow(definition?: Record<string, unknown>): Promise<string>
  openEditor(page: Page, expectedNodeCount?: number): Promise<void>
  waitForCameraSettled(page: Page): Promise<void>
  expectEditorAxeClean(page: Page, label: string): Promise<void>
  useLargeAgentCatalog(page: Page, total?: number): Promise<void>
}

async function primeAuth(page: Page, d: DaemonHandle): Promise<void> {
  await page.addInitScript(
    ({ baseUrl, token }) => {
      try {
        window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
        window.localStorage.setItem('agent-workflow.token', token)
        window.localStorage.setItem('aw-language', 'en-US')
      } catch {
        /* ignore */
      }
    },
    { baseUrl: d.baseUrl, token: d.token },
  )
}

/**
 * React Flow updates the viewport through an animated transform. Geometry and
 * hit-testing are trustworthy only after the same transform is observed on
 * two consecutive frames.
 */
export async function waitForCameraSettled(page: Page): Promise<void> {
  // Wait for WorkflowCanvas's initial camera fit/focus to complete before sampling viewport
  // stability; otherwise a slow WebKit ResizeObserver can leave the pre-fit `translate(0,0)`
  // transform unchanged across two poll ticks and let the next click race the camera jump
  // (observed on macOS WebKit shard 4/4 in e2e-webkit-nightly 47341762108).
  const canvas = page.locator('.workflow-canvas')
  if ((await canvas.getAttribute('data-camera-ready')) !== null) {
    await expect(canvas).toHaveAttribute('data-camera-ready', 'true')
  }
  const viewport = page.locator('.react-flow__viewport')
  let previous: string | null = null
  await expect
    .poll(
      async () => {
        const current = await viewport.getAttribute('style')
        const stable = current !== null && current === previous
        previous = current
        return stable
      },
      {
        message: 'React Flow camera did not settle before geometry was sampled',
        intervals: [120, 120, 120, 120, 120, 120, 120, 120],
      },
    )
    .toBe(true)
}

export async function expectEditorAxeClean(page: Page, label: string): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa'])
    .exclude('.react-flow__renderer')
    .exclude('.react-flow__attribution')
    .analyze()
  const blocking = result.violations.filter(
    (violation) => violation.impact === 'critical' || violation.impact === 'serious',
  )
  expect(
    blocking.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      targets: violation.nodes.map((node) => node.target.join(' ')),
    })),
    `${label} axe violations`,
  ).toEqual([])
}

export async function useLargeAgentCatalog(page: Page, total = 50): Promise<void> {
  await page.route(/\/api\/agents(?:\?.*)?$/, async (route) => {
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    const existing = (await response.json()) as Array<Record<string, unknown>>
    const template = existing[0]
    if (template === undefined) throw new Error('large Agent catalog needs one seeded template')
    const synthetic = Array.from({ length: Math.max(0, total - existing.length) }, (_, index) => ({
      ...template,
      id: `rfc219-agent-${index}`,
      name:
        index === 0
          ? 'rfc219-agent-with-a-name-long-enough-to-prove-the-type-chip-never-overlaps'
          : `rfc219-agent-${String(index).padStart(2, '0')}`,
      description: `RFC-219 large catalog capability ${index}`,
    }))
    await route.fulfill({ response, json: [...existing, ...synthetic] })
  })
}

interface SharedWorkflowEditorState {
  readonly agentAIdPromise: Promise<string>
  workflowSequence: number
}

const sharedEditorStateByDaemon = new WeakMap<DaemonHandle, SharedWorkflowEditorState>()

export function createWorkflowEditorSuite(): WorkflowEditorSuite {
  let daemon: DaemonHandle | undefined
  let ownsDaemon = false
  let repoDir: string | undefined
  let workflowId = ''
  let seededAgentAId = ''

  async function seedAgent(targetDaemon: DaemonHandle, name: string): Promise<string> {
    const res = await fetch(`${targetDaemon.baseUrl}/api/agents`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${targetDaemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name,
        description: 'W2-3 editor fixture',
        outputs: ['answer'],
        outputKinds: { answer: 'markdown' },
        readonly: true,
        bodyMd: '',
      }),
    })
    if (res.ok) {
      return ((await res.json()) as { id: string }).id
    }
    if (res.status === 409) {
      const listRes = await fetch(`${targetDaemon.baseUrl}/api/agents`, {
        headers: { Authorization: `Bearer ${targetDaemon.token}` },
      })
      if (listRes.ok) {
        const list = (await listRes.json()) as Array<{ id: string; name: string }>
        const existing = list.find((item) => item.name === name)
        if (existing) return existing.id
      }
      throw new Error(`seedAgent ${name}: duplicate fixture`)
    }
    throw new Error(`seedAgent ${name}: ${res.status}`)
  }

  function nextWorkflowSequence(targetDaemon: DaemonHandle): number {
    const state = sharedEditorStateByDaemon.get(targetDaemon)
    if (!state) throw new Error('workflow editor state not initialized for daemon')
    state.workflowSequence += 1
    return state.workflowSequence
  }

  async function seedWorkflow(definition?: Record<string, unknown>): Promise<string> {
    if (daemon === undefined) throw new Error('workflow editor daemon not started')
    const persistedDefinition = definition ?? {
      $schema_version: 3,
      inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
        {
          id: 'agent_1',
          kind: 'agent-single',
          agentId: seededAgentAId,
          agentName: 'w2-3-agent-a',
          promptTemplate: 'Describe {{topic}}.',
          position: { x: 320, y: 0 },
        },
        {
          id: 'out_1',
          kind: 'output',
          ports: [{ name: 'answer', bind: { nodeId: 'agent_1', portName: 'answer' } }],
          position: { x: 640, y: 0 },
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
          target: { nodeId: 'out_1', portName: 'answer' },
        },
      ],
    }
    const seq = nextWorkflowSequence(daemon)
    const res = await fetch(`${daemon.baseUrl}/api/workflows`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: `w2-3-editor-workflow-${seq}`,
        description: 'W2-3 fixture',
        definition: persistedDefinition,
      }),
    })
    if (!res.ok) throw new Error(`seedWorkflow: ${res.status}`)
    const wf = (await res.json()) as { id: string }
    return wf.id
  }

  return {
    async setup(sharedDaemon?: DaemonHandle): Promise<void> {
      if (sharedDaemon !== undefined) {
        daemon = sharedDaemon
        ownsDaemon = false
      } else {
        daemon = await startDaemon()
        ownsDaemon = true
      }
      repoDir = mkdtempSync(join(tmpdir(), 'aw-e2e-editor-'))
      writeFileSync(join(repoDir, 'README.md'), '# w2-3 fixture\n', 'utf-8')
      initGitRepo(repoDir)
      let state = sharedEditorStateByDaemon.get(daemon)
      if (!state) {
        const targetDaemon = daemon
        state = {
          agentAIdPromise: (async () => {
            const aId = await seedAgent(targetDaemon, 'w2-3-agent-a')
            await seedAgent(targetDaemon, 'w2-3-agent-b')
            return aId
          })().catch((error) => {
            sharedEditorStateByDaemon.delete(targetDaemon)
            throw error
          }),
          workflowSequence: 0,
        }
        sharedEditorStateByDaemon.set(daemon, state)
      }
      seededAgentAId = await state.agentAIdPromise
    },
    async beforeEach(): Promise<void> {
      workflowId = await seedWorkflow()
    },
    async teardown(): Promise<void> {
      if (ownsDaemon && daemon !== undefined) await daemon.stop()
      if (repoDir !== undefined) rmSync(repoDir, { recursive: true, force: true })
    },
    getDaemon(): DaemonHandle {
      if (daemon === undefined) throw new Error('workflow editor daemon not started')
      return daemon
    },
    getWorkflowId(): string {
      return workflowId
    },
    setWorkflowId(id: string): void {
      workflowId = id
    },
    getSeededAgentAId(): string {
      return seededAgentAId
    },
    seedWorkflow,
    async openEditor(page: Page, expectedNodeCount = 3): Promise<void> {
      if (daemon === undefined) throw new Error('workflow editor daemon not started')
      await primeAuth(page, daemon)
      await page.goto(`${daemon.baseUrl}/workflows/${workflowId}`)
      await expect(page.locator('.workflow-canvas')).toBeVisible()
      if (expectedNodeCount > 0) {
        await page.waitForSelector('.react-flow__node', { state: 'visible' })
      }
      await expect(page.locator('.react-flow__node')).toHaveCount(expectedNodeCount)
      await waitForCameraSettled(page)
    },
    waitForCameraSettled,
    expectEditorAxeClean,
    useLargeAgentCatalog,
  }
}
