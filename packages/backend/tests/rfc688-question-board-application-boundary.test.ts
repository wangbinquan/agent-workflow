// RFC-688 (RFC-294 S15 batch 7a) — the question board and the manual question open live in collaboration's application.
//
// HEAD a7c921f7f's `infrastructure/taskQuestions.ts` held the question board (the list with its per-round lazy reconcile,
// confirm, reassign, stage / unstage, create manual) with its statements woven in, the entries' write protocol and four
// per-role park oracles no production code called; `infrastructure/manualQuestionOpenWriter.ts` judged and assembled the
// manual question open inside its serializable transaction (RFC-294 proposal C10). RFC-688 moves the use cases to
// `application/questions/taskQuestionBoard.ts` and `application/createManualQuestionOpen.ts`, the task admission rule to
// `domain/taskQuestionAdmission.ts`, the ports to `application/ports/taskQuestionBoard.ts` and
// `application/ports/manualQuestionOpenWriter.ts`, and leaves the statements in `infrastructure/questions/`
// (`taskQuestionBoardStore.ts`: reads, runner, session, store, dependency factory; `taskQuestionEntries.ts`: the write
// protocol the clarify seal, the automatic dispatch and the board share) and in the writer (the open's store). The park
// oracles are a test helper (`tests/helpers/questionParkOracles.ts`). This guard locks:
// ① the placement: `taskQuestions.ts` is gone (no forwarding module); each moved or new name is declared once, in its file;
//    the park oracles have no production declaration; the writer class and port interface are gone; the route adapter keeps
//    HEAD's one deferred import for `questions.*` — of the entry (`infrastructure/questions/taskQuestionBoardEntry.ts`) that
//    binds the use cases to the dependency factory statically (RFC-685 implementation gate N1); the question dispatch takes
//    the domain rule and the board's `taskNodeHasRun`; the seal session and the automatic dispatch reads take the protocol;
// ② the layering: the application and domain files take no infrastructure / inbound / composition (beyond `required-ports`
//    types), no drizzle, no persistence surface or row type, no transaction primitive, no realtime type and hold no
//    module-level state (RFC-673); the domain file is pure;
// ③ the statements: none outside the infrastructure files; the read members hand back their one call on the root handle,
//    the session members one HEAD call each on the transaction; each runner forwards inline once; the open's session is a
//    factory of its own (the unique-insert scan, `rfc359-w8-t29`); the infrastructure decides nothing;
// ④ the transaction shape: the board's four callbacks (the list's per-round reconcile, reassign's three) and the open's one
//    are inline in the application; reassign's three `alreadyDispatched` refusals are thrown after the runner returns (the
//    callback sets a flag — HEAD committed the empty transaction first); the open's refusals are inside its callback, the
//    publication after the runner returns;
// ⑤ HEAD's order: the canceled / abandoned skip before the transaction; the terminal filter after the reconcile; the
//    not-sealed refusal before lock B and the stage / unstage writes inside it; the clock and id draws (count and place);
//    one `Promise.all` over the answer projections; the unordered reads keep no `ORDER BY`; the error construction sites
//    per function (RFC-662 counts them by code: board 22, the open's two 409s and its bare `Error`);
// ⑥ RFC-633: HEAD signalled none of these writes (`task_questions` is not a gate-round table; the open's committed event is
//    its own signal), and no new member adds a facts-changed hint.
// Only production files are read (this guard never walks the test tree). Every source judgement has a negative control on
// altered text. Behaviour: `rfc688-question-board-goldens` replays HEAD's statement streams.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const BOARD = `${CO}application/questions/taskQuestionBoard`
const BOARD_PORT = `${CO}application/ports/taskQuestionBoard`
const OPEN = `${CO}application/createManualQuestionOpen`
const OPEN_PORT = `${CO}application/ports/manualQuestionOpenWriter`
const ADMISSION = `${CO}domain/taskQuestionAdmission`
const STORE = `${CO}infrastructure/questions/taskQuestionBoardStore`
const ENTRIES = `${CO}infrastructure/questions/taskQuestionEntries`
const ENTRY = `${CO}infrastructure/questions/taskQuestionBoardEntry`
const WRITER = `${CO}infrastructure/manualQuestionOpenWriter`
const OLD = `${CO}infrastructure/taskQuestions`
const ADAPTER = `${CO}infrastructure/collaborationRouteOperations`
// RFC-689: the question dispatch moved to collaboration's application layer; its store builds the board reads.
const DISPATCH = `${CO}application/questions/questionDispatch`
const DISPATCH_STORE = `${CO}infrastructure/questions/questionDispatchStore`
const SEAL_STORE = `${CO}infrastructure/clarify/sealStore`
const AUTO_STORE = `${CO}infrastructure/clarify/autoDispatchStore`
const COMMAND_CONTEXT = `${CO}infrastructure/collaborationCommandContext`
const APPLICATION = [BOARD, BOARD_PORT, OPEN, OPEN_PORT]
const INFRASTRUCTURE = [STORE, ENTRIES, ENTRY, WRITER]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [BOARD]: [
    'reconcileTaskQuestionsForRound',
    'resolveDispatchedEntryHandler',
    'listTaskQuestions',
    'summarizeAnswer',
    'loadEntry',
    'deriveEntryPhase',
    'taskNodeHasRun',
    'agentNodeIdsForTask',
    'taskIsTurnEngineWorkgroup',
    'assertManualTargetNotSharedMemberHost',
    'confirmTaskQuestion',
    'reassignTaskQuestion',
    'isEntrySealed',
    'stageTaskQuestion',
    'MANUAL_TITLE_MAX',
    'MANUAL_BODY_MAX',
    'createManualTaskQuestion',
  ],
  [BOARD_PORT]: [
    'TaskQuestionEntry',
    'TaskQuestionBoardRound',
    'TaskQuestionAnswerProjection',
    'TaskQuestionDTO',
    'TaskQuestionActor',
    'CreateManualTaskQuestionInput',
    'TaskQuestionBoardReads',
    'TaskQuestionDesignerState',
    'TaskQuestionManualRetarget',
    'TaskQuestionDesignerRetarget',
    'TaskQuestionDesignerInsert',
    'TaskQuestionKey',
    'TaskQuestionBoardSession',
    'TaskQuestionBoardStore',
    'TaskQuestionBoardDependencies',
  ],
  [ADMISSION]: ['QUESTION_DISPATCH_CLOSED_TASK_STATUSES', 'assertTaskAcceptsQuestions'],
  [ENTRIES]: [
    'parseQuestions',
    'graphForRound',
    'reconcileRoundEntriesTx',
    'loadSealedQuestionIds',
  ],
  [STORE]: [
    '_BOARD_ENTRY_IS_THE_ROW',
    'TaskQuestionBoardDependencyInput',
    'createTaskQuestionBoardReads',
    'createTaskQuestionBoardSession',
    'createTaskQuestionBoardStore',
    'createTaskQuestionBoardDependencies',
  ],
  [ENTRY]: [
    'listQuestions',
    'createManualQuestion',
    'confirmQuestion',
    'reassignQuestion',
    'stageQuestion',
  ],
  [OPEN_PORT]: [
    'CreateManualQuestionOpenInput',
    'CreatedManualQuestionOpen',
    'ManualQuestionOpenedEvent',
    'ManualQuestionOpenSession',
    'ManualQuestionOpenStore',
  ],
  [OPEN]: ['ManualQuestionOpenCreation'],
  [WRITER]: ['createManualQuestionOpenSession', 'createManualQuestionOpenStore'],
}
/** Unrelated declarations of a moved name, pinned (the seal use case's own question parse, RFC-683). */
const UNRELATED: Readonly<Record<string, readonly string[]>> = {
  parseQuestions: [`${CO}application/clarify/sealRound`],
}
const MOVED_NAMES = Object.values(MOVED).flat()
/** Names with no production declaration any more: the park oracles (a test helper now) and the retired writer. */
const GONE = [
  'loadUndispatchedDesignerTargets',
  'hasUndispatchedDesignerQuestions',
  'loadUndispatchedSelfQuestionerTargets',
  'loadUndispatchedParkTargets',
  'fetchDesignerParkEntries',
  'fetchSelfQuestionerParkEntries',
  'partitionUndispatchedParkTargets',
  'ParkTargetEntry',
  'DatabaseManualQuestionOpenWriter',
  'ManualQuestionOpenWriter',
]

