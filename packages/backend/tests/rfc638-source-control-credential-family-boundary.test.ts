// RFC-638 — source-control 的仓库凭据一族归位（RFC-294 S14 第一步）。
//
// 为什么存在：`services/` 的最后一个文件 `services/repoCredentials.ts`（RFC-204 的仓库 URL 封存）按内容分层迁入 source-control
// （封存闸门是用例 → application；旧版托管值的解码是纯规则 → domain；解封与按句柄身份记的易失 URL 是端口实现 → infrastructure）；
// development-automation 的交付 provider 与 integration 的 webhook 仓库认领不再直接读 source-control 的 `cached_repos`、也不再自己解封，
// 各自声明端口、由 bootstrap 交入 source-control 的实现；账户推送凭据路由迁入 source-control 的 `inbound/http`；source-control 的
// `public/operations.ts` 删除；system-operations 用自己声明的备份准备端口（越 DAG 的 offered 边销账）。锁五件事：
// ① 五个旧文件不在（含 integration 只剩探测类型、没有读者了的 `public/types.ts`），`services/` 下没有源文件；全仓“没有说明符再解析到它们”的扫描登记在
//    `architecture/rfc624-migration-reference-guard.test.ts`（规则 `RFC638_RULE`，RFC-624 / RFC-629 的共用扫描）。
// ② 新文件按层：application 与 domain 的 import 逐条钉住；`unsealRepoUrl` 与易失表只在 source-control 的 infrastructure 声明。
// ③ development-automation 与 integration 的两个文件不读 `cached_repos`、不解封、不取 source-control 的任何文件；system-operations 的
//    组合根不取 source-control；source-control 的 public 不再声明两个备份类型。
// ④ 装配：bootstrap 把两个读取实现交给消费方；`bootstrap/httpRoutes.ts` 经 source-control 的组合根挂账户推送凭据路由。
// ⑤ 行为：integration 的认领规则（已核对 / 碰撞 / 无法核对 / 未登记 / 自动登记 / file:// 拒绝），source-control 的两个读取实现在
//    两种 provider 上的结局与原实现一致。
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
import {
  rememberVolatileRepoUrl,
  sealRepoUrl,
} from '@/modules/source-control/infrastructure/repositoryUrlSealing'
import { LEGACY_URL_ESCROW_PREFIX } from '@/modules/source-control/domain/repositoryUrlEscrow'
import { createWebhookRepositoryResolver } from '@/modules/integration/application/webhookRepositoryResolution'
import type { WebhookCachedRepositoryLookup } from '@/modules/integration/application/ports/webhookCachedRepositoryLookup'
import { describeEachProvider } from './helpers/eachProvider'
import { RFC638_OLD } from './helpers/rfc624MigrationReferenceRules'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')

const OLD_TARGETS = RFC638_OLD

const SEALING_APP = 'modules/source-control/application/repositoryCredentialSealing.ts'
const ESCROW_DOMAIN = 'modules/source-control/domain/repositoryUrlEscrow.ts'
const URL_SEALING = 'modules/source-control/infrastructure/repositoryUrlSealing.ts'
const CREDENTIAL_READS = 'modules/source-control/infrastructure/cachedRepositoryCredentialReads.ts'
const ACCOUNT_ROUTES =
  'modules/source-control/inbound/http/accountRepositoryTransportCredentialRoutes.ts'
const DELIVERY_PROVIDER =
  'modules/development-automation/infrastructure/developmentDeliveryProvider.ts'
const WEBHOOK_RESOLUTION = 'modules/integration/application/webhookRepositoryResolution.ts'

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

/**
 * Every module specifier a file names on the syntax tree — imports, re-exports, `import('…')`, `require('…')` and
 * `mock.module('…')` — so paths quoted inside other strings never count.
 */
function specifiers(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier))
      out.push(node.moduleSpecifier.text)
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    )
      out.push(node.moduleSpecifier.text)
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression.getText(source)
      const first = node.arguments[0]!
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          callee === 'require' ||
          callee === 'mock.module') &&
        ts.isStringLiteralLike(first)
      )
        out.push(first.text)
    }
    node.forEachChild(visit)
  }
  visit(source)
  return out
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

