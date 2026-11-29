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
// label on the axis, always including the last column, as many as the measured width
// has room for (the edge labels line up with the chart's edges). Nothing is lost: every
// column is still a button whose name and readout carry its label, value and note.

import { useState, type CSSProperties, type ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import { useMeasuredWidth } from '@/hooks/useMeasuredWidth'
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
/** The widest a dense column grows (`.column-chart--dense .column-chart__col`). */
const DENSE_COLUMN_MAX_PX = 40

/**
 * About how wide a label is drawn on the axis, in px: the small font is 12px, a CJK character
 * takes about its full width, digits, Latin letters and punctuation about 0.6 of it.
 */
export function columnChartLabelWidth(label: string): number {
  let width = 0
  for (const char of label)
    width += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(char) ? 12 : 7.2
  return width
}

/**
 * Which columns of a dense chart carry a label on the axis: every n-th, counted from the
 * last one, so the newest column is always named. Every column when the chart is not dense.
 *
 * Given the chart's width and its widest label, the named columns are also kept at least one
 * and a half labels apart: the last label lines up with the chart's right edge (and the leftmost,
 * where it would run past the left edge, with that one — `columnChartLabelEdges`), half a label
 * further in than a centred one, and centred labels then still keep half a label between them.
 * Without a measurement, about seven.
 */
export function columnChartTicks(
  count: number,
  room?: { readonly width: number; readonly labelWidth: number },
): boolean[] {
  if (count < COLUMN_CHART_DENSE_FROM) return Array.from({ length: count }, () => true)
  const measured = room !== undefined && room.width > 0 && room.labelWidth > 0
  const column = measured ? Math.min(DENSE_COLUMN_MAX_PX, room.width / count) : 0
  const step = measured
    ? Math.max(Math.ceil(count / DENSE_TICKS), Math.ceil((1.5 * room.labelWidth) / column))
    : Math.ceil(count / DENSE_TICKS)
  const ticks = Array.from({ length: count }, (_, index) => (count - 1 - index) % step === 0)
  if (!measured) return ticks
  // Centred labels one and a half labels apart never meet; but when the leftmost lines up with
  // the left edge and the only other is the last, lined up with the right, both take half a
  // label more: in a narrow chart they would run into each other, and the leftmost gives way.
  const first = ticks.indexOf(true)
  if (
    first < count - 1 &&
    ticks.indexOf(true, first + 1) === count - 1 &&
    labelStartsAtEdge(first, column, room.labelWidth) &&
    first * column + room.labelWidth > count * column - room.labelWidth
  )
    ticks[first] = false
  return ticks
}

/** Centred under its column, would the label of this column run past the chart's left edge? */
function labelStartsAtEdge(index: number, column: number, labelWidth: number): boolean {
  return index === 0 || (index + 0.5) * column < labelWidth / 2
}

/**
 * How the named labels of a dense chart line up: the last one with the chart's right edge, the
 * leftmost named one with its left edge where, centred, it would run past it — always when it
 * names the first column, and, measured, when its column is closer to the edge than half a label.
 * The others are centred under their column. Nothing is aligned on a plain chart.
 */
export function columnChartLabelEdges(
  ticks: readonly boolean[],
  room?: { readonly width: number; readonly labelWidth: number },
): ('start' | 'end' | null)[] {
  const count = ticks.length
  const edges: ('start' | 'end' | null)[] = ticks.map(() => null)
  if (count < COLUMN_CHART_DENSE_FROM) return edges
  edges[count - 1] = 'end'
  const first = ticks.indexOf(true)
  if (first === 0) edges[0] = 'start'
  else if (first > 0 && first < count - 1 && room !== undefined && room.width > 0) {
    const column = Math.min(DENSE_COLUMN_MAX_PX, room.width / count)
    if (labelStartsAtEdge(first, column, room.labelWidth)) edges[first] = 'start'
  }
  return edges
}

/**
 * How the value a dense chart prints above its tallest column lines up: with the edge it would
 * run past, centred (the newest bucket is often partial, so the tallest column is often the one
 * before the last). Unmeasured, only the first and the last column are known to be at an edge.
 */
export function columnChartValueEdge(
  count: number,
  index: number,
  valueWidth: number,
  room?: { readonly width: number },
): 'start' | 'end' | null {
  if (index < 0 || index >= count) return null
  if (room === undefined || room.width <= 0)
    return index === 0 ? 'start' : index === count - 1 ? 'end' : null
  const column = Math.min(DENSE_COLUMN_MAX_PX, room.width / count)
  if ((index + 0.5) * column < valueWidth / 2) return 'start'
  if ((count - index - 0.5) * column < valueWidth / 2) return 'end'
  return null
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
  // A dense chart names as many columns as its width has room for (`columnChartTicks`).
  const [chartRef, width] = useMeasuredWidth<HTMLDivElement>()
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
  const room =
    width === null
      ? undefined
      : {
          width,
          labelWidth: Math.max(0, ...props.items.map((item) => columnChartLabelWidth(item.label))),
        }
  const ticks = columnChartTicks(props.items.length, room)
  const edges = columnChartLabelEdges(ticks, room)
  const peak = dense ? columnChartPeak(props.items) : null
  const peakIndex = props.items.findIndex((item) => item.key === peak)
  // The value is set in the small font at weight 600: a little wider than a label of its length.
  const valueEdge =
    peakIndex < 0
      ? null
      : columnChartValueEdge(
          props.items.length,
          peakIndex,
          1.1 * columnChartLabelWidth(props.items[peakIndex]!.valueText),
          room,
        )
  return (
    <div className="column-chart-block" data-testid={props.testid}>
      {legend.length > 0 ? <SegmentedBarLegend parts={legend} layout="row" /> : null}
      <div
        ref={chartRef}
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
                  <span
                    className="column-chart__value"
                    data-edge={dense ? (valueEdge ?? undefined) : undefined}
                  >
                    {item.valueText}
                  </span>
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
                data-edge={edges[index] ?? undefined}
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