/** The read port's members (each one HEAD statement or participant call on the root handle). */
const READ_MEMBERS = [
  'rounds',
  'taskStatuses',
  'entries',
  'taskRuns',
  'runIdsWithOutput',
  'answerProjection',
  'entry',
  'roundByOrigin',
  'nodeRunIds',
  'definitionContexts',
  'dispatchContexts',
  'roundStatus',
]
/** The board session's members (each one HEAD call on the transaction). */
const SESSION_MEMBERS = [
  'reconcileRoundEntries',
  'undispatchedEntry',
  'retargetManualEntry',
  'designerEntryState',
  'deleteEntry',
  'designerEntry',
  'retargetDesignerEntry',
  'insertDesignerEntry',
]
/** The board store's members: the runner and the three root-handle writes. */
const STORE_MEMBERS = ['transaction', 'confirm', 'stage', 'unstage']
/** The open session's members (each one HEAD call on the serializable transaction). */
const OPEN_SESSION_MEMBERS = [
  'taskContexts',
  'beginOperation',
  'insertQuestion',
  'markOperationPrepared',
  'appendOpenedEvent',
]
/** The reads HEAD issued without `ORDER BY` (the rounds' and entries' read order is the board's order). */
const UNORDERED_READS = ['rounds', 'entries', 'roundByOrigin', 'roundStatus', 'entry']

/** HEAD's error construction sites per function, in order (RFC-662 counts them by code). */
const ERROR_SITES: Readonly<Record<string, readonly string[]>> = {
  loadEntry: ['new NotFoundError(TASK_QUESTION_CONFLICT.notFound'],
  assertManualTargetNotSharedMemberHost: [
    "new ValidationError('manual-question-workgroup-member-target'",
  ],
  confirmTaskQuestion: ['new ConflictError(TASK_QUESTION_CONFLICT.notAwaitingConfirm'],
  reassignTaskQuestion: [
    'new ValidationError(TASK_QUESTION_CONFLICT.reassignInvalid',
    'new ConflictError(TASK_QUESTION_CONFLICT.terminal',
    "new ValidationError('manual-question-target-never-run'",
    'new ConflictError(TASK_QUESTION_CONFLICT.alreadyDispatched',
    'new ConflictError(TASK_QUESTION_CONFLICT.terminal',
    'new ConflictError(TASK_QUESTION_CONFLICT.roundMissing',
    'new ConflictError(TASK_QUESTION_CONFLICT.alreadyDispatched',
    'new ConflictError(TASK_QUESTION_CONFLICT.alreadyDispatched',
  ],
  stageTaskQuestion: [
    'new ConflictError(TASK_QUESTION_CONFLICT.notSealed',
    'new ConflictError(TASK_QUESTION_CONFLICT.alreadyDispatched',
  ],
  createManualTaskQuestion: [
    "new ConflictError('task-not-found'",
    "new ValidationError('manual-question-title-required'",
    "new ValidationError('manual-question-title-too-long'",
    "new ValidationError('manual-question-body-required'",
    "new ValidationError('manual-question-body-too-long'",
    "new ValidationError('manual-question-target-required'",
    "new ValidationError('manual-question-target-invalid'",
    "new ValidationError('manual-question-target-never-run'",
  ],
  reconcileTaskQuestionsForRound: [],
  resolveDispatchedEntryHandler: [],
  listTaskQuestions: [],
  summarizeAnswer: [],
  deriveEntryPhase: [],
  taskNodeHasRun: [],
  agentNodeIdsForTask: [],
  taskIsTurnEngineWorkgroup: [],
  isEntrySealed: [],
}
const OPEN_ERROR_SITES = [
  "new ConflictError('task-not-found'",
  "new ConflictError('task-terminal'",
  "new Error('fresh manual-question identity unexpectedly replayed'",
]

