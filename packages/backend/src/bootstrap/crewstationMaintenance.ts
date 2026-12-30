import { composeHostedWorkflowArchiveExport } from './backupArchiveMembers'
import type {
  HostedMaintenanceWorkerEffects,
  MaintenanceWorkerEffectsFactory,
} from './maintenanceWorkerEffects'
import {
  createContentStore,
  createObjectContentTransport,
  contentExclusive,
} from '@/platform/content/composition'
import { composeRepositoryWorkspacePorts } from './repositoryWorkspacePorts'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { composeCrewStationDatabaseBackups } from '@/modules/system-operations/composition/crewstationDatabaseBackups'
import { composeCrewStationObjectPublications } from '@/modules/system-operations/composition/crewstationObjectPublications'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import {
  composeCrewStationReviewArtifacts,
  composeCrewStationReviewObjectSweep,
} from '@/modules/collaboration/composition/crewstationReviewArtifacts'
import { existingTaskIds } from '@/modules/task-execution/composition'
import { composeCrewStationCodeReviewObjectSweep } from '@/modules/workspace-insight/composition'
import {
  composeCrewStationIntentArtifacts,
  composeCrewStationIntentPluginRetention,
} from '@/modules/intent/composition/crewstationArtifacts'
import { composeCrewStationResourceArtifacts } from '@/modules/resource-catalog/composition'
import { composeCrewStationIntentScratchStore } from '@/modules/intent/composition'
import { composeCrewStationWorkspaceOwner } from '@/modules/source-control/composition'
import {
  HOSTED_TASK_CONTRACT_VERSION,
  composeCrewStationMaintenanceWrites,
  readCrewStationObjectEnvironment,
  readHostedMaintenanceConfiguration,
  writeHostedMaintenanceConfiguration,
} from '@/modules/system-operations/composition/crewstationDeployment'
import { composeCrewStationTaskArchive } from '@/modules/task-execution/composition/crewstationArchive'
import { composeCrewStationNodeEventArchive } from '@/modules/task-execution/composition/crewstationNodeEventArchive'
import { composeCrewStationTaskObjectSweep } from '@/modules/task-execution/composition/crewstationObjectSweep'
import { composeCrewStationIntentScratchRelease } from '@/modules/task-execution/composition/crewstationExecution'
import type { MaintenanceWorkerEffectsDescriptor } from '@/platform/background/maintenanceWorkerEffects'
import { closeOnFailure } from '@/platform/contracts/closing'
import { createCrewStationBusinessExecution } from '@/platform/crewstation/businessExecution'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import { createCrewStationObjectStorage } from '@/platform/crewstation/objectStorage'
import { createCrewStationPlatformApi } from '@/platform/crewstation/platformApi'
import { workerEntry } from '@/platform/execution/workerEntry'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'

/** Symbolic name the hosted Worker entry registers (see maintenanceWorkerEntry.ts). */
export const CREWSTATION_MAINTENANCE_EFFECTS_MODULE = 'aw:crewstation-maintenance'

// Same rule as the platform entry: a compiled binary opens a separately
// bundled Worker by its relative entry name (scripts/build-binary.ts lists it).
const HOSTED_MAINTENANCE_WORKER_ENTRY = workerEntry({
  compiled: './bootstrap/maintenanceWorkerEntry.ts',
  source: new URL('./maintenanceWorkerEntry.ts', import.meta.url),
})

/**
 * RFC-739: the families the worker takes from this module, each one it builds. A family that is not named would be built for
 * this machine by the worker graph, or be left out, and nothing would say so.
 */
const HOSTED_FAMILIES = {
  taskArchive: true,
  resourcePackageRecovery: true,
  pluginGenerationGc: true,
  scriptEnvironments: true,
  intentArtifactContent: true,
  intentScratch: true,
  workspaceMaintenance: true,
  databaseWrites: true,
  eventsArchive: true,
  databaseBackups: true,
  objectPublications: true,
  contentStore: true,
} as const satisfies Record<keyof HostedMaintenanceWorkerEffects, true>

/** Evaluated by the supervisor at each actual worker spawn, after main has
 * acquired execution authority. Only non-secret configuration crosses threads. */
export function composeCrewStationMaintenanceDescriptor(input: {
  readonly database: DatabaseConfig
  readonly generationId: string
  readonly fence: CrewStationMutationFence
}): MaintenanceWorkerEffectsDescriptor {
  return {
    moduleSpecifier: CREWSTATION_MAINTENANCE_EFFECTS_MODULE,
    exportName: 'createCrewStationMaintenanceEffects',
    workerEntry: HOSTED_MAINTENANCE_WORKER_ENTRY,
    capabilities: Object.keys(HOSTED_FAMILIES),
    get configurationJson() {
      return writeHostedMaintenanceConfiguration({
        database: input.database,
        generationId: input.generationId,
        fence: input.fence.current(),
      })
    },
  }
}

