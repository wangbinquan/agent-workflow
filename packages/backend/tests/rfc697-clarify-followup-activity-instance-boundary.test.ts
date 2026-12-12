// RFC-697 — the clarify follow-up registry is the application's (RFC-294 S20, first family: collaboration).
//
// Why this guard exists: `infrastructure/clarifyFollowupActivity.ts` held the in-flight follow-up generations in a
// module-level `Map` behind a frozen `clarifyFollowupActivity` object, so every application in one process shared one
// registry — the SQLite test pool composes many applications per process, and during an RFC-349 provider switch the daemon
// composes a candidate application next to the frozen source, where a generation on the source blocked the candidate's
// seal of the same node run. RFC-697 turns it into a factory built once per application in the task bundle (next to the
// terminal watch) and handed as a required input to every consumer. Locks:
// ① the registry file holds no module state (the singleton census's judgement, plus no top-level `let` or collection) and
//    exports only the factory and the idle check; production never names `clarifyFollowupActivity` again;
// ② one construction: `createClarifyFollowupActivity()` is called once in production, as `const clarifyFollowups` inside
//    `composeDaemonTaskExecutionModules` (bootstrap takes it from collaboration's composition, which re-exports the
//    factory itself — no memoizing wrapper in between); the idle check is called only by the seal store; every factory
//    on the way from the bundle to a seal store has only its anchored callers;
// ③ the same binding reaches every consumer: bundle → quick decision command, continuation support and the bundle's
//    return; HTTP → route operations → follow-up operations and the route seal → seal entry → seal store; decision command
//    (and its legacy bridge) → decision entry → dispatch dependencies → seal store; continuation support → convergence →
//    dispatch dependencies; the seal store's check reads the instance it was given;
// ④ two registries share nothing: begin, release, the stale release and the idle check are per instance, the abort still
//    unblocks the seal, and both busy refusals keep their code and text;
// ⑤ negative controls feed forged sources only (a module-level holder, a second construction, a consumer handed a fresh
//    instance, the route seal and the quick channel on different instances, the check reading another registry).
// The behaviour of two composed applications on one database (both engines) is in
// `rfc697-clarify-followup-two-applications.test.ts`.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import type { ClarifyFollowupInFlight } from '@/modules/collaboration/application/ports/clarifyFollowup'
import {
  assertClarifyFollowupIdle,
  createClarifyFollowupActivity,
} from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'
import { ConflictError } from '@/platform/errors/domainErrors'
import { mutableSingletons } from './architecture/architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './architecture/census'

const REPO = resolve(import.meta.dir, '../../..')
const SRC = 'packages/backend/src/'
const CO = SRC + 'modules/collaboration/'
const REGISTRY = CO + 'infrastructure/clarifyFollowupActivity.ts'
const TASK_BUNDLE = SRC + 'bootstrap/daemonModules/taskExecution.ts'
const HTTP = SRC + 'bootstrap/daemonHttpComposition.ts'
const ROUTES_COMPOSITION = CO + 'composition/collaborationRouteOperations.ts'
const ROUTES = CO + 'infrastructure/collaborationRouteOperations.ts'
const SEAL_ENTRY = CO + 'infrastructure/clarify/clarifySealEntry.ts'
const SEAL_STORE = CO + 'infrastructure/clarify/sealStore.ts'
const DECISION = CO + 'infrastructure/clarifyDecisionCommand.ts'
const DECISION_ENTRY = CO + 'infrastructure/clarify/clarifyDecisionEntry.ts'
const DISPATCH_STORE = CO + 'infrastructure/clarify/autoDispatchStore.ts'
const COMPOSITION = CO + 'composition.ts'
const CONVERGENCE = CO + 'infrastructure/clarifyContinuationConvergence.ts'
const BINDING = 'clarifyFollowups'
const FACTORY = 'createClarifyFollowupActivity'
const BUNDLE_FUNCTION = 'composeDaemonTaskExecutionModules'
/** The module-level registry RFC-697 removed; production must not name it again. */
const REMOVED = 'clarifyFollowupActivity'
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet'])
const CORPUS_TIMEOUT = 60_000

