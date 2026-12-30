// RFC-746 D — rows of any table, made from the schema contract, for cases that go through all of them.
import type { Database } from 'bun:sqlite'
import { getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'
import type { LogicalTableContract } from '@/platform/persistence/schemaContract'
import type { UnstorableTextRow } from '@/platform/persistence/unstorableText'

export function contractTable(id: string): LogicalTableContract {
  const table = getLogicalSchemaContract().tables.find((candidate) => candidate.id === id)
  if (table === undefined) throw new Error(`the schema has no table ${id}`)
  return table
}

/**
 * A row that has a value in every column that needs one, by column name. The number makes its texts and numbers, and with
 * them its key, differ from those of another row. Outside the key a column with a fixed set of values gets the first of them.
 */
export function contractRow(
  table: LogicalTableContract,
  number: number,
  values: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return Object.fromEntries(
    table.columns.map(({ name, nullable, logicalCodec, enumValues }): [string, unknown] => {
      if (name in values) return [name, values[name]]
      if (nullable) return [name, null]
      if (enumValues.length > 0 && !table.migrationKey.includes(name)) return [name, enumValues[0]]
      switch (logicalCodec) {
        case 'boolean':
          return [name, 0]
        case 'epoch-milliseconds':
        case 'integer':
        case 'real':
          return [name, number]
        case 'json-text':
          return [name, '{}']
        case 'opaque-bytes':
          return [name, new Uint8Array([number])]
        case 'text':
        case 'text-identity':
          return [name, `${name}-${number}`]
      }
    }),
  )
}

/**
 * Puts a row into a SQLite database as it is. A text goes in as its bytes: the database client replaces a NUL in a text it is
 * given, and versions before RFC-746 did not.
 */
export function insertAsItIs(
  sqlite: Database,
  table: LogicalTableContract,
  row: Readonly<Record<string, unknown>>,
): void {
  const names = table.columns.map(({ name }) => `"${name}"`)
  const values = table.columns.map(({ name }) => row[name])
  const places = values.map((value) => (typeof value === 'string' ? 'CAST(? AS TEXT)' : '?'))
  sqlite
    .query(`INSERT INTO "${table.sourceTable}" (${names.join(', ')}) VALUES (${places.join(', ')})`)
    .run(
      ...values.map((value) =>
        typeof value === 'string' ? Buffer.from(value) : (value as number | null | Uint8Array),
      ),
    )
}

/** One line per row, so that a difference shows the row and the order does not matter. */
export function rowLines(rows: readonly UnstorableTextRow[]): string[] {
  return rows
    .map(({ table, key, columns }) => `${table} ${JSON.stringify(key)} ${columns.join()}`)
    .sort()
}
