// RFC-676 (RFC-294 S17 exit gate) — the task visibility rule composes Collaboration's member task ids subquery.
//
// `task-execution/infrastructure/taskAuthorization.ts` built `SELECT task_id FROM task_collaborators WHERE user_id = ?`
// itself and composed it into the visibility rule (`owner = me OR id IN (…)`) that the list page, the overview counts, the
// children page, the gate reads and badge counts, the process facts and the workgroup task room embed in their single
// statements; it also read the member rows for the audiences and the realtime audience, and answered `canActOnTask` for
// collaboration's review. RFC-676 hands the subquery and the reads to their owner: collaboration builds them
// (`collaboration/infrastructure/taskMembershipSubquery.ts`, plus its existing `hasMembership` / `hasActingMembership`),
// task-execution declares their types next to the rule and keeps the rule; bootstrap passes the implementations to the
// read model factories as arguments (no registry, no module state — RFC-567's workflow name fragment has the same shape).
// This guard locks:
// ① the closed crossing: the ledger key is gone, no task-execution file names the member table (by schema symbol or SQL
//    text), the collaboration file references only its own table;
// ② the subquery is built once, in that collaboration file; no task-execution file takes a collaboration name; only the
//    rule and the list's ownership scope call the handed-over fragment (every other read model composes the rule);
// ③ the three types are declared once, in `taskAuthorization.ts`, and the owner's implementations are those types; every
//    factory input and both binders take them (compile time);
// ④ the wiring: collaboration's composition exports the three names, bootstrap hands them in at the anchored lines, the
//    participant bindings lose the two authorization factories, `canActOnTask` is gone and the review's two acting member
//    checks call `hasActingMembership`;
// ⑤ SQL shape: on both dialects the rule, the placeholder form the overview compiles and the ownership scopes render
//    byte-identical text and parameters to a frozen copy of the f71495a1 builder, and a list page statement embeds the
//    subquery text as often as the rule asks (one statement, no expanded id list);
// ⑥ on both providers the bound reads admit the same people as before (owner, any membership role; not a stranger).
// Every source criterion has a negative control on altered text.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { and, eq, inArray, isNull, ne, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { sourceUnit } from './architecture/census'
import {
  crossingKey as key,
  crossingsIn as crossings,
  moduleUnit,
  MODULE_LEDGER_KEYS as ledgerKeys,
  referencedTables,
} from './helpers/closedTableCrossings'
import { nativeQueryFixture } from './helpers/nativeQueryFixture'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import { hasMembership } from '@/modules/collaboration/infrastructure/taskMembershipStore'
import {
  readTaskMemberships,
  taskMembershipSubquery,
} from '@/modules/collaboration/infrastructure/taskMembershipSubquery'
import {
  readRealtimeTaskAudience,
  readTaskAudiences,
  taskVisibilityCondition,
  type TaskMembershipCheck,
  type TaskMembershipRowsRead,
  type TaskMembershipSubquery,
} from '@/modules/task-execution/infrastructure/taskAuthorization'
import {
  taskListOwnershipScopeCondition,
  type TaskListViewer,
} from '@/modules/task-execution/infrastructure/taskListPage/authorization'
import { parseTaskOperationsQuery } from '@/modules/task-execution/infrastructure/taskListPage/filters'
import { childQuery, rootQuery } from '@/modules/task-execution/infrastructure/taskListPage/query'
import {
  bindTaskGateQueries,
  bindTaskGateVisibleCondition,
} from '@/modules/task-execution/infrastructure/taskGateQueries'
import type { createDatabaseTaskListPage } from '@/modules/task-execution/infrastructure/taskListPage/database'
import type { composeTaskExecutionCatalogSources } from '@/modules/task-execution/infrastructure/taskCatalogSources'
import { createDatabaseTaskExecutionCatalogSourceFactory } from '@/modules/task-execution/infrastructure/taskCatalogSources'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { buildActor } from './helpers/auth/actor'
import type { createTaskChildrenRead } from '@/modules/task-execution/infrastructure/taskChildrenRead'
import type { createTaskOverviewQuery } from '@/modules/task-execution/infrastructure/taskOverviewQuery'
import type { ProcessTaskMembershipFacts } from '@/modules/task-execution/infrastructure/processTaskFacts'
import type { createRealtimeTaskFacts } from '@/modules/task-execution/infrastructure/realtimeTaskFacts'
import type { TaskRouteOperationsDependencies } from '@/modules/task-execution/composition/taskRouteOperations'
import type { TaskExecutionProviderRuntimeDependencies } from '@/modules/task-execution/composition/providerRuntime'
import type { composeWorkgroupTaskRoomTaskParticipantFactory } from '@/modules/task-execution/composition/workgroupTaskRoomTask'
import type { createRootTaskLaunchPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

const SRC = resolve(import.meta.dir, '..', 'src')
const MODULES = join(SRC, 'modules')
const TE = 'task-execution/'
const RULE = `${TE}infrastructure/taskAuthorization.ts`
const SCOPE = `${TE}infrastructure/taskListPage/authorization.ts`
const SUBQUERY = 'collaboration/infrastructure/taskMembershipSubquery.ts'
/** The cleared ledger key (the S17 exit gate's only entry). */
const CLEARED = { table: 'taskCollaborators', file: RULE }
/** Collaboration's implementations bootstrap hands over, and the types task-execution declares for them. */
const OWNER_NAMES = ['taskMembershipSubquery', 'readTaskMemberships', 'hasMembership'] as const
const DECLARED_TYPES = [
  'TaskMembershipSubquery',
  'TaskMembershipRowsRead',
  'TaskMembershipCheck',
] as const
const slash = (path: string) => path.split('\\').join('/')
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')
const parse = (path: string, text: string) => sourceUnit(path, text).source

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return walk(path)
    return /\.[cm]?tsx?$/.test(entry.name) ? [path] : []
  })
}
/** Module files as `{ file, text }`, `file` relative to `src/modules/`. */
const moduleFiles = (context: string) =>
  walk(join(MODULES, context)).map((path) => ({
    file: slash(relative(MODULES, path)),
    text: readFileSync(path, 'utf8'),
  }))

