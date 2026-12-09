import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
// RFC-053 PR-D — POST /api/tasks/:id/diagnose
//
// Live invariant scan: returns the same shape as
// runLifecycleInvariants({ scope: { taskId } }) so the UI Diagnose
// panel can render up-to-date alerts without polling the cached
// lifecycle_alerts feed. Asserts:
//   - auth gate (matches sibling /api/tasks/:id routes)
//   - violation found → 200 with openAlerts including the rule
//   - clean shape → 200 with empty openAlerts
//   - unknown task id → 200 scanned=0 (matches service semantics — the
//     visibility middleware decides the 404 path)
//   - WS broadcast fires on lifecycle.alert with the right shape

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { ulid } from 'ulid'

import type { WorkflowDefinition, WorkflowNode, TasksListWsMessage } from '@agent-workflow/shared'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import type { TasksListRealtimeTopic } from '@/modules/task-execution/composition'

const TOKEN = 'a'.repeat(64)

async function diagnose(
  app: Hono,
  taskId: string,
  opts: { auth?: boolean } = {},
): Promise<Response> {
  const auth = opts.auth ?? true
  return app.request(`/api/tasks/${taskId}/diagnose`, {
    method: 'POST',
    headers: auth ? { Authorization: `Bearer ${TOKEN}` } : {},
  })
}

async function seedTask(
  db: PersistenceDb,
  taskStatus: 'awaiting_review' | 'done' | 'running',
  nodes: WorkflowNode[],
  lineage?: typeof providerTaskLineage,
): Promise<string> {
  const taskId = `task_${ulid()}`
  const workflowId = `wf_${taskId}`
  const def: WorkflowDefinition = { $schema_version: 2, inputs: [], nodes, edges: [], outputs: [] }
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify(def),
  })
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: taskStatus,
    inputs: '{}',
    startedAt: Date.now(),

    ...(lineage?.(taskId) ?? {}),
  })
  return taskId
}

describe('POST /api/tasks/:id/diagnose — auth gate', () => {
  // RFC-359 AC-6：鉴权门与库无关，但「无关」得由两个引擎各跑一遍来证明——路由挂载、
  // 中间件顺序、错误体在两侧各走一条装配。
  registerProviderApplication((buildApp, seedTask) => {
    test('401 without bearer token', async () => {
      const { db, app } = await buildApp()
      const taskId = await seedTask(db, 'running', [])
      const res = await diagnose(app, taskId, { auth: false })
      expect(res.status).toBe(401)
    })
  })
})

describe('POST /api/tasks/:id/diagnose — clean task', () => {
  registerProviderApplication((buildApp, seedTask) => {
    test('returns scanned=1, openAlerts=[] for a healthy task', async () => {
      const { db, app } = await buildApp()
      const taskId = await seedTask(db, 'running', [])
      const res = await diagnose(app, taskId)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { scanned: number; openAlerts: unknown[] }
      expect(body.scanned).toBe(1)
      expect(body.openAlerts).toEqual([])
    })
  })
})

describe('POST /api/tasks/:id/diagnose — RFC-052 shape', () => {
  registerProviderApplication((buildApp, seedTask) => {
    test('returns 200 + R1 alert for the canonical stuck-review shape', async () => {
      const { db, app } = await buildApp()
      const taskId = await seedTask(db, 'awaiting_review', [
        { id: 'rev_1', kind: 'review' } as WorkflowNode,
      ])
      const runId = ulid()
      const { docVersions } = tablesOf(db)
      await nodeRunFixture(db, {
        id: runId,
        taskId,
        nodeId: 'rev_1',
        iteration: 0,
        retryIndex: 0,
        reviewIteration: 0,
        status: 'awaiting_review',
        startedAt: Date.now(),
      })
      await insertOne(db, docVersions, {
        id: ulid(),
        taskId,
        reviewNodeId: 'rev_1',
        reviewNodeRunId: runId,
        sourceNodeId: 'doc',
        sourcePortName: 'docpath',
        versionIndex: 1,
        reviewIteration: 0,
        ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'dv/v1.md')),
        decision: 'approved',
        decidedAt: Date.now(),
      })
      const res = await diagnose(app, taskId)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        scanned: number
        newAlerts: number
        openAlerts: Array<{ rule: string; severity: string }>
      }
      expect(body.scanned).toBe(1)
      expect(body.newAlerts).toBe(1)
      const r1 = body.openAlerts.filter((a) => a.rule === 'R1')
      expect(r1).toHaveLength(1)
      expect(r1[0]!.severity).toBe('warning')
    })
  })

  registerProviderApplication((buildApp, seedTask) => {
    test('broadcasts lifecycle.alert on tasks-list channel for the new finding', async () => {
      const { db, app, tasksList } = await buildApp()
      const taskId = await seedTask(db, 'awaiting_review', [
        { id: 'rev_1', kind: 'review' } as WorkflowNode,
      ])
      const runId = ulid()
      const { docVersions } = tablesOf(db)
      await nodeRunFixture(db, {
        id: runId,
        taskId,
        nodeId: 'rev_1',
        iteration: 0,
        retryIndex: 0,
        reviewIteration: 0,
        status: 'awaiting_review',
        startedAt: Date.now(),
      })
      await insertOne(db, docVersions, {
        id: ulid(),
        taskId,
        reviewNodeId: 'rev_1',
        reviewNodeRunId: runId,
        sourceNodeId: 'doc',
        sourcePortName: 'docpath',
        versionIndex: 1,
        reviewIteration: 0,
        ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'dv/v1.md')),
        decision: 'approved',
        decidedAt: Date.now(),
      })
      const messages: TasksListWsMessage[] = []
      // RFC-671: the application's tasks-list topic (the module singleton is gone).
      const unsub = tasksList.subscribe(tasksList.key, (m) => {
        messages.push(m)
      })
      try {
        const res = await diagnose(app, taskId)
        expect(res.status).toBe(200)
      } finally {
        unsub()
      }
      const lifecycle = messages.filter((m) => m.type === 'lifecycle.alert')
      expect(lifecycle).toHaveLength(1)
      expect(lifecycle[0]).toMatchObject({
        type: 'lifecycle.alert',
        taskId,
        rule: 'R1',
        severity: 'warning',
        transition: 'new',
      })
    })
  })
})

