# RFC-732 实施计划

单个 RFC、两个提交（搬迁先单独提交，git 才按改名记录 57 个文件；清理随后），一次集中验证、一起推送（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门由本会话派生的只读 subagent 执行（只审功能），在 scratch 副本里整批模拟；
搬迁以调研的可重放脚本为起点。集中验证在与共享主树逐文件一致的 scratch 副本里进行。排在 RFC-730 与 RFC-294 的 2026-12-22 对账之后；与等用户回答的 RFC-731 不相交。

## 1. 任务

- **RFC-732-T1 搬迁**：57 个文件改名、7 个入口合并，全部 import 改写；编解码拆开；schema 按 owner 分文件。
- **RFC-732-T2 owner 约定**：`rfc395-explicit-schema-contributions` 改用 `tableOwnerContext`；两个标签关闭。
- **RFC-732-T3 守卫与账本**：计数、点名规则、夹具、共享池、必需边（RFC-294 design 的图、`rfc294Target.ts`）；新守卫。
- **RFC-732-T4 清理**：ACL 身份、快照与摘要、能力名单、选择器、没有读者的导出、只供用例的代码、名字。
- **RFC-732-T5 文档**：RFC-294 三件套、`docs/env-flags.md`、`docs/module-contract-testing.md`、两条债、注释。

依赖：T1 → T2 / T3；T4 在 T1 之后；T5 收尾。提交一 = T1～T3 与 T5（文档与账本），提交二 = T4。

## 2. 验证（全部写完之后集中进行）

1. 静态：`tsgo`（全部包）、eslint、prettier、`lint:promises`、depcheck、`sync:backend-pool --check`、`schema-history.ts --check`；`architecture-report --gates` 只打印数字，与预期逐个对照（模块 18、边 111）。
2. 核心层：CI 同形的 SQLite 四分片（含整个 `tests/architecture`）。
3. PostgreSQL：执行到这两个族的用例与 CI PostgreSQL 通道。
4. 植入违规的前后对照；字面量差集；SQLite 守护进程的升级与降级。

## 3. 验收清单

- [x] AC-1：目录不存在、模块数 18、守卫带负对照（`rfc732-code-capability-merge-boundary`）。
- [x] AC-2：标签恰好 2 + 12 张表，契约摘要不变，无新历史版本（`schema-history.ts --check`；新旧二进制互相打开对方的库）。
- [x] AC-3：对外标识逐字相同，行为用例只改 import 与随清理改名、迁走的符号（两个引擎各 381 个请求的回答与之后的表相同）。
- [x] AC-4：植入违规的前后对照不漏（设计门 48 处、实现门 69 处；实现门找到的两处变窄已补，例外只有 design §0 第 5 条的两类）。
