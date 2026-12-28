export { nodeOutputSlot } from '../domain/runSelection/nodeOutputSlot'
export type { NodeRunPromptReader } from '../application/ports/nodeRunPromptContent'
export type {
  NodeRunCheckpointSnapshot,
  NodeRunDispatchFacts,
  NodeRunFactSnapshot,
} from '../application/ports/nodeRunQueries'
export type { PortArtifactReader } from '../application/ports/portArtifactContent'
export { isPathishKindString, subsetArchiveJson } from '../domain/portArtifacts'
// RFC-453: the node-run timeline order (review rows by their round anchor) for workspace-insight's node scope.
export { compareNodeRunsForTimeline } from '../application/reviewRoundTiming'
// RFC-485: the node-run, node-output and task-gate query factories reach collaboration through its participant bindings
// and memory through its assembly input (bootstrap takes them from task-execution's composition); public/types offers the
// closed reads `TaskNodeRunReads`, `TaskNodeOutputReads` and `TaskGateQueries`.
export { resolveHandlerRun } from '../application/resolveHandlerRun'
export { isGateRun } from '../domain/nodeRunRole'
export { createRunHistorySnapshot } from '../application/runHistory'
export type { RunHistoryFacts } from '../application/runHistory'
// A question given to a node asks for its rerun. Collaboration refuses the question when nothing would come of that, and
// lets the rerun wait where the scheduler comes next.
export { createRerunReach } from '../domain/rerunReach'
export type { RerunReach } from '../domain/rerunReach'
// RFC-482: the run selection reader reaches collaboration through its participant bindings (`TaskRunSelectionReads`
// in public/types is the contract); the table reader factory stays inside Task Execution.

// RFC-354 — frame primitives offered to the legacy `services/` pickers and
// predicates (dispatchFrontier / freshness / runLiveness) until they move in.
// Only the symbols a legacy consumer actually reads are public; the rest of
// the environment-chain vocabulary stays inside the context.
export { loadFrameChain } from '../application/frameChain'
export { resolveSourceFrame } from '../domain/environmentChain'

// RFC-730: `readWrapperGitBaseline` left with its only outside reader (workspace-insight takes the baseline decoded in
// the task insight snapshot); it lives in `domain/wrapperProgress.ts`.

// RFC-478：`createRunHistoryBatchSnapshot`、`resolveTaskLaunchRuntimeConfiguration`、`TaskLaunchConfigurationQueries`、
// `createTaskDetailQueries` 与 `createTaskPreparationQueries` 模块外唯一的生产读者是 `services/task.ts`，它退役后撤出（本模块改取定义处）。

// RFC-482: `createTaskSubjectQueries` reaches collaboration through its participant bindings; `TaskSubjectQueries` is public.
export {
  isTurnEngineTaskSubject,
  taskSubjectFromDefinition,
  workgroupHasNoLeader,
} from '../domain/taskSubject'

export { hasTaskRollbackCheckpoint } from '../domain/taskCheckpointRollback'
/** RFC-326: collaboration's review decision asks this before it rolls a worktree back; the status writers ask it in their transaction. */
export { assertNodeRunSourceTerminationAdmission } from '../domain/nodeRunSourceTermination'
/** RFC-477: single-agent launch payload validation (integration's scheduled tasks validate the same shape). */
export { validateAgentLaunchShape } from '../domain/agentHostWorkflow'
// RFC-395 II-a 的节点回滚计划（`taskRollbackPlan`）此前从这里出去，只因 legacy 的 `services/nodeRollback.ts` 不得
// import 模块内部；RFC-477 把回滚迁进 task-execution（`infrastructure/nodeRollback.ts`），它改取定义处，这一项撤出 public。

export { parseConsumedJson } from '../domain/consumedInputs'

// RFC-483: the SQL conditions `nodeRunStatusCondition`, `taskGateOpenCondition` and `taskGateVisibleCondition` left the public:
// collaboration's badge read model (their only use outside this module) takes them through its participant bindings, which
// bootstrap fills from task-execution's composition.

export type {
  TaskDispatchContext,
  TaskGateContext,
  TaskGateDefinitionContext,
} from '../application/ports/taskGateQueries'

// RFC-565: the reads that took a bare database handle left the public — `createTaskKnowledgeQueries`,
// `createTaskTriggerQueries`, `listNodeEventContents` (now `TaskKnowledgeQueries.distillationEvents`) and the SQL fragment
// `nonTerminalTaskExists`. Bootstrap builds them on the root handle from task-execution's composition and hands them to
// memory and integration, which type their inputs with the closed reads below.

export type { TaskKnowledgeQueries } from '../application/ports/taskKnowledgeQueries'
export type { TaskTriggerQueries } from '../application/ports/taskTriggerQueries'

// RFC-478：两个查询工厂撤出后，它们的返回类型 `TaskDetailQueries` / `TaskPreparationQueries` 也没有模块外读者，一并撤出。

// RFC-730: `TaskWorktreeLocator` / `TaskWorktreeLocation` left with their only outside reader (workspace-insight's file
// content reads the task insight snapshot); the worktree files route reads the port from `application/ports`.

// RFC-477: `callRowHumanWait` / `readTaskResourceUsage` left public with their only outside consumer — the
// resource-limit policy, now task-execution's `application/resourceLimitEnforcement.ts`.

export { nextRetryIndex } from '../application/nextRetryIndex'
