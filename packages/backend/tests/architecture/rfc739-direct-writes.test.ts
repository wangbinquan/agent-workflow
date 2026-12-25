// RFC-053 / RFC-097 / RFC-144 / RFC-739 — a task's and a node run's status change through the state machine only (scheduler audit
// S-14), and a run's `merge_state` in its own kernel.
//
// The live comparison, every direct write against its ledger, runs in `rfc629-shared-program-guards`, which has the types of all
// of `src/` loaded anyway. Here stand the controls of the scan it uses (`tests/helpers/directWrites.ts`): what the words
// `.update(tasks)` and `.update(nodeRuns)` missed until RFC-739 is found, and nothing else is taken for a write.
//
// RFC-294 §5.3 / §6.2 / §7.1 / §12: the same comparison holds who inserts a node run, who writes the claim on a task and the
// rows of a resource, and that a table is used by its owner; it asks every statement for its table
// (`tests/helpers/tableStatements.ts`), and the controls of that scan stand here as well.
import { describe, expect, test } from 'bun:test'
import {
  inserts,
  tableWrites,
  updates,
  updatesOthersThan,
  writesPerFile,
} from '../helpers/directWrites'
import { nodeRunOrderVirtualProgram } from '../helpers/rfc629SharedProgramRules'
import {
  tableStatements,
  takersOfAnyTable,
  statementsOutsideTheStores,
  usesOfForeignTables,
  writesOf,
} from '../helpers/tableStatements'

/** The shape of a table type and of the statements, as far as the scan reads them. */
const TYPES = `
interface Array<T> { readonly length: number; [index: number]: T }
interface ReadonlyArray<T> { readonly length: number; readonly [index: number]: T }
type Some<T> = { [K in keyof T]?: T[K] }
interface Table<N extends string, C> { readonly _: { readonly brand: 'Table'; readonly name: N }; readonly columns: C }
interface Update<C> { set(value: Some<C>): { where(condition: unknown): void } }
interface Upsert<C> { onConflictDoUpdate(options: { target: unknown; set: Some<C> }): void; onConflictDoNothing(): void }
interface Query { innerJoin(table: Table<string, unknown>, on: unknown): Query; where(condition: unknown): void }
interface Db {
  select(): { from(table: Table<string, unknown>): Query }
  update<N extends string, C>(table: Table<N, C>): Update<C>
  insert<N extends string, C>(table: Table<N, C>): { values(rows: C | C[]): Upsert<C> }
  delete(table: Table<string, unknown>): { where(condition: unknown): void }
}
interface Row { id: string; status: string; ownerUserId: string | null }
declare const db: Db
declare const row: Row
declare const tables: { tasks: Table<'tasks', Row>; nodeRuns: Table<'node_runs', Row>; agents: Table<'agents', Row> }
`

function scan(body: string) {
  const program = nodeRunOrderVirtualProgram({ '/probe.ts': TYPES + body })
  return tableWrites(program.getSourceFile('/probe.ts')!, program.getTypeChecker())
}
const seen = (body: string) =>
  scan(body).map(({ tables, kind, columns }) => `${kind} ${tables.join('|')}: ${columns.join(' ')}`)

describe('the table is known by its type, whatever it is called', () => {
  for (const [key, name] of [
    ['tasks', 'tasks'],
    ['nodeRuns', 'node_runs'],
  ] as const)
    test(name, () => {
      for (const body of [
        `db.update(tables.${key}).set({ status: 'done' }).where(1)`,
        `db.update( tables.${key} )\n  .set({\n    status: row.status,\n  })\n  .where(1)`,
        `const { ${key} } = tables\ndb.update(${key}).set({ status: 'done' })`,
        // what the words did not find
        `const target = tables.${key}\ndb.update(target).set({ status: 'done' })`,
        `const { ${key}: rows } = tables\ndb.update(rows).set({ status: 'done' })`,
        `const pick = () => tables.${key}\ndb.update(pick()).set({ status: 'done' })`,
        `db.update(tables['${key}']).set({ status: 'done' })`,
        `db['update'](tables.${key}).set({ status: 'done' })`,
        `function write(target: typeof tables.${key}) { db.update(target).set({ status: 'done' }) }`,
      ])
        expect([body, seen(body)]).toEqual([body, [`update ${name}: status`]])
    })

  test('one of several tables counts for each; one behind a type parameter shows that it has no name', () => {
    expect(
      seen(
        "declare const either: typeof tables.tasks | typeof tables.agents\ndb.update(either).set({ status: 'done' })",
      ),
    ).toEqual(['update agents|tasks: status'])
    expect(
      seen(
        "function write<T extends Table<string, Row>>(target: T) { db.update(target).set({ status: 'done' }) }",
      ),
    ).toEqual(['update : status'])
  })

  test('what is no table is no write', () => {
    expect(
      seen("declare const hash: { update(text: string): void }\nhash.update('tasks')"),
    ).toEqual([])
    expect(seen('// db.update(tables.tasks).set({ status: 1 })')).toEqual([])
  })
})

