// RFC-710 — the materialization leases are the deployment profile's host state (RFC-294 S20, sixth family:
// platform/workspace).
//
// Why this guard exists: `platform/workspace/materializingSpaces.ts` exported one module-level `Map` (task id → lease),
// so every application of one process shared one table. A lease keeps the workspace maintenance off an application
// home's directories and unadmitted preparations while they are being materialized; the source and candidate
// applications of a provider switch share that home, so the table is host state: each deployment profile builds it once
// (standalone in `standaloneSelections`, hosted in `composeCrewStationProfile`) and states it as the second member of
// RFC-709's group, `hostState.materializingSpaces`; the profile's own maintenance predicate reads that const, and the
// table reaches the session's maintenance snapshot and, through the application and the task-execution bundle, every
// writer (the route workspace's scratch and pre-materialized preparations, the source-control preparation binding, its
// scratch and preparation effects and the materializer they call). The maintenance worker realms take a table of their
// own that nothing writes (the worker answers from the job's admission snapshot); the task image never takes a lease.
// Locks:
// ① the lease file holds no module state (the singleton census's judgement, plus no top-level statement but the factory
//    and two types), the factory returns a fresh plain `Map`, and the removed export appears nowhere in production;
// ② five constructions, each inside a function: the two profiles' assembly functions (`const materializingSpaces`) and
//    one per worker realm (the standalone worker effects, the worker graph's preparation input, the hosted worker
//    effects' workspace binding) — the census skips bootstrap files, so a module-scope construction there would pass it;
//    only those files import the factory;
// ③ the same instance from each profile to every reader and writer: the anchored hand-offs below; every layer's field is
//    required, no reader falls back (`?.` / `??` / a default) and no session restates the member;
// ④ the leases are taken and released exactly where HEAD took and released them (per file, per enclosing function and
//    `finally` / `catch`), the one predicate per profile reads `has`, the one snapshot reads `keys`, nothing else
//    touches the table; the task image's cleanup consumes the cleanup ledger only;
// ⑤ negative controls mutate the real sources;
// ⑥ the table travels under its own name only — no alias (④ would not see its uses), no `materializingSpaces` hand-off
//    and no call argument beyond the anchored ones (the implementation gate's aliased early release passed ①–⑤).
// The guard reads sources only — it imports no production module, so it runs in the read-only pool; composed
// applications on one database (both engines), the takeover and the table's own semantics are in
// `rfc710-materializing-spaces-two-applications.test.ts`.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, scanOncePerUnit, sourceUnit, type SourceUnit } from './architecture/census'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const LEASES = SRC + 'platform/workspace/materializingSpaces.ts'
const PROFILE = SRC + 'bootstrap/deploymentProfile.ts'
const STANDALONE = SRC + 'bootstrap/standalone.ts'
const HOSTED = SRC + 'bootstrap/crewstation.ts'
const STANDALONE_WORKER = SRC + 'bootstrap/standaloneMaintenanceWorker.ts'
const WORKER_GRAPH = SRC + 'bootstrap/maintenanceWorkerGraph.ts'
const HOSTED_WORKER = SRC + 'bootstrap/crewstationMaintenance.ts'
const START = SRC + 'bootstrap/daemonStart.ts'
const SESSION = SRC + 'bootstrap/daemonSession.ts'
const APPLICATION = SRC + 'bootstrap/daemonApplication.ts'
const BUNDLE = SRC + 'bootstrap/daemonModules/taskExecution.ts'
const SC = SRC + 'modules/source-control/infrastructure/'
const HOSTED_WORKSPACE = SC + 'crewstation/crewstationWorkspace.ts'
const TASK_IMAGE = SC + 'crewstation/taskImageWorkspace.ts'
const PREPARATION_INPUT = SC + 'local/repositoryPreparation.ts'
const SCRATCH_EFFECTS = SC + 'local/fileScratchWorkspaceEffects.ts'
const PREPARATION_EFFECTS = SC + 'local/fileRepositoryPreparationEffects.ts'
const BRIDGE = SC + 'repositoryPreparationBridge.ts'
const MATERIALIZER = SC + 'workspaceMaterializer.ts'
const TE = SRC + 'modules/task-execution/infrastructure/'
const ROUTE_WORKSPACE = TE + 'taskRouteWorkspaceParticipant.ts'
const SCRATCH = TE + 'scratchWorkspacePreparation.ts'
const PRE_MATERIALIZED = TE + 'preMaterializedRepositoryWorkspace.ts'
const FACTORY = 'createMaterializingSpaces'
const BINDING = 'materializingSpaces'
const GROUP = 'hostState'
const TYPE = 'MaterializingSpaces'
const LEASES_SPECIFIER = /(?:^|\/)platform\/workspace\/materializingSpaces$/
const CORPUS_TIMEOUT = 60_000

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}
const flat = (text: string) => text.replace(/\s+/g, '')
const short = (path: string) => path.slice(SRC.length)
const calleeText = (call: ts.CallExpression, source: ts.SourceFile) =>
  flat(call.expression.getText(source))
const enclosingCall = (node: ts.Node): ts.CallExpression | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isCallExpression(at)) return at
  return null
}
/**
 * The nearest named function-like node: a function declaration or expression, a method, or an arrow / function expression
 * bound to a `const` or to a property (`workspaceMaintenance: () => …`). Anonymous callbacks in between are skipped.
 */
