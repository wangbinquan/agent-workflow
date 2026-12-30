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
- 页面的基准图：`settings.png`（导航里改了一句话）与 `settings-system-agents.png`（多一张卡片），Linux 与 macOS 各一份，按 `e2e/visual-regression.README.md` 重拍；没有重拍之前，夜跑 `visual-regression-nightly` 是红的。
- 发版说明：写在 §7，下一次发版时抄进去。

## 6. 验收清单

后端用例只写文件名，省去 `.test.ts`，都在 `BT` 下；页面的在 `packages/frontend/tests`，省去 `.test.tsx`。“走过”指在编译出来的程序上照着做了一遍（本机 macOS，单机部署，写了数据库的除外）。
跑过的（2026-12-29，本 RFC 与 RFC-747 合到一起、并进当天 `main` 的树）：

- 后端核心用例两种引擎整套：SQLite 27,944 条；PostgreSQL 17 分两半跑，被时限切断的部分单独补齐。机器忙时因为时限红过的，单独重跑都过；`cli.test.ts` 里“doctor”一条要装着 opencode，只在 CI 里跑得成。
- 页面用例约 9,400 条，共享包 2,603 条；守卫 425 份；20 份录制的回答，两种引擎都一致。
- 浏览器用例 30 份、246 条，在编译出来的程序上（macOS、Chromium）。
- 推送之后由 CI 跑过（2026-12-29）：主 CI run 52684418419 里 Linux 与 Windows 上的浏览器用例、八个迁移分片、真实 PostgreSQL 一格；`windows-platform` run 52684418452；`e2e-macos` run 52684418253；设置页两张 Linux 基准图逐张看过后换掉，视觉回归 run 52685694834 比对通过。
- 写这一条时还没有跑过：各发布版本的升级矩阵与 WebKit 上的浏览器用例，它们只在夜跑里，还没有一次夜跑含本 RFC；真的托管平台（只在替身上走过）。

- [x] AC-A1：没有新版本就答“已经是最新”，什么都不变。
  用例：`rfc746-plugin-upgrade-and-reinstall`“an upgrade with nothing new says so and changes neither the row nor the installed files”“an upgrade publishes the very copy it compared, although the source changes again right after”；托管 `rfc370-m2-plugin-generations`“a check and an upgrade that find the installed copy upload nothing and retire what they installed”“an upgrade publishes the generation it compared, and a reinstallation makes a new one of the same copy”。走过。
- [x] AC-A2：丢了文件的，“重新安装”救得回来。
  用例：同一份“a reinstallation brings a deleted file back where an upgrade finds nothing to do”；托管“an installed generation that cannot be read because … makes no operation fail”；页面 `plugins-split-page`“Reinstall needs no check first, uses the saved revision and names the installed version”。走过。
- [x] AC-A3：来源连不上时什么都不改，页面写出原因，能重试。
  用例：同一份“an unreachable source changes nothing and leaves no directory behind, however often it is tried”；页面“a failed Reinstall changes nothing on the page, gives the reason and can be tried again”。原因是真的 npm 说的那句，由夜跑的 RES-33 第 ⑤ 步核对（2026-12-29 在本机用真的 npm 跑过）。
- [x] AC-B1：三种动作的候选都带着参照的编号，编号写错的候选没有丢。
  用例：`rfc746-distilled-memory-reference`“a candidate that updates, repeats or contradicts a listed memory keeps its id; a new one keeps none”“any other id is not stored, and costs neither the candidate nor its action; the log says so once per candidate”。走过。
- [x] AC-B2：从“对比”走到“批准并取代”，旧的那条不再进提示词；不能取代时说得出为什么。
  用例：同一份“approving the candidate in place of the memory it names takes the old one out of the prompts”；页面 `memory-conflict-compare-dialog`，proposal §3 B4、B5 的每一种情形一条。走过。
- [x] AC-B3：从 v0.19.2 及更早的版本升级上来，记忆一条不少。
  用例：`rfc746-memory-reference-upgrade`“every memory keeps every value, gets an empty reference, and still points at the others”“every memory arrives with every value and an empty reference; none is set aside”，两种引擎。另用发布的 v0.19.2 走过：六条记忆（待审批、批准、归档、被取代、被拒绝都有）升级后一条不少，每一项都一样。
- [x] AC-C1：改了记忆预算，下一次运行的提示词就变；合计不超过上限；没有设置过的一字不差。
  用例：`rfc746-memory-budget-runtimes`“a budget changed between two runs of one task is in the second prompt, and 0 empties the scope”（OpenCode 与 Claude Code）“everything at 8000 with long Chinese memories: the variable holds at most the limit, and both runtimes get the same text”；`rfc746-memory-injection-budget`“with the default budget and a handful of memories the text is letter for letter what it always was”。托管上从设置到提示词没有一条用例走到底，分两段：设置存得下、读得回（`rfc746-config-writes`），接线与单机同一处（`rfc534-session-process-registrations-boundary`）。走过。
