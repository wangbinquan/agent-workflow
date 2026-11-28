// RFC-371: a common button alignment rule collapsed the real lane track to 2px; the lanes must
// keep one real, shared time axis.
// RFC-630 §5.4 / design §9.3 (design/RFC-630-observability-scope-aspect-navigation/): the swimlane
// is the "whole process" timeline of a task or case. What is locked here:
//   · a lane holds several segments (parallel or repeated executions in one stage), each placed on
//     the shared axis and each its own button;
//   · the ruler is the caller's `formatTick`, no longer a fixed "+N s";
//   · an unfinished segment runs to the end of the axis and is drawn open-ended;
//   · a waiting segment is always the hatched `wait` fill, whatever fill it was given;
//   · a failed execution carries a ✕ mark and a ring, not only a colour;
//   · hovering or focusing a segment shows its description and detail in the readout line;
//   · the same segments are in a data table behind a <details> toggle;
//   · the component's styles live in styles.css, not in a file of its own.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import i18n from '../src/i18n'
import {
  ExecutionSwimlane,
  swimlaneGeometry,
  swimlaneTicks,
  type ExecutionSwimlaneRow,
} from '../src/components/ExecutionSwimlane'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = (relative: string) => readFileSync(path.resolve(here, relative), 'utf8')

afterEach(cleanup)

const rows: ExecutionSwimlaneRow[] = [
  {
    id: 'design',
    label: 'Design',
    segments: [
      {
        id: 'design-1',
        start: 1000,
        end: 3000,
        fill: 'cat-1',
        kind: 'run',
        description: 'First run, 2 s',
        detail: ['analyst · gpt', '1.2k Token'],
      },
      {
        id: 'design-2',
        start: 3500,
        end: 4500,
        fill: 'cat-2',
        kind: 'run',
        failed: true,
        description: 'Rework, 1 s, failed',
        detail: ['E_TIMEOUT'],
      },
    ],
  },
  {
    id: 'review',
    label: 'Review',
    segments: [
      {
        id: 'review-wait',
        start: 2000,
        end: 3500,
        fill: 'cat-3',
        kind: 'wait',
        description: 'Review round 1, 1.5 s',
      },
    ],
  },
  {
    id: 'fix',
    label: 'Fix',
    segments: [
      {
        id: 'fix-1',
        start: 4000,
        end: null,
        fill: 'cat-1',
        kind: 'run',
        description: 'First run, still running',
        detail: ['fixer · gpt'],
      },
    ],
  },
]

function renderLanes(onSelect = vi.fn()) {
  render(
    <ExecutionSwimlane
      label="Process"
      rowHeading="Stage"
      timeHeading="Time"
      from={1000}
      to={5000}
      formatTick={(time) => `t${time}`}
      rows={rows}
      legend={[
        { key: 'first', label: 'First run', fill: 'cat-1' },
        { key: 'wait', label: 'Waiting', fill: 'wait' },
      ]}
      onSelect={onSelect}
      testid="lanes"
    />,
  )
  return onSelect
}

const segment = (name: string) => screen.getByRole('button', { name })

