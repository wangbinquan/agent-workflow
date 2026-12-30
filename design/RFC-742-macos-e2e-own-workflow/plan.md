# RFC-742 实施计划

路径约定与 [design](./design.md) 相同：`WF` = `.github/workflows`，`CI` = `scripts/ci`，`BT` = `packages/backend/tests`。行号以提交 `5db8247e9` 为准。

## 1. 前置

- 设计门通过，发现折入三份文档。
- 用户确认 [proposal](./proposal.md) §4.4 的 13 件（§4、§5 里“已告知用户”为“否”的各条，去掉了重复）。**确认之前不改工作流、脚本、用例，也不改 `CLAUDE.md` 与 `AGENTS.md`。**
- 不依赖别的 RFC。

一个 RFC，全部实现与用例写完之后集中验证一次。

## 2. 任务

| 编号 | 内容 | 依赖 | 做完的样子 |
| --- | --- | --- | --- |
| **RFC-742-T1** | 三件套；登记 `design/plan.md` 索引与 `STATE.md`；设计门；用户确认 | — | §1 的条件满足 |
| **RFC-742-T2** | `CI/classify-ci-changes.ts` 导出与参数化（design §2.6），主 CI 的请求地址与分档不变 | T1 | 现有分档用例的断言不改 |
| **RFC-742-T3** | `CI/macos-e2e.ts` 的 `decide` 与 `evidence`（design §2.3～§2.6）；新用例的历史表、不变量、输出的名字与退出码；脚本分类清单、批池清单 | T2 | design §8.1 的表逐行有用例 |
| **RFC-742-T4** | `WF/e2e-macos.yml`；主 CI 去掉作业、输出与三处判定（design §2.1、§3.1）；相应用例 | T3 | 步骤与今天的作业逐项对得上 |
| **RFC-742-T5** | 耗时统计：`WF/ci-timings.yml` 五处计数，`CI/workflow-source.ts` 与 `CI/refresh-e2e-timings.ts`（design §3.2）；相应用例 | T4 | 新旧两种运行都判断正确 |
| **RFC-742-T6** | 发版：`WF/release.yml` 的新作业与 `publish` 的依赖（design §4）；相应用例 | T3 | 没有证据就不发布 |
| **RFC-742-T7** | 值守规则写进 `CLAUDE.md` 与 `AGENTS.md`；比对两份的用例 `BT/rfc742-oncall-rule-text.test.ts`，登记进文档检查的两份名单；§4.3 的其余文档 | T3～T6 | 现行说法没有互相冲突的；§4.3 末尾的搜索逐行看过 |
| **RFC-742-T8** | 集中验证（§5） | T2～T7 | 全绿或逐条归因 |
| **RFC-742-T9** | 实现门（独立只读检视，只审功能），修发现并复验 | T8 | 结论写进 design §11 |
| **RFC-742-T10** | 发布；按 design §9 的六步看真实运行，填运行号；索引与 `STATE.md` 标 Done | T9 | 第 1～5 步有运行号；本 RFC 最后一个改了非文档文件的提交，`evidence` 退出 0 |

## 3. 提交与推送

直接在 `main` 上，没有 PR 拆分。

- T2～T6 必须**一次推上去**。只推 T4 不推 T5，耗时统计会坏；新工作流先上、主 CI 的作业后删，中间每次推送要两台 macOS 机器。
- T7 里 `CLAUDE.md` 与 `AGENTS.md` 的改动与 T4 同一次推送：规则里写的命令和工作流那时才存在。
- 落地的推送碰了 `ci.yml` 与 `ci-work.yml`，主 CI 走完整档（`CI/classify-ci-changes.ts:137-138`）。
- `e2e/README.md:41` 与 `playwright.config.ts:19` 两处片数**不随落地推**，留到 `e2e-macos` 第一次真正通过之后。它们会要求跑 macOS，design §9 第 4 步没有现成的运行可用时就用这一次。推了它们之后，本 RFC“最后一个改了非文档文件的提交”就是这一个，T10 核对它。

