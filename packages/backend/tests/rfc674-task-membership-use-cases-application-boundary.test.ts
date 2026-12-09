// RFC-674 (RFC-294 S15 batch 1) — task membership's use cases and gates live in collaboration's application.
//
// `modules/collaboration/infrastructure/taskCollab.ts` held the whole membership use case (FIFO lock → re-read → gate →
// active-user check → one transaction → response read → awaited revalidation → announcement), the visibility / operator /
// replay gates, the shared replacement rule, three dead or test-only exports and three reads of identity-access's
// `users` table. RFC-674 moves the use cases and gates to `application/taskMembership.ts`, the rule to
// `domain/membersReplacement.ts`, the reads and the transaction body (verbatim) to `infrastructure/taskMembershipStore.ts`
// behind `TaskMembershipStore`; the accounts come through RFC-659's `ReviewerAccountReads`, the FIFO through
// `TaskReviewMutationLock`. This guard locks:
// ① each moved name is declared once, in its new file, across every production file; the three removed exports
//    (`requireTaskMember`, `buildLaunchCollabRows`, `recordLaunchContext`) nowhere; the old file is gone;
// ② no production file takes anything from the old location (import, type-only, `export … from`, dynamic import; a test
//    that did would not compile, the file being gone);
// ③ the application file and its two new ports import no infrastructure / inbound of any module, no drizzle, no
//    `@/db/schema`, no session tables and no committed-event publish runtime; the domain rule is pure;
// ④ the order: the use case takes the FIFO slot before any await of its own, then re-reads, gates, checks the accounts,
//    calls `replaceMembers` once and reads the response inside the lock; outside it the revalidation is awaited before
//    the announcement. The store runs the former statements once each, in the former order, in one transaction;
// ⑤ the closed crossing: `users | collaboration/infrastructure/taskCollab.ts` is out of the module ledger (the rfc317 gate
//    equates it with the live crossings), the new files reference only collaboration's own table;
// ⑥ the account reads are a required fifth argument of `composeTaskMembershipOperations` (bootstrap's binding is
//    pinned by `rfc649`);
// ⑦ on both providers, the two account reads give what the removed `users` statements gave, through the use cases.
// Every criterion has a negative control on altered text.
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { inArray } from 'drizzle-orm'
import { SYSTEM_USER_ID, type UserPublic } from '@agent-workflow/shared'
import { sourceUnit } from './architecture/census'
import {
  crossingKey as key,
  crossingsIn as crossings,
  moduleUnit,
  MODULE_LEDGER_KEYS as ledgerKeys,
  referencedTables,
} from './helpers/closedTableCrossings'
import type { composeTaskMembershipOperations } from '@/modules/collaboration/composition'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import { buildActor } from './helpers/auth/actor'
import { taskMembershipFor } from './helpers/taskMembership'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')
const CO = 'modules/collaboration/'
const OLD = `${CO}infrastructure/taskCollab`
const APPLICATION = `${CO}application/taskMembership`
const DOMAIN = `${CO}domain/membersReplacement`
const STORE = `${CO}infrastructure/taskMembershipStore`
const PORTS = [
  `${CO}application/ports/taskMembershipStore`,
  `${CO}application/ports/taskReviewMutationLock`,
]
/** Where each moved name is declared now (top-level declarations). */
const MOVED: Readonly<Record<string, readonly string[]>> = {
  [APPLICATION]: [
    'canViewTask',
    'assertCanReplaySourceTask',
    'requireTaskOperator',
    'getTaskMembers',
    'updateTaskMembers',
    'assertMembersUsersActive',
  ],
  [DOMAIN]: ['planMembersReplacement'],
  [STORE]: ['hasMembership', 'hasActingMembership', 'listCollaborators'],
  [PORTS[0]!]: ['TaskRowForVisibility'],
}
/** Removed with no production caller (the oracle of RFC-662 counts their two error sites out). */
const REMOVED = ['requireTaskMember', 'buildLaunchCollabRows', 'recordLaunchContext']
const CORPUS_TIMEOUT = 60_000

