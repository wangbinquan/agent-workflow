# RFC-731 实施计划

前置：用户确认 proposal §4（2026-12-24 已确认，八条全按建议）。单个 RFC，每步一个提交，全部写完后一次集中验证。

## 1. 任务

| 任务           | 内容                                                                                                                                                                                                                                                                                                       |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **RFC-731-T1** | 表、schema 历史版本（含四个 PostgreSQL 大版本的目录）、目标表名单、owner 登记、种子与映射预言、归档豁免；模块的持久化与装配                                                                                                                                                                                |
| **RFC-731-T2** | 领域规则（状态与转移）、用例（请求、结束、取消、查看、启动时的修复），替换内存里的三个表；打不开时答真正的原因；挂在根目录的仓库分对组                                                                                                                                                                     |
| **RFC-731-T3** | 接口：生成的执行权门、取消、新的状态；路由合同、MCP 账本、错误码登记                                                                                                                                                                                                                                       |
| **RFC-731-T4** | 生命周期：`execution-recovery` 里的一步与两个引擎的次序表；换数据库与停机时的记录                                                                                                                                                                                                                          |
| **RFC-731-T5** | 旧导读只读不搬；删除写文件与写对象的一半，以及只有导读在用的 `CodeReviewArtifactStore.removeTask`                                                                                                                                                                                                          |
| **RFC-731-T6** | 页面与中英文文案；没有改动可列时单独显示导读；统一名字                                                                                                                                                                                                                                                     |
| **RFC-731-T7** | 文档：RFC-294 plan 里 W4-E5 的状态（`81742f7fc` 上的 :55、:112、:1341、:1344、:1722、:1737、:1739、:1990，§1.2 表末加一行；合同行 design:401 不用改）、索引、`docs/module-contract-testing.md` 与 `docs/code-map.md` 里 workspace-insight 那一行、`docs/audit-backlog.md` 里旧位置的退役条件；发版说明一段 |

依赖：T1 → T2 → T3、T4、T5 → T6 → T7。

## 2. 要跟着改的清单

设计门在副本里加了表、历史版本、启动步骤与取消接口，跑了 809 个静态与架构用例文件、151 个动态用例文件和升级矩阵的最后两个来源版本，得到下面第一张表；第二张是读出来的，第三张是动工前对着代码补的。行号以 `81742f7fc`（动工前）为准。`T/` = `packages/backend/tests/`。

| 改什么                                                                                           | 不改会红在哪里                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/db/schema-history/epoch2/0030_*`：合同 1、计划 2、PostgreSQL 15～18 的目录各 1 | `T/rfc395-a3-embedded-history`、`rfc629-backend-cold-start-and-cache`、`rfc349-target-coverage-linear-grouping`、`rfc349-migration-long-transaction-faults`、`rfc349-postgresql-logical-source`；CI 的 `schema-history --check` |
| `bootstrap/targetSchemaRoster.json`：表与 owner                                                  | `T/rfc395-r1-target-contract`、`T/architecture/rfc395-r1-target-dormancy`；表的声明另要登记在 `bootstrap/persistenceSchema.ts`                                                                                                  |
| `T/rfc311-task-archive.test.ts:679` 的豁免与理由                                                 | 同一个文件                                                                                                                                                                                                                      |
| 表的总数 255 → 256                                                                               | `T/backup.test.ts:175`、`T/rfc349-postgresql-provider-backup.test.ts:253`                                                                                                                                                       |
| 启动步骤的次序与个数                                                                             | `T/rfc379-daemon-lifecycle.test.ts:35`、`T/rfc395-epoch2-boot-step-contract.test.ts:24、37-39`                                                                                                                                  |
| 取消接口的合同与 MCP 账本                                                                        | `T/contracts/registry.ts:848-849`（`rfc317-route-contract-oracle`）、`T/architecture/rfc329McpSurfaceLedger.ts:1196`（`rfc329-mcp-surface-guard`）                                                                              |
| `T/fixtures/release-upgrade/seeds/epoch2/0030.json` 与 `mapping-oracle.json`                     | 升级矩阵找不到文件                                                                                                                                                                                                              |

| 换掉内存表、删掉写的一半时要改的                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T/change-narrative.test.ts`、`T/rfc547-workspace-insight-daemon-state-boundary.test.ts`（断言的就是内存状态）、`T/rfc453-workspace-insight-module.test.ts:149-199、249-256`（`:279-281` 的正则照旧通过）                                                                                                                                                                                                      |
| `T/architecture/rfc730-workspace-insight-snapshot-participants-boundary.test.ts:77-115`：新的端口文件与它的字符串要登记                                                                                                                                                                                                                                                                                        |
| `T/rfc713-application-work-guard.test.ts:184-205` 补一条断言（`:61-64、137、186` 照旧通过）；`T/rfc713-provider-switch-request-work.test.ts:348` 起的一节（换库时的结果从“失败”变成“被中断”）                                                                                                                                                                                                                  |
| `T/rfc370-v16-code-review-artifacts.test.ts:152-249`、`T/rfc370-v16-code-review-services.test.ts:47-48、137-139、361-374`                                                                                                                                                                                                                                                                                      |
| 错误码：`T/fixtures/rfc662-error-code-status-oracle.json:2727-2729、2830-2833`（`task-no-base-commit` 的 409 从 6 到 7，`task-worktree-missing` 的 410 从 11 到 12）、`T/rfc239-route-error-codes.test.ts`，前端中英文的错误文案。不用改的两处：预言的 `:1763-1769`（四个失败码不是 HTTP 错误码，见 design §3）、`T/route-error-code-coverage.test.ts`（它不看这个模块的 application，取消接口也没有自己的码） |
| `packages/shared/src/schemas/changeNarrative.ts:58-65` 与 `packages/shared/tests/change-narrative-schema.test.ts`；`packages/frontend/tests/change-review-panel.test.tsx:418-421、659-680`（照旧通过，只补断言）                                                                                                                                                                                               |
| 只在夜跑里红的：`e2e/rfc319-task-detail-tabs.spec.ts:899、926-937`（卡片的选择器、逐字比对的失败提示）；`architecture/e2e-capability-ledger.json:12202-12217` 补取消与中断的证据。`architecture/e2e-endpoint-coverage.json` 不用改：它登记的是没有被端到端打到的接口，取消接口有用例打到，加进去反而会红                                                                                                       |
| 新的后端用例文件用 `bun run sync:backend-pool` 登记                                                                                                                                                                                                                                                                                                                                                            |

