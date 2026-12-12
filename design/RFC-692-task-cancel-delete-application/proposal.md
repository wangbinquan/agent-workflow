# RFC-692 任务取消与删除的用例归位 application（RFC-294 S15 第八批）

- **状态**：Done（2026-12-11；`6886219f`，叠在 RFC-693 `c73933c7` 与重放累加修复 `3667c39b` 之上；设计门、集中验证与实现门见 design §5–§7）。CI：exact SHA `6886219f` 的主 CI run 48920339709（完整档，池文件改动）第 1 次尝试全绿——28 个作业通过、3 个按档跳过，含后端 SQLite 四分片、真实 PostgreSQL、迁移八分片、前端两分片、两平台构建烟测与 Playwright e2e（macOS 1 片、Ubuntu 4 片、Windows 2 片）；同 SHA 的 windows-platform run 48920339583 通过。
  Draft 时的记载：2026-12-11：调研完成〔只读 subagent，HEAD `ced721404`〕，待设计门；设计门与实现排在 RFC-687 提交之后——共有计数（RFC-653 下限、RFC-624 规则、guard-manifest、
  池文件）叠在 RFC-687 上；与 RFC-693（collaboration 的澄清余部）不共源文件，两者并行、后提交的一方重放并重测共有计数）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，
  不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）。S15 原清单随 RFC-687 迁完；2026-12-11 的收口盘点发现任务路由的取消、续跑、
  删除与 repo 准备重试仍整段在 task-execution 的 infrastructure——正在 D19 所说的“task-execution 的路由操作”之内，只因路由工厂早已把它们转交给 infrastructure 的端口，RFC-681 / 682 没看到。
  按 RFC-294 plan §0 第 12 条就地补入 S15 清单；本 RFC 迁取消与删除（续跑与 repo 准备重试共用取消所在的文件，排在下一批）。

## 1. 背景（调研于 HEAD `ced721404`）

- **取消**（`infrastructure/childTaskLifecycleParticipant.ts` 的 `cancelTaskProjection`，约 300 行）：进程内评审变更队列里的预约（第一条语句、同步）、工作区清理的判定、一笔可串行化事务
  （外层最多 8 次的重试循环：读任务、级联来源的戳、撤销所有者、状态的比较并交换〔连同清理认领列〕、取消可取消的节点运行、终结执行意图、读可取消的子任务、生命周期转移的已提交事件）、提交后发布、
  请求停止并等最多 5 秒（超时且所有者已撤销时标记需恢复）、对子任务递归（吞掉 404 与不可取消的 409）。所有调用方都经 `children` 端口的 `cancel`：路由与 MCP 的取消、重试的级联、
  `TaskCancellationCommand`（触发器、融合、宿主任务、两个回收器）、引擎的 `cancelChild`、数字员工与递归本身。5 个错误构造点。
- **删除**（`infrastructure/taskDelete.ts`，333 行）：`DELETE /api/tasks/:id` 与 MCP `delete_task` 经路由操作到这里——准入（不存在、非终态、内部任务、活跃、有活跃子孙、父活跃、树里有活跃成员）、
  工作树目标与清理计划、终态维护认领、任务写信号量、一笔事务（认领检查、级联、事务内的 404 / 409、认领集合比对、成员与受众、删反馈、观测、删根、重算祖先、认领收尾）、提交后的观测、
  清理、`task.deleted` 帧与认领转移。10 个错误构造点。
- 判定与编排在 infrastructure，按 RFC-294 C10 应在 application。只读写 task-execution 自己的表，collaboration 经删除参与者。

## 2. 目标

- **用例进 application**：取消进 `application/taskCancel.ts`、删除进 application（design §0 定落点），清理计划的类型进 domain；`taskDelete.ts` 删除、不留转出；参与者工厂里 `cancel` 成员改绑
  application 的用例（端口与签名不变，调用方一个不改）。
- **形状**（同 RFC-681 / 685 / 689）：根句柄上的读取读端口；事务取事务内会话（运行器内联转交 HEAD 的原语——取消是 `withSerializableTaskExecution`、删除是 `databaseSessionFor(db).transaction`，
  会话成员各为 HEAD 的一次调用，回调与错误内联在用例里）；写入协议（节点运行的比较并交换写、意图终结序列、已提交事件追加、认领协议）与参与者留在 infrastructure；进程内的评审变更队列
  （RFC-294 S20 的模块状态）不改，由存储里的适配成员取用。
- **不变**：每条语句（SQL、绑定值、次序、句柄）；事务的原语与回调内次序；重试循环、预算与跨尝试的闭包状态；锁与栅栏的位置；时钟的位置；停止与等待；级联的次序与吞错；15 个错误构造点与码；
  已提交事件、发布与帧；HTTP 与 MCP 的请求与应答。

## 3. 非目标

- 续跑与 repo 准备重试（下一批，与取消共文件）；删除的启动恢复 `taskDeleteRecovery.ts`（恢复与维护一族，交 2026-12-23 的对账定段）；删除的命令上下文（W9-C2）；评审变更队列的模块状态
  （S20）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 落位**：取消与删除的编排与判定在 application、计划类型在 domain；语句只在 infrastructure 的读端口、会话、存储与写入协议里；`taskDelete.ts` 删除、不留转出；参与者的 `cancel` 改绑用例。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）覆盖 CI 今天走不到的分支（停止超时、所有者回退取令牌、撤销失手、
  已有清理认领的饥饿、级联的吞错、事务内的认领 / 404 / 级联不符、活跃成员、写锁在抛错时的释放）；RFC-682 的黄金原样重放；既有取消与删除套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
