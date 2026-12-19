// RFC-677 (RFC-294 S17 batch 12, entry F) — collaboration's autonomous clarify dismissal requeues the parked workgroup
// assignments through task-execution's in-transaction participant.
//
// `collaboration/infrastructure/collaborationWorkgroupClarify.ts` (`dismissOpenClarifyParksForAutonomous`) updated
// `workgroup_assignments` — task-execution's table — itself, inside its own transaction, once per dismissed self-clarify
// round. RFC-677 moves that UPDATE verbatim into task-execution: `createWorkgroupAssignmentRequeueParticipantInTx` in
// `task-execution/infrastructure/humanGateTaskParticipants.ts`, its interface in task-execution's `public/participants`,
// the factory handed out by task-execution's composition and bound by bootstrap into collaboration's
// `TaskExecutionParticipantBindings`. Collaboration keeps the mode, the transition check and the clock, and calls the
// participant on the same transaction handle, per round, after the round's cancel. This guard locks:
// ① the closed crossing: the ledger key is gone and no ledger entry lets collaboration name the table (the rfc317 gate
//    equates the live crossings with the ledger, RFC-661); the changed collaboration files reference no assignment
//    table, the owner file crosses nothing — with a negative control on the changed files alone;
// ② the statement: exactly one `update(workgroupAssignments)` in the owner file, inside the participant, equal to the
//    frozen dfcc4d73 statement with its inputs renamed; the owner factory records no module state (RFC-673 census);
// ③ the wiring: the interface is declared once (branded, one method), task-execution's composition hands out the
//    factory and no public file does, collaboration takes only the type, bootstrap and the test bindings bind it at the
//    anchored places (compile time and source);
// ④ the order: per round, node-run cancel → round cancel → requeue, all on the transaction callback's handle, the clock
//    read at the call, the frames published after the transaction (RFC-684: the dismissal is collaboration's application
//    use case over the round store's transaction-scoped session — the callback's steps are session members in
//    `application/clarify/workgroupClarify.ts`, each member builds its participant on the transaction in
//    `infrastructure/clarify/roundStore.ts`);
// ⑤ behaviour on both providers: the participant runs the same SQL with the same values and changes the same rows as the
//    frozen statement; the dismissal's rows, result, frames and statement order; `updated_at` is the call's clock; an
//    enclosing transaction's rollback takes the requeue with it.
// Every source judgement has a negative control on altered text.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { and, eq, inArray } from 'drizzle-orm'
import {
  buildBatchShardKey,
  type TaskWsMessage,
  type WorkgroupAssignmentStatus,
} from '@agent-workflow/shared'
import { sourceUnit } from './architecture/census'
import { mutableSingletons } from './architecture/architectureReport'
import {
  crossingKey as key,
  crossingsIn as crossings,
  moduleUnit,
  MODULE_LEDGER_KEYS as ledgerKeys,
  MODULES,
  referencedTables,
} from './helpers/closedTableCrossings'
import moduleDebt from './fixtures/rfc395-module-table-ownership-debt.json'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import { withTargetMintIdentity } from './helpers/rfc395Mint'
import { insertClarifyRoundRaw } from './clarify-fixtures'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
import { captureTaskFrames, testTaskRealtimeTopic } from './helpers/realtimeTopics'
import { createWorkgroupAssignmentRequeueParticipantInTx } from '@/modules/task-execution/composition'
import type { WorkgroupAssignmentRequeueParticipantInTx } from '@/modules/task-execution/public/participants'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type { composeTaskExecutionParticipantBindings } from '@/bootstrap/crossContextClosure'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { mintNodeRun } from '@/modules/task-execution/infrastructure/legacyNodeRunMint'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

/** RFC-683: typed — the cleared module ledger's empty JSON array would infer `never[]`. */
const MODULE_DEBT: readonly Readonly<{
  table: string
  owner: string
  module: string
  file: string
  removeWhen: string
}>[] = moduleDebt.entries

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
// RFC-684: the dismissal moved to collaboration's application (`CONSUMER`), its statements to the round store (`STORE`).
const CONSUMER = 'collaboration/application/clarify/workgroupClarify.ts'
const STORE = 'collaboration/infrastructure/clarify/roundStore.ts'
const BINDINGS = 'collaboration/infrastructure/taskExecutionParticipantBindings.ts'
const OWNER = 'task-execution/infrastructure/humanGateTaskParticipants.ts'
const PUBLIC_PARTICIPANTS = 'task-execution/public/participants.ts'
const TE_COMPOSITION = 'task-execution/composition.ts'
const CLOSURE = 'bootstrap/crossContextClosure.ts'
const HELPER = 'packages/backend/tests/helpers/taskExecutionParticipantBindings.ts'
const TE_PUBLIC = ['commands', 'events', 'participants', 'queries', 'types'] as const
/** The cleared ledger key (RFC-654 appendix A, row F: HEAD dfcc4d73's consumer file, deleted by RFC-684). */
const CLEARED = {
  table: 'workgroupAssignments',
  file: 'collaboration/infrastructure/collaborationWorkgroupClarify.ts',
}
const FACTORY = 'createWorkgroupAssignmentRequeueParticipantInTx'
const ASSIGNMENT_TABLES = ['workgroupAssignments', 'workgroupMessages', 'workgroupMemberCursors']
const T = 1_788_200_000_000

