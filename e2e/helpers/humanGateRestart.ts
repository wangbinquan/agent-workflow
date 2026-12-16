// RFC-632 Track A3: shared helpers for e2e/rfc294-human-gate-restart.spec.ts and
// e2e/rfc294-human-gate-restart-review.spec.ts.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { repoRemoteUrl } from '../command'
import type { DaemonHandle } from '../harness'

export interface TaskRow {
  status: string
}

export interface ClarifySummary {
  taskId: string
  askingNodeId: string
  intermediaryNodeRunId: string
  iteration: number
  questionCount: number
  status: string
}

export interface ReviewSummary {
  taskId: string
  nodeRunId: string
  reviewIteration: number
  awaitingReview: boolean
}

export interface TaskQuestionSummary {
  id: string
  phase: string
  staged: boolean
  sealed: boolean
}

export type DecisionBarrierKind = 'review' | 'clarify' | 'questions' | 'room'

export interface DecisionBarrierMarker {
  kind: DecisionBarrierKind
  taskId: string
  operationId: string
  committedAt: number
}

export function expectOk(response: Response, label: string): void {
  if (response.ok) return
  throw new Error(`${label}: HTTP ${response.status}`)
}

export async function taskStatus(daemon: DaemonHandle, taskId: string): Promise<string> {
  const response = await fetch(`${daemon.baseUrl}/api/tasks/${taskId}`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  })
  expectOk(response, `GET task ${taskId}`)
  return ((await response.json()) as TaskRow).status
}

export async function waitForTaskStatus(
  daemon: DaemonHandle,
  taskId: string,
  expected: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    last = await taskStatus(daemon, taskId)
    if (last === expected) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  throw new Error(`task ${taskId} never reached ${expected}; last=${last}`)
}

