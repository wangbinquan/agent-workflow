import { withO2Closure } from './helpers/o2Closure'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-161 — the defer control channel (centralized answer pane) seals a clarify
// round WITHOUT the quick channel's emitAutoAnswered WS event. On a FULL seal the
// intermediary clarify node_run flips awaiting_human → done, so the route emits a
// `node.status` event → open task canvases refresh node-runs (the clarifyNavKind
// click target) via useTaskSync. A PARTIAL seal keeps the round awaiting_human →
// no event (canvas nav stays 'awaiting').

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { ulid } from 'ulid'
import type { ClarifyQuestion, TaskWsMessage } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { createSession } from './helpers/auth/sessionStore'
import { createUser } from './helpers/userFixture'
import { createClarifyRound } from './helpers/clarifyUseCases'
import type { TaskRealtimeTopic } from '@/modules/task-execution/infrastructure/realtimeTopics'
import { installCommittedEventProjectionHarness } from './helpers/committedEventHarness'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const DAEMON_TOKEN = 'a'.repeat(64)

const SELF_DEF = {
  $schema_version: 3,
  inputs: [],
  nodes: [
    { id: 'designer', kind: 'agent-single', agentName: 'designer' },
    { id: 'c1', kind: 'clarify', title: 'Clarify' },
  ],
  edges: [],
  outputs: [],
}

function makeQ(id: string): ClarifyQuestion {
  return {
    id,
    title: `q-${id}`,
    kind: 'single',
    recommended: false,
    options: [
      { label: 'A', description: '', recommended: false, recommendationReason: '' },
      { label: 'B', description: '', recommended: false, recommendationReason: '' },
    ],
  }
}

const makeAns = (qid: string) => ({
  questionId: qid,
  selectedOptionIndices: [0],
  selectedOptionLabels: [],
  customText: '',
})

interface Harness {
  db: PersistenceDb
  app: Hono
  /** RFC-669: the application's task topic (its channel table subscribes on it; the projection harness publishes there). */
  taskTopic: TaskRealtimeTopic
  alice: { id: string; token: string }
}

async function buildHarness(scope: ProviderHttpApplicationScope): Promise<Harness> {
  scopedEnv.set('AGENT_WORKFLOW_HOME', mkdtempSync(join(tmpdir(), 'aw-rfc161-')))
  const db = scope.harness.db
  const opened = await scope.open()
  const app = opened.app
  const u = await createUser(db, {
    username: 'alice',
    displayName: 'alice',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const { token } = await createSession({ db, userId: u.id })
  return { db, app, taskTopic: opened.realtimeTopics.task, alice: { id: u.id, token } }
}

async function req(app: Hono, token: string, path: string, body: unknown): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function seedSelfRound(
  db: PersistenceDb,
  ownerUserId: string,
  questions: ClarifyQuestion[],
): Promise<{ taskId: string; nodeRunId: string }> {
  const taskId = `task_${ulid()}`
  const workflowId = `wf_${taskId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify(SELF_DEF),
    version: 1,
    schemaVersion: 3,
  })
  await taskFixture(db, {
    // Historical checkpoints keep their real root mount after workspace removal.
    repos: [
      {
        repoIndex: 0,
        mountPath: '',
        repoPath: '/tmp/aw-rfc161',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        worktreePath: '',
      },
    ],
    id: taskId,
    name: 'fixture',
    ownerUserId,
    workflowId,
    workflowSnapshot: JSON.stringify(SELF_DEF),
    repoPath: '/tmp/aw-rfc161',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: Date.now(),
  })
  const sourceRunId = ulid()
  await nodeRunFixture(db, {
    id: sourceRunId,
    taskId,
    nodeId: 'designer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    checkpoints: [{ mountPath: '', preSnapshot: '' }],
  })
  const { intermediaryNodeRunId: clarifyNodeRunId } = await createClarifyRound(
    withO2Closure({
      kind: 'self',
      db,
      taskId,
      askingNodeId: 'designer',
      askingNodeRunId: sourceRunId,
      askingShardKey: null,
      intermediaryNodeId: 'c1',
      iteration: 0,
      questions,
    }),
  )
  return { taskId, nodeRunId: clarifyNodeRunId }
}

function captureTaskEvents(
  taskTopic: TaskRealtimeTopic,
  taskId: string,
): { events: TaskWsMessage[]; stop: () => void } {
  const events: TaskWsMessage[] = []
  const stop = taskTopic.subscribe(taskTopic.keyOf(taskId), (m) => events.push(m))
  return { events, stop }
}

// RFC-359 AC-6：两个引擎各跑一遍。
describeEachProviderHttpApplication(
  'RFC-161 defer full-seal node.status broadcast',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-defer-seal-',
  },
  (scope) => {
    let h: Harness
    let uninstallProjection = (): void => {}
    beforeEach(async () => {
      h = await buildHarness(scope)
      // RFC-669: the harness projects onto the application's task topic (the frames the HTTP seal commits).
      uninstallProjection = await installCommittedEventProjectionHarness(h.db, h.taskTopic)
    })
    afterEach(() => {
      uninstallProjection()
    })

    test('defer=true FULL seal → node.status(done) for the intermediary run', async () => {
      const { taskId, nodeRunId } = await seedSelfRound(h.db, h.alice.id, [makeQ('q1')])
      const cap = captureTaskEvents(h.taskTopic, taskId)
      const res = await req(h.app, h.alice.token, `/api/clarify/${nodeRunId}/answers`, {
        answers: [makeAns('q1')],
        defer: true,
      })
      cap.stop()
      expect(res.status).toBe(200)
      const nodeStatus = cap.events.filter(
        (e) => e.type === 'node.status' && e.nodeRunId === nodeRunId,
      )
      expect(nodeStatus.length).toBeGreaterThanOrEqual(1)
      expect((nodeStatus[0] as { status?: string }).status).toBe('done')
    })

    test('defer=true PARTIAL seal → NO node.status (round stays awaiting_human)', async () => {
      const { taskId, nodeRunId } = await seedSelfRound(h.db, h.alice.id, [
        makeQ('q1'),
        makeQ('q2'),
      ])
      const cap = captureTaskEvents(h.taskTopic, taskId)
      // Seal only q1 (questionIds cap) → round is not fully sealed.
      const res = await req(h.app, h.alice.token, `/api/clarify/${nodeRunId}/answers`, {
        answers: [makeAns('q1')],
        questionIds: ['q1'],
        defer: true,
      })
      cap.stop()
      expect(res.status).toBe(200)
      const nodeStatus = cap.events.filter(
        (e) => e.type === 'node.status' && e.nodeRunId === nodeRunId,
      )
      expect(nodeStatus.length).toBe(0)
    })
  },
)
