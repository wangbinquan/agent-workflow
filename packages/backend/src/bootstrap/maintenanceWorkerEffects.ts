// RFC-399 B2: business effect families are selected at the Worker composition root.
import type { ContentStore as ImportedContentStore } from '@/platform/content/contentStore'
import type {
  ScriptEnvironmentFiles,
  TaskArchiveContentBinding,
} from '@/modules/task-execution/public/types'
import type { IntentArtifactContentPort, IntentScratchStore } from '@/modules/intent/public/types'
import type { WorkspaceMaintenanceEffects } from '@/modules/source-control/public/types'
import type { PostgresqlDatabaseClientOptions } from '@/platform/persistence/postgresqlDatabaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { Logger } from '@/platform/logging/logger'
import type { EventsArchiveContent } from '@/platform/background/eventsArchiveContent'
import type { DatabaseBackupMaintenance } from '@/modules/system-operations/public/commands'
import type { HostedObjectPublicationMaintenance } from '@/platform/content/hostedObjectPublications'
import type {
  PluginGenerationFilesystemGcPort,
  ResourcePackageApplyArtifactRecoveryPort,
  ResourcePackageRecoveryEffectsFactory,
} from '@/modules/resource-catalog/public/types'

import {
  createMaintenanceWorkerEffectsSelector,
  effectMethods,
  effectPart,
  effectTexts,
  everyEffectCheck,
  openMaintenanceWorkerEffectsScope as openPlatformEffectsScope,
  type MaintenanceWorkerEffectsFactory as PlatformEffectsFactory,
  type MaintenanceWorkerEffectsScope,
} from '@/platform/background/maintenanceWorkerEffects'

export interface MaintenanceWorkerEffectsSelections {
  readonly contentStore?: ImportedContentStore
  /** RFC-370 v3 V6: the single hosted object recovery/GC job body. */
  readonly objectPublications?: HostedObjectPublicationMaintenance
  readonly databaseBackups?: DatabaseBackupMaintenance
  readonly eventsArchive?: EventsArchiveContent
  readonly databaseWrites?: {
    readonly assertHeld: NonNullable<PostgresqlDatabaseClientOptions['beforeWrite']>
  }
  readonly taskArchive?: TaskArchiveContentBinding
  readonly resourcePackageRecovery?: ResourcePackageApplyArtifactRecoveryPort
  readonly resourcePackageRecoveryContent?: ResourcePackageRecoveryEffectsFactory
  readonly pluginGenerationGc?: PluginGenerationFilesystemGcPort
  readonly scriptEnvironments?: ScriptEnvironmentFiles
  readonly intentArtifactContent?: IntentArtifactContentPort
  readonly intentScratch?: IntentScratchStore
  readonly workspaceMaintenance?: WorkspaceMaintenanceEffects
}

/** RFC-528: the families a standalone worker builds itself — the standalone profile has a constructor for each. */
export type StandaloneMaintenanceWorkerFamily =
  | 'contentStore'
  | 'taskArchive'
  | 'resourcePackageRecovery'
  | 'workspaceMaintenance'
  | 'pluginGenerationGc'
  | 'scriptEnvironments'
  | 'intentScratch'
  | 'intentArtifactContent'

/** RFC-528: the worker's own database client and app home, over which the standalone families are built. */
export interface MaintenanceWorkerScope {
  readonly db: PersistenceDb
  readonly appHome: string
  /** The resource-package recovery log, as each database adapter passes it (PostgreSQL: none). */
  readonly log?: Logger
}

/** RFC-528: the worker's one selection — every standalone family present; the hosted-only families as selected. */
export type MaintenanceWorkerEffects = Required<
  Pick<MaintenanceWorkerEffectsSelections, StandaloneMaintenanceWorkerFamily>
> &
  Pick<
    MaintenanceWorkerEffectsSelections,
    'databaseWrites' | 'eventsArchive' | 'databaseBackups' | 'objectPublications'
  >

/**
 * RFC-739: what a hosted worker's effects give — every family. One left out would be built for this machine by the worker
 * graph, and nothing would say so. The recovery content is the other way to state the resource-package recovery.
 */
export type HostedMaintenanceWorkerEffects = Required<
  Omit<MaintenanceWorkerEffectsSelections, 'resourcePackageRecoveryContent'>
>

/** RFC-528: the standalone profile's worker part (`bootstrap/standaloneMaintenanceWorker.ts`), one constructor per family. */
export type StandaloneMaintenanceWorkerEffects = {
  readonly [F in Exclude<StandaloneMaintenanceWorkerFamily, 'resourcePackageRecovery'>]: (
    scope: MaintenanceWorkerScope,
  ) => NonNullable<MaintenanceWorkerEffectsSelections[F]>
} & {
  /** A selected recovery-content effects factory stands in for the local file effects. */
  readonly resourcePackageRecovery: (
    scope: MaintenanceWorkerScope,
    recoveryEffectsFactory: MaintenanceWorkerEffectsSelections['resourcePackageRecoveryContent'],
  ) => NonNullable<MaintenanceWorkerEffectsSelections['resourcePackageRecovery']>
}

export type MaintenanceWorkerEffectsFactory =
  PlatformEffectsFactory<MaintenanceWorkerEffectsSelections>

/** What the worker calls on each family; an effect module that built a family without it is refused before any job runs. */
const selectEffects = createMaintenanceWorkerEffectsSelector<MaintenanceWorkerEffectsSelections>({
  families: {
    contentStore: effectMethods('put', 'read', 'release'),
    objectPublications: effectMethods('run'),
    databaseBackups: effectMethods('prune'),
    eventsArchive: effectMethods('recover', 'archive'),
    databaseWrites: effectMethods('assertHeld'),
    workspaceMaintenance: everyEffectCheck(
      effectMethods('filesystem'),
      effectPart('preparation', effectMethods('create'), 'preparation'),
      effectPart('scratch', effectMethods('prepare', 'restore', 'cleanup'), 'scratch'),
    ),
    intentScratch: effectMethods('staleTurnIds', 'remove'),
    intentArtifactContent: effectMethods(
      'pluginExists',
      'discardPlugin',
      'publishSkill',
      'discardSkill',
    ),
    taskArchive: everyEffectCheck(
      effectPart(
        'content',
        effectMethods(
          'resolve',
          'exists',
          'list',
          'createDirectory',
          'remove',
          'move',
          'appendText',
          'writeText',
          'restoreMovedDirectories',
          'releaseTaskStorage',
        ),
        null,
      ),
      effectPart('locations', effectTexts('archiveDir', 'runsDir', 'logsDir'), 'locations'),
    ),
    resourcePackageRecovery: effectMethods('rollForward', 'compensate'),
    resourcePackageRecoveryContent: effectMethods(
      'root',
      'live',
      'version',
      'staged',
      'candidate',
      'normalize',
      'parent',
      'storedReference',
      'assertManaged',
      'acquire',
    ),
    pluginGenerationGc: effectMethods('hasCandidates', 'collect'),
    scriptEnvironments: effectMethods('list'),
  },
  // The recovery itself, or the file effects it is built from: a worker gets one of them.
  notTogether: [['resourcePackageRecovery', 'resourcePackageRecoveryContent']],
})

export function openMaintenanceWorkerEffectsScope(
  input: Omit<
    Parameters<typeof openPlatformEffectsScope<MaintenanceWorkerEffectsSelections>>[0],
    'selectEffects'
  >,
): MaintenanceWorkerEffectsScope<MaintenanceWorkerEffectsSelections> {
  return openPlatformEffectsScope({ ...input, selectEffects })
}
