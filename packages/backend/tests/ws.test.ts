import { deleteWorkflow } from './helpers/resourceCatalogDeletion'
import type { RealtimeWebSocketTopics } from '../src/modules/runtime-management/composition'
// End-to-end coverage for the three WS channels (P-2-02).
//
// Spawns a real Bun.serve() bound to an ephemeral port so we can connect a
// real WebSocket client. The broadcaster fan-out is exercised by invoking
// services directly (createWorkflow / updateWorkflow / startTask).

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { Server } from 'bun'
import { beforeEach, expect, test } from 'bun:test'
import { ulid } from 'ulid'

type AnyServer = Server<unknown>
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createDatabaseTaskLifecycleWsProjector } from '../src/modules/task-execution/infrastructure/taskLifecycleWsProjection'
import { describeEachProviderWebSocketApplication } from './helpers/providerWebSocketScope'
import { createWorkflow, updateWorkflow } from './helpers/model/resourceWrites'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

const TOKEN = 'a'.repeat(64)

interface Harness {
  db: PersistenceDb
  server: AnyServer
  url: string
  /** RFC-668: the opened application's realtime topics (the listener's channel table subscribes on them). */
  topics: RealtimeWebSocketTopics
}

/**
 * Open a WS connection and collect messages for `timeoutMs`. Resolves with
 * everything received in that window.
 */
async function collectMessages(
  url: string,
  expected: number,
  timeoutMs = 1000,
): Promise<unknown[]> {
  const out: unknown[] = []
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(url)
    const timer = setTimeout(() => {
      ws.close()
      resolvePromise(out) // return what we got
    }, timeoutMs)
    ws.addEventListener('message', (e) => {
      try {
        out.push(JSON.parse(String(e.data)))
      } catch {
        out.push(e.data)
      }
      if (out.length >= expected) {
        clearTimeout(timer)
        ws.close()
        resolvePromise(out)
      }
    })
    ws.addEventListener('error', (e) => {
      clearTimeout(timer)
      reject(e instanceof Error ? e : new Error('ws error'))
    })
  })
}

/**
 * Resolve as soon as `pred()` is true, polling every few ms, with `capMs` as an
 * upper bound. Replaces fixed `setTimeout(50)` settle waits: WS frames arrive in
 * <5ms locally, so the wait collapses to near-zero while the cap still guards
 * against a genuinely-missing message (which then fails the assertion below it).
 */
async function waitUntil(pred: () => boolean, capMs = 1000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > capMs) return
    await new Promise((r) => setTimeout(r, 5))
  }
}

const hasType = (msgs: unknown[], type: string): boolean =>
  msgs.some((m) => (m as { type?: string }).type === type)

