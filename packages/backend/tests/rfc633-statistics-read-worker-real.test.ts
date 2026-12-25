// RFC-633 D6 (design/RFC-633-observability-complete-live-statistics/design.md) — real statistics read
// Workers over a temporary SQLite database file that a daemon connection keeps writing. This file
// locks:
//   - the Worker entry (bootstrap's root, `STATISTICS_READ_WORKER_ENTRY`) loads from source, opens
//     the file read-only on its own connection and serves the ports `buildStatisticsReadPorts`
//     builds: the data note, the unit count and the counts by origin (a Map) read through it equal
//     what the rows say;
//   - a call made while the Worker opens its connection waits for it; a row committed later is seen
//     by the next read;
//   - an unknown method is an error of that call, not "统计暂不可用", and the Worker serves on;
//   - on a file database both readers of `createStatisticsReaders` are Workers that read the same
//     projection, pause (calls answer 503) and resume with a fresh Worker, and close so the file can
//     be removed;
//   - a paused or closed Worker's thread ends. It did not until 2026-12-25: every pause left a thread and some 50 MB in
//     the daemon, and here it kept the event loop of the test process busy, so that every pending `expect(…).rejects` of
//     the files after this one waited a second (CI run 51821479557: three cases over 15 s).
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eventually } from './helpers/eventually'
import { openDb } from './helpers/sqliteDatabase'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { STATISTICS_READ_WORKER_ENTRY } from '@/bootstrap/statisticsReadWorkerPath'
import type { StatisticsScope } from '@/modules/run-observability/application/statistics/ports'
import {
  STATISTICS_READ_ERRORS,
  statisticsReadPortShape,
  type StatisticsReadWorkerDatabase,
} from '@/modules/run-observability/infrastructure/statistics/readWorker/protocol'
import { buildStatisticsReadPorts } from '@/modules/run-observability/infrastructure/statistics/readWorker/readPorts'
import { createStatisticsReaders } from '@/modules/run-observability/infrastructure/statistics/readWorker/readers'
import {
  startStatisticsReadSupervisor,
  type StatisticsReadWorkerLike,
} from '@/modules/run-observability/infrastructure/statistics/readWorker/statisticsReadSupervisor'
import { OBSERVATION_STATISTICS_UNAVAILABLE_CODE } from '@/modules/run-observability/infrastructure/statistics/readWorker/unavailable'
import { createWorkerStatisticsReadPorts } from '@/modules/run-observability/infrastructure/statistics/readWorker/workerPorts'
import { DomainError } from '@/platform/errors/domainErrors'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Monday 2026-11-02 00:00 UTC. */
const T0 = Date.UTC(2026, 10, 2)
const SCOPE: StatisticsScope = {
  from: T0,
  to: T0 + DAY,
  types: ['workflow'],
  capability: null,
  unitId: null,
  attribute: null,
  revision: null,
  viewer: { userId: 'u-admin', canReadAll: true },
}
const NOTE = { units: 2, unitsWithoutUsage: 1, unitsWithoutRuntime: 1, runsWithoutCause: 3 }

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A daemon-style connection to a fresh database file, and what a read Worker is told of it. */
function fileDatabase(): {
  readonly db: DbClient
  readonly database: StatisticsReadWorkerDatabase
  close(): void
} {
  const root = mkdtempSync(join(tmpdir(), 'rfc633-read-worker-'))
  roots.push(root)
  const path = join(root, 'db.sqlite')
  const db = openDb({ path, skipIntegrityCheck: true, slowQueryMs: 0 })
  return {
    db,
    database: { path, busyTimeoutMs: 5_000, pageCacheMib: 8, mmapMib: 0 },
    close: () => db.$client.close(),
  }
}

async function seedUnit(
  db: DbClient,
  unitId: string,
  values: {
    readonly startedAt: number
    readonly hasUsageRecord: boolean
    readonly autoRecordMs: number | null
    readonly runsWithoutCause: number
  },
): Promise<void> {
  await insertOne(db, tablesOf(db).observationUnits, {
    unitId,
    rowState: 'projected',
    unitKind: 'task',
    type: 'workflow',
    subjectId: 'wf-1',
    subjectRevision: 1,
    capability: 'wf-1',
    name: `unit ${unitId}`,
    nameFolded: `unit ${unitId}`,
    origin: 'manual',
    ownerUserId: 'alice',
    status: 'succeeded',
    outcome: 'done',
    terminalAt: values.startedAt + HOUR,
    startedAt: values.startedAt,
    endedAt: values.startedAt + HOUR,
    hasUsageRecord: values.hasUsageRecord,
    autoRecordMs: values.autoRecordMs,
    runsWithoutCause: values.runsWithoutCause,
    lastProjectedAt: values.startedAt + HOUR,
    updatedAt: values.startedAt + HOUR,
  })
}

/** Two units in the window (one without usage or runtime record) and one before it. */
async function seedScope(db: DbClient): Promise<void> {
  await seedUnit(db, 'u1', {
    startedAt: T0 + HOUR,
    hasUsageRecord: false,
    autoRecordMs: null,
    runsWithoutCause: 2,
  })
  await seedUnit(db, 'u2', {
    startedAt: T0 + 2 * HOUR,
    hasUsageRecord: true,
    autoRecordMs: HOUR / 2,
    runsWithoutCause: 1,
  })
  await seedUnit(db, 'u0', {
    startedAt: T0 - HOUR,
    hasUsageRecord: true,
    autoRecordMs: HOUR,
    runsWithoutCause: 5,
  })
}