| 原先没列、也要改的                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T/helpers/changeNarrativeSystemAgents.ts`：依赖的名单写在字符串里，还有类型强转，漏改不会报类型错误                                                                         |
| `T/module-contract-workspace-insight.test.ts:58-70`、`T/rfc730-workspace-insight-snapshot-participants.test.ts:458、517-527`：假的旧位置与装配输入                           |
| `T/rfc588-task-routes-split-by-owner-boundary.test.ts:3、14-22、33`：洞察端点从七个变成八个                                                                                  |
| `T/rfc359-engine-capabilities.test.ts`：新的错误分类，两个引擎各一例                                                                                                         |
| `T/rfc712-real-provider-switch.integration.test.ts`：换库时“生成到一半”的一格                                                                                                |
| `scripts/ci/backend-shards.ts` 的 PostgreSQL 名单与 `T/rfc627-backend-shard-planner.test.ts:103、113` 的个数 36 → 37；新守卫登记进 `architecture/guard-manifest.json`        |
| `packages/frontend/src/routes/tasks.detail.tsx:467-468、498-499` 的轮询（design §11 第 15 条）与 `packages/frontend/tests/task-detail-route-history.test.tsx`                |
| `packages/frontend/tests/task-detail-layout-viewport-fit.test.ts:110-115`：高度与滚动移到卡片的正文上；`packages/frontend/tests/rfc203-error-resolver.test.ts`：新文案逐个查 |

## 3. 验证

design §7 全部；另跑任务工作台相关的端到端用例、升级矩阵里新版本的一格，以及全部录制语句的黄金（不应有变化）。写完之后等一次完整的端到端夜跑。

升级矩阵今天能证明的是“旧库升上来多出一张空表”。`0030.json` 里的三行业务种子要等含这个版本的发布登记进 `releases.json` 之后，矩阵才会把它们种进来源库；在那之前，“新代码读得出这三行”由 `rfc731-change-narrative-record.test.ts` 的种子一例证明。发版登记时（`bun scripts/release-upgrade/registry.ts --write`）要跑带这三行的一格。

## 4. 验收清单

2026-12-25 勾选，每条后面是证据。`T/` = `packages/backend/tests/`，“两个引擎”指 SQLite 与 PostgreSQL 17；标“夜跑”的只在完整夜跑里执行，结果在本节末尾。没有实测的部分写在条目里，汇总在 design §12。

- [x] AC-1：重启、换库、交接之后显示中断，点「重试」真的开始一次。四种情形的证据不一样齐：
  - 单机 SQLite 重启：端到端“生成到一半守护进程被杀掉”一例（`e2e/rfc319-task-detail-tabs.spec.ts`，真进程、页面、重试，夜跑）；`T/rfc731-change-narrative-lifecycle.test.ts`。
  - 单机 PostgreSQL 重启：`T/rfc731-change-narrative-lifecycle.test.ts`（夜跑）与 `T/rfc731-change-narrative-record.test.ts`（每次推送）。只有用例层的证据，没有杀进程看页面的一例。
  - 换数据库：`T/rfc712-real-provider-switch.integration.test.ts`（真的从 SQLite 切到 PostgreSQL，生成到一半的那一行在目标库里是 `interrupted`）与 `T/rfc713-provider-switch-request-work.test.ts`。在目标库的应用上点「重试」没有单独的一例；从 `interrupted` 再请求会开始一次，由 record 用例在两个引擎上证明。
  - 托管交接：`T/rfc731-change-narrative-two-applications.test.ts`（两个应用共用一个库：一个停在半途，另一个的启动步骤记为中断，迟到的结果不改变它，重试在后一个上跑）。两个应用都是单机装配；托管装配下的真实发布没有实测，远端那次执行的下场没有核对。
- [x] AC-2：取消立即生效并留一句话，迟到的结果不出现，重复取消没有副作用。record 用例（两个引擎：取消与结束的两种先后、重复取消）、two-applications（另一个应用取消正在跑的那一次）、`packages/frontend/tests/change-narrative-card.test.tsx`、端到端取消一例（夜跑）。
- [x] AC-3：失败一直可见、有原因，旧导读同时可看；被拒有中文原因。record 用例（失败码与原文，两个引擎）、卡片用例（折叠与窄屏时仍看得见）、`packages/frontend/tests/rfc203-error-resolver.test.ts`（每个码的中文）。失败原文留错误输出的结尾，见 design §11 第 3、19、21 条。
- [x] AC-4：同时的请求只生成一次；在跑时再请求不重算差异。record 用例（四个同时到达的请求只占到一个；在跑时不读任务与差异）、two-applications（两个应用四个请求）。
- [x] AC-5：没过期的导读也能重新生成；接口与今天相同。record 用例；`packages/frontend/tests/change-review-panel.test.tsx` 与卡片用例（按钮在，点了发出请求）。
- [x] AC-6：升级前的导读照常能看，失败、中断、取消之后也是；查看不写数据库。record 用例（文件与对象两种旧位置；查看只发 SELECT，两个引擎）、`T/rfc370-v16-code-review-artifacts.test.ts`、端到端“从旧位置读回”一例（夜跑）。旧导读是用例写进旧位置的；从旧版本真实升级上来的库只验证了“多出一张空表”（§3）。
- [x] AC-7：清理之后看得到已有的导读；请求生成答真正的原因。record 用例（单仓、多仓、有没有存下的结构差异）、two-applications（结束的任务工作树没了：GET 200、POST 410）、面板与任务页的用例。用例里的清理是直接删目录，没有跑自动清理作业。
- [x] AC-8：任务删除或归档后没有残留。外键级联（record 用例：任务删除后迟到的结果不留行）、`T/rfc311-task-archive.test.ts`。
- [x] AC-9：没有执行权时答 503，原来的记录不变。two-applications（没有执行权、恢复中两例），用的是单机装配加替换的执行权。

夜跑的结果（2026-12-25 手动触发，提交 `1021757e7`）：完整端到端夜跑 run 51754381193 全部通过：四个分片与覆盖账本对账，取消与中断两例都跑到。后端双引擎夜跑取当天定时的 run 51754894699（同一提交；手动触发的 51754386639 被它顶掉）：18 格里 17 格通过，三份 rfc731 用例在两个引擎上都跑到、全过（record 各 42 条、另 6 条与引擎无关，lifecycle 各 5 条，two-applications 各 9 条）；红的一格是分片 15/16 里的 `rfc370-restart-continues-workgroups`：本 RFC 没有改它走到的代码，新增的用例文件让它换了分片之后才开始间歇红（`docs/audit-backlog.md`）。

## 5. 发版说明

发版时照抄进 GitHub Release（`docs/release-upgrade-rollback.md` §1）。对应 proposal §4、§5。

**变更导读**

- 生成进展存进数据库。生成中重启、换数据库或托管发布，页面会写明「上次 AI 导读生成被中断」，点「重试」重新来，不会自动再调用模型。
- 生成时可以「取消」，能点生成的人都能取消；已经发出的模型调用照样计费。
- 失败一直显示到下一次生成，并写明原因；旧导读同时可看。请求被拒时也说明原因。失败的原文去掉了终端颜色码，太长时保留开头与结尾。
- 没过期的导读旁也有「重新生成」。
- 工作区清理之后，已有的导读仍然看得到，但不能再生成。

**升级须知**

- 升级时已经打开着的任务页，读到新的状态会出错，刷新即可。
- 升级前生成的导读照常能看。退回升级前的版本之后，升级后生成的导读看不到，以前的仍在。
- 单机的备份从此包含导读；结构差异仍不包含。
- 任务归档时导读随任务一起删掉，不进归档文件。归档后的任务本来就不能在线打开，看得到的与以前相同。
- 托管部署发布时，新实例拿到执行权之前（几十秒）请求生成会答“本实例当前没有执行权，任务与自动运行暂不可用。”，稍后再点即可。
- 运行观测里的「变更叙述」改叫「变更导读」；升级前的记录保留原来的名字。

**接口**

- `GET /api/tasks/:id/change-narrative` 多了 `interrupted`、`canceled` 两种状态；`failed` 多了 `code` 与 `at`，`ready` 可带 `lastAttempt`，`generating` 可带旧导读。
- 新增 `POST /api/tasks/:id/change-narrative/cancel`，答 204。
- 工作区已经清理（记着基准提交的仓库一个也打不开）时请求生成，答 410 `task-worktree-missing`；以前存有结构差异的任务答 409 `narrative-nothing-to-narrate`。多仓任务只清理了一部分时照常生成；没有记基准提交的任务照旧答 409 `task-no-base-commit`。
