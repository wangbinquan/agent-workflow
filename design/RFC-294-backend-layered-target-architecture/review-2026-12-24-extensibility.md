# 2026-12-24 RFC-294 设计与扩展性评估

## 0. 来由、方法与裁定

用户 2026-12-24 要求：全面评估 RFC-294 的架构设计，看当前的达成情况，并回答按现在的代码仓，这个架构还有没有优化重构的方向、能更适配以后的功能扩展。
评估交付后，用户指示「按你的建议刷新」。本文保存这次评估的基线、判断与证据边界；三件套随之改了什么见 §8。

- **不是 D17 的独立对账。** 抽查后继退出门的是同一天的 [review-2026-12-24](./review-2026-12-24.md)。本文不重查它查过的，不在 plan §1.2 加分隔行，不重置 plan §0 第 10 条的计数。
- **基线**：`00a0aeb19`。`packages/` 与 `architecture/` 自 `53eb7064a` 起没有变化，那份对账的结论可以沿用到基线。
- **方法**：三轮只读 subagent，共 24 个，主会话逐条复核后落档。
  - 第一轮十个切面：终局判据的当前值、迁移过程与治理、task-execution、其余大模块、跨模块耦合、platform 与 bootstrap、测试与守卫、前端与 shared、持久化与运行时、提交历史里的改动面。
  - 第二轮九个扩展场景：各追一遍“要动哪些位置”，把每个位置归成三类——漏了编译不过、漏了守卫会红、漏了没有任何提醒；另找最近一次真加过同类东西的提交，量实际改动。
  - 第三轮五个反方：拿着结论与建议的草稿来驳。两路核事实，一路查既有裁决与在制工作，一路质疑价值与优先级，一路估可行性。

  前两轮只给源码、文档与问题，不给作者的结论。
- **证据分级**（design §13.5）：
  - **实测**：主会话用自己的命令复算过；
  - **直读**：主会话打开源码或文档读过；
  - **子代理**：subagent 量的，主会话没有复算；
  - **估计**：静态追踪推出来的文件数，没有实做。
- **没有做的**：没有运行任何测试、构建或页面。按需架构报告由 subagent 在基线上跑了一次。CI 的状态来自 `gh` 的只读查询（2026-12-25 00:46 UTC）。安全相关的一律没有看。
- 路径省去 `packages/backend/src/`；前端与 shared 的路径写全。

**裁定**（按用户上面的指示与 2026-12-04 的授权，可推翻）：R59～R66，见 proposal §5.6。收口小修、触发式演进、等用户的事项与不做的方向，现行清单在 plan §9；本文 §7 是落档时的快照。
发现 4、6 是违反既定合同的，按 plan §0 第 13 条登记在 plan §8；其中发现 6 牵涉 AC-11 的范围，处置留给用户，本会话不裁定。

**设计门**（2026-12-24，三个只读 subagent，只审功能）：事实一路逐条核过行号、计数与转述，都成立，另指出一段踩坑文档已过期；一致性与既有裁决两路提了 1 条阻断、十余条应修，都已折入——
最要紧的是：把 D10 的那一句移出必选范围超出了授权，改为等用户裁定；触发表里两行与 RFC-737 D3、RFC-733 design §1.2 相反，已删；对 RFC-341 的转述说过了头，已改。

**后续**（2026-12-24）：会话里把等用户的事项逐件列出之后，用户答复「都按你的建议做」。发现 6 的那一句移出本轮必选范围（plan §8 的登记）；其余各件的结果在 plan §9.3，本文 §7 仍是落档时的快照。

## 1. 结论

- **设计方向是对的。** 可计数的结构目标在基线上都成立。还不能置 Done，差的是 RFC-739、RFC-731、完整运行的证据与收口复核（§3）。
- **它让“在一个模块里把功能做深”变便宜了。** 对“给一个闭集新增一个取值”只做到一半：骨架有按种类穷尽的表，表外按字面量比较的分支漏改没有提醒。代码平台与人工门最弱（§4）。
- **不值得再开一个总纲。** 值得现在做的是几处小修；其余只在对应的功能立项时顺带做（§7）。

