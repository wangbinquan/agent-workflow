// RFC-294 design §3, §5.3, §6.2, §7.1, §12 — which statement names which table, read from the types.
//
// "One place inserts a node run", "one place writes who owns a task", "a resource is written through its participant" and "a
// table belongs to one context" were held by guards that know a table by the word it is imported under, and "SQL stands in
// `infrastructure`" by the imports of a file. A table under another name, one handed out by a function, and a statement made
// by a helper the guard did not know were not seen. Every table type of the schema carries the table's name, so this scan asks
// the type checker which table a statement is given.
//
// The type of every argument of every call takes half a minute and seven gigabytes. A statement is given its table in few
// places: the methods of `platform/persistence/querySurface.ts`, the helpers that take any table, and `${…}` in a `sql` text.
// `TAKES_A_TABLE` has the first two, and it is no list to be kept by hand: `takersOfAnyTable` reads from the declarations of
// `src/` which functions take a table they do not name, and the shared program guard compares the two in both directions. They
// are known by their names, so `takersKept` finds where one is kept under another (`const put = db.insert`).
//
// A statement that is written as text says its table's name: it is found by the words around the name, for the tables that the
// schema has. Two things follow from that. A sentence that says "select" and then "from tasks" reads like a statement, and so
// does a name of its own that a query gives to a table of somebody else (`with runtimes as (…)`): word the one differently,
// and give the other a name that no table has.
//
// Not seen: a table's name, or the word before it, that is put together or comes from a variable; an update whose SET comes
// with its WHERE from elsewhere; a function that hands on what it is given (`(...given) => insertOne(...given)`). The copy
// between two databases and the search for the holders of a content object put their names together, in the platform, over
// all tables alike.
//
// `rfc629-shared-program-guards` runs it over all of `src/`; `rfc739-direct-writes` keeps the controls.
import ts from 'typescript'
import { tableOwnerContext } from '../architecture/tableOwnership'
import { isTable, tableNames } from './directWrites'

/** What a statement does with a table. An `alias` and the `width` of a batch name a table and are no statement of their own. */
export type TableUse = 'read' | 'insert' | 'update' | 'delete' | 'lock' | 'alias' | 'width'

export interface TableStatement {
  /** The names, in the database, of the tables it may be; none behind a type parameter, a plain `Table` or an `any`. */
  readonly tables: readonly string[]
  readonly use: TableUse
  /** The name an `alias` gives the table, read from its type: the statements that use the alias carry this name. */
  readonly as?: string
  /**
   * The statement is text, a `sql` template or a string that says the table's name: what it is, or, of an update, what it
   * sets, as that is written.
   */
  readonly written?: string
  readonly line: number
  /** The table, as it is written. */
  readonly text: string
}

/** The functions that are given the table of a statement: which argument it is, and what becomes of it. */
export const TAKES_A_TABLE: Readonly<
  Record<string, { readonly at: number; readonly use: TableUse }>
> = {
  // `platform/persistence/querySurface.ts`: the statements themselves.
  from: { at: 0, use: 'read' },
  innerJoin: { at: 0, use: 'read' },
  leftJoin: { at: 0, use: 'read' },
  crossJoin: { at: 0, use: 'read' },
  insert: { at: 0, use: 'insert' },
  update: { at: 0, use: 'update' },
  delete: { at: 0, use: 'delete' },
  // The platform's helpers. `insertInBatches` asks the table how many rows fit; the insert stands in what it is given.
  insertOne: { at: 1, use: 'insert' },
  insertInBatches: { at: 1, use: 'width' },
  deleteByCandidates: { at: 0, use: 'delete' },
  lockAggregateRoot: { at: 1, use: 'lock' },
  holdAggregateRoot: { at: 1, use: 'lock' },
  alias: { at: 0, use: 'alias' },
  // The index of the retired code history, which writes its own tables only.
  insertBatches: { at: 1, use: 'insert' },
}

/** The functions that take any table for a reason of their own: not called outside the file that has them. */
export const TAKES_A_TABLE_INSIDE: Readonly<Record<string, string>> = {
  columnCountOf: 'platform/persistence/batchInsert.ts',
  SingleInsert: 'platform/persistence/singleInsert.ts',
  fencedInsert: 'platform/persistence/postgresqlDatabaseClient.ts',
}

