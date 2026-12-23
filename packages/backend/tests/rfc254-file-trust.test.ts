// RFC-254 T0a (D22) — cross-platform same-object checks.
//
// The design gate (P0-C) found this proof spelled inline as POSIX arithmetic
// across several files, where Windows would answer nonsense on a filesystem
// without a file index. These cases lock the contract that replaced it, and in
// particular that an unprovable platform reports a failure rather than skipping.
// They also lock where `mode` means anything: Node synthesizes it on Windows
// from the read-only attribute (a writable file reports 0o666 whatever its ACL).

import { describe, expect, test } from 'bun:test'
import {
  assertSameDirectoryIdentity,
  assertSameFileIdentity,
  statMetadataIsAuthoritative,
  type TrustStats,
} from '@/platform/execution/local/fileTrust'

function stats(overrides: Partial<TrustStats> = {}): TrustStats {
  return {
    isFile: () => overrides.isFile?.() ?? true,
    isDirectory: () => overrides.isDirectory?.() ?? false,
    isSymbolicLink: () => overrides.isSymbolicLink?.() ?? false,
    dev: overrides.dev ?? 1,
    ino: overrides.ino ?? 2,
  }
}

describe('RFC-254 file trust primitive', () => {
  test('only POSIX states file permissions in the stat mode', () => {
    expect(statMetadataIsAuthoritative('linux')).toBe(true)
    expect(statMetadataIsAuthoritative('darwin')).toBe(true)
    expect(statMetadataIsAuthoritative('win32')).toBe(false)
  })

  describe('assertSameFileIdentity', () => {
    test('accepts the same dev/ino', () => {
      expect(assertSameFileIdentity(stats(), stats(), 'linux')).toEqual({ trusted: true })
    })

    test('rejects a swapped inode or device', () => {
      expect(assertSameFileIdentity(stats(), stats({ ino: 999 }), 'linux')).toEqual({
        trusted: false,
        reason: 'identity-changed',
      })
      expect(assertSameFileIdentity(stats(), stats({ dev: 999 }), 'linux')).toEqual({
        trusted: false,
        reason: 'identity-changed',
      })
    })

    test('does NOT judge size — callers own that rule', () => {
      // Locked deliberately: callers apply their own size equality or ceiling.
      const described = { ...stats(), size: 10 }
      const grown = { ...stats(), size: 99 }
      expect(assertSameFileIdentity(described, grown, 'linux')).toEqual({ trusted: true })
    })

    // RFC-254 T40a: identity IS authoritative on win32 — Bun populates dev/ino
    // from GetFileInformationByHandle (VolumeSerialNumber + FileIndex), measured
    // reliable on NTFS, so the check compares the real index there.
    test('win32 accepts a matching nonzero dev/ino (authoritative via file index)', () => {
      expect(assertSameFileIdentity(stats(), stats(), 'win32')).toEqual({ trusted: true })
    })

    test('win32 rejects a swapped index just like POSIX', () => {
      expect(assertSameFileIdentity(stats(), stats({ ino: 999 }), 'win32')).toEqual({
        trusted: false,
        reason: 'identity-changed',
      })
    })

    test('win32 fails CLOSED when the filesystem supplied no index (0 = FAT / some shares)', () => {
      // Two indexless "0" objects must never be treated as the same file.
      expect(assertSameFileIdentity(stats({ ino: 0 }), stats({ ino: 0 }), 'win32')).toEqual({
        trusted: false,
        reason: 'platform-unsupported',
      })
      // A zero on either side is unprovable, even if the other side has an index.
      expect(assertSameFileIdentity(stats({ ino: 0 }), stats(), 'win32')).toEqual({
        trusted: false,
        reason: 'platform-unsupported',
      })
    })
  })

  describe('assertSameDirectoryIdentity', () => {
    const directory = (
      overrides: Partial<Pick<TrustStats, 'dev' | 'ino' | 'isSymbolicLink'>> = {},
    ): TrustStats => stats({ ...overrides, isFile: () => false, isDirectory: () => true })

    test('accepts the same real directory and rejects replacement or a link', () => {
      expect(assertSameDirectoryIdentity(directory(), directory(), 'linux')).toEqual({
        trusted: true,
      })
      expect(assertSameDirectoryIdentity(directory(), directory({ ino: 999 }), 'linux')).toEqual({
        trusted: false,
        reason: 'identity-changed',
      })
      expect(
        assertSameDirectoryIdentity(
          directory(),
          directory({ isSymbolicLink: () => true }),
          'linux',
        ),
      ).toEqual({ trusted: false, reason: 'not-directory' })
    })
  })

  describe('bigint stats (Node { bigint: true } variant)', () => {
    // Some callers stat with `bigint: true`. The typechecker found this when the
    // primitive first landed with number-only fields — a reminder that "same
    // shape" is not the same as "same representation".
    const big = (o: Partial<Record<'dev' | 'ino', bigint>> = {}): TrustStats => ({
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      dev: o.dev ?? 1n,
      ino: o.ino ?? 2n,
    })

    test('identity compares bigint pairs by value', () => {
      expect(assertSameFileIdentity(big(), big(), 'linux')).toEqual({ trusted: true })
      expect(assertSameFileIdentity(big(), big({ ino: 999n }), 'linux')).toEqual({
        trusted: false,
        reason: 'identity-changed',
      })
    })
  })
})
