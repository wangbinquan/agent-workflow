// One failed task for every failure code and every summary token that `describeTaskFailure` has words for.
import { FAILURE_CODES } from '@agent-workflow/shared'

import type { TaskFailureInput } from '../../src/lib/task-failure'

/** The summary as it is written, for every key of `tasks.failure.summary`. */
export const SUMMARIES: Readonly<Record<string, string>> = {
  snapshotLost: 'snapshot-lost',
  snapshotInvalid: 'snapshot-invalid',
  snapshotMissing: 'snapshot-missing',
  liveChildSurvived: 'live-child-survived',
  daemonRestart: 'daemon-restart',
  orphanReconcile: 'orphan-reconcile',
  canceledByUser: 'canceled by user',
  endedByUpgrade: 'ended by upgrade',
  schedulerError: 'scheduler error',
  outcomeUnknown: 'execution-effect-outcome-unknown',
  mergeFailed: 'merge failed: coder — before the task went on',
  schedulerStalled: 'scheduler stalled — blocked nodes: last(pending: waits for first)',
  dwGenerateExhausted: 'dw-generate-exhausted',
  dwRejectExhausted: 'dw-reject-exhausted',
  idleTimeout: 'task-idle-timeout',
  nodeTimeout: 'node-timeout: exceeded 600000ms',
  childUnkillable: 'child-unkillable: pid 4711',
  worktreeCreationFailed: 'worktree creation failed: fatal: invalid reference',
  workgroupMaxRounds: 'workgroup hit max_rounds (10)',
  exitedWithCode: 'claude exited with code 1',
}

/** By the key of its text below `tasks.failure`. The last code is that of a call that was refused: the list has only those of a turn. */
export const FAILURES: ReadonlyArray<readonly [string, TaskFailureInput]> = [
  ...[...FAILURE_CODES, 'call-owner-inactive'].map(
    (failureCode) => [failureCode, { failureCode, errorSummary: 'node failed' }] as const,
  ),
  ...Object.entries(SUMMARIES).map(
    ([key, errorSummary]) => [`summary.${key}`, { errorSummary }] as const,
  ),
]
