// RFC-675 (RFC-294 S15 batch 2) — lifecycle repair's use cases live in task-execution's application.
//
// `modules/task-execution/infrastructure/taskRouteRepairOperations.ts` held the whole repair use case (alert and task
// context → rule checks → preflight → apply through the lifecycle / review / clarify / dispatch ports → audit → resume →
// alert resolution → invariant and stuck-task re-scan), the option table and its rules, and the statements over Task
// Execution's own rows; `infrastructure/taskLifecycleAutoRepairCommand.ts` bound the automatic loop. RFC-675 moves the
// use cases to `application/taskRepair.ts`, the rules to `domain/repairOptions.ts`, the statements (verbatim) to
// `infrastructure/taskRepairStore.ts` behind `application/ports/taskRepairStore.ts`, and the automatic command next to its
// loop in `application/recovery/autoRepair.ts`. This guard locks:
// ① each moved name is declared once, in its new file, across every production file (homonyms pinned one by one); the
//    retired factory names nowhere; both old files are gone;
// ② no production file takes anything from the old locations (import, type-only, `export … from`, dynamic import), and
//    the only re-export of a moved name is the composition shim's `createTaskLifecycleAutoRepairCommand`;
// ③ the application files import no infrastructure / inbound / composition of any module, no drizzle, no `@/db/schema`,
//    no session tables and no committed-event publish runtime, and the use case takes no `db`; the rules are pure;
// ④ the order: `applyRepair` keeps context → rule checks → preflight (stale audit) → apply (failure audit) → success
//    audit → resume → open alerts → resolve → resolved notice → invariants → stuck detector → open alerts; the store
//    resolves before it signals the fact sink and runs no transaction of its own; the two composite actions keep their
//    write order;
// ⑤ the store references only Task Execution's own tables, the other new files none (no new crossing).
// Every criterion has a negative control on altered text. Behaviour is the 12 `lifecycle-repair-*` suites, `rfc359-w8`
// and `rfc671` on both providers (the statements did not change).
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
  `${TE}infrastructure/taskRouteRepairOperations`,
  `${TE}infrastructure/taskLifecycleAutoRepairCommand`,
]
const APPLICATION = `${TE}application/taskRepair`
const PORT = `${TE}application/ports/taskRepairStore`
const AUTO = `${TE}application/recovery/autoRepair`
const DOMAIN = `${TE}domain/repairOptions`
const STORE = `${TE}infrastructure/taskRepairStore`
const SHIM = `${TE}composition/taskLifecycleRepair`
/** Where each moved name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [APPLICATION]: [
    'createTaskRepairOperations',
    'TaskRepairDependencies',
    'TaskRepairOperations',
    'AutomaticTaskRepairOptions',
    'RepairOperations',
    'RepairExecutionInput',
    'RepairExecutionResult',
    'ParsedAlert',
    'RepairContext',
    'AppliedRepair',
    'latestCandidate',
    'loadAlert',
    'loadTask',
    'taskStatusPreflight',
    'reviewCandidate',
    'deriveScopeRoot',
    'clarifyCandidate',
    'preflight',
    'setTask',
    'applyAction',
    'writeAudit',
  ],
  [DOMAIN]: [
    'RepairAction',
    'Preflight',
    'OptionDefinition',
    'OPTION_DEFINITIONS',
    'option',
    'TERMINAL_NON_DONE',
    'TERMINAL_NON_DONE_SET',
    'NON_TERMINAL_TASKS',
    'ACTIVITY_GATED_OPTIONS',
    'recordValue',
    'detailString',
    'detailStrings',
    'repairHintNodeRunId',
    'unavailable',
    'available',
    'parseDefinition',
    'isReviewNode',
    'isClarifyNode',
    'parseAlertDetail',
    'optionForPreflight',
  ],
  [PORT]: [
    'TaskRepairStore',
    'RepairAlertRow',
    'RepairTask',
    'RepairNodeRun',
    'RepairNodeRunState',
    'RepairAuditRecord',
  ],
  [STORE]: ['createTaskRepairStore'],
  [AUTO]: ['TaskLifecycleAutoRepairBinding', 'createTaskLifecycleAutoRepairCommand'],
}
/** Unrelated declarations that share a moved name (they predate RFC-675), pinned one by one. */
const HOMONYMS: Readonly<Record<string, readonly string[]>> = {
  // RFC-682: the task detail read moved verbatim into the task route read adapter.
  loadTask: [`${TE}infrastructure/taskRouteReads`],
  unavailable: [
    'bootstrap/deployment',
    'modules/source-control/infrastructure/crewstation/taskWorkspace',
  ],
  // RFC-689: the question dispatch's snapshot parse moved verbatim to its domain rules.
  parseDefinition: ['modules/collaboration/domain/questionDispatchPlan'],
}
/** The retired factory names (the use case is `createTaskRepairOperations` / `TaskRepairDependencies`). */
const REMOVED = ['createTaskRouteRepairOperations', 'TaskRouteRepairOperationsDependencies']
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
    ts.forEachChild(node, visit)
  }
  visit(parse(abs, text))
  return out
}