## 2. 设计本身

### 2.1 做对的

| 设计 | 今天怎样 | 证据 |
| --- | --- | --- |
| 模块化单体，18 个模块，跨模块只走 `public/` 或消费方自有的端口 | 跨模块的 701 条 import 全部落在对方的 `public/` 或 `composition/required-ports`；值依赖 19 对、无环；platform 取 modules 0 条 | 实测：自写的 import 解析，3,795 个文件、17,736 条仓内边 |
| 运行时合同：一次命令多次事务尝试、按丢失后果选提交后机制、状态归属范围 | 总纲里对以后的功能约束最强的部分；AC-16、AC-17 有逐分句的证据 | 直读 design §4.3、§10.4；review-2026-12-24 §3.1 |
| 会改自己：全量账本换成少量硬门，接口以代码为准 | 修订记录 R1～R58 | 直读 proposal §5 |
| 闭集用穷尽表 | 节点种类有九张按 `NodeKind` 穷尽的表（shared 4、前端 3、后端 2）；任务引擎、wrapper 策略、运行时驱动同样 | 实测：`git grep` 找 `Record<NodeKind,` 与映射类型；直读 `modules/task-execution/engine/task/taskEngineRegistry.ts`、`modules/runtime-management/infrastructure/drivers/index.ts` |

### 2.2 盲区

逐条见 §5。按对以后加功能的影响排：

1. 终局判据量的是违规数，不量“一次改动牵动多少处”（发现 1）。
2. 闭集的知识一部分在穷尽表里，一部分散在表外的字面量比较里（发现 2）。
3. 可以缺席的依赖，让漏接变成安静的空结果（发现 3）。
4. 依赖图把几样业务合同挤进了 platform（发现 5）；虚线边的图不与代码对拍（发现 4）；类型化的跨进程协议没有兑现（发现 6）。
5. 大函数是新特性的共同入口（发现 8）。这是总纲主动裁定的，不是遗漏。
6. 总纲只管后台。改库的固定成本、前端与接口合同都在范围之外，却是功能反复要付的两处成本（发现 10、11）。

## 3. 达成情况

| 层面 | 现状 | 证据 |
| --- | --- | --- |
| design §14 的 24 行 | 全部成立。`architecture/counts.json` 的 41 项里只有 3 项上限非零（7、107、1） | 子代理重跑了报告；依赖图的几行主会话另行实测；上限等于实测沿用 review-2026-12-24 §3.3 |
| 装配根只装配（design §3 的 bootstrap 一行） | 不成立：二十多处业务判断、十条 SQL、整套换库程序还在 `bootstrap/` | RFC-739 的 proposal §1；该 RFC In Progress |
| 用例归位（常驻规则 10，不设门） | 大体到位，不均匀。task-execution 的 infrastructure 里约 7%～10% 仍是用例或规则；intent 的会话规则在 3,118 行的持久化文件里 | 前者是子代理抽样（最大的 29 个文件加随机 24 个）；后者直读 `modules/intent/infrastructure/intentSqlPersistence.ts` |
| plan §8 | 6 行未勾 | 直读 |
| 完整运行的证据 | 不足。含 RFC-737、738 的后端全量、WebKit、发布升级夜跑都还没有 | review-2026-12-24 §3.2 |

主干最近四次推送（`114ceb308`、`53eb7064a`、`6e711b7f9`、`00a0aeb19`）的 CI 汇总都是红的。主会话查了其中三次的作业：
`114ceb308` 与 `00a0aeb19` 是 macOS 端到端被取消；`6e711b7f9`（run 51637201227）的 macOS 端到端通过，红在后端测试分片 1/4——`docs/audit-backlog.md` 已把它登记为 `rfc287-t13-deferred-prep` 的偶发红并写了改法。
环境性红格的 owner 仍等用户指定（R31）。