const calleeName = (node: ts.CallExpression): string =>
  ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : ''

/** `.from(taskCollaborators).where(eq(<x>.userId, …))`: the member set of one user, by AST (comments do not count). */
function memberSetSubqueries(file: string, text: string): number {
  let found = 0
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      calleeName(node) === 'where' &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isCallExpression(node.expression.expression) &&
      calleeName(node.expression.expression) === 'from'
    ) {
      const table = node.expression.expression.arguments[0]
      const predicate = node.arguments[0]
      const fromMembers =
        table !== undefined &&
        ((ts.isIdentifier(table) && table.text === 'taskCollaborators') ||
          (ts.isPropertyAccessExpression(table) && table.name.text === 'taskCollaborators'))
      const byUser =
        predicate !== undefined &&
        ts.isCallExpression(predicate) &&
        calleeName(predicate) === 'eq' &&
        predicate.arguments[0] !== undefined &&
        ts.isPropertyAccessExpression(predicate.arguments[0]) &&
        predicate.arguments[0].name.text === 'userId'
      if (fromMembers && byUser) found++
    }
    ts.forEachChild(node, visit)
  }
  visit(parse(file, text))
  return found
}

/**
 * Collaboration's three implementations (or a namespace / star of a collaboration path) a file imports or re-exports, by
 * alias or relative path. (Task-execution's collaboration adapter takes an unrelated port type; that is not these.)
 */
function collaborationTakes(file: string, text: string): string[] {
  const out: string[] = []
  for (const statement of parse(file, text).statements) {
    if (
      !(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) ||
      statement.moduleSpecifier === undefined ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    )
      continue
    const specifier = statement.moduleSpecifier.text
    const target = specifier.startsWith('@/modules/')
      ? specifier.slice('@/modules/'.length)
      : specifier.startsWith('.')
        ? slash(relative(MODULES, resolve(MODULES, file, '..', specifier)))
        : ''
    if (!target.startsWith('collaboration')) continue
    const clause = ts.isImportDeclaration(statement)
      ? statement.importClause?.namedBindings
      : statement.exportClause
    if (clause !== undefined && (ts.isNamedImports(clause) || ts.isNamedExports(clause))) {
      for (const element of clause.elements) {
        const name = (element.propertyName ?? element.name).text
        if ((OWNER_NAMES as readonly string[]).includes(name)) out.push(`${file} <- ${name}`)
      }
    } else out.push(`${file} <- *`)
  }
  return out
}

/** Calls of the handed-over fragment by its parameter name. */
const fragmentCalls = (file: string, text: string): number => {
  let found = 0
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && calleeName(node) === 'memberTaskIds') found++
    ts.forEachChild(node, visit)
  }
  visit(parse(file, text))
  return found
}

/** Exported type aliases a file declares. */
const declaredTypes = (file: string, text: string): string[] =>
  parse(file, text).statements.flatMap((statement) =>
    ts.isTypeAliasDeclaration(statement) ? [statement.name.text] : [],
  )

