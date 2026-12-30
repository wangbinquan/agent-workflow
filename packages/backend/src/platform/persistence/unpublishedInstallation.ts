import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import type { Database } from 'bun:sqlite'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseProvider } from './databaseProviders'
import { metaTableName } from './schema/history/meta'

/** The active generation of a database, with its first-write marker beside it. */
export const activeGenerationsSql = (provider: DatabaseProvider): string =>
  `SELECT g.generation_id, g.role, g.operation_id, w.generation_id AS marker, w.first_live_write_at FROM ${metaTableName(provider, 'generations')} g LEFT JOIN ${metaTableName(provider, 'first_write')} w ON w.generation_id = g.generation_id WHERE g.state = 'active'`

/**
 * Only a head committed by a fresh installer can be adopted without a pointer: no operation made it, and nothing has been
 * written to it since. Any other database has been in use, so the pointer that named it was lost.
 */
export function adoptableWithoutPointer(active: readonly Record<string, unknown>[]): boolean {
  const [only, ...others] = active
  return (
    only !== undefined &&
    others.length === 0 &&
    only.role === 'installed' &&
    only.operation_id === null &&
    only.marker != null &&
    only.first_live_write_at === null
  )
}

/** A SQLite database of this format in a home where no pointer says which one is in use. */
export type UnnamedSqliteDatabase = { readonly path: string } & (
  | { readonly state: 'adoptable'; readonly generationId: string }
  /**
   * `used`: a pointer named it once, or a restore had put it there and was called off before it wrote one. `leftover`: none of
   * its generations is active.
   */
  | { readonly state: 'used' | 'leftover' }
  | { readonly state: 'unreadable'; readonly error: unknown }
)

function unnamedDatabase(path: string): UnnamedSqliteDatabase | null {
  let db: Database | undefined
  try {
    db = openSqliteForRead(path)
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE name = 'aw_meta_generations'").get())
      return null
    const active = db.query(activeGenerationsSql('sqlite')).all() as Record<string, unknown>[]
    if (adoptableWithoutPointer(active))
      return { path, state: 'adoptable', generationId: String(active[0]!.generation_id) }
    return { path, state: active.length > 0 ? 'used' : 'leftover' }
  } catch (error) {
    return { path, state: 'unreadable', error }
  } finally {
    db?.close()
  }
}

export function unnamedSqliteDatabases(appHome: string): readonly UnnamedSqliteDatabase[] {
  const root = join(appHome, 'databases')
  return [
    join(appHome, 'db.sqlite'),
    ...(existsSync(root)
      ? readdirSync(root, { withFileTypes: true })
          // `.<generation>.tmp` is what a restore that was killed was still copying.
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
          .map((entry) => join(root, entry.name, 'db.sqlite'))
      : []),
  ].flatMap((path) => (existsSync(path) ? (unnamedDatabase(path) ?? []) : []))
}

/** The head of a first installation that ended before it wrote its pointer; throws for any other database without one. */
export function unpublishedSqliteInstallation(
  appHome: string,
): { generationId: string; path: string } | null {
  const [installed, ...others] = unnamedSqliteDatabases(appHome).map((database) => {
    if (database.state === 'unreadable') throw database.error
    if (database.state !== 'adoptable')
      throw new Error('epoch2-unpublished-installation-not-adoptable')
    return { generationId: database.generationId, path: database.path }
  })
  if (others.length > 0) throw new Error('epoch2-unpublished-installation-ambiguous')
  return installed ?? null
}
