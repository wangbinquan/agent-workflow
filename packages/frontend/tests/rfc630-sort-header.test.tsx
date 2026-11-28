// RFC-630 design §9.3 / §13.2 (design/RFC-630-observability-scope-aspect-navigation/): the
// sortable column header shared by the observation tables ("按…看", the units and calls tables).
// What is locked here:
//   · `aria-sort` is written only on the column the table is sorted by;
//   · the button inside names the column and, on the sorted one, the direction, so the direction
//     is heard on focus; the arrow is decoration;
//   · clicking the sorted column flips it, clicking another one starts at that column's default
//     direction — largest first for numbers, A–Z for text (`nextSort`);
//   · the row names of every observation table are row headers (`<th scope="row">`), and the shared
//     `.data-table tbody th` reset makes them read as the row's first cell, not as a column title
//     (carried over from the deleted rfc371-v2-observation-layout test, RFC-630 WP9).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import i18n from '../src/i18n'
import { SortHeaderCell, nextSort, type SortState } from '../src/components/SortHeaderCell'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = (relative: string) => readFileSync(path.resolve(here, relative), 'utf8')

afterEach(cleanup)

const ascending = (label: string) => i18n.t('sortHeader.ascending', { label })
const descending = (label: string) => i18n.t('sortHeader.descending', { label })

function Header(props: { sort: SortState | null; onSort: (next: SortState) => void }) {
  return (
    <table className="data-table" aria-label="按 Agent 看">
      <thead>
        <tr>
          <SortHeaderCell label="Agent" sortKey="name" sort={props.sort} onSort={props.onSort} />
          <SortHeaderCell
            label="成本"
            sortKey="cost"
            sort={props.sort}
            onSort={props.onSort}
            numeric
          />
          <SortHeaderCell
            label="时长"
            sortKey="duration"
            sort={props.sort}
            onSort={props.onSort}
            numeric
            defaultDirection="asc"
          />
        </tr>
      </thead>
    </table>
  )
}

describe('nextSort', () => {
  test('another column starts at its default direction; the same column flips', () => {
    expect(nextSort(null, 'cost')).toEqual({ key: 'cost', direction: 'asc' })
    expect(nextSort(null, 'cost', 'desc')).toEqual({ key: 'cost', direction: 'desc' })
    expect(nextSort({ key: 'name', direction: 'desc' }, 'cost', 'desc')).toEqual({
      key: 'cost',
      direction: 'desc',
    })
    expect(nextSort({ key: 'cost', direction: 'desc' }, 'cost', 'desc')).toEqual({
      key: 'cost',
      direction: 'asc',
    })
    expect(nextSort({ key: 'cost', direction: 'asc' }, 'cost', 'desc')).toEqual({
      key: 'cost',
      direction: 'desc',
    })
  })
})