**投入**。RFC 索引里编号 374～739 的 366 个 RFC，标题带 RFC-294 的有 329 个（实测）。2026-10-16 以来 1,446 个提交里，按提交说明里的 RFC 号归类，约六成属于架构后继
（主会话 60%，反方 61%～64%，另一路子代理把索引标题不带 RFC-294 的后继也算上是 66%），功能与修复不到两成；全部提交里 581 个（40.2%）只改文档（实测）。

**回报**（子代理按提交历史统计）。按后端模块的改动行计，功能 RFC 归并成 13～17 个单元，其中 8 个有九成以上落在单一模块；每个功能碰到的治理类文件，中位数是 2.5～4 个。
跨度大的功能仍然铺到 7～9 个模块（RFC-616、626、701～703）。没有改造前的同口径数字，不能把这些都算作架构的功劳。

## 4. 九个扩展场景

文件数是估计。“没有提醒”指漏改之后能编译、现有测试也全绿。

| 场景 | 估计的改动面 | 漏了没有提醒的典型位置 |
| --- | --- | --- |
| 新节点种类 | 新增 9～12、修改 30～42 个文件 | 前端连线语义的三份手写名单（已经不一致，见发现 12）、模板字段清单、校验器分支 |
| 新 wrapper 种类；新任务引擎 | 各 35～45 个文件 | 引擎选择写了两份，缺省各不相同（发现 7）；wrapper 停驻后的复活只认 loop |
| 第三种运行时 | 新增 45～60、修改 50～65 | shared 的会话树解析、前端按 `isOpencode` 二分、几张表的枚举约束 |
| 第七类资源 | 自有聚合 45～55 个；由别的模块拥有、只向授权机制贡献约 10 个 | 资源包的“引用在哪个字段”在 5 个函数里各写一遍 |
| 新的人工门 | 手写 80～110 个，跨约 8 个模块 | 门种类的闭集手写多份；wrapper 里的门通过后不复活；卡死检测把合法的等待报成异常 |
| 新操作，同时给 HTTP、MCP、CLI 与实时通知 | 新增 4～7、修改 26～34 | 漏发通知、频道的逐帧判定默认丢弃新帧、前端的失效规则键可选 |
| 第三个代码平台 | 约 40 个生产文件，6 个模块 | 七十多处平台名的相等比较，没有一处带穷尽检查；其中 17 行在 task-execution 的 domain |
| 新部署形态；新存储引擎；新后台作业 | 存储最稳；作业约 5 个文件 | 部署清单的外围按“只有两种”写；维护作业的载荷分支 |
| 第 19 个模块 | 新增 25～30、修改 38～42，业务代码只占约 12 个 | 同一事实登记多遍；虚线边不与代码对拍（发现 4） |

两条共性：

- **骨架靠编译器，语义靠人。** 每个场景都有十来处由穷尽表逼着填；容易漏的是表外的判断。
- **最贵的常常是给枚举加一个取值。** 枚举列自动带数据库 CHECK，加值要走重建表这种结构边；epoch-2 的 29 次结构改动里没有走过，旧备份的行桥也不认：它今天折叠加表、加索引、改 owner 与加列四种边（直读 `platform/persistence/postgresqlMigrationSequence.ts` 的 `foldEpoch2RowEdge`；29 次改动的边种类是子代理两路数的）。

历史先例也说明漏改会发生：RFC-060 加 fanout 时，画布的两处只认 git 与 loop；RFC-111 加 Claude Code 后 11 天，才有人报会话无法回显；RFC-259 接 GitHub 后 11 天，才发现两处硬编码的平台名让能力配置不可用（子代理查的提交：`7a02ddfc0`、`bc7b24808`、`65680ea0d`）。

## 5. 发现

