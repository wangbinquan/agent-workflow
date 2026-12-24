// RFC-370 §9.2 V1 — the executions Source Control asks about before it makes or removes a run's isolated workspace. A
// remote agent or script outlives the service process that started it; the run that adopts it goes on in the workspace
// the run's row records. An execution restored from a database snapshot is stopped, never adopted (§9.2 V5).
import { posix } from 'node:path'
import { DAEMON_SHUTDOWN_ABORT_REASON } from '@agent-workflow/shared'
import type { WorkspaceLocations } from '@/modules/source-control/public/participants'
import type { IsolationExecutions } from '@/modules/source-control/public/types'
import { waitOrAborted } from '@/platform/background/interruptibleWait'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { parseIsoSubmodules } from '../../domain/isoSubmodules'
import { taskCheckpointRefs } from '../../domain/taskCheckpoint'
import { restoredSubmodules } from '../executionWorkspaceSession'
import { DrizzleNodeExecutionPersistence } from '../nodeExecutionPersistence'
import {
  HostedExecutionDetachedError,
  HostedExecutionUnknownError,
  nullHostedExecutionSink,
  type HostedExecution,
} from './execution'
import {
  AWAITING_RUN_STATES,
  type HostedExecutionBinding,
  type HostedExecutionStore,
} from './executionStore'

/** How often the end of an execution is looked for while the settlement watches it. */
const END_POLL_MS = 250

const neverStopped = (): AbortSignal => new AbortController().signal

export function createHostedIsolationExecutions(input: {
  readonly db: PersistenceDb
  readonly store: Pick<HostedExecutionStore, 'unsettledIn' | 'requestCancel'>
  readonly executions: Pick<HostedExecution, 'observing' | 'adopt'>
  readonly locations: Pick<WorkspaceLocations, 'resolve'>
}): IsolationExecutions {
  const runs = new DrizzleNodeExecutionPersistence(input.db)
  const endAll = async (
    taskId: string,
    concerned: (binding: HostedExecutionBinding) => boolean,
    signal: AbortSignal,
  ): Promise<boolean> => {
    // Who watches an execution detaches from it when the service stops, and waits for its end when somebody cancels. This
    // one has been asked to end already: whatever stops the wait, the settlement sees to it.
    const watching = new AbortController()
    const leave = () => watching.abort(DAEMON_SHUTDOWN_ABORT_REASON)
    if (signal.aborted) leave()
    signal.addEventListener('abort', leave, { once: true })
    try {
      for (;;) {
        const atWork = (await input.store.unsettledIn(taskId)).filter(concerned)
        if (atWork.length === 0) return true
        for (const { executionId, cancelRequested } of atWork) {
          if (!cancelRequested) await input.store.requestCancel(executionId, 'user')
          if (input.executions.observing(executionId)) continue
          try {
            const ended = await input.executions.adopt(
              executionId,
              nullHostedExecutionSink(),
              watching.signal,
            )
            await ended.settle()
          } catch (error) {
            if (error instanceof HostedExecutionDetachedError) return false
            // Closed because the platform does not know it any more, or the settlement was faster: the next look tells.
            if (
              !(error instanceof HostedExecutionUnknownError) &&
              !input.executions.observing(executionId)
            )
              throw error
          }
        }
        await waitOrAborted(END_POLL_MS, signal)
        if (signal.aborted) return false
      }
    } finally {
      signal.removeEventListener('abort', leave)
    }
  }
  return {
    async openScene(taskId, nodeRunId) {
      const adopted = (await input.store.unsettledIn(taskId)).some(
        (binding) => binding.nodeRunId === nodeRunId && binding.cancelReason !== 'restored',
      )
      if (!adopted) return null
      const run = await runs.read(nodeRunId)
      // A run in place has no workspace of its own; one that has ended makes a new one for its next attempt, whatever its
      // execution still does.
      if (run === null || run.isoWorktreePath === null || !AWAITING_RUN_STATES.has(run.status))
        return null
      return {
        workspaceRef: run.isoWorktreePath,
        baseSnapshots: taskCheckpointRefs(run.checkpoints, 'isolationBase'),
        submodules: restoredSubmodules(parseIsoSubmodules(run.checkpoints)),
      }
    },
    async inUse(taskId, workspaceRef) {
      for (const { nodeRunId } of await input.store.unsettledIn(taskId)) {
        // Every attempt of a run records the workspace it works in, also when it continues in an earlier attempt's.
        const run = nodeRunId === undefined ? null : await runs.read(nodeRunId)
        if (run?.isoWorktreePath === workspaceRef) return true
      }
      return false
    },
    clear(taskId, workspaceRef, signal = neverStopped()) {
      const { path } = input.locations.resolve(workspaceRef)
      const worksThere = (cwd: string) => !/^\.\.(\/|$)/.test(posix.relative(path, cwd))
      return endAll(
        taskId,
        ({ result, request }) =>
          result === null && request.cwd !== undefined && worksThere(request.cwd),
        signal,
      )
    },
    end: (taskId, nodeRunId, signal = neverStopped()) =>
      endAll(taskId, (binding) => binding.nodeRunId === nodeRunId, signal),
  }
}
