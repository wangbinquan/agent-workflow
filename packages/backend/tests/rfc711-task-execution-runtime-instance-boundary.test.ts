// RFC-711 — task-execution's review mutation queue is the application's, its owner heartbeats the driver lifecycle
// port's and its in-flight script dependency builds the host's (RFC-294 S20, seventh and last family: task-execution).
//
// Why this guard exists: three task-execution files held live service state at module scope, so every application of
// one process shared it. `infrastructure/reviewMutationQueue.ts` (the per-task FIFO review writes, cancels, the driver
// attach, the engine's terminal cancel and the source termination share) becomes `createTaskReviewMutationQueue()`, built
// once per application next to the execution permit registry in `composeDaemonTaskExecutionModules` (the maintenance
// worker graph builds its own) and handed, as `reviewMutationQueue`, to every consumer; `infrastructure/
// taskDriverLifecycle.ts` keeps the heartbeat table inside `createTaskDriverLifecyclePort` (one port per application),
// whose `stop()` the provider runtime hands to the background, whose terminal stop and close call it after the drain;
// `infrastructure/local/scriptDepsEnv.ts` takes the in-flight builds as a parameter, built by `createScriptDepsBuilds()`
// once in `standaloneSelections` and handed to the profile's own task run selection (the provider-switch source and
// candidate share the profile, the directory is under their shared home), and once per task-image command. Locks:
// ① none of the three files holds module state (the census's judgement, plus no top-level statement but imports, types,
//    functions, one re-export and the immutable attachable-status set); the old exports are gone, their names live only
//    inside the factories; the queue and the builds are plain (unfrozen) values;
// ② exactly the stated constructions, each inside its function: the queue in the bundle (right after the permit
//    registry) and in the worker graph; the builds in `standaloneSelections` (handed as the same const to the run
//    selection) and in the task image's `script-dependencies` case; the heartbeat table in the port factory; one port;
// ③ the same queue reaches every consumer: the anchored hand-offs below (bundle → closure / runtime / bundle return →
//    participants, provider runtime, integration, session and HTTP bindings → collaboration's locks; the attach, the
//    engine's terminal cancel, the cancel slot, the source termination);
// ④ the heartbeat table is started, stopped and cleared where HEAD did, plus the port's `stop`, registered after the
//    background's terminal stop and close have drained the drivers (its only production callers);
// ⑤ every layer's field is required, nobody falls back (`?.` / `??`), `hasTask` has no production caller, the public
//    surface re-exports the queue contract as a type only, and collaboration's node lock has one source shape;
// ⑥ negative controls mutate the real sources;
// ⑦ (implementation gate) the names the counts and anchors rely on are the only names: no factory is imported or
//    re-exported under another name or used as a value, no instance is bound under another name (an alias or a renamed
//    destructuring, `hasTask` included), the instance names are declared only at the known sites (no shadowing table)
//    and the heartbeat table is passed only to its three functions.
// The guard reads sources only (it imports no production module, so it runs in the read-only pool); composed
// applications on two databases (both engines) are in `rfc711-task-execution-runtime-two-applications.test.ts`.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, scanOncePerUnit, sourceUnit, type SourceUnit } from './architecture/census'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const TE = SRC + 'modules/task-execution/'
const QUEUE = TE + 'infrastructure/reviewMutationQueue.ts'
const LIFECYCLE = TE + 'infrastructure/taskDriverLifecycle.ts'
const BUILDS = TE + 'infrastructure/local/scriptDepsEnv.ts'
const STATE_FILES = [QUEUE, LIFECYCLE, BUILDS] as const
const BUNDLE = SRC + 'bootstrap/daemonModules/taskExecution.ts'
const WORKER_GRAPH = SRC + 'bootstrap/maintenanceWorkerGraph.ts'
const STANDALONE = SRC + 'bootstrap/standalone.ts'
const CLOSURE = SRC + 'bootstrap/crossContextClosure.ts'
const SESSION = SRC + 'bootstrap/daemonSession.ts'
const HTTP = SRC + 'bootstrap/daemonHttpComposition.ts'
const APPLICATION = SRC + 'bootstrap/daemonApplication.ts'
const INTEGRATION = SRC + 'bootstrap/daemonModules/integration.ts'
const TE_COMPOSITION = TE + 'composition.ts'
const PROVIDER_RUNTIME = TE + 'composition/providerRuntime.ts'
const PROVIDER_BACKGROUND = TE + 'composition/providerBackground.ts'
const ENGINE_APPLICATION = TE + 'composition/taskEngineApplication.ts'
const RUN_OPTIONS = TE + 'composition/taskEngineRuntimeOptions.ts'
const RUN_SELECTION = TE + 'composition/localTaskRunSelection.ts'
const SCRIPT_FAMILY_COMPOSITION = TE + 'composition/localTaskScriptRunFamily.ts'
const SCRIPT_FAMILY = TE + 'infrastructure/local/taskScriptRunFamily.ts'
const TASK_IMAGE = TE + 'infrastructure/crewstation/taskImageExecution.ts'
const CANCEL_STORE = TE + 'infrastructure/taskCancelStore.ts'
const CHILD_LIFECYCLE = TE + 'infrastructure/childTaskLifecycleParticipant.ts'
const RUNTIME_PARTICIPANTS = TE + 'infrastructure/taskExecutionRuntimeParticipants.ts'
const SOURCE_TERMINATION = TE + 'infrastructure/sourceTerminationParticipant.ts'
const PARTICIPANTS = TE + 'public/participants.ts'
const COLLAB = SRC + 'modules/collaboration/'
const COLLAB_COMPOSITION = COLLAB + 'composition.ts'
const COLLAB_LOCK = COLLAB + 'infrastructure/reviewMutationLock.ts'
const COLLAB_BINDINGS = COLLAB + 'infrastructure/taskExecutionParticipantBindings.ts'
const DISPATCH_STORE = COLLAB + 'infrastructure/review/reviewDispatchStore.ts'
const ROUTE_STORE = COLLAB + 'infrastructure/review/reviewRouteStore.ts'
const DECISION_SESSION = COLLAB + 'infrastructure/review/reviewDecisionSession.ts'
const QUEUE_FACTORY = 'createTaskReviewMutationQueue'
const BUILDS_FACTORY = 'createScriptDepsBuilds'
const PORT_FACTORY = 'createTaskDriverLifecyclePort'
const CORPUS_TIMEOUT = 60_000

/** Each state file's exports after RFC-711 (HEAD's module-level exports are not among them). */
const EXPORTS: ReadonlyMap<string, readonly string[]> = new Map([
  [QUEUE, ['TaskReviewMutationQueueInstance', QUEUE_FACTORY]],
  [
    LIFECYCLE,
    ['TaskDriverLifecycle', 'TaskDriverLifecycleDependencies', 'attachTaskDriver', PORT_FACTORY],
  ],
  [
    BUILDS,
    [
      'EnsureDepsInput',
      'ScriptDepsBuilds',
      'ScriptDepsEnv',
      'ScriptDepsInstallError',
      'collectScriptDepsEnvs',
      BUILDS_FACTORY,
      'ensureScriptDepsEnv',
      'scriptEnvsRoot',
    ],
  ],
])
/** HEAD's module-level names: each is now declared only inside its owner (file, function). */
const OWNED: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['taskTails', [QUEUE, QUEUE_FACTORY]],
  ['inflightScopeLookups', [QUEUE, QUEUE_FACTORY]],
  ['ownerHeartbeatTimers', [LIFECYCLE, PORT_FACTORY]],
])
/** HEAD's exports production must not import or name as an export again. */
const REMOVED_EXPORTS = [
  'taskReviewMutationQueue',
  '__hasTaskReviewMutationQueueForTesting',
  'clearTaskDriverLifecycleForTesting',
]
/** The queue file's functions that were exports at HEAD; now only closures of the factory. */
const QUEUE_CLOSURES = [
  'reserveTaskReviewMutationSlot',
  'withTaskReviewMutationLock',
  'claimTaskQueueSlot',
  'enterTaskQueue',
  'serializeAfterTaskLookup',
]

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}
const flat = (text: string) => text.replace(/\s+/g, '')
const short = (path: string) => path.slice(SRC.length)
/** A node's tokens without whitespace or comments (JSDoc included): the anchors below pin code, not prose. */
function codeOf(node: ts.Node, source: ts.SourceFile): string {
  const out: string[] = []
  const visit = (at: ts.Node) => {
    if (ts.isJSDoc(at)) return
    const children = at.getChildren(source)
    if (children.length === 0) out.push(at.getText(source))
    else for (const child of children) visit(child)
  }
  visit(node)
  return flat(out.join(''))
}
const codeOfFile = scanOncePerUnit((unit) => codeOf(unit.source, unit.source))
const codeOfUnit = (unit: SourceUnit | undefined): string =>
  unit === undefined ? '' : codeOfFile(unit)
