import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import type {
  IsolationWorkspace,
  IsolationWorkspaceFactory,
  IsolationWorkspaceScope,
  IsolationWorkspaceBinding,
  IsolationRestoreInput,
  IsolationConflict,
} from '../../application/ports/isolationWorkspace'
import type {
  IsolationExecutions,
  OpenIsolationScene,
} from '../../application/ports/isolationExecutions'
import { hostedWorkspaceReference, parseHostedWorkspaceReference } from './workspaceReference'
import {
  type PreparedConflictResolution,
  type ResolveConflictOutcome,
} from '@/modules/source-control/infrastructure/local/nodeIsolation'
import {
  MergeAgentInterruptedError,
  MergeAgentWithoutVerdictError,
  WorkspaceOpeningStoppedError,
} from '../../domain/isolationErrors'

/** Only adapter-owned physical descriptions cross the helper boundary. */
export function mapHostedWorkspacePaths<T>(
  value: T,
  direction: 'native' | 'hosted',
  taskId: string,
): T {
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') {
      if (direction === 'native' && item.startsWith('cs-workspace:')) {
        const reference = parseHostedWorkspaceReference(item)
        if (reference.taskId !== taskId) throw new Error('hosted-workspace-owner-mismatch')
        return reference.path
      }
      if (direction === 'hosted' && (item === '/work' || item.startsWith('/work/')))
        return hostedWorkspaceReference(taskId, item)
      return item
    }
    if (Array.isArray(item)) return item.map(visit)
    if (item !== null && typeof item === 'object')
      return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, visit(child)]))
    return item
  }
  return visit(value) as T
}

