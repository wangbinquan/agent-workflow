// RFC-706 — resource-catalog's operation coordinators, agent-launch reservation and package apply lock are the
// application's (RFC-294 S20, fourth family: resource-catalog).
//
// Why this guard exists: four objects lived at module scope, so every application in one process shared them — the
// SQLite test pool composes many applications per process, and during an RFC-349 provider switch the daemon composes a
// candidate application next to the frozen source:
// - the agent-launch reservation (`application/agents/agentLaunchReservation.ts`, a module-level Map behind
//   `acquireAgentLaunch` / `releaseAgentLaunch` / `isAgentLaunching`): a launch in flight on one application made another
//   application's agent delete answer 409 `agent-launching`;
// - the MCP and plugin operation coordinators (`composition/resourceOperationCoordinators.ts`, two module-level
//   instances bootstrap imported): a probe on one application joined another's in-flight probe, a newer probe on one
//   superseded another's, the MCP write clock and the per-id write queues spanned applications;
// - the resource-package apply lock (`infrastructure/resourcePackageAtomicApply.ts`, a module-level keyed lock): two
//   engines queued the same user + preview token behind each other.
// RFC-706 turns the first three into factories (`createAgentLaunchReservation`, `createResourceOperationCoordinator`)
// built once per application and moves the lock into the engine's function body. Locks:
// ① the three files hold no module state (the singleton census's judgement, plus no top-level `let`, collection,
//    instance or value; the reservation factory returns a plain object literal — a frozen holder hides from the census);
//    the reservation and coordinator files export only their factory (and the reservation's contract type); the old
//    exports are gone from `src`, `public/participants` offers the reservation's type only;
// ② exactly the stated constructions, each inside its function (the census skips bootstrap files, so a module-scope
//    construction there would pass it): `createResourceOperationCoordinator()` twice — `const mcpOperationCoordinator`
//    in `composeDaemonApplication` (the observation bundle's diagnostics are composed before the resource-catalog bundle
//    and need it at construction) and `const pluginOperationCoordinator` in `composeDaemonResourceCatalogModules`;
//    `createAgentLaunchReservation()` once — `const agentLaunches` in the same bundle; `new ResourceOperationCoordinator(`
//    only in the factory; `createAtomicApplyLock()` in resource-catalog only as `const applyLock` in
//    `createResourcePackageAtomicApplyOperations`; bootstrap takes both factories from the module's `composition`, which
//    re-exports each in one plain line (a memoizing wrapper there would give every application one instance again);
// ③ the same binding reaches every consumer, one name at every layer, every field required: the root hands
//    `mcpOperationCoordinator` to the observation bundle (the runtime-test diagnostics) and the resource-catalog bundle
//    (the MCP catalog and its write clock), which returns it to the HTTP composition (the probe use cases); the bundle's
//    `agentLaunches` goes to the classic catalogs (the agent delete check, first in the delete transaction) and through
//    its return value to the task bundle's agent launch resources, which both launch arms (the route launch and the
//    launch participant) share through one dependency object; the arm acquires right before its `try` and releases in
//    its `finally`;
// ④ two instances share nothing (units);
// ⑤ negative controls feed forged sources and variants of the real sources.
// The behaviour of composed applications on one database (both engines) is in
// `rfc706-resource-operations-two-applications.test.ts`.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { createAgentLaunchReservation } from '@/modules/resource-catalog/application/agents/agentLaunchReservation'
import { createResourceOperationCoordinator } from '@/modules/resource-catalog/composition/resourceOperationCoordinators'
import { ResourceOperationCoordinator } from '@/modules/resource-catalog/infrastructure/resourceOperationCoordinator'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const RC = SRC + 'modules/resource-catalog/'
const TE = SRC + 'modules/task-execution/'
const RESERVATION = RC + 'application/agents/agentLaunchReservation.ts'
const COORDINATORS = RC + 'composition/resourceOperationCoordinators.ts'
const APPLY = RC + 'infrastructure/resourcePackageAtomicApply.ts'
const COMPOSITION = RC + 'composition.ts'
const PARTICIPANTS = RC + 'public/participants.ts'
const SEMANTICS = RC + 'infrastructure/agentPersistenceSemantics.ts'
const CLASSIC = RC + 'composition/classicCatalogs.ts'
const AGENT_OPERATIONS = RC + 'composition/agentOperations.ts'
const ROOT = SRC + 'bootstrap/daemonApplication.ts'
const CATALOG_BUNDLE = SRC + 'bootstrap/daemonModules/resourceCatalog.ts'
const OBSERVATION = SRC + 'bootstrap/daemonModules/observation.ts'
const TASK_BUNDLE = SRC + 'bootstrap/daemonModules/taskExecution.ts'
const HTTP = SRC + 'bootstrap/daemonHttpComposition.ts'
const PROVIDER_RUNTIME = TE + 'composition/providerRuntime.ts'
const ARMS = TE + 'application/launch/taskLaunchArms.ts'
const ROUTE_LAUNCH = TE + 'application/launch/taskRouteLaunchOperations.ts'
const LAUNCH_PARTICIPANT = TE + 'application/launch/taskExecutionLaunchParticipant.ts'
const PACKAGE_RUNTIME = RC + 'composition/postgresqlResourcePackageCatalog.ts'
const COMMAND_BOOTSTRAPS = SRC + 'bootstrap/commandBootstraps.ts'

const COORDINATOR_FACTORY = 'createResourceOperationCoordinator'
const RESERVATION_FACTORY = 'createAgentLaunchReservation'
const MCP = 'mcpOperationCoordinator'
const PLUGIN = 'pluginOperationCoordinator'
const LAUNCHES = 'agentLaunches'
const ROOT_FUNCTION = 'composeDaemonApplication'
const BUNDLE_FUNCTION = 'composeDaemonResourceCatalogModules'
const ENGINE_FUNCTION = 'createResourcePackageAtomicApplyOperations'
const MODULE_COMPOSITION = '@/modules/resource-catalog/composition'
/** The module-level functions RFC-706 removed; production must not name them again. */
const REMOVED = ['acquireAgentLaunch', 'releaseAgentLaunch', 'isAgentLaunching'] as const
/** The module-level instances RFC-706 removed: the names live on as local bindings, never exported or module-level. */
const REMOVED_INSTANCES = [MCP, PLUGIN] as const
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet'])
const CORPUS_TIMEOUT = 60_000

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}
const flat = (text: string) => text.replace(/\s+/g, '').replace(/,([}\])])/g, '$1')
const short = (path: string) => path.slice(SRC.length)
const calleeName = (call: ts.CallExpression | ts.NewExpression): string | null =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name.text
      : null
const enclosingCall = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isCallExpression(at)) return calleeName(at)
  return null
}
/** The nearest named function declaration or expression (arrow callbacks in between are skipped). */
const enclosingFunction = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if ((ts.isFunctionDeclaration(at) || ts.isFunctionExpression(at)) && at.name !== undefined)
      return at.name.text
  return null
}
const isExported = (statement: ts.Statement): boolean =>
  (ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  )

