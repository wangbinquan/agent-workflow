// RFC-745: puts one set of files into the schema-history directory, all of them or none.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { SchemaHistoryError } from './types'

export interface HistoryFile {
  readonly name: string
  readonly text: string
}
export interface HistoryFileOperations {
  /** Throws when the directory is already there. */
  readonly createDirectory: (path: string) => void
  readonly write: (path: string, text: string) => void
  readonly rename: (from: string, to: string) => void
  readonly remove: (path: string) => void
}
export const diskHistoryFiles: HistoryFileOperations = {
  createDirectory: (path) => void mkdirSync(path),
  write: (path, text) => writeFileSync(path, text, { flag: 'wx' }),
  rename: renameSync,
  remove: (path) => rmSync(path, { recursive: true, force: true }),
}

/** The names of the files a history directory holds; none when there is no such directory. */
export function historyFileNames(directory: string): readonly string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter((file) => file.endsWith('.json'))
    .sort()
}

/** Beside the history directory, never inside: the release build packs everything below that directory. */
function stagingDirectory(directory: string): string {
  const target = resolve(directory)
  return join(dirname(target), `.${basename(target)}.append-staging`)
}
function inProgress(staging: string): SchemaHistoryError {
  return new SchemaHistoryError(
    'append-in-progress',
    `${staging} exists: another run is active, or one was killed; see docs/dev-gotchas.md`,
  )
}
/**
 * The staging directory doubles as the lock: while it is there, no other run starts. It is made only once the files are ready,
 * so a run that is stopped while it derives them leaves nothing behind.
 */
export function assertNoHistoryWriteInProgress(directory: string): void {
  const staging = stagingDirectory(directory)
  if (existsSync(staging)) throw inProgress(staging)
}
/** For whoever holds the lock: another run may have finished since the history was read, and nothing derived includes it. */
function assertHistoryUnchanged(directory: string, derivedFrom: readonly string[]): void {
  const present = historyFileNames(directory)
  if (
    present.length === derivedFrom.length &&
    present.every((name, at) => name === derivedFrom[at])
  )
    return
  throw new SchemaHistoryError(
    'history-changed',
    `${directory} changed while this run was working, so nothing was written; run the command again`,
  )
}

/**
 * `derivedFrom` names the files of the history the new ones continue. Files are moved in the order given. Returns the written
 * paths.
 */
export function writeHistoryFiles(
  directory: string,
  derivedFrom: readonly string[],
  files: readonly HistoryFile[],
  operations: HistoryFileOperations,
): readonly string[] {
  assertNoHistoryWriteInProgress(directory)
  mkdirSync(directory, { recursive: true })
  const staging = stagingDirectory(directory)
  try {
    operations.createDirectory(staging)
  } catch (error) {
    // A second run can create it between the check above and here.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw inProgress(staging)
    throw error
  }
  const moved: string[] = []
  try {
    assertHistoryUnchanged(directory, derivedFrom)
    const taken = files.find((file) => existsSync(join(directory, file.name)))
    if (taken) throw new SchemaHistoryError('immutable-artifact', taken.name.split('.')[0]!)
    for (const file of files) operations.write(join(staging, file.name), file.text)
    for (const file of files) {
      const path = join(directory, file.name)
      operations.rename(join(staging, file.name), path)
      moved.push(path)
    }
  } catch (error) {
    for (const path of [...moved, staging])
      try {
        operations.remove(path)
      } catch {
        // Keep removing the rest; the caller sees the error that stopped the write.
      }
    throw error
  }
  operations.remove(staging)
  return moved
}
