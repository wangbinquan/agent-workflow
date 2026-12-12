// RFC-695 (RFC-294 S15 batch 10) — the child task launch and the fusion engine task operations live in task-execution's
// application; `infrastructure/childExecutionLaunchOperations.ts`, `infrastructure/fusionEngineTaskOperations.ts` and
// `infrastructure/fusionWorkspaceLaunch.ts` are deleted.
//
// HEAD 1ac7db6 held the child launch (the two subjects' preparation, the parent admission, the serializable mint
// transaction with the ancestor walk, the publication and the drive submission) and the fusion launch with `load`,
// `collect`, `release` and `cancel` in infrastructure, the statements woven into the use cases (RFC-294 proposal C10).
// RFC-695 moves both into `application/launch/` over one serializable runner and one transaction session
// (`application/ports/taskLaunchSession.ts`, implemented in `infrastructure/taskLaunchStore.ts`), deletes the child
// launch's private copy of the workgroup host snapshot (domain has the same function) and moves the pure repository mount
// codec to domain. This guard locks:
// ① the placement: the three files are gone (no forwarding module) and each moved or new name is declared once, in its
//    file; the participants factory and the provider runtime call the application factories over the store's dependency
//    factories, without control flow; the fusion use case is not in knowledge-evolution's adapter file;
// ② the layering: the application, port and domain files take no infrastructure / inbound / composition, no drizzle, no
//    persistence surface, row type or handle, no transaction primitive, no runtime publication, and hold no state;
// ③ the statements live in the store: the session's thirteen members and the fusion's three reads are one HEAD call each
//    (non-async, no `.then`, deciding nothing) on the transaction or the root handle as HEAD; the runner forwards inline
//    once to `withSerializableTaskExecution`; writes keep `.update(<identifier>)`; the store builds and throws no error;
// ④ the child launch: the space check, the id and clock draws (with their seams) and the primary repository before the
//    transaction, nothing awaited between the draws and the transaction; one inline serializable callback touching no
//    dependency; the walk inside it (64 links, stop on a repeat), the locks before the parent read and before the
//    admission, every statement in HEAD's order, the ancestors' `branch_started_at` in sorted order; the cleanup state
//    marked before the publication, the publication before the submission; the owner rule before the member read;
// ⑤ the fusion: the two reads on the root handle before the transaction, the draws (clock then id) right before it, the
//    callback's order and its event wrapping inside it, the publication after it; the submission and the 409; the
//    failure probe and the `abandon` release (its failure swallowed, the launch error rethrown); `collect`'s plain error;
// ⑥ the clock and id draws (count and place) and the error construction sites per function (child 14 coded + 2 plain,
//    fusion 3 coded + 1 plain).
// Only production files are read. Every source judgement has a negative control on altered text. Behaviour:
// `rfc695-child-fusion-launch-goldens` replays HEAD's statement streams on both engines.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const TE = 'modules/task-execution/'
const CHILD = `${TE}application/launch/childTaskLaunch`
const FUSION = `${TE}application/launch/fusionEngineTasks`
const PORT = `${TE}application/ports/taskLaunchSession`
const STORE = `${TE}infrastructure/taskLaunchStore`
const CODEC = `${TE}domain/taskRepositoryCodec`
const HOST_SNAPSHOT = `${TE}domain/workgroupRuntimeConfig`
const PARTICIPANTS = `${TE}infrastructure/taskExecutionRuntimeParticipants`
const PROVIDER = `${TE}composition/providerRuntime`
const ADAPTER = `${TE}application/adapters/knowledge-evolution-adapter`
const OLD_FILES = [
  `${TE}infrastructure/childExecutionLaunchOperations`,
  `${TE}infrastructure/fusionEngineTaskOperations`,
  `${TE}infrastructure/fusionWorkspaceLaunch`,
  `${TE}infrastructure/taskRepositoryCodec`,
]
const APPLICATION = [CHILD, FUSION, PORT, CODEC]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [CHILD]: [
    'createChildExecutionLaunchOperations',
    'prepareWorkflowSubject',
    'prepareWorkgroupSubject',
    'activeCollaborators',
    'assertParentAdmission',
    'launchPreparedChild',
  ],
  [FUSION]: [
    'createFusionEngineTaskOperations',
    'launchInFusionWorkspace',
    'releaseFusionWorkspace',
    'validateCollaborators',
    'insertFusionTask',
  ],
  [PORT]: [
    'TaskLaunchAncestorLink',
    'TaskLaunchParentRow',
    'TaskLaunchParentRunRow',
    'TaskLaunchTransferredWorkspace',
    'TaskLaunchIntentRow',
    'TaskLaunchWorkgroupGate',
    'TaskLaunchCreatedEvent',
    'TaskLaunchSession',
    'TaskLaunchTransactions',
    'FusionLaunchTaskRow',
    'FusionLaunchReads',
    'ChildWorkgroupLaunchResources',
    'ChildExecutionLaunchDependencies',
    'FusionEngineTaskDependencies',
  ],
  [STORE]: [
    'createTaskLaunchSession',
    'createTaskLaunchTransactions',
    'createFusionLaunchReads',
    'ChildExecutionLaunchBinding',
    'createChildExecutionLaunchDependencies',
    'FusionEngineTaskBinding',
    'createFusionEngineTaskDependencies',
  ],
  [CODEC]: [
    'decodeTaskRepositoryMount',
    'StoredTaskRepositoryMount',
    'taskRepositoryMountIdentity',
  ],
  [HOST_SNAPSHOT]: ['buildWorkgroupHostSnapshot'],
}
const MOVED_NAMES = Object.values(MOVED).flat()
/**
 * Same-named declarations elsewhere that are other things: `platform/persistence/taskRepositorySurface.ts` keeps its own
 * private `StoredTaskRepositoryMount` alias (the platform cannot take a module's domain); collaboration's clarify, the
 * question board and the human gate preparation each have a private `validateCollaborators`-free vocabulary (none).
 */
const HOMONYMS: Readonly<Record<string, readonly string[]>> = {
  StoredTaskRepositoryMount: ['platform/persistence/taskRepositorySurface'],
}

