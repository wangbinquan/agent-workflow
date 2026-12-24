// RFC-679 (RFC-294 S15 batch 3) — the workgroup task room's use cases live in task-execution's application.
//
// RFC-678 moved the room into task-execution verbatim, so its seven commands and three queries sat in
// `infrastructure/workgroupTaskRoomCommands.ts` / `workgroupTaskRoomQueries.ts` with the statements woven in. RFC-679 moves
// the use cases to `application/workgroup/taskRoomCommands.ts` / `taskRoomQueries.ts` (with the in-transaction load,
// round, event identity and codecs in `taskRoomLoad.ts`), the pure rules to `domain/workgroup/roomRules.ts`, and leaves
// `infrastructure/workgroupTaskRoom.ts` with the transaction runner and the room session: one statement per member,
// verbatim. This guard locks:
// ① the placement: the three old files are gone and no production file takes them; within task-execution each moved name is
//    declared once, in its new file (names as generic as `identity` or `document` are not policed in other modules); the
//    infrastructure file offers only the runner, the session, the participant factory type and the composition input, and
//    decides nothing (no error, no throw);
// ② the layering: the application files take no infrastructure / inbound / composition of any module, no drizzle, hono,
//    tables, single insert or identity-access file; the rules are pure;
// ③ the statements: none in the application files; one per session member; the reads return the pending query (not
//    `async`, nothing chained), so the room projection's `Promise.all` keeps HEAD's statement order; each session member
//    is called as often as HEAD had that statement;
// ④ the transaction shape and HEAD's order: one inline `withTransaction(async (room, participant) => …)` per operation (and
//    the dismissed-humans kick's), the clock / id / identity draws per operation, and each operation's reads, checks,
//    draws, writes and after-commit steps in HEAD's order;
// ⑤ no table crossing: only the session names the four room tables.
// Every source judgement has a negative control on altered text. Behaviour: RFC-678's HEAD goldens (its guard ⑧, both
// engines) are unchanged and still pass; the room's behaviour suites run as before.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { sourceUnit } from './architecture/census'
import {
  crossingsIn as crossings,
  moduleUnit,
  referencedTables,
} from './helpers/closedTableCrossings'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const TE = 'modules/task-execution/'
const OLD = [
  `${TE}infrastructure/workgroupTaskRoomCommands`,
  `${TE}infrastructure/workgroupTaskRoomQueries`,
  `${TE}infrastructure/workgroupTaskSubmission`,
]
const COMMANDS = `${TE}application/workgroup/taskRoomCommands`
const QUERIES = `${TE}application/workgroup/taskRoomQueries`
const LOAD = `${TE}application/workgroup/taskRoomLoad`
const PORTS = `${TE}application/ports/workgroupTaskRoom`
const RULES = `${TE}domain/workgroup/roomRules`
const SESSION = `${TE}infrastructure/workgroupTaskRoom`
const APPLICATION = [COMMANDS, QUERIES, LOAD]
/** Where each moved name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [COMMANDS]: ['createWorkgroupTaskRoomCommands'],
  [QUERIES]: ['createWorkgroupTaskRoomQueries'],
  [LOAD]: [
    'workgroupTaskSubmissionBody',
    'document',
    'loadVisibleTask',
    'identity',
    'messageRound',
  ],
  [RULES]: [
    'PostMessageSchema',
    'DeliverSchema',
    'ConfirmSchema',
    'SaveAsWorkflowSchema',
    'ConfigPatchSchema',
    'parseConfig',
    'isResumable',
    'firstLine',
    'mentions',
    'mentionIds',
    'dismissedAssignmentIds',
    'requeuedAssignment',
  ],
  [PORTS]: [
    'WorkgroupTaskRoomEvent',
    'WorkgroupTaskRoomContinuationDriver',
    'WorkgroupTaskRoomCommandDependencies',
    'WorkgroupTaskRoomSession',
    'WorkgroupTaskRoomTransactionRunner',
  ],
  [SESSION]: [
    'WorkgroupTaskRoomTaskParticipantFactory',
    'WorkgroupTaskRoomDependencies',
    'createWorkgroupTaskRoomSession',
    'createWorkgroupTaskRoomTransactionRunner',
  ],
}
/** Unrelated task-execution declarations that share a moved name (they predate RFC-679), pinned one by one. */
const HOMONYMS: Readonly<Record<string, readonly string[]>> = {
  WorkgroupTaskRoomTaskParticipantFactory: [`${TE}composition/workgroupTaskRoomTask`],
  messageRound: [`${TE}engine/task/workgroup/workgroupTurns`],
}
/** HEAD's names that left with the old files (the room's own row types and the infrastructure-side helpers). */
const REMOVED = ['RoomEvent', 'AssignmentStatus', 'inputBody', 'requeueDismissedAssignments']
/** What the infrastructure file exports. */
const SESSION_EXPORTS = MOVED[SESSION]!
/** The ten use-case entries. */
const COMMAND_ENTRIES = [
  'postMessage',
  'deliverAssignment',
  'confirmGate',
  'confirmDynamicWorkflow',
  'saveDynamicWorkflow',
  'updateConfig',
  'cancelAssignment',
]
const QUERY_ENTRIES = ['pendingCount', 'pending', 'room']
/** The session's members; `loadState` parses the row it reads, every other read hands back the pending query. */
const SESSION_READS = [
  'findAssignment',
  'listAssignments',
  'listAssignmentsOrdered',
  'listMessages',
  'listMessageIds',
  'listGateStatuses',
  'listDispatchedCards',
]
/** The other members (the state read it parses, the writes, the bound agent check): one statement each, may be async. */
const SESSION_OTHERS = [
  'loadState',
  'insertAssignment',
  'insertMessage',
  'insertJoinCursor',
  'transitionAssignment',
  'cancelOpenAssignment',
  'requeueAwaitingHuman',
  'decideGate',
  'writeDynamicWorkflowState',
  'resolveAddedAgents',
]
/** How often HEAD 0f5f7719 issued each statement (= calls of the session member across the use cases). */
const SESSION_CALLS: Readonly<Record<string, number>> = {
  loadState: 1,
  findAssignment: 2,
  listAssignments: 1,
  listAssignmentsOrdered: 1,
  listMessages: 1,
  listMessageIds: 1,
  listGateStatuses: 1,
  listDispatchedCards: 1,
  insertAssignment: 1,
  insertMessage: 5,
  insertJoinCursor: 1,
  transitionAssignment: 5,
  cancelOpenAssignment: 1,
  requeueAwaitingHuman: 1,
  decideGate: 1,
  writeDynamicWorkflowState: 3,
  resolveAddedAgents: 1,
}
const CORPUS_TIMEOUT = 60_000

