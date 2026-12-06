// RFC-642 — 退役 legacy `auth/actor.ts`（RFC-294 S14 第五步）。
//
// 为什么存在：仓里被取用最多的 legacy 文件 `auth/actor.ts` 带三样东西：`Actor` 类型、从 Hono 上下文取主体的 `actorOf` /
// `tryActorOf`、按角色与 PAT 授权矩阵铸主体的 `buildActor`（另有零调用的 `restoreActorSnapshot`）。它退役后：
//   - 每个使用方 context 在自己的 `application/ports/actor.ts` 声明一次 `Actor = AuthenticatedAuthoritySnapshot`（identity-access
//     public，以类型取），本 context 其余文件从这里取；identity-access 用原名；
//   - 取用函数是 platform/http 的泛型 `requestPrincipalOf` / `tryRequestPrincipalOf`，读法、强转、401 与旧函数相同；
//   - 生产代码不再共享铸造函数：memory 的组合是它 application 层的纯函数 `actorFromAccount`，用例夹具在
//     `tests/helpers/auth/actor.ts`。
//
// 锁五件事：
// ① 旧文件不在；全仓“没有说明符再解析到它”的扫描登记在 `architecture/rfc624-migration-reference-guard.test.ts`（`RFC642_RULE`）。
// ② 类型：生产代码里声明 `Actor` / `ActorSource` / `ActorUser` 的，除各 context 的 ports 文件（每个只有这一个别名与可选的
//    来源类型）外，只有 development-automation application 里四个早已存在的私有别名（`type Actor = DirectAuthenticatedAuthority`，
//    RFC-497 起，指受信授权而不是请求主体），逐个钉死；模块文件取 `Actor` 只取本模块的 ports 文件；resource-catalog 的两个作者门
//    不取 application。
// ③ 取用：两个泛型函数返回放进上下文的同一个对象；缺主体时 401、消息不变；生产代码里没有 `actorOf` / `tryActorOf` 的声明。
// ④ 铸造：生产代码里没有 `buildActor` / `restoreActorSnapshot`；memory 的 `currentActor` 经 `actorFromAccount` 组合，且这是
//    唯一一处调用；它与用例助手的 `buildActor` 对 session、PAT、daemon 三种输入给出相同的结果。
// ⑤ 负对照：②④ 的判据认得出伪造的违例。
//
// 覆盖范围（C12）：②③④ 的扫描覆盖 `packages/backend/src` 的全部源文件。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import { Hono } from 'hono'
import type { Permission } from '@agent-workflow/shared'
import ts from 'typescript'
import { buildActor, type Actor } from './helpers/auth/actor'
import { UnauthorizedError } from '@/platform/errors/domainErrors'
import {
  REQUEST_PRINCIPAL_KEY,
  requestPrincipalOf,
  tryRequestPrincipalOf,
} from '@/platform/http/requestPrincipal'
import { actorFromAccount } from '@/modules/memory/application/actorFromAccount'
import { RFC642_OLD, RFC642_RULE } from './helpers/rfc624MigrationReferenceRules'
import { httpStatusOf } from '@/platform/http/errorStatus'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const IA_PARTICIPANTS = '@/modules/identity-access/public/participants'
const PORT = /^modules\/([^/]+)\/application\/ports\/actor$/
const ACTOR_NAMES = new Set(['Actor', 'ActorSource', 'ActorUser'])

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

const srcRelative = (path: string) => relative(SRC, path).replaceAll('\\', '/')
const parse = (path: string, text: string) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)

const PRODUCTION = walk(SRC).map((path) => ({
  path: srcRelative(path),
  text: readFileSync(path, 'utf8'),
}))

function targetOf(fromSrcRelative: string, specifier: string): string | null {
  if (specifier.startsWith('@/')) return specifier.slice(2).replace(/\.[cm]?tsx?$/, '')
  if (!specifier.startsWith('.')) return null
  return normalize(join(dirname(fromSrcRelative), specifier))
    .replaceAll('\\', '/')
    .replace(/\.[cm]?tsx?$/, '')
}

const contextOf = (path: string) => /^modules\/([^/]+)\//.exec(path)?.[1] ?? null

/** Type aliases and interfaces named like the retired actor types, anywhere in a file (②). */
function actorDeclarations(path: string, text: string): string[] {
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
      ACTOR_NAMES.has(node.name.text)
    )
      out.push(`${path}#${node.name.text}`)
    node.forEachChild(visit)
  }
  visit(parse(path, text))
  return out
}