/** The session's members (one HEAD call each, on the transaction) and the call each makes. */
const SESSION: readonly (readonly [string, string])[] = [
  [
    'ancestorLink',
    'const { tasks } = tablesOf(tx); return tx.select({ id: tasks.id, parentTaskId: tasks.parentTaskId }).from(tasks).where(eq(tasks.id, taskId)).limit(1);',
  ],
  ['lockTaskAggregateRoots', 'return lockTaskAggregateRoots(tx, taskIds);'],
  ['parent', '.from(tasks).where(eq(tasks.id, taskId)).limit(1);'],
  ['parentRun', '.from(nodeRuns).where(eq(nodeRuns.id, nodeRunId)).limit(1);'],
  ['workflowAnchors', 'return bindings.createWorkflowExecutionQueries(tx).summaries(workflowIds);'],
  ['activeUserIds', 'return bindings.memberAdmission.activeUsers(tx).activeUserIds(userIds);'],
  ['admitTransferredWorkspace', 'return admitTransferredWorkspace(tx, artifact);'],
  ['createTask', 'return createTaskCreationParticipantInTx(tx).create(input);'],
  ['seedMembers', 'return bindings.memberAdmission.seedMembers(tx).seed(rows);'],
  [
    'insertLaunchIntent',
    'const { taskExecutionIntents } = tablesOf(tx); return insertOne(tx, taskExecutionIntents, row);',
  ],
  [
    'resetWorkgroupGate',
    'const { workgroupTaskState } = tablesOf(tx); return tx.update(workgroupTaskState).set({ gateStatus: gate.gateStatus, dwStateJson: gate.dwStateJson, updatedAt: gate.updatedAt, }).where(eq(workgroupTaskState.taskId, taskId));',
  ],
  [
    'advanceBranchStartedAt',
    'const { tasks } = tablesOf(tx); return tx.update(tasks).set({ branchStartedAt: engineOf(tx).greatest(sql `coalesce(${tasks.branchStartedAt}, 0)`, sql `${occurredAt}`), }).where(eq(tasks.id, taskId));',
  ],
  ['appendTaskCreated', 'return appendTaskCreatedCommittedEvent(tx, input);'],
]
/** The fusion's reads (one HEAD call each, on the root handle). */
const FUSION_READS: readonly (readonly [string, string])[] = [
  [
    'workflowDocuments',
    'return bindings.createWorkflowExecutionQueries(db).documents(workflowIds);',
  ],
  ['activeUserIds', 'return bindings.memberAdmission.activeUsers(db).activeUserIds(userIds);'],
  [
    'task',
    'const { tasks } = tablesOf(db); return db.select({ status: tasks.status, errorSummary: tasks.errorSummary, worktreePath: taskReadColumns(db).worktreePath, baseCommit: taskReadColumns(db).baseCommit, }).from(tasks).where(eq(tasks.id, taskId)).limit(1);',
  ],
]

const slash = (path: string) => path.split('\\').join('/')
const parse = (path: string, text: string) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
const read = (rel: string) => readFileSync(join(SRC, `${rel}.ts`), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')
/** The code without its comments (printed from the syntax tree; strings kept), on one line, chains joined, spreads spaced. */
const code = (path: string, text: string) =>
  flat(ts.createPrinter({ removeComments: true }).printFile(parse(path, text)))
    .replace(/\s+\./g, '.')
    .replace(/,\.\.\./g, ', ...')
    .trim()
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
interface Site {
  readonly target: string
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
      out.push({ target: resolveSpecifier(node.arguments[0].text), typeOnly: false, names: ['*'] })
    ts.forEachChild(node, visit)
  }
  visit(parse(abs, text))
  return out
}

