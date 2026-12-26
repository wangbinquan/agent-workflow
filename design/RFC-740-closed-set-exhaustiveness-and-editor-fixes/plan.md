# RFC-740 实施计划

## 1. 状态与前置

**已完成（2026-12-25）**：T1～T11 做完，已发布（`56b7d7de8`、`e2f611036`），主 CI 全绿，结论与还没有跑到的记在 `STATE.md`。proposal §4 第 16～18 条，与第 2、5、9、15 条里后来添的几处，是确认之后补的；用户 2026-12-25 答复「按建议落地」，都保留。

- 设计门通过，发现折入三份文档（2026-12-24，对话框一节同日复看过一次，见 design §9.1）。
- 用户 2026-12-25 确认 [proposal](./proposal.md) §4 的第 1～15 条与 [design](./design.md) §0.3 的三处偏离，之后才动代码。
- 不必等 RFC-739 与 RFC-731：本 RFC 不动装配根 `bootstrap/`，生产文件与它们基本不相交；相交处见 design §7.2。

一个 RFC，全部实现与用例写完之后集中验证一次。

## 2. 任务

| 编号 | 内容 | 依赖 | 做完的样子 | 状态 |
| --- | --- | --- | --- | --- |
| **RFC-740-T1** | 三件套；登记 `design/plan.md` 索引与 `STATE.md`；设计门；用户确认 | — | §1 的两条满足 | 完成 |
| **RFC-740-T2** | F2 连线（design §1）：端口策略表，规划器、拖线、改名、对话框、边检查器、创作权的原因；用例 | T1 | 四种节点三处可用；策略只有一处 | 完成 |
| **RFC-740-T3** | F3 资源包（design §2）：按可打包类型穷尽的落点表，按钮、提示、复用行、译文；用例 | T1 | 能力模板的四处变化；六类不变 | 完成 |
| **RFC-740-T4** | F4 任务引擎（design §3）：一个选择函数，shared 的派发函数写成穷尽；用例；新用例文件进批池清单（同一笔提交） | T1 | 创建与运行时共用一份 | 完成 |
| **RFC-740-T5** | F5 材料构建器（design §4）：穷尽表与 `getRuntimeDriver` 的判断**同批改**；用例 | T1 | 两处都由 `RuntimeKind` 把守 | 完成 |
| **RFC-740-T6** | F6 维护载荷（design §5）：穷尽表；用例；`docs/code-map.md` 一行 | T1 | `payloadFor` 只剩查表 | 完成 |
| **RFC-740-T7** | F7 实时消息（design §6）：规则键必填、`NO_REFRESH`、三种评论消息的规则、多文档评审其余文档的轮询、频道表五处穷尽检查；用例 | T1 | 加一种消息，前端的表都编译不过；按种类分派的五个频道，后端也编译不过 | 完成 |
| **RFC-740-T8** | 文档：§4.3 除 `docs/code-map.md` 一行（归 T6）之外的全部，含另记的积压；用 `bun run sync:backend-pool --check` 复核批池清单 | T2～T7 | RFC-294 与代码说法一致 | 完成 |
| **RFC-740-T9** | 集中验证（§5），临时加取值的试验，结果写进 design §8.4 | T8 | 全绿或逐条归因 | 完成 |
| **RFC-740-T10** | 实现门（独立只读检视，只审功能），修发现并复验 | T9 | 结论写进 design §9.2 | 完成 |
| **RFC-740-T11** | 发布，按确切提交跟踪 CI；索引、`STATE.md` 标 Done | T10 | CI 有结论 | 已发布（`56b7d7de8`、`e2f611036`）；主 CI 全绿，见 `STATE.md` |

## 3. 依赖与提交拆分

T2～T7 互不依赖，可以各自一笔提交，每笔自己能过类型检查。只有两处要留意：

- **T2 与 T3 都改两个译文文件**（`zh-CN.ts`、`en-US.ts`），改的段落不同；同时做时由一个人合。
- **`scripts/ci/backend-shared-pool.ts`**：T4 新建了一个后端用例文件，这份清单与它同一笔提交。

T5 不能再拆：只换表、不改 `getRuntimeDriver`，`'__proto__'` 的现有用例会红。T7 的前端与后端可以分开，合成一笔更好读。
T2～T8 全部写完才进 T9，不逐项验证。一起推送一次。直接在 `main` 上提交，没有 PR 拆分。

## 4. 要跟着改的清单

