// RFC-202 T1 / RFC-359 W3-T14 — a drive stopped by the daemon leaves its task `interrupted`, with the summary the automatic
// resume looks for, whatever the drive had come to when the stop landed. Dropping the reason at one of the four places turns a
// daemon stop into "canceled by the user", and nothing resumes the task.
//
// RFC-735: until now only a text lock counted the four places and the reason the shutdown hands over (rfc202-source-locks); no
// behaviour test noticed a lost reason.
import { describe, expect, test } from 'bun:test'
import { DAEMON_RESTART_ERROR_SUMMARY, DAEMON_SHUTDOWN_ABORT_REASON } from '@agent-workflow/shared'
import { gracefulShutdown } from '@/modules/task-execution/application/recovery/gracefulShutdown'
import type { TaskScopeOutcome } from '@/modules/task-execution/domain/taskEngine'
import {
  settleTaskScopeOutcome,
  type TaskSettlementPorts,
} from '@/modules/task-execution/engine/task/taskSettlement'
import { createLogger } from '@/platform/logging/logger'

const OUTCOMES: readonly TaskScopeOutcome[] = [
  { kind: 'canceled', detail: { nodeId: 'writer', summary: 's', message: 'm' } },
  { kind: 'awaiting_review' },
  { kind: 'awaiting_human' },
  { kind: 'ok' },
] as unknown as TaskScopeOutcome[]

/** The terminal writes one settlement makes after an abort with this reason. */
async function writesAfter(reason: unknown, outcome: TaskScopeOutcome) {
  const writes: { to: string; errorSummary: string | undefined }[] = []
  const abort = new AbortController()
  abort.abort(reason)
  const log = createLogger('task-settlement-interruption')
  const ports = {
    taskId: 'task-1',
    log,
    settlementLog: log,
    execution: undefined,
    signal: abort.signal,
    reviewMutation: { run: async (work: () => Promise<void>) => work() },
    persistence: {
      runtimeLifecycle: {
        trySet: async (write: { to: string; extra?: { errorSummary?: string } }) => {
          writes.push({ to: write.to, errorSummary: write.extra?.errorSummary })
          return true
        },
      },
    },
  } as unknown as TaskSettlementPorts
  await settleTaskScopeOutcome(ports, outcome)
  return writes
}

describe('RFC-202 —— a stop of the daemon interrupts the task at every settle point', () => {
  test.each(OUTCOMES.map((outcome) => [outcome.kind, outcome] as const))(
    'the drive had come to: %s',
    async (_kind, outcome) => {
      expect(await writesAfter(DAEMON_SHUTDOWN_ABORT_REASON, outcome)).toEqual([
        { to: 'interrupted', errorSummary: DAEMON_RESTART_ERROR_SUMMARY },
      ])
      const [byUser] = await writesAfter({ kind: 'user' }, outcome)
      expect(byUser?.to).toBe('canceled')
    },
  )

  test('the graceful shutdown hands every running drive that reason, and its budget', async () => {
    const stopped: unknown[] = []
    await gracefulShutdown(
      {
        controller: {
          shutdownActive: async (reason: unknown, budgetMs: number) => {
            stopped.push([reason, budgetMs])
            return []
          },
        },
        operations: { listRunningTaskIds: async () => [] },
        recovery: {},
      } as unknown as Parameters<typeof gracefulShutdown>[0],
      5_000,
    )
    expect(stopped).toEqual([[DAEMON_SHUTDOWN_ABORT_REASON, 5_000]])
  })
})
