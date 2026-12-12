# RFC-697 澄清追问在途表归应用实例（RFC-294 S20 第一族：collaboration）

- **状态**：Done（2026-12-12；`db1fdafb`，叠在 RFC-694 `bb0db168` 之上；设计门、集中验证与实现门见 design §5–§7，CI 见 §8）。CI：exact SHA `db1fdafb` 的主 CI run 48951987412（完整档，池文件改动）26 个作业通过、3 个按档跳过，红在后端 4/4 分片——本会话 RFC-694 守卫的两条读全语料用例超时（34.7 秒、15.1 秒，超过 Bun 的 15 秒默认；`bb0db168` 的绿 run 上 10.1 / 4.7 秒），与本 RFC 的改动无关；本 RFC 的 14 条用例（守卫 11 条在 2 / 4、两个应用的测试 3 条在 4 / 4）、迁移八分片与真实 PostgreSQL 都过。守卫修在 `aca5b5b7`（语料只解析打印一次、读全语料的用例都带 CORPUS_TIMEOUT、加自检），`aca5b5b7` 的 CI run 48953856766：后端四个 SQLite 分片与真实 PostgreSQL 都过（修过的守卫最慢一条 5.5 秒、片段用例 43 毫秒），红的只有迁移层四个分片——另一会话 RFC-696 新加的夹具模板代码报 `SQLITE_LOCKED`（同 `8797e337`），它在 `30ab33f5` 自修；后继 `30ab33f5`（祖先含 `db1fdafb` 与 `aca5b5b7`，其上只改了 `releaseUpgrade/build.ts`）的 run 48954106937 后端四分片、迁移八分片与真实 PostgreSQL 全过，只剩前端 1 / 2 分片一条 `workgroup-studio-panel` 用例红（RFC-696 改过并归入 dom-shared 池的文件，`8797e337` 与 `aca5b5b7` 的 run 上都过，归 RFC-696）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S20（模块级服务状态归实例，2026-12-09 由 RFC-673 新立）。S20 按族逐个 RFC；本 RFC 是第一族
  （collaboration）。编号说明：调研时另一会话已以 RFC-696 立了 CI 的 RFC（未提交），本 RFC 取 697。

## 1. 背景（调研于 HEAD `950a11bcc`）

- **在途表**（`modules/collaboration/infrastructure/clarifyFollowupActivity.ts`，34 行）：模块级的 `const active = new Map`（`:9`）与冻结的导出对象 `clarifyFollowupActivity`（`current` /
  `begin`，`begin` 占键时 409 `clarify-followup-busy`、交回只删自己那一项的释放函数），以及 `assertClarifyFollowupIdle(id)`（生成未中止时 409 `clarify-followup-busy`）。键是澄清轮次的中介节点运行 id。
- **消费方**：追问的生成与取消（`POST / DELETE /api/clarify/:nodeRunId/followup…` → `composeCollaborationRouteOperations` 取模块单例）、轮次详情的 `followup.status`、控制通道的作答封存
  （`defer=true` → 路由操作的封存 → `sealStore.ts:177` 的空闲检查）、快捷通道（`defer=false` → `createClarifyDecisionCommand`，在 `bootstrap/daemonModules/taskExecution.ts:280` 造 → 自动派发的封存
  存储同一个空闲检查）、续跑收敛（造封存存储但从不封存）。空闲检查在封存事务的回调里、只对思维导图轮次，同步、不发语句。
- **问题**：一个进程里的两个应用共用这张表。测试按用例组合应用，SQLite 的应用池在一个进程里跑多个测试文件；生产里 RFC-349 的提供方切换期间守护进程组合候选应用、源组合冻结待命——
  源上在途的生成会挡住候选应用对同一个节点运行 id 的封存。`architecture/module-singleton-exceptions.json` 把这两条（`active`、`clarifyFollowupActivity`）记为 `pending`、族 `collaboration-followup`、
  `removeWhen: RFC-294 S20（collaboration）`。

## 2. 目标

- **在途表归应用实例**：同一文件里的工厂 `createClarifyFollowupActivity()` 把 Map 收进闭包，`current` / `begin` 与 409 文案逐字；`assertClarifyFollowupIdle(activity, nodeRunId)` 读实例的
  `current`；模块级状态删除。
- **实例随应用**：每个应用在组合根构造一次（design §0 定落点），作为必填依赖交到追问操作、路由操作的封存、快捷决定命令与续跑支持；一个应用里的所有消费方拿同一个实例，两个应用互不相干。
- **账本收口**：`module-singleton-exceptions.json` 的两条 `pending` 删除（32 → 30），`rfc546` 的 `MAX_PENDING` 与族清单随之收紧；单例普查 235 → 233（实测为准）。
- **不变**：每条语句、事务内的次序（空闲检查仍在封存回调里同一位置）、3 个 `clarify-followup-busy` 构造点与文案、延迟 import 的个数；HTTP 与 MCP 的请求与应答。

## 3. 非目标

- 其余 S20 族（identity-access、intent、resource-catalog、workspace-insight、platform/workspace、task-execution）；应用停止时中止在途生成（今天随进程结束，实例随应用丢弃，语义相同）；
  任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无（同一个应用里的语义不变；两个应用不再互相挡住——今天的互挡不是既有能力，是 S20 要消除的缺陷）。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 无模块状态**：`clarifyFollowupActivity.ts` 不再有模块级状态与 `clarifyFollowupActivity` 导出；生产里工厂只造一次；同一个实例到达路由操作（连同追问操作与封存）、快捷决定命令与续跑支持。
- **AC-2 两个应用不串**（两个引擎）：两套组合各用自己的实例、同一个库——A 里挂着的生成让 A 的封存与 A 的快捷决定都 409 `clarify-followup-busy`，B 对同一轮次的封存不受挡；反过来亦然。
- **AC-3 行为**：既有澄清与追问套件、RFC-683 / 686 / 688 / 689 / 693 的黄金（夹具逐字不变）两个引擎全过；一个应用内对 HEAD 0 差异。
- **AC-4 账本与门**：`pending` 32 → 30、族与上限收紧；单例普查、RFC-662 预言（`clarify-followup-busy` 3 个点）、`architecture:report --gates` 通过；新守卫登记 guard-manifest。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
