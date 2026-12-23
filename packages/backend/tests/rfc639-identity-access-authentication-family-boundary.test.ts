// RFC-639 — identity-access 的认证一族归位（RFC-294 S14 第二步）。
//
// 为什么存在：legacy `auth/` 除 `actor.ts`、`tokenRedaction.ts` 外的 18 个文件与五个认证 / OIDC / 用户路由迁入 identity-access，按内容分层：
// 纯规则 → domain，用例 → application，持久化、口令哈希与 OIDC 协议适配 → infrastructure，装配 → 模块根 `composition.ts`，路由 →
// `inbound/http`。另有四处收口：
// - 凭据准入不再接受数据库句柄，`compatibleAuthRuntime.ts` 删除；
// - `cli/` 改用自己声明的结构类型，口令哈希由 bootstrap 注入；
// - 路由迁入后没有模块外读者的四个 public 符号撤回，`public/commands.ts` 删除；
// - OIDC provider 服务的连通性探测拆进 infrastructure，经 application 的端口注入。
//
// 锁五件事：
// ① 23 个旧文件与 `public/commands.ts` 不在（`auth/` 下当时只剩 `actor.ts`、`tokenRedaction.ts`；RFC-642、RFC-643 起整个 `auth/` 都不在）。
//    全仓“没有说明符再解析到它们”的扫描登记在
//    `architecture/rfc624-migration-reference-guard.test.ts`（规则 `RFC639_RULE`，RFC-624 / RFC-629 的共用扫描）。
// ② 新文件按层：
//    - domain 的 import 逐条钉住；
//    - application 不取 infrastructure / composition / inbound / legacy 目录 / transport；
//    - 入站绑定不取 system-operations，配置端口只在 `authRoutes.ts` 声明一次；
//    - 组合根不取 `db/`、`ws/`、入站绑定与 OIDC 适配（这些只经只有转出的 `composition/routes.ts` 进 bootstrap 的 HTTP 装配），
//      所以 CLI、维护 worker 与大量用例取模块根时不会带进路由登记表和 OIDC 的模块级缓存；
//    - infrastructure 不取 composition；`cli/` 不取任何模块的 composition。
// ③ public 的收与放：
//    - 撤回的八个名字不在任何 identity-access public 文件里；`public/operations.ts` 只剩用户操作的句柄合同；
//    - 三个脱敏值当时由 legacy `auth/tokenRedaction.ts` 读（RFC-643 拆分它后撤回）；`mcp/server.ts`（RFC-644 起在 `platform/mcp/`）
//      自己声明审计端口，不取 identity-access 的审计类型。
// ④ 拆分与装配：
//    - provider 服务不再抓取，探测在 infrastructure，方法体逐字；探测与 OIDC 登录路由取同一个端点模块（缓存只有一份）；
//    - 测试夹具旧口令通道的开关是组装认证运行时的显式入参（RFC-651 起，原先按交入的数据库对象读）；凭据吊销回调必填（模块不带 WS
//      缺省）；两组认证路由收同一个配置对象；
//    - 五个凭据准入函数的第一个参数是认证运行时；口令哈希注入用户 CLI。
// ⑤ 负对照：本文件的每个判据（含具名的路径判定）都认得出伪造的违例，安全的兄弟路径不算。
//
// 覆盖范围（C12）：① 覆盖 23 个旧位置与 `auth/` 目录；② 的配置端口扫描覆盖整棵 `src`（语料下限 2,500），其余判据覆盖 identity-access 的
// 新文件、它的 infrastructure 与 `cli/`；③ 覆盖 identity-access 的全部 public 文件；④ 覆盖指定文件。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import ts from 'typescript'
import { RFC639_OLD } from './helpers/rfc624MigrationReferenceRules'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const IA = 'modules/identity-access/'

