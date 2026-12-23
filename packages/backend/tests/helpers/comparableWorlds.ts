// RFC-294 AC-16 — compares what two databases hold after "the same" business action.
//
// Why this file exists: "a replayed attempt ends like one that succeeded at once" has to be judged on every row, count,
// event and receipt, and the two worlds draw their own ids and clocks. Masking every id would hide a row that refers to
// the wrong one, so an id (or a digest) is replaced by the places it occurs in: two worlds compare equal exactly when
// their rows refer to each other in the same way. Wall-clock values become a mark.
import { createHash } from 'node:crypto'
import type { ProviderDatabaseHarness, ProviderHarness } from './eachProvider'
import { dumpGoldenDb } from './goldenDbSnapshot'

export type RowsByTable = Readonly<Record<string, readonly string[]>>

const TOKEN = /(?<![0-9A-Za-z])(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{64})(?![0-9A-Za-z])/g

/** One canonical text per row: keys sorted, bytes as text, bigints as numbers. */
function rowText(row: unknown): string {
  const plain = (value: unknown): unknown => {
    if (typeof value === 'bigint') return Number(value)
    if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('utf8')}`
    if (value instanceof Date) return value.getTime()
    if (Array.isArray(value)) return value.map(plain)
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, inner]) => [key, plain(inner)]),
      )
    return value
  }
  return JSON.stringify(plain(row))
}

/** Every row of every table of this database. */
export async function databaseRows(harness: ProviderDatabaseHarness): Promise<RowsByTable> {
  return await dumpGoldenDb(harness as ProviderHarness, rowText)
}

/** SQLite keeps each database's own identity and migration history beside the business tables (PostgreSQL: own schema). */
const PER_DATABASE = /^(?:aw_meta_|__drizzle_migrations$)/

/**
 * A run's `seq` comes from an engine sequence, and PostgreSQL does not hand back the number a rolled-back attempt drew:
 * the order of the runs must be equal, the numbers may have gaps.
 */
const SEQUENCED = new Set(['node_runs', 'node_run_seq_allocations'])
function ranked<T extends Record<string, unknown>>(rows: readonly T[]): T[] {
  const order = [...new Set(rows.map((row) => Number(row['seq'])))].sort((a, b) => a - b)
  return rows.map((row) => ({ ...row, seq: order.indexOf(Number(row['seq'])) + 1 }))
}

/** The rows with ids and digests replaced by where they occur, clocks masked; tables without rows are dropped. */
export function comparableRows(rows: RowsByTable): Record<string, string[]> {
  const places = new Map<string, Map<string, number>>()
  const tables = Object.entries(rows).filter(
    ([table, list]) => list.length > 0 && !PER_DATABASE.test(table),
  )
  const parsed = tables.map(([table, list]) => {
    const parsedRows = list.map((text) => JSON.parse(text) as Record<string, unknown>)
    return [table, SEQUENCED.has(table) ? ranked(parsedRows) : parsedRows] as const
  })
  for (const [table, list] of parsed)
    for (const row of list)
      for (const [column, value] of Object.entries(row))
        for (const [token] of JSON.stringify(value ?? null).matchAll(TOKEN)) {
          const seen = places.get(token) ?? new Map<string, number>()
          const place = `${table}.${column}`
          seen.set(place, (seen.get(place) ?? 0) + 1)
          places.set(token, seen)
        }
  const label = (token: string): string => {
    const where = [...(places.get(token) ?? [])].map(([place, count]) => `${place}×${count}`).sort()
    const digest = createHash('sha256').update(where.join('\n')).digest('hex').slice(0, 12)
    return `<${token.length === 26 ? 'id' : 'digest'} ${digest}>`
  }
  const masked = (text: string): string => maskClocks(text.replace(TOKEN, label))
  return Object.fromEntries(
    parsed.map(([table, list]) => [table, list.map((row) => masked(JSON.stringify(row))).sort()]),
  )
}

const maskClocks = (text: string): string =>
  text
    // A run's envelope nonce: random, and nothing refers to it.
    .replace(/\b[0-9a-f]{16}\b/g, '<nonce>')
    .replace(/\b1[7-9]\d{11}\b/g, '0')
    .replace(/20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<time>')
    .replace(/\/[^"\s]*?\/aw-[^/"\s\\]+/g, '<tmp>')

/** A response, a frame list or a signal list with ids numbered by first appearance, run numbers ranked, clocks masked. */
export function comparableValue(value: unknown): unknown {
  const seen = new Map<string, string>()
  const rank = (inner: unknown): unknown => {
    if (inner === null || typeof inner !== 'object') return inner
    if (Array.isArray(inner)) {
      const sequenced = inner.every(
        (item) => typeof (item as { seq?: unknown } | null)?.seq === 'number',
      )
      return (sequenced ? ranked(inner as Record<string, unknown>[]) : inner).map(rank)
    }
    // Keys sorted: a stored receipt lists them in another order than a fresh one, and the numbering must not see that.
    return Object.fromEntries(
      Object.entries(inner)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, rank(item)]),
    )
  }
  const text = (JSON.stringify(rank(value)) ?? 'null').replace(TOKEN, (token) => {
    if (!seen.has(token)) seen.set(token, `<${token.length === 26 ? 'id' : 'digest'}${seen.size}>`)
    return seen.get(token)!
  })
  return JSON.parse(maskClocks(text)) as unknown
}
