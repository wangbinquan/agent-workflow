// RFC-686 (RFC-294 S15 batch 6b) — the review route operations and the rerun prompt context live in collaboration's
// application.
//
// HEAD 302cefa's `infrastructure/review.ts` held, besides the dispatch (RFC-687), what the route operations adapter
// (`collaborationRouteOperations.ts`, `reviews.*`) and the runtime mechanics' prompt context reach: six reads (list,
// detail, versions, document detail, rounds and the comment texts and document bodies they read), the badge count, the
// comment add / edit / delete with the writability check, the multi-document selection and the rerun prompt context with
// its sibling-outputs block — the statements woven into the use cases (RFC-294 proposal C10). RFC-686 moves the use cases
// to `application/review/reviewQueries.ts`, `reviewComments.ts` and `reviewPromptContext.ts`, the ports to
// `application/ports/reviewRouteOperations.ts`, and leaves the statements in `infrastructure/review/reviewRouteStore.ts`
// (reads, runner, session, dependencies) and the badge count — one statement, no decision — in
// `infrastructure/review/pendingReviewCount.ts`. This guard locks:
// ① the placement: each moved or new name is declared once, in its file; `review.ts` declares, offers and re-exports none
//    of them (the three exports it no longer offers included), nothing takes them from it; the route adapter keeps HEAD's
//    deferred loading with one deferred import for `reviews.*` (the entry `infrastructure/review/reviewRouteEntry.ts`,
//    which binds the use cases to the factories statically) and one for the badge count, the runtime mechanics' prompt
//    context with one (the entry `infrastructure/review/reviewPromptContextEntry.ts`) — HEAD awaited one import before
//    the use case asked for the node lock (RFC-685 implementation gate N1); no production file takes the new modules
//    statically except the entries (so none joins the boot's static import closure);
// ② the layering: the application files take no infrastructure / inbound / composition (beyond `required-ports` types),
//    no drizzle, no persistence surface or row type, no transaction primitive and no realtime type;
// ③ the statements: none in the application files; the read members hand back their one HEAD call on the root handle
//    (non-async), the session members are one HEAD call each on the transaction; the runner forwards inline once; the
//    infrastructure decides nothing;
// ④ the transaction shape: one inline `async (session) =>` callback per write; the task lock then the comment lock open
//    the edit's and the delete's callbacks (the add and the selection take no task lock); the in-transaction 404 is
//    thrown inside the callback; the publication follows the runner;
// ⑤ HEAD's order: the node lock before the use case's first await; the clock and id draws (count and place: the delete's
//    and the selection's `ulid(now)` inside the callback); the comment texts read by one `Promise.all` in row order;
//    `getReviewDetail` reads the task's definition context twice; the unordered reads keep no `ORDER BY`, the ordered
//    ones keep theirs; the error construction sites per function;
// ⑥ RFC-633: the session's gate-round writers sit in the file that appends the comments-changed and selection-changed
//    events, each use case appends its event after its write in the same callback, and nothing adds a facts-changed hint.
// Only production files are read (this guard never walks the test tree). Every source judgement has a negative control on
// altered text. Behaviour: `rfc686-review-route-operations-goldens` replays HEAD's statement streams.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const QUERIES = `${CO}application/review/reviewQueries`
const COMMENTS = `${CO}application/review/reviewComments`
const PROMPT = `${CO}application/review/reviewPromptContext`
const PORT = `${CO}application/ports/reviewRouteOperations`
const STORE = `${CO}infrastructure/review/reviewRouteStore`
const COUNT = `${CO}infrastructure/review/pendingReviewCount`
const ROUTE_ENTRY = `${CO}infrastructure/review/reviewRouteEntry`
const PROMPT_ENTRY = `${CO}infrastructure/review/reviewPromptContextEntry`
const REVIEW = `${CO}infrastructure/review`
const ROUTES = `${CO}infrastructure/collaborationRouteOperations`
const MECHANICS = `${CO}infrastructure/collaborationRuntimeMechanics`
const APPLICATION = [QUERIES, COMMENTS, PROMPT, PORT]
const INFRASTRUCTURE = [STORE, COUNT, ROUTE_ENTRY, PROMPT_ENTRY]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [QUERIES]: [
    'parseReviewNodeMeta',
    'assembleReviewSummary',
    'listReviewSummaries',
    'getReviewDetail',
    'listDocVersionsForReview',
    'getDocVersion',
    'getDocVersionDetail',
    'commentsForDocVersion',
    'parseArchivedComments',
    'buildRoundMember',
    'listReviewRounds',
  ],
  [COMMENTS]: [
    'AddReviewCommentArgs',
    'AddReviewCommentResult',
    'assertReviewRoundWritable',
    'addReviewComment',
    'selectPendingDocVersion',
    'addReviewCommentUnlocked',
    'assertCommentWriteAllowed',
    'updateReviewCommentText',
    'updateReviewCommentTextUnlocked',
    'deleteReviewComment',
    'deleteReviewCommentUnlocked',
    'SetDocumentSelectionArgs',
    'setDocumentSelection',
    'setDocumentSelectionUnlocked',
  ],
  [PROMPT]: [
    'ReviewPromptCtxBuilder',
    'REVIEW_PROMPT_CTX_BUILDERS',
    'ReviewPromptContextArgs',
    'buildReviewPromptContext',
    'BuildSiblingOutputsArgs',
    'buildSiblingOutputsBlock',
  ],
  [PORT]: [
    'ReviewListTask',
    'ReviewRouteReads',
    'ReviewCommentInsert',
    'ReviewCommentsChangedEvent',
    'ReviewSelectionChangedEvent',
    'ReviewRouteSession',
    'ReviewRouteTransactions',
    'ReviewRouteDependencies',
    'ReviewDocumentBodyDependencies',
    'ReviewPromptContextDependencies',
  ],
  [STORE]: [
    'createReviewRouteReads',
    'createReviewRouteSession',
    'createReviewRouteTransactions',
    'createReviewRouteDependencies',
    'ReviewRouteBodyInput',
    'createReviewRouteBodies',
    'createReviewPromptContextDependencies',
  ],
  [COUNT]: ['countPendingReviews'],
  [ROUTE_ENTRY]: [
    'ReviewRouteEntryInput',
    'listReviews',
    'reviewDetail',
    'reviewVersions',
    'reviewVersionDetail',
    'reviewRounds',
    'selectReviewDocument',
    'addComment',
    'updateComment',
    'deleteComment',
  ],
  [PROMPT_ENTRY]: ['reviewPromptContext'],
}
/** Unrelated declarations of a moved name, pinned (same name, another thing). */
const UNRELATED: Readonly<Record<string, readonly string[]>> = {}
const MOVED_NAMES = Object.values(MOVED).flat()
/** HEAD's names that are gone: declared nowhere (the use cases take the route contract's same-shaped types). */
const RETIRED_NAMES = ['ListReviewSummariesFilter', 'ReviewCommentAuthz']
/** HEAD's exports with no caller outside `review.ts`: no file offers them any more. */
const NO_LONGER_EXPORTED = ['docVersionRelativePath', 'getDocVersion', 'selectPendingDocVersion']

