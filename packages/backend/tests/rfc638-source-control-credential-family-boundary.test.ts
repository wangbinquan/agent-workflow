// RFC-638 — source-control 的仓库凭据一族（RFC-294 S14 第一步）。锁三件事：
// ① 解封（`unsealRepoUrl`）与易失 URL 只在 source-control 的 infrastructure 声明：别处不自己解开仓库凭据。
// ② 账户推送凭据的限流器在挂载函数里造，每份应用一个。
// ③ 行为：integration 的认领规则（已核对 / 碰撞 / 无法核对 / 未登记 / 自动登记 / file:// 拒绝），source-control 的两个读取实现在两种
//    provider 上的结局。
// 归位本身（旧位置、分层、public 面、跨模块取用）由一般规则管：顶层名单、RFC-376 的分层与跨模块门、表归属。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { ulid } from 'ulid'
import { gitUrlCacheKeyWith, parseGitUrl, type CodeHostEvent } from '@agent-workflow/shared'
import { sha1Hex } from '@/platform/contracts/hash'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  createDevelopmentRepositoryRemotes,
  createWebhookCachedRepositoryLookup,
} from '@/modules/source-control/composition'
import { rememberVolatileRepoUrl } from '@/modules/source-control/infrastructure/repositoryUrlSealing'
import { LEGACY_URL_ESCROW_PREFIX } from '@/modules/source-control/domain/repositoryUrlEscrow'
import { createWebhookRepositoryResolver } from '@/modules/integration/application/webhookRepositoryResolution'
import type { WebhookCachedRepositoryLookup } from '@/modules/integration/application/ports/webhookCachedRepositoryLookup'
import { describeEachProvider } from './helpers/eachProvider'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')

const SEALING_APP = 'modules/source-control/application/repositoryCredentialSealing.ts'
const URL_SEALING = 'modules/source-control/infrastructure/repositoryUrlSealing.ts'
const ACCOUNT_ROUTES =
  'modules/source-control/inbound/http/accountRepositoryTransportCredentialRoutes.ts'

function read(srcRelative: string): string {
  return readFileSync(join(SRC, srcRelative), 'utf8')
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.(?:[cm]?ts|mjs)$/.test(name) ? [path] : []
  })
}

/** Declared top-level function names. */
function declaredFunctions(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return source.statements.flatMap((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name !== undefined
      ? [statement.name.text]
      : [],
  )
}

/**
 * `new AccountCredentialOperationLimiter()` constructions, each labelled with the top-level function that encloses it
 * (`<module>` when none does). The limiter must be built inside the mount function, one per mounted application.
 */
function limiterConstructionSites(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const visit = (node: ts.Node, owner: string): void => {
    let next = owner
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && owner === '<module>')
      next = node.name.text
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'AccountCredentialOperationLimiter'
    )
      out.push(next)
    node.forEachChild((child) => visit(child, next))
  }
  visit(source, '<module>')
  return out
}

describe('RFC-638 ② —— 新文件按层', () => {
  test('解封与易失 URL 只在 source-control 的 infrastructure 声明', () => {
    const declarers: Record<string, string[]> = {}
    const production = walk(SRC)
    expect(production.length).toBeGreaterThanOrEqual(2500)
    for (const path of production) {
      const text = readFileSync(path, 'utf8')
      for (const name of declaredFunctions(path, text))
        if (
          [
            'unsealRepoUrl',
            'rememberVolatileRepoUrl',
            'forgetVolatileRepoUrl',
            'ensureCredentialsSealed',
          ].includes(name)
        )
          (declarers[name] ??= []).push(relative(SRC, path).replaceAll('\\', '/'))
    }
    expect(declarers).toEqual({
      ensureCredentialsSealed: [SEALING_APP],
      forgetVolatileRepoUrl: [URL_SEALING],
      rememberVolatileRepoUrl: [URL_SEALING],
      unsealRepoUrl: [URL_SEALING],
    })
  }, 60_000)
})

describe('RFC-638 ③′ —— 原样迁移的可观察细节', () => {
  test('账户推送凭据的限流器仍在挂载函数里构造（每份应用一个，不是模块级）', () => {
    expect(limiterConstructionSites(ACCOUNT_ROUTES, read(ACCOUNT_ROUTES))).toEqual([
      'mountAccountRepositoryTransportCredentialRoutes',
    ])
  })
})

