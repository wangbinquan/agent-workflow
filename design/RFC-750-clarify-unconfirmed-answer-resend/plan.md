# RFC-750 实施计划

路径简写同 [design](./design.md)：`BE/`、`CO/`、`BT/`、`SH/`、`FE/`、`FT/`、`DET`、`DLG`、`DUR`、`STO`、`WR`、`UC`。

## 1. 前置

- 设计门：原稿做过两轮；三种做法比较之后重写，又做了第三轮（三位）、第四轮（两位），随后正文换成没有“正在打字时后写的算数”这个例外的做法（design §1.3），再做第五轮（两位），都是 2026-12-26，都是“改后通过”，意见已折入（design §11）。**第五轮折入之后的文字没有再请检视者读过**，2026-12-27 对着 `2b767e70b` 核对时改的几处没有再过设计门，由只读的核对者看过（design §11 末尾）。
- 用户确认 [proposal](./proposal.md) §8 的九问；连同 §4 标“否”的十五条、§5 的十一项影响、§3 末尾十五种仍然会丢、会被盖掉或会再出现的情形、5 秒这个时限与三句提示。
- 用户**明确批准**整份 RFC。答了九问不等于批准。
- **以上各条做完之前不写代码。**（2026-12-30：用户「都按建议」，九问都答“是”，整份批准，前置都满足了。）
- 用户对某一问答“否”：照 proposal §4.1 的退路改文档，改过的部分再看一遍。第 1、8 问任何一问答“否”都要回来重谈整份设计；第 2 问答“否”，就改用 proposal §8.1 的做法，三份文档改回去，那些部分重新检视；第 9 问答“否”（要修提交那一条）范围会大一截，也要回来重谈；其余各问可以单独不要。proposal §8.2 一并告知的几条没有合适的退路，用户有异议就回来商量。
- 不必等 RFC-743。它会改 `DET` 的一行 `import`，后上库的一方照当时的位置接。（2026-12-30：RFC-743 先上了库，`6c9f8961b`，那一行已经改了。）

一个 RFC，一次推送，不分批。全部代码与用例写完之后集中验证一次。

## 2. 任务

| 编号 | 内容 | 依赖 | 做完的样子 |
| --- | --- | --- | --- |
| **RFC-750-T1** | 三件套；索引与 `STATE.md`；五轮设计门（已做完）；用户确认与批准 | — | §1 的各条满足 |
| **RFC-750-T2** | 共享：请求字段、拒绝的 schema（design §2.1、§2.4） | T1 | 不填时解析结果与今天相同 |
| **RFC-750-T3** | 后端：判断函数、端口、用例、锁内写入、版本变大、提交冻结归属时时间取较大的、详情的版本、路由（design §2） | T2 | 不带条件时语句一条不多，时钟没有挪动 |
| **RFC-750-T4** | 后端用例与两处钉着的基准（design §8.2、§8.7） | T3 | B-1～B-15，含请求次序的数据文件 |
| **RFC-750-T5** | 页面的判断函数（design §4） | T2 | 不取时钟、不读本机、不发请求 |
| **RFC-750-T6** | 本机的行：读、换行、标记、旧数组转换（design §3） | T2 | 数据库版本仍是 2；不再写整轮数组 |
| **RFC-750-T7** | 保存队伍：版本、`sent`、“要先存”的标记、逐行写本机、“听哪份”；时钟、定时、发送与存取从参数进去（design §5.1） | T5、T6 | 一处决定带哪个版本；没有任何“被拒绝就自动再发”的路，自己的回声与内容相同的除外 |
| **RFC-750-T8** | 登记表（由函数造出来）与共用步骤：打开、按钮、提交前后、放弃、退出登录时清空（design §5.1、§5.2、§5.4～5.7） | T7 | 不取用组件与 hook |
| **RFC-750-T9** | 提示、提交前的一问、两种语言的文字（design §5.3、§5.5） | T5 | 没有新样式（2026-12-30：提交没有成的原因另加了一条三行的样式，design §12 第 37 条） |
| **RFC-750-T10** | 详情页接上 | T8、T9 | 原来的打开分支删掉，“服务端的优先”的注释改准 |
| **RFC-750-T11** | 弹层接上 | T8、T9 | 重答不变 |
| **RFC-750-T12** | 前端用例：内存替身、服务端替身、判断、行、队伍、两份页面、随机走步；改现有的（design §8.3～8.7） | T5～T11 | proposal 每条 AC 都有用例或核对办法 |
| **RFC-750-T13** | 五条端到端、能力账本、`packages/frontend/vitest.config.ts`、`scripts/ci/run-frontend-contract-tests.ts` | T10、T11 | 证据标题逐字相同 |
| **RFC-750-T14** | 文档（§4.4） | T3、T10、T11 | 两条积压结案 |
| **RFC-750-T15** | 集中验证（§5），含在旧代码上的复现；结果写进 design §13（2026-12-30：原来写的是 §12，那一节现在记实现时与草案不同的地方） | T2～T14 | 全绿或逐条归因 |
| **RFC-750-T16** | 实现门：独立只读检视，只审功能；修发现并复验相关范围 | T15 | 结论写进 design §13 |
| **RFC-750-T17** | 发布，按确切提交跟踪 CI；查到 macOS 端到端通过的证据之后，索引与 `STATE.md` 标 Done | T16 | CI 有结论；`bun scripts/ci/macos-e2e.ts evidence <提交>` 退出码 0（`CLAUDE.md` 文首第 4 条的最后一款，RFC-742） |