// ③ Compile time: the owner's implementations are the declared types, and every input and binder takes them.
const subqueryIsDeclared = (fragment: typeof taskMembershipSubquery): TaskMembershipSubquery =>
  fragment
const rowsReadIsDeclared = (read: typeof readTaskMemberships): TaskMembershipRowsRead => read
const checkIsDeclared = (check: typeof hasMembership): TaskMembershipCheck => check
const inputsTakeIt = (fragment: TaskMembershipSubquery) =>
  [
    fragment satisfies Parameters<typeof createDatabaseTaskListPage>[3],
    fragment satisfies Parameters<typeof composeTaskExecutionCatalogSources>[3],
    fragment satisfies Parameters<typeof createTaskChildrenRead>[1],
    fragment satisfies Parameters<typeof createTaskOverviewQuery>[1],
    fragment satisfies Parameters<typeof bindTaskGateQueries>[0],
    fragment satisfies Parameters<typeof bindTaskGateVisibleCondition>[0],
    fragment satisfies ProcessTaskMembershipFacts['memberTaskIds'],
    fragment satisfies TaskRouteOperationsDependencies['memberTaskIds'],
    fragment satisfies TaskExecutionProviderRuntimeDependencies['memberTaskIds'],
    fragment satisfies Parameters<
      typeof composeWorkgroupTaskRoomTaskParticipantFactory
    >[0]['memberTaskIds'],
    fragment satisfies Parameters<typeof createRootTaskLaunchPorts>[0]['memberTaskIds'],
  ] as const
const readsTakeThem = (rows: TaskMembershipRowsRead, check: TaskMembershipCheck) =>
  [
    rows satisfies ProcessTaskMembershipFacts['memberships'],
    check satisfies Parameters<typeof createRealtimeTaskFacts>[1],
  ] as const
const boundReadsAreTheBindingMembers = (fragment: TaskMembershipSubquery) =>
  [
    bindTaskGateQueries(
      fragment,
    ) satisfies TaskExecutionParticipantBindings['createTaskGateQueries'],
    bindTaskGateVisibleCondition(
      fragment,
    ) satisfies TaskExecutionParticipantBindings['taskGateVisibleCondition'],
  ] as const

describe('RFC-676 ① the S17 exit gate crossing stays closed', () => {
  // RFC-661: not a live crossing anywhere follows from the rfc317 gate (live references = ledger = snapshot).
  test('the ledger key is gone; no task-execution file names the member table; the owner file names only it', () => {
    expect(ledgerKeys.has(key(CLEARED))).toBe(false)
    const files = moduleFiles(TE)
    expect(files.length).toBeGreaterThanOrEqual(600)
    expect(
      files
        .filter(({ file, text }) =>
          referencedTables(sourceUnit(`packages/backend/src/modules/${file}`, text)).includes(
            'taskCollaborators',
          ),
        )
        .map(({ file }) => file),
    ).toEqual([])
    const owner = moduleUnit(SUBQUERY)
    expect(referencedTables(owner)).toEqual(['taskCollaborators'])
    expect(crossings([owner])).toEqual([])
  })

  test('negative control: the subquery put back into the rule, or raw member SQL in a read model, is a crossing again', () => {
    const rule = moduleUnit(RULE)
    const back = sourceUnit(
      rule.path,
      `${rule.text}\nexport function probe(db: TaskVisibilityReader, userId: string) {\n  const { taskCollaborators } = tablesOf(db)\n  return db.select({ taskId: taskCollaborators.taskId }).from(taskCollaborators).where(eq(taskCollaborators.userId, userId))\n}\n`,
    )
    expect(crossings([back])).toEqual([key(CLEARED)])
    const children = moduleUnit(`${TE}infrastructure/taskChildrenRead.ts`)
    const raw = sourceUnit(
      children.path,
      `${children.text}\nexport const probe = sql\`t.id IN (SELECT task_id FROM task_collaborators WHERE user_id = \${'x'})\`\n`,
    )
    expect(crossings([raw])).toEqual([
      key({ table: 'taskCollaborators', file: `${TE}infrastructure/taskChildrenRead.ts` }),
    ])
  })
})

