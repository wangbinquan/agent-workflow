// RFC-053 PR-B integration boundary — ConcurrentNodeRunTransition (CAS
// race of a node-run status write) and IllegalNodeRunTransition
// (legality check in `nextNodeRunStatus`) thrown inside a Hono handler
// must propagate to the shared errorHandler as HTTP 409 / 422 with the
// structured payload `{ code, message }`.
//
// PR-B's `tests/lifecycle-cas-race.test.ts` covers the type-level
// shape (err.status === 409 + err.code). This file covers the routing
// boundary (errorHandler doesn't double-wrap / smother / mistype the
// response).

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { ulid } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { DrizzleNodeRunLifecyclePersistence } from '@/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import { ConcurrentNodeRunTransition } from '@/modules/task-execution/domain/concurrentNodeRunTransition'
import { errorHandler } from '../src/platform/http/errorResponse'

async function seedNodeRun(
  db: PersistenceDb,
  status:
    | 'pending'
    | 'running'
    | 'done'
    | 'awaiting_review'
    | 'awaiting_human'
    | 'failed'
    | 'canceled'
    | 'interrupted',
): Promise<{ nodeRunId: string }> {
  await workflowFixture(db, { id: 'w', name: 'w', definition: '{}' })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId: 'w',
    workflowSnapshot: '{}',
    repoPath: '/tmp',
    worktreePath: '/tmp',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  const nodeRunId = ulid()
  await nodeRunFixture(db, {
    id: nodeRunId,
    taskId,
    nodeId: 'n',
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 0,
    status,
    startedAt: status === 'pending' ? null : Date.now(),
  })
  return { nodeRunId }
}

describeEachProvider(
  'RFC-053 — IllegalNodeRunTransition in a route → HTTP 422 + structured code',
  (harness) => {
    test('approve-review on a `running` row → 422 illegal-node-run-transition', async () => {
      const db = harness.db
      const { nodeRunId } = await seedNodeRun(db, 'running')
      const app = new Hono()
      app.onError(errorHandler)
      app.post('/test/approve/:id', async (c) => {
        const id = c.req.param('id')
        await new DrizzleNodeRunLifecyclePersistence(db).transition({
          nodeRunId: id,
          event: { kind: 'approve-review' }, // only legal from awaiting_review
        })
        return c.json({ ok: true })
      })
      const r = await app.request(`/test/approve/${nodeRunId}`, { method: 'POST' })
      expect(r.status).toBe(422)
      const body = (await r.json()) as { ok: false; code: string; message: string }
      expect(body.code).toBe('illegal-node-run-transition')
      expect(body.message).toMatch(/approve-review/)
    })

    test('mark-running on a terminal `done` row → 422', async () => {
      const db = harness.db
      const { nodeRunId } = await seedNodeRun(db, 'done')
      const app = new Hono()
      app.onError(errorHandler)
      app.post('/test/start/:id', async (c) => {
        const id = c.req.param('id')
        await new DrizzleNodeRunLifecyclePersistence(db).transition({
          nodeRunId: id,
          event: { kind: 'mark-running' },
          extra: {
            identity: {
              startedAt: Date.now(),
            },
          },
        })
        return c.json({ ok: true })
      })
      const r = await app.request(`/test/start/${nodeRunId}`, { method: 'POST' })
      expect(r.status).toBe(422)
      const body = (await r.json()) as { code: string }
      expect(body.code).toBe('illegal-node-run-transition')
    })
  },
)

describeEachProvider(
  'RFC-053 — ConcurrentNodeRunTransition in a route → HTTP 409 + structured code',
  (harness) => {
    test('directly thrown from a handler → errorHandler maps to 409', async () => {
      const app = new Hono()
      app.onError(errorHandler)
      app.post('/test/race/:id', () => {
        throw new ConcurrentNodeRunTransition('nr1', 'pending', 'mark-running')
      })
      const r = await app.request('/test/race/nr1', { method: 'POST' })
      expect(r.status).toBe(409)
      const body = (await r.json()) as { ok: false; code: string; message: string }
      expect(body.code).toBe('concurrent-node-run-transition')
      expect(body.message).toMatch(/changed concurrently/)
    })

    test('NotFoundError from missing nodeRunId → 404 node-run-not-found', async () => {
      const db = harness.db
      const app = new Hono()
      app.onError(errorHandler)
      app.post('/test/missing/:id', async (c) => {
        const id = c.req.param('id')
        await new DrizzleNodeRunLifecyclePersistence(db).transition({
          nodeRunId: id,
          event: { kind: 'mark-running' },
        })
        return c.json({ ok: true })
      })
      const r = await app.request('/test/missing/does-not-exist', { method: 'POST' })
      expect(r.status).toBe(404)
      const body = (await r.json()) as { code: string }
      expect(body.code).toBe('node-run-not-found')
    })
  },
)
