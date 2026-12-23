// The refusal of a lost race on `node_runs.status`: the row's status was no longer the one the writer had read, or the row was
// gone. The task's twin is `concurrentTaskTransition.ts`. RFC-734: it stood in `platform/persistence/nodeRunLifecycleCore.ts`.
import type { NodeRunStatus } from '@agent-workflow/shared'
import { ConflictError } from '@/platform/errors/domainErrors'

/** Another writer moved the node run first. Answered as HTTP 409 (`platform/errors/domainErrors`). */
export class ConcurrentNodeRunTransition extends ConflictError {
  constructor(nodeRunId: string, expectedFrom: NodeRunStatus, eventKind: string) {
    super(
      'concurrent-node-run-transition',
      `node_run ${nodeRunId} status changed concurrently (expected '${expectedFrom}', event '${eventKind}')`,
    )
  }
}