describe('RFC-638 ① —— 五个旧文件不在，也没有说明符再解析到它们', () => {
  test('旧文件不存在；services/ 下不再有源文件', () => {
    for (const target of OLD_TARGETS)
      expect([target, existsSync(join(SRC, `${target}.ts`))]).toEqual([target, false])
    // 判据是「services/ 下没有源文件」而不是「目录不存在」：git 不跟踪空目录，旧检出可能留下空壳（同 RFC-437 / RFC-443）。
    const legacyDir = join(SRC, 'services')
    expect(existsSync(legacyDir) ? walk(legacyDir) : []).toEqual([])
  })

  // RFC-629: this rule's full-corpus scan is registered in architecture/rfc624-migration-reference-guard.test.ts.
})

describe('RFC-638 ② —— 新文件按层', () => {
  test('封存闸门（application）只取 shared、平台合同 / 日志 / 错误、本模块的 domain 与端口', () => {
    expect(specifiers(SEALING_APP, read(SEALING_APP)).sort()).toEqual([
      '../domain/repositoryUrlEscrow',
      '../ports/repositoryWorkspaceStore',
      '@/platform/contracts/hash',
      '@/platform/contracts/secretBox',
      '@/platform/errors/domainErrors',
      '@/platform/logging/logger',
      '@/platform/logging/redact',
      '@agent-workflow/shared',
    ])
  })

  test('旧版托管值的解码（domain）只取错误类与 node:util', () => {
    expect(specifiers(ESCROW_DOMAIN, read(ESCROW_DOMAIN)).sort()).toEqual([
      '@/platform/errors/domainErrors',
      'node:util',
    ])
  })

  test('integration 的认领用例（application）只取本模块端口与用例、平台散列 / 日志与 shared', () => {
    expect(specifiers(WEBHOOK_RESOLUTION, read(WEBHOOK_RESOLUTION)).sort()).toEqual([
      './ports/webhookCachedRepositoryLookup',
      './ports/webhookDispatcher',
      './webhookDispatch',
      '@/platform/contracts/hash',
      '@/platform/logging/logger',
      '@agent-workflow/shared',
    ])
  })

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
            'sealRepoUrl',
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
      sealRepoUrl: [URL_SEALING],
      unsealRepoUrl: [URL_SEALING],
    })
  }, 60_000)
})

describe('RFC-638 ③ —— 跨 context 的读取与类型边消失', () => {
  test('交付 provider 与 webhook 认领不读 cached_repos、不解封、不取 source-control', () => {
    for (const path of [DELIVERY_PROVIDER, WEBHOOK_RESOLUTION]) {
      const text = read(path)
      expect([path, /\bcachedRepos\b/.test(text), text.includes('unsealRepoUrl')]).toEqual([
        path,
        false,
        false,
      ])
      expect([
        path,
        specifiers(path, text).filter(
          (s) => s.includes('source-control') || s.startsWith('@/services/'),
        ),
      ]).toEqual([path, []])
    }
    expect(read(WEBHOOK_RESOLUTION).includes('tablesOf')).toBe(false)
    expect(read(DELIVERY_PROVIDER).includes('secretBox')).toBe(false)
  })

  test('两个读取的实现在 source-control 的 infrastructure；组合根转出它们', () => {
    const reads = read(CREDENTIAL_READS)
    expect(declaredFunctions(CREDENTIAL_READS, reads).sort()).toEqual([
      'createDevelopmentRepositoryRemotes',
      'createWebhookCachedRepositoryLookup',
    ])
    expect(read('modules/source-control/composition.ts')).toContain(
      "} from './infrastructure/cachedRepositoryCredentialReads'",
    )
  })

  test('system-operations 的组合根用自己的备份端口，不取 source-control', () => {
    const composition = 'modules/system-operations/composition.ts'
    expect(
      specifiers(composition, read(composition)).filter((s) => s.includes('source-control')),
    ).toEqual([])
    expect(read(composition)).toContain(
      "import type { RepositoryBackupPreparation } from './application/ports/repositoryBackupPreparation'",
    )
  })

  test('source-control 的 public 不再声明两个备份类型，也没有 operations 入口', () => {
    const participants = read('modules/source-control/public/participants.ts')
    expect(participants.includes('RepositoryBackupPreparationParticipant')).toBe(false)
    expect(participants.includes('RepositoryCredentialSealingReceipt')).toBe(false)
    expect(readdirSync(join(SRC, 'modules', 'source-control', 'public')).sort()).toEqual([
      'commands.ts',
      'participants.ts',
      'queries.ts',
      'types.ts',
    ])
  })

  test('账户推送凭据路由在 source-control 的 inbound 里，探测端口由它自己声明，不取 integration', () => {
    const route = read(ACCOUNT_ROUTES)
    expect(
      specifiers(ACCOUNT_ROUTES, route).filter((s) => s.includes('modules/integration')),
    ).toEqual([])
    expect(route).toContain('export interface RepositoryCredentialIdentityProbe {')
    expect(route).toContain('readonly connectionProbe: RepositoryCredentialIdentityProbe')
  })
})

