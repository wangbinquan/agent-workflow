# RFC-726 设计：工作区引用的品牌类型（隔离一族之外）

落点：source-control 的 `domain/workspaceRef.ts`（品牌与编解码）、`public/types.ts`（交出）、各公开参与方的签名；task-execution 的端口、行映射与使用方；workspace-insight、collaboration
（经它自己的端口）与 bootstrap 的绑定。不新增 context 边，不改 schema。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门待跑）

1. **品牌**：`type WorkspaceRef = string & { readonly __brand: 'WorkspaceRef' }`，`RepositoryRef` 同形；只在类型上，运行时就是原来的字符串（RFC-362 的品牌类型先例）。编解码在 source-control：
   `workspaceRefFromStored(value: string | null): WorkspaceRef | null`（`''` 与 `null` 都是未绑定）与对应的仓库版；公开签名里未绑定一律 `WorkspaceRef | null`（RFC-294 design 不许以字符串哨兵代替
   可选），落到存储、DTO、托管辅助命令参数时照今天的字节（`''` 或 NULL 按各处原样）。
2. **改类型的公开成员**：存在性查询、工作区读取查询（隔离根除外）、上传一族、排除配置、git 工作区一族、删除参与方、fusion 一族、发布会话、回收参与方、`WorkspaceLocations`、`WorkspaceGitOperations`。
   隔离一族（`IsoHandle` 与隔离工厂）与开发自动化的三个参与方、冲突合并的工作区效果在守卫的放行表里，各带去处（下一步 / W5 第三步）。
3. **铸造的位置**：source-control（物化、准备、位置解析）与点名的 task-execution 行映射（读 `tasks.workspace_root_ref`、`task_repository_mounts.repo_path` 的投影）；其余地方只传递。
   collaboration 不能引用 source-control（目标图上没有这条边）：它的回滚端口改为自己声明的方法签名，bootstrap 绑定。
4. **行为不变**：品牌不改任何字节；RFC-724 / 725 的对拍与录制原样不动。
5. **退出门**：T1 类型普查（source-control 公开成员里带位置名的不是裸 `string`；放行表带去处，带负对照）；T2 铸造只在 source-control 与点名的行映射里（带负对照）；T3 两个引擎的既有对拍全过。

## 1. 盘点

调研的清单（隔离一族与开发自动化之外）：家族 1、4～7、11、13、14、16～19 与 RFC-725 新增的两个参与方；task-execution 里约 127 处以这些名字声明的 `string` 字段中属于这些家族的部分；
逐项与改后形状由设计门实测补齐。

## 2. 测试策略

- 类型层：T1 / T2 守卫（带负对照）；编解码的单元用例（`''`、`null`、本地路径、托管引用逐字节往返）。
- 行为层：RFC-724 / 725 的对拍与录制原样全过（两个引擎）；任务的 REST / MCP 输出与托管辅助命令参数不变由既有金样与对拍钉住。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池。

## 3. RFC-294 演进

W5 第二步下（一）：工作区引用在类型上不透明，铸造收拢到 owner；为隔离一族与 W5 第三步铺路。

## 4. 偏离与余项

- **偏离**：无。
- **余项**：隔离一族与 `IsoHandle`（下一步）；开发自动化的三个参与方与冲突合并（W5 第三步）；workspace-insight 的读模型（W4-E5）。
