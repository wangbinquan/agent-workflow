import { portFallbackMount } from '@/platform/content/locations/portArchive'
import {
  computeRemaining,
  continuesClarifyLineage,
  findClarifyNode,
  resolveEffectiveClarifyChannel,
  shouldInjectStopNotice,
} from '../domain/clarifyRules'
import { CLARIFY_FORBIDDEN_PREFIX, isClarifyRerunCause } from '@agent-workflow/shared'
import { parsePortValidationFailuresJson } from '../application/portOutputValidation'
import { resolveSyntheticTaskAgentInjection } from '../infrastructure/taskExecutionResources'
import type { TaskMechanicsState } from './taskMechanicsState'
import { agentRefOfNode, fanoutInnerAgentRefKey } from '@agent-workflow/shared'
import { sha256Hex } from '@/platform/contracts/hash'
import { decideResumeSessionId } from '../domain/sessionModeFallback'
import * as agentRunHistory from '../application/agentRunHistory'
import { resolveUpstreamInputs } from '../application/nodeInputs'
import { toContainerRelative } from '../application/portArtifacts'
import { sourcePortKindOf, type FanoutAgentResources } from '../application/fanoutAgentResolution'
import type { AgentNodeExecutionPorts } from '../application/ports/agentNodeExecution'
import type { CollaborationNodeGatePort } from '../application/ports/collaborationNodeGate'
import { resolveSchedulerRunRow } from '../application/resolveSchedulerRunRow'
import { createIsoUnderLock, persistIsoBase } from '../engine/kernel/isolation'
import { discardNodeIso } from '../engine/kernel/isolationCleanup'
import { markMergeFailed, mergeBackAndSettle } from '../engine/kernel/merge'
import { resolveMergeConflicts } from '../engine/node/shared/resolveMergeConflicts'
import { prepareConsumedInputs } from '../application/consumedInputs'
import {
  describeIsoFailure,
  isWorkspaceOpeningStopped,
} from '../infrastructure/executionDiagnostics'
import { workspaceRecord } from '../infrastructure/isolationWorkspaceView'
import { bindIsolationCleanup } from '../infrastructure/executionKernelBinding'
import { isolatedRunBinding, nodeRunLedger } from './executionMechanismBindings'
import { takeOverNodeIso } from '../engine/kernel/isolationTakeover'
import { completeInterruptedMerge } from '../engine/kernel/mergeRecovery'
import { createIsolationMechanicsPorts } from './isolationMechanicsBinding'
import { bindMergeConflictPorts } from './mergeConflictResolution'
import { runTaskAgentWithFamily, withTaskRunFields } from '../application/runTaskAgent'

/**
 * RFC-420 — the agent resolution the wrapper data binding and this binding's `resources.sourcePortKind` share
 * (application/fanoutAgentResolution.ts): the canonical fan-out key and the task's resource session, read on use.
 */
export function agentResolutionResources(state: TaskMechanicsState): FanoutAgentResources {
  return {
    get definition() {
      return state.definition
    },
    agentKey: fanoutInnerAgentRefKey,
    injection: (agentId) => state.taskExecutionResources.injection(agentId),
  }
}