/** The 18 `auth/` files that left the legacy directory (17 moved, `compatibleAuthRuntime.ts` deleted). */
const OLD_AUTH_FILES = [
  'auth/application/authPersistence',
  'auth/application/authRuntime',
  'auth/application/maintenanceJobs',
  'auth/application/patPolicy',
  'auth/application/tokenCallAudit',
  'auth/application/tokenSnapshotRedaction',
  'auth/infrastructure/authPersistence',
  'auth/infrastructure/compatibleAuthRuntime',
  'auth/infrastructure/tokenCallAudit',
  'auth/composition',
  'auth/passwords',
  'auth/oidc/discovery',
  'auth/oidc/endpoints',
  'auth/oidc/flow',
  'auth/oidc/identity',
  'auth/oidc/providers',
  'auth/oidc/provisioning',
  'auth/oidc/tokens',
] as const
const OLD_ROUTES = [
  'routes/auth',
  'routes/users',
  'routes/oidc',
  'routes/oidc-auth',
  'routes/oidcResponse',
] as const

const DOMAIN_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  [IA + 'domain/authToken.ts']: ['@/platform/contracts/hash'],
  [IA + 'domain/patPolicy.ts']: ['@agent-workflow/shared'],
  [IA + 'domain/tokenSnapshotRedaction.ts']: ['@agent-workflow/shared'],
  [IA + 'domain/oidcProvisioning.ts']: ['@agent-workflow/shared'],
  // RFC-721 (RFC-294 W9-C2 step 1): the account error is a `DomainError` (one error family), so the domain file takes the
  // platform's error family — the only import it gains.
  [IA + 'domain/userAccessError.ts']: ['@/platform/errors/domainErrors'],
}
const APPLICATION_FILES = [
  IA + 'application/authRuntime.ts',
  IA + 'application/ports/authPersistence.ts',
  IA + 'application/tokenAuditMaintenanceJobs.ts',
  IA + 'application/tokenCallAudit.ts',
  IA + 'application/oidcProviders.ts',
  IA + 'application/ports/oidcProviderProbe.ts',
] as const
const INBOUND_FILES = [
  IA + 'inbound/http/authRoutes.ts',
  IA + 'inbound/http/userRoutes.ts',
  IA + 'inbound/http/oidcProviderRoutes.ts',
  IA + 'inbound/http/oidcAuthRoutes.ts',
  IA + 'inbound/http/oidcResponse.ts',
] as const
const WITHDRAWN_PUBLIC_NAMES = [
  'DrizzleOidcProviderRepository',
  'GetUserProfile',
  'OidcProviderRepository',
  'UpdateOwnProfile',
  'UpdateOwnProfileCommand',
  'UserAccessError',
  'UserAccessErrorKind',
  'parseLocalBearerHeader',
] as const
const ADMISSION_FUNCTIONS = [
  'resolveActorWithWsCredential',
  'resolveIdentity',
  'resolveActor',
  'reresolveIdentity',
  'reresolveActor',
] as const

function read(srcRelative: string): string {
  return readFileSync(join(SRC, srcRelative), 'utf8')
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

const srcRelative = (path: string) => relative(SRC, path).replaceAll('\\', '/')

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

/** A specifier resolved to a `src/`-relative stem (alias and relative forms), or null for packages. */
function targetOf(fromSrcRelative: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return specifier.slice(2).replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  return normalize(join(dirname(fromSrcRelative), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?tsx?$/, '')
}

/** Names a file exports: declarations, `export { a, b }` and `export { a } from '…'` (aliases by their exported name). */
function exportedNames(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const names: string[] = []
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) names.push(element.name.text)
      continue
    }
    const exported = ts.canHaveModifiers(statement)
      ? (ts.getModifiers(statement) ?? []).some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        )
      : false
    if (!exported) continue
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.push(statement.name.text)
  }
  return names.sort()
}

/** Interfaces named `name` declared in the file (top level). */
function interfaceDeclarations(path: string, text: string, name: string): number {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return source.statements.filter(
    (statement) => ts.isInterfaceDeclaration(statement) && statement.name.text === name,
  ).length
}

/** `function name(first: Type, …)` → `first: Type` for every top-level function in `names`. */
function firstParameters(path: string, text: string, names: readonly string[]): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return source.statements.flatMap((statement) =>
    ts.isFunctionDeclaration(statement) &&
    statement.name !== undefined &&
    names.includes(statement.name.text)
      ? [`${statement.name.text}(${statement.parameters[0]?.getText(source) ?? ''})`]
      : [],
  )
}

