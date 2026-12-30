// RFC-739: the offline database switch of this release: the assembly of system-operations with the conversion rules every
// module declares (`conversionRules.ts`). The entries load this file when a command or a job asks for it, never at their own
// start: nothing the daemon starts from may reach the converter. What a function needs of this installation it reads when it
// is called.
import {
  composeAutomaticEpochUpgrade,
  composeEpochMigrationCommand,
  composeHostedEpochJob,
  composeOlderMoveCommand,
  createAutoUpgradeSessionLock,
  createRestoreArtifactClassification,
  restoreHostedEpoch1Backup,
  runHostedEpochSwitchJob,
  verifyHostedEpochSwitch,
} from '@/modules/system-operations/composition/epochMigration'
import { Paths } from '@/platform/configuration/installationPaths'
import { composeEpochSwitchMaterial } from './conversionRules'

/** `db migration …`, and the restore of a backup of the previous format. */
export function composeSwitchCommand() {
  return composeEpochMigrationCommand(composeEpochSwitchMaterial(), {
    appHome: Paths.root,
    env: process.env,
  })
}

/** `db migration auto`: what `start` runs in a child of its own, and `migrate` before it does anything else. */
export function runAutomaticUpgrade(request: { readonly retry?: boolean }) {
  return composeAutomaticEpochUpgrade(composeEpochSwitchMaterial(), {
    appHome: Paths.root,
    env: process.env,
    createSessionLock: createAutoUpgradeSessionLock,
  })(request)
}

/** The end of a provider move that an older release began. */
export function composeLegacyFinalize() {
  return composeOlderMoveCommand(composeEpochSwitchMaterial(), {
    appHome: Paths.root,
    env: process.env,
  })
}

/** Which epoch a backup is from: one of the previous format is converted, not restored. */
export function classifyRestoreArtifact(
  request: Parameters<ReturnType<typeof createRestoreArtifactClassification>>[0],
) {
  return createRestoreArtifactClassification({
    material: composeEpochSwitchMaterial(),
    backupsDir: Paths.backupsDir,
  })(request)
}

/** The job CrewStation starts for a switch, for the restore of an old backup, and to check a switch that was made. */
export function composeHostedSwitchJob(env: Readonly<Record<string, string | undefined>>) {
  const entry = () => composeHostedEpochJob(composeEpochSwitchMaterial(), env)
  return {
    run: async () => runHostedEpochSwitchJob(env, entry()),
    restore: async () => restoreHostedEpoch1Backup(env, entry()),
    verify: async () => verifyHostedEpochSwitch(env, entry()),
  }
}
