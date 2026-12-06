// RFC-658 (RFC-294 S17 batch 5) — task-execution's member rows, written in the caller's transaction (moved verbatim from
// the root, child and fusion launches and the workgroup task room's config replacement). Only drizzle and the session
// tables: the participant is bound per transaction by bootstrap's factory reference.
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

interface TaskMemberRow {
  readonly taskId: string
  readonly userId: string
  readonly role: 'owner' | 'collaborator'
  readonly addedBy: string
  readonly addedAt: number
}

export interface TaskMembershipSeedParticipant {
  seed(rows: readonly TaskMemberRow[]): Promise<void>
  addCollaborators(rows: readonly TaskMemberRow[]): Promise<void>
}

export function createTaskMembershipSeedParticipantInTx(
  tx: PersistenceTx,
): TaskMembershipSeedParticipant {
  const { taskCollaborators } = tablesOf(tx)
  return Object.freeze({
    async seed(rows: readonly TaskMemberRow[]) {
      if (rows.length === 0) return
      await tx.insert(taskCollaborators).values([...rows])
    },
    async addCollaborators(rows: readonly TaskMemberRow[]) {
      if (rows.length === 0) return
      await tx
        .insert(taskCollaborators)
        .values([...rows])
        .onConflictDoNothing()
    },
  })
}
