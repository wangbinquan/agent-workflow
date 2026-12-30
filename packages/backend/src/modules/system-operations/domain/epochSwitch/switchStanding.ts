// RFC-749: where a switch that another release made here stands, seen from the database in use. This release makes none and goes
// on with none, so its record only says what may still be done with it, and whether it is in the way of something else.
import type { AutoUpgradeSession } from './autoUpgrade'
import type { InstallationFacts } from './classification'
import type { EpochSwitchJournalPayload } from './model'
import { epochSwitchOpen, phaseIndex } from './transitions'

type Pointer = InstallationFacts['pointer']

const hasSwitched = (operation: EpochSwitchJournalPayload): boolean =>
  phaseIndex(operation.phase) >= phaseIndex('activated')

/** Before the switch an operation can only convert; after it, only be accepted or undone, which this release still does. */
export const switchStillToMake = (operation: EpochSwitchJournalPayload): boolean =>
  epochSwitchOpen(operation) && !hasSwitched(operation)

/** A switch that was made here and not undone: there was a file that named its database. */
export const switchMade = (operation: EpochSwitchJournalPayload): boolean =>
  hasSwitched(operation) && !['rolled-back', 'abandoned'].includes(operation.status)

/** The generation that was in use when the switch was planned; null without a file that named it. */
function generationBefore(operation: EpochSwitchJournalPayload): string | null {
  const bytes = operation.source.pointer.bytesBase64
  if (bytes === null) return null
  const pointer = JSON.parse(Buffer.from(bytes, 'base64').toString('utf8')) as {
    readonly payload?: { readonly generationId?: string }
  }
  return pointer.payload?.generationId ?? null
}

/**
 * Whether a switch is about the database in use. A restore or a move puts another database in its place and leaves the record
 * where it is: it is history then, whatever is still open in it.
 */
export function switchConcerns(operation: EpochSwitchJournalPayload, pointer: Pointer): boolean {
  if (pointer?.payload.version !== 2) return true
  const { generationId } = pointer.payload
  return (
    generationId === operation.target.generationId ||
    (!hasSwitched(operation) && generationId === generationBefore(operation))
  )
}

/** The same for the session of an automatic upgrade, which only ever begins on a database of the previous format. */
export const sessionConcerns = (session: AutoUpgradeSession, pointer: Pointer): boolean =>
  pointer?.payload.version !== 2 || pointer.payload.operationId === session.operationId

/** Whether an open switch is in the way of a restore or a move. */
export function switchInTheWay(operation: EpochSwitchJournalPayload, pointer: Pointer): boolean {
  if (!epochSwitchOpen(operation)) return false
  if (pointer !== null) return switchConcerns(operation, pointer)
  // No file names the database in use. Unless it was so when the switch began, that file was lost, and another database in its
  // place is the way out.
  return !hasSwitched(operation) && operation.source.pointer.bytesBase64 === null
}

/**
 * Whether a rollback that was begun is for this release to end. The one that made the switch goes on with it as long as it can
 * open the database: not any more once a later release has brought that up to date, and nobody has to when the previous
 * database is in use again and only the last record is missing.
 */
export const endsRollback = (
  pointer: Pointer,
  schemaVersion: number | null,
  floorVersion: number,
): boolean =>
  pointer?.payload.version !== 2 || (schemaVersion !== null && schemaVersion > floorVersion)

export type SwitchStanding =
  /** As its record says: this release does with it what it always did. */
  | 'as-recorded'
  /** It has not switched, and only the release that began it can go on. */
  | 'ahead'
  /** It has switched, and only the release that made it can check the result. */
  | 'unchecked'
  /** It was never checked, and a later release has brought the database up to date: that check cannot pass any more. */
  | 'outgrown'
  /** This release was undoing it and was stopped: its database is out of use, and the same command ends that. */
  | 'half-undone'
  /** Another database has taken the place of the one it is about. On a server that one may be gone. */
  | 'replaced'

export function switchStanding(input: {
  readonly operation: EpochSwitchJournalPayload
  readonly pointer: Pointer
  /** Of the database in use; null when it cannot be read. */
  readonly schemaVersion: number | null
  /** The last version the release that made the switch can open. */
  readonly floorVersion: number
  /** That release wrote down that its check had passed. */
  readonly checked: boolean
  /** Somebody began to undo it. */
  readonly rollbackBegun: boolean
}): SwitchStanding {
  const { operation, schemaVersion } = input
  if (['rolled-back', 'abandoned'].includes(operation.status)) return 'as-recorded'
  if (!switchConcerns(operation, input.pointer)) return 'replaced'
  if (!epochSwitchOpen(operation)) return 'as-recorded'
  if (!hasSwitched(operation)) return 'ahead'
  if (input.rollbackBegun && endsRollback(input.pointer, schemaVersion, input.floorVersion))
    return 'half-undone'
  if (operation.phase !== 'activated' || schemaVersion === null) return 'as-recorded'
  if (schemaVersion <= input.floorVersion) return 'unchecked'
  return input.checked ? 'as-recorded' : 'outgrown'
}