`FE` = `packages/frontend/src`，`FT` = `packages/frontend/tests`，`BT` = `packages/backend/tests`。生产文件在 design 各节末尾。

### 4.1 旧用例

| 项 | 用例 | 改什么 |
| --- | --- | --- |
| F2 | `FT/rfc354-wrapper-parameter-connections.test.ts`、`workflow-transition.test.ts`、`workflow-canvas-deletion.test.ts`、`workflow-connection-plan.test.ts` | 上下文的对象字面量补 `workflowByRef: () => null` |
| F2 | `FT/rfc199-canvas-interaction-baseline.test.ts`、`rfc270-canvas-central-guard.test.ts`、`workflow-edge-insertion.test.ts`（两处）、`connection-dialog.test.tsx` | `createWorkflowSemanticContext` 补第二个参数 |
| F2 | `FT/connection-dialog.test.tsx` | 属性 `agents` 换成 `semanticContext`，补 `targetDisabledReason={() => null}`；断言不变。既有用例都是直接以打开状态挂载，新用例另写先关后开的（design §8.1） |
| F4 | `BT/rfc243-executor-facade.test.ts`、`rfc332-task-engine-contracts.test.ts`、`rfc395-a2-task-definition.test.ts` | import 改到 `domain/taskEngineSelection`；非工作组的调用补 `workgroupConfig: null`；`rfc332` 那条的标题不再说注册表拥有这张表 |
| F4 | `BT/rfc167-dynamic-workflow-engine.test.ts`、`BT/architecture/rfc395-task-definition-boundary.test.ts` | 读源码的路径改到新文件；前者另加落库断言与改注释 |
| F5 | `BT/rfc370-agent-material-compiler.test.ts` | 未知种类的名单加 `'constructor'`（建议） |
| F6 | `BT/rfc359-ac10-maintenance-service-seam.test.ts` | 夹具记下 `slotKey` 与 `payload`，可注入设置与在途名单；旧断言不变 |
| F7 | `FT/rfc152-use-ws-invalidation.test.tsx` | 探针接受不完整的表，交给 hook 之前补齐；断言不变 |

F3 没有要改的旧用例。

### 4.2 守卫与账本

| 改什么 | 不改会红在哪里 |
| --- | --- |
| `scripts/ci/backend-shared-pool.ts`：用 `bun run sync:backend-pool` 写出，不手改。工作树里有别人没入库的用例时，用 `--tracked-only --include packages/backend/tests/rfc740-task-engine-selection.test.ts`，写完看差异只有自己的行。差异有三行：`rfc740-task-engine-selection` 进了只读的共用批池（798 → 799）；`rfc359-ac10-maintenance-service-seam` 离开 SQLite 应用批池（1472 → 1471）与不用 PostgreSQL 的那份子集（638 → 637），因为新用例直接换掉日志的输出口，此后单独跑 | `BT/architecture/rfc629-ci-optimization-invariants.test.ts` 重算全部批池 |
| `architecture/commons-manifest.json` 的 `port-derivers-declaredports`：说明补一句“输入端口策略也在此文件” | 不会红，是说明文字 |
| 新文件名不含 `architecture`、`boundary`、`ratchet`、`lock`、`guard`、`invariants` 等守卫字样 | 含了就要登记进 `architecture/guard-manifest.json`，否则 `BT/architecture/rfc317-architecture-ledgers.test.ts` 红 |

### 4.3 文档

| 文件 | 改什么 |
| --- | --- |
| RFC-294 `plan.md` §9.1、§9.2，`design.md` §5、§17.2 | 见 design §10 |
| `docs/audit-backlog.md` | 末尾“连接对话框”“能力模板的打开按钮”两条标已修；引用 `useWorkflowSync.ts:73-75` 的一处改指规则表里的键；另记下面二十条 |
| `design/ux-functional-audit-2026-07-16.md` | `review.comment_updated` 没有消费者的那一条注明已由本 RFC 修，看不到任务的评审者仍靠 8 秒轮询 |
| `architecture/commons-manifest.json` | 见 §4.2 |
| `docs/code-map.md` | “加一个定时或维护作业”一行补上载荷的两处；只改这一行，不对整份文件跑格式化 |
| `docs/resource-packages.md` | 导出接口写着“八条”，实际七条，第七条是 `capability-templates` |

`docs/audit-backlog.md` 起草时有别人未提交的修改：原样保留，提交前逐段核对差异。

