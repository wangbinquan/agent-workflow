// P-5-01: events archival background task + endpoint fallback.

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { archiveEvents } from './helpers/taskEventArchive'
import { readArchivedEvents } from '../src/platform/background/eventsArchiveReader'
import {
  nodeRunEventsProjection,
  nodeRunStdoutProjection,
} from '../src/modules/task-execution/application/taskRoutes/taskRouteQueries'
import { taskRouteReadsFor } from './helpers/taskRouteReads'

interface Harness {
  db: PersistenceDb
  logsDir: string
  cleanup: () => void
}

function buildHarness(db: PersistenceDb): Harness {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-events-archive-'))
  return {
    db,
    logsDir: join(tmp, 'logs'),
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

async function seedTaskWithNodeRun(
  h: Harness,
  opts: { events?: number; kind?: 'text' | 'stderr' } = {},
): Promise<{ taskId: string; nodeRunId: string; eventIds: number[] }> {
  const workflowId = ulid()
  const taskId = ulid()
  const nodeRunId = ulid()
  const { nodeRunEvents } = tablesOf(h.db)
  await workflowFixture(h.db, {
    id: workflowId,
    name: 'wf',
    definition: '{}',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await taskFixture(h.db, {
    name: 'fixture-task',

    id: taskId,
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/r',
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  await nodeRunFixture(h.db, {
    id: nodeRunId,
    taskId,
    nodeId: 'n1',
    status: 'running',
    startedAt: Date.now(),
  })
  const eventIds: number[] = []
  const n = opts.events ?? 0
  for (let i = 0; i < n; i++) {
    const row = await h.db
      .insert(nodeRunEvents)
      .values({
        nodeRunId,
        ts: Date.now() + i,
        kind: opts.kind ?? 'text',
        payload: JSON.stringify({ chunk: i }),
      })
      .returning({ id: nodeRunEvents.id })
    eventIds.push(row[0]!.id)
  }
  return { taskId, nodeRunId, eventIds }
}

describeEachProvider('archiveEvents', (provider) => {
  let h: Harness
  beforeEach(() => {
    h = buildHarness(provider.db)
  })
  afterEach(() => h.cleanup())

  test('no-op when row count is below per-group threshold', async () => {
    const { nodeRunId } = await seedTaskWithNodeRun(h, { events: 5 })
    const r = await archiveEvents(
      h.db,
      { eventsArchiveThresholds: { perNodeRunRows: 10, globalRows: 1000 } },
      h.logsDir,
    )
    expect(r.perGroupArchived).toBe(0)
    expect(r.globalArchived).toBe(0)
    expect(r.files).toEqual([])
    const { nodeRunEvents } = tablesOf(h.db)
    const remaining = await h.db
      .select()
      .from(nodeRunEvents)
      .where(eq(nodeRunEvents.nodeRunId, nodeRunId))
    expect(remaining.length).toBe(5)
  })

  test('archives oldest rows when per-group threshold is exceeded', async () => {
    const { taskId, nodeRunId } = await seedTaskWithNodeRun(h, { events: 10 })
    const r = await archiveEvents(
      h.db,
      { eventsArchiveThresholds: { perNodeRunRows: 4, globalRows: 1000 } },
      h.logsDir,
    )
    expect(r.perGroupArchived).toBe(6)
    expect(r.files.length).toBe(1)
    const file = join(h.logsDir, taskId, `${nodeRunId}.jsonl`)
    expect(existsSync(file)).toBe(true)
    const lines = readFileSync(file, 'utf-8').trim().split('\n')
    expect(lines.length).toBe(6)
    const first = JSON.parse(lines[0]!) as { id: number; payload: string }
    expect(first.payload).toContain('"chunk":0')
    const { nodeRunEvents } = tablesOf(h.db)
    // DB now holds the latest 4.
    const remaining = await h.db
      .select()
      .from(nodeRunEvents)
      .where(eq(nodeRunEvents.nodeRunId, nodeRunId))
    expect(remaining.length).toBe(4)
  })

  test('RFC-338 Worker row budget yields a backlog across resumable passes', async () => {
    const { nodeRunId } = await seedTaskWithNodeRun(h, { events: 10 })
    const config = { eventsArchiveThresholds: { perNodeRunRows: 4, globalRows: 1_000 } }
    const first = await archiveEvents(h.db, config, h.logsDir, { rowBudgetRows: 3 })
    expect(first.perGroupArchived).toBe(3)
    const { nodeRunEvents } = tablesOf(h.db)
    expect(
      await h.db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    ).toHaveLength(7)

    const second = await archiveEvents(h.db, config, h.logsDir, { rowBudgetRows: 3 })
    expect(second.perGroupArchived).toBe(3)
    expect(
      await h.db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    ).toHaveLength(4)
  })

  for (const faultPoint of [
    'after-journal-prepare',
    'after-file-append',
    'after-db-delete',
    'after-journal-finalize',
  ] as const) {
    test(`RFC-338 archive retry is exact after ${faultPoint}`, async () => {
      const { taskId, nodeRunId, eventIds } = await seedTaskWithNodeRun(h, { events: 10 })
      const config = { eventsArchiveThresholds: { perNodeRunRows: 4, globalRows: 1_000 } }
      let injected = false
      await expect(
        archiveEvents(h.db, config, h.logsDir, {
          onFault: (point) => {
            if (!injected && point === faultPoint) {
              injected = true
              throw new Error(`injected-${point}`)
            }
          },
        }),
      ).rejects.toThrow(`injected-${faultPoint}`)
      expect(injected).toBe(true)

      await archiveEvents(h.db, config, h.logsDir)
      const { nodeRunEvents } = tablesOf(h.db)
      const remaining = await h.db
        .select()
        .from(nodeRunEvents)
        .where(eq(nodeRunEvents.nodeRunId, nodeRunId))
      expect(remaining).toHaveLength(4)
      const archived = await readArchivedEvents(h.logsDir, taskId, nodeRunId, 0, 100)
      expect(archived.map((row) => row.id)).toEqual(eventIds.slice(0, 6))
      expect(new Set(archived.map((row) => row.id)).size).toBe(6)
      expect(existsSync(join(h.logsDir, taskId, `${nodeRunId}.jsonl.append-journal.json`))).toBe(
        false,
      )
    })
  }

  test('RFC-338 truncates a partial uncommitted append only while every DB row survives', async () => {
    const { taskId, nodeRunId, eventIds } = await seedTaskWithNodeRun(h, { events: 10 })
    const config = { eventsArchiveThresholds: { perNodeRunRows: 4, globalRows: 1_000 } }
    await expect(
      archiveEvents(h.db, config, h.logsDir, {
        onFault: (point) => {
          if (point === 'after-journal-prepare') throw new Error('injected-before-append')
        },
      }),
    ).rejects.toThrow('injected-before-append')

    const file = join(h.logsDir, taskId, `${nodeRunId}.jsonl`)
    writeFileSync(file, '{"partial":', 'utf-8')
    await archiveEvents(h.db, config, h.logsDir)
    const archived = await readArchivedEvents(h.logsDir, taskId, nodeRunId, 0, 100)
    expect(archived.map((row) => row.id)).toEqual(eventIds.slice(0, 6))
  })

  test('RFC-338 never deletes DB rows when the archive destination is unwritable', async () => {
    const { nodeRunId } = await seedTaskWithNodeRun(h, { events: 10 })
    writeFileSync(h.logsDir, 'not-a-directory', 'utf-8')
    await expect(
      archiveEvents(
        h.db,
        { eventsArchiveThresholds: { perNodeRunRows: 4, globalRows: 1_000 } },
        h.logsDir,
      ),
    ).rejects.toThrow()
    const { nodeRunEvents } = tablesOf(h.db)
    expect(
      await h.db.select().from(nodeRunEvents).where(eq(nodeRunEvents.nodeRunId, nodeRunId)),
    ).toHaveLength(10)
  })

  test('archives globally when total exceeds globalRows even if per-group is fine', async () => {
    // Two node_runs, each with 5 events; perNodeRunRows=10 (untouched), globalRows=6.
    const a = await seedTaskWithNodeRun(h, { events: 5 })
    const b = await seedTaskWithNodeRun(h, { events: 5 })
    const r = await archiveEvents(
      h.db,
      { eventsArchiveThresholds: { perNodeRunRows: 10, globalRows: 6 } },
      h.logsDir,
      { knownGlobalRows: 10 },
    )
    expect(r.perGroupArchived).toBe(0)
    expect(r.globalArchived).toBe(4)
    expect(r.remainingRows).toBe(6)
    const { nodeRunEvents } = tablesOf(h.db)
    const remainingA = await h.db
      .select()
      .from(nodeRunEvents)
      .where(eq(nodeRunEvents.nodeRunId, a.nodeRunId))
    const remainingB = await h.db
      .select()
      .from(nodeRunEvents)
      .where(eq(nodeRunEvents.nodeRunId, b.nodeRunId))
    expect(remainingA.length + remainingB.length).toBeLessThanOrEqual(6)
    // Oldest node_run (a) is the one that gets shaved.
    expect(remainingA.length).toBeLessThan(5)
  })

  test('getNodeRunEvents falls back to JSONL for archived ids', async () => {
    const { taskId, nodeRunId, eventIds } = await seedTaskWithNodeRun(h, { events: 8 })
    await archiveEvents(
      h.db,
      { eventsArchiveThresholds: { perNodeRunRows: 3, globalRows: 1000 } },
      h.logsDir,
    )
    // since=0 should return all 8 events: 5 from archive + 3 from DB, in id order.
    const r = await nodeRunEventsProjection(
      { reads: taskRouteReadsFor(h.db, { logsDir: h.logsDir }) },
      taskId,
      nodeRunId,
      {},
    )
    expect(r.events.length).toBe(8)
    expect(r.events.map((e) => e.id)).toEqual(eventIds)
    expect(r.cursor).toBe(eventIds[eventIds.length - 1]!)
  })

  test('getNodeRunEvents since cursor skips archived rows already seen', async () => {
    const { taskId, nodeRunId, eventIds } = await seedTaskWithNodeRun(h, { events: 8 })
    await archiveEvents(
      h.db,
      { eventsArchiveThresholds: { perNodeRunRows: 3, globalRows: 1000 } },
      h.logsDir,
    )
    // since=fourth-event-id -> should return events 5..8 (4 rows).
    const since = eventIds[3]!
    const r = await nodeRunEventsProjection(
      { reads: taskRouteReadsFor(h.db, { logsDir: h.logsDir }) },
      taskId,
      nodeRunId,
      {
        since,
      },
    )
    expect(r.events.length).toBe(4)
    expect(r.events.map((e) => e.id)).toEqual(eventIds.slice(4))
  })

  test('getNodeRunStdout includes archived + live rows in order', async () => {
    const { taskId, nodeRunId } = await seedTaskWithNodeRun(h, { events: 6 })
    await archiveEvents(
      h.db,
      { eventsArchiveThresholds: { perNodeRunRows: 2, globalRows: 1000 } },
      h.logsDir,
    )
    const text = await nodeRunStdoutProjection(
      { reads: taskRouteReadsFor(h.db, { logsDir: h.logsDir }) },
      taskId,
      nodeRunId,
    )
    const lines = text.split('\n')
    expect(lines.length).toBe(6)
    expect(lines[0]!).toContain('"chunk":0')
    expect(lines[5]!).toContain('"chunk":5')
  })

  test('readArchivedEvents returns [] when file does not exist', async () => {
    const rows = await readArchivedEvents(h.logsDir, 'no-such-task', 'no-such-run', 0, 100)
    expect(rows).toEqual([])
  })
})