/**
 * The nearest named function-like node: a function declaration or expression, a method, or an arrow / function
 * expression bound to a `const` or to a property. Anonymous callbacks in between are skipped.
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
const insideFunction = (node: ts.Node): boolean => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isFunctionLike(at)) return true
  return false
}
/** The names of the property assignments a node sits in, innermost first. */
const propertyPath = (node: ts.Node, source: ts.SourceFile): string => {
  const names: string[] = []
  for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent)
    if (ts.isPropertyAssignment(at) || ts.isShorthandPropertyAssignment(at))
      names.push(at.name.getText(source))
  return names.join('.')
}
/** How a call's value is used: `const <name>`, `arg <callee>#<index>` or `other`. */
const usageOf = (call: ts.CallExpression, source: ts.SourceFile): string => {
  const parent = call.parent
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
    return 'const ' + parent.name.text
  if (ts.isCallExpression(parent)) {
    const index = parent.arguments.indexOf(call)
    if (index >= 0) return `arg ${flat(parent.expression.getText(source))}#${index}`
  }
  return 'other'
}
const unitMap = (units: readonly SourceUnit[]) => new Map(units.map((unit) => [unit.path, unit]))
const production = (units: readonly SourceUnit[]) => units.filter((u) => u.path.startsWith(SRC))
/** ② The counted calls and where production makes each: `<file>:<enclosing>:<usage>`. */
const COUNTED_CALLS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    QUEUE_FACTORY,
    [
      `${short(BUNDLE)}:composeDaemonTaskExecutionModules:const reviewMutationQueue`,
      `${short(WORKER_GRAPH)}:composeMaintenanceWorkerGraph:arg composeCrossContextClosure#4`,
    ],
  ],
  [
    BUILDS_FACTORY,
    [
      `${short(STANDALONE)}:standaloneSelections:const scriptDepsBuilds`,
      `${short(TASK_IMAGE)}:executeTaskImageExecutionOperation:arg ensureScriptDepsEnv#0`,
    ],
  ],
  [
    PORT_FACTORY,
    [`${short(PROVIDER_RUNTIME)}:composeTaskExecutionProviderRuntime:const driverLifecycle`],
  ],
  [
    'ensureScriptDepsEnv',
    [
      `${short(SCRIPT_FAMILY)}:ensureDependencies:other`,
      `${short(TASK_IMAGE)}:executeTaskImageExecutionOperation:other`,
    ],
  ],
  [
    'createLocalTaskScriptRunFamily',
    [`${short(SCRIPT_FAMILY_COMPOSITION)}:composeLocalTaskScriptRunFamily:other`],
  ],
  // One local run selection in production: the profile's (an application building its own would not share the table).
  ['composeLocalTaskRunSelection', [`${short(STANDALONE)}:standaloneSelections:other`]],
])
/** A file's calls of the counted names (a bare or a member callee). */
const countedCalls = scanOncePerUnit((unit) => {
  const found: { readonly name: string; readonly site: string }[] = []
  walk(unit.source, (node) => {
    if (!ts.isCallExpression(node)) return
    const callee = node.expression
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ''
    if (COUNTED_CALLS.has(name))
      found.push({
        name,
        site: `${short(unit.path)}:${insideFunction(node) ? enclosingName(node) : '<module>'}:${usageOf(node, unit.source)}`,
      })
  })
  return found
})
/** A file's named imports of the two factories: `<file><-<specifier>`. */
const factoryImports = scanOncePerUnit((unit) => {
  const found: { readonly name: string; readonly site: string }[] = []
  for (const statement of unit.source.statements)
    if (
      ts.isImportDeclaration(statement) &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings)
    )
      for (const element of statement.importClause.namedBindings.elements)
        if (element.name.text === QUEUE_FACTORY || element.name.text === BUILDS_FACTORY)
          found.push({
            name: element.name.text,
            site: `${short(unit.path)}<-${(statement.moduleSpecifier as ts.StringLiteral).text}`,
          })
  return found
})
/** The corpus's sites of one name, sorted. */
const sitesOf = (
  units: readonly SourceUnit[],
  scan: (unit: SourceUnit) => readonly { readonly name: string; readonly site: string }[],
  name: string,
): string =>
  production(units)
    .flatMap((unit) => scan(unit).filter((entry) => entry.name === name))
    .map((entry) => entry.site)
    .sort()
    .join('|')
/** The function named `name` in the unit (a declaration, or an arrow / function bound to a const). */
function functionNode(
  unit: SourceUnit | undefined,
  name: string,
): ts.FunctionLikeDeclaration | null {
  if (unit === undefined) return null
  let found: ts.FunctionLikeDeclaration | null = null
  walk(unit.source, (node) => {
    if (found !== null) return
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node
    else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    )
      found = node.initializer
  })
  return found
}
/** The function's code (no whitespace, no comments, modifiers included). */
function functionText(unit: SourceUnit | undefined, name: string): string | null {
  const node = functionNode(unit, name)
  return node === null || unit === undefined ? null : codeOf(node, unit.source)
}
/** The exported names of a file (declarations and `export { … } from`). */
function exportedNames(unit: SourceUnit): string[] {
  const names: string[] = []
  for (const statement of unit.source.statements) {
    const exported = ts
      .getModifiers(statement as ts.HasModifiers)
      ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    if (ts.isExportDeclaration(statement) && statement.exportClause !== undefined) {
      if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) names.push(element.name.text)
      continue
    }
    if (exported !== true) continue
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.push(statement.name.text)
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
  }
  return names.sort()
}

/**
 * ① The census's judgement of the three files. It follows writes across imports, so it reads the whole corpus: once for
 * the live sources, and over a small forged corpus for its control. The mutated corpora are judged by `stateFindings`.
 */
const censusFindings = (units: readonly SourceUnit[]): string[] =>
  mutableSingletons(units)
    .filter((site) => (STATE_FILES as readonly string[]).includes(site.file))
    .map((site) => `census:${short(site.file)}#${site.symbol}#${site.kind}`)
    .sort()

/** ① No module state in the three files; the old exports gone; the factories return plain values. */
function stateFindings(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  const byPath = unitMap(units)
  for (const path of STATE_FILES) {
    const unit = byPath.get(path)
    if (unit === undefined) {
      found.push('missing:' + short(path))
      continue
    }
    for (const statement of unit.source.statements) {
      if (
        ts.isImportDeclaration(statement) ||
        ts.isExportDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)
      )
        continue
      if (ts.isVariableStatement(statement)) {
        const names = statement.declarationList.declarations.map((d) => d.name.getText(unit.source))
        const immutableStatuses =
          path === LIFECYCLE &&
          names.join() === 'DRIVER_ATTACHABLE_STATUSES' &&
          (statement.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
          flat(statement.getText(unit.source)).includes(':ReadonlySet<TaskStatus>=newSet([')
        if (!immutableStatuses) found.push(`top-level:${short(path)}:${names.join(',')}`)
        continue
      }
      found.push(`top-level:${short(path)}:${ts.SyntaxKind[statement.kind]}`)
    }
    const exports = exportedNames(unit).join(',')
    const expected = [...(EXPORTS.get(path) ?? [])].sort().join(',')
    if (exports !== expected) found.push(`exports:${short(path)}:${exports}`)
    walk(unit.source, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const owner = OWNED.get(node.name.text)
        if (owner !== undefined && (owner[0] !== path || enclosingName(node) !== owner[1]))
          found.push(`owned:${short(path)}:${node.name.text}@${enclosingName(node) ?? '<module>'}`)
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        ['Map', 'Set', 'WeakMap'].includes(node.expression.text)
      ) {
        const at = enclosingName(node)
        const allowed =
          (path === QUEUE && at === QUEUE_FACTORY) ||
          (path === LIFECYCLE && at === PORT_FACTORY) ||
          (path === BUILDS && at === BUILDS_FACTORY)
        // The attachable-status set is the one immutable module-level collection (checked above).
        const statuses =
          path === LIFECYCLE &&
          at === null &&
          node.expression.text === 'Set' &&
          !insideFunction(node)
        if (!allowed && !statuses) found.push(`collection:${short(path)}@${at ?? '<module>'}`)
      }
    })
    if (path !== LIFECYCLE && codeOfUnit(unit).includes('Object.freeze('))
      found.push('frozen:' + short(path))
  }
  const queue = functionText(byPath.get(QUEUE), QUEUE_FACTORY)
  if (queue === null || !queue.includes('hasTask:(taskId:string):boolean=>taskTails.has(taskId)'))
    found.push('queue:hasTask')
  if (
    queue === null ||
    !queue.endsWith(
      'return{serialize:<T>(taskId:string,mutation:TaskReviewMutation<T>):Promise<T>=>withTaskReviewMutationLock(taskId,()=>mutation.run()),serializeAfterLookup:<T>(lookup:Promise<string|null>,mutation:TaskReviewScopedMutation<T>,):Promise<T>=>serializeAfterTaskLookup(lookup,mutation),reserve:reserveTaskReviewMutationSlot,run:withTaskReviewMutationLock,hasTask:(taskId:string):boolean=>taskTails.has(taskId),}}',
    )
  )
    found.push('queue:shape')
  for (const name of QUEUE_CLOSURES)
    if (queue === null || !queue.includes(`function${name}`)) found.push('queue:closure:' + name)
  const builds = functionText(byPath.get(BUILDS), BUILDS_FACTORY)
  if (
    builds !==
    'exportfunctioncreateScriptDepsBuilds():ScriptDepsBuilds{returnnewMap<string,Promise<ScriptDepsEnv>>()}'
  )
    found.push('builds:shape')
  const ensure = functionText(byPath.get(BUILDS), 'ensureScriptDepsEnv')
  if (
    ensure === null ||
    !ensure.startsWith(
      'exportasyncfunctionensureScriptDepsEnv(inFlight:ScriptDepsBuilds,input:EnsureDepsInput,):Promise<ScriptDepsEnv|null>{',
    ) ||
    !ensure.includes('constpending=inFlight.get(hash)if(pending!==undefined)returnpending') ||
    !ensure.includes('inFlight.set(hash,build)try{returnawaitbuild}finally{inFlight.delete(hash)}')
  )
    found.push('builds:ensure')
  return found.sort()
}

