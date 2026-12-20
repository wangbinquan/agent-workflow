# RFC-727 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门由本会话派生的只读 subagent 执行（只审功能），在 scratch 副本里整批模拟实现并实测；
实现以它的模拟补丁为起点。集中验证在与共享主树逐文件一致的 scratch 副本里进行。排在 RFC-726 之后。设计门已跑（2026-12-19，design §5）：实现以它的模拟补丁（141 个路径）为起点，在其上改定挂载仓库路径的写法与回滚的铸造位置（design §0 第 3、5 条），新用例进 PostgreSQL 通道。实现门已跑（2026-12-19，design §7）：drive 加载逐字段核对仓库引用、围栏键分清身份与工作树、回滚条目的用例、只有空值的成员报裸。实现 `2bcc37dc8` + CI 修复 `6a271258b`（design §8；分片 2/4 两次被 runner 关机信号打断，待后继 CI 补证），Done。

## 1. 任务

- **RFC-727-T1 隔离句柄族归位**：删除 `platform/contracts/isolationWorkspace.ts`；TE `application/ports/isolationHandle.ts`（带品牌）与 SC `infrastructure/local/nativeIsolationHandle.ts`（`Native` 前缀、`string`）；
  24 个 TE 与 2 个 SC 文件改 import；`localIsolationWorkspace.ts` 在端口边界铸造；18 处 `as IsoHandle` 改写（非空断言、`runAssembly` 隔离钩子的句柄泛型）。
- **RFC-727-T2 隔离端口打品牌**：19 个成员（design §0 第 2 条）；托管适配器、任务镜像的翻译随类型编译；node_runs iso 根在 `NodeExecutionSnapshot` 收窄、在端口实现与修复读取处解码。
- **RFC-727-T3 引擎挂载**：`TaskEngineMount` 与携带它的端口、drive 加载器的铸造、零挂载合成的包装；去掉 canonicalDelta、commitPushBinding、taskEngineApplication 的铸造；`repositoryIdentity` 必填，commitPushAttempt 不再铸造。
- **RFC-727-T4 回滚目标**：读出的目标保留 `WorkspaceRef | ''`，回滚计划的条目在 `taskRollbackCodec.ts` 以已绑定铸造，domain 计划函数不动；nodeRollback 不再铸造。
- **RFC-727-T5 物化空间**：SC 记录与 TE 副本一起打品牌（design §0 第 9 条），zod 模式的类型断言，互相可赋值的断言。
- **RFC-727-T6 SC 内部三项**：`WorkspaceMaintenanceFilesystem` 的三个成员。
- **RFC-727-T7 守卫与锁**：design §0 第 12 条；`architecture/guard-manifest.json` 的行数；rfc187 的三处钉点；编解码 `bound*` 的注释。
- **RFC-727-T8 用例**：design §2 的新用例；用例的 import 改指、手写句柄与挂载的字面量改用 `tests/helpers/workspaceRefs.ts`，原生句柄交给引擎函数处用一个转换助手；提交用例显式传 `repositoryIdentity`。

依赖：T1 → T2 → T3（`IsolationCanonicalRepository` 的生产者要品牌挂载）；T4～T6 独立；T7、T8 收尾。

## 2. 验证（全部写完之后集中进行）

1. 静态：`tsgo`（backend / shared / frontend / system-mocks）、eslint、prettier、`lint:promises`、depcheck、`sync:backend-pool --check`、`architecture-report --gates`（计数与改动前一致，越图边 0）。
2. 核心层：CI 同形的 SQLite 四分片（scratch 副本，各自的 app home 与临时目录）。
3. PostgreSQL：受影响的、按引擎参数化的文件（隔离、启动与物化、维护、对拍、金样）两个引擎各跑一遍。
4. 对拍与金样：RFC-724 / 725 对拍、托管适配器 / 归档、REST 金样与 MCP 面不动且全过。

## 3. 验收清单

- [ ] AC-1：platform 合同删除，两份句柄族各归其主，架构门计数不变。
- [ ] AC-2：29 个成员带品牌，推迟清单 35 项，普查覆盖 TE 端口文件。
- [ ] AC-3：五条边消失，新铸造点只在 TE infrastructure，守卫带负对照。
- [ ] AC-4：两个引擎、两种部署行为与输出逐字节相同。
