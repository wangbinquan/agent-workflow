// RFC-683 (RFC-294 S15 batch 5a; the S17 ledger's last entry) — the clarify answer chain lives in collaboration's
// application.
//
// The seal (`infrastructure/clarify/seal.ts`: one transaction that reads, decides and writes), the automatic dispatch
// (`clarify/autoDispatch.ts`: the quick decision channel, the whole-round dispatch, the committed convergence and the
// scheduler tick's deferred dispatch; no transaction of its own) and the rerun ledger rules (`clarify/rerunLedger.ts`),
// with the answer normalization and the clarify node lookup from `clarify/service.ts`, sat in infrastructure with their
// statements woven in (RFC-294 proposal C10). RFC-683 moves the use cases to `application/clarify/` (`sealRound.ts`,
// `autoDispatch.ts`, `rerunLedger.ts`), the pure rules to `domain/clarifyDispatchMerge.ts`, and leaves
// `infrastructure/clarify/sealStore.ts` (the seal's runner and transaction-scoped session) and `autoDispatchStore.ts` (the
// dispatch's read port and the forwards to the question dispatch, the decision log, the barrier and the publication); the
// dispatch's read of its operation's committed events moved into the platform (`listCommittedEventPayloadsByOperation`).
// This guard locks:
// ① the placement: the three files are gone and nothing takes them; each moved name is declared once, in its new file;
//    nothing re-exports them; the four collaboration adapters take the use cases from application (deferred where HEAD
//    deferred) and build their dependencies with the stores' factories;
// ② the layering: the application files, the two new ports and the domain rules take no infrastructure / inbound /
//    composition (but the type-only required ports), no drizzle, no persistence surface or row type, no transaction
//    primitive or publication; the domain rules are pure;
// ③ the statements: none outside the stores; the seal session's statement members hand back the query, one statement or
//    one participant call each; the stores decide nothing (no error built or thrown);
// ④ the transaction shape: the seal's one transaction is an inline `async (session) =>` callback of the runner, which
//    forwards `databaseSessionFor(db).transaction` once, inline; the seven refusals are thrown inside it; `afterCommit`
//    is the first await after the runner returns, then the publication;
// ⑤ HEAD's order: the task lock (decision path only) before the round lock; lock A around lock B, B released before the
//    dispatch; the quick channel's publication in `finally`; the convergence's event group ordinals; the clock / id
//    draws and the error construction sites per function; the recoverable conflict sets;
// ⑥ the platform's by-operation read is HEAD's statement: four predicates in order, no `ORDER BY`, no `LIMIT` (and, on
//    both engines, the same SQL, bound values and rows as the inlined HEAD statement);
// ⑦ the table-ownership module ledger is empty and no successor is open (the S17 exit gate).
// Only production files are read for ①–⑤ (this guard never walks the test tree). Every source judgement has a negative
// control on altered text. Behaviour: `rfc683-clarify-answer-chain-goldens` replays HEAD's statement streams.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import ts from 'typescript'
import moduleDebt from './fixtures/rfc395-module-table-ownership-debt.json'
import { describeEachProvider } from './helpers/eachProvider'
import { listCommittedEventPayloadsByOperation } from '@/platform/events/committed/committedEventReads'
import {
  appendHumanGateDecisionCommittedEvent,
  appendQuestionDispatchCommittedEvent,
} from '@/modules/collaboration/infrastructure/collaborationCommittedEvents'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  boundaryDeclaredNames,
  parseBackendBoundarySource,
  readBackendBoundaryAbs,
  readBackendBoundaryText,
  walkBackendBoundaryPaths,
} from './architecture/applicationBoundaryHelpers'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const SEAL = `${CO}application/clarify/sealRound`
const AUTO = `${CO}application/clarify/autoDispatch`
const LEDGER = `${CO}application/clarify/rerunLedger`
const SEAL_PORT = `${CO}application/ports/clarifySeal`
const AUTO_PORT = `${CO}application/ports/clarifyAutoDispatch`
const MERGE = `${CO}domain/clarifyDispatchMerge`
const SEAL_STORE = `${CO}infrastructure/clarify/sealStore`
const AUTO_STORE = `${CO}infrastructure/clarify/autoDispatchStore`
const SERVICE = `${CO}infrastructure/clarify/service`
const PLATFORM = 'platform/events/committed/committedEventReads'
const OLD = [
  `${CO}infrastructure/clarify/seal`,
  `${CO}infrastructure/clarify/autoDispatch`,
  `${CO}infrastructure/clarify/rerunLedger`,
]
const ADAPTERS = {
  decision: `${CO}infrastructure/clarifyDecisionCommand`,
  convergence: `${CO}infrastructure/clarifyContinuationConvergence`,
  dag: `${CO}infrastructure/taskDagCollaborationOperations`,
  routes: `${CO}infrastructure/collaborationRouteOperations`,
} as const
/** RFC-689 (RFC-685 implementation gate N1): the one module each of two deferred adapters loads (use case + factory). */
const ENTRIES = {
  decision: `${CO}infrastructure/clarify/clarifyDecisionEntry`,
  dag: `${CO}infrastructure/clarify/deferredDispatchEntry`,
} as const
/** RFC-689: the one module the route adapter loads for the seal (use case + store factory). */
const SEAL_ENTRY = `${CO}infrastructure/clarify/clarifySealEntry`
const APPLICATION = [SEAL, AUTO, LEDGER, SEAL_PORT, AUTO_PORT]
const STORES = [SEAL_STORE, AUTO_STORE]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [SEAL]: [
    'SealRoundQuestionsArgs',
    'SealRoundQuestionsResult',
    'sealRoundQuestions',
    'sealAnswersServerSide',
  ],
  [AUTO]: [
    'DESIGNER_DEFERRABLE_CONFLICTS',
    'AutoDispatchClarifyRoundArgs',
    'AutoDispatchClarifyRoundResult',
    'AutoDispatchClarifyDecisionResult',
    'finishCommittedClarifyAutoDispatch',
    'autoDispatchClarifyRoundWithDecision',
    'autoDispatchClarifyRound',
    'autoDispatchDeferredQuestions',
  ],
  [LEDGER]: [
    'CauseClass',
    'causeClassForEntry',
    'LedgerOpenMode',
    'isDispatchedEntryConsumed',
    'hasOpenDispatchedEntryOnHome',
    'isTargetNodeConsumed',
  ],
  [MERGE]: ['mergeDurableDispatchResult', 'resolveClarifyNodeFromTaskSnapshot'],
  [SEAL_STORE]: ['createClarifySealSession', 'createClarifySealStore'],
  [AUTO_STORE]: [
    'createClarifyAutoDispatchReads',
    'createClarifyAutoDispatchDependencies',
    'createClarifyDeferredDispatchDependencies',
  ],
}
const MOVED_NAMES = Object.values(MOVED).flat()

