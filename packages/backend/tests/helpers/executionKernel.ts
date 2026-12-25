import type { TaskExecutionPersistence } from '@/modules/task-execution/application/ports/taskExecutionPersistence'
import type { TaskExecutionContextRef } from '@/modules/task-execution/application/ports/taskExecutionTopology'
import { isolationRepositories } from '@/modules/task-execution/engine/kernel/isolationEffectRequest'
import { bindIsolationKernel } from '@/modules/task-execution/infrastructure/executionKernelBinding'
import { createIsolationWorkspacePort } from '@/modules/task-execution/infrastructure/isolationWorkspaceView'
import { selectIsolationWorkspaceFactory } from '@/modules/source-control/public/participants'
import { createLocalIsolationWorkspaceFactory } from '@/modules/source-control/composition'

/** Direct primitive tests select the native adapter explicitly, at the original lazy bind site. */
export function createTestIsolationBinding(input: {
  readonly persistence: Pick<
    TaskExecutionPersistence,
    'artifactPaths' | 'effects' | 'mergeStates' | 'nodeExecution'
  >
  readonly executionContext?: TaskExecutionContextRef
  /** RFC-725: the local factory's storage root (the binding no longer carries it). */
  readonly appHome: string
  /** Whose workspace it opens; a binding that only merges needs none. */
  readonly task?: {
    readonly id: string
    readonly repos: Parameters<typeof isolationRepositories>[0]
  }
}) {
  const { id: taskId = '', repos = [] } = input.task ?? {}
  const repositories = isolationRepositories(repos)
  return {
    ...bindIsolationKernel({
      ...input.persistence,
      workspace: createIsolationWorkspacePort(() => ({
        repositories: () => repositories,
        scope: async () =>
          await selectIsolationWorkspaceFactory(
            createLocalIsolationWorkspaceFactory({ appHome: input.appHome }),
          ).bind({ taskId, repositories }),
      })),
      ...(input.executionContext === undefined ? {} : { executionContext: input.executionContext }),
    }),
    persistence: input.persistence,
  }
}