const read = (rel: string) => readFileSync(resolve(REPO_ROOT, SRC, rel), 'utf8')
const readRepo = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), 'utf8')
const compact = (text: string) => text.replace(/\s+/g, '')
const parse = (path: string, text: string) => sourceUnit(path, text).source
const calleeName = (node: ts.CallExpression): string =>
  ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : ''
function each(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, (child) => each(child, visit))
}
/** The outermost call of the member chain a call belongs to (`tx.update(t).set(…).where(…).returning(…)`). */
function chainOf(node: ts.CallExpression): ts.CallExpression {
  let top = node
  while (
    ts.isPropertyAccessExpression(top.parent) &&
    ts.isCallExpression(top.parent.parent) &&
    top.parent.parent.expression === top.parent
  )
    top = top.parent.parent
  return top
}
function enclosingFunctionName(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isFunctionDeclaration(at) && at.name !== undefined) return at.name.text
  return ''
}

/**
 * ② Every `update(<assignment table>)` statement in a file: its enclosing function and its compacted chain text.
 * (Comments do not count: the AST holds code only.)
 */
export function assignmentUpdates(path: string, text: string): string[] {
  const out: string[] = []
  each(parse(path, text), (node) => {
    if (
      ts.isCallExpression(node) &&
      calleeName(node) === 'update' &&
      node.arguments[0] !== undefined &&
      ASSIGNMENT_TABLES.includes(node.arguments[0].getText())
    ) {
      out.push(`${enclosingFunctionName(node)}: ${compact(chainOf(node).getText())}`)
    }
  })
  return out
}
/** The frozen dfcc4d73 statement (`collaborationWorkgroupClarify.ts:173-188`) with its inputs renamed. */
const FROZEN_STATEMENT = `requeueAwaitingHumanAssignments: ${compact(`tx
  .update(workgroupAssignments)
  .set({
    status: input.to,
    nodeRunId: null,
    ...(input.clearAssignee ? { assigneeMemberId: null } : {}),
    updatedAt: input.updatedAt,
  })
  .where(
    and(
      inArray(workgroupAssignments.id, [...input.assignmentIds]),
      eq(workgroupAssignments.taskId, input.taskId),
      eq(workgroupAssignments.status, 'awaiting_human'),
    ),
  )
  .returning({ id: workgroupAssignments.id })`)}`

/**
 * ④ The dismissal's per-round steps (RFC-684: the session members the use case calls in the runner's callback), in source
 * order, each with the receiver it is called on, plus where the clock is read and whether the frames are broadcast inside
 * the transaction callback. `null` when the shape is not found.
 */
export function dismissalShape(path: string, text: string) {
  const source = parse(path, text)
  let fn: ts.FunctionDeclaration | undefined
  each(source, (node) => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name?.text === 'dismissOpenClarifyParksForAutonomous'
    )
      fn = node
  })
  if (fn?.body === undefined) return null
  let callback: ts.ArrowFunction | ts.FunctionExpression | undefined
  each(fn.body, (node) => {
    if (
      callback === undefined &&
      ts.isCallExpression(node) &&
      calleeName(node) === 'dismissal' &&
      node.arguments[0] !== undefined &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
    )
      callback = node.arguments[0]
  })
  const handle = callback?.parameters[0]?.name.getText()
  let loop: ts.ForOfStatement | undefined
  if (callback !== undefined)
    each(callback, (node) => {
      if (loop === undefined && ts.isForOfStatement(node)) loop = node
    })
  if (callback === undefined || handle === undefined || loop === undefined) return null
  const receiver = (call: ts.CallExpression): string =>
    ts.isPropertyAccessExpression(call.expression) ? call.expression.expression.getText() : ''
  const steps: string[] = []
  let clock = ''
  each(loop.statement, (node) => {
    if (!ts.isCallExpression(node)) return
    const method = calleeName(node)
    if (method === 'setNodeRunStatus') steps.push(`node-run-cancel:${receiver(node)}`)
    if (method === 'cancelRound') steps.push(`round-cancel:${receiver(node)}`)
    if (method === 'requeueAssignments') {
      steps.push(`requeue:${receiver(node)}`)
      const argument = node.arguments[0]
      if (argument !== undefined && ts.isObjectLiteralExpression(argument))
        for (const property of argument.properties)
          if (ts.isPropertyAssignment(property) && property.name.getText() === 'updatedAt')
            clock = property.initializer.getText()
    }
  })
  let publishesInside = 0
  let publishesAfter = 0
  const inCallback = (node: ts.Node) => node.pos >= callback!.pos && node.end <= callback!.end
  each(fn.body, (node) => {
    if (ts.isCallExpression(node) && calleeName(node) === 'broadcast') {
      if (inCallback(node)) publishesInside++
      else if (node.pos > callback!.end) publishesAfter++
    }
  })
  return { handle, steps, clock, publishesInside, publishesAfter }
}

/**
 * ④ RFC-684: the handle each dismissal session member gives task-execution's participant (or the answer write port's
 * transition), and the handle the runner opens the session on. `null` when the session factory is not found.
 */
