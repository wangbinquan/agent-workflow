/**
 * RFC-638（RFC-294 S14 第一步）—— 交付面按仓库 id 取远端 URL 与默认分支。
 *
 * 缓存仓库的表与凭据封存归 source-control；本模块只声明它需要的这一问，bootstrap 交入 source-control 的实现
 * （`createDevelopmentRepositoryRemotes`，结构上满足）。返回 null 表示没有这个仓库或取不到可用的远端。
 */
export interface DevelopmentRepositoryRemotes {
  resolve(repositoryId: string): Promise<{
    readonly remoteUrl: string
    readonly defaultBranch: string | null
  } | null>
}
