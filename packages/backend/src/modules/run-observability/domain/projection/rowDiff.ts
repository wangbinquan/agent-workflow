// RFC-633 §4 step 3 — what a re-projection changes. Rows are compared by their identity
// (kind, row key) and then by every value, so a unit that ran one more node writes the rows of
// that node and nothing else (design §3.7: no whole-unit rewrite every few seconds).

import { factIdentity, type ProjectedFactRow, type ProjectedViewerRow } from './rows'

export interface FactRowDiff {
  readonly insert: readonly ProjectedFactRow[]
  readonly update: readonly ProjectedFactRow[]
  /** Identities of rows that are no longer there. */
  readonly remove: readonly Pick<ProjectedFactRow, 'kind' | 'rowKey' | 'kVariant'>[]
}

/** Values compared as stored: undefined and null are the same; JSON values by their text. */
function normalized(value: unknown): unknown {
  if (value === undefined) return null
  if (value !== null && typeof value === 'object') return stableJson(value)
  return value
}

/** JSON text with object keys sorted, so two equal values always compare equal. */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`
}

export function sameRow(a: object, b: object): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    const left = normalized((a as Record<string, unknown>)[key])
    const right = normalized((b as Record<string, unknown>)[key])
    if (left !== right) return false
  }
  return true
}

export function diffFactRows(
  existing: readonly ProjectedFactRow[],
  next: readonly ProjectedFactRow[],
): FactRowDiff {
  const before = new Map(existing.map((row) => [factIdentity(row), row]))
  const insert: ProjectedFactRow[] = []
  const update: ProjectedFactRow[] = []
  const seen = new Set<string>()
  for (const row of next) {
    const identity = factIdentity(row)
    if (seen.has(identity)) throw new Error(`duplicate projection row ${row.kind}/${row.rowKey}`)
    seen.add(identity)
    const old = before.get(identity)
    if (old === undefined) insert.push(row)
    else if (!sameRow(old, row)) update.push(row)
  }
  const remove = existing
    .filter((row) => !seen.has(factIdentity(row)))
    .map((row) => ({ kind: row.kind, rowKey: row.rowKey, kVariant: row.kVariant ?? '' }))
  return { insert, update, remove }
}

export interface ViewerDiff {
  readonly insert: readonly ProjectedViewerRow[]
  readonly remove: readonly ProjectedViewerRow[]
}

const viewerIdentity = (row: ProjectedViewerRow) => `${row.userId}\u0000${row.role}`

export function diffViewers(
  existing: readonly ProjectedViewerRow[],
  next: readonly ProjectedViewerRow[],
): ViewerDiff {
  const before = new Set(existing.map(viewerIdentity))
  const after = new Set(next.map(viewerIdentity))
  return {
    insert: next.filter((row) => !before.has(viewerIdentity(row))),
    remove: existing.filter((row) => !after.has(viewerIdentity(row))),
  }
}

export const isEmptyDiff = (diff: FactRowDiff): boolean =>
  diff.insert.length === 0 && diff.update.length === 0 && diff.remove.length === 0
