# RFC-725 设计：源码控制的公开面只交参与方

落点：source-control 的 `public/participants.ts` / `public/types.ts`（工作区 git 操作与位置解析两个参与方）、`application/ports/`、`infrastructure/local` 与 `infrastructure/crewstation`
（两种部署的实现）、`composition.ts`（删去路径绑定器）；task-execution、collaboration（经 bootstrap 的绑定）与 workspace-insight 的使用方；bootstrap 按部署绑定。不新增 context 边。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门待跑）

1. **工作区 git 操作参与方** `WorkspaceGitOperations`（source-control 公开）：`rollbackToSnapshot(ref, sha)`、`filesChanged(ref, from)`、`commitExists(ref, sha)`——吸收今天转出的
   `rollbackToSnapshot` / `worktreeFilesChanged` 与 task-execution 节点回滚前用的平台 `gitCommitExists`。本地实现即今天的函数；托管实现显式拒绝（今天绑定的本地实现在托管引用上同样失败），
   使用方的结果与今天相同（零改动告警吞掉错误、评审回滚 `rollback-failed`、节点回滚的现有分支）——设计门实测今天的托管结果与文案并据此定型。bootstrap 按部署绑定；
   `composition/nodeExecution.ts` 与 `bootstrap/crossContextClosure.ts` 不再直接绑定本地函数。
2. **位置解析参与方** `WorkspaceLocations`（source-control 公开）：`resolve(ref)` 返回带标签的位置——`{ kind: 'host', path }`（本地）或 `{ kind: 'volume', owner, path }`（托管）——
   代替 bootstrap 交出的 `locate` / `reference` 闭包与 `hostedWorkspaceOwnerFromReference`；要 daemon 主机路径的使用方拿到 `volume` 时显式失败而不是把卷路径当主机路径。只有点名的
   infrastructure 适配器可以调用（代理与脚本运行族、端口输出校验与产物、删除兜底、合并代理、SCIP 索引、RFC-717 的工作区归档——清单由设计门实测补齐）。
3. **workspace-insight 去掉本地默认值**：`composeLocalRepositoryRevisionContent` 与 `openContainedFileWithin` 不再从公开面转出；workspace-insight 的 application 只用装配交入的内容参与方
   （生产里本来如此），用例经测试助手取本地实现。
4. **存储根归 source-control**：`IsolationWorkspaceBinding` 与 `isolationRoot` 去掉 `storageRootRef`，本地工厂在构造时取 `appHome`；陈旧准备的回收与 `{appHome}/worktrees/{slug}/{taskId}` 的
   拼装（`task-execution/infrastructure/deferredRepositoryPreparation.ts`）移进 source-control 的准备绑定（正文原样，字节不变）。
5. **删去**：`composition.ts` 的三个 RFC-308 路径绑定器与两处“待 W5”的注释。
6. **行为不变**：存储值与摘要（资源键、回滚计划摘要、清理计划、RFC-724 的对拍录制）、托管辅助命令参数、REST / MCP / WebSocket、提示词变量、脚本环境、错误文本与日志逐字节相同。
7. **退出门（可判定，各带会红的变异）**：G1 `public/*` 的导出不解析到 `infrastructure/**` / `composition/**`；G2 `composition.ts` 不导出三个绑定器；G3 source-control 之外没有 `storageRootRef`；
   G4 位置解析参与方只在点名清单里被引用；G5 与部署无关的装配与两个 daemon 根不绑定 source-control 的本地实现（以上都是带负对照的守卫）；G6 两个引擎、两种部署的行为对拍不变。

## 1. 盘点

见 proposal §1；逐项的使用方清单与改后形状由设计门实测补齐（调研：source-control 约 20 个文件、task-execution 约 21 个、workspace-insight 5 个、collaboration 0～1 个、bootstrap 6～8 个、
用例约 25 个）。

## 2. 测试策略

- **先写、先在 HEAD 上跑绿**：节点回滚、零改动告警、评审回滚（本地与托管两种部署）、工作区上传、准备回收、代理与脚本的工作目录与环境、端口校验与产物的对拍；RFC-724 的对拍录制原样不动。
- 守卫 G1～G5（带负对照）；钉着今天形状的用例随改（调研列出的绑定器、公开本地函数与 `storageRootRef` 的用例）。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池。

## 3. RFC-294 演进

W5 第二步上：source-control 的公开面只交合同，按部署的实现选择在 bootstrap，存储根与布局知识归 owner；为第二步下（引用的品牌类型）铺路。

## 4. 偏离与余项

- **偏离**：无。
- **余项**：引用的品牌类型（W5 第二步下）；开发自动化的三个参与方与冲突合并的工作区效果（W5 第三步）；托管部署补上零改动告警与评审回滚的 git 操作（能力增加，另立）；
  task-execution 交给 workspace-insight 的读模型（W4-E5）。