const enclosingName = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isFunctionExpression(at)) && at.name !== undefined)
      return at.name.text
    if (ts.isMethodDeclaration(at) && ts.isIdentifier(at.name)) return at.name.text
    if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
      const holder = at.parent
      if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) return holder.name.text
      if (ts.isPropertyAssignment(holder) && ts.isIdentifier(holder.name)) return holder.name.text
    }
  }
  return null
}
/** Whether a node sits in any function-like body (not at module scope). */
const insideFunction = (node: ts.Node): boolean => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isFunctionLike(at)) return true
  return false
}
/** `finally` / `catch` when the node sits in that clause of its nearest `try` within the same function. */
const clauseOf = (node: ts.Node): '' | ':finally' | ':catch' => {
  let child: ts.Node = node
  for (let at: ts.Node | undefined = node.parent; at !== undefined; child = at, at = at.parent) {
    if (ts.isFunctionLike(at)) return ''
    if (ts.isTryStatement(at)) {
      if (at.finallyBlock === child) return ':finally'
      if (at.catchClause === child) return ':catch'
      return ''
    }
  }
  return ''
}
/** The names of the property assignments a node sits in, innermost first. */
const propertyPath = (node: ts.Node, source: ts.SourceFile): string => {
  const names: string[] = []
  for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent)
    if (ts.isPropertyAssignment(at) || ts.isShorthandPropertyAssignment(at))
      names.push(at.name.getText(source))
  return names.join('.')
}
/** The named function a `return` of the node belongs to. */
const returnedBy = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isReturnStatement(at)) return enclosingName(at)
  return null
}
/** A property of an interface declared in the file: whether it is required and its type. */
const interfaceProperty = (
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
/** A member of the inline type of a function's first parameter (an intersection's literal parts are searched too). */
const parameterMember = (
  source: ts.SourceFile,
  fn: string,
  member: string,
  index = 0,
): { readonly required: boolean; readonly type: string } | null => {
  let found: { readonly required: boolean; readonly type: string } | null = null
  walk(source, (node) => {
    if (found !== null || !ts.isFunctionDeclaration(node) || node.name?.text !== fn) return
    const type = node.parameters[index]?.type
    const literals =
      type === undefined
        ? []
        : ts.isTypeLiteralNode(type)
          ? [type]
          : ts.isIntersectionTypeNode(type)
            ? type.types.filter(ts.isTypeLiteralNode)
            : []
    for (const literal of literals)
      for (const candidate of literal.members)
        if (ts.isPropertySignature(candidate) && candidate.name.getText(source) === member)
          found = {
            required: candidate.questionToken === undefined,
            type: candidate.type === undefined ? '' : flat(candidate.type.getText(source)),
          }
  })
  return found
}
/** The `index`-th parameter of a function declared in the file (name, optionality, default, type), whitespace aside. */
const parameterText = (source: ts.SourceFile, fn: string, index: number): string | null => {
  for (const statement of source.statements)
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === fn) {
      const parameter = statement.parameters[index]
      return parameter === undefined ? null : flat(parameter.getText(source))
    }
  return null
}

interface Anchor {
  readonly id: string
  readonly file: string
  readonly count: number
  readonly match: (node: ts.Node, source: ts.SourceFile) => boolean
}
/** `const materializingSpaces = createMaterializingSpaces()` in the named function's body. */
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
    enclosingName(node) === fn