const slash = (path: string) => path.split('\\').join('/')
const parse = (path: string, text: string) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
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
    .filter((target) => target === OLD || target === `${OLD}.ts`)
    .map((target) => `${slash(relative(BACKEND, abs))} -> ${target}`)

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
        /(?:^|\/)(?:infrastructure|application|composition|inbound)(?:\/|$)|^(?:node:)?(?:fs|fs\/promises|child_process|path|process)$|^(?:drizzle-orm|hono|bun:sqlite)(?:\/|$)|^@\/(?:db|platform)(?:\/|$)/.test(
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
      ['process', 'Bun', 'Date'].includes(node.expression.text)
    )
      findings.push(`${node.expression.text}.${node.name.text}`)
    ts.forEachChild(node, visit)
  }
  visit(parse(rel, text))
  return findings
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

/** Each marker exactly once in `body`, in this order; findings otherwise. */
function orderFindings(label: string, body: string, markers: readonly string[]): string[] {
  const findings: string[] = []
  const positions = markers.map((marker) => {
    const count = body.split(marker).length - 1
    if (count !== 1) findings.push(`${label}: ${count} × ${marker}`)
    return body.indexOf(marker)
  })
  // Order among the markers that are there (a missing one is already a finding).
  let previous = -1
  for (let index = 0; index < positions.length; index++) {
    if (positions[index]! < 0) continue
    if (previous >= 0 && positions[index]! < positions[previous]!)
      findings.push(`${label}: ${markers[index]} before ${markers[previous]}`)
    previous = index
  }
  return findings
}

const USE_CASE = [
  'const { lock, store, realtime } = deps',
  'const commit = await lock.serialize(task.id, async () => {',
  'const fresh = await store.findTask(task.id)',
  "throw new NotFoundError('task-not-found', `task '${task.id}' not found`)",
  'const committed = await updateTaskMembersLocked(deps, actor, fresh, body)',
  'const members = await getTaskMembers(deps, actor, {',
  'return { ...committed, members }',
  'await realtime.membersChanged()',
  'realtime.announceMembersChanged(task.id, visibleUserIds)',
]
const LOCKED = [
  'deps.policy.hasResourceAclBypass(actor)',
  "'forbidden',",
  'await assertMembersUsersActive(deps.accounts, body)',
  'deps.store.replaceMembers({ task, addedBy: actor.user.id, body })',
]
const TRANSACTION = [
  'const now = Date.now()',
  'await databaseSessionFor(db).transaction(async (tx) => {',
  'await taskHumanGate.lockTask(task.id)',
  'beforeCollaborators = await tx .select() .from(taskCollaborators) .where(eq(taskCollaborators.taskId, task.id))',
  'const plan = planMembersReplacement({',
  'await taskHumanGate.transferTaskOwner(task.id, nextOwner)',
  'await tx.delete(taskCollaborators).where(eq(taskCollaborators.taskId, task.id))',
  'await tx.insert(taskCollaborators).values(values)',
  'collaborationFactsChangedAfterCommit(tx, [task.id])',
  'return { prevOwner, nextOwner, beforeCollaborators, nextMembers }',
]

function applicationOrderFindings(text: string): string[] {
  const useCase = functionText(APPLICATION, text, 'updateTaskMembers')
  const findings = [
    ...orderFindings('updateTaskMembers', useCase, USE_CASE),
    ...orderFindings(
      'updateTaskMembersLocked',
      functionText(APPLICATION, text, 'updateTaskMembersLocked'),
      LOCKED,
    ),
  ]
  // The FIFO slot is taken when `serialize` is called: no await of the use case's own before it.
  const head = useCase.slice(0, useCase.indexOf('const commit = await lock.serialize('))
  if (/\bawait\b/.test(head)) findings.push('updateTaskMembers: an await before the FIFO slot')
  return findings
}

function storeOrderFindings(text: string): string[] {
  const flatText = flat(text)
  const start = flatText.indexOf('async replaceMembers({ task, addedBy, body }) {')
  if (start < 0) return ['replaceMembers: missing']
  const findings = orderFindings('replaceMembers', flatText.slice(start), TRANSACTION)
  const transactions = flatText.split('.transaction(').length - 1
  if (transactions !== 1) findings.push(`store: ${transactions} transactions`)
  if (flatText.includes('withSerializableTaskExecution'))
    findings.push('store: SERIALIZABLE transaction')
  return findings
}

