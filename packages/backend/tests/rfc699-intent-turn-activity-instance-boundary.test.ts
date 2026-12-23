// RFC-699 — intent's turn activity is the application's, its apply lock the apply engine's (RFC-294 S20, third family:
// intent).
//
// Why this guard exists: `application/turnEngine.ts` held the two runtime slots of every intent turn (`intentSem`, a
// `Semaphore(2)`) and the abort controller of each session's running turn (`liveTurnAborts`) at module scope, and
// `infrastructure/intentApplyEngine.ts` held the per-session apply lock there too, so every application of one process
// shared them — the SQLite test pool composes many applications per process, and during an RFC-349 provider switch the
// source's orphaned turns held the candidate's slots and answered its cancels. RFC-699 turns the turn state into a
// factory built once per application in `composeDaemonIntentModules` and handed, as the required `turnActivity`, to the
// routes and the dispatcher; the apply lock moves into `createIntentApplyEngine`'s body. Locks:
// ① neither file holds module state (the singleton census's judgement, plus no top-level `let`, collection, instance or
//    value besides the two prompt constants); the factory returns a plain object literal (a frozen one would hide a
//    module-level holder from the census) with exactly the four methods, building the `Semaphore(2)` and the map in its
//    body; production names none of the removed exports again, and the old names live only inside their new owners;
// ② one construction: `createIntentTurnActivity()` is called once in production, as `const turnActivity` inside
//    `composeDaemonIntentModules` (the census skips bootstrap files, so a module-scope construction there would pass it),
//    taken from intent's `composition/dispatch.ts`, which re-exports the factory itself in one plain line (no memoizing
//    wrapper); `createAtomicApplyLock()` is called in intent only inside the engine's body, and production builds one
//    engine per application (`composeIntentApplyOperations` once, in the bundle);
// ③ the same binding reaches every consumer: bundle → dispatch dependencies and route dependencies (shorthand, no other
//    value) → the queued-resumption job spreads the dispatch dependencies → the dispatcher's run, its start-failure
//    settle and its follow-up launches; routes → the one `launchReservedIntentTurn` (RFC-713) in `fireTurn` and both cancels; the turn
//    engine takes its slot, registers, and drops the controller at the three places of HEAD (two unconditional, the
//    `finally` one only while it is still that controller), in HEAD's statement order; every layer's field is required;
// ④ two activities share nothing and each keeps HEAD's semantics (a FIFO cap of 2, abort, the conditional drop);
// ⑤ negative controls feed a forged corpus and variants of the real sources.
// The behaviour of two composed applications on one database (both engines) is in
// `rfc699-intent-turns-two-applications.test.ts`.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { createIntentTurnActivity } from '@/modules/intent/application/turnEngine'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const INTENT = SRC + 'modules/intent/'
const TURN_ENGINE = INTENT + 'application/turnEngine.ts'
const DISPATCHER = INTENT + 'application/dispatcher.ts'
const ROUTES = INTENT + 'inbound/http/intentSessionRoutes.ts'
const DISPATCH_COMPOSITION = INTENT + 'composition/dispatch.ts'
const APPLY_COMPOSITION = INTENT + 'composition/apply.ts'
const APPLY_ENGINE = INTENT + 'infrastructure/intentApplyEngine.ts'
const BUNDLE = SRC + 'bootstrap/daemonModules/intent.ts'
const BINDING = 'turnActivity'
const FACTORY = 'createIntentTurnActivity'
const BUNDLE_FUNCTION = 'composeDaemonIntentModules'
const ENGINE_FUNCTION = 'createIntentApplyEngine'
/** The exports RFC-699 removed; production must not name them again. */
const REMOVED = [
  'abortIntentTurn',
  '__intentApplyLockCountForTests',
  '__withSessionApplyLockForTests',
]
/** Former module-level names that now live only inside their owner's body. */
const OWNED: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['intentSem', [TURN_ENGINE, FACTORY]],
  ['liveTurnAborts', [TURN_ENGINE, FACTORY]],
  ['applyLock', [APPLY_ENGINE, ENGINE_FUNCTION]],
])
/** Module-level values allowed in the two files (immutable prompt text). */
const ALLOWED_VALUES: Readonly<Record<string, readonly string[]>> = {
  [TURN_ENGINE]: ['INTENT_BUILDER_AGENT_NAME', 'INTENT_BUILDER_SYSTEM_PROMPT'],
  [APPLY_ENGINE]: [],
}
const METHODS = ['abort', 'acquireRunSlot', 'register', 'unregister']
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
/** The `const name = …` a node sits in (innermost). */
const enclosingVariable = (node: ts.Node, source: ts.SourceFile): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isVariableDeclaration(at)) return at.name.getText(source)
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
/** The statement a node belongs to, and its siblings. */
const statementOf = (node: ts.Node): ts.Statement | null => {
  for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent)
    if (at.parent !== undefined && ts.isBlock(at.parent)) return at as ts.Statement
  return null
}
const siblings = (statement: ts.Statement): readonly ts.Statement[] =>
  (statement.parent as ts.Block).statements
/** `block` is the `finally` of a `try` statement written directly in the named function's body. */
const topLevelFinallyOf = (block: ts.Node, fn: string): boolean => {
  const attempt = block.parent
  if (attempt === undefined || !ts.isTryStatement(attempt) || attempt.finallyBlock !== block)
    return false
  const body = attempt.parent
  return (
    ts.isBlock(body) &&
    body.parent !== undefined &&
    ts.isFunctionDeclaration(body.parent) &&
    body.parent.name?.text === fn
  )
}