/** What an application, port or domain file may not take. */
function forbidden(rel: string, text: string): string[] {
  return specifiers(join(SRC, `${rel}.ts`), text)
    .filter(
      ({ target, typeOnly }) =>
        /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
        (/(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) &&
          !(typeOnly && /^modules\/[^/]+\/composition\/required-ports$/.test(target))) ||
        /^modules\/task-execution\/public(?:\/|$)/.test(target) ||
        /^db(?:\/|$)/.test(target) ||
        /^(?:drizzle-orm|hono|bun:sqlite)(?:\/|$)/.test(target) ||
        /^(?:node:)?(?:fs|fs\/promises|child_process|path|timers)$/.test(target) ||
        /^platform\/persistence(?:\/|$)/.test(target) ||
        /^platform\/websocket(?:\/|$)/.test(target) ||
        /^platform\/events\/committed\/(?:runtime|committedEventReads)$/.test(target) ||
        target === 'bootstrap/persistenceSchema',
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Persistence row types and handles, statement builders, primitives and protocols (comments removed). */
const STATEMENT_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['PersistenceTables', /\bPersistenceTables\b/],
  ['PersistenceDb', /\bPersistence(?:Db|Tx)\b/],
  ['$inferSelect', /\$infer(?:Select|Insert)\b/],
  ['tablesOf(', /\btablesOf\(/],
  ['.select(', /\b(?:db|tx|transaction)\.select(?:Distinct)?\(/],
  ['.update(', /\b(?:db|tx|transaction)\.update\(/],
  ['.insert(', /\b(?:db|tx|transaction)\.insert\(/],
  ['insertOne(', /\binsertOne\(/],
  ['engineOf(', /\bengineOf\(/],
  ['databaseSessionFor(', /\bdatabaseSessionFor\(/],
  ['withSerializableTaskExecution(', /\bwithSerializableTaskExecution\b/],
  ['lockTaskAggregateRoots(', /\blockTaskAggregateRoots\(tx/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
  ['admitTransferredWorkspace(tx', /\badmitTransferredWorkspace\(tx/],
  ['appendTaskCreatedCommittedEvent(', /\bappendTaskCreatedCommittedEvent\b/],
  ['publishCommittedEventsAfterCommit(', /\bpublishCommittedEventsAfterCommit\b/],
  ['taskReadColumns(', /\btaskReadColumns\b/],
  ['createWorkflowExecutionQueries(', /\bcreateWorkflowExecutionQueries\(/],
  ['memberAdmission', /\bmemberAdmission\b/],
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
/** A top-level function's code, comments removed (empty when absent). */
function functionBody(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  return fn === undefined ? '' : code(`${rel}#${name}`, fn.getText(sf))
}
/** `new XxxError(…` sites of a body, in order (class and the first argument's text). */
const errorSites = (body: string): string[] =>
  (body.match(/\bnew \w*Error\((?:'[^']*'|`[^`]*`|[\w.]+)/g) ?? []).map((site) =>
    site.replace(/^new (\w+)\(/, '$1 '),
  )
/** The members of the object literal a factory builds (method declarations and property assignments). */
function factoryMembers(
  rel: string,
  text: string,
  factory: string,
): Map<string, { readonly async: boolean; readonly body: string }> {
  const sf = parse(rel, text)
  const out = new Map<string, { async: boolean; body: string }>()
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === factory,
  )
  if (fn?.body === undefined) return out
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node) && ts.isCallExpression(node.parent)) {
      for (const property of node.properties) {
        const name = property.name?.getText(sf) ?? '?'
        if (ts.isMethodDeclaration(property) && property.body !== undefined)
          out.set(name, {
            async:
              ts.getModifiers(property)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ??
              false,
            body: code(name, property.body.getText(sf)).replace(/^\{ | \}$/g, ''),
          })
        else
          out.set(name, {
            async: ts.isPropertyAssignment(property)
              ? /^async\b/.test(property.initializer.getText(sf))
              : false,
            body: code(name, property.getText(sf)),
          })
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(fn.body, visit)
  return out
}
/** The inline callbacks a function hands to `<callee>(…)`, in source order (code, no comments). */
function inlineCallbacks(rel: string, text: string, fnName: string, callee: string): string[] {
  const sf = parse(rel, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === fnName,
  )
  const out: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(sf) === callee) {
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
/** Positions of anchors in a body; a finding for each anchor missing or out of order. */
function orderFindings(label: string, body: string, anchors: readonly string[]): string[] {
  const findings: string[] = []
  let last = -1
  for (const anchor of anchors) {
    const at = body.indexOf(anchor, last + 1)
    if (at < 0) {
      findings.push(`${label}: '${anchor}' missing or out of order`)
      continue
    }
    last = at
  }
  return findings
}

// ---------------------------------------------------------------------------------------------- judgements
/** Each moved or new name declared once, in its file; nothing takes or re-creates an old file. */
function placementFindings(
  corpus: readonly { readonly abs: string; readonly rel: string; readonly text: string }[],
): string[] {
  const findings: string[] = []
  const declared = new Map<string, string[]>()
  for (const { abs, rel, text } of corpus) {
    if (OLD_FILES.includes(rel)) findings.push(`forwarding module ${rel}`)
    for (const name of declaredNames(abs, text))
      if (MOVED_NAMES.includes(name)) declared.set(name, [...(declared.get(name) ?? []), rel])
    for (const site of specifiers(abs, text))
      if (OLD_FILES.includes(site.target)) findings.push(`${rel} takes ${site.target}`)
  }
  for (const [rel, names] of Object.entries(MOVED))
    for (const name of names) {
      const got = (declared.get(name) ?? []).sort()
      const want = [rel, ...(HOMONYMS[name] ?? [])].sort()
      if (JSON.stringify(got) !== JSON.stringify(want))
        findings.push(`${name}: declared in ${got.join(', ') || 'nothing'}`)
    }
  return findings
}

/** The child launch: HEAD's order, draws, callback and after-commit sequence. */
function childFindings(text: string): string[] {
  const body = functionBody(CHILD, text, 'launchPreparedChild')
  const findings: string[] = []
  findings.push(
    ...orderFindings('child', body, [
      "space.spaceKind !== 'inherited' || space.earlyError !== null || space.repos.length === 0 || space.cleanup.taskId !== space.taskId",
      "throw new ValidationError('child-materialized-space-invalid'",
      'const taskId = space.taskId',
      'const intentId = (dependencies.id ?? ulid)()',
      'const occurredAt = (dependencies.now ?? Date.now)()',
      'const primary = space.repos[0]',
      "if (primary === undefined) throw new Error('child-materialized-space-missing-primary-repo')",
      'const eventRef = await dependencies.transactions.serializable(async (session) => {',
      "space.cleanup.state = 'committed'",
      'await dependencies.publishAfterCommit(eventRef === null ? [] : [eventRef])',
      'await dependencies.coordinatorFactory.coordinatorFor({',
      "runConfig: { kind: 'inherit-parent', parent: request.runtime.runConfig }, failure: CHILD_LAUNCH_FAILURE, engine: request.schedulerDriver,",
      ".submit({ taskId, intentId, completionMode: 'background', })",
    ]),
  )
  // One publication, one drive profile and one submission, in that order (the receipt is not looked at).
  for (const marker of [
    'dependencies.publishAfterCommit(',
    '.coordinatorFor(',
    '.submit(',
    'space.cleanup.state = ',
  ])
    if (count(body, marker) !== 1) findings.push(`${marker} ${count(body, marker)} times`)
  if (/\breceipt\b/.test(body)) findings.push('the child looks at the receipt')
  // Nothing is awaited between the draws and the transaction.
  const beforeTransaction = body.slice(0, body.indexOf('dependencies.transactions.serializable('))
  if (count(beforeTransaction, 'await ') !== 1)
    findings.push('something is awaited before the transaction')
  const callbacks = inlineCallbacks(
    CHILD,
    text,
    'launchPreparedChild',
    'dependencies.transactions.serializable',
  )
  if (callbacks.length !== 1 || callbacks[0] === '<not an inline callback>')
    findings.push('not one inline serializable callback')
  const callback = callbacks[0] ?? ''
  if (/\bdependencies\b/.test(callback)) findings.push('the callback touches the dependencies')
  if (/\bDate\.now\b|\bulid\b/.test(callback)) findings.push('a draw inside the callback')
  // The cleanup state is the caller's commit receipt: marked after the transaction returns, never inside the callback
  // (there it would read 'committed' when the COMMIT itself fails; the order anchors alone cannot tell).
  if (/\bspace\.cleanup\.state\b/.test(callback))
    findings.push('the cleanup state marked in the callback')
  findings.push(
    ...orderFindings('child transaction', callback, [
      'const ancestorIds: string[] = []',
      'let cursor: string | null = request.parentTaskId',
      'for (let depth = 0; cursor !== null && depth < 64; depth += 1) {',
      'await session.ancestorLink(cursor))[0]',
      'if (!ancestor || ancestorIds.includes(ancestor.id)) break',
      'ancestorIds.push(ancestor.id)',
      'cursor = ancestor.parentTaskId',
      'await session.lockTaskAggregateRoots(ancestorIds)',
      'const parent = (await session.parent(request.parentTaskId))[0]',
      "throw new NotFoundError('parent-task-not-found'",
      'const parentRun = (await session.parentRun(request.parentNodeRunId))[0]',
      "throw new NotFoundError('parent-node-run-not-found'",
      'assertParentAdmission(request, parent, parentRun)',
      'if ((parent.gitUserName === null) !== (parent.gitUserEmail === null)) {',
      "throw new ConflictError('git-identity-snapshot-invalid'",
      "if (prepared.subject.subject.kind === 'workflow') {",
      'if (definitionHost(prepared.subject.subject.sourceId) !== null) {',
      "throw new NotFoundError('workflow-not-found'",
      'await session.workflowAnchors([prepared.subject.subject.sourceId]).then((rows) => rows.map((row) => ({ id: row.id }))))[0]',
      "throw new NotFoundError('workflow-not-found'",
      'const members = await activeCollaborators(session, parent.ownerUserId, prepared.collaborators)',
      'const continuationSlotKey = parentRun.continuationSlotKey ?? `legacy-call:${request.parentNodeRunId}`',
      "const branch = space.branch === '' ? `agent-workflow/${taskId}` : space.branch",
      "await session.admitTransferredWorkspace({ kind: 'call', taskId, worktreePath: space.worktreePath, baseCommit: space.baseCommit, ownerRef: request.parentNodeRunId, })",
      'const { executionLineageId, lineageSlotPathJson } = await session.createTask({',
      'catalogVisibility: parent.catalogVisibility',
      'decodeTaskRepositoryMount({...repo, workingBranch: null, readonlyDirtyCount: null })',
      'if (members.length > 0) {',
      "throw new ConflictError('child-collaborator-owner-missing'",
      'await session.seedMembers(members.map((userId) => {',
      'await session.insertLaunchIntent({',
      'if (prepared.subject.workgroup !== null) {',
      "await session.resetWorkgroupGate(taskId, { gateStatus: 'idle',",
      'for (const ancestorId of [...ancestorIds].sort()) { await session.advanceBranchStartedAt(ancestorId, occurredAt); }',
      "return await session.appendTaskCreated({ taskId, status: 'pending', errorSummary: null, occurredAt, })",
    ]),
  )
  // The owner rule before the member read.
  const members = functionBody(CHILD, text, 'activeCollaborators')
  findings.push(
    ...orderFindings('members', members, [
      'if (ownerUserId === null) return []',
      'if (requested.length === 0) return []',
      'const active = new Set(await session.activeUserIds(requested))',
      "throw new ValidationError('invalid-collaborator'",
    ]),
  )
  // Clock and id: one of each, through the seams, nowhere else in the file.
  const file = code(CHILD, text)
  // `import { ulid } from 'ulid'` names it twice; the draw is the third and last.
  if (count(file, '(dependencies.id ?? ulid)()') !== 1 || count(file, 'ulid') !== 3)
    findings.push('id draws')
  if (count(file, '(dependencies.now ?? Date.now)()') !== 1 || count(file, 'Date.now') !== 1)
    findings.push('clock draws')
  if (/performance\.now\(|new Date\(\)|setTimeout\(/.test(file)) findings.push('another draw')
  return findings
}

/** The child launch's error construction sites per function (HEAD: 14 coded, 2 plain). */
const CHILD_ERRORS: Readonly<Record<string, readonly string[]>> = {
  prepareWorkflowSubject: [
    "ValidationError 'execution-ref-mismatch'",
    "Error 'schema'",
    "ValidationError 'workflow-call-ref-missing'",
  ],
  prepareWorkgroupSubject: [
    "ValidationError 'workgroup-frozen-identity-mismatch'",
    "ValidationError 'workgroup-not-ready'",
    "ValidationError 'workgroup-not-ready'",
  ],
  activeCollaborators: ["ValidationError 'invalid-collaborator'"],
  assertParentAdmission: ['ConflictError issue.code'],
  launchPreparedChild: [
    "ValidationError 'child-materialized-space-invalid'",
    "Error 'child-materialized-space-missing-primary-repo'",
    "NotFoundError 'parent-task-not-found'",
    "NotFoundError 'parent-node-run-not-found'",
    "ConflictError 'git-identity-snapshot-invalid'",
    "NotFoundError 'workflow-not-found'",
    "NotFoundError 'workflow-not-found'",
    "ConflictError 'child-collaborator-owner-missing'",
  ],
  createChildExecutionLaunchOperations: [],
}
const FUSION_ERRORS: Readonly<Record<string, readonly string[]>> = {
  launchInFusionWorkspace: [],
  releaseFusionWorkspace: [],
  validateCollaborators: ["ValidationError 'task-collaborator-invalid'"],
  insertFusionTask: ["ValidationError 'workflow-not-found'"],
  createFusionEngineTaskOperations: [
    "ConflictError 'task-launch-not-attached'",
    "Error 'fusion engine task has no baseline commit'",
  ],
}
function errorFindings(
  rel: string,
  text: string,
  expected: Readonly<Record<string, readonly string[]>>,
) {
  const findings: string[] = []
  for (const [fn, sites] of Object.entries(expected)) {
    const actual = errorSites(functionBody(rel, text, fn))
    if (JSON.stringify(actual) !== JSON.stringify(sites))
      findings.push(`${fn}: ${actual.join(' | ')}`)
  }
  const total = errorSites(code(rel, text)).length
  const listed = Object.values(expected).flat().length
  if (total !== listed) findings.push(`${total} construction sites in the file, ${listed} listed`)
  return findings
}

/** The fusion: the reads before the transaction, the draws right before it, the callback, the release path. */
function fusionFindings(text: string): string[] {
  const findings: string[] = []
  const insert = functionBody(FUSION, text, 'insertFusionTask')
  findings.push(
    ...orderFindings('fusion', insert, [
      'const workflowRows = await dependencies.reads.workflowDocuments([command.workflowId]).then((rows) => rows.map((row) => ({ id: row.id, definition: row.definition, version: row.version })))',
      "throw new ValidationError('workflow-not-found'",
      'const memberIds = await validateCollaborators(dependencies.reads, command)',
      'const now = Date.now()',
      'const intentId = ulid()',
      'const eventRefs = await dependencies.transactions.serializable(async (session) => {',
      'await dependencies.publishAfterCommit(eventRefs)',
      'return intentId',
    ]),
  )
  const callbacks = inlineCallbacks(
    FUSION,
    text,
    'insertFusionTask',
    'dependencies.transactions.serializable',
  )
  if (callbacks.length !== 1 || callbacks[0] === '<not an inline callback>')
    findings.push('not one inline serializable callback')
  const callback = callbacks[0] ?? ''
  if (/\bdependencies\b|\bDate\.now\b|\bulid\b/.test(callback))
    findings.push('the callback touches the dependencies or draws')
  findings.push(
    ...orderFindings('fusion transaction', callback, [
      "await session.admitTransferredWorkspace({ kind: 'fusion', taskId: command.taskId, worktreePath: workspace.worktreePath, baseCommit: workspace.baseCommit, ownerRef: command.taskId, })",
      'const { lineageSlotPathJson: slotPathJson } = await session.createTask({',
      "launch: { kind: 'root', launchOrigin: command.initiator }",
      'await session.seedMembers(memberIds.map((userId) => ({',
      'await session.insertLaunchIntent({',
      'const eventRef = await session.appendTaskCreated({',
      'return eventRef === null ? [] : [eventRef]',
    ]),
  )
  const validate = functionBody(FUSION, text, 'validateCollaborators')
  if (!validate.includes('const activeIds = new Set(await reads.activeUserIds(userIds))'))
    findings.push('the member check is not the root read')
  const lane = functionBody(FUSION, text, 'launchInFusionWorkspace')
  findings.push(
    ...orderFindings('fusion lane', lane, [
      'const workspace = await input.workspaces.prepare(input.request)',
      'try { await input.launch(workspace); }',
      'catch (error) {',
      'if (!(await input.admitted().catch(() => true))) {',
      "await input.workspaces.release({ taskId: input.request.taskId, worktreePath: workspace.worktreePath, mode: 'abandon', }).catch(() => undefined)",
      'throw error',
    ]),
  )
  const factory = functionBody(FUSION, text, 'createFusionEngineTaskOperations')
  findings.push(
    ...orderFindings('fusion operations', factory, [
      'const rows = await dependencies.reads.task(taskId)',
      'return rows[0] ?? null',
      'const intentId = await insertFusionTask(dependencies, command, workspace)',
      "const receipt = await dependencies.coordinator.submit({ taskId: command.taskId, intentId, completionMode: command.completionMode ?? 'background', })",
      "if (receipt.kind === 'not-attached') {",
      'admitted: async () => (await loadTask(command.taskId)) !== null',
      'launch: (workspace) => launchPrepared(command, workspace)',
      'load: loadTask',
      "if (task.baseCommit === null) throw new Error('fusion engine task has no baseline commit')",
      'return await dependencies.workspaces.collect({ taskId, worktreePath: task.worktreePath, baseCommit: task.baseCommit, })',
      'await releaseFusionWorkspace(dependencies.workspaces, task === null ? null : { taskId, worktreePath: task.worktreePath })',
      "await dependencies.cancellation.cancel({ taskId, cause: { kind: 'user' } })",
    ]),
  )
  const file = code(FUSION, text)
  if (count(file, 'Date.now()') !== 1 || count(file, 'ulid()') !== 1)
    findings.push('clock or id draws')
  if (/performance\.now\(|new Date\(\)|setTimeout\(/.test(file)) findings.push('another draw')
  return findings
}

/** The store: one HEAD call per member, on the handle HEAD used; the runner forwards inline once; nothing decides. */
function storeFindings(text: string): string[] {
  const findings: string[] = []
  const session = factoryMembers(STORE, text, 'createTaskLaunchSession')
  if (JSON.stringify([...session.keys()]) !== JSON.stringify(SESSION.map(([name]) => name)))
    findings.push(`session members: ${[...session.keys()].join(', ')}`)
  for (const [name, call] of SESSION) {
    const entry = session.get(name)
    if (entry === undefined) continue
    if (entry.async) findings.push(`${name}: async`)
    if (/\.then\(|\bif \(|\bfor \(|\bthrow\b|\bawait\b|\?/.test(entry.body.replace(/\?\?/g, '')))
      findings.push(`${name}: decides or waits`)
    if (!/\btx\b/.test(entry.body) || /\bdb\b/.test(entry.body))
      findings.push(`${name}: not on the transaction`)
    if (!entry.body.endsWith(call)) findings.push(`${name}: not HEAD's call`)
  }
  const reads = factoryMembers(STORE, text, 'createFusionLaunchReads')
  if (JSON.stringify([...reads.keys()]) !== JSON.stringify(FUSION_READS.map(([name]) => name)))
    findings.push(`fusion reads: ${[...reads.keys()].join(', ')}`)
  for (const [name, call] of FUSION_READS) {
    const entry = reads.get(name)
    if (entry === undefined) continue
    if (entry.async || /\.then\(|\bawait\b|\bthrow\b/.test(entry.body))
      findings.push(`${name}: decides or waits`)
    if (!/\bdb\b/.test(entry.body) || /\btx\b/.test(entry.body))
      findings.push(`${name}: not on the root handle`)
    if (!entry.body.endsWith(call)) findings.push(`${name}: not HEAD's call`)
  }
  const runner = functionBody(STORE, text, 'createTaskLaunchTransactions')
  if (
    count(
      runner,
      'serializable: <T>(body: (session: TaskLaunchSession) => Promise<T>): Promise<T> => withSerializableTaskExecution(db, async (tx) => body(createTaskLaunchSession(tx, bindings)))',
    ) !== 1
  )
    findings.push('the runner does not forward inline once')
  const file = code(STORE, text)
  if (count(file, 'withSerializableTaskExecution(') !== 1)
    findings.push('another serializable primitive call')
  for (const factory of [
    'createChildExecutionLaunchDependencies',
    'createFusionEngineTaskDependencies',
  ])
    if (
      !functionBody(STORE, text, factory).includes(
        'publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(input.db, eventRefs)',
      )
    )
      findings.push(`${factory}: the publication is not on the root handle`)
  findings.push(...decisions(STORE, text))
  return findings
}

/** The wiring: the application factories over the store's dependency factories, without control flow. */
function wiringFindings(participants: string, provider: string): string[] {
  const findings: string[] = []
  const p = code(PARTICIPANTS, participants)
  const child =
    /const childLaunch = createChildExecutionLaunchOperations\(createChildExecutionLaunchDependencies\(\{ db: input\.db, createWorkflowExecutionQueries: input\.createWorkflowExecutionQueries, coordinatorFactory: input\.coordinatorFactory, workgroup: input\.childLaunchWorkgroup, memberAdmission: input\.memberAdmission, \}\)\);/
  if (!child.test(p))
    findings.push('the participant does not build the child launch over the store')
  const fusion =
    /fusion: createFusionEngineTaskOperations\(createFusionEngineTaskDependencies\(\{ db, createWorkflowExecutionQueries: dependencies\.createWorkflowExecutionQueries, \.\.\.dependencies\.fusion, memberAdmission: dependencies\.memberAdmission, coordinator: dependencies\.coordinatorFactory\.session, cancellation, \}\)\),/
  if (!fusion.test(code(PROVIDER, provider)))
    findings.push('the provider runtime does not build the fusion over the store')
  for (const [rel, text] of [
    [PARTICIPANTS, participants],
    [PROVIDER, provider],
  ] as const)
    for (const site of specifiers(join(SRC, `${rel}.ts`), text))
      if (OLD_FILES.includes(site.target)) findings.push(`${rel} takes ${site.target}`)
  return findings
}

// ---------------------------------------------------------------------------------------------- tests
const childText = read(CHILD)
const fusionText = read(FUSION)
const storeText = read(STORE)

describe('RFC-695 ① placement', () => {
  test('the three launch files and the infrastructure codec are gone; the new files are in place', () => {
    for (const rel of OLD_FILES)
      expect([rel, existsSync(join(SRC, `${rel}.ts`))]).toEqual([rel, false])
    for (const rel of [CHILD, FUSION, PORT, STORE, CODEC])
      expect([rel, existsSync(join(SRC, `${rel}.ts`))]).toEqual([rel, true])
  })

  test(
    'each moved or new name is declared once, in its file (no forwarding module, no second host snapshot)',
    () => {
      const files = walk(SRC)
      expect(files.length).toBeGreaterThanOrEqual(3000)
      expect(
        placementFindings(
          files.map((abs) => ({ abs, rel: srcPath(abs), text: readFileSync(abs, 'utf8') })),
        ),
      ).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('negative control: a second declaration, a forwarding module, an old import', () => {
    const probe = (rel: string, text: string) => ({ abs: join(SRC, `${rel}.ts`), rel, text })
    const base = [CHILD, FUSION, PORT, STORE, CODEC, HOST_SNAPSHOT].map((rel) =>
      probe(rel, read(rel)),
    )
    expect(placementFindings(base)).toEqual([
      'StoredTaskRepositoryMount: declared in modules/task-execution/domain/taskRepositoryCodec',
    ])
    const findings = placementFindings([
      ...base,
      probe(
        `${TE}infrastructure/probe`,
        "import { decodeTaskRepositoryMount } from './taskRepositoryCodec'\n" +
          'export function buildWorkgroupHostSnapshot() {}\n',
      ),
      probe(
        `${TE}infrastructure/childExecutionLaunchOperations`,
        "export { createChildExecutionLaunchOperations } from '../application/launch/childTaskLaunch'\n",
      ),
    ])
    expect(findings).toEqual(
      expect.arrayContaining([
        `${TE}infrastructure/probe takes ${TE}infrastructure/taskRepositoryCodec`,
        `buildWorkgroupHostSnapshot: declared in ${HOST_SNAPSHOT}, ${TE}infrastructure/probe`,
      ]),
    )
    expect(findings.some((finding) => finding.startsWith('forwarding module'))).toBe(true)
  })

  test('the participants factory and the provider runtime call the application factories over the store', () => {
    expect(wiringFindings(read(PARTICIPANTS), read(PROVIDER))).toEqual([])
    // The fusion use case is not in knowledge-evolution's adapter file (rfc560 pins its two exports).
    expect(declaredNames(ADAPTER, read(ADAPTER))).toEqual([])
  })

  test('negative control: an inlined dependency record, a branch in the wiring, an old import', () => {
    const participants = read(PARTICIPANTS)
    const provider = read(PROVIDER)
    expect(
      wiringFindings(
        participants.replace(
          'createChildExecutionLaunchOperations(\n    createChildExecutionLaunchDependencies({',
          'createChildExecutionLaunchOperations({ ...createChildExecutionLaunchDependencies({',
        ),
        provider,
      ),
    ).toContain('the participant does not build the child launch over the store')
    expect(
      wiringFindings(
        participants,
        provider.replace(
          'coordinator: dependencies.coordinatorFactory.session,\n        cancellation,',
          'coordinator: dependencies.coordinatorFactory.session,\n        cancellation: cancellation ?? undefined,',
        ),
      ),
    ).toContain('the provider runtime does not build the fusion over the store')
    expect(
      wiringFindings(
        `import { x } from './childExecutionLaunchOperations'\n${participants}`,
        provider,
      ),
    ).toContain(`${PARTICIPANTS} takes ${TE}infrastructure/childExecutionLaunchOperations`)
    // The adapter file declares nothing: a use case placed there would be seen.
    expect(
      declaredNames(ADAPTER, 'export function createFusionEngineTaskOperations() {}\n'),
    ).toEqual(['createFusionEngineTaskOperations'])
  })
})

describe('RFC-695 ② layering', () => {
  test('the application, port and domain files take no infrastructure, persistence or publication, and hold no state', () => {
    for (const rel of APPLICATION) {
      const text = read(rel)
      expect([rel, forbidden(rel, text)]).toEqual([rel, []])
      expect([rel, statementMarkers(rel, text)]).toEqual([rel, []])
      expect([rel, moduleState(rel, text)]).toEqual([rel, []])
    }
  })

  test('negative control: an infrastructure import, a table, a primitive, a runtime publication, a module variable', () => {
    expect(forbidden(CHILD, "import { a } from '../../infrastructure/taskLaunchStore'\n")).toEqual([
      `${CHILD} -> ${TE}infrastructure/taskLaunchStore`,
    ])
    expect(forbidden(FUSION, "import { eq } from 'drizzle-orm'\n")).toHaveLength(1)
    expect(
      forbidden(
        PORT,
        "import type { PersistenceTables } from '@/platform/persistence/sessionTables'\n",
      ),
    ).toHaveLength(1)
    expect(
      forbidden(
        CHILD,
        "import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'\n",
      ),
    ).toHaveLength(1)
    expect(statementMarkers(CHILD, 'const t = tablesOf(x)')).toEqual([`${CHILD}: tablesOf(`])
    expect(statementMarkers(FUSION, 'type R = PersistenceTables["tasks"]')).toContain(
      `${FUSION}: PersistenceTables`,
    )
    expect(statementMarkers(CHILD, 'await withSerializableTaskExecution(db, f)')).toContain(
      `${CHILD}: withSerializableTaskExecution(`,
    )
    expect(statementMarkers(FUSION, 'x.memberAdmission.activeUsers(db)')).toContain(
      `${FUSION}: memberAdmission`,
    )
    expect(moduleState(CHILD, 'let cache = 1\nconst seen = new Map()\n')).toEqual([
      'let cache',
      'state seen',
    ])
  })
})

describe('RFC-695 ③ the statements live in the store', () => {
  test('thirteen session members and three fusion reads, one HEAD call each; one inline runner; nothing decides', () => {
    expect(storeFindings(storeText)).toEqual([])
  })

  test('negative control: an async member, a decision, the root handle in the session, a moved read, a second primitive', () => {
    const findings = (from: string, to: string) => {
      expect(storeText.includes(from), from).toBe(true)
      return storeFindings(storeText.replace(from, to))
    }
    expect(findings('    ancestorLink(taskId) {', '    async ancestorLink(taskId) {')).toContain(
      'ancestorLink: async',
    )
    expect(
      findings(
        'return bindings.memberAdmission.activeUsers(tx).activeUserIds(userIds)',
        'return bindings.memberAdmission.activeUsers(tx).activeUserIds(userIds).then((ids) => ids)',
      ),
    ).toContain('activeUserIds: decides or waits')
    expect(
      findings(
        'return bindings.createWorkflowExecutionQueries(tx).summaries(workflowIds)',
        'return bindings.createWorkflowExecutionQueries(db).summaries(workflowIds)',
      ),
    ).toContain('workflowAnchors: not on the transaction')
    expect(
      findings(
        '      return bindings.memberAdmission.activeUsers(db).activeUserIds(userIds)',
        '      return bindings.memberAdmission.activeUsers(tx).activeUserIds(userIds)',
      ),
    ).toContain('activeUserIds: not on the root handle')
    expect(
      findings(
        '        .where(eq(tasks.id, taskId))\n        .limit(1)\n    },\n    lockTaskAggregateRoots',
        '        .where(eq(tasks.id, taskId))\n    },\n    lockTaskAggregateRoots',
      ),
    ).toContain("ancestorLink: not HEAD's call")
    expect(
      findings(
        '      return tx\n        .update(tasks)\n        .set({',
        '      const target = tasks\n      return tx\n        .update(target)\n        .set({',
      ),
    ).toContain("advanceBranchStartedAt: not HEAD's call")
    expect(
      findings(
        'withSerializableTaskExecution(db, async (tx) => body(createTaskLaunchSession(tx, bindings)))',
        'withSerializableTaskExecution(db, (tx) => body(createTaskLaunchSession(tx, bindings)))',
      ),
    ).toContain('the runner does not forward inline once')
    expect(
      findings(
        'publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(input.db, eventRefs),\n    ...(input.id',
        'publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(eventRefs as never, eventRefs),\n    ...(input.id',
      ),
    ).toContain('createChildExecutionLaunchDependencies: the publication is not on the root handle')
    expect(
      findings(
        '    appendTaskCreated(input) {\n',
        "    appendTaskCreated(input) {\n      if (input.taskId === '') throw new Error('x')\n",
      ),
    ).toEqual(expect.arrayContaining(['throw', 'new Error']))
  })
})

describe('RFC-695 ④ the child launch keeps HEAD’s order, draws and after-commit sequence', () => {
  test('the order, one inline callback without dependencies or draws, the walk inside it, sorted branch starts', () => {
    expect(childFindings(childText)).toEqual([])
  })

  test('the error construction sites per function (14 coded, 2 plain)', () => {
    expect(errorFindings(CHILD, childText, CHILD_ERRORS)).toEqual([])
    const sites = Object.values(CHILD_ERRORS).flat()
    expect(sites.filter((site) => site.startsWith('Error '))).toHaveLength(2)
    expect(sites.filter((site) => !site.startsWith('Error '))).toHaveLength(14)
  })

  test('negative control: the walk before the transaction, locks after the parent, unsorted starts, the cleanup after the publication, the submission first, extra draws, an error class', () => {
    const findings = (from: string, to: string) => {
      expect(childText.includes(from), from).toBe(true)
      return childFindings(childText.replace(from, to))
    }
    // The cleanup state marked after the publication.
    expect(
      findings(
        "  space.cleanup.state = 'committed'\n  await dependencies.publishAfterCommit(eventRef === null ? [] : [eventRef])\n",
        "  await dependencies.publishAfterCommit(eventRef === null ? [] : [eventRef])\n  space.cleanup.state = 'committed'\n",
      ).length,
    ).toBeGreaterThan(0)
    // The lock after the parent read.
    expect(
      findings(
        '    await session.lockTaskAggregateRoots(ancestorIds)\n    const parent = (await session.parent(request.parentTaskId))[0]\n',
        '    const parent = (await session.parent(request.parentTaskId))[0]\n    await session.lockTaskAggregateRoots(ancestorIds)\n',
      ).length,
    ).toBeGreaterThan(0)
    // The ancestors' branch starts in walk order.
    expect(
      findings(
        'for (const ancestorId of [...ancestorIds].sort()) {',
        'for (const ancestorId of ancestorIds) {',
      ).length,
    ).toBeGreaterThan(0)
    // The walk's limit or repeat check changed.
    expect(findings('depth < 64', 'depth < 65').length).toBeGreaterThan(0)
    expect(findings('|| ancestorIds.includes(ancestor.id)', '').length).toBeGreaterThan(0)
    // A draw inside the callback, an extra draw, an await before the transaction.
    expect(
      findings(
        '      occurredAt,\n    })\n  })\n',
        '      occurredAt: Date.now(),\n    })\n  })\n',
      ),
    ).toEqual(expect.arrayContaining(['a draw inside the callback', 'clock draws']))
    expect(
      findings(
        "  if (primary === undefined) throw new Error('child-materialized-space-missing-primary-repo')\n",
        "  if (primary === undefined) throw new Error('child-materialized-space-missing-primary-repo')\n  await Promise.resolve()\n",
      ),
    ).toContain('something is awaited before the transaction')
    expect(findings('(dependencies.id ?? ulid)()', 'ulid()')).toContain('id draws')
    // A dependency inside the callback.
    expect(
      findings(
        'const members = await activeCollaborators(session, parent.ownerUserId, prepared.collaborators)',
        'const members = await activeCollaborators(session, parent.ownerUserId, [...prepared.collaborators, ...(dependencies.id === undefined ? [] : [])])',
      ),
    ).toContain('the callback touches the dependencies')
    // The owner rule after the member read.
    expect(
      findings('  if (ownerUserId === null) return []\n', '  const early = ownerUserId === null\n')
        .length,
    ).toBeGreaterThan(0)
    // The cleanup state marked inside the callback, before COMMIT.
    expect(
      findings(
        "      occurredAt,\n    })\n  })\n\n  space.cleanup.state = 'committed'\n",
        "      occurredAt,\n    }).finally(() => {\n      space.cleanup.state = 'committed'\n    })\n  })\n\n",
      ),
    ).toContain('the cleanup state marked in the callback')
    // The submission before the publication.
    expect(
      findings(
        "  space.cleanup.state = 'committed'\n",
        "  space.cleanup.state = 'committed'\n  await dependencies.coordinatorFactory.coordinatorFor({}).submit({ taskId, intentId, completionMode: 'background' })\n",
      ).length,
    ).toBeGreaterThan(0)
    // An error class changed.
    const swapped = childText.replace(
      "throw new ConflictError(\n        'git-identity-snapshot-invalid'",
      "throw new ValidationError(\n        'git-identity-snapshot-invalid'",
    )
    expect(swapped).not.toBe(childText)
    expect(errorFindings(CHILD, swapped, CHILD_ERRORS)).toHaveLength(1)
  })
})

describe('RFC-695 ⑤ the fusion keeps HEAD’s reads, draws, callback and release path', () => {
  test('reads before the transaction, clock then id right before it, the callback order, the abandon release', () => {
    expect(fusionFindings(fusionText)).toEqual([])
    expect(errorFindings(FUSION, fusionText, FUSION_ERRORS)).toEqual([])
  })

  test('negative control: a read inside the transaction, the draws swapped, the event wrapped outside, a release on every failure, the 409 dropped', () => {
    const findings = (from: string, to: string) => {
      expect(fusionText.includes(from), from).toBe(true)
      return fusionFindings(fusionText.replace(from, to))
    }
    expect(
      findings(
        '  const now = Date.now()\n  const intentId = ulid()\n',
        '  const intentId = ulid()\n  const now = Date.now()\n',
      ).length,
    ).toBeGreaterThan(0)
    expect(
      findings(
        '    return eventRef === null ? [] : [eventRef]\n  })\n  await dependencies.publishAfterCommit(eventRefs)\n',
        '    return eventRef\n  })\n  await dependencies.publishAfterCommit(eventRefs === null ? [] : [eventRefs])\n',
      ).length,
    ).toBeGreaterThan(0)
    expect(
      findings('    if (!(await input.admitted().catch(() => true))) {\n', '    if (true) {\n')
        .length,
    ).toBeGreaterThan(0)
    expect(findings('.catch(() => undefined)', '').length).toBeGreaterThan(0)
    expect(
      findings(
        "    if (receipt.kind === 'not-attached') {\n",
        "    if (receipt.kind === ('never' as string)) {\n",
      ).length,
    ).toBeGreaterThan(0)
    expect(
      findings(
        '  const memberIds = await validateCollaborators(dependencies.reads, command)\n',
        '  const memberIds = await validateCollaborators({ ...dependencies.reads }, command)\n',
      ).length,
    ).toBeGreaterThan(0)
    expect(
      findings(
        "      kind: 'fusion',\n      taskId: command.taskId,\n",
        "      kind: 'fusion',\n      taskId: Date.now() > 0 ? command.taskId : '',\n",
      ),
    ).toContain('the callback touches the dependencies or draws')
  })
})

describe('RFC-695 corpus', () => {
  test('the guard reads real files of real size', () => {
    expect(childText.length).toBeGreaterThan(10_000)
    expect(fusionText.length).toBeGreaterThan(5_000)
    expect(storeText.length).toBeGreaterThan(5_000)
  })
})