**与正在进行的改动的交叠**（2026-12-25）：`BT/rfc705-ci-wave5-consolidation.test.ts`、`docs/audit-backlog.md`、`STATE.md` 与 RFC-294 的 `plan.md` 在共用的工作树里有未提交的修改（发布升级夜跑的 Windows 浅克隆那一件）。后落地的一方在对方的版本上改，逐段核对，原样保留对方的行。

## 4. 要跟着改的清单

### 4.1 旧用例

| 用例 | 改什么 |
| --- | --- |
| `BT/rfc615-ci-calculation-admission.test.ts` | `:35-43` 两份名单去掉 `e2e-macos`；`:206-262` 13 组 → 12 组、去掉 25 分钟的特例、18 → 17、26 → 25；`:515-530` 加新脚本；`:566-589` 加 RFC-690 那份历史名单 |
| `BT/root-test-entrypoint.test.ts` | `:505-513`、`:657-685` 平台表去掉 macOS，macOS 的断言改读新文件；`:988-1002` 时限表去掉一行，另加新工作流两个作业的时限；`:1098-1113`、`:1148` 的条件与 `needs` 断言改读新文件；`:1172-1184` 去掉一项 |
| `BT/rfc690-ci-zero-loss-consolidation.test.ts` | `:224-252` 改读 `e2e-macos.yml`（没有 matrix，有 `needs: decide`），并断言 `ci-work.yml` 里没有 `e2e-macos` |
| `BT/rfc705-ci-wave5-consolidation.test.ts` | `:193-204` 主 CI 只剩两个作业；macOS 的缓存条件改读新文件，写法是 `needs.decide.outputs.e2e_only` |
| `BT/ci-e2e-timing-refresh.test.ts` | `:676-737` 当前拓扑改为 4 / 0 / 2，4 / 1 / 2 移到历史；`workflowFixture`（`:1022-1050`）片数为 0 的平台不写那个作业；加“没有 `e2e-macos` 键才记 0”。`:499-573` 的断言不改：那组夹具是 3 / 3 / 4 与 3 / 4 / 4，去掉 macOS 后仍须报错 |
| `BT/rfc632-ci-parallel-and-acceleration.test.ts` | `:944-1155` 按改后的真实名单喂，保留旧形状；`:1112-1119` 的“有一个跨系统作业跑过”改用 Windows；`:1122-1129` 的反例改成只剩 1 个；`:516-521` 的构造随类型扩展复核 |
| `BT/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts` | `:1420-1431` 加一份历史名单，标题里的 4 改 5 |
| `BT/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts` | `:732-737` 数目 10 → 11（`:735`）、13 → 14（`:737`） |
| `BT/rfc627-backend-shard-planner.test.ts` | `:142`、`:158-159` 文档检查的后端用例 18 → 19 |
| `BT/rfc631-ci-batch-and-tiering.test.ts` | `:329` 18 → 19 |
| `BT/rfc627-ci-change-classification.test.ts` | 加三条：主 CI 的请求地址不变；新脚本与新工作流都落在普通档；`:361-367` 的构造随类型扩展复核 |
| `BT/architecture/rfc319-ci-topology.test.ts` | 加一条：新工作流排除 `@nightly` |
| `.github/scripts/release-upgrade.test.ts` | `:422-428` `publish` 依赖三个作业；新作业同样不碰正式资产。主 CI 不跑这个文件，新用例里另有一条断言 |

读过、预计不用改：`BT/ci-playwright-runner-image.test.ts`（只管 Ubuntu）、`BT/rfc349-postgresql-hosted-evidence.test.ts`、`BT/architecture/rfc359-w8-ci-dual-engine-wiring.test.ts`（只看后端作业与后端 macOS 夜跑）、`BT/rfc276-runtime-hardening-deprecation.test.ts:121-140`（扫 `CLAUDE.md` 的几个词，规则原文没有用到）。
`BT/ci-backend-timing-refresh.test.ts` 从 `CI_WORK_JOB_IDS` 取名单，会跟着变。

### 4.2 账本与清单

design §10 那张表，含文档检查的两份名单。两个新用例用 `bun run sync:backend-pool` 登记，写完看差异只有自己的行。

