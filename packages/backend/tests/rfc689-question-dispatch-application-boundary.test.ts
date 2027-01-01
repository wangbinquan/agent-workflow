// RFC-689 (RFC-294 S15 batch 7b) — the question dispatch lives in collaboration's application.
//
// HEAD fdde7a191's `infrastructure/taskQuestionDispatch.ts` held the question dispatch — the decision entry (its committed
// replay before lock B, the legacy gate seed, the in-transaction replay), the automatic and deferred entries, the locked
// read → plan → commit pipeline with its one large transaction, and the borrow resolution — with its statements woven in
// (RFC-294 proposal C10). RFC-689 moves the use cases to `application/questions/questionDispatch.ts`, the pure rules to
// `domain/questionDispatchPlan.ts`, the ports to `application/ports/questionDispatch.ts`, and leaves the statements in
// `infrastructure/questions/questionDispatchStore.ts` (reads, runner, session, store, dependency factory). This guard locks:
// ① the placement: the old file is gone (no forwarding module); each moved or new name is declared once, in its file (the
//    homonyms named); the decision command and the runtime mechanics defer ONE import each — their entry, which binds the
//    use case to its factory statically (RFC-685 implementation gate N1) — and RFC-683's decision command, DAG tick and
//    route seal likewise (their two sequential deferred imports are unified here; the seal is the design gate's N3);
//    RFC-683's dispatch members call the use cases statically;
// ② the layering: the application and domain files take no infrastructure / inbound / composition (beyond
//    `required-ports` types), no drizzle, no persistence surface or row type, no transaction primitive, no publication or
//    output helper, and hold no module-level state (RFC-673); the domain file is pure;
// ③ the statements: none outside the store; the read members hand back their one call on the root handle, the session
//    members one HEAD call each on the transaction; the runner forwards inline once; the store decides nothing;
// ④ the transaction shape and lock B: one inline callback; the three 409s (`task-terminal`, the stale gate revision, the
//    uncommitted same-key operation) and the three sentinels thrown inside it; the sentinels mapped by the `catch` around
//    the runner; lock B held five times (the automatic entry's pipeline, the decision entry's pipeline after its replay
//    read, the deferred entry's selection + pipeline + marker clear, and the selection + pipeline for nodes that nothing
//    brings to run any more);
// ⑤ HEAD's order: the clock and id draws (count and place); the error construction sites per function (RFC-662 counts them
//    by code: 20 in all, the unreachable multi-borrow among them); the after-commit order (nothing committed → empty;
//    barrier only on a fresh decision; publication always; the in-transaction replay's copy; the log with its name,
//    message and field order); the frontier mint plans' one `Promise.all`; the unordered reads keep no `ORDER BY`;
// ⑥ RFC-633: HEAD signalled none of the dispatch's writes through the facts hint, and no member adds one.
// Only production files are read (this guard never walks the test tree). Every source judgement has a negative control on
// altered text. Behaviour: `rfc689-question-dispatch-goldens` replays HEAD's statement streams.
import { existsSync } from 'node:fs'
import {
  backendBoundaryFiles,
  boundaryDeclaredNames,
  parseBackendBoundarySource,
  readBackendBoundaryText,
} from './architecture/applicationBoundaryHelpers'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const USE_CASE = `${CO}application/questions/questionDispatch`
const PORT = `${CO}application/ports/questionDispatch`
const DOMAIN = `${CO}domain/questionDispatchPlan`
const STORE = `${CO}infrastructure/questions/questionDispatchStore`
const ENTRY = `${CO}infrastructure/questions/questionDispatchEntry`
const BORROW_ENTRY = `${CO}infrastructure/questions/questionBorrowEntry`
const CLARIFY_ENTRY = `${CO}infrastructure/clarify/clarifyDecisionEntry`
const TICK_ENTRY = `${CO}infrastructure/clarify/deferredDispatchEntry`
const SEAL_ENTRY = `${CO}infrastructure/clarify/clarifySealEntry`
const OLD = `${CO}infrastructure/taskQuestionDispatch`
const COMMAND = `${CO}infrastructure/questionDispatchCommand`
const MECHANICS = `${CO}infrastructure/collaborationRuntimeMechanics`
const CLARIFY_COMMAND = `${CO}infrastructure/clarifyDecisionCommand`
const DAG = `${CO}infrastructure/taskDagCollaborationOperations`
const ROUTES = `${CO}infrastructure/collaborationRouteOperations`
const SEAL = `${CO}application/clarify/sealRound`
const SEAL_STORE = `${CO}infrastructure/clarify/sealStore`
const AUTO = `${CO}application/clarify/autoDispatch`
const AUTO_STORE = `${CO}infrastructure/clarify/autoDispatchStore`
const APPLICATION = [USE_CASE, PORT]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [DOMAIN]: [
    'DispatchedRerun',
    'DispatchTaskQuestionsResult',
    'DispatchTaskQuestionsDecisionResult',
    'QuestionDispatchTargets',
    'QuestionDispatchShardSource',
    'questionDispatchPayload',
    'decisionResultFromEnvelope',
    'parseDefinition',
    'effectiveTarget',
    'homeTarget',
    'entryOriginIds',
    'mapEntryShards',
    'isStillToReadItsAnswers',
    'isBorrowHomeFor',
    'resolveNodeAgentName',
    'resolveNodeAgentId',
    'LedgerResolution',
    'CLOSED_LEDGER',
    'ledgerDesc',
  ],
  [PORT]: [
    'DispatchTaskQuestionsActor',
    'DispatchTaskQuestionsCommittedEventIdentity',
    'DispatchTaskQuestionsDecisionArgs',
    'QuestionDispatchOperationRow',
    'QuestionDispatchTaskContext',
    'QuestionDispatchBorrowRound',
    'QuestionDispatchReads',
    'QuestionDispatchJournalPorts',
    'QuestionDispatchEventIdentity',
    'QuestionDispatchDecisionEvent',
    'QuestionDispatchCommittedEvent',
    'QuestionDispatchNodeRunMint',
    'QuestionDispatchSession',
    'QuestionDispatchStore',
    'QuestionDispatchDependencies',
  ],
  [USE_CASE]: [
    'DispatchRunRow',
    'log',
    'PreparedQuestionDispatchDecision',
    'TaskQuestionRow',
    'EMPTY_RESULT',
    'replayCommittedQuestionDispatch',
    'ensureLegacyQuestionGateRevision',
    'ConcurrentClaim',
    'NodeDispatchInFlight',
    'TargetChanged',
    'CAUSE_PRIORITY',
    'assertRequestedEntriesSealed',
    'resolveEntryShardKeys',
    'dispatchTaskQuestions',
    'dispatchTaskQuestionsWithDecision',
    'dispatchDeferredTaskQuestions',
    'selectDispatchBatch',
    'planDispatchFrontier',
    'planBatch',
    'dispatchTaskQuestionsLocked',
    'prepareQuestionDispatchDecision',
    'commitDispatchPlan',
    'OpenDispatchInputs',
    'OpenDispatchBlocker',
    'findOpenDispatchTarget',
    'findWhatWasSentBefore',
    'resolveBorrowForNode',
    'resolveDeferredSelfQuestionerBorrowForNode',
    'resolveDesignerBorrowForNode',
    'assertSafeFrontierTarget',
    'assertDesignerReady',
    'FrontierMintPlan',
    'buildFrontierMintPlan',
  ],
  [STORE]: [
    '_Same',
    'OperationRow',
    'RoundRow',
    '_OPERATION_IS_THE_ROW',
    '_BORROW_ROUND_IS_THE_ROW',
    '_DECISION_EVENT_IS_THE_INPUT',
    '_QUESTION_EVENT_IS_THE_INPUT',
    'Handle',
    'QuestionDispatchDependencyInput',
    'createQuestionDispatchReads',
    'journalOf',
    'createQuestionDispatchSession',
    'createQuestionDispatchStore',
    'createQuestionDispatchDependencies',
  ],
  [ENTRY]: ['dispatchQuestionsWithDecision'],
  [BORROW_ENTRY]: ['resolveQuestionBorrowForNode'],
  [CLARIFY_ENTRY]: ['submitClarifyDecisionCommand'],
  [TICK_ENTRY]: ['dispatchDeferredQuestions'],
  [SEAL_ENTRY]: ['sealClarifyRoundQuestions'],
}
/** Unrelated declarations that share a moved name (they predate RFC-689), pinned one by one. */
const HOMONYMS: Readonly<Record<string, readonly string[]>> = {
  // The command entry the routes and MCP call (it reaches the decision through the command port).
  dispatchTaskQuestions: [`${CO}application/commandEntries`],
  parseDefinition: ['modules/task-execution/domain/repairOptions'],
  EMPTY_RESULT: ['modules/task-execution/application/taskIdleTimeoutReaper'],
  log: ['*'],
  Handle: ['*'],
  _Same: ['*'],
  OperationRow: ['*'],
  RoundRow: ['*'],
  TaskQuestionRow: ['*'],
  DispatchRunRow: ['*'],
}
/** The names whose declaration count is checked repository-wide (file-local helpers are not). */
const UNIQUE_NAMES = Object.values(MOVED)
  .flat()
  .filter((name) => !(HOMONYMS[name] ?? []).includes('*'))

