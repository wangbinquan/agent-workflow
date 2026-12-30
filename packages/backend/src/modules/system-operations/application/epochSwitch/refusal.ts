// RFC-749: `db migration …` of a release that converts nothing. The commands that would convert say what to do instead; the
// others still look at a switch another release made, accept it or undo it as long as that can be done (`switchStanding`), and
// no longer teach the first ones. Only the tests of the converter use the commands without this.
import { errorText } from '@/platform/errors/errorText'
import {
  backupLeftToConvert,
  backupNotToConvert,
  backupStillToConvert,
  nothingToDo,
  nothingToPlan,
  rollbackLeftUnfinished,
  sourceVersionUnsupported,
  switchOutgrown,
  switchReplaced,
  upgradeLeftUnfinished,
  type UpgradeFloor,
} from '../../domain/epochSwitch/upgradeFloor'
import type { EpochSwitchJournal, EpochSwitchJournalPayload } from '../../domain/epochSwitch/model'
import type { SwitchStanding } from '../../domain/epochSwitch/switchStanding'
import type { EpochSwitchStatusView } from '../../public/types'
import type { EpochSwitchJournalPort, LegacyMigrationFinalizePort } from '../ports/epochSwitch'
import type { EpochSwitchApplicationWithWithdrawal } from './session'
import { undoBeforeFirstWrite } from './status'

const stopWith = (message: string | null): void => {
  if (message !== null) throw sourceVersionUnsupported(message)
}

export interface ConversionRefusal {
  readonly floor: UpgradeFloor
  readonly journal: Pick<EpochSwitchJournalPort, 'read' | 'list'>
  /** What this release says to the installation; null when it takes it. */
  installation(asker: { readonly endsUpgrades: boolean }): Promise<string | null>
  /** What it says when nothing names the database any more; null otherwise. */
  lostPointer(): Promise<string | null>
  /** Where a switch stands, seen from the database in use. */
  standing(operation: EpochSwitchJournal): Promise<SwitchStanding>
  /** What its record alone says of a switch whose database this release does not open. */
  recorded(operation: EpochSwitchJournal): Promise<EpochSwitchStatusView>
  /** Throws for a backup from before the floor. */
  admitBackup(artifact: string): Promise<void>
}