### 4.3 文档

| 文件 | 改什么 |
| --- | --- |
| `CLAUDE.md:12`、`AGENTS.md:12` | 第 4 条，design §5 的原文 |
| `CLAUDE.md:45` | RFC 标 Done 之前先查 macOS 证据，指向第 4 条的最后一条 |
| `CLAUDE.md:81-82` | 主 CI 的覆盖面写明 macOS 端到端在 `e2e-macos`；“等待其自行修复”后面指向值守规则 |
| `CLAUDE.md:217-220` | 发版前先查证据 |
| `docs/release-upgrade-rollback.md:36-47`、`:67-71` | 发版流程多一道检查，缺证据时怎么补；上一次通过之后有过前端改动时要先手动触发；提交与 tag 一起推时要等 macOS 跑完再重跑；推 tag 的命令前加核对命令 |
| `docs/dev-gotchas.md:7-9`、`:60` | “他人的等待其自行修复”后面补值守规则 |
| `docs/dev-gotchas.md:5842` | 叫人用重跑判断偶发，改为指向值守规则 |
| `docs/dev-gotchas.md:9742-9800` | 保留怎样认出没跑起来；`:9772-9779` 的重跑写明：macOS 端到端平时只登记，收口或发版缺证据才补跑 |
| `docs/dev-gotchas.md:10516` | 同样的限定。**只限 macOS 端到端**，这一条里夜跑的处置不动 |
| `docs/dev-gotchas.md:10446`、`:10518` | 前者把 `e2e-macos` 列在主 CI 的普通档；后者以“macOS 没分到机器”说明升档。改成现状。`:10445` 写的“23 个后端文档契约测试”也已过时（今天 18 个，改后 19 个），一并改对 |
| `docs/dev-gotchas.md:10529`、`:10532` | 前者叫人重跑没有日志的作业，加同样的限定：macOS 端到端按值守规则。后者说被跳过的端到端矩阵“macOS 与 Windows 各一条”，改后主 CI 只剩 Windows 一条 |
| `docs/audit-backlog.md` 开头的写法规范（`:5-8`） | 加一条总的说明：偶发失败与两条 macOS 夜跑按值守规则：不挂在某个会话名下，同一条 7 天内第二次出现由撞上它的会话修；下文旧条目里“归属待定”“owner 待定”“等作者会话”凡属这两类，以这一条为准 |
| `docs/audit-backlog.md:10`、`:45`、`:47`、`:51` | 归属已定，按值守规则：不挂在某个会话名下，同一条 7 天内第二次出现由撞上它的会话修 |
| `docs/audit-backlog.md:31-32` | `ci-work.yml` 的 `e2e-macos` 与 20 分钟都已过时，改指新文件与 25 分钟 |
| `docs/audit-backlog.md:60`、`:64` | “等 RFC-701 那段用例的作者会话处理”改为按值守规则：不挂在某个会话名下，同一条 7 天内第二次出现由撞上它的会话修 |
| `docs/audit-backlog.md:6004` | macOS 端到端贴着 20 分钟时限、“按环境性红记录、不重跑”：已过时。今天是 1 片、25 分钟（`WF/ci-work.yml:1667-1670`），跑起来之后超时算真红，指向值守规则 |
| `docs/audit-backlog.md` 各条偶发失败：标题 `:102`、`:122`、`:130`、`:136`、`:150`、`:158`、`:6264`；归因与待办 `:43`、`:106`、`:109`、`:116`、`:118`、`:126`、`:134`、`:143`、`:156`、`:168`、`:2502`、`:6173` | “归属待定”“owner 待定”改为按值守规则：不挂在某个会话名下，同一条 7 天内第二次出现由撞上它的会话修；其余内容不动 |
| `docs/audit-backlog.md` 不改的 | `:66-90` 已修好并关闭；`:6177-6187` 已修好；`:111`、`:115` 的 Windows 浅克隆不是偶发，用户已另行指定；`:6432` 用户已另行指定；`:6424`、`:6430` 不是红格；带日期的再现记录 |
| `WF/e2e-cross-os-nightly.yml:3`、`scripts/run-e2e-shard.sh:2-3`、`CI/e2e-shards.ts:11-14` | 注释里的位置与片数（现写 macOS 2 片，今天已是 1 片） |
| `e2e/README.md:41`、`playwright.config.ts:19` | 片数早已过时，改对。单独推，见 §3 |
| RFC-294 `proposal.md:352`、`:365` | R25、R31 写上处置：用户 2026-12-25 指定，RFC-742 落地 |
| RFC-294 `plan.md:2074` | “仍等用户”里去掉 CI 环境性红格的 owner，写明答复与去处 |
| `design/plan.md`、`STATE.md` | T1 登记，T10 收口；`STATE.md` 里“仍等用户”的那几处同步 |

