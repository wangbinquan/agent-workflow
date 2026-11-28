// RFC-371 / RFC-630 §9.3 — one shared time axis with a row per lane
// (`.execution-swimlane`), used for a task's or case's whole process.
//
//   <table class="data-table data-table--compact execution-swimlane">
//     <thead> row heading | time heading + the ruler (formatTick at 0, ¼, ½, ¾, 1) </thead>
//     <tbody>
//       <tr><th scope="row">环节</th>
//         <td><span class="execution-swimlane__track">
//           <button class="execution-swimlane__seg viz-fill--cat-2" data-kind="run|wait"
//                   data-failed? data-open? aria-label="description">…</button>*
//         </span></td></tr>
//   </table>
//   <p class="viz-readout" aria-live="polite">description · detail · …</p>
//   <details class="viz-table-toggle"> the same segments as a table </details>
//
// A row holds any number of segments: executions (`run`, coloured by the
// caller, usually by cause) and waits (`wait`, always the hatched fill — a wait
// is never one more execution colour). A failed execution carries a ✕ mark and
// a ring, so failure never depends on colour; a segment that has not finished
// (`open`, or no `end`) runs to the right edge of the axis with a dashed, square
// end. Every segment is a button: hovering or focusing it puts its description
// and detail in the readout line, and the same facts are in the data table.

