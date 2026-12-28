# RFC-746 实施计划

产品内容见 [proposal](./proposal.md)，做法见 [design](./design.md)。路径缩写同 design。

## 1. 前置

- 设计门已过，意见折入三份文档（design F5）。
- proposal §7 的各件与 §8 的能力影响清单，用户 2026-12-27 已确认（「都按建议」）。
- 五个部分互不依赖。设置页与 RFC-747 都改，后落地的一方在对方的版本上改；库版本与别的 RFC 撞号时，后落地的重新生成。

## 2. 任务

| 编号            | 内容                                                                                                                                                 | 依赖    | 做完的样子                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------- |
| **RFC-746-T1**  | 三件套；登记 `design/plan.md` 与 `STATE.md`；设计门；用户确认                                                                                        | —       | §1 满足                                                             |
| **RFC-746-T2**  | **A** 安装器接口改成两个操作，单机与托管各实现，失败时自己收拾；应用层一条规则；`/reinstall`；页面三个按钮；登记（design A2、A3）                    | T1      | design F4 的 A 表全部有用例                                         |
| **RFC-746-T3**  | **B** 库版本：加一列，两种引擎，四个 PostgreSQL 版本的目录、种子、映射预言；**v0.19.2 及更早的库升级时这一列写空**（design B2）                      | T1      | 从 v0.19.2 的样本升级，记忆一条不少；从 0030 升级、恢复旧备份都通过 |
| **RFC-746-T4**  | **B** 落库规则；读接口带上字段；对比框的每一种情形；四个错误码的文字；夜跑用例写真的候选（design B2、B3）                                            | T3      | F4 的 B 表                                                          |
| **RFC-746-T5**  | **C1** 记忆预算：形状（四个必填、一个可选）、默认值一份、每次运行开始时读、合计上限、卡片（design C1）                                               | T1      | F4 的 C 表里写着“预算”的各行、“五个都填 8000”与“默认值”两行         |
| **RFC-746-T6**  | **C2** 脚本环境：删的规则、先改名再读、发布时的修复、维护作业第六步、设置框（design C2）                                                             | T1      | F4 的 C 表里写着“环境”的各行；真的装一次依赖、过期、删掉、再装      |
| **RFC-746-T7**  | **C3** 去掉四个键；`config set` 不认识的键报错；两处继续承诺上限的说明改对（design C3）                                                              | T1      | F4 的 C 表“旧配置”与“`config set`”两行                              |
| **RFC-746-T8**  | **D** 入口：共享包的查找与替换函数、`registerRoute` 与 `registerRouteMiddleware` 两处检查与两种例外、启动表单、压缩包与资源包、两种语言（design D2） | T1      | F4 的 D 表里说到接口、表单、反问选项、守卫两种例外的各行            |
| **RFC-746-T9**  | **D** 程序写的文字：两种引擎的参数、26 列的写入处与守卫、三处模型的问题解析时换、提示词与提交说明、脚本端口、两处整行比较（design D3）               | T8      | 真的 PostgreSQL 上每种输出一个用例，含切成两半的表情符号            |
| **RFC-746-T10** | **D** 搬库：查、列出、拒绝、漏网的那道网、“换”与写死的名单、页面与命令行（design D4）。名单在这一步逐表核对写出；没有页面能改的表都要在里面          | T9      | 真的 PostgreSQL 上整个搬一遍                                        |
| **RFC-746-T11** | **E** 路径规则一份，接到文件接口、压缩包、资源包、意图与融合；按清单找文件；重名；页面先删后写；修 `docs/skill.md`（design E）                       | T1      | 调研的 46 种写法两边一样                                            |
| **RFC-746-T12** | §3 的登记与旧用例逐处改完；文档与积压（§5）                                                                                                          | T2～T11 | 生产代码、页面与说明里搜不到旧键（旧配置的样本与用例除外）          |
| **RFC-746-T13** | 集中验证：全套用例、守卫、两种引擎的预言、浏览器用例；在编译好的程序上走一遍 proposal §10；实现门；修复并复验                                        | T2～T12 | 结论写进 design                                                     |
| **RFC-746-T14** | 发布，按提交号看 CI；索引与 `STATE.md` 标 Done；发版说明                                                                                             | T13     | —                                                                   |

全部实现与用例写完之后集中验证一次。提交按部分分开（A、B、C、D、E 各一到三个），一次推送。

## 3. 要跟着改的登记与旧用例

**登记**

| 部分   | 在哪里                                                                                                                                                                                                                                                                                             |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A      | `BT/contracts/registry.ts:553-555`；`BT/rfc345-resource-catalog-contracts.test.ts:256`、`:1143`、`:1178-1196`、`:1963-1964`；`BT/architecture/rfc329McpSurfaceLedger.ts:1102-1104`；`BT/fixtures/rfc662-error-code-status-oracle.json`；`architecture/e2e-capability-ledger.json:7380-7406` 的标题 |
| B      | 种子 `seeds/epoch2/`、`mapping-oracle.json`、`BT/rfc401-epoch2-history-bridge.test.ts` 的链、`BT/rfc395-a3-embedded-history.test.ts` 的目录清单                                                                                                                                                    |
| C1、C2 | `BT/rfc534-session-process-registrations-boundary.test.ts`、`BT/rfc711-task-execution-runtime-instance-boundary.test.ts` 锁着的接线文字；维护 Worker 的效果清单 `PF/background/maintenanceWorkerEffectsProtocol.ts:13-26`；作业载荷 `PF/background/maintenanceJobPayload.ts:12-18`                 |
| C3     | `SH/settingsNumericBounds.ts:24-30`、`:41-46`；`FE/lib/settings-drafts.ts:72-78`；`packages/frontend/tests/settings-bounds-parity.test.ts:83` 的个数；`e2e/harness.ts:758-759`、`:763`；`architecture/e2e-capability-ledger.json:3554-3563`（CFG-X1 的标题写着“任务时长 / token”与“大输出阈值”）   |
| D      | `BT/fixtures/rfc662-error-code-status-oracle.json`（两个新代码）；`SH/schemas/databaseMigration.ts`（页面与后端同一次发布）；两种例外的固定名单                                                                                                                                                    |
| E      | `BT/fixtures/rfc662-error-code-status-oracle.json`；`SH/schemas/skill.ts:153-161`、`:236-245` 两份封闭的代码清单；两份行为预言 `rfc738-skill-files-goldens.json`、`rfc738-skill-rows-goldens.json`，两种引擎都重录：“每一种路径”那一幕，以及“换个名字写 `SKILL.md`”那一幕里的 `path-traversal`     |
| 全部   | 两种语言的文字与 `zh-CN.ts` 的类型；`architecture/e2e-endpoint-coverage.json`；新的守卫登记到 `architecture/guard-manifest.json`；新的后端用例登记到共享池                                                                                                                                         |

