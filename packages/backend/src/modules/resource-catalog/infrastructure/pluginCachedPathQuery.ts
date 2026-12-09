import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
export function pluginCachedPathQuery(db: PersistenceDb, artifact: { readonly pluginId: string }) {
  const { plugins } = tablesOf(db)
  return db
    .select({ cachedPath: plugins.cachedPath })
    .from(plugins)
    .where(eq(plugins.id, artifact.pluginId))
}

/**
 * RFC-666 (RFC-294 S17 batch 10): one plugin's cached path, or null when the plugin row is gone — intent's apply journal
 * roll-forward checks a committed plugin install's publication with it (`first` adds the `LIMIT 1` the removed intent
 * statement spelled out). Bootstrap builds it on the lifecycle's handle.
 */
export function createPluginCachedPathReads(db: PersistenceDb) {
  return Object.freeze({
    async cachedPath(pluginId: string): Promise<string | null> {
      return (await first(pluginCachedPathQuery(db, { pluginId })))?.cachedPath ?? null
    },
  })
}
