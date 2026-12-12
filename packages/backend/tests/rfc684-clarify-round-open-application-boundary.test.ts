// RFC-684 (RFC-294 S15 batch 5b) — the clarify round open, the designer rerun readiness, the cross-clarify short circuit
// and the workgroup clarify mechanics live in collaboration's application.
//
// HEAD 752ef5deb's `infrastructure/clarify/service.ts` (the round open with its same-round gate run lookup, the designer
// readiness, the short circuit and its stop oracle) and `infrastructure/collaborationWorkgroupClarify.ts` (the live clarify
// permit, the autonomous dismissal) sat in infrastructure with their statements woven in (RFC-294 proposal C10). RFC-684
// moves the use cases to `application/clarify/` (`openRound.ts`, `designerReadiness.ts`, `crossClarifyShortCircuit.ts`,
// `workgroupClarify.ts`), the readiness rule to `domain/clarifyDesignerRerunReadiness.ts`, the ports to
// `application/ports/clarifyRounds.ts` and `humanGatePark.ts`, and leaves the statements, the two runners, the sessions,
// the round projection, the park and the command context factory in `infrastructure/clarify/roundStore.ts`. This guard
// locks:
// ① the placement: the two files are gone and nothing takes them; each moved or new name is declared once, in its file;
//    nothing re-exports one; the runtime mechanics adapter keeps HEAD's one deferred import per site (now the use case),
//    takes the round store's factories and the workgroup use cases statically, and the question dispatch takes the
//    readiness from application with the round store's read port;
// ② the layering: the application files and the two ports take no infrastructure / inbound / composition, no drizzle, no
//    persistence surface or row type, no realtime topic type and no transaction primitive; the domain rule is pure;
// ③ the statements: none outside the round store; its read members hand back the query (the two projections hand back
//    the DTO), its session members are one HEAD call each on the transaction, its runners forward inline once each; it
//    decides nothing;
// ④ the transaction shape: one inline `async (session) =>` callback per runner member, the dismissal's illegal transition
//    thrown inside it, the frames sent after the runner returns (every `node.status` before every
//    `wg.assignment.updated`);
// ⑤ HEAD's order: the round open's clock draw before its first read, the preparation before the park, the projection
//    after it; the short circuit's clock before its runner; the readiness reads every sibling (no early exit) before the
//    rule judges; the permit's dispatch context read outside its try / catch, the directive and count reads inside; the
//    clock draws and the error construction sites per function; the park's and the command context's argument objects.
// Only production files are read (this guard never walks the test tree). Every source judgement has a negative control on
// altered text. Behaviour: `rfc684-clarify-round-open-goldens` replays HEAD's statement streams.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { sourceUnit } from './architecture/census'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const OPEN = `${CO}application/clarify/openRound`
const READINESS = `${CO}application/clarify/designerReadiness`
const SHORT = `${CO}application/clarify/crossClarifyShortCircuit`
const WORKGROUP = `${CO}application/clarify/workgroupClarify`
const PORT = `${CO}application/ports/clarifyRounds`
const PARK = `${CO}application/ports/humanGatePark`
const RULE = `${CO}domain/clarifyDesignerRerunReadiness`
const STORE = `${CO}infrastructure/clarify/roundStore`
const MECHANICS = `${CO}infrastructure/collaborationRuntimeMechanics`
// RFC-689: the question dispatch moved to collaboration's application layer; its read ports (RFC-684's round reads among
// them) are built on the same handle by its store.
const DISPATCH = `${CO}application/questions/questionDispatch`
const DISPATCH_STORE = `${CO}infrastructure/questions/questionDispatchStore`
const OLD = [
  `${CO}infrastructure/clarify/service`,
  `${CO}infrastructure/collaborationWorkgroupClarify`,
]
const USE_CASES = [OPEN, READINESS, SHORT, WORKGROUP]
const APPLICATION = [...USE_CASES, PORT, PARK]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [OPEN]: [
    'CreateSelfRoundArgs',
    'CreateCrossRoundArgs',
    'CreateClarifyRoundArgs',
    'CreateClarifyRoundResult',
    'createClarifyRound',
    'findSelfGateRunForShard',
  ],
  [READINESS]: ['EvaluateDesignerRerunReadinessArgs', 'evaluateDesignerRerunReadiness'],
  [SHORT]: ['DispatchCrossClarifyResult', 'dispatchCrossClarifyNode', 'resolveCrossNodeStopped'],
  [WORKGROUP]: [
    'canRequeueAssignment',
    'countClarifyAsks',
    'isTaskClarifySuppressed',
    'dismissOpenClarifyParksForAutonomous',
  ],
  [RULE]: [
    'DesignerRerunReadinessSource',
    'DesignerRerunReadiness',
    'DesignerReadinessRound',
    'DesignerReadinessSibling',
    'judgeDesignerRerunReadiness',
  ],
  // HEAD's `ClarifyRoundKind` duplicated shared's (`shared/src/schemas/clarify.ts`); the port takes shared's.
  [PORT]: [
    'ClarifyRoundDto',
    'ClarifyRoundReads',
    'CrossClarifyShortCircuitSession',
    'AutonomousDismissalSession',
    'ClarifyRoundTransactions',
    'ClarifyRoundOpenDependencies',
    'CrossClarifyShortCircuitDependencies',
    'AutonomousDismissalFrame',
    'WorkgroupClarifyDependencies',
  ],
  [PARK]: ['HumanGateParkPort'],
  [STORE]: [
    'rowToRound',
    'createClarifyRoundReads',
    'createCrossClarifyShortCircuitSession',
    'createAutonomousDismissalSession',
    'createClarifyRoundTransactions',
    'createHumanGateParkPort',
    'createClarifyRoundOpenDependencies',
    'createCrossClarifyShortCircuitDependencies',
    'createWorkgroupClarifyDependencies',
  ],
}
const MOVED_NAMES = Object.values(MOVED).flat()
/** HEAD's dead exports, deleted with the file. */
const DELETED_NAMES = ['findClarifyNodeIdForAgent']

