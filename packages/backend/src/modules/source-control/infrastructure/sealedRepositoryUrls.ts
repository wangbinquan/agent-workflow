// RFC-664 (RFC-294 S17 batch 8) — the sealed repository URLs the doctor checks after a cross-machine restore (RFC-213
// AC-12): `cached_repos.url_enc` values that are present, read on the native handle the doctor opened (a read-only SQLite
// file while the daemon may be down, or the PostgreSQL provider pool). Source control owns `cached_repos`; the two
// statements moved here verbatim from system-operations' doctor, which declares the port and gets this read from
// bootstrap. Whether a sealed URL still decrypts stays with the doctor.
import { unhandledDatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { NativeDatabaseReadSource } from '@/platform/persistence/nativeReadSource'

export async function listSealedRepositoryUrls(
  source: NativeDatabaseReadSource,
): Promise<readonly string[]> {
  if ('db' in source) {
    if (source.provider !== 'sqlite') return unhandledDatabaseProvider(source)
    const rows = source.db
      .query(
        "SELECT url_enc AS urlEnc FROM cached_repos WHERE url_enc IS NOT NULL AND url_enc != ''",
      )
      .all() as { urlEnc: string }[]
    return rows.map((row) => row.urlEnc)
  }
  if (source.provider !== 'postgresql') return unhandledDatabaseProvider(source)
  const rows = await source.pool.unsafe(
    'SELECT url_enc AS "urlEnc" FROM agent_workflow.cached_repos WHERE url_enc IS NOT NULL AND url_enc != \'\'',
  )
  return rows.map((row) => String(row.urlEnc ?? ''))
}
