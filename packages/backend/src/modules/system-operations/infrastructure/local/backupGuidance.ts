// RFC-716 — what the operator is told about the local backups: the doctor line and the recovery candidates the
// corruption and schema-drift guidance print. Both read the receipt catalog (file based: it works before the database
// opens and on a corrupt database), never the archives' bytes. Only verified, restorable archives are recommended;
// receipt-less ones follow; forensic copies, configuration-only copies and damaged archives are listed apart and never
// named in "Recover with:" (research P2b, P12).
import { join } from 'node:path'
import {
  classifyBackupCatalogEntry,
  rankRecoveryCandidates,
  type BackupCatalogEntry,
} from '../../domain/backupOperation'
import { readBackupCatalogFacts } from './backupCatalog'
import { backupsDirectoryOf, readAttemptRecords, sweepBackupTemporaries } from './backupPublication'

const iso = (at: number) => new Date(at).toISOString()

export function localBackupCatalog(appHome: string): BackupCatalogEntry[] {
  return readBackupCatalogFacts(appHome).map(classifyBackupCatalogEntry)
}

/**
 * The doctor's `backups` line (informational: it never fails doctor): the counts by state, the newest verified archive
 * (else the newest one without a receipt), the total size; then the damaged ones, the last failed or interrupted
 * attempt and the stale temporaries.
 */
export function describeLocalBackups(appHome: string): string {
  const entries = localBackupCatalog(appHome)
  const attempts = readAttemptRecords(appHome, 1)
  const stale = sweepBackupTemporaries(appHome, { underDaemonLock: false, dryRun: true })
  const staleCount = stale.removed + stale.interrupted + stale.rolledForward
  const parts: string[] = []
  if (entries.length === 0) parts.push('none yet — create one with `agent-workflow backup`')
  else {
    const verified = entries.filter((entry) => entry.state === 'verified')
    const unreceipted = entries.filter((entry) => entry.state === 'unreceipted')
    const damaged = entries.filter((entry) => entry.state === 'damaged')
    const totalMb = (
      entries.reduce((sum, entry) => sum + entry.sizeBytes, 0) /
      1024 /
      1024
    ).toFixed(1)
    const ranked = rankRecoveryCandidates(entries)
    const newest =
      ranked.verified[0] !== undefined
        ? `newest verified ${iso(ranked.verified[0].createdAt)} (${ranked.verified[0].name})`
        : ranked.unreceipted[0] !== undefined
          ? `newest without receipt ${iso(ranked.unreceipted[0].createdAt)} (${ranked.unreceipted[0].name})`
          : 'no restorable backup'
    // Design gate N8: a verified configuration-only or forensic copy is not a backup to restore from.
    parts.push(
      `${verified.length} verified (${ranked.verified.length} restorable), ${unreceipted.length} without receipt, ${damaged.length} damaged, ${newest}, ${totalMb} MB total`,
    )
    if (damaged.length > 0) parts.push(`damaged: ${damaged.map((entry) => entry.name).join(', ')}`)
  }
  const last = attempts[0]
  if (last !== undefined)
    parts.push(
      `last ${last.outcome} attempt ${last.backupId} (${last.kind}, ${iso(last.endedAt)}): ${last.error.message}`,
    )
  if (staleCount > 0)
    parts.push(
      `${staleCount} stale temporar${staleCount === 1 ? 'y' : 'ies'} (${(stale.bytes / 1024 / 1024).toFixed(1)} MB; removed at the next start or backup)`,
    )
  return parts.join('; ')
}

/** The recovery candidates block of the guidance; `recommended` is the archive "Recover with:" names. */
export function recoveryCandidateLines(appHome: string): {
  readonly lines: string[]
  readonly recommended: string | null
} {
  const directory = backupsDirectoryOf(appHome)
  const ranked = rankRecoveryCandidates(localBackupCatalog(appHome))
  const lines: string[] = []
  const path = (entry: BackupCatalogEntry) => join(directory, entry.name)
  if (ranked.verified.length > 0) {
    lines.push('  Verified backups (newest first):')
    for (const entry of ranked.verified.slice(0, 5))
      lines.push(
        `    ${path(entry)}  (${entry.backupId}, verified ${iso(entry.verifiedAt ?? entry.createdAt)})`,
      )
  }
  if (ranked.unreceipted.length > 0) {
    lines.push(
      '  Backups without a receipt (made before RFC-716 or by an older binary; newest first):',
    )
    for (const entry of ranked.unreceipted.slice(0, 5)) lines.push(`    ${path(entry)}`)
  }
  if (ranked.notRestorable.length > 0) {
    lines.push('  Not restorable (never recommended):')
    for (const entry of ranked.notRestorable.slice(0, 5))
      lines.push(`    ${path(entry)} — ${entry.notRestorableReason}`)
  }
  return {
    lines,
    recommended: ranked.recommended === null ? null : path(ranked.recommended),
  }
}
