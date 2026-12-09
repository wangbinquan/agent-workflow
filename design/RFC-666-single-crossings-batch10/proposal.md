# RFC-666 单条跨越改经 owner（RFC-294 S17 第十批）

- **状态**：Done（2026-12-08，`1b90d456`）。exact SHA 的主 CI run 48199722573 第 2 次尝试全绿：第 1 次 `system-mocks` 的孤儿服务用例超时（20.8 s，即 `docs/audit-backlog.md` 登记的环境性红格；本 RFC 不碰 `system-mocks`），只重跑该作业。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见 [RFC-654](../RFC-654-te-collab-table-access-batch1/design.md) 附录 A 第 10 批
  （“第 3 批之后”）；账本条目的 `removeWhen` 已由 RFC-661 改指“S17 第 10 批”。

## 1. 背景（HEAD `3ca99af9`）

模块账本 33 条里 8 条属第 10 批，分散在六对 context 之间；逐条按（表、文件）列出每条语句（设计门模拟核对）：

- resource-catalog 的 `mcpRuntimeTestSessions` × identity-access `infrastructure/userAccessPersistence.ts`：账户写事务按缓冲顺序回放到
  `transition-disabled-owner` 时（`:682-700`，只由 `UpdateUserAccess` 在账号转为停用时、写审计之后暂存，`application/commands/updateUserAccess.ts:240`），
  一条 UPDATE 把该账号名下 `active` 的 MCP runtime 试跑会话改为 `ending` / `access-revoked`、版本 +1——**写**，在 `createUserAccessTransactionRunner`
  的 `session.serializable` 事务上（`:766-770`）；
- memory 的 `memories` × runtime-management `infrastructure/realtimeStore.ts`：记忆频道订阅时按 id 读一条记忆的作用域（`:47-54`，根句柄，`LIMIT 1`）——读；
- resource-catalog 的 `plugins` × intent `infrastructure/intentApplyArtifactLifecycle.ts`：apply journal 收敛前滚已提交的插件安装时，按 id 读插件的
  `cached_path`（`:130-140`，生命周期的根句柄，不在事务里），行在而发布目录不在就报可重试——读；技能版本早已经 resource-catalog 的
  `SkillContentLocationQuery` 读，不在本批；
- runtime-management 的 `runtimes` × intent `infrastructure/intentSqlPersistence.ts`：轮次 runtime 解析按名取一行（`:763-787`）与 runtime 清单按名排序
  （`:789-815`），两条裸 SQL（同一份列别名与解码，`:299-317`），经 `runner.read` 在根句柄上——读；
- runtime-management 的 `runtimes` × resource-catalog `infrastructure/agentBranchPorts.ts`：agent 写入参与者缺省的 runtime 判定
  `transactionRuntimeLookup`（`:43-55`）在调用方事务里按名读 `enabled`——读；数字员工内置 agent 模板、Intent apply 的 agent 臂、资源包的 agent 臂
  三处走这个缺省（普通 CRUD 注入 runtime registry 查询）；
- resource-catalog 的 `skills`、`resourceGrants`、`skillVersions` × knowledge-evolution `infrastructure/fusionRepository.ts`：**全是读，没有写**——
  目标技能（`ready`）在决策认领的事务里（`:112`，经 `assertClaimSkill`）、在 apply 的提交前重验里（`:346`，事务由 resource-catalog 的技能写入场景开、
  经 hooks 交来）、在访问视图的事务里（`:236`）与根句柄上（`:258`）各读一次；操作者对该技能的授权在前两处事务里读（`:73`，没有
  `resource-acl:private` 就不读）；启动恢复按融合读它记下的版本（`:390-405`，根句柄，按版本号降序）。融合的写（版本行、记忆成员、融合转 done）
  早已在 resource-catalog 的技能写入场景与 memory 的参与者里，本批不动。

````

## 2. 目标

```markdown
- **G1**：8 条改经 owner：语句原样迁入 owner，消费方以自有端口取、bootstrap 交入（事务里的读写交调用方的事务句柄）；不加 DAG 边、不改 owner、不加
  bootstrap 文件；新依赖一律必填（不留缺省读调用方事务的回退）。
````

- **G2**：语句、排序、事务边界与错误码不变；以现有用例与双引擎对拍原语句为准。
- **G3**：模块 JSON 账本 33 → 25，同批删开账快照的 8 个哈希；“S17 第 10 批”出开放后继词表。

## 3. 非目标

- 读模型登记；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的集合恰好少这 8 条、不多一条；账本、快照与开放后继词表同批更新。

```markdown
- **AC-2**：每个被搬的读写与内联的原语句双引擎逐项同结果（SQL 文本与绑定值、行、顺序、事务内可见性与回滚）；账户写回放里停用转换的位置不变，
  owner 语句失败时整笔账户写回滚。
```

- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