/** The seal session's members, with how often the seal's transaction body calls each (HEAD's calls, one by one). */
const SEAL_SESSION_CALLS: Readonly<Record<string, number>> = {
  lockTask: 1,
  lockRound: 1,
  findRound: 1,
  taskStatuses: 1,
  listEntryStates: 1,
  readAnswerProjection: 1,
  writeSeal: 1,
  completeClarifyRun: 1,
  reconcileRoundEntries: 1,
  stampSealed: 1,
  stampResealed: 1,
  stampStaged: 1,
  setDirective: 1,
  appendNodeStatusEvent: 1,
  appendDecisionEvent: 1,
  acceptDecision: 1,
}
/** The session members that hand back the statement itself (`tx.select / tx.update`). */
const SEAL_SESSION_QUERIES = [
  'findRound',
  'listEntryStates',
  'stampSealed',
  'stampResealed',
  'stampStaged',
]
/** The dispatch's root-handle reads (HEAD's 21), with how often the use cases call each. */
const AUTO_READ_CALLS: Readonly<Record<string, number>> = {
  findDecisionRound: 1,
  taskLifecycleRevisions: 1,
  findDispatchRound: 1,
  taskDefinitions: 1,
  sealedQuestionIds: 1,
  askerEntries: 1,
  undispatchedDesignerQuestions: 1,
  readRunWithCheckpoints: 1,
  claimedEntries: 1,
  listTaskRuns: 1,
  runsWithOutput: 1,
  dispatchedLedgerEntries: 1,
  roundShards: 1,
  roundDesignerTargets: 1,
  undispatchedDesignerEntries: 1,
  undispatchedAskerKeys: 1,
  findOperation: 1,
  pendingSealedEntry: 1,
  roundState: 1,
  questionDispatchEventPayloads: 1,
  dispatchEntryStates: 1,
}
/** HEAD's error construction sites per function (RFC-662 counts them by code). */
const ERROR_SITES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  [SEAL]: { sealRoundQuestions: 7, sealAnswersServerSide: 2 },
  [AUTO]: {
    sealRoundAsWholeFinalize: 1,
    finishCommittedClarifyAutoDispatch: 4,
    autoDispatchClarifyRoundWithDecision: 4,
    autoDispatchClarifyRound: 5,
  },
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
const walk = (dir: string): string[] => walkBackendBoundaryPaths(dir)
const srcPath = (abs: string) => slash(relative(SRC, abs)).replace(/\.[cm]?tsx?$/, '')

/** Top-level declared names (function, class, interface, type alias, enum, const / let). */
const declaredNames = boundaryDeclaredNames
/** Names a file re-exports from another module (`export { … } from`, `export *`). */
function reExports(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements)
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
      if (statement.exportClause === undefined) names.push('*')
      else if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) names.push(element.name.text)
    }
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

