// RFC-715 — every open physical recovery operation of a standalone installation, read from the files each protocol
// keeps: restore operations (`restore-operations/`), provider moves (`database-migrations/<op>/manifest.json`) and
// epoch switches (`database-migrations/<op>/epoch-switch.json`).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { PhysicalOperationsView } from '../../application/ports/restoreOperations'
import { openRestoreView, type OpenPhysicalOperation } from '../../domain/restoreOperation'
import { createFileEpochSwitchJournal } from '../epochSwitch/fileJournal'
import { createFileDatabaseMigrationStore } from '../fileDatabaseMigrationStore'
import { createFileRestoreOperationJournal } from './fileRestoreOperationJournal'

/** A provider move stays open until it is finalized, rolled back or canceled (RFC-715 proposal §4 item 1). */
export function providerMoveOpen(payload: {
  readonly phase: string
  readonly rolledBackAt: number | null
  readonly cancelledAt: number | null
}): boolean {
  return (
    payload.phase !== 'finalized' && payload.rolledBackAt === null && payload.cancelledAt === null
  )
}

/** An epoch switch stays open until it is completed, rolled back or abandoned. */
export function epochSwitchOpen(payload: { readonly status: string }): boolean {
  return !['completed', 'rolled-back', 'abandoned'].includes(payload.status)
}

export function createFilePhysicalOperationsView(input: {
  readonly appHome: string
  /** The restore use cases read their own journal; the other protocols ask for restores too. */
  readonly restores: boolean
}): PhysicalOperationsView {
  const root = join(input.appHome, 'database-migrations')
  return Object.freeze({
    async open(): Promise<readonly OpenPhysicalOperation[]> {
      const open: OpenPhysicalOperation[] = []
      if (input.restores)
        for (const operation of createFileRestoreOperationJournal({
          appHome: input.appHome,
        }).list())
          if (operation.payload.status === 'open') open.push(openRestoreView(operation))
      if (!existsSync(root)) return open
      for (const manifest of createFileDatabaseMigrationStore({ root }).list())
        if (providerMoveOpen(manifest.payload))
          open.push({
            kind: 'provider-move',
            operationId: manifest.payload.operationId,
            phase: manifest.payload.phase,
            // RFC-715 proposal §4 item 1: name the commands that end the move (status shows which one applies).
            next: `agent-workflow db migration finalize|rollback ${manifest.payload.operationId} (see agent-workflow db migration status ${manifest.payload.operationId})`,
          })
      for (const journal of await createFileEpochSwitchJournal({ root }).list())
        if (epochSwitchOpen(journal.payload))
          open.push({
            kind: 'epoch-switch',
            operationId: journal.payload.operationId,
            phase: journal.payload.phase,
            next: `agent-workflow db migration status ${journal.payload.operationId}`,
          })
      return open
    },
  })
}