- [x] AC-C2：到期的环境被删，正在用的不删，记录坏了的自己恢复。
  用例：`rfc746-script-environments`“an environment goes when no run has used it for longer than the days set, and stays until then”“an environment of an unfinished run stays, whatever its record says”“is installed again by the next run, once, and the run after that uses it”；`rfc746-script-environments-in-use`，两种引擎。
- [x] AC-C3：带着旧键的配置文件、托管记录与备份都打得开；换回旧程序也打得开。
  用例：共享包 `compat-config-versions`；`rfc746-config-writes`“a file that still holds the four removed settings is read as if they were not there, and loses them with the next save”，托管记录一条，两种引擎；备份 `rfc213-restore`、`rfc349-postgresql-restore-assets`。换回旧程序没有自动的用例：用发布的 v0.20.1 人工走过，照常打开；`scriptEnvTtlDays: 0` 时它不肯启动，与写的一样。
- [x] AC-C4：四个去掉的设置哪里都找不到；不认识的键一句错误、退出码 1。
  用例：`rfc746-config-writes`“set refuses a key that does not exist, a removed one too, and leaves the file as it was”“the four removed settings are not in the answer; a page that still sends them can save, and what it sends of them is dropped”；`e2e/rfc319-ops-backup-restore-cli.spec.ts` 的 OPS-016。说明文件里搜过，只剩 RFC、`STATE.md` 与踩坑里的历史。
- [x] AC-D1：每一种写法带 NUL 都答 422 并点名字段，两种数据库一样；列明的例外照收。
  用例：`rfc746-nul-text-entrances` 六条，两种引擎；每一条路由都装着这道检查：`architecture/rfc746-nul-text-routes`；例外：`routes-clarify`、`routes-cross-clarify`、`rfc234-intent-routes`、`rfc310-pr3-questions`（选项）、`rfc326-review-comment-simplified-anchor`、`rfc326-review-decision-batch`（带 NUL 的原文旁边写意见）、`rfc310-event-center`（webhook）。在编译出来的程序与 PostgreSQL 上逐项走过。
- [x] AC-D2：真的 PostgreSQL 上，输出里带 NUL 的脚本与代理，结局与 SQLite 上一样。
  用例：`rfc746-nul-text-runs` 九条与 `rfc746-nul-text-storage` 七条，两种引擎。走过（PostgreSQL 17）。
- [x] AC-D3：搬库之前列出每一行；选了“换成 `�`”整个搬完；中途停下再续，结果一样。
  用例：`rfc746-source-text-move.integration`“every row is listed, and until somebody has chosen nothing is written to the target”“with the choice every row arrives, and the program goes on with what waited”“a move that stopped in the middle and is resumed ends with the same rows as one that did not”，真的 PostgreSQL；页面 `rfc746-source-text-settings`。走过（PostgreSQL 17）。
- [x] AC-E1：单机与托管、两种数据库的回答一样；拒绝之后一个字节都没变。
  用例：`rfc746-skill-file-names`“46 ways to write a name are written, read and deleted as the one rule says, …”“a name that cannot be, or clashes, is refused and changes not one byte, …”，`rfc746-skill-file-imports`（压缩包、资源包、草稿、融合），两种引擎；规则本身在共享包 `skill-path`。各个系统的磁盘上：`rfc746-skill-names-on-this-disk`，macOS、Linux 与 Windows 都跑过（Windows 是 CI 的 `windows-platform` run 52684418452，两条）。
- [x] AC-E2：存着旧名字的技能照样能用。
  用例：`rfc746-skill-file-names`“old names are read, changed and deleted one by one, and stand in no other file’s way, …”；`rfc746-skill-file-imports`“a skill with old names is exported; the import says which of them it does not take”“two files that a package would give one name are told by name, until one of them is deleted”。
- [x] AC-F：新的页面部分在两种语言、浅色与深色下都看过。
  每个场面四张图：插件“更新”页签六个（检查之前、已经是最新、重新安装之后、有新版本、文件来源、来源没了），记忆五个（审批队列、“对比”、对比的那条已归档、已删除、蒸馏作业的页），设置四个（记忆预算、限额、GC、脚本环境），技能文件四个（重名、只差大小写、含 `..`、改成标准写法），搬库前的清单四个（列出来、代理那一行被拒、能替换的、搬完）。实现门改过页面之后，2026-12-29 又全部重拍、重看了一遍。

