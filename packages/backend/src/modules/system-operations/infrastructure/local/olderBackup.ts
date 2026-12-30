// RFC-749: whether an unpacked backup is from before the floor, and of which kind; each kind has a way back of its own
// (`backupBelowFloor`). Every door of a restore asks this first: before another check, a copy or a write.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyLogicalDatabaseBackupEnvelope } from '@/platform/persistence/logicalDatabaseExport'
import { installedSchemaVersion } from '@/platform/persistence/schema/history/apply'
import { sqliteHistoryConnection } from '@/platform/persistence/schema/history/connection'
import { recordedLiveSchemaVersion } from '@/platform/persistence/schema/history/logicalHistory'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import {
  backupBelowFloor,
  sourceVersionUnsupported,
  upgradeFloorOf,
  type OlderBackup,
  type UpgradeFloor,
} from '../../domain/epochSwitch/upgradeFloor'

export interface BackupJudge {
  readonly contract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
}

/** Throws what to do instead for an unpacked backup from before the floor. */
export async function admitUnpackedBackup(root: string, judge: BackupJudge): Promise<void> {
  const floor = upgradeFloorOf(judge.schemaHistory)
  const older = floor && (await olderBackup(root, floor, judge))
  if (older) throw sourceVersionUnsupported(backupBelowFloor(floor, older))
}

/** Null for every other backup, and for what is no readable backup: what is wrong with it is said by the check that finds it. */
async function olderBackup(
  root: string,
  floor: UpgradeFloor,
  judge: BackupJudge,
): Promise<OlderBackup | null> {
  const numbered = (version: number): OlderBackup | null =>
    version < floor.schemaVersion ? 'numbered' : null
  const file = join(root, 'db.sqlite')
  if (existsSync(file)) {
    const version = await databaseFileVersion(file)
    if (version === 'unreadable') return null
    return version === null ? 'old-sqlite' : numbered(version)
  }
  const envelope = verifiedEnvelope(root)
  if (envelope === null) return null
  const version = await recordedLiveSchemaVersion(
    envelope.schemaDigest,
    judge.contract,
    judge.schemaHistory,
  )
  if (version !== null) return numbered(version)
  // Every export of a database with a schema history carries its metadata along: this one is from a later release.
  if (envelope.epoch2MetadataFileDigest !== undefined) return null
  return 'old-postgresql'
}

/** Null: the file has no schema history. */
async function databaseFileVersion(file: string): Promise<number | null | 'unreadable'> {
  try {
    const database = openSqliteForRead(file)
    try {
      return await installedSchemaVersion(sqliteHistoryConnection(database))
    } finally {
      database.close()
    }
  } catch {
    return 'unreadable'
  }
}

function verifiedEnvelope(root: string) {
  try {
    return verifyLogicalDatabaseBackupEnvelope(readLogicalEnvelope(root)).payload
  } catch {
    return null
  }
}

/** What the logical part of a backup says about itself, as it lies there. That part is all a move or a conversion kept. */
export function readLogicalEnvelope(root: string): unknown {
  for (const name of ['logical-backup.json', 'database/logical/logical-backup.json'])
    if (existsSync(join(root, name)))
      return JSON.parse(readFileSync(join(root, name), 'utf8')) as unknown
  return undefined
}
