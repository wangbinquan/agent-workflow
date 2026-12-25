// RFC-739 (design §6): six module variables of the assembly root kept what had been read of the schema history and one kept the
// logical contract. One object does that now, made once by the assembly from two statements: where the files are and which
// meta tables the release declares. Guarded here, on a small history of its own: nothing is read before it is asked for, each
// thing is read once, a history is read whole or refused, and its last version is the very object the head is — two objects
// for one version would make "is this database at the head" depend on who asked.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendSchemaHistory,
  generateHistoryBaseline,
  schemaHistoryFiles,
} from '@/platform/persistence/schema/history/artifacts'
import { HISTORY_META_TABLES } from '@/platform/persistence/schema/history/meta'
import { SchemaHistoryError } from '@/platform/persistence/schema/history/types'
import { column } from '@/platform/persistence/schema/dsl'
import { projectLogicalSchemaContract } from '@/platform/persistence/schema/logicalContract'
import {
  createLogicalContractSource,
  createSchemaHeadSource,
} from '@/platform/persistence/schema/schemaHeadSource'
import { itemTable, parentTable, r2Registry } from './helpers/rfc395R2Schema'

let directory: string
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'rfc739-schema-head-'))
  generateHistoryBaseline(directory, r2Registry())
  const note = column.text('note', { nullable: true })
  appendSchemaHistory({
    directory,
    registry: r2Registry([parentTable, { ...itemTable, columns: { ...itemTable.columns, note } }]),
    kind: 'add-column',
    slug: 'note',
  })
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

/** The source over the fixture's files, and which of them were asked for: every read goes through the listing. */
function source(only: (name: string) => boolean = () => true) {
  const read: string[] = []
  let listings = 0
  const head = createSchemaHeadSource({
    files: () => {
      listings += 1
      const files = Object.entries(schemaHistoryFiles(directory)).filter(([name]) => only(name))
      return new Proxy(Object.fromEntries(files), {
        get(target, name: string) {
          read.push(name)
          return target[name]
        },
      })
    },
    metaTables: HISTORY_META_TABLES,
  })
  return { head, read, listings: () => listings }
}
const versionsOf = (read: readonly string[]) =>
  [...new Set(read.map((name) => name.slice(0, 4)))].sort()

describe('the head and the history of the schema', () => {
  test('nothing is listed or read before it is asked for', () => {
    const { read, listings } = source()
    expect(listings()).toBe(0)
    expect(read).toEqual([])
  })

  test('the head alone reads its own version only, and only once', () => {
    const { head, read, listings } = source()
    const first = head.head()
    expect(first.contract.version).toBe(1)
    expect(first.contract.slug).toBe('note')
    expect(versionsOf(read)).toEqual(['0001'])
    const reads = read.length
    expect(head.head()).toBe(first)
    expect(read).toHaveLength(reads)
    expect(listings()).toBe(1)
  })

  test("the history's last version is the very object the head is, whichever was asked for first", () => {
    const headFirst = source().head
    const head = headFirst.head()
    const lineage = headFirst.history()
    expect(lineage.at(-1)).toBe(head)
    expect(lineage.map((version) => version.contract.version)).toEqual([0, 1])
    expect(headFirst.head()).toBe(head)

    const historyFirst = source().head
    const history = historyFirst.history()
    expect(historyFirst.head()).toBe(history.at(-1)!)
    expect(history.map((version) => version.contract.version)).toEqual([0, 1])
  })

  test('the history is read once and handed out as one frozen list', () => {
    const { head, read, listings } = source()
    head.head()
    const history = head.history()
    const reads = read.length
    expect(head.history()).toBe(history)
    expect(Object.isFrozen(history)).toBe(true)
    expect(read).toHaveLength(reads)
    expect(listings()).toBe(1)
  })

  test('a release without a history is refused, by the history and by the head', () => {
    const { head } = source(() => false)
    for (const ask of [() => head.history(), () => head.head()]) {
      expect(ask).toThrow(SchemaHistoryError)
      expect(ask).toThrow('empty')
    }
  })

  test('a history that lacks a version is refused, and is asked for again next time', () => {
    const { head, read } = source((name) => !name.startsWith('0000'))
    expect(() => head.history()).toThrow(SchemaHistoryError)
    const reads = read.length
    expect(() => head.history()).toThrow(SchemaHistoryError)
    expect(read.length).toBeGreaterThan(reads)
  })

  test('a PostgreSQL version without a catalog in the release is refused, and does not disturb the others', () => {
    const { head } = source()
    expect(() => head.head(17)).toThrow('catalog-postgresql-major')
    expect(() => head.history(17)).toThrow('catalog-postgresql-major')
    expect(head.head().contract.version).toBe(1)
  })

  test('the PostgreSQL catalogs and the cache over them are made once', () => {
    const { head, read } = source()
    const cache = head.catalogCache()
    // RFC-704: a daemon on SQLite asks for the cache and must not pay for the catalogs behind it.
    expect(read).toEqual([])
    expect(head.catalogCache()).toBe(cache)
    const catalogs = head.postgresqlCatalogs()
    expect(catalogs).toEqual([])
    expect(head.postgresqlCatalogs()).toBe(catalogs)
  })
})

describe('the logical contract', () => {
  test('is compiled when it is first asked for, and once', () => {
    const registry = r2Registry()
    let reads = 0
    const watched = new Proxy(registry, {
      get(target, name, receiver) {
        reads += 1
        return Reflect.get(target, name, receiver) as unknown
      },
    })
    const contract = createLogicalContractSource(watched)
    expect(reads).toBe(0)
    const first = contract()
    expect(first).toEqual(projectLogicalSchemaContract(registry))
    const compiled = reads
    expect(compiled).toBeGreaterThan(0)
    expect(contract()).toBe(first)
    expect(reads).toBe(compiled)
  })
})