const READ_MEMBERS = [
  'replayOperations',
  'deferredEntryIds',
  'dispatchContexts',
  'requestedEntries',
  'roundStatuses',
  'roundShards',
  'openDesignerEntries',
  'originFrames',
  'dispatchedEntries',
  'listDispatchFacts',
  'isTaskDriven',
  'runIdsWithOutput',
  'targetRuns',
  'targetFamilyHistory',
  'latestGateRevision',
  'entryOrigin',
  'hasDispatchedEntry',
  'dispatchedDesignerEntries',
  'dispatchedAskerEntries',
  'roundsOfOrigins',
]
/** The reads HEAD issued without `ORDER BY` (their order is the row order). */
const UNORDERED_READS = READ_MEMBERS.filter(
  (name) => !['replayOperations', 'latestGateRevision'].includes(name),
)
const SESSION_MEMBERS = [
  'lockTask',
  'taskContexts',
  'latestGateRevision',
  'beginOperation',
  'markOperationPrepared',
  'commitOperation',
  'completeOperation',
  'claimCheck',
  'listDispatchFacts',
  'runsWithOutput',
  'dispatchedEntries',
  'roundShards',
  'stampDispatched',
  'stampDeferredMarkers',
  'stampStaged',
  'nodeRunMint',
  'bindTriggerRun',
  'stampSealed',
  'humanGateProjection',
  'acceptGateDecision',
  'appendDecisionEvent',
  'appendQuestionDispatchEvent',
  'appendNodeStatusEvent',
]
/** The error construction sites per use case function, in order (RFC-662 counts them by code: 20 in all). */
const ERROR_SITES: Readonly<Record<string, readonly string[]>> = {
  replayCommittedQuestionDispatch: ["new ConflictError('human-gate-idempotency-conflict'"],
  assertRequestedEntriesSealed: ['new ConflictError(TASK_QUESTION_CONFLICT.notSealed'],
  dispatchTaskQuestionsWithDecision: [
    "new ValidationError('entry-ids-required'",
    "new ConflictError('question-dispatch-conflict'",
  ],
  planDispatchFrontier: ['new ConflictError(TASK_QUESTION_CONFLICT.snapshotUnparseable'],
  planBatch: ['new ConflictError(TASK_QUESTION_CONFLICT.nodeDispatchInFlight'],
  dispatchTaskQuestionsLocked: [
    "new NotFoundError('task-not-found'",
    "new ValidationError('workgroup-question-without-leader'",
    "new ValidationError('workgroup-member-shardless-dispatch'",
    'new ConflictError(TASK_QUESTION_CONFLICT.roundMultiTarget',
  ],
  commitDispatchPlan: [
    "new ConflictError('task-terminal'",
    "new ConflictError('human-gate-operation-stale'",
    "new ConflictError('human-gate-operation-conflict'",
    'new ConflictError(TASK_QUESTION_CONFLICT.nodeDispatchInFlight',
    'new ConflictError(TASK_QUESTION_CONFLICT.targetChanged',
  ],
  resolveBorrowForNode: ['new ConflictError(TASK_QUESTION_CONFLICT.borrowLedgerConflict'],
  // Unreachable (both ledgers keep only entries whose `override ?? default` is the node, so `isBorrowHomeFor` is false):
  // moved verbatim, pinned here.
  resolveDeferredSelfQuestionerBorrowForNode: [
    'new ConflictError(TASK_QUESTION_CONFLICT.homeMultiBorrow',
  ],
  assertSafeFrontierTarget: ['new ConflictError(TASK_QUESTION_CONFLICT.unsafeDispatchTarget'],
  assertDesignerReady: ['new ConflictError(TASK_QUESTION_CONFLICT.designerNotReady'],
  buildFrontierMintPlan: ['new ConflictError(TASK_QUESTION_CONFLICT.unsafeDispatchTarget'],
}

const slash = (path: string) => path.split('\\').join('/')
const parse = parseBackendBoundarySource
const read = readBackendBoundaryText
const flat = (text: string) => text.replace(/\s+/g, ' ')
/** The code without its comments (printed from the syntax tree; strings and templates kept), on one line, chains joined. */
const code = (path: string, text: string) =>
  flat(ts.createPrinter({ removeComments: true }).printFile(parse(path, text))).replace(
    /\s+\./g,
    '.',
  )
const count = (body: string, marker: string) => body.split(marker).length - 1