/** The argument texts of every call to `callee` inside the top-level function `owner`. */
function callArguments(path: string, text: string, owner: string, callee: string): string[][] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const out: string[][] = []
  const declaration = source.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === owner,
  )
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === callee)
      out.push(node.arguments.map((argument) => argument.getText(source)))
    node.forEachChild(visit)
  }
  if (declaration !== undefined) visit(declaration)
  return out
}

/** A package or path the RFC-639 application files must not take (② application layering). */
function applicationOffender(path: string, specifier: string): boolean {
  const target = targetOf(path, specifier)
  if (target === null) return specifier === 'hono' || specifier.startsWith('drizzle-orm')
  return (
    /^modules\/identity-access\/(?:infrastructure|composition|inbound)(?:\/|$)/.test(target) ||
    /^(?:auth|platform\/persistence\/sqlite|routes|ws|platform\/websocket|mcp|platform\/mcp|services)\//.test(
      target,
    )
  )
}

/** Another bounded context (② the inbound bindings take only identity-access). */
function intoOtherModule(path: string, specifier: string): boolean {
  const target = targetOf(path, specifier)
  return target !== null && /^modules\//.test(target) && !target.startsWith(IA)
}

/** What the module root must not load (②): `platform/persistence/sqlite/`, `ws/`, the inbound routes and the OIDC adapters. */
function rootOffender(path: string, specifier: string): boolean {
  const target = targetOf(path, specifier) ?? ''
  return (
    /^(?:platform\/persistence\/sqlite|ws|platform\/websocket)(?:\/|$)/.test(target) ||
    /^modules\/identity-access\/(?:inbound|infrastructure\/oidc)(?:\/|$)/.test(target)
  )
}

/** Any module's composition (② infrastructure and `cli/` take none). */
function intoComposition(path: string, specifier: string): boolean {
  return /^modules\/[^/]+\/composition(?:\/|$)/.test(targetOf(path, specifier) ?? '')
}

/** The OIDC endpoint modules a file reaches (④ one module, one set of caches). */
function endpointsTargets(path: string, text: string): (string | null)[] {
  return specifiers(path, text)
    .map((specifier) => targetOf(path, specifier))
    .filter((target) => target?.endsWith('/oidc/endpoints') === true)
}

/** Whether the shared scan's RFC-639 rule names an old location, by path or by one of its three old prefixes (①). */
function coveredByRule(path: string): boolean {
  return (
    (RFC639_OLD as readonly string[]).includes(path) ||
    ['auth/application/', 'auth/infrastructure/', 'auth/oidc/'].some((prefix) =>
      path.startsWith(prefix),
    )
  )
}

/** Top-level statements that are not `export … from '…'` (② `composition/routes.ts` holds nothing but re-exports). */
function nonReexportStatements(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return source.statements
    .filter(
      (statement) =>
        !(ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined),
    )
    .map((statement) => statement.getText(source))
}

/** Whether an interface's property is optional (`name?:`); null when the interface or property is absent (④). */
function optionalProperty(
  path: string,
  text: string,
  iface: string,
  property: string,
): boolean | null {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements)
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === iface)
      for (const member of statement.members)
        if (ts.isPropertySignature(member) && member.name.getText(source) === property)
          return member.questionToken !== undefined
  return null
}

describe('RFC-639 ① —— 旧文件不在', () => {
  test('18 个 auth/ 文件、五个路由与 identity-access 的 public/commands.ts 不在；auth/ 不在', () => {
    for (const target of [...OLD_AUTH_FILES, ...OLD_ROUTES, IA + 'public/commands'])
      expect([target, existsSync(join(SRC, `${target}.ts`))]).toEqual([target, false])
    // RFC-642 and RFC-643 retired the two files this RFC left behind, `auth/actor.ts` and `auth/tokenRedaction.ts`.
    expect(walk(join(SRC, 'auth')).map(srcRelative).sort()).toEqual([])
  })

  test('共用扫描的规则覆盖这些旧位置：单文件按路径，三个旧目录按前缀', () => {
    for (const target of [...OLD_AUTH_FILES, ...OLD_ROUTES, IA + 'public/commands'])
      expect([target, coveredByRule(target)]).toEqual([target, true])
  })

  // RFC-629: this rule's full-corpus scan is registered in architecture/rfc624-migration-reference-guard.test.ts.
})

