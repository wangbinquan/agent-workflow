# RFC-748 实施计划

产品内容见 [proposal](./proposal.md)，做法见 [design](./design.md)。路径缩写同 design。

## 1. 前置

- 设计门通过，意见折入三份文档（[design §15](./design.md#15-设计门)）。
- proposal §5 的五件，用户 2026-12-27 已确认（「都按建议」）。
- 不依赖别的 RFC，也不等旧链删除。proposal §0 说的三处缺陷先于本 RFC 单独修、单独提交。

## 2. 任务

| 编号            | 内容                                                                                                                                                                                  | 依赖    | 做完的样子                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------ |
| **RFC-748-T1**  | 三件套；登记 `design/plan.md` 与 `STATE.md`；设计门；用户确认                                                                                                                         | —       | §1 满足                                                                  |
| **RFC-748-T2**  | 失败的种类与清单；校验记录写下 `failures`、基线、是哪一步发起的，候选形不成也写一条（合并请求之后也写）；读记录都走同一个函数；旧记录怎么推出来；停住的原因四处（design §3、§4、§13） | T1      | 每一种失败一个用例；没有一处没通过而清单是空的；没有候选的记录不弄断交接 |
| **RFC-748-T3**  | 启动不了的脚本算失败的步骤：单机、托管、旧的帮助程序；机器一时不够用照旧重试（design §9）                                                                                             | T1      | 今天崩掉的那个用例变绿                                                   |
| **RFC-748-T4**  | 开工前先收拾上一轮；从没通过的候选开始；过期的不恢复（design §5）                                                                                                                     | T2      | 崩掉、符号链接、有人推送三种用例变绿                                     |
| **RFC-748-T5**  | 材料：目录、索引、上限、按摘要放文件、提示词前面的一段（design §6）                                                                                                                   | T2、T4  | 工具拿到失败清单与文件                                                   |
| **RFC-748-T6**  | 给页面的状态；digital-employee 的投影多一个时限（design §8）                                                                                                                          | T2      | 每一种状态与次序各一例                                                   |
| **RFC-748-T7**  | 请求：`repair`、核对、去重、新的错误代码、`graph-case-terminal`、“重新验证候选”的一条（design §7）                                                                                    | T6      | design §7 每一行一个用例                                                 |
| **RFC-748-T8**  | 在 `implement-change` 停住后“继续”（design §10）                                                                                                                                      | T4、T7  | 调研的那个用例变绿                                                       |
| **RFC-748-T9**  | 合并请求之后：同一个按钮、`care.json`、冲突候选没有按钮（design §11）                                                                                                                 | T5、T7  | 同一个合并请求多一个提交，标题不变                                       |
| **RFC-748-T10** | 页面的提示、按钮、窗口与文字（design §12）                                                                                                                                            | T6、T7  | 页面用例；两种语言、浅色与深色都看过                                     |
| **RFC-748-T11** | 浏览器用例一条，自己一个文件，用仓内的假运行时                                                                                                                                        | T5～T10 | 编译好的程序上走通                                                       |
| **RFC-748-T12** | §3 的登记；文档与积压（§5）                                                                                                                                                           | T2～T11 | —                                                                        |
| **RFC-748-T13** | 集中验证；proposal AC-9；实现门；修复并复验                                                                                                                                           | T2～T12 | 结论写进 design                                                          |
| **RFC-748-T14** | 发布，按提交号看 CI；索引与 `STATE.md` 标 Done                                                                                                                                        | T13     | —                                                                        |

全部实现与用例写完之后集中验证一次，不拆推送。

## 3. 登记与要先读的旧用例

- 错误码：`BT/fixtures/rfc662-error-code-status-oracle.json`（已列代码的抛出处数目）；两种语言的文字。
- `BT/architecture/rfc726-workspace-ref-brand-boundary.test.ts:881-887`、`:1601-1605` 数 `mrCare.ts`、`platformWorkItems.ts`、`employeeWorkspace.ts` 里工作区引用的转换个数。
- 新的后端用例登记到共享池；新的浏览器用例登记到 `scripts/ci/e2e-shards.ts` 与 `architecture/e2e-capability-ledger.json`。
- 给步骤结果加 `notStarted` 之后，手写步骤结果的旧用例要跟着看：`BT/rfc396-verification.test.ts`、`BT/rfc396-mr-lifecycle.test.ts`，以及用到 `VerificationStepResult` 的其他几份。
- 自己动手拼出要改的几块的用例，签名一变就要跟着改：`BT/rfc396-mr-bridge.test.ts`、`BT/rfc396-verification.test.ts`、`BT/rfc396-execution-consumption.test.ts`、`BT/rfc396-h6-reimplementation.test.ts`、`BT/rfc396-workspace.test.ts`、`BT/rfc396-review-regressions.test.ts`、`BT/rfc396-design-application.test.ts`、`BT/rfc701-acceptance-review.test.ts`、`BT/rfc507-graph-development-evidence-and-acceptance.test.ts`、`BT/rfc370-m2-verification.test.ts`、`BT/rfc370-verification-command-family.test.ts`、`BT/rfc396-behavior-execution.test.ts`、`BT/rfc733-hosted-development-locations.test.ts`、`BT/rfc601-employee-compositions-required-providers-boundary.test.ts`、`BT/helpers/graphDesign.ts`、`BT/helpers/graphLimitationReview.ts`。
- 改之前先读：`BT/rfc396-verification.test.ts:726-729`、`:868-872`，`BT/rfc396-h6-reimplementation.test.ts:178-233`，`BT/rfc396-mr-lifecycle.test.ts:651-701`，`BT/rfc396-mr-bridge.test.ts:736-791`、`:1762-2183`，`BT/rfc396-case-intake.test.ts:22-116`。没有一个锁着那句固定的话，也没有一个锁着“继续”的缺陷。

## 4. 规模

后端约 900 行（两个新文件，约 18 个改动的文件），前端约 300 行（一个新组件），用例约 1,400～1,800 行。

## 5. 文档

- `docs/audit-backlog.md:5979` 那一条：写明去处——活着的路由本 RFC 解决，旧链随删除消失。
- RFC-396 的 `usage.md:14`：校验失败之后怎么办。
- RFC-310 的实施计划第 257 行（T57）把“`verification.repair` 的循环与预算”标成已完成，代码里不是；加一句更正，指向本 RFC。
- RFC-735 design §7 第 1 条加一句去处。
- `docs/audit-backlog.md` 新加三条：图类型改好了、经典数字员工还有的三处毛病，都只读了代码，没有跑过。留下符号链接之后开不了工（design §13）；冲突由人解决之后要点两次“已处理，继续工作”（design §16）；流水线修复被合并请求的消息顶掉（design §17）。

## 6. 验收清单

后端用例只写文件名，省去 `.test.ts`，都在 `BT` 下，数据库用例两种引擎都跑；页面的在 `packages/frontend/tests`，省去 `.test.tsx`。“走过”指在编译出来的程序上照着做了一遍（本机 macOS，单机部署，SQLite；工具是经公开接口登记的真程序，代码托管是仓内的假服务）。
跑过的（2026-12-30，实现门两位评审各看两遍、意见都修完之后；本 RFC 与 RFC-746、RFC-747、RFC-749 合到一起的树）：

- 后端：与本 RFC 有关的 251 份用例，SQLite 2,957 条；碰数据库的 138 份，PostgreSQL 1,192 条。
- 20 份录制的回答，两种引擎都跑过，本 RFC 没有改变其中一条。
- 页面用例 82 份、1,285 条；守卫 425 份。共享包 2,603 条、假服务 117 条，在复查之前跑的，这两个包此后没有改过。
- 浏览器用例在编译出来的程序上（macOS、Chromium）：本 RFC 的一条，与图需求交付原有的五条，都在最后的代码上又跑了一次。
- 换工作区的时候杀掉服务，真的杀（单机，macOS，工作区里多放了 4,000 个文件），四个时刻各一次：重新启动之后都接着做完，文件一个不少。也是复查之前跑的，这一段代码此后没有改过。
- 带两个上传文件的任务（一个要入库，一个只给工具参考），在编译出来的程序的页面上发起，走到合并请求：工具在请求写的位置读到两个文件，合并请求里只有要入库的那一个，任务页列出两个。
- 没有跑、由推送之后的 CI 跑：Windows、Linux 与 WebKit 上的浏览器用例，已发布版本的升级矩阵。

- [x] AC-1：那一轮的提示词与文件里有失败的步骤、退出码、日志；不点按钮再次实现的，交给工具的内容与以前一样。
      用例：`rfc748-repair-round`“the tool gets the failure with its logs and reports, changes one file, and the whole change is delivered”“an agent, a workflow and a program get the same material and the same directions”“an implementation that is asked for once more, without a repair, gets what it always got”；逐字节的比较在 `rfc396-h6-reimplementation`“… a re-implementation without a repair gets the input of the first round, byte by byte”。走过。
- [x] AC-2：第二轮只改一个文件，交付的提交仍含第一轮的全部改动，含删掉与改名的；文字取自写全的报告。
      用例：同一份的第一个用例（第一轮删一个、改名一个，第二轮换场景重试一次）；浏览器用例 `e2e/rfc748-graph-verification-repair.spec.ts`。走过。
- [x] AC-3：报告只写了修复的再次失败，清单点名缺哪几项；下一轮拿得到清单与以前每一轮的报告。
      用例：同一份“a report about the repair alone fails by the name of what it lacks, and the next round gets every earlier report”。走过（每一轮拿到的 `earlier/` 多一份）。
- [x] AC-4：“交给工具”的每一种都走到按钮；“留给人”的每一种都没有按钮，并写明做什么。
      用例：`rfc748-verification-failures`，十种交给工具的各一例，都到 `available`；`rfc748-repair-requests`“what only a person can settle offers no repair”；页面 `rfc748-repair-notice`“every kind of failure has a name, and for people what to do about it”，两种语言。设计结构有问题（`structure-invalid`）今天走不到，只由纯函数的用例看着（design §16）。
- [x] AC-5：脚本没有执行权限、第一行写的解释器不存在时，单机与托管都是一个失败的步骤。
      用例：`rfc748-verification-script-start`，本机、任务容器的启动器、旧版帮助程序三种；在 macOS 与 Linux 上都跑过。单机走过。托管一侧只对着假的平台跑过，没有在真的 CrewStation 上跑。
- [x] AC-6：proposal §4 的每一行都有用例，见下表；两种数据库都跑。
- [x] AC-7：工具崩掉之后接着原来的请求做，改动还在；留下符号链接时那一轮的改动去掉，也能继续、也能修复。
      用例：`rfc748-repair-round`“going on after a repair that crashed keeps its changes, its failure and its request”“after a repair that crashed, another repair starts from the candidate that failed”，符号链接八例（报告合格、不合格、崩掉、超时，各“再修一次”与“继续”）；崩掉的那一轮把东西都写完了的，R“the first implementation wrote everything and ran out of time: …”；还没有做完就要“重新验证候选”的，同上两例与 R“a repair that could not even start has written nothing: …”。看护的一轮：`rfc748-repair-after-merge-request`“a review repair that … and left a link is done again in the workspace it started in”（崩掉、超时各一例）“a review repair that crashed without a link goes on with what it had done”。
- [x] AC-8：合并请求之后的评审修复没通过 → 按钮 → 工具拿到失败与那条意见 → 同一个合并请求多一个提交；合并冲突的没有按钮；别人推送的提交不被撤掉。
      用例：`rfc748-repair-after-merge-request`，十四例，流水线的修复没通过、再修一次的也在里面。走过：评审意见修坏一项校验 → 按钮 → 同一个合并请求多一个提交；工具正在修的时候目标分支合入了别的东西，修复照样进了同一个合并请求；别人推送之后没有按钮，他的提交还在；合并冲突由人解决、推送之后马上点“已处理，继续工作”，任务接过去。流水线的修复没有在编译出来的程序上走过。
- [x] AC-9：在编译好的程序上走一遍：失败 → 窗口 → 修复 → 通过 → 交付的文字写全部改动；两种语言、浅色与深色都看过。
      浏览器用例一条；另外照着做过四段，每一种状态都拍了图看过。能修复时的提示与窗口、最长的清单、合并冲突的提示，看了全部八种样子：中文与英文、浅色与深色、1280 与 390 宽；其余状态看了两种：中文、浅色、1280 宽，与英文、深色、390 宽。

proposal §4 的每一行（**R** `rfc748-repair-round`，**Q** `rfc748-repair-requests`，**M** `rfc748-repair-material`，**F** `rfc748-verification-failures`，**MR** `rfc748-repair-after-merge-request`，**N** `rfc748-news-and-work`，**W** `rfc748-finished-work`，**P** 页面的 `rfc748-repair-notice`）：

| 情形                                                                                         | 用例                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 修好了，报告也完整                                                                           | R“the tool gets the failure with its logs and reports, changes one file, and the whole change is delivered”                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 又没通过                                                                                     | R“a report about the repair alone fails by the name of what it lacks, …”；P“the window says what the tool gets and what a repair costs”                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 工具什么都没改                                                                               | Q“the repair names the approval to go on with, how often it was tried and whether that changed anything”；P 同上                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 修复弄坏了别的地方                                                                           | MR“a review repair that fails goes to the implementing tool with the comment, and becomes the next commit”（整个候选重新校验）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 已经有一个实现请求在等或在跑                                                                 | Q“an implementation request counts from the moment it is accepted until its round has ended”“a candidate of design version … is not verified again before the implementation somebody asked for is finished”（在等的、崩掉的、从来没有启动过的）                                                                                                                                                                                                                                                                                                                                                                                                     |
| 正在校验，或任务正在做别的                                                                   | Q“a verification that waits, one that was just accepted and any other work in progress keep it busy”“in a Case that waits, a request counts from the moment it is accepted, before its event arrives”（四种请求）；R“a task that waits offers and accepts no repair during …, and offers it again afterwards”（澄清、再审一次各一例）                                                                                                                                                                                                                                                                                                                |
| 上一轮修复做完了，验证却没跑成                                                               | R“a finished repair whose verification crashed is verified, not thrown away”；Q“only a finished round that wrote into the workspace leaves changes that nobody verified”                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 失败之后澄清了设计，或把同一份依据又审了一次                                                 | R“after … the task waits, the repair is still offered, and it starts from the candidate that failed”（澄清两例：工具写不写确认；再审一次一例）“a clarification that changes a requirement takes the repair away: …”；Q“a Case that waits goes on offering the repair until the code has moved on”；工具写了什么都不改动确认，在 `rfc396-execution-consumption` 与 `rfc396-graph-planning`                                                                                                                                                                                                                                                            |
| 合并请求有了新的提交或意见，还没有处理                                                       | Q“news of the merge request or another commit below the workspace makes a failure outdated”“in a Case that waits, a failure whose code is gone says nothing: …”“in a Case that waits, an implementation or a verification under way is named although the code has moved on”；N“after the verification failed: the failure is out of date, and the task says once that the work is gone”；MR“after somebody else pushed, no repair starts from a failure of the code before”“a commit pushed after the repair was accepted stays, and the tool hears that the failure may be out of date”                                                            |
| 工具做到一半，或做完还没有发布，目标分支合入了别的东西，或合并请求来了意见、外部审批有了结果 | W 的“something else was merged into main”一组，九个时刻：做到一半、两步之间三处、校验没跑成、候选没形成、通过之后又要求校验三种；上传的文件不见了的另有一例；N“after the verification failed: …”“after the tool of a repair crashed: …”“three pieces of news in a row: …”“a conflict with main: the work is published before the workspace is rebuilt for the conflict”“news of an approval outside of the code host, …”“the code host does not answer when the news is looked at: …”“the repair of a comment was pushed and the answer of the code host was missing: the comment gets its answer, with …”；规则的每一格在 `rfc748-interrupted-work` |
| 做完还没有发布，别人往合并请求推送了提交                                                     | W 的“a colleague pushed to the merge request”一组，同样九个时刻，与上传的文件不见了的一例；W“a clarification took its place, and nothing is due when a colleague pushes: …”“…, and the repair of a conflict with main rebuilds the workspace: …”“the repair of a comment takes it along: a later push replaces nothing that is missing”；N 的同名一组：没有通过的、修复崩掉的、说过之后再要一次的                                                                                                                                                                                                                                                    |
| 没通过的是合并冲突的修复                                                                     | MR“a merge conflict that was repaired wrongly is left to the person, and the task takes their resolution over when they go on …”（平台看到那次推送之后、之前各一例）；Q“a candidate that solves a merge conflict is not repaired here, in earlier records either”                                                                                                                                                                                                                                                                                                                                                                                    |
| 批准之后设计改过                                                                             | Q“… the page does not offer a repair, or the request is refused with its own code”；P“a design that changed after its approval is reviewed again, not repaired”                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 人工验收刚判为不通过                                                                         | R“an acceptance that a person judged as failed goes to the tool at once, without the person”；F“a person who judges a check changes the list at once, without another verification”                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 失败的记录读不出来                                                                           | Q“a failure whose … is gone cannot be handed over, and is still shown”                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 日志与报告太大、文件太多                                                                     | M“of 200 failures the first ones are listed, the others are counted”“a report of 5 MiB and the last of 500 files stay out and are named, for the tool and on the page”“a list too long for one file is cut …”“of twelve rounds the reports of the last ten are there, the newest first”；托管部署上最长的一份写得进去：M“the longest text fits into one command of a hosted deployment, whatever it consists of”；Q“a file that a repair cannot get is named with its size and the reason”                                                                                                                                                           |
| 已经做过的人工验收、对限制的裁决                                                             | P“the window says what the tool gets and what a repair costs”                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 任务设了时长或 token 上限                                                                    | P 同上，以及“the window leaves out what does not apply”                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 任务超过自己的时限                                                                           | R“a task past its time limit offers no repair before anybody tried to go on, and takes no request”；Q“a Case past its time limit offers nothing although it was never continued since”                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 任务已经结束                                                                                 | Q“nothing is said about a repair before a verification, after one that passed, and once the Case is over”；P“nothing is said about a repair once the task has ended”“an open window says that the task has ended”                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 升级之前就停在失败上的任务                                                                   | R“a failure that an earlier version recorded can be repaired, also after a round that left …”；F 的每一种都另读一遍没有清单的旧记录（候选没形成的除外：旧版本那时不留记录）                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## 7. 发版说明

下一次发版时抄进去。

**图需求交付：校验没通过之后**

- 设计页上没通过的提示多一个按钮“把失败交给实现工具修复”：实现工具在没通过的候选上接着改，拿到失败的步骤、日志与测试报告，改完自动重新校验整个候选。沿用已批准的依据，不用重新审核；每一轮都由人点。升级之前就停在失败上的任务也能用，超过自己时限（默认建立后 30 天）的除外；停在“没有形成候选”上的，以前没有留下记录，先点一次“已处理，继续工作”，按钮才出现。
- 合并请求之后，评审意见与流水线的修复没通过时同样有这个按钮，修好后是同一个合并请求的下一个提交。合并冲突的修复没有按钮，提示里写明做什么。
- 任务停住的原因写明失败了什么。以前是一句固定的话，照着那句话做判断的脚本要改。
- 校验脚本启动不了（没有执行权限、第一行写的解释器不存在）算这一步没通过，原因在日志里。以前整次校验报错，没有结果。
- 实现那一轮没跑成时，“已处理，继续工作”接着做原来那个请求，已做的改动还在。例外：那一轮留下了符号链接，或写了不许写的地方，它的改动全部去掉。
- 实现请求已经受理、还没做完时，不能“重新验证候选”；停在半路的也算，先点“已处理，继续工作”把它做完。任务超过时限时也不能点，以前点了不会有结果。
- 没通过之后澄清设计，或把同一份依据再审一次：做的时候没有按钮，做完按钮还在；设计因此改过、原来的批准不能用了的，写明要重新审核。
- 一并修好的旧缺陷，八处：
  - 带上传文件的图需求交付能启动了；从前启动报错，任务页也打不开。已经那样留下的任务，升级后能打开。
  - 合并请求建好后头一件事就是合并冲突的，冲突修复能开工了。停在 `reaction-dispatch: frozen platform artifact is missing or linked` 的任务，升级后点“已处理，继续工作”。
  - 人解决了合并冲突、推送之后马上点“已处理，继续工作”，任务会重新读取合并请求。以前要等平台自己看到那次推送（没有 webhook 时 30 秒看一次），点早了又停在原来的原因上。
  - 评审、流水线的修复崩溃或超时、又留下符号链接的，点“已处理，继续工作”能接着做了。
  - 定时复核流水线不再挡住已经受理的请求。
  - 合并请求来了消息（目标分支合入了别的东西、有了意见、外部审批有了结果）时，做到一半的实现、校验与发布会接着做完。以前做完的修改没有下文，任务写着在等合入。别人往合并请求推送了新的提交、而做完的修改还没有发布的，任务停住，写明怎么办，没有通过校验的也一样。评审意见的修复已经推上去、只是没有等到代码托管回答的，意见照样得到答复。升级时已经开着的任务也适用。
  - 澄清设计、采纳页面上生成的设计提案之后，没有改到的核对保留确认，不用全部重新确认、重新审核。
  - 重建或恢复工作区时进程停了，不会再在残缺的工作区里接着做，把缺的文件当成删除交付出去。经典数字员工同样适用。

- 升级之后不恢复备份、直接换回 v0.20.0 或 v0.20.1 的：在新版本上走过一段的图需求交付任务，有三种在旧程序里接不下去，只是报错、不改数据，见[灾难恢复手册 §1.3](../../docs/disaster-recovery.md#13-pre-migration-自动备份) 限制的第 8 条。

**自己搭实现工具的**

- 由新按钮开始的那几轮：输入多一个键 `materials.verificationFailure`；本轮的输入目录里多一个 `verification/`，放着失败清单、日志、测试报告与以前各轮的报告；环境变量 `DIGITAL_EMPLOYEE_MATERIAL_INSTRUCTIONS` 开头多一段话。工作流工具的输入多同一个键。不是由它开始的，一字不变。
- 报告仍要写全部改动，不能只写这次修复：平台只采用最后一轮的报告。

**接口**

- `POST /api/development-designs/:id/implementation-requests` 多一个可选字段 `repair`。新的错误码都是 409：`graph-repair-already-requested`、`graph-repair-busy`、`graph-repair-verification-outdated`、`graph-repair-nothing-to-repair`、`graph-repair-evidence-unreadable`、`graph-case-expired`；任务已经结束时答 `graph-case-terminal`，也是 409，以前是 500。