/** `name: value` whose innermost enclosing call is `inside` (and, when given, inside the named function). */
const prop =
  (name: string, value: string, inside: string | null, fn?: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean => {
    if (!ts.isPropertyAssignment(node) || node.name.getText(source) !== name) return false
    const call = enclosingCall(node)
    return (
      flat(node.initializer.getText(source)) === flat(value) &&
      (inside === null || (call !== null && calleeText(call, source) === inside)) &&
      (fn === undefined || enclosingName(node) === fn)
    )
  }
/** A call of `callee` in the named function with exactly these arguments (whitespace aside). */
const callWith =
  (callee: string, fn: string, args: readonly string[]) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    calleeText(node, source) === callee &&
    enclosingName(node) === fn &&
    node.arguments.map((argument) => flat(argument.getText(source))).join('|') === args.join('|')
/** `hostState: { …, materializingSpaces, … }`: the group states the const the profile built, by shorthand. */
const statesTheConst = (node: ts.Node, source: ts.SourceFile): boolean =>
  ts.isPropertyAssignment(node) &&
  node.name.getText(source) === GROUP &&
  ts.isObjectLiteralExpression(node.initializer) &&
  node.initializer.properties.some(
    (member) => ts.isShorthandPropertyAssignment(member) && member.name.text === BINDING,
  )
/** `{ …, materializingSpaces, … }` by shorthand in an object literal initializing the named `const` / property. */
const shorthandIn =
  (holder: string, fn: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean => {
    if (!ts.isShorthandPropertyAssignment(node) || node.name.text !== BINDING) return false
    const literal = node.parent
    if (!ts.isObjectLiteralExpression(literal)) return false
    const owner = literal.parent
    const name =
      ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner)
        ? owner.name.getText(source)
        : null
    return name === holder && enclosingName(node) === fn
  }

/** Every hand-off of the host's lease table, from each profile to every reader and writer (RFC-710 design §0). */
export const ANCHORS: readonly Anchor[] = [
  // The profiles: one const each, the maintenance predicate and the host state on it.
  {
    id: 'standalone builds it inside standaloneSelections',
    file: STANDALONE,
    count: 1,
    match: construction('standaloneSelections'),
  },
  {
    id: 'standalone: the maintenance filesystem predicate reads that instance',
    file: STANDALONE,
    count: 1,
    match: prop(
      'isMaterializingTask',
      `(taskId) => ${BINDING}.has(taskId)`,
      'createNodeWorkspaceMaintenanceFilesystem',
      'standaloneSelections',
    ),
  },
  {
    id: 'standalone: the host state states that instance',
    file: STANDALONE,
    count: 1,
    match: (node, source) =>
      statesTheConst(node, source) &&
      propertyPath(node, source) === GROUP &&
      returnedBy(node) === 'standaloneSelections',
  },
  {
    id: 'hosted builds it inside composeCrewStationProfile',
    file: HOSTED,
    count: 1,
    match: construction('composeCrewStationProfile'),
  },
  {
    id: 'hosted: the workspace binding gets that instance',
    file: HOSTED,
    count: 1,
    match: callWith('workspace.bind', 'composeCrewStationProfile', [BINDING]),
  },
  {
    id: 'hosted: the host state states that instance',
    file: HOSTED,
    count: 1,
    match: (node, source) =>
      statesTheConst(node, source) &&
      propertyPath(node, source) === `${GROUP}.selections` &&
      returnedBy(node) === 'composeCrewStationProfile',
  },
  {
    id: 'hosted workspace: the binding takes the table and its maintenance predicate reads it',
    file: HOSTED_WORKSPACE,
    count: 1,
    match: prop(
      'isMaterializingTask',
      `(taskId) => ${BINDING}.has(taskId)`,
      'createHostedWorkspaceMaintenance',
      'bind',
    ),
  },
  // The worker realms: one table each that nothing writes.
  {
    id: 'the standalone worker effects: a table of their own',
    file: STANDALONE_WORKER,
    count: 1,
    match: prop(BINDING, `${FACTORY}()`, null, 'workspaceMaintenance'),
  },
  {
    id: 'the worker graph’s preparation binding: a table of its own',
    file: WORKER_GRAPH,
    count: 1,
    match: (node, source) =>
      prop(BINDING, `${FACTORY}()`, 'createWorkerWorkspaceMaintenanceCommand')(node, source) &&
      propertyPath(node, source) === BINDING,
  },
  {
    id: 'the hosted worker effects: the workspace binding gets a table of its own',
    file: HOSTED_WORKER,
    count: 1,
    match: (node, source) =>
      ts.isCallExpression(node) &&
      calleeText(node, source) === 'workspace.bind' &&
      node.arguments.length === 1 &&
      flat(node.arguments[0]!.getText(source)) === `${FACTORY}()` &&
      enclosingName(node) === 'createCrewStationMaintenanceEffects',
  },
  // The sessions and the application.
  {
    id: 'start: both sessions spread the one session input and none restates the table',
    file: START,
    count: 2,
    match: (node, source) =>
      ts.isCallExpression(node) &&
      calleeText(node, source) === 'composeDaemonSession' &&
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
    id: 'session: the maintenance snapshot reads the host state',
    file: SESSION,
    count: 1,
    match: callWith('snapshotMaintenanceTaskIds', 'activeTaskIds', [
      'runtime.taskExecutionModules.activeTaskIds',
      `input.${GROUP}.${BINDING}`,
    ]),
  },
  {
    id: 'application → the task-execution bundle',
    file: APPLICATION,
    count: 1,
    match: prop(
      BINDING,
      `input.${GROUP}.${BINDING}`,
      'composeDaemonTaskExecutionModules',
      'composeDaemonApplication',
    ),
  },
  // The task-execution bundle: one destructured binding into the preparation input and the route workspace.
  {
    id: 'bundle: the preparation input carries it',
    file: BUNDLE,
    count: 1,
    match: shorthandIn('preparationInput', 'composeDaemonTaskExecutionModules'),
  },
  {
    id: 'bundle: the route workspace carries it',
    file: BUNDLE,
    count: 1,
    match: shorthandIn('routeWorkspace', 'composeDaemonTaskExecutionModules'),
  },
  // Source control: the effects and the binding hand the preparation input's table to the materializer.
  {
    id: 'local preparation effects get the input’s table',
    file: PREPARATION_INPUT,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'createFileRepositoryPreparationEffects', 'create'),
  },
  {
    id: 'file preparation effects: the materializer dependencies carry it',
    file: PREPARATION_EFFECTS,
    count: 1,
    match: (node, source) =>
      prop(
        BINDING,
        `input.${BINDING}`,
        null,
        'createFileRepositoryPreparationEffects',
      )(node, source) && propertyPath(node, source) === BINDING,
  },
  {
    id: 'file scratch effects: the scratch materialization carries it',
    file: SCRATCH_EFFECTS,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'materializeSpaceWithProvider', 'prepare'),
  },
  {
    id: 'binding: the legacy materialization carries it',
    file: BRIDGE,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'materializeSpaceWithProvider', 'prepare'),
  },
  {
    id: 'binding: the legacy commit releases from it',
    file: BRIDGE,
    count: 1,
    match: callWith('commitMaterializedSpace', 'commit', ['space', `input.${BINDING}`]),
  },
  {
    id: 'binding: the legacy cleanup releases from it',
    file: BRIDGE,
    count: 1,
    match: callWith('cleanupMaterializedSpace', 'cleanup', [
      'space',
      `input.${BINDING}`,
      'hook??input.workspaceCleanupHook',
    ]),
  },
  {
    id: 'materializer: the scratch branch takes the dependencies’ table',
    file: MATERIALIZER,
    count: 1,
    match: (node, source) =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === BINDING &&
      node.initializer !== undefined &&
      flat(node.initializer.getText(source)) === `deps.${BINDING}` &&
      enclosingName(node) === 'materializeSpaceWithProvider',
  },
  // Task execution: the route workspace hands its dependency to both preparations, which take it first.
  {
    id: 'route workspace: the scratch preparation gets the dependency',
    file: ROUTE_WORKSPACE,
    count: 1,
    match: prop(BINDING, `dependencies.${BINDING}`, 'prepareScratchWorkspace', 'prepare'),
  },
  {
    id: 'route workspace: the pre-materialized preparation gets the dependency',
    file: ROUTE_WORKSPACE,
    count: 1,
    match: prop(BINDING, `dependencies.${BINDING}`, 'preparePreMaterializedRepository', 'prepare'),
  },
  // The task image never takes a lease: its cleanup consumes the cleanup ledger only.
  {
    id: 'task image: the space cleanup consumes the ledger only',
    file: TASK_IMAGE,
    count: 1,
    match: (node, source) =>
      ts.isCallExpression(node) &&
      flat(node.getText(source)) ===
        'cleanupMaterializedSpaceLease(decodeMaterializedSpace(value).cleanup)' &&
      ts.isReturnStatement(node.parent) &&
      ts.isCaseClause(node.parent.parent) &&
      flat(node.parent.parent.expression.getText(source)) === "'cleanup-space'",
  },
]

/** The writers' preparations: the first statement takes the table from the input, the second takes the lease. */
const PREPARATIONS = [
  [SCRATCH, 'prepareScratchWorkspace'],
  [PRE_MATERIALIZED, 'preparePreMaterializedRepository'],
] as const
/**
 * Every use of the table in production, as `file|operation@enclosing[:clause]`: where HEAD took (`set`) and released
 * (`delete`) a lease, the profiles' predicates (`has`) and the session's snapshot (`keys`).
 */