describe('RFC-639 ② —— 新文件按层', () => {
  test('domain 的新文件只取 shared 与平台散列', () => {
    for (const [path, expected] of Object.entries(DOMAIN_IMPORTS))
      expect([path, specifiers(path, read(path)).sort()]).toEqual([path, [...expected]])
  })

  test('application 的新文件不取 infrastructure、composition、inbound、legacy 目录与 transport', () => {
    for (const path of APPLICATION_FILES) {
      const offenders = specifiers(path, read(path)).filter((specifier) =>
        applicationOffender(path, specifier),
      )
      expect([path, offenders]).toEqual([path, []])
    }
  })

  test('入站绑定不取 system-operations 与别的模块；配置端口全仓只在 authRoutes.ts 声明一次', () => {
    for (const path of INBOUND_FILES) {
      const otherModules = specifiers(path, read(path)).filter((specifier) =>
        intoOtherModule(path, specifier),
      )
      expect([path, otherModules]).toEqual([path, []])
    }
    // Whole-tree scan (corpus floor below): nobody else declares the port, so the two route files share one shape.
    const production = walk(SRC).map(srcRelative)
    expect(production.length).toBeGreaterThanOrEqual(2500)
    const declarers = production.filter((path) => {
      const text = read(path)
      return (
        text.includes('AuthenticationConfigurationReads') &&
        interfaceDeclarations(path, text, 'AuthenticationConfigurationReads') > 0
      )
    })
    expect(declarers).toEqual([IA + 'inbound/http/authRoutes.ts'])
    expect(
      specifiers(
        IA + 'inbound/http/oidcAuthRoutes.ts',
        read(IA + 'inbound/http/oidcAuthRoutes.ts'),
      ),
    ).toContain('./authRoutes')
  }, 60_000)

  test('组合根不取 db/、ws/、入站绑定与 OIDC 适配；composition/routes.ts 只有转出；infrastructure 与 cli/ 不取 composition', () => {
    const root = IA + 'composition.ts'
    expect(
      specifiers(root, read(root)).filter((specifier) => rootOffender(root, specifier)),
    ).toEqual([])
    const routes = IA + 'composition/routes.ts'
    expect(nonReexportStatements(routes, read(routes))).toEqual([])
    expect(exportedNames(routes, read(routes))).toEqual([
      // RFC-698: the OIDC login flow table's factory, which the daemon start builds once.
      'createOidcLoginFlows',
      'createOidcProviderProbe',
      'mountAuthRoutes',
      'mountOidcAuthRoutes',
      'mountOidcRoutes',
      'mountUserRoutes',
      'mountWhoamiRoute',
    ])
    const infrastructure = walk(join(SRC, 'modules', 'identity-access', 'infrastructure')).map(
      srcRelative,
    )
    expect(infrastructure.length).toBeGreaterThan(20)
    for (const path of infrastructure) {
      const found = specifiers(path, read(path)).filter((specifier) =>
        intoComposition(path, specifier),
      )
      expect([path, found]).toEqual([path, []])
    }
    const cli = walk(join(SRC, 'cli')).map(srcRelative)
    expect(cli.length).toBeGreaterThan(5)
    for (const path of cli) {
      const found = specifiers(path, read(path)).filter((specifier) =>
        intoComposition(path, specifier),
      )
      expect([path, found]).toEqual([path, []])
    }
  })
})

