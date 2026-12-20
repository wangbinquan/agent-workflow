import type { RepositoryRef } from '../domain/workspaceRef'
import { eq, exists, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

export async function existingRepositoryIds(
  db: PersistenceDb,
  ids: readonly string[],
): Promise<readonly string[]> {
  if (ids.length === 0) return []
  const { cachedRepos } = tablesOf(db)
  return (
    await db
      .select({ id: cachedRepos.id })
      .from(cachedRepos)
      .where(inArray(cachedRepos.id, [...ids]))
      .limit(ids.length)
  ).map((row) => row.id)
}

export function repositoryExistsExpression(
  db: PersistenceDb,
  repositoryId: SQLWrapper,
): SQL<boolean> {
  const { cachedRepos } = tablesOf(db)
  return sql<boolean>`${exists(
    db
      .select({ one: sql`1` })
      .from(cachedRepos)
      .where(eq(cachedRepos.id, repositoryId)),
  )}`.mapWith(Boolean)
}

/**
 * RFC-565: the repository identity read other contexts take, bound to one handle. Bootstrap builds it on the root handle
 * and hands it over (the public no longer offers a function that takes a database handle).
 */
export function createRepositoryIdentityQueries(db: PersistenceDb) {
  return Object.freeze({
    existingIds: (ids: readonly string[]) => existingRepositoryIds(db, ids),
    /**
     * RFC-655: a repository's redacted URL — null when the repository or its URL is missing. Moved verbatim from
     * code-capability's endpoint read (the capability matrix breaks a two-provider tie with it).
     */
    async redactedUrl(repoId: string): Promise<string | null> {
      const { cachedRepos } = tablesOf(db)
      const [repo] = await db
        .select({ urlRedacted: cachedRepos.urlRedacted })
        .from(cachedRepos)
        .where(eq(cachedRepos.id, repoId))
        .limit(1)
      return repo?.urlRedacted ?? null
    },
    /**
     * RFC-664 (RFC-294 S17 batch 8): a repository's local checkout path — null when the repository is missing. Moved
     * verbatim from development-automation's repository location read (its baseline resolution, repository facts and the
     * employee workspaces locate the checkout with it).
     */
    async localPath(repositoryId: string): Promise<RepositoryRef | null> {
      const { cachedRepos } = tablesOf(db)
      const row = (
        await db
          .select({ localPath: cachedRepos.localPath })
          .from(cachedRepos)
          .where(eq(cachedRepos.id, repositoryId))
          .limit(1)
      )[0]
      return (row?.localPath ?? null) as RepositoryRef | null
    },
  })
}
