# RFC-294 实施路径：从散点 services 到分层 bounded contexts

> **2026-12-25 当前入口 · Done**。[§8](#8-全计划完成判据) 的必选项全部满足：逐条证据在[验收记录](./acceptance-ac1-ac14-2026-12-25.md)，复核在[收口对账](./review-2026-12-25.md)。以后的工作归 [§9](#9-收口之后的演进)，不再排进 §5。
> 已关闭的后继与证据见 [§1.2](#12-已关闭后继索引)，当时的次序见 [§5](#5-依赖顺序)，怎样取证见 [§7](#7-验证栈)。2026-12-13 的修订改写了 D11，新增 D21～D24、C14～C16、AC-15～AC-18。
> 进度只在 §1.2 与 §5 两处更新（review-2026-12-22 R57）；文首、§1.1、§1.3 只写结论并指向它们。收口之后的清单在 §9，做完一项在那里就地标注（2026-12-24）。
>
> **2026-12-22 独立对账**（[review-2026-12-22](./review-2026-12-22.md)，第 20 个后继 RFC-730 收口时到期）：S20、P1 的切换丢写、W9-E、S21、W9-C2、W5 记 Done 的复核成立，W4-E5 剩第二步；design §14 的 23 行里 22 行达标。
> 采纳 R48～R58：§0 第 9～11 条，§3 S20，§4.1 E8，§4.3，§4.6，§5，§6，§7.1，§8；下一次不晚于 2027-01-05。
>
> **2026-12-24 扩展性评估后的刷新**（[评估记录](./review-2026-12-24-extensibility.md)）：应用户要求评估了设计、达成情况与扩展性，并按用户「按你的建议刷新」改了三件套。不追加波次，§8 的固定范围与各条 AC 的原文不变，不计作独立对账。
> 采纳 R59～R66：§0 第 6、14 条，§3 S10 登记，§4.6 收口补两项，§5 加行，§8 登记两处违反既定合同的发现（虚线边与代码不一致；D10 的“跨进程协议类型化”一句未兑现，等用户裁定），新增 [§9](#9-收口之后的演进)。
> 同日用户看过逐件列出的事项后答复「都按你的建议做」：D10 的那一句移出本轮必选范围（§8 的登记），RFC-731 的八条全按建议、转 In Progress，其余各件的结果见 §9.3。
> 2026-12-25：W4-E5 第二步（RFC-731）、RFC-739 与 W9-D 的收口先后完成（§1.2），第三次收口之前的独立对账见 [review-2026-12-25](./review-2026-12-25.md)；整体迁移置 Done。

<details>
<summary>历次修订与对账（截至 2026-12-16）</summary>

> **2026-10-16 刷新**：本 RFC 按用户要求作为长期架构重构总纲维护，整体迁移仍为 In Progress。
> 本次全面审视见 [review-2026-10-16](./review-2026-10-16.md)；下一批后继见 §3。刷新前的完整实施记录（N1～N25 执行队列、
> 各波任务清单、历次 SHA 与 hosted 证据、账本重分桶记录）见 `archive-20261016-plan.md`。当前指标见 dated review 或按需报告；命令见 [status.md](./status.md)。
> **2026-10-30 进度对账**：S1、S2a、S2b、S2c 前两步与 RFC-395 关闭后的剩余范围见 [review-2026-10-30](./review-2026-10-30.md)；§1.1、§1.2、§3、§4、§8 已按其更新。
> **2026-10-31 W7 余项核销**：逐条核对记录见 [w7-closure-2026-10-31](./w7-closure-2026-10-31.md)；§1.1、§4.5、§8 已按其更新。
> **2026-10-31 S5 第一步**：[RFC-399](../RFC-399-context-dag-platform-one-way/proposal.md) 达成 S5 三条退出门规则；S5 范围余下三项由 [RFC-400](../RFC-400-collaboration-task-participants-actor/proposal.md) 承担；§1.2、§3 S5、§8 已更新。
> **2026-10-31 S5 Done**：[RFC-400](../RFC-400-collaboration-task-participants-actor/proposal.md) 完成 S5 余下三项（collaboration → task-execution 内部文件对 17 → 0、`services/humanGateComposition.ts` 删除、模块 public 合同去 legacy `Actor`）；§1.2、§3 S5、§8 已更新。
> **2026-11-03 S2 Done**：[RFC-433](../RFC-433-explicit-presence-selections/proposal.md)（Done）完成 S2c 余项第 1 项第四步——部署选择项 62 项全部由两个 profile 显式给出（51 必填 + 11 必填可空、无可选），装配层不再按「有没有给」分叉；S2 退出门核对见 §3 S2，§1.1、§1.2、§4.6、§8 已更新。
>
> **2026-11-02 S7 Done**：[RFC-401](../RFC-401-single-resource-write-stack/proposal.md)（Done）完成 S7——六类资源各一个写入参与者、三入口错误收敛、AtomicApply 持久 claim / lease、技能 / fusion / restore 接入、旧技能 operation 生命周期与零调用 legacy 写函数删除；退出门核对见 §3 S7，§1.1、§1.2、§8 已更新。
>
> **2026-11-09 独立对账**：按用户要求独立调研并修订总纲，证据见 [review-2026-11-09](./review-2026-11-09.md)。结构阶段（S1～S8）完成；
> 新增实质阶段后继 S9～S13（§3）、阶段划分（§1.3）、W9-D 余项的成批方式（§4.7）与三条纪律（§0 第 8～10 条）；§5、§6、§8 相应更新。
>
> **2026-12-04 独立对账**：距上一次对账 25 天、超过期限 11 天，其间关闭 141 个后继；按用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」
> 由没有实施被抽查后继的会话执行，证据见 [review-2026-12-04](./review-2026-12-04.md)。S10、S11、S13 保持关闭；S9、S12 以“余项转 S14”关闭；
> W4-E9、E10 核销；新增后继 S14（认证 / 凭据 / 能力一族）、S15（存量用例归位）、S16（事务内外发事件的精确门）、S17（跨 context 表访问清偿）；W9-C 的退出门写成结构规则；
> §1.2 补登 53 个后继；§0 第 10 条修订、新增第 11 条；§1.1、§1.3、§4、§5、§6、§8 相应更新。
>
> **2026-12-06 独立对账**：距上一次对账关闭 22 个后继（RFC-638～659；第 20 个 RFC-657 收口时即已到期），由只读 subagent 起草、主会话逐条复核，证据见
> [review-2026-12-06](./review-2026-12-06.md)。S14、S16 的退出门成立；S17 前六批逐批一致；design §14 的 23 行 22 行达标，未达的是跨 context 表访问（137 → 61）。
> 新增 S18（platform 去业务词汇与广播器实例化）、S19（治理补洞第二轮，只改测试）；S17 按 R22 修订；§4.6 补 W9-D 终态；§5 的顺序改为 RFC-660 之后先做 W9-C；
> §0 第 10 条按 R24 改计数方式；§1.2 加对账分隔行。
>
> **2026-12-09 独立对账**：12-06 分隔行之后关闭 20 个后继（RFC-660～679；第 20 个 RFC-679 收口即到期、随即执行，期间没有立新的 Draft），由只读 subagent 起草、
> 主会话逐条复核，证据见 [review-2026-12-09](./review-2026-12-09.md)。S18、S19 与 W9-C 的退出门成立（W9-C 记 Done，余项立 W9-C2）；S17 第 7～12 批与收门逐批一致，
> 表访问 61 → 6；design §14 的 23 行 21 行达标，未达的是跨 context 表访问与模块级可变单例（RFC-673 扩大口径后待迁 32，归 S20）。新增 S17 第十三批（W4-E8 名下的 4 条）、
> S21（platform 去业务词汇第二轮）与 W9-C2；§0 新增第 12 条（退出门改写就地登记）；§1.1、§1.2、§1.3、§3、§4.1、§4.6、§5、§6、§8 相应更新。
>
> **2026-12-16 独立对账**（[review-2026-12-16](./review-2026-12-16.md)，第 20 个后继 RFC-710 收口时到期）：S17 Done 复核成立；S15 记 Done，恢复与维护一族裁定为效应恢复协议（R39）；
> S20 余 RFC-711，宣告 Done 以补口径后的普查为准（R40）。采纳 R39～R47：§0 第 9、13 条，§3 S15 / S20，§5 P1，§6，§7.1，§8；下一次不晚于 2026-12-30。

</details>

- 目标架构状态：Approved（沿革见 proposal §5，当前决策见 §9）。本文刷新不授权任何未立项的后继。
- 迁移状态：**Done（2026-12-25）**。已关闭的波次见 §1.1，已关闭的后继见 §1.2。W8 仍是另行批准的可选能力；以后的演进见 §9。
- 规划单位：已关闭波次（保留结论）+ 立即整改后继 S1～S8（已全部关闭）+ 实质阶段后继 S9～S13（2026-11-09 新增，已全部关闭）
  + S14～S17（2026-12-04 新增；S14、S16 已于 2026-12-05 完成）+ S18、S19（2026-12-06 新增，已完成）+ S20（2026-12-09，RFC-673 新立）、S21 与 W9-C2（2026-12-09 对账新增）
  + 其余波次（W4-E5 第二步与 W9-D 于 2026-12-25 完成；W8 可选、没有立项）。

## 0. 批准边界与实施纪律

1. 批准 RFC-294 只表示批准目标架构与路线；每个后继都须按 CLAUDE.md 先落三件套并获用户批准。
2. RFC-287 已交付的行为是受保护基线；RFC-288 / 289 保持 CLOSED，旧 plan 不得执行。
3. 任何涉及 schema、行为、错误码、恢复或能力面的批次，按范围拆独立 RFC 并列能力影响。
4. 同一冲突面同时只允许一个在制高冲突批（装配根、`nodeRunMint` / freshness、迁移目录、架构生成器）；共享 `main` 上按路径精确
   暂存与提交，不建分支、不用 stash / worktree。
5. 目录迁移逐域进行：旧路径只留一跳无状态 facade，consumer 归零后删除。
6. proposal §6 的立即生效约束 C1～C18 对所有新代码生效（C10～C13 自 2026-11-09 起，C14～C16 自 2026-12-13 起按触及范围执行，C17、C18 自 2026-12-24 起，不设门）；在制 RFC 收口前对账，偏离项逐条呈用户确认。
7. 开发、测试与验证纪律服从 CLAUDE.md 文首硬规则：先完成后继的全部实现与用例，再集中验证；CI 以 GitHub Actions 为准。集中验证与 CI 对齐
   （后端全量、`--randomize`；按 `git ls-files` 取语料的用例在共享 main 标明实际覆盖范围，确切提交以托管 CI 为准，不建临时副本）；门检视之后补的用例或修复，至少复跑
   `tests/architecture/` 与扫测试树的守卫（review-2026-12-09 R30）。
   （2026-12-13 就地改写 R30，2026-12-16 对账 F56 补记：原文“按 `git ls-files` 取语料的用例在已提交的临时副本里跑” → 今文“在共享 main 标明实际覆盖范围，确切提交以托管
   CI 为准，不建临时副本”；理由：CLAUDE.md 禁用开发用 worktree 与临时副本，确切提交的证据由托管 CI 在干净检出上给出。）
8. （2026-11-09）搬迁类余项按 owner 族成批立 RFC，一个 RFC 可以含多步；不再一文件一 RFC（proposal D17，§4.7）。进度以结构规则
   与 design §14 的不变量报告，不以文件数或 `R1` 条数为主口径。
9. （2026-11-09）后继以结构锁证明退出门时，在其 plan 与本文的记录里写明锁覆盖的是全仓还是指定模块；收口时把所触及的减速带
   上限收紧到实测值（proposal C12、C13）。（2026-12-16）非 RFC-294 后继的改动抬高了下限类计数的实测值（例如 RFC-653 的事务回调数）时，由下一个触及该门的
   后继或 dated review 收紧；dated review 在其 §5 列出落后的阈值（review-2026-12-16 F50、R41）。（2026-12-22）这类下限只防扫描空转，落后不掩盖任何债务：
   由每次 dated review 收紧，两次之间落后不算违反本条（review-2026-12-22 F65、R55）。
10. （2026-11-09；2026-12-04 修订）距上一次 dated review 满 14 天或其后已关闭 20 个后继（以先到者为准），做一次独立对账（design §13.5）。
    任何会话开工新的后继前先看这两个条件；到期时由没有实施被抽查后继的会话自行执行，不等用户指派。实施者本人不能执行时，可以派生
    只读 subagent：它在独立上下文里拿到源码与问题，不拿作者的结论；主会话逐条复核其结论后落档（proposal D17 修订）。下一次不晚于
    2027-01-08（2026-12-25 的收口对账之后 14 天）；计数以 §1.2 最近一条对账分隔行之后关闭的后继为准，立新后继的 Draft 前先数一遍（review-2026-12-06 R24）。
    （2026-12-24）每次对账与收口都先把全部上限量一遍，`counts.json` 的上限与实测相等才算收紧过：低于上限不会红（RFC-484），`80204d51b` 之前有几条就这样松了几个后继。
11. （2026-12-04）后继收口时在 §1.2 追加一行，写明锁与覆盖范围；只写在后继自己的三件套与 `STATE.md` 不算（review-2026-12-04 F20）。
    §1.2 与后继的状态行记实现提交的 exact SHA，修复提交另列；Done 之后发现的问题与修复补进同一行（review-2026-12-09 R30）。
    （2026-12-22）同一行写明余项落在本文的哪一行，没有就写“无”；落地后第一次后端全量夜跑与 macOS 夜跑的结论，由下一个收口的后继补进这一行（review-2026-12-22 F59、F61、R49、R51）。
12. （2026-12-09）后继改写本文某节的退出门时，在该节就地写“原文 → 新文、理由、RFC”；dated review 逐条复核（review-2026-12-09 F40、R29）。
13. （2026-12-16）设计门、实现门或对账发现的、违反既定合同的问题（例如提供方切换后丢写），收口时在本文的对应节写下 owner；`docs/audit-backlog.md` 只作证据
    （review-2026-12-16 F52、R43：12-04 F22、12-06 F28、12-09 F41 之后第四次同形）。
14. （2026-12-24）评估类的发现（不违反既定合同的复杂度、扩展性与范围之外的问题）逐条给归处：§9.1 收口小修、§9.2 触发式演进、§9.3 等用户、§9.4 不做，产品缺陷进 `docs/audit-backlog.md`。
    它们不追加必选波次，也不进 §8（proposal D25；[2026-12-24 评估](./review-2026-12-24-extensibility.md)，R66）。违反既定合同的发现仍按第 13 条处理、在对应节写下 owner；这次有两处，登记在 §8。

## 1. 当前基线与量化口径

当前指标以最近一次 dated review 或 `bun run architecture:report --source-ref <rev>` 的按需报告为准；
[status.md](./status.md) 只保留生成说明。RFC-376 阶段 B 起不再提交全量库存或 provenance 投影。

**architecture-significance filter**：只在 production context owner、public / required 合同、schema / 单写、装配根、
跨 context 边或 worker / lifecycle owner 发生变化时按需审视架构报告；普通提交不要求运行生成器。纯测试 / e2e / fixture、文档、
视觉原语和边角功能只更新质量与行为证据，不给任何波次计 credit。

**退出门的口径（D9、D24）**：结构规则检查值级依赖无环、platform 单向和工厂图唯一等事实。
运行时合同按 §7 验证实例共享范围、回滚隔离、投递与恢复。两类证据分别记录。RFC-376 阶段 B 后结构规则由硬门与文件内精确清单执行；
`counts.json` 允许 measured <= max，抬高 max 须同一提交写明原因，不设增长许可与下一笔退役。

### 1.1 逐波判定（2026-10-16；2026-10-30 对账更新）

| 区域    | 判定                                                            | 已落 / 剩余                                                                                                                                                                                                                                                                                                             |
| ------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-A～E | Done                                                            | RFC-342（memory scope move）、RFC-343（Intent apply 恢复）、RFC-333（人工门原子性）、RFC-328（持久 ownership）；RFC-287 Done、RFC-288/289 CLOSED                                                                                                                                                                        |
| W0-R    | 治理基线 Done；**模型修订**                                     | N1 账本与守卫已落；按 D9 改为硬结构门 + 按需报告，由 S4 实施                                                                                                                                                                                                                                                            |
| W1      | 行为基线保持                                                    | RFC-287 的 assembly 与 G4～G7 行为；assembly 物理归位随 S6 完成（RFC-402，2026-11-02 S6 Done）                                                                                                                                                                                                                          |
| W2      | Done（协调器、三路引擎注册、14 类节点注册、WrapperRuntime）     | 引擎与执行器层已由 S6 成为真实层，composition 只剩装配（RFC-402～424，2026-11-02 S6 Done）                                                                                                                                                                                                                              |
| W3      | Done（RFC-341）                                                 | 无                                                                                                                                                                                                                                                                                                                      |
| W4      | A/B/C/D/E0/E1/E2/E3/E4a/E4b/E6/E7 Done；E9/E10 Done（2026-12-04 核销）；E5 第一步 Done（RFC-730）；E8 Done（兼容岛的物理并入，RFC-732，2026-12-23）；E5 第二步 Done（持久、可取消的导读记录，RFC-731，2026-12-25） | 见 §4.1；B/D 的原计数已归零，退出门改为入站适配器不再深引 legacy 与模块内部。2026-10-30：`routes/` 仍有 29 个文件 import `services/`、11 个深引模块内部（与 10-16 相同）；E9 的 Event observer 已进生命周期程序。2026-11-03（RFC-434～438 后）：23 个 import `services/`、2 个深引模块内部；2026-11-04（RFC-439 后）：23 个 import `services/`、0 个深引模块内部；2026-11-04（RFC-440 后）：18 个 import `services/`；RFC-441 后 15 个，`mcp/` 清零；RFC-442～444 后 9 个；RFC-445、RFC-446 后 6 个；RFC-447 后 5 个；RFC-448 后 4 个；RFC-450 后 2 个；RFC-451 后 1 个；RFC-452 后仍 1 个（`tasks` 余 workspace-insight 7 处）；RFC-453 后 0 个——B / D 退出门达成（`routes/`、`mcp/`、`ws/` 都不 import `services/`、不深引模块内部）；2026-11-12 RFC-486（`b69dfabe8`）：W4-E1 余下的 `infrastructure/taskRouteLaunchOperations.ts` 按内容分层归 application，E1 关闭（`services/task.ts` 已由 RFC-478 退役）；2026-11-25～26 E8 的端口必填收完（RFC-597～614 中的 W4-E8 各步），兼容岛的物理并入开放；**2026-12-04 对账**：E9、E10 按源码核销（[review-2026-12-04](./review-2026-12-04.md) §4），当时余 E5 与 E8 的物理并入；此后见 §1.2、§5 |
| W5      | Done（2026-12-20，RFC-724～729；余项见 §4.3）                     | RFC-308/310/321/363 已落 source-control 纵切；`util/git` 环族与 7 条 KNOWN（RFC-370 `166e918bd` 改变环形状时已删一条）由 S8（[RFC-377](../RFC-377-util-git-leaf/proposal.md)）处理；repo / cache / worktree owner 余项见 §4.3。2026-10-30：指向 source-control 的跨 context 内部文件对 5 个，`util/git.ts` 仍在 `util/`；2026-11-25 RFC-585、586、591～593：节点隔离一族、合并冲突解决与 `util/git` 整份归 source-control，`util/git` 收口；**2026-12-04 对账**：`services/repoCredentials.ts` 转 S14，余下“绝对路径不穿 public 合同”与 opaque 引用（§4.3）；**2026-12-09 对账**：越 DAG offered 边仍是 W5 的一条（`source-control/application/ports/workspaceMaintenance.ts -> task-execution`），public 合同里的绝对路径不变，当时未开工；2026-12-18～20 由 RFC-724～729 完成（§1.2、§4.3） |
| W6      | Done（2026-11-02，S7）                                         | RFC-395 T10 合成唯一状态机 `platform/atomic-apply`；RFC-401 合一资源写入栈（六类资源各一个写入参与者）、三入口错误收敛、持久 claim / lease，技能 / fusion / restore 接入，旧技能 operation 生命周期删除 |
| W7      | Done（2026-10-31 核销）                                         | S1：每任务单调 `seq`（RFC-374，S1b 并入 RFC-395 D4）；身份轴由 RFC-395 交付，逐条核对见 [w7-closure-2026-10-31](./w7-closure-2026-10-31.md)                                                                                                                                                                             |
| W8      | 可选、延后                                                      | 仅 W7 后新号 RFC 获批才进入                                                                                                                                                                                                                                                                                             |
| W9 | A/B 由 S2 关闭（2026-11-03 S2 Done）；C、C2、E Done（C 2026-12-09 对账，C2 与 E 2026-12-18）；D Done（2026-12-25） | S2 承接 W9-A/B（唯一模块工厂图与生命周期程序）；W9-C/E/D 见 §4.6；2026-11-05 RFC-454（W9-D 第一步）：`services/` 的一跳转出 36 → 6、`services/` 153 → 123；2026-11-06 RFC-455（W9-D 第二步）：资源包一族 16 个文件归 resource-catalog、`services/` 123 → 107；2026-11-06 RFC-456（W9-D 第三步）：单一 owner 的 14 个文件按层归位、`services/` 107 → 93；2026-11-06 RFC-457（W9-D 第四步）：平台机制 9 个文件归 `platform`、`services/` 93 → 84；2026-11-06 RFC-458（W9-D 第五步）：信封解析器归 shared、`services/` 84 → 82；2026-11-06 RFC-459（W9-D 第六步）：owner 作用域名与代理启动保留归 resource-catalog、`services/` 82 → 79；2026-11-06 RFC-460（W9-D 第七步）：调用目标选择与运行期引用解析归 shared 的 `ref/`、信封 nonce 归 `platform/contracts`、`services/` 79 → 77；2026-11-06 RFC-461（W9-D 第八步）：application 层的 WS 推送改经端口、`R2` 17 → 11；2026-11-07 RFC-462（W9-D 第九步）：运行时观测词汇归 runtime-management、`R2` 11 → 7；2026-11-07 RFC-463（W9-D 第十步）：启动核验与清单观测的判定归 shared、空运行参数归 runtime-management、`R2` 7 → 3、`services/` 77 → 75；2026-11-07 RFC-464（W9-D 第十一步）：无实时捕获按缺席处理、intent 自持轮次事件 sink 合同、`R2` 3 → 1；2026-11-07 RFC-465（W9-D 第十二步）：会话捕获的持久化端口与请求合同归 runtime-management、`R2` 1 → 0、`R1` 99 → 96；2026-11-07 RFC-466（W9-D 第十三步）：退役 resourceAcl 与 workgroups 兼容 facade、`R1` 96 → 86、`services/` 75 → 73；2026-11-07 RFC-467（W9-D 第十四步）：注入预言一族迁入用例树、`R1` 86 → 79、`services/` 73 → 68、不可达生产文件 24 → 18；2026-11-07 RFC-468（W9-D 第十五步）：拆分 nodeRunMint、`R1` 79 → 71、`services/` 68 → 67、跨 context 内部文件对 47 → 46；2026-11-07 RFC-469（W9-D 第十六步）：退役三个薄转出、`R1` 71 → 66、`services/` 67 → 64；2026-11-08 RFC-470（W9-D 第十七步）：退役最后两个薄转出与 taskLaunchGate、`R1` 66 → 64、`services/` 64 → 61、跨 context 内部文件对 46 → 43；2026-11-08 RFC-471（W9-D 第十八步）：开发交付的代码托管桥归 integration、`R1` 64 → 57、`services/` 61 → 60；2026-11-08 RFC-472（W9-D 第十九步）：退役 identity-access 的兼容转出 `auth/session`、`R1` 57 → 53；2026-11-08 RFC-473（W9-D 第二十步）：执行结果投影与资源会话归 task-execution、`R1` 53 → 49、`services/` 60 → 57；2026-11-08 RFC-474（W9-D 第二十一步）：入口适配器经 bootstrap 装配、`R1` 49 → 38；2026-11-09 RFC-475（W9-D 第二十二步）：自动提交推送按 owner 拆开（git 发布归 source-control、提交行记账归 task-execution）、`R1` 38 → 34、`services/` 57 → 55；2026-11-10 §4.7 的 task-execution 一族关闭（RFC-477、RFC-478，第二十四、二十五步；其间 RFC-476 第二十三步）：`R1` 34 → 18、`services/` 55 → 47；2026-11-13 §4.7 的运行时驱动一族关闭（RFC-487～RFC-489、RFC-491、RFC-492，运行时驱动一族第一至五步）：`R1` 18 → 0、`services/` 47 → 6；2026-11-24～26 `util/` 清空（RFC-571～575、617、619）、`routes/` 十二批归模块 inbound（RFC-576～583、587～590）、`auth/` 两步（RFC-620、621）；**2026-12-04 对账**：`services/` 余 1、legacy 横向文件 42 个，全部属认证一族、转 S14；W9-C、W9-E 未开工（W9-C 退出门见 §4.6）；**2026-12-09 对账**：W9-C 由 RFC-662、663 达成退出门四条、记 Done，余项立 W9-C2；当时 W9-E 未开工、W9-D 的终态（12-06 R26）待定义；2026-12-18 W9-E（RFC-715～718）与 W9-C2（RFC-721～723）完成；2026-12-23～25 W9-D 由 RFC-733～739 与收口完成（§4.6） |

### 1.2 已关闭后继索引

第四列点名的守卫与用例是那个后继收口时的样子。其后按计划退役、并入一般规则或换成行为用例的不逐行回改（主要是 RFC-735、RFC-737 与 RFC-739）；今天由谁看着，以 `architecture/guard-manifest.json` 为准。

| 波次                             | 后继                                                                                                          | 范围                                                                                                                                                   | 结构锁 / 覆盖范围 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --- |
| P0-D                             | [RFC-328](../RFC-328-durable-task-execution-ownership-fence/proposal.md)                                      | 持久 owner / intent / effect / fence 与 exact-token registry                                                                                           | `rfc328-architecture-guards`（任务执行持久写入的权威分类账本闭合、跨 context import = 28 条桥接债账本、10 个 effect 边界保留 act + observer）：全 src（≥801）+ 指定文件；负对照 ✓ |
| W2-A                             | [RFC-331](../RFC-331-task-execution-topology-cut/proposal.md)                                                 | task↔scheduler 拓扑与 task SCC 族                                                                                                                      | `rfc331-task-execution-topology`（生产代码不取测试拓扑 helper，全 src；6 个指定 legacy 文件不深引 task-execution；唯一 `drive({…})` 请求形）：负对照 ✓；未登记 guard-manifest，task ↔ scheduler 两条规则指向已删文件 |
| W2-B                             | [RFC-332](../RFC-332-task-engine-decomposition/proposal.md)                                                   | 唯一协调器、仓库准备第 0 步、三路引擎                                                                                                                  | `rfc332-task-engine-contracts`（drive 合同与端口不带 DbClient / AbortController 等形状、协调器工厂唯一装配）：指定 10 + 5 个文件、无负对照；全 src 由 `rfc386-drive-factory`（唯一协调器构造与装配点，≥2000，负对照 ✓）接替 |
| P0-C                             | [RFC-333](../RFC-333-human-gate-atomic-park-and-continuation/proposal.md)                                     | 人工门原子停驻与持久续跑                                                                                                                               | `rfc333-human-gate-source-locks`（三条人工门路由各调一个领域命令、零 `resumeTask`；prepare → 一次 park → 提交后 finalize 的次序；四个 provider 孪生不在）：指定 20 个文件（含前端 3）+ 5 个继任文件；无 fixture 负对照（一处对真实文件的内联变异） |
| W2-C                             | [RFC-334](../RFC-334-node-executor-registry/proposal.md)                                                      | 14 类节点执行器注册表                                                                                                                                  | `rfc334-node-executor-boundary`（engine 不取 `services/` / `composition/`、不带 DB 句柄与调度器形状，20 个执行器 / 内核文件在场）：`task-execution/engine/**` 递归（≥40）+ 12 个指定文件，负对照 ✓；值级 `rfc334-node-kind-inventory`（14 类节点三处键集相等） |
| W2-D                             | [RFC-339](../RFC-339-wrapper-runtime-cutover/proposal.md)                                                     | WrapperRuntime 与 Loop / Git / Fanout 策略                                                                                                             | `rfc339-wrapper-runtime-cutover`（五个组合器的调用文件集精确账本、task-execution 内 `.nodeIds` 直读只在 `executionScope.ts`、wrapper engine / domain 不带调度器与 DB 形状）：全 src（不含 `migration/`）+ 约 40 个指定文件，无语料下限与源码负对照、未登记 guard-manifest；全 src 由 `rfc413-wrapper-workspace-merge-recovery`（≥2000，负对照 ✓）接替 |
| W3                               | [RFC-341](../RFC-341-lifecycle-committed-events-collaboration-commands/proposal.md)                           | 生命周期已提交事件与协作命令                                                                                                                           | `rfc341-collaboration-source-locks`（六个请求面不直接广播 / 不直唤续跑、提交屏障先于已提交事件发布、维护目录无 humanGateRecovery）：指定约 34 个文件，无扫描、下限与负对照；全 src 只有 `wakeHumanGateContinuation` 由 `rfc386-drive-factory` 的退役名单兜底 |
| P0-A                             | [RFC-342](../RFC-342-memory-scope-move-correctness/proposal.md)                                               | memory scope move 事务正确性                                                                                                                           | 无专属结构锁（行为用例 `rfc342-memory-scope-move`、`routes-memories-patch` 等）；`memoryScopeMoveEvents` 的表归属由通用的 `rfc317-table-ownership`（跨 context 表引用 = 精确账本，全 src ≥701，负对照 ✓）覆盖 |
| P0-B                             | [RFC-343](../RFC-343-intent-apply-recovery-correctness/proposal.md)                                           | Intent apply 恢复正确性                                                                                                                                | 无专属结构锁（行为用例 `rfc343-intent-apply-correctness`）；后来的 `rfc395-a6-atomic-apply`（Intent 场景经 `createAtomicApply(`、不写生命周期态；指定文件，负对照 ✓）部分接替 |
| W4-A                             | [RFC-344](../RFC-344-operation-catalog-transport-cutover/proposal.md)                                         | OperationCatalog 与 transport                                                                                                                          | `rfc344-operation-catalog` 的「single inbound root」一组（MCP 与 API 文档只经 operation catalog、不回调 HTTP、无路由字面量；53 个 MCP 工具各一个绑定）：指定 24 个文件 + 2 个不在；无扫描与源码负对照、未登记 guard-manifest |
| W4-C                             | [RFC-345](../RFC-345-resource-catalog-contract-cutover/proposal.md)                                           | Resource Catalog 与 ResourcePackage 合同                                                                                                               | `rfc345-resource-catalog-contracts`（public 只 6 个入口且不取 db / services / drizzle / hono / fs、application 不取 infrastructure、类型级合同键集由 `tsc` 检查）+ `rfc345-resource-acl-facade-retirement`（兼容转出账本：在用边为空、24 个退役 facade 零消费）：全 src AST；无语料下限与 fixture 负对照、未登记 guard-manifest |
| W4-E7                            | [RFC-346](../RFC-346-system-operations-adapter-cutover/proposal.md)                                           | System Operations 管理编排                                                                                                                             | `rfc346-system-operations-contracts`（domain / public / application 不取 fs / hono / db / services / routes、public 恰 5 个文件、两个协调端口的 importer 精确集合）+ `rfc346-system-operations-cli`：三层递归（62 个文件，无下限）+ importer 规则全 src（负对照 ✓）+ 8 个指定文件；未登记 guard-manifest |
| W4-E0                            | [RFC-347](../RFC-347-identity-access-authority-presence-cutover/proposal.md)                                  | identity-access authority / presence                                                                                                                   | `rfc347-identity-access-runtime` 的「exact production source locks」（`composeIdentityAccess(` / `createIdentityAccessRuntime(`、IA composition 的 importer、准入与继承入口各自的精确文件清单；`buildCurrentActor(` 等不在；`ws/**` 不取 IA composition）：全 src 子串扫描（去注释，无语料下限）+ 5 个指定文件，无负对照、未登记 guard-manifest；分层规则由 `rfc294-review-module-layer-rules` 与 G7 全仓覆盖 |
| W4-E2                            | [RFC-352](../RFC-352-memory-context-cutover/proposal.md)                                                      | memory context                                                                                                                                         | `rfc352-memory-candidate-visibility`（路由不手写 candidate 收窄、只用 memory public 的单一谓词、不取 `services/resourceAcl`）：1 个指定文件，无负对照；已删 facade 的路径没有专门的锁，由 G3 / G4 的精确基线与 `legacy-*` 减速带兜底 |
| W4-E3                            | [RFC-353](../RFC-353-knowledge-evolution-context-cutover/proposal.md)                                         | knowledge-evolution context                                                                                                                            | `rfc353-fusion-inbound` 等 4 个文件的源码段（`routes/fusions.ts` 不在、KE 入站不内联可见性判定、fusion 仓储不直写 skills / memories、复合前置条件只在 RC 的 `skillMutationParticipant.ts`）：10 个指定文件 + 1 个不在，正则匹配、无负对照；全仓由 G2（RC → memory / KE 不在目标 DAG）与 G3 / G4 精确基线接替 |
| W4-E4a                           | [RFC-355](../RFC-355-intent-context-cutover/proposal.md)                                                      | intent context                                                                                                                                         | `rfc355-intent-session-events-port`（intent 里只有 `intentSessionWsProjector.ts` 触及 `@/ws/`）+ `rfc355-intent-provider-parity`（35 个 `intent-*` 错误码的精确集合、对 resource-catalog 内部的深引账本）：`modules/intent/**`（91 个文件，下限 >30）+ 8 / 4 / 2 个指定文件，无合成负对照；登记 guard-manifest 的只有行为类的 `rfc355-intent-session-event-callsites`；5 条 intent → RC 内部对由 `cross-context-internal-file-pairs` 精确锁住 |
| W4-E4b                           | [RFC-360](../RFC-360-runtime-management-context-cutover/proposal.md)                                          | runtime-management                                                                                                                                     | 无以 RFC-360 命名的锁；`rfc349-runtime-registry-provider` 里的 RFC-360 用例（8 个退役路径不在、RM registry composition 不取 RC composition、TE `nodeRunRuntime.ts` 不取 RM composition）：8 个不在的路径 + 约 10 个指定文件，无负对照、未登记 guard-manifest；全仓由 G2 与 G3 / G4 精确基线（进入 RM 的 19 条内部对登记为债）接替 |
| W4-E9（EC provider）             | [RFC-361](../RFC-361-execution-contract-provider-cutover/proposal.md)                                         | Execution Contract provider                                                                                                                            | `rfc361-execution-contract-providers` 末条（`taskExecutionAdapter.ts` 不在；EC `composition.ts` 不带 DbClient / appHome / 两个适配器工厂 / `??`）：3 个指定文件 + 1 个不在，无负对照；「无反向值边」由 `rfc399-context-dag-platform`（全 src ≥2000，合成负对照）全仓兜住 |
| W4-E1（合同准备）                | [RFC-362](../RFC-362-task-source-control-launch-contracts/proposal.md)                                        | Task / SC 启动合同                                                                                                                                     | 无专属结构锁（`rfc362-launch-contracts` 是真 provider 行为用例与一个 codec 单测）；三个端口类型的能力形状（私有 brand、readonly、只由 owner 工厂构造）由 `rfc294-architecture-preflight` 的 AST 扫描（`modules/**` + platform + shared，≥120，精确债单，合成变异负对照）覆盖 |
| W4-E1 / W5（纵切）               | [RFC-363](../RFC-363-task-source-control-launch-cutover/proposal.md)                                          | Task / SC 启动与工作区生产切换                                                                                                                         | `rfc363-launch-application` 末条（`services/task.ts` 的继任文件不导出 `materializeSpace` 等、`taskRouteWorkspaceParticipant.ts` 不取 `@/services/task` 与 SC composition）：6 个指定文件，无负对照；延后准备在 effect 观察者下调用两种准备由 `rfc328-architecture-guards` 的 act 现场表（有负对照）锁，唯一 node_runs 插入点由 `rfc359-w6-node-run-insert-lineage-completeness`（全 src ≥500，负对照 ✓）锁；AC-5（根装配的 4 个 SC 缝）无源码锁 |
| W4-E6                            | [RFC-364](../RFC-364-mcp-runtime-diagnostics-cutover/proposal.md)                                             | MCP runtime diagnostics                                                                                                                                | `rfc364-diagnostics-bindings`（AST：`mcpDiagnostics(` 恰一次且属性精确、7 个 `registerRoute` 不含 `runExclusive` / `loadVisibleMcp`、两个旧服务文件不在）+ `rfc364-diagnostics-policy`（诊断 application 不取 fs / path / child_process / `@/config` / `@/db`）+ `rfc201-mcp-operation-source-ratchet`（7 处 `coordinator.runExclusive`）：11 + 2 + 5 个指定文件，无负对照；全仓重叠 G6 `application-direct-effect-files` 与 `direct-setinterval-sites` |
| W4-E9（Event target）            | [RFC-365](../RFC-365-event-automation-target-providers/proposal.md)                                           | Event target providers                                                                                                                                 | 无以 RFC-365 命名的锁；`rfc310-digital-employee-os-architecture` 里随 RFC-365 加入的断言（integration 的 webhook 派发端口无 `dispatchEventTarget`、EC required-ports 声明两类自动化工作启动端口、TE / DE 适配器含 provider 工厂）：4 个指定文件，该文件登记了 guard-manifest 但负对照只测 import 匹配器；`.forEventAutomation(` 由 `rfc347` 钉为全仓一处；全仓由 G2 接替 |
| W4-E9（Reaction）                | [RFC-368](../RFC-368-reaction-execution-cutover/proposal.md)                                                  | Reaction 执行切换                                                                                                                                      | `rfc368-reaction-execution-adapter` / `rfc368-implementation-gate` / `rfc368-reaction-settlement` 的源码段（启动内核用预分配的 task id、DE 执行的三个 TE 文件不按轮去重、`resource-reaped` 取消原因贯通）：4 + 5 + 1 个指定文件，无负对照；AC-6（DE ↔ TE 不互 import）由 G2 与 G3 / G4 基线全仓兜住，AC-1 无锁 |
| （W7 前置）                      | [RFC-369](../RFC-369-node-run-supersession-derived/proposal.md)                                               | supersession 推导与唯一铸造的语义改善；不抵扣 W7 身份                                                                                                  | `rfc369-workgroup-internal-error`（AC-5，1 个文件）+ RFC-369 改写的两份 RFC-144 锁：`rfc144-stale-replay-regression`（铸行程序不写 `nodeRuns` / `mergeState`、各只一处读与插入，1 个文件）与 `rfc144-merge-state-blind-write-inventory`（`merge_state` 写入只在 `nodeRunWriteProtocol.ts`，全 src + 合成负对照）+ `rfc287-t8`；均未登记 guard-manifest；全仓唯一插入点另由 W6 清单锁 |
| S3                               | [RFC-375](../RFC-375-backend-dead-code-sweep/proposal.md)                                                     | 后端死代码清扫（66 个生产文件）                                                                                                                        | 无以 RFC-375 命名的用例；由 RFC-376 G14 `unreachable-production-files`（`rfc376-structural-guards`：从 `scripts/build-binary.ts` 的 7 个入口按全部 import 形式与 worker URL 求不可达的生产文件，精确集合 18 个、各带 RFC-375 §4 或后继理由）锁住：全 src（含 `.mjs`，≥1500），负对照 ✓（清单两向变异 + 各 import 形式的合成死文件） |
| S4（W0-R 模型修订）              | [RFC-376](../RFC-376-architecture-hard-gates/proposal.md)                                                     | 硬结构门 + 按需报告 + counts.json；全量账本与投影提交退役                                                                                              | `rfc376-structural-guards`（9 个门与提交的例外清单双向相等；`counts.json` 每项实测 = `max`，低于也红〔RFC-479 起〕；`architecture/` 只留 8 个文件）+ `rfc376-report`（同一提交两次报告逐字节相同、CLI 不写投影）+ `rfc294-design-parity`：全 src TS + JS（≥1500）+ shared / frontend / system-mocks src；负对照 ✓ |
| S8（W5 一部分）                  | [RFC-377](../RFC-377-util-git-leaf/proposal.md)                                                               | util/git 叶子化；KNOWN_VIOLATIONS 7 → 0                                                                                                                | `rfc377-util-git-leaf-lock`（`util/git.ts` 只取 shared、`@/util/*` 与相对文件；`KNOWN_VIOLATIONS` 无环与上行项）：1 个指定文件 + depcheck 常量，负对照 ✓；全仓由 CI 的 `depcheck`（`no-util-to-upper` / `no-circular`）与减速带三项 SCC = 0 兜住 |
| S1（W7-A）                       | [RFC-374](../RFC-374-node-run-sequence/proposal.md)                                                           | NodeRun 每任务单调 `seq`；S1b 并入 RFC-395 D4                                                                                                          | `rfc374-node-run-order-guard`（`nodeRuns.id` 不作排序 / 比较键，除非 `seq` 在先；5 个文件的精确例外）：backend + shared + frontend src 一个类型检查程序（≥2500），负对照 ✓；S1b 由 `rfc395-d4-mint-order-boundary`（≥3000）锁 |
| S2a                              | [RFC-379](../RFC-379-daemon-lifecycle-program/proposal.md)                                                    | 唯一生命周期程序与 G12                                                                                                                                 | `rfc379-daemon-lifecycle-guard`（四个 `DAEMON_*` 清单只在生命周期程序声明、`composeDaemonLifecycle(` 全仓恰一处、入口根不带工厂清单）：L2 / L3 全 src（≥2000）+ L1 指定 9 个入口根，负对照 ✓；G12 provider 对等只有行为用例 |
| S2b                              | [RFC-380](../RFC-380-daemon-module-bundles/proposal.md)～[RFC-392](../RFC-392-unified-test-entry/proposal.md) | 每模块每进程构造一次、中立应用图 / 会话图、统一测试入口（逐个见 §3 S2）                                                                                | 8 个守卫：`rfc380`（12 个 bundle 各在 `composeDaemonApplication` 里构造一次）、`rfc385`、`rfc386`（唯一协调器构造 / 装配，全 src）、`rfc388`、`rfc389`（唯一被动 Worker 图）、`rfc390`、`rfc391`（唯一应用 / 会话图对，全 src）、`rfc392`（唯一测试入口）；均有负对照；rfc380 的「一次」、rfc385、rfc390、rfc392 只读指定文件；381～384、387 无自己的锁 |
| S2c 第一步                       | [RFC-393](../RFC-393-cli-bootstrap-separation/proposal.md)                                                    | `cli/` 与 `bootstrap/` 分离                                                                                                                            | `rfc393-cli-bootstrap-separation`（`cli/` 与 `bootstrap/` 互不 import、`server.ts` 不取两者；26 个迁移文件旧路径不在）：全 src（≥2000）+ 26 对指定路径；负对照 ✓（15 种 import 写法 × 两向） |
| S2c 第二步                       | [RFC-394](../RFC-394-typed-deployment-profile/proposal.md)                                                    | 类型化部署 profile                                                                                                                                     | `rfc394-deployment-profile`（8 个退役名不在、`DeploymentSelections` 唯一声明、键表 `satisfies`、选择项只展开一次）：退役名与三个接口声明全 src（≥2000），其余 8 个指定文件；34 处真实文件变异 + 编译检查；全仓伴随门 `deployment-mode-branch-sites` |
| S2c 余项                         | [RFC-425](../RFC-425-execution-authority-without-deployment-literal/proposal.md)～RFC-433                     | 执行权去部署字面量、定时备份来源、入口根瘦身、部署选择项全部显式（无可选）                                                                             | `rfc425` / `rfc426` / `rfc427` / `rfc428` / `rfc431`（执行权端口无 mode、定时备份经 system-operations、入口根只取 `cli/` 与 `bootstrap/`、11 个退役选择项不在、62 个部署选择项全部显式且无可选）：各载全 src（≥2000）但多数只读 2～6 个指定文件（431 另读 `bootstrap/*.ts` 并报缺文件），负对照 ✓；全仓门 `deployment-mode-branch-sites`（max=1，13 + 13 个 fixture） |
| S1b、S5 两步、S7 状态机、W7 身份 | [RFC-395](../RFC-395-database-target-schema-rebuild/proposal.md)                                              | 数据库目标模型与一次迁移；不代表 RFC-294 全部退出                                                                                                      | 29 个登记守卫 + `rfc317-table-ownership` 的 A7 段，按主题：schema / 注册表 / 中立持久化 5、一次性迁移隔离 6、NodeRun seq / 身份 / 运行选择 3、任务端口与仓储 4、跨 context 表闭包 3、内容 / 引用 / 澄清 3、AtomicApply 1、测试树与删除卫生 4；15 个扫语料（backend src ≥1000，d4 ≥3000，跨模块表引用 = 121 条账本），14 个读指定文件，26 个有负对照 |
| S5 第一步                        | [RFC-399](../RFC-399-context-dag-platform-one-way/proposal.md)                                                | context 值级 DAG（SCC 2 → 0、越界值级对 9 → 0）、`platform` → `modules` 19 → 0、删除 drizzle 再导出桶                                                  | `rfc399-context-dag-platform`（无 context 值级 SCC、无越 DAG 值对、无 platform → modules 边，8 个迁移路径无转出）+ 全仓门 `context-value-sccs` / `context-value-pairs-off-dag` / `platform-to-modules-file-pairs`（max=0）与 `export-star-barrels`：全 src（≥2000，只看直接边；经 `services/` 的绕行只在合成负对照里），负对照 ✓ |
| S5 第二步                        | [RFC-400](../RFC-400-collaboration-task-participants-actor/proposal.md)                                       | collaboration → task-execution 内部文件对 17 → 0（改经 TE 自有 tx 参与者）、删除 `services/humanGateComposition.ts`、模块 public 合同去 legacy `Actor` | `rfc400-collaboration-task-participants`（collaboration → task-execution 内部文件对 = 0、public 导出签名不带 `Actor`、11 个 owner 工厂不经 TE public 漏出）+ `rfc400-top-level-await-guard`：全 src（≥2000）与全部模块 public 文件（≥500 个导出），负对照 ✓；另有全仓门 `cross-context-internal-file-pairs` 的精确基线 |
| S7（W6） | [RFC-401](../RFC-401-single-resource-write-stack/proposal.md) | 唯一资源写入栈与三入口错误收敛、AtomicApply 持久 claim / lease、技能 / fusion / restore 接入、旧技能 operation 生命周期与零调用 legacy 写函数删除 | `rfc401-resource-write-participants`（六类资源各一个写入参与者，只有它与 5 个技能恢复文件取写入程序或直写行，7 个退役码不在）：全 src（≥2000，只认顶层具名 import）+ 20 个场景函数，负对照 ✓；另有 `rfc395-a6-atomic-apply`（指定文件）与 `rfc317-table-ownership`（`atomicApplyClaims` 唯一 owner）；lease 与错误收敛只有行为用例；2026-12-25 补：资源目录的 26 张表里十五张的写点按类型逐处登记，其余十一张写明为什么不在（`architecture/rfc629-shared-program-guards`），换名、下标、经函数参数都认得 |
| S11 | [RFC-479](../RFC-479-governance-gap-fill/proposal.md) | 减速带上限收紧到实测（当时另把低于上限也判红，由 RFC-484 撤回）、public 合同两项计数、composition 控制流临时入带、本表增覆盖范围列 | `rfc376-structural-guards`（`counts.json` 42 项实测 = `max`；高于上限红，RFC-484 起低于上限只报不红；全 src TS + JS ≥1500 + shared / frontend / system-mocks src）+ `rfc479-governance-gap-fill`（composition 控制流的 fixture 变异与 F13 逐行对账、public 合同两项的 fixture 变异；全 src ≥2000）+ `rfc376-report`（两项 public 合同计数与报告章节逐条相同，提交的源码）；负对照 ✓ |
| S9 第一步 | [RFC-480](../RFC-480-te-collaboration-public-unconsumed-sweep/proposal.md) | task-execution 与 collaboration 的未消费 public 符号清零（撤出 218 个名字、49 个声明按内容挪进模块内部）、task-execution `public/operations` 退役、未消费符号按 context 分项入带 | `rfc480-te-collaboration-public-lock`（`public/operations.ts` 不在、零 import；218 个撤出名逐个不在原 public 文件的导出与运行时命名空间，每个 public 文件带正对照；挪走的声明在新位置导出；三处模块外使用取新位置；报告类型遍历的 fixture 回归）：全 src（≥1500）+ 用例 + backend 与仓根脚本，负对照 ✓；全仓门 `unconsumed-public-symbols-<context>` 19 项（两个模块 max=0）与 `public-surface-deviations`（max=77），`rfc376-report` 逐 context 断言分项与报告章节相等；capability owner 的私有登记由 preflight fixture 锁住 |
| S9 第二步 | [RFC-481](../RFC-481-te-owned-human-gate-ports/proposal.md) | 人工门三组端口类型（`PreparedHumanGateRef`、`CollaborationRuntimeMechanics`、`TaskDagCollaborationOperations`）改由 task-execution 声明并从 `public/types` 交出，路由依赖删去转手的协作上下文，两个帧函数的回调参数收成闭合接口，collaboration 的删除工厂改由 composition 交给 bootstrap | `rfc481-te-human-gate-port-boundary`（task-execution 全部生产文件指向 collaboration 的引用精确等于 required-SPI 一条，静态 / re-export / type / 动态 import / require 都认；端口在新位置声明与交出、collaboration 不再声明与交出；两个帧函数无函数类型参数；删除工厂来源与路由依赖无 `collaboration` 字段）：task-execution 全部生产文件（≥500）+ collaboration（≥150），负对照 ✓；全仓门 `off-dag-offered-file-context-pairs`（max=47）与 `public-surface-deviations`（max=74），逐条清单在 `OFF_DAG_OFFERED_EDGE_DEBT`、`rfc376-structural-guards` 的 committed baselines 与 `PUBLIC_SURFACE_DEBT` |
| S9 第三步 | [RFC-482](../RFC-482-te-participant-bindings-small-families/proposal.md) | collaboration 取 task-execution 的三个事务参与者、clarify 指令持久化、任务主题查询与 run selection 读取改经 RFC-400 的装配期绑定，task-execution 的 public 撤出六个符号、只交接口（run selection 收成闭合接口），空操作 `reselectRunInTx` 删除，引擎直接读自己的 clarify 指令表、collaboration 的指令转发文件删除 | `rfc482-te-participant-bindings-boundary`（task-execution 的 public 文件不导出六个名字，值与类型、转出与运行时命名空间都认；collaboration 的生产文件不从 task-execution 的任何入口取它们；绑定的五个工厂成员与 bootstrap 的来源；`reselectRunInTx` 与指令转发文件不在；`CollaborationRuntimeMechanics` 无 `getNodeClarifyDirective`、引擎端口接持久化包；`TaskRunSelectionReads` 只有方法签名；双引擎的指令读取行为用例）：task-execution 的 public 文件 + collaboration 全部生产文件（≥150）+ bootstrap 的绑定，负对照 ✓；全仓门 `public-surface-deviations`（max=68），逐条清单在 `PUBLIC_SURFACE_DEBT` |
| S11 修正 | [RFC-484](../RFC-484-count-gate-not-above-max/proposal.md) | 减速带判据回到 design §13.4 的「不高于上限即过」：`checkCounts` 撤回 RFC-479 的低于即红，低于上限只列入 `decreases`（带应收紧到的值），上限 = 实测仍由后继收口时收紧（C13） | `rfc376-structural-guards`（`checkCounts` 单元用例：等于与低于上限通过、低于的列入 `decreases`，高于上限、未知 / 缺失 id、非法数值、`reason` 不符报错；counts 用例在全 src 语料上实测 `counts.json` 的每一项）：全 src TS + JS ≥1500 + shared / frontend / system-mocks src，负对照 ✓ |
| S9 第四步 | [RFC-485](../RFC-485-te-row-query-bindings/proposal.md) | collaboration 与 memory 取 task-execution 的三个行形状查询工厂改经装配期注入：collaboration 经 RFC-400 的装配期绑定取工厂（调用点照旧传原来的句柄），memory 的装配输入收 bootstrap 在根 db 上建好的两个只读端口，开门参与者的 node-run 读取由 task-execution 按事务交入；task-execution 的 public 撤出三个工厂与只经它们可达的全量接口名，只交出闭合读取接口 | `rfc485-te-row-query-bindings-boundary`（task-execution 的 public 文件不导出三个工厂与 `NodeRunQueries`、`NodeOutputQueries`、`NodeOutputContent`，转出与本地声明、值与类型都认，带正对照；collaboration 与 memory 的生产文件不从 task-execution 的任何入口取三个工厂，命名 import、别名、相对路径、命名空间成员与 re-export 都认；绑定的三个成员与 bootstrap 的来源、memory 装配输入的两个端口；`TaskNodeRunReads`、`TaskNodeOutputReads` 只有方法签名、方法集合逐个钉住；开门参与者按事务收 `nodeRuns`；双引擎的经绑定读取行为用例）：task-execution 的 public 文件 + collaboration 与 memory 全部生产文件（≥150）+ bootstrap 的绑定与 memory 模块装配，负对照 ✓；全仓门 `public-surface-deviations`（max=65），逐条清单在 `PUBLIC_SURFACE_DEBT` |
| S9 第五步 | [RFC-483](../RFC-483-human-gate-badge-read-model/proposal.md) | 评审与澄清徽标的联合投影归 collaboration 的徽标读模型：`nodeRunStatusCondition`、`taskGateOpenCondition`、`taskGateVisibleCondition` 撤出 task-execution 的 public，改经 RFC-400 的装配期绑定交给读模型；查看者判定（看全部任务 / 按任务成员）与两个徽标用例迁入 collaboration 的 application，读模型端口只收 DTO；两条计数仍各发一条语句（RFC-359 AC-11）；task-execution ↔ collaboration 这一对收口 | `rfc483-human-gate-badge-read-model-boundary`（task-execution 的 public 文件不导出三个片段，带正对照；collaboration 的生产文件不从 task-execution 取它们，两条计数经绑定调用，带负对照；绑定的三个成员与 bootstrap 的来源；读模型端口只有 DTO 签名、方法集合钉住；两个路由操作经 application 的徽标用例；查看者判定与双引擎的经用例计数行为用例）：task-execution 的 public 文件 + collaboration 全部生产文件（≥150）+ bootstrap 的绑定与 application 的徽标端口，负对照 ✓；全仓门 `public-surface-deviations`（max=57），逐条清单在 `PUBLIC_SURFACE_DEBT` |
| S9 第六步 | [RFC-550](../RFC-550-public-unconsumed-sweep-ten-contexts/proposal.md) | 十个 context（system-operations、digital-employee、resource-catalog、integration、development-automation、code-capability、event-center、memory、execution-contract、runtime-management）的未消费 public 符号清零：转出删掉、只有本模块或用例在用的声明按内容挪进模块内部（端口进 `application/ports`，描述工厂与 zod 合同进 application，修复动作进 domain）、谁都不用的删除，三轮连锁后 public 少 118 个名字、三个撤空的 public 文件删除；十个 context 的减速带上限 → 0、public 类型偏差 54 → 53 | `rfc550-public-unconsumed-sweep-lock`（撤空的文件不在且全仓零 import；逐名清单不再导出、值不在运行时命名空间，每个 public 文件一个正对照；挪入的声明在新位置且不在 public；删去的声明全仓无定义；修复表不取 application；十个 context 的上限为 0；带负对照） |
| S9 第七步 | [RFC-551](../RFC-551-public-unconsumed-sweep-identity-source-control/proposal.md) | identity-access 与 source-control 的未消费 public 符号清零：架构报告的类型形状遍历纳入类的非 private / protected 构造参数属性（两个错误类的 `kind` 类型原被误报），其余转出删掉、只有本模块在用的声明按内容挪进模块内部（端口进 `application/ports`，用户操作描述工厂进 application，凭据选择结果进 domain），四轮连锁后 public 少 31 个名字、identity-access `public/events.ts` 删除；全仓未消费 public 符号为 0、全部减速带上限为 0（S9 第 3 项完成） | `rfc551-public-unconsumed-sweep-lock`（撤空的文件不在且全仓零 import；逐名清单不再导出、值不在运行时命名空间；挪入的声明在新位置且不在 public；domain 不取 application；用户操作合同只以 type-only 取 application；判据纳入构造参数属性的 fixture 与负对照；全部上限为 0） |
| S9 第八步 | [RFC-552](../RFC-552-public-operations-exemption-narrowing/proposal.md) | public/operations 的类型检查豁免收窄到操作描述工厂（design §3.2）：检测器只放行操作合同类型与调用平台构造器的描述工厂，其余导出照常检查；knowledge-evolution 的运维函数改由 composition 交给 bootstrap（连带 14 个只经它们签名可达的类型撤出 public，按使用方落在 application / domain），`OwnerIdentityQueries` 移到 identity-access `public/queries`；收窄后显形的七条旧债入账并写明后继，public 类型偏差 53 → 59 | `rfc552-public-operations-exemption-lock`（全部 `public/operations` 的导出逐名分类入账；判据三条规则的正反 fixture；运维函数与连锁类型的新位置、旧入口不在且 bootstrap 改取 composition；`OwnerIdentityQueries` 的入口） |
| S9 第九步 | [RFC-553](../RFC-553-knowledge-evolution-task-initiator-port/proposal.md) | knowledge-evolution 不再取 task-execution 的内部：启动人类型经 task-execution 的 `public/types`，融合路由的启动人投影改为 consumer 自有端口、由 bootstrap 用 task-execution composition 交出的同一个投影绑定；跨 context 内部文件对 17 → 15、模块分层违规 1 → 0 | `rfc553-knowledge-evolution-task-initiator-port-boundary`（knowledge-evolution 取 task-execution 只经 `public/*`，带负对照；类型与端口的位置、bootstrap 的绑定与投影的行为） |
| S9 余项 | [RFC-554](../RFC-554-small-structural-gates/proposal.md) | 两个小结构门：删去 runtime-management 注册表文件末尾两条没有读者的通配转出（`export-star-barrels` 1 → 0），integration 的仓库端点发现 HTTP 适配器挪进 `infrastructure/codeHost/`（`application-direct-effect-files` 2 → 1） | `rfc554-small-structural-gates-boundary`（注册表文件与全部模块没有通配转出，带负对照；端点发现在 infrastructure、组合根从新位置转出） |
| S9 第十步 | [RFC-555](../RFC-555-mission-continuation-required-port/proposal.md) | development-automation 的 Mission 续接经 integration 的 `composition/required-ports.ts` 与指定 adapter `application/adapters/integration-adapter.ts` 实现（逻辑原样挪入，infrastructure 只做绑定），目标 DAG 与 design Mermaid 同批登记虚线 required 边；跨 context 内部文件对 15 → 14 | `rfc555-mission-continuation-required-port-boundary`（只有指定 adapter 按类型取 integration 的 required-ports，带负对照；端口、adapter 与装配；DAG 的边；内存存储复核续接行为） |
| S9 第十一步 | [RFC-556](../RFC-556-provider-ports-through-designated-adapters/proposal.md) | 四个 provider 实现改经指定 adapter 取 consumer 的端口（task-catalog 的目录源两处、integration 的 webhook 参与者、runtime-management 的用量读取），目标 DAG 与 design Mermaid 同批登记两条虚线边；跨 context 内部文件对 14 → 10，`rfc328` 的 provider-bridge 债务销去三条 | `rfc556-provider-ports-designated-adapter-boundary`（task-execution 与 resource-catalog 取这几个 consumer 非 public 文件的只有指定 adapter 且只按类型，带负对照；端口与 adapter；DAG 的边） |
| S9 第十二步 | [RFC-557](../RFC-557-task-execution-launch-and-deletion-wiring/proposal.md) | 工作组启动资源面原样迁入 resource-catalog（端口经 task-execution 的 required-ports、resource-catalog 新增指定 adapter），本地删除选择收参、standalone bootstrap 交 source-control 的 git 参与者；跨 context 内部文件对 10 → 7，`rfc328` 的 provider-bridge 债务清空 | `rfc557-task-execution-launch-deletion-wiring-boundary`（task-execution 取 resource-catalog / source-control 非 public 文件的只有指定 adapter，带负对照；资源面位置与装配；删除选择收参） |
| S9 第十三步 | [RFC-558](../RFC-558-webhook-ingress-event-center-port/proposal.md) | integration 的 webhook 入站与投递重放改用自己声明的事件中心窄端口（只取 event-center 的 exact public），bootstrap 照旧交事件中心模块；跨 context 内部文件对 7 → 6 | `rfc558-webhook-ingress-event-center-port-boundary`（integration 取 event-center 非 public 文件的只剩指定 adapter，带负对照；端口与入站装配；事件中心模块满足端口的编译期断言） |
| S9 第十四步 | [RFC-559](../RFC-559-memory-consumer-owned-ports/proposal.md) | task-execution 声明自有的 `TaskMemoryInjectionPort` 与蒸馏端口、collaboration 声明自有的蒸馏端口，九个文件不再取 memory 的 public，bootstrap 照旧交 memory 的对象；`ScopeBudget` 撤出 memory 的 public；DAG 外 offered 边 44 → 35 | `rfc559-memory-consumer-owned-ports-boundary`（两个 context 全部源码不取 memory，带负对照；三个端口只取 shared；memory 对象满足端口的编译期断言；撤出） |
| S9 第十五步 | [RFC-560](../RFC-560-fusion-engine-task-port/proposal.md) | knowledge-evolution 的 fusion 引擎任务端口挪进 `application/ports`、经新增的 required-ports 交给 task-execution 的指定 adapter；失去消费方的 fusion 值类型撤出 public（`public/types.ts` 删除）；目标 DAG 与 design Mermaid 同批登记虚线边；DAG 外 offered 边 35 → 33 | `rfc560-fusion-engine-task-port-boundary`（task-execution 取 knowledge-evolution 的只剩指定 adapter，带负对照；端口位置与交出面；值类型在 domain；DAG 的边） |
| S9 第十六步 | [RFC-561](../RFC-561-aggregate-read-source-ports/proposal.md) | 两个跨 context 的聚合读用自己的端口点名来源：system-operations 的首页总览声明五个来源端口、intent 的平台清单声明两个来源端口，bootstrap 照旧交各 owner 的同一个对象；失去模块外读者的 8 个 public 类型撤回各自模块（integration 的 `public/queries.ts` 删除）；DAG 外 offered 边 33 → 26 | `rfc561-aggregate-read-source-ports-boundary`（system-operations 全部源码取别的业务 context 的只剩 `composition.ts` 的备份准备参与者、intent 全部源码不取 development-automation 与 digital-employee，带负对照；两份端口的依赖面；七处结构绑定的编译期断言；撤出） |
| S9 第十七步 | [RFC-562](../RFC-562-hosted-publication-journal-platform/proposal.md) | 托管对象发布日志（合同与实现）原样迁入 platform/content，五个 owner context 的 14 个文件改取平台合同，system-operations 的恢复归一改调日志的闭合释放操作；恢复归一参与者改为 system-operations 的 required 端口（task-execution 经指定 adapter 取类型、经装配根交出实现），目标 DAG 与 design Mermaid 同批登记虚线边；DAG 外 offered 边 26 → 11，表归属债 120 → 117，public 类型偏差 59 → 56 | `rfc562-hosted-publication-journal-platform-boundary`（system-operations 以外全部模块取它的只剩 task-execution 的 adapter，带负对照；日志的位置与依赖面；参与者的声明与取法；恢复归一不直接碰发布表；DAG 的边）与 `rfc562-restore-publication-release`（闭合释放操作的行为，两种数据库） |
| S9 第十八步 | [RFC-563](../RFC-563-content-reference-own-shapes/proposal.md) | source-control 与 resource-catalog 用自己的形状声明任务代理的内容引用与资源材料（resource-catalog 的端口文件声明内容引用、技能材料与插件材料，source-control 的工作区内容只声明自己读写的两个形状），四个文件不再取 runtime-management；DAG 外 offered 边 11 → 7，public 类型偏差仍是 56（一条按新的归属登记） | `rfc563-content-reference-own-shapes-boundary`（两个 context 全部源码取 runtime-management 的边，带负对照；形状各归各家；七条编译期断言） |
| S9 第十九步 | [RFC-564](../RFC-564-system-agent-run-vocabulary/proposal.md) | resource-catalog 的托管 MCP 诊断端口用本模块的形状声明诊断意图、运行参数与用量快照，托管诊断读的托管能力也是本模块的形状；memory 的蒸馏端口从 task-execution 的系统代理运行合同上取词汇；DAG 外 offered 边 7 → 4，此后按名字取 runtime-management 的只有目标 DAG 上的消费方与 resource-catalog 的指定 adapter | `rfc564-system-agent-run-vocabulary-boundary`（runtime-management 以外全部模块取它的边，带负对照；三处形状；十条编译期断言） |
| S9 第二十步 | [RFC-565](../RFC-565-bound-owner-reads/proposal.md) | task-execution 与 source-control 的七个收裸句柄的读撤出 public（任务知识 / 触发读工厂、节点事件正文并入 `TaskKnowledgeQueries.distillationEvents`、片段 `nonTerminalTaskExists`；仓库身份函数、片段 `repositoryExistsExpression`、托管工作区归属读），bootstrap 从两个装配根取实现、在根句柄上建好交给 memory、integration 与托管恢复选择；public 类型偏差 56 → 45，public 面 1000 → 993 | `rfc565-bound-owner-reads-boundary`（两个 owner 的 public 不导出、装配根交出；全部模块的源码不从别的 context 取，带负对照；读来自入参；构造不碰句柄；十条编译期断言），`rfc395-a7-owner-queries` 与 `rfc359-w4-b4c-adapters` 补行为断言 |
| S9 第二十一步 | [RFC-566](../RFC-566-development-purpose-selection-bootstrap/proposal.md) | 四个研发用途选择接口声明到 bootstrap 的 `developmentPurposeRoot.ts`（它们把 integration 的适配绑定与 development-automation 的暂存、文档写入拼在一起，只有 bootstrap 读）；development-automation 的装配文件与交付 provider 用本模块的 `SelectedPipelineEvidenceRunnerPort`，integration 的 public 撤出 `SelectedPipelineEvidenceExecution`；DAG 外 offered 边 4 → 2（余下两条属暂不动的能力 / 凭据类合同） | `rfc566-development-purpose-selection-bootstrap-boundary`（development-automation 全部源码取 integration 的边，带负对照；四个接口只声明一处；交付 provider 的三处 `pipeline` 逐行钉住；九条编译期断言） |
| S9 第二十二步 | [RFC-567](../RFC-567-workflow-name-fragment-binding/proposal.md) | SQL 片段 `workflowNameExpression` 撤出 resource-catalog 的 public，由它的装配根交出；task-execution 的五处读模型（任务列表页三条管线与搜索快路径、任务列表路由的行、生命周期 WS 投影、交给 collaboration 的徽标条件）从入参拿到它、照旧拼进自己的任务行语句，徽标条件改由 `bindTaskGateOpenCondition` 造出；S9 退出门点名的四个 SQL 片段至此都不从任何 `public/*` 导出；public 类型偏差 45 → 42 | `rfc567-workflow-name-fragment-binding-boundary`（全部模块的 public 文件不导出片段、全部模块的源码不从 resource-catalog 取它，带正、负对照；五处读模型与 bootstrap 的交接逐行钉住；七条编译期断言），列表页三个对拍用例与 `rfc395-a7-owner-queries` 的徽标条件断言 |
| S9 第二十三步 | [RFC-568](../RFC-568-execution-resource-query-bindings/proposal.md) | resource-catalog 的两个收句柄的查询工厂（`createAgentExecutionQueries`、`createWorkflowExecutionQueries`）撤出 public，由它的装配根交出；task-execution 的七处、intent 与 knowledge-evolution 各一处从构造入参拿工厂引用，调用点照旧传自己手里的句柄（事务里的读仍在事务里），应用层的动作执行器改经执行环境的 `catalogWorkflowDefinition`，交给 collaboration 的任务主体查询由 `bindTaskSubjectQueries` 造出；三个 owner（task-execution、source-control、resource-catalog）收裸句柄的查询工厂至此都不在 public 上（暂不动的两条能力类合同除外）；public 类型偏差 42 → 40 | `rfc568-execution-resource-query-bindings-boundary`（public 文件不导出两个工厂、全部模块的源码不从 resource-catalog 取它们，带正、负对照；九处消费方与 bootstrap 的交接逐行钉住，两处事务里的读钉住事务句柄；执行环境新增读的行为；十一条编译期断言），九处消费方各有一种行为层变异由既有用例认出 |
| S9 第二十四步 | [RFC-569](../RFC-569-public-callback-members-closed/proposal.md) | public 合同上的四处回调成员与一处裸 typeof 收成闭合形状，不改检测规则：任务修复路径的两个回调换成既有的 `TaskLifecycleAlertNotices`（修复路由与诊断路由传同一个对象）；终态工作区回收策略由函数类型别名改为只有 `decide` 的接口；技能版本提交的钩子改为可选方法；需求文件视图继承下载句柄；“插件已停用”问题码有了具名的字面量类型；public 类型偏差 40 → 35 | `rfc569-public-callback-members-closed-boundary`（五个声明里没有函数类型节点与类型查询，带负对照；两个路由传同一个通知对象；策略只有一个调用点；策略的行为；七条编译期断言），结构守卫 `rfc317-lifecycle-origin-neutrality` 改读接口方法的入参与返回类型 |
| S9 第二十五步 | [RFC-570](../RFC-570-run-selection-projection-owner-and-typed-completeness-checks/proposal.md) | `WorkgroupRunSelectionProjection` 从 `platform/runSelectionProjection.ts` 搬到 task-execution 的 domain（平台文件删除），resource-catalog 的房间投影用自己的窄形状声明它读的两个字段；source-control 的 `requireIsolationWorkspaceScope`、`requireWorkspaceUploadContent` 的入参由 `unknown` 加断言改为它们检查的端口类型；不改检测规则；public 类型偏差 35 → 32 | `rfc570-run-selection-projection-owner-boundary`（平台文件不存在、全部生产源码不取它，带负对照；投影只声明一次；房间投影不取 task-execution、形状只有两个字段；两个检查的签名与拒绝行为；七条编译期断言），房间投影的两种行为变异由既有的工作组用例认出 |
| W4-E1 余项 | [RFC-486](../RFC-486-task-route-launch-application/proposal.md) | `infrastructure/taskRouteLaunchOperations.ts` 按内容分层后删除：根启动内核、两条启动臂、路由启动操作与启动参与者迁入 `application/launch/`，依赖改收端口（准入、上传落地、授权查询、上传上限、直接启动人），不再收裸 `db` 与配置路径；准入事务（次序不变）、`projectLaunchedTask` 与自动化回执查询在 infrastructure 适配器，工作组运行时配置的构建函数进 domain；启动守卫收成 task-execution 自有的 `TaskLaunchGuard`（`public/types`，integration 的守卫扩展它），task-execution → integration 的越 DAG 文件对销账；W4-E1 收口 | `rfc486-task-route-launch-application-boundary`（旧文件删除、四个用例文件就位；`application/launch/` 不 import infrastructure、inbound、表与发布 runtime，带负对照；依赖接口不收 `db` 与 `configPath`；准入适配器里投影先于事务、事务内调用按原次序各一次；工作组运行时配置只在 domain 声明；composition 用 inbound 函数装配直接启动人；task-execution 生产文件不取 `ProtectedMrLaunchGuard`，带负对照；守卫成员集合钉住）：`application/launch/` 全部文件 + task-execution 全部生产文件（≥700）+ 准入适配器、composition 与 integration 的守卫，负对照 ✓；全仓门 `off-dag-offered-file-context-pairs`（max=46），逐对清单在 `rfc376-structural-guards` 与 `rfc294-review-offered-edge-dag` |
| 运行时驱动一族第一步 | [RFC-487](../RFC-487-runtime-family-forbidden-consumers/proposal.md) | DAG 上不消费 runtime-management 的四个 context 不再经 `services/` 取运行时驱动一族：memory 删除复制 `resolveInternalAgentRuntime` 的蒸馏运行时解析器（直接读 `runtimes` 表，表归属债 121 → 120），装配改收 `runtimeProfiles` 端口、由 bootstrap 绑定，在 memory 的边界投影回端口字段；doctor 的运行时探测经 system-operations 自有端口，由 bootstrap 绑定 runtime-management 的默认二进制探测（standalone 的软探测共用，`windows-platform.yml` 两份路径过滤登记新位置）；`resolveBoundaryMounts` 进 source-control 的 domain（`public/queries`）；`SkillSource`、`RuntimePlugin` 与只有数据成员的 `NativeSkillContent` 进 resource-catalog 的 domain（`public/types`，一族的 `ResolvedSkill` 扩展它）；resource-catalog 本机 MCP 诊断的执行体另立 | `rfc487-runtime-family-forbidden-consumers-boundary`（四个 context 的生产文件不 import 一族，本机 MCP 诊断执行体的三条边逐条钉住，import 识别带负对照：相对路径、别名、re-export、动态 import；memory 不读 `runtimes`、解析器删除、装配取 `runtimeProfiles`、bootstrap 绑定、投影字段；doctor 与 standalone 取默认二进制探测、两份 Windows 路径过滤登记；挂载规则与原生内容类型只在 owner 的 domain 声明一次；两种 provider 下的解析与探测行为）：四个 context 全部生产文件（≥600）+ 全部生产文件里的同名声明 + 指定的 bootstrap、composition 与 workflow 文件，负对照 ✓ |
| 运行时驱动一族第二步 | [RFC-488](../RFC-488-local-mcp-diagnostic-execution-port/proposal.md) | resource-catalog 本机 MCP 诊断的运行时工作改经自有端口 `LocalMcpDiagnosticExecution`（`application/ports`，经 `required-ports` 转出）：跨轮会话支持、原生会话号、可执行文件与一轮诊断的运行（含启动校验）由 task-execution 的本机实现做（`infrastructure/local/mcpDiagnosticRunner.ts`，composition 交出，与托管形态对称），测试夹具随实现走；bootstrap 绑定，守护进程阶段给了夹具时选本机装配，CrewStation 的诊断装配不再按夹具分支；design §3.1 增虚线；DAG 外四个 context 对一族的 import 归零 | `rfc488-local-mcp-diagnostic-execution-boundary`（resource-catalog 的生产文件不 import 一族，import 识别带负对照：相对路径、别名、re-export、动态 import；本机执行体没有驱动、启动上下文、假运行与启动校验的标识符，依赖收必填的 `execution`、不收 `runFn`；端口与观测类型只声明一次；实现与 composition 的位置、bootstrap 的两处绑定、resource-catalog 不出现 `runFn`、两份 Windows 路径过滤登记；本机实现与原组装逐项对拍）：resource-catalog 全部生产文件（≥350）+ 全部生产文件里的同名声明 + 指定的 bootstrap、composition 与 workflow 文件，负对照 ✓；RFC-487 用例 ① 的例外清单为空 |
| 运行时驱动一族第三步 | [RFC-489](../RFC-489-run-family-providers-bound-by-bootstrap/proposal.md) | task-execution 的运行族不再取 runtime-management 内部：本机与托管的运行时管理装配迁入 runtime-management 的 composition（`composeLocalRuntimeManagement`、`composeCrewStationRuntimeManagement`），task-execution 的探测族经效果自有的探测端口注入；系统代理、任务代理与探测的根只装 task-execution 自己的部分（绑定适配、配置冻结、产出校验、夹具选择），runtime-management、resource-catalog、source-control 的实现作为提供者由 `bootstrap/runFamilyProviders.ts` 交入；本机探测族与本机调用的协议、运行证据与材料引用取自材料定义（`evidence(scope)`、`materialReference(plan)`）；design §3.1 增 4 条虚线（目标边 100 → 104）；task-execution → runtime-management 的 18 个跨 context 内部文件对与本机任务代理根指向 resource-catalog 1 对、source-control 2 对销账（43 → 22），task-execution 对一族的使用 17 → 16 | `rfc489-run-family-providers-boundary`（task-execution 的生产文件对 runtime-management 只取 `public/`，唯一例外是实现 runtime-management 自有端口的 adapter 取 `composition/required-ports`，运行族的根不取 resource-catalog、source-control 的内部，import 识别带负对照：相对路径、别名、re-export、动态 import、type-only；运行时管理的两个装配只在 runtime-management 的 composition 声明一次；本机探测族不取驱动、`NativeProtocolBinding` 不再声明，本机调用收 `evidence` 与 `materialReference`、材料定义的成员集合钉住；bootstrap 的绑定、task-execution 的两个运行时管理根删除、两份 Windows 路径过滤登记；材料定义的运行证据、材料引用与协议与原构造对拍，运行时管理装配把诊断目标交给探测族、只交一次）：task-execution 全部生产文件（≥700）+ 全部生产文件里的同名声明 + 指定的 bootstrap、composition 与 workflow 文件，负对照 ✓；全仓门 `cross-context-internal-file-pairs`（max=22），逐对清单在 `rfc328-architecture-guards`、`rfc376-structural-guards` 与 `rfc294-architecture-preflight` |
| 运行时驱动一族第四步 | [RFC-491](../RFC-491-te-runtime-family-decoupling/proposal.md) | task-execution 与运行时驱动一族互不 import：类型改取 owner 的出处（归一化事件、运行时种类、插件与技能内容）与 task-execution 自有类型；种类判定、驱动能力与续会话目标不存在的判据经 runtime-management 的 `public/queries`（`isKnownRuntimeKind`、`runtimeDriverCapabilities`、`detectRuntimeSessionNotFound`）；声明清单的四个纯构造与错误类归 shared（`declaredInjection.ts`）；启动清单读取与插件加载失败识别归 runtime-management、由 bootstrap 绑定（前者实现 task-execution 自有的 `TaskRuntimeInventoryContent`，design §3.1 增 1 条虚线，目标边 104 → 105）；`services/systemAgentRun.ts` 迁为 task-execution 的本机系统代理运行（`infrastructure/local/nativeSystemAgentRun.ts`），驱动、材料工作区与材料定义作为提供者由 bootstrap 交入，MCP 诊断的本机执行体收同一组提供者；只供用例的 `services/runtimeSmoke.ts` 与两个本机任务运行文件迁入 `tests/helpers/`（偏离 §4.7 的表，RFC-491 design §6 第 4 条）；task-execution import 一族的生产文件 16 → 0，一族指向 task-execution 的文件 2 → 0，跨 context 内部文件对 22 → 21，越 DAG 的 offered 文件对 46 → 45，不可达生产文件 18 → 16 | `rfc491-te-runtime-family-decoupling-boundary`（task-execution 的生产文件不取一族、一族不取 task-execution，import 识别带负对照：相对路径、别名、re-export、动态 import、type-only；两个运行器与两个本机任务运行文件不在 `src/`、在 `tests/helpers/`；三个查询只在 runtime-management 声明、经 `public/queries` 交出，task-execution 的四个使用方从那里取；声明清单的构造只在 shared 声明；启动清单读取与插件加载失败识别在 runtime-management、由 bootstrap 绑定；本机系统代理运行不取 runtime-management 内部与一族，MCP 诊断的本机执行体收提供者，两份 Windows 路径过滤登记新位置；三个查询、材料引用的来源计划形式与驱动直取对拍，提供者与 runtime-management 的函数引用相等）：task-execution 全部生产文件（≥700）+ 一族全部文件（≥30）+ 全部生产文件里的同名声明 + 指定的 runtime-management、shared、bootstrap 与 workflow 文件，负对照 ✓；全仓门 `cross-context-internal-file-pairs`（max=21）、`off-dag-offered-file-context-pairs`（max=45）、`unreachable-production-files`（max=16），逐对清单在 `rfc328-architecture-guards`、`rfc376-structural-guards`、`rfc294-architecture-preflight` 与 `rfc294-review-offered-edge-dag` |
| 运行时驱动一族第五步 | [RFC-492](../RFC-492-runtime-driver-family-into-runtime-management/proposal.md) | 运行时驱动一族整族迁入 runtime-management 的 `infrastructure/drivers/`：`services/runtime/**`（36 个文件）与 `services/execution/{agentInjection,workspaceBoundary}.ts` 原样迁入（目录结构不变），一族取本模块的改为模块内相对路径与声明处，`public/participants` 撤下只供一族的 14 个出口（public surface 1,209 → 1,195，public 类型偏差 57 → 56）；bootstrap 经 `composition/runtimeDrivers.ts`（只转出）取启动自检与托管注入同名冲突判定，资源策略束迁为 `bootstrap/taskExecutionResourceDependencies.ts`；RFC-108 的驱动租约兼容夹具移入 `tests/helpers/`（偏离 §4.7 的表，RFC-492 design §6 第 4 条）；eslint 围栏、单二进制的插件目录、三份 workflow 的路径过滤与发布登记的探测布局表跟随新位置；`services/` 45 → 6、`R1` 9 → 0、legacy 服务实现 46 → 6、legacy 横向文件 165 → 125、不可达生产文件 16 → 15 | `rfc492-runtime-driver-family-in-runtime-management-boundary`（一族不在 `services/`、在 runtime-management 的 `infrastructure/drivers/`，驱动租约夹具在 `tests/helpers/`；生产代码里只有 runtime-management 自己 import 一族、bootstrap 经 composition，import 识别带负对照：相对路径、别名、re-export、动态 import、type-only；没有指向旧位置的 import，一族不取本模块的 `public/participants`；撤下的 14 个出口各在声明处只声明一次、仍有模块外读者的照旧交出；composition 只转出、与一族的函数引用相等，策略束三个字段引用相等；构建的插件目录、插件入口取嵌入表、eslint 围栏、三份 workflow 的路径过滤与发布登记的布局表指向新位置）：全部生产文件（≥3,000）+ 全部生产文件里的同名声明 + 指定的 runtime-management、bootstrap、构建脚本、eslint 配置与 workflow 文件 + 全仓的探测文件名，负对照 ✓；全仓门 `legacy-service-implementations`（max=6）、`legacy-horizontal-files`（max=125）、`unreachable-production-files`（max=15）、`public-surface-deviations`（max=56） |
| S13 | [RFC-493](../RFC-493-pure-logic-out-of-infrastructure/proposal.md) | 纯逻辑归位：resource-catalog `infrastructure/legacy/workflow.validator.ts` 的纯函数部分（校验上下文与输入类型、候选覆盖层、上下文投影与哈希、`validateWorkflowDefinition` / `validateWorkflowDef` 本体与辅助、调用闭包的两个选择函数）原样迁入 `domain/workflowValidator.ts`，原文件只留读库的三个加载器入口；collaboration `infrastructure/review.ts` 的锚点规范化、决定策略表与轮次规则迁入 `domain/reviewCommentAnchor.ts`、`domain/reviewDecisionPolicy.ts`、`domain/reviewRounds.ts`；原位置不留转出（`review.ts` 也不再转出 shared 的 `findAllOccurrences`）；清单 31 个名字，看过但不进清单的项与理由见 RFC-493 design §5 | `rfc493-pure-logic-out-of-infrastructure-boundary`（清单里的名字只在新的 domain 文件声明，早有的同名类型逐个钉住；两个旧文件不声明、不转出，加载器文件只交出三个入口；全部生产文件与用例不从旧位置取，import / export-from / type-only / 动态 import 的解构都认，带负对照；新文件不取 infrastructure、IO 包与进程全局、无 async / await）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ 两个旧文件与四个新文件，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件 |
| S10 第一步 | [RFC-494](../RFC-494-development-employee-type-package-out-of-composition/proposal.md) | 开发员工类型包的合同与编解码迁出 composition：development-automation `composition/employeeTypePackage.ts`（5,478 行）除登记对象 `developmentEmployeeTypePackage` 外的内容（工具合同表与执行合同登记、包语义、上下文 schema、两个运行时编解码器）原样迁入 `application/employeeTypePackage.ts`，它依赖的工具合同登记（改名 `digitalEmployeeToolContractRegistrationsV2.ts`）与旧程序升级一起迁入 application；落 application 而非 domain（内容按 execution-contract 与 digital-employee 的 public 合同定型，design §3 的矩阵只许 application 取其他模块的 public 精确入口，RFC-494 design §6 取舍 1）；composition 只留登记对象与给 bootstrap 的三个转出，原位置不留转出；`composition-control-flow-development-automation` 660 → 491 | `rfc494-development-employee-type-package-out-of-composition-boundary`（清单里的名字只在三个新的 application 文件声明；composition 的登记文件交出的恰好是登记对象与三个转出、不声明清单里的名字；迁走的两个文件不在；全部生产文件、用例与 e2e 不从旧位置取迁出的名字，import / type-only / re-export / 动态 import 的解构都认，登记对象、新位置与 bootstrap 的转出不算，带负对照；三个新文件只取 zod、shared、`@/util/gitRef`、其他模块 public 精确入口与本模块 domain / application，越界 import、async / await 与进程全局都认、模板字符串里的 import 文本不算，带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + composition 的登记文件与三个新文件，负对照 ✓；另由 RFC-294 模块分层门与 `rfc310-architecture-lock` 覆盖新文件；全仓门 `composition-control-flow-development-automation`（max=491） |
| S10 第二步 | [RFC-495](../RFC-495-development-platform-work-items-out-of-composition/proposal.md) | 开发自动化的平台工作项用例迁出 composition：development-automation `composition/digitalEmployeePlatformWorkItems.ts`（2,324 行）的工作项用例（按 `plan.workItemRef` 分派的 `execute`）、它的 schema、辅助函数与输入接口原样迁入 `application/employeePlatformWorkItems.ts`（`createDevelopmentEmployeePlatformWorkItems`）；四处 infrastructure（选定工作区效果、懒建证据存储、业务树摘要、基线读取）与默认时钟改由 composition 注入；composition 只留组合输入类型（形状不变）与两个装配函数、没有控制流语句，使用方不改；`composition-control-flow-development-automation` 491 → 371 | `rfc495-development-platform-work-items-out-of-composition-boundary`（清单里的名字只在新的 application 文件声明，早已存在的两个同名声明逐个钉住；composition 文件的声明与交出恰好是四个 / 三个、没有控制流语句，装配函数把输入连同五个绑定交给 application 的用例、恰好一次；全部生产文件、用例与 e2e 从 composition 文件只取三个组合名字，命名 import、type-only、re-export、命名空间成员与动态 import 的解构都认，带负对照；新文件只取 zod、shared、`@/util/hash`、`@/util/gitRef`、digital-employee 的 `public/types` 与本模块 domain / application，越界 import 与进程全局都认，带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + composition 文件与新文件，负对照 ✓；另由 RFC-294 模块分层门与 `rfc310-architecture-lock` 覆盖新文件；全仓门 `composition-control-flow-development-automation`（max=371） |
| S10 第三步 | [RFC-496](../RFC-496-development-employee-workspace-out-of-composition/proposal.md) | 开发自动化的员工工作区用例迁出 composition：development-automation `composition/digitalEmployeeWorkspace.ts`（1,418 行）的工作区用例、它的 schema、辅助函数、读侧类型与输入接口原样迁入 `application/employeeWorkspace.ts`（`createDevelopmentEmployeeWorkspace`、`createEmployeeCaseWorkspaceDetailReader`）；它依赖的受保护根快照与工作区结果校验迁入 application（`protectedSnapshot.ts`、`workspaceValidator.ts`；infrastructure 的同名文件只留缺省选本机实现的三个包装与 `taskImageWorkspace` 要用的三个转出），三组 git 元数据前缀常量迁入 `domain/gitMetadataOwnership.ts`；工作区效果的选定与默认时钟由 composition 给，composition 只留组合输入类型（形状不变）、读侧的数据库绑定与两个装配函数、没有控制流语句，使用方不改；`composition-control-flow-development-automation` 371 → 274 | `rfc496-development-employee-workspace-out-of-composition-boundary`（清单里的名字只在清单列的文件声明，早已存在的同名声明与 infrastructure 的三个包装逐个钉住；composition 文件的声明与交出恰好是五个 / 三个、没有控制流语句，装配函数把输入连同选定的工作区效果与默认时钟交给 application 的用例、恰好一次；infrastructure 的快照 / 校验文件只声明包装、只另外转出三个名字、没有控制流，每个包装只把工厂交给 application 的同名函数，带负对照；全部生产文件、用例与 e2e 不从旧位置取迁出的名字，命名 import、type-only、re-export、命名空间成员与动态 import 的解构都认，带负对照；三个 application 文件只取 zod、shared、`@/util/hash`、`@/util/gitRef`、digital-employee 的 `public/types` 与本模块 domain / application，domain 文件没有 import，越界 import 与进程全局都认，带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + composition 文件、infrastructure 的两个包装文件与新文件，负对照 ✓；另由 RFC-294 模块分层门与 `rfc310-architecture-lock` 覆盖新文件；全仓门 `composition-control-flow-development-automation`（max=274） |
| S10 第四步 | [RFC-497](../RFC-497-development-mission-and-config-operations-out-of-composition/proposal.md) | 开发自动化的 mission 与配置操作用例迁出 composition：development-automation `composition/missionOperations.ts`（722 行）与 `composition/configOperations.ts`（684 行）里两组操作的实现（合同早在 application）原样迁入 `application/missionOperationHandlers.ts`（`createDevelopmentMissionOperations`）与 `application/configOperationHandlers.ts`（`createDevelopmentConfigOperations`）；mission 用例要用的模块参与方成员成为 application 端口（`application/ports/developmentMissionAutomation.ts`），`DevelopmentAutomationModule` 改为继承它、只另外声明 6 个成员；上传准入的基线解析与默认时钟由 composition 给，两个 composition 文件只留组合输入类型（形状不变）、准入开关的查询投影与装配函数（配置一侧另外转出 ACL 参与方类型）、没有控制流语句，使用方不改；`composition-control-flow-development-automation` 274 → 195 | `rfc497-development-mission-and-config-operations-out-of-composition-boundary`（清单里的名字只在清单列的文件声明，早已存在的同名声明逐个钉住；两个 composition 文件的声明、交出与转出恰好是 design §3 所列、没有控制流语句，装配函数恰好一次调用 application 的用例——mission 一侧按原次序绑定 7 个持久化、交出按 `persistence.repositories` 与 `deps.repositoryBaselines` 建的基线解析与默认时钟，配置一侧交出 `deps.now ?? Date.now`，带负对照；`DevelopmentAutomationModule` 继承端口、只声明其余 6 个成员，端口恰好 10 个成员，带负对照；全部生产文件、用例与 e2e 不从旧位置取迁出的名字，命名 import、type-only、re-export、命名空间成员与动态 import 的解构都认，带负对照；三个新文件的依赖面是闭集、不用进程全局，越界 import 与进程全局都认，带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 两个 composition 文件、`composition.ts` 与新文件，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件；全仓门 `composition-control-flow-development-automation`（max=195） |
| S10 第五步 | [RFC-498](../RFC-498-development-graph-delivery-bridge-out-of-composition/proposal.md) | 开发自动化的图交付桥用例迁出 composition：development-automation `composition/graphDeliveryBridge.ts`（704 行）的交付用例 `createGraphDeliveryBridge` 连同交出的 `GraphMrHandoffResult`、私有类型与两个辅助函数原样迁入 `application/graph-development/deliveryBridge.ts`；临时上传的搬运改用 application 的 `withSelectedAutomationWorkspaceEffects`（交来的就是 bootstrap 选定的工厂），时钟改为必填、由装配给；`composition/graphDeliveryBridge.ts` 删除，`graphDevelopment.ts` 与装配其余图开发用例一样直接从 application 取它、多交 `now: Date.now`；全仓零引用的 `GraphDeliveryBridge` 类型不随迁；`composition-control-flow-development-automation` 195 → 133 | `rfc498-development-graph-delivery-bridge-out-of-composition-boundary`（清单里的名字只在新文件声明；`composition/graphDeliveryBridge.ts` 不存在，`graphDevelopment.ts` 从新文件取用例、恰好调用一次，字段恰好是原来的 10 个加 `now: Date.now`，带负对照；全部生产文件、用例与 e2e 不从旧位置取名字，命名 import、type-only、re-export、命名空间成员与动态 import 的解构都认，带负对照；新文件的依赖面是闭集、开作用域恰好一处且用 `withSelectedAutomationWorkspaceEffects`、不用进程全局，越界 import 与进程全局都认，带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + `graphDevelopment.ts` 与新文件，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件；全仓门 `composition-control-flow-development-automation`（max=133） |
| S10 第六步 | [RFC-499](../RFC-499-source-control-transport-and-preparation-effects-into-infrastructure/proposal.md) | 源代码管理的发布传输与仓库准备的 effect 实现归 infrastructure：source-control `composition/repositoryPublicationTransport.ts`（379 行）的第 1～353 行（`createRepositoryPublicationTransport` 与 7 个私有辅助函数）原样迁入 `infrastructure/repositoryPublicationTransport.ts`，`composition.ts` 改从新文件转出；传输文件与 `composition.ts` 里两个全仓零调用方的密钥文件解析删除，`composition.ts` 不再取 `node:fs`；`composition/repositoryPreparation.ts`（374 行）的输入接口与两个本机工厂迁入 `infrastructure/local/repositoryPreparation.ts`，准备绑定迁入 `infrastructure/repositoryPreparationBridge.ts`（`createRepositoryPreparationBridge`，两组 effect 必填）；装配文件只留 `composeRepositoryPreparation`（两处回落到本机工厂，留给 S12 的锁）与转出，26 个使用方不改；`composition-control-flow-source-control` 198 → 148、`composition-forbidden-import-files` 14 → 12 | `rfc499-source-control-transport-and-preparation-into-infrastructure-boundary`（清单里的名字只在清单列的文件声明、早已存在的无关同名声明逐个钉住，两个被删的函数在全部生产文件、用例与 e2e 里没有声明、import 与调用；传输的旧文件不存在，`composition.ts` 从新文件只转出 `createRepositoryPublicationTransport`、不取 `node:fs`，全部生产文件、用例与 e2e 不从旧位置取任何东西，命名、type-only、默认与副作用 import、re-export、命名空间成员与动态 import 都认；装配文件只从本机文件转出三个名字、没有控制流语句，恰好一次建绑定、两处回落各对应本机工厂，绑定里两组 effect 必填、不出现本机工厂；三个新文件只以 type-only 取本模块的 `composition/required-ports`，传输不取 `node:fs`；各带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + `composition.ts`、装配文件与三个新文件，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件；全仓门 `composition-control-flow-source-control`（max=148）、`composition-forbidden-import-files`（max=12） |
| S10 第七步 | [RFC-500](../RFC-500-integration-development-event-observers-out-of-composition/proposal.md) | 集成的开发员工事件观察者迁出 composition：integration `composition/digitalEmployeeEventObserver.ts`（428 行）的纯投影、游标与代码托管 / 外部审批观察者及分派器原样迁入 `application/developmentEventObservers.ts`（三个用例改名为 `createDevelopment…EventObserver`，时钟与激活标识必填）；composition 的同名文件只留装配函数 `composeDevelopmentEmployeeEventObserver`（交进程时钟与 `randomUUID`），bootstrap 改为调它；`composition-control-flow-integration` 101 → 74 | `rfc500-integration-development-event-observers-out-of-composition-boundary`（清单里的名字只在清单列的文件声明、改名前的两个观察者没有声明；装配文件只取 `node:crypto` 与新文件、没有控制流与回落，三个构造各恰好一次、交进程时钟与 `randomUUID`，bootstrap 只取装配函数、调用一次；全部生产文件、用例与 e2e 不从旧位置取迁走的名字，命名、type-only、默认与副作用 import、re-export、命名空间成员与动态 import 都认；新文件的依赖面是闭集、不用进程全局，三个用例的时钟与激活标识必填；各带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 装配文件、bootstrap 文件与新文件，负对照 ✓；`rfc500-integration-development-event-observers-behavior`（对系统模拟的 GitLab 跑代码托管观察者，钉住分派与装配）；另由 RFC-294 模块分层门覆盖新文件；全仓门 `composition-control-flow-integration`（max=74） |
| S10 第八步 | [RFC-501](../RFC-501-integration-webhook-admission-out-of-composition/proposal.md) | 集成的 webhook 启动准入与触发器校验迁出 composition：integration `composition/webhookAdmission.ts`（191 行）的启动准入、触发器保存校验与校验器工厂原样迁入 `application/webhookAdmission.ts`（两个工厂改名为 `createWebhookLaunchAdmission` / `createWebhookTriggerValidation`），composition 的这个文件删除；`infrastructure/webhookDispatchRuntime.ts` 里只转手它的函数删除（infrastructure 不再取 composition），`composition/webhookDispatch.ts` 直接取 application，bootstrap 经 integration `composition.ts` 的转出取校验器工厂；`composition-control-flow-integration` 74 → 57 | `rfc501-integration-webhook-admission-out-of-composition-boundary`（清单里的三个名字只在新文件声明、改名前的两个工厂没有声明；旧文件不存在，派发运行时不声明转手函数、不取 composition，`webhookDispatch.ts` 从新文件取启动准入，`composition.ts` 从新文件转出校验器工厂、bootstrap 只经它取并调用一次；全部生产文件、用例与 e2e 不从旧位置取任何东西，命名、type-only、默认与副作用 import、re-export、命名空间成员与动态 import 都认；新文件的依赖面是闭集、不用进程全局；各带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 派发运行时、`webhookDispatch.ts`、`composition.ts`、bootstrap 文件与新文件，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件；全仓门 `composition-control-flow-integration`（max=57） |
| S10 第九步 | [RFC-502](../RFC-502-integration-development-use-cases-out-of-composition/proposal.md) | 集成的开发适配器配置、代码托管交付、审批网关与工具连接目录迁出 composition：integration 四个组合文件（`developmentAdapterConfigOperations.ts`、`codeHostEffects.ts`、`approvalGateway.ts`、`digitalEmployeeToolConnections.ts`）的用例原样迁入 application 的 `developmentAdapterConfigOperations.ts`、`developmentCodeHostDelivery.ts`、`developmentApprovalGateway.ts`、`developmentToolConnectionCatalog.ts`（工厂改名为 `create…`，配置操作的时钟必填），审批的两份逐字相同的回执投影合为一份，工具连接 store 的接口迁入 `application/ports/developmentToolConnectionStore.ts`；组合文件只留五个装配入口，bootstrap 不改；`composition-control-flow-integration` 57 → 17 | `rfc502-integration-development-use-cases-out-of-composition-boundary`（清单里的名字只在各自的新文件声明、改名前的四个名字没有声明，每个新文件恰好声明并交出清单列的名字；四个组合文件只声明并交出装配入口、没有 if / for / while / do / switch / try / throw 语句、各自从新文件取工厂，审批的两条装配各把执行适配器交给同一份投影，工具连接 store 从端口文件取接口，bootstrap 取的装配入口照旧；全部生产文件、用例与 e2e 从四个组合文件只取装配入口，命名、type-only、默认与副作用 import、re-export、命名空间成员与动态 import 都认；新文件的依赖面是闭集、不用进程全局；各带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 四个组合文件、工具连接 store、bootstrap 的三个文件与新文件，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件；全仓门 `composition-control-flow-integration`（max=17） |
| S10 第十步 | [RFC-503](../RFC-503-intent-use-cases-out-of-composition/proposal.md) | 意图的平台清单、图校验与维护命令迁出 composition：intent 的平台清单参与者（`composition/platformInventory.ts`）、图校验端口的实现（`composition/graphValidation.ts`）与两条维护命令（`composition/maintenance.ts` 的 `composeIntentMaintenanceCommands`）原样迁入 application 的 `platformInventoryParticipant.ts`、`workflowGraphValidationProvider.ts`、`maintenanceCommands.ts`（工厂改名为 `create…`，维护命令的时钟由装配传入）；两个组合文件删除，两个工厂经 intent `composition.ts` 转出给 bootstrap；`composeIntentMaintenanceCommands` 只交时钟，`dispatch.ts` 去掉多余的判空；`composition-control-flow-intent` 23 → 5 | `rfc503-intent-use-cases-out-of-composition-boundary`（清单里的名字只在各自的新文件声明、改名前的三个名字没有声明，每个新文件恰好声明并交出清单列的名字；两个组合文件不存在，`maintenance.ts` 与 `dispatch.ts` 没有 if / for / while / do / switch / try / throw 语句、前者从新文件取工厂，intent `composition.ts` 从新文件转出两个工厂、bootstrap 只经它取并各调用一次；全部生产文件、用例与 e2e 不从两个删除的位置取任何东西，命名、type-only、默认与副作用 import、re-export、命名空间成员与动态 import 都认；新文件的依赖面是闭集、不用进程全局；各带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + `maintenance.ts`、`dispatch.ts`、intent `composition.ts`、bootstrap 文件与新文件，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件；全仓门 `composition-control-flow-intent`（max=5） |
| S10 第十一步 | [RFC-504](../RFC-504-resource-catalog-use-cases-out-of-composition/proposal.md) | 资源目录的内建工作流、资源包暂存、任务房协作、意图上下文授权与 MCP 测试失效迁出 composition：resource-catalog 的资源包暂存执行（`composition/resourcePackageOperations.ts`）、任务房的活跃用户与动态工作流协作（`composition/workgroupTaskRoom.ts`，连同 infrastructure 里的两个端口接口）与意图上下文的当前授权核对（`composition/intentContextAuthorization.ts`）原样迁入 application 的 `package/stagedExecution.ts`、`workgroups/taskRoomCollaborators.ts`（端口接口进 `workgroups/ports.ts`）与 `participants/intentContextResourceAuthorization.ts`；内建工作流目录（`composition/builtinWorkflowCatalog.ts`）与 MCP 的 ACL 测试失效生命周期（`composition/mcpOperations.ts`）迁入 infrastructure 的 `builtinWorkflowCatalog.ts` 与 `mcpRuntimeTestTransitions.ts`（工厂改名为 `create…`，资源包暂存的 id 由装配传入）；内建工作流的组合文件删除、新工厂经 resource-catalog `composition.ts` 转出给 bootstrap，其余四个组合文件只留装配与转出；`composition-control-flow-resource-catalog` 92 → 77 | `rfc504-resource-catalog-use-cases-out-of-composition-boundary`（清单里的名字只在各自的新位置声明、同名类型钉在原处、改名前的四个名字没有声明，每个新文件恰好声明并交出清单列的名字；`composition/builtinWorkflowCatalog.ts` 不存在，四个组合文件没有 if / for / while / do / switch / try / throw 语句、各自从新位置取实现，resource-catalog `composition.ts` 转出 `createBuiltinWorkflowCatalog`、bootstrap 只经它取并调用一次，任务房的两个工厂只在 `daemonHttpComposition.ts` 各调用一次；全部生产文件、用例与 e2e 不从删除的位置取任何东西，命名、type-only、默认与副作用 import、re-export、命名空间成员与动态 import 都认；application 新位置的依赖面是闭集、不用进程全局，infrastructure 的新文件不取 composition；各带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 四个组合文件、resource-catalog `composition.ts`、bootstrap 的两个文件与新位置，负对照 ✓；另由 RFC-294 模块分层门覆盖新位置；全仓门 `composition-control-flow-resource-catalog`（max=77） |
| S10 第十二步 | [RFC-505](../RFC-505-employee-jobs-disk-report-runtime-snapshots-out-of-composition/proposal.md) | 数字员工的内建作业、PostgreSQL 磁盘报告与运行时选择快照迁出 composition：digital-employee 内建作业模板的确保（`composition/builtinJobTemplates.ts`）迁入 application 的 `builtinEmployeeJobs.ts`（`createBuiltinEmployeeJobs`，作者面持久化、发布与时钟由装配传入）；runtime-management 冻结运行时的快照表（`composition/runtimeSelection.ts`）并入 application 的 `runtimeSelection.ts`（`createRuntimeSelectionSnapshotsInTx`）；system-operations 的 PostgreSQL 磁盘报告（`composition/maintenanceDisk.ts`）拆成方言读进 platform 的 `persistence/postgresqlStorageFootprint.ts`（`readPostgresqlStorageFootprint`）与拼装进 infrastructure 的 `local/systemMaintenanceDisk.ts`（`reportMeasuredDiskReclaimable`）；三个装配入口的名字、签名与位置不变；`composition-control-flow-digital-employee` 19 → 13、`composition-control-flow-system-operations` 28 → 26、`composition-control-flow-runtime-management` 23 → 22 | `rfc505-employee-jobs-disk-report-runtime-snapshots-out-of-composition-boundary`（清单里的名字只在各自的新位置声明，`nonNegativeInteger` 在 system-operations 与 platform/persistence 里只在新文件声明；两个新文件恰好声明并交出清单列的名字，两个既有文件交出清单列的名字，三个组合文件只声明并导出原有的四个装配入口；三个组合文件没有 if / for / while / do / switch / try / throw 语句、不发 SQL、不建 `Map`，四个实现在生产代码里都只在各自的组合文件调用一次，时钟以函数交出，磁盘报告的库用量取自 PostgreSQL 的那次读；digital-employee 的新文件只取 shared、本模块 domain 与 `application/ports`，两个既有文件的 import 不变，platform 的新文件只取同层的 PostgreSQL 运行时类型，新代码不用进程全局；各带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 三个组合文件与四个新位置，负对照 ✓；另由 RFC-294 模块分层门与 RFC-359 W5-T17 的 provider 命名文件落位账本覆盖新位置；全仓门 `composition-control-flow-digital-employee`（max=13）、`composition-control-flow-system-operations`（max=26）、`composition-control-flow-runtime-management`（max=22） |
| S10 第十三步 | [RFC-506](../RFC-506-password-reset-and-catalog-actor-binding-out-of-composition/proposal.md) | 身份访问的改密用例与意图目录的演员绑定迁出 composition：identity-access 的管理员改密（`composition/userOperations.ts`）迁入 application 的 `commands/resetUserPassword.ts`（`createResetUserPassword`，系统用户 id、认证运行时的两次凭据写、哈希与时钟由装配传入）；intent 目录的演员绑定（`composition/resourceCatalog.ts` 的 `WeakMap`）并入 application 的 `resourceCatalog.ts`（`createIntentCatalogActorBinding`）；两个装配入口的名字、签名与位置不变；`composition-control-flow-identity-access` 2 → 0、`composition-control-flow-intent` 5 → 4 | `rfc506-password-reset-catalog-actor-binding-out-of-composition-boundary`（清单里的名字只在各自的新位置声明；新文件恰好声明并交出清单列的名字，既有文件交出清单列的名字，两个组合文件只声明并导出原有的装配入口；两个组合文件没有 if / for / while / do / switch / try / throw 语句、不建 `WeakMap`，两个实现在生产代码里都只在各自的组合文件调用一次，时钟以函数交出，系统用户 id 与认证运行时原样交入；identity-access 的新文件只取 `@/util/errors` 的 `ValidationError`，intent 的 application 文件 import 不变，新代码不用进程全局；直接调用新位置的改密与演员绑定行为；组合文件形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 两个组合文件与两个新位置，负对照 ✓；另由 RFC-294 模块分层门、`rfc349-auth-caller-closure`（两次凭据写仍须 `await`）与 RFC-359 W5-T19b 的组合根占位账本（少一行）覆盖；全仓门 `composition-control-flow-identity-access`（max=0）、`composition-control-flow-intent`（max=4） |
| S10 第十四步 | [RFC-507](../RFC-507-graph-development-evidence-and-acceptance-out-of-composition/proposal.md) | 开发自动化的图开发执行端口、证据与验收迁出 composition：development-automation `composition/graphDevelopment.ts` 的装配入口里内联的设计执行端口实现迁入 `application/graph-development/designExecution.ts`（`createGraphDesignExecution`，晚建的执行消费、员工工作区与交付桥以转发函数交入），证据、人工验收、请求验证、导出依据与两种验证档案列表迁入 `application/graph-development/evidenceAcceptance.ts`（`createGraphEvidenceAcceptance`、`listGraphVerificationProfileContents`），函数体逐字不变；`composeGraphDevelopment` 的名字、签名、交出的对象与位置不变；`composition-control-flow-development-automation` 133 → 119 | `rfc507-graph-development-evidence-acceptance-out-of-composition-boundary`（清单里的名字只在各自的新位置声明；两个新文件恰好声明并交出清单列的名字，组合文件只声明并导出原有的装配入口与类型、转出的五个名字不变；组合文件没有 if / for / while / do / switch / try / throw 语句、不再用迁走的代码要的名字，交出的对象字段与次序不变，三个新入口在生产代码里都只在组合文件调用一次、实参逐字钉住；两个新文件的 import 逐条与清单相同、不用进程全局；直接调用新位置的执行端口、证据、验收、当前证据目标、请求验证与档案列表的行为；组合文件形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 组合文件与两个新位置，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件，`rfc396-current-evidence` 与 `rfc396-current-evidence-git` 经装配入口对拍证据与验收；全仓门 `composition-control-flow-development-automation`（max=119） |
| S10 第十五步 | [RFC-508](../RFC-508-delivery-pipeline-evidence-and-mr-facts-out-of-composition/proposal.md) | 开发自动化的流水线证据端口与 MR 事实采集迁出 composition：development-automation `composition/pipelineEvidence.ts` 的装配入口里内联的流水线证据端口选定实现迁入 `application/selectedPipelineEvidence.ts`（`createSelectedPipelineEvidence`；integration 的执行面以结构同形的端口 `SelectedPipelineEvidenceRunnerPort` 表达，application 不取 integration），`composition/developmentDelivery.ts` 里的 MR 事实读取与采集迁入 `application/developmentMrFacts.ts`（`createDevelopmentMrFacts`、`createDevelopmentMrFactsCollector`，采集的时钟由装配传入），函数体逐字不变；四个装配入口的名字、签名、交出的对象与位置不变；`composition-control-flow-development-automation` 119 → 102 | `rfc508-delivery-pipeline-evidence-mr-facts-out-of-composition-boundary`（清单里的名字只在各自的位置声明；两个新文件恰好声明并交出清单列的名字，两个组合文件只声明并导出原有的装配入口与类型、转出的名字不变；组合文件没有 if / for / while / do / switch / try / throw 语句、不再用迁走的代码要的名字，时钟只交给采集一次，三个新入口在生产代码里都只在组合文件调用一次、实参逐字钉住，交出的对象字段不变；两个新文件的 import 逐条与清单相同、不用进程全局，端口文件不取 integration；直接调用新位置的流水线证据端口、MR 事实读取与采集的行为；形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 两个组合文件、两个新位置与端口文件，负对照 ✓；另由 RFC-294 模块分层门覆盖新文件，`rfc471-development-delivery-code-host-bridge` 经装配入口对拍交付桥与 MR 事实；全仓门 `composition-control-flow-development-automation`（max=102） |
| S10 第十六步 | [RFC-509](../RFC-509-development-automation-composition-remainder/proposal.md) | 开发自动化组合层的非 RFC-370 余项迁出 composition：development-automation `composition/` 里余下的实现原样归位——graph@2 的 MR 交付类型包与编解码、内建作业模板进 `application/graph-development/`（`deliveryLifecycle.ts`、`deliveryJobs.ts`；开发员工类型包的登记对象由装配传入），案例详情投影与执行终态唤醒各成 application 文件（`employeeCaseDetailProjection.ts`、`executionTerminalObserver.ts`；id 与时钟由装配传入），活动周期与选定内容核对并入既有的 `application/activityOperations.ts` 与 `application/evidenceStaging.ts`，函数体逐字不变；6 个组合文件的装配入口与转出的名字不变，只留两处装配期选择；`composition-control-flow-development-automation` 102 → 82 | `rfc509-development-automation-composition-remainder-boundary`（清单里的名字只在各自的位置声明；新文件恰好声明并交出清单列的名字，组合文件只声明并导出原有的装配入口与转出，`activityOperations.ts` 运行时只导出装配入口；组合文件的控制流只剩一处装配期选择、不再用迁走的代码要的名字，id 与时钟各交出一次，新入口在生产代码里只在各自的组合文件调用一次、实参逐字钉住；新代码的 import 逐条与清单相同、不用进程全局；直接调用新位置的活动周期、终态唤醒、选定内容核对、案例详情投影、作业模板、类型包与编解码；形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 6 个组合文件与 6 个新位置，负对照 ✓；另由 RFC-294 模块分层门、RFC-310 的 OS 架构清单（`rfc310-digital-employee-os-architecture`）覆盖新文件，RFC-396 的三个用例、`rfc337`、`rfc344` 与 `rfc359-w14` 经装配入口对拍；全仓门 `composition-control-flow-development-automation`（max=82） |
| S10 第十七步 | [RFC-510](../RFC-510-task-execution-port-completeness-checks-out-of-composition/proposal.md) | 任务执行组合层的端口完整性核对迁出 composition：task-execution `composition/` 里 7 组端口的装配期完整性核对（内容收发、操作、读取器、删除效果、运行选择、每次驱动的配置引用、启动配置读取器与选定的运行绑定）原样迁入 application（`portArtifacts.ts`、`nodeRunPrompt.ts`、`portOutputValidation.ts`、`launchConfiguration.ts` 增名字，新增 `taskDeletionEffects.ts` 与 `taskRunSelection.ts`），3 个运行选择接口挪到 `application/ports/taskRunSelection.ts`；7 个组合文件的装配入口、选择与转出的名字不变；`composition-control-flow-task-execution` 43 → 17，`rfc423-composition-assembly-only` 的 throw 账本收紧为 3 个文件各 1 条 | `rfc510-task-execution-port-completeness-checks-out-of-composition-boundary`（清单里的名字只在各自的位置声明；新文件恰好声明并交出清单列的名字，组合文件不再声明它们、转出的名字不变；组合文件里没有 TypeError 的构造，余下的控制流逐个钉住，每个核对的调用方与实参钉住；新代码只取本模块的 application 与端口、不用进程全局；直接调用每个核对的接受与拒绝；形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 7 个组合文件与新位置，负对照 ✓；另由 `rfc423-composition-assembly-only`（组合层 throw 账本）与 RFC-370 的端口用例经装配入口对拍；全仓门 `composition-control-flow-task-execution`（max=17） |
| S10 第十八步 | [RFC-511](../RFC-511-source-control-port-completeness-checks-out-of-composition/proposal.md) | 源码控制组合层的端口完整性核对迁出 composition：source-control `composition/` 里 7 组端口的装配期完整性核对（隔离工作区、仓库 Git 工作区、上传内容、排除配置、工作区只读查询、冲突合并效果与候选效果工厂）原样迁入 application（新增 `workspacePorts.ts` 与 `repositoryCandidateEffects.ts`，`conflictMerge.ts` 增 `requireConflictMergeWorkspaceEffects`）；7 个组合文件的装配入口、选择与转出的名字不变；`composition-control-flow-source-control` 148 → 120，`rfc294-architecture-preflight` 的允许清单两条随声明位置改到新文件 | `rfc511-source-control-port-completeness-checks-out-of-composition-boundary`（清单里的名字只在各自的位置声明；新文件恰好声明并交出清单列的名字，组合文件不再声明它们、转出的名字不变；组合文件里没有 TypeError / Error 的构造，余下的控制流逐个钉住，每个核对的调用方与实参钉住；新代码只取本模块的端口与 public participants 的类型、不用进程全局；直接调用每个核对的接受与拒绝；形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 7 个组合文件与新位置，负对照 ✓；另由 RFC-370 的工作区、上传、隔离、冲突与候选用例经装配入口对拍；全仓门 `composition-control-flow-source-control`（max=120） |
| S10 第十九步 | [RFC-512](../RFC-512-source-control-repository-mirror-use-cases-out-of-composition/proposal.md) | 源码控制的已登记仓库读取与远端登记用例迁出 composition：source-control `composition/repositoryMirrors.ts` 装配入口里内联的已登记仓库读取、远端登记与刷新（RFC-370 §10 V17）迁入新的 `application/repositoryMirrors.ts`（`readRegisteredRepository`、单机与托管各一个工厂），镜像缓存的四个操作以 `RepositoryMirrorCache` 端口注入；装配入口只做一次选择，名字、入参与返回形状不变；`composition-control-flow-source-control` 120 → 110 | `rfc512-source-control-repository-mirror-use-cases-out-of-composition-boundary`（清单里的名字只在各自的位置声明；组合文件只剩一处选择、不构造错误、不再取用例的词汇，两个工厂各被它调用一次；新文件的依赖面是闭集、不用进程全局；单机与托管两个工厂的结果、错误与 effect 次序；形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 组合文件与新位置，负对照 ✓；另由 `rfc370-v4-repository-mirrors`（托管）与 `rfc446`（单机）经装配入口对拍；全仓门 `composition-control-flow-source-control`（max=110） |
| S10 第二十步 | [RFC-513](../RFC-513-code-history-and-package-recovery-throws-out-of-composition/proposal.md) | 代码能力与资源目录组合层余下的 throw 迁出 composition：code-capability `composition/historyQueries.ts` 里未绑定安装时的空历史读取器迁入新的 `application/unboundHistoryReader.ts`，resource-catalog `composition/resourcePackageMaintenance.ts` 里恢复选择的互斥核对并入 `application/resourcePackageMaintenance.ts`；两个装配入口的名字、入参与返回形状不变；`composition-control-flow-code-capability` 2 → 0、`composition-control-flow-resource-catalog` 77 → 75 | `rfc513-code-history-and-package-recovery-throws-out-of-composition-boundary`（清单里的名字只在各自的位置声明；code-capability 组合层的每个文件与 `resourcePackageMaintenance.ts` 没有控制流、不构造错误，两个名字只被各自的组合文件调用一次；新位置的依赖面是闭集、不用进程全局；空读取器与互斥核对的行为；形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + 两个模块的组合文件与新位置，负对照 ✓；另由按错误串断言的 `rfc395-history-response-parity`、`rfc370-resource-package-recovery-effects` 与读组合文件原文的 `rfc349-resource-package-maintenance` 经装配入口对拍；全仓门 `composition-control-flow-code-capability`（max=0）与 `composition-control-flow-resource-catalog`（max=75） |
| S10 第二十一步 | [RFC-514](../RFC-514-task-execution-composition-try-throw-out/proposal.md) | 任务执行组合层余下的 try / throw 迁出 composition：task-execution `composition/` 里驱动入口的 `try` / `finally` 与执行上下文选择迁入新的 `engine/task/driveTaskRun.ts`，动态工作流操作的 fail-closed（新的 `application/dynamicWorkflowOperations.ts`）、单机配置引用的登记与找回（`application/taskRunSelection.ts`）与取消后读回（`application/digitalEmployeeExecution.ts`）迁入 application；三个组合文件的装配入口与导出的名字不变；`composition-control-flow-task-execution` 17 → 11，`rfc423-composition-assembly-only` 的 throw 账本清空、驱动入口不再是 try 豁免 | `rfc514-task-execution-composition-try-throw-out-boundary`（清单里的名字只在各自的位置声明；task-execution `composition/` 目录的每个文件没有 try / throw、不构造错误，四个名字只被预期的组合文件调用；新文件的依赖面是闭集、不用进程全局；驱动在上下文里外、成功、抛错与端口构造抛错时的回收，三处 fail-closed 的行为；形状与依赖面两组带负对照）：全部生产文件（≥3,000）+ 全部用例（≥2,500）+ e2e + `composition/` 目录与新位置，负对照 ✓；另由 `rfc408-task-control-plane`、`rfc332-task-engine-contracts`、`rfc266-task-fanout-pools`（改钉新位置）与 `rfc408-port-bindings` 经装配入口对拍；全仓门 `composition-control-flow-task-execution`（max=11） |
| S10 第二十二步 | [RFC-515](../RFC-515-composition-assembly-only-gate/proposal.md) | 组合层只装配的全模块门：新增 `architecture/rfc515-composition-assembly-only` 覆盖全部模块的 `composition/` 目录与模块根 `composition.ts`（无循环与 switch、无 `try` / `throw`、不取 RFC-414 清单里的 DB / FS / 进程 / git 模块、不调 `tablesOf` 与 `Bun.spawn`），例外清单逐文件登记 33 个（RFC-370 的 27 个与模块根 6 个）；resource-catalog 组合层自己读库的 `loadSkillOperationState` 迁入 `infrastructure/skillOperationStateQuery.ts`；RFC-414 与 RFC-423 的锁只留归属检查；分支上限按 `counts.json` 现值写明 | `rfc515-composition-assembly-only`（全部模块的组合层 ≥350 个文件；例外清单与实测逐文件相等，清单外违反与陈旧例外都红；每类违反、模块根、非组合层与例外文件各有负对照；另钉 `loadSkillOperationState` 的归位）；`rfc414-composition-io-out` 与 `rfc423-composition-assembly-only` 各留归属检查与一例只用伪造源码的负对照 |
| S10 第二十三步 | [RFC-516](../RFC-516-module-root-runtime-logic-out-1/proposal.md) | 模块根装配文件的运行期逻辑迁出（一）：event-center 的缺省观察者迁入新的 `application/unavailableObserverProgram.ts`，identity-access 的在线状态登记表类迁入新的 `application/runtimePresenceConnections.ts`，source-control 的连接投影收敛与员工案例操作宿主核对并入两个既有 application 文件；三个模块根只装配，导出的名字不变；RFC-515 门的例外清单 33 → 30 | `rfc516-module-root-runtime-logic-out-boundary`（清单里的名字只在各自的位置声明；三个模块根没有循环、try / throw、不构造错误，名字只被预期的模块根调用；新文件的依赖面是闭集、不用进程全局；缺省观察者、登记表、收敛与核对的行为；形状与依赖面两组带负对照）；全模块门 `rfc515-composition-assembly-only`（例外 30） |
| S10 第二十四步 | [RFC-517](../RFC-517-module-root-runtime-logic-out-2/proposal.md) | 模块根装配文件的运行期逻辑迁出（二）：digital-employee 的平台清单参与者与员工定义视图投影迁入两个新的 application 文件，system-operations 的文件库启动持锁段迁入 `infrastructure/local/fileDatabaseProviderBoot.ts`、schema 计划核对与暂存还原后的工件释放迁入两个新的 application 文件，task-execution 的任务执行模块两个类与关停控制器迁入 `infrastructure/taskExecutionModule.ts`；三个模块根只装配，导出的名字不变；RFC-515 门的例外清单 30 → 27 | `rfc517-module-root-runtime-logic-out-boundary`（清单里的名字只在各自的位置声明；三个模块根没有循环、try / throw、不构造错误；新名字的调用方与实参；六个新文件的 import 闭集与层次、进程全局；各段行为；形状、层次与进程全局各带负对照）；全模块门 `rfc515-composition-assembly-only`（例外 27） |
| S10 第二十五步 | [RFC-518](../RFC-518-hosted-implementations-out-of-composition-1/proposal.md) | 托管实现迁出组合层（一）：RFC-370 余项里 23 个不取别的组合文件的 `crewstation*` / `taskImage*` 托管实现原样迁入 9 个模块的 `infrastructure/crewstation/`（只重算相对 import），bootstrap 改经模块根取、模块根照旧名转出；RFC-515 门的例外清单 27 → 4，`composition-forbidden-import-files` 12 → 0，九个模块的组合层控制流上限收紧到实测（合计 354 → 68） | `rfc518-hosted-implementations-out-of-composition-boundary`（旧路径不存在、导出名钉住；没有 import 指向旧路径，bootstrap 不深引用模块 infrastructure，模块根转出与新位置是同一对象；新位置不取组合层，例外只有两处本模块 `required-ports` 的类型 import，带负对照）；`rfc376-structural-guards` 的 forbidden-import 名单清零 |
| S10 第二十六步 | [RFC-519](../RFC-519-hosted-implementations-out-of-composition-2/proposal.md) | 托管实现迁出组合层（二）：余下 4 个 RFC-370 托管文件拆开装配与实现，托管实现原样迁入五个新的 `infrastructure/crewstation/` 文件（两处装配闭包改为参数），组合文件只留装配、导出的名字与 HEAD 相同；RFC-515 门的例外清单 4 → 0，四个模块的组合层控制流上限收紧到实测（合计 56 → 5） | `rfc519-hosted-implementations-out-of-composition-boundary`（清单名字的唯一声明位置；组合文件导出与 HEAD 相同、转出同一对象；组合文件只装配；新位置不取组合层；三段行为；带负对照）；全模块门 `rfc515-composition-assembly-only`（例外 0） |
| S12 第一步 | [RFC-520](../RFC-520-shared-resource-package-runtime/proposal.md) | 资源包装配共用一个模块工厂：CLI 包命令根与 daemon 的资源包绑定改调 resource-catalog 新增的 `composeResourcePackageRuntime`（provider、原子 apply、catalog 与授权登记一处装配），授权登记 `createResourceAuthorityRegistry` 归 application；按 bootstrap 全文复核，没有第二处并行手写的装配图 | `rfc520-shared-resource-package-runtime-boundary`（四个资源包工厂只在模块工厂里各被调用一次；两处 bootstrap 各调一次模块工厂；实参钉住；登记的行为；带负对照）；`rfc349-postgresql-resource-package-bootstrap`、`rfc271-cli`、`rfc370-storage-and-worker-root-bindings`（改钉新工厂） |
| S12 第二步 | [RFC-521](../RFC-521-composition-adapter-fallback-gate/proposal.md) | 组合层适配器回落的全模块门与清单：按语法树找出全部模块组合层里回落一侧是调用或 `new` 的位置（`??` 一类、缺失判断的条件表达式、守卫返回、`if` 块里的赋值、缺省值；114 处、59 个文件），与登记表逐条相等——31 处中性默认带类别（封闭 9 类），83 处适配器回落按模块指定后继、总数只减不增；不改生产代码 | `rfc521-composition-adapter-fallbacks`（全部模块的组合层；清单外与陈旧两向报红；类别封闭；总数与后继逐个相等；每种写法带负对照） |
| S12 第三步 | [RFC-522](../RFC-522-employee-and-event-center-required-selections/proposal.md) | 数字员工与事件中心的适配器回落改为必填注入：`composeDigitalEmployee` 的输入工件库、程序工件库与写入切换，`composeEventCenter` 的观察者与自定义观察者程序工厂由调用方给出，删去 5 处回落、只为回落存在的 `writerInstallation` 选项与 `selectLocalCustomObserverProgramFactory`，只剩用例在用的空观察者移进测试助手；适配器回落 83 → 78，余下各步按改动面重排 | `rfc522-employee-and-event-center-required-selections-boundary`（选项必填；生产代码里没有删除的助手与空观察者；event-center 的 infrastructure 不取组合层的值；测试助手与此前缺省相同；带负对照）；`rfc521-composition-adapter-fallbacks`（登记 78 条） |
| S12 第四步 | [RFC-523](../RFC-523-intent-code-history-memory-required-selections/proposal.md) | 意图、代码历史与记忆的适配器回落改为必填注入：intent apply 只收已经装好的资源会话绑定与工件生命周期（daemon 在 bootstrap 里显式构造，此前在生产路径上由回落造），恢复场景与维护命令的工件生命周期与草稿区必填（维护 worker 取托管的或 intent 新增的单机选择），`composeCodeHistoryQueries` 的读取器与 `composeMemoryOperationsFor` 的注入查询必填，删去 11 处回落与只为回落存在的 `composeIntentMaintenanceCommandsForAppHome`；只给用例用的 `applyIntentChangeset` 与未绑定的代码历史读取器移进测试助手；适配器回落 78 → 67，`cross-context-internal-file-pairs` 上限按实测 21 → 18 | `rfc523-intent-code-history-memory-required-selections-boundary`（选项必填；生产代码里没有移走的助手；bootstrap 不深取模块的 infrastructure；daemon 与维护 worker 的显式构造与两个单机选择钉住；带负对照）；`rfc521-composition-adapter-fallbacks`（登记 67 条） |
| S12 第五步 | [RFC-524](../RFC-524-system-operations-development-automation-required-selections/proposal.md) | 系统运维与开发自动化的适配器回落改为必填注入：本机系统运维的配置与 provider 运行期、迁移模块与手动迁移的配置必填（命令根、daemon 会话与 `migrate` 显式给出本机配置文件），daemon 的数据库准备按 `kind` 显式选托管安装或本机文件一支（删去把部署选择的 `null` 转回 `undefined`），删去宿主与运行期查询的两个 `select*` 助手（运行期查询必填到应用与 HTTP 装配）；开发自动化的证据库、准入查询、需求物化器的写入器与暂存、平台工作项与任务输入上传的证据库必填；没有使用方的旧版流水线证据桥、懒建证据库与 integration public 里只有那座桥用的类型转出删去，打开前恢复的入口与 application 用例移进测试助手；适配器回落 67 → 51，两项计数按实测收紧 | `rfc524-system-operations-development-automation-required-selections-boundary`（选项必填；生产代码里没有删去的名字；bootstrap 不深取两个模块的 infrastructure；装配处的显式构造钉住；测试助手的构造时机；带负对照）；`rfc521-composition-adapter-fallbacks`（登记 51 条） |
| S12 第六步 | [RFC-525](../RFC-525-resource-catalog-required-selections/proposal.md) | 资源目录的适配器回落改为必填注入：技能内容绑定的包读取与树存储必填（两种绑定本来都给），选择助手只收绑定，删去缺省根目录与 `skillContentRoot`；技能目录的六项内容存储、内容可用性的版本查询与版本推进的选择必填；资源包 provider 的包内容与两个工件属主必填（删去只为回落存在的 `pluginInstaller` / `pluginsDir`），资源包命令显式给出本机实现；维护场景的工件恢复必填，维护 worker 选托管的或组合层新增的本机工件恢复（冲突检查留在选择处）；插件安装器与 MCP 探测执行器必填，单机 MCP 诊断显式选进程内执行器；适配器回落 51 → 35，一项计数按实测收紧 | `rfc525-resource-catalog-required-selections-boundary`（选项必填；生产代码里没有删去的选项；bootstrap 不深取 resource-catalog 的 infrastructure；装配处的显式构造钉住；进程内执行器与测试助手的行为；带负对照）；`rfc521-composition-adapter-fallbacks`（登记 35 条） |
| S12 第七步 | [RFC-526](../RFC-526-task-execution-required-selections/proposal.md) | 任务执行的适配器回落改为必填注入：启动恢复的执行恢复工厂与数字员工执行的程序工具源必填（删去只为回落存在的 `appHome`）；任务的操作配置由 daemon 构造一次、交给唯一的驱动入口，提交排除模式与可执行文件冻结只取给的配置；启动配置按 `kind` 显式装配两支；节点提示与端口工件的组合层只收内容效果、单机部署显式构造，删去内部三个 `select*`，调用方（含任务路由操作与它的 node-runs 投影）的选择必填；provider 运行期的排除档案与归档必填，维护 worker 显式给本机归档内容；运行生命周期的工作区存在性必填，维护 worker、任务取消与人审停靠显式给出；适配器回落 35 → 19，一项计数按实测收紧 | `rfc526-task-execution-required-selections-boundary`（选项必填；删去的 `select*` 不在生产代码里；bootstrap 不深取 task-execution 的 infrastructure；装配处的显式构造钉住；启动配置与操作配置的行为；带负对照）；`rfc521-composition-adapter-fallbacks`（登记 19 条） |
| S12 第八步 | [RFC-527](../RFC-527-source-control-required-selections/proposal.md) | 源代码管理的适配器回落改为必填注入：四个 `select*` 的选择必填、只做核对，没有调用方的排除档案选择删去，task-execution 的消费方随之必填；员工案例、冲突合并与两个候选绑定的 effect 必填，单机部署给本机实现（本机候选工厂带推送用的夹具会话）；仓库镜像拆成本机与托管两个组合入口、登记方式显式，bootstrap 按远端选一支；仓库准备与工作区维护的 effect 必填，维护 worker 单机时显式给本机实现；没有作用域时提交预览要求给出索引，进程内提交用例按 `option` 登记；托管的输入文件留存、任务恢复与 webhook 入口的 CrewStation 事件入口可空、必给，bootstrap 不再把部署选择的 `null` 转回 `undefined`；工作区上传的写入方二选一；适配器回落 19 → 0、`SUCCESSORS` 清空，三项计数按实测收紧 | `rfc527-source-control-required-selections-boundary`（选项必填，写入方的二选一与 webhook 入口的可空项逐支钉；bootstrap 不深取 source-control 的 infrastructure、不再把部署选择的 `null` 转回 `undefined`；删去的名字与选项不在生产代码里；装配处的显式构造钉住；镜像登记、候选推送的夹具会话与预览索引的行为；带负对照）；`rfc521-composition-adapter-fallbacks`（适配器回落 0 条） |
| S12 第九步 | [RFC-528](../RFC-528-standalone-maintenance-worker-effects/proposal.md) | 维护 worker 的单机效果收进单机 profile：单机 worker 由装配图逐项回落造的 7 族本机效果（9 处构造）改由单机 profile 的 worker 部分 `bootstrap/standaloneMaintenanceWorker.ts` 给出；worker 打开数据库后在一处选一次（描述符没给的族取单机部分，惰性），装配图只读选好的完整效果；生产的托管描述符列全这 7 族；计数不变 | `rfc528-standalone-maintenance-worker-effects-boundary`（装配图不构造本机效果；单机 worker 部分每族构造一次、实参与此前回落相同；选择逐族惰性、覆盖全部族；生产的托管描述符列全 7 族；worker 线程不加载 `bootstrap/standalone.ts`；带负对照）；`rfc389-maintenance-worker-root`（惰性回落改钉选择处） |
| S12 第十步 | [RFC-529](../RFC-529-module-interval-timers/proposal.md) | 业务模块的周期定时器改走平台定时原语：`platform/background/intervalTimer.ts` 的 `startInterval`（带 owner 与 stop，语义同 `setInterval`），业务模块里直接调全局 `setInterval` 的 8 处改调它；`rfc376` 的 `KNOWN` 删 8 加 1、`direct-setinterval-sites` 14 → 7，架构报告的后台作业清单认出原语，RFC-404 的叶子规则放行原语 | `rfc529-module-interval-timers-boundary`（直接调全局 `setInterval` / `clearInterval` 的文件与清单逐条相等；owner 是字面量；业务模块不声明定时器句柄类型；原语的行为；带负对照） |
| S12 第十一步 | [RFC-530](../RFC-530-task-execution-module-construction/proposal.md) | 任务执行模块不在 import 期构造：SQLite 的执行绑定按 bootstrap 交入的代次在绑定时构造执行模块（每个会话一份，与 PostgreSQL 一致），组合层删去单例；只服务用例的驱动生命周期导出、任务取消组合与数字员工执行端口里被覆盖的 `tasks` 删去或移进测试助手，源终止参与者的登记表必填；顺带消除单例的一处缺陷（会话关停封存闸门后，同一进程里新建的 SQLite 会话拿到已封存的同一份） | `rfc530-task-execution-module-construction-boundary`（生产代码里执行模块只在函数体里构造；删去的名字不在；绑定每次构造一份；关停一个会话只封存它自己的模块；带负对照） |
| S12 第十二步 | [RFC-531](../RFC-531-deployment-selection-semantic-slots/proposal.md) | 部署选择合同的槽位改为语义类型、镜像与子仓刷新由 profile 选择：合同里以本地工厂签名定型的 7 个槽位改为拥有方模块导出的具名选择类型，托管工厂与 daemon 的观察装配随之按语义类型定型；可空的 `repositoryRemote` 换成必填的仓库镜像（两种部署都按会话构造）与镜像刷新（RFC-432 的会话工厂，托管交冻结的空闲句柄），daemon 的两处 `null` 分支删去 | `rfc531-deployment-selection-semantic-slots-boundary`（合同里没有类型查询；托管一族与 daemon 不按本地工厂定型；daemon 不读 `repositoryRemote`；两个 profile 都给出两个新选择；托管刷新什么都不做；带负对照） |
| S12 第十三步 | [RFC-532](../RFC-532-deployment-database-installation-selection/proposal.md) | 数据库安装由部署选择给出：合同的 `databaseInstallation` 改为必填的 `DaemonDatabaseInstallation`（`admit` / `prepare`）；单机给本机安装（本机 epoch 路径的判断原样从 daemon 搬进 system-operations 的 `application/epochBootAdmission.ts`，effect 交入，升级子进程由单机 profile 交入），托管给按 release 安装端口的安装；daemon 不再按安装是否为 `null` 分支 | `rfc532-deployment-database-installation-selection-boundary`（daemon 不按 null 分支、不取本机 epoch 路径；合同的槽位必填且是具名类型；两个 profile 以对应的组合函数给出；托管的 admit 不碰端口，单机按安装状态给出指引或起子进程；带负对照） |
| S12 第十四步 | [RFC-533](../RFC-533-session-child-task-budget/proposal.md) | 子任务预算由会话构造：task-execution `infrastructure/childBudget.ts` 的模块级状态（进程级单例与其查询对象、子任务缓存、实时容量与实时深度及其 setter / reset，8 条）改为 `createChildTaskBudgetRuntime`，每个 daemon 会话在执行许可登记表旁构造一份，经运行期选项交给子调用节点，会话的生命周期放行与设置热应用调这一份；热应用一并推调用链深度（恢复 2026-09-01 起丢失的“保存后立即生效”） | `rfc533-session-child-task-budget-boundary`（childBudget.ts 没有顶层 let 与导出的 setter / reset，生产不再引用删去的名字，热应用只在 HTTP 装配里调 applyLimits 且带容量与深度；两份运行期互不相通、未建时放行什么都不做、调大容量当场放行；带负对照）与 `rfc266` 的深度回归用例 |
| S12 第十五步 | [RFC-534](../RFC-534-session-process-registrations/proposal.md) | 两条进程登记的策略由会话交入：daemon 的 `process-registrations` 启动步把 task-execution 的终态工作区回收策略与 memory 的蒸馏准入策略写进进程级模块状态（5 条），并在每次恢复前重跑；改为回收策略是 task-execution 持久化（与源终止、遗留写者、延迟仓库准备）的必填依赖，daemon 组合一次交给 task-execution 与 integration 的装配，维护 Worker 交具名的从不回收；蒸馏策略是 memory 组合的必填输入；删去该启动步与恢复前的重登记钩子 | `rfc534-session-process-registrations-boundary`（两个文件没有顶层 let 与导出的 register / set / reset，生产不再引用删去的名字，启动步清单没有该步、运行期会话没有 beforeResume，daemon 把同一份回收策略交给两处装配、蒸馏策略交给 memory，维护 Worker 交从不回收；两份持久化与两份 memory 组合各用各的策略；带负对照） |
| S12 第十六步 | [RFC-535](../RFC-535-session-terminal-watch-and-instance-side-tables/proposal.md) | 终态看门由会话构造、按对象挂的侧表归各自实例：task-execution 进程级的终态看门表（子调用节点与动作执行等在上面、会话的已提交事件消费者唤醒）改为 `createTaskTerminalWatch()`，每个 daemon 会话在子任务预算旁建一份，交给运行期参与者、`hostTasks` 与模块集合；本机执行参与者改为带私有字段的实例，迁移对照范围盖在快照自己的行数组上，工作区读取能力的登记表归每个读取作用域，本机材料引用表归每份材料定义（5 条） | `rfc535-session-terminal-watch-and-instance-side-tables-boundary`（五个文件没有模块级 let 与集合、架构报告的模块级可变单例判据为空、删去的名字不在，看门只建一份并交给三处、会话消费者唤醒那一份，材料定义自带引用表；两份看门互不唤醒、参与者只认签发者、对照范围随数组走、关闭后的工作区读取能力被拒、两张引用表互不相通；带负对照）与 `rfc404` 的子调用端口经会话看门等待的断言 |
| S12 第十七步 | [RFC-536](../RFC-536-platform-registrations/proposal.md) | 配置生效监听、执行可用性与事务观察不再挂进程级登记：按配置路径的监听表改为 `createConfigAppliedListeners()`，每份应用配置绑定一组（保存后的通知、daemon 会话的镜像刷新与维护服务的时间表用同一组）；执行状态读取器与事务耗时观察者记在各自的 app / 客户端对象上（3 条） | `rfc536-platform-registrations-boundary`（三个文件没有模块级登记、删去的名字不在、绑定只建一组并只通知它、daemon 会话与维护服务登记在那一组上；两组监听互不通知、两份绑定即使键相同也各通知各的、两个 app / 两个客户端各读各的；带负对照） |
| S12 第十八步 | [RFC-537](../RFC-537-database-after-commit-pump/proposal.md) | 已提交事件的即时投递泵随数据库句柄走：进程级的 `activePump` 与登记 / 释放函数删去，泵挂在数据库句柄上下文的一格槽上（客户端、事务与原生会话共用），daemon 会话的泵句柄挂在会话自己的库上、停止时只摘自己挂的；25 处写方按提交所用的库投递（2 条） | `rfc537-database-after-commit-pump-boundary`（运行时没有模块级状态与登记函数、删去的名字不在、每处投递带句柄、daemon 会话只在泵句柄里挂在自己的库上；两个库各投各的、派生句柄取到客户端挂的泵、摘除只摘自己的、未绑定的对象不能挂泵；两个引擎上的真库与真事务句柄；带负对照） |
| S12 第十九步 | [RFC-538](../RFC-538-mcp-probe-environment/proposal.md) | MCP 探测的选项与时钟随应用走：进程级的探测测试接缝（`probeOptionsOverride`、`__setMcpProbeOptionsForTesting` 与 `mcpProbeNow`）删去，组合根为每份应用建一份 MCP 探测环境（`createMcpProbeEnvironment`，选项经应用的测试接缝交进来），进程内探测、探测用例与 MCP 写入时钟用同一份（1 条） | `rfc538-mcp-probe-environment-boundary`（探测文件没有模块级状态、删去的名字不在、环境只在组合根建一次且取应用的测试接缝、执行器与探测用例都取这份环境；两份环境各用各的选项与时钟、选项每次读取、没有选项时取 `Date.now`；带负对照）与 `rfc448` 的装配用例（探测的开始时间取交进来的时钟） |
| S12 第二十步 | [RFC-539](../RFC-539-database-file-snapshots/proposal.md) | SQLite 文件快照的在途计数随数据库句柄走：进程级的快照在途计数（`activeDbSnapshots` 与 `isDbSnapshotInProgress`）删去，计数器挂在数据库句柄的上下文上（`fileSnapshotTrackerOf`），备份按所快照的库计数，daemon 会话把自己库的那一份交给迁移安全备份与维护服务的 checkpoint 门，命令行与启动恢复各建一份（1 条） | `rfc539-database-file-snapshots-boundary`（两个文件没有模块级状态、删去的名字不在、快照都带计数器、备份取所快照库的那一份、协调器用交进来的、会话把自己库的交给迁移与 checkpoint 门；计数器的在途与撤销、checkpoint 只让自己库的快照、派生句柄共用；两个引擎上的真库；带负对照）与 `rfc311` 的快照期间 checkpoint 让路 |
| S12 第二十一步 | [RFC-540](../RFC-540-sqlite-logical-source-worker-state/proposal.md) | SQLite 逻辑源 Worker 的状态归每个 Worker 的处理器：迁移读源 Worker 的请求处理与三份模块级状态（逻辑源、契约、初始化标志）搬进 `createSqliteLogicalSourceWorkerHandler(io)` 的闭包，Worker 入口只建一个处理器（3 条） | `rfc540-sqlite-logical-source-worker-state-boundary`（入口与处理器文件没有模块级状态、入口只建一个处理器并把消息交给它；两个处理器在进程内各管各的状态；带负对照）与经监工起真 Worker 的 `rfc349-sqlite-logical-source` |
| S12 第二十二步 | [RFC-541](../RFC-541-maintenance-worker-effect-modules/proposal.md) | 维护 Worker 的效果模块由各自的 Worker 入口交给运行时：删去平台的 Worker 级效果模块登记表（`effectModules` 与登记 / 加载函数），托管入口改为自己的薄根、把映射 `aw:crewstation-maintenance` 的加载器经效果作用域交给运行时，单机根照旧按模块名加载（1 条） | `rfc541-maintenance-worker-effect-modules-boundary`（平台效果文件没有模块级状态、删去的名字不在、两个根各调一次运行时、托管根映射自己的效果模块；效果作用域的注入与缺省加载；带负对照）与 `rfc370-v9-maintenance-worker-entry` |
| S12 第二十三步 | [RFC-542](../RFC-542-persistence-handle-side-tables/proposal.md) | 行规则错误翻译与单行写入的按句柄侧表归各自的句柄：已套行规则翻译的会话标记记在会话对象上，带围栏的单行写入记在根库对象上的槽里、只认登记时的那个对象，删去两张模块级侧表（`boundSessions`、`inserts`，2 条） | `rfc542-persistence-handle-side-tables-boundary`（两个文件没有模块级状态、删去的名字不在；两个库各记各的单行写入，派生对象、透明代理与拦截 insert 的代理走普通写入；同一会话只套一次行规则翻译、事务进入时套上；带负对照） |
| S12 第二十五步 | [RFC-545](../RFC-545-live-persistence-schema-explicit/proposal.md) | live 持久化 schema 由组合根显式交给 provider 构造：删去 platform 的 live schema 登记（`liveBinding` 与 `registerPersistenceSchema`），bootstrap 导出冻结的 live 绑定常量，PostgreSQL 客户端、provider 运行期选项与 system-operations 的入口沿已有的 `contract` 通路显式收下它，`tablesOf` 改看句柄绑定时交入的 live 绑定（2 条） | `rfc545-live-persistence-schema-explicit-boundary`（文件没有模块级状态、生产代码不再登记；bootstrap 常量冻结；带 live 绑定的句柄取得原生表集、没有或不对报错；带负对照） |
| S12 第二十六步 | [RFC-547](../RFC-547-workspace-insight-daemon-state/proposal.md) | workspace-insight 的守护进程级状态归组合根构造的实例：删去 SCIP 索引缓存的模块级单例与重置、变更叙述的模块级在途表与重置，深度索引端口的组合构造一份缓存交给深度 diff 与代码智能，workspace-insight 的组合构造一份叙述状态交给读取与触发两个用例（3 条） | `rfc547-workspace-insight-daemon-state-boundary`（两个文件没有模块级状态、删去的名字不在；同一组合共用一份缓存、两次组合各有各的；两份叙述状态互不影响；带负对照） |
| S12 第二十七步 | [RFC-548](../RFC-548-source-control-daemon-state/proposal.md) | source-control 的守护进程级状态归实例：仓库批量导入的批次表与跨批次信号量改为 daemon 应用的组合构造的一份实例，交给 HTTP 操作、实时策略的发起者查询与会话的回收计时器；缓存仓库的切面代次与在途页读取合并改为挂在数据库句柄上下文上的按库状态（句柄上下文多一格按键的模块状态，4 条） | `rfc548-source-control-daemon-state-boundary`（三个文件没有模块级状态、删去的名字不在、批量导入只在 daemon 应用的组合里构造；两份批量导入各算各的；按库状态在库与事务上同一份；同一个库上的存储共用代次与在途合并、另一个库互不影响；带负对照） |
| S12 第二十八步 | [RFC-549](../RFC-549-schema-history-runtime-explicit/proposal.md) | schema 历史运行时由组合根显式交给 platform：删去 platform 的 schema 历史登记（`binding` 与 `registerSchemaHistoryRuntime`），live 绑定带上二进制的历史，迁移、恢复、备份、逻辑复制、启动准入与 Worker 由调用方显式交入；e2e 的“下一个版本启动”改用 bootstrap 的替换口（2 条） | `rfc549-schema-history-runtime-explicit-boundary`（`runtime.ts` 没有模块级状态、删去的名字不在、替换口只在 bootstrap 定义且生产代码不调用；准入按交入的历史、绑定带二进制的历史、替换口换来换去、句柄的 live 绑定带历史、Worker 初始化必带元数据表；带负对照） |
| W9-D task-execution 一族收尾 | [RFC-476](../RFC-476-task-delete-and-review-mutation-queue-owners/proposal.md)、[RFC-477](../RFC-477-rollback-limits-launch-preflight-owners/proposal.md)、[RFC-478](../RFC-478-task-service-retirement/proposal.md) | 任务删除与评审变更队列、节点回滚 / 资源限额 / agent 启动快照 / 触发预检、`services/task.ts` 按内容分层，归 task-execution 与 resource-catalog | `rfc476`、`rfc477`、`rfc478` 的归位用例（指定文件：旧路径零引用含 Markdown 链接、census `R1` 不含、按内容分层的导出清单，带负对照）；全仓由 `legacy-service-implementations` 精确清单兜底 |
| W9-D §4.7 其余一族 | [RFC-544](../RFC-544-demo-seed-and-agent-templates-out-of-services/proposal.md)、[RFC-594](../RFC-594-code-round-contract-into-task-execution/proposal.md) | 演示种子迁 bootstrap，数字员工代理模板迁 development-automation 的 domain / application；code-round 的合同叶迁 task-execution 的 domain | `rfc544`、`rfc594` 的边界用例（指定文件，带负对照）；全仓：`legacy-service-implementations` |
| S12 第 4 项 | [RFC-546](../RFC-546-module-singleton-process-exceptions/proposal.md)（RFC-543 撤回） | 模块级可变单例的进程级例外清单与 design §14 口径修订：28 条登记为例外、9 条待迁 | `rfc546-module-singleton-exceptions`（全仓：报告判据的结果必须等于 exceptions + pending，双向） |
| W9-D `util/` → platform | [RFC-571](../RFC-571-util-primitives-into-platform-1/proposal.md)、[RFC-572](../RFC-572-util-process-family-into-platform/proposal.md)、[RFC-573](../RFC-573-util-small-files-placement/proposal.md)、[RFC-574](../RFC-574-util-paths-and-http-into-platform/proposal.md)、[RFC-575](../RFC-575-util-errors-hash-log-into-platform/proposal.md)、[RFC-617](../RFC-617-util-primitives-into-platform/proposal.md)、[RFC-619](../RFC-619-util-emptied/proposal.md) | `util/` 的通用原语、进程 / 执行一族、小文件、`paths` / `http`、`errors` / `hash` / `log`、脱敏等六个原语、git 凭据租约与单二进制助手入口归 platform；`util/` 删空 | 各自的边界用例（指定文件：旧路径不存在且没有说明符再解析到它们、新位置只取登记过的依赖、导出名不变，带负对照）；全仓：`legacy-horizontal-files` 精确清单 |
| W9-D `routes/` → 模块 inbound | [RFC-576](../RFC-576-system-operations-routes-into-inbound/proposal.md)、[RFC-577](../RFC-577-single-route-families-into-inbound/proposal.md)、[RFC-578](../RFC-578-memory-source-control-routes-into-inbound/proposal.md)、[RFC-579](../RFC-579-collaboration-development-automation-routes-into-inbound/proposal.md)、[RFC-580](../RFC-580-resource-catalog-workflow-workgroup-routes-into-inbound/proposal.md)、[RFC-581](../RFC-581-resource-catalog-mcp-skill-plugin-routes-into-inbound/proposal.md)、[RFC-582](../RFC-582-task-execution-port-artifact-worktree-file-routes-into-inbound/proposal.md)、[RFC-583](../RFC-583-system-operations-config-docs-plantuml-routes-and-http-helpers/proposal.md)、[RFC-587](../RFC-587-health-archive-feedback-routes-into-owner-modules/proposal.md)、[RFC-588](../RFC-588-task-routes-split-by-owner/proposal.md)、[RFC-589](../RFC-589-agent-workgroup-routes-split-by-owner/proposal.md)、[RFC-590](../RFC-590-task-catalog-route-into-inbound/proposal.md) | 十二批路由归各 owner 的 `inbound/http`，只被路由用的 public 转出撤回 | 各批的边界用例（指定路由：旧路径不存在、绑定只取本模块与登记过的他模块 public、不取 `@/db` 与 `services/`，带负对照）；全仓：`legacy-horizontal-files`、`unconsumed-public-symbols-*` |
| W9-D `auth/` 中性原语 | [RFC-620](../RFC-620-secret-box-into-platform/proposal.md)、[RFC-621](../RFC-621-system-identity-and-token-file/proposal.md) | 静态加密盒拆成合同与实现归 platform；`SYSTEM_USER_ID` 归 shared、守护进程令牌文件归 `platform/crypto` | `rfc620`、`rfc621` 的边界用例（指定文件）；全仓：`legacy-horizontal-files` |
| S11 余项 | [RFC-584](../RFC-584-rfc370-closure-unreachable-production-files/proposal.md)、[RFC-618](../RFC-618-unreachable-production-files-out-of-production-tree/proposal.md) | 不可达生产文件出生产树（RFC-370 收口后的兼容入口、只供用例的数据与投影） | `rfc584`、`rfc618` 的边界用例（指定文件）；全仓：`unreachable-production-files` 精确清单 |
| W5 余项 | [RFC-585](../RFC-585-node-isolation-family-into-source-control/proposal.md)、[RFC-586](../RFC-586-merge-conflict-resolution-into-source-control/proposal.md)、[RFC-591](../RFC-591-git-process-runner-into-platform/proposal.md)、[RFC-592](../RFC-592-git-queries-and-collaboration-rollback-port/proposal.md)、[RFC-593](../RFC-593-util-git-into-source-control/proposal.md) | 节点隔离一族、合并冲突解决的纯逻辑、git 进程运行器与两个只读查询、`util/git` 的仓库语义，归 source-control 与 platform | 各自的边界用例（指定文件，含 DAG 方向断言）；全仓：depcheck `no-circular`、`context-value-pairs-off-dag` |
| S9 余项 | [RFC-595](../RFC-595-intent-resource-catalog-internals-out/proposal.md)、[RFC-604](../RFC-604-public-contract-behaviour-types/proposal.md)、[RFC-605](../RFC-605-opaque-identity-handles/proposal.md)、[RFC-606](../RFC-606-runtime-contract-json-and-closed-mapped-types/proposal.md)、[RFC-609](../RFC-609-capability-template-owner-designated-adapter/proposal.md)、[RFC-610](../RFC-610-auto-upgrade-receipt-json/proposal.md) | intent 不取 resource-catalog 内部；public 合同的行为类型检测规则；不透明身份句柄；runtime-management 的 JSON 与封闭映射类型；能力模板的 PostgreSQL 归属方经指定 adapter；自动升级回执取发布时的 JSON | 各自的边界用例（指定模块）；全仓：`public-surface-deviations`、`cross-context-internal-file-pairs` 精确清单（RFC-604、606 改检测规则，规则本身带负对照） |
| §14 部署分支 | [RFC-596](../RFC-596-event-channel-neutral-name/proposal.md) | 事件收件箱通道在 integration 业务层改用中立名字，部署模式分支 1 → 0 | `rfc596` 的边界用例（指定文件）；全仓：`deployment-mode-branch-sites` 精确清单 |
| W4-E8 | [RFC-597](../RFC-597-development-automation-required-providers/proposal.md)、[RFC-601](../RFC-601-employee-compositions-required-providers/proposal.md)、[RFC-603](../RFC-603-reconciler-ports-required/proposal.md)、[RFC-607](../RFC-607-requirement-materializer-stated-inputs/proposal.md)、[RFC-614](../RFC-614-launch-upload-admission-required/proposal.md) | development-automation 的可选袋拆为必填的 provider 与按用例的必填端口；需求物化器与 launch 的上传准入必填 | 各自的边界用例（指定模块：development-automation；必填由编译期挡住，另有源码锁） |
| S12 余项 | [RFC-598](../RFC-598-development-automation-stated-composition-inputs/proposal.md)、[RFC-599](../RFC-599-employee-compositions-stated-effects/proposal.md)、[RFC-600](../RFC-600-development-automation-infrastructure-stated-effects/proposal.md)、[RFC-613](../RFC-613-task-run-binding-required/proposal.md) | 装配入参全部显式；员工装配的效果选择与 provider 必填；infrastructure 不替调用方造本机效果；provider 运行期的驱动绑定必填 | 各自的边界用例（指定模块）；全模块：RFC-521 门 |
| S10 余项 | [RFC-608](../RFC-608-repository-facts-scan-selection/proposal.md)、[RFC-612](../RFC-612-source-control-composition-implementations/proposal.md)、[RFC-622](../RFC-622-source-control-binders-into-application/proposal.md) | development-automation 与 source-control 组合层里余下的选择与实现归 infrastructure / application | 各自的边界用例（指定模块）；全模块：RFC-515 门与按模块的 `composition-control-flow-*` 上限 |
| S14 第一步 | [RFC-638](../RFC-638-source-control-credential-family/proposal.md) | `services/repoCredentials.ts` 按层迁入 source-control（`services/` 清空）；development-automation 与 integration 改经各自端口取 source-control 的缓存仓库读取；账户推送凭据路由进 source-control 的 inbound；source-control 的 `public/operations.ts` 与 integration 的 `public/types.ts` 删除；system-operations 用自己的备份准备端口 | `rfc638-source-control-credential-family-boundary`（指定文件与模块：分层、跨 context 读取、装配、限流器构造位置、日志服务名与两个读取实现的行为，带负对照与语料下限 2,500，已登记 guard-manifest）；全仓：RFC-624 共用扫描 `RFC638_RULE`、`legacy-horizontal-files`、`legacy-service-implementations`、`public-surface-deviations`、`off-dag-offered-file-context-pairs` 与 RFC-395 表归属账本 |
| S14 第二步 | [RFC-639](../RFC-639-identity-access-authentication-family/proposal.md) | `auth/` 除 `actor.ts`、`tokenRedaction.ts` 外的 18 个文件离开 legacy（17 个按层迁入 identity-access，数据库句柄兼容入参删除）；五个认证 / 用户 / OIDC 路由与失败页进 identity-access 的 `inbound/http`，读配置改为自声明窄端口；OIDC provider 服务拆分（探测进 infrastructure，经端口注入）；凭据吊销回调必填、模块根不取 `ws/`，挂载与探测经只有转出的 `composition/routes.ts`；public 收口（OIDC 仓储旧债与四个只剩路由在读的符号撤回，`public/commands.ts` 删除）；`cli/` 与 `mcp/server.ts` 改用结构类型 | `rfc639-identity-access-authentication-family-boundary`（指定文件与模块：旧路径、分层、public 收放、拆分与装配，具名判定逐个带负对照；配置端口扫描覆盖整棵 src，语料下限 2,500，已登记 guard-manifest）；全仓：RFC-624 共用扫描 `RFC639_RULE`、`legacy-horizontal-files`、`public-surface-deviations`、RFC-395 横向目录表归属账本、RFC-317 T25 开放 Record 账本、RFC-634 SQLite 内存池纯度、RFC-347 组合根取用方 |
| S14 第三步 | [RFC-640](../RFC-640-http-operation-machinery-into-platform/proposal.md) | `routes/registry.ts`、`routes/operationRoute.ts` 迁入 `platform/http`；新增 `platform/http/requestPrincipal.ts`（platform 读的请求主体四项、上下文键常量），`platform/` 不再取 legacy `auth/`；`routes/operationAuthority.ts` 删除，操作授权改为 identity-access `DirectAuthorityBinding` 的方法（以值转出会越 DAG） | `rfc640-http-operation-machinery-boundary`（旧路径、platform 中立、上下文键单一字面量、授权方法、合成路由上的闸门五种结局与操作记录，带负对照，上下文键扫描覆盖整棵 src，语料下限 2,500，已登记 guard-manifest）；全仓：RFC-624 共用扫描 `RFC640_RULE`、`legacy-horizontal-files`、`context-value-pairs-off-dag`、RFC-634 SQLite 内存池纯度、错误码覆盖语料 |
| S14 第四步 | [RFC-641](../RFC-641-resource-acl-endpoints-into-resource-catalog/proposal.md) | `routes/resourceAcl.ts` 迁入 resource-catalog 的 `inbound/http`，`src/routes/` 不复存在；code-capability 从依赖取挂载函数（调用原样）；按目录读 `routes/` 的用例容忍目录不在；顺带修 RFC-639 漏改的发布注册表认证能力探测 | `rfc641-resource-acl-endpoints-boundary`（旧路径与规则前缀、归位、具名装配、经真实能力模版路由的端点结局，带负对照，已登记 guard-manifest）；全仓：RFC-624 共用扫描 `RFC641_RULE`（旧前缀 `routes/`）、`legacy-horizontal-files`、`api-contract-coverage` 与 ACL 写门守卫的调用原文识别、`rfc578` 发布注册表 HTTP 面兜底 |
| S14 第五步 | [RFC-642](../RFC-642-legacy-actor-retirement/proposal.md) | 退役 `auth/actor.ts`：17 个使用方 context 各在 `application/ports/actor.ts` 声明一次 `Actor = AuthenticatedAuthoritySnapshot`（identity-access public，以类型取），bootstrap bundle 经 providerCore、legacy 文件直接以类型取；`actorOf` / `tryActorOf` 换成 `platform/http` 的泛型取用函数；memory 的组合抽成 application 纯函数，用例夹具进 `tests/helpers/auth/actor.ts` | `rfc642-legacy-actor-retirement-boundary`（旧路径、每 context 一处声明与四个钉死的私有授权别名、取用行为、铸造等价，带负对照，已登记 guard-manifest）；全仓：RFC-624 共用扫描 `RFC642_RULE`、`legacy-horizontal-files`、rfc400 的公开面泄漏判据（改认各 context 的 ports）、rfc305 复核与 role 读者清单、rfc247 的生产投影用例 |
| S14 第六步 | [RFC-643](../RFC-643-token-read-redaction-by-owner/proposal.md) | `auth/tokenRedaction.ts` 按归属拆开：共用规则（遮蔽标记、MCP 记录遮蔽、通道轴、工作流定义读镜头）进 `@agent-workflow/shared`，出口序列化进 resource-catalog 与 task-execution 的 domain（WebSocket 重放经模块根取同一个事件脱敏），`mcp/server.ts` 直接用 platform 的字符串脱敏，identity-access 撤回三个临时 public 值；`auth/` 清空 | `rfc643-token-read-redaction-boundary`（旧路径、每个名字一处声明、接线、对旧实现逐出口对拍，带负对照，已登记 guard-manifest）、shared 的 `token-read-redaction`；全仓：RFC-624 共用扫描 `RFC643_RULE`（旧前缀 `auth/`）、`legacy-horizontal-files`、rfc247 的零调用与接线断言、rfc305 的 identity-access 面与读者清单、rfc448 对齐 RFC-581 ② |
| S14 第七步 | [RFC-644](../RFC-644-mcp-surface-into-platform/proposal.md) | legacy `mcp/` 的 6 个文件原样迁入 `platform/mcp/`：请求主体换成 platform 的 `McpPrincipal`（传输按主体类型泛型），配置换成本目录的读端口；按路径认 `mcp/` 的传输守卫同时认 `platform/mcp/`；工具表与绑定改由 bootstrap 随 OperationCatalog 装配留作余项（RFC-644 design §5） | `rfc644-mcp-surface-into-platform-boundary`（旧目录、依赖面、两个新声明、装配、经真实传输的四种结局与同一主体，带负对照，已登记 guard-manifest）；全仓：RFC-624 共用扫描 `RFC644_RULE`（旧前缀 `mcp/`）、`legacy-horizontal-files`、`transport-to-db` 与 dependency-cruiser `no-transport-to-db` 的射程、rfc305 的 identity-access 与 role 读者清单 |
| S14 第八步 | [RFC-645](../RFC-645-source-termination-mint-port/proposal.md) | integration 在自己的端口声明来源终止能力的铸造函数类型（取 task-execution 的 public 类型），不再以类型取 task-execution 的内部文件；跨 context 内部文件对 2 → 0（第 7 项） | `rfc645-source-termination-mint-port-boundary`（integration 对 task-execution 只取 public、别名一处声明、与铸造函数严格类型相等，带负对照，已登记 guard-manifest）；全仓：`cross-context-internal-file-pairs`、rfc376 与 rfc294-preflight 的两份清单（清空后自检仍双向成立） |
| S14 第九步 | [RFC-646](../RFC-646-public-surface-deviations-closed/proposal.md) | public 面偏差收五条（按 RFC-604～606 的规则与 RFC-402 的具名可调用接口写法：两处函数型成员改方法签名、两个返回值收成 `Promise<void>`、执行权端口改闭合映射类型与具名可调用接口），8 → 3；余下三条（WebSocket 凭据句柄、两处事务句柄）按设计门拆给 RFC-647 | `rfc646-public-surface-deviations-closed-boundary`（全仓偏差恰为余下三条、五处新形状、检测器对每种形状两边都认得，已登记 guard-manifest）；全仓：`public-surface-deviations`、preflight 的 `PUBLIC_SURFACE_DEBT` |
| S14 第十步 | [RFC-647](../RFC-647-websocket-credential-opaque-handle/proposal.md) | identity-access 的 `WebSocketCredential` 改为 platform 的 `OpaqueIdentity`：local 与 crewstation 两个签发方以工厂闭包里的 WeakMap 键自己的凭据数据，不再按形状强转（查不到与原来强转空对象同一结局），`ws/server.ts` 的占位改为可空；public 面偏差 3 → 2 | `rfc647-websocket-credential-opaque-handle-boundary`（双引擎夹具上逐路径对拍两个签发方、查不到句柄的结局、`ws/` 不读凭据字段，带负对照，已登记 guard-manifest）；全仓：`public-surface-deviations`、rfc646 用例的余项清单（改指 RFC-648）、用例助手 `stubRealtimeCredential`（对没签发过的句柄抛错） |
| S14 第十一步 | [RFC-648](../RFC-648-public-transaction-handles-provider-bound/proposal.md) | public 面余下两处事务句柄由提供方绑定：resource-catalog 的技能工件合同按事务类型泛型（实现与装配处绑定 `PersistenceTx`）；source-control 的 scope 授权 participant 改由自己的 composition 构造、bootstrap 经 memory 的目录绑定交入，public 撤回读取器、工厂与读取器类型；public 面偏差 2 → 0（第 6 项完成） | `rfc648-public-transaction-handles-provider-bound-boundary`（声明、装配与双引擎行为对拍，检测器两边与负对照，已登记 guard-manifest）；全仓：`public-surface-deviations`、preflight 的 `PUBLIC_SURFACE_DEBT`（清空）、rfc646 用例（改锁为零） |
| S14 第十二步 | [RFC-649](../RFC-649-websocket-connections-instance/proposal.md) | `ws/` 的 6 条待迁单例改为组合根实例：`createWebSocketConnections()` 持有连接集、撤销代数、关闭顺序、重扫与撤销端口，registry 的过期处理改为连接数据上的生命周期槽；写点经注入拿端口，resource-catalog 与 collaboration 以自有端口宣告 ACL / 成员变更，任务成员操作改由唯一使用方构造；待迁单例 9 → 3 | `rfc649-websocket-connections-instance-boundary`（`ws/` 单例判据为空、撤除名字限定范围扫描、只有唯一组合根以值取并只构造一次、两实例互不相扰与错误出口等行为、负对照，已登记 guard-manifest）；全仓：`module-singleton-exceptions.json`、rfc546、RFC-629 共享池清单、rfc380 按原因断言 |
| S14 第十三步 | [RFC-651](../RFC-651-legacy-test-database-explicit-seam/proposal.md) | 旧测试库的 daemon 令牌放行改为显式测试入参：撤掉 `db/client.ts` 按句柄身份查的模块级登记表与 identity-access 的转接文件，`createAuthRuntimeFor` 收可选的 `legacyDaemonTestAccess`（缺省为假），bootstrap 只经测试接缝转交，测试夹具按 'ready' / 'required' 显式传值；待迁单例 3 → 2 | `rfc651-legacy-test-database-explicit-seam-boundary`（登记表与名字不再出现、双引擎夹具上开关的三种结局、生产写开关恰四处、负对照，已登记 guard-manifest）；全仓：`module-singleton-exceptions.json`、rfc546、RFC-629 规则删除、rfc392 接缝表 |
| S14 第十四步 | [RFC-650](../RFC-650-websocket-into-platform/proposal.md) | WebSocket 协议机制迁入 `platform/websocket/`（按主体 / 权柄泛型、platform 自有合同定型，连接实例非泛型），频道策略表迁入 runtime-management 的 infrastructure（频道声明带 `tokenAccess` 与 `shortCircuitPermission`），授权围栏的判定迁入 identity-access；撤回 identity-access 的两个与 runtime-management 的三个 public 名字；`legacy-horizontal-files` 5 → 0（第 3 项完成） | `rfc650-websocket-into-platform-boundary`（`ws/` 不在、platform 不取模块且无权限字面量与按频道名分支、表的落位与构造、令牌准入与行级旁路、围栏三种结果与抛错、撤回的名字、负对照，已登记 guard-manifest）；全仓：R2 前缀、`transport-to-db`、dependency-cruiser、RFC-624 迁移规则（`ws/`）、commons 账本、约 110 个改路径与 30 个改实质的用例 |
| S14 第十五步 | [RFC-652](../RFC-652-skill-boot-availability-instance/proposal.md) | 技能启动复核改为挂在会话数据库句柄上的实例：`SkillBootAvailability`（闸门一步先清空再启用，后台复核只启用不清空）由 bootstrap 在会话建好之后构造并挂上，消费方每次调用时按句柄取，没挂的句柄不设闸；换 provider 时候选会话不再清空源会话的集合；待迁单例 2 → 0（第 8 项完成） | `rfc652-skill-boot-availability-instance-boundary`（`skillBootVerify.ts` 没有模块级状态、构造与挂载只在 bootstrap 一处且先于组装、双引擎上两句柄互不相扰 / 未挂缺省 / 事务继承 / 先构造后挂、负对照，已登记 guard-manifest）；全仓：`module-singleton-exceptions.json` 的 `pending` 清空、rfc546 族清单为空、RFC-629 清单、P0 突变核心 |
| S16 | [RFC-653](../RFC-653-transaction-effect-gate/proposal.md) | 事务内外发事件的精确门：类型检查器把事务回调里的调用解析到声明，按模块与符号认 WebSocket 广播、已提交事件发布、事实信号、进程、网络、写文件与 git；事务入口 = 原语登记表 + 转交包装的工作表不动点；普通调用逐层跟进、端口承载其绑定实现经普通函数可达的一切但不穿第二个端口；闭合豁免（日志、只在测试环境变量下生效的检查点）；例外清单精确且为空；删去架构报告的启发式 | `rfc653-transaction-effects`（例外清单钉空、伪造项自检、17 条正对照与 10 条负对照、按匹配行的下限，已登记 guard-manifest）；全仓：`rfc629-shared-program-guards`（实测 601 个事务回调、0 条发现）、RFC-294 design §14 与 §3 规则 6；重放累加（2026-12-11 事后补充，`3667c39b`，规则 11）：事务回调不得向回调外的绑定累加（SQLite 写者争用时运行器重放整个回调；RFC-693 设计门 O1 实撞终态人工门清扫翻倍计数、已提交事件把取消的运行列两次），`outerAccumulations` 例外账本精确为空，修复前全仓 10 条（6 个文件）、修复后 0，`tests/transaction-replay-accumulation.test.ts` |
| S17 第一批 | [RFC-654](../RFC-654-te-collab-table-access-batch1/proposal.md) | task-execution 与 collaboration 互读表改经 owner 端口：12 条（人工门文本事件、续跑意图、删除恢复 / 归档 / 恢复快照 / 读模型 / 驱动快照 / 空闲超时读写对方的表）；成员事实另开窄端口，`createTaskExecutionPersistence` 的协作读依赖改为必填的端口记录；评审门归属由 collaboration 读自己的表、task-execution 只答任务所有人；用例内 10 条账本并入 JSON | `rfc654-te-collab-table-access-boundary`（键不回来、负对照、次序与接线锁、必填断言、双引擎对拍原 SQL，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 114 → 112，门的集合 124 → 112） |
| S17 第二批 | [RFC-655](../RFC-655-code-capability-table-access-batch2/proposal.md) | code-capability 读代码托管与仓库事实改经 owner 端口：能力矩阵与仓库端点解析读 integration 的 webhook 端点 / 连接 / 触发器与 source-control 的仓库脱敏 URL 的 4 条，改由 owner 实现（integration 的 `createCodeHostFactQueries`、source-control 仓库身份读的 `redactedUrl`），bootstrap 的 `composeCodeCapabilityCodeHostPorts` 拼成 code-capability 的端口记录交入；删两个无调用方的函数 | `rfc655-code-capability-table-access-boundary`（owner 读对拍原 SQL、经装配函数端到端的矩阵格子、源码锁、扫描与负对照，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 112 → 108） |
| S17 第三批 | [RFC-656](../RFC-656-table-owner-corrections/proposal.md) | 四张表的归属订正：`resource_grants` 归 resource-catalog、`user_repository_transport_credentials` 归 source-control、`lifecycle_alerts` 与 `lifecycle_repair_audit` 归 task-execution（订正 RFC-395 `table-mapping.md` 的推定）；表结构与数据不变，四个只含 owner 元数据边的 epoch-2 history 版本 0021～0024（编译器判据放宽、PostgreSQL 逻辑恢复行桥折 owner 边）；system-operations 的告警读与 Doctor 告警计数改由 task-execution 实现 | `rfc656-table-owner-corrections-boundary`（登记、门、history、接线、双引擎对拍，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 108 → 87）、RFC-401 桥用例、升级矩阵 |
| S17 第四批 | [RFC-657](../RFC-657-distill-membership-event-reads-batch4/proposal.md) | 蒸馏来源、成员探查与已提交事件读改经 owner：memory 的蒸馏两份存储改调 collaboration 的 `ReviewFeedbackSourceQueries`（public 只导出接口）、integration 的投递详情改收成员探查端口（collaboration 的 `taskMembershipProbe`）、collaboration 的投影改调平台 `listCommittedEventPayloadsSince`（表归属门的模块外许可加一条） | `rfc657-distill-membership-event-reads-boundary`（扫描与负对照、锚定的接线锁、必填断言、双引擎对拍原语句，31 种突变全红，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 87 → 80） |
| S17 第五批 | [RFC-658](../RFC-658-launch-members-active-users-batch5/proposal.md) | 启动时的成员种子与活跃用户校验改经 owner：identity-access 的按句柄活跃用户读（系统用户算活跃，事务里调用就交事务句柄）、collaboration 的事务内成员参与者（启动 `seed`、任务房 `addCollaborators`）、恢复读成员用 RFC-654 的成员端口；`TaskExecutionPersistenceDependencies.activeUsers` 必填，两个生产根经 closure 交入 | `rfc658-launch-members-active-users-boundary`（扫描与一次扫描的负对照、11 条必填断言与锚定接线锁、双引擎对拍原语句、卡住任务判定与融合端到端，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 80 → 71） |
| S17 第六批 | [RFC-659](../RFC-659-account-directory-reads-batch6/proposal.md) | 其他模块读账户表改经 identity-access：identity-access 的按句柄账户读 `createAccountDirectoryReads`（与 RFC-658 的活跃用户读并列），collaboration / integration / memory / resource-catalog 各声明窄端口、经 provider core 交入；评审人联表拆成两条；删两个没有调用方的函数 | `rfc659-account-directory-reads-boundary`（扫描与一次扫描的负对照、17 条必填断言与锚定接线锁、双引擎对拍原语句、替身工厂断言五种既有用例漏掉的读，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 71 → 59）、rfc629（RFC-653 转交上限不变） |
| — | **2026-12-06 对账**（[review-2026-12-06](./review-2026-12-06.md)） | 以下为其后关闭的后继：plan §0 第 10 条按这一行之后的行数计 | — |
| S17 第七批 | [RFC-660](../RFC-660-reference-checks-batch7/proposal.md) | 引用检查、定时任务载荷与授权读改经 owner 的读写参与者：integration 的定时任务引用 / 载荷改写 / 停用与代码托管连接行，memory 的仓库组作用域记忆计数与归档，resource-catalog 的授权读与事务内替换；总览计数拆开、组记忆计数不拆（两处声明的差异）；source-control 七个根经 `bootstrap/repositoryWorkspacePorts.ts` | `rfc660-reference-checks-boundary`（扫描与一次扫描的负对照、必填断言与锚定接线锁、双引擎对拍原语句、写随调用方事务回滚，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 59 → 49）、rfc629（RFC-653 转交上限不变） |
| S19 | [RFC-661](../RFC-661-governance-gaps-round2/proposal.md) | 治理补洞第二轮（只改测试）：持久化面（46 + 2 个文件）进分层门、报告与 depcheck，旧 `src/db` 规则保留；传输目录不得从 composition 根取表名；表归属门开账快照收紧为账本哈希、余下 51 条 `removeWhen` 改指批次并以开放后继词表判定；RFC-552 锁去掉 `debt` | `persistence-surface-import` / `application-persistence-type-import`（`module-layer-violations` 0 → 1，`taskSplit.ts`，后继 S15）、持久化面完备性、两份终点正则逐文件比对、`snapshotDelta`、`OPEN_SUCCESSORS`、`tests/helpers/closedTableCrossings.ts`，各带负对照；覆盖：全仓（分层门、`rfc376`、`rfc317`、`rfc552` 都扫全部后端源码） |
| W9-C 第一步 | [RFC-662](../RFC-662-transport-neutral-error-categories/proposal.md) | 错误去 HTTP 状态：`DomainError` 带传输无关的类别（16 个，`platform/errors/errorCategory.ts`）、不带状态，`platform/errors` 不取 Hono；HTTP 状态只由 `platform/http/errorStatus.ts` 一张表给出，处理器迁到 `platform/http/errorResponse.ts`；跨版本的格式保留数字状态、在边界换算；`declaredErrorCode` 按类别查表 | `rfc662-transport-neutral-error-categories-boundary`（无 Hono / 无状态成员、唯一映射表与读者清单、HEAD 冻结的“码 → {状态: 构造点数}”预言、边界往返与线上对拍，各带负对照，已登记 guard-manifest）；覆盖：全仓（语料下限 3,500） |
| W9-C 第二步 | [RFC-663](../RFC-663-task-command-operation-context/proposal.md) | 任务命令带上操作上下文：启动（JSON / multipart / agent / workgroup）、取消（含级联）、恢复、节点重试（含仓库准备分支）、同步工作流在路由处创建 `CommandContext`，经 `TaskRouteOperations` 传入；命令事务里写的任务 / 节点已提交事件填 `correlationRef` / `causationRef`（既有列），重试与恢复的生成连回请求；每个命令一行结构化日志（成功与失败）；内部调用方显式传 `null` | `rfc663-task-command-operation-context-boundary`（声明、约定的三 id 单元用例、日志、组合、仓库准备分支源码锁、两个 provider 经 HTTP 与 MCP 的行为，已登记 guard-manifest）；`rfc165` / `rfc164` 的创建事件身份断言；覆盖：指定范围（任务入站命令的行为用例与源码锁，不扫语料） |
| S17 第八批 | [RFC-664](../RFC-664-employee-workspace-repo-location-batch8/proposal.md) | development-automation 里只碰 digital-employee 表的两份持久化原样迁回 digital-employee（模块根导出），DA 保留不读表的适配；仓库路径 / 地址经 source-control 的 `localPath` / `redactedUrl`；doctor 的密封 URL 经 system-operations 端口、source-control 实现；新装配 `bootstrap/developmentEmployeeStores.ts` | `rfc664-employee-workspace-repository-location-boundary`（只扫改动文件的负对照、必填断言与锚定接线锁、双引擎对拍原语句、审批事实变更通知与事务回滚、doctor 端到端，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 49 → 38，“S17 第 8 批”出开放后继词表） |
| S17 第九批 | [RFC-665](../RFC-665-recovery-events-maintenance-stores-batch9/proposal.md) | task-execution 读写恢复事件改经 system-operations 的 `createRecoveryEventRows`（按持有的句柄绑定，归档读在快照事务上）；`platform/persistence` 的维护状态与运行记录 store 原样迁入 system-operations，事件归档 store 拆两半由 `bootstrap/eventsArchiveStore.ts` 拼合，development-automation 经自有端口取维护状态；不改 owner | `rfc665-recovery-events-maintenance-stores-boundary`（两份账本、平台端口不引用表不取模块、必填断言与锚定接线锁、双引擎对拍原语句，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 38 → 33、横向账本 2 → 0，“S17 第 9 批”出开放后继词表） |
| S17 第十批 | [RFC-666](../RFC-666-single-crossings-batch10/proposal.md) | 六对 context 之间 8 条单条跨越：语句原样迁入 owner（resource-catalog 的运行时测试过渡、插件路径读、融合技能读；memory 的作用域读；runtime-management 的运行时档案读与可用性查询），消费方以自有端口取、必填；身份停用的过渡仍在用户访问重放的原位置，OIDC 与首见开户改调不含过渡的重放；agent 运行时查询由默认值改为必填并在四个根接上 | `rfc666-single-crossings-boundary`（只扫改动文件的负对照、必填断言与锚定接线锁、双引擎对拍原语句与重放次序，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 33 → 25，“S17 第 10 批”出开放后继词表） |
| S17 第十一批 | [RFC-667](../RFC-667-acl-roster-owner-contributions-batch11/proposal.md) | resource-catalog 的 `ACL_TABLES` 名册只留本域六张表；development-automation 与 code-capability 的五个 ACL 类型经 `resourceAclContributions` 端口由 owner 提供读写参与者（语句原样迁入 owner），`bootstrap/resourceAclContributions.ts` 汇总；能力模板的包读经 RFC-609 的 owner 臂 | `rfc667-acl-roster-owner-contributions-boundary`（名册只含本域表、编译期类型划分、必填断言与锚定接线锁、双引擎对拍原语句与 ACL 读写全流程，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 25 → 18，“S17 第 11 批”出开放后继词表） |
| S18 第一步 | [RFC-668](../RFC-668-realtime-topics-owner-instances/proposal.md) | `platform/websocket` 只留机制（`TypedBroadcaster` 不再导出、`RealtimeTopic` / `RealtimeTopicFamily`）；除 task / tasks-list 外 11 个频道的键与上下文类型归 owner（runtime-management 3、resource-catalog 3、memory 2、integration / intent / source-control 各 1），实例由 `bootstrap/realtimeTopics.ts` 每个守护进程应用构造一次，交给频道表、发布方与应用句柄；`registry.ts` 的投递上下文改为表的类型参数；发布方改为必填输入（删工作组事件与批量导入两处单例回落），内建工作流目录移到资源目录模块包 | `rfc668-realtime-topics-owner-instances-boundary`（platform 词汇、构造与锚定接线锁、经真实装配逐字节对拍帧、两个应用不串，已登记 guard-manifest）；`architecture/rfc653-transaction-effects` 夹具加经主题发布的三个正对照；覆盖：全仓（语料下限 3,000） |
| S18 第三步之一 | [RFC-670](../RFC-670-route-declared-operation-ids/proposal.md) | MCP 绑定的 75 个兼容操作 id 由 9 个 owner 在自己的路由处声明：路由元数据带纯值引用（`HttpOperationRef { id, method, path }`，`RouteMeta.operation` 用 `NoInfer<P>`），`registerRoute` 校验后以 `compatibility` 声明；各 owner 的 `operationRefs.ts` 与路由同目录；操作目录不再依赖 import 顺序，删用例预加载；绑定表照旧声明同一批 id（相同即空操作），随第三步之二离开 platform | `rfc670-route-declared-operation-ids-boundary`（75 行归属、引用只在 owner 文件构造且只被同目录路由取用、两种加载顺序目录逐项相同、负对照、绑定表与工具依赖闭包，已登记 guard-manifest）；`rfc447` / `rfc578` / `rfc579` / `rfc580` / `rfc588` 只多认同目录的 `operationRefs`；覆盖：全仓（语料下限 3,000） |
| S18 第二步之一 | [RFC-669](../RFC-669-task-topic-owner-instance/proposal.md) | task 频道的键与主题工厂归 task-execution（`createTaskRealtimeTopic`），实例由组合根每个应用构造一次，交给频道表、生命周期投影器、会话的协作投影器、节点状态（参与者每应用构造一个端口，驱动选项与 owners 下发，两个部署选择层的运行族每次驱动取端口；包装器与工作组钩子直接经主题发）、协作草稿 / 追问 / 运行机制与工作组房间；端口字面量带 `satisfies`，删 `saveClarifyDraft` 回落；platform 删 task 的键与实例 | `rfc669-task-topic-owner-instance-boundary`（platform 词汇、32 处锚定接线、经真实装配对拍 HEAD 的 21 帧含列表与任务交错、两个运行族的端口、两个应用不串、负对照，已登记 guard-manifest）；`architecture/rfc653-transaction-effects` 夹具加经主题族发布的正对照；覆盖：全仓（语料下限 3,000） |
| S18 第二步之二 | [RFC-671](../RFC-671-tasks-list-topic-websocket-exit/proposal.md) | tasks-list 主题归 task-execution、实例由组合根每个应用构造一次，交给频道表与九处发布方；三个受众上下文类型归 runtime-management（频道表读）；告警帧只由两个写法函数发（通知对象每应用一个，会话的维护增量直接调写法函数）；collaboration 成员端口多 `announceMembersChanged`；platform 删最后的单例、`resetBroadcastersForTests` 与 `TypedBroadcaster.reset`，`registry.ts` 对频道目录泛型（`server.ts` 不动）；`rfc629` 两份清单删 `broadcaster.ts`；S18 退出门的 WebSocket 部分达成 | `rfc671-tasks-list-topic-websocket-exit-boundary`（退出门判据、30 处锚定接线、经真实装配对拍 HEAD 的帧含投递上下文、组合好的应用经 HTTP / 启动恢复 / 自动修复 / 成员变更发到它交出的主题、负对照，已登记 guard-manifest）；`rfc668` / `rfc669` 守卫的单例棘轮归零；覆盖：全仓（语料下限 3,000） |
| S18 第三步之二 | [RFC-672](../RFC-672-mcp-tools-owner-contributions/proposal.md) | MCP 50 个具名工具与 11 个资源 kind 归 owner（`inbound/mcp/`，development-automation 为 `infrastructure/mcp/`），各经 `composition/mcp.ts` 转出；`bootstrap/mcpToolContributions.ts` 按 HEAD 顺序汇总（通用工具点名 kind 的文字与组合工具的他 owner 引用由 bootstrap 交入），`daemonHttpComposition` 每个应用汇总一次、`createComposedApp` 挂路由后登记并对照目录校验；platform/mcp 只留机制，绑定表静态表与加载期登记删除；resource-catalog 补 30 个描述符引用；S18 退出门的 MCP 部分达成 | `rfc672-mcp-tools-owner-contributions-boundary`（退出门判据、owner 独占定义与导入规则、汇总调用点与顺序、对拍 HEAD 的每工具 / 每 kind / 每组权限哈希、登记与汇总的负对照，已登记 guard-manifest）；`rfc670` 守卫随绑定表删除改写；覆盖：全仓（语料下限 3,000）。Done 之后：工具表改在组合时登记，使 `tests/rfc247-api-docs.test.ts` 两例依赖随机顺序，RFC-677 的后继 run 48361725096（种子 61522）暴露、`cfcbdeb6` 修复（review-2026-12-09 F42） |
| S18 第四步 | [RFC-673](../RFC-673-singleton-census-const-instances/proposal.md) | 单例普查改用新判据（任意名字的导出改写函数、经别名 / 循环变量 / 回调 / 元素读的写、容器与生命周期动词、运行期被写或按值导入的有状态实例），实测 28 → 235 条（例外 203、待迁 32）；待迁 7 族归新立的 S20；platform 的 reset 钩子只在注册表或例外里；`rfc629` 的有效集合不变；S14 补注、`rfc652` 收窄；S18 退出门全部达成 | `rfc673-singleton-census-boundary`（platform 钩子规则、注册表清单、普查各形状与“不算写”的夹具、负对照，已登记 guard-manifest）；`rfc546`（类别、族、封闭的 `OPEN_SUCCESSORS`、上限）；`rfc629`（`POOL_SAFE_SINGLETON_FILES`）；覆盖：全仓（语料下限 3,000） |
| S15 第一批 | [RFC-674](../RFC-674-task-membership-use-cases-application/proposal.md) | collaboration 的任务成员用例与闸门进 `application/taskMembership.ts`、规则进 `domain/membersReplacement.ts`；成员存储端口（事务体逐字留在 `infrastructure/taskMembershipStore.ts`）、评审 FIFO 锁端口；账户读复用 RFC-659 的端口，`composeTaskMembershipOperations` 五参数；`taskCollab.ts` 与三个死导出删除；清偿 S17 的 `users`（`taskCollab.ts`，模块账本 18 → 17） | `rfc674-task-membership-use-cases-application-boundary`（迁移与退出门、分层、用例与事务顺序、跨越关闭、两个引擎上账户读对拍与 `added_by`，已登记 guard-manifest）；`rfc317-table-ownership`（模块 JSON 账本 18 → 17）；覆盖：全仓（语料下限 3,000） |
| S15 第二批 | [RFC-675](../RFC-675-task-repair-use-cases-application/proposal.md) | task-execution 的任务修复用例进 `application/taskRepair.ts`（`createTaskRepairOperations`）、自动修复命令进 `application/recovery/autoRepair.ts`、选项规则进 `domain/repairOptions.ts`；修复存储端口 9 个方法（语句逐字留在 `infrastructure/taskRepairStore.ts`，不开事务），审计 id 与时间由用例铸造；旧的两个 infrastructure 文件删除 | `rfc675-task-repair-use-cases-application-boundary`（迁移与退出门、分层、写的顺序、存储只读本域表，已登记 guard-manifest）；allowTerminal 账本、转移表预言、选择语义账本、RFC-359 P0 变异清单随文件移动；覆盖：全仓（语料下限 3,000） |
| S17 收门 | [RFC-676](../RFC-676-task-visibility-membership-fragment/proposal.md) | 任务可见性的成员子查询（同语句片段）与成员行读由 collaboration 构造（`infrastructure/taskMembershipSubquery.ts`）、经 composition 交出，task-execution 在 `taskAuthorization.ts` 声明类型、保留规则，bootstrap 把实现作为入参交给列表页 / `/api/tasks` / 概览 / 子任务 / 门读与徽标条件 / 过程事实 / 实时受众 / 工作组任务房；`canActOnTask` 归 collaboration 的 `hasActingMembership`，撤两个授权工厂与六个 public 授权类型；S17 不设读模型登记；清偿 `taskAuthorization.ts` 的一条（模块账本 17 → 16） | `rfc676-task-visibility-membership-fragment-boundary`（跨越关闭、子查询一处、类型与编译期锚点、锚定接线、public 不导出、两方言 SQL 对冻结构造器逐字、双引擎行为，负对照与 18 种变异，已登记 guard-manifest）；`rfc317-table-ownership`（模块 JSON 账本 17 → 16，“S17 收门”出开放后继词表）、`rfc359-w57`（两处来源）；覆盖：全仓（语料下限 3,000） |
| S17 第十二批之一 | [RFC-677](../RFC-677-workgroup-requeue-participant/proposal.md) | collaboration 自治撤销反问时把停靠指派重排队的那条 UPDATE 原样迁入 task-execution 的事务内参与者（`humanGateTaskParticipants.ts` 的闭包工厂，接口在 `public/participants`），经 composition 交出、bootstrap 绑进 collaboration 的 `TaskExecutionParticipantBindings`；collaboration 在原事务、原顺序调用；与房间的集合式重排队不合并 | `rfc677-workgroup-assignment-requeue-participant-boundary`（只读改动文件的负对照、锚定接线与每轮顺序、两个引擎上对拍冻结语句与撤销的落库 / 帧 / 语句序列、外层回滚、停靠运行已离开 awaiting_human 时仍重排队且经 bootstrap 组合的绑定，已登记 guard-manifest）；全仓：`rfc317-table-ownership`（模块 JSON 账本 16 → 15）、`rfc217` T6 |
| S17 第十二批之二 | [RFC-678](../RFC-678-workgroup-task-room-into-task-execution/proposal.md) | 工作组任务房整体并入 task-execution：基础设施（持久化与七个命令 / 三个查询，逐字，事务原语换 `withTaskExecutionSerializable`）、驱动与合同、在岗用户适配、投影（domain）、端口（含鉴权类型，`ports/actor.ts` 保持 RFC-642 形状）、装配、HTTP 路由与 8 个操作引用（id 不变）、7 个 MCP 工具（装配次序不变）；resource-catalog 只留代理可见性校验（`infrastructure/workgroupRoomAgentVisibility.ts`，事务内工厂）与动态工作流复核 / 另存，按 task-execution 的端口结构实现、bootstrap 交入；task-execution public 撤回六个房间参与者类型；最后一条 required SPI 绑定（`workgroup-task-room-provider`）连同门里的豁免机制退役；偏离 1（命令文件逐字进 infrastructure，拆进 application 交 S15） | `rfc678-workgroup-task-room-into-task-execution-boundary`（跨越关闭、落位与 resource-catalog 只交两个实现、SPI 退役、public 撤回、接线与从语法树读的挂载位置、编译期 `satisfies`、操作引用与路由元数据与 HEAD 相同、MCP 七行与次序、两个引擎上对 HEAD 黄金的行为，负对照与设计门 23 种变异全红，已登记 guard-manifest）；`rfc164-workgroup-room` 补邀请中 / 已停用账户被拒两例；全仓：`rfc317-table-ownership`（模块 JSON 账本 15 → 6，“S17 第 12 批”出开放后继词表）、`rfc624`（登记 RFC-678 规则）、`rfc294Gates` / `rfc376`（SPI 豁免删除）、`rfc305`（房间端口文件取 identity-access 鉴权类型一行） |
| S15 第三批 | [RFC-679](../RFC-679-workgroup-room-use-cases-application/proposal.md) | 工作组任务房的七个命令与三个查询（连同提交后的事实变更、帧、驱动与遣散人类成员后的补跑）进 task-execution 的 `application/workgroup/`（`taskRoomCommands.ts`、`taskRoomQueries.ts`、`taskRoomLoad.ts`），纯规则（五个请求模式、`parseConfig`、提及、遣散重排队的卡与去向）进 `domain/workgroup/roomRules.ts`；`infrastructure/workgroupTaskRoom.ts` 只留事务运行器与事务内房间会话（17 个成员，各为 HEAD 的一条语句，读方法返回查询本身）；三个旧文件删除、不留转出；RFC-678 偏离 1（C10）了结 | `rfc679-workgroup-room-use-cases-application-boundary`（落位与退役名、分层、语句只在会话、逐操作的事务形状 / 时钟与 id / 调用数 / HEAD 次序锚点、只有会话点名四张表，负对照，已登记 guard-manifest）、`rfc679-workgroup-room-rules`（纯规则）、`rfc679-workgroup-room-session-handover`（交给会话与参与者的值）；RFC-678 ⑧ 的 HEAD 黄金不重录、两个引擎通过；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——新守卫（语料下限 3,000）、`rfc624`（登记 RFC-679 规则）；指定文件——`rfc217` G5（只数点名的房间文件，模式分支 3 → 2；review-2026-12-09 F48 订正） |
| — | **2026-12-09 对账**（[review-2026-12-09](./review-2026-12-09.md)） | 以下为其后关闭的后继：plan §0 第 10 条按这一行之后的行数计 | — |
| S17 第十三批 | [RFC-680](../RFC-680-development-adapter-definition-rows-batch13/proposal.md) | integration 的开发适配器定义存储（两张表的全部语句、撞名分类与两个 409、发布事务、ACL identity）逐字迁入 development-automation 的 `infrastructure/developmentAdapterDefinitionRows.ts`，结构化实现 integration 的 `DevelopmentAdapterStore`；integration 声明工厂端口（`application/ports/developmentAdapterDefinitions.ts`），八个组合函数以必填入参取工厂，bootstrap 五处生产装配点交入 owner 工厂；工具连接读取改为经端口的适配；`integration/infrastructure/developmentAdapterStore.ts` 删除、不留转出；清偿 W4-E8 名下 4 条（模块账本 6 → 2） | `rfc680-development-adapter-definition-rows-boundary`（覆盖：指定文件——账本与开放后继、只读改动文件的跨越与负对照、编译期必填、锚定的 bootstrap 接线、两个引擎上对内联的 HEAD 语句对拍：SQL / 绑定值 / 次序 / 返回值 / 错误 / 行与句柄、撞库分类与 ACL 句柄的探针；已登记 guard-manifest，加入推送 PostgreSQL 门）；全仓：`rfc317-table-ownership`（模块 JSON 账本 6 → 2，`RFC-294 W4-E8` 出开放后继词表）、`rfc624`（登记 RFC-680 规则） |
| S15 第四批之一 | [RFC-681](../RFC-681-task-route-commands-application/proposal.md) | task-execution `infrastructure/taskRouteOperations.ts` 的命令用例（重试节点与续跑安全、同步工作流连同七道门与预览、人工执行门、可见工作流读取）进 `application/taskRoutes/`（`retryNode.ts`、`syncWorkflow.ts`、`taskRouteGates.ts`），纯规则进 `domain/taskRetry.ts`；端口 `application/ports/taskRouteCommands.ts`（事务内会话九个成员、运行器三处内联转交 HEAD 的原语、事务外的读、回滚效应、提交后发布）由 `infrastructure/taskRouteCommandSession.ts` 实现，四笔事务的回调仍内联在用例里、每个 404 / 409 仍在回调里抛；`application/ports/taskSplit.ts` 删除（行类型进 `domain/taskCreationRows.ts`），`module-layer-violations` 1 → 0；读投影、工厂与 `doc_versions` 跨越留给 RFC-682 | `rfc681-task-route-commands-application-boundary`（落位、分层、语句只在会话、事务形状、逐用例的次序锚点、时钟与 id、错误构造点、提交后次序，负对照，已登记 guard-manifest）、`rfc681-task-route-command-goldens`（两个引擎的入库黄金：HEAD 录、候选重放）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc376`（`module-layer-violations` 上限 0）、`rfc629`（RFC-653 下限收紧到 604 / 171 / 70 / 25）、`rfc624`（登记 RFC-681 规则）；指定文件——新守卫与入库黄金 |
| S15 第四批之二 | [RFC-682](../RFC-682-task-route-queries-application/proposal.md) | task-execution `infrastructure/taskRouteOperations.ts` 余下的读用例（访问门与成员面板、multipart 启动、节点运行投影、事件与 stdout 的运行归属门、diff、内建候选工作流读）与工厂进 `application/taskRoutes/`（`taskRouteQueries.ts`、`taskRouteOperations.ts`）；读端口 `application/ports/taskRouteReads.ts`（13 个成员：整段投影交回，其余各为 HEAD 的一条语句、交回查询本身）由 `infrastructure/taskRouteReads.ts` 实现，composition 的 `composeTaskRouteOperations` 只装配；节点运行投影对 `doc_versions` 的直读改经 collaboration 实现的澄清导航 SPI（`reviewDocumentVersions`，非 async、保住 `Promise.all` 的开始次序），清偿 S17 一条（模块账本 2 → 1）；旧文件删除、不留转出 | `rfc682-task-route-queries-application-boundary`（落位、分层、语句只在读适配、装配只装配、错误构造点、门的次序、单飞，负对照，已登记 guard-manifest）、`rfc682-task-route-read-goldens`（两个引擎的入库黄金：HEAD 录、候选重放，遮蔽工具链文案）、`task-diff-budget-branches`（多仓 diff 的 1 MiB 预算分支，实现门补）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc317-table-ownership`（模块 JSON 账本 2 → 1）、`rfc624`（登记 RFC-682 规则）；指定文件——新守卫与入库黄金；Done 之后（2026-12-11）：夜间共享 PostgreSQL 批里 N01 的首个调用少一条澄清历史索引的血统读（索引按进程缓存、守护进程启动时预热），黄金在录制前照启动预热、N01 首个调用重录（design §8，修复 `2bc5a5cf`） |
| S15 第五批之一 | [RFC-683](../RFC-683-clarify-answer-chain-application/proposal.md) | collaboration 的澄清答复链进 application：作答落定（`application/clarify/sealRound.ts`，一笔事务取事务内会话 `ClarifySealSession`，16 个成员各为 HEAD 的一次调用，回调与 7 个拒绝内联在 application）、自动派发（`application/clarify/autoDispatch.ts`：快捷决定通道、整轮派发、提交后收敛与调度节拍的延后派发，取 21 个成员的读端口 `ClarifyAutoDispatchReads` 与依赖，锁 A ⊃ 锁 B、`finally` 发布原样）与重跑账本规则（`application/clarify/rerunLedger.ts`），派发结果合并与快照取节点进 `domain/clarifyDispatchMerge.ts`；语句在 `infrastructure/clarify/{sealStore,autoDispatchStore}.ts`；按操作读已提交事件改经平台的 `listCommittedEventPayloadsByOperation`（语句逐字），S17 模块账本 1 → 0、`INITIAL_DEBT` 与 `OPEN_SUCCESSORS` 清空（S17 Done）；三个旧文件删除、不留转出 | `rfc683-clarify-answer-chain-application-boundary`（落位、分层、语句只在存储、事务形状、次序与锁序、时钟与 id、错误构造点、延迟 import、平台读双引擎对拍、S17 退出门，负对照，已登记 guard-manifest）、`rfc683-clarify-answer-chain-goldens`（两个引擎的入库黄金：13 个场景、HEAD 录、候选重放；实现门补工作组成员按分片自回滚、整轮落定的空白补齐与缺澄清节点按 isolated 回滚）、`rfc683-clarify-dispatch-merge-domain`（合并的排序与延后归属）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc317-table-ownership`（模块 JSON 账本 1 → 0、`OPEN_SUCCESSORS` 为空）、`rfc624`（登记 RFC-683 规则）；指定文件——新守卫与入库黄金 |
| S15 第五批之二 | [RFC-684](../RFC-684-clarify-round-open-application/proposal.md) | collaboration 的澄清余部进 application：开轮（`application/clarify/openRound.ts`，连同同轮门运行查找）、设计者重跑就绪（`designerReadiness.ts`，判定规则进 `domain/clarifyDesignerRerunReadiness.ts`）、交叉澄清短路（`crossClarifyShortCircuit.ts`）、工作组的实时反问许可与自治撤销（`workgroupClarify.ts`）；短路与撤销两笔事务取事务内会话（运行器 `ClarifyRoundTransactions` 内联转交 HEAD 的原语，会话成员各为 HEAD 的一次调用），根句柄上的读取 10 个成员的读端口 `ClarifyRoundReads`（两个轮次投影交回 DTO），停门经新端口 `HumanGateParkPort`（RFC-687 复用），实时帧经广播依赖；语句在 `infrastructure/clarify/roundStore.ts`；`clarify/service.ts` 与 `collaborationWorkgroupClarify.ts` 删除、不留转出 | `rfc684-clarify-round-open-application-boundary`（落位、分层、语句只在存储、事务形状、次序锚点、时钟、错误构造点、机制适配的 import 方式，负对照，已登记 guard-manifest）、`rfc684-clarify-round-open-goldens`（两个引擎的入库黄金：18 个场景、HEAD 录、候选重放，一个场景一个撤销世界）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc624`（登记 RFC-684 规则）；指定文件——新守卫与入库黄金 |
| S15 第六批之一 | [RFC-685](../RFC-685-review-decision-application/proposal.md) | collaboration 的评审决定进 application：`application/review/reviewDecision.ts`（准备、准入、幂等重放、批准 / 重跑计划、旧门修订号补登、一笔决定事务与提交后的屏障与发布），纯规则与结构化行类型、行映射进 domain（`reviewDecisionRules.ts`、`reviewDocumentRows.ts`）；决定事务取事务内会话（运行器 `ReviewDecisionTransactions` 内联转交 HEAD 的 `transaction` 与 `snapshotRead`，会话成员各为 HEAD 的一次调用），根句柄上的读取 10 个成员的读端口，节点键锁与正文读取各立端口（RFC-686 / 687 复用）；语句在 `infrastructure/review/reviewDecisionSession.ts`（评论读与正文读另立文件），决定命令适配只延迟 import 一个入口（`reviewDecisionEntry.ts`，等待次数同 HEAD）；`review.ts` 4,709 → 2,957 行，回滚计划的 infrastructure 包装删除 | `rfc685-review-decision-application-boundary`（落位、分层、语句只在会话与读端口、事务形状、次序锚点、时钟、错误构造点、RFC-633 按文件登记、适配的单入口与等待次序，负对照，已登记 guard-manifest）、`rfc685-review-decision-goldens`（两个引擎的入库黄金：44 个场景、HEAD 录、候选重放）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc624`（登记 RFC-685 规则）；指定文件——新守卫与入库黄金 |
| S15 第六批之二 | [RFC-686](../RFC-686-review-route-operations-application/proposal.md) | collaboration 的评审路由操作与重跑提示上下文进 application：`application/review/reviewQueries.ts`（列表、详情、版本、文档详情、轮次）、`reviewComments.ts`（评论增 / 改 / 删与可写判定、多文档选择）、`reviewPromptContext.ts`（重跑提示上下文与兄弟输出块）；评论与选择的四笔事务取事务内会话（运行器内联转交 HEAD 的 `databaseSessionFor(db).transaction`，会话 10 个成员各为 HEAD 的一次调用），根句柄上的读取 20 个成员的读端口（列表的两个参与者读照 HEAD 分块），节点键锁、评论存储与正文读取取 RFC-685 抽出的，依赖拆为路由依赖与按请求的正文依赖；语句在 `infrastructure/review/reviewRouteStore.ts`，路由适配的 `reviews.*` 与运行期机制的提示上下文各只延迟 import 一个入口（`reviewRouteEntry.ts`、`reviewPromptContextEntry.ts`），徽标计数作读模型自成 `pendingReviewCount.ts`、单独延迟载入；三个只在文件内用的导出去掉 `export`，两个与路由合同重复的类型退役；`review.ts` 2,957 → 1,425 行、只余派发 | `rfc686-review-route-operations-application-boundary`（落位、分层、语句只在存储、事务形状与 HEAD 次序、节点锁先于第一个 await、时钟与 id、错误构造点、读的次序与分块、两处适配的单入口与徽标的单独载入、RFC-633 写后紧跟事件，负对照，已登记 guard-manifest）、`rfc686-review-route-operations-goldens`（两个引擎的入库黄金：15 个场景、每个引擎 135 次调用、HEAD 录、候选重放）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc624`（登记 RFC-686 规则）；指定文件——新守卫与入库黄金 |
| S15 第六批之三 | [RFC-687](../RFC-687-review-dispatch-application/proposal.md) | collaboration 的评审派发进 application：`application/review/reviewDispatch.ts`（派发：任务键锁、快照读、三笔写事务〔T2 的刷新 / 复用 / 铸新与回调里的旧刷新 409，T3、T4〕、准备 → 停门 → 收尾、两处自动批准逐字随迁；最新评审运行的挑选、上游端口种类、上一轮、文档版本的创建先写文件后取号）；读端口 11 个成员、存储两条根句柄写（`insertDocumentVersion` 带 RFC-633 提示）、快照会话与写事务会话（参与者经取用器先取后调；空源刷新的两条写合成一个发提示的成员），运行器内联转交 HEAD 的 `snapshotRead` 与 `withTaskExecutionWrite`；停门取 RFC-684 的端口（时钟改为可选，评审照 HEAD 不传），命令上下文照 HEAD 的两处造；语句在 `infrastructure/review/reviewDispatchStore.ts`，运行期机制只延迟 import 一个入口（`reviewDispatchEntry.ts`）；`review.ts` 删除——评审一族收口 | `rfc687-review-dispatch-application-boundary`（落位、单入口、分层、存储与会话形状、事务形状、锁、参与者先取后调、停门不带时钟、命令上下文两处、文件先写后取号、时钟与 id、错误与结果码、RFC-633 两处提示，负对照，已登记 guard-manifest）、`rfc687-review-dispatch-goldens`（两个引擎的入库黄金：31 个场景、每个引擎 40 次调用、HEAD 录、候选重放）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc624`（登记 RFC-687 规则）；指定文件——新守卫与入库黄金 |
| S15 第十一批 | [RFC-693](../RFC-693-clarify-remainder-application/proposal.md) | collaboration 的澄清余部进 application：快捷决定的重放与准备 `application/clarify/clarifyDecision.ts`（读端口两条、8 个成员的会话在落定事务上开——决定参与者在内联的 `acceptTx` 里、过时检查之后经 `session(sealed.tx)`），终态人工门清扫 `application/humanGateTerminalSweep.ts`（读之后造人工门参与者、总是提交后发布），草稿保存 `application/clarify/clarifyDraft.ts`（持轮次、读轮次、4 个拒绝、写入；答案写入端口的 `saveDraft` 从问题咨询锁起逐字在调用方事务上；路由适配只这一处延迟载入 `clarifyDraftEntry`），追问存储的判定 `application/clarify/clarifyFollowupStore.ts`，工作组反问许可 `isWorkgroupClarifyAskAllowed`（照旧取 task-execution 公开的领导节点 id）；`infrastructure/clarifyDecision.ts` 删除 | `rfc693-clarify-remainder-application-boundary`（落位、分层、语句只在存储与写入协议、每个会话与依赖工厂绑定的句柄、决定会话在落定事务上开、运行器与发布、时钟 / id / 错误点、RFC-633 提示、许可规则与领导节点 id，负对照，已登记 guard-manifest）、`rfc693-clarify-remainder-goldens`（两个引擎的入库黄金：25 个场景、每个引擎 71 次调用、HEAD 录、候选重放；S05 在随后的重放修复 `3667c39b` 后重录）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异、实现门 62 个变异 61 个在推送上被抓（余 1 个等价）；覆盖：全仓——`rfc624`（登记 RFC-693 规则）；指定文件——新守卫与入库黄金 |
| S15 第八批 | [RFC-692](../RFC-692-task-cancel-delete-application/proposal.md) | task-execution 的任务取消与删除进 application：取消 `application/taskCancel.ts`（预约在第一个 await 之前同步、外层最多 8 次的重试循环与预算、只在 `task-cancel-raced` 上重试、停止等待与级联在释放之后、跨尝试的闭包状态照 HEAD；10 个成员的事务内会话、运行器内联转交 `withSerializableTaskExecution`；参与者的 `cancel` 改调用例），删除 `application/taskDeletion.ts`（写信号量 finally 释放、认领、一笔事务、清理、帧；4 个成员的会话、参与者整体交回），清理计划类型进 `domain/taskDeleteCleanupPlan.ts`；语句在 `infrastructure/taskCancelStore.ts` 与 `taskDeletionStore.ts`；`taskDelete.ts` 删除 | `rfc692-task-cancel-delete-application-boundary`（落位、分层、语句只在存储、运行器一处转交、预约第一条且同步、重试循环与预算、跨尝试的闭包状态、次序锚点、按调用计数、时钟与计时器、按函数的错误点、信号量 finally、清理之后的帧、参与者与组合的绑定，负对照，已登记 guard-manifest）、`rfc692-task-cancel-delete-goldens`（两个引擎的入库黄金：21 个场景、每个引擎 46 次调用、HEAD 录、候选重放；实现门补的 D07 在建受众之后注入写争用）；RFC-328 账本给取消存储一个显式块保持 HEAD 的分类；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异（含 HTTP 与 MCP）、实现门 40 个变异全部在推送上被抓；覆盖：全仓——`rfc624`（登记 RFC-692 规则）；指定文件——新守卫与入库黄金 |
| S15 第十批 | [RFC-695](../RFC-695-child-fusion-launch-application/proposal.md) | task-execution 的子任务与融合启动进 application：`application/launch/childTaskLaunch.ts` 与 `fusionEngineTasks.ts`（工厂名照旧），一个可串行化运行器（内联转交 `withSerializableTaskExecution`）、13 个成员的事务内会话、3 个成员的融合读端口（根句柄）；祖先链在回调里算、锁去重排序后在准入之前、取号在事务之前、清理状态在发布之前、发布在提交之前，逐字；仓库挂载的编解码移入 `domain/taskRepositoryCodec.ts`，子任务里宿主快照的副本删除；两处接线取 `createX(createXDependencies(…))`；语句在 `infrastructure/taskLaunchStore.ts`；三个 infrastructure 文件删除 | `rfc695-child-fusion-launch-application-boundary`（落位、接线、分层、存储形状、子任务与融合的次序、取号、回调不碰清理状态、按函数的错误点，负对照，已登记 guard-manifest）、`rfc695-child-fusion-launch-goldens`（两个引擎的入库黄金：25 个场景、每个引擎 64 次调用、HEAD 录、候选重放）；RFC-328 账本给启动存储一个显式块；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异（含融合路由）、实现门 48 个变异全部在推送上被抓；覆盖：全仓——`rfc624`（登记 RFC-695 规则）；指定文件——新守卫与入库黄金 |
| S15 第九批 | [RFC-694](../RFC-694-task-resume-retry-application/proposal.md) | task-execution 的任务续跑、repo 准备重试与 RFC-681 留下的两个守卫进 application：续跑 `application/taskResume.ts`（名字照旧）、重试 `application/repositoryPreparationRetry.ts`、历史可执行检查 `application/taskHistoryExecutable.ts`、触发器预检只在 `taskRouteGates.ts`；一个运行器（可串行化与快照读各内联转交一次）、续跑与重试共用的准入会话（历史片段六个成员只实现一次、也组进 RFC-681 的会话，第一个是限制提供方的绑定检查）、以续跑自己的日志器造的效果、惰性依赖工厂；语句在 `infrastructure/taskContinuationStore.ts`；删除从无调用方的持久续跑命令（RFC-662 `resume-command-conflict` 6 → 5）；`repositoryPreparationRetryCommand.ts` 与 `frozenTaskTriggerPreflight.ts` 删除 | `rfc694-task-resume-retry-application-boundary`（落位、分层、语句只在存储、历史检查第一条且每个片段成员恰好一次、回调次序与两个 409、取号、效果的日志器、按函数的错误点，负对照，已登记 guard-manifest）、`rfc694-task-resume-retry-goldens`（两个引擎的入库黄金：18 个场景、每个引擎 78 次调用、HEAD 录、候选重放）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异（实现门另加 5 个场景、每个引擎 85 次调用）、实现门 50 个变异，设计门留下的 M35 由补上的守卫锚点抓到；覆盖：全仓——`rfc624`（登记 RFC-694 规则）；指定文件——新守卫与入库黄金。Done 之后（review-2026-12-16 F54 补记）：新守卫读全语料的用例没带 `CORPUS_TIMEOUT`、逐用例重解析，在下一个后继（RFC-697）的 run 上超时，由 `aca5b5b7d` 修（按文件的解析备忘、全部读语料的用例带 `CORPUS_TIMEOUT` 并加自检） |
| S15 第七批之一 | [RFC-688](../RFC-688-question-board-application/proposal.md) | collaboration 的提问看板与手动提问的打开进 application：`application/questions/taskQuestionBoard.ts`（列表——GET 里逐轮懒对账、确认、改派、移入 / 移出待下发、新建手动提问、`taskNodeHasRun`），`ManualQuestionOpenCreation` 成为用例（可串行化回调内联），任务是否接受提问的规则进 domain（`taskQuestionAdmission.ts`）；看板的四笔事务与打开事务取事务内会话（运行器内联转交 HEAD 的 `transaction` 与 `serializable`，会话成员各为 HEAD 的一次调用），根句柄上的读取 12 个成员的读端口，对账 upsert 与已落定问题读作为写入协议留在 `infrastructure/questions/taskQuestionEntries.ts`（落定与自动派发共用）；路由适配只延迟 import 一个入口（`taskQuestionBoardEntry.ts`）；`taskQuestions.ts` 删除，打开写入只剩存储实现，没有生产调用方的停靠预言里按角色的两个移入测试助手 | `rfc688-question-board-application-boundary`（落位、分层、语句只在存储、事务形状与 HEAD 次序、锁 B、时钟与 id、错误构造点、单一延迟 import 与入口绑定、不发 RFC-633 提示，负对照，已登记 guard-manifest）、`rfc688-question-board-goldens`（两个引擎的入库黄金：17 个场景、HEAD 录、候选重放）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc624`（登记 RFC-688 规则）；指定文件——新守卫与入库黄金 |
| S15 第七批之二 | [RFC-689](../RFC-689-question-dispatch-application/proposal.md) | collaboration 的问题派发进 application：`application/questions/questionDispatch.ts`（决定、自动、延后三个入口，锁 B 里的管线、选批与前置检查、准备决定与遗留门修订种子、一笔提交事务、前沿铸造计划、分片解析、借壳），纯助手逐字进 `domain/questionDispatchPlan.ts`；提交取事务内会话（运行器内联转交 HEAD 的 `databaseSessionFor(db).transaction`，会话 21 个成员各为 HEAD 的一次调用，决定日志经会话成员，铸造参与者在 HEAD 的位置造一次），三个 409 在回调里、三个哨兵在运行器外映射，根句柄上的读取 19 个成员的读端口，屏障与提交后发布为依赖成员；语句在 `infrastructure/questions/questionDispatchStore.ts`，RFC-683 的两个派发依赖成员改调用例；五处适配各只延迟 import 一个入口（决定命令、借壳、RFC-683 的澄清决定、调度节拍与路由的作答落定——RFC-683 的三处两段延迟 import 收口）；`taskQuestionDispatch.ts` 删除 | `rfc689-question-dispatch-application-boundary`（落位、五处适配的单入口与入口绑定、分层、语句只在存储、提交回调内联且不引用依赖、锁 B 三处、HEAD 次序、时钟与 id、错误构造点、不发 RFC-633 提示，负对照，已登记 guard-manifest）、`rfc689-question-dispatch-goldens`（两个引擎的入库黄金：32 个场景、每个引擎 53 次调用、HEAD 录、候选重放）；设计门与实现门在两个引擎上对 HEAD 完整对拍 0 差异；覆盖：全仓——`rfc624`（登记 RFC-689 规则）；指定文件——新守卫与入库黄金 |
| S20 第一族 | [RFC-697](../RFC-697-clarify-followup-activity-instance/proposal.md) | collaboration 的澄清追问在途表归应用实例：`infrastructure/clarifyFollowupActivity.ts` 的模块级 Map 改为同一文件里的工厂 `createClarifyFollowupActivity`（状态在闭包里，三处忙碌文案逐字），每个应用在 `composeDaemonTaskExecutionModules` 里造一次，作为必填依赖交到追问操作、路由封存、快捷决定命令、续跑支持与收敛；一个进程里的两个应用（测试的应用池、RFC-349 切换的源与候选）不再共用；`module-singleton-exceptions.json` 的 `pending` 32 → 30 | `rfc697-clarify-followup-activity-instance-boundary`（无模块状态、工厂只在包的函数体里造一次、collaboration 的 `composition` 只是一行普通转出、通向封存的工厂调用方、交接锚点、负对照，已登记 guard-manifest）、`rfc697-clarify-followup-two-applications`（两个引擎：两个应用不串、跨应用取消隔离、忙碌文案）；设计门与实现门在两个引擎上对 HEAD 对拍（一个应用内 0 差异、两个应用之间只有预期的差异），实现门 38 个变异全在推送上被抓；覆盖：全仓——`rfc546`（账本上限与族）、RFC-673 普查；指定文件——新守卫与两个应用的测试 |
| S20 第二族 | [RFC-698](../RFC-698-oidc-login-flows-host-instance/proposal.md) | identity-access 的 OIDC 登录流程表归守护进程实例：`infrastructure/oidc/flow.ts` 的模块级 Map 与四个改写函数改为同一文件里的工厂 `createOidcLoginFlows`（方法体逐字，普通对象字面量），每次守护进程启动在 `startCommand` 里造一次，作为宿主级服务经冻结的会话输入、会话、应用与 HTTP 组合必填地交到登录起始与回调路由；源与候选两个提供方应用有意共用（切换中的登录照旧完成，design §10.4 的宿主一行），分别组合的应用各用各的；`module-singleton-exceptions.json` 的 `pending` 30 → 25；实现 `33ada77f`（换基到 `c7888cd7`；另一会话 rfc700 测试钉的两个单例清单计数随之改） | `rfc698-oidc-login-flows-host-instance-boundary`（无模块状态、生产里恰好一处构造且在 `startCommand` 里、从构造到两条路由的锚点连同两处调用的实参、旧名字在流程表附近不再出现、表的语义含回收边界、负对照，已登记 guard-manifest）、`rfc698-oidc-login-flows-two-applications`（两个引擎：分别组合不共用、一张表交给两个应用时登录跨应用完成）；设计门与实现门在两个引擎上对 HEAD 对拍（一个应用内 0 差异、两个应用之间只有预期的差异），实现门经真实 `startCommand` 确认初始与候选会话同一张表、40 个变异除一处无害的测试助手外全在推送上被抓；覆盖：全仓——`rfc546`（账本上限与族）、RFC-673 普查；指定文件——新守卫与两个应用的测试；AC-15 的对照与缺口见其 design §8 |
| S20 第三族 | [RFC-699](../RFC-699-intent-turn-activity-instance/proposal.md) | intent 的轮次状态与应用锁归应用实例：`application/turnEngine.ts` 的信号量（名额 2）与中止表改为同一文件里的工厂 `createIntentTurnActivity`（`acquireRunSlot` 原样返回信号量的承诺、`register` / `abort` / `unregister`），每个应用在 `composeDaemonIntentModules` 里造一次、以 `turnActivity` 必填地交到派发与路由；应用锁挪进 `createIntentApplyEngine` 的函数体（每个应用一个引擎）；`module-singleton-exceptions.json` 的 `pending` 25 → 17；实现 `2ee1e774`（集中验证按 2026-12-13 修订在共享 main 上） | `rfc699-intent-turn-activity-instance-boundary`（无模块状态、唯一构造与一行转出、唯一应用引擎、登记 / 取名额 / 三处删除的位置与实参、取消的短路、`acquireRunSlot` 的方法体、调用计数、单元用例、负对照，已登记 guard-manifest）、`rfc699-intent-turns-two-applications`（两个引擎：名额按应用、取消与工作集打断隔离、排队续跑、应用锁归引擎）；设计门与实现门在两个引擎上对 HEAD 对拍（一个应用内 0 差异、两个应用之间只有预期的差异），实现门 47 个变异补齐后全在推送上被抓；覆盖：全仓——`rfc546`（账本上限与族）、RFC-673 普查；指定文件——新守卫与两个应用的测试；AC-15 的对照与缺口见其 design §8 |
| S20 第四族 | [RFC-706](../RFC-706-resource-operations-instances/proposal.md) | resource-catalog 的操作协调器、代理启动保留与资源包应用锁归应用实例：代理启动保留（`createAgentLaunchReservation`）与插件操作协调器在 `composeDaemonResourceCatalogModules` 里、MCP 操作协调器在 `composeDaemonApplication` 里（紧挨 `mcpProbe`）各造一次，资源包应用锁挪进引擎；一个绑定名一以贯之地交到两个启动臂与删除语义、诊断与 MCP 目录和写时钟、HTTP 探测用例；`module-singleton-exceptions.json` 的 `pending` 17 → 10、`resource-operations` 族清零；实现 `855f9af2`（集中验证在共享 main 上；设计门改正了“切换时全部排空”的前提） | `rfc706-resource-operations-instance-boundary`（无模块状态、唯一构造与两行转出、调用方、删除事务钩子先跑引用检查、取放的位置、写时钟实参、应用锁键、负对照，已登记 guard-manifest）、`rfc706-resource-operations-two-applications`（两个引擎：两个库的复制行上保留 / 探测 / 插件 / 资源包隔离，一个库上持久认领）；设计门与实现门在两个引擎上对 HEAD 对拍（一个应用内 0 差异、两个应用之间只有预期的差异），实现门 34 个变异补齐后全在推送上被抓；覆盖：全仓——`rfc546`（账本上限与族）、RFC-673 普查；指定文件——新守卫与两个应用的测试；AC-15 的对照与缺口见其 design §8 |
| S20 第五族 | [RFC-709](../RFC-709-call-graph-index-host-instance/proposal.md) | workspace-insight 的调用图索引缓存归宿主实例：`callTargets.ts` 的模块级表改为工厂 `createCallGraphIndexCache`，每个部署配置造一次（`standaloneSelections`、`composeCrewStationProfile`），放进部署选择新立的必填宿主状态组 `hostState`（`DeploymentHostState`）；独立部署的维护文件系统失效同一个实例，经应用与 HTTP 组合交到调用目标路由；同一个守护进程的源与候选共用；`module-singleton-exceptions.json` 的 `pending` 10 → 8；实现 `a9c14f97`（集中验证在共享 main 上） | `rfc709-call-graph-index-host-instance-boundary`（只读源码；无模块状态、两处构造、失效与路由同一个实例、`hostState` 处处必填且无兜底、按成员匹配的锚点、负对照，已登记 guard-manifest）、`rfc709-call-graph-index-two-applications`（两个应用共用一个配置的整份选择、分别组合的配置隔离、缓存的单元用例）、`rfc709-start-command-host-state`（经真实 `startCommand` 的提供方切换：宿主状态与 RFC-698 的登录流程表）；设计门与实现门在两个引擎上对 HEAD 对拍（一个守护进程内 0 差异），宿主状态组胜过平铺的键；覆盖：全仓——`rfc546`、RFC-673 普查、`rfc359-w5-t19c` 的启动调用点表；指定文件——新守卫与两个测试；AC-15 的对照见其 design §8 |
| S20 第六族 | [RFC-710](../RFC-710-materializing-spaces-host-instance/proposal.md) | platform/workspace 的物化租约归宿主实例：`materializingSpaces.ts` 的模块级表改为工厂 `createMaterializingSpaces`，每个部署配置造一次、放进宿主状态组 `hostState.materializingSpaces`（RFC-709 立），配置自己的维护谓词用同一个实例；会话的维护快照、任务执行包（准备输入与路由工作区的两种准备）、source-control 的物化器 / 准备桥 / scratch 效果 / 仓库准备 / 托管工作区收实例，worker realm 各一张不写的表；同一个守护进程的源与候选共用（同一个应用 home）；`module-singleton-exceptions.json` 的 `pending` 8 → 7；实现 `6260c604`（集中验证在共享 main 上；exact SHA 的 CI 红在一处前端跨用例泄漏，不归本 RFC，见其 design §8） | `rfc710-materializing-spaces-host-instance-boundary`（只读源码；无模块状态、五处构造、每层必填无兜底、租约取放的位置、任务镜像的清理、表只以本名经 13 处锚定的交接流转、负对照，已登记 guard-manifest）、`rfc710-materializing-spaces-two-applications`（同宿主共用、分别组合的配置隔离、接管与 409、表的单元用例）、`rfc709-start-command-host-state`（经真实 `startCommand` 的提供方切换）；设计门与实现门在两个引擎上对 HEAD 对拍（一个守护进程内 0 差异），按应用会收窄保护、宿主级不加持久认领就够；覆盖：全仓——`rfc546`、RFC-673 普查、新守卫的交接计数；指定文件——两个测试；AC-15 的对照见其 design §8 |
| — | **2026-12-16 对账**（[review-2026-12-16](./review-2026-12-16.md)） | 以下为其后关闭的后继：plan §0 第 10 条按这一行之后的行数计 | — |
| S20 第七族 | [RFC-711](../RFC-711-task-execution-runtime-instances/proposal.md) | task-execution 的三个模块级对象归实例：评审改写队列改为工厂 `createTaskReviewMutationQueue`，每个应用在任务执行包里紧挨执行许可登记表造一次（维护 worker 图自己一份），以 `reviewMutationQueue` 交到驱动接管、引擎的终态取消、取消槽、子任务生命周期、源终止与会话 / HTTP 的参与方绑定（collaboration 的评审锁）；属主心跳表收进 `createTaskDriverLifecyclePort`（每个应用一个端口），端口的 `stop` 由任务执行后台的终态停止 / 关闭在排空驱动之后调用；脚本依赖的在途构建表由 `standaloneSelections` 每个配置造一次、交给配置自己的运行选择（不进 `hostState`，R42），任务镜像每条命令一份；`module-singleton-exceptions.json` 的 `pending` 7 → 0、`rfc546` 的开放后继清空——**S20 完成**（R40 的普查口径 `43616370` 下普查与账本逐条相等）；实现 `b86b5040`（集中验证在共享 main 上；CI：exact SHA 的主 CI run 49804775764 第 1 次尝试 26 个作业通过，唯一未过的 macOS e2e 没分到 runner、0 步取消（环境类，R31，不归本 RFC，未重跑），汇总作业随之红；后继 `43616370` 的 run 49805749925 全绿（后继证据）） | `rfc711-task-execution-runtime-instance-boundary`（只读源码；无模块状态、恰好的构造点、每个使用方的交接锚点、心跳启停位置与端口 `stop` 只在排空之后、字段必填无兜底、换名与别名检查、负对照，已登记 guard-manifest）、`rfc711-task-execution-runtime-two-applications`（两个引擎：队列只挡本应用的评论 / 决定 / 取消 / 接管与引擎的终态取消、心跳各管各的且后台停止时全停、构建表按配置共享与隔离、队列与构建表的单元语义）、`rfc709-start-command-host-state`（经真实 `startCommand`：两个提供方会话同一个运行选择）；设计门与实现门在两个引擎上对 HEAD 对拍（一个守护进程内 0 差异、两个应用之间恰好三处预期差异），实现门 31 个变异修补后全在推送上被抓（`startCommand` 接错由启动测试抓）；覆盖：全仓——`rfc546`、RFC-673 普查（R40 口径）、新守卫的构造与交接计数；指定文件——两个测试；AC-15 的对照见其 design §8 |
| P1 切换丢写（第一批） | [RFC-712](../RFC-712-provider-switch-after-reply-work/proposal.md) | 提供方切换的冻结覆盖应答之后仍写库的工作（review-2026-12-16 F52、R43）：每个应用一个工作准入（platform 原语，应用组合造），冻结改为拒新 → 关准入 → 同一期限里等业务请求与应用工作 → 暂停句柄（两段失败恢复）；MCP 工具执行与审计在准入里排空、`watch_task` 提前返回；webhook 入站拆准备与记账，冻结中（以及暂存非空时）验签后写进宿主级暂存、答 200 `deferred`，由提供服务的应用按到达顺序经正常入站重放（跳过限流、按投递 id 去重、记不了账的移进 `failed/`）；通知、`nudge`、端点最近投递与工作区收尾经准入；daemon 层中断时 `runScope` 等在途节点结算、代理节点记 `interrupted`；单一维护控制请求分类；实现 `da651cdf`（集中验证在共享 main 上；exact SHA 的 CI 红在一个导入闭包与改动无交集的 PostgreSQL 超时与 macOS 无 runner，环境类，见其 design §9） | `rfc712-application-work-admission`、`rfc712-provider-switch-after-reply-work`（两个引擎：语句记录器断言 `frozen` 之后源库 0 写，MCP / webhook / 通知 / 节点 / 收尾）、`rfc712-webhook-spool`（有序、写入在途、隔离、原子写）、`rfc712-mcp-tool-execution`、`rfc712-task-execution-drain`、`rfc712-application-work-guard`（已登记 guard-manifest）、`rfc712-real-provider-switch`（真实源应用与迁移准入，到达 `accepting-writes`；负对照以 `sqlite-source-mutated` 失败；迁移层）；设计门 27 个变异抓 26 个、实现门 59 个变异修补后全在推送上被抓；覆盖：指定文件；AC-15 的对照与缺口见其 design §9 |
| P1 切换丢写（第二批） | [RFC-713](../RFC-713-provider-switch-long-work-and-bounded-freeze/proposal.md) | 请求发起的长工作进 RFC-712 的工作准入：准入合同加 `launch`（同步回答准入与否）与关闭原因（`provider-switch` / `daemon-shutdown`），`abortOnClose` 为关闭时中止、排空等它结算；intent 轮次（十处发起与链式后继，被拒的后继交给排队续跑句柄）、澄清追问、变更叙述（补信号）、设计辅助（记 `interrupted`）、仓库批量导入（信号穿进 `resolveCachedRepo`，排在 URL 锁后面也遵守，超时改为中止并等待）与运行时测试的轮次在冻结时中止、在 `frozen` 之前结算，工作组延迟续跑、观察的版本号与标记被排空，统计标记被挡住；有界暂停（剩余期限、下限 10 秒，超时以可重试的 `drain-timeout` 类失败点名句柄，暂停归属先记，`recovering` 等未排空的句柄，模型运行类句柄被中止）；排空 / 暂停超时的细节存成清单旁的 `failure-detail.json`（严格清单不变，v0.20.1 照读）、设置页显示；实现 `6a8901e2`、CI 修复 `52a9fb4c`（集中验证在共享 main 上；exact SHA 的 CI 红在本 RFC 一处 RFC-254 违例〔已修〕、无关的新依赖公告〔`b69c73c8`〕与分片 2/4 的 runner 关机〔调度性〕，见其 design §9） | `rfc713-application-work-launch`、`rfc713-provider-switch-intent` / `-request-work` / `-detached-work`（两个引擎：语句记录器断言 `frozen` 之后源库 0 写）、`rfc713-bounded-pause`（挂起与抛错的暂停、会话级关闭原因）、`rfc713-migration-failure-detail`、`rfc713-application-work-guard`（已登记 guard-manifest）、前端 `rfc713-provider-switch-failures`；设计门 64 个变异全被抓，实现门 75 个变异抓 72 个（存活的 3 个：1 个近等价，2 个由修补的用例抓到）；覆盖：指定文件；AC-15 的对照与缺口见其 design §9 |
| P1 切换丢写（第三批） | [RFC-714](../RFC-714-provider-switch-after-freeze/proposal.md) | 冻结之后的使命、切库后的即时回滚与 SQLite 防线：使命续推、执行终态观察、终态等待与唤醒一拍以准入的工作运行（`mission-drive` / `mission-terminal-observation` / `action-terminal-watch` / `mission-wake-sweep`，`abortOnClose`），`driveMission` 收信号、在步与步之间停下并留唤醒提示，被拒的续推在请求里记提示，每个应用每个使命一个单飞；恢复 `development-wake` 句柄（30 秒，第一拍恢复，之后扫到期唤醒、未消费提示与在途 attempt——先经收取所用的启动器只读地探，仍在跑则不动；终态使命不扫，一个使命的失败不结束整轮）；每个 provider 运行时一个首写时间界（默认计入，守护进程会话在启动步骤之前 hold、`resume` 开头 serving，派生 / 簿记写在 `runUncountedWrites` 里逐个声明），迁入代次的回滚窗口启动前 prime，窗口开着时维护服务推迟、控制器保留冻结的源作待命，回滚与 finalize 有界等待运行收尾，可预期的拒绝答 409 / 503；SQLite `query_only` 防线（暂停成功后开、`resume` 开头关），关闭冻结的源 0 写；实现 `6a193de4`（集中验证在共享 main 上；CI：exact SHA 的主 CI run 50025379397 第 1 次尝试 26 个作业通过，唯一未过的 macOS e2e 没分到 runner、0 步取消（环境类，R31，不归本 RFC，未重跑），汇总作业随之红，见其 design §9） | `rfc714-mission-drive-freeze`（SQLite 与 PostgreSQL 各一遍：语句记录器断言 `frozen` 之后源库 0 写、重开之后恰好推进一次、在途执行仍在跑时扫描 0 写；PostgreSQL 半边只在后端全量夜跑里跑，“扫描 0 写”一处自落地起在那里红——断言把在途任务自己的引擎续租也算进去，产品行为不受影响，2026-12-22 对账 F59，已改为按发起者归属语句，见 §5）、`rfc714-mission-wake-tick`、`rfc714-mission-drive-coalescer`、`rfc714-live-write-horizon`（含迁移层的集成用例：启动与不计入的写不打标、CLI 的写打标）、`rfc714-rollback-standby`（待命、维护推迟、拒绝映射、真实 SQLite 防线）、`rfc714-real-daemon-rollback`（真实守护进程：割接即回滚与空闲 32 秒后回滚 200、业务写之后 409、重启之后 409 `restart-required`、finalize 等运行尾巴并关窗；迁移层）、`rfc714-provider-switch-after-freeze-guard`（已登记 guard-manifest）、前端 `rfc714-instant-rollback-settings`；设计门 36 个变异修补后全被抓，实现门 70 个变异修补后除等价与只由守卫锁住的几个之外都由行为用例抓住；覆盖：指定文件；AC-15 的对照与缺口见其 design §9 |
| W9-E 第一批 | [RFC-715](../RFC-715-restore-operation-protocol/proposal.md) | 物理恢复的恢复一半：独立部署的恢复（立即与暂存、SQLite 与 PostgreSQL）成为 system-operations 的一份持久操作——domain 判定阶段、身份（由备份摘要与接受时的代次决定，重跑即续、重复返回结果）、准入、启动决定与退回资格，application 用例，日志 `restore-operations/<op>/`；替换总是换到新代次（SQLite 新目录、PostgreSQL 新代次 id）、指针只切一次（`installed` + `operationId` + `previous`），验证之后才报成功与服务，SQLite 可退回；两个 provider 一个预开恢复步骤（纪元分类与数据库准备之前）；恢复、提供方迁移与纪元切换互斥（三项新前置条件经用户确认）；owner 归一参与方推广到独立部署，platform 不再写任务表；修 PostgreSQL 恢复本安装备份必定失败、暂存永不应用等调研实测的缺陷；实现 `7b233fff`、CI 修复 `84e80c53`（集中验证在共享 main 上；CI：`7b233fff` 的 run 50103472303 红在本 RFC 两处缺陷〔守卫的目录次序、夹具的 gitleaks 误报〕，`84e80c53` 已修，其 run 50108149387 只有 macOS e2e 没分到 runner〔R31〕，见其 design §9）；Done 之后的修复：`f33cb0279`（产品缺陷：在 owner 归一提交之后被打断的恢复，续做时重数已经归一过的行、永远验证不过而卡死）与 `e3351066f`（夜间 e2e 的 OPS-019 按恢复操作协议断言） | `rfc715-restore-operation-domain`、`-journal`、`-sqlite`、`rfc715-physical-operation-exclusion`、`rfc715-restore-kill-matrix` 与 `-postgresql`（真实进程、两个引擎、迁移层）、`rfc715-restore-operation-guards`（已登记 guard-manifest）；设计门 48 个变异抓 47 个（1 个等价），实现门 63 个变异补锚后除等价与死分支外都被抓；覆盖：指定文件；AC-17 的对照与缺口见其 design §9 |
| W9-E 第二批 | [RFC-716](../RFC-716-backup-publication-protocol/proposal.md) | 物理恢复的备份一半：本地每一种备份写者（手动、定时，SQLite 与 PostgreSQL；迁移前与损坏库的取证拷贝；RFC-715 恢复里的恢复前拷贝）成为 system-operations 的一次备份尝试（`bkp_<ulid>`）——带 pid 的暂存、一遍回读（gunzip、sha-256、tar 条目比对，认三种 tar 方言）、link 不覆盖发布到不变的文件名、旁车回执（摘要与 RFC-715 的 `artifactDigest` 同值）、失败与被打断的尝试记录；清扫写者已不在或 24 小时无变化的临时项；由回执组成的目录驱动 doctor、损坏与漂移指引、保留（损坏的不计入）、恢复的门（三处，拒绝损坏归档、CLI 可越过）、`backup list` / `verify`、独立部署的 `GET /api/backup/local`；迁移前拷贝失败拒绝启动；legacy 适配器删去，platform 只留中性机制；降级路径由发布升级门用真的旧二进制验证（能力影响 4 项经用户确认）；实现 `72e668f6`、CI 修复 `c4135b15` 与 `b53bb698`（集中验证在共享 main 上；`72e668f6` 的 CI 红在本 RFC 让 `GET /api/backup` 按部署绑两个操作——平台一条路由只绑一个操作，独立部署的列表改走 `GET /api/backup/local`；记录见其 design §7～§9） | `rfc716-backup-operation-domain`、`-publication`、`-readers`、`-pre-migration-copy`、`rfc716-backup-kill-matrix` 与 `-postgresql`（真实进程、两个引擎、迁移层）、`rfc716-downgrade-restore`（门控）、`rfc716-backup-publication-guards`（已登记 guard-manifest）、发布升级门的降级步骤；设计门 45 个变异全抓，实现门 33 个变异补锚后除等价外都被抓；覆盖：指定文件 |
| W9-E 第三批 | [RFC-717](../RFC-717-backup-archive-members/proposal.md) | 归档成员归各 owner 参与方：工作流导出与技能成员归 resource-catalog，工作区的捕获、重建与停放归 task-execution（纯判定在其 domain），system-operations 只经自己拥有的窄端口（`application/ports/backupArchiveMembers.ts`）编排，bootstrap 一捆装配（两个守护进程、CLI 备份与恢复、启动步骤；托管构建者只绑工作流导出）；platform 的四个成员文件删去、RFC-317 的两条成员例外清零；手写字节预言钉住迁移前后不变；修恢复里的两处成员缺陷（续做重做本次留下的半成品工作区；SQLite 退回把重建的工作区停放到 `restore-operations/<op>/rolled-back-worktrees/` 并摘掉登记）；PostgreSQL 恢复门与 SQLite 一致地拒绝缺技能目录的归档、CLI 的 `--skip-integrity-check` 两个引擎都越过；技能里的相对符号链接保持相对（能力影响 3 项经用户确认）；恢复日志的两个新增可选字段须与 RFC-715 同一个发布；实现 `70348108`（集中验证在与共享主树逐文件一致的 scratch 副本里；CI：exact SHA 的主 CI run 50266849423 26 个作业通过，后端核心分片 2/4 收到 runner 关机信号〔R31 容量边一类：两个语料单元的文件清单与上一次通过时相同，不归本 RFC，不算通过、未重跑〕，本 RFC 落在该分片的用例在同一 run 的 PostgreSQL 作业里两个引擎都过，见其 design §9） | `rfc717-archive-member-oracle`（字节预言，两个引擎）、`rfc717-archive-members`（D2 / D3 / AC-5 / AC-6，两个引擎）、`rfc717-archive-member-units`、`rfc717-archive-member-guards`（已登记 guard-manifest）、`rfc715-restore-kill-matrix` 与 `-postgresql` 的工作区格（真实进程，杀点在工作区步骤之内）；设计门 50 个变异抓 47 个（存活的补用例后被抓），实现门 44 个变异抓 39 个、存活的 5 个补用例后都被抓；覆盖：指定文件 |
| W9-E 第四批 | [RFC-718](../RFC-718-hosted-backup-alignment/proposal.md) | 托管（RFC-370）备份与恢复对齐 RFC-716：发布协议加中性的 `readBack` 钩子，托管备份完整下载一次、核摘要之后才 `ready`；校验下载并读回整个归档、区分不可用与已损坏（新码 `backup-archive-damaged`）；构建心跳续 `updatedAt`、`recover()` 按时限判失败、目录把超时行呈现为失败；`hosted-restore` 回执记下跑过的 owner 归一、验证 Job 由事实推出回执（缺失时失败）、恢复 Job 打印结果行；托管独有的 `DELETE /api/backup/:backupId` 与设置页删除（(a)～(e) 经用户成组批准）；实现 `1a840ada5`（集中验证在与共享主树逐文件一致的 scratch 副本里；CI：exact SHA 的主 CI run 50292487121 全绿，见其 design §8） | `rfc718-hosted-backup-alignment`（两个引擎）、`rfc370-m3-hosted-database-restore.integration`（进推送档 PostgreSQL 通道）、托管备份 / HTTP / 发布用例、前端卡片用例；设计门 50 个变异全抓，实现门 64 个变异抓 55 个、存活的 7 个补用例后都被抓；覆盖：指定文件 |
| S21 第一步 | [RFC-719](../RFC-719-platform-vocabulary-second-round/proposal.md) | platform 去业务词汇第二轮的 platform 一侧：apiDocs 的授权矩阵行由 owner 的 MCP 种类与共享矩阵推出、REST 示例路径由 task-execution 交入；WebSocket 撤销只留机制类型（触发与通知），资源 ACL 与任务成员的触发归各自 owner、identity-access 标签经 bootstrap 包装、`AUTHORITY_REVALIDATION` 留给传输，删去三个没有产生者的原因；development-automation 的入站文件进 `inbound/`（句柄接口进 `application/ports`）；13 个跨 owner 的 `collaboration.*` 兼容 id 改为 owner 前缀、前缀登记表（静态 + 运行期）；S21 退出门改写为可判定规则（三个目录的字面量与声明名对手写词表，不扫注释），`platform/http`、`platform/errors` 的遗留记 owner；能力影响无；实现 `85558fb97`、链接修复 `ce945273f`（CI：`85558fb97` 的 run 只红在设计链接检查——本 RFC 移走的文件，已修；其余各格红在相同代码上各有归因，见其 design §9） | `rfc719-platform-business-vocabulary-boundary`（已登记 guard-manifest）、`rfc719-platform-vocabulary-identity`（先在 HEAD 上跑绿）、`rfc380` 的定时任务 ACL 帧与注销两条用例；设计门 34 个变异、存活 3 个补后被抓，实现门 57 个变异、存活 4 个（1 个等价）补后被抓；覆盖：指定文件 |
| S21 第二步 | [RFC-720](../RFC-720-employee-case-members-owner/proposal.md) | 员工案例的成员规则从 bootstrap 移进 digital-employee 的 application 用例（`application/caseMembership.ts`）：成员与 owner 引用的活跃用户校验（也供启动案例）、成员面板、成员替换（权限、计划、写入、旧 ∪ 新受众、写后同步通知）、图设计“案例变了”的受众（运行时随调用传入、不等待、失败只记日志）；用户目录、成员计划器、通知三个端口归 digital-employee、由 bootstrap 绑到 identity-access 的用户目录、collaboration 的 `planMembersReplacement` 与任务列表主题（帧字面量留在 bootstrap），不加上下文边；能力影响无；实现 `7477d561f`（CI run 50338903174 全绿） | `rfc720-employee-case-members-owner-boundary`（已登记 guard-manifest）、`rfc720-employee-case-members-behaviour`（改动前在 HEAD 上两个引擎跑绿，进 PostgreSQL 通道）、`rfc720-employee-case-membership-use-case`；RFC-671 锚点改指；`route-error-code-coverage` 的 `members-invalid` 随两处路由的行为用例销账；设计门 33 个变异全抓，实现门 58 个变异、存活 2 个（补用例后被抓）；覆盖：指定文件 |
| W9-C2 第一步 | [RFC-721](../RFC-721-single-error-family/proposal.md) | W9-C2 的 14 项逐条裁定（做的分三步，不做的各带理由与重开条件，记在 §4.6）；错误单一家族：identity-access 的 `UserAccessError` 继承 `DomainError`（类别即 `kind`），共享状态机的非法迁移由 task-execution 转成 `ValidationError`，platform 的特判与 identity-access 的两个映射器删去；S21 交来的五处交还 owner（启动表单解析、任务挂载由 owner 带理由声明、资源联合、技能隔离错误），删去没有调用方的 `toPublicError`；RFC-294 design §4.4 按代码改写；REST / MCP 输出不变，唯一可见变化是 webhook 启动守卫的失败码（F7）；实现 `d8d4038d3`（CI run 50372772712 全绿） | `architecture/rfc721-single-error-family-boundary`（已登记 guard-manifest）、`rfc721-single-error-family-behaviour`（改动前在 HEAD 上只红三条改后值用例，进 PostgreSQL 通道）、RFC-719 词汇扫描扩到 `platform/http` 与 `platform/errors`、`rfc257-webhook-e2e` 的守卫一条；设计门 32 个变异 31 个原有用例抓到，实现门 52 个变异抓 51 个（补用例后全抓）；覆盖：指定文件 |
| W9-C2 第二步 | [RFC-722](../RFC-722-task-command-context-remainders/proposal.md) | 任务命令的余项按 RFC-663 的约定带上下文：重试与同步的失败升级（帮助函数收命令的上下文、一处推出两个 id）与重试取消子任务失败时的置 `failed` 带命令的 id；公开的 `delete` / `applyRepair` 收非空上下文（修复的写与交给恢复的那一步带 id，恢复意图以请求的 operationId 命名；自动修复仍为空）；工作组任务房的七个命令收非空上下文、房间事件的 `correlationRef` 收敛到约定、解散人员后的延迟唤醒带配置更新的 id；删除、修复与房间命令每次调用一行命令日志；HTTP / MCP / WebSocket 输出不变、无 schema 变化；实现 `c60fba837`（CI run 50431941175 全绿） | `rfc722-task-command-context-remainders`（R4 按完全相等钉住改动前录下的回答，改动前只过 R4 与自动修复两条；进 PostgreSQL 通道）、RFC-663 守卫的声明检查 / 上下文计数 / 房间路由计数 / 驱动不见命令上下文的语料守卫（带负对照，已登记 guard-manifest）、`rfc681` / `rfc692` 金样按设计重录、`rfc678` 金样只换两个 id；设计门 32 个变异抓 28 个，实现门 46 个变异抓 39 个（改设计与补用例之后，7 个存活者复验全抓）；覆盖：指定文件 |
| W9-C2 第三步 | [RFC-723](../RFC-723-restore-operation-request/proposal.md) | 恢复操作记录发起请求（RFC-715 记的 AC-17 缺口）：备份与恢复共用一个请求结构与一个推导（`operationRequestContextOf`，三处调用，定时备份的上下文收成常量），恢复日志在接受时记一次可选的 `request`（HTTP 记命令的 correlation id、CLI 记来源；续做、重复、竞争与启动驱动不改写，已结束的同一身份再接受记新的），视图契约与 `restore status` 显示；降级：发布版不受影响，RFC-715～723 须进同一发布版（手册 §3e）；实现 `6717e42bc`（CI run 50442068704 本 RFC 相关的格全过，唯一的红格是已记的前端泄漏） | `rfc723-restore-operation-request`（HEAD 值钉住备份与定时备份的回执、旧日志字节与摘要）、`architecture/rfc723-operation-request-guards`（带负对照，已登记 guard-manifest）、两个恢复 kill 矩阵的断言、降级用例（运维提供旧 checkout 时运行，以 v0.20.1 实跑）；设计门 27 个变异全抓，实现门 33 个变异除两个预期的都抓（补定时备份的用例之后其三个变异全抓）；覆盖：指定文件 |
| W5 第一步 | [RFC-724](../RFC-724-task-owned-workspace-prune/proposal.md) | 任务工作区的回收协议归 task-execution：工作树与 iso 两段的候选、两层认领、终戳、恢复与收尾命令，以及维护作业 `worktreeGc` / `workspaceRecovery` 的处理器原样搬进 task-execution；source-control 只经公开回收参与方做物理删除、存在性、合并判断与 iso 列举（同一适配器实例，协议传完整记录），留 scratch / 孤儿 / partial 三段并经窄端口问锚点；source-control → task-execution 的越图边清掉（越图计数归零），task-execution 撤下五个没有读者的认领类型；对外行为、作业键、游标与认领计划不变；实现 `8c08586e1`（CI run 50454972370 全绿） | `rfc724-workspace-prune-parity`（改动前录的 39 个场景，两个引擎，含在途续完；进 PostgreSQL 通道）、`architecture/rfc724-workspace-prune-boundary`（P1 / P2、启动恢复与生命周期消费者的绑定，带负对照；已登记 guard-manifest）、`rfc294-review-offered-edge-dag` 账本清空、`rfc294-design-parity` 边数 111 → 110；设计门 33 个变异抓 32 个、实现门 45 个变异抓 41 个（各 1 个等价）；“旧持有者不能落最终戳”由 RFC-359 W7 的 `rfc359-w7-terminal-maintenance-sync-cutover`（T6）钉住（2026-12-22 对账补记）；覆盖：指定文件 |
| W5 第二步上 | [RFC-725](../RFC-725-source-control-public-operations/proposal.md) | 源码控制的公开面只交参与方：工作区 git 操作按部署选择（本地只在 standalone，托管与维护 worker 显式拒绝）、带标签的位置解析代替托管宿主解析与 `locate` / `reference` 闭包（点名适配器）、workspace-insight 去掉本地默认值、存储根与准备回收归 source-control、七处选择函数移到 application（偏离 RFC-511 的记载）、删去三个路径绑定器；唯一可见变化是托管里已失败的两处回滚改为显式拒绝；实现 `c7c29d91a`（CI run 50474055207 全绿） | `rfc725-source-control-operations-parity`（改动前录，两个引擎，进 PostgreSQL 通道）、托管拒绝 / 托管适配器 / 托管归档来源的用例、`architecture/rfc725-source-control-public-operations-boundary`（G1～G5 与两处钉点，带负对照；已登记 guard-manifest）；设计门 29 个变异全抓、实现门 51 个抓 45 个（补用例后其四个复验全抓）；覆盖：指定文件 |
| W5 第二步下·一 | [RFC-726](../RFC-726-workspace-ref-brand/proposal.md) | 工作区引用的品牌类型：source-control 的 domain 定义类型层的 `WorkspaceRef` / `RepositoryRef`（unique symbol）与编解码，经 `public/types` 交出；隔离一族、物化空间与开发自动化三个参与方之外的公开成员改用品牌，未绑定只在真会到达的五类入口用 `null`（各实现在两种部署下还原对 `''` 的行为），回收参与方与内部记录保留 `''`；铸造收拢到 source-control 与点名的 21 个文件（行映射、任务投影、读 DTO 的地方、删除计划的解码与隔离一族那一步会去掉的八条边）；只在类型上，运行时的值、存储与对外输出不变；实现 `e4c85dc6b`（CI run 50500170872 全绿） | `architecture/rfc726-workspace-ref-brand-boundary`（T1 按联合成员普查公开成员、64 项推迟清单写去处；T2 铸造点名清单与 31 个带品牌记录，强转 / 别名 / 非调用引用都报；各有负对照）、`rfc726-workspace-ref-codec`、`rfc726-unbound-reference-members`（未绑定入口与两处错误文本，本地与托管）；RFC-724 / 725 对拍、REST 金样与 MCP 面两个引擎不变；覆盖：T1 指定文件（source-control 公开面四个文件，按名字认），T2 全 src；盲点见 2026-12-22 对账 F62 |
| W5 第二步下·二 | [RFC-727](../RFC-727-isolation-family-references/proposal.md) | 隔离一族与引擎状态的引用品牌：删除 platform 的隔离合同，引擎句柄族（带品牌）归 task-execution 的端口层、原生句柄族（`Native` 前缀）归 source-control 内部；隔离端口 19 个、物化空间 7 个（两份副本一起）与 source-control 内部三个成员改用品牌；引擎挂载与任务根在 drive 加载处铸造一次（准备门为依据），`repositoryIdentity` 必填，回滚只铸造计划条目；RFC-726 点名的八条边去掉五条；只在类型上，运行时的值、存储与对外输出不变；实现 `2bcc37dc8` + CI 修复 `6a271258b`（分片 2/4 两次被 runner 关机信号打断，后继 `92bf8e269` 的 CI 全绿补证） | `architecture/rfc726-workspace-ref-brand-boundary`（推迟清单 35 项、普查含两个 TE 端口文件、只有空值的成员报裸、点名铸造 21 个文件、带品牌记录按源码精确，各有负对照）、`rfc727-isolation-family-references`（两个引擎，进 PostgreSQL 通道）、`commit-push-runner` / `scheduler-commit-push` 的仓库围栏键；RFC-724 / 725 对拍、REST 金样与 MCP 面两个引擎不变；覆盖：T1 指定文件（另加两个 TE 端口文件），T2 全 src |
| W5 第二步下·三 | [RFC-728](../RFC-728-run-family-references/proposal.md) | 运行族的引用与托管最后一跳：运行族端口、引擎的 scopeRoot、事实端口、延迟准备结算投影与节点运行写视图带品牌、不新增铸造；托管最后一跳只收带品牌的值、三个托管接收端各自解码方言值（点名铸造 23 个文件）；名为 workspaceRef 的不打品牌字段分三类记进普查；删除没有读者的 `resolveWorkspaceRef`（一处不可达的边角）；只在类型上；实现 `0fb3eff77` + CI 修复 `92bf8e269`（品牌守卫改用 census.ts 的语料缓存，分片 2/4 跑完；CI run 50580939153 全绿） | `architecture/rfc726-workspace-ref-brand-boundary`（普查 19 个入口、推迟 47 项、点名铸造 23、记录按声明与字段认、品牌作类型实参与行内 import 类型算铸造，T2 的盲点写在文件头，各有负对照）、托管 run-script 请求的冻结路径；RFC-724 / 725 对拍、REST 金样与 MCP 面两个引擎不变；覆盖：T1 指定文件（另加 15 个 TE 文件），T2 全 src |
| W5 第三步 | [RFC-729](../RFC-729-development-automation-references/proposal.md) | 开发自动化的参与方与冲突合并的引用品牌：员工案例工作区、变更候选、候选交付与冲突合并工作区效果的 33 个成员带品牌（基线是仓库引用、`push` 的来源是仓库或冲突场景之一），删除没有生产调用方的 `discard`，交出带品牌的冲突合并参与方；开发自动化的七个端口改为参与方的 `Pick`，铸造收拢到场景布局文件（应用根是唯一的字符串入口）、存储 JSON 的解码与本地动作场景；借来的宿主工作区带品牌；推迟清单 47 → 13；只在类型上；实现 `3655e2b05`（CI run 50604258846 全绿） | `architecture/rfc726-workspace-ref-brand-boundary`（T3 七个端口与 14 个接缝、场景函数的调用算铸造并钉住参数、两种品牌并用只许 `push`，各有负对照）、RFC-495 ④ / RFC-496 ⑤ 的闭合 import 集合只许类型 import；开发自动化与托管的案例工作区 / 候选 / 交付 / 冲突用例两个引擎不变；覆盖：T1、T3 指定文件（T3 点名 21 个声明），T2 全 src；余项：推迟清单 13 项与七处托管闭包 → §4.3 |
| W4-E5 第一步 | [RFC-730](../RFC-730-workspace-insight-snapshot-participants/proposal.md) | workspace-insight 的快照参与方与叙述运行参与方：task-execution 的洞察任务快照查询（节点运行与叙述按需取，包装作用域只读它问的那条）替代四种任务读取，runtime-management 的系统运行时快照参与方替代 bootstrap 的解析闭包（WI → RM 的边用上），source-control 的内容视图带快照标识、索引改走不透明能力，叙述的模型运行走 task-execution 交出的叙述运行参与方；无 schema、无 API 变化，有意的行为变化两处（运行中任务的调用图索引随内容快照刷新、别的任务的节点运行 id 查包装作用域答 404）；运行中任务的标识每根 5 秒内只读一次、不取可选锁，终态按 generation 作键；实现 `0d3d1c834`（CI run 51216503571 除依赖审计门报无关的新公告外全过，后继 `cdfe38c74` 的 run 51223827487 全绿） | `architecture/rfc730-workspace-insight-snapshot-participants-boundary`（WI 不 import 系统代理运行族、应用层没有宿主路径，类型 / 动态 / 相对 import 都算，路由只许 `requireOperator`，各有负对照）、`rfc730-workspace-insight-snapshot-participants`（两个引擎：快照、刷新、复用窗口、404、失败文本）、`call-graph-worktree`、RFC-709 两份守卫改锚点；任务路由金样与 MCP 面两个引擎不变；覆盖：全 src（守卫认的是退役的形状与 `indexRoot` 这个名字，边界见 2026-12-22 对账 F62）；余项：第二步 → §5；落地后第一次全量夜跑 51283027703（`ff36f6e19`）16 个分片过 15 个，唯一失败是与它无关、已登记的 `rfc398-rfc349-finalize` 的 CLI 挂起（`docs/audit-backlog.md`）；macOS 夜跑 51572742725（`e90494a38`）与 51776997252（`dadbb5e7a`）见 §5 夜间核实，两次都没分到机器的分片 5、6 由 51805554006（`5db8247e9`，六个分片全部通过）补齐 |
| — | **2026-12-22 对账**（[review-2026-12-22](./review-2026-12-22.md)） | 以下为其后关闭的后继：plan §0 第 10 条按这一行之后的行数计 | — |
| W4-E8 收口 | [RFC-732](../RFC-732-code-capability-merge/proposal.md) | 兼容岛 `code-capability` 物理并入 development-automation：57 个文件按分层落进 `capability-templates/` 与 `code-history/` 两个族目录，7 个入口合并或删除，物理模块 19 → 18，全部是目标上下文；一个模块可以有多个持久化 owner——两个旧标签保留、对新表关闭，契约摘要不变、没有新的 schema 历史版本；并入后同一模块里的重复与没有生产读者的导出收掉；登记 development-automation → resource-catalog 的必需边（110 → 111）；对外不变；实现 `0c6f5235f`、`379b46b64`、`526444634`（CI run 51285020055 的 26 个作业全过，macOS Playwright e2e 两次没分到 runner，后继 `1bea1a7f4` 的 run 51326738309 里同名作业通过） | `rfc732-code-capability-merge-boundary`（目录不回来、生产 import 不解析到它、不是模块的 owner 只有两个标签、标签下恰好十四张表、族的定义在每一层都认得出来，各有负对照）；`rfc308`、`rfc349`、`rfc655` 与 `rfc310-architecture-lock` 的退役棘轮改按族找文件（`architecture/capabilityFamilies.ts`）；覆盖：全 src（目录与 import）、本模块（族）；族外名字中性的新文件要手工登记；余项：无（五件产品事项等用户，见其 proposal §3）；落地后第一次完整夜跑 51542052860（`542705828`）全部通过；macOS 夜跑 51572742725（`e90494a38`）与 51776997252（`dadbb5e7a`）见 §5 夜间核实，两次都没分到机器的分片 5、6 由 51805554006（`5db8247e9`，六个分片全部通过）补齐 |
| W9-D 第一步 | [RFC-733](../RFC-733-end-state-and-top-level-folders/proposal.md) | 写清终态的六条裁定（入口层、操作目录的常驻形态、转出与闲置导出、守卫的退役条件、测试边界、`*Entry.ts`），各带判据；`src/db/` 归 `platform/persistence/sqlite/`（活 schema 由装配传入，平台不再向上 import）、`src/config/` 归 `platform/configuration`，顶层 10 → 8 个名字；不可达文件 4 → 0、没有生产读者的转出 6 → 0，上限归 0；任务状态的旧写入实现删除，13 个测试文件改测生产路径；引用品牌的推迟清单 13 → 11，七个托管接收方改收 source-control 的位置参与方；实现 `dab0084df`～`e50e98a5a` 十六个提交，另有列表次序的小修 `7b4a0518c`、`1bea1a7f4`（CI run 51326738309 全绿，28 个作业；此前三次的红与原因见其 design §10） | `rfc317-module-boundary`（顶层名单）、`rfc393-cli-bootstrap-separation`（只有 `main.ts` 可以 import `bootstrap/`）、`rfc733-preparation-failure-keeps-status`、`rfc733-hosted-development-locations`、`rfc726-workspace-ref-brand-boundary`；覆盖：全 src；余项：§4.6 表里归 RFC-734、RFC-735 的两组；落地后第一次完整夜跑 51542052860（`542705828`）全部通过；macOS 夜跑 51572742725（`e90494a38`）与 51776997252（`dadbb5e7a`）见 §5 夜间核实，两次都没分到机器的分片 5、6 由 51805554006（`5db8247e9`，六个分片全部通过）补齐 |
| W9-D 第二步 | [RFC-734](../RFC-734-entry-layer-and-task-rules/proposal.md) | 结构的一半：`server.ts` 拆成 `bootstrap/httpRoutes.ts` 与 `bootstrap/httpApplication.ts`，看请求内容的四处各归其主，`embed*` 归 `platform/embedded/`，顶层 8 → 5 个名字；`cli/` 自己开数据库的文件 2 → 0；操作目录的 `compatibility` 改名 `route` 常驻，四个别名连机制删除，`legacy-http.` 前缀 352 → 0；平台里写着任务规则的文件 5 → 0；位置之外整份转出 21 → 0；`node_runs.status` 逐行的通用写者只剩一个，`taskLifecycle.ts` 删除；不在 `inbound/http/` 里的路由文件 5 → 0；对外不变（只删四个从未被声明使用的别名）；实现 `cdbcc0192`～`e88da7c1d` 十九个提交（CI：`3b2a6af84` 的 run 51371635328 红一条，是本 RFC 实现门的一条用例在 Linux 上不成立，`042083c96` 改正，run 51378708554 跑到的 job 全部通过，macOS 端到端两次没有分到机器，后继提交 `557f3182a` 的同名 job 补上：通过，见其 design §10） | `rfc317-module-boundary`（顶层恰好五个名字）、`rfc393-cli-bootstrap-separation`（`cli/` 只用列明的开库入口）、`rfc629-shared-program-guards`（`bootstrap/` 不看请求、不造响应，按类型判）、`rfc395-repository-boundary`（平台里没有任务规则）、`rfc719-platform-business-vocabulary-boundary`（路由只在 `inbound/http/`、普通操作的冻结名单）、`architecture/rfc734-file-shapes`（整份转出、`*Entry.ts` 的形状），各有负对照；覆盖：全 src；余项：零散转出的名字、闲置导出、守卫登记表与夹具 → RFC-735；MCP 工具绑在普通操作上的 75 个是冻结名单，没有期限；`NodeRunLifecyclePersistence` 两个方法合成一段 → 下一次动节点写入的 task-execution RFC；更早就有的缺陷已各成一个小修（其 design §10）；落地后第一次完整夜跑 51542052860（`542705828`）全部通过；macOS 夜跑 51572742725（`e90494a38`）与 51776997252（`dadbb5e7a`）见 §5 夜间核实，两次都没分到机器的分片 5、6 由 51805554006（`5db8247e9`，六个分片全部通过）补齐 |
| W9-D 第三步 | [RFC-735](../RFC-735-unread-names-and-guard-register/proposal.md) | 清理的一半：没有生产读者的名字 995 → 0，没人取的第二个名字 868 → 0，没有生产调用的操作 89 → 0，位置之外零散转出的名字 359 → 118；只有测试在读的 401 个名字逐个改测生产的那一份、随行为删除或搬进 `tests/helpers/`；守卫登记表 515 → 398 行，每行写明留下的理由，指向一份封闭的名单（60 条不变量），已被一般规则盖住的退役，结构守卫都有负对照；协议绑定不自己取本模块的适配器，违反的三个绑定改由装配交入；伸进两个以上模块的测试文件 572 → 450；后端生产代码 +1,430 −19,167；对外不变；实现 `fc975883a`～`8cc7cb0e4` 二十一个提交、文档 `97156a0ef`（CI run 51465170355 全部通过，含 macOS 端到端，见其 design §10） | `architecture/rfc735-export-readers`、`architecture/rfc735-operation-callers`（两个 0，测试接缝逐个列名）、`rfc317-architecture-ledgers`（`keep`、不变量名单、退役条件）、`rfc376-structural-guards`（绑定与适配器互不自取；`outward-layer-imports`），各有负对照；覆盖：全 src；余项：里面三层向外取的 23 处与应用层经平台转手的 8 处 → RFC-736；没有人传的选项、适配器里不出声的替身、写好却没有接上的五样能力 → 其 design §7，未立项；更早就有的七条产品缺口 → `docs/audit-backlog.md`；落地后第一次完整夜跑 51542052860（`542705828`）全部通过；macOS 夜跑 51572742725（`e90494a38`）与 51776997252（`dadbb5e7a`）见 §5 夜间核实，两次都没分到机器的分片 5、6 由 51805554006（`5db8247e9`，六个分片全部通过）补齐 |
| W9-D 第四步 | [RFC-736](../RFC-736-inward-domain-and-public/proposal.md) | 里面三层只往里取：领域概念的类型声明在 `domain/`，公共入口不再交出实现（写围栏、停靠与运行时的静态能力由 bootstrap 交入），应用层不再经平台转手碰到文件、进程与网络（三个平台文件把纯函数与读写文件的代码拆开）；`outward-layer-imports` 23 → 0，另有应用层的 8 处 → 0；位置之外零散转出的名字 118 → 112；规则看整条载入链，点名除外两样（应用层的日志、旧库升级的冻结来源）；对外不变，两组黄金用例的旁观点随函数搬家重录；实现 `bc5388036`、文档 `f7e93d591`（CI run 51473391853 26 格通过、3 格按设计跳过；macOS 端到端那一格当时没有分到机器，由后继 `fc2c535fc` 的 run 51584911554 补上，通过；见其 design §9） | `rfc376-structural-guards`（`outward-layer-imports` 0；三层自己不碰外界；公共入口的载入里没有装配、引擎、协议绑定与实现；任务镜像的程序不载入运行时驱动与数据库客户端）、`rfc294-review-module-layer-rules`（每种取法的对照）；覆盖：全 src；余项：无；落地后第一次完整夜跑 51542052860（`542705828`）全部通过；macOS 夜跑 51572742725（`e90494a38`）与 51776997252（`dadbb5e7a`）见 §5 夜间核实，两次都没分到机器的分片 5、6 由 51805554006（`5db8247e9`，六个分片全部通过）补齐 |
| — | **2026-12-23 对账**（[review-2026-12-23](./review-2026-12-23.md)，收口之前） | 以下为其后关闭的后继：plan §0 第 10 条按这一行之后的行数计 | — |
| W9-D 第五步 | [RFC-737](../RFC-737-closing-review-gaps/proposal.md) | 收口之前独立对账查出的缺口（§14 第 7、10、12、23 行与层次矩阵的一条方向）：任务模块里六个自己排定时器的循环成为生命周期程序里六个有名字的作业，声明的停止时限就是生效的；380 个装配文件只构造与传递（167 → 0）；14 处替身改必填或删除；模块内各层的方向是一张机器核对的表，infrastructure 取 composition 14 → 0；任务页的“最新一次运行”按 `seq`；六条不变量的文字与守卫一致；看得见的变化五处（其 proposal §4）；实现 `92d6ff978`～`a3c1c1461` 四个提交（CI run 51584911554 全部通过，含 macOS 端到端，见其 design §12） | `architecture/rfc737-recurring-loops`（48 处常驻循环逐个登记）、`rfc515-composition-assembly-only`（按类型判全部装配文件）、`rfc521-composition-adapter-fallbacks`（88 处缺省分 14 类）、`architecture/rfc294-review-module-layer-rules` 与 `rfc376-structural-guards`（`module-layer-violations` 按 `MODULE_LAYERS`）、`rfc374-node-run-order-guard`（前后端）、`rfc721-single-error-family-boundary` 与 `rfc662-transport-neutral-error-categories-boundary`（44 处应答、1,123 个错误码），各有负对照；覆盖：全 src 与前端；余项：技能用例迁出 `legacy/` 连同技能存储的缺省 → RFC-738；其余 14 处 infrastructure 缺省、没有人传的选项 → RFC-735 §7；落地后第一次完整夜跑 51754894699（`1021757e7`）18 个作业过 17 个，唯一的红是 `rfc370-restart-continues-workgroups` 的用例时序，与它无关，`2d11e99f6` 已修；端到端全量夜跑 51754381193 全部通过；第一次有机器的 macOS 夜跑 51776997252（`dadbb5e7a`）跑到的分片 1、2、4 通过，分片 3、5、6 没分到机器，由 51805554006（`5db8247e9`，六个分片全部通过）补齐 |
| W9-D 第六步 | [RFC-738](../RFC-738-skill-use-cases/proposal.md) | 对账的发现 7：技能的建、存、写删文件、删除、版本与压缩包导入归 `application/skills/`，不做 IO 的规则归 `domain/skills/`，`resource-catalog/infrastructure/legacy/`（21 个文件）删空；内容存储由部署一次选定、整个传，九个本机工厂的 `db` 必填；旧操作的恢复拆成锁、日志、判据、动文件四处；看得见的变化三处（其 proposal §4）；实现 `a1778a70b`～`bb44d259d` 九个提交（主 CI run 51624443401 有 26 格通过、3 格按设计跳过；macOS 端到端那一格当时没有分到机器，由后继 `6e711b7f9` 的 run 51637201227 补上、通过；Windows 平台与维护浸泡两条通过，见其 design §14） | `rfc738-skill-use-cases-application-boundary`（旧目录不回来、不被点名；用例与规则在各自的家里、不向外取；谁能造出或转交技能存储、谁能用写入场景，各写死一份名单，名单里也没有“没给就用另一份”；顶层没有技能专用的文件；各有反例）、`rfc738-skill-files-goldens` 与 `rfc738-skill-rows-goldens`（两个引擎、四种内容放法，852 次调用）；覆盖：技能的全部操作、启动步骤与维护作业；收口时按 C13 把落后的上限收紧到实测：转出的名字 112 → 107、模块级单例例外 203 → 193、事务作用域三个下限、能力对 10 → 2、选取运行的例外冻结集 5 → 4，另把 RFC-311 那条认不出今天写法的无界读上限换成精确名单（“RFC-294 收口前把上限量了一遍”）；余项：改动之前就有、改了会有人看得见的四处，写在 `docs/audit-backlog.md`；落地后第一次完整夜跑 51754894699（`1021757e7`）18 个作业过 17 个，唯一的红是 `rfc370-restart-continues-workgroups` 的用例时序，与它无关，`2d11e99f6` 已修；端到端全量夜跑 51754381193 全部通过；第一次有机器的 macOS 夜跑 51776997252（`dadbb5e7a`）跑到的分片 1、2、4 通过，分片 3、5、6 没分到机器，由 51805554006（`5db8247e9`，六个分片全部通过）补齐 |
| — | **2026-12-24 对账**（[review-2026-12-24](./review-2026-12-24.md)，收口之前第二次） | 以下为其后关闭的后继：plan §0 第 10 条按这一行之后的行数计 | — |
| W4-E5 第二步 | [RFC-731](../RFC-731-change-narrative-record/proposal.md) | 变更导读的生成记录进数据库：每个任务一行（`change_narratives`，schema 历史版本 0030），行里既有最近一次成功的导读，也有最近一次生成的状态与原因；同一任务同时只生成一次，由条件更新保证，跨进程、跨应用实例都成立；启动步骤 `change-narrative-interrupt` 把上次没跑完的记为被中断，换数据库与停机同样，不自动再调用模型；新接口取消（204，可重复）；失败一直可见并说明原因；升级前的导读只读不搬，写旧位置的一半删除；内存里的三个表与 60 秒的失败记忆删除。用户可见的八条行为见其 proposal §4（用户 2026-12-24 确认）；另把共用的系统代理运行改成留错误输出的结尾，平台的错误分类加外键冲突一类。实现 `2c4a96ca8`（CI run 51749750125：31 格里 25 格通过、3 格按设计跳过，红两个后端分片与汇总它们的一格——一个是本 RFC 的用例读假模型程序没写完的错误输出，只在 Linux 上丢，由 `1021757e7` 修；另一个是 `rfc370-restart-continues-workgroups`：本 RFC 没有改它走到的代码，新增的用例文件让它换了分片之后才开始间歇红，证据记在 `docs/audit-backlog.md`。`1021757e7` 的 run 51753100642：28 格通过、3 格按设计跳过） | `architecture/rfc731-change-narrative-state-boundary`（导读的文件与装配里，函数返回后还活着的 `Map`、`Set` 只许登记过的一张中止信号表，那张表不回答任何问题、只建一次，退役的名字不回来，各有负对照）；`rfc731-change-narrative-record`（两个引擎，进每次推送的 PostgreSQL 名单，36 → 37：条件更新的每条反例、四个同时到达的请求只占到一个、取消与结束的两种先后、失败原文、查看只发 SELECT）、`rfc731-change-narrative-lifecycle`（停机、换库、启动步骤）、`rfc731-change-narrative-two-applications`（两个应用共用一个库、503、410）；`rfc712-real-provider-switch` 加“生成到一半”一格，`rfc359-engine-capabilities` 加外键冲突，端到端补取消与中断两例（夜跑）；覆盖：本模块（守卫只认 `Map`、`Set`，放在普通对象、数组或 `let` 里的状态认不出）；余项：旧位置的两小段读取何时退役，等用户定最低升级来源（`docs/audit-backlog.md`）；托管交接时远端那次执行的下场、真的模型调用能否在 30 秒内停下没有实测（其 design §12）；落地后的夜跑（`1021757e7`）：完整端到端 51754381193 全部通过，取消与中断两例与覆盖账本对账都在内；后端双引擎 51754894699 的 18 格里 17 格通过，三份 rfc731 用例两个引擎都过，红的一格是上面那条 `rfc370-restart-continues-workgroups` |
| W9-D 第七步 | [RFC-739](../RFC-739-assembly-root-only-assembles/proposal.md) | 第二次对账的七条：装配根里的业务判断回到各自的模块并有单元测试；`bootstrap/` 不再查库、不再写状态，换数据库格式的程序（7 个文件、2,304 行）整套归 system-operations，两种部署共用一份，原有的差别逐格保留；余下的只有装配文件与 11 个逐个登记的生命周期程序；`main.ts` 只解析与分派；端口成员按 C17、C18 对过账；与改动前的出入都在它的 design §10；实现 `ff7a565b8`（主 CI run 51802040942 通过） | `rfc515-composition-assembly-only`（装配规则按语法判整个 `bootstrap/`）、`architecture/rfc739-*`（程序文件的规则、整个目录、线程入口、直写清单按类型认表）、`rfc402-task-execution-kernel`（执行链的方向）、`architecture/rfc737-recurring-loops` 与 `rfc374-node-run-order-guard` 的补登，各有负对照；在改到的 6,011 行里种错 2,193 处，剩 125 处逐条说明（其 design §12.5）；实现门的七次检视见其 design §14；覆盖：全 src；收口时按 C13 收紧：转出的名字 107 → 105；余项：各有归处（它的 design §9），`runNode` 的篇幅仍按 design §5.6；落地后第一次完整夜跑 51803435651（`bea8fd8be`）18 个作业过 17 个，唯一的红是 `rfc602-code-history-index-upgrade` 的一例升级到了它自己的 60 秒上限，与本 RFC 无关（归因见 `docs/audit-backlog.md`）；端到端全量 51804232460 通过；发布升级 51803102893 在 Linux 与 macOS 上通过，Windows 照旧因浅克隆红（原因已由 `c0443c3c0` 修掉，之后的 51837220055 上 16 组全过）；macOS 后端夜跑 51805554006（`5db8247e9`）六个分片全部通过 |
| W9-D 收口 | 本 RFC（只改文档） | AC-1～AC-14 逐条的证据与 AC-18 的核对（[验收记录](./acceptance-ac1-ac14-2026-12-25.md)）；第三次收口之前的独立对账（[review-2026-12-25](./review-2026-12-25.md)）；对账之后的六笔小改动（`44508e9a4` 搬库途中不再停住、`0cd8fab6e` 对账各条的处置、`e8ee446a6` 停用的统计读 Worker 真的结束、`ed137ac90` 夜跑里一个系统没分到机器时别的系统照跑、`e241f3fbb` 复看所提的几处、`a8372f66f` 任务不再因共用的 git 设置与别的任务正在增删的工作树而偶发失败），主 CI 51833076894（前四笔）与 51859602787（后两笔）全绿；code map 与 `docs/architecture.md` 对着源码再读过一遍；修好的旧毛病、看得见的变化与等用户定的事汇成[收口说明](./closing-notes-2026-12-25.md)；整体迁移置 Done | `architecture/rfc629-shared-program-guards` 与 `architecture/rfc739-direct-writes` 改成按类型认表；余项：不在必选范围里的各有归处，见验收记录 §13 |
| — | **2026-12-25 对账**（[review-2026-12-25](./review-2026-12-25.md)，收口对账） | 以下为其后关闭的后继：plan §0 第 10 条按这一行之后的行数计 | — |

2026-12-04 对账补登最后 13 行（[review-2026-12-04](./review-2026-12-04.md) F20）：RFC-476～478、544、546 与 RFC-571 起的后继此前只记在各自三件套与 `STATE.md`，按族补齐；此后每个后继收口时追加一行（§0 第 11 条）。

「结构锁 / 覆盖范围」列（2026-11-10，RFC-479 / S11）：G1～G14 指 RFC-376 的硬结构门（`tests/architecture/rfc376-structural-guards.test.ts`，G2 context 值级 DAG、G3 / G4 public 边界、G6 application 直接 effect、G7 模块分层、G9 部署分支、G14 入口可达）；「全 src」= `packages/backend/src` 的全部源文件，括号里是用例断言的语料下限；「指定 N 个文件」= 只读点名的文件；负对照指合成 fixture 或对真实文件的变异；「未登记 guard-manifest」的锁不受 RFC-317 的语料下限与负对照普查约束。逐行依据是各锁的源码与 `architecture/guard-manifest.json`。

各后继的 exact-SHA 与 hosted 证据以其自身三件套为准；本总纲的历史汇总见 `archive-20261016-plan.md` §1、§3.2。

### 1.3 阶段划分（2026-11-09）

按 [review-2026-11-09](./review-2026-11-09.md) 的对账与 proposal D17，迁移分两段记账：

| 阶段     | 内容                                                                                                                         | 状态            | 进度口径                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------- |
| 结构阶段 | 依赖方向、装配根、执行链、NodeRun 身份、apply 生命周期（P0、W2、W3、S1～S8）                                                 | 2026-11-03 完成 | 各后继的结构规则退出门                                                     |
| 实质阶段 | public 合同、`composition/` 全模块只装配、治理补洞、装配余项、纯逻辑归位（S9～S13，已关闭）；认证 / 凭据 / 能力一族、存量用例归位、事务内外发事件的门、跨 context 表访问清偿（S14～S17，2026-12-04 新增）；platform 去业务词汇、治理补洞第二轮（S18、S19，2026-12-06 新增，已完成）；模块级服务状态（S20，2026-12-16 完成）、platform 去业务词汇第二轮（S21，2026-12-18 完成）、W9-C2 与 W9-E（2026-12-18 完成）、W5（2026-12-20 完成）、W4-E8（2026-12-23 完成）、W4-E5 与 W9-D（2026-12-25 完成） | 2026-12-25 完成 | design §14 的不变量与各后继退出门；搬迁计数只是 W9-D 的退出门之一 |

design §14 的历史对账值（不折算为整体进度）：原有 17 条判据中 9 条达标、3 条接近、4 条未达、1 条没有可靠度量；2026-11-09 新增的 5 条均未达
（review §3 的两张表）。**2026-12-04**（[review-2026-12-04](./review-2026-12-04.md) §3）：22 条中 16 条达标、5 条未达、1 条仍无可靠度量（另新增“跨 context 表访问”一行，当前 116 + 11 条，未达）；
未达的 5 条（跨 context 内部 import、模块级可变单例、`services/` 业务实现、public 类型污染、`public/operations` 的导出）全部属 S14，
无度量的一条（事务内外发事件）由 S16 给出精确门；新增的一行（跨 context 表访问）由 S17 清偿。**2026-12-09**（[review-2026-12-09](./review-2026-12-09.md) §3）：23 条中 21 条达标；
未达的 2 条是跨 context 表访问（6 条：S15 清单内 2 条、S17 第十三批 4 条）与模块级可变单例（RFC-673 扩大普查口径后待迁 32 条，归 S20；同一新口径下本窗口 250 → 235、没有新增）。
**2026-12-16**（[review-2026-12-16](./review-2026-12-16.md) §3）：23 条中 21 条达标；跨 context 表访问到 0；未达的 2 条是模块级可变单例（待迁 7，RFC-711 在制；普查看漏冻结的工厂结果，R40 补口径）
与减速带上限（RFC-653 的三个下限落后实测，来自非后继提交，R41 收紧）。同日 RFC-711 Done（`b86b5040`）与 R40 / R41 的测试提交（`43616370`）之后：模块级可变单例待迁 0
（账本例外 203 = R40 口径的普查 203），RFC-653 的下限按实测收紧。**2026-12-22**（[review-2026-12-22](./review-2026-12-22.md) §3）：23 条中 22 条达标——模块级可变单例到 0，达标；
未达的 1 条是减速带上限：RFC-653 的事务回调下限在收紧之后又落后 3 个（651 对 654，来自 RFC-715、718），R55 收紧并写明下限的口径（§0 第 9 条）。**2026-12-25**（[验收记录](./acceptance-ac1-ac14-2026-12-25.md) §8、[review-2026-12-25](./review-2026-12-25.md)）：24 条全部达标。
结构阶段“完成”指上表所列后继各自的退出门成立，不等于相关的全仓判据都已成立，读者留意三处：

- S6 的退出门本就限定 task-execution；design §14 的全仓判据“composition 内实现 = 0”由 S10 承接。
- S2 的“装配层无隐式缺省”在 profile 合同层成立；模块 composition 的本地适配器回退由 S12 承接。
- S5 留给“S6 及后继各域 RFC”的 43 个跨 context 内部文件对与 55 对 type-only 越 DAG 边，分给运行时驱动一族（§4.7）、W5 与 S9。

## 2. 每个后继的统一切换协议

1. **Baseline / Oracle**：先锁当前 API、状态、事件顺序、恢复、依赖与异常路径；
2. **Additive contract**：落 domain / application port 与未接线实现，不改生产 writer；
3. **Single-consumer cutover**：一个 consumer / 纵切原子切到新实现；
4. **Facade stabilization**：旧 import 只剩一跳无状态适配，新代码禁止依赖旧路径；
5. **Contract**：consumer 归零且稳定后删除 facade / 旧读者，结构门收紧。

禁止两套独立业务 writer 双写；schema expand 兼容期允许同一 writer 在同一事务维护新字段与确定性的旧投影。禁止以运行时
feature flag 长期双跑新旧引擎。

Schema 批次规则：只 expand，不在同批 drop / rename；回填幂等、可中断、可重复；新旧 oracle mismatch 必须为 0；读者切换可
`git revert`，已应用迁移不回滚；收缩前证明在途 task / resume 兼容；两种 provider 都做 fresh / upgrade 与 schema admission
验证，并覆盖适用平台。已发布的不可倒退数据见 design §16。

Facade 只许 re-export 或参数形状适配；不得含 DB 查询、状态、授权、重试、分支、广播、回退或模块级可变状态。

## 3. 下一批后继：立即整改队列

排序依据见 [review §6](./review-2026-10-16.md#6-刷新后的后继顺序)。每项都是独立 RFC，开工前须用户批准；括号内是
它承接的原波次。

### S1 NodeRun 每任务单调序号（W7-A）

> 后继：[RFC-374](../RFC-374-node-run-sequence/proposal.md)（Done，2026-10-19，`291a5c3f3`）。S1b（所有受支持二进制都晚于 RFC-374 后删除 id 回退）待立项。2026-10-17 研究发现：PostgreSQL 迁移链今天不能给已有表加列，需新增升级种类 V8；`max+1` 与 tasks 计数器都会重开 RFC-369 的同任务冲突，分配改用 identity 分配表；迁移只能接在 RFC-370 未发布的 0259 / 0035 之后，执行时机待用户决定。
>
> 2026-10-23：S1b 不再单独立项，由 RFC-395 II-b 删除清单 D4（nullable seq 与 ID 兜底退出新执行读取）承担，见 RFC-395 plan §6.13。

- **目标**：消除“ULID 字典序 = 先后”的判据（review F6）。
- **范围**：两种 provider 的 `node_runs` 增加 `seq`；唯一铸造程序在同一事务内分配每任务单调值并保证 `UNIQUE(task_id, seq)`；
  存量行按现有 id 序回填（保持历史判定不变）；`isFresherNodeRun`、domain 与 SQL 两份 supersession、各处 `orderBy(nodeRuns.id)`
  与手写 id 比较改为比较 `seq`；回填完成并稳定后删除 id 回退。
- **退出门**：生产路径不存在按 node_run id 判断先后的比较（结构门锁定）；同毫秒连续铸造与“后铸造行 id 更小”的用例按 `seq`
  得到正确结果；在途任务 resume 兼容；两种 provider 迁移 fresh / upgrade 通过。
- **前置 / 冲突**：迁移编号排在 RFC-370 在制迁移落地之后；与 S6 共享 `nodeRunMint` / freshness，二者串行。
- **能力影响**：无产品能力变化；新旧判定只在原判据出错的情形下不同。

### S2 唯一模块工厂图与生命周期程序（W9-A/B 提前）

> 后继：S2a → [RFC-379](../RFC-379-daemon-lifecycle-program/proposal.md)（Done，2026-10-20，`1faae97cd` + `24b91ba6e`；G12 由程序与 `rfc379-daemon-lifecycle-guard` 落实）。四路只读研究确认：两个 provider 的作业 id 集合相同而后台顺序不同；PostgreSQL 现行启动顺序有四个功能缺陷（MR 终止对账先于孤儿收割、内置工具目录先于模板、托管升级结算早于执行权、运行时注册表与定向续跑竞争）；关停 30 秒宽限从未生效。S2b 拆为七个 RFC 依次推进：[RFC-380](../RFC-380-daemon-module-bundles/proposal.md)（同构模块组每会话构造一次，Done，`99944c201`）→ [RFC-381](../RFC-381-daemon-integration-bundles/proposal.md)（集成、定时任务、融合，Done，`682018fd4`）→ [RFC-382](../RFC-382-daemon-task-execution-bundle/proposal.md)（任务执行组，每会话唯一的任务驱动协调器与实时运行配置，Done，`fddf8bf74`）→ [RFC-383](../RFC-383-daemon-employee-automation-bundles/proposal.md)（数字员工、开发自动化，Done，`e9fcfc58a`）→ [RFC-384](../RFC-384-daemon-intent-bundle/proposal.md)（意图，Done，`1f60faa5d`）→ [RFC-385](../RFC-385-daemon-execution-generation/proposal.md)（执行世代按进程划分，修单机 PostgreSQL 重启后的执行恢复，Done，`f495e8e76`）→ [RFC-386](../RFC-386-task-drive-coordinator-factory/proposal.md)（每次调用的协调器改经工厂：子任务启动与续跑、按意图类型重建工作区排除配置、统一按认领世代的失败上报、子任务沿用会话运行配置，Done，`3450e6872`）→ [RFC-387](../RFC-387-task-continuation-semantics/proposal.md)（门控唤醒、房间续跑、仓库准备重试、融合适配器语义统一，驱动释放收尾，`createTaskDriveCoordinator` 删除，Done，`684972dbb`）→ [RFC-388](../RFC-388-task-execution-runtime-merge/proposal.md)（两个 provider 运行时函数合一，纯重构，Done，`8186c9852`）→ [RFC-389](../RFC-389-maintenance-worker-root-bootstrap/proposal.md)（维护 Worker 根迁入 bootstrap，线程内一张中立图，Done，`2b2919cee`）→ [RFC-390](../RFC-390-neutral-http-binding/proposal.md)（中立 HTTP 绑定：SQLite 改走 `composeProviderAppDeps`，Done，`02dae8e7f`）→ [RFC-391](../RFC-391-neutral-daemon-graph/proposal.md)（中立应用图：`bootstrap/` 下一张应用图 + 一张会话图 + 适配表，Done，`b1799e6bc`）→ [RFC-392](../RFC-392-unified-test-entry/proposal.md)（统一测试入口：删除 `server.ts` 的 SQLite 测试路径与回退，HTTP 组合迁入 `bootstrap/`，Done，`64dd81e8d`）。S2b 完成；S2c 进展见下方「S2c 部署 profile」条。

- **目标**：消除装配根复制与同一生命周期内的重复构造（review F2、F4），并为托管 profile 提供唯一落点。
- **建议拆分**：
  - **S2a 生命周期程序**：一份 provider-neutral 程序给出启动恢复步骤、runtime / 后台作业工厂与 close participant，两种
    provider 共同消费；测试锁定两者的有序作业 id 清单相同；补阶段、依赖、就绪、健康与停止回执字段；同批删除无生产调用方的
    8 个 timer 启动函数。
  - **S2b 工厂图**：同范围各入口共享按生命周期实例和共享键唯一构造的模块；SQLite 与 PostgreSQL 的应用装配合并为
    一张 provider-neutral 图（以 `server.ts` 现有的 provider 无关挂载表为起点）；`DefaultTaskDriveCoordinator` 只在 bootstrap
    构造；移除 `deps.x ?? composeX(...)` 形态的测试回退；Worker 根迁出 `platform/`。
  - **S2c 部署 profile**（后继：[RFC-393](../RFC-393-cli-bootstrap-separation/proposal.md) `cli/` 与 `bootstrap/` 分离，Done，`a1a37759e` + `d31298011`；[RFC-394](../RFC-394-typed-deployment-profile/proposal.md) 类型化部署 profile，Done，`b84ff545e`；
    `StartOptions` 实测已有 77 槽，后继 RFC 见 RFC-393 proposal §7）：以类型化的 profile 取代 55 槽 `StartOptions` 覆盖与各模块的 `select*` 助手；消除 `cli/` ↔
    `bootstrap/` 互相依赖；入口根不再按部署模式分支。
    2026-10-21 起余项（单机默认值集中、执行权端口去部署字面量、入口根瘦身）因与 RFC-395 改动面冲突暂停；RFC-395 已于
    2026-10-29 Done，阻塞解除，待立项（编号届时另取）。2026-10-30 现状：`ExecutionAuthorityPort.mode` 仍在，业务层部署分支 5 处，
    `migrate` / `verify-database-restore` 仍是 `main.ts` 的命令分支。
    余项第 2 项（执行权端口去部署字面量）：[RFC-425](../RFC-425-execution-authority-without-deployment-literal/proposal.md)（Done）——删除
    `ExecutionAuthorityPort.mode`，部署种类与 SPA 标记由 profile 下传，部署分支 5 → 2。
    余项第 2 项余下部分（定时备份来源移出 provider 适配表、执行可用性的单机回落）：
    [RFC-426](../RFC-426-scheduled-backup-source-and-unbound-execution-status/proposal.md)（Done）——定时备份经系统运维模块的备份
    协调端口，顺带修复单机 PostgreSQL 定时备份落成手动家族且带工作树；部署分支 2 → 1。
    余项第 3 项（入口根瘦身）：[RFC-427](../RFC-427-entry-root-command-assembly/proposal.md)（Done）——`main.ts` 的命令依赖装配迁入
    `bootstrap/`，`migrate` / 两个校验命令成为部署描述的操作。
    余项第 1 项（单机默认值集中、选择项改必填、死槽清理）：72 项盘点见
    [RFC-428 inventory](../RFC-428-dead-deployment-selections/inventory.md)，分四步推进；第一步
    [RFC-428](../RFC-428-dead-deployment-selections/proposal.md)（Done）删去四个死槽 / 被遮蔽槽（72 → 68）；第二步
    [RFC-429](../RFC-429-evidence-deployment-selections/proposal.md)（Done）把 evidence 一组收拢到 `evidenceArtifacts`（68 → 64）；第三步
    [RFC-430](../RFC-430-derivable-deployment-selections/proposal.md)（Done）删余下三个可派生项（64 → 61）。盘点第 1 步（死槽 / 被遮蔽 /
    可派生 11 项）至此完成。第二步 [RFC-431](../RFC-431-standalone-selection-defaults/proposal.md)（Done，`90e1d0974`）把单机默认值集中到
    单机 profile：`standaloneSelections({ appHome })` 给出 39 项必填与 6 项托管独有能力（单机 `null`），装配层不再补缺省；新增
    `graphDevelopmentArtifacts`（61 → 62）保住单机图开发证据的根目录。第三步 [RFC-432](../RFC-432-session-selection-factories/proposal.md)
    （Done，`b4b24cff1`）把需要会话图的 10 项改为两侧都给的工厂（单机给本地构造函数、托管给闭包），合同变为 49 必填 + 6 必填可空 + 7 可选。
    第四步 [RFC-433](../RFC-433-explicit-presence-selections/proposal.md)（Done，`7dfa6454d`）把按有无区分部署的 7 项改为显式：执行权威单机给本地权威，
    `secretBox` 改为启动锁之后调用的工厂，5 项托管独有能力单机 `null`；合同 62 项 = 51 必填 + 11 必填可空、无可选。S2c 至此完成。
- **退出门**：同一组件按生命周期实例与共享键唯一构造；不存在 provider 专属或部署专属的装配函数；入口根只做参数解析与 profile 选择；
  后台作业全部经唯一生命周期程序且都有 stop；两种 provider 的作业清单一致。
  2026-12-13 就地修订（RFC-294 R35）：“每模块每进程构造一次” → “同一组件按生命周期实例与共享键唯一构造”。
  原因是会话切换需要重建应用，宿主状态又需连续。下列 S2 和 §1.2 的原文保留作历史证据，新增行为要求由 S20 与 AC-15 验证。
- **前置 / 冲突**：`server.ts`、`cli/start.ts`、`cli/postgresqlDaemonApplication.ts` 正在被 RFC-370 改动，S2 须在其当前在制品
  落地后串行开工；RFC-370 后续的托管装配直接落在工厂图上。
- **能力影响**：无；以启动 / 关停 / 恢复行为对拍。
- **S2 Done（2026-11-03，RFC-433 `7dfa6454d` 主 CI 全绿后按源码核对；attempt 1 一个 e2e 分片超时被取消、无日志，重跑 attempt 2 全绿）**：退出门全部成立——
  - 每模块每进程构造一次：模块组按会话构造、应用图对每个模块组只构造一次（`rfc380-daemon-module-bundles`）；部署选择项由 profile 每进程
    给一次，需要会话图的由工厂每会话调用一次（RFC-432）；单机 SQLite → PostgreSQL 迁移后旧会话关闭、新会话在新库上重组。
  - 不存在 provider 专属或部署专属的装配函数：一张应用图、一张会话图、唯一 provider 适配表（`rfc391-neutral-daemon-graph`）；部署差异只在
    两个 profile（`bootstrap/standalone.ts`、`bootstrap/crewstation*.ts`），合同 62 项全部显式、装配层无隐式缺省与有无分支
    （`rfc431-standalone-selections`）；`bootstrap/` 之外的部署分支站点只剩 CrewStation 事件收件箱端口的通道字面量
    （RFC-376 `deployment-mode-branch-sites` = 1）。
  - 入口根只做参数解析与 profile 选择：`rfc427-entry-root`，以及 RFC-394 锁「入口不按部署种类分叉」。
  - 后台作业全部经唯一生命周期程序且都有 stop：`rfc379-daemon-lifecycle-guard`；运行时句柄的 `stop` 是必填
    （`bootstrap/daemonProviderRuntimeSession.ts:51`）。
  - 两种 provider 的作业清单一致：`rfc379-daemon-lifecycle` 的 G12 用例（完整 provider 记录得到相同的单机清单，托管只多声明过的项）。

### S3 死代码清扫

> 后继：[RFC-375](../RFC-375-backend-dead-code-sweep/proposal.md)（Done，2026-10-17，`0360e116d`）。仍不可达的生产文件只剩 RFC-375 design §4 保留清单（27 个，由 RFC-376 的 G14 入口可达性门锁定）。

- **范围**（逐项以 HEAD 复核后删除，改指相关测试）：development-automation 的 `composition/required-ports.ts` 与
  `ReconcilerPorts.effectExecutor`；digital-employee 的投机 command / query 端口与仅被它们引用的 DTO；collaboration 无人使用的
  public 符号（仅本模块使用的移入 application）；`services/` 中零生产 import 的文件（如 `taskArchive.ts`、`capabilityTemplates.ts`、
  `accountAuthPolicy.ts`）与只被测试使用的再导出；`services/scheduler.ts` 的 `failTask` / `cancelTaskRow`；
  `prepareWorkflowTriggerLaunch`；从入口不可达的生产文件。
- **退出门**：清单内条目删除；从 `main.ts` 与 Worker 入口不可达的生产文件只剩有明确理由保留的条目。
- **前置 / 冲突**：逐文件避让 RFC-370 在制文件。**能力影响**：无。

### S4 治理简化（W0-R 模型修订）

> 后继：[RFC-376](../RFC-376-architecture-hard-gates/proposal.md)（Done，2026-10-17，`3a81b7551` + `19ad368d1`）。G12（两 provider 生命周期清单一致）按设计留 S2a。

- **范围**：落 design §13.1 的硬结构门（新增 context 值级无环、`platform` 不 import `modules`、application 直接 effect、
  composition 禁 drizzle / schema / `node:fs` / `child_process` 的值依赖与 SQL、业务层零部署分支；生命周期清单一致 G12 留给 S2a。
  全部门的初始 allowlist 在 RFC-376 阶段 B 从当时已提交 HEAD 重算，以文件对或符号根计）；把全量库存账本（owner、跨 context 边与 exception、public surface、mutation、
  background / ambient、事务外效、facade、commons、status 投影）降为本地按需报告并停止提交（不新增 CI workflow）；撤销 provenance
  两笔提交协议与 CI 的全历史 checkout 需求；删除增长许可（T17）与按行号编号的条目；修正模块级可变单例与后台作业的计数口径；
  引入 design §13.1 所述的小计数文件。
- **退出门**：普通生产改动不再需要账本伴随提交；每条硬门都有会红的变异测试；报告可从任意已提交源码按需重新生成；
  `docs/dev-gotchas.md` 中只为旧账本机制存在的条目标为历史。
- **前置 / 冲突**：阶段 B 以 RFC-375 / RFC-377 已提交为前置，按 RFC-376 design §9 避让他人 WIP；不再运行旧 census。
  design §3.1 DAG 与 `rfc294Target.ts` 常量同批维护。**能力影响**：无（只改测试与 CI）。

### S5 恢复 context DAG 与 platform 单向依赖

- **范围**：拆除 {collaboration, memory, resource-catalog, task-execution} 与 {development-automation, integration} 两个值级环；
  collaboration 对 task-execution 内部的引用改经 task 拥有的 tx-bound participant；`services/humanGateComposition.ts` 收进
  collaboration 装配；任务生命周期写入序列从 `platform/persistence/sqlite/` 迁回 task-execution infrastructure；工作区 GC 策略归
  source-control / task-execution；退役 `legacySqliteTransportMechanisms.ts` 这类 drizzle / schema 再导出桶；legacy `Actor`
  不再出现在模块 public 合同中。
- **退出门**：context 值级依赖无环且 ⊆ design §3.1；`platform` → `modules` = 0；无 drizzle / schema 再导出桶。
- **前置 / 冲突**：S2b 之后更便宜。**能力影响**：无。
- **2026-10-23**：「工作区 GC 策略归 source-control / task-execution」与「任务生命周期写入序列迁回 task-execution」两步由 RFC-395 II-b 的跨域收口承担（RFC-395 plan §6.13、design §14）。
- **2026-10-30 对账**：退出门未成立——context 值级 SCC 仍为 2（同上两组）、off-DAG 9 对；`platform` → `modules` 19 个文件对；
  `legacySqliteTransportMechanisms.ts` 与 `services/humanGateComposition.ts` 仍在；9 个模块 `public/` 文件仍 import legacy `Actor`。
  见 [review-2026-10-30](./review-2026-10-30.md) §3。
- **2026-10-31 第一步（[RFC-399](../RFC-399-context-dag-platform-one-way/proposal.md)，Done）**：退出门三条规则成立——context 值级 SCC 2 → 0、
  越出 DAG 的值级 context 对 9 → 0、`platform` → `modules` 19 → 0、`legacySqliteTransportMechanisms.ts` 删除；新增 17 条 required-SPI 虚线。
- **2026-10-31 第二步（[RFC-400](../RFC-400-collaboration-task-participants-actor/proposal.md)，Done）**：collaboration 对 task-execution
  内部的 17 个文件对改经 TE 自有 tx 参与者（跨 context 内部文件对 73 → 56）、`services/humanGateComposition.ts` 删除、模块 public
  合同去 legacy `Actor`（8 个 public 文件 + 5 个经 public 转出的声明源；`PUBLIC_SURFACE_DEBT` 137 → 120、
  `CAPABILITY_COMPATIBILITY_DEBT` 22 → 18、RFC-317 R1 229 → 220）。提交 `8ebd3e1e9` + `01d3788e0`，CI `41220303849` 全绿。
  **S5 Done**；余下的跨 context 内部文件对（56）与 type-only 越 DAG offered 边归 S6 及后继各域 RFC。

### S6 task-execution 执行机制归位

- **范围与顺序**：见 design §5.5（kernel 机制库 → script 试点 → 其余 kind → fanout / 聚合装配线与引擎编排 → workgroup 与动态
  工作流引擎迁入 task-execution）。
- **退出门**：`nodeMechanics.ts` 删除、`legacyArgs` 消失、`TaskMechanicsState` 只出现在装配、engine 不 import `@/services`、
  `runAssembly` 不再位于 `services/`、协调器只在 bootstrap 构造；task-execution `composition/` 只剩装配。
- **前置 / 冲突**：S2b 之后；与 S1 串行。**能力影响**：无；以现有执行矩阵与恢复 oracle 对拍。
- **2026-10-30 对账**：前置已满足，退出门均未成立（`nodeMechanics.ts` 5,698 行、`runAssembly` 仍在 `services/schedulerAssembly.ts`、
  `legacyArgs` 11 处）；已成立的只有 engine 不 import `@/services`，协调器构造已收敛到 `taskDriveCoordinatorFactory.ts` 一处。
- **第一步（[RFC-402](../RFC-402-task-execution-kernel-script-pilot/proposal.md)，Done 2026-10-31，`da5ad65b8`）**：design §5.5 第 1、2 步——执行机制库
  `engine/kernel/`（assembly、隔离 / 合并 / 清理、许可、NodeRun ledger）、删除 `services/` 下七个文件、许可注册表显式实例化、script 节点试点。
  退出门中「`runAssembly` 不再位于 `services/`」成立；`nodeMechanics.ts` 4,621 行，其余退出门未成立。
- **design §5.5 第 3 步（按生命周期拆为四个 RFC）**：
  - [RFC-403](../RFC-403-task-execution-small-leaf-executors/proposal.md)（Done 2026-11-01，`2874dd182` + `d18850d35`）：code-host-call、
    input、output、review、clarify、clarify-cross-agent 迁入 `engine/node/<kind>/`，分支判定 / 跳过与端口读取归 `application/`；
    `nodeMechanics.ts` 4,621 → 3,656 行；
  - [RFC-404](../RFC-404-task-execution-child-call-executors/proposal.md)（Done）：call-workflow / call-workgroup 的共享主体迁入
    `engine/node/shared/child-call/`，两个执行器各在 registry key 目录；
  - [RFC-405](../RFC-405-task-execution-agent-single-executor/proposal.md)（Done）：agent-single 主体迁入 `engine/node/agent-single/`，
    经 task-execution 自有端口执行，`legacyArgs` 消失；`nodeMechanics.ts` 2,496 → 598 行，只剩工作组主机线；
  - [RFC-406](../RFC-406-task-execution-workgroup-host-executor/proposal.md)（Done）：workgroup host 主体迁入 `engine/node/agent-single/`，
    执行器两条 lane 共用端口；`nodeMechanics.ts` 删除，退出门「`nodeMechanics.ts` 删除」成立。design §5.5 第 3 步至此全部落地。
- **design §5.5 第 4 步（两件互不依赖，分两个 RFC）**：
  - [RFC-407](../RFC-407-task-execution-fanout-assembly-lines/proposal.md)（Done）：`wrapperMechanics.ts` 的 fanout 分片 / 聚合装配线迁入
    `engine/node/agent-single/`，与 agent 线共用端口，`FanoutAttemptPort` 的实现在 engine；`wrapperMechanics.ts` 1,954 → 730 行，只剩 wrapper
    的 data / scopeDriver / workspace 绑定与 git wrapper 的工作区 helper；
  - [RFC-408](../RFC-408-task-execution-task-control-plane/proposal.md)（Done）：`taskEngineApplication.ts` 的任务控制面迁入
    `engine/task/runTask.ts` 与 `taskSettlement.ts`，composition 只剩端口绑定与执行状态装配；DAG 结构图迁为 `engine/scope/dagGraph.ts`
    （scope 解释器层的第一个文件）。三个引擎类仍委托给 composition 绑定的主体：DAG scope 解释器迁入 `engine/scope/`、workgroup 轮次与
    动态工作流引擎迁入 task-execution 各待立 RFC。
- **scope 解释器**：[RFC-409](../RFC-409-task-execution-dag-scope-interpreter/proposal.md)（Done）：`runScope` 与 `deriveFrontier` 迁入
  `engine/scope/`，`services/dispatchFrontier.ts` 删除（frontier 判定进 `engine/scope/`，wrapper 定义图进 `domain/`）；composition 的
  `taskDagScope.ts` 只剩端口绑定。workgroup 轮次与动态工作流引擎迁入 task-execution 仍待立 RFC。
- **动态工作流生成引擎**：[RFC-410](../RFC-410-task-execution-dynamic-workflow-engine/proposal.md)（Done）：生成 pass 迁入
  `engine/task/dynamicWorkflowGenerate.ts`，编排代理与生成判定迁入 `domain/`，第二层校验迁入 shared，第一层校验经端口注入；删除
  `services/dynamicWorkflowRunner.ts` 与 `services/orchestratorAgent.ts`。workgroup 轮次引擎迁入 task-execution 仍待立 RFC。
- **workgroup 轮次引擎**：[RFC-411](../RFC-411-task-execution-workgroup-turns-engine/proposal.md)（Done）：轮次驱动迁入
  `engine/task/workgroup/`，端口进 `application/ports/`，纯函数进 `domain/workgroup/`，持久化适配器随表回到 task-execution `infrastructure/`；
  resource-catalog 下的轮次文件删除，两类 SPI 退役。
- **scheduler 残余**：[RFC-412](../RFC-412-task-execution-scheduler-residue/proposal.md)（Done）：自动提交推送迁入
  `engine/node/commit-push/`、只读巡检迁入 `engine/task/`，`TaskMechanicsState` 迁入 composition，删除 `services/scheduler.ts`。
- **composition 只剩装配（第一步）**：[RFC-413](../RFC-413-task-execution-wrapper-workspace-merge-recovery/proposal.md)（Done）：
  续跑前合并恢复与 wrapper 隔离工作区的建立 / 重建 / 合回迁入 `engine/kernel/`，wrapper 工作区端口实现与 wrapper 运行账本迁入
  `engine/wrapper/`；composition 的 `executionMergeRecovery.ts` / `wrapperRunLifecycle.ts` 删除，`wrapperMechanics.ts` 只剩绑定。
  协调器构造核对：生产只在 bootstrap 构造（RFC-386 / 387 守卫），`services/task.ts` 的测试专用装配随 W4 E1 退役。composition 其余
  非装配逻辑（数字员工执行核心、托管代理调用准备、动作执行运行器、provider 后台循环等）逐个核对后另立 RFC。
- **composition 只剩装配（第二步）**：[RFC-414](../RFC-414-task-execution-composition-io-out/proposal.md)（Done）：composition 不再直接读写
  数据库、文件系统与 git——八处 I/O 迁入 `infrastructure/`（RFC-376 `composition-forbidden-import-files` 中 task-execution 的七条随之销账，
  21 → 14），新结构锁补上持久化 helper 与 `util/git`。仍留在 composition 的应用逻辑（数字员工执行核心、动作执行运行器编排、托管代理调用
  准备、provider 后台循环）另立 RFC。
- **composition 只剩装配（第三步）**：[RFC-415](../RFC-415-task-execution-digital-employee-action-application/proposal.md)（Done）：
  数字员工 Reaction 执行核心与 agent / script 动作执行器迁入 `application/`，宿主任务启动收为窄端口 `launchHost`（到根启动内核请求的映射留在
  composition 绑定），状态读与工作区入口检查经环境端口；`composition/actionExecutionRunners.ts` 删除。
- **composition 盘点（2026-11-01）**：RFC-415 后逐文件核对 task-execution `composition/` 全部 108 个文件（9,197 行）：约 11 个文件各含 40 行以上的
  应用 / 适配器逻辑，另有少量小块；按 design §2「composition/ 下其余文件一律视为待归位的实现」与常驻规则 8 分批另立 RFC，顺序见
  [RFC-416 proposal §7](../RFC-416-task-execution-hosted-agent-invocation-infrastructure/proposal.md)。
- **composition 只剩装配（第四步）**：[RFC-416](../RFC-416-task-execution-hosted-agent-invocation-infrastructure/proposal.md)（Done）：
  托管（CrewStation）agent 调用准备迁入 `infrastructure/crewstation/agentInvocationPreparation.ts`（review F10 点名的偏差），composition 的
  `crewstationAgentInvocation.ts` 删除；托管 MCP 诊断会话迁入 `infrastructure/crewstation/mcpDiagnosticSessions.ts`，composition 只把系统代理核心
  与会话接在一起。
- **composition 只剩装配（第五步）**：[RFC-417](../RFC-417-task-execution-hosted-run-execution-infrastructure/proposal.md)（Done）：
  托管 agent 运行范围与托管材料引用、执行 owner 里的工作区 owner 判定 / owner 改写 helper / 能力缓存与判定 / 恢复证明 / 命令对账循环 / Intent
  scratch 释放迁入 `infrastructure/crewstation/`，provider 中立的任务材料准备迁入 `application/`；`crewstationTaskRunSelection.ts` 与
  `crewstationExecution.ts` 只剩构造与注入。
- **composition 只剩装配（第六步）**：[RFC-418](../RFC-418-task-execution-provider-background-application/proposal.md)（Done）：
  provider 后台循环与会话控制迁入 `application/providerBackground.ts`，legacy 清扫、节奏常量、文件配置源与定时任务执行经端口由 composition
  绑定（RFC-416 §7 原第 3 项提前，本地 agent 调用适配器待 runtime-management public 合同）。
- **composition 只剩装配（第七步）**：[RFC-419](../RFC-419-task-execution-host-launch-recovery-infrastructure/proposal.md)（Done）：
  数字员工与动作执行的宿主任务启动适配、借用工作区参与者迁入 `infrastructure/hostTaskLaunch.ts`，恢复管理面迁入
  `infrastructure/taskRecoveryAdministration.ts`（推翻 RFC-415 §6.1 把启动映射留在 composition 的落位）。
- **composition 只剩装配（第八步）**：[RFC-420](../RFC-420-task-execution-execution-state-residue/proposal.md)（Done）：
  执行状态绑定里的残余逻辑迁出——闭包端口读、上一次 fan-out 尝试的消费记录、fan-out agent / 源端口种类解析与子调用的继承面迁入
  `application/`，wrapper body 的进入与调用行 iso 的重建迁入 `engine/`，协作者投影迁入 `domain/`（RFC-416 §7 第 4 项；不把
  `TaskMechanicsState` 整体收为端口，改用窄入参与泛型状态）。
- **composition 只剩装配（第九步）**：[RFC-421](../RFC-421-task-execution-agent-invocation-stack/proposal.md)（Done）：
  agent 调用栈的中立部分（两段式准备、系统代理与冒烟核心）迁入 `application/`，本地 agent 调用适配器与本地调用准备迁入
  `infrastructure/local/`（RFC-416 §7 第 2 项第一段；各运行 family 的打开逻辑另立 RFC）。
- **composition 只剩装配（第十步）**：[RFC-422](../RFC-422-task-execution-run-family-openers/proposal.md)（Done）：
  五个运行 family 的打开逻辑迁入 `infrastructure/local/` 与 `infrastructure/crewstation/`，别的模块的实现经 task-execution 自有端口注入，
  composition 只选取 provider 并注入（RFC-416 §7 第 2 项第二段）。
- **composition 只剩装配（第十一步，收口）**：[RFC-423](../RFC-423-task-execution-composition-assembly-only/proposal.md)（Done）：
  定时任务启动 / 触发器参与者、托管恢复选择、准备 GC 的阶段分派与 worker 维护迁入 `infrastructure/`；收口锁钉住 `composition/` 的装配形状。
- **协调器只在 bootstrap 构造**：[RFC-424](../RFC-424-retire-test-only-task-drive-entries/proposal.md)（Done）：
  `services/task.ts` 的测试专用驱动入口（工厂装配、人工门唤醒、动态工作流续跑准入、仓库准备重试）删除或迁入 `tests/helpers/`，两个动态工作流
  用例改走生产确认命令；src 中协调器工厂只在 bootstrap 装配（RFC-386 盘点锁）。
- **S6 Done（2026-11-02，RFC-424 `556a45573` 主 CI 70/70 与 windows-platform 全绿后按源码核对）**：退出门全部成立——`nodeMechanics.ts`
  已删（RFC-406）、`legacyArgs` 0 处（RFC-405）、`TaskMechanicsState` 只出现在 task-execution `composition/`（RFC-412 起）、engine 不 import
  `@/services`、`runAssembly` 不在 `services/`（RFC-402）、src 中协调器工厂只在 `bootstrap/daemonModules/taskExecution.ts` 装配（RFC-424，
  RFC-386 盘点锁）、`composition/` 只剩装配（RFC-423 收口锁）。余项另立、不属本波退出门：`services/task.ts` 余下的生产部分（延后仓库准备、
  同步预览等）随 W4-E1 余项；测试侧 legacy 工作组状态模块（`tests/helpers/legacyWorkgroupState.ts`）的使用方改指或删除。

### S7 唯一 AtomicApply 引擎（W6）

- **范围**：`platform/atomic-apply` 提取唯一状态机（以 ResourcePackage 合同为基线），Intent 以 provider 接入；合并两套资源写入栈；
  收敛改为持久 claim / lease 并作为一个作业注册进生命周期程序；fusion approve / skill restore 做故障点对拍后接入或证明不适配。
- **退出门**：lifecycle 实现 1、资源写入栈 1、收敛循环 1；同一非法输入在 Intent、资源包与普通 CRUD 得到同一错误码；
  旧 nonterminal journal 归零后删除旧引擎。
- **前置 / 冲突**：S2a 之后（收敛作业落在生命周期程序上）。**能力影响**：错误码收敛属用户可见变化，须列入口与错误码呈批。
- **2026-10-30 对账**：RFC-395 T10 交付唯一状态机 `platform/atomic-apply`（Intent 与资源包为场景适配器，一个恢复作业挂两个场景），
  两份进程内锁已删，10-16 记录的错误码分叉已消失（两条写入路径共用 `domain/agentDependencies.ts`）；仍不成立的是资源写入栈两份。
  收敛持久 claim、fusion approve / skill restore 接入未核。
- **2026-10-31 核对（[RFC-401](../RFC-401-single-resource-write-stack/proposal.md)，Draft）**：上条有两处需要更正。①错误码没有收敛：
  `domain/agentDependencies.ts` 带 `intent / application / catalog` 三种语义参数，三条入口对名称冲突、缺失引用、自依赖、循环、runtime 与
  成员校验仍返回不同错误，资源包内循环会落成 `internal-error`。②写入栈不止两份：普通 CRUD、技能 operation 生命周期、种子与模板入口
  各有编排。另两项核实：收敛只有一个作业，但 apply 没有持久 lease / fencing（`platform/atomic-apply/convergence.ts:7-9`）；fusion approve
  与 skill restore 适合接入 AtomicApply。RFC-401 的用户可见变化（proposal §5）待用户确认；含 schema 的 Part B 排在 RFC-398 之后。
- **2026-11-02**：用户确认 RFC-401 proposal §5 的 12 项与 §7 两项，全部按推荐（记录见 RFC-401 proposal §7）。RFC-401 转 In Progress；
  RFC-398 已 Done，Part B 的前置满足。
- **2026-11-02 RFC-401 A1**：agent 的写入栈合一（唯一写入参与者，普通 CRUD / Intent / 资源包 / 模板 / 种子都经它），三入口错误收敛；
  其余五类按 A2～A4 分步。
- **2026-11-02 RFC-401 A2**：MCP 与 plugin 的写入栈合一；资源包覆盖保持规格不变不再重装插件。
- **2026-11-02 RFC-401 A3a**：workflow 的写入栈合一（普通 CRUD / Intent / 资源包 / 内建目录 / 种子都经唯一参与者）；Intent 允许 workflow
  重名，提交不再跑完整图校验（草稿期图校验只提示）。
- **2026-11-02 RFC-401 A3b**：workgroup 的写入栈合一（普通 CRUD / Intent / 资源包都经唯一参与者）；Intent 的成员与重名错误收敛到普通编辑。
- **2026-11-02 RFC-401 Part B**：AtomicApply 持久 claim / lease / fencing（`atomic_apply_claims`，owner `platform/atomic-apply`）；skill 的写入栈合一
  （唯一 skill 写入参与者，普通 CRUD / ZIP / restore / fusion / Intent / 资源包都经它）与 skill 写入场景（`skill_apply_journal`，resource-catalog），
  fusion 不再经 tx-bound capability 直写技能版本；旧技能 operation 的写入生命周期删除，启动兼容执行器保留。六类资源各一个写入参与者。
- **2026-11-02 RFC-401 T6 收尾（RFC-401 Done）**：agent / workflow / workgroup 的零生产调用 legacy 写函数与 YAML 导入写入者删除
  （连同不可达的 `agentReferences.ts`、`legacy/importRefs.ts`），用例夹具只走生产写入入口；AC-1 结构锁的这三类旧导入方清空。
- **S7 Done（2026-11-02，RFC-401 收口提交 `cb33528ec` 主 CI 全绿后按源码核对）**：退出门全部成立——lifecycle 实现 1（`platform/atomic-apply`
  一套状态机，Intent / 资源包 / 技能三个场景都经 `createAtomicApply`，`rfc395-a6-atomic-apply` 锁定）；资源写入栈 1（六类资源各一个写入参与者，
  `rfc401-resource-write-participants` 锁定，技能一类余下的旧导入方只做旧格式记录的启动排空与簿记）；收敛循环 1（维护作业里唯一一处
  `atomicApply.converge` 收敛三个场景，另有启动步骤 `skill-operation-recovery` 的一次性收敛，claim 持久且带 lease / fencing）；同一非法输入
  三入口同一错误（RFC-401 六类错误矩阵）；旧技能 operation 生命周期删除，旧格式记录由启动兼容执行器排空（RFC-401 AC-5）。

### S8 `util/git` 叶子化与剩余 KNOWN（W5 一部分）

> 后继：[RFC-377](../RFC-377-util-git-leaf/proposal.md)（Done，2026-10-17，`8e09ca089`）：KNOWN_VIOLATIONS 7 → 0，后端 / 全仓值级 SCC 0 / 0。`util/git` 物理迁入 source-control infrastructure 不在 S8，归 §4.3 W5 余项。

- **范围**：把 `util/git.ts` 对 `services/git*` 的动态反向 import 改为参数注入，销 git 环族与两条 util→upper；shared
  `outputKinds` 注册改为注入、frontend 递归渲染改 children / render callback，可作为同批或独立小批。
- **退出门**：后端值级 SCC = 0；`KNOWN_VIOLATIONS` 中上述条目删除。**能力影响**：无。

**实质阶段后继（2026-11-09 新增）。** 排序与证据见 [review-2026-11-09](./review-2026-11-09.md) §5～§7。每项都是独立 RFC，
开工前须用户批准。文中的数字取自 HEAD `361945023`，开工前按当时的 HEAD 复核。

### S9 public 合同收敛

> **2026-12-04 关闭（余项转 S14）**：未消费 public 符号 322 → 0；四个 SQL 条件片段撤出 public；`public/operations` 的整体豁免收窄为逐条入账的清单
> （RFC-552）。余下 11 条类型偏差、2 个跨 context 内部文件对、identity-access 与 source-control 两个 `public/operations` 里带后继的旧债，
> 以及备份前凭据封存的那条越 DAG offered 边，都属认证 / 凭据 / 能力一族，转 S14；另一条越 DAG offered 边（工作区回收的认领类型）
> 转 W5（[review-2026-12-04](./review-2026-12-04.md) §2、§4、R14）。

> 后继：task-execution ↔ collaboration 第一步 [RFC-480](../RFC-480-te-collaboration-public-unconsumed-sweep/proposal.md)（Done，2026-11-10，`bb7da0e8d` + `489526d4a`）：两个模块的未消费 public 符号清零（181 + 24 → 0；减速带按 context 分项，两项上限 0，其他 context 合计 91）、task-execution `public/operations` 退役（有该入口的模块 8 → 7）、public 类型偏差 88 → 77。第二步 [RFC-481](../RFC-481-te-owned-human-gate-ports/proposal.md)（Done，2026-11-11，`fdc78adf8`）：人工门的三组端口类型改由 task-execution 声明并从 `public/types` 交出，task-execution → collaboration 的 8 条越 DAG 类型边清零（越 DAG 的 offered 文件对 55 → 47），两个帧函数的开放类型与 collaboration 删除工厂的持久化句柄销账（public 类型偏差 77 → 74）。第三步 [RFC-482](../RFC-482-te-participant-bindings-small-families/proposal.md)（Done，2026-11-11，`42b52316d`）：三个事务参与者、clarify 指令持久化、任务主题查询与 run selection 读取改经 RFC-400 的装配期绑定，task-execution 的 public 撤出六个符号（run selection 的读取收成闭合接口 `TaskRunSelectionReads`，空操作 `reselectRunInTx` 删除），引擎直接读自己的 clarify 指令表（public 类型偏差 74 → 68）。第四步 [RFC-485](../RFC-485-te-row-query-bindings/proposal.md)（Done，2026-11-11，`9699ad3fd`）：`createNodeRunQueries`、`createTaskGateQueries`、`createNodeOutputQueries` 三个行形状查询工厂撤出 task-execution 的 public——collaboration 经同一份装配期绑定取工厂，memory 的装配输入收 bootstrap 在根 db 上建好的两个只读端口，开门参与者的 node-run 读取由 task-execution 按事务交入，task-execution 只交出闭合读取接口 `TaskNodeRunReads`、`TaskNodeOutputReads`（public 类型偏差 68 → 65）。第五步 [RFC-483](../RFC-483-human-gate-badge-read-model/proposal.md)（Done，2026-11-11，`8f7463f57`）：`nodeRunStatusCondition`、`taskGateOpenCondition`、`taskGateVisibleCondition` 撤出 task-execution 的 public，评审与澄清徽标的联合投影归 collaboration 的徽标读模型，谓词经同一份装配期绑定交入，查看者判定与两个徽标用例迁入 application（public 类型偏差 65 → 57）。task-execution ↔ collaboration 这一对至此收口：collaboration 消费的 task-execution 类型污染与两个模块的未消费 public 符号都为 0，两者之间没有越 DAG 的 offered 文件对与跨 context 内部文件对，三个片段不再从任何 `public/*` 导出；剩下的 11 条 public 类型偏差都在 task-execution 的 public、由其他 context 消费，随各自的 context 对处理；S9 与 S13 在 `review.ts` 上的串行约束随之解除。第六步 [RFC-550](../RFC-550-public-unconsumed-sweep-ten-contexts/proposal.md)（Done，2026-11-23，`bb34878c7`）：另外十个 context 的未消费 public 符号清零（71 个连同三轮连锁共 118 个名字撤出，三个撤空的 public 文件删除），未消费合计 88 → 17、public 类型偏差 54 → 53；余 identity-access 9、source-control 8 由第七步处理。第七步 [RFC-551](../RFC-551-public-unconsumed-sweep-identity-source-control/proposal.md)（Done，2026-11-23，`08d67376d`，补正 `7f9ef1a5d`）：identity-access 与 source-control 清零（判据先修：类的构造参数属性；31 个名字撤出），全仓未消费 public 符号 17 → 0、全部减速带上限为 0，S9 第 3 项完成。第八步 [RFC-552](../RFC-552-public-operations-exemption-narrowing/proposal.md)（Done，2026-11-23，`f9c709afa`）：检测器不再整体豁免 `public/operations`（S9 第 1 项的检测器部分完成），只放行操作合同类型与描述工厂；knowledge-evolution 的运维函数改由 composition 交出、连锁撤出 14 个类型；显形的七条旧债入账（四个 development-automation 句柄合同的开放载荷、OIDC provider 仓储、source-control 仓储存储两条），public 类型偏差 53 → 59。第九步 [RFC-553](../RFC-553-knowledge-evolution-task-initiator-port/proposal.md)（Done，2026-11-23，`f21441af5`）：第 5 项清偿 knowledge-evolution → task-execution 的两条跨 context 内部文件对（17 → 15），模块分层违规随之清零。余项 [RFC-554](../RFC-554-small-structural-gates/proposal.md)（Done，2026-11-23，`a74820d0b`）：`export-star-barrels` 清零，`application-direct-effect-files` 只剩 RFC-375 保留清单上的 intent 维护清理。第十步 [RFC-555](../RFC-555-mission-continuation-required-port/proposal.md)（Done，2026-11-23，`2263968b9`）：Mission 续接经 required-ports 与指定 adapter，跨 context 内部文件对 15 → 14。第十一步 [RFC-556](../RFC-556-provider-ports-through-designated-adapters/proposal.md)（Done，2026-11-23，`e11512bb1`）：四个 provider 实现经指定 adapter，14 → 10。第十二步 [RFC-557](../RFC-557-task-execution-launch-and-deletion-wiring/proposal.md)（Done，2026-11-23，`014a79f85`）：10 → 7，`rfc328` provider-bridge 债务清空。第十三步 [RFC-558](../RFC-558-webhook-ingress-event-center-port/proposal.md)（Done，2026-11-23，`aee8de63c`）：7 → 6。第十四步 [RFC-559](../RFC-559-memory-consumer-owned-ports/proposal.md)（Done，2026-11-23，`83b179ac0`）：DAG 外 offered 边 44 → 35。第十五步 [RFC-560](../RFC-560-fusion-engine-task-port/proposal.md)（Done，2026-11-23，`c640d1132`）：35 → 33，knowledge-evolution 的 public 收窄 7 个符号。第十六步 [RFC-561](../RFC-561-aggregate-read-source-ports/proposal.md)（Done，2026-11-24，`7e5b37e36`）：33 → 26，五个来源 context 的 public 收窄 8 个符号。第十七步 [RFC-562](../RFC-562-hosted-publication-journal-platform/proposal.md)（Done，2026-11-24，`b3850ff9a`）：26 → 11，托管对象发布日志归 platform/content，表归属债 120 → 117，public 类型偏差 59 → 56，目标 DAG 多一条虚线 required 边。第十八步 [RFC-563](../RFC-563-content-reference-own-shapes/proposal.md)（Done，2026-11-24，`b2a26ea9b`）：11 → 7，source-control 与 resource-catalog 不再按名字取 runtime-management 的材料类型。第十九步 [RFC-564](../RFC-564-system-agent-run-vocabulary/proposal.md)（Done，2026-11-24，`4f1dcae66`）：7 → 4，系统代理运行的词汇只由目标 DAG 上的消费方按 runtime-management 的名字取。第二十步 [RFC-565](../RFC-565-bound-owner-reads/proposal.md)（Done，2026-11-24，`ff3442970`）：public 类型偏差 56 → 45，task-execution 与 source-control 的裸句柄读改由 bootstrap 在根句柄上建好交入。第二十一步 [RFC-566](../RFC-566-development-purpose-selection-bootstrap/proposal.md)（Done，2026-11-24，`948d2353c`）：DAG 外 offered 边 4 → 2，development-automation 不再按名字取 integration 的 public。第二十二步 [RFC-567](../RFC-567-workflow-name-fragment-binding/proposal.md)（Done，2026-11-24，`f8dc493ec`）：public 类型偏差 45 → 42，S9 退出门点名的四个 SQL 片段都不从任何 `public/*` 导出。第二十三步 [RFC-568](../RFC-568-execution-resource-query-bindings/proposal.md)（Done，2026-11-24，`0a1069435`）：42 → 40，三个 owner 收裸句柄的查询工厂都不在 public 上。第二十四步 [RFC-569](../RFC-569-public-callback-members-closed/proposal.md)（Done，2026-11-24，`412767ff0`）：40 → 35，四处回调成员与一处裸 typeof 收成闭合形状。第二十五步 [RFC-570](../RFC-570-run-selection-projection-owner-and-typed-completeness-checks/proposal.md)（Done，2026-11-24，`26c56a6ee`）：35 → 32，运行选择投影归 owner、两个完整性检查收具名类型；余下 32 条的分类见上面的余项对账。

- **目标**：让“跨模块只走 public”在内容上成立（proposal D15，review R10 / F12 / F19）。先做 task-execution ↔ collaboration：
  类型污染清单的 94 条里 47 条属于这一对，它也是最宽的一条边界（collaboration 取 task-execution 65 个符号）。
- **范围**：
  1. `public/operations` 收口：task-execution 的兼容写原子（`setTaskStatus`、`setNodeRunStatus`、`transitionNodeRunStatusTx`、
     `mintNodeRun` 等；模块外 5 个使用文件）改走 task 拥有的决定 participant 或端口；identity-access 的
     `DrizzleOidcProviderRepository`、source-control 的 `invalidateRepositoryWorkspaceFacetCaches` 与仓储记录类型撤出或改为端口；
     knowledge-evolution 的 5 个运维函数移到 commands / participants。架构检测器对 `public/operations` 的整体豁免收窄为
     操作描述及其句柄合同（design §3.2 的定义）。
  2. 清偿类型污染清单（`PUBLIC_SURFACE_DEBT`，94 条）：持久化句柄与 drizzle 类型 43 条（SQL 条件片段 `nodeRunStatusCondition`、
     `taskGateOpenCondition`、`taskGateVisibleCondition`、`workflowNameExpression`，与收裸 db 句柄的查询工厂）换成 owner 提供的
     业务查询，tx-bound participant 的构造方式由后继 design 给出；开放类型 39 条收成闭合接口；日志器类型 6 条与其余 6 条逐条
     处理。确属合同的形态先改检测规则并经用户确认（proposal D15），不留例外清单。
  3. 未消费 public 符号清零（322 个，其中 task-execution 181 个）：没有消费方的撤回；只被本模块使用的移回内部。
  4. collaboration 不再把 task-execution 的 SQL 片段拼进自己的查询，评审 / 澄清读取 task 事实改经业务查询；由此牵动的用例按
     proposal D14 迁入 application。2026-11-11 RFC-483 裁决（可推翻）：两条徽标计数受 RFC-359 AC-11 的单语句预算约束，不改成
     返回 DTO 的业务查询；谓词撤出 public、经 consumer 自有的装配期绑定交入，联合投影由 collaboration 的徽标读模型明确拥有
     （design §3.3），查看者判定与两个徽标用例迁入 application。见 RFC-483 design §7。
  5. 认领 S5 / S6 留下的余债：43 个跨 context 内部文件对中，除 task-execution → runtime-management 的 18 对（随运行时驱动一族，
     §4.7）与指向 source-control 的 5 对（随 W5）外的 20 对；55 对 type-only 越 DAG offered 边逐对清偿，或经用户确认并入
     design §3.1 的目标 DAG。2026-11-12 RFC-489 销去 task-execution → runtime-management 的 18 对，并销去本机任务代理根
     指向 source-control 的 2 对与 resource-catalog 的 1 对（后者原属本项的 20 对）；精确清单余 22 对：本项 19 对、指向
     source-control 的 3 对。2026-11-13 RFC-491 把只供契约用例的本机兼容运行移出生产，销去它指向 source-control 的 1 对；
     精确清单余 21 对：本项 19 对、指向 source-control 的 2 对。它的入参取 memory 的 public 查询，那一个越 DAG 的 offered 文件对随之
     销账（46 → 45）。
- **退出门**（都可从源码判定）：`PUBLIC_SURFACE_DEBT` 为空；检测器不再整体豁免 `public/operations`，且该入口在全部模块只含
  操作描述及其句柄合同；未消费 public 符号 = 0，减速带上限为 0；`nodeRunStatusCondition`、`taskGateOpenCondition`、
  `taskGateVisibleCondition`、`workflowNameExpression` 不再从任何 `public/*` 导出；第 5 项认领的 20 个内部文件对从精确清单中
  销账，越 DAG offered 边的精确清单为空或与修订后的目标 DAG 一致。
- **前置 / 冲突**：未消费符号的减速带计数由 S11 提供（S9 的第一个 RFC 也可自带）；与 W4-E1 共享
  `task-execution/public/operations.ts`，二者串行（E1 先做可直接去掉 `services/task.ts` 这一个使用方）；与 S13 共享
  `collaboration/infrastructure/review.ts`，串行。可按 context 对拆为多个 RFC（task-execution ↔ collaboration、resource-catalog ↔
  task-execution、其余），每个 RFC 的退出门是上述各项在它所认领的那一对上成立。
- **能力影响**：无；查询结果、分页与错误码不变，以现有 review / clarify / 启动用例对拍。

**2026-11-24 余项对账（RFC-570 之后）**：`PUBLIC_SURFACE_DEBT` 余 32 条。把检测器报的类型节点逐个定位后按下一步分四类（各 RFC 的 design 里有位置）：

| 类别                                                   | 条数 | 条目                                                                                                                                                                                                                                                                                                                              | 下一步                                                                                                   |
| ------------------------------------------------------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 要先定检测规则（design §3.2：改规则须用户确认）        | 9    | 日志器类型 4（runtime-management `AgentMaterialCompiler`、`AgentMaterialEvidence`，source-control `selectIsolationWorkspaceFactory`，task-execution `SystemAgentRunFamily`）；借贷式 / 高阶入参的函数类型 2（source-control 两个工作区工厂）；平台机制类型 1（task-execution 合同上的 `CommittedEventRef`）；不透明身份引用 `object` 2 | 逐类裁决：算合同的正当形态就改检测规则，否则给出统一的收法（日志端口、具名的单方法接口、模块自有形状、带品牌的句柄） |
| 能力 / 凭据 / 身份一族                                 | 13   | identity-access 4；resource-catalog 的产物 owner 2；source-control 的作用域授权、工作区维护、凭据与工作区仓储 5；system-operations 的 `ExecutionAuthorityPort` 2                                                                                                                                                                  | 另立 RFC，等 RFC-546 的 Q1～Q3                                                                           |
| 要补全具名 DTO 的 `unknown`                            | 8    | development-automation 两个操作面与配置身份视图 3（约四十处入参与返回）；system-operations 的配置补丁与升级回执 2；runtime-management 的探测回执视图、用量事件与材料证据 3                                                                                                                                                        | 各自立 RFC。其中“原始请求体交给应用层校验”的入参（development-automation 的操作面、system-operations 的配置补丁）先要裁决：改成传输层按 shared 的 schema 解析后交具名类型，还是认作合同的正当形态（后者要改检测规则，须用户确认）；探测回执视图收紧时要给存量回执定兼容口径 |
| 其他                                                   | 2    | runtime-management `AgentMaterialEvidence` 的两个端口式回调（可按 RFC-569 的做法收，随同一合同上的日志器一并处理）；`AgentInvocationProtocol` 经 shared 的清单类型带入的映射类型                                                                                                                                                    | 随上面两类                                                                                               |

2026-11-25 [RFC-604](../RFC-604-public-contract-behaviour-types/proposal.md)（Done，`be07a4e96`）：“要先定检测规则”一类里的日志器与函数类型、“其他”一类里的端口式回调
由本会话裁定（用户 2026-11-25 授权）。平台 `Logger` 是指定的平台合同接口（规则一）；方法参数里带类型的回调是方法签名的一部分（规则二）；输入对象里函数类型的
成员改写为方法签名。`PUBLIC_SURFACE_DEBT` 27 → 19。余下：不透明身份引用 `object` 2 条、`CommittedEventRef` 1 条（结果里的事件引用是给事务属主在提交后发布
用的，收法另议）、有限键映射类型 1 条、`unknown` DTO 4 条，以及能力 / 凭据 / 身份一族 11 条。
2026-11-25 [RFC-605](../RFC-605-opaque-identity-handles/proposal.md)（Done，`170f3e2cc`）：不透明身份引用 2 条改为平台的带品牌令牌 `OpaqueIdentity`（指定的平台
合同类型）；任务房间结果里的 `CommittedEventRef` 1 条去掉（唯一的事务属主从未读它，事件由持久投递送达）。`PUBLIC_SURFACE_DEBT` 19 → 16。余下：有限键映射
类型 1 条、`unknown` DTO 4 条，以及能力 / 凭据 / 身份一族 11 条。
2026-11-25 [RFC-606](../RFC-606-runtime-contract-json-and-closed-mapped-types/proposal.md)（Done，`01306b9ce`）：runtime-management 的 4 条收口——平台 `JsonValue` /
`JsonObject`（指定的平台合同类型）用于用量事件与探测回执视图，清扫失败原因为 `string`，键集合封闭的映射类型算闭合（检测器规则三）。`PUBLIC_SURFACE_DEBT`
16 → 12。余下：system-operations 的自动升级回执 1 条（记录层载荷按 RFC-398 §2.7 不透明，另立），以及能力 / 凭据 / 身份一族 11 条（等 RFC-546）。
2026-11-26 [RFC-609](../RFC-609-capability-template-owner-designated-adapter/proposal.md)（Done，`8cf8ee11d`）：跨 context 内部文件对里能力模板归属方的 2 条收口——资源包
PostgreSQL 事务的 owner-native 合同迁入 resource-catalog 的 application 端口、经 `composition/required-ports` 交出，code-capability 经指定 adapter 只取类型，
事务类型用平台 `PersistenceTx`。跨 context 内部文件对 4 → 2，余下 Integration 用 Task Execution 来源终止能力的 2 条（能力合同一族，延后）。
2026-11-26 [RFC-610](../RFC-610-auto-upgrade-receipt-json/proposal.md)（Done，`0fdb118d8`）：system-operations 的自动升级回执 1 条收口——记录端口
`receipt()` 返回发布出去的 JSON（平台 `JsonObject`），结论的回执随之定型，记录层其余载荷照旧不透明。`PUBLIC_SURFACE_DEBT` 12 → 11，余下的全是
能力 / 凭据 / 身份一族（延后）。

### S10 `composition/` 只装配：全模块收口

> 2026-11-25 [RFC-608](../RFC-608-repository-facts-scan-selection/proposal.md)（Done，`a3def727e`）：development-automation 的最后一处选择（仓库事实在卷内还是进程内扫描）迁入采集器所在的 infrastructure，`composition-control-flow-development-automation` 1 → 0。余下：task-execution 10、source-control 6、system-operations 2（数据库准备的选择受发布升级门预载钩子约束）、integration 1（webhook 入站，挨着密钥箱，不动）、resource-catalog 1（`resourceAcl`，访问控制一族，不动）。
>
> 2026-11-26 [RFC-612](../RFC-612-source-control-composition-implementations/proposal.md)（Done，`1d4faeac5`）：source-control 组合层里两份每次调用都走的实现归 infrastructure——缓存仓库操作原样迁入 `infrastructure/cachedRepositoryOperations.ts`，仓库组写入的 URL 导入选择迁入 `infrastructure/repositoryUrlImport.ts`；`composition-control-flow-source-control` 6 → 4，余下 4 行是候选与提交两个绑定的装配期选择。

> 后继：development-automation 第一步 [RFC-494](../RFC-494-development-employee-type-package-out-of-composition/proposal.md)（Done，2026-11-13，`e11313b6b`）：`employeeTypePackage.ts` 除登记对象外的合同与编解码、它依赖的工具合同登记与旧程序升级迁入 development-automation 的 application，composition 只留登记对象与给 bootstrap 的三个转出，`composition-control-flow-development-automation` 660 → 491。落 application 而非下面“归 domain”的字面：内容按 execution-contract 与 digital-employee 的 public 合同定型，design §3 的矩阵不许 domain 取其他模块的文件（RFC-494 design §6 取舍 1）；其中只依赖 zod 与 shared 的上下文 schema 与工作范围规则可再分进 domain（RFC-494 design §8）。S10 的其余范围由后继步骤承接。
>
> 后继：development-automation 第二步 [RFC-495](../RFC-495-development-platform-work-items-out-of-composition/proposal.md)（Done，2026-11-14，`c08c4db2e`）：`digitalEmployeePlatformWorkItems.ts` 的工作项用例、schema、辅助函数与输入接口迁入 development-automation 的 application（`employeePlatformWorkItems.ts`），四处 infrastructure 与默认时钟改由 composition 注入，composition 这个文件只剩装配，`composition-control-flow-development-automation` 491 → 371；按工作项拆分用例另立（RFC-495 design §8）。S10 的其余范围（`digitalEmployeeWorkspace.ts` 的工作区策略、`missionOperations.ts` / `configOperations.ts` / `graphDeliveryBridge.ts` 的命令处理）由后继步骤承接。
>
> 后继：development-automation 第三步 [RFC-496](../RFC-496-development-employee-workspace-out-of-composition/proposal.md)（Done，2026-11-15，`9688abfd3`）：`digitalEmployeeWorkspace.ts` 的工作区用例、schema、辅助函数与输入接口迁入 development-automation 的 application（`employeeWorkspace.ts`），它依赖的受保护根快照与工作区结果校验一起迁入 application（infrastructure 只留缺省选本机实现的三个包装与给 `taskImageWorkspace` 的三个转出），git 元数据前缀常量迁入 domain，composition 这个文件只剩装配，`composition-control-flow-development-automation` 371 → 274。留下的（RFC-496 design §8）：`taskImageWorkspace` 待 RFC-370 余项释放后改取 application、撤下三个转出；`attemptSupport.ts` 与 `graph-development/employeeWorkspace.ts` 的归位另立；S10 收口时，RFC-495 与 RFC-496 各留的只剩装配的同名文件并入模块装配或改名。S10 的其余范围（`graphDeliveryBridge.ts` / `missionOperations.ts` / `configOperations.ts` 的命令处理）由后继步骤承接。
>
> 后继：development-automation 第四步 [RFC-497](../RFC-497-development-mission-and-config-operations-out-of-composition/proposal.md)（Done，2026-11-15，`b01642940`）：`missionOperations.ts` 与 `configOperations.ts` 两组操作的实现迁入 development-automation 的 application（`missionOperationHandlers.ts`、`configOperationHandlers.ts`），mission 用例要用的模块参与方成员成为 application 端口、`DevelopmentAutomationModule` 继承它，两个 composition 文件只剩装配，`composition-control-flow-development-automation` 274 → 195。留下的（RFC-497 design §8）：`graphDeliveryBridge.ts` 的命令处理（S10 下一步）与 `activityOperations.ts` 的实现；S10 收口时，RFC-495、RFC-496 与本 RFC 各留的只剩装配的同名文件并入模块装配或改名；`DevelopmentAutomationModule` 其余成员与它的装配仍在 `composition.ts`，随 S10 收口与 S12 处理。
>
> 后继：development-automation 第五步 [RFC-498](../RFC-498-development-graph-delivery-bridge-out-of-composition/proposal.md)（Done，2026-11-15，`1aafddf1c`）：`graphDeliveryBridge.ts` 的交付用例连同它的类型与辅助函数迁入 development-automation 的 application（`graph-development/deliveryBridge.ts`），开作用域改用 application 的 `withSelectedAutomationWorkspaceEffects`、时钟由装配给，composition 的这个文件删除，`composition-control-flow-development-automation` 195 → 133。S10 点名的三个文件里，`graphDeliveryBridge.ts` 由此离开 `composition/`；另两个由 RFC-497 迁走实现、只剩装配。留下的（RFC-498 design §8）：其余组合文件的控制流（`graphDevelopment.ts` 14 行、`pipelineEvidence.ts` 9 行、`developmentDelivery.ts` 8 行等；`taskImage*` / `crewstation*` 待 RFC-370 余项）；S10 收口时，RFC-495～497 各留的只剩装配的同名文件并入模块装配或改名；`DevelopmentAutomationModule` 其余成员与它的装配仍在 `composition.ts`，随 S10 收口与 S12 处理。S10 在 source-control 的点名范围（`repositoryPublicationTransport.ts`、`repositoryPreparation.ts` 的 effect 实现归 infrastructure）由后继步骤承接。
>
> 后继：source-control 第一步 [RFC-499](../RFC-499-source-control-transport-and-preparation-effects-into-infrastructure/proposal.md)（Done，2026-11-16，`797bd884e`）：`repositoryPublicationTransport.ts` 的传输实现原样迁入 source-control 的 infrastructure（`infrastructure/repositoryPublicationTransport.ts`），composition 的这个文件删除；`repositoryPreparation.ts` 的输入接口与本机 effect 工厂迁入 `infrastructure/local/repositoryPreparation.ts`，准备绑定迁入 `infrastructure/repositoryPreparationBridge.ts`（两组 effect 必填），composition 的同名文件只留装配与转出；两个全仓零调用方的密钥文件解析删除，`composition.ts` 不再取 `node:fs`；`composition-control-flow-source-control` 198 → 148，`composition-forbidden-import-files` 14 → 12。S10 在 source-control 点名的两个文件里，`repositoryPublicationTransport.ts` 由此离开 `composition/`，`repositoryPreparation.ts` 只剩装配。留下的（RFC-499 design §8）：装配文件的两处本机回落随 S12 第 1 项改为必填注入，文件本身随 S10 收口并入模块装配或改名；`deploymentProfile.ts` 以 `typeof` 本机工厂定型的两个槽位与传输的槽位随 S12 第 6 项改为语义端口，传输内部建凭据供给随之改为注入；source-control 其余组合文件的控制流（`repositoryCandidate.ts`、`repositoryMirrors.ts` 各 11 行等）；`taskImage*` / `crewstation*` 待 RFC-370 余项，`composition-forbidden-import-files` 余下的 12 个都属这一族；`composition.ts` 的模块级缓存与连接投影随 S10 收口与 S12 处理。S10 的其余模块（integration、resource-catalog、system-operations、intent、runtime-management、digital-employee 的余项）与收口由后继步骤承接。
>
> 后继：integration 第一步 [RFC-500](../RFC-500-integration-development-event-observers-out-of-composition/proposal.md)（Done，2026-11-16，`81bb9a42b`）：`digitalEmployeeEventObserver.ts` 的纯投影、游标与三个观察者用例迁入 integration 的 application（`developmentEventObservers.ts`，时钟与激活标识必填），composition 的同名文件只留装配函数（交进程时钟与 `randomUUID`），bootstrap 改为调它；`composition-control-flow-integration` 101 → 74。集中验证时补上代码托管观察者的行为用例（此前没有用例跑它的 `run`）。留下的（RFC-500 design §8）：integration 其余组合文件的控制流（`webhookAdmission.ts` 17 行、`developmentAdapterConfigOperations.ts` 12 行、`codeHostEffects.ts` 11 行、`approvalGateway.ts` 10 行、`digitalEmployeeToolConnections.ts` 7 行、`webhookIngress.ts` 1 行）；`taskImageDevelopmentAdapter.ts` 与 `crewstationDevelopmentAdapters.ts` 待 RFC-370 余项；纯投影与游标随 `MrFactsSnapshot` 迁 domain 时一并下沉；只剩装配的文件随 S10 收口并入模块装配或改名。S10 的其余模块（resource-catalog、system-operations、intent、runtime-management、digital-employee 的余项与 integration 的其余文件）与收口由后继步骤承接。
>
> 后继：integration 第二步 [RFC-501](../RFC-501-integration-webhook-admission-out-of-composition/proposal.md)（Done，2026-11-16，`1ac43b89b`）：`webhookAdmission.ts` 的启动准入、触发器保存校验与校验器工厂迁入 integration 的 application（`webhookAdmission.ts`），composition 的这个文件删除；infrastructure 里只转手它的函数删除，一条 infrastructure → composition 的反向边消失；`composition-control-flow-integration` 74 → 57。留下的（RFC-501 design §8）：integration 其余组合文件的控制流（`developmentAdapterConfigOperations.ts` 12 行、`codeHostEffects.ts` 11 行、`approvalGateway.ts` 10 行、`digitalEmployeeToolConnections.ts` 7 行、`webhookIngress.ts` 1 行）；`taskImageDevelopmentAdapter.ts` 与 `crewstationDevelopmentAdapters.ts` 待 RFC-370 余项；`webhookDispatch.ts` 其余的装配随 S10 收口与 S12 处理。S10 的其余模块（resource-catalog、system-operations、intent、runtime-management、digital-employee 的余项与 integration 的其余文件）与收口由后继步骤承接。
>
> 后继：integration 第三步 [RFC-502](../RFC-502-integration-development-use-cases-out-of-composition/proposal.md)（Done，2026-11-17，`7953576df`）：开发适配器配置操作、代码托管交付桥、审批网关的回执投影与工具连接目录迁入 integration 的 application（`developmentAdapterConfigOperations.ts`、`developmentCodeHostDelivery.ts`、`developmentApprovalGateway.ts`、`developmentToolConnectionCatalog.ts`），组合文件只留装配入口；审批的两份逐字相同的投影合为一份，工具连接 store 的接口归 application；`composition-control-flow-integration` 57 → 17。留下的（RFC-502 design §8）：`webhookIngress.ts` 的一行可用性判断；`taskImageDevelopmentAdapter.ts` 与 `crewstationDevelopmentAdapters.ts` 待 RFC-370 余项；旧的审批装配 `composeApprovalGatewayRunnerFor` 与只有它在用的旧执行适配器（删除要先把系统 mock E2E 改到选定绑定的装配）；组合文件里读 `process.env` 与时钟缺省的位置随 S12 处理。S10 的其余模块（resource-catalog、system-operations、intent、runtime-management、digital-employee 的余项）与收口由后继步骤承接。
>
> 后继：intent 第一步 [RFC-503](../RFC-503-intent-use-cases-out-of-composition/proposal.md)（Done，2026-11-17，`448e40c78`）：平台清单参与者、图校验端口的实现与两条维护命令迁入 intent 的 application（`platformInventoryParticipant.ts`、`workflowGraphValidationProvider.ts`、`maintenanceCommands.ts`），`composition/platformInventory.ts` 与 `composition/graphValidation.ts` 删除，两个工厂经 intent `composition.ts` 转出；`composeIntentMaintenanceCommands` 只交时钟，`dispatch.ts` 去掉多余的判空；`composition-control-flow-intent` 23 → 5。留下的（RFC-503 design §8）：`resourceCatalog.ts` 解析 actor 时的 `throw`（装配期的绑定守卫，随 S10 收口的登记清单或 S12）；`crewstationArtifacts.ts` 与 `crewstationScratch.ts` 待 RFC-370 余项；`maintenance.ts` 回落到文件草稿目录的 `??` 随 S12；`application/maintenance.ts` 的旧函数另立。S10 的其余模块（resource-catalog、system-operations、runtime-management、digital-employee 的余项）与收口由后继步骤承接。
>
> 后继：resource-catalog 第一步 [RFC-504](../RFC-504-resource-catalog-use-cases-out-of-composition/proposal.md)（Done，2026-11-18，`96e678719`）：资源包暂存、任务房协作（连同两个端口接口）与意图上下文的当前授权核对迁入 resource-catalog 的 application（`package/stagedExecution.ts`、`workgroups/taskRoomCollaborators.ts` 与 `workgroups/ports.ts`、`participants/intentContextResourceAuthorization.ts`），内建工作流目录与 MCP 的 ACL 测试失效迁入 infrastructure（`builtinWorkflowCatalog.ts`、`mcpRuntimeTestTransitions.ts`）；`composition/builtinWorkflowCatalog.ts` 删除，新工厂经 resource-catalog `composition.ts` 转出，其余四个组合文件只留装配与转出；`composition-control-flow-resource-catalog` 92 → 77。留下的（RFC-504 design §8）：`resourceAcl.ts` 另立；`resourcePackageMaintenance.ts` 的装配期冲突守卫随 S10 收口的登记清单；`skillContentBinding.ts` 与 `skillVersionCommit.ts` 的缺省选择随 S12；`composition/resourcePackageExecution.ts` 里私有的执行类型与 `routes/resourcePackages.ts` 的围栏副本另立合并；`composeResourcePackageOperations` 的原样转交随 S10 收口；`taskImage*` / `crewstation*` 待 RFC-370 余项。S10 的其余模块（system-operations、runtime-management、digital-employee 的余项）与收口由后继步骤承接。
>
> 后继：digital-employee、system-operations 与 runtime-management 第一步 [RFC-505](../RFC-505-employee-jobs-disk-report-runtime-snapshots-out-of-composition/proposal.md)（Done，2026-11-18，`490d75e04`）：内建作业模板的确保迁入 digital-employee 的 application（`builtinEmployeeJobs.ts`），冻结运行时的快照表并入 runtime-management 的 application（`runtimeSelection.ts`），PostgreSQL 磁盘报告拆成方言读（platform 的 `persistence/postgresqlStorageFootprint.ts`）与拼装（system-operations infrastructure 的 `local/systemMaintenanceDisk.ts`）；三个组合文件只装配；`composition-control-flow-digital-employee` 19 → 13、`composition-control-flow-system-operations` 28 → 26、`composition-control-flow-runtime-management` 23 → 22。三个模块组合层余下的都是 RFC-370 余项，只有 system-operations 的两处装配期路径选择例外。留下的（RFC-505 design §8）：`daemonDatabase.ts` 与 `manualDatabaseMigration.ts` 的路径选择（S10 收口的门允许装配期选择时随上限登记；缺省回落随 S12）；`crewstation*` / `taskImage*` 待 RFC-370 余项；identity-access 的改密用例、code-capability 的未绑定缺省与 integration 的可选装配另立或随 S12。S10 的其余模块（identity-access、source-control、development-automation、task-execution 与 resource-catalog 的 `resourceAcl.ts` 等）与收口由后继步骤承接。
>
> 后继：identity-access 第一步与 intent 第二步 [RFC-506](../RFC-506-password-reset-and-catalog-actor-binding-out-of-composition/proposal.md)（Done，2026-11-18，`88011e010`）：管理员改密迁入 identity-access 的 application（`commands/resetUserPassword.ts`），目录的演员绑定并入 intent 的 application（`resourceCatalog.ts`）；两个组合文件只装配；`composition-control-flow-identity-access` 2 → 0、`composition-control-flow-intent` 5 → 4。identity-access 组合层控制流归零；intent 组合层余下的都是 RFC-370 余项（`crewstationArtifacts.ts` 3 行、`crewstationScratch.ts` 1 行）。留下的（RFC-506 design §8）：code-capability 的未绑定缺省、integration 的可选装配与 system-operations 的装配期路径选择（S10 收口的门允许装配期选择时随上限登记；缺省回落随 S12）；resource-catalog 的 `resourceAcl.ts` 另立；`crewstation*` / `taskImage*` 待 RFC-370 余项。S10 的其余模块（task-execution、source-control、development-automation 与 resource-catalog 的 `resourceAcl.ts` 等）与收口由后继步骤承接。
>
> 后继：development-automation 第六步 [RFC-507](../RFC-507-graph-development-evidence-and-acceptance-out-of-composition/proposal.md)（Done，2026-11-19，`fa4398837`）：`graphDevelopment.ts` 装配入口里内联的设计执行端口实现、证据与人工验收等用例迁入 development-automation 的 application（`graph-development/designExecution.ts` 与 `graph-development/evidenceAcceptance.ts`），组合文件只装配，`composition-control-flow-development-automation` 133 → 119；组合层余下的循环只剩 `pipelineEvidence.ts` 一处。留下的（RFC-507 design §8）：`detailProjection` 与它依赖的 `employeeCaseDetailProjection.ts`、`digitalEmployeeWorkspace.ts`；非 RFC-370 的其余组合文件共 9 个 39 行（`pipelineEvidence.ts` 9 行、`developmentDelivery.ts` 8 行、`graphDeliveryLifecycle.ts` 6 行、`activityOperations.ts` 5 行、`graphDeliveryJob.ts` 4 行、`evidenceStaging.ts` 3 行、`employeeCaseDetailProjection.ts` 2 行、`executionTerminalObserver.ts` 与 `repositoryFactsScanner.ts` 各 1 行）；`crewstation*` / `taskImage*` 待 RFC-370 余项。S10 的其余模块（task-execution、source-control 与 resource-catalog 的 `resourceAcl.ts` 等）与收口由后继步骤承接。
>
> 后继：development-automation 第七步 [RFC-508](../RFC-508-delivery-pipeline-evidence-and-mr-facts-out-of-composition/proposal.md)（Done，2026-11-19，`f07489c9c`）：`pipelineEvidence.ts` 装配入口里内联的流水线证据端口选定实现与 `developmentDelivery.ts` 里的 MR 事实读取、采集迁入 development-automation 的 application（`selectedPipelineEvidence.ts` 与 `developmentMrFacts.ts`；integration 的执行面以结构同形的端口表达），两个组合文件只装配，`composition-control-flow-development-automation` 119 → 102；组合层的非 RFC-370 部分已没有循环。留下的（RFC-508 design §8）：非 RFC-370 的其余组合文件共 7 个 22 行（`graphDeliveryLifecycle.ts` 6 行、`activityOperations.ts` 5 行、`graphDeliveryJob.ts` 4 行、`evidenceStaging.ts` 3 行、`employeeCaseDetailProjection.ts` 2 行、`executionTerminalObserver.ts` 与 `repositoryFactsScanner.ts` 各 1 行）；流水线证据的旧实现；`crewstation*` / `taskImage*` 待 RFC-370 余项。S10 的其余模块（task-execution、source-control 与 resource-catalog 的 `resourceAcl.ts` 等）与收口由后继步骤承接。
>
> 后继：development-automation 第八步 [RFC-509](../RFC-509-development-automation-composition-remainder/proposal.md)（Done，2026-11-19，`de25526b7`）：组合层里余下的非 RFC-370 实现（graph@2 的 MR 交付类型包与编解码、内建作业模板、案例详情投影、活动周期、执行终态唤醒与选定内容核对）迁入 development-automation 的 application，6 个组合文件只装配，`composition-control-flow-development-automation` 102 → 82；非 RFC-370 部分只剩两处装配期选择（`evidenceStaging.ts`、`repositoryFactsScanner.ts` 各 1 行，计入上限）。留下的（RFC-509 design §8）：`graphDevelopment.ts` 的 `detailProjection` 与 `digitalEmployeeWorkspace.ts`（没有控制流，随 S10 收口复核）；`crewstation*` / `taskImage*` 待 RFC-370 余项。S10 的其余模块（task-execution、source-control 与 resource-catalog 的 `resourceAcl.ts` 等）与收口由后继步骤承接。
>
> 后继：task-execution 第一步 [RFC-510](../RFC-510-task-execution-port-completeness-checks-out-of-composition/proposal.md)（Done，2026-11-19，`90c631993`）：组合层里 7 组端口的装配期完整性核对迁入 task-execution 的 application，`composition-control-flow-task-execution` 43 → 17，`rfc423-composition-assembly-only` 的 throw 账本收紧为 3 个文件各 1 条。留下的（RFC-510 design §8）：装配期选择 4 行；运行时绑定与引擎（`taskEngineApplication.ts` 5 行、`humanGate.ts` 2 行、本地配置桥、本地启动配置、`digitalEmployeeExecution.ts`、`nodeExecution.ts`、`executionWorkspaceBinding.ts` 与 `sqliteTaskExecutionContext.ts` 各 1 行）由后继承接；`crewstation*` 待 RFC-370 余项。S10 的其余模块（source-control、resource-catalog 的 `resourceAcl.ts` 等）与收口由后继步骤承接。
>
> 后继：source-control 第二步 [RFC-511](../RFC-511-source-control-port-completeness-checks-out-of-composition/proposal.md)（Done，2026-11-19，`6006cf70a`）：组合层里 7 组端口的装配期完整性核对迁入 source-control 的 application，`composition-control-flow-source-control` 148 → 120。留下的（RFC-511 design §8）：装配期选择与 `repositoryMirrors.ts` 的已登记仓库读取与远端登记用例由后继承接；`crewstation*` / `taskImage*` 待 RFC-370 余项。
>
> 后继：source-control 第三步 [RFC-512](../RFC-512-source-control-repository-mirror-use-cases-out-of-composition/proposal.md)（Done，2026-11-19，`b0fa6513a`）：`repositoryMirrors.ts` 的已登记仓库读取、远端登记与刷新迁入 source-control 的 application，`composition-control-flow-source-control` 120 → 110。留下的（RFC-512 design §8）：装配期选择 9 行按 S10 的分支上限处理；`crewstation*` / `taskImage*` 待 RFC-370 余项。
>
> 后继：code-capability 第一步与 resource-catalog 第二步 [RFC-513](../RFC-513-code-history-and-package-recovery-throws-out-of-composition/proposal.md)（Done，2026-11-19，`57f755178`）：未绑定的空历史读取器与恢复选择的互斥核对迁入两个模块的 application，`composition-control-flow-code-capability` 2 → 0、`composition-control-flow-resource-catalog` 77 → 75。留下的（RFC-513 design §8）：task-execution 组合层的运行时判断由后继承接；装配期选择按 S10 的分支上限处理；`crewstation*` / `taskImage*` 待 RFC-370 余项。
>
> 后继：task-execution 第二步 [RFC-514](../RFC-514-task-execution-composition-try-throw-out/proposal.md)（Done，2026-11-19，`6be6ac4e3`）：驱动入口的 `try` / `finally` 迁入 `engine/task/driveTaskRun.ts`，三处运行期 fail-closed 迁入 application，`composition-control-flow-task-execution` 17 → 11，`rfc423-composition-assembly-only` 的 throw 账本清空。至此 RFC-370 之外的各模块 `composition/` 目录都没有 `try` / `throw`。留下的（RFC-514 design §8）：模块根 `composition.ts` 的模块生命周期、装配期选择按 S10 的分支上限处理。
>
> 后继：S10 的门 [RFC-515](../RFC-515-composition-assembly-only-gate/proposal.md)（Done，2026-11-19，`6c1d87747`）：`architecture/rfc515-composition-assembly-only` 把 RFC-414 / RFC-423 的组合层规则推广到全部模块的 `composition/` 目录与模块根 `composition.ts`，例外清单逐文件登记 33 个；分支上限即 `counts.json` 现值（RFC-515 design D4）。S10 关闭的余项：例外清单清空（RFC-370 的 27 个文件待 RFC-370 余项，模块根的 6 个另立后继）与 `composition-forbidden-import-files` 12 → 0（都是 RFC-370 文件）。
>
> 后继：模块根第一步 [RFC-516](../RFC-516-module-root-runtime-logic-out-1/proposal.md)（Done，2026-11-19，`48dcc1cd0`）：event-center、identity-access 与 source-control 的模块根只装配，运行期部件与用例归 application，RFC-515 门的例外清单 33 → 30。留下的：digital-employee、system-operations 与 task-execution 的模块根（RFC-517）。
>
> 后继：模块根第二步 [RFC-517](../RFC-517-module-root-runtime-logic-out-2/proposal.md)（Done，2026-11-19，`dd2d1b24a`）：digital-employee、system-operations 与 task-execution 的模块根只装配，运行期部件与用例按层归 application 或 infrastructure，至此全部模块根只装配；RFC-515 门的例外清单 30 → 27，只剩 RFC-370 的托管实现（RFC-518 起逐批迁出）。
>
> 后继：RFC-370 余项第一步 [RFC-518](../RFC-518-hosted-implementations-out-of-composition-1/proposal.md)（Done，2026-11-19，`623baace0`）：23 个自足的托管实现原样迁入各模块的 `infrastructure/crewstation/`，`composition-forbidden-import-files` 归零，RFC-515 门的例外清单 27 → 4（余下 4 个调用了本模块的组合助手，由 RFC-519 拆开装配与实现）。
>
> 后继：RFC-370 余项第二步 [RFC-519](../RFC-519-hosted-implementations-out-of-composition-2/proposal.md)（Done，2026-11-19，`8d6797ece`）：余下 4 个托管文件拆开装配与实现，RFC-515 门的例外清单清零。**S10 关闭**：全部模块的 `composition/` 与模块根 `composition.ts` 只装配（RFC-515 门无例外），`composition-forbidden-import-files` 为 0；组合层里余下的是装配期的选择分支，由 `composition-control-flow-*` 上限按实测锁住，其去处随 S12（装配余项）。
>
> 后继：[RFC-622](../RFC-622-source-control-binders-into-application/proposal.md)（Done，2026-11-26，`ade7e1dc1`）：source-control 的候选与提交绑定器（选托管操作宿主还是本地步骤、工作区卷还是本进程）属用例编排，原样迁入 application；`composition-control-flow-source-control` 4 → 0。余下 system-operations 2（与发布升级预载钩子相连）、integration 1、resource-catalog 1、task-execution 9 各自另立。

- **目标**：把 S6 在 task-execution 上达成的状态推广到全部模块，使 design §14 “composition 内实现 = 0”有覆盖全仓的门
  （proposal D16，review R11 / F13）。
- **范围**：
  - development-automation（32 个文件 / 1.53 万行）：`employeeTypePackage.ts` 的合同 schema 与 codec 归 domain（10-16 review F1 已
    点名）；`digitalEmployeePlatformWorkItems.ts` 的工作项用例归 application；`digitalEmployeeWorkspace.ts` 的工作区策略与
    `missionOperations.ts` / `configOperations.ts` / `graphDeliveryBridge.ts` 的命令处理按层归位；
  - source-control（31 个文件 / 0.32 万行）：`taskImage*` 的分派与 effect 实现归 `infrastructure/crewstation/`，跨进程操作按
    design §9.5 类型化；`repositoryPublicationTransport.ts`、`repositoryPreparation.ts` 的 effect 实现归 infrastructure；
  - integration、resource-catalog、system-operations、intent、runtime-management、digital-employee 的余项；
  - `composition-forbidden-import-files` 14 → 0；
  - 把 RFC-414 / RFC-423 的收口锁改写为一条覆盖全部模块的门：无循环与 switch，`try` 与 `throw` 只出现在登记清单内，不做
    DB / FS / 进程 / git 工作。
- **退出门**：上述门对全部模块为绿、例外清单为空；`composition-forbidden-import-files` = 0；上面点名的文件不再位于
  `composition/`；各模块 `composition/` 的分支计数（review F13 的口径）不高于后继 design 给出并经用户确认的上限，该上限写入
  减速带。
- **减速带接口**（2026-11-10，RFC-479）：各模块 `composition/` 的控制流已按 F13 口径（按语法树计数）以
  `composition-control-flow-<module>` 写入 `architecture/counts.json`（`max` = 实测，后继收口时收紧；RFC-484 起低于上限只报不红）；本后继经用户确认的上限直接改这些项，
  新门落地后由它取代。
- **前置 / 冲突**：与 S12 共享模块 composition 文件（同一文件同批只允许一个）；与 RFC-370 余项涉及的 `taskImage*` /
  `crewstation*` 文件逐个避让；development-automation 一块规模最大，可单独立 RFC 先做。
- **能力影响**：无；以数字员工 / 开发自动化的现有用例与托管 E2E 对拍。
- **2026-12-24 就地登记**（[2026-12-24 评估](./review-2026-12-24-extensibility.md) 发现 6，proposal R64）：范围第二条里的“跨进程操作按 design §9.5 类型化”没有做，退出门里也没有这一条，
  所以本节关闭时既没有兑现它，也没有登记余项。今天控制面到任务镜像的调用仍是操作名字符串加未知载荷。它落在 AC-11 的范围里（D10）；用户同日裁定把它移出本轮必选范围、归触发式演进，见 §8 的登记；本节的退出门不含它，Done 不因此重开。

### S11 治理补洞

> 后继：[RFC-479](../RFC-479-governance-gap-fill/proposal.md)（Done，2026-11-10，`0d591604b`）：减速带 42 项每项 `max` = 实测（4 项收紧；当时另把低于上限也判红，与 design §13.4 相悖，2026-11-11 由 [RFC-484](../RFC-484-count-gate-not-above-max/proposal.md) 撤回，Done，`067169518`）；未消费 public 符号 322、public 类型偏差 88 与 19 个模块的 composition 控制流（F13 口径、按语法树计数，合计 1,197 行，临时至 S10）入带；§1.2 增「结构锁 / 覆盖范围」列。
>
> 后继：[RFC-618](../RFC-618-unreachable-production-files-out-of-production-tree/proposal.md)（Done，2026-11-26，`4a39ec7be`）：`unreachable-production-files` 8 → 4——Intent 的字段对账表（测试数据）迁入 `tests/helpers/`，写成起就没有消费方的 portable-import 引用一对与 RFC-271 后只剩用例在用的 YAML 预览 / 选择子投影删除；余下四个各有登记理由（执行权一族按既有约定暂缓、`rfc333` 锁住的续跑测试调用方、RFC-359 §5hn 的方言参照、内嵌插件资产）。

- **范围**：`architecture/counts.json` 六项高于实测的 `max` 收紧到实测值；未消费 public 符号与 public 类型污染条数进入减速带；
  S10 的门落地前临时纳入各模块 `composition/` 的控制流计数（review F13 的口径：行首 `if / for / while / switch / try` 与 `throw`
  的行数）；§1.2 的表增一列“结构锁 / 覆盖范围”并逐行填写；`docs/dev-gotchas.md` 补“收口时收紧上限”一条。
- **退出门**：减速带每项 `max` = 实测值；新计数各有会红的变异测试；§1.2 的新列没有空格。
- **前置 / 冲突**：只改测试、`architecture/counts.json` 与文档，可与任何后继并行。**能力影响**：无。

### S12 装配余项

> **2026-12-04 关闭（第 4 项余项转 S14）**：第 1、2、3、6 项的退出门按源码核实成立（[review-2026-12-04](./review-2026-12-04.md) §4），第 5 项按架构报告实测成立（7 处直接 `setInterval` 全在 `platform/background/`）；
> 第 4 项 28 条登记为进程级例外，`pending` 余 9 条（WebSocket 登记 6、技能启动复核 2、旧测试库夹具 1），随认证一族转 S14。

> 后继：第 2 项 [RFC-520](../RFC-520-shared-resource-package-runtime/proposal.md)（Done，2026-11-20，`b01de1179`）：CLI 包命令根与 daemon 的资源包绑定改调 resource-catalog 的 `composeResourcePackageRuntime`，生产代码里四个资源包工厂只在这个模块工厂里各被调用一次，授权登记归 application。按 bootstrap 全文复核，第 2 项记载的这一处就是全部（身份访问运行时、用户操作、MCP 事务生命周期与诊断早已共用模块工厂）：第 2 项与退出门里对应的一条关闭。其余各项另立后继。
>
> 后继：第 1 项第一步 [RFC-521](../RFC-521-composition-adapter-fallback-gate/proposal.md)（Done，2026-11-20，`bf0eb6971`，补正 `9afd1539d`）：全模块门 `rfc521-composition-adapter-fallbacks` 立起，plan 要求后继 design 列明的那份清单落在门里——组合层的回落构造 114 处，31 处中性默认带类别，83 处适配器回落按模块指定后继、总数只减不增（plan 的按名字基线 50 / 14 / 1 漏掉不以 create / compose 起名的与守卫返回、条件回落的写法）。
>
> 后继：第 1 项第二步 [RFC-522](../RFC-522-employee-and-event-center-required-selections/proposal.md)（Done，2026-11-20，`83edbd8bf`，补正 `fc2ca2ab2`）：digital-employee 与 event-center 的 5 处适配器回落改为必填注入，daemon 的两种部署本来就显式给出这些对象；只剩用例在用的空观察者移进测试助手（留在生产代码里会成为不可达文件）。适配器回落 83 → 78；余下各步按改动面重排：intent / code-capability / memory、system-operations / development-automation、resource-catalog、task-execution、source-control（它的 `select*` 助手接在 task-execution 的运行选项上，放最后）。
>
> 后继：第 1 项第三步 [RFC-523](../RFC-523-intent-code-history-memory-required-selections/proposal.md)（Done，2026-11-20，`20fcbd1dc`）：intent、code-capability 与 memory 的 11 处适配器回落改为必填注入；intent apply 的资源会话绑定与旧版兼容绑定此前在 daemon 的生产路径上一直由回落造，现由 bootstrap 显式构造，维护 worker 取 intent 新增的两个单机选择（维护 worker 的单机效果整体收成一份另立后继）；只剩用例在用的 `applyIntentChangeset` 与未绑定的代码历史读取器移进测试助手（后者留在生产代码里会成为不可达文件）。适配器回落 78 → 67；intent 组合层不再取 resource-catalog 的 infrastructure，`cross-context-internal-file-pairs` 上限按实测 21 → 18。余下：system-operations / development-automation、resource-catalog、task-execution、source-control。
>
> 后继：第 1 项第四步 [RFC-524](../RFC-524-system-operations-development-automation-required-selections/proposal.md)（Done，2026-11-20，`fa52dfdfc`，补正 `8223581fc`）：system-operations 的 9 处与 development-automation 的 7 处适配器回落改为必填注入；`backup` / `restore`、CLI 迁移与种子标记的配置此前在生产路径上一直由回落造，现由 bootstrap 在原来的位置显式给出；daemon 的数据库准备按 `kind` 选一支，S12 点名的“把可空选择转回 `undefined`”在这里删去。删去没有使用方的旧版流水线证据桥后，它是 integration public 一个类型唯一的读者，那条转出随之删去；组合层的打开前恢复入口移走后，application 的同名用例成了不可达文件，一并移进测试助手（daemon 自 RFC-395 II-b 起不再调用）。适配器回落 67 → 51；两项计数按实测收紧。余下：resource-catalog、task-execution、source-control。
>
> 后继：第 1 项第五步 [RFC-525](../RFC-525-resource-catalog-required-selections/proposal.md)（Done，2026-11-20，`b7c1ad51c`）：resource-catalog 的 16 处适配器回落改为必填注入；资源包命令（CLI）的技能内容与两个工件属主、单机维护 worker 的工件恢复与单机 MCP 诊断的探测执行器此前在生产路径上一直由回落造，现由 bootstrap 在原来的位置显式给出（组合层转出本机实现）；技能内容一族的回落只服务用例，四处 daemon 模块装配的用例改给单机部署的生产绑定。集中验证查出两条不写回落原文的锁（按 AST 数回落调用、把本机实现列进“必须调用”清单），按名字与原文片段都扫不到——受影响用例此后还要按被改文件的路径筛出读取其源码的全部用例（`docs/dev-gotchas.md`）。适配器回落 51 → 35；一项计数按实测收紧。余下：task-execution、source-control。
>
> 后继：第 1 项第六步 [RFC-526](../RFC-526-task-execution-required-selections/proposal.md)（Done，2026-11-21，`4de910ff9`）：task-execution 的 16 处适配器回落改为必填注入；任务的操作配置（提交排除模式与可执行文件冻结）此前没有任何调用方给出、两种部署都由回落读本机配置文件，现由 daemon 构造一次交给唯一的驱动入口；单机维护 worker 的归档内容、维护 worker 与数字员工执行的任务取消和人审停靠的工作区存在性、单机部署的节点提示与端口工件现由 bootstrap 显式给出。集中验证查出三类本人缺陷：按 AST 钉单机装配实参的锁；跨上下文文件对的四份逐条清单（`counts.json`、`KNOWN`、preflight 与 rfc328 的桥清单）只改了两份；把 `select*(x?)` 换成会抛错的 `require*` 时入参类型还是可选，`tsc` 看不出没给的调用——后两条记进 `docs/dev-gotchas.md`。适配器回落 35 → 19；一项计数按实测收紧。余下：source-control（第 1 项最后一步，RFC-527）。
>
> 后继：第 1 项第七步 [RFC-527](../RFC-527-source-control-required-selections/proposal.md)（Done，2026-11-21，`49c302647`，补正 `1551dda63`）：source-control 的 19 处适配器回落改为必填注入；单机部署的候选交付与冲突合并此前由回落按请求造本机 effect（部署选择是 `null`、daemon 转回 `undefined`），现由单机选择给本机实现，本机候选工厂带推送用的夹具会话；仓库镜像由 bootstrap 按部署选择的远端显式选本机或托管一支；维护 worker 单机时显式给本机的准备、草稿区与维护文件系统；托管的输入文件留存、任务恢复与 webhook 入口的 CrewStation 事件入口可空、必给。集中验证查出本人缺陷，三条教训记进 `docs/dev-gotchas.md`（codemod 的规则表只认自有键；补必填成员撞上“二选一、都给就拒”的输入，写入方改为联合类型；按 import 选受影响用例漏掉子进程夹具与经未改助手到达的用例，改按 `tests/` 内的传递闭包选）；推送后 CI 又查出一处：用例经没改的提交推送绑定调到改为必填的选择、输入以强转伪造，补正并记进同一文档（契约收紧时再按被改函数在 `src/` 里的调用方选一遍）。适配器回落 19 → 0、`SUCCESSORS` 清空：**退出门里第 1 项的一条成立**（模块组合层没有回落到适配器工厂的写法），bootstrap 里不再有把部署选择的 `null` 转回 `undefined` 的写法。范围里“单机默认值只留在单机 profile”的余项：维护 worker 的单机效果由 [RFC-528](../RFC-528-standalone-maintenance-worker-effects/proposal.md) 收进单机 profile，daemon 一侧按托管能力是否为 `null` 选本机实现的几处随第 6 项。
>
> 后继：第 1 项余项里维护 worker 的一半 [RFC-528](../RFC-528-standalone-maintenance-worker-effects/proposal.md)（Done，2026-11-21，`b675fc097`）：单机维护 worker 的 7 族本机效果由单机 profile 的 worker 部分 `bootstrap/standaloneMaintenanceWorker.ts` 给出（worker 线程不加载 daemon 的单机选择，单机 profile 因此由两个文件构成，第 1 项的措辞随之改写）；worker 打开数据库后只选一次，装配图不再构造本机实现；生产的托管描述符列全这 7 族，托管不混入本机实现。集中验证查出本人一处缺陷（新用例的写法）并修正。第 1 项余下 daemon 一侧按托管能力是否为 `null` 选本机实现的几处（仓库镜像、数据库安装、子仓刷新），随第 6 项。
>
> 后继：第 5 项 [RFC-529](../RFC-529-module-interval-timers/proposal.md)（Done，2026-11-21，`e031a55dd`）：业务模块里直接调全局 `setInterval` 的 8 处（plan 点名的 4 处，另有执行局部的 4 处）改走平台定时原语 `startInterval`，回调、周期、`unref` 与停止时机不变；已有账本只数 `setInterval`、不区分模块与平台，按实测收紧 14 → 7，RFC-529 用例另锁 `clearInterval` 与 `globalThis.` 的写法。集中验证查出本人两处缺陷（新用例的负对照碰了真实语料、子调用共享体撞 RFC-404 的叶子规则）并修正。**退出门里第 5 项的一条成立**（直接 `setInterval` 只出现在平台定时原语）。
>
> 后继：第 3 项 [RFC-530](../RFC-530-task-execution-module-construction/proposal.md)（Done，2026-11-21，`2bd4c9959`，补正 `998ecb1b3`）：task-execution 组合层不再在 import 期构造进程级的执行模块，SQLite 的执行绑定按交入的代次每个会话构造一份；只服务用例的入口移进测试助手。顺带消除单例的一处缺陷：会话关停一次性封存闸门，此前同一进程里由会话工厂新建的 SQLite 会话拿到已封存的同一份。集中验证查出本人两处缺陷（钉着删去参数的锁、把测试助手的取消组合用在已装配会话上的用例）并修正；CI 又查出一处（按名字钉 `cancelAndReadTask` 唯一生产调用方的锁），补正让任务路由的取消改调这个用例。**退出门里第 3 项的一条成立**（`taskExecutionModule` 不在 import 期构造）。
>
> 后继：第 6 项与第 1 项余项的一半 [RFC-531](../RFC-531-deployment-selection-semantic-slots/proposal.md)（Done，2026-11-21，`ac9ebf7ba`）：部署选择合同里以 `typeof <本地工厂>` 定型的 7 个槽位改为拥有方模块导出的具名选择类型（运行时管理、System Agent 运行族、MCP 诊断与 source-control 的 4 个），托管工厂与 daemon 装配不再按本地工厂签名定型；可空的 `repositoryRemote` 换成必填的仓库镜像与镜像刷新，daemon 不再按它是否为 `null` 选镜像与子仓刷新。选择分组随之多一组“两种部署都按会话构造”（托管的镜像按调用它的会话的仓库存储构造）。集中验证查出本人两处缺陷（`rfc394` 的键数、其后露出的 RFC-432 会话工厂同一对象断言）并修正。**退出门里第 6 项的一条成立**（选择合同里没有 `typeof <本地工厂>` 定型的槽位）；是否按模块分组由后继判断。
>
> 后继：第 1 项余项的另一半 [RFC-532](../RFC-532-deployment-database-installation-selection/proposal.md)（Done，2026-11-21，`6a911ae34`）：部署选择合同的数据库安装由可空的安装端口改为必填的 `DaemonDatabaseInstallation`，单机的本机 epoch 路径从 daemon 启动程序搬进 system-operations 的 application（组合层只装配；daemon 够得到的用例不放进只给 CLI 的 V3 迁移面），托管按 release 的安装端口准备。集中验证查出本人五处缺陷并修正（判断原样搬进组合文件使组合层控制流计数 2 → 11 等）。**第 1 项在 daemon 侧的余项收完**（daemon 不再按部署能力是否为 `null` 分支；组合层的适配器回落在 RFC-527 已为 0）。
>
> 后继：第 4 项（模块级可变单例）第一步 [RFC-533](../RFC-533-session-child-task-budget/proposal.md)（Done，2026-11-22，`4d938230a`）：task-execution 的子任务预算不再是进程级单例，每个 daemon 会话装配时构造一份，子调用节点、生命周期放行与设置热应用调同一份；顺带恢复调用链最大深度的热应用（2026-09-01 起丢失，回归用例的断言在 HEAD 上以临时探针复现）。模块级可变单例 79 → 71。集中验证查出本人一处缺陷并修正（以 `as unknown as` 伪造状态的用例缺会话预算，`tsc` 看不到）；推送后 CI 又红出一处（新用例的直线式睡眠，`test-suite-policy`），补正 `b9d0486f5`。
>
> 后继：第 4 项第二步 [RFC-534](../RFC-534-session-process-registrations/proposal.md)（Done，2026-11-22，`252c54a28`）：终态工作区回收策略与记忆蒸馏策略不再是进程级登记，每个 daemon 会话装配时交入（维护 Worker 交具名的从不回收）；删去 `process-registrations` 启动步与恢复前的重登记钩子。模块级可变单例 71 → 66。集中验证查出本人五处缺陷并修正（都是钉旧形状的用例没随改：账本、启动步计数与“每步只跑一次”的判据、字段相邻正则、实参清单），`docs/dev-gotchas.md` 记两条。
>
> 后继：第 4 项第三步 [RFC-535](../RFC-535-session-terminal-watch-and-instance-side-tables/proposal.md)（Done，2026-11-22，`8b625e2a8`）：task-execution 的终态看门不再是进程级登记，每个 daemon 会话建一份、子调用节点、动作执行与已提交事件消费者用同一份；本机执行参与者、迁移对照范围与本机材料引用不再挂进程级侧表，工作区读取能力的登记表归每个读取作用域。模块级可变单例 66 → 61。集中验证没有查出本人缺陷，看门的变异（表挪回模块级）被新用例的语料锁与“两份看门互不唤醒”两条同时认出；推送后 CI 又红出一处（初版把工作区读取能力的私有登记表当成多余删了，RFC-294 的能力伪造门要求它，这条用例在本机两边都撞时限、违例被盖住），补正 `bd3b4a323`。
>
> 后继：第 4 项第四步 [RFC-536](../RFC-536-platform-registrations/proposal.md)（Done，2026-11-22，`577db8ccd`）：配置生效监听、执行状态读取器与事务耗时观察者不再挂进程级登记。模块级可变单例 61 → 58。集中验证没有查出本人缺陷，按 RFC-535 的教训把两个长扫描用例在两边副本里放大时限跑到底再比。其余 58 条：可迁移的登记与绑定 22 条继续拆；凭据 / 访问 / 完整性相邻的 9 条只审功能地单独处理；进程级缓存与计数器 27 条须经用户确认是否保留并修订 design §14 口径（第 4 项的约定）。
>
> 后继：第 4 项第五步 [RFC-537](../RFC-537-database-after-commit-pump/proposal.md)（Done，2026-11-22，`c06e6adab`）：已提交事件的即时投递泵不再挂进程级登记，泵挂在数据库句柄的上下文上、写方按提交所用的库投递。模块级可变单例 58 → 56。集中验证查出一处本人缺陷（RFC-395 的调用方摘要锁钉着被改写方 `clarify/seal.ts` 的全文摘要，补上新摘要与复核说明）；选用例时漏了经测试助手读被改源码的用例，补跑 113 个。其余 56 条：可迁移的登记与绑定 20 条继续拆；凭据 / 访问 / 完整性相邻的 9 条只审功能地单独处理；进程级缓存与计数器 27 条须经用户确认是否保留并修订 design §14 口径（第 4 项的约定）。
>
> 后继：第 4 项第六步 [RFC-538](../RFC-538-mcp-probe-environment/proposal.md)（Done，2026-11-22，`d2bd30700`）：MCP 探测的选项与时钟不再挂进程级的测试接缝，组合根每份应用建一份 MCP 探测环境。模块级可变单例 56 → 55。集中验证查出两处本人缺陷（`rfc392` 钉测试接缝成员清单；环境的时钟成员原叫 `now`，被架构报告按整词记成两个公开面同名字段的消费，改名 `clock`）。其余 55 条：可迁移的登记与绑定 19 条继续拆；凭据 / 访问 / 完整性相邻的 9 条只审功能地单独处理；进程级缓存与计数器 27 条须经用户确认是否保留并修订 design §14 口径（第 4 项的约定）。
>
> 后继：第 4 项第七步 [RFC-539](../RFC-539-database-file-snapshots/proposal.md)（Done，2026-11-22，`bf1ed4716`）：SQLite 文件快照的在途计数不再是进程级状态，挂在数据库句柄的上下文上，备份按所快照的库计数，daemon 会话把自己库的那一份交给迁移安全备份与维护服务的 checkpoint 门。模块级可变单例 55 → 54。集中验证没有查出本人缺陷（准备变异时补强了新用例的语料锁）。其余 54 条：可迁移的登记与绑定 18 条继续拆；凭据 / 访问 / 完整性相邻的 9 条只审功能地单独处理；进程级缓存与计数器 27 条须经用户确认是否保留并修订 design §14 口径（第 4 项的约定）。
>
> 后继：第 4 项第八步 [RFC-540](../RFC-540-sqlite-logical-source-worker-state/proposal.md)（Done，2026-11-22，`2f685c9e4`）：SQLite 逻辑源 Worker 的状态不再是模块级状态，请求处理与逻辑源、契约、初始化标志归每个 Worker 的处理器。模块级可变单例 54 → 51。集中验证没有查出本人缺陷。其余 51 条：可迁移的登记与绑定 15 条继续拆；凭据 / 访问 / 完整性相邻的 9 条只审功能地单独处理；进程级缓存与计数器 27 条须经用户确认是否保留并修订 design §14 口径（第 4 项的约定）。
>
> 后继：第 4 项第九步 [RFC-541](../RFC-541-maintenance-worker-effect-modules/proposal.md)（Done，2026-11-22，`896fc990a`）：维护 Worker 的效果模块不再经 Worker 级登记表，托管入口是自己的薄根、把映射符号名的加载器经效果作用域交给运行时。模块级可变单例 51 → 50。集中验证没有查出本人缺陷。其余 50 条：可迁移的登记与绑定 14 条继续拆；凭据 / 访问 / 完整性相邻的 9 条只审功能地单独处理；进程级缓存与计数器 27 条须经用户确认是否保留并修订 design §14 口径（第 4 项的约定）。
>
> 后继：第 4 项第十步 [RFC-542](../RFC-542-persistence-handle-side-tables/proposal.md)（Done，2026-11-23，`4db5b0f3a`）：行规则错误翻译的会话标记与带围栏的单行写入不再记在进程级侧表里，各自记在会话与根库对象上；单行写入只认登记时的对象本身（与按身份键的旧表同一判定）。模块级可变单例 50 → 48。集中验证查出一处本人缺陷（最初按 `Object.hasOwn` 认根库，包着根库、拦截 insert 的代理会拿到围栏写入），已修并补回归用例，`docs/dev-gotchas.md` 记下这一类。其余 48 条：可迁移的登记与绑定 12 条继续拆；凭据 / 访问 / 完整性相邻的 9 条只审功能地单独处理；进程级缓存与计数器 27 条须经用户确认是否保留并修订 design §14 口径（第 4 项的约定）。
>
> 后继：第 4 项第十一步 [RFC-543](../RFC-543-database-handle-context-registry/proposal.md)（Withdrawn，2026-11-23，实现未提交）：想删 `sessionTables.ts` 的句柄上下文登记表 `contexts`，集中验证查出它是 RFC-395 T18 X1 为冻结的句柄与客户端保留的身份表（冻结对象记不了属性），撤回。这 1 条与迁移历史的进程级缓存 2 条（原列在可迁移里）改列为须经用户确认是否作为例外保留的一类（连同进程级缓存与计数器 27 条共 30 条，修订 design §14 口径须用户确认）；可迁移的登记与绑定余 9 条。
>
> 后继：第 4 项第十二步 [RFC-545](../RFC-545-live-persistence-schema-explicit/proposal.md)（Done，2026-11-23，`d204218c2`）：live 持久化 schema 不再经进程级登记到 platform，bootstrap 的冻结常量显式交给 PostgreSQL 客户端、provider 运行期与句柄上下文。模块级可变单例 48 → 46。集中验证查出三处本人遗漏（钉着被改形状的三条源码锁），已改并复验。其余 46 条：可迁移的登记与绑定 7 条（schema 历史运行时的登记、规范 JSON 片段缓存、日志器配置）；凭据 / 访问 / 完整性相邻的 9 条只审功能地单独处理；须经用户确认是否作为例外保留的 30 条（修订 design §14 口径须用户确认）。
>
> 后继：第 4 项第十三步 [RFC-547](../RFC-547-workspace-insight-daemon-state/proposal.md)（Done，2026-11-23，`e4adb5996`）：workspace-insight 的 SCIP 索引缓存与变更叙述的在途状态不再放在模块级，由组合各构造一份交给用到它们的函数。模块级可变单例 46 → 43。集中验证没有查出本人缺陷。其余 43 条：可迁移 6 条（source-control 的守护进程级状态 4 条、schema 历史运行时的登记 2 条）继续拆；凭据 / 访问 / 完整性相邻的 9 条与进程级 28 条的处理待用户确认（RFC-546 Q1～Q3）。
>
> 后继：第 4 项第十四步 [RFC-548](../RFC-548-source-control-daemon-state/proposal.md)（Done，2026-11-23，`9612c16e6`）：source-control 的批量导入不再放在模块级，由 daemon 应用的组合构造一份交给三处；缓存仓库读缓存的代次与在途合并按库挂在句柄上下文上（句柄上下文多一格按键的模块状态）。模块级可变单例 43 → 39。集中验证没有查出本人缺陷。其余 39 条：可迁移的只剩 schema 历史运行时的登记 2 条（RFC-549）；凭据 / 访问 / 完整性相邻的 9 条与进程级 28 条的处理待用户确认（RFC-546 Q1～Q3）。
>
> 后继：第 4 项第十五步 [RFC-549](../RFC-549-schema-history-runtime-explicit/proposal.md)（Done，2026-11-23，`85c36f1c0`）：schema 历史运行时不再经 platform 的进程级登记，bootstrap 的 live 绑定带着它交到迁移、恢复、备份、逻辑复制、启动准入与 Worker。模块级可变单例 39 → 37。集中验证查出两类本人缺陷（两条源码锁钉着被改的入参；Worker 用例认不出恒真校验的变异），已改并复验。其余 37 条：「可迁移」一类拆完；凭据 / 访问 / 完整性相邻的 9 条与进程级 28 条的处理待用户确认（RFC-546 Q1～Q3）。
>
> 后继：第 4 项第十六步 [RFC-546](../RFC-546-module-singleton-process-exceptions/proposal.md)（Done，2026-11-26，`03008a73a`）：Q1～Q3 由本会话裁定（用户 2026-11-25 授权）。进程级的 28 条登记为例外，design §14 该行改为“不计登记的进程级例外”；凭据 / 访问 / 完整性相邻的 9 条是待迁的服务状态（不登记为例外），随延后的 `ws/` 与 legacy 一族处理，在此之前列在只减不增的 `pending` 里。两份清单在 `architecture/module-singleton-exceptions.json`，RFC-546 守卫钉住判据结果等于两份之和。`pending` 清空时第 4 项的退出门达成。
>
> 后继：第 1 项余项 [RFC-613](../RFC-613-task-run-binding-required/proposal.md)（Done，2026-11-26，`0339842ab`）：task-execution 的 provider 运行期驱动绑定必填（bootstrap 一直给），`bindProviderTaskRunParticipantsInput` 不再为用例退回旧的逐次驱动直绑；旧直绑迁为 `tests/helpers/legacyTaskRunDriveBinding.ts`，与单机选择共用导出的配置桥接。`composition-control-flow-task-execution` 10 → 9。

- **范围**（design §9.3、§10.2 的现状偏差，review F14）：
  1. 模块 composition 的 `select*` 助手与适配器回退改为必填注入，单机默认值只留在单机 profile（`bootstrap/standalone.ts` 与维护 worker 的单机部分
     `bootstrap/standaloneMaintenanceWorker.ts`，RFC-528）；装配处把可空
     选择项转回 `undefined` 的写法随之删除。基线：`x ?? create… / compose…(…)` 50 处（31 处回落到名字带 File / Local / Native
     的工厂），`x === undefined ? create…(` 14 处，`?? new X(` 1 处；日志器一类中性默认不在清理之列，由后继 design 列明；
  2. CLI 命令根与 daemon HTTP 装配并行手写的工厂改为共用同一模块工厂：已核实的一处是资源包 provider / catalog
     （`bootstrap/commandBootstraps.ts` 与 `bootstrap/daemonHttpComposition.ts`），其余由后继 design 列出精确清单；
  3. `taskExecutionModule` 不在 import 期构造，由工厂图构造并注入（依赖 `services/task.ts` 退役）；
  4. 模块级可变单例（报告口径 79 处）按 design §3 常驻规则 5 逐项核对：生产态的 setter / 侧表清除；确属进程级缓存、需要保留的，
     由后继 design 提出并经用户确认后修订 design §14 该行的口径；
  5. 业务模块内 4 处直接 `setInterval`（integration 的 MR 终止控制 worker、resource-catalog 两处 MCP 诊断 effect、task-execution
     的子任务预算告警）改用平台定时原语，或登记为有 owner / stop 的执行局部计时；
  6. 部署选择合同里以本地工厂签名定型的槽位（`typeof compose… / create…`）改为语义端口类型；是否按模块分组为适配器集合由后继
     design 判断。
- **退出门**：模块 `composition/` 与 `composition.ts` 里没有回落到适配器工厂的 `??` / `=== undefined ?` 写法（结构锁，覆盖全部
  模块，中性默认以清单登记）；`bootstrap/commandBootstraps.ts` 不再自行构造资源包 provider / catalog，后继 design 所列的其余
  并行接线同样消除；`taskExecutionModule` 不在 import 期构造；直接 `setInterval` 只出现在平台定时原语与登记的执行局部计时；
  模块级可变单例按 design §14 该行（或经确认修订后）的口径为 0；选择合同里没有 `typeof <本地工厂>` 定型的槽位。
- **前置 / 冲突**：第 3 项在 W4-E1 之后；与 S10 共享模块 composition 文件，串行。**能力影响**：无；以启动 / 关停 / 恢复行为对拍。

### S13 纯逻辑归位

> 后继：[RFC-493](../RFC-493-pure-logic-out-of-infrastructure/proposal.md)（Done，2026-11-13，`489b30bf6`）：清单 31 个名字迁入 resource-catalog 与 collaboration 的 domain（校验本体约 3,100 行，评审的锚点规范化、决定策略表与轮次规则），原位置不留转出；读这些内容的源码锁与 intent 教学登记的读点随之改指。清单之外的规则按 D14 随 S9 与功能 RFC 归位，看过但不进清单的项与理由见 RFC-493 design §5。

- **目标**：模块内分层里便宜的一段——不做 IO 的规则 / 校验 / 策略从 infrastructure 整块迁到 domain 或 application
  （proposal D14，review R9 / F11）。
- **范围**：后继 design 按“函数体内没有 `await`、不取 db / fs / 进程”的判据给出精确清单，清单必含 resource-catalog
  `infrastructure/legacy/workflow.validator.ts` 的 `validateWorkflowDef`（约 2.5k 行同步纯函数）与 collaboration
  `infrastructure/review.ts` 的决策策略表、锚点规范化。
- **退出门**：清单内条目迁出，原位置不留转出。清单即退出门；“规则拒绝所在层”的分布只在 dated review 里跟踪，不是本后继的
  退出条件。
- **前置 / 冲突**：与 S9 共享 `collaboration/infrastructure/review.ts`，串行；其余逐文件避让在制改动。**能力影响**：无；纯函数
  搬迁，以现有用例对拍。

存量模块的其余用例（collaboration 的评审 / 提问、task-execution 的路由操作等）原先不设整体归位的波次，随 S9 与功能 RFC 归位
（proposal D14），是否另立波次留给用户决定（review-2026-11-09 §9）。2026-12-04 按用户授权裁定另立 S15（proposal D19）。

### S14 认证 / 凭据 / 能力一族归位（2026-12-04 新增）

> 后继：第一步 [RFC-638](../RFC-638-source-control-credential-family/proposal.md)（Done，2026-12-04，`765cc9303`）：source-control 的仓库凭据一族——
> `services/repoCredentials.ts` 按层迁入 source-control、`services/` 清空；两处跨 context 的 `cached_repos` 读取与解封改经消费方端口；账户推送凭据路由进
> source-control 的 inbound；source-control 的 `public/operations.ts` 与 integration 的 `public/types.ts` 删除；system-operations 的越 DAG 边销账。
> legacy 横向文件 42 → 40、`services/` 业务实现 1 → 0、public 类型偏差 11 → 9、越 DAG offered 边 2 → 1、表归属账本 116 → 114。
> 第二步 [RFC-639](../RFC-639-identity-access-authentication-family/proposal.md)（Done，2026-12-04，`1a8b35b86`）：identity-access 的认证一族——
> `auth/` 只剩 `actor.ts`、`tokenRedaction.ts`；五个认证 / 用户 / OIDC 路由进 identity-access 的 inbound；凭据准入只收认证运行时；
> 模块根不取 `ws/`、路由与 OIDC 适配（经 `composition/routes.ts`）；identity-access 的 RFC-552 旧债清偿、`public/commands.ts` 删除。
> legacy 横向文件 40 → 17、public 类型偏差 9 → 8、横向目录表归属账本 11 → 2。
> 第三步 [RFC-640](../RFC-640-http-operation-machinery-into-platform/proposal.md)（Done，2026-12-04，`5ba25cdec`）：HTTP 操作机制——登记表与操作路由进
> `platform/http`，platform 经自己的请求主体合同读认证事实、不再取 legacy `auth/`；legacy 横向文件 17 → 14。与下面第 2 项的两处偏离（RFC-640 design §5）：
> 闸门留在 platform（认证事实由 identity-access 的中间件算好放进请求）；`operationAuthority` 不进 platform，改为 identity-access 授权绑定上的方法。
> 第四步 [RFC-641](../RFC-641-resource-acl-endpoints-into-resource-catalog/proposal.md)（Done，2026-12-04，`23ab4852c`）：`routes/resourceAcl.ts` 归 resource-catalog，
> `routes/` 清空；code-capability 从依赖取挂载函数。原计划与 `Actor` 一起设计，拆开是安全的（RFC-641 design §5）。legacy 横向文件 14 → 13。
> 第五步 [RFC-642](../RFC-642-legacy-actor-retirement/proposal.md)（Done，2026-12-05，`9e1891434`）：`auth/actor.ts` 退役。类型由各 context 的
> `application/ports/actor.ts` 声明消费（identity-access public 快照，以类型取），取用函数归 `platform/http`（泛型），铸造不再共享；
> 与第 1 项“`auth/` 归 identity-access”的偏离见 RFC-642 design §5。legacy 横向文件 13 → 12。
> 第六步 [RFC-643](../RFC-643-token-read-redaction-by-owner/proposal.md)（Done，2026-12-05，`d5274c2d5`）：令牌读面脱敏按归属拆开——共用规则进
> shared，出口序列化进 resource-catalog 与 task-execution 的 domain，identity-access 撤回三个临时 public 值；`auth/` 清空（偏离第 1 项的理由见
> RFC-643 design §5）。legacy 横向文件 12 → 11。
> 第七步 [RFC-644](../RFC-644-mcp-surface-into-platform/proposal.md)（Done，2026-12-05，`372e5840a`）：MCP 面原样归 `platform/mcp/`，不取任何模块；
> 工具表与绑定改由 bootstrap 随 OperationCatalog 装配留作余项（与第 4 项的偏离见 RFC-644 design §5）。legacy 横向文件 11 → 5。
> 第八步 [RFC-645](../RFC-645-source-termination-mint-port/proposal.md)（Done，2026-12-05，`a0b6b6dea`）：第 7 项——integration 经自己的端口为
> 来源终止的铸造函数定型，跨 context 内部文件对 2 → 0。
> 第九步 [RFC-646](../RFC-646-public-surface-deviations-closed/proposal.md)（Done，2026-12-05，`5f7022f80`）：第 6 项的五条，public 面偏差 8 → 3；
> 余下的 WebSocket 凭据句柄与两处事务句柄需要各自的设计（不能把 `PersistenceTx` 列为指定合同类型，那与 RFC-604 的禁令本意相反），归 RFC-647。
> 第十步 [RFC-647](../RFC-647-websocket-credential-opaque-handle/proposal.md)（Done，2026-12-05，`fea851918`）：WebSocket 凭据改为不透明句柄，
> public 面偏差 3 → 2。
> 第十一步 [RFC-648](../RFC-648-public-transaction-handles-provider-bound/proposal.md)（Done，2026-12-05，`0a178e7d6`）：两处事务句柄由提供方绑定，
> public 面偏差 2 → 0，第 6 项完成（D15 的类型污染清单为空）。
> 第十二步 [RFC-649](../RFC-649-websocket-connections-instance/proposal.md)（Done，2026-12-05，`292bd3740`）：第 3 项的前一半——`ws/` 的 6 条待迁单例
> 改为组合根实例，写点经注入拿端口；待迁单例 9 → 3。
> 第十三步 [RFC-651](../RFC-651-legacy-test-database-explicit-seam/proposal.md)（Done，2026-12-05，`af80a9bcd`）：第 8 项的第一条——旧测试库的
> daemon 令牌放行改为显式测试入参；待迁单例 3 → 2。
> 第十四步 [RFC-650](../RFC-650-websocket-into-platform/proposal.md)（Done，2026-12-05，`137b46918`）：第 3 项的后一半——WebSocket 协议机制进
> platform，频道策略回到 runtime-management，围栏判定回到 identity-access；legacy 横向文件 5 → 0。
> 第十五步 [RFC-652](../RFC-652-skill-boot-availability-instance/proposal.md)（Done，2026-12-05，`ef7da6016`）：第 8 项的最后一条——技能启动复核改为挂在
> 会话数据库句柄上的实例；待迁单例 2 → 0。
> **S14 退出门全部成立**（2026-12-05，`ef7da6016`，架构报告实测）：`legacy-horizontal-files`、`legacy-service-implementations`、`public-surface-deviations`、
> `cross-context-internal-file-pairs` 都为 0；`off-dag-offered-file-context-pairs` 只剩归 W5 的一条（`source-control/application/ports/workspaceMaintenance.ts`
> → task-execution）；`architecture/module-singleton-exceptions.json` 的 `pending` 为空；RFC-552 的 `public/operations` 入口清单没有带后继的旧债；各项
> 上限即实测值。S14 完成。
> 下一步：S16（事务内外发事件的精确门，可与任何后继并行）、S17（跨 context 表访问清偿）与 S15（存量用例归位）。

> 来由：[review-2026-12-04](./review-2026-12-04.md) F22、R14；proposal D18。承接 S9 余项、S12 第 4 项的 `pending`、W5 的
> `services/repoCredentials.ts` 与 W9-D 的代码部分。

- **目标**：让 design §14 未达的 5 条成立，legacy 横向目录清零。
- **范围**：精确清单以 HEAD `50fe71edd` 的架构报告为准，后继 design 逐项定落点。
  1. `auth/` 的 20 个文件归 identity-access，按内容分层：用例与规则进 application / domain，持久化与外部 effect 进 infrastructure。
     OIDC 一族同样处理。
  2. `routes/` 余下 10 个按 owner 归位：
     - `auth`、`oidc`、`oidc-auth`、`oidcResponse`、`users` 归 identity-access 的 `inbound/http`；
     - `resourceAcl` 归 resource-catalog；
     - `accountRepositoryTransportCredentials` 归凭据的 owner；
     - `operationAuthority`、`operationRoute`、`registry` 是 HTTP 操作机制，归 `platform/http`，认证判定经 identity-access 的 public
       合同注入。
  3. `ws/` 的 5 个文件：连接、登记与广播的协议机制归 platform，凭据过期与重新校验的判定经 identity-access 的端口；6 条待迁单例改为
     组合根构造的实例。
  4. `mcp/` 的 6 个文件：MCP 协议与服务端机制归 platform，工具绑定随 OperationCatalog 由 bootstrap 装配。
  5. `services/repoCredentials.ts` 归 source-control。source-control 与 identity-access 的 `public/operations` 里带后继的旧债撤出或改为
     端口：仓储存储与记录类型、OIDC provider 仓储与实现类。
  6. public 类型偏差 11 条按 RFC-604～606 的规则收口。
  7. integration → task-execution 的来源终止能力（2 个内部文件对）改经 public 或 required 端口。越 DAG offered 边中，
     system-operations → source-control（备份前的凭据封存参与者）在本后继清偿；source-control → task-execution（工作区回收的认领类型）
     归 W5。确属合同的，修订 design §3.1 的目标 DAG 并写明理由。
  8. 其余待迁单例 3 条（技能启动复核 2、旧测试库夹具 1）改为组合根构造。
- **退出门**：全部可由架构报告判定，覆盖全仓。
  - `legacy-horizontal-files`、`legacy-service-implementations`、`public-surface-deviations`、`cross-context-internal-file-pairs` 都为 0
    （前两个计数的对象已不存在，计数随 RFC-735 删去；旧目录不得回来由 `rfc317-module-boundary` 的顶层名单管）；
  - `off-dag-offered-file-context-pairs` 只剩归 W5 的一条，或与修订后的 DAG 一致；
  - `architecture/module-singleton-exceptions.json` 的 `pending` 为空；
  - RFC-552 的 `public/operations` 入口清单里没有“带后继的旧债”；
  - 各项上限随收口收紧到实测。
- **约束**：
  - 按功能迁移。行为以现有的登录、OIDC、PAT、WebSocket 重新校验、MCP 与 e2e 用例对拍；REST / MCP / WS 的请求与响应不变。
  - 不加任何加固层；门检视只审功能（CLAUDE.md 2026-08-26 硬规则）。
  - 按 owner 族成批，一个 RFC 可以含多步。
- **前置 / 冲突**：`routes/` 的错误映射与 W9-C 相交，S14 先做；与其他后继的文件面基本不交。**能力影响**：无。

> 余项去向（[review-2026-12-06](./review-2026-12-06.md) F28、R20）：第 3、4 项的后一半——MCP 工具表与操作绑定由 bootstrap 随 OperationCatalog 装配、WebSocket 业务频道词汇与模块级广播器实例——RFC-644、RFC-650 design §5 记为余项，2026-12-06 由 S18 认领。

> 2026-12-09 补注（RFC-673）：上面“`architecture/module-singleton-exceptions.json` 的 `pending` 为空”是 RFC-546 判据下的结论；RFC-673 放宽判据后新认出的
> 一个应用的活服务状态 32 条记为待迁、归 S20，S14 不因此重开；`rfc652` 的全局断言收窄为本文件与本族。

### S15 存量用例归位（2026-12-04 新增）

> 来由：[review-2026-12-04](./review-2026-12-04.md) F25、D19；回应 review-2026-11-09 §9 第 1 问；proposal D19。

> 进度：第一批 [RFC-674](../RFC-674-task-membership-use-cases-application/proposal.md)（Done，2026-12-09，`7a78ecec`）——任务成员用例进 application，`taskCollab.ts` 删除；余下评审、提问、澄清、任务路由操作、修复各批（拆分见 RFC-674 调研，记在 `STATE.md`）。
> 第二批 [RFC-675](../RFC-675-task-repair-use-cases-application/proposal.md)（Done，2026-12-09，`75bbbf09`）——任务修复用例进 application，`taskRouteRepairOperations.ts` 与 `taskLifecycleAutoRepairCommand.ts` 删除。
> 第三批 [RFC-679](../RFC-679-workgroup-room-use-cases-application/proposal.md)（Done，2026-12-09，`30dc70f3`）——工作组任务房的七个命令与三个查询进 application、纯规则进 domain，infrastructure 只留事务运行器与事务内房间会话；RFC-678 偏离 1 了结。余下评审、提问、澄清（含 `clarify/autoDispatch.ts`，S17 账本一条）与任务路由操作（`taskRouteOperations.ts`，S17 账本一条）。
> 第四批之一 [RFC-681](../RFC-681-task-route-commands-application/proposal.md)（Done，2026-12-10，`48971783`）——任务路由的命令用例进 application（事务内会话的形状），`taskSplit.ts` 删除、`module-layer-violations` 1 → 0。第四批之二 [RFC-682](../RFC-682-task-route-queries-application/proposal.md)（Done，2026-12-10，`da32c89e`）——读用例与工厂进 application（读端口：整段投影交回、单条语句交回查询本身），`doc_versions` 跨越经澄清导航 SPI 清偿（S17 账本 2 → 1），`taskRouteOperations.ts` 删除。
> 第五批之一 [RFC-683](../RFC-683-clarify-answer-chain-application/proposal.md)（Done，2026-12-10，`91f9053c`）——澄清答复链（作答落定、自动派发、重跑账本规则）进 application、纯规则进 domain（落定取事务内会话，自动派发取读端口），`clarify/seal.ts`、`clarify/autoDispatch.ts`、`clarify/rerunLedger.ts` 删除；按操作读已提交事件归平台，S17 账本 1 → 0。
> 第五批之二 [RFC-684](../RFC-684-clarify-round-open-application/proposal.md)（Done，2026-12-10，`84fe72f5`）——澄清开轮（连同同轮门运行查找）、设计者重跑就绪、交叉澄清短路与工作组澄清机制（实时反问许可、自治撤销）进 application、就绪规则进 domain（两笔写事务取事务内会话，根句柄上的读取读端口，停门经新端口），`clarify/service.ts` 与 `collaborationWorkgroupClarify.ts` 删除；澄清的 infrastructure 只余 `queue.ts` 与端口实现。
> 第六批之一 [RFC-685](../RFC-685-review-decision-application/proposal.md)（Done，2026-12-10，代码 `5e885193`〔RFC-690 的会话并发合入〕、收尾 `a7c921f7`）——评审决定（准备、准入、重放、批准 / 重跑计划、旧门补登、决定事务与提交后）进 application、纯规则与行类型进 domain（决定事务取事务内会话，准备取读端口与快照运行器，节点键锁与正文读取立端口，命令适配只延迟一个入口），`review.ts` 余派发、路由操作与提示上下文。
> 第七批之一 [RFC-688](../RFC-688-question-board-application/proposal.md)（Done，2026-12-11，`fdde7a19`）——提问看板（列表的逐轮懒对账、确认、改派、移入 / 移出待下发、新建手动提问）与手动提问的打开进 application、准入规则进 domain（看板四笔事务与打开事务取事务内会话，读取取读端口，对账与已落定读留作写入协议，路由适配只延迟一个入口），`taskQuestions.ts` 删除。
> 第六批之二 [RFC-686](../RFC-686-review-route-operations-application/proposal.md)（Done，2026-12-11，`893a01b4`）——评审的读（列表、详情、版本、文档详情、轮次）、评论增改删与选择、重跑提示上下文进 application（评论与选择四笔事务取事务内会话，读取取读端口，路由适配与提示上下文各只延迟一个入口，徽标计数作读模型单独载入），`review.ts` 只余派发。
> 第七批之二 [RFC-689](../RFC-689-question-dispatch-application/proposal.md)（Done，2026-12-11，`85bdff3c`，叠在 RFC-686 上）——问题派发（决定、自动、延后三个入口，锁内管线、规划与一笔提交事务，借壳）进 application、纯助手进 domain（提交取事务内会话，读取取读端口，五处适配各只延迟一个入口，RFC-683 的三处两段延迟 import 收口），`taskQuestionDispatch.ts` 删除；collaboration 的提问在 infrastructure 只剩端口实现、写入协议、读投影与入口（2026-12-11 订正：原写“提问与澄清”，澄清的快捷决定准备、终态扫门、草稿准入、追问存储的判定与工作组反问许可仍在 infrastructure，见下文 S15 清单 2026-12-11 的补入）。
> 第六批之三 [RFC-687](../RFC-687-review-dispatch-application/proposal.md)（Done，2026-12-11，`6f65373a`，叠在 RFC-689 上）——评审派发（任务键锁、快照读、三笔写事务、准备 → 停门 → 收尾、两处自动批准）进 application（读取取读端口，写事务取事务内会话、参与者先取后调，停门取 RFC-684 的端口、时钟照 HEAD 不传，运行期机制只延迟一个入口），`review.ts` 删除，评审一族收口；S15 原清单迁完。收口盘点见下文 S15 清单 2026-12-11 的补入：第八批起（RFC-692 任务取消与删除、RFC-693 澄清余部）接着做。
> 第十一批 [RFC-693](../RFC-693-clarify-remainder-application/proposal.md)（Done，2026-12-11，`c73933c7`）——澄清余部（快捷决定的重放与准备、终态人工门清扫、草稿保存连同准入、追问存储的判定、工作组反问许可）进 application（决定参与者在落定事务上开会话，清扫与草稿与追问的事务取运行器与事务内会话，草稿只延迟一个入口），`clarifyDecision.ts` 删除；collaboration 的澄清在 infrastructure 只剩端口实现、写入协议、读投影与入口。设计门发现的 HEAD 缺陷（清扫的计数在回调外、SQLite 写争用重放时翻倍）本批原样保留，随后由 `3667c39b` 修复（全仓同形 10 处，RFC-653 加 `outerAccumulations`）。
> 第八批 [RFC-692](../RFC-692-task-cancel-delete-application/proposal.md)（Done，2026-12-11，`6886219f`，叠在 RFC-693 与重放累加修复上）——任务取消与删除进 application（取消的事务取运行器与事务内会话、预约照 HEAD 第一条且同步、跨尝试的闭包状态照 HEAD；删除的事务取存储的运行器、参与者整体交回），`taskDelete.ts` 删除；task-execution 的路由操作在 infrastructure 只余续跑与 repo 准备重试（RFC-694）。
> 第十批 [RFC-695](../RFC-695-child-fusion-launch-application/proposal.md)（Done，2026-12-11，`337264d1`，叠在 RFC-692 上）——子任务与融合的启动进 application（一个运行器与一个事务内会话、融合的两条读在事务之前的根句柄上），三个 infrastructure 文件删除；task-execution 的启动在 infrastructure 只剩根启动的准入适配器（RFC-486 的裁定）与写入协议。
> 第九批 [RFC-694](../RFC-694-task-resume-retry-application/proposal.md)（Done，2026-12-11，`bb0db168`，叠在 RFC-695 上）——任务续跑、repo 准备重试与 RFC-681 留下的两个守卫进 application（共用一个运行器与准入会话），两个 infrastructure 文件删除、参与者只剩工厂；task-execution 的路由操作在 infrastructure 只剩端口实现与写入协议。2026-12-11 补入 S15 清单的两个模块的余项（RFC-692～695）随之迁完；恢复与维护一族由 2026-12-23 的对账定段。

- **目标**：collaboration 与 task-execution 里整段停在 infrastructure 的用例迁到 application，规则进 domain，infrastructure 只留端口实现
  （design §2“infrastructure 的含义”、§3 常驻规则 10）。
- **范围**：后继 design 给出精确清单，持久化写入协议（CAS、转移表、同事务事件）留在 infrastructure。清单至少包括：
  - collaboration：`infrastructure/review.ts`（RFC-685 迁出决定族，RFC-686 迁出路由操作与提示上下文，余派发）、`taskQuestionDispatch.ts`（RFC-689 迁出、删除）、`taskQuestions.ts`（RFC-688 迁出、删除）、`clarify/autoDispatch.ts`（RFC-683 迁出、删除）、
    `clarify/service.ts`（RFC-684 迁出、删除）、`taskCollab.ts`；（2026-12-10，[RFC-683](../RFC-683-clarify-answer-chain-application/proposal.md) 调研补入）与自动派发同链的 `clarify/seal.ts`（作答落定，
    整笔事务的判定在 infrastructure；RFC-683 迁出、删除）与 `clarify/rerunLedger.ts`（重跑账本规则；RFC-683 迁出、删除）；（2026-12-10，[RFC-684](../RFC-684-clarify-round-open-application/proposal.md) 调研补入）
    `collaborationWorkgroupClarify.ts`（工作组的实时反问许可与自治撤销，整段用例在 infrastructure；RFC-684 迁出、删除）；（2026-12-10，[RFC-688](../RFC-688-question-board-application/proposal.md)
    调研补入）`manualQuestionOpenWriter.ts`（手动提问的打开写入：可串行化事务里判定任务缺失 / 终态并拼装门请求；RFC-688 迁出判定，只剩存储实现）；
  - （2026-12-11，S15 收口盘点补入：原清单随 RFC-687 迁完；只读 subagent 在 RFC-687 的候选上把两个模块 `infrastructure/` 的 410 个文件逐个分类，主会话抽查复核——10 个文件整段是用例、
    14 个在存储或适配里夹着判定）task-execution：任务取消与删除（`childTaskLifecycleParticipant.ts` 的取消半边、`taskDelete.ts`；RFC-692）、任务续跑与 repo 准备重试（续跑半边、
    `repositoryPreparationRetryCommand.ts`，连同 RFC-681 留下的 `taskRecoveryOperations.ts` 的 `assertTaskHistoryExecutableInTx` 与 `frozenTaskTriggerPreflight.ts`）、子任务与融合的启动
    （`childExecutionLaunchOperations.ts`、`fusionEngineTaskOperations.ts` 与 `fusionWorkspaceLaunch.ts`）；collaboration：澄清的快捷决定准备（`clarifyDecision.ts`）、终态扫门
    （`humanGateTerminalSweep.ts`）、草稿保存（`clarifyRounds.ts` 的 `saveClarifyDraft` 与 `clarifyAnswerWrite.ts` 的草稿准入）、追问存储里的判定（`clarifyFollowupStore.ts`）、工作组反问许可
    （`workgroupClarifyAskGate.ts`）（RFC-693）。恢复与维护一族（`taskArchiveContentCoordinator.ts`、`taskDeleteRecovery.ts`、`taskExecutionRecovery.ts` 的收尾、`workspacePreparationGc.ts`、
    `deferredRepositoryPreparation.ts` 的零阶段策略、`sourceTerminationTarget.ts`、`local/deadRunReconcile.ts`、`local/orphanRunReap.ts`、`crewstation/bootRecovery.ts`、
    `crewstation/recoveryConsumer.ts`、`hostedRestoreNormalization.ts`，约 4.3k 行，由启动步、作业与工作者驱动）不在 D19 的措辞里、在 S15 的目标里，交 2026-12-23 的对账定段
    （另立一段，或裁定为效应恢复协议留在 infrastructure）。
  - task-execution：`infrastructure/taskRouteOperations.ts`（RFC-681 / 682 迁出、删除）、`taskRouteRepairOperations.ts`；`application/ports/taskSplit.ts` 以类型取持久化面
    （RFC-661 登记给 S15，`module-layer-violations` 的唯一一条；2026-12-09 对账 R33 补入清单；RFC-681 清偿：行类型进 domain、端口文件删除，1 → 0）。
  - （RFC-678 偏离 1；[RFC-679](../RFC-679-workgroup-room-use-cases-application/proposal.md) 了结）工作组任务房的七个命令 / 三个查询（task-execution `infrastructure/workgroupTaskRoomCommands.ts`、`…Queries.ts`）进 `application/workgroup/`，房间的语句逐条留在事务内房间会话的 infrastructure 实现（RFC-679 design §0：房间的事务先读后判、外部端口夹在语句之间，整段事务体下沉等于编排仍在 infrastructure）；以 RFC-678 的 HEAD 黄金与两个引擎上的完整对拍验证。
- **退出门**：清单内的用例入口迁出，原位置不留转出（同 S13：清单即退出门）。“规则拒绝所在层”的分布只在 dated review 里跟踪。
  （2026-12-11 就地改写，§0 第 12 条：原文“清单内的用例入口迁出” → 新文“清单〔含 2026-12-11 补入的两个模块的余项〕内的用例入口迁出；恢复与维护一族由 2026-12-23 的对账定段”；
  理由：原清单随 RFC-687 迁完，但收口盘点发现任务路由的取消、续跑、删除与 repo 准备重试仍整段在 infrastructure——正在 D19 所说的“task-execution 的路由操作”之内，只因工厂早已把它们转交给 infrastructure 的端口，RFC-681 / 682 没看到；RFC：RFC-687 收口时记，RFC-692、693 起实施。）
- **新代码的落点**（2026-12-09 对账 F45、R33）：S15 迁完之前，新的编排不再加进清单内的 infrastructure 文件（本窗口 `taskRouteOperations.ts` 因 RFC-663、676 增 114 行）；
  确需加的，在该 RFC 的 design 里写明随 S15 一起搬。
- **定段与关闭**（2026-12-16 对账 F53、R39，主会话裁定）：清单与 2026-12-11 补项按源码迁出、原位置不留转出，**S15 记 Done**。恢复与维护一族裁定为**效应恢复协议**，留在
  infrastructure：它们由生命周期程序的启动步、作业与工作者驱动，不是入站操作或 public command（design §3 常驻规则 10 的判据不覆盖）；正确性由 AC-17（§7.1 的“外部动作”“物理恢复与诊断”两行）
  证明，不靠搬文件；其中不做 IO 的纯判定（活性证据链的判断、删除清理计划的解析等）随触及它们的后继顺带进 domain（D14 的第三路），W9-E 与触及这些文件的后继在设计里写明本条。
  （就地改写，§0 第 12 条：原文“恢复与维护一族由 2026-12-23 的对账定段” → 新文“已定段为效应恢复协议，S15 以清单关闭”；理由与 RFC：review-2026-12-16 R39。）
  用例绑定留在 infrastructure 的 `*Entry.ts`（11 个）按 design §3 矩阵的补注定性（R44），数目进 dated review 的跟踪表。
- **前置 / 冲突**：在 S14 与 W9-C 之后；与 collaboration、task-execution 的其他在制改动逐文件避让；规模与 S6 相当，按 owner 族成批；与 S20 的 4 个文件逐文件避让（§6）。
- **能力影响**：无。以现有评审、提问、澄清与任务路由的用例和 e2e 对拍。

### S16 事务内外发事件的精确门（2026-12-04 新增）

> 来由：[review-2026-12-04](./review-2026-12-04.md) R16。

> 后继：[RFC-653](../RFC-653-transaction-effect-gate/proposal.md)（Done，2026-12-05，`3df026497`）：门落地，全仓 601 个事务回调实测 0 条发现，例外清单为空；
> design §14 该行与 §3 规则 6 改指本门。S16 完成。

- **目标**：给 design §14“事务内外发事件 = 0”与 §3 常驻规则 6 一条按调用目标判定的门。
- **范围**：
  - 在事务回调（`dbTx` / `dbTxSync` / `transaction` 等）的词法范围内，识别对 WebSocket 广播、已提交事件发布与外部 effect（进程、
    网络、文件）的调用；
  - 按调用目标判定（RFC-653：用类型检查器把调用解析到声明，按声明所在模块与符号认），不按词命中；
  - 存量以精确例外清单登记并写明后继，带负对照；
  - 架构报告里的启发式 `transactionExternalEffects` 改用同一判据，或删除。
- **退出门**：门落地，例外清单只减不增；design §14 该行的当前值改为门的实测。
- **前置 / 冲突**：只改测试、报告与文档，可与任何后继并行。**能力影响**：无。

### S17 跨 context 表访问清偿（2026-12-04 新增）

> 来由：[review-2026-12-04](./review-2026-12-04.md) F26、R19。

> 进度：第一批 [RFC-654](../RFC-654-te-collab-table-access-batch1/proposal.md)（Done，2026-12-05，`afceae804`）——task-execution ↔ collaboration 12 条清偿，
> 用例内 10 条并入 JSON，门的集合 124 → 112。其余批次见 RFC-654 design 附录 A。
> 第二批 [RFC-655](../RFC-655-code-capability-table-access-batch2/proposal.md)（Done，2026-12-05，`2806608a4`）——code-capability 的 4 条清偿，门的集合 112 → 108。
> 第三批 [RFC-656](../RFC-656-table-owner-corrections/proposal.md)（Done，2026-12-05，`8ca05b27d`）——四张表的 owner 订正，门的集合 108 → 87。
> 第四批 [RFC-657](../RFC-657-distill-membership-event-reads-batch4/proposal.md)（Done，2026-12-05，`cc1c1a886`）——蒸馏来源、成员探查与已提交事件读 7 条清偿，门的集合 87 → 80。
> 第五批 [RFC-658](../RFC-658-launch-members-active-users-batch5/proposal.md)（Done，2026-12-05，`a3bb78bde`）——启动成员种子与活跃用户校验 9 条清偿，门的集合 80 → 71。
> 第六批 [RFC-659](../RFC-659-account-directory-reads-batch6/proposal.md)（Done，2026-12-06，`483867979`）——其他模块读账户表 12 条清偿，门的集合 71 → 59。
> 第七批 [RFC-660](../RFC-660-reference-checks-batch7/proposal.md)（Done，2026-12-06，`7e61b562f`）——引用检查、定时任务载荷与授权读写 10 条清偿，门的集合 61 → 51（模块 59 → 49）。
> 第八批 [RFC-664](../RFC-664-employee-workspace-repo-location-batch8/proposal.md)（Done，2026-12-06，`1dcb32b3`）——数字员工工作区、开发自动化的仓库位置读与 doctor 11 条清偿，门的集合 51 → 40（模块 49 → 38）。
> 第九批 [RFC-665](../RFC-665-recovery-events-maintenance-stores-batch9/proposal.md)（Done，2026-12-06，`3ca99af9`）——恢复事件与维护状态 / 运行记录 7 条清偿，门的集合 40 → 33（模块 38 → 33、横向 2 → 0）。
> 第十批 [RFC-666](../RFC-666-single-crossings-batch10/proposal.md)（Done，2026-12-08，`1b90d456`）——六对 context 之间 8 条单条跨越清偿，门的集合 33 → 25。
> 第十一批 [RFC-667](../RFC-667-acl-roster-owner-contributions-batch11/proposal.md)（Done，2026-12-08，`f878be7b`）——ACL 名册的他域表改由 owner 贡献，7 条清偿，门的集合 25 → 18；S17 退出门的名册一项达成。
> S15 第一批 [RFC-674](../RFC-674-task-membership-use-cases-application/proposal.md)（Done，2026-12-09，`7a78ecec`）清偿 `users`（`taskCollab.ts`），门的集合 18 → 17。
> S17 收门 [RFC-676](../RFC-676-task-visibility-membership-fragment/proposal.md)（Done，2026-12-09，`dfcc4d73`）——任务可见性的成员子查询与成员行读由 collaboration 交出、task-execution 的读模型装配期组合，`canActOnTask` 归 collaboration 的 `hasActingMembership`；门的集合 17 → 16，“S17 收门”出开放后继词表；读模型登记不再设立。
> 第十二批之一 [RFC-677](../RFC-677-workgroup-requeue-participant/proposal.md)（Done，2026-12-09，`d661055b`）——工作组撤销反问的重排队改经 task-execution 的事务内参与者，1 条清偿，门的集合 16 → 15；第 12 批余 G 的 9 条（房间并入 task-execution，RFC-678）。
> 第十二批之二 [RFC-678](../RFC-678-workgroup-task-room-into-task-execution/proposal.md)（Done，2026-12-09，`678274b5`）——工作组任务房整体并入 task-execution，G 的 9 条清偿，门的集合 15 → 6；第 12 批收口、出开放后继词表；最后一条 required SPI 绑定退役。S17 余 W4-E8 4 条与 S15 2 条（两份账本清空即退出门）。
> 2026-12-09 对账（[review-2026-12-09](./review-2026-12-09.md) F39、R27）：S17 自己的批次已做完；余下 6 条里 2 条在 S15 清单内的文件上，记在 W4-E8 名下的 4 条（integration 的开发适配器定义与修订存储
> 读写 development-automation 的两张表）此前不在 W4-E8 的书面范围里，立 **第十三批**：改经 development-automation 的 owner 端口（同第 7～12 批的做法），与 code-capability 的物理并入无关，
> 可与 S15 并行；清偿时同批从 `OPEN_SUCCESSORS` 删去 `RFC-294 W4-E8`。
> 第十三批 [RFC-680](../RFC-680-development-adapter-definition-rows-batch13/proposal.md)（Done，2026-12-09，`7569ce15`）——开发适配器定义与修订的存储迁入 development-automation（结构化实现 integration
> 的 `DevelopmentAdapterStore`，integration 声明工厂端口、组合函数必填、bootstrap 交入），4 条清偿，门的集合 6 → 2；`RFC-294 W4-E8` 出开放后继词表。S17 余 S15 名下 2 条。
> S15 第四批之二 [RFC-682](../RFC-682-task-route-queries-application/proposal.md)（Done，2026-12-10，`da32c89e`）——节点运行投影读评审文档版本改经 collaboration 实现的澄清导航 SPI，`doc_versions` 一条清偿，门的集合 2 → 1。S17 余 RFC-683 的一条（`clarify/autoDispatch.ts` 按操作读已提交事件）。
> S15 第五批之一 [RFC-683](../RFC-683-clarify-answer-chain-application/proposal.md)（Done，2026-12-10，`91f9053c`）——澄清自动派发按操作读已提交事件改经平台的 `listCommittedEventPayloadsByOperation`，最后一条清偿，门的集合 1 → 0，`INITIAL_DEBT` 与 `OPEN_SUCCESSORS` 清空：**S17 退出门达成，S17 Done**（design §14“跨 context 表访问”实测 0）。

> 2026-12-06 对账修订（[review-2026-12-06](./review-2026-12-06.md) F27、F31、R22）：12-04 的基线应为模块 126 条（含当时写在用例里的 10 条）+ 横向 11 条 = 137 条，今天 59 + 2 = 61；
> 59 是下限（`ACL_TABLES` 名册的动态取用门看不到，退出门已补）。余下 59 条的 `removeWhen` 仍多指已完结的 RFC-395 T11，由 S19 一次改指各自批次；收门不设读模型登记
> （RFC-676：owner 经 composition 交出同语句片段、消费方读模型在装配期组合，读模型文件不点名他域的表，表归属门照常适用）。以后能靠搬代码解决的不靠改 owner
> （RFC-656 的四个 owner 元数据版本约 27 MB 生成物）。

- **目标**：design §14“跨 context 表访问 = 0”成立（§12：跨 context 不读他域的表，联合投影由读模型 adapter 明确拥有）。
- **范围**：RFC-317 / RFC-395 两份精确账本里的条目，以 `tests/architecture/rfc317-table-ownership.test.ts` 为门：
  - 模块账本 `tests/fixtures/rfc395-module-table-ownership-debt.json`（2026-12-04：116 条 / 70 个文件）；
  - 横向目录账本 `tests/fixtures/rfc395-horizontal-table-ownership-debt.json`（11 条）。
- **做法**：按表的 owner 族成批。
  - 改为 owner 提供的业务查询或 tx-bound participant，由消费方的端口经 bootstrap 交入；
  - 确属联合投影的（同一条语句要组合他域的事实——分页、`LIMIT`、递归 CTE、facet 计数都要求同语句过滤），owner 交出无状态的同语句片段（SQL 表达式或子查询），
    消费方在自己的 infrastructure 声明片段类型、由 bootstrap 把 owner 的实现作为工厂入参交入、读模型在装配期组合；读模型文件不点名他域的表，表归属门照常适用，
    不另设读模型登记（RFC-483 / 565 / 567 / 676）。
  - 每批清偿时同批删掉账本条目与门里开账快照的哈希；某个后继的最后一条清掉时，同批从门的开放后继词表删掉它（RFC-661）。增加哈希（例如 owner 订正
    新生跨越）要在该批 RFC 里写明理由。
  - 各批专属锁不再取全仓语料：断言批次键不在账本、改动文件逐个不引用那几张表、owner 文件不越界，负对照只在改动文件上跑
    （`tests/helpers/closedTableCrossings.ts`，RFC-661）。
- **分工**：
  - 横向目录里 `auth/` 的 9 条随 S14 迁入 identity-access 自然消失；
  - S14、S15 各自清偿所触及的条目；
  - 其余由本后继认领。
- **退出门**：两份账本为空；门不放宽；resource-catalog 的 `ACL_TABLES` 名册不再含他域的表，或门能认出名册的取用方（review-2026-12-06 R22）。
  （改写登记，§0 第 12 条：2026-12-09 RFC-676 删去原文的“或只剩登记过的读模型 adapter”——owner 交出同语句片段、不设读模型登记，design §12 同步；收紧。）
- **前置 / 冲突**：
  - identity-access 的表在 S14 之后；
  - collaboration / task-execution 的表与 S15 协同，逐文件避让；
  - 账本文件与 `architecture/counts.json` 同批只允许一个后继改。
- **能力影响**：无。以现有用例对拍，查询结果、事务边界与错误码不变。

### S18 platform 去业务词汇与广播器实例化（2026-12-06 新增）

> 来由：[review-2026-12-06](./review-2026-12-06.md) F28、F29、R20。

> 进度：[RFC-668](../RFC-668-realtime-topics-owner-instances/proposal.md)（第一步，Done，2026-12-08，`7993f137`）——除 task / tasks-list 外 11 个频道的键、上下文类型与实例出
> platform，主题由组合根每个应用构造一次；余下：第二步（task / tasks-list、`resetBroadcastersForTests`、按 kind 映射表泛型化）、第三步（MCP）、第四步（单例普查）。
> 第二步之一 [RFC-669](../RFC-669-task-topic-owner-instance/proposal.md)（Done，2026-12-08，`71c91498`）——task 频道出 platform，节点状态经实例下发；余下：第二步之二（tasks-list、删单例与 reset、registry 泛型化、WebSocket 退出门）。
> 第二步之二 [RFC-671](../RFC-671-tasks-list-topic-websocket-exit/proposal.md)（Done，2026-12-09，`124b9307`）——tasks-list 频道出 platform，`platform/websocket` 不再有频道键、业务上下文类型、实例与 reset 钩子，registry 泛型化：S18 退出门的 WebSocket 部分达成；余项见其 design §3。
> 第三步之一 [RFC-670](../RFC-670-route-declared-operation-ids/proposal.md)（Done，2026-12-08，`f47a2d09`）——MCP 绑定的兼容操作 id 由 owner 在路由处声明，操作目录不依赖 import 顺序；余下：工具定义出 platform、资源 kind 归 owner 与 MCP 退出门守卫。
> 第三步之二 [RFC-672](../RFC-672-mcp-tools-owner-contributions/proposal.md)（Done，2026-12-09，`07d980e1`）——MCP 工具与资源 kind 由 owner 贡献、bootstrap 汇总，platform/mcp 只留机制：S18 退出门的 MCP 部分达成；余下：第四步（单例普查补洞）。
> 第四步 [RFC-673](../RFC-673-singleton-census-const-instances/proposal.md)（Done，2026-12-09，`4a7a9896`）——单例普查认出 const 持有、被导出函数改写的模块级实例，platform 的 reset 钩子入账；**S18 完成**（四步：RFC-668、669、671 WebSocket，RFC-670、672 MCP，RFC-673 普查）。待迁的模块级服务状态归 S20。
> 2026-12-09 对账（F41、R28）：各步 design §3 写下的余项——`platform/operations/apiDocs.ts` 的 `tasks` 词汇与注释、`platform/websocket/revalidation.ts` 的撤销原因词汇、员工案例的受众在 bootstrap 计算、
> 23 个前缀不是路由 owner 的兼容操作 id 与随描述符改名的兼容 id、development-automation 的操作引用与 MCP 工具在 `infrastructure/http`、`infrastructure/mcp`——归 S21。

- **目标**：design §3 的 platform 不含任何资源 / 任务 / 协作策略：MCP 工具表与操作绑定、WebSocket 业务频道与广播器实例不再写死在 platform。
- **范围**：`platform/mcp/tools.ts`（54 个工具、加载时登记）与 `platform/mcp/operationBindings.ts` 的静态表改由 bootstrap 随 OperationCatalog 装配（讨论工具描述由操作目录生成）；
  `platform/websocket/broadcaster.ts` 的业务频道键按 owner 细分，13 个模块级广播器改为组合根构造的实例，撤掉 `resetBroadcastersForTests`。
- **退出门**（可判定规则）：`platform/mcp`、`platform/websocket` 不声明业务工具名、频道键、业务上下文类型与广播器 / 主题实例（`registry.ts` 的按 kind
  映射表泛型化，第二步）；`platform/mcp`、`platform/websocket` 不导出 reset 钩子，其余 platform 的 reset 钩子须是登记的注册表或已入账的例外；单例普查认出
  const 持有、被导出函数改写的模块级实例（按 RFC-546 的方式分“例外 / 待迁”）。（改写登记，§0 第 12 条：2026-12-08 RFC-668 把原文“platform 不导出 reset 钩子”
  改为上句——与 platform 既有的注册表 / 例外相撞，RFC-668 proposal G3、design §0 第 9 条；design §3 常驻规则 5 于 2026-12-09 补句对齐，review-2026-12-09 F40。）
- **前置 / 冲突**：W9-C 之后（共享入站与操作机制）。能力影响：无；MCP / WebSocket 的请求与响应逐个对拍不变。

### S19 治理补洞第二轮（2026-12-06 新增，只改测试）

> 来由：[review-2026-12-06](./review-2026-12-06.md) F30、F31、F32、F33、R21、R22。

> 进度：[RFC-661](../RFC-661-governance-gaps-round2/proposal.md)（Done，2026-12-06，`f76e7c174`）完成 S19 全部四项；余项见 RFC-661 design §3。

- **目标**：门的射程跟上代码。
- **范围**：
  - 分层门与传输规则改键到持久化面（`@/platform/persistence/sessionTables` 的值与 `PersistenceTables` 类型），domain / application / engine / inbound / 传输目录各带负对照；
    `task-execution/application/ports/taskSplit.ts` 的类型取用先登记；不再有源目录的墓碑规则注明；
  - 表归属门的两个开账快照（199 / 30 条）改为当前账本的哈希集合，此后每次清偿同批删哈希；S17 余下各批的专属锁不再各做一次全仓扫描；
  - 余下账本条目的 `removeWhen` 改指各自批次；
  - RFC-552 锁去掉 `debt` 类或断言为空。
- **退出门**：上述四项各有负对照；design §3 第 9 条与 §14“route→DB、transport→DB”一行改写为“入站 / 传输 → 持久化面”。
- **前置 / 冲突**：可与任何后继并行；改 `tests/architecture/*` 与账本文件时与改同一账本的 S17 批次逐批避让。

### S20 模块级服务状态归实例（2026-12-09 新增，RFC-673）

> 来由：[RFC-673](../RFC-673-singleton-census-const-instances/proposal.md)（S18 第四步）放宽单例普查后，`architecture/module-singleton-exceptions.json`
> 的 `pending` 有 32 条一个应用的活服务状态（7 族）；S14 退出门的“`pending` 为空”按 RFC-546 的判据成立，放宽后新认出的归本后继。

- **目标**：组合根按 design §10.4 确定 owner 和生存期。同范围共享，独立实例隔离，物理资源按真实共享范围互斥。
- **范围**（按族，每族一个 RFC）：
  - identity-access：OIDC 登录流程表（`oidc/flow.ts` 的 `pending` 与 4 个改写函数）；
  - intent：轮次并发信号量与中止表（`application/turnEngine.ts`）、会话级应用锁（`infrastructure/intentApplyEngine.ts`）；
  - resource-catalog：代理启动保留（`application/agents/agentLaunchReservation.ts`）、资源包应用锁（`infrastructure/resourcePackageAtomicApply.ts`）、
    MCP / 插件操作协调器（`composition/resourceOperationCoordinators.ts`，现由 bootstrap 取用模块级实例）；
  - collaboration：澄清追问的在途表（`infrastructure/clarifyFollowupActivity.ts`）；
  - task-execution：评审改写队列（`infrastructure/reviewMutationQueue.ts`）、驱动心跳计时器（`infrastructure/taskDriverLifecycle.ts`）、
    脚本依赖环境的在途构建（`infrastructure/local/scriptDepsEnv.ts`，按内容哈希合并、目录在应用 home 下）；
  - workspace-insight：调用图的类索引缓存（`application/callGraph/callTargets.ts`，与 RFC-547 迁走的 SCIP 缓存同类）；
  - platform/workspace：物化租约（`materializingSpaces.ts`，source-control 与 task-execution 写、维护扫描读）。
- **退出门**：账本 `pending` 为空，`rfc546` 的 `OPEN_SUCCESSORS` 删去 `RFC-294 S20`。每族声明共享键、创建与释放方，按 §7 AC-15 对拍正反场景。
  2026-12-13 就地修订（RFC-294 R35，RFC-698 / 699）：“随应用启停、两个应用不串” → “同一 owner 范围共享、不同范围隔离，切换与释放可验证”。
  原因是同宿主切库要保留登录流程，独立应用的同名会话要隔离，共用物理目录仍须互斥。保留原清零要求。
- **前置 / 冲突**：S18 之后；与 S15 共享 collaboration / task-execution 的 infrastructure 文件，逐文件避让。能力影响：无。

> 第一族 [RFC-697](../RFC-697-clarify-followup-activity-instance/proposal.md)（Done，2026-12-12，`db1fdafb`）——collaboration 的澄清追问在途表归应用实例（`pending` 32 → 30）。第二族 [RFC-698](../RFC-698-oidc-login-flows-host-instance/proposal.md)（Done，2026-12-15，`33ada77f`）——identity-access 的 OIDC 登录流程表归守护进程实例（`pending` 30 → 25；C14 与 AC-15 的对照见其 design §8）。
> 第三族 [RFC-699](../RFC-699-intent-turn-activity-instance/proposal.md)（Done，2026-12-16，`2ee1e774`）——intent 的并发名额、中止表按应用、应用锁归引擎（`pending` 25 → 17）。退役时主动中止源上在途轮次仍是余项（行为未改）。第四族 [RFC-706](../RFC-706-resource-operations-instances/proposal.md)（Done，2026-12-16，`855f9af2`）——resource-catalog 的四个对象按应用、应用锁归引擎（`pending` 17 → 10）。第五族 [RFC-709](../RFC-709-call-graph-index-host-instance/proposal.md)（Done，2026-12-16，`a9c14f97`）——workspace-insight 的调用图索引缓存归宿主（部署配置造、经部署选择新立的宿主状态组 `hostState`；`pending` 10 → 8）。第六族 [RFC-710](../RFC-710-materializing-spaces-host-instance/proposal.md)（Done，2026-12-16，`6260c604`）——platform/workspace 的物化租约归宿主（同一个宿主状态组；`pending` 8 → 7）。第七族 [RFC-711](../RFC-711-task-execution-runtime-instances/proposal.md)（Done，2026-12-16，`b86b5040`）——task-execution 的评审改写队列按应用、属主心跳表归驱动生命周期端口（后台终态停止在排空之后停它）、脚本依赖构建归宿主（部署配置造、交给它自己的运行选择；`pending` 7 → 0）。**S20 完成**：退出门成立——账本 `pending` 为空、`rfc546` 的 `OPEN_SUCCESSORS` 已删去 `RFC-294 S20`，R40 的普查口径（`43616370`）下普查与账本逐条相等；七族的 AC-15 对照见各自 design §8，“交接与停止”的停止证据由 RFC-711 给出（§7.1）。
> 剩余四族先核对共享对象。resource-catalog 区分应用内协调与持久 claim，task-execution 区分驱动代次、改写队列和依赖目录，
> workspace-insight 按索引数据源判缓存范围，platform/workspace 按物化目标判互斥范围。确切键和恢复协议在各族后继中确定。
>
> 2026-12-16 对账（F49、F51、R40、R42，主会话裁定）：退出门“`pending` 为空”由单例普查证明，而普查此前看漏工厂返回的 `Object.freeze(<对象字面量>)`——R40 已补（只改测试，随 RFC-711 之后单独提交），
> 补后的普查在真实语料上与账本逐条相等；它同时把 Worker / 子进程入口（`BINARY_ENTRIES`）里由工厂建出的那一个实例认作该 realm 的组合根（RFC-540、RFC-633 的处理器），入口的 `let`、被写的容器与
> 导出改写者照算。**S20 的 Done 以补口径后的普查为准。** 宿主范围有两种创建者（R42，design §10.4 分两行）：部署配置（每进程一次；`hostState` 收两种部署都必填的成员，只有一种部署有的留在该配置
> 自己的选择里，例 RFC-711 的脚本依赖构建）与守护进程启动（每次启动，经会话输入，例 RFC-698 的登录流程表）；不把登录流程表并入 `hostState`（生产里两者都是每进程一次，改它只动
> RFC-698 的生产代码、没有收益）。余项：登录流程表从会话交到应用那一段只有静态锚（变异 M02），运行期断言的 owner 是下一个改会话装配或 identity-access 组合的后继（W9-C2 先到则归它）。
> （2026-12-22 就地改写，review-2026-12-22 F64、R54：这个触发条件六次成立、六次顺延，不再等触碰——断言已随本次对账的只改测试的提交补上：`rfc714-real-daemon-rollback` 的“业务写关窗”一例在真实切换前后各走半次登录，会话自造一张表时失败。）

### S21 platform 去业务词汇第二轮（2026-12-09 新增）

> 来由：[review-2026-12-09](./review-2026-12-09.md) F41、R28——S18 各步 design §3 的余项，此前 plan 里无人认领（同 12-04 F22、12-06 F28 的形态）。
> 2026-12-18：第一步 [RFC-719](../RFC-719-platform-vocabulary-second-round/proposal.md) Done（`85558fb97`，链接修复 `ce945273f`）——apiDocs、WebSocket 撤销、development-automation 入站与 13 个兼容 id 收口，可判定的退出门（下文）落地；第二步 [RFC-720](../RFC-720-employee-case-members-owner/proposal.md) Done（`7477d561f`，CI 全绿）——员工案例的成员规则归 digital-employee。**S21 完成**：退出门（下文）成立，余项按“余项与 owner”交 W9-C2 与 run-observability。

- **目标**：platform 不出现资源种类、任务与协作的业务词汇（design §3）；S18 已把 MCP 工具、WebSocket 频道与实例交给 owner，本后继收余下的词汇与位置。
- **范围**：`platform/operations/apiDocs.ts` 按 `tasks` 资源拼授权矩阵的分支与注释改由 owner 贡献；`platform/websocket/revalidation.ts` 的撤销原因词汇归各 owner（platform 只留机制类型）；
  员工案例的受众计算回到 owner；23 个前缀不是路由 owner 的兼容操作 id 与随描述符改名的兼容 id 逐个定 owner；development-automation 的操作引用与 MCP 工具从 `infrastructure/http`、
  `infrastructure/mcp` 移到 `inbound/`。
- **退出门**（RFC-719 按 §0 第 12 条改写）：`platform/operations`、`platform/websocket`、`platform/mcp` 三个目录（守卫逐文件列出）的代码字面量（字符串字面量与模板片段，
  含字面量类型与带引号的对象键）与声明名（变量、函数、类、接口、类型、枚举、属性、对象键、方法、参数、解构名）不含手写词表里的词（资源种类单复数与 S21 列出的业务名词）、
  owner 的撤销原因与 `/api/mcp` 以外的 `/api/<段>`；不扫注释；允许 `agent-workflow`、`mcp`、`authority-changed` / `authority.changed`、`in-memory` 并写明理由；词表覆盖共享授权矩阵与 MCP 资源种类（守卫自查）；
  带负对照与中性对照。上述各项迁出、原位置不留转出（撤销原因联合与其转出、`apiDocs.ts` 的 `tasks` 分支与注释、development-automation 的 `infrastructure/{http,mcp}`），
  每个操作 id 的前缀只属于登记它的 owner（静态：拼写位置；运行期：组合出的目录）。守卫：`tests/architecture/rfc719-platform-business-vocabulary-boundary.test.ts`
  （三个目录逐文件、前缀与迁出检查扫全仓）与 `tests/rfc719-platform-vocabulary-identity.test.ts`（行为对拍与前缀的运行期一半）。员工案例受众一项由第二步收口：
  [RFC-720](../RFC-720-employee-case-members-owner/design.md) 把活跃用户校验、成员面板、成员替换与两种帧的受众移进 digital-employee 的 application（用户目录、计划器、通知三个端口由 bootstrap 绑定，帧字面量留在 bootstrap），
  守卫 `tests/rfc720-employee-case-members-owner-boundary.test.ts`，行为对拍 `tests/rfc720-employee-case-members-behaviour.test.ts`（两个引擎）。
  - 原文：“platform 不出现资源种类与业务原因的字面量（逐个列入守卫的词表，带负对照）；上述各项迁出、原位置不留转出。”
  - 理由：全目录普查有 135 个文件含业务词，约八成是冻结的迁移历史与 schema 合同，原文不可判定；design §12 已写明 S21 的字面量检查只覆盖列出的泄漏形态。
    三个目录在 RFC-719 前恰有 17 处（另有 3 处传输自己的 `authority-changed`，允许），正是本节范围内的几项（RFC-719 调研与设计门）。
  - RFC：[RFC-719](../RFC-719-platform-vocabulary-second-round/design.md) §0 第 6、7 条。
- **余项与 owner**（§0 第 13 条；不在本退出门内，避让 W9-C2 要改的文件）：
  - `platform/http/routeRegistry.ts` `EXEMPT_MOUNTS` 的 `'/api/tasks/:id'`（task-execution 的中间件挂载）、`platform/http/multipartLaunch.ts` 的 `task-multipart-*` 错误码（只有
    task-execution 用）：W9-C2（它改 `taskRouteOperations.ts` 与入站请求 id），之后归 task-execution——2026-12-18 由 W9-C2 第一步 [RFC-721](../RFC-721-single-error-family/design.md) 收口（挂载由 task-execution 带理由声明，解析移进它的 `inbound/http/`）；
  - `platform/http/errorResponse.ts` 的 `illegal-node-run-transition`（TP-10）与 `UserAccessError` 鸭子类型、`platform/errors/domainErrors.ts` `staleConflictError` 的资源联合与
    `SkillQuarantinedError`：W9-C2（`UserAccessError` 并入 `DomainError`、`stale` 类别启用），之后分别归 task-execution、identity-access、各调用方与 resource-catalog——2026-12-18 由 RFC-721 收口（`UserAccessError` 入族、非法迁移在 task-execution 转译、资源联合改 `string`、`SkillQuarantinedError` 进 resource-catalog；`stale` 类别裁定不启用，见 §4.6）；
  - `platform/http/routeRegistry.ts` 的 `RouteObservation` / `RouteOperationRecord` 经共享 `ProcessOperation*` 类型带的 `task` / `node-run` / `employee-case`：run-observability（只在类型层）。
- **前置 / 冲突**：S18 之后；与 S20 的 identity-access 一族、W9-C2 的入站请求 id 逐文件避让。能力影响：无；HTTP / MCP / WebSocket 的请求、响应与帧逐个对拍不变。

## 4. 余下波次与退出门

### 4.1 W4 余项

- **B / D（重新定义）**：route→DB 与 `AppDeps` 反向依赖已为 0，原计数退出门失效。新的退出门：入站适配器（`routes/`、`mcp/`、
  `ws/`）不 import `services/`、不 import 模块 application / infrastructure / domain / engine / composition，只调用模块 public
  command / query / operations。2026-10-16 时 59 个 route 文件中仍有 29 个 import `services/`、11 个深引模块内部，按 context 随下面各子波收口。
  2026-11-03 第一步 [RFC-434](../RFC-434-inbound-adapter-public-contracts/proposal.md)（Done，`1f0da4ca7`）：
  - 全仓最后 3 个非精确 public 文件并入精确入口；
  - 8 条模块外深引改走精确 public 入口（`R1-inbound-module-internals` 210 → 202，跨 context 内部边 56 → 48），深引模块内部的路由 11 → 7。
  - 余下 7 个路由需要重写句柄合同或去掉签名里的遗留 `Actor`：数字员工、事件中心、stage 合同、定时任务、能力模板（E8）、任务目录（E10）、
    Webhook 投递运行时。
  2026-11-03 第二步：[RFC-435](../RFC-435-task-catalog-typed-queries/proposal.md)（Done，`b3a1daa98`）收掉任务目录（7 → 6，见 E10）；
  [RFC-436](../RFC-436-module-inbound-http-bindings/proposal.md)（Done，`3cb987341`）把事件中心与数字员工的 HTTP 绑定归入各自模块的
  `inbound/http`，管理句柄合同留在 `application/ports` 不扩 public，development-automation 自己挂载案例范围路由：
  - 深引模块内部的路由 6 → 4，`R1-inbound-module-internals` 201 → 198，import `services/` 的路由 29 → 28；
  - 余下 4 个：stage 合同与能力模板（E8）、定时任务、Webhook 投递运行时。
  2026-11-03 第三步：[RFC-437](../RFC-437-integration-webhook-family/proposal.md)（Done，`450abf2ca`）把代码平台 Webhook 家族
  （`services/webhook/*`、端点与触发器服务、四个 Webhook 路由）整体迁入 integration，`services/webhook/` 删除；入站接收与投递重放抽成应用用例：
  - 深引模块内部的路由 4 → 3，`R1-inbound-module-internals` 198 → 178，import `services/` 的路由 28 → 24；
  - 余下 3 个：stage 合同与能力模板（E8）、定时任务（RFC-438）。
  2026-11-03 第四步：[RFC-438](../RFC-438-scheduled-tasks-into-integration/proposal.md)（Done，`0606b2597`）把定时任务（服务、节拍、路由）
  迁入 integration，并倒转 task-execution 对定时任务的依赖（后台循环只收 `runDue` 端口、启动端口由 integration 声明、bootstrap 连接）：
  - 深引模块内部的路由 3 → 2，`R1-inbound-module-internals` 178 → 176，import `services/` 的路由 24 → 23；
  - 余下 2 个：stage 合同与能力模板（E8）。
  2026-11-04 第五步：[RFC-439](../RFC-439-code-capability-inbound-bindings/proposal.md)（Done，`ce164ed44`）把 `routes/code` 与
  `routes/capabilityTemplates` 迁入 code-capability 兼容岛自己的 `inbound/http`，挂载经 `composition/routes` 转出：
  - 深引模块内部的路由 2 → 0，`R1-inbound-module-internals` 176 → 170，import `services/` 的路由仍 23；
  - 退出门的「不深引模块内部」已达成：R1 里来自 `routes/`、`mcp/`、`ws/` 的边为 0（余下 170 条来自 `services/` 157、`cli/` 7、
    `auth/` 4、`server.ts` 2）；
  - 余下「不 import `services/`」：`routes/` 23 个、`mcp/server.ts` 1 个，按 context 随各子波收口。
  2026-11-04 第六步：[RFC-440](../RFC-440-transport-helpers-out-of-services/proposal.md)（Done，`452673a11`）按 legacy 归属表把
  RFC-222 / RFC-247 的三个 HTTP 助手移出 `services/`：删除确认与删除快照进 `platform/http`，token 读视图进 identity-access 的
  `auth/`，生产零调用的 token 审计兼容层删除：
  - import `services/` 的路由 23 → 18（skills、memories、workgroups、workflows、plugins）；platform 与模块对这三个助手的依赖清零；
  - 余下「不 import `services/`」：`routes/` 18 个、`mcp/server.ts` 1 个（`services/mcpSurface`）。
  2026-11-04 第七步：[RFC-441](../RFC-441-platform-helpers-out-of-services/proposal.md)（Done，`19ba4671b`）把 API 文档、PlantUML
  渲染与外部入口开关移入 platform（`operations` / `http` / `configuration`）：
  - import `services/` 的路由 18 → 15（`auth`、`docs`、`plantuml`）；`mcp/` 不再 import `services/`，入站适配器里只剩 `routes/`；
  - 余下 15 个路由按 context 收口（collaboration、source-control、identity-access OIDC、resource-catalog、任务相关）。
  2026-11-04 第八步：[RFC-442](../RFC-442-collaboration-facades-out-of-services/proposal.md)（Done，`9c1a6f2a9`）删除 collaboration 的
  两层 legacy 转出，提问节点判定与任务问题冲突码进 domain、经 exact public 给路由：路由 15 → 12，`R1` 170 → 169。
  2026-11-04 第九步：[RFC-443](../RFC-443-oidc-into-auth/proposal.md)（Done，`21ae7afa3`）OIDC 提供方服务与开通策略原样迁入
  `auth/oidc/`：路由 12 → 10，`auth/` 不再 import `services/`。
  2026-11-04 第十步：[RFC-444](../RFC-444-builtin-resources-into-resource-catalog/proposal.md)（Done，`98cd1706f`）内建资源清单迁入
  resource-catalog domain、经 `public/types` 给模块外，清偿 W4-C 遗留的 KE-03 两条 R2 边：路由 10 → 9，`R2` 41 → 39。
  - 余下 9 个路由：source-control（`repos`、`repoGroups`、`cached-repos`）、integration 的代码平台连接（`codeHosts`、
    `accountRepositoryTransportCredentials`）、resource-catalog（`agents`、`mcps`）、task-execution（`health`、`tasks`）。
  2026-11-04 第十一步：[RFC-445](../RFC-445-launch-multipart-and-recovery-counters/proposal.md)（Done，`16465e382`）启动 multipart
  信封迁入 `platform/http`、其余上传助手按层迁入 task-execution，自启动以来的恢复计数迁入 `platform/health`，`services/launchMultipart`
  与兼容转出 `services/upload` 删除：路由 9 → 7（`agents`、`health`），`R1` 169 → 166。
  2026-11-04 第十二步：[RFC-446](../RFC-446-repository-reads-into-source-control/proposal.md)（Done，`a85eeebb6`）仓库 refs / files
  读取与已登记镜像目录判定迁入 source-control `infrastructure/local`，判定随 `RepositoryMirrors.local` 装配：路由 7 → 6，路由不再收仓库存储。
  - 余下 6 个路由：source-control（`repoGroups`、`cached-repos`）、integration 的代码平台连接（`codeHosts`、
    `accountRepositoryTransportCredentials`）、resource-catalog（`mcps`）、task-execution（`tasks`）。
  2026-11-05 第十三步：[RFC-447](../RFC-447-repository-groups-into-source-control/proposal.md)（Done，`531566b35`）仓库组用例迁入
  source-control `application`，URL 现场登记改为注入、由装配层按部署形态选择，路由只经 public 合同 `RepositoryGroups`：路由 6 → 5。
  - 余下 5 个路由：source-control（`cached-repos`）、integration 的代码平台连接（`codeHosts`、
    `accountRepositoryTransportCredentials`）、resource-catalog（`mcps`）、task-execution（`tasks`）。
  2026-11-05 第十四步：[RFC-448](../RFC-448-mcp-probe-into-resource-catalog/proposal.md)（Done，`df2cb6e26`）MCP 探测三个端点的
  编排迁入 resource-catalog `application/mcps`，探测与协调器进 infrastructure、两个进程级实例进 composition，装配根不再 import 路由：
  路由 5 → 4。
  - 余下 4 个路由：source-control（`cached-repos`）、integration 的代码平台连接（`codeHosts`、
    `accountRepositoryTransportCredentials`）、task-execution（`tasks`）。
  2026-11-05 准备步：[RFC-449](../RFC-449-code-host-requests-injected/proposal.md)（Done，`2f8d491cd`）task-execution 的代码平台节点只经
  运行时选项注入的请求端口调用、连接只认本模块端口，development-automation 的交付 provider 只认本地连接端口，装配根注入实现：
  两个模块不再 import `services/codeHost/*`（迁入 integration 时不产生 DAG 外的边）；路由仍 4，模块里 import `services/` 的文件 141 → 140。
  2026-11-05 第十五步：[RFC-450](../RFC-450-code-host-family-into-integration/proposal.md)（Done，`d29f951e0`）`services/codeHost/*` 按层
  迁入 integration（URL、TLS 选项判据、project 定位段进 domain，数据形状与端口进 application/ports，执行器、连接服务与恢复探测进
  infrastructure），「测试连接」编排迁入用例，两个路由只经 `public/types` 的合同，MR 用例经绑定里的 `requests` 发请求：路由 4 → 2，
  `R2` 39 → 35。
  - 余下 2 个路由：source-control（`cached-repos`）、task-execution（`tasks`）。
  2026-11-05 第十六步：[RFC-451](../RFC-451-repository-mirror-cache-into-source-control/proposal.md)（Done，`79867699c`）镜像缓存、批量导入、
  后台子模块保鲜与开发工作区仓库准备原样迁入 source-control `infrastructure/local`，子模块参数解析归 `platform/workspace/local`（平台 → 模块
  仍 0），`cached-repos` 路由只经 `public/types` 的 `CachedRepositoryOperations`：路由 2 → 1，`services/` 208 → 205。
  - 余下 1 个路由：task-execution（`tasks`）。
  2026-11-05 第十七步：[RFC-452](../RFC-452-task-recovery-and-diagnostics-into-task-execution/proposal.md)（Done，`4f0ede4c5`）任务恢复与诊断
  家族 17 个文件原样迁入 task-execution（只经端口决策的进 `application/recovery`、`application/lifecycleAlerts`，碰本机进程或文件的进
  `infrastructure`），`tasks` 路由的 7 个诊断 / 恢复端点只经 `public/types` 的 `TaskDiagnostics`（响应类型取 shared schema），路由里的两段
  编排迁入 `application/taskDiagnostics`：`services/` 205 → 187，`R1` 166 → 148，`R2` 35 → 33。
  - 余下 1 个路由：task-execution（`tasks`，余 workspace-insight 一族 7 处）。
  2026-11-05 第十八步：[RFC-453](../RFC-453-workspace-insight-module/proposal.md)（Done，`6fb219f5b`）workspace-insight 一族 32 个文件抽成
  新模块 `modules/workspace-insight`（纯分析进 `domain`，tree-sitter 引擎进 `engine`，面向任务的用例进 `application`，起子进程的 SCIP 深度
  索引进 `infrastructure/deep`、用例经 `application/ports` 的端口调用），code-capability 的 code-review 产物存储一并迁入，`tasks` 路由的
  7 个端点只经 `public/types` 的 `TaskWorkspaceInsight`：路由 1 → 0，`services/` 187 → 153，`R1` / `R2` 不变。
  - B / D 退出门达成：`routes/`、`mcp/`、`ws/` 都不 import `services/`、不深引模块内部（`R1` 余下 148 条全部出自 `services/`、`cli/`、
    `auth/` 与 `server.ts`）。
- **E1 task launch admission**：在 RFC-363 已落的启动 / 工作区纵切基础上，统一 `launch_origin` / 子任务继承、来源终止快照、
  catalog membership 铸造与 `__repo_prep__` 行为；`services/task.ts` 的旧启动路径随 fusion 改走根启动内核后退役。2026-11-12 关闭：
  `services/task.ts` 由 [RFC-478](../RFC-478-task-service-retirement/proposal.md)（Done，`0133385a8`）退役；余下的
  `infrastructure/taskRouteLaunchOperations.ts` 由 [RFC-486](../RFC-486-task-route-launch-application/proposal.md)（Done，`b69dfabe8`）
  按内容分层：启动用例进 `application/launch/`，准入事务留在 infrastructure 适配器，启动守卫收成 task-execution 自有的 `TaskLaunchGuard`。
- **E5 / workspace-insight**（2026-11-05 模块抽取由 [RFC-453](../RFC-453-workspace-insight-module/proposal.md) Done，`6fb219f5b`：
  一族 32 个文件与 code-capability 的 code-review 产物存储进 `modules/workspace-insight`，`tasks` 路由只经 `public/types`；原文所说的
  `codeWorkspaceRead` 端口已不存在，任务代码工作区查询由 task-execution 的 `TaskCodeWorkspaceQueries` 提供，本模块经它读）：把
  `services/structuralDiff/`、`services/codeIntel/`、`services/changeNarrative.ts` 抽成 `modules/workspace-insight`；余项是 design §3 的目标
  合同——幂等的叙述生成与取消（当时为进程内单飞，RFC-731 起由数据库里的记录保证）、只消费 task / source-control / runtime 的不可变快照 participant；生产切换与
  source-control 快照一起完成。
  2026-12-04 对账：未开工，叙述生成仍是按任务的进程内去重（`modules/workspace-insight/application/changeNarrative.ts:62-66`、`:345-374`）。
  2026-12-20：拆两步——第一步 [RFC-730](../RFC-730-workspace-insight-snapshot-participants/proposal.md)（Done，`0d3d1c834`：快照参与方与叙述运行参与方，只动架构）；第二步 [RFC-731](../RFC-731-change-narrative-record/proposal.md)（持久、幂等、可取消的叙述记录）2026-12-23 起草、2026-12-24 按设计门的意见改过；用户同日确认用户可见的八条行为全按建议，转 In Progress。
  2026-12-25：第二步完成（`2c4a96ca8`）——每个任务一行记录，同时只生成一次由数据库的条件更新保证，重启、换数据库、交接之后记为被中断，可以取消；内存里的三个表删除。E5 关闭，见 §1.2。
- **E8 development-automation**（2026-11-04 入站绑定部分由 [RFC-439](../RFC-439-code-capability-inbound-bindings/proposal.md)
  Done，`ce164ed44`：两个 HTTP 绑定归入兼容岛自己的 `inbound/http`；整体吸收仍开放）：把 26 成员可选袋拆为按用例、非可选的 required 端口与 exact provider adapter；
  `services/developmentDeliveryDeps.ts` 迁为 integration 的 provider adapter；mission / config / activity 路由只调 public；
  `code-capability` 的 capability template 写入与历史查询并入 development-automation 后删除该兼容岛。
  2026-11-25 第一步 [RFC-597](../RFC-597-development-automation-required-providers/proposal.md)（Done，`8cc1e0ff3`）：可选袋的装配边界——
  `composeDevelopmentAutomation` 的 11 个 provider 归在必填的 `DevelopmentAutomationProviders` 下，装配原样交给 `ReconcilerPorts`、不再按“给没给”
  分支，F-H2-2 那类漏接在编译期就被挡下；用例不用的 provider 给调用即抛错的测试替身（查出 `rfc310-pr5-e2e-java` 一处静默落到
  `collector-not-wired` 的用例）。`ReconcilerPorts` 按用例拆分、删去 `*-not-wired` 分支是下一步（直接构造端口的 19 个 RFC-310 用例与三个夹具 helper
  随之改）；装配入参其余 6 个可选成员（三组工作区与基线效果、三个证据读取覆盖）按 S12 的做法另立。
  2026-11-25 [RFC-598](../RFC-598-development-automation-stated-composition-inputs/proposal.md)（Done，`e98136958`）：这 6 个收口——三组效果选择必填，
  三个覆盖（RFC-429 起无人使用）删去，`composition/evidenceReadBinding.ts` 删去；装配入参从此没有可选成员。`select*` 助手对 infrastructure 其他调用方的
  本机回落另立。
  2026-11-25 [RFC-599](../RFC-599-employee-compositions-stated-effects/proposal.md)（Done，`84be64f92`）：员工工作区与平台工作项两个装配的效果选择同样改为
  必填；它们继承来的可选 provider（`graphDelivery`、`approvalGateway`、`pipelineEvidence`）与 RFC-597 同类，另立。
  2026-11-25 [RFC-600](../RFC-600-development-automation-infrastructure-stated-effects/proposal.md)（Done，`b3723ab3c`）：infrastructure 的选择核对与收工厂的
  包装不再在没给时造本机实现，生产代码里调用本机效果构造的只剩 standalone profile、本机一族与托管任务镜像里的执行器（S12 的这条原则在
  development-automation 收口）。余下：员工两个装配继承来的可选 provider 与 `ReconcilerPorts`（后者涉及 RFC-359 P0 指纹，须用户定）。
  2026-11-25 [RFC-601](../RFC-601-employee-compositions-required-providers/proposal.md)（Done，`ed283f335`）：员工两个装配继承来的可选 provider 在装配边界改为必填
  （application 的可选成员与“未接入”分支不变）；W4-E8 在装配边界上的部分至此收完，余下 application 一侧按用例拆分（含 `ReconcilerPorts`，须用户定）。
  2026-11-25 [RFC-603](../RFC-603-reconciler-ports-required/proposal.md)（Done，`0f2ded0db`）：application 一侧——`ReconcilerPorts` 的 25 个成员必填，命令与四条发布链
  只取自己读的端口（`Pick`），端口缺席时的 typed block、失败结果与静默跳过删去；RFC-359 P0 的 `p0-9-launchers` 退役（漏给启动器在编译期就被挡下，理由见其
  design §0）。余下 launch / admission 的可选依赖与需求物化器的 `source`。
  2026-11-25 [RFC-607](../RFC-607-requirement-materializer-stated-inputs/proposal.md)（Done，`e7fae1424`）：需求物化器的 `source` 必填、删去只供用例的 `documents`
  覆盖；只供用例的本机兼容物化器迁入 `tests/helpers/`。余下 launch 的 `uploadAdmission?`（子任务启动不收上传，是用例差异，按用例拆入参另议）。
  2026-11-26 兼容岛物理并入的约束（[RFC-609](../RFC-609-capability-template-owner-designated-adapter/proposal.md) design §5 记下）：报告与表归属早已把
  code-capability 算作 development-automation，余下的只是物理目录；表的 owner `code-capability` / `code-capability/history` 进入逻辑契约（`ownerContext`、
  `retention.owner`），RFC-395 的贡献约定又按 owner 首段定位 schema 文件，所以物理并入要么改 owner（按 RFC-398 立 schema 历史版本、种子与映射预言），
  要么改贡献约定让一个模块承载两个持久化 owner，另立。
  2026-11-26 [RFC-614](../RFC-614-launch-upload-admission-required/proposal.md)（Done，`5c7a72129`）：launch 的 `uploadAdmission?` 收口——收上传的 launch 把它当必填端口，
  子任务委派走不收上传的 `launchMissionWithoutUploads`，`upload-admission-not-wired` 的阻断删去。W4-E8 在端口必填上的部分至此收完，余下 code-capability 兼容岛的物理并入。
  2026-12-09 对账（F39、R27）：表归属账本里记在 W4-E8 名下的 4 条（integration 的开发适配器定义与修订存储读写 development-automation 的两张表）转 S17 第十三批，E8 只剩兼容岛的物理并入。
  RFC-680（S17 第十三批，2026-12-09）清偿这 4 条（模块账本 6 → 2），`RFC-294 W4-E8` 出表归属门的开放后继词表。
  兼容岛在 RFC-660～679 期间多了 4 个文件（RFC-667、670、672 的 owner 贡献，63 → 67 个文件）：此后能放进 development-automation 的 owner 贡献不再放进 code-capability。
  2026-12-22：物理并入的调研完成（今天 64 个文件、7,281 行），由 [RFC-732](../RFC-732-code-capability-merge/proposal.md) 承担：两个家族目录进 development-automation 的各层，两个持久化 owner 的名字保留、不再收新表，因此不动 schema 历史版本；模块目录 19 → 18，全部是目标上下文。
  2026-12-23：Done（`0c6f5235f`、`379b46b64`、`526444634`），E8 关闭。
- **E9 digital-employee / event-center / execution-contract**（2026-11-03 路由部分由 [RFC-436](../RFC-436-module-inbound-http-bindings/proposal.md)
  Done，`3cb987341`：两个 HTTP 绑定归入各自模块 `inbound/http`，句柄合同留在 `application/ports`；XC 兼容 seam 仍开放）：在 RFC-361/365/368 已落切片之上，完成路由到 public command / query、
  Event observer 进入生命周期程序、XC 对 legacy agent / workflow / scriptRun 的兼容 seam 退役。
  **2026-12-04 核销**（[review-2026-12-04](./review-2026-12-04.md) §4，直读）：XC 只经 consumer 自有的两个 required 端口取资源投影与夹具执行
  （`modules/execution-contract/composition/required-ports.ts`），模块里没有 legacy seam；DE / EC / XC 的路由都在各自模块的 `inbound/http`；
  Event observer 早已在生命周期程序里。
- **E10 task-catalog**（2026-11-03 public 合同部分由 [RFC-435](../RFC-435-task-catalog-typed-queries/proposal.md) Done，`b3a1daa98`：
  `TaskCatalogQueries` 在 `application/ports`、经 `public/queries` 导出，返回类型化文档与页，接自有的 `TaskCatalogViewer`；深引路由 7 → 6）：
  public 查询接 typed query、返回 typed page，不接 full Actor、不返回 JSON 字符串；来源经
  `TaskCatalogSource` 注入。
  **2026-12-04 核销**（review-2026-12-04 §4，直读）：查询收 `TaskCatalogViewer`、返回类型化的文档与页，来源经
  `modules/task-catalog/composition/required-ports.ts:30` 的 `TaskCatalogSource` 注入，JSON 序列化只在 HTTP 绑定里；RFC-590 之后
  模块没有 public 面，唯一的消费者是本模块的入站绑定。

每个子波的退出门：该 context 的入站适配器与 consumer 不再深引 legacy / 内部；该 context 的 public 合同无投机符号；
全局结构门不回退。

2026-10-30 对账：入站适配器计数未变（`routes/` 59 个文件中 29 个 import `services/`、11 个深引模块内部）；E1 的 `services/task.ts`
仍 2,617 行；E5、E8、E10 未开工；E9 的 Event observer 已进生命周期程序，三个 route 仍深引 DE / EC / XC 内部。逐项证据见
[review-2026-10-30](./review-2026-10-30.md) §3。

### W4-A Operation catalog 与 adapter parity

Done（RFC-344）：transport 中立的 operation descriptor、HTTP RouteMeta 与 MCP 工具引用同一 operation、API docs 从描述派生、
HTTP / MCP 同输入同结果。细节见归档 plan §8。

### W4-C Resource Catalog

Done（RFC-345）：`ResourceCatalogQuery` summary、四个用途专属 participant、六类聚合命令化、资源包合同。细节见归档 plan §8。

### 4.2 W6

由 S7 承接；退出门见 §3 S7。

### 4.3 W5 source-control 边界

S8 之外的余项：repo / cache / group / worktree / submodule 收编到 source-control；对外只给 opaque `WorkspaceRef` 与快照引用，
删除 composition 路径 binder；task 拥有 prune candidate / claim / final stamp，source-control 只执行物理删除并返回幂等回执；
development-automation 的 candidate / delivery / conflict adapter 改用 opaque 引用。退出门：source-control 相关的跨 context
内部 import = 0，绝对路径不穿 public 合同。
2026-10-30：指向 source-control 的跨 context 内部文件对 5 个（均为 task-execution → `source-control/composition*`），
`util/git.ts` 仍在 `util/`。
2026-12-04 对账（[review-2026-12-04](./review-2026-12-04.md) §2、F25）：
- 指向 source-control 的跨 context 内部文件对为 0（实测）；
- `util/git` 已整份归 source-control（RFC-591～593）；`services/repoCredentials.ts` 转 S14；
- 余下“绝对路径不穿 public 合同”：`modules/source-control/public/participants.ts:110-114` 与 `public/types.ts:94,273-305` 仍以
  `repoPath` / `worktreePath` / `workspacePath` 交出绝对路径；`WorkspaceRef` 还不是一个类型，只在两处注释里出现；
- prune 的 claim 与 final stamp 的归属，本轮未核；`modules/source-control/application/ports/workspaceMaintenance.ts` 仍取 task-execution 的
  终态维护认领类型（越 DAG offered 边，归本波：认领与终态戳归 task，source-control 只收回收指令、回执幂等）。

2026-12-13 就地补明（RFC-294 R38）：“内部 import = 0，绝对路径不穿 public 合同” → 保留两项并核验上列终态维护的越 DAG 类型依赖消失。
由 task-execution 认领和落最终戳，source-control 以不透明引用执行并返回幂等回执。以重复清理、旧认领迟到与失败后恢复对拍归属，
避免复制同形类型使静态计数下降但仍由两个模块决定任务终态。
2026-12-18：W5 第一步 [RFC-724](../RFC-724-task-owned-workspace-prune/proposal.md)（Done，`8c08586e1`）——回收协议、认领、终戳与两个维护作业的处理器归 task-execution，source-control 只经公开参与方做物理删除并回执，越图边清掉；第二步分上下：上 [RFC-725](../RFC-725-source-control-public-operations/proposal.md)（Done，`c7c29d91a`：公开面只交参与方——工作区 git 操作、位置解析、存储根归 owner），下（引用的品牌类型）分两步：一 [RFC-726](../RFC-726-workspace-ref-brand/proposal.md)（Done，`e4c85dc6b`，隔离一族之外），二 [RFC-727](../RFC-727-isolation-family-references/proposal.md)（Done，`2bcc37dc8` + `6a271258b`，隔离一族、`IsoHandle`、引擎挂载与物化空间），三 [RFC-728](../RFC-728-run-family-references/proposal.md)（Done，`0fb3eff77` + `92bf8e269`，运行族的引用与托管最后一跳）——W5 第二步收口；第三步 [RFC-729](../RFC-729-development-automation-references/proposal.md)（Done，`3655e2b05`，开发自动化的参与方与冲突合并的引用品牌）——**W5 退出门达成**，W4-E5 的快照合同随后。
2026-12-22 就地登记退出门的改写（review-2026-12-22 F61、R51，§0 第 12 条；RFC-726、RFC-729）：原文“绝对路径不穿 public 合同” → 新文“引用以品牌类型进出 public 合同，只由 source-control 与守卫点名的文件铸造；
仍为裸字符串的成员逐条列在守卫的推迟清单并写明理由；消费方仍可把引用当字符串读”。理由：品牌只在类型上，运行时的值不变，先让“谁能造引用”可查；要收紧到“当路径用就编译不过”是另一个设计，出现第二处消费方拼接路径的缺陷时再开。
余项与 owner：
- 推迟清单 13 项：6 项不是引用（共享 DTO、本机路径、执行绑定的令牌、三处 `{{__repo_path__}}`），永久例外；5 项是内容接收方的方言，接收方改收引用类型时重开；2 项真引用（`BoundGate(input).scopeRoot`、
  `PortArtifactReadRequest.fallbackWorkspaceRef`，由 collaboration 产出）已由 RFC-733 带上品牌（2026-12-23），清单余 11 项，都不是引用；
- 托管部署交给 development-automation 与 resource-catalog 的七处 `locate` / `reference` 闭包（`bootstrap/crewstation.ts`、`bootstrap/crewstationMaintenance.ts`，RFC-725 留下）换成 source-control 的位置参与方：RFC-733 已换（2026-12-23），只留 `execution.hostedAgents.reference` 一个，由 RFC-725 的守卫钉着；
- 消费侧两处直接当路径用：`taskLifecycle.ts:457` 已随旧写入副本删除（RFC-733），`worktreeFilesRoutes.ts:129` 只按词法比较，允许；
- 分组成员的镜像回收缺一个对拍场景（RFC-725 design §5）：已补（2026-12-22，`rfc725-source-control-operations-parity`；见 [证据](./acceptance-ac16-ac17-2026-12-22.md) §11）。

### 4.4 W8（可选）

仅在 W7 完成且新号 fanout RFC 获批后进入；未获批时保留 `fanout-inner-chain-unsupported` 挡板。合同要点见 design §6.4。

### 4.5 W7 余项

S1 之后：`RunRole`、scope / container、`generationSeq`、`attemptIndex`、`shardKey` 与逐边 provenance 的 expand → 写入 →
回填 → shadow → 读者切换 → 删回退（design §6.3）；prompt 正文外置的版本化双读、DevelopmentMission→…→NodeRun 的 provenance
矩阵与 RFC-306 `skipped` / consumed 语义纳入对拍。退出门：每个输入的 producer run 可解释；生产 freshness 不依赖 id 或
nullable parent；两种 provider 迁移通过。前置：W2（已满足）、S1；与 S6 串行。
2026-10-30：RFC-395 以离线转换 + 一次切换承接本节身份模型（角色、容器、逻辑代、尝试、selected run、实际消费边；其 AC-3），
D4 销账后生产读取不再有 NULL / ID 回退。本节另列的 prompt 正文外置双读、DevelopmentMission→…→NodeRun provenance 矩阵与
RFC-306 语义对拍未见对应记录；核销前逐条确认，见 [review-2026-10-30](./review-2026-10-30.md) §3。
**2026-10-31 核销**：三条退出门与另列三项逐条满足，不需要生产改动，记录见 [w7-closure-2026-10-31](./w7-closure-2026-10-31.md)。
新输入边一律 `recorded` 且外键指向真实 producer run，历史行以 `inputs_recorded=false` / `legacy-derived` + 证据显式标注，逐端口
provenance 按 RFC-395 design §5.1 不建列；先后判据只用 `seq`（RFC-374 与 D4 两道守卫）；角色与槽位由写者给出，
`historical_parent_id` 是显式写入的归属事实，仍用于 RFC-369 结构取代与顶层筛选并由选择表对拍锁定——第二条门里的
「nullable parent」按归档原文「删除 nullable-parent freshness 推断」判定满足（本会话依用户授权判定，可推翻；推翻时另立新号 RFC
把顶层判定改由角色 / 容器事实表达）。托管 PostgreSQL 实例真实迁移、SQLite 以真实数据副本演练及双 provider 切换矩阵通过
（本机实例为归档后全新安装）；prompt 外置（RFC-311 T21 → ContentRef）、DevelopmentMission→Task 引用链与 RFC-306
`skipped` / consumed 语义均有对应实现与测试。

### 4.6 W9 余项

- **W9-A / W9-B**：由 S2 承接；S2 于 2026-11-03 Done（退出门核对见 §3 S2）。
- **W9-C 错误、OperationContext 与审计**：domain / application 错误去 HTTP status、唯一 adapter 映射；operation / correlation /
  causation id 贯穿 task / node / event；logger / metrics / audit 端口。
  **退出门（2026-12-04 写成结构规则，[review-2026-12-04](./review-2026-12-04.md) R15）**：
  - `platform/errors` 不 import `hono`；`DomainError` 一族不带 HTTP 状态码；
  - HTTP 状态由入站适配器按错误类别映射，映射表只有一份（2026-12-06 RFC-662 订正：同一个码在不同站点用不同状态的有 20 个，按码建表不可行；design §4.4 本身按类别映射）；
  - REST 与 MCP 对外的错误 JSON 与状态码逐个对拍不变；
  - identity-access 已有的 `CommandContext` / `QueryContext`（operationId / correlationId / causationId，RFC-347）由入站适配器创建、经 command
    传入，写进 task / node 的事件与日志；
  - 以上各条有会红的变异用例。

  进度：第一步 [RFC-662](../RFC-662-transport-neutral-error-categories/proposal.md)（Done，2026-12-06，`87dc4fc49`）达成前三条（`platform/errors` 不取 Hono、`DomainError` 无状态、映射表一份、REST / MCP 线上不变）；第四条（`CommandContext` 贯穿）另立。
  第二步 [RFC-663](../RFC-663-task-command-operation-context/proposal.md)（Done，2026-12-06，`3416b803`）达成第四条的同步部分：任务入站命令由入站适配器创建上下文、经 command 传入、写进任务 / 节点事件与日志，各带会红的变异用例；**W9-C 退出门四条达成**。余项（驱动在命令返回后写的事件、其余命令、查询、请求 id 头）见 RFC-663 design §3。

  现状（2026-12-09 对账，实测 / 直读）：`platform/errors` 不取 Hono；`DomainError` 带传输无关的类别（`platform/errors/errorCategory.ts`，16 个），163 处构造里 149 处传类别字面量；
  “类别 → HTTP 状态”只在 `platform/http/errorStatus.ts` 一张表；任务入站命令的上下文写进任务 / 节点事件与日志。**W9-C 记 Done**（2026-12-09 对账裁定，R28：退出门四条按源码成立；
  RFC-663 design §4 留给门检视的“关闭与否”由本次对账裁定）。
- **W9-C2 错误与观测余项**（2026-12-09 对账新增，F41、R28）：RFC-662、663 design §3 的余项与 W9-C 范围里没有进退出门的“logger / metrics / audit 端口”，逐条在其设计里裁定做或不做——
  驱动在命令返回后写的事件带上 id、命令失败路径上的写、子任务 / 定时 / webhook / 事件自动化的启动、`QueryContext`、修复与删除等其余命令、入站请求 id 头、`causation_ref` 的索引、
  collaboration 与房间的 `correlationRef` 收敛、`UserAccessError` 是否并入 `DomainError` 一族、`stale` 类别启用。退出门由其设计写成可判定规则。前置：与 S15 的任务路由批协调
  （同改 `taskRouteOperations.ts`）；与 S21 的入站请求 id 逐文件避让。
  - 进度：第一步 [RFC-721](../RFC-721-single-error-family/proposal.md) Done（2026-12-18，`d8d4038d3`）；第二步 [RFC-722](../RFC-722-task-command-context-remainders/proposal.md)（任务命令的余项带上下文）Done（2026-12-18，`c60fba837`）；第三步 [RFC-723](../RFC-723-restore-operation-request/proposal.md)（恢复记录发起请求）Done（2026-12-18，`6717e42bc`）——W9-C2 三步完成。
  - 逐条裁定（2026-12-18，[RFC-721](../RFC-721-single-error-family/design.md) §0 第 1 条，AC-6；每项：裁定——理由——重开条件）：
    - 做：`UserAccessError` 入族与 S21 交来的五处（第一步 RFC-721）——错误只许一份实现（AC-4），同一账号错误在 HTTP 与启动守卫里给出不同的码（F7），五处只在 owner 那里有意义；命令失败路径上的写、任务的修复与删除带上下文、任务房的 `correlationRef`（第二步）——写发生在命令自己的调用里，上下文就在作用域内；恢复记录发起请求（第三步，RFC-715 交来、AC-17 的一半）——备份已记 `requestId`，恢复日志没有。
    - 不做：驱动在命令返回后写的事件带 id——`correlation_ref` / `causation_ref` 只写不读，精确实现要给意图表加列（两个引擎的 schema 版本）——出现第一个读这两列的功能；子任务 / 定时 / webhook / 事件自动化的启动带 id——来源已落在 `task_launch_contexts`，委托上下文的 causation 约定未定义——出现跨启动的追溯需求或读者；`QueryContext`——查询不写事件、不写逐次日志——出现查询审计或逐次日志的需求；其余模块的命令——只有 task-execution 与 collaboration 产生提交事件——其他模块开始产生提交事件；入站请求 id 头——没有客户端发送或读取——出现发送请求 id 的客户端或代理；`causation_ref` 的索引——无人按它读——随前述读者；collaboration 的 `correlationRef`——决定写入可重放的日志，日志表没有关联列，重放要求逐字节相同的再追加——其操作日志加关联列，或出现读者；`stale` 类别启用——无构造点，与 `conflict` 同为 409 与同一公开码，映射到 `resource-operation-stale` 会让只声明 `conflict` 的操作由 409 变 500——出现要区分两者的客户端；logger / metrics / audit 端口——`Logger` 是认可的合同接口，日志与计数是登记的进程级例外，审计表各归 owner（platform 只有 MCP 令牌调用审计一个窄端口）——出现跨模块的审计或指标使用者。
    - 留给后继：RFC-698 的 M02 断言——第一～三步都不碰会话装配与 identity-access 组合——下一个改它们的 RFC（2026-12-22 对账改为现在就补，R54；已补，见 §3 S20）。
    W9-C2 的退出门：三步各自的退出门成立。第一步 RFC-721 的退出门 G1～G7 见其 design §0 第 9 条。第二步 RFC-722 的退出门 R1～R6 见其 design §0 第 6 条。第三步 RFC-723 的退出门 H1～H5 见其 design §0 第 6 条。
- **W9-E 物理恢复 generation**（独立 RFC）：按 provider 能力分别实现 checkpoint / stage / replace / verify，补齐两种 provider 的
  恢复与失败矩阵；托管 profile 的恢复路径由 RFC-370 承接的部分与之对齐。2026-12-17 第一批 [RFC-715](../RFC-715-restore-operation-protocol/proposal.md) Done（`7b233fff`）：
  恢复成为持久、可续、互斥的操作（两个 provider）。2026-12-18 第二批 [RFC-716](../RFC-716-backup-publication-protocol/proposal.md) Done（`72e668f6`）：备份成为可验证、原子发布、
  带回执的操作，备份一侧落位到 system-operations；同日第三批 [RFC-717](../RFC-717-backup-archive-members/proposal.md) Done（`70348108`）：归档成员归各 owner 参与方
  （备份与恢复两侧，RFC-317 的两条成员例外清零）；后继：托管（RFC-370）的对齐，[RFC-718](../RFC-718-hosted-backup-alignment/proposal.md) Done（`1a840ada5`）：托管备份读回之后才可用、校验下载整个归档、卡住的构建按心跳时限判失败、恢复回执由事实推出、托管删除——W9-E 四批完成。
- **W9-D facade 清仓**：所有 facade 的生产与测试 consumer 归零后删除；`services/` 只剩到期删除的一跳 facade；更新 code map 与
  onboarding。前置：S2、W9-C、W9-E（2026-11-09 说明：这是最终收口的前置；逐族搬迁已先行推进，不受其约束，见 §5 的补充）。
- **2026-10-30**：W9-A / W9-B 已由 S2a / S2b 关闭；W9-C（domain / application 仍带 HTTP 状态、无 `OperationContext`）、
  W9-E（`services/backup.ts` / `restore.ts` / `pendingRestore.ts` 仍在）、W9-D（facade 45、`services/` 业务实现 219）开放。
- **2026-11-05 W9-D 第一步**（[RFC-454](../RFC-454-services-one-hop-facade-sweep/proposal.md)）：删除 30 个 `services/` 一跳转出
  （`legacy-thin-facades` 36 → 6、`services/` 153 → 123、`R1` 148 → 121、`R2` 33 → 29；W9-E 点名的 `backup` / `restore` /
  `pendingRestore` 三个转出随之删除，实现早已在 `platform/persistence/sqlite` 与 system-operations）；被转出藏住的 6 处越界依赖按
  真实使用者下沉，不加 DAG 边。余下 6 个转出：`sessionEventSink`（随运行时驱动归位）、`workflow` / `workgroups`（resource-catalog
  执行期查询端口）、`workflow.validator`（随 E1）、`skillBootVerify` / `skillIdentityPaths`（技能注入端口；与注入 oracle 一起退役）。
  架构计数 `legacy-service-implementations` 118 不变（下一步是这些实现文件按 owner 归位）。
- **2026-11-06 W9-D 第二步**（[RFC-455](../RFC-455-resource-package-family-to-resource-catalog/proposal.md)）：资源包一族 16 个文件
  （`services/resourcePackage/**`、`services/bundle/provider.ts`、两个操作修订摘要）归 resource-catalog——算法层进 `application/package`，
  依赖规划与回执、修订摘要与 zip 解码进 `domain`，两个装配绑定进 `composition`；`services/` 123 → 107、`legacy-service-implementations`
  118 → 102、`R1` 121 → 119、`R2` 29 → 27，越界类计数不变。下一步：运行时驱动一族（`services/runtime/**`）归 runtime-management。
- **2026-11-06 W9-D 第三步**（[RFC-456](../RFC-456-services-single-owner-placement/proposal.md)）：只有一个 owner、整体能走的 14 个
  文件按层归位——task-execution 5 个（续接回退判定进 `domain`、人工门续跑步骤进 `application/drive`、配置冻结进 `composition`、子任务
  预算与终态等待进 `infrastructure`，三个进程级钩子经 `composition.ts` 给装配根），resource-catalog 4 个纯件进 `domain`、插件代际 GC
  包装并入它的 composition，collaboration 的 e2e 屏障进 `infrastructure`，守护进程代际与停机控制通道进 `platform/execution`、通用定时
  作业进 `platform/background`；`services/` 107 → 93、`legacy-service-implementations` 102 → 88、`R1` 119 → 108、`R2` 27 不变，越界类
  计数不变，装配根继续零取模块 `infrastructure/`。`agentDeps` 是 RFC-345 登记的兼容债，留给 W4-E1 按继任合同还。
  下一步：`services/` 里只服务平台机制的一批（维护节拍与相位表、维护 ticker、原始库快照、工作树备份、可移植备份包、备份 VACUUM
  worker〔二进制额外入口〕、git 版本探测、配置生效监听、进程启动器兼容入口）归 `platform`；随后是运行时驱动一族（`services/runtime/**`，
  先重画 task-execution ↔ runtime-management 的驱动接缝，解开 memory / intent / resource-catalog / system-operations / source-control
  经 `services/` 取驱动的地方）与 task-execution 独占的执行一族（`commitPush*`、`envelope`、`execution/outcome`、`ref/runtimeRef` 等，
  含 `services/task.ts`，E1）；余下 6 个转出随各自端口退役。
- **2026-11-06 W9-D 第四步**（[RFC-457](../RFC-457-services-platform-mechanisms/proposal.md)）：与业务无关、只被平台 / 装配根 / 模块
  infrastructure 与 composition 使用的 9 个文件归 `platform`——后台节奏与相位表、维护 ticker 进 `platform/background`，备份一族（原始库
  快照、备份 VACUUM worker〔二进制额外入口，四处路径同步〕、可移植备份包、工作树备份）进 `platform/persistence`，git 版本探测进
  `platform/workspace/local`，配置生效监听进 `platform/configuration`，进程启动器兼容入口删除；`services/` 93 → 84、`legacy-service-implementations`
  88 → 79、`platform/` 取 `services/` 16 → 3（余 `gitSubmodule` / `mergeAgent`，随 source-control 一族），`R1` / `R2` 不变，越界类计数不变。
  下一步：拆 `services/envelope.ts`（解析器归 shared，端口内容包装回 task-execution）。
- **2026-11-06 W9-D 第五步**（[RFC-458](../RFC-458-envelope-parser-to-shared/proposal.md)）：`services/envelope.ts` 拆开——workflow-output
  信封解析器进 `packages/shared`（与协议的渲染半边同处），端口内容包装与校验失败形状回 task-execution；`scriptPorts` 进 task-execution
  domain。`services/` 84 → 82、`legacy-service-implementations` 79 → 77、`R1` 108 → 101、`R2` 27 → 23，越界类计数与 public surface 不变。
  下一步按 `R1` 大头：`resourceAcl`（RFC-345 继任合同）、`nodeRunMint` / `systemAgentRun`（系统 agent 运行端口）、`developmentDeliveryDeps`、
  `commitPushRunner`（source-control public）、`nodeRollback`（task-execution 回滚 participant）。
- **2026-11-06 W9-D 第六步**（[RFC-459](../RFC-459-resource-catalog-owner-name-and-launch-reservation/proposal.md)）：owner
  作用域名的谓词与冲突判定从 identity-access / `services/` 收回唯一的生产使用者 resource-catalog，代理启动保留表进 resource-catalog
  application、task-execution 经 `public/participants` 取，只剩用例在用的身份门面迁入用例 helper。`services/` 82 → 79、
  `legacy-service-implementations` 77 → 74、`R1` 101 → 99、`R2` 23 不变、不可达生产文件 27 → 26，越界类计数不变（public surface
  identity-access −1、resource-catalog +2，偏差数不变）。下一步：intent / memory application 层经 `services/` 转手的纯件（调用目标
  选择、运行期引用解析、信封 nonce）。
- **2026-11-06 W9-D 第七步**（[RFC-460](../RFC-460-shared-ref-resolvers-and-envelope-nonce/proposal.md)）：call 选择器的绑定
  判据与 RFC-271 的 RuntimeRef 域 resolver 迁入 shared 的 `ref/`（与 ref AST / codec / 调用策略同处），信封 nonce 的唯一实现进
  `platform/contracts`（task-execution 的旧名与 `services/nodeRunMint` 的包装删除），intent 端口自己命名 seed 文件形状。`services/`
  79 → 77、`legacy-service-implementations` 74 → 72、`R1` 99 不变、`R2` 23 → 17，越界类计数与 public surface 不变。下一步：application
  层的 WS 推送改经端口、借道 `services/` 的运行时类型改取 owner 的出口；随后是运行时驱动一族。
- **2026-11-06 W9-D 第八步**（[RFC-461](../RFC-461-application-ws-push-through-ports/proposal.md)）：task-execution agent 运行的
  `node.status` ping 经端口包的 `NodeStatusEvents`，memory 蒸馏与调度的 WS 通知经工作存储端口的 `events`（infrastructure 实现），三处借道
  `services/` 的运行时类型改取 owner 的出口（同模块定义处、runtime-management public、task-execution 合同上的别名）。`R2` 17 → 11（余下 11 条
  全在运行时驱动一族），memory 的 application 层不再取 `services/` 与 `ws/`，public surface 偏差 102 → 101，`R1` 与其余越界类计数不变。
  下一步：拆 `services/runtime/types.ts`（观测词汇进 runtime-management 端口；`SessionCaptureContext` 先定会话捕获持久化端口的归属）。
- **2026-11-07 W9-D 第九步**（[RFC-462](../RFC-462-runtime-observation-vocabulary-to-runtime-management/proposal.md)）：驱动规范化的
  事件一族（`NormalizedEvent` 及其数据与 token 增量、可落库的事件种类）、系统事件观测与驱动能力声明（`RuntimeDriverCapabilities`、
  `DeclarationFace`）七个闭合类型从 `services/runtime/types.ts` 迁入 runtime-management 的观测 / 协议端口（`public/participants` 导出，
  `services/runtime/types` 改为再导出，驱动一族的 import 不变），task-execution 的 agent 运行与 runtime-management 自己的协议 / 材料证据
  端口改取定义处。`R2` 11 → 7，`R1` 不变，public surface 偏差 101 → 96（六条 forbidden type import 消失，新登记一条闭合面集上的映射
  类型），越界类计数不变。下一步：启动核验与清单观测的判定进 shared、空运行参数归 runtime-management（`R2` 7 → 3）；余下 3 条 `R2`
  在驱动接缝上。
- **2026-11-07 W9-D 第十步**（[RFC-463](../RFC-463-startup-observation-judgments-to-shared/proposal.md)）：RFC-280 / RFC-297 的启动核验
  与清单观测判定从 `services/execution/` 原样迁入 shared（它们是 shared 已有形状上的纯函数，消费方横跨 task-execution 的 agent 运行与
  resource-catalog 的 MCP 测试台，二者在目标 DAG 里互不相取；判定只读驱动能力的两个字段，由 shared 命名、runtime-management 的能力声明
  改用同一联合类型），`EMPTY_RUNTIME_PROFILE` 迁入 runtime-management `public/types`；公共内核清单与两条 P3 登记的锚点随之改指。
  `services/` 77 → 75、`legacy-service-implementations` 72 → 70、`R2` 7 → 3、`R1` 99 不变，public surface 偏差 96 不变，越界类计数不变。
  下一步：无实时捕获按缺席处理、intent 自持轮次事件 sink 合同（`R2` 3 → 1）；余下 1 条随驱动一族归位。
- **2026-11-07 W9-D 第十一步**（[RFC-464](../RFC-464-live-capture-absence-and-intent-turn-sink/proposal.md)）：task-execution 的
  agent 运行按 runtime-management 材料证据合同的原意处理可选的实时子会话捕获——驱动没有时不起、不停、会话捕获不带去重表，不再借 opencode
  驱动的 `NOOP_HANDLE`（`services/runtime/index` 删去它的再导出）；intent 的系统代理运行端口声明自己的轮次事件 sink 合同（由持久化端口的
  记录类型派生，消费方拥有端口），轮次 sink 实现它、不再经 `services/sessionEventSink` 取 runtime-management 的会话事件合同，两份合同由
  用例编译期逐项锁成同一份。`R2` 3 → 1、`R1` 99 不变，`services/` 75 不变，public surface 偏差 96 不变，越界类计数不变。下一步：会话捕获
  持久化端口归 runtime-management 定义、task-execution 实现，随后驱动一族归位（余下 1 条 `R2`）。
- **2026-11-07 W9-D 第十二步**（[RFC-465](../RFC-465-session-capture-port-to-runtime-management/proposal.md)）：会话捕获的持久化
  端口（驱动「把捕获到的子会话事件写到哪里」）由调用它的 runtime-management 拥有、task-execution 实现，事件 kind 用 runtime-management 的
  观测词汇；材料证据端口直接定义捕获请求与系统代理清扫合同（清扫 sink 直接取 `SystemAgentEventSinkV1`），`services/runtime/types` 的驱动侧
  形状在其上加本机位置字段。`R2` 1 → 0、`R1` 99 → 96、跨 context 内部文件对 48 → 47、public surface 偏差 96 → 94，`services/` 75 不变，
  其余越界类计数不变。下一步：运行时驱动一族归 runtime-management infrastructure（先把经 `services/` 取驱动的其他 context 换成
  runtime-management 的端口或装配）。
- **2026-11-07 W9-D 第十三步**（[RFC-466](../RFC-466-resource-acl-and-workgroups-facade-retirement/proposal.md)）：RFC-345 留下的
  `services/resourceAcl.ts` 与 `services/workgroups.ts` 两个兼容 facade 删除——五个活消费方改取 owner 的合同（collaboration 自己的任务角色
  端口、resource-catalog `public/queries` / `public/types` 的纯判定、task-execution `AgentLaunchResourceOperations.canViewWorkflow`，实现处
  复用登记过的 resource-catalog 可见性判定），只剩用例在用的调用闭包预言（生产不可达）与完整启动门（无生产调用方）原样迁入
  `tests/helpers/`；facade 退役后失去模块外消费方的 public 符号按 design §3.3 当场收回（intent 的审计判定落 domain、intent
  `public/operations.ts` 删除，`callEdgeKey` 退出 resource-catalog public）。`services/` 75 → 73、`legacy-thin-facades` 6 → 5、
  `export-star-barrels` 6 → 5、不可达生产文件 26 → 24、`R1` 96 → 86、`R2` 0，public surface 1501 → 1496、偏差 94 不变，未被消费的
  public 符号 323 → 322，越界类计数不变。下一步：`R1` 大头（`task`、`nodeRunMint`、`developmentDeliveryDeps`、`systemAgentRun`）。
- **2026-11-07 W9-D 第十四步**（[RFC-467](../RFC-467-injection-oracle-relocation/proposal.md)）：RFC-349 留下的注入解析行为预言（生产
  不可达）与只有它在用的 `services/agentDeps.ts` / `mcpClosure.ts` / `pluginClosure.ts` 原样迁入 `tests/helpers/`（不退役，仍是对拍基准；
  RFC-375 §3 留给用户的退役决定不变），`services/skillBootVerify.ts` / `skillIdentityPaths.ts` 两个 `export *` 转出删除；bootstrap 注入
  resource-catalog 任务执行资源快照的策略束只留 4 个外部策略，适配器直接取 resource-catalog 自己的两个判定；随预言迁走而失去模块外读者的
  `validateAgentDependencies` 退出 resource-catalog public。`services/` 73 → 68、`legacy-thin-facades` 5 → 3、`export-star-barrels`
  5 → 3、不可达生产文件 24 → 18、`R1` 86 → 79、`R2` 0，public surface 偏差 94 不变，未被消费的 public 符号 322 不变，越界类计数
  不变。下一步：`R1` 大头（`task`、`nodeRunMint`、`developmentDeliveryDeps`、`systemAgentRun`）。
- **2026-11-07 W9-D 第十五步**（[RFC-468](../RFC-468-node-run-mint-split/proposal.md)）：`services/nodeRunMint.ts` 拆分删除——冻结运行时
  原样迁入 runtime-management `infrastructure/local/`，它要的持久化由 runtime-management 自己拥有窄端口（事务内会话是回调，不经 public 导出），
  task-execution 的实现按结构满足；铸行入口迁入 task-execution infrastructure、经 `public/operations` 给 `services/task.ts`；澄清血缘判定归
  `domain/clarifyRules`，`schedulerMintCause` 副本与零调用方导出删除。`services/` 68 → 67、`R1` 79 → 71、`R2` 0，跨 context 内部文件对
  47 → 46（runtime-management → task-execution 那一对），public surface 偏差 94 不变，未被消费的 public 符号 322 不变，越界类计数不变。
  下一步：`R1` 大头（`task`、`developmentDeliveryDeps`、`systemAgentRun`）。
- **2026-11-07 W9-D 第十六步**（[RFC-469](../RFC-469-thin-services-facade-retirement/proposal.md)）：三个薄转出退役——只剩一行空导入的
  `services/taskAuthorization.ts` 删除，随之生产不可达的旧 SQLite 任务授权迁入用例树；`services/sessionEventSink.ts` 删除，`services/` 的
  两个消费方改取 runtime-management `public/participants`（补转出 `SessionCaptureTerminalState`），memory 的两个经自己的蒸馏端口取；
  一行调用的 `services/execution/taskExecutionCallClosure.ts` 并回唯一调用方 `services/task.ts`。
  `services/` 67 → 64、`R1` 71 → 66、`R2` 0，public surface 偏差 94 不变，越界类计数不变。下一步：`R1` 大头（`task`、
  `developmentDeliveryDeps`、`systemAgentRun`），`services/workflow` / `workflow.validator` 随消费方归位。
- **2026-11-08 W9-D 第十七步**（[RFC-470](../RFC-470-workflow-facades-retirement/proposal.md)）：最后两个 RFC-345 兼容转出
  `services/workflow.ts` / `workflow.validator.ts` 与 `services/taskLaunchGate.ts` 退役——task-execution 的启动资源端口改由 resource-catalog
  实现（按结构满足、装配根注入，补 `readWorkflow`），工作流同步预览与同步门经端口读行、同步预览经注入的校验判，定时任务的快照校验门迁入
  resource-catalog；RFC-345 兼容登记表清零。`services/` 64 → 61、`R1` 66 → 64、`R2` 0、`legacy-thin-facades` 2 → 0、跨 context 内部文件对
  46 → 43，public surface 偏差 94 不变，越界类计数不变。下一步：`R1` 大头（`task`、`developmentDeliveryDeps`、`systemAgentRun`），
  运行时驱动一族（`services/runtime/**`）归 runtime-management。
- **2026-11-08 W9-D 第十八步**（[RFC-471](../RFC-471-development-delivery-code-host-bridge/proposal.md)）：开发交付的代码托管桥
  `services/developmentDeliveryDeps.ts` 退役——仓库 → 代码托管绑定、MR effects（两份实现合成一份）、MR 原始事实与仓库认领键由 integration
  组装（`matchRepoProvider` 随唯一生产调用方迁回 integration domain），development-automation 以自有端口按结构消费、投影与快照摘要留在
  DA composition，交付 provider 只答仓库远端、MR 事实目标与 pipeline 执行，装配根接线；DA public 去掉只有该桥在用的四个导出。
  `services/` 61 → 60、`R1` 64 → 57、`R2` 0、public surface 1497 → 1493，偏差 94、未被消费的 public 符号 322 不变，越界类计数不变。
  下一步：`R1` 大头（`task`、`systemAgentRun`、`auth/session`），运行时驱动一族（`services/runtime/**`）归 runtime-management。
- **2026-11-08 W9-D 第十九步**（[RFC-472](../RFC-472-auth-session-facade-retirement/proposal.md)）：identity-access 的兼容转出
  `src/auth/session.ts` 退役——intent 声明自有的属主重新准入端口，identity-access composition 的 `composeDurableWorkOwnerAdmission` 按结构
  满足，应用根组装并注入 intent 束（intent 对 identity-access 只剩 public 的类型导入）；守护进程准入由 provider core 直取 composition；
  REST 的 Bearer 语法迁 identity-access domain、经 `public/types` 提供给 `routes/auth.ts`；`multiAuth` 退役。`R1` 57 → 53、`R2` 0、
  `legacy-horizontal-files` 181 → 180、public surface 1493 → 1494，偏差 94、未被消费的 public 符号 322 不变，越界类计数不变。
  下一步：`R1` 大头（`task`、`systemAgentRun`、`commitPushRunner`、`runtimeSmoke`），运行时驱动一族（`services/runtime/**`）归
  runtime-management。
- **2026-11-08 W9-D 第二十步**（[RFC-473](../RFC-473-execution-outcome-and-resource-sessions/proposal.md)）：`services/execution/` 里只属于
  task-execution 的三个文件归位——统一结果投影迁为 task-execution `infrastructure/executionOutcome.ts`（返回形状随迁，`types.ts` 的其余类型
  零消费、删除），资源会话迁为 `infrastructure/taskExecutionResources.ts` 且不再转出端口类型与绑定工厂；模块外只剩装配根与 legacy
  `services/task.ts` 取 `public/commands` 早有的两个类型；`public/queries` 收回失去模块外消费方的 `workgroupLaunchMode`。`services/` 60 → 57、
  `R1` 53 → 49、`R2` 0、`legacy-horizontal-files` 180 → 177、public surface 1494 → 1493，偏差 94、未被消费的 public 符号 322 不变，越界类计数
  不变。下一步：`R1` 大头（`task`、`systemAgentRun`、`commitPushRunner`、`runtimeSmoke`、`nodeRollback`），运行时驱动一族归 runtime-management。
- **2026-11-08 W9-D 第二十一步**（[RFC-474](../RFC-474-entry-adapter-bootstrap-assembly/proposal.md)）：五个入口适配器不再直取模块内部——
  `server.ts` 的两个 knowledge-evolution 路由挂载改经 KE `composition/routes.ts`（与其余模块同形）；`config get|set` 的文件存储、doctor 的报告与
  `migration-report` 的分析由 `bootstrap/commandBootstraps.ts` 组装、经 `main.ts` 注入（RFC-370 留下的 `cli/doctor.ts` 兼容转出删除）；首启示例的
  完成标记由 bootstrap 启动步骤组装后传入，code-capability 的示例参与方类型经 `public/types.ts` 取。`R1` 49 → 38、`R2` 0，21 项闸门计数不变，
  public surface 1493 → 1495（两个示例类型，都有消费方），偏差 94、未被消费的 public 符号 322 不变。下一步：`R1` 大头（`task`、`systemAgentRun`、
  `commitPushRunner`、`runtimeSmoke`、`nodeRollback`），运行时驱动一族归 runtime-management。
- **2026-11-09 W9-D 第二十二步**（[RFC-475](../RFC-475-commit-push-owner-split/proposal.md)）：自动 commit&push 按 owner 拆开——
  `services/commitPushRunner.ts` 的 git 一半（子仓递归、暂存与排除、diff 采集、本地提交、RFC-321 发布会话内的推送 / 修复 / 校验）迁为
  source-control application 用例，经 public `bindWorkspaceChangePublication` 交出（消息作者、写锁、日志都是闭合接口）；提交容器行与 RFC-328
  effect 记账迁为 task-execution `infrastructure/commitPushAttempt.ts`（engine 端口 `effects.runCommitPush` 的 act 现场），内置 commit agent 与
  提示词归 task-execution domain，推送失败分类与 numstat / 截断 / 兜底消息归 source-control domain，子仓列表的两个纯函数进 `util/git.ts`；两个
  `services/` 文件删除。task-execution 只经 source-control 的 public 合同发布，source-control 不取 task-execution。`services/` 57 → 55、
  `R1` 38 → 34、`R2` 0，`legacy-horizontal-files` 177 → 175、`legacy-service-implementations` 58 → 56，其余 19 项闸门计数不变，public surface
  1495 → 1505（新增 12、撤出 2），偏差 94、未被消费的 public 符号 322 不变。下一步：`R1` 大头（`task`、`systemAgentRun`、`runtime/index`、
  `runtimeSmoke`、`nodeRollback`），运行时驱动一族归 runtime-management。
- **2026-11-10 §4.7 task-execution 一族关闭**（[RFC-477](../RFC-477-rollback-limits-launch-preflight-owners/proposal.md)、
  [RFC-478](../RFC-478-task-service-retirement/proposal.md)，W9-D 第二十四、二十五步；其间第二十三步 RFC-476 迁入 `taskDelete` 与
  `reviewMutationCoordinator`）：该族九个文件里六个归位——`nodeRollback`、`limits`、`agentLaunch` 与 `services/task.ts` 按内容分层归
  task-execution（`task.ts` 拆进 domain / application / infrastructure / composition，延后仓库准备对 source-control 只经 consumer 自有的
  准备绑定），`execution/triggerPreflight`、`resourcePolicy` 按 DAG 归 resource-catalog；`systemAgentRun`、
  `execution/taskExecutionResourceDependencies`、`execution/workspaceBoundary` 改随运行时驱动一族。task-execution `public/operations`
  在模块外不再有 legacy 使用方，撤出 `mintNodeRun`、`setNodeRunStatus`、`setTaskStatus` 三个兼容写原子（S9 第 1 项点名的一部分），
  S9 与 S12 导入期单例一项的串行前置解除。`services/` 55 → 47、`R1` 34 → 18、`R2` 0、`legacy-service-implementations` 56 → 48，
  public surface 偏差 94 → 88、未被消费的 public 符号 322、跨 context 内部文件对 43 都不升。W4-E1 余下 `infrastructure/taskRouteLaunchOperations.ts`
  归 application（design §5.6），另立。下一步按 review §7 / §5：S11 治理补洞，再 S9（先 task-execution ↔ collaboration）。
- **2026-11-13 §4.7 运行时驱动一族关闭**（[RFC-487](../RFC-487-runtime-family-forbidden-consumers/proposal.md)、
  [RFC-488](../RFC-488-local-mcp-diagnostic-execution-port/proposal.md)、[RFC-489](../RFC-489-run-family-providers-bound-by-bootstrap/proposal.md)、
  [RFC-491](../RFC-491-te-runtime-family-decoupling/proposal.md)、[RFC-492](../RFC-492-runtime-driver-family-into-runtime-management/proposal.md)，
  运行时驱动一族第一至五步）：先把一族的使用方逐个换成 owner 的端口、装配与 public 查询（DAG 外四个 context、task-execution 的运行族
  与它的 16 处使用），一族指回 task-execution 的两个运行器分别迁为 task-execution 的本机系统代理运行与用例辅助；然后整族迁入
  runtime-management 的 `infrastructure/drivers/`，bootstrap 经 composition 取启动自检与托管注入判定，驱动租约兼容夹具移出生产（偏离
  本节 §4.7 表的两处见 RFC-491、RFC-492 design §6 第 4 条）。`services/` 47 → 6、`R1` 18 → 0、`legacy-service-implementations` 48 → 6、
  跨 context 内部文件对 43 → 21，public 类型偏差 57 → 56。`services/` 余 git 一族 3 个（W5）与 `codeRoundContract.ts`（W4-E8）、
  `digitalEmployeeAgentTemplates.ts`（W4-E9）、`demoSeed.ts`（bootstrap）。下一步按刷新后的后继顺序：S13、S10、S12。


2026-12-06 补充（[review-2026-12-06](./review-2026-12-06.md) F38、R26）：W9-D 收口还要写明目标树之外剩余目录的终态——`db/`（归 `platform/persistence` 或显式保留）、
`config/`（归 `platform/configuration`）、`cli/` 与顶层入口（`server.ts` 的挂载表、`main.ts`、`embed.ts`）——并纳入一个计数（扩 `legacy-horizontal-files` 或另立一项）。（结果：没有另立计数，由顶层恰好五个名字的名单代替，RFC-733、RFC-734；`legacy-horizontal-files` 随 RFC-735 删去。）

2026-12-22（[review-2026-12-22](./review-2026-12-22.md) F66、R56；存量与大小见其 §8 的 G1～G14）：W9-D 分两个 RFC；2026-12-23（RFC-733 设计门之后）把收口再分成结构与清理两半，共三个。

- **第一步 [RFC-733](../RFC-733-end-state-and-top-level-folders/proposal.md)**（Done，2026-12-23，见 §1.2）：先写终态设计（目标树之外的目录与入口、操作目录的 `compatibility` 声明、转出文件与闲置导出、守卫登记表的退役条件），同一个 RFC 里做机械的几处——`db/` 归 `platform/persistence`、
  `config/` 归 `platform/configuration`、无引用者的转出与不可达文件、任务状态的旧写入副本（12 个测试文件改对生产路径）、`tests/architecture/census.ts` 过期的 `topology` 放行，以及 W5 的余项（§4.3）。在 RFC-732 之后做，可少改一遍导入。
  终态的六条裁定在其 design §1，已写进 design §2、§3、§4、§12、§13.6。
- **第二步 [RFC-734](../RFC-734-entry-layer-and-task-rules/proposal.md)（结构，Done，见 §1.2）**：下表标它的几行，再加平台里的任务规则与余下的第二份实现（RFC-733 design §7），以及调研另找到的两处（第五个平台文件；不在 `inbound/http/` 里的路由，runtime-management、knowledge-evolution 与 intent 共五个文件）。
- **RFC-735（清理，Done，见 §1.2）**：下表标它的几行，再加什么也查不到的断言、被角色夹具藏住的 12 个文件、报告的 owner 表（同上）。
- **RFC-736（里面三层只往里取，Done，见 §1.2）**：RFC-735 的计数量出来的 23 处与应用层经平台转手的 8 处。
- **收口之前的独立对账**（[review-2026-12-23](./review-2026-12-23.md)）：§14 四行与层次矩阵的一条方向不成立，三处守卫只认得其中一种写法。两个后继：[RFC-737](../RFC-737-closing-review-gaps/proposal.md)（常驻作业都登记、装配只装配、没有替身、先后只看 `seq`、守卫的文字与范围一致；Done，2026-12-24，见 §1.2），
  [RFC-738](../RFC-738-skill-use-cases/proposal.md)（技能的用例迁出 `resource-catalog/infrastructure/legacy/`，目录删除；Done，2026-12-24，见 §1.2）。
- **第二次收口之前的独立对账**（[review-2026-12-24](./review-2026-12-24.md)）：RFC-737、RFC-738 的结论成立；`bootstrap/` 里 RFC-737 判为“程序本身”的部分仍有业务判断、查库与整套换库程序，另有余项没有归处、登记与守卫的几处出入。
  七条由 [RFC-739](../RFC-739-assembly-root-only-assembles/proposal.md)（装配根只装配；Done）全部承担。
- **收口**：AC-18 核对、code map 与 onboarding 文档（2026-12-23 已先写好：`docs/code-map.md`、`docs/architecture.md`，路径与行数由 `docs-code-map` 用例核对；收口时再对一遍）、完整端到端的证据。前置：§5 其余各行全部完成，含 W4-E5 第二步（2026-12-25 已完成）。
  **已完成（2026-12-25）**：AC-1～AC-14 逐条的证据、AC-18 的核对与证据弱的地方在[验收记录](./acceptance-ac1-ac14-2026-12-25.md)，没有参与实施的人复核过一遍（[review-2026-12-25](./review-2026-12-25.md)）；`docs/code-map.md` 补上换数据库格式的程序在 system-operations 里的入口。
  2026-12-24 补两项（[评估](./review-2026-12-24-extensibility.md) 发现 4、6，R62、R64；§8 的登记）：design §3.1 的虚线边与代码对齐（§9.1 第 1 项），依据是 §3.1 的表，不是新的波次；
  D10 里“跨进程协议类型化”一句，用户同日裁定移出本轮必选范围（§8 的登记），不再是收口的前置。前置里的“§5 其余各行”，评估的收口小修只算 §9.1 第 1 项。

  | 裁定（RFC-733 design §1） | 今天（实测，2026-12-23） | 判据 | 由谁 |
  | --- | --- | --- | --- |
  | 1.1 入口层：`server.ts` 的装配归 `bootstrap/`，按请求做的三处决定各归其主，`embed*` 归 `platform/embedded/` | 顶层 8 个名字；`cli/` 里自己开数据库的文件 2 个；`bootstrap/` 里看请求内容的 2 处 | 顶层名单 5；自己开数据库的 0；`bootstrap/` 里看请求内容的 0 | RFC-734，已做到 |
  | 1.2 操作目录：`compatibility` 改名 `route`，常驻 | 423 个；MCP 工具绑在其上的 75 个 | 名单冻结，只能少、不能换；“债”的字样与 `legacy-http.` 前缀 0 | RFC-734，已做到 |
  | 1.3 转出 | 位置之外整份是转出的文件 21；位置之外转出的名字 489 | 前者 0；后者进 `architecture/counts.json`，只减不增 | 前者 RFC-734，已做到；后者 RFC-735，已做到（359 → 118） |
  | 1.3 闲置导出 | 已死的 799；没人用的第二个名字 949 | 两项进 `counts.json`，归 0（13 个测试接缝列名保留） | RFC-735，已做到（995 → 0、868 → 0） |
  | 1.4 守卫的 `keep` | 513 行都没有 | 没有 `keep` 的行 0；退役条件已满足而还在的行 0；长期的结构守卫都有负对照 | RFC-735，已做到（398 行） |
  | 1.5 测试边界 | 伸进两个以上模块内部的测试文件 569 | 报告里的数，对账核对，不设上限；三个取用点改由夹具给出之后约 454 | RFC-735，已做到（450） |
  | 1.6 `*Entry.ts` | 11 个 | 形状守卫 | RFC-734，已做到 |

- `composition/` 的口径已就地合成一句：只允许构造与注入，由门计数（design §2，2026-12-22）。

### 4.7 W9-D 余项的成批方式（2026-11-09）

`services/` 在 HEAD `361945023` 余 55 个文件 / 1.22 万行。按 proposal D17 与 §0 第 8 条，余项按 owner 族成批，每族一个 RFC
（可含多步）：

| 族                                                                                                   | 文件数 | 归属                              | 备注                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------- | ------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 运行时驱动一族：`services/runtime/**`（35）、`execution/agentInjection.ts`、`driverLease.ts`、`runtimeSmoke.ts` | 38     | runtime-management infrastructure | 先把经 `services/` 取驱动的其他 context 换成 runtime-management 的端口或装配，再整族迁入。RFC-487（Done，`76fcd805a`）：memory、resource-catalog、source-control、system-operations 改经各自 owner 的端口与类型，只剩 resource-catalog 本机 MCP 诊断执行体的三条边。RFC-488（Done，`9ff1274b0`）：这三条边改经 resource-catalog 自有端口、由 task-execution 实现，DAG 外四个 context 对一族的 import 归零。RFC-489（Done，`3c9da0a0c`）：运行时管理装配归 runtime-management，运行族的提供者由 bootstrap 绑定，task-execution → runtime-management 的 18 个跨 context 内部文件对销账，task-execution 对一族的使用 17 → 16；其后是这 16 处使用与一族指回 task-execution 的两条边（`systemAgentRun.ts`、`runtimeSmoke.ts` 取 task-execution 的本机调用与 application，而 runtime-management 不反向依赖上层 context，design §3.1）。RFC-491（Done，`18189b794`）：task-execution 与一族互不 import——16 处使用改取 owner 的出处、runtime-management 的 `public/queries` 与 shared，启动清单读取与插件加载失败识别归 runtime-management、由 bootstrap 绑定；`systemAgentRun.ts` 迁为 task-execution 的本机系统代理运行（`infrastructure/local/nativeSystemAgentRun.ts`），只供用例的 `runtimeSmoke.ts` 迁入 `tests/helpers/`（两者不随一族进 runtime-management，偏离本表，见 RFC-491 design §6 第 4 条）；一族之外只剩 runtime-management 与 bootstrap 用它，下一步整族迁入。RFC-492（Done，`1e732c7cc`）：整族迁入 runtime-management 的 `infrastructure/drivers/`（36 + 2 个文件），资源策略束归 bootstrap，驱动租约兼容夹具移入 `tests/helpers/`（偏离本表，见 RFC-492 design §6 第 4 条）；本族关闭 |
| 任务启动与执行残余：`task.ts`、`agentLaunch.ts`、`systemAgentRun.ts`、`nodeRollback.ts`、`limits.ts` 与 `execution/` 下四个文件 | 9      | task-execution（W4-E1）           | 与 S9 共享 `task-execution/public/operations.ts`，串行。RFC-477（Done，`802a4033b`）：`nodeRollback`、`limits`、`agentLaunch` 归 task-execution，`execution/triggerPreflight`、`resourcePolicy` 按 DAG 归 resource-catalog；`task.ts` 另立 RFC-478；`systemAgentRun`、`execution/taskExecutionResourceDependencies`、`execution/workspaceBoundary` 依赖或主要服务于运行时驱动，随运行时驱动一族。RFC-478（Done，`0133385a8`）：`task.ts` 按内容分层归 task-execution，本族关闭（W4-E1 余下 `infrastructure/taskRouteLaunchOperations.ts` 归 application，另立）。RFC-486（Done，`b69dfabe8`）：该文件按内容分层归 application，W4-E1 收口 |
| git 一族：`gitSubmodule.ts`、`mergeAgent.ts`、`repoCredentials.ts`                                   | 3      | source-control（W5）              | 与 `util/git.ts` 迁入 source-control infrastructure 一并设计。RFC-585（`gitSubmodule.ts`，Done）、RFC-586（`mergeAgent.ts`，Done）与 RFC-593（`util/git.ts` 整份进 source-control 的 infrastructure，纯部分进 domain）已迁；`repoCredentials.ts` 属凭据一族，暂缓 |
| 其余                                                                                                 | 5      | 各自 owner                        | `taskDelete.ts` 与 `reviewMutationCoordinator.ts`（RFC-476 Done，`9184e1e5a`，已迁入 task-execution）、`codeRoundContract.ts`（W4-E8；RFC-594：唯一读者是 task-execution 的执行结果投影，节点 id 归 task-execution 的 domain、只有用例用的合成函数移到 `tests/helpers/`——偏离 W4-E8 标注，理由见其 design §0）、`digitalEmployeeAgentTemplates.ts` 与 `demoSeed.ts`（RFC-544 Done，`bbcc840e2`：模板按内容迁入 development-automation 的 domain / application——偏离原 W4-E9 标注，理由见其 design D2；演示种子迁入 bootstrap） |

2026-11-26 [RFC-617](../RFC-617-util-primitives-into-platform/proposal.md)（Done，`9f1b2535f` + `a18f85368`）：`util/` 的六个通用原语（`redact`、`safePath`、`fileTrust`、`win32Acl`、`gitHardening`、`gitRef`）原样归 platform，`legacy-horizontal-files` 53 → 47；`util/` 只剩 git 凭据助手（独立二进制入口）与它的租约、OIDC 响应助手。`auth/actor` 的去向是 identity-access 的 `AuthenticatedAuthoritySnapshot`（design §270），属权限传递语义，不按搬文件处理。

2026-11-26 [RFC-619](../RFC-619-util-emptied/proposal.md)（Done，`2b4eee088`）：`util/` 清空——git 凭据租约与单二进制凭据助手入口归 `platform/execution/local`，OIDC 回调失败页移到唯一读者 `routes/oidc-auth.ts` 旁边、随 OIDC 路由一族再迁；`legacy-horizontal-files` 47 → 45。legacy 横向目录余 `auth/`、`routes/`、`mcp/`、`ws/` 与 `services/repoCredentials.ts`，都与认证主体或凭据流相连，按 plan 只审功能地分族另立。

2026-11-26 [RFC-620](../RFC-620-secret-box-into-platform/proposal.md)（Done，`3fc01a40a`）：`auth/secretBox.ts` 拆成 `platform/contracts/secretBox.ts`（接口）与 `platform/crypto/secretBox.ts`（实现与密钥文件）；`legacy-horizontal-files` 45 → 44。`auth/` 里其余的中性原语与认证主体一族另立。

2026-11-26 [RFC-621](../RFC-621-system-identity-and-token-file/proposal.md)（Done，`72d97076b`）：`SYSTEM_USER_ID` 归 shared、守护进程令牌文件归 `platform/crypto`；`legacy-horizontal-files` 44 → 42。

迁入时按内容分层落位（proposal C10）：用例编排与规则判定进 application / domain，持久化与外部 effect 进 infrastructure；不再把
用例文件原样停放到 infrastructure，确需原样迁入的在该 RFC 的 design 里列明理由并呈用户确认。RFC-476（第二十三步）
按原方式收口（2026-11-09 Done，`9184e1e5a`；收口前对 C10～C13 的对账见其 design §7）。此后逐步记录写进各后继自己的三件套与 `STATE.md`；本文 §1.1 的 W9 行与 §4.6 只在一族关闭时记一行，不再逐步
追加。2026-12-04 起（§0 第 11 条）：每个后继收口时仍在 §1.2 追加一行，写明锁与覆盖范围。

## 5. 依赖顺序

**2026-12-25：下表的次序 1～7 都已完成**；“等用户”与“不归本线”各行不挡收口，现行的清单在 §9。

**当时的顺序（2026-12-22）**。下表只列当时剩余的工作；S20、提供方切换、W9-E、S21、W9-C2、W5 与 W4-E5（两步）已完成，见 §1.2。图保留完整依赖。次序决定排期，不能跳过原有前置或独立批准。

| 次序 | 责任与范围 | 交付与前置 |
| --- | --- | --- |
| 1 | 只改测试的收紧（review-2026-12-22 R49、R50、R52～R55） | **已提交（2026-12-22 两次：`5810e190e`，以及守卫共用一份语料的 R50 第二步；记录见表后）**。owner：RFC-294，直接提交、不立 RFC。夜间两条红（RFC-714 的 PostgreSQL 用例、RFC-711 的守卫）、RFC-710 / 711 负对照的内存、引用品牌与 workspace-insight 两个偏窄的守卫、`rfc712` / `rfc713` 的负对照、RFC-715 的两条用例、RFC-698 的运行期断言、RFC-653 的下限 |
| 2 | AC-16 / AC-17 的证据（R48） | **已完成（2026-12-23，`09288b54a`、`ff36f6e19`，CI 见表后）**：逐分句的对照见 [acceptance-ac16-ac17-2026-12-22.md](./acceptance-ac16-ac17-2026-12-22.md)，记录见表后。owner：RFC-294，直接提交、不立 RFC；含托管恢复按阶段的进程击杀与分组成员镜像回收的对拍 |
| 3 | W4-E8：code-capability 并入 development-automation（[RFC-732](../RFC-732-code-capability-merge/proposal.md)） | **已完成（2026-12-23，`0c6f5235f`、`379b46b64`、`526444634`）**，见 §1.2 |
| 4 | W9-D 第一步（[RFC-733](../RFC-733-end-state-and-top-level-folders/proposal.md)，§4.6） | **已完成（2026-12-23）**，见 §1.2 |
| 5 | W9-D 的结构一半（[RFC-734](../RFC-734-entry-layer-and-task-rules/proposal.md)，§4.6） | **已完成（2026-12-23）**，见 §1.2 |
| 6 | W9-D 的清理一半（[RFC-735](../RFC-735-unread-names-and-guard-register/proposal.md)，§4.6） | **已完成（2026-12-23）**，见 §1.2 |
| 6 之后 | 里面三层只往里取（[RFC-736](../RFC-736-inward-domain-and-public/proposal.md)）：层次矩阵（AC-1）只差的三行 | **已完成（2026-12-23）**，见 §1.2 |
| 6 之后 | 对账的发现 1～6、9、11、12（[RFC-737](../RFC-737-closing-review-gaps/proposal.md)） | **已完成（2026-12-24）**，见 §1.2 |
| 6 之后 | 对账的发现 7：技能的用例迁出 `infrastructure/legacy/`（[RFC-738](../RFC-738-skill-use-cases/proposal.md)） | **已完成（2026-12-24）**，见 §1.2 |
| 6 之后 | 第二次对账的七条：装配根只装配（[RFC-739](../RFC-739-assembly-root-only-assembles/proposal.md)） | Done，2026-12-25 |
| 6 之后 | 评估的收口小修（[2026-12-24 评估](./review-2026-12-24-extensibility.md)；清单在 §9.1） | owner：RFC-294。第 1 项（虚线边与代码对齐）只动测试常量、守卫与文档，直接提交，在第 7 项之前完成（2026-12-25 已完成）；第 8 项是文档。第 2～7 项改生产代码，并成一个小 RFC 做：[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/proposal.md)（用户 2026-12-24 同意立项，2026-12-25 确认它的 proposal §4 第 1～15 条与 design §0.3；**已完成（2026-12-25，`56b7d7de8`）**），不挡第 7 项。动装配根的排在 RFC-739 之后 |
| 7 | W9-D 收口（§4.6） | 以上各行与 W4-E5 第二步全部完成之后，含 AC-18。2026-12-24 补明：“评估的收口小修”一行只算 §9.1 第 1 项；“等用户”各行里，只有 RFC-731 与 D10 那一句（§8 的登记）挡这一项。用户同日答复之后：D10 那一句已移出，RFC-731 已确认、转 In Progress。2026-12-25：RFC-731、RFC-739 与 §9.1 第 1 项都已完成。**已完成（2026-12-25）**：证据在[验收记录](./acceptance-ac1-ac14-2026-12-25.md)，复核在 [review-2026-12-25](./review-2026-12-25.md) |
| 等用户 | [RFC-732](../RFC-732-code-capability-merge/proposal.md) §3 列出的五件产品事项：没有前端调用方的七个 `/api/code/*` 读端点、没有页面挂载的四个前端文件、指向不存在页面的四个修复链接、`repo_capability_config` 没有写者、仓库属于哪个代码平台的两份判断 | 各自接上、保留还是删除，由用户定；不挡任何一行。用户 2026-12-25 按建议定了（§9.3）：要改的归 [RFC-741](../RFC-741-code-matrix-retired-answer/proposal.md)，其余不动。2026-12-27 的结果（`1b910dff5`）：矩阵接口保留、每格改答 `retired`，其余六个读接口原样保留；四个前端文件删除；修复链接去掉；`repo_capability_config` 只读，不加写者；两份平台判断只剩 integration 的一份 |
| 6 之后 | W4-E5 第二步：持久、可取消的叙述记录（[RFC-731](../RFC-731-change-narrative-record/proposal.md)） | **已完成（2026-12-25，`2c4a96ca8`、`1021757e7`）**，见 §1.2。它在 `bootstrap/` 里加了一个启动步骤与一张表的登记；RFC-739 后落地，相交的几处由它对着调和 |
| 等用户 | 评估提出的五件事（§9.3）：旧 Mission 链的排干截止与退役；三项延后的能力排不排期；前端与接口合同要不要立目标架构；改库要不要立“一个版本多处改动”；D10 的“跨进程协议类型化”一句是收口之前做还是移出本轮必选范围 | 2026-12-24 用户答复「都按你的建议做」，各件的结果见 §9.3：第五件移出本轮必选范围，不再挡第 7 项；仍要用户动手的只有第一件（看过生产库再定截止日）。前四件不挡任何一行 |
| 不归本线 | 发布升级夜跑在 Windows 上恒为浅克隆（RFC-705 的 `69b8b871a`） | 已修复，夜跑已验证（51837220055，负对照 51849200773；2026-12-25，用户指定本会话来改；记录在 `docs/audit-backlog.md` 的“发布升级夜间”一条）。分片 2/4 的估算与并发上限不必再动：R50 第二步之后，两个语料单元合计峰值由 14～16 GB 降到 7～8 GB（见表后） |

第 1 项的记录（2026-12-22）：

- **RFC-714 的夜间红**：记录窗口里的语句按发起它的工作归属（`tests/helpers/ownStatements.ts`，记录器收一个派发时判定的过滤器），断言仍是“扫描 0 写”，不为引擎的表开例外；唤醒使命的那次扫描必须有写，作正对照。
  PostgreSQL 半边每条语句加 4 毫秒延迟：旧用例失败、新用例通过；扫描改成去推进在途 attempt 且不计数时，两个引擎都报出它写的表。
- **RFC-710 / 711 的守卫**：逐文件的判断按语法树缓存（`census.ts` 的 `scanOncePerUnit`），负对照只重走改动过的文件；整份语料的单例普查只在真实语料上跑一次，另用小语料作它的负对照。RFC-711 最慢的负对照本机 9.7 秒 → 0.2 秒。
  它修好的是时间；分片 2/4 的内存见下一条。
- **R50 第二步：守卫共用一份语料**（`5810e190e` 的主 CI run 51242739068 里，分片 2/4 跑满 15 分钟时限、没有日志，由此查清）。F60 与第一步当时的数字是在 64 GB 的本机上量的：JavaScriptCore 按机器内存决定多久回收一次，不能代表 16 GB 的 runner。
  让它按 16 GB 行事再量（`BUN_JSC_forceRAMSize=16766000000`；种子 63322 即失败那次 run 的，另加 63302 / 63292），第一步前后两个单元的峰值平均 7.8 → 7.5 GB，在误差之内。真正的来源是：
  38 个守卫各在模块级留一份“全部源码、用例与 e2e 的全文”（每份约 145 MB，到进程结束才放；分片 2/4 的两个单元里有 21 个）；同一个文件按各守卫的路径写法重复解析（两个单元各多 3,000 / 6,900 棵树）；全部用例的语法树（1.1 GB）只被两三个扫描器各用一次却一直留着。
  改法都在 `census.ts`：`repositoryText` 给出共用的全文；`sourceUnit` 不论路径写法都用仓库文件那一棵树，改动过的副本不留；用例文件的树要时才解析、不占着；扫全部用例的守卫先按文本筛。新守卫 `rfc294-guard-corpus-sharing` 锁住这几点，并拦下新的私有全文表。
  复量：含 RFC-710 的单元 7.3 / 7.5 / 8.8 GB → 3.4 / 3.6 / 4.4 GB，含 RFC-711 的单元 7.5 / 7.0 / 7.0 GB → 3.5 / 3.4 / 3.9 GB，CPU 时间少 8%～10%。
- **两个偏窄的守卫**：引用品牌与 workspace-insight 的改法见各自守卫的文件头与 RFC-726、730 的 design；review 的七种写法（B1～B5、N1、N2）各自被抓。R52 的写法落实时再细分一步：说位置的名字（`path`、`dir`、`root` 等）逐个成员列出相对于什么（71 个），其余按名字入词表（180 个）——
  只按名字收 `path`、`root` 会让 B1 那样的改名通过。
- **`rfc712`、`rfc713`** 的两类判断抽成函数并喂伪造源码；**RFC-715** 见其 design §9 的补记；**RFC-698** 见 §3 S20；**RFC-653** 的下限 651 → 654。
- **夜间核实**（2026-12-23，全量夜跑 51283027703，`ff36f6e19`）：RFC-714 的用例两个引擎都过（此前三晚连续失败的就是它），RFC-711 最慢的负对照 0.09 秒；16 个分片过 15 个，唯一失败是已登记的 `rfc398-rfc349-finalize` 的 CLI 挂起。macOS 夜跑（RFC-711 的另一半证据）待补：2026-12-23 的 51317964585 与 51322148384 都没分到机器。
- **夜间核实**（2026-12-24）：全量夜跑 51542052860（`542705828`，第一次含 RFC-732～736）全部通过。macOS 夜跑 51572742725（`e90494a38`，含到 RFC-736）六格里三格等到机器：两格通过，一格唯一的红是 `rfc656` 的旧备份恢复超过 15 秒上限，与这些 RFC 无关，`fc2c535fc` 已改成每个版本一条；另三格没分到机器，RFC-711 的边界守卫就在其中，它的 macOS 证据仍待补。跨系统端到端夜跑 51578390128：跑到的格子全部通过，macOS 四格里三格没分到机器。
- **夜间核实**（2026-12-25）：全量夜跑 51754894699（`1021757e7`，第一次含 RFC-731、737、738）18 个作业过 17 个，唯一的红是 `rfc370-restart-continues-workgroups` 的用例时序，`2d11e99f6` 已修。端到端全量夜跑 51754381193（同一提交）与 51789504006（`2d11e99f6`）全部通过，跨系统端到端夜跑 51779425620（`dadbb5e7a`）全部通过。
  macOS 夜跑 51776997252（`dadbb5e7a`）六格里三格等到机器，都通过；RFC-711 的边界守卫在分片 2 里，九条都过，整份语料 3.2 秒，最慢的负对照 1.3 秒——它的 macOS 证据到此补齐。分片 3 没分到机器，`rfc656` 改过之后的用例在 macOS 上还没跑到；分片 5、6 两晚都没分到。
- **夜间核实**（2026-12-25，收口的代码 `bea8fd8be`；`5db8247e9` 只比它多文档）：后端全量夜跑 51803435651 的 18 个作业过 17 个，唯一的红是 `rfc602-code-history-index-upgrade` 的一例升级到了它自己的 60 秒上限（60.3 秒；此前没有红的八次是 38～58 秒，另两次也红在它身上；本机上改动前后的 CPU 时间一样），证据记在 `docs/audit-backlog.md`。
  端到端全量夜跑 51804232460：1,198 条里 1,132 条一次通过，1 条重试后通过（2026-12-18 已登记的焦点断言），65 条按设计不在这里跑。发布升级夜跑 51803102893：Linux 上 82 个版本 219 组升级全过，macOS 上抽的 8 个版本 16 组全过，Windows 照旧因浅克隆有 6 组没能开始（原因已由 `c0443c3c0` 修掉，之后的 51837220055 上 16 组全过）。前四笔上库之后又派了一次 51837220055（`ed137ac90`）：macOS 与 Windows 各 16 组全过；Linux 上 218 组过、1 组红（`v0.16.3 sqlite-no-sidecar`），是验证脚本自己的先后问题，与升级无关，`a8372f66f` 改掉。最后一笔上再派一次 51859868993：Linux 219 组、Windows 16 组全过，macOS 没有分到机器。
  macOS 后端夜跑 51805554006（`5db8247e9`）六个分片全部通过：30,037 条，没有失败；其中四片第一次没分到机器，在同一个提交上重新排队后跑完。`rfc656` 拆开之后的用例第一次在 macOS 上跑过，最慢的一条 3.9 秒（上限 15 秒）；RFC-711 的两份守卫也在其中。WebKit 夜跑 51800852594 的 macOS 构建没分到机器，用例一条没跑，与 12-17、12-18、12-24 三次同样。跨系统端到端夜跑 51812067986（`5db8247e9`）：Windows 上 494 条一次通过、65 条按设计不在那里跑；macOS 三次都没跑成，第一次是构建、后两次是四个分片没分到机器。WebKit 同一天又手动派了一次（51812072266），macOS 构建同样三次没有机器。
  前四笔小改动上库之后（`ed137ac90`）又各派了一次：WebKit 51833116559 八格最后都过了，两个系统各 1,198 条，Linux 5 条、macOS 4 条第二次才通过；macOS 有一格第一次红过（用例读得太早，`a8372f66f` 改掉），重跑后通过；跨系统端到端 51833122562 在 Windows 上 493 条一次通过、1 条第二次才通过，macOS 上 500 条一次通过、65 条不跑，四格里有三格重新排队之后才分到机器。macOS 的格子大多要重新排队才分到机器。第二次才过的用例逐条查了首次失败的原文，记在 `docs/audit-backlog.md`。
- **PostgreSQL 证据**（2026-12-25）：`5eef7b022` 上的 51816471096 红在一条判据，搬库途中主循环停了 2.08 秒（上限 2 秒）；原因是第一次查目录读了全部历史版本，`44508e9a4` 修掉。上库之后再派的一次（run 51833110582，`ed137ac90`）五格全过：搬 1,768,501 行时主循环最长停 0.11 秒、查进度最长 0.12 秒，没有错误；真库整搬的那条用例第一次在 CI 上跑，通过；macOS 那格第一次没分到机器，重新排队后通过。
- **顺带修了 RFC-712 的一条负对照**（`rfc712-real-provider-switch`，迁移层）：放行时机由“源已冻结”改为“源快照已取”，并让在途工具成为唯一的写者。此前机器忙时写可能赶在快照之前、照常被复制，对照什么也没证明
  （本机 9 次里 4 次因此失败，改动前后的代码都出现）。

第 2 项的记录（2026-12-22）：

- **对照**：每个分句都有用例，两个引擎都过，没有找到与约定不符的生产行为。原来没有用例的分句由新用例补上：六个新文件（`rfc294-write-conflict-exhaustion`、`rfc294-review-decision-replay`、`rfc294-review-decision-unknown-commit`、
  `rfc294-delivery-across-restart`、`rfc294-workspace-prune-takeover`、`rfc294-hosted-restore-kill-matrix.integration`）与三处补充（`rfc725-source-control-operations-parity`、`rfc723-restore-operation-request`、e2e 的重启用例在重启之后用同一个键重发决定）。
- **顺带修了四处“失败不留真正的原因”**（先于用例单独提交；都是诊断，业务结果不变）：PostgreSQL 上失败的查询，死信、恢复日志与失败的备份只记下语句；取消任务的失败日志写成 `errorCode=Error`；失败的投递不说是哪个实例；
  SQLite 自己回滚了事务之后（例如库写满）再发 `ROLLBACK`，原因被换成“no transaction is active”——业务事务与升级的几处手写事务都是。业务事务那一处还收掉没提交成的 `COMMIT` 留下的事务。
- **仍弱的地方**列在该文 §9，不当作已覆盖。
- **CI**：run 51273324941（`ff36f6e19`，`mode=full`）里后端各作业全绿，新用例在两个引擎上都跑过（核心四个分片、PostgreSQL 作业、迁移分档含托管恢复的击杀矩阵）；分片 2/4 单个单元的峰值 3.1 GB。唯一没跑成的是 macOS 端到端：两次都没有分到机器
  （0 步，注记写明 GitHub 的 macOS arm64 容量不足），与提交无关；后继 `480c359b7`（run 51285020055）的同名作业两次也没分到 runner，仍待后继补上。AC-16、AC-17 据此在 §8 核销。
- **核销之后又查出并修掉的一处**（2026-12-23，`97d2f48ed`，RFC-733 的调研顺带发现）：节点重试与工作流同步都以一次恢复收尾，而恢复才问工作区还在不在。于是对已完成、工作区已回收 / 正在回收 / 目录已消失的任务，用户拿到 410 / 409 时任务已经变了——
  重试留下 `interrupted` 与一条假尝试（被点的行带存量基线时是 `failed`），同步还把新定义写了进去。改为先问同一道门（`assertResumableWorkspace`，错误码不变），拒绝时任务原样不动；用例在 `rfc359-w10-resume-admission-parity` 与 `rfc109-sync-task-workflow`，两个引擎。

<details>
<summary>完整依赖图与历次排期依据</summary>

2026-12-13～12-20 的排期表（P1、P2 各项均已完成，2026-12-22 对账移入此处）：

| 优先级 | 责任与范围 | 交付次序 |
| --- | --- | --- |
| P1（已完成） | S20 收口 | 2026-12-16 完成：RFC-711 Done（`b86b5040`），R40 的普查口径入库（`43616370`）；S15 已于同日对账记 Done（恢复与维护一族为效应恢复协议，R39） |
| P1（已完成） | 提供方切换覆盖应答之后仍写库的工作（review-2026-12-16 F52、R43） | owner：system-operations 的提供方切换一族（RFC-349 线）的新后继。范围：HTTP 应答之后仍在跑、会写库的工作——流式 MCP 工具、webhook 派生、澄清追问生成、源上的 intent 轮次；先盘点，再逐项定排空、取消或交接。证据见 `docs/audit-backlog.md` 的切换丢写一条。它关闭前 AC-15 不整体核销（D24）。2026-12-16：第一批 RFC-712 Done（`da651cdf`：工作准入、MCP、webhook 暂存与有序重放、通知、任务执行的节点结算与收尾）；第二批 RFC-713 Done（`6a8901e2`：请求发起的长工作进准入、有界暂停与恢复、失败细节可见）；2026-12-17 第三批 RFC-714 Done（`6a193de4`：使命的中止与持久唤醒、切换后即时回滚、SQLite `query_only` 防线）——P1 完成，D24 对 AC-15 的阻断解除 |
| P1 | 事务重放、投递与外部动作恢复 | 先按 §7 复用 S16 / RFC-653、W3、S7 与任务执行已有证据，缺口由相应 owner 的后继补齐。W9-E 优先设计，生产切换避开发版窗口，托管部分与 RFC-370 对齐。2026-12-17：W9-E 第一批 RFC-715 Done（`7b233fff`：恢复成为持久、可续、互斥的操作）；2026-12-18 第二批 RFC-716 Done（`72e668f6`：备份成为可验证、原子发布、带回执的操作）；同日第三批 RFC-717 Done（`70348108`：归档成员归各 owner 参与方）、第四批 RFC-718 Done（`1a840ada5`：托管备份与恢复对齐）——W9-E 完成 |
| P2 | W9-C2、S21、W5、W4-E5 / E8 | W9-C2 与 S21 避开共同入站文件。W5 与 E5 一起切换快照合同，E8 收编兼容岛。复杂用例随对应后继评估，不按文件另起搬迁波次。2026-12-18：S21 完成（RFC-719、RFC-720）；W9-C2 完成（RFC-721～723）；W5 第一步 RFC-724、第二步上 RFC-725 Done |
| 收口 | W9-D | 前置全部通过再核销，含顶层目录去向、计数、兼容入口、code map、测试边界裁决和守卫退役证据 |

```mermaid
flowchart TB
  S1["S1 NodeRun seq"] --> W7R["W7 余项"]
  S2A["S2a 生命周期程序"] --> S2B["S2b 工厂图"] --> S2C["S2c 部署 profile"]
  S2A --> S7["S7 AtomicApply"]
  S2B --> S5["S5 context DAG"]
  S2B --> S6["S6 执行机制归位"]
  S1 -. "共享 nodeRunMint / freshness，串行" .- S6
  S3["S3 死代码清扫"]
  S4["S4 治理简化"]
  S8["S8 util/git 叶子化"] --> W5R["W5 余项"]
  S5 --> W4R["W4 余项（E1/E5/E8/E9/E10）"]
  S6 --> W7R
  W7R -. "可选" .-> W8["W8 fanout 内链"]
  S2C --> W9E["W9-E 物理恢复"]
  W4R --> W9D["W9-D facade 清仓"]
  W5R --> W9D
  S7 --> W9D
  W7R --> W9D
  W9C["W9-C 错误与观测"] --> W9D
  W9E --> W9D
  S9["S9 public 合同收敛"]
  S10["S10 composition 全模块只装配"]
  S11["S11 治理补洞"]
  S12["S12 装配余项"]
  S13["S13 纯逻辑归位"]
  W4R -. "E1 与 S9 共享 public/operations，串行" .- S9
  W4R --> S12
  S11 --> S9
  S9 -. "共享 review.ts，串行" .- S13
  S10 -. "共享模块 composition 文件，串行" .- S12
  S14["S14 认证 / 凭据 / 能力一族"]
  S15["S15 存量用例归位"]
  S16["S16 事务内外发事件的门"]
  S17["S17 跨 context 表访问清偿"]
  S9 --> S14
  S12 --> S14
  S14 --> W9C
  S14 --> W9D
  W9C --> S15
  S14 --> S15
  S15 --> W9D
  S16 -. "可与任何后继并行" .- W9D
  S14 --> S17
  S17 --> W9D
  S18["S18 platform 去业务词汇"]
  S19["S19 治理补洞第二轮"]
  W9C --> S18
  S18 --> W9D
  S19 -. "可与任何后继并行" .- W9D
  S20["S20 模块级服务状态"]
  S21["S21 platform 去业务词汇第二轮"]
  W9C2["W9-C2 错误与观测余项"]
  S17B13["S17 第十三批"]
  S18 --> S20
  S18 --> S21
  W9C --> W9C2
  S15 -. "逐文件避让" .- S20
  S17B13 --> S17
  S20 --> W9D
  S21 --> W9D
  W9C2 --> W9D
  EV["AC-16 / AC-17 证据"]
  D1["W9-D 第一步 RFC-733"]
  W4R --> D1
  D1 --> W9D
  EV --> W9D
```

S3、S4、S8 互不依赖，可与其他后继并行，但各自避让正在被改动的文件。S1 与 S2 都受 RFC-370 在制品的文件面约束（§6）。

2026-11-09 补充：图中指向 W9-D 的边表示它最终收口（`services/` 清零、code map 更新）的前置；逐族搬迁已先于 W9-C / W9-E
推进，不受这些边约束。S9～S13 之间与对外的顺序约束：S11 先提供未消费符号的计数（或由 S9 的第一个 RFC 自带）；W4-E1 与 S9
共享 `task-execution/public/operations.ts`，串行；S9 与 S13 共享 `collaboration/infrastructure/review.ts`，串行；S10 与 S12
共享模块 composition 文件，串行；S12 的导入期单例一项在 W4-E1 之后。其余可并行。

2026-12-04 补充（[review-2026-12-04](./review-2026-12-04.md) §8）：
- 顺序：S14 →（S16 并行）→ W9-C → W5 余项、W4-E5、W4-E8 → S15 与 S17 → W9-E → W9-D 收口。
- S14 先于 W9-C，因为 `routes/` 的错误映射在 S14 之后才稳定；S15 排在两者之后，迁动的代码直接用上新的错误合同。
- W9-E 动备份 / 恢复的数据路径，避开发版窗口。

2026-12-06 补充（[review-2026-12-06](./review-2026-12-06.md) §8、R23）：
- 顺序：RFC-660（S17 第 7 批）→ W9-C →（S17 第 8～11 批穿插）→ S18 → S15 与 S17 第 12 批、收门 → W5 余项、W4-E5、W4-E8 → W9-E → W9-D 收口；S19 可与任何后继并行。
- 理由：W9-C 在 S15、S18 与 W9-D 的关键路径上，S17 余下各批与它的文件面基本不交；S14 之后跳过 W9-C 直接做 S17 当时没有写理由（F34），此处订正。

2026-12-09 补充（[review-2026-12-09](./review-2026-12-09.md) §8，R27～R34）：
- 顺序：本次对账的记账 → S15 余下批次（评审、提问、澄清含 `autoDispatch`、任务路由操作含 `doc_versions` 与 `taskSplit.ts`），S17 第十三批并行 → S20（每族一个 RFC，
  在各自涉及的 S15 批次之后或逐文件避让）→ W9-C2、S21 → W5 余项、W4-E5、W4-E8 物理并入 → W9-E → W9-D 收口。
- 理由：S15 在 S17 关闭与 W9-D 的关键路径上，清单内的文件还在被别的后继加长（F45）；S17 第十三批的文件面（integration ↔ development-automation）与 S15 不交；S20 与 S15 同模块；
  W9-C2 动入站与命令，与 S15 的任务路由批协调。

</details>

## 6. 并发与冲突矩阵

| 高冲突面                                                                                             | 必须串行的后继                                 | 备注                                           |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------- |
| 装配根（`main.ts`、`bootstrap/`；原 `server.ts`、`cli/start.ts`、`cli/postgresqlDaemonApplication.ts` 已拆分或删除） | RFC-370 在制品 → S2 → S5 / S6 中涉及装配的部分 | RFC-370 当前大量改动这些文件                   |
| 迁移目录与各 context 的 schema 贡献（原 `db/schema.ts` 已拆分删除）                                    | RFC-370 在制迁移 → S1 → W7 余项                | 迁移编号单 owner 分配                          |
| `nodeRunMint` / freshness / supersession                                                             | S1 ↔ S6                                        | 同一批只允许一个                               |
| `tests/architecture/*` 与报告脚本                                                                    | S4 与修改同一守卫的批次                        | 按路径避让；RFC-376 后无 census / 投影发布冲突 |
| `scheduler` / `task` / `nodeMechanics` / `wrapperMechanics`                                          | S6 内部逐 kind 串行                            | —                                              |
| intent apply / 资源包 apply / 资源 participant                                                       | S7 独占                                        | —                                              |
| `util/git` / `services/git*`                                                                         | S8 独占                                        | —                                              |
| `design/plan.md` 索引与 `STATE.md`                                                                   | 每次收尾单 owner                               | 只追加本批条目，保留他人内容                   |
| `modules/task-execution/public/*` 与 collaboration 的人工门读写                                      | W4-E1 ↔ S9                                     | `public/operations.ts` 同批只允许一个          |
| `modules/collaboration/infrastructure/review.ts`                                                     | S9 ↔ S13                                       | 同批只允许一个                                 |
| 各模块 `composition/`（development-automation、source-control、integration 等）                      | S10 ↔ S12；S10 内部逐模块串行                  | 与 RFC-370 余项的 `taskImage*` 文件逐个避让    |
| `architecture/counts.json`                                                                           | S11 与同批改数的后继                           | 多个后继下降同一计数时会改同一行，以较小值为准 |
| `auth/`、`routes/`、`ws/`、`mcp/` 与 `services/repoCredentials.ts`（2026-12-04）                       | S14 内部逐族串行；S14 → W9-C                   | 入站适配器的错误映射在 S14 之后才交给 W9-C     |
| `platform/errors/*` 与全部入站适配器的错误映射（2026-12-04）                                         | W9-C 独占                                      | 横跨约 160 个构造点，单批串行                  |
| collaboration 与 task-execution 的 infrastructure 用例文件（2026-12-04）                             | S15 内部逐文件串行；在 S14、W9-C 之后          | 与这两个模块的功能 RFC 逐文件避让              |
| `tests/fixtures/rfc395-*-table-ownership-debt.json`（2026-12-04）                                    | S14、S15、S17 与同批减条目的后继               | 精确账本只减不增，同一文件同批只允许一个后继改 |
| S15 清单内的 infrastructure 文件与 S20 的 `clarifyFollowupActivity.ts`、`reviewMutationQueue.ts`、`taskDriverLifecycle.ts`、`local/scriptDepsEnv.ts`（2026-12-09） | S15 ↔ S20 逐文件串行 | 新编排不再加进 S15 清单内的 infrastructure 文件（review-2026-12-09 R33）。2026-12-16：S15 已迁完；RFC-711 Done（`b86b5040`）后 S20 一侧也已迁完，本行解除 |
| `architecture/module-singleton-exceptions.json` 与 `tests/architecture/rfc546-module-singleton-exceptions.test.ts`（2026-12-16） | S20 各族与改普查口径的提交逐个串行 | 每族都改账本与 `rfc546` 的上限、族与开放后继。S20 已完成（`pending` 为空）；今后改普查口径的提交仍与改账本的后继逐个串行 |
| 部署选择的键与 `hostState`（`DEPLOYMENT_SELECTION_KEYS`、`rfc394`、`rfc431`、分区助手；2026-12-16） | 改部署配置或宿主状态组的后继逐个串行 | RFC-709 / 710 / 711 都动过；新成员只进两种部署都必填的状态 |
| `tests/architecture/*`、S15 / S20 守卫、单例与表归属账本 ↔ CI 提速 RFC（RFC-690 一线；2026-12-16） | CI 提速 RFC 与改同一守卫的 RFC-294 后继逐个串行 | CI 提速 RFC 改写 RFC-294 守卫时，在其设计里列出被改的守卫并复跑它们的负对照（review-2026-12-16 F55、R45） |
| integration 的开发适配器存储与 development-automation 的定义表（2026-12-09） | S17 第十三批（RFC-680 Done） | 改账本与快照时与同批改账本的 S15 批次避让 |
| `platform/operations/*`、`platform/websocket/*` 与兼容操作 id（2026-12-09） | S21 | 与 W9-C2 的入站请求 id 逐文件避让。2026-12-18：S21 完成（RFC-719、RFC-720），本行解除 |
| `modules/code-capability/**` 与它在 development-automation 的去处（2026-12-22） | RFC-732 独占 | 57 个文件改名；development-automation 的在制功能改动逐文件避让 |
| `db/client.ts`、`config/index.ts` 的导入（生产 50 个、测试 323 个引用者；2026-12-22） | RFC-733 独占 | 在 RFC-732 之后，可少改一遍导入。2026-12-23：RFC-733 已落地，本行解除 |
| `tests/architecture/rfc726-workspace-ref-brand-boundary.test.ts`（2026-12-22） | 改它的后继逐个串行 | RFC-726～729 连续改过；§5 第 1 项与 RFC-733 还要改 |

发现同文件并发在制改动时停止该切片，在当前会话说明，不 stash / reset / checkout 他人改动，也不向其他 session 发消息。

## 7. 验证栈

按风险逐级选择，不以 LOC 或文件数下降作为完成证据；GitHub Actions 是唯一强制门禁，本地 `gate:local` 只作诊断入口：

1. 受影响范围的纯函数 / oracle 测试；
2. 受影响 context 的完整测试；
3. 架构结构门与依赖扫描；
4. 涉及启动 / 装配 / 生命周期时：二进制构建 + 启动 / 关停 / 恢复集成；
5. 持久化变动：真实 SQLite / PostgreSQL 同一行为套件，迁移时两库 fresh / upgrade，并按平台能力覆盖；
6. 涉及用户流程：真实 E2E；
7. 独立实现门（只审功能）；
8. 精确提交 / push 后按 exact SHA 等 CI 终态，祖先或后继的绿不代替当前 SHA。

文档-only 批次不跑产品测试，但核对链接、RFC 索引、机器解析块（design §3.1 / §3.4）与暂存范围。

### 7.1 运行时验收场景（2026-12-13）

以下是整体验收所需的行为证据。按场景指向后继的测试、基线提交、provider / profile、故障注入点、实际断言与 CI 结果。
已有证据覆盖同一合同且适用内容未变时复用，缺失或仅有结构锁的项标待验。后继只补自己触及的缺口。

| 场景与责任方 | 对照或注入点 | 必须观察到的结果 |
| --- | --- | --- |
| 同范围共享与隔离（AC-15，S20） | 同一应用两入口、同宿主两应用、独立宿主使用相同业务 id | 应共享的调用命中同一状态。应用间追问、并发额度与取消互不影响。切库前发起的有效登录在同宿主能进入授权码交换，交换失败后再回调也已失效。其他宿主不能消费 |
| 交接与停止（AC-15，S20 / S2） | 部分启动失败、切换前失败、接管后旧代关闭失败、重复停止 | 已创建资源按归属释放。切换前可尝试恢复源，接管后旧代关闭失败只重试清理，不能出现第二个写者。排空或继续至结束的工作可追踪 |
| 切库后失败（AC-15，system-operations / RFC-349） | 在 `switched` 之后模拟目标就绪或开放写入失败，分别覆盖目标未写、已写与无法判明 | 仅原子退役未写入的目标代次后可恢复源指针和写入。已写时保留目标并标记须反向迁移，未知时不得擅自回源 |
| 物理资源（AC-15，S20 / W5） | 两实例指向同一目标与两个独立目标，模拟租约接管 | 同一目标的冲突动作不能同时获准，独立目标不串状态，过期持有者不能落最终戳 |
| 回滚与重放（AC-16，S16 / S15） | 人工门清扫或评审决定写入后回滚再成功、持续失败至耗尽、嵌套成功后外层回滚 | 对照一次成功，行、计数、列表、事件和回执一致。全失败无已提交结果、无排队通知。内层不能提前公布。重放时依赖的版本变化须重判 |
| 提交结果未知（AC-16，S15 评审决定） | 提交成功但响应丢失，使用同一幂等键和相同决定重试。另模拟暂时查不到提交结果 | 从已提交记录恢复原决定回执，只有一份决定和业务效果。仍无法判明时不宣称成功或已回滚，不盲目重写 |
| 提交后中断（AC-17，W3 / S7） | 提交后唤醒前退出，消费生效后确认前退出，重启再投递 | 临时提示可丢但状态可重读，到期且符合条件的持久投递可重领。按消费者去重，核对实际业务结果与投递结算各自一致 |
| 死信与恢复（AC-17，W3） | 消费失败耗尽、重启、并发显式重试同一死信 | 失败可见，重启不自动恢复，后续同序列投递不越过死信。重试只有一个请求成功，前序接受后才继续，不重复业务效果 |
| 外部动作（AC-17，S7 / W5） | 资源应用或工作区清理在意图提交前后、动作生效后、结果写回后中断，包含结果不可判定与失权 | 对拍 design §4.3.3 各分支。能补记的动作不重复执行，未知且非幂等的动作保留恢复依据并报告，不误报成功 |
| 物理恢复与诊断（AC-17，W9-E / W9-C2） | checkpoint、stage、replace、verify 分别中断，覆盖成功、失败、重启与接管 | 按 provider 能力核对恢复代次、可用数据与失败回退。未验证完成不能报恢复成功。由命令或作业追至失败阶段、实例、代次、动作和投递，区分重试与重复投递 |

2026-12-16 对账（F52、R43）：S20 第一～六族的对象都在内存里，没有一族对“交接与停止”举证；RFC-711 的驱动心跳表补“后台停止时计时器全部停下”的证据（已补：`rfc711-task-execution-runtime-two-applications` 里 B 的后台终态停止停掉它端口持有的全部心跳——含一个从未释放的驱动——A 的照旧，两个引擎；端口的 `stop` 只在排空之后，由守卫 ④ 锁定）。“切库后失败”与
“应答之后仍写库的工作”（切换丢写）由 §5 的 P1 新后继承接（§0 第 13 条），它关闭前 AC-15 不整体核销。第一批 RFC-712（`da651cdf`）已收 MCP、webhook、通知、节点结算与收尾：冻结之后源库 0 写（两个引擎），真实的两库切换到达 `accepting-writes`；第二批 RFC-713（`6a8901e2`）已收请求发起的长工作：冻结之后源库 0 写（两个引擎），暂停有界、超时可重试并点名句柄，失败细节存下并显示；第三批 RFC-714（`6a193de4`）已收使命与终态观察（冻结之后源库 0 写，两个引擎；被打断的使命重开之后恰好推进一次）、切库后失败三格（真实守护进程：目标未写时割接即回滚与空闲后回滚都退回源，已写时 409 并保留目标，重启之后 409 `restart-required`、不回源）与 SQLite 防线。切换丢写关闭，D24 对 AC-15 的阻断解除；AC-15 四行的证据：同范围共享与隔离、物理资源见 S20 七族的 design §8（物理资源一行 W5 的部分随 W5），交接与停止见 RFC-711 与 RFC-712～714，切库后失败见 RFC-714 design §9。

2026-12-22 对账（F58、R48）：上表十行里，AC-15 四行与“物理恢复与诊断”的恢复一半有对照。其余由 RFC-294 以只加用例的提交补齐（§5 第 2 项），“场景 → 用例 → 基线提交 → 引擎 / 部署 → 注入点 → 断言”写进本节：

- AC-16 的“回滚与重放”“提交结果未知”，AC-17 的“提交后中断”“死信与恢复”“外部动作”：证据多半已有（review F58 列出 25 个文件、268 例，两个引擎全过），先对照、再补没有找到用例的四个分句——业务入口上重试耗尽时没有结果也没有通知；
  重放时依赖的版本变化须重判，与评审决定注入一次冲突后成功；暂时查不到提交结果时不宣称成功；死信在进程重启之后不自动恢复；
- “物理资源”的 W5 部分：RFC-724 的对拍与 RFC-359 W7 的 T4～T6，另补分组成员镜像回收的对拍（§4.3）；
- “物理恢复与诊断”的备份、托管与请求 id 部分：RFC-716、718、723 各写一句结论；托管恢复补按阶段的进程击杀。

2026-12-22 补齐：逐分句的“场景 → 用例 → 基线 → 引擎 → 注入 → 断言”、RFC-716 / 718 / 723 的结论与仍弱的地方见 [acceptance-ac16-ac17-2026-12-22.md](./acceptance-ac16-ac17-2026-12-22.md)（单独成文，本节只留场景与结论）：

| 场景 | 结论 |
| --- | --- |
| 物理资源（W5 的一半） | 有证据；两个实例共用一个目标时，由库里的认领决定谁能落戳 |
| 回滚与重放 | 有证据；评审决定在三个写点各真实冲突一次，结果与没有受扰的逐行相同；取消与评审决定重试耗尽时没有结果、没有通知 |
| 提交结果未知 | 有证据；同一个键取回原回执，真实守护进程被杀之后也是；读不出记录时不说成败 |
| 提交后中断 | 有证据；消费生效后、确认前被杀，重新投递不重复业务效果 |
| 死信与恢复 | 有证据；重启不动死信，两个同时的重试一成一败，后继等前序 |
| 外部动作 | 六个分支都有证据；资源应用没有真的杀进程（该文 §9） |
| 物理恢复与诊断 | 有证据；托管恢复在六处被杀，重跑同一条命令都完成 |

共用业务用例在真实 SQLite 和 PostgreSQL 上比较最终可观察结果。针对可重试入口分别制造写争用或可重试事务冲突，
保留 PostgreSQL 普通事务在会话层不自动重试的对照。共用行为另用可控回放验证首次尝试已执行到目标写点，不能仅证明开始事务前发生过等待。
涉及部署差异时按实际支持的 profile 验证，不适用项附能力依据。日志与测试桩均不能单独证明持久恢复。

AC-15 的用例见各后继的 design（S20 七族 §8、RFC-711～714），AC-16 与 AC-17 的用例见上面的证据文件。

## 8. 全计划完成判据

2026-12-13 就地修订（RFC-294 R35～R38）：“AC-1～AC-11 与 AC-13、AC-14” → “AC-1～AC-11 与 AC-13～AC-18”。
原有结构门不减，补上结构报告无法证明的运行时行为和收口核对。AC-12 单独适用于文档刷新。以下为本轮固定范围。

- [x] proposal AC-1～AC-11 与 AC-13～AC-14 全部兑现（2026-12-25，逐条的门、实测与反例见 [acceptance-ac1-ac14-2026-12-25.md](./acceptance-ac1-ac14-2026-12-25.md)）；
- [x] 所有 P0 后继 Done；RFC-287 Done；RFC-288/289 保持 CLOSED；W2、W3 Done；
- [x] S1～S8 Done（2026-11-03：全部 Done——S6 由 RFC-402～424 落地，退出门核对见 §3 S6；S7 由 RFC-401 落地；S2 由 S2a / S2b / S2c 落地，
      S2c 余项为 RFC-425～433，退出门核对见 §3 S2）；
- [x] S9～S13 Done（2026-11-09 新增，见 §3；S11（11-10）、S13（11-13）、S10（11-19）关闭，S9、S12 于 2026-12-04 对账时以“余项转 S14”关闭）；
- [x] S14、S16（12-05）、S19（12-06）、S18（12-09）、S17（12-10，RFC-680 清偿第十三批、RFC-683 清偿最后一条，两份表归属账本皆空）；
- [x] W7 余项（10-31）、W4-E9 / E10（12-04）、W9-C（12-09）按原范围核销；
- [x] S15 完成（2026-12-16 对账：清单与 12-11 补项迁完、原位置不留转出；恢复与维护一族裁定为效应恢复协议，留在 infrastructure，正确性由 AC-17 证明，R39）；
- [x] S20 七族分别满足 §3 退出门（2026-12-16：RFC-697、698、699、706、709、710、711 Done；账本 `pending` 为空，R40 的普查口径 `43616370` 下普查与账本逐条相等）；
- [x] S21 业务规则归位（2026-12-18：RFC-719、RFC-720 Done；余项按 §3 S21 的“余项与 owner”交 W9-C2 与 run-observability）；
- [x] W9-E（2026-12-18，RFC-715～718）、W9-C2（2026-12-18，RFC-721～723）、W5（2026-12-20，RFC-724～729）按退出门完成（2026-12-22 对账复核成立；W5 的余项见 §4.3）；
- [x] W4-E8（2026-12-23，RFC-732）；
- [x] W4-E5 第二步（RFC-731）与 W9-D 最终收口（RFC-733～739 与 §4.6 的核对）于 2026-12-25 完成。W8 仍为另行批准的可选能力；
- [x] design §14 的终局判据全部成立（含 2026-11-09 新增的 5 条；2026-12-25，24 行逐行见验收记录 §8）；
- [x] AC-15～AC-17 的 §7.1 场景逐项有证据，未覆盖的失败分支明确留作缺口（2026-12-23：AC-15 见各后继的 design，AC-16、AC-17 见 [acceptance-ac16-ac17-2026-12-22.md](./acceptance-ac16-ac17-2026-12-22.md)，仍弱的地方在该文 §9）；
- [x] 在途 task、历史行、API / MCP / WS 兼容与完整 E2E 有证据（2026-12-25，验收记录 §9；证据弱的地方在它的 §14）；
- [x] AC-18 由 W9-D 收口复核（2026-12-25，验收记录 §13）。各必选项有对应后继、实际覆盖范围、提交与验收结果。临时约束核对保护对象、退役条件与替代证据，长期守卫保留；
- [x] `STATE.md`、RFC 索引、code map 与终态源码一致（2026-12-25；code map 与 `docs/architecture.md` 对着源码再读过一遍，路径由 `docs-code-map` 用例核对）。

2026-12-24 登记（[2026-12-24 评估](./review-2026-12-24-extensibility.md)；proposal R62、R64、D25）。上面的固定范围与各条 AC 的原文都没有改；评估的一般发现不追加条目，归处见 §9。评估另查出两处违反既定合同的，按 §0 第 13 条写下 owner：

- **虚线边与代码不一致**（发现 4）。design §3.1 的表规定，required-SPI 的实现就是图上的全部虚线边；基线上有 2 对模块在代码里实现了对方的端口、却不在图与常量里（RFC-737 引入）。
  owner：RFC-294，收口之前对齐，见 §9.1 第 1 项。补登会改目标常量与图，届时同批改、并在 design §3.1 就地登记。AC-1 的原文不变。
  **2026-12-25 了结。** 逐对核过之后，把虚线的意思写死在 design §3.1，按 §0 第 12 条就地记录：
  - 原文：“虚线：左侧的 provider adapter 实现右侧 consumer-owned required SPI”，每条边带一个端口名；§9.1 第 1 项写“在 bootstrap 里找得到把 provider 的实现交给该端口的一行的，保留并写明绑定处”。
  - 新文：虚线只登记到模块对，一对一条，恰好是代码里取了对方 `composition/required-ports` 类型的那些对；装配根按形状交入的不画。
  - 理由：六对都找得到绑定处，可是同样的交接还有 64 对不在图上（用类型检查器量得），单留六对会让人以为别的不存在，全画上又没有守卫能让图跟着代码走。端口名的 59 行里有 12 行已经不是任何类型的名字；端口有哪些，看 adapter 就是准的。
  - 结果：补登两对，删去六对，26 对与代码两向相等，由 `rfc294-review-offered-edge-dag` 核对，带负对照。
- **D10 的“跨进程协议类型化”一句没有兑现**（发现 6）。它在 AC-11 的范围里（“部署 profile 规则（D10）……都有结构门或行为对拍证据”），今天既没有实现，也没有证据；review-2026-12-24 判 AC-11 成立时没有核这一句。
  登记时保持开放、等用户裁定，两条路：收口之前做；或由用户裁定把这一句移出本轮必选范围、归 §9.2。评估的建议是后者。
  **2026-12-24 用户裁定：移出本轮必选范围。** 按 §0 第 12 条就地记录：
  - 原文：proposal D10 的“跨进程协议类型化”一句，在 AC-11 的证据范围里，属于本节的固定范围。
  - 新文：这一句不在本轮的必选范围里，AC-11 的证据不含它；改为触发式演进，归 §9.2“新增或改动任务镜像的操作”一行。proposal C3 对新增的操作照常生效；D10 的其余各句与 AC-11 的其余范围不变。
  - 理由：做对它要先定“各 owner 声明自己的操作、平台只留通用信道”的形状，是一次设计而不是搬迁；仓里没有第三种执行环境的需求；镜像侧的操作表要等 RFC-739 之后才有。
  - 批准依据：会话里把两条路与建议逐件列给用户之后，用户答复「都按你的建议做」（`STATE.md` 2026-12-24 的裁定条）。它不再挡 §5 第 7 项。

**发现新问题时**，先指明违反哪一项既定合同。证据缺失或违反既定合同时，相应项保持开放或重开，由该项 owner 补齐。
一般复杂度趋势、额外抽象和新能力进入日常改进或独立 RFC，不自动追加必选波次。确需改变范围时按 §0 第 12 条就地记录原文、新文、理由与批准依据。
整体验收时列明未关闭项与责任方，必选项全部满足才能置 Done。之后长期规则继续随变更执行。
2026-12-25 置 Done：不在必选范围里、仍开着的事项与责任方列在验收记录 §13（其中“六处收口小修”在记录写成之后、同日完成，见 §9.1），长期规则（proposal §6 的 C1～C18、§0 的纪律与登记在册的守卫）照旧。

## 9. 收口之后的演进

2026-12-24 新增（proposal D25、D26；证据见 [2026-12-24 评估](./review-2026-12-24-extensibility.md)）。本节是现行清单：做完一项就地标注，新的发现按 §0 第 14 条归进来。它不是波次；§9.1 第 1 项与 §9.3 最后一行因违反既定合同而登记在 §8，其余都不进 §8。

### 9.1 收口小修

owner：RFC-294。第 1 项只动测试常量、守卫与文档，第 8 项是文档，可以直接提交（CLAUDE.md §RFC workflow 第 6 条）。第 2～7 项改生产代码，其中第 2、3 项改用户看得见的行为：
并成一个小 RFC，一份三件套分几步做，获批后动手，不拆成一项一个；都带用例。动装配根的排在 RFC-739 之后。
用户 2026-12-24 同意立这个小 RFC（会话里列出六项与其中两处用户看得见的缺陷之后，答复「都按你的建议做」）：[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/proposal.md)，同日起草并过设计门。**六项都已完成（2026-12-25，`56b7d7de8`）**。
用户看得见的变化比这张表的字面多：它的 proposal §4 共十八条，另有三处偏离（它的 design §0.3）。前十五条与三处偏离，用户 2026-12-25 确认之后才动代码（§9.3）；第 16～18 条是集中验证与实现门期间补列的，连同第 2、5、9、15 条里后来补的细则，等用户看。

| # | 做什么 | 位置 | 何时 |
| --- | --- | --- | --- |
| 1 | 虚线边与代码对齐。补登 development-automation 对 digital-employee、对 task-execution 两对；常量里有、代码里找不到引用的 6 对逐条核：在 bootstrap 里找得到把 provider 的实现交给该端口的一行的，保留并写明绑定处，找不到的删。加一条“代码里实现别的模块 required 端口的模块对都在常量里”的单向核对，带负对照，并登记进守卫登记表。做完的标志：代码里的模块对全部在常量里，那 6 对各有绑定处或已删，图、常量与总数同批改。**已完成（2026-12-25）**：6 对都删了，核对做成双向的，见 §8 的登记 | `tests/architecture/rfc294Target.ts`、`rfc294Gates.ts`、`rfc294-design-parity` 里的总数、`architecture/guard-manifest.json`、design §3.1 的图 | 置 Done 之前 |
| 2 | 连接对话框与“在边上插入步骤”不再对这几种目标恒判 unknown。两种原因分开改：script、code-host-call、call-workgroup 的输入按边命名，应接受任意名字；call-workflow 的输入来自被调工作流声明的端口，是封闭的，要把被调工作流交给判定、按声明的端口判（后一种由只读 subagent 指出，动手前先核）。输入端口的策略做成按节点种类穷尽的一处——按边命名、按声明、固定——拖线、对话框与改名三处共用。**已完成（2026-12-25，`56b7d7de8`，[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md) §1）**：策略表是 `packages/shared/src/nodePorts.ts` 的 `INPUT_PORT_POLICY`，比这里写的三种多一种“没有输入”。“动手前先核”的两点已核，结论成立：call-workflow 只收被调工作流声明的名字（后端校验同样这样判），原来的判定没有把被调工作流交进去，取到的总是空端口；“在边上插入步骤”也要求 compatible，这几种同样被拒 | `packages/frontend/src/lib/workflow-connection-plan.ts`、`packages/shared/src/nodePorts.ts` | 不挡收口；产品缺陷，另记 `docs/audit-backlog.md` |
| 3 | 能力模板包导入成功后的“打开”：没有目的页就不显示按钮；跳转与刷新名单按可打包类型穷尽。**已完成（2026-12-25，`56b7d7de8`，[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md) §2）**：落点表在 `packages/frontend/src/lib/resource-package-surfaces.ts` | `packages/frontend/src/components/ResourcePackageImportDialog.tsx` | 同上 |
| 4 | 任务引擎的选择规则合成一个按主体种类与派发方式穷尽的函数，创建任务与运行时共用。冻结的旧库转换代码里另有一份同样的推导（`modules/task-execution/infrastructure/migration/task/subject.ts`），不并入。**已完成（2026-12-25，`56b7d7de8`，[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md) §3）**：函数在 `modules/task-execution/domain/taskEngineSelection.ts` | `modules/task-execution/engine/task/taskEngineRegistry.ts`、`modules/task-execution/domain/taskCreation.ts` | 不挡收口 |
| 5 | 运行时的材料构建器改成按运行时种类穷尽的表。**已完成（2026-12-25，`56b7d7de8`，[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md) §4）**：取驱动的 `getRuntimeDriver` 同批改成先认种类再查表 | `modules/runtime-management/infrastructure/local/localAgentMaterialDefinition.ts` | 不挡收口 |
| 6 | 维护作业的载荷：把现有的分支换成等价的、按作业键穷尽的表，漏键编译不过。只是过渡的穷尽化，不增作业、不改归属；载荷由 owner 给出仍按 §9.2 等触发。**已完成（2026-12-25，`56b7d7de8`，[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md) §5）** | `platform/background/maintenanceService.ts` | 不挡收口 |
| 7 | 前端失效规则表的键必填；实时频道逐帧判定的缺省分支加穷尽检查。**已完成（2026-12-25，`56b7d7de8`，[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md) §6）**：顺带补上评审评论漏掉的刷新——改评论（`review.comment_updated`），以及多文档评审里第一份以外的文档上的新增、修改与删除；另外四处已知的刷新缺口没有补，记在 `docs/audit-backlog.md` | `packages/frontend/src/hooks/useWsInvalidation.ts`、`modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts` | 不挡收口 |
| 8 | 文档。`docs/code-map.md` 补“给闭集加取值先看哪里”（2026-12-24 已补）；`STATE.md` 的已完成段落归档到同目录的归档文件，只留在制、等用户与最近的条目 | `docs/code-map.md`、`STATE.md` | 归档挑没有并发改动的时候，一次做完 |

### 9.2 触发式演进

只在左列的功能立项时做，不单独立项（design §17.3）。第一步写进该功能的 design；要取代右列裁决的，写明取代哪一条。

| 触发 | 第一步 | 既有裁决与出处 |
| --- | --- | --- |
| 新增节点种类或 wrapper 种类 | 给行为表加这次要用的维度（人工门、返回边、取轮方式）；把该种类的校验规则拆成独立文件，由按种类穷尽的表汇总。输入端口策略不进行为表：它已在 `packages/shared/src/nodePorts.ts` 的 `INPUT_PORT_POLICY`（[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md) §0.3 第 3 条），新种类在那里填 | D23：不按行数立项；RFC-146：表的每一维要有真实消费者 |
| 第四种任务引擎 | 能否恢复、有哪些修复选项、结果从哪里取，写成按引擎种类穷尽的特征，取代按模式的比较。选择规则已是一份（`modules/task-execution/domain/taskEngineSelection.ts`，[RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md) §3）。剩下拿模式与 `'dynamic_workflow'` 直接比较的（2026-12-25 数过）：后端九处，都在 `packages/backend/src/modules/task-execution/` 下：`domain/taskSubject.ts:70`、`infrastructure/executionOutcome.ts:292`、`application/launch/taskLaunchArms.ts:330`、`application/launch/childTaskLaunch.ts:167`、`engine/task/workgroup/workgroupTurns.ts:2652` 与 `:2734`、`application/workgroup/taskRoomCommands.ts:385`、`:519`、`:773`；共享包两处，校验“动态工作流的工作组里不能有人”：`packages/shared/src/schemas/workgroup.ts:338`、`packages/shared/src/schemas/intentChangeset.ts:520`；前端七处，都在 `packages/frontend/src/` 下，两处问任务：`routes/tasks.detail.tsx:401`、`components/observability/RoundsCard.tsx:33`，五处问工作组：`routes/workgroups.tsx:107`、`routes/workgroups.detail.tsx:858`、`components/workgroup/WorkgroupForm.tsx:58`、`lib/workgroup-form.ts:130` 与 `:286`。另有一批在两种回合制模式之间区分的比较，与选引擎无关。动手时重查：`/usr/bin/grep -rnE -e "'leader_worker'" -e "'free_collab'" -e "'dynamic_workflow'" packages/backend/src packages/frontend/src packages/shared/src` | RFC-332 的闭集注册表保留 |
| 第三个代码平台 | 把恢复探测里按平台的差异收成按平台穷尽的表，已经落库的恢复描述符原样可读；平台专属的解析归 integration；`packages/backend/src/modules/development-automation/infrastructure/missionReadModels.ts:326-343` 拼合并请求链接时自己猜平台，名字里没有 `github` 的一律按 GitLab 拼，第三个平台会被当成 GitLab，要一并改。（仓库属于哪个平台的两份判定，[RFC-741](../RFC-741-code-matrix-retired-answer/proposal.md) 之后只剩 integration 的一份，不必再问取哪一份） | design §3.1：code-host 执行端口由 integration 实现 |
| 第三种运行时 | 先看 RFC-317 `review-2026-12-23.md` §2.2；材料构建器与驱动合成一处注册；会话展示改读中立的事件格式 | RFC-143、RFC-282 |
| 新的人工门 | 以它为第一个消费者整理 task-execution 的门端口：按打开、决定、恢复分窄端口，门的种类作为数据维度而不是端口名；collaboration 内部按门种登记投影、清扫与归档 | RFC-333 D1、D2：不做万能的门服务；design §3.3 |
| 第三个模块要发已提交事件 | 生产者、家族与聚合种类的名单从平台的通用 envelope 里移出，归各 producer 声明、由装配汇总；数据库约束保留 | 取代 RFC-341 design §4.1 把这三份名单写进 envelope 的那一部分，须在该功能的 design 里写明；RFC-341 D2 与 I2（事件 schema 归 producer）、RFC-395 的枚举口径不变 |
| 新增可观测的单元类型，或过程事实的合同再扩展 | 合同改为 run-observability 自有的 required 端口，各 owner 经虚线边实现；先按 owner 把文件拆开 | 取代 RFC-616 design §3.2 的选择，须在该功能的 design 里写明，并同批改 design §3.1 的图与常量 |
| 新增或改动任务镜像的操作（用户 2026-12-24 裁定 D10 的那一句移出本轮必选范围，见 §8 的登记） | 第一次新增操作时先定“owner 声明操作的输入、输出与错误码，platform 只留通用信道”的形状，并把同一 owner 的存量操作一起改；别的 owner 的存量在各自下一次改动时改。owner：声明该操作的模块 | proposal C3；design §9.5 的现状偏差 |
| 新增维护作业 | 载荷从哪些设置来，由 owner 给出；整点相位仍由平台统一错峰。§9.1 第 6 项只是这之前的穷尽化，不算做完 | design §12 的现状偏差；RFC-322 |
| 改到带可选依赖的端口或运行选项的文件 | 生产里处处都给、却仍写成可选的成员改成必填（RFC-735 design §7 按类型量过这一类；2026-12-25 在 `bootstrap/` 里数过：110 个可选成员，48 个生产里总是给，多在 `maintenanceWorkerEffects.ts`、`daemonProviderRuntimeSession.ts` 与 `daemonHttpComposition.ts`）；没有人传的按 RFC-739 design §9 处理 | C18；例外见 C18：运行时驱动的能力钩子（RFC-143）与 `testSeams`（design §10.2） |
| 功能要改 `runNode`、工作流校验器或工作组轮次引擎 | 只拆碰到的那一段，先抽成不依赖共享可变状态的函数并配用例 | design §5.6；D23 |
| 要给枚举列加取值 | 同批补一条只增不减的结构边与旧备份的行桥，两种引擎都验。行桥今天折叠加表、加索引、改 owner 与加列四种边（`platform/persistence/postgresqlMigrationSequence.ts` 的 `foldEpoch2RowEdge`） | `docs/dev-gotchas.md`：引入新的边种类要在同一提交里扩展折叠 |

### 9.3 等用户裁定

这五件同时列在 §5 的“等用户”行与 `STATE.md`。除最后一行外，都不挡 §8 的任何一行。

**2026-12-24 用户的答复**：会话里把这五件连同原有的几件逐件列出（今天怎样、几条路、建议）之后，用户答复「都按你的建议做」。各行的结果写在最后一列。
原有的几件里，RFC-731 §4 的八条同时确认（全按草案的建议，转 In Progress；2026-12-25 完成）；六项收口小修同意立一个小 RFC（§9.1）。
另三件当时没有给建议，仍等用户：RFC-732 §3 的五件（见 §5）、发布升级夜跑的 Windows 浅克隆由谁修（2026-12-25 用户指定本会话来改，已修复，夜跑已验证；见 §5 的“不归本线”行）、CI 环境性红格的 owner（R31；2026-12-25 已答复，不再等用户：当天先定由做本 RFC 的会话负责到收口，见下一段；收口之后归谁，用户同日对[收口说明 §5.2](./closing-notes-2026-12-25.md#52-还没有定的) 第 11 件的答复是不挂在某个会话名下，同一条 7 天内第二次出现由撞上它的会话修；由 [RFC-742](../RFC-742-macos-e2e-own-workflow/proposal.md) 写进规则）。

**2026-12-25 用户的答复**：会话调研后把这三件连同本表里要再问的几件分成 A～G 逐件给了建议（“可以整体回‘都按建议’，或只说不同意的编号”），用户答复「按你建议全部修掉和实现」。按建议的结果：
RFC-740 的十五条可见变化与三处偏离照草案确认，转 In Progress，同日完成（§9.1）；RFC-732 §3 的五件——能力矩阵接口保留但如实回答“已退役”并去掉修复链接、四个没有页面挂载的前端文件删除（这两件立一个小 RFC），`repo_capability_config` 表留作只读历史，其余读端点不动（归 [RFC-741](../RFC-741-code-matrix-retired-answer/proposal.md)，2026-12-27 随 `1b910dff5` 进了 main：矩阵每格答 `retired`，第二份平台判断随之删除）；
CI 环境性红格——macOS 端到端移出主 CI 的判定（立小 RFC），偶发失败与两条长期红的 macOS 夜跑由做本 RFC 的会话负责到收口，值守规则写进 `CLAUDE.md` 与 `AGENTS.md`；发布升级夜跑的 Windows 浅克隆由该会话直接修，不立 RFC；
旧 Mission 链的顺序按建议，第一步之前仍等用户的生产库数字；前端与接口合同、改库“一个版本多处改动”两份 RFC 的澄清问题都取建议，据此起草三件套。逐件的进展见 `STATE.md`。

| 事项 | 今天怎样 | 建议 | 结果（2026-12-24） |
| --- | --- | --- | --- |
| development-automation 旧 Mission 链的排干与退役 | 主入口恒答已退役；adopt-mr 与“已关闭的合并请求被重开”仍会新建 Mission；后台唤醒仍在装配里。这是有意保留的排干路径 | 先查生产库里未结束与近期新建的 Mission，定一个排干截止；之后按能力影响清单逐项确认再退役（能力收缩，CLAUDE.md §RFC workflow 第 7 条） | 按建议。查生产库要用户动手：只读的查询与读法在 [`docs/legacy-mission-drain-check.md`](../../docs/legacy-mission-drain-check.md)（已在真实的 PostgreSQL 上验证），看过数字再定截止日；截止未定之前维持现状 |
| 三项延后的能力排不排期：fanout 的 errors 端口与部分失败容忍、fanout 内链（W8）、loop 跨轮反馈 | 都没有排期的 RFC | 它们决定 §9.2 里 wrapper 与人工门两行值不值得提前做；不排期就维持触发式 | 这一行的建议没有说排还是不排，按现状处理：不排期，§9.2 的两行维持触发式。要排期时另行提出 |
| 前端与前后端接口合同要不要立目标架构 | 不在本 RFC；前端调用接口的路径是手写的，路径与应答类型没有机器对拍（评估发现 11） | 另立 RFC，只定落位规则与方向守卫，存量随功能迁；与 CLAUDE.md 的前端统一风格规则一并考虑。接口合同的一种做法是新端点的方法、路径、输入与输出写进 shared 一份、前后端同读——它与 RFC-733 design §1.2“只有一个 HTTP 路由的操作什么都不必声明”不同，要在那份 RFC 里写明取代 | 按建议另立 RFC：先调研、向用户澄清细节，再落三件套请批；编号在立项时登记。（2026-12-30：归 [RFC-743](../RFC-743-frontend-layout-and-api-contract/proposal.md)：新功能放 `features/`、引用方向由 `depcheck` 查；前端要用的新端点先写合同。它写明取代 RFC-733 那半句。随 `6c9f8961b` 进了 main，还没有收口。）（同日：RFC-743 已收口，状态 Done。） |
| 改库要不要立“一个版本多处改动” | 一个版本一处改动，是旧二进制接纳新库的前提 | 另立 RFC，先给新旧二进制互开的方案；在那之前维持现状 | 按建议另立 RFC：先调研、向用户澄清细节，再落三件套请批；在那之前维持现状。（2026-12-28：PostgreSQL 上换回旧程序归 [RFC-744](../RFC-744-postgresql-older-binary-reopen/proposal.md)：升级写下的每个版本行都带目录，旧程序重启后仍能打开；随 `759fc4a26` 进了 main。）（2026-12-30：一次写多处改动归 [RFC-745](../RFC-745-schema-history-multi-change-command/proposal.md)：规则不放宽，库里仍是一个版本一处，新命令 `--append-batch` 把一批“只增加”的改动拆成多个版本；升级过的 SQLite 库可以直接换回旧程序打开，由发布门与夜跑来验。随 `c04fc40f2` 进了 main。） |
| D10 的“跨进程协议类型化”一句：收口之前做，还是移出本轮必选范围（§8 的登记）。**挡 §5 第 7 项** | 没有兑现：控制面到任务镜像的调用仍是操作名字符串加未知载荷 | 移出，归 §9.2“新增或改动任务镜像的操作”一行；理由见 §8。选“收口之前做”的话要另立 RFC，先定操作合同的形状 | 移出，见 §8 的登记；不再挡 §5 第 7 项 |

### 9.4 不做的方向

重开须带新证据，并写明取代哪一条裁决（proposal D25）。

| 方向 | 为什么不做 | 出处 |
| --- | --- | --- |
| 把模块拆成独立的包，或 TypeScript 引用工程 | 越界已由现有的门判到 0；要动全仓的 `@/` 引用与伸进模块内部的测试（数量见评估 §6），约束并没有增加 | 评估 §6 |
| 已提交事件的持久层登记制（枚举改成文本） | 要动主键列与两种引擎的约束；生产者只有两个 | RFC-395 的枚举口径 |
| 统一的模块大描述符 | 路由、实时主题、MCP 工具、授权种类已各自由 owner 贡献；合成一个宽类型只是换个地方耦合 | RFC-667、668、669、671、672 |
| 按行数立项拆大文件；几个模块一起立子域 | 规模只用来定位风险；存量不做一次性大迁移 | D23；CLAUDE.md |
| 按 import 图选后端测试 | 约三分之一的测试读源码、扫目录或起子进程，import 图看不见 | RFC-627 的非目标（它留了“仍有需要再另立 RFC”的口子）。本文补一条重开的条件：先有影子模式下零漏选的数据 |
| 全部普通路由改成描述符 | 换来的东西没有使用者，还可能开始拒收今天能过的请求 | RFC-733 design §1.2 |
| 万能的人工门服务 | 打开与决定是两条事务，各有 owner | RFC-333 D1 |

## 附录 A. 旧版章节去向

| 旧版位置                                                                 | 去向                                      |
| ------------------------------------------------------------------------ | ----------------------------------------- |
| §0.1 2026-10-14 对账                                                     | 被本次刷新取代；原文见归档                |
| §1 measurement seed、§1.1～§1.3 已落事实与 RFC-304～337 对账、账本治理批 | 本文 §1.1、§1.2；明细见归档               |
| §3 P0 各节、§3.1 DAG、§3.2 N1～N25 执行队列                              | 本文 §1.2 索引；明细见归档                |
| §4 W0-R、§5 W1、§6 W2、§7 W3                                             | 已关闭；明细见归档                        |
| §8 W4                                                                    | 本文 §4.1 与 W4-A / W4-C 两节；明细见归档 |
| §9 W5、§10 W6、§11 W7、§12 W8、§13 W9                                    | 本文 §3（S1～S8）与 §4                    |
| §14 量化里程碑、§15 冲突矩阵、§16 验证栈、§17 完成判据                   | 本文 §1、§6、§7、§8                       |

源码与测试注释中引用的旧章节号（如“plan.md §8 E8”“§13 W9-D”）均指归档版本。
