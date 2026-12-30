# 环境变量登记表（`AGENT_WORKFLOW_*` / `AW_*`）

> RFC-284 T26（审计 N26 / D 账）——本表是全部同形 token 的**唯一登记面**。
> `packages/backend/tests/rfc284-env-flags-registry.test.ts` 扫描
> `packages/backend/src` 与 `packages/shared/src`：源码里出现而本表未记载的
> token 直接红。新增开关时**先写这里**（含读取点与语义），再落代码。
> 各变量语义以「读取点」源码为准，本表只做索引。

## 运维 / 部署面（daemon 自身读取）

| 变量                                      | 读取点                                                                             | 语义                                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `AGENT_WORKFLOW_HOME`                     | `backend/src/platform/configuration/installationPaths.ts`                          | app home 根目录覆盖（worktrees / skills / runs 等全在其下）                          |
| `AGENT_WORKFLOW_VERSION`                  | `backend/src/platform/execution/version.ts`                                        | 版本号覆盖（dev/测试）；优先于构建期注入值，双缺省 `0.0.0-dev`                       |
| `AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK`     | `backend/src/bootstrap/daemonStart.ts`                                             | `=1` 跳过单二进制完整性自检——最后手段、不安全，错误提示里明示                        |
| `AGENT_WORKFLOW_DEV_LOCK_HANDOFF_MS`      | `backend/src/bootstrap/daemonStart.ts`                                             | dev 模式下单实例 flock 交接的等待毫秒数                                              |
| `AGENT_WORKFLOW_DEV_TYPE_PACKAGE_OVERLAY` | `backend/src/bootstrap/daemonStart.ts`                                             | 仅与 dev lock handoff 同时启用：类型包同 revision 漂移时使用内存草稿，不改冻结 DB 行 |
| `AGENT_WORKFLOW_OPENCODE_BIN`             | `backend/src/modules/runtime-management/infrastructure/drivers/opencode/driver.ts` | opencode 默认 head 覆盖（runtime 行 / config 均未指定时；RFC-143 起保留的历史通道）  |
| `AGENT_WORKFLOW_DATABASE_URL`             | `backend/src/platform/persistence/postgresqlRuntime.ts`                            | PostgreSQL provider 默认连接 URL 变量；配置只保存变量名，状态/日志/回执不复制密钥值  |
| `AGENT_WORKFLOW_EVENT_LOOP_STALL_LOG_MS`  | `backend/src/platform/background/maintenanceService.ts`                            | 事件循环停顿记 WARN 的门槛毫秒（默认 1000，夹在 [采样周期×2, 60000]）；调低用于归因  |

## CrewStation 托管（RFC-370，daemon 自身读取）

部署形态只由 `AW_DEPLOYMENT_MODE` 显式选择：取值在 `backend/src/modules/system-operations/infrastructure/deploymentMode.ts` 读，
只有 `backend/src/bootstrap/deployment.ts` 的 `selectDeployment` 按它挑部署，自动升级另问它适不适用；
托管必需项缺失时拒绝启动并逐项列出（`backend/src/modules/system-operations/infrastructure/crewstation/deploymentEnvironment.ts`）。

