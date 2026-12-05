# RFC-645 技术设计：来源终止能力的铸造改经 integration 自有端口

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `d47d9c301`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **消费方声明所需端口（RFC-294 的 required 端口）**：
   - integration 是铸造函数的使用方，在已有的 `application/ports/mrTerminalControl.ts` 声明
     `export type SourceTerminationCapabilityMint = (claim: TaskSourceTerminationEffectInput) => SourceTerminationEffectCapability`；
   - 两个类型以类型取 task-execution 的 `public/participants.ts`（已转出，`public/participants.ts:71-75`）。integration 对 task-execution 的
     public 早有依赖（`TaskSourceTerminationParticipant`）。
2. **不把铸造函数或它的类型放进 task-execution 的 public**：
   - 函数类型放进 public 会多一条 `unsafe/open type FunctionType` 的面偏差；
   - 铸造函数本身是组合根才该拿到的东西（`sourceTerminationCapability.ts` 文件头，RFC-303）。
3. **名字不以能力类型的后缀结尾**：`…Mint` 不落进 `rfc294Gates.ts` 的 `SENSITIVE_TYPE`，它是一个函数类型别名，不是能力本身；
   能力的登记与核对不变。
4. **装配不变**：task-execution 的 `composition/sourceTermination.ts` 交入 `mintSourceTerminationEffectCapability`，结构上满足别名。

## 1. 改动

| 文件                                                         | 改动                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `modules/integration/application/ports/mrTerminalControl.ts` | 新增 `SourceTerminationCapabilityMint` 与两个 public 类型的 import     |
| `modules/integration/application/mrTerminalControlWorker.ts` | `mintCapability` 改用端口类型，删掉对 task-execution 内部文件的 import |
| `modules/integration/composition/webhookTerminalControl.ts`  | 同上                                                                   |

## 2. 读者与锁

- 两份钉着这两条内部文件对的精确清单，都改为空并留销账说明：
  - `tests/architecture/rfc376-structural-guards.test.ts`（清空时有 RFC-518 的伪造项兜底，判据双向仍成立）；
  - `tests/rfc294-architecture-preflight.test.ts` 的 `CROSS_CONTEXT_INTERNAL_DEBT`（设计门 S1：它在 `tests/architecture/` 之外，自检要求
    清单非空，照 rfc376 的写法加伪造项兜底，并钉住清单为空）；
- `counts.json`：`cross-context-internal-file-pairs` 2 → 0；
- 其余约 18 个提到这几个文件的用例由设计门逐个跑过，不受影响：rfc486 与 rfc550 读端口文件的子集断言、终态控制 worker 的四个用例（传真实的
  铸造函数）、rfc392 / rfc359 / rfc381 只把文件名当作装配图的成员名。

## 3. 行为对拍

只改类型，运行期对象不变：组合根交入的仍是同一个函数。

## 4. 测试策略

新增 `tests/rfc645-source-termination-mint-port-boundary.test.ts`：

1. integration 的全部生产文件对 task-execution 只取 `public/`（语法树判定，含类型 import）；
2. `SourceTerminationCapabilityMint` 在生产代码里声明一次，在 integration 的端口文件；两处读者从本模块端口取它；
3. 等价：编译期严格类型相等（`Equals`，tsgo 检查，放宽或收窄都会失败）；运行期按别名铸造，原有核对通过、改动 `streamRevision` 不通过；
4. 负对照：判据认得出伪造的 task-execution 内部 import。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**：与 RFC-294 plan S14 第 7 项一致（“改经 public 或 required 端口”）。
- **余项**：S14 剩 `ws/`（5 个文件、6 条待迁单例）、public 面偏差 8 条、其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：跨 context 内部文件对清零。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计改写，跑了 tsgo、架构报告、`tests/architecture/` 整目录与约 28 个相关用例。

- **S1（应修）**：第二份精确清单 `rfc294-architecture-preflight.test.ts` 的 `CROSS_CONTEXT_INTERNAL_DEBT` 也钉着这两对，且它的自检要求清单
  非空。采纳（§2）。
- **N1、N2**：§2 的读者清单当场补全；等价改用严格的类型相等判定（新用例 ③）。
- **核实为正确的**：
  - 架构报告只有 `cross-context-internal-file-pairs` 2 → 0，两条仅类型的内部边换成两条 public 边，没有值边；
  - 能力伪造启发式不受影响（别名不落进 `SENSITIVE_TYPE`，也不深入函数类型）；
  - 别名与铸造函数严格等价（单一签名、同一组声明）；
  - 落点合适（worker 在 application 层，取不到 composition；放进 task-execution 的 public 会多一个名字与一条函数类型的面偏差）。

## 8. 实现门与集中验证记录

- **集中验证**：tsgo、eslint、oxlint、prettier 无告警；工作树架构报告只有 `cross-context-internal-file-pairs` 2 → 0；选出的 202 个后端
  用例文件（含 `tests/architecture/` 整目录）2,021 例全过。
- **实现门**（派生只读 subagent，只审功能）无阻断、无应修，3 小项全部采纳：
  - §4 第 3 条改为现在的严格相等判定；
  - 新用例负对照补上 `export … from` 与动态 `import()` 两种写法；
  - 依赖面判据对 `@/` 写法也做路径归一，`@/modules/integration/../task-execution/…` 不再漏过。
- **实现门核实为正确的**：
  - 三处改动都是 `import type`，运行期对象不变，组合根交入的仍是同一个铸造函数；
  - 九种放宽或收窄的别名变体都会让严格相等判定失败；
  - 两份清单清空后自检仍双向成立；
  - 文档与代码一致。
