// RFC-709 — the call-graph class index cache is the deployment profile's host state (RFC-294 S20, fifth family:
// workspace-insight).
//
// Why this guard exists: `application/callGraph/callTargets.ts` held the class→file index per worktree root in a
// module-level `Map` (`_indexCache`, written by the exported `invalidateCallGraphIndex`), so every application of one
// process shared one table. The index's data source is the worktree itself, and the one invalidating it is the
// deployment profile's workspace maintenance filesystem, which exists before any application. RFC-709 therefore turns
// the table into a factory whose instance each deployment profile builds once (standalone in `standaloneSelections`,
// hosted in `composeCrewStationProfile`) and states in the new required selection group `hostState`; the profile's own
// maintenance filesystem invalidates that same instance, and it reaches the call-target route through the selections
// (`...profile.selections` → `deploymentSelectionsOf` → the application → the HTTP composition → the workspace insight).
// The source and candidate provider applications of one daemon spread the same profile selections and share it (as they
// shared the module table); profiles composed separately (tests) each have their own. Locks:
// ① the call-target file holds no module state (the singleton census's judgement, plus no top-level `let`, collection or
//    value besides number constants), exports only the factory and the three functions, and the factory returns a plain
//    object literal (a frozen one would hide a module-level holder from the census); the removed names appear nowhere
//    in production;
// ② two constructions: `createCallGraphIndexCache()` is called exactly twice in production, as `const callGraphIndex`
//    inside `standaloneSelections` and inside `composeCrewStationProfile` (the census skips bootstrap files, so a
//    module-scope construction there would pass it); workspace-insight's composition re-exports the factory and its type
//    in plain lines, and only it and the insight composition import the call-target file;
// ③ the same instance from each construction to the cache read: the standalone maintenance filesystem invalidates the
//    const it built, each profile states that const as `hostState.callGraphIndex`, both daemon sessions spread the one
//    session input without restating the group, the application hands the group to the HTTP selections, the HTTP
//    composition hands its member to the workspace insight, the insight passes it to `getCallTargets`, which passes it
//    to `worktreeExpandCtx`, which reads it; every layer's field is required and nothing else binds the two names;
// ④ negative controls feed forged sources (and mutations of the real sources).
// RFC-730: the insight passes the task insight snapshot query (not the call-graph read model) and the cache read takes
// a version — a finished task's generation, else the content's snapshot identity (`classIndexFor(root, version,
// content)`; the expansion gets the task's `generation`) — the anchors follow both. The cache also keeps a running task's
// identity for a few seconds (`identityFor`), per instance like the index.
// The guard reads sources only — it imports no production module, so it runs in the read-only pool; the cache's own
// semantics (two caches share nothing; HEAD's one build per root, shared concurrent first build, failed build evicted,
// one-root invalidation) and composed applications on one database (both engines) are in
// `rfc709-call-graph-index-two-applications.test.ts`.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const WI = SRC + 'modules/workspace-insight/'
const TARGETS = WI + 'application/callGraph/callTargets.ts'
const MODULE_COMPOSITION = WI + 'composition.ts'
const INSIGHT = WI + 'composition/taskWorkspaceInsight.ts'
const PROFILE = SRC + 'bootstrap/deploymentProfile.ts'
const STANDALONE = SRC + 'bootstrap/standalone.ts'
const HOSTED = SRC + 'bootstrap/crewstation.ts'
const WORKER = SRC + 'bootstrap/standaloneMaintenanceWorker.ts'
const START = SRC + 'bootstrap/daemonStart.ts'
const APPLICATION = SRC + 'bootstrap/daemonApplication.ts'
const HTTP = SRC + 'bootstrap/daemonHttpComposition.ts'
const FACTORY = 'createCallGraphIndexCache'
const BINDING = 'callGraphIndex'
const GROUP = 'hostState'
const STANDALONE_ROOT = 'standaloneSelections'
const HOSTED_ROOT = 'composeCrewStationProfile'
/**
 * The module state RFC-709 removed: the exported invalidator must not reappear anywhere in production; the map's generic
 * name only where the cache lives — workspace-insight and the bootstrap (RFC-698 implementation gate N4: an unrelated
 * module may hold an `_indexCache` of its own).
 */