export const createCrewStationMaintenanceEffects: MaintenanceWorkerEffectsFactory = async (
  context,
) => {
  const configuration = readHostedMaintenanceConfiguration(context.configurationJson)
  const environment = readCrewStationObjectEnvironment(process.env, 'hosted maintenance')
  const runtime = createPostgresqlDatabaseRuntime({
    config: configuration.database,
    generationId: configuration.generationId,
  })
  return closeOnFailure(runtime, () => {
    const { fence, databaseWrites } = composeCrewStationMaintenanceWrites(
      createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
      configuration.fence,
    )
    const db = createPostgresqlDatabaseClient(runtime, {
      liveSchema: persistenceSchemaBinding,
      beforeWrite: databaseWrites.assertHeld,
    })
    const platform = createCrewStationPlatformApi({ baseUrl: environment.platformApiUrl })
    const api = createCrewStationBusinessExecution(platform)
    const objects = createCrewStationObjectStorage({ baseUrl: environment.objectsUrl, fence })
    const objectPublications = composeCrewStationObjectPublications({
      db,
      fence,
      objects,
      sealer: createSecretBoxFromKey(environment.secretKey),
    })
    const publications = objectPublications.publications
    const workspace = composeCrewStationWorkspaceOwner({
      taskPorts: composeRepositoryWorkspacePorts(db),
      db,
      api,
      fence,
      secretBox: createSecretBoxFromKey(environment.secretKey),
      installation: `${environment.project}/${environment.service}`,
      taskContractVersion: HOSTED_TASK_CONTRACT_VERSION,
      // The thread serves the parents that exist; which release they belong to is the daemon's business.
      capabilities: null,
    })
    const helper = workspace.commands
    const maintenanceExecution = composeCrewStationIntentScratchRelease({
      db,
      api,
      fence,
      helper,
      workspaces: workspace.workspaces,
    })
    // RFC-710: a Worker realm takes no materialization lease — its maintenance predicate below answers from the job's
    // admission snapshot — so the binding gets a table of its own that nothing writes.
    const workspaceEffects = workspace.bind(createMaterializingSpaces())
    const resources = composeCrewStationResourceArtifacts({
      db,
      fence,
      objects,
      publications,
      helper,
      locations: workspace.locations,
      openFile: workspace.openFile,
      retainedReferences: composeCrewStationIntentPluginRetention(db),
    })
    const reviews = composeCrewStationReviewArtifacts({ db, objects, publications })
    const eventsArchive = composeCrewStationNodeEventArchive({ db, objects, fence, publications })
    return {
      contentStore: createContentStore({
        db,
        exclusive: contentExclusive(context.appHome),
        policy: { inlineMaxBytes: 64 * 1024, externalKind: 'object' },
        transports: { object: createObjectContentTransport(objects) },
        objectPublicationEpoch: () => fence.current().epoch,
      }),
      // RFC-370 v3 V6: the one hosted object recovery/GC job, with every owner sweep.
      objectPublications: objectPublications.maintenance([
        composeCrewStationTaskObjectSweep({ db, fence, publications }),
        composeCrewStationReviewObjectSweep({ db, publications }),
        // §10 V16: code-review artifacts of deleted tasks.
        composeCrewStationCodeReviewObjectSweep({
          tasks: { existingTaskIds: (ids) => existingTaskIds(db, ids) },
          publications,
        }),
      ]),
      databaseBackups: composeCrewStationDatabaseBackups({
        contract: getLogicalSchemaContract(),
        schemaHistory: persistenceSchemaBinding.history,
        db,
        runtime,
        fence,
        objects,
        publications,
        installation: `${environment.project}/${environment.service}`,
        objectSpaceId: environment.objectSpaceId,
        secretKey: environment.secretKey,
        // RFC-717: the hosted archive's only member besides the database (Resource Catalog's workflow export).
        workflows: composeHostedWorkflowArchiveExport(),
      }).maintenance,
      ...resources.maintenance,
      databaseWrites,
      eventsArchive,
      // None: a hosted script installs its packages in its task's volume, and they go with the task.
      scriptEnvironments: { list: async () => [] },
      workspaceMaintenance: {
        filesystem: (isMaterializingTask) => ({
          ...workspaceEffects.workspaceMaintenanceFilesystem,
          isMaterializingTask,
        }),
        preparation: workspaceEffects.repositoryPreparationEffects,
        scratch: workspaceEffects.scratchWorkspaceEffects,
      },
      intentArtifactContent: composeCrewStationIntentArtifacts(resources.intent).artifactContent,
      intentScratch: composeCrewStationIntentScratchStore({
        db,
        remove: maintenanceExecution.removeIntentScratch,
      }),
      taskArchive: composeCrewStationTaskArchive({
        db,
        fence,
        objects,
        publications,
        helper,
        locations: workspace.locations,
        workspaces: workspace.workspaces,
        openFile: workspace.openFile,
        reviewFiles: reviews.archiveFiles,
        eventFiles: eventsArchive.files,
      }),
      dispose: () => runtime.close(),
    } satisfies HostedMaintenanceWorkerEffects & { readonly dispose: () => Promise<void> }
  })
}
