// RFC-639 — identity-access 的认证一族（RFC-294 S14 第二步）。锁三件接线，编译看不出来：
// ① 端点探测与 OIDC 登录取同一个端点模块（缓存只有一份；RFC-735 起登录路由拿的是 bootstrap 交入的适配器）；
// ② 凭据吊销回调必填，两个生产调用方都交了；
// ③ bootstrap 给两组认证路由交同一个配置对象。带负对照（伪造源码）。
// 归位本身（23 个旧位置、分层、public 面）由一般规则管：顶层名单、RFC-376 的分层与跨模块门、未消费 public 符号为零。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const IA = 'modules/identity-access/'

function read(srcRelative: string): string {
  return readFileSync(join(SRC, srcRelative), 'utf8')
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

/** A specifier resolved to a `src/`-relative stem (alias and relative forms), or null for packages. */
function targetOf(fromSrcRelative: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return specifier.slice(2).replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  return normalize(join(dirname(fromSrcRelative), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?tsx?$/, '')
}

/** The OIDC endpoint modules a file reaches (④ one module, one set of caches). */
function endpointsTargets(path: string, text: string): (string | null)[] {
  return specifiers(path, text)
    .map((specifier) => targetOf(path, specifier))
    .filter((target) => target?.endsWith('/oidc/endpoints') === true)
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

describe('RFC-639 ④ —— 拆分与装配', () => {
  test('探测与 OIDC 登录取同一个端点模块（缓存只有一份）', () => {
    const shared = [IA + 'infrastructure/oidc/endpoints']
    for (const file of ['providerProbe', 'signIn', 'identity']) {
      const path = `${IA}infrastructure/oidc/${file}.ts`
      expect([path, endpointsTargets(path, read(path))]).toEqual([path, shared])
    }
    // 登录路由自己不取端点，拿到的是 signIn.ts 那一份。
    const route = IA + 'inbound/http/oidcAuthRoutes.ts'
    expect(endpointsTargets(route, read(route))).toEqual([])
    expect(read('bootstrap/daemonHttpComposition.ts')).toContain('signIn: createOidcSignIn(),')
    expect(read(IA + 'composition/routes.ts')).toContain(
      "export { createOidcSignIn } from '../infrastructure/oidc/signIn'",
    )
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
})

describe('RFC-639 ⑤ 负对照：本文件的判据认得出伪造的违例', () => {
  test('endpointsTargets 与 optionalProperty 认得出另一个端点模块与可选属性', () => {
    expect(
      endpointsTargets(
        IA + 'inbound/http/x.ts',
        "import { discover } from '../../infrastructure/oidc/endpoints'\nimport { jwks } from '../oidc/endpoints'\nimport { z } from 'zod'",
      ),
    ).toEqual([IA + 'infrastructure/oidc/endpoints', IA + 'inbound/oidc/endpoints'])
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
})