describe('ExecutionSwimlane', () => {
  test('a lane holds several executions, each placed on the one shared axis', () => {
    renderLanes()
    const lanes = screen.getByRole('table', { name: 'Process' })
    const design = within(lanes).getByRole('row', { name: /Design/ })
    const buttons = within(design).getAllByRole('button')
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      'First run, 2 s',
      'Rework, 1 s, failed',
    ])
    expect([buttons[0]!.style.left, buttons[0]!.style.width]).toEqual(['0%', '50%'])
    expect([buttons[1]!.style.left, buttons[1]!.style.width]).toEqual(['62.5%', '25%'])
    expect(buttons[0]!.className).toBe('execution-swimlane__seg viz-fill--cat-1')
    expect(buttons[1]!.className).toBe('execution-swimlane__seg viz-fill--cat-2')
    // The axis is shared: the review wait starts where its time is, in its own lane.
    expect(segment('Review round 1, 1.5 s').style.left).toBe('25%')
  })

  test('the ruler is the caller’s formatter at the start, the quarters and the end', () => {
    renderLanes()
    const ticks = [...document.querySelectorAll('.execution-swimlane__axis span')]
    expect(ticks.map((tick) => tick.textContent)).toEqual([
      't1000',
      't2000',
      't3000',
      't4000',
      't5000',
    ])
    expect(document.querySelector('.execution-swimlane__axis')!.getAttribute('aria-hidden')).toBe(
      'true',
    )
    expect(swimlaneTicks(0, 400)).toEqual([0, 100, 200, 300, 400])
    // An empty axis still has a width, so nothing divides by zero.
    expect(swimlaneTicks(7, 7)).toEqual([7, 7.25, 7.5, 7.75, 8])
  })

  test('an unfinished segment runs to the end of the axis and is drawn open-ended', () => {
    renderLanes()
    const running = segment('First run, still running')
    expect([running.style.left, running.style.width]).toEqual(['75%', '25%'])
    expect(running.getAttribute('data-open')).toBe('true')
    expect(segment('First run, 2 s').hasAttribute('data-open')).toBe(false)
    // `open` with a known end (a wait still going "until now") is open-ended too.
    expect(swimlaneGeometry({ start: 2000, end: 3000, open: true }, 1000, 5000)).toEqual({
      left: 25,
      width: 25,
      openEnded: true,
    })
    // Times outside the axis are clamped to it; an instant has no width.
    expect(swimlaneGeometry({ start: 0, end: 9000 }, 1000, 5000)).toEqual({
      left: 0,
      width: 100,
      openEnded: false,
    })
    expect(swimlaneGeometry({ start: 5000, end: 5000 }, 1000, 5000)).toEqual({
      left: 100,
      width: 0,
      openEnded: false,
    })
  })

  test('waiting is always the hatched fill, whatever fill it was given', () => {
    renderLanes()
    const wait = segment('Review round 1, 1.5 s')
    expect(wait.className).toBe('execution-swimlane__seg viz-fill--wait')
    expect(wait.getAttribute('data-kind')).toBe('wait')
    expect(segment('First run, 2 s').getAttribute('data-kind')).toBe('run')
    // The legend names the hatch next to the execution fills.
    const legend = screen.getByTestId('lanes').querySelector('.viz-legend')!
    expect(
      [...legend.querySelectorAll('.viz-legend__swatch')].map((swatch) => swatch.className),
    ).toEqual(['viz-legend__swatch viz-fill--cat-1', 'viz-legend__swatch viz-fill--wait'])
    expect(legend.textContent).toBe('First runWaiting')
  })

  test('a failed execution has a mark that does not depend on colour', () => {
    renderLanes()
    const failed = segment('Rework, 1 s, failed')
    expect(failed.getAttribute('data-failed')).toBe('true')
    const mark = failed.querySelector('.execution-swimlane__failed')!
    expect(mark.textContent).toBe('✕')
    expect(mark.getAttribute('aria-hidden')).toBe('true')
    expect(segment('First run, 2 s').querySelector('.execution-swimlane__failed')).toBeNull()
    expect(segment('First run, 2 s').hasAttribute('data-failed')).toBe(false)
  })

  test('hover and focus show the description and detail in the readout; a click selects', () => {
    const onSelect = renderLanes()
    const readout = screen.getByTestId('lanes').querySelector('.viz-readout')!
    expect(readout.getAttribute('aria-live')).toBe('polite')
    expect(readout.textContent).toBe('')
    fireEvent.focus(segment('First run, 2 s'))
    expect(readout.textContent).toBe('First run, 2 s · analyst · gpt · 1.2k Token')
    fireEvent.blur(segment('First run, 2 s'))
    expect(readout.textContent).toBe('')
    fireEvent.mouseEnter(segment('Review round 1, 1.5 s'))
    expect(readout.textContent).toBe('Review round 1, 1.5 s')
    fireEvent.mouseLeave(segment('Review round 1, 1.5 s'))
    expect(readout.textContent).toBe('')
    const failed = segment('Rework, 1 s, failed')
    fireEvent.click(failed)
    expect(onSelect).toHaveBeenCalledWith('design-2', failed)
    expect(failed.getAttribute('data-selectable')).toBe('true')
  })

  test('the same segments are in a data table behind a toggle', () => {
    renderLanes()
    const t = i18n.t.bind(i18n)
    const summary = screen.getByText(t('executionSwimlane.tableSummary'))
    expect(summary.tagName).toBe('SUMMARY')
    expect(summary.closest('details')!.className).toBe('viz-table-toggle')
    const table = screen.getByRole('table', {
      name: t('executionSwimlane.tableName', { label: 'Process' }),
    })
    expect(
      within(table)
        .getAllByRole('row')
        .map((row) => row.textContent),
    ).toEqual([
      `Stage${t('executionSwimlane.kind')}${t('executionSwimlane.start')}${t('executionSwimlane.end')}${t('executionSwimlane.detail')}`,
      `Design${t('executionSwimlane.kindRun')}t1000t3000First run, 2 s · analyst · gpt · 1.2k Token`,
      `Design${t('executionSwimlane.kindRunFailed')}t3500t4500Rework, 1 s, failed · E_TIMEOUT`,
      `Review${t('executionSwimlane.kindWait')}t2000t3500Review round 1, 1.5 s`,
      `Fix${t('executionSwimlane.kindRun')}t4000${t('executionSwimlane.ongoing')}First run, still running · fixer · gpt`,
    ])
  })

  test('lanes without any segment keep their rows but show no ruler and no table', () => {
    const { container } = render(
      <ExecutionSwimlane
        label="Process"
        rowHeading="Stage"
        timeHeading="Time"
        from={1791090812729}
        to={1791090812730}
        formatTick={String}
        rows={[{ id: 'empty', label: 'Agent A', segments: [] }]}
      />,
    )
    expect(screen.getByRole('row', { name: /Agent A/ })).toBeTruthy()
    expect(container.querySelector('.execution-swimlane__axis')).toBeNull()
    expect(container.querySelector('.execution-swimlane__seg')).toBeNull()
    expect(container.querySelector('details')).toBeNull()
    expect(container.querySelector('.viz-legend')).toBeNull()
  })

  test('the styles live in styles.css: a real track, the hatch, the failed ring and the open end', () => {
    expect(existsSync(path.resolve(here, '../src/components/ExecutionSwimlane.css'))).toBe(false)
    expect(source('../src/components/ExecutionSwimlane.tsx')).not.toMatch(/import\s+'[^']*\.css'/)
    const css = source('../src/styles.css')
    // The last rule whose selector list ends with `selector` (a shared `:hover, :focus-visible`
    // rule comes before the one that only the focused segment has).
    const rule = (selector: string) => {
      const start = css.lastIndexOf(`\n${selector} {`)
      expect(start, `missing rule ${selector}`).toBeGreaterThanOrEqual(0)
      return css.slice(start, css.indexOf('}', start))
    }
    // RFC-371: the track is a block as wide as its cell, never collapsed by a button rule.
    const track = rule('.execution-swimlane__track')
    expect(track).toContain('display: block;')
    expect(track).toContain('width: 100%;')
    expect(rule('.execution-swimlane__seg')).toContain('position: absolute;')
    expect(rule('.execution-swimlane__seg[data-failed]')).toContain('box-shadow: inset')
    expect(rule('.execution-swimlane__seg[data-open]')).toContain('dashed')
    expect(rule('.execution-swimlane__seg:focus-visible')).toContain(
      'outline-offset: var(--focus-ring-offset-inset);',
    )
    expect(rule('.viz-fill--wait')).toContain('repeating-linear-gradient(')
  })
})
