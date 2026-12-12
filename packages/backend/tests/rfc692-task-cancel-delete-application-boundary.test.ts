// RFC-692 (RFC-294 S15 batch 8) — the task cancel and the task delete live in task-execution's application;
// `infrastructure/taskDelete.ts` is deleted.
//
// HEAD 1ac7db6 held the cancel (`cancelTaskProjection`: the review mutation slot reserved first, the prune decision, the
// serializable transaction in an eight-attempt retry loop, the publication, the stop request and its five-second wait,
// the recovery mark, the cascade into the children) in `infrastructure/childTaskLifecycleParticipant.ts`, and the delete
// (the front gates, the cleanup plan, the terminal maintenance claim, the write semaphore, the transaction, the cleanup and
// the `task.deleted` frames) in `infrastructure/taskDelete.ts` — the statements woven into the use cases (RFC-294 proposal
// C10). RFC-692 moves the cancel to `application/taskCancel.ts` over `application/ports/taskCancel.ts` (statements, slot,
// stop surface and publication in `infrastructure/taskCancelStore.ts`; the participant's `cancel` member calls it), the
// delete to `application/taskDeletion.ts` over `application/ports/taskDeletion.ts` (`infrastructure/taskDeletionStore.ts`),
// and the cleanup plan's types to `domain/taskDeleteCleanupPlan.ts`. This guard locks:
// ① the placement: `taskDelete.ts` is gone (no forwarding module) and nothing takes it; each moved or new name is declared
//    once, in its file; the participant file declares none of the cancel's names and its `cancel` member calls the use
//    case over the store's factory; the composition binds the delete without control flow;
// ② the layering: the application, port and domain files take no infrastructure / inbound / composition, no drizzle, no
//    persistence surface or handle type, no realtime topic, no execution module, no runtime publication, and hold no state
//    (the delete takes the pure repository surface projection, `platform/persistence/taskRepositorySurface`, as HEAD did);
// ③ the statements live in the stores: the reads and session members are one HEAD call each (non-async, no `.then`,
//    deciding nothing), on the root handle or the transaction as HEAD; each runner forwards inline once to HEAD's
//    primitive; the stores build and throw no error;
// ④ the cancel: the slot reserved by the first statement, synchronously; the prune decision drawn once, before the slot;
//    the retry loop (budget checked before each attempt, eight attempts, only `task-cancel-raced` retried) inside the slot;
//    one inline serializable callback whose only dependency is the stop surface's `tokenForOwner`; the closure state
//    (`stopToken`, `revokedRevision`) declared outside the loop and never reset; the statement order inside the callback;
//    the publication after the slot; the stop, its five-second timer and the recovery mark after it; the cascade last,
//    swallowing a missing child and `task-not-cancelable` only;
// ⑤ the delete: the gates and the claim in HEAD's order; the write semaphore acquired right before the transaction and
//    released in `finally`; one inline callback touching no dependency; the frames after the cleanup, the claim's last
//    transition after the frames;
// ⑥ the clock and timer draws (count and place) and the error construction sites per function (cancel 5, delete 10).
// Only production files are read. Every source judgement has a negative control on altered text. Behaviour:
// `rfc692-task-cancel-delete-goldens` replays HEAD's statement streams.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const TE = 'modules/task-execution/'
const CANCEL = `${TE}application/taskCancel`
const CANCEL_PORT = `${TE}application/ports/taskCancel`
const CANCEL_STORE = `${TE}infrastructure/taskCancelStore`
const PARTICIPANT = `${TE}infrastructure/childTaskLifecycleParticipant`
const DELETE = `${TE}application/taskDeletion`
const DELETE_PORT = `${TE}application/ports/taskDeletion`
const DELETE_STORE = `${TE}infrastructure/taskDeletionStore`
const PLAN = `${TE}domain/taskDeleteCleanupPlan`
const OLD_DELETE = `${TE}infrastructure/taskDelete`
const COMPOSITION = `${TE}composition/taskRouteOperations`
const APPLICATION = [CANCEL, CANCEL_PORT, DELETE, DELETE_PORT, PLAN]
const NEW_FILES = [CANCEL, CANCEL_PORT, CANCEL_STORE, DELETE, DELETE_STORE, PLAN]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [CANCEL]: ['cancelTaskProjection'],
  [CANCEL_PORT]: [
    'TaskCancelPruneSource',
    'TaskCancelTaskRow',
    'TaskCancelOwnerRow',
    'TaskCancelRunRow',
    'TaskCancelStatusWrite',
    'TaskCancelEventIdentity',
    'TaskCancelLifecycleTransitionEvent',
    'TaskCancelSession',
    'TaskCancelTransactions',
    'TaskCancelReads',
    'TaskCancelMutationSlots',
    'TaskCancelStopPort',
    'TaskCancelDependencies',
    'TaskCancelOptions',
    'TaskCancelCause',
  ],
  [CANCEL_STORE]: [
    'createTaskCancelSession',
    'createTaskCancelTransactions',
    'createTaskCancelReads',
    'createTaskCancelDependencies',
  ],
  [DELETE]: ['deleteTask'],
  [DELETE_PORT]: [
    'TaskDeletedAudience',
    'TaskDeletionTransactionParticipants',
    'TaskDeletionSession',
    'TaskDeletionStore',
    'TaskDeletionResult',
    'TaskDeletionDependencies',
  ],
  [DELETE_STORE]: [
    'createTaskDeletionSession',
    'createTaskDeletionStore',
    'createTaskDeletionDependencies',
  ],
  [PLAN]: ['DeleteWorktreeTarget', 'DeleteCleanupPlanV2'],
}
const MOVED_NAMES = Object.values(MOVED).flat()
/** Same-named declarations elsewhere that are other things (the composition's port member is not a declaration). */
const HOMONYMS: Readonly<Record<string, readonly string[]>> = {}