export function dismissalSessionHandles(path: string, text: string) {
  const source = parse(path, text)
  let factory: ts.FunctionDeclaration | undefined
  let runner = null as string | null
  each(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'createAutonomousDismissalSession')
      factory = node
    if (
      ts.isCallExpression(node) &&
      calleeName(node) === 'createAutonomousDismissalSession' &&
      node.arguments[1] !== undefined
    )
      runner = node.arguments[1].getText()
  })
  if (factory?.body === undefined) return null
  const members: Record<string, string> = {}
  each(factory.body, (node) => {
    if (!ts.isMethodDeclaration(node) || node.body === undefined) return
    const member = node.name.getText()
    each(node.body, (inner) => {
      if (!ts.isCallExpression(inner)) return
      const name = calleeName(inner)
      if (
        name === 'createHumanGateNodeRunStateParticipantInTx' ||
        name === FACTORY ||
        name === 'createNodeRunQueries'
      )
        members[member] = inner.arguments[0]?.getText() ?? ''
      if (name === 'transition') members[member] = inner.arguments.at(-1)?.getText() ?? ''
    })
  })
  return { members, runner }
}

/** ③ Shorthand members of the object a named function returns (`composeTaskExecutionParticipantBindings`). */
export function handedMembers(path: string, text: string, fnName: string): string[] {
  const out: string[] = []
  each(parse(path, text), (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName)
      each(node, (inner) => {
        if (ts.isShorthandPropertyAssignment(inner)) out.push(inner.name.text)
      })
  })
  return out
}
/** ③ Names a file imports (or re-exports) from a module specifier, by its local spelling. */
export function namesFrom(path: string, text: string, specifier: string): string[] {
  const out: string[] = []
  for (const statement of parse(path, text).statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === specifier
    ) {
      const clause = ts.isImportDeclaration(statement)
        ? statement.importClause?.namedBindings
        : statement.exportClause
      if (clause !== undefined && (ts.isNamedImports(clause) || ts.isNamedExports(clause)))
        for (const element of clause.elements)
          out.push(
            `${element.isTypeOnly || (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly === true) ? 'type ' : ''}${(element.propertyName ?? element.name).text}`,
          )
    }
  }
  return out
}
/** ③ Exported value names of a file (declarations and re-exports). */
export function exportedValues(path: string, text: string): string[] {
  const out: string[] = []
  for (const statement of parse(path, text).statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    if (exported && ts.isFunctionDeclaration(statement) && statement.name !== undefined)
      out.push(statement.name.text)
    if (exported && ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        out.push(declaration.name.getText())
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements)
        if (!element.isTypeOnly) out.push(element.name.text)
  }
  return out
}
/** ③ The members of a named interface: `name: type` (property signatures) or `name()` (methods), brands as `[brand]`. */
export function interfaceShape(path: string, text: string, name: string): string[] | null {
  const declaration = parse(path, text).statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === name,
  )
  if (declaration === undefined) return null
  return declaration.members.map((member) =>
    ts.isMethodSignature(member)
      ? `${member.name.getText()}()`
      : ts.isPropertySignature(member) && ts.isComputedPropertyName(member.name)
        ? `[brand]${member.modifiers?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword) === true ? ' readonly' : ''}`
        : `${member.name?.getText() ?? ''}: ${compact(
            ts.isPropertySignature(member) ? (member.type?.getText() ?? '') : '',
          )}`,
  )
}

// ③ Compile time (effective under `bun run typecheck`): the owner's factory is the binding member, bootstrap's composer
// returns the full bindings, and the member takes a transaction and gives the branded participant.
const factoryIsTheBinding =
  createWorkgroupAssignmentRequeueParticipantInTx satisfies TaskExecutionParticipantBindings['createWorkgroupAssignmentRequeueParticipantInTx']
const bootstrapBindsIt = (bindings: ReturnType<typeof composeTaskExecutionParticipantBindings>) =>
  bindings satisfies TaskExecutionParticipantBindings
const memberShape = (
  member: TaskExecutionParticipantBindings['createWorkgroupAssignmentRequeueParticipantInTx'],
  tx: PersistenceTx,
): WorkgroupAssignmentRequeueParticipantInTx => member(tx)

describe('RFC-677 ① the batch 12 entry F crossing stays closed', () => {
  // RFC-661: the rfc317 gate equates the live crossings with the ledger, so no ledger entry for collaboration and an
  // assignment table means no collaboration file references one.
  test('the key is gone; no entry lets collaboration name an assignment table', () => {
    expect(ledgerKeys.has(key(CLEARED))).toBe(false)
    expect(
      MODULE_DEBT.filter(
        (entry) => entry.module === 'collaboration' && ASSIGNMENT_TABLES.includes(entry.table),
      ),
    ).toEqual([])
    for (const file of [CONSUMER, STORE, BINDINGS]) {
      const unit = moduleUnit(file)
      expect([file, referencedTables(unit).filter((t) => ASSIGNMENT_TABLES.includes(t))]).toEqual([
        file,
        [],
      ])
      expect([file, crossings([unit])]).toEqual([file, []])
    }
    // Positive control: the owner file runs the statement on its own table and crosses nothing.
    const owner = moduleUnit(OWNER)
    expect(referencedTables(owner)).toContain('workgroupAssignments')
    expect(crossings([owner])).toEqual([])
  })

  test('negative control on the changed files: the statement put back, the owner copied into collaboration', () => {
    const store = moduleUnit(STORE)
    const probes = [
      // HEAD's own shape: the table taken from the session tables (RFC-684: in the round store, where the statements are).
      sourceUnit(
        store.path,
        `${store.text}\nexport const rfc677Probe = (tx: never) => tablesOf(tx).workgroupAssignments`,
      ),
      // SQL text.
      sourceUnit(
        `${MODULES}${BINDINGS}`,
        `${moduleUnit(BINDINGS).text}\nexport const rfc677Sql = 'update workgroup_assignments set status = ?'`,
      ),
      // The owner's participant copied verbatim into collaboration.
      sourceUnit(`${MODULES}collaboration/infrastructure/rfc677Copy.ts`, moduleUnit(OWNER).text),
    ]
    const reported = new Set(crossings(probes))
    const expected = [
      key({ table: 'workgroupAssignments', file: STORE }),
      key({ table: 'workgroupAssignments', file: BINDINGS }),
      'workgroupAssignments|collaboration/infrastructure/rfc677Copy.ts',
    ]
    expect(expected.filter((pair) => !reported.has(pair))).toEqual([])
    expect(expected.filter((pair) => ledgerKeys.has(pair))).toEqual([])
  })
})

