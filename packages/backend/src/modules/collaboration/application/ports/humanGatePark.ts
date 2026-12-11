// RFC-684 (RFC-294 S15 batch 5b) — parking a prepared human gate (task-execution's `parkPreparedHumanGate`), as the
// clarify round open takes it (and RFC-687's review dispatch). Implemented in `infrastructure/clarify/roundStore.ts`
// with HEAD 752ef5deb's argument object: the gate-open participant scope, the root handle, the history restrictions,
// the workspace presence, the terminal workspace prune and the content store.
// RFC-687: the clock is optional — the clarify round open parks with the `now` it drew; HEAD 2dbd602's review dispatch
// gave none, so the park draws it (task-execution's `parkTaskAtHumanGate`), and the port forwards a clock only when given.
import type { PreparedHumanGateRef } from '@/modules/task-execution/public/types'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'

export interface HumanGateParkPort {
  /** Parks the task at the prepared gate (the task-execution transaction that commits the gate). */
  park(
    input: Readonly<{
      prepared: PreparedHumanGateRef
      executionContext?: TaskExecutionContextRef
      now?: number
    }>,
  ): Promise<unknown>
}
