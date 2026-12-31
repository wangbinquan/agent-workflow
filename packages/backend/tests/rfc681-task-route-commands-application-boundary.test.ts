// RFC-681 (RFC-294 S15 batch 4a) — the task route commands live in task-execution's application.
//
// Node retry, workflow sync (its seven gates and preview), the continuation safety they share, the manual-execution gate
// and the visible-workflow read sat in `infrastructure/taskRouteOperations.ts` with their statements woven in (RFC-294
// proposal C10). RFC-681 moves the use cases to `application/taskRoutes/` (`retryNode.ts`, `syncWorkflow.ts`,
// `taskRouteGates.ts`), the pure retry rules to `domain/taskRetry.ts`, the task creation rows to
// `domain/taskCreationRows.ts` (deleting `application/ports/taskSplit.ts`, the one `module-layer-violations` entry), and
// leaves `infrastructure/taskRouteCommandSession.ts` with the transaction runner, the transaction-scoped session (one
// statement per member) and the read / effect / publication port implementations. This guard locks:
// ① the placement: the split port is gone and nothing takes it; each moved name is declared once in task-execution, in
//    its new file; the route file declares and re-exports none of them; the infrastructure file exports only its five
//    factories and decides nothing (no error import, construction or throw);
// ② the layering: the application files and the port file take no infrastructure / inbound / composition of any module,
//    no drizzle / hono / bun:sqlite, no table surface, no transaction primitive, no publication, process or file-system
//    module; the retry rules are pure; the creation rows are structural types, checked against the insert types;
// ③ the statements: none outside the session; the session has the nine members, one statement (or one participant
//    call) each, reads hand back the query; each member is called as often as HEAD had that statement;
// ④ the transaction shape: the retry's three and the sync's one transaction are inline `async (session) =>` callbacks
//    of the runner; the runner forwards each primitive once, inline; no after-commit step sits in a callback; the 404 /
//    409s are thrown inside them; the inheritance read stays on the root handle; the rollback target carries no handle;
// ⑤ HEAD's order per use case (gates, reads, checks, draws, writes, after-commit steps), the clock / id draws and the
//    error construction sites per function, and the two `allowTerminal` sites in one file.
// Only production files are read (this guard never walks the test tree). Every source judgement has a negative control
// on altered text. Behaviour: `rfc681-task-route-command-goldens` replays HEAD's statement streams on both engines.
import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import {
  boundaryDeclaredNames,
  parseBackendBoundarySource,
  readBackendBoundaryAbs,
  readBackendBoundaryText,
  walkBackendBoundaryPaths,
} from './architecture/applicationBoundaryHelpers'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const TE = 'modules/task-execution/'
const RETRY = `${TE}application/taskRoutes/retryNode`
const SYNC = `${TE}application/taskRoutes/syncWorkflow`
const GATES = `${TE}application/taskRoutes/taskRouteGates`
const PORTS = `${TE}application/ports/taskRouteCommands`
const SESSION = `${TE}infrastructure/taskRouteCommandSession`
// RFC-682: the route operations' factory moved to application (the infrastructure route file is deleted); it still
// declares and re-exports none of the moved names and calls the commands from their application files.
const ROUTES = `${TE}application/taskRoutes/taskRouteOperations`
const RULES = `${TE}domain/taskRetry`
const ROWS = `${TE}domain/taskCreationRows`
const PARTICIPANT = `${TE}infrastructure/taskCreationParticipant`
const OLD_SPLIT = `${TE}application/ports/taskSplit`
const APPLICATION = [RETRY, SYNC, GATES]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [RETRY]: [
    'assertNotSourceTerminated',
    'escalateUnsafeContinuation',
    'assertRollbackBaselinesPresent',
    'rollbackRunsForContinuation',
    'inheritanceSourceInFrame',
    'finalizedParentCallRowStatus',
    'retryNodeProjection',
  ],
  [SYNC]: [
    'syncRunSummary',
    'taskWorkflowSyncPreviewProjection',
    'assertTaskWorkflowSyncable',
    'syncWorkflow',
  ],
  [GATES]: [
    'definitionOf',
    'frozenDefinitionOf',
    'requireTaskRow',
    'workflowLaunchSnapshot',
    'assertManualExecutionAllowedProjection',
    'loadVisibleWorkflow',
  ],
  [RULES]: ['RETRYABLE_TASK_STATUSES', 'retryNodeIds'],
  [ROWS]: [
    'TaskCreationTaskRow',
    'TaskCreationDefinitionRow',
    'TaskCreationLaunchContextRow',
    'TaskCreationWorkspaceRow',
    'TaskCreationMountRow',
    'TaskCreationGenerationRow',
    'TaskCreationWorkgroupStateRow',
    'TaskCreationSplit',
  ],
  [PORTS]: [
    'TaskRouteTaskRow',
    'TaskRouteEventIdentity',
    'TaskRouteLifecycleTransitionEvent',
    'TaskRouteNodeStatusesEvent',
    'TaskRouteCommandSession',
    'TaskRouteCommandTransactions',
    'TaskRouteWorkflowIdentity',
    'TaskRouteCommandReads',
    'TaskRouteRollbackTarget',
    'TaskRouteKillOutcome',
    'TaskRouteContinuationEffects',
    'TaskRouteCommandStore',
    'TaskWorkflowSyncDependencies',
    'TaskRetryDependencies',
  ],
  [SESSION]: [
    'createTaskRouteCommandSession',
    'createTaskRouteCommandTransactions',
    'createTaskRouteCommandReads',
    'createTaskRouteContinuationEffects',
    'createTaskRouteCommandStore',
  ],
}
const MOVED_NAMES = Object.values(MOVED).flat()
/** Unrelated task-execution declarations that share a moved name (they predate RFC-681), pinned one by one. */
const HOMONYMS: Readonly<Record<string, readonly string[]>> = {
  // RFC-694: the repository preparation retry's own (different) status list left with its deleted file for domain,
  // renamed (`REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES`), so no homonym is left.
}
/** The session's members (HEAD's statements inside the four transaction callbacks), and how often HEAD issued each. */
const SESSION_CALLS: Readonly<Record<string, number>> = {
  findTaskRun: 1,
  listRunsWithCheckpoints: 1,
  interruptForRetry: 1,
  appendLifecycleTransition: 2,
  lockTaskAggregate: 1,
  mintNodeRun: 1,
  appendNodeStatuses: 1,
  syncDefinition: 1,
}
/** The session members that hand back a query (the use case awaits it). */
const SESSION_QUERIES = ['findTaskRun', 'interruptForRetry']

