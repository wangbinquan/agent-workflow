import type { TaskExecutionPermitRegistry } from '../application/ports/taskExecutionPermits'
import type { TaskMemorySnapshotPort } from '../application/ports/taskMemorySnapshots'
import type { PortArtifactOperations } from '../application/ports/portArtifactContent'
import type {
  IsolationWorkspaceFactory,
  RepositoryGitWorkspaceFactory,
} from '@/modules/source-control/public/types'
import type { NodeRunRuntimePersistence } from '@/modules/task-execution/application/ports/nodeRunRuntimePersistence'
import type { CallObservations } from '@/modules/run-observability/public/participants'
import type { AgentRunSettledObserver } from '@/modules/task-execution/application/ports/agentRunSettledObserver'
// RFC-349 provider-neutral task drive options. Provider clients are captured
// by infrastructure participants and never cross the scheduler/runtime seam.
import type { Language, ScriptLanguage } from '@agent-workflow/shared'
import type { TaskDagCollaborationOperations } from '../application/ports/taskDagCollaborationOperations'
import type { CollaborationRuntimeMechanics } from '../application/ports/collaborationRuntimeMechanics'
import type { RepositoryPublicationTransport } from '@/modules/source-control/public/types'
import type {
  CodeHostConnectionResolver,
  CodeHostRequestPort,
} from '../application/ports/codeHostNodeExecution'
import type { Logger } from '@/platform/logging/logger'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import type { DelegatedRequestAuthorityFactory } from '@/modules/identity-access/public/participants'
import type { TaskExecutionResourceBinding } from '../application/ports/taskExecutionResourceSnapshots'
import type { TaskMemoryInjectionPort } from '../application/ports/taskMemoryInjection'
import type { TaskExecutionPersistence } from '@/modules/task-execution/application/ports/taskExecutionPersistence'
import type { RuntimeSessionLeaseOperations } from '@/modules/task-execution/application/ports/runtimeSessionLeaseOperations'
import type { RuntimeExecutionQueries } from '@/modules/runtime-management/public/queries'
import type { DynamicWorkflowPersistence } from '@/modules/task-execution/application/ports/dynamicWorkflowPersistence'
import type { DynamicWorkflowLayerOneValidation } from '../application/ports/dynamicWorkflowGenerate'
import type { WorkgroupTurnsOperations } from '../application/ports/workgroupTurnsOperations'
import type { ChildExecutionLaunchOperations } from '../application/ports/childExecutionLaunchOperations'
import type { TaskOperationConfigurationQueries } from '../application/ports/taskOperationConfiguration'

import type { NodeRunPromptOperations } from '../application/ports/nodeRunPromptContent'
import type { TaskAgentRunFamily } from '../application/ports/taskAgentRunFamily'
import type { TaskScriptRunFamily } from '../application/ports/taskScriptRunFamily'
import type { ChildTaskBudgetRuntime } from '../infrastructure/childBudget'
import type { TaskTerminalWatch } from '../infrastructure/executionWatch'
import type { TaskReviewMutationQueueInstance } from '../infrastructure/reviewMutationQueue'
import type {
  WorkspaceExcludeProfileFactory,
  WorkspaceGitOperations,
} from '@/modules/source-control/public/participants'
import type { NodeStatusEvents } from '../application/ports/nodeExecutionSupport'
import type { TaskRealtimeTopic } from '../infrastructure/realtimeTopics'

