// RFC-395: the offline database switch as commands and jobs use it. The runtime boot never loads this file; it asks
// `application/epochBootAdmission.ts`. RFC-739: what a release brings to a switch arrives as one part
// (`EpochSwitchMaterial`).
import { join } from 'node:path'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import type { Stated } from '@/platform/contracts/stated'
import { writeRelayedLine, writeStderr, writeStderrWhileRead } from '@/platform/logging/stderrLine'
import { createSourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import { createMigrationProgressReporter } from '@/platform/persistence/migration/run/progress'
import { createEpochSwitchApplication } from '../application/epochSwitch/application'
import { autoUpgrade } from '../application/epochSwitch/autoUpgrade'
import {
  runAutomaticUpgradeSession,
  type AutomaticUpgradeRound,
} from '../application/epochSwitch/automaticSession'
import type { HostedEpochJobEntryDependencies } from '../application/epochSwitch/hostedJob'
import { refuseConversion, refuseOlderMove } from '../application/epochSwitch/refusal'
import { settleBeforeRestore } from '../application/epochSwitch/restore'
import type { EpochSwitchApplicationWithWithdrawal } from '../application/epochSwitch/session'
import { recordedEpochSwitchStatus } from '../application/epochSwitch/status'
import type {
  AutoUpgradeEnvironmentPort,
  LegacyMigrationFinalizePort,
  SessionLockPort,
} from '../application/ports/epochSwitch'
import { upgradeFloorOf } from '../domain/epochSwitch/upgradeFloor'
import type { EpochSwitchMaterial } from '../infrastructure/epochSwitch/switchMaterial'
import { createHostedSwitchPlatform } from '../infrastructure/crewstation/epochSwitchControl'
import { offersAutomaticUpgrade } from '../infrastructure/deploymentMode'
import {
  createAutoUpgradeRecords,
  recordProvisionedOnce,
} from '../infrastructure/epochSwitch/autoUpgradeRecords'
import {
  readInstallationRefusal,
  readLostPointerRefusal,
  readSwitchStanding,
} from '../infrastructure/epochSwitch/bootAdmission'
import { createLegacyMigrationFinalize } from '../infrastructure/epochSwitch/legacyMigrationFinalize'
import { settleEpochSwitchBeforePointerReplacement } from '../infrastructure/epochSwitch/pointerReplacement'
import {
  createAutoUpgradeEnvironment,
  readHomeConfigFile,
} from '../infrastructure/local/autoUpgradeEnvironment'
import {
  startSessionLockMonitor,
  type createAutoUpgradeSessionLock,
} from '../infrastructure/local/autoUpgradeSessionLock'
import {
  addAutoUpgradeTestFaults,
  autoUpgradeTestCheckpoint,
} from '../infrastructure/local/autoUpgradeTestHooks'
import { createUpgradeProvisioning } from '../infrastructure/local/epochSwitchInstallation'
import { createRestoreArtifactClassification } from '../infrastructure/local/restoreArtifactClassification'
import { createRestoreArtifactVerifier } from '../infrastructure/local/restoreArtifactVerification'
import type { AutoUpgradeConclusion } from '../public/types'
import { composeHostedEpochSwitch } from './hostedEpochSwitch'
import { composeLocalEpochSwitchDependencies } from './localEpochSwitch'

export type { EpochSwitchMaterial } from '../infrastructure/epochSwitch/switchMaterial'
export {
  restoreHostedEpoch1Backup,
  runHostedEpochSwitchJob,
  verifyHostedEpochSwitch,
} from '../application/epochSwitch/hostedJob'
export { createRestoreArtifactClassification }
export { createAutoUpgradeSessionLock } from '../infrastructure/local/autoUpgradeSessionLock'

type Environment = Readonly<Record<string, string | undefined>>
type Configuration = ReturnType<typeof loadConfig>

interface LocalInstallation {
  readonly appHome: string
  readonly env: Environment
}

/** `db migration …` on this machine. */
export function composeEpochMigrationCommand(
  material: EpochSwitchMaterial,
  input: LocalInstallation,
): EpochSwitchApplicationWithWithdrawal {
  const { appHome, env } = input
  const { schemaHistory } = material
  const config = loadConfig(join(appHome, 'config.json'))
  const switching = composeLocalEpochSwitchDependencies(material, {
    appHome,
    config,
    env,
    autoUpgradeRecords: createAutoUpgradeRecords(appHome),
    // RFC-398 §3.5: status lists the databases an automatic PostgreSQL session allocated.
    retainedDatabases: createUpgradeProvisioning({
      appHome,
      env,
      database: config.database,
      recordProvisioned: null,
    })?.retained,
    progress: createMigrationProgressReporter(writeStderr),
    automatic: null,
  })
  const application = settleBeforeRestore(createEpochSwitchApplication(switching), () =>
    settleEpochSwitchBeforePointerReplacement({ appHome, env, schemaHistory }),
  )
  const floor = upgradeFloorOf(schemaHistory)
  if (floor === null) return application
  const installation = { appHome, env, database: config.database, schemaHistory }
  const classify = createRestoreArtifactClassification({
    material,
    backupsDir: join(appHome, 'backups'),
  })
  return refuseConversion(application, {
    floor,
    journal: switching.journal,
    installation: (asker) => readInstallationRefusal({ ...installation, ...asker }),
    lostPointer: () => readLostPointerRefusal(installation),
    standing: (operation) => readSwitchStanding({ ...installation, floor }, operation),
    recorded: (operation) => recordedEpochSwitchStatus(switching, operation),
    async admitBackup(artifact) {
      await classify({
        artifact,
        operation: 'restore',
        skipIntegrityCheck: false,
        artifactVerifier: createRestoreArtifactVerifier(),
      })
    },
  })
}

/** `db migration finalize|status` for a provider move that a release of the previous format began. */
export function composeOlderMoveCommand(
  material: EpochSwitchMaterial,
  input: LocalInstallation,
): LegacyMigrationFinalizePort {
  const { appHome, env } = input
  const config = loadConfig(join(appHome, 'config.json'))
  return refuseOlderMove(createLegacyMigrationFinalize({ appHome, env }), () =>
    readInstallationRefusal({
      appHome,
      env,
      database: config.database,
      schemaHistory: material.schemaHistory,
      endsUpgrades: true,
    }),
  )
}

export interface AutomaticEpochUpgradeInput {
  readonly appHome: string
  readonly env: Environment
  /** Replaceable so tests can stand in for a disk on which the lock file cannot be written. */
  readonly createSessionLock: typeof createAutoUpgradeSessionLock
}

/** `db migration auto`: the automatic upgrade of this installation. `start` runs it as a child of its own. */
export function composeAutomaticEpochUpgrade(
  material: EpochSwitchMaterial,
  input: AutomaticEpochUpgradeInput,
): (request: { readonly retry?: boolean }) => Promise<AutoUpgradeConclusion> {
  const { appHome, env } = input
  const environment = createAutoUpgradeEnvironment()
  return (request) => {
    const lock = input.createSessionLock({
      appHome,
      startMonitor: startSessionLockMonitor,
      delegation: env.AGENT_WORKFLOW_EPOCH_LOCK_DELEGATION,
    })
    return runAutomaticUpgradeSession({
      appHome,
      configPath: join(appHome, 'config.json'),
      lock,
      environment,
      openSourceWatch: createSourceWatch,
      readConfigFile: readHomeConfigFile,
      loadConfiguration: loadConfig,
      checkpoint: autoUpgradeTestCheckpoint,
      upgrade: (round) =>
        autoUpgrade(
          composeUpgradeRound(material, { appHome, env, lock, environment }, round),
          request,
        ),
    })
  }
}

function composeUpgradeRound(
  material: EpochSwitchMaterial,
  session: {
    readonly appHome: string
    readonly env: Environment
    readonly lock: SessionLockPort
    readonly environment: AutoUpgradeEnvironmentPort
  },
  round: AutomaticUpgradeRound<Configuration>,
): Stated<Parameters<typeof autoUpgrade>[0]> {
  const { appHome, env, lock, environment } = session
  const { configuration } = round
  const records = createAutoUpgradeRecords(appHome)
  const provisioning = createUpgradeProvisioning({
    appHome,
    env,
    database: configuration.database,
    recordProvisioned: recordProvisionedOnce(records),
  })
  const epoch = composeLocalEpochSwitchDependencies(material, {
    appHome,
    config: configuration,
    env,
    autoUpgradeRecords: records,
    retainedDatabases: provisioning?.retained,
    progress: createMigrationProgressReporter(writeStderrWhileRead),
    automatic: {
      sessionLock: lock,
      sourceWatch: round.sourceWatch,
      checkpoint: autoUpgradeTestCheckpoint,
      nextTargetLocation: provisioning?.nextTargetLocation,
    },
  })
  addAutoUpgradeTestFaults(epoch, env)
  return {
    epoch,
    application: createEpochSwitchApplication(epoch),
    records,
    lock,
    legacy: createLegacyMigrationFinalize({ appHome, env }),
    installationRefusal: () =>
      readInstallationRefusal({
        appHome,
        env,
        database: configuration.database,
        schemaHistory: material.schemaHistory,
        endsUpgrades: configuration.autoEpochMigration !== false,
      }),
    converts: upgradeFloorOf(material.schemaHistory) === null,
    provisioning,
    environment,
    homeConfigRefusal: round.homeConfigRefusal,
    enabled: configuration.autoEpochMigration,
    standalone: offersAutomaticUpgrade(env),
    log: writeRelayedLine,
  }
}

/**
 * The job CrewStation starts for a database switch. Without its control URL nothing of the job is read, not even what it was
 * asked to do (U6).
 */
export function composeHostedEpochJob(
  material: EpochSwitchMaterial,
  env: Environment,
): HostedEpochJobEntryDependencies {
  const platformFor = createHostedSwitchPlatform(env)
  return {
    floor: upgradeFloorOf(material.schemaHistory),
    compose: (contract) =>
      composeHostedEpochSwitch(material, contract, {
        platform: platformFor(contract.operationId),
        progress: createMigrationProgressReporter(writeStderr),
      }),
  }
}