| 编号 | 说的是 | 实际是 | 证据 | 处置 |
| --- | --- | --- | --- | --- |
| 1 | design §13.6：在独立对账中选真实变更分析成本 | 历次对账没有做过。§14 的 24 行证明依赖方向、唯一性与没有旁路，回答不了“加功能贵不贵” | 直读十二份 dated review 的结论节（子代理通读） | R59 |
| 2 | design §5.2：kind 行为单表，执行器注册表以穷尽检查锁住 | 节点种类成立。表外还有三四百处对节点种类字面量的直接比较（子代理剔除同名词后约 370 处、97 个文件；主会话的粗匹配是 430 处），代码平台七十多处，人工门种类的闭集手写了至少五份 | 实测与直读：`modules/collaboration/domain/humanGateOperation.ts:11`、`modules/task-execution/domain/humanGateContinuation.ts:6` 与 `:156`、`modules/task-execution/engine/scope/frontierRules.ts:179`（按节点种类 `review` 写死复活证据） | R60 |
| 3 | RFC-737：没有给的零件不再悄悄少一块 | 只在装配文件里成立。端口里可选的可调用成员按文本数约 98 个（子代理）；`RunTaskOptions` 64 个成员里 62 个可选（实测），生产驱动用的已绑定形态把其中一部分收为必填（子代理） | `modules/task-execution/composition/taskEngineRuntimeOptions.ts`；review-2026-12-24 新发现 1 | R61 |
| 4 | design §3.1：虚线边是 provider 实现 consumer 自有端口的全集 | 图只与 `tests/architecture/rfc294Target.ts` 的常量对拍，不与代码对拍。代码里有 26 个模块对经 `application/adapters` 引用别的模块的 `composition/required-ports`；其中 development-automation 对 digital-employee、对 task-execution 两对不在常量里；常量里另有 6 对在代码中找不到这种 import | 实测（同一份 import 解析） | R62 |
| 5 | design §3.4：`platform/contracts` 不放业务 DTO；§12：新增业务类型不该改平台分支 | 三处不符。`platform/contracts/processFacts.ts` 770 行业务类型，是 RFC-616 design §3.2 写明的有意选择；`platform/events/committed/types.ts:3` 把生产者、家族与聚合种类写成闭集并进了表枚举——这是 RFC-341 design §4.1 的原样，它把事件 schema 归 producer（D2），同时把这三份名单写进了平台的通用 envelope；`platform/background/maintenanceService.ts:522` 按 19 个业务作业键分支 | 直读 | R63 |
| 6 | proposal C3、D10，design §9.5：跨进程协议类型化 | `platform/crewstation/workspaceProtocol.ts:83` 仍是 `operation: string` 加 `input: unknown`，镜像侧 `bootstrap/workspaceTaskImage.ts` 逐个比较操作名。plan S10 的范围写了“按 design §9.5 类型化”，退出门没有这一条，收口时也没有登记余项。RFC-739 会把镜像侧改成操作表，不改类型 | 直读；plan §3 S10 | R64；牵涉 AC-11，处置等用户 |
| 7 | design §5.2：三类任务引擎各自拥有任务级推进 | 注册表按引擎种类穷尽。在用的选择规则写了两份：运行时的 `resolveTaskEngineSelection` 缺省落到 dag，创建时的 `engineKind` 推导缺省落到 workgroup-turns。冻结的旧库转换代码里另有一份（`infrastructure/migration/task/subject.ts:35`） | 直读 `modules/task-execution/engine/task/taskEngineRegistry.ts:39`、`modules/task-execution/domain/taskCreation.ts:268` | plan §9.1 |
| 8 | proposal D23、design §5.6：不设行数阈值，`runNode` 触及时拆 | 几个大函数是新特性的共同入口：`runNode` 2,143 行，`validateWorkflowDef` 约 2,460 行，`composeDaemonApplication` 约 965 行。它们是否拖慢了真实改动，没有数据 | 直读 `modules/task-execution/application/taskAgentRun.ts:169`、`modules/resource-catalog/domain/workflowValidator.ts:564`、`bootstrap/daemonApplication.ts:363` | 不改裁定；plan §9.2 |
| 9 | design §1.3：依赖倒置以源码 import 为准 | import 图是 DAG。把“谁调用谁”还原出来（实线加反向的虚线），按常量算有 12 个模块在同一个环里，按代码算是 9 个。collaboration 与 task-execution 之间约 17～23 个合同、五十多个方法双向往来（子代理两路，数法不同） | 实测（环）；子代理（合同数） | 不动边界；plan §9.2 |
| 10 | design §11、§16：迁移编号与 schema admission 由平台统一 | 改库是功能反复支付的固定成本：30 个结构版本、210 个文件、约 193 MB，每版七份全库快照；一版只许一处改动（旧二进制靠逐版重推边来接纳新库）；RFC-602 占 10 版、RFC-633 占 6 版（子代理），RFC-633 的 design §2.4 写明因此只建六张表 | 实测与直读：`platform/persistence/schema/history/edgeDiff.ts:19`、`docs/dev-gotchas.md`；内嵌进二进制的那份已由 RFC-705 压到 14.6 MiB | R65 |
| 11 | proposal §7：不含前端 | 前端约 590 处接口调用手写路径（实测，单行匹配）；后端 408 处普通路由、138 处描述符路由、95 个描述符（实测），前端读不到描述符的 schema；`packages/frontend/src/styles.css` 31,080 行、`i18n/zh-CN.ts` 15,674 行 | 实测 | R65 |
| 12 | RFC-199 design：动态输入不因声明为空而误判 | 连接对话框对 script、code-host-call、call-workgroup 这三种目标恒判 unknown，提交不了；拖线可以。call-workflow 作目标时同样得 unknown，原因不同：它的输入是被调工作流声明的端口，判定时没有把被调工作流交进去；“在边上插入步骤”也要求 compatible（后两点是三路子代理读码得出的） | 直读 `packages/frontend/src/lib/workflow-connection-plan.ts:456`、`packages/shared/src/nodePorts.ts`、`packages/frontend/src/components/workflow-editor/ConnectionDialog.tsx`；没有在界面上点过 | `docs/audit-backlog.md`；plan §9.1 |
| 13 | shared 的可打包资源有七类 | 导入对话框的跳转与刷新只认六类，根是能力模板的包导入成功后“打开”没有动作。影响小：前端没有模板详情页 | 直读 `packages/frontend/src/components/ResourcePackageImportDialog.tsx:112`、`packages/shared/src/schemas/resourceAcl.ts:75`；没有在界面上点过 | `docs/audit-backlog.md`；plan §9.1 |
| 14 | RFC-310：历史事实保留只读 | development-automation 的旧 Mission 链处于排干期：`launch` 恒答 `legacy-mission-admission-retired`，但 adopt-mr 与“已关闭的合并请求被重开”仍会新建 Mission，后台唤醒仍在装配里 | 直读 `modules/digital-employee/infrastructure/writerCutoverPersistence.ts:24`、`modules/development-automation/application/missionOperationHandlers.ts:227` 与 `:659`、`application/commands/reopenMission.ts:105`；`docs/audit-backlog.md` 写明排干路径是有意保留的 | R65 |
| 15 | CLAUDE.md：session 启动先读 STATE.md 等七份 | 这七份合计约 9 MB，STATE.md 一份 4.35 MB | 实测 | plan §9.1（文档） |