test('a row handed to the platform’s single insert is an insert with its columns', () => {
  const one =
    'declare function insertOne<N extends string, C>(db: Db, table: Table<N, C>, row: C): void\n'
  expect(seen(`${one}insertOne(db, tables.nodeRuns, row)`)).toEqual([
    'insert node_runs: id ownerUserId status',
  ])
  expect(seen(`${one}const { nodeRuns: runs } = tables\ninsertOne(db, runs, row)`)).toEqual([
    'insert node_runs: id ownerUserId status',
  ])
})

test('the columns are known however the values are given', () => {
  for (const [body, columns] of [
    ["const patch = { status: 'done' }\ndb.update(tables.tasks).set(patch)", 'status'],
    [
      "const patch = { status: 'done' }\ndb.update(tables.tasks).set({ ownerUserId: null, ...patch })",
      'ownerUserId status',
    ],
    ['declare const patch: Some<Row>\ndb.update(tables.tasks).set(patch)', 'id ownerUserId status'],
    ['db.update(tables.tasks).set({ ownerUserId: null })', 'ownerUserId'],
  ] as const)
    expect([body, seen(body)]).toEqual([body, [`update tasks: ${columns}`]])
})

test('a row is inserted whole; what an upsert does to the row it finds is an update', () => {
  const whole = 'insert tasks: id ownerUserId status'
  expect(seen('db.insert(tables.tasks).values(row)')).toEqual([whole])
  expect(seen('db.insert(tables.tasks).values([row, row])')).toEqual([whole])
  expect(seen('db.insert(tables.tasks).values(row).onConflictDoNothing()')).toEqual([whole])
  expect(
    seen(
      "db.insert(tables.tasks).values(row).onConflictDoUpdate({ target: 1, set: { status: 'done' } })",
    ),
  ).toEqual([whole, 'update tasks: status'])
})

test('a file’s writes are counted, and whether each says that it is meant', () => {
  const writes = scan(`
// rfc053-allow-direct-status-write -- closes the run with its question
db.update(tables.nodeRuns).set({ status: 'done' })





db.update(tables.nodeRuns).set({ status: 'canceled' })
db.update(tables.nodeRuns).set({ ownerUserId: null })
db.update(tables.tasks).set({ status: 'done' })
db.insert(tables.nodeRuns).values(row)
`).map((write) => ({ file: 'a.ts', ...write }))
  expect(writes.map(({ meant }) => meant)).toEqual([true, false, false, false, false])
  expect(writesPerFile(writes, 'node_runs', updates('status'))).toEqual({ 'a.ts': 2 })
  expect(writesPerFile(writes, 'node_runs', updatesOthersThan('status'))).toEqual({ 'a.ts': 1 })
  expect(writesPerFile(writes, 'node_runs', inserts('status'))).toEqual({ 'a.ts': 1 })
  expect(writesPerFile(writes, 'tasks', updates('status'))).toEqual({ 'a.ts': 1 })
  expect(writesPerFile(writes, 'tasks', updatesOthersThan('status'))).toEqual({})
})

/** What the platform offers beside the statements: helpers that are given a table, and the text of a statement. */
const PLATFORM = `${TYPES}
interface TemplateStringsArray { readonly raw: readonly string[] }
export declare function sql(text: TemplateStringsArray, ...given: unknown[]): unknown
export declare function insertOne<N extends string, C>(db: Db, table: Table<N, C>, row: C): void
export declare function alias<N extends string, C, A extends string>(table: Table<N, C>, name: A): Table<A, C>
export declare const engine: { lockAggregateRoot(tx: Db, table: Table<string, unknown>, id: string): void }
export { db, row, tables }
export type { Db, Row, Table }
`
function statements(body: string) {
  const program = nodeRunOrderVirtualProgram({
    '/platform.ts': PLATFORM,
    '/probe.ts': `import { alias, db, engine, insertOne, row, sql, tables } from './platform'\nimport type { Db, Row, Table } from './platform'\n${body}`,
  })
  return tableStatements(program.getSourceFile('/probe.ts')!, program.getTypeChecker())
}
const named = (body: string) =>
  statements(body).map(({ tables, use, as }) =>
    [use, tables.join('|') || '?', ...(as === undefined ? [] : ['as', as])].join(' '),
  )

