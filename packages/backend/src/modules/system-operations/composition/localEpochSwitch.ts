// RFC-739: everything a database switch works with on this machine. A file of its own: the tests of the converter supply their
// fixed inputs to what this returns (`tests/helpers/releaseUpgrade/upgrade.ts`), and leave the start entry and the commands be.
import { join } from 'node:path'
import type { Config } from '@agent-workflow/shared'
import type { Stated } from '@/platform/contracts/stated'
import type { SourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import { createInstallationSourceManifest } from '@/platform/persistence/migration/freeze/sqliteSourceManifest'
import type { EpochSwitchDependencies } from '../application/epochSwitch/session'
import type { ConversionPort, SessionLockPort } from '../application/ports/epochSwitch'
import type { EpochSwitchMaterial } from '../infrastructure/epochSwitch/switchMaterial'
import { readEpochBootFactsForConfig } from '../infrastructure/epochSwitch/bootAdmission'
import { createEpochBackupAdapter } from '../infrastructure/epochSwitch/backupAdapter'
import { createContentInventoryAdapter } from '../infrastructure/epochSwitch/contentInventoryAdapter'
import {
  createConversionSteps,
  createReleaseConversion,
  createSinglePassSteps,
} from '../infrastructure/epochSwitch/conversionSteps'
import { createEpochTrace } from '../infrastructure/epochSwitch/conversionTrace'
import { createFileEpochSwitchJournal } from '../infrastructure/epochSwitch/fileJournal'
import { createEpochInstallationProbe } from '../infrastructure/epochSwitch/installationProbe'
import { createOldBackups } from '../infrastructure/epochSwitch/oldBackups'
import { pruneEpochPlanContent } from '../infrastructure/epochSwitch/planContent'
import { createPointerEpochActivation } from '../infrastructure/epochSwitch/pointerActivation'
import { createExternalTargets } from '../infrastructure/epochSwitch/externalTargets'
import { createEpochRestoreFiles } from '../infrastructure/epochSwitch/restoreFiles'
import {
  createCapacityMeasurement,
  createEpochSourceAccess,
  createLocalReferenceCache,
  type SourceManifestLoader,
} from '../infrastructure/epochSwitch/sourceAccess'
import { createEpochSourceRetention } from '../infrastructure/epochSwitch/sourceRetention'
import { createInstallationDatabases } from '../infrastructure/epochSwitch/switchDatabases'
import { createTargetCatalogs } from '../infrastructure/epochSwitch/targetCatalogs'
import {
  createTargetEvidence,
  installationSqliteTarget,
} from '../infrastructure/epochSwitch/targetEvidence'
import { createTargetGenerationPort } from '../infrastructure/epochSwitch/targetGeneration'
import { createEmptyTableProof } from '../infrastructure/local/epochSwitchEmptyTables'
import {
  createBackupArtifactLookup,
  createGenerationState,
  createInstallationArchive,
  installationContentRoot,
  installationSource,
  switchCandidate,
} from '../infrastructure/local/epochSwitchInstallation'
import { createLocalEpochQuiesce } from '../infrastructure/local/epochSwitchQuiesce'
import { createFilePhysicalOperationsView } from '../infrastructure/local/filePhysicalOperationsView'

export interface LocalEpochSwitchOptions extends Stated<
  Pick<EpochSwitchDependencies, 'autoUpgradeRecords' | 'retainedDatabases' | 'progress'>
> {
  readonly appHome: string
  readonly config: Pick<Config, 'database'>
  readonly env: Readonly<Record<string, string | undefined>>
  /** RFC-626 §4.2: given by the automatic upgrade, and by it alone: the switch runs in one pass. Null: an operator runs it. */
  readonly automatic: {
    readonly sessionLock: SessionLockPort
    /** RFC-626 §4.1: the session opens it and closes it; every source handle only borrows it. */
    readonly sourceWatch: SourceWatch
    readonly checkpoint: NonNullable<EpochSwitchDependencies['autoUpgradeCheckpoint']>
    readonly nextTargetLocation: EpochSwitchDependencies['nextTargetLocation']
  } | null
  readonly testSeams?: {
    /** The structures a source is compared with, instead of the released ones: a fixture has structures of its own. */
    readonly sourceManifest: SourceManifestLoader
  }
}

export function composeLocalEpochSwitchDependencies(
  material: EpochSwitchMaterial,
  options: LocalEpochSwitchOptions,
): Stated<EpochSwitchDependencies> {
  const { appHome, env, automatic } = options
  const { database } = options.config
  const pointerPath = join(appHome, 'database-generation.json')
  const migrationsRoot = join(appHome, 'database-migrations')
  const source = installationSource(appHome, database)
  const databases = createInstallationDatabases({ config: database, env })
  const catalogs = createTargetCatalogs({ artifacts: material.postgresqlCatalogs, databases })
  const journal = createFileEpochSwitchJournal({
    root: migrationsRoot,
    prunePlanContent: async (root, references) => pruneEpochPlanContent(root, references),
  })
  const sourceFor = createEpochSourceAccess({
    databases,
    catalogs,
    packagedManifest: createInstallationSourceManifest(env),
    compiledStructures: (operationId) => createLocalReferenceCache(journal, operationId),
    manifest: options.testSeams?.sourceManifest ?? null,
    watch: automatic?.sourceWatch ?? null,
  })
  const targetEvidence = createTargetEvidence({
    databases,
    sqliteTarget: installationSqliteTarget(appHome),
  })
  const archive = (automatic: boolean) => createInstallationArchive({ appHome, env, automatic })
  // RFC-626 §4.4: in one pass the execution step takes the listing of the plan step as it is.
  const content = createContentInventoryAdapter({ objects: null, handOver: automatic !== null })
  const oldBackups = createOldBackups({ download: null })
  const defaultContentRoot = installationContentRoot(appHome)
  return {
    direct: automatic !== null,
    // RFC-626 §4.7: between its steps a single pass collects what the step before left behind.
    reclaim: automatic === null ? undefined : () => Bun.gc(true),
    // The session of the upgrade puts it in for the duration of its loop.
    approveActualPlan: undefined,
    sessionLock: automatic?.sessionLock,
    autoUpgradeCheckpoint: automatic?.checkpoint,
    nextTargetLocation: automatic?.nextTargetLocation,
    autoUpgradeRecords: options.autoUpgradeRecords,
    retainedDatabases: options.retainedDatabases,
    // RFC-715: an open restore operation refuses a new switch (`restore-backup` included).
    physicalOperations: createFilePhysicalOperationsView({ appHome, restores: true }),
    journal,
    source: sourceFor(),
    sourceFor,
    backup: createEpochBackupAdapter({ artifacts: createBackupArtifactLookup(journal) }),
    targetEvidence,
    postgresqlArchive: archive(automatic !== null),
    content,
    target: createTargetGenerationPort({
      receiptStorage: 'operation-root',
      appHome,
      registry: material.schema,
      head: material.schemaHistory.head(),
      catalogCache: catalogs.cache,
      postgresql: createExternalTargets({ databases, catalogs, source, judge: null }),
    }),
    ...createReleaseConversion(material),
    conversion: {
      bootUpgradeEnvironment: material.bootUpgradeEnvironment({
        installationRoot: appHome,
        hostedKey: null,
      }),
      ...createConversionSteps(material),
      ...createSinglePassSteps(material),
    } satisfies Stated<ConversionPort>,
    activation: createPointerEpochActivation({ pointerPath, journal }),
    quiesce: createLocalEpochQuiesce({
      sessionLock: automatic?.sessionLock,
      lockPath: join(appHome, '.daemon.lock'),
      controlPath: join(appHome, '.daemon.control'),
    }),
    retention: createEpochSourceRetention({ journal }),
    installation: createEpochInstallationProbe({
      sourceExists: async () =>
        (await readEpochBootFactsForConfig({ appHome, database, env })).sourceExists,
      pointerPath,
      migrationsRoot,
      provider: database.provider,
      source,
      journal,
      targetState: createGenerationState({ journal, targetEvidence }),
    }),
    defaultContentRoot,
    candidateBuild: switchCandidate(env, automatic !== null),
    progress: options.progress,
    ...oldBackups,
    restoreFiles: createEpochRestoreFiles({ appHome }),
    measureCapacity: createCapacityMeasurement(databases),
    resolveEmptyTables: createEmptyTableProof(databases),
    // A run that was converted had shown its archive, or had been told that there is none; whoever asks about it later is not
    // asked for that again.
    trace: createEpochTrace(material, {
      journal,
      defaultContentRoot,
      sourceFor,
      content,
      materializeBackup: oldBackups.materializeBackup,
      postgresqlArchive: archive(true),
    }),
    // What only a hosted job or a test decides.
    newOperationId: undefined,
    ownerId: undefined,
    now: undefined,
    faults: undefined,
    acceptanceProbes: undefined,
  }
}
