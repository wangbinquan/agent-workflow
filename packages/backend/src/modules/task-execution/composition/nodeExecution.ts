import { createAgentNodeExecutionPorts } from './agentNodeExecution'
import { createCodeHostNodeExecutionPorts } from './codeHostNodeExecution'
import { createChildCallNodeExecutionPorts } from './childCallNodeExecution'
import {
  createInputNodeExecutionPorts,
  createOutputNodeExecutionPorts,
} from './virtualIoNodeExecution'
import {
  createReviewNodeExecutionPorts,
  createClarifyNodeExecutionPorts,
  createCrossClarifyNodeExecutionPorts,
} from './humanGateNodeExecution'
import { createNodeBranchActivationPorts } from './nodeBranchActivation'
import { judgeBranchActivation } from '../application/nodeBranchActivation'
import { createScriptNodeExecutionPorts } from './scriptNodeExecution'
import type { WorkflowNode } from '@agent-workflow/shared'
import type { TaskMechanicsState } from './taskMechanicsState'
import { countCanonicalFilesChanged } from '../infrastructure/local/canonicalDelta'
import type { Logger } from '@/platform/logging/logger'
import type { WrapperRuntimeFactory } from './taskExecutionComponents'
import type { MergeRecoveryReport } from '../application/ports/isolationMechanics'
import type { WorkgroupTurnHostOperations } from '../application/ports/workgroupTurnsOperations'
import type { WorkgroupHostExecutionRequest } from '../application/ports/workgroupHostExecution'
import { publishNodeStatus, type NodeStatus } from '../infrastructure/nodeStatusEvents'
import { AgentSingleNodeExecutor } from '../engine/node/agent-single/agentSingleNodeExecutor'
import { finishedHostTurn } from '../engine/node/agent-single/finishedHostTurn'
import { CallWorkflowNodeExecutor } from '../engine/node/call-workflow/callWorkflowNodeExecutor'
import { CallWorkgroupNodeExecutor } from '../engine/node/call-workgroup/callWorkgroupNodeExecutor'
import { CodeHostCallNodeExecutor } from '../engine/node/code-host-call/codeHostCallNodeExecutor'
import { ClarifyNodeExecutor } from '../engine/node/clarify/clarifyNodeExecutor'
import { CrossClarifyNodeExecutor } from '../engine/node/clarify-cross-agent/crossClarifyNodeExecutor'
import { ReviewNodeExecutor } from '../engine/node/review/reviewNodeExecutor'
import { NodeExecutionGateway } from '../engine/node/nodeExecutionGateway'
import type { NodeExecutorMap } from '../engine/node/nodeExecutor'
import { ClosedNodeExecutorRegistry } from '../engine/node/nodeExecutorRegistry'
import { RetiredCodeRoundNodeExecutor } from '../engine/node/retiredCodeRoundNodeExecutor'
import { ScriptNodeExecutor } from '../engine/node/script/scriptNodeExecutor'
import { InputNodeExecutor } from '../engine/node/input/inputNodeExecutor'
import { OutputNodeExecutor } from '../engine/node/output/outputNodeExecutor'
import { createWrapperDelegatingNodeExecutors } from '../engine/node/wrapperDelegatingNodeExecutors'

const gateways = new WeakMap<TaskMechanicsState, NodeExecutionGateway>()

/**
 * The scope interpreter's dispatch arguments for one ready node (RFC-405: moved here from
 * nodeMechanics.ts with its last consumer, `executeNode`).
 */
export interface OneNodeArgs {
  node: WorkflowNode
  /** RFC-354 — the frame (wrapper generation row) the node is dispatched in; null at the top scope. */
  containerRunId: string | null
  iteration: number
  log: Logger
  handOver?: true
}

function buildGateway(
  state: TaskMechanicsState,
  wrapperRuntimeFactory: WrapperRuntimeFactory,
): NodeExecutionGateway {
  const wrapperRuntime = wrapperRuntimeFactory(state)
  const wrappers = createWrapperDelegatingNodeExecutors(wrapperRuntime, state.wrapperScopes)
  const executors = {
    'agent-single': new AgentSingleNodeExecutor(createAgentNodeExecutionPorts(state)),
    input: new InputNodeExecutor(createInputNodeExecutionPorts(state)),
    output: new OutputNodeExecutor(createOutputNodeExecutionPorts(state)),
    ...wrappers,
    review: new ReviewNodeExecutor(createReviewNodeExecutionPorts(state)),
    clarify: new ClarifyNodeExecutor(createClarifyNodeExecutionPorts(state)),
    'clarify-cross-agent': new CrossClarifyNodeExecutor(
      createCrossClarifyNodeExecutionPorts(state),
    ),
    'call-workflow': new CallWorkflowNodeExecutor(createChildCallNodeExecutionPorts(state)),
    'call-workgroup': new CallWorkgroupNodeExecutor(createChildCallNodeExecutionPorts(state)),
    script: new ScriptNodeExecutor(createScriptNodeExecutionPorts(state)),
    'code-host-call': new CodeHostCallNodeExecutor(createCodeHostNodeExecutionPorts(state)),
    'code-round': new RetiredCodeRoundNodeExecutor(),
  } satisfies NodeExecutorMap

  const branch = createNodeBranchActivationPorts(state)
  return new NodeExecutionGateway(new ClosedNodeExecutorRegistry(executors), {
    judge: (request) => judgeBranchActivation(branch, request),
  })
}

