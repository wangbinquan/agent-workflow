# RFC-733 实施计划

单个 RFC，八步各一个提交（各自过门；搬迁与清理分开，git 才按改名记录），文档、两道门落下的改动与顺带的两处小修各自再成提交；全部写完后一次集中验证、一起推送。以调研的重放脚本为起点：在 RFC-732 落地后的 `main` 上逐步重放，脚本遇到对不上的文本会停下，不会跳过。
验证在与共享主树逐文件一致的 scratch 副本里进行。

## 1. 任务

| 任务            | 内容                                                                                                                                                                                                                   | 大小（调研，重放在含 RFC-732 的树上） |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| **RFC-733-T1a** | epoch-1 的准入协议离开生产，进用例夹具                                                                                                                                                                                 | 22 个文件                             |
| **RFC-733-T1b** | `src/db/` → `platform/persistence/sqlite/`；活 schema 由装配传入；统计 Worker 的入口归 `bootstrap/`                                                                                                                    | 469 个文件，其中约 300 个只改 import  |
| **RFC-733-T2**  | `src/config/` → `platform/configuration`；顶层名单与 `bootstrap` 的入口规则进守卫                                                                                                                                      | 45 个文件                             |
| **RFC-733-T3**  | 7 个转出、4 个不可达文件；装配里没有读者的再导出                                                                                                                                                                       | 55 个文件                             |
| **RFC-733-T4**  | 删任务状态的旧写入实现，13 个测试文件改测生产路径                                                                                                                                                                      | 54 个文件，+597 −1343                 |
| **RFC-733-T5**  | `tests/architecture/census.ts` 过期的放行                                                                                                                                                                              | 3 个文件                              |
| **RFC-733-T6a** | 两个裸引用成员换成品牌类型                                                                                                                                                                                             | 26 个文件                             |
| **RFC-733-T6b** | 托管装配的位置闭包换成 source-control 的参与方                                                                                                                                                                         | 40 个文件                             |
| **RFC-733-T7**  | 文档：RFC-294 三件套（终态、判据、G14 销账）、`docs/env-flags.md`、`docs/dev-gotchas.md`、`docs/audit-backlog.md` 的旧路径，以及仍把 `src/db/schema.ts` 说成现址的 `docs/architecture.md`、`docs/performance-notes.md` | 随各步                                |

依赖：T1a → T1b → T2 → T3 → T4 → T5 → T6a → T6b；T7 收尾。

## 2. 验证（全部写完之后集中进行）

1. 静态：`tsgo`（全部包）、eslint、prettier、`lint:promises`、depcheck、`sync:backend-pool --check`、`schema-history.ts --check`；架构报告的数字与 design §3 逐个对照（`architecture-report.ts --gates` 超限也返回 0，拦得住的是 `rfc376-structural-guards`）。
2. 植入违规的前后对照（11 处）与路径写法的等价证明（203 处）在最终代码上重做。
3. 核心层：CI 同形的 SQLite 四分片；读源码文本的 705 个用例文件与 `test-suite-policy` 全跑一遍。
4. PostgreSQL：执行到改动代码的用例与 CI PostgreSQL 通道；五个 `rfc633-*` Worker 用例与 `rfc370-maintenance-worker-real-effects`。
5. 构建单二进制，用独立的数据目录启动，核对统计 Worker 与维护 Worker 在其中运行；同一个数据目录旧 → 新 → 旧各启动一次。

## 3. 验收清单

- [x] AC-1：两个目录不存在，平台不向上 import，顶层名单由守卫钉死（名单在 `rfc317-module-boundary`，入口规则在 `rfc393-cli-bootstrap-separation`）。
- [x] AC-2：11 处植入与 203 处写法前后等价（design §4）。
- [x] AC-3：不可达 0、没有读者的转出 0，上限归 0。
- [x] AC-4：旧写入实现不存在，13 个测试文件各有变异证明；准备失败不改动已经离开 `pending` 的任务（`rfc733-preparation-failure-keeps-status`，两个引擎）。
- [x] AC-5：七个接收方的对拍（设计门 1,731 个结果、实现门 1,449 个，只有 design §5 第 2 条不同）；`cs-workspace:` 只在 source-control。
- [x] AC-6：六条终态裁定写进 RFC-294。
- [x] AC-7：行为用例只改怎样取得被测对象，期望的行为不变；单二进制启动、两种 Worker 运行。