describe('RFC-677 ② the statement lives in the participant only', () => {
  test('one assignment UPDATE in the owner file, the frozen statement; none in the changed collaboration files', () => {
    expect(assignmentUpdates(OWNER, read(`modules/${OWNER}`))).toEqual([FROZEN_STATEMENT])
    for (const file of [CONSUMER, STORE, BINDINGS])
      expect([file, assignmentUpdates(file, read(`modules/${file}`))]).toEqual([file, []])
  })

  test('the owner factory records no module state (RFC-673 census of the owner file: no factory entry, its registry still listed)', () => {
    const sites = mutableSingletons([moduleUnit(OWNER)]).map((site) => site.symbol)
    expect(sites).not.toContain(FACTORY)
    expect(sites).toContain('transactions')
  })

  test('negative controls: an altered statement, a second copy, a registry write', () => {
    const owner = read(`modules/${OWNER}`)
    const reordered = owner.replace(
      /inArray\(workgroupAssignments\.id, \[\.\.\.input\.assignmentIds\]\),\n(\s+)eq\(workgroupAssignments\.taskId, input\.taskId\),/,
      'eq(workgroupAssignments.taskId, input.taskId),\n$1inArray(workgroupAssignments.id, [...input.assignmentIds]),',
    )
    expect(reordered).not.toBe(owner)
    expect(assignmentUpdates(OWNER, reordered)).not.toEqual([FROZEN_STATEMENT])
    const unguarded = owner.replace(", 'awaiting_human'),", ", 'awaiting_human') ?? true,")
    expect(assignmentUpdates(OWNER, unguarded)).not.toEqual([FROZEN_STATEMENT])
    expect(
      assignmentUpdates(
        CONSUMER,
        "async function x(tx: never) { await tx.update(workgroupAssignments).set({ status: 'open' }) }",
      ),
    ).toEqual(["x: tx.update(workgroupAssignments).set({status:'open'})"])
    const registry = owner.replace(
      'return Object.freeze({\n    requeueAwaitingHuman:',
      'const participant = Object.freeze({\n    requeueAwaitingHuman:',
    )
    const registering = registry.replace(
      '  }) as WorkgroupAssignmentRequeueParticipantInTx\n}',
      '  }) as WorkgroupAssignmentRequeueParticipantInTx\n  transactions.set(participant, tx)\n  return participant\n}',
    )
    expect(registering).not.toBe(owner)
    expect(
      mutableSingletons([sourceUnit(`${MODULES}${OWNER}`, registering)]).map((s) => s.symbol),
    ).toContain(FACTORY)
  })
})

