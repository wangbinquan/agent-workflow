// RFC-739: one round of the automatic upgrade, from its lock to its end. What it is made of — the lock, the configuration
// file, the disk, the watch over the old database — is handed in; the order is decided here.
import type { SourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import { errorCode, errorText } from '@/platform/errors/errorText'
import type { AutoUpgradeConclusion } from '../../domain/epochSwitch/autoUpgrade'
import {
  checkHomeConfig,
  environmentRefusalConclusion,
  homeConfigRefusal,
  lockOutOfSpaceRefusal,
  unloadableConfigRefusal,
  type EnvironmentRefusal,
  type HomeConfigObservation,
} from '../../domain/epochSwitch/environmentPrecheck'
import type { AutoUpgradeEnvironmentPort, SessionLockPort } from '../ports/epochSwitch'

export interface AutomaticUpgradeRound<Configuration> {
  readonly configuration: Configuration
  readonly sourceWatch: SourceWatch
  readonly homeConfigRefusal: EnvironmentRefusal | null
}

export interface AutomaticUpgradeSessionDependencies<Configuration> {
  readonly appHome: string
  readonly configPath: string
  readonly lock: SessionLockPort
  readonly environment: Pick<AutoUpgradeEnvironmentPort, 'availableBytes'>
  openSourceWatch(): SourceWatch
  readConfigFile(path: string): HomeConfigObservation
  loadConfiguration(path: string): Configuration
  checkpoint(name: string): Promise<void>
  /** The upgrade itself, with the configuration as this round read it. */
  upgrade(round: AutomaticUpgradeRound<Configuration>): Promise<AutoUpgradeConclusion>
}

export async function runAutomaticUpgradeSession<Configuration>(
  deps: AutomaticUpgradeSessionDependencies<Configuration>,
): Promise<AutoUpgradeConclusion> {
  const { appHome, configPath, lock } = deps
  // Publish active.json / validate delegation before configuration, classification or DB work.
  try {
    await lock.acquire()
  } catch (error) {
    // RFC-626 §3.5: the lock file is the first thing an upgrade writes, so on a disk without
    // any free space this is where it fails. That is reported as the lack of space it is,
    // like the other refusals of the environment; nothing has been recorded.
    const refusal = lockOutOfSpaceRefusal({
      code: errorCode(error),
      error: errorText(error),
      availableBytes: await deps.environment.availableBytes(appHome),
      directory: appHome,
    })
    if (!refusal) throw error
    return environmentRefusalConclusion(refusal)
  }
  // RFC-626 §4.1: one watch for the whole session. Planning closes its source handle and the
  // execution step opens another; a connection that is closed and opened again reports a
  // data version that cannot be compared with the earlier one, so the session keeps it.
  const sourceWatch = deps.openSourceWatch()
  try {
    // RFC-626 §3.5: the configuration as the conversion would judge it. A file the conversion
    // would reject is reported in seconds and before anything is recorded, instead of in the
    // middle of the conversion — for a new session only, as every check before one: the
    // session judges it first (`homeConfigRefusal`). An installation that is already upgraded
    // and a session that resumes go on as long as the configuration loads (gate G4-5).
    const invalid = homeConfigRefusal(configPath, checkHomeConfig(deps.readConfigFile(configPath)))
    let configuration: Configuration
    try {
      configuration = deps.loadConfiguration(configPath)
    } catch (error) {
      // Nothing below can be assembled without the configuration, whatever the session.
      await deps.checkpoint('environment-refused')
      return environmentRefusalConclusion(
        invalid ?? unloadableConfigRefusal(configPath, errorText(error)),
      )
    }
    return await deps.upgrade({ configuration, sourceWatch, homeConfigRefusal: invalid })
  } finally {
    // The session is over however it ended: completed, refused or failed.
    try {
      sourceWatch.close()
    } finally {
      await lock.release()
    }
  }
}