describe('RFC-674 ① the moved names are declared only in their new files', () => {
  test(
    'every production file: one declaration each, in the new file; the removed exports nowhere; the old file gone',
    () => {
      const files = walk(SRC).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
      expect(files.length).toBeGreaterThanOrEqual(3000)
      expect(existsSync(join(SRC, `${OLD}.ts`))).toBe(false)
      const names = Object.values(MOVED).flat()
      const expected = Object.fromEntries(
        Object.entries(MOVED).flatMap(([file, list]) => list.map((name) => [name, [file]])),
      )
      expect(declarations(files, names)).toEqual(expected)
      expect(declarations(files, REMOVED)).toEqual(
        Object.fromEntries(REMOVED.map((name) => [name, []])),
      )
    },
    CORPUS_TIMEOUT,
  )

  test('negative control: a copy in another file and a removed export put back are reported', () => {
    const probe = join(SRC, `${CO}infrastructure/probe.ts`)
    const files = [
      { path: join(SRC, `${DOMAIN}.ts`), text: read(DOMAIN) },
      { path: probe, text: `${read(DOMAIN)}\nexport async function requireTaskMember() {}\n` },
    ]
    expect(declarations(files, ['planMembersReplacement', 'requireTaskMember'])).toEqual({
      planMembersReplacement: [DOMAIN, `${CO}infrastructure/probe`],
      requireTaskMember: [`${CO}infrastructure/probe`],
    })
  })
})