const takesOld = (abs: string, text: string) =>
  specifiers(abs, text)
    .filter((target) => OLD.some((old) => target === old || target === `${old}.ts`))
    .map((target) => `${slash(relative(BACKEND, abs))} -> ${target}`)

const MOVED_NAMES = new Set(Object.values(MOVED).flat())
/** `export { name } from '…'` and `export * from '…'` of a new file, as `file: name <- target`. */
function reexports(abs: string, text: string): string[] {
  const out: string[] = []
  const newFiles = new Set(Object.keys(MOVED))
  for (const statement of parse(abs, text).statements) {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.moduleSpecifier === undefined ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    )
      continue
    const specifier = statement.moduleSpecifier.text
    const target = specifier.startsWith('.')
      ? slash(relative(SRC, resolve(dirname(abs), specifier)))
      : specifier.startsWith('@/')
        ? specifier.slice(2)
        : specifier
    if (!newFiles.has(target)) continue
    const clause = statement.exportClause
    if (clause === undefined || !ts.isNamedExports(clause)) {
      out.push(`${srcPath(abs)}: * <- ${target}`)
      continue
    }
    for (const element of clause.elements) {
      const name = (element.propertyName ?? element.name).text
      if (MOVED_NAMES.has(name)) out.push(`${srcPath(abs)}: ${name} <- ${target}`)
    }
  }
  return out
}

const FORBIDDEN = (target: string) =>
  /^modules\/[^/]+\/(?:infrastructure|inbound)(?:\/|$)/.test(target) ||
  /(?:^|\/)composition(?:\/|$)|(?:^|\/)composition\.ts$/.test(target) ||
  target === 'db/schema' ||
  target.startsWith('db/schema/') ||
  target === 'drizzle-orm' ||
  target.startsWith('drizzle-orm/') ||
  target === 'platform/persistence/sessionTables' ||
  target === 'platform/events/committed/runtime'
const forbiddenImports = (rel: string, text: string) =>
  specifiers(join(SRC, `${rel}.ts`), text)
    .filter(FORBIDDEN)
    .map((target) => `${rel} -> ${target}`)

/** IO, persistence and process imports, async code and process globals in a file meant to be pure. */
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
        /(?:^|\/)(?:infrastructure|application|composition|inbound)(?:\/|$)|^(?:node:)?(?:fs|fs\/promises|child_process|path|process)$|^(?:drizzle-orm|hono|bun:sqlite|ulid)(?:\/|$)|^@\/(?:db|platform)(?:\/|$)/.test(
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
    // The clock belongs to the use case (automatic repair stamps with its per-call clock): `new Date()` and `Date()`
    // read it as well (implementation gate).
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

function interfaceMembers(rel: string, text: string, name: string): string[] {
  const sf = parse(rel, text)
  const declaration = sf.statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === name,
  )
  if (declaration === undefined) return []
  return declaration.members
    .map((member) => (member.name !== undefined ? member.name.getText(sf) : ''))
    .filter((member) => member !== '')
}

/** The text of the top-level function `name` (its whole declaration), flattened. */
function functionText(rel: string, text: string, name: string): string {
  const sf = parse(rel, text)
  const found = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  return found === undefined ? '' : flat(found.getText(sf))
}

/** The text of the nested function `name` inside the top-level function `outer`, flattened. */
function innerFunctionText(rel: string, text: string, outer: string, name: string): string {
  const sf = parse(rel, text)
  const host = sf.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === outer,
  )
  let found = ''
  const visit = (node: ts.Node) => {
    if (found !== '') return
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = flat(node.getText(sf))
      return
    }
    ts.forEachChild(node, visit)
  }
  if (host?.body !== undefined) ts.forEachChild(host.body, visit)
  return found
}