/** What the words before a table say the statement does: `delete from ${table}`. */
function useInText(before: string): TableUse {
  if (/\b(?:insert|replace)\s+into\s*$/i.test(before)) return 'insert'
  if (/\bupdate\s*$/i.test(before)) return 'update'
  if (/\bdelete\s+from\s*$/i.test(before)) return 'delete'
  return 'read'
}

/** A table's name in a statement that is text, with or without its schema and quotes. */
const NAMED = String.raw`(?:"?\w+"?\.)?"?([a-z]\w*)"?`
const WRITTEN: readonly (readonly [TableUse, RegExp])[] = [
  ['insert', new RegExp(String.raw`\b(?:insert|replace)(?:\s+or\s+\w+)?\s+into\s+${NAMED}`, 'gi')],
  // `update tasks set`, not "the update of tasks"; the x is where its SET comes from elsewhere.
  [
    'update',
    new RegExp(
      String.raw`\bupdate\s+${NAMED}\s+(?:(?:as\s+)?"?\w+"?\s+)?(?:set\b|x\s+where\b)`,
      'gi',
    ),
  ],
  // What an insert does to a row that is there already.
  ['update', new RegExp(String.raw`\binsert\s+into\s+${NAMED}[^;]*?\bdo\s+update\s+set\b`, 'gi')],
  ['delete', new RegExp(String.raw`\bdelete\s+from\s+${NAMED}`, 'gi')],
  ['read', new RegExp(String.raw`(?<!\bdelete\s+)\b(?:from|join)\s+${NAMED}`, 'gi')],
]

/** `['update tasks', 'set …'].join(' ')`: the array that is joined, and what joins it. */
function joinedArray(
  node: ts.Node,
): { readonly pieces: readonly ts.Expression[]; readonly by: string } | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression))
    return undefined
  const { expression: array, name } = node.expression
  const [by] = node.arguments
  return name.text === 'join' && ts.isArrayLiteralExpression(array)
    ? { pieces: array.elements, by: by && ts.isStringLiteralLike(by) ? by.text : ' ' }
    : undefined
}

/** The text that literals, templates, `+` and `[…].join()` build, with an `x` where something else stands; else none. */
function builtText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text
  const joined = joinedArray(node)
  if (joined !== undefined) {
    const pieces = joined.pieces.map(builtText)
    return pieces.every((piece) => piece === undefined)
      ? undefined
      : pieces.map((piece) => piece ?? 'x').join(joined.by)
  }
  if (ts.isTemplateExpression(node))
    return [
      node.head.text,
      ...node.templateSpans.map(
        ({ expression, literal }) => (builtText(expression) ?? 'x') + literal.text,
      ),
    ].join('')
  if (ts.isParenthesizedExpression(node)) return builtText(node.expression)
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const [left, right] = [builtText(node.left), builtText(node.right)]
    return left === undefined && right === undefined ? undefined : `${left ?? 'x'}${right ?? 'x'}`
  }
  return undefined
}

/** The tables a text names as a statement does; a text without a `select` that says "from tasks" is a sentence. */
function namedInText(
  text: string,
  known: ReadonlySet<string>,
): readonly { readonly table: string; readonly use: TableUse }[] {
  if (!/\b(?:insert|replace|update|delete|select)\b/i.test(text)) return []
  const found: { table: string; use: TableUse }[] = []
  for (const [use, words] of WRITTEN)
    for (const match of use === 'read' && !/\bselect\b/i.test(text) ? [] : text.matchAll(words)) {
      const table = match[1]!.toLowerCase()
      if (known.has(table)) found.push({ table, use })
    }
  return found
}

/** The part of an update's text from SET to the WHERE of the update itself. */
function setBy(text: string): string {
  const start = text.search(/\bset\b/i)
  let depth = 0
  for (const { 0: word, index } of start < 0
    ? []
    : text.matchAll(/[()]|\b(?:where|returning)\b/gi)) {
    if (index < start) continue
    if (word === '(') depth += 1
    else if (word === ')') depth -= 1
    else if (depth === 0) return text.slice(start, index)
  }
  return start < 0 ? '' : text.slice(start)
}

/** `import { insertOne as put }`: the names a file has given to what it imports. */
function importedNames(source: ts.SourceFile): ReadonlyMap<string, string> {
  const names = new Map<string, string>()
  for (const statement of source.statements) {
    const bindings = ts.isImportDeclaration(statement) && statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const { name, propertyName } of bindings.elements)
      if (propertyName !== undefined) names.set(name.text, propertyName.text)
  }
  return names
}

