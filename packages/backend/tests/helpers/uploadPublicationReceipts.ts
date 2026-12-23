// RFC-735: the stored publication receipts of one upload plan. Production writes them (`recordUploadPublicationReceipt`)
// and keeps the receipt's id on the mission; no production code asks a plan for its receipts, so the question lives here.
import { and, asc, eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

export async function publicationReceiptIdsOf(
  db: PersistenceDb,
  planId: string,
): Promise<string[]> {
  const { developmentRepositoryUploadReceipts: receipts } = tablesOf(db)
  const rows = await db
    .select({ id: receipts.id })
    .from(receipts)
    .where(and(eq(receipts.planId, planId), eq(receipts.receiptKind, 'publication')))
    .orderBy(asc(receipts.id))
  return rows.map((row) => row.id)
}
