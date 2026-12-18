// RFC-716 — the real-process kill matrix of the backup publication (design §3). Every case runs the shipped CLI from
// source in a private home (RFC-715's `restoreKillMatrix` helpers): a writer is stopped at one of the publication's
// RFC-398 checkpoints (`AGENT_WORKFLOW_TEST_EPOCH_UPGRADE` barrier) and killed with SIGKILL; then the next start or the
// next backup runs and the outcome is read from disk: no truncated archive under a final name, the interrupted attempt
// recorded (or, past the commit point, the receipt rolled forward), no staging left, every listed archive verified.
import { expect } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BackupAttemptRecordSchema,
  BackupReceiptSchema,
  type BackupAttemptRecord,
  type BackupReceipt,
} from '@/modules/system-operations/domain/backupOperation'
import { readBackTarGz } from '@/platform/persistence/archiveReadBack'
import type { KillMatrixHome } from './restoreKillMatrix'

/** The publication's checkpoints in protocol order; the last one is past the commit point. */
export const BACKUP_KILL_POINTS = [
  'backup-staging',
  'backup-staged',
  'backup-archived',
  'backup-reading',
  'backup-read-back',
  'backup-receipt-staged',
  'backup-published',
] as const
export type BackupKillPoint = (typeof BACKUP_KILL_POINTS)[number]

/** The phase an attempt killed at `point` reached (what the sweep records). */
export function phaseAt(point: BackupKillPoint): 'staged' | 'archived' | 'verified' {
  switch (point) {
    case 'backup-staging':
    case 'backup-staged':
      return 'staged'
    case 'backup-archived':
    case 'backup-reading':
    case 'backup-read-back':
      return 'archived'
    default:
      return 'verified'
  }
}

export function backupsOf(home: KillMatrixHome): string {
  return join(home.home, 'backups')
}

export function archives(home: KillMatrixHome, prefix = ''): string[] {
  const directory = backupsOf(home)
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.tar.gz'))
    .sort()
}

export function stagings(home: KillMatrixHome): string[] {
  const directory = backupsOf(home)
  if (!existsSync(directory)) return []
  return readdirSync(directory).filter((name) => name.startsWith('.staging-'))
}

export function receiptOf(home: KillMatrixHome, name: string): BackupReceipt | null {
  const path = join(backupsOf(home), `${name}.receipt.json`)
  if (!existsSync(path)) return null
  return BackupReceiptSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

export function attemptsOf(home: KillMatrixHome): BackupAttemptRecord[] {
  const directory = join(backupsOf(home), '.attempts')
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) =>
      BackupAttemptRecordSchema.parse(JSON.parse(readFileSync(join(directory, name), 'utf8'))),
    )
}

/**
 * Every archive under a final name is intact and carries a receipt whose digest and size are the file's (no truncated
 * archive anywhere a reader looks). Returns the receipts.
 */
export async function expectEveryArchiveVerified(home: KillMatrixHome): Promise<BackupReceipt[]> {
  const receipts: BackupReceipt[] = []
  for (const name of archives(home)) {
    const receipt = receiptOf(home, name)
    expect(receipt).not.toBeNull()
    const readBack = await readBackTarGz(join(backupsOf(home), name))
    expect(readBack.digest).toBe(receipt!.archiveDigest)
    expect(readBack.sizeBytes).toBe(receipt!.sizeBytes)
    receipts.push(receipt!)
  }
  return receipts
}
