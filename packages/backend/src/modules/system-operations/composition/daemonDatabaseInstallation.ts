// RFC-532 — the deployment's database installation, as the daemon's boot asks it (RFC-294 design §9.3): before the
// daemon opens its secret box, bring the installation to one this release can serve (`admit`); then prepare the
// selected database (`prepare`). The standalone profile hands over the local installation — the epoch path the daemon
// used to run itself when the deployment had no installation; the hosted profile hands over the release's
// installation port, which the release Job already installed.
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import { createLogger } from '@/platform/logging/logger'
import {
  applyDueLocalRestoreOperation,
  sweepBackupTemporariesAtStart,
  type LocalRestoreDrivers,
} from '../composition'
import {
  admitLocalEpochInstallation,
  type EpochBootConfiguration,
} from '../application/epochBootAdmission'
import { upgradeFloorOf } from '../domain/epochSwitch/upgradeFloor'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import { readEpochBootFactsForConfig } from '../infrastructure/epochSwitch/bootAdmission'
import {
  prepareDaemonDatabaseProviderForBoot,
  type DaemonDatabaseBootPreparation,
  type DaemonDatabaseInstallationPort,
  type PreparedDaemonDatabase,
} from './daemonDatabase'

/** The upgrade runs in a child of the daemon: the process that serves never loads the converter. */
export { runAutoUpgradeChild } from '../infrastructure/local/autoUpgradeChild'

export interface DaemonDatabaseAdmissionInput {
  /** The configuration the daemon has read at this point of its boot. */
  readonly config: EpochBootConfiguration
  /** Re-read after an automatic upgrade, which may rewrite the database settings. */
  readonly configuration: { read(): EpochBootConfiguration | Promise<EpochBootConfiguration> }
  readonly contract: LogicalSchemaContract
  /** RFC-549: the binary's schema history (a staged restore is applied against it, and it carries the floor). */
  readonly schemaHistory: SchemaHistoryRuntime
}

export interface DaemonDatabaseInstallation {
  /** Before the daemon opens its secret box: bring the installation to one this release can serve. */
  admit(input: DaemonDatabaseAdmissionInput): Promise<void>
  /** Prepare the selected database for the daemon's boot. */
  prepare(input: DaemonDatabaseBootPreparation): Promise<PreparedDaemonDatabase>
}

/**
 * Standalone: the local epoch installation path (application `admitLocalEpochInstallation`: a due restore operation
 * first (RFC-715), then the automatic upgrade, in a child the profile hands over — it runs this binary's CLI) and the
 * local file preparation. Assembly only: the decisions live in the application.
 */
export function composeLocalDaemonDatabaseInstallation(input: {
  readonly appHome: string
  readonly runAutoUpgrade: () => Promise<void>
  /** RFC-715: the restore step's owner participants and live schema (bootstrap binds them). */
  readonly restore: LocalRestoreDrivers
}): DaemonDatabaseInstallation {
  return Object.freeze({
    admit: ({ config, configuration, contract, schemaHistory }: DaemonDatabaseAdmissionInput) =>
      admitLocalEpochInstallation(
        {
          appHome: input.appHome,
          upgradeFloor: upgradeFloorOf(schemaHistory),
          // RFC-716: the daemon holds its lock and serves nothing yet.
          sweepBackupTemporaries: () => sweepBackupTemporariesAtStart(input.appHome),
          readFacts: (database) =>
            readEpochBootFactsForConfig({ appHome: input.appHome, database }),
          runAutoUpgrade: input.runAutoUpgrade,
          readConfiguration: () => configuration.read(),
          applyDueRestore: () =>
            applyDueLocalRestoreOperation({
              appHome: input.appHome,
              contract,
              schemaHistory,
              databaseConfig: config.database,
              liveSchema: input.restore.liveSchema,
              normalization: input.restore.normalization,
              members: input.restore.members,
              artifactVerifier: input.restore.artifactVerifier,
            }),
          upgradeLog: () => createLogger('epoch-upgrade'),
        },
        config,
      ),
    prepare: (preparation: DaemonDatabaseBootPreparation) =>
      prepareDaemonDatabaseProviderForBoot({
        kind: 'file' as const,
        configuration: preparation.configuration,
        file: preparation.file,
      }),
  })
}

/** Hosted: the release Job installed the database, so there is nothing to admit; preparation reads its installation port. */
export function composeSelectedDaemonDatabaseInstallation(
  installation: DaemonDatabaseInstallationPort,
): DaemonDatabaseInstallation {
  return Object.freeze({
    admit: async (): Promise<void> => undefined,
    prepare: (preparation: DaemonDatabaseBootPreparation) =>
      prepareDaemonDatabaseProviderForBoot({
        kind: 'selected' as const,
        configuration: preparation.configuration,
        installation,
        file: preparation.file,
      }),
  })
}
