// RFC-247 §4.2 T17 — `watch_task`: block until the task settles, up to the platform's cap.
//
// RFC-672 moved the task half here from `platform/mcp/watch.ts`: what is read (the task, through the tool's own
// `taskGet` handle), which statuses end the watch, and what a heartbeat says. The poll, the heartbeat cadence and
// the 240s cap stay in the platform (`watchUntilSettled`).

import type { McpToolContext } from '@/platform/mcp/tools'
import { watchUntilSettled, type WatchDeps } from '@/platform/mcp/watch'
import type { HttpOperationRef } from '@/platform/operations/contracts'

/**
 * Statuses that mean "stop watching".
 *
 * `awaiting_review` and `awaiting_human` are in here deliberately. They are not
 * finished, but they are exactly the moment a watching model needs to hear
 * about: the run has stopped and will not move again until someone answers.
 * Treating them as "still running" would block for the full 240s while the
 * thing the caller could resolve sits waiting.
 */
export const WATCH_SETTLED_TASK_STATUSES: ReadonlySet<string> = new Set([
  'done',
  'failed',
  'canceled',
  'interrupted',
  'awaiting_review',
  'awaiting_human',
])

export interface WatchResult {
  readonly task: unknown
  readonly stillRunning: boolean
  readonly waitedMs: number
}

const statusOf = (task: unknown): string | undefined => (task as { status?: string } | null)?.status

export async function watchTask(
  taskId: string,
  ctx: McpToolContext<{ readonly taskGet: HttpOperationRef }>,
  deps?: WatchDeps,
): Promise<WatchResult> {
  const outcome = await watchUntilSettled({
    read: async () => {
      // The id is model-supplied. The operation adapter owns path-segment
      // encoding, so `..` cannot retarget the poll at another operation;
      // `taskId` stays raw only for the human-readable progress text.
      const res = await ctx.operations.taskGet({
        params: { id: taskId },
      })
      if (res.status >= 400) {
        // A read failure is a real error — unlike a timeout, waiting longer will
        // not help. Let it propagate so the tool reports the code.
        const body = res.body as { code?: string; message?: string } | null
        throw new Error(body?.message ?? `could not read task ${taskId}`)
      }
      return res.body
    },
    settled: (task) => {
      const status = statusOf(task)
      return status !== undefined && WATCH_SETTLED_TASK_STATUSES.has(status)
    },
    // Progress carries the status so a heartbeat is informative rather than
    // just proof of life.
    heartbeat: (task, elapsedMs) =>
      `task ${taskId} is ${statusOf(task) ?? 'running'} (${Math.round(elapsedMs / 1000)}s)`,
    progress: ctx.progress,
    signal: ctx.signal,
    ...(deps === undefined ? {} : { deps }),
  })
  return { task: outcome.value, stillRunning: outcome.stillRunning, waitedMs: outcome.waitedMs }
}