/** The cancel session's members (one HEAD statement or write protocol call each, on the transaction). */
const CANCEL_SESSION = [
  'findTask',
  'stampCascadeOrigin',
  'findOwner',
  'revokeOwner',
  'cancelStatus',
  'listCancelableRuns',
  'cancelRun',
  'terminalizeIntents',
  'listCancelableChildren',
  'appendLifecycleTransition',
]
const CANCEL_READS = ['pruneSource', 'pruneDecision']
const DELETE_SESSION = ['assertClaim', 'participants', 'observeDeleted', 'finalizeClaim']
const DELETE_STORE_MEMBERS = [
  'queries',
  'maintenance',
  'transaction',
  'afterDeletedCommit',
  'cleanup',
  'announceDeleted',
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

/** What an application, port or domain file may not take (the delete's pure repository surface projection excepted). */
function forbidden(rel: string, text: string): string[] {
  return specifiers(join(SRC, `${rel}.ts`), text)
    .filter(
      ({ target, typeOnly }) =>
        /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
        (/(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) &&
          !(typeOnly && /^modules\/[^/]+\/composition\/required-ports$/.test(target))) ||
        /^modules\/task-execution\/public(?:\/|$)/.test(target) ||
        /^db(?:\/|$)/.test(target) ||
        /^(?:drizzle-orm|hono|bun:sqlite|ulid)(?:\/|$)/.test(target) ||
        /^(?:node:)?(?:fs|fs\/promises|child_process|path|timers)$/.test(target) ||
        (/^platform\/persistence(?:\/|$)/.test(target) &&
          !(
            rel === DELETE &&
            !typeOnly &&
            target === 'platform/persistence/taskRepositorySurface'
          )) ||
        /^platform\/websocket(?:\/|$)/.test(target) ||
        /^platform\/content(?:\/|$)/.test(target) ||
        /^platform\/events\/committed\/(?:runtime|committedEventReads)$/.test(target) ||
        target === 'bootstrap/persistenceSchema',
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Persistence row types and handles, statement builders, primitives, realtime and runtime names (comments removed). */
const STATEMENT_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['PersistenceTables', /\bPersistenceTables\b/],
  ['PersistenceDb', /\bPersistence(?:Db|Tx)\b/],
  ['$inferSelect', /\$infer(?:Select|Insert)\b/],
  ['tablesOf(', /\btablesOf\(/],
  ['.select(', /\b(?:db|tx|transaction)\.select(?:Distinct)?\(/],
  ['.update(', /\b(?:db|tx|transaction)\.update\(/],
  ['.insert(', /\b(?:db|tx|transaction)\.insert\(/],
  ['.delete(', /\b(?:db|tx|transaction)\.delete\(/],
  ['databaseSessionFor(', /\bdatabaseSessionFor\(/],
  ['withSerializableTaskExecution(', /\bwithSerializableTaskExecution\(/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
  ['compareAndWriteNodeRunInTx(', /\bcompareAndWriteNodeRunInTx\(/],
  ['terminalizeTaskExecutionIntentsInTx(', /\bterminalizeTaskExecutionIntentsInTx\(/],
  [
    'appendTaskLifecycleTransitionCommittedEvent(',
    /\bappendTaskLifecycleTransitionCommittedEvent\(/,
  ],
  ['reserveTaskReviewMutationSlot(', /\breserveTaskReviewMutationSlot\b/],
  ['publishCommittedEventsAfterCommit(', /\bpublishCommittedEventsAfterCommit\b/],
  ['resolveTerminalWorkspacePruneDecision(', /\bresolveTerminalWorkspacePruneDecision\b/],
  ['TerminalMaintenanceClaimTx(', /TerminalMaintenanceClaimTx\(/],
  ['DrizzleTerminalMaintenancePersistence', /\bDrizzleTerminalMaintenancePersistence\b/],
  ['cleanupDeletedTaskResources(', /\bcleanupDeletedTaskResources\b/],
  ['createTaskDeletionQueries(', /\bcreateTaskDeletionQueries\b/],
  ['ProviderTaskExecutionModule', /\bProviderTaskExecutionModule\b/],
  ['TasksListRealtimeTopic', /\bTasksListRealtimeTopic\b/],
  ['FactsChangedAfterCommit(', /FactsChangedAfterCommit\(/],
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
/** `new XxxError('code'` sites of a body, in order (class and code). */
const errorSites = (body: string): string[] =>
  (body.match(/\bnew \w*Error\('[^']*'/g) ?? []).map((site) =>
    site.replace(/^new (\w+)\('([^']*)'$/, '$1 $2'),
  )
/** The members of the object literal(s) a factory builds (method declarations and property assignments). */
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
        if (ts.isSpreadAssignment(property)) {
          // A conditional member (`...(x === undefined ? {} : { name: … })`): its inner members.
          const inner = (n: ts.Node): void => {
            if (ts.isObjectLiteralExpression(n))
              for (const p of n.properties)
                if (ts.isPropertyAssignment(p))
                  out.set(p.name.getText(sf), {
                    async: false,
                    body: code('spread', p.getText(sf)),
                    returns: code('spread', p.initializer.getText(sf)),
                  })
            ts.forEachChild(n, inner)
          }
          inner(property.expression)
          continue
        }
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
        } else
          out.set(name, {
            async: ts.isPropertyAssignment(property)
              ? /^async\b/.test(property.initializer.getText(sf))
              : false,
            body: code(name, property.getText(sf)),
            returns: ts.isPropertyAssignment(property)
              ? code(name, property.initializer.getText(sf))
              : '',
          })
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(fn.body, visit)
  return out
}
const member = (members: ReturnType<typeof factoryMembers>, name: string) =>
  members.get(name) ?? { async: false, body: '', returns: '' }
/** The inline callbacks a function hands to `<receiver>.<method>(…)`, in source order (code, no comments). */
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
/** The participant: none of the cancel's names, and its `cancel` member calls the use case over the store's factory. */
const PARTICIPANT_CANCEL =
  'async cancel(input: Parameters<ChildTaskLifecycleParticipant["cancel"]>[0]) { await cancelTaskProjection(createTaskCancelDependencies({ db: dependencies.db, persistence: dependencies.persistence, stop: dependencies.stop, }), input.taskId, input.cause, {}, input.context); },'
function participantFindings(text: string): string[] {
  const findings: string[] = []
  for (const name of [
    'cancelTaskProjection',
    'TaskCancelDependencies',
    'TaskCancelOptions',
    'runCancelTransaction',
    'NODE_CANCELABLE_STATUSES',
  ])
    if (declaredNames(PARTICIPANT, text).includes(name)) findings.push(`declares ${name}`)
  const body = code(PARTICIPANT, text).replaceAll("['cancel']", '["cancel"]')
  if (count(body, PARTICIPANT_CANCEL) !== 1) findings.push('the cancel member does something else')
  const sites = specifiers(join(SRC, `${PARTICIPANT}.ts`), text)
  if (!sites.some((site) => site.target === CANCEL && site.names.includes('cancelTaskProjection')))
    findings.push('the use case is not the application one')
  if (/\breserveTaskReviewMutationSlot\b|\bresolveTerminalWorkspacePruneDecision\b/.test(body))
    findings.push('the participant still reaches the cancel half')
  return findings
}

/** The cancel use case's shape and HEAD's order. */
function cancelFindings(text: string): string[] {
  const body = functionBody(CANCEL, text, 'cancelTaskProjection')
  const findings: string[] = []
  // The slot is the first statement and synchronous; nothing is awaited before it.
  const sf = parse(CANCEL, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'cancelTaskProjection',
  )
  const first = fn?.body?.statements[0]
  if (
    first === undefined ||
    code('first', first.getText(sf)) !==
      'const acquireMutationSlot = dependencies.slots.reserve(taskId);'
  )
    findings.push('the slot is not the first, synchronous statement')
  findings.push(
    ...orderFindings('cancel', body, [
      'const acquireMutationSlot = dependencies.slots.reserve(taskId)',
      'await dependencies.reads.pruneSource(taskId)',
      'await dependencies.reads.pruneDecision({ taskId, ...pruneSource })',
      'let stopToken = dependencies.stop.tokenForTask(taskId)',
      'let revokedRevision: number | null = null',
      'const committed = await acquireMutationSlot(async () => {',
      'let attempts = 0',
      'for (;;) {',
      "if (attempts++ >= 8) { throw new ConflictError('cancel-transition-starved'",
      'return await runCancelTransaction()',
      "if (!(error instanceof ConflictError) || error.code !== 'task-cancel-raced') throw error",
      'await dependencies.publishAfterCommit(committed.eventRefs)',
      'if (stopToken !== null) {',
      'const ticket = dependencies.stop.requestStop(stopToken, cause)',
      'dependencies.stop.awaitStopped(ticket)',
      'timeout = setTimeout(() => resolve(null), 5000)',
      'if (timeout !== undefined) clearTimeout(timeout)',
      'if (stopped === null && revokedRevision !== null) {',
      'const owner = await dependencies.ownership.read(taskId)',
      "if (owner?.state === 'revoked' && owner.epoch === stopToken.epoch) {",
      "await dependencies.ownership.markRecoveryRequired({ token: stopToken, expectedRevision: owner.revision, code: 'terminal-stop-timeout', now: Date.now(), })",
      'for (const childId of committed.childIds) {',
      "await cancelTaskProjection(dependencies, childId, { kind: 'parent-cascade', parentTaskId: taskId }, options, context)",
      "if (error instanceof NotFoundError || (error instanceof ConflictError && error.code === 'task-not-cancelable')) { continue; }",
      'throw error',
    ]),
  )
  // The prune decision is drawn once, before the slot (not per attempt).
  if (count(body, 'dependencies.reads.pruneDecision(') !== 1)
    findings.push('the prune decision is not drawn once')
  if (body.indexOf('const prune =') > body.indexOf('acquireMutationSlot(async'))
    findings.push('the prune decision is drawn inside the slot')
  // The closure state is never reset across attempts (one assignment: the revoke's revision, inside the transaction).
  if (count(body, 'revokedRevision = ') !== 1) findings.push('revokedRevision is assigned again')
  if (count(body, 'stopToken = ') !== 1 || count(body, 'stopToken ??= ') !== 1)
    findings.push('stopToken is assigned again')
  // One inline serializable callback; its only dependency is the stop surface's owner token.
  const callbacks = inlineCallbacks(
    CANCEL,
    text,
    'cancelTaskProjection',
    'dependencies.transactions.serializable',
  )
  if (callbacks.length !== 1 || callbacks[0] === '<not an inline callback>')
    findings.push('not one inline serializable callback')
  const callback = callbacks[0] ?? ''
  const deps = callback.match(/\bdependencies\.[\w.]+/g) ?? []
  if (JSON.stringify(deps) !== JSON.stringify(['dependencies.stop.tokenForOwner']))
    findings.push(`the callback touches the dependencies: ${deps.join(', ')}`)
  findings.push(
    ...orderFindings('cancel transaction', callback, [
      'const task = (await session.findTask(taskId))[0]',
      "throw new NotFoundError('task-not-found'",
      "if (cause.kind === 'parent-cascade' && task.status === 'canceled') {",
      'await session.stampCascadeOrigin(taskId, taskStopProjection(cause).code)',
      "throw new ConflictError('task-not-cancelable'",
      'const owner = (await session.findOwner(taskId))[0]',
      "if (owner?.state === 'claimed') {",
      'stopToken ??= dependencies.stop.tokenForOwner(owner)',
      'const revoked = await session.revokeOwner(owner, Date.now())',
      "throw new ConflictError('task-cancel-raced', `task '${taskId}' owner changed`)",
      'revokedRevision = revoked[0].revision',
      'const now = Date.now()',
      'const projection = taskStopProjection(cause)',
      'await options.beforeStatusCas?.()',
      'const changed = await session.cancelStatus({',
      "throw new ConflictError('task-cancel-raced', `task '${taskId}' changed`)",
      'const canceledRuns = await session.listCancelableRuns(taskId)',
      'for (const run of canceledRuns) { await session.cancelRun(run, now, projection.code); }',
      "await session.terminalizeIntents({ taskId, state: 'canceled', failureCode: projection.code, now, })",
      'const childIds = (await session.listCancelableChildren(taskId)).map((child) => child.id)',
      'const eventRef = await session.appendLifecycleTransition({',
      'return { childIds, eventRefs: eventRef === null ? [] : [eventRef] }',
    ]),
  )
  // Each port and session member is called where HEAD made its one call (no extra read, write or publication).
  for (const [call, expected] of [
    ['dependencies.slots.reserve(', 1],
    ['dependencies.reads.pruneSource(', 1],
    ['dependencies.publishAfterCommit(', 1],
    ['dependencies.stop.tokenForTask(', 1],
    ['dependencies.stop.requestStop(', 1],
    ['dependencies.stop.awaitStopped(', 1],
    ['dependencies.ownership.read(', 1],
    ['dependencies.ownership.markRecoveryRequired(', 1],
    ['dependencies.transactions.serializable(', 1],
    ...CANCEL_SESSION.map((name) => [`session.${name}(`, 1] as const),
  ] as const)
    if (count(body, call) !== expected) findings.push(`${call} called ${count(body, call)} times`)
  // Clock and timer draws: the revoke's, the transaction's and the recovery mark's; one five-second timer.
  if (count(body, 'Date.now()') !== 3) findings.push(`clock draws: ${count(body, 'Date.now()')}`)
  if (/\bulid\(|performance\.now\(|new Date\(\)/.test(body)) findings.push('another draw')
  if (count(body, 'setTimeout(') !== 1 || !body.includes(', 5000)'))
    findings.push('the stop wait is not one five-second timer')
  const errors = errorSites(body)
  const expected = [
    'ConflictError cancel-transition-starved',
    'NotFoundError task-not-found',
    'ConflictError task-not-cancelable',
    'ConflictError task-cancel-raced',
    'ConflictError task-cancel-raced',
  ]
  if (JSON.stringify(errors) !== JSON.stringify(expected))
    findings.push(`error sites: ${errors.join(' | ')}`)
  return findings
}

/** The delete use case's shape and HEAD's order. */
function deleteFindings(text: string): string[] {
  const body = functionBody(DELETE, text, 'deleteTask')
  const findings = orderFindings('delete', body, [
    'const effects = dependencies.effects',
    'requireTaskDeletionEffects(effects)',
    'const queries = dependencies.store.queries()',
    'const row = await queries.read(taskId)',
    "throw new NotFoundError('task-not-found'",
    "throw new ConflictError('task-not-terminal'",
    "if (row.spaceKind === 'internal') {",
    "throw new ConflictError('task-internal'",
    'if (dependencies.activity.isActive(taskId)) {',
    "throw new ConflictError('task-active'",
    'const active = await queries.nonTerminalDescendant(taskId)',
    "throw new ConflictError('task-has-active-children'",
    'const parent = await queries.status(row.parentTaskId)',
    "throw new ConflictError('task-parent-active'",
    'const terminalMaintenance = dependencies.store.maintenance()',
    'const maintenanceMembers = await terminalMaintenance.snapshotTree(taskId)',
    'if (dependencies.activity.isActive(member.taskId)) {',
    "throw new ConflictError('task-active'",
    'await queries.workspaces(maintenanceTaskIds)',
    'projectStoredTaskRepositorySurface(taskRow)',
    'effects.content.directories(id,',
    "let maintenanceClaim = await terminalMaintenance.claim({ rootTaskId: taskId, operation: 'delete', members: maintenanceMembers, cleanupPlanJson: JSON.stringify(cleanupPlan), })",
    "maintenanceClaim = await terminalMaintenance.transition({ claim: maintenanceClaim, to: 'io-complete', })",
    'const release = await dependencies.executionPermits.getTaskWriteSem(taskId).acquire()',
    'const claimBeforeDelete = maintenanceClaim',
    'try { maintenanceClaim = await dependencies.store.transaction(async (session) => {',
    '} finally { release(); }',
    'dependencies.store.afterDeletedCommit(deletedTaskIds)',
    'const cleanup = await dependencies.store.cleanup(cleanupPlan, effects)',
    'for (const audience of deletedAudiences) { dependencies.store.announceDeleted(audience); }',
    "maintenanceClaim = await terminalMaintenance.transition({ claim: maintenanceClaim, to: cleanup === 'done' ? 'completed' : 'cleanup-pending', releaseMembers: cleanup === 'done', })",
    'return { taskId, cleanup }',
  ])
  // The write semaphore: acquired right before the transaction, released (only) in its `finally`.
  if (
    !/const release = await dependencies\.executionPermits\.getTaskWriteSem\(taskId\)\.acquire\(\); let deletedAudiences: Array<\{ taskId: string; visibleUserIds: ReadonlySet<string>; \}> = \[\]; let deletedTaskIds: readonly string\[\] = \[\]; const claimBeforeDelete = maintenanceClaim; try \{/.test(
      body,
    )
  )
    findings.push('the semaphore is not acquired right before the transaction')
  if (count(body, 'release()') !== 1 || !body.includes('} finally { release(); }'))
    findings.push('the semaphore is not released in finally')
  const callbacks = inlineCallbacks(DELETE, text, 'deleteTask', 'dependencies.store.transaction')
  if (callbacks.length !== 1 || callbacks[0] === '<not an inline callback>')
    findings.push('not one inline transaction callback')
  const callback = callbacks[0] ?? ''
  if (/\bdependencies\b/.test(callback)) findings.push('the callback touches the dependencies')
  findings.push(
    ...orderFindings('delete transaction', callback, [
      'await session.assertClaim(claimBeforeDelete)',
      'const { deletion: participant, collaboration } = session.participants()',
      'const cascadeRows = await participant.cascade(taskId)',
      'const fresh = await participant.status(taskId)',
      "throw new NotFoundError('task-not-found'",
      "throw new ConflictError('task-not-terminal'",
      "throw new ConflictError('task-terminal-maintenance-conflict'",
      'const memberRows = await collaboration.members(cascadeIds)',
      'await collaboration.deleteFeedback(cascadeIds)',
      'if (session.observeDeleted !== undefined) { await session.observeDeleted({ taskIds: cascadeIds, ancestorTaskIds: await participant.ancestors(row.parentTaskId), }); }',
      'deletedTaskIds = cascadeIds',
      'await participant.deleteRoot(taskId)',
      'await participant.recomputeAncestors(row.parentTaskId)',
      'return await session.finalizeClaim(claimBeforeDelete, Date.now())',
    ]),
  )
  for (const [call, expected] of [
    ['dependencies.store.queries()', 1],
    ['queries.read(', 1],
    ['queries.nonTerminalDescendant(', 1],
    ['queries.status(', 1],
    ['dependencies.store.maintenance()', 1],
    ['terminalMaintenance.snapshotTree(', 1],
    ['queries.workspaces(', 1],
    ['terminalMaintenance.claim(', 1],
    ['terminalMaintenance.transition(', 2],
    ['.getTaskWriteSem(', 1],
    ['dependencies.store.transaction(', 1],
    ['session.assertClaim(', 1],
    ['session.participants()', 1],
    ['participant.cascade(', 1],
    ['participant.status(', 1],
    ['collaboration.members(', 1],
    ['collaboration.deleteFeedback(', 1],
    ['session.observeDeleted(', 1],
    ['participant.ancestors(', 1],
    ['participant.deleteRoot(', 1],
    ['participant.recomputeAncestors(', 1],
    ['session.finalizeClaim(', 1],
    ['dependencies.store.afterDeletedCommit(', 1],
    ['dependencies.store.cleanup(', 1],
    ['dependencies.store.announceDeleted(', 1],
  ] as const)
    if (count(body, call) !== expected) findings.push(`${call} called ${count(body, call)} times`)
  if (count(body, 'Date.now()') !== 1) findings.push(`clock draws: ${count(body, 'Date.now()')}`)
  if (/\bulid\(|performance\.now\(|new Date\(\)|setTimeout\(/.test(body))
    findings.push('another draw')
  const errors = errorSites(body)
  const expected = [
    'NotFoundError task-not-found',
    'ConflictError task-not-terminal',
    'ConflictError task-internal',
    'ConflictError task-active',
    'ConflictError task-has-active-children',
    'ConflictError task-parent-active',
    'ConflictError task-active',
    'NotFoundError task-not-found',
    'ConflictError task-not-terminal',
    'ConflictError task-terminal-maintenance-conflict',
  ]
  if (JSON.stringify(errors) !== JSON.stringify(expected))
    findings.push(`error sites: ${errors.join(' | ')}`)
  return findings
}

/** The cancel store: one HEAD call per member, on the handle HEAD used; the runner forwards inline once. */
function cancelStoreFindings(text: string): string[] {
  const findings: string[] = []
  const session = factoryMembers(CANCEL_STORE, text, 'createTaskCancelSession')
  if (JSON.stringify([...session.keys()].sort()) !== JSON.stringify([...CANCEL_SESSION].sort()))
    findings.push(`session members: ${[...session.keys()].join(', ')}`)
  for (const [name, entry] of session) {
    if (entry.async) findings.push(`${name}: async`)
    if (/\.then\(|\bif \(|\bfor \(|\bthrow\b|\bawait\b/.test(entry.body))
      findings.push(`${name}: decides or waits`)
    if (!/\btx\b/.test(entry.body) || /\bdb\b/.test(entry.body))
      findings.push(`${name}: not on the transaction`)
    if (entry.returns === '') findings.push(`${name}: hands nothing back`)
  }
  for (const [name, call] of [
    ['findTask', 'return tx.select({'],
    ['stampCascadeOrigin', 'return tx.update(tasks).set({ errorMessage })'],
    ['findOwner', 'return tx.select().from(taskExecutionOwners)'],
    ['revokeOwner', 'return tx.update(taskExecutionOwners)'],
    ['cancelStatus', 'return tx.update(tasks)'],
    [
      'listCancelableRuns',
      'return tx.select({ id: nodeRuns.id, nodeId: nodeRuns.nodeId, status: nodeRuns.status })',
    ],
    ['cancelRun', 'return compareAndWriteNodeRunInTx(tx, run.id, eq(nodeRuns.status, run.status),'],
    ['terminalizeIntents', 'return terminalizeTaskExecutionIntentsInTx(tx, input)'],
    ['listCancelableChildren', 'return tx.select({ id: tasks.id })'],
    ['appendLifecycleTransition', 'return appendTaskLifecycleTransitionCommittedEvent(tx, input)'],
  ] as const)
    if (!member(session, name).body.includes(call)) findings.push(`${name}: not HEAD's call`)
  // No read gains an order or a limit beyond HEAD's (T1 `LIMIT 1` only).
  for (const name of ['findOwner', 'listCancelableRuns', 'listCancelableChildren'])
    if (/\.orderBy\(|\.limit\(/.test(member(session, name).body)) findings.push(`${name}: ordered`)
  const reads = factoryMembers(CANCEL_STORE, text, 'createTaskCancelReads')
  if (JSON.stringify([...reads.keys()].sort()) !== JSON.stringify([...CANCEL_READS].sort()))
    findings.push(`read members: ${[...reads.keys()].join(', ')}`)
  for (const [name, entry] of reads) {
    if (entry.async) findings.push(`${name}: async`)
    if (/\btx\b/.test(entry.body)) findings.push(`${name}: on a transaction`)
    if (/\.then\(|\bif \(|\bthrow\b|\bawait\b/.test(entry.body)) findings.push(`${name}: decides`)
  }
  if (
    !member(reads, 'pruneDecision').body.includes(
      "return resolveTerminalWorkspacePruneDecision(persistence.terminalWorkspacePrune, candidate, 'canceled')",
    )
  )
    findings.push('pruneDecision: not the session policy on canceled')
  const runner = code(CANCEL_STORE, text)
  if (
    count(
      runner,
      'serializable: <T>(body: (session: TaskCancelSession) => Promise<T>): Promise<T> => withSerializableTaskExecution(db, async (tx) => body(createTaskCancelSession(tx)))',
    ) !== 1 ||
    count(runner, 'withSerializableTaskExecution(') !== 1
  )
    findings.push('the runner does not forward inline once')
  const deps = functionBody(CANCEL_STORE, text, 'createTaskCancelDependencies')
  for (const binding of [
    'slots: { reserve: reserveTaskReviewMutationSlot }',
    'reads: createTaskCancelReads(input.db, input.persistence)',
    'transactions: createTaskCancelTransactions(input.db)',
    'const stop: TaskCancelStopPort = input.stop',
    'ownership: input.persistence.ownership',
    'publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(input.db, eventRefs)',
  ])
    if (!deps.includes(binding)) findings.push(`dependencies: missing ${binding}`)
  findings.push(...decisions(CANCEL_STORE, text).map((finding) => `decides: ${finding}`))
  return findings
}

/** The delete store: one HEAD call per member, the runner forwarding inline once, the frames verbatim. */
function deleteStoreFindings(text: string): string[] {
  const findings: string[] = []
  const session = factoryMembers(DELETE_STORE, text, 'createTaskDeletionSession')
  if (JSON.stringify([...session.keys()].sort()) !== JSON.stringify([...DELETE_SESSION].sort()))
    findings.push(`session members: ${[...session.keys()].join(', ')}`)
  for (const [name, entry] of session) {
    if (entry.async) findings.push(`${name}: async`)
    if (/\.then\(|\bif \(|\bthrow\b|\bawait\b/.test(entry.body)) findings.push(`${name}: decides`)
  }
  for (const [name, call] of [
    [
      'assertClaim',
      "return assertTerminalMaintenanceClaimTx(tx, { claim, expectedState: 'io-complete' })",
    ],
    [
      'participants',
      'return { deletion: createTaskDeletionParticipantInTx(tx), collaboration: collaboration(tx), }',
    ],
    ['observeDeleted', '(input) => observation.deletedInTx(tx, input)'],
    [
      'finalizeClaim',
      "return transitionTerminalMaintenanceClaimTx(tx, { claim, to: 'db-finalized', now })",
    ],
  ] as const)
    if (!member(session, name).body.includes(call)) findings.push(`${name}: not HEAD's call`)
  if (!code(DELETE_STORE, text).includes('...(observation === undefined ? {} : { observeDeleted:'))
    findings.push('observeDeleted is not conditional on the projection')
  const store = factoryMembers(DELETE_STORE, text, 'createTaskDeletionStore')
  if (JSON.stringify([...store.keys()].sort()) !== JSON.stringify([...DELETE_STORE_MEMBERS].sort()))
    findings.push(`store members: ${[...store.keys()].join(', ')}`)
  for (const [name, call] of [
    ['queries', '() => createTaskDeletionQueries(db)'],
    ['maintenance', '() => new DrizzleTerminalMaintenancePersistence(db)'],
    [
      'transaction',
      '<T>(body: (session: TaskDeletionSession) => Promise<T>): Promise<T> => databaseSessionFor(db).transaction(async (tx) => body(createTaskDeletionSession(tx, collaboration, observation)))',
    ],
    ['afterDeletedCommit', 'observation?.afterDeletedCommit(taskIds)'],
    ['cleanup', '(plan, effects) => cleanupDeletedTaskResources(plan, effects)'],
    [
      'announceDeleted',
      "tasksList.publish({ type: 'task.deleted', taskId: audience.taskId }, { kind: 'task.deleted-audience', taskId: audience.taskId, visibleUserIds: audience.visibleUserIds, })",
    ],
  ] as const)
    if (!member(store, name).body.includes(call)) findings.push(`${name}: not HEAD's call`)
  if (count(code(DELETE_STORE, text), 'databaseSessionFor(') !== 1)
    findings.push('the runner does not forward once')
  findings.push(...decisions(DELETE_STORE, text).map((finding) => `decides: ${finding}`))
  return findings
}

/** The composition binds the delete through the factory, with no control flow. */
const DELETE_BINDING =
  'deleteTask: (taskId) => deleteTask(createTaskDeletionDependencies({ db: dependencies.db, executionPermits: dependencies.executionPermits, activity: dependencies.activity, effects: dependencies.effects, collaboration: dependencies.taskDeletionCollaboration, tasksList: dependencies.tasksList, ...(dependencies.taskDeletionObservation === undefined ? {} : { observation: dependencies.taskDeletionObservation }), }), taskId),'
function compositionFindings(text: string): string[] {
  const findings: string[] = []
  if (count(code(COMPOSITION, text), DELETE_BINDING) !== 1)
    findings.push('the delete is not bound through the factory')
  const visit = (node: ts.Node) => {
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isSwitchStatement(node) ||
      ts.isTryStatement(node) ||
      ts.isThrowStatement(node)
    )
      findings.push(ts.SyntaxKind[node.kind]!)
    ts.forEachChild(node, visit)
  }
  visit(parse(COMPOSITION, text))
  for (const site of specifiers(join(SRC, `${COMPOSITION}.ts`), text))
    if (site.target === OLD_DELETE) findings.push('takes taskDelete.ts')
  return findings
}

const PRODUCTION = walk(SRC).map((abs) => ({ rel: srcPath(abs), text: readFileSync(abs, 'utf8') }))

describe('RFC-692 ① the placement', () => {
  test(
    'taskDelete.ts is gone and nothing takes it; each moved or new name is declared once, in its file',
    () => {
      expect(PRODUCTION.length).toBeGreaterThanOrEqual(3000)
      expect(existsSync(join(SRC, `${OLD_DELETE}.ts`))).toBe(false)
      const declared = new Map<string, string[]>()
      const taken: string[] = []
      const reexported: string[] = []
      for (const { rel, text } of PRODUCTION) {
        for (const name of declaredNames(rel, text))
          if (MOVED_NAMES.includes(name) && !(HOMONYMS[name] ?? []).includes(rel))
            declared.set(name, [...(declared.get(name) ?? []), rel])
        for (const name of reExports(rel, text))
          if (MOVED_NAMES.includes(name)) reexported.push(`${rel}#${name}`)
        for (const site of specifiers(join(SRC, `${rel}.ts`), text))
          if (site.target === OLD_DELETE) taken.push(`${rel}#${site.names.join(',')}`)
      }
      for (const [file, names] of Object.entries(MOVED))
        for (const name of names)
          expect([name, (declared.get(name) ?? []).sort()]).toEqual([name, [file]])
      expect(reexported).toEqual([])
      expect(taken).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test("the participant keeps none of the cancel's names and its `cancel` calls the use case over the store", () => {
    expect(participantFindings(read(PARTICIPANT))).toEqual([])
  })

  test('the composition binds the delete through its dependency factory, with no control flow', () => {
    expect(compositionFindings(read(COMPOSITION))).toEqual([])
  })

  test('negative controls: a second declaration, a take of taskDelete.ts, a participant or composition drift', () => {
    expect(declaredNames('x.ts', 'export async function cancelTaskProjection() {}')).toEqual([
      'cancelTaskProjection',
    ])
    expect(
      specifiers(
        join(SRC, `${TE}composition/x.ts`),
        "import { deleteTask } from '../infrastructure/taskDelete'",
      ),
    ).toEqual([{ target: OLD_DELETE, dynamic: false, typeOnly: false, names: ['deleteTask'] }])
    const participant = read(PARTICIPANT)
    expect(
      participantFindings(`${participant}\nexport async function cancelTaskProjection() {}\n`),
    ).toEqual(['declares cancelTaskProjection'])
    expect(
      participantFindings(
        participant
          .replace(
            '        stop: dependencies.stop,\n        }),\n        input.taskId,',
            '        stop: dependencies.stop,\n        }),\n        input.taskId,\n        // drifted',
          )
          .replace(
            '        {},\n        input.context,',
            '        { beforeStatusCas: undefined },\n        input.context,',
          ),
      ),
    ).toEqual(['the cancel member does something else'])
    const composition = read(COMPOSITION)
    expect(
      compositionFindings(
        composition.replace(
          '    deleteTask: (taskId) =>',
          '    deleteTask: (taskId) => { if (taskId === "") throw new Error("x"); return null as never },\n    deleteTaskOld: (taskId: string) =>',
        ),
      ),
    ).toEqual(['the delete is not bound through the factory', 'IfStatement', 'ThrowStatement'])
  })
})

describe('RFC-692 ② the layering', () => {
  test('application, port and domain files take no infrastructure, persistence, statement or primitive, and hold no state', () => {
    for (const rel of APPLICATION) {
      expect([rel, forbidden(rel, read(rel))]).toEqual([rel, []])
      expect(statementMarkers(rel, read(rel))).toEqual([])
    }
    for (const rel of NEW_FILES) expect([rel, moduleState(rel, read(rel))]).toEqual([rel, []])
  })

  test('negative controls: an infrastructure or persistence import, an execution module name, a statement, module state', () => {
    expect(
      forbidden(
        CANCEL,
        `${read(CANCEL)}\nimport { reserveTaskReviewMutationSlot } from '../infrastructure/reviewMutationQueue'`,
      ),
    ).toEqual([`${CANCEL} -> ${TE}infrastructure/reviewMutationQueue`])
    expect(
      forbidden(
        CANCEL_PORT,
        `${read(CANCEL_PORT)}\nimport type { PersistenceTables } from '@/platform/persistence/sessionTables'`,
      ),
    ).toEqual([`${CANCEL_PORT} -> platform/persistence/sessionTables`])
    // The pure repository surface projection is the delete's only persistence take; the cancel may not take it.
    expect(
      forbidden(
        CANCEL,
        `${read(CANCEL)}\nimport { projectStoredTaskRepositorySurface } from '@/platform/persistence/taskRepositorySurface'`,
      ),
    ).toEqual([`${CANCEL} -> platform/persistence/taskRepositorySurface`])
    expect(
      forbidden(
        DELETE,
        `${read(DELETE)}\nimport type { TaskRouteDeleteResult } from '../public/types'`,
      ),
    ).toEqual([`${DELETE} -> ${TE}public/types`])
    expect(
      statementMarkers(
        CANCEL_PORT,
        `${read(CANCEL_PORT)}\ntype S = ProviderTaskExecutionModule['runtimeRegistry']\ntype T = PersistenceTables['tasks']`,
      ),
    ).toEqual([`${CANCEL_PORT}: PersistenceTables`, `${CANCEL_PORT}: ProviderTaskExecutionModule`])
    expect(
      statementMarkers(
        DELETE,
        `${read(DELETE)}\nconst f = (db: never) => databaseSessionFor(db).transaction(async (tx) => tx)\nconst g = (t: TasksListRealtimeTopic) => t`,
      ),
    ).toEqual([`${DELETE}: databaseSessionFor(`, `${DELETE}: TasksListRealtimeTopic`])
    expect(
      moduleState(CANCEL, `${read(CANCEL)}\nlet attempts = 0\nconst seen = new Set()`),
    ).toEqual(['let attempts', 'state seen'])
  })
})

describe('RFC-692 ③ the statements live in the stores', () => {
  test('one HEAD call per member on the handle HEAD used; each runner forwards inline once; the stores decide nothing', () => {
    expect(cancelStoreFindings(read(CANCEL_STORE))).toEqual([])
    expect(deleteStoreFindings(read(DELETE_STORE))).toEqual([])
  })

  test('negative controls: a member mapped, awaited or on the root handle, a read ordered, a second primitive, a decision, frames drifted', () => {
    const cancel = read(CANCEL_STORE)
    expect(
      cancelStoreFindings(
        cancel.replace(
          '    findOwner(taskId) {\n      const { taskExecutionOwners } = tablesOf(tx)\n      return tx.select().from(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))',
          '    findOwner(taskId) {\n      const { taskExecutionOwners } = tablesOf(tx)\n      return tx.select().from(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId)).orderBy(taskExecutionOwners.epoch).then((rows) => rows)',
        ),
      ),
    ).toEqual(['findOwner: decides or waits', 'findOwner: ordered'])
    expect(
      cancelStoreFindings(
        cancel.replace(
          '      return terminalizeTaskExecutionIntentsInTx(tx, input)',
          '      if (input.now < 0) throw new Error("x")\n      return terminalizeTaskExecutionIntentsInTx(tx, input)',
        ),
      ),
    ).toEqual(['terminalizeIntents: decides or waits', 'decides: throw', 'decides: new Error'])
    expect(
      cancelStoreFindings(
        cancel.replace(
          "    pruneDecision(candidate) {\n      // RFC-534: the session's policy, carried by its Task Execution persistence.\n      return resolveTerminalWorkspacePruneDecision(\n        persistence.terminalWorkspacePrune,\n        candidate,\n        'canceled',\n      )",
          "    pruneDecision(candidate) {\n      return resolveTerminalWorkspacePruneDecision(persistence.terminalWorkspacePrune, candidate, 'done')",
        ),
      ),
    ).toEqual(['pruneDecision: not the session policy on canceled'])
    expect(
      cancelStoreFindings(
        cancel.replace(
          'withSerializableTaskExecution(db, async (tx) => body(createTaskCancelSession(tx))),',
          'withSerializableTaskExecution(db, async (tx) => withSerializableTaskExecution(db, async () => body(createTaskCancelSession(tx)))),',
        ),
      ),
    ).toEqual(['the runner does not forward inline once'])
    expect(
      cancelStoreFindings(
        cancel.replace(
          'slots: { reserve: reserveTaskReviewMutationSlot },',
          'slots: { reserve: (taskId: string) => reserveTaskReviewMutationSlot(taskId) },',
        ),
      ),
    ).toEqual(['dependencies: missing slots: { reserve: reserveTaskReviewMutationSlot }'])
    const deletion = read(DELETE_STORE)
    expect(
      deleteStoreFindings(
        deletion.replace(
          "          kind: 'task.deleted-audience',\n          taskId: audience.taskId,\n          visibleUserIds: audience.visibleUserIds,",
          "          kind: 'task.deleted-audience',\n          taskId: audience.taskId,\n          visibleUserIds: new Set<string>(),",
        ),
      ),
    ).toEqual(["announceDeleted: not HEAD's call"])
    expect(
      deleteStoreFindings(
        deletion.replace(
          '    ...(observation === undefined\n      ? {}\n      : { observeDeleted: (input) => observation.deletedInTx(tx, input) }),',
          '    observeDeleted: (input: never) => observation!.deletedInTx(tx, input),',
        ),
      ),
    ).toEqual([
      "observeDeleted: not HEAD's call",
      'observeDeleted is not conditional on the projection',
    ])
    expect(
      deleteStoreFindings(
        deletion.replace(
          "      return transitionTerminalMaintenanceClaimTx(tx, { claim, to: 'db-finalized', now })",
          "      return transitionTerminalMaintenanceClaimTx(tx, { claim, to: 'db-finalized', now: Date.now() })",
        ),
      ),
    ).toEqual(["finalizeClaim: not HEAD's call"])
  })
})

describe('RFC-692 ④ the cancel keeps HEAD’s shape and order', () => {
  test('slot first and synchronous, prune once, the retry loop in the slot, one inline callback, the stop after it, the cascade last', () => {
    expect(cancelFindings(read(CANCEL))).toEqual([])
  })

  test('negative controls: the slot after an await, a recomputed prune, a reset closure, the retry widened or the budget moved, the stop wait shortened, the cascade swallowing more', () => {
    const cancel = read(CANCEL)
    const slot = '  const acquireMutationSlot = dependencies.slots.reserve(taskId)\n'
    const pruneRead = '  const pruneSource = (await dependencies.reads.pruneSource(taskId))[0]\n'
    expect(cancel).toContain(slot)
    expect(cancel).toContain(pruneRead)
    expect(
      cancelFindings(cancel.replace(slot, '').replace(pruneRead, `${pruneRead}${slot}`)),
    ).toEqual([
      'the slot is not the first, synchronous statement',
      "cancel: 'await dependencies.reads.pruneSource(taskId)' missing or out of order",
    ])
    expect(
      cancelFindings(
        cancel.replace(
          '      const task = (await session.findTask(taskId))[0]',
          '      const again = await dependencies.reads.pruneDecision({ taskId } as never)\n      void again\n      const task = (await session.findTask(taskId))[0]',
        ),
      ),
    ).toEqual([
      'the prune decision is not drawn once',
      'the callback touches the dependencies: dependencies.reads.pruneDecision, dependencies.stop.tokenForOwner',
    ])
    expect(
      cancelFindings(
        cancel.replace(
          '  async function runCancelTransaction() {\n',
          '  async function runCancelTransaction() {\n    revokedRevision = null\n',
        ),
      ),
    ).toEqual(['revokedRevision is assigned again'])
    expect(
      cancelFindings(
        cancel.replace(
          "        if (!(error instanceof ConflictError) || error.code !== 'task-cancel-raced') throw error",
          '        if (!(error instanceof ConflictError)) throw error',
        ),
      ),
    ).toEqual([
      "cancel: 'if (!(error instanceof ConflictError) || error.code !== 'task-cancel-raced') throw error' missing or out of order",
    ])
    expect(
      cancelFindings(cancel.replace('if (attempts++ >= 8) {', 'if (attempts++ >= 9) {')),
    ).toEqual([
      "cancel: 'if (attempts++ >= 8) { throw new ConflictError('cancel-transition-starved'' missing or out of order",
    ])
    expect(
      cancelFindings(
        cancel.replace(
          'timeout = setTimeout(() => resolve(null), 5_000)',
          'timeout = setTimeout(() => resolve(null), 500)',
        ),
      ),
    ).toEqual([
      "cancel: 'timeout = setTimeout(() => resolve(null), 5000)' missing or out of order",
      'the stop wait is not one five-second timer',
    ])
    expect(
      cancelFindings(
        cancel.replace(
          "        (error instanceof ConflictError && error.code === 'task-not-cancelable')",
          '        error instanceof ConflictError',
        ),
      ),
    ).toEqual([
      "cancel: 'if (error instanceof NotFoundError || (error instanceof ConflictError && error.code === 'task-not-cancelable')) { continue; }' missing or out of order",
    ])
  })

  test('negative controls: the publication inside the slot, the recovery mark without the epoch check, the revoke clock before the owner token, a statement reordered', () => {
    const cancel = read(CANCEL)
    expect(
      cancelFindings(
        cancel.replace(
          '      await options.beforeStatusCas?.()\n',
          '      void (await session.listCancelableRuns(taskId))\n      await options.beforeStatusCas?.()\n',
        ),
      ),
    ).toEqual(['session.listCancelableRuns( called 2 times'])
    expect(
      cancelFindings(
        cancel
          .replace('  await dependencies.publishAfterCommit(committed.eventRefs)\n', '')
          .replace(
            '        return await runCancelTransaction()',
            '        const result = await runCancelTransaction()\n        await dependencies.publishAfterCommit(result.eventRefs)\n        return result',
          ),
      ),
    ).toEqual([
      "cancel: 'return await runCancelTransaction()' missing or out of order",
      "cancel: 'await dependencies.publishAfterCommit(committed.eventRefs)' missing or out of order",
    ])
    expect(
      cancelFindings(
        cancel.replace(
          "      if (owner?.state === 'revoked' && owner.epoch === stopToken.epoch) {",
          "      if (owner?.state === 'revoked') {",
        ),
      ),
    ).toEqual([
      "cancel: 'if (owner?.state === 'revoked' && owner.epoch === stopToken.epoch) {' missing or out of order",
    ])
    expect(
      cancelFindings(
        cancel.replace(
          '        stopToken ??= dependencies.stop.tokenForOwner(owner)\n        const revoked = await session.revokeOwner(owner, Date.now())',
          '        const at = Date.now()\n        stopToken ??= dependencies.stop.tokenForOwner(owner)\n        const revoked = await session.revokeOwner(owner, at)',
        ),
      ),
    ).toEqual([
      "cancel transaction: 'const revoked = await session.revokeOwner(owner, Date.now())' missing or out of order",
    ])
    expect(
      cancelFindings(
        cancel
          .replace(
            '      const childIds = (await session.listCancelableChildren(taskId)).map((child) => child.id)\n',
            '',
          )
          .replace(
            '      const canceledRuns = await session.listCancelableRuns(taskId)\n',
            '      const childIds = (await session.listCancelableChildren(taskId)).map((child) => child.id)\n      const canceledRuns = await session.listCancelableRuns(taskId)\n',
          ),
      ),
    ).toEqual([
      "cancel transaction: 'const childIds = (await session.listCancelableChildren(taskId)).map((child) => child.id)' missing or out of order",
    ])
  })
})

describe('RFC-692 ⑤ the delete keeps HEAD’s gates, semaphore, transaction and frames', () => {
  test('gates and claim in order; the semaphore around the transaction, released in finally; frames after the cleanup', () => {
    expect(deleteFindings(read(DELETE))).toEqual([])
  })

  test('negative controls: the semaphore not released on a throw, the in-transaction 404 dropped, the claim check after the cascade, frames before the cleanup, a code changed', () => {
    const deletion = read(DELETE)
    expect(
      deleteFindings(
        deletion.replace(
          '  } finally {\n    release()\n  }\n',
          '  } finally {\n  }\n  release()\n',
        ),
      ),
    ).toEqual([
      "delete: '} finally { release(); }' missing or out of order",
      'the semaphore is not released in finally',
    ])
    expect(
      deleteFindings(
        deletion.replace(
          "      if (fresh === undefined) {\n        throw new NotFoundError('task-not-found', `task '${taskId}' not found`)\n      }\n",
          '',
        ),
      ),
    ).toEqual([
      "delete transaction: 'throw new NotFoundError('task-not-found'' missing or out of order",
      'error sites: NotFoundError task-not-found | ConflictError task-not-terminal | ConflictError task-internal | ConflictError task-active | ConflictError task-has-active-children | ConflictError task-parent-active | ConflictError task-active | ConflictError task-not-terminal | ConflictError task-terminal-maintenance-conflict',
    ])
    expect(
      deleteFindings(
        deletion
          .replace('      await session.assertClaim(claimBeforeDelete)\n', '')
          .replace(
            '      const cascadeRows = await participant.cascade(taskId)\n',
            '      const cascadeRows = await participant.cascade(taskId)\n      await session.assertClaim(claimBeforeDelete)\n',
          ),
      ),
    ).toEqual([
      "delete transaction: 'const { deletion: participant, collaboration } = session.participants()' missing or out of order",
      "delete transaction: 'const cascadeRows = await participant.cascade(taskId)' missing or out of order",
    ])
    expect(
      deleteFindings(
        deletion
          .replace(
            '  for (const audience of deletedAudiences) {\n    dependencies.store.announceDeleted(audience)\n  }\n',
            '',
          )
          .replace(
            '  dependencies.store.afterDeletedCommit(deletedTaskIds)\n',
            '  dependencies.store.afterDeletedCommit(deletedTaskIds)\n  for (const audience of deletedAudiences) {\n    dependencies.store.announceDeleted(audience)\n  }\n',
          ),
      ),
    ).toEqual([
      "delete: 'for (const audience of deletedAudiences) { dependencies.store.announceDeleted(audience); }' missing or out of order",
    ])
    expect(
      deleteFindings(deletion.replace("'task-has-active-children'", "'task-has-live-children'")),
    ).toEqual([
      "delete: 'throw new ConflictError('task-has-active-children'' missing or out of order",
      'error sites: NotFoundError task-not-found | ConflictError task-not-terminal | ConflictError task-internal | ConflictError task-active | ConflictError task-has-live-children | ConflictError task-parent-active | ConflictError task-active | NotFoundError task-not-found | ConflictError task-not-terminal | ConflictError task-terminal-maintenance-conflict',
    ])
  })
})