interface Anchor {
  readonly id: string
  readonly file: string
  readonly count: number
  readonly match: (node: ts.Node, source: ts.SourceFile) => boolean
}
/** A call `receiver.method(args…)` (exact argument text) inside the named function. */
const methodCall =
  (receiver: string, method: string, args: readonly string[], inside: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    flat(node.expression.expression.getText(source)) === receiver &&
    node.expression.name.text === method &&
    node.arguments.map((argument) => flat(argument.getText(source))).join('|') ===
      args.map(flat).join('|') &&
    enclosingFunction(node) === inside
/** A call of `callee` whose arguments start with these (exact text) inside the named function. */
const callWith =
  (callee: string, args: readonly string[], inside: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    calleeName(node) === callee &&
    args.every(
      (arg, index) =>
        node.arguments[index] !== undefined &&
        flat(node.arguments[index]!.getText(source)) === flat(arg),
    ) &&
    enclosingFunction(node) === inside
/** `name: value` whose innermost enclosing call is `inside`, in the named function. */
const prop =
  (name: string, value: string, inside: string, fn: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean => {
    if (!ts.isPropertyAssignment(node) || node.name.getText(source) !== name) return false
    const call = enclosingCall(node)
    return (
      flat(node.initializer.getText(source)) === flat(value) &&
      call !== null &&
      calleeName(call) === inside &&
      enclosingFunction(node) === fn
    )
  }
/** The shorthand `turnActivity` in the object literal assigned to `const variable`, in the bundle function. */
const handedTo =
  (variable: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isShorthandPropertyAssignment(node) &&
    node.name.text === BINDING &&
    enclosingVariable(node, source) === variable &&
    enclosingFunction(node) === BUNDLE_FUNCTION
/** The statement holding the matched call comes right after / right before these statements in its block. */
const ordered =
  (
    match: (node: ts.Node, source: ts.SourceFile) => boolean,
    order: {
      readonly after?: string
      readonly before?: string
      readonly first?: boolean
      /** The statement sits in the `finally` of the function's own top-level `try` (not a nested one, not a catch). */
      readonly finallyOf?: string
      /** Some earlier statement of the same block starts with this. */
      readonly later?: string
    },
  ) =>
  (node: ts.Node, source: ts.SourceFile): boolean => {
    if (!match(node, source)) return false
    const statement = statementOf(node)
    if (statement === null) return false
    const list = siblings(statement)
    const index = list.indexOf(statement)
    if (order.first === true && index !== 0) return false
    if (order.finallyOf !== undefined && !topLevelFinallyOf(statement.parent!, order.finallyOf))
      return false
    if (
      order.later !== undefined &&
      !list
        .slice(0, index)
        .some((each) => flat(each.getText(source)).startsWith(flat(order.later!)))
    )
      return false
    if (
      order.after !== undefined &&
      (index === 0 || !flat(list[index - 1]!.getText(source)).startsWith(flat(order.after)))
    )
      return false
    if (
      order.before !== undefined &&
      (index + 1 >= list.length ||
        !flat(list[index + 1]!.getText(source)).startsWith(flat(order.before)))
    )
      return false
    return true
  }

/** Every hand-off of the application's turn activity, from its construction to each consumer (RFC-699 design §0). */
export const ANCHORS: readonly Anchor[] = [
  {
    id: 'the bundle builds it inside the bundle function',
    file: BUNDLE,
    count: 1,
    match: (node, source) =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === BINDING &&
      node.initializer !== undefined &&
      flat(node.initializer.getText(source)) === `${FACTORY}()` &&
      enclosingFunction(node) === BUNDLE_FUNCTION &&
      ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0,
  },
  { id: 'bundle → dispatch dependencies', file: BUNDLE, count: 1, match: handedTo('dispatch') },
  { id: 'bundle → route dependencies', file: BUNDLE, count: 1, match: handedTo('routes') },
  {
    id: 'bundle → the queued-resumption job spreads the dispatch dependencies',
    file: BUNDLE,
    count: 1,
    match: (node, source) =>
      ts.isCallExpression(node) &&
      calleeName(node) === 'resumeQueuedIntentWorkingSets' &&
      node.arguments[0] !== undefined &&
      ts.isObjectLiteralExpression(node.arguments[0]) &&
      node.arguments[0].properties.length > 0 &&
      ts.isSpreadAssignment(node.arguments[0].properties[0]!) &&
      flat(node.arguments[0].properties[0].expression.getText(source)) === 'dispatch' &&
      !node.arguments[0].properties.some(
        (property) => property.name !== undefined && property.name.getText(source) === BINDING,
      ) &&
      enclosingFunction(node) === BUNDLE_FUNCTION,
  },
  {
    id: 'routes: fireTurn hands the route dependencies’ instance to the dispatcher',
    file: ROUTES,
    count: 1,
    // RFC-713: the route launches through the application's work admission (`launchReservedIntentTurn`, which runs
    // `dispatchIntentTurn` with the same dependencies).
    match: prop(BINDING, `deps.${BINDING}`, 'launchReservedIntentTurn', 'fireTurn'),
  },
  {
    id: 'routes: the working-set interrupt and cancel-turn cancel through it',
    file: ROUTES,
    count: 2,
    match: callWith(
      'cancelIntentTurn',
      [`deps.${BINDING}`, 'deps.intentPersistence', 'actor'],
      'mountIntentSessionRoutes',
    ),
  },
  {
    id: 'dispatcher → the turn run',
    file: DISPATCHER,
    count: 1,
    match: prop(BINDING, `deps.${BINDING}`, 'runIntentTurn', 'dispatchIntentTurn'),
  },
  {
    id: 'dispatcher → the start-failure settle',
    file: DISPATCHER,
    count: 1,
    match: callWith(
      'settleReservedIntentTurnStartFailure',
      [`deps.${BINDING}`, 'deps.persistence'],
      'dispatchIntentTurn',
    ),
  },
  {
    id: 'turn engine: the runtime slot around the run',
    file: TURN_ENGINE,
    count: 1,
    match: ordered(methodCall(`deps.${BINDING}`, 'acquireRunSlot', [], 'runIntentTurn'), {
      before: 'let result: SystemAgentRunResult',
    }),
  },
  {
    id: 'turn engine: register right after the controller is made',
    file: TURN_ENGINE,
    count: 1,
    match: ordered(
      methodCall(`deps.${BINDING}`, 'register', ['input.sessionId', 'controller'], 'runIntentTurn'),
      // …and after the running row is minted: registered before `beginTurn`, a start failure would leave the controller
      // behind (the settle finds nothing to drop) and a later cancel would answer true without the durable fallback.
      {
        after: 'const controller = new AbortController()',
        later: 'const minted = await deps.persistence.beginTurn(',
      },
    ),
  },
  {
    id: 'turn engine: settle drops the controller between the durable settle and the finished event',
    file: TURN_ENGINE,
    count: 1,
    match: ordered(
      methodCall(`deps.${BINDING}`, 'unregister', ['input.sessionId'], 'runIntentTurn'),
      {
        after: 'const settled = await deps.persistence.settleTurn(',
        before: "deps.onSessionEvent?.({ type: 'intent.turn.finished'",
      },
    ),
  },
  {
    id: 'turn engine: the finally drops it only while it is still this controller, first',
    file: TURN_ENGINE,
    count: 1,
    match: ordered(
      methodCall(
        `deps.${BINDING}`,
        'unregister',
        ['input.sessionId', 'controller'],
        'runIntentTurn',
      ),
      { first: true, finallyOf: 'runIntentTurn' },
    ),
  },
  {
    // HEAD's short circuit: a live abort answers true at once; only a reservation no runtime holds takes the durable
    // fallback (taking both would settle the row and launch a queued successor while the aborted run still unwinds).
    id: 'turn engine: cancel aborts through the given instance and answers at once',
    file: TURN_ENGINE,
    count: 1,
    match: (node, source) =>
      methodCall(BINDING, 'abort', ['sessionId'], 'cancelIntentTurn')(node, source) &&
      ts.isIfStatement(node.parent) &&
      node.parent.expression === node &&
      flat(node.parent.thenStatement.getText(source)) === 'returntrue' &&
      ordered(() => true, { first: true })(node.parent, source),
  },
  {
    id: 'turn engine: the start-failure settle drops the controller once settled',
    file: TURN_ENGINE,
    count: 1,
    match: (node, source) =>
      methodCall(
        BINDING,
        'unregister',
        ['input.sessionId'],
        'settleReservedIntentTurnStartFailure',
      )(node, source) &&
      ts.isExpressionStatement(node.parent) &&
      ts.isIfStatement(node.parent.parent) &&
      flat(node.parent.parent.expression.getText(source)) === 'settled',
  },
  {
    id: 'apply engine: the session lock is built in the engine’s body',
    file: APPLY_ENGINE,
    count: 1,
    match: (node, source) =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === 'applyLock' &&
      node.initializer !== undefined &&
      flat(node.initializer.getText(source)) === 'createAtomicApplyLock()' &&
      enclosingFunction(node) === ENGINE_FUNCTION,
  },
  {
    id: 'apply engine: every apply runs under the session lock',
    file: APPLY_ENGINE,
    count: 1,
    match: methodCall(
      'applyLock',
      'run',
      ['request.command.sessionId', '() => applyUnlocked(request)'],
      ENGINE_FUNCTION,
    ),
  },
]

/** Each layer's field is required: a missing hand-off is a type error, not a silent fresh instance. */
const REQUIRED_FIELDS: readonly (readonly [string, string])[] = [
  [TURN_ENGINE, 'RunIntentTurnDeps'],
  [DISPATCHER, 'IntentDispatchDeps'],
  [ROUTES, 'IntentSessionRouteDependencies'],
]
/** Production callers of each factory (a new caller is a second instance or a second engine). */
const ONLY_AT: Readonly<Record<string, readonly string[]>> = {
  [FACTORY]: [BUNDLE],
  composeIntentApplyOperations: [BUNDLE],
  [ENGINE_FUNCTION]: [APPLY_COMPOSITION],
  dispatchIntentTurn: [DISPATCHER, ROUTES],
  cancelIntentTurn: [ROUTES],
  settleReservedIntentTurnStartFailure: [DISPATCHER],
}
const ONCE = [FACTORY, 'composeIntentApplyOperations', ENGINE_FUNCTION]
/** The run's calls on its activity (HEAD's register, slot and two of its three drops). */
const RUN_CALLS: Readonly<Record<string, number>> = {
  acquireRunSlot: 1,
  register: 1,
  unregister: 2,
}

function moduleStateFindings(unit: SourceUnit, findings: Set<string>): void {
  for (const statement of unit.source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      const name = declaration.name.getText(unit.source)
      if ((statement.declarationList.flags & ts.NodeFlags.Let) !== 0)
        findings.add(`module-level let:${short(unit.path)}:${name}`)
      const init = declaration.initializer
      if (init !== undefined && ts.isNewExpression(init))
        findings.add(
          COLLECTIONS.has(init.expression.getText(unit.source))
            ? `module-level collection:${short(unit.path)}:${name}`
            : `module-level instance:${short(unit.path)}:${name}`,
        )
      else if (
        init !== undefined &&
        !ts.isArrowFunction(init) &&
        !(
          (ALLOWED_VALUES[unit.path] ?? []).includes(name) &&
          (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init))
        )
      )
        findings.add(`module-level value:${short(unit.path)}:${name}`)
    }
  }
  for (const entry of mutableSingletons([unit]))
    findings.add(`mutable singleton:${short(unit.path)}:${entry.symbol}#${entry.kind}`)
}

export function turnActivityFindings(units: readonly SourceUnit[]): string[] {
  const findings = new Set<string>()
  const unitOf = (path: string) => {
    const unit = units.find((candidate) => candidate.path === path)
    if (unit === undefined) findings.add('missing source: ' + path)
    return unit
  }
  // ① no module state in either file; the factory's shape.
  for (const path of [TURN_ENGINE, APPLY_ENGINE]) {
    const unit = unitOf(path)
    if (unit !== undefined) moduleStateFindings(unit, findings)
  }
  const engine = unitOf(TURN_ENGINE)
  if (engine !== undefined) {
    const factory = engine.source.statements.find(
      (statement): statement is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === FACTORY,
    )
    const returned = factory?.body?.statements.filter(ts.isReturnStatement) ?? []
    const literal = returned.length === 1 ? returned[0]!.expression : undefined
    if (literal === undefined || !ts.isObjectLiteralExpression(literal))
      findings.add('the factory does not return a plain object literal')
    else {
      const names = literal.properties.map(
        (property) => property.name?.getText(engine.source) ?? '?',
      )
      if ([...names].sort().join() !== METHODS.join())
        findings.add(`factory methods:${names.join(',')}`)
      // HEAD awaited the semaphore directly: the slot method hands back its promise, with no async wrapper adding
      // microtasks before the run starts (design gate N1, mutation M25).
      const acquire = literal.properties.find(
        (property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property) &&
          property.name.getText(engine.source) === 'acquireRunSlot',
      )
      const init = acquire?.initializer
      if (
        init === undefined ||
        !ts.isArrowFunction(init) ||
        (init.modifiers ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ||
        flat(init.body.getText(engine.source)) !== 'intentSem.acquire()'
      )
        findings.add('acquireRunSlot does not hand back the semaphore’s own promise')
    }
    const body: readonly ts.Statement[] = factory?.body?.statements ?? []
    const locals = new Map(
      body
        .filter((statement): statement is ts.VariableStatement => ts.isVariableStatement(statement))
        .flatMap((statement) => [...statement.declarationList.declarations])
        .map((declaration) => [
          declaration.name.getText(engine.source),
          flat(declaration.initializer?.getText(engine.source) ?? ''),
        ]),
    )
    if (locals.get('intentSem') !== 'newSemaphore(2)')
      findings.add(`factory: intentSem is ${locals.get('intentSem') ?? 'missing'}`)
    if (!(locals.get('liveTurnAborts') ?? '').startsWith('newMap'))
      findings.add(`factory: liveTurnAborts is ${locals.get('liveTurnAborts') ?? 'missing'}`)
  }
  // ① removed and owned names; ② construction and callers.
  const calls = new Map<string, string[]>()
  for (const unit of units) {
    if (!unit.path.startsWith(SRC)) continue
    walk(unit.source, (node) => {
      if (ts.isIdentifier(node)) {
        if (REMOVED.includes(node.text))
          findings.add(`removed name:${node.text}@${short(unit.path)}`)
        const owner = OWNED.get(node.text)
        if (
          owner !== undefined &&
          unit.path.startsWith(INTENT) &&
          (unit.path !== owner[0] || enclosingFunction(node) !== owner[1])
        )
          findings.add(`${node.text} outside ${owner[1]}@${short(unit.path)}`)
      }
      if (ts.isCallExpression(node)) {
        const name = calleeName(node)
        if (name !== null && Object.hasOwn(ONLY_AT, name))
          calls.set(name, [...(calls.get(name) ?? []), unit.path])
        if (name === 'createAtomicApplyLock' && unit.path.startsWith(INTENT)) {
          if (unit.path !== APPLY_ENGINE || enclosingFunction(node) !== ENGINE_FUNCTION)
            findings.add(`createAtomicApplyLock() outside the engine@${short(unit.path)}`)
        }
      }
    })
  }
  for (const [name, files] of Object.entries(ONLY_AT)) {
    const at = [...(calls.get(name) ?? [])].sort()
    if (at.length === 0 || at.some((file) => !files.includes(file)))
      findings.add(`${name}() called in: ${at.map(short).join(', ') || '-'}`)
  }
  for (const name of ONCE) {
    const at = calls.get(name) ?? []
    if (at.length !== 1) findings.add(`${name}() called ${at.length} times`)
  }
  const bundle = unitOf(BUNDLE)
  if (bundle !== undefined) {
    const imported = bundle.source.statements.some(
      (statement) =>
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === '@/modules/intent/composition/dispatch' &&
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
    if (!imported) findings.add('bundle: the factory is not taken from composition/dispatch')
    // Every hand-off of the binding in the bundle is one of the two anchored shorthands.
    let handoffs = 0
    walk(bundle.source, (node) => {
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === BINDING) handoffs += 1
      if (ts.isPropertyAssignment(node) && node.name.getText(bundle.source) === BINDING)
        findings.add(`bundle: ${BINDING} bound to ${flat(node.initializer.getText(bundle.source))}`)
    })
    if (handoffs !== 2) findings.add(`bundle: the instance handed ${handoffs} times`)
  }
  // The composition hands bootstrap the factory itself — one plain re-export line, no declaration of the name: a
  // memoizing wrapper there would give every application of the process one activity and pass the checks above.
  const composition = unitOf(DISPATCH_COMPOSITION)
  if (composition !== undefined) {
    const plain = composition.source.statements.filter(
      (statement) =>
        ts.isExportDeclaration(statement) &&
        flat(statement.getText(composition.source)) ===
          flat(`export { ${FACTORY} } from '../application/turnEngine'`),
    ).length
    let declared = 0
    walk(composition.source, (node) => {
      if (
        (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
        node.name !== undefined &&
        ts.isIdentifier(node.name) &&
        node.name.text === FACTORY
      )
        declared += 1
    })
    if (plain !== 1 || declared !== 0)
      findings.add('composition/dispatch: the factory is not a plain re-export of the turn engine')
  }
  // Every follow-up launch of the dispatcher reuses its own dependencies.
  const dispatcher = unitOf(DISPATCHER)
  if (dispatcher !== undefined)
    walk(dispatcher.source, (node) => {
      if (
        ts.isCallExpression(node) &&
        calleeName(node) === 'dispatchIntentTurn' &&
        flat(node.arguments[0]?.getText(dispatcher.source) ?? '') !== 'deps'
      )
        findings.add(
          `dispatcher: a launch with ${flat(node.arguments[0]?.getText(dispatcher.source) ?? '-')}`,
        )
    })
  // ③ the run touches its activity exactly at the anchored places: an extra drop (say, right after the runtime returns)
  // would leave every anchor matched and still change when a cancel finds the controller.
  if (engine !== undefined) {
    const runCalls = new Map<string, number>()
    walk(engine.source, (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        flat(node.expression.expression.getText(engine.source)) === `deps.${BINDING}` &&
        enclosingFunction(node) === 'runIntentTurn'
      )
        runCalls.set(node.expression.name.text, (runCalls.get(node.expression.name.text) ?? 0) + 1)
    })
    for (const [method, want] of Object.entries(RUN_CALLS))
      if ((runCalls.get(method) ?? 0) !== want)
        findings.add(
          `runIntentTurn: deps.${BINDING}.${method} ${runCalls.get(method) ?? 0} (want ${want})`,
        )
    for (const method of runCalls.keys())
      if (!Object.hasOwn(RUN_CALLS, method))
        findings.add(`runIntentTurn: deps.${BINDING}.${method} is new`)
  }
  // ③ the anchored wiring; every layer's field is required.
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
  return [...findings].sort()
}

describe('RFC-699 ①–③ one turn activity per application, the same instance at every consumer', () => {
  test(
    'real corpus: no module state, no old name, one construction in the bundle, every hand-off anchored',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      expect(turnActivityFindings(units)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// ④ two activities
// ---------------------------------------------------------------------------------------------------------------------

describe('RFC-699 ④ activities are per application and keep HEAD’s semantics', () => {
  test('a FIFO cap of 2 per instance: a third waits for a release, another instance is unaffected', async () => {
    const a = createIntentTurnActivity()
    const b = createIntentTurnActivity()
    expect(a).not.toBe(b)
    expect(Object.isFrozen(a)).toBe(false)
    const first = await a.acquireRunSlot()
    const second = await a.acquireRunSlot()
    const order: string[] = []
    const third = a.acquireRunSlot().then((release) => {
      order.push('third')
      return release
    })
    const fourth = a.acquireRunSlot().then((release) => {
      order.push('fourth')
      return release
    })
    // B's slots are free while A's are held.
    const other = await b.acquireRunSlot()
    const otherSecond = await b.acquireRunSlot()
    await Promise.resolve()
    expect(order).toEqual([])
    first()
    first() // a release frees its slot once
    const thirdRelease = await third
    await Promise.resolve()
    expect(order).toEqual(['third'])
    second()
    const fourthRelease = await fourth
    expect(order).toEqual(['third', 'fourth'])
    for (const release of [thirdRelease, fourthRelease, other, otherSecond]) release()
    // All free again: two immediate acquisitions on A.
    const again = [await a.acquireRunSlot(), await a.acquireRunSlot()]
    for (const release of again) release()
  })

  test('abort reaches only the instance’s registered controller; nothing registered is false', () => {
    const a = createIntentTurnActivity()
    const b = createIntentTurnActivity()
    const controller = new AbortController()
    a.register('session', controller)
    expect(b.abort('session')).toBe(false)
    expect(controller.signal.aborted).toBe(false)
    expect(a.abort('session')).toBe(true)
    expect(controller.signal.aborted).toBe(true)
    // An abort does not drop the controller (the run's own settle does).
    expect(a.abort('session')).toBe(true)
    a.unregister('session')
    expect(a.abort('session')).toBe(false)
    expect(a.abort('never')).toBe(false)
  })

  test('the conditional drop keeps a newer controller; the unconditional one drops whatever is there', () => {
    const activity = createIntentTurnActivity()
    const older = new AbortController()
    const newer = new AbortController()
    activity.register('session', older)
    activity.register('session', newer)
    activity.unregister('session', older)
    expect(activity.abort('session')).toBe(true)
    expect([older.signal.aborted, newer.signal.aborted]).toEqual([false, true])
    activity.unregister('session', newer)
    expect(activity.abort('session')).toBe(false)
    const again = new AbortController()
    activity.register('session', again)
    activity.unregister('session')
    expect(activity.abort('session')).toBe(false)
    expect(again.signal.aborted).toBe(false)
    // Another instance's drops never touch this one.
    const other = createIntentTurnActivity()
    const mine = new AbortController()
    activity.register('session', mine)
    other.unregister('session')
    other.unregister('session', mine)
    expect(activity.abort('session')).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑤ negative controls
// ---------------------------------------------------------------------------------------------------------------------

/** A forged corpus with exactly the anchored wiring: each file reduced to its hand-offs. */
const FORGED: Readonly<Record<string, string>> = {
  [TURN_ENGINE]: [
    "import { Semaphore } from '@/platform/contracts/semaphore'",
    "export const INTENT_BUILDER_AGENT_NAME = 'aw-intent-builder'",
    'export interface RunIntentTurnDeps {',
    '  readonly turnActivity: IntentTurnActivity',
    '}',
    'export function createIntentTurnActivity() {',
    '  const intentSem = new Semaphore(2)',
    '  const liveTurnAborts = new Map()',
    '  return {',
    '    acquireRunSlot: () => intentSem.acquire(),',
    '    register(sessionId, controller) { liveTurnAborts.set(sessionId, controller) },',
    '    abort(sessionId) { const controller = liveTurnAborts.get(sessionId); if (controller === undefined) return false; controller.abort(); return true },',
    '    unregister(sessionId, controller) { if (controller !== undefined && liveTurnAborts.get(sessionId) !== controller) return; liveTurnAborts.delete(sessionId) },',
    '  }',
    '}',
    'export async function cancelIntentTurn(turnActivity, persistence, actor, sessionId) {',
    '  if (turnActivity.abort(sessionId)) return true',
    '  return await persistence.cancelReservedTurn({ sessionId })',
    '}',
    'export async function settleReservedIntentTurnStartFailure(turnActivity, persistence, input) {',
    '  const settled = await persistence.settleReservedTurnStartFailure(input)',
    '  if (settled) turnActivity.unregister(input.sessionId)',
    '  return settled',
    '}',
    'export async function runIntentTurn(deps, input) {',
    '  const minted = await deps.persistence.beginTurn(input)',
    '  const controller = new AbortController()',
    '  deps.turnActivity.register(input.sessionId, controller)',
    '  const settle = async (kind) => {',
    '    const settled = await deps.persistence.settleTurn({ kind })',
    '    deps.turnActivity.unregister(input.sessionId)',
    "    deps.onSessionEvent?.({ type: 'intent.turn.finished', sessionId: input.sessionId })",
    '    return settled',
    '  }',
    '  try {',
    '    const releaseSlot = await deps.turnActivity.acquireRunSlot()',
    '    let result: SystemAgentRunResult',
    '    try {',
    '      result = await deps.systemAgents.run({ abortSignal: controller.signal })',
    '    } finally {',
    '      releaseSlot()',
    '    }',
    "    return settle('questions')",
    '  } finally {',
    '    deps.turnActivity.unregister(input.sessionId, controller)',
    '    forget()',
    '  }',
    '}',
  ].join('\n'),
  [APPLY_ENGINE]: [
    "import { createAtomicApplyLock } from '@/platform/atomic-apply/keyedLock'",
    'export function createIntentApplyEngine(dependencies) {',
    '  const applyLock = createAtomicApplyLock()',
    '  async function applyUnlocked(request) { return request }',
    '  return { apply: (request) => applyLock.run(request.command.sessionId, () => applyUnlocked(request)) }',
    '}',
  ].join('\n'),
  [APPLY_COMPOSITION]: [
    "import { createIntentApplyEngine } from '../infrastructure/intentApplyEngine'",
    'export function composeIntentApplyOperations(dependencies) {',
    '  return createIntentApplyEngine({ db: dependencies.db })',
    '}',
  ].join('\n'),
  [DISPATCH_COMPOSITION]: [
    "import { resumeQueuedIntentWorkingSets as resumeWorkingSets } from '../application/dispatcher'",
    "export { createIntentTurnActivity } from '../application/turnEngine'",
    'export async function resumeQueuedIntentWorkingSets(dependencies, sessionIds) {',
    '  await resumeWorkingSets(dependencies, sessionIds)',
    '}',
  ].join('\n'),
  [DISPATCHER]: [
    'export interface IntentDispatchDeps {',
    '  readonly turnActivity: IntentTurnActivity',
    '}',
    'export async function dispatchIntentTurn(deps, sessionId, actor, reservation) {',
    '  try {',
    '    await runIntentTurn({ persistence: deps.persistence, turnActivity: deps.turnActivity }, { sessionId })',
    '  } catch (error) {',
    '    await settleReservedIntentTurnStartFailure(deps.turnActivity, deps.persistence, { sessionId })',
    '  } finally {',
    '    void dispatchIntentTurn(deps, sessionId, actor, next.reservation)',
    '  }',
    '}',
    'export async function resumeQueuedIntentWorkingSets(deps, sessionIds) {',
    '  void dispatchIntentTurn(deps, sessionId, actor, next.reservation)',
    '}',
  ].join('\n'),
  [ROUTES]: [
    'export interface IntentSessionRouteDependencies {',
    '  readonly turnActivity: IntentTurnActivity',
    '}',
    'export function mountIntentSessionRoutes(app, deps) {',
    '  function fireTurn(sessionId, actor, configSnapshot, reservation) {',
    '    return launchReservedIntentTurn({ persistence: deps.intentPersistence, turnActivity: deps.turnActivity }, sessionId, actor, reservation)',
    '  }',
    '  registerRoute(app, {}, async (c) => {',
    '    await cancelIntentTurn(deps.turnActivity, deps.intentPersistence, actor, sessionId)',
    '    void fireTurn(sessionId, actor, config, next.reservation)',
    '  })',
    '  registerRoute(app, {}, async (c) => {',
    '    const aborted = await cancelIntentTurn(deps.turnActivity, deps.intentPersistence, actor, session.id)',
    '  })',
    '}',
  ].join('\n'),
  [BUNDLE]: [
    "import { createIntentTurnActivity, resumeQueuedIntentWorkingSets } from '@/modules/intent/composition/dispatch'",
    "import { composeIntentApplyOperations } from '@/modules/intent/composition/apply'",
    'export function composeDaemonIntentModules(input) {',
    '  const applyOperations = composeIntentApplyOperations({ db: input.db })',
    '  const turnActivity = createIntentTurnActivity()',
    '  const dispatch = Object.freeze({ persistence, turnActivity })',
    '  const routes = Object.freeze({ intentApply: applyOperations, turnActivity })',
    '  const queuedResumption = composeIntentQueuedResumption({',
    '    async resume(sessionIds, config) {',
    '      await resumeQueuedIntentWorkingSets({ ...dispatch, configSnapshot: config }, sessionIds)',
    '    },',
    '  })',
    '  return Object.freeze({ applyOperations, dispatch, routes, queuedResumption })',
    '}',
  ].join('\n'),
}
type Edit = readonly [string, string]
const applyEdits = (path: string, text: string, edits: readonly Edit[]): string =>
  edits.reduce((current, [from, to]) => {
    if (!current.includes(from)) throw new Error(`${path} has no ${from}`)
    return current.replace(from, to)
  }, text)
const forged = (edits: Readonly<Record<string, Edit | readonly Edit[]>> = {}): SourceUnit[] =>
  Object.entries(FORGED).map(([path, text]) => {
    const edit = edits[path]
    if (edit === undefined) return sourceUnit(path, text)
    const list = (typeof edit[0] === 'string' ? [edit] : edit) as readonly Edit[]
    return sourceUnit(path, applyEdits(path, text, list))
  })

describe('RFC-699 ⑤ negative controls', () => {
  test('the forged corpus with the anchored wiring has no finding', () => {
    expect(turnActivityFindings(forged())).toEqual([])
  })

  test('module state comes back: the slots or the table at module scope, a holder, a frozen result, a module lock', () => {
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            'export function createIntentTurnActivity() {\n  const intentSem = new Semaphore(2)',
            'const intentSem = new Semaphore(2)\nexport function createIntentTurnActivity() {',
          ],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'factory: intentSem is missing',
        'intentSem outside createIntentTurnActivity@modules/intent/application/turnEngine.ts',
        'module-level instance:modules/intent/application/turnEngine.ts:intentSem',
      ]),
    )
    const holder = turnActivityFindings(
      forged({
        [TURN_ENGINE]: [
          'export async function cancelIntentTurn(',
          'const shared = createIntentTurnActivity()\nexport async function cancelIntentTurn(',
        ],
      }),
    )
    expect(holder).toEqual(
      expect.arrayContaining([
        'createIntentTurnActivity() called 2 times',
        'createIntentTurnActivity() called in: bootstrap/daemonModules/intent.ts, modules/intent/application/turnEngine.ts',
        'module-level value:modules/intent/application/turnEngine.ts:shared',
      ]),
    )
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            ['  return {\n    acquireRunSlot', '  return Object.freeze({\n    acquireRunSlot'],
            [
              '  }\n}\nexport async function cancelIntentTurn',
              '  })\n}\nexport async function cancelIntentTurn',
            ],
          ],
        }),
      ),
    ).toEqual(['the factory does not return a plain object literal'])
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            '    acquireRunSlot: () => intentSem.acquire(),',
            '    acquireRunSlot: async () => await intentSem.acquire(),',
          ],
        }),
      ),
    ).toEqual(['acquireRunSlot does not hand back the semaphore’s own promise'])
    expect(
      turnActivityFindings(
        forged({
          [APPLY_ENGINE]: [
            'export function createIntentApplyEngine(dependencies) {\n  const applyLock = createAtomicApplyLock()',
            'const applyLock = createAtomicApplyLock()\nexport function createIntentApplyEngine(dependencies) {',
          ],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'apply engine: the session lock is built in the engine’s body: 0 (want 1)',
        'createAtomicApplyLock() outside the engine@modules/intent/infrastructure/intentApplyEngine.ts',
        'module-level value:modules/intent/infrastructure/intentApplyEngine.ts:applyLock',
      ]),
    )
    // A lock per apply call: no lock is shared by two applies of one session.
    expect(
      turnActivityFindings(
        forged({
          [APPLY_ENGINE]: [
            'apply: (request) => applyLock.run(',
            'apply: (request) => createAtomicApplyLock().run(',
          ],
        }),
      ),
    ).toContain('apply engine: every apply runs under the session lock: 0 (want 1)')
    expect(
      turnActivityFindings(forged({ [TURN_ENGINE]: ['new Semaphore(2)', 'new Semaphore(3)'] })),
    ).toEqual(['factory: intentSem is newSemaphore(3)'])
  })

  test('a second construction: hoisted to the bundle’s module scope, a fresh one for a consumer, a memoizing wrapper', () => {
    // Hoisted to the bundle file's module scope: one instance per process again, and the census skips bootstrap files.
    expect(
      turnActivityFindings(
        forged({
          [BUNDLE]: [
            ['  const turnActivity = createIntentTurnActivity()\n', ''],
            [
              'export function composeDaemonIntentModules(input) {',
              'const turnActivity = createIntentTurnActivity()\nexport function composeDaemonIntentModules(input) {',
            ],
          ],
        }),
      ),
    ).toEqual(['the bundle builds it inside the bundle function: 0 (want 1)'])
    expect(
      turnActivityFindings(
        forged({
          [BUNDLE]: ['  const turnActivity = createIntentTurnActivity()\n', ''],
        }),
      ).length,
    ).toBeGreaterThan(0)
    expect(
      turnActivityFindings(
        forged({
          [BUNDLE]: [
            'Object.freeze({ intentApply: applyOperations, turnActivity })',
            'Object.freeze({ intentApply: applyOperations, turnActivity: createIntentTurnActivity() })',
          ],
        }),
      ),
    ).toEqual([
      'bundle → route dependencies: 0 (want 1)',
      'bundle: the instance handed 1 times',
      'bundle: turnActivity bound to createIntentTurnActivity()',
      'createIntentTurnActivity() called 2 times',
    ])
    expect(
      turnActivityFindings(
        forged({
          [BUNDLE]: [
            '{ ...dispatch, configSnapshot: config }',
            '{ ...dispatch, configSnapshot: config, turnActivity: createIntentTurnActivity() }',
          ],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'bundle → the queued-resumption job spreads the dispatch dependencies: 0 (want 1)',
        'createIntentTurnActivity() called 2 times',
      ]),
    )
    const plainExport = "export { createIntentTurnActivity } from '../application/turnEngine'"
    const closure = [
      "import { createIntentTurnActivity as build } from '../application/turnEngine'",
      'export const createIntentTurnActivity = (() => {',
      '  let shared',
      '  return () => (shared ??= build())',
      '})()',
    ].join('\n')
    expect(
      turnActivityFindings(forged({ [DISPATCH_COMPOSITION]: [plainExport, closure] })),
    ).toEqual(['composition/dispatch: the factory is not a plain re-export of the turn engine'])
  })

  test('a consumer on another instance: a cancel, the run, the settle, a follow-up launch', () => {
    expect(
      turnActivityFindings(
        forged({
          [ROUTES]: [
            'await cancelIntentTurn(deps.turnActivity,',
            'await cancelIntentTurn(createIntentTurnActivity(),',
          ],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'routes: the working-set interrupt and cancel-turn cancel through it: 1 (want 2)',
        'createIntentTurnActivity() called 2 times',
      ]),
    )
    expect(
      turnActivityFindings(
        forged({
          [ROUTES]: [
            'turnActivity: deps.turnActivity }, sessionId',
            'turnActivity: freshActivity }, sessionId',
          ],
        }),
      ),
    ).toEqual([
      'routes: fireTurn hands the route dependencies’ instance to the dispatcher: 0 (want 1)',
    ])
    expect(
      turnActivityFindings(
        forged({
          [DISPATCHER]: [
            'turnActivity: deps.turnActivity }, { sessionId })',
            'turnActivity: other }, { sessionId })',
          ],
        }),
      ),
    ).toEqual(['dispatcher → the turn run: 0 (want 1)'])
    expect(
      turnActivityFindings(
        forged({
          [DISPATCHER]: [
            'settleReservedIntentTurnStartFailure(deps.turnActivity,',
            'settleReservedIntentTurnStartFailure(other,',
          ],
        }),
      ),
    ).toEqual(['dispatcher → the start-failure settle: 0 (want 1)'])
    expect(
      turnActivityFindings(
        forged({
          [DISPATCHER]: [
            '  } finally {\n    void dispatchIntentTurn(deps,',
            '  } finally {\n    void dispatchIntentTurn({ ...deps, turnActivity: other },',
          ],
        }),
      ),
    ).toEqual(['dispatcher: a launch with {...deps,turnActivity:other}'])
  })

  test('the drops: made unconditional, dropped, moved after the event; the slot or the register moved', () => {
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            'deps.turnActivity.unregister(input.sessionId, controller)',
            'deps.turnActivity.unregister(input.sessionId)',
          ],
        }),
      ),
    ).toEqual([
      'turn engine: the finally drops it only while it is still this controller, first: 0 (want 1)',
    ])
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: ['  if (settled) turnActivity.unregister(input.sessionId)\n', ''],
        }),
      ),
    ).toEqual([
      'turn engine: the start-failure settle drops the controller once settled: 0 (want 1)',
    ])
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            "    deps.turnActivity.unregister(input.sessionId)\n    deps.onSessionEvent?.({ type: 'intent.turn.finished', sessionId: input.sessionId })",
            "    deps.onSessionEvent?.({ type: 'intent.turn.finished', sessionId: input.sessionId })\n    deps.turnActivity.unregister(input.sessionId)",
          ],
        }),
      ),
    ).toEqual([
      'turn engine: settle drops the controller between the durable settle and the finished event: 0 (want 1)',
    ])
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            '  const controller = new AbortController()\n  deps.turnActivity.register(input.sessionId, controller)\n',
            '  const controller = new AbortController()\n  await Promise.resolve()\n  deps.turnActivity.register(input.sessionId, controller)\n',
          ],
        }),
      ),
    ).toEqual(['turn engine: register right after the controller is made: 0 (want 1)'])
    // The finally's drop moved into the runtime call's own finally: the controller goes as soon as the runtime returns.
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            [
              '  } finally {\n    deps.turnActivity.unregister(input.sessionId, controller)\n',
              '  } finally {\n',
            ],
            [
              '    } finally {\n      releaseSlot()\n',
              '    } finally {\n      deps.turnActivity.unregister(input.sessionId, controller)\n      releaseSlot()\n',
            ],
          ],
        }),
      ),
    ).toEqual([
      'turn engine: the finally drops it only while it is still this controller, first: 0 (want 1)',
    ])
    // An extra drop right after the runtime returns, the finally's kept: every anchor still matches.
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            '      releaseSlot()\n',
            '      releaseSlot()\n      deps.turnActivity.unregister(input.sessionId, controller)\n',
          ],
        }),
      ),
    ).toEqual(['runIntentTurn: deps.turnActivity.unregister 3 (want 2)'])
    // The controller made and registered before the running row is minted.
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            [
              '  const controller = new AbortController()\n  deps.turnActivity.register(input.sessionId, controller)\n',
              '',
            ],
            [
              '  const minted = await deps.persistence.beginTurn(input)\n',
              '  const controller = new AbortController()\n  deps.turnActivity.register(input.sessionId, controller)\n  const minted = await deps.persistence.beginTurn(input)\n',
            ],
          ],
        }),
      ),
    ).toEqual(['turn engine: register right after the controller is made: 0 (want 1)'])
    // A live abort also takes the durable fallback.
    expect(
      turnActivityFindings(
        forged({
          [TURN_ENGINE]: [
            '  if (turnActivity.abort(sessionId)) return true\n',
            '  turnActivity.abort(sessionId)\n',
          ],
        }),
      ),
    ).toEqual([
      'turn engine: cancel aborts through the given instance and answers at once: 0 (want 1)',
    ])
  })

  test(
    'the same mutations on the real sources are reported (the anchors match today’s text)',
    () => {
      const all = backendUnits(REPO)
      const edited = (path: string, edits: readonly Edit[]) =>
        turnActivityFindings(
          all.map((candidate) =>
            candidate.path === path
              ? sourceUnit(path, applyEdits(path, candidate.text, edits))
              : candidate,
          ),
        )
      const findings = (path: string, from: string, to: string) => edited(path, [[from, to]])
      expect(findings(BUNDLE, `  const ${BINDING} = ${FACTORY}()\n`, '').length).toBeGreaterThan(0)
      expect(
        edited(BUNDLE, [
          [`  const ${BINDING} = ${FACTORY}()\n`, ''],
          [
            'export function composeDaemonIntentModules(',
            `const ${BINDING} = ${FACTORY}()\nexport function composeDaemonIntentModules(`,
          ],
        ]),
      ).toEqual(['the bundle builds it inside the bundle function: 0 (want 1)'])
      expect(
        findings(ROUTES, `${BINDING}: deps.${BINDING},`, `${BINDING}: ${FACTORY}(),`),
      ).toContain(
        'routes: fireTurn hands the route dependencies’ instance to the dispatcher: 0 (want 1)',
      )
      expect(
        findings(
          TURN_ENGINE,
          `deps.${BINDING}.unregister(input.sessionId, controller)`,
          `deps.${BINDING}.unregister(input.sessionId)`,
        ),
      ).toContain(
        'turn engine: the finally drops it only while it is still this controller, first: 0 (want 1)',
      )
      // The finally's drop moved into the runtime call's own finally (the controller goes as soon as the runtime returns).
      expect(
        edited(TURN_ENGINE, [
          [
            `  } finally {\n    deps.${BINDING}.unregister(input.sessionId, controller)\n`,
            '  } finally {\n',
          ],
          [
            '    } finally {\n      releaseSlot()\n',
            `    } finally {\n      deps.${BINDING}.unregister(input.sessionId, controller)\n      releaseSlot()\n`,
          ],
        ]),
      ).toContain(
        'turn engine: the finally drops it only while it is still this controller, first: 0 (want 1)',
      )
      expect(
        findings(
          APPLY_ENGINE,
          'export function createIntentApplyEngine(',
          `const applyLock = createAtomicApplyLock()\nexport function createIntentApplyEngine(`,
        ),
      ).toContain(
        'createAtomicApplyLock() outside the engine@modules/intent/infrastructure/intentApplyEngine.ts',
      )
      expect(
        findings(
          DISPATCH_COMPOSITION,
          `export { ${FACTORY} } from '../application/turnEngine'\n`,
          `import { ${FACTORY} as build } from '../application/turnEngine'\n` +
            `export const ${FACTORY} = (() => {\n  let shared: ReturnType<typeof build> | undefined\n` +
            '  return () => (shared ??= build())\n})()\n',
        ),
      ).toContain('composition/dispatch: the factory is not a plain re-export of the turn engine')
      expect(
        findings(
          TURN_ENGINE,
          '/** Cancel either a live runtime',
          'export const abortIntentTurn = () => false\n/** Cancel either a live runtime',
        ),
      ).toContain('removed name:abortIntentTurn@modules/intent/application/turnEngine.ts')
    },
    CORPUS_TIMEOUT,
  )
})
