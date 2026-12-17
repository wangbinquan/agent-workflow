// RFC-715 — the restore operation journal: `<appHome>/restore-operations/<operationId>/`.
//
//   operation.json      the operation, rewritten by compare-and-swap (temp file, fsync, rename, directory fsync —
//                       the epoch-switch file primitives, `../epochSwitch/fileJournal.ts`)
//   artifact.tar.gz     the backup, copied in at acceptance (a staged upload is released after it)
//   work/               extraction, staged config / skills, the replaced config / skills (`previous/`)
//
// Acceptance is atomic: the archive copy and the initial journal are written into `.tmp-<pid>-<nonce>/`, which is then
// renamed to the operation directory; a kill in between leaves only a temporary directory that the next boot removes
// (RFC-715 AC-5, research M5). Ended operations whose identity is requested again move to `.history/`.
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { acquireLock, isProcessAlive } from '@/platform/execution/local/daemonLock'
import { createSha256DigestBuilder } from '@/platform/contracts/hash'
import { createFileDigestInput } from '@/platform/persistence/migration/fileDigestInput'
import {
  isRestoreOperationId,
  newRestoreOperation,
  parseRestoreOperation,
  reviseRestoreOperation,
  RestoreOperationError,
  serializeRestoreOperation,
  type RestoreOperation,
  type RestoreProvider,
} from '../../domain/restoreOperation'
import type {
  RestoreArtifactFacts,
  RestoreOperationJournal,
} from '../../application/ports/restoreOperations'
import { flushEpochFile, syncEpochDirectory, writeEpochFile } from '../epochSwitch/fileJournal'

const OPERATION_FILE = 'operation.json'
const ARTIFACT_FILE = 'artifact.tar.gz'
const LEGACY_SQLITE = '.restore-pending'
const LEGACY_POSTGRESQL = '.restore-pending-postgresql'
/** The provider each legacy directory was written for (its name says so). */
const LEGACY_SQLITE_PROVIDER: RestoreProvider = 'sqlite'
const LEGACY_POSTGRESQL_PROVIDER: RestoreProvider = 'postgresql'

export const restoreOperationsRoot = (appHome: string): string =>
  join(appHome, 'restore-operations')

/** `sha256:<hex>` and size of a file, read through one reused buffer. */
export async function restoreArtifactFacts(path: string): Promise<RestoreArtifactFacts> {
  const hash = createSha256DigestBuilder()
  await createFileDigestInput().update(hash, path)
  return { digest: `sha256:${hash.digestHex()}`, bytes: statSync(path).size }
}

// The legacy markers as their own binaries wrote them (`filePendingRestore.ts` / `postgresqlPendingRestore.ts`
// before RFC-715). The SQLite marker tolerated unknown keys; the PostgreSQL one was strict.
const LegacySqliteMarkerSchema = z.object({
  stagedTarball: z.string().min(1),
  noSafetyBackup: z.boolean().optional(),
  noMigrate: z.boolean().optional(),
  skipIntegrityCheck: z.boolean().optional(),
  requestedAt: z.number(),
})
const LegacyPostgresqlMarkerSchema = z
  .object({
    version: z.literal(1),
    provider: z.literal('postgresql'),
    operationId: z.string(),
    generationId: z.string(),
    stagedTarball: z.string().min(1),
    noSafetyBackup: z.boolean(),
    noMigrate: z.boolean(),
    skipIntegrityCheck: z.boolean(),
    requestedAt: z.number().int().nonnegative(),
  })
  .strict()

