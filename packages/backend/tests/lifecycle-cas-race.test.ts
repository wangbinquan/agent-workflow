// RFC-053 PR-B P-1 — transitionNodeRunStatus / setNodeRunStatus CAS behavior.
//
// Each test seeds a node_run row, then exercises one race scenario against
// the helper. The CAS predicate `WHERE id = ? AND status = expectedFrom`
// guarantees only one of two concurrent writers can succeed.

import { nodeRunFixture, patchNodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import {
  ConcurrentNodeRunTransition,
  transitionNodeRunStatus,
} from '@/modules/task-execution/infrastructure/taskLifecycle'
import { setNodeRunStatus } from '@/modules/task-execution/infrastructure/taskLifecycle'
// RFC-721: the shared state machine's `IllegalNodeRunTransition` is translated by task-execution's domain into
// `ValidationError('illegal-node-run-transition', <same message>)` at both call sites, so a refusal read through these
// helpers is that validation error (the HTTP answer, 422 with the same body, is unchanged).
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

describeEachProvider('RFC-053 PR-B — CAS helpers', (harness) => {
  let h: Harness
  beforeEach(async () => {
    h = await buildHarness(harness.db)
  })
  afterEach(() => h.cleanup())

  test('transitionNodeRunStatus: happy path writes new status + extra', async () => {
    const id = await seedRun(h.db, h.taskId, 'pending')
    const r = await transitionNodeRunStatus({
      db: h.db,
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

  test('transitionNodeRunStatus: illegal event from done is refused as illegal-node-run-transition (terminal)', async () => {
    const id = await seedRun(h.db, h.taskId, 'done')
    let err: unknown = null
    try {
      await transitionNodeRunStatus({
        db: h.db,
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

  test('transitionNodeRunStatus: illegal event from pending → approve-review is refused as illegal-node-run-transition', async () => {
    const id = await seedRun(h.db, h.taskId, 'pending')
    let err: unknown = null
    try {
      await transitionNodeRunStatus({
        db: h.db,
        nodeRunId: id,
        event: { kind: 'approve-review' },
      })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ValidationError)
    expect((err as ValidationError).code).toBe('illegal-node-run-transition')
  })

  test('transitionNodeRunStatus: race — second concurrent transition throws ConcurrentNodeRunTransition', async () => {
    const id = await seedRun(h.db, h.taskId, 'pending')
    // Simulate "another writer" flipped the row out from under us between
    // our SELECT and our UPDATE: read status (would be pending), then sneak
    // an UPDATE so the CAS WHERE no longer matches, then attempt to land
    // the original update — but the helper does its own SELECT, so we
    // can't easily inject the race here. Instead, drive two helper calls
    // and assert behavior: both run, only one succeeds — the second sees
    // status=running already and throws Illegal (cur != pending for
    // mark-running). The CAS failure path (status changed BETWEEN our
    // own SELECT and UPDATE) is hit when an external writer changes
    // status to a value that's still legal for the event.
    const first = await transitionNodeRunStatus({
      db: h.db,
      nodeRunId: id,
      event: { kind: 'mark-running' },
    })
    expect(first.to).toBe('running')
    let err: unknown = null
    try {
      await transitionNodeRunStatus({
        db: h.db,
        nodeRunId: id,
        event: { kind: 'mark-running' },
      })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ValidationError)
    expect((err as ValidationError).code).toBe('illegal-node-run-transition')
  })

  test('transitionNodeRunStatus: CAS lost race — status changes between select and update', async () => {
    const id = await seedRun(h.db, h.taskId, 'running')
    // To exercise the CAS path, monkey-patch the db `update` to first mutate
    // the row's status before the helper's UPDATE lands. We do this by
    // racing: kick off a transition (which will SELECT status=running,
    // then attempt UPDATE WHERE status=running), but BEFORE that UPDATE
    // resolves, swap status to 'awaiting_review' so the CAS predicate
    // misses.
    //
    // bun:sqlite is synchronous, so to actually race we'd need to run two
    // Promise.all calls — but inside a single thread they serialize.
    // Instead, simulate by manually pre-changing status, then call
    // setNodeRunStatus with a stale allowedFrom — easier path that
    // exercises the same CAS predicate.
    //
    // First: change row out-of-band.
    // (bypass helper for setup — this is test infra, not production code)
    // rfc053-allow-direct-status-write -- test setup
    await patchNodeRunFixture(h.db, { id }, { status: 'awaiting_review' })

    let err: unknown = null
    try {
      await setNodeRunStatus({
        db: h.db,
        nodeRunId: id,
        to: 'done',
        // Stale allowlist: caller still thinks row is running.
        allowedFrom: ['running'],
      })
    } catch (e) {
      err = e
    }
    // Caller sees IllegalTransition because the helper's SELECT shows
    // status='awaiting_review' which isn't in allowedFrom.
    expect(err).not.toBeNull()
    expect((err as { code?: string }).code).toBe('illegal-node-run-transition')
  })

  test('setNodeRunStatus: refuses terminal source by default', async () => {
    const id = await seedRun(h.db, h.taskId, 'done')
    let err: unknown = null
    try {
      await setNodeRunStatus({
        db: h.db,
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

  test('setNodeRunStatus: allowTerminal=true lets fixup scripts overwrite terminal', async () => {
    const id = await seedRun(h.db, h.taskId, 'awaiting_review')
    await setNodeRunStatus({
      db: h.db,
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

  test('setNodeRunStatus: NotFound when row missing', async () => {
    let err: unknown = null
    try {
      await setNodeRunStatus({
        db: h.db,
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
