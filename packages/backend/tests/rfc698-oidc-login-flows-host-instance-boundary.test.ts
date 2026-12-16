// RFC-698 — the OIDC login flow table is the daemon start's instance (RFC-294 S20, second family: identity-access).
//
// Why this guard exists: `infrastructure/oidc/flow.ts` held the started-and-not-yet-consumed login flows in a module-level
// `Map` (`startFlow` / `consumeFlow` / `sweepExpiredFlows` / `clearPendingFlows`), so every application in one process
// shared one table — the SQLite test pool composes many applications per process and reset it by hand between cases.
// RFC-698 turns it into a factory whose instance the daemon start builds once (next to the secret box and the token) and
// hands as a required host-level service through the session input, the application input and the HTTP composition to
// the login start and callback routes. Both provider applications of one daemon (the source and the RFC-349 candidate)
// receive the same instance on purpose, so a login in flight across a provider switch still completes; applications
// composed separately (tests) each have their own. Locks:
// ① the flow file holds no module state (the singleton census's judgement, plus no top-level `let`, collection or value)
//    and its factory returns a plain object literal (a frozen one would hide a module-level holder from the census);
//    none of the four removed functions is named again where the flow table lives — identity-access, the bootstrap and
//    any file that imports the flow file (the names are generic: an unrelated module may grow its own `startFlow`) —
//    and nothing schedules `sweepExpired` yet;
// ② one construction: `createOidcLoginFlows()` is called once in production, as `const oidcLoginFlows` inside the daemon
//    start function `startCommand` (the census skips bootstrap files, so a module-scope construction there would pass it),
//    taken from identity-access's `composition/routes`; only that file re-exports the factory and only the route imports
//    the flow file otherwise (type-only);
// ③ the same binding reaches both routes: start → session input (shorthand) → both session compositions (the initial
//    one and the provider-switch candidate spread the same input and never replace it) → application input → HTTP owner
//    input → the OIDC auth route bindings → `oidcLoginFlows.start(` in the login start route and `.consume(` in the
//    callback route; every layer's field is required;
// ④ two tables share nothing and each keeps HEAD's semantics (TTL, one-shot consume, expired entries dropped);
// ⑤ negative controls feed forged sources (and variants of the real sources).
// The behaviour of composed applications on one database (both engines) is in
// `rfc698-oidc-login-flows-two-applications.test.ts`.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { createOidcLoginFlows } from '@/modules/identity-access/infrastructure/oidc/flow'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const IA = SRC + 'modules/identity-access/'
const FLOW = IA + 'infrastructure/oidc/flow.ts'
const ROUTE = IA + 'inbound/http/oidcAuthRoutes.ts'
const ROUTES_COMPOSITION = IA + 'composition/routes.ts'
const MODULE_ROOT = IA + 'composition.ts'
const START = SRC + 'bootstrap/daemonStart.ts'
const SESSION_INPUT = SRC + 'bootstrap/daemonSessionInput.ts'
const SESSION = SRC + 'bootstrap/daemonSession.ts'
const APPLICATION = SRC + 'bootstrap/daemonApplication.ts'
const HTTP = SRC + 'bootstrap/daemonHttpComposition.ts'
const BINDING = 'oidcLoginFlows'
const FACTORY = 'createOidcLoginFlows'
const START_FUNCTION = 'startCommand'
const LOGIN_START_PATH = '/api/auth/oidc/:slug/login/start'
const CALLBACK_PATH = '/api/auth/oidc/:slug/callback'
/** The module-level functions RFC-698 removed; the files near the flow table must not name them again. */
const REMOVED = ['startFlow', 'consumeFlow', 'sweepExpiredFlows', 'clearPendingFlows'] as const
/** A module specifier of the flow file, in any path form. */
const FLOW_SPECIFIER = /(?:^|\/)infrastructure\/oidc\/flow$/
/** What the flow file exports as values (types aside). */
const FLOW_VALUE_EXPORTS = [FACTORY, 'sanitizePostLoginRedirect']
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet'])
const CORPUS_TIMEOUT = 60_000
const TTL_MS = 5 * 60 * 1000

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}
const flat = (text: string) => text.replace(/\s+/g, '')
const short = (path: string) => path.slice(SRC.length)
const calleeName = (call: ts.CallExpression): string | null =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name.text
      : null