| 变量                             | 读取点                                                                                      | 语义                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AW_DEPLOYMENT_MODE`             | `backend/src/modules/system-operations/infrastructure/deploymentMode.ts`                    | `standalone`（缺省）或 `crewstation`；其他值拒绝启动。不从平台变量是否存在推断                                                                                                                                                                                                                        |
| `AW_SECRET_KEY`                  | `backend/src/modules/system-operations/infrastructure/crewstation/deploymentEnvironment.ts` | 托管主密钥：base64 编码的 32 字节（平台 Secret 注入），取代本机 `secret.key` 文件                                                                                                                                                                                                                     |
| `AW_ADMIN_SUBJECTS`              | 同上                                                                                        | 首次访问即建为管理员的 CrewStation 用户 subject 列表（`user:<uuid>` 或裸 id，逗号 / 空白分隔），其余为最低权限                                                                                                                                                                                        |
| `AW_AGENT_PROFILES`              | `backend/src/bootstrap/crewstation.ts`                                                      | 托管执行映射 JSON 数组：`{protocol, model, agentProfileId}`；协议和模型必须精确匹配 Manifest 声明的 Agent 档案，缺失或重复映射拒绝启动／派发                                                                                                                                                          |
| `AW_DATABASE_POOL_MAX`           | `backend/src/modules/system-operations/infrastructure/crewstation/deploymentDatabase.ts`    | 托管实例的 PostgreSQL 连接池上限（1–256，缺省 8）。平台的 PostgreSQL 由多个服务共享，切流交接期间两个发布槽同时在线，套餐允许时再调大                                                                                                                                                                 |
| `AW_GIT_CREDENTIAL_BINDINGS`     | `backend/src/bootstrap/crewstation.ts` / source-control Git credential composition          | 可选的私有 Git 公共绑定 JSON：HTTP `{kind:"http",url,username,passwordSecretId}`；SSH `{kind:"ssh",url,privateKeySecretId,knownHosts}`。最多 32 个精确仓库目标。服务只读 Secret UUID；任务命令获得冻结绑定与 CS 解析的 `AW_GIT_AUTH_0`…`AW_GIT_AUTH_31`，HTTP helper 精确匹配仓库，SSH 固定主机公钥。 |
| `AW_GIT_RUNTIME_BINDINGS`        | source-control `infrastructure/crewstation/gitCredentials.ts`                               | 服务写给任务命令与 Agent 材料的运行时绑定 JSON（`{kind,url,username                                                                                                                                                                                                                                   | knownHosts,authEnv}`，密钥名为 `AW*GIT_AUTH*<n>`），由 CS 解析 Secret 后注入；不是部署配置。与 `AW_GIT_CREDENTIAL_BINDINGS` 分名：CS 会把项目配置作为环境变量交给每个任务容器 |
| `AW_GIT_AUTH_0`…`AW_GIT_AUTH_31` | source-control task-image Git helpers                                                       | 仅 CS 任务容器中的独立 Secret 值；不进入控制面、命令 argv 或仓库配置，不授权任意脚本／文件读取命令。持久命令重入复用原 Secret 引用和平台冻结版本。                                                                                                                                                    |
| `AW_EVENT_SOURCES`               | `backend/src/bootstrap/crewstation.ts`                                                      | 托管事件来源 JSON 数组：producer UUID／代码平台实例／API 根／仓库白名单／目录事件 UUID／endpoint 绑定 revision 与通道 `mode`（`crewstation` 处理事件，`shadow` 只记录不触发）；默认 `[]`，未知来源拒收。托管部署只经 CS 投递事件，没有直连 Webhook 入口（RFC-370 v3 V8）。                            |
| `AW_EVENT_TYPE_IDS`              | `backend/src/bootstrap/crewstation.ts`                                                      | 发布渲染器从同一份 Manifest subscriptions 生成的事件 UUID 数组，通过服务命令的 `/usr/bin/env` 注入；启动时与 AW_EVENT_SOURCES 的事件目录做集合对账，缺项或多项阻止启动。无订阅时默认 `[]`。                                                                                                           |

平台注入、同一读取点使用的非 `AW_*` 变量：`CS_PROJECT`、`CS_SERVICE`、`CS_DATABASE_URL`、`CS_JWKS_URL`、
`PORT`、`CS_PLATFORM_API_URL`（服务必需；迁移 Job 只需前三项），`CS_OBJECTS_URL`（M1 服务必需）、`CS_OBJECT_SPACE_ID`（平台对象空间标识）。
CS RFC-042 数据库恢复 Job 另注入 `CS_DATABASE_RESTORE_REFERENCE`（托管备份的完整恢复引用；`agent-workflow migrate`
据此下载并校验归档、导入空目标库并执行各 owner 的恢复后归一）、`CS_DATABASE_RESTORE_OPERATION`、`CS_OBJECTS_TOKEN`
（读取点 `backend/src/modules/system-operations/infrastructure/crewstation/crewstationDatabaseRestore.ts`；第一项由换库作业
`…/system-operations/application/epochSwitch/hostedJob.ts` 也读一次）。

## 框架 ↔ 子进程契约（daemon 写入、child 读取）

| 变量                                                               | 写入点                                                                                                  | 语义                                                                                                                                                                                    |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AW_ENVELOPE_NONCE`                                                | `backend/src/modules/task-execution/infrastructure/local/scriptRun.ts`                                  | script 节点输出信封 nonce（防内容伪造信封；转义坑见 `envelope.ts` 注释）                                                                                                                |
| `OPENCODE_AW_INVENTORY_OUT`                                        | `packages/shared/src/inventory.ts`（协议常量）                                                          | opencode dump 插件把启动 inventory JSON 写到该路径，框架运行后读回                                                                                                                      |
| `AW_GIT_CRED_HOST` / `AW_GIT_CRED_FILE`                            | `backend/src/main.ts`（credential-helper 子命令模式读取）                                               | 内部 git credential helper 通道（路径/host 而非明文密钥，RFC-205）                                                                                                                      |
| `AW_MANAGED_PROCESS_LAUNCH_NONCE`                                  | `backend/src/platform/execution/local/managedProcessLauncher.ts` 写入与核对，`backend/src/main.ts` 读取 | Windows 编译单二进制递归启动 launcher 的内部入口标记；完整请求仍走回执后的 activation frame，启动真实 target 前删除                                                                     |
| `AW_ADAPTER_SINK` / `AW_EXTERNAL_ID` / `AW_ADAPTER_CONNECTION_REF` | `backend/src/modules/integration/infrastructure/local/developmentAdapterProgram.ts`                     | RFC-310 adapter 子进程契约：one-shot staged sink 目录、requirement 外部需求 ID，以及已发布 Adapter 定义冻结的连接引用（无连接时不注入；env 从空对象构造，只含 PATH/HOME/TMPDIR + 本族） |
| `AW_ADAPTER_QUESTIONS`                                             | 同上（questions.writeback 操作时）                                                                      | 问题集 JSON 随 env 传给 adapter（小 payload；大字节仍走 sink 文件）                                                                                                                     |
| `AW_REQUIREMENT_MOCK_URL`                                          | `backend/src/bootstrap/developmentPurposeRoot.ts`（透传）；mock CLI 读取                                | system-mocks E2E 座席：平台进程 env 存在该名时透传给 adapter 子进程，供 requirement-adapter-cli 找到 mock 上游；真实 adapter 走 connectionRef，不依赖此透传                             |
| `AW_EVENT_INPUT_FILE`                                              | `backend/src/modules/event-center/infrastructure/local/customObserverProgram.ts`                        | 自定义事件观察程序的只读 input envelope 文件；大结果不经 env 传递                                                                                                                       |
| `AW_EVENT_OBSERVER_PROTOCOL`                                       | 同上                                                                                                    | 自定义事件观察程序必须遵守的版本化 stdout envelope 协议标识                                                                                                                             |