/** Where a file takes a binding named `Actor` / `ActorSource` from: `<file> <- <target>` (②). */
function actorImports(path: string, text: string): string[] {
  const out: string[] = []
  for (const statement of parse(path, text).statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements)
      if (ACTOR_NAMES.has(element.name.text))
        out.push(
          `${path} <- ${targetOf(path, statement.moduleSpecifier.text) ?? statement.moduleSpecifier.text}`,
        )
  }
  return out
}

/** A module file that takes an actor name from anywhere but its own context's port (②). */
function foreignActorImport(entry: string): boolean {
  const [path, target] = entry.split(' <- ') as [string, string]
  const context = contextOf(path)
  if (context === null || context === 'identity-access') return false
  return PORT.exec(target)?.[1] !== context
}

/** A port file's statements, as text: the one type import and the aliases (②). */
function portShape(path: string, text: string): string[] {
  return parse(path, text).statements.map((statement) =>
    statement.getText().replace(/\s+/g, ' ').trim(),
  )
}
const PORT_SHAPE = [
  `import type { AuthenticatedAuthoritySnapshot } from '${IA_PARTICIPANTS}'`,
  'export type Actor = AuthenticatedAuthoritySnapshot',
]
const PORT_SOURCE = "export type ActorSource = Actor['source']"

/** Functions or variables that declare one of `names` (③④). */
function declaresAny(path: string, text: string, names: ReadonlySet<string>): string[] {
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      names.has(node.name.text)
    )
      out.push(`${path}#${node.name.text}`)
    node.forEachChild(visit)
  }
  visit(parse(path, text))
  return out
}

/** Whether a file calls the bare identifier `name(...)` (④); comments, strings and `x.name()` do not count. */
function callsIn(path: string, text: string, name: string): boolean {
  if (!text.includes(name)) return false
  let found = false
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === name
    )
      found = true
    if (!found) node.forEachChild(visit)
  }
  visit(parse(path, text))
  return found
}

/** Production files that call `name(...)` (④). */
function callers(name: string): string[] {
  return PRODUCTION.filter(({ path, text }) => callsIn(path, text, name))
    .map(({ path }) => path)
    .sort()
}

/**
 * Development-automation's application kept four private aliases named `Actor` for the trusted authority its pilots
 * receive (RFC-497): `type Actor = DirectAuthenticatedAuthority`, not exported. They predate RFC-642 and mean something
 * else than the request principal, so ② pins them exactly instead of counting them as ports.
 */
const PRIVATE_AUTHORITY_ALIASES = [
  'modules/development-automation/application/activityOperations.ts#Actor',
  'modules/development-automation/application/configOperationHandlers.ts#Actor',
  'modules/development-automation/application/configOperations.ts#Actor',
  'modules/development-automation/application/missionOperations.ts#Actor',
]

describe('RFC-642 ① —— 旧文件不在', () => {
  test('auth/actor.ts 不在；共用扫描的规则按路径覆盖它', () => {
    expect([...RFC642_OLD]).toEqual(['auth/actor'])
    expect(RFC642_RULE.oldPaths).toEqual(['auth/actor'])
    expect(existsSync(join(SRC, 'auth/actor.ts'))).toBe(false)
  })

  // RFC-629: this rule's full-corpus scan is registered in architecture/rfc624-migration-reference-guard.test.ts.
})

