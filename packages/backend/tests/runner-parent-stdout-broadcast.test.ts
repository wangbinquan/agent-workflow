import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
// Regression test for the parent-stdout live broadcast gap that left the
// SessionTab stuck mid-run for workflows whose worker never spawned a
// subagent (so RFC-048's subagent live poller never fired). Once the runner
// writes a `node_run_events` row from `stdoutPump`, it now broadcasts a
// throttled `node.status: running` ping so the frontend `useTaskSync`
// invalidates `['tasks', taskId, 'node-runs', nodeRunId, 'session']` and
// the conversation list refreshes without the user switching tabs.
//
// Locks in: at least ONE `node.status: running` broadcast carrying the
// runner's own nodeRunId is observed before the run reaches its terminal
// status. The 500ms throttle and the scheduler-emitted trailing
// `node.status: done` are intentionally NOT asserted here — they're
// implementation details that would over-constrain the test.

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { Agent } from '@agent-workflow/shared'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { runNode } from './helpers/runner'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'

const MOCK_OPENCODE = resolve(import.meta.dir, 'fixtures', 'mock-opencode.ts')

interface Harness {
  db: PersistenceDb
  appHome: string
  worktreePath: string
  taskId: string
  cleanup: () => void
}

function makeAgent(): Agent {
  return {
    id: ulid(),
    name: 'parent-broadcast-agent',
    description: '',
    outputs: ['summary'],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: '',
    schemaVersion: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

async function seedTask(db: PersistenceDb): Promise<string> {
  const wfId = ulid()
  await workflowFixture(db, {
    id: wfId,
    name: 'wf',
    definition: '{}',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const taskId = ulid()
  await taskFixture(db, {
    name: 'fixture-task',
    id: taskId,
    workflowId: wfId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return taskId
}

async function buildHarness(__db: PersistenceDb): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-parent-broadcast-'))
  const worktreePath = join(appHome, 'wt')
  mkdirSync(worktreePath, { recursive: true })
  const db = __db
  const taskId = await seedTask(db)
  return {
    db,
    appHome,
    worktreePath,
    taskId,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

function withEnv<T>(env: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {}
  for (const k of Object.keys(env)) {
    prev[k] = process.env[k]
    process.env[k] = env[k]
  }
  return body().finally(() => {
    for (const k of Object.keys(env)) {
      const p = prev[k]
      if (p === undefined) delete process.env[k]
      else process.env[k] = p
    }
  })
}

describeEachProvider('runner parent-stdout live broadcast', (harness) => {
  let h: Harness
  // RFC-669: the task topic the run's node.status pings go to (handed to runNode below).
  let taskTopic = testTaskRealtimeTopic()
  beforeEach(async () => {
    h = await buildHarness(harness.db)
    taskTopic = testTaskRealtimeTopic()
  })
  afterEach(() => {
    h.cleanup()
  })

  test('stdoutPump emits at least one node.status:running ping per parent event burst', async () => {
    const nodeRunId = ulid()
    await nodeRunFixture(h.db, {
      id: nodeRunId,
      taskId: h.taskId,
      nodeId: 'n1',
      status: 'pending',
    })

    const captured: Array<{ type: string; nodeRunId?: string; status?: string }> = []
    const unsub = taskTopic.subscribe(taskTopic.keyOf(h.taskId), (msg) => {
      captured.push(msg as { type: string; nodeRunId?: string; status?: string })
    })

    try {
      await withEnv(
        {
          // Two synthetic text events: the first should trigger a broadcast
          // (lastParentBroadcastTs starts at 0); the second is throttled
          // within the same 500ms window — both assertions stay agnostic to
          // exact count.
          MOCK_OPENCODE_EVENTS: JSON.stringify([
            { type: 'text', timestamp: 1, part: { type: 'text', text: 'hello' } },
            { type: 'text', timestamp: 2, part: { type: 'text', text: 'world' } },
          ]),
          MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'ok' }),
        },
        () =>
          runNode({
            realtime: taskTopic,
            memorySnapshots: composeTaskMemorySnapshotPort(),
            taskId: h.taskId,
            nodeRunId,
            nodeId: 'n1',
            agent: makeAgent(),
            inputs: {},
            worktreePath: h.worktreePath,
            templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
            skills: [],
            appHome: h.appHome,
            binaryOverride: ['bun', 'run', MOCK_OPENCODE],
            db: h.db,
            // Disable RFC-048 live poller so the only `node.status: running`
            // pings on the channel come from the parent stdoutPump under test.
            subagentLiveCapture: { pollMs: 0, consecutiveFailureLimit: 5 },
          }),
      )
    } finally {
      unsub()
    }

    const parentPings = captured.filter(
      (m) => m.type === 'node.status' && m.nodeRunId === nodeRunId && m.status === 'running',
    )
    // >=2 distinguishes the stdoutPump broadcast from the single RFC-047
    // eager injected-memory-snapshot broadcast (which fires before
    // stdoutPump runs). Without the stdoutPump fix, the count would be
    // exactly 1 (eager only), because the RFC-048 subagent live poller is
    // disabled here via `pollMs: 0`.
    expect(parentPings.length).toBeGreaterThanOrEqual(2)
  })
})
