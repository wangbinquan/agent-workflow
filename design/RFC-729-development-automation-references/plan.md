# RFC-729 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门由本会话派生的只读 subagent 执行（只审功能），在 scratch 副本里整批模拟实现并实测；
实现以它的模拟补丁为起点。集中验证在与共享主树逐文件一致的 scratch 副本里进行。排在 RFC-728 之后。设计门已跑（2026-12-20，design §5）：实现以门的模拟补丁（87 个文件）为起点，不照搬调研的补丁。实现门已跑（2026-12-20，design §7）：场景函数的调用算铸造并钉住参数、T3 补持有者与内联参数、两种品牌并用只许 `push`。实现 `3655e2b05`，CI 全绿（design §8），Done。

## 1. 任务

- **RFC-729-T1 source-control 的公开面**：三个参与方与冲突合并效果的 33 个成员带品牌；交出 `ConflictMergeParticipant`；`commit` 补 `contextEnvelope?`；删除 `discard`（含实现与任务镜像的处理）；缓存仓库读取处铸造仓库引用。
- **RFC-729-T2 开发自动化**：端口改为参与方的 `Pick`；场景布局文件；存储 JSON 的解码；本地动作场景的分配；图开发、旧员工与旧任务流的调用点随类型编译。
- **RFC-729-T3 借来的宿主工作区**：task-execution 宿主启动端口带品牌，`TaskRoutePreparedWorkspace.worktreePath` 按存储的写法；上传铸造的理由。
- **RFC-729-T4 守卫与锁**：design §0 第 7 条（含 T3 端口规则）；RFC-495 ④ / RFC-496 ⑤ 只许类型 import；guard-manifest 行数。
- **RFC-729-T5 用例**：字面量改用 `tests/helpers/workspaceRefs.ts`；`discard` 的两个用例改写（完整性检查、托管转写与镜像拒绝改由 `checkpoint` 承担，加托管 `discard` 已是未知方法的断言）；替身返回完整结果。

依赖：T1 → T2 → T3；T4、T5 收尾。

## 2. 验证（全部写完之后集中进行）

1. 静态：`tsgo`（全部包）、eslint、prettier、`lint:promises`、depcheck、`sync:backend-pool --check`、`architecture-report --gates`（未消费公开符号仍为 0）。
2. 核心层：CI 同形的 SQLite 四分片（含扫用例语料的守卫）。
3. PostgreSQL：受影响的、按引擎参数化的文件两个引擎各跑一遍。

## 3. 验收清单

- [x] AC-1：33 个成员与冲突合并参与方带品牌、`discard` 删除，推迟清单 13 项，开发自动化端口是参与方的 `Pick`。
- [x] AC-2：铸造只在点名文件里，守卫带负对照。
- [x] AC-3：借来的宿主工作区带品牌，不新增铸造。
- [x] AC-4：两个引擎、两种部署行为与输出逐字节相同。
