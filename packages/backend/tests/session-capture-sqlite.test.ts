// RFC-027 T3 — exercises captureChildSessions against a hand-built
// RFC-395 II-a: await the workflow/task/run builders before session capture.
// opencode-shaped SQLite fixture. Covers the path BFS, message+part
// transcoding, the missing-DB fallback, and the readonly contract.

import { nodeRunFixture, readNodeRunFixtures, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { queryRows } from '@/platform/persistence/queryHelpers'
import { describe, expect, test, beforeEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import {
  captureChildSessions,
  captureOpencodeSessionsToSink,
  resolveOpencodeDbPath,
} from '../src/modules/runtime-management/infrastructure/drivers/opencode/sessionCapture'
import type { Logger } from '../src/platform/logging/logger'
import { createRuntimeSessionCapturePersistence } from '../src/modules/task-execution/infrastructure/runtimeSessionCapturePersistence'

const capturePersistence = (db: DbClient) => createRuntimeSessionCapturePersistence(db)

async function seedNodeRun(db: DbClient): Promise<string> {
  const wfId = ulid()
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
    name: 'fixture-task',

    id: taskId,
    workflowId: wfId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/wt',
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: 'agent-workflow/' + taskId,
    baseCommit: null,
    status: 'pending',
    inputs: '{}',
    startedAt: Date.now(),
  })
  const nodeRunId = ulid()
  await nodeRunFixture(db, {
    id: nodeRunId,
    taskId,
    nodeId: 'n1',
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 0,
    status: 'done',
  })
  return nodeRunId
}

interface BuildOpts {
  /** session graph: root → [child A → [grandchild C], child B]. */
  sessions: Array<{ id: string; parent_id: string | null; agent: string | null }>
  messages: Array<{ id: string; session_id: string; time_created: number; data: string }>
  parts: Array<{
    id: string
    message_id: string
    session_id: string
    time_created: number
    data: string
  }>
}

function buildOpencodeDb(opts: BuildOpts): string {
  const dir = mkdtempSync(join(tmpdir(), 'rfc027-oc-'))
  const dbPath = join(dir, 'opencode.db')
  const db = new Database(dbPath, { create: true })
  db.run('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT)')
  db.run(
    'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)',
  )
  db.run(
    'CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)',
  )
  for (const s of opts.sessions) {
    db.run('INSERT INTO session (id, parent_id, agent) VALUES (?, ?, ?)', [
      s.id,
      s.parent_id,
      s.agent,
    ])
  }
  for (const m of opts.messages) {
    db.run('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)', [
      m.id,
      m.session_id,
      m.time_created,
      m.data,
    ])
  }
  for (const p of opts.parts) {
    db.run(
      'INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)',
      [p.id, p.message_id, p.session_id, p.time_created, p.data],
    )
  }
  db.close()
  return dbPath
}

describe('resolveOpencodeDbPath', () => {
  test('honors OPENCODE_TEST_HOME override', () => {
    const path = resolveOpencodeDbPath({
      OPENCODE_TEST_HOME: '/tmp/fake-home',
      XDG_DATA_HOME: '/tmp/fake-home/data',
    } as NodeJS.ProcessEnv)
    expect(path.replace(/\\/g, '/')).toBe('/tmp/fake-home/data/opencode/opencode.db')
  })

  test('falls back to ~/.local/share/opencode/opencode.db when no XDG override (regression: matches opencode xdg-basedir on macOS too)', () => {
    // opencode resolves data dir via xdg-basedir v5 which returns
    // `~/.local/share` on BOTH macOS and Linux (verified in-repo: see
    // /Users/wangbinquan/Documents/code/opencode/packages/core/src/global.ts:3).
    // An earlier macOS-only Library/Application Support branch caused
    // captureChildSessions + captureDistillJobSession to silently fail
    // with `opencode-db-not-found` for every run on this developer's
    // machine. This test locks in the corrected behavior so the
    // wrong-platform branch can't reappear.
    const path = resolveOpencodeDbPath({
      OPENCODE_TEST_HOME: '/users/me',
    } as NodeJS.ProcessEnv)
    expect(path.replace(/\\/g, '/')).toBe('/users/me/.local/share/opencode/opencode.db')
  })
})