## 3. 提交拆分

每一笔都能单独通过类型检查：

1. **共享与后端**：T2～T4，含重新生成的 `scripts/ci/backend-shared-pool.ts`。字段可以不填，页面这时还不用它，行为与今天相同。
2. **前端**：T5～T13。队伍、本机的行与两处页面互相依赖，拆开后中间一笔会出现“一处页面写行、另一处不认”；端到端、账本、`vitest.config.ts` 登记的都是这一笔里的东西。
3. **文档**：T14。

直接在 `main` 上提交，三笔一起推送，不另开 PR。第 2 笔不能先于第 1 笔单独上库：旧服务端会丢掉不认识的字段，补发就成了没有条件的（design §6）。

## 4. 要跟着改的清单

### 4.1 新文件

| 文件 | 内容 |
| --- | --- |
| `FE/lib/clarify/unconfirmed.ts` | 判断 |
| `FE/lib/clarify/roundQueue.ts` | 登记表与共用步骤 |
| `FE/components/clarify/KeptAnswerNotice.tsx`、`FE/components/clarify/UnsyncedSubmitConfirm.tsx` | 提示与一问 |
| `BT/rfc750-clarify-draft-condition.test.ts` | B-1～B-10、B-15 |
| `BT/fixtures/rfc750-clarify-draft-sequences.json` | 请求次序与每一步应有的应答和存着的样子，前后端各走一遍 |
| `FT/helpers/clarifyDraftServer.ts` | 会核对版本的服务端替身，两份页面用例与随机走步共用 |
| `FT/rfc750-clarify-draft-server.test.ts` | 替身走一遍同一份请求次序 |
| `FT/rfc750-clarify-unconfirmed-decision.test.ts` | 判断的表 |
| `FT/rfc750-clarify-rows.test.ts` | 本机的行，与内存替身自己的用例 |
| `FT/rfc750-clarify-reopen-detail.test.tsx` | 详情页：P-1～16、18～29、31～36、39～46、48～57 |
| `FT/rfc750-clarify-reopen-dialog.test.tsx` | 弹层：P-1～15、17、19～26、30、33～38、40～44、47、49～54 |
| `FT/rfc750-clarify-random-walk.test.ts` | 随机走步 |
| `FT/helpers/memoryIndexedDb.ts` | 内存替身 |

（2026-12-30：另有 `FE/lib/clarify/fetchRound.ts`，`FT/helpers/` 下的 `clarifyRowStore.ts`、`clarifyPages.tsx`、`clarifyWalk.ts`、`clarifyWalkModel.ts`、`clarifyWalkWatcher.ts`，与 `e2e/helpers/clarifySaves.ts`；design §12 第 7、19、22 条。集中验证与实现门之后又多 `FT/rfc750-kept-answer-notice.test.tsx`、`FT/rfc750-clarify-queue-branches.test.ts`、`FT/rfc750-clarify-stale-screen.test.tsx`、`FT/rfc750-clarify-fetch-again.test.ts` 与 `FT/helpers/clarifyQueue.ts`；第 19、20、38、57 条。）