describe('RFC-642 ② —— 类型：每个 context 一处声明', () => {
  test('生产代码里声明 actor 类型名的只有各 context 的 ports 文件（每个只有这一个别名）与四个钉死的私有授权别名', () => {
    expect(PRODUCTION.length).toBeGreaterThan(3000)
    const declared = PRODUCTION.flatMap(({ path, text }) => actorDeclarations(path, text))
    const pinned = declared.filter((entry) => PRIVATE_AUTHORITY_ALIASES.includes(entry))
    expect(pinned.sort()).toEqual(PRIVATE_AUTHORITY_ALIASES)
    for (const entry of PRIVATE_AUTHORITY_ALIASES) {
      const path = entry.split('#')[0]!
      const text = readFileSync(join(SRC, path), 'utf8')
      expect([path, text.includes('\ntype Actor = DirectAuthenticatedAuthority\n')]).toEqual([
        path,
        true,
      ])
      expect([path, /export\s+(?:type\s+)?\{[^}]*\bActor\b/.test(text)]).toEqual([path, false])
    }
    const ports = [
      ...new Set(
        declared
          .filter((entry) => !PRIVATE_AUTHORITY_ALIASES.includes(entry))
          .map((entry) => entry.split('#')[0]!),
      ),
    ].sort()
    expect(ports.every((path) => PORT.test(path.replace(/\.ts$/, '')))).toBe(true)
    expect(ports.length).toBe(17)
    for (const path of ports) {
      const shape = portShape(path, readFileSync(join(SRC, path), 'utf8'))
      expect([path, shape.slice(0, 2)]).toEqual([path, PORT_SHAPE])
      expect([path, shape.slice(2).every((statement) => statement === PORT_SOURCE)]).toEqual([
        path,
        true,
      ])
      expect([path, shape.length <= 3]).toEqual([path, true])
    }
  })

  test('模块文件取 actor 类型只取本模块的 ports 文件；每个 ports 文件都有本模块的读者', () => {
    const imports = PRODUCTION.flatMap(({ path, text }) => actorImports(path, text))
    expect(imports.length).toBeGreaterThan(150)
    expect(imports.filter(foreignActorImport)).toEqual([])
    const consumers = new Set(
      imports
        .map((entry) => entry.split(' <- ')[0]!)
        .map(contextOf)
        .filter((context): context is string => context !== null && context !== 'identity-access'),
    )
    const ports = PRODUCTION.map(({ path }) => PORT.exec(path.replace(/\.ts$/, ''))?.[1])
      .filter((context): context is string => context !== undefined)
      .sort()
    expect([...consumers].sort()).toEqual(ports)
  })

  test('identity-access 用自己的 public 快照，不取任何 actor 别名；resource-catalog 的两个作者门不取 application', () => {
    const ia = PRODUCTION.filter(({ path }) => path.startsWith('modules/identity-access/'))
    expect(ia.length).toBeGreaterThan(50)
    expect(ia.flatMap(({ path, text }) => actorImports(path, text))).toEqual([])
    for (const gate of ['scriptAuthorGate', 'codeHostAuthorGate']) {
      const path = `modules/resource-catalog/domain/${gate}.ts`
      const text = readFileSync(join(SRC, path), 'utf8')
      const reached = parse(path, text)
        .statements.filter(ts.isImportDeclaration)
        .map((statement) => targetOf(path, (statement.moduleSpecifier as ts.StringLiteral).text))
      expect([gate, reached.filter((target) => target?.includes('/application/'))]).toEqual([
        gate,
        [],
      ])
      expect(text).toContain('actor: ResourceAclActorProjection }')
    }
  })
})

describe('RFC-642 ③ —— 取用', () => {
  test('两个泛型函数返回放进上下文的同一个对象；缺主体时 401、消息不变，try 版返回 null', async () => {
    const actor = buildActor({
      user: { id: 'u-642', username: 'u642', displayName: 'U', role: 'user', status: 'active' },
      source: 'session',
    })
    const seen: unknown[] = []
    const app = new Hono()
    app.get('/with', (c) => {
      c.set(REQUEST_PRINCIPAL_KEY as never, actor as never)
      seen.push(requestPrincipalOf<Actor>(c), tryRequestPrincipalOf<Actor>(c))
      return c.text('ok')
    })
    app.get('/without', (c) => {
      seen.push(tryRequestPrincipalOf<Actor>(c))
      try {
        requestPrincipalOf<Actor>(c)
        seen.push('no throw')
      } catch (error) {
        const failure = error as UnauthorizedError
        seen.push([failure instanceof UnauthorizedError, httpStatusOf(failure), failure.message])
      }
      return c.text('ok')
    })
    await app.request('/with')
    await app.request('/without')
    expect(seen[0]).toBe(actor)
    expect(seen[1]).toBe(actor)
    expect(seen.slice(2)).toEqual([null, [true, 401, 'no actor on context']])
  })

  test('生产代码里没有 actorOf / tryActorOf 的声明', () => {
    const names = new Set(['actorOf', 'tryActorOf'])
    expect(PRODUCTION.flatMap(({ path, text }) => declaresAny(path, text, names))).toEqual([])
  })
})

