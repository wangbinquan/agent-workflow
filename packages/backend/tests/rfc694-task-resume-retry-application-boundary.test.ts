// RFC-694 (RFC-294 S15 batch 9) — the task resume, the repository preparation retry and RFC-681's two guards live in
// task-execution's application; `infrastructure/repositoryPreparationRetryCommand.ts` and
// `infrastructure/frozenTaskTriggerPreflight.ts` are deleted.
//
// HEAD c5d064a held the resume (prepare: the settle wait, the admission gates, the serializable admission; drive: the
// intent read, the coordinator profile and submission, the rollback after admission with its fences and effects) in
// `infrastructure/childTaskLifecycleParticipant.ts`, the repository preparation retry (its snapshot gates and its
// serializable admission) in `infrastructure/repositoryPreparationRetryCommand.ts`, the task history executable check
// in `infrastructure/taskRecoveryOperations.ts` and the frozen trigger preflight in
// `infrastructure/frozenTaskTriggerPreflight.ts` — statements woven into the decisions (RFC-294 proposal C10). RFC-694
// moves them to `application/taskResume.ts`, `application/repositoryPreparationRetry.ts` (rules in
// `domain/repositoryPreparationRetry.ts`), `application/taskHistoryExecutable.ts` and
// `application/taskRoutes/taskRouteGates.ts`, over `application/ports/taskResume.ts`: one continuation store
// (`infrastructure/taskContinuationStore.ts`: one runner and one admission session for both use cases, the reads, the
// resume's effects under its own logger, the resume's lazy dependency factory, the retry's store) and one history
// fragment (`infrastructure/taskHistoryExecutableSession.ts`, composed into the admission session and RFC-681's command
// session). It deletes the resume's durable command option and `assertResumeTaskBusinessAdmission` (no caller). This
// guard locks:
// ① the placement: the two files are gone (no forwarding module) and nothing takes them; each moved or new name is
//    declared once, in its file; the participant file keeps only its factory and dependency types and its `resume`
//    member calls the use case over the store's factory; the history check left `taskRecoveryOperations.ts`; the dead
//    command option is gone; the composition binds the retry without control flow;
// ② the layering: the application, port and domain files take no infrastructure / inbound / composition, no drizzle, no
//    persistence surface, handle type or primitive, no runtime publication, no process or file effect, and hold no state;
//    the stores and the fragment build and throw no error;
// ③ the statements live in the store and the fragment: every member one HEAD call (non-async, no `.then`, deciding
//    nothing); the fragment is implemented once and spread into both sessions; the runner forwards each primitive once,
//    inline;
// ④ the use cases: HEAD's order in prepare, admission, drive, rollback and the retry's snapshot and admission; one inline
//    callback per transaction; the two compare-and-set writes are two members, each called once from its own callback,
//    each with its own 409; nothing awaited before a runner call but HEAD's; the publication after commit;
// ⑤ the effects are built with the resume's own logger (`task-execution.postgresql-child-lifecycle`), not RFC-681's; the
//    resume's dependency factory reads the runtime dependencies lazily;
// ⑥ the clock and id draws (count and place) and the error construction sites per function (resume 17, retry 12, history
//    check 3, trigger preflight 1); the trigger preflight is one definition, apart from the resume's private check.
// Only production files are read. Every source judgement has a negative control on altered text. Behaviour:
// `rfc694-task-resume-retry-goldens` replays HEAD's statement streams.
//
// The corpus is parsed and printed once for the whole guard (`printed` / `declared`, keyed on the file object: a negative
// control's altered file is a new object, printed afresh), and every test that reads the whole production corpus carries
// CORPUS_TIMEOUT. Why: on db1fdafbe's CI (run 48951987412, shard 4/4) the fragment test and the preflight test re-printed
// the ~3,300 production files four times between them under Bun's 15 s default and timed out at 34.7 s and 15.1 s (10.1 s
// and 4.7 s on bb0db1689's green run); the last test (it reads this file) locks the timeout on every corpus test.
import { existsSync, readFileSync } from 'node:fs'
import {
  backendBoundaryFiles,
  boundaryDeclaredNames,
  parseBackendBoundarySource,
  readBackendBoundaryAbs,
  readBackendBoundaryText,
  walkBackendBoundaryPaths,
} from './architecture/applicationBoundaryHelpers'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const TE = 'modules/task-execution/'
const RESUME = `${TE}application/taskResume`
const RETRY = `${TE}application/repositoryPreparationRetry`
const HISTORY = `${TE}application/taskHistoryExecutable`
const GATES = `${TE}application/taskRoutes/taskRouteGates`
const RETRY_NODE = `${TE}application/taskRoutes/retryNode`
const PORT = `${TE}application/ports/taskResume`
const RULES = `${TE}domain/repositoryPreparationRetry`
const STORE = `${TE}infrastructure/taskContinuationStore`
const FRAGMENT = `${TE}infrastructure/taskHistoryExecutableSession`
const COMMAND_SESSION = `${TE}infrastructure/taskRouteCommandSession`
const PARTICIPANT = `${TE}infrastructure/childTaskLifecycleParticipant`
const RECOVERY = `${TE}infrastructure/taskRecoveryOperations`
const OLD_RETRY = `${TE}infrastructure/repositoryPreparationRetryCommand`
const OLD_PREFLIGHT = `${TE}infrastructure/frozenTaskTriggerPreflight`
const PROVIDER = `${TE}composition/providerRuntime`
const APPLICATION = [RESUME, RETRY, HISTORY]
const PURE = [PORT, RULES]
const NEW_FILES = [RESUME, RETRY, HISTORY, PORT, RULES, STORE, FRAGMENT]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [RESUME]: [
    'resumeTaskProjection',
    'prepareResumeTaskProjection',
    'drivePreparedTaskResume',
    'TaskResumeProjectionOptions',
  ],
  [RETRY]: ['createRepositoryPreparationRetryCommand'],
  [HISTORY]: ['assertTaskHistoryExecutable'],
  [GATES]: ['assertFrozenTaskTriggerPreflight', 'FrozenTaskTriggerCandidate'],
  [RULES]: [
    'REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES',
    'REPOSITORY_PREPARATION_RETRYABLE_ATTEMPT_STATUSES',
    'RepositoryPreparationRetrySourceRow',
    'retryPreparationInput',
    'retryGitIdentity',
  ],
  [PORT]: [
    'TaskHistoryExecutableSession',
    'TaskResumeIntentRow',
    'TaskContinuationStatusWrite',
    'TaskContinuationEventIdentity',
    'TaskContinuationLifecycleTransitionEvent',
    'TaskContinuationAdmissionSession',
    'TaskResumeSnapshotSession',
    'TaskContinuationTransactions',
    'TaskResumeTaskRow',
    'TaskResumeReads',
    'TaskResumeEffects',
    'TaskResumeWorkspacePresence',
    'TaskResumeDependencies',
    'PreparedTaskResume',
    'RepositoryPreparationRetryTaskRow',
    'RepositoryPreparationAttemptRow',
    'RepositoryPreparationRetryReads',
    'RepositoryPreparationRetryStore',
    'RepositoryPreparationRetryDependencies',
  ],
  [STORE]: [
    'createTaskContinuationSession',
    'createTaskResumeSnapshotSession',
    'createTaskContinuationTransactions',
    'createTaskResumeReads',
    'createTaskResumeEffects',
    'TaskResumeStoreInput',
    'createTaskResumeDependencies',
    'createRepositoryPreparationRetryReads',
    'createRepositoryPreparationRetryStore',
  ],
  [FRAGMENT]: ['createTaskHistoryExecutableSession'],
}
const MOVED_NAMES = Object.values(MOVED).flat()
/** Same-named declarations elsewhere that are other things (none). */
const HOMONYMS: Readonly<Record<string, readonly string[]>> = {}
/** Names that left the tree with the deleted dead code (no caller, production or test, since RFC-370 v3). */
const DEAD = ['DurableTaskResumeCommand', 'assertResumeTaskBusinessAdmission']

