// RFC-239 — route-level error codes, named here so the route-error-code
// coverage guard sees a test that exercises each NEW code:
//   file-content-side-invalid / narrative-scope-invalid / narrative-not-found
// (the service-level codes are asserted in task-file-content.test.ts /
// change-narrative.test.ts by behavior).
// RFC-731 — what the two narrative POSTs answer when nothing runs: canceling is 204 with nothing to cancel (never a new
// row: GET stays 404), and generating names the real reason, task-no-base-commit (409) or task-worktree-missing (410),
// where a cleaned-up worktree used to read as "no changed files". An observer is refused both with one code.

import { taskFixture, workflowFixture, type TaskFixtureSpec } from './helpers/model'
import { describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createSession } from './helpers/auth/sessionStore'
import { createUser } from './helpers/userFixture'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'

const TOKEN = 'a'.repeat(64)

async function seedTask(
  db: PersistenceDb,
  patch: Partial<TaskFixtureSpec> = {},
  lineage?: typeof providerTaskLineage,
): Promise<string> {
  const taskId = `01RC${Math.random().toString(36).slice(2, 10).toUpperCase()}`
  const workflowId = `wf-${taskId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'w',
    definition: JSON.stringify({ nodes: [], edges: [] }),
  })
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/none',
    worktreePath: '/tmp/none',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
    ...patch,
    ...(lineage?.(taskId) ?? {}),
  })
  return taskId
}

async function getJson(
  app: Hono,
  path: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(path, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** The answer of a bodiless POST; `code` is null when there is no body (204). */
async function post(
  app: Hono,
  path: string,
  token = TOKEN,
): Promise<{ status: number; code: string | null }> {
  const res = await app.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  })
  const text = await res.text()
  return {
    status: res.status,
    code: text === '' ? null : (JSON.parse(text) as { code: string }).code,
  }
}

describe('RFC-239 route error codes', () => {
  registerProviderApplication((buildApp, seedTask) => {
    test('file-content with a bad side → 422 file-content-side-invalid', async () => {
      const { db, app } = await buildApp()
      const id = await seedTask(db)
      const r = await getJson(app, `/api/tasks/${id}/file-content?path=a.md&side=weird`)
      expect(r.status).toBe(422)
      expect(r.body.code).toBe('file-content-side-invalid')
    })
  })

  registerProviderApplication((buildApp, seedTask) => {
    test('change-narrative with a non-task scope → 422 narrative-scope-invalid', async () => {
      const { db, app } = await buildApp()
      const id = await seedTask(db)
      const r = await getJson(app, `/api/tasks/${id}/change-narrative?scope=node`)
      expect(r.status).toBe(422)
      expect(r.body.code).toBe('narrative-scope-invalid')
    })
  })

  registerProviderApplication((buildApp, seedTask) => {
    test('change-narrative before any generation → 404 narrative-not-found', async () => {
      const { db, app } = await buildApp()
      const id = await seedTask(db)
      const r = await getJson(app, `/api/tasks/${id}/change-narrative`)
      expect(r.status).toBe(404)
      expect(r.body.code).toBe('narrative-not-found')
    })
  })

  registerProviderApplication((buildApp, seedTask) => {
    test('RFC-731: canceling with nothing generated → 204, repeated too, and GET stays 404', async () => {
      const { db, app } = await buildApp()
      const id = await seedTask(db)
      const cancel = `/api/tasks/${id}/change-narrative/cancel`
      expect(await post(app, cancel)).toEqual({ status: 204, code: null })
      expect(await post(app, cancel)).toEqual({ status: 204, code: null })
      const r = await getJson(app, `/api/tasks/${id}/change-narrative`)
      expect([r.status, r.body.code]).toEqual([404, 'narrative-not-found'])
    })

    test('RFC-731: canceling for a task that does not exist → 404 task-not-found', async () => {
      const { app } = await buildApp()
      expect(await post(app, '/api/tasks/01RCNOSUCHTASK/change-narrative/cancel')).toEqual({
        status: 404,
        code: 'task-not-found',
      })
    })

    test('RFC-731: generating without a base commit → 409 task-no-base-commit', async () => {
      const { db, app } = await buildApp()
      const id = await seedTask(db, { baseCommit: null })
      expect(await post(app, `/api/tasks/${id}/change-narrative`)).toEqual({
        status: 409,
        code: 'task-no-base-commit',
      })
    })

    test('RFC-731: generating with a base commit and no worktree → 410 task-worktree-missing', async () => {
      const { db, app } = await buildApp()
      const id = await seedTask(db, {
        baseCommit: 'b'.repeat(40),
        worktreePath: '/tmp/rfc731-no-such-worktree',
      })
      expect(await post(app, `/api/tasks/${id}/change-narrative`)).toEqual({
        status: 410,
        code: 'task-worktree-missing',
      })
    })

    test('RFC-731: an observer reads the status, and is refused canceling as generating', async () => {
      const { db, app } = await buildApp()
      const person = async (username: string) => {
        const { id } = await createUser(db, {
          username,
          displayName: username,
          role: 'user',
          password: 'longEnoughPassword',
        })
        return { id, token: (await createSession({ db, userId: id })).token }
      }
      const owner = await person('narrative-owner')
      const observer = await person('narrative-observer')
      const id = await seedTask(db, { ownerUserId: owner.id })
      const addedAt = Date.now()
      await db.insert(tablesOf(db).taskCollaborators).values([
        { taskId: id, userId: owner.id, role: 'owner', addedBy: owner.id, addedAt },
        { taskId: id, userId: observer.id, role: 'observer', addedBy: owner.id, addedAt },
      ])
      // Not 404 task-not-found: the observer sees the task, so the refusals below are the member gate's.
      const read = await app.request(`/api/tasks/${id}/change-narrative`, {
        headers: { authorization: `Bearer ${observer.token}` },
      })
      expect(((await read.json()) as { code: string }).code).toBe('narrative-not-found')
      const refused = { status: 403, code: 'task-observer-read-only' }
      expect(await post(app, `/api/tasks/${id}/change-narrative`, observer.token)).toEqual(refused)
      expect(await post(app, `/api/tasks/${id}/change-narrative/cancel`, observer.token)).toEqual(
        refused,
      )
      expect(await post(app, `/api/tasks/${id}/change-narrative/cancel`, owner.token)).toEqual({
        status: 204,
        code: null,
      })
    })
  })
})

// RFC-359 W50: keep native registrations while the selected calls use the complete provider application.
// RFC-359 AC-6：生命周期走共用的 `describeEachProviderHttpApplication`（`tests/helpers/`），
// 这里只剩「把本文件的 seed 夹具绑上去」这一点文件私有的东西。
function registerProviderApplication(
  register: (
    buildApp: () => Promise<{ db: PersistenceDb; app: Hono }>,
    seedTaskFixture: (db: PersistenceDb, patch?: Partial<TaskFixtureSpec>) => Promise<string>,
  ) => void,
): void {
  describeEachProviderHttpApplication(
    'provider',
    {
      token: TOKEN,
      opencodeVersion: '1.15.0',
      dbVersion: 1,
      tempPrefix: 'rfc359-w50-rfc239-route-error-codes-',
    },
    (scope) =>
      register(
        async () => ({ db: scope.harness.db, app: (await scope.open()).app }),
        (db, patch) => seedTask(db, patch, providerTaskLineage),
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
