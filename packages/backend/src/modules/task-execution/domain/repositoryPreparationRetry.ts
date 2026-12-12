// RFC-694 (RFC-294 S15 batch 9) — the repository preparation retry's pure rules, moved verbatim from the deleted
// `infrastructure/repositoryPreparationRetryCommand.ts` (HEAD c5d064a): the task and attempt statuses a retry may start
// from (named apart from `domain/taskRetry.ts`'s node-retry statuses), the launch input the retry rebuilds from the
// persisted task (its preparation source must still be there) and the frozen Git identity (both halves or neither).
import { StartTaskSchema, type StartTask } from '@agent-workflow/shared'
import { ConflictError } from '@/platform/errors/domainErrors'
import { decodeRequestedSourceJson, requestedSourceView } from './requestedSourceCodec'

/** The task statuses a repository preparation retry may start from. */
export const REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES = [
  'failed',
  'canceled',
  'interrupted',
] as const
/** The statuses of the latest preparation attempt a retry may follow. */
export const REPOSITORY_PREPARATION_RETRYABLE_ATTEMPT_STATUSES = ['failed', 'interrupted'] as const

/** The persisted task columns the retry rebuilds its launch input and Git identity from. */
export interface RepositoryPreparationRetrySourceRow {
  readonly id: string
  readonly name: string
  readonly workflowId: string
  readonly inputs: string
  readonly maxDurationMs: number | null
  readonly maxTotalTokens: number | null
  readonly gitUserName: string | null
  readonly gitUserEmail: string | null
  readonly workingBranch: string | null
  readonly autoCommitPush: boolean
  readonly requestedSource: string
}

function parseInputs(raw: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(raw)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    )
  } catch {
    return {}
  }
}

export function retryPreparationInput(task: RepositoryPreparationRetrySourceRow): StartTask {
  const requestedSource = requestedSourceView(decodeRequestedSourceJson(task.requestedSource))
  const source =
    requestedSource.repoGroupId !== null && requestedSource.repoGroupId.length > 0
      ? { repoGroupId: requestedSource.repoGroupId }
      : requestedSource.cachedRepoId !== null && requestedSource.cachedRepoId.length > 0
        ? {
            cachedRepoId: requestedSource.cachedRepoId,
            ...(requestedSource.requestedRef === '' ? {} : { ref: requestedSource.requestedRef }),
          }
        : null
  if (source === null) {
    throw new ConflictError(
      'repo-prep-source-unavailable',
      `task '${task.id}' has no persisted repository preparation source`,
    )
  }
  return StartTaskSchema.parse({
    workflowId: task.workflowId,
    name: task.name,
    inputs: parseInputs(task.inputs),
    ...source,
    ...(task.workingBranch === null ? {} : { workingBranch: task.workingBranch }),
    ...(task.autoCommitPush ? { autoCommitPush: true } : {}),
    ...(task.maxDurationMs === null ? {} : { maxDurationMs: task.maxDurationMs }),
    ...(task.maxTotalTokens === null ? {} : { maxTotalTokens: task.maxTotalTokens }),
  })
}

export function retryGitIdentity(
  task: RepositoryPreparationRetrySourceRow,
): Readonly<{ name: string; email: string }> | null {
  if (task.gitUserName === null && task.gitUserEmail === null) return null
  if (task.gitUserName === null || task.gitUserEmail === null) {
    throw new ConflictError(
      'task-git-identity-incomplete',
      `task '${task.id}' has an incomplete frozen Git identity`,
    )
  }
  return { name: task.gitUserName, email: task.gitUserEmail }
}