describe('RFC-677 ③ wiring', () => {
  test('compile-time anchors hold', () => {
    expect(typeof factoryIsTheBinding).toBe('function')
    expect(typeof bootstrapBindsIt).toBe('function')
    expect(typeof memberShape).toBe('function')
  })

  test('the interface is declared once, branded, with one method; the request lives with its siblings', () => {
    expect(
      interfaceShape(
        PUBLIC_PARTICIPANTS,
        read(`modules/${PUBLIC_PARTICIPANTS}`),
        'WorkgroupAssignmentRequeueParticipantInTx',
      ),
    ).toEqual(['[brand] readonly', 'requeueAwaitingHuman()'])
    for (const entry of TE_PUBLIC.filter((name) => name !== 'participants'))
      expect([
        entry,
        interfaceShape(
          entry,
          read(`modules/task-execution/public/${entry}.ts`),
          'WorkgroupAssignmentRequeueParticipantInTx',
        ),
      ]).toEqual([entry, null])
    expect(
      interfaceShape(
        'ports',
        read('modules/task-execution/application/ports/humanGateTaskParticipants.ts'),
        'WorkgroupAssignmentRequeueRequest',
      ),
    ).toEqual([
      'taskId: string',
      'assignmentIds: readonlystring[]',
      'to: WorkgroupAssignmentStatus',
      'clearAssignee: boolean',
      'updatedAt: number',
    ])
  })

  test('composition hands the factory out; no public file does; collaboration takes the type only', () => {
    expect(
      namesFrom(
        TE_COMPOSITION,
        read(`modules/${TE_COMPOSITION}`),
        './infrastructure/humanGateTaskParticipants',
      ),
    ).toContain(FACTORY)
    for (const entry of TE_PUBLIC)
      expect([
        entry,
        exportedValues(entry, read(`modules/task-execution/public/${entry}.ts`)).includes(FACTORY),
      ]).toEqual([entry, false])
    expect(
      namesFrom(
        BINDINGS,
        read(`modules/${BINDINGS}`),
        '@/modules/task-execution/public/participants',
      ),
    ).toContain('type WorkgroupAssignmentRequeueParticipantInTx')
    expect(
      interfaceShape(BINDINGS, read(`modules/${BINDINGS}`), 'TaskExecutionParticipantBindings'),
    ).toContain(`${FACTORY}: (tx:PersistenceTx,)=>WorkgroupAssignmentRequeueParticipantInTx`)
    for (const file of [CONSUMER, STORE, BINDINGS])
      expect([
        file,
        namesFrom(file, read(`modules/${file}`), '@/modules/task-execution/composition'),
      ]).toEqual([file, []])
  })

  test('bootstrap and the test bindings bind it at the anchored places', () => {
    const closure = read(CLOSURE)
    expect(namesFrom(CLOSURE, closure, '@/modules/task-execution/composition')).toContain(FACTORY)
    expect(handedMembers(CLOSURE, closure, 'composeTaskExecutionParticipantBindings')).toContain(
      FACTORY,
    )
    const helper = readRepo(HELPER)
    expect(namesFrom(HELPER, helper, '@/modules/task-execution/composition')).toContain(FACTORY)
    expect(compact(helper)).toContain(`${FACTORY},`)
  })

  test('negative controls: a composer that forgot it, a public re-export, a value import in collaboration', () => {
    const closure = read(CLOSURE)
    const forgot = closure.replace(
      // RFC-725: the rollback factory and the review rollback are bound to the session's workspace git operations.
      /\n\s+createWorkgroupAssignmentRequeueParticipantInTx,\n(\s+createNodeRunWorkspaceRollback: \(db: PersistenceDb\) =>)/,
      '\n$1',
    )
    expect(forgot).not.toBe(closure)
    expect(handedMembers(CLOSURE, forgot, 'composeTaskExecutionParticipantBindings')).not.toContain(
      FACTORY,
    )
    expect(
      exportedValues(
        'participants',
        "export { createWorkgroupAssignmentRequeueParticipantInTx } from '../infrastructure/humanGateTaskParticipants'",
      ),
    ).toEqual([FACTORY])
    expect(
      namesFrom(
        CONSUMER,
        "import { createWorkgroupAssignmentRequeueParticipantInTx } from '@/modules/task-execution/composition'",
        '@/modules/task-execution/composition',
      ),
    ).toEqual([FACTORY])
  })
})