### script 节点上下文族（`backend/src/modules/task-execution/infrastructure/local/scriptRun.ts` 组装）

`AW_WORKTREE`、`AW_TASK_ID`、`AW_NODE_ID`、`AW_NODE_RUN_ID`、`AW_RETRY_INDEX`、
`AW_ITERATION`、`AW_SHARD_KEY`、`AW_RUN_DIR`、`AW_INPUT_DIR`、`AW_DEPS_DIR`、
`AW_OUTPUT_MODE`、`AW_REPOS_JSON`、`AW_PORT_NAMES`、`AW_PORT_<NAME>`、
`AW_PORT_FILE_<NAME>`（大端口落盘间接层，`packages/shared/src/scriptNode.ts`）、
`AW_PORT_MY_PORT`（同上，保留名）、`AW_PORT_DIFF`（`backend/src/modules/task-execution/domain/scriptPorts.ts`，
diff 端口的免拷贝特例）、`AW_PORT_PROMPT`（RFC-310 PR-11 数字员工 program 步骤：合成的
script host 快照只有 `prompt` 一个输入端口，程序从这里拿平台提示词——见
`backend/src/modules/task-execution/domain/digitalEmployeeHost.ts`）、`AW_PORT_CONTRACT_INPUT` /
`AW_PORT_FILE_CONTRACT_INPUT`（RFC-310 PR-19 平台执行合同：小输入直接注入，超过 script
端口阈值后只保留落盘文件路径；定义点
`backend/src/modules/execution-contract/domain/model.ts`）。语义契约见 script 节点相关 RFC / 源码；
此处只登记名字防漂移。

