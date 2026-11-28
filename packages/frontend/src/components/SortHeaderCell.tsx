// RFC-630 §9.3 — a sortable column header of a `.data-table` (`.data-table__sort`).
//
//   <th scope="col" class="data-table__sort[ viz-num]" aria-sort="ascending|descending"?>
//     <button type="button" class="data-table__sort-button" aria-label="成本，降序">
//       成本 <span class="data-table__sort-icon" aria-hidden="true">▼|▲|↕</span>
//     </button>
//   </th>
//
// `aria-sort` is written only on the column the table is sorted by — a header
// that says "none" on every other column is noise to a screen reader. The
// button inside names the column and, on the sorted one, the direction, so the
// direction is heard on focus even where `aria-sort` is not announced. The
// arrow is decoration.
//
// Clicking the sorted column flips its direction; clicking another column sorts
// by it in that column's default direction (`nextSort`). Numbers default to
// the largest first, text to A–Z.

import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'

export type SortDirection = 'asc' | 'desc'

export interface SortState {
  readonly key: string
  readonly direction: SortDirection
}

/** The sort after clicking the column `key`: the same column flips, another one starts at its default. */
export function nextSort(
  current: SortState | null,
  key: string,
  defaultDirection: SortDirection = 'asc',
): SortState {
  if (current === null || current.key !== key) return { key, direction: defaultDirection }
  return { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
}

export interface SortHeaderCellProps {
  /** The column title. */
  label: string
  /** The key this column sorts by. */
  sortKey: string
  /** The table's current sort; null when it is in its natural order. */
  sort: SortState | null
  onSort: (next: SortState) => void
  /** A number column: aligned right, and the first click sorts largest first. */
  numeric?: boolean
  /** Overrides the direction of the first click (default: `desc` for numbers, `asc` otherwise). */
  defaultDirection?: SortDirection
  testid?: string
}

const ICON: Record<SortDirection, string> = { asc: '▲', desc: '▼' }

export function SortHeaderCell(props: SortHeaderCellProps): ReactElement {
  const { t } = useTranslation()
  const active = props.sort !== null && props.sort.key === props.sortKey ? props.sort : null
  const first = props.defaultDirection ?? (props.numeric === true ? 'desc' : 'asc')
  const name =
    active === null
      ? props.label
      : active.direction === 'asc'
        ? t('sortHeader.ascending', { label: props.label })
        : t('sortHeader.descending', { label: props.label })
  return (
    <th
      scope="col"
      className={props.numeric === true ? 'data-table__sort viz-num' : 'data-table__sort'}
      aria-sort={
        active === null ? undefined : active.direction === 'asc' ? 'ascending' : 'descending'
      }
      data-testid={props.testid}
    >
      <button
        type="button"
        className="data-table__sort-button"
        aria-label={name}
        onClick={() => props.onSort(nextSort(props.sort, props.sortKey, first))}
      >
        <span>{props.label}</span>
        <span className="data-table__sort-icon" aria-hidden="true">
          {active === null ? '↕' : ICON[active.direction]}
        </span>
      </button>
    </th>
  )
}
