// Takes back what gates have asked people: the documents that wait for a decision, and the question rounds that wait for
// answers. A wrapper that begins a new body asks it all again there, and what is decided about the old body reaches nobody.
//
// The runs of the gates are not touched here; whoever gives them up ends them, after this. Stopped in between, they are
// found again, and there is nothing left to take back then.
import type { CollaborationRuntimeMechanics } from '@/modules/task-execution/public/types'
import type { GateCallOffDependencies } from './ports/gateCallOff'

export async function callOffGates(
  dependencies: GateCallOffDependencies,
  input: Parameters<CollaborationRuntimeMechanics['callOffGates']>[0],
): Promise<void> {
  const now = Date.now()
  await dependencies.transaction(async (session) => {
    await session.fence({
      taskId: input.taskId,
      ...(input.executionContext === undefined ? {} : { context: input.executionContext }),
    })
    await session.lockTask(input.taskId)
    const docVersionIds = (await session.waitingDocuments(input.gateRunIds)).map(({ id }) => id)
    if (docVersionIds.length > 0) {
      await session.releaseComments(await session.documentComments(docVersionIds), now)
      await session.retireDocuments({
        taskId: input.taskId,
        docVersionIds,
        reason: input.reason,
        retiredAt: now,
      })
    }
    for (const round of await session.waitingRounds(input.gateRunIds)) {
      await session.closeRound({
        roundId: round.id,
        kind: round.kind === 'cross' ? 'abandon' : 'cancel',
        now,
      })
      await session.dropUnsentQuestions(round.intermediaryNodeRunId)
    }
  })
}
