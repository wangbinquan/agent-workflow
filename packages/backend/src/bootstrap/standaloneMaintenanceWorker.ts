// RFC-528: the standalone profile's maintenance-worker part. A standalone worker has no effects descriptor, so it builds
// each family below over its own database client — the factories and arguments the worker graph used to fall back to.
// `bootstrap/standalone.ts` states the daemon's standalone selections; a worker thread does not load it.
import { join } from 'node:path'
import { createLocalRuntimeContent } from './contentRuntime'
import type { StandaloneMaintenanceWorkerEffects } from './maintenanceWorkerEffects'
import { composeRepositoryWorkspacePorts } from './repositoryWorkspacePorts'
import { createFileScriptEnvironments } from '@/modules/task-execution/composition/scriptEnvironmentGc'
import { createFileTaskArchiveContent } from '@/modules/task-execution/composition/taskArchiveMaintenance'
import { composeLocalResourcePackageArtifactRecovery } from '@/modules/resource-catalog/composition/resourcePackageMaintenance'
import { createPluginGenerationFilesystemGcPort } from '@/modules/resource-catalog/composition/pluginGenerationGc'
import {
  composeLocalRepositoryPreparationEffects,
  composeLocalScratchWorkspaceEffects,
} from '@/modules/source-control/composition/repositoryPreparation'
import { createNodeWorkspaceMaintenanceFilesystem } from '@/modules/source-control/composition'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { composeLocalIntentArtifactContent } from '@/modules/intent/composition/apply'
import { composeSkillArtifactCompensation } from '@/modules/resource-catalog/composition/intentApply'
import { composeLocalIntentScratch } from '@/modules/intent/composition/maintenance'

export const standaloneMaintenanceWorkerEffects: StandaloneMaintenanceWorkerEffects = Object.freeze(
  {
    contentStore: ({ db, appHome }) => createLocalRuntimeContent(db, appHome),
    taskArchive: () => ({ content: createFileTaskArchiveContent() }),
    resourcePackageRecovery: ({ db, appHome, log }, recoveryEffectsFactory) =>
      composeLocalResourcePackageArtifactRecovery({
        db,
        appHome,
        pluginsDir: join(appHome, 'plugins'),
        recoveryEffectsFactory,
        log,
      }),
    workspaceMaintenance: ({ db, appHome }) => {
      // The task ports are thin stores over the database client, as in the preparation the graph builds. RFC-710: a
      // Worker realm only compensates and takes no materialization lease (the job's admission snapshot protects), so the
      // effects get a table of their own that nothing writes.
      const preparationInput = {
        taskPorts: composeRepositoryWorkspacePorts(db),
        db,
        appHome,
        materializingSpaces: createMaterializingSpaces(),
      }
      return Object.freeze({
        scratch: composeLocalScratchWorkspaceEffects(preparationInput),
        preparation: composeLocalRepositoryPreparationEffects(preparationInput),
        // RFC-709: the call-graph index cache is the daemon profile's host state; a Worker realm never builds an index,
        // so its removals have nothing to invalidate (before, the call cleared the Worker realm's own empty table).
        filesystem: (isMaterializingTask: (taskId: string) => boolean) =>
          createNodeWorkspaceMaintenanceFilesystem({
            appHome,
            isMaterializingTask,
            invalidateWorkspacePath: () => undefined,
          }),
      })
    },
    pluginGenerationGc: ({ appHome }) =>
      createPluginGenerationFilesystemGcPort(join(appHome, 'plugins')),
    scriptEnvironments: ({ appHome }) => createFileScriptEnvironments(appHome),
    intentScratch: ({ appHome }) => composeLocalIntentScratch({ appHome }),
    // RFC-595: the artifact content takes Resource Catalog's skill artifact compensation from here, not from inside
    // Intent's composition.
    intentArtifactContent: ({ db, appHome }) =>
      composeLocalIntentArtifactContent({
        appHome,
        pluginsDir: join(appHome, 'plugins'),
        skillArtifacts: composeSkillArtifactCompensation(db),
      }),
  },
)
