# RFC-720 platform 去业务词汇第二轮（第二步）：员工案例的成员规则归 digital-employee（RFC-294 S21）

- **状态**：Done（2026-12-18，`7477d561f`，CI run 50338903174 全绿；同日 Draft、设计门之后 In Progress）。调研与 RFC-719 同一轮（只读 subagent，origin/main `70348108`，报告 §2.3），本会话读码补齐（`bootstrap/daemonModules/digitalEmployee.ts`）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  按授权记为已批准，取舍由本会话裁定（design §0），可推翻；本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读 subagent 执行，只审功能；设计门 2026-12-18 通过（无 blocking，应改已折入 design §0 / §3，记录见 design §6）；实现门同日通过（design §8），集中验证见 design §7。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S21；第一步是 [RFC-719](../RFC-719-platform-vocabulary-second-round/proposal.md)。
  来源：[RFC-671](../RFC-671-tasks-list-topic-websocket-exit/proposal.md) design §3（员工案例的受众在 bootstrap 里算）、[RFC-674](../RFC-674-task-membership-use-cases-application/proposal.md) design §3（数字员工案例成员的规则——活跃用户校验、面板投影、受众——仍写在 bootstrap 里，归数字员工的后继）。

## 1. 背景（读码于 `70348108` 之后的 HEAD）

- **案例成员的业务规则写在 bootstrap**：`bootstrap/daemonModules/digitalEmployee.ts` 的 `composeDigitalEmployeeRoutePersistence` 里有成员引用的活跃用户校验（`members-user-invalid`）、成员面板的投影（owner、成员、`canManage`、`canOperate`）、
  成员替换的整条流程（谁能管、按协作的 `planMembersReplacement` 定下一组 owner 与成员、写入、算受众、发 `employee-case.members.changed`、返回面板）；
  图设计的“案例变了”回调（`composeGraphDevelopment` 的 `changed`）也在这里读 ACL 与成员、算受众、发 `employee-case.changed`。这些都是数字员工的规则，RFC-674 把同类的任务成员规则移进了 collaboration 的 application，这一族留给了数字员工的后继。
- **受众计算没有行为用例**：成员替换的受众由 `rfc330-employee-case-access` 钉住（owner + 协作者），图设计“案例变了”的受众只有 RFC-671 的静态锚点。

## 2. 目标

1. 案例成员的规则进 digital-employee 的 application（一个用例，形同 RFC-674 的 `collaboration/application/taskMembership.ts`）：活跃用户校验、面板投影、成员替换（权限、计划、写入、受众、通知、返回面板）、图设计“案例变了”的受众。
2. digital-employee 拥有它需要的端口（用户目录、成员替换的计划器、实时通知），bootstrap 绑定：用户目录接 identity-access，计划器接 collaboration 的纯函数，通知接任务列表主题（帧的字面量留在 bootstrap，算受众的一方不认识频道，RFC-671 的取舍）。
3. bootstrap 里不再有成员规则：`composeDigitalEmployeeRoutePersistence` 只剩资源目录授权的转交与 ACL 端点挂载；HTTP 的请求、响应、错误码与 WebSocket 帧、受众逐个不变。
4. 补行为用例：图设计“案例变了”的受众（成员 ∪ owner）；成员替换的受众与面板照旧由既有用例钉住。

## 3. 非目标

- 改成员规则本身（谁能管、谁算可操作、受众的组成）。
- 案例 ACL（资源目录授权）与 ACL 端点的挂载方式；数字员工的其他路由。

## 4. 能力影响清单（CLAUDE.md RFC 工作流第 7 条）

无。成员面板的 HTTP 响应、`members-user-invalid` / `forbidden` 等错误、两种帧（`employee-case.changed`、`employee-case.members.changed`）的内容与受众都不变；帧的发送时机保持“提交之后、不等待”的形状。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：成员面板的读与替换、启动案例的协作者校验在每个引擎上与改动前逐字节相同（响应、错误码；跨引擎比较时成员行按 userId 排序），帧与受众相同（既有用例 + 改动前跑绿的对拍）。
- **AC-2**：图设计“案例变了”的帧只发给案例的成员与 owner（新行为用例，改动前在 HEAD 上跑绿）。
- **AC-3**：bootstrap 里没有成员规则（守卫：`bootstrap/daemonModules/digitalEmployee.ts` 不再构造受众、不调 `planMembersReplacement`、不查活跃用户）；规则在 digital-employee 的 application，`composition-control-flow-digital-employee` 计数仍为 0，不新增跨 context 的边。