### development pipeline adapter 上下文族（`backend/src/modules/integration/infrastructure/local/developmentAdapterProgram.ts` 组装，RFC-310 PR-6）

pipeline-gate adapter 子进程的最小 env 面（空环境构造 + 固定基础变量之外的叠加）：

`AW_PIPELINE_HEAD`（采集/触发/重跑锚定的 MR head sha）、`AW_PIPELINE_TARGET`（collect 的
target 引用）、`AW_PIPELINE_GATES`（collect/trigger 的 gate key CSV）、`AW_PIPELINE_GATE`
（rerun 的单 gate key）、`AW_IDEMPOTENCY_KEY`（trigger/rerun 的平台幂等键，provider 幂等面
与 response-lost adopt 的依据）、`AW_PIPELINE_MOCK_URL`（system-mocks 上游座席，仅测试/装配
注入；`packages/system-mocks/src/development/pipeline-adapter-cli.ts` 消费，另有测试后门
`AW_PIPELINE_FIXTURE_JSON` 喂本地 fixture 防「子进程→回环 HTTP」坑）。`AW_ADAPTER_SINK`/
`AW_EXTERNAL_ID` 等 requirement 族沿用既有登记。

### development approval adapter 上下文族（同 `developmentAdapterProgram.ts` 组装，RFC-310 PR-12）

外部审批 gateway adapter 子进程的最小 env 面（与 pipeline 族同一个空环境构造，按 op 叠加）：

`AW_APPROVAL_STEP_RUN`（submit：发起该审批的 step run 引用）、`AW_APPROVAL_DRAFT_REF`
（submit：Agent/script 准备好的审批材料 blob 引用——平台只传引用，不传正文）、
`AW_APPROVAL_DEADLINE`（submit：平台侧 deadline，供 provider 呈现，不由 provider 决定）、
`AW_APPROVAL_INTENT_DIGEST`（submit：意图内容寻址指纹，重放对拍用）、
`AW_IDEMPOTENCY_KEY`（submit/lookup 共用的平台幂等键——response-lost 后按它 lookup 认领，
绝不重复提交）、`AW_APPROVAL_CORRELATION_REF`（observe：provider 回执的关联引用）、
`AW_APPROVAL_MOCK_URL`（system-mocks 上游座席，仅测试/装配注入；由
`backend/src/bootstrap/developmentPurposeRoot.ts` 从平台进程 env 透传给子进程，
`packages/system-mocks/src/development/approval-adapter-cli.ts` 消费。真实 adapter 走
connectionRef，不依赖此透传）。

### RFC-333 人工门 decision commit→wake 进程 E2E 屏障（仅专用测试二进制）

`AW_E2E_HUMAN_GATE_DECISION_BARRIER_DIR`（专用 E2E 二进制在 decision 已提交、wake
尚未发生的窗口写入就绪文件，并等待测试进程放行）、
`AW_E2E_HUMAN_GATE_DECISION_BARRIER_KIND`（可选的 `review` / `clarify` / `questions` 精确门类型）。
两者只在构建期 `AW_E2E_BUILD=true` 的 test-only artifact 中生效；正式二进制把该构建期
define 固定为 `false`，所以同名进程变量不会暂停正式服务。

### 编译产物 E2E stub 选择器（仅专用测试二进制）

