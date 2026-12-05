// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-041 — HTTP layer for task feedback (PR2).
//
// Covers: visibility gate (RFC-285 B1: invisible ≡ missing, both 404), valid POST → 201 + distill job created,
// invalid body → 422, permission gating.

import { taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { ulid } from 'ulid'
import { createSession } from './helpers/auth/sessionStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'
import { resetBroadcastersForTests } from '../src/platform/websocket/broadcaster'
import type { TaskFeedback } from '@agent-workflow/shared'

const DAEMON_TOKEN = 'a'.repeat(64)

interface Harness {
  db: PersistenceDb
  app: Hono
  daemonToken: string
  adminToken: string
  ownerToken: string
  outsiderToken: string
  taskId: string
}

async function buildHarness(scope: ProviderHttpApplicationScope): Promise<Harness> {
  const db = scope.harness.db
  const app = (await scope.open()).app
  const admin = await createUser(db, {
    username: 'alice',
    displayName: 'Alice',
    role: 'admin',
    password: 'longEnoughPassword',
  })
  const owner = await createUser(db, {
    username: 'bob',
    displayName: 'Bob',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const outsider = await createUser(db, {
    username: 'carol',
    displayName: 'Carol',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const adminToken = (await createSession({ db, userId: admin.id })).token
  const ownerToken = (await createSession({ db, userId: owner.id })).token
  const outsiderToken = (await createSession({ db, userId: outsider.id })).token

  const wfId = ulid()
  const { taskCollaborators } = tablesOf(db)
  await workflowFixture(db, {
    id: wfId,
    name: 'wf',
    definition: JSON.stringify({ schemaVersion: 1, name: 'wf', nodes: [], edges: [] }),
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 'fixture',
    workflowId: wfId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/wt',
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: 'agent-workflow/' + taskId,
    baseCommit: null,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
    ownerUserId: owner.id,
  })
  await insertOne(db, taskCollaborators, {
    taskId,
    userId: owner.id,
    role: 'owner',
    addedBy: owner.id,
    addedAt: Date.now(),
  })

  return { db, app, daemonToken: DAEMON_TOKEN, adminToken, ownerToken, outsiderToken, taskId }
}

function authed(token: string, url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  return new Request(`http://localhost${url}`, { ...init, headers })
}

// RFC-359 AC-6：两个引擎各跑一遍。
describeEachProviderHttpApplication(
  'routes-task-feedback',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-task-feedback-',
  },
  (scope) => {
    let h: Harness
    beforeEach(async () => {
      resetBroadcastersForTests()
      h = await buildHarness(scope)
    })

    test('owner POSTs a feedback note → 201 + distill job enqueued', async () => {
      const res = await h.app.fetch(
        authed(h.ownerToken, `/api/tasks/${h.taskId}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ bodyMd: '  always confirm migration safety  ' }),
        }),
      )
      expect(res.status).toBe(201)
      const j = (await res.json()) as { feedback: TaskFeedback; distillJobId: string }
      expect(j.feedback.bodyMd).toBe('always confirm migration safety') // trim
      expect(j.feedback.authorUserId).toBeTruthy()
      expect(j.distillJobId).toBeTruthy()
      const { memoryDistillJobs } = tablesOf(h.db)
      const jobs = await h.db.select().from(memoryDistillJobs)
      expect(jobs.length).toBe(1)
      expect(jobs[0]!.debounceKey).toBe(`${h.taskId}:feedback`)
    })

    test('owner GETs the feedback list (own task)', async () => {
      await h.app.fetch(
        authed(h.ownerToken, `/api/tasks/${h.taskId}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ bodyMd: 'note' }),
        }),
      )
      const res = await h.app.fetch(authed(h.ownerToken, `/api/tasks/${h.taskId}/feedback`))
      expect(res.status).toBe(200)
      const j = (await res.json()) as { items: TaskFeedback[] }
      expect(j.items.length).toBe(1)
    })

    // RFC-285 B1：外人 404 与不存在同形（旧 403 退役），并 oracle 消除——
    // 归一 id 后与真不存在的响应体逐字节相等。
    test('outsider POST → 404 task-not-found（B1 同形 + byte-oracle）', async () => {
      const res = await h.app.fetch(
        authed(h.outsiderToken, `/api/tasks/${h.taskId}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ bodyMd: 'note' }),
        }),
      )
      expect(res.status).toBe(404)
      const missingId = 't_does_not_exist'
      const missing = await h.app.fetch(
        authed(h.outsiderToken, `/api/tasks/${missingId}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ bodyMd: 'note' }),
        }),
      )
      expect(missing.status).toBe(404)
      const normalize = (s: string, id: string): string => s.replaceAll(id, '<ID>')
      expect(normalize(await res.text(), h.taskId)).toBe(normalize(await missing.text(), missingId))
    })

    test('admin sees all tasks even when not a collaborator', async () => {
      const res = await h.app.fetch(
        authed(h.adminToken, `/api/tasks/${h.taskId}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ bodyMd: 'admin note' }),
        }),
      )
      expect(res.status).toBe(201)
    })

    test('missing taskId returns 404', async () => {
      const res = await h.app.fetch(
        authed(h.adminToken, `/api/tasks/t_does_not_exist/feedback`, {
          method: 'POST',
          body: JSON.stringify({ bodyMd: 'note' }),
        }),
      )
      expect(res.status).toBe(404)
    })

    test('empty body → 422', async () => {
      const res = await h.app.fetch(
        authed(h.ownerToken, `/api/tasks/${h.taskId}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ bodyMd: '   ' }),
        }),
      )
      expect(res.status).toBe(422)
    })

    test('body > 4000 → 422', async () => {
      const res = await h.app.fetch(
        authed(h.ownerToken, `/api/tasks/${h.taskId}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ bodyMd: 'x'.repeat(4001) }),
        }),
      )
      expect(res.status).toBe(422)
    })
  },
)
