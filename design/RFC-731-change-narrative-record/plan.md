# RFC-731 实施计划

前置：用户确认 proposal §4（2026-12-24 已确认，八条全按建议）。单个 RFC，每步一个提交，全部写完后一次集中验证。

## 1. 任务

| 任务           | 内容                                                                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **RFC-731-T1** | 表、schema 历史版本（含四个 PostgreSQL 大版本的目录）、目标表名单、owner 登记、种子与映射预言、归档豁免；模块的持久化与装配                                                        |
| **RFC-731-T2** | 领域规则（状态与转移）、用例（请求、结束、取消、查看、启动时的修复），替换内存里的三个表；打不开时答真正的原因；挂在根目录的仓库分对组                                             |
| **RFC-731-T3** | 接口：生成的执行权门、取消、新的状态；路由合同、MCP 账本、错误码登记                                                                                                               |
| **RFC-731-T4** | 生命周期：`execution-recovery` 里的一步与两个引擎的次序表；换数据库与停机时的记录                                                                                                  |
| **RFC-731-T5** | 旧导读只读不搬；删除写文件与写对象的一半，以及只有导读在用的 `CodeReviewArtifactStore.removeTask`                                                                                  |
| **RFC-731-T6** | 页面与中英文文案；没有改动可列时单独显示导读；统一名字                                                                                                                             |
| **RFC-731-T7** | 文档：RFC-294 plan 里 W4-E5 的状态（:51、:1335、:1722、:1723、:1973，合同行 design:390 不用改）、索引、`docs/module-contract-testing.md` 里 workspace-insight 那一行；发版说明一段 |

依赖：T1 → T2 → T3、T4、T5 → T6 → T7。

## 2. 要跟着改的清单

设计门在副本里加了表、历史版本、启动步骤与取消接口，跑了 809 个静态与架构用例文件、151 个动态用例文件和升级矩阵的最后两个来源版本，得到下面第一张表；第二张是读出来的。`T/` = `packages/backend/tests/`。

| 改什么                                                                                           | 不改会红在哪里                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/db/schema-history/epoch2/0030_*`：合同 1、计划 2、PostgreSQL 15～18 的目录各 1 | `T/rfc395-a3-embedded-history`、`rfc629-backend-cold-start-and-cache`、`rfc349-target-coverage-linear-grouping`、`rfc349-migration-long-transaction-faults`、`rfc349-postgresql-logical-source`；CI 的 `schema-history --check` |
| `bootstrap/targetSchemaRoster.json`：表与 owner                                                  | `T/rfc395-r1-target-contract`、`T/architecture/rfc395-r1-target-dormancy`                                                                                                                                                       |
| `T/rfc311-task-archive.test.ts:679` 的豁免与理由                                                 | 同一个文件                                                                                                                                                                                                                      |
| 表的总数 255 → 256                                                                               | `T/backup.test.ts:175`、`T/rfc349-postgresql-provider-backup.test.ts:253`                                                                                                                                                       |
| 启动步骤的次序与个数                                                                             | `T/rfc379-daemon-lifecycle.test.ts:35`、`T/rfc395-epoch2-boot-step-contract.test.ts:37-39`                                                                                                                                      |
| 取消接口的合同与 MCP 账本                                                                        | `T/contracts/registry.ts:848-849`（`rfc317-route-contract-oracle`）、`T/architecture/rfc329McpSurfaceLedger.ts:1196`（`rfc329-mcp-surface-guard`）                                                                              |
| `T/fixtures/release-upgrade/seeds/epoch2/0030.json` 与 `mapping-oracle.json`                     | 升级矩阵找不到文件                                                                                                                                                                                                              |

| 换掉内存表、删掉写的一半时要改的                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T/change-narrative.test.ts`、`T/rfc547-workspace-insight-daemon-state-boundary.test.ts`（断言的就是内存状态）、`T/rfc453-workspace-insight-module.test.ts:149-199、249-256、279-281`                                             |
| `T/architecture/rfc730-workspace-insight-snapshot-participants-boundary.test.ts:77-115`：新的端口文件与它的字符串要登记                                                                                                           |
| `T/rfc713-application-work-guard.test.ts:61-64、137、186` 与 `T/rfc713-provider-switch-request-work.test.ts:348` 起的一节（换库时的结果从“失败”变成“被中断”）                                                                     |
| `T/rfc370-v16-code-review-artifacts.test.ts:155-249`、`T/rfc370-v16-code-review-services.test.ts:137-139`                                                                                                                         |
| 错误码：`T/fixtures/rfc662-error-code-status-oracle.json:1763-1769、2830-2833`、`T/route-error-code-coverage`、`T/rfc239-route-error-codes`，前端中英文的错误文案                                                                 |
| `packages/shared/src/schemas/changeNarrative.ts:59-63` 与 `packages/shared/tests/change-narrative-schema.test.ts`；`packages/frontend/tests/change-review-panel.test.tsx:418-421、659-680`                                        |
| 只在夜跑里红的：`e2e/rfc319-task-detail-tabs.spec.ts:926-937` 逐字比对失败提示；`architecture/e2e-endpoint-coverage.json`（取消接口要有端到端用例打到）；`architecture/e2e-capability-ledger.json:12202-12217` 补取消与中断的证据 |
| 新的后端用例文件用 `bun run sync:backend-pool` 登记                                                                                                                                                                               |

## 3. 验证

design §7 全部；另跑任务工作台相关的端到端用例、升级矩阵里新版本的一格，以及全部录制语句的黄金（不应有变化）。写完之后等一次完整的端到端夜跑。

## 4. 验收清单

- [ ] AC-1：重启、换库、交接之后显示中断，点「重试」真的开始一次。
- [ ] AC-2：取消立即生效并留一句话，迟到的结果不出现，重复取消没有副作用。
- [ ] AC-3：失败一直可见、有原因，旧导读同时可看；被拒有中文原因。
- [ ] AC-4：同时的请求只生成一次；在跑时再请求不重算差异。
- [ ] AC-5：没过期的导读也能重新生成；接口与今天相同。
- [ ] AC-6：升级前的导读照常能看，失败、中断、取消之后也是；查看不写数据库。
- [ ] AC-7：清理之后看得到已有的导读；请求生成答真正的原因。
- [ ] AC-8：任务删除或归档后没有残留。
- [ ] AC-9：没有执行权时答 503，原来的记录不变。