/** ② Exactly the stated constructions, each inside its function, and who imports the factories. */
function constructionFindings(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  const byPath = unitMap(units)
  for (const [name, sites] of COUNTED_CALLS) {
    const actual = sitesOf(units, countedCalls, name)
    if (actual !== [...sites].sort().join('|')) found.push(`calls:${name}:${actual}`)
  }
  // The bundle builds the queue right after the permit registry (both per application, per task write locks).
  const bundleUnit = byPath.get(BUNDLE)
  const bundle = functionNode(bundleUnit, 'composeDaemonTaskExecutionModules')
  const statements =
    bundle?.body !== undefined && ts.isBlock(bundle.body) && bundleUnit !== undefined
      ? bundle.body.statements.map((statement) => codeOf(statement, bundleUnit.source))
      : []
  const permitsAt = statements.indexOf('constexecutionPermits=createExecutionPermitRegistry()')
  if (
    permitsAt < 0 ||
    statements[permitsAt + 1] !== 'constreviewMutationQueue=createTaskReviewMutationQueue()'
  )
    found.push('bundle:next-to-permits')
  // The task image builds a fresh table in the `script-dependencies` case only (one command per process).
  const image = byPath.get(TASK_IMAGE)
  if (image !== undefined)
    walk(image.source, (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === BUILDS_FACTORY
      ) {
        let clause: ts.Node | undefined = node.parent
        while (clause !== undefined && !ts.isCaseClause(clause)) clause = clause.parent
        if (
          clause === undefined ||
          flat(clause.expression.getText(image.source)) !== "'script-dependencies'"
        )
          found.push('task-image:case')
      }
    })
  // The profile hands its one table to its own run selection (shorthand, the same const).
  const standalone = byPath.get(STANDALONE)
  let handed = 0
  if (standalone !== undefined)
    walk(standalone.source, (node) => {
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'scriptDepsBuilds') {
        const call = node.parent.parent
        if (
          ts.isCallExpression(call) &&
          flat(call.expression.getText(standalone.source)) === 'composeLocalTaskRunSelection' &&
          enclosingName(node) === 'standaloneSelections' &&
          propertyPath(call, standalone.source) === 'taskRunSelection'
        )
          handed += 1
        else found.push('standalone:handed-elsewhere')
      }
    })
  if (handed !== 1) found.push(`standalone:handed:${handed}`)
  // Importers: the bootstrap roots take the factories from the owner's composition; the owner re-exports in one line.
  const importers = (name: string) => sitesOf(units, factoryImports, name)
  if (
    importers(QUEUE_FACTORY) !==
    [
      `${short(BUNDLE)}<-@/modules/task-execution/composition`,
      `${short(WORKER_GRAPH)}<-@/modules/task-execution/composition`,
    ].join('|')
  )
    found.push('importers:' + QUEUE_FACTORY + ':' + importers(QUEUE_FACTORY))
  if (
    importers(BUILDS_FACTORY) !==
    [
      `${short(STANDALONE)}<-@/modules/task-execution/composition/localTaskScriptRunFamily`,
      `${short(TASK_IMAGE)}<-../local/scriptDepsEnv`,
    ].join('|')
  )
    found.push('importers:' + BUILDS_FACTORY + ':' + importers(BUILDS_FACTORY))
  const reExports = (path: string, line: string) =>
    (byPath.get(path)?.text ?? '').split('\n').filter((l) => l === line).length === 1
  if (
    !reExports(
      TE_COMPOSITION,
      `export { ${QUEUE_FACTORY} } from './infrastructure/reviewMutationQueue'`,
    )
  )
    found.push('re-export:queue')
  if (
    !reExports(
      SCRIPT_FAMILY_COMPOSITION,
      `export { ${BUILDS_FACTORY} } from '../infrastructure/local/scriptDepsEnv'`,
    )
  )
    found.push('re-export:builds')
  return found.sort()
}

/** Flat snippets each file must contain (count), anchoring a hand-off of the one queue / table / port. */
const HANDOFFS: ReadonlyArray<readonly [string, string, number]> = [
  // The bundle: the closure, the provider runtime, the bundle's own return.
  [
    BUNDLE,
    'constclosure=composeCrossContextClosure(db,executionPermits,observation.workspacePresence,input.terminalWorkspacePrune,reviewMutationQueue,selection.workspaceGitOperations,)',
    1,
  ],
  [BUNDLE, 'runtime:{executionPermits,reviewMutationQueue,childTaskBudget,', 1],
  [
    BUNDLE,
    'returnObject.freeze({...provider,taskRolePolicy:closure.taskRolePolicy,executionPermits,reviewMutationQueue,',
    1,
  ],
  // The closure → the participant bindings (collaboration's queue).
  [
    CLOSURE,
    'composeTaskExecutionParticipantBindings(executionPermits,workspacePresence,terminalWorkspacePrune,reviewMutationQueue,workspaceGitOperations,)',
    1,
  ],
  [
    CLOSURE,
    'returnObject.freeze({executionPermits,reviewMutationQueue,workspacePresence,terminalWorkspacePrune,',
    1,
  ],
  // The worker graph's own queue (its own realm).
  [
    WORKER_GRAPH,
    "constclosure=composeCrossContextClosure(client,createExecutionPermitRegistry(),workspacePresence,neverPruneTerminalWorkspaces,createTaskReviewMutationQueue(),createUnavailableWorkspaceGitOperations('maintenance-worker'),)",
    1,
  ],
  // The session's and the HTTP composition's bindings take the bundle's queue.
  [
    SESSION,
    'composeTaskExecutionParticipantBindings(runtime.taskExecutionModules.executionPermits,input.workspacePresence,runtime.taskExecutionModules.terminalWorkspacePrune,runtime.taskExecutionModules.reviewMutationQueue,input.workspaceGitOperations,)',
    1,
  ],
  [
    HTTP,
    'composeTaskExecutionParticipantBindings(taskExecutionProvider.executionPermits,input.selections.workspacePresence,taskExecutionProvider.terminalWorkspacePrune,taskExecutionProvider.reviewMutationQueue,input.selections.workspaceGitOperations,)',
    1,
  ],
  // The application → integration → the source termination.
  [APPLICATION, 'reviewMutationQueue:taskExecutionProvider.reviewMutationQueue,', 1],
  [
    INTEGRATION,
    'composeTaskSourceTermination({db:input.db,runtimeRegistry:input.runtimeRegistry,reviewMutationQueue:input.reviewMutationQueue,',
    1,
  ],
  [SOURCE_TERMINATION, 'constreviewMutationQueue=input.reviewMutationQueue', 1],
  [
    SOURCE_TERMINATION,
    '(taskId)=>reviewMutationQueue.run(taskId,async()=>{constapplied=awaitapplySourceTerminationTarget(',
    1,
  ],
  // The provider runtime → the port; the runtime participants → the drives and the child lifecycle (cancel).
  [PROVIDER_RUNTIME, 'reviewMutationQueue:dependencies.runtime.reviewMutationQueue,})', 1],
  [RUNTIME_PARTICIPANTS, 'reviewMutationQueue:input.reviewMutationQueue,', 2],
  [
    CHILD_LIFECYCLE,
    'createTaskCancelDependencies({db:dependencies.db,persistence:dependencies.persistence,stop:dependencies.stop,reviewMutationQueue:dependencies.reviewMutationQueue,})',
    1,
  ],
  [CANCEL_STORE, 'slots:{reserve:input.reviewMutationQueue.reserve},', 1],
  [
    ENGINE_APPLICATION,
    'reviewMutation:{run:(fn)=>opts.reviewMutationQueue.run(opts.taskId,fn),}',
    1,
  ],
  [LIFECYCLE, 'returndeps.reviewMutationQueue.run(input.taskId,async()=>{', 1],
  // Collaboration: membership, dispatch, comments / selection and decision.
  [
    COLLAB_COMPOSITION,
    'lock:createTaskReviewMutationLock(taskExecutionParticipants.reviewMutationQueue),',
    1,
  ],
  [
    DISPATCH_STORE,
    'lock:createTaskReviewMutationLock(input.taskExecutionParticipants.reviewMutationQueue),',
    1,
  ],
  [
    ROUTE_STORE,
    'lock:createReviewNodeMutationLock({db,taskExecutionParticipants:input.taskExecutionParticipants,}),',
    1,
  ],
  [
    DECISION_SESSION,
    'lock:createReviewNodeMutationLock({db,taskExecutionParticipants:input.taskExecutionParticipants,}),',
    1,
  ],
  [COLLAB_LOCK, 'returnqueue.serialize(taskId,{run:fn})', 1],
  [COLLAB_LOCK, 'serialize:(taskId,fn)=>withTaskReviewMutationLock(queue,taskId,fn),', 1],
  [
    COLLAB_LOCK,
    'constresolver=newDatabaseReviewMutationScopeResolver(source.db,source.taskExecutionParticipants,)returnsource.taskExecutionParticipants.reviewMutationQueue.serializeAfterLookup(resolver.findTaskId(nodeRunId),',
    1,
  ],
  // The script builds: run selection → family composition → family → ensure.
  [
    RUN_SELECTION,
    'taskScriptRunsFor:(request)=>composeLocalTaskScriptRunFamily(input.scriptDepsBuilds,request),',
    1,
  ],
  [
    SCRIPT_FAMILY_COMPOSITION,
    'returncreateLocalTaskScriptRunFamily(scriptDepsBuilds,request?.appHome)',
    1,
  ],
  [
    SCRIPT_FAMILY,
    'constresolved=awaitensureScriptDepsEnv(scriptDepsBuilds,{appHome:input.contentHomeRef,',
    1,
  ],
  [TASK_IMAGE, 'returnensureScriptDepsEnv(createScriptDepsBuilds(),{...input,appHome:root,', 1],
]
function handoffFindings(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  const byPath = unitMap(units)
  for (const [path, snippet, count] of HANDOFFS) {
    const text = codeOfUnit(byPath.get(path))
    const actual = text.split(snippet).length - 1
    if (actual !== count) found.push(`handoff:${short(path)}:${snippet.slice(0, 60)}:${actual}`)
  }
  return found.sort()
}