**锁着旧行为、要改的用例**

| 部分   | 用例                                                                                                                                                                                                                                                                                                                                     |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A      | `e2e/rfc319-plugin-registry-and-ops.spec.ts`（升级总是换新目录；`:532-535` 按旧按钮名找）；`e2e/rfc319-resource-management-rest.spec.ts:736-778`（文件插件那句说明）；`BT/rfc201-plugin-exact-operation.test.ts` 与其他直接调用或顶替 `checkForUpdate` 的；`packages/frontend/tests/plugins-split-page.test.tsx:509`（升级成功的旧文字） |
| B      | `BT/rfc395-v2-alignment-references.test.ts`（期望的行多一列）；`packages/frontend/tests/lib-memory.test.ts:57-59`（锁着“?”）；`packages/frontend/tests/memory-approval-queue.test.tsx:238-275`（按钮看 `supersedesId`）；`e2e/rfc319-memory-panels.spec.ts:960-1000`（伪造的列表回答，改成真的候选）                                     |
| C1、C2 | `BT/rfc399-maintenance-job-parity.test.ts:73-129`、`BT/rfc724-workspace-prune-parity.test.ts:950-994` 与它的预言（清理作业是五步、第五步之后不再继续）；`BT/rfc528-standalone-maintenance-worker-effects-boundary.test.ts:31-46`（效果的名单）                                                                                           |
| C3     | `e2e/rfc319-settings-config-sections.spec.ts:1583-1640`（夜跑，填的正是去掉的三个框）；`BT/rfc108-launch-budget-timeout-floor.test.ts:52-57`（断言两个上限没有接线，改成断言键已不存在）                                                                                                                                                 |
| E      | `BT/rfc370-m0-database-skill-content.test.ts:61-66`（`a//b`、`./x` 今天是要拒绝的）；`BT/rfc738-skill-use-cases.test.ts:91-97`、`:226`、`:263`、`:451`、`:764-772` 与 `BT/rfc738-skill-ports.test.ts:316-328` 的次序与代码                                                                                                               |

要保持不动、一直是绿的：`BT/security-fuzz.test.ts:111-135`（`safeJoin` 拒绝反斜杠）、`BT/skill-zip-decode.test.ts:52-72`、`BT/rfc455-resource-package-family.test.ts:206-214`。

## 4. 规模

设计门之后重新估过；D、E 比初稿多，因为多了两列、两种例外、名单，以及融合与“按清单找文件”。

| 部分 | 代码                                             | 用例        |
| ---- | ------------------------------------------------ | ----------- |
| A    | 约 +250／−140 行，13 个文件                      | 约 450 行   |
| B    | 约 +250／−40 行，16 个文件，另有生成的一个库版本 | 约 450 行   |
| C    | 约 +580／−50 行，32 个文件                       | 约 750 行   |
| D    | 约 850 行，42 个文件                             | 约 1,350 行 |
| E    | 约 600 行，32 个文件                             | 约 700 行   |

## 5. 文档

- `docs/audit-backlog.md`：删去做完的条目：NUL 那一节（`:5993-6003`）；插件升级与记忆“对比”（`:6029-6034`）；技能路径（`:6356-6357`）；三个没有人读的键（`:6360-6361`）；`largeOutputThresholdBytes` 与另外两个上限（`:3636-3650`）；`config set` 的回执（`:3298-3302`）；RFC-253 那条里的环境回收（`:525`）。RFC-735 design §7 里插件与“对比”那一条各加一句去处。
- `docs/dev-gotchas.md`：要让 PostgreSQL 解析的 JSON 列（CHECK 调 `json_valid`，或用 SQL 从里面取值）要登记写入处；新的设置键要有读者；按长度截断文字会切开表情符号；给已经存着的文字加摘要，要回来改搬库的那份名单（design D4）。
- `docs/skill.md`：路径的规则；`:75`、`:76` 两行写的地址已经停用（答 410），`:78` 写的 `/api/skills/:id/files/*` 不存在，真的是 `/api/skills/:id/file?path=`。
- `docs/troubleshooting.md:71-80`：任务没有默认的时长与 token 上限（design C3）。
- `design/design.md:324`、`:1369-1370`、`:1384-1385`（去掉的键）。
- 发版说明：每一部分改变了什么；proposal §8 的清单；离线的机器升级之前把脚本环境的天数改成 3650，旧程序不认 0；安装脚本里不要再 `config set` 那四个键。

## 6. 验收清单

proposal §10 的每一条对应 F4 的用例；AC-B3 用 v0.19.2 的真样本跑，两种引擎都跑，AC-D2、AC-D3 必须在真的 PostgreSQL 上跑，AC-F 要真的打开页面看。