/** The name a function is reached under: `insertOne`, `db.insert`, `db['insert']`. */
function reachedAs(node: ts.Node, imported: ReadonlyMap<string, string>): string {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isIdentifier(node)) return imported.get(node.text) ?? node.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text
  return ''
}
const takerNamed = (name: string) =>
  Object.hasOwn(TAKES_A_TABLE, name) ? TAKES_A_TABLE[name] : undefined

/** Every statement of a file, and what names a table beside one; `known` are the names of the tables the schema has. */
export function tableStatements(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  known: ReadonlySet<string>,
): TableStatement[] {
  const imported = importedNames(source)
  const found: TableStatement[] = []
  const add = (
    at: ts.Node,
    statement: Pick<TableStatement, 'tables' | 'use' | 'as' | 'written'>,
  ): void => {
    found.push({
      ...statement,
      line: source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1,
      text: at.getText(source).replace(/\s+/g, ' ').slice(0, 80),
    })
  }
  const untyped = ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Unknown
  /** Whether the function that is called wants a table there: `kept.delete(table)` of a `Set` does not. */
  const wantsTable = (call: ts.CallExpression, at: number): boolean | undefined => {
    const wanted = checker.getResolvedSignature(call)?.getDeclaration()?.parameters[at]?.type
    const type = wanted && checker.getTypeFromTypeNode(wanted)
    // One that takes anything does not say.
    if (type === undefined || type.flags & (untyped | ts.TypeFlags.NonPrimitive)) return undefined
    return isTable(type, checker)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const takes = takerNamed(reachedAs(node.expression, imported))
      const given = takes && node.arguments[takes.at]
      if (takes !== undefined && given !== undefined && !ts.isLiteralExpression(given)) {
        const type = checker.getTypeAtLocation(given)
        const wanted = () => wantsTable(node, takes.at)
        // An `any` tells nothing; that the function wants a table there does.
        if (type.flags & untyped ? wanted() : isTable(type, checker) && wanted() !== false) {
          const [as] =
            takes.use === 'alias' ? tableNames(checker.getTypeAtLocation(node), checker) : []
          add(given, {
            tables: tableNames(type, checker),
            use: takes.use,
            ...(as === undefined ? {} : { as }),
          })
        }
      }
    } else if (ts.isTaggedTemplateExpression(node) && ts.isTemplateExpression(node.template)) {
      let before = node.template.head.text
      for (const { expression, literal } of node.template.templateSpans) {
        const type = checker.getTypeAtLocation(expression)
        if (!(type.flags & untyped) && isTable(type, checker)) {
          const [use, rest] = [
            useInText(before),
            source.text.slice(expression.getEnd(), node.getEnd()),
          ]
          const tables = tableNames(type, checker)
          add(expression, { tables, use, written: use === 'update' ? setBy(rest) : use })
          if (use === 'insert' && /^[^;]*?\bdo\s+update\s+set\b/i.test(rest))
            add(expression, { tables, use: 'update', written: setBy(rest) })
        }
        before = literal.text
      }
    }
    // A piece of a longer text is read with the whole of it.
    const { parent } = node
    const joined = ts.isArrayLiteralExpression(parent) ? parent.parent.parent : undefined
    const whole = ts.isTemplateSpan(parent)
      ? parent.parent
      : joined !== undefined && joinedArray(joined) !== undefined
        ? joined
        : parent
    const text = builtText(whole) === undefined ? builtText(node) : undefined
    for (const { table, use } of text === undefined ? [] : namedInText(text, known))
      add(node, {
        tables: [table],
        use,
        written: use === 'update' ? setBy(node.getText(source)) : use,
      })
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(source, visit)
  return found
}

/**
 * Where a function that is given a table is kept and not called: `const put = insertOne`, `{ add: db.insert }`,
 * `const { update } = db`. Called under the other name it would be a statement that nobody asks for its table.
 */
