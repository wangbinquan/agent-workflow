import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { RunTaskOptions } from '../../src/modules/task-execution/composition/taskEngineRuntimeOptions'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { DefaultTaskDriveCoordinator } from '../../src/modules/task-execution/application/drive/taskDriveCoordinator'
import { skipRepositoryPreparation } from './taskDriveTestApplication'
import { resolveTaskDriveConfig } from '../../src/modules/task-execution/application/drive/taskDriveTypes'
import type { ProviderDatabaseHarness } from './eachProvider'
import { createProviderHttpApplication } from './providerHttpApplication'
import { runTaskWithRealTestTopology } from './taskExecutionTestTopology'
import { submitContinuation } from './continuationAdmission'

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
  runTask(options: ProviderTaskExecutionTestRunOptions): Promise<void>
  dispose(): Promise<void>
}

/**
 * Native fixtures retain their direct runtime. PostgreSQL borrows the complete
 * unstarted application runtime, including its actual child/lifecycle ports.
 * PG drives submit a real intent and await claim/attach/drive/release. A later
 * drive of the same task uses a fresh resume intent and the next owner epoch.
 * Callers await disposal before removing their directory or releasing the DB.
 */
export async function createProviderTaskExecutionTestTopology(
  harness: ProviderDatabaseHarness,
  appHome: string,
): Promise<ProviderTaskExecutionTestTopology> {
  const binding = harness.applicationBinding
  if (binding.provider === 'sqlite') {
    return Object.freeze({
      runTask(options: ProviderTaskExecutionTestRunOptions) {
        if (options.db !== binding.db) throw new Error('task fixture database mismatch')
        return runTaskWithRealTestTopology({ ...options, db: binding.db })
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
      async runTask(options: ProviderTaskExecutionTestRunOptions) {
        const { db, taskId, ...runConfig } = options
        if (db !== binding.db) throw new Error('task fixture database mismatch')
        const provider = selected.selected
        const { taskExecutionIntents } = tablesOf(binding.db)
        // A task launched through the production kernel with a recording coordinator
        // still holds its pending launch intent; drive that one, as the real
        // coordinator would, instead of submitting a conflicting continuation.
        const pending = await binding.db
          .select({ id: taskExecutionIntents.id })
          .from(taskExecutionIntents)
          .where(
            and(eq(taskExecutionIntents.taskId, taskId), eq(taskExecutionIntents.state, 'pending')),
          )
          .limit(1)
        const previousOwner = await provider.persistence.ownership.read(taskId)
        const intent =
          pending[0] !== undefined
            ? { intentId: pending[0].id }
            : await submitContinuation(binding.db, {
                taskId,
                intentId: ulid(),
                kind: previousOwner === null ? 'launch' : 'resume',
                source: 'internal',
                actorUserId: null,
                payload: { v: 1 },
                now: Date.now(),
                advanceOperationGeneration: false,
              })
        const coordinator = new DefaultTaskDriveCoordinator({
          runtime: resolveTaskDriveConfig(runConfig),
          lifecycle: provider.driverLifecycle,
          repositoryPreparation: skipRepositoryPreparation,
          engineOrchestrator: {
            async drive(context) {
              await provider.runtime.schedulerDriver.drive({
                ...runConfig,
                taskId,
                signal: context.signal,
                executionContext: context.execution,
              })
            },
          },
          failureReporter: {
            async report({ error, execution }) {
              const now = Date.now()
              await provider.persistence.runtimeLifecycle.trySet({
                taskId,
                to: 'failed',
                allowedFrom: ['pending', 'running'],
                extra: {
                  finishedAt: now,
                  errorSummary: 'task drive failed',
                  errorMessage: error instanceof Error ? error.message : String(error),
                },
                executionContext: execution,
                now,
                reason: 'task-drive',
              })
              await provider.persistence.intentTerminalization.terminalize({
                taskId,
                state: 'failed',
                failureCode: 'task-drive-failed',
                now,
                claimedOwnerEpoch: execution.token.epoch,
              })
            },
          },
        })
        const receipt = await coordinator.submit({
          taskId,
          intentId: intent.intentId,
          completionMode: 'await-settle',
        })
        if (receipt.kind !== 'settled') throw new Error('task fixture ownership not attached')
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
