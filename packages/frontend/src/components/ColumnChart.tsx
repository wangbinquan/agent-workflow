// RFC-616 §11.2 — one measure over an ordered category (`.column-chart`):
// comments per review round, assignments per workgroup round.
//
// Every column is a button carrying its exact value in its accessible name and
// printed above the bar; hovering or focusing it repeats the value, with the
// column's note, in the readout line. A plain chart is one series, so it has no
// legend: the card title names it.
//
// RFC-630 §9.3 adds two forms:
//   · a column without a sample (`value: null`) is a gap — a dashed outline on
//     the axis, never a zero-height bar — and is announced as having no sample;
//   · a column may be stacked from `parts` that add up to its value (Token by
//     class, executions by cause). The parts split the column in proportion to
//     their amounts, the first part at the bottom; every part's value is in the
//     column's name and readout, and a legend names the fills.
//
// A series over time can have dozens of columns (a day each over two months). From
// `COLUMN_CHART_DENSE_FROM` columns on the chart is drawn densely: thin columns that
// fit the card instead of scrolling, the value printed above the tallest column only
// (it gives the scale; a number above every column would collide), and every n-th
// label on the axis, always including the last column. Nothing is lost: every column
// is still a button whose name and readout carry its label, value and note.

import { useState, type CSSProperties, type ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import { niceAxis } from './chartAxis'
import { SegmentedBarLegend, type SegmentedBarPart, type VizFill } from './SegmentedBar'

export interface ColumnChartPart {
  readonly key: string
  readonly amount: number
  readonly fill: VizFill
  readonly label: string
  /** The part's own value, formatted; its share of the column when omitted. */
  readonly valueText?: string
}

export interface ColumnChartItem {
  readonly key: string
  readonly label: string
  /** null: no sample in this category — drawn as a gap, never as a zero. */
  readonly value: number | null
  readonly valueText: string
  /** Extra context for the readout, e.g. "21 个任务跑到这一轮". */
  readonly note?: string
  /** A stacked column: parts that add up to `value`. */
  readonly parts?: readonly ColumnChartPart[]
}

/** From this many columns on, the chart is drawn densely. */
export const COLUMN_CHART_DENSE_FROM = 16
/** About this many labels on the axis of a dense chart. */
const DENSE_TICKS = 7

/**
 * Which columns of a dense chart carry a label on the axis: every n-th, counted from the
 * last one, so the newest column is always named. Every column when the chart is not dense.
 */
export function columnChartTicks(count: number): boolean[] {
  if (count < COLUMN_CHART_DENSE_FROM) return Array.from({ length: count }, () => true)
  const step = Math.ceil(count / DENSE_TICKS)
  return Array.from({ length: count }, (_, index) => (count - 1 - index) % step === 0)
}

/** The first column that holds the largest value: the one a dense chart prints the value of. */
export function columnChartPeak(items: readonly ColumnChartItem[]): string | null {
  let peak: ColumnChartItem | null = null
  for (const item of items)
    if (item.value !== null && (peak === null || item.value > (peak.value ?? 0))) peak = item
  return peak?.key ?? null
}

export interface ColumnChartPartShare extends ColumnChartPart {
  /** Fraction of the column, 0–1. */
  readonly share: number
}

/** The drawn parts of a stacked column with their share of it; parts without an amount are left out. */
export function columnChartPartShares(parts: readonly ColumnChartPart[]): ColumnChartPartShare[] {
  const total = parts.reduce((sum, part) => sum + Math.max(0, part.amount), 0)
  if (total <= 0) return []
  return parts
    .filter((part) => part.amount > 0)
    .map((part) => ({ ...part, share: part.amount / total }))
}

/** Every part key once, in the order first met, with its label and fill: the legend of a stacked chart. */
export function columnChartLegendParts(items: readonly ColumnChartItem[]): SegmentedBarPart[] {
  const seen = new Map<string, SegmentedBarPart>()
  for (const item of items)
    for (const part of item.parts ?? []) {
      const known = seen.get(part.key)
      const amount = Math.max(0, part.amount)
      seen.set(
        part.key,
        known === undefined
          ? { key: part.key, label: part.label, fill: part.fill, amount, valueText: '' }
          : { ...known, amount: known.amount + amount },
      )
    }
  return [...seen.values()]
}

export function ColumnChart(props: {
  items: readonly ColumnChartItem[]
  /** Accessible name of the chart. */
  label: string
  testid?: string
}): ReactElement | null {
  const { t } = useTranslation()
  const [active, setActive] = useState<string | null>(null)
  const known = props.items
    .map((item) => item.value)
    .filter((value): value is number => value !== null)
  if (known.length === 0) return null
  const top = niceAxis(Math.max(...known)).top
  const partText = (part: ColumnChartPartShare) =>
    `${part.label} ${part.valueText ?? `${Math.round(part.share * 100)}%`}`
  const describe = (item: ColumnChartItem) => {
    const value = item.value === null ? t('columnChart.noSample') : item.valueText
    const parts = item.value === null ? [] : columnChartPartShares(item.parts ?? []).map(partText)
    return [`${item.label}: ${value}`, parts.join(', '), item.note ?? '']
      .filter((piece) => piece !== '')
      .join(' · ')
  }
  const shown = props.items.find((item) => item.key === active)
  const legend = columnChartLegendParts(props.items)
  const dense = props.items.length >= COLUMN_CHART_DENSE_FROM
  const ticks = columnChartTicks(props.items.length)
  const peak = dense ? columnChartPeak(props.items) : null
  return (
    <div className="column-chart-block" data-testid={props.testid}>
      {legend.length > 0 ? <SegmentedBarLegend parts={legend} layout="row" /> : null}
      <div
        className={dense ? 'column-chart column-chart--dense' : 'column-chart'}
        role="group"
        aria-label={props.label}
      >
        {props.items.map((item, index) => {
          const parts = item.value === null ? [] : columnChartPartShares(item.parts ?? [])
          return (
            <button
              key={item.key}
              type="button"
              className="column-chart__col"
              data-empty={item.value === null ? 'true' : undefined}
              data-peak={item.key === peak ? 'true' : undefined}
              aria-label={describe(item)}
              title={describe(item)}
              onMouseEnter={() => setActive(item.key)}
              onFocus={() => setActive(item.key)}
              onMouseLeave={() => setActive((current) => (current === item.key ? null : current))}
              onBlur={() => setActive((current) => (current === item.key ? null : current))}
            >
              <span className="column-chart__track" aria-hidden="true">
                {dense && item.key !== peak ? null : (
                  <span className="column-chart__value">{item.valueText}</span>
                )}
                {item.value === null ? (
                  <span className="column-chart__gap" />
                ) : parts.length > 0 ? (
                  <span
                    className="column-chart__bar column-chart__bar--stack"
                    style={{ '--ratio': Math.max(0, item.value) / top } as CSSProperties}
                  >
                    {parts.map((part) => (
                      <span
                        key={part.key}
                        className={`column-chart__part viz-fill--${part.fill}`}
                        data-part={part.key}
                        style={{ height: `${part.share * 100}%` }}
                      />
                    ))}
                  </span>
                ) : (
                  <span
                    className="column-chart__bar"
                    style={{ '--ratio': Math.max(0, item.value) / top } as CSSProperties}
                  />
                )}
              </span>
              <span
                className="column-chart__label"
                aria-hidden="true"
                data-tick={ticks[index] ? undefined : 'false'}
              >
                {item.label}
              </span>
            </button>
          )
        })}
      </div>
      <p className="viz-readout" aria-live="polite">
        {shown ? describe(shown) : ''}
      </p>
    </div>
  )
}
