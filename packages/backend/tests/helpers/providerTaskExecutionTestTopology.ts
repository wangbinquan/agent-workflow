import { join } from 'node:path'
import { ulid } from 'ulid'
import type { ContentStore } from '@/platform/content/contentStore'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { RunTaskOptions } from '../../src/modules/task-execution/composition/taskEngineRuntimeOptions'
import type { ProviderDatabaseHarness } from './eachProvider'
import { createEachProviderTaskExecution } from './eachProviderTaskExecution'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { eventually } from './eventually'
import { driveTaskWithLease } from './leasedTaskDrive'
import { fixtureContentStore } from './model/content'
import { createProviderHttpApplication } from './providerHttpApplication'
import { stopDrives, taskActions } from './restartScene'
import { runTaskWithRealTestTopology } from './taskExecutionTestTopology'

/** Runtime participants are supplied by the selected fixture composition. */
export type ProviderTaskExecutionTestRunOptions = Omit<
  RunTaskOptions,
  | 'memoryInjectionQueries'
  | 'persistence'
  | 'runtimeSessionLeases'
  | 'runtimeRegistry'
  | 'taskDagCollaboration'
  | 'collaborationRuntime'
  | 'workgroupTurns'
  | 'childLaunch'
  | 'dynamicWorkflow'
  | 'processConcurrencyScope'
  | 'identityAccess'
  | 'codeHostConnections'
  | 'codeHostRequests'
  | 'repositoryPublicationTransport'
  | 'executionContext'
  | 'signal'
> & { readonly db: PersistenceDb }

export interface ProviderTaskExecutionTestTopology {
  /** Where its drives put the documents that a review shows. */
  readonly content: ContentStore
  runTask(options: ProviderTaskExecutionTestRunOptions): Promise<void>
  /**
   * A person brings the task up to date with its workflow, which has this version now, by the command of the service. The
   * service goes on with the task itself; comes back once the task has stopped. Only for a task that is driven with a lease.
   */
  syncTask(options: ProviderTaskExecutionTestRunOptions, expectedVersion: number): Promise<void>
  dispose(): Promise<void>
}

/**
 * Native fixtures retain their direct runtime. PostgreSQL borrows the complete
 * unstarted application runtime, including its actual child/lifecycle ports.
 * PG drives submit a real intent and await claim/attach/drive/release. A later
 * drive of the same task uses a fresh resume intent and the next owner epoch.
 * With `leased`, SQLite drives the same way, over an execution composition of
 * its own: somebody may act on the task while it is driven, as on the daemon.
 * Callers await disposal before removing their directory or releasing the DB.
 */
export async function createProviderTaskExecutionTestTopology(
  harness: ProviderDatabaseHarness,
  appHome: string,
  { leased = false }: { readonly leased?: boolean } = {},
): Promise<ProviderTaskExecutionTestTopology> {
  const binding = harness.applicationBinding
  if (binding.provider === 'sqlite') {
    if (leased) return leasedSqliteTopology(harness)
    return Object.freeze({
      content: epoch2RuntimeTestPorts(binding.db).content,
      runTask(options: ProviderTaskExecutionTestRunOptions) {
        if (options.db !== binding.db) throw new Error('task fixture database mismatch')
        return runTaskWithRealTestTopology({ ...options, db: binding.db })
      },
      async syncTask() {
        throw new Error('a sync goes on with the task itself, with a lease: say `leased`')
      },
      async dispose() {},
    })
  }

  const application = await createProviderHttpApplication(harness, {
    appHome,
    configPath: join(appHome, 'config.json'),
    token: 'task-execution-test-token',
    dbVersion: 0,
    opencodeVersion: null,
  })
  try {
    const selected = application.taskExecution
    if (selected.provider !== 'postgresql') throw new Error('task fixture provider mismatch')
    return Object.freeze({
      content: fixtureContentStore(binding.db, appHome),
      async runTask(options: ProviderTaskExecutionTestRunOptions) {
        const { db, taskId, ...runConfig } = options
        if (db !== binding.db) throw new Error('task fixture database mismatch')
        await driveTaskWithLease(selected.selected, binding.db, taskId, runConfig)
      },
      async syncTask(options: ProviderTaskExecutionTestRunOptions, expectedVersion: number) {
        const { db, taskId, ...runConfig } = options
        // The application's own drives start the runtime that its configuration names, and not the one of the case.
        const service = await serviceFor(harness, db, runConfig)
        try {
          await service.sync(taskId, expectedVersion)
        } finally {
          await service.stop()
        }
      },
      dispose: application.dispose,
    })
  } catch (error) {
    try {
      await application.dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'task fixture composition and cleanup failed')
    }
    throw error
  }
}

/** An execution composition of its own, and a person who may do everything in it. */
async function serviceFor(
  harness: ProviderDatabaseHarness,
  db: PersistenceDb,
  runConfig: Omit<ProviderTaskExecutionTestRunOptions, 'db' | 'taskId'>,
) {
  const userId = ulid()
  await insertOne(db, tablesOf(db).users, {
    id: userId,
    username: userId,
    displayName: userId,
    role: 'admin',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
  const execution = await createEachProviderTaskExecution(harness, runConfig, userId, {
    ownExecutionModule: true,
  })
  return {
    drive: (taskId: string) => driveTaskWithLease(execution.provider, db, taskId, runConfig),
    async sync(taskId: string, expectedVersion: number): Promise<void> {
      await taskActions(execution, taskId, userId).sync(expectedVersion)
      const { activity } = execution.provider.participants
      await eventually(
        async () => activity.isActive(taskId),
        (atWork) => !atWork,
        { what: 'the task stops after the sync', timeoutMs: 120_000 },
      )
      await activity.awaitReleasedSettled(taskId)
    },
    async stop(): Promise<void> {
      await stopDrives(execution)
      await execution.shutdown()
    },
  }
}

/** Composed at the first drive, which brings the configuration. */
function leasedSqliteTopology(harness: ProviderDatabaseHarness): ProviderTaskExecutionTestTopology {
  let service: Awaited<ReturnType<typeof serviceFor>> | undefined
  return Object.freeze({
    content: epoch2RuntimeTestPorts(harness.applicationBinding.db).content,
    async runTask({ db, taskId, ...runConfig }: ProviderTaskExecutionTestRunOptions) {
      service ??= await serviceFor(harness, db, runConfig)
      await service.drive(taskId)
    },
    async syncTask(options: ProviderTaskExecutionTestRunOptions, expectedVersion: number) {
      const { db, taskId, ...runConfig } = options
      service ??= await serviceFor(harness, db, runConfig)
      await service.sync(taskId, expectedVersion)
    },
    async dispose() {
      await service?.stop()
    },
  })
}
