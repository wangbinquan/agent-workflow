// Shared types and schemas between frontend and backend.

export const SHARED_PACKAGE_VERSION = '0.0.0'

export * from './schemas/agent'
export * from './schemas/utf16Length'
export * from './employeeTerminalKind'
export * from './systemIdentity' // RFC-621
export * from './schemas/apiError'
export * from './schemas/changeNarrative' // RFC-239
export * from './schemas/cachedRepo'
export * from './schemas/clarify'
export * from './schemas/clarifyMindmap'
export * from './clarifyMindmap'
export * from './schemas/config'
export * from './schemas/maintenance' // RFC-338
export * from './schemas/databaseMigration' // RFC-349
export * from './settingsNumericBounds'
export * from './schemas/auth'
export * from './schemas/oidcProvider'
export * from './schemas/resourcePackage'
export * from './schemas/operationRevision'
export * from './schemas/permission'
export * from './schemas/repo'
export * from './schemas/resourceAcl'
export * from './schemas/resourceName' // RFC-264
export * from './schemas/intentChangeset' // RFC-234
export * from './schemas/intentSession' // RFC-234
export * from './schemas/startupVerification' // RFC-280
export * from './schemas/runtimeInventory' // RFC-297
export * from './startupVerification' // RFC-463: RFC-280 的启动核验判定
export * from './inventoryObservation' // RFC-463: RFC-297 的清单观测构造
export * from './declaredInjection' // RFC-491: RFC-280 的声明清单构造
export * from './schemas/importRef'
export * from './schemas/humanGate'
export * from './schemas/review'
export * from './schemas/reviewCollab' // RFC-340
export * from './schemas/runtime'
export * from './schemas/observation'
export * from './schemas/processMetrics' // RFC-616
export * from './schemas/observability' // RFC-630
export * from './processCause' // RFC-616
export * from './processHeat' // RFC-616
export * from './workgroupHostRun' // RFC-616
export * from './schemas/mcp'
export * from './schemas/mcpProbe'
export * from './schemas/mcpRuntimeTest' // RFC-238
export * from './schemas/fusion'
export * from './schemas/memory'
export * from './memoryTags' // RFC-327
export * from './schemas/plugin'
export * from './schemas/repoBatchImport'
export * from './schemas/skill'
export * from './schemas/skillProvenance'
export * from './schemas/skillVersion'
export * from './schemas/overview' // RFC-190
export * from './schemas/task'
export * from './schemas/scheduledTask' // RFC-159
export * from './schemas/taskCollab'
export * from './schemas/taskFeedback'
export * from './schemas/user'
export * from './schemas/workflow'
export * from './schemas/workgroup' // RFC-164
export * from './schemas/workgroupRuntime' // RFC-164 PR-2
export * from './schemas/sessionView'
export * from './schemas/structuralDiff'
export * from './schemas/codeIntel' // RFC-258
export * from './schemas/ws'
export * from './sessionView'
export * from './inventory'
export * from './clarify'
export * from './git-url'
export * from './prompt'
export * from './runtimeBuiltins' // RFC-295
export * from './templateAuthority' // RFC-295
export * from './promptFencing' // RFC-200
export * from './templateRef' // RFC-292
export * from './callGoalTemplate' // RFC-292
export * from './triggerContext' // RFC-292
export * from './webhookTriggerContext' // RFC-292
export * from './webhookTaskSourceLink' // RFC-298
export * from './workflowTemplateSurfaces' // RFC-292
export * from './workflowMigration' // RFC-292
export * from './agent-md'
export * from './agent-md-serialize' // RFC-234
export * from './intentSecretSlots' // RFC-234
export * from './intent-dump-serialize' // RFC-234
export * from './nulText' // RFC-746
export * from './skill-md'
export * from './skill-path'
export * from './skill-zip'
export * from './outputKinds'
export * from './gitFailureClass'
export * from './lifecycle'
export * from './lifecycle-alerts'
export * from './diagnose-repair'
export * from './schemas/taskDiagnostics' // RFC-452
export * from './node-kind-behavior'
export * from './workflow-sync-diff' // RFC-109
export * from './workflow-canonical' // RFC-199
export * from './workflowScope'
export * from './workflowNodeGeometry' // RFC-302
export * from './workflowWrapperGeometry' // RFC-302
export * from './workflowLayout' // RFC-302
export * from './loopPolicy' // RFC-236
export * from './workgroup-canonical' // RFC-225
export * from './mcp-operation' // RFC-201
export * from './plugin-operation' // RFC-201
export * from './workflow-yaml' // RFC-199
export * from './workflow-node-references' // RFC-199 T7.1
export * from './task-questions' // RFC-120
export * from './taskOperations' // RFC-244
export * from './taskChildren' // RFC-602
export * from './taskCreation' // RFC-310 — unified task creation capability registry
export * from './taskCatalog' // RFC-310 — task-source discovery and unified catalog page
// RFC-060 PR-E: removed `./sharding` (was RFC-055 agent-multi sharding strategy
// helpers — agent-multi NodeKind has been removed in favor of wrapper-fanout).
export * from './kindParser'
export * from './agentCapability' // RFC-166
// RFC-167 generation protocol (orchestrator output → WorkflowDefinition). The
// separate `dynamic_workflow_spaces` resource was reverted (2026-07-11 pivot:
// dynamic workflow became a workgroup mode); only the generation protocol +
// conversion survive, reused by the workgroup dynamic-mode engine.
export * from './dynamicWorkflow' // RFC-167
export * from './agentLaunchForm' // RFC-218
export * from './shardingRegistry'
export * from './signalPromptGuard'
export * from './wrapperFanout'
export * from './nodePorts'
export * from './scriptNode' // RFC-253
export * from './capabilityParams' // RFC-304 T47
export * from './demoContent' // RFC-307 — platform-seeded sample content
export * from './schemas/capabilityTemplate' // RFC-304 T57
export * from './workflowNodeAncestry' // RFC-269（RFC-253 抽取）
export * from './privilegedNodeRedaction' // RFC-270
export * from './tokenReadRedaction' // RFC-643 (RFC-247 D9 rules)
// RFC-271 决策 29 — 统一引用模型（归一化 AST + 六域 wire codec + 解析契约）。
export * from './ref'
// RFC-271 — ResourceBundle 表达层（payload / op / 闭合性 / 脱敏投影）。
export * from './bundle'
// RFC-269 — code-host call node: action registry, template encoding and path
// judgements. Trigger context is owned by the source-neutral exports above.
export * from './codeHost/actions'
export * from './codeHost/authorProjection'
export * from './codeHost/path'
export * from './codeHost/template'
export * from './codeHost/templateProjection' // RFC-295
export * from './workflowCalls'
export * from './resourceReferences'
export * from './scheduleTime' // RFC-159
export * from './worktree-files'
// RFC-079 — review multi-document mode pure helpers.
export * from './reviewMultiDoc'
// RFC-326 — non-overlapping string occurrence primitives shared by the backend
// anchor canonicaliser, the collaboration anchor resolver and the web highlighter
// (one implementation of "which occurrence is the N-th"). Zero dependencies.
export * from './textOccurrences'
// RFC-079 — list wire-form splitter. Re-exported from its dependency-free
// module (NOT outputKinds/list) so the barrel never pulls the parametric
// handler registry into a module-init cycle (see listWire.ts header).
export * from './listWire'
// RFC-083 — structural-diff symbol-graph set-diff + summary aggregation.
// Dependency-free leaf (type-only import from the schema), re-exported here so
// the barrel never drags a registry-coupled module into a module-init cycle
// (same discipline as listWire; see structuralDiffGraph.ts header).
export * from './structuralDiffGraph'
// RFC-154 — per-runtime config-dir injection profile (protocol defaults +
// reserved spawn env keys). Dependency-free leaf.
export * from './runtimeConfigDir'
// RFC-239 — RFC-088 breaking-risk semantics, hoisted from the frontend so the
// change-group model computes severity identically on both ends. Dependency-free
// leaf (type-only import from the structural-diff schema).
export * from './structureSemantics'
// RFC-239 — deterministic change-group model shared by the overview sidebar
// and the AI-narrative input. Dependency-free leaf.
export * from './changeGroups'
// RFC-248/249 — 仓库组显式目录树。schema 与**纯**布局代数（节点规范化 /
// 子树变换 / 递归展平 / 包含关系 / 排除计划 / 分支序号 / 仓 key）。零 DB /
// 零 fs 依赖，前端编辑与后端物化共用，两边不可能算出不同的布局。
export * from './schemas/repoGroup'
export * from './repoGroupLayout'
export * from './workspaceConvention' // RFC-308 — canonical in-repo platform workspace
export * from './platformEnv'
// RFC-257 — 代码平台 webhook 触发器：事件信封 / 触发器规则 / 三形态启动参数
// 模板封套 / 投递与触发 closed enum，以及模板变量的纯函数面（保存期静态校验
// 与运行期渲染同源）。零 DB / 零 fs 依赖，前后端共用。
export * from './schemas/webhook'
export * from './schemas/hostedBackup'
export * from './schemas/codeHost' // RFC-269
export * from './schemas/repositoryTransport' // RFC-321
export * from './repository-transport' // RFC-321 — pure managed Git transport resolution
export * from './webhookTemplate'
// RFC-262 — upload 文件名净化与落点判重的纯函数面。启动表单提交前与 daemon
// 收到 multipart 后跑的是同一套规则，两边不可能给出不同判定。零依赖叶子。
export * from './uploadNaming'
// RFC-310 — 数字员工配置资源「新建」的前后端共用契约：端点 base + 各族最小
// 完整请求体的纯函数。创建对话框调它发请求，后端契约测试调它打真实 app，
// 两边不可能对不上（此前对不上两次，都是用户在 UI 上撞出来的）。
export * from './developmentConfigCreate'

// RFC-371 original durable native owner contracts.
export * from './workflowOutputEvidence'
export * from './workflowOutputEnvelope' // RFC-458

export * from './schemas/executionStatus'

export * from './schemas/clarifyDecision'

export * from './nodeRunOrder'
export * from './schemas/repositoryContentBaseline'
export * from './schemas/graphDesign'
export * from './schemas/artifactElementAnchor'

export { EXECUTION_CONTRACT_RESULT_PORT } from './executionContractPorts'
export {
  WORKGROUP_TURN_CLARIFY_NODE_ID,
  WORKGROUP_TURN_LEADER_NODE_ID,
  WORKGROUP_TURN_MEMBER_NODE_ID,
} from './workgroupHostIdentity'
export * from './schemas/graphReview'
export * from './schemas/reviewExperiment'
export * from './schemas/reviewCheck'
export * from './schemas/workflowEvaluation'