describe('RFC-638 负对照：本文件的三个判据认得出伪造的违例', () => {
  test('declaredFunctions：认得出别处再声明的 unsealRepoUrl，注释与字符串里的不算', () => {
    const fabricated = [
      '// function unsealRepoUrl() {}',
      "const text = 'function rememberVolatileRepoUrl() {}'",
      'export function unsealRepoUrl(row: unknown) { return row }',
    ].join('\n')
    expect(declaredFunctions('modules/integration/infrastructure/probe.ts', fabricated)).toEqual([
      'unsealRepoUrl',
    ])
  })

  test('limiterConstructionSites：认得出模块级与别的函数里的限流器', () => {
    const fabricated = [
      'const limiter = new AccountCredentialOperationLimiter()',
      'export function mountAccountRepositoryTransportCredentialRoutes() { return new AccountCredentialOperationLimiter() }',
      'function helper() { return new AccountCredentialOperationLimiter() }',
    ].join('\n')
    expect(limiterConstructionSites('probe.ts', fabricated)).toEqual([
      '<module>',
      'mountAccountRepositoryTransportCredentialRoutes',
      'helper',
    ])
  })
})

// ⑤ Behaviour.

function eventOf(httpUrl: string, sshUrl: string): CodeHostEvent {
  return {
    repoHttpUrl: httpUrl,
    repoSshUrl: sshUrl,
    repoPath: 'acme/widget',
  } as unknown as CodeHostEvent
}

function hashOf(url: string): string {
  const parsed = parseGitUrl(url)
  if (parsed === null) throw new Error(`unparseable ${url}`)
  return gitUrlCacheKeyWith(parsed, sha1Hex).hash
}

function lookupOf(
  rows: Record<string, { id: string; url: string | null }>,
): WebhookCachedRepositoryLookup & {
  readonly asked: string[]
} {
  const asked: string[] = []
  return {
    asked,
    async findByUrlHash(urlHash) {
      asked.push(urlHash)
      return rows[urlHash] ?? null
    },
  }
}

describe('RFC-638 ⑤ —— integration 的仓库认领规则', () => {
  const HTTP = 'https://example.com/acme/widget.git'
  const SSH = 'git@example.com:acme/widget.git'

  test('已核对：HTTP 命中且解封后的 canonical 相同 → 认领缓存仓库，不再问 SSH', async () => {
    const lookup = lookupOf({
      [hashOf(HTTP)]: { id: 'repo-1', url: 'https://token@example.com/acme/widget.git' },
    })
    const resolve = createWebhookRepositoryResolver(lookup)
    expect(await resolve(eventOf(HTTP, SSH), { preferredCloneProtocol: 'http' }, false)).toEqual({
      kind: 'cached',
      cachedRepoId: 'repo-1',
    })
    expect(lookup.asked).toEqual([hashOf(HTTP)])
  })

  test('哈希碰撞：解封出的 URL 不是同一个仓库 → 跳过，转去核对 SSH', async () => {
    const lookup = lookupOf({
      [hashOf(HTTP)]: { id: 'collided', url: 'https://example.com/other/thing.git' },
      [hashOf(SSH)]: { id: 'repo-ssh', url: SSH },
    })
    const resolve = createWebhookRepositoryResolver(lookup)
    expect(await resolve(eventOf(HTTP, SSH), { preferredCloneProtocol: 'http' }, false)).toEqual({
      kind: 'cached',
      cachedRepoId: 'repo-ssh',
    })
    expect(lookup.asked).toEqual([hashOf(HTTP), hashOf(SSH)])
  })

  test('无法核对（解封不了）→ 按哈希认领', async () => {
    const lookup = lookupOf({ [hashOf(HTTP)]: { id: 'sealed-unverifiable', url: null } })
    const resolve = createWebhookRepositoryResolver(lookup)
    expect(await resolve(eventOf(HTTP, SSH), { preferredCloneProtocol: 'http' }, false)).toEqual({
      kind: 'cached',
      cachedRepoId: 'sealed-unverifiable',
    })
  })

  test('两条 URL 都没有命中且不自动登记 → 未登记', async () => {
    const resolve = createWebhookRepositoryResolver(lookupOf({}))
    expect(await resolve(eventOf(HTTP, SSH), { preferredCloneProtocol: 'http' }, false)).toEqual({
      kind: 'unregistered',
    })
  })

  test('自动登记按端点偏好取 SSH 或 HTTP 的 URL', async () => {
    const resolve = createWebhookRepositoryResolver(lookupOf({}))
    expect(await resolve(eventOf(HTTP, SSH), { preferredCloneProtocol: 'ssh' }, true)).toEqual({
      kind: 'url',
      repoUrl: SSH,
    })
    expect(await resolve(eventOf(HTTP, SSH), { preferredCloneProtocol: 'http' }, true)).toEqual({
      kind: 'url',
      repoUrl: HTTP,
    })
  })

  test('file:// 的 URL 不自动登记', async () => {
    const resolve = createWebhookRepositoryResolver(lookupOf({}))
    expect(
      await resolve(
        eventOf('file:///srv/repo.git', 'file:///srv/repo.git'),
        { preferredCloneProtocol: 'http' },
        true,
      ),
    ).toEqual({ kind: 'unregistered' })
  })
})