describe('RFC-676 ② one subquery, built by its owner; read models compose the rule', () => {
  const backend = [...moduleFiles('')]
  test('the member set subquery is built once, in the collaboration file', () => {
    expect(backend.length).toBeGreaterThanOrEqual(3000)
    expect(
      backend.flatMap(({ file, text }) =>
        text.includes('taskCollaborators') && memberSetSubqueries(file, text) > 0
          ? [`${file}#${memberSetSubqueries(file, text)}`]
          : [],
      ),
    ).toEqual([`${SUBQUERY}#1`])
  })

  test('no task-execution file takes a collaboration name; only the rule and the ownership scope call the fragment', () => {
    const files = moduleFiles(TE)
    expect(files.flatMap(({ file, text }) => collaborationTakes(file, text))).toEqual([])
    expect(
      files
        .flatMap(({ file, text }) =>
          text.includes('memberTaskIds(') ? [`${file}#${fragmentCalls(file, text)}`] : [],
        )
        .sort(),
    ).toEqual([`${SCOPE}#1`, `${RULE}#1`].sort())
  })

  test('negative control: a second copy, a collaboration import into task-execution and a read model calling the fragment are reported', () => {
    const review = 'collaboration/infrastructure/review.ts'
    // The copy is scanned on its own (the live file's count is the corpus test's business).
    const copy = `const probe = (db: PersistenceDb, me: string) => db.select({ taskId: tablesOf(db).taskCollaborators.taskId }).from(tablesOf(db).taskCollaborators).where(eq(tablesOf(db).taskCollaborators.userId, me))\n`
    expect(memberSetSubqueries(review, copy)).toBe(1)
    // A membership point check (task id and user id) is not the member set.
    expect(
      memberSetSubqueries(
        review,
        'db.select().from(taskCollaborators).where(and(eq(taskCollaborators.taskId, t), eq(taskCollaborators.userId, u)))',
      ),
    ).toBe(0)
    const at = `${TE}infrastructure/probe.ts`
    expect(
      collaborationTakes(
        at,
        "import { taskMembershipSubquery } from '@/modules/collaboration/composition'\n" +
          "import { readTaskMemberships as rows } from '../../collaboration/infrastructure/taskMembershipSubquery'\n" +
          "export { hasMembership } from '@/modules/collaboration/infrastructure/taskMembershipStore'\n" +
          "import type { TaskMembershipSubquery } from './taskAuthorization'\n",
      ),
    ).toEqual([
      `${at} <- taskMembershipSubquery`,
      `${at} <- readTaskMemberships`,
      `${at} <- hasMembership`,
    ])
    expect(
      fragmentCalls(
        `${TE}infrastructure/taskChildrenRead.ts`,
        'const extra = inArray(tasks.id, memberTaskIds(db, viewer.userId))',
      ),
    ).toBe(1)
  })
})

describe('RFC-676 ③ task-execution declares the types; the owner implements them', () => {
  test('each type is declared once, in the rule file, and nowhere in collaboration', () => {
    const declared = (context: string) =>
      moduleFiles(context).flatMap(({ file, text }) =>
        DECLARED_TYPES.some((name) => text.includes(name))
          ? declaredTypes(file, text)
              .filter((name) => (DECLARED_TYPES as readonly string[]).includes(name))
              .map((name) => `${file}#${name}`)
          : [],
      )
    expect(declared(TE)).toEqual(DECLARED_TYPES.map((name) => `${RULE}#${name}`))
    expect(declared('collaboration/')).toEqual([])
  })

  // Module state anywhere is the RFC-673 census's business; the owner file stays a set of pure functions (pure test pools
  // build the read models with it): no top-level variable, class or statement with effects.
  const stateful = (text: string): string[] =>
    parse(SUBQUERY, text).statements.flatMap((statement) =>
      ts.isImportDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isFunctionDeclaration(statement)
        ? []
        : [
            ts.isVariableStatement(statement)
              ? 'variable'
              : ts.isClassDeclaration(statement)
                ? 'class'
                : 'statement',
          ],
    )
  test('the owner file holds no module state: imports, types and functions only', () => {
    expect(stateful(read(`modules/${SUBQUERY}`))).toEqual([])
    expect(stateful('let calls = 0\nexport class Cache {}\nregister()')).toEqual([
      'variable',
      'class',
      'statement',
    ])
  })

  test('negative control: a type re-declared in collaboration is reported', () => {
    expect(
      declaredTypes(
        SUBQUERY,
        'export type TaskMembershipSubquery = (db: unknown, userId: string) => unknown',
      ),
    ).toEqual(['TaskMembershipSubquery'])
  })

  test('compile-time anchors (tsc checks the assignments)', () => {
    for (const anchor of [
      subqueryIsDeclared,
      rowsReadIsDeclared,
      checkIsDeclared,
      inputsTakeIt,
      readsTakeThem,
      boundReadsAreTheBindingMembers,
    ])
      expect(typeof anchor).toBe('function')
  })
})

