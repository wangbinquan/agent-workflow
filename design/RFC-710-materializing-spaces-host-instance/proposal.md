# RFC-710 platform/workspace 的物化租约归宿主实例（RFC-294 S20 第六族：platform/workspace）

- **状态**：Done（2026-12-16；实现提交 `6260c604`；设计门、集中验证（共享 main）与实现门见 design §5–§7，CI 与 AC-15 的对照见 §8）。CI：exact SHA `6260c604` 的主 CI run 49775192988（完整档）第 1 次尝试**红**——26 个作业通过、3 个按档跳过、2 个失败：Frontend tests（ubuntu 分片 1/2）里 `skills-detail-save-channels.test.tsx` 的“response loss stops the pipeline and stable reconciliation marks an applied intent clean”在 afterEach 报 `PUT http://daemon.test/api/clarify/nr_clarify/draft` 逃出了 mock（4,240 个用例里唯一的失败），以及随之红的汇总作业 `CI required`。**不归本 RFC**：本 RFC 不改前端（`a9c14f97..6260c604` 的 `packages/frontend` 差异为空），`a9c14f97`（RFC-709）的 run 49753892262 在同一棵前端树上两个前端分片都通过；泄漏的请求是 `rfc490-clarify-route.test.tsx`（路由 `nr_clarify`）驱动的澄清草稿保存，从它的用例逃到同一个 dom-shared worker 里的下一个用例——证据与待办入 `docs/audit-backlog.md`（归属待定）。未重跑、不以重跑转绿为据。同 SHA 的 windows-platform run 49775192797 与推送触发的 maintenance-soak-nightly run 49775192692 通过（CI timing refresh run 49777442189 跳过）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S20（R35：“platform/workspace 按物化目标判互斥范围”；design §10.4“共享资源另判”）。本 RFC 是第六族，沿用 RFC-709 立的部署选择
  宿主状态组 `hostState`，叠在 RFC-709 之后。

## 1. 背景（调研于 `94ed8f8cf` 的代码）

- **状态**（账本族 `workspace-materialization` 的 1 条 `pending`）：`platform/workspace/materializingSpaces.ts` 的模块级 `materializingSpaces`（任务 id → `{dir, startedAt}`，后两项从不被读）——“跨工作区参与者共享的进程内
  物化租约：物化开始前登记，任务提交或清理结束后释放；维护扫描据此跳过在制目录”。
- **写者**：任务执行的 scratch 与预物化仓库准备（每一次根任务启动：HTTP、MCP、webhook、定时、事件触发、数字员工），source-control 的物化器（经准备桥与延后准备）。写者之间不互斥（登记前不查），只给维护扫描看。
- **读者**：唯一在生产里起作用的是守护进程会话的 `snapshotMaintenanceTaskIds`——维护作业准入时把它的键并进受保护集合快照，worker 里的 scratch / 孤儿清理据此跳过在制目录；部署配置里的 `isMaterializingTask`
  谓词在生产里从不被调（守护进程的维护只做收尾与恢复；独立部署的 worker 按作业载荷自造文件系统；托管 worker 覆盖了绑定的谓词——设计门 N1），保持同一个实例只为一致。
- **物理目标**：应用 home 下的目录（`scratch/{taskId}`、`worktrees/{slug}/{taskId}`）与未准入的准备行。提供方切换时源与候选共用应用 home；冻结排不空的工作（RFC-706 设计门：MCP 工具调用、webhook 入站派生的启动）
  可能在候选的维护运行时仍持有租约——今天表是进程级的，候选的快照里有它们。跨进程：worker 只拿准入时的快照；一个应用 home 只有一个守护进程（启动租约）；持久的仲裁已存在（准备 journal 的比较交换 → 409
  `workspace-preparation-owner-changed`，终态维护的认领）。

## 2. 目标

- **租约表归实例**：同一文件里的工厂 `createMaterializingSpaces()`；每个部署配置造一次，放进 RFC-709 立的宿主状态组 `hostState.materializingSpaces`，配置自己的维护谓词用同一个实例；经部署选择交到会话
  （维护快照）与应用（任务执行的准备与路由工作区依赖、source-control 的物化桥与效果）。同一个守护进程的源与候选共用（与今天相同）；分别组合的配置（测试）各有各的。
- **账本收口**：1 条 `pending` 删除、`workspace-materialization` 族清零；`rfc546` 与分析器的池安全清单随之收紧。
- **不变**：一个守护进程内每条登记 / 释放的位置、维护快照的内容、错误与时序。

## 3. 非目标

- 把租约改成持久认领（每次启动写库，是行为变化，另立）；task-execution 一族（S20 最后一族）；任何安全加固。

## 4. 能力影响清单

无。同一个守护进程内语义不变（源与候选照旧共用一张表，候选的维护快照照旧看得见源上排不空的工作的租约）；按应用的方案被否决正因为它会收窄这层保护（design §0 第 2 条）。分别组合的配置不再共用——只在测试里出现。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 无模块状态**：`materializingSpaces.ts` 不再有模块级状态；生产里工厂只在两个部署配置的组装函数里各造一次（worker realm 另各有自己的、从不写入的一份）；写者、会话快照与配置谓词用同一个实例。
- **AC-2 AC-15 物理资源一行**：一个配置、一个应用 home 交给两个应用时，A 的路由工作区一进 scratch 效果就已在配置的表里登记、A 的租约出现在 B 的维护快照里、B 的 scratch 清理跳过它，失败路径之后表为空；分别组合的配置
  与 home 互不影响（隔离用例必须用不同的 home——同一个 home 上两个分别组合的配置就是同一目标上的两张独立表，生产里造不出来：每个进程一次 `profile()`、每个 home 一个守护进程，设计门 N6）；接管（重启丢租约）由清理的
  补偿与持久仲裁兜住、过期持有者的准入 409。孤儿阶段读的是同一份快照、行为不变（设计门在两个引擎上对拍过，S4），两个应用的测试只覆盖 scratch 阶段。
- **AC-3 行为**：工作区准备、物化、维护清理相关套件全过；一个守护进程内对 HEAD 0 差异。
- **AC-4 账本与门**：`pending` 少 1、族清零；单例普查、`architecture:report --gates` 通过；新守卫登记 guard-manifest。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿（他人引入的红按归因单列）。