/** Each marker exactly once in `body`, in this order; findings otherwise. */
function orderFindings(label: string, body: string, markers: readonly string[]): string[] {
  const findings: string[] = []
  const positions = markers.map((marker) => {
    const count = body.split(marker).length - 1
    if (count !== 1) findings.push(`${label}: ${count} × ${marker}`)
    return body.indexOf(marker)
  })
  let previous = -1
  for (let index = 0; index < positions.length; index++) {
    if (positions[index]! < 0) continue
    if (previous >= 0 && positions[index]! < positions[previous]!)
      findings.push(`${label}: ${markers[index]} before ${markers[previous]}`)
    previous = index
  }
  return findings
}

/** `applyRepair`, as it was in `taskRouteRepairOperations.ts` (HEAD 88720c75), with the store calls in place of the SQL. */
const APPLY = [
  'const ctx = await context(input.taskId, input.alertId)',
  "'unknown-repair-option',",
  "'repair-option-rule-mismatch',",
  "'repair-option-not-implemented',",
  "'workgroup-repair-unsupported',",
  'const prepared = await preflight(engine, optionId, ctx)',
  "outcome: 'preflight-stale',",
  // RFC-722: the repair hands its command context to the action (its lifecycle write carries the ids).
  'applied = await applyAction( engine, ctx, optionId, prepared.action, taskErrorMessage, input.context, )',
  "outcome: staleAutomaticTask ? 'preflight-stale' : 'apply-failed',",
  'const auditId = await writeAudit(engine, {',
  'await input.resume(ctx.task.id)',
  'const before = await dependencies.store.openAlerts(ctx.task.id)',
  'await dependencies.store.resolveAlert({',
  'input.onResolved?.(ctx.task.id)',
  'await runLifecycleInvariants({',
  'await runStuckTaskDetector({',
  'const after = await dependencies.store.openAlerts(ctx.task.id)',
]
/** `applyAction`'s two composite writes: the collaboration fact before the node row; the node row before the task. */
const REVIEW_COMPLETE = [
  'await dependencies.review.completeApproved({',
  'const result = await dependencies.persistence.nodeRuns.set({',
]
const NODE_AND_TASK = [
  'const result = await dependencies.persistence.nodeRuns.set({',
  'await setTask(dependencies, {',
]
const RESOLVE = [
  'async resolveAlert({ taskId, alertId, resolvedAt }) {',
  '.update(lifecycleAlerts)',
  '.set({ resolvedAt })',
  '.where(and(eq(lifecycleAlerts.id, alertId), isNull(lifecycleAlerts.resolvedAt)))',
  'taskFactsChangedAfterCommit(db, [taskId])',
]

/** The text from `from` up to (not including) `to`, or '' when `from` is missing. */
function section(text: string, from: string, to: string): string {
  const start = text.indexOf(from)
  if (start < 0) return ''
  const end = text.indexOf(to, start + from.length)
  return text.slice(start, end < 0 ? undefined : end)
}

function applicationOrderFindings(text: string): string[] {
  const apply = innerFunctionText(APPLICATION, text, 'createTaskRepairOperations', 'applyRepair')
  const action = functionText(APPLICATION, text, 'applyAction')
  return [
    ...(apply === '' ? ['applyRepair: missing'] : []),
    ...orderFindings('applyRepair', apply, APPLY),
    ...orderFindings(
      'review-complete',
      section(action, "case 'review-complete': {", "case 'review-unapprove': {"),
      REVIEW_COMPLETE,
    ),
    ...orderFindings(
      'node-and-task-resume',
      section(action, "case 'node-and-task-resume': {", "case 'review-complete': {"),
      NODE_AND_TASK,
    ),
  ]
}

function storeOrderFindings(text: string): string[] {
  const flatText = flat(text)
  const start = flatText.indexOf('async resolveAlert({ taskId, alertId, resolvedAt }) {')
  if (start < 0) return ['resolveAlert: missing']
  const findings = orderFindings('resolveAlert', flatText.slice(start), RESOLVE)
  // Every transaction method of the database session (`platform/persistence/databaseTransaction.ts`) counts.
  const transactions = ['.transaction(', '.serializable(', '.snapshotRead('].reduce(
    (count, method) => count + flatText.split(method).length - 1,
    0,
  )
  if (transactions !== 0) findings.push(`store: ${transactions} transactions`)
  if (flatText.includes('withSerializableTaskExecution'))
    findings.push('store: SERIALIZABLE transaction')
  return findings
}