const USES = [
  `${MATERIALIZER}|delete@cleanupMaterializedSpace:finally`,
  `${MATERIALIZER}|delete@commitMaterializedSpace`,
  `${MATERIALIZER}|delete@materializeSpaceWithProvider`,
  `${MATERIALIZER}|set@materializeSpaceWithProvider`,
  `${PRE_MATERIALIZED}|delete@commit`,
  `${PRE_MATERIALIZED}|delete@preparePreMaterializedRepository:catch`,
  `${PRE_MATERIALIZED}|delete@rollback:finally`,
  `${PRE_MATERIALIZED}|set@preparePreMaterializedRepository`,
  `${SCRATCH}|delete@commit`,
  `${SCRATCH}|delete@prepareScratchWorkspace:catch`,
  `${SCRATCH}|delete@rollback:finally`,
  `${SCRATCH}|set@prepareScratchWorkspace`,
  `${HOSTED_WORKSPACE}|has@isMaterializingTask`,
  `${STANDALONE}|has@isMaterializingTask`,
  `${SESSION}|keys@snapshotMaintenanceTaskIds`,
].map(short)
/**
 * How many `materializingSpaces:` / `{ materializingSpaces }` hand-offs production has; each is one of the anchors above
 * (two host states, the two worker realm inputs, the application, the bundle's two, the local preparation effects, the
 * file effects' two, the binding's legacy materialization and the route workspace's two).
 */
const HANDOFFS = 13
/** The calls the table is passed to as an argument (each anchored above). */
const PASSED = [
  `${HOSTED}|workspace.bind`,
  `${SESSION}|snapshotMaintenanceTaskIds`,
  `${BRIDGE}|commitMaterializedSpace`,
  `${BRIDGE}|cleanupMaterializedSpace`,
].map(short)
/** The files that may import the factory: the two profiles and the three worker realms. */
const CONSTRUCTION_FILES = [HOSTED, HOSTED_WORKER, WORKER_GRAPH, STANDALONE, STANDALONE_WORKER]
/** The layers whose `materializingSpaces` field or parameter must be required and typed as the table. */
const REQUIRED: readonly (readonly [string, string, string])[] = [
  [PREPARATION_INPUT, 'RepositoryPreparationInput', TYPE],
  [ROUTE_WORKSPACE, 'TaskRouteWorkspaceDependencies', TYPE],
  [BUNDLE, 'DaemonTaskExecutionInput', `DeploymentHostState['${BINDING}']`],
  [PROFILE, 'DeploymentHostState', TYPE],
]

/** What one production file says about the table: ② constructions and importers, ④ uses, ③ fallbacks, ⑥ aliases. */
const tableSites = scanOncePerUnit((unit) => {
  const source = unit.source
  const findings: string[] = []
  const constructions: string[] = []
  const uses: string[] = []
  const handoffs: string[] = []
  const passed: string[] = []
  walk(source, (node) => {
    if (ts.isCallExpression(node) && calleeText(node, source) === FACTORY) {
      constructions.push(short(unit.path))
      if (!insideFunction(node)) findings.push(`module-scope construction:${short(unit.path)}`)
    }
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      LEASES_SPECIFIER.test(node.moduleSpecifier.text)
    ) {
      const named = node.importClause?.namedBindings
      const values =
        node.importClause?.isTypeOnly === true || named === undefined || !ts.isNamedImports(named)
          ? []
          : named.elements.filter((element) => !element.isTypeOnly).map((e) => e.name.text)
      for (const value of values)
        if (value !== FACTORY || !CONSTRUCTION_FILES.includes(unit.path))
          findings.push(`lease value import:${value}@${short(unit.path)}`)
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.expression.getText(source).split('.').at(-1) === BINDING &&
      ts.isCallExpression(node.parent) &&
      node.parent.expression === node
    )
      uses.push(
        `${short(unit.path)}|${node.name.text}@${enclosingName(node) ?? '-'}${clauseOf(node)}`,
      )
    if (
      ts.isPropertyAccessExpression(node) &&
      node.questionDotToken !== undefined &&
      [GROUP, BINDING].includes(node.name.text)
    )
      findings.push(`optional read:${flat(node.getText(source))}@${short(unit.path)}`)
    if (
      ts.isPropertyAccessExpression(node) &&
      node.questionDotToken !== undefined &&
      node.expression.getText(source).split('.').at(-1) === BINDING
    )
      findings.push(`optional read:${flat(node.getText(source))}@${short(unit.path)}`)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      node.left.getText(source).split('.').at(-1) === BINDING
    )
      findings.push(`fallback:${flat(node.getText(source))}@${short(unit.path)}`)
    if (
      (ts.isPropertySignature(node) || ts.isParameter(node)) &&
      node.name.getText(source) === BINDING &&
      (node.questionToken !== undefined || (ts.isParameter(node) && node.initializer !== undefined))
    )
      findings.push(`optional field:${short(unit.path)}`)
    if (
      ts.isBindingElement(node) &&
      node.name.getText(source) === BINDING &&
      node.initializer !== undefined
    )
      findings.push(`defaulted binding:${short(unit.path)}`)
    // ⑥ the table travels under its own name only (otherwise ④ cannot see a use), through the anchored hand-offs.
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      node.name.getText(source) === BINDING
    )
      handoffs.push(short(unit.path))
    if (ts.isCallExpression(node))
      for (const argument of node.arguments) {
        const text = flat(argument.getText(source))
        if (text === BINDING || text.endsWith(`.${BINDING}`))
          passed.push(`${short(unit.path)}|${calleeText(node, source)}`)
      }
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const text = flat(node.initializer.getText(source))
      if (
        (text === BINDING || text.endsWith(`.${BINDING}`)) &&
        node.name.getText(source) !== BINDING
      )
        findings.push(`alias:${node.name.getText(source)}@${short(unit.path)}`)
    }
    if (
      ts.isBindingElement(node) &&
      node.propertyName !== undefined &&
      node.propertyName.getText(source) === BINDING &&
      node.name.getText(source) !== BINDING
    )
      findings.push(`alias:${node.name.getText(source)}@${short(unit.path)}`)
    if (
      ts.isParameter(node) &&
      node.type !== undefined &&
      flat(node.type.getText(source)) === TYPE &&
      node.name.getText(source) !== BINDING
    )
      findings.push(`alias:${node.name.getText(source)}@${short(unit.path)}`)
  })
  return { findings, constructions, uses, handoffs, passed }
})
/** How often each anchor of the file matches in it. */
const anchorCounts = scanOncePerUnit((unit) => {
  const counts = new Map(
    ANCHORS.filter((anchor) => anchor.file === unit.path).map((anchor) => [anchor, 0]),
  )
  walk(unit.source, (node) => {
    for (const [anchor, count] of counts)
      if (anchor.match(node, unit.source)) counts.set(anchor, count + 1)
  })
  return counts
})

