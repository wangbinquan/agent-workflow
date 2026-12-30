// RFC-746 C2 — deletes the dependency environments of script nodes that no run uses any more.
//
// Scripts start while this runs, in another thread. So a directory is renamed first and its record is read again
// afterwards: a run that came before the rename has left its use in the record, and one that comes after it finds no
// directory and installs a new one. Reading first and renaming then would hand a run a directory that is about to go.
import { ulid } from 'ulid'
import { maintenancePieceFailure } from '@/platform/background/maintenancePieceFailure'
import type { MaintenancePieceFailure } from '@/platform/contracts/maintenanceJob'
import type { Logger } from '@/platform/logging/logger'
import {
  brokenEnvironmentExpired,
  environmentExpired,
  expiredDirectoryName,
  installationAbandoned,
  scriptEnvironmentEntry,
  type ScriptEnvironmentLimits,
} from '../domain/scriptEnvironments'
import type {
  ScriptEnvironmentDirectory,
  ScriptEnvironmentFiles,
  ScriptEnvironmentGcCommand,
  ScriptEnvironmentUse,
} from './ports/scriptEnvironments'

const DIRECTORIES_PER_SLICE = 10

/** What an earlier round could not delete comes last, so that it holds up nothing else. */
function leftoversLast(
  directories: readonly ScriptEnvironmentDirectory[],
): readonly ScriptEnvironmentDirectory[] {
  const leftover = (directory: ScriptEnvironmentDirectory) =>
    scriptEnvironmentEntry(directory.name)?.kind === 'expired'
  return [...directories.filter((one) => !leftover(one)), ...directories.filter(leftover)]
}

/** The environment out of every run's reach; null when it stays, or is gone already. */
async function takeAway(
  directory: ScriptEnvironmentDirectory,
  hash: string,
  limits: ScriptEnvironmentLimits,
): Promise<ScriptEnvironmentDirectory | null> {
  const before = await directory.record()
  if (before === null) {
    const changedAt = await directory.lastChangedAt()
    if (changedAt === null || !brokenEnvironmentExpired(changedAt, limits)) return null
  } else if (!environmentExpired(before.lastUsedAt, limits)) return null

  const taken = await directory.rename(expiredDirectoryName(hash, ulid()))
  if (taken === null) return null
  const after = await taken.record()
  if (after === null || environmentExpired(after.lastUsedAt, limits)) return taken
  // Used in between: back to its name. When a run has installed it again meanwhile, this copy is the spare one.
  return (await taken.rename(hash)) === null ? taken : null
}

export function createScriptEnvironmentGcCommand(ports: {
  readonly files: ScriptEnvironmentFiles
  readonly use: ScriptEnvironmentUse
  readonly log: Logger
}): ScriptEnvironmentGcCommand {
  const { files, use, log } = ports

  /** True when the directory was deleted; `stays` hears of one that had to go and is still there. */
  async function cleanUp(
    found: ScriptEnvironmentDirectory,
    limits: ScriptEnvironmentLimits,
    inUse: ReadonlySet<string>,
    stays: (path: string, error: unknown) => void,
  ): Promise<boolean> {
    const entry = scriptEnvironmentEntry(found.name)
    if (entry === null) return false
    if (entry.kind === 'installation' && !installationAbandoned(entry.startedAt, limits))
      return false
    if (entry.kind === 'environment' && inUse.has(entry.hash)) return false
    let directory = found
    try {
      if (entry.kind === 'environment') {
        const taken = await takeAway(found, entry.hash, limits)
        if (taken === null) return false
        directory = taken
      }
      const record = await directory.record()
      const contents =
        record === null
          ? {}
          : {
              packages: record.specs.join(', '),
              lastUsedAt: new Date(record.lastUsedAt).toISOString(),
            }
      await directory.remove()
      log.info('script environment removed', {
        language: directory.language,
        directory: directory.name,
        ...contents,
      })
      return true
    } catch (error) {
      log.warn('script environment not removed; the next cleanup tries again', {
        language: directory.language,
        directory: directory.name,
        error: error instanceof Error ? error.message : String(error),
      })
      stays(directory.path, error)
      return false
    }
  }

  return Object.freeze({
    async runSlice(limits: ScriptEnvironmentLimits) {
      // 0 days keeps everything, abandoned installations and leftovers included.
      if (limits.ttlDays === 0) return { removed: 0 }
      const directories = await files.list()
      if (directories.length === 0) return { removed: 0 }
      const inUse = await use.hashesInUse()
      let removed = 0
      let failure: MaintenancePieceFailure | undefined
      const stays = (path: string, error: unknown): void => {
        failure ??= maintenancePieceFailure(path, error)
      }
      for (const directory of leftoversLast(directories)) {
        if (removed === DIRECTORIES_PER_SLICE) break
        if (await cleanUp(directory, limits, inUse, stays)) removed += 1
      }
      return { removed, failure }
    },
  })
}