describe('RFC-675 ① the moved names are declared only in their new files', () => {
  test(
    'every production file: one declaration each, in the new file (homonyms pinned); the retired names nowhere; the old files gone',
    () => {
      const files = walk(SRC).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
      expect(files.length).toBeGreaterThanOrEqual(3000)
      for (const old of OLD) expect([old, existsSync(join(SRC, `${old}.ts`))]).toEqual([old, false])
      const names = Object.values(MOVED).flat()
      const expected = Object.fromEntries(
        Object.entries(MOVED).flatMap(([file, list]) =>
          list.map((name) => [name, [file, ...(HOMONYMS[name] ?? [])].sort()]),
        ),
      )
      expect(declarations(files, names)).toEqual(expected)
      expect(declarations(files, REMOVED)).toEqual(
        Object.fromEntries(REMOVED.map((name) => [name, []])),
      )
    },
    CORPUS_TIMEOUT,
  )

  test('negative control: a copy in another file and a retired name put back are reported', () => {
    const probe = join(SRC, `${TE}infrastructure/probe.ts`)
    const files = [
      { path: join(SRC, `${DOMAIN}.ts`), text: read(DOMAIN) },
      {
        path: probe,
        text: `${read(DOMAIN)}\nexport function createTaskRouteRepairOperations() {}\n`,
      },
    ]
    expect(declarations(files, ['OPTION_DEFINITIONS', 'createTaskRouteRepairOperations'])).toEqual({
      OPTION_DEFINITIONS: [DOMAIN, `${TE}infrastructure/probe`],
      createTaskRouteRepairOperations: [`${TE}infrastructure/probe`],
    })
  })
})

describe('RFC-675 ② nothing takes anything from the old locations', () => {
  test(
    'every production file: no import from the old files; the composition shim is the one re-export of a moved name',
    () => {
      const files = walk(SRC)
      expect(files.length).toBeGreaterThanOrEqual(3000)
      const taken: string[] = []
      const reexported: string[] = []
      for (const path of files) {
        const text = readFileSync(path, 'utf8')
        if (
          text.includes('taskRouteRepairOperations') ||
          text.includes('taskLifecycleAutoRepairCommand')
        )
          taken.push(...takesOld(path, text))
        if (text.includes('export')) reexported.push(...reexports(path, text))
      }
      expect(taken).toEqual([])
      expect(reexported).toEqual([`${SHIM}: createTaskLifecycleAutoRepairCommand <- ${AUTO}`])
    },
    CORPUS_TIMEOUT,
  )

  test('negative control: relative, alias, type-only, re-export and dynamic import of the old files, and a re-export of a moved name, are reported', () => {
    const probe = join(SRC, `${TE}infrastructure/probe.ts`)
    const fixture = [
      "import { createTaskRouteRepairOperations } from './taskRouteRepairOperations'",
      "import type { TaskRepairOperations } from '@/modules/task-execution/infrastructure/taskRouteRepairOperations'",
      "export { OPTION_DEFINITIONS } from '@/modules/task-execution/infrastructure/taskRouteRepairOperations'",
      "const later = () => import('./taskLifecycleAutoRepairCommand')",
      "export { createTaskRepairOperations, type TaskRepairOperations } from '../application/taskRepair'",
      "export * from '../domain/repairOptions'",
      "import { createTaskRepairStore } from './taskRepairStore'",
    ].join('\n')
    const label = slash(relative(BACKEND, probe))
    expect(takesOld(probe, fixture)).toEqual([
      `${label} -> ${OLD[0]}`,
      `${label} -> ${OLD[0]}`,
      `${label} -> ${OLD[0]}`,
      `${label} -> ${OLD[1]}`,
    ])
    expect(reexports(probe, fixture)).toEqual([
      `${TE}infrastructure/probe: createTaskRepairOperations <- ${APPLICATION}`,
      `${TE}infrastructure/probe: TaskRepairOperations <- ${APPLICATION}`,
      `${TE}infrastructure/probe: * <- ${DOMAIN}`,
    ])
  })
})

