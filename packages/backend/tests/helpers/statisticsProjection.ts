// RFC-633 §4, §8 (design/RFC-633-observability-complete-live-statistics/design.md) — every
// statistic of the observation page is read from the statistics projection now. A test that
// composes `composeRunObservation` (or the whole app) without its background jobs projects the
// units it reads itself: through the real projector and store over the same facts the
// composition reads (`projectAll`), which also records the history as complete
// (`seedCompleteStatisticsCoverage`) — without both, every read would answer
// `observation-not-covered` or count no unit.
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import type { RunObservationInput } from '@/modules/run-observability/composition/runObservation'
import { createCallPersistence } from '@/modules/run-observability/infrastructure/callPersistence'
import { createOperationPersistence } from '@/modules/run-observability/infrastructure/operationPersistence'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { projectAll } from './statisticsOracle'

/** The fact ports a composition is given (`RunObservationInput`). */
export type ObservationFacts = Pick<
  RunObservationInput,
  | 'tasks'
  | 'workgroups'
  | 'gates'
  | 'employees'
  | 'events'
  | 'alerts'
  | 'identities'
  | 'workflowNames'
>

/** The sources `composeRunObservation` reads: the facts it is given, the database's call ledger and operations. */
export function observationSourcesOf(db: PersistenceDb, facts: ObservationFacts): ProcessSources {
  return {
    tasks: facts.tasks,
    workgroups: facts.workgroups,
    gates: facts.gates,
    employees: facts.employees,
    events: facts.events,
    alerts: facts.alerts,
    identities: facts.identities,
    workflowNames: facts.workflowNames,
    calls: createCallPersistence(db),
    operations: createOperationPersistence(db),
  }
}

/**
 * Project the tasks as the drain loop would (assembled at `clock()`), then record the history as
 * complete. Throws when a unit cannot be projected.
 */
export async function projectObservationTasks(input: {
  readonly db: PersistenceDb
  readonly facts: ObservationFacts
  readonly clock: () => number
  readonly taskIds: readonly string[]
  readonly caseIds?: readonly string[]
}): Promise<void> {
  await projectAll({
    db: input.db,
    sources: observationSourcesOf(input.db, input.facts),
    clock: input.clock,
    taskIds: input.taskIds,
    ...(input.caseIds === undefined ? {} : { caseIds: input.caseIds }),
  })
}

/**
 * Project everything a database holds: every task row, every task a call names (one whose row is
 * gone becomes a tombstone), every digital-employee case — what the history backfill marks.
 */
export async function projectObservationDatabase(input: {
  readonly db: PersistenceDb
  readonly facts: ObservationFacts
  readonly clock: () => number
}): Promise<void> {
  const { db } = input
  const t = tablesOf(db)
  const [tasks, calls, cases] = await Promise.all([
    db.select({ id: t.tasks.id }).from(t.tasks),
    db.selectDistinct({ taskId: t.observationCalls.taskId }).from(t.observationCalls),
    db.select({ id: t.employeeCases.id }).from(t.employeeCases),
  ])
  const taskIds = new Set<string>(tasks.map((row) => row.id))
  for (const row of calls) if (row.taskId !== null) taskIds.add(row.taskId)
  await projectObservationTasks({
    ...input,
    taskIds: [...taskIds].sort(),
    caseIds: cases.map((row) => row.id).sort(),
  })
}