const BUSY_BEGIN = 'A follow-up is already being generated for this round.'
const BUSY_SEAL = 'A follow-up is being generated. Wait for it or cancel it before submitting.'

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
const enclosingCall = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isCallExpression(at)) return calleeName(at)
  return null
}
const enclosingFunction = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if ((ts.isFunctionDeclaration(at) || ts.isFunctionExpression(at)) && at.name !== undefined)
      return at.name.text
  return null
}

interface Anchor {
  readonly id: string
  readonly file: string
  readonly count: number
  readonly match: (node: ts.Node, source: ts.SourceFile) => boolean
}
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
/** A call of `callee` whose arguments at the given positions are exactly these (null: any). */
const call =
  (callee: string, args: readonly (string | null)[]) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    calleeName(node) === callee &&
    args.every(
      (arg, index) =>
        arg === null ||
        (node.arguments[index] !== undefined &&
          flat(node.arguments[index]!.getText(source)) === flat(arg)),
    )

/** Every hand-off of the application's registry, from its construction to each seal store (RFC-697 design §0). */
export const ANCHORS: readonly Anchor[] = [
  {
    id: 'the bundle builds it inside the bundle function',
    file: TASK_BUNDLE,
    count: 1,
    match: (node, source) =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === BINDING &&
      node.initializer !== undefined &&
      flat(node.initializer.getText(source)) === `${FACTORY}()` &&
      enclosingFunction(node) === BUNDLE_FUNCTION,
  },
  {
    id: 'bundle → quick decision command',
    file: TASK_BUNDLE,
    count: 1,
    match: shorthand(BINDING, 'createClarifyDecisionCommand'),
  },
  {
    id: 'bundle → continuation support',
    file: TASK_BUNDLE,
    count: 1,
    match: shorthand(BINDING, 'composeGateContinuationSupport'),
  },
  {
    id: 'bundle → its return value',
    file: TASK_BUNDLE,
    count: 1,
    match: shorthand(BINDING, 'freeze'),
  },
  {
    id: 'HTTP → collaboration route operations (the bundle’s instance)',
    file: HTTP,
    count: 1,
    match: prop(BINDING, `taskExecutionProvider.${BINDING}`, 'composeCollaborationRouteOperations'),
  },
  {
    id: 'route operations → follow-up operations',
    file: ROUTES_COMPOSITION,
    count: 1,
    match: call('createClarifyFollowupOperations', [null, null, `input.${BINDING}`]),
  },
  {
    id: 'route operations → route persistence (the seal)',
    file: ROUTES_COMPOSITION,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'createCollaborationRouteOperations'),
  },
  {
    id: 'route persistence → seal entry',
    file: ROUTES,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'sealClarifyRoundQuestions'),
  },
  {
    id: 'seal entry → seal store',
    file: SEAL_ENTRY,
    count: 1,
    match: call('createClarifySealStore', ['input']),
  },
  {
    id: 'the seal store’s check reads its input',
    file: SEAL_STORE,
    count: 1,
    match: call('assertClarifyFollowupIdle', [`input.${BINDING}`, 'originNodeRunId']),
  },
  {
    id: 'decision command → decision entry',
    file: DECISION,
    count: 1,
    match: prop(BINDING, `options.${BINDING}`, 'submitClarifyDecisionCommand'),
  },
  {
    id: 'legacy decision bridge → decision command',
    file: DECISION,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'createClarifyDecisionCommand'),
  },
  {
    id: 'decision entry → dispatch dependencies',
    file: DECISION_ENTRY,
    count: 1,
    match: call('createClarifyAutoDispatchDependencies', ['input']),
  },
  {
    id: 'dispatch dependencies → seal store',
    file: DISPATCH_STORE,
    count: 1,
    match: call('createClarifySealStore', ['input']),
  },
  {
    id: 'continuation support → convergence',
    file: COMPOSITION,
    count: 1,
    match: call('createClarifyContinuationConvergence', ['input']),
  },
  {
    id: 'convergence → dispatch dependencies',
    file: CONVERGENCE,
    count: 1,
    match: prop(BINDING, `input.${BINDING}`, 'createClarifyAutoDispatchDependencies'),
  },
]

