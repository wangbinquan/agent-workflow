# RFC-751 实施计划

产品内容见 [proposal](./proposal.md)，做法见 [design](./design.md)。路径缩写同 design。

## 1. 前置

- 设计门通过，意见折入三份文档（[design §13](./design.md#13-设计门)）。
- 用户确认 proposal §5 的九件与 §6 的影响清单，并批准整份（2026-12-29 已批准）。批准之前不动代码。
- 不依赖别的 RFC。与 RFC-746～749 改的文件几乎不重叠；重叠的是两份 i18n、`packages/shared/src/schemas/task.ts`、`taskWorkspacePrune.ts` 与登记类文件，后上库的一方合并后重新生成。
- 设计门查出的两处旧缺陷（合并时按文件名对账、最低 git 版本）先各自修好上库，不放进本 RFC。

## 2. 任务

| 编号            | 内容                                                                                                                                                                                               | 依赖    | 做完的样子                                                                                                                                                                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **RFC-751-T1**  | 三件套；登记 `design/plan.md` 与 `STATE.md`；设计门；用户确认                                                                                                                                      | —       | §1 满足                                                                                                                                                                                                                                                                                                       |
| **RFC-751-T2**  | 让路：谁等、谁先交（design §6.1），策略端口的 `handOver` 与身体里只交不启动的那一趟（§6.2），两张状态表各一条边                                                                                    | T1      | D 交出来，X 才开始；并排、嵌套、分片都对                                                                                                                                                                                                                                                                      |
| **RFC-751-T3**  | 接着做：同一条运行、新目录、进度留下、读到的重新记、这一轮里哪些过期（§6.3）；读到旧的、没让过路的 D（§6.5）；连后面的一起重试时，还开着的包装器不写占位（§3.4 最后一段）                          | T2      | “scheduler stalled” 的几种今天就有的走法变绿，两种画法都不从第一轮重来                                                                                                                                                                                                                                        |
| **RFC-751-T4**  | 让不成的时候：合并出错能再试、外面几层也留得住、抛错时收住运行、让过路之后失败的接得下去、目录没有了、清理留下还要用的、不等旧的问题（§6.6）；自动提交等收尾，记号跟着位置（§6.4）                 | T3      | design §10 第 17～21 条                                                                                                                                                                                                                                                                                       |
| **RFC-751-T5**  | 清单：一段一段的一条规则、进度多记几项、停下时写全、外层重新开始时往外看、`--no-renames`（§4）                                                                                                     | T3      | design §10 第 1～3、22 条                                                                                                                                                                                                                                                                                     |
| **RFC-751-T6**  | `wrapperBody.ts`、新起因、调度器的规则与索引、停着的包装器被重试叫起来、账本开哪一条（含结构的比较、旧身体里没有开始的运行）、重试失败而没有完的包装器、重试提问的节点不带上接问题的（§3.1～§3.4） | T4、T5  | 交给跑完的包装器里的节点、重试、退回三种都真的执行；design §10 第 14 条                                                                                                                                                                                                                                       |
| **RFC-751-T7**  | 循环从停下的那一轮接着、上限怎样数，数轮数的几处（§5）                                                                                                                                             | T6      | design §10 第 5、6 条                                                                                                                                                                                                                                                                                         |
| **RFC-751-T8**  | 下发时的规则、去掉一种拒绝与它的代码、没有下发的问题让任务停住、评审放重跑的地方（§3.3、§3.5）                                                                                                     | T6      | `rerun-out-of-reach` 的表按新规则                                                                                                                                                                                                                                                                             |
| **RFC-751-T9**  | 判活、统计、首次与重跑之分、运行身份、起因表、MCP 文字与 `raise_task_question` 的必填参数（§8）                                                                                                    | T6      | 每一处一个用例。外部工具的录制：`rfc672-mcp-surface.json` 只改这几个工具的几行；`zod3-json-schema-digests.json` 不动（那是升级之前用 Zod 3 录的），在 `BT/zod4-contracts.test.ts:116-132` 照 `tool/save_clarify_draft` 的样子写一行新的；`BT/rfc329-mcp-gate-tools.test.ts:183-188` 的样例补上 `targetNodeId` |
| **RFC-751-T10** | 卡片的两个字段与说明、包装器的名字、画布上的标题、拒绝的文字、运行记录的名字（§7）                                                                                                                 | T8      | 页面用例；两种语言                                                                                                                                                                                                                                                                                            |
| **RFC-751-T11** | 其余用例（design §10）与要改的旧用例；§3 的登记；文档（§5）                                                                                                                                        | T2～T10 | —                                                                                                                                                                                                                                                                                                             |
| **RFC-751-T12** | 集中验证：两种数据库、真的服务上逐处杀掉、托管的假帮助程序、编译好的程序上走两遍（proposal AC-8）；实现门；修复并复验                                                                              | T2～T11 | 结论写进 design                                                                                                                                                                                                                                                                                               |
| **RFC-751-T13** | 发布，按提交号看 CI；macOS 端到端的证据；索引与 `STATE.md` 标 Done                                                                                                                                 | T12     | —                                                                                                                                                                                                                                                                                                             |

全部实现与用例写完之后集中验证一次。T2～T5（让路）与 T6～T10（接着跑）可以是同一次推送里的两笔提交，次序不能反（design §6.10）。

## 3. 登记

- 新的后端用例登记到共享池（`bun run sync:backend-pool`）；真的杀服务的用例是子进程用例，同时在 Linux 上跑过再上库。
- 错误码：`BT/fixtures/rfc662-error-code-status-oracle.json` 去掉一个代码，`BT/rfc662-transport-neutral-error-categories-boundary.test.ts:476` 的计数少一（1127 → 1126，以上库时的数为准）；`BT/rfc442-collaboration-facades-out-of-services.test.ts` 的常数；两种语言的文字。
- 读运行历史多几处：`rfc395-selection-semantics-ledger.json`；`BT/rfc395-a3-oracle-query-cost.test.ts:299` 只在继续一条接着跑的时候多一次读。
- 语句的记录：`BT/rfc688-question-board-goldens` 三段、`BT/rfc685-review-decision-goldens` 十五段、`BT/rfc681-task-route-command-goldens` 一段（重试时先略过反问节点，不再为它去读）在两种数据库上重录；改了语句或文字的，二十个记录套件两种数据库都跑一遍。
- 起因的三张表、两张状态表的穷举（design §10）。
- 接口覆盖账本 `architecture/e2e-capability-ledger.json`：卡片的说明随现有的看板用例。

## 4. 规模

原型改了 45 个源码文件，+1,580／−365 行（不含用例），两条规则都在里面：约三分之一是清单，三分之一是让路与调度，其余是接着跑、评审与重试。它没有统计、判活、清理、卡片与页面、换掉的说明文字，这些估计再加 400～500 行。原型只证明走得通，不照搬。用例约 2,500 行。

## 5. 文档

- `docs/audit-backlog.md` “真跑时另查出、单独一笔修的三处”与它下面的“还剩”：改准已经不成立的几条，结掉 “scheduler stalled” 那一条。
- design §12 “留下的”几条，草案落档时先登记，与已有条目重复的并进去；任务只在等评审时，问题收得下、派不出去（`illegal-task-transition`，`TE/infrastructure/humanGateTaskTransition.ts:104-117`）。
- `design/design.md` §6.4、§6.5：接着跑、让路、清单的式子、结掉“跨代 interplay”这个开放点。
- `design/design.md` §6.4 “仍最多执行 N 轮，不会多跑第 N+1 轮”：接着跑时重新数。
- 八处旧裁决各加一句，指到本 RFC（design §6.9）：RFC-098 第 6 条修订，RFC-354 D4，RFC-144 D5 与 D13，RFC-130 `design.md:263`（D29），RFC-162 `design.md:127-137`，RFC-616 `design.md:229`、`:276`，RFC-109 `design.md:272`、`:293`。
- `design/proposal.md:268-270`（git 包装器的输出 = 之后的样子减去之前的）与 `:279`、`:304-307`（循环的上限）：产品说明本身。
- `design/design.md:909-937` §6.7：失败之后包装器的哪一条接着跑，还开着的包装器让路。
- `CLAUDE.md:254-255`：git 包装器、循环包装器的两句说明，实现上库时一起改，先给用户看。
- `docs/workflow-yaml.md`：git 包装器的清单（`:210-212`）；里面的节点读到的是包装器打开时的外面的值（`:217-219`）；每进入一次开新的一代（`:255-260`）；自动提交等让过路的包装器收尾。
- `docs/architecture.md:79-84`：git 包装器记录什么、循环到 `maxIterations` 为止；包装器只在收尾时合并一次的说法加上让路。
- `docs/troubleshooting.md`：任务失败而任务目录里有没提交的改动，可能是让过路的包装器留下的。

## 6. 验收清单

后端用例只写文件名，省去 `.test.ts`，都在 `BT` 下。写“两种引擎”的，SQLite 与 PostgreSQL 17 各跑一遍；用例里的任务是真的跑的：真的调度器、真的 git 目录，代理照剧本回答。

跑过的（2026-12-29～30，本 RFC 与 RFC-748、749 合到一起、并进 `main` `5595802d8` 的树，macOS）：

- 新写的十八份：SQLite 285 条，PostgreSQL 17 112 条（四份不用数据库）；杀服务的与托管的两份，另在 Linux 容器里两种引擎各跑过一遍。
- 改过的 35 份、走同一批入口的 272 份、与包装器有关的 62 份、写页面一方的改动碰到的 181 份：两种引擎各跑一遍，各 6,320 条，最后都过。PostgreSQL 上第一遍有四条没有过：三条超过了用例自己的时限（两条单独重跑就过；`lifecycle-property` 的一条限 15 秒，单独跑也超，改动之前的产品在这台机器上要 23 秒，放宽之后都过）；一条是 `rfc311-perf-guards` 要两种引擎在同一个进程里比，那样跑就过。`shared` 包改过的 3 份 29 条，都过。
- 行为录制 25 份，两种引擎都对得上。其中四份有重录过的段落：把没有散列的记录与改动之前的逐次比过，只是多读或少读了几次、看板的回答多两栏、外部工具的说明换了文字，决定的结果、写下的行与事件都没有变。
- 守卫 425 份。规则改坏 53 处，52 处有用例变红；剩下一处只是多合并一次空的，结果没有差别。
- 实现门之后改过的一遍（2026-12-30，在 `9513664b1` 上）：改过的 43 份，两种引擎各 793 条；提到这些代码、用同一批装置的另外 371 份，SQLite 4,510 条，其中 201 份在 PostgreSQL 17 上 2,467 条。SQLite 在 macOS 上跑，PostgreSQL 的一遍在 Linux 容器里跑；杀服务的、托管的、合并与提交的几份另在 Linux 上用 SQLite 跑过，68 条。守卫 315 份，2,645 条。最后都过。
- 这一遍里，行为录制有三份重录过（评审决定、评审派发、问题看板）：没有散列的记录与改动之前的逐次比过，只是查找时多带了身体或轮次、拒绝里多了节点的编号，结果、写下的行与事件都没有变。规则改坏 75 处，74 处有用例变红；剩下一处（分片包装器的汇总认哪几份）结果没有差别：新身体里做的那几份总比旧的新。
- 卡片与文字一方，与引擎的合好之后（2026-12-30，macOS）：页面全部 938 份 9,608 条；看板与反问有关的 57 份，SQLite 989 条，其中要数据库的 21 份在 PostgreSQL 17 上 422 条；守卫与读整棵源码的 376 份 4,221 条；`shared` 222 份 2,603 条；浏览器用例 `question-to-finished-wrapper` 与 `task-question-reassign` 4 条。最后都过。规则改坏 49 处，都有用例变红。
- 修完之后的五遍（2026-12-30，macOS 与 Linux 容器，并进 `main` `bcd6854b2` 之后的最后一版）：改动碰到的 378 份，SQLite 4,457 条，其中要数据库的 217 份在 PostgreSQL 17 上 2,924 条；守卫与读整棵源码的 692 份 6,928 条；其中行为录制 20 份，SQLite 467 条、PostgreSQL 466 条（几份重录过，没有散列的记录与改动之前的逐次比过，只是多读了几次）；页面全部 938 份 9,617 条（之后没有动过页面）；要单独跑的三份各 6、15、17 条；与提问、评审、包装器有关的浏览器用例 49 份 183 条（macOS，另 1 条本来就跳过）。最后都过。
- 随机的：461 段随机次序（另有 40 段在 PostgreSQL 上），服务杀过 193 次（PostgreSQL 24 次）。787 张随机图先同步工作流、再给几个节点的问题一起下发，7,324 个回合；后来的 343 张里，剪断线的没有再失败，把线掉了头的有两张失败一次、继续就做完，登记在 `docs/audit-backlog.md`（同一节第 30 条）。第三遍起，规则改坏 133 处，24 处头一次没有用例变红，各补一条，再试都变红。最后两笔另外试过，没有变红的也各补了一条。
- 编好的程序上走过五种（那时“全部下发”分批那一笔还没有写，合并出错后重试的规则后来又改过一次）：合并出错之后继续再重试、同时还有问题开着、剪断一条线、新加两条线、同一个节点的两种问题先后各跑一次。都与设计写的一样。
- 上库之后（`ea54e32fd`）：整层用例、真 PostgreSQL、迁移、Linux 与 Windows 端到端在主 CI run 52919124947 里都过，这一次运行整体是红的，只红在依赖公告那一步（与本 RFC 无关，`docs/audit-backlog.md` 末尾）；`windows-platform` run 52919124848、`e2e-macos` run 52919125059 都过。没有跑过：真的托管平台与它的镜像。

- [x] AC-1：§3 的 1～8 条各有一条真的跑任务的用例，改动之前是红的。
      用例，两种引擎：第 1 条 `finished-wrapper-goes-on`“a node that answers without changing a file leaves the list full, and the review behind it asks again”；第 2 条同一份“not what another node changed in between, nor what it put back itself; …”；第 3 条 `finished-loop-goes-on` 五条；第 4 条 `open-wrapper-stands-aside`“and goes on with the same run, in the same round”六种画法；第 5 条同一份“a person's own question, as soon as it is sent and not before; …”；第 6 条 `finished-wrapper-goes-on`“in a loop that is still open: the node in this round, and the one that asked waits for it”；第 7 条 `retry-around-a-finished-wrapper`“a node in it”四条；第 8 条 `review-sends-back-into-a-loop`“in the third round, which was its last; then the document is sent back once more”与“in the first round, …”（先退回、再迭代）和另外十一条。
      把改动之前的产品代码（`ef12ca62f`）放在同一批用例下面跑（SQLite）：这五份文件当时的 46 条全部是红的，原因是交接被拒绝、循环或包装器没有接着跑、清单缺了前一次改的、重试与退回没有重跑。
- [x] AC-2：接着跑时，前面的节点与已经通过的评审不再执行；循环停在哪一轮就在哪一轮。
      用例，两种引擎：`finished-wrapper-goes-on`“nothing in front of the node, not even the review that was approved”“every wrapper around the node, the outer one first; …”“in a loop that is still open: …”；`finished-loop-goes-on`“in the round it stopped in, when the judge is content at once”。
- [x] AC-3：清单写全，不含别人的，五种情形都对。
      用例，两种引擎：没有改文件、别人改的、改了又改回去的、别人提交的、改了名的、两个仓库：`finished-wrapper-goes-on`“what it hands over”六条；让过路：`what-a-git-wrapper-lists`“that has stood aside”四条；让过路之后又改了而没有合并出来的，清单留在上一次：同一份“that has changed more after it had stood aside, but that has not come out: …”三条；停下过：同一份 `finished-wrapper-goes-on`“of two repositories, also when it had stopped for an answer before it finished”；合并由人处理过：`merges-of-a-wrapper-that-goes-on`“a person settles the merge of a wrapper that has gone on, and the next time it goes on its list is still complete”与 `what-a-git-wrapper-lists`“whose merge a person has settled: …”两条（一条是升级之前停下的）；重新开始：`wrapper-goes-on-after-a-failure`“when a node in front of it has run again; its list is not empty although nothing was changed this time”，外层重新开始、走过几轮的：`what-a-git-wrapper-lists`“whose loop starts anew: …”五条与“whose loop starts anew after a failure: …”两条。式子本身不用数据库：`git-wrapper-list-rules` 44 条。
- [x] AC-4：让路时接问题的节点看得到前几轮修好的，包装器还是同一次运行、同一轮；冲突由合并代理或人处理；处理期间又来的问题不丢；它自己的清单写全。
      用例，两种引擎：`open-wrapper-stands-aside`“and goes on with the same run, in the same round”七条（一条里面有分片包装器）；`merges-of-a-wrapper-that-goes-on`“somebody else has changed the same place”七条（其中“a person is at it: whatever else happens meanwhile, nothing moves and their folder stays as it is”是处理期间又来问题的）；清单见 AC-3。
- [x] AC-5：不再因此“调度停滞”。
      用例，两种引擎：`open-wrapper-stands-aside`“a question for a plain node, whose edge ends at the node in the wrapper”“… whose edge ends at the wrapper”“a person's own question, …”“a retry after the task was canceled”“a retry of a plain node with what follows, whose edge ends at the wrapper”“a question for the writer of a document, …”；`failures-of-a-wrapper-that-stood-aside`“the task is canceled while the wrapper waits for a node that asks back, …”两条与“the wrapper is retried while it waits for a node that asks back: …”；`retry-around-a-finished-wrapper`“a node in it, with what follows: an open wrapper that reads from that node”两条。从头开始的包装器再问一次人，不再停滞：`wrapper-goes-on-after-a-failure`、`finished-loop-goes-on` 与 `wrappers-after-a-sync` 各一条，`merges-of-a-wrapper-that-goes-on`“the folder of the wrapper is gone”里四条。同步剪断一条线之后：`wrappers-after-a-sync`“a sync has cut an edge, and who is behind the node that has read over it waits until that has run again”八条；谁先等、谁不等，`dispatch-frontier`“waitForFollowers: …”十一条与 `derive-frontier` 九条。扣下的问题等那一次真正了结：`held-back-questions` 十五条，`wrapper-goes-on-after-a-kill`“before the change of a node in …”两条。
- [x] AC-6：每一处写入之后杀掉服务再起来，结果与没有杀过一样。
      用例：`wrapper-goes-on-after-a-kill` 十条，服务是真的进程，一处一处地杀，两种引擎，macOS 与 Linux。重启之后显示什么：`orphans`“a wrapper that has stood aside stays as it is; …”。走的时候发现一处今天就有的停滞并改掉了：领回来的子任务拿的是旧的输入（[design §14](./design.md#14-实现时与上文不同的几处)）。死在“目录正在做”或“正在合并”当中的，起来之后要人按一次“继续任务”，今天每个节点都这样（[design §6.7](./design.md#67-中途被杀)）。
- [x] AC-7：分片包装器里的节点、没有走到的分支、用完轮数的循环，照旧拒绝并写明原因。
      用例，两种引擎：`question-given-to-another-node`“the parts of a fan-out read no questions: …”“a node whose branch was not taken gets no question, …”与用完轮数的几条；`rerun-out-of-reach`“its branch was not taken”“the branch of a wrapper around it was not taken: …”。循环前面的节点也有问题要听的，照样拒绝：`question-given-to-another-node`“a loop has used up its rounds: the node in it gets no question, also when the one before the loop has one and runs again”，`rerun-out-of-reach`“a loop that has used up its rounds stays as it is when something before it runs again”。
- [x] AC-8：在编译好的程序上走两遍，两种语言、浅色与深色都看过。
      走过（2026-12-30，macOS，Chromium；中文浅色与英文深色各一遍，控制台没有报错）：① `git{编码 → 自检}`，审计的问题交给编码，回答页与卡片写着“编码与自检”接着跑，下发之后照此执行，审计拿到回答与完整清单，运行历史是“首次执行 / 接着跑”；② `git{编码} → 循环{审计 → 修复}`，审计在第二轮提问，卡片写着前一个接着跑、循环先让路，编码做完之后循环是同一条运行、同一轮，修复失败一次，照页面顶上的提示重试循环，从失败的那一步接着，前几轮不重做。五句说明、标题与三种拒绝另在中文深色、英文浅色的窄屏上看过。浏览器用例 `e2e/question-to-finished-wrapper.spec.ts`。
      走的时候撞见一处今天就有的缺陷：同步过工作流之后，包装器再执行，整个任务就失败；已单独修好（[design §14](./design.md#14-实现时与上文不同的几处)），修好之后走的是真的同步命令的用例（`wrappers-after-a-sync`），没有再打开页面走。
      实现门之后改过的文字，在合好的程序上再看过一遍（中文浅色宽屏、英文深色窄屏）：卡片上“前面的节点先执行，包装器再从头开始”两句，两层都跑完的，写出名字的拒绝（回答页、看板、自己提问的对话框三处），同步工作流时开着的三个页面自己换掉句子，从头开始时收回的评审、反问与运行。四种情形照着卡片下发过，包装器做的与卡片写的一致；用例 `question-dispatch-effects-in-front`，两种引擎。
      最后几处改动合进来之后，在编好的程序上再走过一遍（SQLite）：同步剪断一条线，前后两个节点的问题一起下发、先后下发，任务都一次做完；同步加了线、加了节点，提问的节点都听到自己的回答；一个节点攒着两种问题，它先后执行两次；用完轮数的循环里的节点选不上，回答页与看板都写明原因。卡片上“……才接着跑”两句与“自动下发排队中”，在中文浅色宽屏、英文深色窄屏上看过，控制台没有报错。
- [x] AC-9：托管部署的一侧用假帮助程序跑通让路与接着做。
      用例，两种引擎：`hosted-wrappers-go-on`“the wrapper behind stands aside, the one in front goes on, and a new service takes over in between”。让路的包装器套在另一层里，交出来时同一个文件又被别人改过，合并代理也在那一侧处理。帮助程序的动作没有增加。真的托管平台没有走过。
- [x] AC-10：循环的轮数。
      用例，两种引擎：`finished-loop-goes-on`“up to its limit counted from the round it stopped in; then the task fails, and only the loop as a whole starts again”“once more round, although it had finished in its last one”“no further for having waited for a person on the way”“one that may end with its rounds used up: what is left of them, and with none left the round it stopped in”。
- [x] AC-11：自动提交等让过路的包装器收尾。
      用例，两种引擎：`commits-around-an-open-wrapper` 七条：让路之后、失败之后、从头开始时、被评审退回时都没有提交，收尾时一次提交、两边的改动都在；这条分支不再走的，跟着下一个节点提交；提交正在路上的，等它完，前面有节点要跑、包装器自己读到了旧的，两种都等。
- [x] AC-12：失败之后从停下的地方接着；该从头开始的从头开始。
      用例，两种引擎：`wrapper-goes-on-after-a-failure` 八条，`wrappers-after-a-sync` 三十八条（同步都走服务自己的命令：只改了标题、提示词、不属于它的边的接着跑，改过结构的从头开始；其中二十三条看同步之后谁会跟着执行、谁先等着），`failures-of-a-wrapper-that-stood-aside` 十条，`merges-of-a-wrapper-that-goes-on`“the merge breaks off, and the task fails”五条与“the folder of the wrapper is gone”九条；每小时的清理跑过之后再继续：`wrapper-goes-on-after-a-failure`“the task is resumed, after the hourly clean-up”，清理自己留哪些：`rfc130-iso-gc`。

## 7. 发版说明

下一次发版时抄进去。先写要人动手的与收窄的，再写改了什么。

**升级之前**

- 重试一个失败的 git 包装器或循环包装器，如果它接着跑过、或者给前面的节点让过路，从此是从停下的地方接着做，不再从头开始；页面上没有别的按钮能让它从头来。要从头来，重试它前面的节点：那些节点已经做完，页面上没有“重试节点”按钮，要经接口或 MCP。别的失败的包装器照旧从头开始。
- 重试提问的节点，并且勾着“同时重跑下游节点”（默认勾着）的，不再连带重跑接它问题的那个节点。要它也重跑，单独重试它。
- 读运行记录 `rerunCause` 的脚本，要认得一个新的值 `wrapper-goes-on`。错误代码 `task-question-open-wrapper-behind-target` 不再出现。
- 调用外部工具 `raise_task_question` 的，`targetNodeId` 从此必填；从前不带也会被服务端拒绝。
- 升级之前留在跑完的包装器里、一直“待运行”的节点（评审退回时要它重跑、它没有动的那一种），会在那个任务下一次继续时执行。
- 托管部署：任务镜像一起换新。不换也能跑，只是包装器里自动提交过、之后又改了名的文件，旧的名字会从改动清单里掉。
- 换回旧程序：用到过“接着跑”或让过路、还没有结束的任务，在旧程序里看得到，继续不了。换回去之前先让它们做完，或者取消。别的任务不受影响。

**问题可以交给已经跑完的包装器里的节点**

- 例如 `git 包装器{编码} → 审计`：审计问“为什么换掉这个库”，可以直接交给编码。编码拿着问题再执行一次，包装器里它后面的节点跟着重跑，然后审计拿着回答和完整的改动清单接着审。从前这样交会被拒绝。
- 包装器是“接着跑”，不是从头再来：里面排在编码前面的节点都不再执行，已经通过的评审也一样；排在编码后面的重新执行，评审再问一次，通过了的也问。循环停在哪一轮，就从哪一轮接着做。运行历史里多一条“接着跑”。
- 包装器后面用到它结果的节点会全部重新执行，通过了的评审再问一次。选好交给谁、还没有下发时，卡片上写着会发生什么：接着跑还是从头开始，循环最多还走几轮，哪个包装器会先让路。
- 循环接着跑时重新数轮数：最多 3 轮的循环停在第 2 轮，接着跑最多到第 4 轮。到那时还没有满足退出条件，任务失败。开着“达到迭代上限后继续流程”的不重新数，原来还剩几轮就再走几轮。
- 交给这种节点的问题，没有下发之前，任务停在“待人工处理”等它。自己提的问题在看板上只能改给别的节点或者下发，不能删除。

**后面的包装器还开着，前面的节点也能重跑**

- 例如 `git 包装器{编码} → 循环{审计 → 修复}`，审计在第三轮提问、交给编码：循环先把前两轮修好的合并回任务目录，编码在完整的代码上回答；做完之后循环接着第三轮，前两轮不重做。从前是拒绝，或者任务失败、写“调度停滞”。
- 代价：做了一半的改动这时就进任务目录。任务随后失败或被取消，它留在那里；与旁边的分支改了同一处的，这时就要处理。开着自动提交的任务，等这个包装器收尾才提交。

**重试与评审退回**

- 重试一个跑完的包装器里的节点，真的执行了；已经“完成”的任务会回到“运行中”，包装器后面的节点重新执行。从前收下、什么也不做，还留下几条“失败”的记录。做完的节点在页面上没有“重试节点”按钮，要经接口或 MCP，或者在“运行历史”里点开它较早的一次失败。
- 重试一个节点，而它所在的包装器正停着等人的：当场执行，不等有人回答。
- 评审设了“退回时额外重跑”“迭代时额外重跑”的：循环里的节点真的重跑；这次没有走到的、最近一次失败了的，不再拦住退回。循环里的评审，看的文档由循环外面的节点写的，第二轮起退回，写文档的节点也真的重写。
- 接着跑过、或者让过路的包装器失败之后，“继续任务”、重试失败的节点、重试包装器自己，都从停下的地方接着做。

**git 包装器的改动清单**

- 写的是这个包装器第一次开始以来改过、现在仍然不同的全部文件。从前重新开始之后只写这一次改的，编码这次没有改文件时是空的，后面的审计什么也没看就放行。
- 清单因此可能比从前长：后面的分片份数跟着变多，超过 256 份照旧失败；循环的退出条件看清单是否为空的，可能多走一轮，上限只有一轮的会因此用完轮数。
- 用两个仓库的任务，停下等过人的，另一个仓库的清单不再多报。

**从 0.19.2 起就有、这次修好的**（更早的版本没有试）

- 循环里的评审通过之后，它后面的节点失败：点“继续任务”接得下去，评审会再问一次。从前每次继续都再失败一次，写 `scheduler stalled`。
- 循环套循环，评审在里面那层、它看的文档由两层外面的节点写：外面的循环走得到第二轮以后。从前第二轮就停住，写的也是 `scheduler stalled`；不用有节点失败，也不用有人提问。
- git 包装器里的分片包装器，后面的节点失败、再继续任务：各份重新做。从前不重做，它们写的改动却没有带过来：任务显示“已完成”，改动清单是空的。
- 循环套循环，里面有分片包装器：外面的循环每一轮都重新做各份。从前第二轮起用的还是第一轮的结果。
- 同一份文档有两个评审、都通过了，文档重写之后其中一个退回：另一个从前通过的那一次留着原样。从前它变成“待运行”，在已经完成的任务里一直是这样。

**别的**

- 调用别的工作流的节点，子任务执行到一半时服务重启、它前面的节点这时又重跑过的：子任务做完之后拿新的输入再调用一次。从前任务在这里失败，写“调度停滞”。
- 包装器打开工作目录时出错的，运行写成“已中断”，点“继续任务”接得下去；从前停在“运行中”，要重启服务才行。
- 一轮问了几条，先单独下发一条的回答，另一条交给了前面的节点：再下发时收得下，几条一起听到。从前那个节点与提问的节点之间隔着 git 包装器时，每次都答“该节点正在重跑，请等其完成后再下发”，而那次重跑正等着这一条，任务停在那里。
- 同步工作流时，在已经做完的节点前面加了节点或连线，之后把它的回答和前面那个节点的问题一起下发：它照样执行，听到自己的回答。从前它没有执行，也没有提示，任务直接“已完成”。
- 同步工作流时去掉了一条连线，之后又给前面的节点提了问题：从前读过它的那些照旧跟着再执行，排在它们后面的等它们做完再开始；要接着跑的包装器，它自己或者里面接着用的节点从前读过它的，也等它做完再接着跑。从前都不等，任务会失败一次，写“调度停滞”，点“继续任务”才接得下去。
- 同一个节点上有两条问题，一条是你自己提的，一条是别的节点问的、回答时选了“提交并停止反问”：可以只下发后一条，它带着这个回答执行。从前任务停在“等待人工”，自己提的那条也下发不了。升级之前已经停在那里的任务，页面上没有“继续任务”：经接口 `POST /api/tasks/:id/resume` 或者 MCP 的 `resume_task` 继续，或者把自己提的那条改交给别的节点。
- 任务因为循环用完轮数而失败之后，循环里的节点收不到问题，选的时候就拒绝。从前只要循环前面的节点也有问题要听就收下，可循环不会再启动，没有人听到。
- 一个节点早就听过一条问题、也做完了，后来因为别的事又执行、并且失败：重试或继续任务，它照常启动。从前要是它这时还拿着另一条回答，每次启动都以 `task-question-borrow-ledger-conflict` 失败，任务再也做不下去。
- 包装器停着，等的是给它里面节点的一个问题，你把这个问题改交给了外面的节点：包装器接着跑。从前任务停在“等待人工”，却没有可以回答的。升级之前已经停在那里的任务，照上面那一条的办法继续一次。
- 一个节点既有自己问的、已经回答了的问题，又有你给它提的，一起下发：它先后执行两次，各听一种，后一种的卡片写着“自动下发排队中”。从前要是它排在另一个也要听问题的节点后面，任务会失败，再也继续不了，写 `task-question-borrow-ledger-conflict`（这样失败了的任务，升级之后也救不回来）；或者整批被拒绝，写“正在重跑”，可什么也没有在跑。
- “自动下发排队中”的问题，等它的节点把改动合并完再发。从前恰好在合并的那一刻补发，任务会一直显示“运行中”，只能取消；合并正等人处理、出了错，或者服务在合并之前停过的，那一次的改动会丢掉，任务照样“已完成”。那个节点自己又提了问题的，先等你回答它；从前那条回答在看板上下发不了，写“正在重跑”，可什么也没有在跑。
- 一个节点做完了、合并它的改动时出错（例如 git 说目录被锁着），任务因此失败：重试那个节点就做得完，不论中间点过几次“继续任务”、重试的那一次有没有先提问；断在被调用的工作流里的，在上一层重试那个调用节点。旁边还有节点在做的，任务不会失败，一直显示“运行中”：先取消，再重试（从前就这样，没有改）。从前这几种情形，重试的那次合并一直被拒绝，这个任务再也做不完。做完的节点在页面上没有“重试节点”按钮，要经接口或 MCP；它从前听过的问题、它自己问来的回答，都不会再告诉它一遍，那次照着改的东西没有合并成，要的话再提一次。
- 任务页的画布上写出包装器的标题。
- 运行历史里，同一个位置重新开始的包装器写“重新开始”，从前写“首次执行”。
- 失败的任务里还有接得下去的包装器时，它的隔离目录不再在一小时内清掉，跟着任务的工作目录一起保留。