## 6. 反方改掉了什么

草稿里的这些说法被驳回或收窄，上文已经是改过的：

- “漏改大多没有任何提醒”说过头了。节点种类、引擎、运行时驱动、资源类型都有穷尽表；该说的是表外的分支没有提醒。
- “旧 Mission 链没有用户”不成立：还有两个新建入口，RFC-714（2026-12-17）还给它补过持久唤醒。
- “D24 没有封住口”不准确。D24 固定的是判据，RFC-733～736 本在当时的必选范围里，RFC-737～739 来自判据不成立的发现。
- “概念耦合没有下降”无从证明：只有基线上的快照。端口文件数的增长与模块文件数大致同比。
- “改库是最重的固定成本”没有对照测量，改成“被功能反复支付”。
- 三个方向已有相反的裁决，不再建议：按 import 图选测试（RFC-627）、全部路由改成描述符（RFC-733 design §1.2）、万能的人工门服务（RFC-333 D1）。
- 两个方向已有归处，不重复立项：没有人传的可选成员（RFC-739 design §9）、加第三种运行时要看的位置（RFC-317 的 review-2026-12-23 §2.2）。
- 把模块拆成 workspace 包被判为得不偿失：越界已由现有门判到 0，却要动约 2.36 万条 `@/` 引用（源码 6,621、测试 16,993）与 2,332 个伸进模块内部的测试文件（实测）。

