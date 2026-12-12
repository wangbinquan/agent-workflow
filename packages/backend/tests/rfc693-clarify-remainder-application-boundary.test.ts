// RFC-693 (RFC-294 S15 batch 11) — the clarify remainder lives in collaboration's application.
//
// HEAD fccd590 kept five collaboration clarify use cases in infrastructure, their statements woven in (RFC-294 proposal
// C10): the quick decision's replay and preparation (`infrastructure/clarifyDecision.ts`, with the decision participant's
// `acceptTx` body), the terminal gate sweep (`humanGateTerminalSweep.ts`), the draft save with its admission
// (`clarifyRounds.ts` `saveClarifyDraft` and the round hold, read and refusals of `clarifyAnswerWrite.ts` `saveDraft`), the
// follow-up store's read and append decisions (`clarifyFollowupStore.ts`) and the workgroup ask gate's rule
// (`workgroupClarifyAskGate.ts`). RFC-693 moves the use cases to application (`application/clarify/{clarifyDecision,
// clarifyDraft,clarifyFollowupStore,workgroupClarify}.ts`, `application/humanGateTerminalSweep.ts`), the decision payload to
// domain, and leaves the read ports, sessions, runners and write protocols in infrastructure. This guard locks:
// ① the placement: `clarifyDecision.ts` is gone (no forwarding module); each moved or new name is declared once, in its
//    file; nothing re-exports them; the three binding factories keep their signatures and bind the use cases; the draft
//    save's one deferred import loads its entry, which binds the use case to its dependency factory statically (the list,
//    the detail and the badge still load `clarifyRounds.ts`); the automatic dispatch takes the decision from application
//    with its dependencies' `decision` member; the composition root's two unused sweep aliases are gone;
// ② the layering: the application and domain files take no infrastructure / inbound / composition (beyond
//    `required-ports` types), no drizzle, no persistence surface or row type, no transaction primitive, no publication,
//    and hold no module-level state; the decision payload is pure;
// ③ the statements: none outside the stores; each read member hands back its one call on the root handle (or, for the
//    follow-up reader, on the handle it was built with), each session member one HEAD call on the transaction; the
//    stores decide nothing;
// ④ the decision participant: `acceptTx` is an inline method of the prepared participant; it refuses a stale round before
//    it opens its session (`dependencies.session(sealed.tx)`, once), then follows HEAD's order (legacy seed, stale
//    revision, begin, replay refusal, mark, projection, acceptance, commit, completion, event); the root reads come first;
// ⑤ the transactions: each runner forwards its primitive inline once; each use case calls its runner once with an inline
//    `async (session) =>` callback, the refusals thrown inside it, the publication after it (the sweep's always); the
//    draft holds, reads, refuses and then writes; the follow-up re-reads under the round lock; the sweep builds the
//    human-gate participant after its read and keeps its tally inside the callback (one attempt's: SQLite replays the
//    callback on writer contention — HEAD's counters outside it counted the replay again; fixed 2026-12-11);
// ⑥ HEAD's clock and id draws (count and place) and error construction sites per function (RFC-662 counts them by code);
// ⑦ RFC-633: the hints stay in the write protocols (the draft's in the answer write port's `saveDraft`, which no longer
//    opens a transaction, holds or refuses); no new file sends one;
// ⑧ the ask gate: HEAD's rule verbatim, its directive and count reads through the round read port; not merged with
//    `isTaskClarifySuppressed`.
// Only production files are read (this guard never walks the test tree). Every source judgement has a negative control on
// altered text. Behaviour: `rfc693-clarify-remainder-goldens` replays HEAD's statement streams.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const DECISION = `${CO}application/clarify/clarifyDecision`
const DRAFT = `${CO}application/clarify/clarifyDraft`
const FOLLOWUP = `${CO}application/clarify/clarifyFollowupStore`
const SWEEP = `${CO}application/humanGateTerminalSweep`
const WORKGROUP = `${CO}application/clarify/workgroupClarify`
const AUTO = `${CO}application/clarify/autoDispatch`
const DECISION_PORT = `${CO}application/ports/clarifyDecision`
const DRAFT_PORT = `${CO}application/ports/clarifyDraft`
const FOLLOWUP_PORT = `${CO}application/ports/clarifyFollowup`
const SWEEP_PORT = `${CO}application/ports/humanGateTerminalSweep`
const ROUND_PORT = `${CO}application/ports/clarifyRounds`
const WRITE_PORT = `${CO}application/ports/clarifyAnswerWrite`
const ROUTE_PORT = `${CO}application/ports/collaborationRouteOperations`
const DOMAIN = `${CO}domain/clarifyDecision`
const DECISION_STORE = `${CO}infrastructure/clarify/clarifyDecisionStore`
const DRAFT_STORE = `${CO}infrastructure/clarify/draftStore`
const DRAFT_ENTRY = `${CO}infrastructure/clarify/clarifyDraftEntry`
const SWEEP_STORE = `${CO}infrastructure/humanGateTerminalSweep`
const FOLLOWUP_STORE = `${CO}infrastructure/clarifyFollowupStore`
const ASK_GATE = `${CO}infrastructure/workgroupClarifyAskGate`
const ROUND_STORE = `${CO}infrastructure/clarify/roundStore`
const AUTO_STORE = `${CO}infrastructure/clarify/autoDispatchStore`
const WRITER = `${CO}infrastructure/clarifyAnswerWrite`
const ROUNDS = `${CO}infrastructure/clarifyRounds`
const ROUTES = `${CO}infrastructure/collaborationRouteOperations`
const COMPOSITION = `${CO}composition`
const OLD = `${CO}infrastructure/clarifyDecision`
const USE_CASES = [DECISION, DRAFT, FOLLOWUP, SWEEP]
const APPLICATION = [
  ...USE_CASES,
  WORKGROUP,
  DECISION_PORT,
  DRAFT_PORT,
  FOLLOWUP_PORT,
  SWEEP_PORT,
  ROUND_PORT,
]
const STORES = [DECISION_STORE, DRAFT_STORE, DRAFT_ENTRY, SWEEP_STORE, FOLLOWUP_STORE, ASK_GATE]
const CORPUS_TIMEOUT = 60_000

/** Where each moved (or new) name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [DOMAIN]: ['clarifyDecisionPayload'],
  [DECISION]: [
    'ensureLegacyClarifyGateRevision',
    'replayCommittedClarifyDecision',
    'prepareClarifyDecision',
  ],
  [DECISION_PORT]: [
    'ClarifyDecisionArgs',
    'ClarifyDecisionRequest',
    'PreparedClarifyDecision',
    'ClarifyDecisionJournalPorts',
    'ClarifyDecisionOperationRow',
    'ClarifyDecisionReads',
    'ClarifySealDecisionTransaction',
    'ClarifyDecisionSession',
    'ClarifyDecisionDependencies',
  ],
  [DECISION_STORE]: [
    'createClarifyDecisionReads',
    'decisionJournalOf',
    'createClarifyDecisionSession',
    'createClarifyDecisionDependencies',
  ],
  [DRAFT]: ['saveClarifyDraft'],
  [DRAFT_PORT]: ['ClarifyDraftWrite', 'ClarifyDraftSession', 'ClarifyDraftDependencies'],
  [WRITE_PORT]: ['ClarifyDraftWriteRound'],
  [DRAFT_STORE]: ['createClarifyDraftSession', 'createClarifyDraftDependencies'],
  [DRAFT_ENTRY]: ['saveClarifyDraftCommand'],
  [SWEEP]: ['sweepTerminalHumanGates'],
  [SWEEP_PORT]: [
    'HumanGateTerminalSweepResult',
    'HumanGateTerminalSweepCommand',
    'HumanGateTerminalSweepGate',
    'HumanGateTerminalSweepSession',
    'HumanGateTerminalSweepDependencies',
  ],
  [SWEEP_STORE]: [
    'createHumanGateTerminalSweepSession',
    'createHumanGateTerminalSweepDependencies',
    'createHumanGateTerminalSweepCommand',
  ],
  [FOLLOWUP]: ['readClarifyFollowup', 'appendClarifyFollowup'],
  [FOLLOWUP_PORT]: [
    'ClarifyFollowupReader',
    'ClarifyFollowupSession',
    'ClarifyFollowupStoreDependencies',
  ],
  [FOLLOWUP_STORE]: [
    'createClarifyFollowupReader',
    'createClarifyFollowupSession',
    'createClarifyFollowupStoreDependencies',
    'createClarifyFollowupStore',
  ],
  [WORKGROUP]: ['isWorkgroupClarifyAskAllowed'],
  [ROUND_PORT]: ['WorkgroupClarifyAskInput', 'WorkgroupClarifyAskGate'],
  [ASK_GATE]: ['createWorkgroupClarifyAskGate'],
  // HEAD declared it twice (the route port and `clarifyRounds.ts`); the route port's is the one left.
  [ROUTE_PORT]: ['SaveClarifyDraftResult'],
}
/** File-local helper names that other files may declare too (not checked repository-wide). */
const LOCAL_NAMES = new Set<string>([])
/** HEAD's names that no file declares any more. */
const DELETED_NAMES = [
  'ensureLegacyClarifyGateRevisionTx',
  'SaveClarifyDraftArgs',
  'resolveWorkgroupClarifyAllowed',
  'countWorkgroupClarifyAsks',
]
const UNIQUE_NAMES = Object.values(MOVED)
  .flat()
  .filter((name) => !LOCAL_NAMES.has(name))

