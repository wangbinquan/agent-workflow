// RFC-704 T2b: Shared zero-loss database snapshot helper for S15 dual-engine golden suites.
// Caches per-connection table lists, short-circuits unchanged SQLite snapshots via `total_changes()`,
// and probes non-empty tables in `<= 64`-table `UNION ALL EXISTS` chunks so unchanged/empty tables
// do not incur 255 sequential `SELECT *` round-trips per `before`/`after` call while preserving
// each helper's exact `serializeRow` contract and deletion diffs when tables become empty.
import { sql } from 'drizzle-orm'
import type { ProviderHarness } from './eachProvider'

interface RawExecute {
  execute(query: ReturnType<typeof sql.raw>): Promise<Iterable<unknown>>
}

export type GoldenRowSerializer = (row: unknown) => string

export const GOLDEN_NON_EMPTY_PROBE_CHUNK_SIZE = 64

interface SqliteSnapshotCacheEntry {
  readonly totalChanges: number
  readonly serializeRow: GoldenRowSerializer
  readonly snapshot: Record<string, string[]>
}

const tableNamesCache = new WeakMap<object, readonly string[]>()
const sqliteSnapshotCache = new WeakMap<object, SqliteSnapshotCacheEntry>()

function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''")
}

function escapeSqlIdentifier(value: string): string {
  return value.replaceAll('"', '""')
}

export function buildNonEmptyTablesProbeSql(tables: readonly string[]): string {
  return tables
    .map(
      (name) =>
        `SELECT CAST('${escapeSqlString(name)}' AS TEXT) AS name WHERE EXISTS (SELECT 1 FROM "${escapeSqlIdentifier(name)}")`,
    )
    .join(' UNION ALL ')
}

export async function listGoldenTableNames(harness: ProviderHarness): Promise<readonly string[]> {
  const key: object =
    harness.applicationBinding.provider === 'sqlite'
      ? harness.applicationBinding.db.$client
      : (harness.applicationBinding.db as unknown as object)
  const cached = tableNamesCache.get(key)
  if (cached !== undefined) return cached

  let names: string[]
  if (harness.applicationBinding.provider === 'sqlite') {
    const rows = harness.applicationBinding.db.$client
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
    names = rows.map((row) => row.name)
  } else {
    const rows = await (harness.applicationBinding.db as unknown as RawExecute).execute(
      sql.raw(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name",
      ),
    )
    names = [...rows].map((row) => (row as { name: string }).name)
  }
  const frozen = Object.freeze(names)
  tableNamesCache.set(key, frozen)
  return frozen
}

export async function findNonEmptyTables(
  harness: ProviderHarness,
  names: readonly string[],
): Promise<string[]> {
  if (names.length === 0) return []
  const nonEmpty: string[] = []
  const isSqlite = harness.applicationBinding.provider === 'sqlite'
  for (let start = 0; start < names.length; start += GOLDEN_NON_EMPTY_PROBE_CHUNK_SIZE) {
    const chunk = names.slice(start, start + GOLDEN_NON_EMPTY_PROBE_CHUNK_SIZE)
    const probeSql = buildNonEmptyTablesProbeSql(chunk)
    const rows = isSqlite
      ? (harness.applicationBinding.db.$client.query(probeSql).all() as { name: string }[])
      : ([
          ...(await (harness.applicationBinding.db as unknown as RawExecute).execute(
            sql.raw(probeSql),
          )),
        ] as { name: string }[])
    for (const row of rows) nonEmpty.push(row.name)
  }
  return nonEmpty
}

export function readSqliteTotalChanges(harness: ProviderHarness): number {
  if (harness.applicationBinding.provider !== 'sqlite') return -1
  const row = harness.applicationBinding.db.$client.query('SELECT total_changes() AS n').get() as {
    n: number
  } | null
  return Number(row?.n ?? -1)
}

export async function dumpGoldenDb(
  harness: ProviderHarness,
  serializeRow: GoldenRowSerializer,
): Promise<Record<string, string[]>> {
  const isSqlite = harness.applicationBinding.provider === 'sqlite'
  const sqliteTotalChanges = readSqliteTotalChanges(harness)
  if (isSqlite) {
    const client = harness.applicationBinding.db.$client
    const cached = sqliteSnapshotCache.get(client)
    if (
      cached &&
      cached.totalChanges === sqliteTotalChanges &&
      cached.serializeRow === serializeRow
    ) {
      return cached.snapshot
    }
  }

  const names = await listGoldenTableNames(harness)
  const out: Record<string, string[]> = {}
  for (const name of names) out[name] = []

  const nonEmpty = await findNonEmptyTables(harness, names)
  for (const name of nonEmpty) {
    const quoted = escapeSqlIdentifier(name)
    let rows: unknown[]
    if (isSqlite) {
      rows = harness.applicationBinding.db.$client.query(`SELECT * FROM "${quoted}"`).all()
    } else {
      rows = [
        ...(await (harness.applicationBinding.db as unknown as RawExecute).execute(
          sql.raw(`SELECT * FROM "${quoted}"`),
        )),
      ]
    }
    out[name] = rows.map(serializeRow).sort()
  }

  if (isSqlite && sqliteTotalChanges >= 0) {
    sqliteSnapshotCache.set(harness.applicationBinding.db.$client, {
      totalChanges: sqliteTotalChanges,
      serializeRow,
      snapshot: out,
    })
  }
  return out
}

export function diffGoldenDb(
  before: Record<string, string[]>,
  after: Record<string, string[]>,
): Record<string, { removed: string[]; added: string[] }> {
  const out: Record<string, { removed: string[]; added: string[] }> = {}
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = new Set(before[name] ?? [])
    const a = new Set(after[name] ?? [])
    const removed = [...b].filter((row) => !a.has(row))
    const added = [...a].filter((row) => !b.has(row))
    if (removed.length + added.length > 0) out[name] = { removed, added }
  }
  return out
}