## 7. 建议（落档时的快照；现行清单在 plan §9）

**现在做**

1. 收口：完成 RFC-739，按 D24 执行，不追加必选项。虚线边与代码对齐算在收口核对里。
2. 小修：发现 7、12、13，以及几处一个文件能改完的穷尽化（运行时材料构建器、维护作业载荷、前端失效规则键）。
3. 文档减负：STATE.md 的已完成段落归档；`docs/code-map.md` 补“新增一种 X 先看哪里”。

**有触发再做**：新节点或 wrapper 种类、第四种任务引擎、第三个代码平台、第三种运行时、新的人工门、第三个事件生产者、新的可观测单元、任务镜像的新操作、新维护作业、改到带可选依赖的文件、改 `runNode` 的功能、给枚举加值。各自的第一步与既有裁决见 plan §9.2。

**等用户**：旧 Mission 链的排干截止；三项延后能力（fanout 的 errors 端口、fanout 内链、loop 跨轮反馈）排不排期；前端与接口合同要不要立目标架构；改库要不要立“一版多处改动”；D10 的“跨进程协议类型化”一句是收口之前做，还是移出本轮必选范围（建议移出，这一件挡收口）。

**不做**：workspace 包、事件持久层登记制、统一的模块大描述符、按行数立项拆文件、几个模块一起立子域、按 import 图选测试、全部路由改描述符、万能人工门服务。

## 8. 三件套随之改了什么

- **proposal**：§2.3 现状；§5.6 修订记录 R59～R66；§6 增 C17、C18；§7 非目标补三条；§9 增 D25、D26；D10、AC-1、AC-11 各加一句指向 plan §8 的注记。目标 context 集、DAG 与验收标准的原文没有改动。
- **design**：§3.1、§9.5、§12 各记一段现状偏差；§5.6 补注；§13.5 增一步；§14 补一句；新增 §17 扩展点与触发式演进。§3.1 的图、IA 矩阵行、§3 与 §3.4 的表没有改动。
- **plan**：§0 第 14 条；§3 S10 登记；§4.6 收口一条补两项；§5 的表加行；§8 登记两处违反既定合同的发现；新增 §9。
- **其他**：`docs/audit-backlog.md` 记两处界面缺陷；`docs/code-map.md` 加一行；`docs/dev-gotchas.md` 订正一句过期的话（行桥已能折叠加列）；`STATE.md` 与 RFC 索引同步。

## 9. 没有查到的地方

- 没有运行任何测试、构建或页面。发现 12、13 是读码的结论。
- §4 的文件数是静态追踪的估计；新结构下还没有真加过节点种类、运行时或代码平台，没有先例可以校准。
- “子代理”标注的数字没有复算，其中功能单元的归并口径两路不同（13 与 17 个）。
- 发现 9 的合同数、发现 3 的可选成员数是文本计数。
- 发现 8：大函数是否拖慢真实改动，没有数据。
- 生产库里还有没有未结束的 Mission，没有查。
- CI 只查了最近四次推送里三次的作业；`53eb7064a` 那一次没有逐个作业看，沿用 review-2026-12-24 §3.2 的说法。
- 安全相关的一律没有看。