export async function pendingClarify(
  daemon: DaemonHandle,
  taskId: string,
  timeoutMs = 15_000,
): Promise<ClarifySummary> {
  const deadline = Date.now() + timeoutMs
  let last: ClarifySummary | undefined
  while (Date.now() < deadline) {
    const response = await fetch(
      `${daemon.baseUrl}/api/clarify?status=awaiting_human&taskId=${encodeURIComponent(taskId)}`,
      { headers: { Authorization: `Bearer ${daemon.token}` } },
    )
    if (response.ok) {
      const rows = (await response.json()) as ClarifySummary[]
      last = rows.find((row) => row.taskId === taskId)
      if (last !== undefined) return last
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  throw new Error(`clarify gate did not reappear for ${taskId}; last=${JSON.stringify(last)}`)
}

export async function pendingReview(
  daemon: DaemonHandle,
  taskId: string,
  timeoutMs = 30_000,
): Promise<ReviewSummary> {
  const deadline = Date.now() + timeoutMs
  let last: ReviewSummary | undefined
  let lastReadError: string | null = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${daemon.baseUrl}/api/reviews?status=pending`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      })
      lastReadError = null
      if (response.ok) {
        const rows = (await response.json()) as ReviewSummary[]
        last = rows.find((row) => row.taskId === taskId)
        if (last?.awaitingReview === true) return last
      }
    } catch (error) {
      lastReadError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  const task = await fetch(`${daemon.baseUrl}/api/tasks/${taskId}`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  })
    .then(async (response) => {
      const row = (await response.json()) as { status?: string; errorMessage?: string | null }
      return `${row.status ?? 'unknown'} (${row.errorMessage ?? 'no message'})`
    })
    .catch((error: unknown) => String(error))
  throw new Error(
    `review gate did not reappear for ${taskId}; last=${JSON.stringify(last)}; ` +
      `lastReadError=${lastReadError ?? 'none'}; task=${task}; ` +
      `daemon=${JSON.stringify(daemon.diagnostics())}`,
  )
}

export async function waitForDecisionCommitBarrier(
  barrierDir: string,
  kind: DecisionBarrierKind,
  timeoutMs = 15_000,
): Promise<DecisionBarrierMarker> {
  const markerPath = join(barrierDir, `${kind}.committed.json`)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(markerPath)) {
      return JSON.parse(readFileSync(markerPath, 'utf8')) as DecisionBarrierMarker
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error(`${kind} decision never reached the committed-before-wake barrier`)
}

export function crashBarrierEnv(
  barrierDir: string,
  kind: DecisionBarrierKind,
): Record<string, string> {
  return {
    AW_E2E_HUMAN_GATE_DECISION_BARRIER_DIR: barrierDir,
    AW_E2E_HUMAN_GATE_DECISION_BARRIER_KIND: kind,
  }
}

export function observeInterruptedRequest(
  request: Promise<Response>,
): Promise<'response' | 'error'> {
  return request.then(
    () => 'response' as const,
    () => 'error' as const,
  )
}

export async function seedWorkflow(daemon: DaemonHandle): Promise<string> {
  const headers = {
    Authorization: `Bearer ${daemon.token}`,
    'Content-Type': 'application/json',
  }
  const agentName = 'rfc294-human-gate-restart-agent'
  const agentResponse = await fetch(`${daemon.baseUrl}/api/agents`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: agentName,
      description: 'Asks once, then emits markdown for a persisted review gate.',
      outputs: ['design'],
      outputKinds: { design: 'markdown' },
      readonly: true,
      bodyMd: 'RFC-294 restart compatibility fixture.',
    }),
  })
  expectOk(agentResponse, 'create restart agent')
  const agent = (await agentResponse.json()) as { id: string }

  const workflowResponse = await fetch(`${daemon.baseUrl}/api/workflows`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'rfc294-human-gate-restart',
      description: 'Clarify and review survive two daemon replacements.',
      definition: {
        $schema_version: 3,
        inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
        nodes: [
          { id: 'input', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
          {
            id: 'designer',
            kind: 'agent-single',
            agentId: agent.id,
            agentName,
            promptTemplate: 'Design {{topic}}.',
            position: { x: 280, y: 0 },
          },
          {
            id: 'clarify',
            kind: 'clarify',
            title: 'Clarify design',
            description: 'Persist this gate across daemon replacement.',
            position: { x: 500, y: 180 },
          },
          {
            id: 'review',
            kind: 'review',
            title: 'Review design',
            description: 'Persist this gate across a second replacement.',
            inputSource: { nodeId: 'designer', portName: 'design' },
            rerunnableOnReject: [],
            rerunnableOnIterate: [],
            rollbackFilesOnReject: false,
            rollbackFilesOnIterate: false,
            position: { x: 620, y: 0 },
          },
          {
            id: 'output',
            kind: 'output',
            ports: [{ name: 'doc', bind: { nodeId: 'review', portName: 'approved_doc' } }],
            position: { x: 920, y: 0 },
          },
        ],
        edges: [
          {
            id: 'input-designer',
            source: { nodeId: 'input', portName: 'topic' },
            target: { nodeId: 'designer', portName: 'topic' },
          },
          {
            id: 'designer-clarify',
            source: { nodeId: 'designer', portName: '__clarify__' },
            target: { nodeId: 'clarify', portName: 'questions' },
          },
          {
            id: 'clarify-designer',
            source: { nodeId: 'clarify', portName: 'answers' },
            target: { nodeId: 'designer', portName: '__clarify_response__' },
          },
          {
            id: 'designer-review',
            source: { nodeId: 'designer', portName: 'design' },
            target: { nodeId: 'review', portName: '__review_input__' },
          },
          {
            id: 'review-output',
            source: { nodeId: 'review', portName: 'approved_doc' },
            target: { nodeId: 'output', portName: 'doc' },
          },
        ],
      },
    }),
  })
  expectOk(workflowResponse, 'create restart workflow')
  return ((await workflowResponse.json()) as { id: string }).id
}

export async function launchWorkflowTask(
  daemon: DaemonHandle,
  workflowId: string,
  repoDir: string,
  name: string,
  topic: string,
): Promise<string> {
  const response = await fetch(`${daemon.baseUrl}/api/tasks`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      workflowId,
      name,
      repoUrl: repoRemoteUrl(repoDir),
      ref: 'main',
      inputs: { topic },
    }),
  })
  expectOk(response, `launch ${name}`)
  return ((await response.json()) as { id: string }).id
}