const enclosingCall = (node: ts.Node): ts.CallExpression | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isCallExpression(at)) return at
  return null
}
/** The nearest named function declaration or expression (arrow callbacks in between are skipped). */
const enclosingFunction = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if ((ts.isFunctionDeclaration(at) || ts.isFunctionExpression(at)) && at.name !== undefined)
      return at.name.text
  return null
}
/** The names of the property assignments a node sits in, innermost first (`oidcLoginFlows.bindings.oidcAuth`). */
const propertyPath = (node: ts.Node, source: ts.SourceFile): string => {
  const names: string[] = []
  for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent)
    if (ts.isPropertyAssignment(at) || ts.isShorthandPropertyAssignment(at))
      names.push(at.name.getText(source))
  return names.join('.')
}
/** The `path` of the `registerRoute(app, { … })` call a node sits in. */
const routePath = (node: ts.Node, source: ts.SourceFile): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    if (!ts.isCallExpression(at) || calleeName(at) !== 'registerRoute') continue
    const spec = at.arguments[1]
    if (spec === undefined || !ts.isObjectLiteralExpression(spec)) return null
    for (const property of spec.properties)
      if (
        ts.isPropertyAssignment(property) &&
        property.name.getText(source) === 'path' &&
        ts.isStringLiteralLike(property.initializer)
      )
        return property.initializer.text
    return null
  }
  return null
}
/** A required (`name:` not `name?:`) property of an interface declared in the file. */
const requiredProperty = (
  source: ts.SourceFile,
  iface: string,
  property: string,
): boolean | null => {
  for (const statement of source.statements)
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === iface)
      for (const member of statement.members)
        if (ts.isPropertySignature(member) && member.name.getText(source) === property)
          return member.questionToken === undefined
  return null
}

interface Anchor {
  readonly id: string
  readonly file: string
  readonly count: number
  readonly match: (node: ts.Node, source: ts.SourceFile) => boolean
}
/** `name: value` whose innermost enclosing call is `inside`. */
const prop =
  (name: string, value: string, inside: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean => {
    if (!ts.isPropertyAssignment(node) || node.name.getText(source) !== name) return false
    const call = enclosingCall(node)
    return (
      flat(node.initializer.getText(source)) === flat(value) &&
      call !== null &&
      calleeName(call) === inside
    )
  }
/** An argument's text without whitespace; an object literal as its members (trailing commas aside). */
const argumentText = (argument: ts.Expression, source: ts.SourceFile): string =>
  ts.isObjectLiteralExpression(argument)
    ? `{${argument.properties.map((property) => flat(property.getText(source))).join(',')}}`
    : flat(argument.getText(source))
/**
 * A `binding.method(…)` call inside the route registered at `path`, with exactly HEAD's arguments: the call sites take
 * the clock from the table (no `now`), so a stretched TTL or a frozen expiry check at the call site is a finding too.
 */
const routeCall =
  (method: string, path: string, args: readonly string[]) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === BINDING &&
    node.expression.name.text === method &&
    routePath(node, source) === path &&
    node.arguments.map((argument) => argumentText(argument, source)).join('|') === args.join('|')

/** Every hand-off of the daemon's table, from its construction to each route (RFC-698 design §0). */
export const ANCHORS: readonly Anchor[] = [
  {
    id: 'the daemon start builds it inside the start function',
    file: START,
    count: 1,
    match: (node, source) =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === BINDING &&
      node.initializer !== undefined &&
      flat(node.initializer.getText(source)) === `${FACTORY}()` &&
      enclosingFunction(node) === START_FUNCTION,
  },
  {
    id: 'start → the session input (shorthand)',
    file: START,
    count: 1,
    match: (node, source) => {
      if (!ts.isShorthandPropertyAssignment(node) || node.name.text !== BINDING) return false
      for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
        if (ts.isVariableDeclaration(at)) return at.name.getText(source) === 'sessionInput'
      return false
    },
  },
  {
    id: 'start → both sessions spread the one session input (initial and provider-switch candidate)',
    file: START,
    count: 2,
    match: (node, source) =>
      ts.isCallExpression(node) &&
      calleeName(node) === 'composeDaemonSession' &&
      node.arguments[0] !== undefined &&
      ts.isObjectLiteralExpression(node.arguments[0]) &&
      ts.isSpreadAssignment(node.arguments[0].properties[0]!) &&
      flat(node.arguments[0].properties[0].expression.getText(source)) === 'sessionInput' &&
      !node.arguments[0].properties.some(
        (property) => property.name !== undefined && property.name.getText(source) === BINDING,
      ),
  },
  {
    id: 'session → application input',
    file: SESSION,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'composeDaemonApplication'),
  },
  {
    id: 'application → HTTP owner input',
    file: APPLICATION,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'composeProviderAppComposition'),
  },
  {
    id: 'HTTP owner → the OIDC auth route bindings',
    file: HTTP,
    count: 1,
    match: (node, source) =>
      ts.isPropertyAssignment(node) &&
      node.name.getText(source) === BINDING &&
      flat(node.initializer.getText(source)) === `input.${BINDING}` &&
      propertyPath(node, source) === `${BINDING}.bindings.oidcAuth` &&
      enclosingFunction(node) === 'composeProviderAppComposition',
  },
  {
    id: 'route: the bindings hand it over',
    file: ROUTE,
    count: 1,
    match: (node, source) =>
      ts.isBindingElement(node) &&
      node.propertyName === undefined &&
      node.name.getText(source) === BINDING &&
      ts.isVariableDeclaration(node.parent.parent) &&
      node.parent.parent.initializer !== undefined &&
      flat(node.parent.parent.initializer.getText(source)) === 'bindings' &&
      enclosingFunction(node) === 'mountOidcAuthRoutes',
  },
  {
    id: 'login start route → start',
    file: ROUTE,
    count: 1,
    match: routeCall('start', LOGIN_START_PATH, [
      'provider.id',
      '{redirectUri,...(postLoginRedirect?{postLoginRedirect}:{})}',
    ]),
  },
  {
    id: 'callback route → consume',
    file: ROUTE,
    count: 1,
    match: routeCall('consume', CALLBACK_PATH, ['state']),
  },
]

