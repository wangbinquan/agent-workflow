// RFC-687 (RFC-294 S15 batch 6c) — the review dispatch lives in collaboration's application; `infrastructure/review.ts`
// is deleted.
//
// HEAD 2dbd602's `infrastructure/review.ts` held only the dispatch after RFC-685 and RFC-686: `dispatchReviewNode` (the
// task-keyed lock, the upstream snapshot read, the three `withTaskExecutionWrite` callbacks, the RFC-333 prepare → park →
// finalise, the two auto-approvals), `pickFreshestReviewRun`, `loadUpstreamPortKind`, the prior round's selections and
// the document version creation — the statements woven into the use case (RFC-294 proposal C10). RFC-687 moves the use
// case to `application/review/reviewDispatch.ts`, the ports to `application/ports/reviewDispatch.ts`, and leaves the
// statements, the document body path and its write in `infrastructure/review/reviewDispatchStore.ts`, loaded through
// one entry (`infrastructure/review/reviewDispatchEntry.ts`). This guard locks:
// ① the placement: `review.ts` is gone (no forwarding module) and nothing takes it; each moved or new name is declared
//    once, in its file; the runtime mechanics keep HEAD's single deferred import (the entry, which binds the use case to
//    the dependency factory statically) and call it right after (RFC-685 implementation gate N1); no production file but
//    the entry takes the use case or the store statically (none joins the boot's static closure);
// ② the layering: the application and port files take no infrastructure / inbound / composition (beyond
//    `required-ports` types), no drizzle, no persistence, content or realtime surface, no row type, no statement, no
//    transaction primitive, and hold no module state;
// ③ the statements: the read members hand back their one HEAD call on the root handle (non-async), the store's two
//    writes are on the root handle, the session's members are one HEAD call each on the transaction (the participants
//    built by getters), the runner forwards inline once per primitive; the infrastructure decides nothing;
// ④ the transaction shape: one snapshot read and three inline `write(async (session) =>` callbacks; the fence opens each
//    callback (with the clock in the empty-source one, without it in the other two), the task lock follows; the stale
//    refresh 409 is built inside the first callback; no callback touches the dependencies;
// ⑤ HEAD's order: the task lock is the use case's entry; prepare → park (no clock) → finalise; the command context built
//    where HEAD built it (the prior round after its rows, the gate open before preparing); the document body written
//    before the version's id and clock; the clock and id draws (count and place); the error construction sites; the
//    result codes and the two auto-approvals verbatim; the one ordered read keeps its order, the others gain none;
// ⑥ RFC-633: the two hints HEAD sent, from the two writers that write — the document version insert on the root handle
//    and the empty-source supersede on the transaction, after its update — and none from application.
// Only production files are read (this guard never walks the test tree). Every source judgement has a negative control on
// altered text. Behaviour: `rfc687-review-dispatch-goldens` replays HEAD's statement streams.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const USE_CASE = `${CO}application/review/reviewDispatch`
const PORT = `${CO}application/ports/reviewDispatch`
const STORE = `${CO}infrastructure/review/reviewDispatchStore`
const ENTRY = `${CO}infrastructure/review/reviewDispatchEntry`
const REVIEW = `${CO}infrastructure/review`
const MECHANICS = `${CO}infrastructure/collaborationRuntimeMechanics`
const PARK = `${CO}infrastructure/clarify/roundStore`
const APPLICATION = [USE_CASE, PORT]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [USE_CASE]: [
    'ReviewRunsPicked',
    'pickFreshestReviewRun',
    'DispatchReviewArgs',
    'DispatchReviewResult',
    'dispatchReviewNode',
    'dispatchReviewNodeUnlocked',
    'CreateDocVersionArgs',
    'createDocVersion',
    'loadPriorRound',
    'loadUpstreamPortKind',
  ],
  [PORT]: [
    'ReviewDispatchReads',
    'ReviewDocumentVersionInsert',
    'ReviewDispatchStore',
    'ReviewSourceSnapshotSession',
    'ReviewDispatchHumanGate',
    'ReviewDispatchSession',
    'ReviewDispatchTransactions',
    'ReviewDocumentFiles',
    'ReviewDispatchDependencies',
  ],
  [STORE]: [
    'createReviewDispatchReads',
    'createReviewDispatchStore',
    'createReviewSourceSnapshotSession',
    'createReviewDispatchSession',
    'createReviewDispatchTransactions',
    'docVersionRelativePath',
    'createReviewDocumentFiles',
    'ReviewDispatchDependencyInput',
    'createReviewDispatchDependencies',
  ],
  [ENTRY]: ['dispatchReviewNodeCommand'],
}
const MOVED_NAMES = Object.values(MOVED).flat()