写完之后再搜一遍，逐行看还有没有漏的现行说法：

```bash
/usr/bin/grep -nE '归属待|归属不明|归属依据不足|归属未|owner ?待|没有 owner|作者会话|由维护 CI 的会话|自行修复|gh run rerun' docs/audit-backlog.md docs/dev-gotchas.md docs/release-upgrade-rollback.md
```

`design/plan.md` 里历史 RFC 的描述、RFC-294 的历次对账记录都是当时的事实，不改。

## 5. 验证

写完全部代码、用例与文档之后集中做一次：

- **静态**：四个包的类型检查；`lint`（`--max-warnings 0`）；格式检查（含 `WF`）；`design/` 的本地链接。
- **用例**：两个新用例与 §4.1 的全部文件；`.github/scripts/release-upgrade.test.ts`；文档检查那一组（`WF/ci.yml:118-151` 列着，含新登记的一个）。
- **守卫全集**：`BT/architecture/` 整个目录，加三份语料守卫名单。
- **种回缺陷**，各要有用例红：把跳过的绿当基线；把步骤数 0 的当基线；只查 `event=push`；`ci-timings.yml` 的计数改回 5 与 3；`publish` 去掉新依赖；作业改名；`jobs.decide.outputs` 里的 `run` 改名；macOS 作业的条件改回 `== 'true'`；`evidence` 接口失败时退出 0；`evidence` 抛异常时退出 1；“被顶掉”与“判断作业失败”调换先后；只改 `CLAUDE.md` 一份。
- **搬步骤对照**：把旧作业与新作业的步骤各自解析出来，换掉 design §2.1 说的两类表达式之后逐项比较，差异应为空。这是一次性的核对，不入库。
- **真实接口的只读核对**：用今天主 CI 的几次运行喂 `describeRun`，至少含一次通过、一次步骤数 0。

数据库、前端、黄金语句都没有改动，不另跑全量，由落地那次完整档的主 CI 覆盖。

## 6. 验收清单

2026-12-27 逐条核对。用例只写文件名，省去 `.test.ts`，没有写目录的都在 `BT` 下；它们随落地那次推送在主 CI 52158334986 里跑过并通过（`.github/scripts` 那一份主 CI 不跑，见 design §8.2；引用的那一条收口时在本机单独跑过，通过）。

- [x] AC-1：每次推送与手动触发都有 `e2e-macos`；没有路径过滤与 PR；检查内容与今天相同。
  用例：`rfc742-macos-e2e-workflow`“every push to main and a manual start trigger it, with no path filter and no pull request”“the macOS job still builds, smokes and runs the OS-core tier as it did in the main CI”。真实运行：2026-12-27 从落地到 `1aa5892c7` 的 6 次推送各有一次 `e2e-macos`，同一段时间手动触发 2 次（52164236299、52169811317）。2026-12-27 把 `c8b5683e0` 之前 `ci-work.yml` 里的作业与 `e2e-macos.yml` 的作业逐步比对：各 18 步，换掉 design §2.1 说的两类表达式之后没有差异，时限与环境变量也相同。