interface Anchor {
  readonly id: string
  readonly file: string
  readonly count: number
  readonly match: (node: ts.Node, source: ts.SourceFile) => boolean
}
/** `const name = init` inside the named function. */
const built =
  (name: string, init: string, inside: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === name &&
    node.initializer !== undefined &&
    flat(node.initializer.getText(source)) === flat(init) &&
    enclosingFunction(node) === inside
/** `name: value` inside the given call's arguments. */
const prop =
  (name: string, value: string, inside: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isPropertyAssignment(node) &&
    node.name.getText(source) === name &&
    flat(node.initializer.getText(source)) === flat(value) &&
    enclosingCall(node) === inside
/** The shorthand `name` inside the given call's arguments. */
const shorthand =
  (name: string, inside: string) =>
  (node: ts.Node): boolean =>
    ts.isShorthandPropertyAssignment(node) &&
    node.name.text === name &&
    enclosingCall(node) === inside
/** A call whose callee text (`a.b.c`) and every argument's text are exactly these. */
const exactCall =
  (callee: string, args: readonly string[]) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    flat(node.expression.getText(source)) === flat(callee) &&
    node.arguments.length === args.length &&
    args.every((arg, index) => flat(node.arguments[index]!.getText(source)) === flat(arg))
/** `const { …, name, … } = from` inside the named function (no rename, no default). */
const destructured =
  (name: string, from: string, inside: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isBindingElement(node) &&
    node.propertyName === undefined &&
    node.initializer === undefined &&
    node.name.getText(source) === name &&
    ts.isVariableDeclaration(node.parent.parent) &&
    node.parent.parent.initializer !== undefined &&
    flat(node.parent.parent.initializer.getText(source)) === flat(from) &&
    enclosingFunction(node) === inside

/** Every construction and hand-off, from each factory to each consumer (RFC-706 design §0). */
export const ANCHORS: readonly Anchor[] = [
  // The MCP coordinator: one per application, at the root, next to the probe environment.
  {
    id: 'root builds the MCP coordinator inside composeDaemonApplication',
    file: ROOT,
    count: 1,
    match: built(MCP, `${COORDINATOR_FACTORY}()`, ROOT_FUNCTION),
  },
  {
    id: 'root → observation bundle',
    file: ROOT,
    count: 1,
    match: shorthand(MCP, 'composeDaemonObservationModules'),
  },
  {
    id: 'root → resource-catalog bundle',
    file: ROOT,
    count: 1,
    match: shorthand(MCP, BUNDLE_FUNCTION),
  },
  {
    id: 'observation bundle takes its input',
    file: OBSERVATION,
    count: 1,
    match: destructured(MCP, 'input', 'composeDaemonObservationModules'),
  },
  {
    id: 'observation bundle → runtime-test diagnostics',
    file: OBSERVATION,
    count: 1,
    match: prop('coordinator', MCP, 'mcpDiagnostics'),
  },
  {
    id: 'resource-catalog bundle takes its input',
    file: CATALOG_BUNDLE,
    count: 1,
    match: built(MCP, `input.${MCP}`, BUNDLE_FUNCTION),
  },
  {
    id: 'resource-catalog bundle → MCP catalog',
    file: CATALOG_BUNDLE,
    count: 1,
    match: prop('coordinator', MCP, 'composeMcpCatalog'),
  },
  {
    id: 'the MCP write clock reads the same coordinator',
    file: CATALOG_BUNDLE,
    count: 1,
    match: (node, source) =>
      ts.isCallExpression(node) &&
      flat(node.expression.getText(source)) === `${MCP}.nextCausalTimestamp` &&
      node.arguments.length === 3 &&
      flat(node.arguments[0]!.getText(source)) === 'mcp.id' &&
      flat(node.arguments[1]!.getText(source)) === 'input.mcpProbe.clock()' &&
      flat(node.arguments[2]!.getText(source)) ===
        flat(
          `[mcp.updatedAt + 1, (persisted?.startedAt ?? 0) + 1, ${MCP}.activeLastStartedAt(mcp.id) + 1]`,
        ) &&
      enclosingCall(node) === 'composeMcpCatalog',
  },
  {
    id: 'resource-catalog bundle returns the MCP coordinator',
    file: CATALOG_BUNDLE,
    count: 1,
    match: shorthand(MCP, 'freeze'),
  },
  {
    id: 'HTTP takes the bundle’s MCP coordinator',
    file: HTTP,
    count: 1,
    match: destructured(MCP, 'resourceCatalogModules', 'composeProviderAppComposition'),
  },
  {
    id: 'HTTP → MCP probe use cases',
    file: HTTP,
    count: 1,
    match: prop('coordinator', MCP, 'composeMcpProbeOperations'),
  },
  // The plugin coordinator and the agent-launch reservation: one per application, in the resource-catalog bundle.
  {
    id: 'resource-catalog bundle builds the plugin coordinator inside the bundle function',
    file: CATALOG_BUNDLE,
    count: 1,
    match: built(PLUGIN, `${COORDINATOR_FACTORY}()`, BUNDLE_FUNCTION),
  },
  {
    id: 'resource-catalog bundle → plugin catalog',
    file: CATALOG_BUNDLE,
    count: 1,
    match: prop('coordinator', PLUGIN, 'composePluginCatalog'),
  },
  {
    id: 'resource-catalog bundle builds the agent-launch reservation inside the bundle function',
    file: CATALOG_BUNDLE,
    count: 1,
    match: built(LAUNCHES, `${RESERVATION_FACTORY}()`, BUNDLE_FUNCTION),
  },
  {
    id: 'resource-catalog bundle → classic catalogs (the agent delete check)',
    file: CATALOG_BUNDLE,
    count: 1,
    match: shorthand(LAUNCHES, 'composeClassicCatalogs'),
  },
  {
    id: 'resource-catalog bundle returns the reservation',
    file: CATALOG_BUNDLE,
    count: 1,
    match: shorthand(LAUNCHES, 'freeze'),
  },
  {
    id: 'classic catalogs → agent persistence semantics',
    file: CLASSIC,
    count: 1,
    match: prop(LAUNCHES, `input.${LAUNCHES}`, 'createAgentPersistenceSemantics'),
  },
  {
    id: 'database agent catalog → agent persistence semantics',
    file: AGENT_OPERATIONS,
    count: 1,
    match: prop(LAUNCHES, `input.${LAUNCHES}`, 'createAgentPersistenceSemantics'),
  },
  {
    id: 'the delete transaction hands its input to the reference check',
    file: SEMANTICS,
    count: 1,
    match: exactCall('assertNotReferenced', [
      'transaction',
      'authority',
      'current',
      'input.taskReferences',
      'input.scheduleReferences',
      `input.${LAUNCHES}`,
    ]),
  },
  {
    // The hook's first statement: nothing (another refusal, another read) runs ahead of the launching check.
    id: 'the delete transaction hook runs the reference check first',
    file: SEMANTICS,
    count: 1,
    match: (node, source) => {
      if (
        !ts.isMethodDeclaration(node) ||
        node.name.getText(source) !== 'assertDeleteInTransaction'
      )
        return false
      const first = node.body?.statements[0]
      return (
        first !== undefined &&
        ts.isExpressionStatement(first) &&
        ts.isAwaitExpression(first.expression) &&
        ts.isCallExpression(first.expression.expression) &&
        calleeName(first.expression.expression) === 'assertNotReferenced'
      )
    },
  },
  {
    id: 'the reference check refuses a launching agent first',
    file: SEMANTICS,
    count: 1,
    match: (node, source) => {
      if (!ts.isFunctionDeclaration(node) || node.name?.text !== 'assertNotReferenced') return false
      const first = node.body?.statements[0]
      return (
        first !== undefined &&
        ts.isIfStatement(first) &&
        flat(first.expression.getText(source)) === `${LAUNCHES}.isLaunching(current.id)` &&
        flat(first.thenStatement.getText(source)).startsWith(
          flat(
            "{ throw new ConflictError( 'agent-launching', `agent '${current.name}' has a task launch in progress; retry after it completes`",
          ),
        )
      )
    },
  },
  {
    id: 'task bundle → the agent launch resources',
    file: TASK_BUNDLE,
    count: 1,
    match: prop(LAUNCHES, `input.resources.${LAUNCHES}`, 'freeze'),
  },
  {
    id: 'task bundle → the route launch dependencies',
    file: TASK_BUNDLE,
    count: 1,
    match: prop('agent', 'agentLaunchResources', 'composeTaskExecutionProviderRuntime'),
  },
  {
    id: 'route launch arm and launch participant share one dependency object',
    file: PROVIDER_RUNTIME,
    count: 2,
    match: (node, source) =>
      ts.isCallExpression(node) &&
      ['createTaskRouteLaunchOperations', 'createTaskExecutionLaunchParticipant'].includes(
        calleeName(node) ?? '',
      ) &&
      node.arguments.length === 1 &&
      flat(node.arguments[0]!.getText(source)) === 'routeLaunchDependencies',
  },
  {
    id: 'route launch operations → the agent arm',
    file: ROUTE_LAUNCH,
    count: 1,
    match: exactCall('createAgentRouteLaunch', ['dependencies']),
  },
  {
    id: 'launch participant → the agent arm',
    file: LAUNCH_PARTICIPANT,
    count: 1,
    match: exactCall('createAgentRouteLaunch', ['dependencies']),
  },
  {
    id: 'the agent arm acquires right before its try and releases in its finally',
    file: ARMS,
    count: 1,
    match: (node, source) => {
      if (!ts.isTryStatement(node) || node.finallyBlock === undefined) return false
      const block = node.parent
      if (!ts.isBlock(block)) return false
      const before = block.statements[block.statements.indexOf(node) - 1]
      return (
        before !== undefined &&
        flat(before.getText(source)) === `dependencies.agent.${LAUNCHES}.acquire(agent.id)` &&
        node.finallyBlock.statements.length === 1 &&
        flat(node.finallyBlock.statements[0]!.getText(source)) ===
          `dependencies.agent.${LAUNCHES}.release(agent.id)` &&
        enclosingFunction(node) === 'launchAgent'
      )
    },
  },
  // The package apply lock: one per engine (one engine per application; the CLI is its own process).
  {
    id: 'the engine builds its apply lock inside its function body',
    file: APPLY,
    count: 1,
    match: built('applyLock', 'createAtomicApplyLock()', ENGINE_FUNCTION),
  },
  {
    id: 'the engine queues applies by user and preview token',
    file: APPLY,
    count: 1,
    match: (node, source) =>
      ts.isCallExpression(node) &&
      flat(node.expression.getText(source)) === 'applyLock.run' &&
      node.arguments.length === 2 &&
      flat(node.arguments[0]!.getText(source)) ===
        '`${input.actor.user.id}:${input.previewToken}`' &&
      flat(node.arguments[1]!.getText(source)) === '()=>applyUnlocked(input)' &&
      enclosingFunction(node) === ENGINE_FUNCTION,
  },
]

/** Production callers each factory on the way to a consumer may have (a new caller is a consumer to anchor, or a second instance). */
const ONLY_AT: Readonly<Record<string, readonly string[]>> = {
  [COORDINATOR_FACTORY]: [CATALOG_BUNDLE, ROOT],
  [RESERVATION_FACTORY]: [CATALOG_BUNDLE],
  composeDaemonObservationModules: [ROOT],
  [BUNDLE_FUNCTION]: [ROOT],
  composeMcpCatalog: [CATALOG_BUNDLE],
  composePluginCatalog: [CATALOG_BUNDLE],
  composeMcpProbeOperations: [HTTP],
  composeClassicCatalogs: [CATALOG_BUNDLE],
  createAgentPersistenceSemantics: [AGENT_OPERATIONS, CLASSIC],
  createAgentRouteLaunch: [LAUNCH_PARTICIPANT, ROUTE_LAUNCH],
  createTaskRouteLaunchOperations: [PROVIDER_RUNTIME],
  createTaskExecutionLaunchParticipant: [PROVIDER_RUNTIME],
  [ENGINE_FUNCTION]: [PACKAGE_RUNTIME],
  composeResourcePackageRuntime: [COMMAND_BOOTSTRAPS, HTTP],
}
/** How many production calls each has. */
const CALLS: Readonly<Record<string, number>> = {
  [COORDINATOR_FACTORY]: 2,
  [RESERVATION_FACTORY]: 1,
  composeDaemonObservationModules: 1,
  [BUNDLE_FUNCTION]: 1,
  composeMcpProbeOperations: 1,
  composeClassicCatalogs: 1,
  [ENGINE_FUNCTION]: 1,
}
/** Each layer's field is required: a missing hand-off is a type error, not a silent fresh instance. */
const REQUIRED: readonly (readonly [file: string, container: string, field: string])[] = [
  [OBSERVATION, 'DaemonObservationInput', MCP],
  [CATALOG_BUNDLE, BUNDLE_FUNCTION, MCP],
  [CLASSIC, 'ClassicCatalogCompositionDependencies', LAUNCHES],
  [SEMANTICS, 'createAgentPersistenceSemantics', LAUNCHES],
  [AGENT_OPERATIONS, 'composeDatabaseAgentCatalog', LAUNCHES],
  [ARMS, 'AgentRouteLaunchDependencies', LAUNCHES],
]
/** Every binding of these names in these files is the anchored one (no fresh instance, no default). */
const BINDINGS: readonly (readonly [file: string, name: string, allowed: readonly string[]])[] = [
  [ROOT, MCP, [MCP]],
  [OBSERVATION, 'coordinator', [MCP]],
  [CATALOG_BUNDLE, 'coordinator', [MCP, PLUGIN]],
  [CATALOG_BUNDLE, LAUNCHES, [LAUNCHES]],
  [CATALOG_BUNDLE, MCP, [MCP]],
  [HTTP, 'coordinator', [MCP]],
  [CLASSIC, LAUNCHES, [`input.${LAUNCHES}`]],
  [AGENT_OPERATIONS, LAUNCHES, [`input.${LAUNCHES}`]],
  [TASK_BUNDLE, LAUNCHES, [`input.resources.${LAUNCHES}`]],
]

/** The member `field` of the interface or function parameter type `container` is declared and required. */
function requiredField(source: ts.SourceFile, container: string, field: string): boolean | null {
  let found: boolean | null = null
  for (const statement of source.statements) {
    const scope =
      ts.isInterfaceDeclaration(statement) && statement.name.text === container
        ? statement
        : ts.isFunctionDeclaration(statement) && statement.name?.text === container
          ? statement.parameters[0]?.type
          : undefined
    if (scope === undefined) continue
    walk(scope, (node) => {
      if (ts.isPropertySignature(node) && node.name.getText(source) === field)
        found = found !== false && node.questionToken === undefined
    })
  }
  return found
}

/** The module-state findings of one of the three files (the census plus the guard's own top-level checks). */
function moduleStateFindings(unit: SourceUnit, label: string, strictValues: boolean): string[] {
  const findings: string[] = []
  for (const statement of unit.source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      const name = declaration.name.getText(unit.source)
      if ((statement.declarationList.flags & ts.NodeFlags.Let) !== 0)
        findings.push(`${label}: module-level let:${name}`)
      const init = declaration.initializer
      if (init === undefined) continue
      if (ts.isNewExpression(init))
        findings.push(
          COLLECTIONS.has(init.expression.getText(unit.source))
            ? `${label}: module-level collection:${name}`
            : `${label}: module-level instance:${name}`,
        )
      else if (ts.isCallExpression(init) && /^create[A-Z]/.test(calleeName(init) ?? ''))
        findings.push(`${label}: module-level construction:${name}`)
      else if (strictValues && !ts.isArrowFunction(init))
        findings.push(`${label}: module-level value:${name}`)
    }
  }
  for (const entry of mutableSingletons([unit]))
    findings.push(`${label}: mutable singleton:${entry.symbol}#${entry.kind}`)
  return findings
}

/** What a file exports, values and types, by name (re-exports are reported). */
function exportsOf(unit: SourceUnit, label: string, findings: Set<string>): string[] {
  const exported: string[] = []
  for (const statement of unit.source.statements) {
    if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement))
      findings.add(`${label}: re-export`)
    if (!isExported(statement)) continue
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        exported.push(declaration.name.getText(unit.source))
    else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name !== undefined
    )
      exported.push(statement.name.text)
  }
  return exported.sort()
}