/** A file's calls of the driver lifecycle port's `stop`: `<file>:<enclosing>`. */
const portStops = scanOncePerUnit((unit) => {
  const found: string[] = []
  walk(unit.source, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'stop' &&
      /driverLifecycle$/.test(flat(node.expression.expression.getText(unit.source)))
    )
      found.push(`${short(unit.path)}:${enclosingName(node)}`)
  })
  return found
})
/** ④ The heartbeat table: started, stopped and cleared where HEAD did, plus the port's stop after the background's drain. */
function heartbeatFindings(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  const byPath = unitMap(units)
  const lifecycle = byPath.get(LIFECYCLE)
  const port = functionText(lifecycle, PORT_FACTORY)
  if (
    port === null ||
    !port.includes(
      'constownerHeartbeatTimers:OwnerHeartbeatTimers=newMap<string,IntervalTimer>()',
    ) ||
    !port.includes(
      'attach:async(input)=>awaitattachTaskDriver(input,deps,ownerHeartbeatTimers),releaseAndFinalize:async(input)=>awaitreleaseTaskDriverAndFinalize(releaseDependencies(deps,ownerHeartbeatTimers),{',
    ) ||
    !port.includes(
      'stop:()=>{for(consttimerofownerHeartbeatTimers.values())timer.stop()ownerHeartbeatTimers.clear()},}returnObject.freeze(port)',
    )
  )
    found.push('port:table')
  const start = functionText(lifecycle, 'startOwnerHeartbeat')
  if (
    start === null ||
    !start.includes(
      'constkey=ownershipTokenKey(token)constexisting=ownerHeartbeatTimers.get(key)existing?.stop()',
    ) ||
    !start.endsWith('timer.unref()ownerHeartbeatTimers.set(key,timer)}') ||
    !start.includes("controller.abort('task-execution-stale-owner')")
  )
    found.push('heartbeat:start')
  const release = functionText(lifecycle, 'releaseDependencies')
  if (
    release === null ||
    !release.includes(
      'stopHeartbeat:(tokenKey)=>{consttimer=ownerHeartbeatTimers.get(tokenKey)timer?.stop()ownerHeartbeatTimers.delete(tokenKey)},',
    )
  )
    found.push('heartbeat:release')
  const attach = functionText(lifecycle, 'attachTaskDriver')
  if (
    attach === null ||
    !attach.includes(
      'startOwnerHeartbeat(ownerHeartbeatTimers,deps.persistence,claimed.token,input.controller,deps.log,)',
    )
  )
    found.push('heartbeat:attach')
  // Each access to the table is one of the above (start: get/set; release: get/delete; stop: values/clear).
  const accesses: string[] = []
  if (lifecycle !== undefined)
    walk(lifecycle.source, (node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'ownerHeartbeatTimers'
      )
        accesses.push(`${enclosingName(node)}.${node.name.text}`)
    })
  if (
    accesses.sort().join(',') !==
    [
      'startOwnerHeartbeat.get',
      'startOwnerHeartbeat.set',
      'stopHeartbeat.get',
      'stopHeartbeat.delete',
      'stop.values',
      'stop.clear',
    ]
      .sort()
      .join(',')
  )
    found.push('heartbeat:accesses:' + accesses.join(','))
  // The creator registers the stop: the provider runtime hands the port to the background, whose terminal stop and
  // close stop it after draining; the session's task-execution close participant is that background.
  if (
    !codeOfUnit(byPath.get(PROVIDER_RUNTIME)).includes(
      'constbackground=composeTaskExecutionProviderBackground({...(recoveryConsumer===null?{}:{recoveryConsumer}),module:executionModule,lifecycleRepair,autoResume,recovery:persistence.recoveryAdministration,taskHasDriver:runtime.schedulerDriver.isTaskActive,driverLifecycle,})',
    )
  )
    found.push('stop:registered')
  const background = functionText(
    byPath.get(PROVIDER_BACKGROUND),
    'composeTaskExecutionProviderBackground',
  )
  if (
    background === null ||
    !background.includes(
      'asyncstop(){awaitcontrol.stop()runtime.driverLifecycle.stop()},asyncclose(reason:string){constdrained=awaitcontrol.close(reason)runtime.driverLifecycle.stop()returndrained},',
    )
  )
    found.push('stop:after-drain')
  // The port's stop has exactly those two production callers (the provider runtime exposes the port to bootstrap).
  const stopCalls = production(units).flatMap((unit) => portStops(unit))
  if (
    stopCalls.sort().join('|') !==
    [`${short(PROVIDER_BACKGROUND)}:close`, `${short(PROVIDER_BACKGROUND)}:stop`].join('|')
  )
    found.push('stop:callers:' + stopCalls.join('|'))
  if (
    !codeOfUnit(byPath.get(SESSION)).includes(
      'consttaskExecutionBindings=await_bindTaskExecutionProviderBackground(runtime.taskExecution.background,',
    )
  )
    found.push('stop:session')
  return found.sort()
}

