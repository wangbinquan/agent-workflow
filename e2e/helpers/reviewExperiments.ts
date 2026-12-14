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
export async function nativeReview(daemon: DaemonHandle, tag: string) {
  const api = experimentApi(daemon)
  const repoDir = mkdtempSync(join(tmpdir(), 'aw-review-' + tag + '-'))
  writeFileSync(
    join(repoDir, 'notify.ts'),
    'export const notify = (a:string,b:string) => a + ":" + b\n',
  )
  initGitRepo(repoDir)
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
          promptTemplate: 'Design for {{topic}}.',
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
      repoUrl: repoRemoteUrl(repoDir),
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