/** Each layer's field is required: a missing hand-off is a type error, not a silent fresh table. */
const REQUIRED_FIELDS: readonly (readonly [string, string])[] = [
  [SESSION_INPUT, 'DaemonProviderSessionComposeInput'],
  [APPLICATION, 'DaemonApplicationInput'],
  [HTTP, 'ProviderAppOwnerInput'],
  [ROUTE, 'OidcAuthRouteBindings'],
]

/** Whether a file imports or re-exports the flow file. */
function importsFlow(unit: SourceUnit): boolean {
  return unit.source.statements.some(
    (statement) =>
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(statement.moduleSpecifier) &&
      FLOW_SPECIFIER.test(statement.moduleSpecifier.text),
  )
}

export function loginFlowFindings(units: readonly SourceUnit[]): string[] {
  const findings = new Set<string>()
  const unitOf = (path: string) => {
    const unit = units.find((candidate) => candidate.path === path)
    if (unit === undefined) findings.add('missing source: ' + path)
    return unit
  }
  // ① the flow file: no module state, a plain object literal from the factory, the value exports only.
  const flow = unitOf(FLOW)
  if (flow !== undefined) {
    const exported: string[] = []
    for (const statement of flow.source.statements) {
      const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : []
      const isExported = modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations) {
          const name = declaration.name.getText(flow.source)
          if (isExported) exported.push(name)
          if ((statement.declarationList.flags & ts.NodeFlags.Let) !== 0)
            findings.add(`module-level let:${name}`)
          const init = declaration.initializer
          if (init !== undefined && ts.isNewExpression(init))
            findings.add(
              COLLECTIONS.has(init.expression.getText(flow.source))
                ? `module-level collection:${name}`
                : `module-level instance:${name}`,
            )
          else if (
            init !== undefined &&
            !ts.isArrowFunction(init) &&
            !(name === 'TTL_MS' && flat(init.getText(flow.source)) === '5*60*1000')
          )
            findings.add(`module-level value:${name}`)
        }
      if (ts.isFunctionDeclaration(statement) && isExported && statement.name !== undefined)
        exported.push(statement.name.text)
      if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement))
        findings.add('re-export in the flow file')
      if (
        ts.isFunctionDeclaration(statement) &&
        statement.name?.text === FACTORY &&
        statement.body !== undefined
      ) {
        const returned = statement.body.statements.filter(ts.isReturnStatement)
        if (
          returned.length !== 1 ||
          returned[0]!.expression === undefined ||
          !ts.isObjectLiteralExpression(returned[0]!.expression)
        )
          findings.add('the factory does not return a plain object literal')
      }
    }
    if (exported.sort().join() !== [...FLOW_VALUE_EXPORTS].sort().join())
      findings.add(`flow exports:${exported.join(',')}`)
    for (const entry of mutableSingletons([flow]))
      findings.add(`mutable singleton:${entry.symbol}#${entry.kind}`)
  }
  // ① the removed names, the unscheduled sweep; ② construction, importers.
  const constructions: string[] = []
  for (const unit of units) {
    if (!unit.path.startsWith(SRC)) continue
    // Where the flow table lives (RFC-698 implementation gate N4): elsewhere a `startFlow` is somebody else's.
    const nearTable =
      unit.path.startsWith(IA) || unit.path.startsWith(SRC + 'bootstrap/') || importsFlow(unit)
    walk(unit.source, (node) => {
      if (nearTable && ts.isIdentifier(node) && (REMOVED as readonly string[]).includes(node.text))
        findings.add(`removed name:${node.text}@${short(unit.path)}`)
      if (ts.isCallExpression(node)) {
        const name = calleeName(node)
        if (name === FACTORY) constructions.push(unit.path)
        // Other modules have sweeps of their own; this one is the flow table's (any receiver named for the binding).
        if (
          name === 'sweepExpired' &&
          ts.isPropertyAccessExpression(node.expression) &&
          /(?:^|\.)oidcLoginFlows$/.test(flat(node.expression.expression.getText(unit.source)))
        )
          findings.add(`sweepExpired() called in: ${short(unit.path)}`)
      }
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(node.moduleSpecifier) &&
        FLOW_SPECIFIER.test(node.moduleSpecifier.text)
      ) {
        const typeOnly = ts.isImportDeclaration(node)
          ? node.importClause?.isTypeOnly === true
          : node.isTypeOnly
        if (unit.path === ROUTE && !typeOnly) findings.add('route: imports the flow file by value')
        else if (unit.path !== ROUTE && unit.path !== ROUTES_COMPOSITION)
          findings.add(`flow file imported by: ${short(unit.path)}`)
      }
    })
  }
  if (constructions.length !== 1 || constructions[0] !== START)
    findings.add(`${FACTORY}() called in: ${constructions.map(short).sort().join(', ') || '-'}`)
  const routesComposition = unitOf(ROUTES_COMPOSITION)
  if (
    routesComposition !== undefined &&
    !routesComposition.source.statements.some(
      (statement) =>
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === '../infrastructure/oidc/flow' &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.map((element) => element.name.text).join() === FACTORY,
    )
  )
    findings.add('composition/routes: the factory is not re-exported')
  const moduleRoot = unitOf(MODULE_ROOT)
  if (moduleRoot !== undefined && moduleRoot.text.includes(FACTORY))
    findings.add('module root: names the factory')
  const start = unitOf(START)
  if (
    start !== undefined &&
    !start.source.statements.some(
      (statement) =>
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === '@/modules/identity-access/composition/routes' &&
        statement.importClause?.isTypeOnly !== true &&
        statement.importClause?.namedBindings !== undefined &&
        ts.isNamedImports(statement.importClause.namedBindings) &&
        statement.importClause.namedBindings.elements.some(
          (element) =>
            element.name.text === FACTORY &&
            element.propertyName === undefined &&
            !element.isTypeOnly,
        ),
    )
  )
    findings.add('start: the factory is not taken from composition/routes')
  // ③ the anchored wiring, required at every layer; nothing else binds the name.
  for (const anchor of ANCHORS) {
    const target = units.find((candidate) => candidate.path === anchor.file)
    if (target === undefined) {
      findings.add(`${anchor.id}: missing ${short(anchor.file)}`)
      continue
    }
    let count = 0
    walk(target.source, (node) => {
      if (anchor.match(node, target.source)) count += 1
    })
    if (count !== anchor.count) findings.add(`${anchor.id}: ${count} (want ${anchor.count})`)
  }
  for (const [path, iface] of REQUIRED_FIELDS) {
    const unit = unitOf(path)
    if (unit === undefined) continue
    const required = requiredProperty(unit.source, iface, BINDING)
    if (required !== true)
      findings.add(`${iface}.${BINDING}: ${required === null ? 'missing' : 'optional'}`)
  }
  for (const path of [START, SESSION, APPLICATION, HTTP, ROUTE]) {
    const unit = units.find((candidate) => candidate.path === path)
    if (unit === undefined) continue
    walk(unit.source, (node) => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(unit.source) === BINDING &&
        flat(node.initializer.getText(unit.source)) !== `input.${BINDING}`
      )
        findings.add(
          `${short(path)}: ${BINDING} bound to ${flat(node.initializer.getText(unit.source))}`,
        )
    })
  }
  return [...findings].sort()
}