const slash = (path: string) => path.split('\\').join('/')
const parse = (path: string, text: string) => sourceUnit(path, text).source
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path)
    return /\.[cm]?tsx?$/.test(entry.name) ? [path] : []
  })
}
const srcPath = (abs: string) => slash(relative(SRC, abs)).replace(/\.[cm]?tsx?$/, '')
const read = (rel: string) => readFileSync(join(SRC, `${rel}.ts`), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')
/** The code without its comments (printed from the syntax tree; strings and templates kept). */
function code(path: string, text: string): string {
  return ts.createPrinter({ removeComments: true }).printFile(parse(path, text))
}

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

/** `name -> [files declaring it]` over the given files (src-relative, extension-less). */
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

/** Exported names of a file (declarations with `export`, and `export { … }` lists). */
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
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements) names.push(element.name.text)
    if (ts.isExportDeclaration(statement) && statement.exportClause === undefined) names.push('*')
  }
  return names.sort()
}

/** Static and dynamic module specifiers, relative and `@/` ones resolved to src-relative paths. */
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

const takesOld = (abs: string, text: string) =>
  specifiers(abs, text)
    .filter((target) => OLD.some((old) => target === old || target === `${old}.ts`))
    .map((target) => `${slash(relative(BACKEND, abs))} -> ${target}`)

const FORBIDDEN = (target: string) =>
  /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
  /(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) ||
  /^modules\/identity-access\//.test(target) ||
  /^platform\/persistence\/sqlite(?:\/|$)/.test(target) ||
  /^(?:drizzle-orm|hono|bun:sqlite)(?:\/|$)/.test(target) ||
  target === 'platform/persistence/sessionTables' ||
  target === 'platform/persistence/singleInsert' ||
  target === 'platform/persistence/persistenceDb' ||
  /^platform\/persistence\/schema(?:\/|$)/.test(target) ||
  target === 'bootstrap/persistenceSchema'
const forbiddenImports = (rel: string, text: string) =>
  specifiers(join(SRC, `${rel}.ts`), text)
    .filter(FORBIDDEN)
    .map((target) => `${rel} -> ${target}`)

/** IO, persistence and process imports, async code, the clock and process globals in a file meant to be pure. */
function impurities(rel: string, text: string): string[] {
  const findings: string[] = []
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text
      if (
        /(?:^|\/)(?:infrastructure|application|composition|inbound)(?:\/|$)|^(?:node:)?(?:fs|fs\/promises|child_process|path|process)$|^(?:drizzle-orm|hono|bun:sqlite|ulid)(?:\/|$)|^@\/platform(?:\/|$)/.test(
          specifier,
        )
      )
        findings.push(`import ${specifier}`)
    }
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
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Date'
    )
      findings.push(ts.isNewExpression(node) ? 'new Date' : 'Date()')
    ts.forEachChild(node, visit)
  }
  visit(parse(rel, text))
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
]
function statementMarkers(rel: string, text: string): string[] {
  const stripped = flat(code(rel, text))
  return STATEMENT_MARKERS.flatMap((marker) =>
    stripped.includes(marker) ? [`${rel}: ${marker}`] : [],
  )
}

/** The session's members, as written in `createWorkgroupTaskRoomSession`'s object literal. */
function sessionMembers(
  rel: string,
  text: string,
): Map<string, { readonly async: boolean; readonly body: string; readonly returns: string }> {
  const sf = parse(rel, text)
  const out = new Map<string, { async: boolean; body: string; returns: string }>()
  const factory = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === 'createWorkgroupTaskRoomSession',
  )
  if (factory?.body === undefined) return out
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (!ts.isMethodDeclaration(property) || property.body === undefined) continue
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

