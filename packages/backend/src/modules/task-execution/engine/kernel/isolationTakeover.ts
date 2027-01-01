// RFC-130 D19 — a run that goes on in the session of an earlier run goes on in the folder of that run as well.
//
// The session remembers what its agent has written, and where: in a new folder the agent would look for its files in
// vain. The folder keeps its path and its key, only the row that works in it is another one. What the others have merged
// in the meantime is brought into it, so that the agent sees the task as it is now, as it would in a new folder.
import { sha256Hex } from '@/platform/contracts/hash'
import type { IsoHandle } from '../../application/ports/isolationHandle'
import type { IsolationMechanicsPorts } from '../../application/ports/isolationMechanics'
import type { Logger } from '../../application/ports/executionKernel'
import { taskCheckpointRefs } from '../../domain/taskCheckpoint'
import { isolationCreateRequest } from './isolationEffectRequest'
import { restoreNodeIso } from './mergeRecovery'

/** `null` when there is no such folder any more: then the run needs a new one. */
export async function takeOverNodeIso(
  ports: IsolationMechanicsPorts,
  run: { readonly nodeRunId: string; readonly earlierRunId: string },
  log: Logger,
): Promise<IsoHandle | null> {
  const kept = await keptFolder(ports, run, log)
  if (kept === null) return null
  const { binding } = ports
  const effect = binding.createLocalEffectAttemptObserver({
    taskId: ports.taskId,
    nodeRunId: run.nodeRunId,
    kind: 'isolation-create',
    stableActionOrdinal: 'isolation-create',
    candidateId: 'node-isolation-take-over',
    request: isolationCreateRequest(
      kept.nodeRunId,
      kept.repos.map((repo) => ({ mount: repo.mountPath, workspaceRef: repo.canonWorktreePath })),
      kept.repos.flatMap((repo) => repo.forcedRepoRelPaths),
    ),
    resourceKeys: [
      `isolation:${ports.taskId}:${kept.nodeRunId}`,
      ...kept.repos.map((repo) => `workspace:${sha256Hex(repo.canonWorktreePath)}`),
    ],
  })
  // As when a folder is made: nobody may merge while the state of the task is read.
  return ports.writeSem.run(async () => {
    await effect?.beforeAct()
    try {
      const { handle, left } = await binding.workspace.catchUpIsolatedWorkspace(
        kept,
        log,
        binding.signal,
      )
      await effect?.succeed({
        containerPathDigest: sha256Hex(handle.containerPath),
        repoCount: handle.repos.length,
        left: left.length,
      })
      for (const { mount, reason } of left)
        log.warn('a session goes on without what others have merged since; its merge settles it', {
          ...run,
          mount,
          reason,
        })
      return handle
    } catch (error) {
      await effect?.fail(error)
      throw error
    }
  })
}

/**
 * The folder of the run itself comes first: it has one when it is started again after the service stopped. One whose changes
 * are merged already is not needed any more, for a new folder shows them too.
 */
async function keptFolder(
  ports: IsolationMechanicsPorts,
  run: { readonly nodeRunId: string; readonly earlierRunId: string },
  log: Logger,
): Promise<IsoHandle | null> {
  const runs = ports.persistence.nodeExecution
  const own = await runs.read(run.nodeRunId)
  const row = own?.isoWorktreePath == null ? await runs.read(run.earlierRunId) : own
  if (row?.isoWorktreePath == null || row.mergeState !== 'isolating') return null
  const handle = await restoreNodeIso(ports, {
    nodeRunId: run.nodeRunId,
    workspaceRef: row.isoWorktreePath,
    baseSnapshots: taskCheckpointRefs(row.checkpoints, 'isolationBase'),
    checkpoints: row.checkpoints,
  })
  const scope = await ports.workspace.scope()
  for (const repo of handle.repos) {
    if (repo.baseSnapshot !== '' && (await scope.head(repo.isoWorktreePath)).exitCode === 0)
      continue
    log.warn('the folder of the earlier run is gone; the session goes on in a new one', {
      ...run,
      folder: repo.isoWorktreePath,
    })
    return null
  }
  return handle
}
