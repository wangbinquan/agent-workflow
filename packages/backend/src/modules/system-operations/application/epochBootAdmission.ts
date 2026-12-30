// RFC-532 — a standalone daemon's boot admission of its local epoch installation (until RFC-532 the daemon's start ran
// this itself when the deployment had no database installation). RFC-715: a due restore operation (staged, or
// interrupted) is driven FIRST — before the installation is classified — because a half-restored PostgreSQL target
// without a pointer classifies as an epoch-1 source and would start the automatic upgrade (research M12), and a
// restore must never be followed by a preparation that installs a fresh schema into its emptied target (M8). Then the
// automatic upgrade. The decisions are this module's epoch policy (domain); the composition hands in the effects —
// the restore step, reading the installation facts, the upgrade child, re-reading the configuration and the log.
// RFC-749: an installation this release does not take is refused before any of it, so nothing in its folder changes; only a
// restore that was begun goes first, because until it has ended the folder does not say what the installation is. One it takes
// is in use: with a floor nothing is converted, and what another release left open of a switch is not taken up either.
import type { DatabaseConfig } from '@agent-workflow/shared'
import type { Logger } from '@/platform/logging/logger'
import { autoUpgradeTrigger } from '../domain/epochSwitch/autoUpgrade'
import {
  classifyEpochInstallation,
  epochInstallationGuidance,
} from '../domain/epochSwitch/classification'
import {
  installationRefusal,
  sourceVersionUnsupported,
  type UpgradeFacts,
  type UpgradeFloor,
} from '../domain/epochSwitch/upgradeFloor'
import type { RestoreOperationsApplication } from './restoreOperations'

export interface EpochBootConfiguration {
  readonly database: DatabaseConfig
  readonly autoEpochMigration?: boolean
}

export interface LocalEpochBootAdmissionEffects {
  readonly appHome: string
  /** Null: every installation is taken, and one of the previous format is converted. */
  readonly upgradeFloor: UpgradeFloor | null
  /**
   * RFC-716: sweep the stale temporaries of every backup writer and of a restore (daemon lock held), first — before
   * the restore step takes its safety copies.
   */
  sweepBackupTemporaries?(): void
  /** The installation facts for the configured database. */
  readFacts(database: DatabaseConfig): Promise<UpgradeFacts>
  /** The automatic upgrade (the standalone profile runs this binary's CLI in a child). */
  runAutoUpgrade(): Promise<void>
  /** Re-read after the upgrade, which may rewrite the database settings. */
  readConfiguration(): EpochBootConfiguration | Promise<EpochBootConfiguration>
  /** RFC-715: drive a due restore operation (or refuse to start while one is unverified). */
  applyDueRestore(): ReturnType<RestoreOperationsApplication['applyDue']>
  /** The log the completed upgrade's receipt and restrictions go to. */
  upgradeLog(): Pick<Logger, 'info' | 'warn'>
}

/** Bring the local installation to one this release can serve, or throw the operator's guidance. */
export async function admitLocalEpochInstallation(
  effects: LocalEpochBootAdmissionEffects,
  config: EpochBootConfiguration,
): Promise<void> {
  const refuseUnsupported = (facts: UpgradeFacts) => {
    const refusal =
      effects.upgradeFloor &&
      installationRefusal(effects.upgradeFloor, {
        home: effects.appHome,
        facts,
        endsUpgrades: config.autoEpochMigration !== false,
      })
    if (refusal) throw sourceVersionUnsupported(refusal)
  }
  let facts = await effects.readFacts(config.database)
  const restoreBegun = facts.openRestore !== null
  if (!restoreBegun) refuseUnsupported(facts)
  effects.sweepBackupTemporaries?.()
  const restored = await effects.applyDueRestore()
  if (restoreBegun || restored !== 'none') {
    facts = await effects.readFacts(config.database)
    refuseUnsupported(facts)
  }
  if (effects.upgradeFloor === null) facts = await convertWhereNeeded(effects, config, facts)
  reportCompletedUpgrade(effects, facts)
}

/** Without a floor: the automatic upgrade, or what the operator has to do instead. */
async function convertWhereNeeded(
  effects: LocalEpochBootAdmissionEffects,
  config: EpochBootConfiguration,
  found: UpgradeFacts,
): Promise<UpgradeFacts> {
  let current = config
  let facts = found
  let installation = classifyEpochInstallation(facts)
  const trigger = autoUpgradeTrigger({
    facts,
    installation,
    standalone: true,
    enabled: current.autoEpochMigration !== false,
  })
  if (trigger.kind === 'refuse') throw new Error(trigger.guidance ?? trigger.reason)
  if (trigger.kind === 'start' || trigger.kind === 'resume') {
    await effects.runAutoUpgrade()
    current = await effects.readConfiguration()
    facts = await effects.readFacts(current.database)
    installation = classifyEpochInstallation(facts)
    if (
      installation.kind !== 'epoch2' ||
      (facts.autoUpgradeSessions ?? []).some((s) => s.unfinished)
    )
      throw new Error(
        'Automatic upgrade exited without a verified epoch-2 installation and completed session. Run agent-workflow db migration status.',
      )
  }
  const guidance = epochInstallationGuidance(installation, current.autoEpochMigration !== false)
  if (guidance !== null) throw new Error(guidance)
  return facts
}

function reportCompletedUpgrade(effects: LocalEpochBootAdmissionEffects, facts: UpgradeFacts) {
  const latest = facts.autoUpgradeSessions?.at(-1)
  if (latest?.outcome !== 'completed') return
  const receipt = latest.records.at(-1)?.data.receipt as Record<string, unknown> | undefined
  if (!receipt) return
  const upgradeLog = effects.upgradeLog()
  upgradeLog.info('automatic upgrade receipt', receipt)
  if (Array.isArray(receipt.restrictions))
    for (const restriction of receipt.restrictions)
      upgradeLog.warn(`restriction: ${JSON.stringify(restriction)}`)
}