export function materializingSpacesFindings(units: readonly SourceUnit[]): string[] {
  const findings = new Set<string>()
  const unitOf = (path: string) => {
    const unit = units.find((candidate) => candidate.path === path)
    if (unit === undefined) findings.add('missing source: ' + short(path))
    return unit
  }
  // ① the lease file: the factory and two types only, a fresh plain Map, no import, no module state.
  const leases = unitOf(LEASES)
  if (leases !== undefined) {
    const shape: string[] = []
    for (const statement of leases.source.statements) {
      if (ts.isFunctionDeclaration(statement)) shape.push(`function ${statement.name?.text ?? '?'}`)
      else if (ts.isInterfaceDeclaration(statement)) shape.push(`interface ${statement.name.text}`)
      else if (ts.isTypeAliasDeclaration(statement)) shape.push(`type ${statement.name.text}`)
      else if (ts.isVariableStatement(statement))
        shape.push(
          `variable ${statement.declarationList.declarations.map((d) => d.name.getText(leases.source)).join(',')}`,
        )
      else shape.push(ts.SyntaxKind[statement.kind])
      if (
        ts.isFunctionDeclaration(statement) &&
        statement.name?.text === FACTORY &&
        statement.body !== undefined &&
        flat(statement.body.getText(leases.source)) !==
          '{returnnewMap<string,MaterializingSpace>()}'
      )
        findings.add('the factory does not return a fresh Map')
      if (
        ts.isFunctionDeclaration(statement) &&
        statement.name?.text === FACTORY &&
        flat(statement.type?.getText(leases.source) ?? '') !== TYPE
      )
        findings.add('the factory does not return the table type')
    }
    const want = ['interface MaterializingSpace', `type ${TYPE}`, `function ${FACTORY}`]
    if (shape.join(' | ') !== want.join(' | '))
      findings.add(`lease file statements: ${shape.join(' | ')}`)
    if (
      flat(
        leases.source.statements
          .find((s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s))
          ?.type.getText(leases.source) ?? '',
      ) !== 'Map<string,MaterializingSpace>'
    )
      findings.add('the table type is not the Map of leases')
    for (const entry of mutableSingletons([leases]))
      findings.add(`mutable singleton:${entry.symbol}#${entry.kind}`)
  }
  // ② constructions and importers; ④ every use of the table; ③ no fallback anywhere; ⑥ no alias, no other hand-off.
  const constructions: string[] = []
  const uses: string[] = []
  const handoffs: string[] = []
  const passed: string[] = []
  for (const unit of units) {
    if (!unit.path.startsWith(SRC)) continue
    const sites = tableSites(unit)
    for (const finding of sites.findings) findings.add(finding)
    constructions.push(...sites.constructions)
    uses.push(...sites.uses)
    handoffs.push(...sites.handoffs)
    passed.push(...sites.passed)
  }
  const wantConstructions = CONSTRUCTION_FILES.map(short).sort()
  if (constructions.sort().join() !== wantConstructions.join())
    findings.add(`${FACTORY}() called in: ${constructions.join(', ') || '-'}`)
  if (uses.sort().join('\n') !== [...USES].sort().join('\n'))
    findings.add(`table uses: ${uses.join(', ') || '-'}`)
  if (handoffs.length !== HANDOFFS)
    findings.add(`${BINDING} hand-offs: ${handoffs.length} (want ${HANDOFFS})`)
  if (passed.sort().join('\n') !== [...PASSED].sort().join('\n'))
    findings.add(`table passed as an argument: ${passed.join(', ') || '-'}`)
  // ③ the anchored hand-offs.
  for (const anchor of ANCHORS) {
    const target = units.find((candidate) => candidate.path === anchor.file)
    if (target === undefined) {
      findings.add(`${anchor.id}: missing ${short(anchor.file)}`)
      continue
    }
    const count = anchorCounts(target).get(anchor) ?? 0
    if (count !== anchor.count) findings.add(`${anchor.id}: ${count} (want ${anchor.count})`)
  }
  // ③ every layer's field is required and typed.
  for (const [file, iface, type] of REQUIRED) {
    const unit = unitOf(file)
    if (unit === undefined) continue
    const property = interfaceProperty(unit.source, iface, BINDING)
    if (property === null || !property.required || property.type !== flat(type))
      findings.add(`${iface}.${BINDING}: ${JSON.stringify(property)}`)
  }
  for (const [file, fn] of PREPARATIONS) {
    const unit = unitOf(file)
    if (unit === undefined) continue
    const member = parameterMember(unit.source, fn, BINDING)
    if (member === null || !member.required || member.type !== TYPE)
      findings.add(`${fn} input.${BINDING}: ${JSON.stringify(member)}`)
    let body: readonly ts.Statement[] = []
    walk(unit.source, (node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === fn && node.body !== undefined)
        body = node.body.statements
    })
    const first = body
      .slice(0, 2)
      .map((statement) => flat(statement.getText(unit.source)))
      .join('|')
    if (!first.startsWith(`const{${BINDING}}=input|${BINDING}.set(input.taskId,`))
      findings.add(`${fn} does not take the table and the lease first: ${first.slice(0, 120)}`)
  }
  const materializer = unitOf(MATERIALIZER)
  if (materializer !== undefined) {
    const deps = parameterMember(materializer.source, 'materializeSpaceWithProvider', BINDING, 1)
    if (deps === null || !deps.required || deps.type !== TYPE)
      findings.add(`materializeSpaceWithProvider deps.${BINDING}: ${JSON.stringify(deps)}`)
    for (const [fn, want] of [
      ['cleanupMaterializedSpace', `${BINDING}:${TYPE}`],
      ['commitMaterializedSpace', `${BINDING}:${TYPE}`],
    ] as const)
      if (parameterText(materializer.source, fn, 1) !== want)
        findings.add(`${fn} second parameter: ${parameterText(materializer.source, fn, 1) ?? '-'}`)
  }
  const session = unitOf(SESSION)
  if (
    session !== undefined &&
    parameterText(session.source, 'snapshotMaintenanceTaskIds', 1) !== `${BINDING}:${TYPE}`
  )
    findings.add(
      `snapshotMaintenanceTaskIds second parameter: ${parameterText(session.source, 'snapshotMaintenanceTaskIds', 1) ?? '-'}`,
    )
  const hostedWorkspace = unitOf(HOSTED_WORKSPACE)
  if (hostedWorkspace !== undefined) {
    let bind = ''
    walk(hostedWorkspace.source, (node) => {
      if (ts.isMethodDeclaration(node) && node.name.getText(hostedWorkspace.source) === 'bind')
        bind = node.parameters
          .map((parameter) => flat(parameter.getText(hostedWorkspace.source)))
          .join(',')
    })
    if (bind !== `${BINDING}:${TYPE}`) findings.add(`hosted workspace bind(${bind})`)
  }
  const bundle = unitOf(BUNDLE)
  if (bundle !== undefined) {
    let destructured = 0
    walk(bundle.source, (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer !== undefined &&
        flat(node.initializer.getText(bundle.source)) === 'input' &&
        enclosingName(node) === 'composeDaemonTaskExecutionModules' &&
        node.name.elements.some((element) => element.name.getText(bundle.source) === BINDING)
      )
        destructured += 1
    })
    if (destructured !== 1) findings.add(`bundle destructures the table ${destructured} times`)
  }
  const taskImage = unitOf(TASK_IMAGE)
  if (taskImage !== undefined)
    walk(taskImage.source, (node) => {
      if (
        ts.isIdentifier(node) &&
        ['cleanupMaterializedSpace', 'commitMaterializedSpace', BINDING, FACTORY].includes(
          node.text,
        )
      )
        findings.add(`task image names ${node.text}`)
    })
  return [...findings].sort()
}

