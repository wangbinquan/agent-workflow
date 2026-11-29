// RFC-632 Track A3: shared helpers for e2e/crash-recovery.spec.ts and
// e2e/crash-recovery-sigterm.spec.ts.
import { expect, type Page } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { initGitRepo, repoRemoteUrl } from '../command'
import type { DaemonHandle } from '../harness'

export const PROGRESS_TIMEOUT_MS = 30_000

export interface RepoFixture {
  repoDir: string
  cleanup: () => void
}

export function makeFixtureRepo(): RepoFixture {
  const repoDir = mkdtempSync(join(tmpdir(), 'aw-e2e-crash-'))
  writeFileSync(join(repoDir, 'README.md'), '# crash-recovery fixture repo\n', 'utf-8')
  initGitRepo(repoDir)
  return {
    repoDir,
    cleanup: () => {
      try {
        rmSync(repoDir, { recursive: true, force: true })
      } catch {
        /* best-effort */
      }
    },
  }
}

export interface SeededFixture {
  agentName: string
  workflowId: string
}

export async function seedAgentAndWorkflow(daemon: DaemonHandle): Promise<SeededFixture> {
  const headers = {
    Authorization: `Bearer ${daemon.token}`,
    'Content-Type': 'application/json',
  }
  const agentName = 'crash-recovery-stub'
  const aRes = await fetch(`${daemon.baseUrl}/api/agents`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: agentName,
      description: 'crash-recovery e2e stub',
      outputs: ['answer'],
      readonly: true,
      bodyMd: '',
    }),
  })
  if (!aRes.ok) throw new Error(`seed agent: ${aRes.status}`)
  const agent = (await aRes.json()) as { id: string }

  const wfRes = await fetch(`${daemon.baseUrl}/api/workflows`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'crash-recovery-wf',
      description: 'crash-recovery e2e',
      definition: {
        $schema_version: 1,
        inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
        nodes: [
          { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
          {
            id: 'agent_1',
            kind: 'agent-single',
            agentId: agent.id,
            agentName,
            promptTemplate: '{{topic}}',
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
      },
    }),
  })
  if (!wfRes.ok) throw new Error(`seed workflow: ${wfRes.status}`)
  const wf = (await wfRes.json()) as { id: string }
  return { agentName, workflowId: wf.id }
}

export async function launchTask(
  daemon: DaemonHandle,
  workflowId: string,
  repoPath: string,
  name = 'crash-recovery-task',
): Promise<string> {
  const res = await fetch(`${daemon.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      workflowId,
      name,
      inputs: { topic: 'crash-test' },
      repoUrl: repoRemoteUrl(repoPath),
      ref: 'main',
    }),
  })
  if (!res.ok) {
    throw new Error(`launchTask: ${res.status} ${await res.text().catch(() => '')}`)
  }
  const body = (await res.json()) as { id: string }
  return body.id
}

export async function getTaskStatus(daemon: DaemonHandle, taskId: string): Promise<string> {
  const res = await fetch(`${daemon.baseUrl}/api/tasks/${taskId}`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  })
  if (!res.ok) throw new Error(`getTaskStatus ${taskId}: ${res.status}`)
  const body = (await res.json()) as { status: string }
  return body.status
}

export async function waitForStatus(
  daemon: DaemonHandle,
  taskId: string,
  predicate: (status: string) => boolean,
  timeoutMs: number,
  label: string,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    last = await getTaskStatus(daemon, taskId)
    if (predicate(last)) return last
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`waitForStatus(${label}) timed out after ${timeoutMs}ms; last=${last}`)
}

const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted', 'exhausted'])

export async function pollUntilTerminal(
  daemon: DaemonHandle,
  taskId: string,
  timeoutMs: number,
): Promise<string> {
  return waitForStatus(daemon, taskId, (s) => TERMINAL.has(s), timeoutMs, 'terminal')
}

export async function resumeTaskThroughUi(
  page: Page,
  daemon: DaemonHandle,
  taskId: string,
): Promise<void> {
  const resumeResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'POST' && url.pathname === `/api/tasks/${taskId}/resume`
  })

  await page.getByRole('button', { name: /resume task/i }).click()
  expect((await resumeResponse).ok()).toBe(true)

  await waitForStatus(
    daemon,
    taskId,
    (status) => status !== 'interrupted',
    PROGRESS_TIMEOUT_MS,
    'resume-left-interrupted',
  )
}

export async function primeAuthLocalStorage(page: Page, daemon: DaemonHandle): Promise<void> {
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
    { baseUrl: daemon.baseUrl, token: daemon.token },
  )
}