export interface RunTaskOptions {
  taskId: string
  /** Required in bound production execution; fixtures select their participant explicitly. */
  observationInvocations?: CallObservations
  /** RFC-349 bootstrap-selected provider-neutral memory injection reads.
   * Optional only at legacy direct-test construction sites; the TaskEngine
   * composition rejects a real drive before reading task state when absent. */
  memorySnapshots?: TaskMemorySnapshotPort
  memoryInjectionQueries?: TaskMemoryInjectionPort
  /** RFC-349 bootstrap-selected task-execution persistence bundle. */
  persistence?: TaskExecutionPersistence
  /** RFC-349 bootstrap-selected native runtime session ownership operations. */
  runtimeSessionLeases?: RuntimeSessionLeaseOperations
  /** RFC-349 bootstrap-selected runtime registry aggregate. */
  runtimeRegistry?: RuntimeExecutionQueries
  nodeRunRuntime?: NodeRunRuntimePersistence
  /** Live prompt content selection, bound again for every child drive. */
  nodeRunPrompts?: NodeRunPromptOperations
  /** Selected again by each child drive; never serialized as inherited configuration. */
  portArtifacts?: PortArtifactOperations
  /** Complete invocation family selected by bootstrap for this drive. */
  taskAgentRuns?: TaskAgentRunFamily
  /** Complete script effects selected again for every effective drive. */
  taskScriptRuns?: TaskScriptRunFamily
  /** Complete profile factory selected at bootstrap and rebound for each drive. */
  workspaceExcludeProfiles?: WorkspaceExcludeProfileFactory
  /** Bootstrap selects a complete factory; each effective canonical scene binds its own scope. */
  isolationWorkspaces?: IsolationWorkspaceFactory
  repositoryGitWorkspaces?: RepositoryGitWorkspaceFactory
  /** RFC-725: the deployment's workspace git operations (the zero-delta warning's canonical delta). */
  workspaceGitOperations?: WorkspaceGitOperations
  /** Collaboration-owned DAG scheduling projection selected by bootstrap. */
  taskDagCollaboration?: TaskDagCollaborationOperations
  /** Collaboration-owned node/review/clarify mechanics selected by bootstrap. */
  collaborationRuntime?: CollaborationRuntimeMechanics
  /** Provider-selected Resource Catalog turn ledger. */
  workgroupTurns?: WorkgroupTurnsOperations
  /** Provider-selected durable child creation used by call nodes. */
  childLaunch?: ChildExecutionLaunchOperations
  /**
   * RFC-669: the application's task topic (`/ws/tasks/:id`, the one its channel table subscribes on). The wrapper status
   * publisher and the workgroup engine hooks publish `node.status` on it.
   */
  realtime?: TaskRealtimeTopic
  /** RFC-669: the node status port over `realtime`; the runtime participants build it once per application. */
  nodeStatus?: NodeStatusEvents
  /** RFC-349 provider-selected dynamic-workflow state and Resource Catalog
   * validation projection. Required only when the durable task selects the
   * dynamic-workflow generation engine; that engine fails closed if absent. */
  dynamicWorkflow?: Readonly<{
    persistence: DynamicWorkflowPersistence
    validation: DynamicWorkflowLayerOneValidation
  }>
  /** Provider runtime identity used only to share daemon-wide process pools. */
  executionPermits?: TaskExecutionPermitRegistry
  processConcurrencyScope?: object
  /** RFC-347 bootstrap-owned delegated authority factory for child calls. */
  identityAccess?: Readonly<{
    delegatedRequests: DelegatedRequestAuthorityFactory
    taskExecutionResources: TaskExecutionResourceBinding
  }>
  appHome: string
  /**
   * RFC-328 exact durable claim, supplied only by the claim→attach handoff.
   * Optional solely for legacy unit fixtures that call runTask against an
   * ownerless in-memory database; a durable claimed owner always requires it.
   * It is intentionally absent from the child inheritance registry because a
   * child task obtains its own intent/epoch.
   */
  executionContext?: TaskExecutionContextRef
  /**
   * RFC-304: fences MR leases across a restart. A lease minted by a previous
   * daemon is void, so a machine that died holding leases does not lock every
   * MR it touched until each one expires. Defaults to `'dev'` when unset, which
   * is correct for tests and single-process runs.
   */
  daemonGeneration?: string
  /** TEST-ONLY runtime-neutral command-head override (mock binaries; its
   *  presence also keeps real credential bridges off — RFC-282 C1). */
  binaryOverride?: readonly string[]
  /** Daemon config path — config.opencodePath/claudeCodePath fold into the
   *  FROZEN binary at mint time (RFC-282 C1-2; RFC-111 D15 alignment). */
  configPath?: string
  /** Bootstrap supplies the same live configuration capability at every drive,
   * including children; it is never serialized in a child run-config bag. */
  operationConfiguration?: TaskOperationConfigurationQueries
  log?: Logger
  /**
   * When aborted, any node currently running is SIGTERMed via runNode and the
   * task transitions to status=canceled. Subsequent nodes are not started.
   */
  signal?: AbortSignal
  /**
   * Default per-node timeout in ms (from settings). RFC-115: the per-node
   * `timeoutMs` override is removed — this global value applies to every node.
   */
  defaultPerNodeTimeoutMs?: number
  /**
   * RFC-115: global per-node retry budget (from config.defaultNodeRetries).
   * Replaces the per-node `retries` override; `?? 3` fallback for mock/unwired.
   */
  defaultNodeRetries?: number
  /**
   * RFC-313: 同会话追问链触顶后允许整体换几次干净会话（from config.sessionRestartBudget）。
   * 与 defaultNodeRetries 相乘决定 attempt 硬上限，见 platform contract
   * `retryAttemptCap`。
   */
  sessionRestartBudget?: number
  /**
   * RFC-253 — administrator interpreter overrides for script nodes. Absent
   * entries resolve from the daemon's PATH.
   */
  scriptInterpreters?: Partial<Record<ScriptLanguage, string>>
  /** RFC-253 — wall clock for one dependency-environment build. */
  scriptDepsInstallTimeoutMs?: number
  /**
   * Daemon-wide pool shared across tasks by AGENT-class process nodes — agent
   * nodes, workgroup host nodes, fan-out shards and aggregators. Default 4.
   * RFC-266: script nodes have their own pool below and no longer compete here.
   */
  maxConcurrentNodes?: number
  /** RFC-266: daemon-wide pool for script nodes, independent of the agent pool. Default 4. */
  maxConcurrentScriptNodes?: number
  /** RFC-269: independent pool for code-host call nodes (default 8). */
  maxConcurrentCodeHostCalls?: number
  /** RFC-269: per-request wall clock; node-level `timeoutMs` overrides it. */
  codeHostRequestTimeoutMs?: number
  /** RFC-269: cap on the `response` port value before explicit truncation. */
  codeHostResponseMaxBytes?: number
  /**
   * RFC-269: the credential service. Absent ⇒ code-host nodes fail with
   * `code-host-not-configured` (the same self-skip discipline the OIDC and
   * webhook surfaces use when `secretBox` is missing).
   */
  codeHostConnections?: CodeHostConnectionResolver
  /**
   * RFC-449: the code-host requests (send / project fallback / recovery probe),
   * injected with the connections. Absent ⇒ code-host nodes fail with
   * `code-host-not-configured`.
   */
  codeHostRequests?: CodeHostRequestPort
  /** RFC-269: outbound fetch seam; production omits it, tests inject a stub. */
  codeHostFetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** RFC-321 exact publication transport; tests may inject, production resolves the daemon key. */
  repositoryPublicationTransport?: RepositoryPublicationTransport
  /** Concurrency cap for fan-out child subprocesses (P-3-02). Default 4. */
  multiProcessSubprocessConcurrency?: number
  /**
   * RFC-060 D.T6: runtime cartesian guard for wrapper-fanout. When a single
   * wrapper-fanout (possibly with nested wrapper-fanouts) would mint more
   * than this many total shards, the wrapper finalizes 'failed' with
   * `wrapper-fanout-cartesian-exceeds-max` rather than minting the shards.
   * Default 256.
   */
  fanoutMaxShardTotal?: number
  /** RFC-243 §3.2: daemon-wide active-child-task cap (default 8). */
  maxActiveChildTasks?: number
  /** RFC-243 §3.2: invocation-chain depth ceiling (default 3). */
  maxInvocationDepth?: number
  /**
   * RFC-048: forwarded verbatim to every `runNode` call so the runner spins
   * up its subagent live-capture poller with the operator-configured cadence.
   * Omitted → runner falls back to its compile-time defaults.
   */
  subagentLiveCapture?: { pollMs: number; consecutiveFailureLimit: number }
  /**
   * RFC-075: model for the built-in commit agent (commit message + push
   * repair). Omitted → opencode's installed default. Repair budget + diff
   * truncation use the DEFAULT_COMMIT_PUSH_* constants (Settings wiring is a
   * follow-up; the runtime reads sensible defaults today).
   */
  commitPushModel?: string
  /** RFC-117: runtime profile NAME for the built-in commit agent (config.commitPushRuntime); wins over commitPushModel. */
  commitPushRuntime?: string
  /** RFC-130 §6.1: deprecated model fallback for the built-in merge-conflict resolver agent (config.mergeAgentModel). */
  mergeAgentModel?: string
  /** RFC-130 §6.1: runtime profile NAME for the built-in merge agent (config.mergeAgentRuntime); wins over mergeAgentModel. */
  mergeAgentRuntime?: string
  /** RFC-075: repair-retry budget; falls back to DEFAULT_COMMIT_PUSH_MAX_REPAIR_RETRIES. */
  commitPushMaxRepairRetries?: number
  /** RFC-075: diff byte cap for the commit-message prompt; falls back to DEFAULT_COMMIT_PUSH_DIFF_MAX_BYTES. */
  commitPushDiffMaxBytes?: number
  /** RFC-308: immutable exclusion settings slice for this scheduler operation. */
  commitPushExcludePatterns?: readonly string[]
  /** RFC-308: resume/retry asks the scheduler to rebuild persisted worktree profiles. */
  ensureWorkspaceProfiles?: boolean
  /** RFC-157: commit-message output language (initial + repair); undefined ≡ en-US. */
  commitPushLang?: Language
  /**
   * RFC-111 D1/D15 + RFC-112: global default runtime NAME (from
   * config.defaultRuntime). At the agent-dispatch site each node's runtime is
   * resolved once from `agent.runtime ?? defaultRuntime` (name → protocol+binary
   * via the registry) and frozen onto node_runs. resume reads the frozen value.
   * Omitted → 'opencode'. Internal agents (commit&push) stay on opencode (D14).
   */
  defaultRuntime?: string
  // RFC-113 §5: the RFC-112 P2 `claudeCodePath` thread is GONE — the built-in
  // claude binary now lives on the claude runtime row's binary_path (config
  // migrated into it) and flows through the normal runtimeBinary freeze.
  /**
   * RFC-366: notified once per settled agent node_run (done / failed). Optional —
   * when bootstrap composes no observer the engine calls the no-op and behaves
   * exactly as it did before, which is what keeps every existing test and the
   * dynamic-workflow path unchanged.
   */
  agentRunSettled?: AgentRunSettledObserver
}

