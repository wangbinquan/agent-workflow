// RFC-685 (RFC-294 S15 batch 6a) — the review decision lives in collaboration's application.
//
// HEAD 84fe72f50's `infrastructure/review.ts` held the review decision (`submitReviewDecision` and everything only it
// reached: the preparation, the admission, the compatibility replay, the approve and rerun plans, the legacy gate
// revision backfill, the one decision transaction and the after-commit barrier and publication) with its statements woven
// in (RFC-294 proposal C10). RFC-685 moves the use case to `application/review/reviewDecision.ts`, the pure rules and the
// structural rows with their mappers to `domain/reviewDecisionRules.ts` and `domain/reviewDocumentRows.ts`, the ports to
// `application/ports/reviewDecision.ts` (with the node lock and the body read in their own port files), and leaves the
// statements in `infrastructure/review/reviewDecisionSession.ts` (reads, runner, sessions, dependencies), the comment
// statements shared with the route operations in `infrastructure/review/reviewComments.ts` and the body read in
// `infrastructure/review/reviewDocumentBodies.ts`. This guard locks:
// ① the placement: each moved or new name is declared once, in its file (`commandEntries.ts`'s command entry of the same
//    name is unrelated and pinned); `review.ts` declares and re-exports none of them, nothing takes them from it; the
//    decision command adapter keeps HEAD's deferred loading with one deferred import, of the entry
//    (`infrastructure/review/reviewDecisionEntry.ts`) that binds the use case to the session factory statically — HEAD
//    awaited one import before the decision asked for the node lock, two sequential deferred imports asked for it nine
//    microtask turns later (implementation gate N1);
// ② the layering: the application files take no infrastructure / inbound / composition (beyond `required-ports` types),
//    no drizzle, no persistence surface or row type, no transaction primitive and no realtime type; the domain files are
//    pure (no IO, no clock, no async);
// ③ the statements: none outside the three infrastructure files; the read members hand back the query on the root handle
//    (non-async), the session members are one HEAD call each on the transaction; the runner's two members forward inline
//    once each; the infrastructure decides nothing;
// ④ the transaction shape: one inline `async (session) =>` callback per runner member; every in-transaction refusal is
//    thrown inside the callback; the barrier then the publication after the runner returns;
// ⑤ HEAD's order: the node lock before the use case's first await; the task lock first in the callback; the clock and id
//    draws (count and place); the body prefetch is one `Promise.all` over the effective documents; the unordered reads keep
//    no `ORDER BY`; the error construction sites per function;
// ⑥ RFC-633: the session's gate-round writers sit in the file that appends the decision's committed event, and none of
//    them adds a facts-changed hint.
// Only production files are read (this guard never walks the test tree). Every source judgement has a negative control on
// altered text. Behaviour: `rfc685-review-decision-goldens` replays HEAD's statement streams.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const USE_CASE = `${CO}application/review/reviewDecision`
const PORT = `${CO}application/ports/reviewDecision`
const LOCK_PORT = `${CO}application/ports/reviewNodeMutationLock`
const BODIES_PORT = `${CO}application/ports/reviewDocumentBodies`
const RULES = `${CO}domain/reviewDecisionRules`
const ROWS = `${CO}domain/reviewDocumentRows`
const SESSION = `${CO}infrastructure/review/reviewDecisionSession`
const ENTRY = `${CO}infrastructure/review/reviewDecisionEntry`
const COMMENTS = `${CO}infrastructure/review/reviewComments`
const BODIES = `${CO}infrastructure/review/reviewDocumentBodies`
const REVIEW = `${CO}infrastructure/review`
const ADAPTER = `${CO}infrastructure/reviewDecisionCommand`
const LOCK = `${CO}infrastructure/reviewMutationLock`
const APPLICATION = [USE_CASE, PORT, LOCK_PORT, BODIES_PORT]
const DOMAIN = [RULES, ROWS]
const INFRASTRUCTURE = [SESSION, COMMENTS, BODIES]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [USE_CASE]: [
    'SubmitReviewDecisionArgs',
    'ReviewBatchComment',
    'SubmitReviewDecisionResult',
    'submitReviewDecision',
    'PreparedSelection',
    'PreparedComment',
    'PreparedOutput',
    'PreparedRerunUpstream',
    'PreparedSibling',
    'PreparedRerun',
    'assertActingMember',
    'assertReviewTaskOpen',
    'assertDecisionAdmissible',
    'resultFromReviewDecisionReceipt',
    'replayCommittedReviewDecision',
    'ensureLegacyReviewGateRevisionTx',
    'submitReviewDecisionUnlocked',
    'upstreamPortArchiveJson',
    'planSingleDocApprove',
    'planMultiDocApprove',
    'readReviewWorkflowSnapshot',
    'planRerun',
    'iterateSiblingCascadeApplies',
  ],
  [RULES]: [
    'REVIEW_SUPERSEDE_MARKER_PREFIX',
    'RenderCommentsForPromptOptions',
    'renderCommentsForPrompt',
    'ReviewDecisionPayloadInput',
    'canonicalReviewDecisionPayload',
    'readBool',
  ],
  [ROWS]: [
    'ReviewDocumentRow',
    'ReviewCommentRow',
    'rowToDocVersion',
    'reviewCommentFromRow',
    'reviewBodyKey',
  ],
  [PORT]: [
    'ReviewGateOperationRow',
    'ReviewDecisionReads',
    'ReviewRerunSnapshotSession',
    'ReviewBatchCommentInsert',
    'ReviewDocumentArchive',
    'ReviewDecisionEvent',
    'ReviewDecisionSession',
    'ReviewDecisionTransactions',
    'ReviewDecisionDependencies',
  ],
  [LOCK_PORT]: ['ReviewNodeMutationLock'],
  [BODIES_PORT]: ['ReviewDocumentBodies'],
  [SESSION]: [
    'createReviewDecisionReads',
    'createReviewRerunSnapshotSession',
    'createReviewDecisionSession',
    'createReviewDecisionTransactions',
    'createReviewDecisionDependencies',
    'ReviewDecisionDependencyInput',
  ],
  [ENTRY]: ['submitReviewDecisionCommand'],
  [COMMENTS]: ['documentCommentRows', 'rowToReviewComment'],
  [BODIES]: ['readDocVersionBody', 'createReviewDocumentBodies'],
}
/** Unrelated declarations of a moved name, pinned (the application's command entry the routes and tools call). */
const UNRELATED: Readonly<Record<string, readonly string[]>> = {
  submitReviewDecision: [`${CO}application/commandEntries`],
}
const MOVED_NAMES = Object.values(MOVED).flat()