## 7. 发版说明

下一次发版时抄进去。先写要人动手的，再逐件写改了什么。

**升级之前**

- 连不上包源、又有脚本节点带依赖的机器：先用旧程序运行 `agent-workflow config set scriptEnvTtlDays 3650`。新版本启动后 30 秒到 1 小时（按天维护的，最多一天），会删掉超过设置的天数（默认 30）没有运行用到的脚本依赖环境，下次用到要重新下载。升级之后也可以填 0（不删）；旧程序不认 0，遇到它不肯启动，换回旧程序之前先改成大于 0 的数。
- 安装脚本里有 `config set gitFetchOnReuse`、`largeOutputThresholdBytes`、`defaultPerTaskMaxDurationMs`、`defaultPerTaskMaxTotalTokens` 的，删掉那几行：不认识的键从此报错，退出码 1。
- 拿 `POST /api/plugins/:id/upgrade` 当“重装”用的脚本，改用 `POST /api/plugins/:id/reinstall`；看有没有真的升级，读回答里的 `outcome`。

**插件**

- 没有新版本时点“升级”不再重装一遍，会说已经是最新，已装的文件和时间都不变。想重装，用新的“重新安装”，不必先检查更新；它装的是来源现在给出的那一份，换了版本会写出前后两个版本。
- 装不上时写得出 npm 自己说的原因；来源连不上时不再留下装了一半的目录。

**记忆**

- 审批队列里“更新”“重复”“冲突”三种候选都有了“对比”，和已有的那条并排看，可以直接“批准并取代”；不能取代时写明为什么。升级之前就在等审批的候选没有这个按钮。
- 新建和编辑记忆时，仓库一栏重新显示地址；同名的代理和工作流能分得开。
- 读一条记忆（接口与 MCP）、以及带正文的列表，多一个字段 `referenceMemoryId`。

**设置**

- “每次运行给代理多少记忆”（`memoryInjectionBudget`）真的生效了，“设置 → 系统 Agent”里可以改，从下一次代理运行开始。以前在配置里写过这一项的安装，升级后就按写的数给；不想要的，在页面上改掉，或运行 `agent-workflow config set memoryInjectionBudget null`。所有范围合计最多 64 KB（Windows 上最多 24,000 个字符），放不下时按代理、工作流、仓库、仓库组、全局的次序截断。
- 安装记录丢了或坏了的脚本依赖环境，下次用到时自己恢复。
- 去掉四个从来没有作用的设置（名字见上）。旧配置照样能读，下次保存时消失。任务的时长与 token 上限在启动时填，不填就不限。

**看不见的 NUL 字符**

- 接口（含 MCP）送来的文字里有 NUL（U+0000）时，一律答 422 `text-nul-character`，写明是哪个字段、在哪里，什么都不写。从前 SQLite 照存，PostgreSQL 答 500。webhook 与平台事件照收；页面带回来的已有原文也照收，存成 `�`。
- 脚本、代理、模型写出来的文字里有 NUL，或输出恰好在一个表情符号中间截断：任务照常收场，那个字符存成 `�`。从前在 PostgreSQL 上，任务会一直停在“运行中”，或者被判失败、看不到脚本自己的报错。
- 从 SQLite 搬到 PostgreSQL 之前，先列出存不下的文字在哪张表、哪一行、哪一列（页面与 `db preflight`，查到时退出码 1）。在页面上改掉，或者选“把这些字符换成 `�` 再搬”（`db migrate --replace-nul`，原库不动）；代理、工作流、工具服务、插件与运行时的文字换不得，只能在页面上改。

**技能文件的路径**

- 单机与托管是同一份规则：`./a.md`、`a//b.md`、`a\b.md` 都收，存成 `a.md`、`a/b.md`。不收：含 `..` 的、以 `/` 或盘符开头的、一级超过 255 字节或整条超过 1,024 字节的。单机上，磁盘放不下的名字也写明拒绝。
- 同一个技能里，一个名字不能既是文件又是文件夹，两个名字不能只差大小写或字符编码方式。macOS 上写 `readme.md` 不再悄悄盖掉 `README.md`。
- 从前存下的这类名字照常能读、能改、能逐个删除。文件与文件夹同名的要删两次：先文件，后文件夹。含有这类名字的技能，导出的包不能再导入，先在原来的技能里改名。
- 文件夹里最后一个文件删掉以后，文件夹一起消失。导入压缩包时，只有带坏名字的那个技能不能导入，别的照常。

**换回 v0.20.1**：照常打得开。队列里若还有一次工作树清理，那一次会记为失败，下一次照常。升级那一刻还开着的旧页面，刷新一次再用。
