# RFC-728 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门由本会话派生的只读 subagent 执行（只审功能），在 RFC-727 提交之后、在 scratch 副本里整批模拟实现并实测；
实现以它的模拟补丁为起点。集中验证在与共享主树逐文件一致的 scratch 副本里进行。排在 RFC-727 之后。设计门已跑（2026-12-20，design §5）：实现以它的模拟补丁（42 个路径）为起点，在其上给节点运行写视图带品牌、补托管脚本请求的钉点；`any` 流入的扫描不做。实现门已跑（2026-12-20，design §7）：补回行内 import 类型的铸造检测、照实列出 T2 的盲点、计数与去处的措辞。实现 `0fb3eff77` + CI 修复 `92bf8e269`，CI 全绿（design §8），Done。

## 1. 任务

- **RFC-728-T1 运行族与事实端口带品牌**：design §0 第 1 条的字段（含延迟准备结算投影与节点运行写视图）；用例的字面量改用 `tests/helpers/workspaceRefs.ts`；托管 `run-script` 请求的钉点。
- **RFC-728-T2 托管最后一跳**：`hostedVolumeLocation` 收 `WorkspaceRef | ''`、用 `workspaceRefOrNull`；三个托管接收端以 `storedWorkspaceRef` 解码。
- **RFC-728-T3 删除 `resolveWorkspaceRef`**：端口、本地与托管实现、TE 的视图与 3 个用例。
- **RFC-728-T4 守卫**：普查入口（19 个）、名字正则与无名清单、放行表的三类、点名清单（23）、精度修正与负对照；`architecture/guard-manifest.json` 的行数。

依赖：T1 → T2；T3 独立；T4 收尾。

## 2. 验证（全部写完之后集中进行）

1. 静态：`tsgo`（全部包）、eslint、prettier、`lint:promises`、depcheck、`sync:backend-pool --check`、`architecture-report --gates`。
2. 核心层：CI 同形的 SQLite 四分片。
3. PostgreSQL：受影响的、按引擎参数化的文件（含 design §1 的四个）两个引擎各跑一遍。

## 3. 验收清单

- [x] AC-1：运行族与事实端口带品牌，最后一跳不铸造，点名清单 23 个文件。
- [x] AC-2：普查覆盖 TE 端口文件，“不是引用”的字段逐项记明。
- [x] AC-3：`resolveWorkspaceRef` 删除，托管字节不变。
- [x] AC-4：守卫三处精度修正带负对照。
- [x] AC-5：两个引擎、两种部署行为与输出逐字节相同。
