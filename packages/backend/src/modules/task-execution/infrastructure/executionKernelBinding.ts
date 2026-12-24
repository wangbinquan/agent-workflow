import type {
  IsolatedAgentRunBinding,
  IsolationCleanupBinding,
} from '../application/ports/executionKernel'
import type { TaskExecutionEffectPersistence } from '../application/ports/taskExecutionEffectStore'
import { createLocalEffectAttemptObserver } from '../application/localEffectObserver'
import { currentTaskExecutionContext } from '../composition/taskExecutionDbContext'
import { discardIsolatedWorkspace } from './isolationWorkspaceView'

/** Bind the existing observer at its original creation site, with the same context lookup. */
export function bindIsolationKernel(
  input: Omit<IsolatedAgentRunBinding, 'createLocalEffectAttemptObserver'> & {
    readonly effects: TaskExecutionEffectPersistence
  },
): IsolatedAgentRunBinding {
  return {
    workspace: input.workspace,
    artifactPaths: input.artifactPaths,
    mergeStates: input.mergeStates,
    nodeExecution: input.nodeExecution,
    ...(input.executionContext === undefined ? {} : { executionContext: input.executionContext }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    createLocalEffectAttemptObserver: (request) =>
      createLocalEffectAttemptObserver({ ...request, persistence: input.effects }),
  }
}

/** Only a context that carries its database handle leaves a cleanup receipt; it is looked up after the passthrough check. */
export function bindIsolationCleanup(): IsolationCleanupBinding {
  return {
    discardIsolatedWorkspace,
    cleanupEffectFactory(taskId) {
      // RFC-370's acceptance kept hosted contexts from claiming anything here: the claim then named the canonical
      // worktree and turned the lock -> claim order of creating and merging around. It names the run's own isolation
      // now (isolationCleanup.ts), for every context that leaves a receipt.
      const context = currentTaskExecutionContext(taskId)
      return context === undefined
        ? undefined
        : (request) =>
            createLocalEffectAttemptObserver({
              ...request,
              persistence: context.persistence.effects,
              context,
            })
    },
  }
}
