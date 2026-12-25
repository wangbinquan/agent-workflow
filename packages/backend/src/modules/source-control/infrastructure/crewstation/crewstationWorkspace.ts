import type { RepositoryWorkspaceTaskPorts } from '../../composition/required-ports'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { BusinessEnvironmentValue } from '@/platform/crewstation/nativeMaterial'
import type { MaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import type { Logger } from '@/platform/logging/logger'
import { createHostedRepositoryPublicationTransport } from './publicationTransport'
import type { MaterializedSpace } from '../../application/workspaceMaterialization'
import type { IsolationExecutions } from '../../application/ports/isolationExecutions'
import type { HostedVolumeActivity } from '../../public/participants'
import type { WorkspaceExcludeProfileReceipt } from '../../public/types'
import { createHostedTaskWorkspaces } from './taskWorkspace'
import { createHostedWorkspaceCommands } from './workspaceCommands'
import { createHostedWorkspaceImageUpgrades } from './workspaceImageUpgrade'
import { createHostedWorkspaceEffects } from './workspaceEffects'
import { createHostedRepositoryRevisionContent } from './repositoryRevisionContent'
import { createHostedRepositoryRemote } from './repositoryRemote'
import { createHostedWorkspaceMaintenance, hostedWorkspacePresence } from './workspaceMaintenance'
import { createHostedIsolationWorkspaces } from './isolationWorkspace'
import { createHostedRepositoryCandidateOperations } from './repositoryCandidate'
import { createHostedConflictMergeEffects } from './conflictMerge'
import { createHostedEmployeeCaseWorkspaceOperations } from './employeeCaseWorkspace'
import { createHostedTaskDeletionRepositories } from './taskDeletionRepositories'
import { createHostedDevelopmentRepositoryPreparation } from './developmentRepository'
import {
  createHostedMigrationDrain,
  createHostedWorkspaceLifecycle,
  hostedWorkspaceLifecycleOwner,
} from './workspaceLifecycle'
import {
  createHostedWorkspaceUploads,
  readHostedWorkspaceFile,
  openHostedWorkspaceFile,
  writeHostedWorkspaceStream,
} from './workspaceUploads'
import {
  createHostedRepositoryPreparation,
  createHostedScratchWorkspaces,
} from './repositoryPreparation'
import { createHostedFusionWorkspaces } from './fusionWorkspace'
import {
  hostedWorkspaceReference,
  parseHostedWorkspaceReference,
  joinHostedWorkspaceReference,
} from './workspaceReference'
import { sha256Hex } from '@/platform/contracts/hash'
import { createUnavailableWorkspaceGitOperations } from '../unavailableWorkspaceGitOperations'
import { createHostedWorkspaceLocations } from './workspaceLocations'
import {
  releaseTaskImageOf,
  runningReleaseOf,
  type WorkspaceReleaseCapabilities,
} from './workspaceRelease'

/** Source Control owns both parent volumes, all interpretations of their
 * references and every non-node helper command run inside them (§9.2 V2),
 * and the parents' pause / resume / close lifecycle (§9.2 V3). */
export function composeCrewStationWorkspaceOwner(
  input: Omit<Parameters<typeof createHostedTaskWorkspaces>[0], 'release'> & {
    readonly taskPorts: RepositoryWorkspaceTaskPorts
    readonly secretBox: SecretBox
    readonly commandEnvironment?: (
      operation: string,
    ) => Readonly<Record<string, BusinessEnvironmentValue>> | undefined
    /** What the parents follow of the running release (§10 V21): scratch owners get a parent per release, durable
     * parents its task image. Null in a maintenance thread, which follows none: it serves the parents that exist. */
    readonly capabilities: WorkspaceReleaseCapabilities | null
  },
) {
  const { capabilities } = input
  const workspaces = createHostedTaskWorkspaces({
    ...input,
    ...(capabilities === null ? {} : { release: runningReleaseOf(capabilities) }),
  })
  // §10 V21: AW task and durable shared owners keep their parent, whose task
  // image follows the release's.
  const imageUpgrades = createHostedWorkspaceImageUpgrades({
    db: input.db,
    api: input.api,
    fence: input.fence,
    releaseTaskImage: capabilities === null ? async () => null : releaseTaskImageOf(capabilities),
    hasUnsettledCommands: (businessTaskId) => commands.hasUnsettledCommands(businessTaskId),
  })
  const commands = createHostedWorkspaceCommands({
    db: input.db,
    fence: input.fence,
    api: input.api,
    workspaces,
    imageUpgrades,
    ...(input.commandEnvironment === undefined
      ? {}
      : { commandEnvironment: input.commandEnvironment }),
  })
  const helper = commands
  // In-process writer holds (references of trees a command still writes).
  const retained = new Set<string>()
  const held = (owner: string) =>
    [...retained].some((reference) => {
      try {
        return parseHostedWorkspaceReference(reference).taskId === owner
      } catch {
        return false
      }
    })
  return {
    commands,
    retainWorkspace(reference: string, keep: boolean) {
      if (keep) retained.add(reference)
      else retained.delete(reference)
    },
    workspaces,
    /** The background owner pausing idle parents and completing lost closes;
     * runs only while this instance holds execution authority. */
    lifecycleOwner(
      activity: HostedVolumeActivity,
      options: {
        readonly intervalMs?: number
        readonly taskGraceMs?: number
        readonly sharedIdleMs?: number
        readonly log?: Pick<Logger, 'warn'>
      } = {},
    ) {
      return hostedWorkspaceLifecycleOwner(
        createHostedWorkspaceLifecycle({
          db: input.db,
          api: input.api,
          fence: input.fence,
          workspaces,
          commands,
          activity,
          held,
          imageUpgrades,
          ...(options.taskGraceMs === undefined ? {} : { taskGraceMs: options.taskGraceMs }),
          ...(options.sharedIdleMs === undefined ? {} : { sharedIdleMs: options.sharedIdleMs }),
          ...(options.log === undefined ? {} : { log: options.log }),
        }),
        {
          ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
          ...(options.log === undefined ? {} : { log: options.log }),
        },
      )
    },
    /** §9.2 V7: drains this installation's parents under a platform freeze's
     * stop authority; the execution authority runs it while frozen. */
    migrationDrain: (log?: Pick<Logger, 'warn'>) =>
      createHostedMigrationDrain({
        db: input.db,
        api: input.api,
        ...(log === undefined ? {} : { log }),
      }),
    deletionRepositories: () => createHostedTaskDeletionRepositories({ helper, workspaces }),
    writeStream: (
      reference: string,
      stream: ReadableStream<Uint8Array>,
      facts: { readonly size: number; readonly sha256: string },
    ) => {
      const file = parseHostedWorkspaceReference(reference)
      return writeHostedWorkspaceStream(helper, {
        workspaceRef: hostedWorkspaceReference(file.taskId, '/work'),
        fileRef: reference,
        stream,
        ...facts,
        replace: true,
      })
    },
    /** Whole-file write (chunked within the command budget), replacing any file. */
    writeFile: (reference: string, bytes: Uint8Array) => {
      const file = parseHostedWorkspaceReference(reference)
      return writeHostedWorkspaceStream(helper, {
        workspaceRef: hostedWorkspaceReference(file.taskId, '/work'),
        fileRef: reference,
        stream: new Blob([Uint8Array.from(bytes)]).stream(),
        size: bytes.byteLength,
        sha256: sha256Hex(bytes),
        replace: true,
      })
    },
    readFile: (reference: string) =>
      readHostedWorkspaceFile({ api: input.api, workspaces }, reference),
    openFile: (reference: string) =>
      openHostedWorkspaceFile({ api: input.api, workspaces }, reference),
    /**
     * RFC-725: the interpretation of references the named hosted adapters take. RFC-733: development automation and
     * Resource Catalog take it too, so the `locate` / `reference` closures next to it are gone.
     */
    locations: createHostedWorkspaceLocations(),
    /** RFC-725: the daemon of a hosted deployment runs no git on workspaces — the explicit refusal. */
    gitOperations: createUnavailableWorkspaceGitOperations('hosted'),
    /** RFC-370: the isolated workspaces of node runs; Task Execution says which of them a remote process still uses. */
    isolationWorkspaces: (executions: IsolationExecutions) =>
      createHostedIsolationWorkspaces(helper, executions),
    /** RFC-710: `materializingSpaces` is the deployment profile's lease table (a Worker realm hands its own, never written). */
    bind(materializingSpaces: MaterializingSpaces) {
      const workspaceMaintenanceFilesystem = createHostedWorkspaceMaintenance({
        helper,
        workspaces,
        isMaterializingTask: (taskId) => materializingSpaces.has(taskId),
      })
      const hostedEffects = createHostedWorkspaceEffects({ helper, workspaces, api: input.api })
      return {
        // §9.2 V3: a task publication's network Git runs in its task volume.
        repositoryPublicationTransport: createHostedRepositoryPublicationTransport({ helper }),
        // §10 V16: code-review reads answer from the task volume.
        repositoryRevisionContent: createHostedRepositoryRevisionContent({
          helper,
          workspaces,
          api: input.api,
        }),
        // RFC-308 workspace profiles are written where the worktree lives.
        workspaceExcludeProfiles: {
          bind: ({ workspaceRef }: { workspaceRef: string }) => {
            const workspace = parseHostedWorkspaceReference(workspaceRef)
            return {
              ensure: (request: { directChildMounts?: readonly string[] } = {}) =>
                helper.call<WorkspaceExcludeProfileReceipt>(
                  workspace.taskId,
                  'workspace-exclude-profile',
                  { path: workspace.path, directChildMounts: request.directChildMounts ?? [] },
                ),
            }
          },
        },
        reviewRollbackSnapshots: {
          snapshotExists: ({
            worktreePath,
            snapshot,
          }: {
            worktreePath: string
            snapshot: string
          }) => {
            const workspace = parseHostedWorkspaceReference(worktreePath)
            return helper.call<boolean>(workspace.taskId, 'review-snapshot-exists', {
              path: workspace.path,
              snapshot,
            })
          },
        },
        developmentWorkspaceRepositoryPreparation: createHostedDevelopmentRepositoryPreparation({
          ...input,
          helper,
          taskId: 'development:shared',
        }),
        ...hostedEffects,
        // §10 V18: an action scene's `.git` and input mounts, below its reference.
        actionWorkspaceEntries: {
          exists: async (workspacePath: string, relativePath: string) =>
            await hostedEffects.workspaceReads.exists(
              joinHostedWorkspaceReference(workspacePath, relativePath),
            ),
        },
        workspacePresence: hostedWorkspacePresence(workspaceMaintenanceFilesystem),
        workspaceMaintenanceFilesystem,
        repositoryCandidateEffects: createHostedRepositoryCandidateOperations({
          helper,
          writerHeld: (reference) => retained.has(reference),
        }),
        conflictMergeWorkspaceEffects: createHostedConflictMergeEffects(helper),
        workspaceUploads: createHostedWorkspaceUploads({
          helper,
          workspaces,
          api: input.api,
        }),
        employeeCaseWorkspaceEffects: createHostedEmployeeCaseWorkspaceOperations({ helper }),
        repositoryPreparationEffects: createHostedRepositoryPreparation({
          taskPorts: input.taskPorts,
          db: input.db,
          secretBox: input.secretBox,
          helper,
          recoverMaterialization: (taskId, operationId) =>
            helper.recover<MaterializedSpace>(taskId, operationId),
        }),
        scratchWorkspaceEffects: createHostedScratchWorkspaces(helper, workspaces),
        // §10 V20: a fusion engine task's working copy lives in its own volume.
        fusionWorkspaceEffects: createHostedFusionWorkspaces({
          helper,
          workspaces,
          api: input.api,
        }),
        // §10 V17: repository pickers and registration read the remote from
        // the release's system volume; mirrors clone only in task volumes.
        repositoryRemote: createHostedRepositoryRemote({ helper }),
      }
    },
  }
}