/** The read port's members: the statements handed back as is, and the two round projections handed back as the DTO. */
const READ_MEMBERS = [
  'selfGateRounds',
  'gateRuns',
  'latestCrossIterations',
  'taskDefinitionContexts',
  'roundById',
  'latestCrossRound',
  'questionerDirective',
  'dispatchContexts',
  'askerDirective',
  'selfRoundAskers',
  // RFC-693: the workgroup ask gate's directive read (its rule moved to `workgroupClarify.ts`).
  'askGateDirective',
]
const PROJECTIONS = ['roundById', 'latestCrossRound']
/** The session members, each one HEAD call on the transaction. */
const SHORT_SESSION = ['fence', 'setNodeRunStatus']
const DISMISSAL_SESSION = [
  'openSelfRounds',
  'parkRunStatus',
  'setNodeRunStatus',
  'cancelRound',
  'requeueAssignments',
]

/** HEAD's error construction sites per function (RFC-662 counts them by code; zod builds the schema's own). */
const ERROR_SITES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  [OPEN]: {
    createClarifyRound: [
      "new ValidationError('clarify-node-run-not-parkable',",
      "new ValidationError('clarify-task-not-found',",
      "new ValidationError('clarify-questions-malformed',",
      "new Error('clarify-open-committed-round-projection-missing')",
    ],
    findSelfGateRunForShard: [],
  },
  [READINESS]: { evaluateDesignerRerunReadiness: [] },
  [SHORT]: { dispatchCrossClarifyNode: [], resolveCrossNodeStopped: [] },
  [WORKGROUP]: {
    isTaskClarifySuppressed: [],
    dismissOpenClarifyParksForAutonomous: [
      'new Error(`illegal workgroup assignment transition awaiting_human -> ${to}`)',
    ],
  },
}

const slash = (path: string) => path.split('\\').join('/')
const parse = (path: string, text: string) => sourceUnit(path, text).source
const read = (rel: string) => readFileSync(join(SRC, `${rel}.ts`), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')
/** The code without its comments (printed from the syntax tree; strings and templates kept), on one line, chains joined. */
const code = (path: string, text: string) =>
  flat(ts.createPrinter({ removeComments: true }).printFile(parse(path, text))).replace(
    /\s+\./g,
    '.',
  )
const count = (body: string, marker: string) => body.split(marker).length - 1
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path)
    return /\.[cm]?tsx?$/.test(entry.name) ? [path] : []
  })
}
const srcPath = (abs: string) => slash(relative(SRC, abs)).replace(/\.[cm]?tsx?$/, '')

/** Top-level declared names (function, class, interface, type alias, enum, const / let). */
function declaredNames(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements) {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name
    )
      names.push(statement.name.text)
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
  }
  return names
}
/** Names a file re-exports from another module (`export { … } from`). */
function reExports(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements)
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements) names.push(element.name.text)
  return names
}
/** Module specifiers (static, type-only, export-from, dynamic `import()`, `import()` types), resolved to src paths. */
function specifiers(
  abs: string,
  text: string,
): { target: string; dynamic: boolean; typeOnly: boolean }[] {
  const out: { target: string; dynamic: boolean; typeOnly: boolean }[] = []
  const resolveSpecifier = (specifier: string) =>
    specifier.startsWith('.')
      ? slash(relative(SRC, resolve(dirname(abs), specifier)))
      : specifier.startsWith('@/')
        ? specifier.slice(2)
        : specifier
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      out.push({
        target: resolveSpecifier(node.moduleSpecifier.text),
        dynamic: false,
        typeOnly: ts.isImportDeclaration(node)
          ? node.importClause?.isTypeOnly === true ||
            (node.importClause?.namedBindings !== undefined &&
              ts.isNamedImports(node.importClause.namedBindings) &&
              node.importClause.name === undefined &&
              node.importClause.namedBindings.elements.length > 0 &&
              node.importClause.namedBindings.elements.every((element) => element.isTypeOnly))
          : node.isTypeOnly,
      })
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    )
      out.push({ target: resolveSpecifier(node.arguments[0].text), dynamic: true, typeOnly: false })
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      out.push({
        target: resolveSpecifier(node.argument.literal.text),
        dynamic: false,
        typeOnly: true,
      })
    ts.forEachChild(node, visit)
  }
  visit(parse(abs, text))
  return out
}