/** ⑤ Required fields, no fallback, `hasTask` test-only, a type-only public surface, one lock source shape. */
const REQUIRED: ReadonlyArray<readonly [string, string, string]> = [
  [LIFECYCLE, 'TaskDriverLifecycleDependencies', 'reviewMutationQueue'],
  [CHILD_LIFECYCLE, 'ChildTaskLifecycleDependencies', 'reviewMutationQueue'],
  [RUNTIME_PARTICIPANTS, 'TaskExecutionRuntimeParticipantsInput', 'reviewMutationQueue'],
  [SOURCE_TERMINATION, 'TaskSourceTerminationParticipantInput', 'reviewMutationQueue'],
  [COLLAB_BINDINGS, 'TaskExecutionParticipantBindings', 'reviewMutationQueue'],
  [PROVIDER_BACKGROUND, 'ProviderBackgroundRuntime', 'driverLifecycle'],
]
/** What one file says about the instances' contracts: fallbacks, `hasTask`, HEAD's exports, the queue file's importers. */
const contractSites = scanOncePerUnit((unit) => {
  const found: string[] = []
  walk(unit.source, (node) => {
    const text = (n: ts.Node) => flat(n.getText(unit.source))
    if (
      ts.isPropertyAccessExpression(node) &&
      node.questionDotToken !== undefined &&
      /(?:reviewMutationQueue|scriptDepsBuilds|driverLifecycle)$/.test(text(node.expression))
    )
      found.push(`fallback:${short(unit.path)}:${text(node)}`)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      /(?:reviewMutationQueue|scriptDepsBuilds|driverLifecycle)$/.test(text(node.left))
    )
      found.push(`fallback:${short(unit.path)}:${text(node)}`)
    // `hasTask` is the queue's test-only observation: production asks only the runtime registry.
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'hasTask' &&
      !/runtimeRegistry$/.test(text(node.expression))
    )
      found.push(`hasTask:${short(unit.path)}:${text(node)}`)
    // HEAD's exports are not named again (imports, re-exports or exports).
    if (
      (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) &&
      REMOVED_EXPORTS.includes(node.name.text)
    )
      found.push(`removed:${short(unit.path)}:${node.name.text}`)
    // The queue file is imported for its factory and its instance type only.
    if (
      ts.isImportDeclaration(node) &&
      /(?:^|\/)reviewMutationQueue$/.test((node.moduleSpecifier as ts.StringLiteral).text) &&
      unit.path.startsWith(TE)
    ) {
      const names =
        node.importClause?.namedBindings !== undefined &&
        ts.isNamedImports(node.importClause.namedBindings)
          ? node.importClause.namedBindings.elements.map((e) => e.name.text)
          : ['<default-or-namespace>']
      for (const name of names)
        if (name !== 'TaskReviewMutationQueueInstance')
          found.push(`queue-import:${short(unit.path)}:${name}`)
    }
    if (ts.isIdentifier(node) && REMOVED_EXPORTS.includes(node.text) && unit.path !== QUEUE)
      found.push(`removed-name:${short(unit.path)}:${node.text}`)
  })
  return found
})
function contractFindings(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  const byPath = unitMap(units)
  for (const [path, iface, property] of REQUIRED) {
    const unit = byPath.get(path)
    let seen = false
    if (unit !== undefined)
      walk(unit.source, (node) => {
        if (ts.isInterfaceDeclaration(node) && node.name.text === iface)
          for (const member of node.members)
            if (ts.isPropertySignature(member) && member.name.getText(unit.source) === property) {
              seen = true
              if (member.questionToken !== undefined) found.push(`optional:${iface}.${property}`)
            }
      })
    if (!seen) found.push(`missing:${iface}.${property}`)
  }
  // Inline field types: the cancel store's input, the drive options, the run selection's input.
  const inline: ReadonlyArray<readonly [string, string]> = [
    [CANCEL_STORE, "reviewMutationQueue:Pick<TaskReviewMutationQueueInstance,'reserve'>"],
    [RUN_OPTIONS, "readonlyreviewMutationQueue:Pick<TaskReviewMutationQueueInstance,'run'>"],
    [RUN_SELECTION, 'readonlyscriptDepsBuilds:ScriptDepsBuilds'],
    [SCRIPT_FAMILY_COMPOSITION, 'scriptDepsBuilds:ScriptDepsBuilds,request?:'],
    [SCRIPT_FAMILY, 'scriptDepsBuilds:ScriptDepsBuilds,appHome:string=Paths.root,'],
  ]
  for (const [path, snippet] of inline)
    if (!codeOfUnit(byPath.get(path)).includes(snippet))
      found.push(`field:${short(path)}:${snippet}`)
  // Nobody falls back on the bindings; `hasTask`, the old exports and the queue file's importers.
  for (const unit of production(units)) found.push(...contractSites(unit))
  // The public surface hands collaboration the contract type, never an instance.
  const participants = (byPath.get(PARTICIPANTS)?.text ?? '').split('\n')
  const queueLines = participants.filter(
    (line) => /reviewMutationQueue|TaskReviewMutationQueue/.test(line) && !line.startsWith('//'),
  )
  if (
    queueLines.join('\n') !==
    "export type { TaskReviewMutationQueue } from '../application/ports/taskReviewMutationQueue'"
  )
    found.push('public:' + queueLines.join(' / '))
  // Collaboration's node lock has one source shape (RFC-711 deleted the resolver arm, which had no caller).
  const lock = byPath.get(COLLAB_LOCK)?.text ?? ''
  if (/'findTaskId'\s+in\b/.test(lock) || /\|\s*\(?\s*ReviewMutationScopeResolver/.test(lock))
    found.push('lock:resolver-arm')
  return found.sort()
}

/** The factories whose construction counts are load-bearing (design §2, N5) and the instance names the anchors pin. */
const FACTORIES: readonly string[] = [
  QUEUE_FACTORY,
  BUILDS_FACTORY,
  PORT_FACTORY,
  'composeLocalTaskRunSelection',
]
/** Each factory's one plain re-export (its owner's composition surface); the others have none. */
const FACTORY_RE_EXPORTS: ReadonlyMap<string, string> = new Map([
  [QUEUE_FACTORY, TE_COMPOSITION],
  [BUILDS_FACTORY, SCRIPT_FAMILY_COMPOSITION],
])
const INSTANCE_NAMES: readonly string[] = [
  'reviewMutationQueue',
  'scriptDepsBuilds',
  'driverLifecycle',
]
/** Where production declares a variable or parameter with an instance's name (`<file>:<enclosing>:<name>`). */
const INSTANCE_DECLARATIONS: readonly string[] = [
  `${short(CLOSURE)}:composeCrossContextClosure:reviewMutationQueue`,
  `${short(CLOSURE)}:composeTaskExecutionParticipantBindings:reviewMutationQueue`,
  `${short(BUNDLE)}:composeDaemonTaskExecutionModules:reviewMutationQueue`,
  `${short(SOURCE_TERMINATION)}:createTaskSourceTerminationParticipant:reviewMutationQueue`,
  `${short(STANDALONE)}:standaloneSelections:scriptDepsBuilds`,
  `${short(SCRIPT_FAMILY_COMPOSITION)}:composeLocalTaskScriptRunFamily:scriptDepsBuilds`,
  `${short(SCRIPT_FAMILY)}:createLocalTaskScriptRunFamily:scriptDepsBuilds`,
  `${short(PROVIDER_RUNTIME)}:composeTaskExecutionProviderRuntime:driverLifecycle`,
].sort()
/** The functions the heartbeat table is handed to (each pinned in ④). */
const TABLE_TAKERS: readonly string[] = [
  'attachTaskDriver',
  'startOwnerHeartbeat',
  'releaseDependencies',
]

/**
 * ⑦ The counts (②), the anchors (③) and the scans (④ stop callers, ⑤ fallbacks and `hasTask` receivers) match names. A
 * factory imported or re-exported under another name, or kept in a variable, constructs without being counted; an
 * instance bound to another name (or destructured into one) is stopped, fallen back on or asked `hasTask` without being
 * seen; a variable with an instance's name declared elsewhere shadows the instance behind an unchanged anchor; the heartbeat
 * table handed under another name is read or cleared without being an access. (RFC-710's implementation gate found the
 * same gap in its guard.)
 */
const aliasSites = scanOncePerUnit((unit) => {
  const found: string[] = []
  const declarations: string[] = []
  const at = (node: ts.Node) => `${short(unit.path)}:${enclosingName(node) ?? '<module>'}`
  walk(unit.source, (node) => {
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const original = (node.propertyName ?? node.name).text
      if (FACTORIES.includes(original) && node.propertyName !== undefined)
        found.push(`renamed:${short(unit.path)}:${original}`)
      if (
        ts.isExportSpecifier(node) &&
        FACTORIES.includes(original) &&
        FACTORY_RE_EXPORTS.get(original) !== unit.path
      )
        found.push(`re-export:${short(unit.path)}:${original}`)
    }
    if (ts.isIdentifier(node) && FACTORIES.includes(node.text)) {
      const parent = node.parent
      const called =
        (ts.isCallExpression(parent) && parent.expression === node) ||
        (ts.isPropertyAccessExpression(parent) &&
          parent.name === node &&
          ts.isCallExpression(parent.parent) &&
          parent.parent.expression === parent)
      const declared = ts.isFunctionDeclaration(parent) && parent.name === node
      const specifier = ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)
      if (!called && !declared && !specifier) found.push(`value:${at(node)}:${node.text}`)
    }
    if (ts.isBindingElement(node)) {
      const property =
        node.propertyName !== undefined
          ? flat(node.propertyName.getText(unit.source))
          : ts.isIdentifier(node.name)
            ? node.name.text
            : ''
      const local = ts.isIdentifier(node.name) ? node.name.text : ''
      if (property === 'hasTask' || (INSTANCE_NAMES.includes(property) && local !== property))
        found.push(`binding:${at(node)}:${property}->${local}`)
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initializer = flat(node.initializer.getText(unit.source))
      for (const name of INSTANCE_NAMES)
        if ((initializer === name || initializer.endsWith('.' + name)) && node.name.text !== name)
          found.push(`alias:${at(node)}:${node.name.text}=${name}`)
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      ['hasTask', 'stop', ...INSTANCE_NAMES].includes(node.argumentExpression.text)
    )
      found.push(`element:${at(node)}:${node.argumentExpression.text}`)
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
      ts.isIdentifier(node.name) &&
      INSTANCE_NAMES.includes(node.name.text)
    )
      declarations.push(`${at(node)}:${node.name.text}`)
  })
  return { found, declarations }
})
function aliasFindings(units: readonly SourceUnit[]): string[] {
  const found: string[] = []
  const declarations: string[] = []
  for (const unit of production(units)) {
    const sites = aliasSites(unit)
    found.push(...sites.found)
    declarations.push(...sites.declarations)
  }
  if (declarations.sort().join('|') !== INSTANCE_DECLARATIONS.join('|'))
    found.push('declarations:' + declarations.join('|'))
  const lifecycle = unitMap(units).get(LIFECYCLE)
  if (lifecycle !== undefined)
    walk(lifecycle.source, (node) => {
      if (!ts.isIdentifier(node) || node.text !== 'ownerHeartbeatTimers') return
      const parent = node.parent
      const declaration =
        (ts.isParameter(parent) || ts.isVariableDeclaration(parent)) && parent.name === node
      const receiver = ts.isPropertyAccessExpression(parent) && parent.expression === node
      const handed =
        ts.isCallExpression(parent) &&
        parent.arguments.some((argument) => argument === node) &&
        TABLE_TAKERS.includes(flat(parent.expression.getText(lifecycle.source)))
      if (!declaration && !receiver && !handed)
        found.push(`table:${enclosingName(node) ?? '<module>'}:${ts.SyntaxKind[parent.kind]}`)
    })
  return found.sort()
}