### 4.2 改的旧用例与钉着的基准

照 design §8.7 的两张表。另外：

- B-11、B-12 加在 `BT/rfc395-clarify-target-concurrency.test.ts`，B-13 加在 `BT/rfc099-membership-attribution.test.ts`，B-14 加在 `packages/shared/tests/resource-acl-schema.test.ts`；现有断言不改。
- 队伍的用例加在 `FT/clarify-draft-durability.test.ts`。
- `e2e/rfc250-interaction-integrity.spec.ts` 加四条，`seedClarifySession` 加代理名参数；`e2e/rfc372-mindmap.spec.ts` 加一条，建任务从 `beforeAll` 抽成函数。
- 15 份黄金基准一份也不重录。红了先当成自己的错查。
- （2026-12-30：另改了 `BT/rfc395-a4-clarify-journeys.test.ts` 的一处、`e2e/rfc372-mindmap-journey.spec.ts` 的一个定位，与 `FT/clarify-detail-coordination.test.tsx`、`FT/clarify-rfc056-detail-route.test.tsx` 里点提交的几步；design §12 第 17、24、26 条。）

### 4.3 账本

| 文件 | 改什么 |
| --- | --- |
| `BT/fixtures/rfc395-serialized-insert-source-locks.json` | 核对理由仍成立，加一句，重钉摘要与行号 |
| `architecture/e2e-capability-ledger.json` | HUMAN-11 的证据加五条 |
| `packages/frontend/vitest.config.ts` | `sourceGuardFiles` 加两份 |
| `scripts/ci/run-frontend-contract-tests.ts` | `FRONTEND_CROSS_PACKAGE_TESTS` 加 `tests/rfc750-clarify-draft-server.test.ts` |
| `scripts/ci/backend-shared-pool.ts` | `bun run sync:backend-pool` 重新生成 |

### 4.4 文档

| 文件 | 改什么 |
| --- | --- |
| `design/plan.md`、`STATE.md` | 随进度改；`STATE.md` 里“用户答复「按建议落地」”一条的第 6 件注明结果 |
| `docs/audit-backlog.md` 的“澄清答案：离开页面后那次保存失败时”一条 | “离开页面后那次保存失败时，最后一次修改会丢”改记为已修，写明仍会丢的几种（proposal §3 末尾） |
| 同一文件的“澄清只提交了一部分题时”一条 | “迟到的草稿保存仍会改写已提交那道题的草稿”：网页的已修；不带条件的（MCP、脚本）照旧，写明 |
| 同一文件的“任务页的集中回答面板对 `clarify.draft.updated` 不刷新”一条 | 仍未处置，注一句：保存已由服务端核对，弹层不会再盖掉没显示过的那份；代价是别人存过之后，弹层里的第一次保存会被拒绝、问一次，让弹层随草稿刷新就能少问 |
| `docs/audit-backlog.md` 新增一条 | 提交不带条件，别人刚改的答案可能被换掉；做法是在 `CO/application/clarify/sealRound.ts` 的轮锁里逐题核对版本 |

RFC-250、RFC-099 的文字记的是当时的事，不改。`docs/audit-backlog.md` 与 `STATE.md` 常有别人未提交的改动：按标题找，不按行号，别人的部分原样保留。`design/`、`docs/` 与 `STATE.md` 不跑格式化。

## 5. 集中验证

写完全部代码与用例之后做一次。