describe('RFC-677 ④ per-round order, one handle, the clock at the call, frames after commit', () => {
  test('node-run cancel → round cancel → requeue, on the transaction callback handle', () => {
    expect(dismissalShape(CONSUMER, read(`modules/${CONSUMER}`))).toEqual({
      handle: 'session',
      steps: ['node-run-cancel:session', 'round-cancel:session', 'requeue:session'],
      clock: 'Date.now()',
      publishesInside: 0,
      publishesAfter: 2,
    })
    // RFC-684: each member builds its participant (or runs the transition) on the transaction the runner opened.
    expect(dismissalSessionHandles(STORE, read(`modules/${STORE}`))).toEqual({
      members: {
        parkRunStatus: 'tx',
        setNodeRunStatus: 'tx',
        cancelRound: 'tx',
        requeueAssignments: 'tx',
      },
      runner: 'tx',
    })
  })

  test('negative controls: requeue moved first, the root handle, a stale clock, a frame inside the transaction', () => {
    const text = read(`modules/${CONSUMER}`)
    const requeueAt = text.indexOf('      // RFC-677: task-execution owns the assignments')
    const requeueEnd = text.indexOf('      for (const id of requeued)', requeueAt)
    const roundAt = text.indexOf('      await session.cancelRound(round.id)')
    expect([requeueAt, requeueEnd, roundAt].every((at) => at > 0)).toBe(true)
    const block = text.slice(requeueAt, requeueEnd)
    const moved = text.slice(0, roundAt) + block + text.slice(roundAt).replace(block, '')
    expect(dismissalShape(CONSUMER, moved)?.steps).toEqual([
      'node-run-cancel:session',
      'requeue:session',
      'round-cancel:session',
    ])
    const store = read(`modules/${STORE}`)
    const rootHandle = store.replace(`.${FACTORY}(tx)`, `.${FACTORY}(db as never)`)
    expect(rootHandle).not.toBe(store)
    expect(dismissalSessionHandles(STORE, rootHandle)?.members['requeueAssignments']).toBe(
      'db as never',
    )
    const stale = text.replace('updatedAt: Date.now(),', 'updatedAt: input.startedAt,')
    expect(dismissalShape(CONSUMER, stale)?.clock).toBe('input.startedAt')
    const inside = text.replace(
      '      for (const id of requeued) requeuedAssignments.push({ id, to })',
      "      for (const id of requeued) requeuedAssignments.push({ id, to })\n      dependencies.broadcast(input.taskId, { id: -1, type: 'wg.assignment.updated', assignmentId: 'x', status: to })",
    )
    expect(dismissalShape(CONSUMER, inside)?.publishesInside).toBe(1)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑤ behaviour on both providers
// ---------------------------------------------------------------------------------------------------------------------

/** The removed statement, frozen at dfcc4d73 (`collaborationWorkgroupClarify.ts:173-188`), with its inputs as parameters. */
async function headRequeue(
  tx: PersistenceTx,
  input: {
    readonly taskId: string
    readonly assignmentIds: string[]
    readonly to: WorkgroupAssignmentStatus
    readonly resolvedMode: string
    readonly now: number
  },
) {
  const { workgroupAssignments } = tablesOf(tx)
  return tx
    .update(workgroupAssignments)
    .set({
      status: input.to,
      nodeRunId: null,
      ...(input.resolvedMode === 'free_collab' ? { assigneeMemberId: null } : {}),
      updatedAt: input.now,
    })
    .where(
      and(
        inArray(workgroupAssignments.id, input.assignmentIds),
        eq(workgroupAssignments.taskId, input.taskId),
        eq(workgroupAssignments.status, 'awaiting_human'),
      ),
    )
    .returning({ id: workgroupAssignments.id })
}

async function seedTask(db: PersistenceDb, id: string, config: unknown): Promise<void> {
  await workflowFixture(db, { id: `wf-${id}`, name: `wf-${id}`, definition: '{}', builtin: true })
  await taskFixture(db, {
    id,
    name: id,
    workflowId: `wf-${id}`,
    workflowSnapshot: '{}',
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read-wt',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'awaiting_human',
    inputs: '{}',
    startedAt: T,
    workgroupId: 'wg-rfc677',
    workgroupConfigJson: JSON.stringify(config),
  })
}

async function seedAssignment(
  db: PersistenceDb,
  taskId: string,
  id: string,
  status: WorkgroupAssignmentStatus,
  assignee: string | null,
  nodeRunId: string | null = null,
): Promise<void> {
  const { workgroupAssignments } = tablesOf(db)
  await insertOne(db, workgroupAssignments, {
    id,
    taskId,
    round: 1,
    source: 'leader',
    assigneeMemberId: assignee,
    title: `card-${id}`,
    briefMd: 'ask first',
    status,
    nodeRunId,
    createdAt: T,
    updatedAt: T,
  })
}

/** A parked `__wg_clarify__` run with its open self round (the RFC-181 / RFC-669 fixture shape). */
async function seedPark(
  db: PersistenceDb,
  taskId: string,
  roundId: string,
  shard: string | null,
  runStatus: 'awaiting_human' | 'running' = 'awaiting_human',
): Promise<string> {
  const runId = await mintNodeRun(
    db,
    withTargetMintIdentity({
      role: 'synthetic',
      syntheticKind: 'workgroup-host',
      taskId,
      nodeId: '__wg_clarify__',
      status: runStatus,
      cause: 'clarify-park',
      overrides: { identity: { shardKey: shard, startedAt: T } },
    }),
  )
  await insertClarifyRoundRaw(db, {
    id: roundId,
    taskId,
    kind: 'self',
    askingNodeId: '__wg_member__',
    askingNodeRunId: runId,
    askingShardKey: shard,
    intermediaryNodeId: '__wg_clarify__',
    intermediaryNodeRunId: runId,
    loopIter: 0,
    iteration: 0,
    questions: JSON.stringify([{ id: 'q1', question: 'which?' }]),
    status: 'awaiting_human',
    createdAt: T,
  })
  return runId
}

async function assignments(db: PersistenceDb, taskIds: readonly string[]) {
  const { workgroupAssignments } = tablesOf(db)
  const rows = await db
    .select()
    .from(workgroupAssignments)
    .where(inArray(workgroupAssignments.taskId, [...taskIds]))
  return rows
    .map((row) => ({ ...row, createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt) }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

function mechanics(
  db: PersistenceDb,
  topic = testTaskRealtimeTopic(),
  participants: TaskExecutionParticipantBindings = taskExecutionParticipants,
) {
  return createCollaborationRuntimeMechanics(db, {
    portArtifactReaderFor: (appHome: string) =>
      composePortArtifactOperations(createFilePortArtifactContent(appHome)),
    taskExecutionParticipants: participants,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    ...epoch2RuntimeTestPorts(db),
    taskLock: o2Ports(db).taskLock,
    upstreamAgents: o2Ports(db).upstreamAgents,
    realtime: topic,
  })
}

/** Every statement one run dispatched on a database (SQL text and bound values, in order). */
async function dispatchedDuring(harness: ProviderDatabaseHarness, run: () => Promise<unknown>) {
  const recording = harness.recordStatements()
  try {
    await run()
  } finally {
    recording.stop()
  }
  return recording.dispatched
}

describeEachProvider(
  'RFC-677 ⑤ the participant runs the frozen statement',
  (harness) => {
    async function seedOracle(db: PersistenceDb) {
      await seedTask(db, 'oracle', { mode: 'free_collab', members: [] })
      await seedTask(db, 'oracle-other', { mode: 'free_collab', members: [] })
      await seedAssignment(db, 'oracle', 'a', 'awaiting_human', 'm-a', 'run-a')
      await seedAssignment(db, 'oracle', 'b', 'awaiting_human', 'm-b')
      await seedAssignment(db, 'oracle', 'c', 'running', 'm-c', 'run-c')
      await seedAssignment(db, 'oracle-other', 'd', 'awaiting_human', 'm-d')
    }
    for (const [label, to, mode, ids] of [
      ['leader_worker', 'dispatched', 'leader_worker', ['a']],
      ['free_collab, mixed ids', 'open', 'free_collab', ['b', 'a', 'c', 'd', 'missing']],
      ['no ids', 'dispatched', 'leader_worker', []],
    ] as const) {
      test(`same SQL and values, same RETURNING, same rows: ${label}`, async () => {
        const mine = harness.database(0)
        const head = harness.database(1)
        await seedOracle(mine.db)
        await seedOracle(head.db)
        let returned: readonly string[] = []
        let expected: readonly string[] = []
        const minePlan = await dispatchedDuring(mine, () =>
          databaseSessionFor(mine.db).transaction(async (tx) => {
            returned = await createWorkgroupAssignmentRequeueParticipantInTx(
              tx,
            ).requeueAwaitingHuman({
              taskId: 'oracle',
              assignmentIds: ids,
              to,
              clearAssignee: mode === 'free_collab',
              updatedAt: T + 7,
            })
          }),
        )
        const headPlan = await dispatchedDuring(head, () =>
          databaseSessionFor(head.db).transaction(async (tx) => {
            expected = (
              await headRequeue(tx, {
                taskId: 'oracle',
                assignmentIds: [...ids],
                to,
                resolvedMode: mode,
                now: T + 7,
              })
            ).map((row) => row.id)
          }),
        )
        expect(minePlan).toEqual(headPlan)
        expect(returned).toEqual(expected)
        expect(await assignments(mine.db, ['oracle', 'oracle-other'])).toEqual(
          await assignments(head.db, ['oracle', 'oracle-other']),
        )
      })
    }
  },
  { databaseCount: 2 },
)

describeEachProvider('RFC-677 ⑤ the autonomous dismissal', (harness) => {
  test('lw: card dispatched with its assignee, the clock of the call; frames after commit, HEAD-identical', async () => {
    const db = harness.db
    await seedTask(db, 'lw', { members: [{ memberType: 'agent' }] })
    await seedAssignment(db, 'lw', 'asg-lw', 'awaiting_human', 'm-coder', 'run-old')
    await seedAssignment(db, 'lw', 'asg-done', 'done', 'm-coder')
    const run = await seedPark(db, 'lw', 'round-lw', 'asg-lw')
    const topic = testTaskRealtimeTopic()
    const frames = captureTaskFrames(topic, 'lw')
    const before = Date.now()
    let result: unknown
    const plan = await dispatchedDuring(harness, async () => {
      result = await mechanics(db, topic).dismissOpenClarifyParksForAutonomous({
        taskId: 'lw',
        mode: 'leader_worker',
      })
    })
    const after = Date.now()
    frames.stop()
    expect(result).toEqual({
      dismissedSessions: 1,
      canceledParkRuns: [{ nodeRunId: run, nodeId: '__wg_clarify__' }],
      requeuedAssignments: [{ id: 'asg-lw', to: 'dispatched' }],
    })
    expect(frames.messages.map((m: TaskWsMessage) => JSON.stringify(m))).toEqual([
      `{"id":-1,"type":"node.status","nodeRunId":"${run}","nodeId":"__wg_clarify__","status":"canceled"}`,
      '{"id":-1,"type":"wg.assignment.updated","assignmentId":"asg-lw","status":"dispatched"}',
    ])
    const rows = await assignments(db, ['lw'])
    expect(
      rows.map(({ id, status, assigneeMemberId, nodeRunId }) => ({
        id,
        status,
        assigneeMemberId,
        nodeRunId,
      })),
    ).toEqual([
      { id: 'asg-done', status: 'done', assigneeMemberId: 'm-coder', nodeRunId: null },
      { id: 'asg-lw', status: 'dispatched', assigneeMemberId: 'm-coder', nodeRunId: null },
    ])
    expect(rows[0]!.updatedAt).toBe(T)
    expect(rows[1]!.updatedAt).toBeGreaterThanOrEqual(before)
    expect(rows[1]!.updatedAt).toBeLessThanOrEqual(after)
    // One transaction; per round node run → round → assignments.
    const order = plan
      .map((statement) => statement.sql.toLowerCase())
      .filter((sql) => /^(begin|commit|rollback|update)/.test(sql))
      .map((sql) =>
        sql.startsWith('update')
          ? /update\s+(?:"\w+"\.)?"(\w+)"/.exec(sql)![1]!
          : sql.split(' ')[0]!,
      )
    expect(order).toEqual([
      'begin',
      'node_runs',
      'clarify_rounds',
      'workgroup_assignments',
      'commit',
    ])
  })

  test('an open round whose park run already left awaiting_human: the round is canceled, the card still requeued (bootstrap bindings)', async () => {
    // Implementation gate: the node run is canceled only while it is still parked; the round cancel and the requeue run
    // either way. A dismissal that skipped the requeue here (the card stuck in awaiting_human, no frame) stayed green in
    // every test. This case also runs through the bindings bootstrap composes (`composeTaskExecutionParticipantBindings`
    // via `o2Ports`), so a production composer that binds something else is caught at run time, not only by text.
    const db = harness.db
    await seedTask(db, 'np', { members: [{ memberType: 'agent' }] })
    await seedAssignment(db, 'np', 'asg-np', 'awaiting_human', 'm-coder', 'run-old')
    // The run already left the park: it resumed (minted running through the fixture adapter, so no direct write — RFC-395
    // II-a A1 boundary); the dismissal leaves it alone, cancels the round and still requeues the card.
    const run = await seedPark(db, 'np', 'round-np', 'asg-np', 'running')
    const { nodeRuns, clarifyRounds } = tablesOf(db)
    const topic = testTaskRealtimeTopic()
    const frames = captureTaskFrames(topic, 'np')
    const result = await mechanics(
      db,
      topic,
      o2Ports(db).taskExecutionParticipants,
    ).dismissOpenClarifyParksForAutonomous({ taskId: 'np', mode: 'leader_worker' })
    frames.stop()
    expect(result).toEqual({
      dismissedSessions: 1,
      canceledParkRuns: [],
      requeuedAssignments: [{ id: 'asg-np', to: 'dispatched' }],
    })
    expect(frames.messages.map((m: TaskWsMessage) => JSON.stringify(m))).toEqual([
      '{"id":-1,"type":"wg.assignment.updated","assignmentId":"asg-np","status":"dispatched"}',
    ])
    expect(
      (await assignments(db, ['np'])).map(({ id, status, assigneeMemberId, nodeRunId }) => ({
        id,
        status,
        assigneeMemberId,
        nodeRunId,
      })),
    ).toEqual([
      { id: 'asg-np', status: 'dispatched', assigneeMemberId: 'm-coder', nodeRunId: null },
    ])
    expect(
      await db
        .select({ status: clarifyRounds.status })
        .from(clarifyRounds)
        .where(eq(clarifyRounds.id, 'round-np')),
    ).toEqual([{ status: 'canceled' }])
    expect(
      await db.select({ status: nodeRuns.status }).from(nodeRuns).where(eq(nodeRuns.id, run)),
    ).toEqual([{ status: 'running' }])
  })

  test('fc from the task config: a batch park opens every card and releases the assignee; msg / null shards none', async () => {
    const db = harness.db
    await seedTask(db, 'fc', { mode: 'free_collab', members: [{ memberType: 'agent' }] })
    await seedAssignment(db, 'fc', 'card-a', 'awaiting_human', 'm-coder', 'run-a')
    await seedAssignment(db, 'fc', 'card-b', 'awaiting_human', 'm-coder')
    await seedAssignment(db, 'fc', 'card-c', 'running', 'm-coder', 'run-c')
    await seedPark(
      db,
      'fc',
      'round-batch',
      buildBatchShardKey('m-coder', ['card-a', 'card-b', 'card-c']),
    )
    await seedPark(db, 'fc', 'round-msg', 'msg:m-coder:01AAA')
    await seedPark(db, 'fc', 'round-null', null)
    const topic = testTaskRealtimeTopic()
    const frames = captureTaskFrames(topic, 'fc')
    const result = await mechanics(db, topic).dismissOpenClarifyParksForAutonomous({ taskId: 'fc' })
    frames.stop()
    expect(result.dismissedSessions).toBe(3)
    expect(result.canceledParkRuns).toHaveLength(3)
    expect([...result.requeuedAssignments].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'card-a', to: 'open' },
      { id: 'card-b', to: 'open' },
    ])
    const types = frames.messages.map((m) => m.type)
    expect(types).toEqual([
      'node.status',
      'node.status',
      'node.status',
      'wg.assignment.updated',
      'wg.assignment.updated',
    ])
    const rows = await assignments(db, ['fc'])
    expect(
      rows.map(({ id, status, assigneeMemberId, nodeRunId }) => ({
        id,
        status,
        assigneeMemberId,
        nodeRunId,
      })),
    ).toEqual([
      { id: 'card-a', status: 'open', assigneeMemberId: null, nodeRunId: null },
      { id: 'card-b', status: 'open', assigneeMemberId: null, nodeRunId: null },
      { id: 'card-c', status: 'running', assigneeMemberId: 'm-coder', nodeRunId: 'run-c' },
    ])
    // One statement updated both cards: one clock value.
    expect(rows[0]!.updatedAt).toBe(rows[1]!.updatedAt)
    expect(rows[2]!.updatedAt).toBe(T)
  })

  test('an enclosing transaction that rolls back takes the requeue with it (the participant used the caller’s handle)', async () => {
    const db = harness.db
    await seedTask(db, 'nested', { mode: 'leader_worker', members: [] })
    await seedAssignment(db, 'nested', 'asg-n', 'awaiting_human', 'm-coder')
    await seedPark(db, 'nested', 'round-n', 'asg-n')
    const before = await assignments(db, ['nested'])
    const dismissal = mechanics(db)
    await expect(
      databaseSessionFor(db).transaction(async () => {
        const result = await dismissal.dismissOpenClarifyParksForAutonomous({ taskId: 'nested' })
        expect(result.requeuedAssignments).toEqual([{ id: 'asg-n', to: 'dispatched' }])
        throw new Error('rfc677-rollback-probe')
      }),
    ).rejects.toThrow('rfc677-rollback-probe')
    expect(await assignments(db, ['nested'])).toEqual(before)
    const { clarifyRounds } = tablesOf(db)
    const round = await db
      .select({ status: clarifyRounds.status })
      .from(clarifyRounds)
      .where(eq(clarifyRounds.id, 'round-n'))
    expect(round).toEqual([{ status: 'awaiting_human' }])
  })
})