describe('RFC-698 ①–③ one table per daemon start, the same instance at both routes', () => {
  test(
    'real corpus: no module state, no old name, one construction in the start function, every hand-off anchored',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      expect(loginFlowFindings(units)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// ④ two tables
// ---------------------------------------------------------------------------------------------------------------------

describe('RFC-698 ④ tables are per instance and keep HEAD’s semantics', () => {
  const opts = (now?: number) => ({
    redirectUri: 'https://app.example/cb',
    ...(now === undefined ? {} : { now }),
  })

  test('a flow started in one table is a miss in another; each table consumes its own once', () => {
    const a = createOidcLoginFlows()
    const b = createOidcLoginFlows()
    expect(a).not.toBe(b)
    // A plain object (the census reads the literal's members); three methods, no state on the surface.
    expect(Object.isFrozen(a)).toBe(false)
    expect(Object.keys(a).sort()).toEqual(['consume', 'start', 'sweepExpired'])
    const started = a.start('provider-a', opts())
    expect(b.consume(started.state)).toBeNull()
    // B's miss did not remove A's entry.
    expect(a.consume(started.state)?.providerId).toBe('provider-a')
    expect(a.consume(started.state)).toBeNull()
    const other = b.start('provider-b', opts())
    expect(a.consume(other.state)).toBeNull()
    expect(b.consume(other.state)?.providerId).toBe('provider-b')
  })

  test('the TTL is five minutes; an expired hit is refused and dropped', () => {
    const flows = createOidcLoginFlows()
    const t0 = 7_000_000
    const edge = flows.start('p', opts(t0))
    expect(edge.expiresAt).toBe(t0 + TTL_MS)
    expect(flows.consume(edge.state, t0 + TTL_MS)?.providerId).toBe('p')
    const late = flows.start('p', opts(t0))
    expect(flows.consume(late.state, t0 + TTL_MS + 1)).toBeNull()
    expect(flows.consume(late.state, t0)).toBeNull()
  })

  test('a sweep removes only its own table’s expired entries', () => {
    const a = createOidcLoginFlows()
    const b = createOidcLoginFlows()
    const t0 = 9_000_000
    const staleA = a.start('p', opts(t0))
    const staleB = b.start('p', opts(t0))
    const freshA = a.start('p', opts(t0 + TTL_MS))
    // Expires exactly at the sweep instant: kept, as consume keeps it at its edge (HEAD's `<`).
    const edgeA = a.start('p', opts(t0 + 1))
    expect(a.sweepExpired(t0 + TTL_MS + 1)).toBe(1)
    expect(a.consume(staleA.state, t0)).toBeNull()
    expect(a.consume(freshA.state, t0)?.providerId).toBe('p')
    expect(a.consume(edgeA.state, t0)?.providerId).toBe('p')
    // B's stale entry is still there (consumed at a time it is valid).
    expect(b.consume(staleB.state, t0)?.providerId).toBe('p')
  })

  test('start sanitizes the post-login redirect and returns what the routes need', () => {
    const flows = createOidcLoginFlows()
    const unsafe = flows.start('p', {
      redirectUri: 'https://app.example/cb',
      postLoginRedirect: '//evil',
    })
    expect(unsafe.postLoginRedirect).toBeUndefined()
    const safe = flows.start('p', {
      redirectUri: 'https://app.example/cb',
      postLoginRedirect: '/x',
    })
    expect(safe.postLoginRedirect).toBe('/x')
    for (const flow of [unsafe, safe]) {
      expect(flow.state.length).toBeGreaterThanOrEqual(40)
      expect(flow.codeChallenge.length).toBeGreaterThanOrEqual(40)
      expect(flow.nonce.length).toBeGreaterThanOrEqual(20)
    }
    expect(flows.consume(safe.state)?.postLoginRedirect).toBe('/x')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑤ negative controls
// ---------------------------------------------------------------------------------------------------------------------

/** A forged corpus with exactly the anchored wiring: each file reduced to its hand-off. */
const FORGED: Readonly<Record<string, string>> = {
  [FLOW]: [
    'const TTL_MS = 5 * 60 * 1000',
    'export interface OidcLoginFlows { start(p: string, o: object): object; consume(s: string): object | null }',
    'export function sanitizePostLoginRedirect(raw) { return raw }',
    'export function createOidcLoginFlows(): OidcLoginFlows {',
    '  const pending = new Map()',
    '  return {',
    '    start(providerId, opts) { const state = String(Math.random()); pending.set(state, { providerId, expiresAt: Date.now() + TTL_MS }); return { state } },',
    '    consume(state) { const flow = pending.get(state); pending.delete(state); return flow ?? null },',
    '    sweepExpired() { pending.clear(); return 0 },',
    '  }',
    '}',
  ].join('\n'),
  [ROUTES_COMPOSITION]: [
    "export { createOidcLoginFlows } from '../infrastructure/oidc/flow'",
    "export { mountOidcAuthRoutes } from '../inbound/http/oidcAuthRoutes'",
  ].join('\n'),
  [MODULE_ROOT]: "export { createOidcProvidersFor } from './composition/oidcProviders'",
  [START]: [
    "import { createOidcLoginFlows } from '@/modules/identity-access/composition/routes'",
    'export async function startCommand(profile) {',
    '  await runDaemonStartupWithLease(lock, async () => {',
    '    const oidcLoginFlows = createOidcLoginFlows()',
    '    const sessionInput = Object.freeze({ ...profile.selections, token, oidcLoginFlows })',
    '    await composeDaemonProviderBootstrap({',
    '      composeInitial: (bindings) => composeDaemonSession({ ...sessionInput, ...bindings, provider }),',
    '      sessionFactory: { async create(next, bindings) { return (await composeDaemonSession({ ...sessionInput, ...bindings, provider: next })).session } },',
    '    })',
    '  })',
    '}',
  ].join('\n'),
  [SESSION_INPUT]: [
    'export interface DaemonProviderSessionComposeInput {',
    '  readonly token: string',
    '  readonly oidcLoginFlows: ReturnType<typeof createOidcLoginFlows>',
    '}',
  ].join('\n'),
  [SESSION]: [
    'export async function composeDaemonSession(composeInput) {',
    '  const input = composeInput',
    '  return composeDaemonApplication({ token: input.token, oidcLoginFlows: input.oidcLoginFlows }, { kind: "daemon" })',
    '}',
  ].join('\n'),
  [APPLICATION]: [
    'export interface DaemonApplicationInput { readonly oidcLoginFlows: OidcLoginFlows }',
    'export async function composeDaemonApplication(input, phase) {',
    '  return composeProviderAppComposition({ token: input.token, oidcLoginFlows: input.oidcLoginFlows })',
    '}',
  ].join('\n'),
  [HTTP]: [
    'export interface ProviderAppOwnerInput { readonly oidcLoginFlows: OidcLoginFlows }',
    'export function composeProviderAppComposition(input) {',
    '  return Object.freeze({',
    '    oidcAuth: Object.freeze({ deps: {}, bindings: Object.freeze({ auth, oidcLoginFlows: input.oidcLoginFlows }) }),',
    '  })',
    '}',
  ].join('\n'),
  [ROUTE]: [
    "import type { OidcLoginFlows } from '../../infrastructure/oidc/flow'",
    'export interface OidcAuthRouteBindings { readonly oidcLoginFlows: OidcLoginFlows }',
    'export function mountOidcAuthRoutes(app, deps, bindings) {',
    '  const { auth, oidcLoginFlows } = bindings',
    `  registerRoute(app, { method: 'POST', path: '${LOGIN_START_PATH}' }, async (c) => c.json(oidcLoginFlows.start(provider.id, { redirectUri, ...(postLoginRedirect ? { postLoginRedirect } : {}) })))`,
    `  registerRoute(app, { method: 'GET', path: '${CALLBACK_PATH}' }, async (c) => c.json(oidcLoginFlows.consume(state)))`,
    '}',
  ].join('\n'),
}
const forged = (edits: Readonly<Record<string, readonly [string, string]>> = {}): SourceUnit[] =>
  Object.entries(FORGED).map(([path, text]) => {
    const edit = edits[path]
    if (edit === undefined) return sourceUnit(path, text)
    if (!text.includes(edit[0])) throw new Error(`forged ${path} has no ${edit[0]}`)
    return sourceUnit(path, text.replace(edit[0], edit[1]))
  })

describe('RFC-698 ⑤ negative controls', () => {
  test('the forged corpus with the anchored wiring has no finding', () => {
    expect(loginFlowFindings(forged())).toEqual([])
  })

  test('the removed names are banned near the flow table, not in an unrelated module', () => {
    const elsewhere = SRC + 'modules/workflow-authoring/application/flowStarter.ts'
    // An unrelated module's own `startFlow` is not RFC-698's business.
    expect(
      loginFlowFindings([
        ...forged(),
        sourceUnit(elsewhere, 'export function startFlow(id: string): string {\n  return id\n}\n'),
      ]),
    ).toEqual([])
    // The same name in identity-access, or in a file that takes the flow file, is reported.
    expect(
      loginFlowFindings(
        forged({
          [ROUTE]: [
            'export function mountOidcAuthRoutes(',
            'export function startFlow(): void {}\nexport function mountOidcAuthRoutes(',
          ],
        }),
      ),
    ).toContain('removed name:startFlow@modules/identity-access/inbound/http/oidcAuthRoutes.ts')
    expect(
      loginFlowFindings([
        ...forged(),
        sourceUnit(
          elsewhere,
          "import type { OidcLoginFlows } from '@/modules/identity-access/infrastructure/oidc/flow'\n" +
            'export function startFlow(flows: OidcLoginFlows): OidcLoginFlows {\n  return flows\n}\n',
        ),
      ]),
    ).toEqual(
      expect.arrayContaining([
        'flow file imported by: modules/workflow-authoring/application/flowStarter.ts',
        'removed name:startFlow@modules/workflow-authoring/application/flowStarter.ts',
      ]),
    )
  })

  test('module state comes back in the flow file: a shared map, a holder built through the factory, a let, a freeze', () => {
    expect(
      loginFlowFindings(
        forged({
          [FLOW]: [
            'export function createOidcLoginFlows(): OidcLoginFlows {\n  const pending = new Map()',
            'const pending = new Map()\nexport function createOidcLoginFlows(): OidcLoginFlows {',
          ],
        }),
      ),
    ).toContain('module-level collection:pending')
    const holder = loginFlowFindings(
      forged({
        [FLOW]: [
          'export function sanitizePostLoginRedirect(',
          'const shared = createOidcLoginFlows()\nexport const startFlow = (p, o) => shared.start(p, o)\nexport function sanitizePostLoginRedirect(',
        ],
      }),
    )
    expect(holder).toEqual(
      expect.arrayContaining([
        'createOidcLoginFlows() called in: bootstrap/daemonStart.ts, modules/identity-access/infrastructure/oidc/flow.ts',
        'flow exports:createOidcLoginFlows,sanitizePostLoginRedirect,startFlow',
        'module-level value:shared',
        'mutable singleton:shared#module-instance',
        'removed name:startFlow@modules/identity-access/infrastructure/oidc/flow.ts',
      ]),
    )
    expect(
      loginFlowFindings(
        forged({
          [FLOW]: [
            'export function sanitizePostLoginRedirect(',
            'let last\nexport function sanitizePostLoginRedirect(',
          ],
        }),
      ),
    ).toEqual(['module-level let:last', 'mutable singleton:last#top-level-let'])
    // A frozen literal would hide a module-level holder from the census (RFC-697 design gate M01).
    expect(
      loginFlowFindings(
        forged({
          [FLOW]: ['  return {\n    start(', '  return Object.freeze({\n    start('],
        }).map((unit) =>
          unit.path === FLOW
            ? sourceUnit(FLOW, unit.text.replace('return 0 },\n  }\n}', 'return 0 },\n  })\n}'))
            : unit,
        ),
      ),
    ).toEqual(['the factory does not return a plain object literal'])
  })

  test('a second construction: hoisted to module scope, per session, per application, per HTTP graph, for the candidate', () => {
    expect(
      loginFlowFindings(
        forged({
          [START]: [
            'export async function startCommand(profile) {',
            'const oidcLoginFlows = createOidcLoginFlows()\nexport async function startCommand(profile) {',
          ],
        }).map((unit) =>
          unit.path === START
            ? sourceUnit(
                START,
                unit.text.replace('    const oidcLoginFlows = createOidcLoginFlows()\n', ''),
              )
            : unit,
        ),
      ),
    ).toEqual(['the daemon start builds it inside the start function: 0 (want 1)'])
    expect(
      loginFlowFindings(
        forged({
          [SESSION]: [
            'oidcLoginFlows: input.oidcLoginFlows }',
            'oidcLoginFlows: createOidcLoginFlows() }',
          ],
        }),
      ),
    ).toEqual([
      'bootstrap/daemonSession.ts: oidcLoginFlows bound to createOidcLoginFlows()',
      'createOidcLoginFlows() called in: bootstrap/daemonSession.ts, bootstrap/daemonStart.ts',
      'session → application input: 0 (want 1)',
    ])
    expect(
      loginFlowFindings(
        forged({
          [APPLICATION]: [
            'oidcLoginFlows: input.oidcLoginFlows })',
            'oidcLoginFlows: createOidcLoginFlows() })',
          ],
        }),
      ),
    ).toEqual([
      'application → HTTP owner input: 0 (want 1)',
      'bootstrap/daemonApplication.ts: oidcLoginFlows bound to createOidcLoginFlows()',
      'createOidcLoginFlows() called in: bootstrap/daemonApplication.ts, bootstrap/daemonStart.ts',
    ])
    expect(
      loginFlowFindings(
        forged({
          [HTTP]: [
            'oidcLoginFlows: input.oidcLoginFlows })',
            'oidcLoginFlows: createOidcLoginFlows() })',
          ],
        }),
      ),
    ).toEqual([
      'HTTP owner → the OIDC auth route bindings: 0 (want 1)',
      'bootstrap/daemonHttpComposition.ts: oidcLoginFlows bound to createOidcLoginFlows()',
      'createOidcLoginFlows() called in: bootstrap/daemonHttpComposition.ts, bootstrap/daemonStart.ts',
    ])
    // The provider-switch candidate gets a table of its own: a login started on the source would expire on it.
    expect(
      loginFlowFindings(
        forged({
          [START]: [
            'composeDaemonSession({ ...sessionInput, ...bindings, provider: next })',
            'composeDaemonSession({ ...sessionInput, ...bindings, provider: next, oidcLoginFlows: createOidcLoginFlows() })',
          ],
        }),
      ),
    ).toEqual([
      'bootstrap/daemonStart.ts: oidcLoginFlows bound to createOidcLoginFlows()',
      'createOidcLoginFlows() called in: bootstrap/daemonStart.ts, bootstrap/daemonStart.ts',
      'start → both sessions spread the one session input (initial and provider-switch candidate): 1 (want 2)',
    ])
  })

  test('a route reads another table, a layer drops the field, the route takes the file by value, a sweep is scheduled', () => {
    expect(
      loginFlowFindings(
        forged({
          [ROUTE]: [
            'c.json(oidcLoginFlows.consume(state))',
            "c.json(createOidcLoginFlows().consume('s'))",
          ],
        }),
      ),
    ).toEqual([
      'callback route → consume: 0 (want 1)',
      'createOidcLoginFlows() called in: bootstrap/daemonStart.ts, modules/identity-access/inbound/http/oidcAuthRoutes.ts',
    ])
    expect(
      loginFlowFindings(
        forged({
          [ROUTE]: [
            "import type { OidcLoginFlows } from '../../infrastructure/oidc/flow'",
            "import { type OidcLoginFlows, createOidcLoginFlows as fresh } from '../../infrastructure/oidc/flow'",
          ],
        }),
      ),
    ).toEqual(['route: imports the flow file by value'])
    expect(
      loginFlowFindings(
        forged({
          [APPLICATION]: [
            'export interface DaemonApplicationInput { readonly oidcLoginFlows: OidcLoginFlows }',
            'export interface DaemonApplicationInput { readonly oidcLoginFlows?: OidcLoginFlows }',
          ],
        }),
      ),
    ).toEqual(['DaemonApplicationInput.oidcLoginFlows: optional'])
    expect(
      loginFlowFindings(
        forged({
          [START]: [
            '{ ...profile.selections, token, oidcLoginFlows }',
            '{ ...profile.selections, token }',
          ],
        }),
      ),
    ).toEqual(['start → the session input (shorthand): 0 (want 1)'])
    expect(
      loginFlowFindings(
        forged({
          [SESSION]: [
            'return composeDaemonApplication(',
            'setInterval(() => input.oidcLoginFlows.sweepExpired(), 3_600_000)\n  return composeDaemonApplication(',
          ],
        }),
      ),
    ).toEqual(['sweepExpired() called in: bootstrap/daemonSession.ts'])
    expect(
      loginFlowFindings([
        ...forged(),
        sourceUnit(
          SRC + 'modules/integration/infrastructure/forged.ts',
          "import { createOidcLoginFlows } from '@/modules/identity-access/infrastructure/oidc/flow'\nexport const x = 1",
        ),
      ]),
    ).toEqual(['flow file imported by: modules/integration/infrastructure/forged.ts'])
    // The call sites take the clock from the table: a fixed `now` at the callback or a stretched start is a finding.
    expect(
      loginFlowFindings(
        forged({ [ROUTE]: ['oidcLoginFlows.consume(state)', 'oidcLoginFlows.consume(state, 0)'] }),
      ),
    ).toEqual(['callback route → consume: 0 (want 1)'])
    expect(
      loginFlowFindings(
        forged({
          [ROUTE]: ['{ redirectUri, ...(', '{ redirectUri, now: Date.now() + 3_600_000, ...('],
        }),
      ),
    ).toEqual(['login start route → start: 0 (want 1)'])
  })

  test(
    'the same mutations on the real sources are reported (the anchors match today’s text)',
    () => {
      const all = backendUnits(REPO)
      const replaced = (path: string, edits: readonly (readonly [string, string])[]) => {
        const unit = all.find((candidate) => candidate.path === path)!
        let text = unit.text
        for (const [from, to] of edits) {
          if (!text.includes(from)) throw new Error(`${path} has no ${from}`)
          text = text.replace(from, to)
        }
        return all.map((candidate) =>
          candidate.path === path ? sourceUnit(path, text) : candidate,
        )
      }
      const findings = (path: string, from: string, to: string) =>
        loginFlowFindings(replaced(path, [[from, to]]))
      // Hoisted to the start file's module scope: one table per process again, and the census skips bootstrap files.
      expect(
        loginFlowFindings(
          replaced(START, [
            [`    const ${BINDING} = ${FACTORY}()\n`, ''],
            [
              'export async function startCommand(',
              `const ${BINDING} = ${FACTORY}()\nexport async function startCommand(`,
            ],
          ]),
        ),
      ).toEqual(['the daemon start builds it inside the start function: 0 (want 1)'])
      expect(
        findings(HTTP, `${BINDING}: input.${BINDING},`, `${BINDING}: ${FACTORY}(),`),
      ).toContain('HTTP owner → the OIDC auth route bindings: 0 (want 1)')
      expect(findings(ROUTE, `${BINDING}.consume(state)`, `${FACTORY}().consume(state)`)).toContain(
        'callback route → consume: 0 (want 1)',
      )
      expect(
        findings(ROUTE, `${BINDING}.consume(state)`, `${BINDING}.consume(state, 0)`),
      ).toContain('callback route → consume: 0 (want 1)')
      expect(
        findings(
          ROUTE,
          'start(provider.id, {\n        redirectUri,\n',
          'start(provider.id, {\n        redirectUri,\n        now: Date.now() + 3_600_000,\n',
        ),
      ).toContain('login start route → start: 0 (want 1)')
      expect(
        findings(
          START,
          '              provider: nextProvider,\n',
          `              provider: nextProvider,\n              ${BINDING}: ${FACTORY}(),\n`,
        ),
      ).toContain(
        'start → both sessions spread the one session input (initial and provider-switch candidate): 1 (want 2)',
      )
      expect(
        findings(FLOW, '  return {\n    start(', '  return Object.freeze({\n    start('),
      ).toContain('the factory does not return a plain object literal')
      expect(
        findings(
          FLOW,
          'function base64url(',
          `export const ${REMOVED[0]} = (p: string, o: { redirectUri: string }) => shared.start(p, o)\nconst shared = ${FACTORY}()\nfunction base64url(`,
        ),
      ).toContain('mutable singleton:shared#module-instance')
    },
    CORPUS_TIMEOUT,
  )
})