const slash = (path: string) => path.split('\\').join('/')
const parse = parseBackendBoundarySource
const read = readBackendBoundaryText
const flat = (text: string) => text.replace(/\s+/g, ' ')
/** The code without its comments (printed from the syntax tree; strings and templates kept), on one line. */
const code = (path: string, text: string) =>
  flat(ts.createPrinter({ removeComments: true }).printFile(parse(path, text)))
const count = (body: string, marker: string) => body.split(marker).length - 1
const walk = (dir: string): string[] => walkBackendBoundaryPaths(dir)
const srcPath = (abs: string) => slash(relative(SRC, abs)).replace(/\.[cm]?tsx?$/, '')

/** Top-level declared names (function, class, interface, type alias, enum, const / let). */
const declaredNames = boundaryDeclaredNames
function declarations(
  files: readonly { readonly path: string; readonly text: string }[],
  names: readonly string[],
): Record<string, string[]> {
  const out: Record<string, string[]> = Object.fromEntries(names.map((name) => [name, []]))
  for (const file of files) {
    if (!names.some((name) => file.text.includes(name))) continue
    for (const name of declaredNames(file.path, file.text))
      if (name in out) out[name]!.push(srcPath(file.path))
  }
  for (const name of names) out[name]!.sort()
  return out
}
/** Exported names of a file (declarations with `export`, and `export { … }` lists; `*` for `export *`). */
function exportedNames(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    if (
      exported &&
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name
    )
      names.push(statement.name.text)
    if (exported && ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text)
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause === undefined) names.push('*')
      else if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) names.push(element.name.text)
    }
  }
  return names.sort()
}
/** Static and dynamic module specifiers (and `import()` types), relative and `@/` ones resolved to src-relative paths. */
function specifiers(abs: string, text: string): string[] {
  const out: string[] = []
  const add = (specifier: string) =>
    out.push(
      specifier.startsWith('.')
        ? slash(relative(SRC, resolve(dirname(abs), specifier)))
        : specifier.startsWith('@/')
          ? specifier.slice(2)
          : specifier,
    )
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      add(node.moduleSpecifier.text)
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    )
      add(node.arguments[0].text)
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      add(node.argument.literal.text)
    ts.forEachChild(node, visit)
  }
  visit(parse(abs, text))
  return out
}

/** What the application files and the port file may not take. */
const FORBIDDEN = (target: string) =>
  /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
  /(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) ||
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
  /^platform\/execution(?:\/|$)/.test(target)
const forbiddenImports = (rel: string, text: string) =>
  specifiers(join(SRC, `${rel}.ts`), text)
    .filter(FORBIDDEN)
    .map((target) => `${rel} -> ${target}`)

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

/** The creation rows: type-only imports, no persistence row types. */
function rowFindings(rel: string, text: string): string[] {
  const findings: string[] = []
  for (const statement of parse(rel, text).statements) {
    if (!ts.isImportDeclaration(statement)) {
      if (!ts.isTypeAliasDeclaration(statement) && !ts.isInterfaceDeclaration(statement))
        findings.push(`not a type: ${statement.getText().slice(0, 40)}`)
      continue
    }
    if (statement.importClause?.isTypeOnly !== true)
      findings.push(`value import ${(statement.moduleSpecifier as ts.StringLiteral).text}`)
  }
  const stripped = code(rel, text)
  for (const marker of ['PersistenceTables', '$inferInsert', 'sessionTables', 'drizzle-orm'])
    if (stripped.includes(marker)) findings.push(marker)
  return findings
}

/** What in the infrastructure file decides: an error import or construction, a `throw`. */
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

/** Statement builders in a text (comments removed). */
const STATEMENT_MARKERS = [
  'tablesOf(',
  'insertOne(',
  '.select(',
  '.update(',
  '.insert(',
  '.delete(',
  '.execute(',
  'sql`',
  'createNodeRunQueries(',
  'createRunSelectionReader(',
  'ParticipantInTx(',
  'CommittedEvent(',
  'lockTaskAggregateRoot(',
  'assertTaskHistoryExecutableInTx(',
]
function statementMarkers(rel: string, text: string): string[] {
  const stripped = code(rel, text)
  return STATEMENT_MARKERS.flatMap((marker) =>
    stripped.includes(marker) ? [`${rel}: ${marker}`] : [],
  )
}

