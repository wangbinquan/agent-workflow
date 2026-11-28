// RFC-630 proposal §8.1 — the status of one task or case with the object's own label (the task
// status chip of the task page, the case page's label), wherever the observation page shows one: the
// rows of the records, the basics and tiles of a unit's own scope. One rule, one set of keys
// (`observation.unit.caseStatus.*`, the task status chips).
import { useTranslation } from 'react-i18next'
import { TaskStatusSchema, type ObservationUnitRow } from '@agent-workflow/shared'
import { StatusChip, type StatusChipKind } from '@/components/StatusChip'
import { TaskStatusChip } from '@/components/TaskStatusChip'

/** A case's status as the case page names it. */
export type CaseStatus = 'merged' | 'finished' | 'blocked' | 'waiting' | 'active'

const CASE_STATUS_KIND: Readonly<Record<CaseStatus, StatusChipKind>> = {
  merged: 'success',
  finished: 'neutral',
  blocked: 'danger',
  waiting: 'info',
  active: 'success',
}

/**
 * A case's raw outcome as the case page shows it (merged, finished, needs attention, waiting for an
 * event, working): the terminal kind once it ended, its state while it runs.
 */
export function caseStatusOf(outcome: string): CaseStatus {
  if (outcome === 'merged') return 'merged'
  if (outcome === 'active' || outcome === 'waiting' || outcome === 'blocked') return outcome
  return 'finished'
}

/** The status of a unit with the object's own label: the task status chip, or the case's. */
export function UnitStatus({
  row,
}: {
  row: Pick<ObservationUnitRow, 'type' | 'outcome' | 'status'>
}) {
  const { t } = useTranslation()
  if (row.type !== 'digital-employee') {
    const status = TaskStatusSchema.safeParse(row.outcome)
    if (status.success) return <TaskStatusChip status={status.data} />
    return <StatusChip kind="neutral">{t(`observation.status.${row.status}`)}</StatusChip>
  }
  const status = caseStatusOf(row.outcome)
  return (
    <StatusChip kind={CASE_STATUS_KIND[status]}>
      {t(`observation.unit.caseStatus.${status}`)}
    </StatusChip>
  )
}