describe('RFC-674 ② nothing takes anything from the old location', () => {
  test(
    'every production file',
    () => {
      const files = walk(SRC)
      expect(files.length).toBeGreaterThanOrEqual(3000)
      expect(
        files.flatMap((path) => {
          const text = readFileSync(path, 'utf8')
          return text.includes('taskCollab') ? takesOld(path, text) : []
        }),
      ).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  test('negative control: relative, alias, type-only, re-export and dynamic import are reported', () => {
    const probe = join(SRC, `${CO}application/probe.ts`)
    const fixture = [
      "import { canViewTask } from '../infrastructure/taskCollab'",
      "import type { TaskRowForVisibility } from '@/modules/collaboration/infrastructure/taskCollab'",
      "export { planMembersReplacement } from '@/modules/collaboration/infrastructure/taskCollab'",
      "const later = () => import('../infrastructure/taskCollab')",
      "import { hasMembership } from '../infrastructure/taskMembershipStore'",
    ].join('\n')
    const label = slash(relative(BACKEND, probe))
    expect(takesOld(probe, fixture)).toEqual([
      `${label} -> ${OLD}`,
      `${label} -> ${OLD}`,
      `${label} -> ${OLD}`,
      `${label} -> ${OLD}`,
    ])
  })
})

describe('RFC-674 ③ the application takes ports only; the rule is pure', () => {
  test('the use case file and its two new ports import no infrastructure, inbound, composition, drizzle, tables or publish runtime', () => {
    for (const rel of [APPLICATION, ...PORTS])
      expect([rel, forbiddenImports(rel, read(rel))]).toEqual([rel, []])
    // Positive control: the use cases do take the ports and the platform errors.
    expect(specifiers(join(SRC, `${APPLICATION}.ts`), read(APPLICATION))).toEqual(
      expect.arrayContaining([
        `${CO}application/ports/taskMembershipStore`,
        `${CO}application/ports/taskReviewMutationLock`,
        `${CO}application/ports/reviewerAccountReads`,
        `${CO}application/ports/taskMembershipRealtime`,
        'platform/errors/domainErrors',
      ]),
    )
  })

  test('the replacement rule is pure (no IO, async, clock or process globals)', () => {
    expect(impurities(DOMAIN, read(DOMAIN))).toEqual([])
  })

  test('negative control: each forbidden import and each impurity is reported', () => {
    const fixture = [
      "import { createTaskMembershipStore } from '../infrastructure/taskMembershipStore'",
      "import type { X } from '@/modules/task-execution/inbound/http/taskRoutes'",
      "import { composeTaskMembershipOperations } from '../composition'",
      "import { eq } from 'drizzle-orm'",
      "import { tasks } from '@/db/schema'",
      "import { tablesOf } from '@/platform/persistence/sessionTables'",
      "import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'",
      "const later = () => import('../infrastructure/reviewMutationLock')",
      "import type { TaskMembershipStore } from './ports/taskMembershipStore'",
    ].join('\n')
    expect(forbiddenImports(APPLICATION, fixture)).toEqual([
      `${APPLICATION} -> ${CO}infrastructure/taskMembershipStore`,
      `${APPLICATION} -> modules/task-execution/inbound/http/taskRoutes`,
      `${APPLICATION} -> ${CO}composition`,
      `${APPLICATION} -> drizzle-orm`,
      `${APPLICATION} -> db/schema`,
      `${APPLICATION} -> platform/persistence/sessionTables`,
      `${APPLICATION} -> platform/events/committed/runtime`,
      `${APPLICATION} -> ${CO}infrastructure/reviewMutationLock`,
    ])
    expect(
      impurities(
        DOMAIN,
        `${read(DOMAIN)}\nimport { tablesOf } from '@/platform/persistence/sessionTables'\nexport async function later() { await Promise.resolve(Date.now()) }\n`,
      ),
    ).toEqual(['import @/platform/persistence/sessionTables', 'async', 'await', 'Date.now'])
  })
})

describe('RFC-674 ④ the former order, one transaction behind one call', () => {
  test('the use case: FIFO slot first, then re-read, gate, account check, one replaceMembers, response; revalidation before the announcement', () => {
    expect(applicationOrderFindings(read(APPLICATION))).toEqual([])
  })

  test('the store: the former statements once each, in the former order, in one non-serializable transaction', () => {
    expect(storeOrderFindings(read(STORE))).toEqual([])
  })

  test('negative control: a swapped step, an await before the lock, a dropped step and a second transaction are reported', () => {
    const swap = (text: string, from: string, to: string) => {
      expect(text.includes(from), from).toBe(true)
      return text.replace(from, to)
    }
    const app = read(APPLICATION)
    const announceFirst = swap(
      swap(app, '  await realtime.membersChanged()\n', ''),
      '  realtime.announceMembersChanged(task.id, visibleUserIds)\n',
      '  realtime.announceMembersChanged(task.id, visibleUserIds)\n  await realtime.membersChanged()\n',
    )
    expect(applicationOrderFindings(announceFirst)).toEqual([
      'updateTaskMembers: realtime.announceMembersChanged(task.id, visibleUserIds) before await realtime.membersChanged()',
    ])
    const awaitedFirst = swap(
      app,
      '  const { lock, store, realtime } = deps\n',
      '  const { lock, store, realtime } = deps\n  await store.hasMembership(task.id, actor.user.id)\n',
    )
    expect(applicationOrderFindings(awaitedFirst)).toEqual([
      'updateTaskMembers: an await before the FIFO slot',
    ])
    const checkAfterWrite = swap(
      app,
      '  await assertMembersUsersActive(deps.accounts, body)\n\n  return await deps.store.replaceMembers({ task, addedBy: actor.user.id, body })\n',
      '  const replaced = await deps.store.replaceMembers({ task, addedBy: actor.user.id, body })\n  await assertMembersUsersActive(deps.accounts, body)\n  return replaced\n',
    )
    expect(applicationOrderFindings(checkAfterWrite)).toEqual([
      'updateTaskMembersLocked: deps.store.replaceMembers({ task, addedBy: actor.user.id, body }) before await assertMembersUsersActive(deps.accounts, body)',
    ])
    const store = read(STORE)
    const readBeforeLock = swap(
      swap(store, '        await taskHumanGate.lockTask(task.id)\n', ''),
      '        const plan = planMembersReplacement({\n',
      '        await taskHumanGate.lockTask(task.id)\n        const plan = planMembersReplacement({\n',
    )
    expect(storeOrderFindings(readBeforeLock)).toEqual([
      'replaceMembers: beforeCollaborators = await tx .select() .from(taskCollaborators) .where(eq(taskCollaborators.taskId, task.id)) before await taskHumanGate.lockTask(task.id)',
    ])
    const factsAfterCommitOutside = swap(
      store,
      '        collaborationFactsChangedAfterCommit(tx, [task.id])\n      })\n',
      '      })\n      collaborationFactsChangedAfterCommit(db, [task.id])\n',
    )
    expect(storeOrderFindings(factsAfterCommitOutside)).toEqual([
      'replaceMembers: 0 × collaborationFactsChangedAfterCommit(tx, [task.id])',
    ])
    const twoTransactions = swap(
      store,
      '      const now = Date.now()\n',
      '      const now = Date.now()\n      await databaseSessionFor(db).transaction(async () => undefined)\n',
    )
    expect(storeOrderFindings(twoTransactions)).toEqual(['store: 2 transactions'])
    const serializable = swap(
      store,
      'await databaseSessionFor(db).transaction(async (tx) => {',
      'await withSerializableTaskExecution(db, async (tx) => {',
    )
    expect(storeOrderFindings(serializable)).toEqual([
      'replaceMembers: 0 × await databaseSessionFor(db).transaction(async (tx) => {',
      'store: 0 transactions',
      'store: SERIALIZABLE transaction',
    ])
  })
})

describe('RFC-674 ⑤ the users crossing stays closed', () => {
  // RFC-661: not a live crossing anywhere follows from the rfc317 gate (live references = ledger = snapshot).
  test('the batch key is out of the ledger; the new files reference only collaboration’s member table', () => {
    expect(
      ledgerKeys.has(key({ table: 'users', file: 'collaboration/infrastructure/taskCollab.ts' })),
    ).toBe(false)
    const store = moduleUnit('collaboration/infrastructure/taskMembershipStore.ts')
    expect(referencedTables(store)).toEqual(['taskCollaborators'])
    expect(crossings([store])).toEqual([])
    for (const file of [
      'collaboration/application/taskMembership.ts',
      'collaboration/application/ports/taskMembershipStore.ts',
      'collaboration/application/ports/taskReviewMutationLock.ts',
      'collaboration/domain/membersReplacement.ts',
    ])
      expect([file, referencedTables(moduleUnit(file))]).toEqual([file, []])
  })

  test('negative control: the users read put back into the store is a crossing again', () => {
    const store = moduleUnit('collaboration/infrastructure/taskMembershipStore.ts')
    const probe = sourceUnit(
      store.path,
      `${store.text}\nexport async function probe(db: PersistenceDb) {\n  const { users } = tablesOf(db)\n  return db.select().from(users)\n}\n`,
    )
    expect(crossings([probe])).toEqual([
      key({ table: 'users', file: 'collaboration/infrastructure/taskMembershipStore.ts' }),
    ])
  })
})

// ⑥ Compile-time: the account reads are required (an optional one would compile at a composition that forgot them and
// fail only when the members panel or a replacement reads an account). Effective under `bun run typecheck`.
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
const REQUIRED: readonly 'required'[] = [
  'required' satisfies RequiredArgument<
    Parameters<typeof composeTaskMembershipOperations>,
    [never, never, never, never]
  >,
]

describe('RFC-674 ⑥ the account reads are required', () => {
  test('the fifth argument of composeTaskMembershipOperations', () => {
    expect(REQUIRED).toEqual(['required'])
  })
})

const NOW = 1_788_200_000_000
async function seedUser(
  db: PersistenceDb,
  id: string,
  status: 'active' | 'disabled' | 'invited',
): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: `name-${id}`,
    displayName: `Name of ${id}`,
    role: 'user',
    status,
    createdAt: NOW,
    updatedAt: NOW,
  })
}
const actorOf = (id: string) =>
  buildActor({
    user: { id, username: `name-${id}`, displayName: id, role: 'user', status: 'active' },
    source: 'session',
  })

