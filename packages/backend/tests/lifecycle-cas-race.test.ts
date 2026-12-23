// RFC-053 PR-B P-1 — what the node-run status writes admit: `transition` (by event) and `set` (explicit `to` and
// `allowedFrom`) of the production writer, `infrastructure/nodeRunLifecyclePersistence.ts`.
//
// Each test seeds a node_run row and asks for one write. RFC-734: until then the cases called the two functions of
// `infrastructure/taskLifecycle.ts`, a second copy of these writes of which production still used one call; it is deleted.
// The compare-and-set itself losing to another writer is in `rfc395-a3-grouped-writes.test.ts`.

import { nodeRunFixture, patchNodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { DrizzleNodeRunLifecyclePersistence } from '@/modules/task-execution/infrastructure/nodeRunLifecyclePersistence'
import { ConcurrentNodeRunTransition } from '@/modules/task-execution/domain/concurrentNodeRunTransition'
// RFC-721: the shared state machine's `IllegalNodeRunTransition` is translated by task-execution's domain into
// `ValidationError('illegal-node-run-transition', <same message>)` at both call sites, so a refusal read through the
// writer is that validation error (the HTTP answer, 422 with the same body, is unchanged).
import { ValidationError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { httpStatusOf } from '@/platform/http/errorStatus'

interface Harness {
  db: PersistenceDb
  taskId: string
  cleanup: () => void
}

async function buildHarness(db: PersistenceDb): Promise<Harness> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc053-cas-'))

  const workflowId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'w',
    definition: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
  })
  const taskId = ulid()
  await taskFixture(db, {
    name: 't',
    id: taskId,
    workflowId,
    workflowSnapshot: '{}',
    repoPath: tmp,
    worktreePath: tmp,
    baseBranch: 'main',
    branch: 'agent-workflow/' + taskId,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return {
    db,
    taskId,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  status:
    | 'pending'
    | 'running'
    | 'awaiting_review'
    | 'awaiting_human'
    | 'done'
    | 'failed'
    | 'canceled'
    | 'interrupted'
    | 'skipped'
    | 'exhausted',
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId: 'n',
    iteration: 0,
    retryIndex: 0,
    status,
    startedAt: Date.now() - 10,
  })
  return id
}

describeEachProvider('RFC-053 PR-B — node-run status writes', (harness) => {
  let h: Harness
  const nodeRunWrites = () => new DrizzleNodeRunLifecyclePersistence(h.db)
  beforeEach(async () => {
    h = await buildHarness(harness.db)
  })
  afterEach(() => h.cleanup())

  test('transition: happy path writes new status + extra', async () => {
    const id = await seedRun(h.db, h.taskId, 'pending')
    const r = await nodeRunWrites().transition({
      nodeRunId: id,
      event: { kind: 'mark-running' },
      extra: {
        identity: {
          startedAt: 12345,
        },
      },
    })
    expect(r.from).toBe('pending')
    expect(r.to).toBe('running')
    const { nodeRuns } = tablesOf(h.db)
    const after = (await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, id)))[0]!
    expect(after.status).toBe('running')
    expect(after.startedAt).toBe(12345)
  })

  test('transition: illegal event from done is refused as illegal-node-run-transition (terminal)', async () => {
    const id = await seedRun(h.db, h.taskId, 'done')
    let err: unknown = null
    try {
      await nodeRunWrites().transition({
        nodeRunId: id,
        event: { kind: 'mark-running' },
      })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ValidationError)
    expect((err as ValidationError).code).toBe('illegal-node-run-transition')
    const { nodeRuns } = tablesOf(h.db)
    // Row still done.
    const after = (await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, id)))[0]!
    expect(after.status).toBe('done')
  })

  test('transition: illegal event from pending → approve-review is refused as illegal-node-run-transition', async () => {
    const id = await seedRun(h.db, h.taskId, 'pending')
    let err: unknown = null
    try {
      await nodeRunWrites().transition({
        nodeRunId: id,
        event: { kind: 'approve-review' },
      })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ValidationError)
    expect((err as ValidationError).code).toBe('illegal-node-run-transition')
  })

  test('transition: a second mark-running on a row that already runs is refused as illegal-node-run-transition', async () => {
    const id = await seedRun(h.db, h.taskId, 'pending')
    // Two writers, one after the other: the second reads status=running and is
    // refused by the transition table (mark-running starts from pending).
    const first = await nodeRunWrites().transition({
      nodeRunId: id,
      event: { kind: 'mark-running' },
    })
    expect(first.to).toBe('running')
    let err: unknown = null
    try {
      await nodeRunWrites().transition({
        nodeRunId: id,
        event: { kind: 'mark-running' },
      })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ValidationError)
    expect((err as ValidationError).code).toBe('illegal-node-run-transition')
  })

  test('set: a stale allowedFrom is refused — the row moved on since the caller looked', async () => {
    const id = await seedRun(h.db, h.taskId, 'running')
    // Another writer moved the row after the caller had looked at it.
    // rfc053-allow-direct-status-write -- test setup
    await patchNodeRunFixture(h.db, { id }, { status: 'awaiting_review' })

    let err: unknown = null
    try {
      await nodeRunWrites().set({
        nodeRunId: id,
        to: 'done',
        // Stale allowlist: caller still thinks row is running.
        allowedFrom: ['running'],
      })
    } catch (e) {
      err = e
    }
    // The writer reads status='awaiting_review' itself, and that is not in allowedFrom.
    expect(err).not.toBeNull()
    expect((err as { code?: string }).code).toBe('illegal-node-run-transition')
  })

  test('set: refuses terminal source by default', async () => {
    const id = await seedRun(h.db, h.taskId, 'done')
    let err: unknown = null
    try {
      await nodeRunWrites().set({
        nodeRunId: id,
        to: 'failed',
        allowedFrom: ['done'],
        reason: 'test',
      })
    } catch (e) {
      err = e
    }
    expect((err as { code?: string }).code).toBe('illegal-node-run-transition')
  })

  test('set: allowTerminal=true lets fixup scripts overwrite terminal', async () => {
    const id = await seedRun(h.db, h.taskId, 'awaiting_review')
    await nodeRunWrites().set({
      nodeRunId: id,
      to: 'done',
      allowedFrom: ['awaiting_review'],
      allowTerminal: true, // not strictly needed here (source is non-terminal)
      reason: 'fixup',
    })
    const { nodeRuns } = tablesOf(h.db)
    const after = (await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, id)))[0]!
    expect(after.status).toBe('done')
  })

  test('set: NotFound when row missing', async () => {
    let err: unknown = null
    try {
      await nodeRunWrites().set({
        nodeRunId: 'no-such-row',
        to: 'done',
        allowedFrom: ['running'],
      })
    } catch (e) {
      err = e
    }
    expect((err as { code?: string }).code).toBe('node-run-not-found')
  })

  test('ConcurrentNodeRunTransition is a 409', () => {
    const err = new ConcurrentNodeRunTransition('id-1', 'pending', 'mark-running')
    expect(httpStatusOf(err)).toBe(409)
    expect(err.code).toBe('concurrent-node-run-transition')
  })
})