`AW_STUB_MODE` 由 `backend/src/main.ts` 的 `__managed-process-output-probe` 注入给
`scripts/build-binary.ts` 生成的多模式 stub，用于在 hosted Windows 上验证
「编译 daemon → 编译 launcher → 编译 runtime」完整链路的 stdout 传递。该 probe 先检查
`AW_E2E_BUILD`；正式二进制拒绝进入此路径，不把该变量作为生产运行时配置。

### RFC-631 / RFC-632 / RFC-634 / RFC-635 测试/E2E 加速开关（仅测试环境与专用测试二进制）

- `AW_TEST_FIXTURE_CACHE_DIR`：测试专用 job 本地不可变夹具缓存根目录（须为绝对路径，永不进入 `actions/cache`）。由 `backend/src/platform/persistence/migration/freeze/sourceManifest.ts` 在 `AW_OP_SOURCE_CATALOG_CACHE_DIR` 未设置时作为回退目录，并在 `openPostgresqlScratch({ requireEmpty: true })` 通过后按摘要读写不可变 epoch-1 PostgreSQL 参考目录缓存（写回前仍走完整摘要校验与每操作 `cache.writeOnce`），由 `backend/src/platform/persistence/sqlite/baseline.ts` 与 `backend/src/platform/persistence/sqlite/databaseClient.ts` 按完整头合同摘要原子缓存 SQLite 基线模板字节以加速 `createInMemoryDb()` 与空库 `openDb()`，同时为 `R2Harness` / `epoch2HostedSuccessor` / `releaseUpgrade` 承载单 job 级目录与基线缓存；生产环境不设置。
- `AW_OP_SOURCE_CATALOG_CACHE_DIR`：RFC-632 专用纯 JSON 自验签内容寻址 epoch-1 源目录缓存目录（须为绝对路径，存 `<chainDigest>-pg<major>.json`，绝不存集群级 PG 模板库 marker）。由 `backend/src/platform/persistence/migration/freeze/sourceManifest.ts` 与测试辅助读写，读取时严格密码学验签；相对路径或未设置时自动忽略/回退；生产环境不设置。
- `AW_V3_HISTORY_CATALOG_CACHE_DIR`：RFC-634 专用纯 JSON 自验签 V3 规范 head PostgreSQL 历史目录缓存目录（须为绝对路径，仅由 `backend/tests/helpers/rfc395V3Harness.ts` `V3Harness.catalog()` 读写 `v3-history-catalog-<planDigest>-<metaDigest>-pg<major>.json`，绝不混入 R2/epoch1 小型合成目录）。未设置或非绝对路径时回退 `AW_OP_SOURCE_CATALOG_CACHE_DIR` / `AW_TEST_FIXTURE_CACHE_DIR`；生产环境不设置。
- `AW_E2E_OBSERVER_POLL_CAP_MS`：由 `backend/src/platform/background/daemonCadence.ts` 读取（`eventStore.ts` 向后兼容转出）并供 `event-center` 与 `development-automation` 审批轮询使用的轮询周期上限（毫秒，严格正整数）。仅在构建期 `AW_E2E_BUILD=true` 的专用 E2E 测试二进制中生效；正式二进制把 `AW_E2E_BUILD` 固定为 `false` 并做死代码消除，不改变生产轮询行为。
- `AW_E2E_LEASE_MS`：RFC-635 E2E 专用观察者/投递/发件箱租约时长上限（毫秒，钳制在 `[500, defaultMs]`），由 `backend/src/platform/background/daemonCadence.ts` 读取并供 `event-center` 与 `digital-employee` 使用，避免 `SIGKILL` 重启测试干等 60s 僵尸租约。仅在构建期 `AW_E2E_BUILD=true` 的专用 E2E 测试二进制中生效；正式二进制恒返默认 `60_000ms`。
- `AW_E2E_RETRY_BACKOFF_CAP_MS`：RFC-635 E2E 专用退避/子任务轮询唤醒上限（毫秒，钳制在 `[100, defaultMs]`），由 `backend/src/platform/background/daemonCadence.ts` 读取并供 `event-center` 与 `development-automation` 使用。仅在构建期 `AW_E2E_BUILD=true` 的专用 E2E 测试二进制中生效；正式二进制恒返原值。
- `AW_E2E_SQLITE_SYNC_OFF`：RFC-635 E2E 专用 SQLite `PRAGMA synchronous = OFF` 开关（`=1` 时在 `backend/src/platform/persistence/sqlite/databaseClient.ts` 将非 `FULL` 模式的 SQLite 同步级别设为 `OFF`，严守 `opts.synchronous === 'FULL'` 最高优先级，WAL 模式下对 `SIGKILL` 崩溃安全）。仅在构建期 `AW_E2E_BUILD=true` 的专用 E2E 测试二进制中生效；正式二进制恒走 `NORMAL`/`FULL`。
- `AW_E2E_FAST_AUTH`：RFC-632 E2E 专用快速密码哈希开关（`=1` 时在 `backend/src/modules/identity-access/infrastructure/passwords.ts` 使用轻量参数加速多 daemon 登录启动）。仅在构建期 `AW_E2E_BUILD=true` 的专用 E2E 测试二进制中生效；正式二进制把 `AW_E2E_BUILD` 固定为 `false` 常量折叠为不可达分支，生产恒走完整 Argon2id。
- `AW_E2E_OS_CADENCE_MS`：RFC-632 E2E 专用数字员工 OS 后台节拍覆盖（毫秒，钳制在 `[50, 1000]`），由 `backend/src/platform/background/daemonCadence.ts` 读取并经 `backend/src/bootstrap/daemonSession.ts` 接入 `digital-employee-os` 与 `event-center`。仅在构建期 `AW_E2E_BUILD=true` 的专用 E2E 测试二进制中生效；正式二进制恒返默认 `1000ms`。
- `AW_MOCK_FOLLOWUP_DELAY_MS` / `AW_MOCK_CANCELABLE_DELAY_MS`：RFC-635 专用测试桩（`packages/system-mocks`）固定延时覆盖（毫秒，默认保持 `1000` / `3000` 以保障 `rfc372` 与 `rfc396` 在途状态/取消竞态断言窗口）；仅由测试 stub 二进制读取，生产二进制不读取。
- `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`：RFC-690 仅由测试夹具 `packages/backend/tests/helpers/releaseUpgrade/build.ts` 读取的内容寻址只读 epoch-1 SQLite 发布基线模板缓存目录，供 CI 挂载 `actions/cache@v6` 跨 run 复用；未设置时回退 `AW_TEST_FIXTURE_CACHE_DIR`。生产代码不读取。
- `AW_BACKEND_CLI_BINARY`：RFC-690 仅由测试夹具 `packages/backend/tests/helpers/releaseUpgrade/daemon.ts` 与 `packages/backend/tests/helpers/rfc398AutoUpgrade.ts` 读取的预编译后端 CLI 二进制路径（`bun run build:binary:cli` 产出），用于消除矩阵 daemon / doctor 与 `rfc398` 自动升级子进程重复冷 TS 转译；`forceSource: true` 时 fail-closed 强制回退 `bun run src/main.ts`。生产代码不读取。
- `AW_RELEASE_MOCK_OPENCODE_BINARY`：RFC-691 仅由测试夹具 `packages/backend/tests/helpers/releaseUpgrade/daemon.ts` 读取的预编译 mock opencode 二进制路径（由 `packages/backend/tests/fixtures/matrix-mock-opencode-entry.ts` 编译并按 exact-key 缓存），用于消除 release-upgrade-matrix daemon 每次启动重新编译 mock stub；文件缺失或非可执行时 fail-closed 自动回退按需 `bun build --compile`。生产代码不读取。
- `AW_TEST_PG_SHARED_BATCH` / `AW_TEST_PG_SHARED_BATCH_PREFIX`：RFC-690 仅由 `scripts/ci/run-backend-shard.ts`、`scripts/ci/run-postgresql-gate.ts` 与 `packages/backend/tests/helpers/eachProvider.ts` / `rfc395FixturePostgresql.ts` / `rfc395FixtureGeneration.ts` / `rfc395V3Harness.ts` 协作使用的测试池化加速开关；`=1` 且满足前置门控时复用同进程 PG 夹具库，DDL 或异常立即 `tainted` 淘汰，并由外层 runner 按 `AW_TEST_PG_SHARED_BATCH_PREFIX` 前缀在每批次及外层 `finally` 确定性清理全部池化库。生产代码不读取。
- `AW_TEST_BATCH_MIN_TIMEOUT_MS`：RFC-696 仅由 `scripts/ci/run-backend-shard.ts` 写入、`packages/backend/tests/helpers/minDefaultTimeout.ts` 读取的共享批跑最小默认超时（毫秒），使 `ensureMinDefaultTimeout()` 单调抬升而非压低批次 `--timeout` 上限。生产代码不读取。
- `AW_TEST_SHARED_GIT_HTTP_BATCH`：RFC-696 仅由 `scripts/ci/run-backend-shard.ts` 写入、`packages/backend/tests/helpers/gitHttpRemote.ts` 读取的常驻共享本地 Git HTTP 远端开关（`=1` 时仅在 `shared-sqlite-git-http-*` 批跑池内复用已 `unref()` 的监听句柄，每用例后经 `setup.ts` 清空认证规则）。生产代码不读取。
- `AW_FRONTEND_TIMINGS_OUT`：RFC-696 仅由 `packages/frontend/vitest.config.ts` 与 `packages/frontend/tests/timingReporter.ts` 读取的前端 Vitest 单文件耗时 JSON 输出路径，供 `ci-work.yml:test-frontend` 采集并在 `ci-timings.yml` 自动刷新 `.github/frontend-test-timings.json`。生产代码不读取。
- `AW_RELEASE_UPGRADE_CACHE_DIR`：RFC-700 仅由 `scripts/release-upgrade/lib/binaries.ts` 读取的跨 run 历史发行版二进制/checksum 只读缓存目录（`runtime-homes/` 运行态目录显式保持在 `tmpdir()` 下不进缓存），供 `release-upgrade-nightly.yml` 挂载 `actions/cache@v6` 复用。生产代码不读取。