describeEachProvider(
  'RFC-674 ⑦ the account reads give what the removed users statements gave',
  (harness) => {
    // The two removed statements (`taskCollab.ts` at 61e11ed7), verbatim, as the oracle.
    const removed = (db: PersistenceDb) => {
      const { users } = tablesOf(db)
      return {
        /** `getTaskMembers`: whole rows by id, kept as the five public fields. */
        panelUsers: async (wanted: string[]): Promise<UserPublic[]> =>
          (wanted.length === 0
            ? []
            : await db.select().from(users).where(inArray(users.id, wanted))
          ).map((row) => ({
            id: row.id,
            username: row.username,
            displayName: row.displayName,
            role: row.role,
            status: row.status,
          })),
        /** `assertMembersUsersActive`: id and status by id; the active ones. */
        activeIds: async (referenced: string[]) =>
          (
            await db
              .select({ id: users.id, status: users.status })
              .from(users)
              .where(inArray(users.id, referenced))
          )
            .filter((row) => row.status === 'active')
            .map((row) => row.id),
      }
    }
    const byId = <T extends { readonly id: string }>(rows: readonly T[]) =>
      [...rows].sort((a, b) => a.id.localeCompare(b.id))

    async function seedTask(db: PersistenceDb, members: readonly [string, string][]) {
      await workflowFixture(db, { id: 'wf-674', name: 'wf-674', definition: '{}' })
      await taskFixture(db, {
        id: 'task-674',
        workflowId: 'wf-674',
        workflowSnapshot: '{}',
        repoPath: '/repo',
        worktreePath: '/worktree/task-674',
        baseBranch: 'main',
        branch: 'task-674',
        status: 'running',
        inputs: '{}',
        startedAt: 1,
        ownerUserId: 'u-owner',
      })
      const { taskCollaborators } = tablesOf(db)
      await db.insert(taskCollaborators).values([
        { taskId: 'task-674', userId: 'u-owner', role: 'owner', addedBy: 'u-owner', addedAt: NOW },
        ...members.map(([userId, role]) => ({
          taskId: 'task-674',
          userId,
          role: role as 'collaborator' | 'observer',
          addedBy: 'u-owner',
          addedAt: NOW,
        })),
      ])
    }

    test('the members panel: same accounts (disabled and invited members included, missing ones left out)', async () => {
      const db = harness.db
      for (const [id, status] of [
        ['u-owner', 'active'],
        ['u-active', 'active'],
        ['u-disabled', 'disabled'],
        ['u-invited', 'invited'],
      ] as const)
        await seedUser(db, id, status)
      await seedTask(db, [
        ['u-active', 'collaborator'],
        ['u-disabled', 'observer'],
        ['u-invited', 'collaborator'],
      ])
      const view = await taskMembershipFor(db).getTaskMembers(actorOf('u-owner'), {
        id: 'task-674',
        ownerUserId: 'u-owner',
      })
      const oracle = byId(
        await removed(db).panelUsers(['u-owner', 'u-active', 'u-disabled', 'u-invited']),
      )
      expect(view.owner).toEqual(oracle.find((user) => user.id === 'u-owner')!)
      expect(byId(view.members.map((member) => member.user))).toEqual(
        oracle.filter((user) => user.id !== 'u-owner'),
      )
      expect(view.members.map((member) => `${member.role}:${member.user.id}`).sort()).toEqual([
        'collaborator:u-active',
        'collaborator:u-invited',
        'observer:u-disabled',
      ])
    })

    test('the replacement check: the same users are refused, in the request order, and nothing is written', async () => {
      const db = harness.db
      for (const [id, status] of [
        ['u-owner', 'active'],
        ['u-active', 'active'],
        ['u-disabled', 'disabled'],
        ['u-invited', 'invited'],
      ] as const)
        await seedUser(db, id, status)
      await seedTask(db, [])
      const referenced = ['u-invited', 'u-active', 'u-missing', SYSTEM_USER_ID, 'u-disabled']
      const active = new Set(await removed(db).activeIds(referenced))
      const expected = referenced.filter((id) => id === SYSTEM_USER_ID || !active.has(id))
      expect(expected).toEqual(['u-invited', 'u-missing', SYSTEM_USER_ID, 'u-disabled'])
      const membership = taskMembershipFor(db)
      await expect(
        membership.updateTaskMembers(
          actorOf('u-owner'),
          { id: 'task-674', ownerUserId: 'u-owner' },
          { members: referenced.map((userId) => ({ userId, role: 'collaborator' as const })) },
        ),
      ).rejects.toMatchObject({ code: 'members-user-invalid', details: { userIds: expected } })
      const { taskCollaborators } = tablesOf(db)
      expect(
        (await db.select().from(taskCollaborators)).map((row) => `${row.role}:${row.userId}`),
      ).toEqual(['owner:u-owner'])
      // Positive control: the active one alone passes.
      const after = await membership.updateTaskMembers(
        actorOf('u-owner'),
        { id: 'task-674', ownerUserId: 'u-owner' },
        { members: [{ userId: 'u-active', role: 'collaborator' }] },
      )
      expect(after.members.map((member) => member.user.id)).toEqual(['u-active'])
      // The one seam of the moved transaction: `addedBy` arrives on the request. An admin who is not the owner replaces the
      // members, so a write that fell back to the task owner (or any other id) shows in `added_by` (implementation gate).
      await seedUser(db, 'u-admin', 'active')
      const admin = buildActor({
        user: {
          id: 'u-admin',
          username: 'name-u-admin',
          displayName: 'u-admin',
          role: 'admin',
          status: 'active',
        },
        source: 'session',
      })
      await membership.updateTaskMembers(
        admin,
        { id: 'task-674', ownerUserId: 'u-owner' },
        { members: [{ userId: 'u-active', role: 'observer' }] },
      )
      expect(
        (await db.select().from(taskCollaborators))
          .filter((row) => row.role !== 'owner')
          .map((row) => `${row.role}:${row.userId}:${row.addedBy}`),
      ).toEqual(['observer:u-active:u-admin'])
    })
  },
)
