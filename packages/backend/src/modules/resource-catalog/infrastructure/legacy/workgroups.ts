// RFC-225 — versioned workgroup persistence.
//
// A workgroup is one editable document: metadata, runtime config, ordered
// roster and leader relation. Every production content write is fenced by the
// stable workgroup id + expected version and returns an exact in-transaction
// receipt. Launched tasks remain isolated by their frozen config snapshot.
// RFC-401 T6 (proposal G5): only the reads remain here; workgroup rows are written by
// `workgroupMutationParticipant.ts`.

import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { type Workgroup, type WorkgroupDetail } from '@agent-workflow/shared'

import { eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { workgroupToDetail, workgroupFromCopiedRows } from '../workgroupPersistence'

type WorkgroupRow = PersistenceTables['workgroups']['$inferSelect']
type MemberRow = PersistenceTables['workgroupMembers']['$inferSelect']

export async function getWorkgroupById(
  db: PersistenceDb,
  id: string,
): Promise<WorkgroupDetail | null> {
  const { workgroups } = tablesOf(db)
  const row = await db.select().from(workgroups).where(eq(workgroups.id, id)).limit(1)
  return row[0] === undefined ? null : getWorkgroupDetailByRow(db, row[0])
}

async function getWorkgroupDetailByRow(
  db: PersistenceDb,
  row: WorkgroupRow,
): Promise<WorkgroupDetail> {
  const { workgroupMembers } = tablesOf(db)
  const members = await db
    .select()
    .from(workgroupMembers)
    .where(eq(workgroupMembers.workgroupId, row.id))
  return workgroupToDetail(rowToWorkgroup(row, members))
}

export function rowToWorkgroup(row: WorkgroupRow, memberRows: MemberRow[]): Workgroup {
  return workgroupFromCopiedRows(row, memberRows.slice())
}
