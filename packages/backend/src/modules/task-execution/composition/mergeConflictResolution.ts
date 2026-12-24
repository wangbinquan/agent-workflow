import type { TaskMechanicsState } from './taskMechanicsState'
import {
  buildMergeAgent,
  buildMergeResolvePrompt,
  mergeResolveNodeId,
} from '@/modules/source-control/public/participants'
import { resolveSyntheticTaskAgentInjection } from '../infrastructure/taskExecutionResources'
import { runTaskAgentWithFamily, withTaskRunFacilities } from '../application/runTaskAgent'
import { nodeRunMintIdentityForSlot } from '../application/nodeRunMintIdentity'
import type { MergeConflictPorts } from '../application/ports/mergeConflictResolution'
import { resolveIsolatedConflict } from '../infrastructure/isolationWorkspaceView'
import {
  isMergeAgentInterrupted,
  mergeAgentChildUnreapedError,
  mergeAgentInterruptedError,
} from '../infrastructure/executionDiagnostics'
import { nodeRunLedger } from './executionMechanismBindings'

/** Bind capabilities only; runtime resolution, minting and agent construction stay lazy. */
export function bindMergeConflictPorts(state: TaskMechanicsState): MergeConflictPorts {
  return {
    facts: {
      get taskId() {
        return state.task.id
      },
      get baseBranch() {
        return state.task.baseBranch
      },
      get gitUserName() {
        return state.task.gitUserName
      },
      get gitUserEmail() {
        return state.task.gitUserEmail
      },
      get repositories() {
        return state.repos
      },
      get repoGroupName() {
        return state.repoGroupName
      },
    },
    config: {
      get mergeAgentRuntime() {
        return state.opts.mergeAgentRuntime
      },
      get mergeAgentModel() {
        return state.opts.mergeAgentModel
      },
      get defaultRuntime() {
        return state.opts.defaultRuntime
      },
    },
    get signal() {
      return state.opts.signal
    },
    get timeoutMs() {
      return state.opts.defaultPerNodeTimeoutMs
    },
    get log() {
      return state.log
    },
    runtime: {
      internal: (input) => state.opts.taskAgentRuns.runtimeBindings.internal(input),
      resolve: (...args) => state.opts.taskAgentRuns.runtimeBindings.resolve(...args),
    },
    ledger: {
      nodeRunMintIdentityForSlot,
      mintNodeRun: (input) => nodeRunLedger(state).mintNodeRun(input),
      loadEnvelopeNonce: (id) => nodeRunLedger(state).loadEnvelopeNonce(id),
    },
    template: { buildMergeAgent, buildMergeResolvePrompt, mergeResolveNodeId },
    agent: {
      resolveSyntheticTaskAgentInjection: (agent) =>
        resolveSyntheticTaskAgentInjection(agent, state.opts.taskAgentRuns.materialReferences),
      runNode: (input, scope) =>
        runTaskAgentWithFamily(
          state.opts.taskAgentRuns,
          withTaskRunFacilities(state.opts, input),
          scope,
        ),
    },
    workspace: { resolveIsolatedConflict },
    diagnostics: {
      mergeAgentChildUnreapedError,
      mergeAgentInterruptedError,
      isMergeAgentInterrupted,
    },
  }
}