/** RFC-405 / RFC-406 — capabilities of the agent-single executor's two lanes; every value is read on use. */
export function createAgentNodeExecutionPorts(state: TaskMechanicsState): AgentNodeExecutionPorts {
  const persistence = () => state.opts.persistence.nodeExecution
  // The collaboration runtime satisfies task-execution's required gate port (RFC-334 W2-C).
  const collaboration = () => state.opts.collaborationRuntime satisfies CollaborationNodeGatePort
  return {
    task: {
      get taskId() {
        return state.taskId
      },
      get definition() {
        return state.definition
      },
      get triggerContext() {
        return state.triggerContext
      },
      get repoPath() {
        return state.task.repoPath
      },
      get baseBranch() {
        return state.task.baseBranch
      },
      get worktreePath() {
        return state.task.worktreePath
      },
      get gitUserName() {
        return state.task.gitUserName
      },
      get gitUserEmail() {
        return state.task.gitUserEmail
      },
      get platformInputPathsJson() {
        return state.task.platformInputPathsJson
      },
      get repoMounts() {
        return state.repos.map((repo) => repo.mountPath)
      },
    },
    policy: {
      get appHome() {
        return state.opts.appHome
      },
      get defaultPerNodeTimeoutMs() {
        return state.opts.defaultPerNodeTimeoutMs
      },
      get defaultNodeRetries() {
        return state.opts.defaultNodeRetries
      },
      get sessionRestartBudget() {
        return state.opts.sessionRestartBudget
      },
      get defaultRuntime() {
        return state.opts.defaultRuntime
      },
    },
    get log() {
      return state.log
    },
    get agentSem() {
      return state.agentSem
    },
    get subprocessSem() {
      return state.subprocessSem
    },
    resources: {
      injection: (agentId) => state.taskExecutionResources.injection(agentId),
      syntheticInjection: (agent) =>
        resolveSyntheticTaskAgentInjection(agent, state.opts.taskAgentRuns.materialReferences),
      sourcePortKind: (nodeId, portName) =>
        sourcePortKindOf(agentResolutionResources(state), nodeId, portName),
    },
    // RFC-482: Task Execution reads its own directive table; collaboration's runtime mechanics no longer relay it.
    get clarifyDirectives() {
      return state.opts.persistence.clarifyDirectives
    },
    collaboration: {
      resolveBorrowForNode: (input) => collaboration().resolveBorrowForNode(input),
      buildReviewPromptContext: (input) => collaboration().buildReviewPromptContext(input),
      buildClarifyQueueContext: (input) => collaboration().buildClarifyQueueContext(input),
      openAgentClarify: (request) =>
        collaboration().openAgentClarify({
          ...request,
          ...(state.opts.executionContext === undefined
            ? {}
            : { executionContext: state.opts.executionContext }),
        }),
      clarifyRoundStatus: (receipt) => collaboration().clarifyRoundStatus(receipt),
      isTaskClarifySuppressed: (input) => collaboration().isTaskClarifySuppressed(input),
      dismissOpenClarifyParksForAutonomous: (input) =>
        collaboration().dismissOpenClarifyParksForAutonomous(input),
    },
    rules: {
      agentRefOfNode,
      findClarifyNode,
      computeRemaining,
      resolveEffectiveClarifyChannel,
      shouldInjectStopNotice,
      parsePortValidationFailuresJson,
      isClarifyRerunCause,
      continuesClarifyLineage,
      clarifyForbiddenPrefix: CLARIFY_FORBIDDEN_PREFIX,
      shardValueHash: sha256Hex,
      decideResumeSessionId,
    },
    input: {
      resolveUpstreamInputs: (nodeId, frame) =>
        resolveUpstreamInputs(
          state.opts.persistence.nodeExecution,
          state.taskId,
          state.definition.edges,
          nodeId,
          frame,
          state.log,
          state.definition,
          state.containerOf,
        ),
      prepareConsumedInputs: (record) =>
        prepareConsumedInputs({ record }).consumedUpstreamRunsJson!,
    },
    ledger: {
      listNodeRuns: (input) => state.opts.persistence.nodeExecution.list(input),
      resolveSchedulerRunRow: (input) =>
        resolveSchedulerRunRow({
          lifecycle: state.opts.persistence.nodeRuns,
          projections: state.opts.persistence.nodeExecution,
          ...nodeRunLedger(state).executionContextInput(),
          ...input,
          selection: state.opts.persistence.selection,
        }),
      mintNodeRun: (input) => nodeRunLedger(state).mintNodeRun(input),
      setNodeRunStatus: (input) => nodeRunLedger(state).setNodeRunStatus(input),
      transitionNodeRunStatus: (input) => nodeRunLedger(state).transitionNodeRunStatus(input),
      loadEnvelopeNonce: (id) => nodeRunLedger(state).loadEnvelopeNonce(id),
      appendEvent: (input) =>
        state.opts.persistence.nodeExecution.appendEvent({
          ...input,
          ...nodeRunLedger(state).executionContextInput(),
        }),
      read: (nodeRunId) => state.opts.persistence.nodeExecution.read(nodeRunId),
      listOutputs: (nodeRunId) => state.opts.persistence.nodeExecution.listOutputs(nodeRunId),
      shardSet: (taskId, wrapper) => state.opts.persistence.selection.shardSet(taskId, wrapper),
      patch: (input) =>
        state.opts.persistence.nodeExecution.patch({
          ...input,
          ...nodeRunLedger(state).executionContextInput(),
        }),
    },
    history: {
      countAgentTextEvents: (...args) =>
        agentRunHistory.countAgentTextEvents(persistence(), ...args),
      priorDoneGenerationsForRun: (...args) =>
        agentRunHistory.priorDoneGenerationsForRun(persistence(), ...args),
      lineageCausesNewestFirst: (...args) =>
        agentRunHistory.lineageCausesNewestFirst(persistence(), ...args),
      readPriorAgentSession: (...args) =>
        agentRunHistory.readPriorAgentSession(persistence(), ...args),
      freshestPriorRunWithOutput: (...args) =>
        agentRunHistory.freshestPriorRunWithOutput(persistence(), ...args),
      composePriorOutputBlock: (...args) =>
        agentRunHistory.composePriorOutputBlock(persistence(), ...args),
      readStderrText: (...args) => agentRunHistory.readStderrText(persistence(), ...args),
      recordClarifyInlineEvent: (...args) =>
        agentRunHistory.recordClarifyInlineEvent(persistence(), ...args),
    },
    runtime: {
      ofSession: (...args) => state.opts.taskAgentRuns.runtimeBindings.ofSession(...args),
      resolve: (...args) => state.opts.taskAgentRuns.runtimeBindings.resolve(...args),
      runAgent: (request, launch) => {
        const { opts } = state
        return runTaskAgentWithFamily(opts.taskAgentRuns, withTaskRunFields(opts, request), launch)
      },
      detectSessionNotFound: (protocol, stderr) =>
        state.opts.taskAgentRuns.runtimeBindings.sessionNotFound(protocol, stderr),
    },
    workspace: {
      createIsoUnderLock: (isoKeyRunId, log) =>
        createIsoUnderLock({
          writeSem: state.writeSem,
          taskId: state.taskId,
          binding: isolatedRunBinding(state),
          isoKeyRunId,
          log: log ?? state.log,
        }),
      takeOverNodeIso: (run) =>
        takeOverNodeIso(createIsolationMechanicsPorts(state), run, state.log),
      persistIsoBase: (nodeRunId, handle) =>
        persistIsoBase(isolatedRunBinding(state), nodeRunId, handle),
      mergeBackAndSettle: (input) =>
        mergeBackAndSettle({
          binding: isolatedRunBinding(state),
          writeSem: state.writeSem,
          ...input,
          log: input.log ?? state.log,
        }),
      markMergeFailed: (nodeRunId, message, log) =>
        markMergeFailed(isolatedRunBinding(state), nodeRunId, message, log ?? state.log),
      abandonMerge: (nodeRunId, reason) =>
        state.opts.persistence.mergeStates.tryTransition({
          nodeRunId,
          event: { kind: 'abandon', reason },
          ...nodeRunLedger(state).executionContextInput(),
        }),
      discardNodeIso: (handle, log) =>
        discardNodeIso(bindIsolationCleanup(), handle, log ?? state.log, state.writeSem),
      completeInterruptedMerge: (run, log) =>
        completeInterruptedMerge(createIsolationMechanicsPorts(state), run, log),
      adoptedExecution: (handle) => workspaceRecord(handle).workspace.adoptedExecution === true,
      undoShard: (handle, input) => workspaceRecord(handle).scope.undoShard(input),
      portFileContainerPaths: (portFilePaths) =>
        portFilePaths.map((p) =>
          toContainerRelative(portFallbackMount(state.repos.map((repo) => repo.mountPath)), p),
        ),
    },
    get observer() {
      return state.opts.agentRunSettled
    },
    status: state.opts.nodeStatus,
    diagnostics: { describeIsoFailure, isWorkspaceOpeningStopped },
    conflicts: {
      resolveMergeConflicts: (input) => resolveMergeConflicts(bindMergeConflictPorts(state), input),
    },
  }
}