## 同形非 env（TS 符号 / 构建期注入 / 模板哨兵——**不是**环境变量）

| token                             | 位置                                                                                                                                                                                                                                                                                                                     | 实为                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `AW_E2E_BUILD`                    | `scripts/build-binary.ts` → `backend/src/modules/collaboration/infrastructure/humanGateDecisionE2eBarrier.ts`、`backend/src/modules/identity-access/infrastructure/passwords.ts`、`backend/src/platform/background/daemonCadence.ts`、`backend/src/platform/persistence/sqlite/databaseClient.ts`、`backend/src/main.ts` | 构建期 test-only binary 布尔开关                                             |
| `AW_COMPILED_BUILD`               | `scripts/build-binary.ts` → `backend/src/platform/execution/workerEntry.ts`（各个 Worker 的入口都由它选）、`backend/src/platform/execution/local/managedProcessLauncher.ts`                                                                                                                                              | 构建期 define 注入的布尔常量，用于选择 bundled Worker 入口与编译产物备份实现 |
| `AW_BUILD_VERSION`                | `scripts/build-binary.ts` → `backend/src/platform/execution/version.ts`（`declare const`）                                                                                                                                                                                                                               | 构建期 define 注入的全局常量                                                 |
| `AW_INTERNAL_GIT_IDENTITY`        | `backend/src/modules/source-control/domain/gitRepositoryModel.ts`                                                                                                                                                                                                                                                        | 导出的 TS 常量名（内部 git spawn 的身份 env 集合）                           |
| `AW_MANAGED_PROCESS_LAUNCH_ERROR` | `backend/src/platform/execution/local/managedProcessLauncher.ts`                                                                                                                                                                                                                                                         | launcher stderr 失败控制帧前缀（不是环境变量）                               |
| `AW_MANAGED_PROCESS_LAUNCH_READY` | `backend/src/platform/execution/local/managedProcessLauncher.ts`                                                                                                                                                                                                                                                         | launcher stderr 就绪控制帧前缀（不是环境变量）                               |
| `__AW_CODEHOST_VAR_`              | `packages/shared/src/codeHost/template.ts`                                                                                                                                                                                                                                                                               | code-host 模板变量哨兵前缀                                                   |

