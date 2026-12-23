// RFC-642 — 每个 context 用自己的 actor 类型（RFC-294 S14 第五步）。锁三件事：
// ① 声明 actor 类型名的只有各 context 的 ports 文件，每个只有这一个别名；② 模块文件取 actor 类型只取本模块的 ports 文件；
// ③ 行为：请求主体的两个读取，以及 `actorFromAccount` 与用例助手造出的 actor 相同。带负对照（伪造源码）。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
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
import { httpStatusOf } from '@/platform/http/errorStatus'
import { repoTsFiles, sourceUnit } from './architecture/census'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const IA_PARTICIPANTS = '@/modules/identity-access/public/participants'
const PORT = /^modules\/([^/]+)\/application\/ports\/actor$/
const ACTOR_NAMES = new Set(['Actor', 'ActorSource', 'ActorUser'])

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return repoTsFiles(dir)
}

const srcRelative = (path: string) => relative(SRC, path).replaceAll('\\', '/')
const parse = (path: string, text: string) => sourceUnit(path, text).source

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
    expect(ports.length).toBe(16)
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
})

describe('RFC-642 ④ —— 铸造', () => {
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
})