- **静态**：四个包的类型检查（`bun run typecheck`，另用 `bun run typecheck:tsc` 跑一遍）、`lint`（`--max-warnings 0`）、`bun run format:check`、`bun run depcheck`、`bun run sync:backend-pool --check`。
- **没有动的**（AC-19）：表的声明、schema 历史、升级种子、`BT/fixtures/rfc672-mcp-surface.json` 没有差异；`DRAFT_DB_VERSION` 仍是 2；15 份黄金基准的文件没有差异。
- **在旧代码上复现**：design §8.1。在仓库外的副本里，把两份页面用例（连同两份替身）、端到端与 B-2～B-15 放到提交 `2b767e70b`（或动手时的基准）的代码上跑，逐条记下红在哪里、哪几条本来就是绿的。判断、行、队伍、随机走步用的是新函数，不放进去。（2026-12-30：两份页面用例另要 `FT/helpers/clarifyPages.tsx`，端到端另要 `e2e/helpers/clarifySaves.ts`，一起放过去。哪几遍本来就是绿的、哪几遍红在别处，design §12 第 25 条的单子里有推断。）
- **后端**：design §8.2 的四份与 §8.7 点名要跑的各份，SQLite 与 PostgreSQL 各一次；15 份黄金基准加 `BT/rfc678-workgroup-task-room-into-task-execution-boundary.test.ts`，两个引擎；全部守卫（`BT/architecture/` 与三份语料清单）。
- **前端**：全部用例，另乱序跑一遍。**shared**：全部用例。
- **随机走步**：用例里的 20 个种子之外，再跑 2000 个，记下放过的各种情形各遇到多少次。
- **端到端**（构建单二进制之后）：
  - 草稿：`e2e/rfc250-interaction-integrity.spec.ts`、`e2e/clarify-unsaved-draft-guard.spec.ts`、`e2e/clarify-collab-draft.spec.ts`、`e2e/clarify-realtime-collab.spec.ts`、`e2e/review-decision-confirm-dialog.spec.ts`；
  - 其余主要会打开这两处页面的：`e2e/rfc250-visual-states.spec.ts`、`e2e/centralized-answer-pane.spec.ts`、`e2e/clarify.spec.ts`、`e2e/clarify-answer-type-matrix.spec.ts`、`e2e/clarify-control-channel.spec.ts`、`e2e/clarify-cross-channel-lock.spec.ts`、`e2e/clarify-detail-states.spec.ts`、`e2e/clarify-round-dismissed-no-human.spec.ts`、`e2e/clarify-round-sealed-readonly.spec.ts`、`e2e/clarify-shard-switcher.spec.ts`、`e2e/clarify-stop-controls.spec.ts`、`e2e/cross-clarify.spec.ts`、`e2e/cross-clarify-multi-source.spec.ts`、`e2e/rfc372-mindmap.spec.ts`、`e2e/rfc372-mindmap-journey.spec.ts`、`e2e/rfc372-recorded-mindmap.spec.ts`、`e2e/rfc490-mindmap-guided-journey.spec.ts`、`e2e/rfc636-mindmap-workspace-density.spec.ts`、`e2e/clarify-inbox-list.spec.ts`、`e2e/inbox-badge-live.spec.ts`、`e2e/task-detail-human-gate-entry.spec.ts`。
    其中多数带 `@nightly`，推送时的 CI 不跑，所以要在这里跑。
    （2026-12-30：另加 `e2e/rfc372-recorded-hierarchy.spec.ts` 与 `e2e/rfc396-graph-development.spec.ts`，它们经助手文件打开这两处页面；design §12 第 24 条。）
- **植入故障**（仓库外的副本里），每一处都要有用例或走步变红：
  - 服务端：版本不同也写；版本与内容都相同时不写；不取 `max`；版本取自归属；已提交的不拒绝；内容相同时换掉“谁改的”；带条件与不带条件走同一支；提交冻结归属时时间不取较大的。
  - 判断：最后一行改成按返回的版本再发；把第 5 行并进第 4 行；第 6 与第 7 行对调；回声不看账号；来自一轮的“不更新”当作确认；“空”只看选项与文字。
  - 队伍与本机：平常打的被拒绝后自动再发一次；拒绝后不标记；500 毫秒还没到就因取回的一轮换掉表单；接着改时丢掉 `sent`；确认时删整题的行；重新取到一轮就再发失败的那份；重新打开过的一轮仍用记着的旧答案；提交后不把题从登记表移走；“不用这份”重写确认的版本不用；较早的一份内容相同时只隐藏、不删也不并；退出登录不清登记表；队伍里的修改总排在本机的行之前；改回原样后不再对一次；拒绝返回没有草稿时退回到手里那一轮；拒绝之后停发，或置“要先存”；保存失败时不拿已取到的一轮再对一次；行已被另一个标签页处理掉的那份仍补发；相同的两份合并、“用这份”时 `base` 取较小的；接着重写的那份改，不换成新行。
  - 页面：“不用这份”对服务端从没拒绝过的那份也直接删行；对拒绝过的那份仍发请求；“不用这份”被拒绝时不看账号；另有没确认的修改时不把被放弃的答案并进 `sent`；被放弃的那份 `base` 较新时也并；“不用这份”被拒绝、返回的不比它的 `base` 新时也删行；表单换掉后焦点仍在输入框；只有拒绝才移焦点、取回一轮换掉时不移；题从弹层里消失时不移焦点，或移到“×”上；那一问开着时被拒绝仍让它开着；先存的一步得知已提交仍接着提交；等别的题先存时刚打的那题被拒绝仍接着提交；只读提示遇到重新打开的一轮不变；提示不拦住冒出去的回车；弹层里已被提交的题仍留着我那份当重答；重新取回的一轮里没有已提交的答案时仍锁着那题；把提交之前缓存的一轮当成取到；提交不等没送到的；提交等刚打的；提交失败直接停死、不问；按屏幕上的那一轮停队伍；并入时不比版本；读完之前可以提交；弹层不读行。