/** `export { name } from 'specifier'` exactly once in the file, and the file declares no `name`. */
function plainReexport(unit: SourceUnit, name: string, specifier: string): boolean {
  const plain = unit.source.statements.filter(
    (statement) =>
      ts.isExportDeclaration(statement) &&
      flat(statement.getText(unit.source)) === flat(`export { ${name} } from '${specifier}'`),
  ).length
  let declared = 0
  walk(unit.source, (node) => {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isClassDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    )
      declared += 1
    if (ts.isExportSpecifier(node) && node.name.text === name) declared += 1
  })
  return plain === 1 && declared === 1
}

/** The file value-imports `name` from `specifier`, unaliased. */
function valueImports(unit: SourceUnit, name: string, specifier: string): boolean {
  return unit.source.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === specifier &&
      statement.importClause?.isTypeOnly !== true &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.some(
        (element) =>
          element.name.text === name && element.propertyName === undefined && !element.isTypeOnly,
      ),
  )
}

export function resourceOperationFindings(units: readonly SourceUnit[]): string[] {
  const findings = new Set<string>()
  const unitOf = (path: string) => {
    const unit = units.find((candidate) => candidate.path === path)
    if (unit === undefined) findings.add('missing source: ' + path)
    return unit
  }
  // ① module state of the three files; their exports.
  const reservation = unitOf(RESERVATION)
  if (reservation !== undefined) {
    for (const finding of moduleStateFindings(reservation, 'reservation', true))
      findings.add(finding)
    const exported = exportsOf(reservation, 'reservation', findings)
    if (exported.join() !== ['AgentLaunchReservation', RESERVATION_FACTORY].join())
      findings.add(`reservation exports:${exported.join(',')}`)
    const factory = reservation.source.statements.find(
      (statement): statement is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === RESERVATION_FACTORY,
    )
    const returned = factory?.body?.statements.filter(ts.isReturnStatement) ?? []
    if (
      returned.length !== 1 ||
      returned[0]!.expression === undefined ||
      !ts.isObjectLiteralExpression(returned[0]!.expression)
    )
      findings.add('reservation: the factory does not return a plain object literal')
  }
  const coordinators = unitOf(COORDINATORS)
  if (coordinators !== undefined) {
    for (const finding of moduleStateFindings(coordinators, 'coordinators', true))
      findings.add(finding)
    const exported = exportsOf(coordinators, 'coordinators', findings)
    if (exported.join() !== COORDINATOR_FACTORY)
      findings.add(`coordinators exports:${exported.join(',')}`)
  }
  const apply = unitOf(APPLY)
  if (apply !== undefined)
    for (const finding of moduleStateFindings(apply, 'package apply', false)) findings.add(finding)
  // ① the old exports; ② constructions and callers.
  const calls = new Map<string, string[]>()
  for (const unit of units) {
    if (!unit.path.startsWith(SRC)) continue
    for (const statement of unit.source.statements) {
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations) {
          const name = declaration.name.getText(unit.source)
          if ((REMOVED_INSTANCES as readonly string[]).includes(name))
            findings.add(`module-level ${name}:${short(unit.path)}`)
        }
    }
    walk(unit.source, (node) => {
      if (ts.isIdentifier(node) && (REMOVED as readonly string[]).includes(node.text))
        findings.add(`removed name:${node.text}@${short(unit.path)}`)
      if (
        ts.isExportSpecifier(node) &&
        (REMOVED_INSTANCES as readonly string[]).includes(node.name.text)
      )
        findings.add(`exported ${node.name.text}:${short(unit.path)}`)
      if (ts.isNewExpression(node) && calleeName(node) === 'ResourceOperationCoordinator') {
        const where = `${short(unit.path)}#${enclosingFunction(node) ?? '<module>'}`
        if (where !== `${short(COORDINATORS)}#${COORDINATOR_FACTORY}`)
          findings.add(`new ResourceOperationCoordinator() in: ${where}`)
        calls.set('new', [...(calls.get('new') ?? []), unit.path])
      }
      if (ts.isCallExpression(node)) {
        const name = calleeName(node)
        if (name === null) return
        if (name in ONLY_AT) calls.set(name, [...(calls.get(name) ?? []), unit.path])
        if (name === 'createAtomicApplyLock' && unit.path.startsWith(RC)) {
          const where = `${short(unit.path)}#${enclosingFunction(node) ?? '<module>'}`
          if (where !== `${short(APPLY)}#${ENGINE_FUNCTION}`)
            findings.add(`createAtomicApplyLock() in: ${where}`)
        }
      }
    })
  }
  if ((calls.get('new') ?? []).length !== 1)
    findings.add(`new ResourceOperationCoordinator() ${(calls.get('new') ?? []).length} times`)
  for (const [name, files] of Object.entries(ONLY_AT)) {
    const at = [...(calls.get(name) ?? [])].sort()
    if (at.length === 0 || at.some((file) => !files.includes(file)))
      findings.add(`${name}() called in: ${at.map(short).join(', ') || '-'}`)
  }
  for (const [name, count] of Object.entries(CALLS)) {
    const at = calls.get(name) ?? []
    if (at.length !== count) findings.add(`${name}() called ${at.length} times (want ${count})`)
  }
  // ② the factories reach bootstrap as plain re-exports of the module's composition.
  const composition = unitOf(COMPOSITION)
  if (composition !== undefined) {
    if (
      !plainReexport(
        composition,
        COORDINATOR_FACTORY,
        './composition/resourceOperationCoordinators',
      )
    )
      findings.add(`composition: ${COORDINATOR_FACTORY} is not a plain re-export`)
    if (
      !plainReexport(
        composition,
        RESERVATION_FACTORY,
        './application/agents/agentLaunchReservation',
      )
    )
      findings.add(`composition: ${RESERVATION_FACTORY} is not a plain re-export`)
  }
  const root = unitOf(ROOT)
  if (root !== undefined && !valueImports(root, COORDINATOR_FACTORY, MODULE_COMPOSITION))
    findings.add(`root: ${COORDINATOR_FACTORY} is not taken from the module's composition`)
  const bundle = unitOf(CATALOG_BUNDLE)
  if (bundle !== undefined)
    for (const factory of [COORDINATOR_FACTORY, RESERVATION_FACTORY])
      if (!valueImports(bundle, factory, MODULE_COMPOSITION))
        findings.add(`bundle: ${factory} is not taken from the module's composition`)
  // ① the public surface offers the reservation's contract only.
  const participants = unitOf(PARTICIPANTS)
  if (participants !== undefined)
    for (const statement of participants.source.statements)
      if (
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === '../application/agents/agentLaunchReservation' &&
        (!statement.isTypeOnly ||
          statement.exportClause === undefined ||
          !ts.isNamedExports(statement.exportClause) ||
          statement.exportClause.elements.map((element) => element.name.text).join() !==
            'AgentLaunchReservation')
      )
        findings.add('participants: offers more than the reservation’s type')
  // ③ required fields; every binding of the names is the anchored one.
  for (const [file, container, field] of REQUIRED) {
    const unit = units.find((candidate) => candidate.path === file)
    if (unit === undefined) continue
    const required = requiredField(unit.source, container, field)
    if (required !== true)
      findings.add(
        `${short(file)}: ${container}.${field} ${required === null ? 'missing' : 'optional'}`,
      )
  }
  for (const [file, name, allowed] of BINDINGS) {
    const unit = units.find((candidate) => candidate.path === file)
    if (unit === undefined) continue
    walk(unit.source, (node) => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(unit.source) === name &&
        !allowed.includes(flat(node.initializer.getText(unit.source)))
      )
        findings.add(
          `${short(file)}: ${name} bound to ${flat(node.initializer.getText(unit.source))}`,
        )
    })
  }
  const taskBundle = unitOf(TASK_BUNDLE)
  if (
    taskBundle !== undefined &&
    requiredField(taskBundle.source, 'DaemonTaskExecutionInput', 'resources') !== true
  )
    findings.add('task bundle: DaemonTaskExecutionInput.resources missing or optional')
  if (
    taskBundle !== undefined &&
    !/Pick<\s*DaemonResourceCatalogModules,[^>]*'agentLaunches'/.test(taskBundle.text)
  )
    findings.add('task bundle: the resources input does not take the bundle’s agentLaunches')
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
  return [...findings].sort()
}

