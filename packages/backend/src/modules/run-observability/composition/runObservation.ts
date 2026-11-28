// RFC-371 v2, RFC-616, RFC-630 — the single assembly of run observation. Roots inject
// the database, the runtime directory, the fact implementations the owning contexts
// offer through `platform/contracts/processFacts` (tasks, workgroups, human gates,
// digital employees, subject events, lifecycle alerts), the account and workflow name
// directories, and the model runner of text-theme analyses.
//
// One read model serves the whole page (RFC-630 §1): the call ledger and the owners'
// facts are read by the observation use cases; the call recorder, the price lines, the
// text-theme analyses and the recorder of human operations are assembled beside them.

import type { Hono } from 'hono'
import type { ProcessInsightSchedule } from '@agent-workflow/shared'
import type {
  ProcessAlertFacts,
  ProcessEmployeeFacts,
  ProcessGateFacts,
  ProcessSubjectEvents,
  ProcessTaskFacts,
  ProcessWorkgroupFacts,
} from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { attachRouteOperationSink } from '@/routes/registry'
import type { CallObservationLifecycle, CallObservations } from '../application/callObservations'
import { createObservationPricing, type ObservationPricing } from '../application/pricing'
import type { RuntimeDirectoryPort } from '../application/ports/runtimeDirectory'
import { createActualSpend } from '../application/process/actualSpend'
import { createInsightAnalyses, type InsightAnalyses } from '../application/process/insightAnalyses'
import type { ObservationQueries } from '../application/process/observationApi'
import { createObservationQueries } from '../application/process/observationQueries'
import {
  createOperationRecorder,
  type OperationRecorder,
} from '../application/process/operationObservations'
import type {
  ProcessIdentityDirectory,
  ProcessWorkflowNames,
} from '../application/process/ports/directories'
import type { InsightRunner } from '../application/process/ports/insightRunner'
import { createProcessTexts } from '../application/process/processTexts'
import type { ProcessSources } from '../application/process/sources'
import { createSubjectActivity } from '../application/process/subjectActivity'
import { createCallRecorder } from '../application/recordCalls'
import { createCallPersistence } from '../infrastructure/callPersistence'
import { createInsightPersistence } from '../infrastructure/insightPersistence'
import { createOperationPersistence } from '../infrastructure/operationPersistence'
import { createPricePersistence } from '../infrastructure/pricePersistence'
import { mountInsightRoutes } from '../inbound/http/insightRoutes'
import { mountObservabilityRoutes } from '../inbound/http/observabilityRoutes'
import { mountPricingRoutes } from '../inbound/http/pricingRoutes'

export interface RunObservation {
  /** The write side: one row per runtime child process. */
  readonly calls: CallObservations & CallObservationLifecycle
  /** RFC-630: the eight read use cases of the observation page. */
  readonly queries: ObservationQueries
  readonly pricing: ObservationPricing
  /** RFC-616: the queue of text-theme analyses, worked by the session's background job. */
  readonly insights: InsightAnalyses
  /** Mounts the eight statistics routes, the three price routes and the two analysis routes. */
  mount(app: Hono): void
}

export interface RunObservationInput {
  readonly db: PersistenceDb
  readonly runtimes: RuntimeDirectoryPort
  readonly tasks: ProcessTaskFacts
  readonly workgroups: ProcessWorkgroupFacts
  readonly gates: ProcessGateFacts
  readonly employees: ProcessEmployeeFacts
  readonly events: ProcessSubjectEvents
  /** RFC-630: lifecycle alerts and recovery events (system operations). */
  readonly alerts: ProcessAlertFacts
  readonly identities: ProcessIdentityDirectory
  readonly workflowNames: ProcessWorkflowNames
  readonly runner: InsightRunner
  readonly schedule: () => Promise<ProcessInsightSchedule>
  /** false while the database must not be written; human operations are then not recorded. */
  readonly writable?: () => boolean
  readonly clock?: () => number
}

/** The write side alone: what runtime callers need to record their calls. */
export function composeRunObservationCalls(
  db: PersistenceDb,
  clock: () => number = Date.now,
): CallObservations & CallObservationLifecycle {
  return createCallRecorder({
    store: createCallPersistence(db),
    prices: createPricePersistence(db),
    clock,
  })
}

/** The write side alone: what the route registry needs to record human operations. */
export function composeOperationRecorder(input: {
  readonly db: PersistenceDb
  readonly writable?: () => boolean
}): OperationRecorder {
  return createOperationRecorder({
    store: createOperationPersistence(input.db),
    writable: input.writable,
  })
}

export function composeRunObservation(input: RunObservationInput): RunObservation {
  const clock = input.clock ?? Date.now
  const callStore = createCallPersistence(input.db)
  const priceStore = createPricePersistence(input.db)
  const calls = createCallRecorder({ store: callStore, prices: priceStore, clock })
  const pricing = createObservationPricing({
    prices: priceStore,
    calls: callStore,
    runtimes: input.runtimes,
    clock,
  })
  const sources: ProcessSources = {
    tasks: input.tasks,
    workgroups: input.workgroups,
    gates: input.gates,
    employees: input.employees,
    events: input.events,
    alerts: input.alerts,
    calls: callStore,
    operations: createOperationPersistence(input.db),
    identities: input.identities,
    workflowNames: input.workflowNames,
  }
  const queries = createObservationQueries({
    sources,
    actual: createActualSpend({ sources, clock }),
    clock,
  })
  const insights = createInsightAnalyses({
    store: createInsightPersistence(input.db),
    runner: input.runner,
    texts: createProcessTexts(sources),
    schedule: input.schedule,
    activity: createSubjectActivity(sources),
    clock,
  })
  // RFC-616 §5.4: routes that declare `observe` hand their successful calls to this recorder.
  const operations = composeOperationRecorder({ db: input.db, writable: input.writable })
  return {
    calls,
    queries,
    pricing,
    insights,
    mount: (app) => {
      attachRouteOperationSink(app, operations)
      mountObservabilityRoutes(app, { queries })
      mountPricingRoutes(app, { pricing })
      mountInsightRoutes(app, { insights })
    },
  }
}