describe('captureChildSessions', () => {
  let db: DbClient
  let nodeRunId: string
  beforeEach(async () => {
    db = createInMemoryDb()
    nodeRunId = await seedNodeRun(db)
  })

  test('missing opencode DB writes a subagent_capture_failed marker and returns failed=true', async () => {
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: '/tmp/definitely-does-not-exist-xyz/opencode.db',
    })
    expect(result.failed).toBe(true)
    expect(result.failureReason).toBe('opencode-db-not-found')
    const { nodeRunEvents } = tablesOf(db)
    const rows = queryRows(
      db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('subagent_capture_failed')
  })

  test('BFS pulls a three-level nested session tree (root → A → B → C)', async () => {
    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: null, agent: 'rootAgent' },
        { id: 'A', parent_id: 'root', agent: 'midAgent' },
        { id: 'B', parent_id: 'A', agent: 'leafAgent' },
        { id: 'C', parent_id: 'B', agent: 'tinyAgent' },
      ],
      messages: [
        { id: 'mA', session_id: 'A', time_created: 10, data: '{}' },
        { id: 'mB', session_id: 'B', time_created: 20, data: '{}' },
        { id: 'mC', session_id: 'C', time_created: 30, data: '{}' },
      ],
      parts: [
        {
          id: 'pA',
          message_id: 'mA',
          session_id: 'A',
          time_created: 10,
          data: '{"type":"text","text":"a"}',
        },
        {
          id: 'pB',
          message_id: 'mB',
          session_id: 'B',
          time_created: 20,
          data: '{"type":"text","text":"b"}',
        },
        {
          id: 'pC',
          message_id: 'mC',
          session_id: 'C',
          time_created: 30,
          data: '{"type":"text","text":"c"}',
        },
      ],
    })
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
    })
    expect(result.failed).toBe(false)
    expect(result.capturedSessionIds.sort()).toEqual(['A', 'B', 'C'])
    expect(result.insertedEventRows).toBe(3)
    const { nodeRunEvents } = tablesOf(db)
    const rows = queryRows(
      db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    )
    const bySession = new Map<string, typeof rows>()
    for (const r of rows) {
      const key = r.sessionId ?? '<null>'
      const arr = bySession.get(key) ?? []
      arr.push(r)
      bySession.set(key, arr)
    }
    expect(bySession.get('A')?.[0]!.parentSessionId).toBe('root')
    expect(bySession.get('B')?.[0]!.parentSessionId).toBe('A')
    expect(bySession.get('C')?.[0]!.parentSessionId).toBe('B')
  })

  test('skips the root session itself — parent stdout already wrote root events', async () => {
    const opencodeDb = buildOpencodeDb({
      sessions: [{ id: 'root', parent_id: null, agent: 'rootAgent' }],
      messages: [{ id: 'mR', session_id: 'root', time_created: 1, data: '{}' }],
      parts: [
        {
          id: 'pR',
          message_id: 'mR',
          session_id: 'root',
          time_created: 1,
          data: '{"type":"text","text":"root"}',
        },
      ],
    })
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
    })
    expect(result.capturedSessionIds).toEqual([])
    expect(result.insertedEventRows).toBe(0)
    const { nodeRunEvents } = tablesOf(db)
    const rows = queryRows(
      db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    )
    expect(rows).toHaveLength(0)
  })

  test('readonly contract — capture does not write to the opencode DB', async () => {
    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: null, agent: 'r' },
        { id: 'A', parent_id: 'root', agent: 'a' },
      ],
      messages: [{ id: 'mA', session_id: 'A', time_created: 1, data: '{}' }],
      parts: [
        {
          id: 'pA',
          message_id: 'mA',
          session_id: 'A',
          time_created: 1,
          data: '{"type":"text","text":"x"}',
        },
      ],
    })
    await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
    })
    // Verify no writes happened to the opencode db (row counts unchanged).
    const verify = new Database(opencodeDb, { readonly: true })
    const sessionCount = verify.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM session').get()!
      .c
    const partCount = verify.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM part').get()!.c
    verify.close()
    expect(sessionCount).toBe(2)
    expect(partCount).toBe(1)
  })

  test('schema mismatch (missing column) lands a capture-failed marker, does not throw', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rfc027-broken-'))
    const dbPath = join(dir, 'opencode.db')
    const broken = new Database(dbPath, { create: true })
    broken.run('CREATE TABLE session (id TEXT PRIMARY KEY)') // missing parent_id, agent
    broken.close()
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: dbPath,
    })
    expect(result.failed).toBe(true)
    const { nodeRunEvents } = tablesOf(db)
    const rows = queryRows(
      db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    )
    expect(rows.some((r) => r.kind === 'subagent_capture_failed')).toBe(true)
  })

  test('generic sink capture masks credential-shaped persistence failures', async () => {
    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: null, agent: 'root' },
        { id: 'child', parent_id: 'root', agent: 'child' },
      ],
      messages: [{ id: 'm1', session_id: 'child', time_created: 1, data: '{}' }],
      parts: [
        {
          id: 'p1',
          message_id: 'm1',
          session_id: 'child',
          time_created: 1,
          data: '{"type":"text","text":"child output"}',
        },
      ],
    })
    const credentialPieces = ['sk-live-', 'AAAABBBB', 'CCCCDDDD', 'EEEEFFFF', '11112222']
    const secret = credentialPieces.join('')
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
    const log: Logger = {
      debug: () => {},
      info: () => {},
      warn: (message, fields) => warnings.push({ message, fields }),
      error: () => {},
      child: () => log,
    }
    const result = await captureOpencodeSessionsToSink({
      rootSessionId: 'root',
      opencodeDbPath: opencodeDb,
      log,
      sink: {
        append: async () => {
          throw new Error(`capture failed https://u:${secret}@api.example.com/x`)
        },
        setRootSessionId: async () => {},
        markTerminal: async () => {},
      },
    })

    expect(result.failed).toBe(true)
    expect(result.failureReason).not.toContain(secret)
    expect(JSON.stringify(warnings)).not.toContain(secret)
    expect(JSON.stringify(warnings)).toContain('‹redacted›')
  })

  test('cycle in session.parent_id (root → A → root) is bounded by visited set', async () => {
    // While opencode shouldn't ever insert such a cycle, the BFS must
    // terminate even on malformed data so capture failures don't hang
    // the runner.
    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: 'A', agent: 'r' },
        { id: 'A', parent_id: 'root', agent: 'a' },
      ],
      messages: [],
      parts: [],
    })
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
    })
    expect(result.failed).toBe(false)
    expect(result.capturedSessionIds).toEqual(['A'])
  })

  test('RFC-026 inline-mode dedup: child sessions already captured by sibling node_runs are skipped', async () => {
    const { nodeRunEvents } = tablesOf(db)
    // Two node_runs in the same task share the same opencode root
    // session. First run already captured child session 'shared'.
    // Second run's capture must skip 'shared' and only write 'new'.
    const taskRow = (
      await readNodeRunFixtures(db).then((rows) => rows.map((row) => ({ taskId: row.taskId })))
    )[0]!
    const taskId = taskRow.taskId
    const siblingId = ulid()
    await nodeRunFixture(db, {
      id: siblingId,
      taskId,
      nodeId: 'n2',
      iteration: 0,
      retryIndex: 0,
      reviewIteration: 0,
      status: 'done',
    })
    // Pre-populate sibling's events under sessionId='shared' to
    // simulate the first inline round's capture.
    insertOne(db, nodeRunEvents, {
      nodeRunId: siblingId,
      ts: 100,
      kind: 'text',
      payload: '{"part":{"type":"text","text":"prior round"}}',
      sessionId: 'shared',
      parentSessionId: 'root',
    })

    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: null, agent: 'r' },
        { id: 'shared', parent_id: 'root', agent: 'a' },
        { id: 'new', parent_id: 'root', agent: 'b' },
      ],
      messages: [
        { id: 'mS', session_id: 'shared', time_created: 200, data: '{}' },
        { id: 'mN', session_id: 'new', time_created: 300, data: '{}' },
      ],
      parts: [
        {
          id: 'pS',
          message_id: 'mS',
          session_id: 'shared',
          time_created: 200,
          data: '{"type":"text","text":"shared text"}',
        },
        {
          id: 'pN',
          message_id: 'mN',
          session_id: 'new',
          time_created: 300,
          data: '{"type":"text","text":"new text"}',
        },
      ],
    })

    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId, // this run, NOT the sibling
      taskId,
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
    })
    expect(result.failed).toBe(false)
    // Only 'new' should be in capturedSessionIds (shared was deduped).
    expect(result.capturedSessionIds.sort()).toEqual(['new'])
    expect(result.insertedEventRows).toBe(1)
    // node_run_events under THIS nodeRunId should not contain 'shared'.
    const myRows = queryRows(
      db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    )
    expect(myRows.find((r) => r.sessionId === 'shared')).toBeUndefined()
    expect(myRows.find((r) => r.sessionId === 'new')).toBeDefined()
  })

  // RFC-048 — partId-level dedupe so the post-run BFS doesn't double-write
  // rows the live poller already flushed during the run. Omitting the new
  // option preserves byte-for-byte RFC-027 behavior; supplying it filters
  // each session's part rows before INSERT.

  test('RFC-048: alreadyInsertedPartIds skips rows the live poller already wrote', async () => {
    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: null, agent: 'r' },
        { id: 'A', parent_id: 'root', agent: 'a' },
      ],
      messages: [{ id: 'mA', session_id: 'A', time_created: 10, data: '{}' }],
      parts: [
        {
          id: 'pLive',
          message_id: 'mA',
          session_id: 'A',
          time_created: 10,
          data: '{"type":"text","text":"live"}',
        },
        {
          id: 'pPost',
          message_id: 'mA',
          session_id: 'A',
          time_created: 11,
          data: '{"type":"text","text":"post"}',
        },
      ],
    })
    const already = new Map<string, Set<string>>([['A', new Set(['pLive'])]])
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
      alreadyInsertedPartIds: already,
    })
    expect(result.failed).toBe(false)
    expect(result.insertedEventRows).toBe(1) // only pPost
    const { nodeRunEvents } = tablesOf(db)
    const rows = queryRows(
      db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.payload).toContain('post')
  })

  test('RFC-048: alreadyInsertedPartIds covering every part of a session inserts 0 rows and does not throw', async () => {
    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: null, agent: 'r' },
        { id: 'A', parent_id: 'root', agent: 'a' },
      ],
      messages: [{ id: 'mA', session_id: 'A', time_created: 10, data: '{}' }],
      parts: [
        {
          id: 'pA',
          message_id: 'mA',
          session_id: 'A',
          time_created: 10,
          data: '{"type":"text","text":"x"}',
        },
      ],
    })
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
      alreadyInsertedPartIds: new Map([['A', new Set(['pA'])]]),
    })
    expect(result.failed).toBe(false)
    expect(result.insertedEventRows).toBe(0)
  })

  test('RFC-048: omitted alreadyInsertedPartIds preserves byte-level RFC-027 behavior', async () => {
    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: null, agent: 'r' },
        { id: 'A', parent_id: 'root', agent: 'a' },
      ],
      messages: [{ id: 'mA', session_id: 'A', time_created: 10, data: '{}' }],
      parts: [
        {
          id: 'pA',
          message_id: 'mA',
          session_id: 'A',
          time_created: 10,
          data: '{"type":"text","text":"x"}',
        },
      ],
    })
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
    })
    expect(result.insertedEventRows).toBe(1)
  })

  test('without taskId, dedup is skipped (legacy callers unchanged)', async () => {
    const opencodeDb = buildOpencodeDb({
      sessions: [
        { id: 'root', parent_id: null, agent: 'r' },
        { id: 'X', parent_id: 'root', agent: 'a' },
      ],
      messages: [{ id: 'mX', session_id: 'X', time_created: 1, data: '{}' }],
      parts: [
        {
          id: 'pX',
          message_id: 'mX',
          session_id: 'X',
          time_created: 1,
          data: '{"type":"text","text":"x"}',
        },
      ],
    })
    const result = await captureChildSessions({
      rootSessionId: 'root',
      nodeRunId,
      // taskId intentionally omitted — backward compat with pre-dedup callers
      persistence: capturePersistence(db),
      opencodeDbPath: opencodeDb,
    })
    expect(result.failed).toBe(false)
    expect(result.capturedSessionIds).toEqual(['X'])
  })
})
