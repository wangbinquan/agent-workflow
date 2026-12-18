// RFC-716 — neutral publication steps of a file written in a staging directory: durable bytes (fsync of the file and
// of its directory) and a NO-CLOBBER publication under a final name. `renameSync` replaces an existing name, so two
// writers that chose the same final name would silently lose one archive; a hard link fails with EEXIST instead. File
// systems without hard links (some network and FAT volumes) fall back to "check, then rename" — the attempt id in the
// staging name keeps the window to two writers choosing the same millisecond.

import { closeSync, existsSync, fsyncSync, linkSync, openSync, renameSync } from 'node:fs'

/** fsync a file (Windows flushes through a write-capable handle; a read-only file there is left to the rename). */
export function fsyncFile(path: string, platform: NodeJS.Platform = process.platform): void {
  let fd: number
  try {
    fd = openSync(path, platform === 'win32' ? 'r+' : 'r')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) return
    throw error
  }
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** fsync a directory entry list (not supported on Windows: the rename / link that published the entry is final there). */
export function fsyncDirectory(path: string, platform: NodeJS.Platform = process.platform): void {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    fsyncSync(fd)
  } catch (error) {
    if (platform !== 'win32') throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Codes a file system answers when it has no hard links. */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'])

export type NoClobberOutcome = 'linked' | 'renamed' | 'exists'

/**
 * Publish `source` as `target` unless `target` exists. `linked`: both names now point at the bytes (the caller removes
 * the staging name after it has recorded the publication); `renamed`: the hard-link fallback moved the file; `exists`:
 * nothing changed — choose another name.
 */
export function publishNoClobber(
  source: string,
  target: string,
  link: (existing: string, created: string) => void = linkSync,
): NoClobberOutcome {
  try {
    link(source, target)
    return 'linked'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? ''
    if (code === 'EEXIST') return 'exists'
    if (!NO_HARD_LINKS.has(code)) throw error
    if (existsSync(target)) return 'exists'
    renameSync(source, target)
    return 'renamed'
  }
}