/** The read port's members (each one HEAD statement or participant call on the root handle). */
const READ_MEMBERS = [
  'pendingDocuments',
  'allDocuments',
  'newestDocuments',
  'runDispatchFacts',
  'listTasks',
  'taskSubjects',
  'runDocuments',
  'runDocumentVersions',
  'pendingRunDocuments',
  'document',
  'runHistory',
  'reviewRuns',
  'taskDefinitionContexts',
  'taskStatuses',
  'documentComments',
  'reviewComment',
  'comment',
  'latestUserDecision',
  'iteratedDocuments',
  'latestPortDocument',
]
/** The session's members (each one HEAD call on the transaction). */
const SESSION_MEMBERS = [
  'lockTask',
  'lockComment',
  'currentComment',
  'releaseComments',
  'insertComment',
  'updateCommentText',
  'deleteComment',
  'updateSelection',
  'appendCommentsChanged',
  'appendSelectionChanged',
]
/** The gate-round writers among them (RFC-633) and the event each one's file appends. */
const GATE_ROUND_WRITERS: Readonly<Record<string, string>> = {
  insertComment: 'appendReviewCommentsChangedCommittedEvent',
  updateCommentText: 'appendReviewCommentsChangedCommittedEvent',
  deleteComment: 'appendReviewCommentsChangedCommittedEvent',
  updateSelection: 'appendReviewSelectionChangedCommittedEvent',
}
/** The reads HEAD issued without `ORDER BY` (their row order is the engine's; none may gain one). */
const UNORDERED = [
  ['read', 'runDocuments'],
  ['read', 'pendingRunDocuments'],
  ['read', 'document'],
  ['read', 'comment'],
  ['session', 'currentComment'],
] as const
/** The reads HEAD ordered (their order, and their `LIMIT`, verbatim). */
const ORDERED: readonly (readonly [string, string])[] = [
  ['pendingDocuments', '.orderBy(desc(docVersions.createdAt))'],
  ['allDocuments', '.orderBy(desc(docVersions.createdAt))'],
  ['newestDocuments', '.orderBy(desc(docVersions.createdAt)).limit(limit)'],
  ['runDocumentVersions', '.orderBy(desc(docVersions.versionIndex))'],
  ['latestUserDecision', '.orderBy(engineOf(db).descNullsLast(docVersions.decidedAt)).limit(1)'],
  ['iteratedDocuments', '.orderBy(engineOf(db).ascNullsFirst(docVersions.itemIndex))'],
  [
    'latestPortDocument',
    '.orderBy(desc(docVersions.reviewIteration), desc(docVersions.createdAt)).limit(1)',
  ],
]

/** HEAD's error construction sites per function (RFC-662 counts them by code): reads 4, comments and selection 21. */
const ERROR_SITES: Readonly<Record<string, readonly (readonly [string, readonly string[]])[]>> = {
  [QUERIES]: [
    [
      'getReviewDetail',
      [
        "new NotFoundError('review-not-found',",
        "new NotFoundError('review-not-found',",
        "new NotFoundError('review-not-found',",
        "new NotFoundError('review-not-found',",
      ],
    ],
    ['listReviewSummaries', []],
    ['listDocVersionsForReview', []],
    ['getDocVersion', []],
    ['getDocVersionDetail', []],
    ['commentsForDocVersion', []],
    ['parseArchivedComments', []],
    ['buildRoundMember', []],
    ['listReviewRounds', []],
  ],
  [COMMENTS]: [
    [
      'assertReviewRoundWritable',
      [
        "new NotFoundError('review-not-found',",
        "new NotFoundError('task-not-found',",
        "new ConflictError('task-terminal',",
        "new ConflictError('review-not-awaiting',",
      ],
    ],
    [
      'selectPendingDocVersion',
      [
        "new ConflictError('review-not-awaiting',",
        "new NotFoundError('doc-version-not-found',",
        "new ValidationError('review-doc-version-required',",
      ],
    ],
    ['addReviewCommentUnlocked', []],
    ['assertCommentWriteAllowed', ["new ForbiddenError('review-comment-not-author',"]],
    [
      'updateReviewCommentTextUnlocked',
      [
        "new NotFoundError('review-comment-not-found',",
        "new NotFoundError('review-comment-not-found',",
        "new NotFoundError('review-comment-not-found',",
        "new ConflictError('review-not-awaiting',",
        "new NotFoundError('review-comment-not-found',",
      ],
    ],
    [
      'deleteReviewCommentUnlocked',
      [
        "new NotFoundError('review-comment-not-found',",
        "new NotFoundError('review-comment-not-found',",
        "new ConflictError('review-not-awaiting',",
        "new ForbiddenError('review-comment-delete-not-allowed',",
        "new NotFoundError('review-comment-not-found',",
      ],
    ],
    [
      'setDocumentSelectionUnlocked',
      [
        "new NotFoundError('doc-version-not-found',",
        "new ConflictError('review-not-multi-doc',",
        "new ConflictError('review-doc-decided',",
      ],
    ],
  ],
  [PROMPT]: [
    ['buildReviewPromptContext', []],
    ['buildSiblingOutputsBlock', []],
  ],
}
/** The four writes: their entry, their unlocked body, the event they append and their callback's first statements. */
const WRITES = [
  {
    entry: 'addReviewComment',
    unlocked: 'addReviewCommentUnlocked',
    node: 'args.nodeRunId',
    lockCall: 'addReviewCommentUnlocked(dependencies, args)',
    write: 'await session.insertComment(',
    append: 'await session.appendCommentsChanged(',
    opening: ['await session.insertComment('],
  },
  {
    entry: 'updateReviewCommentText',
    unlocked: 'updateReviewCommentTextUnlocked',
    node: 'nodeRunId',
    lockCall:
      'updateReviewCommentTextUnlocked(dependencies, nodeRunId, commentId, commentText, authz)',
    write: 'await session.updateCommentText(',
    append: 'await session.appendCommentsChanged(',
    opening: ['await session.lockTask(dv.taskId)', 'await session.lockComment(commentId)'],
  },
  {
    entry: 'deleteReviewComment',
    unlocked: 'deleteReviewCommentUnlocked',
    node: 'nodeRunId',
    lockCall: 'deleteReviewCommentUnlocked(dependencies, nodeRunId, commentId, authz)',
    write: 'await session.deleteComment(commentId)',
    append: 'await session.appendCommentsChanged(',
    opening: ['await session.lockTask(dv.taskId)', 'await session.lockComment(commentId)'],
  },
  {
    entry: 'setDocumentSelection',
    unlocked: 'setDocumentSelectionUnlocked',
    node: 'args.nodeRunId',
    lockCall: 'setDocumentSelectionUnlocked(dependencies, args)',
    write: 'await session.updateSelection(args.docVersionId, args.selection)',
    append: 'await session.appendSelectionChanged(',
    opening: ['await session.updateSelection('],
  },
] as const
/** The in-transaction refusal of the edit and the delete (the comment vanished after the root-handle reads). */
const IN_TRANSACTION =
  "if (!current) throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`);"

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

/** Names a file offers: exported declarations and `export { … }` lists (re-exports included). */
function offeredNames(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    if (exported) {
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
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements) names.push(element.name.text)
  }
  return names
}

/** A factory's member, or an empty stand-in when it is not there. */
const member = (members: ReturnType<typeof factoryMembers>, name: string) =>
  members.get(name) ?? { async: false, body: '', returns: '' }

