import { WRAPPER_NODE_KINDS } from '@agent-workflow/shared'
import type { WrapperNodeExecutionPort } from '../../application/ports/wrapperNodeExecution'
import type { WrapperRunLedgerPort } from '../../application/ports/wrapperRunLedger'
import type { WrapperStatusPublisherPort } from '../../application/ports/wrapperStatusPublisher'
import { describeEffectError, isLockedUntilTheDriveEnds } from '../../domain/effectErrorDescription'
import type { NodeStepOutcome } from '../../domain/nodeExecution'
import { TaskScopeHandoffSignal } from '../../domain/taskEngine'
import {
  WrapperFolderGone,
  WrapperSupersededSignal,
  type OpenWrapperGeneration,
  type WrapperExecutionRequest,
  type WrapperNodeKind,
  type WrapperPreparation,
  type WrapperSettlement,
  type WrapperStrategy,
  type WrapperStrategyMap,
} from '../../domain/wrapperExecution'
import { wrapperBrokeOff } from './strategySupport'

function assertClosedRegistry(strategies: WrapperStrategyMap): void {
  const expected = [...WRAPPER_NODE_KINDS].sort()
  const actual = Object.keys(strategies).sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`wrapper-runtime-registry-mismatch:${actual.join(',')}:${expected.join(',')}`)
  }
  for (const kind of WRAPPER_NODE_KINDS) {
    if (strategies[kind].kind !== kind) {
      throw new Error(`wrapper-runtime-strategy-kind-mismatch:${kind}:${strategies[kind].kind}`)
    }
  }
}

export class WrapperRuntime implements WrapperNodeExecutionPort {
  constructor(
    private readonly strategies: WrapperStrategyMap,
    private readonly ledger: WrapperRunLedgerPort,
    private readonly publisher: WrapperStatusPublisherPort,
  ) {
    assertClosedRegistry(strategies)
  }

  async execute<K extends WrapperNodeKind>(
    kind: K,
    request: WrapperExecutionRequest<K>,
  ): Promise<NodeStepOutcome> {
    try {
      const strategy = this.strategies[kind] as WrapperStrategy<K>
      const preparation = await strategy.prepare(request)
      if (preparation.kind === 'rejected') return preparation.outcome

      const outcome = await this.drive(kind, request, preparation)
      if (outcome.kind === 'handoff') throw new TaskScopeHandoffSignal()
      return outcome
    } catch (error) {
      if (error instanceof WrapperSupersededSignal) return error.outcome
      throw error
    }
  }

  private async drive<K extends WrapperNodeKind>(
    kind: K,
    request: WrapperExecutionRequest<K>,
    preparation: Extract<WrapperPreparation<K>, { kind: 'ready' }>,
  ): Promise<WrapperSettlement['outcome']> {
    const generation = await this.ledger.openGeneration(kind, request)
    if (generation.enteredRunning) this.publish(request, generation, 'running')
    const onlyHandsOver = request.handOver === true
    try {
      const settlement = await this.settled(request, generation, () =>
        onlyHandsOver ? preparation.handOver(generation) : preparation.execute(generation),
      )
      return settlement.outcome
    } catch (error) {
      if (!(error instanceof WrapperFolderGone)) throw error
      return onlyHandsOver
        ? { kind: 'ok', summary: 'nothing to bring back', message: 'wrapper-folder-gone' }
        : this.drive(kind, request, preparation)
    }
  }

  /**
   * Writes down how a part of the wrapper's work ended. When it breaks off with an error, the run is left open: it has been
   * at work, nobody else ends it, and the task can go on with it. The error ends the drive, unless it only says that the
   * folder it opens is locked: then something else has broken off before, and that is what the task has to tell.
   */
  private async settled<K extends WrapperNodeKind>(
    request: WrapperExecutionRequest<K>,
    generation: OpenWrapperGeneration<K>,
    work: () => Promise<WrapperSettlement>,
  ): Promise<WrapperSettlement> {
    const settle = async (settlement: WrapperSettlement) => {
      await this.ledger.settle(generation, settlement)
      this.publish(request, generation, settlement.rowStatus)
      return settlement
    }
    try {
      return await settle(await work())
    } catch (error) {
      if (isLockedUntilTheDriveEnds(error))
        return settle(
          wrapperBrokeOff({
            summary: `${request.node.kind} ${request.node.id} could not open its folder: ${describeEffectError(error)}`,
            message: 'iso-setup-failed',
          }),
        )
      if (!(error instanceof WrapperSupersededSignal))
        await settle({ rowStatus: 'interrupted', outcome: { kind: 'handoff' } }).catch(
          () => undefined,
        )
      throw error
    }
  }

  private publish<K extends WrapperNodeKind>(
    request: WrapperExecutionRequest<K>,
    generation: OpenWrapperGeneration<K>,
    status: 'running' | WrapperSettlement['rowStatus'],
  ): void {
    this.publisher.publish({
      taskId: request.task.taskId,
      nodeRunId: generation.runId,
      nodeId: request.node.id,
      kind: generation.kind,
      status,
    })
  }
}