describe('RFC-706 ①–③ one instance per application, the same instance at every consumer', () => {
  test(
    'real corpus: no module state, no old export, the stated constructions only, every hand-off anchored',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      expect(resourceOperationFindings(units)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// ④ two instances
// ---------------------------------------------------------------------------------------------------------------------

describe('RFC-706 ④ instances are independent', () => {
  test('a reservation counts holders per agent id and touches no other reservation', () => {
    const a = createAgentLaunchReservation()
    const b = createAgentLaunchReservation()
    expect(a).not.toBe(b)
    // A plain object: a frozen module-level holder would hide from the census.
    expect(Object.isFrozen(a)).toBe(false)
    expect(Object.keys(a).sort()).toEqual(['acquire', 'isLaunching', 'release'])
    a.acquire('agent-1')
    a.acquire('agent-1')
    expect([a.isLaunching('agent-1'), b.isLaunching('agent-1')]).toEqual([true, false])
    b.release('agent-1')
    expect(a.isLaunching('agent-1')).toBe(true)
    a.release('agent-1')
    expect(a.isLaunching('agent-1')).toBe(true)
    a.release('agent-1')
    expect(a.isLaunching('agent-1')).toBe(false)
    // Releasing an id nobody holds is a no-op, never a negative count.
    a.release('agent-1')
    a.acquire('agent-1')
    expect(a.isLaunching('agent-1')).toBe(true)
    a.release('agent-1')
    expect(a.isLaunching('agent-1')).toBe(false)
  })

  test('each coordinator is a fresh instance: locks, de-duplication and clocks do not cross', async () => {
    const a = createResourceOperationCoordinator()
    const b = createResourceOperationCoordinator()
    expect(a).toBeInstanceOf(ResourceOperationCoordinator)
    expect(a).not.toBe(b)
    expect(Object.isFrozen(a)).toBe(false)
    // A held lock on A does not queue B.
    const holdA = Promise.withResolvers<void>()
    const heldA = a.runExclusive('id', () => holdA.promise)
    let ranB = false
    await b.runExclusive('id', () => {
      ranB = true
    })
    expect(ranB).toBe(true)
    // A second caller on A waits for the first.
    let ranA2 = false
    const queuedA = a.runExclusive('id', () => {
      ranA2 = true
    })
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
    expect(ranA2).toBe(false)
    holdA.resolve()
    await Promise.all([heldA, queuedA])
    expect(ranA2).toBe(true)
    // Same id + hash joins on one coordinator only.
    const holdOp = Promise.withResolvers<string>()
    const first = a.runDeduplicatedOperation('id', 'h', () => holdOp.promise)
    expect(a.runDeduplicatedOperation('id', 'h', async () => 'other')).toBe(first)
    const separate = b.runDeduplicatedOperation('id', 'h', async () => 'b')
    expect(separate).not.toBe(first)
    holdOp.resolve('a')
    expect(await Promise.all([first, separate])).toEqual(['a', 'b'])
    // Generations and the logical clock are per coordinator.
    expect(a.beginOperation('id', 10, []).generation).toBe(1)
    expect(b.latestGeneration('id')).toBe(0)
    expect(b.nextCausalTimestamp('id', 5, [])).toBe(5)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑤ negative controls
// ---------------------------------------------------------------------------------------------------------------------

/** A forged corpus with exactly the anchored wiring: each consumer file reduced to its hand-off. */
const FORGED: Readonly<Record<string, string>> = {
  [RESERVATION]: [
    'export interface AgentLaunchReservation { acquire(id: string): void }',
    'export function createAgentLaunchReservation(): AgentLaunchReservation {',
    '  const launchingAgentIds = new Map<string, number>()',
    '  return { acquire: (id) => { launchingAgentIds.set(id, 1) } }',
    '}',
  ].join('\n'),
  [COORDINATORS]: [
    "import { ResourceOperationCoordinator } from '../infrastructure/resourceOperationCoordinator'",
    'export function createResourceOperationCoordinator(): ResourceOperationCoordinator {',
    '  return new ResourceOperationCoordinator()',
    '}',
  ].join('\n'),
  [APPLY]: [
    "import { createAtomicApplyLock } from '@/platform/atomic-apply/keyedLock'",
    "const PACKAGE_IDEMPOTENCY_SCOPE = 'package'",
    'export function createResourcePackageAtomicApplyOperations(dependencies) {',
    '  const applyLock = createAtomicApplyLock()',
    '  async function applyUnlocked(input) { return input }',
    '  return Object.freeze({',
    '    apply: (input) =>',
    '      applyLock.run(`${input.actor.user.id}:${input.previewToken}`, () => applyUnlocked(input)),',
    '  })',
    '}',
  ].join('\n'),
  [COMPOSITION]: [
    "export { createResourceOperationCoordinator } from './composition/resourceOperationCoordinators'",
    "export { createAgentLaunchReservation } from './application/agents/agentLaunchReservation'",
  ].join('\n'),
  [PARTICIPANTS]:
    "export type { AgentLaunchReservation } from '../application/agents/agentLaunchReservation'",
  [SEMANTICS]: [
    'async function assertNotReferenced(transaction, authority, current, taskReferences, scheduleReferences, agentLaunches) {',
    '  if (agentLaunches.isLaunching(current.id)) {',
    '    throw new ConflictError(',
    "      'agent-launching',",
    "      `agent '${current.name}' has a task launch in progress; retry after it completes`,",
    '    )',
    '  }',
    '}',
    'export function createAgentPersistenceSemantics(input: { readonly agentLaunches: AgentLaunchReservation }) {',
    '  return { async assertDeleteInTransaction(transaction, authority, current) {',
    '    await assertNotReferenced(transaction, authority, current, input.taskReferences, input.scheduleReferences, input.agentLaunches)',
    '  } }',
    '}',
  ].join('\n'),
  [CLASSIC]: [
    'export interface ClassicCatalogCompositionDependencies { readonly agentLaunches: AgentLaunchReservation }',
    'export function composeClassicCatalogs(input) {',
    '  return createAgentPersistenceSemantics({ db: input.db, agentLaunches: input.agentLaunches })',
    '}',
  ].join('\n'),
  [AGENT_OPERATIONS]: [
    'export function composeDatabaseAgentCatalog(input: { readonly agentLaunches: AgentLaunchReservation }) {',
    '  return createAgentPersistenceSemantics({ db: input.db, agentLaunches: input.agentLaunches })',
    '}',
  ].join('\n'),
  [ROOT]: [
    "import { createResourceOperationCoordinator } from '@/modules/resource-catalog/composition'",
    'export async function composeDaemonApplication(input) {',
    '  const mcpOperationCoordinator = createResourceOperationCoordinator()',
    '  const observationModules = composeDaemonObservationModules({ db: input.db, mcpOperationCoordinator })',
    '  const resourceCatalogModules = composeDaemonResourceCatalogModules({ db: input.db, mcpOperationCoordinator })',
    '}',
  ].join('\n'),
  [OBSERVATION]: [
    'export interface DaemonObservationInput { readonly mcpOperationCoordinator: Coordinator }',
    'export function composeDaemonObservationModules(input: DaemonObservationInput) {',
    '  const { identityAccess, mcpOperationCoordinator } = input',
    '  return input.adapters.mcpDiagnostics({ coordinator: mcpOperationCoordinator })',
    '}',
  ].join('\n'),
  [CATALOG_BUNDLE]: [
    'import {',
    '  createAgentLaunchReservation,',
    '  createResourceOperationCoordinator,',
    "} from '@/modules/resource-catalog/composition'",
    'export function composeDaemonResourceCatalogModules(input: { readonly mcpOperationCoordinator: Coordinator }) {',
    '  const mcpOperationCoordinator = input.mcpOperationCoordinator',
    '  const pluginOperationCoordinator = createResourceOperationCoordinator()',
    '  const agentLaunches = createAgentLaunchReservation()',
    '  const classicCatalogs = composeClassicCatalogs({ db, agentLaunches })',
    '  const mcpCatalog = composeMcpCatalog({',
    '    coordinator: mcpOperationCoordinator,',
    '    nextMutationTimestamp: async (mcp) => {',
    '      const persisted = await getProbeByMcpId(mcpProbeStore, mcp.id)',
    '      return mcpOperationCoordinator.nextCausalTimestamp(mcp.id, input.mcpProbe.clock(), [',
    '        mcp.updatedAt + 1,',
    '        (persisted?.startedAt ?? 0) + 1,',
    '        mcpOperationCoordinator.activeLastStartedAt(mcp.id) + 1,',
    '      ])',
    '    },',
    '  })',
    '  const pluginCatalog = composePluginCatalog({ db, coordinator: pluginOperationCoordinator })',
    '  return Object.freeze({ classicCatalogs, agentLaunches, mcpOperationCoordinator, mcpCatalog, pluginCatalog })',
    '}',
  ].join('\n'),
  [TASK_BUNDLE]: [
    'export interface DaemonTaskExecutionInput {',
    "  readonly resources: Pick<DaemonResourceCatalogModules, 'agentCatalog' | 'agentLaunches'>",
    '}',
    'export function composeDaemonTaskExecutionModules(input: DaemonTaskExecutionInput) {',
    '  const agentLaunchResources = Object.freeze({',
    '    resources: composeAgentLaunchResourceOperations({ db }),',
    '    agentLaunches: input.resources.agentLaunches,',
    '  })',
    '  return composeTaskExecutionProviderRuntime({ routeLaunch: { agent: agentLaunchResources } })',
    '}',
  ].join('\n'),
  [HTTP]: [
    'export function composeProviderAppComposition(input, resourceCatalogModules) {',
    '  const { mcpCatalog, mcpOperationCoordinator } = resourceCatalogModules',
    '  const probes = composeMcpProbeOperations({ queries: mcpCatalog.queries, coordinator: mcpOperationCoordinator })',
    '  const packages = composeResourcePackageRuntime({ db: input.db })',
    '}',
  ].join('\n'),
  [PROVIDER_RUNTIME]: [
    'export function composeTaskExecutionProviderRuntime(dependencies) {',
    '  const routeLaunchDependencies = { ...dependencies.routeLaunch }',
    '  const routeLaunch = createTaskRouteLaunchOperations(routeLaunchDependencies)',
    '  const launches = createTaskExecutionLaunchParticipant(routeLaunchDependencies)',
    '}',
  ].join('\n'),
  [ROUTE_LAUNCH]: [
    'export function createTaskRouteLaunchOperations(dependencies) {',
    '  return { launchAgent: createAgentRouteLaunch(dependencies) }',
    '}',
  ].join('\n'),
  [LAUNCH_PARTICIPANT]: [
    'export function createTaskExecutionLaunchParticipant(dependencies) {',
    '  return { launchAgent: createAgentRouteLaunch(dependencies) }',
    '}',
  ].join('\n'),
  [ARMS]: [
    'export interface AgentRouteLaunchDependencies {',
    '  readonly agent: Readonly<{ resources: Resources; agentLaunches: AgentLaunchReservation }>',
    '}',
    'export function createAgentRouteLaunch(dependencies: AgentRouteLaunchDependencies) {',
    '  return async function launchAgent(input) {',
    '    const agent = await dependencies.agent.resources.loadVisibleAgent(input.actor, input.command.agentId)',
    '    dependencies.agent.agentLaunches.acquire(agent.id)',
    '    try {',
    '      return await launchRoot(input)',
    '    } finally {',
    '      dependencies.agent.agentLaunches.release(agent.id)',
    '    }',
    '  }',
    '}',
  ].join('\n'),
  [PACKAGE_RUNTIME]: [
    'export function composeResourcePackageRuntime(input) {',
    '  return createResourcePackageAtomicApplyOperations({ db: input.db, box: input.box })',
    '}',
  ].join('\n'),
  [COMMAND_BOOTSTRAPS]: [
    'export async function packageCommand() {',
    '  return composeResourcePackageRuntime({ db })',
    '}',
  ].join('\n'),
}
type Edit = readonly [from: string, to: string]
/** The forged corpus with one or more text edits per file (each `from` must be present). */
const forged = (edits: Readonly<Record<string, Edit | readonly Edit[]>> = {}): SourceUnit[] =>
  Object.entries(FORGED).map(([path, text]) => {
    const edit = edits[path]
    if (edit === undefined) return sourceUnit(path, text)
    const list = (typeof edit[0] === 'string' ? [edit] : edit) as readonly Edit[]
    let edited = text
    for (const [from, to] of list) {
      if (!edited.includes(from)) throw new Error(`forged ${path} has no ${from}`)
      edited = edited.replace(from, to)
    }
    return sourceUnit(path, edited)
  })
const withFile = (path: string, text: string): SourceUnit[] => [...forged(), sourceUnit(path, text)]

describe('RFC-706 ⑤ negative controls', () => {
  test('the forged corpus with the anchored wiring has no finding', () => {
    expect(resourceOperationFindings(forged())).toEqual([])
  })

  test('module state comes back: a module-level map, a holder built through the factory, a let, a frozen factory result', () => {
    expect(
      resourceOperationFindings(
        forged({
          [RESERVATION]: [
            'export function createAgentLaunchReservation(): AgentLaunchReservation {\n  const launchingAgentIds = new Map<string, number>()',
            'const launchingAgentIds = new Map<string, number>()\nexport function createAgentLaunchReservation(): AgentLaunchReservation {',
          ],
        }),
      ),
    ).toContain('reservation: module-level collection:launchingAgentIds')
    const holder = resourceOperationFindings(
      forged({
        [RESERVATION]: [
          'export function createAgentLaunchReservation(): AgentLaunchReservation {',
          'export const shared = createAgentLaunchReservation()\nexport function createAgentLaunchReservation(): AgentLaunchReservation {',
        ],
      }),
    )
    expect(holder).toEqual(
      expect.arrayContaining([
        'createAgentLaunchReservation() called 2 times (want 1)',
        'reservation exports:AgentLaunchReservation,createAgentLaunchReservation,shared',
        'reservation: module-level construction:shared',
      ]),
    )
    expect(
      resourceOperationFindings(
        forged({
          [COORDINATORS]: [
            'export function createResourceOperationCoordinator(): ResourceOperationCoordinator {\n  return new ResourceOperationCoordinator()',
            'let shared: ResourceOperationCoordinator | undefined\nexport function createResourceOperationCoordinator(): ResourceOperationCoordinator {\n  return (shared ??= new ResourceOperationCoordinator())',
          ],
        }),
      ),
    ).toEqual(expect.arrayContaining(['coordinators: module-level let:shared']))
    // The pre-RFC-706 shape of the coordinator file.
    expect(
      resourceOperationFindings(
        forged({
          [COORDINATORS]: [
            'export function createResourceOperationCoordinator(): ResourceOperationCoordinator {\n  return new ResourceOperationCoordinator()\n}',
            'export const mcpOperationCoordinator = new ResourceOperationCoordinator()\nexport function createResourceOperationCoordinator(): ResourceOperationCoordinator {\n  return new ResourceOperationCoordinator()\n}',
          ],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'coordinators exports:createResourceOperationCoordinator,mcpOperationCoordinator',
        'coordinators: module-level instance:mcpOperationCoordinator',
        'module-level mcpOperationCoordinator:modules/resource-catalog/composition/resourceOperationCoordinators.ts',
        'new ResourceOperationCoordinator() 2 times',
        'new ResourceOperationCoordinator() in: modules/resource-catalog/composition/resourceOperationCoordinators.ts#<module>',
      ]),
    )
    expect(
      resourceOperationFindings(
        forged({
          [RESERVATION]: [
            '  return { acquire: (id) => { launchingAgentIds.set(id, 1) } }',
            '  return Object.freeze({ acquire: (id) => { launchingAgentIds.set(id, 1) } })',
          ],
        }),
      ),
    ).toEqual(['reservation: the factory does not return a plain object literal'])
  })

  test('the apply lock back at module scope, or built per apply call', () => {
    expect(
      resourceOperationFindings(
        forged({
          [APPLY]: [
            'export function createResourcePackageAtomicApplyOperations(dependencies) {\n  const applyLock = createAtomicApplyLock()',
            'const applyLock = createAtomicApplyLock()\nexport function createResourcePackageAtomicApplyOperations(dependencies) {',
          ],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'createAtomicApplyLock() in: modules/resource-catalog/infrastructure/resourcePackageAtomicApply.ts#<module>',
        'package apply: module-level construction:applyLock',
        'the engine builds its apply lock inside its function body: 0 (want 1)',
      ]),
    )
    expect(
      resourceOperationFindings(
        forged({
          [APPLY]: [
            '      applyLock.run(`${input.actor.user.id}:${input.previewToken}`, () => applyUnlocked(input)),',
            '      createAtomicApplyLock().run(`${input.actor.user.id}:${input.previewToken}`, () => applyUnlocked(input)),',
          ],
        }),
      ),
    ).toEqual(['the engine queues applies by user and preview token: 0 (want 1)'])
  })

  test('a construction hoisted to a bootstrap file’s module scope (the census skips bootstrap files)', () => {
    expect(
      resourceOperationFindings(
        forged({
          [CATALOG_BUNDLE]: [
            ['\n  const agentLaunches = createAgentLaunchReservation()', ''],
            [
              'export function composeDaemonResourceCatalogModules(',
              'const agentLaunches = createAgentLaunchReservation()\nexport function composeDaemonResourceCatalogModules(',
            ],
          ],
        }),
      ),
    ).toEqual([
      'resource-catalog bundle builds the agent-launch reservation inside the bundle function: 0 (want 1)',
    ])
    expect(
      resourceOperationFindings(
        forged({
          [ROOT]: [
            'export async function composeDaemonApplication(input) {\n  const mcpOperationCoordinator = createResourceOperationCoordinator()',
            'const mcpOperationCoordinator = createResourceOperationCoordinator()\nexport async function composeDaemonApplication(input) {',
          ],
        }),
      ),
    ).toEqual([
      'module-level mcpOperationCoordinator:bootstrap/daemonApplication.ts',
      'root builds the MCP coordinator inside composeDaemonApplication: 0 (want 1)',
    ])
  })

  test('a consumer handed a fresh instance: the delete check, a launch arm, the diagnostics, the probes, the catalog', () => {
    // The agent delete check reads another reservation than the launch arms hold.
    expect(
      resourceOperationFindings(
        forged({
          [CLASSIC]: [
            'agentLaunches: input.agentLaunches',
            'agentLaunches: createAgentLaunchReservation()',
          ],
        }),
      ),
    ).toEqual([
      'classic catalogs → agent persistence semantics: 0 (want 1)',
      'createAgentLaunchReservation() called 2 times (want 1)',
      'createAgentLaunchReservation() called in: bootstrap/daemonModules/resourceCatalog.ts, modules/resource-catalog/composition/classicCatalogs.ts',
      'modules/resource-catalog/composition/classicCatalogs.ts: agentLaunches bound to createAgentLaunchReservation()',
    ])
    // The launch participant gets its own dependency object with a fresh reservation.
    expect(
      resourceOperationFindings(
        forged({
          [PROVIDER_RUNTIME]: [
            'createTaskExecutionLaunchParticipant(routeLaunchDependencies)',
            'createTaskExecutionLaunchParticipant({ ...routeLaunchDependencies, agent: { ...routeLaunchDependencies.agent, agentLaunches: createAgentLaunchReservation() } })',
          ],
        }),
      ),
    ).toEqual([
      'createAgentLaunchReservation() called 2 times (want 1)',
      'createAgentLaunchReservation() called in: bootstrap/daemonModules/resourceCatalog.ts, modules/task-execution/composition/providerRuntime.ts',
      'route launch arm and launch participant share one dependency object: 1 (want 2)',
    ])
    // The task bundle builds its own for the launch arms.
    expect(
      resourceOperationFindings(
        forged({
          [TASK_BUNDLE]: [
            'agentLaunches: input.resources.agentLaunches',
            'agentLaunches: createAgentLaunchReservation()',
          ],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'bootstrap/daemonModules/taskExecution.ts: agentLaunches bound to createAgentLaunchReservation()',
        'task bundle → the agent launch resources: 0 (want 1)',
      ]),
    )
    // The diagnostics, the probe use cases or the MCP catalog on another coordinator.
    for (const [file, from] of [
      [OBSERVATION, 'coordinator: mcpOperationCoordinator'],
      [HTTP, 'coordinator: mcpOperationCoordinator'],
      [CATALOG_BUNDLE, '    coordinator: mcpOperationCoordinator,'],
    ] as const) {
      const findings = resourceOperationFindings(
        forged({ [file]: [from, from.replace(MCP, `${COORDINATOR_FACTORY}()`)] }),
      )
      expect(findings).toEqual(
        expect.arrayContaining([
          `${COORDINATOR_FACTORY}() called 3 times (want 2)`,
          expect.stringContaining(`coordinator bound to ${COORDINATOR_FACTORY}()`),
        ]),
      )
    }
    // The write clock on the plugin coordinator.
    expect(
      resourceOperationFindings(
        forged({
          [CATALOG_BUNDLE]: [
            'return mcpOperationCoordinator.nextCausalTimestamp(',
            'return pluginOperationCoordinator.nextCausalTimestamp(',
          ],
        }),
      ),
    ).toEqual(['the MCP write clock reads the same coordinator: 0 (want 1)'])
    // The plugin catalog on the MCP coordinator.
    expect(
      resourceOperationFindings(
        forged({
          [CATALOG_BUNDLE]: [
            'coordinator: pluginOperationCoordinator',
            'coordinator: mcpOperationCoordinator',
          ],
        }),
      ),
    ).toEqual(['resource-catalog bundle → plugin catalog: 0 (want 1)'])
  })

  test('an optional field with a default, a memoizing wrapper in the composition, a value on the public surface', () => {
    expect(
      resourceOperationFindings(
        forged({
          [OBSERVATION]: [
            'readonly mcpOperationCoordinator: Coordinator',
            'readonly mcpOperationCoordinator?: Coordinator',
          ],
        }),
      ),
    ).toEqual([
      'bootstrap/daemonModules/observation.ts: DaemonObservationInput.mcpOperationCoordinator optional',
    ])
    expect(
      resourceOperationFindings(
        forged({
          [CATALOG_BUNDLE]: [
            'const mcpOperationCoordinator = input.mcpOperationCoordinator',
            'const mcpOperationCoordinator = input.mcpOperationCoordinator ?? createResourceOperationCoordinator()',
          ],
        }),
      ),
    ).toEqual([
      'createResourceOperationCoordinator() called 3 times (want 2)',
      'resource-catalog bundle takes its input: 0 (want 1)',
    ])
    const plain =
      "export { createAgentLaunchReservation } from './application/agents/agentLaunchReservation'"
    const closure = [
      "import { createAgentLaunchReservation as build } from './application/agents/agentLaunchReservation'",
      'export const createAgentLaunchReservation = (() => {',
      '  let shared',
      '  return () => (shared ??= build())',
      '})()',
    ].join('\n')
    const holder = [
      "import { createAgentLaunchReservation as build } from './application/agents/agentLaunchReservation'",
      'const shared = {}',
      'export function createAgentLaunchReservation() {',
      '  return (shared.current ??= build())',
      '}',
    ].join('\n')
    for (const wrapper of [closure, holder])
      expect(resourceOperationFindings(forged({ [COMPOSITION]: [plain, wrapper] }))).toEqual([
        'composition: createAgentLaunchReservation is not a plain re-export',
      ])
    expect(
      resourceOperationFindings(
        forged({
          [PARTICIPANTS]: [
            'export type { AgentLaunchReservation }',
            'export { createAgentLaunchReservation, type AgentLaunchReservation }',
          ],
        }),
      ),
    ).toEqual(['participants: offers more than the reservation’s type'])
  })

  test('the old module functions or a second launch path', () => {
    expect(
      resourceOperationFindings(
        withFile(
          TE + 'application/launch/forgedLaunch.ts',
          [
            "import { acquireAgentLaunch } from '@/modules/resource-catalog/public/participants'",
            'export const forged = (deps) => createAgentRouteLaunch(deps)',
          ].join('\n'),
        ),
      ),
    ).toEqual([
      'createAgentRouteLaunch() called in: modules/task-execution/application/launch/forgedLaunch.ts, modules/task-execution/application/launch/taskExecutionLaunchParticipant.ts, modules/task-execution/application/launch/taskRouteLaunchOperations.ts',
      'removed name:acquireAgentLaunch@modules/task-execution/application/launch/forgedLaunch.ts',
    ])
    // Another refusal (or read) placed ahead of the launching check in the delete transaction hook.
    expect(
      resourceOperationFindings(
        forged({
          [SEMANTICS]: [
            '  return { async assertDeleteInTransaction(transaction, authority, current) {\n',
            "  return { async assertDeleteInTransaction(transaction, authority, current) {\n    if ((await lookup(transaction).find(current.id)).length > 0) throw new ConflictError('agent-in-use', 'in use')\n",
          ],
        }),
      ),
    ).toEqual(['the delete transaction hook runs the reference check first: 0 (want 1)'])
    // A launch that skips the reservation, or releases outside its finally.
    expect(
      resourceOperationFindings(
        forged({
          [ARMS]: [
            '    } finally {\n      dependencies.agent.agentLaunches.release(agent.id)\n    }',
            '    } finally {\n      void 0\n    }\n    dependencies.agent.agentLaunches.release(agent.id)',
          ],
        }),
      ),
    ).toEqual([
      'the agent arm acquires right before its try and releases in its finally: 0 (want 1)',
    ])
  })

  test(
    'the same mutations on the real sources are reported (the anchors match today’s text)',
    () => {
      const all = backendUnits(REPO)
      const findings = (path: string, from: string, to: string) => {
        const unit = all.find((candidate) => candidate.path === path)!
        if (!unit.text.includes(from)) throw new Error(`${path} has no ${from}`)
        return resourceOperationFindings(
          all.map((candidate) =>
            candidate.path === path
              ? sourceUnit(path, candidate.text.replace(from, to))
              : candidate,
          ),
        )
      }
      expect(
        findings(CATALOG_BUNDLE, `  const ${LAUNCHES} = ${RESERVATION_FACTORY}()\n`, ''),
      ).toContain(
        'resource-catalog bundle builds the agent-launch reservation inside the bundle function: 0 (want 1)',
      )
      expect(
        findings(
          ROOT,
          `  const ${MCP} = ${COORDINATOR_FACTORY}()\n`,
          `  const ${MCP} = ${COORDINATOR_FACTORY}()\n  const ignored = ${COORDINATOR_FACTORY}()\n`,
        ),
      ).toContain(`${COORDINATOR_FACTORY}() called 3 times (want 2)`)
      expect(
        findings(HTTP, `coordinator: ${MCP},`, `coordinator: ${COORDINATOR_FACTORY}(),`),
      ).toContain('HTTP → MCP probe use cases: 0 (want 1)')
      expect(
        findings(OBSERVATION, `coordinator: ${MCP},`, `coordinator: ${COORDINATOR_FACTORY}(),`),
      ).toContain('observation bundle → runtime-test diagnostics: 0 (want 1)')
      expect(
        findings(
          CATALOG_BUNDLE,
          `return ${MCP}.nextCausalTimestamp(`,
          `return ${PLUGIN}.nextCausalTimestamp(`,
        ),
      ).toContain('the MCP write clock reads the same coordinator: 0 (want 1)')
      expect(
        findings(
          CLASSIC,
          `${LAUNCHES}: input.${LAUNCHES},`,
          `${LAUNCHES}: ${RESERVATION_FACTORY}(),`,
        ),
      ).toContain('classic catalogs → agent persistence semantics: 0 (want 1)')
      expect(
        findings(
          TASK_BUNDLE,
          `${LAUNCHES}: input.resources.${LAUNCHES},`,
          `${LAUNCHES}: ${RESERVATION_FACTORY}(),`,
        ),
      ).toContain('task bundle → the agent launch resources: 0 (want 1)')
      expect(
        findings(
          SEMANTICS,
          '    async assertDeleteInTransaction(transaction, authority, current) {\n',
          '    async assertDeleteInTransaction(transaction, authority, current) {\n' +
            '      await createWorkflowAgentReferenceLookup(transaction).find(current.id)\n',
        ),
      ).toContain('the delete transaction hook runs the reference check first: 0 (want 1)')
      expect(
        findings(APPLY, `  const applyLock = createAtomicApplyLock()\n`, '').concat(
          findings(
            APPLY,
            'export function createResourcePackageAtomicApplyOperations(',
            'const applyLock = createAtomicApplyLock()\nexport function createResourcePackageAtomicApplyOperations(',
          ),
        ),
      ).toEqual(
        expect.arrayContaining([
          'the engine builds its apply lock inside its function body: 0 (want 1)',
          'package apply: module-level construction:applyLock',
        ]),
      )
      expect(
        findings(
          COMPOSITION,
          `export { ${RESERVATION_FACTORY} } from './application/agents/agentLaunchReservation'\n`,
          `import { ${RESERVATION_FACTORY} as build } from './application/agents/agentLaunchReservation'\n` +
            `export const ${RESERVATION_FACTORY} = (() => {\n  let shared: ReturnType<typeof build> | undefined\n` +
            '  return () => (shared ??= build())\n})()\n',
        ),
      ).toContain(`composition: ${RESERVATION_FACTORY} is not a plain re-export`)
      expect(
        findings(RESERVATION, `  return {\n    acquire(`, `  return Object.freeze({\n    acquire(`),
      ).toContain('reservation: the factory does not return a plain object literal')
    },
    CORPUS_TIMEOUT,
  )
})
