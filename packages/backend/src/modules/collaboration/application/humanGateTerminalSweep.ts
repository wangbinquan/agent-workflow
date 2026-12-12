// RFC-359 W4-B3 — 任务终态时的人工门清扫（澄清轮次封存 / 作废 + 挂起 run 取消 + node-statuses committed event）：
// 一份实现，两个 provider 共用。RFC-693 (RFC-294 S15 batch 11): moved from HEAD fccd590's
// `infrastructure/humanGateTerminalSweep.ts`. The one transaction is the runner of the sweep's dependencies (forwarding
// inline to `databaseSessionFor(db).transaction`); the callback below is HEAD's transaction body, its session members
// HEAD's calls one by one. After the runner returns the sweep always publishes (an empty list when nothing was canceled).
// Replay fix (2026-12-11, RFC-693 design gate O1): SQLite replays the whole callback on writer contention, and HEAD's
// counters lived outside it — a replayed sweep counted its rounds twice and committed a node-status event listing every
// canceled run twice. The tally now belongs to one attempt: only the committed attempt's survives.
import type {
  HumanGateTerminalSweepCommand,
  HumanGateTerminalSweepDependencies,
  HumanGateTerminalSweepResult,
} from './ports/humanGateTerminalSweep'

export async function sweepTerminalHumanGates(
  dependencies: HumanGateTerminalSweepDependencies,
  input: Parameters<HumanGateTerminalSweepCommand['run']>[0],
): Promise<HumanGateTerminalSweepResult> {
  const now = input.now ?? Date.now()
  const { result, eventRef } = await dependencies.transaction(async (session) => {
    const result: {
      sealedSelfRounds: number
      abandonedCrossRounds: number
      canceledRuns: { nodeRunId: string; nodeId: string }[]
    } = { sealedSelfRounds: 0, abandonedCrossRounds: 0, canceledRuns: [] }
    const openRounds = await session.openRounds(input.taskId)
    const taskHumanGate = session.humanGate()
    for (const round of openRounds) {
      await session.transitionRound({
        roundId: round.id,
        kind: round.kind === 'cross' ? 'abandon' : 'cancel',
        expectedStatus: 'awaiting_human',
        now,
      })
      if (round.kind === 'cross') result.abandonedCrossRounds += 1
      else result.sealedSelfRounds += 1
      if (
        await taskHumanGate.cancelClarifyRun({
          runId: round.intermediaryNodeRunId,
          now,
          cause: input.cause,
        })
      ) {
        result.canceledRuns.push({
          nodeRunId: round.intermediaryNodeRunId,
          nodeId: round.intermediaryNodeId,
        })
      }
    }
    result.canceledRuns.push(
      ...(await taskHumanGate.cancelTaskGateRuns({
        taskId: input.taskId,
        now,
        cause: input.cause,
      })),
    )
    if (result.canceledRuns.length === 0) return { result, eventRef: null }
    return {
      result,
      eventRef: await session.appendNodeStatusEvent({
        taskId: input.taskId,
        nodeChanges: result.canceledRuns.map((run) => ({
          nodeRunId: run.nodeRunId,
          nodeId: run.nodeId,
          status: 'canceled',
          cause: input.cause,
        })),
        occurredAt: now,
        identity: {
          operationRef: `terminal-sweep:${input.taskId}:${input.cause}`,
        },
      }),
    }
  })
  await dependencies.publishAfterCommit(eventRef === null ? [] : [eventRef])
  return result satisfies HumanGateTerminalSweepResult
}