- [x] AC-2：主 CI 没有 macOS 作业；Windows、Linux 仍必过。
  用例：`rfc615-ci-calculation-admission`“the terminal gate neither names nor needs a macOS result, and still fails on every bad Windows result”“the actual required Bash script enforces exact standard-mode expectations…”（后一条逐个把该跑的作业换成没有跑，Linux 的在内）；`rfc690-ci-zero-loss-consolidation`“T3 (P0-6)…”（`ci-work.yml` 里没有一处 `macos-latest`）。真实运行：主 CI 52158334986 绿，30 个作业里没有 macOS。
- [x] AC-3：基线只认 macOS 作业真的成功。
  用例：`rfc742-macos-e2e-workflow`“a green run whose macOS job was skipped is neither a baseline nor evidence”，与“product change …, then documents only: runs, and there is no evidence”一组（没分到机器、用例失败、超时、被顶掉、判断作业失败）。真实运行：52167569049 的基线是真正通过的 52164236299，不是更近的、显示绿而被跳过的 52166785142。
- [x] AC-4：没跑成之后只推文档会补跑；通过之后只推文档会跳过。
  真实运行：52167569049（补跑）、52166785142（跳过），见 design §9 第 4、3 步。用例：`rfc742-macos-e2e-workflow`“product change passed, then documents only: skips on that pass…”与上一条那一组。
- [x] AC-5：没有基线、查询出错、判断结果没传到时照跑。
  用例：`rfc742-macos-e2e-workflow`“no run yet: runs, and there is no evidence”“a failing API or git means run for decide and "unknown" (2) for evidence”“a git that did not finish is an error, never a "no"”“every output has one name from the script to the macOS job, and a lost one means run”；条件在 `.github/workflows/e2e-macos.yml:70`。真实运行：52158334823 因没有基线而跑。
- [x] AC-6：两种跳过的说明分得清，带基线。
  用例：`rfc742-macos-e2e-workflow`“the two kinds of skip read differently, and both name the baseline”。真实运行看到的是“没有影响端到端的改动”这一种（52166785142）；“只有前端改动”那一种只由用例证明。
- [x] AC-7：`evidence` 的三个退出码（程序出错是 2）与各种状态；不改动本机克隆。
  用例：`rfc742-macos-e2e-workflow`“evidence exits 0, 1 or 2; a missing argument and an error of the program are 2, never 1”“the report names the state of each run, links it, and says how to get a pass”“evidence never fetches into the clone it reads”，以及起真实进程的“evidence exits 0 for a pass and 1 without one…”“evidence exits 2 when GitHub does not answer, and when git was killed”。真实的 GitHub 上看到过 1 与 0（design §9 第 2 步）。
- [x] AC-8：主 CI 的分档与查询不变。
  用例：`rfc627-ci-change-classification`“the main CI asks for its completed pushes under an unchanged address”“RFC-742: a git that did not finish gives the main CI the same answer as an exit code of 1”；这份文件原有的断言一行没有改（`c8b5683e0` 对它只加 92 行）。
- [x] AC-9：耗时统计对新旧运行都正确；macOS 耗时保留。
  用例：`rfc632-ci-parallel-and-acceleration`“RFC-742: a main CI run without a macOS job is recognised, and one job fewer is not”（旧形状在它前面的用例里）；`ci-e2e-timing-refresh`“4/0/2 (current) os-core CI refresh keeps every macOS weight of the base and rejects a macOS artifact”“4/1/2, the main CI with one macOS shard, is still read from the workflow of its commit”。真实运行：从落地到 `1aa5892c7` 的 6 次推送，主 CI 之后，“CI timing refresh”6 次都成功；其中没有“只改用例”或“只改前端”的推送，那两种只由用例证明（design §9 第 6 步）。
- [x] AC-10：没有证据不发布。
  用例：`rfc742-macos-e2e-workflow`“publishing waits for the evidence check, and nothing turns its exit code into a success”；`.github/scripts/release-upgrade.test.ts`“release re-runs have no public asset mutation before all upgrade gates pass”。`publish` 的依赖在 `.github/workflows/release.yml:230`。还没有真实的发版走过它（§7），按 proposal §7 末尾不挡收口。