/** The session's members as written in `createTaskRouteCommandSession`'s object literal. */
function sessionMembers(
  rel: string,
  text: string,
): Map<string, { readonly async: boolean; readonly body: string; readonly returns: string }> {
  const sf = parse(rel, text)
  const out = new Map<string, { async: boolean; body: string; returns: string }>()
  const factory = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === 'createTaskRouteCommandSession',
  )
  if (factory?.body === undefined) return out
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        // RFC-694: the history executable check's statements are the shared fragment, spread in once (its members are
        // pinned by the RFC-694 guard); any other spread is reported as a member.
        if (
          ts.isSpreadAssignment(property) &&
          flat(property.expression.getText(sf)) ===
            'createTaskHistoryExecutableSession(tx, historyRestrictions)'
        ) {
          continue
        }
        if (!ts.isMethodDeclaration(property) || property.body === undefined) {
          // A member written as a property (an arrow, a value) is a member too: it is reported, never skipped.
          out.set(property.name?.getText(sf) ?? '?', {
            async: false,
            body: `not a method: ${flat(property.getText(sf))}`,
            returns: '',
          })
          continue
        }
        const returned = property.body.statements.find(ts.isReturnStatement)
        out.set(property.name.getText(sf), {
          async:
            ts.getModifiers(property)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false,
          body: flat(property.body.getText(sf)),
          returns: returned?.expression === undefined ? '' : flat(returned.expression.getText(sf)),
        })
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(factory.body, visit)
  return out
}
/** Statements (or participant calls) per member: one each; the query members hand back `tx.select / tx.update`. */
function sessionFindings(rel: string, text: string): string[] {
  const members = sessionMembers(rel, text)
  const findings: string[] = []
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(SESSION_CALLS).sort()))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, member] of members) {
    const statements =
      (member.body.match(/\btx ?\.(?:select|update|insert|delete)\(/g)?.length ?? 0) +
      count(member.body, 'assertTaskHistoryExecutableInTx(tx,') +
      count(member.body, 'assertTaskHistoryExecutableInTx( tx,') +
      count(member.body, 'createNodeRunQueries(tx).') +
      count(member.body, 'CommittedEvent(tx,') +
      count(member.body, 'lockTaskAggregateRoot(tx,') +
      count(member.body, 'ParticipantInTx(tx).')
    if (statements !== 1) findings.push(`${name}: ${statements} statements`)
    if (member.async) findings.push(`${name}: async`)
    if (/\bawait\b|\.then\(|\.catch\(|\.finally\(/.test(member.body))
      findings.push(`${name}: chained or awaited`)
    if (SESSION_QUERIES.includes(name) && !/^tx ?\.(?:select|update)\(/.test(member.returns))
      findings.push(`${name}: not the query`)
    if (/\bdb\b/.test(member.body)) findings.push(`${name}: root handle`)
  }
  return findings
}
/** Calls of each session member across the use cases (`session.member(`). */
function sessionCallCounts(texts: readonly string[]): Record<string, number> {
  return Object.fromEntries(
    Object.keys(SESSION_CALLS).map((name) => [
      name,
      texts.reduce((sum, text) => sum + count(text, `session.${name}(`), 0),
    ]),
  )
}

/** The runner's three members: each one inline forward to HEAD's primitive, opening the session on its handle. */
const RUNNER_FORWARDS: Readonly<Record<string, string>> = {
  snapshotRead:
    'databaseSessionFor(dependencies.db).snapshotRead(async (tx) => body(createTaskRouteCommandSession(tx, dependencies.historyRestrictions)))',
  serializable:
    'withSerializableTaskExecution(dependencies.db, async (tx) => body(createTaskRouteCommandSession(tx, dependencies.historyRestrictions)))',
  aggregateWrite:
    'withTaskExecutionAggregateWrite(dependencies.db, async (tx) => body(createTaskRouteCommandSession(tx, dependencies.historyRestrictions)))',
}
function runnerFindings(rel: string, text: string): string[] {
  const sf = parse(rel, text)
  const factory = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === 'createTaskRouteCommandTransactions',
  )
  if (factory?.body === undefined) return ['no runner factory']
  const findings: string[] = []
  const members = new Map<string, string>()
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property)) {
          findings.push(`member ${property.name?.getText(sf) ?? '?'} is not an inline arrow`)
          continue
        }
        const initializer = property.initializer
        if (!ts.isArrowFunction(initializer) || ts.isBlock(initializer.body)) {
          findings.push(`member ${property.name.getText(sf)} is not an inline forward`)
          continue
        }
        members.set(
          property.name.getText(sf),
          flat(initializer.body.getText(sf))
            .replace(/,\s*\)/g, ')')
            .replace(/\(\s+/g, '('),
        )
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(factory.body, visit)
  if (
    JSON.stringify([...members.keys()].sort()) !==
    JSON.stringify(Object.keys(RUNNER_FORWARDS).sort())
  )
    findings.push(`runner members: ${[...members.keys()].join(', ')}`)
  for (const [name, forward] of Object.entries(RUNNER_FORWARDS))
    if (members.get(name) !== forward) findings.push(`${name}: ${members.get(name) ?? 'missing'}`)
  // Each primitive is called once in the file (the forward), never through a local helper.
  const stripped = code(rel, text)
  for (const primitive of [
    '.snapshotRead(',
    'withSerializableTaskExecution(',
    'withTaskExecutionAggregateWrite(',
  ])
    if (count(stripped, primitive) !== 1)
      findings.push(`${primitive} × ${count(stripped, primitive)}`)
  return findings
}

/** A top-level function's code (comments removed), or the empty string. */
function functionCode(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  for (const statement of sf.statements)
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
      return code(`${rel}#${name}`, statement.getText(sf))
  return ''
}
/** The inline callback text of each `transactions.<kind>(async (session) => { … })` call in a body. */
function transactionCallbacks(body: string): { kind: string; text: string }[] {
  const out: { kind: string; text: string }[] = []
  const re = /dependencies\.store\.transactions\.(snapshotRead|serializable|aggregateWrite)\(/g
  let match: RegExpExecArray | null
  while ((match = re.exec(body)) !== null) {
    let depth = 1
    let index = match.index + match[0].length
    for (; index < body.length && depth > 0; index++) {
      if (body[index] === '(') depth++
      if (body[index] === ')') depth--
    }
    out.push({ kind: match[1]!, text: body.slice(match.index + match[0].length, index - 1) })
  }
  return out
}
/** The shape findings of a use case's transactions: inline `async (session) => {` callbacks of the expected kinds. */
function transactionFindings(label: string, body: string, kinds: readonly string[]): string[] {
  const callbacks = transactionCallbacks(body)
  const findings: string[] = []
  if (JSON.stringify(callbacks.map((c) => c.kind)) !== JSON.stringify(kinds))
    findings.push(`${label}: transactions ${callbacks.map((c) => c.kind).join(', ')}`)
  for (const callback of callbacks)
    if (!callback.text.startsWith('async (session) => {'))
      findings.push(`${label}: ${callback.kind} callback is not inline`)
  return findings
}
/** After-commit steps (HEAD ran each after its transaction returned) found inside a transaction callback. */
const AFTER_COMMIT = [
  'publishAfterCommit(',
  'cancelChildTaskForCascade(',
  'resumeTaskAs(',
  'rollbackRunsForContinuation(',
  'assertRollbackBaselinesPresent(',
  'runtimeLifecycle.trySet(',
  'recordEvent(',
  'repositoryPreparationRetry.retry(',
  'store.continuation.',
  'reads.loadTask(',
]
function insideTransaction(label: string, body: string): string[] {
  return transactionCallbacks(body).flatMap((callback) =>
    AFTER_COMMIT.filter((marker) => callback.text.includes(marker)).map(
      (marker) => `${label}: ${marker} inside ${callback.kind}`,
    ),
  )
}
/** Missing or out-of-order anchors in a body (each anchor searched after the previous one). */
function orderFindings(label: string, body: string, anchors: readonly string[]): string[] {
  let from = 0
  for (const anchor of anchors) {
    const at = body.indexOf(anchor, from)
    if (at < 0) return [`${label}: ${anchor} missing or out of order`]
    from = at + anchor.length
  }
  return []
}

/** HEAD 68a8a1b0's clock and id draws per function (now / id). */
const DRAWS: Readonly<Record<string, readonly [string, number, number]>> = {
  retryNodeProjection: [RETRY, 3, 0],
  escalateUnsafeContinuation: [RETRY, 1, 1],
  assertNotSourceTerminated: [RETRY, 0, 0],
  assertRollbackBaselinesPresent: [RETRY, 0, 0],
  rollbackRunsForContinuation: [RETRY, 0, 0],
  inheritanceSourceInFrame: [RETRY, 0, 0],
  finalizedParentCallRowStatus: [RETRY, 0, 0],
  syncWorkflow: [SYNC, 1, 0],
  assertTaskWorkflowSyncable: [SYNC, 0, 0],
  taskWorkflowSyncPreviewProjection: [SYNC, 0, 0],
  syncRunSummary: [SYNC, 0, 0],
  assertManualExecutionAllowedProjection: [GATES, 0, 0],
  loadVisibleWorkflow: [GATES, 0, 0],
  requireTaskRow: [GATES, 0, 0],
}
function drawFindings(name: string, body: string): string[] {
  const [, now, id] = DRAWS[name]!
  const observed = [
    count(body, 'dependencies.now?.() ?? Date.now()'),
    count(body, 'dependencies.id?.() ?? ulid()'),
  ]
  const bare = count(body, 'Date.now()') - observed[0]!
  const findings: string[] = []
  if (observed[0] !== now || observed[1] !== id)
    findings.push(`${name}: now/id ${observed.join('/')}`)
  if (bare !== 0) findings.push(`${name}: ${bare} bare clock reads`)
  return findings
}
/** HEAD 68a8a1b0's domain error construction sites per function (RFC-662 counts them per code). */
const ERRORS: Readonly<Record<string, readonly [string, number]>> = {
  retryNodeProjection: [RETRY, 12],
  escalateUnsafeContinuation: [RETRY, 1],
  assertNotSourceTerminated: [RETRY, 1],
  assertRollbackBaselinesPresent: [RETRY, 0],
  rollbackRunsForContinuation: [RETRY, 0],
  syncWorkflow: [SYNC, 7],
  assertTaskWorkflowSyncable: [SYNC, 7],
  taskWorkflowSyncPreviewProjection: [SYNC, 1],
  requireTaskRow: [GATES, 1],
  assertManualExecutionAllowedProjection: [GATES, 0],
  loadVisibleWorkflow: [GATES, 0],
}
const errorSites = (body: string) =>
  body.match(/new (?:Conflict|NotFound|Validation|Forbidden|Domain|Gone)Error\(/g)?.length ?? 0

/** HEAD's order per use case (anchors in the comment-free code). */
const ORDER: Readonly<Record<string, readonly [string, readonly string[]]>> = {
  retryNodeProjection: [
    RETRY,
    [
      'await requireTaskRow(dependencies.store.reads, input.taskId)',
      'await dependencies.activity.awaitReleasedSettled(input.taskId)',
      'dependencies.activity.isActive(input.taskId)',
      'throw new ConflictError(',
      'RETRYABLE_TASK_STATUSES.includes(',
      'throw new ConflictError(',
      'await finalizedParentCallRowStatus(dependencies.store.reads, task)',
      'throw new ConflictError(',
      'await dependencies.store.transactions.snapshotRead(async (session) => {',
      'await session.findTaskRun(input.taskId, input.nodeRunId)',
      'throw new NotFoundError(',
      "await assertTaskHistoryExecutable(session, 'retry', input.taskId, [input.nodeRunId])",
      'return session.listRunsWithCheckpoints(input.taskId)',
      'runs.find((row) => row.id === input.nodeRunId)',
      'throw new NotFoundError(',
      "target.nodeId === '__repo_prep__'",
      'dependencies.store.reads.runSelection().slotHistory(',
      'isTaskWorkspaceUnbound(task.worktreePath)',
      'await dependencies.repositoryPreparationRetry.retry(input.taskId, {',
      'await dependencies.store.reads.loadTask(input.taskId)',
      'return prepared',
      'await assertFrozenTaskTriggerPreflight(dependencies.store.reads, input.taskId)',
      'assertNotSourceTerminated(task)',
      // 2026-12-23: the gate of the resume that ends the retry, asked before anything is written.
      'await dependencies.assertResumableWorkspace(input.taskId)',
      'frozenDefinitionOf(task)',
      // RFC-751: not only a canceled wrapper goes on in its own run.
      'if (!goesOnInPlace) {',
      'await assertRollbackBaselinesPresent(dependencies, {',
      'retryNodeIds(definition, target.nodeId, input.cascade, (nodeId) => {',
      'const now = dependencies.now?.() ?? Date.now()',
      'const identity = taskCommandEventIdentity(input.context)',
      'await dependencies.store.transactions.serializable(async (session) => {',
      "await assertTaskHistoryExecutable(session, 'retry', input.taskId, [input.nodeRunId])",
      'await session.interruptForRetry({',
      'throw new ConflictError(',
      'await session.appendLifecycleTransition({',
      'continuationHandoff: true',
      'await dependencies.store.publishAfterCommit(admitted)',
      'await dependencies.cancelChildTaskForCascade(childTaskId, input.taskId, input.context)',
      "error.code === 'task-not-cancelable'",
      'await dependencies.persistence.runtimeLifecycle.trySet({',
      'throw new ConflictError(',
      'await dependencies.store.transactions.aggregateWrite(async (session) => {',
      'await session.lockTaskAggregate(input.taskId)',
      'await inheritanceSourceInFrame(dependencies.store.reads, runs, nodeId, frame ?? retried)',
      'await session.mintNodeRun({',
      'nextRetryIndex(nodeRows)',
      'await session.appendNodeStatuses({',
      'await dependencies.store.publishAfterCommit(minted)',
      'await dependencies.resumeTaskAs(input.actor, input.taskId, input.context)',
      'await dependencies.store.reads.loadTask(input.taskId)',
      'throw new NotFoundError(',
    ],
  ],
  escalateUnsafeContinuation: [
    RETRY,
    [
      'const now = dependencies.now?.() ?? Date.now()',
      'await dependencies.persistence.runtimeLifecycle.trySet({',
      'allowTerminal: true',
      'await dependencies.persistence.recoveryAdministration.recordEvent({',
      'id: dependencies.id?.() ?? ulid()',
      'throw new ConflictError(input.code, input.detail)',
    ],
  ],
  assertRollbackBaselinesPresent: [
    RETRY,
    [
      'hasTaskRollbackCheckpoint(run.rollback, false)',
      'if (candidates.length === 0) return',
      'await dependencies.store.continuation.loadRollbackTarget(input.taskId)',
      'if (target === null) return',
      'await dependencies.store.continuation.checkRollbackBaseline(target, run)',
      'snapshotMissingDetail(outcome)',
      'await escalateUnsafeContinuation(dependencies, {',
    ],
  ],
  rollbackRunsForContinuation: [
    RETRY,
    [
      'if (input.runs.length === 0) return',
      'await dependencies.store.continuation.loadRollbackTarget(input.taskId)',
      'if (target === null) return',
      'await dependencies.store.continuation.killRunProcessTree(run)',
      "killed === 'killed'",
      'log.warn(',
      "killed === 'kill-failed'",
      'await escalateUnsafeContinuation(dependencies, {',
      'await dependencies.store.continuation.rollbackRunWorktrees(target, run)',
      'snapshotMissingDetail(outcome)',
      'await escalateUnsafeContinuation(dependencies, {',
    ],
  ],
  syncWorkflow: [
    SYNC,
    [
      'await assertTaskWorkflowSyncable({',
      'await requireTaskRow(dependencies.store.reads, input.taskId)',
      'await loadVisibleWorkflow(',
      'workflow.version !== input.expectedVersion',
      'throw new ConflictError(',
      'await authority.resources.freezeCallClosure(authority, {',
      'assertTriggerPreflight({',
      'await dependencies.validateHostWorkflow(workflow.definition)',
      'throw new ValidationError(',
      'frozenDefinitionOf(row)',
      'await syncRunSummary(dependencies.store.reads, input.taskId, frozenDefinition)',
      'throw new ConflictError(',
      'throw new ConflictError(',
      // 2026-12-23: the gate of the resume that ends the sync, asked before anything is written.
      'await dependencies.assertResumableWorkspace(input.taskId)',
      'await dependencies.store.reads.listRunsWithCheckpoints(input.taskId)',
      'await selectSyncRollbackTargets(syncRuns,',
      'await assertRollbackBaselinesPresent(dependencies, {',
      'await dependencies.store.reads.workflowVersions(row.workflowId)',
      'throw new ConflictError(',
      'const now = dependencies.now?.() ?? Date.now()',
      'await dependencies.store.transactions.serializable(async (session) => {',
      'await session.syncDefinition({',
      'throw new ConflictError(',
      'const identity = taskCommandEventIdentity(input.context)',
      'await session.appendLifecycleTransition({',
      'continuationHandoff: true',
      'await dependencies.store.publishAfterCommit(eventRef === null ? [] : [eventRef])',
      'await rollbackRunsForContinuation(dependencies, {',
      "allowedFrom: ['interrupted']",
      'await dependencies.resumeTaskAs(input.actor, input.taskId, input.context)',
      'await dependencies.store.reads.loadTask(input.taskId)',
      'throw new NotFoundError(',
    ],
  ],
  assertTaskWorkflowSyncable: [
    SYNC,
    [
      'await dependencies.reads.loadTask(taskId)',
      'throw new NotFoundError(',
      'await requireTaskRow(dependencies.reads, taskId)',
      "subject.kind === 'digital-employee'",
      "subject.kind !== 'workflow'",
      'throw new ValidationError(',
      'await dependencies.readWorkflow(task.workflowId)',
      "assertNotBuiltin('workflow', workflow)",
      'await dependencies.activity.awaitReleasedSettled(taskId)',
      'dependencies.activity.isActive(taskId)',
      'throw new ConflictError(',
      "allowedFromForTaskEvent({ kind: 'sync-workflow' }).includes(task.status)",
      'throw new ConflictError(',
      "isTaskWorkspaceUnbound(task.worktreePath) || task.workspaceState === 'pruned'",
      'throw new ConflictError(',
      'workflow === null',
      'throw new NotFoundError(',
      'await dependencies.canViewWorkflow(actor, workflow)',
      'throw new NotFoundError(',
    ],
  ],
  taskWorkflowSyncPreviewProjection: [
    SYNC,
    [
      'await dependencies.reads.loadTask(taskId)',
      'throw new NotFoundError(',
      'await requireTaskRow(dependencies.reads, taskId)',
      "subject.kind !== 'workflow' && subject.kind !== 'digital-employee'",
      'await dependencies.activity.awaitReleasedSettled(taskId)',
      'dependencies.activity.isActive(taskId)',
      "subject.kind === 'digital-employee'",
      'await dependencies.readWorkflow(task.workflowId)',
      'await dependencies.canViewWorkflow(actor, workflow)',
      'await computeWorkflowSyncPreview(dependencies.reads.syncPreviewReads(), task, workflow, dependencies.resourceAuthorityFor(actor), dependencies.validateHostWorkflow)',
    ],
  ],
  assertManualExecutionAllowedProjection: [
    GATES,
    [
      'await dependencies.reads.loadTask(taskId)',
      'if (task === null) return',
      'await requireTaskRow(dependencies.reads, taskId)',
      "kind === 'agent' || kind === 'code-round'",
      "kind === 'workgroup'",
      'decodeTaskWorkgroupLaunchConfig(frozenTask.workgroupLaunchConfigJson).mode',
      "if (kind !== 'workflow') assertNotBuiltin('workflow', { builtin: true })",
      'await dependencies.reads.workflowIdentity(task.workflowId)',
      "assertNotBuiltin('workflow', candidate)",
      'dependencies.resourceAuthorityFor(actor)',
      'await authority.resources.loadAuthorized(authority, [',
    ],
  ],
}

function retryCode() {
  return functionCode(RETRY, read(RETRY), 'retryNodeProjection')
}

describe('RFC-681 ① placement', () => {
  test(
    'the creation split port is gone and no production file takes it',
    () => {
      expect(existsSync(join(SRC, `${OLD_SPLIT}.ts`))).toBe(false)
      const sources = walk(SRC)
      expect(sources.length).toBeGreaterThanOrEqual(3000)
      const takers = sources.flatMap((abs) =>
        specifiers(abs, readBackendBoundaryAbs(abs))
          .filter((target) => target === OLD_SPLIT || target === `${OLD_SPLIT}.ts`)
          .map((target) => `${srcPath(abs)} -> ${target}`),
      )
      expect(takers).toEqual([])
      // Negative control: a forged import of the old port is found.
      const forged = `import type { TaskCreationSplit } from '../application/ports/taskSplit'`
      expect(
        specifiers(join(SRC, `${TE}domain/forged.ts`), forged).filter((t) => t === OLD_SPLIT),
      ).toEqual([OLD_SPLIT])
    },
    CORPUS_TIMEOUT,
  )

  test(
    'each moved name is declared once in task-execution, in its new file',
    () => {
      const files = walk(join(SRC, TE)).map((abs) => ({
        path: abs,
        text: readBackendBoundaryAbs(abs),
      }))
      expect(files.length).toBeGreaterThanOrEqual(800)
      const expected = Object.fromEntries(
        MOVED_NAMES.map((name) => [
          name,
          [
            ...Object.entries(MOVED)
              .filter(([, names]) => names.includes(name))
              .map(([file]) => file),
            ...(HOMONYMS[name] ?? []),
          ].sort(),
        ]),
      )
      expect(declarations(files, MOVED_NAMES)).toEqual(expected)
      // Negative control: the route file declaring a command again is reported.
      const routes = {
        path: join(SRC, `${ROUTES}.ts`),
        text: `${read(ROUTES)}\nexport async function syncWorkflow() {}\n`,
      }
      expect(declarations([routes], ['syncWorkflow'])['syncWorkflow']).toEqual([ROUTES])
    },
    CORPUS_TIMEOUT,
  )

  test('the route file re-exports none of the moved names and calls the use cases from application', () => {
    const routes = read(ROUTES)
    expect(
      exportedNames(`${ROUTES}.ts`, routes).filter((name) => MOVED_NAMES.includes(name)),
    ).toEqual([])
    const taken = specifiers(join(SRC, `${ROUTES}.ts`), routes)
    for (const file of [RETRY, SYNC, GATES]) expect(taken).toContain(file)
    // Negative control: a forwarding re-export is found.
    expect(
      exportedNames(
        `${ROUTES}.ts`,
        `${routes}\nexport { retryNodeProjection } from '../application/taskRoutes/retryNode'\n`,
      ).filter((name) => MOVED_NAMES.includes(name)),
    ).toEqual(['retryNodeProjection'])
  })

  test('the infrastructure file exports only its five factories and decides nothing', () => {
    const session = read(SESSION)
    expect(exportedNames(`${SESSION}.ts`, session)).toEqual([...MOVED[SESSION]!].sort())
    expect(decisions(SESSION, session)).toEqual([])
    expect(
      decisions(SESSION, `${session}\nfunction x() { throw new ConflictError('x', 'y') }\n`),
    ).toEqual(['throw', 'new ConflictError'])
  })
})

describe('RFC-681 ② layering', () => {
  test('the application files and the port file take no infrastructure, table surface, primitive or effect module', () => {
    for (const rel of [...APPLICATION, PORTS]) expect(forbiddenImports(rel, read(rel))).toEqual([])
    expect(
      forbiddenImports(
        RETRY,
        `import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'\nimport { x } from '../../infrastructure/taskRouteCommandSession'\nimport { killStaleRunProcessTree } from '@/platform/execution/local/process'`,
      ),
    ).toEqual([
      `${RETRY} -> platform/events/committed/runtime`,
      `${RETRY} -> ${TE}infrastructure/taskRouteCommandSession`,
      `${RETRY} -> platform/execution/local/process`,
    ])
  })

  test('the retry rules are pure; the creation rows are structural types the participant checks against the inserts', () => {
    expect(impurities(RULES, read(RULES))).toEqual([])
    expect(
      impurities(RULES, `${read(RULES)}\nexport async function f() { await Date.now() }`),
    ).toEqual(['async', 'await', 'Date.now'])
    expect(rowFindings(ROWS, read(ROWS))).toEqual([])
    expect(
      rowFindings(
        ROWS,
        `import type { PersistenceTables } from '@/platform/persistence/sessionTables'\nexport type X = PersistenceTables['tasks']['$inferInsert']`,
      ),
    ).toEqual(['PersistenceTables', '$inferInsert', 'sessionTables'])
    const participant = code(PARTICIPANT, read(PARTICIPANT))
    for (const table of [
      "_InsertRow<TaskCreationSplit['task'], 'tasks'>",
      "_InsertRow<TaskCreationSplit['definition'], 'taskDefinitions'>",
      "_InsertRow<TaskCreationSplit['launchContext'], 'taskLaunchContexts'>",
      "_InsertRow<TaskCreationSplit['workspace'], 'taskWorkspaces'>",
      "_InsertRow<TaskCreationSplit['mounts'][number], 'taskRepositoryMounts'>",
      "_InsertRow<TaskCreationSplit['generation'], 'taskExecutionGenerations'>",
      "_InsertRow<NonNullable<TaskCreationSplit['workgroupState']>, 'workgroupTaskState'>",
    ])
      expect(participant).toContain(table)
    expect(participant).toContain('] = [true, true, true, true, true, true, true]')
  })
})

describe('RFC-681 ③ statements only in the session', () => {
  test('no statement builder outside the session', () => {
    expect(
      [...APPLICATION, PORTS, RULES, ROWS].flatMap((rel) => statementMarkers(rel, read(rel))),
    ).toEqual([])
    expect(
      statementMarkers(RETRY, `const { tasks } = tablesOf(tx); await tx.update(tasks)`),
    ).toEqual([`${RETRY}: tablesOf(`, `${RETRY}: .update(`])
  })

  test('the session has the nine members, one statement each; the query members hand back the query', () => {
    const session = read(SESSION)
    expect(sessionFindings(SESSION, session)).toEqual([])
    // Negative controls: a member doing two statements, an async member, a chained query, a root-handle read.
    expect(
      sessionFindings(
        SESSION,
        session.replace(
          'return taskAggregateWrite.lockTaskAggregateRoot(tx, taskId)',
          'void tx.select().from(x); return taskAggregateWrite.lockTaskAggregateRoot(tx, taskId)',
        ),
      ),
    ).toEqual(['lockTaskAggregate: 2 statements'])
    expect(
      sessionFindings(
        SESSION,
        session.replace(
          '    findTaskRun(taskId, nodeRunId) {',
          '    async findTaskRun(taskId, nodeRunId) {',
        ),
      ),
    ).toEqual(['findTaskRun: async'])
    expect(
      sessionFindings(
        SESSION,
        session.replace(
          '.returning({ revision: tasks.lifecycleEventRevision })',
          '.returning({ revision: tasks.lifecycleEventRevision }).then((rows) => rows)',
        ),
      ),
    ).toEqual(['interruptForRetry: chained or awaited'])
    // A tenth member written as a property (here: a run selection reader on the transaction) is reported too.
    expect(
      sessionFindings(
        SESSION,
        session.replace(
          '    syncDefinition(input) {',
          '    runSelection: () => createRunSelectionReader(tx),\n    syncDefinition(input) {',
        ),
      ).slice(0, 1)[0],
    ).toMatch(/^members: .*runSelection/)
  })

  test('each session member is called as often as HEAD issued its statement', () => {
    const texts = APPLICATION.map((rel) => code(rel, read(rel)))
    expect(sessionCallCounts(texts)).toEqual(SESSION_CALLS)
    expect(sessionCallCounts([...texts, 'await session.mintNodeRun({})'])['mintNodeRun']).toBe(2)
    // RFC-694: HEAD's two history checks (the snapshot read and the admission) are the application's check over the
    // session's fragment, once each.
    expect(
      texts.reduce(
        (sum, text) => sum + count(text, 'await assertTaskHistoryExecutable(session, '),
        0,
      ),
    ).toBe(2)
  })
})

describe('RFC-681 ④ transaction shape', () => {
  test('the runner forwards each primitive once, inline, and opens the session on its handle', () => {
    const session = read(SESSION)
    expect(runnerFindings(SESSION, session)).toEqual([])
    // Negative controls: a member wrapped in a named function, a member losing its session, a second primitive call.
    expect(
      runnerFindings(
        SESSION,
        session.replace(
          'snapshotRead: <T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T> =>',
          'snapshotRead: function read<T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T> { return run(body) },\n    _x: <T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T> =>',
        ),
      ),
    ).toContain('snapshotRead: missing')
    expect(
      runnerFindings(
        SESSION,
        session.replace(
          'withSerializableTaskExecution(dependencies.db, async (tx) =>',
          'withSerializableTaskExecution(dependencies.db, async (tx) => void 0 ||',
        ),
      ).length,
    ).toBeGreaterThan(0)
    expect(
      runnerFindings(
        SESSION,
        `${session}\nconst again = () => withTaskExecutionAggregateWrite(db, async () => 1)\n`,
      ),
    ).toContain('withTaskExecutionAggregateWrite( × 2')
  })

  test('the use cases open their transactions inline; nothing after commit sits in a callback; the 404 / 409s are thrown inside', () => {
    const retry = retryCode()
    const sync = functionCode(SYNC, read(SYNC), 'syncWorkflow')
    expect(
      transactionFindings('retry', retry, ['snapshotRead', 'serializable', 'aggregateWrite']),
    ).toEqual([])
    expect(transactionFindings('sync', sync, ['serializable'])).toEqual([])
    for (const rel of [GATES]) expect(transactionCallbacks(code(rel, read(rel)))).toEqual([])
    expect([...insideTransaction('retry', retry), ...insideTransaction('sync', sync)]).toEqual([])
    const [snapshot, admission, mint] = transactionCallbacks(retry)
    expect(snapshot!.text).toContain('throw new NotFoundError(')
    expect(admission!.text).toContain('throw new ConflictError(')
    expect(transactionCallbacks(sync)[0]!.text).toContain('throw new ConflictError(')
    // The inheritance read stays on the root handle (outside the mint transaction on PostgreSQL), as in HEAD.
    expect(mint!.text).toContain(
      'await inheritanceSourceInFrame(dependencies.store.reads, runs, nodeId, frame ?? retried)',
    )
    expect(mint!.text).not.toContain('inheritanceSourceInFrame(session')
    // Negative controls: a named callback; the publish moved into the admission; the 409 moved out of the admission.
    expect(
      transactionFindings(
        'retry',
        retry.replace(
          'transactions.serializable(async (session) => {',
          'transactions.serializable(admit); async function admit(session) {',
        ),
        ['snapshotRead', 'serializable', 'aggregateWrite'],
      ),
    ).toEqual(['retry: serializable callback is not inline'])
    expect(
      insideTransaction(
        'retry',
        retry.replace(
          'return [lifecycle].filter((ref) => ref !== null)',
          'await dependencies.store.publishAfterCommit([lifecycle]); return [lifecycle].filter((ref) => ref !== null)',
        ),
      ),
    ).toEqual(['retry: publishAfterCommit( inside serializable'])
  })

  test('the continuation effects use the handle-free rollback target and the reads the root handle', () => {
    const session = code(SESSION, read(SESSION))
    expect(session).toContain('loadRollbackTargetFrom(new DrizzleTaskRollbackQueries(db), taskId)')
    expect(session).not.toMatch(/\bloadRollbackTarget\(/)
    expect(session).toContain('runSelection: () => createRunSelectionReader(db)')
    expect(session).toContain('publishCommittedEventsAfterCommit(dependencies.db, eventRefs)')
  })
})

describe('RFC-681 ⑤ HEAD order, draws, error sites, allowTerminal', () => {
  test('each use case keeps HEAD 68a8a1b0 order', () => {
    const findings = Object.entries(ORDER).flatMap(([name, [rel, anchors]]) =>
      orderFindings(name, functionCode(rel, read(rel), name), anchors),
    )
    expect(findings).toEqual([])
    // Negative controls: the seven sync gates reordered (activity before the builtin check); the publish moved before
    // the child cancels... after them; the trigger preflight moved after the source fence.
    const gates = functionCode(SYNC, read(SYNC), 'assertTaskWorkflowSyncable')
    const swapped = gates
      .replace("if (workflow !== null) assertNotBuiltin('workflow', workflow);", '')
      .replace(
        'await dependencies.activity.awaitReleasedSettled(taskId);',
        "await dependencies.activity.awaitReleasedSettled(taskId); if (workflow !== null) assertNotBuiltin('workflow', workflow);",
      )
    expect(orderFindings('gates', swapped, ORDER['assertTaskWorkflowSyncable']![1]).length).toBe(1)
    const retry = retryCode()
    const moved = retry
      .replace('await dependencies.store.publishAfterCommit(admitted);', '')
      .replace(
        'const minted =',
        'await dependencies.store.publishAfterCommit(admitted); const minted =',
      )
    expect(orderFindings('retry', moved, ORDER['retryNodeProjection']![1]).length).toBe(1)
    const preflight = retry
      .replace(
        'await assertFrozenTaskTriggerPreflight(dependencies.store.reads, input.taskId);',
        '',
      )
      .replace(
        'assertNotSourceTerminated(task);',
        'assertNotSourceTerminated(task); await assertFrozenTaskTriggerPreflight(dependencies.store.reads, input.taskId);',
      )
    expect(orderFindings('retry', preflight, ORDER['retryNodeProjection']![1]).length).toBe(1)
    // The workspace gate asked after the baseline check, which marks the task failed when it refuses.
    const gate = 'await dependencies.assertResumableWorkspace(input.taskId);'
    const late = retry
      .replace(gate, '')
      .replace(
        'const now = dependencies.now?.() ?? Date.now();',
        `${gate} const now = dependencies.now?.() ?? Date.now();`,
      )
    expect(late).not.toBe(retry)
    expect(orderFindings('retry', late, ORDER['retryNodeProjection']![1]).length).toBe(1)
  })

  test('clock and id draws per function match HEAD', () => {
    const findings = Object.entries(DRAWS).flatMap(([name, [rel]]) =>
      drawFindings(name, functionCode(rel, read(rel), name)),
    )
    expect(findings).toEqual([])
    const sync = functionCode(SYNC, read(SYNC), 'syncWorkflow')
    expect(
      drawFindings('syncWorkflow', `${sync} const later = dependencies.now?.() ?? Date.now()`),
    ).toEqual(['syncWorkflow: now/id 2/0'])
    expect(drawFindings('syncWorkflow', `${sync} const later = Date.now()`)).toEqual([
      'syncWorkflow: 1 bare clock reads',
    ])
  })

  test('domain error construction sites per function match HEAD (RFC-662 counts per code; no merged helper)', () => {
    const observed = Object.fromEntries(
      Object.entries(ERRORS).map(([name, [rel]]) => [
        name,
        errorSites(functionCode(rel, read(rel), name)),
      ]),
    )
    expect(observed).toEqual(
      Object.fromEntries(Object.entries(ERRORS).map(([name, [, sites]]) => [name, sites])),
    )
    expect(errorSites(`${retryCode()} throw new ConflictError('x', 'y')`)).toBe(13)
  })

  test('the two allowTerminal sites (escalation, child-cancel close) stay in one file', () => {
    const sites = (rel: string) => count(code(rel, read(rel)), 'allowTerminal: true')
    expect([sites(RETRY), sites(SYNC), sites(GATES), sites(ROUTES), sites(SESSION)]).toEqual([
      2, 0, 0, 0, 0,
    ])
  })
})