/** Top-level declared names (function, class, interface, type alias, enum, const / let). */
const declaredNames = boundaryDeclaredNames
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
interface Site {
  readonly target: string
  readonly dynamic: boolean
  readonly typeOnly: boolean
}
/** Module specifiers (static, type-only, export-from, dynamic `import()`), as src paths. */
function specifiers(abs: string, text: string): Site[] {
  const out: Site[] = []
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
    ts.forEachChild(node, visit)
  }
  visit(parse(abs, text))
  return out
}
/** What an application or domain file may not take. */
function forbidden(rel: string, text: string): string[] {
  return specifiers(join(SRC, `${rel}.ts`), text)
    .filter(
      ({ target, typeOnly }) =>
        /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
        (/(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) &&
          !(typeOnly && /^modules\/[^/]+\/composition\/required-ports$/.test(target))) ||
        /^(?:drizzle-orm|hono|bun:sqlite)(?:\/|$)/.test(target) ||
        /^(?:node:)?(?:fs|fs\/promises|child_process|path)$/.test(target) ||
        /^platform\/persistence(?:\/|$)/.test(target) ||
        /^platform\/websocket(?:\/|$)/.test(target) ||
        /^platform\/content(?:\/|$)/.test(target) ||
        /^platform\/events\/committed\/(?:runtime|committedEventReads)$/.test(target) ||
        target === 'bootstrap/persistenceSchema',
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Persistence row types, statement builders, transaction primitives and the forwarded helpers (comments removed). */
const STATEMENT_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['PersistenceTables', /\bPersistenceTables\b/],
  ['PersistenceDb', /\bPersistence(?:Db|Tx)\b/],
  ['$inferSelect', /\$infer(?:Select|Insert)\b/],
  ['tablesOf(', /\btablesOf\(/],
  ['first(', /\bfirst\(/],
  ['.select(', /\b(?:db|tx|transaction)\.select(?:Distinct)?\(/],
  ['.update(', /\b(?:db|tx|transaction)\.update\(/],
  ['.insert(', /\b(?:db|tx|transaction)\.insert\(/],
  ['.delete(', /\b(?:db|tx|transaction)\.delete\(/],
  ['databaseSessionFor(', /\bdatabaseSessionFor\(/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
  ['taskExecutionParticipants', /\btaskExecutionParticipants\b/],
  ['DatabaseHumanGateOperationJournal', /\bDatabaseHumanGateOperationJournal\b/],
  ['publishCommittedEventsAfterCommit(', /\bpublishCommittedEventsAfterCommit\(/],
  ['append…CommittedEvent(', /\bappend\w*CommittedEvent\(/],
  ['runIdsWithOutput(db', /\brunIdsWithOutput\(db\b/],
  ['createClarifyRoundReads(', /\bcreateClarifyRoundReads\(/],
  ['createTaskQuestionBoardReads(', /\bcreateTaskQuestionBoardReads\(/],
]
function statementMarkers(rel: string, text: string): string[] {
  const stripped = code(rel, text)
  return STATEMENT_MARKERS.flatMap(([marker, pattern]) =>
    pattern.test(stripped) ? [`${rel}: ${marker}`] : [],
  )
}
/** Module-level state in an application / domain file: a top-level `let`, or a mutable container held at the top. */
function moduleState(rel: string, text: string): string[] {
  const findings: string[] = []
  for (const statement of parse(rel, text).statements) {
    if (!ts.isVariableStatement(statement)) continue
    const isLet = (statement.declarationList.flags & ts.NodeFlags.Let) !== 0
    for (const declaration of statement.declarationList.declarations) {
      const name = declaration.name.getText()
      if (isLet) findings.push(`let ${name}`)
      const init = declaration.initializer?.getText() ?? ''
      if (/^new (?:Map|WeakMap|Set|Array)\b|^\[\]$|^\{\}$/.test(init))
        findings.push(`state ${name}`)
    }
  }
  return findings
}
/** What decides in an infrastructure file: an error import or construction, a `throw`. */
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
/** IO, clock, async code and process globals in the domain file. */
function impurities(rel: string, text: string): string[] {
  const findings: string[] = []
  const allowedImports = new Set(['@agent-workflow/shared'])
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !allowedImports.has(node.moduleSpecifier.text) &&
      !node.moduleSpecifier.text.startsWith('./')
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
      ['process', 'Bun', 'Date', 'performance', 'crypto', 'globalThis'].includes(
        node.expression.text,
      )
    )
      findings.push(`${node.expression.text}.${node.name.text}`)
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'ulid'
    )
      findings.push('ulid(')
    ts.forEachChild(node, visit)
  }
  visit(parse(rel, text))
  return findings
}
/** A top-level function's text, comments removed. */
function functionBody(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  return fn === undefined ? '' : code(`${rel}#${name}`, fn.getText(sf))
}
/** `new XxxError(<code>` sites in a body, by their head (the code argument: a literal, a template or a constant). */
const errorSites = (body: string): string[] =>
  body.match(/\bnew \w*Error\((?:'[^']*'|`[^`]*`|[\w.]+)/g) ?? []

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
const sameMembers = (actual: Iterable<string>, expected: readonly string[]) =>
  JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort())

/** The read port: exactly its members, each non-async, on the root handle, handing back one call. */
function readFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createQuestionDispatchReads')
  const findings: string[] = []
  if (!sameMembers(members.keys(), READ_MEMBERS))
    findings.push(`members: ${[...members.keys()].join(', ')}`)
  for (const [name, member] of members) {
    if (member.async) findings.push(`${name}: async`)
    if (/\btx\b|\bawait\b/.test(member.body)) findings.push(`${name}: awaited or on a transaction`)
    if (/\bif \(|\bfor \(|\bthrow\b/.test(member.body)) findings.push(`${name}: decides`)
    if (count(member.body, 'return ') !== 1) findings.push(`${name}: not one call`)
    const calls =
      (/^db\.select\(/.test(member.returns) ? 1 : 0) +
      (/^first\(db\.select\(/.test(member.returns) ? 1 : 0) +
      count(member.returns, 'taskExecutionParticipants.create') +
      count(member.returns, 'runIdsWithOutput(db,')
    if (calls !== 1) findings.push(`${name}: ${calls} calls`)
  }
  return findings
}
/** The session: exactly its members, each on the transaction, one HEAD call each, deciding nothing. */
function sessionFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createQuestionDispatchSession')
  const findings: string[] = []
  if (!sameMembers(members.keys(), SESSION_MEMBERS))
    findings.push(`members: ${[...members.keys()].join(', ')}`)
  for (const [name, member] of members) {
    if (member.async) findings.push(`${name}: async`)
    if (/\bdb\b/.test(member.body)) findings.push(`${name}: on the root handle`)
    if (/\bif \(|\bfor \(|\bthrow\b|\bawait\b/.test(member.body)) findings.push(`${name}: decides`)
    const calls =
      (/^tx\.(?:select|update)\(/.test(member.returns) ? 1 : 0) +
      (/^taskHumanGate\.lockTask\(/.test(member.returns) ? 1 : 0) +
      count(member.returns, 'taskExecutionParticipants.create') +
      (/^journalOf\(journal\)\.\w+\(\{ tx,/.test(member.returns) ? 1 : 0) +
      (/^append\w+CommittedEvent\(tx, input\)/.test(member.returns.trim()) ? 1 : 0)
    if (calls !== 1) findings.push(`${name}: ${calls} calls`)
    if (/taskExecutionParticipants\.create\w+\((?!tx\))/.test(member.returns))
      findings.push(`${name}: a participant not on the transaction`)
  }
  // The human-gate persistence participant is built once per session (HEAD built it first in the callback).
  const factory = functionBody(STORE, text, 'createQuestionDispatchSession')
  if (
    !factory.includes(
      'const taskHumanGate = taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx);',
    )
  )
    findings.push('the persistence participant is not built with the session')
  return findings
}
/** The store: the runner forwards inline once; the one write on the root handle; nothing else. */
const RUNNER =
  'transaction: <T>(body: (session: QuestionDispatchSession) => Promise<T>): Promise<T> => databaseSessionFor(db).transaction(async (tx) => body(createQuestionDispatchSession(tx, taskExecutionParticipants)))'
function storeFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createQuestionDispatchStore')
  const findings: string[] = []
  if (!sameMembers(members.keys(), ['transaction', 'clearDeferredMarkers']))
    findings.push(`members: ${[...members.keys()].join(', ')}`)
  const all = code(STORE, text)
    .replace(/,\s*\)/g, ')')
    .replace(/\(\s+/g, '(')
  if (count(all, RUNNER) !== 1) findings.push('the runner is not the inline forward')
  if (count(code(STORE, text), 'databaseSessionFor(') !== 1)
    findings.push('not one transaction primitive')
  const clear = members.get('clearDeferredMarkers')
  if (
    clear === undefined ||
    !/^db\.update\(taskQuestions\)\.set\(\{ autoDispatchDeferredAt: null, updatedAt \}\)/.test(
      clear.returns,
    ) ||
    /\btx\b|\bDate\.now\(/.test(clear.body)
  )
    findings.push('clearDeferredMarkers: not the one root write with the given instant')
  // The dependencies: the barrier and the publication forwarded from the modules RFC-683's goldens observe (root handle).
  const dependencies = factoryMembers(STORE, text, 'createQuestionDispatchDependencies')
  if (
    dependencies.get('waitAtHumanGateDecisionCommitBarrier')?.returns.trim().replace(/;$/, '') !==
    'waitAtHumanGateDecisionCommitBarrier(barrier)'
  )
    findings.push('the barrier is not forwarded')
  if (
    dependencies.get('publishAfterCommit')?.returns.trim().replace(/;$/, '') !==
    'publishCommittedEventsAfterCommit(db, eventRefs)'
  )
    findings.push('the publication is not on the root handle')
  return findings
}
/** The unordered reads keep no `ORDER BY`; the two ordered ones keep theirs. */
function orderFindings(text: string): string[] {
  const reads = factoryMembers(STORE, text, 'createQuestionDispatchReads')
  const findings = UNORDERED_READS.filter((name) =>
    /\.orderBy\(/.test(reads.get(name)?.body ?? '.orderBy('),
  ).map((name) => `${name}: ordered`)
  if (
    !/\.orderBy\(desc\(collaborationGateOperations\.createdAt\)\)/.test(
      reads.get('replayOperations')?.body ?? '',
    )
  )
    findings.push('replayOperations: not newest first')
  if (
    !/\.orderBy\(desc\(collaborationGateOperations\.resultGateRevision\)\)\.limit\(1\)/.test(
      reads.get('latestGateRevision')?.body ?? '',
    )
  )
    findings.push('latestGateRevision: not the latest revision')
  return findings
}

/** The commit's runner call: its callback and what follows the `try` around it. */
function commitShape(text: string): { callback: string; catchClause: string; after: string } {
  const body = functionBody(USE_CASE, text, 'commitDispatchPlan')
  const runner = body.indexOf('await dependencies.store.transaction(async (session) => {')
  const catchAt = body.indexOf('} catch (e) {', runner)
  const afterAt = body.indexOf('if (!committed) return EMPTY_RESULT;', catchAt)
  return {
    callback: runner < 0 || catchAt < 0 ? '' : body.slice(runner, catchAt),
    catchClause: catchAt < 0 || afterAt < 0 ? '' : body.slice(catchAt, afterAt),
    after: afterAt < 0 ? '' : body.slice(afterAt),
  }
}
/** The transaction shape: one inline callback, the refusals and sentinels inside it, the mapping in the `catch`. */
function shapeFindings(text: string): string[] {
  const findings: string[] = []
  const all = code(USE_CASE, text)
  if (count(all, 'store.transaction(') !== 1)
    findings.push(`${count(all, 'store.transaction(')} runner calls`)
  const { callback, catchClause } = commitShape(text)
  if (callback === '') findings.push('the runner is not called with an inline callback')
  for (const refusal of [
    "new ConflictError('task-terminal'",
    "new ConflictError('human-gate-operation-stale'",
    "new ConflictError('human-gate-operation-conflict'",
    'throw new ConcurrentClaim()',
    'throw new TargetChanged(c.id)',
    'throw new NodeDispatchInFlight(blocker)',
  ])
    if (count(callback, refusal) !== 1)
      findings.push(`${refusal} is not thrown inside the callback`)
  for (const mapping of [
    'if (e instanceof ConcurrentClaim) return EMPTY_RESULT;',
    'if (e instanceof NodeDispatchInFlight) {',
    'if (e instanceof TargetChanged) {',
  ])
    if (count(catchClause, mapping) !== 1 || count(callback, mapping) !== 0)
      findings.push(`${mapping} is not in the catch around the runner`)
  // The sentinels are not errors by name (RFC-683's guard counts `new …Error`) and are only thrown in the callback.
  for (const sentinel of ['ConcurrentClaim', 'NodeDispatchInFlight', 'TargetChanged'])
    if (count(all, `throw new ${sentinel}(`) !== 1) findings.push(`${sentinel} thrown elsewhere`)
  // Inside the callback every statement runs on the session: no read of the root handle's port, no publication. The
  // callback names `dependencies` only in its runner call — a root port handed to a helper (`resolveEntryShardKeys(
  // dependencies.reads, …)`) is reported too.
  if (
    count(callback, 'dependencies') !== 1 ||
    /\breads\b|\bpublishAfterCommit\(|\bwaitAtHumanGate/.test(callback)
  )
    findings.push('the callback reads the root handle or publishes')
  // The journal and the mint participant are reached through the session.
  if (count(callback, 'const nodeRunMint = session.nodeRunMint();') !== 1)
    findings.push('the mint participant is not built once in the callback')
  return findings
}
/** Lock B: five holdings, the decision's replay read before it, the scheduler's three selections (and the marker clears) inside
 *  it. */
function lockFindings(text: string): string[] {
  const findings: string[] = []
  const all = code(USE_CASE, text)
  if (count(all, 'getTaskQuestionWriteSem(taskId)') !== 5)
    findings.push(`lock B taken ${count(all, 'getTaskQuestionWriteSem(taskId)')} times`)
  if (/\bgetTaskWriteSem\(/.test(all)) findings.push('the dispatch takes lock A')
  const auto = functionBody(USE_CASE, text, 'dispatchTaskQuestions')
  if (
    !/const permits = dependencies\.permits; return await permits\.getTaskQuestionWriteSem\(taskId\)\.run\(\(\) => dispatchTaskQuestionsLocked\(dependencies, taskId, entryIds, actor, undefined, committedEventIdentity, mayWait\)\);/.test(
      auto,
    )
  )
    findings.push('the automatic entry does not hold lock B around the pipeline')
  const decide = functionBody(USE_CASE, text, 'dispatchTaskQuestionsWithDecision')
  const replay = decide.indexOf('const replay = await replayCommittedQuestionDispatch({')
  const lock = decide.indexOf('await dependencies.permits.getTaskQuestionWriteSem(taskId).run(')
  if (replay < 0 || lock < 0 || replay > lock) findings.push('the replay read is not before lock B')
  const deferred = functionBody(USE_CASE, text, 'dispatchDeferredTaskQuestions')
  const holding = deferred.indexOf(
    'return await permits.getTaskQuestionWriteSem(taskId).run(async () => {',
  )
  for (const step of [
    'const deferred = await dependencies.reads.deferredEntryIds(taskId);',
    'return await dispatchTaskQuestionsLocked(dependencies, taskId, ids, actor);',
    'await dependencies.store.clearDeferredMarkers(handedBack, Date.now());',
  ])
    if (holding < 0 || deferred.indexOf(step) < holding)
      findings.push(`deferred: ${step} is not inside lock B`)
  const handedBack = functionBody(USE_CASE, text, 'handBackDeferredTaskQuestions')
  const kept = handedBack.indexOf(
    'return await permits.getTaskQuestionWriteSem(taskId).run(async () => {',
  )
  for (const step of [
    'await reads.deferredEntryIds(taskId)',
    'await store.clearDeferredMarkers(queued, Date.now());',
  ])
    if (kept < 0 || handedBack.indexOf(step) < kept)
      findings.push(`handed back: ${step} is not inside lock B`)
  const leftBehind = functionBody(USE_CASE, text, 'dispatchTaskQuestionsLeftBehind')
  const held = leftBehind.indexOf(
    'return await permits.getTaskQuestionWriteSem(taskId).run(async () => {',
  )
  for (const step of [
    'await reads.dispatchedEntries(taskId)',
    'await reads.listDispatchFacts(taskId)',
    'return await commitDispatchPlan(dependencies, taskId, actor, {...plan, isSent: true });',
  ])
    if (held < 0 || leftBehind.indexOf(step) < held)
      findings.push(`left behind: ${step} is not inside lock B`)
  return findings
}
/** The clock and id draws (count and place); none in the other files. */
function drawFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  const useCase = texts[USE_CASE]!
  const all = code(USE_CASE, useCase)
  if (count(all, 'Date.now()') !== 3)
    findings.push(`use case: Date.now() ×${count(all, 'Date.now()')}`)
  if (count(all, 'ulid(') !== 4) findings.push(`use case: ulid( ×${count(all, 'ulid(')}`)
  const commit = functionBody(USE_CASE, useCase, 'commitDispatchPlan')
  const now = commit.indexOf('const now = Date.now();')
  const runner = commit.indexOf('await dependencies.store.transaction(')
  if (now < 0 || now > runner) findings.push('the commit clock is not before the transaction')
  const opRef = commit.indexOf('`question-dispatch:${taskId}:${ulid(now)}`')
  if (opRef < runner) findings.push('the operation ref id is not drawn inside the callback')
  if (
    !functionBody(USE_CASE, useCase, 'ensureLegacyQuestionGateRevision').includes(
      'operationId: ulid(input.now),',
    )
  )
    findings.push('the legacy seed id is not drawn in the seed')
  if (
    !functionBody(USE_CASE, useCase, 'prepareQuestionDispatchDecision').includes(
      'operationId: ulid(),',
    )
  )
    findings.push('the decision id is not drawn in the prepare')
  const plan = functionBody(USE_CASE, useCase, 'buildFrontierMintPlan')
  const last = plan.indexOf('const last = scoped.at(-1);')
  const preId = plan.indexOf('const preId = ulid();')
  if (last < 0 || preId < last) findings.push('the plan id is not drawn after the inheritance read')
  for (const rel of [
    DOMAIN,
    PORT,
    STORE,
    ENTRY,
    BORROW_ENTRY,
    CLARIFY_ENTRY,
    TICK_ENTRY,
    SEAL_ENTRY,
  ]) {
    const other = code(rel, texts[rel]!)
    if (/\bDate\.now\(|\bulid\(/.test(other)) findings.push(`${rel}: draws`)
  }
  return findings
}
/** The error construction sites per function, in order; none in the store, the domain or the entries. */
function errorFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  const useCase = texts[USE_CASE]!
  for (const [name, sites] of Object.entries(ERROR_SITES)) {
    const actual = errorSites(functionBody(USE_CASE, useCase, name))
    if (JSON.stringify(actual) !== JSON.stringify(sites))
      findings.push(`${name}: ${JSON.stringify(actual)}`)
  }
  const total = errorSites(code(USE_CASE, useCase)).length
  if (total !== 20) findings.push(`use case: ${total} sites`)
  for (const rel of [STORE, ENTRY, BORROW_ENTRY, CLARIFY_ENTRY, TICK_ENTRY, SEAL_ENTRY])
    for (const finding of decisions(rel, texts[rel]!)) findings.push(`${rel}: ${finding}`)
  if (errorSites(code(DOMAIN, texts[DOMAIN]!)).length > 0) findings.push('domain: error sites')
  return findings
}
/** After the commit: nothing committed → empty; the barrier on a fresh decision; the publication; the replay; the log. */
function afterCommitFindings(text: string): string[] {
  const findings: string[] = []
  const { after } = commitShape(text)
  const order = [
    'if (!committed) return EMPTY_RESULT;',
    "if (!replayed && decision?.capture.envelope !== undefined) { await dependencies.waitAtHumanGateDecisionCommitBarrier({ kind: 'questions', taskId: decision.capture.envelope.result.taskId, operationId: decision.capture.envelope.decision.operationId, }); }",
    'await dependencies.publishAfterCommit(committedEventRefs);',
    'if (replayed && decision?.capture.envelope !== undefined) {',
    "log.info('task questions dispatched', { taskId, actorUserId: actor.userId, dispatchedEntryCount: dispatchIds.length, deferredEntryCount: deferredEntries.length, affectedNodeCount: affected.size, frontierRerunCount: reruns.length, });",
  ]
  let at = -1
  for (const anchor of order) {
    const next = after.indexOf(anchor)
    if (next < 0 || next < at) findings.push(`out of order: ${anchor.slice(0, 60)}`)
    at = Math.max(at, next)
  }
  if (!code(USE_CASE, text).includes("const log = createLogger('task-questions.dispatch');"))
    findings.push('the logger is not task-questions.dispatch')
  // The decision entry answers `replayed: false` even after an in-transaction replay (HEAD).
  if (
    !functionBody(USE_CASE, text, 'dispatchTaskQuestionsWithDecision').includes(
      'return decisionResultFromEnvelope(capture.envelope, false);',
    )
  )
    findings.push('the decision receipt is not replayed: false')
  return findings
}
/** The frontier mint plans: one `Promise.all` over the frontier's shards; each plan's two reads awaited in turn. */
function planFindings(text: string): string[] {
  const findings: string[] = []
  const frontier = functionBody(USE_CASE, text, 'planDispatchFrontier')
  if (count(code(USE_CASE, text), 'Promise.all(') !== 3)
    findings.push('not three Promise.all (mint plans and the two borrow ledgers)')
  if (!frontier.includes('const mintPlans = await Promise.all([...frontier].flatMap((nodeId) => {'))
    findings.push('the mint plans are not one Promise.all over the frontier')
  const plan = functionBody(USE_CASE, text, 'buildFrontierMintPlan')
  const runs = plan.indexOf('const targetRuns = await reads.targetRuns(taskId, targetNodeId);')
  const history = plan.indexOf(
    'const history = await reads.targetFamilyHistory(taskId, targetNodeId, shardKey);',
  )
  if (runs < 0 || history < runs)
    findings.push('the plan reads are not run read, then history read')
  return findings
}
/** The adapters: each of their calls defers one import — its entry; the entries bind statically and never wait. */
function adapterFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  const deferredOf = (rel: string) =>
    specifiers(join(SRC, `${rel}.ts`), texts[rel]!)
      .filter((site) => site.dynamic)
      .map((site) => site.target)
  const takes = (rel: string, targets: readonly string[]) =>
    specifiers(join(SRC, `${rel}.ts`), texts[rel]!).filter((site) => targets.includes(site.target))
  const dispatchTargets = [USE_CASE, STORE, ENTRY, BORROW_ENTRY, OLD]
  for (const [adapter, entry, others, calls = 1] of [
    [COMMAND, ENTRY, dispatchTargets],
    [MECHANICS, BORROW_ENTRY, dispatchTargets],
    [CLARIFY_COMMAND, CLARIFY_ENTRY, [AUTO, AUTO_STORE]],
    // The scheduler sends what was held back or leaves it to a person, and gives a run to who was left behind.
    [DAG, TICK_ENTRY, [AUTO, AUTO_STORE], 3],
    // RFC-683's third two-import site (design gate N3): the route seal loads one entry too.
    [ROUTES, SEAL_ENTRY, [SEAL, SEAL_STORE]],
  ] as const) {
    const taken = takes(adapter, [...others, entry]).map(
      (site) => `${site.dynamic ? 'deferred' : 'static'} ${site.target}`,
    )
    if (JSON.stringify(taken) !== JSON.stringify(Array(calls).fill(`deferred ${entry}`)))
      findings.push(`${adapter}: ${taken.join(' | ')}`)
    if (deferredOf(adapter).filter((target) => target === entry).length !== calls)
      findings.push(`${adapter}: not one deferred import of its entry for each call`)
  }
  // Each adapter awaits the import and calls its entry at once (HEAD's single wait).
  const calls: readonly (readonly [string, string])[] = [
    [
      COMMAND,
      "const { dispatchQuestionsWithDecision } = await import('./questions/questionDispatchEntry'); const dispatched = await dispatchQuestionsWithDecision({ db, taskExecutionParticipants: options.taskExecutionParticipants },",
    ],
    [
      MECHANICS,
      "const { resolveQuestionBorrowForNode } = await import('./questions/questionBorrowEntry'); return resolveQuestionBorrowForNode({ db, taskExecutionParticipants: dependencies.taskExecutionParticipants },",
    ],
    [
      CLARIFY_COMMAND,
      // RFC-697: with the application's follow-up registry the command was given.
      "const { submitClarifyDecisionCommand } = await import('./clarify/clarifyDecisionEntry'); const decided = await submitClarifyDecisionCommand({ db, taskExecutionParticipants: options.taskExecutionParticipants, memoryDistillEnqueuer, clarifyFollowups: options.clarifyFollowups, },",
    ],
    [
      DAG,
      "const { dispatchDeferredQuestions } = await import('./clarify/deferredDispatchEntry'); await dispatchDeferredQuestions({ db, taskExecutionParticipants }, taskId, atWork);",
    ],
    [
      DAG,
      "const { leaveDeferredQuestionsToAPerson } = await import('./clarify/deferredDispatchEntry'); await leaveDeferredQuestionsToAPerson({ db, taskExecutionParticipants }, taskId);",
    ],
    [
      DAG,
      "const { dispatchLeftBehindQuestions } = await import('./clarify/deferredDispatchEntry'); return await dispatchLeftBehindQuestions({ db, taskExecutionParticipants }, taskId, nodeIds);",
    ],
    [
      ROUTES,
      // RFC-697: with the application's follow-up registry the route operations were given.
      'await (await loadClarifySeal()).sealClarifyRoundQuestions({ db, taskExecutionParticipants: input.taskExecutionParticipants, clarifyFollowups: input.clarifyFollowups, }, {',
    ],
  ]
  for (const [adapter, call] of calls)
    if (!code(adapter, texts[adapter]!).includes(call))
      findings.push(`${adapter}: not one wait before its entry`)
  // The entries: the use case and the factory statically; one synchronous binding each; no wait.
  for (const [entry, useCase, factory, fn, binding] of [
    [
      ENTRY,
      USE_CASE,
      STORE,
      'dispatchQuestionsWithDecision',
      'return dispatchTaskQuestionsWithDecision(createQuestionDispatchDependencies(input), taskId, entryIds, actor, decision, taskLock, options);',
    ],
    [
      BORROW_ENTRY,
      USE_CASE,
      STORE,
      'resolveQuestionBorrowForNode',
      'return resolveBorrowForNode(createQuestionDispatchReads(input), taskId, nodeId, iteration, definition);',
    ],
    [
      CLARIFY_ENTRY,
      AUTO,
      AUTO_STORE,
      'submitClarifyDecisionCommand',
      'return autoDispatchClarifyRoundWithDecision(createClarifyAutoDispatchDependencies(input), args);',
    ],
    [
      TICK_ENTRY,
      AUTO,
      AUTO_STORE,
      'dispatchDeferredQuestions',
      'return autoDispatchDeferredQuestions(createClarifyDeferredDispatchDependencies(input), taskId, atWork);',
    ],
    [
      TICK_ENTRY,
      AUTO,
      AUTO_STORE,
      'leaveDeferredQuestionsToAPerson',
      'return handBackDeferredQuestions(createClarifyDeferredDispatchDependencies(input), taskId);',
    ],
    [
      TICK_ENTRY,
      AUTO,
      AUTO_STORE,
      'dispatchLeftBehindQuestions',
      'return dispatchQuestionsLeftBehind(createClarifyDeferredDispatchDependencies(input), taskId, nodeIds);',
    ],
    [
      SEAL_ENTRY,
      SEAL,
      SEAL_STORE,
      'sealClarifyRoundQuestions',
      'return sealRoundQuestions(createClarifySealStore(input), args);',
    ],
  ] as const) {
    const values = specifiers(join(SRC, `${entry}.ts`), texts[entry]!)
      .filter((site) => !site.typeOnly)
      .map((site) => `${site.dynamic ? 'deferred' : 'static'} ${site.target}`)
    if (JSON.stringify(values) !== JSON.stringify([`static ${useCase}`, `static ${factory}`]))
      findings.push(`${entry}: imports ${values.join(' | ')}`)
    if (!functionBody(entry, texts[entry]!, fn).includes(binding))
      findings.push(`${entry}: not the one binding`)
    if (/\bawait\b|\basync\b/.test(code(entry, texts[entry]!))) findings.push(`${entry}: waits`)
  }
  // RFC-683's dispatch members call the use cases statically, with the dependencies built on their handle.
  const auto = specifiers(join(SRC, `${AUTO_STORE}.ts`), texts[AUTO_STORE]!)
    .filter((site) => [USE_CASE, STORE, OLD].includes(site.target))
    .map((site) => `${site.dynamic ? 'deferred' : 'static'} ${site.target}`)
  if (JSON.stringify(auto) !== JSON.stringify([`static ${USE_CASE}`, `static ${STORE}`]))
    findings.push(`${AUTO_STORE}: ${auto.join(' | ')}`)
  if (
    count(
      code(AUTO_STORE, texts[AUTO_STORE]!),
      'createQuestionDispatchDependencies({ db, taskExecutionParticipants })',
    ) !== 5
  )
    findings.push(`${AUTO_STORE}: the dispatch members do not build the dependencies`)
  return findings
}
/** RFC-633: no facts-changed hint in the moved code (HEAD sent none). */
function signalFindings(texts: Readonly<Record<string, string>>): string[] {
  return Object.entries(texts)
    .filter(([rel, text]) => /\bcollaborationFactsChangedAfterCommit\b/.test(code(rel, text)))
    .map(([rel]) => `${rel}: signals facts`)
}

const PRODUCTION = backendBoundaryFiles()
const FILES = [
  USE_CASE,
  PORT,
  DOMAIN,
  STORE,
  ENTRY,
  BORROW_ENTRY,
  CLARIFY_ENTRY,
  TICK_ENTRY,
  SEAL_ENTRY,
  COMMAND,
  MECHANICS,
  CLARIFY_COMMAND,
  DAG,
  ROUTES,
  AUTO_STORE,
]
const texts = (): Record<string, string> => Object.fromEntries(FILES.map((rel) => [rel, read(rel)]))
/** A negative control's edit: the anchor must be there (a control that edits nothing proves nothing). */
const swap = (text: string, from: string, to: string): string => {
  if (!text.includes(from)) throw new Error(`negative control anchor missing: ${from}`)
  return text.replace(from, to)
}
const replaced = (rel: string, from: string, to: string): Record<string, string> => {
  const all = texts()
  return { ...all, [rel]: swap(all[rel]!, from, to) }
}

describe('RFC-689 ① the placement', () => {
  test(
    'the old file is gone, nothing forwards it, each moved name is declared once in its new file',
    () => {
      expect(existsSync(join(SRC, `${OLD}.ts`))).toBe(false)
      expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
      const declaredAt: Record<string, string[]> = Object.fromEntries(
        UNIQUE_NAMES.map((name) => [name, []]),
      )
      const reExported: string[] = []
      const takingOld: string[] = []
      for (const { rel, text } of PRODUCTION) {
        if (UNIQUE_NAMES.some((name) => text.includes(name)))
          for (const name of declaredNames(rel, text))
            if (name in declaredAt) declaredAt[name]!.push(rel)
        for (const name of reExports(rel, text))
          if (Object.values(MOVED).flat().includes(name)) reExported.push(`${rel}: ${name}`)
        if (text.includes('taskQuestionDispatch'))
          for (const { target } of specifiers(join(SRC, `${rel}.ts`), text))
            if (target === OLD) takingOld.push(rel)
      }
      const expected: Record<string, string[]> = {}
      for (const [file, names] of Object.entries(MOVED))
        for (const name of names)
          if (name in declaredAt) expected[name] = [file, ...(HOMONYMS[name] ?? [])].sort()
      for (const name of Object.keys(declaredAt)) declaredAt[name]!.sort()
      expect(declaredAt).toEqual(expected)
      expect(reExported).toEqual([])
      expect(takingOld).toEqual([])
      // Every file-local helper is still declared in its file.
      for (const [file, names] of Object.entries(MOVED))
        expect([
          file,
          names.filter((name) => !declaredNames(file, read(file)).includes(name)),
        ]).toEqual([file, []])
    },
    CORPUS_TIMEOUT,
  )

  test('the five adapters defer one import for each call — their entry, bound statically; RFC-683’s members call statically', () => {
    expect(adapterFindings(texts())).toEqual([])
  })

  test('negative controls: a second declaration, a re-export, the old path, a static, a doubled or a late import', () => {
    const probe = join(SRC, CO, 'infrastructure/questions/rfc689Probe.ts')
    expect(
      reExports(
        probe,
        "export { dispatchTaskQuestions } from '../../application/questions/questionDispatch'",
      ),
    ).toEqual(['dispatchTaskQuestions'])
    expect(
      specifiers(probe, "const m = await import('../taskQuestionDispatch')").map((s) => s.target),
    ).toEqual([OLD])
    expect(declaredNames(probe, 'export function buildFrontierMintPlan() {}')).toEqual([
      'buildFrontierMintPlan',
    ])
    // The command adapter taking the entry statically.
    const staticEntry = replaced(
      COMMAND,
      "const { dispatchQuestionsWithDecision } = await import('./questions/questionDispatchEntry')",
      'const dispatchQuestionsWithDecision = dispatchEntry',
    )
    staticEntry[COMMAND] +=
      "\nimport { dispatchQuestionsWithDecision as dispatchEntry } from './questions/questionDispatchEntry'\n"
    expect(adapterFindings(staticEntry)).toContain(`${COMMAND}: static ${ENTRY}`)
    // The design gate's two sequential deferred imports (use case, then factory) at the mechanics.
    expect(
      adapterFindings(
        replaced(
          MECHANICS,
          "const { resolveQuestionBorrowForNode } = await import('./questions/questionBorrowEntry')",
          "const { resolveBorrowForNode: useCase } = await import('../application/questions/questionDispatch'); const { createQuestionDispatchReads } = await import('./questions/questionDispatchStore'); const { resolveQuestionBorrowForNode } = await import('./questions/questionBorrowEntry')",
        ),
      ).some((finding) => finding.startsWith(`${MECHANICS}:`)),
    ).toBe(true)
    // RFC-683's tick back to its two deferred imports.
    expect(
      adapterFindings(
        replaced(
          DAG,
          "const { dispatchDeferredQuestions } = await import('./clarify/deferredDispatchEntry')",
          "const { autoDispatchDeferredQuestions } = await import('../application/clarify/autoDispatch'); const { dispatchDeferredQuestions } = await import('./clarify/deferredDispatchEntry')",
        ),
      ),
    ).toContain(`${DAG}: deferred ${AUTO}${` | deferred ${TICK_ENTRY}`.repeat(3)}`)
    // An extra wait between the import and the call.
    expect(
      adapterFindings(
        replaced(
          CLARIFY_COMMAND,
          'const decided = await submitClarifyDecisionCommand(',
          'await Promise.resolve(); const decided = await submitClarifyDecisionCommand(',
        ),
      ),
    ).toContain(`${CLARIFY_COMMAND}: not one wait before its entry`)
    // An entry that defers the use case, or waits.
    expect(
      adapterFindings(
        replaced(
          ENTRY,
          'return dispatchTaskQuestionsWithDecision(',
          'return Promise.resolve().then(() => dispatchTaskQuestionsWithDecision(',
        ),
      ),
    ).toContain(`${ENTRY}: not the one binding`)
    // RFC-683's dispatch member calling the old path.
    expect(
      adapterFindings(
        replaced(
          AUTO_STORE,
          "from '../questions/questionDispatchStore'",
          "from '../questions/questionDispatchStore'\nimport { dispatchTaskQuestions as old } from '../taskQuestionDispatch'",
        ),
      ),
    ).toContain(`${AUTO_STORE}: static ${USE_CASE} | static ${STORE} | static ${OLD}`)
  })
})

describe('RFC-689 ② the layering', () => {
  test('application and domain take no infrastructure, persistence, statement or primitive, and hold no state', () => {
    for (const rel of [...APPLICATION, DOMAIN]) {
      expect([rel, forbidden(rel, read(rel))]).toEqual([rel, []])
      expect([rel, statementMarkers(rel, read(rel))]).toEqual([rel, []])
      expect([rel, moduleState(rel, read(rel))]).toEqual([rel, []])
    }
    expect(impurities(DOMAIN, read(DOMAIN))).toEqual([])
  })

  test('negative controls: an infrastructure import, a row type, a statement, module state, a domain clock', () => {
    expect(
      forbidden(
        USE_CASE,
        `${read(USE_CASE)}\nimport { runIdsWithOutput } from '../../infrastructure/nodeRunOutputPresence'`,
      ),
    ).toEqual([`${USE_CASE} -> ${CO}infrastructure/nodeRunOutputPresence`])
    expect(
      forbidden(
        PORT,
        `${read(PORT)}\nimport type { PersistenceTables } from '@/platform/persistence/sessionTables'`,
      ),
    ).toEqual([`${PORT} -> platform/persistence/sessionTables`])
    expect(
      statementMarkers(
        USE_CASE,
        `${read(USE_CASE)}\ntype Row = PersistenceTables['taskQuestions']['$inferSelect']`,
      ),
    ).toEqual([`${USE_CASE}: PersistenceTables`, `${USE_CASE}: $inferSelect`])
    expect(statementMarkers(USE_CASE, `${read(USE_CASE)}\nvoid db.select()`)).toEqual([
      `${USE_CASE}: .select(`,
    ])
    expect(moduleState(USE_CASE, `${read(USE_CASE)}\nconst plans = new Map()`)).toEqual([
      'state plans',
    ])
    expect(impurities(DOMAIN, `${read(DOMAIN)}\nexport const stamp = () => Date.now()`)).toEqual([
      'Date.now',
    ])
  })
})

describe('RFC-689 ③ the statements', () => {
  test('only the store holds them; reads on the root, session members on the transaction; nothing decides', () => {
    const store = read(STORE)
    expect(readFindings(store)).toEqual([])
    expect(sessionFindings(store)).toEqual([])
    expect(storeFindings(store)).toEqual([])
    expect(orderFindings(store)).toEqual([])
    expect(decisions(STORE, store)).toEqual([])
  })

  test('negative controls: an async read, a session member on the root, a decision, a split runner, an order', () => {
    const store = read(STORE)
    expect(
      readFindings(
        swap(store, '    hasDispatchedEntry(taskId) {', '    async hasDispatchedEntry(taskId) {'),
      ),
    ).toEqual(['hasDispatchedEntry: async'])
    expect(
      sessionFindings(
        swap(
          store,
          'return taskExecutionParticipants.createNodeRunQueries(tx).listDispatchFacts({ taskId })',
          'return taskExecutionParticipants.createNodeRunQueries(db).listDispatchFacts({ taskId })',
        ),
      ),
    ).toContain('listDispatchFacts: a participant not on the transaction')
    expect(
      sessionFindings(
        swap(
          store,
          '    nodeRunMint() {\n',
          '    nodeRunMint() {\n      if (tx === undefined) throw new Error("x")\n',
        ),
      ),
    ).toContain('nodeRunMint: decides')
    // The persistence participant built per call (inside `lockTask`) instead of with the session.
    expect(
      sessionFindings(
        swap(
          store,
          '  const taskHumanGate = taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)\n',
          '',
        ),
      ),
    ).toContain('the persistence participant is not built with the session')
    expect(
      storeFindings(
        swap(
          store,
          'databaseSessionFor(db).transaction(async (tx) =>',
          'databaseSessionFor(db).transaction((tx) =>',
        ),
      ),
    ).toContain('the runner is not the inline forward')
    expect(
      storeFindings(
        swap(
          store,
          '.set({ autoDispatchDeferredAt: null, updatedAt })',
          '.set({ autoDispatchDeferredAt: null, updatedAt: Date.now() })',
        ),
      ),
    ).toContain('clearDeferredMarkers: not the one root write with the given instant')
    // The publication handed the transaction's handle (or nothing on the root).
    expect(
      storeFindings(
        swap(
          store,
          'return publishCommittedEventsAfterCommit(db, eventRefs)',
          'return publishCommittedEventsAfterCommit(input.db, eventRefs)',
        ),
      ),
    ).toContain('the publication is not on the root handle')
    expect(
      orderFindings(
        swap(
          store,
          '.where(and(eq(taskQuestions.taskId, taskId), isNotNull(taskQuestions.dispatchedAt)))\n        .limit(1)',
          '.where(and(eq(taskQuestions.taskId, taskId), isNotNull(taskQuestions.dispatchedAt)))\n        .orderBy(taskQuestions.id)\n        .limit(1)',
        ),
      ),
    ).toEqual(['hasDispatchedEntry: ordered'])
    expect(
      decisions(STORE, `${store}\nexport const fail = () => { throw new ConflictError('x', 'y') }`),
    ).toEqual(['throw', 'new ConflictError'])
  })
})

describe('RFC-689 ④ the transaction shape and lock B', () => {
  test('one inline callback with the refusals and sentinels; the mapping in its catch; lock B five times', () => {
    const useCase = read(USE_CASE)
    expect(shapeFindings(useCase)).toEqual([])
    expect(lockFindings(useCase)).toEqual([])
  })

  test('negative controls: a refusal outside the callback, a sentinel not thrown, the mapping inside, lock B moved or dropped', () => {
    const useCase = read(USE_CASE)
    // The `task-terminal` refusal thrown after the runner returns (the callback would commit first).
    expect(
      shapeFindings(
        swap(
          swap(
            useCase,
            "throw new ConflictError(\n            'task-terminal',",
            "terminal = curTask?.status ?? 'missing'\n            void ConflictError(\n            'task-terminal',",
          ),
          '  if (!committed) return EMPTY_RESULT\n',
          "  if (terminal !== null) throw new ConflictError('task-terminal', terminal)\n  if (!committed) return EMPTY_RESULT\n",
        ),
      ),
    ).toContain("new ConflictError('task-terminal' is not thrown inside the callback")
    expect(
      shapeFindings(
        swap(
          useCase,
          'if (stillNull.length !== toBeSent.length) throw new ConcurrentClaim()',
          'if (stillNull.length !== toBeSent.length) return',
        ),
      ),
    ).toContain('throw new ConcurrentClaim() is not thrown inside the callback')
    // The sentinel mapping moved inside the callback.
    expect(
      shapeFindings(
        swap(
          useCase,
          '        if (stillNull.length !== toBeSent.length) throw new ConcurrentClaim()',
          '        if (stillNull.length !== toBeSent.length) {\n          if (e instanceof ConcurrentClaim) return EMPTY_RESULT\n          throw new ConcurrentClaim()\n        }',
        ),
      ),
    ).toContain(
      'if (e instanceof ConcurrentClaim) return EMPTY_RESULT; is not in the catch around the runner',
    )
    // A publication inside the callback.
    expect(
      shapeFindings(
        swap(
          useCase,
          '        committed = true\n      })',
          '        await dependencies.publishAfterCommit(committedEventRefs)\n        committed = true\n      })',
        ),
      ),
    ).toContain('the callback reads the root handle or publishes')
    // The in-transaction shard read handed the root read port (on SQLite the same connection, so no golden sees it).
    expect(
      shapeFindings(
        swap(
          useCase,
          'const txInflightShards = await resolveEntryShardKeys(session, txDispatched)',
          'const txInflightShards = await resolveEntryShardKeys(dependencies.reads, txDispatched)',
        ),
      ),
    ).toContain('the callback reads the root handle or publishes')
    // Two runner calls (the callback split in two transactions).
    expect(
      shapeFindings(
        swap(
          useCase,
          '        const nodeRunMint = session.nodeRunMint()',
          '        })\n      await dependencies.store.transaction(async (session) => {\n        const nodeRunMint = session.nodeRunMint()',
        ),
      ),
    ).toContain('2 runner calls')
    // Lock B taken around the replay read too (widened).
    expect(
      lockFindings(
        swap(
          useCase,
          '  const replay = await replayCommittedQuestionDispatch({',
          '  await dependencies.permits.getTaskQuestionWriteSem(taskId).run(async () => undefined)\n  const replay = await replayCommittedQuestionDispatch({',
        ),
      ),
    ).toEqual(['lock B taken 6 times', 'the replay read is not before lock B'])
    // Lock B dropped from the automatic entry.
    expect(
      lockFindings(
        swap(
          useCase,
          '  return await permits\n    .getTaskQuestionWriteSem(taskId)\n    .run(() =>',
          '  void permits\n  return await (() =>',
        ),
      ),
    ).toContain('the automatic entry does not hold lock B around the pipeline')
    // The deferred marker clear after the lock is released.
    expect(
      lockFindings(
        swap(
          swap(
            useCase,
            '        await dependencies.store.clearDeferredMarkers(handedBack, Date.now())\n',
            '',
          ),
          '  const permits = dependencies.permits\n  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {',
          '  const permits = dependencies.permits\n  void (async () => dependencies.store.clearDeferredMarkers([], Date.now()))\n  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {',
        ),
      ),
    ).toContain(
      'deferred: await dependencies.store.clearDeferredMarkers(handedBack, Date.now()); is not inside lock B',
    )
    // What is handed back, looked for before the lock is held.
    expect(
      lockFindings(
        swap(
          useCase,
          '  const { permits, reads, store } = dependencies\n  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {\n    const queued = (await reads.deferredEntryIds(taskId)).map(({ id }) => id)\n',
          '  const { permits, reads, store } = dependencies\n  const queued = (await reads.deferredEntryIds(taskId)).map(({ id }) => id)\n  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {\n',
        ),
      ),
    ).toEqual(['handed back: await reads.deferredEntryIds(taskId) is not inside lock B'])
    // Those that were left behind, looked for before the lock is held.
    expect(
      lockFindings(
        swap(
          useCase,
          '  const { permits, reads, boardReads } = dependencies\n  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {\n    const untold = (await reads.dispatchedEntries(taskId)).filter(',
          '  const { permits, reads, boardReads } = dependencies\n  const sent = await reads.dispatchedEntries(taskId)\n  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {\n    const untold = sent.filter(',
        ),
      ),
    ).toEqual(['left behind: await reads.dispatchedEntries(taskId) is not inside lock B'])
  })
})

describe('RFC-689 ⑤ HEAD’s order', () => {
  test('the draws, the error sites, the after-commit order and log, the mint plans’ one Promise.all', () => {
    const all = texts()
    expect(drawFindings(all)).toEqual([])
    expect(errorFindings(all)).toEqual([])
    expect(afterCommitFindings(all[USE_CASE]!)).toEqual([])
    expect(planFindings(all[USE_CASE]!)).toEqual([])
  })

  test('negative controls: a moved or extra draw, a changed code, the barrier after the publication, a reordered log, serial plans', () => {
    // The commit clock drawn inside the callback.
    expect(
      drawFindings(
        replaced(
          USE_CASE,
          '  const now = Date.now()\n  let committed = false',
          '  let committed = false',
        ),
      ).concat(
        drawFindings(
          replaced(
            USE_CASE,
            '        await session.lockTask(taskId)\n',
            '        const later = Date.now()\n        void later\n        await session.lockTask(taskId)\n',
          ),
        ),
      ),
    ).toEqual([
      'use case: Date.now() ×2',
      'the commit clock is not before the transaction',
      'use case: Date.now() ×4',
    ])
    expect(
      drawFindings(
        replaced(USE_CASE, '    operationId: ulid(),', '    operationId: ulid(Date.now()),'),
      ),
    ).toContain('use case: Date.now() ×4')
    expect(
      drawFindings(
        replaced(
          STORE,
          '.set({ autoDispatchDeferredAt: null, updatedAt })',
          '.set({ autoDispatchDeferredAt: null, updatedAt: Date.now() })',
        ),
      ),
    ).toContain(`${STORE}: draws`)
    expect(
      errorFindings(replaced(USE_CASE, "'question-dispatch-conflict'", "'question-dispatch-lost'")),
    ).toContain(
      `dispatchTaskQuestionsWithDecision: ${JSON.stringify(["new ValidationError('entry-ids-required'", "new ConflictError('question-dispatch-lost'"])}`,
    )
    // The unreachable multi-borrow site removed.
    expect(
      errorFindings(
        replaced(
          USE_CASE,
          'throw new ConflictError(\n      TASK_QUESTION_CONFLICT.homeMultiBorrow,',
          'void (\n      TASK_QUESTION_CONFLICT.homeMultiBorrow,',
        ),
      ),
    ).toContain('resolveDeferredSelfQuestionerBorrowForNode: []')
    const useCase = read(USE_CASE)
    // The publication before the barrier.
    expect(
      afterCommitFindings(
        swap(
          swap(useCase, '  await dependencies.publishAfterCommit(committedEventRefs)\n', ''),
          '  if (!replayed && decision?.capture.envelope !== undefined) {',
          '  await dependencies.publishAfterCommit(committedEventRefs)\n  if (!replayed && decision?.capture.envelope !== undefined) {',
        ),
      ),
    ).toContain('out of order: await dependencies.publishAfterCommit(committedEventRefs);')
    // The barrier on a replay too.
    expect(
      afterCommitFindings(
        swap(
          useCase,
          '  if (!replayed && decision?.capture.envelope !== undefined) {',
          '  if (decision?.capture.envelope !== undefined) {',
        ),
      ).length,
    ).toBe(1)
    // The log's field order.
    expect(
      afterCommitFindings(
        swap(
          useCase,
          '    actorUserId: actor.userId,\n    dispatchedEntryCount: dispatchIds.length,',
          '    dispatchedEntryCount: dispatchIds.length,\n    actorUserId: actor.userId,',
        ),
      ).length,
    ).toBe(1)
    // The decision receipt answering `replayed: true` after an in-transaction replay.
    expect(
      afterCommitFindings(
        swap(
          useCase,
          'return decisionResultFromEnvelope(capture.envelope, false)',
          'return decisionResultFromEnvelope(capture.envelope, true)',
        ),
      ),
    ).toEqual(['the decision receipt is not replayed: false'])
    // The plan's reads swapped (history first).
    expect(
      planFindings(
        swap(
          useCase,
          '  const targetRuns = await reads.targetRuns(taskId, targetNodeId)\n  const history = await reads.targetFamilyHistory(taskId, targetNodeId, shardKey)',
          '  const history = await reads.targetFamilyHistory(taskId, targetNodeId, shardKey)\n  const targetRuns = await reads.targetRuns(taskId, targetNodeId)',
        ),
      ),
    ).toEqual(['the plan reads are not run read, then history read'])
    // The mint plans built one after another.
    expect(
      planFindings(
        swap(
          useCase,
          '  const mintPlans = await Promise.all(',
          '  const mintPlans = await serial(',
        ),
      ),
    ).toContain('the mint plans are not one Promise.all over the frontier')
  })
})

describe('RFC-689 ⑥ RFC-633', () => {
  test('no moved or new file sends a facts-changed hint (HEAD signalled none of the dispatch writes)', () => {
    expect(signalFindings(texts())).toEqual([])
  })

  test('negative control: a store member that adds a hint is reported', () => {
    expect(
      signalFindings(
        replaced(
          STORE,
          '    nodeRunMint() {\n',
          '    nodeRunMint() {\n      collaborationFactsChangedAfterCommit(tx, [])\n',
        ),
      ),
    ).toEqual([`${STORE}: signals facts`])
  })
})