const REMOVED = ['invalidateCallGraphIndex', '_indexCache'] as const
const nearTheCache = (path: string) => path.startsWith(WI) || path.startsWith(SRC + 'bootstrap/')
/** A module specifier of the call-target file, in any path form. */
const TARGETS_SPECIFIER = /(?:^|\/)callGraph\/callTargets$|^\.\/callTargets$/
/** What the call-target file exports as values (types aside). */
const TARGETS_VALUE_EXPORTS = [FACTORY, 'worktreeExpandCtx', 'splitRepoRef', 'getCallTargets']
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet'])
const CORPUS_TIMEOUT = 60_000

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
/** The names of the property assignments a node sits in, innermost first (`hostState.selections`). */
const propertyPath = (node: ts.Node, source: ts.SourceFile): string => {
  const names: string[] = []
  for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent)
    if (ts.isPropertyAssignment(at) || ts.isShorthandPropertyAssignment(at))
      names.push(at.name.getText(source))
  return names.join('.')
}
/** The object literal a `return` of the named function gives (the first one). */
const returnedBy = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isReturnStatement(at)) return enclosingFunction(at)
  return null
}
/** A required (`name:` not `name?:`) property of an interface declared in the file. */
const requiredProperty = (
  source: ts.SourceFile,
  iface: string,
  property: string,
): { readonly required: boolean; readonly type: string } | null => {
  for (const statement of source.statements)
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === iface)
      for (const member of statement.members)
        if (ts.isPropertySignature(member) && member.name.getText(source) === property)
          return {
            required: member.questionToken === undefined,
            type: member.type === undefined ? '' : flat(member.type.getText(source)),
          }
  return null
}
/** The first parameter of a function declared in the file: its name, whether optional or defaulted, and its type. */
const firstParameter = (source: ts.SourceFile, name: string): string | null => {
  for (const statement of source.statements)
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
      const parameter = statement.parameters[0]
      if (parameter === undefined) return null
      return flat(parameter.getText(source))
    }
  return null
}
/** A required member of the inline parameter type of a function declared in the file. */
const requiredParameterMember = (
  source: ts.SourceFile,
  fn: string,
  member: string,
): { readonly required: boolean; readonly type: string } | null => {
  for (const statement of source.statements)
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === fn) {
      const type = statement.parameters[0]?.type
      if (type === undefined || !ts.isTypeLiteralNode(type)) return null
      for (const candidate of type.members)
        if (ts.isPropertySignature(candidate) && candidate.name.getText(source) === member)
          return {
            required: candidate.questionToken === undefined,
            type: candidate.type === undefined ? '' : flat(candidate.type.getText(source)),
          }
    }
  return null
}