describe('RFC-642 ④ —— 铸造', () => {
  test('生产代码里没有 buildActor / restoreActorSnapshot；actorFromAccount 只有 memory 的 currentActor 一处调用', () => {
    const names = new Set(['buildActor', 'restoreActorSnapshot'])
    expect(PRODUCTION.flatMap(({ path, text }) => declaresAny(path, text, names))).toEqual([])
    expect(callers('buildActor')).toEqual([])
    expect(callers('actorFromAccount')).toEqual([
      'modules/memory/infrastructure/memoryCatalogOperations.ts',
    ])
    const operations = readFileSync(
      join(SRC, 'modules/memory/infrastructure/memoryCatalogOperations.ts'),
      'utf8',
    )
    const start = operations.indexOf('async function currentActor(')
    const end = operations.indexOf('\n}\n', start)
    expect(start).toBeGreaterThan(0)
    expect(operations.slice(start, end).replace(/\s+/g, ' ')).toMatch(
      /return actorFromAccount\(\{ user: account, source: actorSourceOf\(principal\.source\), additionalPermissions,? \}\)/,
    )
  })

  test('actorFromAccount 与用例助手的 buildActor 对 session、PAT、daemon 给出相同结果', () => {
    const account = {
      id: 'u-642',
      username: 'u642',
      displayName: 'User 642',
      role: 'user' as const,
      status: 'active' as const,
      accessRevision: 7,
    }
    const additionalPermissions: Permission[] = ['scripts:author']
    const shape = (actor: Actor) => ({
      keys: Object.keys(actor),
      user: actor.user,
      source: actor.source,
      permissions: [...actor.permissions].sort(),
      purpose: actor.purpose,
      patId: actor.patId,
      authorityRevision: actor.authorityRevision,
      frozen: [Object.isFrozen(actor), Object.isFrozen(actor.user)],
    })
    for (const source of ['session', 'pat', 'daemon'] as const) {
      const composed = actorFromAccount({ user: account, source, additionalPermissions })
      const built = buildActor({
        user: account,
        source,
        additionalPermissions,
        ...(source === 'pat' ? { patScopes: ['memory:update' as const] } : {}),
        authorityRevision: account.accessRevision,
      })
      expect([source, shape(composed)]).toEqual([source, shape(built)])
    }
    const pat = actorFromAccount({ user: account, source: 'pat', additionalPermissions })
    expect(pat.purpose).toBe('mcp_only')
    expect(pat.permissions.has('scripts:author')).toBe(false)
    expect((pat.user as { accessRevision?: number }).accessRevision).toBe(7)
  })
})

describe('RFC-642 ⑤ —— 负对照', () => {
  test('类型判据认得出别处的声明、越界的别名来源与多出语句的 ports 文件', () => {
    expect(
      actorDeclarations(
        'modules/probe/application/x.ts',
        'export interface Actor { id: string }\nfunction f() { type ActorSource = string }',
      ),
    ).toEqual([
      'modules/probe/application/x.ts#Actor',
      'modules/probe/application/x.ts#ActorSource',
    ])
    const imports = actorImports(
      'modules/probe/inbound/http/x.ts',
      [
        "import type { Actor } from '../../application/ports/actor'",
        "import type { Actor as Other } from '../../../other/application/ports/actor'",
        "import type { ActorSource } from '@/modules/identity-access/public/participants'",
        "import type { Thing } from '../../application/ports/actor'",
      ].join('\n'),
    )
    expect(imports.filter(foreignActorImport)).toEqual([
      'modules/probe/inbound/http/x.ts <- modules/identity-access/public/participants',
    ])
    expect(
      actorImports(
        'modules/probe/inbound/http/y.ts',
        "import type { Actor } from '../../../other/application/ports/actor'",
      ).filter(foreignActorImport),
    ).toEqual(['modules/probe/inbound/http/y.ts <- modules/other/application/ports/actor'])
    expect(
      portShape(
        'modules/probe/application/ports/actor.ts',
        `import type { AuthenticatedAuthoritySnapshot } from '${IA_PARTICIPANTS}'\nexport type Actor = AuthenticatedAuthoritySnapshot & { extra: true }`,
      ),
    ).not.toEqual(PORT_SHAPE)
  })

  test('调用判据只认裸标识符的调用，注释、字符串与成员调用不算', () => {
    expect(callsIn('x.ts', 'const a = buildActor({ user })', 'buildActor')).toBe(true)
    expect(callsIn('x.ts', 'export const f = () => [buildActor({})]', 'buildActor')).toBe(true)
    expect(
      callsIn(
        'x.ts',
        "// buildActor(\nconst s = 'buildActor('\nconst t = helpers.buildActor({})",
        'buildActor',
      ),
    ).toBe(false)
  })

  test('铸造与取用判据认得出伪造的声明与调用', () => {
    expect(
      declaresAny(
        'modules/probe/application/x.ts',
        'export function buildActor() {}\nconst restoreActorSnapshot = () => 1\nconst actorOf = (c: unknown) => c',
        new Set(['buildActor', 'restoreActorSnapshot', 'actorOf']),
      ),
    ).toEqual([
      'modules/probe/application/x.ts#buildActor',
      'modules/probe/application/x.ts#restoreActorSnapshot',
      'modules/probe/application/x.ts#actorOf',
    ])
  })
})
