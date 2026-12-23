import { decodeRunSlot, encodeRunSlot, runSlotsEqual, type RunSlot } from './slots'

export interface SelectionRunIdentity {
  readonly id: string
  readonly taskId: string
  readonly slot: RunSlot
  readonly containerRunId: string | null
  readonly parentNodeRunId: string | null
  readonly shardKey: string | null
}

interface SelectionChangeBase {
  readonly taskId: string
  readonly slot: RunSlot
  readonly expectedRevision: number
  readonly generationSeq: number
  readonly cause: string
}

export type SelectionChange = SelectionChangeBase &
  ({ readonly kind: 'select'; readonly run: SelectionRunIdentity } | { readonly kind: 'clear' })

export interface SelectionRevision {
  readonly taskId: string
  readonly slot: RunSlot
  readonly revision: number
  readonly generationSeq: number
  readonly selectedRunId: string | null
}

/** II-a participant 只校验这份随 owner 传入的事实，不额外查库。 */
export function validateSelectionChange(change: SelectionChange): void {
  decodeRunSlot(encodeRunSlot(change.slot))
  if (change.kind !== 'select' && change.kind !== 'clear')
    throw new Error('invalid-selection-change-kind')
  if (
    !Number.isSafeInteger(change.expectedRevision) ||
    change.expectedRevision < 0 ||
    !Number.isSafeInteger(change.generationSeq) ||
    change.generationSeq < 0
  )
    throw new Error('invalid-selection-revision')
  if (
    change.kind === 'select' &&
    (change.run.taskId !== change.taskId || !runSlotsEqual(change.run.slot, change.slot))
  )
    throw new Error('selection-run-slot-mismatch')
}

export function selectionRevision(change: SelectionChange): SelectionRevision {
  validateSelectionChange(change)
  return {
    taskId: change.taskId,
    slot: change.slot,
    revision: change.expectedRevision + 1,
    generationSeq: change.generationSeq,
    selectedRunId: change.kind === 'select' ? change.run.id : null,
  }
}
