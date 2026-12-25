# 后端代码地图

想改一件事，先在这里找到它归谁、从哪个文件读起。只写位置，不写实现细节；分层规则与依赖方向见
[RFC-294 design](../design/RFC-294-backend-layered-target-architecture/design.md) §2～§3，给使用者看的运行方式见 [architecture.md](./architecture.md)。

路径都相对 `packages/backend/src/`。`tests/docs-code-map.test.ts` 核对：每个模块、每个平台机制都有一行，写到的路径都存在。

## 顶层

| 位置         | 做什么                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `main.ts`    | 进程入口：解析参数、分派到命令                                                                               |
| `cli/`       | 各命令的处理函数                                                                                             |
| `bootstrap/` | 唯一的装配处：选数据库与部署形态、把各模块接起来、启动与停止的次序。从 `bootstrap/daemonApplication.ts` 读起 |
| `modules/`   | 18 个业务模块，见下                                                                                          |
| `platform/`  | 与业务无关的机制，见下；不 import 任何模块                                                                   |

一个模块里：`domain/` 是纯规则，`application/` 是用例与它需要的端口，`infrastructure/` 是端口的实现（SQL、git、进程），`inbound/` 是 HTTP 与 MCP 绑定，`public/` 是别的模块唯一能 import 的合同，
`composition.ts` 与 `composition/` 把它们接起来。表由各模块在 `infrastructure/persistence/` 下声明，`bootstrap/persistenceSchema.ts` 汇总。

## 模块