import { useState, type ReactElement, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { TableViewport } from './TableViewport'
import { SegmentedBarLegend, type VizFill } from './SegmentedBar'

export interface ExecutionSwimlaneSegment {
  readonly id: string
  readonly start: number
  /** null: not finished yet — the segment runs to the end of the axis. */
  readonly end: number | null
  /** The execution's fill; a `wait` segment is always hatched. */
  readonly fill: VizFill
  readonly kind: 'run' | 'wait'
  readonly failed?: boolean
  /** Still going: drawn open-ended even when `end` is given (e.g. "until now"). */
  readonly open?: boolean
  /** The accessible name and the first part of the readout, e.g. "返工，3 分 20 秒，失败". */
  readonly description: string
  /** More lines for the readout and the table: times, Agent and model, Token and cost. */
  readonly detail?: readonly string[]
}

export interface ExecutionSwimlaneRow {
  readonly id: string
  /** The lane's name; may hold a link (e.g. to an invoked child task). */
  readonly label: ReactNode
  readonly segments: readonly ExecutionSwimlaneSegment[]
}

export interface ExecutionSwimlaneLegendItem {
  readonly key: string
  readonly label: string
  readonly fill: VizFill
}

export interface ExecutionSwimlaneProps {
  /** Accessible name of the lanes, also the name of the data table. */
  readonly label: string
  readonly rowHeading: string
  readonly timeHeading: string
  /** The axis: the earliest start and the latest end (or now). */
  readonly from: number
  readonly to: number
  readonly rows: readonly ExecutionSwimlaneRow[]
  /** Formats a point in time for the ruler and for the table's start and end. */
  readonly formatTick: (time: number) => string
  /** The fills used, named under the lanes. */
  readonly legend?: readonly ExecutionSwimlaneLegendItem[]
  /** Clicking a segment. */
  readonly onSelect?: (segmentId: string, trigger: HTMLButtonElement) => void
  readonly testid?: string
}

export interface SwimlaneGeometry {
  /** Percent of the axis from its start. */
  readonly left: number
  /** Percent of the axis; 0 for an instant. */
  readonly width: number
  readonly openEnded: boolean
}

const TICKS = [0, 0.25, 0.5, 0.75, 1]

/** Where a segment sits on the axis, clamped to it; an unfinished one runs to the axis end. */
export function swimlaneGeometry(
  segment: Pick<ExecutionSwimlaneSegment, 'start' | 'end' | 'open'>,
  from: number,
  to: number,
): SwimlaneGeometry {
  const span = Math.max(1, to - from)
  const openEnded = segment.open === true || segment.end === null
  const clamp = (time: number) => Math.max(from, Math.min(to, time))
  const start = clamp(segment.start)
  const end = Math.max(start, clamp(segment.end ?? to))
  return {
    left: ((start - from) / span) * 100,
    width: ((end - start) / span) * 100,
    openEnded,
  }
}

/** The ruler's tick times: the axis start, its quarters and its end. */
export function swimlaneTicks(from: number, to: number): number[] {
  const span = Math.max(1, to - from)
  return TICKS.map((fraction) => from + span * fraction)
}

export function ExecutionSwimlane(props: ExecutionSwimlaneProps): ReactElement {
  const { t } = useTranslation()
  const [active, setActive] = useState<string | null>(null)
  const segments = props.rows.flatMap((row) => row.segments.map((segment) => ({ row, segment })))
  const shown = segments.find((entry) => entry.segment.id === active)?.segment
  const readout = (segment: ExecutionSwimlaneSegment) =>
    [segment.description, ...(segment.detail ?? [])].filter((line) => line !== '').join(' · ')
  const kindText = (segment: ExecutionSwimlaneSegment) =>
    segment.kind === 'wait'
      ? t('executionSwimlane.kindWait')
      : segment.failed === true
        ? t('executionSwimlane.kindRunFailed')
        : t('executionSwimlane.kindRun')
  return (
    <div className="execution-swimlane-block" data-testid={props.testid}>
      <TableViewport label={props.label} minWidth="lg">
        <table
          className="data-table data-table--compact execution-swimlane"
          aria-label={props.label}
        >
          <thead>
            <tr>
              <th scope="col">{props.rowHeading}</th>
              <th scope="col">
                {props.timeHeading}
                {segments.length > 0 ? (
                  <span className="execution-swimlane__axis" aria-hidden="true">
                    {swimlaneTicks(props.from, props.to).map((time, index) => (
                      <span key={index} style={{ left: `${TICKS[index]! * 100}%` }}>
                        {props.formatTick(time)}
                      </span>
                    ))}
                  </span>
                ) : null}
              </th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row) => (
              <tr key={row.id}>
                <th scope="row">{row.label}</th>
                <td>
                  <span className="execution-swimlane__track">
                    {row.segments.map((segment) => {
                      const place = swimlaneGeometry(segment, props.from, props.to)
                      const wait = segment.kind === 'wait'
                      return (
                        <button
                          key={segment.id}
                          type="button"
                          className={`execution-swimlane__seg viz-fill--${wait ? 'wait' : segment.fill}`}
                          data-segment-id={segment.id}
                          data-kind={segment.kind}
                          data-failed={segment.failed === true ? 'true' : undefined}
                          data-open={place.openEnded ? 'true' : undefined}
                          data-point={place.width === 0 ? 'true' : undefined}
                          data-selectable={props.onSelect !== undefined ? 'true' : undefined}
                          aria-label={segment.description}
                          style={{ left: `${place.left}%`, width: `${place.width}%` }}
                          onClick={(event) => props.onSelect?.(segment.id, event.currentTarget)}
                          onMouseEnter={() => setActive(segment.id)}
                          onFocus={() => setActive(segment.id)}
                          onMouseLeave={() =>
                            setActive((current) => (current === segment.id ? null : current))
                          }
                          onBlur={() =>
                            setActive((current) => (current === segment.id ? null : current))
                          }
                        >
                          {segment.failed === true ? (
                            <span className="execution-swimlane__failed" aria-hidden="true">
                              ✕
                            </span>
                          ) : null}
                        </button>
                      )
                    })}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableViewport>
      <p className="viz-readout" aria-live="polite">
        {shown ? readout(shown) : ''}
      </p>
      {props.legend !== undefined && props.legend.length > 0 ? (
        <SegmentedBarLegend
          layout="row"
          parts={props.legend.map((item) => ({ ...item, amount: 1, valueText: '' }))}
        />
      ) : null}
      {segments.length > 0 ? (
        <details className="viz-table-toggle">
          <summary>{t('executionSwimlane.tableSummary')}</summary>
          <TableViewport label={t('executionSwimlane.tableName', { label: props.label })}>
            <table
              className="data-table data-table--compact"
              aria-label={t('executionSwimlane.tableName', { label: props.label })}
            >
              <thead>
                <tr>
                  <th scope="col">{props.rowHeading}</th>
                  <th scope="col">{t('executionSwimlane.kind')}</th>
                  <th scope="col" className="viz-num">
                    {t('executionSwimlane.start')}
                  </th>
                  <th scope="col" className="viz-num">
                    {t('executionSwimlane.end')}
                  </th>
                  <th scope="col">{t('executionSwimlane.detail')}</th>
                </tr>
              </thead>
              <tbody>
                {segments.map(({ row, segment }) => {
                  const openEnded = segment.open === true || segment.end === null
                  return (
                    <tr key={segment.id} data-segment-id={segment.id}>
                      <th scope="row">{row.label}</th>
                      <td>{kindText(segment)}</td>
                      <td className="viz-num">{props.formatTick(segment.start)}</td>
                      <td className="viz-num">
                        {openEnded || segment.end === null
                          ? t('executionSwimlane.ongoing')
                          : props.formatTick(segment.end)}
                      </td>
                      <td>{readout(segment)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </TableViewport>
        </details>
      ) : null}
    </div>
  )
}
