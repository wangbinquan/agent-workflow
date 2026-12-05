// RFC-638（RFC-294 S14 第一步）—— webhook 事件的仓库认领（用例），原样取自 `infrastructure/webhookRepositoryResolver.ts`。
// 缓存仓库的读取与解封改经本模块的端口 `WebhookCachedRepositoryLookup`（source-control 的实现由 bootstrap 交入）；循环顺序
//（先 HTTP 后 SSH）、canonical 核对、两条告警与自动登记规则不变。端口注入后这里不再做 IO，按 RFC-294 C10 归 application。

import type { WebhookCachedRepositoryLookup } from './ports/webhookCachedRepositoryLookup'
import type { WebhookEndpointRow } from './ports/webhookDispatcher'
import type { RepoResolution } from './webhookDispatch'
import { sha1Hex } from '@/platform/contracts/hash'
import { createLogger } from '@/platform/logging/logger'
import {
  gitUrlCacheKeyWith,
  isFileSchemeUrl,
  parseGitUrl,
  type CodeHostEvent,
} from '@agent-workflow/shared'

const log = createLogger('webhook-repository-resolver')

async function resolveWithLookup(
  lookup: WebhookCachedRepositoryLookup,
  event: CodeHostEvent,
  endpoint: Pick<WebhookEndpointRow, 'preferredCloneProtocol'>,
  autoRegister: boolean,
): Promise<RepoResolution> {
  for (const url of [event.repoHttpUrl, event.repoSshUrl]) {
    const parsed = parseGitUrl(url)
    if (parsed === null) continue
    const key = gitUrlCacheKeyWith(parsed, sha1Hex)
    const row = await lookup.findByUrlHash(key.hash)
    if (row === null) continue
    const plain = row.url
    if (plain !== null) {
      const rowParsed = parseGitUrl(plain)
      if (
        rowParsed === null ||
        gitUrlCacheKeyWith(rowParsed, sha1Hex).canonical !== key.canonical
      ) {
        log.warn('url_hash bucket collision — not adopting cached repo', {
          repoPath: event.repoPath,
          cachedRepoId: row.id,
        })
        continue
      }
    } else {
      log.warn('cached repo url not verifiable (sealed, unseal failed); adopting by hash', {
        cachedRepoId: row.id,
      })
    }
    return { kind: 'cached', cachedRepoId: row.id }
  }
  if (!autoRegister) return { kind: 'unregistered' }
  const autoUrl = endpoint.preferredCloneProtocol === 'ssh' ? event.repoSshUrl : event.repoHttpUrl
  if (isFileSchemeUrl(autoUrl)) {
    log.warn('refusing to auto-register a file:// repo from a webhook event', {
      repoPath: event.repoPath,
    })
    return { kind: 'unregistered' }
  }
  return { kind: 'url', repoUrl: autoUrl }
}

/**
 * RFC-359 AC-1 —— 两个 provider 共用这一份。
 *
 * 合一前是一对孪生体，函数体**逐字相同，只差一个 `await`**：SQLite 的 `.get()` 是同步游标、
 * PostgreSQL 的是 Promise，而 `.get()` 两个客户端都有。所以按 PG 那份的异步形状收成一份即可——
 * 在 SQLite 上 `await` 一个非 Promise 是 no-op，行为一格不动。
 *
 * **名字也已经收干净**（RFC-359 AC-1，plan §5fw）：合一那一轮为了不让导出符号数变动，
 * 正典沿用了 `createSqliteWebhookRepositoryResolver`、PG 那个名字做别名——于是一份**中立实现**
 * 顶着一个 `Sqlite` 的名字，同文件孪生账本据此把它记成「还有一对没合」。
 * 现在改名成中立的 `createWebhookRepositoryResolver` 并删掉别名：**是改名不是新增**，
 * 导出符号数从 2 降到 1，`rfc294-*` 那两本账只降不升。
 *
 * RFC-638：读取与解封随表归 source-control，这里只剩认领规则；入参从 `(db, secretBox)` 改为本模块的查询端口。
 */
export function createWebhookRepositoryResolver(lookup: WebhookCachedRepositoryLookup) {
  return async (
    event: CodeHostEvent,
    endpoint: Pick<WebhookEndpointRow, 'preferredCloneProtocol'>,
    autoRegister: boolean,
  ): Promise<RepoResolution> => await resolveWithLookup(lookup, event, endpoint, autoRegister)
}
