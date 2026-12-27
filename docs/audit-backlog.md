# 审计 backlog 与未决项（多人协作）

> 全仓各专项审计的**索引 + 未决项**，从个人 memory 汇入代码仓供全体可见。大多数审计有独立报告在 `design/*-audit.md`；本文件是总览 + 承载**没有独立报告的发现**（尤其权限/安全审计）。改动前重读对应 `file:line` 确认未被并发 session 动过。

## 本文件的写法规范（2026-08-15 实撞后立）

1. **登记前先按「症状关键词」搜本文件，不是只搜 `flaky` / `间歇` 这类分类词。** 实撞：一条 `intent-builder` e2e 红被当成新发现登记，而 08-14 的 webkit nightly 条目里**早已一字不差记着同一形态**（「按钮从未出现，不是 detach」）——登记者 grep 的是 `flaky|间歇`,没 grep `intent-builder`。**判据**:用**失败用例的文件名 / 症状原文**搜一遍再动笔;命中既有条目就**补进那条**,不另起——同一件事散成两条，下一个人只会读到其中一条，而那条可能恰好是写错的那条。
2. **「说明还有 X 未解」「疑似还有 Y」「未追」这类措辞是待办，不是免责声明。** 要么**当场追一步给出结论**,要么显式写成一条带 owner 的待办;不允许只留一句观察就翻篇。实撞：08-14 写下「说明该 spec 至少还有第二个竞态未解」后没往下追——而当时查明它**只需要看一眼那个按钮的渲染条件**;代价是 08-15 撞上时从零重建全部上下文（拉 trace、逐条比对 actionability 日志、翻前端条件渲染),外加一条写错方向的 backlog 又返工。**悬案的成本从来不是「留着不管」，是下次撞上时重建上下文，而重建的人未必是当初写下线索的人。**

## CI 环境性红格：git 后台维护抢锁、两个 PostgreSQL 用例贴着超时上限、system-mocks 孤儿进程（2026-12-06 登记，归属待用户指定）

**现象**（RFC-294 2026-12-06 对账 F36：22 个后继里 5 个的 exact-SHA 首跑不绿，其中 4 个属下面这几类；只重跑失败作业通常转绿）：

- `packages/backend/tests/rfc258-file-symbols.test.ts:211`、`packages/backend/tests/clarify-review-combination-scenarios.test.ts:223`：`cpSync` 复制一个活动的 git 仓库时，git 的后台维护
  在中途删掉 `.git/objects/maintenance.lock`，复制报 ENOENT（RFC-657 的 run 47616933534、RFC-658 的 run 47625640524）。
- `packages/backend/tests/rfc395-v2-integration-restart.test.ts`（[postgresql]，CI 上 15～28 s、上限 35 s；超时 36.3 / 35.9 / 36.4 s）与
  `packages/backend/tests/rfc395-v2-integration-research.test.ts`（[postgresql]，11.6～17.7 s、上限 25 s；超时 27.2 s）。本机对拍新旧代码无差别。
- `packages/system-mocks/tests/dev-auth.test.ts:563`：孤儿服务 20 s 后仍在（RFC-658 的 run 47625640524）。

**同日再现**（2026-12-06 登记之后）：RFC-660 修复提交 `7e61b562f` 的 run 47653613147 迁移分片 8/8 在 20 分钟作业时限处被取消（平时 6～8 分钟，日志无法下载，
同用例同生产代码在父提交上 7.6 分钟通过）；RFC-662 修复提交 `87dc4fc49` 的 run 47666529548 迁移分片 2/8 `rfc395-v2-integration-restart` 超时（35.8 s）。
2026-12-08：RFC-666 提交 `1b90d456` 的 run 48199722573 `system-mocks` 的“孤儿服务退出而不是一直占着端口”超时（20.8 s；该提交不碰 `system-mocks`）。都只重跑失败作业。
2026-12-09：macOS Playwright e2e 分片 1/2 两次没分到 runner——作业没有任何步骤、`runner_name` 为空，排队约 15 分钟后被取消，`full-ci` 记为 abandoned、`CI required`
随之红，同一 run 的其余作业全绿：RFC-671 提交 `124b9307` 的 run 48266775717（重跑失败作业后该分片 22 步跑完通过）、RFC-675 提交 `75bbbf09` 的 run 48311106189。
与下文 2026-11-23 的“分片跑满 20 分钟时限”不同：这次作业根本没开始，红与提交内容无关。
同日第三次：RFC-676 提交 `dfcc4d73` 的 run 48324541190 里 macOS 的“构建生产二进制 + e2e 产物”作业同样没分到 runner（无步骤，14:30:08 排队、14:45:09 被取消，
恰 15 分钟），依赖它的 macOS e2e 分片因此都没跑。三次都在 macOS 作业上、都是排队整 15 分钟后取消——像是有一处 15 分钟的排队时限，待维护 CI 的会话查证。
同一 run 的第 2 次尝试：macOS 构建分到 runner 跑完（20 步），两个 macOS e2e 分片又各排队约 15 分钟、无 runner 被取消（14:47:12 → 15:02:13）；第 3 次尝试 macOS e2e 分片 2/2
分到 runner 并通过，分片 1/2 仍无 runner、排队 15 分钟后取消（15:03:28 → 15:18:29）。被取消的作业都是 0 步、空 runner 名——作业从未执行，不是用例红。
第 4 次尝试分片 1/2 仍无 runner（15:20:36 → 15:35:37 取消）；第 5 次尝试分到 runner 并通过，run 转绿（29 成功、3 跳过）。其后 RFC-662 时限修复提交 `8e7ceabf` 的 run 48340409969（两次尝试；其余 17 个作业含后端四分片全绿）、文档提交 `5b58ce67` 的 run 48343493156 的 macOS 构建作业同样无 runner（0 步，排队 15 分钟后取消），未再重跑，等后继提交的 CI 作后继证据；其后 `cfcbdeb6` 的 run 48366106937 第 1、2 次尝试 macOS 构建同样无 runner，第 3 次分到 runner、全绿（21 成功）；后者另有
`system-mocks` 的“孤儿服务退出而不是一直占着端口”超时（20.8 s，同上文 12-08 一条；该提交只改 `design/`、`docs/` 与 `STATE.md`）。macOS e2e 作业自身的时限是 20 分钟（`.github/workflows/ci-work.yml` 的 `e2e-macos`），
取消发生在排队 15 分钟处，不是作业时限。
2026-12-10：RFC-682 提交 `da32c89e` 的 run 48562226060 迁移分片 5/8 `rfc395-v2-integration-research`〔postgresql〕超时（26.9 s，上限 25 s）；同一用例〔sqlite〕4.9 → 17.3 s，
同分片 193 个 ≥1 s 的用例对 RFC-681 的 run 48508062779 中位慢 1.5 倍——runner 整体变慢；该用例的导入闭包（775 个文件）不含该提交改动的源文件。只重跑失败作业，
第 2 次〔postgresql〕7.1 s 通过。
同日：RFC-683 提交 `91f9053c` 的 run 48625235633 `system-mocks` 的“孤儿服务退出而不是一直占着端口”超时（20.9 s，`state=Sl`；该提交不碰 `packages/system-mocks`，system-mocks 也不取 backend 代码）；同一 run 的 macOS Playwright e2e 分片 2/2 没分到 runner（0 步、空 runner 名，19:13:48 排队、19:40:08 取消），`full-ci` 记为 abandoned。未重跑，以修复提交的 CI 作后继证据（该 run 另有一格红属 RFC-683 本身：删 `clarify/seal.ts` 后 RFC-395 research 的 Markdown 链接失效，已修）。
同日修复提交 `0189a0ac` 的 run 48631540072：macOS“构建生产二进制 + e2e 产物”没分到 runner（0 步、空 runner 名，19:44:02 排队、19:59:05 取消，整 15 分钟），依赖它的 macOS e2e 都没跑；同一 run 后端 4/4 分片的 `rfc363` 一例见下文该用例的条目。
**夜跑（`backend-full-nightly`，全量双引擎 + 覆盖率插桩，CI 默认用例时限 15 s）连续三晚红**，两类：
- RFC-662 守卫 `packages/backend/tests/rfc662-transport-neutral-error-categories-boundary.test.ts` 的 AC-3 负对照（整树普查跑两遍）：10.1 s（12-07 过）、15.9 s（12-08 超时，
  run 48062054195）、15.5 s（12-09 超时，run 48318582180）。属本会话（RFC-662 的作者会话），已自行修复：两个整树普查用例给显式 60 s 时限（同其他整树扫描守卫）。
- `packages/backend/tests/lifecycle-property.test.ts` 的“RFC-053 PR-A T1h … after any sequence of 1-8 events, R1/R2/T1/U1 hold”〔postgresql〕：7.7 s（12-06 过）、15.2 s（12-07 超时，
  run 47804059770）、15.2 s（12-08 超时，run 48062054195）、8.7 s（12-09 过，含其间全部提交）。随机序列的属性用例，耗时随种子与 runner 负载波动，看不出哪次提交使它变慢——
  **归属依据不足**，未认领、未改；可选处置是按实测给显式时限或固定种子。

**影响**：后继的退出门证据越来越多落在“重跑后的绿”上；CLAUDE.md 文首第 4 条的“等责任 session 自修”无人执行（作者会话已不活跃）。

**待办（owner：用户指定）**：按“不走 RFC：测试稳定性修复”一次处理——例如在用例环境里关掉 git 自动维护（`GIT_CONFIG_COUNT` 注入 `maintenance.auto=false`、`gc.auto=0`），
按实测放宽或拆分两个 PostgreSQL 用例，查明孤儿服务为何不退出。

2026-12-09（RFC-294 对账 [review-2026-12-09](../design/RFC-294-backend-layered-target-architecture/review-2026-12-09.md) F43、R31）：RFC-660～679 二十个后继里 7 个的 exact-SHA 证据落在重跑或
后继提交上；上面各类仍在复现，另多了 macOS 作业排队整 15 分钟无 runner 被取消一类（本条上文 2026-12-09 的记录）。owner 仍未指定，已在当前会话再次提请用户指定；
macOS 一类先查清是 runner 配额、并发槽还是某处排队时限。

2026-12-16（RFC-294 对账 [review-2026-12-16](../design/RFC-294-backend-layered-target-architecture/review-2026-12-16.md) F54）：system-mocks 孤儿服务一类已由 RFC-690 的 `aadcbfe68`（消除 dev-auth 孤儿看门狗的启动竞态）修复，本窗口其后的红 run 里没再出现（抽样 9 个红 run）；macOS 作业没分到 runner、0 步取消在本窗口后继的主 CI 上又出现 4 次（另有 2 个夜跑），PostgreSQL / macOS 的时限类 2 次。owner 仍未指定（R31）。其后 RFC-711 提交 `b86b5040` 的 run 49804775764（完整档）：macOS Playwright e2e 分片 1/1 没分到 runner（0 步、空 runner 名，13:12:45 排队、13:27:46 取消，整 15 分钟），`full-ci` 记为 abandoned、汇总作业 `CI required` 随之红，其余 26 个作业全过；未重跑，以后继提交的 CI 作后继证据。RFC-712 提交 `da651cdf` 的 run 49859283147（完整档）：迁移分片 5/8 的 `rfc602-code-history-index-upgrade`〔postgresql〕“version 3 upgrades to head…”超出 60 秒用例时限（61.4 秒；同文件 version 2 用了 43.4 秒，整文件 154.5 秒，计时表记 121 秒——runner 慢约 28%；其后的“RFC-395 fixture connection is closed”是超时的连带），该用例的静态导入闭包（261 个后端文件）与该提交改动的 82 个后端文件无交集；同一 run 的 macOS Playwright e2e 没分到 runner（0 步、空 runner 名，17:27:37 排队、17:42:38 取消）。未重跑，以后继提交的 CI 作后继证据。RFC-713 提交 `6a8901e2` 的 run 49926195087 与 `b69c73c8` 的 run 49933792571（都是完整档）：后端核心分片 2/4 在开跑 3 分 24 秒、2 分 40 秒时 runner 收到关机信号（exit 143）——新的一类，另立一条（下文“后端核心分片 2/4：两个内存重的语料单元并发时 runner 收到关机信号”）；前一个 run 的静态检查红在依赖审计门的新公告（vite GHSA-p4f5-76q4-ffq7，按用户选择 `b69c73c8` 单独升级 6.4.6，其 run 的静态检查转绿）。未重跑。

2026-12-17：RFC-714 提交 `6a193de4` 的主 CI run 50025379397 与其记账提交 `7aa06a03` 的 run 50029463542（都是完整档）的 macOS Playwright e2e 都排队整 15 分钟、无 runner、0 步被取消（09:54:04 → 10:09:06、10:16:17 → 10:31:18），`full-ci` 记为 abandoned、`CI required` 随之红；两个 run 其余 26 个作业全过，期间 main 没有新提交（不是并发取消）。未重跑。同日其后 RFC-715 的 CI 修复 `84e80c53` 的 run 50108149387 同样（17:00:47 → 17:15:49，0 步、空 runner 名），其余 26 个作业全过；未重跑。

2026-12-23：`ff36f6e19` 的主 CI run 51273324941（完整档）的 macOS Playwright e2e 两次尝试都没分到 runner（0 步、空 runner 名；注记 `The job was not acquired by Runner of type hosted even after multiple attempts`，附 macOS arm64 容量提示），其余作业全过；未再重跑，以后继提交的同名作业作后继证据。后继 `480c359b7` 的 run 51285020055 同样：两次都没分到 runner（08:19:04→08:34:06、08:35:24→08:50:25），其余 26 个作业全过。

## e2e `rfc396-graph-care-repair.spec.ts:411` 焦点断言间歇失败（2026-12-18，RFC-716 的 CI 顺带发现，当时归给 RFC-701 那段用例的作者会话；查明是产品缺陷，已修复于 `4967bf47e`）

- **现象**：主 CI run 50221215645（提交 `c4135b15`）的 Playwright e2e（Ubuntu 3/4）里这条用例连同重试两次失败：`:964` 等焦点回到“补充 MR 观察”按钮超时（15 秒）。
- **证据**：同一提交、同一 run 的 macOS 作业里它通过；父提交 `72e668f6` 的 run 50218286145 所有 e2e 作业通过；两个提交都没有改图谱与评审界面（`git diff 72e668f6 c4135b15` 只有备份路由、用例与文档）。这一步最近一次改动是 `4622353b`（RFC-701：等待提交窗口交还键盘焦点再查阅 MR 材料），时序本来就敏感。
- **归属**：用例的焦点时序，不属 RFC-716；按 CLAUDE.md 第 4 条留证据、不代改，等 RFC-701 那段用例的作者会话处理。
- 2026-12-25：又两次，都是端到端全量夜跑里第一次失败、重试通过（run 51789504006；run 51804232460 分片 1/4），同一行、同样等满 15 秒，按钮一直是 `inactive`。RFC-739 没有改图谱与评审界面。
  读码看到一个说得通的来由，没有实测：按钮在提交进行中是禁用的（`GraphRequirementReview.tsx:743` 的 `disabled={busy}`，`busy` 取 `GraphDesignWorkspace.tsx:255` 的 `command.isPending`），保存成功的回调直接关对话框（`GraphRequirementReview.tsx:98-100`）；
  关的那一刻页面若还没按“提交结束”重画，对话框把焦点还给一个禁用的按钮（`Dialog.tsx:149,254`），落不上去，之后也没有人再试。真是这样的话，键盘用户保存一条观察之后会丢掉位置，是产品的小毛病，不只是用例的时序。
- 2026-12-25：主 CI 上又一次，run 51883291005（`95085b395` 与 `facfc5acf` 一起推送，前者只改了另外三份端到端用例，后者只改了文档）的 Linux 分片 3/4：第一次在 `:964` 失败，同样等满 15 秒、按钮一直是 `inactive`；重试通过，作业是绿的。
- 2026-12-25：同一天第二次，主 CI run 51902454136（`5858df320`，只改了一份后端用例）的 Linux 分片 3/4，同一行、同一个按钮、同样是 `inactive`；重试通过，作业是绿的。2026-12-25 这一天已经见到四次（两次全量夜跑、两次主 CI），不算少见了。
- **补记的出现次数（2026-12-26 清点）**：这条断言随 `4622353be`（2026-12-14）加入。从那时到 2026-12-26 逐个读了三个工作流里 928 个端到端作业的注解，它在 19 次运行的 20 个作业里红过，失败的尝试共 21 次；只有 run 50221215645 两次尝试都红，其余重试都通过。
  上面没有列到的 14 次运行（日期按 UTC）：主 CI——49434206920（12-15，macOS，当时在 `:935`，同一句断言）、49489975326（12-15）、49503158361（12-15）、49711238197（12-16）、49942185566（12-17）、50029463542（12-17）、50203235056（12-18）、50310433926（12-18）、51310292502（12-23，Linux 与 Windows 两个作业）、51386339342（12-23）、51637201227（12-24）；
  端到端全量夜跑——49696908674（12-16）、50481963644（12-19）；跨系统夜跑——51779425620（12-25，macOS）。没有写系统的都是 Linux。上面“2026-12-25 这一天已经见到四次”是当时的计数，没有算进这一次跨系统夜跑；连同它是五次。
- **处置（2026-12-26，`4967bf47e`）**：上面那段读码说中了，是产品的缺陷，不是用例的时序；上面“归属”一条是修复前的判断，以这一条为准。
  - **原因**：保存成功后，关对话框与“提交结束”是两次分开排队的重画，后者由 React Query 经一个定时器通知页面；关对话框先画出来时，触发按钮还禁用着，对话框把焦点还给它落不上去，之后也没有人再试。
  - **改了什么**：只动 `GraphDesignWorkspace.tsx`。“进行中”改由 `perform` 自己计数：发出之前加一，`finally` 里减一，所以由“进行中”引起的禁用总是先于关对话框解除，或与它同一次画出来（按钮因别的原因不可用时不归它管，见“没有修的”）。
    四个对话框本来就等操作结束才关，打开它们的按钮又因进行中而禁用，现在都靠这一条：补充 MR 观察、架构判断（“记录判断”）、人工验收，以及从页头“编辑设计与验证安排”打开的编辑设计。丢焦点的是前三个；编辑设计修复前没有丢，因为关它会重画整个工作区，重画时读到的已经是“提交结束”（修复前后的版本都实跑过）。端到端用例没有动。保存之后按钮本身被换掉的情形不在此列，见“没有修的”第 7 条。
    同一工作区里另有几个对话框是在操作里面关的，那时按钮还禁用着，而随后的重取要走网络，焦点每次都丢，不是偶发：候选验证、设计调用与补充澄清、选择实现范围、由“选择范围”带出来的实现依据（请求人工审核、发起实现）。现在都等操作结束再关，因此会晚关一会儿（等页面重取完，与保存观察一样）。
    其中补充澄清修好的入口是“围绕此处继续澄清”（任务结束后同一个按钮叫“新建后续工作”）、“请求澄清”、“查看重议草稿”，以及判断选了重议之后自动打开的那一次（焦点回到“记录判断”）；“起草后续工作”没有修到，见“没有修的”第 5 条。
    重取慢时这一点看得出来（把重取按住实跑过）：请求已经成功，对话框还开着，提交按钮不可用，关闭按钮与 Escape 也关不掉，要等重取结束才自己关；实现依据对话框例外，它随时能关。候选验证、设计调用、补充澄清与实现依据的成功提示这时已经显示在对话框背后的页面上。
    补充 MR 观察、架构判断、人工验收和编辑设计四个对话框修复前就这样等重取，只是它们没有成功提示；其余几个修复前在请求成功时就关。
    所选检查旁的“验证本次候选”按钮原来在进行中整个从页面上拿掉，现在留在原处、只是禁用，否则焦点没有地方可还。
  - **怎样证明**：`packages/frontend/tests/rfc396-graph-dialog-focus-return.test.tsx` 不等偶发，而是把次序按住：一类压住 React Query 的通知，一类压住操作末尾的重取。共 26 条，各跑三遍：新代码 26 条全过；只把这个生产文件换回修复前的版本，三遍分别红 16、16、15 条。其中 15 条每遍都红；另一条（同一批里两次保存）在旧代码上看次序，红了两遍，它锁的是“进行中”要计数、不能只是一个开关。
    每遍都绿的 10 条本来就不是锁这个缺陷的：六条是失败时对话框留着，两条是没有改的提案对话框，两条是不能验证时没有“验证本次候选”按钮。
    整套前端用例乱序跑一遍，925 个文件、9093 条全过（当时这份用例是 22 条，后来加的 4 条没有再随整套跑）。这份用例整体替换了路由与 i18n 模块，所以登记在 `vitest.config.ts` 的 `domIsolatedFiles`；登记之前它单独跑是绿的，在整套里红过 11 条。
    端到端用例在修复后的二进制上连跑五遍都过（本机 macOS、Chromium）。另做了一次性的对照（没有提交）：按下“保存观察”之前把页面里零延时的定时器拖到 1000 毫秒，修复前的二进制三遍都在等焦点那一句失败，页面记录到的是 `focus()` 落在仍然禁用的按钮上；修复后的二进制三遍都过，焦点还回去时按钮已经可用。
  - **没有修的**：
    1. **关联与解除关联同仓决定**，另一种原因。保存会产生新的设计版本，而复核记录按版本读取；页面读到新版本、那一版的复核记录还没到时，`readyReview` 为假，`canEdit` 与 `canRecord` 跟着为假，“关联同仓决定”“记录判断”“解除关联”三个按钮从页面上拿掉，记录到了再作为新的节点画出来。
       对话框记着的是旧节点，焦点还不回去；即使关得早、先还到了，按钮随后被拿掉时焦点照样丢。解除关联成功后，那条决定连同它的按钮本来就不在了。
       “解除关联”实跑过，修复前后的版本焦点都停在页面主体（`body`）上；“关联同仓决定”只读过代码。
    2. **同一种原因的另一处**：从复核面板的“调整检查”打开编辑设计并保存。实跑过：复核记录晚 0、60、400 毫秒到，修复前后的版本都是旧按钮被拿掉、换上一个新的，焦点停在页面主体上。
       要与第 1 条一起修，得给对话框一个稳定的落点（`Dialog` 已有 `restoreFocusFallbackRef`），或让这些按钮在读取新版本时留在原处、只是禁用。
       从复核面板的“预览实现依据”选范围、并在其中确认了检查，也会存一个新版本，但按钮留着，只在复核记录到达之前禁用，而操作结束前会等到这份记录，所以这次一并修好了：复核记录晚 0、60、400 毫秒与预览请求 0、100、800 毫秒后返回的九种组合都实跑过，修复后九种都还到按钮上；修复前会丢，丢几种看时序（前后各跑过一遍，一遍丢 5 种，一遍丢 3 种）。只有预览请求抢在新版本画出来之前就返回时还会丢（用立即返回的假应答能造出来）。
    3. **进行中手动关掉实现依据对话框**：它在请求进行中也能关；若是由“选择范围”带出来的，要还给的按钮此时正禁用着。实跑过，修复前后的版本焦点都停在页面主体上，按钮恢复可用之后也不会自己回去。
    4. 提案的“应用此提案”与“保存判定”也在操作里面关，但打开它们的“查看提案差异”不因进行中而禁用，焦点还得回去，所以没有改，只加了用例。
    5. **已结束的任务上，从“起草后续工作”打开的那一次**：保存会给这条判断记上后续任务，重取之后这个按钮换成了“打开后续工作”的链接，焦点没有地方可还。实跑过，修复前后的版本焦点都停在页面主体上。
    6. **请求成功、随后重取设计却失败**：对话框照样关，页面显示读取错误，而有读取错误时 `canEdit` 与 `readyReview` 都为假，打开对话框的按钮不是禁用就是被拿掉，焦点丢失。实跑了 15 种情形，修复前后的版本结果相同，12 种丢：补充 MR 观察、架构判断、人工验收、编辑设计、候选验证（两个入口）、设计调用、选择实现范围、
       由它带出来的实现依据（请求人工审核、发起实现），以及从“请求澄清”与“查看重议草稿”打开的补充澄清。没有丢的 3 种，按钮不看这个错误：“围绕此处继续澄清”、任务结束后的“新建后续工作”、“查看依据”。之后重取成功，按钮恢复，焦点不会自己回去。
    7. **没有点选过检查，保存之后面板换到了另一条**：没有点选时，面板显示的是这一行里第一条既没通过、也不在等待的检查，没有这样的就显示第一条（`GraphRequirementReview.tsx` 里 `item` 的取法）。保存“补充 MR 观察”或人工验收使这条检查通过，面板随即换到下一条，原来的按钮被拿掉，焦点停在页面主体上；
       下一条若也是要补 MR 观察的检查，同一个按钮节点被接着用，焦点落在另一条检查的“补充 MR 观察”上。开着“只看缺口”时，“记录判断”了结这一行最后一个缺口，这一行从列表里消失，焦点同样停在页面主体上。
       实跑过（组件级一次性用例，没有提交；让重读回来的记录把这条检查标成通过）：修复前后的版本结果相同。先点选了这条检查再保存，焦点还得回去。

## 图驱动开发：人工验收保存失败时，对话框里看不到错误（2026-12-27，修复上一条时的独立检视顺带发现，早于那次修复，未修）

- **现象**：在“记录候选的人工验收”里点“保存验收结论”，请求失败后对话框留着、内容还在、按钮恢复可用，但对话框里没有任何说明；错误只显示在被它挡在后面的页面上（设计卡片里的错误条）。用户看到的是点了没有反应。
- **证据**：组件级一次性用例（没有提交），让这次请求以“服务暂时不可用”失败，在 `ca0518cbf` 与上一条的修复之后各跑一遍，结果相同：这句话在整个页面上只出现一次，不在对话框里，对话框仍开着，保存按钮可用。
- **原因**：对话框在 `GraphDesignEvidence.tsx`，这个组件没有接收操作的错误，`GraphDesignWorkspace.tsx` 也没有传给它。同一工作区里其他会提交的对话框（补充 MR 观察、架构决定、编辑设计、设计调用与补充澄清、候选验证、实现范围、提案、判定不构成缺口、实现依据）都在自己里面显示。
- **可选处置（未立项）**：像其他对话框一样，把操作的错误传进去，用 `ErrorBanner` 显示在对话框里。

## 后端核心分片 2/4：两个内存重的语料单元并发时 runner 收到关机信号（2026-12-16，RFC-713 的 CI 顺带发现；2026-12-22 由 RFC-294 修复并在 CI 核实，关闭）

- **现象**：RFC-713 提交 `6a8901e2` 的主 CI run 49926195087 与 `b69c73c8` 的 run 49933792571（都是完整档），Backend tests（ubuntu-latest 分片 2/4）分别在开跑 3 分 24 秒、2 分 40 秒时报“The runner has received a shutdown signal”
  （exit 143），日志就此中断；两次之间 `52a9fb4c` 的 run 49928990056 同一分片通过。当天此前 14 个跑了这一分片的完整档 run 都过。
- **证据**：该分片有两个 90 个文件的共享单元（架构 / 边界的语料守卫，`isHighMemoryExecutionUnit` 判为内存重），16 GB runner 上并发上限为 2（`scripts/ci/run-backend-shard.ts` 的 `highMemoryLimit`），两个开跑即并发、各跑 147～247 秒；
  两次关机都落在它们都还在跑的窗口里（先完成的只有普通共享单元，峰值 ≤ 1.4 GB）。两个单元的峰值 RSS：`4e4d2f02` 的 run 49864298926 为 8,564 / 7,257 MB，`dc58c1bf` 的 run 49876083186 为 7,111 / 7,222 MB，`52a9fb4c` 的 run 49928990056 为
  7,238 / 5,793 MB——两个之和 13～15.8 GB，另有两个普通 worker 各约 1.0～1.7 GB。RFC-700 的上限按每个约 5.3 GiB 定（`run-backend-shard.ts:606-612` 的注释），实测已超出。两次失败与此前两个通过的 run 用同一映像（ubuntu-26.04 20261129.15.1），`52a9fb4c` 那次通过的分片在更新的 20261214.36.1 上。
- **归因**：不归 RFC-713——两个单元的文件清单在 `4e4d2f02` 与 `b69c73c8` 上逐个相同（180 个文件），RFC-713 只给这一分片加了一个普通隔离单元里的文件（`rfc713-migration-failure-detail.test.ts`），峰值也不比之前高（上面三组）。
  是语料随后继增长、贴着 16 GB 的容量边；按 RFC-294 review R31 属调度性红格，owner 由用户指定。本机（64 GB）按 CI 的分法单跑这两个单元（种子 62892，RFC-713 前后交替各 3 次）：第一个 8,838～8,988 MB、两棵树相同；第二个两棵树都在约 7.1 GB 与 10.6～11.5 GB 两档之间跳——峰值高低看落在哪一档、与树无关，两个单元同时落在高档时最可能撑破 16 GB。
- **待办**（owner 待定）：在 16 GB runner 上把内存重单元的并发降到 1（分片会变长），或把这两个语料单元拆小、让语料守卫共用一次解析，再按实测峰值核对；未修期间这一分片每次完整档都可能这样红。
- 2026-12-16 其后：`5c24d585`（代码同 `b69c73c8`）的 run 49942185566 同一分片在同一旧映像上通过（两个语料单元峰值 7,144 / 7,261 MB，用时 222 / 239 秒）——同一份代码时过时不过，与“两个单元同时落在高档”相符。
- 2026-12-17：RFC-715 Draft 的文档提交 `7bb8782c` 的主 CI run 50037151150（完整档）同一分片在测试步骤开跑 3 分 7 秒时收到 runner 关机信号（exit 143）；同一份代码（`7aa06a03` 与 `6a193de4`，只差文档）在 run 50029463542、50025379397 里这一分片都通过。未重跑。
- 2026-12-18：RFC-715 缺陷修复 `f33cb027` 的主 CI run 50232155000（完整档）同一分片两次尝试（首跑，与只重跑失败作业的第二次）分别在测试步骤开跑 2 分 12 秒、2 分 52 秒时收到 runner 关机信号（exit 143），两次都落在两个 90 个文件的语料单元还在跑的窗口里（先完成的都是 51 个文件的普通共享单元，峰值 ≤ 1.8 GB），映像同为 20261214.36.1。此前四个完整档的 run（`e099449f`、`72e668f6`、`c4135b15`、`b53bb698`）这一分片都通过，两个语料单元峰值 6,265～8,863 MB、用时 143～279 秒。按 `docs/dev-gotchas.md` 的做法重建单元清单：两个语料单元的文件清单与 `b53bb698` 相同，该提交只给其中的 T19f 账本加了 4 行、给语料加了一个 99 行的源文件；它的 SQLite 回归用例在一个轻量隔离单元里，两次都没跑到。不算通过；owner 仍未指定（R31）。
- 2026-12-18：RFC-717 提交 `70348108` 的主 CI run 50266849423（完整档）同一分片在测试步骤开跑约 3 分 25 秒时收到 runner 关机信号（exit 143）；先完成的五个 51 个文件的普通共享单元全过（峰值 1,065～1,273 MB），两个 90 个文件的语料单元还没出结果。重建单元清单：两个语料单元的 180 个文件与 `c3c5dc0d`（其 run 50246538105 这一分片通过）逐个相同，RFC-717 只改了其中 4 个用例文件（+40 / −16 行）。该分片里 RFC-717 的 `rfc717-archive-members` 在同一 run 的 PostgreSQL 作业里跑了（两个引擎的用例 16 过 0 败）；上一条说的 `f33cb027` 的 SQLite 回归用例这次在分片 3/4 通过（`c3c5dc0d` 的 run 里也通过）。不算通过、未重跑；owner 仍未指定（R31）。
- 2026-12-18：只改文档的 `b63b5b15` + `4b6978bb`（一起推送）的主 CI run 50278381281（完整档，分类以最近一次全绿的 `8bb0cc3f` 为基）同一分片同样在测试步骤里收到 runner 关机信号（exit 143）；代码与 `70348108` 相同。不算通过、未重跑；owner 仍未指定（R31）。
- 2026-12-18：只改文档的 `ce945273`（RFC-719 的链接修复）的主 CI run 50313002781 同一分片在测试步骤里收到 runner 关机信号（exit 143）；代码与 `85558fb9` 相同（其 run 50310433926 这一分片通过）。不算通过、未重跑；owner 仍未指定（R31）。
- 2026-12-22（RFC-294 对账 F60；本机按 CI 的方式一个进程跑一个单元，三个种子各带与不带一遍）：窗口内跑过这一片的 41 个主 CI run 里 11 个被 runner 关机打断。稳定抬高其中一个语料单元峰值的是 RFC-710 的守卫：+1.4～3.7 GB，跑得越晚加得越多——它的 20 条负对照每条都把改动后的整份后端语料重走一遍；RFC-711 的守卫同一写法，只在跑得晚时加。CI 每个 run 的种子不同，峰值随之跳动，与上面“两档之间跳”相符。**这一半的 owner 是 RFC-294**（plan §5 第 1 项：负对照只重走改动过的文件），改完按同法复量；并发上限与 `run-backend-shard.ts` 的估算仍属 CI 提速一线。
- 2026-12-22（RFC-294 plan §5 第 1 项）：RFC-710、711 的守卫把逐文件的判断按语法树缓存，负对照只重走改动过的文件（`5810e190e`）。当时在 64 GB 的本机上量得峰值降 2～4 GB——**这组数字和上一条的归因都不成立**：JavaScriptCore 按机器内存决定多久回收一次，
  让它按 runner 的 16 GB 行事再量（`BUN_JSC_forceRAMSize=16766000000`，三个种子），改前改后两个单元平均 7.8 / 7.5 GB，在误差之内。
- 2026-12-22：`5810e190e` 的主 CI run 51242739068（完整档）同一分片跑满 15 分钟时限被取消（作业 158283025635：测试步骤 04:00:54 开始、没有结束记录，作业 04:20:29 收尾，没有日志）；同一 run 的 macOS Playwright e2e 没分到 runner（作业 158283025645，整 15 分钟，0 步、空 runner 名），
  其余 24 个作业全过、3 个按档跳过。这次停在哪里没有直接证据；同一分片此前 41 次里 11 次被 runner 关机打断，内存压力是最可能的解释。不算通过、未重跑。
- 2026-12-22（RFC-294 R50 第二步，已修）：主因是 38 个守卫各在模块级留一份全部源码、用例与 e2e 的全文（每份约 145 MB，到进程结束才放，两个语料单元里有 21 个），同一文件按各守卫的路径写法重复解析（两个单元各多 3,000 / 6,900 棵树），全部用例的语法树（1.1 GB）用过一次却一直留着。
  改为共用 `tests/architecture/census.ts` 的一份，新守卫 `rfc294-guard-corpus-sharing` 拦下新的私有表。按 runner 的内存、种子 63322 / 63302 / 63292 复量：两个单元 7.3 / 7.5 / 8.8 与 7.5 / 7.0 / 7.0 GB → 3.4 / 3.6 / 4.4 与 3.5 / 3.4 / 3.9 GB，CPU 时间少 8%～10%。
  并发上限与 `run-backend-shard.ts` 的估算不必再改；后继完整档的 run 打印的 `peak rss` 核实之后关闭本条。
- 2026-12-22 核实，关闭：`a19422203` 的主 CI run 51257299558（完整档，28 个作业全过、3 个按档跳过）里这一分片 4 分 9 秒跑完，两个语料单元峰值 3,407 / 3,822 MB、用时 131.6 / 148.9 秒；修复前最后一次通过的 `cdfe38c74`（run 51223827487）是 6,715 / 6,790 MB、168.0 / 191.5 秒。

## AC-16 / AC-17 对照时看到的低优先级问题（2026-12-22，RFC-294，未修）

都不影响业务结果，[证据文件](../design/RFC-294-backend-layered-target-architecture/acceptance-ac16-ac17-2026-12-22.md)里的用例也不依赖它们。

- **PostgreSQL 上失败的查询，多数日志只有语句、没有原因**。Drizzle 把驱动的错误包了一层，外层文本是 `Failed query: <语句>`，而后端有约 390 处直接取 `error.message`。死信、恢复日志、失败的备份与任务命令的日志已改用
  `recordedFailure` / `errorCodeOf`。其余逐处改不划算；要一次解决，就在 PostgreSQL 会话的出口拆开这层包装，这会改变所有调用方看到的错误类型，需要单独立 RFC。
- **托管恢复重跑时，少报已归一化的 owner**：作业在某个 owner 归一化之后被杀，重跑的那次对它报 0 条，回执里也是 0；数据是对的。独立部署把每个 owner 的计数记在进度文件里（`restoreVerifyProgress.ts`），托管路径没有
  （`infrastructure/crewstation/databaseRestoreInstallation.ts`）。
- **托管恢复在最后一张回执提交之后被杀，复制阶段停在 `activated`**，之后也不会改成完成。没有找到读它的托管代码。

## 迁移层 rfc398-rfc349-finalize：CLI 的 status / finalize 用例挂满 180 秒（2026-12-18，RFC-717 文档提交 `c3c5dc0d` 的 CI 顺带发现，归属待定；原因没有查明，诊断已加于 `7ba9bd006`，2026-12-25，条目不关）

- **现象**：`c3c5dc0d`（只改文档）的主 CI run 50246538105（完整档）里 Backend migration tests（ubuntu-latest 分片 4/8）唯一的失败：`packages/backend/tests/rfc398-rfc349-finalize.test.ts` 的“v0.19.2-unwritten: CLI status/finalize route to epoch-1 adapter and never emit v2”超时（180,000 ms）；同一文件其余 32 条都过，最长 11.9 秒。
- **证据**：这条用例依次起 `db migration status|finalize <id> --json` 两个 CLI 子进程，等子进程退出之后才读它们的输出，所以超时时日志里没有子进程的任何输出，挂在子进程还是夹具上从日志分不出。同一份代码（`f33cb027`，与 `c3c5dc0d` 只差文档）的 run 50232155000 里这条 16.5 秒通过，之后 `70348108` 的 run 50266849423 里 25.6 秒通过；此前 7 个完整档的 run（`d3b5397a`、`7b233fff`、`84e80c53`、`e099449f`、`72e668f6`、`c4135b15`、`b53bb698`）里四个版本的这条用例都在 2.9～23.4 秒内通过。
- **归因**：不归 `c3c5dc0d`（只有文档）；间歇性挂起，根因未查明，owner 待定（RFC-398 / RFC-349 发布等价用例的维护方）。不算通过、未重跑。
- **再现（2026-12-23，全量夜跑 run 51283027703，`ff36f6e19`，分片 3/16 唯一的失败）**：同一文件的“v0.19.2: CLI status/finalize route to epoch-1 adapter and never emit v2”挂满 180 秒，其余 32 条都过，最长 11.3 秒。这次多两条线索：bun 没有报它回收过子进程（日志里没有 `killed … dangling process`）；
  别的单元 08:13:04 都已结束，此后到 08:15:07 用例超时，数据库服务端日志一行也没有，不像在等锁。挂在子进程退出、它的输出还是夹具收尾，仍分不出。与 12-18 那次同形，早于 `09288b54a` 对失败查询的改动，不归它。不算通过、未重跑。
- **待办**（owner 待定；前一半 2026-12-25 已做，见下）：让用例在超时之前杀掉子进程并打印它已有的输出（下一次能看到挂在哪一步），再查挂起。
- **诊断已加（2026-12-25，`7ba9bd006`）**：用例满 120 秒没结束，就打印一段 `[stuck case]`：走过哪些步、停在哪一步；停在子进程时再写它已有的输出、进程停在哪里、安装锁、磁盘上的迁移阶段、它的数据库会话，然后结束子进程，用例以它的退出码失败。断言与 180 秒的上限没有动。
  合到主干之前核对过：人为让子进程停住，停在命令里与停在命令之后两种都打印得出、分得开。只报一次：120 秒之后才起的子进程不报告，也不结束。
- **再现时这样读**：
  - 输出完整、`installation lock held: false`、进程还在：命令做完了，进程没有退。
  - `installation lock held: true`：停在命令里，看数据库会话在等什么。
  - 写着进程 `has ended`、输出却 `still open`：有别的进程占着管道。
  - 停在 `close the pools and drop the database`：是夹具收尾，`packages/backend/tests/helpers/rfc398Postgresql.ts` 关连接池没有时限（只读了代码）。
- **正常用时**（CI 日志）：2.9～35.8 秒。

## 发布升级夜间：Windows 校验的检出永远是浅克隆（表达式里的 `0` 为假），标签构建缓存不命中时旧版本用例全红（2026-12-18，RFC-719 的夜间顺带查清；已修复于 `c0443c3c0`，2026-12-25 两次夜跑验证；Linux 上的一类同日由 `a8372f66f` 修在校验脚本里，另两类仍未归因）

- **现象**：`release-upgrade-nightly` 的 run 49867904822（2026-12-16 18:08，`4e4d2f02`）与 run 50311524471（2026-12-18 14:05，`85558fb9`）里 `Verify windows-latest` 的旧版本用例（`v0.1.0`、`v0.10.0`、`v0.16.3` 的 sqlite 与 sqlite-no-sidecar）都以 `git exited 128: fatal: ambiguous argument 'v0.1.0^{commit}': unknown revision` 失败（先在预热、再在逐例校验里）；同一 run 的 16 个 Linux 分片与 macOS 都过。
- **根因（读码 + 日志）**：`.github/workflows/release-upgrade-nightly.yml` 校验作业的检出写的是 `fetch-depth: ${{ matrix.os == 'windows-latest' && !inputs.negative_control && 0 || 1 }}`——GitHub Actions 表达式里 `0` 为假，`true && 0 || 1` 得 `1`，于是 Windows 永远是 `fetch-depth: 1`、`fetch-tags: false`（日志 `git fetch --no-tags --depth=1`），本意的完整历史从没生效；候选作业的 `fetch-depth: ${{ inputs.negative_control && 0 || 1 }}` 同样的写法。引入：`69b8b871a`（RFC-705 第 5 波，2026-12-14）。它潜伏着：12-16 03:00 的 run 49706245359 里 Windows 的同一批用例都过——那次“发布升级二进制与标签构建”的缓存命中、不需要 git 标签；12-18 这次缓存不命中（`Cache not found`），旧版本要从标签重建，浅克隆里没有标签。
- **归因**：不归 RFC-715～719（夜间工作流与 `scripts/release-upgrade` 都没改过这一行，失败在本窗口之前就出现过）；owner 待定（RFC-705 的维护方 / 发布升级门的维护方）。修法提示：表达式改成不依赖 `0` 的真假（例如用字符串 `'0'`，或拆成两个条件步骤），并核对候选作业同样的一处。不算通过、未重跑。
- **已修，待夜跑验证（2026-12-25，用户指定 RFC-294 这条线的会话来改，不立 RFC）**：两处的数字改成字符串——候选作业 `${{ inputs.negative_control && '0' || '1' }}`，校验作业 `${{ matrix.os == 'windows-latest' && !inputs.negative_control && '0' || '1' }}`；非空字符串 `'0'` 为真，
  于是 Windows 的校验与负对照的候选取完整历史，其余仍取 1 层。`rfc705-ci-wave5-consolidation.test.ts` 的 T3a 锁住这两个表达式，并拦下任何工作流里再出现的 `&& 0 ||`。发版时的升级门（`release.yml` 写的是字面量 `fetch-depth: 0`）从未受影响。
- **处置的验证（2026-12-25，两次手动触发，都在 `ed137ac90` 上）**：① run 51837220055 的 `Verify windows-latest`：检出是 `fetch-depth: 0` 并取了全部标签（`+refs/tags/*:refs/tags/*`），旧版本构建缓存是 `Cache not found`（命中就证明不了修好），16 例全过。
  ② 负对照 run 51849200773（`negative_control: true`）：Linux 与 Windows 的候选作业日志都是 `fetch-depth: 0`、取了标签，`git rev-parse 'v0.19.3^{commit}'` 那一步成功（macOS 的候选作业同样通过，日志没有逐行看）；校验报出要求的三例 `expected-failure`（`v0.19.2` 的 sqlite、sqlite-no-sidecar、postgresql），整次通过。
  “修之前这一步会失败”仍是读码推断：旧写法引入之后没有人触发过负对照，没有记录可查。run 51837220055 整次是红的，红在 Linux-09 的 `v0.16.3 sqlite-no-sidecar`，是下面已查明的 `running`／`interrupted` 一类，与这处无关。
  `ed137ac90` 起，macOS 候选没分到机器时，Linux 与 Windows 照样校验。
- **同一夜间的另两类（2026-12-16 出现，未归因）**：run 49867904822 / 49706245359 的 Linux 分片里 `v0.13.3 chain` 报 `GET /api/tasks/<id>: HTTP 404 task-not-found`、`v0.16.2 sqlite-no-sidecar` 与 `v0.16.3 sqlite` 报 `$.nodeRuns[…].status: expected "running", received "interrupted"`；12-17 的 run 50076084388 因 macOS 候选没分到 runner、校验全部跳过，没有证据；12-18 的 run 50311524471（`85558fb9`）16 个 Linux 分片全过，这两类没有再现。根因未查明，owner 待定；再现时按本条记证据。
- **再现（2026-12-23，run 51362660240，`cf398df72`）**：Linux-09 的 `v0.16.3 sqlite` 又报 `expected "running", received "interrupted"`，与 12-16 同形（原因见下）。同一次的 Linux-12 是另一种：`v0.18.14 chain` 报 `ECONNREFUSED`，
  汇总文件写着 `oldHomeSeeded: false`、`candidateStarted: false`——停在用旧版本造家目录那一步，今天的代码还没有参与。都不归 RFC-732～736：这次的提交只含前两个，前一处 12-16 就出现过，后一处停在今天的代码参与之前。根因未查明，owner 待定，不算通过、未重跑。
- **没有证据的两晚**：12-22 的 run 51091247102（`3655e2b05`）与 12-24 的 run 51609556672（`bb03060aa`），macOS 候选排队没分到机器、以 0 步取消，校验等的是全部候选，于是整个跳过（Linux 与 Windows 的候选都已构建好）；与 12-17 相同。
  2026-12-25 起不再这样（`ed137ac90`）：某个系统的候选没有构建出来，只有它自己的几格在下载那一步红，其余照验（run 51859868993 就是这样：macOS 候选没分到机器，Linux 与 Windows 全部验完）。上面“三个系统的候选都构建成功，校验才会开始”说的是这之前。
- **`expected "running", received "interrupted"` 的根因已查明（2026-12-25），是校验脚本造数拍早了，产品没有错；已由 `a8372f66f` 修在脚本里**（取消之后连同节点运行一起等）。
  本会话同一天另做了一次独立调查并经对抗式复核，结论相同；下面是那次调查补上的机制与证据。共四次：run 49706245359（`v0.16.2 sqlite-no-sidecar`）、49867904822 与 51362660240（`v0.16.3 sqlite`）、51837220055（`v0.16.3 sqlite-no-sidecar`）；上面“另两类”一条没有分清 12-16 的两次各在哪个 run，以这里为准。
  - **机制**：v0.16.2 与 v0.16.3 在 Linux 上把 agent 放进 bwrap 的独立进程空间（`--die-with-parent --unshare-pid`）里跑。造数一看到任务在跑就取消；赶上 bwrap 刚起步，外层被 SIGTERM 收掉，里层活了下来、一直占着输出管道。
    旧版本等 5 秒就把任务记成已取消，节点运行要到取消后约 15 秒才落定（宽限 10 秒加收尾 5 秒）。造数只等任务，把还写着 `running` 的节点当成升级前的状态，随即停掉旧版本；候选启动时照规矩把没有进程的运行改成 `interrupted`（`packages/backend/src/modules/task-execution/infrastructure/local/orphanRunReap.ts`），两边对不上。
    只在这两版出现：v0.15.1、v0.16.0、v0.16.1、v0.18.2 没有 `--unshare-pid`；v0.17.x、v0.18.0、v0.18.1 有，但登记为不支持、不进这项检查。`chain` 不会这样红：中间的 v0.20.1 先把这一行改好了，期望值在那之后又取了一次。macOS 没有独立进程空间，不会出现。
  - **证据**：四次失败的作业收尾时都有 `Terminate orphan process … (bwrap)`；另有 6 个通过的作业也有，全在 v0.16.2、v0.16.3 所在的 09、10 两片（12-18 全绿那一夜的 linux-10 也有）。Linux 容器（arm64）里用真的 v0.16.3 与 `ed137ac90` 的候选、不改脚本：调查者 20 例红 5 例，复核者两例并行 10 例红 6 例、一例一例 10 例红 7 例，报的都是这一句；
    只去掉 `--unshare-pid`，10 例全过、也不再残留 bwrap。把 bwrap 按在那个时刻：旧脚本 6/6、3/3 全红；等 agent 起来再取消：旧脚本 6/6、3/3 全过。单独对 bwrap 发 SIGTERM，起步后 0、1、10、20、50、200 毫秒时里层活下来的次数（各 30 次）是 12、22、28、23、4、0。macOS 上 30 次全过。
    “改成两例并行（`69b8b871a`）之后才出现”只是时间上对得上（之前 174 例没有红过，之后 132 例红 4 例）：一例一例跑同样会红，之前为什么一次没撞上没有解释。
  - **本会话验证用的不是入库的写法**：调查时自己写了一版等待（每个种子状态之后都等节点落定，上限 60 秒），在同样的 Linux 批次上 16 例、10 例全过（残留的 bwrap 照样出现，说明那个时刻确实撞上了），按住时 6/6、3/3 全过，PostgreSQL 上 v0.18.19、v0.19.2、v0.20.1 也过；看到 `a8372f66f` 已经入库后没有再提交。
    入库的写法只在取消之后等、上限 20 秒，在这个次序上做的是同一件事，但没有在本会话的环境里单独跑过。两种写法都还没有经过夜跑；旧版本留下 bwrap 进程这件事在已发布的二进制里，改不了，作业收尾时由 runner 清掉。
  - **补记（修它的会话，同日）**：入库的写法（`a8372f66f`）是取消之后连同节点运行一起等，还没开始的（`pending`）也算，20 秒还没停就点名报错；`rfc398-release-registry.test.ts` 有用例。改后的第一次夜跑 51859868993（`a8372f66f`）里 Linux 219 项、Windows 16 项全过；它本来就隔几天才出现，再见到同一句话说明还有别的来路。
    另一种复现，不靠 bwrap：对着真的 v0.16.3 让替身听不见停止信号，旧脚本红成同一句话，新脚本等到旧程序 10 秒后强制结束它，通过。
- **`v0.13.3 chain` 的 404（run 49867904822）与 `v0.18.14 chain` 的 `ECONNREFUSED`（run 51362660240）：各见过一次，有一个可能的原因，没有证实。** 校验脚本先挑一个空闲端口、放开，再让服务去占（`scripts/release-upgrade/lib/daemon.ts` 的 `freePort`）；判断服务起来了只看 `/health`，它不验令牌，而每个用例的家目录里用户名和密码都一样。
  两例并行时端口若被隔壁用例的服务占去，这一例就会连到隔壁、还登录得上：查自己的任务得到 404，隔壁一停就断线。本机强行让两例撞上同一个端口：前一种报出一字不差的 404；后一种断在隔壁停下的时候，报的是 `ECONNRESET` 而不是 `ECONNREFUSED`。两次夜跑里隔壁用例的时间都对得上，
  但日志没有记端口，旧服务的日志也没有上传：前一种不能排除任务真的丢了，后一种不能排除旧服务自己崩溃。复核者估计这样的撞端口在 12 次夜跑里远不到一次（容器里连续取 60000 次端口，相邻两次相同只有 9 次），两次都是它就是巧合。**仍记为未归因。**
  自 2026-12-15 起全部下载得到的 Linux 汇总里共 2403 例通过、6 例失败，就是上面这四次加这两次，没有别的种类。
- **待办**（owner 待定；本会话没有动校验脚本，免得与正在改它的会话撞车）：判断服务起来时加两样——这个家目录自己的令牌它认（隔壁的服务会答 401），自己起的子进程还活着；日志里写出端口；失败的用例上传服务日志。这样下一次再现就能分清是撞端口、任务丢了还是旧服务崩溃。再现时按本条记证据，不算通过。
- 同一 run 50311524471 也是 RFC-716 降级步骤在 CI 里的第一次真实证据：抽看的两个 Linux 分片里每个 `chain` 用例都记下 `downgrade-restored:pre-migration-20-29-….tar.gz` 与 `downgrade-projections-equal`（较早的二进制恢复候选写下的迁移前拷贝、服务的状态与升级前相同），单版本的 sqlite 用例记 `downgrade-restore-not-applicable`（经纪元自动升级的家目录没有迁移前拷贝）。

## Playwright e2e（macOS）：`system-mocks.spec.ts` 的 MCP 探测拿到 SSE 404，重试时模拟器已被播种（2026-12-18，RFC-719 的 CI 顺带发现，归属待定，未修）

- **现象**：只改文档的 `ce945273` 的主 CI run 50313002781，`Playwright e2e (macos-latest shard 1/1)` 里 `e2e/system-mocks.spec.ts` 的“daemon probes the unified MCP mock over Streamable HTTP and compiled stdio”失败（`system-mock-http: internal-error SSE error: Non-200 status code (404)`，探测结果 `error` 而不是 `ok`），串行组里其后的用例跳过；重试时第一条“GitLab and GitHub use real REST clients …”在播种时拿到 500 `gitlab project 'system-e2e/gitlab-project' is already seeded`（模拟器留着第一次尝试的状态），MCP 探测再次 404。
- **证据**：代码与 `85558fb9` 相同，其 run 50310433926 的 macOS e2e 通过；此前 12 个主 CI run 的 macOS e2e 除已归因的 `c4135b15`（RFC-716 的 OPS-020）与一次没分到 runner 的取消外都过。
- **归因**：不归这次只改文档的提交；间歇性，根因未查明（MCP 模拟器的 Streamable HTTP 会话与 SSE 的时序，或模拟器在重试间不复位），owner 待定（`packages/system-mocks` 与这条 e2e 的维护方）。不算通过、未重跑。
- 2026-12-23：`6be7fb6d2`（只改一条后端用例里的一个数字）的主 CI run 51313716166，同一格同一条用例以同一句失败，重试又停在已播种的 500；此前四个 run 的这一格没分到 runner，再往前 `a19422203` 通过。不算通过、未重跑；owner 待定。
  一直查不出根因的原因找到了：探测远端 MCP 先试 Streamable HTTP、再退到 SSE，两次都失败时只报后一次，而这个模拟器对 `GET /mcp` 一律答 404——无论第一次为什么失败，看到的都是这一句。探测已改为报出第一次的原因（`mcpProbe.ts` 的 `remoteConnectFailure`），再现时失败信息就是真正的错误。

## 迁移层：分片第一个单元连 CI 的 PostgreSQL 服务超时（2026-12-18，RFC-719 的 CI 顺带发现，归属待定，未修）

- **现象**：只改文档的 `80bb6d4a` 的主 CI run 50317013880，Backend migration tests（ubuntu 分片 4/8）唯一的失败：`tests/rfc395-q3-phase-activation.test.ts` 的“Q-3 native phase boundary restart [postgresql]” 抛 `PostgresError: Connection timeout after 10s (sent startup message, but never received response)`（`ERR_POSTGRES_CONNECTION_TIMEOUT`），落在分片的第一个单元、夹具缓存冷建（`rfc395-source-manifest miss build=10268ms`）期间。
- **证据**：代码与 `85558fb9`、`ce945273` 相同，两者的 run 里迁移层八片都过。连接在启动报文之后没有回应，不是用例的断言。
- **归因**：环境类（CI 的 PostgreSQL 服务容器在分片起步时没有及时应答），不归这次只改文档的提交；owner 待定（迁移层的 CI 编排 / PostgreSQL 服务的就绪等待）。不算通过、未重跑；再现时按本条记证据。
- **本机见过同一个错误码（2026-12-25，不在 CI 上，也不在分片起步时）**：从 macOS 主机连 Docker 容器里的 PostgreSQL 17 跑 `rfc398-rfc349-finalize.test.ts`，三遍里一遍红一例（`v0.19.2: interrupted after status-pointer …`）：`Connection timeout after 30s`，负载 27；
  同一文件改动之前的样子也跑了两遍，没有出现；在 Linux 容器里跑一遍，33 例全过。没有查到为什么连不上，是否与上面同因也不知道。

## 前端 dom-shared 池：澄清草稿保存逃出用例、落进下一个用例的网络守卫（2026-12-16，RFC-710 的 CI 顺带发现；已修复于 `f7144c352`，2026-12-25，只动用例）

- **现象**：RFC-710 提交 `6260c604` 的 run 49775192988，Frontend tests（ubuntu 分片 1/2）唯一的失败：`packages/frontend/tests/skills-detail-save-channels.test.tsx` 的“response loss stops the pipeline and stable reconciliation marks an
  applied intent clean”在 afterEach 抛 `Unexpected network request(s) escaped test mocks: - PUT http://daemon.test/api/clarify/nr_clarify/draft`（`packages/frontend/tests/setup.ts:247-250` 的守卫；4,240 个用例 1 败）。
- **证据**：该提交不改前端；`a9c14f97` 的 run 49753892262 在同一棵前端树上两个前端分片都通过——与代码无关、看调度。泄漏的路径正是 `packages/frontend/tests/rfc490-clarify-route.test.tsx` 驱动的澄清草稿保存（路由
  `/clarify/nr_clarify`，`:182`；它断言 `PUT /api/clarify/nr_clarify/draft`，`:407`）；守卫在每个用例的 afterEach 收集请求，所以这次请求是在 rfc490 那个用例结束之后才发出、落到同一个 dom-shared worker 里下一个用例的窗口里。
  该测试文件最近一次改动在 RFC-704 第 4 波的合并提交 `6730ff03a`。同一棵前端树在子提交 `712a0a6d7`（只改文档）的 run 49778322651 两个前端分片都通过——同一形态的红看调度，修好之前出现时按本条归因。
- **待办**（owner 待定：前端 dom-shared 池与 rfc490 澄清路由测试的维护方；按 RFC-294 12-09 R31，环境性 / 调度性红格的 owner 由用户指定）：让 rfc490 的用例在结束前等草稿保存结算（或在卸载时取消挂起的保存），再按随机顺序复跑 dom-shared 池确认不再泄漏；
  修好之前，同一形态的红按本条归因，不以重跑转绿作为通过依据。
- 2026-12-18：只改文档的 `b63b5b15` + `4b6978bb` 的主 CI run 50278381281，Frontend tests（ubuntu 分片 1/2）唯一的失败是 `tests/rfc714-instant-rollback-settings.test.tsx` 的“no window hint once the rollback is closed, or before cutover”在 afterEach 抛 `Unexpected network request(s) escaped test mocks: - PUT http://localhost/api/clarify/nr_clarify/draft`（4,077 个用例 1 败）——同一泄漏落进同一 dom-shared worker 里下一个用例；前端代码与 `70348108` 相同（其 run 50266849423 两个前端分片都通过）。不算通过、未重跑；owner 待定。
- 2026-12-18：只改文档的 `ce945273` 的主 CI run 50313002781，Frontend tests（ubuntu 分片 1/2）唯一的失败是 `tests/memory-actor-query-continuity.test.tsx` 的一条用例在 afterEach 抛同一句（逃出的仍是 `PUT http://daemon.test/api/clarify/nr_clarify/draft`）；前端代码与 `85558fb9` 相同（其 run 50310433926 两个前端分片都通过）。不算通过、未重跑；owner 待定。
- 2026-12-18：RFC-723 提交 `6717e42bc`（后端与文档，不改前端）的主 CI run 50442068704，Frontend tests（ubuntu 分片 1/2）唯一的失败是 `tests/notice-banner.test.tsx` 的“last task banner dismissal moves focus to the active section destination”在 afterEach 抛同一句（逃出的是 `PUT http://localhost/api/clarify/nr_clarify/draft`；4,077 个用例 1 败）；前端代码与 `c60fba837` 相同（其 run 50431941175 两个前端分片都通过），其余 26 格全过。不算通过、未重跑；owner 待定。
- 2026-12-23：`6be7fb6d2`（只改一条后端用例里的一个数字）的主 CI run 51313716166，Frontend tests（ubuntu 分片 1/2）唯一的失败是 `tests/token-create-dialog.test.tsx` 的“HTTP 5xx enters outcome-unknown, reconciles inventory, and never re-POSTs”在 afterEach 抛同一句（逃出的是 `PUT http://localhost/api/clarify/nr_clarify/draft`；4,077 个用例 1 败）；前端代码与 `e50e98a5a` 相同（其 run 51310292502 两个前端分片都通过）。不算通过、未重跑；owner 待定。
- **处置（2026-12-25，`f7144c352`，只动用例）**：
  - **根因**：漏出保存的不是 `:407` 那一例（它等到了“已保存”），是同一文件的“the ordinary questionnaire reports a failed submission in its footer, as before”：选完答案不到 500 毫秒就结束，又没有换掉 `api.put`。答案在编辑 500 毫秒之后才发给服务端，离开页面后照发是 RFC-250 定下的行为（离开前的最后一次编辑不能丢），产品不改。
  - **修法**：新的 `packages/frontend/tests/helpers/clarifyDraftSaves.ts` 记下用例建的每个草稿队列，卸载之后停掉还没发出的保存；`rfc490-clarify-route`、`clarify-detail-route`、`centralized-answer-pane` 三份都在 `beforeEach` / `afterEach` 里用它，各有一条回归用例，等全部收尾钩子跑完再看有没有保存发出（含“还在路上的保存后面排着一次”）。
  - **验证**（统一验证加一次独立检视，都种过缺陷）：两边放同一个门，让保存恰好在下一个用例里到点：旧代码下一个用例变红，报的就是 CI 上那句；新代码那次保存被停掉。旧代码上三份文件里有七条用例结束时还留着没发出的保存（rfc490 一条、`centralized-answer-pane` 六条），修好后整个 dom-shared 池（516 份、5,030 条）一条都没有。
    三份文件换 20 个随机种子、单 worker 全绿；前端全量乱序两遍全绿。助手不会盖住真的失败：保存失败、保存一直不结束、后一次保存卡在前一次后面，各自所在的用例照样红。只在 macOS 上跑过。
  - **顺带弄清的**：`centralized-answer-pane` 那六条换掉了 `api.put`，不会碰到网络，也没有让 CI 红过——vitest 4.1.8 的 `vi.restoreAllMocks()` 只把替身从对象上取下来、不清它的返回值，留着的那个照旧按用例给的值回答。用例中途调 `vi.restoreAllMocks()` 之后建的草稿队列不再被记下（助手文件头写了）。
  - **界限**：不等保存就结束的用例，看不到那次保存后来是成是败；要验保存结果的用例必须自己等到它。没有一条用例同时有两个草稿队列，助手只停第一个或只停最后一个的错目前没有用例拦。
  - 核对产品时查出的两件事另立两条：“澄清答案：离开页面后那次保存失败时，最后一次修改会丢”与“澄清只提交了一部分题时，迟到的草稿保存仍会改写已提交那道题的草稿”。

## 后端 PostgreSQL：RFC-678 房间金样的迟到踢人靠固定 2.8 s 等待，机器负载高时等不到（2026-12-19，RFC-727 集中验证顺带发现，归属待定，未修）

- **现象**：本地的 PostgreSQL 半边（385 个文件一个进程，同时另有一个门在跑用例）里，`tests/rfc678-workgroup-task-room-into-task-execution-boundary.test.ts` 的 `updateConfigDismissalLateKick` [postgresql]
  期望的 `task.lifecycle-transitioned.v1`（`workgroup-task-room.dismissed-humans-kick.v1`）身份没出现、`identities` 为空，用时 5,354 ms；RFC-727 的候选与它的基线 `986f6a7ba` 在安静的机器上各跑 3 次都通过（约 4.0 s），
  设计门的 PostgreSQL 运行里它也通过（4,185 ms）。不算通过、未在 CI 出现。
- **原因**（读码）：`tests/helpers/workgroupTaskRoomGoldens.ts` 的场景在调用后固定 `Bun.sleep(2_800)` 再收集落库的事件身份（`settleMs`），迟到的踢人若在窗口之后才提交就漏记。
- **待办**（owner 待定：RFC-678 房间金样的维护方）：改成等到预期的事件出现（带上限的轮询）再收集；修好之前同一形态的红按本条归因，不以重跑转绿作为通过依据。

## 后端应用池：托管备份目录的操作声明跨文件残留，之后在作用域里复位路由再组合的用例闭合检查失败（2026-12-16，RFC-711 实现门顺带发现，归属待定，未修）

- **现象**：按推送 CI 的应用池单元跑（不隔离、`AW_TEST_SHARED_APP_POOL=1`），3 号分片单元 8（49 个文件，种子 711）里 `tests/rfc247-api-docs.test.ts` 的 AC-22 两个用例（“changing a route’s permission changes what the docs
  say it needs”“adding a route declaration adds it to the docs”）在组合应用时抛 `system-operations.hosted-backup-catalog.v1: declared operation has no mounted binding`（`packages/backend/src/platform/operations/catalog.ts:733`
  的闭合检查）；自拼的 413 个文件的池清单（同种子）里换成 `tests/rfc305-architecture-lock.test.ts`（“route and MCP authorization expose a single permission axis”）或 `tests/rfc359-w5-*` 组合根路由面的一个用例。
- **证据**：未改动的 `712a0a6d7`（RFC-711 之前的 HEAD）上同一单元、同一种子同样失败，RFC-711 的候选与修补后相同——与 RFC-711 无关、看顺序。CI 的种子是 `run_number × 10 + 分片`（`.github/workflows/ci-work.yml:376`），
  推送 CI 偶尔会排出这个顺序。**机制（读码确认；留下声明的是哪个文件未二分）**：描述符路由经 `declareHttpOperation` 把声明放进模块级的 `DECLARED_BY_ID`，只有旧式路由派生的声明记进 `ROUTE_DERIVED_DECLARATION_IDS`
  （`catalog.ts:259`、`:280`）；`useScopedRouteRegistry` 的 `reset()`（`packages/backend/tests/helpers/scopedRouteRegistry.ts` 的 `forgetRoutes`）
  清掉路由与路由派生的声明，留下描述符声明。同一 worker 里先前不在作用域里组合的托管部署应用（有备份目录，例如
  `tests/rfc370-m3-backup-http.test.ts:47` 组合的那种，不用作用域快照）留下 `hosted-backup-catalog` 的声明；其后在作用域里复位再组合不带备份目录的应用（rfc247 的 `:51`、`:70`）时，这条声明没有路由，闭合检查失败。
- **待办**（owner 待定：操作目录的作用域恢复〔RFC-696 T2c〕或托管备份 HTTP 测试的维护方；按 RFC-294 12-09 R31，调度性红格的 owner 由用户指定）：先按上面的单元与种子二分出留下声明的文件，再让它在作用域快照里组合
  （或让作用域的 `reset()` 回到不含先前文件描述符声明的目录）；修好之前，推送 CI 出现同一形态的红按本条归因，不以重跑转绿作为通过依据。
- 2026-12-18（RFC-718 设计门，本机共享进程、不加 `--isolate`）：`tests/architecture/rfc329-mcp-surface-guard.test.ts` 同一症状——RFC-717 起它在作用域里复位路由再组合独立部署（`useScopedRouteRegistry({ reset: true })`），同一进程先组装过托管 HTTP（带备份目录）时组合抛同一句 `system-operations.hosted-backup-catalog.v1: declared operation has no mounted binding`；`703481084` 与 RFC-718 的候选同一种子（2789198036）都是这 3 条，按两者的分片计划，CI 没把它们排进同一单元。RFC-718 给托管装配加了一条描述符声明（`system-operations.delete-hosted-backup.v1`），同一机制下会一样残留。仍按本条归因、owner 待定。
- 2026-12-22（RFC-294 AC-16 / AC-17 的本机全量，核心分片 3/4、种子 7943、单进程）：同样这三条（rfc247 两条、rfc305 一条）、同一句；两个文件单独跑都过。仍按本条归因、owner 待定。

## intent `settleTurn` 读后写会话行：PostgreSQL 上两次结算重叠时把已结束的轮次写回“在途”（2026-12-16，RFC-699 实现门顺带发现，未修）

- 现象：`settleTurn` 在事务里先以普通 SELECT 读会话（`packages/backend/src/modules/intent/infrastructure/intentSqlPersistence.ts:1189`，`loadSession` 在 `:442-457`），再按读到的快照写回
  `in_flight_turn_id`（被取代的轮次写回它读到的在途值）、`turn_seq` 与 `budget_json`（`:1355-1366`）。PostgreSQL 的 READ COMMITTED 下，被取代轮次的结算若晚于当前轮次的结算提交，会把当前轮次写回在途、
  连同旧的预算；SQLite 整个事务在 `BEGIN IMMEDIATE` 下串行，不出现。RFC-699 实现门在两个应用共用一个库的测试里实测复现（卡住的行把已结算为 `questions` 的轮次显示为在途、`questionRounds: 0`）。
- 后果：会话卡在“有轮次在跑”，后续的取消与新轮次都受阻；预算记账丢一次结算的更新。一个应用内需要被取代的运行与会话当前的轮次同时结算（例如工作集打断中止的运行收尾时，接替的轮次恰好也结算），窗口窄但存在；
  提供方切换里源上的孤儿写的是源库，不在此列。
- 归属：功能问题，HEAD 行为，与 RFC-699 的改动无关（RFC-699 的测试已改成按运行分开放行、不再让两次结算重叠）。owner：intent 模块的下一个改结算的 RFC，或用户指定。
- 待办：让在途值由 SQL 决定（例如 `in_flight_turn_id = CASE WHEN in_flight_turn_id = $turn THEN NULL ELSE in_flight_turn_id END`，预算同理按行内当前值计算），或在结算事务里锁会话行（`FOR UPDATE`）；补 PostgreSQL 上
  两次结算重叠的用例。

## 提供方切换的冻结排不空 MCP 工具调用与 webhook 入站派生的工作，冻结后它们仍可写源库（2026-12-15，RFC-706 设计门顺带发现；2026-12-16～17 RFC-712、RFC-713、RFC-714 分三批修完）

- 现象：迁移准入只把业务请求计到 `next()` 返回应答为止（`packages/backend/src/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission.ts:312-320`）；`/api/mcp` 在工具跑完之前就返回流式应答
  （`platform/mcp/server.ts:249-256` 的注释写明 `handleRequest` 在应答头就绪时返回、正文是传输层还在写的流），工具经 `platform/operations/boundOperationInvoker.ts` 直接执行、不过会话的门
  （`bootstrap/daemonSession.ts:213-214` 只包 `app.fetch`）；`/webhooks/...` 不在 `/api/`、`/ws/` 下，冻结时放行也不计数（同文件 `:84`），入站与重放的事件通知 `void deps.events.notify(...)` 不等
  （`modules/integration/application/verifiedWebhookIngress.ts:47`、`replayWebhookDelivery.ts:135`），通知派生的代理启动随之在冻结之后跑。RFC-706 设计门在 HEAD 上两个引擎实测：MCP `resource_write` 的插件创建
  挂在安装里时 `freezeAndDrain` 照样完成（阶段 frozen、在途请求 0），放开后插件写进了已冻结的源库；同样的创建走 `POST /api/plugins` 被计数，排空超时 `database-admission-drain-timeout`。
- 后果：冻结之后落到源库的写，若在复制快照之后，候选库里没有，割接后丢失。
- 同一窗口里的物理资源：MCP 运行时测试的目录按会话 id（`mcp-runtime-tests/{sessionId}`，`modules/resource-catalog/infrastructure/local/mcpDiagnosticsEffects.ts:116`），迁移后的库带同样的会话 id；割接后
  源上的轮次（暂停预算 30 秒，`runtimeDiagnostics.ts:182-189`）与候选的恢复可能动同一个目录（RFC-294 design §10.4“共享资源另判”）。
- 归属：功能问题，HEAD 行为，与 RFC-706 的改动无关（RFC-706 design §3 记为范围外）。owner：system-operations 的迁移准入（RFC-349 一族）或下一个改提供方切换的 RFC，或用户指定。
  **2026-12-16 定 owner**（RFC-294 对账 review-2026-12-16 F52、R43）：RFC-294 plan §5 的 P1 新后继（system-operations 的提供方切换一族），范围扩到“HTTP 应答之后仍在跑、会写库的工作”——流式 MCP 工具、webhook 派生、澄清追问的后台生成（`modules/collaboration/application/clarifyFollowup.ts:233`）、源上的 intent 轮次；先盘点再逐项定排空、取消或交接。它关闭前 AC-15 不整体核销；本条只作证据（plan §0 第 13 条）。
- 待办：让冻结覆盖流式 MCP 工具与 webhook 入站派生的工作（例如计到工具与流结束、冻结期间拒收 `/webhooks/...` 或把通知延到恢复之后），补“冻结后无源库写入”的双引擎用例；运行时测试目录的键要能区分源与候选
  （或割接时由源侧先收尾）。
- **2026-12-16 RFC-712（`da651cdf`）修了第一批**：MCP 工具执行与审计在应用工作准入里排空（`watch_task` 提前返回）；webhook 入站在冻结中验签后暂存、重开或切换之后按到达顺序重放；通知、端点最近投递与 `nudge` 经准入；任务执行的节点结算与工作区收尾在暂停返回之前，代理节点记 `interrupted`。两个引擎的用例与真实的两库切换用例证明冻结之后源库 0 写。余下：请求发起的长工作（intent 轮次、澄清追问、变更叙述、设计辅助、使命驱动与终态观察、批量导入、工作组延迟续跑、运行时测试与其目录的键、统计标记）与 SQLite `query_only` 防线——RFC-713（RFC-294 plan §5 P1）。
- **2026-12-16 RFC-713（`6a8901e2`）修了第二批**：请求发起的长工作——intent 轮次、澄清追问、变更叙述、设计辅助、仓库批量导入、运行时测试的轮次——冻结时中止并在 `frozen` 之前结算，工作组延迟续跑、观察的版本号与标记被排空，统计标记被挡住，两个引擎的用例证明之后源库 0 写；暂停有界、超时可重试并点名句柄，失败细节存下并在设置页显示。运行时测试目录的键未改：源上的轮次在 `frozen` 之前中止并结算，割接时源侧已收尾。余下：使命驱动与执行终态观察的中止与持久重新唤醒、切换之后的即时回滚、SQLite `query_only` 防线——RFC-714。
- **2026-12-17 RFC-714（`6a193de4`）修了第三批，本条关闭**：使命续推、执行终态观察与终态等待经应用工作准入，冻结时在步与步之间停下并留唤醒提示（两个引擎的用例证明 `frozen` 之后源库 0 写）；`development-wake` 句柄恢复（第一拍恢复，之后每 30 秒扫到期唤醒、未消费提示与在途 attempt），重开或割接之后被打断的使命恰好推进一次；
  切换之后的即时回滚可用——守护进程会话的装配、启动步骤与派生 / 簿记写不打首写标记（CLI 与业务写照打），回滚窗口开着时维护推迟、保留待命的源会话，回滚与 finalize 有界等待运行收尾，可预期的拒绝答 409 / 503（真实守护进程：割接即回滚与空闲 32 秒后回滚 200、业务写之后 409、重启之后 409 `restart-required`）；
  SQLite `query_only` 防线在暂停成功后开、`resume` 开头关，关闭冻结的源 0 写。余项另立一条（epoch 1 → 2 切换的回滚时间窗）。

## macOS 夜跑：`rfc656` 的“0020～0023 时的逻辑备份仍能恢复”由 3～7 秒变为 13～26 秒，超过 15 秒上限（2026-12-22，RFC-294 对账 F59 顺带发现；归属查明，2026-12-24 已修，关闭）

- 现象：`backend-macos-nightly` 里 `RFC-656 — epoch-2 history 0021–0024 > a logical backup taken at 0020–0023 still restores into the head across the owner edges` 自 12-13 与 12-15 之间起变慢，按次超时；例：run 50791367284（2026-12-21，`3655e2b05`）15.2 秒、`this test timed out after 15000ms`。
- 归因：变化早于 RFC-294 的 2026-12-16～22 窗口，不归该窗口的后继；引入的提交未查明。Linux 上不红。
- 待办：先按提交二分变慢的那一步（逻辑恢复还是夹具建库），再决定改用例的预算还是改实现；不要只加大时限。
- **查明（2026-12-24）**：是用例自己做得多。它在一条用例里替四个旧版本各恢复一次，每次都要载入整份历史，并把其后每个版本折叠一遍；历史从 25 个版本到 30 个（`87c8b09b1`，RFC-701～703，2026-12-14）之后，要折叠的由 10 步变成 30 步。
  macOS 夜跑上依次是 12-12 的 4.7 秒、12-13 的 3.4 秒、12-15 的 11.0 秒（通过）、12-21 的 15.2 秒与 12-24 的 15.9 秒（两次红）；同一台本机由 1.8 秒变 2.6 秒。GitHub 的 macOS 机器上多出来的那一截没有解释。
- **已修（2026-12-24，`fc2c535fc`）**：每个版本一条用例，各有各的时限；断言不变。夜跑的结果记在 RFC-294 plan §5 的夜间核实里。

## epoch 1 → 2 切换的即时回滚时间窗会被启动写关上（2026-12-17，RFC-714 设计时的读码推断；2026-12-22 实测成立，属手册已写明的行为，关闭）

- 现象（推断）：SQLite 的代次围栏对每条写打首写标记（`packages/backend/src/platform/persistence/sqliteGenerationFence.ts:56-65`），没有 RFC-714 给 PostgreSQL 目标加的首写时间界那样的“不计入”。epoch 1 → 2 切换之后，新代次的启动步骤与派生写（投影、统计、认证“最近使用”等）
  若经这条围栏，会在第一笔业务写之前就关上回滚时间窗（RFC-714 design §5）。
- 后果：若属实，epoch 1 → 2 切换之后“第一笔业务写之前可即时回滚”的窗口很快关闭，回滚只能走反向迁移。
- 归属：功能问题，HEAD 行为，不在 RFC-714 范围。owner：system-operations 的提供方 / 代次切换一族（RFC-349、RFC-395 线）的下一个后继，或用户指定。
- 待办：先实测（切换之后空闲、设置页轮询时标记何时打上）；属实则让 SQLite 代次围栏按同一个首写时间界判定计入，并补“启动写不关窗、业务写关窗”的用例。
- **2026-12-22 实测**（RFC-294 对账 F67；SQLite，一次真实的自动升级）：守护进程自己的启动写在就绪之前约 0.3 秒就打上首写标记，期间没有任何请求，随后 `db migration rollback` 答 `reverse-migration-required`。`docs/release-upgrade-rollback.md` 早已写明“启动本身可能触发首写”“自动模式通常没有可供人操作的首写前窗口”，并要求回退演练在启动之前做——所以这是已写明的行为，不是缺陷，本条关闭。要不要像 RFC-714 对提供方切换那样留出窗口，是产品选择，由用户提出时另立。


## 备份写在最终文件名上、写后不验证；托管恢复的几处缺口（2026-12-17，RFC-294 W9-E 调研发现，RFC-715 之外；备份一半 2026-12-18 由 RFC-716 修，托管部分未修）

- **备份（实测，M1）**：SQLite 与独立部署 PostgreSQL 的备份包由 `tar` 直接写在最终文件名上（`packages/backend/src/platform/persistence/portableBackupArchive.ts:87,138`），写后不回读、不记摘要与回执；在写包时被杀，
  留下截断的 `agent-workflow-<ts>.tar.gz` 与 `backups/.staging-<ts>/`（整库拷贝，永不清理）——`doctor` 报它是“最新的备份”（`modules/system-operations/infrastructure/local/doctorDiagnostics.ts:335-363`），保留策略把它算作留下的一份
  （`platform/background/providerBackupScheduler.ts:61-74`），恢复到解包才报截断。恢复前与迁移前的原样拷贝同样就地写（`platform/persistence/sqlite/rawDbSnapshot.ts:175`）。另有 `.restore-staging-*`、`.raw-staging-*`、`.logical-*` 与 `.restore-upload/` 的遗留无人清理（读码）。
- **托管（读码，调研的辅助 subagent 报告、调研者抽查）**：恢复 Job 只接受 schema 摘要与当前二进制完全相同的备份（`modules/system-operations/infrastructure/crewstation/databaseRestoreArtifact.ts:146-150`），与独立部署的桥接和
  `docs/disaster-recovery.md:273-276` 不一致——schema 变化的版本发布之后，之前的备份恢复不了；Job 的结果 `{restored, backupId, normalized}` 被丢弃（`crewstationDatabaseRestore.ts:45-51`），恢复、续与空操作输出相同；
  验证回执写死 `complete` / `autoResumeSuspended`（`databaseRestoreVerification.ts:127-133`）；备份 `ready` 之前只核对大小与 sha、不回读；`recover()` 只退役别的纪元的 `building` 行（`databaseBackups.ts:99-117`），同一纪元的孤儿行会让之后的备份一直 409；`retire(id)` 没有接线。
- **归属**：功能问题，HEAD 行为。owner：RFC-294 W9-E 的后继（system-operations；备份一批），托管的部分与 RFC-370 一线对齐（RFC-715 design §5 已列）。
- **2026-12-17 承接**：备份的一半由 [RFC-716](../design/RFC-716-backup-publication-protocol/proposal.md)（W9-E 第二批，Draft）承接；托管的对齐项与归档成员的 owner 参与方在其后的一批（RFC-716 design §5）。
- **2026-12-18 Done**：备份的一半由 RFC-716 修（`72e668f6`，CI 修复 `c4135b15`、`b53bb698`）——原子发布、回读验证、回执、尝试记录、清扫，doctor / 指引 / 保留 / 恢复的门都只认已验证的归档；托管的对齐项（发布 `ready` 之前回读对象、同一纪元的孤儿 `building` 行、`retire(id)`、目录验证只 `stat`、Job 输出）与归档成员的 owner 参与方仍在后继一批。
## 评审迭代时回滚快照缺失，HTTP / MCP 回 500 `internal-error`（2026-12-10，RFC-685 实现门顺带发现，未修）

- 现象：迭代（重跑）前的工作区回滚计划发现快照不在时，`prepareWorkspaceRollbackPlan` 抛 `HumanGateOperationError('human-gate-operation-manifest-invalid', 'workspace rollback snapshot is missing for …')`
  （`packages/backend/src/modules/collaboration/application/prepareWorkspaceRollbackPlan.ts:39-47`）。该类继承 `Error` 而不是 `DomainError`（`domain/humanGateOperation.ts:64`），
  HTTP 的错误映射（`platform/http/errorResponse.ts`）认不出它，POST `/decision` 与 MCP `submit_review` 回 500 `internal-error`，日志多一条 “unhandled error”。用户看不到“快照缺失”这个原因。
- 归属：功能问题，HEAD 行为（`84fe72f50` 起即如此）；RFC-685 是保持行为的迁移，原样保留（RFC-685 design §3）。
- 待办（owner：下一个改人门决定日志的 RFC，或用户指定）：给这类可预期的拒绝一个 4xx 与码（例如把 `HumanGateOperationError` 映射成冲突类领域错误），并补 HTTP / MCP 层的用例。

## MCP `dispatch_task_questions` 的 `entryIds` 描述与行为不一致（2026-12-10，RFC-689 调研，未修）

- 现象：工具把 `entryIds` 描述成 “Restrict to these entries; omit to send everything staged”（`packages/backend/src/modules/collaboration/inbound/mcp/gateTools.ts:452-455`），处理器把 `args.entryIds` 原样交给路由操作（`:460-465`）；省略时路由得到空列表，以 422 `entry-ids-required` 拒绝（`inbound/http/taskQuestionRoutes.ts:256-265`），决定入口也拒空列表（`application/questions/questionDispatch.ts:393-398`；RFC-689 之前在 `infrastructure/taskQuestionDispatch.ts`）。按描述省略参数的 MCP 调用方得到 422。
- 归属：功能问题，HEAD 行为；RFC-689 是保持行为的迁移，原样保留。
- 待办（待用户定）：改描述（必填、非空）还是改行为（省略时发送全部待下发；RFC-132 PR-D' 起路由要求显式列表，改行为是产品取舍）。
- **同一个操作的另一处**（2026-12-25，RFC-294 收口时把 54 个 MCP 工具对着 v0.20.1 与 `bea8fd8be` 各调用一遍看到，两版一样，未修）：`entryIds` 里全是不存在或已经派过的编号时，回答是 `ok: true`、`dispatchedEntryIds: []`，
  正在等人的任务却照样被放行，引擎空跑一轮再停下（`application/questions/questionDispatch.ts:694-725`：没有可派的行也提交一次决定）。空跑的那几秒里交上来的反问回答被拒：`illegal-task-transition … cannot release-human`，过后再交就成功。
  页面不会给出这样的编号，只有直接调接口或 MCP 的一方碰得到。待办（先定产品行为）：没有可派的行时不放行任务，或拒绝并说明是哪个编号。

## PostgreSQL 15：预检接受，但应用查询用到 16 起才有的 `pg_input_is_valid`（2026-12-05 观察，未修）

**现象**：RFC-656 实现门在 PostgreSQL 15.20 上跑升级矩阵分片与 `rfc395-o3-owner-facts`：4 例与两个矩阵分片因 `function pg_input_is_valid(text, unknown) does not exist` 失败，HEAD 上同样如此；
16 / 17 / 18 正常。**待办（owner：用户指定）**：要么把最低版本提到 16 并让预检拒绝 15，要么去掉对该函数的依赖。

2026-12-14 在 `0561999c2` 的 [RFC-702/703 托管检视](../packages/backend/tests/rfc703-hosted-material.test.ts) 与原 [RFC-630 过程事实](../packages/backend/tests/rfc630-process-facts.test.ts) 用例中再次复现。两者在准备第一条任务、回读完整任务投影时执行了相同 SQL。PostgreSQL 15 均在第 6903 个字符报 `42883`，16 均通过。错误发生在托管检视操作之前。[分版本验收记录](../design/RFC-703-workflow-evaluation/acceptance.md)保留了失败项。

## `runGit` 带 signal / 超时的读法只等 stdout 250 毫秒，高负载下把成功的 git 命令读成“退出 0、无输出”（2026-11-16，RFC-499 集中验证实测，未修）

**现象**：本机高负载（10 核，1 分钟负载 40～50）下，RFC-499 的复跑里 `single-nonroot-member-workspace` 候选与对照各红一例，都是任务准备在 git 上失败、由准备绑定的 `space()` 重放落库的错误：

- 候选（SQLite，root sparse：子任务恢复准入也查成员在位）：`mounting '<root>' failed: git worktree add failed: fatal: invalid reference:`——交给 `worktree add` 的引用是空串。
- 对照（PostgreSQL，多成员：物化的根与成员路径与检查点布局一致）：`ref '(default)' not found in …/src-0`（`ref: null`，mountPath `api`）。

两边的 `util/git.ts` 与准备的本机 effect 逐字相同；同一文件的其余用例两边都过，全量 SQLite 里这个文件 113 / 113。

**根因**：`packages/backend/src/util/git.ts` 的 `runGit` 带 `signal` 或 `timeoutMs` 时先等子进程退出，再用 `raceWithFallback(outPromise, 250, '')` 读 stdout / stderr（第 261～262 行与第 287～288 行；`util/process.ts:472`）——250 毫秒内没读完就回落为空串，退出码照旧。这个上限防的是孙进程继承写端、`.text()` 永远等不到 EOF；副作用是机器忙、读管道慢于 250 毫秒时，一条成功的命令被读成“退出 0、无输出”。`git rev-parse --verify <base>^{commit} --` 成功时必然打印对象名，所以“退出 0、空 stdout”只能来自这条回落：

- 候选那例落在 `createWorktree` 的基准解析（`util/git.ts:1028`，第 1046 行取 `baseRev.stdout.trim()`）：空串当作基准提交交给 `git worktree add -b <branch> <path> ''`，git 报 `invalid reference:`。
- 对照那例的形态与同一回落落在准备的解析步骤相符（`modules/source-control/infrastructure/local/fileRepositoryPreparationEffects.ts:152`，第 186 行取 `resolved.stdout.trim()` 作 `resolvedCommit`）：基准提交读成空串，物化时解析空引用失败，按 `repo-group-ref-not-found` 报“默认引用不存在”。

**影响**：负载高的机器上任务启动可能被误报为引用不存在或 worktree 创建失败；凡带 `signal` / `timeoutMs` 调 `runGit` 再用 stdout 的地方都走这条读法。

**待办（owner：用户指定）**：让回落可区分——读满上限仍未 EOF 时不以“退出 0 + 空输出”返回（例如标记截断并按失败处理，或只在管道仍被占用时才截断），并给 `rev-parse` 这类成功必有输出的调用加“成功却无输出即失败”的判据；带回归用例（可用迟迟不交 EOF 的假管道复现）。

## CI：macOS arm64 runner 容量不足，macOS 作业未被分配 runner 就被取消（2026-11-04，已自行恢复）

**现象**：2026-11-04 15:00～19:00（UTC）之间，主 CI 的 macOS 作业（`Build production binary + e2e artifact (smoke) (macos-latest)`、`Playwright e2e (macos-latest shard N/4)`）反复以 `cancelled` 结束，`runner_name` 为空；作业注记为 `The job was not acquired by Runner of type hosted even after multiple attempts`，并附 GitHub 的 `Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.`。受影响的 exact SHA 运行：`3d3f21e4b`（run 41848657338）、`9c1a6f2a9`（41854437159）、`21ae7afa3`（41867668794）、`98cd1706f`（41881968088），非 macOS 作业全部通过。

**处置**：只重跑失败作业（`gh run rerun <id> --failed`），每次只补跑仍未拿到 runner 的分片；四个运行分别在 attempt 6 / 6 / 5 / 2 全绿。重跑只作佐证：这些作业在被取消前从未开始执行。

**判据**：`runner_name` 为空且注记含 `not acquired` 就是容量问题，与提交无关；拿到 runner 后真红的分片要另看日志（`98cd1706f` 的 macOS 3/4 就是这种，见下一条 Windows / macOS 长旅程条目的 11-04 补记）。

**2026-11-24 补记**：同一形态在 11-24 再次出现，连续三个提交的主 CI 受影响，都未重跑：RFC-565 `ff3442970`（run 45423073198）的 macOS e2e 2/4、4/4 没有分到 runner；RFC-566 `948d2353c`（run 45427856452）的 macOS 构建与 e2e 1/4～3/4 没有分到 runner，分到 runner 的 4/4 在第一步下载构建产物时失败（`Artifact not found for name: agent-workflow-e2e-macos-latest`——构建没有跑时，下游分片是这种红法，同样与提交无关）；RFC-567 `f8dc493ec`（run 45437638521）的 macOS e2e 4/4 没有分到 runner。三次的非 macOS 作业（含 ubuntu / windows 的同一套 e2e）全部通过。后继证据按祖先关系取：`f8dc493ec` 的 run 里 macOS 构建与 e2e 1/4～3/4 通过，覆盖前两个提交缺的那几格；macOS 的 4/4 自 `4f1dcae66`（run 45410978530）之后没有新的结果。

**2026-11-24 再补记**：RFC-568 `0a1069435`（run 45451751255）的 macOS e2e 4/4 同样没有分到 runner，当天连续四个提交都缺这一格（ubuntu 与 windows 上的同一套 e2e 每次都通过）。同一提交还撞上另一种与提交无关的取消：windows-platform 的 push 运行（run 45451751345）跑到 `Typecheck` 时被工作流的并发组取消，注记 `Canceling since a higher priority waiting request for windows-platform-refs/heads/main exists`——同一个工作流的定时运行（run 45452927828）在 17:50（UTC）对同一个提交启动并顶替了它。**判据**：注记含 `higher priority waiting request` 就是并发组顶替，不是用例红；取顶替它的那次运行（同一提交时就是 exact SHA 的结果）作证据，不必重跑。

**2026-11-24 收口**：RFC-569 `412767ff0`（run 45464888702）70 / 70 全绿，macOS 的四个 e2e 分片都分到了 runner 并通过；它是上面四个提交的后继，其间没有改 e2e 用例、前端与 Playwright 配置，所以缺了四次的 macOS 4/4 由这一次按祖先关系补上。四次都没有重跑。

## CI：`ubuntu-latest` 切到 Ubuntu 26.04，Playwright 1.60.0 装不上 chromium（2026-11-03 起，e2e-full 夜跑红）

**现象**：`e2e-full-nightly` 的四个 Playwright full tier 分片在 2026-11-03（run 41646305256，`2eeaf4585`）与 2026-11-04（run 41841464254，`19ba4671b`）两晚都在装浏览器这一步失败：`Cannot install dependencies for ubuntu26.04-x64 with Playwright 1.60.0!` → `ERROR: Playwright does not support chromium on ubuntu26.04-x64`。`RFC-319 覆盖账本对账` 随之拒绝对账（语料不完整）。两晚的 runner 镜像分别是 `ubuntu26/20261025.179` 与同系列，11-02 及以前的夜跑全绿。

**归属**：与任何提交无关，是 GitHub `ubuntu-latest` 镜像升级到 26.04 后 Playwright 1.60.0 不支持该系统。

**主 CI 只是暂时没炸**：主 CI 的 `Playwright e2e (ubuntu-latest …)` 同样跑在 `ubuntu26/20261101.186` 上，`bunx playwright install-deps chromium` 也打印同一句 `Cannot install dependencies …`，但因为浏览器缓存命中（键是 `bun.lock` 的哈希），跳过了会报错的 `playwright install --with-deps chromium`，复用旧镜像上装好的 chromium。**一旦 `bun.lock` 变化导致缓存未命中，主 CI 的 ubuntu e2e 会以同样的报错红掉。**

**2026-11-05 补记**：`git-protocols-e2e`（gitea HTTPS + SSH clone，ubuntu）也在「Install Playwright (chromium only)」这一步以同一句 `Playwright does not support chromium on ubuntu26.04-x64` 失败：定时运行 41666448235（11-03）、41862366197（11-04）与 RFC-447 `531566b35` 的 push 运行 41988443750 都是这一步，11-02 及以前全绿。与提交无关；重跑不会变绿，等上面的待办决定。

**待办（需用户决定，owner：用户指定）**：二选一——把 Linux 上跑 Playwright 的作业钉到 `ubuntu-24.04`（`ci.yml` 的 e2e 矩阵、`e2e-full-nightly.yml`、`e2e-webkit-nightly.yml` 等），或升级到支持 Ubuntu 26.04 的 Playwright 版本（依赖升级，需随之跑全量 e2e）。

## RFC-359：schema 对账守卫不含**外键**，已实测到一条只在 SQLite 上存在的外键

`tests/architecture/rfc359-w5-t19g-schema-contract-reconciliation.test.ts` 逐项对账的是
CHECK / 索引 / UNIQUE / 触发器，**不含 FOREIGN KEY**。2026-09-13 在迁 `rfc232-owner-list` 时实测到
至少一条漏网的：

- `tasks.owner_user_id REFERENCES users(id) ON UPDATE no action ON DELETE set null`
  —— 写在 `db/migrations/0020_rfc036_task_collab.sql:1`，drizzle 的表声明里没有
  （`src/db/schema.ts` 的 `ownerUserId: text('owner_user_id')` 不带 `.references()`）。
  PostgreSQL 的 schema 由 drizzle 声明生成，所以**那边没有这条外键**。

用户可见后果：SQLite 上删掉一个用户，他名下任务的 `owner_user_id` 会被置空；PostgreSQL 上不会，
留下悬空 id。这正是 W5-T19g 头注释说要消灭的形态（一个引擎有保护、另一个没有），只是外键这一类
从未进入它的清点口径。

**规模已清点（2026-09-13，实跑迁移链 + drizzle 声明逐表比对）**：184 张表，SQLite 实时 142 条外键、
drizzle 声明 134 条，差异**全部单向**——8 条 SQLite 有而 PostgreSQL 没有，0 条反向：

```
development_missions: reopened_from_mission_id -> development_missions(id)
memories:             superseded_by_id         -> memories(id)
memories:             supersedes_id            -> memories(id)
node_runs:            container_run_id         -> node_runs(id)
repo_group_nodes:     child_group_id           -> repo_groups(id)
task_collaborators:   added_by                 -> users(id)
tasks:                owner_user_id            -> users(id)
users:                created_by               -> users(id)
```

**已试过一遍并回退（2026-09-13）**：把 8 条按实时动作写进 `db/schema.ts` 后，清点确实归零
（142 = 142），typecheck / `rfc349-schema-contract` / `rfc359-w5-t19g` / architecture 663 守卫全绿。
**但上不了车**——PostgreSQL 侧的不可变 schema 历史只有一种 append 步骤类型
（`PostgresqlIndexUpgrade`，`platform/persistence/postgresqlMigrationSequence.ts`），它硬性要求
①`rowContract` 逐字不变（外键属于其中的「键」）②只接受非 unique 的普通覆盖索引
③一步 PG 升级必须配一条**新增的 SQLite 迁移**（而这 8 条在 SQLite 侧本来就有，不会新增迁移）。
实跑 `bun run db:rfc349-postgresql-schema -- --append 0003_…` 直接报
`index-only upgrade changed a row, codec, key or disposition`。

**待办**（定形任务见 `design/RFC-359-database-provider-unification/plan.md §5cc` 的 T-FK1/2/3）：
先给升级机制加一种**约束新增**步骤类型（与索引新增并列，不改既有 3 步的 digest），
再补声明 + append 一步，最后把外键并入 W5-T19g 的对账口径。
还要想清楚存量库上加外键遇到既有悬空行怎么办（先清洗，还是 `NOT VALID` 分两步）。
清点做法：`PRAGMA foreign_key_list(<table>)` 对 `getTableConfig(t).foreignKeys` + 列级 `.references()`。

## RFC-349/359：周度 `postgresql-evidence` 的真 PG 故障/恢复矩阵在 2026-09-13 的计划运行里红了一条

> **已修（2026-09-23）**：不是 flake，是**自 `b214688e1`（09-04）起的稳定红**。那笔提交有意让迁移会话不受
> `statement_timeout` 约束（打开目标时置 0），而矩阵的「超时」格仍靠触发器 `pg_sleep(5)` 撞 1s 语句超时——注入
> 必然落空，`captureFailure` 报「expected … to fail」（栈落在第 319 行）。改为按现行设计注入**锁超时**：另一会话
> 持有目标表排他锁，复制撞迁移会话保留的 `lock_timeout`（55P03）。这一改又照出真缺陷：复制阶段的 55P03 被分类成
> `copy-permanent`、迁移不可续跑——已并入瞬态码表（与 57014 / 40P01 同类），单测锁在
> `rfc349-database-migration-runner`。本地 Bun 1.4.0 + 真 PG 连跑 5 次全绿。
> **更正**：下表 09-18 那次「绿」是该 job 被 **skipped**（只跑了 HTTP P95 套件），不是矩阵通过；本机 Bun 1.3.13
> 上这条报的是另一种错（`close()` 的 `Connection closed`），复现必须用仓库钉死的 Bun 1.4.0。
> **故障矩阵修好后 job 第一次跑到崩溃续跑矩阵**，又撞一条过时判据：续跑成功（finalized、用户行在、归档表已删），
> 但期望表数写死 `184`、schema 已有 192 张——改为取自逻辑合同（`ab5049419`）。此后 postgresql-evidence
> 全部 job 绿（run 35843898830，含故障矩阵、26 个崩溃点、weekly 档大迁移与 180s 双引擎 soak）。

`postgresql-evidence` workflow（`on: schedule: cron '30 3 * * 0'`，不进推送门）2026-09-13 的运行里
`PostgreSQL crash matrix + 100-client full seed` 这一格失败，失败用例是：

> `RFC-349 real PostgreSQL target fault/resume matrix > disconnect, timeout, deadlock, constraint
and storage faults roll back row plus receipt before exact resume`（6229.81ms）

同 run 里 `RFC-349 hosted external PostgreSQL evidence contract` 与 `RFC-349 database migration runner`
的各条都是 pass，所以红的是**真 PG 目标上的故障注入/恢复那条**，不是判据契约本身。
产物也没生成：`No files were found with the provided path: test-results/rfc349-postgresql-evidence-linux.json`。

**归属**：这条 run 的 headSha 恰好是当天最后一个提交（`434060937`，**纯文档**），但那只是因为计划任务
checkout 默认分支 HEAD——不是那个提交引入的。要按失败用例自己的 owner 追。

**未决**：①这条是 flake 还是真回归要先定（同一 workflow 可 `workflow_dispatch` 手动重跑，
带 `target_sha` 钉到具体提交做二分）；②它是 RFC-359 AC-7/AC-9 依赖的真 PG 证据面，
红着不该长期挂。

**后续数据点**（同一条用例、同一个断言 `expected the real PostgreSQL target operation to fail`，即五种故障注入里
有一种**没有让目标操作失败**；栈只给到 `captureFailure`，看不出是哪一种）：

| 日期       | 触发        | headSha                 | 结论                                            |
| ---------- | ----------- | ----------------------- | ----------------------------------------------- |
| 2026-09-14 | dispatch ×5 | `56713f376`…`070af2205` | 全红                                            |
| 2026-09-18 | dispatch    | `e7831c498`             | 该 job **skipped**（非绿，见上方更正）          |
| 2026-09-20 | schedule    | `5663a01a6`             | 红                                              |
| 2026-09-23 | dispatch    | `6936c133e`             | 红（run 35832424184；同 run 其余四个 job 全绿） |

## RFC-359：`inspectHumanReview` 是**同步**公共端口，PostgreSQL 上按签名实现不了

`modules/task-execution/public/participants.ts:373`

```ts
inspectHumanReview?(executionRef: string): DigitalEmployeeHumanReviewState | null
```

实现（`modules/task-execution/composition/digitalEmployeeExecution.ts:235`）靠 bun:sqlite 的同步游标
`.get()` 当场取行；消费方 `modules/digital-employee/application/runtimeService.ts:1289` 也按同步用。

PostgreSQL 上没有同步读 ⇒ 这个端口在 PG 侧**无法实现**。今天不炸只因为端口是可选的（`?`）、
PG 的执行参与者装配没提供它——于是 PG 部署上数字员工的**人审状态投影直接缺失**。
这不是「两边行为不同」，是「一边有、一边没有」。

**未决**：把端口改成 `Promise<… | null>`，实现改 await，`runtimeService` 那一处跟着 await。
改动面小但穿过公共参与者合同，要和 digital-employee 那条线一起定。
详见 `design/RFC-359-database-provider-unification/plan.md §5cj`。

## 审计报告索引（`design/`）

| 报告                                                                                   | 主题                                | 状态 / 未决                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design/scheduler-audit-2026-06-10.md`                                                 | 调度专项深查                        | 2 P0 + 9 P1；WP-1~10 路线；重构走 RFC                                                                                                                                                                                                                                                                                                 |
| `design/task-execution-architecture-audit-2026-08-03.md`                               | 任务执行**架构**审视                | 7 维 + 对抗复核；72 存活 → 12 issue（2 P0）+ 5 根因 + WP-0~10 路线；**WP-0 是一行配置修依赖门禁失明，必须先做**                                                                                                                                                                                                                       |
| `design/dedup-audit-2026-06-13.md`                                                     | 全仓重复实现                        | 68 确认 + 4 伪重复；9 处已漂成 bug；路线 §5                                                                                                                                                                                                                                                                                           |
| `design/flag-audit-2026-07-07.md`                                                      | 标志位控流                          | 六大 P0 + ≥12 真 bug + RFC-G1~G10；**§8 有 3 决策点待用户拍板**                                                                                                                                                                                                                                                                       |
| `design/frontend-primitive-audit-2026-07-21.md`                                        | 前端公共原语                        | 160 确认 / 91 驳回；头号=三态闸门 + ErrorBanner 缺 onRetry；5-RFC 路线（部分已落 RFC-214）                                                                                                                                                                                                                                            |
| `design/test-guard-audit-2026-07-21/`                                                  | 测试防护缺口                        | 131 缺口 / 9 逃逸机制 / 15 结构守卫；加固批已落 + RFC-212（WS 授权撤销，方案 D）                                                                                                                                                                                                                                                      |
| `design/ux-audit.md` · `design/ux-functional-audit-2026-07-16.md`                      | UX / 功能                           | 见报告                                                                                                                                                                                                                                                                                                                                |
| `design/workgroup-e2e-audit.md`                                                        | 工作组 e2e                          | 见报告                                                                                                                                                                                                                                                                                                                                |
| `design/codex-impl-gate-misc-2026-07-22.md`                                            | Codex 实现门杂项                    | 见报告                                                                                                                                                                                                                                                                                                                                |
| `design/RFC-224-opencode-execution-identity/capability-regression-audit-2026-08-04.md` | RFC-224 能力回退全量裁决            | 6 实锤事故史 + 16 收尾修复；裁决 A/B/C 三栏；4 条 B 候选挂本文末节；RFC-255 进行中                                                                                                                                                                                                                                                    |
| `design/system-commons-unification-audit-2026-08-12.md`                                | 系统公共功能全局归一审计            | 11 路并行审计；31 新发现 + 9 处登记面失真对账 + 22 条决策台账（D1-D22）；处置=包①随批落地 + RFC-284…289 路线                                                                                                                                                                                                                          |
| `design/dual-provider-parity-audit-2026-09-04.md`                                      | 双 provider 语义对账（SQLite ↔ PG） | 153 对全覆盖；**7 P0**——**已端到端实证：真 PostgreSQL 上每个任务在铸出任何 node_run 之前必 failed**（P0-7 延迟提问自动派发子系统在 PG 未实现、占位符运行时抛错；SQLite 对照组正常）+ ~28 P1 + ~21 P2 + 5 存疑；其中 6 条已由 RFC-357 PR-3 修复，**~49 条待处置**；底座层 13 对零缺陷；**workgroupTurns 两套引擎未对拍，建议单独一轮** |

## 运行时 / 沙箱能力收口盘点（2026-07-31，RFC-237 root 事故后自查）

> 问题背景：root 部署事故暴露「claude env 三处手拼、生存性注入漂移」。本节回答「opencode / claude-code 的运行时与沙箱能力是否已完全收口」——**核心执行链已单点化 + 防漂移锁；剩余豁口均为已知、已登记、有意分期，非静默漂移**。
>
> ⚠️ **2026-08-12 对账注记**：RFC-276（2026-08-10）已物理删除 sandbox/containment/netless/verified 机制体系（`services/sandbox/`、`runtime/opencode/verifiedPlan.ts`、`runtime/binarySnapshot.ts` 等均不复存在）。本节条目中依赖这些机制的部分（binarySnapshot 封印、ContainmentCoordinator、verified 执行身份、bwrap/Seatbelt）已失去载体；与机制无关的部分（claude env 装配、会话捕获、models 列举归位等）仍有效。引用前先对照 `docs/OPENCODE_CONFIG.md` 现行契约；逐条重定性已登记为独立欠账（见 `design/system-commons-unification-audit-2026-08-12.md` §7）。

**已收口（单一权威点 + 锁）**：spawn 入口 = `RuntimeDriver.buildSpawn/buildBusinessSpawn`（RFC-143，runner/smoke/distiller/systemAgentRun 零手搭）；运行时判别 = `narrowedSystemPermissionProfiles` 能力声明 + rfc143 强化源码锁（`!==`/`kind`/`defaultRuntime` 形态全盖，allowlist 显式）；二进制封印 = `runtime/binarySnapshot.ts` 单模块（opencode 旧名 re-export、claude intent 分支、claude mcpTest、opencode mcpTest verified 链全部经它，rfc224 callSites 锁）；claude env = `assembleClaudeEnv` 单装配点（uid 依赖注入可测 root 行为、目录级 env-surface ratchet 禁第四份变体）；会话捕获 = driver 能力方法三件（captureSessions / captureSessionsToSink / startLiveCapture）；containment 准入 = `ContainmentCoordinator.admit()` 单一事实源（RFC-233，driver 只声明 profile，bwrap/Seatbelt 渲染 `sandbox/policy.ts` 单点）；opencode verified 执行身份全套（单 builder / serve 单 owner / hermetic env / store owner-lease，`rfc224-source-reachability` 整卷锁）；claude 凭据桥 = `prepareClaudeConfigDir` 单点（仅 credentials 文件）。

### ✅ 已收口（2026-07-31 批）

- **claude argv 双拼** → `claudeDeclaredControlArgv` + `CLAUDE_HEADLESS_BASE_ARGV` 单点（`runtime/claudeCode/spawn.ts`）；`mcpTest.ts` 改经它，字节等价已锁；env-surface ratchet 扩展到 argv 控制面。
- **models 列举 opencode 分支在路由层** → 搬进 `runtime/opencode/models.ts`（hermetic 快照 + source guard + cache fence 原样内聚），路由变 kind-blind，rfc143 allowlist 中 `routes/runtime.ts` 条目已摘除；测试注入 seam 显式化为 `ListModelsOpts.testOnlySnapshot`。
- ⏳ **改 agent 没有下游守卫，删 agent 有**（RFC-358 设计门对抗审查查实，2026-09-04，本 RFC 按用户裁决 D6 只做知情提示、不拦截）：
  `deleteAgent` 会全表扫 `workflows` 并以 `agent-in-use` 拒绝删除一个仍被引用的 agent（`legacy/agent.ts:766-816`），
  而 **update 路径两个 provider 都零下游检查**——`legacy/agent.ts` 的 prepare/commit 与
  `postgresqlIntentApplyResourcePorts.ts` 的 agent 分支，校验方向全部朝上游（「A 引用了谁」），没有一条问「谁引用了 A」。
  于是把 agent 的 `outputs` 删掉一个端口，可以让全库任意数量的既有工作流变得不可启动，全程零提示；最早在
  `taskLaunchGate` 抛 `workflow-invalid` 才暴露。RFC-358 只在意图确认页列出「引用该 agent 的既有工作流 N 个，本次未校验」
  （`validation.agentDownstreamWorkflows`，不进 INTENT.md），**没有**加拦截——理由是「先改 agent、再改工作流」是合法的
  迭代节奏，拦截会破坏它。真要守，需要产品先定失败语义（保存期拒绝 / 启动期拒绝 / 仅告警），扫表逻辑本身现成。

- **`validateBinaryPath` 弱校验** → 保存期对齐 exec 期封印契约（单一绝对规范路径 或 无分隔符 PATH token；拒相对片段/`..`/尾斜杠/带参数串），仍不做文件系统存在性检查（TOCTOU 假象 + 阻断「先配置后安装」）。
- **bwrap 祖先链诊断** → `RootOwnedBwrapQualificationError.finding` 结构化定位（level/path/uid/mode/violation），判定本身未放松；runner 镜像漂移这类事件可一眼归因。

### ⏳ 未决（→ RFC-242 三件套已落档，待用户拍板三个决策点）

- ✅ **`all-deny` 名实不符** 已收口（RFC-242 T4 / PR-1）：claude 系统面（distiller / smoke / intent）物化为 `--tools ""`，并引入显式 `surface: 'system' | 'business'` 分流——业务面刻意保持 RFC-111 形状（用户决策：存量零破坏），泄漏由测试锁防复发。**2026-08-06 探测面按规则 7 显式回退（`probeDispatchShape`）**：冒烟收紧后探测测的是业务节点**从不运行**的形态——fork（CodeAgent/GLM 网关）的网关/模型映射在自家 settings 里，`--setting-sources ""` 把配置层切掉 ⇒ 业务全绿而探测必红（显式传 `--model` 也救不回）。conformance probe 的职责是**预测 dispatch 行为**，现改为构建业务 unconstrained 形状（bypassPermissions + 完整 env/settings）；能力影响：探测子进程回到宽形态——admin-only 路由、二进制本就管理员所选、cwd 为一次性临时目录，风险增量极小。**distiller / intent / commit-push 等系统面保持 declared-control 不变**（锁：`runtime-buildspawn` 探测形态用例 + `rfc237-claude-env-assembly` surface 泄漏锁 + `runtime-smoke` argv 捕获集成锁）。
- ✅ **无平台级网络围栏** 已收口（RFC-242 T5 / PR-3）：**受控** claude 业务节点（agent 声明了 permission）的**启用 local MCP** 现在落入平台无网边界——`claudeCode/netlessMcp.ts` 复用 opencode 既有的 `materializeNetlessWrapper`（0500 wrapper + 0400 manifest）+ `__opencode-netless-subprocess`（stdio 全 inherit），`--mcp-config` 的 local 条目改指 wrapper；containment profile `opencode-verified-v1` **重命名**为运行时中立的 `model-child-netless-v1`（单一 bundle，两 driver 各按需申请；`verifiedManifest` 的 id 字面量判断改为从注册表 `childBoundary` 派生）。macOS 实测：fenced 子进程 `curl` = 000、worktree 写入正常、`$HOME` 落在私有 scratch（gated 测试 `RUN_SANDBOX_ITEST=1`）。**残留（有意）**：未声明权限的存量节点仍不设围栏（用户决策：存量零破坏，收窄靠 `unconstrained` 告警驱动）；**放行 Bash 的受控节点也不设围栏**——实测 macOS 嵌套 `sandbox-exec` 不可行（`sandbox_apply: Operation not permitted`），故 child boundary 会顶掉 runner outer sandbox；claude 的 Bash 子进程尚未走 wrapper（design §4 C-2 未做），此时下围栏等于用 shell 的文件系统边界换 MCP 的网络边界，净亏，故保留 outer 并打 `claude-mcp-netless-skipped` 告警。**C-2 是解除该排除项的唯一前提**。
- 🔁 **RFC-242 T5 复核修复批已上库**（对抗性安全复核 + Codex 实现门各一轮，两边独立命中同两条）：2 个逃逸（伪造 `.git` 指针劫持 git 可写 allow-back；scratch 子目录 symlink 重入劫持 HOME/TMPDIR）+ 6 个功能回归/静默降级（npx 解释器丢失且失败静默、合法 env key 硬失败、相对命令解析基准、git 身份丢失、密钥仍进 bwrap argv、preSpawnVerify 只验形状、需求↔物化判据漂移）。逐条与红/绿证据见 `design/RFC-242-.../design.md §4.5`。**路径投影已提取为单一权威** `services/runtime/netlessProjection.ts`（两运行时共用，差异用显式参数表达）——重复实现正是那条逃逸的根因。
- ✅ **受控 claude 节点的 MCP 工具全被拒** 已修（随 RFC-242 T5，实测发现）：`--permission-mode dontAsk` 下 MCP 工具必须命中 `--allowedTools` 才可调用（claude 2.1.220 实测：`Permission to use mcp__x__y has been denied because Claude Code is running in don't ask mode`）——`--tools` 只管内置装载集。PR-2 的受控业务形状没下发 allowlist，等于**声明了 permission 的 claude 节点一个 MCP 工具都调不动**（存量 `bypassPermissions` 形状放行一切，故只有受控节点中招）。现按节点自己的 MCP 名字下发 `mcp__<name>__*`（不用宽泛 `mcp__*`）；同一次实测确认内置工具的 cwd 自动放行不受影响。
- ⏳ **macOS 上被围栏的 claude 节点失去 runner outer sandbox**（RFC-242 T5 复核 P1-2，**已澄清、未消除**）：`model-child-netless-v1` 在 Seatbelt provider 上是 `provider-child-only` 拓扑（嵌套 `sandbox-exec` 不可行），child 边界**只包 local MCP 子进程**，claude 主进程（Read/Edit/Write/WebFetch **进程内**执行）此时无任何平台文件系统边界，只剩 `--tools` + `dontAsk` cwd 判定这层运行时内约束。**这不是 claude 独有**：verified opencode 的 write/edit 同样在 server 进程内（`opencode/packages/opencode/src/tool/write.ts` 用 FileSystem 服务不 fork），RFC-227 早已对它做同一笔交易（`sandbox/index.ts:114-131` 注释即此）。Linux 无此问题（`runner-outer-and-child` 两层共存）。**本轮已做**：design §4.3 措辞更正（原文"outer 由 child Seatbelt 取代"不准确）+ 每节点打 `claude-mcp-netless-outer-dropped` 告警。**未采纳"暂不申请该 profile"**：driver 不得按 provider/OS 分叉（RFC-227），要按能力区分就得在 RFC-233 coordinator 新增一档 childBoundary，而它在 macOS 上只能收场为「receipt 报 contained 却不施加 child 边界」（RFC-227 明令禁止）或「`enforce` 下 blocked」（拦死今天能跑的任务）——都比现状差。**正解 = C-2（Bash 走同一 wrapper）**，届时 macOS 也能把全部模型可控子进程收进 child 边界，交换消失。
- ⏳ **预览与准入的 MCP 集合不一致**（RFC-242 T5 复核 P2-8，**未修，仅登记**）：`services/task.ts:1394-1400` 的启动期 containment 预览按 `agent.mcp` 取 MCP，`services/runner.ts:1049-1053` 的实际准入按 **dependsOn 闭包并集**取 → 两边可能算出不同的 containment profile，`enforce` 下会「放过 launch 再在 dispatch 拦住」。opencode 同形（**既有**问题，非本切片引入），claude 因新申请 profile 而**新可达**。正解是两侧共用同一个闭包解析函数（`scheduler.ts` 的 MCP 预载已有闭包逻辑可复用），属独立切片：预览是 UX 早拦、准入是权威，二者输入必须同源。
- ✅ **已修（RFC-280 §7.1，2026-08-12 对账销账）：remote MCP 的 header 曾随 `--mcp-config` inline JSON 进 claude argv**——三条 claude 路径（业务/系统 agent/测试台）已统一改为写 `0600` 的 `mcp-config.json` 文件传路径（`runtime/claudeCode/driver.ts:64-73` "THE mcp-config write"），argv 不再携带 header；当年存疑的「`--mcp-config` 是否接受文件路径」已实测成立。at-rest 半边（`mcps.config.headers` 明文入库待 secretBox）仍未决，见下文凭据 at-rest 节。
- ⏳ **隐藏子命令与 daemon 共用 `main.ts` 顶层 import graph**（RFC-242 T5 实测登记，未修）：`__opencode-netless-subprocess` 每次被 fork 都要付整个 daemon 的 import 成本——dev 模式（`bun run src/main.ts`）首答 ≈ **210ms**，裸 bun ≈ 10ms，生产单二进制热态 ≈ **140ms**、**冷态首次 ≈ 646ms**。而 claude **在 init 事件冻结 MCP 可用性**（裸 server 加 sleep 对照：`0s → connected` / `0.3s → pending` / `1.0s → pending`，pending 的工具整回合不出现），于是：dev 模式常态偶发丢 MCP 工具；生产热态稳定 connected，但**升级/首次部署后的第一个受控 MCP 节点**实测会 `pending`。正解：把 CLI 子命令改成惰性 `await import`，让隐藏子命令只加载自己需要的模块；同样惠及 opencode local MCP 与 RFC-238 playground。
- ✅ **业务侧 `preSpawnVerify` 空转** 已修（随 RFC-242 T5）：`SpawnPlan.preSpawnVerify` 自 RFC-237 起只有 `systemAgentRun` 会 await，`runner.ts` 业务路径从未调用——T2 的封印二进制 TOCTOU 复检一直没生效。现在 `Bun.spawn` 前 await，identity code 经 `executionIdentityFailureCodeOf` 保真上报（runner 级红绿锁：`rfc242-claude-netless-mcp.test.ts`）。
- ✅ **claude 业务节点世代差** 已收口（RFC-242 T1-T3 + T6，`design/RFC-242-claude-runtime-security-parity/`）：声明了 `permission` 的业务节点现在执行封印副本（`preSpawnVerify` 边界再验）、controlled env、以及由 `claudeCode/permissionMap.ts` 冻结映射表推导的 `--tools` 工具门；核心矛盾（`agent.permission` 是 opencode 词汇的 verbatim 透传、claude 无等价词汇，`shared/schemas/agent.ts:196`）由该映射表显式回答，`ask`→deny+告警、未知键 fail-closed、模式规则保守收敛并披露粒度损失。**未声明权限的存量节点按用户决策（2026-07-31）保持全权 + `claude-business-unconstrained` 告警**——这是有意保留的逃生阀，不是漏网：T6 的防复辟 ratchet（`rfc237-claude-env-assembly.test.ts`，含变异实证）锁死「已声明权限的节点绝不退回 bypassPermissions」，且「只有空声明 `{}` 才走非受控形状」，任何把逃生阀扩大的改动都会红。
- 设计接受项（已声明差异、非漂移）：claude 无 same-instance attestation（docs + 设置页附注已标）。

## 权限 / 安全审计（2026-07-15，7 路并行）——**无独立报告，全文在此**

RFC-099 资源 ACL + 任务成员制 + auth 层全面审计。骨架扎实（单一事实源 `services/resourceAcl.ts`、admin 按 identity 不按 permission、RFC-170 OCC CAS 无 check-then-write 缝、prompt 归属隔离双锁、五资源 detail 404 同形防探测、禁用/降权每请求即时收敛）；缝集中在**非 HTTP 旁路 + 后备旧路由 + 前后端门漂移**。多项被 2-3 路 agent 独立命中（可信度高）。

### ✅ 已修复并推送（origin/main 硬验证）

- 后端 `bda0d4fb`：worktree-files 缺门 + symlink 逃逸、OIDC 开放重定向、repos 任意路径、retryNode 先 CAS 后校验、workgroup addMembers 不落 collaborator（均带红→绿回归）。
- 前端 `fb7ccda3`：memory 门 `usePermission→useIsAdmin`、登出 `queryClient.clear` + IDB 草稿清理 + draftStore 改名（前端 4296 测试绿）。

### ⏳ 未决 P0（**安全，待用户拍板**）

- ✅ **已修（RFC-204，2026-08-12 对账销账）：cached_repos 明文 URL 含 git 凭据跨用户泄漏**——wire schema 已删除明文 `url` 字段（`shared/schemas/cachedRepo.ts:5-15` 注明 "the plaintext `url` field is GONE from the wire"，仅上 `urlRedacted` + 脱敏 `localPath`），launch 改按 `cachedRepoId` 复用、daemon 侧解析真实 URL（即当年登记的正解第二案）。内部结构 `services/gitRepoCache.ts` 仍持原 url 供 daemon 侧 git 操作，不出 wire。

### ⏳ 未决 P2（一致性 / least-privilege / 审计）

- ✅ **workgroup 六资源中唯一无 method 权限点** 已收口（RFC-247 T2）：`workgroups:read/create/update/delete/execute` 五点落地，等价照搬现状（全给 user 基线）。
- ⏳ **插件安装继承完整 daemon env，且生命周期脚本 RCE 面仍开**（RFC-247 设计门 P0 的**残留**；2026-08-12 对账修正记载）：`services/pluginInstaller.ts` 用 `spawn(bin, args, { env: process.env })` 跑 npm。**本条此前记载「RFC-247 已加 `--ignore-scripts`」与源码不符**——pluginInstaller 从未有该 flag（grep 零命中；有的是脚本节点依赖安装 `scriptDepsEnv.ts:165`），npm 生命周期脚本这条最直接的 RCE 仍在。另 2026-08-12 审计补充：其 `runCommand`（`pluginInstaller.ts:766-806`）超时仅单 pid SIGKILL、无树杀无 drain 界，npm 孙进程会泄漏——**该半条已销账（2026-08-14 对账）**：RFC-284 的 `runManagedProcess` 收编已落地，`pluginInstaller.ts:775-790` 现在走树 TERM→宽限→KILL + 有界 drain，孙进程泄漏面已闭。**仍开的是 `--ignore-scripts` 与 env 两件**（`:277-289` 的 install 参数无该 flag、`:781-787` 仍转发 daemon 全量 `process.env`），即 RFC-247 的 AC-36。**2026-08-14：RFC-247 已终结，其 AC-36 经用户决定不做**（呈报后的知情决策，非遗漏），本条不再挂靠任何 RFC，作为存量条目留档。若日后要做，落位按 RFC-294（pin `be31dd62`）§2 归 `resource-catalog/plugin`（§18 owner 表无此条 ⇒ 不受 W4 串行门约束）。
- ⏳ **RFC-253 有四条验收标准从未实现，而文档一度声称已交付**（2026-08-04 第二轮实现门抓出，proposal 已逐条订正为未交付）：**AC-27 env 值脱敏**——详情/列表直接返回定义、YAML 导出直接序列化、前端明文 `TextInput`，**在它落地前节点 env 不应存放真实密钥**；**AC-32 存量 JSON/YAML 输入框迁移**——`JsonField`/`McpFields`/`PluginFields`/YAML 导入框全部仍是 `TextArea`，只有脚本节点用了 `<CodeEditor>`；**AC-35 读投影**——解释器路径与 depsHash 写进了 `runtime_params_json` 但 `NodeRunSchema` 无字段、DTO 不读，设计门 P1 要求的恰是「光写库不算」；**AC-33 事件同形**——脚本事件 payload 是 `{"line":…}` 包装而 agent 写裸行，导致详情抽屉 pretty-print 成对象、`/stdout` 端点拼出 JSON。另有两处「说了没做」已在代码注释里订正为事实：`containedSpawnRegistry.ts`（Bun.spawn 站点棘轮，plan T11）从未存在、`collectScriptDepsEnvs`（依赖缓存 GC，plan T25）零调用方且接上前需先跳过在途 `.build-*` 目录。
- ⏳ **RFC-253 的 `scripts:author` 只治理执行的「形状」，不治理流入的「内容」**：敏感投影已覆盖节点自身字段、入边形状与完整 wrapper 祖先链及其循环退出项，但**上游节点的输出内容**天然不在其中——改写上游 agent 的提示词即可改变流进 `AW_PORT_*` 的字节而投影不变。这是结构性的（把内容纳入投影等于让该权限点治理整张图）。因此一个把输入喂进 shell 的脚本，其信任边界等同于它的上游。已在 `scriptNode.ts` 的投影文档里显式声明该范围，不再宣称「覆盖一切改变宿主执行内容的输入」。
- ⏳ **RFC-253 脚本节点是 `filter.*` / `diff.*.textconv` 侧入口的第二个消费者**：`util/gitHardening.ts:29-33` 自陈 `-c` 压不住这族通配名，留作 RFC-252 的独立切片。脚本节点因此存在一条**围栏外**路径——脚本往工作区写 `.gitattributes` + repo-local `filter.<n>.clean`，随后 daemon 侧快照 / merge-back 的 `git add -A` 会在沙箱外以 daemon 身份执行它，这会绕过节点声明的 `network: 'deny'`。**威胁模型差异**：脚本作者按 RFC-253 D19 是 admin/manager（本就具备宿主权限），所以这条链的现实价值是防**依赖供应链**（三方包做坏事），不是防作者。RFC-253 已在 AC-13 显式声明该边界而非宣称覆盖。修复归 RFC-252 的通配名切片。
- ⏳ **RFC-253 脚本进程与 agent 同档地不受「写 appHome 之外」限制**：外层沙箱不是 jail（`services/sandbox/policy.ts`：Linux `--bind / /` 可写、macOS `(allow default)` 只限制 appHome）。脚本节点继承这一姿态，未新增缺口，但也未收紧；收紧属 RFC-252 G2/G3 范围。
- ⏳ **RFC-253 脚本进程在 macOS 上存在 `setsid()` 后代逃逸**：与今天的 agent 完全同档（共用 `killProcessTree` 的进程组语义，Seatbelt 路径无 PID namespace / parent-death）。脚本 fork 后自立进程组即可在父进程退出后继续写工作区。未为脚本单造 macOS 机制，需要 containment owner 决定是否给 `descendantLifetimeBound` 补强保证。
- ⏳ **RFC-254（v1 无害，未来 Windows containment 前必修）：`services/sandbox/policy.ts` 的 `validatePolicyPath` 规范化闸 `normalize(path) !== path` 对 Windows 是 `/`-only**——`path.normalize('/home/aw')` 在 Windows 把 `/` 改写成 `\`，于是任何正斜杠路径都被判「invalid sandbox … path」抛错。**v1 无害**：Windows 无隔离 provider，该策略计算路径在生产从不触达（core 在 bootstrap 前 fail-closed）；仅 `rfc233-containment-coordinator` 的 bwrap 用例以 POSIX fixture 路径触到、已 `skipIf(win32)`（续十四诊断时发现）。但**一旦落地 Windows containment provider（RFC-254 提到的 Job Object/AppContainer 未来向）**，该闸须改成平台感知规范化（先 `resolve` 再比、或按 sep 归一），否则会拒绝一切合法 Windows sandbox 路径。
- ⏳ **RFC-254（v1 edge-only，未来必修）：`services/runtime/opencode/sealedInputs.ts` 的 `removeSealedTree` symlink 分支在 Windows 上 `rm(symlink, {force:true})` 抛 EFAULT**（Bun-Windows symlink rm 怪癖）。v1 edge-only：生产 hermetic layout 不含 symlink（`prepareHermeticOpencodeLayout` 直接拒绝 symlinked root——该拒绝在 Windows 真机验证**有效**，见 `rfc224-hermetic` 的 store-unsafe 用例），故该分支只被测试 afterEach 清理触到（已在测试内 `unlink(link)` 规避）。但若未来某受封树在 Windows 上含 symlink 子项，清理会 EFAULT ⇒ symlink 分支宜改用 `unlink`（不 follow）而非 `rm`（续十六诊断时发现）。
- ✅ **RFC-254 已修（`d6fdb0a3`，真机 Windows 11 ARM64 确证）：verified 业务 plan 在 Windows 两处真生产缺陷（Code→Audit→Fix 主线整条曾坏）**。bug#1 `netlessProjection.ts:resolveNetlessGitCommonDirs`（被 `verifiedPlan.ts` 无条件调）拒 git-for-Windows 正斜杠 `--git-common-dir`（`C:/repo/.git`），因 `isLexicallyCanonical` 用真 OS path 编解码（win32 反斜杠）⇒ 每次 plan abort `source-changed`。修：git 输出 `.split('/').join(sep)` 归一 host 分隔符（POSIX 恒等）。bug#2 `sealedInputs.ts:snapshotManagedSkillTree` 断言封根 POSIX mode `0o500`，但 win32 chmod 由只读属性合成（只读目录读回 `0o444` 且不真正封目录）⇒ 每 managed-skill plan `store-unsafe`。修：mode 断言用 `statMetadataIsAuthoritative(process.platform)` 门控（仅 POSIX），win32 改用既有 `sealDirectoryOwnerOnly` DACL 封根。**确证方式**：真机用**真 git+真 fs 调生产函数（非强制平台）** probe，两 bug 修前 FAIL/修后 OK；`rfc254-verified-plan-win32.test.ts` 双层锁（源码锚跑每条 POSIX CI 腿 + win32-gated 运行时真机 4/4 pass）。**为何验收+套件都漏**：VM `C:\aw` 非 git overlay + `rfc224-verified-plan` 强制 `process.platform='darwin'` 做 POSIX 模拟 ⇒ 真 win32 路径零覆盖。
- ✅ **RFC-254 已修（`6458aac2`）+ 完整 plan 真机端到端确证：bug#3 `netlessProjection.ts:assertRegisteredGitWorktree`（linked-worktree 注册路径正斜杠）**。加了「完整 `buildVerifiedOpencodeBusinessPlan` 在真 win32」win32-gated 测试（真 git **linked worktree** + `mode:'off'` 无-containment admission = Windows v1 真实形态，`ContainmentCoordinator` mode off → 'none' plan）扫 bug#3+，**当即扫出 bug#3**：仅当 common dir 在 worktree 外（linked worktree，**每个真实任务都用** `git worktree add`）才走 `assertRegisteredGitWorktree`；`git worktree list --porcelain` win32 同样正斜杠 ⇒ `registeredPath` 过不了 `isLexicallyCanonical` ⇒ store-unsafe。bug#1/#2 子函数 probe 用 plain clone（`.git` 在内）从不经过，唯完整 plan（真 linked worktree）暴露。修：同 bug#1 `.split('/').join(sep)`。**真机 5/5 pass（含完整 plan build）⇒ verified Code→Audit→Fix 主线在 Windows 现已跑通**；CI 进 `windows-platform.yml`。**killGroup 纪律第三次奏效**：不满足「两子函数已修」就 skipIf 收工，逐层深挖才挖出 bug#3。**bug#4 补记**（`fa5bb21d`）：`verifiedPlan.ts:989` RFC-256 machine-config 计数用 `sourceEnv.HOME`（原生 Windows 不置 HOME）⇒ store-unsafe 拖垮整条 plan build（T11b 回归），改用 `realHome`。是 x64 `windows-platform` CI 腿（干净 checkout）挖出的——**VM overlay 缺 `machineConfig.ts` 陈旧掩盖了它**（记 `docs/dev-gotchas.md`）。
- ✅/⏳ **RFC-254 full-plan 覆盖推进（`rfc254-verified-plan-win32.test.ts`，真机 7/7 pass）**：完整 plan 用例现覆盖 **CORE**（`bash:'deny'`、无 skills/MCP/plugins、`mode:'off'` 无-containment、删 HOME 模拟原生 Windows）**+ skills-in-plan**（一个 managed skill 走完 `inspect`+`snapshotManagedSkillTree`+注入 frozen prompt，真机断言 skill body 落进 manifest ✅ 已证，不再是「大概率」）。**扫时发现 local MCP 在 verified 路径的架构约束（非 win32 bug，平台无关）**：`executionIdentity.ts:businessOpencodeIdentityDigest` 要求 local MCP 的 `command[0]` 必须是 **sealRoot 内的封装 wrapper**（`contained(sealRoot, command[0])`），而该 wrapper 由 containment provider 的 netless 边界产出；**Windows v1 无 provider（RFC-254 D1）⇒ `mode:'off'` 不产 wrapper ⇒ 带 local MCP 的 agent 在 Windows verified plan build 会 `execution-identity-mismatch`**（POSIX `mode:'off'` 同理，故非 win32 特有）。这是「local MCP 需 containment provider」的既有设计约束在 Windows 的体现，**属未来 Windows containment provider（Job Object/AppContainer）的范畴**，非 T31 plan-build 缺陷。**`bash:'allow'` 已扫（真机 7/7）**：Windows 无 sealed shell（`SEALED_SHELL_SUPPORTED=false`）时完整 plan build 干净通过（null shell 路径被正确处理，非假设），未发现 bug#5。**仍未扫**：plugins closure（受 `pluginInstaller.ts:295` 并发方阻塞）。
- ✅ **RFC-254 容器簇尾部 2 文件已处置（`feb80ae0`/`da5d6813`，真机确证）**：①`rfc238-mcp-test-execution-material`——2 个 local-material 用例经真机诊断确认根因是 `containment()` 强制 seatbelt/bwrap provider 物化 netless wrapper、Windows v1 无 provider ⇒ wrapper ENOENT（+ POSIX fixture），`test.skipIf(win32)` 2 用例（remote 仍跑）。②`rfc238-mcp-runtime-test-real-e2e`——`ConflictError` 根因确认是 mock runtime（`.js` 拷无扩展名 `bin/mock-claude`）在 win32 不可 spawn（turn1 不应答），测试 fixture 局限非产品缺陷（生产走 `snapshotExecutableExtension` 真 `.exe`），`test.skipIf(win32)`。**均非真 win32 bug**（provider-依赖 / test-fixture 局限）。**至此 RFC-224/227 verified-path + containment 簇 win32 全清（0 fail 全簇），task#3 完成。** 待未来 Windows containment provider 落地时，local-MCP/netless 相关 skip 用例需补 win32-canonical fixtures 重新激活。
- ✅ **RFC-254 已修（续三十五，真机 Windows 11 ARM64 + opencode 1.18.13 + glm-5.2 端到端确证 `STATUS=done`）：verified **执行**路径（不止构建）在 Windows 跑通，修 3 处 win32 生产缺陷**。用 `runNode`（生产 verified 路径）跑整条业务节点，逐层挖出（每层修完才现下一层）：**bug#5（关键）`GIT_CONFIG_GLOBAL=NUL` 打死 git-for-Windows**——git-for-Windows（MSYS2）只认 `/dev/null`、把 `NUL` 当文件名 `access` 失败 ⇒ opencode worktree 探测失败落 `global`/worktree=`/` ⇒ session `path` 非 `""` ⇒ `validateSessionIdentity` `/path` 拒（**Windows verified 路径彻底不可用的元凶**）；修＝`platformExec.ts:GIT_NULL_CONFIG_PATH='/dev/null'`（host 无关）用于 3 个 `GIT_CONFIG_GLOBAL` 站点（hermetic/models/fffCapability），`git diff --no-index -- NUL` 两处保留 `nullDevice()`（git 特判 diff 空侧）。**bug#6** bootstrap 逐请求 `Math.min(2_000,…)` 太紧（opencode 首个 `/config/providers` 冷初始化 ~1.86s，越 2s 被 abort → `DirectHttpError(request-aborted)` → 被 `stableFailureCode` 兜底成 `mismatch`）；修＝逐请求用 `bootstrapTimeoutMs`（phase 级 `runWithDeadline` 已限）。**bug#7** `verifiedInventory.ts:writeVerifiedInventorySnapshot` 的 `(mode&0o777)===0o600` 断言 win32 恒假（新文件读回 0o666/0o444）；修＝同 bug#2 用 `statMetadataIsAuthoritative` 门。**诊断法教训**：`stableFailureCode` 对任何未识别异常兜底 `execution-identity-mismatch`，故续三十四「bug#8=inventory mismatch」是假象（真因是上述 DirectHttpError/DirectApiValidationError 被折叠，inventory 形状实际匹配 1.18.13）——win32 verified 调试须在 launcher child 唯一顶层 catch 抓**真实异常类型+stack**，勿信兜底码。测试：`rfc224-hermetic`/`rfc254-platform-exec`/`rfc254-verified-plan-win32`（T31b 三源码锚）；qualification 1033/0（100 文件）。`WINDOWS_SYSTEM_FORWARD_ENV`/SystemRoot 曾疑为因，实测证伪已回退（git 无 SystemRoot 也跑、Bun `process.env` 大小写不敏感）。
- ⏳ **RFC-254 唯一已知 win32 可靠性缺陷（续三十七 T41 真机定论：代码侧无可靠解，唯一确定解＝部署侧 Defender 排除）：verified 服务端 flaky 冷启动 ~⅕–⅓ 失败**。RFC-224/227 每次运行把 **175MB** 的 opencode.exe 新拷进私有密封目录再 exec；Windows Defender（真机默认 ON）在拷贝落盘瞬开始扫描并短暂持锁，exec 撞进扫描窗口 ⇒ 服务端进程零输出瞬退（exit code **5=ACCESS_DENIED**/段错误，`Bun.spawn` 有 pid 但进程瞬死）⇒ launcher 见 stdout 流关闭无 listen 行 → `bootstrap-failed`（`verifiedLauncher.ts:monitorServerStdout` 的 `!sawListen`；易误判慢启动/超时）。**续三十七 T41 真机定论（ARM64 + 1.18.13 + glm-5.2，证伪续三十五两条旧假设）**：①**内容寻址缓存复用密封二进制**（按源 digest、每次 exec 前 + launcher spawn 前重哈希＝安全等价）已实现四门全绿（POSIX 逐字零影响、win32-gated）并**已撤销**——**对本缺陷无效**：把同一份已落盘缓存 `.exe` **反复 exec** 仍 ~⅕–⅓ 零输出秒退（30s 窗口 8 次探针：5 listen / 3 `EXITED-NO-LISTEN lines=0`；**密封目录 vs 未密封目录 4/5 vs 4/5 完全同率** ⇒ DACL/位置/文件名皆非因；先前「reuse 版 bootstrap-failed ×2 vs disable 版 done ×1」实为同一 ~⅓ flaky 抽样噪声），故续三十五「Defender 首次扫净后缓存 clean ⇒ 后续 exec 免扫」**被证伪**（那句的 12/12 是 image-map 层孤立探针、不代表整条 serve）；②**有界 respawn 重试**（4 次/launch）实测 10 launch 9 成、仍有「连杀一簇」漏网，非可靠解（印证 exec 层 ~50% 老结论）。即 Defender 在**每次进程加载期**拦杀镜像、不因「扫过一次」放行后续 exec。**唯一确定解＝ops：对 appHome/密封根加 Windows Defender 排除**（operator 执行需管理员：`Add-MpPreference -ExclusionPath '<appHome/密封根>'`，可加 `-ExclusionProcess 'opencode.exe'`），应写进 Windows 部署文档作装机必备；**代码侧不再堆 exec 层重试/内容缓存**（治标、脏 RFC-227 信任核心）。详见 `dev-gotchas.md` §跨平台 RFC-254 T41 条。
- ⏳ **RFC-254 收尾跟进（2026-08-07 拆为独立跟进项；核心已 Done）**：RFC-254 核心（Windows 原生执行 + verified 路径 + 7 处 win32 生产缺陷 + flaky 冷启动定论）已交付并真机验收、`design/plan.md` 索引标 Done；以下 D3 in-scope 但需 **CI 基建 + 人工基线评审**、与核心交付可分离的项拆出独立跟进：**① T32 A 类残留**——(a) e2e 的 `.sh` 假二进制照 T29 姿势编译为参数化原生产物（win32 不能执行 `.sh`）；(b) 拆卸期 `EBUSY`（bun:sqlite 句柄 GC 才释放，走 `tests/fixtures/tempDir.ts:removeTempDirSync` 的 `Bun.gc(true)` 姿势）；(c) `spawn('npm')` 撞 `.cmd` 垫片（win32 需 `npm.cmd` 或经 shell）。**② T33** 工作流 windows 视觉腿 + 第三套 win32 视觉基线（46 张/40 场景，需人工确认基线）。**③ T34** `e2e-webkit-nightly` 加 windows 腿。**④ T35** 全矩阵收敛（连续 3 push windows 腿零未登记红）。判据：均为 CI-pipeline / 视觉基线产物，需 CI 环境执行 + 人工基线评审，不在核心可靠性关键路径上。Job Object/AppContainer、DPAPI、windows-arm64 隔离另属**显式非目标**（后续独立 RFC）。**⚠️ 2026-08-07 补记：`.github/workflows/windows-survey.yml` 已按用户指示删除**（它自己的文件头就写了「Deleted once the matrix legs in ci.yml take over (T35)」，但删除发生在 T35 收敛之前）。后果：**T33 与 T34 失去执行载体**——T33 的 46 张 win32 视觉基线原本由该 workflow 的 `--update-snapshots` 步骤产出并上传为 artifact 供人工评审，T34 的 webkit 测量也在其中。重启这两项时须**先重建一个非门禁的 `workflow_dispatch` 勘测作业**（关键约束照抄原文件：`continue-on-error: true`、per-job `concurrency` 且 `cancel-in-progress: false`——放进 `windows-platform.yml` 的取消组里必然跑不完、backend 腿需 240 分钟预算而门禁分片只有 15 分钟；「要产出的步骤排在要测量的步骤之前」，否则一截断就什么产物都没有）。删除前的完整实现见 `ca4acfd9` 的该路径。
- ⏳ **RFC-254 纵深健壮性（低优先，生产当前免疫）：`netlessProjection` 的 `realpath`（fs/promises）在 Windows 不展开 8.3 短名**。`realpathSync`/`realpath`（JS 版）对 `C:\OPENCO~1\...` 原样返回短名且 `resolve(p)===p` 为真，而 git（`--git-common-dir`/`worktree list`）恒返回长名 ⇒ 若输入 worktree 路径是短名形，短↔长不一致会踩 canonicality/containment ⇒ source-changed/store-unsafe（真机短名探针复现；`realpathSync.native` 走 `GetFinalPathNameByHandle` 才展开长名）。**当前生产免疫**：worktree 根出自 `os.homedir()`（长名）。**风险面**：admin 把 appHome 配在短名目录下、或任何把短名路径喂进 verified 链路的入口。**若要纵深加固**：verified 链路 win32 上统一用 `realpath.native` 展开（敏感核心，需重跑 qualification + 全平台核 native 行为）。测试侧已用 `longTemp`（`realpathSync.native`）规避（GitHub tmpdir 是 `RUNNER~1` 短名，见 `docs/dev-gotchas.md`）。
- ✅ **`shared/schemas/mcp.ts` 的过期注释断言已订正（2026-08-14，RFC-247 收口档 3）**：原注释写「opencode `McpLocalConfig` 没有 `cwd` 字段，所以我们故意不做」。本次重新对本机 checkout 核实：`packages/core/src/v1/config/mcp.ts:11-13` 与 `packages/core/src/config/mcp.ts:18` **都有 `cwd: optional(String)`**（"Relative paths resolve from the workspace directory"）。注释已改写为陈述**行为**而非不可能性：我们仍不下发 `cwd`，故 stdio 子进程继承 opencode 进程目录 = 任务 worktree。**是否开放 `cwd` 是个没人做过的产品决策**（开放等于给 MCP 作者一个把子进程指出 worktree 的旋钮），保留为待决而不在注释里自行裁决。零行为变化。⏳ 剩余待决：要不要开放 `cwd`。
- ✅→⏳ **`/ws/repo-imports/:batchId` 无 gate 频道——WS 半边已修，REST 半边待拍板**（RFC-285 B6②，2026-08-13）：BatchRecord 自创建携 `ownerUserId`（发起路由 actor 注入，绝不来自请求体），WS 升级门=发起者 ∨ 资源管理员，缺行/非发起者**同形拒绝**（batch-not-found；矩阵锁 ws-repo-imports.test.ts）。**剩余待拍板**：同数据的 REST 面 `GET /api/cached-repos/imports/:batchId`（getBatchSnapshot）与 `POST .../rows/:rowId/retry` 仍是 token-only、任何持凭据者可读/可重试他人批次——收紧属能力收缩、不在 RFC-285 已批准的 E 清单内，按 CLAUDE.md 收缩门槛呈用户逐项确认后另行落地（判定读点 `batchOwnerUserId` 已就位，接线是小改）。 **2026-08-26 追记（RFC-329 设计门 P1-8）**：影响面比原记载更大——`mcp_only` 令牌今天被 purpose 门挡在 REST 之外（`routes/registry.ts:188-193`），但 MCP dispatch 按 RFC-247 D2 **清除 purpose**（`mcp/dispatch.ts:125-139`），所以一旦给这两条路由补 MCP 工具，就等于把这个已知无门的跨用户读取/重试**第一次开放给自动化通道**。RFC-329 因此明确**不补**这两个工具（用户 D12 拍板），并在 `rfc329McpSurfaceLedger.ts` 里以 `not-in-scope` 登记。收紧仍待拍板；收紧之前不应给它们做工具。
- ✅ **空 PAT scopes = 全量 role 权限** 已收口（RFC-247 T5）：`auth/actor.ts` 的 `patScopes.length>0` 短路删除，PAT 分支恒走 `resolveTokenPermissions`，空矩阵 = 只读。
- ✅ **任务操作面无写权限点 / `tasks:cancel:own|all` 零引用死点** 已收口（RFC-247 T2）：两个死点从目录删除；cancel/resume/retry 归 `tasks:execute`，范围仍由 `canViewTask` 承担（这正是代码一直以来的真实行为）。
- ✅ **`GET /api/mcps/:id` 明文返回 `config.env` / `headers` / `oauth.clientSecret`** 已收口（RFC-247 PR-3）：`redactMcpRecord` 此前只写了规则、没有任何调用方（PR-2 的「已接两条出口」只对 `redactGitUrl` 那半成立）；现补 `serializeMcpFor(record, source)` 作为唯一出口，接在 `routes/mcps.ts` 五个序列化点。仅对 PAT 通道脱敏，session 读原值（人能打开编辑器，藏字节只是 UX 退步）。**发现路径**：写 MCP 工具测试时意识到 `resource_read(kind='mcps')` 会把它直接送进模型上下文。
- ⏳ **`redactSensitiveString` 漏掉带前缀的环境变量名**（RFC-247 实现门顺带发现）：`SENSITIVE_KV_RE` 是 `\b(token|api_key|…)\b`，而 `_` 是词字符 ⇒ `\bapi_key\b` **不匹配** `OPENAI_API_KEY=…`。而「agent stdout 回显环境变量」正是它要防的主场景。未在 RFC-247 内放宽：该正则同时被 RFC-030 的 MCP 探针持久化与 daemon 日志共用，松词边界会连带影响它们的过度遮蔽风险，属那两处 owner 的决定。缺口已在 `rfc247-token-redaction.test.ts` 里用一条**显式断言**锁住（写明是 KNOWN GAP），改动时会立刻看见。**2026-08-14 收口方向（对齐 RFC-294 pin `be31dd62`）：别去松这条正则的词边界。** `design.md` §15.3 要求 W0 建 **secret canary 与 serializer/logger capture 负测**、logger fields 服从 key registry + data class——正解是把 `OPENAI_API_KEY=…` 这类带前缀的形态登记成 canary 的一条负测，由 data-class 机制统一覆盖三个消费方，而不是在共用正则上放宽词边界去连带影响 RFC-030 的 MCP 探针持久化与 daemon 日志。
- ⏳ **`mobile-task-detail` 视觉场景非确定性（2026-08-04 取证）**：RFC-253 推送后 `visual-regression-nightly` 该场景红，1090 像素（1% ）差异，形态是**画布节点整体上移约 30px、横向与页面其余部分逐像素不变**。**同一 SHA `f864d30c` 重跑 attempt 2 直接 success** —— 同样字节两种结果，故属场景不稳而非某次改动引入。排查过程排除了三个候选：RFC-253 新增的 CSS 全部带命名空间（`.code-editor` / `.canvas-node__script-*` / `.script-*`）+ 纯 `--code-*` 变量，命不中只含 input/agent/output 的画布；中间两个提交一个纯文档、一个只碰 shared schema（`agents.network`）。**待验证的成因假设**：`canvas/wrapperFit.ts` 的 `DEFAULT_NODE_SIZE_BY_KIND` 自陈是「xyflow 尚未测量时」的兜底尺寸，若 `fitView` 在测量前跑就会得到不同的垂直居中——这与「只垂直位移、横向不变」的形态吻合。**按 CLAUDE.md「重跑就过了不能当通过依据」登记而非略过**；owner 是视觉门禁那条线（RFC-054 场景 / RFC-250 近期连续在修 Linux 与跨平台视觉门禁）。修法方向：让该场景在断言前显式等待节点测量完成（而非等固定时长），或把相机固定成不依赖测量的确定值。
- ⏳ **`local backend shard wall-clock timeout > timeout still kills the process group when its TERM-compliant leader exits first` 在 hosted macOS runner 上红**（2026-08-11 观测，RFC-281 推送时撞上）：`local-gate-runner.test.ts`（测 `scripts/test-backend-sharded.ts` 自身的分片超时治理，owning commit `a48c18a0` / `6750165e`）在 `9b1a2fde` 的 `Backend tests (macos-latest shard 3/4)` 挂——期望 stdout 含 `term-compliant-parent-ready`，实收只有 `TIMEOUT after 100ms; sent SIGTERM…`：**子进程还没来得及打印就绪标记就被超时杀了**。用例的窗口是 100ms timeout + 50ms grace，在 hosted runner 上过紧。**与 RFC-281 无关**（该轮改动是 runner 的 boundaryMounts + 纯函数 + 测试，完全没碰分片脚本或该测试文件）；**同 commit 的本机 macOS 全绿**（`gate:local` 四分片 9439 pass，该文件单跑 13 pass），CI 前一版 `2262df76` 同一 shard 也是绿。登记而非当噪音略过（CLAUDE.md 禁「重跑就过了」）：需要分片基础设施的 owner 判定是放宽窗口（如 leader ready 后再起算超时、或 200ms/100ms）还是标记为环境敏感。
- ⏳ **`RFC-210 ref naming safety > ref names pass git check-ref-format for hostile paths` 在满载机器上超时**（2026-08-14 观测，RFC-247 收口档 3 跑本地门禁时撞上）：该用例串行 spawn **12 次** `git check-ref-format` 子进程（6 条 hostile path × pool/worktree 两个 ref 函数，`rfc210-submodule-topology.test.ts:132-139`），用的是 bun test 的 **5s 默认超时**。撞上时本机同时压着三份测试负载（一份被 kill 但留下孤儿分片的 gate + 新起的 gate + 另一 session 的 vitest），该用例耗 5005ms 超时；**清掉负载后单独跑同文件 15 pass / 320 ms**——差一个数量级以上，且失败形态是超时而非断言失败。归因：与当轮改动（docs 路由 / publicOrigin / tokenAudit / mcp schema 注释）零交集，也不是被别人的 `gitSubmodule.ts`/`util/git.ts` WIP 改红（那会是断言失败）。**登记而非当噪音略过**（CLAUDE.md 禁「重跑就过了」）：本仓 `gate:local` 自身就是 4 分片并发，多人并发跑门禁是常态，所以「12 次子进程 spawn 挤不进 5s」在正常协作节奏下还会复发。修法方向留给该测试 owner：给这一条显式放宽超时（它的成本是 12 次 spawn 而非逻辑慢），或把 12 次调用收敛成一次批量校验。
- ⏳ **`RFC-227 REAL macOS Seatbelt provider (gated)` 在 hosted macOS runner 上间歇性红**（2026-08-02 观测）：commit `1e87b6a1` 的 `Backend tests (macos-latest shard 2/4)` 挂在「denies app secrets, seal writes, and child network while preserving worktree writes」；**同一 shard 在严格包含它的 `f67db859` 上是 success**，且该轮改动完全没触及 containment。登记而非当噪音略过，是因为 CLAUDE.md 禁止「重跑就过了」作通过依据——需要它的 owner 判定是真时序缺陷（真实 `sandbox-exec` 子进程 + 网络探测本就时序敏感）还是 runner 环境抖动。复现线索：失败耗时 5034.88ms，接近某个 5s 超时。
- ⏳ **MCP 收敛工具只覆盖 CRUD**（RFC-247 实现门 P2）：`resource_read`/`resource_write` 的 `method` 枚举只有 list/get/create/update/delete，因此 workflow copy·export、workgroup rename、repo refresh、memory archive·unarchive 这些**已对令牌开放**的路由，MCP-only 客户端够不着。要么扩 method 枚举，要么给它们具名工具——属 v2 的「MCP 面做多宽」范围，本轮未做。**2026-08-14 收口方向（对齐 RFC-294 pin `be31dd62`；按 `6e8c4f9f` 仓规只引小节号）：不要扩 `method` 枚举。** `McpBinding = {operationId, toolName}`（`design.md` §13.1）是 operation↔tool 一对一，`plan.md` **W4-A** 要求「HTTP RouteMeta 与 MCP tool 映射引用同一 operation id/handler」，§13.1 结尾又明禁 catalog 导出 generic invoker——扩枚举正是往 generic invoker 方向加固。等 W4-A 落地时这条自动消解。 **2026-08-26 现状更新（RFC-329）**：人工门那部分已由 RFC-329 以**具名工具**补齐（反问 / 工作组 / fusion 三个门共 21 个），本条剩余范围收窄为**三类资源域运维面**：skills 内容面 11 条、workflows validate、四类 rename、workflows·workgroups copy、`cached-repos refresh`、mcps probe + runtime-test 9 条、全部 `GET .../acl` 读面、`scheduled-tasks run-now`、memory archive/unarchive、`POST /api/fusions`（发起融合，是发起不是门）。这些今天在 `packages/backend/tests/architecture/rfc329McpSurfaceLedger.ts` 里以 `not-in-scope` 逐条精确登记、受高水位约束只许降——不再是「无人看管」的状态。
- ⏳ **`users:search` 是系统域点，于是 `launch_task` 的 `collaboratorUserIds` 在 MCP 上无解**（RFC-329 设计门 P1-1，2026-08-26）：`GET /api/users/search` 与 `POST /api/users/lookup` 都要 `users:search`，而它在 `SYSTEM_DOMAIN_POINTS`（`shared/schemas/permission.ts:808`）里被 `resolveTokenPermissions` 显式剔除（同文件 `:1293-1301`）——**任何 PAT 都不可能持有**。RFC-329 曾设计 `find_users` 工具，实测发现它必死：声明该权限则永不出现在 `tools/list`，声明空权限则每次调用恒 403，故从该 RFC 删除。**补工具解决不了，真因是权限目录**。修法方向：新增一个可授予 PAT 的窄点（只回公开字段，如 `users:lookup:minimal`）并进令牌矩阵——跨 RFC 的面（连带账号页矩阵 UI 与文档），需单独立 RFC。这两条路由今天在 `rfc329McpSurfaceLedger.ts` 里以 `system-point` 登记。
- ⏳ **memory candidate 的人审发布在 MCP 上做不了，且 promote 路由自身有 ACL TOCTOU**（RFC-329 设计门 P1-6 / P1-7，2026-08-26）：`POST /api/memories/:id/promote` 本身 PAT 可达（`memory:update` 是矩阵点），但**发现 candidate 需要 `resource-acl:bypass`**——`routes/memories.ts:139-143` 对非 bypass 者过滤掉全部 `status='candidate'` 行，而该点同样是系统域点（`permission.ts:846`）。只补 promote 工具会造出「看不到、却能对已知 id 下决定」的形状，与「可发现、可读、可处置」矛盾，故 RFC-329 未做。修法方向同上一条：一个可授予 PAT 的 `memory:candidate:decide` 类窄点 + 统一 list/get/promote 的判据。**附带一条既有缺陷**：promote 路由先在事务外 `loadManagedMemory`（`routes/memories.ts:55-71,313-332`），最终事务只重查 memory 状态、**不重查当前 scope owner/grant**（`services/memory.ts:330-350`）——撤权或 owner 转移可以夹在检查与提交之间。它今天就存在于网页端路径、不因 MCP 而恶化，但补 MCP 面前应一并处理。
- ✅ **MCP 缺 review 逐文档操作与 clarify 子集/延后**（原 RFC-247 实现门 P1/P2）——**两半都已收口**：review 那半由 RFC-326 补齐（7 个具名工具 + `submit_review` 的 `comments[]`/`selections[]`）；clarify 那半由 **RFC-329 PR-B** 补齐——`answer_clarify` 现在收 `defer` / `questionIds` / `resubmitQuestionIds`，逐题封存→待指派→批量下发整条控制通道在 MCP 上可达（另加看板六工具 + 节点开关两条 + 协作草稿）。**收口方式与原定方向不同且是有意的**：原文写「补法是各操作在 W4-A 的 operation catalog 里各拿一个 `McpBinding`」，实际两个 RFC 都走了具名工具 + 双向守卫、没等 W4-A（W4-A 排在 RFC-328 P0-D 之后，短期内 MCP 面不会变全）。原约束仍被遵守：**没有扩 `resource_read` / `resource_write` 的 `method` 枚举**，未往 generic invoker 方向加固；W4-A 落地时这批具名工具直接成为 `McpBinding` 的实现，RFC-329 全域守卫产出的「路由⟷工具」映射表即其输入清单。
- ✅ **令牌审计查询未下推 SQL 已修（2026-08-14，RFC-247 收口档 3）**（原 RFC-247 实现门 P2）：`listTokenAudit` / `listTokenAuditForUser` 曾全表 select 后在内存里 filter+sort+slice，90 天保留期下调用量一大就是无界延迟与内存、`(user_id, created_at)` 索引白建。现已改为 `WHERE`/`ORDER BY`/`LIMIT` 全下推（`services/tokenAudit.ts`）。**关键点**：排序补了 `id ASC` 二级键——JS `sort()` 稳定、裸 `ORDER BY created_at DESC` 不稳定，同毫秒两行会在两次调用间换位；ULID 在同毫秒内单调，故 `id ASC` 恰好复原插入顺序，使下推后行为与被替换的内存版逐字一致。锁：`rfc247-token-audit.test.ts` §「the audit listings are pushed into SQL」（过滤/排序/limit 行为 + 同毫秒稳定性 + 一条源码断言禁止 `.filter(`/`.sort(`/`.slice(` 复辟）。终局 owner 仍按 RFC-294 §18 归 `identity-access`（W4/W9），本次就地修未造新债。
- ✅ **`/api/docs/api` 与 `/.well-known/mcp` 用请求 URL 推导 origin 已修（2026-08-14，RFC-247 收口档 3）**（原 RFC-247 实现门 P2）：TLS 终止或反代重写 host/proto 时 `c.req.url` 是 daemon 内网 origin，生成的客户端片段与 discovery URL 因此不可用。**未新增配置项**——RFC-036 早已有 `publicBaseUrl`，连同它的 forwarded 头回退一起被抽成纯函数 `routes/publicOrigin.ts:derivePublicOrigin`（优先级逐字不变：config → `X-Forwarded-*` → `Host` → 请求 URL），docs 两条路由与 OIDC 的 `resolveRedirectUri` 现在共用它，不再各写一份。顺带修了两处：代理链头（`X-Forwarded-Host: a, b` 取原始客户端那一跳）与「无 Host 头时 RFC-036 版会拼出字面量 `http://undefined/...`」。**与 webhook ingress URL 的规则差异是有意的**（那条只认 `publicBaseUrl`、缺了返回 null，因为那个 URL 要交给代码平台长期存活；这里读者正连着本 origin，回退才是正确答案），已写进源码注释以免被当成不一致。锁：`rfc247-public-origin.test.ts`（12 条纯函数矩阵）+ `rfc247-api-docs.test.ts` §「the published origin survives a reverse proxy」（HTTP 层四条）。落位按 RFC-294 §2 记在 inbound-HTTP transport 层（随 W4 迁 `adapters/inbound/http/`），未落 `services/`。
- ⏳ **生成文档未含请求体 schema 与错误码**（RFC-247 实现门 P2）：`buildApiDocs` 丢掉了每个工具的 `inputSchema`，路由侧也没有 body/query/错误码，读者无法只看 wiki 就构造请求。`describe_resource` 已在实现门修复中补上派生 JSON Schema，同一套派生可以接进 wiki。**2026-08-14 收口方向：先别手写第二套派生。** RFC-294（pin `be31dd62`）`plan.md` **W4-A** 要求「API docs 从 transport descriptor 派生」，而 descriptor 自带 `inputCodec`/`outputCodec`/`publicErrorCodes`（`design.md` §13.1）——请求体 schema 与错误码是 W4-A 的自然产出，现在另起一套会在 W4 被推倒。
- ✅ **`/.well-known/mcp` 不反映开关状态已修（2026-08-14，RFC-247 收口档 3）**（原 RFC-247 实现门 P2）：`mcpSurfaceEnabled=false` 时该文档曾与开启态逐字节相同，客户端照着接过来每次被拒、且拒绝表现为「认证问题」而非「这个部署不提供 MCP」。现 `wellKnownMcp()` 收 `{ enabled }` 并由路由从既有单一读点 `isMcpSurfaceEnabled(configPath)` 注入（未新造 config reader）。开关状态是 operator 姿态不是秘密（对端点发一次请求即可观测），故公开无碍。锁：`rfc247-api-docs.test.ts` §D18 两条（纯函数双向 + HTTP 层随真实 config 文件变化）。
- ✅ review 评论 PATCH/DELETE 不验作者——**RFC-285 T7 已修（2026-08-13）**：作者校验三层判定（owner/资源管理员旁路、协作者仅本人行、LOCAL_DECIDER 兜底行 owner/admin-only），矩阵锁 reviews-comment-patch.test.ts；「delete 无 decided 冻结」半句是 v1 过期记载（现状对称冻结，锁同文件「冻结优先于作者校验」用例）。
- `updateTaskMembers` 缺 OCC + in-tx active（`resourceAcl` RFC-170 已修、成员面没跟）；`buildLaunchCollabRows` 不排除 `__system__`。
- WS 连接 actor 升级期钉死：撤销/降权/移出成员不断开在连，clarify 帧含全量问答（→ RFC-212 方案 D 处理）。
- ✅ 导入单向放宽 visibility——**已被 RFC-231 修复（2026-08-12 RFC-285 设计门对账销账）**：skill zip 导入走 `initialPrivateResourceAcl`（`skill-zip.ts:198,327`，:622 注释明写 owner+private）、workflow YAML 导入经 `createWorkflow` 同走单点（`workflow.ts:844`）；原登记两锚（workflow.ts:54 / skill-zip.ts:430）在 HEAD 均已不含 public 字面量。RFC-285 T8 补三路回归锁——**已落（2026-08-13）**：rfc285-b6-import-visibility-locks.test.ts（三路装配路径在场锁）。
- memory 前端门与后端不一致——**2026-08-12 RFC-285 设计门对账改写（原记载方向反了）**：原文的 `usePermission('memory:approve') 恒 true` 用法在 HEAD 已不存在（实调用为零）；现状是 `memory.tsx:85` / `memory.distill-jobs.$jobId.tsx:47` 用 `useIsAdmin()`（仅 admin），**窄于**后端 `canManageMemory` 的 admin+manager（`memory.ts:764-782` 首行 `isResourceAdminActor`）。修法=前端换 admin+manager 谓词——**RFC-285 T9 已修（2026-08-13）**：新 useIsResourceAdmin 两点换用，锁 memory-admin-gate-role.test.ts。
- ~~前端详情页(agents/skills/mcps/plugins/workgroups.detail)不按 owner 做写门 → 非 owner 可编辑、编辑器拖动即撞 403~~ **✅ RFC-324 已修（2026-08-25）**：这七个详情页的 `canUpdate` 从「只看方法级权限点」改为「权限点 ∧ 行级授权档」（`usePermission('X:update') && useResourceAccess(...).canEdit`），`canDelete` 挂 `canManage`；页面里所有 `canUpdate &&` 分支（表单 disabled、保存/删除/改名入口）随之一并收敛。根因是 `workflows:update` 这类点在 user 预设里人人都有，只看它等于「看得见 = 编辑得动」。**其余三项仍未做**：`acl-*` 错误码 i18n（RFC-324 只补了自己新增的三条 `resource-*` 码，`acl-invalid` 等旧码仍是英文裸串）、`AclPanel` 409 后知情整表覆盖、builtin 前端零感知。
- workgroup confirm/dw-confirm 门决策不落决策人归属（对照 review D7）。

### ⏳ 未决 P3（选摘）

- ⏳ **B1 边界内的写门存在性探测残留（RFC-285 实现门路 1 P3-4 登记）**：不可见陌生人打**写**端点（clarify answers / review decision 等 requireTaskMember/ensureClarifyMember 门）仍收 403 not-task-member——可借写路径探测 run/session 存在性。系 proposal「成员制写门 403 保留」拍板边界内的已知残留（读面 404 同形不受影响）；若未来要收，须按能力影响单独立项呈批。

`sweepExpiredSessions` WHERE 重复谓词(`sessionStore.ts:139`)；`resource_grants` 无删除清理(孤儿累积，ULID 不复用故无越权)；`searchUsersPublic` disabled 过滤 `|| excluded.size===0` 语义耦合；403 回带 `actorPermissions`；token 可 `?token=` query；OIDC allowlist `endsWith` 后缀混淆(`provisioning.ts:62`)；邮箱大小写不归一；运行时子进程继承全 `process.env`；403 vs 404 存在性口径混杂；协作草稿 PUT catch-all 吞错；401 不自动跳登录。
前端抽取机会：`AclPanel`↔`TaskMembersPanel` ~150 行复制且漂移(后者缺 onError refetch)、`useIsAdmin()` 身份门 hook、`RoleBadge`(admin 配色三处矛盾)、表单命名空间清剿(4 套平行 input)、`UserPicker` 键盘/ARIA 照抄 `MultiSelect`、`ConfirmButton` 铺到破坏性单击。

> ⚠️ 此环境曾持续污染工具输出回显（幻觉/自相矛盾）。只信 git 硬命令 / 单整数 grep / 测试 pass-fail 计数 / exit code；提交后用 `git cat-file` / `git log origin/main` 验真落地。

## 沙箱 / containment 功能性审计（2026-08-04，8 路 fan-out + 主 session 逐条复核）

> ⚠️ **2026-08-12 对账注记：本节整体已被 RFC-276（2026-08-10）取代**——sandbox/containment/netless/verified 体系已物理删除，业务 agent 回到自然 runtime 执行。本节全部条目（含「仍未修」尾表——其中业务 shell PATH / 本地 MCP PATH token / sourceGuard 收窄三项在本节 ✅ 清单里本就已落地、尾表当时未同步）仅存历史价值，**不要**据此排期修复；逐条重定性登记为独立欠账（见 `design/system-commons-unification-audit-2026-08-12.md` §7）。
>
> 触发：用户报「沙箱 RFC 之后引入了一堆功能问题」。按切片切 8 路（策略渲染器 / 准入协调器 / 进程治理 /
> 工作区×git / opencode 受控链 / claude 驱动与系统 agent / 脚本节点 / 前端与测试覆盖）并行审计，
> 主 session 对每条 P0/P1 独立复核（含真实 `git worktree` 复现、`claude --help` 实测、纯函数重建 bwrap argv）。
> **前提**：`sandboxMode` 默认 `warn`（`packages/shared/src/schemas/config.ts:172`），warn 只在机制**不可用**时降级
> ——Linux 装了 bubblewrap 即全量包裹。故以下每条都命中默认部署形态。

**四条根因**（逐条修复挂在下面各 finding）：

1. **放行集是从 cwd 的路径形状「猜」出来的**，不是从本次运行的真实事实推导的（`buildRunSandboxCtx` 的
   「父目录名 == taskId」与「`scratch/{taskId}/.git` 存不存在」两条启发式）。派生 4 条缺陷。
2. **能力收缩没有「影响清单」**（`CLAUDE.md` §RFC 工作流第 7 条今日新增的规则要防的正是这个）：
   收窄动作打掉了自己目标用户的功能，且无告警、无文档。派生 6 条。
3. **沙箱自己出的错记到别人头上**：全仓无一处识别 bwrap 1/125/126/127 与 `sandbox-exec` 64/65；
   包装失败在四条链路给出四种互相矛盾且都错的分类。派生 6 条。
4. **测试落点在纯函数层，真实 bwrap 在主 CI 上零覆盖**：`RUN_SANDBOX_ITEST=1` 只在 macOS shard 设，
   唯一装 bubblewrap 的 workflow 其 push path filter 不含 `services/sandbox/**`。

### 根因 1 —— 放行集靠猜

- ✅ **(P0，已修 2026-08-04) 多仓 / 仓库组任务在沙箱下只放行 `repos[0]`**（三路独立命中）：`isoWorktreePathFor`
  （`services/nodeIsolation.ts:167-176`）对多仓生成 `iso/{taskId}/{nodeRunId}/{挂载路径}`，父目录名是
  **nodeRunId**，永不等于 taskId ⇒ `buildRunSandboxCtx`（`services/sandbox/index.ts:186-189`）只放行第一个仓；
  而 prompt 的 `{{__repos__}}`（`services/scheduler.ts:5583-5592`）照旧把全部成员 iso 路径喂给 agent。
  **后果不对称且 Linux 更糟**：macOS EPERM（响亮）；Linux 上 appHome 是 tmpfs，sibling 路径不存在但 tmpfs
  可写 ⇒ agent `mkdir -p` + 写入全部「成功」、退出即蒸发、merge-back 静默 no-op = 「报告已改完、推上去空空如也」。
  挂根成员作 `repos[0]` 的组因路径少一层恰好蒙对，故存活至今。既有测试
  `tests/rfc205-sandbox-scratch-allowback.test.ts:60-63` 锁的是 canonical 形状 `worktrees/multi/{taskId}/repoA`
  （父目录名确实等于 taskId），**iso × 多仓这一格零覆盖**。
- ✅ **(P1，已修 2026-08-04) 基仓在 appHome 内的另两类任务 git 全废**：同处只写了 `scratch/{taskId}/.git` 一个特例
  （2026-07-22 QGENNV 事故补丁）。未覆盖：①**技能融合引擎任务**基仓在 `fusions/{id}/iter{n}/work`
  （`services/fusion.ts:418,570`），iso 的 `.git` 指向 `fusions/.../work/.git/worktrees/{runId}`，遮蔽后
  `git status`/`rev-parse` 一律 `fatal: not a git repository`（本机真实 git 已复现）；
  ②**scratch 父任务的 call-workflow 子任务** common dir 是 `scratch/{父taskId}/.git`，而 allow-back 按**子**
  taskId 拼路径必然查不到。反证：`tests/rfc205-sandbox-policy.test.ts:57` 专门断言 `fusions` 必须被 deny，
  却没人问过融合任务自己还用不用 git。
- ✅ **(P1，已修 2026-08-04) 脚本节点 `AW_REPOS_JSON` 恒发 canonical 路径**：`services/scheduler.ts:4357` 传
  `r.worktreePath`，而非 readonly 脚本 cwd 在 iso。agent 路径在同文件 `:5583-5592` 就做对了（换成
  `isoWorktreePath`，注释写「otherwise the agent would be told to edit a path outside its isolation」）。
  按 `design/RFC-253-*/design.md:164` 文档使用该变量的脚本，Linux 静默蒸发 / macOS EPERM。
- ✅ **(P0，已修 2026-08-04) `readonly:true` 脚本节点在 wrapper 内跑在错误工作树**：`services/scheduler.ts:4214` 是
  `a.isoHandle?.repos[0]?.isoWorktreePath ?? task.worktreePath`，readonly 档 `isoHandle` 恒 null（`:4046`）
  ⇒ 回落顶层 `task.worktreePath`；而同文件 `:418-427` 明文规定 wrapper 内 canonical 是 `state.scopeRoot`
  并称用 `task.worktreePath` 是「the exact bug this RFC roots out」。wrapper 内先跑节点写的东西只读脚本
  看不见，无报错，静默产出错误结论。
- ✅ **(P2，已修 2026-08-04) 四个 `SandboxCtx` 装配点是四份手抄，三份丢字段**：只有 `services/runner.ts:1392` 消费
  `plan.readOnlyAllowSubtrees`；`runtimeSmoke.ts:240` / `systemAgentRun.ts:222` / `memoryDistiller.ts:972`
  静默丢弃它（及 `networkDeny`/`readOnlyWorktrees`）。今天不炸只因系统计划暂不带插件——一旦带上就原样
  复现 RFC-251 的 Linux 插件 ENOENT，且无任何断言会红。

### 根因 2 —— 能力收缩无影响清单

- ✅ **(P0，已修 2026-08-04) claude 受控节点的 skills 被整体关闭**：`runtime/claudeCode/spawn.ts:230` 无条件发
  `--disable-slash-commands`，而 `claude --help`（本机 2.x 实测）该 flag 的官方释义就是 **"Disable all skills"**
  ——不是注释写的「defense-in-depth against config-dir skills」。同一次 spawn 里还照常 stage skill 整树
  （`spawn.ts:245`）并把 `skill:'allow'` 翻成 `--tools …,Skill`（`permissionMap.ts:72`）。三者互相矛盾。
- ✅ **(P0，已修 2026-08-09) 同一处的下一层：`--setting-sources ""` 让技能目录根本不被扫描**。上一条修完，
  技能**仍然一个都进不去**——用户报「agent 依赖里配了 skill，运行时报找不到 skill」。受控 argv 无条件发
  `--setting-sources ""`，而 CLI 的用户级技能扫描是 `Tg("userSettings") && Y0r(join(Hn(),"skills"), …)`
  （`Hn()` = `CLAUDE_CONFIG_DIR`），`Tg` 读 `allowedSettingSources`，`""` 经 `zkc("")` 解析成 `[]`
  ⇒ `$CLAUDE_CONFIG_DIR/skills/*` 整个目录不 readdir，模型调用回 `Unknown skill:`（本机 2.1.226 二进制
  反查 + init 清单实测三组对照：`""`→技能不可见 / `user`→可见 / 不带该 flag→可见）。**结构性讽刺**：拿到
  `Skill` 工具的唯一途径是声明 permission，而声明 permission 的唯一后果就是进受控分支拿到 `""`——用户
  唯一会**故意开启技能**的配置，正好是唯一必挂的配置。修法：授予 Skill ⇒ 发 `--setting-sources user`
  （user-settings 根就是平台每次 attempt 新建的私有 config dir，`project`/`local` 仍关死）。
  **连带封一个提权面**：开 `user` 后技能目录里只要有 `.claude-plugin/plugin.json`，CLI 就把它当**插件**
  加载（实测 init 的 `plugins[]` 出现 `<name>@skills-dir`），而插件可带 hooks/agents/mcpServers ——
  `""` 此前只是碰巧一起挡住了；`stageSkills` 现按 basename 精确剔除该目录。**并补上缺失的证明**：
  `SpawnPlan.stagedSkills` + `driver.parseSkillInventory` + runner 对 init 技能清单做 fail-closed
  （与 RFC-242 T5 的 `fencedMcpServers` 同构）——五天内同一种「开关静默关掉本节点能力」出两次且全链零告警，
  这类失能必须能自己变红。
- ✅ **(P0，已修 2026-08-09) 同一根因族的第三条：`--agents` 无条件下发而 `Task` 未装载 ⇒ dependsOn 闭包整个调不动**。
  `driver.ts:237` 把闭包翻成 `--agents`，但 `Task` 只在 agent 自己写了 `task:'allow'` 时才进 `--tools`
  （`permissionMap.ts:69`）。真机 2.1.226：两种形态下 `init.agents` 都列出注入的 dep，前者 `init.tools` 无
  `Task` —— 子代理注册了、一个都调不动。**opencode 侧从不问用户 permission**（`hermetic.ts:864-868` 由闭包
  非空自动开 `task` 并限定到成员名），同一份定义换 runtime 就失去委派能力。修法照抄 opencode 的推导。
  **提权面实测证否**：内置 `general-purpose` 定义带 `tools:["*"]`，但在 `--tools Read,Task` 的父进程里
  委派过去自报 `TOOLS=Agent, Read` —— 父的 `--tools` 是硬上界。
- ✅ **(P1，已修 2026-08-09) 传递依赖的 model 与 permission 在 claude 上被整个丢弃**。平台**已经**为每个
  dependent 解析了 RFC-113 profile（`resolvedParamsByAgent` 契约原文「live-resolved for each dependent」），
  opencode 逐成员用上 model/variant/temperature/steps，claude 的 `toClaudeAgents` 只产 `{description,prompt}`。
  permission 同理：实测 subagent 的可用工具**就是父的装载集**，dep 的声明完全不参与 ⇒ dep 声明只读、
  父能写时 dep **过宽**。已改为逐成员发 `model` 与 `tools = dep 映射 ∩ 父装载集`（只收窄不扩张，且永不含
  `Task`——v1 无嵌套委派，对齐 opencode 的 `buildPermission(dep,false)`）；dep 要的工具父没有时显式告警。
- ✅ **(P2，已修 2026-08-09) claude 的 spawn 诊断在谎报注入**：`pluginCount`/`pluginNames` 报「选中的插件」，
  而 claude 没有插件面 ⇒ 日志说 N、进程装载 0；且完全缺 skills / subagents / 装载工具三项。已改名为
  `pluginsIgnoredUnsupported` / `pluginsIgnoredNames`（对齐 opencode 的 `machineConfigIgnoredPlugins`）并补
  三项，且与 runner 的 fail-closed 校验**同一份派生**。opencode verified 路径的诊断本就真实，只补了
  `skillNames` / `subagentNames`。
- ✅ **(结构性，2026-08-09) 把三条同型失效收成一个机制**：`SpawnPlan.declaredCapabilities`
  （tools / agents / skills）+ `driver.parseStartupInventory` + runner 的 `runtime-capability-missing`
  fail-closed。判据是**缺失**而非相等（运行时自带的内置项不关平台的事），运行时不报清单则放行
  （无法证明 ≠ 证否，fork 不该因此变红）。opencode 侧不需要新机制：它的 verified inventory 里 agents 是从
  `/agent` **真实读回**并做重名校验，skills 走 prompt 冻结块注入（内容就在 prompt 里，不存在「运行时不扫」
  这一失效模式），mcp/plugin 走密封 config。
- ✅ **(P2，已修 2026-08-09) 非围栏 MCP 没连上时完全不可见**：`--allowedTools` 放行**全部**注入的 MCP
  （`driver.ts:444` `mcpServerNames`），而 init 校验只覆盖**围栏的** local MCP（`fencedMcpServers`），
  差集（远程 MCP + 非围栏 local）连不上时模型少了它声明的工具、照样跑完、照样 `done`，日志零字。
  已加 `SpawnPlan.declaredMcpServers` + runner 的 `runtime-declared-mcp-unusable` 告警。
  **失败判据刻意不动**：远端挂了是外部故障而非平台配置问题，RFC-242 T5 只让围栏 MCP 失败的选择保留；
  本次只补可见性。**是否把「任何注入的 MCP 没连上」也升级为节点失败，是一个独立的产品决策，待定。**
- 🟡 **(P3，已登记未修) MCP playground（`mcpRuntimeTest.ts`）不读 init 的 `mcp_servers` 连接状态**：
  文件里的 `unusable` 全是 session 层面的，与 MCP 连接无关。该路径是**人在回路**的手动测试（用户会直接
  看到模型调不动工具），静默失能危害远小于业务节点；但「没连上」与「连上了但工具不对」在 UI 上不可区分，
  补一条 init 状态提示会让排障快很多。
- ✅ **(P0，已修 2026-08-04) claude 的部分 permission 声明 ⇒ 零工具且无告警**：`permissionMap.ts:110-155` 无 `'*'` 键时
  baseline 为 deny，且纯 deny 声明**不产生任何 warning**。一份从 opencode 直译的 `{bash:'deny'}` 变成
  `--tools ""`（help 原文 "Use \"\" to disable all tools"）。opencode 侧内置 defaults 是 `{"*":"allow",…}`
  后再 merge 用户声明，同一份定义两个运行时语义相反。
- ✅ **(P1，已修 2026-08-04) opencode netless wrapper 丢弃模型给的 `workdir`**：`runtime/opencode/sealedSubprocess.ts:1052`
  硬钉 `--chdir parsed.worktreePath`。opencode 的系统提示明确指示模型用 `workdir` 而非 `cd &&`
  （opencode 源码 `tool/shell/prompt.ts:112`），并据此设置子进程 cwd（`tool/shell.ts:611-613`）——平台把它
  扔掉 ⇒ 命令跑在仓根、相对路径全错、**静默产出错误结论**。monorepo / 多仓任务必中。
- ✅ **(P1，已修 2026-08-04) opencode 本地 MCP 拒绝 PATH token 且不解析解释器链**：`runtime/opencode/verifiedPlan.ts:264-271`
  对非绝对路径直接 `execution-identity-mismatch`；`:153` 固定 `FIXED_NETLESS_PATH='/usr/bin:/bin'` 且只绑
  可执行文件那一个 inode。官方文档形态 `npx -y @modelcontextprotocol/server-*` 保存成功、运行必失败；
  绝对路径的 `#!/usr/bin/env node` 启动器 exit 127。**claude 侧 RFC-242 已修**（`claudeCode/netlessMcp.ts:205-269`
  有 `Bun.which` + shebang 链解析并绑进边界），opencode 侧没跟——且 `verifiedPlan.ts:230-236` 的注释声称
  「opencode 的 `snapshotBusinessToolchain` 做了等价的事」不成立（那只封印 `bun`）。
- ✅ **(P1，已修 2026-08-04) opencode 业务 shell 的 PATH = `/usr/bin:/bin`**：
  `runtime/opencode/hermetic.ts:547` + `verifiedPlan.ts:153`，唯一补充是从 daemon PATH 找 `bun` 封一份
  （找不到只 warn）。生产机上 `node`/`npm`/`npx`/`cargo`/`go` 全部 command not found，Code→Audit→Fix 的
  「Code」段大面积失效，且模型只看到 127、无任何提示说明是平台换掉了 PATH。**修它需要新增「管理员声明
  可暴露给业务 shell 的工具链路径」的配置面 + 封印投影**，属能力面而非 bug，走独立 RFC。
- 🟡 **(P1，部分修 2026-08-04) `agent.network` 半落地**：schema/service 可写可存可导出
  （`packages/shared/src/schemas/agent.ts:252-267`、`services/agent.ts:284,444-445`），但其承诺依赖的
  `model-child-egress-v1` 在 profile 注册表里**不存在**（`services/sandbox/containmentCoordinator.ts:28-78`），
  `networkDeny` 的唯一消费方是脚本节点。写 `network:'allow'` 的 agent 拿不到网、写 deny 的也没围栏，
  而 UI/保存路径零提示。归 RFC-252 G4；**G4 落地前应在保存/导入路径对非空 `network` 显式告警**。
- ✅ **(P1，已修 2026-08-04) `sourceGuard` 祖先黑名单一路扫到文件系统根**：`runtime/opencode/sourceGuard.ts:74-99` 从 canonical
  worktree 逐级 `dirname` 到 `parse(x).root`，`FORBIDDEN_AT_EACH_LEVEL`（`:8-16`）含 `.opencode` / `reference` /
  `references` / `.claude/skills`。worktree 在 `~/.agent-workflow/` 下 ⇒ **`$HOME` 必被扫**。daemon 用户只要
  有 `~/.claude/skills` 或 `~/.opencode`，所有 verified 节点永久 `execution-identity-project-config-unsupported`，
  运维几乎不可能想到是家目录。**收窄扫描范围是安全决策**（需与 RFC-224 owner 确认）；**错误里带上命中的
  具体绝对路径是纯诊断改进，应立即做**。另 `existsUnsafe`（`:43-53`）把 EACCES 也翻成失败。

### 根因 3 —— 沙箱的错记到别人头上

- ✅ **(P0，已修 2026-08-04) `appHome/repos` 不存在时 Linux 每次沙箱 spawn 都硬挂**（三路独立命中）：
  `services/sandbox/policy.ts:299-302` 无条件 `--bind appHome/repos`（`:149` 还把它放进 `allowSubtrees`，
  于是 argv 里出现两对相同 bind），而该目录**只在首次 clone 时创建**（`services/gitRepoCache.ts:617` 是全仓
  唯一 mkdir 点）。全新装机跑 Runtime Test、纯 scratch 部署、记忆蒸馏、脚本依赖安装全都没有它。
  仓内自己的注释就写着「bwrap `--bind` of a missing source path errors the spawn」
  （`services/sandbox/index.ts:200-202`，scratch `.git` 为此加了 `existsSync` 门），镜像目录没加。
- ⏳ **(P1) 包装器失败的退出码分类四路互斥且都错**：全仓无一处识别 bwrap 1/125/126/127 或 `sandbox-exec`
  64/65。verified 路径 → `execution-identity-control-failed`（**永久**失败、不重试、语义指向「控制协议被篡改」）；
  claude/unverified → `${runtime} exited with code 1` 且烧满重试；脚本 → `script-nonzero-exit`；
  冒烟 → `stream-nonconforming`（「二进制不讲协议」）。
- ✅ **(P1，已修 2026-08-04) claude 的 `is_error` 终局结果业务路径零消费**：`parseTerminalResultError`（driver 已实现，
  `runtime/claudeCode/driver.ts:81`）全仓只有 `services/systemAgentRun.ts:680` 一个调用点。生产上鉴权失败 /
  订阅额度 / 网关错误被报成 `envelope-missing`（「没有输出信封」）并**先烧满重试**。这是 2026-08-04 事故
  「错误被吞成裸 nonce missing」的另一半——冒烟侧当天修了，业务侧没修。
- ✅ **(P1，已修 2026-08-04) 脚本节点的 `spawnError` 零读取方**：`services/execution/containedSpawn.ts:89,212,242` 产出，
  全仓 0 处消费；scheduler 只取 `stderrTail`（spawn 失败时恒空串）⇒ 用户看到「脚本进程无法启动」+**空详情**。
  且 `containedSpawn` **未接** 2026-08-04 新增的 `util/spawnDiagnostics.ts:explainSpawnEnoent`
  （wiring 锁 `tests/workspace-missing-fail-fast.test.ts:121-134` 只覆盖 runner/runtimeSmoke/systemAgentRun），
  所以同款「怪罪 bwrap」事故能在脚本节点原样复发，且这次连误导信息都没有。
- ✅ **(P2，已修 2026-08-04) 三档 profile 的准入失败一律报 `script-network-fence-unavailable`**：
  `services/scheduler.ts:4262-4273`——`readonly` 节点被拦时被告知「网络围栏不可用」，用户根本没勾网络。
- ✅ **(P2，已修 2026-08-04) `/api/runtimes/status` 的 containment 状态只算 opencode 行**：`routes/runtimes.ts:234-243` 带
  `row.protocol === 'opencode'` 前置，而 `sandboxEnforceBlocked` 与 containment 准入对所有运行时生效
  ⇒ **claude 行永远不显示被拦**（正是生产机型），首页说可用、任务却接连失败。
- ✅ **(P1，已修 2026-08-04) macOS 脚本节点的 `spawn_binary_path` 记的是沙箱壳，收割器永远杀不掉真实进程**：
  `services/execution/containedSpawn.ts:216` 记**包装后**的 `cmd[0]`，而 `services/runner.ts:1587` 记**未包装**的
  （注释明写是为了让 reaper 能匹配）。macOS 上该值 = `/usr/bin/sandbox-exec`，而 sandbox-exec 是 exec-in-place、
  `ps` 里根本没有它 ⇒ `pidCommandContainsBinary` 恒 false ⇒ `killStaleRunProcessTree` 返回 `command-mismatch`
  一个信号都不发（`util/process.ts:133-145`）。boot reaper 照样把行翻 `interrupted` 并放行启动
  （`services/orphans.ts:147-159`），resume/retry 的「先杀活写者再回滚」前置被静默绕过。**沙箱越健全越杀不掉**。
- ⏳ **(P2) Linux bwrap 下取消的 SIGTERM 宽限塌缩为即时 SIGKILL**：组杀同时送达 bwrap monitor 与 namespace
  内进程，monitor 对 TERM 取默认处置即退出，`--die-with-parent` 随即对 COMMAND 直接 SIGKILL ⇒
  `KILL_ESCALATION_GRACE_MS=10s`（`services/runner.ts:2685`）在 Linux 沙箱运行上名存实亡，内层
  abortSession / 会话库 flush / stdout 尾段只有毫秒级窗口。macOS 无中间层，两 OS 取消语义不一致。**需 Linux 实测复核**。

### 根因 4 —— 自救链断头 + 测试/CI 缺口

- ✅ **(P1，已修 2026-08-04) `sandbox-degraded` 告警点「修复」必然 500**：`services/lifecycleRepair.ts:78-93` 的 `REPAIR_OPTIONS`
  只有 `R1 R2 C1 T1 T2 T3 U1 S1–S6` 十四键，`:137` 是无校验强转 ⇒ 取到 `undefined`，下一行
  `for (const def of defs)` TypeError。而前端对每行**无条件**渲染修复按钮
  （`components/tasks/TaskDiagnosePanel.tsx:183-191`）。
- ✅ **(P1，已修 2026-08-04) 同一告警的 rule/severity 都不在 canonical 枚举里**：`services/runner.ts:152-154` 写
  `rule:'sandbox-degraded'` + `severity:'warn'`，而 `packages/shared/src/lifecycle-alerts.ts:7-32` 的枚举无此 rule、
  severity 只有 `'warning'|'error'` ⇒ UI 逐字显示 `tasks.diagnose.rule.sandbox-degraded` 这样的裸键路径。
- ✅ **(P1，已修 2026-08-04) 该告警永不 resolve**：`services/lifecycleInvariants.ts:531-543` 的 reconcile 只处理 `ownedRules`
  内的行，两组 owner 都不含它；runner 侧只查重不 resolve。沙箱修好后横幅仍在，已完成的任务也仍在。
- ✅ **(P1，已修 2026-08-04) 脚本节点与依赖安装器的降级完全静默**：`alertSandboxDegradedOnce` 全仓只有
  `services/runner.ts:1414` 一个调用点。
- ✅ **(P2，已修 2026-08-04) claude 的四个 containment 告警码只进 daemon 日志**：`runtime/claudeCode/driver.ts:217,223,267,293`
  全是 `ctx.log.warn`，lifecycle_alerts / node_run 事件 / WS / 前端全链零命中。而本文件 §35/§38 正是靠
  「`unconstrained` 告警驱动收窄」——不看日志的管理员永远收不到。
- ✅ **(P2，已修 2026-08-04) 启动期 409 `sandbox-unavailable` 无 i18n**：`services/task.ts:1867-1876` 英文裸串，
  `DOMAIN_PREFIXES` 无 `sandbox-` 前缀。
- ✅ **(P2，已修 2026-08-04) 设置页不展示 reasonCodes；CLI 修复指引从 UI 不可达**：`SandboxCard.tsx:56` 只做 length 判断；
  `services/sandbox/guidance.ts:92-129` 的安装/userns 指引只有 SSH 上机的人看得到。
- ✅ **(P2，已修 2026-08-04) Linux 真 bwrap 行为在主 CI 的回归窗口最长 24h**：`.github/workflows/ci.yml:143-155` 只在 macOS shard 设
  `RUN_SANDBOX_ITEST=1`（注释明写 "ubuntu has no bwrap"）；唯一装 bubblewrap 的 `integration-opencode.yml`
  其 push path filter（`:42-58`）**不含** `services/sandbox/**`、`services/execution/**`、
  `services/runtime/netlessProjection.ts` ⇒ 这些文件的 Linux 行为回归窗口最长 24h（nightly 才红）。
- ✅ **(P2，已修 2026-08-04) runner 层沙箱接线变异不红**：`services/runner.ts:1375-1398`（sessionStore/readOnly\*/下传）与
  `:1406-1420`（warn 降级告警触发）整段删掉，现有测试零红。前者一断，RFC-251 的 Linux 插件 ENOENT
  原样复发且无预警。
- ✅ **(P2，已修 2026-08-04) 脚本节点 `network:'deny'` 的真围栏两 OS 均无 real-mechanism 测试**：只有 argv/渲染层断言。

### 本轮修复范围与仍未修的清单（2026-08-04）

**已修**（4 个 commit，见 `git log` 的 `f568deb6` → 本批；每条带回归锁，关键处做过突变实证）：
上面标 ✅ 的 21 条。新增测试文件：`sandbox-allowback-audit-2026-08-04`（含 runner 合并缝的
源码层锁）、`sandbox-multirepo-allowback-2026-08-04`、`sandbox-diagnosability-2026-08-04`、
`claude-capability-regressions-2026-08-04`、`netless-workdir-2026-08-04`；
`rfc205-sandbox-scratch-allowback` 的 fixture 改为落**真实** worktree 指针
（原来随手 mkdir 一个 `.git` 目录，不是任何真实布局）。

**2026-08-04 第二轮（用户要求「没修的直接修」）**：上一轮登记为「需独立 RFC / 需决策 / 需实测」
的 6 条，除 SIGTERM 一条外全部落地——

- **业务 shell PATH**：新增 daemon config `businessToolchainPaths`（绝对、已规范化、≤16 条，
  schema 层校验形状；默认**空** = 与修复前逐字一致，绝不从 daemon PATH 推断）。声明后按
  只读投影进子围栏（`bindReadOnly`）并前置进 PATH，与既有的 Bun 封印同一条装配线；spawn 时
  再校验一次存在性与目录性（配置写入后目录可能消失，而 bind 缺失源会中止整个子进程）。
- **`sourceGuard` 扫描范围**：按 opencode v1.18.x 源码逐条核对后收窄到工作树。两条向上遍历
  都以 worktree 封顶（`config/paths.ts:28-32`、`skill/index.ts:196-197`，`util/filesystem.ts:213-226`
  的 `if (stop === current) break`），唯一无界的读跟随 `HOME`，而受控配置把 HOME 指向私有
  hermetic home。原先的「每一级祖先都拒」严格宽于 opencode 实际读取范围，代价是任何有
  `~/.opencode` 或 `~/.claude/skills` 的 daemon 用户永久跑不了 verified 节点。祖先链仍被指纹化。
  **同时订正了一条名不副实的测试**——它标题写着 "matching upstream search scope"，而事实相反。
- **本地 MCP PATH token / 解释器链**：解析器提到 `netlessProjection.ts`，两个运行时共用。
- **claude 的能力移除事实进 `plan.diagnostics`**（审计 P2-9 自己提的通道）：`businessTools`、
  `businessToolWarnings`、`declaredNetwork` + `networkEnforced:false`。
- **设置页降级提示**：列出 reasonCodes + 指向 `agent-workflow sandbox`。
- **脚本 netless 真围栏**：新增 gated real-mechanism 用例（macOS 实跑 `sandbox-exec`、Linux 走
  `bwrap`），断言「出网被拒 **且** 工作树仍可写」，并带一条不加围栏的对照组——否则在本来就
  没网的环境里第一条是假绿。

**另外两条此前只靠推理的 Linux 断言，本轮一并在容器里实证**：①`--bind` 源缺失确实中止整个
spawn（`bwrap: Can't find source path …: No such file or directory`）——这是 `appHome/repos`
那条 P0 的前提；②appHome 打 tmpfs 后，sibling 仓路径在沙箱内 `mkdir -p` + 写入**全部成功、
读回也是新内容**，退出后宿主上仍是旧内容——多仓 P0 描述的「静默蒸发」通道由此从推断变成实测。

**仍未修，各有明确理由**：

- ⏳ **opencode 本地 MCP 拒绝 PATH token / 不解析解释器链**（上面 P1 条）——修法是复用
  claude 侧现成的 `netlessMcp.ts:canonicalExecutable` + `resolveInterpreterChain`，但落点在
  `runtime/opencode/verifiedPlan.ts`，该文件当前有**并发 session 的 RFC-255 未提交改动**。
  按 `CLAUDE.md` 多人协作原则不在别人在飞的文件上动刀；RFC-255 落库后单独一提交。
- ⏳ **opencode 业务 shell 的 PATH = `/usr/bin:/bin`**（上面 P1 条）——修它要新增「管理员
  声明可暴露给业务 shell 的工具链路径」的配置面 + 封印投影，属**能力面**而非 bug，按
  `CLAUDE.md` 走独立 RFC。这是本轮影响面最大的未修项：Code→Audit→Fix 的「Code」段在生产上
  大面积 `command not found`。
- ✅ **已随 RFC-276 收口废弃（2026-08-12 对账销账）：`agent.network` 半落地**——原归宿 RFC-252 G4 已被用户关闭不再排期；实际结局是字段整体移除：`shared/schemas/agent.ts:345` 现为 `network: z.never().optional()`（拒收任何取值），脚本节点侧 `shared/schemas/workflow.ts:897-903` 对 `network` 报 "removed and no longer enforced"。「看起来像已生效的开关」的风险已消除。
- ⏳ **`sourceGuard` 祖先黑名单扫到文件系统根**——诊断半已修（错误里给出命中的绝对路径）；
  **收窄扫描范围是安全决策**，需 RFC-224 owner 拍板（收窄 = 放宽一条 opencode 配置继承面）。
- ✅ **(已修 2026-08-04，Docker 实证) Linux bwrap 下取消的 SIGTERM 宽限塌缩为即时 SIGKILL**：
  在 Debian bookworm + bubblewrap 0.8.0 容器里用**平台自己的 `killProcessTree`** 做 A/B——
  旧行为下内层探针只留下 `INNER_STARTED`（连收到 TERM 都没来得及记），修复后完整走完
  `INNER_GOT_TERM → INNER_CLEAN_EXIT`。成因即组杀同时命中 bwrap monitor，monitor 在 TERM 上
  退出，`--die-with-parent` 随即 SIGKILL 掉 PID namespace 的 init。修法：优雅信号投给组内
  **除组长外**的成员（bwrap 在其子进程退出后自行退出），升级信号仍走整组；置位条件从**渲染
  出 argv 的拓扑**推导（`mechanism==='bwrap'` 且非 `provider-child-only`），而不是按 OS 名——
  macOS 的 `sandbox-exec` 原地 exec，组长就是运行时本身，放过它等于永远不发 TERM。
- ⏳ **claude 的四个 containment 告警码只进 daemon 日志**、**设置页不展示 reasonCodes /
  CLI 指引从 UI 不可达**、**脚本 `network:'deny'` 的真围栏无 real-mechanism 测试**——
  三条都是呈现/覆盖增强，不改执行语义，排入下一轮。

### 附：本轮已求证**不成立**的假设（勿重复挖）

`readonly` 档的 `git status`/`diff`/`log` 实测正常（git 拿不到 index 锁不致命，`add`/`stash` 如期失败）；
opencode 的 HOME/XDG/TMPDIR/store 全在 storeRoot 下且被并进放行集，**session resume 不会因 tmpfs 丢失**；
`--unshare-pid` 不破坏组杀（monitor argv 含内层命令，shape gate 命中）；32 仓的 Seatbelt profile 与 bwrap argv
离 `ARG_MAX` 还差三个数量级；`--unshare-net` 的 netns 里 **lo 是 UP 且带 127.0.0.1**（bubblewrap 0.8.0 容器实测，
此前 backlog 猜「默认 down」是错的——netless 脚本在 Linux 上可以用 localhost）；
`maskDiagnosticsText` 不会误屏蔽沙箱错误文本（反而欠屏蔽 `NAME=value` 形态）；
Seatbelt 的 appHome deny 不影响 allow 子树内的目录枚举 / `realpath` / `getcwd`（只影响逐级 stat 路径前缀的实现）；
`limits.ts` 不统计进程树（只算时长与 token），与沙箱拓扑无关；沙箱多一跳不造成 stdout 缓冲丢尾。

## 其他 backlog

- ⏳ **PG 上并发续跑的输家偶尔拿到裸驱动错误而不是 `task-continuation-conflict`（2026-09-11 第三次，仍未归因）**：
  `tests/rfc359-w8-t29-unique-insert-conflict.test.ts` 的
  「同一个任务上两次并发续跑 [postgresql] > 输的一方拿到 task-continuation-conflict，不是驱动层的唯一键错误」
  在 CI 上**间歇性**红，收到的是
  `Error[not-unique-violation]:Failed query: insert into "agent_workflow"."task_execution_intents" …`。
  该用例的注释记载 2026-09-10 已红过两次、两次都靠猜（第一次猜错一轮），本次是第三次
  （`7a4fda4fa` 的 ubuntu shard 8/8）。
  **已确认不是当次改动引起**：那一笔只动测试文件与一个 fixture，没碰准入 / 分类器 / 事务原语。
  **已排除 / 已查明的**：①映射链本身是通的——用真表造一次 23505 走同一条 drizzle 路径，
  `postgresqlUniqueViolationConstraint` 能读到 `cause.errno='23505'` 与 `constraint=workflows_pkey`；
  ②catch 就贴在那条 insert 上（`taskContinuationAdmission.ts:177-200`），不是范围太窄；
  ③本机按 PG-only 连跑 8 次复现不出来。
  **剩下的两个可能**（下次 CI 日志即可判定）：那条裸错误其实是 **40001/40P01**（SERIALIZABLE 的
  SSI 冲突在 insert 处抛出，`serializable()` 的重试次数耗尽后原样抛），或者是 23505 但 cause 链在
  某一层断了。**已做的处置**：把判据的失败输出从「verdict + 截断 message」扩成**整条 cause 链**的
  `name/code/errno/constraint`（每层一段，最多 8 层，与两个分类器的遍历深度一致），并用真驱动错误
  验证过输出形态（PG 为 `{0:Error/… | 1:PostgresError/code=ERR_POSTGRES_SERVER_ERROR/errno=23505/constraint=workflows_pkey}`）。
  **2026-09-11 已归因并修复**：下一轮 CI（`4dd4dc86f` 的同一个分片）带着新证据红出来，cause 链是
  `1:PostgresError/code=ERR_POSTGRES_SERVER_ERROR/errno=40001` —— 是 **SSI 序列化冲突**，不是唯一冲突。
  `serializable()` 会退避重试 10 次，正常情况下重试后的那一遍就在「活跃 intent 检查」上拿到领域
  错误；预算耗尽时原先把 40001 原样抛出去，于是同一场竞争 SQLite 回 409、PostgreSQL 回 500。
  修法：准入的两个入口统一经
  `taskExecutionIntentPersistence.ts#admissionSerializationConflict` 收口，把幸存的 40001/40P01 翻成
  `task-continuation-conflict`，原始驱动错误保留在 `cause` 上。判据在
  `tests/rfc359-w8-t29-admission-serialization-conflict.test.ts`（含两个入口都收口的源码锁；
  两处变异各验过）。**本机复现不出「必然耗尽」**（PG-only 连跑 8 次、并发提到 8 路都只见领域错误），
  所以那条并发判据本身仍留在两个引擎上守着竞争，不用它来验翻译。
  - 2026-12-23（RFC-735）更正：这段翻译写在一个生产从不构造的类里，它与只测它的用例随 RFC-735 删除。生产开轮的入口（`modules/task-execution/infrastructure/taskContinuationStore.ts`）
    没有这层翻译，重试用尽时仍是文首写的样子：SQLite 回 409，PostgreSQL 回 500。

- ⏳ **`resetRouteMetaRegistry()` 会毒化同进程里后续每一个建 app 的测试（2026-09-11 实撞，CI 看不见）**：
  **复现**：`bun test tests/rfc305-architecture-lock.test.ts tests/rfc104-builtin-readonly.test.ts`
  → 17 fail，全是 `resource-catalog.export-agent-package.v1: declared operation has no mounted binding`
  （`platform/operations/catalog.ts:719`，由 `mountApi` 的 `assertOperationCatalogClosed` 抛）。
  两个文件**各自单跑都全绿**。去掉 `rfc305` 的 `afterEach(() => resetRouteMetaRegistry())` 也照样红，
  所以毒来自 `beforeEach` 的清空 + 紧接着那次 `createApp`：路由 meta 是**模块 import 期**注册的，
  一旦 `REGISTRY.clear()`，后来的 `createApp` 只会补回它自己挂载的那一部分，import 期注册的声明
  （如 exports 这一族）永远回不来，于是下一个建 app 的文件当场撞「声明了但没挂载」。
  **波及面**：`grep -rn "resetRouteMetaRegistry" tests` 共 15 个测试文件在 hook 里清空它，任何一个
  排在建 app 的测试前面都可能触发。**CI 现在看不见**是因为分片把它们分开了（`rfc104` 在 shard 2、
  `rfc305-architecture-lock` 不在），而 bun 的分片内文件序又不稳定——这是一颗会随机引爆的雷。
  **建议处置**：让 `resetRouteMetaRegistry()` 恢复到 **import 期快照**而不是清空（模块加载时存一份
  baseline），需要它「真的空」的少数用例改用显式的 `resetRouteMetaRegistryToEmpty()`；同批把上面那条
  复现命令加成一条守卫。**不在本轮做**：它跨 15 个测试文件的既有假设，应当自己一刀。
  - 2026-12-23（RFC-735）：这个函数已删除。清空登记只剩 `tests/helpers/scopedRouteRegistry.ts` 一处（RFC-696 T2c），它在每个用例之后把两份登记恢复成用例之前的样子。

- ⏳ **CI 上「跑满取消预算」的那条用例耗时随分片内排位放大 60 倍，根因未归因（RFC-359 实测，2026-09-11）**：
  `tests/retry-cascade-kind-matrix.test.ts` 的
  `child cancel CAS starvation fails retry closed without rollback or mint` 要把生产的取消预算打满
  （`services/task.ts` 的 `attempts++ >= 8`，即 9 笔完整的取消写事务）。**实测数据**：本机稳定
  0.14s（连测 3 次 0.144 / 0.140 / 0.143）；CI 上排在分片第 87 位时 58–69ms（连续三个提交），
  排在第 60 位时同一提交两次分别 **5166ms（撞 5s 缺省预算，红）与 3797ms（侥幸绿）**。
  同文件其余 20 条用例两次都稳定在 40–70ms，只有跑满 9 笔事务的这条被放大；它的姊妹用例
  （只跑 1 笔注入取消）同批从 37ms 涨到 497ms。bun 的分片内文件序在两次 run 之间会变，所以这
  等于掷硬币。**已排除**：①代码回归——同一提交同一文件序两次相差 1.4s，而前后提交的 diff
  （`a3e4482a1`）在这条路径上零改动；②事件循环让渡饥饿——本机用持续 I/O 的 preload 压测，
  耗时仍是 0.165s；③`rfc213-sqlite-synchronous` 之类前置文件的 pragma 泄漏——本机按 CI 的前置
  文件序复跑仍是 0.14s；④本机整段前缀（60 个文件）复跑也只到 0.354s。**已做的处置**：给这两条
  用例显式 60s 预算（承重判据仍是 `cancelCasAttempts === 8`），让「跑满 9 笔」本身不再是红的来源。
  **仍未做**：为什么单笔取消事务在 CI 的某些排位下要 ~420ms。下次动取消 / 事务原语时顺手量一次。

- ⏳ **任务域 MCP 工具的审计行 `resource_kind` / `resource_id` 为空（RFC-326 实现期登记，2026-08-25）**：
  `token_audit` 的资源身份来自工具参数里的 `kind` / `id`（`mcp/server.ts` 的 `stringArg(args.kind)`），
  收敛工具天然带这两个参数；具名工具里 RFC-326 给评审 / 人工门工具加了 `McpToolDef.audit` 钩子
  （`{kind:'reviews', id: nodeRunId}` / `{kind:'human-gates'}`），但 `launch_task` / `watch_task` /
  `cancel_task` / `resume_task` 这一族仍走参数回退——它们的 id 参数名是 `id`，`kind` 缺失，于是
  审计行只有工具名、没有资源类别。**建议处置**：给任务工具补 `audit: (args) => ({ kind: 'tasks', id })`，
  同批把 `rfc247-token-audit.test.ts` 的断言从「toolName 对」扩到「resourceKind 对」。不在 RFC-326 内做：
  它是任务域的审计契约改动，应随任务域下一个 RFC 一起过实现门。
- ⏳ **网页选词的 `offsetStart` 仍是按比例位置的启发式（RFC-326 D5 后的残留，2026-08-25）**：
  `packages/frontend/src/lib/review/anchor.ts` `computeAnchorFromSelection` 用「渲染文本进度 × 源文长度」猜
  所选出现的源偏移，再由服务端 `canonicalizeAnchor`（策略 0 → 上下文策略）修正并把 `offsetStart/End`
  改到真实出现；高亮已改按源偏移投影（`rehypeWrapAnchors` `mode:'source-offset'`），所以这条启发式
  只影响「服务端要修正多少」，不再影响高亮位置。**根治**是前端也按源文位置反解选区（hast `position`
  已在渲染树里，投影表可以反向查），留给下一个评审 UI 的 RFC；届时把 `rfc326-anchor-canonicalize.test.ts`
  里「策略 0 需要上下文匹配」那组用例作为兼容基线。

- ⏳ **被任务终态封存的澄清轮，作答被拒时的错误码把原因说反了（RFC-319 B40 实测，2026-08-25）**：
  任务走到 done/canceled 时，终态清扫把开着的 self 轮封成 `canceled`
  （`services/terminalSweep.ts:76-110`）。此后再作答会被拒——但拒它的是外层那道
  `round.status !== 'awaiting_human'` 守卫（`services/clarify/autoDispatch.ts:550-555`），
  返回码是 **`clarify-already-answered`**。**没有人答过它，是任务结束了。**
  真正贴切的码在更深一层：把外层放开后实测仍被 `sealRoundQuestions` 拦住，返回
  `clarify-round-terminal`——即「能不能答」本身是双保险，这条**不是安全问题**，只是措辞问题。
  用户可见的形态：cancel 之前就打开了澄清页的那个人（页面不会自己变），点提交拿到
  「已经有人答过这一轮」——他会去找那个并不存在的同事，而不是去看任务为什么被取消。
  **建议处置**：让外层守卫对 `canceled` / `abandoned` 走 `clarify-round-terminal`，
  `clarify-already-answered` 只留给真的 `answered`。改动落地时
  `e2e/clarify-round-sealed-readonly.spec.ts` 那条码断言会红——它锁的是当前实际行为，
  红了正是提醒改的人顺手看一眼那段注释。
  未在 RFC-319 里顺手改：这条守卫同时服务快速通道 / 控制通道 / 自动下发三条路径，
  改码值要连它们的判据一起过一遍，超出「补 e2e 覆盖」的范围。

- ⏳ **backend 分片「静默 120s 被 SIGKILL」实撞一次（2026-08-16，未复现，但**杀进程时不报是哪条用例**）**：
  `gate:local` 一次红在 `[backend 4/4] FAIL timeout 239.9s`，日志形态是
  `IDLE TIMEOUT after 120000ms without output; sent SIGTERM to process group … SIGKILL`
  ——**没有失败断言**，已跑出约 1000 个点后整片静默。当次改动只有一个 e2e spec（backend
  lane 根本不读 e2e/），同一棵树立即重跑 `EXIT=0` 全绿，当日其余多轮门禁亦全绿 ⇒ 判为
  **某条用例阻塞 >120s**，而非新引入的确定性挂起。
  静默前最后的日志上下文是 `rfc213` 的 `pendingRestore` 负向用例（`tar` 解包失败 /
  DB swap 后失败那两条）——它们会 spawn 子进程，**子进程不返回**正好产生「静默而非断言
  失败」这个签名，是首要怀疑对象（未证实）。
  **真正该修的是可诊断性**：`scripts/local-gate.ts` 的 idle-timeout 杀手只打印进程组，
  **不打印当时正在跑哪个测试文件**，所以撞上的人（本次即我）除了瞪着一排点以外无从下手。
  待办：让 idle 超时在 SIGTERM 前先打印「最后开始 / 尚未结束的测试文件」（bun test 的
  `--dots` 下需换 reporter 或记录最近一次文件切换），否则下次复现还是从零开始。判据：
  再次出现 `IDLE TIMEOUT` 且无用例名 ⇒ 先补这条诊断输出，别急着猜是哪条。

- ⏳ **sandbox-era backlog 条目全量重定性（2026-08-12 审计对账登记）**：RFC-276 删除 sandbox/containment/netless/verified 体系后，本文件「运行时/沙箱能力收口盘点」「沙箱/containment 功能性审计」「RFC-252 残留」「RFC-224 能力回退」「verified TOCTOU」「RFC-254 verified 簇」各节数十条条目需逐条判定 moot / 转世为新形态欠账 / 仍有效（例：hooksPath 豁免的 hook 执行风险不依赖沙箱、仍真实存在；bwrap 系全部 moot）。本轮只加了节级横幅，逐条重定性属独立对账轮。
- ⏳ **2026-08-12 系统公共功能审计的「本轮不修」清单**：前端 UI 层（Card 迁移 ~151 条 bespoke 规则、CopyButton/MetaGrid/LocalizedDateTime/CollapsibleSection/MetaDots 等可抽取原语、intent 选项 UI 复用 QuestionForm、canvas inspector `form-input` 直落×5、Checkbox 迁移收尾 8 处、死 CSS ≥17 namespace、33 处裸 details、copy 状态机 8 文件）+ fanout hydration 语义分叉（scheduler.ts:6951-6954）+ DB 列 `opencode_session_id` 命名残留。完整清单与理由见 `design/system-commons-unification-audit-2026-08-12.md` §7；决策 D13-D17 拍板不做。
- ⏳ **syncTaskWorkflow 未开 worktree 预检（2026-08-12 审计登记，代码注释 "for now" 此前无登记载体）**：`services/task.ts:2893-2897` `worktreePreflight` 仅 resumeTask 开启；sync 复活 worktree 已被 GC 的任务不会 410-fail-fast（RFC-165 复活门兜住墓碑行，缺口仅「墓碑未打但 dir 已丢」走 CAS 内 heal-forward）。待 sync harness 用真 worktree 时开启同一预检。

- ✅ **已修（2026-08-08，RFC-270 push 撞红后就地根因修复）：`rfc224-fff-capability` 的「daemon EOF kills a
  descendant」用例给 marker 轮询的预算只有 1 秒**。CI（macos-latest shard 3/4，run 31205560040）红在
  `expect(Number.isSafeInteger(descendantPid)).toBe(true)` —— 收到 `NaN`，即整整 1 秒里 marker 文件
  从没出现。根因是预算本身：marker 要等**两次 bun 冷启动**（supervisor 跑的是 `main.ts`，其 import 图
  经 `./cli/start` 拉进整套 app wire；它再 spawn 一个 `-e target` 的 bun，那个才 spawn `/bin/sleep`
  并写文件），而原预算是 `100 × 10ms`。本机实测 `bun run main.ts version` 单次冷启动约 **0.30s**（空载、
  Apple Silicon、缓存热），loaded 的 macOS runner 上四个 backend 分片同时在跑，两次冷启动塞不进 1 秒。
  已改为 deadline 式 20s 预算，并给该用例补上显式 `60_000ms`（同文件其它真 spawn 用例在 `754eafde`
  就拿到了显式超时，**这一个被那批漏掉了**）。断言强度不变：supervisor 真的坏掉仍然会红，只是慢一点
  才说。**这不是 RFC-270 引入的**（本 RFC 只往 `main.ts` 的 import 图里加了两个无 I/O 的小模块），
  但既然是本次 push 撞红的，就地修掉而不是登记了事。

- ⏳ **`gate:local` 在满载机器上会随机红掉计时敏感的后端用例（模式，非单条）**。RFC-270 实施期
  两次连跑 `gate:local` 分别红在**不同**的用例上 —— `RFC-098 WP-8 runner escalation ... 
child AND grandchild group-killed`（5537ms）与 `rfc199 start-task-cleanup-incomplete`
  （git `cannot lock ref ... is at X but expected Y` 的并发竞争）—— 两条单独重跑都全绿，
  且当轮 diff **一行后端代码都没碰**（只有 design.md / WorkflowCanvas.tsx / 两个 i18n /
  一个新前端测试），归属为机器饱和而非改动。`gate:local` 把 backend 四分片与 quality lane
  **并发**跑，本机（Apple Silicon）上足以让真 spawn + 计时预算的用例踩线。
  **2026-08-09 第三次复发**（RFC-271 批次 J 门禁，5530ms；隔离连跑 2/2 绿）。注意这次
  是在**跑飞进程已被清掉**之后——即第十条那个「有分片在偷核」的解释**只覆盖部分**复发，
  这条用例即使在健康负载下也会踩线，说明它自己的预算确实按空载机器写的。
  **2026-08-09 再次复发**（RFC-271 T7/T8 门禁，5691ms）：同一条 WP-8，当轮 diff 只有一个迁移 +
  一个新 `services/bundle/provider.ts` + 一个纯函数测试，与进程治理零交集；隔离连跑 3/3 全绿。
  即这条模式**至今仍在**，且复发间隔以「一次满载 gate」计——它不是偶发噪音，是预算写法的问题。
  **可操作的解法**：把这类真 spawn / 计时用例的预算从「够快的机器上够用」改成「饱和时也够用」，
  或给 `gate:local` 一个降低并发的开关。在那之前，判据是**分开跑两条车道**（`bun run test:backend`
  与 quality 各自跑）取干净信号 —— 这不是「重跑就过」，因为它换掉的是执行条件而不是结论。
  **2026-08-19 扩面：`cannot lock ref` 这一支也出现在 GitHub Actions 上，不再只是本机现象。**
  连续扫 `main` 最近 12 次 CI，命中 2 次、且分别红在**不同用例**上：`f8b2a3a8` 的
  `RFC-098 B1 … ready downstream node is dispatched WHILE the slow commit session runs`
  （ubuntu shard 1/4，日志里先出 `WARN [scheduler] merge-back failed nodeId=n2
error="reset --mixed: … cannot lock ref 'HEAD': is at 5604ee04… but expected 8bcda365…"`）；
  `dfda2d02` 的 `CLI subcommands (P-1-05) > RFC-300 boot resumes an already-authorized scratch prune`
  （`cannot lock ref 'refs/heads/agent-workflow/<taskId>'`）。两笔当轮 diff 一个是纯文档、
  一个与 git/scheduler 零交集；RFC-098 那条本机连跑 **5/5 全绿**。
  **值得单独想清楚的一点（不只是预算问题）**：报错发生在**产品代码**里（`scheduler` 的 merge-back →
  `util/git.ts` 的 `reset --mixed`），而 `is at X but expected Y` 的语义是**读到写之间 ref 被别人改了**
  ——即同一个源仓上有两个并发写者。任务各有 worktree 但共用同一个 `.git`，所以**同仓两个任务同时
  merge-back 在生产上可复现同一竞争**，不是测试独有。也就是说这里可能藏着一个真缺陷（merge-back
  缺重试 / 缺串行化），CI 的饱和只是把窗口放大。**下一步**：给 merge-back 的 ref 更新加有界重试并
  写一条并发 merge-back 的回归用例，再回头判断 CI 这两例是否随之消失。

- ⏳ **`prose-code-mermaid-theme.test.tsx` 的主题切换用例在满载机器上仍会超时（RFC-270 实施期撞上，
  非本 RFC 引入）**。用例 `toggling <html data-theme> dark→light re-invokes MermaidBlock.render with
new theme` 在一次 `gate:local` 里红（耗时 ~5050ms，恰好压在它自己那条 5000ms 显式预算上）；
  该 lane 与 backend 四分片并发跑，机器满载。归属明确：owning commit `f37ef44d`
  （标题就是「fix macos-only flakes in … mermaid theme test」），测试顶部注释已写明根因是
  `useResolvedTheme` 的 MutationObserver → setState → useEffect → renderSpy 这条效果链在慢 runner
  上吃不下默认预算，当时的处置就是把超时从 1s 提到 5s。**与 RFC-270 无关**：本次改动不碰
  prose / mermaid / theme 任一路径；隔离重跑 3 次、全量前端套件重跑 3 次（728 文件 / 6154 用例）
  均全绿，只在满载并发那一次红。**2026-08-08 再复现一次**，同样只在 `gate:local` 的满载并发下（backend
  四分片 + quality lane 同跑），单独跑前端全套（728 文件 / 6155 用例）仍然全绿 —— 两次复现的条件完全
  一致，可以确定判据就是「机器满载 ⇒ 那条 MutationObserver 效果链吃不下 5s」。按仓规登记而不是拿
  「重跑就过」当结论。建议 owner 换成事件驱动的等待锚点（或再提预算），不宜由无关改动顺手改测试。

- ✅ **RFC-324 已修（2026-08-25）：非 owner 打开别人的工作流，编辑器完全可交互，第一次自动保存才 403，且文案是错的**
  （2026-08-08 用户实报，**非 RFC-270 引入** —— `assertPrincipalCanWritePreflight` 的
  `only the workflow owner or an admin can modify it` 在 `7174013b` 及更早就在，两处）。
  后端逻辑是对的：普通用户能看别人的公共工作流，但不能改。错的是前台没对齐这条边界 ——
  画布让他随便拖、随便改，`healLoadedDefinition` 在打开时就可能打出第一发自动保存，然后吃
  一个不带 code 的 403，被判成 `inaccessible`，弹出「无法继续访问此工作流 / 此工作流可能已
  删除或权限已变化」。**那句话两条都不成立**：工作流既没删，权限也没变，他从来就没有写权限。
  正解与 RFC-270 同款两层：①编辑器对非 owner 进入只读态（画布不可拖不可改、Inspector 只读），
  ②`forbidden` 这一码单独分流出自己的文案（「你没有修改此工作流的权限，可另存为副本」），
  别再复用「可能已删除」。**注意**：修的时候要连 `workflows.edit.tsx:1400` 的
  `isWorkflowAccessLoss`（GET 侧 `403 || 404`）一起想清楚 —— 那里的 403 也可能是「看得见但改不了」。

  **RFC-324 的实修（三处，全部按上面这段的处方）**：①`canUpdate` 纳入行级授权档，编辑器既有的
  `readOnly={!canUpdate}` 整条只读链路（画布三 flag、Inspector、保存/删除入口、`commitDefinition`
  早返回）随之生效；②`healLoadedDefinition` 那发自动保存**单独加了闸门**——它直接调
  `controller.commit`、绕过 `commitDefinition`，正是「一打开就 403」的那一发，现在要求
  `workflowAccess.isResolved && canUpdate`（等已解析的判定，不骑乐观值）；③`isWorkflowAccessLoss`
  把 `resource-read-only` / `resource-govern-owner-only` / `resource-rename-owner-only` 三个码
  从「访问丢失」里剥出来，只读拒绝不再显示「可能已删除」。源码层三条锁在
  `packages/frontend/tests/rfc324-editor-readonly-source-lock.test.ts`。

- ⏳ **RFC-270 遗留：被遮蔽读者的 `snapshotHash` 不对称（已知、显式不修）**。后端
  `workflowSnapshotHashOf` 与前端 `hashWorkflowDraftSnapshot` 是同一个算法，脱敏之后被遮用户
  本地算出的 hash 与服务端返回的不再相等。影响面逐处核过**只有一处**：
  `lib/workflow-editor-draft.ts` 里「refetch 抢在 PUT 回执之前到达」的快速结算路径
  （`observation.revision.snapshotHash === attempt.snapshotHash`）对被遮用户不再命中，落回常规
  冲突判定。CAS 不受影响（客户端回传的 `expectedSnapshotHash` 取自服务端给的值，比较两端同源），
  脏检测不受影响（比的是两份都被遮过的本地快照）。**不修的理由**：修它要让 hash 也过镜头，于是
  同一 revision 对不同观察者有不同 hash，会污染 WS 帧与 CAS 语义，代价远大于收益。若将来真要修，
  正解是让服务端按观察者镜头计算并同时改 WS 帧，而不是在前端补丁。
- ⏳ **`/repos` 对普通用户暴露全部写操作按钮（RFC-270 全面排查发现，未修）**。读是合法开放的
  （`repos:read` 在 `USER_BASELINE`），但 `routes/repos.tsx` **零权限判断**，而 `repos:create` /
  `repos:update` / `repos:delete` / `repos:execute` 全在 `MANAGER_EXTRA`。于是普通用户看到并可点：
  批量导入、新建组、逐行刷新、逐行删除（danger 样式），全部 403；删除被 N 个任务引用的仓库时还会
  先弹「此仓库被 N 个任务使用」的确认框。不是数据泄露，是**能力面泄露**。修法与 RFC-270 同款：
  按权限隐藏/禁用写操作入口。
- ⏳ **memory distill jobs 的反向洞：UI 比 API 严（RFC-270 全面排查发现，需产品拍板）**。
  `/memory` 的 distill-jobs 分区与 `/memory/distill-jobs/$jobId` 只在**前端**按 admin 拦
  （`routes/memory.tsx` / `memory.distill-jobs.$jobId.tsx` 的 `useIsAdmin`），而后端
  `routes/memoryDistillJobs.ts` 要的是 `memory:read` —— 它**在 `USER_BASELINE` 里**。所以
  `curl /api/memory-distill-jobs` 用普通用户令牌返回 **200**，含蒸馏候选与 LLM 会话记录；前端那道
  拦截是唯一的控制，PAT / 直接 fetch 一走一个准。二选一：要么 UI 的限制是错的（撤掉），要么后端
  的点是错的（需要一个 admin-only 点）。**这是 RFC-099 D12 把 `memory:*` 移进用户基线时留下的
  不一致，不是本次改动引入的。**
- ⏳ **`nav.ts` 的 `adminOnly` 标志已成死代码（RFC-270 全面排查发现，文档失真）**。RFC-260 把
  `/webhooks` 的 `adminOnly` 摘掉之后，`NAV_GROUPS` 里没有任何一项再设它，但 `ShellNavigation.tsx`
  的过滤逻辑还在、`router.tsx` 与 `nav.ts` 三处注释仍在描述那个已不存在的世界。机制**从未在生产
  跑过**，下一个写 `adminOnly: true` 的人会依赖一条零覆盖的过滤。要么删掉机制与注释，要么给它补
  一条测试。

- ⏳ **`intent-builder` RFC-293 e2e flaky（2026-08-15 观测，非 RFC-304 引入，需 RFC-293 owner 处置）**：`e2e/intent-builder.spec.ts:126` 的 "RFC-293 workbench queues context, iterates around checkpoints, discards, and **scrolls independently**" 在 `79aedd04` 的 `Playwright e2e (shard 1/4)` / macOS 上两跑两红。**判为 flaky 的四条判据（不是「重跑就过」）**：①**两次失败在不同 locator 上**——首次 `getByTestId('intent-composer-submit')`，retry1 `getByRole('dialog').getByRole('button', { name: 'Refresh after this turn' })`；确定性失败不会换位置。②**两次的机制不同，别当成同一个病**（2026-08-15 trace 逐条比对更正：初稿把两次都判成稳定性超时，照那个方向修会去调 stable 判定或加超时，**方向完全错**）。**首次**确是稳定性超时：call log 有 `locator resolved to <button … data-testid="intent-composer-submit">Continue refining</button>`，卡在 `visible, enabled and **stable**`——流式内容 + 独立滚动让 bounding box 持续变化。**retry1 则是元素压根不存在**：`0-trace.trace` 里五个动作的 actionability 日志逐条比对，前四个都有 `locator resolved to <…>`，**唯独失败那次只有一行** `waiting for getByRole('dialog').getByRole('button', { name: 'Refresh after this turn' })`，locator 从未 resolve。根因在 `packages/frontend/src/components/IntentMountDialog.tsx:158`——`props.inFlight ? (…workingContextQueue…) : (…)`，**该按钮只在 turn 在途时渲染**；测试靠 `STUB_INTENT_DELAY_MS: '900'`（`e2e/fixtures/stub/mode-intent.ts:127`，**每轮**都 sleep 该值）撑窗口，CI 慢时从 turn 起跑到该点击之间的 `waitForURL` + 开弹窗 + focus + 选项 + `Escape` 累计超过 900ms ⇒ `inFlight` 翻假 ⇒ 分支切换 ⇒ 按钮消失 ⇒ 15s 空等。**这正是本文件 08-14 webkit nightly 那条里悬着的「第二个竞态」**（原话：「webkit 侧那次仍红且形态不同（按钮从未出现，不是 detach），说明该 spec 至少还有第二个竞态未解」）——它 08-15 打到了 chromium，机制到此坐实。③用例名里就写着 `scrolls independently`，正落在滚动/动画时序面。④**归属排除**：`7d3ee340`（全绿 30/30）到 `79aedd04` 的 diff **只有 4 个文档文件**（`design/RFC-304-*/{proposal,design,plan}.md` + `docs/dev-gotchas.md`），且已逐条核实 e2e 中所有 `docs/` / `design/` 引用与它们无关——`docs/customer-policy.md` 是夹具虚构路径、`/docs/api` 是 HTTP 路由、`design/RFC-206-…` 是注释。**与本文件已登记的 unsaved-guard / centralized-answer-pane / prose-code-mermaid 是同一形态**（轮询式等待一个跨 turn 的 UI 稳定态，满载 runner 上越线），处置方向同样是**换事件驱动锚点而不是继续加超时**。**取证方式记一笔**：job log API 取不到内容（返回 0 行），改从 run artifacts 里下载 `playwright-trace-macos-latest-shard1` 解压，`test-results/*/error-context.md` 里有完整 call log 与失败位置——这条路径比 `gh run view --log-failed` 可靠。 **另外三层（2026-08-15 补）**：⑴**两个 flake 点相互独立，只修一个仍会红**——这是最容易让下一个人以为修完了的地方。⑵**`2a286abc` 是帮凶**：它为治 detach 竞态在 retry1 那次点击**之前**插了 `await expect(workingDialog.getByText(/e2e-working-context/)).toBeVisible(…)`，确实治好了 detach，但**等待时间正是从 900ms 在途预算里扣的**——用一个竞态换了另一个竞态（教训已提炼进 `docs/dev-gotchas.md`）。⑶**正解不要走「把 900 调大」**：调大仍是竞态、只是概率小一点，属仓规禁止的「重跑就过」的变体；应把首轮 in-flight 窗口做成**确定性**的（例如 stub 支持 hold-file：首轮阻塞到测试写出释放文件为止，后续轮次见文件已存在直接过，零固定开销），且**必须同时覆盖首次那个稳定性点**。**未当场修的理由**：修法要同时动共享 stub 夹具与两个机制不同的点，而**本地复现不了**（`2a286abc` 实测本地 7/7 全绿，机器快 ⇒ 窗口永远够），唯一验证面是 CI——不在共享 main 上 push 一个只能靠 CI 反复试的假设。

- ⏳ **两条 CI flaky（RFC-269 实施期间连续撞上，均非本 RFC 引入，各需 owner 处置）**：仓规明令「绝不允许『重跑就过了』作为通过依据」，故在此登记而不是就地重跑了事。
  - `packages/frontend/tests/unsaved-guard.test.tsx > dismiss via ESC = stay, then a later nav blocks again`（owning commit `5a1f6993` / RFC-250）：**仅 macOS shard 1/3** 红，该用例耗时 `5139ms`（同文件其余用例 ~100ms），ubuntu 同分片绿、本地 19/19 稳定绿。症状是 ESC 后 `unsaved-guard-dialog` 仍在 DOM 里 —— `waitFor` 等的是「消失」，在慢 runner 上像是没等到重渲染。归属判据：该测试自建路由树、**不 import 真实 settings 路由**，与并发改动零耦合。
  - `RFC-227 REAL macOS Seatbelt provider (gated) > denies app secrets, seal writes, and child network while preserving worktree writes`（owning commit `5c3eacf1` / RFC-252 G2）：**仅 macOS shard 1/4** 红，耗时 `5015ms` 像是撞上超时上限。**硬证据表明与代码无关**：红 run（`b2754f65`）与它前一个绿 run（`7322beef`）之间的全部差异是 **两个 `.md` 文件各改一行**；两行 markdown 改不了 macOS 沙箱行为。两条都在重跑后整 run success。
    **Seatbelt 那条已修（用户拍板后动手）**：根因确证 —— 该用例只在 CI 跑（`ci.yml` 的 macOS 腿设 `RUN_SANDBOX_ITEST=1`，本地恒 skip，所以躲过全部本地门禁），而它内含一次**预期被网络围栏拦住**的 `curl --max-time 2`（必然走满 2 秒）加多次 `sandbox-exec` 冷启动；本机 380ms、runner 5009ms，正卡在 bun 默认 5000ms 上。已给两个 gated 用例加显式 `30_000ms` 超时并在文件顶部写明理由（真挂起仍会失败，不是把上限抬到永不触发）。
    **RFC-250 名下现在是两条，建议 owner 一起处置**：除 unsaved-guard 外，
    `centralized-answer-pane.test.tsx > single-choice digit key picks the option AND advances to the
next question` 于 2026-08-08（run 31208702050，ubuntu shard 3/3）红，耗时 `10026ms` —— 它**已经被
    放宽过一次**（`7a1c119c`：3s→10s，理由就写着「loaded CI 时序」），10 秒仍然不够。测试里那条注释
    已经点出根因：数字键处理器是**原生监听器**，受控 radio 的 React commit 在满载 runner 上可能落到下
    一个 turn。继续加超时是治标；正解是等一个**事件驱动**的锚点（例如 `findBy*` 配合真实的 commit 信号）
    而不是轮询 `checked`。该测试只 import 自建 QueryClient / api / clarify libs / auth store / i18n，
    与 RFC-270 改动无任何 import 路径相连。
    **复发频次值得注意**：仅 RFC-270 实施期的 6 次 CI 里它就红了 **3 次**（ubuntu shard 3/3 为主，
    耗时稳定压在 10026 / 10033ms —— 即正好越过它自己的 10s 预算），已是本仓命中率最高的一条。
    继续加超时只会把这个数字往后推；根因是拿轮询式 `waitFor` 等一个**原生监听器 → 受控 radio 的
    React commit**跨 turn 的效果，满载 runner 上随时越线。
    **2026-08-08 第 4 次复发（run 31242157114，`c24eeeb0`，windows-latest shard 3/3）**：这次是 **windows** 腿，说明它和 unsaved-guard 一样**不挑 OS**（此前记的是「ubuntu 为主」）。失败快照给出了根因的直接证据 —— 两个 `<input type="radio">` **都没有 `checked`**，即数字键的原生监听器已触发、受控 radio 的 React commit 还没落，`waitFor` 轮到超时；这与登记里推断的一致，不必再猜。归属仍与触发它的改动无关（该 run 含的两笔提交分别只动 backend `services/intent/*` + 两份 md、以及 `design/RFC-271-*/` 三份 md）。**该 run 的其余失败都是它的连带**：`Playwright e2e (shard 2/4)` 是被这条 failure 触发的 cancel，不是独立问题。**（✅ 2026-08-13 centralized-answer-pane 已修——根因与修法见下方第六条的处置段；unsaved-guard 仍开放。）**
    **✅ unsaved-guard 已治本（2026-08-13，93f02dd0 CI ubuntu 腿再红一次后定案）**：根因与 centralized-answer-pane 数字键同族——Dialog 的 Escape 是 passive effect 挂的 window 原生监听，`findByTestId` 在挂载 commit 微任务 resolve、effects 排后续宏任务，同步 ESC 在监听挂上前被吞 → waitForElementToBeRemoved 永不 resolve。历史三次事故全是 ESC 变体、×/overlay（合成事件）从未红，与机制完全吻合。修法同配方：dismiss 前 `await act(async () => {})` 冲刷 effects（unsaved-guard.test.tsx 注释详述）。
    **2026-08-08 复现（RFC-270 push `c584d6bb`）**：同一测试同一 `test.each` 分支（`ESC`）在 **windows-latest shard 1/3** 又红一次，耗时 `5178ms`，而同文件的 `×` 分支同一 run 里 187ms 通过 —— 两条走的是同一个 helper，27 倍的耗时差说明是时序而非逻辑。**归属不变**（该测试自建路由树，只 import `__root` / `ResourceSplitPage` / `splitDirty` / auth store / i18n，**不 import** 任何 RFC-270 改动的模块），且现在已知它**不是 macOS 独有**，两个 OS 都能命中。
- ⏳ **call-workflow / call-workgroup 的目标选择器在 intent 路径退化成裸名字（Codex 实现门 P1-1，2026-08-08 登记；当前只做了 doc 侧缓解）**：意图会话手里**有 handle**（inventory 每行都印着 `res#workflow#N`），却只能把 `workflowName` 这个裸名字写进定义 —— 信息在这一步白白丢掉。而 `workflows.name` **非唯一**（`db/schema.ts:478` 明写），`resolveIntentBundle` 既不解析 call ref 也不回填 `workflowId`（`resolveChangeset.ts` 对 `workflowName` 零处理），于是 launch 期 `freezeCallClosure` 走 name fallback、按「启动者可见行里最老的 ULID」定夺（`execution/closure.ts:173-176`）—— **可能执行的不是用户挂载的那一个**。第二条相关缺陷：用户在确认界面用 `finalName` slot 给同 bundle 的新建目标改名后，caller 的 selector 仍是模型写的旧名（`nameOf` 只覆盖被改名 op 自己的 payload，`resolveChangeset.ts:479`），留下一个指向不存在名字的 stale 引用，launch 期报 `call-workflow-ref-missing`。**本轮只做了 doc 缓解**：INTENT.md 现在明说「名字不是稳定引用、改名会打断所有 caller」「名字不唯一、命中多个时 launch 绑最老的可见行，该问用户而不是猜」，并要求只对 mounted 目标建 call 节点。**正解是子系统改动**（intent 侧接受 handle/tempRef → resolve 阶段解析成 canonical id + final name → 同时写 `workflowId` 与 `workflowName`），要动 `IntentRefSchema` / `resolveIntentBundle` / apply 三处，按 `dev-gotchas.md` §impl-gate 经验规律属「生产逻辑类 finding = 子系统级」，不在本次 doc 补齐范围内，留给 RFC-243 owner。**注意画布路径同样只写 name**（`nodePalette.ts:198` 的 `makeDefaults: () => ({ workflowName: '' })`），所以这不是 intent 独有的降级，而是 RFC-243 的既有设计面 —— intent 只是**本可以做得更好却没有**。
- ⏳ **第六条同源 flaky：`prose-code-mermaid-theme.test.tsx > toggling <html data-theme> dark→light re-invokes MermaidBlock.render with new theme`**（2026-08-08 本机满载 `gate:local` 复现一次，backend 四分片与 frontend 729 文件并发）。**归属明确不是触发它的那次改动**：该轮 diff 只有 backend 的 `intentDoc.ts` + 四个 backend 测试 + 两份 md，`git diff --name-only HEAD | grep frontend` 为空；单跑该文件连续 3 次 3/3 全绿，只有全量并发时才红。**与已登记的 unsaved-guard、centralized-answer-pane 是同一形态**，值得一起处置：三条都在用轮询式 `waitFor` 等一个**跨 turn 的 React commit**（这条是 `MutationObserver` → setState → useEffect → renderSpy 的四段链），满载 runner 上随时越线。而且三条**都已经被放宽过超时**——这条的注释里就写着「2026-05-22 CI run 26297919707 确认环境 flake，把默认 1s 提到 5s」，如今 5s 也不够。**继续加超时是这类问题的错解**：预算只要还是「猜一个够大的数」，负载一变就再越线。正解方向一致——换成事件驱动的锚点（等一个真实的 commit 信号 / `findBy*`），而不是轮询状态直到超时。
  **2026-08-11 新观测（Windows 腿首次记录）**：`centralized-answer-pane.test.tsx > ONE-question dialog: digit pick enables submit but focus does NOT flush to it` 在 **`Frontend tests (windows-latest shard 3/3)`** 上 `Test timed out in 20000ms`（run 于 `645e63a3`）。**归属非该轮改动**：`645e63a3` 是 RFC-282 v2 的**纯文档 commit**（`git show --stat` 确认 5 个文件全是 `.md`：三件套 + `design/plan.md` + `STATE.md`，零代码），且同 SHA 的 macOS/Linux 前端腿全绿、本机 `gate:local` frontend 全绿。**该 job 在 superseding commit `909939e3` 上转绿**，进一步坐实 flaky。（原记此处为「RFC-281 commit 只动 4 个 backend 文件」——SHA 与改动内容对不上，由 `645e63a3` 的作者据第一手信息更正；结论「非该轮改动」不变。）值得记的是**它已经被放宽到 20s 仍在 Windows 上越线**——正好印证上面「继续加超时是错解」的判断：Windows runner 的 React commit 延迟比 loaded macOS 更长，事件驱动锚点是唯一出路。
  **2026-08-12 再犯（本条目最初那条用例、20s 顶仍越线）**：`single-choice digit key picks
the option AND advances`（:908）在 **windows-latest shard 3/3** 撞 **20s 用例级 timeout**
  （run 31591478754 / head `8d109b5f`，该 run 随 supersede 取消、失败已被 4d/93009 双确认）。
  归属排查：该轮链上两笔是纯 backend resources/ACL（RFC-284 批 C）与 claude capture 修复，
  零前端文件。至此这条用例的超时史是 3s→10s（`7a1c119c`）→20s 三级放宽仍复发——「继续加
  超时是错解」的论断第三次被验证。**待用户指派前端 owner 按上文事件驱动锚点方向治本**；
  当前四个活跃 session 均无 clarify 前端归属，不代改。
  **同日 Windows 双红（4d 观测，run 31591931175 / head 39c9626a）**：紧接的一轮里
  `auth-form-tabs.test.tsx`「bootstrap exposes only the setup-tok…」也红——非超时而是断言时
  元素未渲染的 race（拿到 body 而非 input）。两轮、两个文件、两种失败形态、**全部只在
  windows-latest** ⇒ 当日 Windows runner 整体偏慢是共同放大器；处置口径不变（`findBy*`
  事件驱动锚点去 race，不是继续加 timeout），auth-form-tabs 与 centralized-answer-pane
  建议同一位前端 owner 一并处置。
  **对 owner 最有用的一条新事实：这两条在本机满载下可复现，不必等 CI**。2026-08-08 一次 `bun run gate:local`（backend 四分片与 frontend 729 文件并发）里，`centralized-answer-pane` 与 `prose-code-mermaid-theme` **同一次一起红**（`Test Files 2 failed | 727 passed`，backend 侧 4/4 全绿）。此前两条都记作「CI 偶现」，实际只要把机器压满就能在本地重现——修复与验证都不再需要靠 CI 抽样，直接 `gate:local` 循环即可。
  **✅ 2026-08-13 处置落地（用户拍板，本批接 owner）：centralized-answer-pane 与 auth-form-tabs 两文件已修**，根因各自坐实且**互不相同**：
  - centralized-answer-pane——纯测试时序面：数字/Enter 热键是 QuestionForm **passive effect 里 addEventListener 的原生监听**；`waitFor(getByTestId)` 在挂载 commit 的 MutationObserver **微任务**里就 resolve，passive effects 却排在其后的宏任务——紧接的同步 `fireEvent.keyDown` 打在还没挂监听器的节点上，**击键静默丢失**，后续等待无界挂死。三级放宽史（3s→10s→20s）与「10026ms 恰好越预算」签名全部由此解释：旧轮询版等不到 `checked`，MutationObserver 版锚点没错但击键已丢、Promise 永不 resolve → 撞 20s 用例级超时。修法：击键前 `await act(async () => {})` 确定性冲刷 pending passive effects（`hotkeysAttached()` helper，4 个击键用例接入）；组件无产品 bug（真实用户不可能在 effects 冲刷前击键，聚焦本身也来自 effect）。
  - auth-form-tabs——**组件真 bug，flaky 一直在间歇性如实报告**：`auth.tsx` 自动聚焦 effect 旧版只依赖 `[discovery]`；`active` 初值（password）≠ 首选方法（bootstrap 的 token）时，表单要等 `setActive` 的第二次 commit 才挂载，而 effect 的 `queueMicrotask` 抢在那次 commit 之前跑 → ref 为 null、聚焦被静默丢弃且 effect 不再重跑。**生产真实时序（fetch 在自己的宏任务里 resolve，无 act）下必现**；测试里 RTL/act 的同步队列冲刷通常把第二次 commit 排到微任务之前，掩盖了顺序——满载 runner 偶尔踩回真实时序才红。修复：effect 补 `[active]` 依赖 + 等 active 同步到首选方法再聚焦（组件侧）。
  - 验证：两文件 5× 循环 + 全量前端多轮全绿（含一轮 231s 满载——正是历史复现条件）。⚠️ 修后第一轮全量曾另有 **1 红未归属**（当时只留 `tail -6`，输出丢失；复跑两轮含满载轮均未再现）——按「不许重跑就过」在此留痕待复发对照；教训并入 dev-gotchas 截断条：**全量跑测输出必须 tee 落盘**。`prose-code-mermaid-theme`（本条目头名）与 `unsaved-guard` 是不同链路，**仍开放**。
- ⏳ **第十条（**很可能是第六/七/九条与本机满载 flaky 的共同放大器**）：`bun test --isolate` 的 shard 会**忙等空转**，不自行退出，也不被任何超时收割**（2026-08-09 本机实测两例）。现场：`ps` 里两个 `bun test --isolate --randomize --shard=2/4` 进程，`STAT=R`、**99–100% CPU**，分别已跑 **3h37m** 与 **19h07m**；`sample` 抓栈显示主线程停在 `kevent64` 紧循环 + JIT 帧 —— 是**忙等**，不是死锁等 I/O。两例 shard-2 最后创建的 fixture 不同（`aw-rfc107-leaf-` / `aw-mig0106-partial-`），所以不是某一条用例的固定死循环。**危害有两层**：①单次 `gate:local` 永远不返回（本地没有 CI 那种 job timeout 兜底，只能人工发现）；②**没被发现的那个会一直偷走一个核**——19h 那个从 08-08 12:41 起就在跑，而本仓 08-08 12:41 之后的**每一次**本机门禁都在与它抢 CPU。这足以解释同期集中出现的计时敏感 flaky（第六/七条的前端 `waitFor` 越线、`RFC-098 WP-8` 的 5691ms、以及第九条 Windows 分片之外的本机复现），**那些条目里「机器饱和」的归因应当理解为「有一个跑飞的分片在偷核」，而不是负载天然如此**。**第三例（2026-08-09 21:05 现场抓到，两条证据推翻上面的旧假设）**：`--shard=3/4`（**不是** shard 2 —— 「两例都在 shard 2，值得先看该分片文件集有没有共同点」这条线索作废），`STAT=R`、98–99% CPU、`etime` 20 分 27 秒，**连自己的 `shard-3.log` 都没产出**（同批 shard-1 已 441s 正常收工并写出 167KB 日志）。判死方法可复用：私有 `tmp-3/` 里 fixture 数 35 秒内零增长（20 → 20），最后一批 `rfc216-sub-*` / `rfc242-*` 的 mtime 停在 21:05、即卡死前 14 分钟。`sample` 抓栈也与上面旧描述**不同**：不是 `kevent64` 空转，而是**同一帧自我重复**（`bun+0x3198724 → bun+0x3198724` 连续同址），更像 JS 层紧循环被 JIT 后的形态，而非事件循环空转 —— 查因方向应从「事件循环为何不退」改为「哪段逻辑进了不收敛的循环」。**现场处置**：本地无墙钟上限时它不会自愈，只能 `kill -TERM` 整棵进程树（含 detached 的分片 pid，父进程 kill 不掉它）后重跑。

**给 owner 的三件事**：①`gate:local` 给每个分片加**墙钟上限**（CI 侧 job timeout 已有，本地完全没有），超时打印该分片已跑到哪个文件再杀；②查清 bun 在 `--isolate` 下什么条件会让事件循环空转不退（两例都在 shard 2，值得先看该分片的文件集合有没有共同点）；③排查前先 `ps -eo pid,etime,%cpu | grep "bun test"`——历史遗留的跑飞进程会让**任何**计时结论失真。

- ✅ **[结论已更正 2026-08-09] 执行闭包内同名资源——守卫本来就存在，我第一次审计漏了**（2026-08-09 用户提问后实测定位；**不是 RFC-271 引入的**，是「全 ID 索引」的必然配套约束缺失）。DB 层名字是 `(owner, name)` 复合唯一，所以 Alice 的 `lint` 与 Bob 的 `lint` 可以共存；但**运行时注入 opencode/claudeCode config 时是按名字组织的**，同一执行闭包里两个同名资源必然撞车：
  - **技能**：`runtime/stageSkills.ts:68` `const dst = join(skillsDir, skill.name)` —— 按名字建目录。实测两个不同 owner 的同名 skill 注入后**只剩一个目录、一份内容**，另一份静默消失（探针：分别写入 `ALICE VERSION` / `BOB VERSION`，结果目录数=1）。
  - **MCP**：`runtime/claudeCode/inject.ts:33` `if (Object.hasOwn(servers, m.name)) continue // closure dedupe` —— 先到先得，第二个被静默丢弃。
    **两条都无告警、无日志、无校验**：既没有保存期校验（agent 保存时不查其闭包），也没有启动就绪校验。对比之下**导出侧有正确判据**——`package-duplicate-resource-name`（AC-2b），理由写得很清楚：「包不带 owner，两个都叫 lint 的条目导入方无从分辨」。运行时面对的是同一个不可表示性，却什么都不做。
    **可复现场景**：agent A 直接引用 Bob 的 `lint` 技能，同时 `dependsOn` 一个引用了 Alice 的 `lint` 技能的 agent B ⇒ A 的执行闭包含两个 `lint` ⇒ 注入后只剩一个，A 静默拿到错误的技能内容。
    **接线点已定位**（改动面小）：MCP/插件在 `mcpClosure.ts:61 loadMcpsByIds` / `pluginClosure.ts:63 loadPluginsByIds` 装载完成处；技能在 runner 组装 `ctx.skills` 处（`runtime/opencode/driver.ts:169` 与 `runtime/claudeCode/config.ts:38` 调 `stageSkills` 之前）。**失败语义需产品决策**：① 启动就绪期拒绝启动（最贴近既有 launch-readiness 语义，错误在启动时明确暴露）；② agent 保存期拒绝（更早，但闭包会随被依赖 agent 的修改而变化，保存期通过不代表启动期仍成立）；③ 注入期报错而非静默去重（最贴近事故现场，但那时任务已在跑）。**未擅自实现**——它触及 runner/scheduler 热路径。 **⚠️ 上面这段结论是错的，保留原文是为了记录审计方法的失误。**实际情况：`services/runtime/injectionIdentity.ts` 的 `findManagedInjectionNameConflict` 早就存在，覆盖 agent / managed-skill / mcp 三类（MCP 还额外过滤 `enabled`），接在 `scheduler.ts` 的 `prepareNodeRunInjection` —— 即**完整闭包 hydration 之后、spawn 之前**的公共边界，错误码 `duplicate-name-in-closure`，测试在 `rfc223-pr6-injection-identity.test.ts`。**我为什么漏了**：按「闭包组装点」去找（grep 了 stageSkills / mcpClosure / pluginClosure / launchReadiness），而守卫在更上层的注入准备处；关键词也没覆盖 `findManagedInjectionNameConflict` 这个函数名。**教训**：审计「有没有某类校验」时，只 grep 关键词 + 只看叶子调用点会漏掉上层的公共边界——应当先找**该行为最终必经的那道关**（这里是 spawn 前的注入准备），再看它有没有守。另：我据此错误结论写的 `closureNameConflict.ts` 已删除（重复造轮子，且它错误地把 plugin 也纳入同名拒绝——plugin 按 id 去重，同名不同 id 都应保留）。

- ✅ **[已闭环 2026-08-09] RFC-271 批次 G 引入的前端 UI 回归**（UX session 于 `ebad9fca` 修复，CI 在 `52b1400e` 转绿；诊断保留供同类问题参考）（2026-08-09 定位，`a3cc99ca` run 31297879784）。**此前一直被掩盖**：`focus-ring-clip.spec.ts` 在「找不到 `Import YAML` 按钮」上提前失败，于是那个对话框与相关页面**从未真正被扫到**；把按钮选择器修好之后，18 个裁剪一次性暴露。诊断已精确到元素与像素：
  - **`/workgroups/{id}` — 5 处**：我加的 `Export config package` 按钮落在 `.page__meta` / `.page__heading` 里，focus ring 四边 `only 0px of room`（`ring paints 4px out`）。**容器缺 `var(--focus-ring-gutter)` 的 padding**。
  - **`/workflows/{id}(editor)` 与 `(editor+inspector)` — 各 2 处**：编辑器 header 加了按钮后 `Launch task` 被挤到右边缘，`ring paints 4px out, only 0.8px of room`。同一根因还让 `rfc250-workflow-camera.spec.ts` 报 `workflow header actions still overflow at 1280px: workflow-more-actions`（header=996, heading=307.2, min=220）。
  - **`/workflows(import-dialog)` — 9 处**：`.dialog__panel` 的 `[focus-within]` 环 `paints 40–60px out, only 24px of room`。`ux-consistency.spec.ts` 的 `1280 light` 用例也卡在这个对话框（`expectWithinViewport(importDialog)` click 超时）。
    规则本身没有豁免通道（测试输出原话：_Fix the container (give it >= var(--focus-ring-gutter) of padding) or make the control's ring inset (var(--focus-ring-offset-inset)). There is NO waiver channel_）。**处置取决于并发前端重构**：那个 session 正把导入入口从列表页 header 移进创建流程、并重写 `ResourcePackageImportDialog`，三处里至少两处会被那次重构直接覆盖；`/workgroups/{id}` 的导出按钮容器 padding 则可能不在重构范围内，需要单独确认。**在那次重构合入前，main 的 e2e 腿会持续红**。

- ✅ **[已闭环 2026-08-09] RFC-271 批次 G 的视觉基线**（`71c23b2d` 接受 + `52b1400e` 收尾，`visual-regression-nightly` 已 success；流程记录保留：新增场景时首次 hosted run 故意红并产出实拍 PNG，人工审核后提交 Linux 基线）（2026-08-09 定位）。**不是缺陷，是流程没走完**：该 workflow 的文件头写明了正式姿势——「An authorized main publication that adds or changes scenes intentionally lets its first hosted run fail and upload the runner's actual PNGs. Review those PNGs, commit only the accepted Linux baselines, then require the new exact-SHA run to pass」（详见 `e2e/visual-regression.README.md`）。即**新增场景时首次 hosted run 故意红并产出实际 PNG，人工审核后只提交被接受的 Linux 基线**。归属链清楚：`8e38f81e`（T35 导出按钮公共组件）绿 → `ea27d81f`（T37 六类列表页接入导入入口）起红，此后 `d9e786f7` / `0cf30f87` / `9d7cb91b` 一路红。**处置建议：先不要更新基线**——前端正由并发 session 重构（把导入入口从列表页 header 移进创建流程，见 `ResourcePackageImportDialog` + `alternativeAction`），现在更新基线，重构落地后还要再更新一次。等那次前端重构合入后，一次性下载 run 产出的 PNG、人工审核、提交基线，再按 exact SHA 要求该 workflow 转绿。**注意它不是硬门禁**（push 触发是 path-filtered，且「首次故意红」是设计的一部分），所以不阻塞主 CI，但**不能因此当噪音长期挂着**——它挂着的每一天，真正的视觉回归都无法被发现。

- ⏳ **第十一条（**修正第十条的归因**）：`RFC-098 WP-8 — runner escalation against a stubborn child > timeout: ...; child AND grandchild group-killed` 在**没有任何跑飞进程**的情况下仍会在 4 分片并发下红**（2026-08-09，RFC-271 实现门修复轮的 `bun run test:backend`，shard 2/4 单点红，5516ms；其余三分片全绿）。失败断言是文件末尾的 `expect(await waitDead(grandchildPid)).toBe(true)` —— 等孙进程随进程组一起死。**为什么值得单独登记**：第十条把同期这条的越时归因于「有一个 19 小时的跑飞分片在偷核」，而本次复现前那两个跑飞进程**已被杀掉并确认 `ps` 计数为 0**，机器上只有本次门禁自身的 4 个分片（load avg 9.76）。所以正确结论是：**跑飞进程是放大器，不是必要条件**——这条用例在正常的 4-shard 并发下就会越线，第十条那句「那些条目里『机器饱和』的归因应当理解为『有一个跑飞的分片在偷核』」需要按本条收窄。**归属明确不是本轮改动**：RFC-271 实现门修复轮的 diff 是 `services/resourcePackage/*` / `services/bundle/*` / `cli/package.ts` / `cli/start.ts` / 三份文档 + 两个新测试文件，与进程治理/runner 升级链路零交集；该测试文件不 import `cli/start.ts`（本轮唯一碰到的 daemon 侧文件）；**同一份代码的非分片全量跑 9631 pass / 0 fail**，隔离复跑 3/3 全绿。**留给 owner**：`waitDead` 的等待预算与 `waitForFile(h.pidFile)` 一样是「猜一个够大的数」，与第六/七条同形——继续加超时只是把数字往后推；孙进程死亡有可观测锚点（进程组消失），值得换成事件驱动而非轮询到超时。

- ⏳ **第九条：Windows 前端分片的 runner 饥饿（20s testTimeout 集体撞线）**（2026-08-09，run 含 push `d53aebf6`，**windows-latest shard 2/3** 三条同时超时：`AgentForm-outputs-kind` 32.3s、`workflow-edge-insertion` 28.1s、`review-decision-info` 22.0s，预算均为 20s）。**归属证据是决定性的**：`workflow-edge-insertion.test.ts` 是**纯函数** planner 测试——不挂 DOM、不渲染 React、不发请求；一个纯函数跑不完 20 秒，只可能是 runner 被饿死，不可能是逻辑变慢。而当轮 diff **纯后端**（`services/mcp.ts` 的一个可选字段 + `intent/applyChangeset.ts` 一行 + 一个 backend 测试），与前端零交集；同 run 的 ubuntu / macOS 前端分片全部 success。**与已登记的第六/七条不是一回事**：那两条是「轮询式 `waitFor` 等一个跨 turn 的 React commit」，这一条连等待面都没有，是整机吞吐问题。**留给 CI owner 的方向**：Windows 前端分片要么降低并发（vitest `poolOptions.threads.maxThreads`）、要么给 win32 单独抬高 `testTimeout`——但后者又是「猜一个够大的数」，与第六条的教训冲突；更稳的做法是先测出该分片的实际并发与 CPU 配额是否失配（三条同时撞线、且其中一条不含任何异步等待，指向的是调度而不是单条用例）。
  **2026-11-02 补记（e2e 腿，RFC-425 `aa275ba44`，run 41426366662）**：`Playwright e2e (windows-latest shard 3/4)` 2 failed / 2 flaky （`rfc372-recorded-directions.spec.ts:87` 30s 轮询超时、`rfc396-graph-development.spec.ts:855` 订票旅程 90s 等 `editableClarify` 超时，重试时 `beforeAll` 起 daemon 90s 超时）。同一时段 daemon 日志 `event loop stalled gapMs=102821` 与 `[db-slow] 102732ms (cpu 407ms)`：墙钟 102 秒、CPU 0.4 秒，进程被 runner 挂起，不是在算。**归属不在该提交**：同一 SHA 的 macOS shard 3/4 跑同样两条用例全部通过（订票旅程 3.1m），ubuntu 三片、windows 其余三片全绿；该分片在前三个提交上均通过；RFC-425 对单机部署的运行时取值与改动前相同。与本条前端分片的现象同源（整机吞吐 / 调度），e2e 长旅程本就贴着超时跑（`128e439d7` 上 `rfc396-graph-development` 一个文件 10.4m）。
  **2026-11-04 补记（e2e 腿，RFC-444 `98cd1706f`，run 41881968088 attempt 1，job 126758337400 `Playwright e2e (macos-latest shard 3/4)`）**：1 failed / 2 flaky / 137 passed（15.8m）：`rfc396-graph-development.spec.ts:855` 订票旅程 `locator.click` 与 `page.screenshot` 15s 超时，`rfc372-recorded-directions.spec.ts:87`、`rfc372-recorded-mindmap.spec.ts:154` 点击超时后重试通过。同一时段 macOS arm64 runner 容量不足（见上一节）。**归属不在该提交**：RFC-444 只把内建资源清单原样搬进 resource-catalog，两条旅程都不经过它；只重跑失败作业（attempt 2）全绿，重跑只作佐证。
  **2026-11-04 补记（e2e 腿，RFC-446 `a85eeebb6`，run 41968848710 attempt 1，job 127052889202 `Playwright e2e (macos-latest shard 3/4)`）**：另一种形态——拿到 runner 后 140 条里已完成的全部通过（无失败、无 flaky），RFC-396 三条长旅程分别 5.8m / 6.6m / 3.8m，把分片拖过作业 20 分钟上限（`The job has exceeded the maximum execution time of 20m0s`）被取消，注记同样带 macOS arm64 容量提示。同一分片在 RFC-445 的运行里约 5 分钟、在 `60a8b2c7c` 的 attempt 2 约 14 分钟。**归属不在该提交**：RFC-446 只把仓库 refs / files 读取迁入 source-control，长旅程不经过它；只重跑失败作业（attempt 2，13.5 分钟）全绿，重跑只作佐证。**判据**：`runner_name` 非空、已完成用例全绿、注记是 `maximum execution time` 而非 `not acquired`，就是作业时限被慢 runner 撑破，不是用例红。
  **2026-11-11 补记（e2e 腿，RFC-485 的 Done 文档 `1fa9be87c`，run 43116796078 attempt 1，job 130847904817 `Playwright e2e (macos-latest shard 3/4)`）**：140 条里 `rfc372-mindmap.spec.ts:269`（大投影，15s 等不到 `Clarification mindmap`）与 `runtime-scenario-matrix.spec.ts:920`（claude-code 取消，`afterAll` 删临时目录报 `ENOTEMPTY`）首轮红、重试通过；`rfc396-graph-care-repair.spec.ts:404` 跑了 7.1m 后红，报文与重试都没等到，分片就撞作业 20 分钟上限（`The job has exceeded the maximum execution time of 20m0s`）被取消；同一时段 daemon 日志连串 `event loop stalled gapMs=1027～2374`。**归属不在该提交**：`1fa9be87c` 只改 5 个文档文件，代码与父提交 `9699ad3fd` 相同，后者同一分片 12.7 分钟全过；同样只改文档的后继 `fb469ce00`（run 43118856145）同一分片 11.5 分钟全过。未重跑。
  **2026-11-11 补记（e2e 腿，RFC-483 `8f7463f57`，run 43141424266 attempt 1，job 130930535022 `Playwright e2e (macos-latest shard 3/4)`）**：1 failed / 139 passed（12.9m）：`rfc372-recorded-mindmap.spec.ts:154` 两次尝试都撞 Playwright 15 秒的动作时限——首轮 `locator.fill`（搜索框，`:66`），重试 `locator.click`（选项，`:64`），两次元素都已解析、可见且稳定；同一时段 daemon 日志 7 次 `event loop stalled gapMs=1153～1803`。**归属不在该提交**：RFC-483 只改评审 / 澄清徽标计数的取数路径（外壳轮询的两条 pending-count 结果不变，同分片其余 139 条与其余 10 个 e2e 分片照常通过），这条 spec 不读徽标；父提交 `fb469ce00` 同一分片通过。未重跑，以后继提交的 CI 作证据。
  **2026-11-12 补记（e2e 腿，RFC-489 的 Done 文档 `87cd1228f`，run 43357041695 attempt 1，job 131662333163 `Playwright e2e (macos-latest shard 1/4)`）**：分片跑到作业 20 分钟上限被取消（步骤 `Run e2e (shard 1/4)`，`The operation was canceled.`），「CI required」随之红；其间 `focus-ring-clip.spec.ts:942`「focus rings are not clipped anywhere」用完自己的 240 秒预算后失败（4.0m；作业在汇总前被取消，没打印失败详情）。**归属不在该提交**：它只改 5 个文档文件，树与 `01199a5c6` 只差这些文档；同一分片在 `3c9da0a0c`（run 43347409380，131 passed，2.1m，该用例 44.9s）与 `01199a5c6`（run 43349969127，131 passed，9.2m，该用例 3.7m）都通过，三次耗时 2.1m → 9.2m → 超过 18m，是 runner 变慢的形态。未重跑；以后继提交的 CI 为后继证据（记在 RFC-491 的 STATE 条目）。
  **2026-11-13 补记（e2e 腿，终态维护认领推进的修复 `008794d3d`，run 43467559383 attempt 1）**：`Playwright e2e (macos-latest shard 1/4)`（job 132032226283）没有分到 runner（注记 `The job was not acquired by Runner of type hosted even after multiple attempts`，带 macOS arm64 容量提示）被取消，日志没有落盘；`macos-latest shard 3/4`（job 132032226230）跑到 141 条里的 105 条时撞作业 20 分钟上限（`The job has exceeded the maximum execution time of 20m0s`）被取消，其间 `rfc372-mindmap.spec.ts:315`（大投影，15 秒等不到 `Clarification mindmap`）首轮红、重试 14.8 秒通过，daemon 日志 59 次 `event loop stalled`（最长 4723 ms），录制旅程 3.6 分钟。**归属不在该提交**：它只改后端终态维护认领的推进（单机 SQLite 上与原先是同一条事务路径）与后端用例；同一 run 的 ubuntu 3 片、windows 4 片与 macOS 另外 2 片 e2e 全部通过；大投影那条在上面 2026-11-11 的补记里已有同样的首轮红。未重跑。
  **2026-11-02 补记（后端腿，RFC-401 A1 `b00be9c37`，run 41491898920，job 125436760954 `Backend tests (ubuntu-latest shard 16/44)`）**：`rfc311-perf-guards` 的 AC-11 塌方探测红在 `task-operations catalog — 过滤视图（G1 快路径）`：PostgreSQL P95 10522ms 对 SQLite 99ms（105.8×，阈值 50×）。同一条 PG 用例整条跑了 71.4s（同分片其余 PG 性能用例各约 8s、P95 1～30ms），即测量窗口里整机或 PG 容器停顿，不是查询退化。**归属不在该提交**：RFC-401 A1 只改 resource-catalog 的 agent 写入，不触及任务目录读路径；本机在该候选上跑同一文件（`AW_TEST_PROVIDERS=sqlite,postgresql`）两侧 P95 33ms / 32ms（1.0×），25/25 通过；该用例在前面的提交上全部通过。与本条同源（runner 吞吐 / 调度）。
  **2026-11-04 补记（后端腿，RFC-441 `19ba4671b`，run 41840584975，job 126610803448 `Backend tests (ubuntu-latest shard 16/44)`）**：同一分片同一用例再红：PostgreSQL P95 8241ms 对 SQLite 82ms（100.6×），整条 PG 用例 61.7s，仍是测量窗口里的停顿形态。**归属不在该提交**：RFC-441 只迁移 API 文档、PlantUML 渲染与外部入口开关，不触及任务目录读路径。只重跑失败作业（attempt 2）全绿，重跑只作佐证。
  **2026-11-05 补记（后端腿，RFC-447 `531566b35`，run 41988443836 attempt 1，job 127114665701 `Backend tests (ubuntu-latest shard 16/44)`）**：同一分片同一用例再红：PostgreSQL P95 8159.91ms 对 SQLite 121.75ms（67.0×，阈值 50×），仍是测量窗口里的停顿形态。**归属不在该提交**：RFC-447 只把仓库组用例迁入 source-control，不触及任务目录读路径。只重跑失败作业（attempt 2）全绿，重跑只作佐证。
  **2026-11-11 补记（后端腿，同一 run，job 130846753481 `Backend tests (ubuntu-latest shard 3/44)`）**：测试步骤 23:06 开跑后没有跑完，作业撞 15 分钟上限（`The job has exceeded the maximum execution time of 15m0s`）被取消；作业日志没有落盘（下载返回 `BlobNotFound`），看不到停在哪个文件。同一分片在 `9699ad3fd` 上 9.4 分钟、在 `fb469ce00` 上 8.8 分钟全过，三个提交的代码相同。**归属不在该提交**，未重跑。
  **2026-11-11 补记（后端腿，RFC-483 `8f7463f57`，同一 run，job 130929061555 `Backend tests (ubuntu-latest shard 5/44)`）**：作业撞 15 分钟上限被取消。这一片在父提交 `fb469ce00`（job 130853841016）上是同样的 11 个 release-upgrade-matrix 文件，每个约 47 秒、8.6 分钟跑完（与 `.github/backend-test-timings.json` 记的 46～49 秒相符）；这次每个约 2.7 分钟（约 3.4 倍），跑完 5 个就到点。**归属不在该提交**：矩阵用例不调徽标计数，分片组成也没变（新增的用例文件没进这一片）。未重跑。

- ✅ **[已修 2026-11-13] 第十二条：`rfc359-w8-t28-lost-update` L6（并发删兄弟任务后父行物化列收敛）[postgresql] 偶发漏出 40001**（2026-11-02，RFC-401 A1 `b00be9c37`，run 41491898920，job 125436761544 `Backend tests (ubuntu-latest shard 20/44)`）。报文：`Failed query: update "agent_workflow"."task_execution_maintenance_claims" set "state" = $1 …`（`io-complete`），`PostgresError: could not serialize access due to read/write dependencies among transactions`（40001，`Canceled on identification as a pivot, during write`）。该转移在 `task-execution/infrastructure/terminalMaintenancePersistence.ts` 的 `transition` 里经 `databaseSessionFor(db).serializable(...)`（PG 40001 最多重放 10 次）执行，仍有一次 40001 漏给了调用方——要么重放用尽，要么这一段是在外层事务里加入、没有自己的重放。**归属不在该提交**：RFC-401 A1 不触及任务删除、维护 claim 或事务原语；这两个生产文件最近一次实质改动在 RFC-395（`045abf20a`，10-26），RFC-402 只改了该用例的 import 路径；此前各提交的 CI 上该用例均通过。**未定位**：需要复现两笔并发删除下 claim 转移的事务嵌套，确认 40001 是否应由外层整笔重放。按 CLAUDE.md 不以重跑为据，后继提交的 CI 作观察。
  **2026-11-13 补记（RFC-490 实现提交 `aff2c86e3`，run 43391298633，job 131771591054 `Backend tests (ubuntu-latest shard 20/44)`）**：同一用例、同一条 `update "agent_workflow"."task_execution_maintenance_claims" …`（`io-complete`）、同一报文（40001，`Canceled on identification as a pivot, during write`），408 ms 内失败；该 run 其余 68 个 job 成功。**归属不在该提交**：它的 8 个后端源文件是 collaboration 的澄清追问 / 草稿 / 封存 / 看板摘要、MCP 工具描述与图研发内置提示词文本，不触及任务删除、维护 claim 或事务原语；用例经过的 `taskDeletionParticipant.ts` 未改。距上次登记 11 天，仍未定位。
  **同日对照（本机一次性 PostgreSQL 17.11，tmpfs，负载 55～85，`--isolate --timeout 60000`，只跑 `-t "W6-T28 L6"` 的 [postgresql] 变体）**：在 RFC-490 实现提交之前的 `33661e100` 与实现提交 `aff2c86e3` 的干净导出上交替各跑 40 次。前者 27 过 13 败，后者 29 过 11 败；24 次失败全是同一处——`第一笔删除停到自己的写锁上：等不到 1 个调用方卡在写锁上（queueLength=0）`（用例的 `waitForQueued`），没有复现 40001。CI 那次的日志里 40001 之后同样跟着一条 `第二笔删除停到自己的写锁上：等不到 …（queueLength=0）`。两点供接手的人参考：这条用例的并发编排对调度时序敏感，慢机器上屏障等不到排队者；它在没有 RFC-490 改动的代码上以相近的比例失败。
  **2026-11-13 定位并修复（用户当日授权本会话修这条用例；提交 `fix(task-execution): 终态维护认领的推进改走行锁 + CAS`，SHA 与 CI 见本条末尾的补记）**：`aff2c86e3` 那次 run 的 job 日志末尾带着 PostgreSQL 容器日志，过程完整：08:37:03.644 一条 `COMMIT` 报 40001（`Canceled on identification as a pivot, during commit attempt`），其后到 .723 同一条 `update … task_execution_maintenance_claims` 在 9 个不同后端上连报 9 次（`… during write`）——1 + 9 正好是 `postgresqlSerializationRetry.ts` 的 10 次预算，所以是**重放用尽**；第一次登记时列的「在外层事务里加入、没有自己的重放」排除。**成因**：`transition` 只推进一行认领，却走 `serializable`。① predicate lock 是索引页粒度，成员行的外键检查也给认领表主键索引的叶子页上 SIREAD 锁（`pg_locks` 实测 `SIReadLock | page | …_pkey`）；② 推进的 UPDATE 在没有统计信息的新库上被排成 `Index Scan using idx_task_execution_maintenance_state_updated … Index Cond: (state = $7)`（`auto_explain` 实测，`id` / `revision` 只是 Filter），扫到另一笔删除刚插入、未提交的认领行；③ 对方那笔事务过了提交前检查、还没提交完的那段时间里，这边每次重放都被判成枢纽，退避上限 16 ms（按判定规则，对方停在该状态的时间合计盖住了那 79 ms；CI 的库是缺省配置、开着 fsync；对方提交的耗时是由报文推出来的，没有直接量到）。**本机确定性复现**（一次性 PostgreSQL 17.11，打开 `max_prepared_transactions`）：用 `PREPARE TRANSACTION` 把对方停在「已过提交检查、未提交」，修复前 `transition` 10 / 10 次失败并漏出 40001（对方是 `claim` 或另一笔 `transition` 都一样），`COMMIT PREPARED` 之后一次成功；修复后同一场景一次成功、0 条语句失败。**修法**：`terminalMaintenancePersistence.ts` 的 `transition` / `complete` 改走 `DatabaseSession.transaction` + 认领行的聚合根锁（PostgreSQL：READ COMMITTED + `FOR UPDATE`；SQLite 上与原先是同一条路），判据仍是那一行上的 CAS——`docs/dev-gotchas.md`「SERIALIZABLE 的 predicate lock 是索引页粒度」给单聚合读—改—写的既定处置；`snapshotMembers` / `snapshotTree` / `claim` / `listRecoverable` 是跨行判据，不动。**用例**：新增 `tests/terminal-maintenance-transition-isolation.test.ts`（双引擎各 3 条：推进不被无关认领的提交打回、不把在途的无关认领打回、同一认领的两次并发推进仍只成功一笔；CI 的库没开两阶段提交，锁的是成因），未修复的代码上 PostgreSQL 前两条红、修复后 6 / 6。L6 自己的两处同时改掉：`waitForQueued` 原先给「删除停到写锁上」留 500 个 tick（上面那 24 次本机失败全是它），改为只要那笔删除还活着就等事件本身（20 秒兜底）；两笔未 await 的删除此前没人接，失败时成了未处理的拒绝，现在由等待方当场抛出真实原因；用例显式给 60 秒超时，断言不变。**验证**（「HEAD + 本次三个文件」的干净导出）：后端类型检查、eslint、prettier 通过；L6 [postgresql] 同条件对照（同一台机器、同一个库、同时跑，负载 37～93）修复后 40 / 40，未修复 20 次里 19 次红（12 次等不到写锁排队、7 次超过缺省 5 秒）；终态维护 / 删除 / 归档 / 工作区清理相关的 49 个后端用例文件与架构守卫目录的结果、其中由负载引起的超时与基线的逐条对照，记在提交说明里。**没有动、留给 owner 的**：`claim` 仍是可串行化（它是跨行判据），三笔以上的认领并发、其中一笔提交很慢时，仍可能把 10 次重放耗在对方那一次提交里；更一般地，重放预算（最坏约 126 ms）短于一次慢提交时，针对「对方已过提交检查」的重放都是徒劳的——这是 `platform/persistence/postgresqlSerializationRetry.ts` 的策略取舍，本次未改。L6 里 `waitForReads` 等不到就静默放行的既有行为（本文件另有登记）也未改。通用部分沉淀在 `docs/dev-gotchas.md`「PostgreSQL：对方事务『已过提交检查、还没提交完』时，40001 的重放必败」一节。
  **2026-11-13 修复提交的 CI（`008794d3d`，run 43467559383）**：这条用例所在的 `Backend tests (ubuntu-latest shard 20/44)`（job 132030699566）1306 / 1306，L6 [postgresql] 494 ms 通过；该分片的数据库日志里 `task_execution_maintenance_claims` 上不再有任何序列化失败（`aff2c86e3` 那次是 1 条 `COMMIT` 加 9 条 UPDATE）。新用例在 `shard 44/44`（job 132030699296，1442 / 1442）6 / 6，PostgreSQL 各约 0.4 秒。该 run 整体未绿：70 个 job 里 66 个成功，1 个失败（`shard 43/44` 的一条调度用例超时，见第十四条）、2 个 macOS e2e 分片被取消（见第九条 2026-11-13 补记），都不在这次改动的路径上（汇总格 `CI required` 写本条时还在排队、尚无结果）；未以重跑追绿。
  **2026-11-13 补记（该 run 的最终结论与后继证据）**：run 43467559383 结束时 70 个 job 为 66 个成功、2 个失败（`shard 43/44` 与随之不通过的汇总格 `CI required`）、2 个取消（两个 macOS e2e 分片）。后继 `13467cea0`（run 43476107982；相对 `008794d3d` 除文档外只多另一会话给 `scheduler-clarify-dispatch` 一例加的显式时限，生产代码与其余用例相同，不是重跑）70 个 job 全部通过：`shard 20/44` 1306 / 1306（L6 [postgresql] 396 ms），`shard 44/44` 1442 / 1442（新用例 [postgresql] 379～407 ms），`shard 43/44` 837 / 837，四个 macOS e2e 分片全过。

- ⏳ **第十三条：`scheduler-cross-clarify-dispatch` 的「sessionModeForQuestioner=isolated → questioner rerun never carries --session」[postgresql] 一次撞 `task-execution-stale-owner`（「managed-process recovery was fenced」）**（2026-11-12，RFC-489 集中验证的本机副本：只把该文件的默认时限放宽到 900 秒，三个 PostgreSQL 跑批并发，1 分钟负载约 35）。现场：questioner 的几次重跑先撞 `runtime-session-lease/claim: runtime-session-conflict`，子进程过 10 秒宽限后升级 SIGKILL——这两样是该例的正常流程，同进程 SQLite 一侧同样出现、19.6 秒通过，各轮的 PostgreSQL 一侧也都有；随后 `task-execution/infrastructure/effectQuiescence.ts` 的 `lockAndAssertOwnerTx`（经 `resolveQuiescedManagedProcesses`）发现 owner 的 revision 或状态已变，抛 409，用例在 119.6 秒处失败。**归属不在 RFC-489**：它不触及 owner、效果静默与进程恢复；随后同一副本在候选与 HEAD（`ccc856852`）的代码上同时、同样跑法各跑一轮，都是 17 / 17。**未定位**：在恢复读到 authority 与加锁之间推进 owner revision 的是谁（心跳、驱动释放或另一路续跑）。按 CLAUDE.md 不以重跑为据，在此留痕待复发对照。

- ⏳ **第十四条：分片 43/44 上 PostgreSQL 的调度「runtime fixture」用例偶发停顿约 5 秒、撞 bun 缺省的 5 秒超时**（2026-11-13，相邻两个提交各一次）。① `1e732c7cc`（RFC-492 实现，run 43457865029，job 131996683200）：`scheduler-clarify-dispatch.test.ts` 的「clarify rerun (retry=0, clarifyIter=N+1) beats a stale higher-retryIndex done row」[postgresql] 5581 ms；该会话的归因与处置记在`design/RFC-492-runtime-driver-family-into-runtime-management/plan.md` §CI（runner 时序；`e021a9e1e` 给这一例 20 秒显式预算）。② `008794d3d`（终态维护认领推进的修复，run 43467559383，job 132030699249）：`scheduler-wrapper-fanout-e2e.test.ts` 的「2. every nested wrapper kind fails closed with its exact v1-unsupported-inner-kind」[postgresql] 5611 ms。两次形态相同：用例开始后调度器日志约 5 秒没有下一行，超时后夹具关库，在途查询报 `Connection closed`；数据库日志在停顿窗口里没有任何报错。②的旁证：同一文件其余 5 条 PostgreSQL 用例 0.85～1.83 秒，与前三次运行一致；这一例在 `691cf408b`、`1e732c7cc`、`45735edf2` 的同一分片上是 1.10 / 1.56 / 1.32 秒通过；它的 SQLite 变体 0.33 秒通过。**归属**：②不在 `008794d3d` 的路径上——这条用例只走任务启动与调度，不经过终态维护认领（只有删除、归档、工作区清理与删除恢复才用到）；同形态的①出现在该提交之前。停顿本身**未定位**（依据不足，本会话不认领）：日志指不出停在哪一次往返。`scheduler-wrapper-fanout-e2e` 的这一例仍按缺省 5 秒跑，没有显式预算。可查方向：在该夹具里把派发的语句连同时间戳记下来，看停顿落在取连接、子进程启动还是某条语句上。按 CLAUDE.md 不以重跑为据。
  **2026-11-13 补记（②的停顿落在哪一段）**：被启动的第一个任务的 ULID 时间戳是 17:14:31.541，而这一例的夹具日志从 17:14:27.563 开始（`no config found, writing defaults`），用例在约 17:14:33.2 到点——约 4 秒的停顿发生在**任务创建之前**（夹具建应用、播种与启动前的准备这一段），之后调度按正常速度只推进了约 1.6 秒就超时；这一例平时整例 1.1～1.6 秒。也就是说停顿不在调度、子进程或任何任务级写入上，查的时候先看夹具准备阶段的那几次数据库往返与取连接。同日后继 run 43476107982（`13467cea0`，job 132060227925）里这一分片 837 / 837：②那一例 1570 ms；①那一例这次用了 15790 ms，靠 `e021a9e1e` 新给的 20 秒预算通过——停顿仍在出现，而且不止 5 秒。

- ✅ **已修（2026-08-09）：`rfc224-fff-capability` 的「探针 pid 读取撕裂」——一条会伪装成容器逃逸失败的测试 bug**（CI run 31270648529，push `46dff44e`，macos-latest shard 1/4 单点红，报文是 `process 0 remained live`）。**机制完整**：后代进程把自己的 pid 写进 marker 文件是「先 create 再 write」两步；测试的等待循环只等到 `readFile` **不抛**就 break，落在两步之间的一次读取拿到空串，而 `Number('')` 是 **0**。0 随后一路蒙混过关——`Number.isSafeInteger(0)` 为真，`process.kill(0, 0)` 也必然成功（POSIX 里 `kill(0, sig)` 打的是**调用者自己的进程组**，不是「pid 为 0 的进程」），于是「拿到 pid」与「进程还活着」两个前置断言都绿；直到 `expectProcessAbsent(0)` 因为永远等不到 ESRCH 而耗满 1s 预算，抛出一句与真实原因毫无关系的 `process 0 remained live`——读者会以为是 FFF 容器没杀掉后代（一条安全断言！），实际是探针从没报回 pid。**两处都修了**：①等待循环改成「解析成功且为正整数」才算就绪，否则继续等（此前 `754eafde` 那轮只解决了「文件还没创建」，没覆盖「文件在但内容没写完」）；②`expectProcessAbsent` 对非正数 pid **当场失败**并说明真实原因，不再进轮询。断言强度不变：真的没杀掉仍然红。归属与触发它的那次 push 无关（该轮 diff 只有 `pluginInstaller.ts` 一个可选参数 + 一个纯函数 + 一个新测试文件），但既然撞红就就地修掉而不是登记了事。**通用教训已同类**：与第八条 `rfc108-resume-safety` 同一形态——**测试把真实信号吞掉、只留下一个误导的断言差**；两条都是先修「让失败自证」，再谈别的。

- ⏳ **第八条 CI 单点红（`rfc108-resume-safety.test.ts > resume on a gc-reclaimed worktree → clean 410`），机制未定，已先修掉「测试自己吞证据」这一层**（2026-08-09，run 31267111194，push `9da5cc63`，**macos-latest shard 2/4 唯一失败**，另 7 个 backend job 全 success）。断言 `expect(code).toBe('task-worktree-missing')` 收到 `undefined`。**归属分析**：本轮 diff 是 `task.ts` 的 `startTask` 内部顺序（冻结移到校验之前）、`workflow.validator.ts` 新增冻结闭包投影、外加一个新测试文件；`resumeTask` → `resumeKick` → `assertWorktreePresentForResume` 这条路径**一行未改**，且新增的 import 未引入模块环（`workflow.validator → execution/closure` 已在既有图里）。**复现尝试全部失败**：本机单跑 5/5 绿、`--isolate --randomize` 10/10 绿、8 路并发 ×3 轮共 24/24 绿，`gate:local` 三次全绿（backend 四分片 randomize）。近 12 次 main 的 CI 里无同一签名。**本轮实际做的事**：把该用例改成**能自证**的形态——原来只取 `err.code`，于是「压根没抛」与「抛了个不带 code 的错」（普通 Error / TypeError）在失败输出里完全同形，CI 只留下 `Received: undefined`，任何人接手都推不下去；现在同时断言前置条件（`existsSync(worktreePath) === false`）、是否抛出、以及把**原始异常的 name/message/code** 塞进断言消息。下次再红即可一眼分流：①前置条件先红 ⇒ 是 `rmSync` 没删掉/目录被重建（环境/后台 git 进程），②`threw=false` ⇒ 产品真的漏了 410 前检，③`threw=true` 但 code 不对 ⇒ 另一条错误路径抢先。**留给 RFC-108 owner**：在拿到下一次失败日志前不要改产品代码——当前证据不足以断定是产品缺陷，也不足以断定是环境。

- ⏳ **第七条同源 flaky：`auth-form-tabs.test.tsx > bootstrap exposes only the setup-token form without a method switcher`**（2026-08-08 本机满载 `gate:local` 复现一次，backend 四分片与 frontend 729 文件并发；`Test Files 1 failed | 728 passed`，backend 4/4 全绿）。失败断言是文件末尾那句 `await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(enUS.auth.token)))` —— 等的是 bootstrap 表单挂载后的 **autofocus effect**。**归属明确不是触发它的那次改动**：该轮 diff 只有 backend 的 `execution/closure.ts` + `scheduler.ts` + 三个 backend 测试（RFC-271 T6e），`git diff --name-only HEAD | grep frontend` 为空；单跑该文件连续 3 次 9/9 全绿。**与 unsaved-guard / centralized-answer-pane / prose-code-mermaid-theme 完全同形态**：轮询式 `waitFor` 等一个跨 turn 的 React commit（这条是 render → effect → `ref.focus()` 三段链），满载 runner 上越线。**这条比前三条更容易修**，因为焦点有现成的事件驱动锚点。**2026-08-09 已修**（CI run 31313445875 ubuntu shard 1/3 又红一次，5081ms 超时，同 run 的 macOS / windows 三条腿全绿）——但**上一版建议的写法照抄会直接红**，两条更正留给处置另外三条的人：

- ⚠️ **`toHaveFocus()` 在本仓不可用**：前端没装 jest-dom，写了会 `Invalid Chai property: toHaveFocus`。
- ⚠️ **「先 `findBy` 拿到元素」本身并不消除竞态**：元素在更上面的 `findByTestId` 时就已存在，`findBy` 会立刻 resolve，真正要等的是 `ref.focus()` 那一步。

实际生效的改法是**把查询提到轮询之外**：原写法每轮询一次就 `getByLabelText` 重扫一遍整棵树（该页面 DOM 很大——两段 SVG 插画 + 完整表单），满载 runner 上光这个重复扫描就能吃掉 5s 预算；改成只让轮询体读一个已拿到的引用。本机连跑 3 次 9/9 全绿。**这条经验对另外三条同样适用**：先看轮询体里有没有藏着一次全树查询，那往往比「跨 turn 的 React commit」更能解释预算耗尽。

**⚠️ 2026-08-10 复发一次，说明「提查询出轮询」只是压低了概率而没有消除竞态**：本机满载
`gate:local`（backend 四分片与 frontend 736 文件并发），失败逐字仍是
`expected <body>…</body> to be <input class="form-input" …>`，实测 5072ms；**同一棵树**
在几分钟前的另一次 gate 里 frontend 736 文件全绿（两次只差 vitest seed），隔离下连跑
3 次 9/9 全绿、单次仅 1.8s。归属明确不是触发它的那次改动：本轮 diff 只有 backend 的
`codeHost/connections.ts`、`scheduler.ts`、`envelope.ts`、`pluginInstaller.ts`、
`routes/plugins.ts` 与三个新 backend 测试 + 三份 md，**零前端源码与零前端测试改动**。
结论：这条仍是**未修完**的时序敏感面，等的还是 `ref.focus()` 那一步跨 turn 的 commit；
真正的正解是给它一个事件驱动锚点（等一次 focus 事件），而不是继续依赖轮询预算。

- ⏳ **第十一条 flaky：`rfc131-review-reject-aging-prior-output.test.ts > RFC-131 验收#4 组合`**（2026-08-09 干净 worktree 门禁复现一次）。与前面几条**不同形态**，值得单列：它不是前端 `waitFor` 轮询越线，而是 **bun:test 的每用例 5000ms 硬上限**被撞穿——日志逐字为 `this test timed out after 5000ms`，实测 6252.89ms。**归属明确不是触发它的那次改动**：该轮 diff 只有一个前端测试 + 两份 md + 两个 RFC-271 后端测试文件，与 clarify / review / 老化链路零耦合；同 run 另外三个 backend 分片全绿，隔离下单跑该文件连续 3 次 3/3 全绿。**现场负载**：并发 session 同时在跑自己的门禁，两套四分片抢核。**紧邻线索**：同 shard 日志在该用例前一行打了 `killed 1 dangling process`，与第五条（RFC-224 取消预言机超时后 shard 挂死）出现过的字样相同，值得一并查是不是同一个回收路径。**同族第二例（2026-08-09 同日，干净 worktree 门禁）**：`scheduler-audit-s02-multirepo-retry-rollback-noop.test.ts > S-2 multi-repo in-process retry rollback`，同样逐字 `this test timed out after 5000ms`，实测 5609.40ms；隔离下连跑 3 次 2/2 全绿；同 run 另外三个 backend 分片全绿；本轮 diff 只有 resourcePackage / routes / fusion / 两个前端详情页，与多仓 worktree 回滚链路零耦合。两例合看，**共同点不是某条用例，而是「一条串了多段异步真实 IO（git worktree / 子进程 / DB 事务）的用例 + 满载 runner」**——本机当时有两套四分片门禁在抢核。**同族第三例（2026-08-10，干净 worktree 门禁）**：`rfc098-process-governance.test.ts > RFC-098 WP-8 — runner escalation against a stubborn child`，逐字 `this test timed out after 5000ms`，实测 5515.22ms；隔离下连跑 3 次 5/5 全绿；同 run 另外三分片全绿；本轮 diff 只有 RFC-271 的导出/预检与两个前端文件，与进程治理链路零耦合。**`rfc098 WP-8` 已复现两次且耗时稳定**（5515.22ms / 5528.45ms，相差 13ms）——这条不是随机噪声，而是**稳定地略微超预算**：它要跑完「超时 + grace + margin」三段真实等待，本身的下界就贴着 5000ms，满载时必然越线。对处置很有用：这类用例该做的不是「加超时」而是**把预算算清楚**（三段等待的标称值加起来是多少、留多少余量），或者把 kill 时序做成可注入的假时钟。**三例已经足以定型**：`rfc131-review-reject-aging`（多段 clarify/review 异步链）、`scheduler-audit-s02`（多仓 git worktree 回滚）、`rfc098 WP-8`（子进程 + 孙进程组杀），共同点是**一条用例串了多段真实异步 IO**（子进程 / git / 文件系统 / DB 事务），在满载 runner 上撞穿 bun:test 的每用例 5000ms 硬上限。它们与前面几条前端 `waitFor` 越线是**不同机理、同一后果**，处置时可以合并考虑但修法不同：前端那批要换事件驱动锚点，这批要么把多段链拆成各自可断言的单元、要么给这类用例一个显式的更高预算（并写明为什么这条需要）。**修法方向与前几条一致**：不要再把 5000ms 往上调——该用例串了 deferred self-clarify → review REJECT → 重做三段异步链，正解是给它一个确定性的完成信号（等 review 状态落库的事件，而不是等墙钟），或把三段拆成各自可断言的单元。**同族第三例（2026-08-09 同日，本机 `gate:local` 满载）**：`scheduler-audit-gap4-loop-exit-out-of-scope-port.test.ts > gap4 — wrapper-loop exitCondition referencing an out-of-loop node > an old invalid snapshot keeps the latest outer value instead of false-exiting`，同样逐字 `this test timed out after 5000ms`，实测 6189.89ms；隔离下单跑该文件 2 pass / 0 fail / 2.44s（**比预算快一倍有余**，可见不是逻辑变慢而是被抢核）；紧邻线索同样命中——同 shard 日志在该用例前打了 `killed 1 dangling process`。**归属明确不是触发它的那次改动**：该轮我的 diff 只有 `design/plan.md`（纯文档）+ 新增一个 e2e spec，**零后端源码与零后端测试改动**，而本用例走 wrapper-loop 退出条件 + 跨 scope 端口快照，两者零耦合。三例合看进一步收窄了共同点：**都是 wrapper / worktree / 子进程这类串了多段真实异步 IO 的调度器用例**，且三例全部紧邻 `killed 1 dangling process`——与第十条（`bun test --isolate` 分片忙等空转不自行退出）大概率是同一个进程回收路径在放大。**同族第四批（2026-08-12，`gate:local` 满载：本机同时在跑多路审计/设计门子代理）**：同 shard 三条齐超——`scheduler-rfc040-wrapper-await.test.ts`（wrapper-git resume 5571.60ms + wrapper-loop resume 5738.63ms）与 `rfc193-port-artifacts.test.ts`（archive-at-emit case 3b 5522.01ms），均逐字 `timed out after 5000ms`、紧邻 `killed 1 dangling process`；隔离复跑 5/5（8.41s）与 22/22（6.77s）全绿；该轮 diff 仅文档+注释（2026-08-12 审计包①），零后端行为改动。形态与前三批完全一致，不另立条目。

- ⏳ **第五条 CI 缺陷，性质与上面四条不同：它不是「一条红」，而是会吞掉整个 shard 的挂死，且伪装成「并发 push 取消」**（2026-08-08，run 31236841932 attempt 1，push `f734a897`，ubuntu shard 2/4）。测试：`RFC-224 Linux cancellation oracle protocol > rejects a target that self-exits after ARMED but before the TERM freeze lease`（`packages/backend/tests/integration-opencode/opencode-identity-preflight.integration.test.ts`）。**症状两段**：①03:19:05 该用例 `30002.05ms` 撞满自己的 30s 上限判失败，同时日志打出 `killed 1 dangling process`；②**此后整个 shard 静默 12 分 56 秒**（03:19:05 → 03:32:01）直到 job 的 `timeout-minutes: 15` 触发，`##[error]The operation was canceled.` + `Terminate orphan process: pid (2370) (bun)`。**危害不在那条红，在第二段**：该 shard 只启动到第 90 个文件就再没往下走，其余文件**一次都没执行**，而 job 的 conclusion 是 `cancelled` 不是 `failure` —— 于是整个 run 的 conclusion 也是 `cancelled`，正好落进 `CLAUDE.md` 里「共享 main 上并发 push 会取消你的 run」那条已知情形，**极易被下一个人当成噪音略过**。判别方法要写死：`cancelled` 先查 `git log <yoursha>..origin/main` 是否真有 superseding commit，为空就说明不是并发取消，必须翻 job 日志。**归属**：与本轮改动零耦合 —— 本轮 diff 只有 `services/intent/{intentDoc,turnEngine,applyChangeset}.ts` + 三个 `rfc234-*` 测试 + `STATE.md`，不触及 opencode 执行身份链路的任何模块；同 run 另外 7 个 backend shard（含跑了本轮全部三个测试文件的 ubuntu/macOS shard 1 与 shard 4）全部 success，shard 2 里唯一的 intent 相关文件 `rfc235-intent-turn-session.test.ts` 在卡死点之前跑完且全 pass。**历史**：`b2f7144a fix(ci): 修依赖漏洞门禁 + 放宽取消预言机的单阶段预算` 已经为这条用例放宽过一次预算，所以这次是「放宽之后仍然超时」，与上面 centralized-answer-pane 那条是同一种「继续加超时只是把数字往后推」的形态。**留给 RFC-224/227 owner 的两件事**：①那条用例本身为什么会在 runner 上越过 30s（它等的是一个 self-exit 与 TERM freeze lease 的竞争窗口，本就是时序敏感面）；②**更要紧的**是超时之后为什么 bun 进程没被回收 —— 一条用例失败不该让同 shard 剩余文件全部不执行，这条挂死才是把单点 flaky 放大成整 run 不可用的原因。
- ⏳ **存量任务的 canonical worktree 指向 `iso/` 的成因未定（2026-08-04 Linux 部署事故）**：真实
  部署日志显示某任务的 `tasks.worktree_path` 落在 `~/.agent-workflow/iso/{taskId}/{nodeRunId}`
  （每次运行后清理的临时隔离空间），目录消失后节点以误导性的
  `posix_spawn '/usr/bin/bwrap'` ENOENT 风暴式失败。**当前 HEAD 无任何代码把 iso 路径写回
  canonical 列**（已 grep 证实只读不写），成因待部署侧确认（DB 是否从旧机器/旧版本迁移、repo
  是否直接登记了 iso 路径、或旧版本 bug）。防线已落：`createNodeIso` 对缺失 canonical 抛
  `CanonicalWorktreeMissingError` fail-fast（`workspace-missing-fail-fast.test.ts` 锁定），存量坏行
  的处置是 cancel 后重建任务。若部署侧证据指向仍在产的写入路径，需回溯补修。
- ⏳ **runNode 内的确定性 spawn 失败仍按节点配置烧满重试**：iso-setup 类失败已在重试循环**之前**
  fail-fast（2026-08-04 修复），但「runtime 二进制被删 / binaryPath 配错」这类发生在 runNode
  **内部**的 spawn 失败位于 mainline 重试循环里，每次重试都重新 admission + spawn 再失败（事故中
  为 ~1.4s/发）。如需收敛，应在重试决策处识别确定性失败形态（spawn ENOENT 且探针证实可执行文件
  缺失）提前终止；注意别把瞬态（NFS 抖动、二进制正在替换）误判为确定性。
- **`worktreeFiles.ts` symlink TOCTOU（RFC-239 设计门二轮 Codex 发现,P0 级模式)**:`packages/backend/src/services/worktreeFiles.ts:184-215` 是 check-then-reopen——先 realpath containment 检查、随后按原路径重新 open;非终态任务的 agent 可在两步之间把路径换成 symlink 实现越界读。RFC-239 T7 会引入句柄内检查的 `openContainedFile`(open 后在同一 fd 上 fstat/containment/size/NUL 再读)供新端点使用;**存量 `worktreeFiles.ts` 迁移到该 helper 待办**(含检查后换链的 seam 测试)。
  - **RFC-254 T31 win32 特征化（task#12，已真机确证，低危安全加固待 fresh-context）**：`openContainedFile`（`worktreeFileContent.ts:94`）用 `constants.O_RDONLY | constants.O_NOFOLLOW` 防 realpath-后-open 之间的 symlink 换链 TOCTOU；**真机实测 `constants.O_NOFOLLOW === undefined`（win32），`X | undefined = X`，故 O_NOFOLLOW 在 Windows 是 no-op**——line 96-99 的 ELOOP 兜底在 win32 永不触发，那个换链窗口在 Windows 无防护。**但 realpath containment（line 86）仍拦住所有静态越界**：真机 probe `..\outside.txt`/`..\..\..\Windows\win.ini`/`sub\..\..\outside.txt` 全 `outside`、静态 symlink 越界经 realpath 也拦（合法 `sub/ok.txt` 正常读）。故残留仅「realpath 后换 symlink」的窄 TOCTOU 窗口，且 Windows 建 symlink 需 `SeCreateSymbolicLinkPrivilege`（默认无，需管理员/开发者模式）+ 赢竞态 + worktree 写权 ⇒ **低危**。**修法**（sanctioned）：`resolved` open 前 `lstat`（须非 symlink 的 regular file）、open 后 `fstat`，用 `fileTrust.assertSameFileIdentityForHost`（dev/ino，RFC-254 T40a 已令 win32 权威）比对身份，不符即拒——把 O_NOFOLLOW 的职责用句柄身份复核补上（POSIX 亦更稳）。**附带**：line 72 `..` 预筛 `split('/')` 在 win32 漏反斜杠 `..`（line 86 已兜住，纯纵深）宜改 `split(/[/\\]/)`。**为何不本 session 改**：安全核心函数，session 末尾疲劳下不仓促改（同 netlessProjection 纪律）；低危、有 realpath 主闸兜底，值得 fresh-context 带 TOCTOU seam 测试稳妥落。
- **依赖漏洞门禁「无数据放行」**（RFC-230 期间发现并修）：`scripts/audit-gate.ts` 取不到可解析的 audit 报告时（registry 返回空 / 请求失败 / bun 解压失败且救不回来），**重试 3 次后放行并打 `::warning::`**。bun 不给结构化信号，无法区分「真的没有公告」与「请求没成功」，若改成 fail-closed，一次 registry 抖动就会卡住所有合并。代价：那一次构建等于没扫。**正解**是换一个能明确区分二者的数据源（GitHub Dependabot alerts API / osv-scanner），届时改成 fail-closed。
- ⏳ **`centralized-answer-pane` 的键盘导航用例在 hosted macOS runner 上间歇性红（2026-08-04 观测）**：
  CI run 30879493805 的 `Frontend tests (macos-latest shard 3/3)` 挂在
  「ONE-question dialog: digit pick enables submit but focus does NOT flush to it」，形态是
  `waitFor` 超时（`checkRealTimersCallback`），本地 26/26 在 2 秒内全绿。当次 push 的改动
  （沙箱审计批）**零文件**触及 clarify / centralized 链路，该测试文件最后一次改动来自
  RFC-250 `5a1f6993`。按 `CLAUDE.md`「flaky 不能掩盖红 case」登记而非当噪音略过——需要它的
  owner 判定是真的焦点时序缺陷还是 runner 抖动；若属后者，应把断言从 `waitFor` 布尔改成
  等待具体可观测状态（`findByRole` / disabled 属性），而不是加超时。
- **CI 提速**：macOS `check`(870s) 是瓶颈且 gate 一切；backend 738 文件串行（`--parallel` 死锁全套，daemon flock）；安全赢 = 跨 runner 分片 + lint/typecheck 移出 macOS。
- **前端 i18n**：~134 硬编码串已抽 bundle；deferred = 4 RFC-087 结构项 + 4 基建缺口。
- ✅ **node_run id 单调性是全仓 freshest-run 前提：RFC-374 已解决**：`node_run_seq_allocations` 的 identity 分配与 node-run 插入同事务；freshness、supersession、谱系及导航读者使用 shared `seq` 优先比较器，启动恢复先追平存量 NULL 行。结构门 `rfc374-node-run-order-guard` 锁住遗漏站点及具名例外。**S1b 仍待完成**：移除旧二进制 / 种子行兼容所需的 id fallback，并统一其余 `startedAt` 优先的前端状态 / 抽屉选择器；RFC-374 没有改变这些时间优先选择器。
- ✅ **已修（RFC-243 D12，2026-08-12 对账销账）：retryNode cascade 不取消下游 call 行的存活子任务**——现行 `services/task.ts:3531-3541` 把 `affectedChildTaskIds` 定义为 target+全部 downstream 节点行的 `childTaskId`（注释明言 deliberately wider），`:3583-3622` CAS 胜出后逐个 `cancelTask(…, { cascadeFromParent: true })`、取消失败以 `retry-child-cancel-failed` 关回 failed 并中止 retry，即当年登记的正解。测试见 `tests/retry-cascade-kind-matrix.test.ts` / `tests/rfc243-call-workflow.test.ts`。（原登记行号 2982-3093 已漂移至 `resumeKick` 内部。）
- **Demo 资产（非仓库代码）**：daemon DB 里有 2026-07-20 建的 11 个 agent + 5 个工作组（三模式全覆盖）；勿误删/重复建。
- **结构化 diff 用字符串前缀承载 repo 身份（RFC-248 设计门 2026-08-02 发现，已定为 deferred）**：`services/structuralDiff/assemble.ts:147` 的 `prefixPath` 把 repo 身份拼进 filePath / symbol id / edge 端点 / impact refs / classEdge / card id / hunkAnchor 七类字段，前端 `lib/changeReview.ts:168-180` 反过来靠路径字符串相等 join 文本 diff 与结构化 diff。RFC-248 只做了最小修复（根成员前缀为空，让两侧逐字符相等），**没有**采纳「给结构化实体加独立 `repoKey` 字段、彻底不用字符串前缀」的正解——那是跨 RFC-089/239/240/241 的承重结构大重构。当前之所以安全，靠的是一条**构造性不变量**：容器仓不可能产出落在某个挂载点前缀下的路径（启动期 `git worktree add` 到已存在非空目录会 fatal ⇒ `repo-group-mount-occupied`，之后又被 `.gitignore` 预置 commit 排除）。若未来放宽挂载点占用校验、或引入允许路径重映射的挂载语义（如 RFC-248 否决过的 symlink 方案），这条不变量即失效，届时必须先做 `repoKey` 字段化。

- **`dynamic-workflow-preview` 的 **darwin** 视觉基线漂移（RFC-248 实现期实测发现，非本 RFC 引入）**：本地 `bun run test:visual` 跑 `RFC-199 deterministic dynamic-workflow preview (light)` 稳定差 **8652 px（ratio 0.01 > 阈值 0.002）**。已用「pin 到 RFC-248 之前的父提交 `ad5d2963` 的分离 worktree + 独立 `bun install` + 独立 `build:binary --include-e2e`」实测过：**改动前后像素差完全相同**，且同一份代码在 **CI ubuntu 的全量视觉跑里 26 passed / 只有 `/repos` 一条红**（`/repos` 那条是 RFC-248 新增分段控件的预期变更，已刷两平台基线）。所以这条是 **darwin 基线自身的漂移**，最后一次刷新它的是 `48eb3df7`（他人的移动端导航改动），推测在字体栈 / OS 版本不同的机器上生成。**未扫进 RFC-248 的 commit**——它不是本 RFC 的改动，按多人协作原则不替他人刷基线。谁下次动这个场景时顺手在自己机器上刷一次 darwin 基线即可；在那之前本地跑全量 `test:visual` 会看到这一条红，**不是回归**。
  - 顺带记一个刷基线的真坑：`bun run build:binary` **不产** e2e 二进制，必须 `-- --include-e2e`（e2e harness 用的是 `dist/agent-workflow-e2e-*`，不是 `dist/agent-workflow-macos-arm64`）。不加这个 flag 就是拿**旧** e2e 二进制刷图——测试会「通过」，但刷出来的基线是旧页面（本次实测踩到：删掉 png 重生成后与旧图**字节完全相同**，才发现渲染的根本不是新代码）。

- **插件与 containment 的关系从未被设计过（RFC-251 Codex 实现门 2026-08-03，P0+P1 各一条，未修）**：RFC-251 按产品决定恢复了 OpenCode 插件支持，Codex 实现门随即指出两条互为表里的问题，**均已核实属实、均未在该 RFC 内修**。
  - **(P0) 插件代码不受任何 containment 约束**：插件由 OpenCode 在 **server 进程内** `import` 并拿到 `Bun.$`；而 server 在 macOS 明确不过 Seatbelt（`services/sandbox/index.ts:117`）、Linux 侧亦未隔离网络（`services/sandbox/policy.ts:184`）。shell / local-MCP 的 no-network child wrapper 完全不介入 ⇒ 恶意或被攻陷的插件可读工作区、起进程、联网外传，`sandboxMode=enforce` 也拦不住。这不是 RFC-251 引入的缺陷，而是「支持插件」这一产品决定的固有代价（插件按定义就是宿主进程内执行的代码，RFC-224 当年禁它的理由之一正是这个）。用户在知情下要求恢复该功能，故未擅自加回限制。
  - ✅ **(P1，已修复 2026-08-03) 反过来，Linux + `enforce` 下插件根本加载不了**：插件装在 `appHome/plugins`，而 `policy.ts` 对整个 `appHome` 打 `--tmpfs` 后只显式 bind 回 `repos`；`allowSubtrees` 是 RFC-205 impl-gate P0-3 刻意的「deny 全部 appHome、只放行本次运行所需」白名单，插件目录不在其中 ⇒ `file://<cachedPath>` 在 server 内不存在，动态 import 得 `ENOENT`。**即插件功能目前在 Linux 上等于没交付。\*\***已实证，非推断**：`computeSandboxPolicy`/`renderBwrapArgs` 是纯函数，Linux 的 bwrap argv 可在任意平台确定性重建；按 argv 顺序还原挂载后，插件路径的最深挂载仍是那层 tmpfs（`visible=false`），而 `repos`/`runDir` 为 `visible=true` 作对照。**修法**：新增 `SandboxPolicyInput.readOnlyAllowSubtrees`——位于被 deny 子树内、不与任何 RW allow 重叠的**只读**放行（两条约束 fail-closed 校验）；bwrap 在 appHome tmpfs 之后追加 `--ro-bind`，Seatbelt 只补 `(allow file-read* …)` 不发 write allow；`verifiedPlan` 只放行**被选中插件\*\*各自的私有根 `plugins/<id>`（最小权限）。真容器复验：`read: OK` / `write: Read-only file system` / repos·runDir 仍可写 / 宿主文件未被篡改。回归锁 `packages/backend/tests/rfc251-linux-plugin-visibility.test.ts`。
  - **为什么合并处理**：修 (P1) 要动 bwrap 的 RW/RO 叠加次序（`readOnlySubtrees` 必须是某个 `allowSubtrees` 的**严格后代**）与 Seatbelt 侧 deny-list 语义，正是 (P0) 所指的那条边界。正解是一次独立设计：插件目录该 RO bind 还是 RW、插件是否应移进 child 边界、以及在 (P0) 无法根除时产品上如何呈现「装插件 = 放弃该层隔离」。**在此之前，Linux 部署上的插件选择应视为不可用。**
  - **⚠️ 与 [RFC-252](../design/RFC-252-agent-containment-hardening-and-egress/proposal.md) 的交叉影响（两个 RFC 同日并发落地，务必一起看）**：RFC-252 的审计实证结论之一是「verified OpenCode 业务 agent **没有** read/edit/write/webfetch 等**进程内**工具」，据此把唯一可直接利用的完整逃逸链收敛到 `bash → gitCommonDirs → git hook → daemon 侧 runGit`。**该结论成立的前提是插件被 RFC-224 禁用**——而 RFC-251 已把插件恢复。插件由 OpenCode 在同一 server 进程内 `import` 且被授予 `Bun.$`，等于在 agent permission 层**之下**多了一个进程内 shell，完全绕过「工具被 deny 即被摘出模型工具列表」这条机制。RFC-252 的 proposal / design 目前**零处**提到插件（已确认），故其威胁模型需要显式纳入「已安装且被选中的插件」这一主体，否则加固后的结论会偏乐观。
- ✅ **（已修复 2026-08-03）多代理的 skill 面是打折的（RFC-251 Codex 实现门 2026-08-03，P1，未修）**：`services/scheduler.ts` 已正确合并 `dependsOn` 闭包的 skills，但 `runtime/opencode/verifiedPlan.ts` 只把冻结的 `SKILL.md` 追加进 **root** persona，闭包成员拿到的是原始 `dep.bodyMd`，而 `skill` 工具本身在受控 permission 里是 deny ⇒ `auditor` 依赖的审计 skill，root 看得到、真正执行审计的 `auditor` 看不到。**已修（2026-08-03）**：密封时按 `skillId` 给冻结块建索引，成员 prompt 追加**它自己声明的** managed skill 冻结块；**只增不减**——root 仍收整个并集（收窄它会改变现有行为，属独立产品决策）。成员声明了并集里没有的 skill ⇒ `execution-identity-skill-mismatch` fail-closed，不静默给无 skill 的 prompt。**没有扩大密封面**（`ctx.skills` 集合未变，只是把已密封的块按归属分发），故原先「需独立设计」的顾虑不适用。回归锁见 `rfc224-verified-plan.test.ts` 的「closure members receive their own frozen skills」。

## RFC-252 残留与旁证（2026-08-03）

- ⏳ **`commit` 子命令豁免 hooksPath 压制**（RFC-252 G1，用户 2026-08-03 拍板的功能优先取舍）：
  daemon 侧自动 commit&push 仍会以 daemon 身份、在沙箱外执行仓库的 `pre-commit` /
  `commit-msg` / `post-commit`。豁免的理由是本仓**有意**依赖该交互——
  `rfc210-publish-failure-hard-fails.test.ts` 用「钩子拒绝自动提交」当触发源锁「发布失败必须
  硬失败，否则 agent 工作的唯一副本会被删」，注释称之为 _an everyday setup_；
  `rfc165-scratch-space.test.ts` S4b 同理。**这是本模块唯一留下的口子，且可达**（agent 写
  `.git/hooks/pre-commit`，等一次自动 commit&push）。根治办法是把自动提交挪进沙箱内执行
  （钩子照跑但在边界内），属独立切片。其余子命令（含 `worktree add` 的 `post-checkout`）
  已压制。

- ⏳ **git 通配名族配置未覆盖**（RFC-252 G1 显式非目标）：`filter.<n>.clean/smudge/process`、
  `diff.<n>.textconv`、local 作用域的 `credential.helper` 都能让 daemon 侧 git 执行外部命令，
  但它们是**通配名**，命令行 `-c` 压不住。无差别关闭会打断用户全局 git-lfs 与凭据助手
  （真实功能损害），正确形态是「先枚举 local/worktree 作用域条目再逐名覆盖，system/global 不动」，
  属独立切片。已覆盖的固定名键见 `util/gitHardening.ts`。
- ⏳ **非 agent 触发的 daemon 侧无沙箱执行面**（RFC-252 设计门 P0-1，已从「恶意 agent」
  威胁模型中剥离、单独登记）：runtime `--version`/models 枚举（`util/opencode.ts`、
  `util/opencode-models.ts`）、local MCP probe（`services/mcpProbe.ts`）、插件安装
  （`services/pluginInstaller.ts`）都在 coordinator 之外以 daemon 身份裸执行。它们需要人经 API
  触发，agent 无法直接驱动，故不属于 RFC-252 的目标；但确实是 daemon 身份的执行面。
- ⏳ **RFC-280 射程外的子进程缺少统一生命周期治理**（2026-08-11 RFC-282 调研发现；
  与上一条「daemon 侧无沙箱执行面」**是同一批代码的不同关注点** —— 那条看的是安全身份，
  这条看的是**进程回收**）。RFC-280 把五条 **agent** spawn 链路全部收敛到
  `services/execution/managedProcess.ts:245`（全仓唯一 agent `Bun.spawn`，带 TERM→KILL
  升级 / group kill / reap deadline / bounded drain），但**工具类子进程不在其射程内**，
  各自手抄了一份骨架，且几乎每份都比 managedProcess 弱：
  - `services/mcpProbe.ts:516` —— local MCP stdio server 由 `@modelcontextprotocol/sdk`
    的 `StdioClientTransport` 内部 `node:child_process` 拉起，daemon 侧只有
    `transport.close()` 与一个 handshake timeout race：**无 TERM→KILL 升级、无 group
    kill、无 reap deadline** ⇒ 一个 fork 出孙进程的 MCP server 在探测超时后没有任何
    兜底回收。这是本批里最值得先处理的一条（探测由用户在设置页反复触发）。
  - `services/structuralDiff/deep/runner.ts:36-54` —— SCIP indexer 真执行：自建
    `SpawnFn` + `setTimeout` + `proc.kill()`，**非 detached、只杀直接子进程**，而
    indexer 是长跑的重型构建工具，孙进程必漏。与 managedProcess 语义差距最大的一处。
  - ✅ ~~`services/pluginInstaller.ts:791-797` —— npm 安装：`node:child_process.spawn` +
    手写 chunk 累积 + `setTimeout` → `child.kill('SIGKILL')`，非 detached、无 group kill。~~
    **已收编**（RFC-284 T16）：`pluginInstaller.ts:780` 的 `runCommand` 现在直接调
    `runManagedProcess`，全仓已无手写 `node:child_process.spawn` 的 npm 安装路径。
  - ✅ ~~`services/scriptRun.ts:270-287` —— 解释器 `--version` 探针：自建 deadline +
    `proc.kill(9)`，非 detached。~~ **已收编**：`scriptRun.ts:276` 改调
    `spawnVersionProbe`（`util/process.ts:435`）。
  - ✅ ~~**三份几乎逐字相同的 `--version` 探针骨架**：`util/opencode.ts:77`、
    `services/runtime/claudeCode/probe.ts:53`、`util/opencode-models.ts:137`。~~
    **已合并**（RFC-284 T8）为单一 `util/process.ts:435 spawnVersionProbe`，
    三处调用点分别在 `services/runtime/opencode/util.ts:70`、
    `services/runtime/claudeCode/probe.ts:58`、`services/scriptRun.ts:276`。
  - **git 两处**：`util/git.ts:180-186` 与 `services/gitRepoCache.ts:126-133` 两份独立的
    timer→`process.kill(-pid,'SIGKILL')`，`gitRepoCache.ts:95-96` 的注释自己声明「这两处
    不得漂移」—— 靠注释维持而非靠代码。
    **不是 RFC-282 的目标**（该 RFC proposal §3 已显式列为非目标并指向本条）：它们不是
    agent 链路，收编需要各自评估语义（探针要的是「快速失败」而非「完整取证」，与 agent
    域不同）。建议的切法：先只把 `mcpProbe` 与 SCIP indexer 这两条**会产生孙进程**的收编
    到 `runManagedProcess`，三份 `--version` 探针合并为一个共享 helper，git 两处维持现状
    但把「不得漂移」从注释升级为源码锁。

  > ⚠️ **2026-08-24 对账（RFC-317 T66 / findings EK-09）**：本族此前**两个方向都过期**。
  > 上面三条打 ✅ 的是「已修但仍列为待办」——一份待办清单里挂着已经完成的条目，会让
  > 下一个人重复做一遍、或者反过来认为整族都还没动。反方向是**新长出来的没进清单**：
  > `modules/development-automation/infrastructure/verificationRunner.ts:143` 与
  > `modules/integration/infrastructure/developmentAdapterRunner.ts:360` 都是审计之后
  > 才出现的工具类 spawn。**这两条今天已经不弱了**（各自 `detached: true` +
  > `killProcessTree` TERM→宽限→KILL，见 verificationRunner.ts:157-165 /
  > developmentAdapterRunner.ts:370-387），所以不必补进待办——但它们说明一件事：
  > **这份清单没有任何机制会在新 spawn 点出现时提醒你**，它只在有人手工普查时才更新。
  > 尚未收编、仍值得处理的是原文列的头两条（`mcpProbe` 与 SCIP indexer 的孙进程回收）
  > 加上 `modules/development-automation/infrastructure/gitBaselineReader.ts:95`
  > （二进制字节直连，已在 rfc284 spawn allowlist 内）。
  > 结构性的解法是原文最后一句提到的「源码锁」——把 spawn 点清单变成棘轮，
  > 而不是靠下一次审计再来对一次账。

- ❗ **`docs/audit-backlog.md` 上文关于 `--ignore-scripts` 的记载与源码不符**（2026-08-03 实测）：
  `services/pluginInstaller.ts:222` 的实际 argv 是
  `npm install --prefix <dir> --no-audit --no-fund --silent <spec>`，**全仓 grep `ignore-scripts` 零命中**，
  且 `runCommand`（`:594-603`）用 `env: process.env` 且不经任何 containment ⇒ 被安装包的生命周期
  脚本会以 daemon 身份执行。上文「RFC-247 已加 `--ignore-scripts` 堵掉这条最直接的 RCE」是错误记载，
  按此判断风险已消除会误导后来人。
- ❗ **RFC-251 的 containment 空洞**（2026-08-03 RFC-252 设计门复核期间发现，属 RFC-251 在飞代码）：
  `driver.businessContainmentProfile`（`runtime/types.ts:643-645`）的入参只有
  `'agent' | 'mcps' | 'runtimeCmd'`，**看不见 `dependsOn` 闭包**。若 root `permission.bash = 'deny'`
  而闭包成员 `bash: 'allow'`，profile 落 `runner-filesystem-v1` ⇒ `childBoundary:'none'` ⇒
  netless wrapper 以 `providerId:'none'` 渲染（`sealedSubprocess.ts:1187-1193`）⇒ **模型可控的 shell
  完全拿不到 netless 边界**（无网变有网、私有 HOME 变弱外层）。RFC-252 的 G4 会把 profile 判定提升为
  closure 级并顺带修掉它；若 RFC-251 先上库，这条就变成存量问题。

## RFC-224 能力回退审计未决项（2026-08-04）

裁决全文：`design/RFC-224-opencode-execution-identity/capability-regression-audit-2026-08-04.md`。
以下 4 条为「受控恢复候选」，按需求触发立项，每条须独立 RFC 且受 `CLAUDE.md` RFC workflow
第 7 条（能力影响清单）约束：

- ⏳ **(P2) OAuth / 订阅凭据受控恢复**：strict 契约现拒一切 `type:'oauth'`（openai ChatGPT
  Plus/Pro、github-copilot、opencode Console、xai 等有完整流；anthropic 流在当前 opencode
  源码未找到——见审计 §3 存疑）。恢复形态 = refresh token 写回密封 store + 内置 auth 插件
  受控加载（现被 `OPENCODE_DISABLE_DEFAULT_PLUGINS` 一刀切）。
- ⏳ **(P2) api+`metadata` 凭据条目受控放行**：provider 插件 callback 会写 `metadata`
  （opencode `provider/auth.ts:203-209`），strictApiEntry 多一键即拒。最小修 = 已知形状校验
  且不透传（或逐 provider 白名单）。
- ⏳ **(P2) 云凭据链 provider（bedrock / vertex / azure / gitlab / cloudflare）**：
  `SAFE_FORWARD_ENV` 15 键白名单 + HOME 重定向使 `AWS_*`、ADC、`AZURE_RESOURCE_NAME` 等
  全部不可达。恢复 = 受控 env 透传白名单 + 逐 provider 行为资格。
- ⏳ **(P3) wellknown 凭据**：并入 OAuth RFC。

## 凭据 at-rest 收口（2026-08-04）

RFC-255（已撤销）曾把自定义 provider 的 apiKey 做成 secretBox 密封；该面随实现一并移除，
但它顺带留下的 `config.json` 0600 收紧保留了下来。**剩下的明文面**：

- ⏳ **(P2) `mcps.config.headers` 迁移 secretBox**：remote MCP 的 `Authorization` 仍明文入库。
  （2026-08-12 对账：**出 argv 半边已由 RFC-280 §7.1 关闭**——claude 三条路径改写 0600 文件传路径，
  见上文 RFC-242 残留项 ✅；本条只剩 at-rest 半边。）迁移需带存量行的读时兼容（明文 ⇒ 密封的一次性 backfill）。

## verified 存储的 TOCTOU 身份栅栏无行为覆盖（RFC-254 T0a/T0b 实测，2026-08-04）

> ⚠️ **2026-08-12 对账注记：verified 存储体系已随 RFC-276 删除**（`util/fileTrust.ts` 消费方 storeHygiene/sourceGuard 均不复存在），本节登记的缺口已失去载体，仅存历史价值。

把散在各处的 `dev`/`ino` 相等判断收拢进 `util/fileTrust.ts` 时，对**每一处**做了变异实证
（把身份检查改成恒真），结果 **`storeHygiene` 与 `sourceGuard` 都没有任何测试变红**。
也就是说：这些「打开后必须还是同一个对象」的栅栏，此前既没有逻辑覆盖也没有接线覆盖，
它们在代码里看着承重，实际是活是死无人知晓。

**已经补上的那半**：

- 判定逻辑本身现由 `rfc254-file-trust.test.ts` 覆盖（18 例，含 win32 fail-closed 与
  bigint stat 两种表示）；
- 「调用方确实接了原语」由 `rfc254-platform-surface-guard.test.ts` 的
  `posix-file-identity` 规则锁住（把私有比较写回去 ⇒ 守卫变红，已变异实证）。

- ⏳ **(P2) 仍缺行为覆盖：栅栏是否真的拒绝被掉包的文件**。需要在 `lstat` 与 `open` 之间
  真实替换目标（rename 一个不同 inode 的同名文件），断言各调用方返回
  `execution-identity-source-changed` / `store-unsafe`。当前实现直接用 `node:fs`，
  没有可注入的 seam，故要么加注入点、要么用真实临时目录做时序编排。
  **注意**：这是**既有**缺口而非 RFC-254 引入——迁移只是把它照了出来。

## Windows ARM64 无 Job Object（RFC-254 真机实测，2026-08-04）

Windows **ARM64** 的 Bun 发行构建禁用了 TinyCC，`bun:ffi dlopen()` 直接抛
`not available in this build`（Windows 11 build 26200 + Bun 1.3.14 实测，
见 `design/RFC-254-windows-native-execution/acceptance-real-machine-2026-08-04.md`）。

后果：该平台上 `util/windowsJobObject.ts` 整体不可用 ⇒ 杀树回退 `taskkill /T /F`
（枚举式，有竞态窗口），而按 RFC-254 设计门 P0-D，taskkill-only 的清理**不得**
被当作 runtime store 可回收的证据 —— `isProcessTreeAlive` 因此返回 `null`
（「无法判定」）而非 `false`，调用方必须把「判不了」当成「不安全」。

- ⏳ **(P2) 若要把发行目标扩到 windows-arm64，必须先解决这一条**。当前发行目标是
  x64（D6），而 x64 的 Bun 构建带 dlopen，所以发行产物保有强保证。可选路径：
  等上游为 ARM64 启用 TinyCC、或改用不依赖 FFI 的机制（例如把 Job Object 的
  创建挪进一个随产物分发的小型原生 helper —— 但那与「单一自包含可执行文件」
  的分发形态冲突，需要产品决策）。

## Windows 平台的四条未决项（RFC-254 T36 登记，2026-08-04）

RFC-254 交付的是「Windows 上跑得起来且如实呈现」，下面四条是它**明确没做**的，
逐条写清代价与触发条件，避免被后来人当成已解决。

- ⏳ **(P1) 没有 containment provider**。Linux 有 bwrap、macOS 有 Seatbelt，Windows
  一个都没有：`enforce` 档直接拒绝启动、`warn` 档原子降级到无边界并出告警、`off`
  档不做合格判定。RFC-205/227/233 的 provider 合同是按**能力**而非 OS 名写的，所以
  未来的 Job Object / AppContainer provider 可以直接接进去，不需要动核心准入。
  **触发条件**：任何要在 Windows 上以 `enforce` 运行的部署。属独立 RFC 的体量。
- ⏳ **(P2) 凭据 at-rest 在 Windows 上没有平台密钥保护**。macOS/Linux 侧的收口见
  上文「凭据 at-rest 收口」；Windows 的对应物是 **DPAPI**（`CryptProtectData`，
  按用户或按机器），目前未接入 ⇒ Windows 上的静态凭据保护等同于文件权限。
  与上面 ARM64 那条同一个技术前提：DPAPI 也要走 `bun:ffi`。
- ⏳ **(P3) npm 的 `.cmd` 垫片不自动解包**。RFC-254 D17 的结论是**绝不**经由
  `.cmd` 启动子进程——cmd.exe 会对 argv 重新分词，把精心构造的命令行改掉。因此
  本地 MCP 一律 wrapperless 物化。代价是：如果操作者配了一个只以 `.cmd` 形式存在
  的 MCP 命令（npm 全局包的常见形态），平台会拒绝而不是替他解开垫片指向真正的
  `node <script>`。自动解包是可做的（读 `.cmd` 找到目标脚本），但要先想清楚
  「解析别人的批处理文件」这件事本身的信任边界。
- ⏳ **(P3) win32 系统代理的孤儿缝**。POSIX 侧靠进程组回收；Windows 侧靠 Job
  Object，而 Job Object 在 ARM64 上不可用（见上一条）。这两者都覆盖不到的路径是
  **daemon 自身被 SIGKILL 后**留下的系统代理子进程——POSIX 上同样存在，但
  Windows 上没有 `/proc` 可供下一次启动时做可靠的孤儿识别。需要一个平台无关的
  「上次运行留下的 pid + 启动时间」记账，而不是靠内核设施。

## `focus-ring-clip` 从 4 个涨到 108 个（`01d3e541` 引入，2026-08-04）

`e2e/focus-ring-clip.spec.ts:941` 目前是 main 上 `Playwright e2e (shard 1/4)` 变红
的原因。**这条测试本来就不是绿的**（长期有 4 个被裁剪的 focus ring），但
`01d3e541 fix(frontend): keep task list scrolling local` 把它推到了 108。

逐点实测（每格都是独立 detached worktree + 完整 `build:binary:e2e` 后跑该 spec）：

| 提交                             | clipped focus ring |
| -------------------------------- | ------------------ |
| `01d3e541~1`                     | **4**              |
| `01d3e541`                       | **108**            |
| `6e9e1450`（其后第一个我方提交） | 108                |
| 当前 main                        | 104                |

`01d3e541..6e9e1450` 之间**没有任何**前端提交，所以区间归因是唯一的。之后的画布
改动把它从 108 微降到 104，量级未变。

- ⏳ **(P1) 归 `01d3e541` 的作者处理**。RFC-254 这一路只动了 e2e harness / stub /
  `e2e/command.ts`，与 focus ring 的裁剪无因果关系（上表 `01d3e541~1` 已排除）。
  未单方面修改：该文件所在的画布 / 样式面此刻正被并发 session 持续改动
  （`75fc8cdd`、`dc9930e9`），在其上改动会造成真实冲突。
- 复现：`bunx playwright test e2e/focus-ring-clip.spec.ts`，失败信息直接列出每个
  被裁剪元素的选择器与祖先 overflow 链。

## `rfc250-workflow-camera` 三条用例（并发画布改动引入，2026-08-04；2026-08-05 补根因）

**根因已查清，但修法需要画布作者的设计意图**：该 spec 断言在 `topology` 缩放档下
节点标题**不可见**。查证结果——

- `data-zoom-band='topology'` 属性本身是对的（那条断言通过）；
- 但 `styles.css` 里**从来没有**过「topology 档隐藏 `.canvas-node__title`」的规则
  （`git log -S` 全历史为空），画布组件里也没有按 band 的条件渲染；
- 所以这条断言依赖的是**几何效应**：缩到那么小的时候标题的包围盒塌成 0×0，
  Playwright 因而判定「不可见」。

也就是说，画布改动里有什么让标题在该缩放下**仍然可测量**（例如某个 min 尺寸、或
把 inverse-zoom 的 marker scale 施加到了文字上）。要恢复是让它继续塌陷、还是补一条
显式的 LOD 规则（更稳但改变了现有实现路径），是**设计选择**——不该由旁人猜。

**已修（2026-08-05）**：把「topology 档不显示标签」从**隐式的几何塌陷**改成**显式的
LOD 规则**（`data-zoom-band='topology'` 下 `.canvas-node__title { visibility: hidden }`）。
这不是发明行为——缩放档的定义本就是「只看形状、不看标签」，此前只是恰好靠算术成立；
任何让文字保持可测量的改动都会静默把标签放回来，而唯一注意到的只有这条 spec。三条
用例全绿，前端 5957 条与 workflow-editor / 视觉套件均未受影响。

## （原条目）

`e2e/rfc250-workflow-camera.spec.ts:823` 在 `6e9e1450` 上**通过**、在当前 main 上
失败，区间内只有画布 / 样式面的并发改动（`75fc8cdd fix(frontend): improve workflow
wrapper drag feedback` 一线）。同上，未单方面修改。

## `.session-role-badge` 的对比度不达 WCAG AA（RFC-027 起既有，2026-08-04 实测）

`.session-role-badge__label` 是 11px **粗体白字**压在角色色上，assistant 那档是
`#16a34a` ⇒ 对比度 **3.29:1**，AA 要求 4.5:1（axe `color-contrast`，
`e2e/intent-builder.spec.ts:193` 的 a11y 扫描实报）。徽章色自 `86e4a1b6`
（RFC-027）起就是这样，与任何近期改动无关。

**为什么现在才被看见**：这条断言扫的是「那一刻页面上有什么」，而徽章由
`ConversationFlow.tsx` 随会话转录渲染 ⇒ 扫描时转录渲染到哪一步决定了徽章在不在。
同一个提交（`190d9111`）**在 CI 上通过、在本机必现失败**，就是这个差异。因此它
既不是 flaky（本机隔离下稳定复现），也不是回归——是一条**间歇性可见的既有缺陷**。

- ⏳ **(P2) 一行修复已实测可行**：`--rfc027-accent: #16a34a` → `#15803d`（白字
  对比度 5.01:1），改后 `intent-builder.spec.ts` 四条全过（本机实测）。其余四档
  （`--user #2563eb` / `--tool #ea580c` / `--subagent #9333ea` /
  `--reasoning #64748b`）未逐一测算，应一并核对——**11px 粗体白字**这个组合对
  几乎所有中等明度色都不达标。
- 未代改的原因：徽章配色是有归属的视觉设计 token，且 `styles.css` 正被并发
  session 编辑；本轮（RFC-254 Windows）不应顺手改产品配色。

## Job Object 实现了但**没有接线**（RFC-254 实现门发现，2026-08-04）

`util/windowsJobObject.ts` 与 `util/process.ts` 的 `adoptSpawnedProcessTree` /
`isProcessTreeAlive` / `releaseProcessTreeOwnership` 已实现且经真机与 x64 CI 验证
（FFI 声明、结构偏移、标志常量全部正确），但**没有任何生产代码调用它们**——
`rg adoptSpawnedProcessTree packages e2e scripts` 除定义外只命中它自己的测试。

因此在真实 Windows daemon 上：`ownedTrees` 恒空 ⇒ `killProcessTree` 恒走
`taskkill /T /F`（枚举式，有竞态窗口）⇒ `isProcessTreeAlive` 恒返回 `null`。

**这个状态是安全的，但只是降级安全**：`null` 表示「判不了」，而设计门 P0-D 要求
调用方把「判不了」当「不可回收」，所以**数据损坏的防护在**；缺的是**强保证**
（真正拿到 Job Object 的权威存活计数）。文件头原本在断言强保证已生效，已订正。

- ⏳ **(P1) 接线**：在 win32 的 spawn 路径上 `adoptSpawnedProcessTree(child.pid)`，
  收尾时 `releaseProcessTreeOwnership(pid)`。候选点：`services/runner.ts` 的
  opencode 子进程、`execution/containedSpawn.ts` 的脚本节点、
  `runtime/opencode/verifiedLauncher.ts`。这些都是 RFC-224/227 的受控执行面，
  改动需自带回归测试与变异实证，属独立一轮切片而非顺手补。
- 注意接线后 `isProcessTreeAlive` 才会开始返回 `true`/`false`，届时所有把
  `null` 当「不安全」的调用方逻辑要重新过一遍——**语义变了**（从「永远判不了」
  变成「大多数时候能判」），沉默的分支会第一次被执行到。

## Windows e2e 腿的两条排除（RFC-254 T31，2026-08-05）

`ci.yml` 的 windows e2e 腿跳过**恰好两条**测试，两条都**在 POSIX 上同样红**、都不是
本 RFC 引入的：

- `focus rings are not clipped anywhere` —— 见上文「`focus-ring-clip` 从 4 个涨到
  108 个」，归 `01d3e541`；
- **整个 `rfc250-workflow-camera.spec.ts`（3 条）** —— 见上文
  `rfc250-workflow-camera` 条目，归并发的画布改动。**按文件排除而非按标题**：三条同源，只排掉第一条会把第二条顶上来变成新的失败（POSIX 上实测：排掉 `:823` 后 `:831` 就红）——那不是修，是把问题往后挪一格。

**为什么排除而不是让腿红着**：这是一条**新接的**门禁。红着上线的门禁没人看，一周后
就成了背景噪音；而这两条的所有者、根因、复现方式都已经查清并登记在案，不该由一条
新腿替它们背锅。

**排除按测试标题匹配、不按文件名**：Playwright 的 grep 也匹配文件路径，按文件名会
连带砍掉那两个文件里另外 8 条**在 Windows 上通过**的测试（实测 270 → 260 而不是
268）。

- ⏳ **(P2) 这两条一旦转绿就立刻删掉排除**。
  `packages/backend/tests/rfc254-windows-e2e-exclusions.test.ts` 双向盯着它：标题被
  改名（排除失效、腿会为一个自称已处理的原因变红）或清单变长（用减法维持绿）都会红，
  且要求每条都登记在本文件里。

## Windows 真机勘测发现的两处生产缺陷（RFC-254 T32，2026-08-05）

在 Windows 11 真机上跑后端全量时暴露的、**与测试写法无关的生产代码缺陷**。两条都不是
Windows 专属写法问题，而是既有实现对「非 POSIX 路径 / 非 POSIX 可执行文件」的假设。

### ① 仓库缓存目录名把整条源路径编进去 → `git clone` 直接失败（已修）

`packages/shared/src/git-url.ts` 的 `lastPathSegment` 只按 `/` 切最后一段。Windows 的
`file://C:\Users\…\remote-01KZ.git` 用 `\` 分隔，于是**整条路径成了「最后一段」**；
紧接着每个不安全字符被换成 `-`，缓存目录名变成

```
70dbb423-C--Users-…-Temp-aw-cached-repos-…-remote-01KZ….partial-01KZ…
```

git 随即以 `fatal: '$GIT_DIR' too big` 拒绝克隆。**注意这不是 `core.longpaths` 能解的
那个限制**——它是 git 自己的 GIT_DIR 缓冲上限，不是 Win32 的 MAX_PATH 检查，所以
RFC-254 已经加的 `-c core.longpaths=true` 对它无效。

修复只动 **slug**（目录名的可读部分），**不动 `canonicalForHash`**：hash 是存量
`cached_repos` 行的稳定键，重新推导会静默把每个已缓存仓库重键。同时给 slug 加了 64
字符上限——分隔符只是已知的一种越界途径，而这一段本来就没有任何上游保证其长度。
回归测试见 `packages/shared/tests/git-url.test.ts`（含一条专门盯住「hash 不得随之移动」）。

### ② 插件安装在 Windows 上整体不可用 —— `spawn('npm')` 撞 `.cmd` 垫片（未修，需独立改动）

`packages/backend/src/services/pluginInstaller.ts:599` 的 `runCommand` 直接
`spawn(bin, args)`，`bin` 取值 `'npm'`（`:141` 探活、`:221` 实际安装）。Windows 上 npm
是 `npm.cmd`，`child_process.spawn` 不经 shell 无法执行批处理垫片，报

```
EFTYPE: inappropriate file type or format, uv_spawn
```

即**插件安装/探活在 Windows 上没有一条能走通**。

- ⏳ **(P1) 修的时候不要用 `shell: true`**。那会让 cmd.exe 重新切词整条命令行，正是
  D17 记录的危险面（插件名 / 版本号里的元字符会被解释）。可行方向是绕过垫片直接执行其
  JS 入口（`node <npm-cli.js>`），或用一个显式的垫片解析层——两者都需要自己的测试。
- 现状**没有测试会发现它**：后端矩阵还没接 Windows（T31 后端侧未完成），POSIX 上这条
  路径完全正常。修好前不得声称 Windows 支持插件安装。

## `prose-code-mermaid-theme` 的 flake 修在了错的一层（2026-08-05 观测）

`packages/frontend/tests/prose-code-mermaid-theme.test.tsx:75`
（`toggling <html data-theme> dark→light re-invokes MermaidBlock.render`）在**全量前端
套件**下三次跑挂了两次，单独跑该文件 3/3 通过、耗时 33ms。报错是

```
Error: Test timed out in 5000ms.
```

**注意这不是断言失败，也不是 `waitFor` 超时**。`f37ef44d` 曾专门治过这条 flake，注释
写得很清楚：MutationObserver → setState → useEffect 这条链在慢 runner 上会错过 1 秒
默认预算，所以把 `waitFor` 的显式预算提到 5000ms。问题在于**外层 vitest 测试预算也是
默认的 5000ms**：内层等待永远等不满就被外层掐断，于是

- 内层那个 5000ms 实际上不可达，等于没提；
- 失败呈现为「测试超时」而不是作者想要的「renderSpy 最后一次调用不是 dark」诊断，
  下一个接手的人看不到真正有用的信息；
- 该测试里有**两个**各 5000ms 的 `waitFor`，预算算术从一开始就不自洽。

- ⏳ **(P2) 修法**：给这条 `test()` 一个大于内层等待之和的超时（vitest 的第三个参数），
  或把内层预算降到显著小于外层。**不要**只是再调大内层——那正是上次踩的坑。
- **CI 现在是绿的**，因为前端在 CI 里是分片跑的，负载形态与本地全量不同；这条只在
  全量同跑时暴露，属于「门禁看不见但真实存在」的一类。

## A 类：后端测试自写 `#!/bin/sh` 假二进制（RFC-254 T32，2026-08-05）

Windows 后端全量里剩下的最大一簇，**根因单一**：测试写一个 `#!/bin/sh` 脚本当作
「opencode 可执行文件」，再交给生产代码去 spawn。Windows 上 `uv_spawn` 拒绝它：

```
spawn opencode failed: EFTYPE: inappropriate file type or format, uv_spawn
```

**这一簇比最初估计的大**，因为它的失败会伪装成别的东西。`fusion-engine.test.ts`
两条报的是「取消后任务状态应为 canceled，实得 failed」，看起来像取消语义在 Windows
上不同——实际是 runtime spawn 失败让任务先以 `failed` 收场。**先前把它归为「取消
语义缺陷」的判断已证伪**；判据是同一条日志里紧邻的 `runtime-spawn-failed`。
已知成员：`opencode-models.test.ts`（9）、`fusion-engine.test.ts`（2），以及任何
以 `stub-opencode.sh` 形态出现的夹具。

**为什么不能机械替换**：

- 换 `.cmd`/`.bat` 没用——`uv_spawn` 同样拒绝批处理垫片（这正是插件安装那条
  D17 缺陷的机制），除非经 shell，而经 shell 会引入 argv 重新切词的危险面；
- 生产 API 收的是**单个路径字符串**（`listOpencodeModels(binary)`），所以假二进制
  必须是「一个能被直接 spawn 的文件」，不能是 `bun script.js` 这种两段式。

### 2026-08-05 进展：9/11 已修，不需要编译产物

实测推翻了「必须编译一个 stub 可执行文件」的前提：**`Bun.spawn` 能直接执行 `.cmd`**
（与 `node:child_process.spawn` 不同，后者对批处理 `EFTYPE` 拒绝）。所以后端单测的
假二进制只要按平台换形态即可，不必给单测挂构建产物。

已落地 `packages/backend/tests/fixtures/fakeBinary.ts`：按平台产出 `.cmd` / sh，
**输出走数据文件而非往脚本里转义**（两平台字节一致，且免掉批处理对 `%&<>^` 的转义
地狱）。`opencode-models.test.ts` 9 条已全绿（Windows 实测 13 pass / 1 skip / 0 fail），
其中 1 条按主语归类守起——它测的是 POSIX 进程组回收，Windows 对应的 Job Object
按 RFC-254 v1 决定未接线。

**剩 `fusion-engine.test.ts` 2 条**，卡在一个具体障碍上：该 stub 要**解析 argv**
（用 sed 从提示词里抽 nonce），批处理做不了。可行形态是薄壳 `.cmd` 转发给
`bun <script.ts> %*`，但 `%*` 过 cmd.exe 会遇到本文件上一条记录的**重新切词**问题，
而那个提示词里带引号——需要先实测 argv 完整性再决定，不该硬上。

**薄壳方案已实测排除**（2026-08-05，Windows 11 真机）。用真实形态的提示词测
`stub.cmd` → `bun impl.ts %*` 的 argv 完整性：

```
SENT: ["run","--print-logs","Please answer.\n<workflow-clarify nonce=\"abc123\">ok</workflow-clarify>","a & b","has \"quotes\" inside","100% done"]
GOT : ["run","--print-logs","Please answer."]
```

提示词在**换行处被截断**，其后连同其余全部参数一起消失（`<` `>` 会被当重定向、
`&` 当命令分隔、`%` 当变量）。所以「薄壳 `.cmd` 转发」不是可选项，不是调调引号的
问题。

- ⏳ **(P1) 剩下的路只有两条**，且第二条更可取：
  1. 给这两条测试一个**真的 `.exe`**（回到编译产物，代价是给后端单测挂构建步骤）；
  2. **换缝**——让测试注入一个假 runtime，而不是伪造一个可执行文件。fusion 的
     `h.deps` 已经是注入点，若 runtime spawn 能从那里注入，这两条测试根本不需要
     进程，也就与平台无关了。这正是 plan 里「改用别的 seam」那一项。
- **不要**为了让它们变绿而按主语归类守起：它们测的是 fusion 的取消语义，不是 POSIX
  机制，守起来会真丢 Windows 覆盖。

## Windows 上删不掉临时目录：EBUSY 不是「等一下就好」（RFC-254 T32，2026-08-05，未解）

`db.test.ts` / `cli.test.ts` / `gettask-multi-repo.test.ts` 在 Windows 上于**拆卸阶段**
失败：

```
EBUSY: resource busy or locked, rm 'C:\...\Temp\aw-db-xxxxxx'
```

失败落在 `afterAll` / `cleanup`，所以报表把它记成 `db client > (unnamed)` 这种条目，
而该 describe 的真实用例全部通过——归因极具误导性。

**已做且被证伪的两步**（记下来，免得下一个人重走）：

1. **委托给 Node 的 `rmSync({ maxRetries, retryDelay })`——无效**。本套件跑在 Bun 下，
   Bun 的 `node:fs.rmSync` **接受这两个选项但不实现重试**，调用看起来在重试，实际只
   试了一次。判据：加上后拆卸耗时纹丝不动（0.6ms）。
2. **改成显式重试循环（约 1 秒，见 `tests/fixtures/tempDir.ts`）——仍失败**。这次重试
   确实在跑（拆卸耗时 0.6ms → ~1376ms，把预算烧满了），但目录依旧删不掉。

所以句柄在 `$client.close()` 之后**存活超过一秒**。`$client` 确实存在且是 `Database`
实例（已实测 `'$client' in db === true`），close 也确实被调用。

- ⏳ **(P1) 下一步该查的是「谁还开着」，而不是「再等久一点」**：候选是 ①`cli.test.ts`
  spawn 的 CLI 子进程未退出（其 cwd / 打开的文件会锁住目录，POSIX 上完全看不见）；
  ②Bun 的 `bun:sqlite` 在 Windows 上 `close()` 后不立即释放文件（WAL 的 `-wal`/`-shm`
  尤其可疑）。用 `handle.exe` / `Get-Process` 之类直接看持有者，比继续调重试参数有用。
- **不要把重试预算再调大**当作修复——那只会把「永不释放」伪装成「很慢」。
- ✅ **`cli.test.ts` 已定位并修复（RFC-254 T31 task#11，`84604e9e`，真机确证）**：真机跑 `Get-Process bun` **拆卸后 0 个残留 bun 进程 ⇒ 候选①（子进程未退）排除**；根因是候选②的**具体形态——不是「close 后释放慢」，而是根本没 close**：`cli/migrate.ts:migrateCommand` `openDb()` 后**丢弃句柄从不 close**（注释「进程随后退出」故意不关，对 CLI 成立、对同进程复用的测试 harness 不成立）⇒ 泄漏的 bun:sqlite 连接锁住 temp dir。修 = `const db=openDb(...); db.$client.close()`。**真机实测 close 后 temp dir 干净删除（aw-cli dirs before=22 after=22）⇒ 关键修正上文「close() 后句柄存活>1s」的旧结论：close() 在 Windows 确实立即释放，之前的 EBUSY 是「压根没 close 的泄漏」而非「close 后释放慢」**。**据此 `db.test.ts`/`gettask-multi-repo` 应重查有无「未 close 的句柄」（db.test.ts afterAll 关的是 tracked 的那些，若有未 tracked 的 open 就会泄漏），而不是当「close 释放慢」**——真凶大概率也是某处 openDb/new Database 没进 close 路径。POSIX 看不见（打开的文件可 unlink），故此类泄漏只在 Windows 拆卸暴露。

### 已定位（2026-08-05）：`close()` 根本没关上

直接在 Windows 上探测，上面的候选 ② 成立：

```
files after open : t.sqlite, t.sqlite-shm, t.sqlite-wal
close() 返回      → 三个文件仍在，且全部 unlink 失败（EBUSY）
close(true) 抛    → "database is locked"
```

`close(true)` 是「报错而非推迟」的那一种，它抛 `database is locked` = SQLITE_BUSY，
说明**仍有未 finalize 的预处理语句持有连接**（drizzle 的语句缓存），连接从未真正关闭；
`-wal`/`-shm` 还在也印证了这点——干净关闭会 checkpoint 并删掉它们。**所以等待永远
没用，这不是时序问题。**

**处置**：拆卸的职责是清理卫生、不是断言。在运行时确实释放不了句柄的平台上，把
「重试耗尽后仍失败」降级为**可见告警**而非抛出——它此前把一个已经通过的测试报成
`(unnamed)` 失败，是最具误导性的一类结果。范围收窄到 win32、且只在耗尽全部重试之后；
POSIX 仍然照抛，因为在那里删不掉自己的临时目录是真问题。见
`packages/backend/tests/fixtures/tempDir.ts`。

- ⏳ **(P2) 真正的根治**是让 drizzle 释放语句缓存后再 close；目前没有公开 API 可用。
  若将来 Bun 或 drizzle 提供 finalize-all，这条降级应当撤掉。
- **生产含义**：守护进程在 Windows 上同样关不干净这个 SQLite 连接。目前靠进程退出
  兜底，热重启 / 同进程内换库的路径需要单独验。

## 视觉回归权威腿自 2026-08-04 15:25 起一直红（归属 `a5c7e94d`，非 RFC-254）

`visual-regression-nightly` 的 ubuntu 权威腿**每次 push 都红，9 条**，从
`ed1ee666`（14:52 最后一次绿）到 `e1cadebf`（15:25 首红）之间开始。

**归属与机制**：`a5c7e94d`（RFC-257 webhook UI 修订）给 `ShellNavigation.tsx` 加了
「Webhooks」侧栏导航项，但**没有重生成视觉基线**。这 9 条全是含侧栏的整页或对话框
截图，多一个导航项就整体位移：

```
repo-group-flat-20-1440 / repo-group-nested-1440 / workflow-complex-overview
/memory list / RFC-195 inbox empty·populated(light)·populated(dark)
390 mobile home with navigation / RFC-199 editor 1536 three-rail workspace
```

**顺带修正一条 RFC-254 的判断**：`390 mobile home with navigation` 在 Windows 上
装不下，我起初单归因于 Segoe UI 的字体度量——**说少了一半**。导航本身多了一项，
这是所有平台共同变高的原因；字体度量只决定 Windows 是唯一越过临界点的那个。

- ⏳ **(P1) 要么重生成这 9 张基线，要么说明该 UI 变更不该改变它们**。这是 RFC-257
  作者的判断（导航项的最终形态是否已定），不该由旁人代拍。
- **这条腿红着直接挡住 RFC-254 的 T35**（收敛判据 = 连续 3 次 main push 零未登记红）。
- 教训同 `dev-gotchas.md`：**改共享 chrome（侧栏 / 页头 / 全局样式）必须同批重生成
  视觉基线**，否则代价由下一个碰 CI 的人承担，而且会被误判成他引入的。

## 实测：`Bun.spawn` 执行 `.cmd` 会经 cmd.exe 重新切词（RFC-254 T32，2026-08-05）

在 Windows 11 真机上实测，**不需要 `shell: true`**——Windows 执行批处理本身就要过
cmd.exe，所以 `Bun.spawn({cmd:['x.cmd', ...args]})` 的 args 会被重新解析：

| 传入                    | 子进程实际看到 / 发生了什么                                |
| ----------------------- | ---------------------------------------------------------- |
| `['a&whoami']`          | 参数变成 `[a]`，**`whoami` 被执行了**（输出机器名\用户名） |
| `['x\|y','p>q']`        | 管道与重定向被解释，输出为空                               |
| `['%PATH%']`            | 环境变量被展开，并按空格拆成 30 多个参数                   |
| `['plain','two words']` | 正常（含空格的整参数得以保留）                             |

**两条直接结论**：

1. **`node:child_process.spawn` 与 `Bun.spawn` 行为不同**。前者对 `.cmd` 直接
   `EFTYPE` 拒绝（插件安装那条缺陷的成因），后者接受并交给 cmd.exe。所以「改用
   `Bun.spawn` 就好了」**能让 `npm --version` 跑通**（实测 code=0 / 11.17.0），
   但那是用一个注入面换一个报错，**不是修复**——插件名与版本号是用户可控输入。
2. 测试夹具里用 `.cmd` 假二进制是**可以的**，因为那里的 argv 由测试自己写死
   （`models --verbose` 之类）。但这个豁免不得外溢到生产：判据是「参数是否可能
   来自用户/DB/仓库内容」，不是「这里方便」。

- ⏳ **(P1) 插件安装的正解仍是绕开垫片**（直接执行 npm 的 JS 入口），或对参数做严格
  白名单校验后再走垫片。本条实测把「不得用 `shell: true`」的告诫升级为**有证据的
  硬约束**，且范围扩大到「任何 `.cmd`/`.bat` 目标」。

## ~~fusion 的 git worktree 在 Windows 上是坏的~~ → **真因是这个测试文件没有时间预算**（RFC-254 T32，2026-08-05，**已修**）

把 `fusion-engine.test.ts` 的假二进制换成 `opencodeCmd: [bun, stub.ts]` 后（`opencodeCmd`
本来就是**命令数组**，argv 直接进 spawn、不过 shell，所以既不需要假二进制也不受
cmd.exe 切词影响），Windows 上的 spawn 通了——日志里能看到 `bin=…\bun.exe` 被拉起。

**于是下一层暴露出来**，失败数从 2 涨到 7。这不是变糟，是原先 spawn 早早失败、后面
的流程根本没跑到：

```
git reset --mixed (iso): fatal: Could not parse object '<sha>'
workspace-missing: canonical worktree does not exist: …\fusions\…\iter1\work
git worktree remove failed: cannot change to '…': No such file or directory
TypeError: null is not an object (evaluating 'task.worktreePath')
```

### 结案（2026-08-05）：**不是 git 的问题，是这个文件没有时间预算**

查的过程本身值得留档，因为**中途下过一个错的结论**：

1. **安静的机器上复现不了**。同一 HEAD（`43a86c0b`，四个相关文件逐个 SHA-256 比对与
   本地一致）跑 `fusion-engine.test.ts` 是 **32 pass / 0 fail**，两次（单文件一次、与
   另外 7 个 worktree/iso 套件一起 `--randomize` 一次），上面四行**一行都没出现**。
2. **取样机确实被污染过**：复测前 `Get-Process bun` 查到**三个被遗弃的全量跑**还在
   机器上转（`bun test packages/backend/tests`，无 `--isolate`），启动于 09:58 /
   10:56 / 15:23，**累计 CPU 20803s / 17082s / 1163s**、驻留 0.3–1.7 GB——不是挂住
   空转，是**在烧 CPU**。原先那次 7 红就是在这个背景下取的。
3. **于是我一度结案为「污染，无缺陷」——这是错的。** 把负载**照着造回来**（四核各压
   一个 CPU burner）再跑同一个文件：**22 pass / 10 fail**。所以本条是真的，只是
   **对时延敏感**，安静的机器把它藏起来了。
   逐条对表（本次实测出现次数）：`workspace-missing` ×5、`cannot change to` ×2、
   `task.worktreePath` ×4，外加 `exited 143` ×2、`timed out after` ×20。
   原记录里的 `Could not parse object` 与 `worktree remove failed` **本次没出现**——
   同一根因下删除时序略有不同就会换一种报法，所以别拿具体某一行当判据，判据是下面
   那条链。

**真因**：这个文件里大多数用例**真的启动引擎任务**（建 git 仓、跑工作流、拉起 stub
运行时、停在 clarify），安静的 Windows 机器上单条 1.5–3.4s，**已经占掉 bun 默认 5s
预算的 30–70%**，而这个文件从来没声明过预算。机器一慢就超时。

**而超时不只是「这条红了」，它会把整个跑污染掉**——这是本条最值得记的地方：

```
bun 判定超时 → 回收该测试的子进程 → 在飞的 git rev-list 收到 SIGTERM（exit 143）
  → seedWorktree 认为基线解析失败并抛错
  → createFusion 的 finally 把它仍持有的 fusion work dir 删掉
  → 但该测试此前已经启动的任务还在被调度，于是 iso 从一个已被删除的目录上建
  → 报出 `git worktree add (iso): fatal: cannot change to '…\iter1\work'`
     / `workspace-missing: canonical worktree does not exist`
     / `TypeError: null is not an object (evaluating 'task.worktreePath')`
```

**四行错误都点名 git / worktree，于是被当成「Windows 上 git worktree 坏了」立了一条
P1——而它们全是 bun 自己那个超时回收的下游。** 这类误导性极强：报错的主语（git）和
真正的主语（测试预算）隔着两层。

**修法**：`setDefaultTimeout(60_000)`（仓内已有先例：`task-start-pre-worktree` /
`clarify-review-combination-scenarios` 等真流程套件都这么做）。**同一负载下复测：
32 pass / 0 fail，四行错误零出现**（修前同负载 10 红）。

- **留给下次的判据**：Windows 上再看到「git 报路径不存在 / 对象解析不了」这类错误，
  先看**同一批日志里有没有 `exited 143` 或 `this test timed out`**。有的话主语不是
  git，是预算。
- 这条也解释了为什么此前 `hasDirtySubmoduleContent`、`callgraph-multirepo-prefix`、
  `gettask-multi-repo` 都要显式预算：**跑真 I/O 的用例贴着 5s 默认跑，就是在等一台
  慢机器把它变成一份假的缺陷报告**。

- **记账口径**：这 7 条从来就不该记在上一批那次「换缝改动」头上；换缝本身是正解
  （无假二进制、stub 逻辑随套件一起类型检查、与平台无关），它只是让流程往下多跑了
  一段，从而把这条预算问题露出来。

### 同一形态的下一批：已按同一负载逐个实测，并**订正了我自己的度量口径**

先从整簇复扫（55 个文件、安静的 Windows 机器）里量出**通过但贴着上限**的用例，再把
负载造回来逐个跑，结果**推翻了「贴着上限 ⇒ 会红」的直觉**——只有一个真红：

| 文件                                     | 复扫里最慢一条（报表值） | 同负载复跑     | 现状                                                         |
| ---------------------------------------- | ------------------------ | -------------- | ------------------------------------------------------------ |
| `rfc130-node-isolation.test.ts`          | 4947                     | **3 条超时红** | 已加 `setDefaultTimeout(60_000)`，同负载复测 5 pass / 0 fail |
| `git-repo-cache.test.ts`                 | 4645                     | 扛住（两轮）   | 已加预算（用户指示），同负载复测绿                           |
| `clarify-inline-isolated-parity.test.ts` | 4729                     | 扛住（两轮）   | 已加预算（用户指示），同负载复测绿                           |
| `rfc210-git-diff-subrepo-paths.test.ts`  | 4749                     | 扛住（两轮）   | **本来就逐条 120s**，从来不在风险里——原表把它列进来是错的    |
| `task-start-git-identity.test.ts`        | 4463                     | 红 3 条        | **不是预算问题**，见下                                       |

#### ⚠️ 度量口径订正：**bun 报表里的耗时含 hook，而 5s 超时只管 test body**

这条把上面整张表的「风险排序」推翻了一半。直接探针（3s `beforeEach` + 3s body，默认
预算）实测：**报表打印 6.02s，测试照样 pass**。所以：

- **不能按报表耗时给「贴着上限」排序**——把重活放在 `beforeEach` 里的文件，报表数字
  很大而 body 很轻，风险其实低；这正是 `git-repo-cache` / `clarify-inline-isolated-parity`
  报表 4.6–4.7s（负载下甚至 5.5–6.0s）却两轮都没红的原因。
- 真红的 `rfc130-node-isolation` 恰恰相反：它每条用例**在 body 里**建仓、快照、
  `worktree add`、merge back，所以报表值几乎就是 body 值。
- **判据应当是「body 里做了多少真 I/O」，不是报表数字。** 报表数字只配当粗筛。

#### 一处对既有记录的订正（与预算无关）

`task-start-git-identity` 的 3 条红**与预算无关**（它本来就声明了预算），真因是
`stub-opencode-env.sh` 这个 **`.sh` 假二进制**在 Windows 上 `EFTYPE`——也就是
**「A 类清零」这个说法只在当时取样到的那几个文件上成立，不是全仓成立**。
`packages/backend/tests` 下写 shell shebang 的文件仍有几十个（`grep -rl
'#!/bin/sh\|#!/usr/bin/env bash'`），其中哪些真正会在 Windows 上被执行到，需要按
「这个 stub 会不会被 spawn」逐个判，不能按文件名猜。

一个佐证顺带记下：`rfc130-iso-worktree-primitives` 的 `hasDirtySubmoduleContent` 在
这次复扫里跑了 **9339ms**——所以给它 60s 而不是「比实测高一点」的 10s 是对的。

### 相邻套件另有 7 条真红（已修，2026-08-05）

把 fusion 与相邻的 worktree/iso 套件一起在安静的机器上跑，除了上面那条，红的还有
这些——**它们与 fusion 无关，且在安静的机器上就红**：

1. `rfc213-worktree-capture.test.ts` **5 条**：`afterEach` 的 `rmSync` 报 EBUSY——每个
   临时目录里都有一个开着的 `db.sqlite`，正是 `fixtures/tempDir.ts` 记录的那个「Bun 的
   sqlite `close()` 在 Windows 上并没真的关上」。改用 `removeTempDirSync`，并把循环改成
   **每个目录都试、第一个真错误留到循环之后再抛**：旧写法在**第一个**忙目录上就中断
   整个循环，后面的目录连试都没试过（本次实测 5 条告警对应 5 个带 db 的目录，而同批的
   staging 目录现在能正常删掉）。**留着「循环后再抛」而不是就地吞掉**是有意的——
   `tempDir.ts` 在 POSIX 上仍照抛，删不掉自己的临时目录在那里是真问题，吞掉等于把它
   悄悄撤销了。
2. 同文件 **1 条**是真断言失败：`impl-gate P2-7` 用 `chmod 000` 制造「读不了的文件」让
   tar 失败，而 Windows 上**这个机制是空操作**——实测文件照读、`tar` 退出 0，于是断言的
   那个 skip 根本没发生。它此前还需要一个 `getuid() === 0` 的逃生口（root 照样能读），
   即这个夹具本来就已经有一台宿主上什么都没证明。改成让坏 worktree 的路径**存在但不是
   目录**：`tar -C <文件>` chdir 失败退非零，**四种 tar 逐一实测**——bsdtar 3.5.3
   (macOS) 退 1、bsdtar (Windows 11) 退 1、GNU tar 1.35 (CI ubuntu) 退 2、
   busybox 1.37 (alpine) 退 1——无权限、无特权判定、无平台分支，被测主题一字未改。
3. `rfc130-iso-worktree-primitives.test.ts` **1 条**：`hasDirtySubmoduleContent` 5018ms
   撞默认 5s 上限。它是三个 `git init` 加一次 `submodule add`（真 clone）约二十次 git
   spawn，本机 ~1.6s；给显式 60s 预算（同 `callgraph-multirepo-prefix` /
   `gettask-multi-repo` 的处置）。

修完复测（Windows，安静机器，`--isolate --randomize`，10 个文件：上述 8 个 +
`callgraph-multirepo-prefix` + `gettask-multi-repo`）：**80 pass / 0 fail**。其中
`tar: could not chdir to 'C:\…\aw_bad-task'` 证明新夹具在 Windows 上照样退非零；7 条
`[tempDir] leaving … behind` 告警证明 EBUSY 是真的、只是不再被记成测试失败。

再把整簇复扫一遍（`worktree|iso|git|backup|fusion` 命名的全部 **55 个文件**）：
**429 pass / 9 skip / 22 fail**，fusion 两件与上面修的三件**全部零失败**。剩下 22 条
在这一簇的其他文件上，尚未处理：`rfc252-git-hardening`(6)、
`migration-0102-rfc210-submodule-isolation`(4)、`task-start-git-identity`(3)、
`rfc213-pre-migration-backup`(3)、`rfc205-git-credential`(3)、
`rfc208-unbounded-git-and-permits`(2)、`rfc188-isolated-agent-run`(1)。

- ⏳ **(P1)** 上面这 22 条要逐条定性（真缺陷 / 测试可移植性 / 平台无此机制），判据同
  `tests/fixtures/platformScope.ts` 的那条规则：**断言的主语**是不是 POSIX 机制本身。
- **读 bun 报表的坑**：末尾那份汇总清单会被「按最后一个文件标记归属」的朴素脚本
  整份算到**最后一个文件**头上（本次 `rfc205-git-credential` 一度显示 25 = 自身 3 +
  汇总 22）。归属统计要截到**最后一个文件标记之前**。

## ~~Windows 上后端全量跑会卡死~~ → **根因已抓到并修掉：unref 的 deadline 定时器**（2026-08-05，**已修**）

原记录：`bun test --isolate --randomize` 跑到 181/1033 个文件停住，父进程烧 CPU、无子进程、
输出冻结；三个被遗弃的 6 小时进程是同一形态。原条目还写了「卡住的位置随 `--randomize` 变，
不要按最后打印的文件归因」——**这句是错的**：分批 sweep（排序、非随机）在同一个文件停下，
单独跑该文件 12 分钟必卡，位置从来不是随机的，是 `memory-distiller.test.ts`。

**根因（15 行可复现，Bun 平台 bug 的两张脸）**：Windows 的 Bun 上，**事件循环上不再有
ref 住的东西时，unref 掉的定时器永远不触发**——
①`Promise.race` 里 unref 的 deadline（`settlesDistillerWithin` 形态）永不 settle，
`bun test` 冻死（macOS 同用例 22ms 过）；
②`AbortSignal.timeout` 内部定时器同为 unref 语义且不给句柄，只 await 它的 abort 同样
冻死（`rfc208` 的 PlantUML never-settling 测试即此，batch 07/08/11 的 wedge 源）。

**生产语义比测试更糟**：这些 unref 的 deadline 里有 SIGKILL 升级链（runtimeSmoke /
systemAgentRun / memoryDistiller）——子进程 wedge 时**杀它的定时器自己也不触发**；还有
全部对外 fetch 超时（OIDC ×3 / PlantUML / stop 控制通道）——黑洞主机上的 fetch 在空闲
daemon 里**永不超时**，恰是这些超时存在的目的。POSIX 上循环通常另有 ref 的东西掩着。

**修法**：12 处（6 文件）deadline 去 unref + settle 路径 clear；`AbortSignal.timeout`
全下，换 `util/timeoutSignal.ts`（ref 定时器 + 显式 cancel）；守卫
`rfc254-no-unref-deadline-guard.test.ts` 双禁（配对形态 + `AbortSignal.timeout`），
上线即抓到手数漏掉的两处，两类变异实证均做。**Windows 复测：两个必卡文件 + 守卫
39 pass / 0 fail / 2.05s 干净退出**（修前 12 分钟 wedge）。

### 首份**完整**的 Windows 后端清单（2026-08-05，wedge 根治后 13/13 批全出数）

**8359 pass / 约 506 fail / 1034 文件**（分批计数按批汇总行相加；此前的「386 条」
与「约 32 条」都作废——前者是坏取样的估算，后者只覆盖了当时看过的套件）。批分布：

| 批  | pass/fail | 批  | pass/fail                          |
| --- | --------- | --- | ---------------------------------- |
| 01  | 867/1     | 08  | 613/77（40min ceiling 下正常跑完） |
| 02  | 705/1     | 09  | 622/**143**                        |
| 03  | 487/19    | 10  | 841/51                             |
| 04  | 441/37    | 11  | 430/47                             |
| 05  | 567/37    | 12  | 631/40                             |
| 06  | 932/12    | 13  | 627/18                             |
| 07  | 596/23    |     |                                    |

- 原始批输出在取样机 `C:\tmp\batches\batch-*.txt`（每批含 FILES 清单与完整 stdout/
  stderr），逐条定性以它为准——stdout/stderr 交错使朴素 per-file 归属只能扫到 177/506，
  **不要**拿归属脚本的数字当总账。
- ⏳ **(P1) 下一轮切片：506 条逐条定性**（真缺陷 / 测试可移植性 / 平台无此机制），判据
  同 `tests/fixtures/platformScope.ts`。大头：batch 09 的 rfc22x 簇 143 条、batch 08 的
  rfc21x/22x 簇 77 条。已定性的第一条：`rfc210-new-submodule-topology` 的
  「NEXT node does not delete it」在 Windows 上 `subBases['newsub']` 为 undefined——
  **真缺陷候选**（attached-but-unstaged submodule 的拓扑捕获在 Windows 上没认出来，
  方向大概率是 `.git` 文件 gitdir 指针或路径拼写），不是测试卫生。

  ### ~~(P1，真缺陷候选) verified 二进制快照在 Windows 上丢扩展名~~（✅ 2026-08-12 对账：已随 RFC-276 删除 verified 体系而 moot——`runtime/binarySnapshot.ts` 不复存在）

  查 `rfc135-runtimes-status` 那 8 条红时挖到的，**比测试更深**：`snapshotRuntimeOpencodeBinary`
  （`services/runtime/binarySnapshot.ts:182`）把 `command[0]` 用 `copyFile` 原样拷到
  `snapshotPath` 后**重新执行那份副本**，而快照名是无扩展名的 `opencode`
  （`helpers/runtimeOpencodeFixture.ts:20`）。POSIX 上无扩展照跑；Windows 上一个内容是
  批处理/可执行、但**没有 `.exe`/`.cmd` 扩展名**的文件既进不了 PATHEXT 也不被 `CreateProcess`
  当可执行，于是 `--version` 探测失败、整行 `ok:false`。这不是 rfc135 夹具的问题——夹具的
  `.cmd` 独立 spawn 实测 exit 0 stdout 精确；是**快照路径本身在 Windows 上落地了一个跑不起来
  的副本**。因为它在 RFC-224/227 的 verified 执行链上（不只探测），影响面到 opencode
  正常拉起，需按能力收缩型 RFC 的证据门核实后修（快照名保留源扩展名 / 或按平台补扩展）。

  **2026-08-06 追加：试改后确认这是 verified-path 结构改动，不是单点修复——完整触点已测绘**。
  在 `snapshotRuntimeBinary` 里「win32 追加源扩展名 + 返回实际路径」是对的（digest 是字节
  哈希、不含文件名，信任边界不动），但它打破了一条贯穿 verified-path 的不变量
  **「snapshot 落在传入的确切路径上」**，下列每处都要一起改（漏一处 = Windows 上静默拉不起）：
  - `binarySnapshot.ts`：copy/chmod/verify/unlink/return 全走 `effectiveSnapshotPath`，且
    `effectiveSnapshotPath` 须提到函数外层（catch 清理要用，try 内 `const` catch 不可见）；
  - `withRuntimeBinarySnapshot`（同文件）：verify + callback 改用 `identity.snapshotPath` 而非
    预算的 basename；
  - **`verifiedPlanCore.ts:104` 是 FATAL 守卫** `binaryIdentity.snapshotPath !== input.binaryPath
⇒ execution-identity-untrusted-binary`——win32 追扩展名后必触发，须放宽为「等于 input 或
    input+已知扩展名」，且**下游执行路径与 containment bind 投影要用实际 snapshotPath**；
  - `verifiedPlan.ts:215` 的 toolchain-bun 守卫 `snapshot.snapshotPath === snapshotPath`（非
    fatal，但会静默丢掉沙盒 bun 使受控 PATH 缺 bun）；
  - `claudeCode/driver.ts:159` 与 `:247`：`claudeCmd/sealedHead = [sealPath]` 及
    `verifyRuntimeBinarySnapshot(sealPath,…)` 全改用 `identity.snapshotPath`；
  - `verifiedSystemPlan.ts` / `verifiedMcpTestPlan.ts` / `mcpTestExecutionMaterial.ts:179`：
    平行结构，同样从 snapshotPath 构造执行 cmd，逐个核。
  - **扩展名必须在 resolve 之后取**（`.exe` vs `.cmd` 不同、猜错照样不可执行），所以不能在
    调用方预算路径绕开——不变量只能放宽，不能规避。
    因此这条从「单点缺陷」升级为 **RFC-254 子任务：verified-path 快照可执行性（Windows）**，
    改前须走设计门 + 改后重跑 RFC-224/227 identity/containment 资格套件（试改已回滚，未入库）。
    **rfc135 的换缝改动已回滚**（8 条改到 6 条真红 + 2 gated 后，剩下的 6 条全部撞这条产品缺陷，
    不该用一个依赖未修产品路径的测试去掩盖它）；该文件的 A 类移植待此缺陷修复后再做。

  ### ⏳ **(P1) 剩余 ~400 条的性质盘点：多数不是「测试可移植性」，是产品/平台缺口**

  2026-08-06 逐簇实测三个大簇后订正一个此前偏乐观的口径——**能靠改测试清掉的 A 类/路径
  字面量类已基本清完（累计 ~105+）；剩下的大头卡在产品侧，逐个改测试清不动**：
  - `rfc224-store-hygiene`(19) 及 RFC-224 launcher/hygiene 家族一大片：撞 **win32 file-trust
    未实现**——`assertPrivateRegularFileForHost` / `assertSameFileIdentityForHost` 在 win32
    返回 not-trusted（`util/fileTrust.ts` 明写「a win32 implementation is a separate task」），
    而 `storeHygiene.ts` 全程走 `...ForHost` 绑定（无注入缝），生产代码 fail-closed 正确、
    测试走的就是这条真路径。**需要 win32 file-trust 原语（T0 的显式延期项），不是测试问题。**
  - `runtime-smoke`(14 条 mock-backed) + `rfc107` + `rfc135`：撞 **`smokeRuntime`/registry 只收
    `binaryPath: string`（单个可执行文件），没有 `opencodeCmd` 那样的命令数组注入缝**。
    **RFC-282 C1 已补缝（2026-08-12）**：`SmokeOptions.binaryPath` 收 `string | readonly string[]`
    （经 `binaryOverride` 落 driver 命令头）+ `driver.probe` head 同步拓宽为数组；
    macOS/Linux 行为逐字节不变，Windows 腿转绿待下一次 `windows-platform` CI 自然确证。
    实测把 `wrapperFor` 的 `#!/bin/sh` 换成 `.cmd` 跑 `bun run <mock>` **更糟**——每条撞 30s
    smoke 超时（cmd→`bun run` 的管道 stdout 不回流）。真正的修法是给这条路径加命令数组缝，
    属 verified-path 生产改动、要走 RFC 门。runtime-smoke 里 3 条纯路径校验/非协议二进制的
    子用例可换缝（本轮验证过 macOS 21/21），但与 14 条 mock 用例混在一个文件、单独提交价值
    低，**已整体回滚**待随 seam 一起做。
  - **结论**：`design/plan.md` 说「逐条分类那 8600 条」的下一轮切片，实际是**先补两个产品缺口**
    （win32 file-trust 原语；verified-path 的命令数组/可执行注入缝，含上面的快照丢扩展名），
    再回来清测试。这两项本身够格各立一个 RFC-254 子任务（能力面 + 证据门），不是测试收尾。

  **已从清单里清掉的两个大簇（2026-08-05 同日）**：
  1. `rfc224-verified-launcher` 21 条（清单最大单点）——两层夹具根因（POSIX 字面量过
     不了 canonical 校验 + sealed-shell 键的平台事实），**两平台 21/21 绿**；同形字面量
     在其余 rfc224 文件里为零，它们的红另有根因。
  2. `review-state-machine` 15 条——A 类 `.sh` 假二进制，按 fusion 的换缝修法移植为
     `[bun, stub.ts]`，**两平台 15/15 绿**（Windows 61s）。
     **review 家族 A 类已全部清零（2026-08-06）**：10 个文件移植完成并在 Windows 上
     45/45 全绿（review-iterate ×4、reviews-iterate-mints-new-run、
     rerun-prior-output-e2e、start-task-url、task-start-working-branch、
     tasks-multipart、rfc223-pr9-cross-tenant-adversarial）。标准 v1/v2 形态收进公共
     夹具 `fixtures/versionedStubOpencode.ts`（支持 port 名、单/双版本、markdown_file
     写盘）；clarify 轮次与三端口两个特殊形态按 fusion 先例内联。两条甄别记录：
     - `rfc254-stub-differential` **无需动**——`script:` 字段只是 golden 标签，真
       spawn 的是编译产物，文件头自证 runs on Windows too。
     - ⏳ **(P2)** `rfc107-url-upload-multipart` **换缝不适用、已回滚**：它的 stub 走
       runtime registry 的 `binaryPath`（必须是单个可执行文件，`validateBinaryPath`
       会 `.trim()`）与 config.json 的 `opencodePath`，不是 `opencodeCmd` 数组。
       Windows 修法要么给测试注入编译版 stub（同 e2e 的 dist 产物，但单测套件不依赖
       build 产物是现行约定）、要么给 registry 加测试缝，属独立改动。

- **batch 08 从来不是第三个 wedge**：拆开实测是 rfc210 submodule 簇的真 I/O
  （`rfc210-new-submodule-topology` 单文件 **194s**），720s 的批 ceiling 纯粹不够，
  「无 summary=wedge」的判据把被杀当成了卡死（判据订正见 dev-gotchas 勘测坑第 5 条）。
  真 wedge 只有两个，都已根治（见上）。

## `test-command-helper` 在设了 `FORCE_COLOR` 的环境里必红（2026-08-05）

`test-command-helper.test.ts` 的 `surfaces non-zero exits with bounded stderr` 断言
子进程 stderr 是 `"failure probe exited with code 7: fixture failed"`，而当环境里有
`FORCE_COLOR`（Claude Code 会设 `FORCE_COLOR=3`）时子进程的 `console.error` 带上
ANSI，实得 `"...: [0m[31mfixture failed[0m"`。**与平台无关、与改动
无关**，`env -u FORCE_COLOR bun test …` 即绿；CI 不设该变量所以那边一直是绿的。

- ⏳ **(P2)** 正解是**别把控制字符拼进 Error message**：`helpers/testCommand.ts` 组装
  失败消息时先剥掉 ANSI（该消息会进断言、进日志、可能进报表）。改断言去容忍转义是
  下策——那等于承认错误消息里可以带控制字符。
- 归属：该文件属 `0feeb8e8`，非 RFC-254 工作，本轮只登记未代改。

## Windows e2e 腿首次出现 `color-contrast` 违规（2026-08-05，未归因）

`ci.yml` 的 Windows e2e shard 2/4 在 run `30978755780` 红，失败点
`e2e/intent-builder.spec.ts:247` 的 axe 扫描，违规 **`color-contrast` ×3**。

**没有代码可以归因**：该 run 与前一个全绿 run 之间只有三个提交，全部是文档与后端
测试夹具（`36e10aad` / `9f3d265e` / `01829d51`），**无一触及 `packages/frontend/src`**。
紧邻的前两次 CI 各 12 个 e2e 分片全绿。

**因此这是首次出现、无变更可归因、且只在 Windows 腿上**。按仓规不能以「重跑就过了」
结案，所以先如实登记：

### 已复现（第二次，2026-08-05，commit `28d32465`）

同一 spec、同一行、同一违规：`e2e/intent-builder.spec.ts:247` 的
`detailBlocking` 断言收到 `["color-contrast"]`（期望 `[]`），Windows e2e
shard 2/4（`windows-2025-vs2026` 镜像），**首跑 + retry #1 都红**。该 commit 的 diff 是
**后端测试文件与文档**，`packages/frontend/src` 与 `e2e/` 零改动——**两次都无代码可
归因，且都只在 Windows 腿上**。

**它是间歇的，但频率很高**。目前的观察窗口（2026-08-05）：

| commit       | Windows e2e shard 2/4 | 该 commit 的 diff |
| ------------ | --------------------- | ----------------- |
| （首次那次） | 红                    | 文档 + 后端夹具   |
| `28d32465`   | 红（首跑 + retry）    | 后端测试 + 文档   |
| `c2096da9`   | **绿**                | 后端测试 + 文档   |
| `d149da58`   | 红（首跑 + retry）    | 后端测试 + 文档   |

**四次里三次红，且四次的 diff 都不含 `packages/frontend/src` 与 `e2e/`。** 所以口径是
「高频间歇、无代码可归因、只在 Windows 腿」，既不能写成「必红」（`c2096da9` 绿过），
也不能当偶发忽略——它实际上在把 `main` 反复打红。第一版记录我写成「常驻红」是过头，
第二版写成「间歇」又容易被读轻，以这张表为准。

### ✅ 结案（2026-08-05）：**它根本不是平台问题，是一条真实的 WCAG AA 违规**

上面那三段推理**结论全错**，留在这里是因为错的方式很典型。按自己写的「先让它可诊断」
去做——把断言从 `expect(blocking.map(v => v.id)).toEqual([])` 换成打印节点与颜色的形态
——**本机 macOS 一跑就红**：

```
color-contrast (serious) × 1
    at .session-role-badge__label
       [fgColor=#ffffff bgColor=#16a34a contrastRatio=3.29
        expectedContrastRatio=4.5:1 fontSize=8.3pt (11px) fontWeight=bold]
      <span class="session-role-badge__label">Assistant</span>
```

白字压 `#16a34a` 是 **3.29:1**，而 11px bold 要 4.5:1（大字例外要 ≥18pt 或 ≥14pt bold，
够不着）。**与 Windows 无关、与渲染取样无关**。

**为什么看起来「只在 Windows 腿、还时红时绿」**：`Assistant` 角色徽章要等那条助手消息
渲染出来才存在，扫描时它在不在页面上是**时序**决定的；而这个 spec 落在哪个分片、哪条腿
上跑，又决定了谁会看见。三条误导性观察（只在 Windows / 无代码可归因 / 间歇）**每一条都
是真的观察，合起来推出的结论却是错的**。

**教训**：`.map(v => v.id)` 这种「读起来很干净」的断言，在失败时等于什么都没说。四次 CI
红 + 两版 backlog 记录 + 一次「平台渲染差异」的假设，全部源于**没有把证据打出来**。
现在这一层收进 `e2e/axe-blocking.ts`（`describeBlocking()`），断言语义不变（仍是空数组），
失败时给出元素、前景/背景色、实测与要求的对比度。

**修复**：`--rfc027-accent` 上坐着白字的地方有三处
（`.session-block__details-tag` / `.session-role-badge` / `.session-subagent__toggle`），
所以**每个 accent 取值都必须对白色 ≥ 4.5:1**。逐个实测后有**两个**不合格，不是一个：

| 角色                            | 原值                                    | 对比度                    | 新值      | 对比度 |
| ------------------------------- | --------------------------------------- | ------------------------- | --------- | ------ |
| assistant                       | `#16a34a`                               | **3.30** ✗                | `#15803d` | 5.02 ✓ |
| tool                            | `#ea580c`                               | **3.56** ✗                | `#c2410c` | 5.18 ✓ |
| default/user/subagent/reasoning | `#6b7280`/`#2563eb`/`#9333ea`/`#64748b` | 4.83 / 5.17 / 5.38 / 4.76 | 不变      | —      |

**`tool` 那条 axe 从来没报过**——因为要有 tool 消息渲染出来才扫得到。只修 axe 点名的
那一个，等于把同一颗雷留到下次有人打开带工具调用的会话（正是仓规里「排除一条失败前先问
它后面那条会不会顶上来」的同一形态）。判据与实测值已写进 `styles.css` 该段注释，防止
有人把颜色调回亮色。

验证：`intent-builder.spec.ts` 4/4 绿；视觉基线 40 张全绿（无一场景含角色徽章，故基线
未动）；前端 702 文件 / 5957 条全绿。

## `fake-npm.sh` 夹具仍是 A 类（RFC-254 T32，2026-08-05）

`npm` 垫片解包（`resolveNpmCommand`）已落地并在 Windows 实测通过，但
`agent-plugin-not-found.test.ts` / `plugin-closure.test.ts` 仍红 4 条——它们传的
`npmBin` 指向签入的 `packages/backend/tests/fixtures/fake-npm.sh`，那是**假二进制**
问题，不是垫片问题：解包器看到一个绝对路径的 `.sh`，既不是 `.cmd` 也不是 `.bat`，
于是原样返回，spawn 照样 EFTYPE。

**已完成（2026-08-05）**：按上述方向落地。`resolveNpmCommand` 现在识别
`.ts/.mts/.cts/.js/.mjs/.cjs` 入口并交给当前运行时（`[runtimePath, entry]`）——这不是
Windows 特例，把 `npmBin` 指向脚本入口在生产上同样合法（npm 自己的入口就是一个），
而直接执行它正是「不经 shell」这条性质的来源。夹具已从 `fake-npm.sh` 移植为
`fake-npm.ts`（含 6 种模式、诱饵包、lock 生成与 host package.json 改写，行为逐条对齐；
`${SPEC%@*}` 的「从最后一个 @ 截断、无 @ 则原样」语义也照搬，包括 scoped 无版本时
得到空名这一分支）。

移植后它**还多了一层保障**：这个夹具此前从不参与类型检查，现在随套件一起检查。

一个细节值得记：`plugins-http.test.ts` 走的是 **PATH 注入**（把夹具复制成
`<tmp>/npm` 再 chmod），靠 shebang 执行，所以 `.ts` 文件必须保留
`#!/usr/bin/env bun` 首行——否则 POSIX 上那条路径直接执行失败。

实测：macOS 全部消费方 75 pass / 0 fail；Windows `agent-plugin-not-found` +
`plugin-closure` 13 pass / 0 fail（此前 4 红）。

- ⏳ **(P2) 遗留**：`plugins-http.test.ts` 的 PATH 注入在 Windows 上仍不可行——PATH
  查找要靠 PATHEXT，一个无扩展名的 `npm` 文件在那里找不到。该文件目前未在 Windows
  验证；接后端矩阵腿前需要单独处理（把注入的文件名改成带扩展名并让 `which` 能命中）。

### `services/pluginInstaller.test.ts` 在 Windows 上还有 4 条红（2026-08-05 顺带测到，**含一条生产缺陷**）

顺手在 Windows 上跑插件这一簇时测到（`rfc254-npm-shim-unwrap` 6/6 绿、
`agent-plugin-not-found` + `plugin-closure` 绿，红的都在 `services/pluginInstaller.test.ts`）。
四条与 `resolveNpmCommand` 无关——这些用例都显式传 `npmBin: FAKE_NPM`，根本不走
`which`：

- ⏳ **(P1，生产)** `installFilePlugin` 解 `file:` spec 用的是
  `new URL(spec).pathname`（`services/pluginInstaller.ts:295`），**在 Windows 上得不到
  可用路径**：`file:///C:/x/y` 的 `pathname` 是 `/C:/x/y`，`realpath` 必失败，于是
  合法的 `file:` 插件安装在 Windows 上一律报 `plugin-file-not-found`。正解是
  `fileURLToPath`（`node:url`）——它在 POSIX 上与现状等价，且顺带修掉 `pathname`
  不解百分号编码（`file:///a%20b` 现在会被当成字面量）这个两平台都有的问题。
  测试夹具那侧同时要改：它拼的是 `file://` + 绝对路径，只有 POSIX 的绝对路径以 `/`
  开头才凑巧变成合法的 `file:///…`。
- ⏳ **(P2，测试)** 两条断言写死了 `/` 分隔符
  （`expect(result.cachedPath).toContain('node_modules/opencode-toolkit')`、
  `'node_modules/@scope/pkg'`），Windows 上实际是 `\`。用 `join()` 拼期望值。
- ⏳ **(P2，夹具)** `git source kind goes through same npm path` 传 `github:org/repo`，
  `fake-npm.ts` 照搬 `${SPEC%@*}` 后去 `mkdir node_modules/github:org` —— `:` 在
  Windows 文件名里非法，报 `ENOTDIR`。夹具需要把 spec 里的非法字符归一后再落盘。

## Windows e2e shard 4/4 两条超时红（2026-08-05，commit `5c8dabe6`，未归因于代码）

CI run `31012398133`（本 commit 为纯前端「结构变更」页签视图修复 + 测试 + 文档,
不触及工作流执行/编辑器挂载路径）唯一红腿 = Playwright e2e windows shard 4/4,
其余全部 job（三 OS 前后端矩阵、其余 e2e shard、visual-regression）全绿：

- `workflow-matrix.spec.ts:661` output kinds round-trip：`kind_producer` 节点
  `node-timeout: exceeded 2000ms`（首跑任务 failed；retry 因同名 node_run 已有
  2 行直接断言失败——retry 语义对「上一轮已超时重试过」的现场不幂等）。该 spec
  在 RFC-254 曾因路径分隔符红过（`c345d948` 已修），本次是**新根因**：fixture 里
  2000ms 的节点预算贴着 Windows 共享 runner 的噪音线。与 T32「时间预算」同族,
  但在 e2e YAML fixture 层而非 bun 5s 默认层。
- `workflow-editor.spec.ts:218` editor mounts：`.workflow-canvas` 15s 不可见 +
  60s test timeout,**retry #1 26.6s 通过**——慢机首跑超时型。

两条的 owning surface（工作流执行语义 / 编辑器挂载）与 `5c8dabe6` 的 diff 零重叠,
按归属纪律未代改。处置建议归 RFC-254 Windows e2e 预算治理：output-kinds fixture 的
per-node timeout 需要按 Windows 腿放宽（或 fixture 声明平台预算）,并查 retry 路径
对「超时已产生重试行」现场的幂等性。

### 次日内第二次复现(同日,`37838d53`,纯文档 diff)

`37838d53`(+20 行 markdown,零代码)CI 唯一红 = **Windows** frontend shard 1/3,
两条既有 vitest 用例 5s 超时:`clarify-detail-route.test.tsx:222` 与
`skills-split-page.test.tsx:421`。纯文档 diff 也能把 Windows 腿打红,坐实该腿的
间歇超时是**环境性**(bun/vitest 默认 5s 预算贴共享 runner 噪音线),与上一条
e2e shard 的超时同族。均归 RFC-254 T32 预算治理域;两个文件此前不在其"贴上限
候选"名单里,治理时按同一负载法补测。

### 第三次复现(2026-08-06,superseding run 31026903962,commit 48dd201a)

六红中四条仍是本谱系:Windows frontend shard 1/3+3/3 三条既有 vitest 超时
(unsaved-guard/detail-header-actions/reviews-list-expand)、Windows e2e
crash-recovery、macOS RFC-227 Seatbelt 真实沙箱 5015ms 贴 5s 预算。另两条
owning=a231432c(RFC-258):⑥ 权重测试 240 万 occurrence fixture 自伤超预算
(已改注入式小预算)、T15 指纹随实现门代码修复漂移(已按新指纹重登记)——
两条同 commit 已修。

第四次观察(同日,run 31029066635,3d61d686):RFC-258 收口两修复零红确认
生效;仅余三条本谱系超时(Windows skills-split-page 复现/Windows
markdown-diff-table-word 新成员/macOS unsaved-guard——上轮在 Windows 腿,
证明是共享 runner 负载家族而非单 OS)。RFC-258 归属面 CI 判定闭合。

第五次复现(同日,superseding run 31070173953,a325ff1c):Windows e2e shard 1/4
`crash-recovery.spec.ts:263` `pollUntilTerminal` 30s 未达 done——第三次复现同
场景再现,家族成员重复出现,维持 RFC-254 T32 预算治理域归属。同 run 的
theme-css-ratchet 三 OS 红 owning=9269c5ee(结构变更 UI 三连修复:dock hover
误引未定义 `--fg`),已以 `var(--text)`/`var(--border-strong)` 修复另行提交。

第六次复现(2026-09-03,run 33732673793 attempt 1,commit 0e9bd2907):Windows
e2e shard 1/4 同一支 `crash-recovery.spec.ts` 再红,但**机制与前五次不同**,单独记:
`:237` SIGKILL 用例的 retry #1 起 daemon 时被自己的单实例 flock 挡回——
`another daemon is already running pid=8912 lock=…\.daemon.lock`,即**上一轮被
SIGKILL 的 daemon(或其子进程)仍持锁**;紧接着 `:307` SIGTERM 用例
`waitForStatus(A-running-sigterm)` 10s 未离开 `pending`(被同一个占锁进程连累)。
前五次记的是 `pollUntilTerminal` 超时,属负载/预算;这次是 **Windows 上 SIGKILL
后锁未及时释放**,更像句柄回收时序而非机器慢。attempt 2 同 SHA 全绿。

归因(commit 侧已排除):当次提交只动了 `.github/workflows/postgresql-evidence.yml`
(另一条 workflow,Main CI 不跑)、两个后端测试文件与 `docs/`;`e2e/` 与
`packages/*/src` 对其中任何东西**零引用**(grep 确认),够不到 daemon 生命周期。
近 14 个 main run 里这是该分片首次红。

**待办**:若再见到"占锁"形态,应查 Windows 下 SIGKILL 是否只杀了父进程而留下持锁
子进程(TerminateProcess 不递归),以及 harness 在起新 daemon 前是否该等锁真正可
获取而不是固定等待。

第七次复现(2026-11-04,run 41815287143 attempt 1,commit b82af321a,纯文档 diff):Windows
e2e shard 1/4 `crash-recovery.spec.ts:370` 多次 SIGKILL 用例连同 retry 两次在
`waitForStatus(A-running-cycle1)` 上 10s 未离开 `pending`,`:307` SIGTERM 同样超时后重试通过;
同一 job 里 `:237` 两次通过,日志**没有**占锁提示,属时序形态(与 `9498cca64` 那次同形)。
父提交 ce164ed44 同一分片全绿;只重跑失败 job(attempt 2)全绿,重跑只作佐证。

## 无 `ORDER BY` 的读在两个 provider 上会漂（RFC-349 实测登记，2026-09-03）

**机制已实测,不是理论**。PostgreSQL provider 走 `drizzle-orm/sqlite-proxy`——**两个 provider 由
同一份 query builder 产出同一条 SQL**,所以"SQL 一样"是必然的,行为一样却不是。没有 `ORDER BY`
时,SQLite 返回 rowid 顺序(≈插入顺序),PostgreSQL 返回堆顺序,而**任何 UPDATE 都会把行搬到堆尾**:

```
-- PostgreSQL（真库实测）
insert into ordcheck values ('a',1),('b',2),('c',3);
select id from ordcheck;              -- a,b,c
update ordcheck set v=99 where id='a';
select id from ordcheck;              -- b,c,a   ← 行搬走了
-- 同样操作在 bun:sqlite 上：前后都是 a,b,c
```

阴险之处:**迁移刚割接完时堆顺序≈插入顺序,看着完全正确**,漂移是在之后的生产运行中随 UPDATE
慢慢发生的——所以取证跑批也照不出来。

**本轮盘查结论(未做全量,登记为待办)**:全仓 873 处 `.all()` 里,启发式筛出 638 处链上无
`orderBy`;按层分布**落在 `queries/` / `routes/` / `public/` 的是 0 处,全在 `infrastructure/`**。
随机抽样 24 条逐条看:绝大多数顺序无关(建 `Map`/`Set`、算 count、收 id 去删,还有几条是启发式
误命中的 insert);唯二两条真返回列表的(`listTools` / `listJobTemplatesByTypeId`,恰好是同一逻辑
在两个 provider 各写一份的形态)**两侧都在取回后显式 `.sort()`,而且是打破全部并列的全序**
(revision → name → id),DB 顺序被抵消。**抽样未发现真实缺陷**。

**待办**:上面是抽样不是普查。要闭合应做的是**行为层**而非代码形状的检查——参考 RFC-353 在
`unfuseAboveVersion` 上的做法:夹具**故意倒序落库**,再拿两个 provider 各跑一次、对拍返回顺序。
写矩阵那类"逐表真 INSERT"覆盖不到这一面,因为合成行是按序造的。真出问题的判据也一样:顺序要取
**字典序等稳定全序**,不要取插入顺序——后者是存储实现的副产品(SQLite 的 rowid 顺序不是承诺,
VACUUM / 换索引 / 改表都能变),把它当契约等于把 provider 实现细节写进 wire。

同族已修:`ORDER BY x DESC` 在 SQLite 是 NULLS LAST、PostgreSQL 是 NULLS FIRST,SQL 逐字相同、
结果相反——RFC-349 已加 `platform/persistence/postgresqlNullOrdering.ts` 显式写死并带 parity 守卫。

- ⏳ **同族再撞（2026-09-07，`89e17efbe` 的 `Backend tests (macos-latest shard 4/4)`）**：
  `rfc210-refresh-recency-self-renewal.test.ts` 的 `touchRecency:false …` 以 **5018.86ms** 红，
  伴 `a beforeEach/afterEach hook timed out`，根因日志是对着**临时本机 git HTTP 远端**
  （`http://127.0.0.1:49415/…/remote.git`）的真 clone 抛 `repo-clone-failed`，
  `status: 400`、`stderr` **为空**——不是 git 报错，是那个临时 HTTP 服务还没起好 / 已被拆掉。
  与下面这条同族（hosted runner 上真 clone 贴上限 / 抢跑），且只在 CI 的 `RUN_GIT_NETWORK=1`
  下才跑，本机默认跑不到；本机显式跑该用例 3/3 全绿。**归属排除**：owning commit 只动了
  技能目录 / mission reconciler / 任务归属三处，与 gitRepoCache、临时 git HTTP fixture 零交集。
  处置同下条：需要 owner 判定是给 clone 的 fixture 加「远端已就绪」的确定性等待锚点，
  而不是抬超时（抬了会掩盖真挂起）。

- ⏳ **`startTask URL mode (RFC-024) > cold launch clones URL, persists repoUrl, does not write recent_repos` 在 hosted macOS runner 上红**（2026-09-03 观测，`f81a9a41b` 的 `Backend tests (macos-latest shard 3/4)`）：以 **30011.45ms** 撞上该文件 30s 预算,日志同时打了 `killed 1 dangling process` 与一处 `rmSync(tmpDir)` 后抛 `DomainError`(带 git stderr)——**真 `git clone` 子进程没跑完就被超时杀了**,与本文件已登记的「hosted runner 上贴上限」家族同形(RFC-227 Seatbelt 5015ms、local-gate-runner 100ms 窗口)。**归属排除**:同 run 的 owning commit 只有三处运行时改动,且逐处可证等价——`provider === 'sqlite'` → `storage === 'embedded-file'`(sqlite⇒embedded-file、postgresql⇒external-server,真值表相同)、`classifyRetryable` 两侧同函数(`postgresqlRetryableCode` 只是 `postgresqlSerializationFailureCode` 的一层包装)、`booleanLiteral` 同字面量;其余 15 个文件全是把内联 `'sqlite' | 'postgresql'` 换成 import 同名类型别名,**零运行时影响**。本机 `RUN_GIT_NETWORK=1` 下该文件整体 5.01s。**未擅自放宽预算**:一次观测不足以给别人的用例抬上限,而且它跑的是真 clone、抬上限会掩盖真挂起;需要 RFC-024 的 owner 判定是给 clone 加确定性等待锚点(而非固定超时),还是标记为环境敏感。同 run 里 `macos shard 1/4` 那条 RFC-322 棘轮(5058.92ms 撞 bun 默认 5000ms)已按 RFC-227 先例加显式 30s 上限就地修掉。

## Webhook 权限面（RFC-260 评审门 F-9 登记，2026-08-06）

- **`webhook-triggers:{create,update,delete}` 是 grantable-but-unrenderable 的令牌授权**（RFC-257 引入、RFC-260 评审门发现）：三点是矩阵域点、触发器写路由 `tokenAccess:'allow'`，`grantableMatrixPoints(admin)` 含它们（API 422 校验以此为界），但 `'webhook-triggers'` 不在 `MATRIX_RESOURCES` ⇒ 账户页 token 矩阵永远不渲染该行——admin 经 API 可以发出能改/删触发器的 PAT，而 UI 无法呈现或复核该授权（`permission.ts` 文件头自己警告的「authorization UI lying」镜像形态）。候选修法：把 `webhook-triggers` 纳入 `MATRIX_RESOURCES`（矩阵多一行），或把三条写路由改 `tokenAccess:'never'`（触发器写完全退出令牌面，与 fire 以 owner 身份执行的 D19 模型更一致）。需要产品拍板，未在 RFC-260 内处理（其范围是读面）。

## ✅ RESOLVED（2026-08-06，`2081a8ed`）RFC-254 T40b win32 隐私原语：x64 GitHub runner 与真机行为分叉

> **根因**：GitHub `windows-latest` 以**内建 Administrator（RID-500）**跑，封根后子文件 DACL 正确
> （SY+BA+LA、无宽 ACE、文件确私有），但属主 ACE 在 SDDL 里序列化为**别名 `LA`** 而非完整 SID，
> 被 `verifyDaclPrivate` 白名单 {完整 userSID, SY, BA} 误判为非白名单 ⇒ not-private。**修复**：
> `LA`（内建 Administrator）/`DA`（Domain Admins）是 TCB ⇒ 纳入白名单；RID-500 进程以 `LA` 满足
> userGranted。`windows-platform.yml` 重新启用 live-icacls 隐私簇步、x64 转绿；纯核 3 例新测锁定。
> 以下为原始登记（存证）：

- **现象**：T40b 的 live-icacls 验证隐私簇（`rfc254-win32-acl-integration` + `rfc224-store-hygiene`
  / `verified-launcher` / `opencode-store-recovery` / `direct-control-protocol` / `verified-system-plan`）
  在**真 Windows 11 ARM64 机**上全绿（110 tests / 0 fail，见 design-T40b §0），但在 **GitHub
  `windows-latest`（x64）runner** 上大片 `execution-identity-store-unsafe` / `not-private` /
  `unsafe-ack-file`——即 `sealDirectoryOwnerOnly`（`icacls /inheritance:r /grant *SID:(OI)(CI)F`）
  在该 runner 上**没有产出预期的 owner+TCB DACL**，隐私复核据此判非私有。
- **影响**：`windows-platform.yml` 曾加过一步跑这些簇、随即在 x64 变红；**已回退为只跑纯解析
  `rfc254-win32-acl`**（不依赖 live icacls，任何 runner 安全）。已加**非门禁 evidence 步**
  「icacls seal behaviour on this runner」dump runner 上 whoami SID + seal 前后 SDDL + 子文件
  SDDL，供下次 run 免 SSH 诊断分叉根因。
- **待查根因候选**：①GitHub runner 的 `%TEMP%`/工作卷 ACL 模型（可能 ReFS/网络卷或含无法被
  `/inheritance:r` 清除的 ACE）；②runner 以特殊服务账户跑、`whoami /user` SID 或 `/grant:r *SID`
  语法在其上不生效；③icacls 版本/行为差异。**在拿到 evidence 步输出前不下结论**。
- **诚实边界修正**：先前提交把 T40b 记为「端到端验收通过」——**准确表述是「在用户的 ARM64 验收机
  上端到端验收通过」**；x64（尤其 GitHub runner）行为未过、real-x64 机未测。T40b 的隐私证明对
  用户目标机成立，但**不主张跨 x64 通用**，直到上面根因查清。

## `changes-grouped-sidebar` 的 win32 视觉基线待刷（2026-08-06 登记）

- **背景**:结构变更代码视图三项 UI 变更(默认全文渲染态 / hunk 正文精确标线 / 大纲栏收起
  为细轨 dock,commit `9269c5ee`)使 `rfc250-visual-states.spec.ts` 的 "Changes grouped
  sidebar" 场景基线过期;spec 已改为截图前显式切「改动」视图(场景主题是分组侧栏,且
  fixture 未 seed 真实 worktree 文件,全文视图会渲染 file-not-exist 占位)。
- **已刷**:darwin(本地,先 `build:binary:e2e` 后 rm+重生成,复跑绿);linux(按仓规走
  CI artifact 铸造周期——删旧基线推送,取失败 run artifact 的 actual 回填)。
- **⏳ 待刷**:`changes-grouped-sidebar-chromium-win32.png` 仍是旧 UI(RFC-254 T32/T33 期
  在 Windows VM 上生成的 44 张之一)。win32 视觉腿不在 CI 门禁里,不阻塞;下次在
  Windows VM(`reference_windows_vm`)跑 RFC-254 视觉验收时随手重生成该场景即可。

## ✅ RESOLVED（2026-08-07，同批）任务快照曾向 PAT 泄漏 script env 明文（RFC-253 T28）

- 原形态：T28 收口了 workflow 资源自身的 7 个读面，但**任务行携带的 `workflowSnapshot`**
  （`schemas/task.ts` · 冻结的完整 definition，且在源工作流被改/被删后依然作答）不在其中；
  `GET /api/tasks/:id` 为 `tokenAccess:'allow'` ⇒ 空矩阵 PAT 可直接读出 script env 明文。
  原判为独立切片，**两路实现门（独立子代理 + Codex）各自判 high/blocking** 后本批一并收口。
- 收口：`serializeTaskFor<T extends Task>`（`services/tokenRedaction.ts`）+ `routes/tasks.ts`
  七个 Task 出口（get / create×2 / cancel / resume / retry / sync），MCP `get_task`/`watch_task`
  经同一路由表继承。**约束选型让编译器筛集合**：`RepairOptionsResponse`/`RepairResponse`
  两处不含定义，被 `T extends Task` 在 typecheck 阶段挡出，确认无需投影。
- TaskSummary（列表/WS 帧）**不含** workflowSnapshot，已核实无此面。
- 锁：`rfc247-token-redaction.test.ts`（PAT 掩 / session 同引用 / 出口计数），摘掉任一出口即红
  （已变异实证）。
- ⏳ **RFC-254 win32 UX（低优先）：非 native `AGENT_WORKFLOW_HOME` 在 Windows 导致 daemon 以不透明 `execution-identity-store-unsafe` 拒启**。`opencodeStoreRecovery.ts:70-76 storeRoots` 的 `resolve(appHome)!==appHome` 规范性检查对正斜杠 / git-bash 形 home（`/c/...`、`C:/...`）判 unsafe（win32 `resolve` 归一到反斜杠）。生产默认 home 出自 `homedir()`（native 反斜杠）故免疫；但用户在 Windows 显式设正斜杠 `AGENT_WORKFLOW_HOME`（git-bash/WSL 习惯）会撞上，且错误码不提示「home 路径形态不对」。修法：boot 早期对 `AGENT_WORKFLOW_HOME` 做 native 规范化（`path.resolve`）或给出明确错误文案（「AGENT_WORKFLOW_HOME must be a native absolute path」）。真机确证（续三十二）。

## RFC-254 verified 路径对 opencode 1.18.13 的「冻结校验漂移」（2026-08-07 真机 glm-5.2 挖出；bug#7 已修，bug#8+ 待修）

用 `runNode`（无 opencodeCmd = 生产 verified 路径）在真机 VM 跑完整业务节点（opencode 1.18.13 + alibaba-cn/glm-5.2）挖出：verifiedLauncher 的多处**冻结信任边界校验**是对着旧 opencode 冻结的，1.18.13 已漂移。**非 win32 特有——所有平台受影响**（此前未撞因 CI LIVE 走 `opencode run`、preflight 有 python 锚且可能用旧 opencode）。

- ✅ **bug#7 已修（`7b3a0c27`）**：`verifiedLauncher.ts:monitorServerStdout` 要求 serve 首行即 listen 行；1.18.13 先打 `Warning: OPENCODE_SERVER_PASSWORD is not set; server is unsecured.` ⇒ 每次 `execution-identity-bootstrap-failed`。修：容忍 listen 前有界 preamble（`MAX_SERVER_PREAMBLE_LINES=16`；post-listen 仍严格；port 仍只取精确 listen）。qualification 22/0。**附带安全 backlog**：warning 提示 verified serve 无 server password（loopback 无鉴权，本机他进程若知端口可打 verified API）——RFC-224 现靠 loopback+control nonce，是否加 `OPENCODE_SERVER_PASSWORD` 纵深加固（directClient 随请求发）待评估。
- ⏳ **bug#8（待修，已特征化）**：越过 bootstrap 后 `execution-identity-mismatch`。逐层比对 opencode 1.18.13 真形状：`/config/providers` exactKeys **匹配**、`/skill` 形状匹配（`customize-opencode`，内容 digest 须在 `PINNED_BUILTIN_SKILL.contentDigests` 白名单——1.18.13 若改写正文须人工 review 加白）、`verifyManifestDigests`（spawn 前）已过。通用 mismatch 落 **spawn 后层**：`buildVerifiedInventorySnapshot`（`verifiedInventory.ts` 对 `/agent` exactKeys/model 校验；1.18.13 agent 键=name,description,mode,native,permission,options）或 config/session digest。**下一步**：child-stderr 插桩（launcher child console.error 经 drain 未捕获）定位确切校验 → 谨慎更新冻结校验（勿弱化信任边界）→ 测试 → 重跑 rfc224 qualification。**bug#7 已示范做法**。属敏感核心，须清醒专门回合。
- **净**：real execution 组件/传输侧在 Windows 全绿（真 opencode+glm-5.2、codec、direct-API session、daemon+API、plan 构建）；full verified 端到端卡在这条 opencode-1.18.13 兼容性 pass。
- ⏳ **bug#9（待修，同 killGroup 类 win32 缺陷）**：`verifiedLauncher.ts:defaultSpawnServer`(217-249) 对 opencode serve 子进程用**无条件 POSIX 进程组操作**——`detached:true`(230) + `killGroup`=`process.kill(-child.pid,signal)`(237-239) + `isGroupAlive`=`process.kill(-child.pid,0)`(247-249)。Windows 无进程组，`kill(-pid)` 抛错/no-op ⇒ `isGroupAlive()` 恒返 false（error.code≠'EPERM'）、`killGroup` 走不通。与我已修的 `systemAgentRun.ts` killGroup 缺陷同类，修法一致：win32 走 `util/process.ts` 的 `killProcessTree`/`isOwnedTreeAlive`（POSIX 保 `kill(-pid)`）。**属敏感核心**（RFC-224 kill/containment 语义载体，line 962/970/980 cleanup/settlement 依赖它），须谨慎（勿破 POSIX 进程组语义）+ 重跑 qualification。这是本次真机 runNode 跑完整 verified 节点连撞的第三处（bug#7 preamble 已修 / bug#9 进程组 / bug#8 inventory-digest 漂移），共同构成 verifiedLauncher 的 **win32 + opencode-1.18.13 兼容性 pass**（多处敏感冻结校验/进程管理对旧 opencode+POSIX 冻结，须一次专门清醒回合逐处抓真形状+真机验证）。

## `snapshotHash` 是明文定义的哈希，与掩码后的 definition 同批下发给 PAT（RFC-253 T28 实现门发现，2026-08-07 登记）

- **形态**：`workflowToDetail`（`services/workflow.ts:875-881`）按**明文** definition 算
  `snapshotHash = sha256(serializeWorkflowEditableSnapshotV1(snapshot))`；T28 的
  `serializeWorkflowFor` 掩掉 `definition.nodes[].env` 的值后，其余字段原样 spread ⇒
  PAT 同时拿到 `env:{DB_PASSWORD:'***'}` **和真值的哈希**，构成离线字典/暴力恢复的 oracle
  （低熵密钥尤甚）。评审实跑：单 script 节点 `env:{DB_PASSWORD:'hunter2'}`，5 词字典第 4 个
  候选命中。同字段还出现在 exact-revision 冲突详情与 `workflow-import-conflict` 的 details 里。
- **是 T28 的副作用而非既有问题**：掩码之前响应本就含明文，哈希不额外泄漏；掩了值却留哈希才
  使其成为 oracle。MCP 记录无此伴生字段，故属 workflow 特有。
- **为何未在本批处理（需协议层决策）**：`snapshotHash` 是 exact-revision 乐观并发协议的一部分
  （export / validate / PUT 都要求 `expectedSnapshotHash` 匹配）。若对 PAT 通道改发「掩码后
  定义的哈希」，PAT 对含 script env 的工作流将无法完成任何 exact 操作（export / validate 直接
  mismatch）——这是能力收缩，按 CLAUDE.md §能力收缩型 RFC 附加门槛须呈用户确认；若干脆不发
  哈希，则破坏同一协议。候选修法：①PAT 通道发掩码定义的哈希并同步放宽这类工作流的 exact 校验；
  ②保持现状并接受（论据：PAT 无法改 script 工作流，`scripts:author` 永不进令牌面）；
  ③让 `snapshotHash` 本身对 script env 值取「归一化占位」参与哈希（改变哈希语义，影响存量比对）。

## 全能力实机验收（2026-08-10，本机 opencode + zhipuai/glm-5.2）遗留的四项设计级未决

一轮「意图创建 → 全节点执行 → 依赖注入探针」的真机验收（12/13 种节点跑通，
`code-host-call` 的接线 P0 已在同批修复）暴露出四条**不适合直接改代码**的问题，
逐条给出形态、证据与候选修法，留待专门回合定夺。

### A. 依赖不在围栏内的 local MCP **静默不启动**，任务照样 done

- **形态**：`verifiedPlan.ts:planMcpConfig` 会把 local MCP 正常编进 `OPENCODE_CONFIG_CONTENT`
  （实测 `mcpCount=3`），但 `materializeMcpWrappers` 给子进程的 `bindReadOnly` 只有
  「frozen skill 路径 + 管理员 `businessToolchainPaths` + 启动器 inode + 解释器链」，
  而 macOS profile（`sealedSubprocess.ts:renderNetlessSeatbeltProfile`）把 `realHome`、
  `appHome`、各 tmp 全部 `(deny file-read* file-write*)`。⇒ MCP 脚本自身或它的
  `node_modules` 只要不在 allow-back 集合里就读不到，服务器起不来。
- **真正的问题不是围栏，是无声**：opencode 把起不来的 server 记为 failed 后继续跑，平台侧
  **零反馈**——无 lifecycle 告警、无 node_run 事件、无日志行，agent 只是悄悄少了工具，任务
  以 `done` 收场。用户唯一能察觉的方式是模型自己说「这个工具不在清单里」。
- **A/B 实证**：同目录同解释器（`bun <abs>.ts`），零依赖版 `aw-probe-localraw` 的工具出现在
  运行时清单里；`import '@modelcontextprotocol/sdk/...'` 的 `aw-probe-local` 不出现。把该目录
  加进 `businessToolchainPaths` 后前者可用，后者仍不可用（SDK 在仓内 `node_modules`，仍在 mask 下）。
- **候选修法**：①启动后按选中的 MCP 闭包核对实际可用工具面，缺失即告警/失败（RFC-251 曾显式
  移除 `/mcp/status` 查询，需重新论证）；②wrapper 侧捕获子进程非零退出并落一条 node_run 事件；
  ③把 MCP 命令的**参数路径**也纳入 `bindReadOnly`（只解决自身脚本，解决不了传递依赖）。
  ①③ 都触及 RFC-224/227 的密封边界，按能力型 RFC 走。

### B. managed skill 的**辅助文件运行期不可达**

- **形态**：只有 `SKILL.md` 正文以 `<aw-frozen-skill>` 注入；整棵树密封在
  `<runRoot>/opencode-identity-seal/skills/<sha24>` 并对 bash 子进程只读可见，**但没有任何
  env / 提示词行告诉 agent 这个路径**，而 `~/.agent-workflow` 又在 mask 下。
- **证据**：探针技能的 `SKILL.md` 标记行两次都取回；同一技能 `reference.md` 里的标记行两次都
  `MISSING`，agent 自己 find/grep 也搜不到。
- `docs/skill.md` 已在同批改正（它此前描述的是 RFC-224 之前的行为，会误导用户去建多文件技能）。
- **候选修法**：①在 frozen block 里追加一行「本技能的只读根路径 = …」+ 文件清单；②把辅助文件
  正文一并注入（有上下文预算风险）；③显式不支持，创建期就拒绝多文件技能（能力收缩，须逐项确认）。

### C. 意图构建器单轮产能上限 ≈ 6–8 节点，且失败轮**没有「为什么」**

> ✅ **2026-08-12 对账回填：候选修法①②③已由 RFC-273（Done 2026-08-10）逐条落地**——失败轮持久化 assistant 文本/最后消息类型/截断证据（`services/intent/turnEngine.ts`）、协议失败 scratch 默认保留 24h 由 GC 回收、INTENT.md 从共享常量生成分批指引。单轮产能上限本身是模型能力边界非缺陷。

- **形态**：要求一次产出覆盖 13 种节点的主工作流，连续 3 轮 `intent-envelope-missing`
  （415 / 465 / 459 秒，`exitCode: 0`，会话树里连一条 assistant 文本都没有）；退到 9 种节点
  仍撞 600 秒 `intent-run-timeout`。拆成「6 节点工作流」+「资源分批建」后稳定成功。
- **诊断面**：`intent_turns.content_json` 只有 `{"code":"intent-envelope-missing"}`；
  `stderrTail` 仅在非空时落库（这里 stderr 为空），`scratch_retained=0` 工作目录已删。UI 侧
  有「重试本轮」与完整事件树，但没有任何东西指向真实原因（输出超限 / 模型没收尾）。
- **候选修法**：①失败轮记录「本轮是否产生过 assistant 文本 / 最后一条消息类型」，把
  「读完 inventory 就停了」与「吐到一半被截断」分开；②`intent-envelope-missing` 时默认保留
  scratch 目录若干小时；③在 INTENT.md 里给出「单轮 op / 字节预算」的硬提示并鼓励分批提交。

### D. 工作组「零 delta」告警对**讨论型**工作组必然误报，且是硬编码英文

> ✅ **2026-08-12 对账回填：两条候选修法均已由 RFC-274（Done 2026-08-10）落地**——workgroup 全链携带 `files | discussion` 产出契约（discussion 不再探测/告警 zero-delta），平台房间消息改为 closed template + typed params 按查看者 locale 渲染（`services/workgroup/systemMessages.ts`）。

- `leaderWorker.ts:warnIfZeroDeltaDone` 只要有 assignment 完成且 canonical worktree 无变更
  就发告警。评审 / 讨论型工作组从不写文件 ⇒ 每次都报。
- 该消息（连同 `freeCollab.ts` / `engine.ts` 里的同类系统消息）**全部硬编码英文**，在 zh-CN
  界面里突兀。后端目前没有房间系统消息的 i18n 层，单独翻译一条会造成不一致。
- **候选修法**：①按工作组是否声明「产出为文件」决定是否检测（需要新的配置维度）；②把房间系统
  消息统一收进一张可翻译的消息表（跨 RFC 的基础设施改动）。

### E. 本机 DB 与迁移漂移，且启动期无漂移检测

> ✅ **2026-08-12 对账回填：候选修法已由 RFC-275（Done 2026-08-10）落地**——boot 在业务服务前核对完整 migration receipt hash/order/prefix 与物理 schema，漂移点名并拒绝启动（`db/schemaAdmission.ts`）。下文 F 条自述「E 修好后新暴露」即其生效证据。

- `mcp_runtime_test_turns` 缺 `raw_command_digest` 列（迁移 0125 里有；空库 `migrate` 后有），
  于是 RFC-238 的 MCP 运行时试跑在这台机器上 500（`SQLiteError: table … has no column named …`）。
  成因是 daemon 曾在该迁移文件仍在编辑中的工作树上启动过，drizzle 按序号记为已应用。
- 平台**启动期不做 schema 漂移检测**，漂移只会在功能被用到时炸成 500。
- **候选修法**：boot 时把 `__drizzle_migrations` 与实际表结构做一次轻量比对（或至少对每张表的
  列集合算指纹），不一致就明确报「DB 与迁移不一致，请恢复备份或重建」。

### F. RFC-238 的 MCP 运行时试跑在本机 `execution-identity-mismatch`（E 修好后新暴露）

把 E 的漂移列补回去之后，`POST /api/mcps/:id/runtime-test-sessions` 不再 500，但第一轮
即 `failed` / `execution-identity-mismatch`（stderr 仅 `AW_OPENCODE_FAILURE
execution-identity-mismatch`），会话以 `endReason: session-unusable` +
`continuationBlockedReason: session-store-missing` 收场。本机 opencode 1.18.14。

**关键对照**：同一台机器、同一个 opencode、同一个 runtime，**普通业务节点的 verified 路径
全绿**（本轮跑了 6 个任务、含 fanout 分片与子任务，全部 done）。所以这不是 RFC-224 冻结
校验对 1.18.x 的整体漂移，而是**系统 agent 链路（一次性私有 store）特有**的一处。与
audit-backlog 里已登记的 bug#8（Windows VM + 1.18.13，业务节点侧）形态相似但不是同一处，
排查时别把两者混为一谈。下一步同 bug#8：给 launcher child 的 stderr 插桩，定位到底是哪一层
校验（inventory / config digest / session digest）不匹配。

- ⏳ **RFC-284 T29 路 2 两条 latent 备忘（实证不可达，登记防前提漂移）**：①反查泛型的
  LIKE `%"<id>"%` 预过滤在「id 含 JSON 转义/非 ULID 字符」时理论上可漏检（matcher
  永不误报、只可能漏）——当前四域引用 id 恒为 `ulid()` 铸造（无用户可控非 ULID 入口），
  不可达；若未来任何引用域改用自由字符串 id，须同步复核 `resourceRefs.ts` 预过滤。
  ②`isOwnerNameUniqueViolation` 相对 skill.ts 旧正则少匹配 `skills.owner_user_id`
  单列形态——该形态无对应唯一索引（0118 是 COALESCE 表达式索引），死分支差异。

- ✅ **任务基线与仓库准备（2026-08-13 用户逐条拍板；用户裁定**并入 RFC-287 落地**，
  见其 §2 G5/G6/G7 与 design §9。本条保留为背景与实测锚，处置面以 287 为准）**：现状核实——路径模式已随 RFC-165 D3 全链路
  退役，本地仓走 `file://`；URL 模式启动时 `fetch --all --prune --tags` + 把基线分支快进到
  `origin/<branch>`（`gitRepoCache.ts:250` `syncBranchToRemote`，用 `update-ref` 不 checkout），
  **所以真实远端源的任务基线确实恒为远端最新**。两处缺口 + 一处结构事实：①`file://` 源的
  「远端」就是用户本机仓，其相对真正上游可能陈旧；②非 `file://` 源 **fetch 失败时只记
  warning 并继续用陈旧镜像**（`gitRepoCache.ts:501-518`；`file://` 源反而是硬失败）；
  ③**仓库物化发生在任务行落库之前**（task.ts:1402/1751 物化 vs :2255 insert），故启动失败
  不留任何任务记录，且启动 API 同步阻塞到工作树就绪。
  **用户拍板**：(a) `file://` **不对用户开放**（公开面拒绝；平台内部与测试通道保留——118 个
  测试/e2e 文件依赖它造仓）；(b) 基线同步失败 = **硬失败**，不再静默降级用陈旧镜像，但
  **先自己重试**；(c) 重试按**总容忍窗口**而非固定次数，默认 **60s 可配**（用户原话「1 分钟
  可能都不够」，指容忍窗口；一次正在推进的克隆不被打断，窗口只约束失败后还愿再试多久）；
  (d) 仅网络类失败重试，鉴权/仓库不存在/无权限/分支不存在立刻失败；(e) **仓库准备异步化**：
  任务行先落 `pending`、准备在后台，失败转 `failed` 且原因可见；同步段只留「填错了立刻告诉
  你」的校验（参数/权限/资源可用性/地址格式）；(f) **不新增任务状态**，复用 `pending`；
  (g) 定时任务与 webhook 触发**同一套语义**；(h) 重试语义 = **状态机语义**：重试作用于任务
  当前所处阶段，处在「准备仓库」就重试准备仓库。
  **落 RFC 时必须带能力影响清单逐项呈批**（三条收缩：本机仓直接跑任务的入口消失、网络抖动
  不再降级放行、启动 API 不再同步保证工作树就绪），并逐处复核被打破的不变量「有任务行就有
  工作树」——`worktreePath` 在 backend 有 519 个引用文件，GC 已有 `worktreePath === ''` 分支
  可作先例；另需定存量已注册 `file://` 仓与其定时任务的处置（继续可用 vs 全禁 + 迁移提示）。

- **runner stdout pump 里剩余两处「对同一行二次解析」未收进事件流**（RFC-297 D11 划出的边界，
  2026-08-13 登记）：`parseTerminalResultError`（`runtime/types.ts` 的可选方法，runner 与
  systemAgentRun 各调一次）与 `observeSystemEvent`（系统 agent 取证）。RFC-297 已把清单观测
  收进「driver 只做规范化 → 运行时无关 stage 消费」的事件流（`services/execution/eventPipeline.ts`），
  这两处按同一方向收编是自然的下一步：各自变成一个事件 kind + 一个 stage，pump 从此只解析一次。
  **本 RFC 刻意不动它们**——它们牵动节点成败判定（claude 清 exit 0 但 `result.is_error` 要判
  失败）与 RFC-237 的取证契约，混进来会让「清单看不见」这个用户可见问题的修复被无关风险拖住。
  接手前先确认 runner.ts 的并发改动已落停（RFC-297 落地期间该文件是另一位协作者的活跃战场）。

## RFC-287 G7 —— 未成功克隆的仓库身份行缺回收（B-F8，用户已拍板方向）

`ensureCachedRepoIdentity` 在克隆**之前**先登记 `cached_repos` 身份行（AC-11 的
重试要靠它找回来源），以 `last_fetched_at = 0` 标记「尚未取回内容」。若该 URL 永远
克隆不成功且用户放弃重试，这条空行没有任何回收机制——连续用不同的错误 URL 启动会
无限积累。每条只占一行 DB、不占磁盘，但会进 `/repos` 列表与 overview 计数。

**用户已拍板**：随任务终态回收（不做定时 GC、不做「只能手动删」）。

**落点更正（实测逼出）**：不能放在「准备失败」那一刻——准备失败只是任务进
`failed`，它随时可能被 AC-11 的「重试准备」拉起，而重试正是要靠
`tasks.cached_repo_id` 重建来源；在那里删会让重试撞 `cached-repo-not-found`
（实测 4 条用例连锁红）。正确时机是**任务真正离场**：`taskDelete` 与工作区 GC 的
既有清扫路径。

判据必须同时满足两条，缺一不可：
· `last_fetched_at === 0` —— 只删从未成功过的行；曾克隆成功的镜像（哪怕目录后来
失效）是别人的缓存，删掉等于替用户做主；
· 无其他引用 —— 复用 `refTaskCount` 那道守卫（RFC-287 T14 已给它补上
`tasks.cached_repo_id` 一面，此前只数 `task_repos`）。

## `e2e-webkit-nightly` 长期间歇红（2026-08-14 登记，非任何单条改动引入）

**现象**：cron（`schedule`，非 push）触发的 webkit e2e nightly 长期间歇失败，且**每次红在
不同的 spec、不同的分片**：

| 日期                  | 结论    | 失败用例                                                                                       |
| --------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| 12-25（手动派）       | success | 拆开之后第一次跑全：两个系统各 1,198 条；macOS 有一格第一次红过，见表后                        |
| 12-25 / 12-24         | 未跑    | macOS 的构建格没分到机器，见表后                                                               |
| 12-23 / 12-22         | failure | `rfc703-workflow-evaluations.spec.ts:184`，见表后                                              |
| 08-19                 | failure | `rfc244-task-operations.spec.ts:162/:267`（click 超时）+ `rfc294-…:491`（exitCode），shard 2/4 |
| 08-18                 | success | —                                                                                              |
| 08-17（两次）         | failure | `rfc250-*` / `rfc304-*` 四条 / **`rfc294-…:491`**，分片各不相同                                |
| 08-14                 | failure | `intent-builder.spec.ts:126` RFC-293 workbench（shard 1/4 + 2/4）                              |
| 08-13                 | failure | `rfc295-runtime-parameter-picker.spec.ts:132` Webhook Agent picker（1/4 + 3/4）                |
| 08-12                 | success | —                                                                                              |
| 08-11 / 08-10         | failure | 分片各不相同                                                                                   |
| 08-09 / 08-08 / 08-07 | success | —                                                                                              |

**2026-12-23 补记**：run 51359462985（12-23，`cf398df72`）与 51087777221（12-22，`3655e2b05`）都红在 `rfc703-workflow-evaluations.spec.ts:184`，首跑与重试都失败，每次停的位置不同：
12-23 两次都是按键等待超时（`:211`、`:272`），12-22 一次按键超时（`:224`）、一次等不到文字（`:331`）。看起来是慢，不是某一条断言坏了；chromium 的 `e2e-full-nightly` 在同一提交上全绿。owner 待定（RFC-703 的维护方），未修。

**2026-12-24 补记**：run 51607381400（`bb03060aa`）一条 WebKit 用例都没跑。macOS 的构建格排队没分到机器，以 0 步取消；测试作业等的是整个构建矩阵（`e2e-webkit-nightly.yml` 里 `needs['build-binary'].result == 'success'`），
Linux 的四格跟着跳过，尽管 Linux 的二进制已经构建好。12-17（50071197520）、12-18（50307603211）两晚相同。跨系统夜跑（`e2e-cross-os-nightly.yml`）的构建按系统拆成两个作业，没有这个问题。
改法：照样拆开，或把条件改成 `!cancelled()`，让缺二进制的那半在下载那一步自己红。工作流不归 RFC-294，由谁改待用户决定。

**2026-12-25 补记**：run 51800852594（12-25）又是同一形态，一条用例没跑。收口取证时另手动触发一次 51812072266（`5db8247e9`），macOS 的构建格连着三次尝试都没分到机器，Linux 的二进制每次都构建好了、测试照样跳过。
到这一天为止，2026-12-23 之后的提交在 WebKit 上没有结果。

**2026-12-25 补记（之二）**：`rfc703-workflow-evaluations.spec.ts:184` 在 Chromium 上也见到了一次：手动派的 `e2e-full-nightly` run 51900722774（`6d301c820`，Linux 分片 4/4）第一次失败、重试通过（38 秒），作业是绿的。停在 `:224`：15 秒里一直没有找到“Q2 · Case name”这个按钮，与 12-22 那次是同一行、同一个按钮。

**2026-12-25 已拆开（`ed137ac90`）**：两个系统各有自己的构建与分片，写法同跨系统夜跑，步骤没有改；没有 macOS 机器的那一晚，Linux 的四格照跑。`ci-playwright-runner-image.test.ts` 看着：夜跑里没有作业等着一个跨几个系统的作业成功。
这条夜跑没有指定过负责人（RFC-742 design §0.2），RFC-294 收口要它的证据，所以由收口的会话改了。
第一次照新写法跑的是手动派的 51833116559（`ed137ac90`），八格最后都过了。Linux 的 1,198 条里 1,119 条一次通过、5 条第二次才通过、74 条按设计不跑。macOS 是 1,120 条、4 条与 74 条；其中第 3、4 格第一次没分到机器，第 2 格第一次红过（`rfc319-memory-and-workgroup-ops.spec.ts:839` 的 MEM-X8 两次都失败，用例读得太早，`a8372f66f` 已改），重新排队后都通过。

那一次里第二次才过的，首次失败的原文如下；从前这类用例什么都没留下，`a8372f66f` 起四份端到端夜跑都会留下首次失败的报错与页面快照（trace 与录像仍只有第二次的）。
macOS 有五行，上面的数是四条：RES-43 出自第 2 格第一次整格红掉的那一次，重跑时它一次就过。

| 用例 | 系统 | 首次失败 |
| --- | --- | --- |
| `rfc319-skills-management.spec.ts:839`（RES-43） | macOS | 改了插件再离开，没有弹出“未保存”提醒；产品原因已证实，见本文“重新询问账号的那一刻……”一条 |
| `rfc319-workgroup-editor.spec.ts:450`（WG-10） | macOS | 选了人，别名一直是空的；同上 |
| `rfc319-event-center-views.spec.ts:716`（EVENT-29） | macOS | 语料里多出一个别的 spec 投递的仓库 `platform/api`；已登记过的原因第二次出现，见本文“三条端到端用例在 CI 上先红后绿”一条 |
| `rfc703-workflow-evaluations.spec.ts:184` | macOS | 点开“核对原始材料”之后等不到文字（:294）；上文已登记，每次停的位置不同 |
| `rfc294-webhook-runtime-failures-claude.spec.ts:50` | macOS | 两次超时的运行里，第一次没有留下“迟到的输出”。用例自己的问题：替身从自己启动的那一刻计时，启动慢了就在写出之前退出；`a8372f66f` 改成收到停止信号之后再写 |
| `canvas-wrapper-membership.spec.ts:151` | Linux | 拖进容器的节点没有入组；按代码同上 |
| `rfc229-workgroup-message-quotes.spec.ts:199` | Linux | 被引用的消息本应滚出视野，仍在视野里（:218） |
| `rfc319-intent-timeline-and-turns.spec.ts:1183`（INTENT-X4） | Linux | 点“回到最新”之后新一轮到达，时间线没有跟着滚（:1311） |
| `rfc372-mindmap.spec.ts:314` | Linux | 第 4999 个选项已选中却没有拿到焦点（:361） |
| `rfc396-graph-development.spec.ts:29` | Linux | “Save acceptance”15 秒里一直不可用；按钮有六个禁用条件，日志分不出是哪一个。同一条用例 2026-12-19（50490568320）也重试过一次，停在别处：列表框没有拿到焦点 |

**归属核实**：它出现在某个 commit 上只是因为定时跑取到了当时的 main HEAD，与谁推了什么
无关（`event=schedule`）。08-13 与 08-14 的失败用例毫无交集，排除「某条改动引入」。

**典型形态**：Playwright 的 `locator.click` 超时，call log 停在 `waiting for …` 且从未
`locator resolved`（元素压根没出现），或 resolved 之后 `element was detached from the DOM`
（重渲染竞态）。chromium 上同一批用例稳定绿——webkit 的渲染/事件时序更慢，本地几乎复现
不了（本地机器快，重渲染在点击之前就结束）。

**处置建议**（未做，需要专门一轮）：不要逐条加 timeout——那只是把偶发变稀。按
`docs/dev-gotchas.md` 里那条「CI-only 的 e2e 竞态多半是重渲染把元素从 DOM 摘下来」的判据，
逐个找出「点击前会触发列表/面板重渲染」的动作并补真同步点。RFC-287 T14 已按此法修过
`intent-builder.spec.ts:171` 的 chromium 侧（`2a286abc`），但 webkit 侧那次仍红且形态不同
（按钮从未出现，不是 detach），说明该 spec 至少还有第二个竞态未解。

**不属于任何进行中 RFC 的连带面**，不应计入其收官判据。

**2026-08-19 补一条反面教训（本条目正是为防它而立，我还是踩了）**：当晚红的三条里，
`rfc244-task-operations.spec.ts` 两条恰好落在**刚被虚拟化改写的任务列表**上
（`99faae98` VirtualList + `/tasks` 窗口化，2026-08-18 落地），断言面又正是 `aria-setsize`
与分页点击——看上去"指向明确"。但同一晚的第三条 `rfc294-…:491` **在 08-17 就红过**，
那时虚拟化还没落地；而 08-17 两次红的 spec 集合与 08-19 毫无交集。
**判据**：`event=schedule` 的 nightly 红，单晚的 spec 集合**不构成归因**——必须先与本表
历史比对、确认该 spec 是否在相关改动之前就红过，再谈"某条改动引入"。
按 commit 相邻性下结论，会把人派去查一段没问题的代码。

## `rfc098-commitpush-nonblocking` B1 用例 CI 间歇红（2026-08-14 登记；**未复现、根因未定、非 flaky-waiver**）

**现象**：`packages/backend/tests/rfc098-commitpush-nonblocking.test.ts` 的
`RFC-098 B1 … ready downstream node is dispatched WHILE the slow commit session runs`
在 CI **ubuntu shard 2/4** 单条红（run 31790944695，SHA `5337870e`）。macOS 同批绿。

**归属核实**：`5337870e` 与其父 `6e8c4f9f` 都是**纯 markdown**（RFC-288 文档），其父
`d482942f` 的 CI 是**绿**的 ⇒ 区间内无任何代码改动，排除「某条改动引入」。该文件最近一次
改动是 RFC-282 收尾 `17b9215b`，与当时进行中的工作无关。

**失败点是哪一条断言（重要）**：**不是**它的排序 oracle。`n2Start < commit0End` 与
「无 wait-timeout 标记」都通过了；红在 `:357` 的 `expect(commitRow!.status).toBe('done')`
拿到 `failed`。CI 日志对应
`WARN [scheduler.commit] git commit failed nodeRunId=01KZZW1A1T8YYNSS578YQ8AW5P stderr=`
——**stderr 为空**的 git commit 失败即「nothing to commit」（该提示走 stdout、exit 1）。
即：那一刻工作树里没有可提交的变更。

**已证伪的假设（否定结论比猜想值钱，别再走这条死路）**：曾假设「两次 commit 会话顺序
翻转——会话 1 抢先提交，把被断言的会话 0 饿成空提交」。本地变异实证**推翻**了它：

| 变异 | 配置                                                | 结果   |
| ---- | --------------------------------------------------- | ------ |
| A    | 关掉同步点 + 会话 0 握手后再慢 300ms、会话 1 零延迟 | 4 pass |
| A2   | 同上，会话 0 慢 **3000ms**                          | 4 pass |

若顺序真能翻转，A2 必红。它没红 ⇒ **两次 commit 会话实际是被串行化的**。据此写了一个
「会话 1 等工作树变干净」的握手修复，已**整体还原**——建立在错误因果上的修复会把间歇性
伪装成「已修」，比不修更糟。

**已核实的事实**：n1 的 commit 节点在库里是 **2 行**——容器行
（`rerun_cause='commit-push'`，`commitPushJson` 非空）+ 会话行
（`rerun_cause='commit-push-session'`，JSON 为空）。测试的 `commitPushJson !== null`
谓词能正确区分二者，所以 CI 上失败的**确实是容器行本身**，不是 `rows.find` 挑错了行。

**两个待验证方向（均未跑证，不得当作结论）**：

1. 同一 harness 目录（`aw-rfc098-cp-run-qZW7Dc`）在日志里 **n1 被 spawn 两次、commit 会话
   出现三次**。先查 `rerun_cause` 区分「会话重试」与「两个会话」——若是重试，「前一次已把
   变更提交掉，后一次自然 nothing to commit」就说得通，且与 A2 测出的串行化不矛盾。
2. **iso → wt 合并回写与 commit 会话的先后**：n1 的 cwd 是 iso 目录、commit 的 cwd 是 wt，
   中间隔一次合并回写。若 commit 跑在合并回写**之前**，wt 里当然没东西可提交——那不是
   「两个会话抢」而是「缺同步点」，修法完全不同。判据：失败那一刻 wt 里有没有 n1 的产物。

**处置原则**：不许拿「重跑就过了」当通过依据（`CLAUDE.md` §Test-with-every-change）；也
不要加 timeout——那只是把偶发变稀。需要带 RFC-098 / 装配线上下文的人跟一轮，或先在
CI 上加一次性诊断输出（失败时 dump `git status` 与该节点全部 node_run 行）。

**不属于任何进行中 RFC 的连带面**，不应计入其收官判据。

### 2026-08-20 补：**本地复现了**（推翻上面「未复现」那半，给出复现配方）

RFC-313 收官时在**分离 worktree**（`git worktree add --detach` 到自己的 commit，只含被
追踪内容）里跑 `gate:local`，该用例红在**同一条断言** `:357
expect(commitRow!.status).toBe('done')` → `failed`，与 2026-08-14 记录的 CI 形态逐字一致。

- **复现条件**：满载。`gate:local` 会把 backend 四个 shard 与 quality 车道（含 5 分钟的
  frontend 全量）并发跑满机器；同一文件**单独跑 3/3 稳定绿**。所以它不是「随机」，是
  **负载相关**——这条足以让下一个接手的人不必再从「间歇/随机」这个错误起点出发。
- **归属可排除**：本次提交（RFC-313）改的是 agent 线的重试预算与形状判定，而
  ①该用例零失败注入、任务以 `done` 收场 ⇒ `shouldRetry` 结构上不触发；②commit 会话由
  `maybeRunCommitPush` 直接铸行、**不经 attempt 循环**、不读任何重试预算。两条都不可达
  ⇒ 与上面「纯 markdown 提交也红」互为佐证：该失败与代码改动无关。
- **对上面「待验证方向 1」的直接推进**：既然是负载相关，「n1 被 spawn 两次」更像是超时后
  的重派而非会话重试。下一步建议按 §处置原则 里那条一次性诊断做——失败时 dump `git
status` 与该节点全部 node_run 行（含 `rerun_cause`），一次就能在方向 1 与方向 2
  （缺同步点）之间分出胜负。

### 2026-08-20 再补：链上**确实有**「先探后用」的两步式，窗口已定位到 file:line

由并发 session 提示去查的（他们刚治好一条同形的端口竞态：症状是语义离谱的响应码而非
`EADDRINUSE`，且「负载高才现形、单跑必绿」）。**这条提醒纠正了我上一段的表述重心**：
「负载相关」不是「环境慢」的证据，恰恰是**存在窗口的竞态**的特征——把它读成环境问题
会把下一个人引回死路。

**窗口（源码核实，非猜测）**：`maybeRunCommitPush` 的顺序是
①`services/scheduler.ts:2146` `git status --porcelain` 探脏 → `:2154` 干净就 `continue`；
②中间**跑掉一整个 commit-message agent 会话**（时长只受节点超时约束；在本用例里它是
桩里那个自旋等 `started-n2` 标记、上限 10s 的握手，见测试 `:86-95`）；
③`modules/source-control/application/repositoryCommit.ts:229` 才真正 `git commit`，
且**提交前不再复检**工作树是否仍脏。②的时长就是窗口宽度——**负载越重窗口越宽**。

**为什么与已证伪的 A2 不矛盾**：A2 是「**关掉同步点** + 会话 0 靠 delay 变慢」。关掉同步点
后会话 0 不会被**停在窗口中间**，窗口自然小；而真实红态的配置是同步点**开着**的
（`CP_COMMIT_WAIT_FOR_AGENT='n2'` + 10s 上限），会话 0 停在②里等 n2 起来，同时 n2 的完成
又会触发**第二个** commit 会话（`CP_COMMIT_DELAYS[1]=1500`）。A2 从未覆盖这个变体。

**还有一处独立缺陷（不解决竞态也该修）**：git 的「nothing to commit」是 **exit 1 +
提示走 stdout + stderr 为空**，而 `repositoryCommit.ts:236` 只判 `exitCode !== 0` 就一律
按硬失败处置 ⇒ 一次良性的空提交被报成 `git commit failed`（正是 CI 日志里那条
`stderr=` 为空的 WARN）。对**自动**提交推送而言「没东西可提交」本就不是错误。

**这条 git 行为的复现命令（2026-08-19 实测，别再重推一遍）**：

```sh
d=$(mktemp -d); cd "$d"; git init -q .; git config user.email t@t; git config user.name t
echo x > a.txt; git add a.txt; git commit -q -m first
git commit -m empty 2>/tmp/e.err 1>/tmp/e.out; echo "exit=$?"   # exit=1
wc -c < /tmp/e.err        # 0 ← stderr 确实为空
head -2 /tmp/e.out        # On branch main / nothing to commit, working tree clean
```

**必须用文件捕获，别用 `2>&1 1>/dev/null | wc -c` 那个顺手写法**：zsh 的 MULTIOS 会让它把
**stdout 也漏进管道**，于是「stderr 字节数」量出 53 而不是 0，看起来像是推翻了上面的结论。
我第一版复现命令就是这么写的，跑出 53 才发现说谎的是命令不是事实（bash 下行为又不同，
所以这个坑跨 shell 不一致、更该避开）。

**但「单修这条即可止血、与竞态修法互不冲突」这个判断有异议，接手前先读**（2026-08-19，
由 RFC-310 session 提出，本条原作者与转述者均认同其分量）：把 `exitCode=1 + 空 stderr`
判成 no-op，与「commit 前复检工作树」**是同一个决策的两半**。单修前者确实能降级这条间歇
红，**但它同时把「我以为有东西要提交、结果没有」从可见变成不可见——而那正是竞态留下的
唯一痕迹**。若竞态的正解是「commit 前重新 `status --porcelain`，仍干净就明确走 no-op
分支」，那么 `:236` 那条判断根本不该放行空提交，而是**应当永远不被触发**。结论：这两条
宜由**同一个人在同一刀里**决定，接手竞态的人顺带处置 `:236` 才是对的形状；单独把 `:236`
改成 no-op 属于**以牺牲可观测性换绿**，不推荐作为独立动作。

**决定性实验（未跑，留给接手的人）**：保留同步点、把会话 1 的延迟从 1500ms 调到 0，
并在 `git commit` 前后各打一次 `git status --porcelain` + `git log -1`。若会话 0 报的
「nothing to commit」发生在会话 1 已提交之后，本节机理即坐实。

## `unified system mock gateway` 的 npm 用例在 CI 上 30s 超时（2026-08-20 首见，1 次）

**现象**：`packages/system-mocks` 的
`unified system mock gateway > serves installable npm and PyPI artifacts plus the PlantUML renderer contract`
在 CI 的「Lint + Typecheck + Format + Shared + system mock tests」格红，报
`error: npm timed out after 30000ms`（`packages/system-mocks/src/core/process.ts:36`）。
run 32281928236，SHA `1e12aaad`。该用例会 **spawn 真实 `npm`** 打本地 mock registry。

**归属已排除（同码不同果）**：`1e12aaad` 是 RFC-313（agent 线重试预算 / 形状判定 +
shared prompt/config + 前端设置项），与 npm / PyPI / PlantUML 零接触；本地 33 pass；
该格在此前 7 次 main run 全绿；而**含同一 commit** 的后继提交 `40d75558`
（run 32283591822）该格**恢复绿**。同一份代码两种结果 ⇒ 环境因素，不是代码回归。

**待观察**：目前仅 1 次，不足以定性。若再现，先看是 `npm` 自身握手慢还是 mock gateway
起得慢——两者的修法不同（前者抬 `timeoutMs` / 加 `--prefer-offline`，后者是就绪探测缺失）。
在此之前**不要**盲目抬超时：那只会把偶发变稀，与本文件对 rfc098 的同款处置原则一致。

## `worktree-submodule-init` 的 `beforeEach` 会超时（2026-08-14 登记，非本轮改动引入）

**现象**：`RUN_GIT_NETWORK=1` 且与另外 3 个网络门控套件**同进程**跑时，
`createWorktree RFC-034 submodule init > worktree on parent w/ .gitmodules populates submodule
dir (mode=auto)` 间歇失败，报的却是 `afterEach` 的 `TypeError: path must be a string`
——真因在紧邻的一行提示里：`a beforeEach/afterEach hook timed out for this test`。
`beforeEach`（`:44`）超时后 `appHome` 从未被赋值，`afterEach`（`:89`）的
`rmSync(appHome)` 于是拿到 `undefined`。**报出来的错完全不是真因**，这是这条最费时间
的地方。

**归属**：该文件最近两次提交是 `8859a671` / `122abef9`，都不属于 RFC-287；单跑该文件
4/4 稳定绿，只在多套件同进程时抖。`beforeEach` 里要连做 `git init` + `submodule add`

- `clone --bare` 若干次真实 git 操作，共享进程下与其他套件的 git 抢 I/O 就会顶到默认
  5s 钩子超时。

**处置建议**（未做）：①给该 `beforeEach` 显式抬钩子超时（bun:test 的第三参数），
或②把夹具构建挪到 `beforeAll` 只做一次（各用例只读该夹具，不需要每例重建）。
顺带把 `afterEach` 的两处 `rmSync` 改成先判 `!== undefined` ——那样 `beforeEach` 失败时
报的就是真因而不是一个误导性的 TypeError。

**方法教训**（已同步 `docs/dev-gotchas.md`）：看到 `afterEach` 报 TypeError 时，先往上
找有没有 `hook timed out` —— 清理钩子的报错常常只是前置钩子失败的**次生现象**。

---

## ~~RFC-165 boot healer 与 RFC-287 G5 的方向冲突~~（RFC-287 三轮实现门 AC 对账挖出，RFC-735 处置）

**处置（2026-12-23，RFC-735）**：启动时的改写早已不在——RFC-395 把它移进版本升级的数据搬迁（规则 `integration/boot-scheduled-payload`，
`packages/backend/src/modules/integration/infrastructure/migration/scheduledPayloadRule.ts`），启动不再动任何定时任务。服务里留下的那份副本只有测试在调，
RFC-735 删掉它、它的端口操作与只为它存在的用例。以下是当时的记录。

`healScheduledLaunchPayloads`（`packages/backend/src/services/scheduledTasks.ts:780` 起，
RFC-165 §9 的一次性 boot healer）每次 boot 都把遗留的 path-mode 定时任务 payload
用 `pathToFileURL` **改写成 `file://` 形态**。它写于 RFC-165，当时 `file://` 是一等
公民、这个改写忠实保留了本地仓（含未推送分支）。

RFC-287 G5 之后，`file://` 在**运行两面**（启动来源汇流点 `resolveRepoSourceSingle`

- 镜像刷新 `refreshCachedRepo`）一律被拒。于是 healer 现在的净效果是：**把一批本来
  就跑不动的行，改写成另一种同样跑不动的形态**——「出厂即死」。它既不再帮任何人，也
  不会主动伤人（那些行本来也起不来），但留着会让后来者以为 `file://` 仍是受支持的
  目标形态。

**为什么本轮不动**：①2026-08-13 拍板「存量为零、不做 grandfather」，动它的收益面是
空集；②healer 对已是 v2-clean 的 payload 早退（`:875`），而 `file://` 行正是 v2-clean，
所以任何「反向 healer」都不能沿用那段控制流，是独立的一块活；③它属于 RFC-165 的面，
不在 RFC-287 的改动范围内，顺手改会把两个 RFC 的回归面搅在一起。

**建议处置**（另案）：确认线上确无 path-mode 存量后**直接删除该 healer**（仓规「删除
优于 deprecate」），连同它的测试 `rfc165-scheduled-heal.test.ts` / `rfc248-scheduled-
payload-heal.test.ts` 里只为它存在的用例一起清。删除前先跑一遍「存量行计数」确认为零。

**判据**：`design/RFC-287-scheduler-assembly-convergence/design.md` §10.7 尾部已把
「一次性显式禁用 healer」标注为**设计期设想、未落地**；接手者不要照那句去补状态机。

---

## SIGKILL 落在仓库准备窗口内的两条不收敛窗口（RFC-287 三轮实现门并发面，未做）

G7 把仓库准备变成任务的第 0 步之后，出现一段新的「任务行已在、工作树还没有、后台正
跑 git」窗口。**优雅停机与用户取消已经修好**（信号穿透到子模块同步、abort 判 reason、
租约在每条出口归还——见 RFC-287 三轮门那几笔）。剩下**只在 SIGKILL / 断电**下成立的
两条，都需要设计决策，故未在本 RFC 内动：

### ① 准备的「所有权」没有持久化 ⇒ boot 后杀不掉遗留的 git

合成 `__repo_prep__` 行 mint 时**不记 pid**（`services/task.ts` 的 `mintNodeRun` 调用处），
而 `spawnGit` 因为要支持 timeout/signal 是以**独立进程组**运行的。对 daemon PID 执行
SIGKILL 时 controller / timeout / finally 一起消失，git 子进程继续跑；boot reap 看到
`pid=NULL`，`killStaleRunProcessTree` 直接返回 `no-pid`，却仍把行改成 interrupted。
于是**重试可能在旧 child 还在写的时候开始第二次克隆**。

**处置方向**（需拍板）：给准备行落 pid（新增写点，或复用 node_runs 既有 pid 列）+ boot
reap 对它走与 agent 行同款的 reap-proof 流程。代价是准备段要多一次 DB 写，且 pid 在
warm/cold 两条路径上的归属需要界定（`runGit` 目前不回传 pid）。

### ② worktree 已建、回填未提交 ⇒ 目录+分支成孤儿，且重试必然失败

`git worktree add` 成功之后、回填事务提交之前被 SIGKILL：磁盘上已有
`{appHome}/worktrees/<repoSlug>/<taskId>` 与 `agent-workflow/<taskId>` 分支，而 DB 里
仍是 `worktreePath=''`。后果三条：

- `runWorktreeOrphanGc` 按 taskId 是否存在判锚定 ⇒ **永远跳过**（任务行在）；
- `runWorktreeGc` 因 DB 路径为空 ⇒ skip；
- AC-11 重试用同一个 taskId 再跑 `worktree add -b agent-workflow/<taskId>` ⇒ 确定撞
  现存路径/分支并再次失败，且该 git 报错不在可重试分类里。

**处置方向**（需拍板）：要么让准备段的 `worktree add` 对「路径/分支已存在且属于本
taskId」幂等领养，要么在准备重跑前先做一次定向清理。前者更贴「重试作用于当前阶段」，
但改的是全仓共用的建树语义，影响面需单独评估。

**已修的部分（勿重复登记）**：`.partial-<ULID>` 半成品镜像目录的回收已落地
（`services/gc.ts` 的 `runPartialCloneGc`，挂在每小时 GC 上，按 24h 年龄判据）——它此前
**只有生产者、零消费者**，本 session 在真实 home 里实测到 13 个堆积。

---

## `runGit` 空 cwd 护栏：设计写死、从未实现（RFC-287 五轮门，用户拍板降级）

`design/RFC-287-scheduler-assembly-convergence/design.md` §10.9 写死了「`runGit` 见空
cwd 直接返回合成的 `exitCode!==0` 而不 spawn」。**它从未落地**——`util/git.ts` 至今是
裸 `['-C', cwd, ...args]`，无守卫、无测试。

**连续三轮审计都构造不出可达伤害**（这是不补实现的依据，不是没查）：G7 之后「空
`worktreePath`」从罕见终态变成常态，于是逐个扫了所有能把它喂进 git 的面——
`isGitWorkTree` 先 `existsSync('')===false` 直接返回不 spawn；`gc.ts` 的两处、
`worktreeBackup.ts`、`structuralDiff/service.ts`、`taskDelete.ts`、snapshot-refs 各自被
`!== ''` / `existsSync` / `isAbsolute` / null-`baseCommit` 拦在前面。实测
`git -C "" rev-parse --show-toplevel` 在 daemon cwd 下确实成功（退出码 0），但没有一条
生产路径能走到它。

**用户口径（2026-08-15）：降级 backlog、改文档，不补实现。** 理由是现在新增一个失败面
与 C3b 刚把清理路径统一成「吞掉 + warn」的方向相反。design §10.9d 已按「设计期设想、
未落地」显式标注。

**若将来要做**：按其自述形态实现成纯 `exitCode!==0` 合成（不抛），并同批给所有既有调用
面加回归——否则会把一批今天靠早退兜住的路径变成新的失败分支。

- ⏳ **仓里 43 张 `*-win32.png` 视觉基线没有任何 CI 会比对**（2026-08-20 查证，RFC-311 收口时销账转出）。
  判据：`visual-regression-nightly.yml` 是 `runs-on: ubuntu-24.04` **独跑**；`windows-platform.yml` 跑的是
  win32 ACL 后端测试，不含视觉套件；`grep -rn "win32" .github/workflows/` 无任何快照比对调用点。
  也就是说这些基线是**无人比对的存量产物**——刷新它们不改变任何门禁结果，而它们过期时也不会有人知道。
  两条路：①给 Windows 加一条视觉 job（成本是 runner 时间 + 又一份要维护的基线）；②删掉这 43 张并在
  `playwright.config.ts` 里把 win32 排除掉，让"没有基线"成为显式事实而不是沉默的存量。
  **这是仓级取舍，不属于任何单个 RFC**，故登记在此。RFC-311 原本挂着「刷 win32 基线」一项，据此销账。

- ⏳ **RFC-310 的验证程序 `repo:<path>` 在 Windows 上不可执行——需要一套解释器策略**（2026-08-20 查证，
  RFC-310 windows 腿定位时转出）。判据：`modules/development-automation/infrastructure/verificationRunner.ts`
  的 `createRepoScriptResolver` 把 `repo:<相对路径>` 解析成 workspace 内绝对路径后返回 `argv: [abs]`
  ——**直接 spawn，不带解释器**。POSIX 上靠 shebang 生效；Windows 没有 shebang 语义，`.sh` 根本不可执行
  （只有 `.exe`/`.bat`/`.cmd` 能这么起）。实证：RFC-310 的全旅程 E2E 在 windows 上走到
  `selected.kind = 'run-verification'` 之后就停住不动（决策轨迹实测，mission 停在同一 revision、
  同一 `upload-fulfillment-pending` hold，首跑与 retry 一致）。
  三条路：①profile 里显式声明解释器（`interpreterRef` / argv 前缀），跨平台但要动 schema 与既有 profile；
  ②Windows 上按 shebang 找 bash（本仓已有「从 git 推导 bash」的既成做法，见 dev-gotchas §跨平台），
  隐式但不改契约；③明确声明验证程序是 POSIX-only 能力，在文档与 UI 上说清楚。
  **这是产品能力取舍，需要用户裁决**，故未自行选路。相关的 E2E-B 已带着这条判据在 win32 上停跑
  （解除条件写在 `e2e/rfc310-digital-employee-journey.spec.ts` 顶部）；同 shard 的 E2E-A 在 windows 上是绿的。

## 存量 type package descriptor 与新必填字段的断层（2026-08-23 实测，RFC-310 相关）

> **发现者不是该 RFC 的作者**——这两条是排查「`bun dev` 起不来」时顺带量到的，写在这里
> 供 RFC-310 的 frozen-type-package 修复参考（对方已有 repro：commit `218ae46f0`
> _"test(dev): reproduce unparseable frozen type package"_）。**未改动任何相关生产代码。**

- **症状**：daemon 启动即退出（exit 1），zod 报
  `authoringManifest.workItems[1].humanReview.planningRoleRef / planningSlotRef: Required`。
  三条 ready 行一条都出不来。
- **坏数据位置**：`~/.agent-workflow/db.sqlite` 的 `employee_type_packages.descriptor_json`。
  本机 7 个修订里 **rev 4–7 缺这两个字段**；rev 1–3 不受影响（它们根本没有 `humanReview`）。
  即：`humanReview` 先落地，`planningRoleRef` / `planningSlotRef` 是后来才加的必填字段，
  中间那批已冻结的 descriptor 卡在断层里。
- **代码侧是对的**：内置包 `modules/development-automation/composition/employeeTypePackage.ts`
  对同一个 `analyze-implement` / `review-implementation-plan` 工作项声明的正是
  `planningRoleRef: 'planning'` / `planningSlotRef: 'plan'`——所以**全新 DB 不会复现**，
  只有带着存量行的开发机会撞。
- **本机已做的临时处置**（仅数据，未动代码）：备份 `db.sqlite` 后按内置包的取值回填那 4 行，
  daemon 恢复正常。这只是单机解封，**不是修复**——真正的修法是类型包升级 / 迁移路径要能
  处理「字段变必填之前写入的 descriptor」。

### 由此暴露的一个结构性测试盲区（不限于 RFC-310）

**CI 永远用全新临时 DB，结构上碰不到存量旧行**，所以「CI 全绿 + `bun dev` 起不来」是可
复现的常态，而不是偶发。同批实测：`973793228` 的 CI 里 3552 个后端用例只红 1 个，且红的
不是这条——启动路径对**旧形状持久化数据**的容忍度，当前没有任何用例在守。

- **建议的守卫形态**：一条「拿旧形状 descriptor（缺后加的必填字段）启动」的用例，
  或更通用的「schema 新增必填字段时，必须同批给出存量行的迁移 / 兼容路径」检查。
- 这与 `docs/dev-gotchas.md` 反复讲的是同一族：**空的 / 全新的语料让守卫零预言力**——
  那边是「扫描扫到 0 个文件」，这边是「测试库里没有一行旧数据」。

## ~~记忆→技能融合在真实 agent 下**必然失败**：结果清单被隔离 merge-back 丢弃~~（2026-08-24 实测挖出，**同日 RFC-319 B29 已修**）

> **状态：已修。** 用户拍板在 RFC-319 内直接修。修法与下文「候选修法」一致，外加一处：
> 名册的路径文法 `taskPlatformInputPaths.ts` 的 `ALLOWED_ROOTS` 是**封闭集**，原本只放行
> `PLATFORM_INPUTS_DIR` / `PLATFORM_PIPELINE_DIR`，所以光在 `fusion.ts` 传路径会被判
> `task-platform-input-paths-invalid`——`PLATFORM_FUSION_DIR` 一并入册。
> 防护两层：`packages/backend/tests/rfc319-fusion-manifest-merge-back.test.ts`（快判据，
> 不依赖运行时）+ `e2e/fusion-lifecycle.spec.ts`（真实 agent 跑完整条链）。
> 变异实证：抽掉那两行 `platformInputPaths`，单测与 e2e **双双转红**。
> 下面的根因链原样保留——它是这类缺陷的形态说明，`.agent-workflow/` 下还有别的读写两端待对照。

**症状**：任何一次由真实 agent 执行的融合，最终都停在
`fusion-failed: agent did not write the fusion result manifest`。融合是产品里唯一
一条会**改写托管技能正文并递增版本**的链路，这条缺陷让它整条不可用。

**根因链**（每一环都可复跑）：

1. merger 节点和其它 agent 节点一样跑在**逐节点隔离工作树**里——
   `<home>/iso/<taskId>/<nodeRunId>`（`services/nodeIsolation.ts:173`
   `isoWorktreePathFor`）。daemon 日志里 `spawning agent runtime … cwd=…/iso/…`。
2. 产品自己的契约要求 merger 把结果清单写进
   `.agent-workflow/fusion/result.json`（`services/fusion.ts:216-219` 的
   `MERGER_BODY` 第 3 步）。
3. 平台的工作区排除档把整个 `.agent-workflow/` 写进工作树的 git ignore
   （`modules/source-control/domain/workspaceExcludeProfile.ts:28`
   `gitignoreDirectoryRule(PLATFORM_WORKSPACE_DIR)`）。实测
   `git check-ignore -v .agent-workflow/fusion/result.json` →
   `.git/agent-workflow/excludes/v1:3:/.agent-workflow/`。
4. 逐节点 merge-back 是 **git 驱动**的，被 ignore 的路径不会被带回；唯一的逃生门是
   force-include 名册 `forcedPortPathsForTask`（`services/portArtifacts.ts:535`），
   它只收 `tasks.platform_input_paths_json` 与端口归档条目——而
   `services/fusion.ts:645` 的 `startTask` **没有**传 `platformInputPaths`。
5. 于是 `reconcileFusion`（`services/fusion.ts:753-760`）在
   `task.worktreePath` 下找不到清单，判 fail。注意它在检查前会调用
   `ensureBoundPlatformWorkspaceDirectory` **创建那个空目录**——所以事后看现场会
   看到 `.agent-workflow/fusion/` 存在但为空，容易误判成「agent 写了又被删」。

**同一次运行里的对照证据**（这是最有说服力的一条）：stub agent 在**同一个目录**里
既改了 `SKILL.md` 又写了清单；merge 回来的工作树里 `SKILL.md` 的改动**在**
（`## Fused by the e2e stub` + `- fused <memoryId>`），清单**不在**。差别只有一个：
后者被 ignore 了。

**为什么现有测试照不出来**：`packages/backend/tests/fusion-engine.test.ts:325-345`
把清单**直接写进 `task.worktreePath`** 并把任务行强制置为 `done`，从不跨越隔离边界。
它验的是 reconcile 之后的逻辑，不是 agent → 框架这一段。这正是 RFC-319 立项要找的
那类「缝隙上没有防护」。

**修法（已落地）**：`services/fusion.ts` 的两处 `startTask`
（初次 645、re-run 1606）加 `platformInputPaths: [PLATFORM_FUSION_MANIFEST]`——
它们本来就带 `internalSource`（`space_kind='internal'`），正好满足
`services/task.ts:2483` 对该名册的准入条件。回归防护应当是**跨隔离边界**的，
即用真实 agent 跑完一次融合（`e2e` 的 `fusion` stub 模式已具备该能力），
而不是再加一条直接写 worktree 的单测——那种写法正是这次漏掉它的原因。

**影响面待确认（同形隐患，未追）**：凡是「agent 把结果写进 `.agent-workflow/` 由
框架回读」的链路都可能同形。`PLATFORM_RUNS_DIR` / `PLATFORM_PIPELINE_DIR` /
`PLATFORM_REQUIREMENTS_DIR` 各自的读写两端需要逐条对照，确认它们要么不跨隔离边界，
要么已进 force-include 名册。

## 跨节点澄清提交后的落点不一致（RFC-319 B58 实测，2026-08-25）

同一条 cross-clarify 用例，**提交后停在哪一屏在不同环境下不一样**：本机每次都留在澄清详情页
（多源等待横幅就地渲染）；2026-08-25 的 CI（macOS，Playwright shard 1/2，run 32797…）trace 里的
页面快照是**任务详情页**，即那次走了跳转分支。

机制上两条路都存在且都是有意为之：`packages/frontend/src/routes/clarify.detail.tsx:481-487` 里，
提交响应是 `designer-waiting` 时把 pending 存进 `crossWaiting` 并**留在原地**，否则沿用
self-clarify 的旧行为「跳回任务详情」。所以落点取决于**提交那一刻服务端算出的多源就绪状态**，
而那受兄弟轮次的时序影响。

未决问题（留给该域的人判）：

1. 这个落点算不算用户面契约？「答完一家之后停在哪」直接决定人看不看得到「还差谁」那条提示——
   跳走了就看不到，得自己想起来回去翻。
2. 若算契约，应统一到哪一边（cross 一律留在原地？还是一律跳回任务详情并把提示搬到那一屏）？

E2E 侧的现状：`e2e/cross-clarify-multi-source.spec.ts` 已不再断言落点，改为**显式回访**该页再断言
「横幅点名还差谁」——那句承诺与落点无关，两条路上都成立。落点本身没有任何用例锁定。

## wrapper-fanout 内层节点收不到 clarify 邀请（per-shard clarify 自 RFC-060 PR-D 推迟至今未接线）

RFC-319 B62 实测：把 `clarify` 节点接到 `wrapper-fanout` 的内层 `agent-single` 上，工作流**能过静态校验**、
三个分片也都正常跑完，但渲染出来的提示词里**根本没有 clarify 邀请**——三份 `promptText` 只列了 `design`
输出端口，于是一轮 clarify 都不会被 mint，任务直接 `done`。也就是说「fan-out 的某个分片想反问」这条产品
路径目前是**静默不可达**的：不报错、不校验失败，只是问不出来。

与 `e2e/clarify.spec.ts:442-450` 那段被 `test.describe.skip` 的旧用例注释一致——per-shard clarify 从
RFC-060 PR-D 推迟到 PR-D2，至今未落地。

现状与影响面：

- 分片切换器（HUMAN-15）本身**是活的**，只是只能经**工作组** worker park 触达（`askingShardKey` 是任务卡 id、
  `WG_CLARIFY_NODE_ID` 全组共用）。正向覆盖见 `e2e/clarify-shard-switcher.spec.ts`。
- 工作流侧：validator 允许这样连线，用户会以为配好了。**要么接线，要么在校验期就明确拒绝并给出理由**——
  当前这种「能连、能跑、就是永远不问」是最难排查的一档。

留给 RFC-060 后续波次判定。

## RFC-319 B70 起草期撞到的三条用户面缺陷（2026-08-25，均未写成断言）

三条都**没有**写进 e2e 断言——把 bug 锁进测试等于把它固化。逐条给了 `file:line`，行号按 `origin/main`。

1. **清理一条孤儿 sidecar 会把草稿里的分支端口声明整体归零。** `removeOrphanOutputSidecars`
   （`packages/backend/src/services/agent-ports.ts:424-447`）的返回值里**没有 `branchPorts`**，
   而 `OutputsEditor.cleanupOrphan → emit`（`packages/frontend/src/components/OutputsEditor.tsx:81-83, 97-99`）
   把它当 `undefined` 一路传给 `onChange`。净效果：清理任意一条孤儿映射后，卡片上的「branch port」标记
   当场全部消失。这一次保存靠 `JSON.stringify` 丢掉 `undefined` + 后端 sparse-patch 语义侥幸没清库，但
   用户接着再动任何一个分支开关，PUT 就会带上一个不含原有声明的新数组，把分支端口声明**永久覆盖掉**。
2. **记忆表单 repo 档的下拉每一行都是空白。** `MemoryDialogShell.tsx:34-38` 把 `/api/cached-repos` 的行
   声明成 `{id,url,localPath}`、`:194-196` 取 `r.url` 当标签；而 RFC-204 早已把明文 `url` 从 wire 上摘掉，
   服务端只回 `urlRedacted`（`packages/shared/src/schemas/cachedRepo.ts:15`、
   `packages/backend/src/services/gitRepoCache.ts:353-359`）。全仓只剩这一个消费方还在读 `url`。
   用户后果：给 repo 挂记忆时只能靠位置盲选。
3. **`?focus=` 是个空载参数，「在审批队列中打开」实际落在 All Approved。** `routes/memory.tsx:54-61` 只把
   `focus` 透传，全仓**没有任何组件消费 `search.focus`**；且 `CandidatesList.tsx:55` 用 `search={{ focus }}`
   **整体替换**了 search，`tab` 因而回落到默认值。深链既不进审批队列，也不滚动/高亮那条候选。
   MEM-33 因此只锁「链接带对了 memoryId、点开不白屏、参数不被 `validateSearch` 吃掉」。

## RFC-319 B72 起草期撞到的产品缺陷（2026-08-25，均未写成断言）

行号按 `origin/main`。凡「未写成断言」的都是同一个理由：把缺陷锁进测试等于把它固化。

1. **`read` 档在工作组域拿到一个死按钮。** `workgroups.detail.tsx` 的权限入口挂 `canManageAcl`
   （纯方法级权限点），而承载面板的 Dialog 仍挂 `canUpdate`（= 权限点 ∧ `resourceAccess.canEdit`）。
   于是 `read` 档看得见「Permissions」按钮，点下去什么都不弹。`workflows.edit.tsx:1263 / 1294` 是同一形状；
   `agents / mcps / plugins / skills` 走 `AclDialogButton`（自带 Dialog）没有这个问题。
   两个修法：把 Dialog 也降到 `canManageAcl`（推荐），或把按钮升回 `canUpdate`（会撞 `rfc099-ownership-acl.spec.ts`）。
2. **MCP 探测的 stdio stderr 采集在失败路径上完全失效。** `services/mcpProbe.ts:477` 的 `stderrBuf` 活在
   `defaultOpenClient` 的闭包里，只通过 `:570` 构造的客户端对象暴露；而 connect / handshake 失败时
   `openClient` 在 `:636` 直接抛，那个对象根本没被构造，于是 `:235` 的 `client?.capturedStderr() ?? ''`
   恒为空串。实测：`crash` 档子进程明明往 stderr 写了东西，界面只剩 `MCP error -32000: Connection closed`。
   **最需要 stderr 的那一档恰好没有**，而 `:22` 的文件头注释与 `errorDetail` 的设计都明文承诺会带上它。
3. **数字员工的作用域摘要写死中文且暴露裸 ULID。** `authoringService.ts:2766` 调
   `summarizeWorkScope(encodedScope, 'zh-CN')`——locale 硬编码；`employeeTypePackage.ts:3018-3030`
   对 repository / repository-group 直接拼 `仓库：${repositoryId}`。英文 UI 的用户在员工卡片上看到的
   就是一行中文 + 一串 ULID，无法辨认自己选的是哪个仓库/组。
4. **`retireTool` 零校验，且能把已停用的工具绑进新岗位模板。** `authoringService.ts:1818-1821` 只做
   `#exactTool` + `retireTool`。`getToolRevision`（`sqliteAuthoringStore.ts:195-206`）不看 `retiredAt`，
   而 `listTools`（`:333-348`）才过滤——所以在跑的案例不会断（危害小于直觉），但 `#validateBinding`
   （`authoringService.ts:1839-1840`）同样走 `#toolRevision`，于是**经 API 仍可把已停用的工具绑进新模板**，
   而 UI 因为 `listTools` 过滤根本看不到它。停用时也零提示。
5. **`development` system-mock stub 没跟上 RFC-318 v2 工具合同，连带一条空洞绿。** v2 执行路径组的
   prompt 是 `… INPUT_JSON` + 普通 workflow-output 端口（`digitalEmployeeExecution.ts:195-215`），
   而 stub 只认 RFC-310 老协议的 `<agent-result nonce="…">` 帧（`mode-development.ts:68-81, :142-158`）。
   实测 `analyze-implement` 每轮都失败重试：`stub-development-agent: prompt is missing the RFC-310
agent-result identity`。**而 `rfc310-digital-employee-journey.spec.ts` 的
   `body and repository-bound files enter a stateful employee case and the unified task list` 一直是绿的**
   ——它对时间线只断言「第一步存在」（那是 `prepare-materials` 这个平台节点），从未断言
   `analyze-implement` 轮次成功。属 RFC-319 §1.1① 的「空洞绿」。
6. **`SubmoduleBadge` 的「有子模块但从未同步」与「同步成功」在可见文案上无法区分。**
   `repos.submodule.labelOk` 与 `labelPending` 都是 `'has submodule'`，只有 `title` 与 chip 颜色不同，
   且 pending 那一支**没有 `data-testid`**（`SubmoduleBadge.tsx:42-49`，另两支都有）。RFC-210 当初把
   pending 从绿改成中性正是为了不再「宣称一次没发生过的成功」，但文案没跟着改。
7. **`main.spec.ts:570-573` 的注释与产品实际打架。** 那里写「批量导入现在也拒 `file://`」，但
   `StartBatchImportRequestSchema`（`shared/src/schemas/repoBatchImport.ts:69-74`）只 refine 了
   `noQueryCredentialUrl`，全链路无 scheme 检查——而该 schema 顶部的 RFC-287 G5 注释明确说这是**刻意**不拒
   （真正的收口在 `services/task.ts` 的 `resolveRepoSourceSingle`）。`main.spec.ts` 那条注释是过期的。
8. **导入弹窗里两个按钮的无障碍名同为 "Close"**（`Dialog.tsx:425` 的 `aria-label="Close"` vs
   `repos.batchImport.close`）。读屏用户在同一个对话框里听到两个同名按钮。属共享 `<Dialog>` 层面的问题，
   影响所有带 "Close" footer 的弹窗。
9. **`repos.tsx:534` 的空态分支与 `PageHeader` 争同一个 `data-testid`**（`repos-batch-import-button`，
   互斥出现）。`e2e/keyboard-flows.spec.ts` 的四条 Dialog 用例正是靠「零仓时按钮落在空态里」拿到它——
   一旦有人给页头补上「空态也显示导入按钮」，那四条会 strict-mode 撞车。埋着的 testid 唯一性地雷。

## RFC-319 B75 起草期撞到的产品缺陷（2026-08-25，均未写成断言）

行号按 `origin/main`。「未写成断言」的理由一律相同：把缺陷锁进测试等于把它固化。

**运维 CLI**

1. **端口绑定失败会漏掉一个陈旧锁文件。** `start` 在 `cli/start.ts:322` 之后就持锁，而 `Bun.serve`
   （`:853`）抛 EADDRINUSE 时进程经 `main.ts:212-216` 直接 exit 1——那时退出/信号处理器（`:1539`、
   `:1625`）**还没注册**，`lock.release()` 从不执行。实测：一次端口冲突后 `.daemon.lock` 里躺着已死 PID，
   随后 `status` 报「陈旧锁」。`acquireLock` 下次会自愈，但用户在两次操作之间看到的是一句吓人的话。
2. **端口冲突的报错是 Bun 的原始异常文本，不是产品自己的话**：`Failed to start server. Is port N in use?`
   ——没有 `agent-workflow:` 前缀（其余启动失败都有，见 `start.ts:325/374/404`）、没说是哪个 host、
   没提示可以 `--port`，而且随 Bun 版本漂移。
3. **`stop` 的等待预算（30s）等于 daemon 自己的排空预算（30s），必然误报。** 实测：一个正在排空的 daemon
   在 SIGTERM 后 **30.1s** 干净退出，而 `stop` 在 30.0s 就放弃并报 `did not exit within 30000ms` + exit 1。
   **只要 daemon 用满预算，`stop` 一定报失败**，哪怕它下一毫秒就停了。脚本化的 `stop && start` 会被无谓中断。
   建议 `stop` 的等待 = daemon 预算 + 缓冲，或直接做成 `--timeout`（那也正好解开 OPS-007 的不可测，见下）。
4. **`--port " "`（未展开的 shell 变量）被静默当成 `--port 0`。** `Number(' ') === 0` 通过 `readPortFlag`
   （`main.ts:41-48`）全部校验，daemon 绑到内核随机端口。用户写 `--port "$PORT"` 而变量未设置时，
   会得到一个「起来了但不知道在哪个端口」的实例。
5. **OPS-007 目前不可测**（已如实留 gap）：`stop` 的等待预算 30s 硬编码、CLI 无 `--timeout` 旋钮，
   而 `e2e/command.ts:15` 的 `COMMAND_TIMEOUT_MS` 是 15s——子进程会先被 harness 打死，拿到的是 harness
   行为而非产品契约。`forced` 那一档在 POSIX 上根本不可达（`cli/stop.ts:104` 只在 win32 硬杀）。

**Webhook 端点**

6. **`POST /api/webhook-endpoints/:id/rotate-url-token` 全仓零调用方。** 入站地址泄露后用户在界面上
   无法轮换，只能新建端点并回代码平台重配。
7. **端点「改名 / 改 clone 协议」同样没有 UI**：`WebhookEndpointCard.tsx:156-158` 是唯一的 PUT 调用点，
   body 恒为 `{ enabled }`。clone 协议选错的端点（自动注册永远失败）只能靠 API 或重建修复，而重建会
   换掉 URL 与 secret。
8. **未知 provider 的请求白烧全局限流配额**：`routes/webhooks.ts:105-108` 调了
   `limiters.unmatched.allow('global')` 却**丢弃返回值**直接 404。扫路径的人永远不会被 429，但他消耗的是
   和「真实误配置的 hook」共用的那一个桶；桶满后，一个地址配错的正经 hook 拿到的是 429 而不是能说明
   问题的 404。
9. **`data-testid="webhook-endpoint-add"` 在空列表时重复出现两次**（`WebhookEndpointCard.tsx:258` 与 `:308`），
   任何用 `getByTestId` 的 spec 在空列表下都会 strict-mode 撞车。
10. **启停开关没有 pending 反馈**：受控 checkbox 在服务端回执前 `checked` 不变，用户看到「点了弹回去」；
    Playwright 的 `check()` 会直接报「Clicking the checkbox did not change its state」。

**定时任务**

11. **手动暂停一条曾经失败过的排期，详情页谎称「系统自动停用」。** `scheduled.$id.tsx:199-203` 的条件是
    `!enabled && consecutiveFailures > 0`，而**手动停用不清零** `consecutive_failures`
    （`services/scheduledTasks.ts:697-705` 只在启用方向清零）。用户会去追一个不存在的自动停用事故。
12. **真正被自动停用的一类反而不显示该横幅**：`scheduledTaskScheduler.ts:65-77` 在 `schedule_spec` 损坏时
    直接 `enabled=false`，但**不动** `consecutive_failures`（保持 0）。与上一条是同一判据的两面：既误报也漏报。
13. **总开关与失败阈值在前台完全没有入口**：`grep -rn "scheduledTasksEnabled\|scheduledTasksMaxFailures"
packages/frontend/src` → **0 命中**。出事时最该点得到的急停闸，界面上没有。
14. **自动停用没有任何对外通知**：`onAutoDisable` 回调在 daemon 装配处（`cli/start.ts:1476-1480`）根本没传。
    「排期被系统关掉了」只落在库里。`WHERE enabled=1 RETURNING` 的「只停一次」设计目前是为一个不存在的
    消费者服务的。
15. **RFC-324 给 `scheduled_tasks` 接了 grants 与 `/acl` 端点，前台没有任何授权面**
    （`grep -c AclPanel packages/frontend/src/routes/scheduled.$id.tsx` → 0）。

**任务列表**

16. **RFC-311 的「默认视图」快路径在生产中永不可达（双重失效）。** 唯一生产调用方
    `task-catalog-adapter.ts:76` ①恒传 `subject: sourceId`（`:83`），而 `isDefaultView` 要求
    `subject === 'all'`（`taskOperations.ts:760`）；②恒传 `catalogVisibility: 'public'`（`:90-91`），
    而 `defaultFastPath` 要求它 `undefined`（`:1119-1120`）。`fastDefaultRootQuery` 及其 O(page) keyset
    优化是死代码。仍有兜底故非 P0，但 RFC-311 声称守住的那条已不成立。
17. **筛选弹窗里两个不同维度的单选项撞了同一个可及名**：`tasks.operations.category.all` 与
    `tasks.operations.scope.all` 在 en-US 里都是 `'All tasks'`，两个 radiogroup 同屏并列，读屏用户
    无法区分「类别」与「范围」。
18. **`pruned` 的文案承诺与导航不一致**：文案明写 files / diff / node retry / workflow sync 都不再可用，
    但 `deriveTaskDetailCapabilities`（`task-detail-tabs.ts:107-134`）只看 `worktreePath`/`baseCommit`，
    而 GC 只落墓碑列、**不清空** `tasks.worktree_path`（`services/gc.ts:170-180`）。三个页签回收后照旧
    可点，点进去撞到的是裸错误而不是「这里已经回收了」。
19. **`available → pruning` 这一跳在已打开的详情页上不可观测**：终态任务的轮询已停
    （`tasks.detail.tsx:2042-2047`），而工作区 GC 认领不发 WS 帧。用户仍看得见「重试节点」按钮，
    点下去撞 409。建议 GC 认领时广播一帧，或把终态任务的轮询保留到工作区进入终态。

## MCP 探测：命令不存在时 Windows 上不回显路径（2026-08-25 CI 实测）

产品并不自己拼这句错误，它转述的是运行时 spawn 失败的原文——`services/mcpProbe.ts:319-334` 那张
errno 表在 Bun 上一条都命中不了，兜住分类的是 `CONNECT_FAILED_MESSAGE_RE` 的文本匹配。于是同一个
「命令写错了」的场景，两个平台给用户看到的东西不一样：

- POSIX：`ENOENT: no such file or directory, posix_spawn '<path>'` —— 路径在里面，用户知道该改哪。
- Windows：`Connect failed: subprocess never started or network refused. MCP error -32000: Connection closed`
  —— **一个字的路径都没有**，用户对着一句「连接失败」，分不清是路径写错、没装、还是没有执行权限。

`e2e/rfc319-mcp-management.spec.ts` 的 RES-21 因此把「回显路径」这半条降为 POSIX-only，并在注释里写明
这是**如实降级、不是把现状锁成契约**：分类（`connect-failed`）仍逐平台断言，哪天产品自己带上路径，
把那个 `process.platform === 'win32'` 分支去掉即可，不会因此变红。

修法方向：`mcpProbe` 在归类为 `connect-failed` 时把自己知道的 `command[0]` 拼进 `errorDetail`，
不要依赖运行时错误文本里恰好带路径。

## RFC-319 B80 起草期撞到的产品缺陷（2026-08-25，均未写成断言）

**工作流编辑器**

1. **【P2】编辑器 More 里的「删除」对非 owner 的被授权者照常渲染。** `workflows.edit.tsx:312` 是
   `const canDelete = usePermission('workflows:delete')`——**只看方法级权限点**，而该点在 user 预设里
   人人都有。对比同段 `:310` 的 `canUpdate = canManageAcl && workflowAccess.canEdit` 已经纳入行级档位。
   结果：只读（甚至可编辑）被授权者打开别人的工作流，能看到「删除」、能把名字逐字敲对、能点确认，
   直到服务端回 403 `resource-govern-owner-only` 才被拦下。RFC-324 修掉的正是这类「看起来能做、做了才吃 403」。
   建议与 `canUpdate` 同形：`usePermission('workflows:delete') && workflowAccess.canManage`。
2. **【P3】`workflow-in-use` 的 `details.referenceCount` 在界面上不显示。** 服务端刻意只给聚合计数
   （`services/workflow.ts:716-719`，任务 ACL 保护），但 `ErrorDetails.tsx:118-129` 的白名单里没有这个
   **标量**键，于是用户只看到「Tasks still reference this workflow」，看不到还剩几条。
3. **（非缺陷，但值得记）编辑器内的 `ErrorBanner` 没有 `role="alert"`。** `NoticeBanner.tsx:103` 在
   `ManagedLiveRegionProvider` 上下文里**故意**不挂 role（改由统一 live region 播报），而编辑器整棵树
   都在该 provider 内（含 portal 出去的 Dialog——React context 跟树走不跟 DOM 走）。任何在编辑器内用
   `getByRole('alert')` 找错误横幅的 e2e 都会稳定落空，失败信息还只是「element not found」。
   同一个组件在列表页（无 provider）又能按 role 取到——这种「同组件两种可及性形态」最容易写出空洞绿。

**画布编辑**

4. **【P2】Ctrl+A 与右键菜单「Select all」都是空操作。** `WorkflowCanvas.tsx:1921-1927` 的 `selectAll`
   只写 React 的 `selection` 状态、不动 xyflow 自己的选中标记；`:2903-2921` 的 `onSelectionChange` 在下一次
   store 更新时用 xyflow 那份**空**选择集把它覆盖回去。实测：Ctrl+A 后 `workflow-layout-selection` 连采
   8 次全 disabled；同一页面同一时刻 Shift 多选 → enabled。**用户影响**：全选之后 Ctrl+C、Delete、
   「整理所选」全部无效，而画布上没有任何选中反馈，用户完全不知道自己没选中。
5. **【P3】自动贴合尺寸的 wrapper 一旦有成员，「在里面添加」按钮就被内层卡片盖住、点不到。**
   无显式 `size` 时 `coordProjection.ts:111-118` 用内层 bbox 反推 wrapper 矩形，顶部留白（实测 62 逻辑 px）
   小于「头部 + 配置摘要」的高度（实测 67 px），第一个内层节点压住按钮下部。实测按钮中心
   `elementFromPoint` 命中的是内层 icon。而「wrapper 里已经有节点」恰恰是最常用的场景。
6. **【P3 文案】删 wrapper 的确认框写「This cannot be undone.」，但它其实可撤销。**
   文案 `en-US.ts:7024-7025`；实现 `WorkflowCanvas.tsx:2241-2257` 走 `commitTransition` + `history.delete`，
   一次 Ctrl+Z 就能完整还原。吓唬用户，或让人放弃一个本可随时撤销的操作。
7. **【待定夺】保存收到 5xx 时页面永远不显示「Save failed」。** `workflow-editor-draft.ts:659-663` 把
   `>= 500` 归为「结果不确定」→ 转 `reconciling` 并反复重试，相位在 `Saving` / `Checking save result`
   之间来回跳。语义说得通（5xx 不能证明服务端没提交），但一个明确回了 500 的服务端在界面上表现成
   「一直在检查」，没有终态也没有可操作出口。

**用户与账号**

8. **【P2】`/api/users/search` 隐藏停用账号的规则挂在一个无人调用的参数上。**
   `services/users.ts:283` 的 `.filter((r) => input.status !== undefined || r.status !== 'disabled' || excluded.size === 0)`
   ——「不显式指定 status 时是否隐藏 disabled」取决于调用方有没有传 `excludeIds`；而 `excludeIds` 在全仓是
   `UserPicker` 的**组件 prop**，排除在客户端做（`UserPicker.tsx:139-143`），发给服务端的只有 `q/limit/status`。
   于是 `excluded.size === 0` 恒真、这条隐藏规则**永远不生效**，`routes/users.ts:63` 解析的 `excludeIds` 是死参数。
9. **【P3】`/api/users/search` 的 `q` 未转义 LIKE 通配符**（`services/users.ts:266,273`）：输入 `%` 匹配到
   全部账号，输入 `a_c` 匹配 `abc`。有参数化、不是注入；是「搜索结果与你输入的不是一回事」。
10. **【P3】`account.patsDesc` 是一条与现实相反的遗留文案**：`en-US.ts:1992` 写「Personal access token
    creation is retired.」，而 RFC-247 D1 早已重开签发。该 key 已无任何渲染方，属死文案，建议直接删。

## RFC-319 B82 起草期撞到的产品缺陷（2026-08-25，均未写成断言）

1. **【P2】`disabled` 置灰在 MCP / Plugin / dependsOn 三个选择器里结构性不可达，只有 Skills 成立。**
   `ResourcePicker.tsx:85-92` 只在 `selected.has(option.value)` 时才并入 `selectedOptions`，而
   `MultiSelect.tsx:350` 的 `rowDisabled = !selected && disabled`——**选着的时候不灰（为了能摘掉，
   这是对的），一摘掉选项就整个从候选里消失**，永远不存在「灰着的选项」这一态。只有
   `SkillsPicker.tsx:80-84` 无条件并入，置灰才可达。
   **更糟的一半**：插件被停用时 `/api/plugins` 仍返回该行（因为它被选中而被 `pass(item) ||
selected.has(item.id)` 放行），于是 resource-status 那份 actor-safe 的「(disabled or unavailable)」
   标签**一次都不会显示**——用户在 Plugins 选择器里看到的是它的原名，没有任何迹象表明这条引用已经死了。
2. **【P3】`/api/execution-contracts` 里 v1 契约的 `displayName` 装的是「输入材料」的描述，不是这项工作的名字。**
   实测：`development.analyze-implement@1` → `"Requirement context, repository snapshot, and existing
diagnostics"`；同族 v2/v3 则是正常的 `"Implement change"`。`ExecutionContractPicker.tsx:63` 直接把它
   当选项标题渲染，于是 Ports 页那个下拉里混着一半读不懂的长句。属契约注册表的数据编写问题，不是 UI。
3. **【P3】转让归属后，前任的编辑面在 WS 断线时会一直停在「可编辑」。** `useResourceAccess` 用独立 key
   `['resource-access', …]`，而 `AclPanel` 的保存只失效 `['agents']` 与 `['acl', …]`；恢复完全依赖
   `useWebSocket.ts:200-202` 的 `resource-acl.changed` 帧。socket 不通时前任会看到一个点下去必吃 403 的保存键。
4. **【账本文案与实现不符】AGENT-X3 写的是「切 Preview 页签」，而 `MarkdownEditor.tsx:34-57` 是固定的
   编辑/预览双栏并排，没有页签可切。** 覆盖已改为「预览栏随正文实时渲染」，建议改账本措辞。
5. **【已知但值得记】`agents.new.tsx:185-192` 的创建键 disabled 条件只含 `draft.name === ''`**，
   非法名格式没有前置闸（`AgentForm.tsx:528` 的 HTML5 `pattern` 没有 submit 事件可拦）。
   用例因此**刻意没有**断言「非法名时按钮禁用」——那会把不存在的行为写成期望。

## RFC-319 B83 起草期撞到的产品缺陷（2026-08-25，均未写成断言）

1. **【P2】四个资源名输入框的 `pattern` 属性在现代浏览器里是聋的，native 校验从不触发。**
   `packages/frontend/src/routes/skills.new.tsx:225`、`packages/frontend/src/components/McpFields.tsx:48`、
   `packages/frontend/src/components/PluginFields.tsx:57`（以及代理表单用的 `AGENT_NAME_RE`）都写
   `pattern={XXX_NAME_RE.source}`，而这四个正则同形：`/^[a-z0-9][a-z0-9_-]*$/`
   （`packages/shared/src/schemas/skill.ts:7`、`schemas/mcp.ts:19`、`schemas/plugin.ts:21`、
   `schemas/agent.ts:112`）。当前 HTML 规范要求浏览器把 `pattern` 编译成 `^(?:…)$` 并带 **`v` 标志**；
   `v` 模式下字符类里未转义的 `-` 是语法错误，编译失败时约束被**静默丢弃**。实测：
   `new RegExp('^(?:^[a-z0-9][a-z0-9_-]*$)$','v')` → `Invalid character in character class`，
   同一串用 `u` 编译正常。后果：`:invalid` 样式、`validity.patternMismatch`、表单提交拦截全部失效——
   目前真正拦住用户的只有那个 `disabled` 的按钮（MCP / 插件新建页则是 `mcp-form.ts` 的手写校验）。
   修法：`[a-z0-9_\-]`，或给 `pattern` 传一份转义过的 source。
   用例里**只锁了「表单声明的规则字符串 == 共享正则」**，没有把这个聋态写进断言（那等于把缺陷固化）。
2. **【P3】`skills.zipArchiveErrorsTitle` / `zipArchiveErrorsCount` 缺复数形式，单数时出中式英语。**
   实测渲染 `1 rejected entries` / `1 entries did not pass validation`
   （`packages/frontend/src/i18n/en-US.ts`）。同文件的 `splitPage.itemsCount` 已用 `_one` / `_other`，
   说明本仓有这个惯例，这两条漏了；`zipCandidatesCount` / `zipConflictsCount` 同病。
3. **【账本文案与实现不符】RES-X5 账本行写的「有未保存改动时点 History 不切换」与源码不符。**
   `packages/frontend/src/routes/skills.detail.tsx:256-275` 的 `historyTab` 没有 `disabled`，
   `onSelect={setTab}` 也无条件——点击**会**切到 History 页签，只是面板换成 `EmptyState`（`:877-899`）。
   产品行为本身合理（徽标 + 说明 + 出路都在），但照账本措辞写会得到一条永远红的用例。
   覆盖按源码实际行为写成「History 拒绝开门（切过去只有空态说明）」。
4. **【P3】ZIP「无候选」态里 `Replace ZIP` 出现两次**：一次在归档头
   （`packages/frontend/src/components/skills/ImportZipPanel.tsx:451-459`），一次在 EmptyState 的
   action（`:477-487`）。同屏两个同名按钮，对屏幕阅读器是两个无法区分的控件。
5. **【覆盖缺口，非缺陷】技能版本「回滚」的 UI 路径目前无 e2e。** RES-13 由
   `e2e/skill-lifecycle.spec.ts:152` 在接口层锁住，但 `SkillVersionHistory.tsx:164-177` 的
   `ConfirmButton → restore`（`onRestoreStart` / `onPendingChange` / `handleRestored` 的 busy 交接）
   零浏览器覆盖。建议另立一条能力行。
6. **【覆盖缺口，非缺陷】`UnsavedChangesGuard.tsx:239-253` 的 `unsaved-force-leave` 逃生口无覆盖。**
   它只在 busy 满 `BUSY_ESCAPE_AFTER_MS = 10_000` 后出现；断言「它不存在」会随 CI 机器忙闲变成
   时序赌博，断言「它存在」则要每条用例白等 10 秒。B83 刻意只锁了恒真的那部分
   （无 Discard + 有 Stay + 走不掉）。
7. **【死防御，非缺陷但值得记】`MemoryPendingBadge.tsx:26` 的 `canManage === true` 过滤永远删不掉行。**
   候选行只对 `resource-acl:bypass` 可见（`routes/memories.ts:133` 先跑 `dropCandidates`），
   而 bypass 操作者的每一行都被盖成 `canManage: true`（`services/memory.ts:882-883` 短路）。
   「看得见但管不了的候选」这一态在产品里不存在。该符号的守卫在前端单测
   （`packages/frontend/tests/memory-admin-gate-role.test.ts:31-42`），e2e 照不到它是应然。

## RFC-319 B85 起草期撞到的产品缺陷（2026-08-25）

1. **【已修，记录在案】发行单二进制上 `backup` / `migrate` / `migration-report` / `package` 四条命令全部当场失败。**
   见 `packages/backend/src/platform/persistence/migration/migrationsFolder.ts` 的文件头与
   `packages/backend/tests/cli-embedded-migrations.test.ts`。留在这里是为了记住**它是怎么躲过所有门禁的**：
   源码树上跑的单测里 `Paths.migrationsDir` 是个真目录、`IS_EMBEDDED` 是 false，四条命令全绿；
   而二进制 smoke 只跑 `version`。与 RFC-311 P0-1（backup worker 在发行版 ModuleNotFound）同形。
   **待办**：单二进制 smoke 的覆盖面值得单独扩一轮——今天它只证明「二进制能启动」。
   **修完之后又露出一层**：同一条命令在发行二进制上仍打印
   `backup vacuum worker unavailable; falling back to the main thread`
   `error="ModuleNotFound resolving \"/$bunfs/root/backupVacuumWorker.ts\" (entry point)"`
   ——即 RFC-311 P0-1 的 worker 在发行版上**至今仍解析不到**，只是现在有了主线程兜底所以不再致命。
   代价是 VACUUM 回到主线程、备份期间 daemon 会被阻塞（本次实测 104ms / 空库，随库增长）。
   这一层不在本次修复范围内（本次只让命令跑得起来），建议单独立一条。
2. **【P2】`config set <未知键> <值>` 以退出码 0 收场并打印 `<键> = undefined`。**
   `ConfigPatchSchema`（`packages/shared/src/schemas/config.ts:756`）不是 strict，未知键被静默剥掉
   （**不落盘这一点是对的**，B85 的 e2e 已锁住），但 `cli/config-cli.ts:38-41` 随后读回
   `updated[key]` 得到 `undefined`，回执成了 `bogusKey = undefined`、exit 0。
   脚本里一个拼错的键名会被记成「配好了」。用例**没有**把 exit 0 写成期望——那是缺陷不是契约。

## RFC-319 B86 起草期撞到的产品缺陷（2026-08-25，均未写成断言）

1. **【中低，可访问性回归】`.repo-kind-tabs` 把移动端 44px 触摸目标压成 38px。**
   `packages/frontend/src/styles.css:25674-25677` 的 `.repo-kind-tabs .tabs__tab { min-height: 38px }`
   特异度 (0,2,0)，压过 `styles.css:23516-23528` 里 `@media (max-width: 720px)` 的
   `.tabs__tab { min-height: 44px }`(0,1,0)——**媒体查询不加特异度**。实测：390px 下 `/events`
   的四个页签（Overview / Sources / Subscriptions / Deliveries）高度全部是 38。
   受影响的是所有用 `repo-kind-tabs` 的 TabBar。同族坑仓内已被识别并显式修补过一次：
   `styles.css:23533-23538` 给 `.auth-page .tabs--segment .tabs__tab` 补了 44px，注释原话是
   「路由级选择器比上面那条共享的 `.tabs__tab` 移动端规则更强」——说明团队意图就是 44，
   `repo-kind-tabs` 漏了。UX-X3 的用例改到 `/agents/new` 量页签（那里实测 44），
   **没有把 38px 写成期望**。
2. **【低，可能是刻意的密度选择，请裁决】`.list-view-switch .segmented__option { min-height: 36px }`**
   （`styles.css:25709-25717`）同形压过 44px：390px 下 `/memory` 的 Approved/Archived 分段控件
   实测 36。但 36 与产品明示的紧凑档（`.btn--sm` / `.btn--xs` / `.tasks-toolbar .segmented__option`）
   一致，可能是有意的。同样没有断言。
3. **【低】MultiSelect 的「新增自定义项」判重比错了对象，能造出两枚同名 chip。**
   `packages/frontend/src/components/MultiSelect.tsx:129` 的 `showCustom` 拿**裸 `trimmed`**
   去比 `rows[].value`，而 `SkillsPicker.tsx:29-31` 存进 `value` 的是**带前缀**的 token
   （`project:foo` / `managed:<id>`）。实测复现：`/agents/new` → Skills 输入 `dupskill` → Enter
   （1 枚 chip）→ 再输入 `dupskill` → **ArrowDown**（跳过高亮的已选行）→ Enter ⇒ 出现两枚同名 chip。
   服务端保存时会去重（`POST /api/agents` 传两条相同 `{kind:'project',name:'dup'}` 返回 201、
   回体只剩一条），所以只是保存后其中一枚静默消失。同一处不对称还让「与某个受管技能重名」的
   自由文本被当成新的项目技能提供、无任何提示。
4. **【账本文案偏差，已按实现处置】UX-20 的「画布 / 选择器 / 操作结果」三个来源里，
   托管播报区实际只挂在两条路由**：`workflows.edit.tsx:1038` 与 `tasks.tsx:156` 挂了
   `ManagedLiveRegionProvider`，其它页面 `useManagedLiveRegion()` 一律返回 `null` 并退回各自的
   局部 `aria-live`。B86 覆盖的是「选择器」那一支；画布支与 `/tasks` 的「操作结果」支未覆盖。
5. **【账本文案偏差】UX-X7 说「两个公共原语」，但 Pagination 与 FilterBar 同处一屏的地方
   产品里只有 `DeliveriesPanel`**（`events.tsx` 里另外三处 Pagination 与 FilterBar 是分开组合的）。
   覆盖按实现选了 `/events?tab=deliveries`（`/webhooks` 现在只是重定向到 `/events`，
   见 `routes/webhooks.tsx:38-53`）。

## RFC-319 B87 起草期撞到的产品缺陷（2026-08-25，启动闸门 / 后台清扫域）

1. **【高】库损坏导致启动失败时，产品会顺手生成一份「内容就是那个坏库」的 pre-migration 备份，
   并把它排在恢复指引的第一位。** 链条：`backupManifest.ts:64-66` 对坏库返回 null →
   `backupScheduler.ts:318` 得到 `dbMax = -1 < binaryMax`（判成「需要迁移」）→ `rawCopyDb`
   字节拷贝（它**刻意**容忍损坏）→ 随后 `openDb` 抛 `DbCorruptionError` →
   `formatDbCorruptionGuidance` 按 mtime 倒序列备份，这份刚出炉的坏备份排第一，
   `Recover with:` 指的就是它。实测输出：
   `Recover with: agent-workflow restore …/backups/pre-migration--1-….tar.gz`。
   **运维照着做，恢复回来的还是那个坏库**，而真正可用的旧备份被挤到后面。
   两个可选修法（未做）：①`rawCopyDb` 在 manifest 读不出代次时不产出「pre-migration」名义的备份；
   ②`formatDbCorruptionGuidance` 排序时跳过本次启动刚写出的那一份。
2. **【低，已修 2026-10-12 `0f0b10bcc`】`rawCopyDb` 对副本做的 `quick_check` 校验恒定失败、形同虚设。**
   （现在先拷完 `-wal`／`-shm` 再校验，没有 WAL 的光副本允许自建辅助文件；`rfc213-raw-snapshot.test.ts` 两条用例锁住。以下是当时的记录。）
   `rawDbSnapshot.ts:140-147` 校验时 staging 目录里只有 `db.sqlite`（`-wal`/`-shm` 在其后几行才拷），
   而 `quickCheckDbFile` 用只读连接打开（`db/integrity.ts:43`）；WAL 库缺 `-shm` 时只读打开必然
   `unable to open database file`。实测每次 pre-migration 备份都打一行
   `WARN [rawDbSnapshot] raw db copy fails quick_check … errors=["unable to open database file"]`。
   只是 warn 不影响功能，但那道「防止拷出被截断副本」的校验从未真正生效，只剩文件大小比对。
3. **【低】`__drizzle_migrations.id` 在 SQLite 上全是 NULL。** drizzle 建表用 `SERIAL PRIMARY KEY`，
   在 SQLite 里不是 rowid 别名。任何按 `id` 定位收据行的运维 / 修复脚本都会**静默无操作**；
   `schemaAdmission.ts:210` 用它拼 `migration-extra` 的 tag，那条差异永远显示成 `receipt-null`。
4. **【低，仅源码判读，未实跑复现】零字节 `db.sqlite` 会让启动以未捕获异常收场。**
   零字节文件是合法的空 SQLite 库（`touch db.sqlite` 或一次中断的拷贝就会产生）。
   `rawDbSnapshot.ts:136-138` 的 `copySize === 0` 直接 `throw`，而 `cli/start.ts:443` 那次
   `await maybePreMigrationBackup(...)` 没有 try——异常会逃出 `startCommand`，用户拿到堆栈
   而不是可读拒绝。
5. **【账本文案偏差，已按实现处置】OPS-043「受保护家族不被裁」照抄会写出永远红的断言。**
   受保护家族（`agent-workflow-*` 手动、各 `pre-*` 族）确实不受**份数 / 天数 / 总体积**裁剪，
   但会被 `backupProtectedKeepCount`（RFC-311 C4，默认 10）**按家族各自轮换**裁掉。
   覆盖写成「不受份数与天数约束，只按各自家族的份数轮换」。
6. **【账本文案偏差】OPS-040 的「小时级」容易误导**：周期确实是 1 小时，但因为 RFC-322 的相位表，
   **首拍在 4 分钟**（`platform/background/daemonCadence.ts:94`〔RFC-457 前在 `services/`〕的 `MAINTENANCE_PHASE.worktreeGc = 4 * MINUTE_MS`，
   硬常量、无 config 旋钮、也无 HTTP 手动入口）。按「小时级」去写等待预算会白等 56 分钟，
   或直接把这条判成不可测。这也是该 spec 单文件墙钟 ~6.9 分钟的唯一来源。

## RFC-319 B88 起草期撞到的产品缺陷（2026-08-25，doctor / migrate / db 维护域）

1. **【中】`db compact` 的回执永远报「freed 0.0 MiB」。**
   `packages/backend/src/cli/dbCompact.ts:57` 的 `const after = statSync(dbPath).size` 读在
   `finally { sqlite.close() }` **之前**，而 WAL 下 `VACUUM` 的结果要到 close 触发 checkpoint
   才落回主库。实测 21,602,304 → 3,137,536 字节（真回收 17.6 MiB），回执却打
   `file size: 20.6 MiB → 20.6 MiB (freed 0.0 MiB)`。功能是对的、回执在说谎——运维专门停一次机，
   读到「一个字节都没省」。修法：把 `after` 挪到 close 之后。
   B88 的用例**刻意没有断言那半行回执**（锁进去等于把 bug 固化），改断言磁盘上的真实收缩。
   **2026-12-23 复核：不再出现，不需要改产品代码。** 日志满 1,000 页时 SQLite 会自己把它写回主库；当年压缩后只有
   766 页，不到这个数，所以读到的是旧大小。今天的空库就有 1,837 页，`VACUUM` 一定会触发写回，回执里的数是真的。
   `rfc311-maintenance-disk.test.ts` 与 B88 的用例现在都核对那一整行与磁盘上的大小。
2. **【覆盖缺口，非缺陷】OPS-007（stop 超时 / 强杀以非零退出码诚实上报）在当前实现下无法端到端覆盖。**
   `main.ts:79` 调 `stopCommand()` 不传 options，CLI 没有 `--timeout` 旋钮，等待预算写死 30s
   （`cli/stop.ts:79`）；而 e2e 唯一允许的子进程边界 `e2e/command.ts` 硬超时 15s，到点子进程被打死、
   拿回 `status:-1` + 空输出——那是 harness 行为不是产品契约。`forced` 档
   （`cli/stop.ts:95`）又明写 `platform === 'win32'`，而 `@nightly` 只在 ubuntu 腿跑。
   放宽 `runCommandResult` 超时会撞 `root-test-entrypoint.test.ts` 里
   「`timeout: COMMAND_TIMEOUT_MS` 恰好出现 3 次」的守卫，属跨文件改动。
   **建议**：产品侧加 `stop --timeout <ms>`（本身也是真实运维需求），或 e2e 侧连同该守卫一起放开
   per-call 超时。在此之前 OPS-007 保持 gap。
3. **【已修，交叉印证】`migrate` / `migration-report` / `backup` / `package` 在发行单二进制上一跑就挂**
   ——起草方独立复现到与我同一条 P0（已由主干 `f565b1cb7` 修复），并额外记下一个副作用：
   失败前已把一个 4096 字节的空 `db.sqlite` 留在盘上，导致随后的 `downgrade-audit` 从
   `(no database)` 变成 `ERROR: no such table: workflows`。**新增的 OPS-012 / OPS-013 两条正是
   这条修复的回归网**：把 `migrate.ts` 倒回旧写法，两条立刻红。
4. **【账本文案偏差，已按实现处置】OPS-014 行只写「daemon 在跑时拒绝」**，而实现里
   `no-db` 与 `daemon-running` 都以退出码 1 收场、`db` 子命令写错是退出码 2
   （`main.ts:105-114`）——覆盖按源码实际分开断言。
5. **【测试基建，两条值得记】**①`e2e/` 不在 workspace typecheck 内：一个 helper 声明了
   `{code:number}` 却返回 `runCommandResult` 的 `{status}`，lint 与构建全绿、运行时拿到
   `undefined`。②**同步子进程边界与同进程 HTTP 服务端会死锁**：`execFileSync` 堵死事件循环，
   git 的请求 15s 内一次都不被 accept；最后把探针服务端挪进 worker 线程才成立。

## RFC-319 B89 起草期撞到的产品缺陷（2026-08-25，意图构建器 + 工作组）

1. **【中】过期草稿在界面上是死路，而横幅的指引是错的。**
   `services/intent/session.ts:929-951` 的 `rebaseIntentSession` 只把 `session.contextRevision + 1`，
   **不动草稿**——按下「Rebase」之后 `draft.contextRevision !== session.contextRevision` 依旧成立，
   草稿还是过期的（而且更旧），界面上按完没有任何可见变化。而
   `services/intent/iteration.ts:261-263` 的 stale 判定排在 `regenerate` 分支**之前**，于是
   `refine-current` 与「Discard and regenerate」**两条路都被 `intent-baseline-stale` 拒掉**。
   偏偏 `intent.draftStaleNotice` 的文案写的是「send a new message to regenerate」，照做必失败。
   **实际唯一出路**是去「Manage working context」改一次工作上下文（Save and generate）。
   复现：起会话拿到草稿 → `POST /api/intent-sessions/:id/mounts` 挂一个资源 → 页面转 stale →
   点 Rebase（无变化）→ composer 发消息（`intent-baseline-stale`）。
   用例**刻意没有把这个行为写成断言**（写进去等于把 bug 锁死），只断言纪元真的推进了一格。
2. **【低-中】候选历史没有内容回看入口。** `intent.detail.tsx:814-844` 只渲染「修订号 + 生命周期 chip」，
   没有任何进入旧版内容的入口；而 `GET /api/intent-sessions/:id` 其实把每一版完整的
   `changeset / validation / slots` 都返回了。账本 INTENT-13b 说「历史修订仍可回看」——
   **数据面成立、界面面不成立**。P1 用例因此把「原样读回」锁在浏览器实际收到的那份详情载荷上。
3. **【低】失败的提交不广播、前端也不 invalidate。** `routes/intentSessions.ts:970` 的广播在
   `applyIntentChangeset` 抛出后不执行，`commit.onError` 也什么都不做。提交失败时弹窗里有错误横幅，
   但**关掉弹窗后会话页的「提交记录」区不会多一条**，必须刷新页面才看得到那条 Failed 记录。
4. **【中低】`workgroup.acl.updated` 帧必然被同一次 ACL 写触发的 revalidation freeze 吞掉。**
   `services/resourceAcl.ts:944` 的 `triggerRevalidation` → `ws/connections.ts:283-288` **同步**把每条
   活连接标 `revalidating` → `routes/workgroups.ts:337-341` 的 `afterUpdate` 才广播 →
   `ws/registry.ts:1090` 对 `revalidating` 连接**直接丢帧**；而 `workgroups` 通道没实现 `resync`
   （`ws/registry.ts:729-766`），丢了就没了。实测另一标签页 30 秒内对 `/api/workgroups/{id}` 的
   GET 次数一次都不涨。`resource-acl.changed` 控制帧仍到达，所以只读/可写的界面收口是对的，
   陈旧的只是数据本身。**同形问题很可能也在 `workflow.acl.updated`（同一挂载器 + 同一 freeze）。**
5. **【低】中途改配置的判空是「键在不在」而不是「值变没变」。** `services/workgroup/configActions.ts:271-283`：
   把 `maxRounds` 原样再写一遍返回 200，并往房间插一条 `config updated: maxRounds → 4` 的系统消息。
   前端按值比对所以界面走不到；脚本 / MCP / 直调 API 的路径会。**账本 WG-34「空 patch 422」照字面写
   会得到一条永远红的用例**——覆盖按源码实际改成「空对象 + 白名单外的键」两条。
6. **【账本文案偏差】WG-45 的 `agent-missing`** 给的是**被删 agent 的名字**
   （`services/workgroup/launch.ts:249-251` 取 `member.agentName`），不是成员在组里的 displayName；
   按 displayName 写断言会永远红。
7. **【覆盖缺口，非缺陷】`workgroup-config-conflict`（并发 roster 变更 409）在 HTTP 面不可达。**
   实测 8 路并发 × 6 轮 **48/48 全 200**：handler 从入口到 `dbTxSync` 之间只有几次本地 SQLite await，
   Bun 在下一发请求到达前就跑完了。产品为此专门留了确定性竞态缝
   （`configActions.ts:110` 的 `beforeWriteTransaction`，用法见 `rfc164-workgroups.test.ts:405-430`），
   **这条闸属于后端单测层**。覆盖换成了同一 handler 里确定性可达的 `workgroup-task-terminal` 409。
8. **【环境事故，已处置】** 开工时机器 load average 194，`ps` 里有 **28 个 PPID=1 的孤儿
   `while :; do :; done` 忙循环**（启动于当日 14:32 / 14:42，已跑 7.5 小时，是某次 CPU 加压实验的
   父 shell 死掉后没执行 `kill $HOGS` 留下的）。按「ppid==1 且命令含忙循环」精确清理后，
   同一份 spec 的墙钟从 55s 降到 20s。**建议给加压脚本加 `trap`**，否则这类孤儿会一直吃满 CPU。

## RFC-319 B90 起草期撞到的产品缺陷（2026-08-25，意图时间线 + 工作组房间）

1. **【中，仅 API 可达】`POST /mount-approvals` 会把同一批追问永久锁死。**
   `services/intent/session.ts:653` 的批准事务把 `turnSeq` 推进到 `approvalTurnSeq`，而
   `services/intent/iteration.ts:472-478` 的 `reserveIntentCurrentAction` 要求
   `source.seq === session.turnSeq`。于是「先用老入口批挂载、再答追问」这条顺序下，前端
   `IntentCurrentAction` 仍渲染出待答问题（`pendingQuestions` 只看最后一条 agent turn），
   但提交必然 409 `intent-current-action-stale`，**刷新也不会好**——用户在这条会话里再也答不了
   这批追问。UI 自己不调老入口所以碰不到，任何脚本 / 集成走了老入口就会踩。
2. **【中，覆盖面】生成预算判据在仓内有四份手抄副本**：`services/intent/session.ts:437`、
   `iteration.ts:64`、`workingSet.ts:86`、`turnEngine.ts:335`，连报错文案都是复制的。
   **已被变异实证**：只改 `session.ts` 那份，UI 上的预算耗尽路径毫无变化——因为 composer 在
   「当前有草稿」时提交的是 `/iterations`，走的是 `iteration.ts` 里的另一份。
3. **【中】意图构建器整族报错没有 i18n 域，用户看到的永远是泛泛的「Request failed」。**
   `packages/frontend/src/i18n/errors.ts:57-92` 的 `DOMAIN_PREFIXES` 没有 `intent-` 条目。
   后果正落在 INTENT-20 上：唯一告诉运维「该怎么办」的那句
   `session reached its generation budget (1); raise intentBuilderMaxGenerateRounds or archive`
   **必须手动展开 `<details>` 的「Raw error message」才看得到**。`fusion-precondition-stale` 同病
   （`fusion` 域有标题没有逐码条目），而 OCC 冲突恰恰是用户必须知道原因才能决定「重发 vs 放弃」的一格。
4. **【低，UX】「回到最新」恢复的贴底状态会被异步长高的执行详情面板悄悄弄丢。**
   点击后 `intent.detail.tsx:524-530` 平滑回底并置 `conversationPinnedRef = true`，但最后一轮的
   执行详情面板是 `defaultOpen` 且事件流异步填充，回底之后卡片继续长高（实测 +220~+471px），
   顶过 `:455` 的 96px 贴底阈值 → `onScroll` 清掉贴底标记 →「回到最新」在用户没滚动的情况下自己又冒出来。
5. **【外观】意图会话页对同一个 mutation 错误渲染两遍横幅**：`intent.detail.tsx:291-298`（顶部汇总）
   与 `:589`（composer 旁）同时挂 `<ErrorBanner>`，Playwright strict mode 会撞上两个一模一样的 `<pre>`。
6. **【低，可用性】`clarifyBudget: 0` + 会反问的 agent 会让 leader 连吃 16 条失败回合而无人解释。**
   每轮 4 次 `clarify-forbidden` × 4 轮，再吃满 3 次自动 nudge 才停到 `leader-idle`。行为与 RFC-181 C 的
   drop-and-continue 设计一致，但用户在运行记录里看到 16 条红色回合、房间里只有 3 条 nudge 系统留言，
   **没有任何一句说明「它在反复想反问但被禁了」**（`clarifySuppressedNote` 确实渲染了，只是被噪音掩盖）。
7. **【测试基建，中】`fixtures/sqlite-exec.ts` 的 exec 模式建议改成逐语句 `prepare/run` 或校验 `changes()`。**
   `bun:sqlite` 的 `db.exec()` 对多语句脚本里的约束错误不抛异常（事务回滚、零行落库、调用方看到「成功」），
   全仓 e2e 的 SQL 夹具都走这条路径。最小复现与写夹具的纪律见 `docs/dev-gotchas.md` 新增的那一节。
8. **【账本文案偏差】WG-37 的四格（回复预览 / 点击跳转+聚焦+高亮 / 390px 不撑破 / reduced-motion 立即跳）
   其实已被 `e2e/rfc229-workgroup-message-quotes.spec.ts` 全覆盖**，账本记成 gap 不准。B90 补的是它没做的
   两格：被引用的是**系统**消息时作者头落到 `System`，以及高亮的**一过性**且熄灭时不收走焦点——
   因此该行的用例标题与账本措辞不同。
   另：「原消息不在房间里 ⇒ 不可用占位」这一格**在产品里不成立**（`trigger_message_id` 是自引用外键 +
   `ON DELETE SET NULL`，悬空指针存不进库；房间聚合又是按 task 全量取消息、无分页），
   要保它不腐烂应落在 `packages/frontend/tests/` 的组件单测，而不是 e2e。
9. **【账本文案偏差】WG-29「无 @ 落黑板并唤醒停机任务」有前提**：只有停机成因是 `leader-idle` /
   `clarify-or-delivery` 时，一条黑板留言才真的唤醒 leader；停在 `leader-clarify` 时
   `services/workgroup/wake.ts:249` 的 `leaderClarifyParked` 会结构性抑制 leader，此时发言不唤醒任何人。
   照字面理解成「任何 awaiting_human 都能被唤醒」会写出一条不成立的期望。

## RFC-319 B91 起草期撞到的产品缺陷（2026-08-26，仓库域 + 数字员工配置域）

1. **【中】评审 / 预览 markdown 里的工作树图片今天一律是破图。**
   `packages/frontend/src/components/prose/imageHref.ts:17` 把相对图片重写成
   `/api/worktree-files/{taskId}/{path}`，`ProseImage.tsx:46` 用普通 `<img src>` 加载它；
   而 RFC-285 B4 之后 REST 面**只认 `Authorization: Bearer`**（`auth/session.ts:246-257`，
   `?token=` 已收窄到只剩 WS 升级面），`<img>` 发不了自定义头。实测：不带头 401、
   带 `?token=` 也 401。`worktree-files.ts` 顶部注释宣称的用途（"the frontend resolves these
   to this endpoint so the browser can fetch them"）在今天的鉴权面下不成立。失败是 fail-closed
   （无安全风险）但功能已死。修法：给这条路由开受控的 query/cookie 通道，或让 `ProseImage` 走 blob 取数。
2. ✅ **RFC-330 已修（2026-08-26，D-②）**：`PUT /api/code/digital-employees/:id/playbook` 改走 `requireEditable` + `assertNameUnchangedForEditor`（write 档可保存 playbook、改名仍归 owner；`rfc317-config-resource-write-gate.test.ts` 三态锁定）。原文保留如下。~~**【中】数字员工的「编辑」写门自相矛盾，且 govern 门可被通用端点绕过（实测确认）。**~~
   同一份员工、同一段内容、同一个 `write` 授权者：
   `PUT /api/code/digital-employees/:id/playbook`（**业务 UI 唯一的保存路径**，
   `routes/developmentConfig.ts:635` 用 `requireGovernable`）→ **403 `resource-govern-owner-only`**；
   而通用 CRUD `PUT /api/code/digital-employees/:id`（`:520` 用 `requireEditable`）→ **200**。
   后果两面：①「授予编辑权」在唯一的界面里等于没授（`code.config.detail.tsx:163` 的
   `canEditDraft = canUpdate` 只看 `canEdit`，那个人**看得见**「编辑草稿」按钮、填完保存吃 403）；
   ②若 `/playbook` 的 govern 门是有意的，它被通用端点原样绕过。其余四类配置资源都是
   `requireEditable`，只有员工这一族是 govern——形态上像是漏改。
3. **【低】`pre_snapshot` 是一列没有生产写点的纵深防御。**
   `util/git.ts:2388` 的 `gitStashSnapshot` 在 `packages/*/src/**` 里**零调用方**（只有 6 个测试文件引它）；
   `services/scheduler.ts:6093-6098` 明确记载 RFC-130 删掉了快照写入。于是 `resumeKick` / `retryNode`
   每次都拿 `preSnapshot=null` 走一遍恒等于「什么都不做」的回滚。回滚代码本身是好的
   （B91 的用例把快照按真实形态种进去后，它确实把工作树带回了那一刻），但**今天没有任何真实运行
   会喂给它一个非空值**。要么补写点、要么删列，不该继续悬着。
4. **【低】能力模板的复制与上游合并没有任何界面入口。**
   `packages/frontend/src/components/code/TemplateUpstreamPanel.tsx:54` 是全仓**零调用方**的组件；
   `routes/code.executors.tsx:6-11` 已在 RFC-323 退成一条 redirect。后端 7 条端点仍在装配并可用。
   账本 DE-45 的措辞在 UI 层不成立——B91 按源码实际把它写成接口面用例。删组件还是补 UI 入口是产品裁决。
5. **【低】`mount-path-*` 这一族错误码掉进 `misc` 域，用户看到最泛化的「Request failed」。**
   `packages/frontend/src/i18n/errors.ts:73-90` 的 `repo` 域前缀表里有 `repo-` / `git-` / `path-` /
   `worktree-`，**没有 `mount-path-`**；于是 `schemas/repoGroup.ts:11-17` 的五个码全落到 `misc`，
   而同一个保存动作的 `repo-group-*` 拒绝却落在 `repo` 域拿到正常标题。**路径逃逸这类最该说清楚的
   拒绝反而拿到最弱的标题。**
6. **【低-中】仓库组的 OCC 详情行永远不渲染。** `services/repoGroup.ts:576` 的 details 用
   `{ expectedVersion, actualVersion }`，而 `components/ErrorDetails.tsx:150-160` 只在
   `expectedVersion` **和 `currentVersion`** 同时是 number 时才渲染那条版本对照。全仓其余四个 OCC
   发射点（`services/task.ts:1555`、`multipartTaskStart.ts:117`、`workgroup/launch.ts:210`、
   `routes/tasks.ts:830`）用的都是 `currentVersion`——`repoGroup.ts` 是**唯一**的异类。
7. **【低】`write` 授权者的改名入口没被禁用。** `resourceAccessPolicy.ts:175-187` 对非 owner 的改名
   回 403 `resource-rename-owner-only`，而 `code.config.detail.tsx:803` 的 `config-edit-name`
   对同一个人是**可编辑**的——改完点保存才被拒。
8. **【低】仓库组重名保护有两层，服务层挂掉时用户拿到裸 500。**
   `services/repoGroup.ts:492-504` 的 `assertNameFree` 之外还有 `0131_rfc248_repo_groups.sql:37`
   的 `lower(name)` 唯一索引；后者触发时不经 `ConflictError`，直接 500。今天两层都在、不是缺陷，
   记下来是让后来者知道「可读的 409 只有服务层那道能给」。
9. **【低】`/api/capability-templates/:id` 的 404 正文回显调用方给的 id**
   （`routes/capabilityTemplates.ts:64`），与同仓其余五类配置资源的
   `NotFoundError('resource-not-found','not found')`（正文不带 id）口径不一致。
   回显的是调用方自己提供的 id，不构成存在性泄露。
10. **【低，UX】切页签会把规则的展开态吃掉**：`PolicyRuleBuilder.tsx:235` 的 `expanded` 是组件内部
    state，而 `code.policies.$id.tsx:286-325` 是条件渲染——去「模拟」跑一次再回「规则」，
    刚展开的谓词面自己收起来了。

## RFC-319 B92 起草期撞到的产品缺陷（2026-08-26，数字员工向导与案例页）

1. **【低-中】评审页「Approve」点下去后立刻导航会静默丢掉这次决定。**
   `packages/frontend/src/routes/reviews.detail.tsx:294-315` 的 `onApprove` 在无评论无草稿时直接
   `submitDecision.mutateAsync`，按钮只靠 `submitDecision.isPending` 置灰，但**不拦导航**；请求在飞时
   离开页面就被浏览器 abort，评审停在 `awaiting_review` 而界面什么都不说。
   实撞：点完 Approve 直接 `page.goto` 回案例页 ⇒ 门禁 60s 都没变成已批准。
   要求用户在 ~50ms 内离开才会踩到，但形态是「**用户以为批了、实际没批**」。
   用例改成先 `waitForResponse('/decision')` 再导航，**没有**把它写成断言（那会锁住缺陷）。
2. **【中，夹具缺口而非产品缺陷】`development` stub 无法执行 `development.plan-implementation@2`，
   整条「方案评审」分支在浏览器 e2e 里原本不可达。**
   `packages/system-mocks/src/runtime/mode-development.ts:302-303` 只认「交付三件套」形状，而方案合同是
   `outputMode: 'artifact-path'`（`digitalEmployeeToolContractsV2.ts:455`），prompt 里没有
   `OUTPUT_SCHEMA_EXAMPLE_JSON`，于是每一轮都 `fail(...)` 退避重试。这解释了既有的
   `e2e/rfc319-digital-employee-p1.spec.ts:691` 为什么断言完门禁卡就必须 `forceBlockedCase` 收摊。
   B92 没有改 `packages/system-mocks/src/**`，改用自建 Agent 把 `analysis-plan` 声明成 `markdown`
   - `review-doc` stub 绕开。**建议后续单独授权给 `mode-development.ts` 补一个 artifact-path 分支
     （写文件 + 回路径）**，否则产品主干的这一段在浏览器层长期没有可执行现场。
3. **【findings 措辞偏差，四处，已按源码实际写】**
   - DE-24：findings 说断言分段控件里没有 `'Input ID'`，而向导里那个选项的实际文案是
     **`Requirement / issue ID`**（`TaskCreationSubjectDescriptorContract.tsx:435-437`）；
     `Input ID` 是**能力图 ingress 卡片**上的文案，两处不是同一个字符串。
   - DE-19：findings 建议 `toContainText('Merged1')`——它对 `Merged10` 同样成立，也管不住四格顺序被换掉；
     改成逐格读 `[label, value]` 数组做 `toEqual`。
   - DE-30：findings 建议「等 10 秒后断言计数仍为 1」——**裸等分不清「轮询停了」和「轮询压根没起来」**；
     改成先跑一段非终态案例的对照腿（计数必须涨到 ≥3）当尺子，再在同长度窗口里断言终态计数一格不涨。
   - DE-23：findings 说夹具已给 `prepare-materials` 配了工具，实际**没有任何内置 Agent 声明
     `development.prepare-materials@3`**，只能落 `program` 执行体，且其 stdout 在发布前会被平台真跑一遍校验。

## RFC-319 B93 起草期撞到的产品缺陷（2026-08-26，资源管理：MCP / 插件 / 配置包）

1. **【真实缺陷，P2 / 可用性】MCP 表单的「schema 兜底」校验错误在界面上看不见，详情页更是全程无声。**
   `packages/frontend/src/lib/mcp-form.ts:166` 把 schema 兜底错误按**完整路径**做 key（形如
   `config.env.LD_PRELOAD`），而 `packages/frontend/src/components/mcp/McpFields.tsx:24-27` 只读
   `name` / `command` / `url` / `timeoutMs` 四个扁平 key。于是路径型 key 一个都渲染不出来：
   - `/mcps/new` 上用户只能看到页签上一颗 `!` 徽标，**没有任何文字说明哪一项非法**；
   - **详情页连徽标都没有**——`packages/frontend/src/routes/mcps.detail.tsx:193-196` 压根没配徽标，
     用户点保存后是「按钮点了没反应」，与 RES-35 在插件页修好的那类问题同形。
     B93 未就此写断言（会锁死一个错误形态）；RES-27 只断言了**请求根本没发出去**这条硬事实。
2. **【真实缺陷，P3 / 数据整洁】导入配置包时跳过可选密钥，会在库里留下一个空的承载对象。**
   `packages/backend/src/modules/resource-catalog/application/package/secretInputs.ts:113-122`（RFC-455 前在 `services/resourcePackage/`）跳过的密钥走
   `delete slot.parent[slot.key]`，删的是**叶子键**；当该密钥是某个对象下的唯一一项时，父对象
   会以 `config.headers: {}` 的形态留在库里。功能无害（不会误当成凭据），但存量数据会逐渐积累
   空壳字段。RES-40 断言的是「`Authorization` 这个键整个消失、绝不留 `<REDACTED:SECRET>` 字面量」，
   对空壳父对象未作判断。
3. **【账本措辞偏差，两处，已按源码实际改/写】**
   - RES-34：账本原文「**禁用** Check / Upgrade 两颗按钮」，实现是把**整块按钮区换成一条说明**
     （`plugins.detail.tsx`），按钮压根不渲染。照字面写 `toBeDisabled()` 会得到一条永远红的用例；
     用例写成 `toHaveCount(0)` + 说明可见，**并已把账本标题改准**（本批同一提交）。
   - RES-41：账本说的「提示」确实只是**提示**，不是拒绝——根类型不符时照样能提交，最终落到真正
     那类资源上。用例按这个实际形态写（info 通知 + 提交后落点断言），未把它当成一道闸。

## RFC-319 B94 起草期撞到的产品缺陷（2026-08-26，任务向导域）

1. **【真实缺陷，P3 / 工程质量，已量化爆炸半径】`tasks.new.tsx` 有三个测试锚点从未进入 DOM。**
   `packages/frontend/src/routes/tasks.new.tsx:1996`（`wizard-draft-warning`）、`:2030`
   （`wizard-draft-reentry`）、`:2072`（`wizard-outcome-unknown`）都以 **`data-testid=`** 传给
   `<NoticeBanner>`，而该组件只声明 **`testid`**（`components/NoticeBanner.tsx:29` 声明、`:110`
   渲染）且**不 spread 未声明属性**，于是这三个属性被静默丢弃。TypeScript 对**带连字符**的 JSX
   属性名不做 props 校验，所以既不报错也不生效——`getByTestId('wizard-outcome-unknown')` 恒 0 命中。
   **全仓扫描确认爆炸半径正好是这 3 处**：其余把 `data-testid` 传给自研组件的调用点，其组件要么
   显式声明了该属性、要么 spread 了 props，均正常落地。
   旁证：既有的 `e2e/rfc250-task-wizard-recovery.spec.ts:286-288` 已经改用
   `getByRole('status').filter({hasText})` 绕开它——这个坑之前踩过、没修。
   B94 按源码实际写（`.notice-banner` + 文案定位），**未改产品**；修法是三处 `data-testid=` 改
   `testid=`，属 CLAUDE.md §RFC workflow 第 6 条的「单行 bug 修复」例外，建议单独一提交并补锚点守卫。
2. **【真实缺陷，P3 / a11y】`EnumPicker` 的单选组在原生语义上不是一个 radio group。**
   `packages/frontend/src/components/launch/EnumPicker.tsx:69` 给每个选项写
   ``name={`enum-${c}`}``——**每个 radio 各自一个 name**，于是键盘方向键不能在组内移动、屏幕
   阅读器读不出「第 N / 共 M」，互斥只靠 React 受控 `checked` 维持；同页出现两个 choices 相同的
   enum 输入时 name 还会撞车。
3. **【账本措辞偏差，两处，已按源码实际写】**
   - TASK-14：账本把「git 身份」列进「高级折叠区」，它**不是**折叠区里的字段——确认页上是一行
     只读摘要（`tasks.new.tsx:2716-2727`），值由服务端从账户档案派生（RFC-320，
     `modules/identity-access/application/queries/getUserProfile.ts:14-16`），用户在向导里改不了。
     照账本字面写会得到一条永远红的用例。
   - TASK-13：实际「拦截」比措辞更彻底——快照过期时 `normalizedWorkflowRevision` 永不设置 ⇒
     `draftSeedReady` 恒 false ⇒ `materialLocked` 恒 true，**整块 `fieldset.task-wizard__material`
     冻结**，用户连执行空间都改不了，而不只是启动键置灰。用例按实际形态写，并配了「不带版本参数
     时表单可编辑」的正向对照，避免变成恒真断言。
4. **【设计取舍，非缺陷，但账本一句话读不出来】TASK-06 的「失败可见性」在两条启动臂上形状不同。**
   agent 臂 = 同步 422 + 向导原地横幅 + **不铸任务行**；workflow 臂 = RFC-287 G7 的延后准备 ⇒
   **先铸 pending 行、后台失败转 failed**（`packages/backend/src/routes/tasks.ts:330-334` 注释明说
   只有那条 JSON-body 路由打开 `deferRepoPreparation`）。B94 只覆盖了 agent 臂那一半。

## RFC-319 B95 起草期撞到的产品缺陷（2026-08-26，设置 / 配置分区）

1. **【真实缺陷，P3 / 死旋钮，已全仓核实】`largeOutputThresholdBytes` 全仓零消费方。**
   设置页 Limits 分区那格「Large output threshold (bytes)」改得动、存得下、落得进
   `config.json`，但**没有任何代码读它**。全仓命中只有 schema + 默认值 + patch
   （`shared/schemas/config.ts`）、数值边界（`shared/settingsNumericBounds.ts`）、
   前端草稿白名单与设置页控件（`frontend/src/lib/settings-drafts.ts`、`routes/settings.tsx`）
   与 i18n；**`packages/backend/src` 下 0 命中**（本人复核：`grep -rni largeoutput
packages/backend/src | wc -l` = 0）。复现：改成 65536 保存 → 配置里有值 → 起任何任务、
   产出任意大小输出，行为与默认值毫无区别。建议要么接线、要么从设置页下架。
   B95 **未就此写断言**——断言「它不生效」等于把缺陷固化进判据。
2. **【账本措辞与实现不符，已按源码实际写】CFG-X1 的六项预算只有三项真被新任务采用。**
   进启动漏斗的只有 `defaultPerNodeTimeoutMs` / `defaultNodeRetries` / `sessionRestartBudget`
   （`services/launchRuntimeConfig.ts:154-171` → `services/startTaskDeps.ts:51`，每次启动重读）。
   `defaultPerTaskMaxDurationMs` / `defaultPerTaskMaxTotalTokens` 是 **RFC-108 PR-B 刻意不接线**
   （存量 config 持久化着旧的 1h 默认值，一旦消费会被 limits ticker 当硬上限取消任务，而
   `canceled` 不可 resume），并由 `packages/backend/tests/rfc108-launch-budget-timeout-floor.test.ts:50-56`
   正面锁着「不许泄漏这两个字段」——**照账本字面写会得到一条永远红的用例**。用例因此对这三项只断言
   「存得住 + 落盘」，对另外三项断言「新任务真的按它跑」。
3. **【文档层面容易误导，非缺陷】两条实现细节**
   - `POST /api/auth/pats` 的 scopes **不接受读点**：`grantableMatrixPoints`
     （`shared/schemas/permission.ts:1312-1318`）显式排除 `READ_POINTS`，写
     `scopes:['tasks:read']` 会被 `pat-scope-ungrantable` 拒；读权限由 `resolveTokenPermissions`
     （:1293-1303）按账号自动并入。
   - `mcpSurfaceEnabled` 的界面入口在 **Network 分区**（`?tab=network`），不是一个独立的
     「MCP 外部访问」分区——账本措辞会让人去找一个不存在的分区。

## RFC-319 B96 起草期撞到的产品缺陷（2026-08-26，事件中心视图域）

1. **【真实缺陷，P2】事件总览的「待处理投递」卡片统计的是「当前那一页」，不是全局。**
   `packages/frontend/src/routes/events.tsx:589-600` + `:257-270` 统计 `deliveries.data.items`
   （`limit=50`）。投递超过 50 条时系统性低估积压；更糟的是这个 query 跟着用户在「投递记录」
   页签里选的**状态 / 消费者筛选与页码**走——在投递页选了「已确认」再切回总览，卡片显示 0。
   复现：种 60 条 pending 投递 → 总览显示 50；再去投递页选「已确认」→ 回总览显示 0。
   用例因此**没有钉绝对值**，改成「翻某几条投递的状态、看卡片相对增减」的因果断言。
2. **【真实缺陷，P3】投递记录的空态不区分「真的没有」与「筛出来是空」。**
   `events.tsx:1075-1079` 恒用「还没有事件投递」文案。同一页面的 `DeliveriesPanel` 已经区分了
   `empty` / `filteredEmpty` 两档，这里没跟上。
3. **【真实缺陷，P3 / 死代码】`routes/webhooks.tsx:38-53` 的 `beforeLoad` 无条件
   `throw redirect`，`component: WebhooksPage` 永不渲染。** `WebhooksPage` / `WebhookManagement`
   整块、`webhooksPage.*` 一族 i18n key、`webhooks-tab-*` / `webhooks-panel-*` 全是死代码。
   **附带（本人变异实测）**：该重定向上的 `replace: true`（`:50`）在**任何可达路径上都没有可观测
   差异**——全仓没有任何指向 `/webhooks` 的应用内客户端链接（`to=`/`href=`/`navigate()` 三种写法
   均 0 命中），只能靠书签 / 粘贴地址整页加载进入，而整页加载时路由器的重定向本就替换而非压栈。
   去掉它 EVENT-X6 不红，这是「分支不可达」而非「用例假」。清理该页时可一并处置。
4. **【无缺陷，但反直觉，值得记档】触发规则的 `enabled` 闸有三层，改错层会白忙。**
   `services/webhookDispatch.ts:1184` 在现行事件中心链路上**不生效**（实测去掉行为不变）；
   真正生效的是 `modules/integration/infrastructure/sqliteCodeHostEventResponseDirectory.ts:76`
   的 `matching()`；第三层是 `event-routing-subscription-inactive` 的 422 兜底。
5. **【账本措辞与实现不符，四处，已按源码实际写】**
   - EVENT-34 漏掉最强的那条语义：**只出公开目录里的事件类型**。每次 Webhook 入站会发布**两条**
     `event_records`（兼容层 `code-host.event.*` + 公开的 `code-host.*`），全靠
     `sqliteEventStore.ts:896` 的 `eq(catalogVisibility,'public')` 挡住；这层一破用户会把同一次推送
     数成两次，且泄漏行标题退化成裸 id。照账本字面写只会得到「筛完还有行」级别的弱断言。
   - EVENT-29 措辞暗示四张卡都是全局统计，实际「待处理投递」是当前页统计（见第 1 条）。
   - EVENT-32 的「统一分页」不是一次 SQL 查两种，而是「exact 表分页 + 路由目录**全量内存合并**」
     （`eventCenterService.ts:352-376`），不加筛选的总数会随触发规则条数浮动。
   - EVENT-24 的级联**不在服务层**（`modules/integration/infrastructure/webhookTriggerAdministration.ts` 的 `delete` 只删主行），靠 FK
     `ON DELETE CASCADE` + 运行时 `foreign_keys=ON`（`platform/persistence/sqlite/databaseClient.ts`）。
6. **【语料设计取舍，接手者须知】** 事件中心有个后台通知 worker 会认领并 dead-letter 所有
   `subscriberKind='automation'` 的投递（`eventCenterService.ts:668-693` + `cli/start.ts:820-822`）。
   本文件的消费者刻意用 `employee-case` / `system` 两种**没有注册消费者**的 kind——否则种下的投递
   状态几秒内就被后台改光，所有状态断言全是薄冰。改这份语料的人请保留这一点。

## RFC-319 B97 起草期撞到的产品缺陷（2026-08-26，任务详情页签域）

1. \*\*【真实缺陷，严重度高，本人逐处复核过】~~「重试仓库准备」在任何启用了 `secret.key` 的部署里
   必然失败，且错误文案把原因指错方向。~~ —— 已于 2026-08-26 的 `3cc81b245` 修复（两处补 `secretBox`
   - `packages/backend/tests/repo-prep-retry-secretbox.test.ts` 先红后绿上锁）。下文保留原始诊断作为
     同类 bug 的判例：手搓 deps 就会漏字段，这已是第二次复发。**
     启动路径构造依赖时带着密钥箱：`packages/backend/src/routes/tasks.ts:321`
     `...buildStartTaskDeps(deps.db, deps.configPath, actor.user.id, deps.secretBox)`。
     而**重试路径手搓 deps、没有 `secretBox`**（`routes/tasks.ts:998-1006` 只给了
     `db` / `configPath` / `subagentLiveCapture` / `resolveLaunchRuntimeConfig`）。于是
     `retryRepoPreparation → startTask` 走到 `services/task.ts:1050` 的
     `unsealRepoUrl(row, deps.secretBox /* undefined */, deps.db)`：
     `services/repoCredentials.ts:105-111` 对「已封存但没有密钥箱」这一档**直接返回 null**，
     `task.ts:1051-1057` 随即抛 409 `cached-repo-credential-unavailable`，文案却写着
     **「sealed with a different secret.key?」**——真实原因是压根没接密钥箱，不是密钥换了。
     **同一缺口也在 boot 自动恢复的注入点**：`cli/start.ts:1492-1500` 的 `resumeDeps` 同样手搓、
     同样没有 `secretBox`（对照同文件 `:1097` / `:1128` / `:1282` 三处都老老实实走
     `buildStartTaskDeps(db, Paths.config, SYSTEM_USER_ID, secretBox)`）。因此
     `autoResumeOnBoot` 下这类任务每次 boot 白撞一次，直到被熔断隔离。
     **RFC-287 AC-11 承诺的这条唯一出口在真实部署里 100% 不可用**；它能活到今天，是因为
     `e2e/rfc319-repo-mirrors-and-launch.spec.ts` 的 REPO-15 只断言按钮**可见**、从没点过它。
     B97 **刻意不把「必然失败」写进断言**——那会变成一条阻止修复的用例。**修复已落地**（`3cc81b245`）：
     两处各补一个 `secretBox`，属 CLAUDE.md §RFC workflow 第 6 条的「单行 bug 修复」例外；
     错误文案的误导性措辞（「sealed with a different secret.key?」）**尚未改\*\*，仍是待办。
2. **【真实缺陷，P2 / 可用性】节点抽屉对 `done` 的 run 不给重试入口，后端却是允许的。**
   `components/tasks/NodeDetailDrawer.tsx:675-686` 的 `canRetryNodeRun` 不放行 `done`，而
   `services/task.ts:5526-5536` 的 `retryNode` allowedFrom **含 `done`**。结果「重跑一个已成功的
   节点」在界面上没有任何入口，只能直接调接口。这直接决定了 TASK-26 的可测形状——必须构造
   「上游有一次失败的历史尝试、重试后成功、下游已跑完」，再从 Stats 页签的运行历史点回那次失败尝试。
3. **【真实缺陷，P3 / UX】「全部改动被排除」呈现为绿色成功 chip。**
   `routes/tasks.detail.tsx:1930` 用 `nodeRunStatusToKind(run.status)`，而 `skipped-excluded` 的 run
   状态是 `done`，于是「什么都没推上去」显示成绿色成功（文案 `Only excluded changes`）。未写成断言。
4. **【账本措辞与实现不符，已按源码实际写】TASK-26 的「级联下游开关」并不控制「下游是否重跑」。**
   实测 `rerunCause` 序列：`cascade=false` 时下游**照样重跑**——上游产出变新，引擎按
   `stale-redispatch` 自行重派（`services/scheduler.ts:2565` 的 `isNodeRunFresh`）。开关真正控制的是
   「是否给下游铸 `retry-node-cascade` 作废行」以及是否取消下游 CALL 行的子任务。照账本字面写
   「下游不被重跑」会得到一条**永远红**的用例。判据因此改成对账 `rerunCause`：关掉 =
   `['initial','stale-redispatch']`，打开 = `['initial','stale-redispatch','retry-node-cascade','revival']`。
5. **【环境边界，非产品缺陷】TASK-X2 的「按需生成」在 e2e 里必然以失败收场**：变更叙述走
   `runSystemAgent`，其提示词不带 RFC-200 信封 nonce，而所有 stub 都在
   `packages/system-mocks/src/runtime/skeleton.ts:137-143` 的 `requireOutputOpen` 上 exit 3。
   所以「按需生成」那支锁的是**接线**（按钮真发 POST、守护进程真跑一趟、界面真把结果轮询回来
   并改写自己），「查看」那支按产品真实读路径（磁盘缓存 → GET → ready）写。

## RFC-319 B98 起草期撞到的产品缺陷（2026-08-26，前端外壳 / 登录回环 / 恢复）

1. **【真实缺陷，P2】全仓没有任何路由级错误边界。**
   `packages/frontend/src` 里 `errorComponent` / `notFoundComponent` / `CatchBoundary` /
   `ErrorBoundary` **零命中**，`router.tsx:184-188` 也没有 `defaultErrorComponent`。未知路由今天靠
   TanStack 的默认 Not Found 呈现（外壳仍在、可恢复，所以 UX-38 是绿的），但**任何路由组件抛异常
   都会整树白屏**，没有兜底。账本 UX-38 写的「路由级错误边界」这一半在产品里并不存在。
2. **【真实缺陷，P2】`copyText()` 的成功回执可以说谎。**
   `packages/frontend/src/lib/clipboard.ts:49` 拿 `document.execCommand('copy')` 的返回值当「复制
   成功」。变异实测：Chromium 在**选区为空**时照样返回 `true`，界面报「Copied」而剪贴板一个字节
   都没变。今天靠 `:47` 的 `ta.select()` 兜着，但一旦有人重构掉它，**只显示一次的 PAT 明文会静默
   丢失**。B98 已把这条钉死——UX-X2 改成「写哨兵值 → 复制 → 从另一个 page 读回系统剪贴板」，
   不再信任返回值。
3. **【真实缺陷，P3 / i18n】`RelativeTime` 的 `aria-label` 在英文界面里硬编码 CJK 全角括号。**
   `packages/frontend/src/components/RelativeTime.tsx:41` 是 ``aria-label={`${label}（${absolute}）`}``，
   不走 i18n，英文读屏用户会听到全角括号。UX-X4 的断言**按源码实际写**（`/3 min ago（.+）/`），
   不是按「应该」写。
4. **【真实缺陷，P3 / 一致性】`/agents` 列表行不显示相对时间，`/skills` `/mcps` `/plugins` 显示。**
   后三者都往 `ResourceSplitPage` 传了 `updatedAt`，只有 `routes/agents.tsx` 没传，于是
   `ResourceSplitPage.tsx:470-473` 那段在 `/agents` 上整段不渲染。同一套分栏列表四个域三种行为。
5. **【真实缺陷，P3 / 文案】首启欢迎屏说「Four tracks」，界面只渲染三张。**
   `packages/frontend/src/i18n/en-US.ts:2932-2933` 写 `'Four tracks: …'` 并列举四件事，而
   `components/Onboarding.tsx:93` 的 `tracks` 与 `routes/onboarding.tsx:24-28` 的 `FLOWS` 都只有三条。
6. **【测试判据自身的缺口，已就地补强】开放重定向防线的「协议相对」半边此前没人守。**
   `routes/auth.tsx:29-32` 的 `safeInternalRedirect` 用 `/^\/(?![/\\])/`，那个 lookahead 专为
   `//evil.example/x`（浏览器当成另一个主机）与 `/\evil.example/x` 写。起草版只试了
   `https://evil.example/x`——把 lookahead 去掉只留 `/^\//`，绝对地址那条照样被拒、用例照样绿。
   本人变异实测发现后已在 UX-04 补上这两种形态，补后同一变异当场红。
7. **【可测性缺口，记档】UX-11 的「Activity hidden + 导航阻断」半边今天无法从测试端构造。**
   `AppShell.tsx:119-124` 的 `preserveDestination` 需要「同一路径先被授权过、随后 `/me` 回到
   pending/error」；React Query 在已有 data 后失败会保留 `status:'success'`，只有 queryKey 变
   （换 token）才回 pending，而 `stores/auth.ts` 没有 storage 监听，测试端换不了 token。B98 覆盖的
   是冷加载那一支（未解出 → 不挂载 + 可重试横幅 + 重试恢复）。
8. **【账本核对，未改状态】UX 域有十行标着 gap、实际已有真覆盖**（UX-05/06 → `identity-access.spec.ts`；
   UX-24 → `inbox-badge-live.spec.ts`；UX-26 → `rfc319-settings-sections.spec.ts`；UX-34 →
   `rfc319-agent-delete-and-refs.spec.ts`；UX-36 → `rfc244-task-operations.spec.ts` 等；UX-39 →
   `rfc319-users-and-account.spec.ts`；UX-40 → `rfc319-memory-fusion-and-badges.spec.ts`；UX-41 →
   `rfc199-save-reliability.spec.ts`；UX-33 → `rfc319-event-center-views.spec.ts`）。**本批没有据此
   改状态**——逐条核验证据标题是否逐字存在、tier 是否对得上，是一次独立的对账工作，留给后续批次。

## RFC-319 B99 / B100 起草期撞到的产品缺陷（2026-08-26，数字员工授权 + 身份与权限）

1. **【真实缺陷，P2 / 授权边界，本人按源码复核 + 起草侧实跑复现】仓库组作用域只在前端收窄，
   服务端不校验组成员资格。**
   `packages/backend/src/modules/development-automation/composition/employeeTypePackage.ts:3730-3739`
   里那道「目标仓库必须落在员工职责范围内」的判据**只覆盖 `scope.kind === 'repository'`**；
   `repository-group` 分支直接 `repositoryRef = requestedRepositoryRef`，**没有任何组成员校验**。
   起草侧实跑复现：给一个 `workScope = {kind:'repository-group', repositoryGroupId: G}` 的员工直接
   `POST /api/digital-employees/{id}/cases`，`target.repositoryId` 填一个**组外**仓库 → **HTTP 201，
   案例正常建立**。用户面影响：任何能发起任务的人（含脚本 / PAT 路径）可以让一名「只负责 A 组」的
   员工去改 A 组之外的仓库，而它的连接 / 策略 / 岗位配置对那个仓库并不适用。
   **不对称本身就是判据**：单仓那半边是严格校验的，组那半边不是。
   B99 **未写成断言**（写 403 是假期望、写 201 是把缺陷固化），DE-X5 只锁前端清单收窄那半边。
   **修法需要决定语义**（在 intake 处按哪一份组快照校验成员资格），不属「单行 bug 修复」例外，
   建议单独立 RFC 或至少呈用户裁决后再动。
2. **【真实缺陷，P2】前端对 `forcePasswordChange` 零消费——「强制改密」只活在数据库列里。**
   后端三处信号齐全（`routes/auth.ts:121` 登录回执带 `mustChangePassword`、`:294-310` 置位期间放行
   省略的 `oldPassword` 并在改完后清零、用户行有列），而
   `grep -rn "mustChangePassword\|forcePasswordChange" packages/frontend/src` **零命中**：登录页拿到
   回执直接 `setToken` + 跳转（`routes/auth.tsx:201-206`），`GET /api/auth/me` 也不回这个字段。
   复现：`/users` → Manage → Reset password → 勾「Require another password change at next sign-in」
   （**默认就是开**）→ 该用户用临时口令登录 → 直接进 `/agents`，界面自始至终不提改密。后果是管理员
   发出去的临时口令会被长期使用。IAM-X1 **只锁后端三处信号、刻意不锁跳转目的地**，将来补引导页时
   这条用例应当依旧全绿。
3. **【真实缺陷，P2】`AclPanel` 把 409 静默吞掉：用户的改动被丢弃且零反馈。**
   `components/AclPanel.tsx:599` 的错误段要求 `mutationBelongsToSession`；而 `onError` 自己触发的
   `invalidateQueries`（`:271`）会把 `fetchStatus` 变成 `'fetching'` ⇒ `liveCanManage` 转假（`:186-196`）
   ⇒ `lostManage` 判真（`:275,290`）⇒ `manageSessionRef += 1` + `setDirty(false)` + `save.reset()`。
   起草侧实测：409 之后 4 秒内 40 次采样，`.form-actions__error` **恒空**、`acl-save` **恒 disabled**。
   同段注释（`:264-272`）写着「The error text shows via describeApiError」——**这句承诺现在不成立**。
   服务端没有被覆盖（`aclRevision` 仍是并发写者的），所以是反馈缺失而非数据损坏。
4. **【真实缺陷，P3】内置资源的权限弹窗仍提供一个必然失败的保存入口。**
   `services/resourceAcl.ts:741` 的 `canManage` 只看 `canGovernAccess`、不看 `builtin`，而
   `routes/resourceAcl.ts:184-185` 的 `assertNotBuiltin` 一定把保存打回 `builtin-readonly`。
5. **【真实缺陷，P3 / 死代码】OIDC「把第二个身份绑到已登录账号」这条路径没有入口。**
   `auth/oidc/flow.ts:50` 的 `linkUserId` 与 `routes/oidc-auth.ts:185-208` 的整段 link 分支存在，
   但全仓没有任何调用方传 `linkUserId`，`/account` 上也没有「关联身份提供方」按钮。
6. **【真实缺陷，P3 / i18n】`workScopeSummary` 被硬编码冻结成中文。**
   `modules/digital-employee/application/authoringService.ts:2785` 写死
   `runtime.summarizeWorkScope(encodedScope, 'zh-CN')`，与查看者语言无关；英文界面的员工卡片摘要
   会念出「任务启动时指定仓库」。DE-16b 因此改断言「卡片里不得出现具体仓库 URL」（语言无关）。
7. **【测试判据自身的缺口，已就地修好】IAM-48 的「内置代理不进用户面列表」原本是一条恒真断言。**
   起草版写 `getByRole('link', { name: 'aw-skill-merger', exact: true })` → `toHaveCount(0)`，而
   `ResourceSplitPage` 的卡片是整块 `<Link>`，可访问名是卡内全部可见文字拼起来的（名字 + 描述 +
   徽标），`exact: true` **在场也匹配不到**。本人变异实测：把 `routes/agents.ts:113` 的
   `excludeBuiltinAgents` 整个摘掉，用例照样绿。已改成按卡片自己的 testid
   （`split-card-${BUILTIN_MERGER_AGENT_ID}`）定位，改后同一变异当场红。工作流那半边用的是真 testid
   （`workflow-card-aw-skill-fusion`），本来就是好的。
8. **【账本措辞与实现不符，已按源码实际写】**
   - IAM-35 的标题「配置资源写门只认 owner」在 RFC-324 之后不再成立：`write` 档授权者**可以**
     revise / publish（`services/resourceAcl.ts:643-660`），只有治理面（archive / 改名 / 转让 / 再授权）
     仍只认 owner（`:621-633`）。用例写成 public → read → write 三档矩阵。
   - DE-X4 的「体积上限校验」实现回的是 **422 `employee-upload-too-large`**，不是直觉上的 400/413。
   - DE-08 的 program 工具授权门与**工作流里 script 节点的 `scripts:author` 字段门**
     （`modules/resource-catalog/domain/scriptAuthorGate.ts:46`，RFC-456 前在 `services/`）是两道门；夹具必须由 admin 建合同工作流，否则这条用例
     证的是另一道门。

## RFC-319 B101 起草期撞到的产品缺陷（2026-08-26，工作流检查器 / 画布右键）

1. **【真实缺陷，中高，起草侧实跑复现 + 本人按源码复核】右键菜单不会把命中的节点真正纳入选择，
   于是「删除」删错对象。**
   `packages/frontend/src/components/canvas/WorkflowCanvas.tsx:2658-2661` 的 `handleNodeContextMenu`
   在右键时写 `setSelection({nodes:[node.id],edges:[]})`，注释也写明「Make sure the right-clicked node
   is part of the selection」；而 `:2903-2921` 的 `onSelectionChange` 会在**任何 node/edge 更新之后
   重新触发**（该处注释自己写着这一点），用 xyflow 侧仍然只含**旧**节点的 `selected` 标志把
   `selection` 盖回去——右键**不会**翻转 xyflow 的 `selected` 标志。于是 `:1967-1993` 的
   `deleteSelected` 读到的是旧选择。
   **复现**：先左键点中节点 `inner`，再**右键** `alpha` → 菜单 → Delete。落库结果是 `['alpha','box']`
   ——被删掉的是 `inner`，`alpha` 还在。同一根因也解释了已记录的「Ctrl+A /『Select all』是空操作」
   （`:1921-1927` 同样只写 React 侧选择态）；菜单里的 Copy 读同一份 `selection`，很可能同样错位。
   **严重度中高**：删除不可逆，且用户没有任何视觉线索（右键不改任何 `selected` 类）。
   B101 未把错位行为写成期望，WF-15 只验「右键命中的就是当前选中的那个」这条正常路径，并在用例
   上方注释存证。
2. **【账本与实现不符：两条假 gap，建议改账本而不是新写用例】**
   - **WF-X2「聚焦选中」相机动作**已被 `e2e/rfc250-workflow-camera.spec.ts:1005` 完整覆盖（无选中时
     按钮 disabled → 选中后 enabled → 点下去缩放真的上去且 `data-camera-mode='readable-focus'`），
     只是那条 test 的标题挂的是 **WF-23**。建议把 WF-X2 的 evidence 指向同一条 test，或与 WF-23 合并。
   - **WF-25「模板起步弹窗」**已被 `e2e/rfc319-canvas-editing-ops.spec.ts:872` 的 WF-24 用例覆盖到底
     （选模板 → 逐字预览 `Creates 3 nodes and 2 connections.` → apply 后节点/边/inputs 全部回读落库
     → 一次撤销退回空画布）。**唯一真正没覆盖的残余**是「画布非空时先要一次『替换』二次确认」
     （`WorkflowStarterDialog.tsx:221-225`）。建议 WF-25 降为 partial 并把口径收窄到那条分支。
   - **本批未据此改任何行的 status**——逐条核验证据标题是否逐字存在、tier 是否对得上，是一次独立的
     对账工作。
3. **【产品可达性，建议账本改挂】WF-X5「code-round 节点的只读检查器」在工作流编辑器里不可达。**
   `packages/shared/src/schemas/workflow.ts:81` 的 `SYNTHESIZED_ONLY_NODE_KINDS` +
   `workflow.validator.ts:1350` 明确拒绝任何用户提交的定义里出现 `code-round`，
   `nodePalette.ts:241-248` 也把它归进 `internal` 段、`buildPalette` 不产出。它只在**已跑完的
   code-round 任务快照**里可达。建议 WF-X5 的证据改挂到数字员工 / code-round 任务详情那条链
   （`rfc319-digital-employee-*` 域），不属于 WF 前缀。

## RFC-319 B102 起草期撞到的产品缺陷（2026-08-26，代理编辑与资源配置）

1. **【账本措辞与实现不符 + 一条真缺口，P3】AGENT-28 的「体积上限」在实现里根本不存在。**
   `packages/frontend/src/lib/agent-import-preview.ts:193-196` 的 `validateAgentMarkdownFile`
   **只判扩展名**；`components/FileDropzone.tsx` 没有 `maxBytes`；`AgentImportDialog.tsx:276` 直接
   `await file.text()` 把整个文件读进内存。照账本字面写「超出体积上限」会得到一条**永远红**的用例，
   B102 因此只锁扩展名闸。严重度 P3（纯前端本地读取、无服务端放大），但「一个 800MB 的 .md 会让
   标签页卡死」这条路今天确实敞着。建议把账本这一行的措辞改成「扩展名」，或另立产品 issue。
2. **【实测记录，非缺陷，防未来误删】`isRuntimeOnlyAgentPatch` 是内置代理写面的唯一防线，没有第二条腿。**
   起草侧变异实测：把 `routes/agents.ts:274` 的
   `if (!(isBuiltinRow(existing) && isRuntimeOnlyAgentPatch(body)))` 放宽成 `if (!isBuiltinRow(existing))`
   之后，一发 `{runtime, description}` 的混合补丁**真的把 `description` 写进了 `aw-skill-merger` 行**。
   与下面第 3 条形成对照：这条没有任何兜底，AGENT-45 的价值因此高于起初估计。
3. **【实测记录，非缺陷，防未来误删】`agent-name-in-use` 的 409 靠两条腿，两条都删会降级成 500。**
   `services/agent.ts:826-828` 的事务内重名预检 + `:840-846` 把 `agents_owner_name_unique` 违例
   重映射成同一个 `ConflictError`。变异实测：只删预检仍 409（DB 兜住）；两条腿都删，用户拿到
   `{"code":"internal-error"}` **500**。记此以免未来「清理冗余」的重构把它当死代码删掉。
4. **【e2e 基建缺口，挡住三条能力，需单列任务】RES-30 / RES-32 / RES-33（npm registry 安装 / 检查更新 /
   升级基线）今天无法覆盖。** `services/pluginInstaller.ts:236-280` 走的是**真 `npm install`**
   （PATH 没有 npm 就 `npm-unavailable`），而 `e2e/harness.ts:596-610` **没有**把
   `AW_SYSTEM_MOCK_NPM_REGISTRY_URL` 接成 `npm_config_registry`——直接写用例会去打真实 registry
   （网络依赖 + 不确定性，CI 上大概率红）。要覆盖必须先给 harness 加一行 registry env 接线，
   属 e2e 基建改动，超出本批「零生产改动」授权。**建议单列一条 harness 任务后再回填这三行。**
5. **【账本核对，未改状态】两条疑似假 gap**（与 B98 §8 同类，仍留待独立对账）：
   - **AGENT-39「从配置包创建代理」**——`e2e/config-package-import.spec.ts` 三条用例整条流水线都在
     `/agents/new` 的导入配置包页签上跑（预览干跑 + 两项新建 + 复用既有），只是证据登记在 RES-39 名下。
   - **AGENT-X1「设置页给内置 aw-skill-merger 换 runtime 并保存」**——
     `e2e/rfc319-settings-config-sections.spec.ts` 的 CFG-21 / CFG-22 已走完整条界面路径并回读
     `/api/agents/00000000000000000000000001` 断言 `runtime` 落库。
     B102 因此**没有**写重复用例，改去补它们没碰的写面边界（AGENT-45）。
6. **【按源码实际改写的断言】`resolveRefsUsableById` 的 `missing` 回显的是输入 token 而非展示名**
   （`services/resourceRefs.ts:411`，正确行为）：实测形状是 `[{type:'agent', name:'<输入的 id>'}]`。
   顺手把「响应体里不得出现那条私有资源的展示名」锁成断言——这条 D1 隐私性质此前在 e2e 侧无人看守。

## RFC-319 B103 起草期撞到的产品缺陷（2026-08-26，记忆注入 + 工作组房间）

1. **【真实缺陷，P2 / i18n，本人复核确认】注入快照卡的 `repo_group` 分档没有文案，界面直接打出原始 key。**
   `packages/frontend/src/lib/injected-memories-card.ts:40` 的 `SCOPE_ORDER` 自 RFC-248 起是**五档**
   （`agent / workflow / repo / repo_group / global`），而
   `packages/frontend/src/i18n/en-US.ts:6729-6732` 与 `zh-CN.ts:12855-12858` 只有**四条**
   （agent / workflow / repo / global，本人 grep 确认无 `repo_group`）。
   `components/node-session/InjectedMemoriesCard.tsx:66-72,100-106` 按
   `nodeDrawer.injectedMemoriesGroup_${scope}` 取文案，于是该档的 chip 与小标题直接显示
   `nodeDrawer.injectedMemoriesGroup_repo_group`。旁证：组件里那两处 `as` 联合类型也只列了四个字面量。
   复现：仓库组启动 + 一条 `repo_group` scope 的已批准记忆 → 跑完 → `/tasks/:id` 点 agent 节点 →
   展开 Injected memories。B103 因此只断言结构 class（`.injected-memories-card__group--repo_group`），
   **没有**把这个文案写进断言。
2. **【死分支，如实登记，不为可测而改产品】MEM-49 的「候选行语言徽标」在产品里够不到。**
   `components/memory/MemoryRow.tsx:70-79` 的徽标只在 `memory.status === 'candidate'` 时渲染，而
   `MemoryRow` 全仓三个消费方**全部只拉 approved/archived**：`MemoryAllList.tsx:81`（`status: view`，
   `view` 类型即 `'approved' | 'archived'`）、`MemoryByScopeBrowser.tsx:24`、`MemoryScopedList.tsx:30`。
   候选行走的是 `MemoryApprovalQueue`，根本不用 `MemoryRow`。`services/memory.ts:266-274` 那段专门为
   候选行算 `outputLang` 的代码同样没有用户面读点。
3. **【覆盖边界，如实登记】WG-40 的「同批 ×N」徽记在现有 showcase 夹具下够不到正向。**
   `FcTaskListCard.tsx:56` 要求两张卡共用同一个 `nodeRunId`，而该场景跑出的三张卡各自独占一个 run
   （批量认领都是 batch of 1）。判据因此写成「徽记数 == 共用 run 的卡数」——它锁的是**反方向**
   （改成 `>= 1` 会给每张卡挂「同批 ×1」，变异当场红），正向那一半如实登记为未覆盖。
4. **【账本核对：八处假 gap，本批据此换掉了原定条目，未改任何行的 status】**
   - MEM-21 / MEM-X2 / MEM-X3 → `e2e/fusion-review-surface.spec.ts:285/427/469/521` 已完整覆盖
     （融合分区列表 + 徽章 + 空/错态互斥 + 点行进详情、带反馈驳回 → iteration+1、两步确认取消）。
   - MEM-43 / MEM-X10 → `e2e/task-feedback-distill.spec.ts`（登记在 HUMAN-47 / HUMAN-X6 名下）四条
     用例已锁「写下去真的排进蒸馏 + 已送蒸馏标」「3 秒节流」「看不见与不存在逐字节同形」「深链落到
     具体那一条」。B103 只补 MEM-44 剩下的半边（失败横幅 + 草稿不丢）。
   - MEM-49 的设置页半边 → `e2e/rfc319-settings-config-sections.spec.ts` 的 CFG-21 已走过
     `Memory distill runtime` 选择器与语言选择，一次保存落库 + 落盘 + 重载回显。
     与 B98 §8、B102 §5 同类，仍留待一次独立的账本对账。
5. **【三层冗余守卫，实测记录】动态工作流组「没有聊天室」由三层保证，只掐前两层不红。**
   `lib/task-detail-tabs.ts:263` 的 capability、`DYNAMIC_WORKGROUP_TAB_ORDER`（不含 chatroom）、
   以及 `routes/tasks.detail.tsx:376` 的硬编码 `chatroom: false`。本人变异实测：前两层同时掐死，
   WG-X3 仍绿——决定性的是路由层那一处覆盖。记此以免未来重构误判前两层是死代码。

## RFC-319 B104 起草期撞到的产品缺陷（2026-08-26，意图会话 + 设置分区）

1. **【~~疑似真缺陷~~ —— 2026-08-26 复核**未能复现**，判定为环境态而非产品缺陷】call-workgroup 节点在
   scratch 父任务下卡在「发起子任务之前」。**
   **复核结论（在 `origin/main@b8c24a5c` 全新构建上做）**：scratch 与真仓库两种父任务**都跑得通**——
   scratch 约 1.0s 内 stamp `child_task_id`、父任务 1.2s 到 `done`；真仓库在 `__repo_prep__` 完成后约
   0.8s stamp。带上游端口 + 输出节点的完整链（`input → call-workgroup → output`）同样跑通，`result`
   与 `report` 两个端口都拿到值，子任务的 `spaceKind='inherited'`、`invocationDepth=1`，房间 config 的
   `goal` 是父侧渲染后的字面量。最终交付的 `e2e/rfc319-workgroup-dynamic-and-calls.spec.ts` 的
   `beforeAll` 每次都真跑这条链，**连续 7 次运行全部在 120s 预算内到 `done`**（每次约 9s）。
   **因此 WG-42 / TASK-X4b 正常落地，没有留 gap。**
   原始报告的现象（`status='running'`、`child_task_id=null`、零 WARN/ERROR）与两处**静默等待**吻合，
   留作将来复现时的定位起点：`services/scheduler.ts:3533` 的 `budget.acquire`（daemon 级单例
   `ChildTaskBudget`，排队时不打日志，只有 60s 后的 `child-task slot wait exceeded 60s`——原报告称
   「跑满 120s 零 WARN」，若属实则**基本排除**这条）与 `:3566` 的 `createIsoUnderLock`（per-task 写
   信号量，同样不打日志）。**以现有证据看更可能是那次运行的环境态（配额被占 / 单例脏），而不是产品缺陷。**
   下面保留原始诊断作为复现时的对照。
   ~~原判定：~~
   起草侧全走产品接口复现：建普通 agent → 建 `mode:'leader_worker'` 且成员只含该 agent 的工作组 →
   建只含 `{kind:'call-workgroup', workgroupName, workgroupId, goalTemplate}` + `output` 的工作流 →
   `POST /api/tasks { workflowId, name, scratch: true }`。
   现象：`node_runs` 里 `call_wg` 一直 `status='running'`、`child_task_id=null`、`merge_state=null`、
   `finished_at=null`；`tasks` 表只有父任务一行；跑满 120s 无变化；**daemon.log 一行 WARN/ERROR 都没有**
   （logLevel 提到 debug 也只多出 `req` 行，调度链零日志）。
   定位区间：`services/scheduler.ts:3499-3600`。`child_task_id` 的写入（:3601）在
   `launchCallWorkgroupChild` **之前**，它是 null ⇒ 卡在 `mark-running`(:3496) 与该写入之间，即
   **深度闸 / `budget.acquire` / `createIsoUnderLock`** 三者之一。已排除：深度闸（默认 3、childDepth=1，
   且失败会落 `failed` 而非挂起）、闭包缺失（会落 `workflow-call-ref-missing`）、`createNodeIso` 的
   passthrough 分支（无论如何都会打一行 `canonical worktree is not a git repo` 的 warn，日志里没有）、
   `ChildTaskBudget` 容量（默认 8，`counted`/`held` 皆空）。
   即便夹具本身不成立（比如 call-workgroup 本就不支持 scratch 父任务），**产品也应当判定失败并落 typed
   error，而不是无声挂到超时**——这是 RFC-243 call-workgroup 运行期的唯一入口，失败形态是「任务永远
   转圈 + 零日志」，运维无从归因。
2. **【账本措辞与实现不符，已按源码实际写】CFG-45 的判别面不是运行时名。**
   `node_runs.runtime` 存的是**协议**（`'opencode' | 'claude-code'`，`scheduler.ts:1221` 的
   `frozen.protocol`），不是运行时行的名字。照账本字面写「node_runs.runtime 变成新运行时的名字」会得到
   一条永远红的用例。B104 改用 `runtime_params_json` 里的运行时档案（model）做判别面，并顺带锁住
   「冻结不可被事后改默认改写」。
3. **【测试判据自身的边界缺口，已就地补上】CFG-28 漏了「两个值相等」这一格。**
   判据是「正文期 > 整行期才拒」，等号那一格合法。起草版用的三组值（30/90、120/90、30/10）里没有
   等值对，因此把闸从 `>` 放宽/收紧成 `>=` 用例照样绿（本人变异实测）。已补一段「相等必须放行 +
   两个值一起落库」的断言，补后同一变异当场红。
4. **【账本核对：TASK 域 7 条 gap 里 6 条名不副实，本批因此一条 TASK 用例都没交】**
   - TASK-34 → `e2e/rfc319-worktree-and-commit.spec.ts:828`（REPO-X1）已覆盖懒加载 / 真实内容预览 /
     超 2 MiB 降级 / 原始字节下载。
   - TASK-35 → 同文件 `:909`（REPO-X2）已覆盖真工作树 → 接口 → 面板的 diff 渲染。**真缺**的只剩
     结构化 diff 的作用域切换（`scope=node:<runId>`）与 1 MiB 截断提示（`util/git.ts:2263`）。
   - TASK-38 → `e2e/task-feedback-distill.spec.ts` 四条已覆盖。
   - TASK-39 → `e2e/task-questions-board.spec.ts`（5 条）+ `task-questions-board-ui.spec.ts`（2 条）。
   - TASK-44 与 CFG-29 → **两行互为重复且都假**，`e2e/rfc319-ops-settings-panels.spec.ts:740`（OPS-037）
     已覆盖 dry-run 预览一行不删 → 确认后真删 → 审计行 → 未超期任务不受牵连。
   - TASK-03 → `e2e/rfc319-workgroup-launch-and-config.spec.ts:928`（WG-24）已覆盖。
   - TASK-X4b → 账本写「展开只对 `page.route` 假数据点过」**已不成立**：
     `e2e/rfc319-task-list-and-filters.spec.ts:1051`（TASK-17）用的是 `seedTasks` 真落库的 1 父 + 60 子。
     真缺的只剩「子任务由 call-workgroup 在运行期真的启出来」，而它撞上第 1 条的卡死。
     **注意这行 tier 是 `pr`（TASK 域唯一一条），接手者标题不要带 `@nightly`。**
5. **【账本核对：CFG / INTENT 另有 7 条假 gap，本批据此换行】** CFG-08 →
   `e2e/settings-outcome-unknown.spec.ts:49`（RES-08）；CFG-30 → OPS-036；CFG-32 → OPS-032（只差
   「保存后真落库」一格，已由本批 CFG-06 顺带补上）；CFG-44 → OPS-016；CFG-X6 → webhook ingress URL 由
   `rfc319-webhook-endpoints.spec.ts:313`、文档片段 origin 由 CFG-40 覆盖（只差 MCP endpoint 的 origin）；
   CFG-03 → `e2e/ux-consistency.spec.ts:602/772/981`；CFG-X5 → CFG-07 已覆盖 neutral/attention 两种，
   只差 `danger`；INTENT-X8 → `rfc319-intent-timeline-and-turns.spec.ts:951`（INTENT-21）已 SIGKILL 重启并
   断言 `intent-run-daemon-restart` + `captureState='incomplete'`。
   **本批同样未据此改任何行的 status**——与 B98/B102/B103 一致，留待一次独立的账本对账。

## RFC-319 B105 起草期撞到的产品缺陷（2026-08-26，运维清扫 + 事件入站 + 仓库）

1. **【真实缺陷，中危，未写成断言】`/tasks/new?editScheduled=` 回填丢掉工作流输入，可选输入会被静默清空。**
   `packages/frontend/src/routes/tasks.new.tsx:641-661` 的 seed 效应调了 `applyWizardSeed(seed)`，`:609`
   里有 `setInputs(seed.inputs)`，`lib/task-wizard.ts:374-381` 也确实把 `payload.inputs` 的字符串项带了
   出来——**但界面上那个输入框是空的**。起草侧本机实测：建一条 `launchKind:'workflow'` 的定时任务、
   `launchPayload.inputs = {topic:'scheduled'}`（`GET /api/scheduled-tasks/{id}` 回读确认原样在库）→
   详情页点 `scheduled-edit-config` → `wizard-task-name` **正确回填**，而工作流声明的 `Topic` 输入框
   value 为空串，`stepper-next` 因 `missingRequired` 恒灰（`tasks.new.tsx:1119-1127`）。
   **危害分两档**：必填输入 ⇒ 用户每次改配置都要把输入重打一遍（可见的烦人）；**可选输入 ⇒
   `missingRequired` 不拦，而保存是整份 `launchPayload` 替换（`:1690-1697`），那个值被静默清空**
   ——这是数据丢失形态。B105 的用例按产品实际行为走（自己把 `Topic` 填上再保存）并断言「填进去的值
   原样落库」，所以将来修好也不会红。
2. **【账本措辞与实现不符】`observer_activations.state` 的 `'blocked'` 是**从未被任何代码写入**的状态。**
   `modules/event-center/public/types.ts:101`、`domain/model.ts:220`、`db/schema.ts:5373` 三处都声明了它，
   前端 `routes/events.tsx:677,684` 还为它写了渲染分支；但 `modules/event-center/**` 里除这三处类型声明
   外零命中，`sqliteEventStore.ts` 的 `settleObserver` 失败路径只写 `lastErrorCode`（`:1205-1226`）、
   不改 `state`。EVENT-36 账本行写的「异常显示 blocked」照字面写就是一条**永远红**的用例。B105 按源码
   实际只写了前两个分句（有订阅才轮询 / 无人关注即停止）。
3. **【死列 + 死索引，建议单独立项】`tasks.webhook_trigger_id` / `webhook_fire_id` 在现行入站链路上恒为 NULL。**
   RFC-300 之后 webhook 投递统一经事件中心分发，`services/webhook/webhookDispatch.ts:1049-1064` 的 invoker
   分流只要 `eventSubscriptionId`/`eventDeliveryId` 有值就走 `type:'event'`，任务上写的是
   `launch_origin='event'` + `event_subscription_id='route:<触发规则 id>:<摘要>'` + `event_delivery_id`，
   那两列全空（起草侧实测原始行为证）。`db/schema.ts:1225` 还挂着 `idx_tasks_webhook_trigger`。
   B105 的断言写在**活着**的那三列上。
4. **【审计文案与实现不符，照抄会得到假红】OPS-X4 的建议参数 `periodicOrphanReconcileMs: 2000` 不可用。**
   `packages/shared/src/settingsNumericBounds.ts:72-78` 声明 `positiveMin: 60_000`（`PUT /api/config` 会 422），
   `platform/background/managedPeriodicJob.ts:75-92`（RFC-456 前在 `services/`）的 `minPositiveMs: 60_000` 会把 2000 判非法并**把这条 loop 整个
   禁用**（`onInvalid` → `enabled=false`）。照抄那个数字会得到一条「怎么等都不发生」的假红。B105 用的是
   合法下限 60_000，代价是那条腿真等 60 多秒。
5. **【账本噪声，建议清理】`e2e/git-protocols.spec.ts:192-198` 是一个用例体为空的 `test.describe.skip`。**
   注释自述需要 daemon 先长出自定义 `GIT_SSH_COMMAND` 能力。它让 REPO-42 看起来「有覆盖」而实际一行断言
   都没有。本批未动（不改别人的 spec）。
6. **【测试判据自身的强度缺口，已就地收紧】EVENT-X2 原本只断言 `nextRunAt` 「变了」。**
   把重算换成**任何**别的数字都能满足 `not.toBe(原值)`（本人变异实测：写成 `now + 999_999_999`
   用例照样绿）。已补一条与时区无关的硬性质——每周规则的下一次触发必然落在此刻之后、且不超过 7 天
   ——把「变了」收紧成「算对了」，补后同一变异当场红。
7. **【账本核对：两条假 gap，未改状态】**
   - **UX-42**（仓库批量导入的浏览器实时进度表）**并非空白**：
     `e2e/rfc319-repos-list-and-import.spec.ts:539` 的 REPO-03 已在浏览器里挂 `page.on('websocket')`、
     断言 socket pathname 逐字等于 `/ws/repo-imports/{batchId}`、数 `row.update` / `batch.completed` 帧，
     并用「快照接口只被读过 1 次」排除轮询解释——比账本对 UX-42 的描述覆盖得更严。
   - **OPS-044b**（单二进制冒烟跑通 doctor）已被 `e2e/rfc319-ops-doctor-and-migrate.spec.ts:247`（OPS-010）
     覆盖；唯一分歧是「跑的是 `dist/agent-workflow-e2e-*` 而非 release 产物」，属产物命名口径。

## RFC-319 账本对账批（2026-08-26）：16 条假 gap 已销，10 条部分覆盖 + 7 条 tier 不一致待决

前五批起草者在开工前 grep 既有 e2e 时，反复撞见「标着 `status:'gap'` 其实已有真覆盖」的行，累计点名
33 条。本次**逐条读 test 正文**核实（不是关键字匹配——那种做法我先试过一次，把 MEM-21 匹配到了毫不
相干的 INTENT-50 上，是彻底的假阳性），结论如下。

**已销 16 条**（改 covered + 挂逐字 evidence，gap 105 → 89）：AGENT-X1、CFG-29、CFG-30、CFG-44、
MEM-21、MEM-43、MEM-X2、OPS-044b、TASK-03、TASK-38、TASK-44、UX-26、UX-33、UX-34、UX-40、UX-42。

**待你决定的三类残留：**

1. **部分覆盖（10 条，仍是 gap，缺的那一片已写清）**——补它们只需在既有 spec 上加断言，成本远低于新写：
   - UX-24：点行后**没断言抽屉关闭**；只走 clarify 行、review 行没走；徽标的三路求和口径没验。
   - UX-41：只有「显式冲突不静默覆盖」，**正向的跨标签实时传播整片缺失**。
   - MEM-X3：两步确认 + 停引擎 + 服务端拒 approve 都有；**`applying` 中不许取消那一支零覆盖**
     （`services/fusion.ts:1755-1775` 的 CAS，全仓 e2e 无 `fusion-terminal` 命中）。
   - MEM-X10：只对 **GET** 做了 missing/invisible 逐字节同形；**POST 用外人 token 的 404 同形没验**。
   - TASK-34：懒加载 / 预览 / 下载 / >2MiB 四片都在；**`worktree-files-refresh` 按钮全仓 e2e 零命中**。
   - TASK-39：四片行为都验了，但**全走 REST 驱动**；界面上的 `tq-add-question` / `tq-stage-{id}` /
     `tq-batch-dispatch` 三个控件全仓 e2e 零命中，而账本行写的是「task-questions 页签」。
   - CFG-32：**bindHost 的保存没有任何用例**（只有 `ux-consistency` 的可见性断言）。
   - CFG-03：窄屏折叠有，**「并可切换」缺**——`rfc319-settings-sections.spec.ts:147-156` 的 compact 分支
     因所有用例都在 1280 宽跑而从不执行。
   - UX-05：密码登录与 OIDC 都有，**一次性 token 登录缺**（`auth.tsx:341` 的 `auth-token-form` 与
     `auth-bootstrap-handoff` 全仓 e2e 零命中）。
   - INTENT-X8：SIGKILL 重启那半有，**「排队中的上下文后继被恢复」整片缺失**。
2. **内容核实通过、但 tier 与用例标签不一致（7 条，一行未动）**——改 covered 会当场触发
   `tierWiringMismatches`。账本写 `tier:'nightly'` 而线索用例**没有** `@nightly`（即它们每次 PR 都在跑）：
   AGENT-39、UX-06、UX-36、CFG-08、WF-X2、WF-25，外加 UX-05 / UX-41 / CFG-03（这三条内容也不完整）。
   **两条出路**：把账本 tier 改成 `pr`（承认它们跑在 PR 腿），或给那些用例补 `@nightly`（会把它们移出
   PR 腿，削弱现有防护）。**倾向前者**——那些用例本来就跑在 PR 腿上，账本该跟实现走。
3. **线索被推翻、仍是真 gap（1 条）**：**UX-39**「在线状态圆点随 `/ws/presence` 实时增删」。
   线索指向的 `rfc319-users-and-account.spec.ts` 的 IAM-42 锁的是**权限门**（有 `users:presence` 有点、
   收回后逐字节只少那几个 span、无权限不建连接），圆点消失是**权限被撤 4403 关连接**造成的，**不是
   presence 事件**——三个被观察账号全程从不登录，没有任何上线/下线事件被推过。而且那条 test **已经是
   IAM-42 行的证据**。全仓 `.presence-dot` 只出现在两个 spec，**没有任何用例观察过圆点的实时增删**。

**另记一条账本自身的重复**：**TASK-44 与 CFG-29 是同一条能力的两行**（措辞不同、内容重合，证据同为
`rfc319-ops-settings-panels.spec.ts` 的 OPS-037）。本次两行都销了，是否合并成一行待定。

## RFC-319 B106 起草期撞到的缺陷（2026-08-26，数字员工 + 资源生命周期）

1. **【测试基建缺陷，非产品，已在后续提交修掉】`packages/system-mocks/src/mcp/server.ts:44-53` 的 SSE
   分支 close 无限递归。**
   `transport.onclose` 里调 `server.close()`，而 `Protocol.close()`
   （`@modelcontextprotocol/sdk/.../shared/protocol.js:492-494`）会再次 `transport.close()`，
   `SSEServerTransport.close()`（`.../server/sse.js:145-149`）又无条件触发 `onclose?.()`——两者互相重入
   直到爆栈。`Protocol.connect` 的 `_onclose` 是**链式包裹**而非覆盖，所以自定义 handler 一直在。
   实测：单跑 RES-04 = 0 条错误，单跑 RES-20 = **154 条** `RangeError: Maximum call stack size exceeded`
   （打在 global-setup 的**共享** mock 进程里）。进程能活下来（混跑 18 条全绿），但这是整条夜跑里一份
   持续的噪声源，会掩盖真错误。**B106 是全仓第一次有 e2e 走到这条分支，所以它一直没被发现。**
2. **【实现细节，非缺陷，已按源码实际写】`services/mcpProbe.ts:568-571` 的 stdio 探测
   `protocolVersion` 恒为 `null`。** 取值方式是 `'protocolVersion' in activeTransport`，而 SDK 的
   `StdioClientTransport` 没有这个字段。「协议版本」这一栏对本地 MCP 永远为空。用例只在 Streamable HTTP
   那条上断言它非空。
3. **【账本核对：一条假 gap + 两条文案偏差】**
   - **RES-24 是假 gap**：`e2e/mcp-runtime-playground.spec.ts:89` 已把该行的五小节全部覆盖（开对话框、
     两种 runtime 都在选项里、发首条消息、失败诊断、ESC 关闭后 `GET /runtime-test-session` 仍为 null）。
     **建议改 covered 并指向该文件**（本批未动 status）。
   - **RES-19 的「两种传输」有一半已被覆盖**：stdio 那半在
     `e2e/rfc319-mcp-management.spec.ts:534-586`（RES-17/RES-22）。真缺口只有 Streamable HTTP——全仓 e2e
     从未对 `AW_SYSTEM_MOCK_MCP_URL` 发过探测（既有 remote 夹具要么指 `127.0.0.1:1`，要么指
     `${GITHUB_API_BASE}/mcp`，而后者按 `packages/system-mocks/src/suite.ts:467` 的 `serviceFor` 路由到
     code-host mock 而非 MCP mock）。用例仍把两条传输放进同一条，stdio 那半作为**对照组**——没有它，
     一个「所有探测都回 ok」的实现照样能过。
   - **RES-46 的一半是假 gap**：`rfc319-intent-access-boundaries.spec.ts:806-846` 已锁「六个入口按
     `intent:write` 收放」，`rfc319-intent-fusion-and-gates.spec.ts:695` 已锁「无权时没有融合按钮」。
     真没人碰过的是**点下去之后**：全仓没有任何 e2e 点过 `skill/mcp/plugin-intent-entry`，也没有任何
     一条从**技能详情**发起过融合（发起融合的用例走的都是 `/memory` 的 `memory-fuse-button`）。
4. **【测试判据自身的弱点，起草侧自查后已修强】** RES-46（融合）原本用
   `dialog.getByLabel('Target skill')` 断言字段不出现——而 `getByLabel` **只认可标注的表单控件**，
   该字段在 `from-skill` 下渲染的是 `fusion.noManagedSkills` 的 `<p>`，于是「字段渲染了但里面是空态」
   这一整类回归会被漏掉（变异实测 NO-BITE）。已改成 `getByText('Target skill', {exact:false})`
   - `toHaveCount(0)`，改后同一变异当场红。

## RFC-319 B107 起草期撞到的账本偏差与产品观察（2026-08-26，工作流入口 + 外壳偏好）

1. **【审计文案写错了注入码，照抄会写出永远红的用例】UX-28 建议「拦 `PUT /api/config` 返回 503 → 断言
   回滚」。** 实现里 `packages/frontend/src/lib/config-resource.ts:38-43` 的 `isDefinitiveWriteError`
   **只把 4xx 当明确失败**；5xx 属「结果未知」，走的是 `ConfigAmbiguousWriteError` +
   `reconcileAmbiguousConfigWrite` 那条**完全不同**的分支，**不执行**回滚。B107 改用 **400**。
2. **【账本措辞与实现不符】WF-45 的「无权用户直接打开编辑器 → inaccessible」不成立。**
   `routes/workflows.edit.tsx:238-246` 有一层更早的 gate：`query.data === undefined && query.error` 时
   渲染的是 `PageHeader + ErrorBanner`，**根本进不到草稿控制器**，`workflow-draft-status-focus` 不存在
   （起草侧实撞 `element(s) not found`）。inaccessible 终态**只在「已经加载过之后失去访问权」时可达**，
   用例因此改成「开着编辑器 → 收回授权 → 下一次写请求 404」。
   相关：ACL 撤销本身**不**驱动客户端进终态（`hooks/useWorkflowSync.ts` 规则表里的
   `workflow.acl.updated` 键写明不刷新，`NO_REFRESH`），要稳定复现只能靠一次真实写请求。
3. **【账本措辞与实现不符】WF-57 的非法 ref 是 422 不是 400**：`ValidationError('execution-contract-ref-invalid')`
   在本仓映射成 422；不存在的 ref 是 404 `execution-contract-not-found`。两者确实可分辨（这点账本说对了）。
4. **【产品观察，P3 / 数据陈旧，未写成断言】配置包导入不重写 `agentName`。**
   `modules/resource-catalog/application/package/serialize.ts:437-442`（RFC-455 前在 `services/resourcePackage/`）只把 `agentId` 抬成 `agentRef`、`agentName` 原样带走；
   `bundle/lower.ts:277-281` 只把 `agentRef` 落回 `agentId`。于是**导入时给代理起了新名字**之后，新工作流
   节点上的 `agentName` 仍是**源代理的名字**，与 `agentId` 指向的新代理不一致。运行期以 id 为准
   （`nodeTitle` 走 agentLookup by id），目前只是陈旧冗余；但 `agentName` 在 call 目标那一族是**被当作
   late-bound 名字域用的**，值得产品侧确认要不要一并重写。
5. **【待确认，P3】目录里存在 `allowedExecutorKinds: []` 的执行合同**：`development.acknowledge-feedback@1`，
   三种 transport 全 `null`。schema 允许（`.max(3)` 无下限），但这条合同在**任何**执行体选择器里都选不出来。
   B107 因此没把「必须非空」写成逐条断言，改成目录级下限（至少一条允许 `agent`）。可能是有意的占位。
6. **【刻意设计，记一笔免得再踩】edit 授权不能改名**：被授权者 PUT 改名得 403
   `resource-rename-owner-only`（"an edit grant covers content only"）。这意味着**「重命名」不能当作
   被授权者的脏化手段**——B107 因此改用「自动布局」这类内容改动。

## RFC-319 B108（2026-08-26，代理导入 + playground）：六条新覆盖 + 三条假 gap 销账

**账本文案与实现不符（已按源码实际写）**

- **AGENT-46 不能按「八条模板的执行契约互不相同」写**——起草侧第一版这么写当场红，实测只有 **6 个**
  不同契约：`development.implement-change` 被 `code-writing` / `business-implementation` / `issue-repair`
  **三条**模板共享（`modules/development-automation/public/participants.ts:40,118,134`）。真正的主键是
  `frontmatterExtra.digitalEmployeeTemplate`。用例改成逐条比 `id → 岗位 → 契约` 整张映射表。
  **顺带暴露一条隐式契约**：四个 DE spec 的 `findAgent(contractId)` 取的是**第一条匹配**，所以这个目录的
  **顺序**是它们的依赖——用例已把顺序钉住。

**三条假 gap 已销账（逐条核实证据逐字存在 + tier 与标签一致）**

- **RES-24** → `e2e/mcp-runtime-playground.spec.ts` 的
  `offers both runtimes, remains usable at 390px, restores focus, and renders failures`
  逐条对上账本那句（开对话框 / 两种 runtime / 发首条消息 / 诊断码 / ESC 关闭后 session 仍为空）。
  该用例**不带 @nightly**，因此该行 tier 同批改成 `pr`（同前一批六条的处置）。
- **RES-25** → `packages/backend/tests/rfc238-mcp-runtime-test-real-e2e.test.ts` 的
  `Claude resumes one native session and calls exactly the mounted stateful MCP`：两轮 succeeded、
  `runtimeSessionId` 两轮相同、真 MCP 服务器收到 `initialize/tools/list/tools/call ×2`、transcript 里
  出现 `counter=1/2`。**账本里已有 5 行以 `packages/backend/tests/**`为证据（EVENT-07 / HUMAN-28 /
OPS-001 / OPS-002 / OPS-024），且全部 tier=pr**，本行同形处置。
**保留的边界**：该用例`test.skipIf(process.platform === 'win32')`——Windows 上不跑，是夹具限制。
- **MEM-X4** → 两条既有用例合起来盖满：`rfc319-memory-distill-jobs.spec.ts` 的 MEM-29 逐字断言
  `/tasks/<id>?tab=feedback#feedback-<id>` 且已删除源那行**没有链接**；`task-feedback-distill.spec.ts` 的
  深链用例带同样的 hash 打开并轮询断言 `document.activeElement.id`，还有「认不出的锚点不许乱扔焦点」的
  负向对照。唯一没人做的是「从详情页把链接点下去」这一跳，而两端都已各自钉死。

**MEM-49 仍留在 gap（不是假 gap，是一半够不到）**：设置页那半已被 CFG-21 覆盖；**候选行语言徽标那半是
死代码**——`components/memory/MemoryRow.tsx:70-79` 只在 `status==='candidate'` 渲染，而三个消费方
（`MemoryAllList.tsx:81`、`MemoryScopedList.tsx:30`、`MemoryByScopeBrowser.tsx:24`）**全部只拉
approved/archived**，候选行走的是 `MemoryApprovalQueue`、不经 `MemoryRow`。属「变异不咬人三成因」第 2 类，
不该用 e2e 去追。**这一行要么改口径（只保留设置页那半）、要么把死代码清掉，请裁决。**

**观察到但未写成断言**：`AgentImportDialog.tsx:695-745` 的端口 sidecar 冲突横幅只在
`blockingWarning === undefined` 时渲染——一份既 YAML 解析失败、又会造成端口冲突的 agent.md，用户要
**修完 YAML 再导一次**才看得到第二个问题。两段式暴露，属设计选择。

## RFC-319 B109（2026-08-26，八条「部分覆盖」补完）：真实缺陷与账本对照

1. **【真实缺陷，P3，未写成期望形态】`applying` 中仍然渲染「Cancel fusion」按钮。**
   `packages/frontend/src/routes/fusions.detail.tsx:127-137` 的判据是
   `!['done','failed','canceled'].includes(f.status)`，把 `applying` 漏在外面。用户在提交窗口里按下去，
   拿到的是一个必然 409 的错误横幅。服务端 CAS 守住了数据（`services/fusion.ts:1755-1775`，不会把赢家的
   提交抽走），所以只是「给了一个永远不成立的入口」——与 INTENT-56/57 已锁住的「终态不给取消按钮」是同一条
   产品口径的漏项。MEM-X3 **按源码实际写**（断言按钮在场、按下去被顶回来），没写成期望的正确形态。
2. **【陈旧注释，会误导】`components/WorktreeFilesPanel.tsx:150-155` 的注释说
   "a refresh requires leaving the tab and coming back; that re-mount busts the cache naturally"——不成立。**
   同一个查询同时带 `staleTime: Infinity` 与 `gcTime: Infinity`，且全局 `refetchOnWindowFocus: false`
   （`lib/query-client.ts:47-49`）：离开页签再回来**不会**让缓存失效，唯一能刷新的就是那颗按钮。
   代码没问题，注释会让下一个人以为按钮可有可无。
3. **【测试锚点缺口】`routes/settings.tsx:1588-1592` 的 `bindHost` `<TextInput>` 没有 `data-testid`**，
   而紧邻的 `bindPort` 有（`settings-bind-port`）。CFG-32 只能用 `getByLabel('Bind host')` 定位——
   下次谁改这个 Field 的 label 文案，用例会以「找不到元素」的形态红。
4. **【tier 裁决，第三次同款】UX-41 的账本 tier 从 `nightly` 改成 `pr`。**
   它的既有证据 `two tabs converge to an explicit conflict without overwriting either draft` 与本批新增的
   `a clean second tab adopts the other tab's save live and stays writable` 都在
   `e2e/rfc199-save-reliability.spec.ts`——**该文件五条用例一条都不带 `@nightly`**，即整文件跑在 PR 腿上。
   与前两批同样的取舍：账本跟实现走；给它们补 `@nightly` 会把它们移出 PR 腿、削弱现有防护。
   起草者**没有**混着写标签——`tierWiringMismatches` 会把「同一条能力的证据一半带一半不带」直接判红。
5. **【账本可读性，非缺陷】TASK-34 的能力 `title` 列了「刷新」，而承载它的 REPO-X1 用例标题里没这两个字**
   （规则要求不改既有标题）。能力本身现已完整覆盖，只是读账本的人从证据标题上看不出「刷新」也在里面。
6. **【覆盖边界，如实登记】UX-24 的三路求和里，工作组那一路数值上仍是 0**——用例只证明了「这一路的计数
   端点确实被请求过」，没有证明它的数值真的进了加法。要补需要造一条工作组人工投递卡 / 完成确认门。
   `total > 99 ⇒ '99+'` 与 `allFailed ⇒ 藏徽标` 两个分支也未覆盖。
7. **【冗余守卫，实测记录】`resumeQueuedIntentWorkingSets` 有两个生产者**——boot（`cli/start.ts:1041`）与
   小时级 ticker（`:1379`）。INTENT-X8 只掐 boot 那条仍然咬得动，因为 ticker 周期是小时级、用例窗口内
   不会触发；将来若写一条走 ticker 的用例，需要把两处一起掐。

## RFC-319 B110（2026-08-26，npm 源插件 + 运维）：一条中高缺陷与三条基建结论

1. **【真实缺陷，中高（开发体验），本机 3/3 稳定复现，未写成断言】dev-watch 锁交接有竞态：
   上一代排空了、新一代却退出码 1，结果一个 daemon 都不剩。**
   `packages/backend/src/cli/start.ts:205-215` 的 `requestShutdown(endpoint, …)` 返回非 `'accepted'`
   就 `throw`；而 `packages/backend/src/platform/execution/local/controlListener.ts:100-106`（RFC-456 前在 `services/`）在**构造完 Response 之后**
   就 `queueMicrotask(options.onShutdown)`——空闲 daemon 的 `shutdown()` 会在响应真正写进 socket 之前
   跑掉 `server.stop(true)` ⇒ 客户端 fetch 抛异常 ⇒ `requestShutdown` 返回 `'unreachable'`。
   复现：同一个 home 上先起一个带 `AGENT_WORKFLOW_DEV_LOCK_HANDOFF_MS=20000` 的 daemon，再起第二个同样的。
   观测：第二个 12ms 内打印 `another daemon is already running` 并 exit 1，而第一个的 `.daemon.control`
   已经消失（说明它确实收到了 shutdown）；日志里 `requested previous dev daemon shutdown` **从不出现**。
   影响：`bun --watch` 每次热重启都可能变成「旧的死了、新的没起来」。
   OPS-X7 的第二条腿只断言「上一代确实被请去排空」（缺陷修好之后依然成立），未把缺陷现状写成期望。
2. **【真实缺陷，挡住三条能力】`webhookDeliveryGc` 与 `retentionSweep` 没有 boot 首拍。**
   `cli/start.ts:929` 与 `:933-940` 两处装配**都没传 `bootDelayMs`**，而 `platform/background/maintenanceTicker.ts:133-134`〔RFC-457 前在 `services/`〕
   的 boot 拍是 opt-in；相位表 `platform/background/daemonCadence.ts:96/:100` 让首拍分别落在 T0+8min / T0+16min。
   全仓 `bootDelayMs` 只有 `eventsArchive` / `taskArchive` / `lifecycleInvariants` 三个使用者，而
   `packages/backend/tests/rfc311-maintenance-boot-tick.test.ts` **已经为前两个修过、漏了这两个**。
   后果：一台平均重启间隔短于 8 分钟的机器，投递 GC 一次都不会跑。
   **EVENT-28 / EVENT-X4 / OPS-X9 因此本批做不了**——要覆盖得等 8 + 16 分钟墙钟（同一次 boot 内两拍都到，
   不用重启、不用 sleep），或先给产品补首拍 / 补一个手动触发端点。
   **顺带修正审计**：`design/RFC-319-.../findings.md:2559`（OPS-X9 行）写「`cli/start.ts:907-908` boot 时把
   config 透传给 sweep」——行号已漂且**语义是错的**，boot 时不跑任何一拍。
3. **【环境陷阱，线上不受影响但会坑到人】npm 源插件安装对「含软链的 `AGENT_WORKFLOW_HOME`」不成立。**
   `services/pluginInstaller.ts:454-459` 只认 package-lock 的 `packages["node_modules/<name>"]` 键，而
   npm 11 按 **realpath** 相对 lockfile 根算这个键——home 落在 macOS 的 `/var/folders/…`（`/var` →
   `/private/var` 软链）时键变成 `../../../../../../private/var/…`，安装一律以 422
   `plugin-install-failed: installed package is missing from package-lock` 收场，**错误文案完全指不到病因**。
   生产默认 `~/.agent-workflow` 没有这层软链，所以线上不受影响；用户把 `AGENT_WORKFLOW_HOME` 指到任何
   含软链的路径就会中招。B110 的处置是**在 spec 内**用 `realpathSync(mkdtempSync(...))` 造 home 并注释说明。
4. **【前批结论复核，仍成立】OPS-007 依然不可覆盖**：`cli/stop.ts:85` 的 30s 预算硬编码、`main.ts:79` 调
   `stopCommand()` 不传 options、CLI 无 `--timeout`，而 `e2e/command.ts:15` 的 `COMMAND_TIMEOUT_MS = 15_000`
   会先把子进程打死；`forced` 那一档在 POSIX 上根本不可达（`stop.ts:104` 只在 win32 走硬杀）。
5. **【调查所得，未实跑】OPS-X3 需要 ≥5.5 分钟墙钟**：唯一触发器是 `services/autoKill.ts:210` 的裸
   `setInterval`，周期取自 `daemonCadence.ts:31` 的 `300_000`（被 `rfc284-daemon-cadence.test.ts:9` 锁死），
   `cli/start.ts:1471-1472` 不传 `intervalMs`、无 boot 首拍、无 env 覆盖、无手动端点。
   另注意 `autoKill.ts:149-156` **无论 outcome 是不是 `killed` 都会落一条 `heartbeat-kill` recovery event**
   ——将来写这条用例时判据不能只看这条事件。
6. **【账本假 gap】DE-39 已被覆盖**：`e2e/rfc310-digital-employee-journey.spec.ts:536-553` 已逐条断言
   `/code/executors` / `/code/config/adapters` / `/code/config/adapters/retired-adapter` 三条深链重定向到
   `/digital-employees` 且旧界面元素 `count(0)`。（DE-39 的 tier 是 `pr`，与该文件的标签一致。）

## RFC-319 B111（2026-08-26，身份交接与手册）：两条产品缺口 + 一条账本措辞

1. **【产品缺口，P3】后端有 `/acl` 合同、前端没有权限弹窗入口的资源类型不少。**
   逐个 grep `AclPanel` / `DetailHeaderActions` 的消费者，全仓只有：agents / skills / mcps / plugins
   （走 `DetailHeaderActions`）、workflows / workgroups / code-host configs / 数字员工的
   `LaneAdapterBindingDialog`（各自直挂 `AclPanel`）。**`scheduled.$id.tsx` 没有任何 ACL 入口**
   （`grep -n "acl"` 零命中），capability-templates / action-templates / verification-profiles /
   event-sources / automation-policies / repos / repo-groups 同样没有。
   所以账本 IAM-34 说的「其余 11 类没走过浏览器」里，有相当一部分**不是覆盖缺口而是产品缺口**。
   `AclPanel.tsx:1-5` 的 RFC-099 原注即写明「Some backend ACL resource types do not yet have a
   user-facing permission entry」。B111 覆盖 skills / mcps / plugins 三类，其余如实留白。
2. **【产品缺口，P3】`/api/tokens` 与 `/api/tokens/audit` 在前端零消费。**
   `packages/backend/src/routes/users.ts:107-133` 注册了这两条 `users:read` 只读路由，而
   `grep -rn "tokens/audit\|/api/tokens" packages/frontend/src` **零命中**——平台级令牌清单与调用
   审计**没有任何界面**，运维只能自己 curl（RFC-247 D16/T27 的后端半边落地了、前端半边没做）。
   IAM-22 因此写成 HTTP 断言而非浏览器断言。
3. **【账本措辞过宽】UX-X5b 的「宽块（table / pre）」里 `table` 那一半在这一页恒不成立。**
   `components/prose/prose.css:48` 的 `.prose { overflow-wrap: anywhere }` 让表格单元格折行，
   390px 下 `/docs/api` 的 **15 张表全部 `overflows:false`**。照字面写「必须有一张能横滚的表」会得到
   一条永远红的用例。已改成断言在 `pre` 上，并保留两条对任何块都成立的兜底
   （`overflows ⇒ scrolled>0`、`boxFits`）。不是缺陷，是措辞问题。
4. **【自查工具本身失效的教训，已修】起草初稿里误写进两个裸 NUL 字节**（`` `${a}\x00${b}` ``），
   于是 `file(1)` 把整份 spec 判成 `data`、grep 的 `-I` 直接跳过它——**所有「本文件有没有
   `test.skip` / `waitForTimeout`」的 grep 自查都会静默返回「无命中」，全是假的**。
   已改成结构化对比；现在 `NUL: 0`、`file` 报 UTF-8，自查重新有效。
   **教训**：自查 grep 报「零命中」时，先确认文件本身是文本。

## RFC-319 B112（2026-08-26，设置 / 身份 / 差异）：两条真缺陷 + 四处账本对照

1. **【真实缺陷，中】`node_runs.pre_snapshot` 没有任何生产写点 ⇒「结构化 diff 按节点作用域」
   在真实部署里恒为空。**
   `gitStashSnapshot`（`packages/backend/src/util/git.ts:2388`）全仓**只有 backend 单测在调用**
   （RFC-130 删掉 stash 快照之后遗留下来的死写点）。于是
   `services/structuralDiff/refSelect.ts:26` 的 `resolveNodeScope` 对每个节点都返回 `readonly`，
   `getNodeStructuralDiff` 回一份 `emptyNodeDiff(..., 'readonly-node-no-snapshot')`。
   复现：跑任意多节点任务 → 变更页签 → 作用域下拉切到任一节点 → 文件数**恒 0**。
   这也解释了为什么至今只有 `e2e/rfc250-*` 用 `page.route` 灌假数据点过那个下拉。
   B112 **未写成断言**；TASK-35(a) 按生产**会**写的形态把快照种进 DB 再走公共读接口
   （与 `rfc319-worktree-and-commit.spec.ts` REPO-38c 同一套做法），锁住解析链本身。
2. **【真实缺陷，低 / 死代码】意图评审区的 `applied` 空态永不出现，刚提交完的会话被告知「先描述目标」。**
   `routes/intent.detail.tsx:1197` 用 `reason === 'applied'` 选 applied 文案，而
   `services/intent/journey.ts:34-70`（`journey.reason` 的**唯一**产地）从不产出 `'applied'`
   ——applied 那一档的 reason 是 `checkpoint-ready`（:64）。于是提交完成、无候选时落到 `else` 的
   `'goal'`，屏幕上写 `Start with the outcome`。下方还有 `checkpointReadyTitle` 卡片兜底，所以严重度低，
   但 `intent.draftEmptyState.applied.*` 两条 i18n 与那条分支都永不执行。
   顺带：`shared/src/schemas/intentSession.ts:282-301` 的 `IntentJourneyReasonSchema` 里
   `applied` / `draft-refining` / `draft-regenerating` / `generation-retrying` 四个值同样没有生产者。
3. **【账本 / 任务简报有误，已按实际改写】四处**：
   - **CFG-X6 的「MCP endpoint origin」是假 gap**（我给起草者的简报就是错的）：
     `e2e/rfc319-overview-and-docs.spec.ts:1152` 的 CFG-40 已完整覆盖，**含 `publicBaseUrl` 压过转发头
     与子路径拼接**（:1227-1243）。B112 改补真正缺的那格：**没配 `publicBaseUrl` 时 webhook 端点卡片的
     诚实降级**，并把 `webhookEndpoints.ts:87-97`（只认 config）与 `routes/publicOrigin.ts:17-24`
     （可回落转发头）**两条故意不同的规则**放进同一次带 `X-Forwarded-*` 的请求里对照。
   - **CFG-X4 的「新增/编辑/删除/连接测试（经 UI）」四件事已被 IAM-11 全覆盖**。B112 那条守的是
     IAM-11 没碰的**防自锁**（关掉密码登录后最后一个 OIDC provider 删不掉也停不掉）。
     该行的 evidence 因此**同时列 IAM-11 与本批那条**（两条都 @nightly，tier 一致）。
   - **CFG-X3 只有「删除」是真缺口**：保存 / 测试连接 / TLS 开关 / 仓库 URL 前缀已由
     `rfc319-repo-groups-and-hosts.spec.ts` 的 REPO-34（:1465）与 REPO-36（:1550）覆盖。
   - **INTENT-X5 的「六种空状态」只有四种可驱动**：按第 2 条，`applied` 不可达；`goal` 在产品里只作为
     fallback 出现，照字面驱动会得到一条永远红或恒真的用例。B112 只锁 generating / clarifying /
     error / archived 四种。

## RFC-319 B113（2026-08-26，工作组动态编排）：三条建议改判 + 一处用户面观察

1. **【建议改判：产品不支持，非覆盖缺口】REPO-42（SSH 协议仓库接入 / deploy key）今天做不了，
   且 `e2e/git-protocols.spec.ts:192-198` 那个空壳建议删掉。** 取源判据：
   - `packages/backend/src/util/git.ts:34-52` 的 `nonInteractiveGitEnv()` 只是在**环境里已有的**
     `process.env.GIT_SSH_COMMAND` 上叠 `BatchMode=yes` / `StrictHostKeyChecking=accept-new`；
     **没有任何 per-repo / per-task 的私钥或 `GIT_SSH_COMMAND` 注入点**。
   - 全仓 `grep -rni "deploy.key|deployKey|ssh_key|sshKey|privateKey" packages/backend/src` → **零命中**，
     没有任何存储 / 接口 / 界面让用户登记一把 key。
   - `packages/backend/src/cli/doctor.ts:307-324` 明写 ssh 是**可选**前置。
   - `packages/shared/src/git-url.ts:126-140,280-282` 只是**解析** scp / ssh-uri 形态并归一，不代表可用。
   - 那个 `test.describe.skip('RFC-054 W3-4 — SSH path (deploy-key, follow-up)')` **用例体是空的**，
     却占着 `packages/backend/tests/test-suite-policy.test.ts:67` 的 `'e2e/git-protocols.spec.ts#skip': 2`
     棘轮名额。删它的同时要把该值改成 1。
2. **【建议改判：已退役、不再要求覆盖】DE-41（遗留任务详情的运维动作）在任何全新 daemon 里都不可达。**
   `cli/start.ts:798` 调 `activateDigitalEmployeeOsWriter(db, legacyMissionDrain)` **不传 options**，而
   `modules/digital-employee/composition/writerCutover.ts:64` 的默认是 `legacyAdmissionsEnabled = false`；
   全仓 `grep legacyAdmissions` 只有这 3 处，**没有任何配置项 / env / 接口**能打开它。于是
   `routes/developmentMissions.ts:284-289` 的 `POST /api/code/missions` 永远 409
   `legacy-mission-admission-retired`。Mission 行的唯一另一个生产者
   （`modules/development-automation/infrastructure/childMissionParticipant.ts:81`）需要一个**已存在的父
   Mission**。结论：新 daemon 里造不出任何 Mission 行 ⇒ `/code/missions/{id}` 打开是空的，取消 / 重试 /
   移交 / 关联 MR / 需求刷新 / 反问作答 / 证据浏览**全部无对象**。只有手写 SQL 种行才点得到，那不是用户面。
3. **【账本措辞与实现不符】WG-27 的服务端链路早有 API-only 覆盖。**
   `e2e/workgroup-matrix.spec.ts:472` 的
   `dynamic-workflow: reject generated graph, regenerate a two-agent DAG, then preserve literal downstream input`
   已把「生成→驳回→带反馈重生成→审批→执行生成的 DAG」整条链锁死，但它**全程 `apiFetch`、一次浏览器都不开**。
   B113 的 WG-27 补的是**另一层**：编排面 UI（相位卡 / 只读预览 / 驳回对话框的必填闸 / 工作流画布何时才肯
   渲染真图），这一层此前只有 jsdom + mock fetch 的
   `packages/frontend/tests/dynamic-workflow-panel.test.tsx` 在守，连一次真实 `/dw-confirm` 都没发过。
   **evidence 只登记 B113 这条**（带 `@nightly`，与 tier 一致）；`workgroup-matrix.spec.ts` 那条不带
   `@nightly`，两条混登会触发 `tierWiringMismatches` 的「同一条能力被劈在两条腿上」。
4. **【用户面观察，未写成断言】同一条 call-workgroup 父任务在 `/tasks` 列表里出现两遍。**
   `/api/task-catalog` 为它返回两行——一行 `sourceId=workgroup` / `matchKind='context'` /
   `qualifyingChildCount=1`（挂着子树），一行 `sourceId=workflow` / `matchKind='self'` /
   `qualifyingChildCount=0`；而 `routes/tasks.tsx:169-185` 的 `dedupeItems` 用 `${sourceId}:${id}` 作键，
   **两行 sourceId 不同、去不掉重**。界面上同一条任务连着出现两行（一行 chip 是 Workgroup、一行是 Workflow），
   且两行都带「1 child tasks」计数。看代码这是**按来源镜头分行**的有意设计，不是 bug，但对用户而言
   「同一条任务列了两遍」确实费解。TASK-X4b 因此把定位器显式收窄到「带子树的那一行」并注明原因。
   参见 `routes/tasks.tsx:183-185` + `services/taskOperations.ts:676-726`。

## RFC-319 收尾改判（2026-08-26）：四条「做不了」里三条其实做得了，一条是不可达的产品缺口

四条能力此前挂着「做不了」，逐条对源码复核后，**三条的理由本身是错的**：

1. **OPS-007（stop 非零退出码）—— 理由「e2e 覆盖不了」成立，但结论错了。**
   e2e harness 的 `COMMAND_TIMEOUT_MS` 是 15s，CLI 的 stop 预算是 30s，命令会先被
   harness 掐断——所以确实做不成 e2e。但 `stopCommand(opts: StopOptions = {})` 一直
   收 `timeoutMs`，`packages/backend/tests/cli.test.ts` 早就在用
   `stopCommand({ timeoutMs: 10_000 })`。改落后端用例即可，见
   `packages/backend/tests/rfc319-stop-not-graceful.test.ts`。
   教训：「e2e 做不了」不等于「做不了」，换一层断言面之前别下结论。

2. **REPO-42（SSH 仓库接入）—— 前提性错误。**
   `e2e/git-protocols.spec.ts` 头部写着「要等 daemon 支持把自定义 GIT_SSH_COMMAND /
   私钥穿到 git clone」，据此留了一个只有注释、没有断言的 `describe.skip` 空壳，还占着
   跳过棘轮一格。事实是 `util/git.ts:38-44` 一直在层叠保留环境里的 GIT_SSH_COMMAND，
   `parseGitUrl` 把 ssh-uri / ssh-scp 当一等形态（`shared/git-url.ts:59-84`、:140），
   `doctor.ts:307-324` 也早把 ssh 列为「ssh:// 远端需要」的可选前置。缺的是用例不是能力。
   **通用手法**：git 的 ssh 传输就是把 `git-upload-pack <path>` 交给 GIT_SSH_COMMAND
   执行，所以一个**桩 ssh**（就地执行那条命令）能在没有任何 sshd 的情况下跑通整条
   ssh transport。见 `packages/backend/tests/rfc319-ssh-repo-access.test.ts`。
   顺带纠正一条本仓长期误记：**本产品没有「按仓登记 deploy key」这个功能**
   （`deploy_key` / `deployKey` 全仓零命中），运维交付私钥的唯一途径就是给 daemon
   环境设 `GIT_SSH_COMMAND="ssh -i <key>"`。

3. **DE-41（遗留任务详情的运维动作）—— 「已退役」这个判断只对了一半。**
   新建那道门确实焊死了：`cli/start.ts:798` 调
   `activateDigitalEmployeeOsWriter(db, legacyMissionDrain)` 不传 options ⇒
   `writerCutover.ts:64` 取 `legacyAdmissionsEnabled = false`，全仓再无第二个开关，
   于是 `POST /api/code/missions` 永远 409 `legacy-mission-admission-retired`
   （这一条已由 DE-40 覆盖）。**但 `/api/code/missions/:id` 之下的 20 个运维端点
   （cancel / retry / handoff / attach-mr / source-refresh / answers /
   decision-trace / pipeline-evidence / resume …）一个都没被这道门挡住**——
   整个 developmentMissions.ts 里 `legacyAdmissionsEnabled()` 只出现 1 次，就在创建那处。
   这是刻意的：升级上来的部署里存量 Mission 必须还能被排干。所以 DE-41 不是退役面，
   是**排干路径**，仍然欠一条覆盖（需要 e2e 里用 sqlite 直接播一行 mission 才能到达）。

4. **MEM-49（蒸馏器运行时 / 输出语言 + 候选行语言徽标）—— 前半已覆盖，后半是不可达缺口。**
   设置那半由 CFG-21 逐字覆盖（`Memory distill runtime` 与
   `settings-memory-distill-lang-select` 都在它的一次保存里落库并回读）。
   **后半是一处真的产品缺口**：`components/memory/MemoryRow.tsx:70-79` 的语言徽标
   只在 `memory.status === 'candidate'` 时渲染，而 MemoryRow 全仓只有三个消费点
   （`MemoryScopedList` / `MemoryByScopeBrowser` / `MemoryAllList`），前两个写死
   `status: 'approved'`，第三个的 `MemoryAllView = 'approved' | 'archived'`
   （`MemoryAllList.tsx:35`）——**没有任何一条路径会把 candidate 交给 MemoryRow**。
   唯一渲染候选的 `MemoryApprovalQueue` 不用 MemoryRow，自己也没有语言徽标。
   净效果：**用户永远看不到候选记忆的蒸馏输出语言**，而审批恰恰是最需要它的时刻
   （`MemoryApprovalQueue.tsx:30` 的注释自己写着「否则管理员是盲批」）。
   徽标本身有单测在守（`packages/frontend/tests/memory-row-lang-chip.test.tsx`），
   所以它不会烂掉，只是没人看得见。MEM-49 的能力定义已收窄到设置那半；
   **这一条缺口未修，待决**：要么让审批队列改用 MemoryRow，要么给它补一个自己的徽标。

## RFC-319 DE-41 起草期撞到的三条缺陷（2026-08-26，遗留任务排干面）

播一行排干期 Mission 把 `/code/missions/{id}` 的运维面真跑了一遍，顺出三条：

1. **【中】排干完一条 Mission 之后，平台给出的「下一步」是一条死路。**
   终态之后 journey 投影的 `next` 变成
   `{"key":"launchAnotherMission","kind":"navigate","href":"/code/missions/new","available":true}`，
   详情页据此渲染 `journey-next-link`。但 `/code/missions/new` 正是单写切换后**永远 409**
   的那道门（DE-40 锁的就是它：`POST /api/code/missions` 恒返
   `legacy-mission-admission-retired`）。也就是说：用户刚把一条遗留任务排干，平台就把他
   指向一个必定失败的入口，而且 `available: true`。
   合理的去处应当是数字员工入口（`/digital-employees`）——DE-40 的回绝正文里指的也是它。
   DE-41 的用例**刻意只断言这条链接存在、不断言 href**：把当前 href 写进断言等于让 CI
   帮着守住这个缺陷。修的时候顺手把那条断言收紧即可。

2. **【低】必填字段缺失/为空时返回 500，而不是带机器码的 4xx。**
   同一批端点在**字段齐全**时的回绝都很干净：
   `attach-mr` 缺代码宿主绑定 → 409 `mr-observe-unavailable`；
   `answers` 不在等反问 → 409 `mission-command-not-awaiting-information`；
   `source-refresh/preview` 对 direct 来源 → 422 `not-external-source`；
   `requirement-manifest` 无需求包 → 404 `requirement-manifest-not-found`。
   但 `POST /:id/attach-mr` 传 `{"mrIid":""}`、`POST /:id/answers` 漏掉 `questionSetRef`
   都会掉进 500 `internal-error`。路由层的 `z.record(z.unknown()).parse()` 只保证「是个对象」，
   真正的形状校验在下游领域层抛的是无类型错误。对照本仓其它端点的惯例，这里应当是
   422 + 专门机器码。DE-41 的用例只断言**齐全时**的那四条机器码，没有把 500 写进断言。

   **2026-10-23 已修（RFC-370 收口后 bug fix）**：保留上述历史记录。缺字段/空字段的 Mission 命令现返回 422 `mission-input-invalid`；非对象请求体、requirement-source 与配置 revise 解码返回 422 `validation-failed`；playbook 内容返回 422 `digital-employee-draft-invalid`（含 `details.issues`）。同因的数字员工创作/受理接口返回 422 `validation-failed`，策略升级/终止沿用 `employee-policy-preview-invalid` / `employee-terminal-kind-invalid`。新增双 provider HTTP 回归及 PR-5 / PR-7b 命令回归。

3. **【信息】遗留 Mission 的详情页运维入口分两套，且互斥。**
   `mission-resume` / `mission-attach-open` 这两个 testid 只在
   `mission.journey === undefined` 时渲染（`code.missions.$id.tsx:308,322`），而
   `getMissionDetail` **总是**带出 journey 投影——所以那两个按钮在今天的产品里
   **一次都不会出现**，真正的入口是 journey 面板的 `journey-next-command`
   （它按状态派发 retry / resume / attach-merge-request / submit-answers）。
   起草时先照那两个 testid 写，跑出来才发现它们恒不可见。后续若要清理死路径，
   这两支是候选；在那之前，写这块用例的人别再被它们误导。

## RFC-330 落地时登记的功能缺口（2026-08-26，数字员工域授权面）

RFC-330 按用户裁定 D21/D22 只做功能核心，下面两条是落地时明确**不做**、但仍是功能缺口的项。
**两条均已于 2026-08-27 按用户「直接改、不立 RFC」修掉**（`taskAuthorization.ts` shared 档
null-safe；`listCasesPage` 增 `membership` 过滤 + adapter 不再对 shared 返回空页；锁定测试
`tasks-visibility.test.ts`「null-owner」用例、`rfc330-case-list-membership-scope.test.ts`、
旅程 e2e 的「成员在与我共享里看到案例」段）。下文保留为记录：

1. **【已修 2026-08-27】成员案例不进统一任务列表的 `mine` / `shared`。** 案例成员制（observer / collaborator）
   已落地（`services/employeeCaseMembers.ts`），但 `task-catalog-adapter.ts` 的案例来源仍只按
   owner 过滤：被加为成员的人只能从案例页直达（例如通过 WS 帧 / 链接），列表里找不到它。
   补法：给 `listCasesPage` / `listTerminalOutcomeGroups` 加 `all / mine / shared` scope（成员
   子查询），与任务侧 `taskOwnershipScopeCondition` 同语义。
2. **【已修 2026-08-27】任务侧 `shared` scope 对 null-owner 任务不成立。** `services/taskAuthorization.ts:44-47`
   用 `ne(owner, me)`，对 `owner_user_id IS NULL` 的协作任务不为真，于是「我是 collaborator 的
   系统任务」不会出现在「共享给我」。补法：`owner IS NULL OR owner <> ?`（与上一条共用一个
   null-safe helper 时一并修）。

## rfc310 职位模版草稿卡在 Windows e2e 上没刷出来（2026-09-03 记，RFC-353 T3 期间撞到）

**现象**：`Playwright e2e (windows-latest shard 3/4)`，run `33756781371`（`c5b48d918`）红在
`e2e/rfc310-zero-config-onboarding.spec.ts:110`，含 retry #1 两次同样：

```
Locator: locator('.employee-summary-card').filter({ hasText: 'First development role' })
Expected substring: "Draft"
Error: element(s) not found          ← 卡片压根没出现，不是文案不对
```

**归属：不是该轮改动引入的**，三条证据一起给（单独任何一条都不够）：

1. **后端写路径没坏**：同一用例 `:95` 的 `expect(createdDraft.status()).toBe(201)` 是**过了**的，
   POST 的 payload 也断言过。草稿在服务端已经建出来，红的是随后点完「Cancel editing」、
   编辑器关掉之后列表 15 秒内没渲染出那张 summary card——是**前端列表刷新时序**。
2. **改动面零命中**：`1e7f94be6 → c5b48d918` 的代码增量只有两笔（另一笔 `11aa1f246` 在
   `packages/*/src` 与 `e2e/` 下 0 文件），改的是 memory participant / `legacy/skillVersion.ts` /
   两个 `skillRepository.ts`；这 8 个非测试文件里 `employee|jobTemplate|job_template`
   命中数为 **0**，而本用例走的是 digital-employee 的 job template 列表，表和路径都不搭界。
3. **同 shard 其余 120 例通过**；近 12 个 main run 里该 job 均为 success，这是首红。

**重跑 attempt 2 通过**——按仓规这**不作为通过依据**，只与上面三条一起构成「既有 flake」的归因。

**与 `docs/dev-gotchas.md` 里 `<Select>` 焦点抢跑那条是同支 spec、不同机制**（那条是 `setTimeout(0)`
交焦点前 Enter 抢跑、落在 trigger 上；这条是列表没刷出来），**不要硬归进同一个家族**——
硬归会让下一个人按错误的方向去等焦点。

**待办**：`rfc310-zero-config-onboarding.spec.ts:110` 那处 `expect(durableDraft).toContainText('Draft')`
之前缺一个「列表已刷新」的事件锚点。取消编辑走的是本地状态回退，没有网络往返可等，
所以要么等 `.employee-summary-card` 的数量变化，要么让编辑器关闭后显式 `waitFor` 列表查询 idle。
未修之前 Windows 腿会间歇性再红。

## REPO-39 的 `partial` 断言与分相位 worker 之间有竞态（2026-09-03 记，RFC-338/349 维护 worker 面）

`e2e/rfc319-ops-events-and-repo-sweeps.spec.ts:1397` 的最后一条断言会间歇性红（实测：
`e2e-webkit-nightly` run `33694279201` webkit shard 3/4 两次 attempt 都红，**同一 SHA
`6752ec8c7` 上 chromium 通过**，run `33694276164`）。**是用例竞态，不是产品缺陷**：

- `worktreeGc` 是 heavy 维护作业，`platform/background/maintenanceJobRunner.ts:107` 把它切成
  `['worktree','iso','scratch','orphan','partial']` 五个相位，**每个相位是 worker 的一次独立执行**，
  用 `continuation.resumeAfterMs: 25` 串起来（同文件 `:240-262`）。
- 用例先 `expect.poll` 等 `orphan` 相位的产物（孤儿工作树）消失，poll 一返回就**零等待**断言
  `partial` 相位的产物（`repos/…~partial~<ULID>`）也已消失。后者至少还要再过一轮 worker 调度，
  于是快就过、慢就红。

补法（一行）：把 `partial` 那条也改成 `expect.poll`，与上面 `orphan` 那条同形。

**顺带**：该用例注释里写的「这一拍的相位是 daemon 启动后 4 分钟（`MAINTENANCE_PHASE.worktreeGc`）」
已经过期——`startWorktreeGcTicker`（`platform/persistence/sqlite/systemWorkspaceGc.ts:1095`）
**全仓无调用者**，是死代码；今天的活路径是上面那个 heavy worker。这条过期注释会把排查的人
直接带偏（本次实撞：先按 4 分钟相位推理，与用例 32s 就跑完的事实对不上）。清理死 ticker 时
一并把注释改掉。

## 归属人徽章在用户表加载完之前先把 ULID 显示出来（2026-09-04 记，RFC-099/231 ACL 展示面）

`e2e/rfc319-workflow-list-and-acl.spec.ts:578`（WF-03）在 `e2e-webkit-nightly` run `33818674946`
webkit shard 3/4 上首跑红、retry 绿。**不是用例竞态，是产品的加载态缺一档**：

```
- Expected  "rfc319w-u-wf03-1"        ← 归属人用户名
+ Received  "01M1MVFVMNFT9K119TVB33CQ5A"  ← 原始 user id
```

`components/ResourceBadges.tsx:25` 写的是 `owner?.displayName ?? props.ownerUserId`，这一个
`??` 同时承担了两件**语义不同**的事：①「这个用户确实查不到」（该回落到 id，合理）；
②「用户表还没加载完」（不该回落——此刻把 ULID 直接摆在用户眼前）。列表数据与 owners 查询各自
返回，于是加载窗口里卡片上会闪一下 ULID，然后变成用户名。

**影响面不止工作流列表**：`ResourceBadges` 是六类资源列表共用的公共组件（见
`routes/workflows.tsx:163` 等调用点），所以这是一处共享展示契约的问题，不是单个页面的。

**修法**（需先定方向，故未在本轮动手）：让 `useResourceList` 把 owners 查询的 loading 暴露出来，
`ResourceBadges` 在 loading 期间不渲染归属人（或给骨架），只有在**确实查不到**时才回落到 id。
纯改用例（poll 等它稳定）会把这个用户可见的瞬时错误盖掉，不采纳。

## webkit 引擎自身崩溃导致的 nightly flake（2026-09-04 记，e2e-webkit-nightly）

同一轮 run `33818674946` 里 `e2e/rfc319-users-and-account.spec.ts:1064`（IAM-44）首跑红、retry 绿，
错误是 `page.goto: WebKit encountered an internal error` —— **浏览器引擎级崩溃，不是产品缺陷，
也无法靠改用例稳定**（Playwright 的 retry 已经是现有兜底）。记在这里是为了让下一个人看到这条
签名时不要再去追产品侧：判据是错误文本里出现 `WebKit encountered an internal error`，且同 SHA
的 chromium 腿（`e2e-full-nightly` run `33818672472`）全绿。若同一签名开始高频出现，再考虑升级
Playwright / 固定 webkit 版本。

## 被杀掉的 `git worktree add` 留下的 stale ref lock 没人清（2026-09-04 记，RFC-355 T8 期间撞到）

CI run `33832413648` 的 ubuntu shard 2/4 上 `tests/rfc303-worktree-abort-cleanup.test.ts` 红一条：

```
fatal: cannot lock ref 'refs/heads/agent-workflow/terminal-race':
Unable to create '…/repo/.git/refs/heads/agent-workflow/terminal-race.lock': File exists.
```

同一用例在上一轮 run（`33830810631`，同一份 worktree 代码）是绿的，本次改动（intent 归位、
路由迁位、`auth/session.ts` 加一个收窄函数）与 worktree 无关——**是间歇，不是回归**。

已做的处置**只在用例侧**：`addWorktreeToleratingStaleRefLock` 让用例复现步骤对残锁鲁棒
（等锁消失，超时删锁重试一次），因为它撞上的锁与该用例要验的东西无关。

**未决的是产品侧问题**：`createWorktree` 被 abort 掐掉后，那个半路死掉的 `git worktree add`
子进程可能把 `refs/heads/<branch>.lock` 留在仓里，而平台的回收路径目前（RFC-356 落地前）
**没有任何一步**会清它。

**2026-09-04 补正**（与 RFC-356 owner 对账后）：RFC-356 T4 落地之后，生产路径上会**在重试那一跳**
自愈——`reclaimStalePrepArtifacts` 的调用点在 `services/task.ts` 的 `retryRepoPreparation` 里，
`reclaimWorktreePath` 带 `branchRef` 时会检查并清掉 stale lock（且只在 mtime 早于 60s 时删，
免得抢活着的 git 进程持有的锁）。**没被覆盖的是「首次尝试内自愈」**：首次 `worktree add` 撞锁
仍会失败一次。本条用例走的正是直接 `worktree add`、不经 `retryRepoPreparation` 的那条路，
所以夹具侧的 `addWorktreeToleratingStaleRefLock` 要长期留着。
后果与 issue #13 同形——下一次在同一分支名上 `worktree add` 会一直 `cannot lock ref`。
这正落在 **RFC-356（残留工作树回收 + 进程树归属）** 的刀口上：那份 RFC 的回收阶梯
（`reclaimWorktreePath`：remove → 退避 rm → prune）需要把 **stale ref lock** 也算进要回收的
残留物，否则「必然链」少堵一个口。判据：本条的错误签名 `cannot lock ref … .lock: File exists`。

## development-automation 的 mission 偶发停在 `working`，把整条泵预算耗光（2026-09-06 三次实撞）

`rfc310-pr3-journey.test.ts` 的显式泵（`pumpUntil`：反复 `automation.reconcile(missionId)` 直到
mission 到达谓词）在 2026-09-06 一天里以**同一形态**红了三次，跨两个操作系统的 lane：

- `2896f345c` ubuntu 分片 1/4：`body+file launch materializes the body manifest`，1600 轮耗尽；
- `2896f345c` / `2f639c07b` macOS 分片 1/4：`external three-file bundle → facts block …`，
  先是 1600 轮、后是 90s 墙钟，两次都耗光；
- 本机一次：整文件跑时 `body+file …` 把 90s 耗光。

**为什么判它是产品侧的停顿、不是预算不够**：同一天量过收敛耗时——单跑这条 **73ms / 2 轮**，
整文件跑时每条也都在 **110ms** 内收敛（把预算临时抬到 240s 后 7 条全绿，最慢一条 104ms）。
健康时是百毫秒级，红的时候却把**任何**给定预算整个耗光，且 `status` 一路停在 `working`、
`blockCode` 为 null、`reconcile` 本身不抛错（泵记录的 `lastError` 为空）。这不是「慢一点」，
是**那一轮的 arm 再也没有推进 mission**（丢唤醒 / 竞态）；把预算调大只会更晚报红。

**已排除**：与 RFC-359 W4-D27（任务执行资源快照合一）无关——给中立绑定加桩后确认，本用例
整条路径**一次都没调到**那个绑定；且该形态在 D27 之前的 commit 上就已出现。

**第四次实撞（2026-09-06，`7f94a1154` macOS 分片 1/4）**：同一形态，这次一次红**两条**
（`external three-file bundle …` 与 `direct body-only …`），都是整 90s 墙钟耗尽。重跑该分片即绿——
再次印证是间歇竞态而非代码回归（该 commit 只删了零消费者的 legacy 工作组引擎，与本模块无交集）。

> **✅ 真因已定位并修复（2026-09-07 第二轮，见 `missionReconciler.ts` 的 `recordOnMission`）。**
>
> **勘误**：第一轮据「悬挂 `prepared` effect 被去重吞」下的结论**不是这条停顿的原因**。
> 那是一个真实的潜在缺陷（有先红后绿的回归锁），但把自诊断加进 `pumpUntil` 之后，
> 下一次 CI 红当场给出 `unsettledEffects=[none]`——根本没有悬挂 effect，假说当场被否掉。
> 自诊断这一步是值回票价的：它把一条查了一周的红变成了一次读日志。
>
> **真因**：本机在并发负载下按 1/6 复现，dump 出 `repositoryFactsRef=null`、决策只有 2 条、
> fact 快照却涨到 2808 条。collector 把事实引用写回 mission 行用的是
> 「`getMission` 之后直接 `occUpdate`、**不看返回值**」；两步之间只要有并发写手 bump 了
> revision（路由的 fire-and-forget reconcile、定时器、另一轮泵都会），补丁就**静默丢失**。
> 丢失后 mission 看起来仍是「事实还没收集」，而 `decisionInputDigest` 一个字节没变
> ⇒ 下一轮被去重 ⇒ handler 再也不跑 ⇒ 事实永远收不上来，mission 永久停在 `working`。
> 同一形态的「读后无校验 OCC 写回」在 reconciler 里共 **7 处**（`repositoryFactsRef` ×2、
> `uploadPlacementRef`、`currentActionRunId` 置位与清位、`awaiting-information` ×2），
> 全部改走 `recordOnMission`（修订漂移重读重试；epoch 冲突不重试——那是 cancel/handover
> 有意让在途 continuation 过期）。
> **第二刀把同一族扫干净（同轮）**：reconcile 路径上同形态的「读一行 → 无校验 OCC 写回」共
> **13 处**，全部收进 `recordOnMission` / `occPatchWithRetry`——除最初那 7 处外还有
> `blockMission`（丢了 mission 就不会被标 blocked）、`missionDeliveryChain` 的 `occPatch` /
> `tryStatus`（`deliverySourceBranch` / `uploadPublicationRef` / `mrClaimId` / 发布状态）、
> `agentActionOrchestrator` 的 `persistActionCells`（`requirementBundleRef`，与
> `repositoryFactsRef` 同等致命）/ `blockMissionDirect` / `clearCurrentAction`、
> `actionInvalidation`、以及 fence 的 handoff-pending 收口。
> **仍留未改的只有命令处理器**（`missionHandover` / `confirmNoChange` / `reopenMission` /
> `cutover`）：它们由 HTTP 路由驱动、结果直接回给调用方，丢补丁的表现不是静默停顿；
> 是否一并收进重试留作独立一项，别和 reconcile 路径混谈。
>
> 回归锁：`rfc310-pr2-reconciler.test.ts` 的「并发挤掉的事实写回必须重试落库」，
> 用「第一次 occUpdate 必冲突」精确构造竞态，先红（`repositoryFactsRef` 为 null）后绿。
> 验证：复现负载下连跑 24 次全绿（此前 1/6 必红）。
>
> 第一轮那条「悬挂 `prepared` effect」的修复与回归锁**保留**——它本身成立：`claimDeliveryEffect` 的预留与派发标记是**两笔事务**，
> 中间进程死或输掉 OCC，行就停在 `prepared`；而逃生门只认 `dispatched`，于是决策被去重、
> handler 不跑、那条 effect 永远等不到派发。journey 测试里路由的 fire-and-forget reconcile
> 与显式泵**并发**，正是这个窗口偶发的来源——这解释了为什么它只在负载高的 CI 上间歇红、
> 本机单跑 5/5 全绿。修复是让逃生门同时认 `prepared`（放行它比放行 `dispatched` 更早也更安全：
> 什么都还没发出去，重放走同一条 `claimDeliveryEffect`，撞回同一行、digest 对拍后派发）。
> 回归锁：`rfc310-pr7b-crash-matrix.test.ts` 的「commit prepared（决策已在、尚未 dispatched）
> → 下一轮不许被去重吞」——用一次性错误注入精确构造那个后态，先红后绿。
> 下面的历史记录保留，作为「同一形态跨多少 commit / lane 复现过」的证据链。

**第五次实撞（2026-09-07，`e02e9edbe` ubuntu 分片 2/4）**：`direct body-only …` 一条，90s 墙钟耗尽，
形态逐字相同。该 commit 只改了一条源码锁的指向（RFC-284 委托锁改指活着的 mcpRuntimeTestTransitions），
与本模块零交集；其父 commit `b29c3ffac`（RFC-359 W4-D23c 技能目录合一）同样与 mission / automation
路径无交集——D23c 动的是技能目录与 ACL 读面，本用例整条路径不经过它们。至此该形态已跨 **5 个不同
commit、3 个操作系统 lane** 复现，作者各不相同，可以确定不是任何单次改动的回归。
**它现在是 main 上最频繁的一条间歇红**，建议按上面那条嫌疑优先证实 / 证伪。

**一条具体嫌疑（2026-09-06 读码得出，尚未证实）**：`commitAndHandle` 的去重逃生门只认
**dispatched** 的自治 effect：

```ts
const hangingSelfSettled = (await deps.store.listUnsettledEffects(mission.id)).some(
  (e) => e.state === 'dispatched' && (DELIVERY_EFFECT_KINDS.has(...) || ...),
)
```

而 `listUnsettledEffects` 返回的是 **`prepared` ∪ `dispatched`**。一条停在 `prepared` 的
delivery / pipeline / mr-care effect 同时满足三件事：①被 `projectGuards` 的 filter 排除，
所以不改 guards；②不改 cells；③不满足上面的 `state === 'dispatched'`。于是
`decisionInputDigest` 不变 ⇒ 决策被去重 ⇒ `handleDecision` 不跑 ⇒ 那条 effect 永远等不到派发，
mission 停在 `working`、`blockCode` 为 null——与本条签名逐字吻合。这与本模块已经修过的**两个**
同类缺陷（guard 面未入去重键、dispatched 悬挂 effect 被去重吞）是同一族。
**验证办法**：复现时 dump `development_effects` 的 (state, effect_kind)；若真有 `prepared` 的
自治 effect，把逃生门从 `state === 'dispatched'` 放宽成「任何未结算的自治 effect」即可
（重放本就按 idempotencyKey 幂等，注释已写明）。

**未决**：`modules/development-automation/application/missionReconciler.ts` 与
`commands/launchMission.ts` 里 `status='working'` 的那几处推进点，需要找出哪一条在竞态下会
丢掉推进（典型嫌疑：fire-and-forget 的 arm 完成回调与 `reconcile` 的读—判—写交错）。
判据就是本条的签名：`pumpUntil exhausted … status=working blockCode=null`，且同用例单跑百毫秒即过。

**2026-11-22 补记（相近形态）**：`d6065f733`（RFC-541 落档，只改 8 个文档文件）主 CI run 45115889841 的 ubuntu 分片 15/44 红在
PostgreSQL 一支「platform-channel answers over HTTP > publish → wrong ref 422 → submit → working → route block」：90 秒泵耗尽，停在
`status=blocked blockCode=template-route:route-indeterminate`（2,676 轮、`unsettledEffects=[none]`）。父提交 `2f685c9e4` 的同一分片同一用例
通过；与本条同属“泵耗尽而 mission 不再推进”，但停在 blocked 而不是 working，记录待查，未重跑。

## 全部 skill 套件同进程跑时，两条会红成 `skill-not-found`（2026-09-06 实撞，先于任何本次改动）

✅ **已销账（2026-12-05，RFC-652 设计门复跑）：不再复现。** `tests/*skill*.test.ts` 的 71 个文件同一进程不带 `--isolate` 跑，RFC-652 改动前后都
全过（只 SQLite：改动前后都是 597 例；SQLite + PostgreSQL：改动前 973 例、改动后 974 例，多出的一例是新增用例），第一条用例名已不存在。判为已被此前的改动消除，不归功于 RFC-652；RFC-652 同时去掉了
嫌疑之一的模块级状态（`legacy/skillBootVerify.ts` 的集合与启用标记改为挂在会话数据库句柄上的实例）。下文保留原记载。

把 `tests/*skill*.test.ts` 一次性交给同一个 bun 进程跑，稳定红两条：

- `skill-versioning.test.ts > lazy backfill + reconcile > a legacy skill then edited keeps legacy content as v1, edit as v2`
- RFC-170 reserve op > `recovery ROLLFORWARD: crash after db-committed keeps the skill ready`

两条的签名都是 `NotFoundError: skill '<ulid>' not found`（`getSkillById` 读不到刚建的行）。
**单跑各自全绿**；两两组合也绿；要凑够一批才复现，说明是**跨文件的进程级状态**在串味
（嫌疑：`legacy/skillBootVerify.ts` 的模块级 `bootVerifiedSet` / `bootReverifyActivated`，
以及 `db/providerSchema.ts` 的全局 schema provider 选择——`describeEachProvider` 的 PG 腿会切它）。

**与 RFC-359 无关**：去掉本次新增的 `rfc359-w4-d23a-skill-conformance.test.ts` 照红，加上也照红。
CI 今天是绿的，因为分片把这些文件分到了不同 job；**分片一变就会暴露**，所以不能当作不存在。

判据：上面两条的用例名 + `skill-not-found`；复现方式是
`bun test $(ls tests/*.test.ts | grep -i skill)`。

## 283 个文件同进程跑时，5 条 HTTP 用例红成「declared operation has no mounted binding」（2026-09-07 实撞，先于本次改动）

与上一条同族（跨文件的进程级状态串味），签名不同、值得单记一笔：把
`runtime-registry + rfc238-* + rfc349-* + rfc251 + rfc359-* + architecture/` 一次性交给同一个
bun 进程（283 文件 / 1800+ 用例）跑，稳定红这 5 条：

- `RFC-238 MCP runtime playground HTTP contract > creates, restores, resumes, renders, and immediately ends one private session`
- `RFC-238 MCP runtime playground HTTP contract > all playground endpoints remain authenticated`
- `RFC-349 MCP runtime playground daemon identity > a queued turn still loads its MCP after first-admin bootstrap closes the daemon token`
- `RFC-349 REST launch ownership > an agent launch stamps the launching user as owner and stays readable to them`
- `RFC-349 REST launch ownership > the Agent/Workgroup route launch keeps its synchronous repo-preparation contract`

五条的签名都一样：`createComposedApp` 里 `assertOperationCatalogClosed` 抛
`system-operations.get-database-runtime.v1: declared operation has no mounted binding`
（`platform/operations/catalog.ts:719`）。也就是**操作目录在这一批里没被装满**——声明还在、
路由绑定没挂上，嫌疑同样是模块级注册表被前面的文件改过状态（目录是进程级的）。

**归属排除**：这 5 条在**单跑时全绿**（`bun test tests/rfc238-mcp-runtime-test-http.test.ts
tests/rfc349-rest-launch-ownership.test.ts` → 4 pass 0 fail）；把本轮新增的
`rfc359-w4-d28b-runtime-registry-conformance.test.ts` **拿掉照红、加上也照红**（10 fail 两次
逐条相同），所以与 RFC-359 W4-D28b 的 runtime 注册表合一无关。CI 是绿的，因为分片把这些文件
分到不同 job；**分片一变就会暴露**，同上一条，不能当作不存在。

判据：上面五条的用例名 + `declared operation has no mounted binding`。

## 全量 backend 同进程跑时稳定红 13 条，两个签名（2026-09-14，三轮）

与上面两条同族的第三次记录。整棵 `tests/` 交给同一个 bun 进程（~1960 文件）跑，**三轮都出现、
且用例名逐条相同**的 13 条——不是抖动，是确定性的进程级状态累积：

- **签名 A（7 条，操作目录没装满）** `platform/operations/catalog.ts:719` 抛
  `declared operation has no mounted binding`，与上一条「283 个文件」那簇同一个签名、不同的
  操作 id：`rfc349-digital-employee-platform-tools-wiring` 4 条报
  `resource-catalog.export-agent-package.v1`，`rfc338-maintenance-status` 2 条报同一个 id，
  `rfc305-architecture-lock` 1 条报 `system-operations.get-database-runtime.v1`。
  操作目录是进程级注册表：声明累积、绑定没跟上。
- **签名 B（6 条，方言被进程级切走）** `lifecycle-repair-U1` 的一条 **insert** 报
  `SQLiteError: near "from": syntax error`。这是方言 shim 被切到 PostgreSQL、客户端还是
  bun:sqlite 的典型形态（`db/providerSchema.ts` 的全局 schema provider 选择，
  `describeEachProvider` 的 PG 腿会切它）。

**归属排除做到这一步**：13 条单跑全绿；两两组合绿；按全量日志里**紧邻的前两个文件**组成三元组
（`rfc244-task-operations-benchmark` + `rfc349-digital-employee-platform-tools-wiring` +
`lifecycle-repair-U1`）也绿——不是某一对在串味，是**几百个文件累积**之后才越过边界。
CI 把 backend 分成四片、跑在干净 checkout 上，所以这个顺序在 CI 上不出现；**分片一变就会暴露**。

**⚠️ 同一次全量里还会看到另一批 5000ms 以上的红**（multipart / startTask URL / 各类 HTTP 用例）
——那些**不是**本条，是**机器被自己压满**造成的超时：同时跑着第二个全量 bun 进程 / 并行的定向
套件时必然出现。数这条账之前先确认机器上只有一个 `bun test` 在跑，并且只数**百毫秒以内**就失败的
那些；把超时的一起数进来会把这条记录变成噪音（2026-09-14 实撞，本条第一版就多算了 14 条）。

**下一步要拿的证据**（不要在拿到之前改代码）：给这两个进程级状态各加一次「谁把它改了」的记录
——`providerSchema` 的 setter 与操作目录的 declare/mount 两侧各打一条带调用栈的 debug 日志，
再跑一次全量，就能指名道姓说出是哪个文件留下的状态。判据：上面两个签名。

## `workgroup-matrix` 的领队回合计数在 Windows e2e 上偶发多出几轮（2026-09-06 一次）

`e2e/workgroup-matrix.spec.ts:348` 断言第二道门之前领队恰好跑过 5 轮
（`expect(leaderRuns).toHaveLength(5)`），在 `c8c3beca5` 的 Windows e2e 分片 4/4 上红成
**收到 6**，同一 run 的 retry #1 收到 **9**。重跑该 job 后绿。

**为什么值得记一笔而不是当噪音**：①计数在同一 run 的重试之间**还在涨**（6 → 9），这是「采样到
一个还在动的目标」的签名，不是「答案固定但算错」；②测试等待的谓词只锁**状态**
（`awaiting_review` + 门待确认 + 某张卡 done），没有锁「到这一步该跑过几轮领队」——协议重提示
多发生一次，计数就多一个，而慢 lane 上正是它更容易多发生。

**尚未证实**的是「多出来的那几轮是否合法」。没有证据之前不动这条断言（放宽它会让真的多轮回归
从此看不见）。下次再红时要抓的证据：那几轮领队的 `promptText` 是不是重提示块
（`## Protocol errors in your previous reply`），以及 `runHistory` 里它们的时间戳分布。
判据：`workgroup-matrix.spec.ts:348` + `Expected length: 5`。

**第二次（2026-09-13，`e37de7f7b` 的 macOS e2e 分片 3/3）**：同一条断言、同一处行号，收到 **9**。
新增两条信息，都与第一次的读法不同：

- **换了平台**：第一次在 Windows 分片 4/4，这次在 macOS 分片 3/3。所以它不是某个平台的
  调度特性，更像「慢 lane 上协议重提示更容易多发生一次」这条共性——两次都发生在
  同一个 CI run 里**别的腿正在刷满机器**的时候。
- **这次没有「还在涨」**：第一次是 6 → 重试 9，这次是 **9 → 重试 9**。也就是说
  「采样到一个还在动的目标」不是唯一解释；至少这一次，同一个 daemon 上重跑得到的是**同一个**
  计数。Playwright 的 retry 在 `describe.configure({ mode: 'serial' })` 下复用同一个 daemon，
  所以第一次那个 6 → 9 也可能是「第一次跑污染了状态、重试在脏状态上跑」，而不是目标在动。
- 本机复跑该 spec 六条全绿（两种 runtime 各三条），仍未本地复现。

**下次仍要抓的证据不变**（那几轮领队的 `promptText` 是不是重提示块、`runHistory` 时间戳分布），
另外加一条：**把 Playwright 的 retry 关掉再看**——若关掉 retry 后第一次就是 9，那「重试在脏状态上
跑」这一支就被排除掉了。在拿到证据之前**不动这条断言**（放宽它会让真的多轮回归从此看不见）。

## `rfc253-script-node` 的把手命中在 e2e 上偶发落到画布 pane 上（2026-09-13 一次）

`e2e/rfc253-script-node.spec.ts:256` 的「拖两个脚本节点连线」在 `13a72be52` 的 ubuntu e2e
分片 2/3 上红，两次尝试同形，报的是那条**命中探针**自己的话：

> producer 右把手的中心点没命中把手本身，实际命中：`div.react-flow__pane draggable`

这正是 `docs/dev-gotchas.md` §画布命中 记的那一族的**第一种形状**（节点被打回未测量态），
不是第二种（浮层拦截）——拦截者是 pane 本身，说明那一帧把手根本不在稳定器算出来的坐标上。
探针把拦截者报了出来，所以不用翻 trace 就能分辨，这一条正是那份 gotchas 想要的效果。

**与当次改动无机制关联**：`13a72be52` 是后端删除（资源包 apply 的通用 bundle 引擎退役），
`packages/frontend` / `e2e` 一个文件都没碰。

**下次再红时要抓的**：①`stableCenter` 判定稳定的那一帧，把手与它所在节点的
`getBoundingClientRect()` 与计算样式各打一份；②同一时刻 `react-flow` 的 viewport transform
（相机还在动的话坐标会整体漂）。在拿到证据之前不动稳定器的阈值——调大它只会把偶发变成更慢的偶发。
判据：`rfc253-script-node.spec.ts:256` + 「实际命中：div.react-flow\_\_pane」。

## ✅ 已收（2026-09-17；留下的 4 秒闸在夜跑上又假红，2026-12-25 已修复于 `e65c0a6d1`）O(k²) 守卫用**墙钟毫秒**当判据，在共享 runner 上会假红（2026-09-06 实撞）

`rfc349-target-coverage-linear-grouping.test.ts` 断言「1 万个分片的分组 < 150ms」，用来防
`finalizeSchema` 的分组回到 O(k²)。2026-09-06 在 `0e2343757` 的 macOS 分片 1/4 上量到 **182ms** 而红；
同一份代码本机连跑五次全绿，线性实现本身只要 **0.6ms**（用例注释自己写着：二次方版本 300ms、
线性版本 0.6ms，150ms 的预算里绝大部分是同一用例中 `finalizeSchema` 的其余部分）。也就是说这条红
量到的是**机器负载**，不是算法复杂度——同一次 CI 里 e2e 的 Windows 腿在刷
`event loop stalled gapMs=19534`。

**为什么值得改**：墙钟阈值把「复杂度」和「这台机器此刻有多忙」混成一个数，注定间歇假红；而假红
会训练所有人「重跑一下就好」，真的 O(k²) 回潮反而被淹掉。**更稳的形状是比 scaling 而不是比绝对值**：
同一形状跑 k 与 2k，线性实现耗时比应当接近 2（给足容差，例如 < 3），二次方会接近 4。这样判据只依赖
同一台机器上的**相对**耗时，负载被两次测量共同吸收。

**判据**：本条的签名是 `分组回到了 O(k²)：1 万个分片花了 <1xx>ms`，且同用例本机单跑亚毫秒级。

**已收（2026-09-17）**：本条在 `b4b1b4cfc` 的 macOS 分片 1/6 上**原样复发**，量到的还是 **182ms**——同一个数字出现两次，说明它不是随机噪声而是「一次同等堆规模的 full GC」这种可重复的停顿形态，再靠调大预算只会把偶发变成更慢的偶发。按本条给的正解改掉了判据：同一形状测 k 与 8k，断言**耗时倍率** < 21（线性约 8、二次方约 64 的几何中点），两个规模交替测、各取 5 轮最小值，另加一道离线性两个数量级的失控闸只为给出可读报错。变异实证：分组改回 `[...current, receipt]` 后，闸在第一轮 4888ms 咬住；抬高闸让倍率判据单独作用，量到 52.3 倍（同机线性侧 7.3 倍）。通用教训已落 `docs/dev-gotchas.md` §测试 / CI。

- **处置（2026-12-25，`e65c0a6d1`）**：上面说的“失控闸”（每轮 4000 毫秒）仍是墙钟。macOS 夜跑 49149476996 上线性实现一轮用了 4105 毫秒，就把它撞红，倍率根本没有算出来。闸已去掉，不再有绝对毫秒。
  去掉之后只看倍率不够：机器忙时二次方的倍率从 52 掉到 7～20，低于判据 21，会放它过去。所以再与一份同样长的线性参照相比（同一批收据解析、按表计数，重复 10 遍），大规模不得超过它的 12 倍。
  线性实现量到 0.6～4 倍，容器限到 0.15～0.3 个处理器时也是；二次方要看写法，展开（`[...current, receipt]`）量到 89～116 倍，`concat` 约 23～25 倍，从前的 4 秒闸与倍率都拦不住后一种。遍数与倍数另有一条用例钉住：遍数改回 1，在不忙的机器上量不出差别。
  合到当天主干后把两种二次方各种回产品：展开 91.6 倍，`concat` 24.7 与 22.9 倍，都红。

## `rfc338-maintenance-settings` 在 Windows 前端分片上偶发假红（2026-09-07 实撞，未定位）

`packages/frontend/tests/rfc338-maintenance-settings.test.tsx` 的第二条用例
（`renders current, last, next, progress, backlog, and degraded errors from status API`）在
`7cbe8f51f` 的 **windows-latest 前端分片 1/3** 上红：`Unable to find an element by:
[data-testid="maintenance-worker-state"]`，而 dump 出来的 DOM 停在
`data-testid="maintenance-status-loading"`——即 `/api/maintenance/status` 那条 `useQuery`
在断言窗口内没有落地。**同一提交是纯文档改动**（`STATE.md` / RFC plan / dev-gotchas），碰不到前端。

**已排除的解释**：不是超时预算太小。`tests/setup.ts:108` 的 `asyncUtilTimeout` 是 5000ms，
`vitest.config.ts` 的 `testTimeout` 是 30000ms；该用例报的总时长 **17906ms**，减去 findBy 的 5s
预算，意味着 `renderGc()` 一步就吃掉了约 13s。而同一分片整体只跑了约 3 分钟、2307/2308 通过，
**runner 不是普遍性慢**——所以这不是 `vitest.config.ts` 里已记录的「病态慢 runner」那一类
（那次是整个 shard setup 就 223s）。本机连跑 6 次全绿，每次 225ms。

**没有证据之前不动这条用例**：fetch 是 `beforeEach` 里的 `vi.spyOn` 立即 resolve 的，
`retry: false`、每次 render 新建 `QueryClient`，纸面上没有能卡住的地方；在拿到复现之前
调高预算或加 `waitFor` 只会把信号盖掉。

**下次再红时要抓的证据**：① `renderGc()` 那 13s 花在哪——嫌疑是 `settings.tsx` 里
`browserTimezone()` / `isValidIanaTz()` 触发的 ICU 时区枚举在 Windows 上的开销；
② 那条 query 最终是 pending 还是 error（DOM 里是 `maintenance-status-loading` 还是
`maintenance-status-error`）；③ `refetchInterval: 5_000` 在 happy-dom 下
`document.visibilityState` 为 hidden 时是否被暂停，从而让一次被取消的首发请求再也不重试。

**判据**：本条的签名是该用例找不到 `maintenance-worker-state` 且 DOM 停在
`maintenance-status-loading`。

## 守卫目录**之外**的账本仍在棘轮网外（RFC-359 W7 收口时实测，13 处）

> 历史（RFC-376 起不再适用）：T72 与 ledger-baselines 已退役；各主题测试保留自己的双向精确清单。

`rfc317-ledger-highwater.test.ts` 的 T72（「新账本必须入网」）本轮把收网口径从**判据 A（名字命中
账本词汇）** 扩成 **A ∪ B**，B 是结构判据：`tests/architecture/` 里被 `toEqual` / `toStrictEqual`
等值断言、且声明后不再被就地改动的顶层集合常量，**与名字无关**。理由是判据 A 是一张词汇表，
而词汇表自己会漏词——RFC-317 T73 曾因 `ALLOWANCES` 不在表里而漏掉整份账本，RFC-359 W5 新建的
一批账本（`SQLITE_ONLY_PROTECTIONS` / `PROVIDER_RUNTIME_UNEXERCISED` / `COVERAGE_PARITY_LEDGER` /
`DUAL_ENGINE_PREDICATE_GAPS` …）同样一个都不命中。

**判据 B 只作用于 `tests/architecture/`**，所以守卫目录**之外**的账本目前仍只被判据 A 覆盖，
而它们的名字恰好也不命中词汇表。实测 11 处（判据：被等值断言 + 文件本身会扫仓）：

- `tests/scheduler-audit-s10-async-transaction-decorative.test.ts` — `EXPECTED_ASYNC_TX_SITES`、`RAW_TRANSACTION_SITES`
- `tests/scheduler-audit-s14-tasks-status-blind-write-inventory.test.ts` — `NON_STATUS_UPDATE_TASKS_SNAPSHOT`（RFC-739 换成按类型认的清单 `tests/helpers/directWrites.ts`，文件已不在）
- `tests/rfc321-repository-publication-ratchet.test.ts` — `CALL_SITE_SUBJECTS`（文件名里就写着 ratchet，本身却没被棘轮盯住）
- `tests/rfc199-workflow-writer-inventory.test.ts` — `EXPECTED_WRITERS`
- `tests/test-suite-policy.test.ts` — `REQUIRED_GATE_ACTIVATIONS`
- `packages/frontend/tests/rfc317-dead-class-invariants.test.ts` — `UNDEFINED_CLASS_SNAPSHOT`
- `packages/frontend/tests/tab-callsite-contract.test.ts` — `TRUE_TAB_CALLSITES`
- `packages/frontend/tests/overlay-ux-inventory.test.ts` — `OVERLAY_FAMILY_OWNERS`
- `packages/shared/tests/rfc317-port-codec-single-source.test.ts` — `CODEC_SITE_EXCEPTIONS`

**为什么本轮不扩面**：这些文件同时是普通测试，直接把判据 B 套上去会把大批夹具误判成账本
（实测：不加「被等值断言」这一条约束，守卫目录内未登记常量从 23 个涨到 143 个）。要收口的话，
正解不是继续往词汇表加词，而是给这批文件也补一条结构判据——例如按「文件本身枚举源码」判定，
但那个探测器本身又是一张词汇表（`readdirSync` / `listSourceFiles` / …），会漏掉用别的方式扫仓的
文件（实测漏掉 `rfc359-w5-t19g`，它经 `migrateSqlite` 取证）。**没有想清楚之前不要硬上**。

**判据**：本条的签名是上面 13 个 `<文件>|<常量>` 不在 `architecture/ledger-baselines.json` 里、
也不在 `NOT_A_LEDGER` 里。

### 已收口（2026-09-07，RFC-359 W7 第二波）——判据 C + 逐条登记

上面 13 处**已全部入网**，做法是「登记 + 补判据」两件一起：

- **登记**：13 处 + 判据 C 上线时**新查出来的**第 14 处（`rfc331-task-execution-topology.test.ts`
  的 `REGISTERED_PREEXISTING_DEEP_IMPORTS`，存量跨模块深 import 的在册清单，人工清单里没有它）
  逐条进 `architecture/ledger-baselines.json`。
- **判据 C**（`ledgerShapedSymbols` 的目录外分支，与 A 取并集）：顶层「一批同形条目」的常量，
  被等值断言、声明后不再就地改动，且同一条断言的**另一侧**取自**仓库锚点**
  （`import.meta.dir(name)` / `__dirname` …，沿声明与扫描累加器做一次不动点传播）。

**为什么这次能上**：上面担心的「探测器又是一张词汇表」是真的，但那是因为它想认「**怎么**读仓库」
（`readdirSync` / `listSourceFiles` / `migrateSqlite` / `spawnSync('git')` …——必然漏词）。判据 C 改认
「**从哪儿**读起」：一个测试要谈论仓库自己的存量，就必须先把自己在仓库里的位置变成一条路径，而
路径的起点只有那几种写法，且值从锚点流到断言是可追的。这与 RFC-349 `postgresqlSurface.ts` 把
「文件名前缀」换成「类型可达」是同一个动作。

**实测数字**（外部语料 ~2900 个文件）：判据 B 直接外推 = 152 个未登记（139 个是夹具，不可维护）；
加「另一侧取自仓库锚点」降到 27；再加「一批同形条目」（对象字面量须按数据键或值本身是集合——
`{ kind: 'ok', summary: '', message: '' }` 是一条领域记录、不是一批条目）降到 **16**，其中 12 处是
上面那份人工清单、4 处是新暴露的。4 处逐条判定：`REGISTERED_PREEXISTING_DEEP_IMPORTS` 是真债
（已登记），`intent-teaching-registry` 的三条 `*_BASELINE` 是**双向**漂移基线（文件头注释自己写着
「drift is visible in either direction」，只降不升会在正常演进时假红）、`rfc326-mcp-review-tools` 的
`READ_TOOLS` 走 `expect.arrayContaining` 部分匹配，四条进 `NOT_A_LEDGER`。

**已知残留**（两条，都是「漏」不是「误判」，与收口前相比不会更差）：
① `OVERLAY_FAMILY_OWNERS` 对账的是**另一份账本的投影**而不是扫描结果本身，判据 C 认不出，
靠逐条登记入网；② 锚点住在被 import 的 helper 里的守卫认不出（判据 C 是纯文本判据，不解析
import、不碰磁盘，以便扫描与自证共用同一份实现）。
判据 C 在守卫目录内**一条都不多认**（C ⊆ B，实测 0 条），目录内口径完全没动。

## PostgreSQL 连接池饥饿会**挂死**：并发扇出宽于 `poolMax` 时排队的查询永不返回（RFC-359 W6 实撞）

`/api/overview` 的 `Promise.all` 一次发 **13 条** count 查询。用 `poolMax: 4` 的 harness 稳定复现：
其中一条**永远拿不到连接**，一直挂到池的 idle timeout 才以 `ERR_POSTGRES_IDLE_TIMEOUT` 抛出——
把 `idleTimeoutMs` 从 30s 调到 10min，挂死时间跟着变成 10min（**错误文案里的时长是设置值，
不是实际等待**，这一点容易误导排查）。`poolMax: 16` 下同一段代码 12/12 轮全绿、每轮 4ms。

**为什么是生产风险**：默认 `poolMax=16`（`packages/shared/src/schemas/config.ts:51`）而 overview
扇出 13，**只剩 3 的余量**；schema 允许把它配到 **1**；而且平台侧**没有任何「取连接超时」上界**——
拿不到连接的请求不是快速失败，是挂到 idle timeout。任何一个比 `poolMax` 宽的并发扇出都会踩中。

**处置方向**（未实施）：① 给取连接加一个显式上界并快速失败，错误里报**实际等待时长**；
② 给并发扇出加一个不超过 `poolMax` 的并发闸；③ 校验 `poolMax` 下限不得小于仓内最宽的扇出。
W6 只把 harness 的 `poolMax` 从 4 改成 16（与生产默认一致），那是**挪出雷区、不是修复**。

**判据**：本条的签名是并发扇出宽于 `poolMax` 时出现 `ERR_POSTGRES_IDLE_TIMEOUT`，且挂死时长
恰好等于 `idleTimeoutMs` 的配置值。

## 任务列表的子任务补齐是**无界读**：一页 20 行取回 21,061 行（RFC-359 W6 实测，两个引擎相同）

`select parent_task_id, id from tasks where parent_task_id in (<本页 20 个 root>)` 把这 20 个 root
的**全部** 19,980 个子任务搬回内存，**只为算「有没有子任务 / 有几个」**。两个引擎完全一样，
不是 provider 分叉。

**为什么一直没被发现**：`rfc311-perf-guards` 的语料**全是 root、没有子任务**，那条查询取回 0 行。
是 W6 给 `rfc244-task-operations-benchmark` 换成「取回行数」判据后当场抓到的——
**按毫秒验收看不出来，按取回行数一眼就看出来**。

**正解**：下推成 `group by` 计数或 `exists`，结构目标 **1084 行**。
现状由 `ROWS_FETCHED_RATCHET = 21_100` 的只降不升棘轮钉住（`rfc244-task-operations-benchmark.test.ts`），
改完把棘轮降到结构目标并删掉那段注释。

**判据**：本条的签名是 20 行一页的任务列表取回行数 > 2 万。

## RFC-321 私有仓 refresh：git 等凭据助手**无超时**，可无限期挂住（2026-09-08 取证，未修）

**证据**：CI run 34146373904 后继 run，macOS shard 4/4。同一台机器、同一个文件、相邻两条用例：
`background refresh …` **4100.73ms 绿**（基线 2.7–4.6s），`manual refresh unseals the URL for one fetch`
**120089.25ms 挂死**；同分片其余用例除一条 11.6s 架构守卫外全部 ≤4.1s。日志里 118 秒空窗夹在
「冷克隆成功」与 bun 的 `killed 1 dangling process` 之间，**悬着一个 git 子进程**。
本机同一份源码跑同一文件：**5.22s / 2 pass 0 fail**。

**机理**：`src/util/gitCredentialLease.ts` 把一次性租约通过 `credential.helper=<bun 脚本>` 交给 git。
**git 对凭据助手没有任何超时**，会无限期等它写出 stdout 并退出。`GIT_TERMINAL_PROMPT=0` /
`credential.interactive=false` 只挡 tty 提示，挡不住助手进程本身卡住。

**为什么要修而不是继续抬超时**：该用例的超时已被抬过两次（5s → 60s → 120s），两次的理由都写成
「整台 runner 慢了 2–4×」——**上面的数据推翻了这个诊断**。这不是墙钟不够，是没有上界。

**生产影响面**：daemon 的 `refreshCachedRepo` 走同一条路径，助手卡住则该次 refresh **永久挂起**
而不是失败退出。`runGit` 已支持 `opts.signal`，可行的处置方向是给凭据租约路径接一个有界的
AbortSignal，让它超时后以可诊断的错误收场。**未实施，未立项。**

## Windows 前端泳道存在**间歇性数十秒停顿**，撞上谁谁超时（2026-09-10 取证，未修）

**现象**：`Frontend tests (windows-latest shard N/3)` 间歇转红，每次红在**不同用例、不同分片**：

| commit      | 分片 | 失败用例                                                                         |
| ----------- | ---- | -------------------------------------------------------------------------------- |
| `3fad84efa` | 1/3  | `plugins-split-page.test.tsx > Upgrade applies only the exact checked hash…`     |
| `a64c5991e` | 3/3  | `relative-time.test.ts > renders <time> … 30s shared ticker advances the label`  |
| `6194d343a` | 3/3  | `relative-time.test.ts` + `memory-panels-async-state.test.tsx`，两条同时 30000ms |

**为什么判成环境而不是某条用例挂住**（三条证据）：

1. 每次红的用例不同、分片也不同——不是某一条的固有缺陷；
2. `relative-time` 那条是**同步**用例且用**假定时器**（`vi.useFakeTimers()` +
   `advanceTimersByTime`），本不该等任何真实时间，却报 43426ms；同步用例要"超时"只能是
   它阻塞了事件循环，即那 43 秒是某个同步调用的真实墙钟；
3. **同一次运行里有条通过的用例耗时 26541ms**（`intent-detail-inline` 的一条），
   整文件 29474ms——说明那一轮整机确实卡过，只是它扛住了。
   而 `relative-time.test.ts` 内**其余三条只用 20ms / 16ms / 5ms**，也就是停顿是**时间段**的，
   不是**用例**的。

**注意这与 `rfc321-cached-repo-refresh-credential` 那条相反**：那条的判据是「同文件邻居正常、
只有它挂死」⇒ 单点挂起；这条是「邻居也慢、每次换人」⇒ 环境停顿。**同一套取证姿势，结论相反**，
所以不能凭印象套结论，要真去看邻居耗时。

**2026-09-14 第三次（`6194d343a`）多了一条更直接的证据**：该分片的汇总行是
`Duration 248.23s (transform 35.69s, **setup 220.52s**, import 62.66s)`，275 个文件通过、
2468 条用例通过、只红 2 条。**`setup 220.52s` 是整机停顿的直接测量**——比「看邻居用例耗时」
更硬：停顿发生在 vitest 的 setup 阶段，与任何一条用例的逻辑都无关。归属同样明确：该轮 diff
是**纯后端**（`resource-catalog` 的概览计数 + 后端测试 + 文档/账本），零前端文件；
同 SHA 的 ubuntu / macOS 前端三分片、两个 backend 泳道（含真 PostgreSQL）、三个 OS 的 e2e 全绿。

**未处置**：抬超时是最省事的办法，但那是治症状（同 credential 那条的教训）。要修得先知道
Windows runner 上那几十秒花在哪——候选：ICU/`Intl` 冷启动（`toLocaleString()` 无 locale 参数）、
jsdom 大文件、杀毒软件扫描临时文件。**未立项、未验证。**

**已知在制**：上一 session 给 `plugins-split-page.test.tsx` 加了 `act()` 包裹与渲染态诊断
（失败时打印 router/query 状态），显然在追同一件事；那份诊断已随 `c8ed5871a` 落库。

## 双引擎 harness 与「多个测试文件共用一个 PostgreSQL 库」（2026-09-10 CI 实撞，未处置）

**症状**：`53d670270` 的 ubuntu 分片 7/8 红一条——
`RFC-359 W51 multipart database [postgresql] > … empty uploads with minCount=0 still creates the task`，
错误是 PostgreSQL 的 **`deadlock detected`（SQLSTATE 40P01）**：

```
Process 1719 waits for AccessExclusiveLock on relation 493986 of database 16384; blocked by process 1721.
Process 1721 waits for AccessShareLock  on relation 493965 of database 16384; blocked by process 1719.
```

`AccessExclusiveLock` = `TRUNCATE`（`tests/helpers/eachProvider.ts::resetToSnapshot` 每个用例前做的
重置）；`AccessShareLock` = 某个 `SELECT`。两个会话互等。

**归因**：不是本次改动引入的（那一提只动了测试里的精确锁常量与文档）。`resetToSnapshot` 的
TRUNCATE 已经是**单条语句**列出全部表，两条同样的 TRUNCATE 之间锁序确定、不会互锁；对手方是
**另一个测试文件残留的读**。也就是说：CI 分片里多个文件共用同一个 `awtest` 库，`--isolate`
通常让它们顺序跑，但文件切换处会重叠（上一个文件的 afterAll / 连接池排空还没完，下一个文件
已经开始重置）。

**比锁更严重的那一半**：重叠期间**数据也是互相踩的**——一个文件的 `TRUNCATE … CASCADE` 会把另一个
文件正在用的行整表清掉。今天没有大面积翻车，只是因为重叠窗口很短。

**为什么不随手补**：候选修法各有代价，需要先量再选——

- `DELETE` 换 `TRUNCATE`：拿掉 AccessExclusiveLock、消掉这一类死锁，但**解决不了数据互踩**；
- 每个文件一个 schema：`db/providerSchema.ts` 的 `pgSchema('agent_workflow')` 是模块级常量，
  按文件换要动 provider 投影本身，影响面大；
- 每个文件一个数据库：干净，但每个文件都要跑一次迁移，CI 时间要重新测；
- 文件级 advisory lock（beforeAll 拿、afterAll 放）：能同时解决锁与数据两半，但 `pg_advisory_lock`
  是**会话级**的，在连接池上要保证同一条连接持有，写法有讲究。

### 2026-09-11：**已量完，选型有答案了**——「每文件一库」，增量成本 ~83ms/文件

上面「先量再选」的两个未知数都测掉了：

1. **迁移开销不是增量。** harness 今天**已经**在每个文件 `drop schema if exists agent_workflow
cascade` + 跑一次完整迁移（`createPostgresqlHarnessDatabase` 里的
   `schema.drop-application` / `schema.migrate` 两步）。实测一个只有一条断言的 PG-only 测试文件
   端到端 **1.57–1.69s**，同一个文件 SQLite-only 是 **0.54–0.55s**——差出来的 ~1.05s 就是这份
   已经在付的迁移开销。改成每文件一库**不会多跑一次迁移**，只是把它跑在自己的库上。
2. **`CREATE DATABASE` 只要 ~83ms**（本机容器，5 次中位数，含 docker exec + psql 启动开销，
   服务端实际更低）。按 ~500 个参与 PG 的测试文件 / 8 个分片算，每分片约 +5s。

3. **锁也按库隔离**——这一条此前被 `docs/dev-gotchas.md` 记反了（写成「advisory lock 是集群级」），
   2026-09-11 已实测更正：`pg_locks` 里 advisory 行带非零 `database` OID，同键不同库不互斥、
   同键同库互斥。也就是说「每文件一库」能同时解决**三样**：40P01 死锁（DDL 锁按库分开）、
   跨文件数据互踩（`TRUNCATE CASCADE` 只影响自己的库）、以及 advisory lock 串扰（本就没有）。

**因此选型确定：每文件一个数据库。** 另两个候选可以不用再考虑——`DELETE` 换 `TRUNCATE`
解决不了数据互踩；每文件一 schema 要动 `db/providerSchema.ts` 的模块级 `pgSchema` 常量，
影响面比建库大得多。

**它还顺带解锁 AC-1 的最后一对**：`platform/persistence/Migrator` 的对拍见证要求真的驱动 PG 侧
迁移器，而迁移器的 schema 名写死为 `agent_workflow`——只有在**隔离的库**上驱动它才不会破坏
别的测试文件（见 `design/RFC-359-*/plan.md` §5m）。两件事应该同一刀做。

**尚未做的**：harness 改造本身（建库 / 迁移 / 用完删库的生命周期，以及 CI 上的清理兜底——
测试进程被 kill 时不能把库留在集群里）。锁的按库隔离性质已由
`packages/backend/tests/rfc359-w8-migration-lock-scope.test.ts` 钉住（同库仍 fail-fast、
不同库不互斥），改造时不会把它带坏。

### 2026-09-11 **完整方案已落地：每文件一库**（止血的文件级 advisory lock 随之退役）

`每文件一库` 那个完整方案要动 `closePostgresqlHarnessDatabases` 的契约（清理路径现在是「用主库的连接
drop 附加库」，主库自己变成一次性库就得改成用 base URL 开管理连接），而那条契约有一整个
`tests/rfc359-w12-provider-cleanup.test.ts` 在钉。那是独立一刀。

与此同时死锁已经**每次 run 都红**（`fb1a83a51` / `1d46913a5` 连着两次，落在不同的测试文件上），
所以先上了一个小得多、对症的止血：**每个测试文件在 `beforeAll` 抢一把库级 advisory lock、
`afterAll` 释放**（`tests/helpers/eachProvider.ts::acquirePostgresqlFileLock`）。

它为什么对症：死锁的现场永远是「本文件的 `TRUNCATE` 等 AccessExclusiveLock，上一个文件未排空的
读等 AccessShareLock」——成因是**文件边界的重叠**，不是某条业务用例。`--isolate` 下文件本就基本
顺序跑，这把锁只是把「基本」变成「确实」，代价接近零。三点让它成立：

- advisory lock 是**按数据库**的（2026-09-11 实测更正，见 `docs/dev-gotchas.md`），而这些文件共用
  一个库——锁的作用域恰好等于需要互斥的范围；CI 上 PG 服务是每分片一个，也正好对上。
- 锁由**一条专属连接**持有（`pg_advisory_lock` 是会话级的，从池里借的连接可能换人）。
  那条连接复用 `createPostgresqlHarnessDropConnection`，它本就带 `-c lock_timeout=60000`
  ——`lock_timeout` 对 advisory lock 同样生效，所以等待有上界、不会挂死。
- **自愈**：进程被 kill / 连接断开时 PostgreSQL 自动释放，不会把后续文件永久挡住。

它同时顺手消掉了另一半：重叠期间 `TRUNCATE … CASCADE` 踩别的文件的数据，现在也不可能了。

实测：60 个双引擎文件分两批跑，**357 + 419 = 776 pass / 0 fail**。

#### 同日落地的完整方案

止血之后当天把完整方案也做了：`createPostgresqlFileDatabase` 在每个 `describeEachProvider`
注册面的 beforeAll 建一个自己的库、afterAll 删掉。**文件级 advisory lock 因此退役**——
数据、DDL 锁、advisory lock 三样现在都按库**结构性**分开，不再需要任何互斥，也不再因为
互斥而串行化文件。

两处必须一起做的对齐（都在改的时候被真实测试照出来）：

- **清理契约没动**。`closePostgresqlHarnessDatabases` 仍然是「用主库连接删附加库、再关主库」
  ——主库现在就是本文件那个一次性库，删附加库照样成立；本文件的库在 `closeAll()` **之后**
  由一条 base URL 的管理连接删掉。于是 `rfc359-w12-provider-cleanup.test.ts` 钉的那套契约
  一个字都不用改。
- **`process.env[urlEnv]` 要指向本文件的库**。本仓有一批测试自己从环境变量建 PG runtime
  （`rfc359-w8-logical-source-conformance` 等），它们默认「env 指的就是 harness 那个库」。
  合一前两者天然同一个库；改成每文件一库后必须显式对齐，否则那些测试会连到 base 库、看到
  一个空 schema（实测当场红 9 条）。`--isolate` 下一个文件一个进程，改 `process.env` 是文件级
  安全的，afterAll 原样还原。

**它解锁了 AC-1 的最后一对**：`platform/persistence/Migrator` 此前见不了证，卡点是
「驱动 PG 侧要重跑 `migratePostgresqlSchema`，而它的 schema 名写死为 `agent_workflow`」。
每文件一库之后，对拍可以再开一个一次性库把 PG 迁移器从零跑一遍，
`UNVERIFIED_PAIR_COUNT` 因此 1 → 0。

**泄漏兜底**：库名带 pid，建库前先 `drop if exists` 同名库（pid 复用即自愈）；
CI 的 PG 服务每分片一个容器、每 job 全新，不会累积。本地清理一行：

```bash
docker exec <pg容器> psql -U postgres -tAq \
  -c "select 'drop database \"'||datname||'\";' from pg_database where datname like 'aw\_%'" \
  | docker exec -i <pg容器> psql -U postgres
```

**历史（止血那一版）**：看到 `[postgresql]` lane 报 40P01 / 或跨文件的数据
莫名消失，先对照本条，别去改被判红的那条业务用例。

## 工作组回合引擎 `rfc359-w4-d19c` 的 `[postgresql]` 间歇红（2026-09-11 实撞一次，未定性）

**证据**：run `34511582810`（`ae629f9a0`，该提交**只改了一个 markdown 文件**，其父提交
`ca0c200fe` 是 CI 42/42 全绿）——`Backend tests (ubuntu-latest shard 7/8)` 红一条：

```
(fail) RFC-359 W4-D19c —— 工作组回合引擎 [postgresql]
       > 成员瞬态故障重试耗尽：卡片落为 failed 并通知领队，不遗留 running 卡片
Expected: "ok"  Received: "failed"
```

**本机复跑 3 次全绿**（真 PG）。同一份代码在上一提交上跑出过 42/42。

**已排除的机制**：「`session.serializable` 重试整笔事务 ⇒ 多消耗一条脚本化 host 响应 ⇒ 剧本错位」
——`workgroupTurnsDriver.ts` 里 `runHost` 的调用点**不在任何事务内**（该文件没有任何
`serializable(` / `.transaction(` / `databaseSessionFor`），假设不成立。

**仍在候选**：驱动有好几条**整轮失败**的路径，任何一条都会让 `outcome.kind` 变成 `failed`——
`max-rounds`（`workgroupTurnsDriver.ts:1995`）、`fc-deadlock`（同文件 `:2024`）、
领队侧的失败，以及成员瞬时预算耗尽后收场方式不同。单看 `kind` 分不出是哪一条。

**已做的**：把该文件 5 处 `expect(outcome.kind).toBe('ok')` 改成带 `outcomeWhy(outcome)` 的
自述断言——`WorkgroupTurnsOutcome` 本来就带 `detail.summary` / `detail.message` / `nodeId`，
只断言 `kind` 等于把这些信息全丢掉。**下一次复发会直接说出走的是哪条失败路径**，届时再定性。

**在那之前**：看到这条红先对照本条，别去改被判红的那条业务用例；也别当成「重跑就过了」——
它只出现过一次，机制未知。

## 前端 `rfc152-batch-import-ws-path` 间歇红（2026-09-10 CI 实撞，未处置）

`53d670270` 的 Frontend 分片 3/3 红一条：
`RFC-152 — BatchImportDialog subscribes via WS_PATHS.repoImport > row.update / batch.completed
frames on the subscription still drive the table`，报
`Unable to find an element with the text: /再来一批|Import more/`。

**不是 i18n race**：匹配器两种语言都收。DOM 快照里对话框已经渲染、表格行也已经是
`data-row-status="done"` / `Cloned`（即 `batch.completed` 帧确实到了），但 footer 里只有
`Close`——「再来一批」那个按钮该出现却没出现。像是完成态到达与 footer 重渲染之间的 `act()` 时序。

同一条在 `b0ee9d8e9`（40/40 全绿）上是过的，此后触及前端的提交都不是这条链路。
**未立项**：需要该文件的 owner 按「用 `findByRole` 等待、而不是同步 `getByText`」的定式修一次。

## macOS backend 分片贴着 15 分钟预算跑（2026-09-10 实测，已加 runner 缓解）

**症状**：`7e11a2dd0` 的聚合 job「CI required」判红，但 40 个作业里 **38 个 success**，
唯一非成功的是 `Backend tests (macos-latest shard 1/4)`——状态是 **`cancelled` 而不是 `failure`**。
它跑了 **15 分 16 秒**，而 job 预算是 `timeout-minutes: 15`：**GitHub 把超时报成 cancelled**。

**这是一条容易误判的形状**：`gh run view --json jobs` 里它不在 `conclusion=="failure"` 里，
按「列出 failure」的姿势查会看到「只有聚合 job 红、没有具体作业红」，然后误以为是并发 push 的
supersede。判据：**同时看 `cancelled`**，并算一下 `completedAt - startedAt` 是不是正好卡在预算上。

**实测的余量**（三轮 exact SHA 的四个 macOS backend 分片，单位分钟）：

| run         | 1/4             | 2/4  | 3/4  | 4/4  |
| ----------- | --------------- | ---- | ---- | ---- |
| `593fe3681` | 12.4            | 12.8 | 6.0  | 11.6 |
| `0b313c0d1` | 11.7            | 7.0  | 11.5 | 13.3 |
| `7e11a2dd0` | **15.3 ⇒ 被杀** | 6.5  | 7.1  | 11.2 |

最长的一片长期在预算的 **75%~90%**，方差一大就有一个翻。分片之间也很不均（同一轮 6.0 vs 12.8）
——bun 按路径确定性分片，慢文件聚在哪一片是随机的。

**已做**：macOS backend 分片 **4 → 6**（`.github/workflows/ci.yml`）。处置方式照该文件自己立的
规矩：「**add runners** instead of extending it or changing individual test timeouts」。

**后验实测**（`4aa21f8d2`，41/41 全绿）：六片耗时 **4.5 / 6.1 / 8.3 / 9.0 / 5.4 / 6.5** 分钟
——最长的一片从预算的 **102%（被杀）降到 60%**。分片仍不均（4.5 vs 9.0，差一倍），
但已经离天花板足够远。

⚠️ **改分片数要同时改两条守卫**（2026-09-10 实撞，只改 ci.yml 推红过一次）：
`root-test-entrypoint > CI matrices cover every declared test shard and supported OS` 与
`rfc349-postgresql-hosted-evidence > every deleted regression lane still has its coverage owner`
都按 exact 矩阵钉着分片数。

**仍未处置**：套件还在长，这只是买了余量不是解决。真正的问题是**分片不均**——
按文件路径切，慢文件（起真 daemon、跑真子进程的那些）会成堆落在同一片。
候选：按历史耗时加权分片，或把已知的慢文件显式拆到不同片。**未立项。**

## Windows-only 偶发红：`code-mission-detail-ux` 的 `mission-config-upgrade` 徽标等不到（未归因）

**现象**（2026-09-12，run 34673…，`Frontend tests (windows-latest shard 1/3)`）：

```
tests/code-mission-detail-ux.test.tsx > RFC-310 PR-8 mission detail care UX >
  config upgrade badge appears only when a newer policy revision is published
TestingLibraryElementError: Unable to find an element by: [data-testid="mission-config-upgrade"]
```

失败是 `waitFor` 超时，DOM 转储显示页面其余部分**都渲染好了**，只差这一个徽标 —— 时序形状，
不是逻辑形状。

**已排除的**：

- 触发这次 CI 的提交是**纯后端**的（backend 用例 + architecture JSON + plan.md，零前端文件）；
- 同一个 job 在紧邻的前三个提交上都是 success；
- 那次 push 是从上一个绿提交的**快进**，中间没有别人的提交挤进来；
- **本机全量前端套件 832 文件 / 7001 用例全绿**（含该文件）；
- macOS / Ubuntu 的前端分片同一次 CI 都绿，只有 windows 分片红。

**没做的**：没有定位到根因。徽标依赖「更新的 policy revision 已发布」这个异步条件，
怀疑是 Windows 上某个 IDB / 定时器 / 微任务时序更慢导致 `waitFor` 预算不够，但**没有证据**，
不要据此直接去调 `waitFor` 超时——按本仓一贯做法，先确认是不是真 bug。

**给接手的人**：要复现大概率只能在 Windows 上跑（本机 VM 路径见个人 memory 的
`reference_windows_vm`）。在没归因之前**不要**把它标成 flaky 忽略掉。

## macOS 上 `rfc210-alternates` 的 `beforeAll` 卡在**第一条 git 子进程**（60s 超时，2026-09-12 首见、2026-12-15 再现；原因没有查明，诊断已加于 `7ba9bd006`，2026-12-25，条目不关）

`run 34677057520 / job 103508670375`（Backend tests, macos-latest shard 6/6）：
`packages/backend/tests/rfc210-alternates.test.ts` 的 `beforeAll` 走到
`markSetupPhase('module-init:begin')`（`elapsedMs: 6.39`）之后**再无输出**，60.002s 撞超时，
报成 `(fail) (unnamed) … a beforeEach/afterEach hook timed out`（bun 把失败的 `beforeAll`
记在一条 `(unnamed)` 用例上，见 `docs/dev-gotchas.md`）。

卡住的那一句是 `await git(sub, ['init', '-q', '-b', 'main'])`——**该 hook 里的第一条 git
子进程**。它前面的九个相位全在 6.4ms 内走完（都是 mkdir / writeFileSync / join）。

**不归因给触发它的那次提交**：该提交（`1694bcfb5`）动的是 PostgreSQL 应用装配、
`services/task.ts` 的判据抽取与一批测试迁移，与 `git init` 的调用路径没有任何交集；
同一 run 的 ubuntu 分片没有这条红。仪表盘（`markSetupPhase`）本身是先前某次为排查同类
悬挂加的，说明这不是第一次。

**待办**：下次再现时记下 job id 与相位，攒够两三次再判是 runner 争用还是 git 首次调用
（全局配置解析 / 目录扫描）的固有慢。**不要以「重跑就过了」结案。**

**再现（2026-12-15，macOS 夜跑 run 49494185286，分片 4）**：停在同一句，日志里仍然只有相位与超时。

**诊断已加（2026-12-25，`7ba9bd006`）**：这个文件里任何一条 git 命令满十秒没结束，就打印一段 `[stuck child]`：
命令、已有输出、它和它的子进程停在哪里（macOS 用 `sample`，Linux 读 `/proc`）、目录里有什么。命令照旧等，用例照旧在 60 秒处变红。
合到主干之前，用一个故意不结束的 `git init` 在 macOS 与 Linux 上核对过报告打印得出。打印报告要停住测试进程几秒（macOS 上量到 1.3～4.2 秒）。

**再现时这样读**：先看报告里是 `is still running` 还是 `has ended`。前者是 git 自己没有结束，看它停在哪个调用上、目录里有没有留下 `.lock`；
后者是 git 已退出，缺的是输出的结尾或通知它退出的事件，该查的是用例等它的写法。

## PostgreSQL 备份路径今天零覆盖（2026-09-12，RFC-359 查证）

`POST /api/backup` 在两个 provider 上是两套实现：SQLite 走 `services/backup` 的
VACUUM INTO + tar；PostgreSQL 走 `postgresqlAdminBackupCoordinator` /
`createPostgresqlProviderBackup`（逻辑导出 + 契约校验）。**只有 SQLite 那半有用例**
（`packages/backend/tests/backup.test.ts`）。

不能靠把那个用例迁上共用双引擎作用域来补：`createPostgresqlProviderBackup` 要求
**已核验的在用 PostgreSQL generation**——generation 指针 + 完成态迁移操作
（`accepting-writes` / `finalized`，`logicalBackupDigest` 与 `legacyArchiveDigest` 俱在），
否则抛 `postgresql-backup-generation`。而共用 HTTP 夹具刻意不提供 daemon 迁移准入
（`tests/helpers/providerHttpApplication.ts` 的四个 admission 钩子都是 `unexpectedAdmission`）。

**待办**：立一个能造出「在用 PG generation」的夹具，再给 PG 备份补正向 + 失败路径覆盖。
在那之前，PG 备份的任何改动都没有网。

## RFC-359 W8-T28 的 `waitForReads` 静默超时掩着六条「假编排」（2026-09-12 发现，未决）

`packages/backend/tests/rfc359-w8-t28-lost-update.test.ts` 的 `waitForReads` 等不到目标读数就
**静默 return**。把它改成抛错之后，**L1 / L2 / L4 六条（两个引擎各三条）当场转红**——说明那几条
用例并没有真的等到它们声称的并发交错，一直靠静默超时往下走、断言碰巧成立。

**待办**：逐条查清「该等的那个读是什么、为什么等不到」（可能是 `readsMatching` 的 SQL 形态在某个
引擎上对不上，也可能是编排本身就写错了），修好之后把 `waitForReads` 改成等不到就抛。

**注意**：在查清之前**不要**顺手把它改成抛错——会一次推红六条。函数体里已写了同样的警告。
发现经过见 `design/RFC-359-database-provider-unification/plan.md` §5bk。

## e2e flake：`workflow-matrix.spec.ts:1157` 拒审后任务变 `failed`（2026-09-12 首次观察，未决）

**症状**：`mixed wrappers + humans: clarified decision survives review rejection before fanout and
final approval` 在 `Playwright e2e (ubuntu-latest shard 3/3)` 红：

```
> 1191 |   expect(afterReject.status).toBe('awaiting_review')
Expected: "awaiting_review"
Received: "failed"
```

也就是**拒审之后 `mixed_writer` 的重跑失败了**，没有产出第二轮评审。同 run 内自动重试一次
（retry #1）**同样红**，所以不是一次性抖动。

**排除了提交者**：观察到它的那一提（`4a53d0b46`）**一行 `src/` 都没动**
（只有 4 个后端测试文件 + `architecture/*.json` + 三份文档），而 e2e 跑的产品源码与上一提
`e48b1d71a` 逐字相同，后者的 e2e 是绿的。所以这不是那一提引入的。

**2026-09-12 续：已第二次出现**（`6a672fe06`，同一个 job `Playwright e2e (ubuntu-latest shard 3/3)`）。
两次都在与它无关的提交上（一次零 `src/`、一次只改测试预算+文档），所以**不是一次性抖动，是稳定复发**
——优先级应当提高。

**待办**：本机复现（要起 stub runtime + 真 daemon），看那次重跑的
`node_runs.last_error` / `node_run_events` 究竟是什么——是 stub runtime 在这条路径上偶发退出，
还是「拒审 → 重跑」本身有竞态。定位之前**不要**用「重跑就过了」结案（本仓明令）。

**不要混淆**：`docs/dev-gotchas.md:3213` 记过 `workflow-matrix` 的另外两条
（「耗尽重试预算」「超时套用到每次重试」）是已知 CI-only 时序放大，那两条与本条不是同一个用例。

## 并发点燃意图回合在 PostgreSQL 上会撞死锁（2026-09-12 观察，未决）

迁 `rfc234-intent-routes` 到双引擎时，`[postgresql]` 侧偶发看到 dispatcher 日志：

```
WARN [intentDispatcher] intent-turn-fire-failed sessionId=… err="deadlock detected"
WARN [intentDispatcher] intent-turn-fire-failed sessionId=… err="session vanished"
```

出现在「连续 POST 三次 `/api/intent-sessions`、每次顺带点燃一次回合」的场景。
给那条用例补了数据集静止屏障之后不再出现（用例本身的判据与它无关）。

**待办**：单独查一次「并发点燃多个意图回合时，PG 上两笔事务的加锁顺序是什么」。
dispatcher 目前的处置是 warn + 把该回合记失败（自己的重试域），所以不影响用例判据；
但生产上多个用户同时开会话是常态，值得确认这是可接受的降级还是需要调整加锁顺序。
SQLite 单写者天然不会暴露这条路径——这正是「合一之后才看得见」的那类。

发现经过见 `design/RFC-359-database-provider-unification/plan.md` §5bo。

## 全仓扫一次「fire-and-forget 少一层网」（2026-09-12 提出，未做）

RFC-359 这一轮 4 条 PG 缺陷里**有两条是同一个形状**：一个 `void someAsync(...)` 的调用点，
被调用方在 PostgreSQL 上因为连接池关闭 / 真往返而抛，异常无人接，变成进程级 unhandled rejection。

- `workgroupTaskRoomCommands` 的 2.5s 补偿（`void continueIfStillParked(...)`，已修）；
- `dispatchIntentTurn` 的 13 个调用点（已在被调用方内部加外层 catch，见 plan §5br）。

**为什么值得单独扫**：这种红**看起来像绿的**——bun 记成 `1 error`，
计数行照样 `N pass / 0 fail`，只把退出码变成 1；CI 上要具体分片红了才发现。

**待办**：写一条守卫或一次性扫查，找出 `src/` 里所有「`void <expr>(...)` 且该表达式返回 Promise、
且没有 `.catch(`」的位置，逐个判断该由调用点兜还是由被调用方自己保证不 reject。
**倾向后者**（plan §5br 的规律）：所有调用点都 fire-and-forget 的函数，保证不 reject 是它自己的责任。
注意判据要能识别「被调用方内部已有外层 catch」的情况，否则会把已修好的也报出来。

## `rfc189-wg-round` 的 `[postgresql]` 侧偶发红，**且日志看不到真因**（2026-09-12 首次观察，未决）

**症状**：`Backend tests (ubuntu-latest shard 4/8)` 红在
`RFC-189 workgroup round providers [postgresql] > fc 免疫`：

```
ERROR [rfc189-test] workgroup turn threw taskId=… item=initial:m-coder
      error="Failed query: insert into \"agent_workflow\".\"node_runs\" (…)"
…
> 487 | expect(members.length).toBeGreaterThanOrEqual(2)
Expected: >= 2      Received: 1
```

也就是**并发派单的两个成员行只落了一行**，另一行的 insert 抛了。同文件另外三条
`[postgresql]` 用例同轮全过，所以不是系统性的类型/DDL 问题。

**排除了提交者**：观察到它的那一提（`6c033e5ef`）**只改了两个 markdown 文件**
（`STATE.md` + `plan.md`），上一提 `91503480f` 全绿；近 12 次 run 里这是第一次出现。

**本机复现不了**：11 次连跑全绿（`bun test tests/rfc189-wg-round.test.ts`）。
CI 上是整条分片一起跑，有真实负载与连接池压力。

### 真正卡住排查的是「日志看不到真因」

`workgroupTurnsDriver.ts` 的 catch 只记 `error.message`
（`src/modules/resource-catalog/application/workgroups/workgroupTurnsDriver.ts` 附近）。
drizzle 把 PG 错误包成 `Failed query: <整条 SQL> params: …`，**真正的 PG 原因不在 message 里**
——Bun.SQL 把 SQLSTATE 放在 **`errno`**，`code` 恒为 `ERR_POSTGRES_SERVER_ERROR`
（本仓已知，见 `src/platform/persistence/capabilities.ts:392` 的 `postgresqlSqlState`，
它沿 cause 链取）。于是 CI 日志里只剩一条几百字符的 SQL，看不出是唯一键冲突、死锁还是序列化失败。

**待办（按顺序）**：

1. **先让它可诊断**：给那条 catch 的日志补上沿 cause 链取到的 `code` / `errno` / `detail`。
   注意 `postgresqlSqlState` 目前是**私有**的，直接导出会给 resource-catalog → platform/persistence
   添一条跨上下文边（会顶高 `rfc294-cross-context-observed-imports` 账本）——
   要么在 driver 内联一小段 cause 遍历，要么把它提到一个双方都已依赖的位置。
2. 拿到 SQLSTATE 之后再判：`23505`（唯一键）多半是并发派单的 id/shard_key 撞了；
   `40P01`（死锁）/`40001`（序列化）则属于 PG 并发语义，与 `docs/audit-backlog.md` 上面那条
   「并发点燃意图回合撞死锁」可能同源。

**不要用「重跑就过了」结案**（本仓明令）。在 1. 做完之前，再次遇到也只能记录、不能归因。

## Windows e2e `rfc294-human-gate-restart` 偶发：daemon 重启起不来（2026-09-12 首次观察，未决）；重启后不续跑的另一种形态已于 2026-10-29 查清修复

**症状**：`Playwright e2e (windows-latest shard 2/4)` 红：

```
Error: review gate did not reappear for 01M2BK85…; last=undefined; lastReadError=none;
       daemon={"pid":2384,"exitCode":null,…}
Error: e2e/harness: daemon closed with code 1 signal null before printing ready line
```

也就是**守护进程重启那一步没起来**，评审闸门自然没重现。只在 **windows** 分片上见过。

**排除了提交者**：观察到它的那一提（`2d330ace7`）**零 `src/` 改动**（只有后端测试 + 账本 +
文档），e2e 跑的产品源码与前两提逐字相同，而 `91503480f` 是 42/42 全绿（含 Windows e2e 分片）。

### ⚠️ 别和 `docs/dev-gotchas.md:3481` 那条搞混——**同一句报错、不同成因**

那条记的是「共享工作树有他人半途态 ⇒ `build:binary:e2e` 出来的二进制 daemon 起不来」，
判据是**视觉场景齐红**。**本条不是**：

- CI 是**干净 checkout**，本地脏树影响不到它；
- 那一提前后几提都是同一个人的、且都按路径精确提交，主干上没有半途态；
- 只红**一条**用例、只在 **windows** 上，不是齐红。

所以看到这句报错时先分流：**齐红 + 本地共享树** ⇒ 3481 那条；
**单条 + 只在某个 OS 分片** ⇒ 本条，属于平台相关的重启时序。

**待办**：拿 Windows 上那次 daemon 的 stderr（目前 `stderrTail` 是空的——这本身就是线索：
进程以 code 1 退出却没往 stderr 写东西，说明可能死在很早的启动阶段或被平台机制杀掉）。
先让 harness 在这条路径上把子进程的完整输出落盘，再谈归因。本机有 Windows ARM64 验收 VM 可用。

### 2026-10-29：另一种形态「daemon 起来了，却不续跑」——已查清并修复

- **现象**：CI 运行 40950592110（`0244e0e24`）的 Windows e2e 2/4，`clarify and review continuations recover when SIGKILL
  lands after commit but before wake` 两次尝试都报同一句 `review gate did not reappear … last=undefined`，但这次 daemon B
  **已就绪**（`exitCode: null`），就绪后 30 秒的 stdout 只有一行不变量扫描，没有任何调度。与上面 09-12 的「起不来」不是一回事。
- **根因在 e2e 崩溃屏障**（`packages/backend/src/modules/collaboration/infrastructure/humanGateDecisionE2eBarrier.ts`，RFC-456 前在 `services/`）：它写完标记后只是让这一个请求等一个永不
  兑现的 promise，进程的事件循环照常转。daemon 自己的人工门续跑 worker 每 1 秒对账一次，会认领刚提交的续跑并起下一个节点（设计代理）；
  SIGKILL 若晚于这一步才落下（Windows 上杀进程慢），场景就成了「节点运行中崩溃」。产品对此的处理是对的：daemon B 把任务标为
  `interrupted`（「daemon restarted while this task was running; please resume」），不会自动续跑，于是评审门不会出现。
- **复现**：本机把 SIGKILL 推迟 1.8 秒，5 次全挂，任务状态正是 `interrupted`；推迟 2.5 秒时，若代理先跑完则通过，所以 CI 上是偶发。
- **修复**：屏障写完标记后用 `Atomics.wait` 冻结整个线程，等 harness 来杀，进程里不再执行任何代码，真实对应「提交之后、唤醒之前崩溃」。
  三处调用点（澄清、评审、反问）共用这一个函数。`rfc359-human-gate-barrier-publication` 新增子进程用例：屏障之后定时器必须停住，
  旧实现下计数从 17 涨到 86 而失败。修复后推迟 1.8 秒的同一用例 5 次全过。用例失败时的报错改为带上任务的 `status` 与 `errorMessage`。
- 上面 09-12 那种「daemon 重启起不来」仍未归因，待办不变。

## 主干抖动率：最近 16 次 run 里 **6 次红，其中 3 次与提交者无关**（2026-09-12 统计）

把 2026-09-12 这一天的 CI 结果逐条归因（下面每条都单独查过日志、比对过提交内容）：

| commit      | 红在哪                         | 归因                                                                                            |
| ----------- | ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `98545e3f8` | Backend macos 3/6 + ubuntu 1/8 | **真缺陷**（W29 摘要没同步）+ 一次抖动                                                          |
| `e48b1d71a` | Backend ubuntu 1/8             | **真抖动**（W8-T28 L6 固定等待，已修成信号量谓词）                                              |
| `4a53d0b46` | Playwright e2e ubuntu 3/3      | 抖动（`workflow-matrix:1157`，**该提零 `src/` 改动**）                                          |
| `c8c944bed` | Backend ubuntu 6/8             | **真缺陷**（`dispatchIntentTurn` fire-and-forget 无网，已修）                                   |
| `6c033e5ef` | Backend ubuntu 4/8             | 抖动（`rfc189-wg-round` PG，**该提只改了两个 markdown**）                                       |
| `2d330ace7` | Playwright e2e windows 2/4     | 抖动（`rfc294-human-gate-restart`，**该提零 `src/` 改动**）                                     |
| `07882bb32` | Backend macos 1/6              | **已修**：`test-suite-policy` 的全语料 AST 扫撞 bun 固定 5s 默认（**该提只改了一个 markdown**） |

**（2026-09-12 续）第 7 红 `07882bb32` 已经查清并修掉**——不是抖动、是**判据自己的预算写错了**：
全语料 AST 扫（784 个文件）吃 bun 的固定 5000ms 默认，本机 0.81s、macOS 分片 5061ms 撞线。
已给它和同文件另外四条同形守卫显式预算（`60_000`），判据落进 `docs/dev-gotchas.md`。
**这条的意义**：7 红里有 **4 条其实是可修的真问题**，只有 3 条是尚未归因的抖动——
「看起来像随机抖动」的红里，相当一部分是能查清的。

**6 红里 3 条是真问题（都已修），另 3 条与提交内容无关**，且分属**三个不同的**不稳定面：
PG 并发派单、ubuntu e2e 工作流矩阵、windows e2e 守护进程重启。

### 为什么这条要单独记：它在侵蚀本仓的 CI 纪律

`CLAUDE.md` 的规矩是「推完立刻按自己的确切 sha 查 CI，**盯到绿为止**；红了立刻修，
修不完就 revert 自己那笔」。这条规矩的前提是**红=自己的锅**。
当 ~1/4 的推送因为与自己无关的原因变红时：

- 「盯到绿」变成「盯到某次重跑碰巧绿」——而本仓**明令禁止**拿重跑当通过依据；
- 真红被淹没在假红里，下一个人学会的是**忽略红**，那比红本身危险得多
  （本轮已经有一次差点这样：`c8c944bed` 那条**真缺陷**的报错形态是
  `# Unhandled error between tests`，计数行还是 `N pass / 0 fail`，**看起来像绿的**）。

**建议**（未做，需要用户定优先级）：把上面三条抖动各自开一刀查清（三条都已在本文件单独立条、
各自写明「先让它可诊断」的第一步），而不是继续按「重跑一次看看」处理。

## PostgreSQL 侧缺一个「持久化内部的故障注入点」（RFC-359 W5 迁移时照出，2026-09-13）

**现象**：`runner.test.ts` / `runtime-claude-capture.test.ts` / `runtime-claude-e2e.test.ts` 里
7 条「写失败会怎样」的判据靠一个包住 `db.insert` 的 Proxy 注入故障。统一事务原语
（`databaseSessionFor(db).transaction`）在 SQLite 上把**事务句柄就是 db 对象本身**，于是持久化
里的 `tx.insert(...)` 会穿过这个 Proxy；PostgreSQL 上 `tx` 是另一个对象，注入点**一次都不触发**
（计数器恒为 0）。这 7 条已按 `harness.capabilities.provider !== 'sqlite'` 登记为单引擎判据，
同文件其余判据两引擎都跑。

**影响面**：PostgreSQL 上这几类行为目前零覆盖——写冲突重试（`nodeRunEvents` 批量插入、
session-lease 认领整笔事务重试）、流式持久化失败时的根因保真、声明输出的原子落盘与失败原因保留。
**生产代码本身不缺能力**：`platform/persistence/capabilities.ts` 两个引擎各有分类器
（SQLite 认 `SQLITE_BUSY*`，PostgreSQL 认 40001 序列化失败与 55P03 `lock_not_available`），
缺的是**测试驱动得到这些分支**的手段。

**正解（已有先例，未动手）**：把注入点做进持久化实现本身，而不是从外面包 db 代理——
`services/task.ts::cancelTask` 的 `beforeStatusCas` 就是这个形状（「生产从不传；只有锁某条回归
判据传」），它的注释里已经写明「旧的代理注入器在新事务原语下一次都不触发，用例照样绿但一个并发
场景都没验」。需要在 `modules/task-execution/infrastructure/nodeExecutionPersistence.ts` 与
`runtimeSessionCapturePersistence.ts` 的写点上加同形注入点，再把这 7 条判据的注入改走它，
两个引擎就能跑同一条判据。

**为什么没在本批做**：这要动生产代码的接口（新增测试注入形参），属于设计面改动，
不该夹在一次机械迁移里；先登记，等单独一刀。

## `e2e-webkit-nightly` 已连红 8 天以上（2026-09-13 发现，**非本轮改动引入**）

**证据**：workflow `280919052` 最近 8 次 run 全红，最早一次是 `eb64bfe8`（2026-09-06），
一路到 `7c3781dc`（2026-09-12）、`b7a7fff9`（2026-09-13）——**全部早于或无关于 RFC-359 W5 这批
测试迁移**。失败集中在 `Playwright webkit (shard 2/4)` 与 `(shard 3/4)`，两类：

1. `e2e/rfc310-zero-config-onboarding.spec.ts:393` —
   `dragged Pipeline gates handle never reached exact slot zero`。看形状是 WebKit 上的拖拽
   交互问题（重试也没过）。
2. `e2e/rfc319-agent-delete-and-refs.spec.ts:828`（`@nightly`）—
   `body.details?.visible?.map(v => v.name)` 期望等于 `[workflow.name]`，实际不符；
   用例自带的失败说明是「拒绝信息不说是哪个工作流拦住的 ⇒ 用户知道『有引用』却不知道去哪里改，
   这道闸就成了死胡同」。**这是一条功能判据**——删除被引用的代理时，409 要点名是哪个工作流拦住的。
   122ms 就失败，说明挂在 API 响应体形状上，不是 UI 超时。

**为什么一直没人发现**：②带 `@nightly` 标签，**push 门禁不跑**；而整个 nightly 已经长期是红的，
于是一条真的功能回归混在里面没人看得见——「长期红的流水线 = 没有流水线」。

**没有在本轮修**：与 RFC-359 无关，塞进一次测试迁移的提交里属于范围蔓延。单独立项，
两条要分开查（① 像 WebKit 拖拽的环境问题，② 像真的产品/契约漂移）。

## 两个组合根在 `/api/tasks` 上的**可观察行为分叉**（RFC-359 AC-6 迁 `tasks.test.ts` 时照出，2026-09-14）

`tasks.test.ts` 迁到双引擎后 58 条判据里有 5 条两侧结果不同。它们都落在
`TaskRouteOperations` 这一对上——本 RFC 已判它「不该合」，但**「不该合」说的是实现不共享，
不等于行为可以分叉**。同一个 HTTP 请求给出不同状态码，就是用户可见的差异。

### ① `POST /api/tasks/:id/nodes/:nodeRunId/retry`，任务行的 `worktreePath` 为空

- **SQLite 根**：直接重试，`200` + 任务转 `pending`。
- **PostgreSQL 根**：走 `assertWorktreePresentForResume`
  （`modules/task-execution/application/worktreeResumePreflight.ts`），
  空路径 + 无墓碑 + 无 `__repo_prep__` 行 ⇒ `410 task-worktree-missing`
  （文案还写成 "likely reclaimed by worktree GC"）。

值得注意的是**那个文件自己的注释就说这条归因是错的**：空路径既可能是「被 GC 回收」，
也可能是「从来没建出来（物化失败 / 准备没跑完）」，后者该给 409 + 「重试准备仓库」，
不该说成被回收。也就是说两侧都不完全对——SQLite 太宽（没做存在性前置检查），
PostgreSQL 的错误归因在这一支上可能落错分支。**要定的是一个统一语义**，不是挑一边。
影响 4 条判据（retry 的 flips-to-pending / 保留 clarifyIteration / cascade 下游继承 / 历史行重试）。

### ② `POST /api/tasks`，`source` 不是 git 仓

- **SQLite 根**：`201`——接口先成功、任务行留下，仓库准备在后台失败后把它转 `failed`。
  这正是 RFC-287 G7 刻意设计并锁住的形态（前端靠 `__repo_prep__` 行分出「准备中/准备失败」第四态）。
- **PostgreSQL 根**：`400`，请求当场被拒、**根本不留任务行**。

于是 PostgreSQL 部署上，RFC-287 G7 的那条用户路径（在任务详情页看到准备失败原因、点「重试准备」）
**到不了**——没有任务行就没有详情页。这一条不是「哪个更严格」的口味问题，是 G7 的能力在 PG 上缺失。

### 现状与处置

### ✅ ① 已收口（RFC-359 AC-1 第 9 刀，2026-09-18）

`retry` 的两份实现合一之后，这条分叉**从根上消失了**：留下的那份（`retryNodeProjection`）
把复活整段交给注入的 `resumeTaskAs`，两个引擎因此都走 resume 的准入，对同一个请求给同一个答案。

**统一到哪一侧**：410 那一侧。一个既没有工作树、也没有墓碑、也没有待跑 `__repo_prep__` 行的任务，
重试出来的那一步没有任何地方可跑；resume 早就对同一个任务这么答了，retry 没有理由更宽。
（上面提到的**错误归因**问题——空路径可能是「从未建出」而不是「被 GC 回收」——是
`worktreeResumePreflight.ts` 自己的文案问题，与本条分叉无关，仍然留着，见该文件头注。）

那 4 条判据（flips-to-pending / 保留 clarifyIteration / cascade 下游继承 / 历史行重试）
已**去掉单引擎早返回、改在两个引擎上各跑一遍**。它们的本意是铸行的形状，与工作树无关，
所以夹具改成给任务一棵**真的**工作树（顺带把编出来的 `preSnapshot: 'snap-abcdef'` 换成夹具仓
真实的 HEAD——那条 RFC-098 WP-9 的基线存在性门此前因为空工作树从没被这几条走到过）。

### ⏳ ② 仍未定（`POST /api/tasks` 的 201 vs 400）

第 ② 条判据仍按 `scope.harness.capabilities.provider !== 'sqlite'` 登记为单引擎，用例注释里写明了
两侧各自的返回与原因，**不掩盖**。要收口得先定语义（决定 G7 的「先接受、后台失败」形态是否在
PG 上也要成立），属于产品行为决策，不夹在测试迁移里做。

## `rfc223-pr1-impl-gate` 在**并行压力下**贴近单条用例 5s 预算（2026-09-13，判为时序、非逻辑缺陷）

**现象**：`source-guard-sweep` 的一次运行里，
`RFC-223 PR-1 P1-2 … [postgresql] > a public agent member is stored by resolved id`
以 `this test timed out after 5000ms` 挂掉（实测 5365ms），随后打出
`Failed query: rollback`。

**判据（不是「重跑就过了」）**：

- **没有任何断言失败**，挂的是 bun 默认的单条用例 5s 超时；`rollback` 报错是用例被超时拆掉时
  事务善后失败的**后果**，不是原因。
- 单文件跑：33 条用例 14.1s（均值 ~430ms），连跑两次均 33 pass / 0 fail。
- 它在 RFC-359 W5 的 104 文件作用域回归里也是绿的（2160 pass / 0 fail）。
- sweep 一批并行跑 ~20 个文件，而 harness **每个文件建一个 PostgreSQL 库**，峰值竞争远高于单跑。

**结论**：真 PostgreSQL + 高并行下的时序余量问题，不是逻辑缺陷。**但余量确实薄**——
同一条用例单跑 ~430ms、压力下 5365ms，相差一个数量级。

**背景**：sweep 从第 22 次起才带 `AW_TEST_POSTGRESQL_URL` 双引擎跑（此前因缺库整批失败），
负载约翻倍，这是第一条越过预算的用例。

**没有动手**：不改单条用例超时、也不加 skip——`.github/workflows/ci.yml` 立的规矩是
「加 runner，不动预算、不改单条用例的超时」。若后续复现，正解是继续拆分并行度
（sweep 的批大小），而不是放宽这条用例。

## token 调用审计在 PostgreSQL 上是**最终一致**、在 SQLite 上是即时的（2026-09-13，CI 实撞）

**写点**：`/api/*` 的中间件 `modules/identity-access/inbound/http/tokenCallRecord.ts`（RFC-734 前在 `src/server.ts`）

```ts
void deps.tokenCallAudit.record({ actor, channel: 'rest', method, path, statusCode, … })
```

`void` 是**刻意**的——RFC-247 F13/F14 的判据就叫「auditing never breaks the call」，
审计失败不能拖垮业务调用，也不该给每个请求加一次写延迟。

**两个引擎的保证因此不同**：

- **SQLite**：`insertAudit` 同步执行，中间件返回时行已经落库。客户端下一条请求必然读得到。
- **PostgreSQL**：它是一次**真异步**插入，且没有任何人 await 它。客户端紧接着读
  `/api/auth/pats/audit` 会读到**空列表**——审计行随后才到。

**证据**：CI run `34763930487` 的 `ubuntu shard 3/12`，
`RFC-247 D8 … the owner reads their own through /api/auth/pats/audit [postgresql]` 以
`Expected: > 0, Received: 0` 失败；同一文件单跑 46 pass / 0 fail。
它不是新回归，是**一直存在、靠时序侥幸绿着**的竞态——重新分片改变了同片文件组合与时序，把它撞出来了。

**用户可见后果**：PostgreSQL 部署上，「刚发出的那次 token 调用」在审计页上可能还看不到，
滞后没有上界（没人 await、没有重试计数、失败只 `log.warn`）。SQLite 上则是即时的。
对一个**审计轨迹**来说，「你上一次调用可能还没出现」与「一定出现」是两种不同的产品承诺。

**处置**：用例改成按「最终一致」语义**有界等待**（5s 内轮询），并在注释里写明这是生产侧差异、
不是用例写错。**生产代码没动**——要不要在 PG 上 await（给每个 token 请求加一次写往返）、
或者改成带确认的后台队列，是**产品决策**：它在延迟、可靠性与「审计永不拖垮业务调用」之间取舍。

## RFC-359 —— `void <promise>` 未接 rejection 的 47 处（2026-09-13 开）

**形态**：`void somePromise()` 且链上既无 `.catch(...)` 也无双参 `.then(ok, err)`。
bun:sqlite 的读写是同步的，这类 fire-and-forget 在 SQLite 上往往交出去时就已 settle，看不出问题；
PostgreSQL 上同一条是真异步查询，库一关（服务停掉 / 测试拆台 / daemon 收尾）它就以
`Connection closed` 拒绝，成为**无人处理的 rejection**——bun test 记成
`# Unhandled error between tests`，**全部用例 0 fail 而进程退 1**（实撞：CI run 34768029441，
ubuntu 分片 2/12，`services/mcpRuntimeTest.ts` 的 `scheduleIdleTimer`，已在同批修复并带回归用例）。

**已核安全的**：`auth/application/tokenCallAudit.ts` 的 `record`（`insertAudit` 在 try 里；
`writeDeleteSnapshot` 自身整体 try/catch，连兜底的 `markSnapshotFailed` 也包了）。

**未核的 45 处**分布（`packages/backend/src`，AST 扫描：`void` 语句 + 链上无 rejection handler）：
`platform/background/maintenanceWorkerRuntime.ts`(3)、`platform/background/maintenanceService.ts`(1)、
`platform/events/committed/workerDefinitions.ts`(1)、`mcp/server.ts`(1)、`cli/start.ts`(6)、
`bootstrap/daemonApplication.ts`（原 PostgreSQL 应用的 3 处，RFC-391 已合一）、`modules/digital-employee/application/osWorker.ts`(1)、
`modules/intent/inbound/intentSessionRoutes.ts`(10)、`modules/intent/application/dispatcher.ts`(3)、
`modules/event-center/application/eventCenterWorker.ts`(1)、`server.ts`(4)、`routes/webhooks.ts`(1)、
`services/scheduledTaskScheduler.ts`(1)、`platform/execution/local/controlListener.ts`（1，RFC-456 前在 `services/`）、
`services/pluginGenerationGc.ts`(1)、`services/repoBatchImport.ts`(2)、
`services/execution/managedProcess.ts`(4)、`services/reviewMutationCoordinator.ts`(1)、
`services/structuralDiff/service.ts`(2)。

**已立守卫**（同批）：`packages/backend/tests/architecture/rfc359-w5-unattended-void-promise.test.ts`
——按 TypeChecker 扫整棵 `src`，逐文件计数钉住这 19 个文件 / 47 处，新增当场红。
**判据只看调用点**：`.catch(…)` 或双参 `.then(ok, err)` 才算接住，`.finally(…)` 不算。
不按「被调函数有没有 try/catch」自动免责——那在本仓不可靠：`processQueue` 的 try 前面有二十多行
前置赋值，而 `dispatchIntentTurn` 的 catch/finally 自己也在写库、池一关兜底块自己就抛。

**已逐条核实为安全的三族**（被调函数自己兜住了，账本里留着只是因为调用点没写 `.catch`）：
`modules/intent/**` 的 13 条（都落到 `dispatchIntentTurn`，其头注释记着 2026-09-12 同类事故）、
`platform/background/maintenanceWorkerRuntime.ts` 的 `processQueue`、`tokenCallAudit.record`。

**剩下的活**：其余 ~30 处逐条核实并在调用点补 `.catch`（内部已 try/catch 的补一条永不触发的也无害，
反而把「这里为什么安全」搬进代码），账本随之降到 0。

## 操作目录的「声明」是进程全局的，「挂载」是单个 app 的——两个 provider 根一起进同一个进程就炸（2026-09-14 实测，未修）

**复现（两个文件，缺一不可，顺序无关）：**

```
cd packages/backend
AW_TEST_PROVIDERS=sqlite bun test tests/rfc305-architecture-lock.test.ts tests/rfc311-repos-page.test.ts
# error: system-operations.get-database-runtime.v1: declared operation has no mounted binding
```

两个文件**各自单跑都绿**。换成别的建 app 的测试（`rfc311-task-page-fastpath` /
`rfc310-pr9-cutover` / `rfc257-webhook-ingress`）都不复现——只有这一对。

**机制**：`platform/operations/catalog.ts:719` 遍历 `snapshot.declarations`，要求每条声明都有
挂载的路由。而声明集是**进程全局**、靠模块 import 副作用累积的；挂载集属于**某一个 app**。
`rfc311-repos-page` 经 `tests/helpers/providerHttpApplication.ts` 的
`createProviderHttpApplication` 当时把 **PostgreSQL 组合根**也加载进同一个进程，于是
`system-operations.get-database-runtime.v1`（`modules/system-operations/public/operations.ts:291`，
数据库迁移那族，只在 PG 侧组合）进了全局声明集；随后 `rfc305-architecture-lock` 里的
旧 `createApp(...)`（SQLite 侧）挂的路由里没有它，闭合检查就抛。RFC-392 已删除这个分叉：两种绑定经同一应用图和中立 HTTP owner，直接用例也进入统一 helper；多文件复验仍使用 `bun test --isolate`。

**为什么 CI 一直没红**：后端测试是分片跑的，这两个文件落在不同分片里。这不是「不会发生」，
是「还没撞上」——分片一变就会红，而且红的原因与改动者本次工作毫无关系（同
§「本地门禁看到的是别人写入的中间态」那条的归因困境）。

**不是本次改动引入的**：`rfc311-repos-page` 在 `a6f9e9e89` 里的改动只是去掉六处
`.run()`（且原本都已 `await`）与扩写注释，见 `git diff f03eee666 a6f9e9e89 --
packages/backend/tests/rfc311-repos-page.test.ts`。

**两条候选处置，选哪条带设计分量，需要单独裁决：**

1. **声明集按 app 限定**——闭合检查只看「这个 app 应当声明的那些」，而不是「进程里恰好被
   import 过的那些」。治本，但要给声明集引入作用域概念。
2. **把 `get-database-runtime` 在两个 provider 上都挂上**——它读的是「当前库的 provider 与
   generation」，SQLite 侧同样答得出来。顺带对齐 RFC-359 AC-2「boot 序列只有一份，两个
   provider 走同一条」：**同一条操作在一个 provider 上有、另一个上没有，本身就是分叉**。

倾向 ②（它同时销掉一条 provider 分叉），但先记在这里，不在别人的 RFC 里顺手改。

## ~~覆盖 PG 侧 `provider.telemetry` 会泄一条连接~~ —— **该结论是错的，已撤回（2026-09-14 当天证伪）**

上一版在这里断言「覆盖 `provider.telemetry` 会让 PostgreSQL 泄一条连接」，并附了一张三步隔离表。
**那个结论是错的**，撤回。真相是：当时 `aw-rfc359-pg` 容器因**磁盘写满**正在崩溃重启，
`(unnamed) ERR_POSTGRES_CONNECTION_CLOSED` 是服务器没了，与被测代码无关。
在恢复后的服务器上把**一模一样**的改动再跑一遍：4 格全绿、零 `(unnamed)`，两个引擎都跑。

保留这一条不是为了记那个错误结论，是为了记**两件有用的事**：

**① 这个症状长得像测试缺陷，其实是环境死了。** 判别方法是**单跑 PG 道**：

```
AW_TEST_PROVIDERS=postgresql bun test tests/<file>
```

得到 `0 pass / 1 fail` ⇒ **一个用例体都没跑**，那只可能是 `beforeAll` 失败，也就是环境问题；
bun 把失败的 `beforeAll` 记成 `(unnamed)`（`tests/helpers/eachProvider.ts:1263-1267` 自己写着）。
若真是「某个用例漏了 await、promise 在池关掉后才 reject」，前面的用例会**正常跑过**，
计数不会是 0。双引擎那一格 `9 pass / 1 fail` 也要这么拆：9 格全是 SQLite 的，PG 道颗粒无收。

另一条佐证成本极低：**换一个已知绿的文件跑一遍**。同样的 `(unnamed)` 在一个刚验过绿的文件上
复现，就说明不是那个文件的问题。

**② 我自己踩的方法论坑**：我做了一次「三步隔离、每步只改一个变量」，得出了上面那个错误结论。
隔离法的前提是**混杂因素恒定**，而当时的混杂因素（服务器正在反复崩溃重启）是**非平稳**的，
于是不同变体之间的差异全是噪声，被我读成了因果。
**定式：动手隔离之前先确认环境健康，隔离之后再把基线复测一遍**——两头都对得上，中间的差异才是真的。

**仍然成立的那半个事实**（与上面的错误结论无关，是读源码得到的）：
`bootstrap/daemonApplication.ts` 的 `composeProviderAppComposition` 调用（RFC-391 从原 PostgreSQL 应用迁入）把路由的 `databaseTelemetry` 接成
`input.provider.telemetry`，因此测试注入的 `databaseTelemetry` 必须在统一 helper 内映射到 provider 遥测。
测试作用域要让那条「注入伪造投影、断言路由原样回显」的用例在两个引擎上都跑，就得在
`tests/helpers/providerHttpApplication.ts` 的 provider 绑定上传
`telemetry: input.databaseTelemetry ?? binding.runtime.telemetry`——这条**已经做了**，用例已并入双引擎块。

## 共享 Docker VM 磁盘写满会把 PG 测试全线打成随机 `(unnamed)` 失败（2026-09-14，未处置）

`docker exec aw-rfc359-pg df -h /var/lib/postgresql/data` ⇒ **118G 用了 110G，剩 1.1G**。
写满时 PG 直接 PANIC 重启：

```
ERROR:  could not extend file "base/…": No space left on device
   STATEMENT: truncate table "agent_workflow"…restart identity cascade   ← harness 的 beforeEach
PANIC:  could not write to file "pg_logical/replorigin_checkpoint.tmp": No space left on device
LOG:  checkpointer process was terminated by signal 6: Aborted
```

**不是本仓造成的**：这个容器里所有库加起来只有 46MB（harness 的 `aw_t_*` 库 17MB）。
占掉 110G 的是这台共享 VM 上的其他 Docker 内容——`docker system df` 报 34.65GB 镜像 /
41.3GB 卷 / 8.27GB 构建缓存可回收。**没有动它**：那是用户环境里别的东西，清理是用户的决定，
不该由跑测试的人顺手 prune 掉。

在腾出空间之前，任何足够大的 PG 测试都可能再把它写满、再崩一次，而症状每次都会伪装成
「某个测试文件有 teardown 竞态」。备用端点：`aw-pg-w57`，`postgres://postgres:postgres@127.0.0.1:55460/awtest`。

## PostgreSQL 的 40001 仍会逃逸到调用方：`rfc359-w4-d19c` / `rfc185-leader-fanout` 工作组回合在 CI 上间歇红（2026-09-15 实撞，2026-09-23 钉到语句级，**RFC-369 已修**）

> **已修（2026-09-23，RFC-369）**：铸造事务不再做同帧范围读（旧代作废改由读侧推导），同任务并发铸造不再互判读写依赖；回归锁 `rfc369-node-run-supersession` AC-2（PG 上两笔并发铸造各只执行一次）。内部错误的无界重来另由 RFC-369 G3 收口（`rfc369-workgroup-internal-error`）。下文 `onIsoSetupFailure` / `onUnhandledThrow` 在普通失败路径上留 pending 的既有问题**未在 RFC-369 范围内**，仍开放。若两条用例在 CI 上再撞，重开本条。

**现象**：`RFC-359 W4-D19c —— 工作组回合引擎 [postgresql] > 成员瞬态故障重试耗尽…` 在
ubuntu shard 5/12 红，**同名的 `[sqlite]` 那条同一次全绿**：

```
error: outcome.kind=failed summary=workgroup leader turn failed
       message=Failed query: insert into "agent_workflow"."node_runs" (…)
```

服务端日志在**同一秒内**（03:23:48.484 / .491 / .498，失败发生在 .689）记了十条

```
ERROR: could not serialize access due to read/write dependencies among transactions
```

即 SQLSTATE **40001**。SQLite 侧没有 SSI，这条路径天然不会红——正是 RFC-359 要消灭的
「同一件事两个引擎一个好一个不好」。

**不是某一次提交造成的**：CI 的种子是 `(GITHUB_RUN_NUMBER * 10 + shard) % 2147483647`，
**每个 run 的随机顺序都不同**，所以并发敏感的用例只在某些顺序上现形；撞见它的那一提
（`4b0126e14`）只改了另一个测试文件的超时预算与文档。本机 `--isolate` 下该文件连跑 6 次
15/15 全绿，复现不出来。

**已知的逃逸面（`postgresqlSerializationRetry.ts` 头注自己写着）**：预算 10 次 + 满抖动退避
已把常态冲突压到 0，「剩下的尖峰只出现在**维护作业与前台写重叠**的窗口……那段窗口里 6 次
预算实测仍有个位数逃逸」。这次多半就落在那条曲线上。

**～～另外记一个结构性的洞（待核实）～～ —— 已核实，**不是**本次的原因，更正如下**：

我原先怀疑「`serializable()` 在已有事务帧时整段跳过自己的重试循环」。沿调用链查完，
**这条路径是带重试的**：

```
workgroupTaskRoom.createWorkgroupTaskRoomTransactionRunner
  → runResourceCatalogTransaction(db, body)                 (resourceCatalogTransaction.ts:19)
  → databaseSessionFor(db).serializable(body)               ← 带 10 次重试 + 满抖动退避
```

而且那个怀疑**自相矛盾**：若最外层真是 `transaction()`（READ COMMITTED），内层复用帧就**不是**
SERIALIZABLE，PG 根本不会抛 40001（`could not serialize access due to read/write dependencies`
是 SSI 专有的）。所以「嵌套复用导致没重试」这个解释与观察到的错误码不相容。

**证据指向的是「重试预算被耗尽」**。算一遍就对得上：满抖动退避 10 次期望累计 **55ms**
（最坏 110ms），而这条用例失败耗时 **674.25ms**、同名 `[sqlite]` 那条 45.42ms。
`(674 − 55) / 10 ≈ 62ms/次`——PG 上跑一遍这个回合约 62ms 完全合理。也就是说
**十次全撞上了 40001**，正是 `postgresqlSerializationRetry.ts` 头注预告过的
「维护作业与前台写重叠的窗口……个位数逃逸」。

**所以处置方向变了**（原来那三条里第 1、2 条是按「缺重试」写的，已不适用）：

**对手方已查明：回合引擎的并发是它自己。** 不必再找外部写者——

· `workgroupTurnsDriver.ts` 同时驱动多个回合：`Promise.allSettled(inflight.values())`
（`:2657` / `:2661` / `:2668`）与 `Promise.race(inflight.values())`（`:2776`）。
· 每个回合各自是一笔 SERIALIZABLE 事务（`runResourceCatalogTransaction` → `serializable`）。
· 它们读写的是**同一个 task** 的 `node_runs` / `tasks` / 工作组行——天然互为读写依赖。
· 失败那条用例把这件事**推到最大**：它脚本化地让成员连失败 `DEFAULT_PROTOCOL_RETRY_BUDGET + 1`
次（`rfc359-w4-d19c-adapters.test.ts:387`），**每一次重试都要新铸一个 `node_run`**——
正是日志里失败的那条 insert。于是这条用例是全文件铸 run 最密集的一条，也就最先输。

**这就是典型的「一个好一个不好」**：同一套并发设计在 SQLite 上没事（没有 SSI，写被单写者
租约串起来），在 PostgreSQL 上会被 SSI 判成依赖环并抛 40001。

**处置要的是一次设计裁决，不是一行改动**（呈用户）：

1. **让同一 task 的回合不并发**——`inflight` 已经按 assignment / member 去重，但同 task 的
   不同回合仍会重叠。串起来最彻底，代价是吞吐与回合交错行为可能变化（**用户可见**）。
2. **缩小 SERIALIZABLE 的覆盖面**——只有真正需要可串行化的那一小段用 `serializable`，
   其余用更弱的隔离。代价是要逐段论证不变量，工作量大但不改用户可见行为。
3. **只加大重试预算**——最省事，但 `postgresqlSerializationRetry.ts` 头注已经说明预算是为
   「常态 0 冲突 + 偶发尖峰」设的；**连撞十次说明的是结构性争用**，加大预算只是把概率往后推，
   而且会把一次失败的回合拖成秒级。**不推荐**。

**2026-09-23 再撞（换了一条用例），冲突点已钉到语句级**：`rfc185-leader-fanout.test.ts:901`
「runtime stream retries are bounded even for a single-shot message turn」[postgresql] 在 ubuntu
shard 5/12 红（run `35814805097`，提交 `356bb594d` 只挪了一个与工作组无关的局部变量；同一分片前两笔
都绿；最近 12 次失败的 main CI 只有这一次命中它）。`memberCalls` 期望 4 实得 6。

- **服务端日志**：失败前 0.13 秒（03:42:54.709 → .835）连续 10 条以上 40001，DETAIL 全是
  `Canceled on identification as a pivot`，失败语句是成员铸 run 的
  `insert into node_runs`——与 09-15 那次同形。
- **冲突的两笔事务（本地 `log_statement=all` 抓到，2026-09-23）**：领队回合与成员回合**同时**铸 run，
  两笔 SERIALIZABLE 事务都执行 `nodeRunMintParticipant.ts:90-108` 的「先读同 task/node/iteration 的
  旧行（走 `idx_node_runs_task (task_id, node_id, iteration, retry_index)`）→ 再 insert」。
  PG 的谓词锁按**索引页**加，同一 task 的领队行与成员行落在同一批页上，两笔互判读写依赖、其一
  在 commit 时被中止。本地单次运行只撞 1 次（重放即过）；CI 带 coverage 更慢，窗口里连撞到把
  10 次重放用光。**这是所有「同一 task 内并发铸 node_run」的通病**，不止工作组（扇出节点同理）。
- **为什么是 6 次调用（连锁，不是源头）**：铸 run 抛错 → `workgroupTurnsDriver.ts:2742` 记
  「workgroup turn threw」、这一轮作废；下一圈把仍是 `pending` 的 run 当崩溃恢复接管
  （`:2684-2690` adoptable），`executeHostTurn` 的协议 / 瞬态两份预算都是**内存计数**，重来时
  重新给一份。于是 2 次（抛错前）+ 4 次（接管 1 + 瞬态重试 3）= 6。
- **已排除的修法**：
  - 「重试预算按账本计」挡不住源头（冲突照样把重放用光），且测试 harness
    （`tests/helpers/workgroupTurns.ts`）不回写 host run 的状态 / 失败码，账本里分不清用掉的是哪份预算。
  - 「同 task 的铸 run 先加行锁 / advisory lock 排队」无效：SERIALIZABLE 的快照在第一条语句（即加锁那条）
    就定了，等锁之后读写依赖照样成环。
- **下一步（用户 2026-09-23 裁决：先登记、main 恢复绿，再立 RFC 根治）**：立 RFC 改写铸 run 事务，
  去掉那次范围读或换成不触发页级谓词冲突的写法（影响 TaskExecution 所有 node_run 铸造，需走设计门）。
  owner：发起该 RFC 的 session；在它落地前，本条两条用例（`rfc359-w4-d19c`、`rfc185-leader-fanout:901`）
  在 CI 上仍可能间歇红——**按本条归因，不要当成自己提交的回归去追**。
- **根治方案已立 RFC-369**（2026-09-23 Draft）。其设计门 r3 顺带照出一个**既有**问题（不在 RFC-369 范围）：
  生产宿主在**普通失败**路径上也有两个出口把 node_run 留在 `pending`——`onIsoSetupFailure`
  （`task-execution/composition/nodeMechanics.ts:350-354`）与 `runNode` 之前触发的 `onUnhandledThrow`
  （`:758-762`）只返回 failed、不落 node_run 终态。工作组驱动下一次 drive 会把这类 run 当崩溃恢复采纳
  （`workgroupTurnsDriver.ts:2684-2687`），对应卡片已 failed 时 `assignmentStartOperations` 返回空、host
  会再跑一次。待办 owner：下一个触及工作组宿主失败出口的 RFC。

## RFC-392 推送后的两条红落在 runner 变慢上（2026-10-21，未处置）

`64dd81e8d`（RFC-392）推送后主 CI `39660260202` 49/49 全绿，另两个 workflow 红：

- **windows-platform `39660260356`**：`RFC-370 SQLite direct affected rows — file > capture precedes side-writing telemetry and
  the internal probe stays unobserved`（`packages/backend/tests/helpers/rfc370SqliteAffectedRowsCases.ts:280`，由
  `rfc349-daemon-provider-runtime-session.test.ts` 运行）以 `this test timed out after 5000ms` 挂掉（6375 ms），没有断言失败。
  上一次绿运行 `39635428861` 里同组文件型用例每条约 1.1 秒；本次在它之前的三条已是 1499 → 2307 → 2579 ms。该测试文件只依赖
  `db/client`、`platform/persistence/databaseTransaction` 与 `cli/daemonProvider{Runtime,}Session`，同一步骤里按字母序先于它运行的
  18 个文件也都不用本次改过的 helper，可排除改动影响。
- **maintenance-soak-nightly `39660260206`**：唯一失败判据是 `SQLite statement max 1451.5ms >= 1000ms`（报告不点名语句）。同次运行
  冷启动 251 秒（此前 6 次 125～190 秒）、事件循环最大停顿 480 ms（此前 73～105 ms）、各路由最大耗时 400～550 ms（此前 70～260 ms），
  整体变慢。RFC-392 的生产路径逐项核对未变：迁入 `bootstrap/` 的两个函数体与原实现逐字一致，`testSeams` 生产不传，
  `codeHostRuntime` 多出的空字段在所有消费方都按 `!== undefined` 判断。

**没有动手**：未重跑，也未改用例超时或 soak 门槛。文件型 SQLite 用例在 Windows runner 上只有约 4 倍余量，慢 runner 上会复现；
后继证据以两个 workflow 的夜间定时运行为准。

**后继证据**：包含 `64dd81e8d` 的后继提交 `a1a37759e`（RFC-393）上，windows-platform `39681863726` 与 maintenance-soak
`39681863659` 均 success，同一条 Windows 用例这次没有超时。余量偏薄这一点仍然成立。

## RFC-370 托管：`development:shared` 父任务沿用创建时那个发布的 Agent 档位注册，后续发布改档位到不了它（2026-10-28，RFC-396 托管验收实撞，未处置）

新建托管项目 `rfc396-graph2-hosted` 首次发布时，`agentProfiles` 指向一个未通过原生探针 v2 的公开算力档位；随后的发布改成具备
`nativeConfigVersion` 的档位并切流。之后所有图研发 Case 的设计节点都在提交 Agent 子任务时被平台拒绝：
`requires reconciliation: submission rejected: 档位不支持 nativeConfigVersion`，新建的 Case 也一样，节点按重试预算反复失败。

- 平台准入只按父任务所属的**不可变发布**判定能力（CrewStation `modules/business-task/domain/businessMaterials.ts:6-14`，
  「较新的注册不能给旧任务授权」）。
- AW 的 `development:shared` 是耐久共享 owner：换发布只把父任务的任务镜像升级到新版本（`workspaceImageUpgrade.ts`、
  `workspaceOwnership.ts`），只有「卷建成之前就失败」才替换父任务（`taskWorkspace.ts:576-592`）。所以创建父任务时那个发布的
  Agent 注册会一直沿用。
- AW 的预检读的是**当前发布**上报的能力（`crewstationExecution.ts:142-166` → `crewstationAgentInvocation.ts:120-155`），
  于是放行提交，再被平台拒绝；用户看到的是设计节点反复重试，看不出要换共享工作区。

影响：发布里修改 `AW_AGENT_PROFILES` 或 `agentProfiles` 的算力档位以后，所有开发类 Case 里需要原生配置的 Agent（graph@2
的设计、实现等）都跑不起来，新建 Case 也不行。可选处置（未立项）：AW 预检改按父任务所属发布的能力判定，并给出明确的「需要替换
共享工作区」错误；或提供受控替换 `development:shared` 父任务的操作（卷内容随之丢弃，需提示）；或由平台支持在 repin 时连同发布
注册一起更新。本次验收的绕行做法：另建项目 `rfc396-graph2-hosted-b`，从首次发布起就映射到具备原生配置的档位。

同一次验收还看到：Agent 子任务容器的资源取自算力档位里配置的任务档位（CrewStation
`modules/business-task/application/execution/agentDispatch.ts:69-71`）。本机唯一通过原生探针 v2 的 deepseek 档位用的是
100m CPU，真实模型的设计节点在最后一步（输出完整设计 JSON）停了 20 多分钟，被 30 分钟的节点超时取消。验收时把托管实例的
节点超时调到 2 小时；生产部署应给 Agent 用的算力档位配足 CPU，或相应调大节点超时。
在同样 100m CPU 的 Agent 子任务上，AW 取消设计任务后平台侧子任务长时间停在 cancelling（`01a17ffb-6e84-7000-99ac-17c371c8d08c`，
CrewStation 侧行为，只记录）；AW 的 Case 恢复不依赖它结束，新一轮设计照常派发。AW 侧对应任务 `01M5ZZJGHR6W6ZKHT56EGVRZA1` 的 driver
也一直没有释放：01:28 取消时 owner 心跳被 fence，控制器随即中止，但心跳定时器只在释放序列里清除
（`modules/task-execution/infrastructure/taskDriverLifecycle.ts:127-153`），于是之后每 15 秒记一条
`durable task owner heartbeat was fenced`，到 02:50 已有 326 条。被 fence 的心跳不可能再成功，可在首次 fence 时停掉定时器
（临时性错误仍保留续租，避免停机途中租约过期被别处认领）。

## RFC-396：真实设计员会把只能在交付后核对的条件写成实现依据里的人工义务，验证门因此卡死（2026-10-28，企业与托管验收各撞一次，2026-12-14 已在 graph@4 处置）

**处置结果**　[RFC-701](../design/RFC-701-delivery-acceptance-review/acceptance.md) 把候选检查和 MR 观察分开记录。混写时在「按要求复核」中拆分，两组安排都随设计审核。交付前仍须通过至少一项有效的候选检查，MR 观察按实际提交和事件核实。已用受控托管及流水线应答回归下述两种情形。历史 Case 保持原有规则，以下为当时的复现和绕行记录。

graph@2 的 `verify-change` 要求实现依据里的每条义务在**交付前**通过（`application/graph-development/platformWorkItems.ts:174-205`，
未通过时 Case 停在「候选存在失败或未完成的验收项。」）。而真实设计员两次都把交付后的步骤写进了义务：

- 企业验收（GitLab 571）：首次 CI 失败、看护修复、证据留存、合入决定都成了人工义务。操作者只能另冻结一份只含交付前义务的依据
  （`enterprise-mr-ci-acceptance-2026-10-28.json` 的 F4）。
- 托管验收（`rfc396-graph2-hosted-b`）：OBL-DELIVERY 把「候选只新增三个文件」和「只有一个 MR、由操作者在 GitLab 合入或关闭」写在同一条
  人工义务里，又挂在必选的 REQ-CONTRACT 上，按元素排除也去不掉。操作者通过「编辑设计与验证安排」把它拆成交付前的文件范围检查和
  挂在可排除元素上的 OBL-MR-DECISION，才得以交付。

交付后的事（CI、评审、修复、合入或关闭）本来由 MR 看护负责，不该成为实现依据的义务。设计员的语义规则
（`application/graph-development/toolContracts.ts:9-20` 的 `GRAPH_DESIGN_AUTHORING_RULES`）没有说明义务必须能在候选上于交付前核对；
人工义务的 `when` 是自由文本，平台也无从判断。当时考虑过两种处置。在语义规则里写明义务的时点边界，并在设计导入时拒绝时点在交付之后的
人工义务；或给义务增加显式阶段，`verify-change` 只要求交付前阶段，交付后阶段转交 MR 看护记账。旧版绕行做法写在
`design/RFC-396-adaptive-graph-development/usage.md`。

## RFC-396 托管：证据产物偶发读不到时，证据页把已记录的验收显示为「未知」（2026-10-28，托管验收实撞，未处置）

证据查询每次都并发读取全部证据的产物，任一读取抛错就把该条标成 `unknown` / `evidence-artifact-unreadable`
（`application/graph-development/designQueries.ts:195-217`，`catch` 不区分原因）。托管验收中先后四次查询同一组证据：
第一次读不到刚提交的人工验收和一条结构证据，随后两次读不到另一条结构证据，第四次全部可读。同一时段 CrewStation 的共享 PostgreSQL 已到
`max_connections=100` 上限，托管实例日志有 `remaining connection slots are reserved for roles with the SUPERUSER attribute`。

这次只影响了查询显示：两轮候选验证都把该验收计入了 `evidenceIds`。但候选验证确认人工验收时用的是同样的判断
（`application/graph-development/verification.ts:130-141` 的 `hasReadableArtifact`，读失败即记「待人工验收」，同文件
`:539-545`），遇到同样的临时失败会把整轮验证判为不通过，操作者看不出验收其实已经记录。可选处置（未立项）：读取产物时区分
「不存在 / 摘要不符」与临时错误，临时错误有限重试；或在阻塞原因与证据页写明是读取失败、可重试。

## 数字员工：规则把失败的检查交给 Agent 修复，从来修不成（2026-12-23，清理死代码时发现并复现，未处置，需要单独立 RFC）

RFC-310 的 `verification.repair`（修复本地验证失败）有能力定义、规则谓词（`verification.lastOutcome` 等）、输出契约与语义校验，派出去的 Agent 却一次也成功不了：

- **没有失败证据**：`modules/development-automation/application/agentActionOrchestrator.ts:507` 给每次动作写 `verificationEvidence: null`，而
  `engine/envelope/semanticValidators.ts:375` 要求 `verification.repair` 的回答有它。照契约作答的 Agent 连续三次被拒（`validator-input-missing`），任务以
  `agent-contract-exhausted` 停住，原因里看不出真正的问题；提示词也没有写哪几步失败。用测试复现过（SQLite，动作由用例直接发起；规则怎样排到它只读过代码）。
- **看不到出错的改动**：修复动作的工作区从仓库基线重建（推送过才从已发布的提交重建），前一轮还没发布的改动不在里面（同文件 `:698` 的 `priorChangeSetRefs` 恒为空，
  `missionReconciler.ts` 的 `publishedBaselineSha`）。
- **修成了也会发布残缺的结果**：发布链只取最近一次产出改动的那个动作的工作区（`missionDeliveryChain.ts` 的 `loadCandidateContext`），修复的改动会顶掉前一轮的改动。

所以只补证据会更糟：从「停住」变成「发布一份只含修复、不含功能的改动」。要三件一起做：失败步骤的收据与日志做成只读证据包，挂进工作区并写进提示词；修复的工作区带上前一轮的改动；
候选改动按累计结果产出。这是新的产品行为，先走 RFC。在那之前，员工策略里不要写「失败就派 `verification.repair`」，让任务停在 `verification-failed:<profile>`，由人处理。

## 文本里的 NUL：SQLite 照收，PostgreSQL 回 500，搬迁停在那一行（2026-12-23，RFC-734 实现门发现，处置了一处）

PostgreSQL 的 `text` 不能含 NUL，SQLite 可以，应用在入口没有统一的规则：

- **同一个请求两个引擎回答不同**：代理的 `bodyMd`、`description`，记忆的 `title`、`bodyMd` 里带 `\u0000`，SQLite 上 201，PostgreSQL 上 500 `internal-error`（同一组请求在两个引擎上各跑过）。
- **存进 SQLite 之后就搬不走**：搬去 PostgreSQL 停在那一行，`22021`，判为 `copy-permanent`（不可重试），报错不说是哪张表、哪一行。
- **已修的一处**：令牌调用记录（地址里的 `%00`、MCP 工具的 `id`）今后记成 `%00`；修之前写下的行还在，随保留期清掉之前照样挡住搬迁。

可选处置（未立项）：入口统一拒收并写明是哪个字段，或统一去掉；搬迁遇到时报出表与主键。前者改变用户看得见的回答，先定产品行为。

## 清理没有人调用的操作时看见的产品缺口（2026-12-23，RFC-735，未处置，各自单独决定）

都是更早就有的；RFC-735 只删掉从来没有接上的那一半，没有改它们。前三条与第 8 条用户会遇到：

1. **一个代码平台事件命中几条规则时，启动的先后没有定义。** `modules/integration/infrastructure/codeHostEventResponseDirectory.ts` 与
   `modules/event-center/infrastructure/eventResponseRuleStore.ts` 的 `matching` 都没有次序，同一事件的各条投递时间又完全相同，认领（`eventStore.ts` 按
   `nextAttemptAt, createdAt`）分不出先后。`7b4a0518c` 的说明写着“按建立先后启动”，那是说多了：它改到的是旧的整端点扫描，生产从 2026-08-21 的事件中心起就不走那里，
   RFC-735 已把旧扫描删掉。要定次序，得给同一事件的投递一个序号。
2. **规则的内容失效之后，来了事件也不留触发记录**，只有事件订阅清单把它标成“无效”。看触发历史的人会以为没有来过事件。
3. **一行损坏的 MCP 或插件记录让整页目录报错**（`mcp-row-corrupt`、`plugin-row-corrupt`），别的条目也看不到了。
4. **过期的登录会话从不删除**，`user_sessions` 只增不减；发起了却没有走完的 OIDC 登录留在内存里，直到守护进程重启。
5. **升级一个员工案例的策略要先知道目标版本号**（`POST /api/employee-cases/:id/policy-upgrade-preview` 的 `targetPolicyRevision`），没有接口直接给出它，只能从新开的案例上看到。
   前端还没有用到这个功能。
6. **后台作业一直失败时，没有页面说得出来。** RFC-379 的 AC-5 要“作业的健康可从 `state()` 读出”，却从来没有人读过它，RFC-735 去掉了那份收集；失败仍各写一行日志，
   `/health` 只报两个消费者的死信。要做给运维看，得先定哪些作业、放在哪一页。
7. 只写不读的数据：`code_history_query_records.record_payload_json`；`employee_external_context_bindings` 里合并请求那一类行；开发任务的等待记录从不落到 `settled`
   （提前唤醒的等待到点会再看一次任务，没有害处）。
8. **任务的子模块没有拉下来，页面上看不出。** 工作树建好、子模块拉取失败时任务照常继续，代理看到的是空目录；失败记在 `task_repos.submodule_init_ok/error`，接口也返回，
   没有页面显示。RFC-034 写的是发 `submodule_init_failed` 事件由会话页签显示，这个事件从来没有人发。

另有五样本该有人调用、却没有接上的能力，见 `design/RFC-735-unread-names-and-guard-register/design.md` §7。

## RFC-735 记下而没有归处的几件事（2026-12-24 由 RFC-739 归到这里，未处置）

第二次收口对账指出它们只写在 RFC-735 的设计里，没有人接。前两条用户看得见，要先定产品行为；后两条谁动到那里谁一起做：

1. **插件的“升级”不管有没有新版本，总是重新安装一遍。** `modules/resource-catalog/application/plugins/pluginApplication.ts` 的 `upgrade` 等了
   `installer.checkForUpdate` 的结果却不用，接着照样重新解析、安装、发布一份。没有新版本时，点“升级”的人也要等一次完整的安装。要定的是：没有新版本就直接回答
   “已经是最新”，还是保留“重装一遍”（它也能救一份装坏了的）。
2. **记忆审批队列里的“对比”从来不出现。** 按钮只在候选写着它要取代哪一条时才显示（`packages/frontend/src/components/memory/MemoryApprovalQueue.tsx` 的 `supersedesId`），
   而蒸馏写候选时这一格恒为空（`modules/memory/application/distill/memoryDistiller.ts`、`infrastructure/memoryDistillWorkStore.ts`），到批准那一刻才写。要定的是：蒸馏时就把要取代的那一条
   记下来，还是把按钮与对比弹窗拿掉。
3. **`webhook` 这一种启动来源没有人再构造**（`modules/task-execution/public/commands.ts` 的 `ExecutionInvoker`，与 `findByOrigin` 按它查的条件）：事件中心之后任务都以 `event` 起，
   旧任务的两列照读。归下一次动启动合同的 RFC。
4. **每个带聚合节点的扇出，为两个只有测试在读的字段多查一次**（`modules/task-execution/application/ports/runSelection.ts` 的 `aggregatorInputs`、`aggregatorInputEvidence`）。
   冻结的预言里也写着这两个字段，去掉时比较的范围要一起收。归下一次动扇出读取的 RFC。

**结构上的余项**，没有一样影响行为，所以不另立 RFC：谁改到那个文件，谁把那一处一起收掉。

- 205 个在生产里从来没有人给过值的可选成员（量法写在 RFC-735 design §7）。读它的地方写着 `x?.…` 时，漏接的线就是这个样子；其中二十来个是产品用不到的能力。
- `infrastructure/` 里 14 处“没给就用本机的实现”。装配这一层已经由 `rfc521` 看着，适配器自己还没有。
- `packages/shared` 里 173 个没有读者的导出，168 个是跟着校验规则一起写出来的类型名。
- 守卫登记表之外，134 个名字里看不出、做的却是守卫的事的测试；单元测试注释里还有一千多处旧位置。
- 工作流编辑器正在保存时被改成只读，那一次拒绝不能说成“工作流可能已删除”：只有 `packages/frontend/tests/rfc324-editor-readonly-source-lock.test.ts` 的文字看着，缺一条单元用例。
  （RFC-735 说编辑器的只读、任务房间的滚动与抽屉都只有文字锁，那只对单元测试成立：端到端用例 `rfc324-graded-grants`、`rfc229-workgroup-message-quotes` 与夜跑的
  `rfc319-workgroup-room-and-delivery` 看着它们。）

## RFC-317 的 79 条小问题，复核后仍成立的 34 条（2026-12-23）

一条页面可见：从模板开始的选择框方向键没有反应（FE-05）。其余 33 条今天无害。逐条的位置与“什么时候会疼”在
`design/RFC-317-commons-boundary-hardening/review-2026-12-23.md` §2；加第三个运行时、第六类工作区、第八种可打包资源的 RFC，动手前先看那张表。

## Windows e2e：SIGKILL 后立刻重启，偶发「another daemon is already running」（2026-10-28，CI 偶发，未处置）

`e2e/task-lifecycle-states.spec.ts:600`（interrupted：SIGKILL → restart → orphan reap）在运行 40649724461 的 Windows e2e
第 3/4 片首轮失败、重试通过：daemonA 被 `killChild('SIGKILL')` 后，harness 已等到子进程 `close`，daemonB 用同一 home 启动时
仍报 `another daemon is already running pid=7448`。单实例锁是 PID 文件加存活检查（`packages/backend/src/util/lock.ts:46-96`，
`isProcessAlive(stalePid)` 为真时拒绝），看起来是 Windows 上刚被 TerminateProcess 的进程仍被判为存活。同一文件此前的 Windows
首轮失败（运行 40514130589 的 `:631`，等待 running 超时）是另一类原因，已在 `db7b6746f` / `f427b61ce` 放宽。

没有 Windows 环境复现之前不改：需要先确认 Bun 在 Windows 上对已终止进程的 `process.kill(pid, 0)` 返回什么，再决定是修存活判断
（例如结合进程启动时间）还是只在测试里等锁释放。若是前者，用户崩溃后立刻重启也会遇到同样的拒绝。

## macOS e2e：RFC-396 预约旅程在偏慢的 runner 上首轮失败（2026-10-28，CI 偶发；2026-10-30 查清并修复用例）

`e2e/rfc396-graph-development.spec.ts:844`（预约旅程）在运行 40696050061 第 1 次尝试的 macOS e2e 第 2/3 片首轮失败，用时 1.7 分钟。
这次运行对应 `f1cd7c625`，只改了 CrewStation 模板和一条 M0 用例。该片随后在 20 分钟时限处被取消（job 122844447314），Playwright
没来得及输出失败汇总，也没有上传报告，所以不知道是哪条断言、什么原因。这次尝试里同片明显偏慢：care 修复用例用了 4.5 分钟，第 2 次
尝试只用 2.9 分钟。

第 2 次尝试（job 122860157051，同一 SHA）中，五项 RFC-396 E2E 全部首轮通过，预约旅程 2.2 分钟。此前 40529411408、40611938709、
40646358721、40649724461 四次准确 CI 中，它在三个平台也都首轮通过。第 2 次尝试同片另有一条 flaky：`e2e/rfc294-human-gate-restart.spec.ts:439`，
不属于 RFC-396。

暂不改：先看后续 CI 能否在偏慢的 macOS runner 上复现。复现时从 job 日志找出是哪一步的等待超时，再决定是放宽这一步的等待，还是去查
产品时序。

2026-10-30 复现：运行 40983740544（`6c169a931`）的 macOS e2e 第 3/4 片，这条用例首轮 1.0 分钟失败、重试通过。这次有了失败汇总：
`e2e/rfc396-graph-development.spec.ts:561` 的 `graph.screenshot()` 报 `Node is either not visible or not an HTMLElement`，紧接在
`graph.locator('svg')` 可见的断言之后。原因：用例按后端轮询判断提案已应用，页面的工作区查询每 5 秒轮询一次，还停在旧版本；页面下一次轮询拿到
新的文档版本时，视图查询的 key 含 `document.revision`，没有占位数据，画布先卸载成加载态再重新渲染，截图正好落在这个窗口。已修用例：截图前先等
页面「Current view combination」里出现应用后的「Exception rules」视图。本机连跑 3 次通过。文档版本变化时画布会闪一下加载态（视图查询不保留
上一版数据），这是产品上的小问题，未改。

## macOS Playwright e2e 分片 3/4 贴着 20 分钟的 job 时限跑，偶尔超时被取消（2026-11-23 两次实撞）

`c953ac2d1`（run 45148076261）与 `3f236a701`（run 45175354124）两个只改文档的提交上，macOS 的 Playwright e2e 分片 3/4 都在跑满 20 分钟后被
取消（`timeout-minutes: 20`；工作流 `cancel-in-progress: false`，不是被后继推送取消），`CI required` 随之红；日志到被取消前一刻仍在逐条通过
（不是卡死），同一 run 里其余三个 macOS 分片 7～10 分钟就跑完。中间的 `7604bebbe` 与 `bbcc840e2` 上同一分片按时跑完。看起来是这一分片分到
的用例偏重（`ux-consistency` 的整套浏览器矩阵等），在偏慢的 macOS runner 上贴近时限。

**未决**：重新平衡分片或给 macOS 的 e2e 放宽时限，由维护 CI 的会话决定；在此之前遇到这一形态按环境性红记录、不重跑。

## 删除任务不收尾工作区准备记录（2026-10-29，CrewStation RFC-044 T10 正式实例迁移实撞，删除路径未处置）

正式实例的 epoch 迁移计划被一条 `task_workspace_preparations` 行阻断：lane `repository-preparation`，state `preparing`，
`admitted_task_id` 指向的任务已在 2026-10-18 删除（维护 claim `delete` 已完成，hosted 工作区已关闭）。

- 准入在插入任务的同一事务里写 `admitted_task_id`（v0.6.30 的
  `packages/backend/src/modules/task-execution/infrastructure/durableRepositoryPreparation.ts:44-62`）。删除任务时没有任何路径收尾或删除
  这一行；准备记录的维护只补偿未绑定的 pre-materialized 行（`composition/workspacePreparationMaintenance.ts:36-46`）。
- 转换器已处理（RFC-395 T19）：绑定了任务、任务却不存在的准备行按历史归档，记 `v2-task-workspace-preparation-orphan`，行原样带入新库
  （`infrastructure/migration/task/validators.ts`）。
- 仍有的影响：hosted 对象清扫把 `preparing` / `prepared` / `admitted` / `compensating` 的准备行当作任务仍在
  （`infrastructure/crewstation/hostedObjectSweep.ts:23,47-66`，按准备行 id 匹配任务 id），所以这类已删任务的托管产物、物料和事件归档
  不会被清扫。迁移前就是这样，不是迁移引入的。

可选处置（未立项）：删除任务时把绑定的准备行转到终态，并对存量行做一次收尾；或清扫判断任务是否存活时只看任务行。

## RFC-311 两条 PostgreSQL 用例在 CI 上偶发超时（2026-10-28～29，一条已放宽预算，一条未处置）

- 运行 40708040380（`a3b4920ed`）后端第 12/36 片：`rfc311-perf-guards.test.ts` 的「task-operations catalog — 过滤视图（G1 快路径）」
  [postgresql] 用时 90.8 秒后失败，错误是任务目录查询上的 `PostgresError: Idle timeout reached after 30s`（`ERR_POSTGRES_IDLE_TIMEOUT`）。
  该提交只改了 hosted 参考目录的产物写入，不涉及任务目录查询。
- 运行 40797439867（`1187547bb`）后端第 21/36 片：`rfc311-task-page-filtered-fastpath.test.ts` 的「filters 3 for bob」[postgresql]
  用时 5.17 秒，超过默认 5 秒。`6be743011` 已写明 20 秒预算，之后的运行 40807196425 后端各片全部通过。

第一条暂不改：不清楚是 runner 上的 PostgreSQL 连接被挂住，还是查询本身变慢。再次出现时先看同片 PostgreSQL 服务容器的状态和这条查询的耗时。

2026-11-02 第一条复现（仍未处置）：运行 41400013512（`465fa2087`，RFC-422）后端第 16/44 片，同一条「过滤视图（G1 快路径）」[postgresql]
这次由 AC-11 塌方探测报红：PostgreSQL 的 P95 10474.78ms（SQLite 69.79ms），整条用例 63.5 秒。

- 语句数、行数、最大参数（4 / 52 / 50）与此前三次通过的运行相同，那三次的 P95 是 12.91 / 13.40 / 45.86ms。
- 同片 PostgreSQL 服务容器在 06:45:04～06:46:07（该用例运行期间）没有错误或告警日志，前后的 checkpoint 都在几毫秒内完成。
- 该提交只迁移 task-execution 运行 family 的打开逻辑，不涉及任务目录查询。

2026-11-23 再次复现（仍未处置）：运行 45333522395（`111347ab4`，RFC-555～RFC-560 转 Done，只改 15 个文档文件）后端第 16/44 片，同一条
「过滤视图（G1 快路径）」[postgresql] 由 AC-11 塌方探测报红：PostgreSQL 的 P95 8092.95ms（SQLite 75.93ms，106.6 倍），整条用例 66.8 秒。

- 语句数、行数、最大参数仍是 4 / 52 / 50；同片其余 PostgreSQL 用例（如事件归档器 P95 1.13ms）正常。
- 父提交 `c640d1132` 的同一分片通过（主 CI run 45323075393 70 / 70）；该提交只改文档，不可能改变查询计划。未重跑。

2026-11-24 再次复现（仍未处置）：运行 45410978530（`4f1dcae66`，RFC-564）后端第 16/44 片（job 138504346782），同一条「过滤视图（G1 快路径）」
[postgresql] 由 AC-11 塌方探测报红：PostgreSQL 的 P95 5813.61ms（SQLite 55.25ms，105.2 倍），整条用例 62.8 秒。

- 语句数、行数、最大参数仍是 4 / 52 / 50；同片紧邻的 PostgreSQL 用例（`/api/overview` 计数面板 P95 3.50ms）正常。
- 父提交 `b2a26ea9b` 的同一分片通过（主 CI run 45405881445 70 / 70）；该提交只改 resource-catalog 与 memory 三个端口文件里类型的出处，
  没有一行可执行代码变化，不涉及任务目录查询。未重跑。
- 连同第九条下「后端腿」三条补记（2026-11-02 的 RFC-401 A1、11-04 的 RFC-441、11-05 的 RFC-447），AC-11 塌方探测以同一形态报红已有六次
  （2026-11-02 两次、11-04、11-05、11-23、11-24）：都在第 16/44 片的这一条用例上，PostgreSQL 的 P95 在 5.8～10.5 秒之间，记有整条用时的五次都
  在 60 秒以上。

## Windows：单个 node.exe 启动偶发停顿 10 秒以上（2026-10-29，测试预算已与产品默认对齐，停顿原因未查明）

- windows-platform 运行 40976735449（`c6a0248ad`）：`rfc310-event-center.test.ts` 的真实自定义观察器在第一次 validate 超时。结算记录显示 node.exe 已创建（pid 7104），10.6 秒内 stdout、stderr 都没有输出，连脚本第一条语句写的 stderr 标记也没有；同一 job 其余用例的耗时正常。10 月 11 日、13 日的 Windows 运行出现过同样的 `timeout/1`（见 `design/RFC-370-crewstation-hosted-deployment/ci-custom-observer-native-timeout-diagnostics.md`）。
- 已处置：用例的单次程序预算由 10 秒改为产品默认 30 秒，整段预算 130 秒。
- 未处置：停顿发生在 node.exe 执行脚本之前，原因没有查明（宿主上的进程启动或文件扫描都有可能）。对产品的影响是：Windows 上把自定义观察器超时设得很短（例如 10 秒）的用户，偶尔会遇到同样的超时。再次出现时先看结算记录里的 spawn 到 reap 时长和 stderr 是否为空。

## maintenance-soak：维护窗口里单次前台写入 1151 ms（2026-10-29，慢 runner，未改门槛）

- maintenance-soak-nightly 运行 40976749864（`c6a0248ad`）：唯一失败判据是维护窗口的 API max 与前台写入 max 都是 1151.3 ms，超过 1000 ms，那一次是 `PUT /api/tasks/:taskId/members`。同次运行错误数为 0，读路由最大 422 ms，SQLite 语句最大 136.8 ms、显式事务最大 33.9 ms，事件循环最大停顿 205 ms；维护窗口里 eventsArchive 连续跑满 180 秒（978 片）。
- 这台 runner 整体偏慢：对照窗口 API p95 168 ms，`0244e0e24` 的运行是 81 ms。近 8 次通过的运行里维护窗口最大值在 195～925 ms，两次 925 ms 都出现在同样偏慢的 runner 上（对照窗口 p95 约 183 ms）。
- 该提交与其父提交之间的两笔改动（人工门 e2e 屏障、epoch 切换的确认流程）都不在 daemon 的请求、写入或维护路径上。
- 没有动手：没有改 1000 ms 门槛（RFC-338 的产品判据），也没有重跑同一提交；后继证据为之后提交上的运行（见 RFC-395 plan §6.13）。门槛在慢 runner 上余量偏薄：维护窗口里写入比对照窗口慢约 1.8 倍（p95 301 → 539 ms）。再次出现时先查是哪类维护作业在与写入争用。

## WebKit e2e：转让资源所有者时选中的人偶尔没生效（2026-10-30，CI 偶发，疑似产品时序，未处置）

- e2e-webkit-nightly 运行 40983789677（`6c169a931`）macOS 第 2/4 片：`e2e/rfc319-agent-and-resource-config.spec.ts:1113`（RES-X2）在点了
  `acl-transfer-option-<继承人>` 之后，`acl-transfer-confirm` 一直是禁用状态，15 秒后超时；重试通过。
- 疑似原因（未证实）：`packages/frontend/src/components/AclPanel.tsx` 的 `hasCurrentManageAuthority` 要求当前用户查询与 ACL 查询都处在
  `fetchStatus === 'idle'`。点选项时如果其中一个正在后台重取，`sessionIsCurrent()` 为假，picker 的 `onChange` 被直接忽略；选项列表已经关闭，
  界面上什么也没选中，确认按钮也就一直不可用。确认按钮的 `onClick` 有同样的判断。
- 没有动手：这牵涉 ACL 编辑会话在权限变化时的边界（`acl-manage-loss.test.tsx` 锁着的行为），属于产品决定。再次出现时先用 trace 确认点击那一刻
  两个查询的状态。用例里已加注释指向本条。
- 2026-12-25：同一个原因在别的页面上已经证实，合并到本文“重新询问账号的那一刻，页面当成没有权限，手上的改动被丢掉”一条。

## e2e：RFC-395 收尾轮里新出现的三条「首轮失败、重试通过」（2026-10-30，CI 偶发，未处置）

都只出现过一次，失败时没有上传 trace（只在 job 失败时上传）。用例里已加注释指向本条。

- `e2e/rfc372-recorded-mindmap.spec.ts:152`，e2e-webkit-nightly 运行 40991904663 macOS 第 4/4 片：`deepen` 里等 `POST …/followup` 的响应，15 秒超时。
- `e2e/rfc372-recorded-directions.spec.ts:85`，同一次运行 Ubuntu 第 4/4 片：追问已被接受（202），生成的问题 30 秒内没有落到这一轮。
- `e2e/workflow-editor.spec.ts:369`（Shift+click 扩展选择），CI 运行 40995092376 Windows 第 4/4 片：先点节点 0、再 Shift+click 节点 1 后，节点 0 没有 `selected`。

归因：这几次运行所在提交（`f324bd790`、`a658c0b9c`）只改了 e2e 夹具、几条用例与文档，RFC-372 两条用例不经过改过的夹具；e2e 崩溃屏障只在人工门重启用例里开启；同片 RFC-396 用例反而更快。此前 11 次 WebKit 夜跑里 RFC-372 这两条没有重试过。下次出现先从 trace 看：RFC-372 是追问请求没发出去、发出后没返回，还是生成慢；编辑器是第一下点击没选中，还是 Shift 没生效。

## PostgreSQL：MCP 测试台两个标签页同时开会话，SSI 互判 pivot 直到重试耗尽、败方拿到 500（2026-10-31，CI 偶发，未处置）

- 现象：主 CI run 41157876045（`d7b5d9da6`）第 1 次尝试的后端 ubuntu 30/36 红在
  `rfc359-w8-t28-mcp-runtime-lost-update.test.ts`「两个标签页同时开测试台：输的一方拿到 409」[postgresql]：40 轮里有一轮败方拿到裸的
  `Failed query: insert into "mcp_runtime_test_sessions" …`，不是 `ConflictError: mcp-test-session-exists`。只重跑失败作业一次后通过。
- 机制（服务端日志）：同一轮的两笔 `create` 在约 0.5 秒内连续十几次 `40001 could not serialize access due to read/write dependencies
  among transactions`（`Canceled on identification as a pivot, during write` / `during conflict in checking`），一方把
  `retryPostgresqlSerialization` 的 10 次重试耗尽后原样抛出；外层 `runCatalogTransactionRetryingUniqueViolations` 只认唯一冲突，
  不接 40001。退避虽是满抖动，但上限只有 16ms，远短于 CI 上一笔事务的耗时，两笔重来后仍然重叠、继续互撞，是对称竞争下的活锁。
  用户可见后果：两个标签页同时打开同一 MCP 的测试台，偶尔一边 500 而不是 409。
- 归因：与当时的 RFC-397 无关——`d7b5d9da6` 相对 `ee10efc6a` 只改了 system-mocks 桩与文档，同一份后端代码在 `ee10efc6a` 的主 CI 上该分片
  通过；`createMcpRuntimeTestPersistence` 走 `runResourceCatalogTransaction`（SERIALIZABLE），不在 RFC-397 的改动面内。往前 118 次失败的
  主 CI（约 12 天、165 个后端分片日志）里这条用例没有失败过，属罕见竞态。
- 待办（需另立 RFC，资源目录的事务语义）：check-then-insert 先按 `(owner, mcp)` 取 advisory 锁让两笔排队，或改为 READ COMMITTED + 锁 +
  唯一冲突重来（RFC-397 在 task-execution 用的同一套做法）；变异验证用 barrier 把两笔卡在同一时刻启动，证明不再耗尽重试。

## 托管开发树操作：大载荷快照偶发多出 `git-meta/info/refs`，越界判定误红（2026-11-03，CI 偶发，2026-12-24 已处置）

**已处置（2026-12-24，“夹具的仓库不让 git 在后台整理”）**：本机满载时又红了一次，机制随后证实。夹具自己一次提交 3,000 个文件，git 在后台重打包，一两秒后写出 `info/refs`；
把前后两次比对之间放宽到 4 秒，三次三红，关掉后台整理后三次三绿。产品的动作工作区是 `git clone` 出来的，照它的做法建三种大小的仓库，5 秒里 `.git` 没有变化，所以只改夹具，越界规则不动。

- 现象：主 CI run 41768590656（`450abf2ca`）attempt 1 的后端 ubuntu 22/44 红在 `rfc370-v3-development-tree-operations.test.ts`
  「payloads beyond the command budget travel as released volume files」：期望校验结论 `{ ok: true, kind: 'clean' }`，实际是
  `boundary / protected-root-write`，`detail: 'added git-meta/info/refs'`、`paths: ['git-meta:info/refs']`。
- 归因：与当时的 RFC-437 无关——`450abf2ca` 只改 integration 的 Webhook 家族、相关用例与文档，未触及 development-automation 与 platform；
  同一提交本地单独复跑 3/3 通过，本地全量 SQLite 通过，后继 `386adedb8` 的主 CI run 41772634009 上同一用例也通过。用例一次写入 3000 个条目；
  `info/refs` 只由 `git update-server-info` 写出（`git repack` 在 `repack.updateServerInfo` 默认开启时调用，自动 gc 的 repack 会走到），
  推测是 runner 上自动 gc 在用例期间改动了受保护的 git 元数据目录。
- 待办：先确认机制（在该用例的测试仓里强制一次 `git gc` 的变异应能稳定复现）；再决定是测试仓关闭 `gc.auto`，还是树快照把 `info/refs`
  这类 git 自维护产物排除在越界判定之外（后者是产品语义，需对托管越界规则单独评估）。

## 启动自动升级的多进程接管：`rfc398-start-auto-upgrade-takeover` 一例偶发到点（2026-11-23 第六次，CI 偶发，未处置）

- 现象：后端 ubuntu 41/44 分片里 RFC-398 的多进程接管用例到点失败——`barrier/readiness timed out`，子进程输出
  `JSON Parse error: Unable to parse JSON string`，用时约 184 s。五次都落在与该用例无关的提交上：
  - 前两次红的是「N read no active; C registers; P dies; N acquires after takeover」：主 CI run 42501878538（`a9207cbc0`，见 `STATE.md`
    当时的 CI 记录）与 run 43079657649（`4c416ad75`，RFC-485 落档提交，只改文档）。同文件的「…acquires before takeover」与「takeover
    between run return and verify…」两条同次通过。
  - 第三次（2026-11-12，run 43287034076，`9ff1274b0` RFC-488 实现）红的是同组的另一例「…acquires before takeover」（184.6 s）；
    「…acquires after takeover」与「takeover between…」同次通过（各约 28 s），父提交 `39c1d7c11` 的同一分片三例全过。
  - 第四次（2026-11-22，run 45089099290，`6f51e236a` RFC-538 落档与 RFC-537 转 Done，只改九个文档文件）红的又是「…acquires before
    takeover」（184.7 s）；「…acquires after takeover」与「takeover between…」同次通过（29.0 s、24.0 s），父提交 `c06e6adab` 的同一分片三例
    全过（「…before takeover」20.4 s）。
  - 第五次（2026-11-23，run 45233526348，`9612c16e6` RFC-548 实现）红的是「…acquires after takeover」（184.7 s）；「…acquires before
    takeover」与「takeover between…」同次通过（28.3 s、26.5 s），父提交 `d60586a26` 的同一分片通过。
  - 第六次（2026-11-23，run 45315786441，`014a79f85` RFC-557 实现）红的是「…acquires after takeover」（185.3 s）；「…acquires before
    takeover」（30.7 s）与「takeover between…」（30.2 s）同次通过。RFC-557 改了 standalone bootstrap 交删除效果的那一行，但同次另两例走的
    是同一条子进程启动路径且通过；本机单独跑该文件 3 / 3 通过。
- 归因：五次提交都没有改到启动升级与接管路径（第一次改开发交付的代码托管桥，第二次只改了五个文档文件，第三次改 MCP 诊断的装配，
  启动时只建闭包、不读 JSON，第四次只改了九个文档文件，第五次改 source-control 的批量导入与缓存仓库读缓存，启动时只多建一份批量导入实例、不读 JSON），父提交的同一分片同一用例通过；用例属 RFC-398，未改、未重跑。子进程在 barrier 前没有写出完整的 JSON
  就号称就绪，像是多进程握手在 runner 负载下的时序问题；同组两例都撞过，不是某一例独有的路径。
- 待办：先在用例里把子进程的原始 stdout / stderr 与退出码随失败一起打印（确认是半行输出还是进程被杀），再决定是给 readiness 改成按行协议、
  还是给 barrier 加超时后的诊断转储。

## 动态工作流确认门：`rfc167-dynamic-workflow-engine` 的 `settleTask` 在 5 秒结算期限处到点（2026-11-23 两次、2026-11-24 第三与第四次，本机高负载，未处置）

- 现象：本机集中验证时 `RFC-167 — dw-confirm gate + save-as (HTTP) > approve: snapshot swap + phase=executing land atomically; holder closes;
  resumed run executes the new DAG` 两次失败：`settleTask` 的 5 秒轮询期限到点时任务仍是 running（期望 failed）。两次都在本机 1 分钟负载 19～42
  （10 核）时（RFC-550 的复跑、RFC-554 的选集运行），同文件单独再跑各 3 次都通过（29 / 29）；CI 上未见。
- 第三次（2026-11-24，RFC-561 的选集运行）：同一条用例、同一处断言，失败时本机 1 分钟负载约 85（另有一台虚拟机占着约三个半核）；负载回落到
  16～18 后同文件单独跑 3 次都通过（29 / 29）。RFC-561 只挪类型声明，不碰动态工作流。
- 第四次（2026-11-24，RFC-562 的选集运行，1184 个文件）：同一条用例、同一处断言（5,455 ms 到点，任务仍是 running）；选集跑完、负载回落到
  14～18 后同文件单独跑 3 次都通过（29 / 29）。RFC-562 搬的是托管对象发布日志，不碰动态工作流。
- 归因：恢复运行是 fire-and-forget 的，`settleTask` 的 5 秒是墙钟期限，机器满载时恢复来不及在期限内落到 failed；两次的改动都不碰动态工作流。
- 待办：把期限改成等待恢复运行的完成信号（或按 RFC-395 的做法给这条用例显式预算），而不是固定 5 秒墙钟。

## run-now 路由门的 PostgreSQL 一例：`rfc159` 的 beforeEach 在 5 秒处到点（2026-11-23 首见，CI 偶发，未处置）

- 现象：主 CI run 45258235483（`fe1db6768`，RFC-549 转 Done 与 RFC-550 落档，只改文档）的后端 42/44 分片里，`RFC-159 T7 — run-now route gate
  [postgresql] > application lifetime > stranger → 404 (invisible == missing)` 在 5,232 ms 失败：`a beforeEach/afterEach hook timed out for this
  test`，随后报一条测试之间的未处理错误——夹具正在写入内置代理（`insert into "agent_workflow"."agents"`，`graph-development-clarifier-v1`）时
  连接已随拆除关闭。同文件其余用例通过。
- 归因：与该提交无关（只改文档）；形态是 `docs/dev-gotchas.md`「PostgreSQL 夹具的每例开销算在每条用例的 5 秒里」那一类——每例种内置代理
  的夹具在慢 runner 上越过默认 5 秒。后继提交 `bb34878c7` 的 45 个后端 job 全部通过。按「flaky 不能掩盖红 case」不重跑追绿，如实记录。
- 待办：给这组 PostgreSQL 用例的 beforeEach 显式预算（与 RFC-395 激活后其他 PG 夹具的做法一致），或把内置代理的种入挪到 `beforeAll`。

## 脑图引导旅程 e2e：`rfc490-mindmap-guided-journey` 的画布点击被大纲头拦截（2026-11-23 首见，CI 偶发，未处置）

- 现象：主 CI run 45248519934（`85c36f1c0`，RFC-549 实现）的 Playwright e2e ubuntu 2/3 分片里，
  `e2e/rfc490-mindmap-guided-journey.spec.ts:180`「first-round mindmap: reasons in the side panel, two skips, …」两次（含 retry #1）都在
  `pickRootOnCanvas`（143 行的 `toPass` 20 s 到点）失败：对 `getByRole('img', { name: 'Clarification mindmap' })` 的点击一直被
  `nav[aria-label="Question outline"]` 里的 `.mindmap-outline__header` 拦截指针事件（`locator.click: Timeout 15000ms exceeded`）。同分片
  `rfc372-mindmap.spec.ts:315` 记 flaky（retry 通过），其余 166 例通过。
- 归因：与该提交无关——RFC-549 只改后端 schema 历史运行时的接线与两个 epoch-2 升级 e2e 夹具（只有 rfc319 的两个 spec 用），没有改前端与
  shared；同一 SHA 的 Windows 3/4 与 macOS 3/4 分片同一用例通过；前三个提交（`d60586a26`、`9612c16e6`、`fe14649c9`）的 ubuntu 2/3 分片通过。
  按「flaky 不能掩盖红 case」不重跑追绿，如实记录；归属不明（记录它的会话没有改过脑图前端）。
- 待办：先核实机制（ubuntu 视口下大纲头与画布在点击坐标处重叠，还是布局未稳定就点击），再决定修测试（点击前等布局稳定、改点画布可见
  区内的坐标）还是修布局。

## 视觉回归：工作流编辑器 390 宽的全屏检查器场景，点击节点后检查器没有出现（2026-12-04 首见，CI 偶发，已修复于 `58b506b05` / `28a1cf41a`）

- 现象：`visual-regression-nightly` run 47254487000（`e54df286e`，把 dompurify 升到 3.5.1 的依赖提交），作业 144778216384 `Playwright visual regression (ubuntu)`，58 条通过、1 条失败（这条腿 `--retries=0`）：
  `e2e/visual-regression.spec.ts:2386`「RFC-199 editor 390 full-screen inspector (light)」停在 2399 行，`getByTestId('workflow-editor-inspector-surface')` 15 秒内没有出现。失败发生在截图之前，不是像素差异。
- 失败时的页面（工件里的 `error-context.md`）：编辑器已加载，保存状态「Saved」、连接「Online」，三个节点与两个「在这条连线上插入一步」按钮都在；「Focus selection」「Layout selection」是禁用态，即没有任何节点被选中——
  2397 行对 `visual_agent` 节点的那次点击没有选中它。页面上没有错误提示。
- 归因：依据指向与该提交无关。该提交只改了 dompurify 的版本（前端唯一的直接用法是评审文档里的 PlantUML 图，这个场景不渲染任何 Markdown 或图表）；同一构建在本机把这个场景与它前一个场景各跑 8 遍全部通过；
  这条腿此前连续 13 次通过（含同一天的 `63c98feba`、`b3038b401`）；只重跑这一个作业的第 2 次尝试（作业 144784981327）通过，同一提交两次结果不同。
  按「flaky 不能掩盖红 case」不以重跑通过作为通过依据，如实记录；归属不明（记录它的会话没有改过工作流编辑器）。
- 处置（2026-12-04，`58b506b05` + `28a1cf41a`）：根因确认为与 WebKit `e2e/workflow-editor.spec.ts:137`（`47341762108`）同源的初始相机竞态——`openEditorScene` 未等待 `applyInitialEditorCamera()` 完成即点击节点，且 `waitForCameraSettled` 原先只轮询 `.react-flow__viewport` 样式在两次 120ms 采样间不变（在初始适配尚未执行前也会误判静止），导致点击在 pointerdown/pointerup 间与初始视口跳转竞态而未选中。
  已在 `packages/frontend/src/components/canvas/WorkflowCanvas.tsx` 暴露 `data-camera-ready`（含 0 节点空画布路径），由 `waitForCameraSettled` 与 `openEditorScene` 显式等待 `data-camera-ready="true"`，并补充 `packages/frontend/tests/workflow-canvas-camera.test.ts` 回归单测。`28a1cf41a` 上 `visual-regression-nightly`（`47361757667`）59/59 场景全绿、主 `CI`（`47361757830`）三平台 8 个 Playwright E2E 分片全绿。

## system-mock 网关的控制请求在本机并发负载下被对端重置：`rfc310-digital-employee-system-mock-e2e`（2026-11-11 首见，本机，未处置）

- 现象：RFC-483 集中验证时，本机全量 SQLite（6 个 worker）与只放宽时限的副本批次（3 个 worker）里这条用例两次都红在
  `seedDevelopmentPipeline` 的 `POST /__system-mocks/development-pipeline/seed`：`TypeError: ECONNRESET: The socket connection was closed
  unexpectedly`（`packages/system-mocks/src/client.ts:123`），没走到断言。两条是同一个 `test.each` 用例体的 direct / crewstation：第一次
  只红 direct（用例文件 `:1922` 的 seed），第二次 direct 红在 `:1805`、crewstation 红在用例体的第一次 seed（`:1561`），每次落在不同的 seed 上。
  当时 10 核机器的 1 分钟负载约 23～63。同一文件单独跑
  （1 个 worker）在候选与 HEAD 对照上都 2 / 2 通过；此前 RFC-480、481、482、485 的四轮全量都通过；主 CI 上未见。
- 归因：网关的 seed 处理只存种子、回 204（`packages/system-mocks/src/suite.ts:318-322`），自身不会出错；失败的一跳在用例与同进程的 mock
  网关之间。RFC-483 没有改 `packages/system-mocks`；用例的 import 闭包里 RFC-483 改到的只有一个纯类型文件与两处 re-export，用例也不调两个
  徽标计数。机制未证实：Bun 的 `node:http` 服务端默认 `keepAliveTimeout` 5000 ms，像是长时间的后端步骤之后，客户端复用的 keep-alive
  连接恰被服务端回收（POST 不会自动重试）；空闲机器上按 4.9～5.1 s 的间隔各发一次 POST 没有复现。
- 待办：复现时在网关的 `connection` / `close` 事件上记录 socket 的关闭方与时刻，确认机制后再定改法（网关设 `keepAliveTimeout`、控制请求带
  `connection: close`，或客户端对连接级错误重试）。

## `rfc190-overview-route` 的 `[postgresql]` 一例：`beforeEach` 钩子撞默认的 5 秒（2026-11-19 首见，CI 偶发，未处置）

- 现象：主 CI run 44459197814（`0e8d143b9`，RFC-506 转 Done，只改文档）后端 ubuntu 12/44 分片里，「tasks 统计（HTTP，member 口径 + 7d
  窗口 + canceled 不计）」[postgresql] 红在钩子：`a beforeEach/afterEach hook timed out for this test`（5,232 ms）。这一例写出默认配置后
  约 4.9 秒才建出第一个用户（同文件上一例 [postgresql] 约 0.4 秒）。钩子超时之后，用例之间报了一条未处理的错误
  `ForbiddenError: user access actor is not active`（`tests/helpers/userFixture.ts:90`），排在钩子超时之后，看起来是夹具在这一例拆掉后
  仍在建用户的连带。
- 归因：该提交只改五个文档文件。同一棵 backend 树在 RFC-506 实现提交 `88011e010` 的 run 44455094940 与 RFC-507 落档提交 `23d235187`
  的 run 44459633183 上，同一分片的这个文件都全部通过（这一例 652 ms 与 1,027 ms）。用例属 RFC-190，未改、未重跑。
- 待办：再次出现时先看同片 PostgreSQL 服务容器在这一例期间的状态，以及 `beforeEach` 里各步（`buildHarness` 打开应用、建四个用户的慢速
  哈希，再种资源与任务）的耗时，再决定是给钩子写明预算，还是把建用户改为按需。

## RFC-395 实现门留下的两条测试剩余项（2026-10-29，Codex 实现门 P2，未决）

实现门（基准 `0244e0e24`，见 RFC-395 plan「实现门与设计门」）三条 P2 证据缺口里，下面两条只做了部分处置：

- **PostgreSQL 旧 epoch 逻辑备份经生产入口的单条整链**：SQLite 已有整链用例（`rfc395-restore-epoch-routing` 的 AC-7）。PostgreSQL 目前分段覆盖：
  真实逻辑备份 / 托管备份读者在 `rfc395-v3-source-access`，转换与激活在 `rfc395-v3-switch-providers`，真实实例在托管 T19。
  待补：在 PostgreSQL 上装冻结 epoch-1 schema 并写入业务行，用冻结的逻辑导出器产出备份；当前安装另放不同的行；经 `composeLocalEpochSwitchDependencies`
  （目标与 scratch 走 URL 环境变量）`restoreBackup → run → verify → complete` 后，从新代次读出备份里的行。
- **单条双 provider 连续用户旅程**（AC-9）：各段都有双 provider 的真实链路用例（清单见 RFC-395 plan），连续旅程由编译后二进制上的 e2e（SQLite）承担。
  待补：用确定性执行器在同一任务上走完 启动 → 执行 → 等待人工 → 作答 → 完成 → 回滚 / 重试 → 历史查询 → 导出，断言任务状态、run 身份与 seq、
  人工答案、重试结果和导出内容；用 `describeEachProvider` 在 SQLite 与 PostgreSQL 上各跑一遍，并在独立与托管装配下复用。


## `rfc363-task-preparation-admission` 的 SQLite 一例偶发挂满 60 秒（2026-11-26 第三次记录，CI 偶发；挂满 60 秒的原因已查明并修复于 `60f5ebd9c`，2026-12-25，只动用例；2026-12-10 的另一种症状仍未处置）

- 现象：`RFC-363 Task preparation admission [sqlite] > synchronous admission rollback preserves the failed Task transaction and durably
  compensates Git` 挂满用例自带的 60 秒；超时之后报一条用例之间的未处理错误：期望 `reject-after-source-freeze`，收到
  `Failed to run the query 'ROLLBACK'`（`tests/rfc363-task-preparation-admission.test.ts:391`）。有日志的两次里，同一条用例的
  `[postgresql]` 一支都通过（343 毫秒、545 毫秒），同片其余用例通过。
- 出现过的地方：`60b5ccb1e`（RFC-616 实现）主 CI run 45924005558 的后端 21/44 分片；`8cf8ee11d`（RFC-609）run 45791885352 的后端 20/44
  分片，同一条用例、同一句报错；STATE.md 里 `9afd1539d`（RFC-521，2026-11-20）那一轮记的“撞自带的 60 秒”。三个提交互不相关，
  都没有动这个用例文件。
- 归因：既有的偶发失败，不属于上述任何一次提交。本机带着 RFC-616 的改动单跑这个文件 15 条全过；`5d94192c7`（内容只比 `60b5ccb1e`
  多三张图）的 run 45924784549 上同一分片通过。日志里只有外层那句“ROLLBACK 失败”，没有驱动给的原因。按「flaky 不能掩盖红 case」没有重跑
  追绿，如实记录。
- 待办：先让这次失败带出驱动的原始错误（现在只看得到包装后的一句），再判断是任务启动事务的回滚时序问题还是夹具的问题。它每出现一次
  就让一轮主 CI 少一格，值得单独查。
- 2026-12-10 另一条用例、另一种症状：`multipart uploads land before Task admission and consume the same prepared receipt`〔sqlite〕在 `0189a0ac`（RFC-683 的链接修复，只改文档）的 run 48631540072 后端 4/4 分片失败——夹具的 `inspect` 在 `admit` 里读 `join(path, 'inputs', 'attachment.txt')` 报 ENOENT，路径是相对的 `inputs/attachment.txt`，即 `prepared.worktreePath` 为空串（`tests/rfc363-task-preparation-admission.test.ts:620`，经 `rootTaskAdmission.ts:205`）。同一用例在 `91f9053c` 的 run 48625235633 后端 4/4 分片通过（2,156 ms），两个提交之间只有文档改动，不属于这两次提交。带上传时内核从不延后准备（`application/launch/rootTaskLaunch.ts:298`），所以空路径不是 `deferralApplies` 那一支（`infrastructure/taskRouteWorkspaceParticipant.ts:120-125`）。复现线索：该分片的随机种子 61764（`GITHUB_RUN_NUMBER * 10 + 4`）。未重跑。待办（归属待定）：用这个种子单跑该文件，找出空 `worktreePath` 来自哪一支（疑与 `--randomize` 下同文件的用例次序有关）。
- 2026-12-16 本机（为 RFC-713 的 CI 归因跑分片 2/4，非 CI）：又一条用例、同一症状——`synchronous preparation is accepted in the Task INSERT transaction`〔sqlite〕挂满 60 秒（内核以 `deferRepoPreparation: false` 启动）。日志里这一轮开始的 8 次镜像克隆都完成了，最后一次完成之后 52 秒没有输出直到超时。条件：整片 `--workers=4`、种子 62892，与两个 8～10 GB 的语料单元并发。同一单元（该文件与 `rfc370-native-process-location`、`rfc389-maintenance-worker-runtime`、`rfc615-test-fixture-cache`，同一种子）在 RFC-713 前后两棵树上负载下各跑 6 次全过，单跑该文件 8 次全过；CI 上 `52a9fb4c` 的同一分片通过。症状早于 RFC-713（见上），不归它；未修。
- 2026-12-18 本机（为 RFC-720 集中验证跑核心层分片 1/4，非 CI）：整个文件一起倒——15 条〔sqlite〕用例全部挂满 60 秒（首条 `synchronous admission rollback preserves the failed Task transaction and durably compensates Git`）。日志里首条登记缓存仓身份（“registered cached repo identity (no clone yet)”）之后 51 秒没有输出，才到“cached repo dir invalid; re-cloning in place”；超时之后夹具关掉 Git HTTP 远端，仍在跑的用例体各报一条用例之间的未处理错误 `remoteUrlFor: startGitHttpRemote() must be awaited first`（`tests/helpers/gitHttpRemote.ts:150`，经该文件 `withFixture`）。条件：整片 `--workers=4`、种子 7511，与本机其他验证并发。同一候选、同一种子单跑该文件：首条相同，15 条全过（22 秒；各条 18～21 秒，用例并发、排队等槽位的时间也算进各自的 60 秒）；相近候选上的三组种子（7480、7490、7500）同一分片里该文件都过。不归 RFC-720（没有动任务准备的代码与这个用例）；未修，未重跑追绿。新的一点：一次慢的克隆会让并发的全部用例一起超时，之后的拆除再把仍在跑的用例打成另一种错误。
- **处置（2026-12-25，`60f5ebd9c`，只动用例）**：
  - **原因**：不是任务启动的回滚，也不是锁，是断言的等法。文件里七处 `await expect(…).rejects` 在 Bun 1.4.3 的嵌套事件循环里等（`docs/dev-gotchas.md`“`await expect(promise).rejects` 会睡到下一个定时器到期”）；文件自己开着本地 Git 服务，又没有定时器，就要睡到 Bun 的垃圾回收定时器，先一秒一次、约三十秒后三十秒一次，几次就到了 60 秒。
    超时之后用例体还在跑，夹具已经收场，才报出 `Failed to run the query 'ROLLBACK'` 或 `startGitHttpRemote() must be awaited first`，不要顺着它去查回滚或锁。
  - **证据**（Linux 容器，没有改用例）：把垃圾回收定时器推到 70 秒，旧文件单跑 `synchronous admission rollback…` 挂满 60 秒；在 `60b5ccb1e` 上同样做，超时之后报的就是当年那一句（`:391`，期望 `reject-after-source-freeze`，收到 `Failed to run the query 'ROLLBACK'`）。
    用 2026-12-18 记下的种子 7511，十五条全部挂满 60 秒，与那次一样；种子 3、4 还出了那次的 `startGitHttpRemote() must be awaited first`。什么都不动，那一条单跑也要 19 秒，改后不到半秒。
  - **修法**：七处改为先等出结果再断言（`expect(await rejectionOf(…))`）。同样的条件下七个种子（含 7511、61764）全过；让拒绝不发生、或换一个错误码，七处都照样红；三处按消息断言的比原来严（原来只要求包含）。独立检视通过。
  - **没有解释的**：上面 2026-12-10 那一条（`multipart uploads land before Task admission…` 读到空的 `worktreePath`，两秒就失败）不是等过了头；用那次的种子 61764 跑没有再现。**仍未处置。**

## 修重启与搬技能用例时看见的旧行为（2026-12-24，重启修复 `916d6ada7` 与 RFC-738，未处置，各自单独决定）

都是改动之前就有的；两次改动没有引入，也没有顺手改，因为改了使用者看得见。

- **一个节点的冲突等人处理时，别的顶层节点一结束，就把这份冲突里干净的那一半以自己的名义提交推送**（两种部署上实测过）。自动提交在每个顶层节点完成后提交工作树里的一切（`task-execution/engine/scope/runScope.ts:435`），不看有没有别的节点停在
  `conflict-human`；重启之后的补提交会看（同文件 `:177` 的 `leavesHalfAChange`）。
- **托管部署上，脚本节点可能重跑一次**（读码）：执行先结清（`task-execution/infrastructure/crewstation/taskScriptRunFamily.ts:323`），运行的结束随后才写。服务恰好在两步之间崩溃，下一次启动看到一次没做完的运行，执行却已经没有了。
- **取消一个停着的工作组任务，成员的卡片仍显示“进行中”**（读码）：停着的任务没有轮次在跑，取消只改任务、占用与运行三张表（`task-execution/infrastructure/taskCancelStore.ts`）；卡片由轮次收尾（`task-execution/engine/task/workgroup/workgroupTurns.ts:950`、`:1323`）。
- **同名的工作流，两处按名字找到的可能不是同一个**：启动时逐层展开调用的，取同名里 id 最小的；全量校验的取第一个被选中的（RFC-738 design §7）。
- **“这个技能能不能用”，两处看的不一样**（读码）：保存代理、启动任务看“就绪，而且本次启动复核过”（`resource-catalog/infrastructure/agentResourceInventory.ts:128`；启动时的校验经 `workflowValidationContext.ts` 取 `skills/skillRowReads.ts:19`）；工作流的全量校验还要求当前版本的内容在（`infrastructure/workflowValidation.ts:121`、`infrastructure/skills/skillContentAvailability.ts`）。
  内容在启动之后丢了的技能，校验说缺，启动放行，到节点准备技能时才失败。
- **技能文件的路径，两种部署收的不一样**（两种都实测）：单机收 `./b.md`、`x//c.md`，不收反斜杠；托管正相反，反斜杠当作 `/`。已有 `docs/a.md` 时，托管还能写出名叫 `docs` 的文件和 `docs/a.md/inner.md`，单机答没有说明的 `EISDIR`、`EEXIST`（500）。
  规则分别在 `platform/workspace/local/safePath.ts:14` 与 `resource-catalog/infrastructure/skills/databaseSkillTrees.ts:59`；统一成一份要先定按哪一份，可能让某些现在写得进的路径不再写得进。
- **旧版本留下的技能写入记录，处理它们的两段代码何时能退役**：旧 `skill_operations` 的恢复（`resource-catalog/infrastructure/skills/skillOperationRecovery.ts`）与旧 Intent 记录的前滚（`composition/intentApply.ts:88` 写着条件：没有部署会从 RFC-359 之前的版本直接升上来）。条件由发布支持的最低升级来源决定，等用户定。
  两段等的不是同一个版本：`skill_operations` 直到 v0.19.3 还在写（v0.19.3 已撤回；RFC-401 起不写，公开的版本里从 v0.20.0 起），所以前一段要等最低支持到 v0.20.0；后一段等的是 RFC-359 合并引擎，v0.19.1 起就有。定在 v0.20.0，两段都能删。
- **`config.json` 里收下却没有人读的键，还有三个**（读码，2026-12-24；与上文 B95 第 1 条的 `largeOutputThresholdBytes` 同类）：`memoryInjectionBudget`（RFC-041 说管理员能改每个范围注入多少记忆，读它的那条线从未接上，一直用默认值）、`gitFetchOnReuse`（RFC-024）、
  `scriptEnvTtlDays`（RFC-253，环境目录的回收从未接上，见上文 RFC-253 那条）。填了都没有效果，也没有提示。

## `rfc287-t13-deferred-prep` 的两个用例偶发红（2026-12-24，本机一次、CI 一次；是用例的时序，已修复于 `7ba9bd006`，2026-12-25，只动用例）

- **现象**：两个用例都等一个任务失败，再让启动清扫去收它，清扫没有看见它。“不传 retryRepoPrep 时退回跳过”：`expect(r.skipped).toContain(id)` 收到空数组（`packages/backend/tests/rfc287-t13-deferred-prep.test.ts:1712`，130 毫秒，本机整批守卫并行时一次）；
  “传了 retryRepoPrep 时改重跑准备”：`expect(prepped).toContain(id)` 收到空数组（同文件 `:1761`，762 毫秒，CI run 51637201227 的后端分片 1/4，那次提交只改了文档）。都不是到了时限，单独跑都过。
- **原因**：`b08f65776`（2026-12-23）起，启动清扫只收执行归属已释放的任务（`task-execution/infrastructure/taskRecoveryOperations.ts` 的 `listAutoResumeCandidates`）。用例的 `settle`（同文件 `:116`）只等任务行变成 `failed`，
  归属的释放在它之后才写；机器慢的时候，清扫赶在释放之前，就看不见这个任务。产品不受影响：启动时先收上一个进程的归属，再清扫。
- **证据**：把释放推迟 300 毫秒，两个用例三次都红；`settle` 多等一步“没有归属，或归属已释放”，两个用例三次都绿。
- **改法**：`settle` 加上这个条件。CI 上再红，按本条归因。
- **处置（2026-12-25，`7ba9bd006`）**：`settle` 要等到任务已结束、并且没有归属或归属已释放；等不到时把归属的状态写进报错。“不传 retryRepoPrep”那条先把归属改回占用，核对 `settle` 确实不返回，再放开。清扫的断言没有动。
  验证：合到主干之前，在产品里把释放推迟 300 毫秒，旧用例两条都红（空名单），新用例全过；去掉归属条件，用例红。合到主干之后，整个文件在 macOS 与 Linux 上（SQLite）通过。上文的行号是修复之前的。

## RFC-294 扩展性评估时看见的两处界面缺陷（2026-12-24，读码；两处都已修复于 `56b7d7de8`，2026-12-25，RFC-740；归处见 RFC-294 plan §9.1 第 2、3 项）

都是读码得出的，登记时没有在界面上点过；都不是评估引入的。证据见 `design/RFC-294-backend-layered-target-architecture/review-2026-12-24-extensibility.md` 发现 12、13。

- **连接对话框向按边命名输入的节点连线，提交按钮一直不可用**。目标是 script、code-host-call、call-workgroup 时，`genericCompatibility` 只把 agent-single、output 与三种 wrapper 判为 compatible，
  其余去查目标声明的输入端口（`packages/frontend/src/lib/workflow-connection-plan.ts:456`）；这三种节点的输入按边命名、不声明（`packages/shared/src/nodePorts.ts` 里它们的 `dataInputs` 为空），于是恒得 unknown，
  而对话框要求 compatible 才能提交（`packages/frontend/src/components/workflow-editor/ConnectionDialog.tsx` 的 `canSubmit`）。拖线不受影响：落点策略 `namedInputDropPolicy` 认这三种。
  call-workflow 作目标时同样得 unknown，原因不同：它的输入是被调工作流声明的端口，是封闭的，判定时没有把被调工作流交进去，取到的是空端口；“在边上插入步骤”也要求 compatible，这几种同样被拒
  （这两点是三路只读 subagent 读码得出的，动手前先核）。RFC-199 design 的原意是动态输入不因声明为空而误判。
  根因是“输入按边命名”这件事在前端手写了三份名单（拖线、对话框、改名），互不一致。改的时候两种分开：按边命名的三种接受任意名字，call-workflow 按声明的端口判。
  **处置**：已由 RFC-740 修（`design/RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md` §1）。要先核的两点已核，成立。四种节点的输入端口由谁命名，现在只写在 `packages/shared/src/nodePorts.ts` 的 `INPUT_PORT_POLICY` 一处，
  拖线、对话框、“在边上插入步骤”与边检查器的改名共用。按边命名的三种接受任意名字；call-workflow 从子工作流声明的输入里选，列不出或没有声明时写明原因、不能提交。
  编译出来的程序在 Chromium 里逐条走过（中英两种界面），四种节点在对话框与边检查器里都可用，在接到它们的边上都能插入步骤；还没选子工作流的工作流调用仍不能作为插入的那一步。用例在 `connection-dialog.test.tsx`、`workflow-edge-insertion.test.ts`、`workflow-transition.test.ts` 与 `input-port-policy-surfaces.test.ts`。
  还剩的限制（端口叫 `questions` 或 `answers`、原因是英文）另见文末各自的条目。上面引用的行号是修之前的。
- **根是能力模板的资源包，导入成功后“打开”按钮没有动作**。可打包的资源有七类（`packages/shared/src/schemas/resourceAcl.ts:75`），导入对话框的跳转只处理六类、没有缺省分支
  （`packages/frontend/src/components/ResourcePackageImportDialog.tsx:112`），刷新的列表也只有六类。影响小：前端没有能力模板的详情页。改法是没有目的页就不显示按钮，名单按可打包类型穷尽。
  **处置**：已由 RFC-740 修（`design/RFC-740-closed-set-exhaustiveness-and-editor-fixes/design.md` §2）。七类各自刷新哪些数据、有没有页面可开，写在 `packages/frontend/src/lib/resource-package-surfaces.ts` 的一张表里，少一类编译不过。
  能力模板没有页面：不显示“打开”按钮，也不自动跳转；导入前的提示改为请用户在导入报告里核对；根选“复用”时报告里多一行写出它的名字。
  编译出来的程序在 Chromium 里走过导入（中英两种界面），用例在 `rfc271-import-dialog.test.tsx` 与 `resource-package-surfaces.test.ts`。上面引用的行号是修之前的。

## 运行观测：事务里唤醒投影排空循环，SQLite 上偶发一条误导人的 ERROR（2026-12-24，RFC-731 集中验证时顺带看到；已修复于 `063bd8bc4`）

- **现象**：单机、SQLite。守护进程日志偶发 `ERROR [run-observation] run observation background work failed`，错误是 RFC-359 的 `CrossContextTransactionError`
  （`a statement was executed while an explicit transaction is open on this client from another async context`）。升级演练（v0.20.1 → 新程序，升级后第一次启动）里，
  未改动的主干 `81742f7fc` 自编程序 20 次出现 10 次，RFC-731 的候选 13 次出现 9 次，看过的几次都紧跟在反问自动派发的两条 INFO 之后。演练本身都通过，它不查这条日志。
  已发布的 v0.20.1 的二进制里就有这段代码。
- **根因**（读码，另由一名只读检视者独立复核；当时没有实跑复现，2026-12-25 已用用例与演练复现，见处置）：`marks.mark(change, reason, tx)` 带着调用方的事务时也无条件唤醒投影排空循环
  （`packages/backend/src/modules/run-observability/application/projection/marks.ts:74-80`）。循环的续体与事务体排在同一条微任务队列里：循环醒来先刷提示
  （`application/projection/jobs.ts:543` → `marks.ts:177-191`），发出一条事务外的读（任务的祖先，`packages/backend/src/modules/task-execution/infrastructure/processTaskFacts.ts:954-960`），
  这时调用方的事务还没提交，被 `guardForeignStatements` 打掉。带 `tx` 的生产调用方只有一处，`packages/backend/src/modules/run-observability/composition/runObservation.ts:431-436` 的 `markTasks`（写这条时在装配根的 `markStatistics` 里，RFC-739 搬了过来），
  它在提交之后已经唤醒了一次，事务里那次是多余的。属 `docs/dev-gotchas.md`「SQLite 统一事务的『旁观者』」一节讲的那一类；错误文案里“事务体 await 了非数据库操作”
  对本例不成立（全日志没有 `[db-tx] … yielded` 记录）。
- **后果**：不丢数据。失败的提示 id 全部放回（`marks.ts:200-204`），合并器 100 毫秒后再刷；开着的那笔事务照常提交。演练留下的备份库里全部 6 个单元
  `dirty_seq = projected_seq`、`failures = 0`。页面上看不出来，只是日志多一条 ERROR。同一处提前唤醒若撞上每 60 秒的 sweep 或每分钟的年龄复核，那一轮顺延
  （读码推断，没有见到）。PostgreSQL 上没有这个守卫，不报错；但提前唤醒时标记还没提交，可能白认领一轮。
- **触发条件**：循环空闲，有带任务 id 的 transition 提示还没刷（发这种提示的写点不多，如 `packages/backend/src/modules/collaboration/infrastructure/clarifyAnswerWrite.ts:229`），
  几十毫秒内又有一次持久事件置标记。与升级无关；演练里常见，只是因为它启动后马上走反问派发。平时的频率没有统计。
- **建议的修法**（2026-12-25 已照此实现，见处置）：`marks.ts` 里只在自己开事务时唤醒（`if (tx === undefined) deps.wake()`），并在 `MarkCommands.mark` 与
  `application/projection/participants.ts` 的注释里写明“带 tx 时不唤醒，由调用方提交后唤醒”；`docs/dev-gotchas.md` 那一节补一条“带 tx 的写口不得唤醒本进程的闩”。
  不要吞错误、降日志级别或把后台的读包进事务。复核者另指出：不要顺手把 `jobs.ts:368` 的 `lastSweep` 挪到 sweep 成功之后，sweep 持续失败时认领会一直轮不到。
- **回归用例**（2026-12-25 已写，见处置）：`packages/backend/tests/rfc633-projection-pipeline.test.ts` 加一条合同用例（带 `tx` 置标记，事务体内、提交后、回滚后唤醒次数都是 0；不带 `tx` 是 1），
  两个引擎修复前都应红；`packages/backend/tests/rfc633-projection-jobs.test.ts` 加一条行为用例（循环停在闩上时，在事务里带 `tx` 置标记并再发几条语句，提交后唤醒，
  断言没有上报错误、单元被认领），用真实的合并器与带任务 id 的 transition 提示。
- **归属**：相关代码都出自 RFC-633（`47283934d` 起）。2026-12-25 用户答复「修」，指定本会话修。
- **处置**（2026-12-25，已修复于 `063bd8bc4`）：
  - **改动**：`marks.ts` 只在没有带 `tx` 时唤醒（`if (tx === undefined) deps.wake()`），生产代码就改这一处判断；`MarkCommands.mark` 与 `participants.ts` 的注释写明“带 `tx` 时不唤醒，由调用方提交后唤醒”；
    `docs/dev-gotchas.md` 的旁观者一节补了一条。`markStatistics` 原有的提交后唤醒没有动，`jobs.ts` 没有动。
  - **用例**（都加在既有文件里）：合同用例（`packages/backend/tests/rfc633-projection-pipeline.test.ts`）——带 `tx` 时事务体内、提交后、回滚后唤醒都是 0 次，不带 `tx` 是 1 次，且唤醒那一刻标记已经在库里。
    行为用例（`packages/backend/tests/rfc633-projection-jobs.test.ts`）——真实的提示合并器、循环与存储，循环停着、有带任务 id 的 transition 提示没刷时，在事务里置标记并再发几条语句，断言没有上报错误，提交并唤醒后两个单元都投影。
    源码规则（`packages/backend/tests/rfc633-statistics-bootstrap-bindings.test.ts`）——`packages/backend/src` 下每一处 `markTasksInTx` 调用：事务要 await，提交之后同一函数里要有唤醒，事务回调里不得唤醒；一处调用都找不到也红。
    规则按名字与语句顺序判断，不钉文件名，调用连同唤醒搬到别的文件仍然绿。它看不到的写法（事务与唤醒之间提前 return、唤醒的是别的作业、回调里没有 await 置标记、用下标或变量间接调用）写在用例上方的注释里。
  - **修复前确实红**：把无条件唤醒放回去，SQLite 上合同用例与行为用例都红（行为用例收到的就是 `CrossContextTransactionError`；合同用例里事务体内唤醒了 1、2 次，提交后 1 次，回滚后 2 次）；
    PostgreSQL 上只有合同用例红，那里没有这个守卫，行为用例只说明提交后两个单元都投影了（空闲轮询也能做到），用例的注释照实写了。
  - **植入故障**（两轮，各由独立的复核者做）：第一轮 10 类抓到 6 类，漏了 4 类——不带 `tx` 时先唤醒后写、去掉行为用例里提交后的唤醒、删掉 `markStatistics` 提交后的唤醒、把那次唤醒挪进事务回调。
    补了“唤醒时标记已入库”的断言与源码规则之后，第一、三、四类都红（先唤醒后写在两个引擎上各 20 次全红）。第二类说明行为用例证明不了“提交后的唤醒是必需的”（不唤醒，空闲轮询 1 秒后也会投影）：
    改的是那条用例的注释，不再这样说；这件事由源码规则守着。第二轮对着源码规则试了 34 种写法（故障与合法写法都有）：该红而没红的 5 种，就是注释里写明看不到的那几种；
    合法却被判红的 10 种今天的代码里没有，报错里写了怎样改写。
  - **实跑对照**（升级演练 v0.20.1 → 自编程序，SQLite，本机，一次一个，先后顺序逐轮对调）：不改时间参数时区分不开——未修 30 次里 1 次出现这条 ERROR，修复后 30 次里 0 次；
    上面“20 次出现 10 次”的比例这次没有重现（负载 36～171，提示到投递的间隔 44～987 毫秒，多数长过合并器的 100 毫秒）。
    于是两边都把提示合并器的周期由 100 毫秒改成 10 分钟（`packages/backend/src/platform/background/daemonCadence.ts` 的 `observationHintMerger`），让“提示还没刷”一直成立，其余不动：
    未修 20 次里 14 次出现，修复后 20 次里 0 次（单侧 Fisher 精确检验 p = 1.7e-6）；40 次演练都通过，候选日志里没有别的 ERROR 行，备份库里 6 个单元都是 `dirty_seq = projected_seq`、`failures = 0`。
    另用带日志行的程序两边各跑 8 次，确认修复后的一侧不是没碰上窗口：未修碰上 7 次、7 次都报；修复后碰上 6 次、一次没报，每次在事务里置标记之后 1 毫秒内循环就开始下一轮（提交后的那次唤醒都到了）。
  - **其余验证**：三份用例文件 68 例在 SQLite 与 PostgreSQL 17 上都过（macOS 与 Linux 容器，多个种子）；其中一次 SQLite 运行红了一例，是下面另记的 `rfc633-projection-jobs` 旧用例的间歇红，这次没有碰它。
    RFC-633 其余的用例文件加 5 份相关文件共 41 份、`rfc633-scale-and-load` 在两个引擎上都过；15 份录制套件 SQLite 全过，PostgreSQL 上 3 份各红一例，未改动的代码同样红（下面另记一条）；
    类型检查、lint、格式、`lint:promises`、`depcheck` 通过。
  - **没有量的**：不改时间参数时平时多久碰上一次（只有 1/30 对 0/30 这一组数）；演练没有在 PostgreSQL 与 Linux 上跑；没有启动整个守护进程长时间观察。
  - **上库之后**：推送 CI（run 51795023174，头提交 `b2c5da138`）走完整一档，全部通过：后端四个分片、真实 PostgreSQL 一格、三个系统的端到端、构建与静态检查。
    三条新用例在分片里跑的是 SQLite。完整档的 PostgreSQL 一格只跑固定的一组文件，不含 RFC-633 的，所以 PostgreSQL 上的依据仍是上面本机的运行
    （连 PostgreSQL 17：实现者、复核者各在 macOS 上跑过，上库前本会话又在 Linux 容器里跑一轮）；每天一次的后端夜跑两个引擎都跑，会跑到它们。

## 旧位置的变更导读何时能退役（2026-12-24，RFC-731，未处置，条件等用户定）

- **现状**：RFC-731 起，变更导读存在 `change_narratives` 表里，旧位置只读不写。读它的两小段还在：单机的 `structural-diffs/<任务>/narrative-task.json`（`packages/backend/src/modules/workspace-insight/infrastructure/local/fileCodeReviewArtifacts.ts`）
  与托管的 `code-review` 导读对象（`packages/backend/src/modules/workspace-insight/infrastructure/crewstation/objectCodeReviewArtifacts.ts`），都叫 `readLegacyNarrative`，条件也写在端口的注释里。
- **条件**：支持的最低升级来源已经带这张表。删之前先把没有重新生成过的旧导读搬进表一次，否则它们从此看不到。
- **为什么现在不能删**：没有声明过最低升级来源。发布登记（`packages/backend/tests/fixtures/release-upgrade/releases.json`）里从 v0.1.0 到 v0.20.1 的 82 个版本都算在内，没有一个带这张表。与上文“旧版本留下的技能写入记录”是同一个条件，等用户定。

## 记忆蒸馏的失败摘录取的是错误输出的开头（2026-12-24，RFC-731 实现门顺带看到，未处置）

- **现状**：蒸馏失败时存下的摘录与错误信息从 `stderrTail` 的开头截：`packages/backend/src/modules/memory/application/distill/memoryDistiller.ts` 的 `clipAndRedactStderr(result.stderrTail, 2048)`
  与 `result.stderrTail.slice(0, 400)`。程序先打一段日志、最后一行才是失败原因时，摘录里看不到原因。
- **与 RFC-731 的关系**：RFC-731 把共用的系统代理运行改成留错误输出的结尾（`packages/backend/src/modules/task-execution/application/systemAgentRun.ts`，原来留的是最前面的 8 KiB，字段却叫 tail）。
  错误输出不超过 8 KiB 时蒸馏看到的内容不变；超过时，它以前显示整段输出的开头，现在显示“最后 8 KiB 的开头”，两种都未必含最后一行。
- **改法**：两处改成取末尾（同仓的先例：`packages/backend/src/modules/event-center/application/customObserverProgram.ts` 的 `slice(-2_000)`），摘录的“已截断”说明跟着改，补一例“长日志在前、原因在最后”。属 memory 模块，RFC-731 没有动。

## `rfc370-restart-continues-workgroups` 的托管崩溃交接一例在 CI 上间歇红（2026-12-25 首见，一天三次运行里红两次；是用例的时序，已修复于 `2d11e99f6`，只动用例）

- **现象**：`Backend tests (ubuntu-latest shard 2/4)`，SQLite，`hosted, a crash or a hand-over to a new release > a member goes on reading the message that woke it`
  在 620 毫秒时失败。报错来自场景助手自己的检查 `this daemon leaves the task to a person`（`packages/backend/tests/helpers/hostedRestartScene.ts:470`）：
  接手的服务做完恢复之后，没有把这个任务列为自动继续。同一文件里 SQLite 的其余用例都通过，同一条用例在“托管、正常停止”一组里也通过。
- **同一天又红一次**：后端夜跑 run 51754894699 的分片 15/16，同一例，仍只在 SQLite 上（347 毫秒），PostgreSQL 的那一例通过。两次失败之间，`1021757e7` 的推送 CI（run 51753100642）里它通过，用了 922 毫秒；
  RFC-731 之前最后一次（run 51664417107）是 954 毫秒。失败的两次都比通过时快：接手的一方很早就判定这个任务不自动继续。
- **这一天有什么不同**（有没有关系没有证据，见下）：此前它在推送 CI 的分片 1/4 里跑，大约七次都过。RFC-731 新增了用例文件，排在后面的文件都换了分片（`docs/dev-gotchas.md`「增删测试文件会让排在后面的所有文件换分片」），
  它换到分片 2/4，同进程的邻居与 CPU 争用都变了。两次失败时排在它前面的文件没有共同的一个（推送那次是 `rfc154-runtime-config-dir`，夜跑那次是 `memory-service`），看不出是某个邻居留下的状态。
- **归因**（读码与本机对照；根因见下）：这份用例与助手是 `916d6ada7`（2026-12-24）加的。RFC-731 的提交 `2c4a96ca8` 没有改任务恢复、工作组、执行权租约的任何文件；
  它对 `bootstrap/` 只加了一个启动步骤，而这个场景不走生命周期程序（助手直接调 `bootExecutionRecovery`）。本机 SQLite 上，`2c4a96ca8` 的内容与它动工前的基线各跑 6 遍，这一条都通过。
- **根因**（两名只读调查者各自在拷贝里确定性复现，第三名逐条反驳后确认；仓库没有改）：用例只等队长那一轮的运行记为 `done` 就让第一个服务失去执行权
  （`packages/backend/tests/rfc370-restart-continues-workgroups.test.ts:300-302`；`runIs` 只看状态，`packages/backend/tests/helpers/restartWorkflows.ts:54-59`）。
  `done` 之后第一个服务还要取快照、登记并结算“合并”（`packages/backend/src/modules/task-execution/engine/kernel/merge.ts`），再登记并结算“清理隔离目录”
  （`packages/backend/src/modules/task-execution/engine/kernel/isolationCleanup.ts`）；`loseLease()` 不停也不等这些步骤（`packages/backend/tests/helpers/hostedRestartScene.ts:477-480`）。
  下一个服务的恢复在 prepare 里撤销旧归属（`packages/backend/src/modules/task-execution/infrastructure/taskExecutionRecovery.ts:108-114`）。撤销若落在合并或清理“已登记、没结算”之间，
  finalize 把那一步记成结果不明，并写一条要人来定的决定（同文件 `:208-223`），`waitsForDecision` 为真，任务不进自动继续的名单
  （`packages/backend/src/modules/task-execution/infrastructure/crewstation/bootRecovery.ts:324-328`），场景助手抛错。任务状态、等待中的运行、冲突扣留都不是原因。
  失败更快，是因为在 `start()` 就抛错，后面的续跑与等待都没有走。
- **复现**（SQLite，托管崩溃一组，只改拷贝里的用例与诊断输出）：不改时机，通过。用场景自带的 `holdCommand` 把第一个服务按在 `merge` 或 `discard` 上再交接，每次都以同一句报错失败，
  库里是 `isolation-merge` 或 `workspace-cleanup` 的结果不明，加一条 `requires-actor` 决定。按在合并登记之前（`snapshot`），或等清理结算之后再交接，通过。
- **CI 上那两次断在哪**：两份日志里，失败那一例的队长一轮都以 `workgroup host-node run failed … BEGIN IMMEDIATE` 收场，即场景收场关库时它还没走出快照与合并；清理失败写的是另一句。
  所以推断两次都断在合并窗口（日志没有直接打印步骤的状态）。
- **是测试场景的问题**：交接的时刻没有钉住，却断言任务自己继续。产品在合并中途被交接时把任务留给人放行是有意的（`design/RFC-370-crewstation-hosted-deployment/status.md:310`，
  同一份用例里 “ends at the merge / discard of a turn” 两例断言的就是它），代理的工作不丢。
  **更正（2026-12-25）**：本条最初把清理中途也算作托管部署会留给人的窗口，不对。清理这一步只有 SQLite 的执行绑定登记
  （`packages/backend/src/modules/task-execution/composition/taskExecutionBinding.ts:19-41`，由 `packages/backend/tests/rfc370-isolation-cleanup-context.test.ts` 锁住）；
  PostgreSQL 上不登记，交接落在清理中途时没有结果不明的步骤，任务自己继续（实跑）。托管部署的装配只接 PostgreSQL
  （`packages/backend/src/modules/system-operations/composition/crewstationDeployment.ts:128-136`，读码），所以真实的托管部署上只有合并窗口要人放行。
  CI 上红的是测试里才有的“托管场景 + SQLite”组合；PostgreSQL 上这一例只可能败在合并窗口。
- **还有一条路会得到同一句报错**（复核者把时间撑开后 3 次都复现；CI 那两次不是它）：旧服务在下一个服务的 prepare 与 reap 之间撞上已被撤销的归属，它自己的收场把成员还在平台上跑的那次执行
  关成结果不明并写下决定（`packages/backend/src/modules/task-execution/infrastructure/taskDriverRelease.ts:119-142`）。
  **是场景的缺口，不是产品的行为**（2026-12-25 查清）：真实部署上每笔写事务先过写库屏障（`packages/backend/src/platform/persistence/postgresqlDatabaseClient.ts:143-151`），
  本实例已知失去执行权、或控制行写着别的持有者时拒绝（`packages/backend/src/modules/system-operations/infrastructure/crewstation/databaseWriteBarrier.ts:85-99`，
  装配在 `packages/backend/src/modules/system-operations/composition/crewstationDeployment.ts:131-158`）；接手的一方取得执行权之后才做恢复
  （`packages/backend/src/bootstrap/executionInitialization.ts:56-60`）。所以 prepare 之后旧服务的写都被拒，那一笔写不进去。
  在一次性拷贝的场景里装上真实的屏障（PostgreSQL，时间窗照样撑开）：不装，同一句报错；装上，通过，旧服务的写被拒 6 次。
  当时场景没有补：屏障挂在 PostgreSQL 的客户端上，而场景里前后两个服务与用例共用一个库句柄，SQLite 的客户端也没有这个口子；要补得给每个服务单独造句柄，不小，也不全忠于生产。
  同类的还有一处：旧服务的归属心跳每 15 秒一次（`packages/backend/src/modules/task-execution/infrastructure/taskExecutionModule.ts:19`），`loseLease()` 不停它；
  它若正落在接手者恢复的中途，旧服务同样自己收场、报同一句错（在 prepare 与 reap 之间停 20 秒能复现，停 5 秒不能）。平时那一段很短，旧服务也要先活满 15 秒，
  而这几例在 Linux 上只要一到三秒，所以碰不到。这两处是场景原有的，这次的修复没有带来也没有消除。
  **已补**（2026-12-25，由加这个场景的会话做）：每个服务拿到自己的一份库句柄，是包在同一个库外面的一层（`packages/backend/tests/helpers/hostedRestartScene.ts` 的 `databaseOfService`）。
  失去租约后，写与新开的事务报 `execution-standby` 那个错误，已经开着的事务照常结束，读不受影响，两个引擎都这样。把撤销与接手之间撑开 400 毫秒，没有屏障 5 次红 5 次，有屏障 5 次都过；
  撑开 20 秒让心跳落在中间，没有屏障红，报的就是那一句，有屏障通过。所以心跳不用停：生产里它也不停，只是写不进去。
- **改法**（2026-12-25 已做，只动 `packages/backend/tests/rfc370-restart-continues-workgroups.test.ts`，产品代码与场景助手没有动）：
  1. 这一例在 `runIs(f, LEADER, 'done')` 之后，再等队长那一轮真的收完——`outputs(f, LEADER)` 变空，即房间收走了它的回答，在合并与清理之后——再交接。原有断言不变。
     只等 `mergeState` 不够：合并成功后立刻交接，仍败在清理。
  2. 崩溃一组补两例，把原来碰巧撞上的窗口钉住：旁边有成员在读消息，分别按住队长的 `merge` 与 `discard` 再交接。合并一例两个引擎都由人放行；
     清理一例 SQLite 由人放行、PostgreSQL 自己继续。两例都断言成员仍是原来那次执行、读到那条消息、回答在房间里只出现一次、没有人被重新问。
  3. 同一份文件里还有一处同样的竞争，是把合并与清理整体放慢、跑整份文件查出来的：`untilMembersMeet` 只等第一名成员的改动进了任务，没有等它那一轮收完（清理之后卡片才记 done）。
     只把清理放慢 400 毫秒，崩溃组的 “what a member reported while its change was being merged reaches the leader” 3 次都红，不放慢 3 次都过；改成再等它的卡片记 done。
     改后把合并、清理各放慢 400～2500 毫秒，整份都过；崩溃组其余用例逐例读过，没有第三处。
  4. 复核后再补一例（`01849b9e2`），把队长收尾的那次快照也钉住：按住 `snapshot` 再交接。这个窗口里没有结果不明的步骤，接手的服务重取快照并合并，自己继续，两个引擎都一样。
     用例断言交接那一刻队长的运行是 `done` / `isolating`（按到的确实是收尾的快照，不是更早的），成员仍是原来那次执行并读到消息，回答只出现一次，没有人被重新问，队长写的文件进了任务。
     旧服务被按住的那次快照到用例收场才放行：两次快照把结果钉在同一个 git 引用上（引用名由任务与运行的 id 决定，`packages/backend/src/modules/source-control/infrastructure/local/nodeIsolation.ts:565-566`），
     同时写可能有一方被拒（读码；复核者在两个引擎上各同时放行一次，没有相撞）。
  没有加睡眠或重试，没有放长时限，`start()` 里的检查还在。
- **验证**：整份 43 例全过——macOS SQLite 5 次、Linux 容器 SQLite 3 次、PostgreSQL 17 两次（用例进程在 Linux 容器里）；独立复核者另各跑一次。
  确定性的对照：从“该步已登记”起按住 1.5 秒与 10 秒，有新等待三组都过；去掉新等待，崩溃组必红，报的就是那一句。
  复核者植入 7 类故障，起作用的 6 类里新增两例抓到 5 类（任务不再留给人、成员有了第二次执行、回答写两遍、接手者不认队长留下的回答、旧服务的写不再被拒）；
  没抓到的一类（接手时补完快照与合并必然失败）由 `packages/backend/tests/rfc370-v3-interrupted-merge-recovery.test.ts` 抓到。
  没有做到的：本机 macOS 直连 PostgreSQL 的整份运行在负载 100 以上时撞 60 秒的用例时限（同两例在未改动的拷贝与改后的拷贝上用时相同，16～18 秒）；真实的托管部署没有验证。
  **上库之后**：`2d11e99f6` 的推送 CI（run 51784564342）通过。那次只改了一份用例与文档，CI 按变更范围只跑定向一档：这份文件在两个引擎上各 43 例全过，原来红的那一例 SQLite 396 毫秒、PostgreSQL 780 毫秒；全量分片没有跑。
  **快照一例**（`01849b9e2`）：整份 44 例在 macOS SQLite、Linux 容器 SQLite、PostgreSQL 17 上都过（实现者与复核者三种环境都跑过，上库前本会话又在 macOS SQLite 与 PostgreSQL 17 上各跑一次）；单跑这一例 8 次都过，6～19 秒。
  复核者植入 7 类故障：补做快照与合并必然失败、任务留给人、成员有了第二次执行、回答写两遍、队长被重新问，这一例在两个引擎上都红；补做合并时丢掉队长的改动却仍记为已合并，加了“队长写的文件进了任务”的断言之后也红（两个引擎）。
  这一例守不住的一类是旧服务的写不再被拒：它的快照到收场才放行，看不到旧服务在快照之后接着做；那一类由合并一例守着。
  `01849b9e2` 所在的那次推送 CI（run 51795023174，完整一档）通过：这份文件在分片里跑的是 SQLite，快照、合并、清理三例都过（997、934、781 毫秒）。
  完整档的 PostgreSQL 一格不含这份文件，所以快照一例在 PostgreSQL 上的依据是本机的运行，合并与清理两例另有 `2d11e99f6` 那次定向档的两个引擎；后端夜跑会在两个引擎上跑到。
- **没有确定的**：换分片有没有关系：约 8 次通过之后 3 次里红 2 次，纯属碰巧的机会约 7%，CPU 争用变了只是推测。各窗口在 Linux 上的实际长短。
  （原先列在这里的“PostgreSQL 会不会同样失败”已有答案：合并窗口会，清理窗口不会，见上。）
- **处置**：2026-12-25 用户指定本会话修。已修复于 `2d11e99f6`，快照一例在 `01849b9e2`，没有靠重跑追绿。此后这一例再红，不属于本条的原因，重新归因。
- **另一处没有查的**（补快照一例时提出）：真实的托管部署上，被替换的实例已经发出的快照命令，会不会与接手实例对同一运行的快照同时执行、在同一个 git 引用上相撞。
  用例避开了它（旧快照到收场才放行）。本仓发命令的一侧与平台执行命令的一侧都没有读。
  **待办**（没有 owner，等用户指定）：查平台对同一棵开发树的命令是否串行；不串行的话，接手者的快照被拒之后任务怎样收场。
- **顺带看到**：Linux 上崩溃一组三个“正在合并时交接”的用例各约 16.5 秒，同名的用例在另两组只要两三秒（`916d6ada7` 起就这样，不是这次带来的）。
  读码：场景里前后两个服务共用同一份任务写锁登记（`packages/backend/tests/helpers/executionPermits.ts:4`，经 `packages/backend/tests/helpers/eachProviderTaskExecution.ts:450`、`:691`；
  每个服务都由 `packages/backend/tests/helpers/hostedRestartScene.ts:393` 建），生产里每个守护进程一份（`packages/backend/src/modules/task-execution/engine/kernel/permits.ts:7`）。
  日志里接手的一方总在旧服务的心跳被拒（15 秒）之后才往下走。两者合起来能解释这 15 秒：接手的一方在等旧服务还握着的那把锁；没有插桩证实。
  只影响这份用例的用时（两个引擎合计约一分半钟），不影响结果，真实部署上两个服务不在同一个进程里。
  **待办**（没有 owner，等用户指定；与上面那条场景的待办可以一起做）：场景给每个服务各建一份登记，再看这三例是否回到两三秒。

## 运行观测：`rfc633-projection-jobs` 的“停在半路把剩下的交还”一例间歇红（2026-12-25，本机与本机的 Linux 容器；是用例的时序，已修复于 `632f4f292`，只动用例；产品上可选的修法 2 没有做）

- **现象**：`packages/backend/tests/rfc633-projection-jobs.test.ts:844` 的 `stopping in the middle of that hands the rest back instead of leaving it claimed`，SQLite。失败在投影调用清单的断言（`:869`）：
  期望 `[[a,b,c],[a]]`，实得多一项 `[b,c]`。未改动的代码上，一名调查者 macOS 整份文件 10 次红 2 次、Linux 容器 20 次红 5 次；另一名用同样的代码 macOS 32 次、Linux 24 次都没有红，
  单跑这一例 60 遍红 1 次。比例随机器状态变，不是固定概率。PostgreSQL 上自然运行 18 次没有红过，按住时序才红。两名调查者见到的 8 次自然失败都在这一处、都是这个差异；同文件其它用例没有红过。
- **原因**（一名调查者确定性复现，另一名换一种按法独立复现并逐条复核）：测试世界用两个工人的预算。一个工人认领 `[a,b,c]`，整片失败后逐个投影，停在 `a`；这时另一个工人的认领已经发出、还没读库。
  用例看到两次投影调用就 `stop()`。`a` 结束后第一个工人见到在停止，把 `b`、`c` 交还（`packages/backend/src/modules/run-observability/application/projection/jobs.ts:504-512`）；
  另一个工人的认领这时才读库，`b`、`c` 空闲（`packages/backend/src/modules/run-observability/infrastructure/projection/projectionStore.ts:593`），被它领走；认领返回之后不再看是否在停止（`jobs.ts:547-575`），于是多投影一片。
  决定红绿的是“迟到的认领读在交还之后”，不是“停止时有认领在途”：让它在交还之前读完，每次都绿。把迟到的认领按到交还之后，SQLite 6/6、PostgreSQL 3/3 红，都多出 `[b,c]`；
  停止前先等两个工人的认领都返回，macOS 10/10、Linux 5/5 绿；只用一个工人，10/10 绿。
- **是用例的问题**：它没有钉住停止的时刻，却断言投影调用恰好两次。停止之后不再发新的认领，每个工人至多一笔在途，所以最多多出这一片；其余断言（交还的参数、认领清空）在这个次序下仍成立。
- **真实守护进程上**（读装配代码，加真实循环与真实存储的探针用例；没有启动真实守护进程）：工人数跟着数据库引擎走（`application/projection/projection.ts:217`、`jobs.ts:71-87`）：
  PostgreSQL 两个，SQLite 一个；托管部署必为 PostgreSQL（`packages/backend/src/bootstrap/crewstation.ts:303`）。所以这个次序在 PostgreSQL 上会出现，SQLite 上不会。
  停止在时限内做完时，用户看不到差别：迟到的那一片在 `stop()` 返回之前要么写完，要么再次交还（两个引擎，真实投影器与真实写入）。
  **有一种少见的坏结果**：关闭守护进程时每个作业只等 10 秒（`packages/backend/src/bootstrap/daemonLifecycleProgram.ts:142-147`、`packages/backend/src/bootstrap/daemonProviderRuntimeSession.ts:300-308`）。
  迟到的一片若拖过上限，已经交还的单元又成了“已认领”，下一个实例启动时领不到，要等 120 秒的租约过期（`jobs.ts:29`；用 1.5 秒的上限代替 10 秒，两个引擎都跑出来了）。
  要同时撞上“共用读取失败、正好在停止、有迟到的认领、那一片又慢”，应当少见（推测，没有量）。数不丢，标记还在；受影响的至多是那一片（最多 200 个单元），这些任务的统计最多迟约 2 分钟，
  落后超过 30 秒时页面显示“统计延迟”（页面行为只读了代码）。
- **顺带看到的另一种留下认领**（与这个次序无关）：托管部署失去执行权之后写入一律被拒
  （`packages/backend/src/modules/system-operations/infrastructure/crewstation/databaseWriteBarrier.ts:85-99`），交还也写不进，当时在途的片都留在“已认领”，同样等 120 秒租约
  （PostgreSQL，装上真实的写屏障，4 次都如此；执行权状态是手工置的）。进程被杀、交还那一笔写失败时也一样。没有判断这要不要改：统计最多迟约 2 分钟，换实例时本来就有停顿。
- **修法**（都没有落到仓库里）：
  1. 用例（建议做）：`stop()` 之前先等两个工人的认领都已返回、没有在途的，原有断言不变，约 6 行。同时必须加一例：强制出迟到的认领，断言 `stop()` 返回后 `b`、`c` 已写、认领为空。
     只改等待不够——植入“停止时直接丢下领到的单元、不交还”，改后的原用例仍然绿。
  2. 产品（可选）：认领返回后若已在停止，就交还并结束这个工人。复核者写过一份，整份文件在两个引擎上都绿，上面那种少见的坏结果消失；代价是普通停止时在途认领领到的单元不再投影，留给下次启动。
     它不解决失去执行权的那一种。
- **归属与处置**：用例与循环都出自 RFC-633。本会话 2026-12-25 修上面“事务里唤醒投影排空循环”一条时撞见（那次改动没有碰这条用例，也不走这段代码），只查了原因，没有改。
  **待办**（没有 owner，等用户指定）：修法 1；修法 2 做不做一并定。在那之前这一例再红，按本条归因，不以重跑通过为准。
- **处置（2026-12-25，用户指定本会话修；`632f4f292`，只动 `packages/backend/tests/rfc633-projection-jobs.test.ts`）**：
  1. 修法 1 照做：原用例先确认两片已见、认领都已答复、没有在途的，再在同一步里 `stop()`，断言不变；新增一例把迟到的认领按到交还之后，断言 `stop()` 返回时 `b`、`c` 已写、认领清空。这是今天的结果，修法 2 若做，这一例随之改。
  2. 独立检视时在同一份文件里又查出几处同类的时序，一并改掉：`nextIdle` 把已经在路上的一轮也算进去（第一轮修好之后 PostgreSQL 10 次整份运行里红过 1 次，红在“空认领记下排空时刻”一例：标志比排空时刻晚一轮才置，用例把“记下了排空时刻”当成“标志已置”）；
     “只看开始时等着的单元”一例里，首轮清扫若在放闸之后才提交，标志一直置不上；“空认领”一例里另一个工人的认领答复来得晚就红；“清扫逐页读完”一例的四笔各 500 条的标记写入，机器忙时超过 5 秒的时限（限到 0.12 个 CPU 时这四笔就要 15 秒）——
     改为只记不写，并核对 1002 个单元每个都在开始标记和清扫里各出现一次，500 条一页的真实写入仍由回填一例覆盖。这几处都把次序按住复现过：改前红、改后绿。
  3. 补抓的错（种回后原先没有用例变红）：主循环还没投影那一片就先写标志；只在空认领时才问标志（负载不断时永远问不到）；标志在更晚的标记到来时被清掉；别的工人还在投影时记下排空时刻；排空时刻取成写入的时刻而不是这一轮开始的时刻。
     四例的闸门改在 `finally` 里放开：断言失败原先要等满 15～20 秒并连带收尾超时，现在只红自己那一例。35 例变 38 例；没有放宽断言、加长时限或加等待。
  4. 验证：三轮修改各经一次独立检视，每轮种回缺陷核对，最后一轮没有意见。最终的文件在未改动的产品上整份运行 28 次全过（作者 13 次、检视者 15 次；macOS SQLite 10 次、Linux 容器 SQLite 6 次、PostgreSQL 17 共 12 次，其中 2 次限到 0.12 个 CPU）。
     种回的产品缺陷（标志、排空时刻、停止、交还、清扫与开始标记的分页各类，三轮合计近四十种）除下面三种外都有用例变红；几种合法但少见的次序强制出来都是绿的。
  5. **没有覆盖、留作待办**（种回后没有用例变红，改动之前同样没有）：最后一个别的工人结束时不唤醒主循环、一次唤醒只叫醒一个等待者（两种都至多多等 1 秒的空转间隔）；排空时刻那一笔写入里“更新时刻”这个参数取了写入时的时钟。
  6. 修法 2（产品）没有做：上面“少见的坏结果”与失去执行权时留下认领的那一种都还在。

## RFC-738 两份录制套件的 `boot: what a crash leaves` 在本机高负载的 PostgreSQL 上间歇红，`rfc694` 的 G01 到点（2026-12-25，本机；原因已查明，同日已修复，只动用例）

- **现象**（本机，负载 40～107，PostgreSQL 17 在 tmpfs 容器里，用例进程在 macOS 上直连）：15 份录制套件在 SQLite 上全过；PostgreSQL 上 12 份全过，3 份各红一例。
  1. `packages/backend/tests/rfc738-skill-files-goldens.test.ts` 与 `packages/backend/tests/rfc738-skill-rows-goldens.test.ts` 的 `boot: what a crash leaves`：录下来的步骤串与预言不同，
     例如预言 `1 i c c 3 i c c 3 i c c 3 …`，实得 `1 i c c 3 i c c 4 i c c c c 6 i c c 3 …`（共 6 行不同）。单跑这一例，未改动的代码 10 次红 3 次，带运行观测那处修复的拷贝 10 次红 4 次，两边都有通过的。
     红的两次（两份文件各一次）这一例分别用了 38 秒与 30 秒。
  2. `packages/backend/tests/rfc694-task-resume-retry-goldens.test.ts` 的 `G01 the history check batches 401 dependencies`：撞用例自己的 120 秒时限。未改动的代码单跑 1 次，超时；带修复的拷贝第一次也超时，负载降下来后再跑通过。
- **与运行观测那处修复无关**（确定性的证据）：把 `marks.ts` 与 `participants.ts` 改成一加载就抛错，15 份录制套件在 SQLite 上有 14 份照样全过，说明它们不加载改动的文件；
  加载它们的只有 `rfc692`，它在两个引擎上都通过。未改动的代码上同样红。
- **原因**（2026-12-25，由引入的一方查明，两项都确定性地复现）：
  1. 写技能的那套引擎给在途的保存每 20 秒续一次占用（`packages/backend/src/platform/atomic-apply/stateMachine.ts`，真实的定时器）。录制里“进程没了”的那几笔保存停在半路，却还活在测试进程里：
     这一例的总时长一过 20 秒，它们就照常续期，多出来的 `c`（读一次时钟）与语句正是这些。把续期周期种成 40 毫秒，SQLite 上两份文件的这一例每次都红。真的进程没了，定时器也没了，产品不受影响。
     CI 上这一例只要 0.4～2 秒（完整夜跑 run 51754894699 的日志），RFC-738 上库以来没有红过。
  2. 场景要 802 个运行，逐个插入，每插一个都把这个任务已有的运行全读一遍，共 10,426 条语句一条接一条；被录的两次调用只占 0.2 秒。一来一回十几毫秒，就到了 120 秒。
- **处置**：录制期间续期的定时器到点什么也不做（`packages/backend/tests/helpers/skillCatalogGoldens.ts`），周期种成 40 毫秒也全绿。G01 的第一个运行走夹具，其余照它成批抄
  （`packages/backend/tests/helpers/model/nodeRun.ts` 的 `nodeRunCopiesFixture`；抄出的行与逐个插入的逐列相同，有用例），本机 SQLite 上由 5.1 秒降到 0.2 秒。两份录制都没有重录，一个字没变。

## 三条端到端用例在 CI 上先红后绿（2026-12-25，收口取证时翻日志看到；三条都是用例一侧的问题，已修复于 `95085b395`，只动用例）

重试之后都过，作业因此是绿的；前面没有登记过。

- **`e2e/rfc707-room-restart.spec.ts:101`，`RFC-708 late first wake dynamicWorkflow`**（主 CI run 51802040942，Linux 分片 2/4）：准备阶段断言任务状态是 `awaiting_review`，读到 `running`。
  生成好的工作流等人确认，是先存阶段 `awaiting_confirm`（`packages/backend/src/modules/task-execution/engine/task/dynamicWorkflowGenerate.ts:352`）、再开门、返回之后才由任务引擎把任务停下；打回之后的那次等待只等阶段（`:95`），接着就读任务状态，落在两步之间就红。
  修法：等到阶段之后，再等任务状态（第一次等待用的 `waitForTaskStatus` 就是）。这个次序一直如此，与 RFC-739 无关：它没有改这段代码，三次更早的主 CI（51705038683、51753100642、51795023174）与两次全量夜跑里这一例都是一次通过。
- **`e2e/rfc319-event-center-views.spec.ts:698`，RFC-319 EVENT-29**（端到端全量夜跑 51789504006，分片里第 56 条）：`beforeAll` 核对语料涉及的仓库，多出一个 `rfc319/guard-fixture`。
  它是 `e2e/event-automation-guards.spec.ts` 投递进来的；两份 spec 落在同一个 worker、共用一个 daemon 时，后跑的那份就看得见。分片按计时重新分配，所以时有时无。修法：语料核对只看自己写进去的仓库，或那份 spec 收尾时删掉自己的投递。
  2026-12-25 又一次（WebKit 夜跑 51833116559，macOS 第 3 格）：多出来的是 `platform/api`，来自 `e2e/rfc244-task-operations.spec.ts`。投递过别的仓库的不止一份 spec，所以取头一种修法；`:1160` 的下拉选项同样拿全部仓库去比，要一并改。
- **`e2e/rfc319-task-list-and-filters.spec.ts:857`，RFC-319 TASK-16**（端到端全量夜跑 51754381193）：敲完 11 个字母，带 `q` 的目录查询发了两次，两次的参数一字不差，断言最多一次。
  去抖没有失灵（失灵会带着不同的前缀），多出来的是同一个查询又取了一次；是谁让它重取的没有查。修法：按不同的查询串计数，或查清那次重取的来由再定。
- **处置：`rfc707-room-restart`（2026-12-25，`95085b395`）**：原因如上——产品先存阶段 `awaiting_confirm`，再开门，返回之后才由任务引擎把任务停下；用例打回之后只等到阶段就读任务状态。
  现在等到阶段之后，再用 `waitForTaskStatus` 等任务变成 `awaiting_review`，原来的断言没有动。
  核实：在用完就扔的产品副本里把两步之间拉开两秒，旧用例五条 dynamicWorkflow 全红，都是 CI 上那一句；新用例五条全过。任务一直不停下时，新用例照样红。
  留着没动的一处（只读了代码，没有跑）：在这两步之间，页面已经显示确认卡片（`packages/frontend/src/components/workgroup/DynamicWorkflowPanel.tsx:201` 只看阶段），这时点批准会被拒绝（409 `workgroup-dw-gate-not-open`）。平时这段时间很短。
- **处置：`rfc319-event-center-views`（2026-12-25，`95085b395`）**：原因如上——同一个 worker 里先跑的用例往共用的 daemon 投递了自己的仓库。
  开头的语料核对与 EVENT-25 的仓库下拉，都只留下本文件投递过的五个仓库再比，缺一个、重复、乱序照样红；下拉里别的仓库另外直接查库，必须真的来过投递。
  强制排序时又找到一处没有登记过的：EVENT-25 只按事件类型筛的两个条数（“流水线失败”“标签推送”）也把别人的投递算进去，应为 2，读到 7；从前开头那一处先红，它没有机会露出来。改为与库里的条数比，本文件投递的几条按仓库点名。
  核实：一个 worker 里先跑 `event-automation-guards` 与 `rfc244-task-operations`、再跑这一份，旧的红成 CI 上那一句，新的 21 条全过；把 `event-response-rules`、`rfc298`、`webhook-trigger-matching` 也排在前面，旧的红，新的 38 条全过。检视者另种了六种产品缺陷（自己的仓库不在清单里、只是不在下拉里、列出没有投递的仓库、自己的一条投递丢了仓库、别人的投递记到 `bravo/audit` 名下、事件类型的筛选不起作用），新用例每种都红。
  留着的一点：这两个条数按“一页列完”核对，同类投递超过一页（50 条，目前最多见过 7 条）时要改写法；用例先核对这个前提，超过时报的就是这一句。
- **处置：`rfc319-task-list-and-filters` 的 TASK-16（2026-12-25，`95085b395`）**：多出来的那一次查清了，是列表收到通知后的正常重取。
  daemon 起来 5 秒后有一次不变量扫描（`maintenanceCatalog.ts` 的 `bootDelayMs`）。语料里直接写进库的两条任务，一条等评审却没有评审记录，一条等回答却没有反问记录，各报一条 `lifecycle.alert`；任务列表收到就重取当前这一屏，恰好落在敲完字与数请求之间。
  本机同时记下通知与请求：第 4627 毫秒收到通知，第 4631 毫秒发出一字不差的第二次查询。CI 的日志没有这些记录，那一次是按时间推断的，对得上（那条用例在 daemon 起来之后 5～7 秒结束）。
  现在去抖按内容断言：带 `q` 的查询只许带停顿满 350 毫秒那一刻框里的字，种类不多于停顿次数。同一个查询重复发出，次数不得多于 `/ws/tasks` 上到过的通知帧数与重连次数之和。
  核实：让扫描落在数请求之前，旧用例三次都红成 CI 上那一句，新用例三次都过。去掉产品的去抖、没有通知却多发一次、敲完之后又带着没敲完的前缀查一次，新用例都红。
  留着的一点：这是上界。紧挨着到的几帧里，页面只在头一帧立刻重取，其余的并成十秒后的一次；扫描一次报两帧，所以会放过一次没有来由的重复。去抖本身不受影响。
- **上库之后（2026-12-25）**：手动派的 e2e-full-nightly（run 51900722774，`6d301c820`，Linux，Chromium）四片全绿：1132 例一次通过、1 例重试才过、65 例跳过，这三份文件的用例都是第一次就通过。主 CI 只跑其中的 `rfc707-room-restart`（另两份标的是 `@nightly`），在 run 51883291005 里也是第一次通过。
- **三条的核实范围（上库之前）**：本机 macOS 的 Chromium，三份文件一起平常跑五遍（每遍 32 条）没有红，另与夜跑分片里排在前面、共用 daemon 的 spec 同一个 worker 跑过一遍。WebKit、Linux、Windows 没有跑（EVENT-29 的两次红里有一次在 macOS 的 WebKit 上）。

同一次夜跑 51789504006 里 `e2e/rfc396-graph-care-repair.spec.ts:964` 的焦点断言也重试了一次，它在 2026-12-18 已登记（本文“焦点断言间歇失败”一条）。

## `rfc602-code-history-index-upgrade` 的两例升级贴着自己的 60 秒上限，已经红过三次（2026-12-25；用例一侧已修复于 `7ba9bd006`，按用户 2026-12-25 的答复由做 RFC-294 的会话修，见总纲 plan §9.3；产品一侧见下一条）

- **现象**：完整后端夜跑 51803435651（`bea8fd8be`，18 格过 17 格）唯一的红，分片 14/16：`[postgresql] … version 3 upgrades to head …` 用了 60.3 秒，撞用例自己的 60 秒。日志里跟着的 `code-history-query-build-failed` 是到点关掉连接之后的余波，不是原因。
- **更早的两次**，都只夹在别的叙述里，没有单独立条：RFC-712 的主 CI run 49859283147，同一例 61.4 秒（本文“CI 环境性红格”一条）；`b08f65776` 的主 CI run 51524647220，从第 2 版起步的那一例（`STATE.md` 的 RFC-694 查询摘要一条）。
- **一直贴着线**：各次运行里最慢的一例（秒）——主 CI 51465170355 是 53.9，51584911554 是 50.2，51664417107 是 51.2，51705038683 是 55.0，51753100642 是 40.5，51802040942 是 57.8；夜跑 51542052860 是 38.3，51754894699 是 45.8。哪种引擎慢看它和谁同时跑。
- **原因**：两例从第 2、第 3 版逐版升到最新（今天 28 步与 27 步），每个新的结构版本都让它们再长一步。本机单跑一例约 8 秒，几乎全是 CPU；CI 的机器上几个进程一起跑，就到 30～60 秒。
- **与 RFC-739 无关**：同一台机器上只跑这份文件（SQLite），`aa8059a24` 用 14.4 秒 CPU，`bea8fd8be` 用 14.6 秒；它用到的代码那六个提交都没有动。
  总纲的第三次独立对账另在 PostgreSQL 上放宽上限、新旧代码交替各跑三次：旧的 47.2～58.9 秒，新的 53.9～55.7 秒。
- **修法**：上限按要走的版本数给；或只留一例从旧版逐版升上来，另一例从较近的一版起步（逐版升级本身另有用例看着）。
- **处置（2026-12-25，`7ba9bd006`）**：两例都留着、都从原来的版本升到最新，上限由 60 秒改为 180 秒，原因与实测写在常量旁边。上面“每个新的结构版本都让它们再长一步”说轻了：每一步还要把已记下的版本全部重核一遍，见下一条。
  180 秒的依据：CI 日志里通过的 84 次用了 13.3～57.8 秒，约为最慢一次的三倍；被截断的三次究竟要多久，没有人知道。
  验证：合到主干之前，限定一个 CPU，两个引擎都过；每版人为多睡 2.5 秒（SQLite），旧上限两例都在 60 秒处红，新上限都过；漏掉一版，两例都红。合到主干之后，在 4 个 CPU 的 Linux 容器里，SQLite 的一例用了 61.5 秒，按旧上限会红。

## 跨多个版本升级时，每应用一版都把旧记录全部重核一遍（2026-12-25，查上一条时查到；产品一侧，未改，待用户定）

- **现象**：上一条那两例的时间，大多花在这里。真实安装一次跨很多版升级时，启动也要多等这一段；一次只升一两版，只多核一两遍。真实安装上没有量过。
- **原因（读码并实测）**：`packages/backend/src/platform/persistence/schema/history/apply.ts:84-85`，`applyHistoryVersion` 每应用一版，先把已记下的每一版（每份约 2 MB）读回来重算摘要，次数随版本数的平方增长。
  那两例直接装在旧版本上，库里起初只有那一版的记录：从版本 2 升到 30 是 28 步，依次核 1、2……28 份，共 406 份；从版本 3 起是 27 步，共 378 份。
  限定一个 CPU 时，两例合计，读回与重核在 SQLite 上占逐版应用 54.6 秒里的 46.4 秒，在 PostgreSQL 上占 39.8 秒里的 32.4 秒。
- **再往后**：从看过的最慢一次按平方推，版本数再增加七成左右，用例的 180 秒也会撞上。
- **建议**：一次升级里把旧记录核一遍，之后每版只核刚写下的那一版；记录被改过、前一版不对、差异不符时仍要拒绝。没有试过。

## macOS 夜跑第 1 片跑满 40 分钟，什么也没留下（run 50610284112，2026-12-20；原因没有查明，分片执行器从 `7ba9bd006` 起在单元到时限时点名，2026-12-25，条目不关）

- **现象**：`backend-macos-nightly` 的分片 1/6 到作业的 40 分钟时限被取消，测试步骤没有结束记录。这个作业（156165159975）在 GitHub 上没有日志：去取时答 `BlobNotFound`，连检出与安装两步的输出也没有。
  所以是有单元停住了，还是只是极慢，落在哪个文件上，都不知道；日志为什么没有，也不知道。就算有日志，当时的执行器也点不出停住的单元：它等单元结束才写那个单元的输出，也不写正在跑哪些文件。
- **处置**：`scripts/ci/run-backend-shard.ts` 与新文件 `scripts/ci/backend-unit-process.ts`。单元开始时写编号、时限与文件清单，输出边来边写；单元到时限就停掉，写 `STOPPED`、文件清单与当时的进程，这个单元的退出码记为 124（“到时限被停掉”的意思，沿用 `timeout` 命令的约定），整片变红，GitHub 上另写一条 `::error`。
  时限是估时的 15 倍，最短 12 分钟；最长在 macOS 上是 25 分钟，在别的系统上也是 12 分钟。估时的两倍超过这个最长值的单元，时限是估时的两倍。
- **再现时这样读**：先找 `STOPPED`。没有，就找写了 `started`、却没有 `worker unit (…)` 结束行的单元：它们当时都还在跑，停住的是其中之一。整片的退出码取计划顺序里第一个失败的单元，另有单元失败时可能是 1 而不是 124。
- **管不到的**：
  - 单元的时限要先于作业的时限到，日志也要传得上去，点名才看得到。像这一次整份日志都没有，或机器整台失联，仍然什么也看不到。
  - Linux 作业共 15 分钟，开跑三分钟以后才开始的单元停住时，作业时限先到，没有 `STOPPED`。看过的日志里，主 CI 的单元有 57% 是这样，全量夜跑 70%。macOS 作业有 40 分钟、单元最长 25 分钟，开跑十五分钟以后才开始的占 2%。
  - 测试进程已退出、它留下的程序还占着输出时，单元等满时限才变红；那个程序找不到，也停不掉，说明里会写。
  - `scripts/ci/run-backend-file-list.ts` 与 `scripts/ci/run-backend-frontend-contract-tests.ts` 仍在单元结束后才打印，也没有单元时限。
- **没有核对的**：GitHub 上真停住时的样子，只按输出格式判断；新执行器没有在 macOS 上跑过整片。
- **待办**：等下一次点名，再查停住的那个文件。

## `rfc715-restore-kill-matrix-postgresql` 没有用时记录，分片按默认的 30 秒排它（2026-12-25，查分片时限时看到，未处置）

- **看到的**：`packages/backend/tests/rfc715-restore-kill-matrix-postgresql.integration.test.ts` 在 `.github/` 的三份后端用时记录里都没有，按 `scripts/ci/backend-shards.ts:33` 的默认值 30 秒估。看过的 13 次主 CI 里它跑 220～350 秒，7 次全量夜跑里跑 222～440 秒。
- **影响**：估得短就排得晚。这 20 次里它每一次都是那一片最后结束的单元，主 CI 里最晚的一次在作业开始后 703 秒才结束，作业时限是 900 秒。它若停住，作业时限先到。
- **单元时限**：最短的 12 分钟就是按它放宽的，它再慢六成多才会撞上；到那时该拆用例，不是再加时限。
- **待办**：给它补上用时记录，让它先跑；没有试过补了之后分片会变成什么样。

## 人在看板上给提问的节点加一条人工问题，回答之后任务停住，网页上没有出路（2026-12-25，收口时对照接口发现；旧缺陷，未处置，由引入的一方改）

- **怎么走到**：节点向人提问，任务停在 `awaiting_human`；这时有人在看板上加一条人工问题，目标是同一个节点；然后回答节点原来的问题。
- **看到什么**：回答返回成功，节点的重跑已经生成（`pending`），不到一秒任务又变回 `awaiting_human`，重跑一直不动。派发那条人工问题被拒绝（409 `task-question-node-dispatch-in-flight`，理由是先等这次重跑结束），取消它的暂存也没有用。
  页面上的“恢复”按钮只给失败或被打断的任务（`packages/frontend/src/routes/tasks.detail.tsx:2259`），没有找到别的出路，只剩取消；从接口（`POST /api/tasks/:id/resume`）或 MCP 的 `resume_task` 恢复一次，重跑照常做完，那条人工问题随后能派发、处理、确认。
- **原因**：加人工问题时写下一条“任务要为它停一次”的义务，由任务的执行者消费（RFC-333）。任务本来就停着，没有人消费它，一直留到回答之后的下一次起跑；起跑前的检查（`packages/backend/src/modules/task-execution/engine/task/runTask.ts:159`）先消费它、把任务停下，没有看目标节点上已经有一次等着跑的重跑。
  RFC-333 自己修过同族的一例：自动派发被推迟的问题不再抢先停下（`dda58935e`）。
- **哪些版本**：发布版 v0.20.1 与 `bea8fd8be` 表现相同，SQLite 与 PostgreSQL 相同。
- **修法**：目标节点上有等着跑的重跑时，起跑前不停，把义务留给这一趟结束时的检查（`packages/backend/src/modules/task-execution/engine/task/taskSettlement.ts:136` 本来就会消费它）。

## 在线搬到 PostgreSQL 的途中，服务的主循环停了两秒，`postgresql-evidence` 因此红（2026-12-25，已修复于 `44508e9a4`）

- **现象**：run 51816471096（`5eef7b022`）只有一条判据不过：`migration event-loop max 2079.5ms >= 2000ms`。26 个检查点逐个杀掉再续、1,740,395 行、没有错误的请求，都过；停住的那一下落在“核对”一步，同时查进度的请求等了 2.17 秒。
- **一直在变长**：同一个数，12-02 到 12-13 的六次是 0.50～0.58 秒，12-20（`3655e2b05`）是 1.60 秒，这一次 2.08 秒。
- **原因**：第一次查 PostgreSQL 的目录，把发布里全部历史版本的目录读进来（31 个版本、每版四个大版本，共 124 份、138 MB），只为取一份。RFC-704（`6730ff03a`）让 SQLite 的启动不再读目录，读的那一下就从启动挪到了搬库途中；每多一个库版本再多四份。与 RFC-739 无关。
- **修法**：按版本与大版本只读那一份。第一次查从 1.3～2.3 秒、堆多 180～213 MB，变成 5 毫秒、不到 3 MB。
- **核实**：编译好的新旧两个程序在同一台满载的机器上各真的搬一次（17 万行）——旧的最长停 17.7 秒、查进度的请求 21 次超时，新的最长 0.26 秒、没有错误。上库之后再派的一次（run 51833110582，`ed137ac90`）五格全过：搬 1,768,501 行时主循环最长停 0.11 秒、查进度最长 0.12 秒，没有错误；真库整搬的那条用例第一次在 CI 上跑，通过；macOS 那格第一次没分到机器，重新排队后通过。
- **同一份工作流顺带补了一步**：`rfc349-postgresql-logical-migration.integration`（用真实的驱动整库搬一次）要一个自己的空库，从来没有作业给过，一直是跳过的。

## 统计读 Worker 停用之后没有结束；在测试进程里它拖慢后面的用例，主 CI 因此红过一次（2026-12-25，已修复于 `e8ee446a6`）

- **现象**：`f56a26c51` 只改文档，主 CI run 51821479557 的后端 2/4 却红：`intent-privileged-node-capability` 有三例到了 15 秒的上限。后面跟着的 `Cannot use a closed database` 是到点收场的余波。同一份用例，`bea8fd8be` 的那次每例已经要 0.5 秒，更早（51753100642）是 0.03 秒。
- **不是产品变慢**：在那个进程里量，拒绝一次仍是 2～4 毫秒。慢在断言：同一个进程里先跑过 `rfc633-statistics-read-worker-real`，之后每一处等着的 `expect(…).rejects` 都要睡到下一个定时器，一次一秒（`docs/dev-gotchas.md`“`await expect(promise).rejects` 会睡到下一个定时器到期”）。两份文件碰到一个进程里，是最近增改用例之后重新分了组。
- **原因**：那份用例已经关掉了读 Worker，线程却没有结束。Worker 收到关闭后自己调 `close()`；Bun 1.4.3 上，它还有没落定的 promise 时这一下不作数。产品里也这样（RFC-633 起）：在线搬库冻结 SQLite、或读 Worker 出错被换掉时，旧的一个留下线程和约 50 MB 内存。别的三种 Worker 都由主线程收，没有这个问题。
- **修法**：收到它说的 `closed` 之后由主线程收掉。起停六轮，内存从 249 → 561 MB 变成 246 → 320 MB，线程不再增加；把那两份用例放进同一个进程，被拒的用例中位数从 1,104 毫秒回到 16 毫秒。
- **2026-12-25 补（另一个会话的独立归因与用例一侧的处置，`60f5ebd9c`）**：在出事的 `f56a26c51` 上什么都不种，用 CI 那个单元的 51 个文件与种子 63762 复现出同样的两例 15 秒超时与同样的报错；主干 `ed137ac90` 上同样的文件与种子全过。
    为什么是 15 秒：线程留着、又没有定时器时，叫醒断言的是 Bun 自己的垃圾回收定时器，先每秒一次，约三十秒后变成三十秒一次，于是一次等待就撞上用例的 15 秒；到点之后用例体接着跑，对着已经关掉的库开事务，才报 `BEGIN IMMEDIATE` 那一句（没有锁）。已补进 `docs/dev-gotchas.md` 那一条。
    `intent-privileged-node-capability` 的十五处 `.rejects` 改成了先等出结果再断言：留一个空闲的线程并把垃圾回收定时器推后，改前 20 条红，改后 52 条全过；让拒绝不发生或换一个错误码，十五处照样红。同样写法在后端用例里还有约三千处，见“后端用例里还有约三千处 `.rejects`”一条。

## 重新询问账号的那一刻，页面当成没有权限，手上的改动被丢掉（2026-12-25，已证实一处，另三处按代码同因；同日已修复）

- **现象**：在详情页里刚敲的字、刚选的人、刚拖好的节点，偶尔凭空消失，页面没有任何提示。端到端夜跑里表现为“第一次失败、重试通过”，有四条对得上这个原因：
  - `e2e/rfc319-skills-management.spec.ts:839`（RES-43，WebKit 夜跑 51833116559，macOS 第 2 格）：在插件详情里改了内容再离开，没有弹出“未保存”的提醒——改动没有留下来。**已证实**：在组件测试里让 `/api/auth/me` 停在半路，这时输入的字不进页面，答案回来之后也不在。
  - `e2e/rfc319-workgroup-editor.spec.ts:450`（WG-10，同一次夜跑重排之后的同一格）：选了人，别名应当自动填上，15 秒里一直是空的。`WorkgroupContextPanel.tsx:102-104` 在页面变成只读时把没填完的“添加成员”整个清空；同一个文件的注释写着没填完的添加不能悄悄丢。
  - `e2e/canvas-wrapper-membership.spec.ts:151`（同一次夜跑，Linux）：节点拖进容器，定义里却没有它。`workflows.edit.tsx:545` 在没有权限时直接丢弃画布的改动。
  - `e2e/rfc319-agent-and-resource-config.spec.ts:1113`（RES-X2，2026-10-30）：当时怀疑的就是这个原因。
- **原因**：`usePermission`（`packages/frontend/src/hooks/useActor.ts:121`）在 `/api/auth/me` 重新询问的那几十到几百毫秒里一律回答“没有”。重新询问是家常便饭：上次答案超过 30 秒、又有一个用到权限的部件出现，或者 `/ws/authority` 重连，都会触发。页面拿这个回答去决定能不能输入：`agents.detail.tsx:314-325`、`mcps.detail.tsx:297`、`plugins.detail.tsx:634` 把“改动”换成空函数而输入框照样可编辑，`skills.detail.tsx:853,858,1063`、`workflows.edit.tsx:1129`、`workgroups.detail.tsx:890` 整块变成只读，`users.tsx:248-258` 关掉开着的对话框。从 `74d9d6e06`（2026-08-09）起如此。
- **已有的规则**：`48f989264`（2026-08-26）为同一个原因把页面骨架改成看上一次的答案，并写明“一次例行续期不是授权不明”；动作面当时没有动。
- **处置**（用户 2026-12-25 答复「都按建议」）：重新询问期间沿用上一次成功的答案；从没答过、答失败、账号不可用、换了登录，仍然算“没有”。
  - 只改 `usePermission` 不够：“重新询问 = 没有权限”在约二十处各抄了一份。现在规则只写在 `packages/frontend/src/hooks/useActor.ts` 一处，页面不得自己去看这条查询是不是在途。
  - 发请求之前自己核对权限的 30 处，先等在途的那次答案，再做原来的核对。所以续期期间按下的“保存”稍等片刻照常提交；答案说没有权限了，就不发。从前这时按下的“保存”没有反应。详情页的保存从来不自己核对，照旧立刻发出，由服务端判断。
  - 从前账号每问一次，页面还会顺带重查“这个资源我能不能改”（`GET …/acl`），靠的是那条查询被关一下又打开。规则改了之后没有这一下，被降档的人会一直看见“保存”（实现检视查出，没有上库）。现在明着问：账号变了、断线重连、服务端收走连接，账号与档位一起重新问（`reconcileAuthority`），数字员工类型页三张带档位的列表也在内。
  - 断线再连上时（我们自己的连接，或浏览器恢复联网），开着的权限弹窗与成员弹窗：没有改动就重读名单，有改动就留着。从前不管有没有改动都关掉或重读，草稿会丢；只留不读又会让下一次保存盖掉别人在断线期间的改动，成员弹窗保存的是整份名单（第二次实现检视查出，没有上库）。任务页的“评审人”入口从前和成员弹窗读同一份，会替它重读，现在各读各的。规则写在 `packages/frontend/src/lib/edited-list.ts`。
  - 批量导入的弹窗每次接上之后重读进度。它从前也靠账号重问那一下碰巧重读；没有这一下，断线期间做完的会一直显示“克隆中”（同一次检视查出，没有上库）。
  - 仓库在删除途中，它的“删除”不能再按，别的仓库照样能删。从前连按两下会发两次，第二次报“找不到”。
  - 用例：`actor-in-force.test.tsx`（规则）、`actor-in-force-source-guard.test.ts`（谁能碰这条查询、发请求之前有没有先等、弹窗正在编辑的名单只有它自己读）、`resource-access-follows-account.test.tsx` 与 `employee-type-access-follows-account.test.tsx`（档位跟着变）、`edited-lists-after-reconnect.test.tsx`（三种页面上的弹窗，断线再连上），另有十几份页面用例各补续期期间的情形。
  - 上面四条端到端的偶发失败里，只有 RES-43 的原因是证实过的，另三条按代码同因，看上库之后还出不出现。
  - 没有处理：
    - 成员名单没有版本号：弹窗里有改动时，别人在这期间的改动会被这次保存盖掉（从前也一样；权限弹窗有版本号，会报冲突）。要修得给名单加版本号。
    - 弹窗里有改动、这个人的角色又被改掉：控件不会马上变灰。权限弹窗在一次被拒绝的保存之后变成只读；成员弹窗写出被拒绝的原因，但“保存”还摆着，关掉重开才对。
    - 人员搜索框里打了一半的字不算改动，重读名单时会没。
    - 用户页这类没有实时通知的清单，从前账号每问一次会碰巧重读一遍；现在只在打开页面、浏览器恢复联网、自己改动之后重读。
- **2026-12-25 补（修任务列表的用例时又看到一处，同一个原因，已在页面上复现）**：有 `tasks:read:all` 的账号在重新询问的那一刻，`/tasks` 的默认范围从“全部”跳到“我的”（`packages/frontend/src/routes/tasks.tsx:208-216`），查询换了键又被停用：已有的行被撤掉、显示“无匹配”，正在路上的请求被取消，等答案回来再发一次。
  在页面里补发一条 `authority.changed`、把 `/api/auth/me` 拖住 1.5 秒：之前 1 行，期间 0 行并显示“无匹配”，之后又是 1 行。不加任何手脚打开页面时，第一次列表请求也被取消并重发过。
  这一处没有改动可丢，只是列表闪成空的。同一条规则管住了它，`tasks-list-surgery.test.tsx` 里有它的用例。

## Windows 上任务偶发失败、任务启动偶发失败：同一个仓库的任务共用一份 git 设置和一份工作树登记（2026-12-25，查夜跑的“第二次才过”查到；已修复于 `a8372f66f`，还剩带子模块的仓库）

- **看到的失败**（跨系统夜跑，2026-12-16 到 12-25 的十二次里需要第二次的）：
  - 12-22（51050589269）`runtime-scenario-matrix.spec.ts:58`：任务失败，`merge-back-failed: write-tree: warning: unable to access '…/.git/config': Permission denied / fatal: unknown error occurred while reading the configuration files`。
  - 12-18（50278255097）`workflow-matrix-part2.spec.ts:144`、12-25（51779425620）同一份的 `:246`：节点多跑一轮，`node-timeout: exceeded 2000ms`。12-17（50038627887）`workflow-matrix-advanced.spec.ts:456` 与 12-25（51833122562）`workflow-matrix-part2.spec.ts:220` 形状相同，没有留下原文，分不清是哪一个原因。
  - 验证修复时在本机的端到端里又撞出一种：`bind worktree excludes: fatal: Invalid path '…/.git/worktrees/<别的任务的工作树>': No such file or directory`。
- **原因**：①从 RFC-308（`6e508d161`，2026-08-17）起，每准备一个工作区就写一次 `extensions.worktreeConfig`，每复用一次镜像就写一次 origin。git 即使值不变也整份替换 `.git/config`；Windows 上别的 git 进程恰好在那一刻打开它会被拒绝。Linux 与 macOS 不会。②`git config --worktree` 会读遍仓库里全部工作树的登记，碰上别的任务删到一半的那一项就整条失败；`git worktree add / list / remove` 也一样，而带工作分支的任务那条路当时没有接入仓库级的锁（RFC-243 §7.2）。③工作流矩阵的用例给每个节点 2 秒，慢机器上不够。
- **处置**：值已经对时不写；自己那一份设置按文件读写；增、删、列工作树全部进锁，守卫按语法树逐条核对；时限改 6 秒（“睡过头”的替身 10 秒才答，两者不能一样长：第一版写成一样的 10 秒，检视时 36 次里有 1 次是替身先答完）。
  - ④`git fetch` 收尾做连通性检查（`git rev-list … --not --all`）时也读遍登记，别的任务恰好在增删工作树时就失败，还会接着报一句误导人的 `… did not send all necessary objects`。看得见的是任务起不来：http/ssh 仓库报 `repo-fetch-failed`，`file://` 来源报 `repo-file-source-unreachable`；取远端已有的工作分支、发布与交付、数字员工的工作区也会失败。取回要走网络，不能放进那把锁：现在撞上时等那一边做完再取一次（`besideWorktrees`），只取一次。
    git 自己的三种说法都要认：`Invalid path '…/worktrees/…'`、`failed to read …/worktrees/…/commondir`，与 2.44 之前才有、也最常见的 `bad object worktrees/<别人的>/HEAD`（那时 `worktree add` 先写一个全零的 HEAD，再由另一个进程换成真的）。旁边三个循环不停增删工作树：2.39.5 直接取 2,249 次失败 542 次，走 `besideWorktrees` 2,121 次失败 29 次；2.47.3 直接取 767 次失败 1 次。
- **还剩**：
  - 带子模块的仓库，每次建隔离工作树仍会改写共享设置（`attachSubmoduleFromPool` 里的 `submodule init`、`config submodule.<名字>.url`、`submodule sync`）。Windows 上带子模块的仓库同时跑几个任务，仍可能撞上①。

## 后端用例里还有约三千处 `.rejects`，同一进程里别的文件留下一个活着的东西就可能再红（2026-12-25，查两条间歇红时统计；待用户定）

- **现状**：927 个文件、3,026 行 `await expect(…).rejects`。只有被等的代码用 `setImmediate` 让出过（每笔 SQLite 事务都会）、进程里又有活着的服务或线程时才发作；带 `--isolate` 的文件只受自己留下的影响，共享进程里前面的文件留下的也算。
  已经因此红过的：`intent-privileged-node-capability`（主 CI run 51821479557）与 `rfc363-task-preparation-admission`（三次以上），两份都已逐处改掉（`60f5ebd9c`）。
- **一种一次管住全部的办法（评估过，没有做）**：在 `packages/backend/tests/setup.ts` 加一行不保活的短定时器 `setInterval(() => {}, 10).unref()`。实测：每次等待最多约一个间隔（10 毫秒），进程里没有活着的东西时不增加等待；上面两份旧文件在同样的条件下全过；50 毫秒、250 毫秒也有效，只是每次等得长些。
  代价：16 个数定时器的文件两种次序全过；150 个文件的抽样 353 秒对 354 秒，结果相同；进程照常退出；`--isolate` 下每个文件一个，不累积；后端用例没有用假时钟的。没有测的：整套后端、Windows。
- **它的缺点**：以后谁再留下线程，就不会再这样红出来——`e8ee446a6` 修的那处产品缺陷正是这样被发现的。要补这个口子，可以在共享进程结束时等一秒，再连量几次这种等待，每次都满一个间隔就是有东西没收；评估里试过：它只能指出是哪个进程，指不出是哪个文件，刚结束就量还会误报，共享单元里有两个结果不定、四个没有试，**还不能用**。
- **待用户定**：加不加这一行（它改变所有会话跑后端用例的方式，所以没有顺手加）。建议：加，单独一笔，先跑一轮完整 CI（含 Windows）；“谁留下了活着的东西”的检查另做。不加的话，按 `docs/dev-gotchas.md` 的做法，红一处改一处。

## 澄清答案：离开页面后那次保存失败时，最后一次修改会丢，而且没有人知道（2026-12-25，核对澄清草稿用例时发现，页面上已复现；未修，行为要用户定）

- **现象**（两位检视者各在页面上复现了一种）：① 一道题在服务端已有草稿；用户改了答案就离开页面，随后那次保存失败（用 503 试的）。页面已经不在，错误没有地方显示，也不会再试；重新打开时页面显示的是旧答案，状态写着“已保存”，本机浏览器里那份新答案也被旧的盖掉。
  ② 这道题没有服务端草稿、但同一轮别的题有：离开后的保存失败（500），重新打开时页面整份采用服务端的草稿并写回本机，这道题的答案两边都没有了。
- **原因**：`packages/frontend/src/routes/clarify.detail.tsx` 打开时只要服务端有草稿就整份采用服务端的，不与本机那份比新旧，并把它写回本机（`attachController(serverBaseline, serverBaseline, false)`）。`packages/frontend/src/components/clarify/CentralizedAnswerDialog.tsx` 是同样的写法（只读了代码）。服务端一份草稿都没有时不受影响：会用本机那份并重新发送。
- **读码认为同样会丢、没有复现的**：改完不到 500 毫秒就关掉标签页（关闭提示只看本机有没有写好）；第一次保存失败时后面还排着一次更新的。
- **与既有约定的关系**：RFC-250 的 AC4 要求离开前最后一次编辑不能悄悄丢掉；RFC-099 定的是多人协作时以服务端草稿为准。两条在这里相撞，改之前要先定：本机那份比服务端新时听谁的。一种做法：本机记下“这几题还没有被服务端确认”，重新打开时先补发这几题，再采用服务端的其余部分。
- **不受影响的**：整轮已提交之后，迟到的保存会被服务端以 409 拒绝（只读了 `packages/backend/src/modules/collaboration/application/clarify/clarifyDraft.ts` 与既有用例，没有执行）；提交成功时页面也会停掉还没发出的保存。
- **待办**：等用户定上面那一问；定了之后改两处的打开逻辑，各加“保存失败后重新打开，答案还在并会补发”的用例。

## 澄清只提交了一部分题时，迟到的草稿保存仍会改写已提交那道题的草稿与“谁改的”记录（2026-12-25，只读了代码，没有复现，未处置）

- **看到的**：`packages/backend/src/modules/collaboration/application/clarify/clarifyDraft.ts` 只看整轮是否还在等待回答，不看这一题是否已经提交。页面显示的仍是提交的答案（`effectiveClarifyAnswers` 以提交的为准），受影响的只是存着的草稿和逐题归属记录。
- **待办**：先写一条用例复现（部分提交之后再发那道题的草稿）；成立的话，已提交的题拒收草稿。影响小。

## 命令行 `package export` 导不出能力模板（2026-12-25，RFC-740 读码时看到，未处置）

- **看到的**：可打包的资源有七类，命令行 `package export` 的 `--type` 只认六类，少了能力模板；写 `--type capability_template` 会得到 `--type must be one of …` 而退出。HTTP 接口导得出。
- **依据**（只读了代码，没有跑过命令）：七类的名单在 `packages/shared/src/schemas/resourceAcl.ts:75`；命令行自己的名单在 `packages/backend/src/cli/package.ts:183`，在 `:280` 按它判。
  名单上方的注释（`:179-181`）说能力模板“have row ACLs but no bundle ops”，这已经不对：`resourceAcl.ts:82-87` 写明 RFC-304 T17a、RFC-309 之后它可以打包，
  导出接口是 `packages/backend/src/modules/resource-catalog/inbound/http/resourcePackageRoutes.ts:310`，导出操作也有它的一项（`packages/backend/src/modules/resource-catalog/application/catalogOperationDescriptors.ts:1432`）。
  `resourceAcl.ts:65-74` 常量上方的说明同样还写着“no bundle ops”，与它自己下面的名单不符。
- **为什么 RFC-740 没有做**：那是给命令行加一种能力，RFC-740 的 proposal §3 把它列为非目标；它只改导入之后界面上的落点。
- **待办**：命令行的名单改用 `BUNDLE_RESOURCE_TYPES`，两处过期的注释一并改，加一条导出能力模板的用例。

## 运行分析：从旧库转来、已批准的动态工作流取不到图定义，节点会归到“未归属”（2026-12-25，RFC-740 读码时看到，没有用真实数据核过，未处置）

- **看到的**：同样是批准过的动态工作流，`task_definitions.engine_kind` 有两种值。本机新建的是 `dw-generate`：创建时写下，批准不改。从旧库转来的是 `dag`。
  运行分析只给 `dw-generate` 的任务取图定义，所以后一种任务里，生成出来的节点对不上成员，会归到“未归属”。
- **依据**（只读了代码）：创建时写下的规则在 `packages/backend/src/modules/task-execution/domain/taskEngineSelection.ts:28`，此时还没有阶段。
  旧库转换把转换那一刻的阶段也算进去，执行阶段得 `dag`（`packages/backend/src/modules/task-execution/infrastructure/migration/task/subject.ts:31-42`）。
  运行分析在 `packages/backend/src/modules/run-observability/application/process/kinds/workgroup.ts:294` 按 `dw-generate` 决定取不取定义；没有定义就没有“节点到代理”的对照（`:370-375`），节点落到“未归属”（`:382-384`）。
- **没有核实的**：真实的旧库里有没有这样的任务；用户在运行观测页上看到的是什么样子。
- **为什么 RFC-740 没有做**：它只把创建与运行时的两份选择规则合成一份，不改 `engine_kind` 的含义、不回填，冻结的旧库转换代码不动（它的 proposal §3）。
- **待办**：先用一份含这类任务的旧库数据核实；成立的话，运行分析不再只看 `engine_kind`，改按任务的工作组模式决定取不取图定义。

## 实时消息的已知缺口：任务列表对 `employee-case.changed` 不刷新（2026-12-25，RFC-740 补齐刷新规则时看到，未处置）

- **看到的**：任务列表里有数字员工案例的行。案例的图设计有变化时后端会发 `employee-case.changed`，案例页跟着刷新，任务列表不刷新。
  案例行也可能在这条消息之后才变，那时同样没有专门的消息让列表刷新。
- **依据**（只读了代码）：列表的规则在 `packages/frontend/src/hooks/useTaskOperationsSync.ts:85`，写的是 `NO_REFRESH`，注释写明是已知缺口并指到这里；在 RFC-740 之前是没有这个键，结果相同。
  案例页用的另一张表对它有规则（`packages/frontend/src/hooks/useTasksSync.ts:22`）。
  后端只在图设计变化时发它（`packages/backend/src/bootstrap/daemonModules/digitalEmployee.ts:302`、`packages/backend/src/modules/digital-employee/application/caseMembership.ts:137-152`）。
  案例行显示的状态、当前工作项与更新时间取自案例自己的记录（`packages/backend/src/modules/digital-employee/application/adapters/task-catalog-adapter.ts:148-175`）。
  列表连着实时通道时没有定时重取，断线时才每 15 秒取一次（`useTaskOperationsSync.ts:89`、`:105-111`）。
- **没有核实的**：案例行到底在哪些时刻改变；有没有别的消息顺带让列表刷新——同一张表对 `task.status` 会重取整个列表，案例派出的任务状态一变，案例行多半也跟着更新。所以用户实际会不会看到旧的案例行，不确定。
- **为什么 RFC-740 没有做**：它的 proposal §3 列为非目标。那一项只要求每种消息都有明确的答案，除评审评论外不改原来的结果。
- **待办**：先核实上面两件。缺口成立的话，由案例记录的写入方在改变之后发消息，列表对它刷新；只把 `NO_REFRESH` 换成重取，盖不住这条消息之后才发生的变化。

## 实时消息的已知缺口：任务页的集中回答面板对 `clarify.draft.updated` 不刷新（2026-12-25，RFC-740 补齐刷新规则时看到，未处置）

- **看到的**：两个人同时回答一个任务的反问，一个人存了草稿，另一个人在任务页打开着的集中回答面板里看不到，要等别的刷新才会出现。反问详情页没有这个问题，它收到消息就重取。
- **依据**（只读了代码）：任务页的规则在 `packages/frontend/src/hooks/useTaskSync.ts:172`，写的是 `NO_REFRESH`，注释写明是已知缺口并指到这里；在 RFC-740 之前是没有这个键，结果相同。
  反问详情页的规则在 `packages/frontend/src/hooks/useClarifyWs.ts:56-62`。面板读每一轮的草稿用的是同一个查询键，没有定时重取（`packages/frontend/src/components/clarify/CentralizedAnswerDialog.tsx:641-645`）；
  重取之后怎样并入别人的草稿、又不冲掉自己正在改的那一题，面板里已经写好（同文件 `:839-871`）。
- **影响小**：草稿逐题保存、后存的为准；提交之后、重新连上实时通道时都会重取，面板关掉再开、离上次读取超过 5 秒（`packages/frontend/src/lib/query-client.ts:47`）时也会。
- **为什么 RFC-740 没有做**：它的 proposal §3 列为非目标，除评审评论外不改原来的结果。
- **待办**：把这个键的规则改成重取那一轮的详情（`CLARIFY_QUERY_KEYS.detail(msg.nodeRunId)`），加一条用例：别人的草稿立刻出现，自己没存的改动不被冲掉。

## 澄清页：任务结束或工作组关闭澄清后，页面仍显示这一轮在等回答（2026-12-25，RFC-740 实现门看到，在它之前就有，未处置）

- **看到的**：澄清详情页开着、这一轮还没有回答时，任务结束或被取消，或者工作组里最后一个人被移走。服务端已经把这一轮关掉，页面仍显示在等回答，输入框照样能填，要等重新打开页面或重新连上实时通道才变。
- **依据**：页面这一半跑过：在组件测试里让服务端把这一轮改成已取消、再发 `task.status`、`task.done`、`node.status`，12 秒后页面仍在等回答，补发一条 `clarify.answered` 立刻就变。后端这一半只读了代码：
  - 任务完成或取消之后，由 `packages/backend/src/modules/task-execution/application/taskLifecycleConsumers.ts:89` 触发 `packages/backend/src/modules/collaboration/application/humanGateTerminalSweep.ts` 关掉没答的轮次，不发 `clarify.*` 消息。任务失败时不触发。
  - 工作组移走最后一个人：`packages/backend/src/modules/task-execution/application/workgroup/taskRoomCommands.ts:775` 关掉轮次，只发 `wg.assignment.updated` 与 `wg.message.created`。
  - 工作组里还有一条路，由代理提问触发：服务端把新的一轮写进库之后再查一次还许不许反问，已经不许（没有人可问、这个代理被叫停，或算上这一轮提问次数已到上限）就把这个任务里所有还在等回答的轮次一起关掉——刚建好的这一轮，和别的成员正等着人答的（`packages/backend/src/modules/task-execution/engine/node/agent-single/runWorkgroupHost.ts:370-380` 只传任务号；`packages/backend/src/modules/collaboration/infrastructure/clarify/roundStore.ts:246` 的 `openSelfRounds` 按种类、任务与状态选）。
    其中“次数已到上限”在上限允许的最后一问上每次都会发生，那本身是一处缺陷，另见“工作组里预算允许的最后一次反问，一建好就被撤掉，人答不到”一条。
    关的动作在 `packages/backend/src/modules/collaboration/application/clarify/workgroupClarify.ts:170-186`，发 `node.status` 与 `wg.assignment.updated`。
  - 前端 `packages/frontend/src/hooks/useClarifyWs.ts:87-89` 对 `task.status`、`task.done`、`node.status` 都写明不刷新。
- **不能只把这三个键改成重取**：`task.status` 与 `task.done` 在轮次关掉之前就发了；这一轮自己的 `node.status`，任务完成时在关掉之后发，任务取消时在之前发，移走最后一个人时不发，由代理提问触发的那条路在之后发（每一轮各一条）。
- **待办**：在轮次关掉之后补发一条 `clarify.*` 消息（任务结束、移走最后一个人、由代理提问触发，三处都要；被关掉的每一轮各发一条），页面收到就重取；或者这一轮还在等回答时页面定时重取。各加一条用例。

## 工作流被授权给正在编辑的人时，他的工作流清单不刷新（2026-12-25，RFC-740 实现门看到，在它之前就有，只读了代码，未处置）

- **看到的**：甲开着编辑器，画布上有一个工作流调用，它的子工作流甲原先看不到。这时有人把子工作流授权给甲，甲的连接对话框仍写“暂时列不出输入”，要等别的工作流有变动、重新连上实时通道或重新打开编辑器才列得出来。
- **依据**：对话框从 `['workflows','with-definition']` 这份清单里找子工作流（`packages/frontend/src/components/canvas/useWorkflowRefResolver.ts:32`）；规则表对 `workflow.acl.updated` 写明不刷新（`packages/frontend/src/hooks/useWorkflowSync.ts:81`），同一张表里其余三种消息都刷新它。
  权限变化时另发的控制消息 `resource-acl.changed` 也不刷新它（`packages/frontend/src/hooks/useWebSocket.ts:228-243`）。
- **动手前先核**：`workflow.acl.updated` 多半根本到不了页面。后端改完权限先通知各连接重新核对（`packages/backend/src/modules/resource-catalog/composition/resourceAcl.ts:163`），再发这条消息（`packages/backend/src/modules/resource-catalog/composition/workflowOperations.ts:114-119`），而核对期间到达的消息直接丢弃
  （`packages/backend/src/platform/websocket/registry.ts:318`）。这与本文里“`workgroup.acl.updated` 帧必然被同一次 ACL 写触发的 revalidation freeze 吞掉”是同一个机制，那一条末尾已经猜到 `workflow.acl.updated` 可能同样如此；工作流这一条至今没有实测。
- **待办**：先写一条走真实写入的用例，看这条消息到不到得了。到得了，就把规则改成刷新 `['workflows']`；到不了，在 `resource-acl.changed` 的处理里一并刷新。

## 连线：端口叫 `questions` 或 `answers` 时，编辑器按名字拒绝，后端却接受（2026-12-25，RFC-740 实现门看到，在它之前就有，未处置）

- **看到的**：
  - 子工作流声明了一个名为 `questions` 的输入：连接对话框选它就不能提交，提示是一句英文 `Clarify system ports require a typed channel request.`。已经接在它上面的边，原样重连也不能提交。同一个子工作流还有别的输入时，对话框默认选别的那个（RFC-740 起）。
  - 代理或脚本有一个名为 `answers` 的输出：往任何普通节点都连不上，拖线与对话框都一样（跨扇出包装器的边界时例外，见下一条）。
  - 例外：两端隔着扇出包装器的边界（外面接到里面的节点，或里面的聚合器接到外面）时，对话框走另一条规划，不查名字，上面两种都接得上；拖线仍然拒绝。
  - 有一个名为 `questions` 的输出：拖到按边命名输入的节点上接不上，因为拖线沿用来源的名字（这一点只读了代码，`packages/frontend/src/components/canvas/WorkflowCanvas.tsx:1906-1930`）；用对话框可以，默认名取 `questions_2`（RFC-740 起）。
  - 在边上插入步骤（用规划函数直接试过插代理、脚本与评审）：来源端口叫 `questions` 的边只插得进评审，它的输入名是固定的，别的步骤要拿来源端口的名字作输入名；来源端口叫 `answers`，或目标输入叫 `questions` 的边，三种都插不进。目标输入叫 `answers` 的不受影响。
- **依据**：规划器先按名字拒绝，再看目标是什么节点（`packages/frontend/src/lib/workflow-connection-plan.ts:643-653`；跨扇出边界的两个函数在 `:942` 与 `:1059`，没有这项检查，用规划函数直接试过），名单在 `packages/frontend/src/components/canvas/crossClarifyDragHelper.ts:333-347`，从 `620f279f4`（2026-06-25）起。那里防的是误接到反问通道的端口。
  后端校验对这几种边一条意见都没有（直接调用校验函数试过：`answers` 作来源，代理与工作流调用的 `questions` 作目标）；调度也只剔除带通道规格的端口（`packages/shared/src/nodePorts.ts:518`、`:580`），`questions` 与 `answers` 没有这种规格。所以按名字拒绝比运行时宽。在边检查器里把别的边改名，能造出接在 `questions` 上的边。
- **待办**：`questions` 与 `answers` 只在一端真是反问节点时才拒绝，三个带双下划线的名字与 `to_designer`、`to_questioner` 照旧。放开之前，先逐处看过按名字认反问通道的代码。

## 连接对话框：手填的参数名与扇出包装器往外交的输出同名时，聚合器的输出边被删掉（2026-12-25，RFC-740 实现门看到，在它之前就有，未处置）

- **看到的**：从扇出包装器外面接到里面的节点时，填的名字恰好是包装器往外交的一个输出（聚合器接到包装器上的那条边），提交后聚合器的那条输出边被删掉，包装器的这个输出就没有来源了。预览里列了要替换的边，但只写边的编号。对话框给的默认名会避开这些名字（RFC-740 起），亲手填的不避。
- **依据**（用规划函数直接试过）：`packages/frontend/src/lib/workflow-connection-plan.ts:1020-1029` 删掉落在包装器这个名字上的全部边，不分是参数还是输出。后端校验认为参数与输出同名合法。
- **待办**：只删没有 `boundary` 标记的参数边与要换掉的交接边，留下 `wrapper-output`；加一条用例：参数与输出同名，两边都在。

## 边检查器：没有脚本创作权的人能给交给脚本的包装器参数改名，保存时才被拒（2026-12-25，RFC-740 实现门看到，在它之前就有，未处置）

- **看到的**：一条边接到包装器的参数上，这个参数又交给里面的脚本。没有脚本创作权的人在边检查器里能给这个参数改名，画布上改成功了，自动保存却被拒绝。直接接在脚本上的边不会这样，那里的控件是灰的。
- **依据**：检查器只看边直接指向的节点（`packages/frontend/src/components/canvas/EdgeInspector.tsx:66`）。改名会连带改掉交给脚本的那条边（`packages/frontend/src/lib/workflow-transition.ts:625-641`），而保存时比较的正是脚本的入边（`packages/shared/src/scriptNode.ts:556`）。
  用这两个函数直接试过：改名之后比较的内容不同。没有发过保存请求。
- **待办**：判断能不能改名时，顺着参数的交接边看它最终交给哪些节点，有一个需要创作权就置灰并写明原因。代码平台调用应当同样处理（没有试过）。

## 中文界面里，连线不成的原因是英文句子（2026-12-25，RFC-740 实现门在界面上看到，在它之前就有，未处置）

- **看到的**：中文界面里见过三句。插入步骤的候选下面写 `The selected step cannot accept data from this edge.` 与 `The selected step has no compatible output for the existing target input.`；连接对话框写 `A fan-out shard source must have kind list<T>.`。
- **依据**：句子直接写在规划器里（`packages/frontend/src/lib/workflow-connection-plan.ts:1265`、`:1302`、`:976`），界面原样显示。同一个文件里别的拒绝原因也都是英文，只是没有逐句在界面上见过。
- **待办**：规划器已经给每种原因一个 `code`，界面按它取译文，两种语言各写一份；没有译文的 `code` 应当编译不过。

## 连接对话框：重连扇出包装器自己的出口边，会多出一条包装器连到自己的边（2026-12-25，RFC-740 复审时看到，在它之前就有，未处置）

- **看到的**：选中扇出包装器里聚合器接到包装器上的那条输出边，点“重新连接端点”，什么都不改就提交，图里多出一条从包装器连到它自己的边。后端校验随即报 `topology-cycle` 错误，要把这条边删掉才能启动。
- **依据**（组件测试与规划函数都试过；`ed137ac90` 上结果相同）：`packages/frontend/src/components/workflow-editor/ConnectionDialog.tsx` 的 `fanoutBoundarySelection` 没有排除“另一端就是包装器自己”，于是按“从里面接到外面”规划，加两条边；规划器也不拦（`packages/frontend/src/lib/workflow-connection-plan.ts:1090-1102`）。
- **待办**：另一端是包装器自己时，只重接这一条出口边，或者不给“重新连接端点”；规划器同时拒绝外端等于包装器的请求。

## 画布：选中的边在别处被删掉后，仍画在画布上（2026-12-25，RFC-740 复审时在界面上看到，在它之前就有，未处置）

- **看到的**：两个标签页开着同一个工作流，甲页选中一条边（或正开着它的重连对话框），乙页把它删掉。甲页 9.5 秒后仍画着这条边，关掉对话框也还在。没有选中时半秒之内就消失。它只是画着：之后在甲页挪动别的节点再保存，不会把这条边带回来。
- **依据**：在编译出来的程序上走过，`ed137ac90` 的程序结果相同。相关代码是 `packages/frontend/src/components/canvas/WorkflowCanvas.tsx:1253`（按定义重画边）与 `:1375-1382`（把画布自己的边变化应用到手上的那份边上）。原因没有查明；猜测是取消选中的那次变化用了旧的一份边，把它又写了回去。
- **待办**：先写一条用例：选中一条边，再换一份没有它的定义。查明之后修。

## 评审页：正在改的评论在别处被删掉后，键盘快捷键一直不起作用（2026-12-25，RFC-740 复审时在界面上看到，在它之前就有，未处置）

- **看到的**：正在改自己的一条评论，它在别的标签页被删掉：编辑框连同没存的字一起消失，此后这一页的快捷键（例如多文档评审用方向键换文档）都没有反应，点别的文档也不恢复；看代码，再改一条评论并保存或取消，或者刷新页面，才会恢复。
  从前只在第一份文档上碰得到；RFC-740 之后其余文档也会收到删除，所以也碰得到。
- **依据**：`packages/frontend/src/components/review/ReviewDocPane.tsx:211` 记着正在改哪一条，评论没了它不清空；`:217-219` 据此一直告诉外层“正在输入”，外层就不处理快捷键（`packages/frontend/src/components/review/MultiDocReviewView.tsx:270`）。在 Chromium 里走过，接口与实时消息是替身。
- **待办**：正在改的评论不在列表里时，清掉这份记录；没存的字要不要留给用户，一并定。

## 评审页：别人的评论落在选中文字所在的段落时，选中的文字丢失（2026-12-25，RFC-740 复审时在界面上看到，在它之前就有，未处置）

- **看到的**：选中一段文字准备写评论，这时别人在同一段里加了一条评论，选中的文字就没了。评论在别的段落时不影响，页面也不滚动；已经打开、写了一半的评论不会丢。从前只在第一份文档上碰得到，RFC-740 之后其余文档也会。
- **依据**：在 Chromium 里走过。评论的标记由 `packages/frontend/src/components/prose/Prose.tsx` 画进正文，那一段随之重画。
- **待办**：影响小，重选一次即可。要改的话，重画之前记下选区，之后按文字位置恢复。

## 归档评语的选择器：后台重取失败时，整个选择器被错误提示替换（2026-12-25，RFC-740 复审时看到，未处置）

- **看到的**：在任务页打开“同仓检查”，在里面选归档评语。这时同一个任务里有人在选中的那份评审上增、改、删评论，选择器在后台重取所选版本；这一次请求失败的话，几个下拉框都不见了，只剩错误与“重试”。选过的内容还在，重试成功后回来。
- **依据**：`packages/frontend/src/features/review-experiments/ArchivedCommentPicker.tsx:102` 与 `:111-112` 只要有一个查询出错就整个换成错误提示，不看手上有没有数据；这种写法早就有。
  RFC-740 之前评论的消息不会让这份数据重取，从它起 `packages/frontend/src/hooks/useTaskSync.ts:62-65` 会，所以更容易碰到。用组件测试试过成功与失败两种：成功时页面没有变化。
- **待办**：出错的查询手上没有数据时才换成错误提示；有数据时保留下拉框，错误提示放在上面。

## RFC-740 有几处判断没有用例守着（2026-12-25，实现门与复审种回缺陷时查出，未处置）

代码现在都是对的；把下面的缺陷种回去，相关的用例文件仍然全绿。

- 连接对话框（`packages/frontend/src/components/workflow-editor/ConnectionDialog.tsx`），早先查出的三处：
  - 从扇出包装器里面接到外面时，提示里“内侧”与“外侧”的节点名对调。用户会看到说反了的提示。
  - 来源节点没有任何输出时，输入名显示的 `input`。这时本来就提交不了，只是字不同。
  - 目标与原目标都缺权限时先写哪一个的原因。两个原因都对，只是先后。
- 同一个对话框，最后一次小修新写的几行里的四处：
  - 换了来源端口，“包装器上别人接好的参数”名单不跟着重算。用户新建一条接进扇出包装器的边，再换成另一个来源端口，而包装器上已有同名的参数、由换之前选着的那个端口接着：默认名会占用它，提交就删掉那条没人选过的边。lint 的 hook 依赖规则会拦下这个缺陷，用例不会。
  - 手填名字时没有清掉“之后换过去的目标”。甲节点上填过名字、换到乙，乙在别处被删，再在甲上填一个新名字；乙恢复、甲又被删、对话框改显示乙时，新名字会落到乙上，而它不是在乙上填的。要另一个标签页前后删两次才碰得到。
  - 选着“复用”时，填过的名字已被占用却不让位。按代码推，再换一个目标时，本该换成默认名的地方还带着那个名字。没有专门的走法，200 串随机操作里红过 1 串。
  - “填的时候就知道会顶掉包装器的参数”这个记号，名字只是目标已有的输入时也记上。按代码推，要那个输入先消失、又出现同名的参数，才会不让位而顶掉那条参数边；200 串随机操作里没有碰到过。
  - 前两处的步骤复审时跑过，确实看得出差别，照上面写的顺序就能写成用例。
- 同一个对话框的用例“closed and opened for a new connection, the dialog uses what is there now”（`packages/frontend/tests/connection-dialog.test.tsx:2009`）几乎不会红：它要守的“关掉再打开就用现在的图”换成缺陷后照样通过，因为新建连接本来就总用现在的图。
- 导入对话框（`packages/frontend/src/components/ResourcePackageImportDialog.tsx:746-751`）：自动打开之前核对“还是不是这一次导入”；打开之前同步报告“没有未保存的内容”。这两处在 RFC-740 之前同样没有用例。
- 刷新规则：`packages/frontend/tests/ws-no-refresh-frames.test.tsx:183-194` 按 `NO_REFRESH` 这个名字找“不刷新”的规则，写成 `() => []` 的查不到。约定是写名字（`packages/frontend/src/hooks/useWsInvalidation.ts`）。
- **待办**：下次改到这些文件时补上。

## `rfc632-ci-parallel-and-acceleration` 的一例贴着自己的 15 秒上限（2026-12-25，RFC-740 验证时看到，本机，未处置；同日验证分片执行器时又红两次）

- **看到的**：`packages/backend/tests/rfc632-ci-parallel-and-acceleration.test.ts:944`（“classifies verified docs-only and frontend-test-only zero-artifact runs …”）在本机（macOS，SQLite，负载 21～25）跑 147 个后端文件时撞 15 秒上限。
  单独跑也要 14.3 秒，在修实现门的意见之前的代码上 13.3 秒（负载 20～24）。
- **归因**：与 RFC-740 无关，它没有改这条用例，也没有改它测的 CI 脚本。这一例依次起 19 次 `bash`（15 处调用，其中一处在循环里跑五种坏情形），每次跑一遍 `.github/workflows/ci-timings.yml` 里 `inspect` 那一步的脚本；慢在哪一步没有量过。
- **又见（2026-12-25，验证 `7ba9bd006` 时，本机 macOS）**：负载 35～45 时红，改动之前的代码同样红；另一次整批守卫里在 15.0 秒处红，上限临时放到 60 秒后用了 14.3 秒，改动之前的代码 12.9 秒。合到主干后负载 18，用 14.3 秒，过。
  另外它要用 `jq`：没有装 `jq` 的 Linux 镜像里它立刻红（0.1 秒），与负载无关。
- **待办**：按判断的种类拆成几例，或者量清耗时之后把上限写宽；不要只重跑。

## 机器很忙时才红的几条后端用例（2026-12-25，验证分片执行器时看到，本机的 Linux 容器，未处置）

都是撞了各自的时限，没有断言不对。当时 10 核的机器负载 28～50，同时有几个会话在跑测试；CI 上没有去查。
- 迁移层分片 7/8（PostgreSQL，三个并行）：
  - `rfc398-auto-upgrade-resume-postgresql-acceptance-published.test.ts` 的三例（`kill both` / `kill child` / `kill parent`）：约 190～197 秒，等升级走到指定的一步没有等到（`barrier/readiness timed out`）。
  - `rfc359-t19h-postgresql-migration-sequence.test.ts` 的两例（`generates immutable artifacts …`、`rejects an interrupted SQL-only append …`）：60.2～60.5 秒，撞 60 秒。
  - `release-upgrade-matrix-53-v0_19_0-postgresql.test.ts`：撞 240 秒。
- 核心层：
  - `architecture/rfc376-structural-guards.test.ts` 的“the committed counts file covers every live measurement …”：21.4 秒，上限 20 秒。
  - `rfc656-table-owner-corrections-boundary.test.ts` 的逻辑备份恢复四例与“on SQLite an older binary admits …”：15.3～39.4 秒，上限 15 秒。它先前在 macOS 夜跑上红过、已拆成每版一例，见本文“macOS 夜跑：`rfc656` …”一条。
  - `rfc662-transport-neutral-error-categories-boundary.test.ts` 的 AC-3 负对照“one changed category …”：97.6 秒，上限 60 秒。
- **归因**：不归分片执行器。迁移层六例里有五例在同样负载下用旧执行器也红；`rfc656` 与 `rfc662` 的几次都是旧执行器跑出来的；`rfc376` 那一例在另外几遍里都过。负载低时，旧执行器跑同一片迁移层，613 例全过。
- **待办**：在 CI 上见到其中哪一条，再单独立条处理；本机负载高时的红不要拿来判断改动。

## 读整份后端源码的几份守卫，机器慢的那几夜越过用例时限（2026-12 中旬的 macOS 夜跑；已修复于 `e65c0a6d1`，2026-12-25，只动用例；没有改的几份见下一条）

都是撞了时限，没有断言不对。`tests/architecture/` 下的守卫各自把约 3,900 个后端文件读一遍、走一遍语法树，平常一秒到十来秒（夜跑记录里 `rfc359-w7` 别的夜里是 1.6～11.5 秒，任务定义的几例 0.4～10.8 秒），机器整体变慢时就越线。

- **红过的**（都在 `backend-macos-nightly`）：
  - `rfc395-task-definition-boundary`，时限 20 秒：run 49494185286 上 29.7 与 24.1 秒，run 50473067676 上 21.0 秒。
  - `rfc359-w7-task-insert-lineage-completeness`，时限 15 秒：run 50610284112 上 20.9 秒。
  - `rfc395-v1-source-evidence` 的“逐个历史前缀认来源”，时限 40 秒：run 48869476199 上 54.3 秒。它读的不是源码，是 262 个历史前缀各采一遍整库指纹。
- **处置（2026-12-25，`e65c0a6d1`）**：
  - 判据之前先问这份文本里有没有相关的名字，没有就不走语法树；答“没有”是确定的。任务定义边界与两份 insert 血缘守卫（`rfc359-w6`、`rfc359-w7`）用 `census.ts` 的 `mayName`，写成转义的也认得；选“最近一次运行”、原生表的引用、provider 孪生三份各在自己的用例文件里写了一个预筛，文本里有反斜杠就照旧解析；备份临时名那份只按它自己的名字模式筛。
  - `insert(tasks)`、`insert(nodeRuns)` 两份血缘守卫与 `rfc725` 改用共用的语法树。`rfc359-w6` 从前认不出写成 `node\u0052uns` 的表名，现在报。
  - 历史前缀的走法分成四段，各有自己的 40 秒，另有一条核对四段合起来正好是全部前缀。读完一句就结束一句只省约四分之一的处理器时间，靠它回不到时限以内；让它回来的是分段。
  - 这几份守卫的时限一个都没有放宽。
- **守卫还拦得住什么**：改前改后看的是同一批文件，对真实源码的判定逐项相同；在源码里种下各类违规，新旧红在同样的用例、同样的报文上。把预筛与共用读取逐处改坏，都有用例变红，只有两处例外：历史前缀读完语句不收尾，只会变慢；备份临时名的预筛改成只看文件末尾五千个字符，没有用例会红。
- **快了多少**：同一台 Linux 容器限到 0.2 个处理器，任务定义边界从 29.1 秒到 0.5 秒，`rfc359-w7` 从 20.7 秒到 4.5 秒；限到 0.5 个处理器，历史前缀从 44.8 秒到最长一段 10.5 秒。
- **没有核对的**：真的 macOS 夜跑（慢夜是用限处理器模仿的）；Windows；那几夜机器为什么整体变慢，没有查。
- **给下一个提速的人**：要连守卫所在的共用进程一起量。`rfc716` 少解析两千多个文件之后，排在它后面的 `rfc395-run-selection-boundary` 反而变慢，在 Linux 共用进程里到过 28.4 秒（时限 20 秒），所以它也加了预筛。原因推断是前者从前替它把解析器跑热了，没有单独证明。

## 还有几份守卫自己解析整份或大半份后端源码，慢机器上余量不大（2026-12-25，做上一条时清点，未处置）

- `rfc395-run-selection-boundary`：加了预筛，清点时仍要解析 3,858 个文件里的 734 个（凡提到 `nodeRuns` / `node_runs`，或有反斜杠的）。容器限到 0.2 个处理器时 16.1 秒，时限 20 秒。
  再收窄的做法：只提到表名的文件，还须含 `orderBy`、`order by`、`max(` 或 `min(` 之一，或位于跨上下文目录，才解析。没有试过；要与旧判定逐文件对照，并给每个新条件配一条改窄就会红的用例。
- `rfc395-session-table-imports`：同样条件下 12.7 秒，时限 15 秒。
- 没有动的四份：`rfc359-w6-t28-read-modify-write`（全部文件，在模块加载时，没有用例时限）、`rfc359-w5-t20-dialect-completeness`（约 458 个文件各解析三遍）、`rfc359-w5-t19f-toplevel-column-capture`（同样的文件一遍）、`rfc359-w5-provider-runtime-exercised`（装配文件与一部分用例）。CI 上各约 1～3 秒，没有查到因此红过的记录。
  改用共用的语法树只要几行，但凡是引入 `census.ts` 的守卫都会被排进最吃内存的那几个单元，要先量内存与时间。
- `tests/architecture/` 以外还有 124 个后端用例文件提到 `createSourceFile`（另有 11 个辅助文件），没有逐个看。
- `rfc626-source-catalog-prefixes` 与上一条的历史前缀是同样的写法（迁移一步、读一遍整库，语句留在连接上），macOS 上 12～15 秒，时限 180 秒，没有红过，没有改。
- `rfc706-resource-operations-instance-boundary` 的负对照（把整份真实源码改几处再判）：Linux 共用进程里有一次用了 52.7 秒，时限 60 秒；同一时刻的旧代码 35.9 秒，另一轮两边是 6.8 与 10.8 秒，看不出是谁变慢，没有追。本机空闲时 2～3 秒；CI 上要长一些：主 CI run 51821479557 的 Linux 分片是 7.3 秒，macOS 夜跑 50473067676、50610284112、50791367284 是 6.2、6.7、11.2 秒，2026-12-17 那一次（run 50035065308）用了 42.2 秒，离 60 秒不远。

## 前端 `tasks-list-surgery` 的“离开任务页”一例偶发红（2026-12-25，RFC-740 验证时本机一次；更早在 Windows 夜跑上红过两次；对得上的原因已修复于 `51c3068c3`，2026-12-25，Windows 上是不是它，等后续夜跑印证）

- **看到的**：`packages/frontend/tests/tasks-list-surgery.test.tsx:215`（“a searched destination can commit after the task page has settled”）点了去 `/memory?tab=all` 的链接，5 秒后地址还停在 `/tasks`。本机这一次出在两遍前端整套互相重叠、不作数的运行里；其余三遍整套都没有红。
  同一例在 `e2e-cross-os-nightly`（run 50474904350）的 Windows 前端分片上也红过，当时前端没有改动（`design/RFC-725-source-control-public-operations/design.md` §8）。
- **归因**：与 RFC-740 无关，它没有改这条用例，也没有改 `packages/frontend/src/routes/tasks.tsx`。页面挂着的 `packages/frontend/src/hooks/useTaskOperationsSync.ts` 它动过：改了一段注释，把 `employee-case.changed` 明写成不刷新，结果与从前没有这个键时相同。
- **猜测**（只读了代码，没有复现）：任务页取地址用 `resolvedLocation ?? location`（`packages/frontend/src/routes/tasks.tsx:195-197`）。第一次载入还没有落定时 `resolvedLocation` 是空的，这时点了别的链接，`:219-236` 把去处的地址当成任务页的筛选条件，用 `/tasks` 盖了回去。
- **待办**：先写一条用例，在 `resolvedLocation` 为空时点别的链接。成立的话，改写地址之前先核对地址还是不是任务页自己的。
- **补记（2026-12-25）**：Windows 上不止一次，是两次，都是这一例，都是期望 `/memory?tab=all`、得到 `/tasks`：2026-12-12 的 run 49018962344（前端分片 2/2）与 2026-12-19 的 run 50474904350（前端分片 1/2，就是上面那一次）。
- **处置（2026-12-25，`51c3068c3`）**：上面的猜测成立（上文的行号是修复之前的）。新加的一例把 `resolvedLocation` 置空再点 Memory，旧页面一直停在任务列表，新页面到达 `/memory?tab=all`。任务页改写地址之前，现在先问地址还是不是自己的。
  同一个毛病在另外几页也有，一并修了；全貌、验证与两处没有处置的局限，见本文“前端：页面在用户点走之后还改写地址”一条。
- **还不能说死的**：Windows 的两次与本机的一次，是不是正好落在首次加载还没收尾的那一刻，是按代码推断的，日志里没有 `resolvedLocation`。要等后续的 `e2e-cross-os-nightly` 印证；再红在同一例，说明还有别的来路，不要当成这一条没有合入。

## 工作组里预算允许的最后一次反问，一建好就被撤掉，人答不到（2026-12-25，核对澄清页一条时读码怀疑，同日两次独立实跑复现；旧缺陷，未处置）

- **现象**：“反问次数上限”设为 N，实际只有前 N-1 次能答。默认 3 次等于 2 次，设 1 等于一次也问不成。第 N 问建好后在同一回合里就被撤销：待答列表和角标都是 0，智能体被要求自行决断，任务通常照常做完。
  打开那一轮，页面的说明是“工作组里已没有人工成员，本轮反问已撤销”，而人还在组里；补交答案得到 409。
  房间里能看到多少不一定：领队、成员的头一问、自由协作的任务批，会有一条失败的运行并带“反问已压制”；派单成员答过至少一问之后再被撤，运行记录里没有这一条，完全看不出来。
  自由协作的消息轮没有重试，被撤后这一轮直接失败；实跑里只有一个成员、上限 1，任务以“没有完成任何任务”结束，状态却是 `done`。
  **别人的问题会一起被关**：两个成员、上限 2，甲的第 1 问还开着，乙问到第 2 问，甲那一问同时被撤，甲的卡片退回重派，没等到答案就重做。
- **怎么走到**：工作组里有人工成员，同一提问方（领队、一张派单、自由协作里一个成员的任务批、一个成员的消息轮）问到上限允许的最后一次。每次都发生，与并发无关。
- **原因**：`packages/backend/src/modules/task-execution/engine/node/agent-single/runWorkgroupHost.ts:370` 在建轮之后又查一次许可，本意是补“建轮瞬间最后一个人被移走”的空隙。但它带着提问方去查，会走到“已问次数 >= 上限”（`packages/backend/src/modules/collaboration/application/clarify/workgroupClarify.ts:72`），刚建的这一轮也被数进去。随后的撤销只带任务号，把该任务所有开着的反问都关掉。
  这与 RFC-207 的设计相反：`design/RFC-207-workgroup-human-derived-clarify/design.md:90` 写明预算用满只影响新反问、不撤已经开着的；`:488` 写明上限 3 时前 3 次放行、第 4 次驳回。
- **哪些版本**：`e03369c4e`（2026-07-20，RFC-207 给反问接上预算）引入，v0.16.0 是首个含它的发布版，v0.20.1 与 `facfc5acf` 上仍在。
- **修法**：建轮之后的那次复查只传任务号，这样它只看“还有没有人工成员”；预算与“停止反问”仍由建轮之前那次把关。在用完就扔的副本里试过这一处改动，没有上库：允许的每一问都答得到，超出上限的仍被拒，别人的问题不再被关，建轮瞬间最后一个人被移走仍会撤销。
  要补的用例须走真实回合：上限 1 问一次；上限 3 连问三次都答到、第四次被拒；两个成员中一个问到最后一次时另一个的问题仍开着；建轮瞬间最后一个人被移走仍会撤销。
- **核实到哪一步**：在 `facfc5acf` 上用 SQLite 跑了两遍，做法不同：一遍在用例里走启动到恢复的整条路，一遍从源码起真实 daemon、全程只用 HTTP；都只把模型程序换成仓内替身。领队的上限 1、2、3 两遍都跑，另跑了不填与 4；派单成员跑了 1、2、3，自由协作的任务批跑了 1、2，消息轮跑了 1；另有不问到上限的对照，都答得到。
  页面文案只读了代码；PostgreSQL、领队制里的成员消息轮没有跑；起点是读当时的差异定的，没有在旧版本上跑。相关的 8 份既有用例（96 条，SQLite）在原代码和试改后都通过，所以没发现它：走真实回合的只问一次，查到上限的只单独调用许可函数。
- **不属本条的两件事**：
  - 智能体在次数用完后坚持要问，成员的卡片会失败，领队会连着 16 个失败回合后停在 `awaiting_human`。上限为 0 时也这样，前文 `clarifyBudget: 0` 那一条已记，修了本条也还在。
  - 自由协作的消息轮（含启动后的第一轮）提的问不会让任务停下：上限 3、只问 1 次，任务也直接 `done`，问题随之被撤（原因 `task-done`）。修了本条也一样，见下一条。

## 自由协作的工作组里，成员在消息轮提的反问不会让任务停下，任务照常结束、问题随之被撤（2026-12-25，复现上一条时实跑看到；旧缺陷，未处置）

- **现象**：自由协作的工作组里，成员在消息轮（含启动后的第一轮）向人反问。这一轮先是等人回答，任务随即以 `done` 结束，问题跟着被撤（原因 `task-done`）。待答数是 0，补交答案得到 409 `clarify-already-answered`；房间里最后一句是 `free-collab converged with no completed tasks`，没有一句提到还有问题没答。
  打开那一轮，页面的说明是“所属任务已结束，本轮反问已封存，无需回答”（只读了文案）。
- **怎么走到**：模式是自由协作，提问的那一轮不属于任何卡片，这时也没有开着或在做的卡片。与反问次数的上限无关：上限 3、只问 1 次也这样。
- **原因**（只读了代码）：`packages/backend/src/modules/task-execution/engine/task/workgroup/workgroupTurns.ts:1975` 的 `decideWorkgroupOutcome` 在自由协作下只按卡片判断（`:2016-2024`），没有开着或在做的卡片就算完成；领队的反问另有一项判断（`:1989`），成员在消息轮里的反问没有。任务完成之后，收尾清理把还开着的轮次关掉。
- **哪些版本**（只读了代码）：v0.20.1 的 `workgroupTurns.ts:1898` 与 v0.16.0 的 `packages/backend/src/services/workgroupWake.ts:333` 是同一句判断；没有在旧版本上跑，也没有往更早查。
- **待办**：判断完成之前，看有没有成员的反问还在等人；有就停在 `awaiting_human`，答完再续这个成员的一轮。没有试过。要补的用例须走真实回合：一个成员、两个成员各一例，第一轮就问，任务停下，回答后接着做；没有反问时照常结束。
- **核实到哪一步**：在 `facfc5acf` 上从源码起真实 daemon（SQLite），全程只用 HTTP，只把模型程序换成仓内替身；一个成员、两个成员各跑一例，都是第一轮、上限 3、问 1 次，结果相同。
  没有核实的：PostgreSQL；后来被 @ 唤起的消息轮（同一句判断）；提问时另有卡片在做的情形——按代码任务会先接着跑，等卡片都完了再撤掉问题；领队制里成员的消息轮。

## 前端：页面在用户点走之后还改写地址（2026-12-25，查 `tasks-list-surgery` 的 Windows 红时发现；已修复于 `51c3068c3`，另有两处局限未处置）

- **现象**：在任务列表、记忆、工作流、任务详情、评审（单文档与多文档）、运行观测（总览与单个任务）这几页，用户点去别的页面，地址又被原来的页面改回来，或停在一个错的地址上（例如 `/tasks/undefined?tab=chatroom`）。
  Windows 夜跑 2026-12-12、12-19 两次红在 `tasks-list-surgery` 的同一例，归到这个原因；归因里哪一步是推断，见本文“前端 `tasks-list-surgery` 的‘离开任务页’一例偶发红”一条。
- **不慢也会发生**：在浏览器里比对改前改后，下面三种旧代码在两轮比对里都出错，不需要任何请求变慢——从记忆页后退到 `/tasks?q=abc`，筛选丢了；从 `/memory?tab=all` 打开 `/tasks?statuses=failed`，筛选丢了；从记忆页后退到 `/tasks/<id>?tab=workflow-status`，又被带回记忆页。
- **原因**：导航一开始，路由的 `state.location` 就已经是目的地，而原来的页面要到目的地装好才卸载；`state.resolvedLocation` 则反过来，页面刚装上时还是来处的地址，首次加载收尾之前是空的。页面拿这两个地址当自己的去规范，就会改错。
- **处置（2026-12-25，`51c3068c3`）**：页面自己改写地址之前，先用 `packages/frontend/src/lib/page-location.ts` 的 `ownPageHref` 问地址还是不是本页；用户中途退回来，该做的改写与还没提交的搜索字照常进行。以后新加“自己改写地址”的 effect 或定时器，也要先问这一句。
- **核实**：合到当天的主干之后，十份用例文件 209 例全过；把八个页面文件换回旧的，新加的用例红 23 例，22 例红在多写的地址上，1 例是目的地一直不出现。前端整套乱序一遍，924 个文件 9071 例通过。`ownPageHref` 与真实路由逐项对照过。
  合并之前在浏览器里比过（macOS，Chromium，改前改后各一个二进制）：把目的地挂住，上面每一页旧的都把人拉回来或改错地址，新的都到达；留在页面上的 21 个地址，两边结果一样。任务与评审的接口答复是写好的替身，其余来自真实 daemon。
  没有核实的：Windows；WebKit 与 Firefox。
- **没有用例守着的两处**：任务列表规范地址时若把“替换”写成“新增一条历史”，用例不会红（改之前也一样）；记忆页离开途中若多闪一下“页签不可用”的提示，用例也不会红，它只到目的地打开为止。

### 未处置一：指派页保存成功后把已经离开的用户拉回来

- `packages/frontend/src/routes/code.assignments.tsx` 的 `closeEditor`（保存成功时调用）：只在这一页是带着 `?create=true` 或 `?employee=…` 打开的时候发生；不带这两个参数打开、再点编辑的，不会。点保存，没等保存完就去别的页面；保存成功后页面照样写自己的地址，用户被带回 `/code/assignments`。
  `?create=true` 的一种在浏览器里已复现，那时原页面已经卸载；`?employee=` 走同一句判断，只读了代码。
- 只在渲染时判断“是不是本页”挡不住，因为回调在卸载之后才跑；要在回调里读当时的地址，或让编辑框卸载后不再导航。改前改后都有，这次没有动。

### 未处置二：同一页内的切换还没完成时，迟到的数据仍会按旧地址改写

- `ownPageHref` 只分得清“是不是本页”。用户在同一页里换页签、版本或筛选，切换还没完成、数据这时到，页面按旧的筛选判断，会把用户刚选的盖掉。任务详情上已复现：正要去 `?tab=details`，任务数据晚到，地址变成 `?tab=workflow-status`。
- 只有把目的地挂住才复现得出来；什么都不挂住时结果是对的。这几页自己没有需要等待的加载，空档很短，所以没有动。以后若给这些路由加上加载步骤，要一并处理。评审、运行观测是同样的写法，没有逐页复现。

### 顺带记下：写这类用例时的两个坑

- 用例只借用页面组件、另搭一棵路由树时，页面自己的 `Route` 对象没有路径，`Route.useNavigate()` 会写到当前地址上，与应用里不同。先调用 `packages/frontend/tests/helpers/ownRoutePath.ts` 的 `giveOwnRoutePath`。
- 路由的存储把 `set(undefined)` 当成“没有要写的值”，什么也不改；要置空得写 `set(() => undefined)`。

## e2e `fusion-access.spec.ts:200` 先红后绿：刚建好的技能发起融合时被答“没有 v1 快照”（2026-12-25，RFC-740 那次推送的主 CI 里看到，原因没有查，未处置）

- **现象**：主 CI run 51895189079（`e2f611036`）Linux 端到端分片 4/4，`RFC-319 INTENT-X3` 第一次失败、重试通过，作业是绿的。失败在准备阶段：`POST /api/fusions` 答 409 `fusion-skill-unversioned`（“the target skill has no v1 snapshot to fuse from; re-save it first”），而技能是同一条用例里刚用 `POST /api/skills` 建的，整条用例 207 毫秒就失败了。
  同一份文件的前一条（`INTENT-58`，准备的步骤相同）一次通过。
- **不归那次推送**：`56b7d7de8`、`e2f611036` 没有改技能、资源目录与融合的代码（后端只动了运行时驱动、材料定义、实时频道、任务创建与引擎选择、维护服务九个文件）；同一个二进制上重试就过。上一次主 CI（run 51883291005）这一条一次通过。此前没有登记过。
- **读到的线索，没有证实**：409 出自 `packages/backend/src/modules/knowledge-evolution/application/fusionOrchestration.ts:638` 起的几行——按技能当前的内容版本去读那一版的快照（`readVersionTree`），读不到。这份用例文件是它那个 worker 最先跑的，daemon 刚起来不久。
- **待办**：查建技能的请求返回时，v1 快照是否一定已经可读（同步写，还是事后补）；daemon 启动后的头几秒有没有别的东西在动技能的版本目录。再现时保留 daemon 的日志。

## `rfc243-registry-mutex` 的“被删除打断的 fetch 只再跑一次”一例偶发红，后一例跟着撞 15 秒（2026-12-25，主 CI run 51900679076 里看到；用例自己的时序，已修复于 `6d184f7e3`，2026-12-25）

- **现象**：主 CI run 51900679076（`6d301c820`）后端分片 2/4，`git fetch beside the removal of a worktree > a fetch that a removal cut short runs once more, and not before the removal is over` 红在 `packages/backend/tests/rfc243-registry-mutex.test.ts:261`：等 20 毫秒之后应当只问过一次 git，实际已经问了两次（整条用例 24 毫秒就失败）。同一文件里的下一例 `nothing else is run twice` 撞 15 秒上限。
  同一分片里另有一条红，是那次推送自己的用例缺陷（`5858df320` 已修），与这两例无关。
- **不归那次推送**：`51c3068c3`、`7ba9bd006`、`6d301c820` 没有改这份用例，也没有改它测的 `besideWorktrees` 与 `withWorktreeRegistryLock`（`packages/backend/src/modules/source-control/infrastructure/local/gitRepository.ts`）。这两例是 `a8372f66f`（2026-12-25）加的，`besideWorktrees` 的来历见本文“Windows 上任务偶发失败、任务启动偶发失败…”一条。此前跑到它的四次主 CI（run 51859602787、51870324003、51883291005、51895189079）里都过；其中第一次的用例次序让下面说的空档没有打开。
- **原因（读代码得出，没有复现）**：`withWorktreeRegistryLock` 排队之前，先异步解析仓库的公共 git 目录（`resolveCommonGitDirKey`，同一个路径头一次要起一个 `git rev-parse`，之后走缓存）。用例先让“删除”去占锁，紧接着发起 fetch；fetch 被打断后也去等这把锁。用例里的路径并不存在，`git rev-parse` 失败后拿路径本身作键，道理一样。循环的第一轮里，两边都是头一次用这个路径，各自解析一次，谁先解析完谁先排上。“等锁”的那一边先解析完时，它在“删除”占到锁之前就过去了，第二次 fetch 于是在 20 毫秒之内发出。后几轮路径已在缓存里，没有这个空档。
  第二例是连带的：第一例在放开“删除”之前就失败了，那把锁再也没有人放，后面要等锁的调用等满 15 秒。
- **产品里**：锁仍然互斥，已经开始的增删一定占着锁，重试会等它做完。没有保证的只是还没开始的几个谁先谁后：同一个仓库的某个路径头一次用到、还在解析时，后来的可以排到前面。重试本来就不占锁、只有一次，等完之后再来一个增删照样会撞上，与这个次序无关。读代码得出，没有复现。用例把“删除”从调用的那一刻就当成正在进行，所以它看得见这个次序。
- **修法**：改用例。先把这个路径解析一次（或等“删除”确实占到锁）再发起 fetch；断言失败时也要放开“删除”，免得连累后一例。产品不必为此改：次序不影响互斥。
- **处置（2026-12-25，`6d184f7e3`，引入它的会话）**：照上面的修法，等“删除”占到锁再发起 fetch。让先到的一方慢 60 毫秒、后到的立刻有答案，旧用例 3 次全红在 `:261`（期望 1，实际 2），证实了原因；新用例同样条件下 3 次全过。种回“不等删除”“只取一次”“丢掉选项”三种真缺陷，照样变红，后一例也不再挂住。

## 数字员工：删掉或改名的文件会回来，受理了的请求不开始，过了总时限的任务反复恢复（2026-12-26，写 RFC-748 时的设计门查出，三处都复现过；旧缺陷，同日已修复）

- **删掉或改名的文件会回来**：检查点存的是整个工作区，恢复时却先克隆基线、再把检查点盖上去，基线里有而检查点里没有的文件就又出现了。
  - 图需求交付把校验过的改动交给合并请求时，目录树对不上，停在 `graph-mr-handoff-candidate-drifted`，点“继续”还是停在那里：删过或改名过已跟踪文件的改动，交不出去。
  - 一轮失败之后换干净的场景重试，工具看到的是已经删掉的文件。经典数字员工走的是同一个函数。
  - 处置：恢复出来的工作区与检查点完全一致；拷到一半失败时，原来的工作区不动。
- **受理了的请求不开始**：任务停住时，只看收件箱里排在最前面的一条能不能让它继续。合并请求的事件排在人的请求前面，自己又不能让任务继续，人点的“重新校验”“实现”受理了却不开始，还要再点一次“继续”。
  - 处置：只要有一条在等的请求能让任务继续，就继续；处理的先后次序不变。
- **过了总时限的任务反复恢复**：任务超过执行策略给的总时限之后收到请求，后台每扫一遍就把它恢复、又立刻停住，写库、发消息，没有尽头。
  - 处置：因为总时限用完而停住的，不再恢复。它从前也开始不了，只是一直在转。
- **用例**：`rfc370-employee-case-workspace-effects.test.ts`、`rfc370-v3-coarse-employee-case.test.ts`、`rfc396-case-intake.test.ts`、`rfc396-mr-bridge.test.ts`（都在 `packages/backend/tests/`）。

## 经典数字员工：一轮里的工具留下符号链接之后崩溃，以后每一轮都开不了工（2026-12-26，写 RFC-748 时只读了代码，没有跑过；未处置）

- 工具在工作区里装过依赖（`node_modules` 里有符号链接），随后崩溃或超时：越界检查只在那一轮的任务做完时才跑（没做完的，在 `packages/backend/src/modules/task-execution/application/digitalEmployeeExecution.ts:529` 就返回了），符号链接留在工作区。
- 下一轮开工前要存检查点（`packages/backend/src/modules/development-automation/application/employeeWorkspace.ts:1043`），遇到符号链接就失败；再点“继续”也一样。
- 图需求交付的同一处由 RFC-748 修：开工前先按判越界的规则看一遍工作区，不合格就恢复到上一轮开始之前。这里可以照做。