/** The read port's members (each one HEAD statement or participant call on the root handle). */
const READ_MEMBERS = [
  'taskContexts',
  'run',
  'sourcePort',
  'reviewRuns',
  'consumed',
  'runPortDocuments',
  'priorRunIds',
  'priorRoundDocuments',
  'documents',
  'pendingDocuments',
  'latestVersionIndex',
]
/** The session's members (one HEAD call each on the transaction; the getters build a participant where HEAD did). */
const SESSION_MEMBERS = [
  'fence',
  'humanGate',
  'nodeRunState',
  'nodeRunMint',
  'taskTransition',
  'run',
  'pendingDocumentIds',
  'documentComments',
  'releaseComments',
  'supersedePendingDocuments',
  'recordConsumed',
]
/** HEAD's eleven dispatch result codes (the decisive `ok` carries none). */
const RESULT_CODES = [
  'task-not-found',
  'task-canceled',
  'review-task-not-dispatchable',
  'review-input-source-missing',
  'wrapper-output-boundary-missing',
  'review-upstream-not-done',
  'review-source-port-missing',
  'review-source-resolve-failed',
  'review-decision-material-empty',
  'review-auto-approved',
  'awaiting_review',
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
        /^platform\/persistence(?:\/|$)/.test(target) ||
        /^platform\/websocket(?:\/|$)/.test(target) ||
        /^platform\/content(?:\/|$)/.test(target) ||
        /^platform\/events\/committed\/(?:runtime|committedEventReads)$/.test(target) ||
        target === 'bootstrap/persistenceSchema',
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Persistence row types, statement builders, transaction and content primitives, realtime types (comments removed). */
const STATEMENT_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['PersistenceTables', /\bPersistenceTables\b/],
  ['PersistenceDb', /\bPersistence(?:Db|Tx)\b/],
  ['$inferSelect', /\$infer(?:Select|Insert)\b/],
  ['tablesOf(', /\btablesOf\(/],
  ['.select(', /\b(?:db|tx|transaction)\.select(?:Distinct)?\(/],
  ['.update(', /\b(?:db|tx|transaction)\.update\(/],
  ['.insert(', /\b(?:db|tx|transaction)\.insert\(/],
  ['.delete(', /\b(?:db|tx|transaction)\.delete\(/],
  ['insertOne(', /\binsertOne\(/],
  ['databaseSessionFor(', /\bdatabaseSessionFor\(/],
  ['withTaskExecutionWrite(', /\bwithTaskExecutionWrite\(/],
  ['fenceTaskWrite(', /\bfenceTaskWrite\(/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
  ['taskExecutionParticipants', /\btaskExecutionParticipants\b/],
  ['releaseContentRowsInTx(', /\breleaseContentRowsInTx\(/],
  ['contentRowColumns(', /\bcontentRowColumns\(/],
  ['reviewBodyPath(', /\breviewBodyPath\(/],
  ['writeLegacyReviewBody(', /\bwriteLegacyReviewBody\(/],
  ['selectPortArtifactReader(', /\bselectPortArtifactReader\(/],
  ['createCollaborationCommandContext(', /\bcreateCollaborationCommandContext\(/],
  ['parkPreparedHumanGate(', /\bparkPreparedHumanGate\(/],
  ['withTaskReviewMutationLock(', /\bwithTaskReviewMutationLock\(/],
  ['collaborationFactsChangedAfterCommit(', /\bcollaborationFactsChangedAfterCommit\(/],
  ['RealtimeTopicFamily', /\bRealtimeTopicFamily\b/],
]
function statementMarkers(rel: string, text: string): string[] {
  const stripped = code(rel, text)
  return STATEMENT_MARKERS.flatMap(([marker, pattern]) =>
    pattern.test(stripped) ? [`${rel}: ${marker}`] : [],
  )
}
/** Module-level state: a top-level `let`, or a mutable container held at the top. */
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

/** A factory's member, or an empty stand-in when it is not there. */
const member = (members: ReturnType<typeof factoryMembers>, name: string) =>
  members.get(name) ?? { async: false, body: '', returns: '' }
/** What a member hands back, without the printer's statement end. */
const handsBack = (members: ReturnType<typeof factoryMembers>, name: string) =>
  member(members, name).returns.replace(/;\s*$/, '')

/** The inline callbacks a function hands to `dependencies.transactions.<member>(…)`, in source order (code, no comments). */
function runnerCallbacks(rel: string, text: string, fnName: string, runner: string): string[] {
  const sf = parse(rel, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === fnName,
  )
  const out: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === runner &&
      node.expression.expression.getText(sf) === 'dependencies.transactions'
    ) {
      const callback = node.arguments[0]
      out.push(
        callback !== undefined && ts.isArrowFunction(callback)
          ? code(`${rel}#cb`, callback.getText(sf))
          : '<not an inline callback>',
      )
    }
    ts.forEachChild(node, visit)
  }
  if (fn?.body !== undefined) visit(fn.body)
  return out
}
/** The `await` statements of a callback, in order (each up to its first `(`). */
const awaits = (callback: string): string[] =>
  (callback.match(/await [\w.]+(?:\(\))?(?:\.\w+)?\(/g) ?? []).map((site) => site)

/** The runtime mechanics: one deferred import of the entry, called right after it, with HEAD's dependency input. */
const MECHANICS_HEAD =
  "async dispatchReviewNode(input) { const { dispatchReviewNodeCommand } = await import('./review/reviewDispatchEntry'); return dispatchReviewNodeCommand({ taskExecutionParticipants: dependencies.taskExecutionParticipants, db, upstreamAgents: dependencies.upstreamAgents, taskRolePolicy: dependencies.taskRolePolicy, taskLock: dependencies.taskLock, historyRestrictions: dependencies.historyRestrictions, content: dependencies.content, appHome: input.appHome, reviewArtifacts: dependencies.reviewArtifacts, portArtifactReader: dependencies.portArtifactReaderFor(input.appHome), }, input); },"
function adapterFindings(text: string): string[] {
  const findings: string[] = []
  const sites = specifiers(join(SRC, `${MECHANICS}.ts`), text)
  const deferred = sites
    .filter((site) => site.dynamic)
    .map((site) => `${site.target}#${site.names.join(',')}`)
  if (deferred.filter((site) => site === `${ENTRY}#dispatchReviewNodeCommand`).length !== 1)
    findings.push('the dispatch is not one deferred import of its entry')
  if (deferred.some((site) => [USE_CASE, STORE, REVIEW].some((t) => site.startsWith(`${t}#`))))
    findings.push('the use case, the store or review.ts is deferred')
  for (const site of sites)
    if (!site.dynamic && !site.typeOnly && [USE_CASE, STORE, ENTRY, REVIEW].includes(site.target))
      findings.push(`static: ${site.target}`)
  if (!code(MECHANICS, text).includes(MECHANICS_HEAD))
    findings.push('the mechanics do something else around the call')
  return findings
}
/** The entry: the use case and the store taken statically, one synchronous binding, no await. */
const ENTRY_BINDING =
  '{ return dispatchReviewNode(createReviewDispatchDependencies(input), args); }'
function entryFindings(text: string): string[] {
  const findings: string[] = []
  const values = specifiers(join(SRC, `${ENTRY}.ts`), text)
    .filter((site) => !site.typeOnly)
    .map((site) => `${site.dynamic ? 'deferred' : 'static'} ${site.target}`)
    .sort()
  if (JSON.stringify(values) !== JSON.stringify([`static ${USE_CASE}`, `static ${STORE}`].sort()))
    findings.push(`imports: ${values.join(' | ')}`)
  const flatCode = code(ENTRY, text)
  if (count(flatCode, ENTRY_BINDING) !== 1) findings.push('not the one binding')
  if (/\bawait\b|\basync\b/.test(flatCode)) findings.push('the entry awaits')
  return findings
}
/** Which production files take a new module statically (value imports): only the entry takes the use case and store. */
function staticTakers(files: readonly { rel: string; text: string }[]): string[] {
  const allowed: Readonly<Record<string, readonly string[]>> = {
    [USE_CASE]: [ENTRY],
    [STORE]: [ENTRY],
    [ENTRY]: [],
    [PORT]: [],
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

/** The read port: exactly its members, each non-async, on the root handle, handing back its one call. */
function readFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createReviewDispatchReads')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...READ_MEMBERS].sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, read] of members) {
    if (read.async) findings.push(`${name}: async`)
    if (/\btx\b/.test(read.body)) findings.push(`${name}: on a transaction`)
    if (read.returns === '') findings.push(`${name}: hands nothing back`)
    if (/\bif \(|\bfor \(|\bthrow\b|\.then\(/.test(read.body)) findings.push(`${name}: decides`)
    // HEAD ordered one read only (the newest version index); none gains an order or a limit.
    if (name !== 'latestVersionIndex' && /\.orderBy\(|\.limit\(/.test(read.body))
      findings.push(`${name}: ordered`)
  }
  if (
    !member(members, 'latestVersionIndex').body.includes(
      '.orderBy(desc(docVersions.versionIndex)).limit(1)',
    )
  )
    findings.push('latestVersionIndex: lost its order')
  return findings
}
/** The store: the mint operations and the document version insert (with its hint after it), on the root handle. */
function storeFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createReviewDispatchStore')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify(['insertDocumentVersion', 'mintNodeRun']))
    findings.push(`members: ${names.join(', ')}`)
  if (
    handsBack(members, 'mintNodeRun') !==
    'taskExecutionParticipants.createHumanGateNodeRunMintOperations(db).mint(request)'
  )
    findings.push('mintNodeRun: not the mint operations on the root handle')
  const insert = member(members, 'insertDocumentVersion')
  const written = insert.body.indexOf('await insertOne(db, docVersions, {')
  const hinted = insert.body.indexOf('collaborationFactsChangedAfterCommit(db, [row.taskId]);')
  if (!insert.async || written < 0 || hinted < written)
    findings.push('insertDocumentVersion: not the insert then its hint on the root handle')
  if (/\btx\b/.test(insert.body)) findings.push('insertDocumentVersion: on a transaction')
  return findings
}
/** The session: exactly its members, each on the transaction, one HEAD call each; the supersede hints after its update. */
function sessionFindings(text: string): string[] {
  const members = factoryMembers(STORE, text, 'createReviewDispatchSession')
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...SESSION_MEMBERS].sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, call] of members) {
    if (/\bdb\b/.test(call.body)) findings.push(`${name}: on the root handle`)
    if (/\bif \(|\bfor \(|\bthrow\b|\.then\(/.test(call.body)) findings.push(`${name}: decides`)
    if (name !== 'supersedePendingDocuments' && call.async) findings.push(`${name}: async`)
  }
  for (const [getter, factory] of [
    ['humanGate', 'createHumanGatePersistenceParticipantInTx'],
    ['nodeRunState', 'createHumanGateNodeRunStateParticipantInTx'],
    ['nodeRunMint', 'createHumanGateNodeRunMintParticipantInTx'],
    ['taskTransition', 'createHumanGateTaskTransitionParticipantInTx'],
  ] as const)
    if (handsBack(members, getter) !== `participants.${factory}(tx)`)
      findings.push(`${getter}: not the participant built on the transaction`)
  if (handsBack(members, 'fence') !== 'fenceTaskWrite(tx, input)')
    findings.push('fence: not the owner fence on the transaction')
  const supersede = member(members, 'supersedePendingDocuments')
  const deleted = supersede.body.indexOf('await tx.delete(reviewComments)')
  const updated = supersede.body.indexOf('await tx.update(docVersions)')
  const hinted = supersede.body.indexOf('collaborationFactsChangedAfterCommit(tx, [taskId]);')
  if (!supersede.async || !(deleted >= 0 && updated > deleted && hinted > updated))
    findings.push('supersedePendingDocuments: not the delete, the update, then its hint')
  return findings
}
/** The runner: two members, each forwarding inline once to HEAD's primitive and opening its session there. */
function runnerFindings(text: string): string[] {
  const body = functionBody(STORE, text, 'createReviewDispatchTransactions')
  const findings: string[] = []
  if (
    count(
      body,
      'databaseSessionFor(db).snapshotRead(async (tx) => body(createReviewSourceSnapshotSession(tx, taskExecutionParticipants)))',
    ) !== 1
  )
    findings.push('snapshotRead: not one inline forward')
  if (
    count(
      body,
      'withTaskExecutionWrite(db, async (tx) => body(createReviewDispatchSession(tx, taskExecutionParticipants)))',
    ) !== 1
  )
    findings.push('write: not one inline forward')
  if (/\.transaction\(|\.serializable\(|Aggregate|withTaskExecutionSerializable/.test(body))
    findings.push('another primitive')
  return findings
}
/** The dependencies: HEAD's lock, park, artifact read, command context input and document body write. */
const COMMAND_CONTEXT =
  'commandContext: () => createCollaborationCommandContext({ taskExecutionParticipants: input.taskExecutionParticipants, db: input.db, taskRolePolicy: input.taskRolePolicy, taskLock: input.taskLock, historyRestrictions: input.historyRestrictions, content: input.content, appHome: input.appHome, reviewArtifacts: input.reviewArtifacts, }),'
function dependencyFindings(text: string): string[] {
  const findings: string[] = []
  const body = functionBody(STORE, text, 'createReviewDispatchDependencies')
  for (const anchor of [
    'lock: createTaskReviewMutationLock(),',
    'park: createHumanGateParkPort(input),',
    'readArtifacts(request) { return selectPortArtifactReader(input.portArtifactReader).read(request); },',
    'reviewArtifactsSelected: input.reviewArtifacts !== undefined,',
    COMMAND_CONTEXT,
  ])
    if (count(body, anchor) !== 1) findings.push(`missing: ${anchor.slice(0, 48)}`)
  const whole = code(STORE, text)
  if (count(whole, 'createCollaborationCommandContext(') !== 1)
    findings.push('not one command context factory')
  if (count(whole, 'parkPreparedHumanGate(') !== 0) findings.push('a park of its own')
  const files = functionBody(STORE, text, 'createReviewDocumentFiles')
  const path = files.indexOf('const bodyPath = docVersionRelativePath(')
  const write = files.indexOf('writeLegacyReviewBody(appHome, bodyPath, input.body);')
  const back = files.indexOf('return bodyPath;')
  if (!(path >= 0 && write > path && back > write))
    findings.push('the body write is not the path, the write, the path back')
  return findings
}

/** The use case's transaction shape: one snapshot read, three inline write callbacks opened by the fence then the lock. */
const FENCE_WITH_CLOCK =
  'await session.fence({ taskId, context: executionContext, now: decidedAt })'
const FENCE = 'await session.fence({ taskId, context: executionContext })'
function shapeFindings(text: string): string[] {
  const findings: string[] = []
  const snapshots = runnerCallbacks(USE_CASE, text, 'dispatchReviewNodeUnlocked', 'snapshotRead')
  const writes = runnerCallbacks(USE_CASE, text, 'dispatchReviewNodeUnlocked', 'write')
  if (snapshots.length !== 1) findings.push(`snapshot reads ×${snapshots.length}`)
  if (writes.length !== 3) findings.push(`write callbacks ×${writes.length}`)
  const whole = code(USE_CASE, text)
  if (count(whole, 'dependencies.transactions.') !== 4) findings.push('a runner call outside')
  for (const callback of [...snapshots, ...writes]) {
    if (callback === '<not an inline callback>') findings.push('a callback is not inline')
    if (/\bdependencies\b/.test(callback)) findings.push('a callback touches the dependencies')
  }
  const snapshot = snapshots[0] ?? ''
  if (
    !(
      snapshot.indexOf('await session.current(') >= 0 &&
      snapshot.indexOf('await session.run(selectedSource.id)') >
        snapshot.indexOf('await session.current(')
    )
  )
    findings.push('the snapshot read is not the selection then the run')
  const [t2 = '', t3 = '', t4 = ''] = writes
  const opening = (callback: string) => awaits(callback).slice(0, 2)
  if (
    JSON.stringify(opening(t2)) !==
    JSON.stringify(['await session.fence(', 'await session.humanGate().lockTask('])
  )
    findings.push(`the empty-source callback opens with ${opening(t2).join(', ')}`)
  if (
    JSON.stringify(opening(t3)) !==
    JSON.stringify(['await session.fence(', 'await session.humanGate().lockTask('])
  )
    findings.push(`the compatibility park opens with ${opening(t3).join(', ')}`)
  if (
    JSON.stringify(opening(t4)) !==
    JSON.stringify(['await session.fence(', 'await taskHumanGate.lockTask('])
  )
    findings.push(`the in-place approval opens with ${opening(t4).join(', ')}`)
  if (!t2.startsWith(`async (session) => { ${FENCE_WITH_CLOCK};`))
    findings.push('the empty-source fence does not take the clock first')
  for (const [label, callback] of [
    ['compatibility park', t3],
    ['in-place approval', t4],
  ] as const)
    if (!callback.startsWith(`async (session) => { ${FENCE};`))
      findings.push(`the ${label} fence is not HEAD's (no clock)`)
  if (
    count(t2, "throw new ConflictError('review-refresh-stale',") !== 1 ||
    count(whole, "new ConflictError('review-refresh-stale',") !== 1
  )
    findings.push('the stale refresh is not refused inside the empty-source callback')
  return findings
}
/** The task lock is the use case's entry (requested in the call, before any await). */
function lockFindings(text: string): string[] {
  return functionBody(USE_CASE, text, 'dispatchReviewNode').includes(
    '{ return dependencies.lock.serialize(args.taskId, () => dispatchReviewNodeUnlocked(dependencies, args)); }',
  )
    ? []
    : ['the task lock is not the use case entry']
}
/** HEAD's order: the gate open, the command context builds, the document version's file before its draws. */
const PARK_CALL =
  'await dependencies.park.park({ prepared: prepared.prepared,...(executionContext === undefined ? {} : { executionContext }), });'
function orderFindings(text: string): string[] {
  const findings: string[] = []
  const dispatch = functionBody(USE_CASE, text, 'dispatchReviewNodeUnlocked')
  const steps = [
    'const collaboration = dependencies.commandContext();',
    'const prepared = await prepareReviewGateOpen(collaboration, {',
    PARK_CALL,
    'await finalizeCommittedHumanGate(collaboration, {',
    'await dependencies.reads.documents(prepared.documentIds)',
    "throw new Error('review-open-committed-document-projection-missing');",
  ]
  let at = -1
  for (const step of steps) {
    const next = dispatch.indexOf(step)
    if (next <= at || count(dispatch, step) !== 1) findings.push(`gate open: ${step.slice(0, 40)}`)
    at = Math.max(at, next)
  }
  if (count(dispatch, 'dependencies.commandContext()') !== 1)
    findings.push('the gate open builds the command context more than once')
  const prior = functionBody(USE_CASE, text, 'loadPriorRound')
  const guard = prior.indexOf('if (rows.length === 0) return { members: [], nextGeneration: 1 };')
  const built = prior.indexOf('const collaboration = dependencies.commandContext();')
  if (!(guard >= 0 && built > guard) || count(prior, 'dependencies.commandContext()') !== 1)
    findings.push('the prior round does not build the command context once, after its rows')
  if (count(code(USE_CASE, text), 'dependencies.commandContext()') !== 2)
    findings.push('the command context is built somewhere else')
  const create = functionBody(USE_CASE, text, 'createDocVersion')
  let previous = -1
  for (const step of [
    'await dependencies.reads.latestVersionIndex({',
    'const bodyPath = dependencies.files.write({',
    'const id = ulid();',
    'const now = Date.now();',
    'await dependencies.store.insertDocumentVersion({',
  ]) {
    const next = create.indexOf(step)
    if (next <= previous) findings.push(`document version: ${step.slice(0, 40)} out of order`)
    previous = Math.max(previous, next)
  }
  return findings
}
/** The clock and id draws: count and place. */
function drawFindings(text: string): string[] {
  const findings: string[] = []
  const dispatch = functionBody(USE_CASE, text, 'dispatchReviewNodeUnlocked')
  const expectCount = (body: string, marker: string, n: number, where: string) => {
    if (count(body, marker) !== n) findings.push(`${where}: ${marker} ×${count(body, marker)}`)
  }
  expectCount(dispatch, 'Date.now()', 3, 'dispatch')
  expectCount(dispatch, 'const decidedAt = Date.now();', 2, 'dispatch')
  expectCount(dispatch, 'startedAt: reuse.startedAt ?? Date.now(),', 1, 'dispatch')
  expectCount(dispatch, 'ulid(', 0, 'dispatch')
  const writes = runnerCallbacks(USE_CASE, text, 'dispatchReviewNodeUnlocked', 'write')
  expectCount(writes[1] ?? '', 'Date.now()', 1, 'compatibility park callback')
  expectCount((writes[0] ?? '') + (writes[2] ?? ''), 'Date.now()', 0, 'approval callbacks')
  const create = functionBody(USE_CASE, text, 'createDocVersion')
  expectCount(create, 'ulid(', 1, 'document version')
  expectCount(create, 'Date.now()', 1, 'document version')
  for (const name of [
    'dispatchReviewNode',
    'pickFreshestReviewRun',
    'loadPriorRound',
    'loadUpstreamPortKind',
  ])
    if (/Date\.now\(\)|\bulid\(|performance\.now\(\)/.test(functionBody(USE_CASE, text, name)))
      findings.push(`${name}: draws`)
  return findings
}
/** The error construction sites per function, HEAD's result codes and the two auto-approvals verbatim. */
function outcomeFindings(text: string): string[] {
  const findings: string[] = []
  const sites: Readonly<Record<string, readonly string[]>> = {
    dispatchReviewNode: [],
    dispatchReviewNodeUnlocked: ["new ConflictError('review-refresh-stale',", 'new Error('],
    createDocVersion: [],
    loadPriorRound: [],
    pickFreshestReviewRun: [],
    loadUpstreamPortKind: [],
  }
  for (const [name, expected] of Object.entries(sites)) {
    const actual = errorSites(functionBody(USE_CASE, text, name))
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      findings.push(`${name}: ${JSON.stringify(actual)}`)
  }
  const dispatch = functionBody(USE_CASE, text, 'dispatchReviewNodeUnlocked')
  const messages = [...dispatch.matchAll(/message: '([^']*)'/g)].map((match) => match[1]!)
  const distinct = [...new Set(messages.filter((message) => message !== ''))].sort()
  if (JSON.stringify(distinct) !== JSON.stringify([...RESULT_CODES].sort()))
    findings.push(`result codes: ${distinct.join(', ')}`)
  if (messages.length !== 16) findings.push(`result sites ×${messages.length}`)
  for (const [marker, n] of [
    ["auto: 'empty-list',", 2],
    ['[rfc202/review-auto-approved]', 2],
    ["const acceptedKind = itemsInline ? 'list<markdown>' : 'list<path<md>>';", 2],
    ["event: { kind: 'approve-review' }", 2],
    ["message: 'review-decision-material-empty',", 2],
  ] as const)
    if (count(dispatch, marker) !== n) findings.push(`${marker} ×${count(dispatch, marker)}`)
  return findings
}
/** RFC-633: the two hints HEAD sent, from the two writers, and none from application. */
function signalFindings(store: string, application: readonly string[]): string[] {
  const findings: string[] = []
  if (count(code(STORE, store), 'collaborationFactsChangedAfterCommit(') !== 2)
    findings.push('not two hints in the store')
  for (const text of application)
    if (/collaborationFactsChangedAfterCommit/.test(text))
      findings.push('an application file hints')
  return findings
}

const PRODUCTION = walk(SRC).map((abs) => ({ rel: srcPath(abs), text: readFileSync(abs, 'utf8') }))

describe('RFC-687 ① the placement', () => {
  test(
    'review.ts is gone and nothing takes it; each moved or new name is declared once, in its file',
    () => {
      expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
      expect(existsSync(join(SRC, `${REVIEW}.ts`))).toBe(false)
      const declared = new Map<string, string[]>()
      const takenFromReview: string[] = []
      const reexported: string[] = []
      for (const { rel, text } of PRODUCTION) {
        for (const name of declaredNames(rel, text))
          if (MOVED_NAMES.includes(name)) declared.set(name, [...(declared.get(name) ?? []), rel])
        for (const name of reExports(rel, text))
          if (MOVED_NAMES.includes(name)) reexported.push(`${rel}#${name}`)
        for (const site of specifiers(join(SRC, `${rel}.ts`), text))
          if (site.target === REVIEW) takenFromReview.push(`${rel}#${site.names.join(',')}`)
      }
      for (const [file, names] of Object.entries(MOVED))
        for (const name of names)
          expect([name, (declared.get(name) ?? []).sort()]).toEqual([name, [file]])
      expect(reexported).toEqual([])
      expect(takenFromReview).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('the runtime mechanics: one deferred import, of the entry that binds the use case to the factory', () => {
    expect(adapterFindings(read(MECHANICS))).toEqual([])
    expect(entryFindings(read(ENTRY))).toEqual([])
  })

  test(
    'no production file takes the use case or the store statically but the entry (none joins the boot closure)',
    () => {
      expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
      expect(staticTakers(PRODUCTION)).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('negative controls: a second declaration, a take from review.ts, an adapter or entry drift, a static taker', () => {
    expect(declaredNames('x.ts', 'export function loadPriorRound() {}')).toEqual(['loadPriorRound'])
    expect(
      specifiers(
        join(SRC, `${CO}infrastructure/x.ts`),
        "const { dispatchReviewNode } = await import('./review')",
      ),
    ).toEqual([{ target: REVIEW, dynamic: true, typeOnly: false, names: ['dispatchReviewNode'] }])
    const mechanics = read(MECHANICS)
    const load =
      "const { dispatchReviewNodeCommand } = await import('./review/reviewDispatchEntry')"
    expect(mechanics).toContain(load)
    // HEAD's load of review.ts; the use case and the factory as two deferred imports; a wait before the call.
    expect(
      adapterFindings(
        mechanics.replace(
          load,
          "const { dispatchReviewNode: dispatchReviewNodeCommand } = await import('./review')",
        ),
      ),
    ).toEqual([
      'the dispatch is not one deferred import of its entry',
      'the use case, the store or review.ts is deferred',
      'the mechanics do something else around the call',
    ])
    expect(
      adapterFindings(
        mechanics.replace(
          load,
          "const { dispatchReviewNode } = await import('../application/review/reviewDispatch')\n" +
            "      const { createReviewDispatchDependencies } = await import('./review/reviewDispatchStore')\n" +
            '      const dispatchReviewNodeCommand = (i: never, a: never) => dispatchReviewNode(createReviewDispatchDependencies(i), a)',
        ),
      ),
    ).toEqual([
      'the dispatch is not one deferred import of its entry',
      'the use case, the store or review.ts is deferred',
      'the mechanics do something else around the call',
    ])
    expect(
      adapterFindings(mechanics.replace(load, `${load}\n      await Promise.resolve()`)),
    ).toEqual(['the mechanics do something else around the call'])
    expect(
      adapterFindings(
        `import { dispatchReviewNodeCommand as eager } from './review/reviewDispatchEntry'\n${mechanics}`,
      ),
    ).toEqual([`static: ${ENTRY}`])
    const entry = read(ENTRY)
    expect(
      entryFindings(
        entry.replace(
          'return dispatchReviewNode(createReviewDispatchDependencies(input), args)',
          'return Promise.resolve().then(async () => await dispatchReviewNode(createReviewDispatchDependencies(input), args))',
        ),
      ),
    ).toEqual(['not the one binding', 'the entry awaits'])
    expect(
      entryFindings(
        entry.replace(
          "} from '../../application/review/reviewDispatch'",
          "} from '../../application/review/reviewDispatch'\nconst later = () => import('./reviewDispatchStore')",
        ),
      ),
    ).toEqual([`imports: deferred ${STORE} | static ${USE_CASE} | static ${STORE}`])
    expect(
      staticTakers([
        {
          rel: `${CO}infrastructure/probe`,
          text: "import { dispatchReviewNode } from '../application/review/reviewDispatch'",
        },
      ]),
    ).toEqual([`${CO}infrastructure/probe -> ${USE_CASE}`])
  })
})

describe('RFC-687 ② the layering', () => {
  test('application and port take no infrastructure, persistence, content, statement or primitive, and hold no state', () => {
    for (const rel of APPLICATION) {
      expect([rel, forbidden(rel, read(rel))]).toEqual([rel, []])
      expect(statementMarkers(rel, read(rel))).toEqual([])
      expect([rel, moduleState(rel, read(rel))]).toEqual([rel, []])
    }
  })

  test('negative controls: an infrastructure, persistence or content import, a statement, a primitive, module state', () => {
    expect(
      forbidden(
        USE_CASE,
        `${read(USE_CASE)}\nimport { reviewBodyPath } from '@/platform/content/locations/review'`,
      ),
    ).toEqual([`${USE_CASE} -> platform/content/locations/review`])
    expect(
      forbidden(
        PORT,
        `${read(PORT)}\nimport type { PersistenceTables } from '@/platform/persistence/sessionTables'`,
      ),
    ).toEqual([`${PORT} -> platform/persistence/sessionTables`])
    expect(
      forbidden(
        USE_CASE,
        `${read(USE_CASE)}\nimport { createReviewDispatchReads } from '../../infrastructure/review/reviewDispatchStore'`,
      ),
    ).toEqual([`${USE_CASE} -> ${STORE}`])
    expect(
      statementMarkers(
        USE_CASE,
        `${read(USE_CASE)}\nconst x = (input: { portArtifactReader: never }) => selectPortArtifactReader(input.portArtifactReader)\nconst y = (db: never) => withTaskExecutionWrite(db, async () => 1)\nconst z = (t: PersistenceTables) => t`,
      ),
    ).toEqual([
      `${USE_CASE}: PersistenceTables`,
      `${USE_CASE}: withTaskExecutionWrite(`,
      `${USE_CASE}: selectPortArtifactReader(`,
    ])
    expect(
      moduleState(USE_CASE, `${read(USE_CASE)}\nlet cached = 0\nconst seen = new Map()`),
    ).toEqual(['let cached', 'state seen'])
  })
})

describe('RFC-687 ③ the statements live in the store', () => {
  test('reads hand back their call on the root handle; the store writes there; the session members are one call each', () => {
    const store = read(STORE)
    expect(readFindings(store)).toEqual([])
    expect(storeFindings(store)).toEqual([])
    expect(sessionFindings(store)).toEqual([])
    expect(runnerFindings(store)).toEqual([])
    expect(dependencyFindings(store)).toEqual([])
    expect(decisions(STORE, store)).toEqual([])
    expect(decisions(ENTRY, read(ENTRY))).toEqual([])
    // The park is RFC-684's one implementation: it forwards a clock only when given (the dispatch gives none).
    expect(code(PARK, read(PARK))).toContain(
      '...(request.now === undefined ? {} : { now: request.now }),',
    )
  })

  test('negative controls: a read on a transaction or gaining an order, a member on the root handle, a hint moved, a second primitive, a decision', () => {
    const store = read(STORE)
    expect(
      readFindings(
        store.replace(
          '.where(inArray(docVersions.id, [...ids]))',
          '.where(inArray(docVersions.id, [...ids]))\n        .orderBy(docVersions.itemIndex)',
        ),
      ),
    ).toEqual(['documents: ordered'])
    expect(
      readFindings(
        store.replace('.orderBy(desc(docVersions.versionIndex))\n        .limit(1)', '.limit(1)'),
      ),
    ).toEqual(['latestVersionIndex: lost its order'])
    expect(
      storeFindings(
        store.replace(
          '      // RFC-633 §2.3: gate-round document version writes announce their task after commit.\n      collaborationFactsChangedAfterCommit(db, [row.taskId])\n',
          '',
        ),
      ),
    ).toEqual(['insertDocumentVersion: not the insert then its hint on the root handle'])
    expect(
      sessionFindings(
        store.replace(
          'return participants.createHumanGateNodeRunStateParticipantInTx(tx)',
          'return participants.createHumanGateNodeRunStateParticipantInTx(tx as never as typeof db)',
        ),
      ),
    ).toEqual(expect.arrayContaining(['nodeRunState: on the root handle']))
    expect(
      sessionFindings(
        store.replace(
          '      // RFC-633 §2.3: the empty-source refresh retires the pending round without a\n      // committed event; announced once this transaction commits.\n      collaborationFactsChangedAfterCommit(tx, [taskId])\n',
          '',
        ),
      ),
    ).toEqual(['supersedePendingDocuments: not the delete, the update, then its hint'])
    expect(
      runnerFindings(
        store.replace(
          'withTaskExecutionWrite(db, async (tx) =>',
          'databaseSessionFor(db).transaction(async (tx) =>',
        ),
      ),
    ).toEqual(['write: not one inline forward', 'another primitive'])
    expect(
      dependencyFindings(
        store.replace(
          'park: createHumanGateParkPort(input),',
          'park: { park: async () => undefined },',
        ),
      ),
    ).toEqual(['missing: park: createHumanGateParkPort(input),'])
    expect(
      dependencyFindings(
        store.replace(
          '      writeLegacyReviewBody(appHome, bodyPath, input.body)\n      return bodyPath',
          '      return bodyPath',
        ),
      ),
    ).toEqual(['the body write is not the path, the write, the path back'])
    expect(decisions(STORE, `${store}\nexport function no() { throw new Error('x') }`)).toEqual([
      'throw',
      'new Error',
    ])
  })
})

describe('RFC-687 ④ the transaction shape and ⑤ HEAD’s order', () => {
  test('one snapshot read and three inline write callbacks, fenced and locked as HEAD; the 409 inside the first', () => {
    const text = read(USE_CASE)
    expect(shapeFindings(text)).toEqual([])
    expect(lockFindings(text)).toEqual([])
    expect(orderFindings(text)).toEqual([])
    expect(drawFindings(text)).toEqual([])
    expect(outcomeFindings(text)).toEqual([])
    expect(signalFindings(read(STORE), APPLICATION.map(read))).toEqual([])
  })

  test('negative controls: the 409 after the commit, the fence clock moved, a callback reading the dependencies, the lock after an await', () => {
    const text = read(USE_CASE)
    // The stale refresh refused after the transaction (as a result check), not inside it.
    const refusal =
      "            throw new ConflictError(\n              'review-refresh-stale',\n              `review ${reuse.id} changed before empty-source refresh`,\n            )\n"
    expect(text).toContain(refusal)
    expect(shapeFindings(text.replace(refusal, '            return\n'))).toEqual(
      expect.arrayContaining(['the stale refresh is not refused inside the empty-source callback']),
    )
    expect(
      shapeFindings(
        text.replace(
          'await session.fence({ taskId, context: executionContext, now: decidedAt })',
          'await session.fence({ taskId, context: executionContext })',
        ),
      ),
    ).toEqual(['the empty-source fence does not take the clock first'])
    expect(
      shapeFindings(
        text.replace(
          '      await session.fence({ taskId, context: executionContext })\n      await session.humanGate().lockTask(taskId)',
          '      await session.fence({ taskId, context: executionContext, now: Date.now() })\n      await session.humanGate().lockTask(taskId)',
        ),
      ),
    ).toEqual(["the compatibility park fence is not HEAD's (no clock)"])
    expect(
      shapeFindings(
        text.replace(
          '          const current = await session.run(reuse.id)',
          '          const current = await dependencies.reads.run(reuse.id)',
        ),
      ),
    ).toEqual(['a callback touches the dependencies'])
    expect(
      shapeFindings(
        text.replace(
          '        await session.humanGate().lockTask(taskId)\n        if (refreshAwaitingReview) {',
          '        if (refreshAwaitingReview) {',
        ),
      ),
    ).toEqual(['the empty-source callback opens with await session.fence(, await session.run('])
    expect(
      lockFindings(
        text.replace(
          'return dependencies.lock.serialize(args.taskId, () =>',
          'return Promise.resolve().then(() => dependencies.lock.serialize(args.taskId, () =>',
        ),
      ),
    ).toEqual(['the task lock is not the use case entry'])
  })

  test('negative controls: the gate open reordered, a park given a clock, a command context built once more or less, the file after the draws', () => {
    const text = read(USE_CASE)
    expect(
      orderFindings(
        text.replace(
          '        prepared: prepared.prepared,\n        ...(executionContext === undefined ? {} : { executionContext }),\n      })',
          '        prepared: prepared.prepared,\n        ...(executionContext === undefined ? {} : { executionContext }),\n        now: Date.now(),\n      })',
        ),
      ),
    ).toEqual(expect.arrayContaining([`gate open: ${PARK_CALL.slice(0, 40)}`]))
    expect(
      drawFindings(
        text.replace(
          '        prepared: prepared.prepared,\n        ...(executionContext === undefined ? {} : { executionContext }),\n      })',
          '        prepared: prepared.prepared,\n        ...(executionContext === undefined ? {} : { executionContext }),\n        now: Date.now(),\n      })',
        ),
      ),
    ).toEqual(['dispatch: Date.now() ×4'])
    // The prepare and the finalisation each built their own context (HEAD shared one).
    expect(
      orderFindings(
        text.replace(
          'await finalizeCommittedHumanGate(collaboration, {',
          'await finalizeCommittedHumanGate(dependencies.commandContext(), {',
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        `gate open: ${'await finalizeCommittedHumanGate(collaboration, {'.slice(0, 40)}`,
        'the gate open builds the command context more than once',
        'the command context is built somewhere else',
      ]),
    )
    // The prior round's context built before its rows are known (HEAD built none for an empty round).
    expect(
      orderFindings(
        text
          .replace(
            '  const collaboration = dependencies.commandContext()\n  for (const r of byIndex.values()) {',
            '  for (const r of byIndex.values()) {',
          )
          .replace(
            '  if (runIds.length === 0) return { members: [], nextGeneration: 1 }',
            '  const collaboration = dependencies.commandContext()\n  if (runIds.length === 0) return { members: [], nextGeneration: 1 }',
          ),
      ),
    ).toEqual(['the prior round does not build the command context once, after its rows'])
    // The file written after the id and the clock.
    const write =
      '  const bodyPath = dependencies.files.write({\n    taskId: args.taskId,\n    reviewNodeId: args.reviewNodeId,\n    sourcePortName: args.sourcePortName,\n    versionIndex: nextVersion,\n    itemIndex: args.itemIndex,\n    body: args.body,\n  })\n'
    expect(text).toContain(write)
    expect(
      orderFindings(
        text
          .replace(write, '')
          .replace('  const now = Date.now()\n', `  const now = Date.now()\n${write}`),
      ),
    ).toEqual([
      'document version: const id = ulid(); out of order',
      'document version: const now = Date.now(); out of order',
    ])
    expect(
      drawFindings(text.replace('  const id = ulid()\n', '  const id = ulid()\n  void ulid()\n')),
    ).toEqual(['document version: ulid( ×2'])
  })

  test('negative controls: an error or result code changed, the auto-approvals merged, a hint added in application', () => {
    const text = read(USE_CASE)
    expect(
      outcomeFindings(
        text.replace("message: 'review-source-port-missing',", "message: 'review-port-missing',"),
      ),
    ).toEqual([
      `result codes: ${[...RESULT_CODES.filter((c) => c !== 'review-source-port-missing'), 'review-port-missing'].sort().join(', ')}`,
    ])
    expect(
      outcomeFindings(
        text.replace(
          "new ConflictError(\n              'review-refresh-stale',",
          "new ConflictError(\n              'review-stale',",
        ),
      ),
    ).toEqual(['dispatchReviewNodeUnlocked: ["new ConflictError(\'review-stale\',","new Error("]'])
    expect(
      outcomeFindings(
        text.replace(
          "        auto: 'empty-list',\n      })\n      await dependencies.transactions.write(async (session) => {\n        await session.fence({ taskId, context: executionContext })",
          '      })\n      await dependencies.transactions.write(async (session) => {\n        await session.fence({ taskId, context: executionContext })',
        ),
      ),
    ).toEqual(["auto: 'empty-list', ×1"])
    expect(
      signalFindings(read(STORE), [`${text}\ncollaborationFactsChangedAfterCommit(db, [taskId])`]),
    ).toEqual(['an application file hints'])
  })
})