export type BoundRunTaskOptions = RunTaskOptions & {
  readonly observationInvocations: CallObservations
  readonly memorySnapshots: TaskMemorySnapshotPort
  readonly memoryInjectionQueries: TaskMemoryInjectionPort
  readonly persistence: TaskExecutionPersistence
  readonly runtimeSessionLeases: RuntimeSessionLeaseOperations
  readonly runtimeRegistry: RuntimeExecutionQueries
  readonly nodeRunRuntime: NodeRunRuntimePersistence
  readonly nodeRunPrompts: NodeRunPromptOperations
  readonly portArtifacts: PortArtifactOperations
  readonly taskAgentRuns: TaskAgentRunFamily
  readonly taskScriptRuns: TaskScriptRunFamily
  readonly workspaceExcludeProfiles: WorkspaceExcludeProfileFactory
  readonly isolationWorkspaces: IsolationWorkspaceFactory
  readonly repositoryGitWorkspaces: RepositoryGitWorkspaceFactory
  readonly workspaceGitOperations: WorkspaceGitOperations
  readonly taskDagCollaboration: TaskDagCollaborationOperations
  readonly collaborationRuntime: CollaborationRuntimeMechanics
  readonly workgroupTurns: WorkgroupTurnsOperations
  readonly childLaunch: ChildExecutionLaunchOperations
  readonly realtime: TaskRealtimeTopic
  readonly nodeStatus: NodeStatusEvents
  readonly executionPermits: TaskExecutionPermitRegistry
  /** RFC-533: the session's child-task budget (active child cap and call depth, with their live values). */
  readonly childTaskBudget: ChildTaskBudgetRuntime
  /** RFC-535: the session's terminal watch (child-call nodes wait on it). */
  readonly terminalWatch: TaskTerminalWatch
  /** RFC-711: the application's review mutation queue (the drive's terminal cancel write takes the task's turn there). */
  readonly reviewMutationQueue: Pick<TaskReviewMutationQueueInstance, 'run'>
  readonly processConcurrencyScope: object
  readonly identityAccess: NonNullable<RunTaskOptions['identityAccess']>
  readonly dynamicWorkflow: NonNullable<RunTaskOptions['dynamicWorkflow']>
}
