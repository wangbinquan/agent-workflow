// RFC-694 (RFC-294 S15 batch 9) — the repository preparation retry, moved verbatim from the deleted
// `infrastructure/repositoryPreparationRetryCommand.ts` (HEAD c5d064a) over its store (`application/ports/taskResume.ts`;
// the statements, the runner shared with the resume and the publication are in `infrastructure/taskContinuationStore.ts`,
// the pure rules in `domain/repositoryPreparationRetry.ts`): validate the persisted preparation attempt, atomically admit,
// then drive in the background. The route's `__repo_prep__` retry and the boot auto-resume reach it through the
// composition's binding (`composition/providerRuntime.ts`).
import { isTaskWorkspaceUnbound, type TaskStatus } from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { ConflictError, DomainError, NotFoundError } from '@/platform/errors/domainErrors'
import {
  REPOSITORY_PREPARATION_RETRYABLE_ATTEMPT_STATUSES,
  REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES,
  retryGitIdentity,
  retryPreparationInput,
} from '../domain/repositoryPreparationRetry'
import type {
  RepositoryPreparationRetryAuthorization,
  RepositoryPreparationRetryCommand,
} from './ports/taskAutoResumeCommand'
import type {
  RepositoryPreparationAttemptRow,
  RepositoryPreparationRetryDependencies,
  RepositoryPreparationRetryTaskRow,
} from './ports/taskResume'
import { taskCommandEventIdentity } from './taskCommandContext'

async function loadRetrySnapshot(
  dependencies: RepositoryPreparationRetryDependencies,
  taskId: string,
): Promise<{
  readonly task: RepositoryPreparationRetryTaskRow
  readonly prep: RepositoryPreparationAttemptRow
}> {
  const rows = await dependencies.store.reads.findTask(taskId)
  const task = rows[0]
  if (task === undefined) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  await dependencies.awaitTaskSettled(taskId)
  if (dependencies.isTaskActive(taskId)) {
    throw new ConflictError(
      'task-still-running',
      `task '${taskId}' has an active scheduler attached`,
    )
  }
  if (
    !REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES.includes(
      task.status as (typeof REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES)[number],
    )
  ) {
    throw new ConflictError(
      'task-still-running',
      `task '${taskId}' is ${task.status}; repository preparation cannot be retried`,
    )
  }
  if (!isTaskWorkspaceUnbound(task.worktreePath)) {
    throw new ConflictError(
      'repo-prep-already-complete',
      `task '${taskId}' already has a materialized workspace`,
    )
  }
  if (task.workspacePrunedAt !== null) {
    throw new DomainError('workspace-pruned', `task '${taskId}' workspace was reclaimed`, 'gone')
  }
  if (task.workspacePruningAt !== null) {
    throw new ConflictError('workspace-pruning', `task '${taskId}' workspace is being reclaimed`)
  }
  if (task.sourceTerminationFence !== null) {
    throw new ConflictError(
      task.sourceTerminationFence === 'closed'
        ? 'task-source-terminal-closed'
        : 'task-source-terminal-merged',
      `task '${taskId}' is fenced by its source termination`,
    )
  }
  const prep = (await dependencies.store.reads.latestAttempt(taskId))[0] ?? null
  if (prep === null) {
    throw new ConflictError(
      'repo-prep-run-missing',
      `task '${taskId}' has no repository-preparation attempt to retry`,
    )
  }
  if (
    !REPOSITORY_PREPARATION_RETRYABLE_ATTEMPT_STATUSES.includes(
      prep.status as (typeof REPOSITORY_PREPARATION_RETRYABLE_ATTEMPT_STATUSES)[number],
    )
  ) {
    throw new ConflictError(
      'repo-prep-not-retryable',
      `repository preparation for task '${taskId}' is '${prep.status}'`,
    )
  }
  retryPreparationInput(task)
  retryGitIdentity(task)
  return { task, prep }
}

async function admitRetry(
  dependencies: RepositoryPreparationRetryDependencies,
  snapshot: {
    readonly task: RepositoryPreparationRetryTaskRow
    readonly prep: RepositoryPreparationAttemptRow
  },
  authorization: RepositoryPreparationRetryAuthorization | undefined,
): Promise<string> {
  const now = dependencies.now?.() ?? Date.now()
  const nextId = dependencies.id ?? ulid
  // RFC-663: an actor's retry is named after its command's operation id; the boot auto-recovery path mints one.
  const operationRef = `repo-prep-retry:${snapshot.task.id}:${authorization?.context.operation.operationId ?? nextId()}`
  const intentId = nextId()
  const committed = await dependencies.store.transactions.serializable(async (session) => {
    await session.assertOwnerless(snapshot.task.id)
    await session.lockTaskAggregate(snapshot.task.id)
    await session.openOperationGeneration(snapshot.task.id, {
      kind: 'operation',
      cause: 'retry',
      operationRef,
    })
    const admittedRows = await session.admitRepositoryPreparationRetry({
      taskId: snapshot.task.id,
      expectedStatus: snapshot.task.status as TaskStatus,
      expectedLifecycleRevision: snapshot.task.lifecycleEventRevision,
    })
    const admitted = admittedRows[0]
    if (admitted === undefined) {
      throw new ConflictError(
        'task-still-running',
        `task '${snapshot.task.id}' changed during repository preparation`,
      )
    }
    // 演员发起的重试必须以 `rest` + actorUserId 提交，否则 `mayAuthorizeReplay` 不授权重放，
    // 血缘上留着的 `requires-actor` 重放决定会把这次重试判成
    // `task-execution-outcome-unknown`——而它本身就是那条被要求使用的手动命令（e2e TASK-27）。
    // 无授权时保持 `auto`：那是 boot 自动恢复那条路。
    await session.submitContinuation({
      taskId: snapshot.task.id,
      intentId,
      kind: 'retry-repository-preparation',
      ...(authorization === undefined
        ? { source: 'auto' as const, actorUserId: null }
        : { source: 'rest' as const, actorUserId: authorization.actorUserId }),
      payload: { v: 1, phase: 'repository-preparation' },
      now,
      advanceOperationGeneration: true,
    })
    const event = await session.appendLifecycleTransition({
      taskId: snapshot.task.id,
      lifecycleRevision: admitted.revision,
      previousStatus: snapshot.task.status as TaskStatus,
      status: 'pending',
      errorSummary: null,
      occurredAt: now,
      identity: {
        operationRef,
        eventGroupId: operationRef,
        eventGroupOrdinal: 0,
        ...taskCommandEventIdentity(authorization?.context),
      },
    })
    return { intentId, events: event === null ? [] : [event] }
  })
  await dependencies.store.publishAfterCommit(committed.events)
  return committed.intentId
}

/** No filesystem work or process-local in-flight set belongs in admission. */
export function createRepositoryPreparationRetryCommand(
  dependencies: RepositoryPreparationRetryDependencies,
): RepositoryPreparationRetryCommand {
  return Object.freeze({
    async retry(
      taskId: string,
      authorization?: RepositoryPreparationRetryAuthorization,
    ): Promise<void> {
      const snapshot = await loadRetrySnapshot(dependencies, taskId)
      const intentId = await admitRetry(dependencies, snapshot, authorization)
      await dependencies.coordinator.submit({ taskId, intentId, completionMode: 'background' })
    },
  })
}
