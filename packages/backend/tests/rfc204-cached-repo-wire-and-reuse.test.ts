// RFC-395 II-pre：守卫改锁生产路径或删除后的精确存量，保留原扫描判据。
// RFC-204 — the P0-a red anchor plus the reuse contract that replaces it.
//
// The vulnerability (permission audit 2026-07-15, P0-3): `cached_repos` is a
// GLOBAL shared pool with no owner column, and `repos:read` lives in the user
// baseline — so `rowToCached` emitting the original `url` handed every logged-in
// user (and every narrowly-scoped PAT) the credentials embedded in everyone
// else's private-repo URLs. Private repos are reached by putting a token in the
// URL, so this was a straight cross-user credential disclosure.
//
// Removing the field alone would have broken "pick a recent repo" in the
// launcher, which is why it sat unfixed: the picker used the plaintext URL as
// its option value. Reuse now travels as `cachedRepoId` and the daemon resolves
// the real URL itself — hence the second block.

import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { queryRows } from '@/platform/persistence/queryHelpers'
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import { CachedRepoSchema } from '@agent-workflow/shared'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '../src/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { listCachedRepos } from '../src/modules/source-control/infrastructure/local/repositoryMirrorCache'
import { normalizeStartTaskRepos } from '@/modules/source-control/infrastructure/workspaceMaterializer'

const TOKEN = 'ghp_SUPERSECRET_TOKEN_VALUE'

function seedCredentialedRepo(db: ReturnType<typeof createInMemoryDb>, id: string): void {
  const now = Date.now()
  const { cachedRepos } = tablesOf(db)
  insertOne(db, cachedRepos, {
    id,
    urlHash: 'a1b2c3d4',
    urlRedacted: 'https://***@github.com/acme/private.git',
    localPath: '/tmp/repos/a1b2c3d4-private',
    lastFetchedAt: now,
    createdAt: now,
  })
}

describe('RFC-204 P0-a — cached_repos never serves a credential', () => {
  test('the wire schema has no plaintext `url` field at all', () => {
    // Source-level lock: re-adding the field would silently reopen the leak for
    // every consumer, so the contract is asserted on the schema itself.
    expect(Object.keys(CachedRepoSchema.shape)).not.toContain('url')
    expect(Object.keys(CachedRepoSchema.shape)).toContain('urlRedacted')
  })

  test('listCachedRepos output contains no substring of the token', async () => {
    const db = createInMemoryDb()
    seedCredentialedRepo(db, ulid())

    const items = await listCachedRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
    )
    expect(items).toHaveLength(1)

    // The whole serialized payload — not just the field we remembered to check.
    // This is what user B would receive from GET /api/cached-repos.
    const wire = JSON.stringify(items)
    expect(wire).not.toContain(TOKEN)
    expect(wire).not.toContain('x-access-token:')
    expect(items[0]?.urlRedacted).toBe('https://***@github.com/acme/private.git')
  })

  test('a row missing url_redacted fails closed to a placeholder', async () => {
    const db = createInMemoryDb()
    const now = Date.now()
    const { cachedRepos } = tablesOf(db)
    insertOne(db, cachedRepos, {
      id: ulid(),
      urlHash: 'legacy00',
      urlEnc: 'unreadable-without-key',
      localPath: '/tmp/repos/legacy00',
      lastFetchedAt: now,
      createdAt: now,
    })
    const row = queryRows(db.select().from(cachedRepos))[0]
    expect(row?.urlRedacted).toBeNull()

    const items = await listCachedRepos(
      composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
    )
    expect(JSON.stringify(items)).not.toContain(TOKEN)
    expect(items[0]?.urlRedacted).toBe('<url unavailable>')
  })

  test('a query-form token in the local path is redacted on the wire', async () => {
    // parseGitUrl keeps `?access_token=` inside parsed.path, so historical cache
    // slugs (and therefore local_path, which IS on the wire) can embed one.
    const db = createInMemoryDb()
    const now = Date.now()
    const { cachedRepos } = tablesOf(db)
    insertOne(db, cachedRepos, {
      id: ulid(),
      urlHash: 'deadbeef',
      urlRedacted: 'https://github.com/acme/p.git?access_token=***',
      localPath: `/tmp/repos/deadbeef-p.git?access_token=${TOKEN}`,
      lastFetchedAt: now,
      createdAt: now,
    })

    expect(
      JSON.stringify(
        await listCachedRepos(
          composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
        ),
      ),
    ).not.toContain(TOKEN)
  })
})

describe('RFC-204 — reuse travels as an id, never as a URL', () => {
  test('normalizeStartTaskRepos narrows both source shapes and preserves ref', () => {
    // RFC-248: 这两条原本走 `repos[]`。该数组已退役，函数只剩单仓两形态——
    // 断言的实质（id / url 各自窄化、`ref` 原样保留）不变。
    const byId = normalizeStartTaskRepos({
      cachedRepoId: 'cr_1',
      ref: 'dev',
    } as unknown as Parameters<typeof normalizeStartTaskRepos>[0])
    expect(byId).toEqual([{ cachedRepoId: 'cr_1', ref: 'dev' }])

    const byUrl = normalizeStartTaskRepos({
      repoUrl: 'https://github.com/acme/p.git',
    } as unknown as Parameters<typeof normalizeStartTaskRepos>[0])
    expect(byUrl).toEqual([{ repoUrl: 'https://github.com/acme/p.git' }])
  })

  test('RFC-248: 杂散的 `repos[]` 不被静默展开成多仓', () => {
    // 纵深防御：顶层退役键守卫已在路由层硬拒 `repos`，但万一某条内部调用绕过了
    // 守卫，这里也**不能**把它当多仓来源——否则就退回到「静默启动在错误工作区」
    // 那个洞。函数只认单仓字段，杂散数组一律无视。
    const stray = normalizeStartTaskRepos({
      repos: [{ repoUrl: 'https://github.com/acme/a.git' }, { repoUrl: 'https://x/b.git' }],
    } as unknown as Parameters<typeof normalizeStartTaskRepos>[0])
    expect(stray).toEqual([])

    // 单仓字段仍然生效，杂散数组不干扰它。
    const mixed = normalizeStartTaskRepos({
      repoUrl: 'https://github.com/acme/real.git',
      repos: [{ repoUrl: 'https://github.com/acme/ignored.git' }],
    } as unknown as Parameters<typeof normalizeStartTaskRepos>[0])
    expect(mixed).toEqual([{ repoUrl: 'https://github.com/acme/real.git' }])
  })

  test('the framework-internal path spec rides deps.internalSource, not the wire', () => {
    // Fusion / test helpers hand us `{repoPath, baseBranch}` specs that never
    // went through the wire schema. RFC-248 之前它们借道 `repos[]`；现在唯一
    // 通道是 `deps.internalSource`。源码级锁住那条分支原样构造路径规格——
    // 一旦有人把它也改成 url-or-id 形态，materializeSpace 会拿到
    // `{repoUrl: undefined}` 而炸。
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules/source-control/infrastructure/workspaceMaterializer.ts',
      ),
      'utf8',
    )
    expect(src).toContain(
      '[{ repoPath: deps.internalSource.repoPath, baseBranch: deps.internalSource.baseBranch }]',
    )
  })

  test('the legacy single-repo body accepts a cachedRepoId source', () => {
    const single = normalizeStartTaskRepos({
      cachedRepoId: 'cr_9',
    } as unknown as Parameters<typeof normalizeStartTaskRepos>[0])
    expect(single).toEqual([{ cachedRepoId: 'cr_9' }])
  })
})
