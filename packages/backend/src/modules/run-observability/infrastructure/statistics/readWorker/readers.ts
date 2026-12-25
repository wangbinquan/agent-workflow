// RFC-633 §8.1 / D6 — where the statistics are read, decided once by the engine's capability
// (`engineOf(db).isolation`, as the projection's drain budgets are), never by the provider's name:
//
// - `exclusive` (SQLite): the daemon serves every request from one synchronous connection, so a
//   statistics read on it would hold the whole event loop. The page's reads and the statistic
//   jobs' reads each go to a read Worker of their own (two supervisors), over a read-only
//   connection to the daemon's database file. A database without a file (an in-memory test
//   database: `sqliteFile: null`) is read in process.
// - `read-committed` (PostgreSQL): the reads run in this process over the pool, the page's at most
//   four at a time and the statistic jobs' at most two (`readLimiter.ts`).
//
// Either way both sets of ports are the ports `buildStatisticsReadPorts` builds. They follow the
// provider session (`PausableDaemonRuntimeService`): `pause()` (a database freeze) makes reads
// answer "统计暂不可用" and resolves once the reads already running have answered and, on SQLite, the
// Workers have closed their connections; `resume()` takes reads again (fresh Workers); `close()`
// ends them for good.

import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { limitStatisticsReadPorts } from '../readLimiter'
import { statisticsReadPortShape } from './protocol'
import { buildStatisticsReadPorts, type StatisticsReadPorts } from './readPorts'
import {
  startStatisticsReadSupervisor,
  type StatisticsReaderState,
  type StatisticsReadWorkerLike,
  type StatisticsReadWorkerSource,
} from './statisticsReadSupervisor'
import { createWorkerStatisticsReadPorts } from './workerPorts'

/** Design §8.1 (PostgreSQL): page reads at most four at once, statistic-job reads another two. */
export const STATISTICS_READ_LIMITS = { page: 4, jobs: 2 } as const

export type StatisticsReaderName = 'page' | 'jobs'

export interface StatisticsReadersInput {
  /** The session's database: its engine decides where the reads run; in process, they run on it. */
  readonly db: PersistenceDb
  /**
   * SQLite: the daemon's database file the two read Workers open read-only, with the read
   * connection's budgets, and the Workers' entry. `null`, or a database that is only in memory, reads
   * in process: there is no file for a second connection to open. PostgreSQL ignores it.
   */
  readonly sqliteFile: StatisticsReadWorkerSource | null
  /** Told when a read Worker failed or ended unexpectedly (it is replaced). */
  readonly report?: (error: unknown) => void
  /** Test seam: the read Workers' constructor. */
  readonly workerFactory?: (reader: StatisticsReaderName) => StatisticsReadWorkerLike
  /** Start paused until `resume()` (passive daemon composition; default false). */
  readonly startPaused?: boolean
}

export interface StatisticsReaders {
  /** The page's reads. */
  readonly page: StatisticsReadPorts
  /** The statistic jobs' reads. */
  readonly jobs: StatisticsReadPorts
  /** Each reader's state, for health. In process a reader is `ready`, `paused` or `closed`. */
  state(): Readonly<Record<StatisticsReaderName, StatisticsReaderState>>
  /** Takes no reads until resumed; resolves once the running reads ended and the Workers closed. */
  pause(): Promise<void>
  resume(): void
  /** `pause()`, for good. */
  close(): Promise<void>
}

type Isolation = ReturnType<typeof engineOf>['isolation']

const READERS_BY_ISOLATION = {
  exclusive: (input: StatisticsReadersInput) =>
    input.sqliteFile === null || input.sqliteFile.database.path === ':memory:'
      ? inProcessReaders(input.db, input.startPaused)
      : workerReaders(input, input.sqliteFile),
  'read-committed': (input: StatisticsReadersInput) =>
    inProcessReaders(input.db, input.startPaused),
} as const satisfies Record<Isolation, (input: StatisticsReadersInput) => StatisticsReaders>

export function createStatisticsReaders(input: StatisticsReadersInput): StatisticsReaders {
  return READERS_BY_ISOLATION[engineOf(input.db).isolation](input)
}

/** What a reader (a supervisor, or a limiter in process) does with the session. */
interface ReaderLifecycle {
  state(): StatisticsReaderState
  pause(): Promise<void>
  resume(): void
  close(): Promise<void>
}

function readersOf(
  ports: Readonly<Record<StatisticsReaderName, StatisticsReadPorts>>,
  readers: Readonly<Record<StatisticsReaderName, ReaderLifecycle>>,
): StatisticsReaders {
  const { page, jobs } = readers
  return Object.freeze({
    page: ports.page,
    jobs: ports.jobs,
    state: () => ({ page: page.state(), jobs: jobs.state() }),
    async pause(): Promise<void> {
      await Promise.all([page.pause(), jobs.pause()])
    },
    resume(): void {
      page.resume()
      jobs.resume()
    },
    async close(): Promise<void> {
      await Promise.all([page.close(), jobs.close()])
    },
  })
}

function inProcessReaders(db: PersistenceDb, startPaused?: boolean): StatisticsReaders {
  const ports = buildStatisticsReadPorts(db)
  const page = limitStatisticsReadPorts(ports, STATISTICS_READ_LIMITS.page, { startPaused })
  const jobs = limitStatisticsReadPorts(ports, STATISTICS_READ_LIMITS.jobs, { startPaused })
  return readersOf({ page: page.ports, jobs: jobs.ports }, { page, jobs })
}

function workerReaders(
  input: StatisticsReadersInput,
  source: StatisticsReadWorkerSource,
): StatisticsReaders {
  // The methods the Workers serve, from the builder they use (building runs nothing).
  const shape = statisticsReadPortShape(buildStatisticsReadPorts(input.db))
  const factory = input.workerFactory
  const start = (name: StatisticsReaderName) =>
    startStatisticsReadSupervisor({
      name,
      workerEntry: source.workerEntry,
      database: source.database,
      report: input.report,
      startPaused: input.startPaused,
      workerFactory: factory === undefined ? undefined : () => factory(name),
    })
  const page = start('page')
  const jobs = start('jobs')
  return readersOf(
    {
      page: createWorkerStatisticsReadPorts(page, shape),
      jobs: createWorkerStatisticsReadPorts(jobs, shape),
    },
    { page, jobs },
  )
}
