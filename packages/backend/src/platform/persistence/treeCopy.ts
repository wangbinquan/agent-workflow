// RFC-717 — the neutral directory-tree copy every archive member copy uses (skills contributed to a backup, the raw and
// pre-restore-fs copies, the staged and swapped skills of a restore).
//
// Bun's `cpSync(src, dest, { recursive: true })` (like Node's) rewrites a RELATIVE symbolic link into an absolute path
// into the SOURCE tree (`rel-link -> SKILL.md` became `/<source home>/skills/<id>/files/SKILL.md`, measured on Bun
// 1.4.3): a skill restored into another home then pointed back into the old one, and a staged tree's links pointed into
// the restore operation's work directory, which its cleanup removes. `verbatimSymlinks` keeps every link exactly as it
// is (relative stays relative, absolute stays absolute, a dangling link stays dangling); files keep their bytes and
// modes and directories their modes, as before. A move (a rollback parking a worktree) is a rename, and across file
// systems the same copy followed by removing the source.
import { cpSync, lstatSync, renameSync, rmSync } from 'node:fs'

/** Copy the directory tree `source` to `destination` (which must not exist yet), keeping symbolic links verbatim. */
export function copyTreePreservingLinks(source: string, destination: string): void {
  cpSync(source, destination, { recursive: true, verbatimSymlinks: true })
}

/**
 * Move the directory tree `source` to `destination` (which must not exist yet). Across file systems (`EXDEV`: the
 * worktrees on another volume than the data directory) it copies the tree, links kept verbatim, and removes the
 * source. `rename` is the move itself (a test forces `EXDEV` through it).
 */
export function moveTreePreservingLinks(
  source: string,
  destination: string,
  rename: (from: string, to: string) => void = renameSync,
): void {
  try {
    rename(source, destination)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    copyTreePreservingLinks(source, destination)
    rmSync(source, { recursive: true, force: true })
  }
}

/** A directory that is not a symbolic link (false when the path is missing). */
export function isRealDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}