/**
 * Production callers each factory on the way to a seal store may have (a new caller is a consumer that must be anchored
 * above, or a second registry).
 */
const ONLY_AT: Readonly<Record<string, readonly string[]>> = {
  [FACTORY]: [TASK_BUNDLE],
  assertClarifyFollowupIdle: [SEAL_STORE],
  createClarifySealStore: [DISPATCH_STORE, SEAL_ENTRY],
  createClarifyAutoDispatchDependencies: [DECISION_ENTRY, CONVERGENCE],
  createClarifyFollowupOperations: [ROUTES_COMPOSITION],
  createCollaborationRouteOperations: [ROUTES_COMPOSITION],
  composeCollaborationRouteOperations: [HTTP],
  createClarifyDecisionCommand: [DECISION, TASK_BUNDLE],
  composeGateContinuationSupport: [TASK_BUNDLE],
  createClarifyContinuationConvergence: [COMPOSITION],
}
/** How many times each factory is called in production. */
const ONCE = [FACTORY, 'assertClarifyFollowupIdle', 'composeCollaborationRouteOperations']

export function followupRegistryFindings(units: readonly SourceUnit[]): string[] {
  const findings = new Set<string>()
  const unitOf = (path: string) => {
    const unit = units.find((candidate) => candidate.path === path)
    if (unit === undefined) findings.add('missing source: ' + path)
    return unit
  }
  // ① the registry file: no module state, the two exports only.
  const registry = unitOf(REGISTRY)
  if (registry !== undefined) {
    const exported: string[] = []
    for (const statement of registry.source.statements) {
      const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : []
      const isExported = modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations) {
          const name = declaration.name.getText(registry.source)
          if (isExported) exported.push(name)
          if ((statement.declarationList.flags & ts.NodeFlags.Let) !== 0)
            findings.add(`module-level let:${name}`)
          const init = declaration.initializer
          if (init !== undefined && ts.isNewExpression(init))
            findings.add(
              COLLECTIONS.has(init.expression.getText(registry.source))
                ? `module-level collection:${name}`
                : `module-level instance:${name}`,
            )
          else if (init !== undefined && !ts.isArrowFunction(init))
            findings.add(`module-level value:${name}`)
        }
      if (ts.isFunctionDeclaration(statement) && isExported && statement.name !== undefined)
        exported.push(statement.name.text)
      if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement))
        findings.add('re-export in the registry file')
    }
    if (exported.sort().join() !== ['assertClarifyFollowupIdle', FACTORY].sort().join())
      findings.add(`registry exports:${exported.join(',')}`)
    for (const entry of mutableSingletons([registry]))
      findings.add(`mutable singleton:${entry.symbol}#${entry.kind}`)
  }
  // ① the removed name; ② construction and callers.
  const calls = new Map<string, string[]>()
  for (const unit of units) {
    if (!unit.path.startsWith(SRC)) continue
    walk(unit.source, (node) => {
      if (ts.isIdentifier(node) && node.text === REMOVED)
        findings.add(`removed name:${short(unit.path)}`)
      if (ts.isCallExpression(node)) {
        const name = calleeName(node)
        if (name !== null && name in ONLY_AT)
          calls.set(name, [...(calls.get(name) ?? []), unit.path])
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
  const bundle = unitOf(TASK_BUNDLE)
  if (bundle !== undefined) {
    const imported = bundle.source.statements.some(
      (statement) =>
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === '@/modules/collaboration/composition' &&
        statement.importClause?.namedBindings !== undefined &&
        ts.isNamedImports(statement.importClause.namedBindings) &&
        statement.importClause.namedBindings.elements.some(
          (element) => element.name.text === FACTORY && element.propertyName === undefined,
        ),
    )
    if (!imported) findings.add('bundle: the factory is not taken from collaboration’s composition')
    // The composition hands bootstrap the factory itself — one plain re-export of the registry file, no declaration of
    // the name: a memoizing wrapper there (a closure, a holder object) would give every application of the process one
    // registry and pass every check above, the census and the two-application test.
    const composition = unitOf(COMPOSITION)
    if (composition !== undefined) {
      const plain = composition.source.statements.filter(
        (statement) =>
          ts.isExportDeclaration(statement) &&
          flat(statement.getText(composition.source)) ===
            flat(`export { ${FACTORY} } from './infrastructure/clarifyFollowupActivity'`),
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
        findings.add('composition: the factory is not a plain re-export of the registry file')
    }
    // Every hand-off of the binding in the bundle is one of the three anchored ones.
    let handoffs = 0
    walk(bundle.source, (node) => {
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === BINDING) handoffs += 1
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(bundle.source) === BINDING &&
        flat(node.initializer.getText(bundle.source)) !== BINDING
      )
        findings.add(`bundle: ${BINDING} bound to ${flat(node.initializer.getText(bundle.source))}`)
    })
    if (handoffs !== 3) findings.add(`bundle: the registry handed ${handoffs} times`)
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
  return [...findings].sort()
}

describe('RFC-697 ①–③ one registry per application, the same instance at every consumer', () => {
  test(
    'real corpus: no module state, no old name, one construction in the bundle, every hand-off anchored',
    () => {
      const units = backendUnits(REPO)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      expect(followupRegistryFindings(units)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// ④ two registries
// ---------------------------------------------------------------------------------------------------------------------

const entry = (requestId: string, abort = new AbortController()): ClarifyFollowupInFlight => ({
  requestId,
  requestKey: `key-${requestId}`,
  target: 'q1',
  startedAt: 0,
  abort,
  generating: true,
  accepted: Promise.resolve({ state: 'running' }),
  result: Promise.resolve({ questionIds: [] }),
})
const refusal = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    return {
      class: (error as object).constructor.name,
      code: (error as ConflictError).code,
      category: (error as ConflictError).category,
      message: (error as Error).message,
    }
  }
  return null
}

describe('RFC-697 ④ registries are per application', () => {
  test('a generation in one registry leaves another idle; both refusals keep HEAD’s code and text', () => {
    const a = createClarifyFollowupActivity()
    const b = createClarifyFollowupActivity()
    expect(a).not.toBe(b)
    expect(Object.isFrozen(a)).toBe(true)
    const running = entry('r1')
    const release = a.begin('round', running)
    expect(a.current('round')).toBe(running)
    expect(b.current('round')).toBeUndefined()
    expect(refusal(() => assertClarifyFollowupIdle(a, 'round'))).toEqual({
      class: 'ConflictError',
      code: 'clarify-followup-busy',
      category: 'conflict',
      message: BUSY_SEAL,
    })
    expect(refusal(() => assertClarifyFollowupIdle(b, 'round'))).toBeNull()
    expect(refusal(() => a.begin('round', entry('r2')))).toEqual({
      class: 'ConflictError',
      code: 'clarify-followup-busy',
      category: 'conflict',
      message: BUSY_BEGIN,
    })
    // B registers its own generation for the same round while A's runs.
    const releaseB = b.begin('round', entry('r3'))
    expect(b.current('round')?.requestId).toBe('r3')
    release()
    expect(a.current('round')).toBeUndefined()
    expect(b.current('round')?.requestId).toBe('r3')
    releaseB()
    expect(b.current('round')).toBeUndefined()
    expect(new ConflictError('x', 'y')).toBeInstanceOf(ConflictError)
  })

  test('the abort unblocks the seal but the round stays taken until the release', () => {
    const activity = createClarifyFollowupActivity()
    const abort = new AbortController()
    const release = activity.begin('round', entry('r1', abort))
    abort.abort()
    expect(refusal(() => assertClarifyFollowupIdle(activity, 'round'))).toBeNull()
    expect(activity.current('round')?.requestId).toBe('r1')
    expect(refusal(() => activity.begin('round', entry('r2')))?.code).toBe('clarify-followup-busy')
    release()
    expect(activity.current('round')).toBeUndefined()
  })

  test('a stale release never removes a newer generation, and touches no other registry', () => {
    const a = createClarifyFollowupActivity()
    const b = createClarifyFollowupActivity()
    const first = a.begin('round', entry('r1'))
    first()
    const second = a.begin('round', entry('r2'))
    const other = b.begin('round', entry('r9'))
    first()
    expect(a.current('round')?.requestId).toBe('r2')
    expect(b.current('round')?.requestId).toBe('r9')
    second()
    other()
    expect([a.current('round'), b.current('round')]).toEqual([undefined, undefined])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑤ negative controls (forged sources only)
// ---------------------------------------------------------------------------------------------------------------------

/** A forged corpus with exactly the anchored wiring: each consumer file reduced to its hand-off. */
const FORGED: Readonly<Record<string, string>> = {
  [REGISTRY]: [
    "import { ConflictError } from '@/platform/errors/domainErrors'",
    'export function createClarifyFollowupActivity() {',
    '  const active = new Map()',
    '  return Object.freeze({ current: (id) => active.get(id), begin: (id, run) => { active.set(id, run); return () => active.delete(id) } })',
    '}',
    'export function assertClarifyFollowupIdle(activity, id) {',
    "  if (activity.current(id)) throw new ConflictError('clarify-followup-busy', 'busy')",
    '}',
  ].join('\n'),
  [TASK_BUNDLE]: [
    "import { createClarifyFollowupActivity } from '@/modules/collaboration/composition'",
    'export function composeDaemonTaskExecutionModules(input) {',
    '  const clarifyFollowups = createClarifyFollowupActivity()',
    '  const decisions = createClarifyDecisionCommand(db, memory, lock, { history, clarifyFollowups })',
    '  const support = composeGateContinuationSupport({ db, clarifyFollowups })',
    '  return Object.freeze({ decisions, support, clarifyFollowups })',
    '}',
  ].join('\n'),
  [HTTP]: [
    'export function composeProviderAppComposition(input, taskExecutionProvider) {',
    '  return composeCollaborationRouteOperations({ db: input.db, clarifyFollowups: taskExecutionProvider.clarifyFollowups })',
    '}',
  ].join('\n'),
  [ROUTES_COMPOSITION]: [
    'export function composeCollaborationRouteOperations(input) {',
    '  const followup = createClarifyFollowupOperations(store, input.followupGenerator, input.clarifyFollowups, {})',
    '  return createCollaborationRouteOperations({ db: input.db, clarifyFollowups: input.clarifyFollowups, followup })',
    '}',
  ].join('\n'),
  [ROUTES]: [
    'export function createCollaborationRouteOperations(input) {',
    '  return { seal: async (request) => (await loadClarifySeal()).sealClarifyRoundQuestions({ db, clarifyFollowups: input.clarifyFollowups }, request) }',
    '}',
  ].join('\n'),
  [SEAL_ENTRY]: [
    'export function sealClarifyRoundQuestions(input, args) {',
    '  return sealRoundQuestions(createClarifySealStore(input), args)',
    '}',
  ].join('\n'),
  [SEAL_STORE]: [
    'export function createClarifySealStore(input) {',
    '  return { assertFollowupIdle: (originNodeRunId) => assertClarifyFollowupIdle(input.clarifyFollowups, originNodeRunId) }',
    '}',
  ].join('\n'),
  [DECISION]: [
    'export function createClarifyDecisionCommand(db, memory, lock, options) {',
    '  return { submit: async () => submitClarifyDecisionCommand({ db, clarifyFollowups: options.clarifyFollowups }, {}) }',
    '}',
    'export function createClarifyDecisionCommandContext(input) {',
    '  return createClarifyDecisionCommand(input.db, memory, lock, { clarifyFollowups: input.clarifyFollowups })',
    '}',
  ].join('\n'),
  [DECISION_ENTRY]: [
    'export function submitClarifyDecisionCommand(input, args) {',
    '  return autoDispatchClarifyRoundWithDecision(createClarifyAutoDispatchDependencies(input), args)',
    '}',
  ].join('\n'),
  [DISPATCH_STORE]: [
    'export function createClarifyAutoDispatchDependencies(input) {',
    '  return { seal: createClarifySealStore(input) }',
    '}',
  ].join('\n'),
  [COMPOSITION]: [
    "export { createClarifyFollowupActivity } from './infrastructure/clarifyFollowupActivity'",
    'export function composeGateContinuationSupport(input) {',
    '  return createClarifyContinuationConvergence(input)',
    '}',
  ].join('\n'),
  [CONVERGENCE]: [
    'export function createClarifyContinuationConvergence(input) {',
    '  return { finish: () => createClarifyAutoDispatchDependencies({ db: input.db, clarifyFollowups: input.clarifyFollowups }) }',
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

describe('RFC-697 ⑤ negative controls', () => {
  test('the forged corpus with the anchored wiring has no finding', () => {
    expect(followupRegistryFindings(forged())).toEqual([])
  })

  test('module state comes back in the registry file: a module-level map, a holder, a let', () => {
    expect(
      followupRegistryFindings(
        forged({
          [REGISTRY]: [
            'export function createClarifyFollowupActivity() {\n  const active = new Map()',
            'const active = new Map()\nexport function createClarifyFollowupActivity() {',
          ],
        }),
      ),
    ).toContain('module-level collection:active')
    const holder = followupRegistryFindings(
      forged({
        [REGISTRY]: [
          'export function assertClarifyFollowupIdle(',
          'export const clarifyFollowupActivity = createClarifyFollowupActivity()\nexport function assertClarifyFollowupIdle(',
        ],
      }),
    )
    expect(holder).toEqual(
      expect.arrayContaining([
        'createClarifyFollowupActivity() called 2 times',
        'createClarifyFollowupActivity() called in: bootstrap/daemonModules/taskExecution.ts, modules/collaboration/infrastructure/clarifyFollowupActivity.ts',
        'module-level value:clarifyFollowupActivity',
        'registry exports:assertClarifyFollowupIdle,clarifyFollowupActivity,createClarifyFollowupActivity',
        'removed name:modules/collaboration/infrastructure/clarifyFollowupActivity.ts',
      ]),
    )
    expect(
      followupRegistryFindings(
        forged({
          [REGISTRY]: [
            'export function assertClarifyFollowupIdle(',
            'let shared\nexport function assertClarifyFollowupIdle(',
          ],
        }),
      ),
    ).toEqual(['module-level let:shared', 'mutable singleton:shared#top-level-let'])
  })

  test('a second construction: hoisted to the bundle’s module scope, or a fresh one for a consumer', () => {
    expect(
      followupRegistryFindings(
        forged({
          [TASK_BUNDLE]: [
            'export function composeDaemonTaskExecutionModules(input) {\n  const clarifyFollowups = createClarifyFollowupActivity()',
            'const clarifyFollowups = createClarifyFollowupActivity()\nexport function composeDaemonTaskExecutionModules(input) {',
          ],
        }),
      ),
    ).toEqual(['the bundle builds it inside the bundle function: 0 (want 1)'])
    // The quick decision command gets a registry of its own (the route seal and the quick channel disagree).
    expect(
      followupRegistryFindings(
        forged({
          [TASK_BUNDLE]: [
            '{ history, clarifyFollowups }',
            '{ history, clarifyFollowups: createClarifyFollowupActivity() }',
          ],
        }),
      ),
    ).toEqual([
      'bundle → quick decision command: 0 (want 1)',
      'bundle: clarifyFollowups bound to createClarifyFollowupActivity()',
      'bundle: the registry handed 2 times',
      'createClarifyFollowupActivity() called 2 times',
    ])
    // The HTTP route operations build their own.
    expect(
      followupRegistryFindings(
        forged({
          [HTTP]: [
            'clarifyFollowups: taskExecutionProvider.clarifyFollowups',
            'clarifyFollowups: createClarifyFollowupActivity()',
          ],
        }),
      ),
    ).toEqual([
      'HTTP → collaboration route operations (the bundle’s instance): 0 (want 1)',
      'createClarifyFollowupActivity() called 2 times',
      'createClarifyFollowupActivity() called in: bootstrap/daemonHttpComposition.ts, bootstrap/daemonModules/taskExecution.ts',
    ])
    // The bundle's return drops it: HTTP would read nothing.
    expect(
      followupRegistryFindings(
        forged({
          [TASK_BUNDLE]: [
            'Object.freeze({ decisions, support, clarifyFollowups })',
            'Object.freeze({ decisions, support })',
          ],
        }),
      ),
    ).toEqual(['bundle → its return value: 0 (want 1)', 'bundle: the registry handed 2 times'])
  })

  test('a consumer reads another registry: the route seal, the follow-up operations, the check, the convergence', () => {
    expect(
      followupRegistryFindings(
        forged({
          [ROUTES]: [
            '{ db, clarifyFollowups: input.clarifyFollowups }',
            '{ db, clarifyFollowups: { current: () => undefined, begin: () => () => {} } }',
          ],
        }),
      ),
    ).toEqual(['route persistence → seal entry: 0 (want 1)'])
    expect(
      followupRegistryFindings(
        forged({
          [ROUTES_COMPOSITION]: [
            'input.followupGenerator, input.clarifyFollowups,',
            'input.followupGenerator, createClarifyFollowupActivity(),',
          ],
        }),
      ),
    ).toEqual([
      'createClarifyFollowupActivity() called 2 times',
      'createClarifyFollowupActivity() called in: bootstrap/daemonModules/taskExecution.ts, modules/collaboration/composition/collaborationRouteOperations.ts',
      'route operations → follow-up operations: 0 (want 1)',
    ])
    expect(
      followupRegistryFindings(
        forged({
          [SEAL_STORE]: [
            'assertClarifyFollowupIdle(input.clarifyFollowups, originNodeRunId)',
            'void input.clarifyFollowups',
          ],
        }),
      ),
    ).toEqual([
      'assertClarifyFollowupIdle() called 0 times',
      'assertClarifyFollowupIdle() called in: -',
      'the seal store’s check reads its input: 0 (want 1)',
    ])
    expect(
      followupRegistryFindings(
        forged({
          [DECISION]: [
            'submitClarifyDecisionCommand({ db, clarifyFollowups: options.clarifyFollowups }',
            'submitClarifyDecisionCommand({ db }',
          ],
        }),
      ),
    ).toEqual(['decision command → decision entry: 0 (want 1)'])
    expect(
      followupRegistryFindings(
        forged({
          [CONVERGENCE]: [
            'clarifyFollowups: input.clarifyFollowups })',
            'clarifyFollowups: createClarifyFollowupActivity() })',
          ],
        }),
      ),
    ).toContain('convergence → dispatch dependencies: 0 (want 1)')
  })

  test('a memoizing wrapper in the composition: a closure or a holder object', () => {
    const plainExport =
      "export { createClarifyFollowupActivity } from './infrastructure/clarifyFollowupActivity'"
    const closure = [
      "import { createClarifyFollowupActivity as build } from './infrastructure/clarifyFollowupActivity'",
      'export const createClarifyFollowupActivity = (() => {',
      '  let shared',
      '  return () => (shared ??= build())',
      '})()',
    ].join('\n')
    const holder = [
      "import { createClarifyFollowupActivity as build } from './infrastructure/clarifyFollowupActivity'",
      'const shared = {}',
      'export function createClarifyFollowupActivity() {',
      '  return (shared.current ??= build())',
      '}',
    ].join('\n')
    for (const wrapper of [closure, holder])
      expect(followupRegistryFindings(forged({ [COMPOSITION]: [plainExport, wrapper] }))).toEqual([
        'composition: the factory is not a plain re-export of the registry file',
      ])
  })

  test('a new seal path or idle check outside the anchored callers', () => {
    expect(
      followupRegistryFindings([
        ...forged(),
        sourceUnit(
          CO + 'infrastructure/clarify/forgedSeal.ts',
          [
            "import { createClarifySealStore } from './sealStore'",
            "import { assertClarifyFollowupIdle } from '../clarifyFollowupActivity'",
            'export const forgedSeal = (input) => createClarifySealStore(input)',
            'export const forgedCheck = (registry, id) => assertClarifyFollowupIdle(registry, id)',
          ].join('\n'),
        ),
      ]),
    ).toEqual([
      'assertClarifyFollowupIdle() called 2 times',
      'assertClarifyFollowupIdle() called in: modules/collaboration/infrastructure/clarify/forgedSeal.ts, modules/collaboration/infrastructure/clarify/sealStore.ts',
      'createClarifySealStore() called in: modules/collaboration/infrastructure/clarify/autoDispatchStore.ts, modules/collaboration/infrastructure/clarify/clarifySealEntry.ts, modules/collaboration/infrastructure/clarify/forgedSeal.ts',
    ])
  })

  test(
    'the same mutations on the real sources are reported (the anchors match today’s text)',
    () => {
      const all = backendUnits(REPO)
      const replaced = (path: string, from: string, to: string) => {
        const unit = all.find((candidate) => candidate.path === path)!
        if (!unit.text.includes(from)) throw new Error(`${path} has no ${from}`)
        return all.map((candidate) =>
          candidate.path === path ? sourceUnit(path, candidate.text.replace(from, to)) : candidate,
        )
      }
      const findings = (path: string, from: string, to: string) =>
        followupRegistryFindings(replaced(path, from, to))
      expect(
        findings(TASK_BUNDLE, `  const ${BINDING} = ${FACTORY}()\n`, '').length,
      ).toBeGreaterThan(0)
      expect(
        findings(
          HTTP,
          `${BINDING}: taskExecutionProvider.${BINDING},`,
          `${BINDING}: ${FACTORY}(),`,
        ),
      ).toContain('HTTP → collaboration route operations (the bundle’s instance): 0 (want 1)')
      expect(
        findings(
          ROUTES,
          `${BINDING}: input.${BINDING},\n        },`,
          `${BINDING}: ${FACTORY}(),\n        },`,
        ),
      ).toContain('route persistence → seal entry: 0 (want 1)')
      expect(
        findings(
          SEAL_STORE,
          `assertClarifyFollowupIdle(input.${BINDING}, originNodeRunId)`,
          `void originNodeRunId`,
        ),
      ).toContain('the seal store’s check reads its input: 0 (want 1)')
      expect(
        findings(
          REGISTRY,
          '/** A canceled generation',
          `export const ${REMOVED} = ${FACTORY}()\n/** A canceled generation`,
        ),
      ).toContain('removed name:modules/collaboration/infrastructure/clarifyFollowupActivity.ts')
      expect(
        findings(
          COMPOSITION,
          `export { ${FACTORY} } from './infrastructure/clarifyFollowupActivity'\n`,
          `import { ${FACTORY} as build } from './infrastructure/clarifyFollowupActivity'\n` +
            `export const ${FACTORY} = (() => {\n  let shared: ReturnType<typeof build> | undefined\n` +
            '  return () => (shared ??= build())\n})()\n',
        ),
      ).toContain('composition: the factory is not a plain re-export of the registry file')
    },
    CORPUS_TIMEOUT,
  )
})
