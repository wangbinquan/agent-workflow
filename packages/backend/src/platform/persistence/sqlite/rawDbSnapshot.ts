// RFC-213 — raw, corruption-tolerant DB snapshot.
//
// This is the safety-net copy used where the portable backup CANNOT run:
//   - pre-restore  (the current DB may be the corrupt one being restored away
//                   from; VACUUM INTO throws SQLITE_CORRUPT on it),
//   - pre-migration (the portable export SELECTs columns the NEW binary
//                    declares but the OLD unmigrated DB lacks → `no such column`).
//
// It NEVER opens the DB for a schema-shaped query and NEVER VACUUMs: it does a
// best-effort WAL checkpoint (skipped silently if the DB won't open) and then a
// pure BYTE copy of db.sqlite (+ -wal/-shm when present). A byte copy is immune
// to SQLITE_CORRUPT and preserves even a broken file for forensics.
//
// Design gate (design/RFC-213-disaster-recovery/design.md §3.1) mandated this
// split from the VACUUM INTO backup (healthy DB only).
//
// RFC-716: this file only ASSEMBLES the raw payload (manifest v1 and the original members, unchanged so that older
// binaries restore it — the downgrade path, research P9) into a directory it is given. The archive, its read-back, its
// receipt and its publication under the final name belong to System Operations' backup publication.

import { cpSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sqliteRawDbSnapshotMechanisms } from '@/platform/persistence/sqlite/rawDbSnapshotMechanisms'
import { copyTreePreservingLinks } from '@/platform/persistence/treeCopy'
import { createLogger } from '@/platform/logging/logger'
import {
  type BackupKind,
  type BackupManifestV1,
  type MigrationIdentity,
  currentAppVersion,
  writeManifest,
} from '@/platform/persistence/sqlite/systemBackupManifest'

const log = createLogger('rawDbSnapshot')

export interface RawDbPayloadOptions {
  /** The (empty) directory that becomes the archive's root. */
  readonly root: string
  readonly kind: BackupKind
  /** The installation home (its `skills/` rides with the database: RFC-223 PR-5). */
  readonly appHome: string
  readonly dbPath: string
  readonly createdAt: number
  /** Best-effort `wal_checkpoint(TRUNCATE)` before the copy. Default true; a corrupt/locked DB just skips it. */
  readonly checkpoint?: boolean
}

export interface RawDbPayload {
  /** Which of the sqlite files and the skills tree were present + copied. */
  readonly copied: { db: boolean; wal: boolean; shm: boolean; skills: boolean }
  /** Whether the best-effort checkpoint actually ran (false = DB unreadable). */
  readonly checkpointed: boolean
  /** `quick_check` of the complete copy (`unchecked`: no checkpoint, so the copy was not opened). */
  readonly integrity: 'ok' | 'failed' | 'unchecked'
  readonly integrityErrors: readonly string[]
  readonly identity: MigrationIdentity
  readonly manifest: BackupManifestV1
  /** The copied database file's size and modification time before the copy. */
  readonly source: { readonly sizeBytes: number; readonly mtimeMs: number } | null
}

/**
 * Byte-copy the sqlite DB (+ WAL/SHM) and `skills/` into `root` with a v1 manifest. Corruption-tolerant: never throws
 * on a bad DB (only on I/O failure).
 */
export function assembleRawDbPayload(options: RawDbPayloadOptions): RawDbPayload {
  const dbPath = options.dbPath
  const root = options.root
  mkdirSync(root, { recursive: true })

  // Best-effort checkpoint: fold WAL frames into the main file so a copy of
  // db.sqlite alone is self-contained. Silently skipped on a DB we can't open.
  let checkpointed = false
  if (options.checkpoint !== false) {
    checkpointed = sqliteRawDbSnapshotMechanisms.checkpoint(dbPath)
  }

  // Read migration identity BEFORE copy (best-effort; null on corrupt).
  const identity = sqliteRawDbSnapshotMechanisms.readMigrationIdentity(dbPath) ?? {
    lastHash: null,
    lastCreatedAt: null,
  }

  const copied = { db: false, wal: false, shm: false, skills: false }
  let source: RawDbPayload['source'] = null
  if (existsSync(dbPath)) {
    const before = statSync(dbPath)
    source = { sizeBytes: before.size, mtimeMs: before.mtimeMs }
    cpSync(dbPath, join(root, 'db.sqlite'))
    copied.db = true
    // Impl-gate P2-19 (AC-2): verify the copy — a torn / zero-byte copy
    // silently defeats the whole safety net exactly when it matters.
    const srcSize = statSync(dbPath).size
    const copySize = statSync(join(root, 'db.sqlite')).size
    if (copySize !== srcSize || copySize === 0) {
      throw new Error(`raw db copy verification failed (src=${srcSize}B copy=${copySize}B)`)
    }
  }
  // -wal / -shm may or may not exist depending on checkpoint success and
  // whether the daemon closed cleanly. Copy whatever is there.
  if (existsSync(`${dbPath}-wal`)) {
    cpSync(`${dbPath}-wal`, join(root, 'db.sqlite-wal'))
    copied.wal = true
  }
  if (existsSync(`${dbPath}-shm`)) {
    cpSync(`${dbPath}-shm`, join(root, 'db.sqlite-shm'))
    copied.shm = true
  }
  // Check the complete copy, including any WAL/SHM files, before archiving.
  let integrity: RawDbPayload['integrity'] = 'unchecked'
  let integrityErrors: readonly string[] = []
  if (copied.db && checkpointed) {
    const chk = sqliteRawDbSnapshotMechanisms.quickCheck(join(root, 'db.sqlite'), copied.wal)
    integrity = chk.ok ? 'ok' : 'failed'
    integrityErrors = chk.errors.slice(0, 3)
    if (!chk.ok) {
      log.warn('raw db copy fails quick_check (copying anyway — may be the point)', {
        errors: integrityErrors,
      })
    }
  }
  // RFC-223 PR-5: DB paths and skills/ are one migration generation. Once
  // 0116 renames skills/{name} to skills/{id}, a DB-only pre-migration
  // snapshot can no longer restore an old binary-readable state.
  // RFC-717: a byte copy that keeps symbolic links verbatim (a relative link used to become an absolute one).
  const skillsRoot = join(options.appHome, 'skills')
  if (existsSync(skillsRoot)) {
    copyTreePreservingLinks(skillsRoot, join(root, 'skills'))
    copied.skills = true
  }

  const manifest: BackupManifestV1 = {
    manifestVersion: 1,
    kind: options.kind,
    createdAt: options.createdAt,
    appVersion: currentAppVersion(),
    includesWorktrees: false,
    migration: identity,
  }
  writeManifest(root, manifest)
  return { copied, checkpointed, integrity, integrityErrors, identity, manifest, source }
}
