// RFC-739: everything a database switch works with in the job the platform starts for it: two databases it was given the
// addresses of, a journal that is a table in the target, and the platform itself for everything that must outlive the job.
import { closeOnFailure } from '@/platform/contracts/closing'
import type { Stated } from '@/platform/contracts/stated'
import { createPackagedSourceManifest } from '@/platform/persistence/migration/freeze/sqliteSourceManifest'
import { createEpochSwitchApplication } from '../application/epochSwitch/application'
import type {
  HostedEpochJobContract,
  HostedEpochJobHandle,
} from '../application/epochSwitch/hostedJob'
import type { EpochSwitchDependencies } from '../application/epochSwitch/session'
import type { ConversionPort } from '../application/ports/epochSwitch'
import type { EpochSwitchMaterial } from '../infrastructure/epochSwitch/switchMaterial'
import type { HostedSwitchPlatform } from '../infrastructure/crewstation/epochSwitchControl'
import {
  HOSTED_SWITCH_CANDIDATE,
  hostedContentRoot,
  hostedFreezeAcknowledgement,
  hostedInstallation,
  hostedSourceKey,
  hostedSourceRetention,
} from '../infrastructure/crewstation/epochSwitchInstallation'
import {
  createNextHostedTarget,
  createOwnTargetJudge,
  openHostedJournal,
} from '../infrastructure/crewstation/epochSwitchTargets'
import { createEpochBackupAdapter } from '../infrastructure/epochSwitch/backupAdapter'
import { createContentInventoryAdapter } from '../infrastructure/epochSwitch/contentInventoryAdapter'
import {
  createConversionSteps,
  createReleaseConversion,
} from '../infrastructure/epochSwitch/conversionSteps'
import { createHostedEpochActivation } from '../infrastructure/epochSwitch/hostedActivation'
import { createHostedEpochFreeze } from '../infrastructure/epochSwitch/hostedFreeze'
import { createHostedReferenceCache } from '../infrastructure/epochSwitch/metaJournal'
import { createOldBackups } from '../infrastructure/epochSwitch/oldBackups'
import { createExternalTargets } from '../infrastructure/epochSwitch/externalTargets'
import {
  createCapacityMeasurement,
  createEpochSourceAccess,
  type SourceManifestLoader,
} from '../infrastructure/epochSwitch/sourceAccess'
import { epochSourceArchiveInput } from '../infrastructure/epochSwitch/sourceArchive'
import {
  HOSTED_SOURCE_PROFILE,
  HOSTED_TARGET_PROFILE,
  openHostedJobDatabases,
} from '../infrastructure/epochSwitch/switchDatabases'
import { createTargetCatalogs } from '../infrastructure/epochSwitch/targetCatalogs'
import {
  createTargetEvidence,
  hostedSqliteTarget,
} from '../infrastructure/epochSwitch/targetEvidence'
import { createTargetGenerationPort } from '../infrastructure/epochSwitch/targetGeneration'

export interface HostedEpochSwitchOptions extends Stated<
  Pick<EpochSwitchDependencies, 'progress'>
> {
  readonly platform: HostedSwitchPlatform
  readonly testSeams?: {
    /** The structures a source is compared with, instead of the released ones: a fixture has structures of its own. */
    readonly sourceManifest?: SourceManifestLoader
    /** Stops the switch at one of its steps. */
    readonly faults?: EpochSwitchDependencies['faults']
  }
}

export async function composeHostedEpochSwitch(
  material: EpochSwitchMaterial,
  contract: HostedEpochJobContract,
  options: HostedEpochSwitchOptions,
): Promise<HostedEpochJobHandle> {
  const { dependencies, close } = await composeHostedEpochSwitchDependencies(
    material,
    contract,
    options,
  )
  return { application: createEpochSwitchApplication(dependencies), close }
}