const UNITS = backendUnits(REPO)

describe('RFC-711 — task-execution runtime state lives in its instances (live corpus)', () => {
  test(
    'the corpus is there and every lock holds',
    () => {
      expect(UNITS.length).toBeGreaterThanOrEqual(3000)
      for (const path of [...STATE_FILES, BUNDLE, STANDALONE, PROVIDER_RUNTIME, COLLAB_LOCK])
        expect(
          UNITS.some((unit) => unit.path === path),
          path,
        ).toBe(true)
      expect(censusFindings(UNITS)).toEqual([])
      expect(stateFindings(UNITS)).toEqual([])
      expect(constructionFindings(UNITS)).toEqual([])
      expect(handoffFindings(UNITS)).toEqual([])
      expect(heartbeatFindings(UNITS)).toEqual([])
      expect(contractFindings(UNITS)).toEqual([])
      expect(aliasFindings(UNITS)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

describe('RFC-711 — negative controls (the real sources, mutated)', () => {
  const real = unitMap(UNITS)
  /** The corpus with `path` rewritten (`from` must occur in the real source). */
  const edited = (path: string, from: string, to: string): SourceUnit[] => {
    const unit = real.get(path)!
    expect(unit.text.includes(from), `${path} contains ${from}`).toBe(true)
    return UNITS.map((u) => (u.path === path ? sourceUnit(path, unit.text.replace(from, to)) : u))
  }
  const added = (path: string, text: string): SourceUnit[] => [...UNITS, sourceUnit(path, text)]

  test('① a module-level holder, a hoisted table, an old export or a frozen value is caught', () => {
    // A module-level queue built through the factory and used by the attach.
    expect(
      stateFindings(
        edited(
          LIFECYCLE,
          "const DRIVER_ATTACHABLE_STATUSES: ReadonlySet<TaskStatus> = new Set(['pending', 'running'])",
          "const DRIVER_ATTACHABLE_STATUSES: ReadonlySet<TaskStatus> = new Set(['pending', 'running'])\nconst heldTimers = new Map<string, IntervalTimer>()",
        ),
      ),
    ).toContain(`top-level:${short(LIFECYCLE)}:heldTimers`)
    // The heartbeat table back at module level (the port reads it).
    const hoisted = edited(
      LIFECYCLE,
      '  const ownerHeartbeatTimers: OwnerHeartbeatTimers = new Map<string, IntervalTimer>()\n',
      '',
    ).map((u) =>
      u.path === LIFECYCLE
        ? sourceUnit(
            LIFECYCLE,
            u.text.replace(
              'type OwnerHeartbeatTimers = Map<string, IntervalTimer>\n',
              'type OwnerHeartbeatTimers = Map<string, IntervalTimer>\nconst ownerHeartbeatTimers: OwnerHeartbeatTimers = new Map<string, IntervalTimer>()\n',
            ),
          )
        : u,
    )
    const findings = stateFindings(hoisted)
    expect(findings).toContain(`top-level:${short(LIFECYCLE)}:ownerHeartbeatTimers`)
    expect(findings).toContain(`owned:${short(LIFECYCLE)}:ownerHeartbeatTimers@<module>`)
    expect(heartbeatFindings(hoisted)).toContain('port:table')
    // The queue's tails at module level.
    expect(
      stateFindings(
        edited(QUEUE, '  const taskTails = new Map<string, Promise<void>>()\n', '').map((u) =>
          u.path === QUEUE
            ? sourceUnit(
                QUEUE,
                u.text.replace(
                  '/** The application',
                  'const taskTails = new Map<string, Promise<void>>()\n/** The application',
                ),
              )
            : u,
        ),
      ),
    ).toContain(`owned:${short(QUEUE)}:taskTails@<module>`)
    // The in-flight builds at module level.
    const moduleBuilds = edited(
      BUILDS,
      'export interface EnsureDepsInput {',
      'const inFlightHeld: ScriptDepsBuilds = new Map()\nexport function share(): ScriptDepsBuilds { return inFlightHeld }\nexport interface EnsureDepsInput {',
    )
    const buildFindings = stateFindings(moduleBuilds)
    expect(buildFindings).toContain(`top-level:${short(BUILDS)}:inFlightHeld`)
    expect(buildFindings.some((f) => f.startsWith(`exports:${short(BUILDS)}:`))).toBe(true)
    // HEAD's test hook back as an export; a frozen queue; a factory returning a shared table.
    expect(
      stateFindings(
        edited(
          QUEUE,
          '/** RFC-711: one per application',
          'export function __hasTaskReviewMutationQueueForTesting(): boolean { return false }\n/** RFC-711: one per application',
        ),
      ).some((f) => f.startsWith(`exports:${short(QUEUE)}:`)),
    ).toBe(true)
    expect(
      stateFindings(
        edited(QUEUE, '  return {\n    serialize:', '  return Object.freeze({\n    serialize:'),
      ),
    ).toEqual(expect.arrayContaining([`frozen:${short(QUEUE)}`, 'queue:shape']))
    expect(
      stateFindings(
        edited(
          BUILDS,
          '  return new Map<string, Promise<ScriptDepsEnv>>()',
          '  return sharedBuilds',
        ),
      ),
    ).toContain('builds:shape')
  }, 60_000)

  test('② a construction moved, added, hoisted or handed elsewhere is caught', () => {
    // The worker graph using the daemon's queue shape (no own construction) → one site fewer.
    expect(
      constructionFindings(
        edited(
          WORKER_GRAPH,
          '    createTaskReviewMutationQueue(),\n    // RFC-725',
          '    sharedQueue,\n    // RFC-725',
        ),
      ).some((f) => f.startsWith(`calls:${QUEUE_FACTORY}:`)),
    ).toBe(true)
    // A construction hoisted to module scope in a bootstrap file (the census skips bootstrap files).
    const hoisted = edited(
      STANDALONE,
      '  const scriptDepsBuilds = createScriptDepsBuilds()\n',
      '',
    ).map((u) =>
      u.path === STANDALONE
        ? sourceUnit(
            STANDALONE,
            u.text.replace(
              'export function standaloneSelections(',
              'const scriptDepsBuilds = createScriptDepsBuilds()\nexport function standaloneSelections(',
            ),
          )
        : u,
    )
    expect(constructionFindings(hoisted)).toContain(
      `calls:${BUILDS_FACTORY}:${short(STANDALONE)}:<module>:const scriptDepsBuilds|${short(TASK_IMAGE)}:executeTaskImageExecutionOperation:arg ensureScriptDepsEnv#0`,
    )
    // The bundle's queue built twice (one consumer handed a fresh queue).
    expect(
      constructionFindings(
        edited(
          BUNDLE,
          '      executionPermits,\n      reviewMutationQueue,\n      childTaskBudget,',
          '      executionPermits,\n      reviewMutationQueue: createTaskReviewMutationQueue(),\n      childTaskBudget,',
        ),
      ).some((f) => f.startsWith(`calls:${QUEUE_FACTORY}:`)),
    ).toBe(true)
    // The bundle's queue moved away from the permit registry.
    const moved = edited(
      BUNDLE,
      '  const reviewMutationQueue = createTaskReviewMutationQueue()\n',
      '',
    ).map((u) =>
      u.path === BUNDLE
        ? sourceUnit(
            BUNDLE,
            u.text.replace(
              "  const log = createLogger('task')\n",
              "  const log = createLogger('task')\n  const reviewMutationQueue = createTaskReviewMutationQueue()\n",
            ),
          )
        : u,
    )
    expect(constructionFindings(moved)).toEqual(['bundle:next-to-permits'])
    // The script builds per drive: the run selection builds a table for each family instead of using the profile's.
    expect(
      constructionFindings(
        edited(
          RUN_SELECTION,
          'composeLocalTaskScriptRunFamily(input.scriptDepsBuilds, request)',
          'composeLocalTaskScriptRunFamily(createScriptDepsBuilds(), request)',
        ),
      ).some((f) => f.startsWith(`calls:${BUILDS_FACTORY}:`)),
    ).toBe(true)
    // The script builds per application (the bundle builds a table and hands it to its runs) and the profile's const
    // not handed to the run selection.
    expect(
      constructionFindings(
        edited(
          STANDALONE,
          '      scriptDepsBuilds,\n    }),',
          '      scriptDepsBuilds: createScriptDepsBuilds(),\n    }),',
        ),
      ),
    ).toEqual(expect.arrayContaining(['standalone:handed:0']))
    // The task image reusing a module-level table instead of one per command.
    expect(
      constructionFindings(
        edited(
          TASK_IMAGE,
          '      return ensureScriptDepsEnv(createScriptDepsBuilds(), {',
          '      return ensureScriptDepsEnv(imageBuilds, {',
        ),
      ).some((f) => f.startsWith(`calls:${BUILDS_FACTORY}:`)),
    ).toBe(true)
    // A second driver lifecycle port in production.
    expect(
      constructionFindings(
        added(
          SRC + 'modules/task-execution/composition/extraPort.ts',
          "import { createTaskDriverLifecyclePort } from '../infrastructure/taskDriverLifecycle'\nexport function extra(deps: never) { return createTaskDriverLifecyclePort(deps) }\n",
        ),
      ).some((f) => f.startsWith(`calls:${PORT_FACTORY}:`)),
    ).toBe(true)
    // A production file importing the factory from the infrastructure file directly.
    expect(
      constructionFindings(
        added(
          SRC + 'bootstrap/extraQueue.ts',
          "import { createTaskReviewMutationQueue } from '@/modules/task-execution/infrastructure/reviewMutationQueue'\nexport const q = (): unknown => createTaskReviewMutationQueue\n",
        ),
      ).some((f) => f.startsWith(`importers:${QUEUE_FACTORY}:`)),
    ).toBe(true)
  }, 60_000)

  test('③ a consumer handed another queue, or a hand-off dropped, is caught', () => {
    expect(
      handoffFindings(
        edited(
          HTTP,
          '    taskExecutionProvider.reviewMutationQueue,\n    input.selections.workspaceGitOperations,\n  )',
          '    createTaskReviewMutationQueue(),\n    input.selections.workspaceGitOperations,\n  )',
        ),
      ).some((f) => f.startsWith(`handoff:${short(HTTP)}:`)),
    ).toBe(true)
    expect(
      handoffFindings(
        edited(
          SESSION,
          '    runtime.taskExecutionModules.reviewMutationQueue,\n    input.workspaceGitOperations,\n  )',
          '    runtime.taskExecutionModules.reviewMutationQueue ?? createTaskReviewMutationQueue(),\n    input.workspaceGitOperations,\n  )',
        ),
      ).some((f) => f.startsWith(`handoff:${short(SESSION)}:`)),
    ).toBe(true)
    expect(
      handoffFindings(
        edited(
          APPLICATION,
          'reviewMutationQueue: taskExecutionProvider.reviewMutationQueue,',
          'reviewMutationQueue: otherQueue,',
        ),
      ),
    ).toEqual([
      `handoff:${short(APPLICATION)}:${'reviewMutationQueue:taskExecutionProvider.reviewMutationQueue,'.slice(0, 60)}:0`,
    ])
    expect(
      handoffFindings(
        edited(
          CANCEL_STORE,
          'slots: { reserve: input.reviewMutationQueue.reserve },',
          'slots: { reserve: (taskId) => input.reviewMutationQueue.reserve(taskId) },',
        ),
      ).some((f) => f.startsWith(`handoff:${short(CANCEL_STORE)}:`)),
    ).toBe(true)
    expect(
      handoffFindings(
        edited(
          RUNTIME_PARTICIPANTS,
          '      reviewMutationQueue: input.reviewMutationQueue,\n      workspaceGitOperations: input.workspaceGitOperations,\n    }),',
          '      reviewMutationQueue: freshQueue,\n      workspaceGitOperations: input.workspaceGitOperations,\n    }),',
        ),
      ).some((f) => f.startsWith(`handoff:${short(RUNTIME_PARTICIPANTS)}:`)),
    ).toBe(true)
    expect(
      handoffFindings(
        edited(
          DISPATCH_STORE,
          'createTaskReviewMutationLock(input.taskExecutionParticipants.reviewMutationQueue)',
          'createTaskReviewMutationLock(otherQueue)',
        ),
      ).some((f) => f.startsWith(`handoff:${short(DISPATCH_STORE)}:`)),
    ).toBe(true)
  }, 60_000)

  test('④ a heartbeat left running, or a stop not registered, is caught', () => {
    expect(
      heartbeatFindings(
        edited(
          LIFECYCLE,
          '      timer?.stop()\n      ownerHeartbeatTimers.delete(tokenKey)',
          '      ownerHeartbeatTimers.delete(tokenKey)',
        ),
      ),
    ).toEqual(expect.arrayContaining(['heartbeat:release']))
    expect(
      heartbeatFindings(
        edited(
          LIFECYCLE,
          '      for (const timer of ownerHeartbeatTimers.values()) timer.stop()\n',
          '',
        ),
      ),
    ).toEqual(expect.arrayContaining(['port:table']))
    expect(
      heartbeatFindings(
        edited(
          PROVIDER_RUNTIME,
          "    // RFC-711: the port's owner heartbeats end with the background's terminal stop / close (after the drivers drained).\n    driverLifecycle,\n  })",
          '    driverLifecycle: { stop: () => undefined },\n  })',
        ),
      ),
    ).toEqual(['stop:registered'])
    expect(
      heartbeatFindings(
        edited(
          PROVIDER_BACKGROUND,
          '      await control.stop()\n      runtime.driverLifecycle.stop()',
          '      runtime.driverLifecycle.stop()\n      await control.stop()',
        ),
      ),
    ).toEqual(['stop:after-drain'])
    expect(
      heartbeatFindings(
        edited(
          PROVIDER_BACKGROUND,
          '      const drained = await control.close(reason)\n      runtime.driverLifecycle.stop()\n      return drained',
          '      return await control.close(reason)',
        ),
      ),
    ).toEqual(['stop:after-drain', `stop:callers:${short(PROVIDER_BACKGROUND)}:stop`])
    // A production caller of the port's stop other than the background's terminal stop / close.
    expect(
      heartbeatFindings(
        edited(
          BUNDLE,
          '    cancelTask: (taskId: string) =>',
          '    stopHeartbeats: () => provider.driverLifecycle.stop(),\n    cancelTask: (taskId: string) =>',
        ),
      ).some((f) => f.startsWith('stop:callers:')),
    ).toBe(true)
    // Another reader of the table (e.g. a size probe) is an access the guard does not know.
    expect(
      heartbeatFindings(
        edited(
          LIFECYCLE,
          '    // RFC-711: the body of the removed',
          '    size: () => ownerHeartbeatTimers.size,\n    // RFC-711: the body of the removed',
        ),
      ).some((f) => f.startsWith('heartbeat:accesses:')),
    ).toBe(true)
  }, 60_000)

  test('⑤ an optional field, a fallback, a production `hasTask`, an instance export or the resolver arm is caught', () => {
    expect(
      contractFindings(
        edited(
          SOURCE_TERMINATION,
          "  readonly reviewMutationQueue: Pick<TaskReviewMutationQueueInstance, 'run'>",
          "  readonly reviewMutationQueue?: Pick<TaskReviewMutationQueueInstance, 'run'>",
        ),
      ),
    ).toContain('optional:TaskSourceTerminationParticipantInput.reviewMutationQueue')
    expect(
      contractFindings(
        edited(
          ENGINE_APPLICATION,
          'run: (fn) => opts.reviewMutationQueue.run(opts.taskId, fn),',
          'run: (fn) => opts.reviewMutationQueue?.run(opts.taskId, fn),',
        ),
      ).some((f) => f.startsWith(`fallback:${short(ENGINE_APPLICATION)}:`)),
    ).toBe(true)
    expect(
      contractFindings(
        edited(
          RUN_SELECTION,
          'composeLocalTaskScriptRunFamily(input.scriptDepsBuilds, request)',
          'composeLocalTaskScriptRunFamily(input.scriptDepsBuilds ?? new Map(), request)',
        ),
      ).some((f) => f.startsWith(`fallback:${short(RUN_SELECTION)}:`)),
    ).toBe(true)
    expect(
      contractFindings(
        edited(
          BUNDLE,
          '    isTaskActive: (taskId: string) => provider.executionModule.runtimeRegistry.hasTask(taskId),',
          '    isTaskActive: (taskId: string) => reviewMutationQueue.hasTask(taskId),',
        ),
      ),
    ).toContain(`hasTask:${short(BUNDLE)}:reviewMutationQueue.hasTask`)
    expect(
      contractFindings(
        edited(
          PARTICIPANTS,
          "export type { TaskReviewMutationQueue } from '../application/ports/taskReviewMutationQueue'",
          "export type { TaskReviewMutationQueue } from '../application/ports/taskReviewMutationQueue'\nexport { createTaskReviewMutationQueue as taskReviewMutationQueue } from '../infrastructure/reviewMutationQueue'",
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        `removed:${short(PARTICIPANTS)}:taskReviewMutationQueue`,
        expect.stringMatching(/^public:/),
      ]),
    )
    expect(
      contractFindings(
        added(
          SRC + 'modules/task-execution/infrastructure/extraLock.ts',
          "import { withTaskReviewMutationLock } from './reviewMutationQueue'\nexport const x = withTaskReviewMutationLock\n",
        ),
      ),
    ).toContain(
      'queue-import:modules/task-execution/infrastructure/extraLock.ts:withTaskReviewMutationLock',
    )
    expect(
      contractFindings(
        edited(
          COLLAB_LOCK,
          '  source: {\n    readonly db:',
          '  source:\n    | ReviewMutationScopeResolver\n    | {\n    readonly db:',
        ),
      ),
    ).toContain('lock:resolver-arm')
  }, 60_000)

  test('① forged sources: the census names a table another file writes and one its own functions write', () => {
    expect(
      censusFindings([
        sourceUnit(
          LIFECYCLE,
          'export const heartbeats = new Map<string, unknown>()\nexport const statuses: ReadonlySet<string> = new Set([])\n',
        ),
        sourceUnit(
          TE + 'composition/heartbeats.ts',
          "import { heartbeats } from '../infrastructure/taskDriverLifecycle'\nexport function forget(): void {\n  heartbeats.clear()\n}\n",
        ),
        sourceUnit(
          BUILDS,
          'const inFlight = new Map<string, Promise<unknown>>()\nexport function begin(hash: string, build: Promise<unknown>): void {\n  inFlight.set(hash, build)\n}\n',
        ),
      ]),
    ).toEqual([
      `census:${short(BUILDS)}#begin#exported-state-mutator`,
      `census:${short(BUILDS)}#inFlight#module-instance`,
      `census:${short(LIFECYCLE)}#heartbeats#exported-mutable-instance`,
    ])
  })

  test('⑥ forged sources: module state, old exports and a construction at module scope are judged', () => {
    expect(
      stateFindings([
        sourceUnit(
          QUEUE,
          'const taskTails = new Map<string, Promise<void>>()\nexport function createTaskReviewMutationQueue() {\n  return Object.freeze({ hasTask: (taskId: string) => taskTails.has(taskId) })\n}\n',
        ),
        sourceUnit(
          LIFECYCLE,
          'const ownerHeartbeatTimers = new Map<string, unknown>()\nexport function clearTaskDriverLifecycleForTesting(): void {\n  ownerHeartbeatTimers.clear()\n}\n',
        ),
        sourceUnit(
          BUILDS,
          'const inFlight = new Map<string, Promise<unknown>>()\nexport async function ensureScriptDepsEnv(input: { hash: string }) {\n  return await inFlight.get(input.hash)\n}\n',
        ),
      ]),
    ).toEqual(
      expect.arrayContaining([
        `top-level:${short(QUEUE)}:taskTails`,
        `owned:${short(QUEUE)}:taskTails@<module>`,
        `frozen:${short(QUEUE)}`,
        `top-level:${short(LIFECYCLE)}:ownerHeartbeatTimers`,
        `exports:${short(LIFECYCLE)}:clearTaskDriverLifecycleForTesting`,
        `top-level:${short(BUILDS)}:inFlight`,
        'queue:shape',
        'builds:shape',
        'builds:ensure',
      ]),
    )
    expect(
      constructionFindings([
        sourceUnit(
          STANDALONE,
          "import { createScriptDepsBuilds } from '@/modules/task-execution/composition/localTaskScriptRunFamily'\nconst scriptDepsBuilds = createScriptDepsBuilds()\nexport function standaloneSelections() {\n  return { taskRunSelection: composeLocalTaskRunSelection({ scriptDepsBuilds }) }\n}\n",
        ),
      ]),
    ).toContain(`calls:${BUILDS_FACTORY}:${short(STANDALONE)}:<module>:const scriptDepsBuilds`)
  })

  test('⑦ a renamed factory, an aliased instance, a shadowing table or an aliased heartbeat table is caught', () => {
    // M19 behind an unchanged anchor: a re-export under another name builds a fresh queue for every drive's options.
    const reExported = [
      ...edited(
        RUNTIME_PARTICIPANTS,
        '          workspaceExcludeProfiles: input.workspaceExcludeProfilesFor(driveOptions),\n        },',
        '          workspaceExcludeProfiles: input.workspaceExcludeProfilesFor(driveOptions),\n          reviewMutationQueue: createQueue(),\n        },',
      ),
      sourceUnit(
        TE + 'infrastructure/queueAlias.ts',
        "export { createTaskReviewMutationQueue as createQueue } from './reviewMutationQueue'\n",
      ),
    ]
    expect(constructionFindings(reExported)).toEqual([])
    expect(handoffFindings(reExported)).toEqual([])
    expect(aliasFindings(reExported)).toEqual([
      're-export:modules/task-execution/infrastructure/queueAlias.ts:createTaskReviewMutationQueue',
      'renamed:modules/task-execution/infrastructure/queueAlias.ts:createTaskReviewMutationQueue',
    ])
    // A bootstrap file importing the factory under another name gives collaboration's routes their own queue.
    const renamedImport = edited(
      HTTP,
      "import { composeTaskExecutionParticipantBindings } from './crossContextClosure'",
      "import { composeTaskExecutionParticipantBindings } from './crossContextClosure'\nimport { createTaskReviewMutationQueue as createQueue } from '@/modules/task-execution/composition'\nexport const routesQueue = (): unknown => createQueue()",
    )
    expect(constructionFindings(renamedImport)).toEqual([])
    expect(aliasFindings(renamedImport)).toEqual([`renamed:${short(HTTP)}:${QUEUE_FACTORY}`])
    // The factory kept in a variable.
    expect(
      aliasFindings(
        edited(
          BUNDLE,
          '  const reviewMutationQueue = createTaskReviewMutationQueue()\n',
          '  const make = createTaskReviewMutationQueue\n  const reviewMutationQueue = make()\n',
        ),
      ),
    ).toContain(`value:${short(BUNDLE)}:composeDaemonTaskExecutionModules:${QUEUE_FACTORY}`)
    // A port stop through a local alias (the provider-switch pause stopping the heartbeats before the drain).
    const aliasedStop = edited(
      PROVIDER_BACKGROUND,
      '    pause: control.pause,\n',
      "    async pause(reason?: 'provider-switch' | 'daemon-shutdown') {\n      const heartbeats = runtime.driverLifecycle\n      heartbeats.stop()\n      await control.pause(reason)\n    },\n",
    )
    expect(heartbeatFindings(aliasedStop)).toEqual([])
    expect(aliasFindings(aliasedStop)).toEqual([
      `alias:${short(PROVIDER_BACKGROUND)}:pause:heartbeats=driverLifecycle`,
    ])
    // `hasTask` from production through a destructured rename, and an element access.
    const destructured = edited(
      BUNDLE,
      '    isTaskActive: (taskId: string) => provider.executionModule.runtimeRegistry.hasTask(taskId),',
      "    isTaskActive: (taskId: string) => {\n      const { hasTask: queued } = reviewMutationQueue\n      return provider.executionModule.runtimeRegistry.hasTask(taskId) || queued(taskId) || reviewMutationQueue['hasTask'](taskId)\n    },",
    )
    expect(contractFindings(destructured)).toEqual([])
    expect(aliasFindings(destructured)).toEqual([
      `binding:${short(BUNDLE)}:isTaskActive:hasTask->queued`,
      `element:${short(BUNDLE)}:isTaskActive:hasTask`,
    ])
    // The family shadows the profile's builds with a table of its own behind the unchanged anchor.
    const shadowed = edited(
      SCRIPT_FAMILY,
      '      const resolved = await ensureScriptDepsEnv(scriptDepsBuilds, {',
      '      const scriptDepsBuilds: ScriptDepsBuilds = new Map()\n      const resolved = await ensureScriptDepsEnv(scriptDepsBuilds, {',
    )
    expect(handoffFindings(shadowed)).toEqual([])
    expect(aliasFindings(shadowed)).toEqual([
      expect.stringMatching(
        /^declarations:.*taskScriptRunFamily\.ts:ensureDependencies:scriptDepsBuilds/,
      ),
    ])
    // The heartbeat table cleared through a local alias on each attach (earlier timers forgotten, never stopped).
    const aliasedTable = edited(
      LIFECYCLE,
      '    startOwnerHeartbeat(\n      ownerHeartbeatTimers,\n',
      '    const timers = ownerHeartbeatTimers\n    timers.clear()\n    startOwnerHeartbeat(\n      ownerHeartbeatTimers,\n',
    )
    expect(heartbeatFindings(aliasedTable)).toEqual([])
    expect(aliasFindings(aliasedTable)).toEqual(['table:attachTaskDriver:VariableDeclaration'])
  }, 60_000)
})
