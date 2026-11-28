// RFC-630 §9.3 — the breadcrumb-like scope bar (`.scope-bar`).
//
//   <nav class="scope-bar" aria-label="范围">
//     <span class="scope-bar__label" aria-hidden="true">范围</span>
//     <ol class="scope-bar__trail">
//       <li class="scope-bar__item"><button class="btn btn--ghost scope-bar__go">全部</button></li>
//       <li class="scope-bar__item" aria-current="location">
//         <span class="scope-bar__sep" aria-hidden="true">›</span>
//         <Select …the current level, switches to a sibling… />
//         <a class="link scope-bar__link">打开工作流</a>?
//       </li>
//       <li class="scope-bar__item">
//         <span class="scope-bar__sep" aria-hidden="true">›</span>
//         <Select placeholder="选择…" …enters the next level… />
//       </li>?
//     </ol>
//     <div class="scope-bar__filter">
//       <span class="scope-bar__tag">只看 Agent：reviewer <button aria-label="取消只看">×</button></span>
//       | <Select placeholder="只看…" />
//     </div>?
//   </nav>
//
// Earlier segments go up to their level; only the last (current) segment has a
// picker, and only it carries the link to the object's own page. The pickers
// are the shared `Select`, so groups, descriptions, a placeholder and search
// from eight options come with it. The separators are decoration. Every piece
// can shrink and the bar wraps, so a long name never makes the page scroll
// sideways on a phone.

import type { ReactElement } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { Select, type SelectOption } from './Select'

export interface ScopeBarOption {
  readonly value: string
  readonly label: string
  readonly description?: string
  readonly group?: string
  readonly badge?: string
}

export interface ScopeBarSegment {
  readonly key: string
  readonly label: string
  /** Earlier segments: clicking goes up to this level. */
  readonly onGo?: () => void
  /** The current segment: lets the reader switch to a sibling. */
  readonly picker?: {
    readonly ariaLabel: string
    readonly value: string
    readonly options: readonly ScopeBarOption[]
    readonly onPick: (value: string) => void
  }
  /** A link to the object's own page, shown beside the current segment. */
  readonly link?: {
    readonly label: string
    readonly to: string
    readonly params?: Record<string, string>
    readonly search?: Record<string, unknown>
  }
}

export interface ScopeBarProps {
  readonly label: string
  readonly segments: readonly ScopeBarSegment[]
  /** A picker that enters the next level ("选择…"). */
  readonly next?: {
    readonly placeholder: string
    readonly ariaLabel: string
    readonly options: readonly ScopeBarOption[]
    readonly onPick: (value: string) => void
  }
  /** The active "only" filter, shown as a removable tag. */
  readonly filter?: {
    readonly text: string
    readonly clearLabel: string
    readonly onClear: () => void
  }
  /** A picker that sets the "only" filter, shown when none is active. */
  readonly filterPicker?: {
    readonly placeholder: string
    readonly ariaLabel: string
    readonly options: readonly ScopeBarOption[]
    readonly onPick: (value: string) => void
  }
  readonly testid?: string
}

function selectOptions(options: readonly ScopeBarOption[]): SelectOption<string>[] {
  return options.map((option) => ({
    value: option.value,
    label: option.label,
    ...(option.description === undefined ? {} : { description: option.description }),
    ...(option.group === undefined ? {} : { group: option.group }),
    ...(option.badge === undefined ? {} : { badge: option.badge }),
  }))
}

function Separator(): ReactElement {
  return (
    <span className="scope-bar__sep" aria-hidden="true">
      ›
    </span>
  )
}

export function ScopeBar(props: ScopeBarProps): ReactElement {
  const { t } = useTranslation()
  const last = props.segments.length - 1
  return (
    <nav className="scope-bar" aria-label={props.label} data-testid={props.testid}>
      <span className="scope-bar__label" aria-hidden="true">
        {props.label}
      </span>
      <ol className="scope-bar__trail">
        {props.segments.map((segment, index) => {
          const current = index === last
          return (
            <li
              key={segment.key}
              className="scope-bar__item"
              aria-current={current ? 'location' : undefined}
            >
              {index > 0 ? <Separator /> : null}
              {current && segment.picker !== undefined ? (
                <Select
                  value={segment.picker.value}
                  options={selectOptions(segment.picker.options)}
                  onChange={segment.picker.onPick}
                  ariaLabel={t('scopeBar.pickerName', {
                    label: segment.label,
                    action: segment.picker.ariaLabel,
                  })}
                  className="scope-bar__picker"
                  renderUnknownValue={() => segment.label}
                />
              ) : !current && segment.onGo !== undefined ? (
                <button
                  type="button"
                  className="btn btn--ghost scope-bar__go"
                  title={segment.label}
                  onClick={segment.onGo}
                >
                  <span className="scope-bar__text">{segment.label}</span>
                </button>
              ) : (
                <span
                  className={current ? 'scope-bar__here' : 'scope-bar__plain'}
                  title={segment.label}
                >
                  <span className="scope-bar__text">{segment.label}</span>
                </span>
              )}
              {current && segment.link !== undefined ? (
                <Link
                  className="link scope-bar__link"
                  to={segment.link.to as never}
                  params={segment.link.params as never}
                  search={segment.link.search as never}
                >
                  {segment.link.label}
                </Link>
              ) : null}
            </li>
          )
        })}
        {props.next !== undefined ? (
          <li className="scope-bar__item">
            {props.segments.length > 0 ? <Separator /> : null}
            <Select
              value=""
              options={selectOptions(props.next.options)}
              onChange={props.next.onPick}
              placeholder={props.next.placeholder}
              ariaLabel={props.next.ariaLabel}
              className="scope-bar__picker scope-bar__picker--add"
            />
          </li>
        ) : null}
      </ol>
      {props.filter !== undefined ? (
        <div className="scope-bar__filter">
          <span className="scope-bar__tag">
            <span className="scope-bar__text" title={props.filter.text}>
              {props.filter.text}
            </span>
            <button
              type="button"
              className="btn btn--ghost btn--xs scope-bar__clear"
              aria-label={props.filter.clearLabel}
              title={props.filter.clearLabel}
              onClick={props.filter.onClear}
            >
              <span aria-hidden="true">×</span>
            </button>
          </span>
        </div>
      ) : props.filterPicker !== undefined ? (
        <div className="scope-bar__filter">
          <Select
            value=""
            options={selectOptions(props.filterPicker.options)}
            onChange={props.filterPicker.onPick}
            placeholder={props.filterPicker.placeholder}
            ariaLabel={props.filterPicker.ariaLabel}
            className="scope-bar__picker scope-bar__picker--add"
          />
        </div>
      ) : null}
    </nav>
  )
}