export function createHostedIsolationWorkspaces(
  helper: WorkspaceHelper,
  executions: IsolationExecutions,
): IsolationWorkspaceFactory {
  return {
    bind(binding) {
      const volumeTaskId =
        binding.repositories.length === 0
          ? binding.taskId
          : parseHostedWorkspaceReference(binding.repositories[0]!.workspaceRef).taskId
      // RFC-725: the binding no longer carries a storage root; the helper request still does, as the second member
      // (the stored `request_json` and the task image's input are unchanged — the image roots the scene at its volume).
      const { taskId, ...members } = binding
      const nativeBinding: IsolationWorkspaceBinding & { readonly storageRootRef: string } =
        mapHostedWorkspacePaths(
          { taskId, storageRootRef: '/work', ...members },
          'native',
          volumeTaskId,
        )
      const call = async <T>(method: string, args: readonly unknown[]): Promise<T> => {
        const result = await helper.call<T>(volumeTaskId, 'isolation', {
          binding: nativeBinding,
          method,
          args: mapHostedWorkspacePaths(args, 'native', volumeTaskId),
        })
        return mapHostedWorkspacePaths(result, 'hosted', volumeTaskId)
      }
      const stands = async (scene: OpenIsolationScene): Promise<boolean> => {
        for (const mount of Object.keys(scene.baseSnapshots)) {
          const worktree = mount === '' ? scene.workspaceRef : `${scene.workspaceRef}/${mount}`
          if ((await call<{ exitCode: number }>('head', [worktree])).exitCode !== 0) return false
        }
        return true
      }
      return {
        recoverKey: (reference, rowId) => call('recoverKey', [reference, rowId]),
        // Choosing a key reclaims whatever lies at the path. The workspace of a process that is still running is not
        // a leftover: until 2026-12 a restart made a fresh tree there, and the run ended `done` without a single one
        // of the files its agent had written.
        async chooseGeneration(baseKey, _log, signal) {
          const scene = await executions.openScene(taskId, baseKey)
          if (scene !== null && (await stands(scene))) {
            const key = await call<string>('recoverKey', [scene.workspaceRef, baseKey])
            return { key, generation: 0, reclaimed: 0 }
          }
          // Until 2026-12 a service that stopped removed the workspaces of its runs while their processes went on.
          // Nothing such a process writes can be merged any more: it is ended, and the run starts again.
          if (scene !== null && !(await executions.end(taskId, baseKey, signal)))
            throw new WorkspaceOpeningStoppedError(baseKey)
          return call('chooseGeneration', [baseKey])
        },
        async create({ log: _log, ...request }) {
          const scene = await executions.openScene(taskId, request.dbNodeRunId)
          if (scene === null) return call('create', [request])
          const taskBaseHeads: Record<string, string> = {}
          for (const repo of binding.repositories) {
            const head = await call<{ stdout: string }>('head', [repo.workspaceRef])
            taskBaseHeads[repo.mount] = head.stdout.trim()
          }
          const { key, dbNodeRunId, forcedContainerPaths } = request
          const restored: IsolationRestoreInput = {
            key,
            dbNodeRunId,
            ...scene,
            taskBaseHeads,
            ...(forcedContainerPaths === undefined ? {} : { forcedContainerPaths }),
          }
          const workspace = await call<IsolationWorkspace>('restore', [restored])
          return { ...workspace, adoptedExecution: true }
        },
        restore: (request) => call('restore', [request]),
        head: (reference) => call('head', [reference]),
        submodulePresence: (reference) => call('submodulePresence', [reference]),
        changedFiles: (reference, baseline) => call('changedFiles', [reference, baseline]),
        blobHashes: (reference, paths) => call('blobHashes', [reference, paths]),
        // The request is JSON: a positional `undefined` would arrive as null, so
        // "no extra forced paths" is sent as the empty list it means.
        snapshot: (workspace, _log, paths) => call('snapshot', [workspace, null, paths ?? []]),
        async merge(workspace, trees, _log, resolveSubConflict) {
          if (resolveSubConflict === undefined) return call('merge', [workspace, trees])
          const answers: [string, boolean][] = []
          let current = workspace
          for (;;) {
            const step = await call<{
              result: Awaited<ReturnType<IsolationWorkspaceScope['merge']>>
              pending: { key: string; conflict: IsolationConflict } | null
            }>('merge-step', [current, trees, answers])
            current = step.result.workspace
            if (step.pending === null) return step.result
            // A thrown/unreaped resolver interrupts the merge. No fabricated
            // failure answer is published while its writer may still be alive.
            const outcome = await resolveSubConflict(step.pending.conflict)
            answers.push([step.pending.key, outcome.resolved])
          }
        },
        undoShard: ({ log: _log, ...request }) => call('undoShard', [request]),
        async discard(workspace, _log, writeWindow, onProgress) {
          // A service that stops leaves its processes running; the next one adopts them, workspace included.
          if (await executions.inUse(taskId, workspace.workspaceRef)) return { retained: true }
          const discard = async () => {
            const result = await call<void | { readonly retained: true }>('discard', [workspace])
            onProgress?.(0)
            return result
          }
          if (writeWindow === undefined) return discard()
          return writeWindow.run(discard)
        },
        async resolveConflict(conflict, request) {
          // The directory has the same name each time, so that a person finds it. The merge agent of a service that is
          // gone may still write there.
          if (!(await executions.clear(taskId, request.containerRef, request.signal)))
            throw new MergeAgentInterruptedError()
          const prepared = await helper.call<PreparedConflictResolution>(
            volumeTaskId,
            'isolation-conflict-prepare',
            {
              conflict: mapHostedWorkspacePaths(conflict, 'native', volumeTaskId),
              containerRef: mapHostedWorkspacePaths(request.containerRef, 'native', volumeTaskId),
            },
          )
          let result: ResolveConflictOutcome
          if (prepared.kind === 'parked') result = prepared.outcome
          else {
            let agentError: string | undefined
            try {
              await request.runAgent(
                prepared.prompt,
                hostedWorkspaceReference(volumeTaskId, prepared.resolveIso),
                prepared.manifest,
              )
            } catch (error) {
              // A writer that still runs, or was stopped in the middle of its work, leaves nothing to judge. Preserve
              // the resolve workspace and do not publish or start another resolver.
              if (error instanceof MergeAgentWithoutVerdictError) throw error
              agentError = error instanceof Error ? error.message : String(error)
            }
            result = await helper.call(volumeTaskId, 'isolation-conflict-finish', {
              prepared,
              agentError,
            })
          }
          return { resolved: result.resolved, unresolved: result.unresolved }
        },
        completeHumanConflict: (workspace, trees) =>
          call('completeHumanConflict', [workspace, trees]),
      } satisfies IsolationWorkspaceScope
    },
  }
}
