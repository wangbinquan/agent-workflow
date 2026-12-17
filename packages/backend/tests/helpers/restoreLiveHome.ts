// RFC-715 — a restore replaces the generation the pointer names (it installs a new generation directory and switches
// the pointer once). Tests that seed a SQLite file directly publish a pointer v2 for it first — the state a booted home
// is in — and read the restored state through the pointer afterwards.
import { Database } from 'bun:sqlite'
import { join, relative, resolve, sep } from 'node:path'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import {
  readGenerationPointerV2,
  writeGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'

export const pointerPathOf = (appHome: string): string => join(appHome, 'database-generation.json')

/** Publish a pointer v2 naming `dbPath` (its single active generation) as the live SQLite generation. */
export function publishLiveSqlitePointer(appHome: string, dbPath: string, activatedAt = 1): string {
  const db = new Database(dbPath, { readonly: true })
  let generationId: string
  try {
    generationId = (
      db.query("SELECT generation_id FROM aw_meta_generations WHERE state = 'active'").get() as {
        generation_id: string
      }
    ).generation_id
  } finally {
    db.close()
  }
  const head = persistenceSchemaBinding.history.head()
  writeGenerationPointerV2({
    pointerPath: pointerPathOf(appHome),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId,
      provider: 'sqlite',
      role: 'installed',
      database: {
        kind: 'sqlite-file',
        relativePath: relative(appHome, dbPath).split(sep).join('/'),
      },
      contractDigest: head.contract.contract.digest,
      planDigest: head.sqlite.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt,
      previous: null,
    },
  })
  return generationId
}

/** The SQLite file the pointer names (the live generation). */
export function liveSqlitePath(appHome: string): string {
  const pointer = readGenerationPointerV2(pointerPathOf(appHome))
  if (pointer.payload.database.kind !== 'sqlite-file')
    throw new Error('live generation is not SQLite')
  return resolve(appHome, pointer.payload.database.relativePath)
}