interface Anchor {
  readonly id: string
  readonly file: string
  readonly count: number
  readonly match: (node: ts.Node, source: ts.SourceFile) => boolean
}
/** `const callGraphIndex = createCallGraphIndexCache()` in the named function's body. */
const construction =
  (fn: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === BINDING &&
    node.initializer !== undefined &&
    flat(node.initializer.getText(source)) === `${FACTORY}()` &&
    ts.isVariableDeclarationList(node.parent) &&
    (node.parent.flags & ts.NodeFlags.Const) !== 0 &&
    enclosingFunction(node) === fn
/** `name: value` whose innermost enclosing call is `inside` (and, when given, inside the named function). */
const prop =
  (name: string, value: string, inside: string, fn?: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean => {
    if (!ts.isPropertyAssignment(node) || node.name.getText(source) !== name) return false
    const call = enclosingCall(node)
    return (
      flat(node.initializer.getText(source)) === flat(value) &&
      call !== null &&
      calleeName(call) === inside &&
      (fn === undefined || enclosingFunction(node) === fn)
    )
  }
/** A call of `callee` in the named function with exactly these arguments (whitespace aside). */
const callWith =
  (callee: string, fn: string, args: readonly string[]) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    flat(node.expression.getText(source)) === callee &&
    enclosingFunction(node) === fn &&
    node.arguments.map((argument) => flat(argument.getText(source))).join('|') === args.join('|')

/**
 * `hostState: { …, callGraphIndex, … }`: the profile's group states the const the profile built, by shorthand (other
 * host-scoped members may join it — RFC-710's materialization leases — without touching this anchor).
 */
const statesTheConst = (node: ts.Node, source: ts.SourceFile): boolean =>
  ts.isPropertyAssignment(node) &&
  node.name.getText(source) === GROUP &&
  ts.isObjectLiteralExpression(node.initializer) &&
  node.initializer.properties.some(
    (member) => ts.isShorthandPropertyAssignment(member) && member.name.text === BINDING,
  )

/** Every hand-off of the host's cache, from each construction to the cache read (RFC-709 design §0). */
export const ANCHORS: readonly Anchor[] = [
  {
    id: 'standalone builds it inside standaloneSelections',
    file: STANDALONE,
    count: 1,
    match: construction(STANDALONE_ROOT),
  },
  {
    id: 'standalone: the maintenance filesystem invalidates that instance',
    file: STANDALONE,
    count: 1,
    match: prop(
      'invalidateWorkspacePath',
      `(path) => ${BINDING}.invalidate(path)`,
      'createNodeWorkspaceMaintenanceFilesystem',
      STANDALONE_ROOT,
    ),
  },
  {
    id: 'standalone: the host state states that instance',
    file: STANDALONE,
    count: 1,
    match: (node, source) =>
      statesTheConst(node, source) &&
      propertyPath(node, source) === GROUP &&
      returnedBy(node) === STANDALONE_ROOT,
  },
  {
    id: 'hosted builds it inside composeCrewStationProfile',
    file: HOSTED,
    count: 1,
    match: construction(HOSTED_ROOT),
  },
  {
    id: 'hosted: the host state states that instance',
    file: HOSTED,
    count: 1,
    match: (node, source) =>
      statesTheConst(node, source) &&
      propertyPath(node, source) === `${GROUP}.selections` &&
      returnedBy(node) === HOSTED_ROOT,
  },
  {
    id: 'the maintenance worker realm invalidates nothing (it never builds an index)',
    file: WORKER,
    count: 1,
    match: prop(
      'invalidateWorkspacePath',
      '() => undefined',
      'createNodeWorkspaceMaintenanceFilesystem',
    ),
  },
  {
    id: 'start: both sessions spread the one session input and none restates the host state',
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
        (property) =>
          property.name !== undefined && [GROUP, BINDING].includes(property.name.getText(source)),
      ),
  },
  {
    id: 'application → the HTTP selections',
    file: APPLICATION,
    count: 1,
    match: (node, source) =>
      prop(GROUP, `input.${GROUP}`, 'composeProviderAppComposition')(node, source) &&
      propertyPath(node, source) === `${GROUP}.selections`,
  },
  {
    id: 'HTTP → the workspace insight',
    file: HTTP,
    count: 1,
    match: prop(
      BINDING,
      `input.selections.${GROUP}.${BINDING}`,
      'composeTaskWorkspaceInsight',
      'composeProviderAppComposition',
    ),
  },
  {
    id: 'the workspace insight → getCallTargets',
    file: INSIGHT,
    count: 1,
    match: callWith('getCallTargets', 'composeTaskWorkspaceInsight', [
      `input.${BINDING}`,
      'input.tasks',
      'taskId',
      'methodRef',
      'input.content',
    ]),
  },
  {
    id: 'getCallTargets → worktreeExpandCtx',
    file: TARGETS,
    count: 1,
    match: callWith('worktreeExpandCtx', 'getCallTargets', [
      BINDING,
      'worktreePath',
      'content',
      'workspace.generation',
    ]),
  },
  {
    id: 'worktreeExpandCtx reads the instance it is given',
    file: TARGETS,
    count: 1,
    match: callWith(`${BINDING}.classIndexFor`, 'worktreeExpandCtx', [
      'root',
      'version',
      'content',
    ]),
  },
]

/** How many `hostState:` / `callGraphIndex:` bindings production has; each is one of the anchors above. */
const BOUND = { [GROUP]: 3, [BINDING]: 1 } as const
/** How many `{ callGraphIndex }` shorthands production has: the two profiles' host states. */
const SHORTHANDS = 2

export function callGraphIndexFindings(units: readonly SourceUnit[]): string[] {
  const findings = new Set<string>()
  const unitOf = (path: string) => {
    const unit = units.find((candidate) => candidate.path === path)
    if (unit === undefined) findings.add('missing source: ' + path)
    return unit
  }
  // ① the call-target file: no module state, the value exports only, a plain object literal from the factory.
  const targets = unitOf(TARGETS)
  if (targets !== undefined) {
    const exported: string[] = []
    for (const statement of targets.source.statements) {
      const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : []
      const isExported = modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations) {
          const name = declaration.name.getText(targets.source)
          if (isExported) exported.push(name)
          if ((statement.declarationList.flags & ts.NodeFlags.Let) !== 0)
            findings.add(`module-level let:${name}`)
          const init = declaration.initializer
          if (init !== undefined && ts.isNewExpression(init))
            findings.add(
              COLLECTIONS.has(init.expression.getText(targets.source))
                ? `module-level collection:${name}`
                : `module-level instance:${name}`,
            )
          else if (
            init !== undefined &&
            !ts.isArrowFunction(init) &&
            // A number constant (the byte cap, the identity's reuse window) is no state.
            !(
              (statement.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
              ts.isNumericLiteral(init)
            )
          )
            findings.add(`module-level value:${name}`)
        }
      if (ts.isFunctionDeclaration(statement) && isExported && statement.name !== undefined)
        exported.push(statement.name.text)
      if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement))
        findings.add('re-export in the call-target file')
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
    if (exported.sort().join() !== [...TARGETS_VALUE_EXPORTS].sort().join())
      findings.add(`call-target exports:${exported.join(',')}`)
    for (const entry of mutableSingletons([targets]))
      findings.add(`mutable singleton:${entry.symbol}#${entry.kind}`)
  }
  // ① the removed names; ② constructions, importers, bindings.
  const constructions: string[] = []
  const bound = new Map<string, number>()
  let shorthands = 0
  for (const unit of units) {
    if (!unit.path.startsWith(SRC)) continue
    walk(unit.source, (node) => {
      if (
        ts.isIdentifier(node) &&
        (node.text === REMOVED[0] || (node.text === REMOVED[1] && nearTheCache(unit.path)))
      )
        findings.add(`removed name:${node.text}@${short(unit.path)}`)
      if (ts.isCallExpression(node) && calleeName(node) === FACTORY) constructions.push(unit.path)
      // The selection key table (`hostState: true`, locked by RFC-394's exhaustive keys) binds nothing.
      if (
        ts.isPropertyAssignment(node) &&
        [GROUP, BINDING].includes(node.name.getText(unit.source)) &&
        node.initializer.kind !== ts.SyntaxKind.TrueKeyword
      ) {
        const name = node.name.getText(unit.source)
        bound.set(name, (bound.get(name) ?? 0) + 1)
      }
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === BINDING) shorthands += 1
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(node.moduleSpecifier) &&
        TARGETS_SPECIFIER.test(node.moduleSpecifier.text) &&
        unit.path !== MODULE_COMPOSITION &&
        unit.path !== INSIGHT
      )
        findings.add(`call-target file imported by: ${short(unit.path)}`)
    })
  }
  const expected = [HOSTED, STANDALONE]
  if (constructions.sort().join() !== expected.join())
    findings.add(`${FACTORY}() called in: ${constructions.map(short).join(', ') || '-'}`)
  for (const [name, count] of Object.entries(BOUND))
    if ((bound.get(name) ?? 0) !== count)
      findings.add(`${name}: bound ${bound.get(name) ?? 0} times (want ${count})`)
  if (shorthands !== SHORTHANDS)
    findings.add(`{ ${BINDING} } shorthand ${shorthands} times (want ${SHORTHANDS})`)
  // ② the module composition re-exports the factory and its type in plain lines, nothing else names them.
  const composition = unitOf(MODULE_COMPOSITION)
  if (composition !== undefined) {
    const lines = composition.source.statements
      .filter(
        (statement): statement is ts.ExportDeclaration =>
          ts.isExportDeclaration(statement) &&
          statement.moduleSpecifier !== undefined &&
          ts.isStringLiteralLike(statement.moduleSpecifier) &&
          statement.moduleSpecifier.text === './application/callGraph/callTargets',
      )
      .map((statement) => flat(statement.getText(composition.source)))
    const want = [
      `export{${FACTORY}}from'./application/callGraph/callTargets'`,
      `exporttype{CallGraphIndexCache}from'./application/callGraph/callTargets'`,
    ]
    if (lines.sort().join('|') !== want.sort().join('|'))
      findings.add(`module composition re-exports: ${lines.join(' | ') || '-'}`)
    let named = 0
    walk(composition.source, (node) => {
      if (ts.isIdentifier(node) && node.text === FACTORY) named += 1
    })
    if (named !== 1) findings.add(`module composition names the factory ${named} times`)
  }
  // ③ the anchored wiring.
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
  // ③ every layer's field is required.
  const profile = unitOf(PROFILE)
  if (profile !== undefined) {
    const group = requiredProperty(profile.source, 'DeploymentSelections', GROUP)
    if (group === null || !group.required || group.type !== 'DeploymentHostState')
      findings.add(`DeploymentSelections.${GROUP}: ${JSON.stringify(group)}`)
    const member = requiredProperty(profile.source, 'DeploymentHostState', BINDING)
    if (member === null || !member.required || member.type !== 'CallGraphIndexCache')
      findings.add(`DeploymentHostState.${BINDING}: ${JSON.stringify(member)}`)
  }
  const insight = unitOf(INSIGHT)
  if (insight !== undefined) {
    const member = requiredParameterMember(insight.source, 'composeTaskWorkspaceInsight', BINDING)
    if (member === null || !member.required || member.type !== 'CallGraphIndexCache')
      findings.add(`composeTaskWorkspaceInsight input.${BINDING}: ${JSON.stringify(member)}`)
  }
  if (targets !== undefined)
    for (const fn of ['getCallTargets', 'worktreeExpandCtx']) {
      const parameter = firstParameter(targets.source, fn)
      if (parameter !== `${BINDING}:CallGraphIndexCache`)
        findings.add(`${fn} first parameter: ${parameter ?? '-'}`)
    }
  const http = unitOf(HTTP)
  if (http !== undefined) {
    let picked = false
    walk(http.source, (node) => {
      if (
        ts.isPropertySignature(node) &&
        node.name.getText(http.source) === 'selections' &&
        ts.isInterfaceDeclaration(node.parent) &&
        node.parent.name.text === 'ProviderAppOwnerInput' &&
        node.questionToken === undefined &&
        node.type !== undefined &&
        flat(node.type.getText(http.source)).includes(`|'${GROUP}'|`)
      )
        picked = true
    })
    if (!picked) findings.add(`ProviderAppOwnerInput.selections: ${GROUP} not picked`)
  }
  return [...findings].sort()
}

