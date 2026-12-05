/**
 * RFC-638（RFC-294 S14 第一步）—— webhook 仓库认领按 git URL 的缓存键哈希取缓存仓库。
 *
 * 缓存仓库的表与凭据封存归 source-control；本模块只声明它需要的这一问，bootstrap 交入 source-control 的实现
 * （`createWebhookCachedRepositoryLookup`，结构上满足）。`url` 是解封后的原始 URL，这一行存在但解封不了时为 null；
 * 没有这一行时整体为 null。
 */
export interface WebhookCachedRepositoryLookup {
  findByUrlHash(
    urlHash: string,
  ): Promise<{ readonly id: string; readonly url: string | null } | null>
}
