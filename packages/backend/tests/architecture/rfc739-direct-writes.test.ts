// RFC-053 / RFC-097 / RFC-144 / RFC-739 — a task's and a node run's status change through the state machine only (scheduler audit
// S-14), and a run's `merge_state` in its own kernel.
//
// The live comparison, every direct write against its ledger, runs in `rfc629-shared-program-guards`, which has the types of all
// of `src/` loaded anyway. Here stand the controls of the scan it uses (`tests/helpers/directWrites.ts`): what the words
// `.update(tasks)` and `.update(nodeRuns)` missed until RFC-739 is found, and nothing else is taken for a write.
import { describe, expect, test } from 'bun:test'
import {
  inserts,
  tableWrites,
  updates,
  updatesOthersThan,
  writesPerFile,
} from '../helpers/directWrites'
import { nodeRunOrderVirtualProgram } from '../helpers/rfc629SharedProgramRules'

/** The shape of a table type and of the statements, as far as the scan reads them. */
const TYPES = `
interface Array<T> { readonly length: number; [index: number]: T }
interface ReadonlyArray<T> { readonly length: number; readonly [index: number]: T }
type Some<T> = { [K in keyof T]?: T[K] }
interface Table<N extends string, C> { readonly _: { readonly brand: 'Table'; readonly name: N }; readonly columns: C }
interface Update<C> { set(value: Some<C>): { where(condition: unknown): void } }
interface Upsert<C> { onConflictDoUpdate(options: { target: unknown; set: Some<C> }): void; onConflictDoNothing(): void }
interface Db {
  update<N extends string, C>(table: Table<N, C>): Update<C>
  insert<N extends string, C>(table: Table<N, C>): { values(rows: C | C[]): Upsert<C> }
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