**另记 `docs/audit-backlog.md` 的二十条**（都不在本 RFC 里做）。

起草与实现时看到的四条：

1. 命令行 `package export` 的类型名单只有六类，导不出能力模板；注释说它“没有 bundle ops”，已与 `packages/shared/src/schemas/resourceAcl.ts` 不符。
2. 从旧库转来、已经批准过的动态工作流，`engine_kind` 是 `dag`，本机新建的同类任务是 `dw-generate`。运行分析只对后者取图定义，前者生成的节点会归到“未归属”。只是读码得出，没有用真实数据核过。
3. 任务列表对 `employee-case.changed` 不刷新。案例行何时改变、有没有别的消息带着它刷新，没有核实。
4. 任务页的集中回答面板对 `clarify.draft.updated` 不刷新，别人存的草稿要等别的刷新才看得到。

实现门与复看查出的十二条，按积压里的标题列；前十一条是什么、为什么不在这里修见 design §9.2：

5. 澄清页：任务结束或工作组关闭澄清后，页面仍显示这一轮在等回答
6. 工作流被授权给正在编辑的人时，他的工作流清单不刷新
7. 连线：端口叫 `questions` 或 `answers` 时，编辑器按名字拒绝，后端却接受
8. 连接对话框：手填的参数名与扇出包装器往外交的输出同名时，聚合器的输出边被删掉
9. 边检查器：没有脚本创作权的人能给交给脚本的包装器参数改名，保存时才被拒
10. 中文界面里，连线不成的原因是英文句子
11. 连接对话框：重连扇出包装器自己的出口边，会多出一条包装器连到自己的边
12. 画布：选中的边在别处被删掉后，仍画在画布上
13. 评审页：正在改的评论在别处被删掉后，键盘快捷键一直不起作用
14. 评审页：别人的评论落在选中文字所在的段落时，选中的文字丢失
15. 归档评语的选择器：后台重取失败时，整个选择器被错误提示替换
16. RFC-740 有几处判断没有用例守着

验证时碰到的两条，都不是本 RFC 引起的（design §8.4“归了因、没有改的红”）：

17. `rfc632-ci-parallel-and-acceleration` 的一例贴着自己的 15 秒上限
18. 前端 `tasks-list-surgery` 的“离开任务页”一例偶发红

核对第 5 条时查出的两条工作组旧缺陷，与本 RFC 无关，都实跑复现、未处置：

19. 工作组里预算允许的最后一次反问，一建好就被撤掉，人答不到
20. 自由协作的工作组里，成员在消息轮提的反问不会让任务停下，任务照常结束、问题随之被撤

## 5. 验证

写完全部代码与用例之后集中做一次，结果在 design §8.4；与下面不同的地方写在本节末尾：

- **静态**：四个包的类型检查；`lint`（`--max-warnings 0`，对话框里 effect 的依赖数组最容易触发）；格式检查。
- **前端与共享包**：全部用例。
- **后端**：design §8 列出的新旧用例，SQLite 与 PostgreSQL 各一次；另跑会真的创建维护服务的几条。
- **守卫全集**：`packages/backend/tests/architecture/` 整个目录，加三份语料守卫名单。
- **黄金语句**：全部录制用例，两个引擎；不应有任何重录。
- **端到端**：画布与导入相关的
  `e2e/canvas-connection-dialog.spec.ts`、`e2e/canvas-wrapper-membership.spec.ts`、`e2e/workflow-editor.spec.ts`、`e2e/rfc319-canvas-editing-ops.spec.ts`、`e2e/rfc319-canvas-inspectors.spec.ts`、
  `e2e/rfc319-workflow-inspector-and-packages.spec.ts`、`e2e/config-package-import.spec.ts`、`e2e/rfc319-resource-management-rest.spec.ts`、`e2e/rfc319-workgroup-launch-and-config.spec.ts`、`e2e/rfc319-workflow-entries-and-shell-prefs.spec.ts`。
  其中有只在夜跑里跑的，发布后看一次夜跑。
- **临时加取值的试验**（AC-14）与**种回缺陷的试验**（design §8.4）：在仓库外的副本里做，不动共用的工作树。
- **界面对齐**：连接对话框、边检查器、导入报告各看一眼，与代理、工作流页面并排比；中英文各一次。

**与计划不同的地方：**

