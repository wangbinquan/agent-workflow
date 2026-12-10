// RFC-684 (RFC-294 S15 batch 5b) — parking a prepared human gate (task-execution's `parkPreparedHumanGate`), as the
// clarify round open takes it (and RFC-687's review dispatch will). Implemented in `infrastructure/clarify/roundStore.ts`
// with HEAD 752ef5deb's argument object: the gate-open participant scope, the root handle, the history restrictions,
// the workspace presence, the terminal workspace prune and the content store.
import type { PreparedHumanGateRef } from '@/modules/task-execution/public/types'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'

export interface HumanGateParkPort {
  /** Parks the task at the prepared gate (the task-execution transaction that commits the gate). */
  park(
    input: Readonly<{
      prepared: PreparedHumanGateRef
      executionContext?: TaskExecutionContextRef
      now: number
    }>,
  ): Promise<unknown>
}