describe('RFC-639 ③ —— public 的收与放', () => {
  test('撤回的八个名字不在任何 identity-access public 文件里；operations.ts 只剩句柄合同', () => {
    const publicFiles = walk(join(SRC, 'modules', 'identity-access', 'public')).map(srcRelative)
    expect(publicFiles.length).toBeGreaterThanOrEqual(4)
    for (const path of publicFiles) {
      const leaked = exportedNames(path, read(path)).filter((name) =>
        (WITHDRAWN_PUBLIC_NAMES as readonly string[]).includes(name),
      )
      expect([path, leaked]).toEqual([path, []])
    }
    expect(exportedNames(IA + 'public/operations.ts', read(IA + 'public/operations.ts'))).toEqual([
      'IdentityUserOperations',
    ])
  })

  test('三个脱敏值已从 public/types 撤回（RFC-643）；MCP 传输不取 identity-access（RFC-644 起在 platform/mcp/）', () => {
    // RFC-639 offered them to the legacy auth/tokenRedaction.ts until it moved; RFC-643 split that file by owner and the
    // MCP record mask lives in @agent-workflow/shared, so the offer is withdrawn as RFC-639 design §5 planned.
    const offered = exportedNames(IA + 'public/types.ts', read(IA + 'public/types.ts'))
    for (const name of ['REDACTED', 'redactMcpRecord', 'redactRepoUrl'])
      expect([name, offered.includes(name)]).toEqual([name, false])
    // RFC-644: the MCP surface moved into platform/mcp and reads platform's own principal, so it takes nothing from
    // identity-access (no module at all); the audit port stays declared there (design §0 item 5, B2).
    const mcp = read('platform/mcp/server.ts')
    expect(
      specifiers('platform/mcp/server.ts', mcp).filter((specifier) =>
        (targetOf('platform/mcp/server.ts', specifier) ?? '').startsWith('modules/'),
      ),
    ).toEqual([])
    expect(interfaceDeclarations('platform/mcp/server.ts', mcp, 'McpTokenCallAudit')).toBe(1)
  })
})

describe('RFC-639 ④ —— 拆分与装配', () => {
  test('provider 服务不再抓取：探测在 infrastructure，方法体的关键语句都在（逐字对照由两道门做过），默认 fetcher 在那里', () => {
    const service = read(IA + 'application/oidcProviders.ts')
    for (const marker of [
      'resolveEndpoints',
      'timeoutSignal',
      'globalThis.fetch',
      'DrizzleOidcProviderRepository',
    ])
      expect([marker, service.includes(marker)]).toEqual([marker, false])
    expect(service).toContain('return await deps.prober.probe(provider, fetcher)')
    const probe = read(IA + 'infrastructure/oidc/providerProbe.ts')
    for (const line of [
      'fetcher: typeof fetch = globalThis.fetch,',
      'const eff = await resolveEndpoints(provider, { fetcher, forceFresh: true })',
      'const deadline = timeoutSignal(10_000)',
      "typeof jwksBody === 'object' && jwksBody !== null && Array.isArray(jwksBody.keys)",
      'eff.authorizationEndpoint !== null && eff.tokenEndpoint !== null && identityChannelReady,',
    ])
      expect([line, probe.includes(line)]).toEqual([line, true])
  })

  test('探测与 OIDC 登录路由取同一个端点模块（缓存只有一份）', () => {
    const shared = [IA + 'infrastructure/oidc/endpoints']
    for (const path of [
      IA + 'infrastructure/oidc/providerProbe.ts',
      IA + 'inbound/http/oidcAuthRoutes.ts',
    ])
      expect([path, endpointsTargets(path, read(path))]).toEqual([path, shared])
  })

  test('测试夹具旧口令通道的开关是可选的显式入参（RFC-651），组合根不按数据库句柄读它', () => {
    const root = IA + 'composition.ts'
    expect(
      optionalProperty(root, read(root), 'CreateAuthRuntimeInput', 'legacyDaemonTestAccess'),
    ).toBe(true)
    expect(
      callArguments(root, read(root), 'createAuthRuntimeFor', 'legacyDaemonTestAccessFor'),
    ).toEqual([])
    expect(read(root)).toContain(
      'allowLegacyDaemonTestAccess: input.legacyDaemonTestAccess === true,',
    )
    expect(existsSync(join(SRC, IA + 'infrastructure/legacyDaemonTestAccess.ts'))).toBe(false)
  })

  test('凭据吊销回调必填：模块不带 WS 缺省，两个生产调用方都交了', () => {
    const root = IA + 'composition.ts'
    expect(
      optionalProperty(root, read(root), 'CreateAuthRuntimeInput', 'onCredentialRevoked'),
    ).toBe(false)
    expect(read('bootstrap/daemonModules/providerCore.ts')).toContain(
      'onCredentialRevoked: input.onCredentialRevoked,',
    )
    expect(read('bootstrap/commandBootstraps.ts')).toContain(
      'onCredentialRevoked: () => undefined,',
    )
  })

  test('bootstrap 给两组认证路由交同一个配置对象；OIDC provider 服务经组合根装配，探测由 HTTP 装配交入', () => {
    const http = read('bootstrap/daemonHttpComposition.ts')
    for (const group of ['auth', 'oidcAuth'])
      expect([
        group,
        http.includes(`${group}: Object.freeze({\n        deps: Object.freeze({ configuration }),`),
      ]).toEqual([group, true])
    expect(http).toContain('const oidcProviders = createOidcProvidersFor({')
    expect(http).toContain('prober: createOidcProviderProbe(),')
    expect(specifiers('bootstrap/daemonHttpComposition.ts', http)).toContain(
      '@/modules/identity-access/composition/routes',
    )
    expect(specifiers('bootstrap/httpRoutes.ts', read('bootstrap/httpRoutes.ts'))).toContain(
      '@/modules/identity-access/composition/routes',
    )
  })

  test('五个凭据准入函数的第一个参数是认证运行时', () => {
    const path = IA + 'infrastructure/local/localCredentialAdmission.ts'
    expect(firstParameters(path, read(path), ADMISSION_FUNCTIONS).sort()).toEqual(
      ADMISSION_FUNCTIONS.map((name) => `${name}(auth: AuthRuntime)`).sort(),
    )
  })

  test('用户 CLI 的口令哈希由 bootstrap 注入，cli/ 不再持有它', () => {
    const userBootstrap = read('cli/userBootstrap.ts')
    expect(userBootstrap).toContain('readonly hashPassword: (plaintext: string) => Promise<string>')
    expect(userBootstrap).toContain('passwordHash: await bootstrap.hashPassword(input.password),')
    const commands = read('bootstrap/commandBootstraps.ts')
    expect(commands).toContain('    hashPassword,\n    async shutdown() {')
  })
})

