// RFC-746 — what a row of a SQLite database holds that PostgreSQL cannot store, and the same row without it.
//
// No text of PostgreSQL holds U+0000. A text it reads as JSON cannot hold the escape of that character either, nor the escape
// of half a surrogate pair. Every other JSON column is plain text to it: there the escapes are ordinary characters, they move
// as they are, and a digest over such a text stays true.
import { cleanJsonText, replaceNul } from '@agent-workflow/shared'
import {
  decodeLogicalRow,
  encodeLogicalRow,
  type CanonicalLogicalRow,
} from './logicalDatabaseArtifact'
import type { LogicalTableContract } from './schemaContract'

/** Columns PostgreSQL reads as JSON although no check of their table says so: a query takes a member out of them. */
const JSON_READ_IN_SQL: ReadonlySet<string> = new Set([
  'task_definitions.workgroup_config_json',
  'task_workspaces.requested_source',
  'workflow_evaluations.snapshot_json',
])

/** Whether the server takes such a text into this table without a word. The query that reads it then fails, or passes it over. */
export function takesUnstorableText(table: LogicalTableContract): boolean {
  return table.columns.some(({ name }) => JSON_READ_IN_SQL.has(`${table.id}.${name}`))
}

/** A row with such text: where it is, and nothing of what it says. */
export interface UnstorableTextRow {
  readonly table: string
  /** The values of the table's migration key, in its order. */
  readonly key: readonly string[]
  readonly columns: readonly string[]
}

export interface StoredText {
  readonly column: string
  /** Its place among the columns of the table, and so among the values of a logical row. */
  readonly index: number
  /** PostgreSQL reads it as JSON. */
  readonly json: boolean
}

/** The columns of a table whose text PostgreSQL can refuse. */
export function storedTexts(table: LogicalTableContract): readonly StoredText[] {
  const checked = new Set(
    table.checks.flatMap(({ expression }) =>
      [...(expression ?? '').matchAll(/json_valid\("[a-z0-9_]+"\."([a-z0-9_]+)"\)/g)].map(
        ([, column]) => column!,
      ),
    ),
  )
  return table.columns.flatMap<StoredText>(({ name, logicalCodec }, index) => {
    if (logicalCodec === 'text' || logicalCodec === 'text-identity')
      return [{ column: name, index, json: false }]
    if (checked.has(name) || JSON_READ_IN_SQL.has(`${table.id}.${name}`))
      return [{ column: name, index, json: true }]
    return []
  })
}

function storable({ json }: StoredText, text: string): string {
  return json ? cleanJsonText(text) : replaceNul(text)
}

/** The columns of a row, given by name, whose text PostgreSQL refuses. */
export function unstorableColumns(
  texts: readonly StoredText[],
  row: Readonly<Record<string, unknown>>,
): string[] {
  return texts
    .filter((stored) => {
      const text = row[stored.column]
      return typeof text === 'string' && storable(stored, text) !== text
    })
    .map(({ column }) => column)
}

/** What else in a row has to change because its text did: the digests over it. Both sides go by column name. */
export type RecomputedColumns = (
  row: Readonly<Record<string, unknown>>,
) => Readonly<Record<string, unknown>>

/**
 * The row as PostgreSQL can store it, with `�` where it could not; the row itself when there is nothing to replace. The key
 * is replaced along with the column it comes from, so a reader of the source must go on from the row it read.
 */
export function storableRow(
  table: LogicalTableContract,
  texts: readonly StoredText[],
  row: CanonicalLogicalRow,
  recomputed: RecomputedColumns | null,
): CanonicalLogicalRow {
  const replaced: Record<string, string> = {}
  for (const stored of texts) {
    const value = row.values[stored.index]
    if (value?.type !== 'text') continue
    const text = storable(stored, value.value)
    if (text !== value.value) replaced[stored.column] = text
  }
  if (Object.keys(replaced).length === 0) return row
  const values = { ...decodeLogicalRow(table, row), ...replaced }
  return encodeLogicalRow(table, { ...values, ...recomputed?.(values) })
}