let corpus: readonly SourceUnit[] | undefined
const real = (): readonly SourceUnit[] => (corpus ??= backendUnits(REPO))
/** The real corpus with the given files' text edited (each edit must apply exactly once). */
const mutated = (
  edits: Readonly<Record<string, readonly (readonly [string, string])[]>>,
): SourceUnit[] =>
  real().map((unit) => {
    const changes = edits[unit.path]
    if (changes === undefined) return unit
    let text = unit.text
    for (const [from, to] of changes) {
      const at = text.indexOf(from)
      if (at < 0 || text.indexOf(from, at + 1) >= 0)
        throw new Error(`${short(unit.path)}: ${JSON.stringify(from)} is not unique`)
      text = text.replace(from, to)
    }
    return sourceUnit(unit.path, text)
  })

describe('RFC-710 ①–④ one lease table per deployment profile, the same instance from the profile to every reader and writer', () => {
  test(
    'real corpus: no module state, five constructions in functions, every hand-off anchored, every lease where HEAD took it',
    () => {
      expect(real().length).toBeGreaterThanOrEqual(3000)
      expect(materializingSpacesFindings(real())).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

describe('RFC-710 ⑤ negative controls (forged sources)', () => {
  test('the judgement bites on forged files: a module map, a module-scope construction, a fallback read', () => {
    // The singleton census's own judgement bites on a module-level table the factory writes and hands out.
    expect(
      materializingSpacesFindings([
        sourceUnit(
          LEASES,
          'const leases = new Map<string, MaterializingSpace>()\n' +
            'export function createMaterializingSpaces(): MaterializingSpaces {\n  leases.clear()\n  return leases\n}\n',
        ),
      ]).filter((finding) => finding.startsWith('mutable singleton:')),
    ).not.toEqual([])
    expect(
      materializingSpacesFindings([
        sourceUnit(
          LEASES,
          'export interface MaterializingSpace { readonly dir: string; readonly startedAt: number }\n' +
            'export type MaterializingSpaces = Map<string, MaterializingSpace>\n' +
            'export const materializingSpaces: MaterializingSpaces = new Map<string, MaterializingSpace>()\n' +
            'export function createMaterializingSpaces(): MaterializingSpaces {\n  return materializingSpaces\n}\n',
        ),
      ]),
    ).toEqual(
      expect.arrayContaining([
        'lease file statements: interface MaterializingSpace | type MaterializingSpaces | variable materializingSpaces | function createMaterializingSpaces',
        'the factory does not return a fresh Map',
      ]),
    )
    expect(
      materializingSpacesFindings([
        sourceUnit(
          STANDALONE,
          "import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'\n" +
            'const materializingSpaces = createMaterializingSpaces()\n' +
            'export function standaloneSelections(input) {\n' +
            '  return { hostState: { callGraphIndex, materializingSpaces: input.hostState?.materializingSpaces ?? materializingSpaces } }\n' +
            '}\n',
        ),
      ]),
    ).toEqual(
      expect.arrayContaining([
        'module-scope construction:bootstrap/standalone.ts',
        'standalone builds it inside standaloneSelections: 0 (want 1)',
        'fallback:input.hostState?.materializingSpaces??materializingSpaces@bootstrap/standalone.ts',
        'optional read:input.hostState?.materializingSpaces@bootstrap/standalone.ts',
      ]),
    )
  })
})

describe('RFC-710 ⑤ negative controls (mutations of the real sources)', () => {
  test(
    'module state comes back: a shared map, a holder built through the factory, the old export',
    () => {
      expect(
        materializingSpacesFindings(
          mutated({
            [LEASES]: [
              [
                'export function createMaterializingSpaces(): MaterializingSpaces {\n  return new Map<string, MaterializingSpace>()\n}',
                'const shared: MaterializingSpaces = new Map<string, MaterializingSpace>()\nexport function createMaterializingSpaces(): MaterializingSpaces {\n  return shared\n}',
              ],
            ],
          }),
        ),
      ).toEqual(
        expect.arrayContaining([
          'lease file statements: interface MaterializingSpace | type MaterializingSpaces | variable shared | function createMaterializingSpaces',
          'the factory does not return a fresh Map',
        ]),
      )
      expect(
        materializingSpacesFindings(
          mutated({
            [LEASES]: [
              [
                'export function createMaterializingSpaces',
                'export const materializingSpaces = new Map<string, MaterializingSpace>()\nexport function createMaterializingSpaces',
              ],
            ],
          }),
        ),
      ).toEqual(
        expect.arrayContaining([
          'lease file statements: interface MaterializingSpace | type MaterializingSpaces | variable materializingSpaces | function createMaterializingSpaces',
        ]),
      )
      // A frozen holder hides from the census; the file's statements still give it away.
      expect(
        materializingSpacesFindings(
          mutated({
            [LEASES]: [
              [
                '  return new Map<string, MaterializingSpace>()',
                '  return Object.freeze(new Map<string, MaterializingSpace>())',
              ],
            ],
          }),
        ),
      ).toEqual(['the factory does not return a fresh Map'])
    },
    CORPUS_TIMEOUT,
  )

  test(
    'a construction moves: hoisted to bootstrap module scope, a fresh table for a writer, the session or the predicate',
    () => {
      // Hoisted to the standalone file's module scope: one table per process again (the census skips bootstrap files).
      expect(
        materializingSpacesFindings(
          mutated({
            [STANDALONE]: [
              ['  const materializingSpaces = createMaterializingSpaces()\n', ''],
              [
                'export function standaloneSelections(',
                'const materializingSpaces = createMaterializingSpaces()\nexport function standaloneSelections(',
              ],
            ],
          }),
        ),
      ).toEqual([
        'module-scope construction:bootstrap/standalone.ts',
        'standalone builds it inside standaloneSelections: 0 (want 1)',
      ])
      // The session's snapshot reads a fresh table: the maintenance no longer sees any lease.
      expect(
        materializingSpacesFindings(
          mutated({
            [SESSION]: [
              [
                '          input.hostState.materializingSpaces,\n',
                '          createMaterializingSpaces(),\n',
              ],
              [
                "import type { MaterializingSpaces } from '@/platform/workspace/materializingSpaces'",
                "import { createMaterializingSpaces, type MaterializingSpaces } from '@/platform/workspace/materializingSpaces'",
              ],
            ],
          }),
        ),
      ).toEqual([
        'createMaterializingSpaces() called in: bootstrap/crewstation.ts, bootstrap/crewstationMaintenance.ts, bootstrap/daemonSession.ts, bootstrap/maintenanceWorkerGraph.ts, bootstrap/standalone.ts, bootstrap/standaloneMaintenanceWorker.ts',
        'lease value import:createMaterializingSpaces@bootstrap/daemonSession.ts',
        'session: the maintenance snapshot reads the host state: 0 (want 1)',
        'table passed as an argument: bootstrap/crewstation.ts|workspace.bind, modules/source-control/infrastructure/repositoryPreparationBridge.ts|cleanupMaterializedSpace, modules/source-control/infrastructure/repositoryPreparationBridge.ts|commitMaterializedSpace',
      ])
      // The profile's predicate reads another table than the one the host state states.
      expect(
        materializingSpacesFindings(
          mutated({
            [STANDALONE]: [
              [
                'isMaterializingTask: (taskId) => materializingSpaces.has(taskId),',
                'isMaterializingTask: (taskId) => createMaterializingSpaces().has(taskId),',
              ],
            ],
          }),
        ),
      ).toEqual(
        expect.arrayContaining([
          'standalone: the maintenance filesystem predicate reads that instance: 0 (want 1)',
        ]),
      )
      // The application hands the bundle a fresh table: the writers and the snapshot part ways.
      expect(
        materializingSpacesFindings(
          mutated({
            [APPLICATION]: [
              [
                'materializingSpaces: input.hostState.materializingSpaces,',
                'materializingSpaces: createMaterializingSpaces(),',
              ],
            ],
          }),
        ),
      ).toEqual([
        'application → the task-execution bundle: 0 (want 1)',
        'createMaterializingSpaces() called in: bootstrap/crewstation.ts, bootstrap/crewstationMaintenance.ts, bootstrap/daemonApplication.ts, bootstrap/maintenanceWorkerGraph.ts, bootstrap/standalone.ts, bootstrap/standaloneMaintenanceWorker.ts',
      ])
      // The route workspace gives one preparation a fresh table.
      expect(
        materializingSpacesFindings(
          mutated({
            [ROUTE_WORKSPACE]: [
              [
                '              materializingSpaces: dependencies.materializingSpaces,\n              taskId: input.taskId,',
                '              materializingSpaces: new Map(),\n              taskId: input.taskId,',
              ],
            ],
          }),
        ),
      ).toEqual(['route workspace: the scratch preparation gets the dependency: 0 (want 1)'])
      // The scratch effects materialize over another table than the binding's.
      expect(
        materializingSpacesFindings(
          mutated({
            [SCRATCH_EFFECTS]: [
              [
                'materializingSpaces: input.materializingSpaces,',
                'materializingSpaces: new Map(),',
              ],
            ],
          }),
        ),
      ).toEqual(['file scratch effects: the scratch materialization carries it: 0 (want 1)'])
    },
    CORPUS_TIMEOUT,
  )

  test(
    'a lease moves: not released on rollback, released at admission, a second release, a worker writes',
    () => {
      expect(
        materializingSpacesFindings(
          mutated({
            [SCRATCH]: [
              [
                '      async rollback() {\n        try {\n          return await compensateScratchWorkspace(input)\n        } finally {\n          materializingSpaces.delete(input.taskId)\n        }\n      },',
                '      async rollback() {\n        return await compensateScratchWorkspace(input)\n      },',
              ],
            ],
          }),
        ),
      ).toEqual([expect.stringMatching(/^table uses: /)])
      expect(
        materializingSpacesFindings(
          mutated({
            [PRE_MATERIALIZED]: [
              [
                '      async admit(tx) {\n',
                '      async admit(tx) {\n        materializingSpaces.delete(input.taskId)\n',
              ],
            ],
          }),
        ),
      ).toEqual([expect.stringMatching(/^table uses: .*delete@admit/)])
      expect(
        materializingSpacesFindings(
          mutated({
            [MATERIALIZER]: [
              [
                "  if (space.cleanup.state === 'owned') space.cleanup.state = 'committed'\n  materializingSpaces.delete(space.taskId)",
                "  materializingSpaces.delete(space.taskId)\n  if (space.cleanup.state === 'owned') space.cleanup.state = 'committed'\n  materializingSpaces.delete(space.taskId)",
              ],
            ],
          }),
        ),
      ).toEqual([expect.stringMatching(/^table uses: /)])
      expect(
        materializingSpacesFindings(
          mutated({
            [STANDALONE_WORKER]: [
              [
                '        materializingSpaces: createMaterializingSpaces(),\n      }',
                '        materializingSpaces: createMaterializingSpaces(),\n      }\n      preparationInput.materializingSpaces.clear()',
              ],
            ],
          }),
        ),
      ).toEqual([expect.stringMatching(/^table uses: .*clear@workspaceMaintenance/)])
    },
    CORPUS_TIMEOUT,
  )

  test(
    'the table travels under another name: an alias releasing at admission, an extra hand-off, a helper taking it',
    () => {
      // An alias hides the early release from ④ (the uses keep their names); ⑥ names the alias.
      expect(
        materializingSpacesFindings(
          mutated({
            [SCRATCH]: [
              [
                '      async admit(tx: PersistenceDb) {\n',
                '      async admit(tx: PersistenceDb) {\n        const leases = materializingSpaces\n        leases.delete(input.taskId)\n',
              ],
            ],
          }),
        ),
      ).toEqual([
        'alias:leases@modules/task-execution/infrastructure/scratchWorkspacePreparation.ts',
      ])
      // A hand-off no anchor covers (a fresh literal, no factory call).
      expect(
        materializingSpacesFindings(
          mutated({
            [STANDALONE_WORKER]: [
              [
                '        materializingSpaces: createMaterializingSpaces(),\n      }',
                '        materializingSpaces: createMaterializingSpaces(),\n      }\n      const extra = { materializingSpaces: new Map() }\n      void extra',
              ],
            ],
          }),
        ),
      ).toEqual(['materializingSpaces hand-offs: 14 (want 13)'])
      // A helper parameter under another name.
      expect(
        materializingSpacesFindings(
          mutated({
            [SCRATCH]: [
              [
                'export async function prepareScratchWorkspace(',
                'function release(leases: MaterializingSpaces, taskId: string) {\n  leases.delete(taskId)\n}\nexport async function prepareScratchWorkspace(',
              ],
              [
                '      commit() {\n        materializingSpaces.delete(input.taskId)\n      },',
                '      commit() {\n        materializingSpaces.delete(input.taskId)\n        release(materializingSpaces, input.taskId)\n      },',
              ],
            ],
          }),
        ),
      ).toEqual([
        'alias:leases@modules/task-execution/infrastructure/scratchWorkspacePreparation.ts',
        expect.stringMatching(
          /^table passed as an argument: .*scratchWorkspacePreparation\.ts\|release/,
        ),
      ])
    },
    CORPUS_TIMEOUT,
  )

  test(
    'a layer loosens: an optional field, a fallback, a default; the task image takes a lease again',
    () => {
      expect(
        materializingSpacesFindings(
          mutated({
            [PROFILE]: [
              [
                '  readonly materializingSpaces: MaterializingSpaces\n}',
                '  readonly materializingSpaces?: MaterializingSpaces\n}',
              ],
            ],
          }),
        ),
      ).toEqual([
        'DeploymentHostState.materializingSpaces: {"required":false,"type":"MaterializingSpaces"}',
        'optional field:bootstrap/deploymentProfile.ts',
      ])
      expect(
        materializingSpacesFindings(
          mutated({
            [APPLICATION]: [
              [
                'materializingSpaces: input.hostState.materializingSpaces,',
                'materializingSpaces: input.hostState?.materializingSpaces ?? new Map(),',
              ],
            ],
          }),
        ),
      ).toEqual([
        'application → the task-execution bundle: 0 (want 1)',
        'fallback:input.hostState?.materializingSpaces??newMap()@bootstrap/daemonApplication.ts',
        'optional read:input.hostState?.materializingSpaces@bootstrap/daemonApplication.ts',
      ])
      expect(
        materializingSpacesFindings(
          mutated({
            [SCRATCH]: [
              [
                '  const { materializingSpaces } = input\n',
                '  const { materializingSpaces = new Map() } = input\n',
              ],
            ],
          }),
        ),
      ).toEqual(
        expect.arrayContaining([
          'defaulted binding:modules/task-execution/infrastructure/scratchWorkspacePreparation.ts',
        ]),
      )
      expect(
        materializingSpacesFindings(
          mutated({
            [TASK_IMAGE]: [
              [
                '  cleanupMaterializedSpaceLease,\n  decodeMaterializedSpace,',
                '  cleanupMaterializedSpace,\n  decodeMaterializedSpace,',
              ],
              [
                'return cleanupMaterializedSpaceLease(decodeMaterializedSpace(value).cleanup)',
                'return cleanupMaterializedSpace(decodeMaterializedSpace(value), new Map())',
              ],
            ],
          }),
        ),
      ).toEqual([
        'task image names cleanupMaterializedSpace',
        'task image: the space cleanup consumes the ledger only: 0 (want 1)',
      ])
    },
    CORPUS_TIMEOUT,
  )
})
