// Cross-platform same-object checks for no-follow reads and for the files and
// directories this process created: the opened handle must still name the object
// described before open.
//
// POSIX and NTFS both answer that from dev/ino. The functions return a reasoned
// verdict and take an explicit platform so both branches remain testable on every
// host; the `...ForHost` wrappers below pass the running one.

export type FileTrustFailure =
  /** Not a regular file (directory, fifo, socket, device). */
  | 'not-regular-file'
  /** Not a real directory. */
  | 'not-directory'
  /** The opened object is not the one that was described before opening. */
  | 'identity-changed'
  /**
   * The filesystem gave nothing that can PROVE the property. Callers must treat
   * it as a hard failure; it exists so the reason is legible instead of
   * masquerading as a changed object.
   */
  | 'platform-unsupported'

export type FileTrustVerdict = { trusted: true } | { trusted: false; reason: FileTrustFailure }

const TRUSTED: FileTrustVerdict = { trusted: true }
const deny = (reason: FileTrustFailure): FileTrustVerdict => ({ trusted: false, reason })

/**
 * The minimal identity pair for comparing filesystem objects across checks.
 */
export interface FileIdentity {
  // `number | bigint` because some callers use Node's `bigint: true` stat
  // variant. Comparison is by value, so mixing the two
  // representations of the SAME identity would be a false mismatch — callers
  // must not compare a bigint stat against a number stat, and in practice
  // never do: both operands always come from the same stat call style.
  dev: number | bigint
  ino: number | bigint
}

/** The subset of `fs.Stats` these assertions read. */
export interface TrustStats extends FileIdentity {
  isFile: () => boolean
  isDirectory: () => boolean
  isSymbolicLink: () => boolean
}

/**
 * True when `fs.Stats.mode` says who may read a file on this platform.
 *
 * POSIX keeps that in the permission bits. Windows keeps it in the DACL, which
 * `fs.Stats` does not carry: `stat` answers a synthesized 0o666 there whatever
 * the ACL says, so `doctor` names the ACL instead of checking a mode.
 */
export function statMetadataIsAuthoritative(platform: NodeJS.Platform): boolean {
  return platform !== 'win32'
}

/**
 * RFC-254 T40a — file IDENTITY is authoritative wherever the filesystem
 * actually supplies it, which now includes win32.
 *
 * POSIX carries identity as `dev`/`ino`. Windows carries the SAME fact as
 * `VolumeSerialNumber`/`FileIndex`, and Bun populates `fs.Stats.dev`/`ino` from
 * `GetFileInformationByHandle` with exactly those — MEASURED on Bun 1.3.14 /
 * Windows 11 to be non-zero, stable across stats, distinct per file, and equal
 * between an open handle's `fstat` and the path's `lstat` (the precise TOCTOU
 * pair this check needs). `ino` is 0 only on filesystems that supply no index
 * (FAT, some network shares).
 *
 * The FileIndex-reuse-after-delete window is identical to POSIX inode reuse —
 * the same guarantee, not a weaker one.
 *
 * Fail closed when the index is absent: a `0` pair means the filesystem gave
 * no identity, and two "0" objects must NOT be treated as the same file.
 *
 * Size is deliberately NOT part of this. Callers own their own equality or
 * ceiling policy; folding either one in here would silently change the other.
 */
export function assertSameFileIdentity(
  before: FileIdentity,
  opened: TrustStats,
  platform: NodeJS.Platform,
): FileTrustVerdict {
  if (!opened.isFile()) return deny('not-regular-file')
  if (platform === 'win32' && (BigInt(opened.ino) === 0n || BigInt(before.ino) === 0n)) {
    // Filesystem supplied no file index (FAT / some network shares): cannot
    // prove identity, so fail closed rather than match another indexless object.
    return deny('platform-unsupported')
  }
  if (opened.dev !== before.dev || opened.ino !== before.ino) return deny('identity-changed')
  return TRUSTED
}

/** Same-object identity check for directory cleanup ownership. */
export function assertSameDirectoryIdentity(
  before: FileIdentity,
  opened: TrustStats,
  platform: NodeJS.Platform,
): FileTrustVerdict {
  if (!opened.isDirectory() || opened.isSymbolicLink()) return deny('not-directory')
  if (platform === 'win32' && (BigInt(opened.ino) === 0n || BigInt(before.ino) === 0n)) {
    return deny('platform-unsupported')
  }
  if (opened.dev !== before.dev || opened.ino !== before.ino) return deny('identity-changed')
  return TRUSTED
}

// --- host-frozen wrappers ----------------------------------------------------

export function assertSameFileIdentityForHost(
  before: FileIdentity,
  opened: TrustStats,
): FileTrustVerdict {
  return assertSameFileIdentity(before, opened, process.platform)
}

export function assertSameDirectoryIdentityForHost(
  before: FileIdentity,
  opened: TrustStats,
): FileTrustVerdict {
  return assertSameDirectoryIdentity(before, opened, process.platform)
}