export function refuseConversion(
  application: EpochSwitchApplicationWithWithdrawal,
  refusal: ConversionRefusal,
): EpochSwitchApplicationWithWithdrawal {
  const backupLeft = (operation: EpochSwitchJournalPayload): string | null => {
    const backup = backupStillToConvert(operation)
    return backup && backupLeftToConvert(refusal.floor, operation.operationId, backup)
  }

  /** Without an operation named, the open one is meant. */
  const operations = async (operationId: string | undefined) => {
    if (operationId === undefined) return await refusal.journal.list()
    const named = await refusal.journal.read(operationId)
    return named === null ? [] : [named]
  }

  const stopConversion = async (operationId: string | undefined) => {
    stopWith(await refusal.installation({ endsUpgrades: true }))
    for (const { payload } of await operations(operationId)) stopWith(backupLeft(payload))
  }

  const statusOf = async (operationId: string) =>
    (await application.status({ operationId })) as EpochSwitchStatusView

  /** Where it stands. Stops for one whose database cannot even be looked into: it is as the release that made it left it. */
  const standingOf = async (operationId: string): Promise<SwitchStanding | null> => {
    const operation = await refusal.journal.read(operationId)
    if (operation === null) return null
    const standing = await refusal.standing(operation)
    if (standing === 'unchecked') stopWith(upgradeLeftUnfinished(refusal.floor, operationId))
    return standing
  }

  /** Stops before anything is recorded when what is asked for cannot be done with this switch, or not any more. */
  const stopWhenOver = async (operationId: string, does: 'accept' | 'undo') => {
    switch (await standingOf(operationId)) {
      case 'replaced':
        throw nothingToDo(switchReplaced(operationId))
      case 'half-undone':
        if (does === 'accept') stopWith(rollbackLeftUnfinished(operationId))
        return
      case 'outgrown': {
        const possible = (await statusOf(operationId)).rollback.allowed
        if (does === 'accept' || !possible)
          throw nothingToDo(switchOutgrown(operationId, { undo: possible }))
        return
      }
      default:
        return
    }
  }

  const converting =
    <Input extends { readonly operationId: string }, Result>(
      run: (input: Input) => Promise<Result>,
    ) =>
    async (input: Input): Promise<Result> => {
      await stopConversion(input.operationId)
      await stopWhenOver(input.operationId, 'accept')
      return await run(input)
    }

  const looking =
    <Input, Result>(run: (input: Input) => Promise<Result>) =>
    async (input: Input): Promise<Result> => {
      stopWith(await refusal.lostPointer())
      return await run(input)
    }

  const accepting = <Input extends { readonly operationId: string }, Result>(
    run: (input: Input) => Promise<Result>,
  ) =>
    looking(async (input: Input) => {
      await stopWhenOver(input.operationId, 'accept')
      return await run(input)
    })

  const undoing = <Input extends { readonly operationId: string }>(
    run: (input: Input) => Promise<EpochSwitchStatusView>,
  ) =>
    looking(async (input: Input) => {
      await stopWhenOver(input.operationId, 'undo')
      return await afterUndoing(await run(input))
    })

  /** What works next for an operation that would still convert something; null when nothing stands in the way. */
  const instead = async (operation: EpochSwitchJournalPayload): Promise<string | null> =>
    (await refusal.installation({ endsUpgrades: false })) ?? backupLeft(operation)

  /** The previous database is in use again, or still: what this release says to it comes after what was done. */
  const afterUndoing = async (view: EpochSwitchStatusView): Promise<EpochSwitchStatusView> => {
    const next = await instead(view.journal.payload)
    return next === null ? view : { ...view, guidance: [...view.guidance, next] }
  }

  /** Its record, where every command that would end the switch is refused: with what `rollback` would say. */
  const onlyRecorded = async (
    operation: EpochSwitchJournal,
    { code, message }: { readonly code: string; readonly message: string },
  ): Promise<EpochSwitchStatusView> => ({
    ...(await refusal.recorded(operation)),
    rollback: { allowed: false, reason: code },
    guidance: [message],
  })

  /** What the record teaches is what the release that made it can do; what is said here works. */
  const describe = async (operation: EpochSwitchJournal): Promise<EpochSwitchStatusView> => {
    const { operationId, status } = operation.payload
    switch (await refusal.standing(operation)) {
      case 'ahead': {
        const view = await refusal.recorded(operation)
        const next = await instead(operation.payload)
        return next === null ? view : { ...view, guidance: [next] }
      }
      case 'unchecked':
        return await onlyRecorded(
          operation,
          sourceVersionUnsupported(upgradeLeftUnfinished(refusal.floor, operationId)),
        )
      case 'replaced':
        return await onlyRecorded(operation, nothingToDo(switchReplaced(operationId)))
      case 'half-undone':
        return {
          ...(await refusal.recorded(operation)),
          guidance: [rollbackLeftUnfinished(operationId)],
        }
      case 'outgrown': {
        const view = await statusOf(operationId)
        const undo = view.rollback.allowed
        return {
          ...view,
          guidance: [
            switchOutgrown(operationId, { undo }),
            ...(undo ? [undoBeforeFirstWrite(operationId)] : []),
          ],
        }
      }
      case 'as-recorded': {
        const view = await statusOf(operationId)
        return ['rolled-back', 'abandoned'].includes(status) ? await afterUndoing(view) : view
      }
    }
  }

  return {
    async plan(input) {
      await stopConversion(input.operationId)
      throw nothingToDo(nothingToPlan(refusal.floor))
    },
    acknowledge: converting(application.acknowledge),
    withdrawAcknowledgements: converting(application.withdrawAcknowledgements),
    run: converting(application.run),
    status: looking(async (input) => {
      const operation = input.operationId ? await refusal.journal.read(input.operationId) : null
      return operation === null ? await application.status(input) : await describe(operation)
    }),
    trace: looking(async (input) => {
      const standing = await standingOf(input.operationId)
      try {
        return await application.trace(input)
      } catch (error) {
        // After a restore its database still lies beside the one in use, in a home. On a server it is gone.
        if (standing === 'replaced' && errorText(error) === 'v3-target-generation-mismatch')
          throw nothingToDo(switchReplaced(input.operationId))
        throw error
      }
    }),
    verify: accepting(application.verify),
    rollback: undoing(application.rollback),
    complete: accepting(application.complete),
    discard: undoing(application.discard),
    receipt: looking(application.receipt),
    async restoreBackup(input) {
      await refusal.admitBackup(input.artifact)
      stopWith(await refusal.installation({ endsUpgrades: true }))
      throw nothingToDo(backupNotToConvert(refusal.floor))
    },
  }
}

/** The end of a provider move that began before the previous format was left; asking for its state may write, too. */
export function refuseOlderMove(
  move: LegacyMigrationFinalizePort,
  installation: () => Promise<string | null>,
): LegacyMigrationFinalizePort {
  return {
    async status(operationId) {
      stopWith(await installation())
      return await move.status(operationId)
    },
    async finalize(operationId) {
      stopWith(await installation())
      return await move.finalize(operationId)
    },
  }
}