function gatewayFor(
  state: TaskMechanicsState,
  wrapperRuntimeFactory: WrapperRuntimeFactory,
): NodeExecutionGateway {
  const existing = gateways.get(state)
  if (existing !== undefined) return existing
  const created = buildGateway(state, wrapperRuntimeFactory)
  gateways.set(state, created)
  return created
}

/** The sole production entry for one ready DAG node. */
export function executeNode(
  state: TaskMechanicsState,
  args: OneNodeArgs,
  wrapperRuntimeFactory: WrapperRuntimeFactory,
): ReturnType<NodeExecutionGateway['executeNode']> {
  return gatewayFor(state, wrapperRuntimeFactory).executeNode({
    node: args.node,
    task: { taskId: state.taskId },
    scope: { scopeId: state.containerOf.get(args.node.id) ?? null },
    containerRunId: args.containerRunId,
    iteration: args.iteration,
    execution: { ...(state.opts.signal === undefined ? {} : { signal: state.opts.signal }) },
    ...(args.handOver === undefined ? {} : { handOver: args.handOver }),
  })
}

/** Shared typed host lane used by the workgroup adapter during T10 cutover. */
export function executeWorkgroupHost(
  state: TaskMechanicsState,
  request: WorkgroupHostExecutionRequest,
  wrapperRuntimeFactory: WrapperRuntimeFactory,
) {
  return gatewayFor(state, wrapperRuntimeFactory).executeHost(request)
}

/**
 * RFC-164 / RFC-187 §4 — what the workgroup engines read besides the host run (moved here from
 * nodeMechanics.ts, RFC-406): status broadcasts for this task, and the canonical delta for the
 * zero-delta-done warning.
 */
function workgroupEngineSupport(
  state: TaskMechanicsState,
): Omit<WorkgroupTurnHostOperations, 'runHost' | 'finishedTurn'> {
  const { taskId } = state
  return {
    unsentQuestions: () => state.opts.taskDagCollaboration.loadUnsentQuestions(taskId),
    owesAnswer: async (nodeId) =>
      (await state.opts.taskDagCollaboration.loadQuestionTargets(taskId)).owed.has(nodeId),
    // RFC-669: the drive's task topic (the application's), through the concrete publish.
    broadcastNodeStatus: (nodeRunId, nodeId, status) =>
      publishNodeStatus(state.opts.realtime, taskId, nodeRunId, nodeId, status as NodeStatus),
    // RFC-187 §4 — canonical delta for the zero-delta-done warn, summed over every canonical repo at its own
    // worktree/base (RFC-414: the git reads are infrastructure/local/canonicalDelta.ts; RFC-725: through the
    // deployment's workspace git operations the drive carries).
    getCanonicalFilesChanged: () =>
      countCanonicalFilesChanged(state.repos, state.opts.workspaceGitOperations),
  }
}

/** Workgroup engines keep their hook shape while the host body resolves through the registry. */
export function buildNodeExecutionWorkgroupHooks(
  state: TaskMechanicsState,
  wrapperRuntimeFactory: WrapperRuntimeFactory,
  /** Runs whose change the recovery before this drive could not merge. */
  unmerged: MergeRecoveryReport['unmerged'],
): WorkgroupTurnHostOperations {
  return {
    ...workgroupEngineSupport(state),
    finishedTurn: (nodeRunId) =>
      finishedHostTurn(createAgentNodeExecutionPorts(state), {
        nodeRunId,
        unmerged: unmerged.get(nodeRunId),
      }),
    runHost: (host) =>
      executeWorkgroupHost(
        state,
        {
          lane: 'workgroup-host',
          task: { taskId: state.taskId },
          host,
          execution: {
            ...(state.opts.signal === undefined ? {} : { signal: state.opts.signal }),
          },
        },
        wrapperRuntimeFactory,
      ),
  }
}