/** The history fragment's members (one HEAD call each of `assertTaskHistoryExecutableInTx`). */
const FRAGMENT_MEMBERS = [
  'historyRestrictionsBound',
  'listSelectedRunIds',
  'listLeasedRunIds',
  'taskRunHistory',
  'checkHistoryRestrictions',
  'listRunRecordModes',
]
/** The admission session's own members (the fragment spread aside). */
const SESSION_MEMBERS = [
  'findIntent',
  'assertOwnerless',
  'lockTaskAggregate',
  'openOperationGeneration',
  'admitResume',
  'admitRepositoryPreparationRetry',
  'submitContinuation',
  'appendLifecycleTransition',
]
const SNAPSHOT_MEMBERS = ['listRunsWithCheckpoints', 'runSelection']
const RESUME_READS = [
  'findTask',
  'callRowStatus',
  'findRepositoryPreparationRun',
  'rollbackTargetSnapshot',
  'listHeldLeaseRuns',
]
const RETRY_READS = ['findTask', 'latestAttempt']
const EFFECTS = [
  'loadRollbackTarget',
  'checkRollbackBaseline',
  'killRunProcessTree',
  'rollbackRunWorktrees',
]
/** HEAD's call per member (the code of the member's body, comments removed, on one line). */
const ONE_CALL: Readonly<Record<string, RegExp>> = {
  historyRestrictionsBound: /^\{ return Boolean\(restrictions\); \}$/,
  listSelectedRunIds: /^\{ const \{ nodeRunSelections \} = tablesOf\(tx\); return tx\.select\(/,
  listLeasedRunIds: /^\{ const \{ runtimeSessionLeases \} = tablesOf\(tx\); return tx\.select\(/,
  taskRunHistory: /^\{ return createRunSelectionReader\(tx\)\.familyHistory\(taskId, \{\}\); \}$/,
  checkHistoryRestrictions: /^\{ return restrictions\.check\(tx, request\); \}$/,
  listRunRecordModes: /^\{ const \{ nodeRuns \} = tablesOf\(tx\); return tx\.select\(/,
  findIntent: /^\{ const \{ taskExecutionIntents \} = tablesOf\(tx\); return tx\.select\(\)/,
  assertOwnerless: /^\{ return assertTaskOwnerlessTx\(tx, taskId\); \}$/,
  lockTaskAggregate: /^\{ return taskAggregateWrite\.lockTaskAggregateRoot\(tx, taskId\); \}$/,
  openOperationGeneration:
    /^\{ return resolveTaskExecutionGenerationInTx\(tx, taskId, request\); \}$/,
  admitResume: /^\{ const \{ tasks \} = tablesOf\(tx\); return tx\.update\(tasks\)/,
  admitRepositoryPreparationRetry:
    /^\{ const \{ tasks \} = tablesOf\(tx\); return tx\.update\(tasks\)/,
  submitContinuation: /^\{ return submitTaskContinuation\(tx, input\); \}$/,
  appendLifecycleTransition:
    /^\{ return appendTaskLifecycleTransitionCommittedEvent\(tx, input\); \}$/,
}

const slash = (path: string) => path.split('\\').join('/')
const parse = parseBackendBoundarySource
const read = readBackendBoundaryText
const flat = (text: string) => text.replace(/\s+/g, ' ')
/** The code without its comments (printed from the syntax tree; strings kept), on one line, chains joined, spreads spaced. */
const code = (path: string, text: string) =>
  flat(ts.createPrinter({ removeComments: true }).printFile(parse(path, text)))
    .replace(/\s+\./g, '.')
    .replace(/,\.\.\./g, ', ...')
    .trim()
const count = (body: string, marker: string) => body.split(marker).length - 1
interface CorpusFile {
  readonly rel: string
  readonly text: string
}
const PRINTED = new WeakMap<CorpusFile, string>()
const DECLARED = new WeakMap<CorpusFile, readonly string[]>()
/** `code()` of a corpus file, once per file object (the corpus tests share it; an altered file is a new object). */
function printed(file: CorpusFile): string {
  let out = PRINTED.get(file)
  if (out === undefined) PRINTED.set(file, (out = code(file.rel, file.text)))
  return out
}
/** `declaredNames()` of a corpus file, once per file object. */
function declared(file: CorpusFile): readonly string[] {
  let out = DECLARED.get(file)
  if (out === undefined) DECLARED.set(file, (out = declaredNames(file.rel, file.text)))
  return out
}
const walk = (dir: string): string[] => walkBackendBoundaryPaths(dir)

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
  readonly names: readonly string[]
}
/** Module specifiers (static, type-only, export-from, dynamic `import()`, `mock.module`), as src paths. */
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
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        node.expression.getText() === 'mock.module') &&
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

/**
 * What an application, port or domain file may not take. The application use cases draw HEAD's ids themselves (`ulid`,
 * as RFC-681's retry does); the port and the rules take no id source.
 */
function forbidden(rel: string, text: string): string[] {
  return specifiers(join(SRC, `${rel}.ts`), text)
    .filter(
      ({ target }) =>
        /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
        /(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) ||
        /^modules\/task-execution\/public(?:\/|$)/.test(target) ||
        /^db(?:\/|$)/.test(target) ||
        /^(?:drizzle-orm|hono|bun:sqlite)(?:\/|$)/.test(target) ||
        (target === 'ulid' && !APPLICATION.includes(rel)) ||
        /^(?:node:)?(?:fs|fs\/promises|child_process|path|timers)$/.test(target) ||
        /^platform\/persistence(?:\/|$)/.test(target) ||
        /^platform\/execution(?:\/|$)/.test(target) ||
        /^platform\/logging(?:\/|$)/.test(target) ||
        /^platform\/websocket(?:\/|$)/.test(target) ||
        /^platform\/events\/committed\/(?:runtime|committedEventReads)$/.test(target) ||
        target === 'bootstrap/persistenceSchema',
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Persistence row types and handles, statement builders, primitives, write protocols and effects (comments removed). */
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
  ['createNodeRunQueries(', /\bcreateNodeRunQueries\(/],
  ['createRunSelectionReader(', /\bcreateRunSelectionReader\(/],
  ['assertTaskOwnerlessTx(', /\bassertTaskOwnerlessTx\b/],
  ['lockTaskAggregateRoot(', /\blockTaskAggregateRoot\b/],
  ['resolveTaskExecutionGenerationInTx(', /\bresolveTaskExecutionGenerationInTx\b/],
  ['submitTaskContinuation(', /\bsubmitTaskContinuation\b/],
  [
    'appendTaskLifecycleTransitionCommittedEvent(',
    /\bappendTaskLifecycleTransitionCommittedEvent\b/,
  ],
  ['assertTaskHistoryExecutableInTx(', /\bassertTaskHistoryExecutableInTx\b/],
  ['publishCommittedEventsAfterCommit(', /\bpublishCommittedEventsAfterCommit\b/],
  ['DrizzleTaskRollbackQueries', /\bDrizzleTaskRollbackQueries\b/],
  ['loadRollbackTargetFrom(', /\bloadRollbackTargetFrom\b/],
  ['rollbackNodeRunWorktrees(', /\brollbackNodeRunWorktrees\b/],
  ['killStaleRunProcessTree(', /\bkillStaleRunProcessTree\b/],
  ['taskReadColumns(', /\btaskReadColumns\b/],
  ['taskWorkspaceUnboundSql(', /\btaskWorkspaceUnboundSql\b/],
  ['ProviderTaskExecutionModule', /\bProviderTaskExecutionModule\b/],
  ['createLogger(', /\bcreateLogger\(/],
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
      if (/^new (?:Map|WeakMap|Set|WeakSet|Array)\b|^\[\]$|^\{\}$/.test(init))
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
/** Top-level function names of a file. */
function functionNames(rel: string, text: string): string[] {
  return parse(rel, text)
    .statements.filter(ts.isFunctionDeclaration)
    .flatMap((fn) => (fn.name === undefined ? [] : [fn.name.text]))
}
/** `new XxxError(` sites of a body, in order (class and first argument), plain `Error` included. */
const errorSites = (body: string): string[] =>
  (body.match(/\bnew \w*Error\((?:'[^']*'|[^,)]*)/g) ?? []).map((site) =>
    site.replace(/^new (\w+)\(/, '$1 '),
  )
/** The members of the object literal a factory builds (method declarations, property assignments, accessors, spreads). */
function factoryMembers(
  rel: string,
  text: string,
  factory: string,
): Map<string, { readonly kind: string; readonly async: boolean; readonly body: string }> {
  const sf = parse(rel, text)
  const out = new Map<string, { kind: string; async: boolean; body: string }>()
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === factory,
  )
  if (fn?.body === undefined) return out
  let spreads = 0
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node) && ts.isCallExpression(node.parent)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          out.set(`...${spreads++}`, {
            kind: 'spread',
            async: false,
            body: code('spread', property.expression.getText(sf)),
          })
          continue
        }
        const name = property.name?.getText(sf) ?? '?'
        if (ts.isMethodDeclaration(property) && property.body !== undefined)
          out.set(name, {
            kind: 'method',
            async:
              ts.getModifiers(property)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ??
              false,
            body: code(name, property.body.getText(sf)),
          })
        else if (ts.isGetAccessorDeclaration(property) && property.body !== undefined)
          out.set(name, {
            kind: 'getter',
            async: false,
            body: code(name, property.body.getText(sf)),
          })
        else
          out.set(name, {
            kind: 'property',
            async: ts.isPropertyAssignment(property)
              ? /^async\b/.test(property.initializer.getText(sf))
              : false,
            body: ts.isPropertyAssignment(property)
              ? code(name, property.initializer.getText(sf))
              : code(name, property.getText(sf)),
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
/** The participant: its factory and dependency types only; `resume` calls the use case over the store's factory. */
const PARTICIPANT_RESUME =
  'async resume(input: Parameters<ChildTaskLifecycleParticipant["resume"]>[0], topology: Parameters<ChildTaskLifecycleParticipant["resume"]>[1]) { await resumeTaskProjection(createTaskResumeDependencies(dependencies), input, topology); },'
function participantFindings(text: string): string[] {
  const findings: string[] = []
  const declared = declaredNames(PARTICIPANT, text).sort()
  const expected = [
    'ChildTaskLifecycleDependencies',
    'ChildTaskLifecycleRuntimePorts',
    'createChildTaskLifecycleParticipant',
  ]
  if (JSON.stringify(declared) !== JSON.stringify(expected))
    findings.push(`declares ${declared.join(', ')}`)
  const body = code(PARTICIPANT, text).replaceAll("['resume']", '["resume"]')
  if (count(body, PARTICIPANT_RESUME) !== 1) findings.push('the resume member does something else')
  const sites = specifiers(join(SRC, `${PARTICIPANT}.ts`), text)
  if (!sites.some((site) => site.target === RESUME && site.names.includes('resumeTaskProjection')))
    findings.push('the use case is not the application one')
  if (
    !sites.some(
      (site) => site.target === STORE && site.names.includes('createTaskResumeDependencies'),
    )
  )
    findings.push('the dependencies are not the store factory')
  // rfc517 pins the execution module's type import (the stop surface's type).
  if (
    !sites.some(
      (site) =>
        site.target === `${TE}infrastructure/taskExecutionModule` &&
        site.typeOnly &&
        site.names.includes('ProviderTaskExecutionModule'),
    )
  )
    findings.push('the ProviderTaskExecutionModule type import is gone')
  // The dependency types name the handle and the execution module (HEAD's types); nothing else is a statement marker.
  findings.push(
    ...statementMarkers(PARTICIPANT, text).filter(
      (m) => !m.endsWith('ProviderTaskExecutionModule') && !m.endsWith('PersistenceDb'),
    ),
  )
  return findings
}

/** The resume use case: HEAD's order per function and the transaction shapes. */
function resumeFindings(text: string): string[] {
  const findings: string[] = []
  findings.push(
    ...orderFindings('prepare', functionBody(RESUME, text, 'prepareResumeTaskProjection'), [
      'await dependencies.activity.awaitReleasedSettled(input.taskId)',
      'const task = await loadResumeTask(dependencies.reads, input.taskId)',
      'await assertResumeAdmission(dependencies, task)',
      'return admitResume(dependencies, task, input.runtime.actorUserId, input.context)',
    ]),
  )
  // The settle wait is the first statement (nothing awaited before it; RFC-359 two-phase stop).
  const sf = parse(RESUME, text)
  const prepare = sf.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === 'prepareResumeTaskProjection',
  )
  if (
    code('first', prepare?.body?.statements[0]?.getText(sf) ?? '') !==
    'await dependencies.activity.awaitReleasedSettled(input.taskId);'
  )
    findings.push('prepare: the settle wait is not the first statement')
  findings.push(
    ...orderFindings('business', functionBody(RESUME, text, 'assertResumeBusinessAdmission'), [
      'if (dependencies.activity.isActive(task.id)) {',
      "throw new ConflictError('task-not-resumable'",
      'if (!RESUMABLE_TASK_STATUSES.includes(task.status)) {',
      "throw new ConflictError('task-not-resumable'",
      'if (task.parentTaskId !== null && task.parentNodeRunId !== null) {',
      'const parent = (await dependencies.reads.callRowStatus(task.parentNodeRunId))[0]',
      "throw new ConflictError('call-row-finalized'",
      'validateFrozenTrigger(task)',
    ]),
    // 2026-12-23: the workspace gates are a function of their own, which a node retry and a workflow sync ask before their first
    // write; the resume's own order is HEAD's (business, workspace, source fence).
    ...orderFindings('admission gates', functionBody(RESUME, text, 'assertResumeAdmission'), [
      'await assertResumeBusinessAdmission(dependencies, task)',
      'await assertWorkspaceAvailable(dependencies, task)',
      'if (task.sourceTerminationFence !== null) {',
      'throw new ConflictError(',
    ]),
    ...orderFindings('workspace alone', functionBody(RESUME, text, 'assertResumableWorkspace'), [
      'await assertWorkspaceAvailable(dependencies, await loadResumeTask(dependencies.reads, taskId))',
    ]),
    ...orderFindings('workspace gates', functionBody(RESUME, text, 'assertWorkspaceAvailable'), [
      'await dependencies.reads.findRepositoryPreparationRun(task.id)',
      'const phase = taskWorkspacePhase({',
      "if (phase === 'preparing') {",
      "throw new ConflictError('task-repo-prep-incomplete'",
      "if (phase === 'pruning') {",
      "throw new ConflictError('workspace-pruning'",
      "phase === 'pruned' || isTaskWorkspaceUnbound(task.worktreePath) || !(await dependencies.workspacePresence.exists(task.worktreePath))",
      "throw new DomainError('task-worktree-missing'",
      'const rollbackTarget = await dependencies.reads.rollbackTargetSnapshot(task.id)',
      // RFC-726: the public signature spells an unbound reference `null`.
      'if (await dependencies.workspacePresence.exists(workspaceRefOrNull(repository.worktreePath))) {',
      "throw new DomainError('task-worktree-missing'",
    ]),
  )
  // The admission: the id and the clock drawn before the transaction, nothing awaited before it; one inline callback.
  const admit = functionBody(RESUME, text, 'admitResume')
  findings.push(
    ...orderFindings('admit', admit, [
      'const intentId = context?.operation.operationId ?? ulid()',
      'const now = Date.now()',
      'const result = await dependencies.transactions.serializable(async (session) => {',
      'await dependencies.publishAfterCommit(result.eventRefs)',
      'return result.prepared',
    ]),
  )
  if (
    count(admit.slice(0, admit.indexOf('dependencies.transactions.serializable(')), 'await ') !== 1
  )
    findings.push('admit: something is awaited before the transaction')
  const callbacks = inlineCallbacks(
    RESUME,
    text,
    'admitResume',
    'dependencies.transactions.serializable',
  )
  if (callbacks.length !== 1 || callbacks[0] === '<not an inline callback>')
    findings.push('admit: not one inline serializable callback')
  const callback = callbacks[0] ?? ''
  findings.push(
    ...orderFindings('admit callback', callback, [
      "await assertTaskHistoryExecutable(session, 'resume', task.id)",
      'await session.assertOwnerless(task.id)',
      'await session.lockTaskAggregate(task.id)',
      "await session.openOperationGeneration(task.id, { kind: 'operation', cause: 'resume', operationRef: intentId, })",
      'const changed = await session.admitResume({ taskId: task.id, expectedStatus: task.status, expectedLifecycleRevision: task.lifecycleEventRevision, })',
      "throw new ConflictError('task-not-resumable', `task '${task.id}' changed state while admitting resume`)",
      'const submitted = await session.submitContinuation({',
      "if (submitted.intentId !== intentId) throw new ConflictError('resume-command-conflict', 'another continuation won admission')",
      'const identity = taskCommandEventIdentity(context)',
      'const eventRef = await session.appendLifecycleTransition({',
    ]),
  )
  if (/dependencies\./.test(callback)) findings.push('admit callback: touches the dependencies')
  if (/Date\.now\(|ulid\(/.test(callback)) findings.push('admit callback: draws a clock or an id')
  // The drive: the identity check, the intent read in its own serializable transaction, the two silent returns, the
  // drive profile and the submission.
  const drive = functionBody(RESUME, text, 'drivePreparedTaskResume')
  findings.push(
    ...orderFindings('drive', drive, [
      'if (prepared.taskId !== input.taskId) throw new ConflictError(',
      'const admitted = await dependencies.transactions.serializable(async (session) => { return readResumeIntent(session, input.taskId, prepared.intentId); })',
      "if (!admitted) throw new ConflictError('resume-command-conflict', 'resume command was not admitted')",
      "if (!['pending', 'claimed'].includes(admitted.state)) return",
      'if (dependencies.activity.isActive(input.taskId)) return',
      'const task = await loadResumeTask(dependencies.reads, input.taskId)',
      'const coordinator = dependencies.coordinatorFactory.coordinatorFor({',
      "...(task.parentTaskId === null ? {} : { runConfig: { kind: 'inherit-parent' as const, parent: input.runtime.runConfig } })",
      'failure: TASK_RESUME_FAILURE',
      'rollbackForResume(dependencies, { taskId: input.taskId, executionContext: context.execution, })',
      "completionMode: options.completionMode ?? 'background'",
    ]),
  )
  // The rollback: the target, one inline snapshot read, the held leases on the root, then HEAD's three passes.
  const rollback = functionBody(RESUME, text, 'rollbackForResume')
  findings.push(
    ...orderFindings('rollback', rollback, [
      'const rollbackTarget = await dependencies.effects.loadRollbackTarget(input.taskId)',
      "throw new NotFoundError('task-not-found'",
      'await dependencies.transactions.snapshotRead(async (session) => { const runs = await session.listRunsWithCheckpoints(input.taskId); const rollbackRuns = await selectResumeRollbackTargets(runs, session.runSelection(), input.taskId); return { runs, rollbackRuns }; })',
      'const held = await dependencies.reads.listHeldLeaseRuns(input.taskId)',
      'for (const nodeRunId of heldIds) {',
      "code: 'live-child-survived'",
      'await reapRun(dependencies, { taskId: input.taskId, run, heldLease: true,',
      'const outcome = await dependencies.effects.checkRollbackBaseline(rollbackTarget, run)',
      "code: 'snapshot-lost'",
      'if (!heldIds.has(run.id)) {',
      'await reapRun(dependencies, { taskId: input.taskId, run, heldLease: false,',
      'const outcome = await dependencies.effects.rollbackRunWorktrees(rollbackTarget, run)',
      "code: 'snapshot-lost'",
    ]),
    ...orderFindings('reap', functionBody(RESUME, text, 'reapRun'), [
      'const outcome: TaskRouteKillOutcome = await dependencies.effects.killRunProcessTree(input.run)',
      "if (outcome === 'killed') { dependencies.log.warn('stale runtime child reaped before task resume'",
      "const unsafe = input.heldLease ? outcome !== 'not-alive' && outcome !== 'killed' : outcome === 'kill-failed'",
      'await markUnsafeResume(dependencies, {',
      'input.heldLease && (await dependencies.runtimeSessionLeases.repairAfterOrphanReap(input.run.id)) !== 1',
      'await markUnsafeResume(dependencies, {',
    ]),
    ...orderFindings('unsafe', functionBody(RESUME, text, 'markUnsafeResume'), [
      'const now = Date.now()',
      'await dependencies.persistence.runtimeLifecycle.trySet({',
      "allowedFrom: ['pending']",
      'await dependencies.persistence.recoveryAdministration.recordEvent({ id: ulid(),',
      'throw new ConflictError(input.code, input.detail)',
    ]),
  )
  return findings
}

/** The retry use case: HEAD's snapshot gates and admission. */
function retryFindings(text: string): string[] {
  const findings = orderFindings('snapshot', functionBody(RETRY, text, 'loadRetrySnapshot'), [
    'const rows = await dependencies.store.reads.findTask(taskId)',
    "throw new NotFoundError('task-not-found'",
    'await dependencies.awaitTaskSettled(taskId)',
    'if (dependencies.isTaskActive(taskId)) {',
    "throw new ConflictError('task-still-running'",
    'REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES.includes(',
    "throw new ConflictError('task-still-running'",
    'if (!isTaskWorkspaceUnbound(task.worktreePath)) {',
    "throw new ConflictError('repo-prep-already-complete'",
    "throw new DomainError('workspace-pruned'",
    "throw new ConflictError('workspace-pruning'",
    'if (task.sourceTerminationFence !== null) {',
    'const prep = (await dependencies.store.reads.latestAttempt(taskId))[0] ?? null',
    "throw new ConflictError('repo-prep-run-missing'",
    'REPOSITORY_PREPARATION_RETRYABLE_ATTEMPT_STATUSES.includes(',
    "throw new ConflictError('repo-prep-not-retryable'",
    'retryPreparationInput(task)',
    'retryGitIdentity(task)',
  ])
  const admit = functionBody(RETRY, text, 'admitRetry')
  findings.push(
    ...orderFindings('retry admit', admit, [
      'const now = dependencies.now?.() ?? Date.now()',
      'const nextId = dependencies.id ?? ulid',
      'authorization?.context.operation.operationId ?? nextId()',
      'const intentId = nextId()',
      'const committed = await dependencies.store.transactions.serializable(async (session) => {',
      'await dependencies.store.publishAfterCommit(committed.events)',
      'return committed.intentId',
    ]),
  )
  if (
    count(
      admit.slice(0, admit.indexOf('dependencies.store.transactions.serializable(')),
      'await ',
    ) !== 1
  )
    findings.push('retry admit: something is awaited before the transaction')
  const callbacks = inlineCallbacks(
    RETRY,
    text,
    'admitRetry',
    'dependencies.store.transactions.serializable',
  )
  if (callbacks.length !== 1 || callbacks[0] === '<not an inline callback>')
    findings.push('retry admit: not one inline serializable callback')
  const callback = callbacks[0] ?? ''
  findings.push(
    ...orderFindings('retry callback', callback, [
      'await session.assertOwnerless(snapshot.task.id)',
      'await session.lockTaskAggregate(snapshot.task.id)',
      "await session.openOperationGeneration(snapshot.task.id, { kind: 'operation', cause: 'retry', operationRef, })",
      'const admittedRows = await session.admitRepositoryPreparationRetry({',
      "throw new ConflictError('task-still-running', `task '${snapshot.task.id}' changed during repository preparation`)",
      'await session.submitContinuation({',
      "{ source: 'auto' as const, actorUserId: null }",
      "{ source: 'rest' as const, actorUserId: authorization.actorUserId }",
      'const event = await session.appendLifecycleTransition({',
      'identity: { operationRef, eventGroupId: operationRef, eventGroupOrdinal: 0, ...taskCommandEventIdentity(authorization?.context), },',
    ]),
  )
  if (/dependencies\./.test(callback)) findings.push('retry callback: touches the dependencies')
  if (/Date\.now\(|ulid\(|nextId\(/.test(callback))
    findings.push('retry callback: draws a clock or an id')
  findings.push(
    ...orderFindings(
      'retry command',
      functionBody(RETRY, text, 'createRepositoryPreparationRetryCommand'),
      [
        'const snapshot = await loadRetrySnapshot(dependencies, taskId)',
        'const intentId = await admitRetry(dependencies, snapshot, authorization)',
        "await dependencies.coordinator.submit({ taskId, intentId, completionMode: 'background' })",
      ],
    ),
  )
  return findings
}

/**
 * The history executable check: HEAD's order (`taskRecoveryOperations.ts:1070-1123` at c5d064a) — a missing restriction
 * provider is refused before any read (the fragment's `historyRestrictionsBound()` is the first anchor and the first
 * statement), then H1 the selections, H2 the leases, H3 the run history, H4 the restriction check and its 409, H5 the
 * record modes in batches of 400 and their 409; each fragment member called once.
 */
const HISTORY_ORDER = [
  "if (!session.historyRestrictionsBound()) throw new Error('task-history-restriction-provider-required');",
  'const selected = await session.listSelectedRunIds(taskId);',
  'const held = await session.listLeasedRunIds(taskId);',
  'const history = await session.taskRunHistory(taskId);',
  'const decision = await session.checkHistoryRestrictions({ action, taskId, nodeRunIds: [...ids].sort(), gates: [], });',
  "if (!decision.allowed) throw new ConflictError('history-only', `task ${taskId} has history-only ${action} dependencies`, { restrictions: decision.restrictions });",
  'for (let offset = 0; offset < ids.size; offset += 400) { const batch = [...ids].slice(offset, offset + 400); const rows = await session.listRunRecordModes(taskId, batch);',
  "throw new ConflictError('history-only', `task ${taskId} has unresolved ${action} dependencies`);",
]
function historyFindings(text: string): string[] {
  const body = functionBody(HISTORY, text, 'assertTaskHistoryExecutable')
  const findings = orderFindings('history', body, HISTORY_ORDER)
  for (const member of FRAGMENT_MEMBERS)
    if (count(body, `session.${member}(`) !== 1)
      findings.push(`history: ${member} is not called once`)
  const sf = parse(HISTORY, text)
  const fn = sf.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === 'assertTaskHistoryExecutable',
  )
  if (code('first', fn?.body?.statements[0]?.getText(sf) ?? '') !== HISTORY_ORDER[0])
    findings.push('history: the missing provider is not refused before any read')
  return findings
}

/** The two compare-and-set writes: two members, each called once from its own use case's callback. */
function casFindings(resume: string, retry: string, store: string): string[] {
  const findings: string[] = []
  const calls = (text: string, member: string) => count(code('x', text), `session.${member}(`)
  if (calls(resume, 'admitResume') !== 1 || calls(retry, 'admitResume') !== 0)
    findings.push('admitResume is not called once, by the resume')
  if (
    calls(retry, 'admitRepositoryPreparationRetry') !== 1 ||
    calls(resume, 'admitRepositoryPreparationRetry') !== 0
  )
    findings.push('admitRepositoryPreparationRetry is not called once, by the retry')
  const members = factoryMembers(STORE, store, 'createTaskContinuationSession')
  const resumeCas = members.get('admitResume')?.body ?? ''
  const retryCas = members.get('admitRepositoryPreparationRetry')?.body ?? ''
  if (
    resumeCas.includes('taskWorkspaceUnboundSql(') ||
    !resumeCas.includes('.returning({ lifecycleEventRevision: tasks.lifecycleEventRevision })')
  )
    findings.push('admitResume is not HEAD resume CAS')
  if (
    !retryCas.includes('taskWorkspaceUnboundSql(tasks.workspaceRootRef)') ||
    !retryCas.includes('.returning({ revision: tasks.lifecycleEventRevision })')
  )
    findings.push('admitRepositoryPreparationRetry is not HEAD retry CAS')
  for (const [name, body] of [
    ['admitResume', resumeCas],
    ['admitRepositoryPreparationRetry', retryCas],
  ] as const)
    for (const predicate of [
      'eq(tasks.id, input.taskId)',
      'eq(tasks.status, input.expectedStatus)',
      'eq(tasks.lifecycleEventRevision, input.expectedLifecycleRevision)',
      'isNull(tasks.workspacePruningAt)',
      'isNull(tasks.workspacePrunedAt)',
      'isNull(tasks.sourceTerminationFence)',
      "status: 'pending'",
      'lifecycleEventRevision: sql `${tasks.lifecycleEventRevision} + 1`',
    ])
      if (!body.includes(predicate)) findings.push(`${name}: ${predicate} missing`)
  // Neither member takes a code or decides: a 409 belongs to its use case.
  for (const body of [resumeCas, retryCas])
    if (/ConflictError|throw |code/.test(body)) findings.push('a CAS member decides')
  return findings
}

/** The store: the sessions, the runner, the reads, the effects and the factories, one HEAD call per member. */
function storeFindings(text: string): string[] {
  const findings: string[] = []
  const check = (factory: string, expected: readonly string[], query: readonly string[] = []) => {
    const members = factoryMembers(STORE, text, factory)
    const names = [...members.keys()].sort()
    if (JSON.stringify(names) !== JSON.stringify([...expected].sort()))
      findings.push(`${factory}: members ${names.join(', ')}`)
    for (const [name, m] of members) {
      if (m.kind === 'spread') continue
      if (m.async) findings.push(`${factory}.${name}: async`)
      if (/\bawait\b|\.then\(|\.catch\(|\.finally\(/.test(m.body))
        findings.push(`${factory}.${name}: awaited or chained`)
      const pattern = ONE_CALL[name]
      if (pattern !== undefined && !pattern.test(m.body))
        findings.push(`${factory}.${name}: not HEAD's one call`)
      if (query.includes(name) && !/return (?:tx|db)\.(?:select|update)\(/.test(m.body))
        findings.push(`${factory}.${name}: not the query`)
    }
  }
  const session = factoryMembers(STORE, text, 'createTaskContinuationSession')
  const spreads = [...session.values()]
    .filter((m) => m.kind === 'spread')
    .map((m) => m.body.replace(/;$/, ''))
  if (
    JSON.stringify(spreads) !==
    JSON.stringify(['createTaskHistoryExecutableSession(tx, historyRestrictions)'])
  )
    findings.push(`the admission session spreads ${spreads.join(', ') || 'no fragment'}`)
  check(
    'createTaskContinuationSession',
    ['...0', ...SESSION_MEMBERS],
    ['findIntent', 'admitResume', 'admitRepositoryPreparationRetry'],
  )
  check('createTaskResumeSnapshotSession', SNAPSHOT_MEMBERS)
  check('createTaskResumeReads', RESUME_READS, [
    'findTask',
    'callRowStatus',
    'findRepositoryPreparationRun',
    'listHeldLeaseRuns',
  ])
  check('createRepositoryPreparationRetryReads', RETRY_READS, ['findTask'])
  check('createTaskResumeEffects', EFFECTS)
  // The runner: each member forwards inline, once, to HEAD's primitive and opens its session on the transaction.
  const runner = code(STORE, functionBody(STORE, text, 'createTaskContinuationTransactions'))
  if (
    count(
      runner,
      'withSerializableTaskExecution(dependencies.db, async (tx) => body(createTaskContinuationSession(tx, dependencies.historyRestrictions)))',
    ) !== 1 ||
    count(
      runner,
      'databaseSessionFor(dependencies.db).snapshotRead(async (tx) => body(createTaskResumeSnapshotSession(tx)))',
    ) !== 1 ||
    count(runner, 'withSerializableTaskExecution(') !== 1 ||
    count(runner, '.snapshotRead(') !== 1
  )
    findings.push('the runner does not forward each primitive once, inline')
  // The effects: HEAD's handle-free target and the resume's own logger, never RFC-681's continuation effects.
  const effects = functionBody(STORE, text, 'createTaskResumeEffects')
  if (
    !effects.includes('loadRollbackTargetFrom(new DrizzleTaskRollbackQueries(db), taskId)') ||
    // RFC-725: the rollback runs on the deployment's workspace git operations the resume was given.
    !effects.includes(
      'rollbackNodeRunWorktrees(target, run.rollback, { checkOnly: true }, log, git)',
    ) ||
    !effects.includes('rollbackNodeRunWorktrees(target, run.rollback, {}, log, git)') ||
    !effects.includes('killStaleRunProcessTree(run)')
  )
    findings.push('the effects are not HEAD resume effects')
  const loggers = code(STORE, text).match(/createLogger\('[^']*'\)/g) ?? []
  if (
    JSON.stringify(loggers) !==
    JSON.stringify(["createLogger('task-execution.postgresql-child-lifecycle')"])
  )
    findings.push(`the store logs under ${loggers.join(', ') || 'no logger'}`)
  if (
    !/const log = createLogger\('task-execution\.postgresql-child-lifecycle'\)/.test(
      code(STORE, text),
    )
  )
    findings.push('the effects logger is not the module log')
  if (/createTaskRouteContinuationEffects|taskRouteCommandSession/.test(code(STORE, text)))
    findings.push('the store reuses the task routes effects')
  // The lazy factory: outside its getters only the handle and the restriction port are read.
  const factory = factoryMembers(STORE, text, 'createTaskResumeDependencies')
  for (const name of [
    'activity',
    'workspacePresence',
    'persistence',
    'runtimeSessionLeases',
    'log',
    'coordinatorFactory',
  ])
    if (
      factory.get(name)?.kind !== 'getter' ||
      factory.get(name)?.body !== `{ return input.${name}; }`
    )
      findings.push(`createTaskResumeDependencies.${name} is not a lazy getter`)
  const eager = [...factory]
    .filter(([, m]) => m.kind !== 'getter')
    .map(([, m]) => m.body)
    .join(' ')
  const reads = (eager.match(/\binput\.\w+/g) ?? []).sort()
  // RFC-725: the effects are built on the deployment's workspace git operations (a required selection, given with the handle).
  if (
    JSON.stringify([...new Set(reads)]) !==
    JSON.stringify(['input.db', 'input.workspaceGitOperations'])
  )
    findings.push(`createTaskResumeDependencies reads ${[...new Set(reads)].join(', ')} eagerly`)
  // The publications hand the committed events over on the root handle.
  if (count(code(STORE, text), 'publishCommittedEventsAfterCommit(input.db, eventRefs)') !== 2)
    findings.push('the publications are not on the root handle')
  return findings
}

/** The history fragment: implemented once (its statements nowhere else), spread into both sessions. */
function fragmentFindings(files: readonly CorpusFile[]): string[] {
  const findings: string[] = []
  const fragment = files.find((f) => f.rel === FRAGMENT)?.text ?? ''
  const members = factoryMembers(FRAGMENT, fragment, 'createTaskHistoryExecutableSession')
  const names = [...members.keys()].sort()
  if (JSON.stringify(names) !== JSON.stringify([...FRAGMENT_MEMBERS].sort()))
    findings.push(`fragment members ${names.join(', ')}`)
  for (const [name, m] of members) {
    if (m.async) findings.push(`fragment.${name}: async`)
    if (/\bawait\b|\.then\(/.test(m.body)) findings.push(`fragment.${name}: awaited or chained`)
    if (!(ONE_CALL[name]?.test(m.body) ?? false))
      findings.push(`fragment.${name}: not HEAD's one call`)
  }
  // The fragment's statements appear in no other production file; the factory is spread once into each session.
  for (const file of files) {
    if (file.rel === FRAGMENT) continue
    const text = printed(file)
    if (
      [
        '.select({ id: nodeRunSelections.selectedRunId })',
        '.select({ id: runtimeSessionLeases.leaseNodeRunId })',
        '.select({ id: nodeRuns.id, recordMode: nodeRuns.recordMode })',
      ].some((statement) => text.includes(statement))
    )
      findings.push(`${file.rel}: holds a history fragment statement`)
    const spreads = count(text, '...createTaskHistoryExecutableSession(tx, historyRestrictions)')
    const expected = file.rel === STORE || file.rel === COMMAND_SESSION ? 1 : 0
    if (spreads !== expected) findings.push(`${file.rel}: spreads the fragment ${spreads} times`)
  }
  return findings
}

/** Clock and id draws per function (HEAD's places: the admission's intent id and clock, the unsafe mark's clock and id). */
const DRAWS: Readonly<Record<string, readonly [string, number, number]>> = {
  // [file, clock draws, id draws]
  admitResume: [RESUME, 1, 1],
  markUnsafeResume: [RESUME, 1, 1],
  readResumeIntent: [RESUME, 0, 0],
  validateFrozenTrigger: [RESUME, 0, 0],
  loadResumeTask: [RESUME, 0, 0],
  assertResumeBusinessAdmission: [RESUME, 0, 0],
  assertWorkspaceAvailable: [RESUME, 0, 0],
  assertResumableWorkspace: [RESUME, 0, 0],
  assertResumeAdmission: [RESUME, 0, 0],
  reapRun: [RESUME, 0, 0],
  rollbackForResume: [RESUME, 0, 0],
  prepareResumeTaskProjection: [RESUME, 0, 0],
  drivePreparedTaskResume: [RESUME, 0, 0],
  resumeTaskProjection: [RESUME, 0, 0],
  loadRetrySnapshot: [RETRY, 0, 0],
  admitRetry: [RETRY, 1, 3],
  createRepositoryPreparationRetryCommand: [RETRY, 0, 0],
  assertTaskHistoryExecutable: [HISTORY, 0, 0],
}
function drawFindings(name: string, body: string, clocks: number, ids: number): string[] {
  const clock = count(body, 'Date.now()')
  // `ulid()` drawn, `?? ulid` handed over as the id source (drawn by `nextId()`), `nextId()` drawn.
  const id =
    (body.match(/\bulid\(\)/g)?.length ?? 0) +
    (body.match(/\?\? ulid(?!\()/g)?.length ?? 0) +
    count(body, 'nextId()')
  return clock === clocks && id === ids ? [] : [`${name}: clock/id ${clock}/${id}`]
}
/** HEAD's domain error construction sites per function (plain `Error` included). */
const ERRORS: Readonly<Record<string, readonly [string, number]>> = {
  readResumeIntent: [RESUME, 2],
  loadResumeTask: [RESUME, 1],
  assertResumeBusinessAdmission: [RESUME, 3],
  assertWorkspaceAvailable: [RESUME, 4],
  assertResumableWorkspace: [RESUME, 0],
  assertResumeAdmission: [RESUME, 1],
  admitResume: [RESUME, 2],
  markUnsafeResume: [RESUME, 1],
  rollbackForResume: [RESUME, 1],
  drivePreparedTaskResume: [RESUME, 2],
  validateFrozenTrigger: [RESUME, 0],
  reapRun: [RESUME, 0],
  prepareResumeTaskProjection: [RESUME, 0],
  resumeTaskProjection: [RESUME, 0],
  loadRetrySnapshot: [RETRY, 9],
  admitRetry: [RETRY, 1],
  createRepositoryPreparationRetryCommand: [RETRY, 0],
  retryPreparationInput: [RULES, 1],
  retryGitIdentity: [RULES, 1],
  assertTaskHistoryExecutable: [HISTORY, 3],
  assertFrozenTaskTriggerPreflight: [GATES, 1],
}

const PRODUCTION = backendBoundaryFiles()

describe('RFC-694 ① the placement', () => {
  test(
    'the two deleted files are gone and no file takes them by any path form',
    () => {
      expect(existsSync(join(SRC, `${OLD_RETRY}.ts`))).toBe(false)
      expect(existsSync(join(SRC, `${OLD_PREFLIGHT}.ts`))).toBe(false)
      // The production tree only: test files are the RFC-624 rule's (`RFC694_RULE`, every path form across the
      // repository), and a guard walking `packages/backend/tests` would have to be a registered meta guard.
      const files = walk(SRC)
      expect(files.length).toBeGreaterThanOrEqual(3000)
      const takers = files.flatMap((abs) =>
        specifiers(abs, readBackendBoundaryAbs(abs))
          .filter((site) => [OLD_RETRY, OLD_PREFLIGHT].includes(site.target.replace(/\.ts$/, '')))
          .map((site) => `${slash(relative(BACKEND, abs))} -> ${site.target}`),
      )
      expect(takers).toEqual([])
      // Negative control: a forged import, a type import and a mock of the old preflight are all found.
      const forged = `import { x } from '../infrastructure/repositoryPreparationRetryCommand'\nimport type { Y } from '@/modules/task-execution/infrastructure/frozenTaskTriggerPreflight'\nmock.module('@/modules/task-execution/infrastructure/frozenTaskTriggerPreflight', () => ({}))`
      expect(
        specifiers(join(SRC, `${TE}application/forged.ts`), forged)
          .map((site) => site.target)
          .filter((t) => [OLD_RETRY, OLD_PREFLIGHT].includes(t)),
      ).toEqual([OLD_RETRY, OLD_PREFLIGHT, OLD_PREFLIGHT])
    },
    CORPUS_TIMEOUT,
  )

  test(
    'each moved or new name is declared once in task-execution, in its file; none is forwarded',
    () => {
      const files = PRODUCTION.filter((f) => f.rel.startsWith(TE))
      expect(files.length).toBeGreaterThanOrEqual(800)
      const found: Record<string, string[]> = Object.fromEntries(MOVED_NAMES.map((n) => [n, []]))
      for (const file of files) {
        for (const name of declared(file)) if (name in found) found[name]!.push(file.rel)
        for (const name of reExports(file.rel, file.text))
          if (name in found) found[name]!.push(`${file.rel} (re-export)`)
      }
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
      for (const name of MOVED_NAMES) found[name]!.sort()
      expect(found).toEqual(expected)
      // Negative control: the participant declaring the resume again is reported.
      const participant = `${read(PARTICIPANT)}\nexport async function resumeTaskProjection() {}\n`
      expect(declaredNames(PARTICIPANT, participant)).toContain('resumeTaskProjection')
    },
    CORPUS_TIMEOUT,
  )

  test(
    'the dead durable command and the unreferenced business admission are gone from the tree',
    () => {
      // Production files (tests cannot take the deleted names: tsgo and the RFC-624 rule's named imports stop them).
      const hits = PRODUCTION.flatMap((f) =>
        DEAD.filter((name) => printed(f).includes(name)).map((name) => `${f.rel}: ${name}`),
      )
      expect(hits).toEqual([])
      const resume = code(RESUME, read(RESUME))
      expect(resume).not.toMatch(
        /\bcommand\?\.|options\.command|\bcommand: |\bcommand\)|assertCurrent\(|\.admitted\(/,
      )
      expect(functionBody(RESUME, read(RESUME), 'prepareResumeTaskProjection')).not.toContain(
        'try {',
      )
      // Negative control: the option put back is found.
      expect(
        code(
          RESUME,
          `${read(RESUME)}\nexport function x(command?: { intentId: string }) { return command?.intentId }`,
        ),
      ).toMatch(/\bcommand\?\./)
    },
    CORPUS_TIMEOUT,
  )

  test('the participant keeps only its factory and dependency types; its resume calls the use case', () => {
    const text = read(PARTICIPANT)
    expect(participantFindings(text)).toEqual([])
    // Negative controls: the dependency literal back in the member; the history check imported again.
    expect(
      participantFindings(
        text.replace(
          'await resumeTaskProjection(createTaskResumeDependencies(dependencies), input, topology)',
          'await resumeTaskProjection(createTaskResumeDependencies({ ...dependencies }), input, topology)',
        ),
      ),
    ).toEqual(['the resume member does something else'])
    expect(
      participantFindings(
        `${text}\nimport { tablesOf } from '@/platform/persistence/sessionTables'\nvoid tablesOf(1)`,
      ),
    ).toEqual([`${PARTICIPANT}: tablesOf(`])
  })

  test('taskRecoveryOperations.ts no longer holds the history check; the composition binds the retry without control flow', () => {
    expect(declaredNames(RECOVERY, read(RECOVERY))).not.toContain('assertTaskHistoryExecutableInTx')
    const provider = code(PROVIDER, read(PROVIDER))
    const binding =
      'const repositoryPreparationRetry = createRepositoryPreparationRetryCommand({ store: createRepositoryPreparationRetryStore({ db, historyRestrictions: dependencies.historyRestrictions, }), coordinator: dependencies.coordinatorFactory.session, isTaskActive: participants.activity.isActive, awaitTaskSettled: participants.activity.awaitReleasedSettled, });'
    expect(count(provider, binding)).toBe(1)
    expect(count(provider, 'createRepositoryPreparationRetryCommand(')).toBe(1)
    // Negative control: a binding with a branch is not the binding.
    expect(
      count(
        provider.replace('isTaskActive: participants.activity.isActive', 'isTaskActive: x ? a : b'),
        binding,
      ),
    ).toBe(0)
  })
})

describe('RFC-694 ② the layering', () => {
  test('the application, port and domain files take nothing forbidden and hold no state', () => {
    expect([...APPLICATION, ...PURE].flatMap((rel) => forbidden(rel, read(rel)))).toEqual([])
    expect([...APPLICATION, ...PURE].flatMap((rel) => statementMarkers(rel, read(rel)))).toEqual([])
    expect(
      NEW_FILES.flatMap((rel) => moduleState(rel, read(rel)).map((s) => `${rel}: ${s}`)),
    ).toEqual([])
    // The trigger preflight's file takes nothing forbidden either (RFC-681's gate file).
    expect(forbidden(GATES, read(GATES))).toEqual([])
    expect(statementMarkers(GATES, read(GATES))).toEqual([])
    // Negative controls: a persistence surface, a drizzle and an infrastructure import; a module-level map; a statement.
    expect(
      forbidden(
        RESUME,
        `import type { PersistenceTables } from '@/platform/persistence/sessionTables'\nimport { eq } from 'drizzle-orm'\nimport { x } from '../infrastructure/taskContinuationStore'\nimport { y } from '@/platform/events/committed/runtime'`,
      ),
    ).toEqual([
      `${RESUME} -> platform/persistence/sessionTables`,
      `${RESUME} -> drizzle-orm`,
      `${RESUME} -> ${TE}infrastructure/taskContinuationStore`,
      `${RESUME} -> platform/events/committed/runtime`,
    ])
    expect(forbidden(PORT, `import { ulid } from 'ulid'`)).toEqual([`${PORT} -> ulid`])
    expect(
      moduleState(RESUME, `${read(RESUME)}\nconst inflight = new Map<string, number>()`),
    ).toEqual(['state inflight'])
    expect(
      statementMarkers(RETRY, `${read(RETRY)}\nconst x = (tx: never) => tx.update(1)`),
    ).toEqual([`${RETRY}: .update(`])
  })

  test('the store and the fragment decide nothing', () => {
    expect(decisions(STORE, read(STORE))).toEqual([])
    expect(decisions(FRAGMENT, read(FRAGMENT))).toEqual([])
    expect(
      decisions(STORE, `${read(STORE)}\nfunction x() { throw new ConflictError('x', 'y') }`),
    ).toEqual(['throw', 'new ConflictError'])
  })
})

describe('RFC-694 ③ the statements live in the store and the fragment', () => {
  test('every member is one HEAD call; the runner forwards once, inline; the effects log as the resume', () => {
    const store = read(STORE)
    expect(storeFindings(store)).toEqual([])
    // Negative controls: a member doing two statements; an async member; a chained query; a runner wrapped in a named
    // function; the effects built under the task routes' logger; an eager runtime dependency.
    expect(
      storeFindings(
        store.replace(
          'return assertTaskOwnerlessTx(tx, taskId)',
          'void tx.select(); return assertTaskOwnerlessTx(tx, taskId)',
        ),
      ),
    ).toEqual(["createTaskContinuationSession.assertOwnerless: not HEAD's one call"])
    expect(
      storeFindings(
        store.replace('    findIntent(intentId) {', '    async findIntent(intentId) {'),
      ),
    ).toEqual(['createTaskContinuationSession.findIntent: async'])
    expect(
      storeFindings(
        store.replace(
          '.returning({ revision: tasks.lifecycleEventRevision })',
          '.returning({ revision: tasks.lifecycleEventRevision }).then((rows) => rows)',
        ),
      ),
    ).toContain('createTaskContinuationSession.admitRepositoryPreparationRetry: awaited or chained')
    expect(
      storeFindings(
        store.replace(
          'withSerializableTaskExecution(dependencies.db, async (tx) =>\n        body(createTaskContinuationSession(tx, dependencies.historyRestrictions)),\n      )',
          'run(body)',
        ),
      ),
    ).toContain('the runner does not forward each primitive once, inline')
    expect(
      storeFindings(
        store.replace(
          "createLogger('task-execution.postgresql-child-lifecycle')",
          "createLogger('task-execution.postgresql-task-routes')",
        ),
      ),
    ).toContain("the store logs under createLogger('task-execution.postgresql-task-routes')")
    expect(
      storeFindings(
        store.replace(
          '    get runtimeSessionLeases() {\n      return input.runtimeSessionLeases\n    },',
          '    runtimeSessionLeases: input.runtimeSessionLeases,',
        ),
      ),
    ).toEqual([
      'createTaskResumeDependencies.runtimeSessionLeases is not a lazy getter',
      'createTaskResumeDependencies reads input.db, input.runtimeSessionLeases, input.workspaceGitOperations eagerly',
    ])
  })

  test(
    'the history fragment is implemented once and spread into both sessions',
    () => {
      expect(fragmentFindings(PRODUCTION)).toEqual([])
      // Negative controls: the fragment's batch read duplicated into the store; the command session losing its spread.
      const duplicated = PRODUCTION.map((f) =>
        f.rel === STORE
          ? {
              rel: f.rel,
              text: `${f.text}\nconst x = (tx: any) => tx.select({ id: nodeRuns.id, recordMode: nodeRuns.recordMode })`,
            }
          : f,
      )
      expect(fragmentFindings(duplicated)).toEqual([`${STORE}: holds a history fragment statement`])
      const unspread = PRODUCTION.map((f) =>
        f.rel === COMMAND_SESSION
          ? {
              rel: f.rel,
              text: f.text.replace(
                '...createTaskHistoryExecutableSession(tx, historyRestrictions),',
                '',
              ),
            }
          : f,
      )
      expect(fragmentFindings(unspread)).toEqual([
        `${COMMAND_SESSION}: spreads the fragment 0 times`,
      ])
    },
    CORPUS_TIMEOUT,
  )
})

describe('RFC-694 ④ the use cases keep HEAD’s order and transactions', () => {
  test('the resume: prepare, gates, admission, drive and rollback', () => {
    const text = read(RESUME)
    expect(resumeFindings(text)).toEqual([])
    // Negative controls: the history check after the fence; the publication inside the callback; a clock in the callback;
    // an await before the transaction; the settle wait moved after the task read.
    expect(
      resumeFindings(
        text
          .replace("    await assertTaskHistoryExecutable(session, 'resume', task.id)\n", '')
          .replace(
            '    await session.assertOwnerless(task.id)\n',
            "    await session.assertOwnerless(task.id)\n    await assertTaskHistoryExecutable(session, 'resume', task.id)\n",
          ),
      ).length,
    ).toBe(1)
    expect(
      resumeFindings(
        text.replace(
          '    return {\n      prepared: { taskId: task.id, intentId, state: submitted.state },',
          '    await dependencies.publishAfterCommit([])\n    return {\n      prepared: { taskId: task.id, intentId, state: submitted.state },',
        ),
      ),
    ).toEqual(['admit callback: touches the dependencies'])
    expect(
      resumeFindings(
        text.replace(
          '      occurredAt: now,\n      ...(identity',
          '      occurredAt: Date.now(),\n      ...(identity',
        ),
      ),
    ).toContain('admit callback: draws a clock or an id')
    expect(
      resumeFindings(
        text.replace(
          '  const now = Date.now()\n  const result =',
          '  const now = Date.now()\n  await Promise.resolve()\n  const result =',
        ),
      ),
    ).toContain('admit: something is awaited before the transaction')
    expect(
      resumeFindings(
        text.replace(
          '  await dependencies.activity.awaitReleasedSettled(input.taskId)\n  const task = await loadResumeTask(dependencies.reads, input.taskId)\n',
          '  const task = await loadResumeTask(dependencies.reads, input.taskId)\n  await dependencies.activity.awaitReleasedSettled(input.taskId)\n',
        ),
      ),
    ).toContain('prepare: the settle wait is not the first statement')
    // Negative control: the workspace gates asked after the source fence.
    expect(
      resumeFindings(
        text
          .replace('  await assertWorkspaceAvailable(dependencies, task)\n', '')
          .replace(
            '    )\n  }\n}\n\nasync function admitResume(',
            '    )\n  }\n  await assertWorkspaceAvailable(dependencies, task)\n}\n\nasync function admitResume(',
          ),
      ).length,
    ).toBeGreaterThan(0)
  })

  test('the retry: snapshot gates, admission and submission', () => {
    const text = read(RETRY)
    expect(retryFindings(text)).toEqual([])
    // Negative controls: the id drawn inside the callback; the gates reordered.
    expect(
      retryFindings(
        text
          .replace('  const intentId = nextId()\n', '')
          .replace('      intentId,\n      kind:', '      intentId: nextId(),\n      kind:'),
      ),
    ).toContain('retry callback: draws a clock or an id')
    expect(
      retryFindings(
        text
          .replace(
            "  if (task.workspacePrunedAt !== null) {\n    throw new DomainError('workspace-pruned', `task '${taskId}' workspace was reclaimed`, 'gone')\n  }\n",
            '',
          )
          .replace(
            '  const prep =',
            "  if (task.workspacePrunedAt !== null) {\n    throw new DomainError('workspace-pruned', `task '${taskId}' workspace was reclaimed`, 'gone')\n  }\n  const prep =",
          ),
      ).length,
    ).toBeGreaterThan(0)
  })

  test('the two compare-and-set writes are two members, each called once from its own callback with its own 409', () => {
    const resume = read(RESUME)
    const retry = read(RETRY)
    const store = read(STORE)
    expect(casFindings(resume, retry, store)).toEqual([])
    // Negative controls: the 409 codes swapped; the members swapped; one member with a code parameter.
    expect(
      resumeFindings(
        resume.replace(
          "        'task-not-resumable',\n        `task '${task.id}' changed state",
          "        'task-still-running',\n        `task '${task.id}' changed state",
        ),
      ),
    ).toContain(
      "admit callback: 'throw new ConflictError('task-not-resumable', `task '${task.id}' changed state while admitting resume`)' missing or out of order",
    )
    expect(
      casFindings(
        resume.replace('session.admitResume(', 'session.admitRepositoryPreparationRetry('),
        retry,
        store,
      ),
    ).toEqual([
      'admitResume is not called once, by the resume',
      'admitRepositoryPreparationRetry is not called once, by the retry',
    ])
    const merged = store.replace(
      '        .returning({ lifecycleEventRevision: tasks.lifecycleEventRevision })',
      "        .returning({ lifecycleEventRevision: tasks.lifecycleEventRevision, code: sql`'task-not-resumable'` })",
    )
    expect(casFindings(resume, retry, merged)).toContain('a CAS member decides')
  })

  test('the history check refuses a missing provider before any read, then HEAD’s reads in order', () => {
    const text = read(HISTORY)
    expect(historyFindings(text)).toEqual([])
    // Negative controls: the presence check moved after the first read (the design gate's M35); H1 and H2 swapped.
    const moved = text
      .replace(
        "  if (!session.historyRestrictionsBound())\n    throw new Error('task-history-restriction-provider-required')\n",
        '',
      )
      .replace(
        '  const selected = await session.listSelectedRunIds(taskId)\n',
        "  const selected = await session.listSelectedRunIds(taskId)\n  if (!session.historyRestrictionsBound())\n    throw new Error('task-history-restriction-provider-required')\n",
      )
    expect(moved).not.toBe(text)
    expect(historyFindings(moved)).toContain(
      'history: the missing provider is not refused before any read',
    )
    const swapped = text.replace(
      '  const selected = await session.listSelectedRunIds(taskId)\n  const held = await session.listLeasedRunIds(taskId)\n',
      '  const held = await session.listLeasedRunIds(taskId)\n  const selected = await session.listSelectedRunIds(taskId)\n',
    )
    expect(swapped).not.toBe(text)
    expect(historyFindings(swapped).length).toBeGreaterThan(0)
  })
})

describe('RFC-694 ⑤ draws, error sites and the single trigger preflight', () => {
  test('clock and id draws per function match HEAD', () => {
    const findings = Object.entries(DRAWS).flatMap(([name, [rel, clocks, ids]]) =>
      drawFindings(name, functionBody(rel, read(rel), name), clocks, ids),
    )
    expect(findings).toEqual([])
    // Every function of the three use case files is listed (a new function cannot draw unseen).
    for (const rel of [RESUME, RETRY, HISTORY])
      for (const name of functionNames(rel, read(rel))) expect(Object.keys(DRAWS)).toContain(name)
    // Negative control: an extra draw is found.
    expect(
      drawFindings(
        'admitResume',
        `${functionBody(RESUME, read(RESUME), 'admitResume')} Date.now()`,
        1,
        1,
      ),
    ).toEqual(['admitResume: clock/id 2/1'])
  })

  test('error construction sites per function match HEAD (resume 17, retry 12, history check 3, preflight 1)', () => {
    const observed = Object.fromEntries(
      Object.entries(ERRORS).map(([name, [rel]]) => [
        name,
        errorSites(functionBody(rel, read(rel), name)).length,
      ]),
    )
    expect(observed).toEqual(
      Object.fromEntries(Object.entries(ERRORS).map(([name, [, n]]) => [name, n])),
    )
    const total = (rel: string) => errorSites(code(rel, read(rel))).length
    expect([total(RESUME), total(RETRY) + total(RULES), total(HISTORY)]).toEqual([17, 12, 3])
    // Negative control: a merged helper building the 409 is a site of its own.
    expect(
      errorSites(
        `${functionBody(RESUME, read(RESUME), 'admitResume')} new ConflictError(code, 'x')`,
      ).length,
    ).toBe(3)
  })

  test(
    'the trigger preflight is one definition, apart from the resume’s private check, called by the node retry only',
    () => {
      const declarations = PRODUCTION.flatMap((f) =>
        declared(f)
          .filter((n) => n === 'assertFrozenTaskTriggerPreflight')
          .map(() => f.rel),
      )
      expect(declarations).toEqual([GATES])
      const callers = PRODUCTION.filter(
        (f) => f.rel !== GATES && printed(f).includes('assertFrozenTaskTriggerPreflight('),
      ).map((f) => f.rel)
      expect(callers).toEqual([RETRY_NODE])
      const resume = code(RESUME, read(RESUME))
      expect(resume).not.toContain('assertFrozenTaskTriggerPreflight')
      expect(count(resume, 'function validateFrozenTrigger(task: ResumeTask): void {')).toBe(1)
      // The preflight reads its row through the commands' read port (one row read), refuses an invalid context first.
      expect(
        orderFindings(
          'preflight',
          functionBody(GATES, read(GATES), 'assertFrozenTaskTriggerPreflight'),
          [
            'const frozen = (await reads.frozenTrigger(taskId))[0]',
            'if (frozen === undefined) return',
            "if (source.kind === 'invalid') { throw new ValidationError('trigger-context-invalid'",
            'const selected = candidate ?? frozen',
            "if (error instanceof ValidationError && error.code.startsWith('trigger-')) throw error",
          ],
        ),
      ).toEqual([])
      // Negative control: the resume calling the preflight (a merge of the two checks) is found.
      expect(
        code(
          RESUME,
          read(RESUME).replace(
            '  validateFrozenTrigger(task)\n}',
            '  await assertFrozenTaskTriggerPreflight({} as never, task.id)\n}',
          ),
        ),
      ).toContain('assertFrozenTaskTriggerPreflight')
    },
    CORPUS_TIMEOUT,
  )
})

/** The tests whose callback reads the whole production corpus (`PRODUCTION`, `walk(…)`), and those of them without CORPUS_TIMEOUT. */
function corpusBudget(path: string, text: string): { corpus: string[]; missing: string[] } {
  const corpus: string[] = []
  const missing: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'test' &&
      node.arguments[1] !== undefined
    ) {
      let reads = false
      const scan = (inner: ts.Node) => {
        if (ts.isIdentifier(inner) && inner.text === 'PRODUCTION') reads = true
        if (
          ts.isCallExpression(inner) &&
          ts.isIdentifier(inner.expression) &&
          inner.expression.text === 'walk'
        )
          reads = true
        if (!reads) ts.forEachChild(inner, scan)
      }
      scan(node.arguments[1])
      const first = node.arguments[0]
      const name = first !== undefined && ts.isStringLiteralLike(first) ? first.text : '?'
      if (reads) corpus.push(name)
      if (reads && node.arguments[2]?.getText() !== 'CORPUS_TIMEOUT') missing.push(name)
    }
    ts.forEachChild(node, visit)
  }
  visit(parse(path, text))
  return { corpus: corpus.sort(), missing: missing.sort() }
}

describe('RFC-694 the guard’s own corpus budget', () => {
  test('every test that reads the whole production corpus carries CORPUS_TIMEOUT', () => {
    // This file is the input (the CI red it locks is in the header): the five corpus tests, each with CORPUS_TIMEOUT.
    expect(corpusBudget(import.meta.path, readFileSync(import.meta.path, 'utf8'))).toEqual({
      corpus: [
        'each moved or new name is declared once in task-execution, in its file; none is forwarded',
        'the dead durable command and the unreferenced business admission are gone from the tree',
        'the history fragment is implemented once and spread into both sessions',
        'the trigger preflight is one definition, apart from the resume’s private check, called by the node retry only',
        'the two deleted files are gone and no file takes them by any path form',
      ],
      missing: [],
    })
    // Negative control: a corpus test on the default timeout is reported; one with CORPUS_TIMEOUT and a test that does
    // not read the corpus are not.
    const forged = [
      "test('reads the corpus', () => { expect(PRODUCTION.length).toBe(1) })",
      "test('walks the tree', () => { expect(walk(SRC)).toEqual([]) }, CORPUS_TIMEOUT)",
      "test('reads one file', () => { expect(read(RESUME)).toContain('PRODUCTION') })",
    ].join('\n')
    expect(corpusBudget('forged.test.ts', forged)).toEqual({
      corpus: ['reads the corpus', 'walks the tree'],
      missing: ['reads the corpus'],
    })
  })
})
