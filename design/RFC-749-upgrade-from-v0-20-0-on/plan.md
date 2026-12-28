# RFC-749 实施计划

产品内容见 [proposal](./proposal.md)，做法见 [design](./design.md)。路径缩写同 design。

## 1. 前置

- 设计门通过，意见折入三份文档（[design §10](./design.md#10-设计门)）。
- proposal §5 第 2～4 件与 §6 的八项，用户 2026-12-27 已确认（「都按建议」）。第 1 件（生产现在是哪一版）还没有答：不挡实现，发下一个正式版之前要问到。
- 与 RFC-745（换回上一个版本）都改升级的路。谁先落地，另一份按落地后的样子改稿。
- **发布次序**：本 RFC 落地后的第一个正式版起生效。生产若还在 v0.20.0 之前，要先用 v0.20.1 启动一次。

## 2. 任务

| 编号            | 内容                                                                                                       | 依赖   | 做完的样子                          |
| --------------- | ---------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------- |
| **RFC-749-T1**  | 三件套；登记 `design/plan.md` 与 `STATE.md`；设计门；用户确认                                              | —      | §1 满足                             |
| **RFC-749-T2**  | 旧记录的规则，两个主人、两种部署（design §3）                                                              | T1     | 调研的那份用例改成新的期望，全过    |
| **RFC-749-T3**  | 删掉三段与它们专用的部分（design §4）                                                                      | T2     | 没有只为旧记录存在的导出            |
| **RFC-749-T4**  | 底线、判断与几段话；design §2.1、§2.2 的每一行；页面两种语言各一句                                         | T1     | 每一行一个用例                      |
| **RFC-749-T5**  | 库真的被升上去的四处各看一次：启动两种引擎、恢复两种归档（design §2.3）                                    | T4     | 0、19 拒绝，20、30 接受             |
| **RFC-749-T6**  | 在本机的 CrewStation 上从 v0.20.1 构建并部署一次，结果写回 design §2.5                                     | T4     | T4 那段话定稿；走不通就回来告诉用户 |
| **RFC-749-T7**  | 拒绝的用例：真的 v0.19.2 家目录，逐字节比对；测转换器的用例怎样关掉底线（design §9）                       | T4、T5 | proposal AC-1                       |
| **RFC-749-T8**  | 登记簿、发版门、夜跑、`chain` 的中间版本、反面对照；迁移测试删 59 份、改 4 份（design §5）                 | T4     | 门与夜跑各手动跑一次，绿            |
| **RFC-749-T9**  | §3 的登记；文档与积压（§5）                                                                                | T2～T8 | 守卫：三处写同一个版本              |
| **RFC-749-T10** | 集中验证；实现门；修复并复验                                                                               | T2～T9 | 结论写进 design                     |
| **RFC-749-T11** | 发布，按提交号看 CI；索引与 `STATE.md` 标 Done；发版说明；问用户草稿发布 `upgrade-fixture-binaries` 删不删 | T10    | —                                   |

两个提交：旧记录的规则与删除（T2、T3）；拒绝与测试矩阵（T4～T8）。全部写完之后集中验证一次，一次推送。

## 3. 登记

- `BT/fixtures/rfc662-error-code-status-oracle.json`；两份技能的行为预言（它们录着旧的恢复）。
- `BT/architecture/`：`rfc317-registry-reverse-completeness`（`:53`、`:129`）、`rfc359-converged-twins`（`:473`）、`rfc359-w5-artifact-format-portability`（`:85`）、`rfc401-resource-write-participants`（`:137-140`）、`rfc515-composition-assembly-only`（`:228-234`）。
- `scripts/ci/` 的 `backend-shared-pool`、`backend-shards`、`classify-ci-changes`；`BT/test-suite-policy.test.ts` 里准许跳过的清单；`.github/backend-migration-test-timings.json`。
- 发版工具自己的用例，它们写死了“每一个登记的都要跑”或今天的清单：`.github/scripts/release-upgrade.test.ts:305-420`（在 `.github/workflows/release.yml:163` 里跑，漏改会让发版门变红）、`BT/release-upgrade-matrix-guards`、`release-upgrade-matrix-negative-*`、`rfc626-release-upgrade-composite-*`、`rfc398-release-registry`、`root-test-entrypoint`、`rfc690-ci-zero-loss-consolidation`、`rfc691-ci-deep-consolidation`、`rfc705-ci-wave5-consolidation`。
- 锁着旧行为的用例——入口：`rfc395-v3-installation-classifier`、`rfc398-auto-upgrade-policy`、`rfc739-migrate-command`、`rfc532-deployment-database-installation-selection-boundary`、`rfc359-t19h-logical-backup-restore`（`:775`：恢复版本 0 的备份）、`rfc395-restore-epoch-routing`（`:150`：旧备份出计划）、`e2e/rfc319-ops-doctor-and-migrate.spec.ts` 的 OPS-015。三段代码：`skill-op-recovery-driver`、`rfc398-skill-delete-recovery`、`rfc359-w36-skill-operation-state-query` 整份删；另约 20 份改一部分。
- 约 45 份用例从同样的入口走进转换器，测的是转换器本身；其中约 20 份起真的程序：`rfc398-start-auto-upgrade*`（5 份）、`rfc398-auto-upgrade-resume-*`（9 份）、`rfc398-postgresql-provisioning`、`rfc398-profile-ref`、`rfc398-rfc349-finalize`、`rfc398-doctor-epoch1`、`migration-trace-grouped-rows`。办法见 design §9。

## 4. 规模

删约 1,650 行，加约 300 行；用例改动与删除约 100 份（59 份是按版本生成的矩阵）；文档 8 份；工作流与发版工具 5 个文件。

## 5. 文档

- `README.md:254-275`、`README.zh-CN.md:220-233`。
- `docs/release-upgrade-rollback.md`：最低版本；经过 v0.20.1 的步骤；旧备份的几种走法（design §2.4、§2.5；带着 `--include-worktrees` 做的归档仍要用做它的版本恢复）；丢了 `database-generation.json` 时怎么办；要撤回转换的须在装新版之前；`:52-66`、`:111` 草稿发布那几段。
- `docs/auto-epoch-migration.md`：写明由 v0.20.x 做。
- `docs/disaster-recovery.md` §2.3 与 `:248-251`、`:277`、`:351-353`；`docs/crewstation-deployment.md:78-136`、`:167-171`；`docs/env-flags.md:162-171`。
- `docs/audit-backlog.md:6358` 关掉，`:6444` 写上它的条件。
- `CLAUDE.md` 与 `AGENTS.md` 的发版规则里提到旧版本种子的一句，改动前另请用户看。

## 6. 验收清单

proposal §8 的 AC-1～AC-7 各对应 design §9 的用例。AC-1、AC-3 用真的已发布程序跑，SQLite 与 PostgreSQL 都要。
