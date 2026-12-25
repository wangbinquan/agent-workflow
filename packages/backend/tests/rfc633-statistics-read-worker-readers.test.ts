// RFC-633 §8.1 / D6 (design/RFC-633-observability-complete-live-statistics/design.md) — where the
// statistics are read, on both engines. This file locks `createStatisticsReaders`:
//   - the engine's capability decides, never a provider name: on an engine whose transactions are
//     exclusive (SQLite's one synchronous connection) the page's and the statistic jobs' reads each
//     go to a read Worker of their own, opened over the file the caller names; on a pooled engine
//     (PostgreSQL) they run in process and the file is ignored;
//   - without a file (none named, or a database that is only in memory) both engines read in process,
//     and the page's and the jobs' ports read the same projection;
//   - pause makes both readers answer observation-statistics-unavailable (503) at once, resume
//     serves again, close ends them for good and asks every read Worker to close.
import { expect, test } from 'bun:test'
import type { StatisticsScope } from '@/modules/run-observability/application/statistics/ports'
import { STATISTICS_READ_PROTOCOL_VERSION } from '@/modules/run-observability/infrastructure/statistics/readWorker/protocol'
import {
  createStatisticsReaders,
  type StatisticsReaderName,
} from '@/modules/run-observability/infrastructure/statistics/readWorker/readers'
import type { StatisticsReadWorkerLike } from '@/modules/run-observability/infrastructure/statistics/readWorker/statisticsReadSupervisor'
import { OBSERVATION_STATISTICS_UNAVAILABLE_CODE } from '@/modules/run-observability/infrastructure/statistics/readWorker/unavailable'
import { DomainError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'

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
const SQLITE_FILE = {
  workerEntry: './unused.ts',
  database: {
    path: '/nonexistent/rfc633-readers.sqlite',
    busyTimeoutMs: 5_000,
    pageCacheMib: 8,
    mmapMib: 0,
  },
}

async function seedUnit(
  db: PersistenceDb,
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
async function seedScope(db: PersistenceDb): Promise<void> {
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

/** A read Worker that answers by itself: ready on init, a fixed value per method, closed on close. */
class AnsweringWorker implements StatisticsReadWorkerLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null
  onerror: ((event: ErrorEvent) => unknown) | null = null
  readonly calls: (readonly [string, string, readonly unknown[]])[] = []
  closeAsked = false

  constructor(private readonly answers: Readonly<Record<string, unknown>>) {}

  postMessage(message: unknown): void {
    const request = message as {
      readonly type: string
      readonly id?: number
      readonly port?: string
      readonly method?: string
      readonly args?: readonly unknown[]
    }
    const send = (event: Record<string, unknown>) =>
      queueMicrotask(() =>
        this.onmessage?.({
          data: { version: STATISTICS_READ_PROTOCOL_VERSION, ...event },
        } as MessageEvent<unknown>),
      )
    if (request.type === 'init') send({ type: 'ready' })
    if (request.type === 'call') {
      this.calls.push([request.port!, request.method!, request.args!])
      send({
        type: 'result',
        id: request.id,
        value: this.answers[`${request.port}.${request.method}`],
      })
    }
    if (request.type === 'close') {
      this.closeAsked = true
      send({ type: 'closed' })
    }
  }
  terminate(): void {}
}

async function failureOf(read: Promise<unknown>): Promise<unknown> {
  return await read.then(
    () => null,
    (error: unknown) => error,
  )
}

function expectUnavailable(error: unknown): void {
  expect(error).toBeInstanceOf(DomainError)
  expect(error).toMatchObject({
    code: OBSERVATION_STATISTICS_UNAVAILABLE_CODE,
    category: 'unavailable',
  })
}

describeEachProvider('RFC-633 statistics readers', (harness) => {
  test('without a file both readers read the projection in process; pause, resume and close follow the session', async () => {
    const db = harness.db
    await seedScope(db)
    const readers = createStatisticsReaders({ db, sqliteFile: null })
    expect(readers.state()).toEqual({ page: 'ready', jobs: 'ready' })
    expect(await readers.page.statistics.note(SCOPE)).toEqual(NOTE)
    expect(await readers.jobs.statistics.note(SCOPE)).toEqual(NOTE)
    expect(await readers.page.jobs.count(SCOPE)).toBe(2)
    expect(await readers.jobs.jobs.count(SCOPE)).toBe(2)

    await readers.pause()
    expect(readers.state()).toEqual({ page: 'paused', jobs: 'paused' })
    const paused = await Promise.all([
      failureOf(readers.page.statistics.note(SCOPE)),
      failureOf(readers.jobs.jobs.count(SCOPE)),
    ])
    for (const error of paused) expectUnavailable(error)
    readers.resume()
    expect(readers.state()).toEqual({ page: 'ready', jobs: 'ready' })
    expect(await readers.page.jobs.count(SCOPE)).toBe(2)

    await readers.close()
    expect(readers.state()).toEqual({ page: 'closed', jobs: 'closed' })
    expectUnavailable(await failureOf(readers.jobs.statistics.note(SCOPE)))
  })

  test('the engine’s capability decides: read Workers over the named file when transactions are exclusive, in process on a pool', async () => {
    const db = harness.db
    await seedScope(db)
    const fromWorker = {
      units: 40,
      unitsWithoutUsage: 0,
      unitsWithoutRuntime: 0,
      runsWithoutCause: 0,
    }
    const spawned: StatisticsReaderName[] = []
    const workers: AnsweringWorker[] = []
    const readers = createStatisticsReaders({
      db,
      sqliteFile: SQLITE_FILE,
      workerFactory: (reader) => {
        spawned.push(reader)
        const worker = new AnsweringWorker({ 'statistics.note': fromWorker, 'jobs.count': 41 })
        workers.push(worker)
        return worker
      },
    })
    const inWorkers = harness.capabilities.isolation === 'exclusive'
    try {
      const note = await readers.page.statistics.note(SCOPE)
      const count = await readers.jobs.jobs.count(SCOPE)
      if (inWorkers) {
        expect(spawned).toEqual(['page', 'jobs'])
        expect(note).toEqual(fromWorker)
        expect(count).toBe(41)
        expect(workers[0]!.calls).toEqual([['statistics', 'note', [SCOPE]]])
        expect(workers[1]!.calls).toEqual([['jobs', 'count', [SCOPE]]])
        expect(readers.state()).toEqual({ page: 'ready', jobs: 'ready' })
      } else {
        expect(spawned).toEqual([])
        expect(note).toEqual(NOTE)
        expect(count).toBe(2)
      }
    } finally {
      await readers.close()
    }
    expect(readers.state()).toEqual({ page: 'closed', jobs: 'closed' })
    expect(workers.map((worker) => worker.closeAsked)).toEqual(workers.map(() => true))
  })

  // RFC-739: the daemon names its database whatever it is; a second connection to `:memory:` would open an empty one.
  test('a database that is only in memory is read in process: no read Worker is started for it', async () => {
    const db = harness.db
    await seedScope(db)
    const spawned: StatisticsReaderName[] = []
    const readers = createStatisticsReaders({
      db,
      sqliteFile: { ...SQLITE_FILE, database: { ...SQLITE_FILE.database, path: ':memory:' } },
      workerFactory: (reader) => {
        spawned.push(reader)
        return new AnsweringWorker({})
      },
    })
    try {
      expect(await readers.page.statistics.note(SCOPE)).toEqual(NOTE)
      expect(await readers.jobs.jobs.count(SCOPE)).toBe(2)
      expect(spawned).toEqual([])
    } finally {
      await readers.close()
    }
  })

  test('startPaused defers spawning Workers until resume (passive daemon composition)', async () => {
    const db = harness.db
    await seedScope(db)
    const spawned: StatisticsReaderName[] = []
    const readers = createStatisticsReaders({
      db,
      sqliteFile: SQLITE_FILE,
      startPaused: true,
      workerFactory: (reader) => {
        spawned.push(reader)
        return new AnsweringWorker({ 'jobs.count': 7 })
      },
    })
    try {
      expect(readers.state()).toEqual({ page: 'paused', jobs: 'paused' })
      expect(spawned).toEqual([])
      expectUnavailable(await failureOf(readers.page.jobs.count(SCOPE)))
      readers.resume()
      if (harness.capabilities.isolation === 'exclusive') {
        expect(spawned).toEqual(['page', 'jobs'])
        expect(await readers.page.jobs.count(SCOPE)).toBe(7)
      } else {
        expect(spawned).toEqual([])
        expect(await readers.page.jobs.count(SCOPE)).toBe(2)
      }
    } finally {
      await readers.close()
    }
    expect(readers.state()).toEqual({ page: 'closed', jobs: 'closed' })
  })
})