export function takersKept(source: ts.SourceFile, checker: ts.TypeChecker): readonly string[] {
  const imported = importedNames(source)
  const found: string[] = []
  const takesAnyTable = (node: ts.Node, at: number): boolean =>
    checker
      .getTypeAtLocation(node)
      .getCallSignatures()
      .some((signature) => {
        const wanted = signature.getDeclaration()?.parameters[at]?.type
        const type = wanted && checker.getTypeFromTypeNode(wanted)
        return (
          type !== undefined && isTable(type, checker) && tableNames(type, checker).length === 0
        )
      })
  const keep = (node: ts.Node, name: string): void => {
    const takes = takerNamed(name)
    if (takes !== undefined && takesAnyTable(node, takes.at))
      found.push(node.parent.getText(source).replace(/\s+/g, ' ').slice(0, 80))
  }
  const wraps = (node: ts.Node): boolean =>
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
  const visit = (node: ts.Node): void => {
    if (ts.isBindingElement(node)) {
      const taken = node.propertyName ?? node.name
      if (ts.isIdentifier(taken)) keep(node.name, taken.text)
    } else if (ts.isExportSpecifier(node)) {
      if (node.propertyName !== undefined && node.propertyName.text !== node.name.text)
        keep(node.propertyName, reachedAs(node.propertyName, imported))
    } else if (
      // A name that declares, or that stands in a type or behind a point, is no use of the function.
      !(ts.isIdentifier(node) && 'name' in node.parent && node.parent.name === node) &&
      !(
        ts.isIdentifier(node) &&
        'propertyName' in node.parent &&
        node.parent.propertyName === node
      ) &&
      !ts.isTypeNode(node.parent) &&
      !ts.isQualifiedName(node.parent)
    ) {
      const name = reachedAs(node, imported)
      if (name !== '') {
        let whole = node
        while (wraps(whole.parent)) whole = whole.parent
        const called = ts.isCallExpression(whole.parent) && whole.parent.expression === whole
        if (!called) keep(node, name)
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(source, visit)
  return found
}

/** What a function-like node is called: by itself, or by what it is given to. */
function calledBy(node: ts.SignatureDeclaration, source: ts.SourceFile): string {
  const named = node.name ?? ('name' in node.parent ? (node.parent.name as ts.Node) : undefined)
  return named === undefined ? ts.SyntaxKind[node.parent.kind] : named.getText(source)
}

/** The functions of a file that take a table they do not name, with the place of the argument. */
export function takersOfAnyTable(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
): readonly { readonly name: string; readonly at: number }[] {
  const found: { name: string; at: number }[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node))
      node.parameters.forEach((parameter, at) => {
        if (parameter.type === undefined) return
        const type = checker.getTypeFromTypeNode(parameter.type)
        if (isTable(type, checker) && tableNames(type, checker).length === 0)
          found.push({ name: calledBy(node, source), at })
      })
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

type Statements = readonly (TableStatement & { readonly file: string })[]

type Owned = readonly { readonly id: string; readonly owner: string }[]

/** RFC-294 §12: `<file> <use> <table>` for every statement that names a table its file's module does not own. */
export function usesOfForeignTables(statements: Statements, tables: Owned): string[] {
  const owners = new Map(tables.map(({ id, owner }) => [id, [tableOwnerContext(owner)]]))
  // Under an alias a table is still its owner's. Two modules may choose the same name, each for a table of its own.
  const aliases = new Map<string, string[]>()
  for (const { as, tables: aliased } of statements)
    for (const table of as === undefined ? [] : aliased)
      aliases.set(as!, [...(aliases.get(as!) ?? []), ...(owners.get(table) ?? [])])
  const found = new Set<string>()
  for (const { file, use, tables: named } of statements)
    for (const table of named) {
      const own = (owners.get(table) ?? aliases.get(table) ?? []).some((owner) =>
        file.startsWith('platform/')
          ? owner.startsWith('platform/')
          : file.startsWith(`modules/${owner}/`),
      )
      if (!own) found.add(`${file} ${use} ${table}`)
    }
  return [...found].sort()
}

/** An alias that is called like a table: the type of what it gives would say the other table. */
export function aliasesCalledLikeATable(statements: Statements, tables: Owned): string[] {
  const names = new Set(tables.map(({ id }) => id))
  return statements.flatMap(({ file, as }) =>
    as !== undefined && names.has(as) ? [`${file} ${as}`] : [],
  )
}

/** RFC-294 design §3: where statements stand — a module's `infrastructure/`, and the platform's own stores. */
const STORES =
  /^(?:modules\/[^/]+\/infrastructure|platform\/(?:atomic-apply|content|events|persistence))\//

/** The files that hold a statement and are no store: `domain`, `application`, an assembly, a route, the start. */
export function statementsOutsideTheStores(statements: Statements): string[] {
  return [
    ...new Set(statements.map(({ file }) => file).filter((file) => !STORES.test(file))),
  ].sort()
}

export type WriteUse = 'insert' | 'update' | 'delete'
export type WritesPerFile = Readonly<Record<string, Readonly<Partial<Record<WriteUse, number>>>>>

/** The statements that change rows: how many of each kind every file holds. */
export function writeCounts(statements: Statements): WritesPerFile {
  const perFile: Record<string, Partial<Record<WriteUse, number>>> = {}
  for (const { file, use } of statements) {
    if (use !== 'insert' && use !== 'update' && use !== 'delete') continue
    const counts = (perFile[file] ??= {})
    counts[use] = (counts[use] ?? 0) + 1
  }
  return perFile
}
export const writesOf = (statements: Statements, table: string): WritesPerFile =>
  writeCounts(statements.filter(({ tables }) => tables.includes(table)))

// ---------------------------------------------------------------------------------------------------------------------
// The ledgers. They are equal to what the scan finds: a statement that is new, moved or gone changes its row here.

/** The statements whose table is a parameter: the helpers themselves, and one correlated read whose alias the caller names. */
export const TABLE_LEFT_TO_THE_CALLER: Readonly<Record<string, number>> = {
  'platform/persistence/capabilities.ts': 5,
  'platform/persistence/postgresqlDatabaseClient.ts': 1,
  'platform/persistence/singleInsert.ts': 1,
  'modules/development-automation/infrastructure/code-history/queryIndexBuilder.ts': 2,
  'modules/task-execution/infrastructure/runSelection/table/supersessionSql.ts': 1,
}

/**
 * RFC-294 §12: what names a table of another owner. A new hosted database gets the initial rows of the one it comes from; the
 * database that a test starts with needs no first administrator.
 */
export const TABLES_OF_ANOTHER_OWNER: readonly string[] = [
  'platform/persistence/hostedInstallationSeed.ts read auth_login_policy',
  'platform/persistence/sqlite/baseline.ts update auth_login_policy',
]

/** Where a function that is given a table is kept under a name of its own: the platform holds the insert it has prepared. */
export const TAKERS_KEPT: Readonly<Record<string, number>> = {
  'platform/persistence/singleInsert.ts': 1,
}

/**
 * The updates of a task or a node run that are text: no call of `update(…)`, so the ledgers in `directWrites.ts` do not count
 * them. They say when the files of a task that has ended are cleared away; none sets a state.
 */
export const WRITTEN_UPDATES_OF_A_RUN: WritesPerFile = {
  'modules/task-execution/infrastructure/taskWorkspaceMaintenanceStore.ts': { update: 6 },
}

/** RFC-294 §6.2: a node run is inserted by the mint and nowhere else; its updates have ledgers in `directWrites.ts`. */
export const NODE_RUN_INSERTS = {
  'modules/task-execution/infrastructure/nodeRunMintParticipant.ts': 1,
} as const

/**
 * RFC-294 §5.3: who writes the row that says which process executes a task. It is claimed in one place, which renews, revokes
 * and releases it as well; the four others do their part in the transaction of what they settle.
 */
export const TASK_OWNER_WRITES: WritesPerFile = {
  'modules/task-execution/infrastructure/taskOwnershipPersistence.ts': { insert: 1, update: 6 },
  // The fence itself: a write of the task's process moves the claim's revision, and finds no row once it is another's.
  'modules/task-execution/infrastructure/ownedTaskExecution.ts': { update: 1 },
  // Nobody can know how a side effect ended: the claim is released together with the task's failure.
  'modules/task-execution/infrastructure/effectQuiescence.ts': { update: 1 },
  // Cancelling a task revokes the claim.
  'modules/task-execution/infrastructure/taskCancelStore.ts': { update: 1 },
  // A stop that could not wait for the process to end leaves the claim to the next start.
  'modules/task-execution/infrastructure/taskExecutionShutdownOperations.ts': { update: 1 },
}

const RC = 'modules/resource-catalog/infrastructure/'
/** Owner and visibility of all six kinds. */
const ACL = { [`${RC}resourceAclRepository.ts`]: { update: 1 } } as const

/**
 * RFC-294 §7.1 / RFC-401: what a resource contains is written by the program of its one participant. What stands beside it
 * changes no content: the owner and who may see it, the name, the deletion, and what a start or a recovery puts right.
 */
export const RESOURCE_WRITES: Readonly<Record<string, WritesPerFile>> = {
  agents: {
    [`${RC}agentReferenceWrite.ts`]: { insert: 1, update: 1 },
    ...ACL,
    // rename, delete
    [`${RC}agentRepository.ts`]: { update: 1, delete: 1 },
    // rename of a built-in template
    [`${RC}digitalEmployeeAgentTemplateCatalog.ts`]: { update: 1 },
    // the start gives the built-in merge agent its owner and visibility back
    [`${RC}fusionResourceSeed.ts`]: { update: 1 },
  },
  agent_dependencies: { [`${RC}agentReferenceWrite.ts`]: { insert: 1, delete: 1 } },
  agent_mcp_refs: { [`${RC}agentReferenceWrite.ts`]: { insert: 1, delete: 1 } },
  agent_plugin_refs: { [`${RC}agentReferenceWrite.ts`]: { insert: 1, delete: 1 } },
  agent_skill_refs: { [`${RC}agentReferenceWrite.ts`]: { insert: 1, delete: 1 } },
  mcps: {
    [`${RC}mcpPersistence.ts`]: { insert: 1, update: 1 },
    ...ACL,
    [`${RC}mcpRepository.ts`]: { update: 1, delete: 1 },
  },
  plugins: {
    [`${RC}pluginPersistence.ts`]: { insert: 1, update: 1 },
    ...ACL,
    [`${RC}pluginRepository.ts`]: { update: 1, delete: 1 },
  },
  skills: {
    [`${RC}skills/skillMutationParticipant.ts`]: { insert: 1, update: 1, delete: 1 },
    ...ACL,
    // where the files of the live tree are kept
    [`${RC}skills/databaseSkillTrees.ts`]: { update: 1 },
    // the check at a start: the stored version is right, or the skill is set aside
    [`${RC}skills/skillBootReverify.ts`]: { update: 2 },
    // an operation that a stop interrupted is finished or taken back; where neither can be done, the skill is set aside
    [`${RC}skills/skillOperationHandlers.ts`]: { update: 1, delete: 1 },
    [`${RC}skills/skillOperationRecovery.ts`]: { update: 1 },
    [`${RC}resourcePackageOperationRecovery.ts`]: { delete: 1 },
  },
  skill_versions: { [`${RC}skills/skillMutationParticipant.ts`]: { insert: 2 } },
  // the files of a skill's live tree, where the database keeps them
  skill_content_entries: {
    [`${RC}skills/databaseSkillTrees.ts`]: { insert: 2, update: 1, delete: 1 },
  },
  workflows: {
    [`${RC}workflowDefinitionWrite.ts`]: { insert: 1, update: 1 },
    ...ACL,
    [`${RC}workflowRepository.ts`]: { delete: 1 },
  },
  workflow_dependency_index: { [`${RC}workflowDefinitionWrite.ts`]: { insert: 1, delete: 1 } },
  workgroups: {
    [`${RC}workgroupMutationParticipant.ts`]: { insert: 1, update: 1 },
    ...ACL,
    [`${RC}workgroupRepository.ts`]: { delete: 1 },
  },
  workgroup_members: { [`${RC}workgroupMutationParticipant.ts`]: { insert: 1, delete: 1 } },
  // who else may use a resource; the second file is for the kinds that other modules own
  resource_grants: {
    [`${RC}resourceAclRepository.ts`]: { insert: 1, delete: 1 },
    [`${RC}foreignResourceGrantRows.ts`]: { insert: 1, delete: 1 },
  },
}

/** The other tables of the catalog: what is known, tried or under way about a resource, and no part of what it contains. */
export const BESIDE_THE_RESOURCES: readonly string[] = [
  'mcp_probes',
  'mcp_runtime_test_create_receipts',
  'mcp_runtime_test_events',
  'mcp_runtime_test_session_leases',
  'mcp_runtime_test_sessions',
  'mcp_runtime_test_turns',
  'plugin_artifact_generations',
  'resource_bundle_applies',
  'skill_apply_journal',
  'skill_operation_locks',
  'skill_operations',
]