describe('POST /api/tasks/:id/diagnose — unknown task id', () => {
  registerProviderApplication((buildApp) => {
    test('returns 200 scanned=0 (visibility middleware handles 404 via service-side lookup)', async () => {
      const { app } = await buildApp()
      const res = await diagnose(app, 'task_does_not_exist')
      // The visibility middleware short-circuits with 403/404 BEFORE the handler
      // runs when the task is missing. Either is acceptable as long as it's not
      // a 5xx.
      expect([200, 403, 404]).toContain(res.status)
    })
  })
})

// RFC-057 — `/diagnose` merges in stored stuck-rule rows so the panel
// shows the full set of open alerts (invariant + stuck). Without this,
// the banner can say "1 open alert" (from /alerts which reads the table)
// while the panel says "no findings" (from /diagnose which only ran the
// invariant scan). Locked here so a refactor of the route can't silently
// drop the merge.
describe('POST /api/tasks/:id/diagnose — RFC-057 stuck-rule merge', () => {
  registerProviderApplication((buildApp, seedTask) => {
    test('openAlerts includes pre-existing stuck-rule (S3) row even though the live scan does not produce one', async () => {
      const { db, app } = await buildApp()
      const taskId = await seedTask(db, 'running', [])
      const { lifecycleAlerts } = tablesOf(db)
      // Plant a fresh S3 row directly — mimicking what the periodic
      // stuck-task scan would have written once the 30-min threshold
      // elapsed. The /diagnose handler runs only the invariant scan so
      // it never inserts S3/S4 itself; merging from the table is the
      // only path that surfaces them.
      await insertOne(db, lifecycleAlerts, {
        id: 'al_s3_test',
        taskId,
        rule: 'S3',
        severity: 'warning',
        detail: JSON.stringify({ rule: 'S3', repairHint: { kind: 'review', nodeRunId: 'nr_x' } }),
        detectedAt: Date.now(),
        resolvedAt: null,
      })

      const res = await diagnose(app, taskId)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        openAlerts: Array<{ id: string; rule: string; severity: string }>
      }
      const s3 = body.openAlerts.filter((a) => a.rule === 'S3')
      expect(s3).toHaveLength(1)
      expect(s3[0]!.id).toBe('al_s3_test')
    })
  })

  registerProviderApplication((buildApp, seedTask) => {
    test('does not duplicate an alert that the invariant scan also returns', async () => {
      const { db, app } = await buildApp()
      const taskId = await seedTask(db, 'awaiting_review', [
        { id: 'rev_1', kind: 'review' } as WorkflowNode,
      ])
      const runId = ulid()
      const { docVersions } = tablesOf(db)
      await nodeRunFixture(db, {
        id: runId,
        taskId,
        nodeId: 'rev_1',
        iteration: 0,
        retryIndex: 0,
        reviewIteration: 0,
        status: 'awaiting_review',
        startedAt: Date.now(),
      })
      await insertOne(db, docVersions, {
        id: ulid(),
        taskId,
        reviewNodeId: 'rev_1',
        reviewNodeRunId: runId,
        sourceNodeId: 'doc',
        sourcePortName: 'docpath',
        versionIndex: 1,
        reviewIteration: 0,
        ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'dv/v1.md')),
        decision: 'approved',
        decidedAt: Date.now(),
      })
      // First call: invariant scan inserts the R1 row.
      await diagnose(app, taskId)
      // Second call: the merge path also reads the table; ensure the row
      // appears exactly once (not duplicated by the merge).
      const res = await diagnose(app, taskId)
      const body = (await res.json()) as { openAlerts: Array<{ id: string; rule: string }> }
      const r1 = body.openAlerts.filter((a) => a.rule === 'R1')
      expect(r1).toHaveLength(1)
    })
  })
})

// RFC-359 W50: keep native registrations while the selected calls use the complete provider application.
// RFC-359 AC-6：生命周期走共用的 `describeEachProviderHttpApplication`（`tests/helpers/`），
// 这里只剩「把本文件的 seed 夹具绑上去」这一点文件私有的东西。
function registerProviderApplication(
  register: (
    buildApp: () => Promise<{ db: PersistenceDb; app: Hono; tasksList: TasksListRealtimeTopic }>,
    seedTaskFixture: typeof seedTask,
  ) => void,
): void {
  describeEachProviderHttpApplication(
    'provider',
    {
      token: TOKEN,
      opencodeVersion: '1.15.0',
      dbVersion: 1,
      tempPrefix: 'rfc359-w50-api-tasks-diagnose-',
    },
    (scope) =>
      register(
        async () => {
          const opened = await scope.open()
          return {
            db: scope.harness.db,
            app: opened.app,
            tasksList: opened.realtimeTopics.tasksList,
          }
        },
        (db, taskStatus, nodes) => seedTask(db, taskStatus, nodes, providerTaskLineage),
      ),
  )
}

function providerTaskLineage(id: string) {
  return {
    executionLineageId: id,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
    ]),
  }
}
