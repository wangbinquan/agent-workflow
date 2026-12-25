import { createTaskAutoResumeCommand } from '../application/recovery/autoResume'
import type {
  RepositoryPreparationRetryCommand,
  TaskAutoResumeCommand,
} from '../application/ports/taskAutoResumeCommand'
import type { TaskRecoveryOperations } from '../application/ports/taskRecoveryOperations'

export function composeTaskAutoResumeCommand(input: {
  readonly recovery: TaskRecoveryOperations
  readonly resume: Readonly<{ resume(taskId: string): Promise<void> }>
  readonly repositoryPreparation: RepositoryPreparationRetryCommand
}): TaskAutoResumeCommand {
  return createTaskAutoResumeCommand({
    operations: input.recovery,
    resume: (taskId) => input.resume.resume(taskId),
    retryRepoPrep: (taskId) => input.repositoryPreparation.retry(taskId),
  })
}
