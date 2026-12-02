// RFC-633 §8.1 / D6 — the statistics read ports, built in this one place. On SQLite each read Worker
// builds them over its own read-only connection (`statisticsReadWorker.ts`); on PostgreSQL they are
// built in process over the pool (`readers.ts`). Each port is an object of async methods whose
// arguments and results are structured-cloneable data (numbers, strings, arrays, plain objects,
// Maps, Sets), so the same ports are served from a Worker by port and method name (`protocol.ts`,
// `workerPorts.ts`): a port added here is served there without another list to keep.
//
// The ports read only the projection's own tables and answer with keys and numbers; the names,
// type references and deleted flags of other modules are added on the main thread through the fact
// ports (design §8.1).

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { EmployeeQueries } from '../../../application/statistics/employeeQueriesPort'
import type { ProjectedListQueries } from '../../../application/statistics/lists/ports'
import type { ProjectionQueries } from '../../../application/statistics/projectionQueries'
import type { StatisticJobQueries } from '../../../application/statistics/statisticJobs'
import type { WorkgroupQueries } from '../../../application/statistics/workgroupQueriesPort'
import { createProjectionStore } from '../../projection/projectionStore'
import { createEmployeeQueries } from '../employeeQueries'
import { createStatisticJobQueries } from '../jobQueries'
import { createProjectedListQueries } from '../lists/listQueries'
import { createProjectionQueries } from '../statisticsQueries'
import { createWorkgroupQueries } from '../workgroupQueries'

export interface StatisticsReadPorts {
  /** What a summary reads of the projection (design §8.2–§8.4). */
  readonly statistics: ProjectionQueries
  /** What the statistic jobs read: whether a result still holds, and how many units a scope has. */
  readonly jobs: StatisticJobQueries
  /** The lists of the page (design §8.5–§8.8), one port per list. */
  readonly listUnits: ProjectedListQueries['units']
  readonly listCalls: ProjectedListQueries['calls']
  readonly listLive: ProjectedListQueries['live']
  readonly listScopes: ProjectedListQueries['scopes']
  readonly listActual: ProjectedListQueries['actual']
  readonly listDefinitions: {
    readonly definitions: ProjectedListQueries['definitions']
    readonly workgroupRosters: NonNullable<ProjectedListQueries['workgroupRosters']>
    readonly employeeTypes: NonNullable<ProjectedListQueries['employeeTypes']>
  }
  /** A workgroup's and a digital employee's own numbers (`KindStatistics`). */
  readonly workgroup: WorkgroupQueries
  readonly employee: EmployeeQueries
}

/** Builds the ports over `db`; building opens nothing and runs no statement. */
export function buildStatisticsReadPorts(db: PersistenceDb): StatisticsReadPorts {
  const lists = createProjectedListQueries(db)
  return {
    // The read port uses only the store's catalogue reads (`definitions`).
    statistics: createProjectionQueries(db, createProjectionStore(db)),
    jobs: createStatisticJobQueries(db),
    listUnits: lists.units,
    listCalls: lists.calls,
    listLive: lists.live,
    listScopes: lists.scopes,
    listActual: lists.actual,
    listDefinitions: {
      definitions: (keys) => lists.definitions(keys),
      workgroupRosters: (unitIds, variant) => lists.workgroupRosters!(unitIds, variant),
      employeeTypes: (unitIds) => lists.employeeTypes!(unitIds),
    },
    workgroup: createWorkgroupQueries(db),
    employee: createEmployeeQueries(db),
  }
}

/** The list ports as the list use cases take them (`createProjectedLists`). */
export function listQueriesOf(ports: StatisticsReadPorts): ProjectedListQueries {
  return {
    units: ports.listUnits,
    calls: ports.listCalls,
    live: ports.listLive,
    scopes: ports.listScopes,
    actual: ports.listActual,
    definitions: (keys) => ports.listDefinitions.definitions(keys),
    workgroupRosters: (unitIds, variant) =>
      ports.listDefinitions.workgroupRosters(unitIds, variant),
    employeeTypes: (unitIds) => ports.listDefinitions.employeeTypes(unitIds),
  }
}