describe('RFC-638 ③′ —— 原样迁移的可观察细节', () => {
  test('日志服务名不变：两个 source-control 文件仍是 repo-credentials，integration 的认领仍是 webhook-repository-resolver', () => {
    expect(read(SEALING_APP)).toContain("createLogger('repo-credentials')")
    expect(read(URL_SEALING)).toContain("createLogger('repo-credentials')")
    expect(read(WEBHOOK_RESOLUTION)).toContain("createLogger('webhook-repository-resolver')")
  })

  test('账户推送凭据的限流器仍在挂载函数里构造（每份应用一个，不是模块级）', () => {
    expect(limiterConstructionSites(ACCOUNT_ROUTES, read(ACCOUNT_ROUTES))).toEqual([
      'mountAccountRepositoryTransportCredentialRoutes',
    ])
  })
})

describe('RFC-638 负对照：本文件的三个判据认得出伪造的违例', () => {
  test('specifiers：别名、相对路径、动态 import 与 mock.module 都认得出，字符串里的路径不算', () => {
    const fabricated = [
      "import { unsealRepoUrl } from '@/modules/source-control/infrastructure/repositoryUrlSealing'",
      "const lazy = () => import('../../source-control/public/participants')",
      "mock.module('@/services/repoCredentials', () => ({}))",
      "const quoted = 'from \\'@/modules/source-control/composition\\''",
    ].join('\n')
    expect(specifiers('modules/integration/application/probe.ts', fabricated)).toEqual([
      '@/modules/source-control/infrastructure/repositoryUrlSealing',
      '../../source-control/public/participants',
      '@/services/repoCredentials',
    ])
  })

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

describe('RFC-638 ④ —— 装配', () => {
  test('bootstrap 把两个读取实现交给消费方', () => {
    const credentials = read('bootstrap/daemonModules/repositoryCredentials.ts')
    expect(credentials).toMatch(
      /createDevelopmentDeliveryProvider\(\{\s*db: input\.db,\s*repositories: createDevelopmentRepositoryRemotes\(\{ db: input\.db, secretBox: input\.secretBox \}\),/,
    )
    const integration = read('bootstrap/daemonModules/integration.ts')
    expect(integration).toMatch(
      /composeWebhookDispatchCore\(\s*input\.db,\s*createWebhookCachedRepositoryLookup\(\{ db: input\.db, secretBox: input\.secretBox \}\),/,
    )
  })

  test('bootstrap/httpRoutes.ts 经 source-control 的组合根挂账户推送凭据路由', () => {
    const server = read('bootstrap/httpRoutes.ts')
    const importBlock = server.slice(
      server.lastIndexOf(
        'import {',
        server.indexOf("} from '@/modules/source-control/composition'"),
      ),
      server.indexOf("} from '@/modules/source-control/composition'"),
    )
    expect(importBlock).toContain('mountAccountRepositoryTransportCredentialRoutes,')
    expect(server.includes('routes/accountRepositoryTransportCredentials')).toBe(false)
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
      urlEnc: sealRepoUrl(box, 'https://token@sealed.example/repo.git'),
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
      urlEnc: sealRepoUrl(box, url),
      urlHash: 'rfc638-sealed',
    })
    expect(await lookup.findByUrlHash('rfc638-sealed')).toEqual({ id: sealed, url })
    const foreign = await seedCachedRepo(harness.db, {
      urlEnc: sealRepoUrl(otherBox, url),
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