export function createFileRestoreOperationJournal(input: {
  readonly appHome: string
  /** RFC-398's test checkpoint, between the written temporary directory and its rename (AC-5). */
  readonly checkpoint?: (point: string) => Promise<void>
}): RestoreOperationJournal {
  const root = restoreOperationsRoot(input.appHome)
  const directory = (operationId: string) => {
    if (!isRestoreOperationId(operationId))
      throw new RestoreOperationError(
        'restore-operation-corrupt',
        `not a restore operation id: ${operationId}`,
      )
    return join(root, operationId)
  }
  const journalPath = (operationId: string) => join(directory(operationId), OPERATION_FILE)

  const read = (operationId: string): RestoreOperation | null => {
    const path = journalPath(operationId)
    if (!existsSync(path)) return null
    try {
      return parseRestoreOperation(readFileSync(path, 'utf8'))
    } catch (error) {
      // Name the file (implementation gate: the error carried only the schema output).
      if (error instanceof RestoreOperationError && error.code === 'restore-operation-corrupt')
        throw new RestoreOperationError('restore-operation-corrupt', `${path}: ${error.message}`)
      throw error
    }
  }

  const list = (): RestoreOperation[] => {
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isRestoreOperationId(entry.name))
      .flatMap((entry) => {
        const operation = read(entry.name)
        return operation === null ? [] : [operation]
      })
      .sort((a, b) => a.payload.times.acceptedAt - b.payload.times.acceptedAt)
  }

  const accept = async (
    operation: RestoreOperation,
    artifactPath: string,
  ): Promise<RestoreOperation | null> => {
    const target = directory(operation.payload.operationId)
    mkdirSync(root, { recursive: true })
    if (existsSync(target)) return null
    const temporary = join(root, `.tmp-${process.pid}-${crypto.randomUUID()}`)
    mkdirSync(temporary)
    try {
      const artifact = join(temporary, ARTIFACT_FILE)
      copyFileSync(artifactPath, artifact, constants.COPYFILE_FICLONE)
      flushEpochFile(artifact)
      writeEpochFile(
        join(temporary, OPERATION_FILE),
        Buffer.from(serializeRestoreOperation(operation)),
        false,
      )
      syncEpochDirectory(temporary)
      await input.checkpoint?.('restore-accept-temporary')
      try {
        renameSync(temporary, target)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST' || code === 'ENOTEMPTY') return null
        throw error
      }
      syncEpochDirectory(root)
      return read(operation.payload.operationId)
    } finally {
      if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true })
    }
  }

  const revise: RestoreOperationJournal['revise'] = (current, event, now) => {
    const operationId = current.payload.operationId
    const lock = acquireLock(join(directory(operationId), '.cas.lock'))
    try {
      const stored = read(operationId)
      if (
        stored === null ||
        stored.payload.revision !== current.payload.revision ||
        stored.digest !== current.digest
      )
        throw new RestoreOperationError(
          'restore-operation-stale-revision',
          `restore operation ${operationId} changed underneath (revision ${current.payload.revision})`,
        )
      const next = reviseRestoreOperation(stored, event, now)
      writeEpochFile(journalPath(operationId), Buffer.from(serializeRestoreOperation(next)), false)
      return read(operationId)!
    } finally {
      lock.release()
    }
  }

  const removeWorkFiles = (operationId: string, keep: readonly string[]) => {
    const base = directory(operationId)
    if (!keep.includes('artifact')) rmSync(join(base, ARTIFACT_FILE), { force: true })
    const work = join(base, 'work')
    if (!existsSync(work)) return
    for (const entry of readdirSync(work))
      if (!keep.includes(entry)) rmSync(join(work, entry), { recursive: true, force: true })
  }

  const quarantineLegacy = (name: string, reason: string, now: number): string | null => {
    const from = join(input.appHome, name)
    const to = `${from}.failed-${now}`
    try {
      renameSync(from, to)
      writeFileSync(join(to, 'error.txt'), `${reason}\n`, 'utf8')
      return to
    } catch {
      rmSync(from, { recursive: true, force: true })
      return null
    }
  }

  const journal: RestoreOperationJournal = {
    list,
    read,
    accept,
    revise,
    archive(operation) {
      const from = directory(operation.payload.operationId)
      if (!existsSync(from)) return
      const history = join(root, '.history')
      mkdirSync(history, { recursive: true })
      renameSync(
        from,
        join(
          history,
          `${operation.payload.operationId}-r${operation.payload.revision}-${Date.now()}`,
        ),
      )
      syncEpochDirectory(root)
    },
    artifactPath: (operationId) => join(directory(operationId), ARTIFACT_FILE),
    workDirectory(operationId) {
      const work = join(directory(operationId), 'work')
      mkdirSync(work, { recursive: true })
      return work
    },
    removeWorkFiles,
    hasAny() {
      if (existsSync(join(input.appHome, LEGACY_SQLITE))) return true
      if (existsSync(join(input.appHome, LEGACY_POSTGRESQL))) return true
      if (!existsSync(root)) return false
      return readdirSync(root, { withFileTypes: true }).some(
        (entry) =>
          entry.isDirectory() &&
          (entry.name.startsWith('.tmp-') ||
            (isRestoreOperationId(entry.name) &&
              (() => {
                const operation = read(entry.name)
                return (
                  operation !== null &&
                  (operation.payload.status === 'open' ||
                    (operation.payload.status === 'verified' &&
                      operation.payload.result?.cleaned === false))
                )
              })())),
      )
    },
    sweepTemporary() {
      if (!existsSync(root)) return 0
      let removed = 0
      for (const entry of readdirSync(root)) {
        const match = /^\.tmp-(\d+)-/.exec(entry)
        if (!match) continue
        const pid = Number(match[1])
        if (pid === process.pid || isProcessAlive(pid)) continue
        rmSync(join(root, entry), { recursive: true, force: true })
        removed++
      }
      return removed
    },
    async adoptLegacyPending({ binding, provider, digestOf, now, owner }) {
      const adopted: RestoreOperation[] = []
      // Markers not adopted, so the boot can say so (implementation gate: they were set aside silently).
      const setAside: { marker: string; reason: string; movedTo: string | null }[] = []
      const setMarkerAside = (marker: string, reason: string) => {
        setAside.push({ marker, reason, movedTo: quarantineLegacy(marker, reason, now) })
      }
      const dropUnreadable = (marker: string) => {
        rmSync(join(input.appHome, marker), { recursive: true, force: true })
        setAside.push({
          marker,
          reason: 'unreadable marker or missing backup (dropped)',
          movedTo: null,
        })
      }
      const adopt = async (
        name: string,
        marker: {
          readonly stagedTarball: string
          readonly options: RestoreOperation['payload']['options']
          readonly requestedAt: number
        },
      ) => {
        const facts = await digestOf(marker.stagedTarball)
        const operation = newRestoreOperation({
          mode: 'staged',
          provider,
          artifactDigest: facts.digest,
          artifactBytes: facts.bytes,
          boundGenerationId: binding.generationId,
          boundPointerDigest: binding.pointerDigest,
          options: marker.options,
          owner,
          now: marker.requestedAt,
        })
        const accepted =
          (await accept(operation, marker.stagedTarball)) ?? read(operation.payload.operationId)
        if (accepted !== null) adopted.push(accepted)
        rmSync(join(input.appHome, name), { recursive: true, force: true })
      }
      // SQLite: the marker names no generation. It was bound to the generation live when it was requested, so a
      // pointer activated after that request (a later restore, a provider move — research M13 / M14) makes it stale.
      const sqliteDirectory = join(input.appHome, LEGACY_SQLITE)
      if (existsSync(sqliteDirectory)) {
        const markerPath = join(sqliteDirectory, 'restore-pending.json')
        const parsed = existsSync(markerPath)
          ? LegacySqliteMarkerSchema.safeParse(
              (() => {
                try {
                  return JSON.parse(readFileSync(markerPath, 'utf8')) as unknown
                } catch {
                  return null
                }
              })(),
            )
          : null
        if (parsed === null || !parsed.success || !existsSync(parsed.data.stagedTarball))
          dropUnreadable(LEGACY_SQLITE)
        else if (
          provider !== LEGACY_SQLITE_PROVIDER ||
          (binding.provider !== null && binding.provider !== LEGACY_SQLITE_PROVIDER) ||
          (binding.activatedAt !== null && binding.activatedAt > parsed.data.requestedAt)
        )
          setMarkerAside(
            LEGACY_SQLITE,
            'not applied: the live database generation changed after this restore was staged',
          )
        // An epoch-1 installation (its database at the root, no epoch-2 pointer) is converted by the automatic
        // upgrade first; an adopted operation would stay open and refuse that upgrade (one physical operation at a
        // time). As before RFC-715, the marker is set aside and the backup is restored again after the upgrade.
        else if (binding.generationId === null && existsSync(join(input.appHome, 'db.sqlite')))
          setMarkerAside(
            LEGACY_SQLITE,
            'not applied: staged on an epoch-1 installation, which is upgraded first; restore the backup again after the upgrade (an epoch-1 backup: agent-workflow db migration restore-backup)',
          )
        else
          await adopt(LEGACY_SQLITE, {
            stagedTarball: parsed.data.stagedTarball,
            requestedAt: parsed.data.requestedAt,
            options: {
              noSafetyBackup: parsed.data.noSafetyBackup === true,
              noMigrate: parsed.data.noMigrate === true,
              skipIntegrityCheck: parsed.data.skipIntegrityCheck === true,
            },
          })
      }
      const postgresqlDirectory = join(input.appHome, LEGACY_POSTGRESQL)
      if (existsSync(postgresqlDirectory)) {
        const markerPath = join(postgresqlDirectory, 'restore-pending.json')
        const parsed = existsSync(markerPath)
          ? LegacyPostgresqlMarkerSchema.safeParse(
              (() => {
                try {
                  return JSON.parse(readFileSync(markerPath, 'utf8')) as unknown
                } catch {
                  return null
                }
              })(),
            )
          : null
        if (parsed === null || !parsed.success || !existsSync(parsed.data.stagedTarball))
          dropUnreadable(LEGACY_POSTGRESQL)
        else if (
          provider !== LEGACY_POSTGRESQL_PROVIDER ||
          parsed.data.generationId !== binding.generationId
        )
          setMarkerAside(
            LEGACY_POSTGRESQL,
            'not applied: the live database generation changed after this restore was staged',
          )
        else
          await adopt(LEGACY_POSTGRESQL, {
            stagedTarball: parsed.data.stagedTarball,
            requestedAt: parsed.data.requestedAt,
            options: {
              noSafetyBackup: parsed.data.noSafetyBackup,
              noMigrate: parsed.data.noMigrate,
              skipIntegrityCheck: parsed.data.skipIntegrityCheck,
            },
          })
      }
      return { adopted, setAside }
    },
  }
  return Object.freeze(journal)
}

/** The legacy quarantine directories (`.restore-pending[-postgresql].failed-<ms>/`), newest first. */
export function listLegacyFailedRestores(appHome: string): ReadonlyArray<{
  readonly dir: string
  readonly failedAt: number | null
  readonly error: string | null
}> {
  let entries: string[]
  try {
    entries = readdirSync(appHome)
  } catch {
    return []
  }
  return entries
    .flatMap((name) => {
      const match = /^\.restore-pending(?:-postgresql)?\.failed-(.*)$/.exec(name)
      if (!match) return []
      const dir = join(appHome, name)
      let error: string | null = null
      try {
        error = readFileSync(join(dir, 'error.txt'), 'utf8').trim()
      } catch {
        error = null
      }
      const failedAt = Number(match[1])
      return [{ dir, failedAt: Number.isFinite(failedAt) ? failedAt : null, error }]
    })
    .sort((a, b) => (b.failedAt ?? 0) - (a.failedAt ?? 0))
}