- **看一眼界面**：详情页的普通轮次与思维导图、弹层，各看题里的几种提示、顶上的一行、弹层的一行、提交前的一问、错误加重试、加载状态、“尚未同步”、表单被换掉的那一下（补发时一次，打字时一次）、同一题两条提示；中英文各一遍，窄窗口一遍。与现有的提示并排比高度、间距与按钮。

## 6. 验收清单

2026-12-31 逐条对过：每条由哪些用例看着写在 design §8.4 末尾，跑过什么、结果怎样写在 §13；AC-1～17 与 AC-20 又由实现门的一位检视者在真的页面上照着走过一遍。

- [x] AC-1：离开后保存失败，再打开答案立刻在并补发，不用点；清空也一样。
- [x] AC-2：本机写好后整页重来，答案还在。
- [x] AC-3：401 后同一个人重新登录，答案还在。
- [x] AC-4：保存成功后马上再打开，直接是新答案，之后不会被旧的一轮换回去。
- [x] AC-5：服务端是另外一份时不写；两个按钮各自生效，不点不清，下次直接是提示；点重试也一样。
- [x] AC-6：接着打字而被拒绝（补发时、平常打字时），都不自动盖掉别人的；接着按的键也不改动别人那份；表单因取回一轮而换掉时也一样。
- [x] AC-7：迟到的旧请求盖不掉较新的答案；放弃并处理成功的答案不会再出现（proposal §3 末尾第 14、15 条除外）。
- [x] AC-8：自己先前送到的、内容相同的，都不问。
- [x] AC-9：两个人同时改同一题，后到的不写入、不自动再发，当场给两份；错开着打没有提示；弹层里没显示过的那份也不会被换掉。
- [x] AC-10：补发失败与被拒收，提示如实，本机记录仍在；重新取到一轮不会自己再发。
- [x] AC-11：放弃修改只丢没写进本机的。
- [x] AC-12：提交前先补发；被拒绝就停，失败就问；问的时候、等的时候才被拒绝，也停；平常不多等，刚打的直接交。
- [x] AC-13：提交后只清相同的；没提交的题与另一轮不受影响。
- [x] AC-14：已提交、已关闭时不写入；不同才提示，点了才清；别人提交的当场出，因任务结束等关闭的下次刷新才出（2026-12-30：弹层里只交几题的，下次取回才出；任务完成时关闭的，现在当场就出）。
- [x] AC-15：别人的本机记录不动；读不出或取不到用户时有错误和重试，照样能用。
- [x] AC-16：两个标签页各改一题都在；同一题以后改的为准，先改的没送到就留着。
- [x] AC-17：升级前的本机草稿照旧补发；服务端已有别人的就问。
- [x] AC-18：不带新字段时写入与今天相同；带了按表办，两个引擎相同；版本严格变大。
- [x] AC-19：表、schema 历史、浏览器数据库版本、MCP 工具、15 份黄金基准没有改动。
- [x] AC-20：表单出来之前是加载状态，不能提交，不说“已保存”；两种语言齐全，没有新样式（提交没有成的原因除外，见 T9）。
- [x] AC-21：随机走步在每一步之后都满足 P1～P3。（用例里的 20 个种子如此；跑得更多时约每 690 个红一个，都属于 design §13.4 写着的四类。）