/** What breaks the session's shape: a member count other than one statement, an async or chained read. */
function sessionFindings(rel: string, text: string): string[] {
  const members = sessionMembers(rel, text)
  const findings: string[] = []
  const names = [...members.keys()].sort()
  const expected = [...SESSION_READS, ...SESSION_OTHERS].sort()
  if (JSON.stringify(names) !== JSON.stringify(expected))
    findings.push(`members: ${names.join(', ')}`)
  for (const [name, member] of members) {
    const statements =
      (member.body.match(/transaction ?\.(?:select|update|insert|delete)\(/g)?.length ?? 0) +
      (member.body.match(/insertOne\(transaction, /g)?.length ?? 0) +
      (member.body.match(/agentVisibility\(transaction\)/g)?.length ?? 0)
    if (statements !== 1) findings.push(`${name}: ${statements} statements`)
    if (SESSION_READS.includes(name)) {
      if (member.async) findings.push(`${name}: async read`)
      if (!/^transaction ?\.select\(/.test(member.returns)) findings.push(`${name}: not the query`)
      if (/\.then\(|\.catch\(|\.finally\(|await /.test(member.body))
        findings.push(`${name}: chained read`)
    }
  }
  return findings
}

/** The body of the method `name` in the object literal handed to `Object.freeze<…>(…)`, flattened. */
function methodBody(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  let found = ''
  const visit = (node: ts.Node) => {
    if (found !== '') return
    if (ts.isMethodDeclaration(node) && node.name.getText(sf) === name && node.body !== undefined) {
      found = flat(node.body.getText(sf))
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/** The `const name = async (…) => …` arrow inside the commands factory, flattened. */
function arrowBody(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  let found = ''
  const visit = (node: ts.Node) => {
    if (found !== '') return
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined
    ) {
      found = flat(node.initializer.getText(sf))
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

const count = (body: string, marker: string) => body.split(marker).length - 1

/** The after-commit steps (HEAD runs each of them after its transaction returned). */
const AFTER_COMMIT = [
  'factsChanged(',
  'dependencies.broadcast(',
  'drive(',
  'continueIfStillParked(',
  'setTimeout(',
  'dependencies.dynamicWorkflow.create(',
]
/** After-commit steps written inside a `withTransaction(…)` callback of the file. */
function insideTransaction(rel: string, text: string): string[] {
  const sf = parse(rel, text)
  const findings: string[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'withTransaction'
    )
      for (const argument of node.arguments) {
        const body = flat(argument.getText(sf))
        for (const marker of AFTER_COMMIT)
          if (body.includes(marker))
            findings.push(
              `line ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${marker}`,
            )
      }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return findings
}

/** Each operation's transaction: exactly one `withTransaction(`, called with an inline `async (room|_room, participant) =>`. */
function transactionFindings(label: string, body: string): string[] {
  const findings: string[] = []
  const calls = count(body, 'withTransaction(')
  const inline =
    body.match(/await withTransaction\(async \(_?room, participant\) => \{/g)?.length ?? 0
  const queryInline =
    body.match(/return withTransaction\(async \(room, participant\) => \{/g)?.length ?? 0
  if (calls !== 1) findings.push(`${label}: ${calls} × withTransaction(`)
  if (inline + queryInline !== 1) findings.push(`${label}: no inline (room, participant) callback`)
  return findings
}

/** HEAD 0f5f7719's clock, id and identity draws per operation (the goldens' clock is `T + ++tick`). */
const DRAWS: Readonly<Record<string, readonly [number, number, number]>> = {
  postMessage: [1, 2, 1],
  deliverAssignment: [1, 1, 1],
  confirmGate: [1, 1, 1],
  confirmDynamicWorkflow: [1, 0, 3],
  saveDynamicWorkflow: [0, 0, 0],
  updateConfig: [1, 2, 1],
  cancelAssignment: [1, 1, 0],
  continueIfStillParked: [1, 0, 1],
}
function drawFindings(label: string, body: string): string[] {
  const [now, ids, identities] = DRAWS[label]!
  const observed = [count(body, 'now()'), count(body, 'nextId()'), count(body, 'identity(')]
  return JSON.stringify(observed) === JSON.stringify([now, ids, identities])
    ? []
    : [`${label}: now/nextId/identity ${observed.join('/')}`]
}

/**
 * The participant, outside-port and after-commit calls per operation at HEAD 0f5f7719 (every other one: 0). Since
 * 2026-12-23 the four changes that wake a stopped task do it through one step, `wake`, which asks first whether the task
 * can run again.
 */
const CALL_MARKERS = [
  'wake(',
  'loadVisibleTask(',
  'messageRound(',
  'participant.load(',
  'participant.continueTask(',
  'participant.failTask(',
  'participant.replaceConfig(',
  'participant.dismissOpenClarifyParksForAutonomous(',
  'dependencies.continuation.assertResumable(',
  'dependencies.continuation.canResume(',
  'dependencies.dynamicWorkflow.validateGenerated(',
  'dependencies.dynamicWorkflow.create(',
  'dependencies.activeUsers.findActiveUserIds(',
  'dependencies.broadcast(',
  'factsChanged(',
  'drive(',
  'continueIfStillParked(',
] as const
const CALLS: Readonly<
  Record<string, Readonly<Partial<Record<(typeof CALL_MARKERS)[number], number>>>>
> = {
  postMessage: {
    'loadVisibleTask(': 1,
    'messageRound(': 1,
    'wake(': 1,
    'dependencies.broadcast(': 1,
    'factsChanged(': 1,
    'drive(': 1,
  },
  deliverAssignment: {
    'loadVisibleTask(': 1,
    'wake(': 1,
    'dependencies.broadcast(': 2,
    'factsChanged(': 1,
    'drive(': 1,
  },
  confirmGate: {
    'loadVisibleTask(': 1,
    'messageRound(': 1,
    'participant.continueTask(': 1,
    'dependencies.continuation.assertResumable(': 1,
    'dependencies.broadcast(': 3,
    'factsChanged(': 1,
    'drive(': 1,
  },
  confirmDynamicWorkflow: {
    'loadVisibleTask(': 1,
    'participant.continueTask(': 2,
    'participant.failTask(': 1,
    'dependencies.continuation.assertResumable(': 2,
    'dependencies.dynamicWorkflow.validateGenerated(': 1,
    'factsChanged(': 1,
    'drive(': 1,
  },
  saveDynamicWorkflow: { 'loadVisibleTask(': 1, 'dependencies.dynamicWorkflow.create(': 1 },
  updateConfig: {
    'loadVisibleTask(': 1,
    'messageRound(': 1,
    'wake(': 1,
    'participant.replaceConfig(': 1,
    'participant.dismissOpenClarifyParksForAutonomous(': 1,
    'dependencies.activeUsers.findActiveUserIds(': 1,
    'dependencies.broadcast(': 2,
    'factsChanged(': 1,
    'drive(': 1,
    'continueIfStillParked(': 2,
  },
  cancelAssignment: { 'loadVisibleTask(': 1, 'dependencies.broadcast(': 2, 'factsChanged(': 1 },
  continueIfStillParked: { 'participant.load(': 1, 'wake(': 1, 'drive(': 1 },
  wake: { 'participant.continueTask(': 1, 'dependencies.continuation.canResume(': 1 },
}
function callFindings(label: string, body: string): string[] {
  return CALL_MARKERS.flatMap((marker) => {
    const observed = count(body, marker)
    const expected = CALLS[label]![marker] ?? 0
    return observed === expected ? [] : [`${label}: ${observed} × ${marker} (HEAD ${expected})`]
  })
}

/** Each marker exactly once in `body`, in this order; findings otherwise. */
function orderFindings(label: string, body: string, markers: readonly string[]): string[] {
  const findings: string[] = []
  let previous = -1
  let previousMarker = ''
  for (const marker of markers) {
    const occurrences = count(body, marker)
    if (occurrences !== 1) {
      findings.push(`${label}: ${occurrences} × ${marker}`)
      continue
    }
    const at = body.indexOf(marker)
    if (at < previous) findings.push(`${label}: ${marker} before ${previousMarker}`)
    previous = at
    previousMarker = marker
  }
  return findings
}

/**
 * HEAD's order per operation: in the transaction, then after commit. The not-found check is anchored on its constructor,
 * not its code: `route-error-code-coverage` counts any test naming `'workgroup-assignment-not-found'` as covering it
 * (the code is on that ratchet's uncovered baseline), and an order anchor is no such test.
 */
const ORDER: Readonly<Record<string, readonly string[]>> = {
  postMessage: [
    'const loaded = await loadVisibleTask(room, participant, authority, input.taskId)',
    'PostMessageSchema.safeParse(',
    "'workgroup-message-invalid'",
    "'workgroup-task-terminal'",
    'const at = now()',
    'const round = await messageRound(participant, input.taskId, loaded.config.mode)',
    'const mentioned = mentions(',
    'const assignmentId = nextId()',
    'await room.insertAssignment({',
    'const messageId = nextId()',
    'await room.insertMessage({',
    'occurredAt: at, identity: identity(',
    'factsChanged(input.taskId)',
    'dependencies.broadcast(',
    'await drive(input.taskId, result.continuation)',
  ],
  deliverAssignment: [
    'const loaded = await loadVisibleTask(room, participant, authority, input.taskId)',
    'DeliverSchema.safeParse(',
    "'workgroup-delivery-invalid'",
    'await room.findAssignment(input.taskId, input.assignmentId)',
    'throw new NotFoundError(',
    "'workgroup-delivery-not-human'",
    'const messageId = nextId()',
    'const at = now()',
    'await room.transitionAssignment({',
    "'workgroup-delivery-conflict'",
    'await room.insertMessage({',
    'occurredAt: at, identity: identity(',
    'factsChanged(input.taskId)',
    "type: 'wg.assignment.updated'",
    "type: 'wg.message.created'",
    'await drive(input.taskId, result.continuation)',
  ],
  confirmGate: [
    'const loaded = await loadVisibleTask(room, participant, authority, input.taskId)',
    'ConfirmSchema.safeParse(',
    "'workgroup-confirm-invalid'",
    "loaded.state.gateStatus !== 'awaiting_confirmation'",
    "await dependencies.continuation.assertResumable(input.taskId, 'resume')",
    'const at = now()',
    'await room.decideGate({',
    'const continued = await participant.continueTask({',
    'const messageId = nextId()',
    'await room.insertMessage({',
    'round: await messageRound(participant, input.taskId, loaded.config.mode)',
    'factsChanged(input.taskId)',
    "type: 'node.status'",
    "type: 'wg.message.created'",
    "type: 'wg.gate.updated'",
    'await drive(input.taskId, result.continuation)',
  ],
  confirmDynamicWorkflow: [
    'const loaded = await loadVisibleTask(room, participant, authority, input.taskId)',
    'ConfirmSchema.safeParse(',
    "'workgroup-confirm-invalid'",
    "loaded.config.mode !== 'dynamic_workflow'",
    'const at = now()',
    "if (parsed.data.decision === 'approve') {",
    "'dw-generated-def-invalid'",
    'await dependencies.dynamicWorkflow.validateGenerated(authority, {',
    "await dependencies.continuation.assertResumable(input.taskId, 'resume') const { rejectionComment",
    "dwStateJson: JSON.stringify({ ...rest, phase: 'executing' })",
    "'workgroup-task-room.confirm-dynamic-workflow.v1', nextId, context",
    'if (rejectRounds >= 10) {',
    'dwStateJson: JSON.stringify(nextDw), now: at, }) const failed = await participant.failTask({',
    "await dependencies.continuation.assertResumable(input.taskId, 'resume') const { generatedDef",
    'dwStateJson: JSON.stringify(nextDw), now: at, }) const continued = await participant.continueTask({',
    'factsChanged(input.taskId)',
    'await drive(input.taskId, result.continuation)',
  ],
  // The body is parsed before the stored definition is judged (400 before 409); the save-as itself is after commit. The
  // parse error is anchored on its constructor (its code is on the coverage ratchet's uncovered baseline, see above).
  saveDynamicWorkflow: [
    'const loaded = await loadVisibleTask(room, participant, authority, input.taskId)',
    'SaveAsWorkflowSchema.safeParse(',
    'throw new ValidationError(',
    'WorkflowDefinitionSchema.safeParse(loaded.state.dw?.generatedDef)',
    "'dw-no-generated-workflow'",
    'return dependencies.dynamicWorkflow.create(authority, prepared)',
  ],
  updateConfig: [
    'const loaded = await loadVisibleTask(room, participant, authority, input.taskId)',
    "'workgroup-task-terminal'",
    'ConfigPatchSchema.safeParse(',
    'const addedAgents = await room.resolveAddedAgents(authority, addedAgentIds)',
    "'workgroup-config-leader-immutable'",
    "'workgroup-config-no-agents'",
    'const latestMessageId = (await room.listMessageIds(input.taskId)).at(-1)?.id',
    "'workgroup-config-duplicate-member'",
    "'cannot add the system user as a member'",
    'const memberId = nextId()',
    'await dependencies.activeUsers.findActiveUserIds(humanIds)',
    "'workgroup-config-empty'",
    'const at = now()',
    'const replaced = await participant.replaceConfig({',
    "'the workgroup roster changed while editing; reload and retry'",
    'const assignments = await room.listAssignments(input.taskId)',
    "'workgroup-member-running'",
    'await room.insertJoinCursor({',
    'await participant.dismissOpenClarifyParksForAutonomous({',
    'if (requeued.length > 0) {',
    'await room.requeueAwaitingHuman({',
    'const messageId = nextId()',
    'round: await messageRound(participant, input.taskId, loaded.config.mode)',
    'occurredAt: at, identity: identity(',
    'factsChanged(input.taskId)',
    "type: 'wg.assignment.updated'",
    "type: 'wg.message.created'",
    'await drive(input.taskId, result.continuation)',
    // RFC-713: the second (late) kick runs as the application's admitted work, its wait cut short by a freeze.
    'await continueIfStillParked(input.taskId, context) // RFC-713: the second beat',
    'const lateKick = dependencies.work.launch(',
    'await waitOrAborted(LATE_KICK_DELAY_MS, signal)',
    "if (applicationWorkAbortCause(signal) === 'daemon-shutdown') return await continueIfStillParked(input.taskId, context)",
    'void lateKick.settled.catch(',
  ],
  cancelAssignment: [
    'await loadVisibleTask(room, participant, authority, input.taskId)',
    'await room.findAssignment(input.taskId, input.assignmentId)',
    'throw new NotFoundError(',
    'const at = now()',
    'await room.cancelOpenAssignment({',
    "'workgroup-assignment-not-cancelable'",
    'const id = nextId()',
    'await room.insertMessage({',
    'factsChanged(input.taskId)',
    "type: 'wg.assignment.updated'",
    "type: 'wg.message.created'",
  ],
  continueIfStillParked: [
    'const fresh = await participant.load(taskId)',
    'occurredAt: now(), identity: identity(',
    'await drive(taskId, continuation)',
  ],
  wake: [
    'if (!isResumable(task.status)) return null',
    'if (!(await dependencies.continuation.canResume(task.id))) return null',
    'const continued = await participant.continueTask({',
  ],
}
const ROOM_READS =
  'const [messages, assignments, hostRuns, clarify] = await Promise.all([ room.listMessages(input.taskId), room.listAssignmentsOrdered(input.taskId), participant.listHostRuns(input.taskId), participant.loadClarifyProjection(input.taskId), ])'
const PENDING_READS = [
  'const tasks = await participant.listVisibleActive(authority)',
  'const states = taskIds.length === 0 ? [] : await room.listGateStatuses(taskIds)',
  'const cards = taskIds.length === 0 ? [] : await room.listDispatchedCards(taskIds)',
]

function commandFindings(text: string): string[] {
  const findings: string[] = []
  for (const name of COMMAND_ENTRIES) {
    const body = methodBody(COMMANDS, text, name)
    if (body === '') {
      findings.push(`${name}: missing`)
      continue
    }
    findings.push(
      ...transactionFindings(name, body),
      ...drawFindings(name, body),
      ...callFindings(name, body),
    )
    if (ORDER[name] !== undefined) findings.push(...orderFindings(name, body, ORDER[name]!))
  }
  const kick = arrowBody(COMMANDS, text, 'continueIfStillParked')
  findings.push(
    ...transactionFindings('continueIfStillParked', kick),
    ...drawFindings('continueIfStillParked', kick),
    ...callFindings('continueIfStillParked', kick),
    ...orderFindings('continueIfStillParked', kick, ORDER.continueIfStillParked!),
  )
  const wake = arrowBody(COMMANDS, text, 'wake')
  findings.push(...callFindings('wake', wake), ...orderFindings('wake', wake, ORDER.wake!))
  const stripped = flat(code(COMMANDS, text))
  if (count(stripped, 'withTransaction(') !== COMMAND_ENTRIES.length + 1)
    findings.push(`commands: ${count(stripped, 'withTransaction(')} × withTransaction(`)
  return findings
}

function queryFindings(text: string): string[] {
  const findings: string[] = []
  const stripped = flat(code(QUERIES, text))
  if (count(stripped, 'withTransaction(') !== 2)
    findings.push(`queries: ${count(stripped, 'withTransaction(')} × withTransaction(`)
  if (count(stripped, 'return withTransaction(async (room, participant) => {') !== 2)
    findings.push('queries: a transaction callback is not inline')
  const room = methodBody(QUERIES, text, 'room')
  if (!room.includes(ROOM_READS)) findings.push('room: reads changed')
  const pending = flat(text)
  findings.push(...orderFindings('pendingRows', pending, PENDING_READS))
  return findings
}

function sessionCallFindings(texts: readonly string[]): string[] {
  const joined = texts.map((text) => flat(text)).join('\n')
  return Object.entries(SESSION_CALLS).flatMap(([member, expected]) => {
    const observed = count(joined, `room.${member}(`)
    return observed === expected ? [] : [`room.${member}: ${observed} calls, HEAD ${expected}`]
  })
}

describe('RFC-679 ① the placement', () => {
  test(
    'the old files are gone and nothing takes them; within task-execution each moved name is declared once, in its new file; the retired names nowhere',
    () => {
      const paths = walk(SRC)
      expect(paths.length).toBeGreaterThanOrEqual(3000)
      for (const old of OLD) expect([old, existsSync(join(SRC, `${old}.ts`))]).toEqual([old, false])
      const files = paths.map((path) => ({ path, text: readFileSync(path, 'utf8') }))
      // Production files only: a test taking an old path fails to compile, and a walk of the test tree would make this a
      // meta guard (`BACKEND_TEST_META_GUARD_FILES`, rfc629-ci-optimization-invariants).
      expect(
        files.flatMap((file) =>
          /workgroupTaskRoomCommands|workgroupTaskRoomQueries|workgroupTaskSubmission/.test(
            file.text,
          )
            ? takesOld(file.path, file.text)
            : [],
        ),
      ).toEqual([])
      const names = Object.values(MOVED).flat()
      const expected = Object.fromEntries(
        Object.entries(MOVED).flatMap(([file, list]) =>
          list.map((name) => [name, [file, ...(HOMONYMS[name] ?? [])].sort()]),
        ),
      )
      // Within task-execution: a second copy of a rule or helper there is a regression; the same generic name declared
      // in another module is not this guard's business.
      const taskExecution = files.filter((file) => file.path.includes(`/${TE}`))
      expect(declarations(taskExecution, names)).toEqual(expected)
      const retired = declarations(taskExecution, REMOVED)
      expect(retired).toEqual(Object.fromEntries(REMOVED.map((name) => [name, []])))
    },
    CORPUS_TIMEOUT,
  )

  test('the ten use cases are the application factories’ members', () => {
    for (const name of COMMAND_ENTRIES)
      expect([name, methodBody(COMMANDS, read(COMMANDS), name) !== '']).toEqual([name, true])
    for (const name of QUERY_ENTRIES)
      expect([name, methodBody(QUERIES, read(QUERIES), name) !== '']).toEqual([name, true])
    // The composition binds them from application (and the runner from infrastructure); nothing else changed there.
    const composition = specifiers(
      join(SRC, `${TE}composition/workgroupTaskRoom.ts`),
      read(`${TE}composition/workgroupTaskRoom`),
    )
    expect(composition).toEqual([
      `${TE}application/workgroup/taskRoom`,
      SESSION,
      COMMANDS,
      QUERIES,
      `${TE}application/workgroup/taskRoomContracts`,
      `${TE}application/workgroup/taskRoomActiveUsers`,
    ])
  })

  test('the infrastructure file offers the runner, the session and the composition input, and decides nothing', () => {
    expect(exportedNames(SESSION, read(SESSION))).toEqual([...SESSION_EXPORTS].sort())
    expect(decisions(SESSION, read(SESSION))).toEqual([])
  })

  test('negative control: a copy elsewhere, a retired name, an old import, an extra export and a decision are reported', () => {
    const probe = join(SRC, `${TE}infrastructure/probe.ts`)
    const files = [
      { path: join(SRC, `${RULES}.ts`), text: read(RULES) },
      {
        path: probe,
        text: `${read(RULES)}\nexport type RoomEvent = never\nexport async function requeueDismissedAssignments() {}\n`,
      },
    ]
    expect(
      declarations(files, ['parseConfig', 'RoomEvent', 'requeueDismissedAssignments']),
    ).toEqual({
      parseConfig: [`${TE}infrastructure/probe`, RULES].sort(),
      RoomEvent: [`${TE}infrastructure/probe`],
      requeueDismissedAssignments: [`${TE}infrastructure/probe`],
    })
    const fixture = [
      "import { createWorkgroupTaskRoomCommands } from './workgroupTaskRoomCommands'",
      "import type { X } from '@/modules/task-execution/infrastructure/workgroupTaskRoomQueries'",
      "export { workgroupTaskSubmissionBody } from '../infrastructure/workgroupTaskSubmission'",
      "const later = () => import('./workgroupTaskRoomCommands')",
      "type Q = typeof import('./workgroupTaskRoomQueries')",
    ].join('\n')
    expect(takesOld(probe, fixture)).toHaveLength(5)
    const session = read(SESSION)
    expect(
      exportedNames(
        SESSION,
        `${session}\nexport { parseState }\nexport * from './ownedTaskExecution'\n`,
      ),
    ).toEqual([...SESSION_EXPORTS, 'parseState', '*'].sort())
    expect(
      decisions(
        SESSION,
        `import { ConflictError } from '@/platform/errors/domainErrors'\n${session}\nexport function probe() { throw new ConflictError('x', 'y') }\n`,
      ),
    ).toEqual(['import @/platform/errors/domainErrors', 'throw', 'new ConflictError'])
  })
})

describe('RFC-679 ② the layering', () => {
  test('the application files take ports only; the ports take no persistence surface; the rules are pure', () => {
    for (const rel of APPLICATION)
      expect([rel, forbiddenImports(rel, read(rel))]).toEqual([rel, []])
    // The ports keep HEAD's two edges: the authority type (identity-access's public) and the neutral transaction handle the
    // agent visibility check is bound to.
    expect(forbiddenImports(PORTS, read(PORTS))).toEqual([
      `${PORTS} -> modules/identity-access/public/participants`,
      `${PORTS} -> platform/persistence/persistenceDb`,
    ])
    expect(impurities(RULES, read(RULES))).toEqual([])
    // Positive control: the use cases do take the room's ports, rules and load.
    expect(specifiers(join(SRC, `${COMMANDS}.ts`), read(COMMANDS))).toEqual(
      expect.arrayContaining([PORTS, RULES, LOAD, 'platform/errors/domainErrors']),
    )
  })

  test('negative control: each forbidden import and each impurity is reported', () => {
    const fixture = [
      "import { createWorkgroupTaskRoomSession } from '../../infrastructure/workgroupTaskRoom'",
      "import type { X } from '@/modules/task-execution/inbound/http/workgroupTaskRoutes'",
      "import { composeWorkgroupTaskRoom } from '../../composition/workgroupTaskRoom'",
      "import { eq } from 'drizzle-orm'",
      "import { tablesOf } from '@/platform/persistence/sessionTables'",
      "import { insertOne } from '@/platform/persistence/singleInsert'",
      "import type { PersistenceTables } from '@/platform/persistence/schema/tables'",
      "import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'",
      "type Tx = import('@/platform/persistence/persistenceDb').PersistenceTx",
      "import type { WorkgroupTaskRoomSession } from '../ports/workgroupTaskRoom'",
    ].join('\n')
    expect(forbiddenImports(COMMANDS, fixture)).toEqual([
      `${COMMANDS} -> ${TE}infrastructure/workgroupTaskRoom`,
      `${COMMANDS} -> ${TE}inbound/http/workgroupTaskRoutes`,
      `${COMMANDS} -> ${TE}composition/workgroupTaskRoom`,
      `${COMMANDS} -> drizzle-orm`,
      `${COMMANDS} -> platform/persistence/sessionTables`,
      `${COMMANDS} -> platform/persistence/singleInsert`,
      `${COMMANDS} -> platform/persistence/schema/tables`,
      `${COMMANDS} -> modules/identity-access/public/participants`,
      `${COMMANDS} -> platform/persistence/persistenceDb`,
    ])
    expect(
      impurities(
        RULES,
        `${read(RULES)}\nimport { tablesOf } from '@/platform/persistence/sessionTables'\nimport { ulid } from 'ulid'\nexport async function later() { await Promise.resolve(Date.now()) }\nexport const clock = () => new Date()\n`,
      ),
    ).toEqual([
      'import @/platform/persistence/sessionTables',
      'import ulid',
      'async',
      'await',
      'Date.now',
      'new Date',
    ])
  })
})

describe('RFC-679 ③ the statements are the session’s', () => {
  test('no statement in the application files; one statement per session member; reads hand back the query; each member called as often as HEAD issued it', () => {
    for (const rel of [...APPLICATION, RULES, PORTS])
      expect([rel, statementMarkers(rel, read(rel))]).toEqual([rel, []])
    expect(sessionFindings(SESSION, read(SESSION))).toEqual([])
    expect(sessionCallFindings(APPLICATION.map((rel) => read(rel)))).toEqual([])
  })

  test('negative control: a statement in the use case, an async read, a chained read, a second statement and an extra call are reported', () => {
    expect(
      statementMarkers(
        COMMANDS,
        `${read(COMMANDS)}\nconst probe = (tx: never) => tablesOf(tx).workgroupMessages\n// insertOne( in a comment\n`,
      ),
    ).toEqual([`${COMMANDS}: tablesOf(`])
    const session = read(SESSION)
    const swap = (text: string, from: string, to: string) => {
      expect(text.includes(from), from).toBe(true)
      return text.replace(from, to)
    }
    expect(
      sessionFindings(
        SESSION,
        swap(session, '    listMessages(taskId) {', '    async listMessages(taskId) {'),
      ),
    ).toEqual(['listMessages: async read'])
    expect(
      sessionFindings(
        SESSION,
        swap(
          session,
          '        .orderBy(asc(workgroupAssignments.id))\n',
          '        .orderBy(asc(workgroupAssignments.id))\n        .then((rows) => rows)\n',
        ),
      ),
    ).toEqual(['listAssignmentsOrdered: chained read'])
    expect(
      sessionFindings(
        SESSION,
        swap(
          session,
          '    async decideGate(input) {\n      const { workgroupTaskState } = tablesOf(transaction)\n',
          '    async decideGate(input) {\n      const { workgroupTaskState } = tablesOf(transaction)\n      await transaction.select().from(workgroupTaskState)\n',
        ),
      ),
    ).toEqual(['decideGate: 2 statements'])
    const commands = read(COMMANDS)
    expect(
      sessionCallFindings([
        swap(
          commands,
          'await room.cancelOpenAssignment({',
          'await room.findAssignment(input.taskId, input.assignmentId)\n        await room.cancelOpenAssignment({',
        ),
        read(QUERIES),
        read(LOAD),
      ]),
    ).toEqual(['room.findAssignment: 3 calls, HEAD 2'])
  })
})

describe('RFC-679 ④ the transactions and HEAD’s order', () => {
  test('one inline (room, participant) transaction per operation; HEAD’s clock, id and identity draws; HEAD’s order', () => {
    expect(commandFindings(read(COMMANDS))).toEqual([])
    expect(queryFindings(read(QUERIES))).toEqual([])
    // Fact change, frames, drive, kicks and the save-as are after commit (RFC-653 sees only the effect-bearing ones).
    expect(insideTransaction(COMMANDS, read(COMMANDS))).toEqual([])
    expect(insideTransaction(QUERIES, read(QUERIES))).toEqual([])
  })

  test('negative control: a fact change or a drive moved into the transaction is reported', () => {
    const commands = read(COMMANDS)
    const marker = '        return {\n          continuation,\n          receipt:'
    expect(commands.includes(marker)).toBe(true)
    const inside = commands.replace(
      marker,
      '        factsChanged(input.taskId)\n        await drive(input.taskId, continuation)\n' +
        marker,
    )
    expect(
      insideTransaction(COMMANDS, inside).map((finding) => finding.replace(/^line \d+: /, '')),
    ).toEqual(['factsChanged(', 'drive('])
  })

  test('negative control: a named callback, an extra clock read, a moved round count, an identity before the clock, a drive before the frames and a requeue without its guard are reported', () => {
    const commands = read(COMMANDS)
    const swap = (text: string, from: string, to: string) => {
      expect(text.includes(from), from).toBe(true)
      return text.replace(from, to)
    }
    // A named callback.
    const named = swap(
      commands,
      '      const messageId = await withTransaction(async (room, participant) => {\n        await loadVisibleTask(room, participant, authority, input.taskId)\n',
      '      const body: Parameters<WorkgroupTaskRoomTransactionRunner>[0] = async (room, participant) => {\n        await loadVisibleTask(room, participant, authority, input.taskId)\n',
    )
    expect(commandFindings(named)).toContain(
      'cancelAssignment: no inline (room, participant) callback',
    )
    // An extra clock read.
    expect(
      commandFindings(
        swap(
          commands,
          '        const messageId = nextId()\n        const at = now()\n',
          '        const messageId = nextId()\n        now()\n        const at = now()\n',
        ),
      ),
    ).toEqual(['deliverAssignment: now/nextId/identity 2/1/1'])
    // The confirm gate's round counted before the continuation.
    const roundFirst = swap(
      swap(
        commands,
        "          round: await messageRound(participant, input.taskId, loaded.config.mode),\n          authorKind: 'human',\n          authorUserId: authority.user.id,\n          kind: 'system',\n          bodyMd:\n",
        "          round,\n          authorKind: 'human',\n          authorUserId: authority.user.id,\n          kind: 'system',\n          bodyMd:\n",
      ),
      '        const changed = await room.decideGate({',
      '        const round = await messageRound(participant, input.taskId, loaded.config.mode)\n        const changed = await room.decideGate({',
    )
    expect(commandFindings(roundFirst)).toContain(
      'confirmGate: 0 × round: await messageRound(participant, input.taskId, loaded.config.mode)',
    )
    // The kick's identity drawn before its clock.
    expect(
      commandFindings(
        swap(
          commands,
          "        occurredAt: now(),\n        identity: identity('workgroup-task-room.dismissed-humans-kick.v1', nextId, context),\n",
          "        identity: identity('workgroup-task-room.dismissed-humans-kick.v1', nextId, context),\n        occurredAt: now(),\n",
        ),
      ),
    ).toContain('continueIfStillParked: 0 × occurredAt: now(), identity: identity(')
    // A wake that does not ask whether the task can run again.
    expect(
      commandFindings(
        swap(
          commands,
          '    if (!(await dependencies.continuation.canResume(task.id))) return null\n',
          '',
        ),
      ),
    ).toContain('wake: 0 × dependencies.continuation.canResume( (HEAD 1)')
    // A drive before the frames.
    expect(
      commandFindings(
        swap(
          commands,
          '      factsChanged(input.taskId)\n      for (const event of result.events) dependencies.broadcast(input.taskId, event)\n      await drive(input.taskId, result.continuation)\n',
          '      factsChanged(input.taskId)\n      await drive(input.taskId, result.continuation)\n      for (const event of result.events) dependencies.broadcast(input.taskId, event)\n',
        ),
      ),
    ).toEqual([
      'postMessage: await drive(input.taskId, result.continuation) before dependencies.broadcast(',
    ])
    // An extra round count (a participant read HEAD did not issue) before the dismissal.
    expect(
      commandFindings(
        swap(
          commands,
          '          const dismissed = await participant.dismissOpenClarifyParksForAutonomous({',
          '          await messageRound(participant, input.taskId, loaded.config.mode)\n          const dismissed = await participant.dismissOpenClarifyParksForAutonomous({',
        ),
      ),
    ).toEqual(['updateConfig: 2 × messageRound( (HEAD 1)'])
    // The requeue issued for an empty list.
    expect(
      commandFindings(swap(commands, '          if (requeued.length > 0) {', '          {')),
    ).toEqual(['updateConfig: 0 × if (requeued.length > 0) {'])
    // Save-as judges the stored definition before parsing the body (409 would win over 400).
    const definitionFirst = swap(
      commands,
      '        const parsed = SaveAsWorkflowSchema.safeParse(inputBody(input.submission))\n',
      '        WorkflowDefinitionSchema.safeParse(loaded.state.dw?.generatedDef)\n        const parsed = SaveAsWorkflowSchema.safeParse(inputBody(input.submission))\n',
    )
    expect(commandFindings(definitionFirst)).toEqual([
      'saveDynamicWorkflow: 2 × WorkflowDefinitionSchema.safeParse(loaded.state.dw?.generatedDef)',
    ])
    // The room projection's reads reordered, and a pending read issued for no task.
    const queries = read(QUERIES)
    expect(
      queryFindings(
        swap(
          queries,
          '          participant.listHostRuns(input.taskId),\n          participant.loadClarifyProjection(input.taskId),\n',
          '          participant.loadClarifyProjection(input.taskId),\n          participant.listHostRuns(input.taskId),\n',
        ),
      ),
    ).toEqual(['room: reads changed'])
    expect(
      queryFindings(
        swap(
          queries,
          'const cards = taskIds.length === 0 ? [] : await room.listDispatchedCards(taskIds)',
          'const cards = await room.listDispatchedCards(taskIds)',
        ),
      ),
    ).toEqual([
      'pendingRows: 0 × const cards = taskIds.length === 0 ? [] : await room.listDispatchedCards(taskIds)',
    ])
  })
})

describe('RFC-679 ⑤ no table crossing; only the session names the room tables', () => {
  test('the session references the four room tables; the use cases, rules and ports none', () => {
    const session = moduleUnit('task-execution/infrastructure/workgroupTaskRoom.ts')
    expect([...referencedTables(session)].sort()).toEqual([
      'workgroupAssignments',
      'workgroupMemberCursors',
      'workgroupMessages',
      'workgroupTaskState',
    ])
    expect(crossings([session])).toEqual([])
    for (const file of [
      'task-execution/application/workgroup/taskRoomCommands.ts',
      'task-execution/application/workgroup/taskRoomQueries.ts',
      'task-execution/application/workgroup/taskRoomLoad.ts',
      'task-execution/application/ports/workgroupTaskRoom.ts',
      'task-execution/domain/workgroup/roomRules.ts',
    ])
      expect([file, referencedTables(moduleUnit(file))]).toEqual([file, []])
  })

  test('negative control: a room table read put into a use case is reported', () => {
    const commands = moduleUnit('task-execution/application/workgroup/taskRoomCommands.ts')
    const probe = sourceUnit(
      commands.path,
      `import { tablesOf } from '@/platform/persistence/sessionTables'\n${commands.text}\nexport const probe = (db: never) => tablesOf(db).workgroupMessages\n`,
    )
    expect(referencedTables(probe)).toEqual(['workgroupMessages'])
  })
})
