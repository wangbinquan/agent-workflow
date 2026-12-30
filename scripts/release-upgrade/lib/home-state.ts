// RFC-749: what "the database and its content were not changed" is measured with, by the release
// tools and by the tests of the program. One list of exceptions, so that neither grows a lenient one.
import { readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from './io'

/** Every file of a home by the digest of its bytes. */
export type HomeState = Readonly<Record<string, string>>

/**
 * What a program may write although it refuses the home, and what these tools keep there
 * themselves. A `-shm` file is the shared memory of whoever has the database open; a `-wal` file is
 * content and stays on the list.
 */
const notContent = (path: string): boolean =>
  path.startsWith('logs/') ||
  /^\.daemon\.(?:lock|info|control)$/.test(path) ||
  path.startsWith('release-upgrade-') ||
  path.endsWith('-shm')

export function homeState(home: string): HomeState {
  const files: [string, string][] = []
  const visit = (folder: string): void => {
    for (const entry of readdirSync(join(home, folder), { withFileTypes: true })) {
      const path = `${folder}${entry.name}`
      if (entry.isDirectory()) visit(`${path}/`)
      else if (!notContent(path))
        files.push([
          path,
          entry.isSymbolicLink()
            ? `link to ${readlinkSync(join(home, path))}`
            : sha256(readFileSync(join(home, path))),
        ])
    }
  }
  visit('')
  return Object.fromEntries(files.sort(([a], [b]) => (a < b ? -1 : 1)))
}

/** The files that are new, gone or different. */
export function changedFiles(before: HomeState, after: HomeState): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((path) => before[path] !== after[path])
    .sort()
}
