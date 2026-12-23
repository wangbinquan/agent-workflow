// The refusal of a lost race on `tasks.status`: the status was no longer the one the writer had read. The task status writer
// (`infrastructure/taskRuntimeLifecyclePersistence.ts`), the human-gate transitions (`humanGateTaskTransition.ts`) and the
// source termination (`sourceTerminationTarget.ts`) raise it.
// RFC-734: it stood in `infrastructure/taskLifecycle.ts`, next to a second copy of the node-run status writes. The copy is
// deleted, and the rule has a home of its own.
import { ConflictError } from '@/platform/errors/domainErrors'

/** Another writer moved the task first. Answered as HTTP 409 (`platform/errors/domainErrors`). */
export class ConcurrentTaskTransition extends ConflictError {
  constructor(taskId: string, expectedFrom: readonly string[], reason: string) {
    super(
      'concurrent-task-transition',
      `task ${taskId} status changed concurrently (expected one of [${expectedFrom.join(',')}]) — ${reason}`,
    )
  }
}
