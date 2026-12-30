import { useId, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { GraphVerificationFailure, GraphVerificationRepair } from '@agent-workflow/shared'
import { Dialog } from '@/components/Dialog'
import { ErrorBanner } from '@/components/ErrorBanner'
import { formatShortBytes } from '@/components/FileDropzone'
import { Field } from '@/components/Form'
import { NoticeBanner } from '@/components/NoticeBanner'

/** The failures by kind, each kind once. */
function Failures({
  items,
  todo = false,
}: {
  items: readonly GraphVerificationFailure[]
  /** Say what a person does about each kind. */
  todo?: boolean
}) {
  const { t } = useTranslation()
  return (
    <ul className="graph-design__list">
      {[...new Set(items.map((item) => item.kind))].map((kind) => (
        <li key={kind}>
          <strong>{t(`graphRepair.kind.${kind}`)}</strong>
          {todo && <> · {t(`graphRepair.todo.${kind}`)}</>}
          <ul>
            {items
              .filter((item) => item.kind === kind)
              .map((item) => (
                <li key={item.key}>{item.summary}</li>
              ))}
          </ul>
        </li>
      ))}
    </ul>
  )
}

/** Says that the candidate failed its verification, and offers to hand the failures over or says why not now. */
export function GraphRepairNotice({
  repair,
  canStart,
  disabled,
  onStart,
  triggerRef,
}: {
  repair: GraphVerificationRepair
  canStart: boolean
  disabled: boolean
  onStart: () => void
  triggerRef: RefObject<HTMLButtonElement | null>
}) {
  const { t } = useTranslation()
  const { state } = repair
  const refusal =
    state === 'available' || state === 'nothing-to-repair' ? null : t(`graphRepair.state.${state}`)
  // From these only a person can go on, whatever failed.
  const stuck = state === 'expired' || state === 'conflict' || state === 'unapproved'
  const tool = stuck ? [] : repair.failures
  const people = stuck ? [...repair.failures, ...repair.forPeople] : repair.forPeople
  // The checks below the notice show which acceptance is missing.
  const onlyAcceptance =
    !tool.length && people.every((failure) => failure.kind === 'acceptance-pending')
  const counts = { tool: tool.length, people: people.length }
  return (
    <NoticeBanner
      tone="warning"
      testid="graph-repair-notice"
      action={
        state === 'available' &&
        canStart && (
          <button
            type="button"
            className="btn btn--sm btn--primary"
            ref={triggerRef}
            disabled={disabled}
            onClick={onStart}
          >
            {t('graphRepair.start')}
          </button>
        )
      }
    >
      <div className="graph-design__stack">
        <span>
          {onlyAcceptance
            ? t('graphRepair.notice.incomplete')
            : !people.length
              ? t(`graphRepair.notice.${tool.length === 1 ? 'toolOne' : 'toolAll'}`, counts)
              : !tool.length
                ? t(`graphRepair.notice.${people.length === 1 ? 'peopleOne' : 'peopleAll'}`, counts)
                : t('graphRepair.notice.both', { ...counts, count: tool.length })}
        </span>
        {!onlyAcceptance && people.length > 0 && <Failures items={people} todo={!refusal} />}
        {refusal && <span>{refusal}</span>}
      </div>
    </NoticeBanner>
  )
}

/** What the implementing tool will get and what a repair costs, before a person starts it. */
export function GraphRepairDialog({
  opened,
  current,
  ended,
  canStart,
  busy,
  error,
  onClose,
  onStart,
  triggerRef,
  partRef,
}: {
  /** The state the window was opened on. */
  opened: GraphVerificationRepair
  /** What the page knows now. */
  current: GraphVerificationRepair | null
  /** The task is over. */
  ended: boolean
  canStart: boolean
  busy: boolean
  error: unknown
  onClose: () => void
  onStart: () => void
  triggerRef: RefObject<HTMLButtonElement | null>
  /** The part of the page around the notice. It gets the focus when the button is gone, as after a start, and it is still
   * there when the notice went as well: the task ended, or a newer verification passed. */
  partRef: RefObject<HTMLElement | null>
}) {
  const { t } = useTranslation()
  const forTool = useId()
  const forPeople = useId()
  const same = current?.verificationId === opened.verificationId ? current : null
  const repair = same ?? opened
  const refusal = ended
    ? t('errors.graph-case-terminal')
    : !same
      ? t('graphRepair.outdated')
      : same.state === 'available'
        ? null
        : same.state === 'nothing-to-repair'
          ? t('graphRepair.nothingToRepair')
          : t(`graphRepair.state.${same.state}`)
  return (
    <Dialog
      open
      size="lg"
      title={t('graphRepair.window.title')}
      // The list can be long and has nothing to tab to.
      bodyTabIndex={0}
      onClose={onClose}
      dismissDisabled={busy}
      triggerRef={triggerRef}
      restoreFocusFallbackRef={partRef}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || !canStart || refusal !== null}
            onClick={onStart}
          >
            {t('graphRepair.window.submit')}
          </button>
        </>
      }
    >
      <div className="graph-design graph-design__stack" inert={busy} aria-busy={busy}>
        {/* The start itself changes the state a moment before the window closes. What the page has read since then says
        more than the answer to a try. */}
        {!busy && refusal ? (
          <NoticeBanner tone="warning">{refusal}</NoticeBanner>
        ) : (
          error != null && <ErrorBanner error={error} />
        )}
        <p>
          {t('graphRepair.window.description')}
          {repair.state !== 'unapproved' && <> {t('graphRepair.window.approved')}</>}
        </p>
        {/* What somebody should know before the start stands above the lists, which can be long. */}
        {repair.repairs.rounds > 0 && (
          <NoticeBanner tone="info">
            {t('graphRepair.window.rounds', { count: repair.repairs.rounds })}
            {repair.repairs.lastChangedNothing && <> {t('graphRepair.window.changedNothing')}</>}
          </NoticeBanner>
        )}
        {repair.unfinishedRound && (
          <NoticeBanner tone="warning">{t('graphRepair.window.unfinishedRound')}</NoticeBanner>
        )}
        <p>
          {t('graphRepair.window.confirmAgain')}
          {repair.limits && <> {t('graphRepair.window.limits')}</>}
        </p>
        <Field group labelId={forTool} label={t('graphRepair.window.forTool')}>
          <Failures items={repair.failures} />
        </Field>
        {repair.notRun.length > 0 && (
          <p>
            {t('graphRepair.window.notRun', {
              steps: repair.notRun
                .map(({ profile, step }) => `${profile} ${step}`)
                .join(t('graphRepair.window.stepSeparator')),
            })}
          </p>
        )}
        {repair.omitted.length > 0 && (
          <details>
            <summary>{t('graphRepair.window.omitted', { count: repair.omitted.length })}</summary>
            <ul>
              {repair.omitted.map(({ path, bytes }, index) => (
                <li key={index}>
                  <code>{path}</code> · {formatShortBytes(bytes)}
                </li>
              ))}
            </ul>
          </details>
        )}
        {repair.forPeople.length > 0 && (
          <Field group labelId={forPeople} label={t('graphRepair.window.forPeople')}>
            <Failures items={repair.forPeople} todo />
          </Field>
        )}
      </div>
    </Dialog>
  )
}
