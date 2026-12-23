// The text of one file of a hosted task archive, put together from its index entry's ordered parts. Nothing in the
// daemon reads a hosted archive back; the archive tests do, through the object store production publishes to.
import { asc, eq } from 'drizzle-orm'
import { contentRefColumns } from '@/platform/content/contentStore'
import { hostedObjectOf, readDatabaseContent } from '@/platform/content/infrastructure/contentStore'
import type { CrewStationStreamObjectStorage } from '@/platform/crewstation/objectStorage'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

export async function readHostedArchiveText(
  db: PersistenceDb,
  objects: Pick<CrewStationStreamObjectStorage, 'open'>,
  path: string,
): Promise<string> {
  const { hostedTaskArchiveEntries: entries, hostedTaskArchiveEntryParts: parts } = tablesOf(db)
  const [entry] = await db
    .select({ kind: entries.kind })
    .from(entries)
    .where(eq(entries.path, path))
  if (entry?.kind !== 'file') throw new Error(`no archived file at ${path}`)
  let text = ''
  for (const part of await db
    .select()
    .from(parts)
    .where(eq(parts.path, path))
    .orderBy(asc(parts.ordinal))) {
    const ref = contentRefColumns.decode(part.contentRefJson, part.contentInlineBytes)
    if (ref === null) throw new Error(`a part of ${path} has no content`)
    text +=
      ref.kind === 'object'
        ? await new Response(await objects.open(hostedObjectOf(ref))).text()
        : new TextDecoder().decode(await readDatabaseContent(db, ref))
  }
  return text
}