const T0 = 1_700_000_000_000

async function seedCachedRepo(
  db: PersistenceDb,
  input: { readonly urlEnc: string | null; readonly urlHash?: string },
): Promise<string> {
  const id = ulid()
  const { cachedRepos } = tablesOf(db)
  await insertOne(db, cachedRepos, {
    id,
    urlHash: input.urlHash ?? id.slice(-8).toLowerCase(),
    urlEnc: input.urlEnc,
    localPath: `/tmp/aw-rfc638/${id}`,
    defaultBranch: 'main',
    lastFetchedAt: T0,
    createdAt: T0,
  })
  return id
}

describeEachProvider('RFC-638 ⑤ —— source-control 的两个读取实现', (harness) => {
  const box = createSecretBoxFromKey(Buffer.alloc(32, 38))
  const otherBox = createSecretBoxFromKey(Buffer.alloc(32, 39))

  test('交付面的远端：未缓存、无密文无易失、易失（按句柄与按仓储身份）、别的句柄、密文、旧版托管值', async () => {
    const remotes = createDevelopmentRepositoryRemotes({ db: harness.db, secretBox: box })
    expect(await remotes.resolve('missing')).toBeNull()
    const bare = await seedCachedRepo(harness.db, { urlEnc: null })
    expect(await remotes.resolve(bare)).toBeNull()
    rememberVolatileRepoUrl(harness.db, bare, 'https://volatile.example/repo.git')
    expect(await remotes.resolve(bare)).toEqual({
      remoteUrl: 'https://volatile.example/repo.git',
      defaultBranch: 'main',
    })
    // Production remembers through the repository workspace store, whose runtime identity is the same db handle.
    const viaStore = await seedCachedRepo(harness.db, { urlEnc: null })
    rememberVolatileRepoUrl(
      { runtimeIdentity: harness.db },
      viaStore,
      'https://store.example/repo.git',
    )
    expect(await remotes.resolve(viaStore)).toEqual({
      remoteUrl: 'https://store.example/repo.git',
      defaultBranch: 'main',
    })
    // Another handle's volatile URLs are not this handle's.
    const elsewhere = await seedCachedRepo(harness.db, { urlEnc: null })
    rememberVolatileRepoUrl(
      { runtimeIdentity: {} },
      elsewhere,
      'https://other-handle.example/repo.git',
    )
    expect(await remotes.resolve(elsewhere)).toBeNull()
    const sealed = await seedCachedRepo(harness.db, {
      urlEnc: box.seal('https://token@sealed.example/repo.git'),
    })
    expect(await remotes.resolve(sealed)).toEqual({
      remoteUrl: 'https://token@sealed.example/repo.git',
      defaultBranch: 'main',
    })
    const escrow = await seedCachedRepo(harness.db, { urlEnc: `${LEGACY_URL_ESCROW_PREFIX}6869` })
    expect(await remotes.resolve(escrow)).toBeNull()
  })

  test('webhook 的查询：未命中、解封成功、换了密钥、旧版托管值、不读易失 URL', async () => {
    const lookup = createWebhookCachedRepositoryLookup({ db: harness.db, secretBox: box })
    expect(await lookup.findByUrlHash('nothing-here')).toBeNull()
    const url = 'https://token@hooks.example/acme/widget.git'
    const sealed = await seedCachedRepo(harness.db, {
      urlEnc: box.seal(url),
      urlHash: 'rfc638-sealed',
    })
    expect(await lookup.findByUrlHash('rfc638-sealed')).toEqual({ id: sealed, url })
    const foreign = await seedCachedRepo(harness.db, {
      urlEnc: otherBox.seal(url),
      urlHash: 'rfc638-foreign',
    })
    expect(await lookup.findByUrlHash('rfc638-foreign')).toEqual({ id: foreign, url: null })
    const escrow = await seedCachedRepo(harness.db, {
      urlEnc: `${LEGACY_URL_ESCROW_PREFIX}6869`,
      urlHash: 'rfc638-escrow',
    })
    expect(await lookup.findByUrlHash('rfc638-escrow')).toEqual({ id: escrow, url: null })
    // The webhook lookup never reads the volatile URLs (the original unsealed without a scope).
    const bare = await seedCachedRepo(harness.db, { urlEnc: null, urlHash: 'rfc638-bare' })
    rememberVolatileRepoUrl(harness.db, bare, 'https://volatile.example/widget.git')
    expect(await lookup.findByUrlHash('rfc638-bare')).toEqual({ id: bare, url: null })
  })
})