describe('RFC-639 ⑤ 负对照：本文件的判据认得出伪造的违例', () => {
  test('specifiers 与 targetOf：别名、相对路径、动态 import 与 mock.module 都认得出，字符串里的路径不算', () => {
    const path = IA + 'application/probe.ts'
    const fabricated = [
      "import { createAuthRuntimeFor } from '../composition'",
      "import type { Config } from '@/modules/system-operations/public/queries'",
      "const lazy = () => import('../infrastructure/passwords')",
      "mock.module('@/platform/persistence/sqlite/databaseClient', () => ({}))",
      "const quoted = 'from \\'@/auth/passwords\\''",
    ].join('\n')
    const found = specifiers(path, fabricated)
    expect(found).toEqual([
      '../composition',
      '@/modules/system-operations/public/queries',
      '../infrastructure/passwords',
      '@/platform/persistence/sqlite/databaseClient',
    ])
    expect(found.map((specifier) => targetOf(path, specifier))).toEqual([
      IA + 'composition',
      'modules/system-operations/public/queries',
      IA + 'infrastructure/passwords',
      'platform/persistence/sqlite/databaseClient',
    ])
  })

  test('exportedNames：认得出声明、转出与别名，注释里的名字不算', () => {
    const fabricated = [
      'export class UserAccessError extends Error {}',
      "export { parseLocalBearerHeader } from '../domain/localBearerCredential'",
      "export { GetUserProfile as Profile } from '../application/queries/getUserProfile'",
      'export type UserAccessErrorKind = string',
      '// export interface OidcProviderRepository {}',
    ].join('\n')
    expect(exportedNames(IA + 'public/types.ts', fabricated)).toEqual([
      'Profile',
      'UserAccessError',
      'UserAccessErrorKind',
      'parseLocalBearerHeader',
    ])
  })

  test('具名路径判定：伪造的违例全部认出，安全的兄弟路径不算', () => {
    const app = IA + 'application/probe.ts'
    const forbidden = [
      '../composition',
      '../infrastructure/passwords',
      '../inbound/http/authRoutes',
      '@/platform/persistence/sqlite/databaseClient',
      '@/platform/websocket/revalidation',
      '@/auth/actor',
      'hono',
      'drizzle-orm/sqlite-core',
    ]
    expect(forbidden.filter((specifier) => applicationOffender(app, specifier))).toEqual(forbidden)
    expect(
      [
        './ports/oidcProviderProbe',
        '../domain/patPolicy',
        '../public/participants',
        '@/platform/logging/logger',
        '@agent-workflow/shared',
        'ulid',
      ].filter((specifier) => applicationOffender(app, specifier)),
    ).toEqual([])
    const inbound = IA + 'inbound/http/probe.ts'
    const foreign = [
      '@/modules/system-operations/public/queries',
      '../../../source-control/public/types',
    ]
    expect(foreign.filter((specifier) => intoOtherModule(inbound, specifier))).toEqual(foreign)
    expect(
      [
        '../../public/participants',
        '@/modules/identity-access/domain/patPolicy',
        '@/routes/registry',
      ].filter((specifier) => intoOtherModule(inbound, specifier)),
    ).toEqual([])
    const root = IA + 'composition.ts'
    const heavy = [
      '@/platform/persistence/sqlite/databaseClient',
      '@/platform/websocket/revalidation',
      './inbound/http/authRoutes',
      './infrastructure/oidc/providerProbe',
    ]
    expect(heavy.filter((specifier) => rootOffender(root, specifier))).toEqual(heavy)
    expect(
      [
        './infrastructure/authPersistence',
        './application/oidcProviders',
        './composition/schema',
        '@/platform/persistence/databaseTransaction',
      ].filter((specifier) => rootOffender(root, specifier)),
    ).toEqual([])
    const infra = IA + 'infrastructure/local/probe.ts'
    const compositions = [
      '../../composition',
      '@/modules/identity-access/composition/routes',
      '../../../source-control/composition',
    ]
    expect(compositions.filter((specifier) => intoComposition(infra, specifier))).toEqual(
      compositions,
    )
    expect(
      ['../../application/authRuntime', '@/modules/identity-access/public/types'].filter(
        (specifier) => intoComposition(infra, specifier),
      ),
    ).toEqual([])
    expect(
      endpointsTargets(
        IA + 'infrastructure/oidc/probe.ts',
        "import { resolveEndpoints } from './endpoints'\nimport { flow } from './flow'\nimport { old } from '../../../../auth/oidc/endpoints'",
      ),
    ).toEqual([IA + 'infrastructure/oidc/endpoints', 'auth/oidc/endpoints'])
    expect(
      [
        'auth/oidc/flow',
        'routes/oidc-auth',
        'auth/actor',
        'auth/tokenRedaction',
        'routes/registry',
      ].map(coveredByRule),
    ).toEqual([true, true, false, false, false])
  })

  test('nonReexportStatements 与 optionalProperty 认得出混进来的实现与可选属性', () => {
    expect(
      nonReexportStatements(
        'x.ts',
        "export { a } from './a'\nexport function b() {}\nconst c = 1\nexport { d }",
      ),
    ).toEqual(['export function b() {}', 'const c = 1', 'export { d }'])
    expect(
      optionalProperty(
        'x.ts',
        'interface I { readonly cb?: () => void; readonly db: unknown }',
        'I',
        'cb',
      ),
    ).toBe(true)
    expect(optionalProperty('x.ts', 'interface I { readonly cb: () => void }', 'I', 'cb')).toBe(
      false,
    )
    expect(
      optionalProperty('x.ts', 'interface J { readonly cb: () => void }', 'I', 'cb'),
    ).toBeNull()
  })

  test('interfaceDeclarations、firstParameters 与 callArguments 认得出别处的声明、旧的联合参数与换了的实参', () => {
    expect(
      interfaceDeclarations(
        'x.ts',
        'export interface AuthenticationConfigurationReads { read(): unknown }\n// interface AuthenticationConfigurationReads {}',
        'AuthenticationConfigurationReads',
      ),
    ).toBe(1)
    expect(
      firstParameters(
        'x.ts',
        'export async function resolveActor(authOrDb: AuthRuntime | CompatibleAuthRuntimeInput, raw: string) {}',
        ADMISSION_FUNCTIONS,
      ),
    ).toEqual(['resolveActor(authOrDb: AuthRuntime | CompatibleAuthRuntimeInput)'])
    expect(
      callArguments(
        'x.ts',
        'export function createAuthRuntimeFor(input) { return legacyDaemonTestAccessFor(snapshot(input.db)) }',
        'createAuthRuntimeFor',
        'legacyDaemonTestAccessFor',
      ),
    ).toEqual([['snapshot(input.db)']])
  })
})