/** The read port: exactly its members, each non-async, on the root handle, handing back its one call. */
function readFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createReviewRouteReads')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...READ_MEMBERS].sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, read] of members) {
    if (read.async) findings.push(`${name}: async`)
    if (/\btx\b/.test(read.body)) findings.push(`${name}: on a transaction`)
    if (read.returns === '') findings.push(`${name}: hands nothing back`)
    if (/\bif \(|\bfor \(|\bthrow\b/.test(read.body)) findings.push(`${name}: decides`)
  }
  // The list's two task-execution reads keep HEAD's SQL-safe chunks; nothing else chunks.
  for (const name of ['runDispatchFacts', 'listTasks'])
    if (!member(members, name).returns.startsWith('chunkedAll('))
      findings.push(`${name}: unchunked`)
  for (const [name, read] of members)
    if (!['runDispatchFacts', 'listTasks'].includes(name) && /chunkedAll\(/.test(read.body))
      findings.push(`${name}: chunked`)
  return findings
}
/** The session: exactly its members, each on the transaction, one HEAD call each. */
function sessionFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createReviewRouteSession')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...SESSION_MEMBERS].sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, call] of members) {
    if (/\bdb\b/.test(call.body)) findings.push(`${name}: on the root handle`)
    if (name === 'insertComment' || name === 'updateCommentText') {
      // The comment's content columns, then its row: HEAD's one statement with the columns awaited in its argument.
      if (!call.async || count(call.body, 'await ') !== 2)
        findings.push(`${name}: not HEAD's write`)
    } else if (call.async) findings.push(`${name}: async`)
    if (/\bif \(|\bfor \(|\bthrow\b/.test(call.body)) findings.push(`${name}: decides`)
  }
  if (
    !member(members, 'lockTask').body.includes(
      'taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx).lockTask(taskId)',
    )
  )
    findings.push('lockTask: not the human-gate persistence participant on the transaction')
  if (
    !member(members, 'lockComment').body.includes(
      'engineOf(tx).lockAggregateRoot(tx, reviewComments, reviewComments.id, commentId)',
    )
  )
    findings.push("lockComment: not the comment's aggregate root lock")
  return findings
}
/** The runner: one member forwarding inline to HEAD's primitive, once, opening the session on its transaction. */
function runnerFindings(text: string): string[] {
  const body = functionBody(STORE, text, 'createReviewRouteTransactions')
  const findings: string[] = []
  if (count(body, 'databaseSessionFor(input.db).transaction(async (tx) =>') !== 1)
    findings.push('transaction: not one inline forward')
  if (count(body, 'body(createReviewRouteSession(tx, input.taskExecutionParticipants))') !== 1)
    findings.push('the body is not called once on the session')
  if (/\b(?:snapshotRead|serializable|withTaskExecutionWrite)\b/.test(body))
    findings.push('another primitive')
  return findings
}
/** The use cases' transaction shape: one inline callback per write, its order, its refusal inside, the publication after. */
function shapeFindings(text: string): string[] {
  const findings: string[] = []
  const whole = code(COMMENTS, text)
  if (count(whole, 'dependencies.transactions.transaction(') !== 4)
    findings.push('not four transactions')
  for (const write of WRITES) {
    const body = functionBody(COMMENTS, text, write.unlocked)
    const open = body.indexOf(
      'const eventRefs = await dependencies.transactions.transaction(async (session) => {',
    )
    if (open < 0 || count(body, 'dependencies.transactions.transaction(') !== 1) {
      findings.push(`${write.unlocked}: not one inline transaction callback`)
      continue
    }
    const close = body.indexOf('return eventRef === null ? [] : [eventRef]; });', open)
    // The callback's first statements, in order.
    let at = body.indexOf('async (session) => {', open)
    for (const statement of write.opening) {
      const next = body.indexOf('await ', at + 1)
      if (body.indexOf(statement, at + 1) !== next)
        findings.push(`${write.unlocked}: ${statement} is not next`)
      at = next
    }
    if (write.entry === 'addReviewComment' || write.entry === 'setDocumentSelection') {
      if (body.includes('session.lockTask('))
        findings.push(`${write.unlocked}: takes a task lock HEAD never took`)
    }
    // Inside the callback every statement runs on the transaction: no read of the root handle's port.
    if (close > open && /\breads\.|dependencies\.reads\b/.test(body.slice(open, close)))
      findings.push(`${write.unlocked}: the callback reads on the root handle`)
    // The write then its event, both inside the callback.
    const written = body.indexOf(write.write, open)
    const appended = body.indexOf(write.append, open)
    if (!(written > open && appended > written && close > appended))
      findings.push(
        `${write.unlocked}: the write and its event are not in order inside the callback`,
      )
    const publish = body.indexOf('await dependencies.publishAfterCommit(eventRefs)')
    if (!(publish > close && count(body, 'publishAfterCommit(') === 1))
      findings.push(`${write.unlocked}: the publication does not follow the runner`)
    if (write.entry === 'updateReviewCommentText' || write.entry === 'deleteReviewComment') {
      const refusal = body.indexOf(IN_TRANSACTION)
      if (!(refusal > open && refusal < close))
        findings.push(`${write.unlocked}: the refusal is not inside the callback`)
      const current = body.indexOf('const [current] = await session.currentComment(commentId);')
      const release = body.indexOf('await session.releaseComments([current], now)')
      if (!(current > open && refusal > current && release > refusal && written > release))
        findings.push(`${write.unlocked}: read, refuse, release, write are out of order`)
    }
  }
  return findings
}
/** The node lock before the use case's first await: each write's entry is the lock call alone. */
function lockFindings(text: string): string[] {
  const findings: string[] = []
  for (const write of WRITES) {
    const body = functionBody(COMMENTS, text, write.entry)
    if (
      !body.includes(
        `{ return dependencies.lock.serialize(${write.node}, () => ${write.lockCall}); }`,
      )
    )
      findings.push(`${write.entry}: the node lock is not the use case entry`)
  }
  return findings
}
/** The clock and id draws: count and place. */
function drawFindings(comments: string, queries: string, prompt: string): string[] {
  const findings: string[] = []
  const expectCount = (body: string, marker: string, n: number, where: string) => {
    if (count(body, marker) !== n) findings.push(`${where}: ${marker} ×${count(body, marker)}`)
  }
  const callback = (body: string) =>
    body.slice(body.indexOf('dependencies.transactions.transaction(async (session) =>'))
  const before = (body: string) =>
    body.slice(0, body.indexOf('dependencies.transactions.transaction(async (session) =>'))
  const add = functionBody(COMMENTS, comments, 'addReviewCommentUnlocked')
  expectCount(before(add), 'const id = ulid(); const now = Date.now();', 1, 'add (before)')
  expectCount(add, 'ulid(', 1, 'add')
  expectCount(add, 'Date.now()', 1, 'add')
  const update = functionBody(COMMENTS, comments, 'updateReviewCommentTextUnlocked')
  expectCount(
    before(update),
    'const now = Date.now(); const operationRef = `review-comment:update:${commentId}:${ulid(now)}`;',
    1,
    'update (before)',
  )
  expectCount(update, 'ulid(', 1, 'update')
  expectCount(update, 'Date.now()', 1, 'update')
  const remove = functionBody(COMMENTS, comments, 'deleteReviewCommentUnlocked')
  expectCount(before(remove), 'const now = Date.now();', 1, 'delete (before)')
  expectCount(
    callback(remove),
    'identity: { operationRef: `review-comment:delete:${commentId}:${ulid(now)}` }',
    1,
    'delete (callback)',
  )
  expectCount(remove, 'ulid(', 1, 'delete')
  expectCount(remove, 'Date.now()', 1, 'delete')
  const select = functionBody(COMMENTS, comments, 'setDocumentSelectionUnlocked')
  expectCount(before(select), 'const now = Date.now();', 1, 'selection (before)')
  expectCount(
    callback(select),
    'operationRef: `review-selection:${args.docVersionId}:${ulid(now)}`',
    1,
    'selection (callback)',
  )
  expectCount(select, 'ulid(', 1, 'selection')
  expectCount(select, 'Date.now()', 1, 'selection')
  // The reads and the prompt context draw nothing; the writes' other functions neither.
  for (const [rel, text, names] of [
    [QUERIES, queries, ERROR_SITES[QUERIES]!.map(([name]) => name)],
    [PROMPT, prompt, ['buildReviewPromptContext', 'buildSiblingOutputsBlock']],
    [
      COMMENTS,
      comments,
      ['assertReviewRoundWritable', 'selectPendingDocVersion', 'assertCommentWriteAllowed'],
    ],
  ] as const)
    for (const name of names)
      if (/Date\.now\(\)|\bulid\(|performance\.now\(\)/.test(functionBody(rel, text, name)))
        findings.push(`${name}: draws`)
  if (/Date\.now\(\)|\bulid\(/.test(code(PROMPT, prompt))) findings.push('the prompt context draws')
  return findings
}
/** The error construction sites per function, in order. */
function errorFindings(rel: string, text: string): string[] {
  const findings: string[] = []
  for (const [name, sites] of ERROR_SITES[rel] ?? []) {
    const actual = errorSites(functionBody(rel, text, name))
    if (JSON.stringify(actual) !== JSON.stringify(sites))
      findings.push(`${name}: ${JSON.stringify(actual)}`)
  }
  return findings
}
/** HEAD's read order and count in the reads: the duplicate definition read, one subject read, the concurrent comment texts. */
function readOrderFindings(text: string): string[] {
  const findings: string[] = []
  const detail = functionBody(QUERIES, text, 'getReviewDetail')
  if (count(detail, 'await reads.taskDefinitionContexts(') !== 2)
    findings.push("getReviewDetail: not HEAD's two definition-context reads")
  const order = [
    'await reads.runDocuments(nodeRunId)',
    'await reads.runHistory(nodeRunId)',
    'await reads.taskDefinitionContexts(summaryRun.taskId)',
    'await reads.taskSubjects([summaryTask.id])',
    'body = await dependencies.bodies.read(dv)',
    'documents.push((await buildRoundMember(dependencies, m)).summary)',
    'await commentsForDocVersion(reads, dv)',
    'await reads.taskDefinitionContexts(summary.taskId)',
  ]
  let at = -1
  for (const anchor of order) {
    const next = detail.indexOf(anchor)
    if (next <= at) findings.push(`getReviewDetail: ${anchor} out of order`)
    at = Math.max(at, next)
  }
  const list = functionBody(QUERIES, text, 'listReviewSummaries')
  for (const anchor of [
    'await reads.runDispatchFacts(nodeRunIds)',
    'await reads.listTasks(taskIds)',
    'await reads.taskSubjects(taskRows.map((task) => task.id))',
  ])
    if (count(list, anchor) !== 1)
      findings.push(`listReviewSummaries: ${anchor} ×${count(list, anchor)}`)
  if (count(list, 'reads.') !== 6)
    findings.push(`listReviewSummaries: ${count(list, 'reads.')} reads`)
  const comments = functionBody(QUERIES, text, 'commentsForDocVersion')
  if (count(comments, 'return Promise.all(rows.map((row) => reads.reviewComment(row)));') !== 1)
    findings.push('commentsForDocVersion: the comment texts are not one Promise.all in row order')
  return findings
}
/** The unordered reads keep no `ORDER BY`; the ordered ones keep theirs. */
function orderFindings(text: string): string[] {
  const findings: string[] = []
  const reads = factoryMembers(STORE, text, 'createReviewRouteReads')
  const session = factoryMembers(STORE, text, 'createReviewRouteSession')
  for (const [where, name] of UNORDERED) {
    const read = (where === 'read' ? reads : session).get(name)
    if (read === undefined || /\.orderBy\(/.test(read.body)) findings.push(`${name}: ordered`)
  }
  for (const [name, order] of ORDERED)
    if (!member(reads, name).body.includes(order)) findings.push(`${name}: lost its order`)
  if (
    !member(reads, 'documentComments').body.includes('return documentCommentRows(db, docVersionId)')
  )
    findings.push("documentComments: not the comment store's anchor-ordered read")
  return findings
}
/** RFC-633: the gate-round writers sit beside their event appends and nothing adds a hint. */
function signalFindings(store: string, application: readonly string[]): string[] {
  const session = factoryMembers(STORE, store, 'createReviewRouteSession')
  const findings: string[] = []
  for (const [writer, event] of Object.entries(GATE_ROUND_WRITERS)) {
    if (member(session, writer).body === '') findings.push(`${writer}: missing`)
    if (!code(STORE, store).includes(`${event}(tx, event)`))
      findings.push(`${writer}: ${event} is not appended in the session file`)
    if (/collaborationFactsChangedAfterCommit/.test(member(session, writer).body))
      findings.push(`${writer}: adds a facts-changed hint HEAD never sent`)
  }
  if (/collaborationFactsChangedAfterCommit/.test(code(STORE, store)))
    findings.push('the store signals facts')
  for (const text of application)
    if (/collaborationFactsChangedAfterCommit/.test(text))
      findings.push('an application file signals facts')
  return findings
}
/** The route adapter: one deferred import for `reviews.*` (the entry), one for the badge count, no static one. */
function routeAdapterFindings(text: string): string[] {
  const sites = specifiers(join(SRC, `${ROUTES}.ts`), text)
  const findings: string[] = []
  const deferred = sites.filter((site) => site.dynamic).map((site) => site.target)
  for (const target of [ROUTE_ENTRY, COUNT])
    if (deferred.filter((site) => site === target).length !== 1)
      findings.push(`deferred ${target} ×${deferred.filter((site) => site === target).length}`)
  if (deferred.includes(REVIEW)) findings.push('defers review.ts')
  for (const site of sites)
    if (
      !site.dynamic &&
      !site.typeOnly &&
      [QUERIES, COMMENTS, STORE, COUNT, ROUTE_ENTRY, REVIEW].includes(site.target)
    )
      findings.push(`static: ${site.target}`)
  // Every `reviews.*` member awaits the one load and calls the entry right after it (HEAD's single wait).
  const flat = code(ROUTES, text)
  for (const [member, call] of [
    ['list', 'listReviews(review, filter)'],
    ['detail', 'reviewDetail(review, {'],
    ['listVersions', 'reviewVersions(review, nodeRunId)'],
    ['versionDetail', 'reviewVersionDetail(review, {'],
    ['listRounds', 'reviewRounds(review, {'],
    ['setSelection', 'selectReviewDocument(review, {'],
    ['addComment', 'addComment(review, request.appHome, {'],
    ['updateComment', 'updateComment(review, {'],
    ['deleteComment', 'deleteComment(review, {'],
  ] as const)
    if (
      !new RegExp(
        `${member}: async \\((?:filter|request|nodeRunId)\\) => await \\(await loadReviewOperations\\(\\)\\)\\.${call.replace(/[(){}[\].*+?^$|\\]/g, '\\$&')}`,
      ).test(flat)
    )
      findings.push(`${member}: does not call the entry right after the one load`)
  if (!flat.includes("const loadReviewOperations = () => import('./review/reviewRouteEntry');"))
    findings.push('the reviews load something else')
  if (
    !flat.includes(
      'countPendingReviews: async (viewer) => await (await loadPendingReviewCount()).countPendingReviews(db, input.taskExecutionParticipants, viewer),',
    )
  )
    findings.push('the badge count is not the one deferred load')
  return findings
}
/** The runtime mechanics' prompt context: one deferred import of its entry, called right after it. */
const MECHANICS_HEAD =
  "async buildReviewPromptContext(input) { const { reviewPromptContext } = await import('./review/reviewPromptContextEntry'); return reviewPromptContext({"
function mechanicsFindings(text: string): string[] {
  const findings: string[] = []
  const sites = specifiers(join(SRC, `${MECHANICS}.ts`), text)
  const deferred = sites
    .filter((site) => site.dynamic)
    .map((site) => `${site.target}#${site.names.join(',')}`)
  if (deferred.filter((site) => site === `${PROMPT_ENTRY}#reviewPromptContext`).length !== 1)
    findings.push('the prompt context is not one deferred import of its entry')
  if (deferred.some((site) => site.startsWith(`${PROMPT}#`) || site.startsWith(`${STORE}#`)))
    findings.push('the use case or the store is deferred separately')
  // RFC-687: the dispatch left review.ts (deleted) for its own entry; nothing loads review.ts.
  if (deferred.some((site) => site.startsWith(`${REVIEW}#`)))
    findings.push('review.ts is loaded for something besides the dispatch')
  for (const site of sites)
    if (
      !site.dynamic &&
      !site.typeOnly &&
      [PROMPT, STORE, PROMPT_ENTRY, REVIEW].includes(site.target)
    )
      findings.push(`static: ${site.target}`)
  if (!code(MECHANICS, text).includes(MECHANICS_HEAD))
    findings.push('the mechanics wait for something else before the call')
  return findings
}
/** An entry: the use cases and the store taken statically, each function one synchronous binding, no await. */
function entryFindings(
  rel: string,
  text: string,
  imports: readonly string[],
  bindings: readonly string[],
): string[] {
  const findings: string[] = []
  const values = specifiers(join(SRC, `${rel}.ts`), text)
    .filter((site) => !site.typeOnly)
    .map((site) => `${site.dynamic ? 'deferred' : 'static'} ${site.target}`)
  if (
    JSON.stringify([...values].sort()) !==
    JSON.stringify(imports.map((target) => `static ${target}`).sort())
  )
    findings.push(`imports: ${values.join(' | ')}`)
  const flat = code(rel, text)
  for (const binding of bindings)
    if (!flat.includes(binding)) findings.push(`not one binding: ${binding}`)
  if (/\bawait\b|\basync\b/.test(flat)) findings.push('the entry awaits')
  return findings
}
const ROUTE_ENTRY_BINDINGS = [
  '{ return listReviewSummaries({ reads: createReviewRouteReads(input) }, filter); }',
  '{ return getReviewDetail(documentReads(input, request.appHome), request.nodeRunId); }',
  '{ return listDocVersionsForReview({ reads: createReviewRouteReads(input) }, nodeRunId); }',
  '{ return getDocVersionDetail(documentReads(input, request.appHome), request.nodeRunId, request.versionId); }',
  '{ return listReviewRounds(documentReads(input, request.appHome), request.nodeRunId); }',
  '{ return setDocumentSelection(createReviewRouteDependencies(input), request); }',
  '{ return addReviewComment({...createReviewRouteDependencies(input),...bodiesAt(input, appHome) }, args); }',
  '{ return updateReviewCommentText(createReviewRouteDependencies(input), request.nodeRunId, request.commentId, request.commentText, request.authority); }',
  '{ return deleteReviewComment(createReviewRouteDependencies(input), request.nodeRunId, request.commentId, request.authority); }',
]
const PROMPT_ENTRY_BINDINGS = [
  '{ return buildReviewPromptContext(createReviewPromptContextDependencies(input), args); }',
]
/** Which production files take a new module statically (value imports); only the entries may, and the store's own chain. */
function staticTakers(files: readonly { rel: string; text: string }[]): string[] {
  const allowed: Readonly<Record<string, readonly string[]>> = {
    [QUERIES]: [ROUTE_ENTRY],
    [COMMENTS]: [ROUTE_ENTRY],
    [PROMPT]: [PROMPT_ENTRY],
    [STORE]: [ROUTE_ENTRY, PROMPT_ENTRY],
    [COUNT]: [],
    [ROUTE_ENTRY]: [],
    [PROMPT_ENTRY]: [],
  }
  const out: string[] = []
  for (const { rel, text } of files)
    for (const site of specifiers(join(SRC, `${rel}.ts`), text))
      if (
        !site.dynamic &&
        !site.typeOnly &&
        site.target in allowed &&
        !allowed[site.target]!.includes(rel)
      )
        out.push(`${rel} -> ${site.target}`)
  return out.sort()
}

const PRODUCTION = walk(SRC).map((abs) => ({ rel: srcPath(abs), text: readFileSync(abs, 'utf8') }))

describe('RFC-686 ① the placement', () => {
  test(
    'each moved or new name is declared once, in its file; review.ts keeps and offers none and nothing takes them from it',
    () => {
      expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
      const declared = new Map<string, string[]>()
      const reexported: string[] = []
      const takenFromReview: string[] = []
      for (const { rel, text } of PRODUCTION) {
        for (const name of declaredNames(rel, text))
          if (MOVED_NAMES.includes(name) || RETIRED_NAMES.includes(name))
            declared.set(name, [...(declared.get(name) ?? []), rel])
        for (const name of reExports(rel, text))
          if (MOVED_NAMES.includes(name) || NO_LONGER_EXPORTED.includes(name))
            reexported.push(`${rel}#${name}`)
        for (const site of specifiers(join(SRC, `${rel}.ts`), text))
          if (site.target === REVIEW)
            for (const name of site.names)
              if (MOVED_NAMES.includes(name) || NO_LONGER_EXPORTED.includes(name) || name === '*')
                takenFromReview.push(`${rel}#${name}`)
      }
      for (const [file, names] of Object.entries(MOVED))
        for (const name of names)
          expect([name, (declared.get(name) ?? []).sort()]).toEqual([
            name,
            [file, ...(UNRELATED[name] ?? [])].sort(),
          ])
      for (const name of RETIRED_NAMES) expect([name, declared.get(name) ?? []]).toEqual([name, []])
      expect(reexported).toEqual([])
      // Only the runtime mechanics' dispatch still loads review.ts (and it names what it takes).
      expect(takenFromReview).toEqual([])
      // RFC-687: review.ts is deleted (no forwarding module); `docVersionRelativePath` moved, private, with the
      // dispatch's document body write to the dispatch store, so nothing offers the three exports it lost.
      expect(existsSync(join(SRC, `${REVIEW}.ts`))).toBe(false)
      const dispatchStore = `${CO}infrastructure/review/reviewDispatchStore`
      const store = read(dispatchStore)
      for (const name of NO_LONGER_EXPORTED)
        expect([name, offeredNames(dispatchStore, store).includes(name)]).toEqual([name, false])
      expect(declaredNames(dispatchStore, store)).toContain('docVersionRelativePath')
      expect(code(dispatchStore, store)).toContain('const bodyPath = docVersionRelativePath(')
    },
    CORPUS_TIMEOUT,
  )

  test('the two adapters: one deferred import each per site, of the entry that binds the use cases to the factories', () => {
    expect(routeAdapterFindings(read(ROUTES))).toEqual([])
    expect(mechanicsFindings(read(MECHANICS))).toEqual([])
    expect(
      entryFindings(
        ROUTE_ENTRY,
        read(ROUTE_ENTRY),
        [QUERIES, COMMENTS, STORE],
        ROUTE_ENTRY_BINDINGS,
      ),
    ).toEqual([])
    expect(
      entryFindings(PROMPT_ENTRY, read(PROMPT_ENTRY), [PROMPT, STORE], PROMPT_ENTRY_BINDINGS),
    ).toEqual([])
  })

  test(
    'no production file takes the new modules statically but the entries (none joins the boot closure)',
    () => {
      expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
      expect(staticTakers(PRODUCTION)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('negative controls: a second declaration, a re-export, a take from review.ts, an adapter or entry drift', () => {
    expect(
      declaredNames(
        'x.ts',
        'export function listReviewRounds() {}\nexport type ReviewCommentAuthz = {}\n',
      ),
    ).toEqual(['listReviewRounds', 'ReviewCommentAuthz'])
    expect(reExports('x.ts', "export { addReviewComment } from './y'")).toEqual([
      'addReviewComment',
    ])
    expect(
      specifiers(
        join(SRC, `${CO}infrastructure/x.ts`),
        "const { getReviewDetail } = await import('./review')",
      ),
    ).toEqual([{ target: REVIEW, dynamic: true, typeOnly: false, names: ['getReviewDetail'] }])
    expect(
      specifiers(join(SRC, `${CO}infrastructure/x.ts`), "const loadAll = () => import('./review')"),
    ).toEqual([{ target: REVIEW, dynamic: true, typeOnly: false, names: ['*'] }])
    expect(offeredNames(REVIEW, 'export function getDocVersion() {}')).toEqual(['getDocVersion'])
    const routes = read(ROUTES)
    const load = "const loadReviewOperations = () => import('./review/reviewRouteEntry')"
    expect(routes).toContain(load)
    // HEAD's load of the whole review.ts, a second deferred load, the entry loaded at boot.
    expect(
      routeAdapterFindings(
        routes.replace(load, "const loadReviewOperations = () => import('./review')"),
      ),
    ).toEqual(
      expect.arrayContaining([
        `deferred ${ROUTE_ENTRY} ×0`,
        'defers review.ts',
        'the reviews load something else',
      ]),
    )
    expect(
      routeAdapterFindings(
        routes.replace(
          'list: async (filter) => await (await loadReviewOperations()).listReviews(review, filter),',
          'list: async (filter) => { const entry = await loadReviewOperations(); await Promise.resolve(); return await entry.listReviews(review, filter) },',
        ),
      ),
    ).toEqual(['list: does not call the entry right after the one load'])
    expect(
      routeAdapterFindings(
        routes.replace(
          load,
          `${load}\nimport { listReviews as eager } from './review/reviewRouteEntry'`,
        ),
      ),
    ).toEqual([`static: ${ROUTE_ENTRY}`])
    // The badge count pulled into the entry's load (the route store would come with it) or loaded statically.
    expect(
      routeAdapterFindings(
        routes.replace(
          "const loadPendingReviewCount = () => import('./review/pendingReviewCount')",
          "import * as pendingCount from './review/pendingReviewCount'\nconst loadPendingReviewCount = async () => pendingCount",
        ),
      ),
    ).toEqual([`deferred ${COUNT} ×0`, `static: ${COUNT}`])
    const mechanics = read(MECHANICS)
    const deferredEntry =
      "const { reviewPromptContext } = await import('./review/reviewPromptContextEntry')"
    expect(mechanics).toContain(deferredEntry)
    // The use case and the factory as two sequential deferred imports (RFC-685 implementation gate N1).
    expect(
      mechanicsFindings(
        mechanics.replace(
          deferredEntry,
          "const { buildReviewPromptContext } = await import('../application/review/reviewPromptContext')\n" +
            "      const { createReviewPromptContextDependencies } = await import('./review/reviewRouteStore')\n" +
            '      const reviewPromptContext = (i: never, a: never) => buildReviewPromptContext(createReviewPromptContextDependencies(i), a)',
        ),
      ),
    ).toEqual([
      'the prompt context is not one deferred import of its entry',
      'the use case or the store is deferred separately',
      'the mechanics wait for something else before the call',
    ])
    expect(
      mechanicsFindings(
        mechanics.replace(deferredEntry, `${deferredEntry}\n      await Promise.resolve()`),
      ),
    ).toEqual(['the mechanics wait for something else before the call'])
    expect(
      mechanicsFindings(
        mechanics.replace(
          deferredEntry,
          "const { buildReviewPromptContext: reviewPromptContext } = await import('./review')",
        ),
      ),
    ).toEqual([
      'the prompt context is not one deferred import of its entry',
      'review.ts is loaded for something besides the dispatch',
      'the mechanics wait for something else before the call',
    ])
    const entry = read(ROUTE_ENTRY)
    expect(
      entryFindings(
        ROUTE_ENTRY,
        entry.replace(
          "} from '../../application/review/reviewQueries'",
          "} from '../../application/review/reviewQueries'\nconst later = () => import('../../application/review/reviewComments')",
        ),
        [QUERIES, COMMENTS, STORE],
        ROUTE_ENTRY_BINDINGS,
      ),
    ).toEqual([
      `imports: static ${COMMENTS} | static ${QUERIES} | deferred ${COMMENTS} | static ${STORE}`,
    ])
    expect(
      entryFindings(
        ROUTE_ENTRY,
        entry
          .replace(
            'return addReviewComment(',
            'return Promise.resolve().then(async () => await addReviewComment(',
          )
          .replace(/(bodiesAt\(input, appHome\) \},\s*args,\s*\))/, '$1)'),
        [QUERIES, COMMENTS, STORE],
        ROUTE_ENTRY_BINDINGS,
      ),
    ).toEqual([`not one binding: ${ROUTE_ENTRY_BINDINGS[6]}`, 'the entry awaits'])
    // A boot-closure file taking the route store or a use case statically.
    expect(
      staticTakers([
        { rel: ROUTES, text: "import { createReviewRouteReads } from './review/reviewRouteStore'" },
        {
          rel: `${CO}application/humanGateBadges`,
          text: "import { listReviewSummaries } from './review/reviewQueries'",
        },
        { rel: COUNT, text: "import { createReviewRouteReads } from './reviewRouteStore'" },
        {
          rel: ROUTES,
          text: "import type { ReviewRouteEntryInput } from './review/reviewRouteEntry'",
        },
      ]),
    ).toEqual([
      `${CO}application/humanGateBadges -> ${QUERIES}`,
      `${ROUTES} -> ${STORE}`,
      `${COUNT} -> ${STORE}`,
    ])
  })
})

describe('RFC-686 ② the layering', () => {
  test('application takes no infrastructure, persistence, statement or transaction primitive', () => {
    for (const rel of APPLICATION) {
      const text = read(rel)
      expect(forbidden(rel, text)).toEqual([])
      expect(statementMarkers(rel, text)).toEqual([])
    }
    // Positive controls: the use cases take their ports, the extracted rows and task-execution's public surface.
    for (const [rel, anchor] of [
      [QUERIES, "from '../ports/reviewRouteOperations'"],
      [QUERIES, "from '../../domain/reviewDocumentRows'"],
      [QUERIES, "from '@/modules/task-execution/public/queries'"],
      [COMMENTS, "from '../ports/reviewRouteOperations'"],
      [COMMENTS, "from '../../domain/reviewCommentAnchor'"],
      [PROMPT, "from '../ports/reviewRouteOperations'"],
      [PORT, "from '../../domain/reviewDocumentRows'"],
      [PORT, "from './reviewNodeMutationLock'"],
      [PORT, "from './reviewDocumentBodies'"],
    ] as const)
      expect([rel, anchor, read(rel).includes(anchor)]).toEqual([rel, anchor, true])
  })

  test('negative controls: an infrastructure import, a row type, a statement, a primitive', () => {
    expect(
      forbidden(QUERIES, "import { tablesOf } from '@/platform/persistence/sessionTables'"),
    ).toEqual([`${QUERIES} -> platform/persistence/sessionTables`])
    expect(
      forbidden(COMMENTS, "import { x } from '../../infrastructure/review/reviewRouteStore'"),
    ).toEqual([`${COMMENTS} -> ${STORE}`])
    expect(
      forbidden(PROMPT, "import { chunkedAll } from '@/platform/persistence/sqlChunk'"),
    ).toEqual([`${PROMPT} -> platform/persistence/sqlChunk`])
    expect(
      statementMarkers(PORT, "type R = PersistenceTables['docVersions']['$inferSelect']"),
    ).toEqual([`${PORT}: PersistenceTables`, `${PORT}: $inferSelect`])
    expect(statementMarkers(COMMENTS, 'await tx.delete(reviewComments).where(x)')).toEqual([
      `${COMMENTS}: .delete(`,
    ])
    expect(
      statementMarkers(COMMENTS, 'await databaseSessionFor(db).transaction(async () => {})'),
    ).toEqual([`${COMMENTS}: databaseSessionFor(`])
    expect(statementMarkers(QUERIES, 'publishCommittedEventsAfterCommit(db, refs)')).toEqual([
      `${QUERIES}: publishCommittedEventsAfterCommit(`,
    ])
  })
})

describe('RFC-686 ③ the statements', () => {
  test('only the infrastructure files hold them; reads on the root, session members on the transaction', () => {
    const store = read(STORE)
    expect(readFindings(store)).toEqual([])
    expect(sessionFindings(store)).toEqual([])
    expect(runnerFindings(store)).toEqual([])
    for (const rel of INFRASTRUCTURE) expect([rel, decisions(rel, read(rel))]).toEqual([rel, []])
    // The badge count: HEAD's one counting statement.
    const pending = code(COUNT, read(COUNT))
    expect(count(pending, '.select({ total: count() })')).toBe(1)
    expect(count(pending, 'await db')).toBe(1)
    // The dependencies: the node-keyed lock port (RFC-685) on the root handle, HEAD's after-commit publication, the body
    // port with the reader the route operations were given (else none: the body read's default reader).
    for (const anchor of [
      'lock: createReviewNodeMutationLock({ db, taskExecutionParticipants: input.taskExecutionParticipants, })',
      'return publishCommittedEventsAfterCommit(db, eventRefs);',
      'bodies: createReviewDocumentBodies({ db: input.db, appHome: input.appHome,...(input.reviewReader === undefined ? {} : { reader: input.reviewReader }), })',
    ])
      expect([anchor, code(STORE, store).includes(anchor)]).toEqual([anchor, true])
  })

  test('negative controls: an async read, a session member on the root, a decision, a split runner', () => {
    const store = read(STORE)
    expect(
      readFindings(
        store.replace('    runDocuments(nodeRunId) {', '    async runDocuments(nodeRunId) {'),
      ),
    ).toEqual(['runDocuments: async'])
    expect(
      readFindings(
        store
          .replace(
            'taskSubjects(taskIds) {\n      return taskExecutionParticipants',
            'taskSubjects(taskIds) {\n      return chunkedAll(taskIds, (ids) => taskExecutionParticipants',
          )
          .replace('.taskSubjectProjection(taskIds)\n', '.taskSubjectProjection(ids))\n'),
      ),
    ).toEqual(['taskSubjects: chunked'])
    expect(
      sessionFindings(
        store.replace(
          'return tx.delete(reviewComments).where(eq(reviewComments.id, commentId))',
          'return db.delete(tablesOf(db).reviewComments).where(eq(reviewComments.id, commentId))',
        ),
      ),
    ).toContain('deleteComment: on the root handle')
    expect(
      sessionFindings(
        store.replace(
          '    deleteComment(commentId) {\n',
          "    deleteComment(commentId) {\n      if (commentId === '') throw new Error('x')\n",
        ),
      ),
    ).toContain('deleteComment: decides')
    expect(decisions(STORE, "throw new NotFoundError('x', 'y')")).toEqual([
      'throw',
      'new NotFoundError',
    ])
    expect(
      runnerFindings(
        store.replace(
          /databaseSessionFor\(input\.db\)\.transaction\(async \(tx\) =>\s*body\(createReviewRouteSession\(tx, input\.taskExecutionParticipants\)\),?\s*\)/,
          'databaseSessionFor(input.db).serializable(run)',
        ),
      ),
    ).toEqual([
      'transaction: not one inline forward',
      'the body is not called once on the session',
      'another primitive',
    ])
  })
})

describe('RFC-686 ④ ⑤ the transaction shape and HEAD order', () => {
  test('one inline callback per write, its locks and refusal inside, the node lock first, the draws in place', () => {
    const comments = read(COMMENTS)
    const queries = read(QUERIES)
    expect(shapeFindings(comments)).toEqual([])
    expect(lockFindings(comments)).toEqual([])
    expect(drawFindings(comments, queries, read(PROMPT))).toEqual([])
    for (const rel of [QUERIES, COMMENTS, PROMPT])
      expect([rel, errorFindings(rel, read(rel))]).toEqual([rel, []])
    expect(readOrderFindings(queries)).toEqual([])
    expect(orderFindings(read(STORE))).toEqual([])
  })

  test('negative controls: a split callback, a lock after the first await, a moved draw, a moved refusal, a reorder', () => {
    const comments = read(COMMENTS)
    const queries = read(QUERIES)
    const prompt = read(PROMPT)
    // The comment lock before the task lock.
    expect(
      shapeFindings(
        comments.replace(
          "    await session.lockTask(dv.taskId)\n    await session.lockComment(commentId)\n    const [current] = await session.currentComment(commentId)\n    if (!current)\n      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)\n    await session.releaseComments([current], now)\n    await session.deleteComment(commentId)",
          "    await session.lockComment(commentId)\n    await session.lockTask(dv.taskId)\n    const [current] = await session.currentComment(commentId)\n    if (!current)\n      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)\n    await session.releaseComments([current], now)\n    await session.deleteComment(commentId)",
        ),
      ),
    ).toEqual([
      'deleteReviewCommentUnlocked: await session.lockTask(dv.taskId) is not next',
      'deleteReviewCommentUnlocked: await session.lockComment(commentId) is not next',
    ])
    // The add's callback split in two transactions.
    expect(
      shapeFindings(
        comments.replace(
          '    const eventRef = await session.appendCommentsChanged({\n      gate: {\n        taskId: dv.taskId,\n        nodeRunId: args.nodeRunId,',
          '    return []\n  })\n  await dependencies.transactions.transaction(async (session) => {\n    const eventRef = await session.appendCommentsChanged({\n      gate: {\n        taskId: dv.taskId,\n        nodeRunId: args.nodeRunId,',
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        'not four transactions',
        'addReviewCommentUnlocked: not one inline transaction callback',
      ]),
    )
    // The edit's 404 thrown after the commit (a ROLLBACK turned into a COMMIT).
    expect(
      shapeFindings(
        comments.replace(
          "    const [current] = await session.currentComment(commentId)\n    if (!current)\n      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)\n    await session.releaseComments([current], now)\n    await session.updateCommentText({",
          '    const [current] = await session.currentComment(commentId)\n    await session.releaseComments([current!], now)\n    await session.updateCommentText({',
        ),
      ),
    ).toEqual([
      'updateReviewCommentTextUnlocked: the refusal is not inside the callback',
      'updateReviewCommentTextUnlocked: read, refuse, release, write are out of order',
    ])
    // The selection's event appended before its write; a task lock added to the add.
    expect(
      shapeFindings(
        comments
          .replace(
            '    await session.updateSelection(args.docVersionId, args.selection)\n    const eventRef = await session.appendSelectionChanged({',
            '    const eventRef = await session.appendSelectionChanged({',
          )
          .replace(
            '    return eventRef === null ? [] : [eventRef]\n  })\n  await dependencies.publishAfterCommit(eventRefs)\n  return { taskId: dvRow.taskId',
            '    await session.updateSelection(args.docVersionId, args.selection)\n    return eventRef === null ? [] : [eventRef]\n  })\n  await dependencies.publishAfterCommit(eventRefs)\n  return { taskId: dvRow.taskId',
          ),
      ),
    ).toEqual(
      expect.arrayContaining([
        'setDocumentSelectionUnlocked: the write and its event are not in order inside the callback',
      ]),
    )
    expect(
      shapeFindings(
        comments.replace(
          '    await session.insertComment({',
          '    await session.lockTask(dv.taskId)\n    await session.insertComment({',
        ),
      ),
    ).toEqual([
      'addReviewCommentUnlocked: await session.insertComment( is not next',
      'addReviewCommentUnlocked: takes a task lock HEAD never took',
    ])
    // A read on the root handle inside the callback.
    expect(
      shapeFindings(
        comments.replace(
          "    const [current] = await session.currentComment(commentId)\n    if (!current)\n      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)\n    await session.releaseComments([current], now)\n    await session.deleteComment(commentId)",
          "    const [current] = await dependencies.reads.comment(commentId)\n    if (!current)\n      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)\n    await session.releaseComments([current], now)\n    await session.deleteComment(commentId)",
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        'deleteReviewCommentUnlocked: the callback reads on the root handle',
      ]),
    )
    // The node lock after an await.
    expect(
      lockFindings(
        comments.replace(
          '  return dependencies.lock.serialize(nodeRunId, () =>\n    deleteReviewCommentUnlocked(',
          '  await Promise.resolve()\n  return dependencies.lock.serialize(nodeRunId, () =>\n    deleteReviewCommentUnlocked(',
        ),
      ),
    ).toEqual(['deleteReviewComment: the node lock is not the use case entry'])
    // The delete's `ulid(now)` drawn before the transaction; an extra clock read in the selection; a draw in a read.
    expect(
      drawFindings(
        comments
          .replace(
            "  const now = Date.now()\n  const eventRefs = await dependencies.transactions.transaction(async (session) => {\n    await session.lockTask(dv.taskId)\n    await session.lockComment(commentId)\n    const [current] = await session.currentComment(commentId)\n    if (!current)\n      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)\n    await session.releaseComments([current], now)\n    await session.deleteComment(commentId)",
            "  const now = Date.now()\n  const deleteRef = `review-comment:delete:${commentId}:${ulid(now)}`\n  const eventRefs = await dependencies.transactions.transaction(async (session) => {\n    await session.lockTask(dv.taskId)\n    await session.lockComment(commentId)\n    const [current] = await session.currentComment(commentId)\n    if (!current)\n      throw new NotFoundError('review-comment-not-found', `review_comment ${commentId} not found`)\n    await session.releaseComments([current], now)\n    await session.deleteComment(commentId)",
          )
          .replace(
            'identity: { operationRef: `review-comment:delete:${commentId}:${ulid(now)}` },',
            'identity: { operationRef: deleteRef },',
          )
          .replace(
            "occurredAt: now,\n      projectionFrames: [\n        {\n          id: -1,\n          type: 'review.selection_changed',",
            "occurredAt: Date.now(),\n      projectionFrames: [\n        {\n          id: -1,\n          type: 'review.selection_changed',",
          ),
        queries.replace(
          "  const isPendingQuery = filter.status === 'pending'",
          "  const startedAt = Date.now()\n  void startedAt\n  const isPendingQuery = filter.status === 'pending'",
        ),
        prompt,
      ),
    ).toEqual([
      'delete (callback): identity: { operationRef: `review-comment:delete:${commentId}:${ulid(now)}` } ×0',
      'selection: Date.now() ×2',
      'listReviewSummaries: draws',
    ])
    // An error code changed; a refusal folded into a helper.
    expect(
      errorFindings(
        COMMENTS,
        comments.replace("'review-doc-decided'", "'review-document-decided'"),
      ),
    ).toEqual([
      'setDocumentSelectionUnlocked: ["new NotFoundError(\'doc-version-not-found\',","new ConflictError(\'review-not-multi-doc\',","new ConflictError(\'review-document-decided\',"]',
    ])
    // getReviewDetail's duplicate definition read merged; the comment texts read one by one.
    expect(
      readOrderFindings(
        queries.replace(
          '  const taskRows = await reads.taskDefinitionContexts(summary.taskId)\n  const taskRow = taskRows[0]',
          '  const taskRow = summaryTask',
        ),
      ),
    ).toEqual([
      "getReviewDetail: not HEAD's two definition-context reads",
      'getReviewDetail: await reads.taskDefinitionContexts(summary.taskId) out of order',
    ])
    expect(
      readOrderFindings(
        queries.replace(
          '    return Promise.all(rows.map((row) => reads.reviewComment(row)))',
          '    const out: ReviewComment[] = []\n    for (const row of rows) out.push(await reads.reviewComment(row))\n    return out',
        ),
      ),
    ).toEqual(['commentsForDocVersion: the comment texts are not one Promise.all in row order'])
    // An unordered read given an ORDER BY; an ordered read losing its tiebreak.
    const store = read(STORE)
    expect(
      orderFindings(
        store.replace(
          'return db.select().from(docVersions).where(eq(docVersions.reviewNodeRunId, nodeRunId))',
          'return db.select().from(docVersions).where(eq(docVersions.reviewNodeRunId, nodeRunId)).orderBy(docVersions.id)',
        ),
      ),
    ).toEqual(['runDocuments: ordered'])
    expect(
      orderFindings(
        store.replace(
          '.orderBy(desc(docVersions.reviewIteration), desc(docVersions.createdAt))',
          '.orderBy(desc(docVersions.reviewIteration))',
        ),
      ),
    ).toEqual(['latestPortDocument: lost its order'])
  })
})

describe('RFC-686 ⑥ RFC-633', () => {
  test('the session writers sit beside their events and nothing adds a facts-changed hint', () => {
    expect(
      signalFindings(
        read(STORE),
        APPLICATION.map((rel) => code(rel, read(rel))),
      ),
    ).toEqual([])
  })

  test('negative controls: a writer that adds a hint; an event appended elsewhere', () => {
    const store = read(STORE)
    expect(
      signalFindings(
        store.replace(
          '      return tx.delete(reviewComments).where(eq(reviewComments.id, commentId))',
          "      collaborationFactsChangedAfterCommit(tx, ['t'])\n      return tx.delete(reviewComments).where(eq(reviewComments.id, commentId))",
        ),
        [],
      ),
    ).toEqual([
      'deleteComment: adds a facts-changed hint HEAD never sent',
      'the store signals facts',
    ])
    expect(
      signalFindings(
        store.replace(
          'return appendReviewSelectionChangedCommittedEvent(tx, event)',
          'return null',
        ),
        ['collaborationFactsChangedAfterCommit(db, [taskId])'],
      ),
    ).toEqual([
      'updateSelection: appendReviewSelectionChangedCommittedEvent is not appended in the session file',
      'an application file signals facts',
    ])
  })
})