describe('RFC-294 — the table of every statement', () => {
  test('is known in each kind of statement, whatever the table is called', () => {
    for (const [body, expected] of [
      ['db.select().from(tables.tasks)', ['read tasks']],
      [
        'db.select().from(tables.tasks).innerJoin(tables.nodeRuns, 1).where(1)',
        ['read node_runs', 'read tasks'],
      ],
      ['db.delete(tables.tasks).where(1)', ['delete tasks']],
      ["db.update(tables.tasks).set({ status: 'done' })", ['update tasks']],
      ['db.insert(tables.nodeRuns).values(row)', ['insert node_runs']],
      ['insertOne(db, tables.nodeRuns, row)', ['insert node_runs']],
      ["engine.lockAggregateRoot(db, tables.tasks, 'id')", ['lock tasks']],
      ["alias(tables.tasks, 'older')", ['alias tasks as older']],
      // The words of an import or of a call do not give these away.
      ['const { nodeRuns: rows } = tables\ndb.insert(rows).values(row)', ['insert node_runs']],
      ['const pick = () => tables.nodeRuns\ninsertOne(db, pick(), row)', ['insert node_runs']],
      ["db['insert'](tables['nodeRuns']).values(row)", ['insert node_runs']],
      [
        "import { insertOne as put } from './platform'\nput(db, tables.nodeRuns, row)",
        ['insert node_runs'],
      ],
      [
        'function write(table: typeof tables.nodeRuns) { db.insert(table).values(row) }',
        ['insert node_runs'],
      ],
      [
        "const older = alias(tables.tasks, 'older')\ndb.select().from(older)",
        ['alias tasks as older', 'read older'],
      ],
      [
        'declare const either: typeof tables.tasks | typeof tables.agents\ndb.delete(either)',
        ['delete agents|tasks'],
      ],
      // A statement written as text says before the table what it does.
      ['sql`delete from ${tables.tasks} where 1`', ['delete tasks']],
      ['sql`with old as (select 1) UPDATE ${tables.tasks} set x = 1`', ['update tasks']],
      ['sql`insert into ${tables.nodeRuns} select 1`', ['insert node_runs']],
      ['sql`select 1 from ${tables.tasks} where id = ${row.id}`', ['read tasks']],
      // Neither a table that is a parameter nor one whose type was thrown away has a name: the shared guard lists such places.
      ['db.select().from(tables.tasks as never)', ['read ?']],
      ['declare const rows: any\ninsertOne(db, rows, row)', ['insert ?']],
      [
        'function read<T extends Table<string, unknown>>(table: T) { db.select().from(table) }',
        ['read ?'],
      ],
    ] as const)
      expect([body, named(body)]).toEqual([body, [...expected]])
  })

  test('what is no table is no statement', () => {
    for (const body of [
      "declare const kept: { delete(key: string): void; from(rows: Row[]): void }\nkept.delete('tasks')\nkept.from([row])",
      'declare const hash: { update(text: string): void }\ndeclare const chunk: any\nhash.update(chunk)',
      'sql`select ${row.id}`',
      "// db.insert(tables.nodeRuns)\nconst said = 'insert into node_runs'",
      'const columns = tables.nodeRuns.columns',
    ])
      expect([body, named(body)]).toEqual([body, []])
  })

  test('a function that takes any table is known from its declaration', () => {
    const program = nodeRunOrderVirtualProgram({
      '/probe.ts': `${TYPES}
function first<T extends Table<string, unknown>>(db: Db, table: T) {}
const second = (table: Table<string, Row>) => {}
interface Engine { third(id: string, order: number, table: Table<string, unknown>): void }
type Fourth = (table: Table<string, unknown>) => void
function namesIt(table: Table<'tasks', Row>) {}
function oneOfTwo(table: typeof tables.tasks | typeof tables.agents) {}
function takesNone(name: string, rows: Row[]) {}
`,
    })
    expect(takersOfAnyTable(program.getSourceFile('/probe.ts')!, program.getTypeChecker())).toEqual(
      [
        // the statements of the handle itself
        { name: 'innerJoin', at: 0 },
        { name: 'from', at: 0 },
        { name: 'update', at: 0 },
        { name: 'insert', at: 0 },
        { name: 'delete', at: 0 },
        { name: 'first', at: 1 },
        { name: 'second', at: 0 },
        { name: 'third', at: 2 },
        { name: 'Fourth', at: 0 },
      ],
    )
  })

  test('a table is its owner’s, also under an alias; the platform’s tables are the platform’s', () => {
    const owners = [
      { id: 'tasks', owner: 'task-execution' },
      { id: 'agents', owner: 'resource-catalog' },
      { id: 'code_history', owner: 'code-capability/history' },
      { id: 'content_objects', owner: 'platform/content' },
    ]
    const uses = (file: string, body: string) =>
      usesOfForeignTables(
        statements(body).map((statement) => ({ file, ...statement })),
        owners,
      )
    const read = 'db.select().from(tables.tasks)'
    const mine = 'modules/task-execution/infrastructure/store.ts'
    const theirs = 'modules/collaboration/infrastructure/store.ts'
    expect(uses(mine, read)).toEqual([])
    expect(uses(theirs, read)).toEqual([`${theirs} read tasks`])
    expect(uses('bootstrap/daemon.ts', read)).toEqual(['bootstrap/daemon.ts read tasks'])
    expect(uses('platform/events/store.ts', read)).toEqual(['platform/events/store.ts read tasks'])
    const aliased = "const older = alias(tables.tasks, 'older')\ndb.select().from(older)"
    expect(uses(mine, aliased)).toEqual([])
    expect(uses(theirs, aliased)).toEqual([`${theirs} alias tasks`, `${theirs} read older`])
    // A name no owner has declared is nobody's: `node_runs` is not in this list.
    expect(uses(mine, 'db.delete(tables.nodeRuns)')).toEqual([`${mine} delete node_runs`])
    const typed = (name: string) => `declare const table: Table<'${name}', Row>\ndb.delete(table)`
    expect(uses('platform/content/store.ts', typed('content_objects'))).toEqual([])
    expect(uses(mine, typed('content_objects'))).toEqual([`${mine} delete content_objects`])
    expect(uses('modules/development-automation/a.ts', typed('code_history'))).toEqual([])
  })

  test('a statement stands in a store: not in a use case, an assembly, a route or the start', () => {
    const asked = (file: string, body: string) =>
      statementsOutsideTheStores(statements(body).map((statement) => ({ file, ...statement })))
    const read = 'db.select().from(tables.tasks)'
    for (const file of [
      'modules/collaboration/infrastructure/store.ts',
      'modules/collaboration/infrastructure/questions/store.ts',
      'platform/atomic-apply/infrastructure/claims.ts',
      'platform/content/store.ts',
      'platform/events/store.ts',
      'platform/persistence/store.ts',
    ])
      expect([file, asked(file, read)]).toEqual([file, []])
    for (const file of [
      'modules/collaboration/application/answer.ts',
      'modules/collaboration/domain/question.ts',
      'modules/collaboration/composition.ts',
      'modules/collaboration/composition/rooms.ts',
      'modules/collaboration/public/queries.ts',
      'platform/logging/logger.ts',
      'bootstrap/daemon.ts',
      'services/infrastructure/store.ts',
    ])
      expect([file, asked(file, read)]).toEqual([file, [file]])
    // A table whose name was thrown away is a statement all the same; a text that reads like one is none.
    expect(asked('bootstrap/daemon.ts', 'db.select().from(tables.tasks as never)')).toEqual([
      'bootstrap/daemon.ts',
    ])
    expect(asked('bootstrap/daemon.ts', "const said = 'select 1 from tasks'")).toEqual([])
  })

  test('the writes of a table are counted per file and kind; a read is none', () => {
    const found = statements(`
db.insert(tables.agents).values(row)
insertOne(db, tables.agents, row)
db.update(tables.agents).set({ status: 'done' })
db.select().from(tables.agents)
db.delete(tables.tasks)
sql\`delete from \${tables.agents}\`
`).map((statement, index) => ({ file: index < 3 ? 'a.ts' : 'b.ts', ...statement }))
    expect(writesOf(found, 'agents')).toEqual({
      'a.ts': { insert: 2, update: 1 },
      'b.ts': { delete: 1 },
    })
    expect(writesOf(found, 'tasks')).toEqual({ 'b.ts': { delete: 1 } })
    expect(writesOf(found, 'node_runs')).toEqual({})
  })
})
