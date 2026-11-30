// RFC-633 §11 — the shared progress bar: a native <progress> with a visible label, the percent
// as text beside it, and an optional line under it (the step being worked on).
//
// The native element carries the progressbar role, its value and its range for assistive
// technology; the label names it (`aria-labelledby`) and `aria-valuetext` reads the same words
// the eye reads. Without a known amount (`percent` null) the bar is indeterminate: no `value`
// attribute, and the text says it is in progress instead of inventing a number.
//
// First users: the background statistic jobs of the observation page and the database migration
// in Settings › 数据库. Anything that shows how far a long operation has got uses this one, never
// a raw <progress> of its own.
import { useId, type ReactElement, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

export interface ProgressBarProps {
  /** What is in progress; also the accessible name of the bar. */
  label: ReactNode
  /** How far it is, 0–100; null while that cannot be told yet (an indeterminate bar). */
  percent: number | null
  /** A line under the bar, such as the step being worked on. */
  detail?: ReactNode
  /** The percent as text beside the label; off where the label already says it. Default on. */
  showPercent?: boolean
  'data-testid'?: string
}

/** A whole percent from a count of done steps out of a total; null when the total is unknown. */
export function progressPercent(done: number, total: number): number | null {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return null
  return Math.min(100, Math.max(0, Math.floor((done / total) * 100)))
}

export function ProgressBar(props: ProgressBarProps): ReactElement {
  const { t } = useTranslation()
  const labelId = useId()
  const value =
    props.percent === null || !Number.isFinite(props.percent)
      ? null
      : Math.min(100, Math.max(0, Math.round(props.percent)))
  const percentText =
    value === null ? t('progressBar.indeterminate') : t('progressBar.percent', { percent: value })
  const valueText =
    typeof props.detail === 'string' && props.detail !== ''
      ? `${percentText} · ${props.detail}`
      : percentText
  return (
    <div className="progress-bar" data-testid={props['data-testid']}>
      <div className="progress-bar__head">
        <span id={labelId} className="progress-bar__label">
          {props.label}
        </span>
        {props.showPercent === false ? null : (
          <span className="progress-bar__percent" aria-hidden="true">
            {percentText}
          </span>
        )}
      </div>
      <progress
        className="progress-bar__track"
        max={100}
        {...(value === null ? {} : { value })}
        aria-labelledby={labelId}
        aria-valuetext={valueText}
      />
      {props.detail === undefined || props.detail === null || props.detail === '' ? null : (
        <div className="progress-bar__detail">{props.detail}</div>
      )}
    </div>
  )
}