const slash = (path: string) => path.split('\\').join('/')
const parse = (path: string, text: string) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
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
interface Site {
  readonly target: string
  readonly dynamic: boolean
  readonly typeOnly: boolean
  readonly names: readonly string[]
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
    ) {
      const names: string[] = []
      if (ts.isImportDeclaration(node)) {
        const bindings = node.importClause?.namedBindings
        if (bindings !== undefined && ts.isNamedImports(bindings))
          for (const element of bindings.elements)
            names.push((element.propertyName ?? element.name).text)
      } else if (node.exportClause !== undefined && ts.isNamedExports(node.exportClause))
        for (const element of node.exportClause.elements)
          names.push((element.propertyName ?? element.name).text)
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
        names,
      })
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    )
      out.push({
        target: resolveSpecifier(node.arguments[0].text),
        dynamic: true,
        typeOnly: false,
        names: ['*'],
      })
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
        /^db(?:\/|$)/.test(target) ||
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
/** Persistence row types, statement builders, transaction primitives and realtime types (comments removed). */
const STATEMENT_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['PersistenceTables', /\bPersistenceTables\b/],
  ['PersistenceDb', /\bPersistence(?:Db|Tx)\b/],
  ['$inferSelect', /\$infer(?:Select|Insert)\b/],
  ['tablesOf(', /\btablesOf\(/],
  ['.select(', /\b(?:db|tx|transaction|reader)\.select(?:Distinct)?\(/],
  ['.update(', /\b(?:db|tx|transaction)\.update\(/],
  ['.insert(', /\b(?:db|tx|transaction)\.insert\(/],
  ['.delete(', /\b(?:db|tx|transaction)\.delete\(/],
  ['insertOne(', /\binsertOne\(/],
  ['sql`', /\bsql`/],
  ['databaseSessionFor(', /\bdatabaseSessionFor\(/],
  ['withTaskExecutionWrite(', /\bwithTaskExecutionWrite\(/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
  ['taskExecutionParticipants', /\btaskExecutionParticipants\b/],
  ['DatabaseHumanGateOperationJournal', /\bDatabaseHumanGateOperationJournal\b/],
  ['publishCommittedEventsAfterCommit(', /\bpublishCommittedEventsAfterCommit\(/],
  ['collaborationFactsChangedAfterCommit(', /\bcollaborationFactsChangedAfterCommit\(/],
  ['RealtimeTopicFamily', /\bRealtimeTopicFamily\b/],
  ['readClarifyAnswerProjection(', /\breadClarifyAnswerProjection\(/],
  ['runIdsWithOutput(db', /\brunIdsWithOutput\(db\b/],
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
      // The closed set is a frozen policy: read only (RFC-673's census counts written state, not this).
      if (/^new (?:Map|WeakMap|Array)\b|^\[\]$|^\{\}$/.test(init)) findings.push(`state ${name}`)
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
  const allowedImports = new Set(['@/platform/errors/domainErrors'])
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !allowedImports.has(node.moduleSpecifier.text)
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
/** A class method's text, comments removed. */
function methodBody(rel: string, text: string, cls: string, name: string): string {
  const sf = parse(rel, text)
  const klass = sf.statements.find(
    (statement): statement is ts.ClassDeclaration =>
      ts.isClassDeclaration(statement) && statement.name?.text === cls,
  )
  const method = klass?.members.find(
    (member): member is ts.MethodDeclaration =>
      ts.isMethodDeclaration(member) && member.name.getText(sf) === name,
  )
  return method === undefined
    ? ''
    : code(`${rel}#${cls}.${name}`, `class X { ${method.getText(sf)} }`)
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
  const members = factoryMembers(STORE, text, 'createTaskQuestionBoardReads')
  const findings: string[] = []
  if (!sameMembers(members.keys(), READ_MEMBERS))
    findings.push(`members: ${[...members.keys()].join(', ')}`)
  for (const [name, member] of members) {
    if (member.async) findings.push(`${name}: async`)
    if (/\btx\b|\bawait\b/.test(member.body)) findings.push(`${name}: awaited or on a transaction`)
    if (count(member.body, 'return ') !== 1) findings.push(`${name}: not one call`)
    const calls =
      (/^db\.select\(/.test(member.returns) ? 1 : 0) +
      count(member.returns, 'taskExecutionParticipants.create') +
      count(member.returns, 'runIdsWithOutput(db,') +
      count(member.returns, 'readClarifyAnswerProjection(db,')
    if (calls !== 1) findings.push(`${name}: ${calls} calls`)
  }
  return findings
}
/** The board session: exactly its members, each on the transaction, one HEAD call each, deciding nothing. */
function sessionFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createTaskQuestionBoardSession')
  const findings: string[] = []
  if (!sameMembers(members.keys(), SESSION_MEMBERS))
    findings.push(`members: ${[...members.keys()].join(', ')}`)
  for (const [name, member] of members) {
    if (member.async) findings.push(`${name}: async`)
    if (/\bdb\b/.test(member.body)) findings.push(`${name}: on the root handle`)
    if (/\bif \(|\bfor \(|\bthrow\b|\bawait\b/.test(member.body)) findings.push(`${name}: decides`)
    const calls =
      (/^tx\.(?:select|update|insert|delete)\(/.test(member.returns) ? 1 : 0) +
      count(member.returns, 'reconcileRoundEntriesTx(tx,')
    if (calls !== 1) findings.push(`${name}: ${calls} calls`)
  }
  return findings
}
/** The board store: the runner forwards inline once; the three writes on the root handle. */
const BOARD_RUNNER =
  'transaction: <T>(body: (session: TaskQuestionBoardSession) => Promise<T>): Promise<T> => databaseSessionFor(db).transaction(async (tx) => body(createTaskQuestionBoardSession(tx)))'
function storeFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createTaskQuestionBoardStore')
  const findings: string[] = []
  if (!sameMembers(members.keys(), STORE_MEMBERS))
    findings.push(`members: ${[...members.keys()].join(', ')}`)
  const all = code(STORE, text)
    .replace(/,\s*\)/g, ')')
    .replace(/\(\s+/g, '(')
  if (count(all, BOARD_RUNNER) !== 1) findings.push('the runner is not the inline forward')
  for (const name of ['confirm', 'stage', 'unstage']) {
    const member = members.get(name)
    if (member === undefined) continue
    if (!/^db\.update\(taskQuestions\)/.test(member.returns))
      findings.push(`${name}: not one root write`)
    if (/\btx\b|\bif \(|\bthrow\b/.test(member.body))
      findings.push(`${name}: decides or in a transaction`)
  }
  if (count(code(STORE, text), 'databaseSessionFor(') !== 1)
    findings.push('not one transaction primitive')
  return findings
}
/** The open's store and session: their own factory, one inline serializable forward, one HEAD call per member. */
const OPEN_RUNNER =
  'serializable: <T>(body: (session: ManualQuestionOpenSession) => Promise<T>): Promise<T> => databaseSessionFor(db).serializable(async (tx) => body(createManualQuestionOpenSession(tx, input.journal, input.taskExecutionParticipants)))'
function writerFindings(text: string): string[] {
  const findings: string[] = []
  const session = factoryMembers(WRITER, text, 'createManualQuestionOpenSession')
  if (!sameMembers(session.keys(), OPEN_SESSION_MEMBERS))
    findings.push(`session members: ${[...session.keys()].join(', ')}`)
  for (const [name, member] of session) {
    if (/\bdb\b/.test(member.body)) findings.push(`${name}: on the root handle`)
    if (/\bif \(|\bthrow\b/.test(member.body)) findings.push(`${name}: decides`)
  }
  if (
    session.get('insertQuestion')?.body.trim() !==
    '{ const { taskQuestions } = tablesOf(tx); await insertOne(tx, taskQuestions, question); }'
  )
    findings.push('insertQuestion: not HEAD insert')
  const store = factoryMembers(WRITER, text, 'createManualQuestionOpenStore')
  if (!sameMembers(store.keys(), ['serializable', 'publishAfterCommit']))
    findings.push(`store members: ${[...store.keys()].join(', ')}`)
  const all = code(WRITER, text)
    .replace(/,\s*\)/g, ')')
    .replace(/\(\s+/g, '(')
  if (count(all, OPEN_RUNNER) !== 1) findings.push('the runner is not the inline forward')
  if (
    store.get('publishAfterCommit')?.returns.trim().replace(/;$/, '') !==
    'publishCommittedEventsAfterCommit(db, eventRefs)'
  )
    findings.push('the publication is not on the root handle')
  // The unique-insert scan (`rfc359-w8-t29`) pairs a read and an insert of one table in one `tx` scope: the open's insert
  // has no `onConflictDo*`, so no `.from(taskQuestions)` may share its file.
  if (/\.from\(taskQuestions\)/.test(code(WRITER, text)))
    findings.push('a task question read beside the insert')
  return findings
}

/** A function's `store.transaction(<callback>)` calls: the callback's code and the statement after the runner's. */
function runnerCallbacks(text: string, name: string): { callback: string; next: string }[] {
  const sf = parse(BOARD, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  const out: { callback: string; next: string }[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      /\bstore\.transaction$/.test(node.expression.getText(sf)) &&
      node.arguments[0] !== undefined
    ) {
      let statement: ts.Node = node
      while (!ts.isExpressionStatement(statement) && statement.parent !== undefined)
        statement = statement.parent
      const block = statement.parent
      const siblings = ts.isBlock(block) || ts.isSourceFile(block) ? [...block.statements] : []
      const after = siblings[siblings.indexOf(statement as ts.Statement) + 1]
      out.push({
        callback: code(`${BOARD}#cb`, `(${node.arguments[0].getText(sf)})`),
        next: after === undefined ? '' : code(`${BOARD}#next`, after.getText(sf)).trim(),
      })
    }
    ts.forEachChild(node, visit)
  }
  if (fn !== undefined) visit(fn)
  return out
}
/** The board's transaction shape: four inline callbacks; reassign's refusals after the runner returns. */
function boardShapeFindings(text: string): string[] {
  const findings: string[] = []
  const all = code(BOARD, text)
  if (count(all, 'store.transaction(') !== 4)
    findings.push(`${count(all, 'store.transaction(')} runner calls`)
  const reconcile = functionBody(BOARD, text, 'reconcileTaskQuestionsForRound')
  const skip = reconcile.indexOf(
    "if (round.status === 'canceled' || round.status === 'abandoned') return;",
  )
  const runner = reconcile.indexOf(
    'await dependencies.store.transaction((session) => session.reconcileRoundEntries(round));',
  )
  if (skip < 0 || runner < skip)
    findings.push('the canceled / abandoned skip is not before the transaction')
  // Each of reassign's three callbacks only sets its flag and returns; the refusal is the statement after the runner.
  const callbacks = runnerCallbacks(text, 'reassignTaskQuestion')
  const names = ['the manual move', 'the designer removal', 'the designer add or retarget']
  if (callbacks.length !== 3) findings.push(`${callbacks.length} reassign callbacks`)
  callbacks.forEach(({ callback, next }, i) => {
    if (errorSites(callback).length > 0) findings.push(`a refusal inside ${names[i]}`)
    // Inside a callback every statement runs on the transaction: no read of the root handle's port.
    if (/\breads\.|\bdependencies\.reads\b|\bstore\.(?:confirm|stage|unstage)\(/.test(callback))
      findings.push(`${names[i]} reads or writes on the root handle`)
    if (
      !/^if \(!?\w+\) \{ throw new ConflictError\(TASK_QUESTION_CONFLICT\.alreadyDispatched,/.test(
        next,
      )
    )
      findings.push(`the refusal does not follow ${names[i]}`)
  })
  // The list's per-round reconcile and the open's callback likewise use their session only.
  for (const { callback } of runnerCallbacks(text, 'reconcileTaskQuestionsForRound'))
    if (!/^\(?\(session\) => session\.reconcileRoundEntries\(round\)\)?;?\s*$/.test(callback))
      findings.push('the per-round reconcile callback is not the one session call')
  return findings
}
/** The list's order: the rounds, the reconcile loop, the task status and terminal filter, the entries, one projection. */
function listFindings(text: string): string[] {
  const body = functionBody(BOARD, text, 'listTaskQuestions')
  const findings: string[] = []
  const order = [
    'const rounds = await reads.rounds(taskId);',
    'for (const round of rounds) await reconcileTaskQuestionsForRound(dependencies, round);',
    'const [task] = await reads.taskStatuses(taskId);',
    'if (task !== undefined && isTerminalTaskStatus(task.status)) return [];',
    'const entries = await reads.entries(taskId);',
    'const runs = await reads.taskRuns(taskId);',
    'const outputRunIds = await reads.runIdsWithOutput(runs.map((r) => r.id));',
    'await Promise.all(rounds.map(async (r) => [r.id, await reads.answerProjection(r)] as const))',
  ]
  let at = -1
  for (const anchor of order) {
    const next = body.indexOf(anchor)
    if (next < 0 || next < at) findings.push(`out of order: ${anchor}`)
    at = Math.max(at, next)
  }
  if (count(body, 'Promise.all(') !== 1) findings.push('not one Promise.all')
  return findings
}
/** Stage: the not-sealed refusal before lock B; the writes and their clock draws inside it. */
function stageFindings(text: string): string[] {
  const body = functionBody(BOARD, text, 'stageTaskQuestion')
  const findings: string[] = []
  // Lock B is the stage's alone in the board (HEAD took it nowhere else): neither dropped nor widened.
  const all = code(BOARD, text)
  if (count(all, 'getTaskQuestionWriteSem(') !== 1 || count(body, 'getTaskQuestionWriteSem(') !== 1)
    findings.push('lock B is not taken once, in the stage')
  if (/\bgetTaskWriteSem\(/.test(all)) findings.push('the board takes lock A')
  const refusal = body.indexOf('new ConflictError(TASK_QUESTION_CONFLICT.notSealed')
  const lock = body.indexOf(
    'await dependencies.permits.getTaskQuestionWriteSem(entry.taskId).run(async () => {',
  )
  if (lock < 0) findings.push('lock B is not taken through the execution permits')
  if (refusal < 0 || refusal > lock) findings.push('the not-sealed refusal is not before lock B')
  const inside = body.slice(lock)
  for (const write of ['dependencies.store.stage(', 'dependencies.store.unstage('])
    if (body.indexOf(write) < lock) findings.push(`${write} outside lock B`)
  if (count(inside, 'Date.now()') !== 3 || count(body, 'Date.now()') !== 3)
    findings.push('the three clock draws are not inside lock B')
  return findings
}
/** The clock and id draws per function (count). */
function drawFindings(board: string, open: string): string[] {
  const findings: string[] = []
  const expectDraws = (where: string, body: string, clock: number, ids: number) => {
    if (count(body, 'Date.now()') !== clock)
      findings.push(`${where}: Date.now() ×${count(body, 'Date.now()')}`)
    if (count(body, 'ulid(') !== ids) findings.push(`${where}: ulid( ×${count(body, 'ulid(')}`)
  }
  expectDraws('list', functionBody(BOARD, board, 'listTaskQuestions'), 0, 0)
  expectDraws('confirm', functionBody(BOARD, board, 'confirmTaskQuestion'), 2, 0)
  const reassign = functionBody(BOARD, board, 'reassignTaskQuestion')
  expectDraws('reassign', reassign, 3, 1)
  // The designer's clock before its transaction, its id inside (on the insert path only).
  const now = reassign.indexOf('const now = Date.now();')
  const designerTx = reassign.indexOf('await session.designerEntry(')
  if (now < 0 || now > designerTx)
    findings.push('reassign: the designer clock is not before its transaction')
  if (reassign.indexOf('id: ulid(),') < designerTx)
    findings.push('reassign: the designer id is not inside its callback')
  expectDraws('stage', functionBody(BOARD, board, 'stageTaskQuestion'), 3, 0)
  expectDraws('create', functionBody(BOARD, board, 'createManualTaskQuestion'), 0, 0)
  const create = methodBody(OPEN, open, 'ManualQuestionOpenCreation', 'create')
  expectDraws('open', create, 1, 4)
  const callback = create.indexOf('await this.store.serializable(async (session) => {')
  for (const before of [
    'const at = input.now ?? Date.now();',
    'const operationId = ulid(at);',
    'const questionId = ulid(at);',
    'const originNodeRunId = ulid(at);',
  ])
    if (create.indexOf(before) < 0 || create.indexOf(before) > callback)
      findings.push(`open: ${before} is not before the transaction`)
  if (create.indexOf('questionId: ulid(at),') < callback)
    findings.push("open: the question's own id is not drawn inside the callback")
  return findings
}
/** The error construction sites per function, in order. */
function errorFindings(board: string, open: string, domain: string): string[] {
  const findings: string[] = []
  for (const [name, sites] of Object.entries(ERROR_SITES)) {
    const actual = errorSites(functionBody(BOARD, board, name))
    if (JSON.stringify(actual) !== JSON.stringify(sites))
      findings.push(`${name}: ${JSON.stringify(actual)}`)
  }
  if (errorSites(code(BOARD, board)).length !== 21)
    findings.push(`board: ${errorSites(code(BOARD, board)).length} sites`)
  const admission = errorSites(functionBody(ADMISSION, domain, 'assertTaskAcceptsQuestions'))
  if (JSON.stringify(admission) !== JSON.stringify(["new ConflictError('task-terminal'"]))
    findings.push(`assertTaskAcceptsQuestions: ${JSON.stringify(admission)}`)
  const create = methodBody(OPEN, open, 'ManualQuestionOpenCreation', 'create')
  if (JSON.stringify(errorSites(create)) !== JSON.stringify(OPEN_ERROR_SITES))
    findings.push(`open: ${JSON.stringify(errorSites(create))}`)
  // The open's refusals are thrown inside its callback; the publication follows the runner.
  const callback = create.indexOf('await this.store.serializable(async (session) => {')
  const publish = create.indexOf('await this.store.publishAfterCommit(created.eventRefs);')
  for (const site of OPEN_ERROR_SITES)
    if (create.indexOf(site) < callback || create.indexOf(site) > publish)
      findings.push(`open: ${site} is not inside the callback`)
  if (publish < 0 || create.indexOf('return created;') < publish)
    findings.push('open: the publication does not follow the runner')
  return findings
}
/** The open's callback: HEAD's five calls, once each, in HEAD's order, all inside the runner's callback. */
function openOrderFindings(open: string): string[] {
  const create = methodBody(OPEN, open, 'ManualQuestionOpenCreation', 'create')
  const findings: string[] = []
  const callback = create.indexOf('await this.store.serializable(async (session) => {')
  const publish = create.indexOf('await this.store.publishAfterCommit(created.eventRefs);')
  let at = callback
  for (const step of [
    'await session.taskContexts(input.taskId)',
    'await session.beginOperation({',
    'await session.insertQuestion(question)',
    'await session.markOperationPrepared({',
    'await session.appendOpenedEvent({',
  ]) {
    const position = create.indexOf(step)
    if (count(create, step) !== 1 || position < at || (publish >= 0 && position > publish))
      findings.push(`open: ${step} is not once, in order, inside the callback`)
    at = Math.max(at, position)
  }
  return findings
}
/** The unordered reads keep no `ORDER BY`. */
function orderFindings(text: string): string[] {
  const reads = factoryMembers(STORE, text, 'createTaskQuestionBoardReads')
  return UNORDERED_READS.filter((name) =>
    /\.orderBy\(/.test(reads.get(name)?.body ?? '.orderBy('),
  ).map((name) => `${name}: ordered`)
}
/** The route adapter: one deferred import for the board (the entry), no static take of the board's modules. */
function adapterFindings(text: string): string[] {
  const sites = specifiers(join(SRC, `${ADAPTER}.ts`), text)
  const findings: string[] = []
  const board = sites.filter((site) => [BOARD, STORE, ENTRY, ENTRIES, OLD].includes(site.target))
  const deferred = board.filter((site) => site.dynamic).map((site) => site.target)
  if (JSON.stringify(deferred) !== JSON.stringify([ENTRY]))
    findings.push(`deferred: ${deferred.join(' ')}`)
  for (const site of board) if (!site.dynamic) findings.push(`static: ${site.target}`)
  const all = code(ADAPTER, text)
  if (
    !all.includes(
      "const loadQuestionOperations = () => import('./questions/taskQuestionBoardEntry');",
    )
  )
    findings.push('the board loader is not the one deferred import')
  // Each operation awaits the one import and calls its entry function at once (HEAD's single wait).
  for (const [operation, entry] of [
    ['list', 'listQuestions'],
    ['createManual', 'createManualQuestion'],
    ['confirm', 'confirmQuestion'],
    ['reassign', 'reassignQuestion'],
    ['stage', 'stageQuestion'],
  ] as const)
    if (
      !all.includes(
        `${operation}: async (request) => await (await loadQuestionOperations()).${entry}(board,`,
      )
    )
      findings.push(`${operation}: not one wait before its entry`)
  return findings
}
/** The entry: the use cases and the factory taken statically; each function one synchronous binding. */
function entryFindings(text: string): string[] {
  const sites = specifiers(join(SRC, `${ENTRY}.ts`), text)
  const findings: string[] = []
  const values = sites
    .filter((site) => !site.typeOnly)
    .map((site) => `${site.dynamic ? 'deferred' : 'static'} ${site.target}`)
  if (JSON.stringify(values) !== JSON.stringify([`static ${BOARD}`, `static ${STORE}`]))
    findings.push(`imports: ${values.join(' | ')}`)
  for (const [entry, useCase] of [
    ['listQuestions', 'listTaskQuestions'],
    ['createManualQuestion', 'createManualTaskQuestion'],
    ['confirmQuestion', 'confirmTaskQuestion'],
    ['reassignQuestion', 'reassignTaskQuestion'],
    ['stageQuestion', 'stageTaskQuestion'],
  ] as const)
    if (
      !new RegExp(
        `\\{ return ${useCase}\\(createTaskQuestionBoardDependencies\\(input\\), [^;]*\\); \\}\\s*$`,
      ).test(functionBody(ENTRY, text, entry))
    )
      findings.push(`${entry}: not the one binding`)
  if (/\bawait\b|\basync\b/.test(code(ENTRY, text))) findings.push('the entry awaits')
  return findings
}
/** RFC-633: no facts-changed hint in the moved code (HEAD sent none). */
function signalFindings(texts: Readonly<Record<string, string>>): string[] {
  return Object.entries(texts)
    .filter(([rel, text]) => /\bcollaborationFactsChangedAfterCommit\b/.test(code(rel, text)))
    .map(([rel]) => `${rel}: signals facts`)
}

const PRODUCTION = walk(SRC).map((abs) => ({ rel: srcPath(abs), text: readFileSync(abs, 'utf8') }))

describe('RFC-688 ① the placement', () => {
  test(
    'taskQuestions.ts is gone; each moved or new name is declared once, in its file; the oracles and the writer class are gone',
    () => {
      expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
      expect(existsSync(join(SRC, `${OLD}.ts`))).toBe(false)
      const declared = new Map<string, string[]>()
      const reexported: string[] = []
      const takenFromOld: string[] = []
      const gone: string[] = []
      for (const { rel, text } of PRODUCTION) {
        for (const name of declaredNames(rel, text)) {
          if (MOVED_NAMES.includes(name)) declared.set(name, [...(declared.get(name) ?? []), rel])
          if (GONE.includes(name)) gone.push(`${rel}#${name}`)
        }
        for (const name of reExports(rel, text))
          if (MOVED_NAMES.includes(name) || GONE.includes(name)) reexported.push(`${rel}#${name}`)
        for (const site of specifiers(join(SRC, `${rel}.ts`), text))
          if (site.target === OLD) takenFromOld.push(rel)
      }
      for (const [file, names] of Object.entries(MOVED))
        for (const name of names)
          expect([name, (declared.get(name) ?? []).sort()]).toEqual([
            name,
            [file, ...(UNRELATED[name] ?? [])].sort(),
          ])
      expect(reexported).toEqual([])
      expect(takenFromOld).toEqual([])
      // The production copies of the same names (the scheduler's all-role park, task-execution's recovery read) stay.
      expect(gone.sort()).toEqual([
        `${CO}infrastructure/taskDagCollaborationOperations#loadUndispatchedParkTargets`,
        'modules/task-execution/infrastructure/taskRecoveryOperations#hasUndispatchedDesignerQuestions',
      ])
      // The route contract keeps the one declaration of the reassign result.
      const reassignAction = PRODUCTION.filter(({ rel, text }) =>
        declaredNames(rel, text).includes('ReassignTaskQuestionAction'),
      ).map(({ rel }) => rel)
      expect(reassignAction).toEqual([`${CO}application/ports/collaborationRouteOperations`])
    },
    CORPUS_TIMEOUT,
  )

  test('the route adapter, the entry, the dispatch, the seal session and the automatic dispatch take the new places', () => {
    expect(adapterFindings(read(ADAPTER))).toEqual([])
    expect(entryFindings(read(ENTRY))).toEqual([])
    const dispatchText = read(DISPATCH)
    const taking = (rel: string, text: string) =>
      specifiers(join(SRC, `${rel}.ts`), text)
        .filter((site) => [ADMISSION, BOARD, STORE, OLD].includes(site.target))
        .map(
          (site) =>
            `${site.dynamic ? 'deferred' : 'static'} ${site.target}#${[...site.names].sort().join(',')}`,
        )
    expect(taking(DISPATCH, dispatchText)).toEqual([
      `static ${ADMISSION}#QUESTION_DISPATCH_CLOSED_TASK_STATUSES,assertTaskAcceptsQuestions`,
      `static ${BOARD}#taskNodeHasRun`,
    ])
    expect(taking(DISPATCH_STORE, read(DISPATCH_STORE))).toEqual([
      `static ${STORE}#createTaskQuestionBoardReads`,
    ])
    expect(code(DISPATCH, dispatchText)).toContain(
      'await taskNodeHasRun(dependencies.boardReads, taskId, targetNodeId)',
    )
    expect(code(DISPATCH_STORE, read(DISPATCH_STORE))).toContain(
      'boardReads: createTaskQuestionBoardReads(input),',
    )
    expect(read(SEAL_STORE)).toContain(
      "import { reconcileRoundEntriesTx } from '../questions/taskQuestionEntries'",
    )
    expect(read(AUTO_STORE)).toContain(
      "import { loadSealedQuestionIds } from '../questions/taskQuestionEntries'",
    )
    // The command context still builds the open's store (with its journal) statically.
    expect(code(COMMAND_CONTEXT, read(COMMAND_CONTEXT))).toContain(
      'manualQuestions: createManualQuestionOpenStore({ db: input.db, journal: new DatabaseHumanGateOperationJournal(input.taskLock, input.historyRestrictions), taskExecutionParticipants: input.taskExecutionParticipants, }),',
    )
  })

  test('negative controls: a second declaration, a re-export, the old path, a static or a second deferred import', () => {
    expect(
      declaredNames(
        'x.ts',
        'export function listTaskQuestions() {}\nexport const MANUAL_BODY_MAX = 1\n',
      ).filter((name) => MOVED_NAMES.includes(name)),
    ).toEqual(['listTaskQuestions', 'MANUAL_BODY_MAX'])
    expect(
      declaredNames('x.ts', 'export async function loadUndispatchedParkTargets() {}').filter(
        (name) => GONE.includes(name),
      ),
    ).toEqual(['loadUndispatchedParkTargets'])
    expect(reExports('x.ts', "export { taskNodeHasRun } from './y'")).toEqual(['taskNodeHasRun'])
    expect(
      specifiers(
        join(SRC, `${CO}infrastructure/x.ts`),
        "const m = await import('./taskQuestions')",
      ),
    ).toEqual([{ target: OLD, dynamic: true, typeOnly: false, names: ['*'] }])
    const adapter = read(ADAPTER)
    const loader =
      "const loadQuestionOperations = () => import('./questions/taskQuestionBoardEntry')"
    expect(adapter).toContain(loader)
    // The RFC-683 shape: the use case and the factory as two deferred imports (N1).
    expect(
      adapterFindings(
        adapter.replace(
          loader,
          "const loadQuestionOperations = () => import('../application/questions/taskQuestionBoard')\nconst loadQuestionStore = () => import('./questions/taskQuestionBoardStore')",
        ),
      ),
    ).toContain(`deferred: ${BOARD} ${STORE}`)
    // The entry loaded at boot.
    expect(
      adapterFindings(`import * as entry from './questions/taskQuestionBoardEntry'\n${adapter}`),
    ).toContain(`static: ${ENTRY}`)
    // An extra wait before the entry is called.
    expect(
      adapterFindings(
        adapter
          .replace(
            '      ).confirmQuestion(board, request.entryId, request.actor),',
            '      ).confirmQuestion(await Promise.resolve(board), request.entryId, request.actor),',
          )
          .replace(
            'await (await loadQuestionOperations()).confirmQuestion(board, request.entryId, request.actor),',
            'await (await loadQuestionOperations()).confirmQuestion(await Promise.resolve(board), request.entryId, request.actor),',
          ),
      ),
    ).toContain('confirm: not one wait before its entry')
    const entry = read(ENTRY)
    expect(
      entryFindings(
        entry.replace(
          'return listTaskQuestions(createTaskQuestionBoardDependencies(input), taskId, opts)',
          'return Promise.resolve().then(async () => await listTaskQuestions(createTaskQuestionBoardDependencies(input), taskId, opts))',
        ),
      ),
    ).toEqual(['listQuestions: not the one binding', 'the entry awaits'])
    expect(
      entryFindings(
        `${entry}\nconst later = () => import('../../application/questions/taskQuestionBoard')\n`,
      ),
    ).toEqual([`imports: static ${BOARD} | static ${STORE} | deferred ${BOARD}`])
  })
})

describe('RFC-688 ② the layering', () => {
  test('application and domain take no infrastructure, persistence, statement or primitive, and hold no state', () => {
    for (const rel of [...APPLICATION, ADMISSION]) {
      const text = read(rel)
      expect([rel, forbidden(rel, text)]).toEqual([rel, []])
      expect([rel, statementMarkers(rel, text)]).toEqual([rel, []])
      expect([rel, moduleState(rel, text)]).toEqual([rel, []])
    }
    expect(impurities(ADMISSION, read(ADMISSION))).toEqual([])
    // Positive controls: the board takes its port, the domain rule, the command entry and task-execution's public reads.
    const board = read(BOARD)
    for (const anchor of [
      "from '../ports/taskQuestionBoard'",
      "from '../../domain/taskQuestionAdmission'",
      "from '../commandEntries'",
      "from '@/modules/task-execution/public/queries'",
    ])
      expect([anchor, board.includes(anchor)]).toEqual([anchor, true])
  })

  test('negative controls: an infrastructure import, a row type, a statement, module state, a domain clock', () => {
    expect(
      forbidden(BOARD, "import { tablesOf } from '@/platform/persistence/sessionTables'"),
    ).toEqual([`${BOARD} -> platform/persistence/sessionTables`])
    expect(
      forbidden(BOARD, "import { x } from '../../infrastructure/questions/taskQuestionEntries'"),
    ).toEqual([`${BOARD} -> ${ENTRIES}`])
    expect(
      forbidden(
        BOARD,
        "import type { HumanGateTaskLockPort } from '../../composition/required-ports'",
      ),
    ).toEqual([])
    expect(statementMarkers(BOARD, "type R = PersistenceTables['taskQuestions']")).toEqual([
      `${BOARD}: PersistenceTables`,
    ])
    expect(statementMarkers(BOARD, 'await db.update(taskQuestions).set({})')).toEqual([
      `${BOARD}: .update(`,
    ])
    expect(moduleState(BOARD, 'let cache = 0\nconst seen = new Map()\n')).toEqual([
      'let cache',
      'state seen',
    ])
    expect(impurities(ADMISSION, 'export const t = Date.now()')).toEqual(['Date.now'])
  })
})

describe('RFC-688 ③ the statements', () => {
  test('only the infrastructure files hold them; reads on the root, session members on the transaction; nothing decides', () => {
    const store = read(STORE)
    expect(readFindings(store)).toEqual([])
    expect(sessionFindings(store)).toEqual([])
    expect(storeFindings(store)).toEqual([])
    expect(writerFindings(read(WRITER))).toEqual([])
    for (const rel of INFRASTRUCTURE) expect([rel, decisions(rel, read(rel))]).toEqual([rel, []])
    // The write protocol is the one the clarify seal session reconciles with.
    expect(code(ENTRIES, read(ENTRIES))).toContain(
      'export async function reconcileRoundEntriesTx(tx: PersistenceTx, round: ClarifyRoundRow): Promise<void> {',
    )
  })

  test('negative controls: an async read, a session member on the root, a decision, a split runner, a merged session', () => {
    const store = read(STORE)
    expect(
      readFindings(store.replace('    rounds(taskId) {', '    async rounds(taskId) {')),
    ).toEqual(['rounds: async'])
    expect(
      sessionFindings(
        store.replace(
          'return tx.delete(taskQuestions).where(eq(taskQuestions.id, entryId))',
          'return db.delete(taskQuestions).where(eq(taskQuestions.id, entryId))',
        ),
      ),
    ).toContain('deleteEntry: on the root handle')
    expect(
      sessionFindings(
        store.replace(
          '    undispatchedEntry(entryId) {\n',
          "    undispatchedEntry(entryId) {\n      if (entryId === '') throw new Error('x')\n",
        ),
      ),
    ).toContain('undispatchedEntry: decides')
    expect(decisions(STORE, "throw new ConflictError('x', 'y')")).toEqual([
      'throw',
      'new ConflictError',
    ])
    expect(
      storeFindings(
        store.replace(
          'databaseSessionFor(db).transaction(async (tx) => body(createTaskQuestionBoardSession(tx))),',
          'databaseSessionFor(db).transaction(run),',
        ),
      ),
    ).toEqual(['the runner is not the inline forward'])
    // A second transaction primitive in the store (the anchor is formatting-independent).
    expect(store).toContain('    confirm(confirmation) {\n')
    expect(
      storeFindings(
        store.replace(
          '    confirm(confirmation) {\n',
          '    confirm(confirmation) {\n      void databaseSessionFor(db)\n',
        ),
      ),
    ).toContain('not one transaction primitive')
    const writer = read(WRITER)
    // The open's session merged with a task question read (the unique-insert scan would report it).
    expect(
      writerFindings(
        writer.replace(
          '    async insertQuestion(question) {',
          '    taken(id: string) {\n      const { taskQuestions } = tablesOf(tx)\n      return tx.select().from(taskQuestions).where(eq(taskQuestions.id, id))\n    },\n    async insertQuestion(question) {',
        ),
      ),
    ).toEqual([
      'session members: taskContexts, beginOperation, taken, insertQuestion, markOperationPrepared, appendOpenedEvent',
      'a task question read beside the insert',
    ])
    expect(
      writerFindings(
        writer.replace(
          'return publishCommittedEventsAfterCommit(db, eventRefs)',
          'return publishCommittedEventsAfterCommit(input.journal, eventRefs)',
        ),
      ),
    ).toEqual(['the publication is not on the root handle'])
  })
})

describe('RFC-688 ④ ⑤ the transaction shape and HEAD order', () => {
  test('inline callbacks, refusals where HEAD threw them, lock B after the seal check, the draws, one projection', () => {
    const board = read(BOARD)
    const open = read(OPEN)
    expect(boardShapeFindings(board)).toEqual([])
    expect(listFindings(board)).toEqual([])
    expect(stageFindings(board)).toEqual([])
    expect(drawFindings(board, open)).toEqual([])
    expect(errorFindings(board, open, read(ADMISSION))).toEqual([])
    expect(openOrderFindings(open)).toEqual([])
    expect(orderFindings(read(STORE))).toEqual([])
  })

  test('negative controls: a refusal in a callback, a skipped empty round, a moved filter, a late lock, a draw, an order', () => {
    const board = read(BOARD)
    const open = read(OPEN)
    // reassign's 409 thrown inside its callback (HEAD's COMMIT would become a ROLLBACK).
    expect(
      boardShapeFindings(
        board.replace(
          '      if (stillOpen.length === 0) return\n',
          "      if (stillOpen.length === 0)\n        throw new ConflictError(TASK_QUESTION_CONFLICT.alreadyDispatched, 'x')\n",
        ),
      ),
    ).toContain('a refusal inside the manual move')
    // The manual move's CAS read moved to the read port (the root handle) inside the callback.
    expect(
      boardShapeFindings(
        board.replace(
          '      const stillOpen = await session.undispatchedEntry(entryId)\n',
          '      const stillOpen = (await reads.entry(entryId)).filter((row) => row.dispatchedAt === null)\n',
        ),
      ),
    ).toEqual(['the manual move reads or writes on the root handle'])
    // The per-round reconcile callback doing more than its one session call.
    expect(
      boardShapeFindings(
        board.replace(
          'await dependencies.store.transaction((session) => session.reconcileRoundEntries(round))',
          'await dependencies.store.transaction(async (session) => {\n    await session.reconcileRoundEntries(round)\n    await session.undispatchedEntry(round.id)\n  })',
        ),
      ),
    ).toContain('the per-round reconcile callback is not the one session call')
    // The canceled / abandoned skip moved into the transaction.
    expect(
      boardShapeFindings(
        board.replace(
          "  if (round.status === 'canceled' || round.status === 'abandoned') return\n  await dependencies.store.transaction((session) => session.reconcileRoundEntries(round))",
          "  await dependencies.store.transaction((session) => session.reconcileRoundEntries(round))\n  if (round.status === 'canceled' || round.status === 'abandoned') return",
        ),
      ),
    ).toEqual(['the canceled / abandoned skip is not before the transaction'])
    // The terminal filter before the reconcile.
    const terminal =
      '  const [task] = await reads.taskStatuses(taskId)\n  if (task !== undefined && isTerminalTaskStatus(task.status)) return []\n'
    expect(board).toContain(terminal)
    expect(
      listFindings(
        board
          .replace(terminal, '')
          .replace(
            '  const rounds = await reads.rounds(taskId)\n',
            `${terminal}  const rounds = await reads.rounds(taskId)\n`,
          ),
      ),
    ).toEqual([
      'out of order: const [task] = await reads.taskStatuses(taskId);',
      'out of order: if (task !== undefined && isTerminalTaskStatus(task.status)) return [];',
    ])
    // The projections made sequential.
    expect(
      listFindings(
        board.replace(
          'await Promise.all(rounds.map(async (r) => [r.id, await reads.answerProjection(r)] as const)),',
          'await (async () => { const out = []; for (const r of rounds) out.push([r.id, await reads.answerProjection(r)] as const); return out })(),',
        ),
      ),
    ).toContain('not one Promise.all')
    // The not-sealed refusal moved inside lock B.
    expect(
      stageFindings(
        board.replace(
          '  if (staged && !(await isEntrySealed(dependencies.reads, entry))) {',
          '  await dependencies.permits.getTaskQuestionWriteSem(entry.taskId).run(async () => {})\n  if (staged && !(await isEntrySealed(dependencies.reads, entry))) {',
        ),
      ),
    ).toContain('the not-sealed refusal is not before lock B')
    // Lock B widened to the manual reassign as well.
    expect(
      stageFindings(
        board.replace(
          '    let updated = false\n',
          '    let updated = false\n    await dependencies.permits.getTaskQuestionWriteSem(entry.taskId).run(async () => {})\n',
        ),
      ),
    ).toEqual(['lock B is not taken once, in the stage'])
    // The open's committed event dropped, or appended before the insert.
    expect(
      openOrderFindings(
        open.replace(
          '      const eventRef = await session.appendOpenedEvent({',
          '      const eventRef = await Promise.resolve(null) && ({',
        ),
      ),
    ).toEqual([
      'open: await session.appendOpenedEvent({ is not once, in order, inside the callback',
    ])
    expect(
      drawFindings(
        board.replace('confirmedAt: Date.now(),', 'confirmedAt: Date.now() + Date.now(),'),
        open,
      ),
    ).toEqual(['confirm: Date.now() ×3'])
    expect(
      drawFindings(
        board,
        open.replace('        questionId: ulid(at),', '        questionId: questionId,'),
      ),
    ).toEqual(['open: ulid( ×3', "open: the question's own id is not drawn inside the callback"])
    expect(
      errorFindings(
        board.replace("'manual-question-body-too-long'", "'manual-question-body-long'"),
        open,
        read(ADMISSION),
      ),
    ).toHaveLength(1)
    expect(
      errorFindings(
        board,
        open
          .replace(
            "      if (begun.replayed) throw new Error('fresh manual-question identity unexpectedly replayed')\n",
            '',
          )
          .replace(
            '    await this.store.publishAfterCommit(created.eventRefs)\n',
            "    await this.store.publishAfterCommit(created.eventRefs)\n    if (created.id === '') throw new Error('fresh manual-question identity unexpectedly replayed')\n",
          ),
        read(ADMISSION),
      ),
    ).toEqual([
      "open: new Error('fresh manual-question identity unexpectedly replayed' is not inside the callback",
    ])
    expect(
      orderFindings(
        read(STORE).replace(
          'return db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId))',
          'return db.select().from(taskQuestions).where(eq(taskQuestions.taskId, taskId)).orderBy(taskQuestions.id)',
        ),
      ),
    ).toEqual(['entries: ordered'])
  })
})

describe('RFC-688 ⑥ RFC-633', () => {
  test('no moved or new file sends a facts-changed hint (HEAD signalled none of these writes)', () => {
    const texts = Object.fromEntries(
      [...APPLICATION, ADMISSION, ...INFRASTRUCTURE].map((rel) => [rel, read(rel)]),
    )
    expect(signalFindings(texts)).toEqual([])
  })

  test('negative control: a session member that adds a hint is reported', () => {
    expect(
      signalFindings({
        [STORE]: read(STORE).replace(
          '    deleteEntry(entryId) {\n',
          "    deleteEntry(entryId) {\n      collaborationFactsChangedAfterCommit(tx, ['t'])\n",
        ),
      }),
    ).toEqual([`${STORE}: signals facts`])
  })
})