describe('RFC-676 ④ the wiring: composition hands them over, bootstrap hands them in', () => {
  const ANCHORS: ReadonlyArray<readonly [string, readonly string[], readonly string[]]> = [
    [
      'bootstrap/crossContextClosure.ts',
      ['taskMembershipSubquery'],
      [
        '    createTaskGateQueries: bindTaskGateQueries(taskMembershipSubquery),',
        '    taskGateVisibleCondition: bindTaskGateVisibleCondition(taskMembershipSubquery),',
      ],
    ],
    [
      'bootstrap/daemonModules/taskExecution.ts',
      ['taskMembershipSubquery'],
      ['    memberTaskIds: taskMembershipSubquery,', '      taskMembershipSubquery,'],
    ],
    [
      'bootstrap/daemonModules/memory.ts',
      ['taskMembershipSubquery'],
      ['      createTaskGateQueries: bindTaskGateQueries(taskMembershipSubquery),'],
    ],
    [
      'bootstrap/daemonModules/providerCore.ts',
      ['hasMembership'],
      ['      taskFacts: composeRealtimeTaskFacts(input.db, hasMembership),'],
    ],
    [
      'bootstrap/daemonHttpComposition.ts',
      ['readTaskMemberships', 'taskMembershipSubquery'],
      ['      memberTaskIds: taskMembershipSubquery,', '      memberships: readTaskMemberships,'],
    ],
  ]
  const importsFromComposition = (path: string, text: string): string[] =>
    parse(path, text).statements.flatMap((statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === '@/modules/collaboration/composition' &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings)
        ? statement.importClause.namedBindings.elements.map(
            (element) => (element.propertyName ?? element.name).text,
          )
        : [],
    )
  const anchorProblems = (
    path: string,
    text: string,
    names: readonly string[],
    lines: readonly string[],
  ) => {
    const present = text.split('\n')
    const imported = importsFromComposition(path, text)
    return [
      ...names
        .filter((name) => !imported.includes(name))
        .map((name) => `${path}: not imported ${name}`),
      ...lines
        .filter((line) => !present.includes(line))
        .map((line) => `${path}: missing ${line.trim()}`),
    ]
  }

  test('task-execution hands the fragment it received on to the list page, the overview and the children read', () => {
    // Implementation gate: these three hand-offs are RFC-676's own (at f71495a1 the reads built the rule themselves); a
    // different fragment passed here would change who sees a task on /api/task-catalog, /api/overview and the children route.
    const HAND_OFFS: ReadonlyArray<readonly [string, string]> = [
      [
        'modules/task-execution/infrastructure/taskCatalogSources.ts',
        '    createDatabaseTaskListPage(db, owners, workflowName, memberTaskIds),',
      ],
      [
        'modules/task-execution/composition/providerRuntime.ts',
        '    overview: createTaskOverviewQuery(db, dependencies.memberTaskIds),',
      ],
      [
        'modules/task-execution/composition/providerRuntime.ts',
        '      children: createTaskChildrenQuery(createTaskChildrenRead(db, dependencies.memberTaskIds)),',
      ],
    ]
    expect(
      HAND_OFFS.filter(([path, line]) => !read(path).split('\n').includes(line)).map(
        ([path, line]) => `${path}: missing ${line.trim()}`,
      ),
    ).toEqual([])
  })

  test('collaboration exports the three names; bootstrap imports them and hands them in at the anchored lines', () => {
    const composition = read('modules/collaboration/composition.ts')
    const exported = parse('composition.ts', composition).statements.flatMap((statement) =>
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((element) => element.name.text)
        : [],
    )
    for (const name of OWNER_NAMES) expect([name, exported.includes(name)]).toEqual([name, true])
    expect(
      ANCHORS.flatMap(([path, names, lines]) => anchorProblems(path, read(path), names, lines)),
    ).toEqual([])
  })

  test('the acting check is collaboration’s; the two authorization factories left the bindings; canActOnTask is gone', () => {
    // RFC-685: the review decision's two acting member checks (prepare on the root handle, commit point on the
    // transaction) are the decision session's read members now, one each.
    const session = read('modules/collaboration/infrastructure/review/reviewDecisionSession.ts')
    expect(session.split('return hasActingMembership(').length - 1).toBe(2)
    expect(session).toContain('return hasActingMembership(db, taskId, userId)')
    expect(session).toContain('return hasActingMembership(tx, taskId, userId)')
    expect(session).toContain("import { hasActingMembership } from '../taskMembershipStore'")
    // RFC-687: `review.ts` is deleted; the dispatch that was its last family checks no membership either.
    for (const path of [
      'modules/collaboration/application/review/reviewDispatch.ts',
      'modules/collaboration/infrastructure/review/reviewDispatchStore.ts',
    ])
      expect([path, read(path).includes('hasActingMembership')]).toEqual([path, false])
    const bindings = read(
      'modules/collaboration/infrastructure/taskExecutionParticipantBindings.ts',
    )
    for (const name of ['createTaskAuthorizationQueries', 'createTaskAuthorizationParticipantInTx'])
      expect([name, bindings.includes(name)]).toEqual([name, false])
    const offenders = [...moduleFiles(TE), ...moduleFiles('collaboration/')].filter(({ text }) =>
      /\bcanActOnTask\b/.test(text.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')),
    )
    expect(offenders.map(({ file }) => file)).toEqual([])
  })

  // As the S9 fragments (RFC-483 / 567): the fragment, the reads, the binders and the types never travel through a public.
  const PUBLIC_BANNED = [
    ...OWNER_NAMES,
    ...DECLARED_TYPES,
    'bindTaskGateQueries',
    'bindTaskGateVisibleCondition',
  ]
  const publicExports = (path: string, text: string): string[] =>
    parse(path, text).statements.flatMap((statement) => {
      const names =
        ts.isExportDeclaration(statement) &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause)
          ? statement.exportClause.elements.map((element) => element.name.text)
          : (ts.isFunctionDeclaration(statement) ||
                ts.isTypeAliasDeclaration(statement) ||
                ts.isInterfaceDeclaration(statement)) &&
              statement.name !== undefined &&
              (ts.getModifiers(statement) ?? []).some(
                (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
              )
            ? [statement.name.text]
            : []
      return names.filter((name) => PUBLIC_BANNED.includes(name)).map((name) => `${path}#${name}`)
    })

  test('no module public exports the fragment, the reads, the binders or the types', () => {
    const files = readdirSync(MODULES).flatMap((context) => {
      const dir = join(MODULES, context, 'public')
      try {
        return walk(dir)
      } catch {
        return []
      }
    })
    expect(files.length).toBeGreaterThanOrEqual(55)
    expect(
      files.flatMap((path) =>
        publicExports(slash(relative(MODULES, path)), readFileSync(path, 'utf8')),
      ),
    ).toEqual([])
    expect(
      publicExports(
        'collaboration/public/queries.ts',
        "export { taskMembershipSubquery } from '../infrastructure/taskMembershipSubquery'\nexport type TaskMembershipCheck = () => boolean\nexport function bindTaskGateQueries() {}\nexport { createTaskGateQueries } from 'x'",
      ),
    ).toEqual([
      'collaboration/public/queries.ts#taskMembershipSubquery',
      'collaboration/public/queries.ts#TaskMembershipCheck',
      'collaboration/public/queries.ts#bindTaskGateQueries',
    ])
  })

  test('negative control: a dropped binding, an unbound gate read and a missing import are reported', () => {
    const [path, names, lines] = ANCHORS[0]!
    const text = read(path)
      .replace(
        '    createTaskGateQueries: bindTaskGateQueries(taskMembershipSubquery),',
        '    createTaskGateQueries,',
      )
      .replace('  taskMembershipSubquery,\n} from', '} from')
    expect(anchorProblems(path, text, names, lines)).toEqual([
      `${path}: not imported taskMembershipSubquery`,
      `${path}: missing createTaskGateQueries: bindTaskGateQueries(taskMembershipSubquery),`,
    ])
    expect(
      /\bcanActOnTask\b/.test('  canActOnTask(input: TaskActingMembershipInput): Promise<boolean>'),
    ).toBe(true)
  })
})

/** The f71495a1 builder, frozen: the oracle the rendered SQL is compared with (not derived from the code under test). */
function headMemberTaskIds(db: PersistenceDb, userId: string | ReturnType<typeof sql.placeholder>) {
  const { taskCollaborators } = tablesOf(db)
  return db
    .select({ taskId: taskCollaborators.taskId })
    .from(taskCollaborators)
    .where(eq(taskCollaborators.userId, userId))
}
type Rendered = { readonly sql: string; readonly params: readonly unknown[] }
const render = (db: PersistenceDb, where: SQL | undefined): Rendered => {
  const { tasks } = tablesOf(db)
  const query = db.select({ id: tasks.id }).from(tasks).where(where) as unknown as {
    toSQL(): Rendered
  }
  const { sql: text, params } = query.toSQL()
  return { sql: text, params }
}
const renderRaw = (db: PersistenceDb, query: SQL): Rendered =>
  (db as unknown as { dialect: { sqlToQuery(query: SQL): Rendered } }).dialect.sqlToQuery(query)

describe('RFC-676 ⑤ the composed statements render as at f71495a1 (both dialects)', () => {
  for (const provider of ['sqlite', 'postgresql'] as const) {
    test(`${provider}: the rule, the overview placeholder form and the ownership scopes`, () => {
      const { db, tables } = nativeQueryFixture(provider)
      const { tasks } = tables
      const alice = { userId: 'alice', canReadAllTasks: false }
      const ref = { id: tasks.id, ownerUserId: tasks.ownerUserId }
      const head = (userId: string | ReturnType<typeof sql.placeholder>): SQL =>
        or(eq(tasks.ownerUserId, userId), inArray(tasks.id, headMemberTaskIds(db, userId)))!
      expect(render(db, taskVisibilityCondition(db, taskMembershipSubquery, alice))).toEqual(
        render(db, head('alice')),
      )
      const placeholder = sql.placeholder('overviewUserId')
      const overview = render(
        db,
        taskVisibilityCondition(db, taskMembershipSubquery, {
          userId: placeholder,
          canReadAllTasks: false,
        }),
      )
      expect(overview).toEqual(render(db, head(placeholder)))
      expect(overview.params.filter((param) => param === placeholder)).toHaveLength(2)
      expect(
        taskVisibilityCondition(db, taskMembershipSubquery, { ...alice, canReadAllTasks: true }),
      ).toBeUndefined()
      expect(
        render(
          db,
          taskListOwnershipScopeCondition(db, taskMembershipSubquery, ref, 'alice', 'shared'),
        ),
      ).toEqual(
        render(
          db,
          and(
            inArray(tasks.id, headMemberTaskIds(db, 'alice')),
            or(isNull(tasks.ownerUserId), ne(tasks.ownerUserId, 'alice')),
          ),
        ),
      )
      expect(
        render(
          db,
          taskListOwnershipScopeCondition(db, taskMembershipSubquery, ref, 'alice', 'mine'),
        ),
      ).toEqual(render(db, head('alice')))
    })

    test(`${provider}: a list page statement embeds the subquery once per rule and scope, never an id list`, () => {
      const { db } = nativeQueryFixture(provider)
      // PostgreSQL numbers its parameters by position; compare the text with the numbers taken out.
      const text = (query: SQL) => renderRaw(db, query).sql.replace(/\$\d+/g, '$?')
      const subquery = text(sql`${headMemberTaskIds(db, 'alice') as unknown as SQLWrapper}`)
      const viewer: TaskListViewer = { userId: 'alice', canReadAllTasks: false }
      const count = (query: SQL) => text(query).split(subquery).length - 1
      const admin: TaskListViewer = { userId: 'root', canReadAllTasks: true }
      const page = (who: TaskListViewer, scope?: string) =>
        parseTaskOperationsQuery(who, { view: 'all', ...(scope === undefined ? {} : { scope }) })
      const root = (who: TaskListViewer, scope?: string) =>
        count(rootQuery(db, workflowNameExpression, taskMembershipSubquery, who, page(who, scope)))
      // A restricted viewer: the rule once, and the ownership scope (its `all` reads as `mine`) once more.
      expect([root(viewer), root(viewer, 'shared')]).toEqual([2, 2])
      // `tasks:read:all`: no rule; the scope composes the subquery only when narrowed.
      expect([root(admin), root(admin, 'mine'), root(admin, 'shared')]).toEqual([0, 1, 1])
      // The children walk evaluates the rule in both arms of its recursive member CTE, plus the scope.
      const children = { ...page(viewer), parentId: 'parent' }
      expect(
        count(childQuery(db, workflowNameExpression, taskMembershipSubquery, viewer, children)),
      ).toBe(3)
      expect(
        renderRaw(
          db,
          rootQuery(db, workflowNameExpression, taskMembershipSubquery, viewer, page(viewer)),
        ).sql,
      ).not.toContain(';')
    })
  }

  test('negative control: a changed subquery (an extra role filter) no longer renders as the frozen builder', () => {
    const { db, tables } = nativeQueryFixture('sqlite')
    const changed: TaskMembershipSubquery = (handle, userId) => {
      const { taskCollaborators } = tablesOf(handle)
      return handle
        .select({ taskId: taskCollaborators.taskId })
        .from(taskCollaborators)
        .where(and(eq(taskCollaborators.userId, userId), ne(taskCollaborators.role, 'observer')))
    }
    const alice = { userId: 'alice', canReadAllTasks: false }
    expect(render(db, taskVisibilityCondition(db, changed, alice))).not.toEqual(
      render(
        db,
        or(
          eq(tables.tasks.ownerUserId, 'alice'),
          inArray(tables.tasks.id, headMemberTaskIds(db, 'alice')),
        ),
      ),
    )
  })
})

describeEachProvider('RFC-676 ⑥ the bound reads admit the same people', (harness) => {
  const NOW = 1_788_278_400_000
  async function seed(db: PersistenceDb) {
    const { users, taskCollaborators } = tablesOf(db)
    await db.insert(users).values(
      ['owner', 'collab', 'observer', 'stranger'].map((id) => ({
        id,
        username: id,
        displayName: id,
        createdAt: NOW,
        updatedAt: NOW,
      })),
    )
    await workflowFixture(db, { id: 'wf', name: 'wf', definition: '{}' })
    for (const id of ['t-shared', 't-alone'])
      await taskFixture(db, {
        id,
        name: id,
        workflowId: 'wf',
        workflowSnapshot: '{}',
        repoPath: '/tmp/never-read',
        worktreePath: '/tmp/never-read',
        baseBranch: 'main',
        branch: `agent-workflow/${id}`,
        status: 'running',
        inputs: '{}',
        startedAt: NOW,
        ownerUserId: 'owner',
      })
    await db.insert(taskCollaborators).values([
      { taskId: 't-shared', userId: 'owner', role: 'owner', addedBy: 'owner', addedAt: NOW },
      {
        taskId: 't-shared',
        userId: 'collab',
        role: 'collaborator',
        addedBy: 'owner',
        addedAt: NOW,
      },
      { taskId: 't-shared', userId: 'observer', role: 'observer', addedBy: 'owner', addedAt: NOW },
    ])
  }

  test('visible ids, the audiences and the realtime audience through the handed-over reads', async () => {
    const db = harness.db
    await seed(db)
    const gates = bindTaskGateQueries(taskMembershipSubquery)(db)
    const ids = ['t-shared', 't-alone', 't-missing']
    const visible = async (userId: string) =>
      [...(await gates.visibleTaskIds({ userId, canReadAllTasks: false }, ids))].sort()
    expect(await visible('owner')).toEqual(['t-alone', 't-shared'])
    expect(await visible('collab')).toEqual(['t-shared'])
    expect(await visible('observer')).toEqual(['t-shared'])
    expect(await visible('stranger')).toEqual([])
    expect(
      [...(await gates.visibleTaskIds({ userId: 'stranger', canReadAllTasks: true }, ids))].sort(),
    ).toEqual(['t-alone', 't-shared'])
    expect(await readTaskAudiences(db, readTaskMemberships, ids)).toEqual([
      { taskId: 't-alone', userId: 'owner', role: 'owner' },
      { taskId: 't-shared', userId: 'owner', role: 'owner' },
      { taskId: 't-shared', userId: 'collab', role: 'collaborator' },
      { taskId: 't-shared', userId: 'observer', role: 'observer' },
    ])
    expect(await readRealtimeTaskAudience(db, hasMembership, 't-shared', 'observer')).toEqual({
      ownerUserId: 'owner',
      member: true,
    })
    expect(await readRealtimeTaskAudience(db, hasMembership, 't-alone', 'collab')).toEqual({
      ownerUserId: 'owner',
      member: false,
    })
    expect(await readRealtimeTaskAudience(db, hasMembership, 't-missing', 'owner')).toBeNull()
  })

  test('the task catalog (its list page gets the fragment from taskCatalogSources) admits members and observers', async () => {
    const db = harness.db
    await seed(db)
    const source = createDatabaseTaskExecutionCatalogSourceFactory(
      db,
      composeOwnerIdentityQueries(db),
      workflowNameExpression,
      taskMembershipSubquery,
    ).create('workflow')
    const listed = async (id: string) =>
      (
        await source.list({
          viewer: buildActor({
            user: { id, username: id, displayName: id, role: 'user', status: 'active' },
            source: 'session',
          }),
        })
      ).items
        .map((item) => item.id)
        .sort()
    expect(await listed('owner')).toEqual(['t-alone', 't-shared'])
    expect(await listed('collab')).toEqual(['t-shared'])
    expect(await listed('observer')).toEqual(['t-shared'])
    expect(await listed('stranger')).toEqual([])
  })
})