describe('RFC-675 ③ the application takes ports only; the rules are pure', () => {
  test('the use case, its store port and the automatic loop import no infrastructure, inbound, composition, drizzle, tables or publish runtime', () => {
    for (const rel of [APPLICATION, PORT, AUTO])
      expect([rel, forbiddenImports(rel, read(rel))]).toEqual([rel, []])
    // Positive control: the use case does take the store port, the rules and the write ports.
    expect(specifiers(join(SRC, `${APPLICATION}.ts`), read(APPLICATION))).toEqual(
      expect.arrayContaining([
        `${TE}application/ports/taskRepairStore`,
        `${TE}domain/repairOptions`,
        `${TE}application/ports/taskExecutionPersistence`,
        `${TE}application/ports/collaborationRepair`,
        `${TE}application/ports/collaborationRuntimeMechanics`,
        `${TE}application/recovery/autoRepair`,
        'platform/errors/domainErrors',
      ]),
    )
  })

  test('the use case takes the store, not a database handle', () => {
    const members = interfaceMembers(APPLICATION, read(APPLICATION), 'TaskRepairDependencies')
    expect(members).not.toContain('db')
    expect(members).toEqual(
      expect.arrayContaining(['store', 'persistence', 'clarify', 'review', 'collaborationRuntime']),
    )
  })

  test('the rules are pure (no IO, async, clock, randomness or process globals)', () => {
    expect(impurities(DOMAIN, read(DOMAIN))).toEqual([])
  })

  test('negative control: each forbidden import, a db member and each impurity is reported', () => {
    const fixture = [
      "import { createTaskRepairStore } from '../infrastructure/taskRepairStore'",
      "import type { X } from '@/modules/task-execution/inbound/http/taskRoutes'",
      "import { createTaskLifecycleAutoRepairCommand } from '../composition/taskLifecycleRepair'",
      "import { eq } from 'drizzle-orm'",
      "import { tasks } from '@/db/schema'",
      "import { tablesOf } from '@/platform/persistence/sessionTables'",
      "import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'",
      "const later = () => import('../infrastructure/taskFactChanges')",
      "import type { TaskRepairStore } from './ports/taskRepairStore'",
    ].join('\n')
    expect(forbiddenImports(APPLICATION, fixture)).toEqual([
      `${APPLICATION} -> ${TE}infrastructure/taskRepairStore`,
      `${APPLICATION} -> ${TE}inbound/http/taskRoutes`,
      `${APPLICATION} -> ${TE}composition/taskLifecycleRepair`,
      `${APPLICATION} -> drizzle-orm`,
      `${APPLICATION} -> db/schema`,
      `${APPLICATION} -> platform/persistence/sessionTables`,
      `${APPLICATION} -> platform/events/committed/runtime`,
      `${APPLICATION} -> ${TE}infrastructure/taskFactChanges`,
    ])
    const withDb = read(APPLICATION).replace(
      '  readonly store: TaskRepairStore\n',
      '  readonly store: TaskRepairStore\n  readonly db: unknown\n',
    )
    expect(interfaceMembers(APPLICATION, withDb, 'TaskRepairDependencies')).toContain('db')
    expect(
      impurities(
        DOMAIN,
        `${read(DOMAIN)}\nimport { tablesOf } from '@/platform/persistence/sessionTables'\nimport { ulid } from 'ulid'\nexport async function later() { await Promise.resolve(Date.now()) }\n`,
      ),
    ).toEqual([
      'import @/platform/persistence/sessionTables',
      'import ulid',
      'async',
      'await',
      'Date.now',
    ])
    expect(
      impurities(
        DOMAIN,
        `${read(DOMAIN)}\nexport const clocks = () => [new Date().getTime(), Date(), performance.now(), globalThis.Date, crypto.randomUUID()]\n`,
      ),
    ).toEqual(['new Date', 'Date()', 'performance.now', 'globalThis.Date', 'crypto.randomUUID'])
  })
})

