# RFC-294：后台最终层次架构与能力归一总纲

> **2026-12-25 当前裁决 · 目标 Approved，迁移 Done**
> 必选波次全部达到退出门，证据见[验收记录](./acceptance-ac1-ac14-2026-12-25.md)。本文仍是后台的目标架构：新 RFC 照 §6 的约束落位，以后的演进按 D25 归入 [plan §9](./plan.md#9-收口之后的演进)。
> 模块化单体、context DAG 与四层执行职责自 2026-12-13 的裁决起没有变过。
> 新设计先看 [§1 摘要裁决](#1-摘要裁决)、[§3 目标](#3-目标)、[§6 约束](#6-立即生效的架构约束)。
> 运行时规则见 [事务与副作用](./design.md#43-事务)、[生命周期](./design.md#10-装配根与生命周期)。
> 怎样走到这里见 [已关闭后继索引](./plan.md#12-已关闭后继索引) 与 [完成判据](./plan.md#8-全计划完成判据)。

> **2026-12-24 扩展性评估后的刷新**
> 应用户要求评估了设计、达成情况与扩展性（[评估记录](./review-2026-12-24-extensibility.md)），并按用户「按你的建议刷新」的指示改了三件套。
> 目标 context 集、DAG、四层执行职责与验收标准都没有改动；不追加必选波次，不计作独立对账。
> 评估另查出两处违反既定合同的，登记在 [plan §8](./plan.md#8-全计划完成判据)：虚线边与代码不一致（收口之前对齐）；D10 的“跨进程协议类型化”一句没有兑现（用户同日裁定移出本轮必选范围，改为触发式演进）。
> 新增的是：给闭集加取值时的规则（[§6](#6-立即生效的架构约束) 的 C17、C18 与 [design §17](./design.md#17-扩展点与触发式演进)），以及收口之后怎样继续演进（§9 的 D25、D26 与 [plan §9](./plan.md#9-收口之后的演进)）。

<details>
<summary>历次刷新与迁移沿革（截至 2026-12-09）</summary>

- RFC 定位：**长期架构重构 RFC**（用户于 2026-10-14 明确）。持续维护目标架构、迁移波次、跨 RFC 依赖与完成证据；
  具体生产迁移由范围明确、独立批准的 successor RFC 承接。长期维护不降低退出标准，也不把未完成项无限展期。
- **2026-10-16 整体刷新**：按用户要求全面审视实现情况后重写三件套。审视证据与判断见
  [2026-10-16 全面审视](./review-2026-10-16.md)；刷新前全文归档于 `archive-20261016-{proposal,design,plan}.md`
  （取自已推送提交 `643d64db6`），仅供追溯，不再作为退出门。
- **2026-11-09 第二次校正**：用户要求独立调研架构是否合理与实现现状，并在证据充分的前提下按发现修订总纲。证据与判断见
  [2026-11-09 独立对账](./review-2026-11-09.md)。结论：结构阶段（P0、W2、W3 与 S1～S8）完成；本次修订 G1、G4、G8 与 AC-3，
  §0 增第 6 条，新增约束 C10～C13、决策 D14～D17、验收 AC-13 / AC-14 与后继 S9～S13（§2.1、§5.1、§6、§9、§10 与
  [plan](./plan.md) §3）。目标 context 集与 DAG 未改动。
- **2026-12-04 第三次对账**：距上一次对账 25 天、超过期限 11 天，其间关闭 141 个后继。用户 2026-12-04 指示「你继续长稳推进RFC294，中间的架构你以
  最优架构进行判断，不用询问我」，由没有实施被抽查后继的会话执行。证据与判断见 [2026-12-04 独立对账](./review-2026-12-04.md)。
  - 结论：S9～S13 关闭，其中 S9、S12 以“余项转 S14”关闭；W4-E9、E10 核销。
  - design §14 原有 22 条判据中 16 条达标；未达的 5 条全部属认证 / 凭据 / 能力一族；另增一行（跨 context 表访问）。
  - 本次修订 D17，新增 D18～D20、修订记录 R14～R19（§2.2、§5.2、§9）与后继 S14～S17（plan §3）；design §14 增“跨 context 表访问”一行。
    目标 context 集与 DAG 未改动。
- 目标架构状态：Approved。D1～D8 沿用 2026-08-30 记账的批准（各 successor 逐项确认，见 `review-2026-08-30.md` §A1）；
  2026-10-16 按用户授权的整体刷新修订 D9、新增 D10～D13；2026-11-09 按用户授权新增 D14～D17；2026-12-04 按用户授权修订 D17、
  新增 D18～D20（§9）。总纲批准不授权任何未立项的生产迁移。
- 迁移状态：**In Progress（长期推进）**。P0、W2、W3 与 W4-A/C/E0/E2/E3/E4a/E4b/E6/E7 已由 successor 关闭；2026-10-17 后继 S3 / S4 / S8 由 RFC-375 / 376 / 377 关闭；
  RFC-363/364/365/368 按各自范围抵扣 E1/W5、E6、E9 的纵切。其余开放项与下一批后继见 [plan](./plan.md) §3。
  2026-10-19～29 又关闭 S1（RFC-374）、S2a（RFC-379）、S2b（RFC-380～392）与 S2c 前两步（RFC-393 / 394），RFC-395 承接 S1b、S5 两步、
  S7 状态机合一与 W7 身份模型；2026-10-30 的剩余范围对账见 [review-2026-10-30](./review-2026-10-30.md)。
  2026-11-03 S1～S8 全部关闭（结构阶段完成），W9-D 自 11-05 起推进；2026-11-09 的独立对账与下一批后继 S9～S13 见
  [review-2026-11-09](./review-2026-11-09.md) 与 plan §3。2026-11-10～26 关闭 S9～S13 的大部分（RFC-476～622 中 141 个后继）；
  2026-12-04 的对账与下一批后继 S14～S17 见 [review-2026-12-04](./review-2026-12-04.md) 与 plan §3。
  2026-12-06 的对账新增 S18、S19（[review-2026-12-06](./review-2026-12-06.md)）；2026-12-09 的对账（[review-2026-12-09](./review-2026-12-09.md)）：S14、S16、S18、S19 完成，
  W9-C 记 Done，S15、S17 进行中（跨 context 表访问 137 → 6），新增 S20、S21 与 W9-C2。

</details>

- 2026-12-13 按用户要求刷新架构总纲（§5.5，D11 修订、D21～D24 新增）。S15、S17、S20 其后都已关闭（见 plan §8）。已批准范围以外的生产变更仍须独立立项。
- 当前指标以最近一次 dated review 或按需生成的报告为准；[status.md](./status.md) 只说明生成命令。三件套不手抄指标。
- RFC-376 起普通生产改动无需重采或投影伴随提交；结构变化由硬门、文件内精确例外与 `architecture/counts.json` 检查。
  纯测试、文档、视觉原语与边角功能仍不给任何波次计 credit。

## 0. 长期维护方式

1. `proposal.md` 维护定位、目标、修订记录、立即生效约束与决策；`design.md` 维护目标合同；`plan.md` 维护波次判定、
   后继队列、依赖与退出门。
2. 已提交源码是事实源；`bun run architecture:report --source-ref <rev>` 按需生成库存。保留的主题清单与 `counts.json` 手维护；
   带日期的 `review-YYYY-MM-DD.md` 保存一次审视的基线、判断与证据边界，
   不被后续快照改写。
3. successor 完成时同步其实际抵扣范围与剩余责任；合同批准、源码接线、功能验收、exact-SHA CI 与整波退出分别记账。
   后继 RFC 中已批准的功能取舍优先于总纲旧文字，不能以长期重构为由恢复已被用户否决的要求。
4. 总纲只定方向、边界、层次规则、不变量与 owner；**精确接口以代码与后继 RFC 的 design 为准**（D13）。
5. 必选波次全部达到退出门后，整体迁移才可置 Done；W8 独立决策。
6. 按 D17 的节奏做独立 dated review：由没有实施被抽查后继的会话按源码抽查已关闭后继的退出门，核对结构锁的覆盖范围与
   减速带上限。最近一次为 [2026-12-25](./review-2026-12-25.md)（收口对账）。2026-12-24 另有一次应用户要求的[设计与扩展性评估](./review-2026-12-24-extensibility.md)，
   不计作独立对账，也不重置 plan §0 第 10 条的计数。

## 1. 摘要裁决

后台采用**模块化单体**。按业务领域划分限界上下文，模块内部按实际职责分层。当前 18 个模块目录就是 §3 G2 的 18 个业务上下文
（兼容岛 `code-capability` 已由 RFC-732 并入 development-automation）。简单用例无需创建空层或纯转发接口。

| 做设计时要回答的问题 | 裁决 | 依据 |
| --- | --- | --- |
| 谁决定业务事实？ | 一个事实一个权威写入方。跨域表达业务目的，必要时在同一事务中调用专用参与者 | G1～G3、D2、D15 |
| 多个入口和实例如何共享？ | 共用工厂图，按状态的有效期和资源身份确定共享范围 | G7、D11、design §10 |
| 回滚、重试或进程退出后留下什么？ | 只交付已提交尝试的结果。区分本地通知、可靠投递、可恢复的外部动作 | G4～G6、D21～D22、design §4.3 |
| 如何证明可以收口？ | 分别验证结构、故障行为与兼容性，按固定范围核销。复杂度趋势单列 | G8、D23～D24、plan §7～8 |

```text
inbound adapter ──► public application commands/queries/operations
                              │
                              ├──► domain（纯值与规则）
                              └──► application-owned ports ◄── infrastructure/<profile>/（local、crewstation…）

engine ──► domain + application-owned ports + 本模块机制库
composition.ts ──► 只构造与注入（不做业务判断、不放实现）
bootstrap ──► 唯一模块工厂图：选择 provider 与部署 profile 的适配器，供各薄入口根共用
```

全局依赖方向：

```text
HTTP / MCP / Webhook / Schedule / CLI / Worker / 任务镜像助手（薄入口根）
                  │
                  ▼
        Application Commands / Queries
                  │
                  ▼
   任务控制面 / scope 解释器 / 节点执行器（task-execution 内）
                  │
                  ▼
       Domain + Application Port Contracts
                  ▲
                  │
 DB（SQLite/PostgreSQL）/ FS / Git / Runtime / WS / Clock / Outbox / 托管平台
（infrastructure/<profile>/ 与 platform 机制实现端口）

bootstrap 只负责把两侧接起来，不承载业务判断；platform 只提供领域中性的机制，不依赖任何模块。
```

最终目标如下。

1. 同一机制共享语义，方言与宿主差异由适配器承担；
2. 不同领域规则保留在各自模块；
3. 跨模块只依赖公开合同，不读取对方表、内部文件或全局单例；
4. 业务写命令显式携带可信 authority，并统一并发 fence、事务边界、审计和提交后事件；
5. 运行态身份、生命周期、恢复与副作用先成为可建模概念，再扩能力；
6. **部署形态（单机 / 托管）与存储 provider（SQLite / PostgreSQL）只是适配器选择**，业务路径只有一条。

## 2. 为什么还需要本 RFC（2026-10-16 现状）

横向层的物理迁移已经基本完成：`modules/` 已占后端源码约三分之二，`services/` 大幅收缩，route→DB、transport→DB 与
`AppDeps` 反向依赖归零，后端值级环只剩 `util/git` 一族。执行协调器、闭集注册表、WrapperRuntime、已提交事件和
双库共用事务都是真实生产链。

但腐化换了形态，在模块内部、装配根和执行链上重新出现（证据见 [review §5](./review-2026-10-16.md)）：

- `composition/` 成了新的 `services/`：大量业务与执行机制住在装配层，engine 层只剩委托壳；
- 装配根倍增，SQLite 与 PostgreSQL 两个根的装配大段逐字重复，SQLite daemon 内 HTTP 装配又把若干模块构造一遍并已造成缺陷；
- context 之间出现值级环，`platform/` 开始承载领域状态机并反向依赖模块；
- NodeRun 的新旧判定依赖非单调的 ULID，托管跨主机后还依赖时钟；
- 两套 apply 生命周期与两套资源写入栈，校验规则已经分叉；
- 托管部署作为新维度加入，但缺少总纲层面的落位规则；
- 原有治理方式（全量精确账本）每个提交都要付出成本，却没有挡住上述退化。

继续"小 helper 收口 + 大文件内再抽函数"只能降低重复行数，不能阻止下一项能力沿旁路长出第二套实现。本 RFC
因此持续定义所有后续重构必须共同指向的终局，并给出马上止血的约束（§6）。

### 2.1 2026-11-09 现状

上述七类里，装配根、context 环与 `platform` 反向依赖、NodeRun 判据、两套 apply、部署维度的落位与治理成本六类的主体已由
S1～S8 清偿（余项见 plan §1.3）；第一类（`composition/` 承载实现）只在 task-execution 上清偿（证据见
[review-2026-11-09](./review-2026-11-09.md) §3、§4）。余下的问题换了位置：

- task-execution 的 `composition/` 被清空后，相当一部分用例逻辑落进了 infrastructure；其余模块由 `services/` 迁入的文件同样
  整体停在 infrastructure，application 里只留一个方法的端口；
- 跨模块 import 绝大多数走 `public/`（余 43 个内部文件对），但 public 里有 SQL 片段、收裸 db 句柄的查询工厂与状态写原子，另有
  三百多个符号没有任何消费方；
- “`composition/` 只装配”只在 task-execution 上有锁，其余模块没有；
- 进度以搬迁计数为主口径，掩盖了以上三点。

因此迁移分成两段记账（D17）：结构阶段已完成；实质阶段以 G1 的增补、§6 的 C10～C13 与 plan §3 的 S9～S13 推进。

### 2.2 2026-12-04 现状

> 2026-12-09 更新（[review-2026-12-09](./review-2026-12-09.md) §3）：下面三处问题里，认证 / 凭据 / 能力一族由 S14 完成、错误合同由 W9-C 完成（`DomainError` 只带传输无关的类别）；
> 跨 context 表访问从 137 条降到 6 条（S17）；分层的实质仍在推进（S15 三批后，collaboration / task-execution 的规则拒绝在 infrastructure 的比例 93% → 89%、77% → 63%）。
> design §14 的 23 行里 21 行达标，未达的是跨 context 表访问与模块级可变单例（RFC-673 扩大普查口径后待迁 32 条，归 S20）。
>
> 2026-12-16 更新（[review-2026-12-16](./review-2026-12-16.md) §3）：S17 Done，跨 context 表访问到 0；S15 记 Done（collaboration / task-execution 的规则拒绝在 infrastructure 的比例
> 89% → 6%、63% → 24%；恢复与维护一族裁定为效应恢复协议）；S20 六族 Done、`pending` 32 → 7，余 RFC-711。§14 的 23 行里 21 行达标，未达的是模块级可变单例（待迁 7；普查补口径，R40）
> 与减速带上限（RFC-653 的下限落后实测，R41 收紧）。本轮采纳 R39～R47（plan §0 第 9、13 条，§3 S15 / S20，§5，§6，§7.1，§8；design §3 补注、§10.4 分两行）。
> 同日 RFC-711 Done（`b86b5040`）：S20 七族完成、`pending` 7 → 0；R40 / R41 的测试提交 `43616370` 入库（普查补口径后与账本逐条相等，RFC-653 的下限按实测收紧）。
>
> 2026-12-22 更新（[review-2026-12-22](./review-2026-12-22.md) §3）：S20、提供方切换三批、W9-E、S21、W9-C2、W5 完成，W4-E5 完成第一步；越 DAG 的 offered 边到 0。§14 的 23 行里 22 行达标，未达的是减速带上限
> （RFC-653 的下限又落后 3 个）。余下的必选项：AC-16 / AC-17 的证据、W4-E5 第二步（等用户）、W4-E8、W9-D 两步。本轮采纳 R48～R58（plan §0 第 9～11 条，§3 S20，§4.1，§4.3，§4.6，§5，§6，§7.1，§8；design §2、§8）。

S9～S13 已关闭，相关计数归零：
- public 未消费符号、composition 内实现、适配器回退、业务层部署分支都为 0；
- 减速带每项上限都等于实测。

余下的问题集中在三处（证据见 [review-2026-12-04](./review-2026-12-04.md) §3、§6）：

- **认证 / 凭据 / 能力一族**：design §14 未达的 5 条全部在这里，包括 42 个 legacy 横向文件、11 条 public 类型偏差、2 个跨 context 内部文件对
  与 9 条待迁单例。这一族多次以“与凭据相邻”为由延后，没有 owner；它是功能性的搬迁与合同收敛，不是加固（D18）。
- **分层的实质**：模块代码里 infrastructure 仍占 45%；collaboration 与 task-execution 的规则拒绝多数仍在 infrastructure（D19）。
- **错误合同**：`DomainError` 带 Hono 的状态码类型，domain 与 application 经 platform 间接依赖 Hono，只看直接 import 的分层门看不到
  （W9-C，R15）。
- **跨 context 表访问**：RFC-317 / 395 的表归属门锁住了存量（模块 116 条、横向目录 11 条），但没有清偿后继，§14 也没有这一行（R19，S17）。

### 2.3 2026-12-24 现状（设计与扩展性评估）

证据见 [2026-12-24 评估](./review-2026-12-24-extensibility.md)；数字是基线 `00a0aeb19` 上的快照，留在那份记录里。

- **结构**：design §14 的 24 行成立；模块间取对方内部文件为 0，值依赖无环。装配根里的业务判断、查库与换库程序由 RFC-739 搬走，这一项计数看不见。
- **回报**：功能的后端改动多数落在单一模块里，功能提交碰到的治理类文件只有几个。跨度大的功能仍会铺到七到九个模块。
- **盲区**：终局判据量的是违规数，回答不了“给一个闭集新增一个取值要改多少处”。九个扩展场景的追踪说明：骨架由按种类穷尽的表把守，表外按字面量比较的分支漏改没有提醒，
  代码平台与人工门最弱；可以缺席的依赖让漏接变成安静的空结果。
- **与总纲文字不符、计数看不见的几处**：platform 里的三样业务合同与闭集；虚线边的图不与代码对拍；类型化的跨进程协议没有兑现。处置见 §5.6。
- **范围之外**：改库的固定成本、前端与接口合同、development-automation 旧 Mission 链的排干，都不在本 RFC，却影响以后加功能的成本（§7）。

因此本次刷新不追加波次：补两条只约束新代码的规则（C17、C18），把扩展点与触发条件写进 design §17，把收口之后怎样继续演进定下来（D25、D26）。

## 3. 目标

### G1：可机器验证的单向层次

- Domain 不依赖 Hono、Drizzle、具体数据库、WS、FS、Git、Runtime driver、部署平台或进程全局状态。
- Application 只依赖本模块 domain / ports、`platform/contracts` 与其他模块受控 public 精确入口；不 import infrastructure、
  不直接执行 FS / 进程 / 网络 effect。
- Engine 只依赖本模块 domain / ports / 机制库；不直接发布 WS、不读 route context。
- Infrastructure 实现 ports；按部署 profile 分目录；不反向调用 application 内部实现。
- 用例入口与业务规则判定在 application / domain；infrastructure 只实现端口（持久化、适配器、外部 effect），不以“一个方法
  即整个用例”的端口实现承载用例。新代码与此后的搬迁立即适用（C10），存量按 D14 分路归位；本条没有全仓的机器门，由 dated
  review 跟踪（2026-11-09 增补）。
- `composition.ts` 只构造与注入；`composition/` 下不放实现。
- Inbound adapter 只解析协议、调用 command / query、映射错误和 DTO。
- 模块 `public/*` 是合同而不是转出桶：不导出 SQL 片段 / 条件构造器、行形状的通用查询工厂与状态写原子；没有消费方的符号
  不留在 public（D15，2026-11-09 增补）。
- `platform/` 只放领域中性机制，**不 import 任何 `modules/`**。
- Bootstrap 是唯一知道具体实现、provider、部署 profile 与后台作业装配的位置。
- context 级值依赖必须是 DAG；目标 DAG 与 IA type-only 矩阵见 design §3.1。

### G2：按领域模块获得唯一 owner

| 模块                         | 唯一拥有的能力                                                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `identity-access`            | user / OIDC / session / token、profile / email、Git commit identity、role / permission、request authority 与认证审计                                                     |
| `task-execution`             | Task / NodeRun 生命周期、三类任务引擎（DAG、workgroup 轮次、动态工作流）、scope / wrapper、节点执行器、执行机制库、运行态 ownership、恢复、执行身份与 catalog membership |
| `task-catalog`               | 多来源只读目录：来源注册、actor-filtered 合并列表 / cursor / facets；不拥有任何写模型                                                                                    |
| `digital-employee`           | 员工类型 / 岗位 / 员工、EmployeeCase、Context / Attention / Reaction、冻结 adapter binding 与确定性职责执行                                                              |
| `event-center`               | Event / Source catalog、Subscription、Observer、EventRecord / Delivery 与来源中性的 `EventResponseRule`                                                                  |
| `execution-contract`         | 执行器中立的输入输出指南、兼容校验、fixture、exact 输出规则与验证回执                                                                                                    |
| `development-automation`     | Mission / ActionRun / AgentAttempt、策略与配置资源、evidence / effect intent、MR 生命周期；目标上吸收 capability template                                                |
| `resource-catalog`           | agent / skill / MCP / plugin / workflow / workgroup 六个聚合与共享的 ACL / ref / revision / catalog 小内核；**不拥有执行**                                               |
| `collaboration`              | review / clarify / question 等人工门、锚点 / 决定、park / release / rerun 命令                                                                                           |
| `knowledge-evolution`        | memory→skill 融合、融合决策 / provenance、skill restore 的成员关系不变量                                                                                                 |
| `integration`                | webhook endpoint / secret、`WebhookTrigger`、schedule、code-host 出入口、外部 adapter definition / connection                                                            |
| `intent`                     | Intent 会话、working set、turn / draft / checkpoint；资源提交只经共享 apply 端口                                                                                         |
| `memory`                     | memory 生命周期、scope policy、注入快照与 distill                                                                                                                        |
| `source-control`             | repo / repo-group / cache / worktree / submodule、Git transport credential、publication 与 Git 操作语义、工作区 GC 策略                                                  |
| `runtime-management`         | runtime inventory / profile / status / probe / diagnostic                                                                                                                |
| `run-observability`          | 运行时调用观测、用量与按运行时 × 模型的价格（RFC-371 v2 形态）                                                                                                           |
| `workspace-insight`          | structural diff、code intelligence、change narrative 与只读内容分析                                                                                                      |
| `system-operations`          | 备份 / 恢复 / 诊断编排、执行权（standby / active / frozen）端口；不拥有业务策略                                                                                          |
| `platform`（非业务 context） | 持久化 / 事务、进程 / runtime 机制、事件 outbox、配置、后台生命周期机制、错误 / 观测、厂商协议客户端                                                                     |

`code-capability` 不是目标 context：它的历史查询与 capability template 写入已由 RFC-732 并入 development-automation，只留下两个
持久化 owner 标签（design §8）。跨域共享只能是稳定值对象、port 或领域事件。

### G3：执行结构如实分层

`task-execution` 内部固定为：

1. **任务控制面**：`TaskDriveCoordinator` 与三类任务引擎（DAG、workgroup 轮次、动态工作流），负责任务级推进、暂停 /
   恢复 / 取消；
2. **scope 解释器**：DAG scope、frontier 与 loop / git / fanout 策略，**显式允许递归**（wrapper 回到 scope）；
3. **节点执行器**：agent / script / call / code-host / review / clarify 等 kind，各自拥有本 kind 的执行主体；
4. **执行机制库**：assembly（spawn / iso / merge / settle 的装配顺序）、隔离与合并、许可与限流、NodeRun 铸造、进程。

每层拥有自己的决策。普通节点可直接进入执行器，wrapper 可递归解释 scope，上层按需复用机制库。
不为凑齐调用层次增加委托壳，composition 只负责装配。

### G4：写命令和提交后副作用归一

所有业务 aggregate mutation 走显式 application command；lease / outbox / projection 等机械写入走 owner 定义的窄 claim /
fence。业务写命令使用可信 current authority，内部 effect 使用 family-scoped capability；
需要并发保护的资源带 expected revision / epoch，状态变更与 audit / domain event 同事务提交；正确性关键副作用走持久
outbox，可重建副作用走 reconcile，WS 只在提交后消费同一已提交事件。回调可能重放，回滚尝试不能贡献计数、回执或通知。
涉及外部动作时必须能判别已执行、未执行和结果未知，处理规则见 design §4.3。

访问控制按 CLAUDE.md 2026-08-26 硬规则只做路由层单门并复用既有 ACL kernel；本 RFC 不要求在命令内二次重验授权状态
（2026-11-09 修订，R12：原文“同一事务内重读授权依赖的状态”删除）。

### G5：运行态身份与 provenance 成为一等模型

NodeRun 的先后**首先**由每任务单调的 `seq` 决定（与 ULID 和主机时钟无关）；随后显式建模 `RunRole`、scope / container、
逻辑执行代、`attemptIndex`、`shardKey`、历史 parent 与当前 selected run 的分离，以及 consumer→producer 的逐边 provenance。
freshness、resume、retry、fanout replay 与 aggregator 消费同一合同。

### G6：恢复型副作用只保留一套 lifecycle engine

`platform/atomic-apply` 唯一拥有 AtomicApply 状态机；ResourcePackage、Intent 资源提交、fusion approve 与 skill restore
经行为对拍后以 domain provider 接入。同时只保留**一套**资源写入栈，同一非法输入在任何入口得到同一错误；收敛保护使用
持久 claim，不依赖进程内集合。确证不是同一生命周期的场景保留领域状态机，但复用事务、fence、journal 与提交后原语。

### G7：部署与存储差异只在适配器与装配处出现

单机与托管走同一条业务路径；SQLite 与 PostgreSQL 共用同一事务语义与业务算法。端口按语义定义，适配器按 profile 分目录，
每次装配只在 bootstrap 选择适配器。进程角色（服务槽、迁移作业、Worker、任务镜像助手）显式化。
同一宿主可有多代应用。声明状态归属、共享键和释放时机，跨实例互斥由共享资源侧的持久 claim / lease 与 fence 保证。

### G8：迁移过程可验证、可回退、不中断并发开发

- 每个后继先固定行为 oracle，再引入合同，再切 consumer，最后删除旧实现；
- 只保留一跳、无状态、无业务判断的兼容 facade；
- 不允许两套独立业务 writer；schema 采用 expand → backfill / oracle → cutover → contract；
- 高冲突文件（装配根、`nodeRunMint`、freshness、迁移目录）严格串行；
- 架构门是少量、能证明会红的硬结构门，而不是需要每个提交伴随维护的全量账本（D9）；
- 结构阶段与实质阶段分开记账，进度不以搬迁计数为主口径；每条“Done”所依据的结构锁写明覆盖范围（D16、D17，
  2026-11-09 增补）。

## 4. 必须保留的现有资产

- `RouteMeta` / OperationCatalog 与 HTTP / MCP 声明式门；
- `resourceAcl` 的资源可见 / 管理判据；
- `RuntimeDriver`、`SpawnPlan`、`managedProcess` 与 RFC-280/282 的资源注入链；
- 生命周期写点（`setTaskStatus` / `trySetTaskStatus` 及其 CAS 转移表）与 node status / merge state 唯一写点；
- 唯一 NodeRun 铸造程序（`node_runs` 单一 INSERT 站点）；
- RFC-328 的持久 ownership / intent / effect / fence 与 exact-token registry；
- RFC-341 的已提交事件与逐 consumer delivery；
- RFC-359 的 `DatabaseSession` 双库共用事务；
- RFC-292 trigger namespace 的全纵切归一范例；RFC-371 v2 的“删 v1、按目标分层重做”范例；
- depcheck 的 `no-circular` / `KNOWN_VIOLATIONS` 双向棘轮。

## 5. 原设计修订记录（2026-10-16）

| 编号 | 原设计                                     | 已不合理的原因（证据见 review §4）                                                                                                                     | 修订                                                    |
| ---- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| R1   | 总纲手写 exact 接口与字段级账本 schema     | design.md 定义的 327 个类型名中 76% 从未出现在代码；外迁裁决六周未执行；后继普遍改名改形                                                               | 总纲只定方向与边界，接口以代码和后继 design 为准（D13） |
| R2   | 逐 symbol / 逐边 / 逐字段全量账本治理      | 约六分之一的提交只为维护账本、常驻约 34 MB JSON；“只降不升”的库存靠自助增长许可照样上升，96% 的 exception 是簿记；持久改善全部来自少数 depcheck 式规则 | 少量硬结构门 + 按需报告（D9 修订）                      |
| R3   | 四级线性链，ExecutionKernel 为最底层       | 只有 WrapperRuntime 是真实层；kernel 无落位；执行是递归 scope 解释而非链                                                                               | 如实分层，机制库归引擎（G3、D12）                       |
| R4   | 非目标“单 daemon”，无部署维度              | 托管已有服务槽、迁移作业、任务镜像助手与执行权租约；接入靠 55 槽 `StartOptions` 覆盖                                                                   | 部署 profile 成为一等维度（G7、D10）                    |
| R5   | 唯一 bootstrap 根，W9 最后再收             | 根在 W9 前已膨胀 4.6 倍并三份重复、同进程重复构造                                                                                                      | 薄入口根 + 唯一模块工厂图，提前到下一批（D11）          |
| R6   | 按“指向 legacy 文件的边”计债，W9/W9-D 兜底 | 70% 的条目落在兜底桶；平台原语边被当作债                                                                                                               | 按具体结构规则记债，删除兜底桶                          |
| R7   | 若干依赖与退出门                           | W4-B / W4-D 的计数早已归零；W7 依赖 W5 无技术理由；code-capability 并非“只剩一个写点”；加固类退出项与 2026-08-26 硬规则冲突                            | 重写波次依赖与退出门（plan）                            |
| R8   | 目标 context 表                            | 缺 run-observability；workspace-insight 无模块；workgroup 引擎住在 resource-catalog；public 入口多出 `operations`                                      | 更新 G2 与 design §3                                    |

### 5.1 修订记录（2026-11-09）

| 编号 | 原设计                                         | 已不合理的原因（证据见 [review-2026-11-09](./review-2026-11-09.md) §5、§6）                                                                             | 修订                                                             |
| ---- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| R9   | 层次规则只列禁止依赖                           | infrastructure 可以依赖一切，旧 `services/` 文件整体落入；模块代码 45% 在 infrastructure，collaboration 与 task-execution 九成以上的规则拒绝在该层       | 写明 infrastructure 的正向定义；新代码适用 C10；存量按 D14 归位  |
| R10  | public 的类型污染有门但只冻结存量；C7 只进报告 | 94 条类型污染没有清偿后继；`public/operations` 的整体豁免被 4 个模块用来导出操作描述以外的值；322 个符号没有消费方                                     | D15：三项列为不变量，由 S9 清偿；新增 C11                        |
| R11  | 全仓终局判据交给各后继自带的结构锁             | “composition 内实现 = 0”的锁只到 task-execution；43 个跨 context 内部文件对在 S5 / S6 关闭后没有 owner；减速带三项上限远高于实测且无精确清单兜底（381 / 175、213 / 56、42 / 0） | C12、C13、D16；S9、S10、S11                                      |
| R12  | G4 与 design §4.2 要求命令内重验授权           | 与 CLAUDE.md 2026-08-26 硬规则不一致，AC 无法全部兑现                                                                                                    | 两处文字按硬规则对齐                                             |
| R13  | 以 `services/` 文件数与 `R1` 条数报告进度      | 计数下降不等于结构规则成立；11-03 之后主干九成以上提交是本 RFC 的后继，逐路由、逐文件推进                                                                | D17：分阶段记账、按 owner 族成批、定期独立对账                   |

### 5.2 修订记录（2026-12-04）

| 编号 | 原设计                                                    | 已不合理的原因（证据见 [review-2026-12-04](./review-2026-12-04.md) §5～§7）                                                                 | 修订                                                     |
| ---- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| R14  | S9 / S12 余项与 W9-D 最后的 legacy 目录各自“延后”          | 同属认证 / 凭据 / 能力一族，三周没有 owner；2026-08-26 硬规则禁止的是加固与安全检视，不是功能性搬迁                                          | D18；plan S14                                            |
| R15  | W9-C 只写方向                                             | `DomainError` 带 Hono 的状态码类型，domain / application 经 platform 间接依赖 Hono，分层门只看直接 import                                    | plan §4.6 写成结构规则的退出门                           |
| R16  | §14“事务内外发事件”无度量                                 | 三次对账都没有可靠度量；启发式按词命中，30 处里 `push` 13、`provider` 11，多是数组方法与普通标识符                                                                                 | plan S16                                                 |
| R17  | 对账由用户指派                                            | 期限过了 11 天无人执行：实施者不能自审，又在等指派                                                                                          | D17 修订：到期自行执行，可派生只读 subagent               |
| R18  | 后继逐步记录只写在自己的三件套与 `STATE.md`               | §1.2 断档 53 个后继，C12 要求的覆盖范围无处可查                                                                                             | plan §0 第 11 条；§1.2 补登                              |
| R19  | §12 的跨表约束有门（RFC-317 / 395 账本）却不在 §14         | 116 + 11 条账本没有清偿后继，进度无人可见                                                                                                   | design §14 增一行；plan S17                               |

### 5.3 修订记录（2026-12-06）

证据见 [review-2026-12-06](./review-2026-12-06.md) §6、§7；均由主会话按用户 2026-12-04 的授权裁定，可推翻。

| 编号 | 原设计 | 已不合理的原因 | 修订 |
| ---- | ------ | -------------- | ---- |
| R20 | S14 以计数关门 | MCP 工具表与操作绑定、WebSocket 业务频道与模块级广播器实例仍在 platform，RFC-644 / 650 记为余项却没有后继认领 | plan S18 |
| R21 | 分层门与表归属门的射程停在旧路径与开账快照 | DB 访问规则键在已删除的 `src/db/schema`、`routes/`；开账快照 199 / 30 条未收紧；RFC-552 锁允许旧债 | plan S19（只改测试） |
| R22 | S17 退出门只看两份账本 | `ACL_TABLES` 名册的动态取用门看不到；46 条账本的出路仍指已完结的 RFC-395 T11；读模型登记机制未设计 | plan S17 修订 |
| R23 | 2026-12-04 的顺序 S14 → W9-C → … | S14 之后跳过 W9-C 直接做 S17，没有写理由；W9-C 在 S15、S18、W9-D 的关键路径上 | plan §5：RFC-660 之后先做 W9-C |
| R24 | 对账按“关闭 20 个后继”计数 | §1.2 只追加行，计数不显眼，第 20 个后继收口后又开了三个 | plan §1.2 每次对账加分隔行，§0 第 10 条按分隔后计数 |
| R25 | 环境性红格“等责任 session 自修” | 作者会话已不活跃，同几条用例反复贴线超时或抢 git 维护锁 | 登记 `docs/audit-backlog.md`，归属请用户指定。处置：用户 2026-12-25 指定，由 [RFC-742](../RFC-742-macos-e2e-own-workflow/proposal.md) 落地——macOS 端到端移出主 CI 的判定；偶发失败与两条 macOS 夜跑不挂在某个会话名下，同一条 7 天内第二次出现由撞上它的会话修（`CLAUDE.md` 文首第 4 条的值守规则） |
| R26 | W9-D 退出条件只写 facade 与 `services/` | `db/`、`config/`、`cli/` 与顶层入口的终态没有定义 | plan §4.6 补终态与计数；2026-12-23 由 RFC-733 定下（design §2） |

### 5.4 修订记录（2026-12-09）

证据见 [review-2026-12-09](./review-2026-12-09.md) §6、§7；均由主会话按用户 2026-12-04 的授权裁定，可推翻。

| 编号 | 原设计 | 已不合理的原因 | 修订 |
| ---- | ------ | -------------- | ---- |
| R27 | S17 的余项记在 W4-E8 名下 | 那 4 条不在 W4-E8 的书面范围里、§5 也没有排期，S17 自己已无批次 | plan S17 立第十三批，W4-E8 只剩兼容岛的物理并入 |
| R28 | S18、W9-C 以退出门关门 | 余项只写在后继的 design §3，plan 里无人认领；W9-C 整波是否 Done 没有裁定 | W9-C 记 Done、余项立 W9-C2；S18 余项立 S21 |
| R29 | 退出门可由后继就地改写 | 改写没有集中可查的位置；S18 的收窄与 design §3 常驻规则 5 的字面不齐 | plan §0 第 12 条（就地登记）；design §3 规则 5、§4.4 补句 |
| R30 | 集中验证只按选集或默认顺序跑 | 三个后继的本 RFC 缺陷到 CI 才暴露，一个随机顺序依赖在两个后继之后才暴露 | plan §0 第 7、11 条补做法与记账口径 |
| R31 | 环境性红格的 owner 待用户指定 | 仍未指定；新出现 macOS 作业排队 15 分钟取消一类 | 在会话里再请用户指定。处置：用户 2026-12-25 指定，由 [RFC-742](../RFC-742-macos-e2e-own-workflow/proposal.md) 落地，内容同 R25；macOS 端到端没分到机器的，记为“缺证据”，不影响主 CI 的红绿 |
| R32 | 记账随对账补 | 12-06 §9 约一半未执行 | 本次一次补齐（review-2026-12-09 §9） |
| R33 | S15 清单至少包括…… | `taskSplit.ts` 登记给 S15 却不在清单；新编排继续落进清单内的 infrastructure 文件 | plan S15 补清单与新代码落点 |
| R34 | S20 只在 plan §3 | 不在 §5、§6、§8；两处只改测试的射程缺口 | plan §5、§6、§8 补 S20；`rfc317` 语料下限 701 → 3,000（测试提交）；`depcheck-gate` 不登记（命名判据外，真实树的 depcheck 由 CI 跑） |

### 5.5 修订记录（2026-12-13）

本次按用户要求修订目标，依据为 `9fb52188b` 的源码和后继设计。下列设计选择与验收证据分别记账。

| 编号 | 原口径及问题 | 修订 |
| --- | --- | --- |
| R35 | 每模块每进程一次无法同时表达切库登录连续性和应用间隔离。见 [RFC-698](../RFC-698-oidc-login-flows-host-instance/proposal.md) 与 [RFC-699](../RFC-699-intent-turn-activity-instance/proposal.md) | D11、S2 / S20 以生命周期实例和共享键定唯一性 |
| R36 | 禁止事务内外发仍会遗漏回滚尝试对外层集合的污染。见 [RFC-653 §9](../RFC-653-transaction-effect-gate/design.md) 与修复 `3667c39b` | D21 区分一次命令与多次事务尝试 |
| R37 | 提交后执行只规定时序，未说明进程退出后的责任 | D22 按丢失后果选机制，区分投递结算与外部动作完成 |
| R38 | 目录、类型依赖和行数无法证明谁拥有业务规则，也无法证明操作可恢复 | D23、D24 分开管理长期约束、风险信号与迁移退出 |

### 5.6 修订记录（2026-12-24 评估）

证据见 [2026-12-24 评估](./review-2026-12-24-extensibility.md) §5。按用户 2026-12-24「按你的建议刷新」与 2026-12-04 的授权裁定，可推翻。本次不改目标 context 集、DAG 与验收标准；R62、R64 是违反既定合同的发现，按 plan §0 第 13 条在 plan §8 写了 owner；R64 的处置由用户同日裁定：那一句移出本轮必选范围。

| 编号 | 原口径及问题 | 修订 |
| --- | --- | --- |
| R59 | 终局判据只量违规数。design §13.6 要求在对账中拿真实变更分析成本，历次对账没有做过 | D26；design §13.5 增一步、§14 补一句、新增 §17 |
| R60 | 闭集的知识一部分在穷尽表里，一部分散在表外的字面量比较里，漏改没有提醒；两处现存缺陷由此而来 | C17；design §17；plan §9.1、§9.2 |
| R61 | “没有给的零件不再悄悄少一块”只在装配文件里成立；端口与运行选项里可以缺席的成员，漏接时得到空结果 | C18 约束新成员。存量分两类：没有人传的，按 RFC-739 design §9 的归处；生产里处处都给、却仍写成可选的（RFC-735 design §7 量过），随文件下一次改动改成必填，记在 plan §9.2 |
| R62 | design §3.1 的虚线边只与常量对拍、不与代码对拍：2 对没有登记，6 对在代码里找不到 | 图仍是手写的规范。依据是 design §3.1 的表（required-SPI 的实现就是图上的全部虚线边）：收口之前对齐，并补一条从代码到常量的单向核对（plan §8 的登记、§9.1 第 1 项）。AC-1 的原文不变。2026-12-25 了结：图、常量与代码三者相等，两向核对 |
| R63 | platform 里有三样业务合同与闭集：过程事实合同、已提交事件的生产者与家族、维护作业的载荷分支；都在 S21 检查的形态之外 | design §12 记为现状偏差并写明触发条件；不立必选后继 |
| R64 | D10 与 design §9.5 的类型化跨进程协议没有兑现；S10 的范围写了、退出门没有，收口时没有登记余项 | design §9.5 记现状偏差；plan S10 与 §8 登记。它在 AC-11 的范围里：用户 2026-12-24 裁定移出本轮必选范围、归触发式演进（plan §8 的登记、§9.2）。C3 对新操作照常生效 |
| R65 | 改库的固定成本、前端与接口合同、旧 Mission 链的排干影响扩展成本，却不在本 RFC 的范围里，也没有写明不在 | §7 写明；等用户的事项进 plan §9.3 |
| R66 | 评估类的发现没有规定归处（review-2026-12-24 新发现 2 是同形的问题） | plan §0 第 14 条：逐条归到 plan §9 的四类或 `docs/audit-backlog.md` |

## 6. 立即生效的架构约束

以下约束自本次刷新起对**所有新增代码**生效，不等待任何后继 RFC；它们只限制新代码的落点，不要求改动存量。
在制 RFC（例如 RFC-370）在收口前按这些约束对账；确需偏离的，在该 RFC 的 design 里逐条列出理由并呈用户确认
（CLAUDE.md §RFC workflow 第 8 条）。后继 S4 把可机器化的条目变成硬门。

- **C1 composition 只装配**：`modules/*/composition/` 与 `composition.ts` 只构造与注入；新的业务、机制与适配器实现
  不得放进 composition。
- **C2 不再复制装配根**：不得新增装配根；新模块接线只写一次，写在两种 provider、两种部署 profile 共用的
  provider-neutral 函数里，不得在 SQLite 与 PostgreSQL 根、或 `cli/start.ts` 与 `server.ts` 各写一份。
- **C3 部署维度**：domain / application / engine / 入站适配器 / platform / 入口根不得按部署模式分支；application 端口不得
  出现厂商字面量；部署适配器放 `infrastructure/<profile>/`，厂商协议客户端放 `platform/<vendor>/` 且操作类型化，
  不得以 `operation: string` + `input: unknown` 传递。
- **C4 platform 单向**：`platform/` 不得 import `modules/`；领域状态机、业务策略与装配不得放进 `platform/`。
- **C5 不按 id 判新旧**：不得新增按 node_run（或其他 ULID）id 判断先后、新旧或顺序的业务代码；需要顺序的地方使用
  显式序号（存量由 S1 收口）。
- **C6 不新增深引用与再导出桶**：不得新增 import 其他 context 的 infrastructure / application / composition 内部文件的边；
  不得新增 `export *` 形式转出 drizzle、schema 或模块内部的桶文件。
- **C7 无 consumer 不公开**：不得新增没有生产 consumer 的 public 符号或端口；“以后可能用”不是理由。
- **C8 后台作业有主**：新的周期作业或常驻循环必须作为带 stop 的工厂接入 provider runtime session（两种 provider 共用
  同一份定义），不得私设 `setInterval` / 循环。
- **C9 治理不再扩表**：不新增全量库存类账本与新的增长许可类别；架构门只增加能证明会红的结构规则。

以下四条为 2026-11-09 新增，自该日起生效。C10、C11 限制新代码与此后搬迁的落点；C12、C13 是后继收口时的记录与数据纪律。
其中可机器化的部分由 S9～S11 落门。

- **C10 用例入口归 application**：新增或迁入模块的用例编排与业务规则判定落 application / domain，经端口取持久化与外部 effect。
  不得新增“端口只有一个方法、实现即整个用例”的 infrastructure 文件；不得往 infrastructure 里已承载用例的文件（判据：它导出的
  函数被 composition 绑定为入站操作或 public command）追加新的用例入口；`services/` 余项迁入模块时按内容分层落位，不再把用例
  文件原样停放到 infrastructure。持久化写入协议（CAS、转移表、同事务事件）仍属 infrastructure（design §2、§12）。
- **C11 public 不新增内部构件**：不得经 `public/*` 新增导出 SQL 片段 / 条件构造器、行形状的通用查询工厂或状态写原子（定义见
  design §3.2）；`public/operations.ts` 只放 OperationCatalog 的操作描述及其句柄合同，不得用作兼容出口。
- **C12 锁的覆盖范围如实**：后继以结构锁证明退出门时，在其 plan 与本总纲 plan §1.2 的记录里写明锁覆盖的是全仓还是指定模块；
  只覆盖部分模块的锁不得用来宣告全仓判据成立。
- **C13 减速带随收口收紧**：后继收口时把所触及计数的 `max` 收紧到实测值（reason 仍须含 `max=<N>`）；dated review 统一核对一次。

2026-12-13 起，后继在自己的设计与测试策略中按触及范围回答以下三项，可引用已有合同与证据，无需新建全量清单。

- **C14 状态有主**。新增或迁移可变状态时，写明创建者、共享键、并存实例的隔离、切换与停止语义。锁要覆盖真实共享资源。
- **C15 尝试隔离**。事务只能返回本次尝试的结果。回滚时丢弃临时状态与排队通知。对外回执、计数、事件只取已提交结果。
- **C16 副作用可解释**。写明丢失后果、恢复依据和结算条件。关键动作给出重复、崩溃与结果未知的处理路径及相应验证。

以下两条为 2026-12-24 新增，自该日起对新增代码生效。不设新门，也不设计数：由设计门与 dated review 按触及范围核对（design §17）。

- **C17 闭集的分支要穷尽**。按闭集的取值分支时——节点种类、wrapper 种类、任务引擎、人工门种类、运行时种类、代码平台、部署形态、存储引擎、资源类型、事件家族——写成按该闭集穷尽的表，
  或带穷尽检查的 `switch`。不得新增“是甲，否则按乙处理”的二分，也不得让缺省分支悄悄承担某个取值的专属行为；缺省只能是显式的拒绝。只问“是不是某一种”的窄化不在此列。
  给闭集新增取值的 RFC，在 design 里列出表外仍按字面量比较的位置，逐个处理或写明不必改的理由。
  部署形态与存储引擎只能在 C2、C3 允许的选择点分支；本条不放宽它们。
- **C18 新增的依赖默认必填**。新增的端口成员、装配入参与运行选项默认必填。确实可以缺席的能力写成显式的“不可用”取值，由调用方给出明确的结果；不以可选调用加空结果代替。
  两样例外照旧：运行时驱动的能力钩子按 RFC-143 用可选方法表达“有没有这种能力”；design §10.2 的 `testSeams` 是测试入口，保持可选。

## 7. 非目标

- 本批次只改文档，不修改生产代码、测试、schema、API、MCP、WS、账本生成物或产品能力。
- 不一次性搬迁全部存量；目录变化随 owner / 接口 / consumer 切换发生。
- 不把六类资源硬做成同一套泛型 CRUD；只统一 command、policy、repository、event 的合同形态。
- 不把 call-workflow 当 wrapper，也不把 workgroup assignment 混进 NodeRun 状态机。
- 不重写已有 RuntimeDriver / managedProcess / 资源注入链。
- 不以微服务拆分为目标：业务仍在同一个进程映像内；多进程只来自部署角色（服务槽、迁移作业、Worker、任务镜像助手），
  它们共享同一张模块工厂图。
- 不在架构门里做任何安全检视或加固（2026-08-26 用户硬规则）。
- 不含前端与前后端接口合同的目标架构；需要时另立 RFC（2026-12-24，R65）。（2026-12-28：已另立，见 [RFC-743](../RFC-743-frontend-layout-and-api-contract/proposal.md)。）
- 不含结构历史的存储格式与“一个版本一处改动”的规则；放宽它须先有新旧二进制互开的方案，另立 RFC（2026-12-24，R65）。（2026-12-30：已另立，见 [RFC-745](../RFC-745-schema-history-multi-change-command/proposal.md)：规则不放宽，一次写多处改动由命令拆成多个版本。）
- 收口之后不设后继总纲，不为一般的复杂度与扩展性发现追加必选波次（2026-12-24，D25）。

## 8. 能力影响

本次刷新**零产品行为变化**。后续后继的能力影响按以下规则处理：

| 类别                               | 处理                                                         |
| ---------------------------------- | ------------------------------------------------------------ |
| 纯依赖 / 目录 / 接口迁移、装配合并 | 行为对拍，允许一跳 facade，禁止 API / 错误码 / 事件顺序变化  |
| 统一两套写入栈后错误码收敛         | 属用户可见变化：后继 RFC 列出受影响入口与错误码，呈用户确认  |
| NodeRun schema / seq               | 新旧 oracle + 存量任务 resume 兼容 + 删除回退判据的明确时点  |
| fanout 内链                        | 作为能力扩张独立批准；失败 / 复用 / 恢复矩阵必须齐全         |
| lifecycle / outbox                 | critical 事件至少一次；consumer 幂等；WS payload 保持兼容    |
| AtomicApply                        | journal replay / duplicate / compensation 语义不弱于当前合同 |
| 治理门改造                         | 只改测试与生成器，不改产品行为                               |

## 9. 架构决策

- **D1**：采用 bounded-context feature-first，模块内分层；不建设新的横向 `services-v2/`。
- **D2**：跨业务模块只依赖受控 `public/{commands,queries,participants,events,types,operations}` 精确入口；consumer-owned
  required SPI 只经 `composition/required-ports` 给 bootstrap 与指定 provider adapter；bootstrap 只可额外依赖模块
  `composition.ts`；Drizzle table 与内部实现不外泄。
- **D3**：业务写命令强制可信 authority + fence + transaction + audit / outbox；内部 effect 使用 family-scoped capability；
  transport 不持有业务写逻辑。
- **D4**：Task ownership 使用持久 lease / epoch / fence，进程内 registry 只做句柄缓存（RFC-328 已落）。
- **D5（修订）**：NodeRun 先引入每任务单调 `seq` 作为唯一先后判据，再补 row kind、scope、逻辑执行代与逐边 provenance；
  ULID 不再承担任何顺序语义。
- **D6（扩展）**：`platform/atomic-apply` 唯一拥有 AtomicApply lifecycle，并且只保留一套资源写入栈与持久收敛 claim。
- **D7**：RFC-287 作为已落行为基线保留；RFC-288/289 保持 CLOSED；fanout 内链在 W7 后另立新号能力 RFC。
- **D8**：逐域绞杀与单写源；任何兼容 facade 都有 owner 与删除后继。
- **D9（修订）**：架构治理由**少量硬结构门**（各有会红的变异测试、不设增长许可）与**按需生成的库存报告**组成；
  逐 symbol / 逐边 / 逐字段的全量账本不再作为任何波次的退出条件，也不要求伴随提交。
- **D10（新增）**：部署 profile 是一等架构维度：端口按语义归拥有方，适配器按 profile 分目录，选择只在 bootstrap 一次，
  业务层零部署分支，跨进程协议类型化，进程内不变量须声明适用 profile 或改为持久 claim。
  （2026-12-24：“跨进程协议类型化”一句今天没有兑现；用户同日裁定把它移出本轮必选范围、改为触发式演进，原文、新文与理由见 plan §8 的登记，现状见 design §9.5。）
- **D11（2026-12-13 修订）**：多个薄入口共用唯一工厂图和生命周期程序。每个有状态组件按声明的生命周期实例与共享键唯一构造、
  由一个 owner 负责释放。工厂图可用于构造多代应用。provider 与部署 profile 是图内的适配器选择（design §10）。
- **D12（新增）**：`composition/` 只装配；实现落在 domain / application / engine / infrastructure；task-execution 的机制库
  归 engine；不允许“类型化委托壳”层。
- **D13（新增）**：总纲定方向、边界、层次规则、不变量与 owner；精确接口以代码（`public/*.ts`、`application/ports/*.ts`）
  与后继 RFC 的 design 为准，总纲中的类型草图不构成合同。
- **D14（新增，2026-11-09）**：模块内分层的判据是“用例入口与规则判定在 application / domain、infrastructure 只实现端口”，不是
  import 方向合规。新代码立即适用（C10）。存量不设全仓清零门，按价值分三路归位：不做 IO 的规则 / 校验 / 策略整块迁出（S13）；
  public 合同收敛所牵动的用例随 S9 迁出；其余随功能 RFC 触及时顺带（CLAUDE.md §RFC workflow 第 8 条）。未归位的部分在 dated
  review 中如实登记为未达成；对账指标“规则拒绝所在层”（dated review 里的 grep 统计，不在架构报告里）只用于排期，不作门，
  也不作任何后继的退出条件。
- **D15（新增，2026-11-09）**：public 合同质量是不变量：类型污染清单为空、`public/operations` 只含操作描述及其句柄合同、
  未消费 public 符号为 0。经 provider 的 public 读取对方数据只有两种形式：owner 提供的、完成一个业务目的的查询，或 owner 在
  调用方事务内构造的 tx-bound participant（consumer 自有的 required 端口不在此列，它本身就是按业务目的定义的窄合同）。清单里
  确属合同的形态，先改检测规则并经用户确认，不以例外清单长期保留。本条修订 RFC-376 的“C7 只进报告”：未消费符号数进入
  减速带并清零，清零后上限保持为 0；这是一个计数，不恢复逐 symbol 的账本（D9 不变）。
- **D16（新增，2026-11-09）**：全仓的终局判据由覆盖全仓的门或减速带证明；后继的结构锁写明覆盖范围。`composition/` 只装配的
  收口锁推广到全部模块；减速带的上限随收口收紧到实测值。
- **D17（2026-11-09 新增，沿用 2026-12-04 R17 修订）**。迁移分两段记账。结构阶段（P0、W2、W3 与 S1～S8）于 2026-11-03 完成。
  实质阶段按 design §14 与 plan §7～8 的退出条件报告，搬迁数量只作辅助，W9-D 按 owner 族成批。
  每次立新后继前按 plan §0 第 10 条核对。上次独立对账后满 14 天或关闭 20 个后继，以先到者为准，由没有实施被抽查后继的会话自行对账。
  实施者本人不能执行时，可派生只读 subagent，只提供源码和问题，主会话逐条复核后落档。核对范围与证据分级见 design §13.5。
- **D18（新增，2026-12-04）**：认证 / 凭据 / 能力一族由一个后继 S14 承接，S9、S12 的余项、W5 的 `services/repoCredentials.ts` 与 W9-D 的
  代码部分并入。这一族按功能迁移、按合同收敛，不以“与凭据相邻”为由延后。执行上：
  - 不加任何加固层；门检视只审功能（CLAUDE.md 2026-08-26 硬规则）；
  - 行为以现有用例与 e2e 对拍；
  - 归属：`auth/` 归 identity-access、`routes/` 归各 owner 的 `inbound/`（design §2）；本次裁定 `routes/` 里的 HTTP 操作机制归
    `platform/http`，`ws/`、`mcp/` 的协议机制归 platform，认证与凭据判定经 identity-access 的端口。
- **D19（新增，2026-12-04）**：存量用例归位立为后继 S15，回应 review-2026-11-09 §9 第 1 问。
  - 范围：collaboration 的评审 / 提问 / 澄清用例与 task-execution 的路由操作；
  - 退出门：后继 design 给出的精确清单（同 S13），不设全仓清零门；
  - 理由：collaboration 的规则拒绝 93% 仍在 infrastructure（11-09 起未变）；task-execution 降到 77%，但两个路由操作文件仍整段在 infrastructure；
  - 顺序：排在 S14 与 W9-C 之后；
  - D14 的“随功能 RFC 顺带”仍适用于其他模块。
- **D20（新增，2026-12-04）**：测试边界暂不设门，回应 review-2026-11-09 §9 第 2 问。
  - 理由：S14、S15、W9-C 还要大量搬文件，测试边界计数只会给每次搬迁加维护成本。
  - 跟踪：dated review 继续记录 review-2026-12-04 F23 的四个数字（测试文件与行数、import 模块内部的文件数、同时深引两个及以上模块
    内部的文件数、import 模块 `public/` 的文件数）。
  - W9-D 最终收口时再决定是否引入模块 `testing/` 工厂并收紧跨模块的测试 import。
  - 2026-12-23 裁定（RFC-733 §1.5）：不引入。测试可以 import 所测模块的内部，第二个模块经公开合同、装配或 `tests/helpers/` 取；伸进两个以上模块内部的文件数进报告、由对账核对，仍不设门（design §12）。

- **D21 事务重放**。命令身份跨尝试稳定。每次尝试重新读取依赖的业务状态，在同一事务内复核决定所需的版本与所有权。
  同一事务的参与者服从最外层提交边界。两种 provider 以相同业务结果验收（design §4.3）。
- **D22 副作用可靠性**。允许丢失的进程内提示、需持久投递的业务事件、会改变外部状态的动作分别选用提交后通知、
  outbox / delivery、intent / journal。可组合使用，保留已有事件投递分类（design §1.5、§4.3）。
- **D23 变化范围**。以业务决策、事务边界和外部机制分工。新增业务种类或规则时，复核越域合同和 platform 是否代做决定。
  用例规模、守卫成本与变更涉及的模块用来定位风险，不设统一行数或文件数阈值（design §3、§13.6）。
- **D24 关闭边界**。按 plan §8 固定必选范围。违反已有合同的发现仍阻断相应验收。新增能力、一般优化和观察项分别进入后继或日常维护。
  改变退出条件须按 plan §0 第 12 条就地记载并履行原审批要求，D17 独立对账节奏保持。
- **D25 收口之后的演进方式**（2026-12-24）。整体迁移按 plan §8 置 Done 之后，不设后继总纲。架构的继续演进分四类记在 plan §9：
  收口小修（符合 CLAUDE.md 例外的直接提交，其余并成一个小 RFC）；触发式演进（只在对应的功能立项时顺带做，表里写明第一步与既有裁决）；等用户裁定的事项；明确不做的方向与理由。
  评估与对账的一般发现归入这四类，不追加必选波次（D24）。重开“不做”里的方向，须带新证据，并写明取代哪一条裁决。
- **D26 扩展性的跟踪口径**（2026-12-24）。design §14 的判据证明依赖方向、唯一性与没有旁路，不度量“给一个闭集新增取值要改多少处”。
  扩展性由两样跟踪，都不设门、不设上限：design §17 的扩展点清单（每类闭集的穷尽点与表外已知的薄弱处）；dated review 里对一个刚完成的功能量一次改动宽度（design §13.5）。

## 10. 验收标准（整体迁移）

2026-12-25：全部兑现。AC-1～AC-14 与 AC-18 的逐条证据见 [acceptance-ac1-ac14-2026-12-25.md](./acceptance-ac1-ac14-2026-12-25.md)，AC-16、AC-17 见 [acceptance-ac16-ac17-2026-12-22.md](./acceptance-ac16-ac17-2026-12-22.md)，AC-15 见 plan §7.1 与各后继的 design。

- **AC-1**：design 给出依赖规范、层次矩阵、context DAG 与 IA type-only 矩阵；三者与 `rfc294Target.ts` 常量一致（design-parity 守卫保持）。
  （2026-12-24：虚线边还须与代码一致，这是 design §3.1 的表要求的，不是本条新增的；基线上有 2 对未登记，收口之前对齐，见 plan §8。2026-12-25 已对齐，由守卫两向核对。）
- **AC-2**：每个现存能力都有唯一目标 owner；没有“公共 service 待定”桶。
- **AC-3**：任务控制面 / scope 解释器 / 节点执行器 / 执行机制库四层各自拥有决策，`composition/` 不承载实现；后一条对全部
  模块成立并由覆盖全部模块的锁证明，不只 task-execution（2026-11-09 明确）。
- **AC-4**：command / query、事务 / outbox、错误、后台生命周期、装配根合同在代码中各只有一份实现。
- **AC-5**：NodeRun 先后只由 `seq` 决定；身份与 provenance 覆盖 retry / resume / wrapper / fanout / call / review / clarify。
- **AC-6**：RFC-287 基线、RFC-288/289 关闭语义与新号 successor 顺序无歧义。
- **AC-7**：plan 为每个余下波次与后继列出前置、动作、退出门、回滚点与冲突面。
- **AC-8**：终局判据全部成立——后端 / 全仓值级 SCC=0、`KNOWN_VIOLATIONS`=0、route / transport→DB=0、context 值级依赖
  无环、`platform`→`modules`=0、跨 context 内部 import=0、composition 内实现=0、业务层部署分支=0、AtomicApply lifecycle=1、
  资源写入栈=1、装配为唯一模块工厂图、后台作业全部经唯一生命周期程序且有 stop。
- **AC-9**：兼容策略覆盖 REST / MCP / WS、存量 DB、在途 task / resume、测试 seam 与多 session 并发开发。
- **AC-10**：每个硬结构门都有能证明会红的变异测试；库存报告可从任意已提交源码按需重新生成。
- **AC-11**：部署 profile 规则（D10）在托管与单机两种装配下都有结构门或行为对拍证据。（2026-12-24：D10 的“跨进程协议类型化”一句没有兑现；用户同日裁定移出本轮必选范围，本条的证据不含这一句，见 plan §8。）
- **AC-12**：本刷新批次只改文档、索引与 STATE；未夹带生产代码、测试或生成物变更。
- **AC-13**（2026-11-09 新增）：public 合同质量（D15）成立——类型污染清单为空、`public/operations` 只含操作描述及其句柄合同、
  未消费 public 符号为 0；前两项由精确门证明，第三项的减速带上限为 0。
- **AC-14**（2026-11-09 新增）：每条已关闭退出门所依据的结构锁，覆盖范围与声明一致（C12）；减速带每项 `max` 等于实测值（C13）。

- **AC-15**：按 design §10 和 plan §7 证明同范围共享、不同范围隔离、切换连续性、资源互斥与停止释放。
- **AC-16**：按 design §4.3 和 plan §7 证明事务回滚、重放、嵌套、重试耗尽和提交响应丢失时，业务写入、回执与通知一致。
- **AC-17**：按 plan §7 证明关键投递可恢复，死信可见且可显式重试，重复消费无重复业务效果。外部动作结果未知时能核查或转交处理，失败可追踪。
- **AC-18**：按 plan §8 逐项核对必选范围、证据和未关闭责任。迁移专用守卫有退役条件，保留的长期约束有覆盖依据。

## 11. 与 RFC-287 / 288 / 289 的关系

- **RFC-287**：Done，作为 assembly 与仓库准备行为的兼容基线保留；后来写入的 ownership、admission、事件与模块归位分属
  P0-D、W2～W5 的合同，不倒签给 RFC-287。不得恢复公开 `file://`、stale source 静默启动，或删除现有 `__repo_prep__` 可见性。
- **RFC-288**：CLOSED（未实现、零生产改动），结论已由 RFC-331 / W2-A 承接完毕。
- **RFC-289**：CLOSED（未实现、零生产改动）；fanout 内链的产品目标保留，W7 完成后另立新号 RFC，未获批时保留
  `fanout-inner-chain-unsupported` 挡板并跳过 W8。
- 已关闭各波的详细合同、证据与 SHA 见归档 `archive-20261016-plan.md`。
