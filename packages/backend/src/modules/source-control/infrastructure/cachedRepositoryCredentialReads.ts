// RFC-638（RFC-294 S14 第一步）—— 别的 context 需要的两处缓存仓库读取，由 `cached_repos` 的 owner 实现。
//
// 两段读取与解封原样取自两个消费方：development-automation 的交付 provider（按仓库 id 取远端 URL 与默认分支，
// RFC-359 W4-D13）与 integration 的 webhook 仓库认领（按 URL 缓存键哈希取一行，RFC-257 / RFC-359 AC-1）。
// 消费方各自声明端口（`DevelopmentRepositoryRemotes`、`WebhookCachedRepositoryLookup`），bootstrap 把这里的实现交入，
// 结构上满足；本文件不取它们的类型，source-control 的 public 也不多出符号。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { eq } from 'drizzle-orm'

import type { SecretBox } from '@/platform/contracts/secretBox'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { unsealRepoUrl } from './repositoryUrlSealing'

/**
 * 交付面的仓库远端：先用 SecretBox 解封；解封不出（没有密文、没有密钥）时按同一个数据库句柄的身份取易失 URL。
 * 两步与原实现逐字相同（`unsealRepoUrl(row, secretBox) ?? unsealRepoUrl(row, undefined, db)`）。
 */
export function createDevelopmentRepositoryRemotes(input: {
  readonly db: PersistenceDb
  readonly secretBox?: SecretBox
}) {
  return Object.freeze({
    async resolve(repositoryId: string): Promise<{
      readonly remoteUrl: string
      readonly defaultBranch: string | null
    } | null> {
      const { cachedRepos } = tablesOf(input.db)
      const row =
        (
          await input.db
            .select({
              id: cachedRepos.id,
              urlEnc: cachedRepos.urlEnc,
              defaultBranch: cachedRepos.defaultBranch,
            })
            .from(cachedRepos)
            .where(eq(cachedRepos.id, repositoryId))
            .limit(1)
        )[0] ?? null
      if (row === null) return null
      const remoteUrl =
        unsealRepoUrl(row, input.secretBox) ?? unsealRepoUrl(row, undefined, input.db) ?? null
      return remoteUrl === null ? null : { remoteUrl, defaultBranch: row.defaultBranch }
    },
  })
}

/**
 * webhook 仓库认领：按缓存键哈希取一行并解封（不带易失作用域，与原实现相同）。`url` 为 null 表示这一行存在但无法核对；
 * 碰撞核对、日志与自动登记规则留在 integration 的用例里。
 */
export function createWebhookCachedRepositoryLookup(input: {
  readonly db: PersistenceDb
  readonly secretBox: SecretBox
}) {
  return Object.freeze({
    async findByUrlHash(
      urlHash: string,
    ): Promise<{ readonly id: string; readonly url: string | null } | null> {
      const { cachedRepos } = tablesOf(input.db)
      const row =
        (await first(
          input.db
            .select({ id: cachedRepos.id, urlEnc: cachedRepos.urlEnc })
            .from(cachedRepos)
            .where(eq(cachedRepos.urlHash, urlHash)),
        )) ?? null
      if (row === null) return null
      return { id: row.id, url: unsealRepoUrl(row, input.secretBox) }
    },
  })
}