/** What the switch of a job works with; the job closes its two databases when it is through. */
export async function composeHostedEpochSwitchDependencies(
  material: EpochSwitchMaterial,
  contract: HostedEpochJobContract,
  options: HostedEpochSwitchOptions,
): Promise<{
  readonly dependencies: Stated<EpochSwitchDependencies>
  readonly close: () => Promise<void>
}> {
  const { operationId, scratchRoot, env } = contract
  const { platform, testSeams } = options
  const source = { kind: 'postgresql-database', profileRef: HOSTED_SOURCE_PROFILE } as const
  const databases = await openHostedJobDatabases({
    generationId: contract.sourceGenerationId,
    env,
  })
  return closeOnFailure(databases, async () => {
    const catalogs = createTargetCatalogs({ artifacts: material.postgresqlCatalogs, databases })
    const targets = createExternalTargets({
      databases,
      catalogs,
      source,
      judge: createOwnTargetJudge({ connection: databases.connection, operationId }),
    })
    const journal = await openHostedJournal({
      databases,
      artifacts: platform.artifacts,
      scratchRoot,
      checkOwnTarget: () =>
        targets.preflight({
          provider: 'postgresql',
          location: { kind: 'postgresql-target', profileRef: HOSTED_TARGET_PROFILE },
          sourceFingerprint: null,
        }),
    })
    const sourceFor = createEpochSourceAccess({
      databases,
      catalogs,
      packagedManifest: createPackagedSourceManifest(),
      compiledStructures: (operation) => createHostedReferenceCache(journal, operation),
      manifest: testSeams?.sourceManifest ?? null,
      watch: null,
    })
    const target = createTargetGenerationPort({
      appHome: scratchRoot,
      registry: material.schema,
      head: material.schemaHistory.head(),
      catalogCache: catalogs.cache,
      receiptStorage: 'artifact-port',
      postgresql: targets,
    })
    const content = createContentInventoryAdapter({ objects: platform.objects, handOver: false })
    const dependencies: Stated<EpochSwitchDependencies> = {
      journal,
      source: sourceFor(),
      sourceFor,
      target,
      backup: createEpochBackupAdapter({ artifacts: () => journal.artifacts(operationId) }),
      nextTargetLocation: createNextHostedTarget({ env, target }),
      targetEvidence: createTargetEvidence({ databases, sqliteTarget: hostedSqliteTarget }),
      postgresqlArchive: async (frozen) =>
        epochSourceArchiveInput(frozen, {
          retained: null,
          bornOnPostgresql: platform.sourceBornOnPostgresql,
        }),
      content,
      progress: options.progress,
      measureCapacity: createCapacityMeasurement(databases),
      ...createReleaseConversion(material),
      conversion: {
        bootUpgradeEnvironment: material.bootUpgradeEnvironment({
          hostedKey: hostedSourceKey(env),
          installationRoot: null,
        }),
        ...createConversionSteps(material),
        // Two passes are all a job makes (`direct` below).
        prepare: undefined,
        references: undefined,
      } satisfies Stated<ConversionPort>,
      activation: createHostedEpochActivation(platform.control),
      quiesce: createHostedEpochFreeze({
        acknowledgement: hostedFreezeAcknowledgement(contract),
        verify: platform.verifyFreeze,
      }),
      retention: hostedSourceRetention,
      installation: hostedInstallation,
      defaultContentRoot: hostedContentRoot(scratchRoot, operationId),
      candidateBuild: HOSTED_SWITCH_CANDIDATE,
      newOperationId: () => operationId,
      ...createOldBackups({ download: platform.downloadBackup }),
      faults: testSeams?.faults,
      // The switch in one pass, and the session and the records around it, are those of an installation on its own machine.
      direct: false,
      reclaim: undefined,
      approveActualPlan: undefined,
      sessionLock: undefined,
      autoUpgradeCheckpoint: undefined,
      autoUpgradeRecords: undefined,
      retainedDatabases: undefined,
      // So are a home directory with files of its own to restore, and other physical operations on it.
      physicalOperations: undefined,
      restoreFiles: undefined,
      // An operator's word that a table is empty is taken on an installation only.
      resolveEmptyTables: undefined,
      // None of the actions of a job asks where a row came from.
      trace: undefined,
      now: undefined,
      ownerId: undefined,
      acceptanceProbes: undefined,
    }
    return { dependencies, close: databases.close }
  })
}