- 后端除列出的用例外，在 SQLite 上按 CI 的命令跑了整个核心层；PostgreSQL 上只跑了改动的用例文件与黄金语句，整层以 CI 为准。
- 端到端的十个规格、PostgreSQL 与临时加取值的试验，只在实现门之前的候选上跑过，修完意见之后没有重跑。
- 界面对齐由实现门的走查做：按钮尺寸与颜色同代理、工作流页面比过，中英文各一次；没有看深色主题、窄屏与 webkit。
- 只在夜跑里跑的端到端规格，发布后还要看一次夜跑。
- 连接对话框最后一批修改（“复用”只认选中的输入，手填的名字只跟到用户亲手换过去的目标）之后，跑了对话框的 230 例与一遍前端全量，没有在构建出来的程序上再走，端到端与后端也没有重跑。

## 6. 验收清单

勾上的都有用例或试验为证，结果见 design §8.4。

- [x] AC-1：对话框能连到脚本、代码平台调用、工作组调用，扇出包装器的输出也能。
- [x] AC-2：工作流调用从声明的输入里选，普通连线时，有别的输入就不默认落在保留名上；列不出或没有声明时写明原因、不能提交；作来源时列得出输出。
- [x] AC-3：边上能插入三种节点；旧边目标是四种之一时也能插入。工作流调用要求旧端口名在声明里，列不出、没有声明任何输入、旧端口名没有声明，各写明原因。旧边有一端的端口叫 `questions` 这类保留名时仍不能插入，与改动前相同（proposal §4 第 5 条）。
- [x] AC-4：四种节点的入边改名真的生效，约束与原因都对。
- [x] AC-5：没有创作权时三处都不可点，写明缺哪个权限；对话框不能提交时不显示成功的样式。
- [x] AC-6：换选目标不带走封闭的端口名，再选已选中的目标什么都不变；更新不冲掉用户的选择，没动过的部分跟着边在别处的变化走，在目标一侧选过之后留在当时的节点；复用着的输入没了就回到“新增输入”，不顶别的边；手填的名字只跟到用户亲手换过去的目标，在那里被占用就让位；重新打开不带上一次的端口、名字与“新增 / 复用”；默认名不顶掉扇出包装器上别人接好的参数与往外交的输出，也避开保留名；重连时默认等于原边的两端，原来的输入上还接着别的边也一样，别的边与先后次序都不变（评审仍替换，跨扇出边界时会顶掉别人就让位、换上的边排到末尾，目标端口过期时取默认值）；边已经不在了就不能提交，并写明原因。
- [x] AC-7：能力模板没有“打开”按钮、不承诺打开、有译名、复用时写出名字；六类不变。
- [x] AC-8：引擎选择只有一个函数，结果逐格相同；批准不改 `engine_kind`。
- [x] AC-9：材料构建器是穷尽的表，认不出的种类报同一句错。
- [x] AC-10：维护载荷是穷尽的表，逐字段相等，设置热生效。
- [x] AC-11：任务里的评审新增、修改、删除评论后别的标签页立刻刷新，多文档评审停在哪一份上都一样；没有任务实时连接的评审者最多 8 秒后看到。
- [x] AC-12：12 张规则表键键有答案；17 个“不刷新”确实不刷新；表外的仍忽略。
- [x] AC-13：频道五处有穷尽检查，收件人与今天相同。
- [x] AC-14：临时加取值，类型检查在指出的位置报错，结果已记录。
- [x] AC-15：拖线、SQL、接口与消息格式不变，黄金语句没有重录。
- [x] 发布后的 CI：run 51895189079（`e2f611036`）全绿，含迁移层八片与三个系统的端到端；同一次推送触发的 windows-platform、visual-regression-nightly、maintenance-soak-nightly 也通过。明细在 `STATE.md`。
- [x] 发布后的一次夜跑：定时夜跑实际要晚五到八个小时才触发，手动派的 e2e-full-nightly（run 51900722774，`6d301c820`，Linux，Chromium）四片全绿：1132 例一次通过、1 例重试才过、65 例跳过；重试才过的是登记过的 `rfc703-workflow-evaluations.spec.ts:184`。记在 `STATE.md`。
- [x] 用户过目（2026-12-25 答复「按建议落地」，都保留）proposal §4 第 16～18 条，与第 2、5、9、15 条里后来添的几处：保留名不作默认，补写的几种插不了的情形，边在别处变化时哪些跟着变、“复用”与手填名字的几句，默认名的两处细化。