| 模块                             | 管什么                                                                                 | 主要的 HTTP 前缀                                                                                                                               | 从这里读起                                                                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `modules/task-execution`         | 任务的启动、驱动、恢复、归档；节点与包装器怎样执行；工作组任务房；工作流评测           | `/api/tasks`、`/api/workgroup-tasks`、`/api/workflow-evaluations`                                                                              | 启动 `modules/task-execution/application/launch/launchTask.ts`；执行见下一节                                                                     |
| `modules/resource-catalog`       | 代理、技能、MCP、插件、工作流、工作组及其授权；资源包的导入导出                        | `/api/agents`、`/api/skills`、`/api/mcps`、`/api/plugins`、`/api/workflows`、`/api/workgroups`、`/api/resource-packages`                       | `modules/resource-catalog/application/`（每类资源一个目录）；授权 `modules/resource-catalog/application/resourceAcl.ts`                          |
| `modules/collaboration`          | 评审、反问、任务问题与任务反馈，以及人作出决定之后任务怎样继续                         | `/api/reviews`、`/api/clarify`、`/api/tasks/:id/` 下的问题与反馈                                                                               | `modules/collaboration/application/review/reviewDecision.ts`、`modules/collaboration/application/clarify/`                                       |
| `modules/source-control`         | 仓库的缓存与分组、任务与节点的工作区（取得、隔离、合并、回收）、提交与推送、仓库凭据   | `/api/repos`、`/api/cached-repos`、`/api/repo-groups`、`/api/account`                                                                          | `modules/source-control/application/workspaceMaterialization.ts`、节点隔离与合并 `modules/source-control/infrastructure/local/nodeIsolation.ts`  |
| `modules/runtime-management`     | 运行时档案，OpenCode 与 Claude Code 两个驱动，把代理、技能、MCP 变成运行时读得懂的配置 | `/api/runtimes`、`/api/runtime`                                                                                                                | `modules/runtime-management/infrastructure/drivers/opencode/driver.ts`、`modules/runtime-management/infrastructure/drivers/claudeCode/driver.ts` |
| `modules/identity-access`        | 账号、会话、个人令牌、OIDC、权限点、授权上下文                                         | `/api/auth`、`/api/users`、`/api/oidc`、`/api/tokens`                                                                                          | `modules/identity-access/application/commands/`、登录 `modules/identity-access/inbound/http/authRoutes.ts`                                       |
| `modules/integration`            | GitHub / GitLab 连接、webhook 收发与触发、定时启动、研发自动化的外部适配器             | `/webhooks/:provider`、`/api/webhook-endpoints`、`/api/webhook-triggers`、`/api/webhook-deliveries`、`/api/scheduled-tasks`、`/api/code-hosts` | `modules/integration/application/acceptVerifiedWebhookDelivery.ts`、`modules/integration/application/scheduledTaskScheduler.ts`                  |
| `modules/event-center`           | 事件的来源与目录、订阅与投递、收到事件之后的响应规则                                   | `/api/event-center`                                                                                                                            | `modules/event-center/application/eventCenterService.ts`、`modules/event-center/application/eventCenterWorker.ts`                                |
| `modules/digital-employee`       | 数字员工的类型与定义，案件怎样随事件推进                                               | `/api/digital-employees`、`/api/digital-employee-types`、`/api/employee-cases`                                                                 | `modules/digital-employee/application/runtimeService.ts`、`modules/digital-employee/application/authoringService.ts`                             |
| `modules/development-automation` | 研发类数字员工：需求、设计、开发、合并请求的推进；能力模板；代码历史指标               | `/api/code`、`/api/development-designs`、`/api/capability-templates`                                                                           | `modules/development-automation/application/`；能力模板 `modules/development-automation/application/capability-templates/`                       |
| `modules/execution-contract`     | 数字员工与执行方之间的输入输出合同                                                     | `/api/execution-contracts`                                                                                                                     | `modules/execution-contract/application/executionContractService.ts`                                                                             |
| `modules/memory`                 | 记忆的提炼、候选、批准与注入；评审检查项                                               | `/api/memories`、`/api/memory-distill-jobs`、`/api/review-checks`                                                                              | `modules/memory/application/distill/`、`modules/memory/application/injection/`                                                                   |
| `modules/knowledge-evolution`    | 把批准过的记忆并进技能                                                                 | `/api/fusions`                                                                                                                                 | `modules/knowledge-evolution/application/fusionOrchestration.ts`                                                                                 |
| `modules/intent`                 | 用一句话描述目标，生成待确认的资源改动                                                 | `/api/intent-sessions`                                                                                                                         | `modules/intent/application/turnEngine.ts`、`modules/intent/application/applyCommitPlan.ts`                                                      |
| `modules/run-observability`      | 每次模型调用的记录、用量与价格，统计页面背后的投影                                     | `/api/observability`                                                                                                                           | `modules/run-observability/application/statistics/`、`modules/run-observability/application/projection/`                                         |
| `modules/workspace-insight`      | 任务工作区里的文件、结构化差异、调用关系与变更导读                                     | `/api/tasks/:id/` 下的 `structural-diff`、`file-content`、`change-narrative` 等                                                                | `modules/workspace-insight/application/structuralDiff/`、`modules/workspace-insight/application/changeNarrative.ts`                              |
| `modules/task-catalog`           | 跨来源的任务列表                                                                       | `/api/task-catalog`                                                                                                                            | `modules/task-catalog/application/taskCatalogQueryService.ts`                                                                                    |
| `modules/system-operations`      | 备份与恢复、版本升级与换库、维护计划、设置、诊断、总览                                 | `/api/backup`、`/api/restore`、`/api/database`、`/api/maintenance`、`/api/config`、`/api/overview`                                             | `modules/system-operations/application/restoreOperations.ts`、`modules/system-operations/application/databaseMigrationApplication.ts`            |

## 一个节点怎样执行

| 层       | 决定什么                                           | 位置                                                                |
| -------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| 任务     | 一次驱动从开始到收场，任务落到哪个状态             | `modules/task-execution/engine/task/runTask.ts`                     |
| 作用域   | 哪些节点现在可以跑，一轮结束时算成功、等人还是失败 | `modules/task-execution/engine/scope/runScope.ts`                   |
| 包装器   | git / 循环 / 扇出各自怎样开始一代、推进、结算      | `modules/task-execution/engine/wrapper/wrapperRuntime.ts`           |
| 节点     | 每种节点怎样执行，大多一个与 kind 同名的目录       | 登记表 `modules/task-execution/engine/node/nodeExecutorRegistry.ts` |
| 执行机制 | 许可、隔离工作区、合并回主干、清理，各节点共用     | `modules/task-execution/engine/kernel/assembly.ts`                  |

工作组与动态工作流是另外两种任务引擎：`modules/task-execution/engine/task/workgroupTaskEngine.ts`、`modules/task-execution/engine/task/dynamicWorkflowTaskEngine.ts`。