/** What the application files and the two ports may not take. */
function forbidden(rel: string, text: string): string[] {
  return specifiers(join(SRC, `${rel}.ts`), text)
    .filter(
      ({ target, typeOnly }) =>
        /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
        (/(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) &&
          !(typeOnly && /^modules\/[^/]+\/composition\/required-ports$/.test(target))) ||
        /^db(?:\/|$)/.test(target) ||
        /^(?:drizzle-orm|hono|bun:sqlite|ulid)(?:\/|$)/.test(target) ||
        /^(?:node:)?(?:fs|fs\/promises|child_process)$/.test(target) ||
        /^platform\/persistence(?:\/|$)/.test(target) ||
        /^platform\/websocket(?:\/|$)/.test(target) ||
        /^platform\/events\/committed\/(?:runtime|committedEventReads)$/.test(target) ||
        target === 'bootstrap/persistenceSchema',
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Persistence row types, statement builders, transaction primitives and realtime types in a file (comments removed). */
const STATEMENT_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['PersistenceTables', /\bPersistenceTables\b/],
  ['$inferSelect', /\$infer(?:Select|Insert)\b/],
  ['tablesOf(', /\btablesOf\(/],
  ['.select(', /\b(?:db|tx|transaction|reader)\.select(?:Distinct)?\(/],
  ['.update(', /\b(?:db|tx|transaction)\.update\(/],
  ['.insert(', /\b(?:db|tx|transaction)\.insert\(/],
  ['.delete(', /\b(?:db|tx|transaction)\.delete\(/],
  ['sql`', /\bsql`/],
  ['databaseSessionFor(', /\bdatabaseSessionFor\(/],
  ['withTaskExecutionWrite(', /\bwithTaskExecutionWrite\(/],
  ['fenceTaskWrite(', /\bfenceTaskWrite\(/],
  ['parkPreparedHumanGate(', /\bparkPreparedHumanGate\(/],
  ['createCollaborationCommandContext(', /\bcreateCollaborationCommandContext\(/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
  ['taskExecutionParticipants', /\btaskExecutionParticipants\b/],
  ['RealtimeTopicFamily', /\bRealtimeTopicFamily\b/],
  ['.publish(', /\.publish\(/],
]
function statementMarkers(rel: string, text: string): string[] {
  const stripped = code(rel, text)
  return STATEMENT_MARKERS.flatMap(([marker, pattern]) =>
    pattern.test(stripped) ? [`${rel}: ${marker}`] : [],
  )
}
/** What decides in a store: an error import or construction, a `throw`. */
function decisions(rel: string, text: string): string[] {
  const findings: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /errors\//.test(node.moduleSpecifier.text)
    )
      findings.push(`import ${node.moduleSpecifier.text}`)
    if (ts.isThrowStatement(node)) findings.push('throw')
    if (ts.isNewExpression(node) && /Error$/.test(node.expression.getText()))
      findings.push(`new ${node.expression.getText()}`)
    ts.forEachChild(node, visit)
  }
  visit(parse(rel, text))
  return findings
}
/** IO / persistence / application imports, value imports, async code, the clock and process globals in a pure file. */
function impurities(rel: string, text: string): string[] {
  const findings: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (node.moduleSpecifier.text !== '@agent-workflow/shared' ||
        node.importClause?.isTypeOnly !== true)
    )
      findings.push(`import ${node.moduleSpecifier.text}`)
    if (ts.isAwaitExpression(node)) findings.push('await')
    if (
      ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    )
      findings.push('async')
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ['process', 'Bun', 'Date', 'Math', 'performance', 'crypto', 'globalThis'].includes(
        node.expression.text,
      )
    )
      findings.push(`${node.expression.text}.${node.name.text}`)
    ts.forEachChild(node, visit)
  }
  visit(parse(rel, text))
  return findings
}

/** A top-level function declaration. */
function functionNode(rel: string, text: string, name: string) {
  const sf = parse(rel, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  return { sf, fn }
}
/** A top-level function's text, comments removed. */
function functionBody(rel: string, text: string, name: string): string {
  const { sf, fn } = functionNode(rel, text, name)
  return fn === undefined ? '' : code(`${rel}#${name}`, fn.getText(sf))
}
/** `new XxxError(…` sites in a function, by their head (`new ValidationError('code',`). */
const errorSites = (body: string): string[] => [
  ...(body.match(/\bnew \w*Error\((?:'[^']*',|'[^']*'\)|`[^`]*`\))/g) ?? []),
]

/** The members of the object literal a factory returns (method declarations and property assignments). */
function factoryMembers(
  rel: string,
  text: string,
  factory: string,
): Map<string, { readonly async: boolean; readonly body: string; readonly returns: string }> {
  const sf = parse(rel, text)
  const out = new Map<string, { async: boolean; body: string; returns: string }>()
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === factory,
  )
  if (fn?.body === undefined) return out
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node) && ts.isCallExpression(node.parent)) {
      for (const property of node.properties) {
        const name = property.name?.getText(sf) ?? '?'
        if (ts.isMethodDeclaration(property) && property.body !== undefined) {
          const returned = property.body.statements.find(ts.isReturnStatement)
          out.set(name, {
            async:
              ts.getModifiers(property)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ??
              false,
            body: code(name, property.body.getText(sf)),
            returns:
              returned?.expression === undefined ? '' : code(name, returned.expression.getText(sf)),
          })
        } else out.set(name, { async: false, body: code(name, property.getText(sf)), returns: '' })
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(fn.body, visit)
  return out
}

/** The read port: the members; the statements non-async and handed back as is, the two projections async; root handle. */
function readFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createClarifyRoundReads')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...READ_MEMBERS].sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, member] of members) {
    if (/\btx\b/.test(member.body)) findings.push(`${name}: on a transaction`)
    if (PROJECTIONS.includes(name)) {
      if (!member.async) findings.push(`${name}: the projection is not one async member`)
      if (!member.body.includes('rowToRound(')) findings.push(`${name}: no DTO`)
      if (!member.body.includes('readClarifyAnswerProjection(db,'))
        findings.push(`${name}: the answer projection is not on the root handle`)
      continue
    }
    if (member.async) findings.push(`${name}: async`)
    if (/\bawait\b/.test(member.body)) findings.push(`${name}: awaited`)
    if (count(member.body, 'return ') !== 1) findings.push(`${name}: not one call`)
    const statements =
      (/^db\.select\(/.test(member.returns) ? 1 : 0) +
      // The directive store's `get` over task-execution's directive persistence is HEAD's one call.
      count(
        member.returns.replace(
          'createClarifyDirectiveStore(taskExecutionParticipants.',
          'createClarifyDirectiveStore(',
        ),
        'taskExecutionParticipants.create',
      ) +
      count(member.returns, 'createClarifyDirectiveStore(')
    if (statements !== 1) findings.push(`${name}: ${statements} statements`)
  }
  return findings
}
/** A session: its members, one HEAD call each on the transaction handle, non-async, handed back as is. */
function sessionFindings(text: string, factory: string, expected: readonly string[]): string[] {
  const members = factoryMembers(STORE, text, factory)
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...expected].sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, member] of members) {
    if (member.async) findings.push(`${name}: async`)
    if (/\bawait\b/.test(member.body)) findings.push(`${name}: awaited`)
    if (count(member.body, 'return ') !== 1) findings.push(`${name}: not one call`)
    const calls =
      (/^tx\.select\(/.test(member.returns) ? 1 : 0) +
      count(member.returns, 'taskExecutionParticipants.create') +
      count(member.returns, 'fenceTaskWrite(') +
      count(member.returns, 'createClarifyAnswerWritePort(')
    if (calls !== 1) findings.push(`${name}: ${calls} calls`)
    // The transaction handle: the answer write port is built on the root handle and runs on the transaction (HEAD).
    const handles = member.returns.replace('createClarifyAnswerWritePort(db)', '')
    if (/\bdb\b/.test(handles)) findings.push(`${name}: root handle`)
    if (!/\btx\b/.test(member.returns)) findings.push(`${name}: not on the transaction`)
  }
  return findings
}
/** The runner: each member one inline forward to HEAD's primitive, opening its session on the primitive's handle. */
const SHORT_RUNNER =
  'shortCircuit: <T>(body: (session: CrossClarifyShortCircuitSession) => Promise<T>): Promise<T> => withTaskExecutionWrite(db, async (tx) => body(createCrossClarifyShortCircuitSession(tx, input.taskExecutionParticipants)))'
const DISMISSAL_RUNNER =
  'dismissal: <T>(body: (session: AutonomousDismissalSession) => Promise<T>): Promise<T> => databaseSessionFor(db).transaction(async (tx) => body(createAutonomousDismissalSession(db, tx, input.taskExecutionParticipants)))'
function runnerFindings(text: string): string[] {
  const stripped = code(STORE, text)
    .replace(/,\s*\)/g, ')')
    .replace(/\(\s+/g, '(')
  const findings: string[] = []
  if (!stripped.includes(SHORT_RUNNER)) findings.push('shortCircuit is not the inline forward')
  if (!stripped.includes(DISMISSAL_RUNNER)) findings.push('dismissal is not the inline forward')
  if (count(stripped, 'withTaskExecutionWrite(') !== 1) findings.push('not one write primitive')
  if (count(stripped, 'databaseSessionFor(') !== 1) findings.push('not one transaction primitive')
  for (const other of ['.snapshotRead(', '.serializable(', 'withSerializable', 'Aggregate'])
    if (stripped.includes(other)) findings.push(`other primitive ${other}`)
  return findings
}
/**
 * HEAD's park argument object and the command context input (the round store implements both ports). RFC-687: the clock
 * is forwarded only when the caller gives one — the round open always does (its `now`); the review dispatch, which also
 * parks through this port, never did at HEAD 2dbd602 (the park draws it).
 */
const PARK_CALL =
  'return parkPreparedHumanGate({ humanGateOpen: createHumanGateOpenParticipantScope, db: input.db, historyRestrictions: input.historyRestrictions, workspacePresence: input.taskExecutionParticipants.workspacePresence, terminalWorkspacePrune: input.taskExecutionParticipants.terminalWorkspacePrune, content: input.content, prepared: request.prepared,...(request.executionContext === undefined ? {} : { executionContext: request.executionContext }),...(request.now === undefined ? {} : { now: request.now }), });'
const COMMAND_CONTEXT =
  'commandContext: () => createCollaborationCommandContext({ taskExecutionParticipants: input.taskExecutionParticipants, db: input.db, historyRestrictions: input.historyRestrictions, content: input.content, taskRolePolicy: input.taskRolePolicy, taskLock: input.taskLock, })'
function portFindings(text: string): string[] {
  const stripped = code(STORE, text)
  const findings: string[] = []
  if (count(stripped, PARK_CALL) !== 1) findings.push('the park is not HEAD argument object')
  if (count(stripped, 'parkPreparedHumanGate(') !== 1) findings.push('not one park')
  if (count(stripped, COMMAND_CONTEXT) !== 1) findings.push('the command context is not HEAD input')
  if (count(stripped, 'broadcast: (taskId, frame) => input.realtime.publish(taskId, frame)') !== 1)
    findings.push('the broadcast is not the topic publication')
  return findings
}

/** The runner call inside a use case: the inline callback, its first parameter, and where the call ends. */
function runnerCall(rel: string, text: string, fnName: string, member: string) {
  const { sf, fn } = functionNode(rel, text, fnName)
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === member
    )
      calls.push(node)
    ts.forEachChild(node, visit)
  }
  if (fn?.body !== undefined) visit(fn.body)
  const call = calls[0]
  const callback = call?.arguments[0]
  return {
    sf,
    fn,
    calls: calls.length,
    call,
    inline:
      callback !== undefined &&
      (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
      ts.getModifiers(callback)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true &&
      callback.parameters[0]?.name.getText(sf) === 'session',
    callback:
      callback !== undefined && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
        ? callback
        : undefined,
  }
}
const inside = (node: ts.Node, outer: ts.Node | undefined) =>
  outer !== undefined && node.pos >= outer.pos && node.end <= outer.end

/** The dismissal: one inline callback, the illegal transition thrown in it, the frames after the runner, in order. */
function dismissalFindings(text: string): string[] {
  const findings: string[] = []
  const shape = runnerCall(WORKGROUP, text, 'dismissOpenClarifyParksForAutonomous', 'dismissal')
  if (shape.calls !== 1) findings.push(`${shape.calls} runner calls`)
  if (!shape.inline) findings.push('the callback is not an inline async (session) =>')
  const throws: ts.ThrowStatement[] = []
  const broadcasts: { node: ts.CallExpression; type: string }[] = []
  const clocks: ts.Node[] = []
  const visit = (node: ts.Node) => {
    if (ts.isThrowStatement(node)) throws.push(node)
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(shape.sf) === 'dependencies.broadcast'
    ) {
      const frame = node.arguments[1]
      const type =
        frame !== undefined && ts.isObjectLiteralExpression(frame)
          ? (frame.properties
              .find((p) => ts.isPropertyAssignment(p) && p.name.getText(shape.sf) === 'type')
              ?.getText(shape.sf) ?? '')
          : ''
      broadcasts.push({ node, type })
    }
    if (ts.isCallExpression(node) && node.expression.getText(shape.sf) === 'Date.now')
      clocks.push(node)
    ts.forEachChild(node, visit)
  }
  if (shape.fn?.body !== undefined) visit(shape.fn.body)
  if (throws.length !== 1 || !inside(throws[0]!, shape.callback))
    findings.push('the illegal transition is not thrown inside the callback')
  if (broadcasts.length !== 2) findings.push(`${broadcasts.length} broadcasts`)
  for (const { node } of broadcasts)
    if (shape.call === undefined || node.pos < shape.call.end)
      findings.push('a frame before the runner returns')
  if (
    broadcasts.map(({ type }) => type).join() !==
    "type: 'node.status',type: 'wg.assignment.updated'"
  )
    findings.push(`frame order: ${broadcasts.map(({ type }) => type).join(' / ')}`)
  if (clocks.length !== 2 || !clocks.every((clock) => inside(clock, shape.callback)))
    findings.push(`${clocks.length} clock draws, not both in the callback`)
  // Each draw is in its statement's argument object: the cancel's `finishedAt`, the requeue's `updatedAt`.
  const body = functionBody(WORKGROUP, text, 'dismissOpenClarifyParksForAutonomous')
  const cancel = body.slice(body.indexOf('await session.setNodeRunStatus({'))
  if (
    !cancel.startsWith(
      "await session.setNodeRunStatus({ nodeRunId: round.nodeRunId, to: 'canceled', allowedFrom: ['awaiting_human'], extra: { identity: { finishedAt: Date.now(),",
    )
  )
    findings.push('the cancel clock is not in its argument object')
  if (!body.includes("clearAssignee: resolvedMode === 'free_collab', updatedAt: Date.now(), })"))
    findings.push('the requeue clock is not in its argument object')
  return findings
}
/** The dismissal's steps inside the callback, in HEAD's order. */
const DISMISSAL_ORDER = [
  'const resolvedMode = input.mode ?? (await (async () => {',
  'await dependencies.reads.dispatchContexts(input.taskId)',
  'const result = await dependencies.transactions.dismissal(async (session) => {',
  'const open = await session.openSelfRounds(input.taskId);',
  'for (const round of open) {',
  'const parked = await session.parkRunStatus(round.nodeRunId);',
  "if (parked?.status === 'awaiting_human') {",
  'await session.setNodeRunStatus({',
  'await session.cancelRound(round.id);',
  'if (shard === null || parseMsgShardKey(shard) !== null) continue;',
  'const batch = parseBatchShardKey(shard);',
  "if (!canRequeueAssignment('awaiting_human', to)) {",
  'const requeued = await session.requeueAssignments({',
  'for (const run of result.canceledParkRuns) {',
  'for (const assignment of result.requeuedAssignments) {',
]

/** The short circuit: no questioner first, the stop oracle, one clock draw before one inline callback. */
const SHORT_ORDER = [
  'const questionerNodeId = findQuestionerNodeForCrossClarify(args.definition, args.crossClarifyNodeId);',
  "return { kind: 'no-questioner' };",
  'const stopped = await resolveCrossNodeStopped(dependencies.reads, args.taskId, questionerNodeId);',
  'const now = Date.now();',
  'await dependencies.transactions.shortCircuit(async (session) => {',
  'await session.fence({ taskId: args.taskId,...(args.executionContext === undefined ? {} : { context: args.executionContext }), now, });',
  "await session.setNodeRunStatus({ nodeRunId: args.nodeRunId, to: 'done', allowedFrom: ['pending'], reason: 'cross-clarify-persistent-stop', extra: { identity: { finishedAt: now, }, }, });",
  "return { kind: 'short-circuit-stop' };",
  "return { kind: 'awaiting' };",
]
function shortFindings(text: string): string[] {
  const findings: string[] = []
  const shape = runnerCall(SHORT, text, 'dispatchCrossClarifyNode', 'shortCircuit')
  if (shape.calls !== 1) findings.push(`${shape.calls} runner calls`)
  if (!shape.inline) findings.push('the callback is not an inline async (session) =>')
  const body = functionBody(SHORT, text, 'dispatchCrossClarifyNode')
  findings.push(...orderFindings(body, SHORT_ORDER))
  if (count(body, 'Date.now') !== 1) findings.push(`${count(body, 'Date.now')} clock draws`)
  return findings
}

/** The round open: one clock draw before the first read, the preparation, the park, then the projection. */
const OPEN_ORDER = [
  'const now = args.now ?? Date.now;',
  'ClarifyEnvelopeBodySchema.parse({ questions: args.questions })',
  'args.questions.map((question) => ClarifyQuestionSchema.parse(question))',
  'const createdAt = now();',
  'existingRun = await findSelfGateRunForShard(dependencies.reads,',
  "throw new ValidationError('clarify-node-run-not-parkable',",
  'const prior = await dependencies.reads.latestCrossIterations({',
  'const taskRow = (await dependencies.reads.taskDefinitionContexts(args.taskId))[0];',
  "throw new ValidationError('clarify-task-not-found',",
  'validateClarifyMindmap(questions, true)',
  "throw new ValidationError('clarify-questions-malformed', graphError)",
  'const sourceSnapshotDigest = sha256Hex(',
  'const prepared = await prepareClarifyGateOpen(dependencies.commandContext(), {',
  'expectedTaskRevision: taskRow.lifecycleEventRevision,',
  'const executionContext = args.executionContext ?? currentTaskExecutionContext(args.taskId);',
  'await dependencies.park.park({ prepared: prepared.prepared,...(executionContext === undefined ? {} : { executionContext }), now: createdAt, });',
  'const round = await dependencies.reads.roundById(prepared.roundId);',
  "throw new Error('clarify-open-committed-round-projection-missing');",
  "log.warn('cross-clarify envelope truncated to limits',",
]
function openFindings(text: string): string[] {
  const body = functionBody(OPEN, text, 'createClarifyRound')
  const findings = orderFindings(body, OPEN_ORDER)
  if (count(body, 'now()') !== 1) findings.push(`${count(body, 'now()')} clock draws`)
  if (count(body, 'Date.now') !== 1) findings.push('not one clock fallback')
  if (count(body, 'dependencies.commandContext()') !== 1) findings.push('not one command context')
  const lookup = functionBody(OPEN, text, 'findSelfGateRunForShard')
  findings.push(
    ...orderFindings(lookup, [
      'const roundRows = await reads.selfGateRounds({',
      'for (const roundRow of roundRows) {',
      'const runRows = await reads.gateRuns(roundRow.intermediaryNodeRunId);',
      'if (run !== undefined && run.iteration === frame.frameIteration) return run;',
      'return undefined;',
    ]),
  )
  return findings
}

/** The readiness: no siblings → ready before any read; every sibling read (no early exit), then the domain rule. */
function readinessFindings(text: string): string[] {
  const findings: string[] = []
  const body = functionBody(READINESS, text, 'evaluateDesignerRerunReadiness')
  findings.push(
    ...orderFindings(body, [
      'const siblingNodeIds = findCrossClarifyNodesPointingToDesigner(args.definition, args.designerNodeId);',
      'if (siblingNodeIds.length === 0) {',
      'for (const nodeId of siblingNodeIds) {',
      'const latest = await reads.latestCrossRound({',
      'loopIter: args.loopIter,...(args.containerRunId === undefined ? {} : { containerRunId: args.containerRunId }),',
      'siblings.push({ nodeId, latest });',
      'return judgeDesignerRerunReadiness(siblings, args.dispatchedOrigins);',
    ]),
  )
  const { fn } = functionNode(READINESS, text, 'evaluateDesignerRerunReadiness')
  let loops = 0
  const visit = (node: ts.Node) => {
    if (ts.isForOfStatement(node)) {
      loops += 1
      const exits = (inner: ts.Node): boolean =>
        ts.isBreakStatement(inner) ||
        ts.isReturnStatement(inner) ||
        ts.isThrowStatement(inner) ||
        (ts.forEachChild(inner, (child) => (exits(child) ? true : undefined)) ?? false)
      if (exits(node.statement)) findings.push('the sibling loop exits early')
    }
    ts.forEachChild(node, visit)
  }
  if (fn?.body !== undefined) visit(fn.body)
  if (loops !== 1) findings.push(`${loops} loops`)
  return findings
}

/** The permit: the dispatch context read outside the try / catch, the directive and the count inside it. */
function permitFindings(text: string): string[] {
  const findings: string[] = []
  const { sf, fn } = functionNode(WORKGROUP, text, 'isTaskClarifySuppressed')
  let tryBlock: ts.Block | undefined
  const reads: { node: ts.Node; text: string }[] = []
  const visit = (node: ts.Node) => {
    if (ts.isTryStatement(node) && tryBlock === undefined) tryBlock = node.tryBlock
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf)
      if (callee.startsWith('reads.') || callee === 'countClarifyAsks')
        reads.push({ node, text: callee })
    }
    ts.forEachChild(node, visit)
  }
  if (fn?.body !== undefined) visit(fn.body)
  const at = (callee: string) => reads.filter((read) => read.text === callee)
  if (
    at('reads.dispatchContexts').length !== 1 ||
    inside(at('reads.dispatchContexts')[0]!.node, tryBlock)
  )
    findings.push('the dispatch context read is not one read outside the try')
  for (const callee of ['reads.askerDirective', 'countClarifyAsks'])
    if (at(callee).length !== 1 || !inside(at(callee)[0]!.node, tryBlock))
      findings.push(`${callee} is not one read inside the try`)
  return findings
}

function orderFindings(body: string, anchors: readonly string[]): string[] {
  const findings: string[] = []
  let at = -1
  for (const anchor of anchors) {
    if (count(body, anchor) !== 1) {
      findings.push(`${anchor}: ${count(body, anchor)} times`)
      continue
    }
    const next = body.indexOf(anchor)
    if (next < at) findings.push(`${anchor}: out of order`)
    at = Math.max(at, next)
  }
  return findings
}

describe('RFC-684 ① the clarify round use cases moved, nothing forwards them', () => {
  test(
    'the two files are gone; each moved name is declared once, in its new file; nothing re-exports or takes the old paths',
    () => {
      for (const old of OLD) expect([old, existsSync(join(SRC, `${old}.ts`))]).toEqual([old, false])
      const files = walk(SRC).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
      expect(files.length).toBeGreaterThanOrEqual(3000)
      const names = [...MOVED_NAMES, ...DELETED_NAMES]
      const declaredAt: Record<string, string[]> = Object.fromEntries(names.map((n) => [n, []]))
      const reExported: string[] = []
      const takingOld: string[] = []
      for (const file of files) {
        const rel = srcPath(file.path)
        if (names.some((name) => file.text.includes(name))) {
          for (const name of declaredNames(file.path, file.text))
            if (name in declaredAt) declaredAt[name]!.push(rel)
          // `export *` barrels are refused repository-wide by the architecture report's `export-star-barrels` gate.
          for (const name of reExports(file.path, file.text))
            if (names.includes(name)) reExported.push(`${rel}: ${name}`)
        }
        for (const { target } of specifiers(file.path, file.text))
          if (OLD.includes(target.replace(/\.ts$/, ''))) takingOld.push(`${rel} -> ${target}`)
      }
      const expected = {
        ...Object.fromEntries(
          Object.entries(MOVED).flatMap(([file, list]) => list.map((name) => [name, [file]])),
        ),
        ...Object.fromEntries(DELETED_NAMES.map((name) => [name, []])),
      }
      expect(declaredAt).toEqual(expected)
      expect(reExported).toEqual([])
      expect(takingOld).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('the mechanics adapter keeps the import mode HEAD had per site; the question dispatch takes the readiness from application', () => {
    const mechanics = specifiers(join(SRC, `${MECHANICS}.ts`), read(MECHANICS))
    const of = (target: string) =>
      mechanics
        .filter((item) => item.target === target)
        .map((item) => (item.dynamic ? 'dynamic' : 'static'))
    expect(of(OPEN)).toEqual(['dynamic'])
    expect(of(SHORT)).toEqual(['dynamic'])
    expect(of(WORKGROUP)).toEqual(['static'])
    // HEAD took `clarify/service.ts` dynamically at the two sites (one `await import` each) and the workgroup file
    // statically. The deferral never delayed loading at HEAD (the service sat in the boot's static closure through
    // `taskQuestionDispatch.ts`, RFC-689's `application/questions/questionDispatch.ts`); the S15 batches keep each site's
    // import mode. The round store's factories come from
    // the one static import the workgroup use cases need anyway, so each site still awaits exactly one import.
    expect(of(STORE)).toEqual(['static'])
    const mechanicsCode = code(MECHANICS, read(MECHANICS))
    expect(mechanicsCode).toContain(
      "const { createClarifyRound } = await import('../application/clarify/openRound'); const open = createClarifyRoundOpenDependencies({",
    )
    expect(mechanicsCode).toContain(
      "const { dispatchCrossClarifyNode } = await import('../application/clarify/crossClarifyShortCircuit'); return dispatchCrossClarifyNode(createCrossClarifyShortCircuitDependencies({",
    )
    expect(mechanicsCode).toContain('isTaskClarifySuppressed(createClarifyRoundReads({')
    expect(mechanicsCode).toContain(
      'dismissOpenClarifyParksForAutonomous(createWorkgroupClarifyDependencies({',
    )
    const dispatch = specifiers(join(SRC, `${DISPATCH}.ts`), read(DISPATCH))
    expect(dispatch.filter((item) => item.target === READINESS).length).toBe(1)
    expect(dispatch.filter((item) => item.target === STORE).length).toBe(0)
    expect(code(DISPATCH, read(DISPATCH))).toContain(
      'const readiness = await evaluateDesignerRerunReadiness(dependencies.readinessReads, {',
    )
    const dispatchStore = specifiers(join(SRC, `${DISPATCH_STORE}.ts`), read(DISPATCH_STORE))
    expect(dispatchStore.filter((item) => item.target === STORE).length).toBe(1)
    expect(code(DISPATCH_STORE, read(DISPATCH_STORE))).toContain(
      'readinessReads: createClarifyRoundReads(input),',
    )
  })

  test('negative controls: a forwarder, an old-path import, a deferred import made static', () => {
    const probe = join(SRC, CO, 'infrastructure/clarify/rfc684Probe.ts')
    expect(
      reExports(probe, "export { createClarifyRound } from '../../application/clarify/openRound'"),
    ).toEqual(['createClarifyRound'])
    expect(
      specifiers(probe, "import { createClarifyRound } from './service'").map((s) => s.target),
    ).toEqual([OLD[0]!])
    expect(
      specifiers(probe, "const m = await import('../collaborationWorkgroupClarify')").map(
        (s) => s.target,
      ),
    ).toEqual([OLD[1]!])
    const staticOpen =
      read(MECHANICS).replace(
        "const { createClarifyRound } = await import('../application/clarify/openRound')",
        'const createClarifyRound = createClarifyRoundStatic',
      ) +
      "\nimport { createClarifyRound as createClarifyRoundStatic } from '../application/clarify/openRound'\n"
    expect(
      specifiers(join(SRC, `${MECHANICS}.ts`), staticOpen)
        .filter((item) => item.target === OPEN)
        .map((item) => (item.dynamic ? 'dynamic' : 'static')),
    ).toEqual(['static'])
  })
})

describe('RFC-684 ② layering', () => {
  test('the application files and the ports take no infrastructure, persistence, realtime topic or primitive', () => {
    expect(APPLICATION.flatMap((rel) => forbidden(rel, read(rel)))).toEqual([])
    expect([...APPLICATION, RULE].flatMap((rel) => statementMarkers(rel, read(rel)))).toEqual([])
    expect(impurities(RULE, read(RULE))).toEqual([])
    // Positive controls: the use cases take their ports, the shared rules and the platform's errors / hash / logger.
    expect(specifiers(join(SRC, `${OPEN}.ts`), read(OPEN)).map((s) => s.target)).toEqual(
      expect.arrayContaining([
        `${CO}application/ports/clarifyRounds`,
        `${CO}application/commandEntries`,
        'platform/errors/domainErrors',
        'platform/contracts/hash',
        'modules/task-execution/public/participants',
      ]),
    )
    expect(
      specifiers(join(SRC, `${READINESS}.ts`), read(READINESS)).map((s) => s.target),
    ).toContain(RULE)
  })

  test('negative controls: a table, a row type, a realtime topic, a primitive, an impure rule', () => {
    const open = read(OPEN)
    expect(
      forbidden(OPEN, `${open}\nimport { tablesOf } from '@/platform/persistence/sessionTables'\n`),
    ).toEqual([`${OPEN} -> platform/persistence/sessionTables`])
    expect(
      forbidden(
        WORKGROUP,
        `import type { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'\n${read(WORKGROUP)}`,
      ),
    ).toEqual([`${WORKGROUP} -> platform/websocket/broadcaster`])
    expect(
      forbidden(
        PORT,
        `import { createClarifyRoundReads } from '../../infrastructure/clarify/roundStore'\n`,
      ),
    ).toEqual([`${PORT} -> ${STORE}`])
    expect(
      statementMarkers(PORT, 'type R = PersistenceTables["clarifyRounds"]["$inferSelect"]'),
    ).toEqual([`${PORT}: PersistenceTables`, `${PORT}: $inferSelect`])
    expect(
      statementMarkers(
        SHORT,
        'await withTaskExecutionWrite(db, async (tx) => fenceTaskWrite(tx, {}))',
      ),
    ).toEqual([`${SHORT}: withTaskExecutionWrite(`, `${SHORT}: fenceTaskWrite(`])
    expect(statementMarkers(WORKGROUP, 'realtime.publish(taskId, frame)')).toEqual([
      `${WORKGROUP}: .publish(`,
    ])
    expect(impurities(RULE, `${read(RULE)}\nexport const at = () => Date.now()\n`)).toEqual([
      'Date.now',
    ])
    expect(impurities(RULE, `import { sha256Hex } from '@/platform/contracts/hash'\n`)).toEqual([
      'import @/platform/contracts/hash',
    ])
  })
})

describe('RFC-684 ③ the statements live in the round store', () => {
  test('the read port hands back the query (the projections the DTO); the sessions are one call each on the transaction', () => {
    const store = read(STORE)
    expect(readFindings(store)).toEqual([])
    expect(sessionFindings(store, 'createCrossClarifyShortCircuitSession', SHORT_SESSION)).toEqual(
      [],
    )
    expect(sessionFindings(store, 'createAutonomousDismissalSession', DISMISSAL_SESSION)).toEqual(
      [],
    )
    expect(runnerFindings(store)).toEqual([])
    expect(portFindings(store)).toEqual([])
    expect(decisions(STORE, store)).toEqual([])
  })

  test('negative controls: an awaited read, a second statement, the root handle in a session, a wrapped runner, a decision', () => {
    const store = read(STORE)
    const awaited = store.replace(
      '    gateRuns(runId) {\n      return taskExecutionParticipants',
      '    async gateRuns(runId) {\n      return await taskExecutionParticipants',
    )
    expect(awaited).not.toBe(store)
    expect(readFindings(awaited)).toEqual(['gateRuns: async', 'gateRuns: awaited'])
    const onTx = store.replace(
      'return taskExecutionParticipants.createNodeRunQueries(tx).readFields(nodeRunId, [',
      'return taskExecutionParticipants.createNodeRunQueries(db).readFields(nodeRunId, [',
    )
    expect(onTx).not.toBe(store)
    expect(sessionFindings(onTx, 'createAutonomousDismissalSession', DISMISSAL_SESSION)).toEqual([
      'parkRunStatus: root handle',
      'parkRunStatus: not on the transaction',
    ])
    const wrapped = store.replace(
      'databaseSessionFor(db).transaction(async (tx) =>',
      'databaseSessionFor(db).serializable(async (tx) =>',
    )
    expect(runnerFindings(wrapped)).toEqual([
      'dismissal is not the inline forward',
      'other primitive .serializable(',
    ])
    const parkWithoutDb = store.replace(
      '        db: input.db,\n        historyRestrictions',
      '        historyRestrictions',
    )
    expect(parkWithoutDb).not.toBe(store)
    expect(portFindings(parkWithoutDb)).toEqual(['the park is not HEAD argument object'])
    expect(decisions(STORE, `${store}\nexport function x() { throw new Error('no') }\n`)).toEqual([
      'throw',
      'new Error',
    ])
  })
})

describe('RFC-684 ④⑤ transaction shape and HEAD order', () => {
  test('callbacks inline, refusals inside, frames after; clocks, order and error construction sites per function', () => {
    expect(openFindings(read(OPEN))).toEqual([])
    expect(readinessFindings(read(READINESS))).toEqual([])
    expect(shortFindings(read(SHORT))).toEqual([])
    const workgroup = read(WORKGROUP)
    expect(dismissalFindings(workgroup)).toEqual([])
    expect(
      orderFindings(
        functionBody(WORKGROUP, workgroup, 'dismissOpenClarifyParksForAutonomous'),
        DISMISSAL_ORDER,
      ),
    ).toEqual([])
    expect(permitFindings(workgroup)).toEqual([])
    for (const [rel, functions] of Object.entries(ERROR_SITES)) {
      const text = read(rel)
      for (const [name, sites] of Object.entries(functions))
        expect([rel, name, errorSites(functionBody(rel, text, name))]).toEqual([
          rel,
          name,
          [...sites],
        ])
    }
    for (const rel of USE_CASES)
      expect([rel, count(code(rel, read(rel)), 'ulid')]).toEqual([rel, 0])
    expect(count(code(READINESS, read(READINESS)), 'Date.now')).toBe(0)
  })

  test('negative controls: a split callback, a throw outside, a clock after the first read, an extra draw, an early exit', () => {
    const workgroup = read(WORKGROUP)
    const named = workgroup.replace(
      'const result = await dependencies.transactions.dismissal(async (session) => {',
      'const result = await dependencies.transactions.dismissal(dismissBody)\n  async function dismissBody(session: AutonomousDismissalSession) {',
    )
    expect(dismissalFindings(named)).toContain('the callback is not an inline async (session) =>')
    const outside = workgroup
      .replace(
        "      if (!canRequeueAssignment('awaiting_human', to)) {\n        throw new Error(`illegal workgroup assignment transition awaiting_human -> ${to}`)\n      }\n",
        '',
      )
      .replace(
        '  for (const run of result.canceledParkRuns) {',
        "  if (!canRequeueAssignment('awaiting_human', 'open')) throw new Error(`illegal workgroup assignment transition awaiting_human -> open`)\n  for (const run of result.canceledParkRuns) {",
      )
    expect(outside).not.toBe(workgroup)
    expect(dismissalFindings(outside)).toContain(
      'the illegal transition is not thrown inside the callback',
    )
    const early = workgroup.replace(
      '      for (const id of requeued) requeuedAssignments.push({ id, to })\n',
      "      for (const id of requeued) requeuedAssignments.push({ id, to })\n      dependencies.broadcast(input.taskId, { id: -1, type: 'wg.assignment.updated', assignmentId: 'x', status: to })\n",
    )
    expect(dismissalFindings(early)).toContain('a frame before the runner returns')
    const swapped = workgroup.replace(
      "type: 'node.status',",
      "type: 'wg.assignment.updated' as 'node.status',",
    )
    expect(dismissalFindings(swapped).some((finding) => finding.startsWith('frame order'))).toBe(
      true,
    )
    const stale = workgroup.replace('updatedAt: Date.now(),', 'updatedAt: 0,')
    expect(dismissalFindings(stale)).toContain('1 clock draws, not both in the callback')
    const open = read(OPEN)
    const late = open
      .replace('  const createdAt = now()\n', '')
      .replace(
        '  const truncationWarningsJson =',
        '  const createdAt = now()\n  const truncationWarningsJson =',
      )
    expect(late).not.toBe(open)
    expect(openFindings(late).some((finding) => finding.endsWith(': out of order'))).toBe(true)
    const twice = open.replace(
      'now: createdAt,\n  })\n  const committedHere',
      'now: now(),\n  })\n  const committedHere',
    )
    expect(twice).not.toBe(open)
    expect(openFindings(twice)).toContain('2 clock draws')
    const code684 = open.replace("'clarify-task-not-found'", "'task-not-found'")
    expect(errorSites(functionBody(OPEN, code684, 'createClarifyRound'))).not.toEqual(
      ERROR_SITES[OPEN]!['createClarifyRound'],
    )
    const readiness = read(READINESS)
    const exits = readiness.replace(
      '    siblings.push({ nodeId, latest })\n',
      '    siblings.push({ nodeId, latest })\n    if (latest === undefined) break\n',
    )
    expect(readinessFindings(exits)).toContain('the sibling loop exits early')
    const widened = workgroup.replace(
      '  const row = (await reads.dispatchContexts(input.taskId))[0]\n  if (row?.config === null || row?.config === undefined) return false\n  try {\n',
      '  try {\n  const row = (await reads.dispatchContexts(input.taskId))[0]\n  if (row?.config === null || row?.config === undefined) return false\n',
    )
    expect(widened).not.toBe(workgroup)
    expect(permitFindings(widened)).toEqual([
      'the dispatch context read is not one read outside the try',
    ])
    const short = read(SHORT)
    const lateClock = short
      .replace('    const now = Date.now()\n', '')
      .replace(
        '    await dependencies.transactions.shortCircuit(async (session) => {\n',
        '    await dependencies.transactions.shortCircuit(async (session) => {\n      const now = Date.now()\n',
      )
    expect(lateClock).not.toBe(short)
    expect(
      shortFindings(lateClock).some(
        (finding) => finding.includes('out of order') || finding.includes('0 times'),
      ),
    ).toBe(true)
  })
})
