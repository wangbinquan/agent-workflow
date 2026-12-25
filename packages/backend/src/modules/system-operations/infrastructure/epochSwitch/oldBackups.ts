// RFC-739: the files of an old backup, laid out for the switch that restores it.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  materializeOldEpochBackup,
  unpackOldEpochBackup,
} from '@/platform/persistence/migration/freeze/oldEpochBackup'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'

type OldBackups = Required<Pick<EpochSwitchDependencies, 'unpackBackup' | 'materializeBackup'>>

/**
 * A backup of an installation is a file on this machine and is unpacked where the operation asks (`download: null`). One that
 * lies with the platform is brought there first and unpacked into a folder beside it.
 */
export function createOldBackups(input: {
  readonly download: ((reference: string, destination: string) => Promise<string>) | null
}): OldBackups {
  const { download } = input
  return {
    async unpackBackup(artifact, destination, artifacts) {
      const unpacked = await unpackOldEpochBackup(
        download
          ? {
              artifact: await download(artifact, destination),
              destination: join(destination, 'unpacked'),
              artifacts,
            }
          : { artifact, destination, artifacts },
      )
      return {
        ...unpacked,
        runsSupplied: ['runs', 'logs', 'evidence'].some((name) =>
          existsSync(join(unpacked.root, name)),
        ),
      }
    },
    materializeBackup: (digest, artifacts) => materializeOldEpochBackup({ digest, artifacts }),
  }
}
