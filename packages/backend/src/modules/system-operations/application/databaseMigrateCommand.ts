// RFC-739: `agent-workflow migrate`. The daemon applies what is pending at its own start; this command does it while no daemon
// runs, so that a migration that fails can be looked at. What it asks of the installation is handed in; the order is here.
import { closeAfter, type Closable } from '@/platform/contracts/closing'
import type { AutoUpgradeConclusion } from '../domain/epochSwitch/autoUpgrade'
import {
  classifyEpochInstallation,
  epochInstallationGuidance,
  type InstallationFacts,
} from '../domain/epochSwitch/classification'
import { SOURCE_VERSION_UNSUPPORTED, type UpgradeFloor } from '../domain/epochSwitch/upgradeFloor'
import type { EpochBootConfiguration } from './epochBootAdmission'

/** A database brought to the schema of this release. It is open; who asked for it closes it. */
export interface MigratedDatabase {
  readonly runtime: Closable
  /** What was done, in the words the command prints. */
  describeSchemaOutcome(): string
}

/**
 * Closes the database before it answers, also when it cannot say what was done. The command line ends right after, where a
 * handle left open does no harm; a test that runs the command in its own process removes the folder next, and Windows
 * refuses that while `db.sqlite` or its `-wal` is open (RFC-254 T31, `cli.test.ts`).
 */
export async function migrateDatabase(
  prepare: () => Promise<MigratedDatabase>,
): Promise<{ readonly output: string }> {
  const migrated = await prepare()
  return closeAfter(migrated.runtime, () => ({ output: migrated.describeSchemaOutcome() }))
}

export interface LocalMigrateEffects {
  /** Null: an installation of the previous format is converted. */
  readonly upgradeFloor: UpgradeFloor | null
  /** It takes the lock of its own session and looks at the installation only when it has it. */
  runAutomaticUpgrade(): Promise<AutoUpgradeConclusion>
  readConfiguration(): EpochBootConfiguration
  readFacts(database: EpochBootConfiguration['database']): Promise<InstallationFacts>
  prepare(): Promise<MigratedDatabase>
  /** What to tell the operator about a schema that is not the one its history says; null for every other failure. */
  driftGuidance(error: unknown): string | null
}

/** An installation of its own: the automatic upgrade first, then what is still pending for the schema of this release. */
export async function migrateLocalInstallation(
  effects: LocalMigrateEffects,
): Promise<{ readonly output: string }> {
  const upgrade = await effects.runAutomaticUpgrade()
  // What to do next is for a person to read, so it is not wrapped into the conclusion.
  if (upgrade.code === SOURCE_VERSION_UNSUPPORTED) throw new Error(upgrade.guidance.join('\n'))
  if (upgrade.exitCode !== 0) throw new Error(JSON.stringify(upgrade))
  // With a floor the installation has been judged by now, and there was nothing to convert.
  if (effects.upgradeFloor === null) await requireConverted(effects, upgrade)
  return migrateDatabase(async () => {
    try {
      return await effects.prepare()
    } catch (error) {
      const drift = effects.driftGuidance(error)
      if (drift) throw new Error(drift, { cause: error })
      throw error
    }
  })
}

async function requireConverted(
  effects: LocalMigrateEffects,
  upgrade: AutoUpgradeConclusion,
): Promise<void> {
  // Read only now: the upgrade may have written other database settings.
  const config = effects.readConfiguration()
  const facts = await effects.readFacts(config.database)
  const installation = classifyEpochInstallation(facts)
  if (
    upgrade.outcome === 'done' &&
    (installation.kind !== 'epoch2' ||
      (facts.autoUpgradeSessions ?? []).some((session) => session.unfinished))
  )
    throw new Error('automatic upgrade did not complete')
  const guidance = epochInstallationGuidance(installation, config.autoEpochMigration !== false)
  if (guidance) throw new Error(guidance)
}