## 平台机制

| 位置                        | 做什么                                                          |
| --------------------------- | --------------------------------------------------------------- |
| `platform/persistence`      | 两个数据库引擎、事务、schema 的声明与版本、升级与换库、备份归档 |
| `platform/http`             | 路由登记、错误到状态码的映射、请求解析与日志、没有路由接的请求  |
| `platform/operations`       | 操作目录：同一个用例给 HTTP、MCP 与命令行共用                   |
| `platform/mcp`              | MCP 服务端                                                      |
| `platform/websocket`        | WebSocket 连接、主题与权限复查                                  |
| `platform/errors`           | 统一的错误类与类别                                              |
| `platform/background`       | 定时与维护作业的登记、节拍与维护 Worker                         |
| `platform/events`           | 已提交事件的读写与投递                                          |
| `platform/committed-events` | 已提交事件的存储                                                |
| `platform/atomic-apply`     | 跨多个资源的一次性写入                                          |
| `platform/content`          | 数据库之外的文件内容：技能、日志、产物放在哪里、怎样读写        |
| `platform/configuration`    | `config.json` 与安装目录                                        |
| `platform/execution`        | 子进程、守护进程锁、版本号                                      |
| `platform/workspace`        | 工作区的公共约定与 git 版本检查                                 |
| `platform/crewstation`      | 托管部署（CrewStation）的协议客户端                             |
| `platform/contracts`        | 各处共用的小机制：信号量、哈希、任务归档格式等                  |
| `platform/logging`          | 日志与脱敏                                                      |
| `platform/crypto`           | 密文存取                                                        |
| `platform/embedded`         | 打进单文件程序的内容：页面、迁移、库结构的历史、插件脚本        |
| `platform/health`           | 健康页上的计数                                                  |

## 常见的改动

| 想做的事             | 去哪里                                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 加或改一个 HTTP 接口 | 归属模块的 `inbound/http/`；用例写在 `application/`，由 `composition.ts` 交给 `bootstrap/`，挂载次序在 `bootstrap/httpRoutes.ts`                                                                                         |
| 加一个 MCP 工具      | 归属模块的 `inbound/mcp/`；与 HTTP 共用的操作写成 `public/operations.ts` 或模块自己的操作描述符                                                                                                                          |
| 加一张表或一列       | 归属模块的 `infrastructure/persistence/`；新版本与两个引擎的升级步骤见 [升级与回滚手册](./release-upgrade-rollback.md) 与 [开发踩坑](./dev-gotchas.md)                                                                   |
| 加一个定时或维护作业 | 键在 `packages/shared`，节拍在 `platform/background/maintenanceCatalog.ts`，做什么写在归属模块的 `application/maintenanceJobs.ts`                                                                                        |
| 加一种节点           | `NODE_KIND` 在 `packages/shared/src/schemas/workflow.ts`；执行器放进 `modules/task-execution/engine/node/`；其余要改的地方见 [开发踩坑](./dev-gotchas.md) 的“新增 NodeKind”                                              |
| 改代理收到的提示词   | 正文与输出协议 `packages/shared/src/prompt.ts`；用到哪些输入由 `modules/task-execution/application/taskAgentRun.ts` 决定                                                                                                 |
| 接一个新的运行时     | `modules/runtime-management/infrastructure/drivers/`，照两个现有驱动的形状                                                                                                                                               |
| 给一个闭集加取值     | 节点、wrapper、任务引擎、人工门、运行时、代码平台、资源类型都算。先看 [RFC-294 design](../design/RFC-294-backend-layered-target-architecture/design.md) §17：哪些地方编译器会逼着改，哪些要靠人记得；加运行时、可打包资源或工作区种类，另看 [RFC-317 的复核](../design/RFC-317-commons-boundary-hardening/review-2026-12-23.md) §2.2 |
| 改任务或节点的状态   | 允许的转移在 `packages/shared/src/lifecycle.ts`；写入口：任务 `modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence.ts`，节点运行 `modules/task-execution/infrastructure/nodeRunLifecycleTransition.ts` |
| 看架构有没有走样     | `bun run depcheck`；`bun scripts/architecture-report.ts --out <目录>`                                                                                                                                                    |
