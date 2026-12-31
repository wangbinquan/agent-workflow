// One drive of a task as the daemon drives it: the request to go on with the task is claimed with an execution lease,
// and the lease is given back once the drive has settled. Whoever acts on the task meanwhile leaves a new request, and
// that is what makes the drive stop at its next step.
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { DefaultTaskDriveCoordinator } from '@/modules/task-execution/application/drive/taskDriveCoordinator'
import { resolveTaskDriveConfig } from '@/modules/task-execution/application/drive/taskDriveTypes'
import type { TaskDriveRuntimeOptions } from '@/modules/task-execution/application/ports/taskExecutionTopology'
import type { SelectedTaskExecutionProviderRuntime } from '@/modules/task-execution/composition/providerRuntime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { submitContinuation } from './continuationAdmission'
import { skipRepositoryPreparation } from './taskDriveTestApplication'

/** The request that waits for somebody to go on with the task: its launch, or what a person's act has left. */
export async function pendingRequest(
  db: PersistenceDb,
  taskId: string,
): Promise<string | undefined> {
  const { taskExecutionIntents } = tablesOf(db)
  const [pending] = await db
    .select({ id: taskExecutionIntents.id })
    .from(taskExecutionIntents)
    .where(and(eq(taskExecutionIntents.taskId, taskId), eq(taskExecutionIntents.state, 'pending')))
    .limit(1)
  return pending?.id
}

/** Takes the request that waits, or makes one, and waits until the drive has settled. */
export async function driveTaskWithLease(
  provider: Pick<
    SelectedTaskExecutionProviderRuntime,
    'driverLifecycle' | 'persistence' | 'runtime'
  >,
  db: PersistenceDb,
  taskId: string,
  runConfig: TaskDriveRuntimeOptions,
): Promise<void> {
  // A task launched through the production kernel with a recording coordinator still holds its pending launch intent;
  // that one is driven, as the real coordinator would, instead of a conflicting continuation.
  const pending = await pendingRequest(db, taskId)
  const previousOwner = await provider.persistence.ownership.read(taskId)
  const intentId =
    pending ??
    (
      await submitContinuation(db, {
        taskId,
        intentId: ulid(),
        kind: previousOwner === null ? 'launch' : 'resume',
        source: 'internal',
        actorUserId: null,
        payload: { v: 1 },
        now: Date.now(),
        advanceOperationGeneration: false,
      })
    ).intentId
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
  const receipt = await coordinator.submit({ taskId, intentId, completionMode: 'await-settle' })
  if (receipt.kind !== 'settled') throw new Error('task fixture ownership not attached')
}