/** The error construction sites per use case function, in order (RFC-662 counts them by code). */
const ERROR_SITES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  [DECISION]: {
    ensureLegacyClarifyGateRevision: [],
    replayCommittedClarifyDecision: ["new ConflictError('human-gate-idempotency-conflict'"],
    prepareClarifyDecision: [
      "new ConflictError('clarify-decision-stale'",
      "new ConflictError('human-gate-operation-stale'",
      "new ConflictError('human-gate-operation-conflict'",
    ],
  },
  [DRAFT]: {
    saveClarifyDraft: [
      "new NotFoundError('clarify-round-not-found'",
      "new ConflictError('clarify-round-not-awaiting'",
      "new NotFoundError('clarify-question-not-found'",
      "new ConflictError('clarify-question-ambiguous'",
    ],
  },
  [FOLLOWUP]: {
    readClarifyFollowup: [
      "new NotFoundError('clarify-round-not-found'",
      "new ConflictError('clarify-followup-mode'",
      "new NotFoundError('task-not-found'",
      "new NotFoundError('clarify-question-not-found'",
    ],
    appendClarifyFollowup: [
      "new ConflictError('clarify-followup-closed'",
      "new ConflictError('clarify-followup-canceled'",
      "new ConflictError('clarify-followup-request-conflict'",
      "new ConflictError('clarify-followup-stale'",
      "new ConflictError('clarify-followup-invalid'",
    ],
  },
  [SWEEP]: { sweepTerminalHumanGates: [] },
  [WORKGROUP]: { isWorkgroupClarifyAskAllowed: [] },
}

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
/** Names a file re-exports from another module (`export { … } from`), with their local alias if any. */
function reExports(path: string, text: string): string[] {
  const names: string[] = []
  for (const statement of parse(path, text).statements)
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements)
        names.push(...new Set([element.propertyName?.text ?? element.name.text, element.name.text]))
  return names
}
interface Site {
  readonly target: string
  readonly dynamic: boolean
  readonly typeOnly: boolean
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
        /^platform\/events\/committed\/(?:runtime|committedEventReads)$/.test(target) ||
        target === 'bootstrap/persistenceSchema',
    )
    .map(({ target }) => `${rel} -> ${target}`)
}
/** Persistence row types, statement builders, transaction primitives and the forwarded helpers (comments removed). */
const STATEMENT_MARKERS: readonly (readonly [string, RegExp])[] = [
  ['PersistenceTables', /\bPersistenceTables\b/],
  ['PersistenceDb', /\bPersistence(?:Db|Tx)\b/],
  ['$inferSelect', /\$infer(?:Select|Insert)\b/],
  ['tablesOf(', /\btablesOf\(/],
  ['.select(', /\b(?:db|tx|reader|transaction)\.select(?:Distinct)?\(/],
  ['.update(', /\b(?:db|tx|transaction)\.update\(/],
  ['.insert(', /\b(?:db|tx|transaction)\.insert\(/],
  ['.delete(', /\b(?:db|tx|transaction)\.delete\(/],
  ['databaseSessionFor(', /\bdatabaseSessionFor\(/],
  ['engineOf(', /\bengineOf\(/],
  ['lockClarifyRound(', /\blockClarifyRound\(/],
  ['ParticipantInTx(', /ParticipantInTx\(/],
  ['taskExecutionParticipants', /\btaskExecutionParticipants\b/],
  ['DatabaseHumanGateOperationJournal', /\bDatabaseHumanGateOperationJournal\b/],
  ['createClarifyAnswerWritePort(', /\bcreateClarifyAnswerWritePort\(/],
  ['readClarifyAnswerProjection(', /\breadClarifyAnswerProjection\(/],
  ['publishCommittedEventsAfterCommit(', /\bpublishCommittedEventsAfterCommit\(/],
  ['append…CommittedEvent(', /\bappend\w*CommittedEvent\(/],
  ['collaborationFactsChangedAfterCommit(', /\bcollaborationFactsChangedAfterCommit\(/],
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
/** A top-level function's text, comments removed. */
function functionBody(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  const fn = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  return fn === undefined ? '' : code(`${rel}#${name}`, fn.getText(sf))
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
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        const name = ts.isSpreadAssignment(property)
          ? `...${strip(code(factory, property.expression.getText(sf)))}`
          : (property.name?.getText(sf) ?? '?')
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
/** The anchors in `body`, each exactly once and in this order. */
function orderFindings(body: string, anchors: readonly string[]): string[] {
  const findings: string[] = []
  let at = -1
  for (const anchor of anchors) {
    if (count(body, anchor) !== 1) {
      findings.push(`${anchor.slice(0, 70)}: ${count(body, anchor)} times`)
      continue
    }
    const next = body.indexOf(anchor)
    if (next < at) findings.push(`${anchor.slice(0, 70)}: out of order`)
    at = Math.max(at, next)
  }
  return findings
}
const strip = (returns: string) => returns.trim().replace(/;$/, '')

// ---------------------------------------------------------------- the judgements
/** The binding factories keep their signatures and bind the use cases; the entry; the adapters. */
function bindingFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  const sweep = code(SWEEP_STORE, texts[SWEEP_STORE]!)
  if (
    !sweep.includes(
      'export function createHumanGateTerminalSweepCommand(db: PersistenceDb, taskExecutionParticipants: TaskExecutionParticipantBindings): HumanGateTerminalSweepCommand { return { run(input) { return sweepTerminalHumanGates(createHumanGateTerminalSweepDependencies(db, taskExecutionParticipants), input); }, }; }',
    )
  )
    findings.push('the sweep command does not bind the use case')
  const followup = code(FOLLOWUP_STORE, texts[FOLLOWUP_STORE]!)
  for (const anchor of [
    'export function createClarifyFollowupStore(db: PersistenceDb, taskExecutionParticipants: TaskExecutionParticipantBindings, events: CollaborationClarifyDraftEventPublisher): ClarifyFollowupStore {',
    'return readClarifyFollowup(dependencies.reads, nodeRunId, parentId);',
    'return appendClarifyFollowup(dependencies, nodeRunId, request, additions, signal, editor);',
  ])
    if (count(followup, anchor) !== 1) findings.push(`follow-up store: ${anchor.slice(0, 60)}`)
  const gate = code(ASK_GATE, texts[ASK_GATE]!)
  if (
    !gate.includes(
      'export function createWorkgroupClarifyAskGate(db: PersistenceDb, taskExecutionParticipants: TaskExecutionParticipantBindings): WorkgroupClarifyAskGate { return Object.freeze({ allowed: (input: WorkgroupClarifyAskInput) => isWorkgroupClarifyAskAllowed(createClarifyRoundReads({ db, taskExecutionParticipants }), input), }); }',
    )
  )
    findings.push('the ask gate does not bind the rule')
  // The draft save: one deferred import of its entry; the list, the detail and the badge keep `clarifyRounds.ts`.
  const routes = specifiers(join(SRC, `${ROUTES}.ts`), texts[ROUTES]!)
  const loaded = (target: string) =>
    routes.filter((site) => site.target === target).map((site) => (site.dynamic ? 'd' : 's'))
  if (JSON.stringify(loaded(DRAFT_ENTRY)) !== '["d"]')
    findings.push('the draft entry is not deferred once')
  // Every deferred import of the adapter loads one entry (the draft's is RFC-693's; the others are HEAD's).
  const deferred = routes
    .filter((site) => site.dynamic)
    .map((site) => site.target)
    .sort()
  if (
    JSON.stringify(deferred) !==
    JSON.stringify(
      [
        `${CO}infrastructure/review/reviewRouteEntry`,
        `${CO}infrastructure/review/pendingReviewCount`,
        `${CO}infrastructure/questions/taskQuestionBoardEntry`,
        ROUNDS,
        DRAFT_ENTRY,
        `${CO}infrastructure/clarify/clarifySealEntry`,
      ].sort(),
    )
  )
    findings.push(`the adapter defers ${JSON.stringify(deferred)}`)
  if (JSON.stringify(loaded(ROUNDS)) !== '["d"]')
    findings.push('clarifyRounds is not deferred once')
  const routesCode = code(ROUTES, texts[ROUTES]!)
  if (
    count(
      routesCode,
      'saveDraft: async (request) => await (await loadClarifyDraft()).saveClarifyDraftCommand({ db, draftEvents: input.clarifyDraftEvents }, request),',
    ) !== 1 ||
    /\bsaveClarifyDraft\b/.test(routesCode)
  )
    findings.push('the draft save does not go through its entry')
  const entry = texts[DRAFT_ENTRY]!
  const entrySites = specifiers(join(SRC, `${DRAFT_ENTRY}.ts`), entry)
  if (entrySites.some((site) => site.dynamic)) findings.push('the entry defers an import')
  for (const target of [DRAFT, DRAFT_STORE])
    if (!entrySites.some((site) => site.target === target && !site.dynamic && !site.typeOnly))
      findings.push(`the entry does not take ${target} statically`)
  const entryCode = code(DRAFT_ENTRY, entry)
  if (
    /\basync\b|\bawait\b/.test(entryCode) ||
    !entryCode.includes('return saveClarifyDraft(createClarifyDraftDependencies(handle), request);')
  )
    findings.push('the entry is not one synchronous binding')
  // The automatic dispatch takes the decision from application, with its dependencies' `decision` member.
  const auto = code(AUTO, texts[AUTO]!)
  for (const anchor of [
    'const replay = await replayCommittedClarifyDecision(dependencies.decision, {',
    'const prepared = await prepareClarifyDecision(dependencies.decision, {',
  ])
    if (count(auto, anchor) !== 1) findings.push(`automatic dispatch: ${anchor.slice(0, 60)}`)
  if (
    !specifiers(join(SRC, `${AUTO}.ts`), texts[AUTO]!).some(
      (site) => site.target === DECISION && !site.dynamic && !site.typeOnly,
    )
  )
    findings.push('the automatic dispatch does not take the decision statically')
  const autoStore = factoryMembers(
    AUTO_STORE,
    texts[AUTO_STORE]!,
    'createClarifyAutoDispatchDependencies',
  )
  if (
    strip(autoStore.get('decision')?.body ?? '') !==
    'decision: createClarifyDecisionDependencies(input)'
  )
    findings.push('the automatic dispatch dependencies do not build the decision dependencies')
  if (autoStore.has('replayCommittedClarifyDecision') || autoStore.has('prepareClarifyDecision'))
    findings.push('the automatic dispatch dependencies still forward the decision')
  // The composition root: the binding factory once, without HEAD's two unused provider aliases.
  const composition = code(COMPOSITION, texts[COMPOSITION]!)
  if (
    count(
      composition,
      "export { createHumanGateTerminalSweepCommand } from './infrastructure/humanGateTerminalSweep';",
    ) !== 1 ||
    /\b(?:Sqlite|Postgresql)HumanGateTerminalSweepCommand\b/.test(composition)
  )
    findings.push('the composition root does not export the sweep factory alone')
  return findings
}

/** The application and domain files: no forbidden import, no statement, no module-level state; the payload pure. */
function layeringFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  for (const rel of [...APPLICATION, DOMAIN]) {
    findings.push(...forbidden(rel, texts[rel]!))
    findings.push(...statementMarkers(rel, texts[rel]!))
    for (const state of moduleState(rel, texts[rel]!)) findings.push(`${rel}: ${state}`)
  }
  const payload = functionBody(DOMAIN, texts[DOMAIN]!, 'clarifyDecisionPayload')
  if (payload === '' || /\bawait\b|\basync\b|\bDate\.|\bulid\(|\bMath\./.test(payload))
    findings.push('the decision payload is not pure')
  return findings
}

/** Each store: its members, one HEAD call each on the right handle, deciding nothing. */
function memberFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  const check = (
    rel: string,
    factory: string,
    expected: Readonly<Record<string, RegExp>>,
    handle: 'db' | 'tx' | 'reader',
  ) => {
    const members = factoryMembers(rel, texts[rel]!, factory)
    if (!sameMembers(members.keys(), Object.keys(expected)))
      findings.push(`${factory}: members ${[...members.keys()].join(', ')}`)
    for (const [name, pattern] of Object.entries(expected)) {
      const member = members.get(name)
      if (member === undefined) continue
      if (name.startsWith('...')) continue
      if (member.async) findings.push(`${factory}.${name}: async`)
      if (/\bif \(|\bfor \(|\bthrow\b|\bawait\b/.test(member.body))
        findings.push(`${factory}.${name}: decides or awaits`)
      if (count(member.body, 'return ') !== 1) findings.push(`${factory}.${name}: not one call`)
      if (!pattern.test(strip(member.returns))) findings.push(`${factory}.${name}: not HEAD's call`)
      const other =
        handle === 'db' ? /\btx\b|\breader\b/ : handle === 'tx' ? /\breader\b/ : /\btx\b/
      if (other.test(member.returns)) findings.push(`${factory}.${name}: on another handle`)
    }
  }
  check(
    DECISION_STORE,
    'createClarifyDecisionReads',
    {
      decisionOperations:
        /^db\.select\(\)\.from\(collaborationGateOperations\)\.where\(and\(eq\(collaborationGateOperations\.taskId, taskId\), eq\(collaborationGateOperations\.gateKind, 'clarify'\), eq\(collaborationGateOperations\.gateRef, gateRef\), eq\(collaborationGateOperations\.operationKind, 'decide'\)\)\)\.orderBy\(desc\(collaborationGateOperations\.createdAt\)\)$/,
      latestGateRevisions:
        /^db\.select\(\{ revision: collaborationGateOperations\.resultGateRevision \}\)\.from\(collaborationGateOperations\)\.where\(and\(eq\(collaborationGateOperations\.gateKind, 'clarify'\), eq\(collaborationGateOperations\.gateRef, gateRef\), isNotNull\(collaborationGateOperations\.resultGateRevision\)\)\)\.orderBy\(desc\(collaborationGateOperations\.resultGateRevision\)\)\.limit\(1\)$/,
    },
    'db',
  )
  check(
    DECISION_STORE,
    'createClarifyDecisionSession',
    {
      latestGateRevision:
        /^decisionJournalOf\(journal\)\.latestGateRevisionTx\(\{ tx, gateKind: 'clarify', gateRef \}\)$/,
      beginOperation: /^decisionJournalOf\(journal\)\.beginTx\(\{ tx,\.\.\.begin \}\)$/,
      markOperationPrepared:
        /^decisionJournalOf\(journal\)\.markPreparedTx\(\{ tx,\.\.\.prepared \}\)$/,
      commitOperation: /^decisionJournalOf\(journal\)\.commitTx\(\{ tx,\.\.\.commit \}\)$/,
      completeOperation: /^decisionJournalOf\(journal\)\.completeTx\(\{ tx,\.\.\.complete \}\)$/,
      humanGateProjection:
        /^taskExecutionParticipants\.createNodeRunQueries\(tx\)\.humanGateProjection\(runIds\)$/,
      acceptGateDecision:
        /^taskExecutionParticipants\.createTaskDecisionParticipantInTx\(tx\)\.acceptGateDecisionTx\(input\)$/,
      appendDecisionEvent: /^appendHumanGateDecisionCommittedEvent\(tx, input\)$/,
    },
    'tx',
  )
  check(
    SWEEP_STORE,
    'createHumanGateTerminalSweepSession',
    {
      openRounds:
        /^tx\.select\(\{ id: clarifyRounds\.id, kind: clarifyRounds\.kind, intermediaryNodeId: clarifyRounds\.intermediaryNodeId, intermediaryNodeRunId: clarifyRounds\.intermediaryNodeRunId, \}\)\.from\(clarifyRounds\)\.where\(and\(eq\(clarifyRounds\.taskId, taskId\), eq\(clarifyRounds\.status, 'awaiting_human'\)\)\)$/,
      humanGate: /^taskExecutionParticipants\.createHumanGatePersistenceParticipantInTx\(tx\)$/,
      transitionRound: /^createClarifyAnswerWritePort\(db\)\.transition\(input, tx\)$/,
      appendNodeStatusEvent:
        /^taskExecutionParticipants\.createTaskNodeStatusEventsParticipantInTx\(tx\)\.append\(input\)$/,
    },
    'tx',
  )
  check(
    DRAFT_STORE,
    'createClarifyDraftSession',
    {
      holdRound:
        /^engineOf\(tx\)\.holdAggregateRoot\(tx, clarifyRounds, clarifyRounds\.id, roundId\)$/,
      round: /^tx\.select\(\)\.from\(clarifyRounds\)\.where\(eq\(clarifyRounds\.id, roundId\)\)$/,
      writeDraft: /^createClarifyAnswerWritePort\(db\)\.saveDraft\(tx, round, input\)$/,
    },
    'tx',
  )
  check(
    FOLLOWUP_STORE,
    'createClarifyFollowupReader',
    {
      round:
        /^reader\.select\(\)\.from\(clarifyRounds\)\.where\(eq\(clarifyRounds\.intermediaryNodeRunId, nodeRunId\)\)\.limit\(1\)$/,
      taskDefinitions:
        /^taskExecutionParticipants\.createTaskGateQueries\(reader\)\.listDefinitionContexts\(\[taskId\]\)\.then\(\(rows\) => rows\.map\(\(row\) => \(\{ status: row\.status, workflowSnapshot: row\.workflowSnapshot \}\)\)\)$/,
      sealedQuestionIds:
        /^reader\.select\(\{ questionId: taskQuestions\.questionId \}\)\.from\(taskQuestions\)\.where\(and\(eq\(taskQuestions\.originNodeRunId, nodeRunId\), isNotNull\(taskQuestions\.sealedAt\)\)\)$/,
      answerProjection: /^readClarifyAnswerProjection\(reader, round\)$/,
    },
    'reader',
  )
  check(
    FOLLOWUP_STORE,
    'createClarifyFollowupSession',
    {
      '...createClarifyFollowupReader(tx, taskExecutionParticipants)': /.*/,
      lockRound: /^lockClarifyRound\(tx, roundId\)$/,
      appendQuestions:
        /^createClarifyAnswerWritePort\(db\)\.appendQuestions\(tx, roundId, revision\)$/,
    },
    'tx',
  )
  // The ask gate's directive read: task-execution's directive persistence `get`, built on the root handle at the read.
  const rounds = factoryMembers(ROUND_STORE, texts[ROUND_STORE]!, 'createClarifyRoundReads')
  if (
    strip(rounds.get('askGateDirective')?.returns ?? '') !==
    'taskExecutionParticipants.createTaskClarifyDirectivePersistence(db).get(taskId, nodeId, askerKey)'
  )
    findings.push("the round reads' ask gate directive is not HEAD's call")
  // The session factories build nothing before they return (HEAD built no participant at the start of `acceptTx`, and
  // the sweep built its human-gate participant after its read).
  for (const [rel, factory] of [
    [DECISION_STORE, 'createClarifyDecisionSession'],
    [SWEEP_STORE, 'createHumanGateTerminalSweepSession'],
    [DRAFT_STORE, 'createClarifyDraftSession'],
  ] as const) {
    const body = functionBody(rel, texts[rel]!, factory)
    if (!/^export function \w+\([^)]*\): \w+ \{ return Object\.freeze<\w+>\(\{/.test(body))
      findings.push(`${factory}: builds something before its members`)
  }
  for (const rel of STORES)
    for (const finding of decisions(rel, texts[rel]!)) findings.push(`${rel}: ${finding}`)
  return findings
}

/** The dependency factories: the decision opens its session on the transaction it is handed; the roots are the root's. */
const DEPENDENCY_FACTORIES: readonly (readonly [string, string, string])[] = [
  [
    DECISION_STORE,
    'createClarifyDecisionDependencies',
    'return Object.freeze<ClarifyDecisionDependencies>({ reads: createClarifyDecisionReads(input.db), session: (tx) => createClarifyDecisionSession(tx, input.taskExecutionParticipants), });',
  ],
  [
    SWEEP_STORE,
    'createHumanGateTerminalSweepDependencies',
    'publishAfterCommit(eventRefs) { return publishCommittedEventsAfterCommit(db, eventRefs); },',
  ],
  [
    FOLLOWUP_STORE,
    'createClarifyFollowupStoreDependencies',
    'reads: createClarifyFollowupReader(db, taskExecutionParticipants),',
  ],
  [DRAFT_STORE, 'createClarifyDraftDependencies', 'draftEvents: input.draftEvents,'],
]
function dependencyFindings(texts: Readonly<Record<string, string>>): string[] {
  return DEPENDENCY_FACTORIES.filter(
    ([rel, factory, anchor]) => count(functionBody(rel, texts[rel]!, factory), anchor) !== 1,
  ).map(([, factory]) => `${factory}: not HEAD's handles`)
}

/** The runners: one inline forward each to HEAD's primitive, opening the session on the transaction. */
const RUNNERS: Readonly<Record<string, string>> = {
  [SWEEP_STORE]:
    'transaction: <T>(body: (session: HumanGateTerminalSweepSession) => Promise<T>): Promise<T> => databaseSessionFor(db).transaction(async (tx) => body(createHumanGateTerminalSweepSession(db, tx, taskExecutionParticipants)))',
  [DRAFT_STORE]:
    'transaction: <T>(body: (session: ClarifyDraftSession) => Promise<T>): Promise<T> => databaseSessionFor(db).transaction(async (tx) => body(createClarifyDraftSession(db, tx)))',
  [FOLLOWUP_STORE]:
    'transaction: <T>(body: (session: ClarifyFollowupSession) => Promise<T>): Promise<T> => databaseSessionFor(db).transaction(async (tx) => body(createClarifyFollowupSession(db, tx, taskExecutionParticipants)))',
}
function runnerFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  for (const [rel, runner] of Object.entries(RUNNERS)) {
    const all = code(rel, texts[rel]!)
      .replace(/,\s*\)/g, ')')
      .replace(/\(\s+/g, '(')
    if (count(all, runner) !== 1) findings.push(`${rel}: the runner is not the inline forward`)
    if (count(all, 'databaseSessionFor(') !== 1) findings.push(`${rel}: not one primitive`)
  }
  for (const rel of [DECISION_STORE, DRAFT_ENTRY, ASK_GATE])
    if (/\bdatabaseSessionFor\(/.test(code(rel, texts[rel]!))) findings.push(`${rel}: a primitive`)
  return findings
}

/** The decision: the root reads, then the participant's inline `acceptTx` in HEAD's order, its session opened once. */
const DECISION_PREPARE_ORDER = [
  'const latestGateRevision = (await dependencies.reads.latestGateRevisions(gateRef))[0]?.revision ?? 0;',
  'const manifestJson = encodeClarifyDecisionManifest(manifest);',
  'const operationId = ulid();',
  'const idempotencyKey = input.decision.idempotencyKey ?? deriveHumanGateCompatibilityKey(request);',
  'const participant: ClarifySealDecisionParticipantInTx = { async acceptTx(sealed) {',
  "throw new ConflictError('clarify-decision-stale',",
  'const session = dependencies.session(sealed.tx);',
  'const currentGateRevision = await ensureLegacyClarifyGateRevision({ session, journal,',
  "throw new ConflictError('human-gate-operation-stale',",
  'const begun = await session.beginOperation(journal, {',
  "throw new ConflictError('human-gate-operation-conflict',",
  'capture.envelope = decodeClarifyDecisionReceipt(begun.operation.receiptJson); return;',
  'await session.markOperationPrepared(journal, {',
  'const sourceRows = await session.humanGateProjection([input.originNodeRunId]);',
  'const accepted = await session.acceptGateDecision({',
  'await session.commitOperation(journal, {',
  'await session.completeOperation(journal, {',
  'const collaborationEventRef = await session.appendDecisionEvent({',
  'capture.envelope = envelope;',
  'return { operationId, participant, capture };',
]
const DECISION_REPLAY_ORDER = [
  'const payload = clarifyDecisionPayload(input);',
  'const rows = await dependencies.reads.decisionOperations(input.taskId, gateRef);',
  'const candidate = rows.find((row) => {',
  "throw new ConflictError('human-gate-idempotency-conflict',",
  'return decodeClarifyDecisionReceipt(candidate.receiptJson!);',
]
const DECISION_SEED_ORDER = [
  'const current = await input.session.latestGateRevision(input.journal, gateRef);',
  'if (current !== 0) return current;',
  'const begun = await input.session.beginOperation(input.journal, { operationId: ulid(input.now),',
  'idempotencyKey: `legacy:clarify:${input.originNodeRunId}:1`,',
  'await input.session.commitOperation(input.journal, {',
  'await input.session.completeOperation(input.journal, {',
  'return 1;',
]
function decisionFindings(text: string): string[] {
  const findings: string[] = []
  const prepare = functionBody(DECISION, text, 'prepareClarifyDecision')
  findings.push(...orderFindings(prepare, DECISION_PREPARE_ORDER).map((f) => `prepare: ${f}`))
  findings.push(
    ...orderFindings(
      functionBody(DECISION, text, 'replayCommittedClarifyDecision'),
      DECISION_REPLAY_ORDER,
    ).map((f) => `replay: ${f}`),
  )
  findings.push(
    ...orderFindings(
      functionBody(DECISION, text, 'ensureLegacyClarifyGateRevision'),
      DECISION_SEED_ORDER,
    ).map((f) => `seed: ${f}`),
  )
  const all = code(DECISION, text)
  // The session is opened once, on the seal's transaction, inside the participant; nothing else touches the transaction.
  if (count(all, 'dependencies.session(') !== 1 || count(all, 'sealed.tx') !== 1)
    findings.push('the session is not opened once on the seal transaction')
  // Every journal call takes the deployment's ports.
  if (
    count(
      all,
      'journal: ClarifyDecisionJournalPorts = { taskLock: input.taskLock, historyRestrictions: input.historyRestrictions, };',
    ) !== 1
  )
    findings.push('the journal ports are not the input locks')
  for (const member of [
    'beginOperation',
    'markOperationPrepared',
    'commitOperation',
    'completeOperation',
    'latestGateRevision',
  ])
    if (new RegExp(`session\\.${member}\\((?!(?:input\\.)?journal,)`).test(all))
      findings.push(`${member} without the journal ports`)
  return findings
}

/** The sweep, the draft and the follow-up: the runner once with an inline callback, refusals inside, publication after. */
function transactionFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  const sweep = functionBody(SWEEP, texts[SWEEP]!, 'sweepTerminalHumanGates')
  findings.push(
    ...orderFindings(sweep, [
      'const now = input.now ?? Date.now();',
      'const { result, eventRef } = await dependencies.transaction(async (session) => {',
      'const result: {',
      'const openRounds = await session.openRounds(input.taskId);',
      'const taskHumanGate = session.humanGate();',
      'for (const round of openRounds) {',
      'await session.transitionRound({',
      'if (await taskHumanGate.cancelClarifyRun({',
      'result.canceledRuns.push(...(await taskHumanGate.cancelTaskGateRuns({',
      'if (result.canceledRuns.length === 0) return { result, eventRef: null };',
      'return { result, eventRef: await session.appendNodeStatusEvent({',
      'await dependencies.publishAfterCommit(eventRef === null ? [] : [eventRef]);',
      'return result satisfies HumanGateTerminalSweepResult;',
    ]).map((f) => `sweep: ${f}`),
  )
  if (count(sweep, 'dependencies.transaction(') !== 1) findings.push('sweep: not one runner call')
  const draft = functionBody(DRAFT, texts[DRAFT]!, 'saveClarifyDraft')
  findings.push(
    ...orderFindings(draft, [
      'const input = {...args, value: withoutStaleClarifySkip(args.value) };',
      'await dependencies.transaction(async (session) => {',
      'await session.holdRound(input.roundId);',
      'const [round] = await session.round(input.roundId);',
      "throw new NotFoundError('clarify-round-not-found',",
      "throw new ConflictError('clarify-round-not-awaiting',",
      'const questions = JSON.parse(round.questionsJson) as ClarifyQuestion[];',
      "throw new NotFoundError('clarify-question-not-found',",
      "throw new ConflictError('clarify-question-ambiguous',",
      'return await session.writeDraft(round, input); });',
      'await dependencies.draftEvents.publish({ taskId, nodeRunId: args.intermediaryNodeRunId, roundId: args.roundId, questionId: args.questionId, editor: args.editor, occurredAt: now, });',
    ]).map((f) => `draft: ${f}`),
  )
  if (count(draft, 'dependencies.transaction(') !== 1) findings.push('draft: not one runner call')
  const read = functionBody(FOLLOWUP, texts[FOLLOWUP]!, 'readClarifyFollowup')
  findings.push(
    ...orderFindings(read, [
      'const round = (await reader.round(nodeRunId))[0];',
      "throw new NotFoundError('clarify-round-not-found',",
      'const task = (await reader.taskDefinitions(round.taskId))[0];',
      "throw new ConflictError('clarify-followup-mode',",
      "throw new NotFoundError('task-not-found',",
      "throw new NotFoundError('clarify-question-not-found',",
      'const sealed = await reader.sealedQuestionIds(nodeRunId);',
      'drafts: (await reader.answerProjection(round)).requireEffectiveAnswers(),',
    ]).map((f) => `follow-up read: ${f}`),
  )
  const append = functionBody(FOLLOWUP, texts[FOLLOWUP]!, 'appendClarifyFollowup')
  findings.push(
    ...orderFindings(append, [
      'const first = await readClarifyFollowup(dependencies.reads, nodeRunId, target);',
      'await dependencies.transaction(async (session) => {',
      'await session.lockRound(first.roundId);',
      'const current = await readClarifyFollowup(session, nodeRunId, target);',
      "throw new ConflictError('clarify-followup-closed',",
      "throw new ConflictError('clarify-followup-canceled',",
      "throw new ConflictError('clarify-followup-request-conflict',",
      'return;',
      "throw new ConflictError('clarify-followup-stale',",
      "throw new ConflictError('clarify-followup-invalid',",
      'await session.appendQuestions(current.roundId, revision);',
      'await dependencies.events.publish({ taskId: first.taskId, nodeRunId, roundId: first.roundId, questionId: request.parentQuestionId ?? additions[0]!.id, editor, occurredAt: Date.now(), });',
    ]).map((f) => `follow-up append: ${f}`),
  )
  if (count(append, 'dependencies.transaction(') !== 1)
    findings.push('follow-up: not one runner call')
  // Inside the append's callback every read is the session's (the re-read under the lock).
  const callback = append.slice(
    append.indexOf('await dependencies.transaction(async (session) => {'),
    append.indexOf('await dependencies.events.publish('),
  )
  if (count(callback, 'dependencies') !== 1)
    findings.push('follow-up: the callback reads the root handle')
  return findings
}

/** The clock and id draws (count and place); none in the stores. */
function drawFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  const expected: Readonly<Record<string, readonly [number, number]>> = {
    [DECISION]: [0, 2],
    [SWEEP]: [1, 0],
    [DRAFT]: [0, 0],
    [FOLLOWUP]: [1, 0],
    [AUTO]: [-1, 0],
  }
  for (const [rel, [clock, ids]] of Object.entries(expected)) {
    const all = code(rel, texts[rel]!)
    if (clock >= 0 && count(all, 'Date.now()') !== clock)
      findings.push(`${rel}: Date.now() ×${count(all, 'Date.now()')}`)
    if (count(all, 'ulid(') !== ids) findings.push(`${rel}: ulid( ×${count(all, 'ulid(')}`)
  }
  const gate = functionBody(WORKGROUP, texts[WORKGROUP]!, 'isWorkgroupClarifyAskAllowed')
  if (/\bDate\.now\(|\bulid\(/.test(gate)) findings.push('the ask gate draws')
  for (const rel of [...STORES, AUTO_STORE])
    if (/\bDate\.now\(|\bulid\(/.test(code(rel, texts[rel]!))) findings.push(`${rel}: draws`)
  return findings
}

/** The error construction sites per function, in order. */
function errorFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  for (const [rel, functions] of Object.entries(ERROR_SITES))
    for (const [name, sites] of Object.entries(functions)) {
      const actual = errorSites(functionBody(rel, texts[rel]!, name))
      if (JSON.stringify(actual) !== JSON.stringify(sites))
        findings.push(`${name}: ${JSON.stringify(actual)}`)
    }
  for (const rel of USE_CASES) {
    const listed = Object.values(ERROR_SITES[rel] ?? {}).flat().length
    const total = errorSites(code(rel, texts[rel]!)).length
    if (total !== listed) findings.push(`${rel}: ${total} sites`)
  }
  return findings
}

/** RFC-633: the draft's hint stays in the write protocol, which no longer opens, holds or refuses; no new file hints. */
function hintFindings(texts: Readonly<Record<string, string>>): string[] {
  const findings: string[] = []
  const writer = factoryMembers(WRITER, texts[WRITER]!, 'createClarifyAnswerWritePort')
  const saveDraft = writer.get('saveDraft')?.body ?? ''
  if (count(saveDraft, 'collaborationFactsChangedAfterCommit(tx, [round.taskId]);') !== 1)
    findings.push('the draft write does not hint once')
  if (
    !/^\{ const \{ clarifyRounds, clarifyAnswerDrafts, clarifyAnswerAttributions \} = tablesOf\(tx\); await engineOf\(tx\)\.advisoryLock\(tx, `clarify-question:\$\{input\.roundId\}:\$\{input\.questionId\}`\); const now = Date\.now\(\);/.test(
      saveDraft,
    )
  )
    findings.push('the draft write does not start at the question-key lock')
  if (
    /databaseSessionFor\(|holdAggregateRoot\(|\bnew \w*Error\(|\.select\(\)\.from\(clarifyRounds\)/.test(
      saveDraft,
    )
  )
    findings.push('the draft write opens, holds, reads the round or refuses')
  for (const rel of [...APPLICATION, ...STORES])
    if (/\bcollaborationFactsChangedAfterCommit\(/.test(code(rel, texts[rel]!)))
      findings.push(`${rel}: a hint`)
  return findings
}

/** The ask gate: HEAD's rule, its reads through the round read port; not merged with the suppression. */
const ASK_GATE_ORDER = [
  'if (!workgroupHasHumanMember(input.members)) return false;',
  'const budget = resolveClarifyBudget({ clarifyBudget: input.clarifyBudget });',
  'if (budget <= 0) return false;',
  'const askerKey = wgClarifyAskerKey(input.nodeId, input.shardKey, WORKGROUP_TURN_LEADER_NODE_ID);',
  'const directive = await reads.askGateDirective(input.taskId, input.nodeId, askerKey);',
  "if (directive === 'stop') { return false; }",
  'return (await countClarifyAsks(reads, input.taskId, askerKey)) < budget;',
]
function askGateFindings(text: string): string[] {
  const findings: string[] = []
  const gate = functionBody(WORKGROUP, text, 'isWorkgroupClarifyAskAllowed')
  findings.push(...orderFindings(gate, ASK_GATE_ORDER))
  if (/\btry\b|\bcatch\b|\?\? null|dispatchContexts/.test(gate))
    findings.push('the ask gate is not HEAD rule (errors, shard or config)')
  // HEAD took the leader node id from task-execution's public commands: the rule keeps consuming that public symbol (the
  // architecture report's `unconsumed-public-symbols-task-execution` would count it otherwise).
  if (
    !specifiers(join(SRC, `${WORKGROUP}.ts`), text).some(
      (site) => site.target === 'modules/task-execution/public/commands' && !site.typeOnly,
    ) ||
    !/^import \{ WORKGROUP_TURN_LEADER_NODE_ID \} from '@\/modules\/task-execution\/public\/commands'$/m.test(
      text,
    )
  )
    findings.push("the leader node id is not task-execution's public one")
  const suppressed = functionBody(WORKGROUP, text, 'isTaskClarifySuppressed')
  if (
    /isWorkgroupClarifyAskAllowed|askGateDirective/.test(suppressed) ||
    /isTaskClarifySuppressed/.test(gate)
  )
    findings.push('the ask gate and the suppression are merged')
  return findings
}

const ALL = [
  ...new Set([
    ...APPLICATION,
    DOMAIN,
    ...STORES,
    AUTO,
    AUTO_STORE,
    WRITER,
    ROUTES,
    ROUND_STORE,
    COMPOSITION,
    ROUNDS,
  ]),
]
const texts = (): Record<string, string> => Object.fromEntries(ALL.map((rel) => [rel, read(rel)]))

describe('RFC-693 ① the clarify remainder moved, nothing forwards it', () => {
  test(
    'clarifyDecision.ts is gone; each moved name is declared once, in its file; nothing re-exports one',
    () => {
      expect(existsSync(join(SRC, `${OLD}.ts`))).toBe(false)
      const files = walk(SRC).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
      expect(files.length).toBeGreaterThanOrEqual(3000)
      const names = [...UNIQUE_NAMES, ...DELETED_NAMES]
      const declaredAt: Record<string, string[]> = Object.fromEntries(names.map((n) => [n, []]))
      const reExported: string[] = []
      const takingOld: string[] = []
      for (const file of files) {
        const rel = srcPath(file.path)
        if (names.some((name) => file.text.includes(name))) {
          for (const name of declaredNames(file.path, file.text))
            if (name in declaredAt) declaredAt[name]!.push(rel)
          for (const name of reExports(file.path, file.text))
            if (names.includes(name)) reExported.push(`${rel}: ${name}`)
        }
        for (const { target } of specifiers(file.path, file.text))
          if (target.replace(/\.ts$/, '') === OLD) takingOld.push(`${rel} -> ${target}`)
      }
      const expected = {
        ...Object.fromEntries(
          Object.entries(MOVED).flatMap(([file, list]) =>
            list.filter((name) => !LOCAL_NAMES.has(name)).map((name) => [name, [file]]),
          ),
        ),
        ...Object.fromEntries(DELETED_NAMES.map((name) => [name, []])),
        // The public participants entry hands the binding factory out under the same name (RFC-359 W1-T7e).
        createWorkgroupClarifyAskGate: [ASK_GATE, `${CO}public/participants`].sort(),
      }
      for (const sites of Object.values(declaredAt)) sites.sort()
      expect(declaredAt).toEqual(expected)
      // The composition root hands bootstrap the sweep's binding factory, as at HEAD.
      expect(reExported).toEqual([`${COMPOSITION}: createHumanGateTerminalSweepCommand`])
      expect(takingOld).toEqual([])
      for (const [rel, list] of Object.entries(MOVED))
        for (const name of list.filter((n) => LOCAL_NAMES.has(n)))
          expect([rel, declaredNames(rel, read(rel)).includes(name)]).toEqual([rel, true])
    },
    CORPUS_TIMEOUT,
  )

  test('the binding factories, the draft entry and the adapters bind the use cases', () => {
    expect(bindingFindings(texts())).toEqual([])
  })

  test('negative controls: a forwarding module, a second deferred import, an alias, a factory that decides', () => {
    expect(reExports('x.ts', "export { saveClarifyDraft } from './clarifyDraft'")).toContain(
      'saveClarifyDraft',
    )
    expect(declaredNames('x.ts', 'export function prepareClarifyDecision() {}')).toEqual([
      'prepareClarifyDecision',
    ])
    const base = texts()
    const twice = {
      ...base,
      [ROUTES]: base[ROUTES]!.replace(
        "const loadClarifyDraft = () => import('./clarify/clarifyDraftEntry')",
        "const loadClarifyDraft = async () => { await import('./clarify/draftStore'); return import('./clarify/clarifyDraftEntry') }",
      ),
    }
    expect(bindingFindings(twice).length).toBeGreaterThan(0)
    const viaRounds = {
      ...base,
      [ROUTES]: base[ROUTES]!.replace('await loadClarifyDraft()', 'await loadClarifyOperations()'),
    }
    expect(bindingFindings(viaRounds).length).toBeGreaterThan(0)
    const awaiting = {
      ...base,
      [DRAFT_ENTRY]: base[DRAFT_ENTRY]!.replace(
        'export function saveClarifyDraftCommand(',
        'export async function saveClarifyDraftCommand(',
      ),
    }
    expect(bindingFindings(awaiting)).toContain('the entry is not one synchronous binding')
    const aliased = {
      ...base,
      [COMPOSITION]: base[COMPOSITION]!.replace(
        "export { createHumanGateTerminalSweepCommand } from './infrastructure/humanGateTerminalSweep'",
        "export {\n  createHumanGateTerminalSweepCommand,\n  createHumanGateTerminalSweepCommand as createSqliteHumanGateTerminalSweepCommand,\n} from './infrastructure/humanGateTerminalSweep'",
      ),
    }
    expect(bindingFindings(aliased)).toContain(
      'the composition root does not export the sweep factory alone',
    )
    const forwarded = {
      ...base,
      [AUTO]: base[AUTO]!.replace(
        'await replayCommittedClarifyDecision(dependencies.decision, {',
        'await dependencies.replayCommittedClarifyDecision({',
      ),
    }
    expect(bindingFindings(forwarded).length).toBeGreaterThan(0)
  })
})

describe('RFC-693 ② the application and domain files take no infrastructure, statement or state', () => {
  test('no forbidden import, no statement marker, no module-level state; the payload is pure', () => {
    expect(layeringFindings(texts())).toEqual([])
  })
  test('negative controls: a drizzle import, a persistence type, module state, an impure payload', () => {
    const base = texts()
    expect(
      layeringFindings({ ...base, [DRAFT]: `import { eq } from 'drizzle-orm'\n${base[DRAFT]!}` }),
    ).toContain(`${DRAFT} -> drizzle-orm`)
    expect(
      layeringFindings({
        ...base,
        [SWEEP]: `import type { PersistenceTables } from '@/platform/persistence/sessionTables'\n${base[SWEEP]!}`,
      }),
    ).toEqual([`${SWEEP} -> platform/persistence/sessionTables`, `${SWEEP}: PersistenceTables`])
    expect(
      layeringFindings({ ...base, [FOLLOWUP]: `${base[FOLLOWUP]!}\nlet cache = 0\n` }),
    ).toContain(`${FOLLOWUP}: let cache`)
    expect(
      layeringFindings({
        ...base,
        [DOMAIN]: base[DOMAIN]!.replace('releaseGate: true,', 'releaseGate: Date.now() > 0,'),
      }),
    ).toContain('the decision payload is not pure')
    expect(
      layeringFindings({
        ...base,
        [DECISION]: `import { createClarifyDecisionReads } from '../../infrastructure/clarify/clarifyDecisionStore'\n${base[DECISION]!}`,
      }),
    ).toContain(`${DECISION} -> ${DECISION_STORE}`)
  })
})

describe('RFC-693 ③ the statements are only in the stores, one HEAD call per member', () => {
  test("each read and session member is HEAD's one call on its handle; the stores decide nothing", () => {
    expect(memberFindings(texts())).toEqual([])
  })
  test('negative controls: another handle, an extra member, a decision, a participant built with the session', () => {
    const base = texts()
    const rooted = {
      ...base,
      [DECISION_STORE]: base[DECISION_STORE]!.replace(
        'return taskExecutionParticipants.createNodeRunQueries(tx).humanGateProjection(runIds)',
        'return taskExecutionParticipants.createNodeRunQueries(reader).humanGateProjection(runIds)',
      ),
    }
    expect(memberFindings(rooted).length).toBeGreaterThan(0)
    const ordered = {
      ...base,
      [SWEEP_STORE]: base[SWEEP_STORE]!.replace(
        ".where(and(eq(clarifyRounds.taskId, taskId), eq(clarifyRounds.status, 'awaiting_human')))",
        ".where(and(eq(clarifyRounds.taskId, taskId), eq(clarifyRounds.status, 'awaiting_human')))\n        .orderBy(clarifyRounds.id)",
      ),
    }
    expect(memberFindings(ordered)).toContain(
      "createHumanGateTerminalSweepSession.openRounds: not HEAD's call",
    )
    const early = {
      ...base,
      [SWEEP_STORE]: base[SWEEP_STORE]!.replace(
        '): HumanGateTerminalSweepSession {\n  return Object.freeze',
        '): HumanGateTerminalSweepSession {\n  void taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)\n  return Object.freeze',
      ),
    }
    expect(memberFindings(early)).toContain(
      'createHumanGateTerminalSweepSession: builds something before its members',
    )
    const deciding = {
      ...base,
      [DRAFT_STORE]: base[DRAFT_STORE]!.replace(
        'writeDraft(round, input) {',
        "writeDraft(round, input) {\n      if (round.status !== 'awaiting_human') throw new Error('x')",
      ),
    }
    expect(memberFindings(deciding).length).toBeGreaterThan(0)
    const extra = {
      ...base,
      [FOLLOWUP_STORE]: base[FOLLOWUP_STORE]!.replace(
        '    answerProjection(round) {',
        '    roundAgain(nodeRunId) {\n      return reader.select().from(tablesOf(reader).clarifyRounds)\n    },\n    answerProjection(round) {',
      ),
    }
    expect(memberFindings(extra).length).toBeGreaterThan(0)
    const getRow = {
      ...base,
      [ROUND_STORE]: base[ROUND_STORE]!.replace(
        '.get(taskId, nodeId, askerKey)',
        '.getRow(taskId, nodeId, askerKey)',
      ),
    }
    expect(memberFindings(getRow)).toContain(
      "the round reads' ask gate directive is not HEAD's call",
    )
  })
})

describe('RFC-693 ④ the decision participant opens its session on the seal transaction, in HEAD order', () => {
  test('the root reads, then the inline acceptTx: stale refusal, session, seed, begin, mark, accept, commit, event', () => {
    expect(decisionFindings(read(DECISION))).toEqual([])
  })
  test('negative controls: the session on the root handle, opened before the refusal, the id drawn late, no ports', () => {
    const text = read(DECISION)
    expect(
      decisionFindings(
        text.replace(
          'const session = dependencies.session(sealed.tx)',
          'const session = dependencies.session(sealed.tx as never)\n      void dependencies.session(sealed.tx)',
        ),
      ),
    ).toContain('the session is not opened once on the seal transaction')
    const before = text
      .replace('      const session = dependencies.session(sealed.tx)\n', '')
      .replace(
        '    async acceptTx(sealed) {\n',
        '    async acceptTx(sealed) {\n      const session = dependencies.session(sealed.tx)\n',
      )
    expect(decisionFindings(before).length).toBeGreaterThan(0)
    const late = text
      .replace('  const operationId = ulid()\n', '')
      .replace(
        '  const participant: ClarifySealDecisionParticipantInTx = {',
        '  const operationId = ulid()\n  const participant: ClarifySealDecisionParticipantInTx = {',
      )
    expect(decisionFindings(late).length).toBeGreaterThan(0)
    expect(
      decisionFindings(
        text.replace(
          'await session.commitOperation(journal, {',
          'await session.commitOperation({ taskLock: input.taskLock } as never, {',
        ),
      ),
    ).toContain('commitOperation without the journal ports')
    const swapped = text
      .replace(
        '      const sourceRows = await session.humanGateProjection([input.originNodeRunId])\n',
        '',
      )
      .replace(
        '      await session.markOperationPrepared(journal, {',
        '      const sourceRows = await session.humanGateProjection([input.originNodeRunId])\n      await session.markOperationPrepared(journal, {',
      )
    expect(decisionFindings(swapped).length).toBeGreaterThan(0)
  })
})

describe('RFC-693 ⑤ the transactions: one inline runner each, refusals inside, publication after', () => {
  test('the runners forward inline once; the use cases keep HEAD order inside and after their callbacks', () => {
    expect(runnerFindings(texts())).toEqual([])
    expect(dependencyFindings(texts())).toEqual([])
    expect(transactionFindings(texts())).toEqual([])
  })
  test('negative controls: a split runner, the participant before the read, a hoisted tally, a conditional publication, a reordered refusal', () => {
    const base = texts()
    const split = {
      ...base,
      [DRAFT_STORE]: base[DRAFT_STORE]!.replace(
        'databaseSessionFor(db).transaction(async (tx) => body(createClarifyDraftSession(db, tx))),',
        'databaseSessionFor(db).transaction(async (tx) => {\n        const session = createClarifyDraftSession(db, tx)\n        return body(session)\n      }),',
      ),
    }
    expect(runnerFindings(split)).toContain(`${DRAFT_STORE}: the runner is not the inline forward`)
    const rooted = {
      ...base,
      [DECISION_STORE]: base[DECISION_STORE]!.replace(
        'session: (tx) => createClarifyDecisionSession(tx, input.taskExecutionParticipants),',
        'session: () => createClarifyDecisionSession(input.db as never, input.taskExecutionParticipants),',
      ),
    }
    expect(dependencyFindings(rooted)).toContain(
      "createClarifyDecisionDependencies: not HEAD's handles",
    )
    const early = {
      ...base,
      [SWEEP]: base[SWEEP]!.replace(
        '    const openRounds = await session.openRounds(input.taskId)\n    const taskHumanGate = session.humanGate()\n',
        '    const taskHumanGate = session.humanGate()\n    const openRounds = await session.openRounds(input.taskId)\n',
      ),
    }
    expect(transactionFindings(early).length).toBeGreaterThan(0)
    // HEAD's shape: the tally declared before the runner, outside the callback (a replay counts again).
    const hoisted = {
      ...base,
      [SWEEP]: base[SWEEP]!.replace(
        '  const now = input.now ?? Date.now()\n  const { result, eventRef } = await dependencies.transaction(async (session) => {\n    const result: {',
        '  const result: {',
      ).replace(
        '    } = { sealedSelfRounds: 0, abandonedCrossRounds: 0, canceledRuns: [] }\n',
        '    } = { sealedSelfRounds: 0, abandonedCrossRounds: 0, canceledRuns: [] }\n  const now = input.now ?? Date.now()\n  const { eventRef } = await dependencies.transaction(async (session) => {\n',
      ),
    }
    expect(hoisted[SWEEP]).not.toBe(base[SWEEP])
    expect(transactionFindings(hoisted).length).toBeGreaterThan(0)
    const conditional = {
      ...base,
      [SWEEP]: base[SWEEP]!.replace(
        '  await dependencies.publishAfterCommit(eventRef === null ? [] : [eventRef])',
        '  if (eventRef !== null) await dependencies.publishAfterCommit([eventRef])',
      ),
    }
    expect(transactionFindings(conditional).length).toBeGreaterThan(0)
    const reordered = {
      ...base,
      [FOLLOWUP]: base[FOLLOWUP]!.replace(
        "  const task = (await reader.taskDefinitions(round.taskId))[0]\n  const questions = JSON.parse(round.questionsJson) as ClarifyQuestion[]\n  if (!isMindmapRound(questions))\n    throw new ConflictError('clarify-followup-mode', 'Follow-up is only available in mindmap mode.')\n  if (!task) throw new NotFoundError('task-not-found', 'Task not found.')\n",
        "  const task = (await reader.taskDefinitions(round.taskId))[0]\n  const questions = JSON.parse(round.questionsJson) as ClarifyQuestion[]\n  if (!task) throw new NotFoundError('task-not-found', 'Task not found.')\n  if (!isMindmapRound(questions))\n    throw new ConflictError('clarify-followup-mode', 'Follow-up is only available in mindmap mode.')\n",
      ),
    }
    expect(transactionFindings(reordered).length).toBeGreaterThan(0)
    const outside = {
      ...base,
      [DRAFT]: base[DRAFT]!.replace(
        '    return await session.writeDraft(round, input)\n  })',
        "    return await session.writeDraft(round, input)\n  })\n  if (now < 0) throw new ConflictError('clarify-round-not-awaiting', 'x')",
      ),
    }
    expect(transactionFindings(outside).length).toBeGreaterThan(0)
    const rootRead = {
      ...base,
      [FOLLOWUP]: base[FOLLOWUP]!.replace(
        'const current = await readClarifyFollowup(session, nodeRunId, target)',
        'const current = await readClarifyFollowup(dependencies.reads, nodeRunId, target)',
      ),
    }
    expect(transactionFindings(rootRead).length).toBeGreaterThan(0)
  })
})

describe("RFC-693 ⑥ HEAD's clock and id draws and error construction sites", () => {
  test('the draws per file; the error sites per function', () => {
    expect(drawFindings(texts())).toEqual([])
    expect(errorFindings(texts())).toEqual([])
  })
  test('negative controls: an extra draw, a draw in a store, an id in the automatic dispatch, a merged refusal', () => {
    const base = texts()
    expect(
      drawFindings({
        ...base,
        [DRAFT]: base[DRAFT]!.replace(
          'const input = { ...args, value: withoutStaleClarifySkip(args.value) }',
          'const input = { ...args, value: withoutStaleClarifySkip(args.value), at: Date.now() }',
        ),
      }),
    ).toContain(`${DRAFT}: Date.now() ×1`)
    expect(
      drawFindings({
        ...base,
        [DECISION_STORE]: base[DECISION_STORE]!.replace(
          'return decisionJournalOf(journal).beginTx({ tx, ...begin })',
          'return decisionJournalOf(journal).beginTx({ tx, ...begin, now: Date.now() })',
        ),
      }),
    ).toContain(`${DECISION_STORE}: draws`)
    expect(
      drawFindings({
        ...base,
        [AUTO]: `${base[AUTO]!}\nexport const draw = () => ulid()\n`,
      }),
    ).toContain(`${AUTO}: ulid( ×1`)
    expect(
      errorFindings({
        ...base,
        [FOLLOWUP]: base[FOLLOWUP]!.replace(
          "throw new ConflictError('clarify-followup-canceled', 'Follow-up canceled.')",
          "throw new ConflictError('clarify-followup-closed', 'Follow-up canceled.')",
        ),
      }).length,
    ).toBeGreaterThan(0)
  })
})

describe('RFC-693 ⑦ RFC-633: the hints stay in the write protocols', () => {
  test("the draft write hints once, from the question-key lock on, on the caller's transaction; no new file hints", () => {
    expect(hintFindings(texts())).toEqual([])
  })
  test('negative controls: a hint added to a use case, a dropped hint, a write that holds again', () => {
    const base = texts()
    expect(
      hintFindings({
        ...base,
        [SWEEP_STORE]: base[SWEEP_STORE]!.replace(
          'return createClarifyAnswerWritePort(db).transition(input, tx)',
          'collaborationFactsChangedAfterCommit(tx, [input.roundId])\n      return createClarifyAnswerWritePort(db).transition(input, tx)',
        ),
      }),
    ).toContain(`${SWEEP_STORE}: a hint`)
    expect(
      hintFindings({
        ...base,
        [WRITER]: base[WRITER]!.replace(
          '      collaborationFactsChangedAfterCommit(tx, [round.taskId])\n      return { taskId: round.taskId, updatedAt: now }',
          '      return { taskId: round.taskId, updatedAt: now }',
        ),
      }),
    ).toContain('the draft write does not hint once')
    expect(
      hintFindings({
        ...base,
        [WRITER]: base[WRITER]!.replace(
          '      await engineOf(tx).advisoryLock(tx, `clarify-question:${input.roundId}:${input.questionId}`)',
          '      await engineOf(tx).holdAggregateRoot(tx, clarifyRounds, clarifyRounds.id, input.roundId)\n      await engineOf(tx).advisoryLock(tx, `clarify-question:${input.roundId}:${input.questionId}`)',
        ),
      }).length,
    ).toBeGreaterThan(0)
  })
})

describe("RFC-693 ⑧ the ask gate is HEAD's rule, not merged with the suppression", () => {
  test('the rule in order, its reads through the round read port', () => {
    expect(askGateFindings(read(WORKGROUP))).toEqual([])
  })
  test('negative controls: a flipped budget comparison, a coalesced shard, a swallowed error, a merge', () => {
    const text = read(WORKGROUP)
    expect(
      askGateFindings(
        text.replace(
          'return (await countClarifyAsks(reads, input.taskId, askerKey)) < budget',
          'return (await countClarifyAsks(reads, input.taskId, askerKey)) <= budget',
        ),
      ).length,
    ).toBeGreaterThan(0)
    expect(
      askGateFindings(
        text.replace(
          'wgClarifyAskerKey(input.nodeId, input.shardKey, WORKGROUP_TURN_LEADER_NODE_ID)',
          'wgClarifyAskerKey(input.nodeId, input.shardKey ?? null, WORKGROUP_TURN_LEADER_NODE_ID)',
        ),
      ).length,
    ).toBeGreaterThan(0)
    expect(
      askGateFindings(
        text.replace(
          "  if (directive === 'stop') {\n    return false\n  }\n  return (await countClarifyAsks(reads, input.taskId, askerKey)) < budget",
          "  if (directive === 'stop') {\n    return false\n  }\n  try {\n    return (await countClarifyAsks(reads, input.taskId, askerKey)) < budget\n  } catch {\n    return false\n  }",
        ),
      ),
    ).toContain('the ask gate is not HEAD rule (errors, shard or config)')
    expect(
      askGateFindings(
        text.replace(
          '  const row = (await reads.dispatchContexts(input.taskId))[0]\n  if (row?.config === null',
          '  void isWorkgroupClarifyAskAllowed\n  const row = (await reads.dispatchContexts(input.taskId))[0]\n  if (row?.config === null',
        ),
      ),
    ).toContain('the ask gate and the suppression are merged')
    expect(
      askGateFindings(
        text
          .replace(
            "import { WORKGROUP_TURN_LEADER_NODE_ID } from '@/modules/task-execution/public/commands'\n",
            '',
          )
          .replace(
            'wgClarifyAskerKey(input.nodeId, input.shardKey, WORKGROUP_TURN_LEADER_NODE_ID)',
            'wgClarifyAskerKey(input.nodeId, input.shardKey, WG_LEADER_NODE_ID)',
          ),
      ),
    ).toContain("the leader node id is not task-execution's public one")
  })
})
