# RFC-646 技术设计：public 面偏差收口（五条）

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `2ac4af4da`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **范围按设计门拆分**：本步只收能用既有规则、只改类型的五条（#1、#2、#5、#7、#8）。余下三条归 RFC-647（§5）：
   - #3 WebSocket 凭据改不透明句柄要动两个签发方、`ws/server.ts` 的占位与 8 个按形状造凭据的用例，并要先定“查不到句柄”的结局；
   - #4、#6 不能靠把 `PersistenceTx` 列为指定合同类型收口：RFC-604 的平台类型禁令本意就是挡住它（RFC-604 design §0 裁定一、§5），
     RFC-294 design §3.2 F12 也以它作“行形状通用查询工厂”的机器判据。需要另找结构上的收口（泛型事务参数或改由装配交入）。
2. **#1、#2 函数型成员改方法签名**（RFC-604 规则，RFC-569 的写法）：两处请求入参的 `header` 改成 `header(name: string): string | null`；
   调用方传的对象字面量（箭头函数属性）照样满足。
3. **#5 两个返回值收成 `Promise<void>`**：唯一的消费方（intent 的 crewstation 内容适配，`intent/infrastructure/crewstation/intentArtifactContent.ts:24-29`）
   只等待；crewstation 的实现本来就是不带返回值的 `async` 函数（`resource-catalog/infrastructure/crewstation/skillArtifacts.ts:115-160`），
   实现不用改（设计门 N4）。
4. **#7 闭合映射类型**：`Partial<Record<ExecutionGroup, string>>` 改成 `{ readonly [G in ExecutionGroup]?: string }`（RFC-606 规则三），
   `ExecutionGroup` 是闭合的 `z.enum`。比原来多了只读：没有人经端口写它，`executionStatus.ts:17-19` 把它拷进可写的共享类型，类型上允许。
5. **#8 具名可调用接口**：`onLost` 的返回值从匿名的 `() => void` 改成端口声明的 `ExecutionAuthorityUnsubscribe { (): void }`。
   - 依据 RFC-402 的既有写法 `TaskExecutionPermitRelease { (): void }`（`task-execution/application/ports/taskExecutionPermits.ts:6-9`，经
     task-execution 的 public 可达）。RFC-604 裁定二倾向带方法的句柄，但那要改 5 个实现与 3 个用例，收益只是名字（设计门 N3）；
   - 运行期仍返回函数，`rfc370-m0-hosted-control-plane.test.ts:142` 钉着 `typeof … === 'function'`。

## 1. 改动

| #    | 文件                                                                | 改动                                                 |
| ---- | ------------------------------------------------------------------- | ---------------------------------------------------- |
| 1、2 | `modules/identity-access/public/participants.ts`                    | 两处 `header` 改方法签名                             |
| 5    | `modules/resource-catalog/public/participants.ts`                   | `publishSkill` / `discardSkill` 返回 `Promise<void>` |
| 7、8 | `modules/system-operations/application/ports/executionAuthority.ts` | 闭合映射类型；新增 `ExecutionAuthorityUnsubscribe`   |

## 2. 读者与锁

- preflight 的 `PUBLIC_SURFACE_DEBT` 去掉五条，留销账说明与“余下三条归 RFC-647”；
- `counts.json`：`public-surface-deviations` 8 → 3；
- 设计门在全量改写的副本上跑过相关用例：这五条不涉及按形状读源码的锁；改动的调用方与实现都不用改即通过类型检查。

## 3. 行为对拍

只改类型，运行期对象与调用不变。

## 4. 测试策略

新增 `tests/rfc646-public-surface-deviations-closed-boundary.test.ts`：

1. 全仓 public 面的偏差恰好是留给 RFC-647 的三条（与 preflight 同一语料：modules、shared、platform）；
2. 每处的新形状（语法树判定）；
3. 检测器两边都认得：函数型成员 / `Promise<unknown>` / `Partial` / 匿名函数返回记债，方法签名 / `Promise<void>` / 闭合映射类型 /
   具名可调用接口不记（伪造源码上的正反判定，兼作负对照）。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **偏离**：#8 有意偏离 RFC-604 裁定二（返回值里的函数应是带方法的句柄，RFC-604 design §0 第 2 条）。具名可调用接口能过检测器，只因
  检测器按函数类型的语法判定、不管调用签名；选它是照 RFC-402 `TaskExecutionPermitRelease` 的既有写法，带方法的句柄要改 5 个实现与 3 个用例
  （设计门 N3）。其余四条按 RFC-604～606 的规则收口。
- **余项（RFC-647）**：
  - #3：WebSocket 凭据改 `OpaqueIdentity`，两个签发方在工厂闭包里持 WeakMap，`ws/server.ts` 的占位改为可空，按形状造凭据的用例改经
    签发方取，并定下“查不到句柄”的结局；
  - #4、#6：事务句柄不进 public 面（泛型事务参数或改由装配交入），不改 RFC-604 的禁令。

## 6. RFC-294 演进

- **本步承担**：public 面偏差 8 → 3。
- **留下**：见 §5；S14 还有 `ws/` 与其余 3 条待迁单例。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按原设计改全 8 条，跑了 tsgo、`publicSurfaceViolations`、架构报告与约 30 个相关用例文件。

- **阻断 1（#3）**：改动清单不全——`ws/server.ts` 的空对象占位编译不过，8 个用例文件按形状造凭据（17 处类型错，两处传给真实适配器会
  运行期失败），查不到句柄的结局没定。采纳：移出本步，归 RFC-647。
- **应修 2（#4、#6）**：把 `PersistenceTx` 列为指定合同类型与 RFC-604 的本意相反，两个既有用例会红。采纳：移出本步，RFC-647 另找结构收口。
- **小项**：#8 改引 RFC-402 的先例并在用例里两边都钉；#5 不用改实现；§8 的引用。均已采纳。
- **核实为正确的**：本步五条在全量改写里类型检查通过、不用改调用方；preflight 的自检对空清单已有伪造项兜底；其余各门不动。

## 8. 实现门与集中验证记录

- **集中验证**：tsgo、eslint、oxlint、prettier 无告警；工作树架构报告只有 `public-surface-deviations` 8 → 3；选出的 181 个后端用例文件
  （含 `tests/architecture/` 整目录）1,795 例全过。
- **实现门**（派生只读 subagent，只审功能）无阻断，1 应修与 3 小项全部采纳：
  - #8 在 §5 写明是有意偏离 RFC-604 裁定二（照 RFC-402 的写法），`counts.json` 的说明同样改写；
  - proposal 标题改为“收口五条”；
  - 执行权端口的注释与 §0 第 4 条写明多了只读；
  - 新用例按根目录分别设语料下限，任一根目录挪走都会红。
- **实现门核实为正确的**：三处源码改动都只改类型，所有实现与调用方不用强转；把三个文件各自改回 HEAD，恰好各自的偏差重新出现
  （2 + 1 + 2），用例不空转；判定不依赖文件顺序。
