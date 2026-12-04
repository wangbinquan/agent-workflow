# RFC-637 实施计划

> 状态：Done（2026-12-04）：T1～T9 完成；CI、发布与登记见 design §10.4。用户 2026-12-03 的目标视为批准（proposal §7）。需求见 [proposal.md](./proposal.md)，设计见 [design.md](./design.md)。
> 按仓库硬规则：批准后先完成全部实现与全部测试用例，再集中验证；不边写边测。

## 任务

| # | 内容 | 依赖 | 主要位置 |
| --- | --- | --- | --- |
| RFC-637-T1 | 分页读取：元数据存储的 `scan`（等值前缀 + 其余主键列的行值比较、按主键排序、每页行数按字节自适应、分页参数可注入）；`units` / `records` / `dispositions` / `artifacts` 改用它；新增 `restrictionRows`；接口与读端口注释写明顺序与两条使用规则 | — | `modules/system-operations/infrastructure/epochSwitch/metaStore.ts`、`application/ports/epochSwitch.ts` |
| RFC-637-T2 | 调用方：转换收尾去重只留汇总记录的摘要；打开运行只留单元 id；校验逐页读行处置只留有历史的（比对不改）；激活证据的收集与多重集合比较（`domain/epochSwitch`，生成与核对共用）；收尾处置与装载拒绝改用 `scan` | T1 | `metaStore.ts`、`conversionSink.ts`、`validation.ts`、`targetGeneration.ts`、`loadRejections.ts`、`application/epochSwitch/runner.ts`、`domain/epochSwitch/` |
| RFC-637-T3 | 导出 v2（本机部署）：六个文件逐页写出、边写边算摘要；清单（含 `order`）与导出摘要；写一次、先比清单、残缺修补的流式比较；新目录 `receipt-export-v2/` 与开始时清理 `*.tmp`；已有导出的五种情形（含未进日志的 v1 换成 v2）；类型 `MigrationReceiptBundle` 改为 v2、清单类型取代 `MigrationReceiptFiles` | T1 | `infrastructure/epochSwitch/receiptExport.ts`、`metaStore.ts`、`platform/persistence/migration/run/types.ts` |
| RFC-637-T4 | 托管上传与编排：`exportReceipts` 入参加 `artifacts`、`progress`、`exportPublished`；`receiptStorage` 改名；托管部署经未登记的工件端口逐文件上传并核对摘要；两处调用点传参；导出进度行 | T3 | `targetGeneration.ts`、`runner.ts`、`application/ports/epochSwitch.ts`、`bootstrap/epochMigrationHosted.ts` |
| RFC-637-T5 | 用例：design §7 第 1～9 条 | T1～T4 | `packages/backend/tests/` |
| RFC-637-T6 | 文档：`docs/dev-gotchas.md` 一条；RFC-395 `migration.md:48` 旁加修订指针 | T1～T4 | `docs/dev-gotchas.md`、`design/RFC-395-database-target-schema-rebuild/migration.md` |
| RFC-637-T7 | 集中验证（见下节） | T1～T6 | — |
| RFC-637-T8 | 实现门（独立只读、只审功能），处置意见；提交、推送、跟踪 CI；`STATE.md` 与 RFC 索引收口 | T7 | — |
| RFC-637-T9 | 发布 v0.20.1：按 `docs/release-upgrade-rollback.md` 与 `CLAUDE.md` §发版——发版前 `registry.ts --check --candidate v0.20.1`、确认升级夹具草稿发布在；推 tag；工作流完全跑完后写中文发布说明；发布后 `registry.ts --write` 登记并入库 | T8 且 CI 全绿 | `scripts/release-upgrade/`、GitHub Releases |

提交方式：只在 `main` 上，按路径提交；单个 RFC，不拆。T1～T6 全部完成后才进入 T7。

## 集中验证（T7）

1. 本机静态检查：后端 `bun run typecheck`、eslint、全仓 prettier。
2. 本机用例：design §7 涉及的新旧用例文件，SQLite 与 PostgreSQL 两种库都跑（PostgreSQL 用本机临时容器，tmpfs）；
   与 RFC-395 / RFC-398 / RFC-626 升级链相关的既有用例文件全部重跑一遍（按文件名前缀 `rfc395-v3-`、`rfc398-`、`rfc626-` 选取）。
3. 规模（proposal §6 第 1、2 条）：
   - 用用例夹具建一个已校验的运行，再直接往行处置表写入合成行，使 v1 导出的文档超过 2^31 个字符；
   - 在 `v0.20.0` 的导出树（`git archive v0.20.0`）上跑 v1 导出，记录报错；在修复版上跑 v2 导出，记录耗时、最大常驻内存、清单大小；
   - 同一种合成数据取相差 10 倍的两个规模，比较修复版的最大常驻内存；
   - 用独立脚本按 design §3.1、§2.2 重新算各文件摘要，与清单对照。
4. 整条升级（proposal §6 第 5 条）：在 `~/aw-rfc626-run` 的参考数据上，用修复版二进制（从干净导出构建）跑 SQLite 与 PostgreSQL 自动升级，
   记录耗时与最大常驻内存，与 12-02 的数字对照；把同一新库上 v1 与 v2 导出的行集合逐文件比较。
5. 托管（proposal §6 第 6 条）：用例覆盖（design §7 第 3 条）。

## 冲突面

- `metaStore.ts`、`validation.ts`、`targetGeneration.ts`、`runner.ts` 是 RFC-395 / RFC-398 / RFC-626 的主体，有源码文本守卫与清单；
  改动的文件若在账本里，同一提交内更新账本。
- 动手前 `git status` 看这些文件有没有其他会话未提交的改动；有就按 `CLAUDE.md` 的并发规则逐块认领。

## 后续（不属于本 RFC）

- 有界小表的 `select` 仍按每行规范 JSON 排序（design §1「留下的债」）。
- 换版本后新建运行要重做冻结之后的全部步骤（RFC-626 §4.2 的既有行为，proposal §1.4）。

## 验收清单

- [x] proposal §6 第 1～6 条（本机，design §10.2）；第 7 条：主 CI 47304928146（`d5b21c245`）全绿（design §10.4）
- [x] design §7 的用例写完并通过（「10 行与 1000 行清单长度」由规模实测代替，design §10.3 第 10 条）
- [x] 实现门意见全部处置（design §10.3）
- [x] `STATE.md`、`design/plan.md` 索引更新
- [x] v0.20.1 发布并登记（design §10.4）