## 已删除

| 变量                                 | 处置                                                                                                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AW_RUNTIME_STATUS_PROBE_TIMEOUT_MS` | RFC-284 T26 删除：`/api/runtimes/status` 探针超时的测试注入改走 `runtimeDiagnosticTestDependencies.probeTimeoutMsForTest`（deps 缝），生产恒 5s 默认 |

### `AGENT_WORKFLOW_DEV_HOT_RELOAD`

内部开发监督器的模式标记，`bun dev` 的原启动链设置为 `1`。用于同一进程来源重载的数据库检查复用与失败日志；冷启动完整性检查、迁移和备份保持。普通启动缺省不设置，不是运行时或模型配置项。

### RFC-395 epoch migration inputs

The conversion of the old database format that these two belong to is made by v0.20.0 and v0.20.1. A later release refuses an installation or a backup from before v0.20.0 (RFC-749), so for its users they have no effect.

- `AGENT_WORKFLOW_BUILD`: read by `backend/src/modules/system-operations/infrastructure/local/epochSwitchInstallation.ts`; identifies the candidate binary in the migration plan, run binding and receipts. Without it a `db migration` command records `rfc395-epoch2-candidate`, and the automatic upgrade records the program version (`AGENT_WORKFLOW_VERSION` first). Keep it stable between planning, approval and execution for the same candidate.
- `AGENT_WORKFLOW_SOURCE_BORN_ON_POSTGRESQL`: read by `backend/src/modules/system-operations/infrastructure/local/epochSwitchInstallation.ts`; only the exact value `1` declares a source installed originally on PostgreSQL. The converter still proves the frozen catalog and admitted absence of retired tables before using the never-installed archive case. Unset or any other value is false; this does not select the target provider.

### RFC-398 automatic upgrade inputs

These too belong to the conversion by v0.20.0 and v0.20.1. One of them outlives it: an installation converted with `AGENT_WORKFLOW_EPOCH_TARGET_URL` keeps needing that variable, also with later releases, because its `database-generation.json` names it.

- `AGENT_WORKFLOW_EPOCH_TARGET_URL` / `AGENT_WORKFLOW_EPOCH_SCRATCH_URL`: read by `backend/src/platform/persistence/migration/postgresqlProvisioning.ts` during an automatic PostgreSQL upgrade. Each points at a new empty database that replaces the derived `<source>_epoch2` target or `<source>_epoch2_scratch` database. The variable takes over only while the refused derived allocation has not been provisioned (the allocation ledger records `env:<NAME>` as its profile reference); after the switch it must stay set, and a new run or retry needs a new empty database. Operator guide: `docs/auto-epoch-migration.md`.
- `AGENT_WORKFLOW_EPOCH_LOCK_DELEGATION`: written by `backend/src/modules/system-operations/infrastructure/local/autoUpgradeChild.ts` (the `start` process's PID) and read by `backend/src/modules/system-operations/composition/epochMigration.ts` in the `db migration auto` child, which then runs under the daemon lock its parent already holds. The child refuses with `auto-upgrade-lock-delegation-invalid` unless the value is exactly its parent PID and that PID holds the lock. Internal parent→child contract, not an operator setting.
- `AGENT_WORKFLOW_TEST_EPOCH_UPGRADE`: test-only. Read by `backend/src/modules/system-operations/infrastructure/local/autoUpgradeTestHooks.ts` and, for the fault markers, by `autoUpgradeTestFailure.ts` beside it; names a directory of deterministic barriers and fault markers (`events.jsonl`, `barriers.json`, `<point>.release`) and adds one extra acceptance probe next to the real ones. A file `no-upgrade-floor` in that directory lets the program take installations and backups from before v0.20.0 again and convert them; only the tests of the converter put it there (`backend/src/modules/system-operations/infrastructure/local/upgradeFloor.ts`). Unset means no file I/O and no extra probe; deployments do not set it.