describe('RFC-675 ④ the former order', () => {
  test('applyRepair: context, rule checks, preflight, apply, audit, resume, resolve, notice, re-scan; the composite actions keep their write order', () => {
    expect(applicationOrderFindings(read(APPLICATION))).toEqual([])
  })

  test('the store resolves before it signals the fact sink and runs no transaction', () => {
    expect(storeOrderFindings(read(STORE))).toEqual([])
  })

  test('negative control: a moved notice, an audit after the resume, a swapped composite write, an early fact signal and a transaction are reported', () => {
    const swap = (text: string, from: string, to: string) => {
      expect(text.includes(from), from).toBe(true)
      return text.replace(from, to)
    }
    const app = read(APPLICATION)
    const noticeFirst = swap(
      swap(app, '    input.onResolved?.(ctx.task.id)\n    const onAlert', '    const onAlert'),
      '    const before = await dependencies.store.openAlerts(ctx.task.id)\n',
      '    input.onResolved?.(ctx.task.id)\n    const before = await dependencies.store.openAlerts(ctx.task.id)\n',
    )
    expect(applicationOrderFindings(noticeFirst)).toEqual([
      'applyRepair: input.onResolved?.(ctx.task.id) before await dependencies.store.resolveAlert({',
    ])
    const resumeFirst = swap(
      swap(app, '        await input.resume(ctx.task.id)\n', '        void 0\n'),
      '    const auditId = await writeAudit(engine, {',
      '    await input.resume(ctx.task.id)\n    const auditId = await writeAudit(engine, {',
    )
    expect(applicationOrderFindings(resumeFirst)).toEqual([
      'applyRepair: await input.resume(ctx.task.id) before const auditId = await writeAudit(engine, {',
    ])
    // The node row written before the review facts it completes.
    const reviewCase = app.indexOf("    case 'review-complete': {")
    const setStart = app.indexOf(
      '      const result = await dependencies.persistence.nodeRuns.set({',
      reviewCase,
    )
    const setEnd = app.indexOf('\n      })\n', setStart) + '\n      })\n'.length
    const setBlock = app.slice(setStart, setEnd)
    const setFirst = swap(
      app.slice(0, setStart) + app.slice(setEnd),
      '      const completed = await dependencies.review.completeApproved({',
      `${setBlock}      const completed = await dependencies.review.completeApproved({`,
    )
    expect(applicationOrderFindings(setFirst)).toEqual([
      'review-complete: const result = await dependencies.persistence.nodeRuns.set({ before await dependencies.review.completeApproved({',
    ])
    const store = read(STORE)
    const signalFirst = swap(
      swap(store, '      taskFactsChangedAfterCommit(db, [taskId])\n', ''),
      '      const { lifecycleAlerts } = tablesOf(db)\n      await db\n        .update(lifecycleAlerts)',
      '      const { lifecycleAlerts } = tablesOf(db)\n      taskFactsChangedAfterCommit(db, [taskId])\n      await db\n        .update(lifecycleAlerts)',
    )
    expect(storeOrderFindings(signalFirst)).toEqual([
      'resolveAlert: taskFactsChangedAfterCommit(db, [taskId]) before .where(and(eq(lifecycleAlerts.id, alertId), isNull(lifecycleAlerts.resolvedAt)))',
    ])
    const transaction = swap(
      store,
      '    async writeAudit(input) {\n',
      '    async writeAudit(input) {\n      await databaseSessionFor(db).transaction(async () => undefined)\n',
    )
    expect(storeOrderFindings(transaction)).toEqual(['store: 1 transactions'])
    for (const method of ['serializable', 'snapshotRead'])
      expect(
        storeOrderFindings(
          swap(
            store,
            '    async writeAudit(input) {\n',
            `    async writeAudit(input) {\n      await databaseSessionFor(db).${method}(async () => undefined)\n`,
          ),
        ),
      ).toEqual(['store: 1 transactions'])
  })
})

describe('RFC-675 ⑤ no new table crossing', () => {
  test('the store references only Task Execution’s own tables; the other new files none', () => {
    const store = moduleUnit('task-execution/infrastructure/taskRepairStore.ts')
    expect([...referencedTables(store)].sort()).toEqual([
      'lifecycleAlerts',
      'lifecycleRepairAudit',
      'nodeRuns',
      'tasks',
    ])
    expect(crossings([store])).toEqual([])
    for (const file of [
      'task-execution/application/taskRepair.ts',
      'task-execution/application/ports/taskRepairStore.ts',
      'task-execution/application/recovery/autoRepair.ts',
      'task-execution/domain/repairOptions.ts',
    ])
      expect([file, referencedTables(moduleUnit(file))]).toEqual([file, []])
  })

  test('negative control: a collaboration table read put into the store is a crossing', () => {
    const store = moduleUnit('task-execution/infrastructure/taskRepairStore.ts')
    const probe = sourceUnit(
      store.path,
      `${store.text}\nexport async function probe(db: PersistenceDb) {\n  const { taskCollaborators } = tablesOf(db)\n  return db.select().from(taskCollaborators)\n}\n`,
    )
    expect(crossings([probe])).toEqual([
      'taskCollaborators|task-execution/infrastructure/taskRepairStore.ts',
    ])
  })
})