/** The read port's members (each one HEAD statement or participant call on the root handle). */
const READ_MEMBERS = [
  'reviewRuns',
  'taskDefinitionContexts',
  'decisionOperations',
  'isActingMember',
  'pendingDocuments',
  'upstreamPort',
  'workspaceRollback',
  'siblingRuns',
  'pendingDocumentIds',
  'latestGateRevisions',
]
/** The decision session's members (each one HEAD call on the transaction). */
const SESSION_MEMBERS = [
  'lockTask',
  'liveRuns',
  'liveTasks',
  'isActingMember',
  'latestGateRevision',
  'beginOperation',
  'markOperationPrepared',
  'commitOperation',
  'completeOperation',
  'applySelection',
  'commentCandidates',
  'commentText',
  'insertComment',
  'documentComments',
  'reviewComment',
  'archiveDocument',
  'releaseComments',
  'deleteDocumentComments',
  'decidedDocuments',
  'writeReviewOutput',
  'transitionNodeRunStatus',
  'setNodeRunStatus',
  'mintNodeRun',
  'rejectSiblingDocument',
  'humanGateProjection',
  'acceptGateDecision',
  'appendDecisionEvent',
]
/** The gate-round writers among them (RFC-633): signalled by the decision's committed event in the same file. */
const GATE_ROUND_WRITERS = [
  'applySelection',
  'insertComment',
  'archiveDocument',
  'deleteDocumentComments',
  'rejectSiblingDocument',
]
/** The reads HEAD issued without `ORDER BY` (their row order is the engine's; none may gain one). */
const UNORDERED = [
  ['read', 'pendingDocumentIds'],
  ['session', 'commentCandidates'],
  ['session', 'decidedDocuments'],
] as const