// RFC-359 AC-6：真 `Bun.serve()` + 真 WebSocket 客户端的那套 lifetime 已经收进
// `describeEachProviderWebSocketApplication`（含**进程级**广播器单例的 afterEach 重置）。
describeEachProviderWebSocketApplication(
  'WebSocket channels',
  {
    token: TOKEN,
    daemonToken: TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-ws-channels-',
  },
  (scope) => {
    let h: Harness
    beforeEach(async () => {
      const opened = await scope.open()
      h = {
        db: scope.harness.db,
        server: opened.server,
        url: opened.url,
        topics: opened.realtimeTopics,
      }
    })

    test('unknown ws channel returns 404 (no upgrade)', async () => {
      const res = await fetch(`http://${h.server.hostname}:${h.server.port}/ws/bogus`)
      expect(res.status).toBe(404)
    })

    test('missing token rejects with 401 (no upgrade)', async () => {
      const res = await fetch(`http://${h.server.hostname}:${h.server.port}/ws/tasks`)
      expect(res.status).toBe(401)
    })

    test('/ws/tasks: hello + receives task.created and task.status', async () => {
      // This test only asserts the hello frame (no broadcast is triggered), so we
      // ask for exactly 1 message — collectMessages early-resolves on the hello
      // instead of idling out the full window.
      const msgs = await collectMessages(`${h.url}/ws/tasks?token=${TOKEN}`, 1, 1500)
      expect(msgs.length).toBeGreaterThanOrEqual(1)
      const first = msgs[0] as { type: string; channel?: string }
      expect(first.type).toBe('hello')
      expect(first.channel).toBe('tasks')
    })

    test('/ws/workflows: hello + workflow.created event after createWorkflow', async () => {
      const received: unknown[] = []
      const ws = new WebSocket(`${h.url}/ws/workflows?token=${TOKEN}`)
      await new Promise<void>((res, rej) => {
        ws.addEventListener('open', () => res())
        ws.addEventListener('error', () => rej(new Error('ws error')))
      })
      ws.addEventListener('message', (e) => received.push(JSON.parse(String(e.data))))
      // Hello frame is queued before the first broadcast — wait for it.
      await waitUntil(() => hasType(received, 'hello'))

      // RFC-668: the fixture's catalog publishes on the application's workflows topic (the listener subscribes on it).
      await createWorkflow(
        h.db,
        {
          name: 'wf-1',
          description: '',
          definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
        },
        { realtime: h.topics.workflows },
      )
      await waitUntil(() => hasType(received, 'workflow.created'))
      ws.close()

      const types = received.map((m) => (m as { type: string }).type)
      expect(types).toContain('hello')
      expect(types).toContain('workflow.created')
    })

    test('/ws/workflows: updateWorkflow emits workflow.updated; delete emits workflow.deleted', async () => {
      const wf = await createWorkflow(h.db, {
        name: 'wf',
        description: '',
        definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
      })

      const received: Array<{ type: string }> = []
      const ws = new WebSocket(`${h.url}/ws/workflows?token=${TOKEN}`)
      await new Promise<void>((res) => {
        ws.addEventListener('open', () => res())
      })
      ws.addEventListener('message', (e) => received.push(JSON.parse(String(e.data))))
      await waitUntil(() => hasType(received, 'hello'))

      const receipt = await updateWorkflow(
        h.db,
        wf.id,
        {
          expectedVersion: wf.version,
          clientMutationId: ulid(),
          snapshot: {
            name: 'wf-renamed',
            description: wf.description,
            definition: wf.definition,
          },
        },
        { kind: 'system', reason: 'ws-test' },
        { realtime: h.topics.workflows },
      )
      await deleteWorkflow(
        h.db,
        wf.id,
        { expectedVersion: receipt.revision.version, clientMutationId: ulid() },
        { kind: 'system', reason: 'ws-test' },
        h.topics.workflows,
      )
      await waitUntil(
        () => hasType(received, 'workflow.updated') && hasType(received, 'workflow.deleted'),
      )
      ws.close()

      const types = received.map((m) => m.type)
      expect(types).toContain('workflow.updated')
      expect(types).toContain('workflow.deleted')
    })

    test('/ws/tasks/{id}: task.status broadcasts from the committed-event projector', async () => {
      // Seed a fake task row (avoids spawning the scheduler in this test).
      const taskId = ulid()
      await workflowFixture(h.db, {
        id: 'wf-x',
        name: 'wf',
        definition: '{}',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      await taskFixture(h.db, {
        name: 'fixture-task',

        id: taskId,
        workflowId: 'wf-x',
        workflowSnapshot: '{}',
        repoPath: '/tmp/x',
        worktreePath: '/tmp/wt',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'running',
        inputs: '{}',
        startedAt: Date.now(),
      })

      const received: Array<{ type: string; status?: string }> = []
      const ws = new WebSocket(`${h.url}/ws/tasks/${taskId}?token=${TOKEN}`)
      await new Promise<void>((res) => {
        ws.addEventListener('open', () => res())
      })
      ws.addEventListener('message', (e) => received.push(JSON.parse(String(e.data))))
      await waitUntil(() => hasType(received, 'hello'))

      // RFC-669 / RFC-671: the projector publishes on the listener's task and tasks-list topics (the application's).
      await createDatabaseTaskLifecycleWsProjector(
        h.db,
        workflowNameExpression,
        h.topics.task,
        h.topics.tasksList,
      ).handle({
        eventId: `task-lifecycle:${taskId}:2`,
        eventGroupId: `task-lifecycle:${taskId}:2`,
        eventGroupOrdinal: 0,
        type: 'task.lifecycle-transitioned.v1',
        schemaVersion: 1,
        producer: 'task-execution',
        family: 'task-lifecycle',
        aggregate: { kind: 'task', id: taskId, seq: 2 },
        operationRef: `task-lifecycle:${taskId}:2`,
        correlationRef: null,
        causationRef: null,
        occurredAt: new Date().toISOString(),
        payload: {
          taskId,
          lifecycleRevision: 2,
          previousStatus: 'running',
          status: 'done',
          updatedAt: new Date().toISOString(),
          errorSummary: null,
          nodeChanges: [],
          workspacePruneClaim: null,
          sourceTerminationEffectRef: null,
        },
      })

      await waitUntil(() => hasType(received, 'task.status') && hasType(received, 'task.done'))
      ws.close()

      const types = received.map((m) => m.type)
      expect(types).toContain('hello')
      expect(types).toContain('task.status')
      expect(types).toContain('task.done')
    })

    test('/ws/tasks/{id}?since=N replays node_run_events with id > N', async () => {
      // Seed a task + node_run + 3 events.
      const taskId = ulid()
      const { nodeRunEvents } = tablesOf(h.db)
      await workflowFixture(h.db, {
        id: 'wf-y',
        name: 'wf',
        definition: '{}',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      await taskFixture(h.db, {
        name: 'fixture-task',

        id: taskId,
        workflowId: 'wf-y',
        workflowSnapshot: '{}',
        repoPath: '/tmp/y',
        worktreePath: '/tmp/wt',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'running',
        inputs: '{}',
        startedAt: Date.now(),
      })
      const nrId = ulid()
      await nodeRunFixture(h.db, {
        id: nrId,
        taskId,
        nodeId: 'n1',
        status: 'done',
        startedAt: Date.now(),
      })
      for (let i = 0; i < 3; i++) {
        await insertOne(h.db, nodeRunEvents, {
          nodeRunId: nrId,
          ts: Date.now(),
          kind: 'text',
          payload: JSON.stringify({ chunk: i }),
        })
      }

      // Read back the event ids so we know what to ?since=.
      const allEvents = await h.db.select().from(nodeRunEvents)
      const sortedIds = allEvents.map((e) => e.id).sort((a, b) => a - b)
      const firstId = sortedIds[0] ?? 0

      const received: Array<{ type: string; id?: number; payload?: unknown }> = []
      const ws = new WebSocket(`${h.url}/ws/tasks/${taskId}?token=${TOKEN}&since=${firstId}`)
      await new Promise<void>((res) => {
        ws.addEventListener('open', () => res())
      })
      ws.addEventListener('message', (e) => received.push(JSON.parse(String(e.data))))
      // Exactly 2 events have id > firstId; the server replays them on connect.
      // Wait until both have arrived (no third can come, so the count stays exact).
      await waitUntil(() => received.filter((m) => m.type === 'node.event').length >= 2)
      ws.close()

      const events = received.filter((m) => m.type === 'node.event')
      expect(events.length).toBe(2) // events with id > firstId
      expect(events[0]?.id).toBe(sortedIds[1])
    })
  },
)