describe('SortHeaderCell', () => {
  test('aria-sort is only on the sorted column, with its direction', () => {
    const view = render(<Header sort={{ key: 'cost', direction: 'desc' }} onSort={vi.fn()} />)
    const headers = within(screen.getByRole('table')).getAllByRole('columnheader')
    expect(headers.map((header) => header.getAttribute('aria-sort'))).toEqual([
      null,
      'descending',
      null,
    ])
    view.rerender(<Header sort={{ key: 'name', direction: 'asc' }} onSort={vi.fn()} />)
    expect(
      within(screen.getByRole('table'))
        .getAllByRole('columnheader')
        .map((header) => header.getAttribute('aria-sort')),
    ).toEqual(['ascending', null, null])
    view.rerender(<Header sort={null} onSort={vi.fn()} />)
    expect(
      within(screen.getByRole('table'))
        .getAllByRole('columnheader')
        .every((header) => !header.hasAttribute('aria-sort')),
    ).toBe(true)
  })

  test('the button names the column, and the direction on the sorted one; the arrow is decoration', () => {
    render(<Header sort={{ key: 'cost', direction: 'desc' }} onSort={vi.fn()} />)
    const cost = screen.getByRole('button', { name: descending('成本') })
    expect(cost.closest('th')!.getAttribute('aria-sort')).toBe('descending')
    expect(screen.getByRole('button', { name: 'Agent' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '时长' })).toBeTruthy()
    const icon = cost.querySelector('.data-table__sort-icon')!
    expect(icon.getAttribute('aria-hidden')).toBe('true')
    expect(icon.textContent).toBe('▼')
    expect(
      screen.getByRole('button', { name: 'Agent' }).querySelector('.data-table__sort-icon')!
        .textContent,
    ).toBe('↕')
    cleanup()
    render(<Header sort={{ key: 'name', direction: 'asc' }} onSort={vi.fn()} />)
    expect(screen.getByRole('button', { name: ascending('Agent') })).toBeTruthy()
    expect(screen.getByRole('button', { name: ascending('Agent') }).textContent).toBe('Agent▲')
  })

  test('clicking toggles the sorted column and starts another at its default direction', () => {
    const onSort = vi.fn()
    const view = render(<Header sort={{ key: 'cost', direction: 'desc' }} onSort={onSort} />)
    // The sorted column flips.
    fireEvent.click(screen.getByRole('button', { name: descending('成本') }))
    expect(onSort).toHaveBeenLastCalledWith({ key: 'cost', direction: 'asc' })
    // Text starts A–Z; a number column largest first; an explicit default wins.
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }))
    expect(onSort).toHaveBeenLastCalledWith({ key: 'name', direction: 'asc' })
    fireEvent.click(screen.getByRole('button', { name: '时长' }))
    expect(onSort).toHaveBeenLastCalledWith({ key: 'duration', direction: 'asc' })
    view.rerender(<Header sort={{ key: 'name', direction: 'asc' }} onSort={onSort} />)
    fireEvent.click(screen.getByRole('button', { name: '成本' }))
    expect(onSort).toHaveBeenLastCalledWith({ key: 'cost', direction: 'desc' })
    fireEvent.click(screen.getByRole('button', { name: ascending('Agent') }))
    expect(onSort).toHaveBeenLastCalledWith({ key: 'name', direction: 'desc' })
  })

  test('a number column is aligned like the numbers under it; styles use tokens only', () => {
    render(<Header sort={null} onSort={vi.fn()} />)
    const [name, cost] = within(screen.getByRole('table')).getAllByRole('columnheader')
    expect(name!.className).toBe('data-table__sort')
    expect(cost!.className).toBe('data-table__sort viz-num')
    expect(cost!.getAttribute('scope')).toBe('col')
    const css = source('../src/styles.css')
    const rules = [...css.matchAll(/\n(\.data-table__sort[^{]*)\{([^}]*)\}/g)]
    expect(rules.length).toBeGreaterThanOrEqual(5)
    for (const [, selector, body] of rules)
      expect([selector, /#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(body!)]).toEqual([selector, false])
    expect(/#[0-9a-fA-F]{6}\b|rgba?\(/.test(source('../src/components/SortHeaderCell.tsx'))).toBe(
      false,
    )
  })
})

// Locks the shared reset that makes a row header (`<th scope="row">`, the name cell of every
// observation table) read as a body cell: agent and model names keep their own case and wrap.
// Carries over a scenario of the deleted rfc371-v2-observation-layout test (RFC-630 WP9).
describe('the row header of a data table (carried over)', () => {
  /** The declarations of the one rule whose selector list is exactly `selector`. */
  function rule(css: string, selector: string): string {
    const start = css.indexOf(`\n${selector} {`)
    expect(start, `missing rule ${selector}`).toBeGreaterThanOrEqual(0)
    return css.slice(start, css.indexOf('}', start))
  }

  test('a row header is a body cell, not a column title; compact tables keep their smaller cells', () => {
    const css = source('../src/styles.css')
    const header = rule(css, '.data-table tbody th')
    expect(header).toContain('text-transform: none;')
    expect(header).toContain('letter-spacing: normal;')
    expect(header).toContain('white-space: normal;')
    expect(header).toContain('color: inherit;')
    expect(header).toContain('font-size: 14px;')
    // Later and as specific: the compact modifier wins over the reset.
    expect(css.indexOf('\n.data-table--compact tbody th {')).toBeGreaterThan(
      css.indexOf('\n.data-table tbody th {'),
    )
    expect(rule(css, '.data-table--compact tbody th')).toContain('font-size: var(--font-sm);')
    expect(rule(css, '.data-table tbody tr:last-child th')).toContain('border-bottom: none;')
  })
})