async function failureOf(read: Promise<unknown>): Promise<unknown> {
  return await read.then(
    () => null,
    (error: unknown) => error,
  )
}

describe('RFC-633 real statistics read Workers', () => {
  test('a Worker serves the ports over its own read-only connection, sees later commits and errors without dying', async () => {
    const file = fileDatabase()
    try {
      await seedScope(file.db)
      const reports: unknown[] = []
      const supervisor = startStatisticsReadSupervisor({
        name: 'page',
        workerEntry: STATISTICS_READ_WORKER_ENTRY,
        database: file.database,
        report: (error) => reports.push(error),
      })
      try {
        const ports = createWorkerStatisticsReadPorts(
          supervisor,
          statisticsReadPortShape(buildStatisticsReadPorts(file.db)),
        )
        // Made while the Worker opens its connection: it waits for it.
        expect(supervisor.state()).toBe('starting')
        expect(await ports.statistics.note(SCOPE)).toEqual(NOTE)
        expect(supervisor.state()).toBe('ready')
        expect(await ports.jobs.count(SCOPE)).toBe(2)
        expect(await ports.statistics.attributeCounts(SCOPE, 'origin')).toEqual(
          new Map([['manual', 2]]),
        )

        const unknown = await failureOf(supervisor.call('statistics', 'missing', []))
        expect(unknown).toMatchObject({ code: STATISTICS_READ_ERRORS.unknownMethod })
        expect(unknown).not.toMatchObject({ code: OBSERVATION_STATISTICS_UNAVAILABLE_CODE })

        // The daemon commits another unit of the window: the next read sees it.
        await seedUnit(file.db, 'u3', {
          startedAt: T0 + 3 * HOUR,
          hasUsageRecord: true,
          autoRecordMs: HOUR,
          runsWithoutCause: 0,
        })
        expect(await ports.jobs.count(SCOPE)).toBe(3)
        expect(supervisor.state()).toBe('ready')
        expect(reports).toEqual([])
      } finally {
        await supervisor.close()
      }
      expect(supervisor.state()).toBe('closed')
    } finally {
      file.close()
    }
  }, 30_000)

  test('the thread of a paused or closed Worker ends', async () => {
    const file = fileDatabase()
    try {
      let started = 0
      let ended = 0
      const supervisor = startStatisticsReadSupervisor({
        name: 'page',
        workerEntry: STATISTICS_READ_WORKER_ENTRY,
        database: file.database,
        workerFactory: () => {
          const worker = new Worker(STATISTICS_READ_WORKER_ENTRY)
          started += 1
          worker.addEventListener('close', () => {
            ended += 1
          })
          return worker as unknown as StatisticsReadWorkerLike
        },
      })
      const ports = createWorkerStatisticsReadPorts(
        supervisor,
        statisticsReadPortShape(buildStatisticsReadPorts(file.db)),
      )
      const threads = () => ({ started, ended })
      const settled = (count: number) =>
        eventually(
          async () => ended,
          (now) => now === count,
          { what: `${count} ended Worker threads` },
        )
      try {
        expect(await ports.jobs.count(SCOPE)).toBe(0)
        expect(threads()).toEqual({ started: 1, ended: 0 })
        await supervisor.pause()
        await settled(1)
        supervisor.resume()
        expect(await ports.jobs.count(SCOPE)).toBe(0)
        expect(threads()).toEqual({ started: 2, ended: 1 })
      } finally {
        await supervisor.close()
      }
      await settled(2)
      expect(threads()).toEqual({ started: 2, ended: 2 })
    } finally {
      file.close()
    }
  }, 30_000)

  test('on a file database both readers are Workers that read the same projection, pause, resume and close', async () => {
    const file = fileDatabase()
    try {
      await seedScope(file.db)
      const readers = createStatisticsReaders({
        db: file.db,
        sqliteFile: { workerEntry: STATISTICS_READ_WORKER_ENTRY, database: file.database },
      })
      try {
        const [pageNote, jobsNote, count] = await Promise.all([
          readers.page.statistics.note(SCOPE),
          readers.jobs.statistics.note(SCOPE),
          readers.jobs.jobs.count(SCOPE),
        ])
        expect(pageNote).toEqual(NOTE)
        expect(jobsNote).toEqual(NOTE)
        expect(count).toBe(2)
        expect(readers.state()).toEqual({ page: 'ready', jobs: 'ready' })

        // Resolves once both Workers have closed their connections.
        await readers.pause()
        expect(readers.state()).toEqual({ page: 'paused', jobs: 'paused' })
        const paused = await failureOf(readers.page.statistics.note(SCOPE))
        expect(paused).toBeInstanceOf(DomainError)
        expect(paused).toMatchObject({
          code: OBSERVATION_STATISTICS_UNAVAILABLE_CODE,
          category: 'unavailable',
        })

        readers.resume()
        expect(await readers.page.jobs.count(SCOPE)).toBe(2)
        expect(await readers.jobs.statistics.note(SCOPE)).toEqual(NOTE)
      } finally {
        await readers.close()
      }
      expect(readers.state()).toEqual({ page: 'closed', jobs: 'closed' })
    } finally {
      file.close()
    }
  }, 30_000)
})