- [x] AC-11：两份规则一字不差，只改一份的推送自己就红；没有冲突的现行说法。
  用例：`rfc742-oncall-rule-text`“CLAUDE.md and AGENTS.md carry the same item 4, with its five bullets and the evidence command”，它在文档检查里（`.github/workflows/ci.yml:137`），只改文档的推送也跑。2026-12-27 收口时把 §4.3 末尾的搜索重做一遍，36 处命中里没有与规则冲突的现行说法：其余是带日期的旧记录、已修好的条目、`docs/audit-backlog.md` 开头第 3 条已经说明以规则为准的旧词，和不是红格的待办。
- [x] AC-12：每一项收缩都有用例。
  对应关系在 design §8.2。L1：AC-2 的第一条；L2、L3：`rfc742-macos-e2e-workflow`“the main CI has no macOS job left to run”“a manual run always runs, passes like any other, and counts afterwards”，与 AC-1 的第一条；L4：AC-9 的“4/0/2 (current)…”；L5：AC-10 的两条。
- [x] AC-13：真实运行的证据，design §9 第 1～5 步有运行号。
  落地那次推送：主 CI 52158334986 绿、没有 macOS 作业；真正通过：52164236299、52169811317；没跑成之后只推文档仍判定要跑：52167240934 之后的 52167569049。
- [x] 用户确认了 proposal §4.4 的 13 件。
  用户 2026-12-25 答复「按建议落地」，记在 `STATE.md`“用户答复「按建议落地」”一条的第 2 件。
- [x] 设计门与实现门的结论写进 design §11。
  §11.1（2026-12-25）、§11.2（2026-12-27）。

## 7. 落地之后还开着什么

不属于本 RFC 的验收。值守规则生效之后，偶发失败不挂在某个会话名下：第一次见到，由推送的会话登记；同一条 7 天内第二次出现，由撞上它的会话修。下面只列已知的几件现在怎样，不是派给谁的活。

还开着的：

1. `rfc398-rfc349-finalize` 挂满 180 秒（`docs/audit-backlog.md`“迁移层 rfc398-rfc349-finalize”一条）：12-18 与 12-23 各一次，同一种报错。`7ba9bd006` 加了诊断，原因仍未查明；再现时照那一条的读法看停在哪一步。
2. 两条 macOS 夜跑：每次红先查清是没分到机器还是用例失败，后一类按上面的规则修。
3. 其余登记过、还没有处置的偶发失败，以 `docs/audit-backlog.md` 为准。
4. design §9 的第 6 步：“只改用例”或“只改前端”的推送之后，耗时统计工作流要成功。到 `1aa5892c7` 为止还没有遇到这两种推送，遇到之后把运行号补进那张表。（2026-12-28：遇到了“只改用例”的一次，耗时统计成功，运行号已补进那张表。）
5. 第一次真的经过 `macos-e2e-evidence` 那道检查的发版：核对它放行或拦下，与对同一个提交运行 `evidence` 的结果一致，运行号补在 design §9。最近一次发版是 v0.20.1（2026-12-04），在它加上之前。
6. 规则原文有五处等用户定，各附建议，列在 `STATE.md` 本 RFC 那一条；定下之前按原文执行。（2026-12-30：用户「都按建议」，五处都已改进 `CLAUDE.md`，前四处同时改进 `AGENTS.md`；逐处见 design §5 末尾。）
7. 推送触发的 macOS 作业，开头几次没有一次跑成。2026-12-27 从落地到 `1aa5892c7`，推送触发 6 次：1 次按设计跳过；5 次判定要跑，其中 4 次排队约 15 分钟没分到机器，1 次由本会话为 design §9 第 4 步特意取消。同一段时间手动触发 2 次，都分到了机器并通过，从排队到开跑分别是 2 秒与约 5 分钟。
   次数太少，看不出与触发方式有没有关系，原因没有查。往后若仍是这样，收口与发版的证据就主要靠手动触发。

起草时列在这里、已经修好的：

- 前端澄清草稿的保存漏进下一个用例（12-16 至 12-23 在主 CI 上出现 5 次）：`f7144c352`。
- `rfc287-t13-deferred-prep` 的两个用例：`7ba9bd006`。
