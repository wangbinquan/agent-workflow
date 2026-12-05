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

- `tests/architecture/rfc376-structural-guards.test.ts` 钉着这两条内部文件对，改为空；
- `counts.json`：`cross-context-internal-file-pairs` 2 → 0；
- 其余按名字与路径 grep（约 18 个用例提到这几个文件），实现时逐条核，列入 §8。

## 3. 行为对拍

只改类型，运行期对象不变：组合根交入的仍是同一个函数。

## 4. 测试策略

新增 `tests/rfc645-source-termination-mint-port-boundary.test.ts`：

1. integration 的全部生产文件对 task-execution 只取 `public/`（语法树判定，含类型 import）；
2. `SourceTerminationCapabilityMint` 在生产代码里声明一次，在 integration 的端口文件；两处读者从本模块端口取它；
3. 编译期对拍：task-execution 的铸造函数能赋给这个别名（用例里一行赋值，tsgo 检查）；
4. 负对照：判据认得出伪造的 task-execution 内部 import。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**：与 RFC-294 plan S14 第 7 项一致（“改经 public 或 required 端口”）。
- **余项**：S14 剩 `ws/`（5 个文件、6 条待迁单例）、public 面偏差 8 条、其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：跨 context 内部文件对清零。
- **留下**：见 §5。
