// RFC-294 AC-17 — one life of the committed-event worker over a database that several processes open.
//
// Why this file exists: what a restart may and may not do to a delivery needs a first process that leaves the delivery
// in some state and is gone, and a second one that knows nothing but the database. Both run the production worker
// definition, dispatcher, persistence and task-lifecycle consumers; the terminal gate close is bound to the production
// sweep, as `bootstrap/daemonSession.ts` binds it. Run as a program, this file is the first life: it works until it is
// killed.
import type { Database } from 'bun:sqlite'
import { fileURLToPath } from 'node:url'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { openDb } from './sqliteDatabase'
import { createHumanGateTerminalSweepCommand } from '@/modules/collaboration/composition'
import {
  createTaskLifecycleDurableConsumerDefinitions,
  taskLifecycleCommittedEventCodec,
} from '@/modules/task-execution/composition/committedEvents'
import { createCommittedEventDeliveryPersistence } from '@/platform/events/committed/deliveryPersistence'
import { createCommittedEventDispatcher } from '@/platform/events/committed/dispatcherWorker'
import {
  createCommittedEventDispatcherWorkerDefinition,
  startManagedWorkerDefinition,
} from '@/platform/events/committed/workerDefinitions'
import type { JobOutcomeReporter } from '@/platform/background/jobOutcomes'
import { configureLogger } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { ProviderApplicationBinding } from './eachProvider'
import { uncheckedRounds } from './jobOutcomes'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'

export type SharedDatabase = Readonly<
  | { provider: 'sqlite'; path: string }
  | { provider: 'postgresql'; url: string; generationId: string }
>

const URL_ENV = 'AW_TEST_POSTGRESQL_URL'

/** Opens the shared database as a process of its own would. */
export function openSharedDatabase(shared: SharedDatabase): {
  readonly binding: ProviderApplicationBinding
  execute(statement: string): Promise<void>
  close(): Promise<void>
} {
  if (shared.provider === 'sqlite') {
    const db = openDb({ path: shared.path, skipMigrations: true })
    const native: Database = db.$client
    return {
      binding: { provider: 'sqlite', db },
      execute: async (statement) => void native.exec(statement),
      close: async () => native.close(),
    }
  }
  const databaseConfig = {
    provider: 'postgresql' as const,
    urlEnv: URL_ENV,
    poolMax: 8,
    connectTimeoutMs: 10_000,
    statementTimeoutMs: 30_000,
    idleTimeoutMs: 30_000,
  }
  const runtime = createPostgresqlDatabaseRuntime({
    config: databaseConfig,
    generationId: shared.generationId,
    env: { [URL_ENV]: shared.url },
  })
  return {
    binding: {
      provider: 'postgresql',
      db: createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
      runtime,
      databaseConfig,
    },
    execute: async (statement) => void (await runtime.providerPool().unsafe(statement)),
    close: async () => await runtime.close(),
  }
}

export type FirstLife = Readonly<{
  maxAttempts: number
  /** Stop for good once the gates are closed, before the dispatcher can acknowledge the delivery. */
  hangsBeforeAccept?: boolean
}>

/** Starts the worker. `closed` lists what the gates it closed were closed for, in order; `cycles` counts the rounds begun. */
export function startWorkerLife(
  db: PersistenceDb,
  input: FirstLife & {
    readonly generation: string
    readonly now?: () => number
    readonly rounds?: JobOutcomeReporter
  },
) {
  const persistence = createCommittedEventDeliveryPersistence(db)
  const sweep = createHumanGateTerminalSweepCommand(db, taskExecutionParticipants)
  const closed: string[] = []
  const dispatcher = createCommittedEventDispatcher({
    persistence,
    workerId: `committed-events-${input.generation}`,
    codecs: taskLifecycleCommittedEventCodec,
    consumers: createTaskLifecycleDurableConsumerDefinitions({
      isProductionTask: async () => true,
      markStatistics: async () => undefined,
      events: {
        observe: async ({ dedupeKey }: { readonly dedupeKey: string }) => ({
          eventId: dedupeKey,
          duplicate: false,
          deliveryCount: 0,
          deliveryIds: [],
        }),
      },
      terminalGates: {
        async run({ taskId, cause }) {
          await sweep.run({ taskId, cause })
          closed.push(cause)
          if (input.hangsBeforeAccept === true) await new Promise<never>(() => {})
        },
      },
      async notifyChildBudget() {},
      async notifyExecutionWatch() {},
      workspaces: { isTaskActive: () => false, finalizeClaimedWorkspace: async () => undefined },
      async enqueueTaskRunDistill() {},
    }),
    maxAttempts: () => input.maxAttempts,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  let cycles = 0
  const worker = createCommittedEventDispatcherWorkerDefinition({
    dispatcher: {
      ...dispatcher,
      async drain(limit) {
        cycles += 1
        return await dispatcher.drain(limit)
      },
    },
    rounds: input.rounds ?? uncheckedRounds(),
    reconcileMs: 20,
  })
  const running = startManagedWorkerDefinition(worker.definition, input.generation)
  return {
    closed: closed as readonly string[],
    cycles: () => cycles,
    stop: async () => await running.stop(),
  }
}

/** The first life, in a process of its own: it works until it is killed. Its log goes to `logFile`, as JSON lines. */
export function spawnWorkerLife(shared: SharedDatabase, life: FirstLife, logFile: string) {
  return Bun.spawn([process.execPath, fileURLToPath(import.meta.url)], {
    env: {
      ...(process.env as Record<string, string>),
      AW_WORKER_LIFE: JSON.stringify({ shared, life, logFile }),
    },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'inherit',
  })
}

if (import.meta.main) {
  const { shared, life, logFile } = JSON.parse(process.env['AW_WORKER_LIFE']!) as {
    shared: SharedDatabase
    life: FirstLife
    logFile: string
  }
  configureLogger({ jsonMode: true, logFile })
  startWorkerLife(openSharedDatabase(shared).binding.db, { ...life, generation: 'first' })
  await new Promise(() => {})
}