/** What the application files, the two new ports and the domain rules may not take. */
function forbidden(rel: string, text: string): string[] {
  return specifiers(join(SRC, `${rel}.ts`), text)
    .filter(
      ({ target, typeOnly }) =>
        /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
        (/(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) &&
          !(typeOnly && /^modules\/[^/]+\/composition\/required-ports$/.test(target))) ||
        /^platform\/persistence\/sqlite(?:\/|$)/.test(target) ||
        /^(?:drizzle-orm|hono|bun:sqlite)(?:\/|$)/.test(target) ||
        /^(?:node:)?(?:fs|fs\/promises|child_process)$/.test(target) ||
        target === 'platform/persistence/sessionTables' ||
        target === 'platform/persistence/singleInsert' ||
        target === 'platform/persistence/persistenceDb' ||
        target === 'platform/persistence/databaseTransaction' ||
        /^platform\/persistence\/schema(?:\/|$)/.test(target) ||
        target === 'bootstrap/persistenceSchema' ||
        target === 'platform/events/committed/runtime' ||
        target === 'platform/events/committed/committedEventReads',
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Persistence row types and statement builders in a file (comments removed). */
const STATEMENT_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['PersistenceTables', /\bPersistenceTables\b/],
  ['$inferSelect', /\$infer(?:Select|Insert)\b/],
  ['tablesOf(', /\btablesOf\(/],
  ['insertOne(', /\binsertOne\(/],
  ['.select(', /\b(?:db|tx|transaction|reader)\.select(?:Distinct)?\(/],
  ['.update(', /\b(?:db|tx|transaction)\.update\(/],
  ['.insert(', /\b(?:db|tx|transaction)\.insert\(/],
  ['.delete(', /\b(?:db|tx|transaction)\.delete\(/],
  ['sql`', /\bsql`/],
  ['databaseSessionFor(', /\bdatabaseSessionFor\(/],
  ['publishCommittedEventsAfterCommit(', /\bpublishCommittedEventsAfterCommit\(/],
  ['listCommittedEventPayloadsByOperation(', /\blistCommittedEventPayloadsByOperation\(/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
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
/** IO / persistence / application imports, async code, the clock and process globals in a file meant to be pure. */
function impurities(rel: string, text: string): string[] {
  const findings: string[] = []
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /(?:^|\/)(?:infrastructure|application|composition|inbound)(?:\/|$)|^(?:node:)?(?:fs|fs\/promises|child_process|path|process)$|^(?:drizzle-orm|hono|bun:sqlite|ulid)(?:\/|$)|^@\/platform(?:\/|$)/.test(
        node.moduleSpecifier.text,
      )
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

/** A top-level function's text (`function name(` / `async function name(` / `export …`), comments removed. */
function functionBody(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  return fn === undefined ? '' : code(`${rel}#${name}`, fn.getText(sf))
}
/** `new XxxError(` sites in a function. */
const errorSites = (body: string) => body.match(/\bnew \w+Error\(/g)?.length ?? 0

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
/** The seal session: its members, one statement (or participant call) each; the queries hand back the statement. */
function sealSessionFindings(text: string): string[] {
  const members = factoryMembers(SEAL_STORE, text, 'createClarifySealSession')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(SEAL_SESSION_CALLS).sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, member] of members) {
    if (member.async) findings.push(`${name}: async`)
    if (/\bawait\b/.test(member.body)) findings.push(`${name}: awaited`)
    if (count(member.body, 'return ') !== 1) findings.push(`${name}: not one call`)
    // One statement, one helper or participant call on the transaction, or one call of the transaction's participant.
    const statements =
      (member.body.match(/\btx\.(?:select|update|insert|delete|execute)\(/g)?.length ?? 0) +
      (member.body.match(/\(tx[,)]/g)?.length ?? 0) -
      count(member.body, 'tablesOf(tx)') +
      count(member.body, 'taskHumanGate.') +
      count(member.body, 'participant?.acceptTx(')
    if (statements !== 1) findings.push(`${name}: ${statements} statements`)
    if (SEAL_SESSION_QUERIES.includes(name) && !/^tx\.(?:select|update)\(/.test(member.returns))
      findings.push(`${name}: not the query`)
    if (/\bdb\b/.test(member.body) && name !== 'writeSeal') findings.push(`${name}: root handle`)
  }
  return findings
}
/** The dispatch's reads: the members, non-async, each one statement / call on the root handle. */
function autoReadFindings(text: string): string[] {
  const members = factoryMembers(AUTO_STORE, text, 'createClarifyAutoDispatchReads')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(AUTO_READ_CALLS).sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, member] of members) {
    if (member.async) findings.push(`${name}: async`)
    if (/\bawait\b|\btx\b/.test(member.body)) findings.push(`${name}: awaited or in a transaction`)
    if (count(member.body, 'return ') !== 1) findings.push(`${name}: not one call`)
    const statements =
      (member.returns.match(/^db\.select\(/) ? 1 : 0) +
      count(member.returns, 'taskExecutionParticipants.create') +
      count(member.returns, 'loadSealedQuestionIds(db,') +
      count(member.returns, 'listCommittedEventPayloadsByOperation(db,')
    if (statements !== 1) findings.push(`${name}: ${statements} statements`)
  }
  return findings
}
/** Calls of each member across texts (`.member(`). */
const callCounts = (names: readonly string[], texts: readonly string[], receiver: string) =>
  Object.fromEntries(
    names.map((name) => [
      name,
      texts.reduce((sum, text) => sum + count(text, `${receiver}.${name}(`), 0),
    ]),
  )

/** The seal runner: one inline forward to `databaseSessionFor(db).transaction`, opening the session on its handle. */
const SEAL_RUNNER =
  'transaction: <T>(body: (session: ClarifySealSession) => Promise<T>): Promise<T> => databaseSessionFor(db).transaction(async (tx) => body(createClarifySealSession(db, tx, input.taskExecutionParticipants)))'
function sealRunnerFindings(text: string): string[] {
  const stripped = code(SEAL_STORE, text)
    .replace(/,\s*\)/g, ')')
    .replace(/\(\s+/g, '(')
  const findings: string[] = []
  if (!stripped.includes(SEAL_RUNNER)) findings.push('runner is not the inline forward')
  if (count(stripped, 'databaseSessionFor(') !== 1) findings.push('not one transaction primitive')
  for (const other of ['.snapshotRead(', '.serializable(', 'withTaskExecution', 'withSerializable'])
    if (stripped.includes(other)) findings.push(`other primitive ${other}`)
  return findings
}

/** The seal use case's shape: one inline callback, the refusals inside it, the after-commit steps after it. */
function sealShapeFindings(text: string): string[] {
  const body = functionBody(SEAL, text, 'sealRoundQuestions')
  const findings: string[] = []
  const open = 'const committed = await store.transaction(async (session) => {'
  if (count(body, open) !== 1) findings.push('not one inline transaction callback')
  if (count(body, 'store.transaction(') !== 1) findings.push('not one runner call')
  const start = body.indexOf(open)
  const close = body.indexOf('await args.afterCommit?.();', start)
  const callback = body.slice(start, close)
  if (errorSites(callback) !== 7) findings.push(`${errorSites(callback)} refusals in the callback`)
  if (errorSites(body) !== 7) findings.push(`${errorSites(body)} refusals in the use case`)
  const afterRunner = body.slice(body.lastIndexOf('});', close), close)
  if (/\bawait\b/.test(afterRunner)) findings.push('an await between the runner and afterCommit')
  const publish = body.indexOf('await store.publishAfterCommit(txResult.eventRefs);')
  if (publish < close) findings.push('publication not after afterCommit')
  if (callback.includes('publishAfterCommit')) findings.push('publication inside the callback')
  return findings
}
/** HEAD's order around the seal's callback: one clock draw first, the identity read, the runner, the after-commit steps. */
const SEAL_PRELUDE = [
  'const ts = (args.now ?? Date.now)();',
  'const [roundIdentity] = await store.findRoundIdentity(args.originNodeRunId);',
  'const committed = await store.transaction(async (session) => {',
  'await args.afterCommit?.();',
  'return committed;',
  'const txResult = await runSealTx();',
  'await store.publishAfterCommit(txResult.eventRefs);',
]
/** `afterCommit` is the statement right after the runner returns, and not inside its callback (RFC-341). */
function afterCommitFindings(text: string): string[] {
  const sf = parse(SEAL, text)
  const findings: string[] = []
  let found = false
  const visit = (node: ts.Node) => {
    if (ts.isVariableStatement(node))
      for (const declaration of node.declarationList.declarations) {
        const init = declaration.initializer
        if (
          !ts.isIdentifier(declaration.name) ||
          declaration.name.text !== 'committed' ||
          init === undefined ||
          !ts.isAwaitExpression(init) ||
          !ts.isCallExpression(init.expression) ||
          init.expression.expression.getText(sf) !== 'store.transaction'
        )
          continue
        found = true
        const callback = init.expression.arguments[0]
        if (callback === undefined || !ts.isArrowFunction(callback))
          findings.push('the runner callback is not inline')
        else if (callback.body.getText(sf).includes('afterCommit'))
          findings.push('afterCommit inside the runner callback')
        const block = node.parent
        const next = ts.isBlock(block)
          ? block.statements[block.statements.indexOf(node) + 1]
          : undefined
        if (next === undefined || flat(next.getText(sf)) !== 'await args.afterCommit?.()')
          findings.push('afterCommit is not the first statement after the runner returns')
      }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (!found) findings.push('no `const committed = await store.transaction(…)`')
  return findings
}
/** HEAD's order inside the seal's callback. */
const SEAL_ORDER = [
  'if (args.decisionParticipant && roundIdentity) await session.lockTask(roundIdentity.taskId);',
  'if (roundIdentity) await session.lockRound(roundIdentity.id);',
  'await session.findRound(args.originNodeRunId)',
  "'clarify-round-not-found'",
  "'clarify-round-terminal'",
  'await session.taskStatuses(round.taskId)',
  "'task-terminal'",
  'store.assertFollowupIdle(args.originNodeRunId)',
  'sealAnswersServerSide(questions, args.answers)',
  "'clarify-seal-empty'",
  'await session.listEntryStates(args.originNodeRunId)',
  "'clarify-question-set-changed'",
  "'clarify-confirmation-required'",
  "'clarify-question-already-sealed'",
  'await session.readAnswerProjection(round)',
  'await session.writeSeal(round.id, transition)',
  'await session.completeClarifyRun(args.originNodeRunId, ts)',
  'await session.reconcileRoundEntries({',
  'await session.stampSealed({',
  'await session.stampResealed({',
  'await session.stampStaged({',
  'await session.setDirective(',
  'ulid(ts)',
  'await session.appendNodeStatusEvent({',
  'await session.appendDecisionEvent({',
  'await session.acceptDecision(args.decisionParticipant, {',
]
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
/** Lock A around lock B: the preflight and the rollback under B, B released before the dispatch, all under A. */
const LOCK_ORDER = [
  'dispatch = await permits.getTaskWriteSem(round.taskId).run(async () => {',
  'const rolledBack = await permits.getTaskQuestionWriteSem(round.taskId).run(async () => {',
  'await dependencies.reads.claimedEntries(entryIds)',
  'await selfHomeHasOpenLedger(dependencies,',
  'await dependencies.loadWorkspaceRollback(round.taskId)',
  'await target.rollback(selfRun.rollback, log)',
  'return true; });',
  'if (!rolledBack) {',
  'return tryDispatch(); });',
]
/** The quick channel: replay first, then prepare, the barrier in the seal's after-commit seam, the publication in `finally`. */
const DECISION_ORDER = [
  'await dependencies.reads.findDecisionRound(args.originNodeRunId)',
  "'clarify-round-not-found'",
  'await dependencies.reads.taskLifecycleRevisions(round.taskId)',
  "'task-not-found'",
  // RFC-693: the replay and the preparation are application's (`./clarifyDecision.ts`), over the `decision` dependencies.
  'await replayCommittedClarifyDecision(dependencies.decision, {',
  'if (replay !== null) {',
  'await finishCommittedClarifyAutoDispatch(dependencies, {',
  'await prepareClarifyDecision(dependencies.decision, {',
  'try {',
  'result = await autoDispatchClarifyRound(dependencies, {',
  'afterSealCommit: async () => {',
  'await dependencies.waitAtHumanGateDecisionCommitBarrier({',
  '} finally {',
  'await dependencies.publishAfterCommit(prepared.capture.eventRefs);',
]

describe('RFC-683 ① the answer chain moved, nothing forwards it', () => {
  test(
    'the three files are gone; each moved name is declared once, in its new file; nothing re-exports one',
    () => {
      for (const old of OLD) expect([old, existsSync(join(SRC, `${old}.ts`))]).toEqual([old, false])
      const files = walk(SRC).map((path) => ({ path, text: readBackendBoundaryAbs(path) }))
      expect(files.length).toBeGreaterThanOrEqual(3000)
      const declaredAt: Record<string, string[]> = Object.fromEntries(
        MOVED_NAMES.map((n) => [n, []]),
      )
      const reExported: string[] = []
      const takingOld: string[] = []
      for (const file of files) {
        const rel = srcPath(file.path)
        if (MOVED_NAMES.some((name) => file.text.includes(name))) {
          for (const name of declaredNames(file.path, file.text))
            if (name in declaredAt) declaredAt[name]!.push(rel)
          // `export *` barrels are refused repository-wide by the architecture report's `export-star-barrels` gate.
          for (const name of reExports(file.path, file.text))
            if (MOVED_NAMES.includes(name)) reExported.push(`${rel}: ${name}`)
        }
        for (const { target } of specifiers(file.path, file.text))
          if (OLD.includes(target.replace(/\.ts$/, ''))) takingOld.push(`${rel} -> ${target}`)
      }
      const expected = Object.fromEntries(
        Object.entries(MOVED).flatMap(([file, names]) => names.map((name) => [name, [file]])),
      )
      expect(declaredAt).toEqual(expected)
      expect(reExported).toEqual([])
      expect(takingOld).toEqual([])
      // RFC-684 moved the rest of the clarify service to application and deleted `service.ts` (its own guard,
      // `rfc684-clarify-round-open-application-boundary`, locks where the rest went).
      expect(existsSync(join(SRC, `${SERVICE}.ts`))).toBe(false)
    },
    CORPUS_TIMEOUT,
  )

  test('the four adapters take the use cases from application and their dependencies from the stores', () => {
    const decision = specifiers(join(SRC, `${ADAPTERS.decision}.ts`), read(ADAPTERS.decision))
    const dag = specifiers(join(SRC, `${ADAPTERS.dag}.ts`), read(ADAPTERS.dag))
    const routes = specifiers(join(SRC, `${ADAPTERS.routes}.ts`), read(ADAPTERS.routes))
    const convergence = specifiers(
      join(SRC, `${ADAPTERS.convergence}.ts`),
      read(ADAPTERS.convergence),
    )
    const of = (list: typeof decision, target: string) =>
      list
        .filter((item) => item.target === target)
        .map((item) => (item.dynamic ? 'dynamic' : 'static'))
    // HEAD took these three dynamically (`rfc349-collaboration-route-operations` also pins the routes'); the S15 batches
    // keep each site's import mode. RFC-684 erratum: this never delayed loading — the modules sit in the boot's static
    // closure through `clarifyContinuationConvergence.ts` (its comments at HEAD said otherwise). RFC-689 (RFC-685
    // implementation gate N1): the decision command and the task DAG tick defer ONE import each — an entry that binds the
    // use case and the dependency factory statically (two sequential deferred imports started the use case a few
    // microtask turns later). The route seal likewise defers one import, of an entry binding the seal use case to its store
    // factory (RFC-689 design gate N3: RFC-683's third two-import site).
    expect(of(decision, AUTO)).toEqual([])
    expect(of(decision, AUTO_STORE)).toEqual([])
    expect(of(decision, ENTRIES.decision)).toEqual(['dynamic'])
    expect(of(dag, AUTO)).toEqual([])
    expect(of(dag, AUTO_STORE)).toEqual([])
    // Three calls: what was held back is sent, or is left to a person, and who was left behind gets a run.
    expect(of(dag, ENTRIES.dag)).toEqual(['dynamic', 'dynamic', 'dynamic'])
    for (const entry of Object.values(ENTRIES)) {
      const taken = specifiers(join(SRC, `${entry}.ts`), read(entry))
      expect([entry, of(taken, AUTO), of(taken, AUTO_STORE)]).toEqual([
        entry,
        ['static'],
        ['static'],
      ])
    }
    expect(of(routes, SEAL)).toEqual([])
    expect(of(routes, SEAL_STORE)).toEqual([])
    expect(of(routes, SEAL_ENTRY)).toEqual(['dynamic'])
    const sealTaken = specifiers(join(SRC, `${SEAL_ENTRY}.ts`), read(SEAL_ENTRY))
    expect([of(sealTaken, SEAL), of(sealTaken, SEAL_STORE)]).toEqual([['static'], ['static']])
    // HEAD imported the convergence statically.
    expect(of(convergence, AUTO)).toEqual(['static'])
    expect(of(convergence, AUTO_STORE)).toEqual(['static'])
    const decisionCode = code(ADAPTERS.decision, read(ADAPTERS.decision))
    expect(decisionCode).toContain(
      // RFC-697: the dependencies carry the application's follow-up registry the command was given.
      "const { submitClarifyDecisionCommand } = await import('./clarify/clarifyDecisionEntry'); const decided = await submitClarifyDecisionCommand({ db, taskExecutionParticipants: options.taskExecutionParticipants, memoryDistillEnqueuer, clarifyFollowups: options.clarifyFollowups, }, { taskLock,",
    )
    expect(code(ENTRIES.decision, read(ENTRIES.decision))).toContain(
      'return autoDispatchClarifyRoundWithDecision(createClarifyAutoDispatchDependencies(input), args)',
    )
    expect(code(ADAPTERS.dag, read(ADAPTERS.dag))).toContain(
      "const { dispatchDeferredQuestions } = await import('./clarify/deferredDispatchEntry'); await dispatchDeferredQuestions({ db, taskExecutionParticipants }, taskId, atWork)",
    )
    expect(code(ENTRIES.dag, read(ENTRIES.dag))).toContain(
      'return autoDispatchDeferredQuestions(createClarifyDeferredDispatchDependencies(input), taskId, atWork)',
    )
    expect(code(ADAPTERS.dag, read(ADAPTERS.dag))).toContain(
      "const { leaveDeferredQuestionsToAPerson } = await import('./clarify/deferredDispatchEntry'); await leaveDeferredQuestionsToAPerson({ db, taskExecutionParticipants }, taskId)",
    )
    expect(code(ENTRIES.dag, read(ENTRIES.dag))).toContain(
      'return handBackDeferredQuestions(createClarifyDeferredDispatchDependencies(input), taskId)',
    )
    expect(code(ADAPTERS.dag, read(ADAPTERS.dag))).toContain(
      "const { dispatchLeftBehindQuestions } = await import('./clarify/deferredDispatchEntry'); return await dispatchLeftBehindQuestions({ db, taskExecutionParticipants }, taskId, nodeIds)",
    )
    expect(code(ENTRIES.dag, read(ENTRIES.dag))).toContain(
      'return dispatchQuestionsLeftBehind(createClarifyDeferredDispatchDependencies(input), taskId, nodeIds)',
    )
    expect(code(ADAPTERS.routes, read(ADAPTERS.routes))).toContain(
      "const loadClarifySeal = () => import('./clarify/clarifySealEntry')",
    )
    expect(code(ADAPTERS.routes, read(ADAPTERS.routes))).toContain(
      // RFC-697: the seal's store reads the application's follow-up registry the route operations were given.
      'await (await loadClarifySeal()).sealClarifyRoundQuestions({ db, taskExecutionParticipants: input.taskExecutionParticipants, clarifyFollowups: input.clarifyFollowups, }, {',
    )
    expect(code(SEAL_ENTRY, read(SEAL_ENTRY))).toContain(
      'return sealRoundQuestions(createClarifySealStore(input), args)',
    )
    // Negative control: a static import where HEAD deferred is reported.
    expect(
      of(
        specifiers(
          join(SRC, `${ADAPTERS.decision}.ts`),
          "import { autoDispatchClarifyRoundWithDecision } from '../application/clarify/autoDispatch'",
        ),
        AUTO,
      ),
    ).toEqual(['static'])
  })
})

describe('RFC-683 ② the layering', () => {
  test('application, the two new ports and the domain rules take no infrastructure, persistence or publication', () => {
    for (const rel of [...APPLICATION, MERGE])
      expect([rel, forbidden(rel, read(rel))]).toEqual([rel, []])
    expect([MERGE, impurities(MERGE, read(MERGE))]).toEqual([MERGE, []])
    // Positive control: the dispatch takes its ports, the seal use case and the ledger rules, the type-only required ports.
    const auto = specifiers(join(SRC, `${AUTO}.ts`), read(AUTO)).map((item) => item.target)
    expect(auto).toEqual(
      expect.arrayContaining([
        `${CO}application/ports/clarifyAutoDispatch`,
        `${CO}application/clarify/sealRound`,
        `${CO}application/clarify/rerunLedger`,
        `${CO}domain/clarifyDispatchMerge`,
        `${CO}composition/required-ports`,
      ]),
    )
    // Negative controls.
    expect(
      forbidden(SEAL, "import { tablesOf } from '@/platform/persistence/sessionTables'"),
    ).toEqual([`${SEAL} -> platform/persistence/sessionTables`])
    expect(
      forbidden(
        AUTO,
        "import { sealRoundQuestions } from '../../infrastructure/clarify/sealStore'",
      ),
    ).toEqual([`${AUTO} -> ${CO}infrastructure/clarify/sealStore`])
    expect(forbidden(AUTO, "import { x } from '../../composition/required-ports'")).toEqual([
      `${AUTO} -> ${CO}composition/required-ports`,
    ])
    expect(forbidden(LEDGER, "import { eq } from 'drizzle-orm'")).toEqual([
      `${LEDGER} -> drizzle-orm`,
    ])
    expect(impurities(MERGE, 'export const now = () => Date.now()')).toEqual(['Date.now'])
  })
})

describe('RFC-683 ③ the statements are in the stores, which decide nothing', () => {
  test('no statement builder or row type outside the stores; the stores build and throw no error', () => {
    for (const rel of [...APPLICATION, MERGE])
      expect([rel, statementMarkers(rel, read(rel))]).toEqual([rel, []])
    for (const rel of STORES) expect([rel, decisions(rel, read(rel))]).toEqual([rel, []])
    // Negative controls.
    expect(statementMarkers(AUTO, 'const rows = await db.select().from(t)')).toEqual([
      `${AUTO}: .select(`,
    ])
    expect(statementMarkers(LEDGER, 'type Row = PersistenceTables["taskQuestions"]')).toEqual([
      `${LEDGER}: PersistenceTables`,
    ])
    expect(decisions(SEAL_STORE, "throw new ConflictError('x', 'y')")).toEqual([
      'throw',
      'new ConflictError',
    ])
  })

  test('the seal session: its members, one call each, the queries handed back; each called once', () => {
    const store = read(SEAL_STORE)
    expect(sealSessionFindings(store)).toEqual([])
    expect(
      callCounts(Object.keys(SEAL_SESSION_CALLS), [code(SEAL, read(SEAL))], 'session'),
    ).toEqual(SEAL_SESSION_CALLS)
    // Negative controls: an async member, a second statement, a member that awaits.
    expect(
      sealSessionFindings(
        store.replace('    findRound(originNodeRunId) {', '    async findRound(originNodeRunId) {'),
      ),
    ).toEqual(['findRound: async'])
    expect(
      sealSessionFindings(
        store.replace(
          '    lockRound(roundId) {\n',
          '    lockRound(roundId) {\n      void tx.select()\n',
        ),
      ).length,
    ).toBeGreaterThan(0)
  })

  test('the dispatch reads: HEAD’s 21, one statement or call each on the root handle, each called once', () => {
    const store = read(AUTO_STORE)
    expect(autoReadFindings(store)).toEqual([])
    expect(callCounts(Object.keys(AUTO_READ_CALLS), [code(AUTO, read(AUTO))], 'reads')).toEqual(
      AUTO_READ_CALLS,
    )
    // The operation's events: the platform read with HEAD's literals, nothing on `committedEvents` here.
    expect(code(AUTO_STORE, store)).toContain(
      "return listCommittedEventPayloadsByOperation(db, { producer: 'collaboration', family: 'questions', operationRef: operationId, eventType: 'collaboration.question-dispatch-committed.v1', });",
    )
    expect(code(AUTO_STORE, store)).not.toContain('committedEvents')
    // Negative control: an async read.
    expect(
      autoReadFindings(
        store.replace('    roundState(roundId) {', '    async roundState(roundId) {'),
      ),
    ).toEqual(['roundState: async'])
  })
})

describe('RFC-683 ④ the seal’s one transaction', () => {
  test('one inline callback, the seven refusals in it, afterCommit first after it and the publication last', () => {
    expect(sealShapeFindings(read(SEAL))).toEqual([])
    expect(afterCommitFindings(read(SEAL))).toEqual([])
    expect(
      orderFindings(functionBody(SEAL, read(SEAL), 'sealRoundQuestions'), SEAL_PRELUDE),
    ).toEqual([])
    expect(sealRunnerFindings(read(SEAL_STORE))).toEqual([])
    // The automatic dispatch and the dispatch store open no transaction.
    for (const rel of [AUTO, AUTO_STORE])
      expect([
        rel,
        /databaseSessionFor\(|\.transaction\(|withTaskExecution/.test(code(rel, read(rel))),
      ]).toEqual([rel, false])
    // Negative controls: an error thrown after the runner; a named callback; an await before afterCommit.
    const seal = read(SEAL)
    expect(
      sealShapeFindings(
        seal.replace(
          '    await args.afterCommit?.()',
          "    if (committed.eventRefs.length > 9) throw new ConflictError('x', 'y')\n    await args.afterCommit?.()",
        ),
      ),
    ).toContain('8 refusals in the use case')
    expect(
      sealShapeFindings(
        seal.replace(
          '    await args.afterCommit?.()',
          '    await Promise.resolve()\n    await args.afterCommit?.()',
        ),
      ),
    ).toContain('an await between the runner and afterCommit')
    // afterCommit moved into the callback (it would run before the commit); a statement put before it.
    const inside = seal
      .replace('    await args.afterCommit?.()\n    return committed', '    return committed')
      .replace(
        '      return {\n        // RFC-136: fresh-only',
        '      await args.afterCommit?.()\n      return {\n        // RFC-136: fresh-only',
      )
    expect(inside).not.toBe(seal)
    expect(afterCommitFindings(inside)).toEqual([
      'afterCommit inside the runner callback',
      'afterCommit is not the first statement after the runner returns',
    ])
    expect(
      afterCommitFindings(
        seal.replace(
          '    await args.afterCommit?.()',
          '    void committed.eventRefs\n    await args.afterCommit?.()',
        ),
      ),
    ).toEqual(['afterCommit is not the first statement after the runner returns'])
    // The clock drawn after the identity read; the publication before afterCommit.
    const prelude = functionBody(SEAL, seal, 'sealRoundQuestions')
    expect(
      orderFindings(
        prelude
          .replace('const ts = (args.now ?? Date.now)();', '')
          .replace(
            'const committed = await store.transaction(',
            'const ts = (args.now ?? Date.now)(); const committed = await store.transaction(',
          ),
        SEAL_PRELUDE,
      ).length,
    ).toBeGreaterThan(0)
    expect(
      sealRunnerFindings(
        read(SEAL_STORE).replace(
          'databaseSessionFor(db).transaction(async (tx) =>',
          'databaseSessionFor(db).serializable(async (tx) =>',
        ),
      ).length,
    ).toBeGreaterThan(0)
  })
})

describe('RFC-683 ⑤ HEAD’s order, draws and refusals', () => {
  test('the seal: the task lock (decision path) before the round lock, then HEAD’s reads, refusals and writes', () => {
    const body = functionBody(SEAL, read(SEAL), 'sealRoundQuestions')
    expect(orderFindings(body, SEAL_ORDER)).toEqual([])
    // Negative control: the two locks swapped.
    const swapped = body
      .replace('await session.lockTask(roundIdentity.taskId);', '@@TASK@@')
      .replace(
        'await session.lockRound(roundIdentity.id);',
        'await session.lockTask(roundIdentity.taskId);',
      )
      .replace('@@TASK@@', 'await session.lockRound(roundIdentity.id);')
    expect(orderFindings(swapped, SEAL_ORDER).length).toBeGreaterThan(0)
  })

  test('the dispatch: lock A around lock B, B released before the dispatch; the quick channel publishes in finally', () => {
    const text = read(AUTO)
    const round = functionBody(AUTO, text, 'autoDispatchClarifyRound')
    expect(orderFindings(round, LOCK_ORDER)).toEqual([])
    expect(count(round, 'getTaskWriteSem(')).toBe(1)
    expect(count(round, 'getTaskQuestionWriteSem(')).toBe(1)
    const decision = functionBody(AUTO, text, 'autoDispatchClarifyRoundWithDecision')
    expect(orderFindings(decision, DECISION_ORDER)).toEqual([])
    // The convergence's event group ordinals: the asker dispatch 2, the designer dispatch 4.
    expect(round).toContain(
      'operationRef: args.committedConvergence.operationId, eventGroupOrdinal: 2,',
    )
    expect(code(AUTO, text)).toContain(
      'operationRef: args.committedConvergence.operationId, eventGroupOrdinal: 4,',
    )
    // Negative controls: B around A; the publication after the finally block.
    const inverted = round
      .replace('permits.getTaskWriteSem(round.taskId)', '@@A@@')
      .replace(
        'permits.getTaskQuestionWriteSem(round.taskId)',
        'permits.getTaskWriteSem(round.taskId)',
      )
      .replace('@@A@@', 'permits.getTaskQuestionWriteSem(round.taskId)')
    expect(orderFindings(inverted, LOCK_ORDER).length).toBeGreaterThan(0)
    const moved = decision.replace(
      '} finally { if (prepared.capture.eventRefs !== undefined) { await dependencies.publishAfterCommit(prepared.capture.eventRefs); } }',
      '} finally { }',
    )
    expect(orderFindings(moved, DECISION_ORDER).length).toBeGreaterThan(0)
  })

  test('clock and id draws: the seal one each, nothing else in the chain; the error sites per function', () => {
    const seal = code(SEAL, read(SEAL))
    expect(count(seal, 'Date.now')).toBe(1)
    expect(count(seal, '(args.now ?? Date.now)()')).toBe(1)
    expect(count(seal, 'ulid(')).toBe(1)
    expect(count(seal, 'ulid(ts)')).toBe(1)
    for (const rel of [AUTO, LEDGER, MERGE, ...STORES]) {
      const text = code(rel, read(rel))
      expect([rel, count(text, 'Date.now'), count(text, 'ulid(')]).toEqual([rel, 0, 0])
    }
    for (const [rel, sites] of Object.entries(ERROR_SITES)) {
      const text = read(rel)
      const found = Object.fromEntries(
        Object.keys(sites).map((name) => [name, errorSites(functionBody(rel, text, name))]),
      )
      expect([rel, found]).toEqual([rel, sites])
      expect([rel, errorSites(code(rel, text))]).toEqual([
        rel,
        Object.values(sites).reduce((a, b) => a + b, 0),
      ])
    }
    for (const rel of [LEDGER, MERGE])
      expect([rel, errorSites(code(rel, read(rel)))]).toEqual([rel, 0])
  })

  test('the recoverable conflict sets, the re-plan bound and the durable merge order are HEAD’s', () => {
    const auto = code(AUTO, read(AUTO))
    expect(auto).toContain(
      'const RECOVERABLE_DISPATCH_CONFLICTS: ReadonlySet<string> = new Set([ TASK_QUESTION_CONFLICT.nodeDispatchInFlight, TASK_QUESTION_CONFLICT.targetChanged, ]);',
    )
    expect(auto).toContain(
      'export const DESIGNER_DEFERRABLE_CONFLICTS: ReadonlySet<string> = new Set([...RECOVERABLE_DISPATCH_CONFLICTS, TASK_QUESTION_CONFLICT.designerNotReady, ]);',
    )
    // The deferred dispatch re-plans a target change at once, three attempts in all (HEAD `autoDispatch.ts:1286ff`); no
    // test drives two concurrent reassigns in a row, so the bound is pinned here.
    expect(count(auto, 'if (attempt < 2) continue')).toBe(1)
    const merge = code(MERGE, read(MERGE))
    expect(count(merge, '.localeCompare(')).toBe(2)
    expect(merge).toContain('.sort((left, right) => left.nodeRunId.localeCompare(right.nodeRunId))')
  })
})

describe('RFC-683 ⑥ the platform read of one operation’s committed events', () => {
  test('HEAD’s statement: four predicates in order, no ORDER BY, no LIMIT', () => {
    const body = functionBody(PLATFORM, read(PLATFORM), 'listCommittedEventPayloadsByOperation')
    expect(body).toContain(
      'return db.select({ payloadJson: committedEvents.payloadJson }).from(committedEvents).where(and(eq(committedEvents.producer, input.producer), eq(committedEvents.family, input.family), eq(committedEvents.operationRef, input.operationRef), eq(committedEvents.eventType, input.eventType)));',
    )
    expect(body).not.toMatch(/orderBy|\.limit\(|async /)
  })
})

/** HEAD da32c89e7's statement (`clarify/autoDispatch.ts:627-638`), inlined. */
function headStatement(db: PersistenceDb, operationId: string) {
  const { committedEvents } = tablesOf(db)
  return db
    .select({ payloadJson: committedEvents.payloadJson })
    .from(committedEvents)
    .where(
      and(
        eq(committedEvents.producer, 'collaboration'),
        eq(committedEvents.family, 'questions'),
        eq(committedEvents.operationRef, operationId),
        eq(committedEvents.eventType, 'collaboration.question-dispatch-committed.v1'),
      ),
    )
}
describeEachProvider(
  'RFC-683 ⑥ the platform read is HEAD’s statement on both engines',
  (harness) => {
    test('same SQL, bound values and rows as the inlined HEAD statement', async () => {
      const db = harness.db
      // Two dispatch events of op-1 (ordinals 2 and 4, as a convergence writes them), a decision event of op-1 (another
      // family and type), and a dispatch event of op-2.
      await databaseSessionFor(db).transaction(async (tx) => {
        const gate = (gateKind: 'clarify' | 'questions') => ({
          taskId: 't-683',
          nodeRunId: 'nr-683',
          gateKind,
          gateId: `${gateKind}:nr-683`,
          roundId: null,
        })
        for (const [operationRef, ordinal, questionIds] of [
          ['op-1', 2, ['q1']],
          ['op-1', 4, ['q2', 'q3']],
          ['op-2', 2, ['q4']],
        ] as const)
          await appendQuestionDispatchCommittedEvent(tx, {
            gate: gate('questions'),
            questionIds,
            dispatchMode: 'deferred',
            occurredAt: 1_000 + ordinal,
            identity: { operationRef, eventGroupOrdinal: ordinal },
          })
        await appendHumanGateDecisionCommittedEvent(tx, {
          family: 'clarify',
          gate: gate('clarify'),
          decision: { gateKind: 'clarify', kind: 'continue' },
          gateStatus: 'committed',
          continuationRef: null,
          occurredAt: 1_001,
          identity: { operationRef: 'op-1', eventGroupOrdinal: 1 },
        })
      })
      const recorded = async (run: () => PromiseLike<unknown>) => {
        const recording = harness.recordStatements()
        try {
          const rows = await run()
          return { statements: recording.dispatched.map((s) => [s.sql, s.values]), rows }
        } finally {
          recording.stop()
        }
      }
      for (const operationId of ['op-1', 'op-2', 'op-none']) {
        const platform = await recorded(() =>
          listCommittedEventPayloadsByOperation(db, {
            producer: 'collaboration',
            family: 'questions',
            operationRef: operationId,
            eventType: 'collaboration.question-dispatch-committed.v1',
          }),
        )
        const head = await recorded(() => headStatement(db, operationId))
        expect(platform.statements).toEqual(head.statements)
        // No `ORDER BY` in HEAD's statement either: the rows compare as a multiset.
        const rows = (value: unknown) =>
          (value as { payloadJson: string }[]).map((row) => row.payloadJson).sort()
        expect(rows(platform.rows)).toEqual(rows(head.rows))
        expect(platform.statements).toHaveLength(1)
        expect(rows(platform.rows)).toHaveLength(
          operationId === 'op-1' ? 2 : operationId === 'op-2' ? 1 : 0,
        )
      }
    })
  },
)

describe('RFC-683 ⑦ the S17 exit gate: the module ledger is empty, no successor is open', () => {
  test('the ledger, the snapshot and the open successors of the table-ownership gate are empty', () => {
    expect(moduleDebt.entries).toEqual([])
    const gate = readFileSync(
      resolve(BACKEND, 'tests/architecture/rfc317-table-ownership.test.ts'),
      'utf8',
    )
    const declared = (name: string, text = gate) => {
      const source = parse('gate.ts', text)
      for (const statement of source.statements)
        if (ts.isVariableStatement(statement))
          for (const declaration of statement.declarationList.declarations)
            if (ts.isIdentifier(declaration.name) && declaration.name.text === name)
              return flat(declaration.initializer?.getText(source) ?? '')
      return null
    }
    expect(declared('OPEN_SUCCESSORS')).toBe('[]')
    expect(declared('INITIAL_DEBT')).toBe('new Set<string>([])')
    // Negative control: the extractor reads a non-empty declaration as such.
    expect(declared('OPEN_SUCCESSORS', "const OPEN_SUCCESSORS = ['RFC-294 S15'] as const")).toBe(
      "['RFC-294 S15'] as const",
    )
  })
})
