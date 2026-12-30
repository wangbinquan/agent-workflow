// RFC-739: what `migrate` and the check of a restored database are made of, for an installation of its own and for a hosted
// release. The order of their steps is in `application/{databaseMigrateCommand,hostedDatabaseCommands}.ts`.
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  migrateLocalInstallation,
  type LocalMigrateEffects,
} from '../application/databaseMigrateCommand'
import {
  migrateHostedDatabase,
  verifyRestoredHostedDatabase,
  type HostedMigrateEffects,
} from '../application/hostedDatabaseCommands'
import type { RestoreNormalizationParticipant } from '../application/ports/restoreNormalization'
import { upgradeFloorOf } from '../domain/epochSwitch/upgradeFloor'
import { verifyCrewStationDatabaseRestore } from '../infrastructure/crewstation/crewstationDatabaseRestore'
import {
  createCrewStationDatabaseConfiguration,
  prepareCrewStationDatabase,
} from '../infrastructure/crewstation/deploymentDatabase'
import { readCrewStationDatabaseEnvironment } from '../infrastructure/crewstation/deploymentEnvironment'
import { readEpochBootFactsForConfig } from '../infrastructure/epochSwitch/bootAdmission'
import { createFileDatabaseConfiguration } from '../infrastructure/local/fileDatabaseConfiguration'
import { schemaDriftGuidance } from '../infrastructure/local/schemaDriftGuidance'
import { composeCrewStationMigrationInstallation } from './crewstationDeployment'
import { prepareManualDatabaseMigration } from './manualDatabaseMigration'

/** The schema of this release: what it says, and the tables the database's client is built with. */
interface ReleaseSchema {
  readonly contract: LogicalSchemaContract
  readonly liveSchema: RuntimeSchemaBinding
}

/** `migrate` on an installation of its own. */
export function composeLocalMigrateCommand(
  input: ReleaseSchema & Pick<LocalMigrateEffects, 'runAutomaticUpgrade'>,
) {
  return () =>
    migrateLocalInstallation({
      upgradeFloor: upgradeFloorOf(input.liveSchema.history),
      runAutomaticUpgrade: input.runAutomaticUpgrade,
      readConfiguration: () => loadConfig(Paths.config),
      readFacts: (database) => readEpochBootFactsForConfig({ appHome: Paths.root, database }),
      prepare: () =>
        prepareManualDatabaseMigration(input.contract, input.liveSchema, {
          kind: 'file',
          configuration: createFileDatabaseConfiguration(Paths.config),
        }),
      driftGuidance: schemaDriftGuidance,
    })
}

/** `migrate` and `verify-database-restore` on CrewStation: both work on the database the platform names in the environment. */
export function composeHostedDatabaseCommands(
  input: ReleaseSchema &
    Pick<HostedMigrateEffects, 'loadSwitchJob'> & {
      readonly env: Readonly<Record<string, string | undefined>>
      /** What the owning modules put in order in a restored database. */
      readonly normalization: readonly RestoreNormalizationParticipant[]
    },
) {
  const { contract, liveSchema, env, normalization } = input
  return Object.freeze({
    migrate: () =>
      migrateHostedDatabase(env, {
        loadSwitchJob: input.loadSwitchJob,
        prepare: async () =>
          prepareManualDatabaseMigration(contract, liveSchema, {
            kind: 'selected',
            configuration: createCrewStationDatabaseConfiguration(env),
            installation: composeCrewStationMigrationInstallation(
              contract,
              liveSchema,
              readCrewStationDatabaseEnvironment(env),
              env,
              normalization,
            ),
          }),
      }),
    async verifyRestore() {
      const environment = readCrewStationDatabaseEnvironment(env)
      return verifyRestoredHostedDatabase({
        openDatabase: () =>
          prepareCrewStationDatabase({ contract, liveSchema, environment, env, schema: 'verify' }),
        verifyRestore: () =>
          verifyCrewStationDatabaseRestore({
            contract,
            environment,
            env,
            // RFC-718: the receipt is derived from facts: the owners the restore Job binds must have normalized the database.
            requiredNormalization: normalization.map((participant) => participant.name),
          }),
      })
    },
  })
}