/** HEAD's error construction sites per function (RFC-662 counts them by code; 23 domain errors, 2 bare). */
const ERROR_SITES: Readonly<Record<string, readonly string[]>> = {
  assertActingMember: ["new ForbiddenError('not-task-member',"],
  assertReviewTaskOpen: ["new ConflictError('task-terminal',"],
  assertDecisionAdmissible: [
    "new ConflictError('review-not-awaiting',",
    "new ConflictError('review-iteration-mismatch',",
  ],
  replayCommittedReviewDecision: ["new ConflictError('human-gate-idempotency-conflict',"],
  submitReviewDecisionUnlocked: [
    "new NotFoundError('review-not-found',",
    "new NotFoundError('task-not-found',",
    "new ValidationError('review-decision-invalid',",
    "new ConflictError('review-doc-version-missing',",
    "new NotFoundError('doc-version-not-found',",
    "new ConflictError('review-not-multi-doc',",
    'new Error(`review body was not prefetched: ${d.id}`)',
    "new NotFoundError('doc-version-not-found',",
    "new ValidationError('review-doc-version-required',",
    "new ValidationError('review-comment-invalid',",
    'new ValidationError(err.code,',
    "new ConflictError('review-selection-incomplete',",
    "new NotFoundError('review-not-found',",
    "new ConflictError('human-gate-operation-stale',",
    "new ConflictError('human-gate-operation-conflict',",
    "new ConflictError('review-doc-decided',",
    "new ConflictError('review-decision-conflict',",
  ],
  readReviewWorkflowSnapshot: ["new ValidationError('workflow-snapshot-corrupt',"],
  planRerun: ["new ValidationError('review-node-missing-from-snapshot',", 'new Error('],
  ensureLegacyReviewGateRevisionTx: [],
  planSingleDocApprove: [],
  planMultiDocApprove: [],
  upstreamPortArchiveJson: [],
  iterateSiblingCascadeApplies: [],
}
/** The refusals thrown inside the transaction callback (after `transaction(async (session) =>`). */
const IN_TRANSACTION = [
  "new NotFoundError('review-not-found',",
  "new ConflictError('human-gate-operation-stale',",
  "new ConflictError('human-gate-operation-conflict',",
  "new ConflictError('review-doc-decided',",
  "new ConflictError('review-decision-conflict',",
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
/** Module specifiers (static, type-only, export-from, dynamic `import()` with its destructured names), as src paths. */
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
    ) {
      let parent: ts.Node = node.parent
      while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent))
        parent = parent.parent
      const names =
        ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)
          ? parent.name.elements.map(
              (element) => ((element.propertyName ?? element.name) as ts.Identifier).text,
            )
          : ['*']
      out.push({
        target: resolveSpecifier(node.arguments[0].text),
        dynamic: true,
        typeOnly: false,
        names,
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(parse(abs, text))
  return out
}

/** What an application file may not take. */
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
        (/^platform\/persistence(?:\/|$)/.test(target) &&
          target !== 'platform/persistence/nodeRunLifecycleCore') ||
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
  ['engineOf(', /\bengineOf\(/],
  ['withTaskExecutionWrite(', /\bwithTaskExecutionWrite\(/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
  ['taskExecutionParticipants', /\btaskExecutionParticipants\b/],
  ['databaseContent', /\bdatabaseContent(?:Text|ColumnsInTx)\(/],
  ['releaseContentRowsInTx(', /\breleaseContentRowsInTx\(/],
  ['DatabaseHumanGateOperationJournal', /\bDatabaseHumanGateOperationJournal\b/],
  ['hasActingMembership(', /\bhasActingMembership\(/],
  ['publishCommittedEventsAfterCommit(', /\bpublishCommittedEventsAfterCommit\(/],
  ['collaborationFactsChangedAfterCommit(', /\bcollaborationFactsChangedAfterCommit\(/],
  ['RealtimeTopicFamily', /\bRealtimeTopicFamily\b/],
]
function statementMarkers(rel: string, text: string): string[] {
  const stripped = code(rel, text)
  return STATEMENT_MARKERS.flatMap(([marker, pattern]) =>
    pattern.test(stripped) ? [`${rel}: ${marker}`] : [],
  )
}
/** What decides in an infrastructure file: an error import or construction, a `throw`. */
function decisions(rel: string, text: string, allowed: readonly string[] = []): string[] {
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
  return findings.filter((finding) => !allowed.includes(finding))
}
/** IO, clock, async code and process globals in a domain file. */
function impurities(rel: string, text: string): string[] {
  const findings: string[] = []
  const allowedImports = new Set([
    '@agent-workflow/shared',
    '@/platform/content/contentStore',
    './canonicalGateRequest',
  ])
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
/** `new XxxError(…` sites in a function, by their head. */
const errorSites = (body: string): string[] => [
  ...(body.match(/\bnew \w*Error\((?:'[^']*',|`[^`]*`\)|err\.code,|\n?)/g) ?? []).map((site) =>
    site.trim(),
  ),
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

/** The read port: exactly its members, each non-async, on the root handle, handing back its one call. */
function readFindings(text: string): string[] {
  const members = factoryMembers(SESSION, text, 'createReviewDecisionReads')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...READ_MEMBERS].sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, member] of members) {
    if (member.async) findings.push(`${name}: async`)
    if (/\btx\b/.test(member.body)) findings.push(`${name}: on a transaction`)
    if (member.returns === '') findings.push(`${name}: hands nothing back`)
  }
  return findings
}
/** The decision session: exactly its members, each on the transaction, one HEAD call each (one `await` at most). */
function sessionFindings(text: string): string[] {
  const members = factoryMembers(SESSION, text, 'createReviewDecisionSession')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...SESSION_MEMBERS].sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, member] of members) {
    if (/\bdb\b/.test(member.body)) findings.push(`${name}: on the root handle`)
    if (name === 'insertComment') {
      // The comment's content columns, then its row: HEAD's one `insertOne` with the columns awaited in its argument.
      if (count(member.body, 'await ') !== 2) findings.push(`${name}: not HEAD's insert`)
    } else if (member.async) findings.push(`${name}: async`)
    if (/\bif \(|\bfor \(|\bthrow\b/.test(member.body)) findings.push(`${name}: decides`)
  }
  return findings
}
/** The runner: two members, each forwarding inline to its primitive, once. */
function runnerFindings(text: string): string[] {
  const body = functionBody(SESSION, text, 'createReviewDecisionTransactions')
  const findings: string[] = []
  if (count(body, 'databaseSessionFor(db).snapshotRead(async (tx) =>') !== 1)
    findings.push('snapshotRead: not one inline forward')
  if (count(body, 'databaseSessionFor(db).transaction(async (tx) =>') !== 1)
    findings.push('transaction: not one inline forward')
  if (count(body, 'body(') !== 2) findings.push('the bodies are not called once each')
  return findings
}
/** The use case's transaction shape and order anchors. */
function shapeFindings(text: string): string[] {
  const body = functionBody(USE_CASE, text, 'submitReviewDecisionUnlocked')
  const findings: string[] = []
  const open = body.indexOf('dependencies.transactions.transaction(async (session) => {')
  if (open < 0 || count(body, 'dependencies.transactions.transaction(') !== 1)
    findings.push('the decision is not one inline transaction callback')
  const firstAwaitInCallback = body.indexOf('await ', open)
  if (body.indexOf('await session.lockTask(run.taskId)', open) !== firstAwaitInCallback)
    findings.push('the task lock is not the first statement of the callback')
  const close = body.indexOf('if (committed.kind === ')
  // Inside the callback every statement runs on the transaction: no read of the root handle's port.
  if (open >= 0 && close > open && /\breads\.|dependencies\.reads\b/.test(body.slice(open, close)))
    findings.push('the callback reads on the root handle')
  for (const site of IN_TRANSACTION) {
    let at = -1
    let found = false
    while ((at = body.indexOf(site, at + 1)) >= 0) if (at > open && at < close) found = true
    if (!found) findings.push(`${site} is not thrown inside the callback`)
  }
  const barrier = body.indexOf('await dependencies.waitAtHumanGateDecisionCommitBarrier(')
  const publish = body.indexOf('await dependencies.publishAfterCommit(committed.eventRefs)')
  if (!(close > open && barrier > close && publish > barrier))
    findings.push('the barrier then the publication do not follow the runner')
  // The body prefetch: one Promise.all over the effective documents, before the clock draw.
  const prefetch = body.indexOf(
    'await Promise.all(effectiveDvs.map(async (document) => [document.id, await dependencies.bodies.read(document)] as const))',
  )
  // The comment texts of the dedupe candidates and the archived comments are read concurrently, as HEAD read them.
  for (const concurrent of [
    'await Promise.all(candidates.map(async (row) => (await session.commentText(row)) === c.commentText))',
    'await Promise.all(commentRows.map((row) => session.reviewComment(row)))',
  ])
    if (count(body, concurrent) !== 1) findings.push(`not one concurrent read: ${concurrent}`)
  const clock = body.indexOf('const decidedAt = Date.now()')
  if (prefetch < 0 || clock < prefetch)
    findings.push('the body prefetch is not one Promise.all before the clock')
  // Every preparation refusal precedes the first write (the transaction).
  for (const refusal of [
    "'review-selection-incomplete'",
    "'review-comment-invalid'",
    "'workflow-snapshot-corrupt'",
  ])
    if (body.indexOf(refusal) > open && body.indexOf(refusal) >= 0)
      findings.push(`${refusal} after the transaction opens`)
  return findings
}
/** The node lock before the use case's first await: the entry is the lock call alone. */
function lockFindings(text: string): string[] {
  const body = functionBody(USE_CASE, text, 'submitReviewDecision')
  return body.includes(
    '{ return dependencies.lock.serialize(args.nodeRunId, () => submitReviewDecisionUnlocked(dependencies, args)); }',
  )
    ? []
    : ['the node lock is not the use case entry']
}
/** The clock and id draws: count and place. */
function drawFindings(text: string): string[] {
  const findings: string[] = []
  const unlocked = functionBody(USE_CASE, text, 'submitReviewDecisionUnlocked')
  const expect = (body: string, marker: string, n: number, where: string) => {
    if (count(body, marker) !== n) findings.push(`${where}: ${marker} ×${count(body, marker)}`)
  }
  expect(unlocked, 'Date.now()', 4, 'decision')
  expect(unlocked, 'const decidedAt = Date.now()', 1, 'decision')
  expect(unlocked, 'const createdAt = Date.now()', 1, 'decision')
  expect(unlocked, 'finishedAt: up.latest.finishedAt ?? Date.now()', 1, 'decision')
  expect(unlocked, 'session.rejectSiblingDocument(pendingId, Date.now())', 1, 'decision')
  expect(unlocked, 'ulid(', 2, 'decision')
  expect(unlocked, 'const operationId = ulid(decidedAt)', 1, 'decision')
  expect(unlocked, 'const id = ulid()', 1, 'decision')
  expect(functionBody(USE_CASE, text, 'planRerun'), 'rerunNodeRunId: ulid()', 1, 'planRerun')
  expect(functionBody(USE_CASE, text, 'planRerun'), 'ulid(', 1, 'planRerun')
  expect(
    functionBody(USE_CASE, text, 'ensureLegacyReviewGateRevisionTx'),
    'const operationId = ulid(input.now)',
    1,
    'backfill',
  )
  for (const name of [
    'replayCommittedReviewDecision',
    'planSingleDocApprove',
    'planMultiDocApprove',
    'iterateSiblingCascadeApplies',
  ]) {
    const body = functionBody(USE_CASE, text, name)
    if (/Date\.now\(\)|\bulid\(/.test(body)) findings.push(`${name}: draws`)
  }
  return findings
}
/** The error construction sites per function, in order. */
function errorFindings(text: string): string[] {
  const findings: string[] = []
  for (const [name, sites] of Object.entries(ERROR_SITES)) {
    const actual = errorSites(functionBody(USE_CASE, text, name)).map((site) =>
      site.startsWith('new Error(') && sites.includes('new Error(') && !site.includes('prefetched')
        ? 'new Error('
        : site,
    )
    if (JSON.stringify(actual) !== JSON.stringify(sites))
      findings.push(`${name}: ${JSON.stringify(actual)}`)
  }
  return findings
}
/** The unordered reads keep no `ORDER BY`; the ordered ones keep theirs. */
function orderFindings(text: string): string[] {
  const findings: string[] = []
  const reads = factoryMembers(SESSION, text, 'createReviewDecisionReads')
  const session = factoryMembers(SESSION, text, 'createReviewDecisionSession')
  for (const [where, name] of UNORDERED) {
    const member = (where === 'read' ? reads : session).get(name)
    if (member === undefined || /\.orderBy\(/.test(member.body)) findings.push(`${name}: ordered`)
  }
  for (const [name, order] of [
    ['decisionOperations', '.orderBy(desc(collaborationGateOperations.createdAt))'],
    ['pendingDocuments', '.orderBy(engineOf(db).ascNullsFirst(docVersions.itemIndex))'],
    [
      'latestGateRevisions',
      '.orderBy(desc(collaborationGateOperations.resultGateRevision)).limit(1)',
    ],
  ] as const)
    if (!reads.get(name)?.body.includes(order)) findings.push(`${name}: lost its order`)
  return findings
}
/** RFC-633: the gate-round writers sit beside the decision's event append and add no hint. */
function signalFindings(text: string): string[] {
  const session = factoryMembers(SESSION, text, 'createReviewDecisionSession')
  const findings: string[] = []
  if (
    !session
      .get('appendDecisionEvent')
      ?.body.includes('appendHumanGateDecisionCommittedEvent(tx, event)')
  )
    findings.push('the decision event is not appended in the session file')
  for (const name of GATE_ROUND_WRITERS)
    if (/collaborationFactsChangedAfterCommit/.test(session.get(name)?.body ?? ''))
      findings.push(`${name}: adds a facts-changed hint HEAD never sent`)
  if (/collaborationFactsChangedAfterCommit/.test(code(SESSION, text)))
    findings.push('the session file signals facts')
  return findings
}
/** The decision command adapter: HEAD's deferred loading — one deferred import (the entry) and no static one. */
function adapterFindings(text: string): string[] {
  const sites = specifiers(join(SRC, `${ADAPTER}.ts`), text)
  const findings: string[] = []
  const dynamic = sites
    .filter((site) => site.dynamic)
    .map((site) => `${site.target}#${site.names.join(',')}`)
  if (JSON.stringify(dynamic) !== JSON.stringify([`${ENTRY}#submitReviewDecisionCommand`]))
    findings.push(`deferred: ${dynamic.join(' ')}`)
  for (const site of sites)
    if (!site.dynamic && !site.typeOnly && [USE_CASE, SESSION, ENTRY, REVIEW].includes(site.target))
      findings.push(`static: ${site.target}`)
  return findings
}
/**
 * The adapter's own waits before the decision asks for the node lock: `submit` starts with the one deferred import and
 * calls the entry right after it — HEAD's single wait. Another await anywhere in between moves the lock request later
 * (the implementation gate measured a single `await Promise.resolve()` there flipping races HEAD resolves the other way).
 */
const ADAPTER_SUBMIT_HEAD =
  "async submit(command) { const { submitReviewDecisionCommand } = await import('./review/reviewDecisionEntry'); const decided = await submitReviewDecisionCommand("
function adapterAwaitFindings(text: string): string[] {
  return code(ADAPTER, text).includes(ADAPTER_SUBMIT_HEAD)
    ? []
    : ['the adapter waits for something else before the decision asks for the lock']
}
/** The entry: the use case and the factory taken statically, one synchronous binding, no await of its own. */
function entryFindings(text: string): string[] {
  const sites = specifiers(join(SRC, `${ENTRY}.ts`), text)
  const findings: string[] = []
  const values = sites
    .filter((site) => !site.typeOnly)
    .map((site) => `${site.dynamic ? 'deferred' : 'static'} ${site.target}`)
  if (JSON.stringify(values) !== JSON.stringify([`static ${USE_CASE}`, `static ${SESSION}`]))
    findings.push(`imports: ${values.join(' | ')}`)
  if (
    !functionBody(ENTRY, text, 'submitReviewDecisionCommand').includes(
      '{ return submitReviewDecision(createReviewDecisionDependencies(input), args); }',
    )
  )
    findings.push('the entry is not the one binding')
  if (/\bawait\b/.test(code(ENTRY, text))) findings.push('the entry awaits')
  return findings
}

const PRODUCTION = walk(SRC).map((abs) => ({ rel: srcPath(abs), text: readFileSync(abs, 'utf8') }))

describe('RFC-685 ① the placement', () => {
  test(
    'each moved or new name is declared once, in its file; review.ts keeps none and nothing takes them from it',
    () => {
      expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
      const declared = new Map<string, string[]>()
      const reexported: string[] = []
      const takenFromReview: string[] = []
      for (const { rel, text } of PRODUCTION) {
        for (const name of declaredNames(rel, text))
          if (MOVED_NAMES.includes(name)) declared.set(name, [...(declared.get(name) ?? []), rel])
        for (const name of reExports(rel, text))
          if (MOVED_NAMES.includes(name)) reexported.push(`${rel}#${name}`)
        for (const site of specifiers(join(SRC, `${rel}.ts`), text))
          if (site.target === REVIEW)
            for (const name of site.names)
              // A namespace load (`import('./review')` kept whole by the route operations) cannot reach a moved name:
              // review.ts no longer exports one, which tsgo enforces.
              if (MOVED_NAMES.includes(name)) takenFromReview.push(`${rel}#${name}`)
      }
      for (const [file, names] of Object.entries(MOVED))
        for (const name of names)
          expect([name, (declared.get(name) ?? []).sort()]).toEqual([
            name,
            [file, ...(UNRELATED[name] ?? [])].sort(),
          ])
      expect(reexported).toEqual([])
      expect(takenFromReview).toEqual([])
      // The infrastructure wrapper of the rollback plan lost its one consumer and is deleted (the dependencies supply the
      // git inspector; the use case calls the application function).
      expect(existsSync(join(SRC, `${CO}infrastructure/prepareWorkspaceRollbackPlan.ts`))).toBe(
        false,
      )
      // The dispatch maps rows through the extracted row mapper (RFC-687: from application; `review.ts` is deleted).
      // RFC-686: the route operations' reads moved to the route store, which lists comments and reads bodies through the
      // extracted comment store and body port.
      expect(existsSync(join(SRC, `${REVIEW}.ts`))).toBe(false)
      const review = read(`${CO}application/review/reviewDispatch`)
      const routeStore = read(`${CO}infrastructure/review/reviewRouteStore`)
      for (const [text, anchor] of [
        [review, "import { rowToDocVersion } from '../../domain/reviewDocumentRows'"],
        [routeStore, "import { documentCommentRows, rowToReviewComment } from './reviewComments'"],
        [routeStore, "import { createReviewDocumentBodies } from './reviewDocumentBodies'"],
      ] as const)
        expect([anchor, text.includes(anchor)]).toEqual([anchor, true])
    },
    CORPUS_TIMEOUT,
  )

  test('the decision command adapter: one deferred import, of the entry that binds the use case to the factory', () => {
    expect(adapterFindings(read(ADAPTER))).toEqual([])
    expect(adapterAwaitFindings(read(ADAPTER))).toEqual([])
    expect(entryFindings(read(ENTRY))).toEqual([])
    expect(read(LOCK)).toContain(
      'serialize: (nodeRunId, work) => withReviewNodeMutationLock(source, nodeRunId, work)',
    )
  })

  test('negative controls: a second declaration, a re-export, a take from review.ts, a static adapter import', () => {
    const declared = declaredNames(
      'x.ts',
      'export function planRerun() {}\nexport const readBool = 1\n',
    )
    expect(declared.filter((name) => MOVED_NAMES.includes(name))).toEqual(['planRerun', 'readBool'])
    expect(reExports('x.ts', "export { rowToDocVersion } from './y'")).toEqual(['rowToDocVersion'])
    expect(
      specifiers(
        join(SRC, `${CO}infrastructure/x.ts`),
        "const { submitReviewDecision } = await import('./review')",
      ),
    ).toEqual([{ target: REVIEW, dynamic: true, typeOnly: false, names: ['submitReviewDecision'] }])
    const adapter = read(ADAPTER)
    const deferredEntry =
      "const { submitReviewDecisionCommand } = await import('./review/reviewDecisionEntry')"
    expect(adapter).toContain(deferredEntry)
    // The design gate's shape: the use case and the factory as two sequential deferred imports (N1).
    expect(
      adapterFindings(
        adapter.replace(
          deferredEntry,
          "const { submitReviewDecision } = await import('../application/review/reviewDecision')\n" +
            "const { createReviewDecisionDependencies } = await import('./review/reviewDecisionSession')",
        ),
      ),
    ).toEqual([
      `deferred: ${USE_CASE}#submitReviewDecision ${SESSION}#createReviewDecisionDependencies`,
    ])
    // The entry loaded at boot.
    expect(
      adapterFindings(
        adapter.replace(deferredEntry, '') +
          "\nimport { submitReviewDecisionCommand } from './review/reviewDecisionEntry'\n",
      ),
    ).toEqual(['deferred: ', `static: ${ENTRY}`])
    // An extra wait between the import and the call, or before the import.
    expect(
      adapterAwaitFindings(
        adapter.replace(deferredEntry, `${deferredEntry}\n      await Promise.resolve()`),
      ),
    ).toEqual(['the adapter waits for something else before the decision asks for the lock'])
    expect(
      adapterAwaitFindings(
        adapter.replace(deferredEntry, `await Promise.resolve()\n      ${deferredEntry}`),
      ),
    ).toEqual(['the adapter waits for something else before the decision asks for the lock'])
    const entry = read(ENTRY)
    // An entry that defers the use case again, or awaits before the decision asks for the lock.
    expect(
      entryFindings(
        entry.replace(
          "} from '../../application/review/reviewDecision'",
          "} from '../../application/review/reviewDecision'\nconst later = () => import('../../application/review/reviewDecision')",
        ),
      ),
    ).toEqual([`imports: static ${USE_CASE} | deferred ${USE_CASE} | static ${SESSION}`])
    expect(
      entryFindings(
        entry.replace(
          'return submitReviewDecision(createReviewDecisionDependencies(input), args)',
          'return Promise.resolve().then(async () => await submitReviewDecision(createReviewDecisionDependencies(input), args))',
        ),
      ),
    ).toEqual(['the entry is not the one binding', 'the entry awaits'])
  })
})

describe('RFC-685 ② the layering', () => {
  test('application takes no infrastructure, persistence, statement or transaction primitive; domain is pure', () => {
    for (const rel of APPLICATION) {
      const text = read(rel)
      expect(forbidden(rel, text)).toEqual([])
      expect(statementMarkers(rel, text)).toEqual([])
    }
    for (const rel of DOMAIN) expect([rel, impurities(rel, read(rel))]).toEqual([rel, []])
    // Positive controls: the use case takes its ports, the domain rules and task-execution's public surface.
    const useCase = read(USE_CASE)
    for (const anchor of [
      "from '../ports/reviewDecision'",
      "from '../../domain/reviewDecisionRules'",
      "from '../../domain/reviewDocumentRows'",
      "from '../prepareWorkspaceRollbackPlan'",
      "from '@/modules/task-execution/public/participants'",
    ])
      expect([anchor, useCase.includes(anchor)]).toEqual([anchor, true])
  })

  test('negative controls: an infrastructure import, a row type, a statement, a domain clock', () => {
    expect(
      forbidden(USE_CASE, "import { tablesOf } from '@/platform/persistence/sessionTables'"),
    ).toEqual([`${USE_CASE} -> platform/persistence/sessionTables`])
    expect(forbidden(USE_CASE, "import { x } from '../../infrastructure/review'")).toEqual([
      `${USE_CASE} -> ${CO}infrastructure/review`,
    ])
    expect(
      forbidden(USE_CASE, "import { y } from '@/platform/persistence/nodeRunLifecycleCore'"),
    ).toEqual([])
    expect(statementMarkers(USE_CASE, "type R = PersistenceTables['docVersions']")).toEqual([
      `${USE_CASE}: PersistenceTables`,
    ])
    expect(statementMarkers(USE_CASE, 'await tx.update(docVersions).set({})')).toEqual([
      `${USE_CASE}: .update(`,
    ])
    expect(impurities(RULES, 'export const t = Date.now()')).toEqual(['Date.now'])
    expect(impurities(ROWS, "import { readFileSync } from 'node:fs'")).toEqual(['import node:fs'])
  })
})

describe('RFC-685 ③ the statements', () => {
  test('only the three infrastructure files hold them; reads on the root, session members on the transaction', () => {
    const session = read(SESSION)
    expect(readFindings(session)).toEqual([])
    expect(sessionFindings(session)).toEqual([])
    expect(runnerFindings(session)).toEqual([])
    for (const rel of INFRASTRUCTURE)
      expect([
        rel,
        decisions(
          rel,
          read(rel),
          BODIES === rel
            ? ['import @/platform/errors/domainErrors', 'throw', 'new NotFoundError']
            : [],
        ),
      ]).toEqual([rel, []])
    // The body read keeps HEAD's one 404 (a read failure), not a decision of the decision.
    expect(read(BODIES)).toContain(
      "throw new NotFoundError('doc-version-body-missing', `doc_version body file not found: ${abs}`)",
    )
    expect(read(BODIES)).toContain(
      'new DatabaseCommittedReviewArtifactReader(db, createFileReviewArtifactContent(appHome))',
    )
    // The decision's own reader (HEAD `:2717-2725`): the caller's, else the content store's, else none.
    expect(code(SESSION, session)).toContain(
      'reader: input.reviewReader ?? (input.content === undefined ? undefined : new DatabaseCommittedReviewArtifactReader(db, createFileReviewArtifactContent(input.appHome), input.content))',
    )
  })

  test('negative controls: an async read, a session member on the root, a decision, a split runner', () => {
    const session = read(SESSION)
    expect(
      readFindings(
        session.replace('    reviewRuns(nodeRunId) {', '    async reviewRuns(nodeRunId) {'),
      ),
    ).toEqual(['reviewRuns: async'])
    expect(
      sessionFindings(
        session.replace(
          'return hasActingMembership(tx, taskId, userId)',
          'return hasActingMembership(db, taskId, userId)',
        ),
      ),
    ).toContain('isActingMember: on the root handle')
    expect(
      sessionFindings(
        session.replace(
          '    lockTask(taskId) {\n      return taskHumanGate.lockTask(taskId)',
          "    lockTask(taskId) {\n      if (taskId === '') throw new Error('x')\n      return taskHumanGate.lockTask(taskId)",
        ),
      ),
    ).toContain('lockTask: decides')
    expect(decisions(SESSION, "throw new ConflictError('x', 'y')")).toEqual([
      'throw',
      'new ConflictError',
    ])
    expect(
      runnerFindings(
        session.replace(
          /databaseSessionFor\(db\)\.transaction\(async \(tx\) =>\s*body\(createReviewDecisionSession\(tx, input\)\),?\s*\)/,
          'databaseSessionFor(db).transaction(run)',
        ),
      ),
    ).toEqual(['transaction: not one inline forward', 'the bodies are not called once each'])
  })
})

describe('RFC-685 ④ ⑤ the transaction shape and HEAD order', () => {
  test('one inline callback, its refusals inside, the lock first, the barrier then the publication after it', () => {
    const useCase = read(USE_CASE)
    expect(shapeFindings(useCase)).toEqual([])
    expect(lockFindings(useCase)).toEqual([])
    expect(drawFindings(useCase)).toEqual([])
    expect(errorFindings(useCase)).toEqual([])
    expect(orderFindings(read(SESSION))).toEqual([])
    expect(
      count(code(USE_CASE, useCase), 'dependencies.transactions.snapshotRead(async (session) =>'),
    ).toBe(1)
  })

  test('negative controls: a split callback, a refusal after the commit, a late lock, an extra draw, a reordered barrier', () => {
    const useCase = read(USE_CASE)
    expect(
      shapeFindings(
        useCase.replace(
          '    await session.lockTask(run.taskId)\n',
          '    const liveRunEarly = await session.liveRuns(args.nodeRunId)\n    await session.lockTask(run.taskId)\n',
        ),
      ),
    ).toEqual(['the task lock is not the first statement of the callback'])
    expect(
      shapeFindings(
        useCase
          .replace(
            '  await dependencies.waitAtHumanGateDecisionCommitBarrier({',
            '  await dependencies.publishAfterCommit(committed.eventRefs)\n  await dependencies.waitAtHumanGateDecisionCommitBarrier({',
          )
          .replace(
            '  })\n  await dependencies.publishAfterCommit(committed.eventRefs)\n\n  const hasBatch',
            '  })\n\n  const hasBatch',
          ),
      ),
    ).toEqual(['the barrier then the publication do not follow the runner'])
    expect(
      shapeFindings(
        useCase.replace(
          'commentRows.map((row) => session.reviewComment(row))',
          'commentRows.map((row) => session.reviewComment(row)).slice(0)',
        ),
      ),
    ).toEqual([
      'not one concurrent read: await Promise.all(commentRows.map((row) => session.reviewComment(row)))',
    ])
    expect(
      shapeFindings(
        useCase.replace(
          'const liveRun = (await session.liveRuns(args.nodeRunId))[0]',
          'const liveRun = (await reads.reviewRuns(args.nodeRunId))[0]',
        ),
      ),
    ).toEqual(['the callback reads on the root handle'])
    expect(
      lockFindings(
        useCase.replace(
          '  return dependencies.lock.serialize(args.nodeRunId, () =>',
          '  await Promise.resolve()\n  return dependencies.lock.serialize(args.nodeRunId, () =>',
        ),
      ),
    ).toEqual(['the node lock is not the use case entry'])
    expect(
      drawFindings(useCase.replace('const id = ulid()', 'const id = ulid(Date.now())')),
    ).toEqual(['decision: Date.now() ×5', 'decision: const id = ulid() ×0'])
    expect(
      errorFindings(useCase.replace("'review-decision-conflict'", "'review-claim-lost'")),
    ).toHaveLength(1)
    expect(
      orderFindings(
        read(SESSION).replace(
          '.where(inArray(docVersions.id, [...ids]))',
          '.where(inArray(docVersions.id, [...ids]))\n        .orderBy(docVersions.id)',
        ),
      ),
    ).toEqual(['decidedDocuments: ordered'])
  })
})

describe('RFC-685 ⑥ RFC-633', () => {
  test('the session writers sit beside the decision event and add no facts-changed hint', () => {
    expect(signalFindings(read(SESSION))).toEqual([])
  })

  test('negative control: a writer that adds a hint is reported', () => {
    const session = read(SESSION)
    expect(
      signalFindings(
        session.replace(
          '      return tx.delete(reviewComments).where(eq(reviewComments.docVersionId, docVersionId))',
          "      collaborationFactsChangedAfterCommit(tx, ['t'])\n      return tx.delete(reviewComments).where(eq(reviewComments.docVersionId, docVersionId))",
        ),
      ),
    ).toEqual([
      'deleteDocumentComments: adds a facts-changed hint HEAD never sent',
      'the session file signals facts',
    ])
  })
})