describe('RFC-709 ①–③ one cache per deployment profile, the same instance from its construction to the route', () => {
  test(
    'real corpus: no module state, no old name, two constructions in the profiles, every hand-off anchored',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      expect(callGraphIndexFindings(units)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// ④ negative controls
// ---------------------------------------------------------------------------------------------------------------------

/** A forged corpus with exactly the anchored wiring: each file reduced to its hand-off. */
const FORGED: Readonly<Record<string, string>> = {
  [TARGETS]: [
    'const MAX_FILE_BYTES = 2_000_000',
    'export interface CallGraphIndexCache { classIndexFor(root: string, version: string, content: object): Promise<object>; invalidate(root: string): void }',
    'export function createCallGraphIndexCache(): CallGraphIndexCache {',
    '  const indexes = new Map()',
    '  return {',
    '    classIndexFor(root, snapshot, content) { const cached = indexes.get(root); if (cached !== undefined && cached.snapshot === snapshot) return cached.index; const built = content.classIndex(); indexes.set(root, { snapshot, index: built }); return built },',
    '    invalidate(root) { indexes.delete(root) },',
    '  }',
    '}',
    'export async function worktreeExpandCtx(callGraphIndex: CallGraphIndexCache, root: string, content = bind(root)) {',
    '  const version = await content.snapshot()',
    '  return { classIndex: await callGraphIndex.classIndexFor(root, version, content), maxBytes: MAX_FILE_BYTES }',
    '}',
    'export function splitRepoRef(dirs, ref) { return { dir: null, innerRef: ref } }',
    'export async function getCallTargets(callGraphIndex: CallGraphIndexCache, workspaceReadModel, taskId, methodRef, revisionContent = local()) {',
    '  const worktreePath = taskId',
    '  const content = revisionContent.bind(worktreePath)',
    '  const ctx = await worktreeExpandCtx(callGraphIndex, worktreePath, content, workspace.generation)',
    '  return expandMethod(methodRef, ctx)',
    '}',
  ].join('\n'),
  [MODULE_COMPOSITION]: [
    "export { createCallGraphIndexCache } from './application/callGraph/callTargets'",
    "export type { CallGraphIndexCache } from './application/callGraph/callTargets'",
    "export { composeTaskWorkspaceInsight } from './composition/taskWorkspaceInsight'",
  ].join('\n'),
  [INSIGHT]: [
    "import { getCallTargets, type CallGraphIndexCache } from '../application/callGraph/callTargets'",
    'export function composeTaskWorkspaceInsight(input: {',
    '  readonly tasks: object',
    '  readonly callGraphIndex: CallGraphIndexCache',
    '}) {',
    '  return Object.freeze({',
    '    callTargets: (taskId, methodRef) => getCallTargets(input.callGraphIndex, input.tasks, taskId, methodRef, input.content),',
    '  })',
    '}',
  ].join('\n'),
  [PROFILE]: [
    "import type { CallGraphIndexCache } from '@/modules/workspace-insight/composition'",
    'export interface DeploymentHostState { readonly callGraphIndex: CallGraphIndexCache }',
    'export interface DeploymentSelections { readonly hostState: DeploymentHostState }',
  ].join('\n'),
  [STANDALONE]: [
    "import { createCallGraphIndexCache } from '@/modules/workspace-insight/composition'",
    'export function standaloneSelections(input) {',
    '  const callGraphIndex = createCallGraphIndexCache()',
    '  return {',
    '    workspaceMaintenanceFilesystem: createNodeWorkspaceMaintenanceFilesystem({ appHome, invalidateWorkspacePath: (path) => callGraphIndex.invalidate(path) }),',
    '    hostState: { callGraphIndex },',
    '  }',
    '}',
  ].join('\n'),
  [HOSTED]: [
    "import { createCallGraphIndexCache } from '@/modules/workspace-insight/composition'",
    'export async function composeCrewStationProfile(env) {',
    '  const callGraphIndex = createCallGraphIndexCache()',
    '  return { kind: "crewstation", selections: { codeReviewArtifacts, hostState: { callGraphIndex } } }',
    '}',
  ].join('\n'),
  [WORKER]: [
    'export const standaloneMaintenanceWorkerEffects = Object.freeze({',
    '  workspaceMaintenance: ({ appHome }) => ({',
    '    filesystem: (isMaterializingTask) => createNodeWorkspaceMaintenanceFilesystem({ appHome, isMaterializingTask, invalidateWorkspacePath: () => undefined }),',
    '  }),',
    '})',
  ].join('\n'),
  [START]: [
    'export async function startCommand(profile) {',
    '  const sessionInput = Object.freeze({ ...profile.selections, token })',
    '  await composeDaemonProviderBootstrap({',
    '    composeInitial: (bindings) => composeDaemonSession({ ...sessionInput, ...bindings, provider }),',
    '    sessionFactory: { async create(next, bindings) { return (await composeDaemonSession({ ...sessionInput, ...bindings, provider: next })).session } },',
    '  })',
    '}',
  ].join('\n'),
  [APPLICATION]: [
    'export async function composeDaemonApplication(input, phase) {',
    '  return composeProviderAppComposition({ selections: { codeReviewArtifacts: input.codeReviewArtifacts, hostState: input.hostState } })',
    '}',
  ].join('\n'),
  [HTTP]: [
    'export interface ProviderAppOwnerInput {',
    "  readonly selections: Readonly<Pick<DeploymentSelections, | 'codeReviewArtifacts' | 'hostState' | 'repositoryMirrors'>>",
    '}',
    'export function composeProviderAppComposition(input) {',
    '  return { workspaceInsight: composeTaskWorkspaceInsight({ tasks, callGraphIndex: input.selections.hostState.callGraphIndex }) }',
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

describe('RFC-709 ④ negative controls', () => {
  test('the forged corpus with the anchored wiring has no finding', () => {
    expect(callGraphIndexFindings(forged())).toEqual([])
  })

  test('the map’s old name is reported near the cache only; the invalidator’s anywhere', () => {
    const elsewhere = SRC + 'modules/development-automation/application/forgedIndex.ts'
    expect(
      callGraphIndexFindings([
        ...forged(),
        sourceUnit(elsewhere, 'const _indexCache = 1\nexport const size = () => _indexCache\n'),
      ]),
    ).toEqual([])
    expect(
      callGraphIndexFindings([
        ...forged(),
        sourceUnit(elsewhere, 'export function invalidateCallGraphIndex(): void {}\n'),
        sourceUnit(WI + 'application/forgedIndex.ts', 'export const _indexCache = 1\n'),
      ]),
    ).toEqual([
      'removed name:_indexCache@modules/workspace-insight/application/forgedIndex.ts',
      'removed name:invalidateCallGraphIndex@modules/development-automation/application/forgedIndex.ts',
    ])
  })

  test('another host-scoped member may join the group (RFC-710) without a finding', () => {
    expect(
      callGraphIndexFindings(
        forged({
          [STANDALONE]: [
            'hostState: { callGraphIndex },',
            'hostState: { callGraphIndex, materializingSpaces },',
          ],
          [HOSTED]: [
            'hostState: { callGraphIndex } }',
            'hostState: { callGraphIndex, materializingSpaces } }',
          ],
        }),
      ),
    ).toEqual([])
  })

  test('module state comes back in the call-target file: a shared map, a holder built through the factory, a let, a freeze', () => {
    expect(
      callGraphIndexFindings(
        forged({
          [TARGETS]: [
            'export function createCallGraphIndexCache(): CallGraphIndexCache {\n  const indexes = new Map()',
            'const indexes = new Map()\nexport function createCallGraphIndexCache(): CallGraphIndexCache {',
          ],
        }),
      ),
    ).toEqual([
      'module-level collection:indexes',
      'mutable singleton:createCallGraphIndexCache#exported-state-mutator',
      'mutable singleton:indexes#module-instance',
    ])
    expect(
      callGraphIndexFindings(
        forged({
          [TARGETS]: [
            'export function splitRepoRef(',
            'const shared = createCallGraphIndexCache()\nexport const invalidateCallGraphIndex = (root) => shared.invalidate(root)\nexport function splitRepoRef(',
          ],
        }),
      ),
    ).toEqual([
      'call-target exports:createCallGraphIndexCache,getCallTargets,invalidateCallGraphIndex,splitRepoRef,worktreeExpandCtx',
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/standalone.ts, modules/workspace-insight/application/callGraph/callTargets.ts',
      'module-level value:shared',
      'mutable singleton:invalidateCallGraphIndex#exported-state-mutator',
      'mutable singleton:shared#module-instance',
      'removed name:invalidateCallGraphIndex@modules/workspace-insight/application/callGraph/callTargets.ts',
    ])
    expect(
      callGraphIndexFindings(
        forged({
          [TARGETS]: ['export function splitRepoRef(', 'let last\nexport function splitRepoRef('],
        }),
      ),
    ).toEqual(['module-level let:last', 'mutable singleton:last#top-level-let'])
    // Only a `const` number is a constant: a counter or a list at module scope is state.
    expect(
      callGraphIndexFindings(
        forged({
          [TARGETS]: [
            'export function splitRepoRef(',
            "let reads = 0\nconst roots = ['/w']\nexport function splitRepoRef(",
          ],
        }),
      ),
    ).toEqual([
      'module-level let:reads',
      'module-level value:reads',
      'module-level value:roots',
      'mutable singleton:reads#top-level-let',
    ])
    // A frozen literal would hide a module-level holder from the census (RFC-697 design gate M01).
    expect(
      callGraphIndexFindings(
        forged({
          [TARGETS]: [
            '  return {\n    classIndexFor(',
            '  return Object.freeze({\n    classIndexFor(',
          ],
        }).map((unit) =>
          unit.path === TARGETS
            ? sourceUnit(
                TARGETS,
                unit.text.replace(
                  'indexes.delete(root) },\n  }\n}',
                  'indexes.delete(root) },\n  })\n}',
                ),
              )
            : unit,
        ),
      ),
    ).toEqual(['the factory does not return a plain object literal'])
  })

  test('a construction moves: hoisted to bootstrap module scope, a third one, a fresh one per application or route', () => {
    // Hoisted to the standalone file's module scope: one cache per process again, and the census skips bootstrap files.
    expect(
      callGraphIndexFindings(
        forged({
          [STANDALONE]: [
            'export function standaloneSelections(input) {\n  const callGraphIndex = createCallGraphIndexCache()',
            'const callGraphIndex = createCallGraphIndexCache()\nexport function standaloneSelections(input) {',
          ],
        }),
      ),
    ).toEqual(['standalone builds it inside standaloneSelections: 0 (want 1)'])
    expect(
      callGraphIndexFindings(
        forged({
          [HOSTED]: [
            'export async function composeCrewStationProfile(env) {\n  const callGraphIndex = createCallGraphIndexCache()',
            'const callGraphIndex = createCallGraphIndexCache()\nexport async function composeCrewStationProfile(env) {',
          ],
        }),
      ),
    ).toEqual(['hosted builds it inside composeCrewStationProfile: 0 (want 1)'])
    // The application gives the HTTP composition a fresh cache: the route no longer sees what maintenance invalidates.
    expect(
      callGraphIndexFindings(
        forged({
          [APPLICATION]: [
            'hostState: input.hostState',
            'hostState: { callGraphIndex: createCallGraphIndexCache() }',
          ],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'application → the HTTP selections: 0 (want 1)',
        'callGraphIndex: bound 2 times (want 1)',
        'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/daemonApplication.ts, bootstrap/standalone.ts',
      ]),
    )
    expect(
      callGraphIndexFindings(
        forged({
          [HTTP]: [
            'callGraphIndex: input.selections.hostState.callGraphIndex',
            'callGraphIndex: createCallGraphIndexCache()',
          ],
        }),
      ),
    ).toEqual([
      'HTTP → the workspace insight: 0 (want 1)',
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/daemonHttpComposition.ts, bootstrap/standalone.ts',
    ])
    expect(
      callGraphIndexFindings(
        forged({
          [INSIGHT]: [
            'getCallTargets(input.callGraphIndex,',
            'getCallTargets(createCallGraphIndexCache(),',
          ],
        }),
      ),
    ).toEqual([
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/standalone.ts, modules/workspace-insight/composition/taskWorkspaceInsight.ts',
      'the workspace insight → getCallTargets: 0 (want 1)',
    ])
    // The provider-switch candidate gets a host state of its own: its route would miss the source's builds and
    // invalidations.
    expect(
      callGraphIndexFindings(
        forged({
          [START]: [
            'composeDaemonSession({ ...sessionInput, ...bindings, provider: next })',
            'composeDaemonSession({ ...sessionInput, ...bindings, provider: next, hostState: { callGraphIndex: createCallGraphIndexCache() } })',
          ],
        }),
      ),
    ).toEqual([
      'callGraphIndex: bound 2 times (want 1)',
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/daemonStart.ts, bootstrap/standalone.ts',
      'hostState: bound 4 times (want 3)',
      'start: both sessions spread the one session input and none restates the host state: 1 (want 2)',
    ])
  })

  test('the invalidation leaves the route’s instance, a layer drops or loosens a field, a reader takes another cache', () => {
    // The maintenance filesystem invalidates another cache than the one the profile states.
    expect(
      callGraphIndexFindings(
        forged({
          [STANDALONE]: [
            'invalidateWorkspacePath: (path) => callGraphIndex.invalidate(path)',
            'invalidateWorkspacePath: (path) => createCallGraphIndexCache().invalidate(path)',
          ],
        }),
      ),
    ).toEqual([
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/standalone.ts, bootstrap/standalone.ts',
      'standalone: the maintenance filesystem invalidates that instance: 0 (want 1)',
    ])
    // ...or nothing at all: a removed worktree's stale index would survive in the route's cache.
    expect(
      callGraphIndexFindings(
        forged({
          [STANDALONE]: [
            'invalidateWorkspacePath: (path) => callGraphIndex.invalidate(path)',
            'invalidateWorkspacePath: () => undefined',
          ],
        }),
      ),
    ).toEqual(['standalone: the maintenance filesystem invalidates that instance: 0 (want 1)'])
    // The profile states a cache the maintenance filesystem does not invalidate.
    expect(
      callGraphIndexFindings(
        forged({
          [STANDALONE]: [
            'hostState: { callGraphIndex },',
            'hostState: { callGraphIndex: createCallGraphIndexCache() },',
          ],
        }),
      ),
    ).toEqual([
      'callGraphIndex: bound 2 times (want 1)',
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/standalone.ts, bootstrap/standalone.ts',
      'standalone: the host state states that instance: 0 (want 1)',
      '{ callGraphIndex } shorthand 1 times (want 2)',
    ])
    // The hosted profile leaves the group out (a type error too) or the worker starts invalidating something.
    expect(
      callGraphIndexFindings(forged({ [HOSTED]: [', hostState: { callGraphIndex } }', ' }'] })),
    ).toEqual([
      'hostState: bound 2 times (want 3)',
      'hosted: the host state states that instance: 0 (want 1)',
      '{ callGraphIndex } shorthand 1 times (want 2)',
    ])
    expect(
      callGraphIndexFindings(
        forged({
          [WORKER]: [
            'invalidateWorkspacePath: () => undefined',
            'invalidateWorkspacePath: (path) => createCallGraphIndexCache().invalidate(path)',
          ],
        }),
      ),
    ).toEqual([
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/standalone.ts, bootstrap/standaloneMaintenanceWorker.ts',
      'the maintenance worker realm invalidates nothing (it never builds an index): 0 (want 1)',
    ])
    expect(
      callGraphIndexFindings(
        forged({
          [PROFILE]: [
            'readonly hostState: DeploymentHostState',
            'readonly hostState?: DeploymentHostState',
          ],
        }),
      ),
    ).toEqual(['DeploymentSelections.hostState: {"required":false,"type":"DeploymentHostState"}'])
    expect(
      callGraphIndexFindings(
        forged({
          [INSIGHT]: [
            'readonly callGraphIndex: CallGraphIndexCache',
            'readonly callGraphIndex?: CallGraphIndexCache',
          ],
        }),
      ),
    ).toEqual([
      'composeTaskWorkspaceInsight input.callGraphIndex: {"required":false,"type":"CallGraphIndexCache"}',
    ])
    expect(
      callGraphIndexFindings(
        forged({
          [TARGETS]: [
            'getCallTargets(callGraphIndex: CallGraphIndexCache,',
            'getCallTargets(callGraphIndex: CallGraphIndexCache = createCallGraphIndexCache(),',
          ],
        }),
      ),
    ).toEqual([
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/standalone.ts, modules/workspace-insight/application/callGraph/callTargets.ts',
      'getCallTargets first parameter: callGraphIndex:CallGraphIndexCache=createCallGraphIndexCache()',
    ])
    expect(
      callGraphIndexFindings(
        forged({
          [TARGETS]: [
            'await worktreeExpandCtx(callGraphIndex, worktreePath, content, workspace.generation)',
            'await worktreeExpandCtx(createCallGraphIndexCache(), worktreePath, content, workspace.generation)',
          ],
        }),
      ),
    ).toEqual([
      'createCallGraphIndexCache() called in: bootstrap/crewstation.ts, bootstrap/standalone.ts, modules/workspace-insight/application/callGraph/callTargets.ts',
      'getCallTargets → worktreeExpandCtx: 0 (want 1)',
    ])
    expect(
      callGraphIndexFindings(
        forged({
          [HTTP]: ["| 'hostState' |", '|'],
        }),
      ),
    ).toEqual(['ProviderAppOwnerInput.selections: hostState not picked'])
    // A memoizing wrapper in the module composition (RFC-697 implementation gate S1), another importer of the file.
    expect(
      callGraphIndexFindings(
        forged({
          [MODULE_COMPOSITION]: [
            "export { createCallGraphIndexCache } from './application/callGraph/callTargets'",
            "import { createCallGraphIndexCache as create } from './application/callGraph/callTargets'\nlet cache\nexport const createCallGraphIndexCache = () => (cache ??= create())",
          ],
        }),
      ),
    ).toEqual([
      'module composition names the factory 2 times',
      "module composition re-exports: exporttype{CallGraphIndexCache}from'./application/callGraph/callTargets'",
    ])
    expect(
      callGraphIndexFindings([
        ...forged(),
        sourceUnit(
          SRC + 'modules/integration/infrastructure/forged.ts',
          "import { createCallGraphIndexCache } from '@/modules/workspace-insight/application/callGraph/callTargets'\nexport const x = 1",
        ),
      ]),
    ).toEqual(['call-target file imported by: modules/integration/infrastructure/forged.ts'])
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
        callGraphIndexFindings(replaced(path, [[from, to]]))
      const built = `  const ${BINDING} = ${FACTORY}()\n`
      // Hoisted to the standalone file's module scope: one cache per process again, and the census skips bootstrap files.
      expect(
        callGraphIndexFindings(
          replaced(STANDALONE, [
            [built, ''],
            [
              'export function standaloneSelections(',
              `${built.trim()}\nexport function standaloneSelections(`,
            ],
          ]),
        ),
      ).toEqual(['standalone builds it inside standaloneSelections: 0 (want 1)'])
      expect(
        callGraphIndexFindings(
          replaced(HOSTED, [
            [built, ''],
            [
              'export async function composeCrewStationProfile(',
              `${built.trim()}\nexport async function composeCrewStationProfile(`,
            ],
          ]),
        ),
      ).toEqual(['hosted builds it inside composeCrewStationProfile: 0 (want 1)'])
      expect(
        findings(
          STANDALONE,
          `invalidateWorkspacePath: (path) => ${BINDING}.invalidate(path)`,
          'invalidateWorkspacePath: () => undefined',
        ),
      ).toEqual(['standalone: the maintenance filesystem invalidates that instance: 0 (want 1)'])
      // Member-agnostic (RFC-709 implementation gate): RFC-710 adds a member to the hosted group without editing this control.
      const hostedGroup =
        new RegExp(`^ *${GROUP}: \\{[^}\\n]*\\b${BINDING}\\b[^}\\n]*\\},\\n`, 'm').exec(
          all.find((candidate) => candidate.path === HOSTED)!.text,
        )?.[0] ?? `      ${GROUP}: { ${BINDING} },\n`
      expect(findings(HOSTED, hostedGroup, '')).toContain(
        'hosted: the host state states that instance: 0 (want 1)',
      )
      expect(
        findings(
          APPLICATION,
          `${GROUP}: input.${GROUP},`,
          `${GROUP}: { ${BINDING}: ${FACTORY}() },`,
        ),
      ).toContain('application → the HTTP selections: 0 (want 1)')
      expect(
        findings(
          HTTP,
          `${BINDING}: input.selections.${GROUP}.${BINDING},`,
          `${BINDING}: ${FACTORY}(),`,
        ),
      ).toContain('HTTP → the workspace insight: 0 (want 1)')
      expect(
        findings(
          START,
          '              provider: nextProvider,\n',
          `              provider: nextProvider,\n              ${GROUP}: { ${BINDING}: ${FACTORY}() },\n`,
        ),
      ).toContain(
        'start: both sessions spread the one session input and none restates the host state: 1 (want 2)',
      )
      expect(
        findings(
          WORKER,
          'invalidateWorkspacePath: () => undefined',
          `invalidateWorkspacePath: (path) => ${FACTORY}().invalidate(path)`,
        ),
      ).toContain(
        'the maintenance worker realm invalidates nothing (it never builds an index): 0 (want 1)',
      )
      expect(
        findings(
          TARGETS,
          '  return {\n    identityFor(',
          '  return Object.freeze({\n    identityFor(',
        ),
      ).toContain('the factory does not return a plain object literal')
      expect(
        findings(
          TARGETS,
          'function makeReader(',
          `const shared = ${FACTORY}()\nexport const ${REMOVED[0]} = (root: string) => shared.invalidate(root)\nfunction makeReader(`,
        ),
      ).toContain('mutable singleton:shared#module-instance')
      expect(
        findings(
          INSIGHT,
          `getCallTargets(input.${BINDING}, input.tasks,`,
          `getCallTargets(${FACTORY}(), input.tasks,`,
        ),
      ).toContain('the workspace insight → getCallTargets: 0 (want 1)')
      // RFC-730: the cache read takes the version the expansion settled first.
      expect(
        findings(
          TARGETS,
          'classIndex: await callGraphIndex.classIndexFor(root, version, content),',
          'classIndex: await callGraphIndex.classIndexFor(root, root as never, content),',
        ),
      ).toContain('worktreeExpandCtx reads the instance it is given: 0 (want 1)')
    },
    CORPUS_TIMEOUT,
  )
})
