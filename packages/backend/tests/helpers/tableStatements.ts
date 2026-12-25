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
// `src/` which functions take a table they do not name, and the shared program guard compares the two in both directions.
//
// `rfc629-shared-program-guards` runs it over all of `src/`; `rfc739-direct-writes` keeps the controls. Not seen: a method
// taken off its handle and kept under a name of its own (`const put = db.insert`), and a table's name written as text, which
// RFC-395's guard refuses outside the platform; there the copy between two databases and the search for the holders of a
// content object work with names.
import ts from 'typescript'
import { tableOwnerContext } from '../architecture/tableOwnership'
import { isTable, tableNames } from './directWrites'

/** What a statement does with a table. An `alias` and the `width` of a batch name a table and are no statement of their own. */
export type TableUse = 'read' | 'insert' | 'update' | 'delete' | 'lock' | 'alias' | 'width'

export interface TableStatement {
  /** The names, in the database, of the tables it may be; none behind a type parameter, a plain `Table` or an `any`. */
  readonly tables: readonly string[]
  readonly use: TableUse
  /** The name an `alias` gives the table, when the code says it: the statements that use the alias carry this name. */
  readonly as?: string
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

export function tableStatements(source: ts.SourceFile, checker: ts.TypeChecker): TableStatement[] {
  // `import { insertOne as put }`: the local name of a function that takes a table.
  const localNames = new Map<string, string>()
  for (const statement of source.statements) {
    const bindings = ts.isImportDeclaration(statement) && statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const { name, propertyName } of bindings.elements)
      if (propertyName !== undefined) localNames.set(name.text, propertyName.text)
  }
  const found: TableStatement[] = []
  /** An `any` tells nothing; that the function wants a table there does. */
  const wantsTable = (call: ts.CallExpression | undefined, at: number): boolean => {
    const wanted =
      call && checker.getResolvedSignature(call)?.getDeclaration()?.parameters[at]?.type
    return wanted !== undefined && isTable(checker.getTypeFromTypeNode(wanted), checker)
  }
  const untyped = ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Unknown
  const look = (
    given: ts.Expression | undefined,
    use: TableUse,
    call?: ts.CallExpression,
    at = 0,
  ): void => {
    if (given === undefined || ts.isLiteralExpression(given)) return
    const type = checker.getTypeAtLocation(given)
    if (type.flags & untyped ? !wantsTable(call, at) : !isTable(type, checker)) return
    const as = use === 'alias' ? call?.arguments[at + 1] : undefined
    found.push({
      tables: tableNames(type, checker),
      use,
      ...(as !== undefined && ts.isStringLiteralLike(as) ? { as: as.text } : {}),
      line: source.getLineAndCharacterOfPosition(given.getStart(source)).line + 1,
      text: given.getText(source).replace(/\s+/g, ' ').slice(0, 80),
    })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? (localNames.get(callee.text) ?? callee.text)
          : ts.isElementAccessExpression(callee) &&
              ts.isStringLiteralLike(callee.argumentExpression)
            ? callee.argumentExpression.text
            : ''
      const takes = Object.hasOwn(TAKES_A_TABLE, name) ? TAKES_A_TABLE[name] : undefined
      if (takes !== undefined) look(node.arguments[takes.at], takes.use, node, takes.at)
    } else if (ts.isTaggedTemplateExpression(node) && ts.isTemplateExpression(node.template)) {
      let before = node.template.head.text
      for (const span of node.template.templateSpans) {
        look(span.expression, useInText(before))
        before = span.literal.text
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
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

/** RFC-294 §12: `<file> <use> <table>` for every statement that names a table its file's module does not own. */
export function usesOfForeignTables(
  statements: Statements,
  tables: readonly { readonly id: string; readonly owner: string }[],
): string[] {
  const owners = new Map(tables.map(({ id, owner }) => [id, tableOwnerContext(owner)]))
  // Under an alias a table is still its owner's.
  for (const { as, tables: aliased } of statements)
    for (const table of as === undefined ? [] : aliased) owners.set(as!, owners.get(table) ?? '')
  const found = new Set<string>()
  for (const { file, use, tables: named } of statements)
    for (const table of named) {
      const owner = owners.get(table) ?? ''
      const own = file.startsWith('platform/')
        ? owner.startsWith('platform/')
        : file.startsWith(`modules/${owner}/`)
      if (!own) found.add(`${file} ${use} ${table}`)
    }
  return [...found].sort()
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

/** The statements that change the rows of a table: how many of each kind every file holds. */
export function writesOf(statements: Statements, table: string): WritesPerFile {
  const perFile: Record<string, Partial<Record<WriteUse, number>>> = {}
  for (const { file, tables, use } of statements) {
    if (use !== 'insert' && use !== 'update' && use !== 'delete') continue
    if (!tables.includes(table)) continue
    const counts = (perFile[file] ??= {})
    counts[use] = (counts[use] ?? 0) + 1
  }
  return perFile
}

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

/** RFC-294 §12: what names a table of another owner. A new hosted database gets the initial rows of the one it comes from. */
export const TABLES_OF_ANOTHER_OWNER: readonly string[] = [
  'platform/persistence/hostedInstallationSeed.ts read auth_login_policy',
]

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
}
