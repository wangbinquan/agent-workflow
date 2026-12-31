import type { TaskMechanicsState } from './taskMechanicsState'
import { createWrapperMechanicsPorts } from './wrapperMechanics'
import type { WrapperRunLedgerPorts } from '../application/ports/wrapperRunLedger'
import type { WrapperStatusPublisherPort } from '../application/ports/wrapperStatusPublisher'
import { FanoutStrategy } from '../engine/wrapper/fanoutStrategy'
import { GitStrategy } from '../engine/wrapper/gitStrategy'
import { LoopStrategy } from '../engine/wrapper/loopStrategy'
import { createWrapperRunLedger } from '../engine/wrapper/wrapperRunLedger'
import { WrapperRuntime } from '../engine/wrapper/wrapperRuntime'
import { prepareConsumedInputs } from '../application/consumedInputs'
import { publishNodeStatus } from '../infrastructure/nodeStatusEvents'
import type { TaskRealtimeTopic } from '../infrastructure/realtimeTopics'
import { createLogger } from '@/platform/logging/logger'

/** RFC-413 — the wrapper run ledger's ports over one execution state; every value is read on use. */
export function createWrapperRunLedgerPorts(state: TaskMechanicsState): WrapperRunLedgerPorts {
  return {
    get taskId() {
      return state.taskId
    },
    get definition() {
      return state.definition
    },
    get containerOf() {
      return state.containerOf
    },
    get execution() {
      return state.opts.executionContext
    },
    get log() {
      return createLogger('scheduler')
    },
    persistence: {
      get wrapperRuns() {
        return state.opts.persistence.wrapperRuns
      },
      get nodeRuns() {
        return state.opts.persistence.nodeRuns
      },
      get mergeStates() {
        return state.opts.persistence.mergeStates
      },
      get nodeExecution() {
        return state.opts.persistence.nodeExecution
      },
    },
    get collaboration() {
      return state.opts.collaborationRuntime
    },
    consumedInputs: (record) => prepareConsumedInputs({ record }),
  }
}

/** RFC-669: publishes on the drive's task topic (`opts.realtime`, the application's). */
export function createWrapperStatusPublisher(
  realtime: TaskRealtimeTopic,
): WrapperStatusPublisherPort {
  return {
    publish(receipt) {
      publishNodeStatus(realtime, receipt.taskId, receipt.nodeRunId, receipt.nodeId, receipt.status)
    },
  }
}

/** The only concrete WrapperRuntime composition for one admitted task snapshot. */
export function composeWrapperRuntime(state: TaskMechanicsState): WrapperRuntime {
  const ports = createWrapperMechanicsPorts(state, state.log)
  return new WrapperRuntime(
    {
      'wrapper-git': new GitStrategy(ports.data, ports.scopeDriver, ports.workspace),
      'wrapper-loop': new LoopStrategy(ports.data, ports.scopeDriver, ports.workspace),
      'wrapper-fanout': new FanoutStrategy(ports.data, ports.fanoutAttempts),
    },
    createWrapperRunLedger(createWrapperRunLedgerPorts(state)),
    createWrapperStatusPublisher(state.opts.realtime),
  )
}
