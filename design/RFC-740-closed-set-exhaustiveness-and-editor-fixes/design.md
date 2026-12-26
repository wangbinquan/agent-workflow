# RFC-740 设计

**路径约定**：`SH` = `packages/shared/src`，`FE` = `packages/frontend/src`，`BE` = `packages/backend/src`，`TE` = `BE/modules/task-execution`，`RM` = `BE/modules/runtime-management`，`FT` = `packages/frontend/tests`，`BT` = `packages/backend/tests`；其余从仓库根写起。
“今天”“改动前”指本 RFC 的代码入库之前的主干（`ed137ac90`）。带行号的引用指改动前的代码，以起草时的提交 `81742f7fc` 为准；讲改后的地方只写文件与标识符。代码块与上库的源码一致，省去了部分注释与不相干的行。

## 0. 本次裁定与 RFC-294 对齐

### 0.1 每项落在哪里

| 项 | 归属 | 层 | 改什么 |
| --- | --- | --- | --- |
| F2 | 闭集与端口表归 `packages/shared`；连线规则归前端 | shared 的纯规则；前端 `lib/`、`hooks/`、画布组件 | 输入端口策略一张表，三处界面共用 |
| F3 | 前端（路由与查询键只有前端知道） | 前端 `lib/` | 可打包类型的落点一张表 |
| F4 | task-execution；派发函数在 shared | `domain/` | 选择规则一个函数 |
| F5 | runtime-management | `infrastructure/local/`、`infrastructure/drivers/` | 材料构建器一张穷尽的表 |
| F6 | platform（后台维护） | `platform/background/` | 载荷一张穷尽的表 |
| F7 | 消息的闭集归 shared；刷新规则归前端；收件判定归 runtime-management 的实时频道 | 前端 `hooks/`；`infrastructure/` | 规则键必填；缺省分支加穷尽检查 |

规则出自 RFC-294 [proposal](../RFC-294-backend-layered-target-architecture/proposal.md) §6 的 C17、C18 与 [design](../RFC-294-backend-layered-target-architecture/design.md) §17.1：两端都用的表放 shared，只有一个模块用的放那个模块。不新增跨模块的 import、端口、门面或公开合同，不改接口、消息格式与 SQL。

### 0.2 承担的演进与留下的债

**承担**：plan §9.1 的第 2～7 项；design §17.2“表外已知的薄弱处”里对应的几格。

**留下**：

- 旧库转换代码里冻结的第三份引擎推导（`TE/infrastructure/migration/task/subject.ts:31-42`），是它自己的转换合同，不并入。
- 按工作组模式的其他判断，归 plan §9.2“第四种任务引擎”。其中直接比较“是不是动态工作流”的，后端有九处，都在 `TE`：
  `domain/taskSubject.ts`、`infrastructure/executionOutcome.ts`、两条启动臂 `application/launch/taskLaunchArms.ts` 与 `childTaskLaunch.ts` 各一处；
  `engine/task/workgroup/workgroupTurns.ts` 两处（回合制引擎不收动态工作流）；`application/workgroup/taskRoomCommands.ts` 三处（批准、另存、去掉最后一个真人成员）。
  后端之外另有九处：`SH/schemas/workgroup.ts` 与 `SH/schemas/intentChangeset.ts` 各一处（动态工作流不许有真人成员）；前端 `lib/workgroup-form.ts` 两处，`components/observability/RoundsCard.tsx`、`components/workgroup/WorkgroupForm.tsx`、`routes/workgroups.detail.tsx`、`routes/tasks.detail.tsx`、`routes/workgroups.tsx` 各一处。
  它们都只问“是不是这一种”，是 C17 允许的窄化，本 RFC 不改；加模式的人仍要逐处看一遍。
  另有一批按 `leader_worker` / `free_collab` 区分的比较，管的是两种回合制模式之间的差别，与选引擎无关，不在这里逐条列。
  加模式时用 `/usr/bin/grep -rnE "'(leader_worker|free_collab|dynamic_workflow)'"` 对三个包的 `src` 重查一遍。
- 材料构建器与驱动合成一处注册，归 plan §9.2“第三种运行时”。
- 维护作业的载荷由 owner 给出，归 plan §9.2“新增维护作业”。F6 只是在那之前的等价穷尽化，不算它做完。
- 工作流校验器按节点种类的分支不动。

### 0.3 偏离项（用户 2026-12-25 已确认）

1. **两个实时频道的缺省分支不是拒绝**（C17 说“缺省只能是显式的拒绝”）。`workflows` 频道对表外的消息按工作流可见性判断，运行观测频道放行，本 RFC 保持不变。
   理由：C17 要防的是新种类悄悄落进缺省分支，加了穷尽检查之后这已经编译不过；缺省分支只在运行时遇到表外的消息才走到，而这两个频道的消息都由同一进程里带类型的主题发布，只有强制转换才造得出表外的。改成拒绝，产品里没有区别，却要在“行为不变”里开一个例外。
   用户若要求五处一致：把两处改成 `return false`，§8 对应的两条断言跟着改。
2. **认不出的工作组模式仍交给回合制引擎**，不是当场拒绝。今天就是这样：该引擎会以自己的配置诊断报错，说得比选择函数清楚。旧库转来的行可能有这种值；改成拒绝会改变它们的报错。闭集之内的三种模式都有显式的分支。
3. **输入端口策略放在端口表旁边，不放进节点种类的行为表**。plan §9.2 第一行把它列为行为表将来的一个维度；同一份 plan 的 §9.1 第 2 项给的位置是 `packages/shared/src/nodePorts.ts`。取后者：它解释的正是端口表里 `dataInputs` 为空是什么意思，两张表要一起改；行为表现有的三维都是运行时行为，读它的人不看端口。取值也比 plan 写的三个多一个 `none`（没有输入）。做完在 plan §9.2 注明，免得以后再做一份。

### 0.4 其他裁定

- F2：没有亲手选过的，就不该替换别人的边。封闭端口的默认选择先避开已接线的；从扇出包装器外接到里面时，默认名避开包装器上别的来源占用的参数名与往外交的输出名；重连的边留在自己的输入上时，不动那里别的边（§1.6）。声明的输入全都接了线时没有可避的，由预览写明替换哪条边。
- F2：编辑器按名字把 `questions` 等三个名字当作反问通道的端口，普通连线不收，这条判断不放宽；对话框给新输入取的默认名一律避开它们；从声明的输入里选默认值时，普通连线避开，跨扇出边界的不避（§1.6）。
- F2：新放开的三处入口在没有创作权时保持不可点并说明原因，与面板今天的做法一致。与创作权有关的界面只做这一件。
- F2：对话框里只存用户亲手选过、填过的东西，其余从画布的现状当场推导；每次打开清空（§1.6）。
- F3：没有页面就不显示按钮，不跳“最接近的列表页”。没有哪一页列着能力模板；`FE/components/observability/CapabilityName.tsx:22-60` 已有同样的做法，没有页面就不给链接。
  RFC-271 的 AC-13（`design/RFC-271-resource-config-package/proposal.md:290`，“类型与当前页不符 → 自动跳转”）写于六类时期，对没有页面的类型不适用；有页面的六类仍按它，用例见 §8.2“类型不符且有页面：真的跳转”。
- F4：取代 RFC-332 design §5.2 的一句，“`resolveTaskEngine` 的 current truth table 原样迁入 registry”（`design/RFC-332-task-engine-decomposition/design.md:268`）。真值表改放 `TE/domain/`，因为创建一侧也在 domain，不能向外取 `engine/`。
  注册表的三个键、动态工作流进入执行阶段后走 `dag`、认不出的键可见地失败（同一 RFC 的 D6）都不变。
- F7：补 `review.comment_updated` 的规则，单列为 proposal §4 第 14 条，不混在“无变化”里；多文档评审其余文档的评论是第 17 条。

## 1. F2 连线：输入端口策略一处

### 1.1 今天的代码

“目标节点接受什么输入端口”写在三处，互不一致：

| 界面 | 位置 | 认得哪些 |
| --- | --- | --- |
| 拖线 | `FE/components/canvas/dropTarget.ts:91-103` 的 `namedInputDropPolicy` | agent-single、call-workgroup、script、code-host-call 可新增或复用；output 只新增 |
| 对话框、插入步骤 | `FE/lib/workflow-connection-plan.ts:456-489` 的 `genericCompatibility` | agent-single、output、三种 wrapper 恒兼容；其余去查声明的端口，查不到就是 `unknown` |
| 边检查器改名 | `FE/lib/workflow-transition.ts:89-95` 的“能不能改”，`:440`、`:446`、`:471` 的“怎样改” | agent-single、output、三种 wrapper |

端口表 `SH/nodePorts.ts` 的 `PORT_DERIVERS` 已按节点种类穷尽，但 `dataInputs` 为空有几种含义，表里分不出来：

- script、code-host-call、call-workgroup：输入按边命名，任意名字都行，所以不声明；
- call-workflow：输入来自子工作流的 `inputs[]`，是封闭的，要靠第四个参数里的 resolver 才取得到（`nodePorts.ts:372-374` 取不到就返回空）。`genericCompatibility` 只传三个参数（`:475`），于是永远是空的；
- review：固定端口，另有常量；clarify 一族：系统端口，归另一组。

对话框要求 `compatible` 才能提交（`FE/components/workflow-editor/ConnectionDialog.tsx:364`），插入步骤的入边与出边也要求（`workflow-connection-plan.ts:1216`、`:1244-1247`），`unknown` 一律通不过。拖线只看 `plan.ok`，不看兼容性，所以一直能用。
**例外**：来源在扇出包装器外、目标是它的直接成员时走另一条规划（`planFanoutBoundaryInput`），只看外侧来源。这四种节点放在扇出里，后端一律报硬错误，本 RFC 不碰那条规划。

后端的判断是前端要对齐的权威（`BE/modules/resource-catalog/domain/workflowValidator.ts:932-979`）：review 只收 `__review_input__`；call-workflow 只收子工作流声明的名字，**只比名字、不比类型**，解析不到时降为警告；其余种类任意名字都行。

同源的另外两处：

- call-workflow 作来源且还没有出边时，对话框的来源列表是空的：`ConnectionDialog.tsx:58-73` 的 `portNames` 同样没有 resolver。
- 对话框把评审的固定端口名写进状态（`:287-292`），换选别的目标时名字被带过去（`:299-304` 只要不重名就保留）。

### 1.2 策略表（`SH/nodePorts.ts`，紧挨 `PORT_DERIVERS` 之后）

```ts
/**
 * Who decides the names of a node's input ports. An empty `declaredPorts().dataInputs` does not say it: it may mean
 * "any name is fine" or "the declaration was not resolved this time".
 *  - 'edge-named': the inbound edge's target.portName IS the port; any name is legal;
 *  - 'declared'  : a closed set that comes from a declaration; unresolved means unknown;
 *  - 'fixed'     : ports the framework prescribes;
 *  - 'none'      : takes no input.
 */
export type InputPortPolicy = 'edge-named' | 'declared' | 'fixed' | 'none'

const INPUT_PORT_POLICY = {
  'agent-single': 'edge-named',
  input: 'none',
  output: 'edge-named',
  'wrapper-git': 'edge-named',
  'wrapper-loop': 'edge-named',
  'wrapper-fanout': 'edge-named',
  review: 'fixed',
  clarify: 'fixed',
  'clarify-cross-agent': 'fixed',
  'call-workflow': 'declared',
  'call-workgroup': 'edge-named',
  script: 'edge-named',
  'code-host-call': 'edge-named',
  'code-round': 'none',
} as const satisfies Record<NodeKind, InputPortPolicy>

/** The node kinds of one policy: a surface with its own rule for them keeps that table exhaustive too. */
export type NodeKindWithInputPolicy<P extends InputPortPolicy> = {
  [K in NodeKind]: (typeof INPUT_PORT_POLICY)[K] extends P ? K : never
}[NodeKind]

/** An unknown kind in a damaged or outdated snapshot is 'none', as tolerant as `declaredPorts`. */
export function inputPortPolicyOf(kind: string): InputPortPolicy {
  return Object.hasOwn(INPUT_PORT_POLICY, kind) ? INPUT_PORT_POLICY[kind as NodeKind] : 'none'
}
```

常量不导出，生产里只有函数与类型用它。`SH/index.ts` 已整份转出 `nodePorts`。

### 1.3 规划器（`FE/lib/workflow-connection-plan.ts`）

上下文带上子工作流的 resolver，必填（C18，漏传正是本缺陷的成因）：

```ts
export interface WorkflowSemanticContext {
  agentsByName: Readonly<Record<string, PortLookupAgent | undefined>>
  inventoryRevision: string
  workflowByRef: WorkflowByRef
}
export function createWorkflowSemanticContext(
  agents: readonly (PortLookupAgent & { name: string; id: string })[],
  workflowByRef: WorkflowByRef,
): WorkflowSemanticContext
```

原来的第二个可选参数 `inventoryRevision` 没有调用者传，直接换掉。它仍只由代理清单推出：清单一刷新就让对话框里的计划作废没有好处（`workflow-transition.ts:285`），子工作流接线之后也随时会变，最后由后端校验。

```ts
export function portsInContext(
  node: WorkflowNode, definition: WorkflowDefinition, context: WorkflowSemanticContext,
): DeclaredPorts {
  return declaredPorts(node, definition, context.agentsByName, { workflowByRef: context.workflowByRef })
}

/** How each 'declared' kind tells whether its declaration was resolved. */
const DECLARATION_RESOLVED: Record<
  NodeKindWithInputPolicy<'declared'>,
  (node: WorkflowNode, context: WorkflowSemanticContext) => boolean
> = {
  'call-workflow': (node, context) => {
    const child = context.workflowByRef(callWorkflowSelector(node))
    return child !== null && child !== 'forbidden'
  },
}

/** The fixed ports an ordinary connection may land on. The clarify kinds have none: their system ports are wired by typed channel requests. */
const FIXED_INPUT_PORTS: Record<NodeKindWithInputPolicy<'fixed'>, readonly string[]> = {
  review: [REVIEW_INPUT_PORT_NAME],
  clarify: [],
  'clarify-cross-agent': [],
}

/** 'open': any name; 'unresolved': closed, but the declaration is not at hand; an array: the closed names. */
export type InputPortChoices = 'open' | 'unresolved' | readonly string[]

export function inputPortChoices(
  node: WorkflowNode, definition: WorkflowDefinition, context: WorkflowSemanticContext,
): InputPortChoices {
  switch (inputPortPolicyOf(node.kind)) {
    case 'edge-named':
      return 'open'
    case 'declared': {
      const resolved = DECLARATION_RESOLVED[node.kind as NodeKindWithInputPolicy<'declared'>]
      if (!resolved(node, context)) return 'unresolved'
      return portsInContext(node, definition, context).dataInputs.map((port) => port.name)
    }
    case 'fixed':
      return FIXED_INPUT_PORTS[node.kind as NodeKindWithInputPolicy<'fixed'>]
    case 'none':
      return []
  }
}

/** Default among closed ports: free and same-named, then the first free, then same-named, then the first. */
export function preferredClosedPort(
  names: readonly string[], wired: readonly string[], desired: string,
): string | undefined {
  const free = names.filter((name) => !wired.includes(name))
  if (free.includes(desired)) return desired
  return free[0] ?? (names.includes(desired) ? desired : names[0])
}

function genericCompatibility(
  definition: WorkflowDefinition, targetNode: WorkflowNode, targetPortName: string,
  context: WorkflowSemanticContext,
): ConnectionCompatibility {
  const choices = inputPortChoices(targetNode, definition, context)
  if (choices === 'open') return 'compatible'
  if (choices === 'unresolved') return 'unknown'
  return choices.includes(targetPortName) ? 'compatible' : 'incompatible'
}

const ACCEPTS_GENERIC_INBOUND: Record<InputPortPolicy, boolean> = {
  'edge-named': true, declared: true, fixed: false, none: false,
}
```

- **不保留原来的类型比较**（`:479-488`）。call-workflow 端口上的 `kind` 是启动表单的输入种类（`text`、`files`……），不是端口类型（`list<path<*>>` 之类）。只接上 resolver 而留着比较，会把合法的连接判成不兼容。后端只比名字，前端照做。
- `targetCompatibility` 保留 review 一支，删掉后面的名单，直接返回 `genericCompatibility(...)`。
- `planGenericConnection` 的名单（`:599-603`）换成 `!ACCEPTS_GENERIC_INBOUND[inputPortPolicyOf(targetNode.kind)]` 时拒绝；review 在它前面已经返回。
- 其余几处 `declaredPorts(...)`（`:540`、`:863`、`:1075`、`:1160-1161`、`:1227`）改走 `portsInContext`。call-workflow 的输出不带类型，这几处的判定不变。

### 1.4 拖线（`FE/components/canvas/dropTarget.ts`）

函数名与四个调用点不变，里面换成按“按边命名”的种类穷尽的表：

```ts
/** How a card body takes a new input; null: the body is no drop target (a wrapper's parameters land on its handles). */
const CARD_BODY_DROP: Record<NodeKindWithInputPolicy<'edge-named'>, NamedInputDropPolicy | null> = {
  'agent-single': 'new-or-reuse',
  'call-workgroup': 'new-or-reuse',
  script: 'new-or-reuse',
  'code-host-call': 'new-or-reuse',
  output: 'new-only',
  'wrapper-git': null,
  'wrapper-loop': null,
  'wrapper-fanout': null,
}
export function namedInputDropPolicy(kind: string): NamedInputDropPolicy | null {
  return Object.hasOwn(CARD_BODY_DROP, kind)
    ? CARD_BODY_DROP[kind as keyof typeof CARD_BODY_DROP]
    : null
}
```

不写成“按边命名就给可复用，output 除外”：那样新增一种只许新增的节点，会悄悄得到复用。注释随之拆开：“名字由谁决定”的理由移到策略表，“output 为什么只新增”留在这里。

### 1.5 改名与应用连线（`FE/lib/workflow-transition.ts`）

**改名**：

```ts
/** Why an edge's target port cannot be renamed; null when it can. The inspector picks its text by it. */
export type EdgeTargetPortRenameBlock = 'fixed' | 'declaration-unresolved'

export function edgeTargetPortRenameBlock(
  definition: WorkflowDefinition, edge: WorkflowEdge, context: WorkflowSemanticContext,
): EdgeTargetPortRenameBlock | null {
  // …目标不存在、包装器的边界边、系统端口：照旧，返回 'fixed'
  switch (inputPortPolicyOf(targetNode.kind)) {
    case 'edge-named':
      return null
    case 'declared':
      return inputPortChoices(targetNode, definition, context) === 'unresolved'
        ? 'declaration-unresolved'
        : null
    case 'fixed':
    case 'none':
      return 'fixed'
  }
}

type TargetPortRenameScope = 'this-edge' | 'whole-port' | 'wrapper-parameter'
const EDGE_NAMED_RENAME_SCOPE: Record<NodeKindWithInputPolicy<'edge-named'>, TargetPortRenameScope> = {
  'agent-single': 'this-edge',
  'call-workgroup': 'this-edge',
  script: 'this-edge',
  'code-host-call': 'this-edge',
  output: 'whole-port',
  'wrapper-git': 'wrapper-parameter',
  'wrapper-loop': 'wrapper-parameter',
  'wrapper-fanout': 'wrapper-parameter',
}

/** Only for a renameable target, whose policy is 'edge-named' or 'declared'. */
function targetPortRenameScope(kind: string): TargetPortRenameScope {
  return inputPortPolicyOf(kind) === 'edge-named'
    ? EDGE_NAMED_RENAME_SCOPE[kind as NodeKindWithInputPolicy<'edge-named'>]
    : 'this-edge'
}
```

- `isEdgeTargetPortRenameable` 变成“原因为 null”。
- 执行时先查：`inputPortChoices` 是数组且不含新名字，返回 `edge-target-port-rename-blocked`，零改动。
- 今天三段“怎样改”的代码原样挂到三个 scope 上，写成按 scope 的 `switch`，`default` 里用 `const _exhaustive: never = scope` 做穷尽检查，不写“其余都按包装器参数”；`declared` 种类用 `this-edge`。
  **只放开“能不能改”而不补“怎样改”会留下新缺陷**：今天的三个分支都不命中时返回一个内容没变的新对象，检查器按引用判断，会当成改好了，还多出一步空的撤销。
- `disappearedOutputPorts` **不传 resolver**，注释写明。不传时 call-workflow 在这里没有声明输出，也就没有“消失的输出”，它的下游边都留着，对不上的由校验指出。传了之后，把节点换到另一个子工作流、或换到一个解析不到的，新子工作流没有声明的那些输出的下游边会被悄悄剪掉。无关的编辑不受影响：改前改后用的是同一份上下文，两边算出的端口相同。

**应用连线时，留在原输入上的边留在原位**：

```ts
/** Added edges that replace themselves on the input they already land on. */
function edgesKeepingTheirInput(
  previous: WorkflowDefinition, plan: SuccessfulConnectionPlan,
): Set<string>

/**
 * The order of `edges` is data: a task joins the values of an input fed by several edges in that
 * order. An edge that keeps its input therefore keeps its place; any other added edge brings the
 * newest value and goes last.
 */
function withAddedEdges(
  previous: WorkflowDefinition, surviving: readonly WorkflowEdge[],
  added: readonly WorkflowEdge[], keepingInput: ReadonlySet<string>,
): WorkflowEdge[]
```

- 新加的边与同一次规划删掉的某条边 id 相同，且落在同一个目标节点的同一个输入上，就放回那条边原来的位置。其余新加的边排在最后：换了输入或节点的、跨扇出边界新生成的两条、普通的新连线都是。
- 理由：一个输入可以由几条边一起喂，任务按 `edges` 的次序把几份内容拼起来（`TE/application/nodeInputs.ts` 的 `grouped`）。追加到末尾，什么都没改的重连也会改变任务读到的内容。
- 这样的边也跳过输出节点的重名处理。那一步是给新增的端口用的，会把两条边共用的 `report` 当成重名，改成 `report_2`。

### 1.6 对话框（`FE/components/workflow-editor/ConnectionDialog.tsx`）

属性 `agents` 换成必填的 `semanticContext`，不再自建上下文；新增必填的 `targetDisabledReason: (kind: string) => string | null`（§1.8）。重连时，`sourcePortName`、`initialTargetNodeId`、`initialTargetPortName` 是那条边**现在**的两端，边没了就是 `undefined`。

**存什么。** 只存用户在这一次打开里亲手选过、填过的东西，`null` 是“没有动过”：

```ts
interface NewNameChoice {
  /** null: given up for the default name. */
  typed: string | null
  chosenOn: string
  /** The target the user has picked since; a typed name goes along to it. */
  carriedTo: string | null
  /** Typed while another endpoint fed the wrapper parameter of this name: the preview said so. */
  replacesParameter: boolean
}

const [pickedSourcePort, setPickedSourcePort] = useState<string | null>(null)
const [pickedTargetNodeId, setPickedTargetNodeId] = useState<string | null>(null)
const [chosenMode, setChosenMode] = useState<TargetMode>('new')
// null: untouched, a reconnected edge keeps its name.
const [newName, setNewName] = useState<NewNameChoice | null>(null)
const [pickedPortName, setPickedPortName] = useState<string | null>(null)
const [typedFanoutKind, setTypedFanoutKind] = useState<{ port: string; kind: string } | null>(null)
const [fanoutRole, setFanoutRole] = useState<FanoutRole>('shard')
```

其余都从画布的现状当场推导。另记三样，都不是选择：`shownTargetNodeId`，上次显示的目标节点，下一次新连接从它开始（只由它所属的那一次打开更新，见“每次打开都清空”）；`lastOpeningKey`，这一次打开的键；`lastGraph`，重连时最后一份还含着那条边的定义与它的两端。

**边已经不在了**（proposal §4 第 18 条）：

```ts
const edgeGone =
  props.replaceEdgeId !== undefined &&
  !props.definition.edges.some((edge) => edge.id === props.replaceEdgeId)
const shownGraph = edgeGone ? lastGraph : props
```

边在别处被删，或它一端的节点被删，都会让它从定义里消失。这时对话框继续显示 `lastGraph`：两端与用户的选择都不变，来源端口名没有声明也仍列得出。同时不做规划，按钮灰，不写“将替换边”，原因是 `replacedEdgeGone`，排在所有原因之前。边回到定义里，就改回用当前的定义。下文的“定义”都指 `shownGraph` 的那一份。

**两端取什么：**

```ts
const targetNodeId =
  [pickedTargetNodeId, ends?.targetNodeId ?? props.initialTargetNodeId, shownTargetNodeId].find(
    (id) => id != null && targetNodes.some((node) => node.id === id),
  ) ??
  targetNodes[0]?.id ??
  ''
const madeOnShownTarget = pickedTargetNodeId === targetNodeId

const sourcePortName =
  [pickedSourcePort, ends?.sourcePortName ?? props.sourcePortName].find(
    (name) => name != null && sourcePorts.includes(name),
  ) ??
  sourcePorts[0] ??
  ''
const desired = sourcePortName === '' ? 'input' : sourcePortName

const reuseChosen = madeOnShownTarget && chosenMode === 'reuse'
const mode: TargetMode =
  choices !== 'open' ||
  (reuseChosen && pickedPortName !== null && reusablePorts.includes(pickedPortName))
    ? 'reuse'
    : 'new'
```

- **目标节点**依次取：用户选过的、重连的边现在的目标、上次显示的、第一个可选的节点。`ends` 是重连的边现在的两端，新连接时为 `null`。
- **来源列表从含着原边的定义算**，不从去掉了原边的 `planningDefinition` 算。今天重连一条来源名没有声明的边，名字不在列表里，来源会落到第一个输出，直接提交就改了来源。
- **`choices`** 是 `inputPortChoices` 的结果；不收输入的种类（input、code-round）当作 `'open'`，沿用今天的文本框，由规划器拒绝。封闭的目标一律按“复用”规划。
- **扇出类型**：`typedFanoutKind.port` 等于当前来源端口时用手填的，否则用该端口声明的类型，再否则 `string`。

**什么时候不再跟着边走。** 重连的边在别处被改名、挪走或换了来源端口时，没有动过的部分跟着变。在目标一侧做的选择属于当时的目标节点：选输入、点“新增输入”、在端口名任意的目标上点“复用”、手填名字，都同时把当时的节点记进 `pickedTargetNodeId`，此后边被挪走也不跟过去。不然“复用”会带到新的节点上，顶掉那里一条没有人选过的边。来源端口没有选过时，仍跟着边走。
选过的节点在别处被删掉时，对话框显示的是另一个节点；这时 `madeOnShownTarget` 为假，“复用”、选过的输入与点过的“新增输入”都不算数，手填的名字也不带过去。

**“复用”只认选中的那个输入。** 端口名任意的目标上，点“复用”除了记下方式，还把当时显示的输入（列表里的第一个）记进 `pickedPortName`，与从下拉里点名一样。`mode` 要求这个输入还在当前的节点上：

- 别的边增删、列表换了次序，选中的输入不变。不然提交时顶掉的就是另一条没有人选过的边。
- 选中的输入在别处没了，回到“新增输入”，名字按没有动过时取：重连的边自己的输入，否则带过去的名字或默认名。点“复用”之前手填的名字不在这时冒出来。
- 它又回来了，这次“复用”重新生效。其间用户另填了名字或点了“新增输入”，就以后来的为准。
- 封闭的目标不走这条规则：工作流调用选过的输入不在声明里了，按下文“封闭列表的默认值”取；评审只有一个输入，那条边被删了也还是它。

**手填的名字属于哪个目标：**

```ts
/** Not to a node that is shown only because the picked one has been deleted. */
const appliesTo = (choice: NewNameChoice, nodeId: string): boolean =>
  choice.chosenOn === nodeId || choice.carriedTo === nodeId
```

- 只用在两个节点上：填它的那个（`chosenOn`），与用户之后亲手换过去的那个（`carriedTo`；换过几次，算最后一次）。
- 节点在别处被删掉、对话框换显示别的节点时，名字不跟过去，也不因为在那里重名而被清掉；节点恢复后，名字还在它上面。
- 在填它的节点与换过去的节点上，它都可能让位给默认名，条件见下文“手填的名字什么时候让位”。

**新输入的默认名**：

```ts
/** The planner refuses these names on an ordinary edge, whatever the target. */
function isChannelInputName(portName: string): boolean {
  return isStrayClarifyChannelDrop({ sourceHandle: null, targetHandle: portName })
}
function defaultInputName(takenNames: readonly string[], desired: string): string {
  return nextFreeInputPort(
    isChannelInputName(desired) ? [...takenNames, desired] : takenNames,
    desired,
  )
}

const othersParameters = useMemo(
  () =>
    boundary?.direction === 'input'
      ? planningDefinition.edges
          .filter(
            (edge) =>
              edge.target.nodeId === boundary.wrapperNodeId &&
              (edge.source.nodeId !== props.sourceNodeId ||
                edge.source.portName !== sourcePortName),
          )
          .map((edge) => edge.target.portName)
      : [],
  [boundary, planningDefinition.edges, props.sourceNodeId, sourcePortName],
)
const takenNames = [...reusablePorts, ...othersParameters]
const defaultNewName = defaultInputName(takenNames, desired)
```

默认名是来源端口的名字，被占用时加序号。算作被占用的有三类：

1. 目标已有的输入（`reusablePorts`，去掉重连的边之后算）。
2. 从扇出包装器外接进来时，别的来源端点落在包装器上的名字（`othersParameters`）。成员的输入名在这里同时是包装器的参数名，规划器会删掉包装器上同名的全部入边。算进来的既有别人喂的参数，也有成员往外交的输出。
   例：`feeder.answer → fan.items → inner.topic` 已接好，再把 `lister.items` 接到 `inner`，默认名是 `items_2`。同一来源、同一端口占用的名字可以沿用：换上的边两端相同，读它的成员不受影响。
3. 规划器在普通连线上一律不收的名字：`questions`、`__clarify_response__`、`__external_feedback__`。来源端口叫 `questions` 时默认名是 `questions_2`。

在扇出包装器里的节点上亲手填第 2 类名字，或选“复用”，与今天一样会替换，预览写明是哪条边。从包装器里往外接、目标的端口名任意时，亲手填目标已有的输入名也一样：规划器在那里总是替换，不看是“新增”还是“复用”。

**重连的边留在自己的输入上**（proposal §4 第 16 条）：

```ts
const landingReplacesOthers = (portName: string): boolean =>
  boundary?.direction === 'output'
    ? choices === 'open' && reusablePorts.includes(portName)
    : boundary?.direction === 'input' &&
      (othersParameters.includes(portName) ||
        planningDefinition.edges.some(
          (edge) =>
            edge.boundary === 'wrapper-input' &&
            edge.target.nodeId === targetNodeId &&
            edge.target.portName === portName &&
            edge.source.portName !== portName,
        ))
const ownInput = ends !== null && ends.targetNodeId === targetNodeId ? ends.targetPortName : null
const ownPortName = ownInput !== null && !landingReplacesOthers(ownInput) ? ownInput : null
```

- 显示的目标就是边自己的目标时，它原来的输入名不算被占用，默认就用它。一个输入可以由几条边一起喂，别的边接在同一个输入上不叫重名。普通连线的“新增输入”不替换别的边，所以原样提交只是把这条边换成它自己，位置也不变（§1.5）。
- **跨扇出边界时**，规划器不论哪种模式都会替换，留在原名会顶掉别的边，就让位给默认名（`landingReplacesOthers`）。这种普通边是节点挪进包装器之后留下的，校验器正是要求把它重连。
  - 往里接，三种情形让位：同名的参数由别的来源端点喂，不论交给哪个成员、有没有交出去；包装器正以这个名字往外交输出；另一个参数已经交给这个输入。旁边只有另一条普通边，或同名参数由同一来源、同一端口喂时，留在原名。
  - 往外接、目标端口名任意时，那个输入上还有别的边就让位。那条边来自同一个出口时也让位，与今天相同；留下也不会丢什么，保持原样。
- **目标是工作流调用时**，对话框总是按“复用”规划，而“复用”会替换。`staysOnDeclaredInput` 为真（目标是 `declared` 的种类，且端口就是 `ownInput`）时，对话框把那个输入上别的边从规划的删除名单与预览里去掉，往扇出外接也一样。规划重新加上的、两端完全相同的那条仍要删，不然会有两条。选另一个已接线的输入，照旧替换并写明。
- **评审不在此列**：后端只许它有一条入边，所以仍替换另一条并写明。
- **换到别的目标时**，原来的名字只在三个条件都成立时带过去（`carriedPortName`）：边自己的目标是 `edge-named` 的种类，名字在新目标上没被占用，也不是保留名。否则取默认名。换回自己的目标，又是原来的输入。

**封闭列表的默认值**：

```ts
const picked = madeOnShownTarget ? pickedPortName : null
// Across a fan-out boundary the planner takes every name.
const accepted = boundary === null ? choices.filter((name) => !isChannelInputName(name)) : choices
return (
  (picked !== null && choices.includes(picked) ? picked : undefined) ??
  (ownPortName !== null && choices.includes(ownPortName) ? ownPortName : undefined) ??
  preferredClosedPort(accepted, takenNames, sourcePortName) ??
  preferredClosedPort(choices, takenNames, sourcePortName) ??
  defaultNewName
)
```

- 依次是：用户选过的、边自己的输入、去掉保留名之后按 §1.3 的次序选、全是保留名时落在保留名上由规划器写明原因。跨扇出边界时规划器收任何名字，不跳过。
- 重连的边原来的端口已经不在声明里，走后两步。声明的输入全都接了线时，默认值会替换其中一条边，预览写明是哪条（AC-6）。
- 解析不到时没有列表可选，依次取：用户选过的、边自己的输入、`desired`。

端口名任意的目标，“复用”时就是选中的那个输入；“新增输入”时依次取：手填的名字、边自己的名字、带过去的名字、默认名：

```ts
if (mode === 'reuse') return picked ?? ''
if (newName !== null && !reuseChosen && appliesTo(newName, targetNodeId)) {
  return newName.typed ?? defaultNewName
}
return ownPortName ?? carriedPortName() ?? defaultNewName
```

**手填的名字什么时候让位**，由一个小 effect 决定：

```ts
useEffect(() => {
  setNewName((current) => {
    if (current === null || current.typed === null || !appliesTo(current, targetNodeId)) {
      return current
    }
    const { typed } = current
    const knowinglyReplaced = current.replacesParameter && current.chosenOn === targetNodeId
    const taken =
      typed !== ownPortName &&
      (reusablePorts.includes(typed) || (othersParameters.includes(typed) && !knowinglyReplaced))
    return typed === '' || taken ? defaultNameOn(targetNodeId) : current
  })
}, [othersParameters, ownPortName, reusablePorts, sourcePortName, targetNodeId])
```

- 三种情形换成默认名：名字是空的；与目标已有的输入重名；往扇出包装器里接时，与 `othersParameters` 里的名字相同，即别的来源喂的参数，或包装器往外交的输出。边自己的名字（`ownPortName`）除外。
- 例外：名字就是在当前节点上填的，填的时候 `othersParameters` 里已有它（`replacesParameter`），更新不清掉它。预览当时写明了会替换哪条边，这是用户的选择。同一个名字带到另一个节点，不算数。
- 不依赖手填的名字本身，否则一边打字一边被改写。来源端口不能省：清空名字再换来源端口，要立即取新来源的名字。
- **让了位就不再回来。** 换选到一个目标，名字在那里被占用而让位之后，再换回原来的目标，名字按没有动过时取：重连的边自己的输入，否则带过去的名字或默认名，不是先前手填的那个。因为与已有输入重名而让位的，本来就这样；因为包装器的参数或输出而让位的，与它一致。

**每次打开都清空。** 对话框一直挂在画布上，只切换 `open`；关闭时来源节点传的是空串，组件的状态会跨次保留。

- 判据是 `openingKey`：`open` 为真时由来源节点 id 与 `replaceEdgeId` 组成，否则为 `null`。每次渲染都与上一次记下的键比较，不同就记下新的键，**关闭时也要记成空**；新的键非空时，再把上面几个状态设回初值。只在非空时才记，同一个节点关掉再开，键没有变，就不会清空。
- 在渲染时比较并设状态，不用 effect：不会先画一帧旧的选择。
- 不清空的有两样，与今天一样：上次显示的目标节点，与扇出的分片 / 广播。
- 上次显示的目标节点只由它所属的那一次打开更新：`openingKey` 刚变的那一次渲染，手上还是上一次的选择，这时不写。不然上一次选过、后来被删掉又恢复的节点，会成为下一次新连接的目标。
- **只写“用户选过就优先”而不清空会造出新缺陷**：先在节点 X 上选过来源 `a` 再关掉，之后重连 `X.b → Y`，默认来源会变成 `a`，直接提交就悄悄改掉了边的来源。

**选目标与两个按钮：**

- 再选一次已经选中的目标，什么都不变。选另一个目标时，清掉选过的输入，“新增 / 复用”回到“新增”，点“新增输入”留下的那次放弃（`typed` 为 `null`）也清掉，回到“没有动过”；手填的名字带过去，记进 `carriedTo`，在新目标上被占用时由上面的 effect 让位。
- 点“新增输入”：放弃手填的名字与边自己的名字，取默认名。
- 点“复用”：端口名任意的目标切到列表里的第一个已有输入，并记下它；已经按下时再点一次，也回到第一个。目标封闭时“复用”本来就是按下的，没有别的方式可切换，再点什么都不做、什么都不存；清掉所选端口的话，重连一条接在工作流调用上的边，点一下端口就换了。

**下拉与按钮**：封闭时选项用 `choices`，解析不到时只有当前的名字且禁用，其余照旧；`choices !== 'open'` 时“新增输入”禁用。input 与 code-round 仍是“新增输入”加文本框，不会变成空的下拉框：普通连接由规划器拒绝，从扇出包装器外接进去时规划只看外侧来源（§1.1 的例外），都与今天相同。两种反问节点照旧只显示“受管反问通道”。

**提示**用现有 `<Field hint>`，**只在 `inputPortPolicyOf(targetNode.kind) === 'declared'` 时显示**：

- 第一句，解析不到：“被调工作流未选择、不可见或仍在加载，暂时列不出输入。”三种情形合一句，因为 resolver 对它们给不出区别；
- 第二句，解析到了但没有输入：“被调工作流没有声明输入。”

不能只看 `choices` 是不是空数组：两种反问节点也得到空数组，而目标列表里有它们。它们与 input、code-round 都没有这两句提示，拒绝原因由规划器给。

**拦截原因只有一个，`blockReason`**，按次序取第一个成立的：

1. 边已经不在了：“这条边已经不在了，可能已在别处删除。请关闭后重新连接。”；
2. 没有创作权（§1.8）：先看当前目标，再看重连时原来的目标；
3. 上面两句提示之一。

提交按钮、兼容性一栏的文字与 `data-tone` 都从它推：

```ts
const canSubmit = blockReason === null && plan?.ok === true && plan.compatibility === 'compatible'
const compatibilityText = blockReason ?? compatibilityLabel
const tone = blockReason !== null ? 'attention' : compatibilityTone(plan)
```

- 提交的点击处理也先看 `canSubmit`，不另写一份条件。朗读的也是 `compatibilityText`。
- 不能只换文字。颜色今天只看规划结果，而有三种情形规划判兼容、却不能提交：没有创作权时连到脚本；重连时原目标受保护；从扇出包装器外接到工作流调用而输入列不出。只换文字会得到绿色的“需要 … 权限”。
- `attention` 是已有的样式。字段下的提示照常显示：缺权限与列不出输入同时成立时，兼容性一栏写权限，字段下仍写列不出的原因。

连同 §1.8 插入步骤的一句，新增四个键，放在 `editor.connectionDialog` 下，中英文各一份：`declaredPortsUnresolved`、`declaredPortsEmpty`、`replacedEdgeGone`、`insertTargetPortUndeclared`。

**更新不冲掉用户的选择。** 编辑器每次保存成功都会让 `['workflows']` 失效（`FE/routes/workflows.edit.tsx`），清单里含本工作流自己，所以编辑期间上下文会频繁换引用。选择与推导分开之后，更新只重算默认值，用户的选择只在它不再合法时才让位；让位时取默认值或边自己的输入，不换成另一个已接线的输入。封闭列表全都接了线时除外，见上。

**接不到的一种情形**：一条边的来源节点在别处被换掉时，对话框仍以打开时的来源节点为准，来源端口落到它的第一个输出。编辑器没有办法改一条边的来源节点，用户碰不到。

不新增组件，不新增样式。

### 1.7 边检查器（`FE/components/canvas/EdgeInspector.tsx`）

- 调 `useWorkflowRefResolver()` 传进上下文。
- 下拉选项：`choices` 是数组时用它；解析不到时只有当前值；`open` 时照旧。都补上当前值，过期的名字只作为当前值显示。
- 禁用原因按次序选：`fixed` 用现有的 `edgePortFixedHint`；没有创作权用 §1.8 的原因；解析不到用 §1.6 提示里的第一句。今天一律显示 `edgePortFixedHint`，对后两种说错了。
- 权限只看这条边直接接到的节点。包装器的参数交给了脚本时，参数那条外侧边仍可改名，本地改成而保存被拒；今天也这样，已记积压（§9）。

### 1.8 没有创作权时

今天这几处恒灰；修好之后，没有创作权的用户会变成“能点，点了才被画布的拦截挡下”（`FE/components/canvas/WorkflowCanvas.tsx:541-572`）。拖线则提前挡住（`:1853`）。三处与拖线、面板取齐。

`FE/hooks/usePrivilegedNodes.ts` 加一个按种类取原因的函数，面板的 `paletteDisabledReason` 改为调它，文案沿用 `editor.nodePicker.requiresPermission`：

```ts
protectedKindReason: (kind: string) => string | null
paletteDisabledReason: (item) => protectedKindReason(item.kind)
```

- **对话框**：对当前目标判；重连时对原来的目标也判，从它身上移走入边同样会被拦。有原因时不能提交，兼容性一栏显示原因。它是 §1.6 的 `blockReason` 里排在前面的一项，样式也由那里定，不会是成功的绿色。
- **插入步骤**：由 `WorkflowCanvas.tsx` 的 `edgeInsertionTargetDisabledReason` 给出，有原因时全部候选置灰并显示它。先看旧边目标的种类有没有权限；目标是 `declared` 的种类（工作流调用）时，接着看 `inputPortChoices`：
  - 解析不到：§1.6 提示里的第一句；
  - 解析到了但没有声明任何输入：§1.6 提示里的第二句。边检查器里没有别的名字可选，不能叫用户去那里改；
  - 旧端口名不在声明里：“旧边接的输入“{{port}}”不在被调工作流声明的输入里，请先在边检查器里改对。”

  不加这一步也插不了（出边要求 `compatible`），但用户只看到一句英文的“没有兼容的输出”，会以为是候选不对。判断放在 `nodePickerDisabledReason` 里，候选自己的权限之后、造候选之前。选择器对有原因的条目不触发选择（`FE/components/workflow-editor/WorkflowNodePicker.tsx`）。
  旧边接的输入上还接着别的边时，任何候选都插不了：规划出的出边会替换那些边，`planWorkflowEdgeInsertion` 不收。改动前后相同，代理也一样，原因仍是英文的那一句。
- **边检查器**：对目标判，有原因时下拉框禁用。它的 `onChange` 直接接 `commitDefinition`（`workflows.edit.tsx:1030`），不经过画布的拦截；不挡会变成“本地改成了，自动保存失败”。画布中央拦截处的注释原先说它也经过，与接线不符，已更正。

### 1.9 行为变化

| 种类 | 策略 | 拖线 | 对话框与插入步骤的判定 | 改名 |
| --- | --- | --- | --- | --- |
| agent-single、output | edge-named | 不变 | 不变 | 不变 |
| 三种 wrapper | edge-named | 不变 | 不变（扇出新增参数仍要求显式的角色） | 不变 |
| script、code-host-call、call-workgroup | edge-named | 不变 | unknown → compatible | 不可 → 可 |
| call-workflow | declared | 不变 | unknown → 在声明里 compatible，不在 incompatible，解析不到仍 unknown | 不可 → 可在声明的端口之间改 |
| review、clarify、clarify-cross-agent | fixed | 不变 | 不变 | 不变 |
| input | none | 不变 | 不变 | 不变 |
| code-round、未知种类 | none | 可落 → 拒绝 | unknown → 拒绝 | 不变 |

表里的“对话框与插入步骤的判定”只说目标种类收不收。对话框自己的变化另列：

| 变化 | proposal §4 |
| --- | --- |
| 端口从声明里选；默认值的次序；列不出或没有声明时写明原因 | 第 2、3 条 |
| 工作流调用作来源时列得出全部输出；没有声明的来源端口名在重连时保留 | 第 4 条 |
| 换选目标不带走封闭的端口名；更新不冲掉选择；每次打开重新开始；默认名取来源端口名并避开已被占用的 | 第 8、9、15 条 |
| “复用”只认选中的输入；手填的名字只用在填它的目标与之后亲手换过去的目标上 | 第 9 条 |
| 带到扇出包装器里的手填名字，撞上别人接好的参数或往外交的输出就让位 | 第 16 条 |
| 重连的边留在自己的输入与位置上，不动那里别的边 | 第 16 条 |
| 重连的边已经不在了，不能提交 | 第 18 条 |

子工作流声明了 `questions`、`__clarify_response__`、`__external_feedback__` 这三个保留名之一时，对话框与插入步骤仍接不上那一个输入，与改动前相同；边检查器的改名可以。来源端口叫这三个名字之一的边也插不进步骤（评审除外）：`planWorkflowEdgeInsertion` 拿来源端口的名字作新步骤的输入名，规划器不收，与改动前相同。来源端口叫 `answers`、`to_designer` 或 `to_questioner` 的边，什么步骤都插不进，评审也不行：这三个名字规划器在来源一端就拒绝，也与改动前相同。这是已知限制（proposal §5）。
input 与 code-round 在对话框里的显示不变：仍是文本框，不是空的下拉框（§1.6）。
`code-round` 在面板里放不出来，手写的 YAML 能带进编辑器，但校验恒报 `code-round-not-authorable`（`workflowValidator.ts`）。
扇出包装器的成员是 call-workflow 时，对话框的端口也变成从声明里选，列不出来或没有声明就不能提交；这种图本来就过不了校验。

### 1.10 漏改时会发生什么

| 漏改 | 结果 |
| --- | --- |
| 加节点种类，没填策略 | `INPUT_PORT_POLICY` 编译报错 |
| 加一种按边命名的种类，没说拖线、改名怎样做 | `CARD_BODY_DROP`、`EDGE_NAMED_RENAME_SCOPE` 编译报错 |
| 加一种 `declared` 的种类，没说怎样算解析到 | `DECLARATION_RESOLVED` 编译报错 |
| 加一种 `fixed` 的种类，没说普通连线能落在哪些端口 | `FIXED_INPUT_PORTS` 编译报错 |
| 给改名范围加取值 | 执行改名的 `switch` 报“不能赋给 never” |
| 给策略加取值 | `inputPortChoices`、`edgeTargetPortRenameBlock` 缺返回，`ACCEPTS_GENERIC_INBOUND` 缺键 |
| 新入口建上下文时忘了 resolver | 必填参数报错 |

### 1.11 调用点

`createWorkflowSemanticContext` 有三处调用：`WorkflowCanvas.tsx`、`NodeInspector.tsx`、`EdgeInspector.tsx`，都传 resolver；对话框不再自己建。对话框只在画布渲染，由画布交给它 `semanticContext` 与 `targetDisabledReason`。
生产文件共 11 个：`SH/nodePorts.ts`、`FE/lib/workflow-connection-plan.ts`、`FE/lib/workflow-transition.ts`、`dropTarget.ts`、`ConnectionDialog.tsx`、`EdgeInspector.tsx`、`NodeInspector.tsx`、`WorkflowCanvas.tsx`、`usePrivilegedNodes.ts`、两个译文文件。后端生产代码不改。

## 2. F3 导入资源包：按可打包类型穷尽的落点表

### 2.1 今天的代码与根因

闭集是 `SH/schemas/resourceAcl.ts:75-89` 的 `BUNDLE_RESOURCE_TYPES`，七类，第七类是 `capability_template`。`ResourcePackageType` 从它派生。前端有三份手写的副本，都不与它关联：

| 名单 | 位置（`FE/components/ResourcePackageImportDialog.tsx`） | 漏了为什么没提醒 |
| --- | --- | --- |
| 导入后刷新的查询 | `:58-65` | 普通数组，少一项合法 |
| 打开根资源 | `:112-136` 的 `openImportedRoot`，六个 case | 返回 `void` 的 `switch` 漏 case 合法 |
| 类型名的译文 | `FE/i18n/zh-CN.ts:2834-2841` 等 | 键是拼出来的，不受检查 |

“打开”按钮唯一的条件是回执里有根（`:1254-1263`）。根选“复用”时后端不产生 `applied` 条目，报告的列表只列 `applied`（`:1224-1233`），名字只在按钮上。提示 `rootMismatchBody` 写死“导入完成后会自动打开”（`zh-CN.ts:10095`）。

能力模板在前端没有详情页也没有列表页；后端的平台资源表也写着 `no dedicated page`（`BE/modules/intent/domain/teaching/platformMap.ts:33-40`）。六个导入入口的预期类型都不是它，所以这种包总走“类型不符”那条路。
刷新名单少第七类今天没有后果：没有挂载中的页面读能力模板。

### 2.2 落点表（新文件 `FE/lib/resource-package-surfaces.ts`）

```ts
type Navigate = ReturnType<typeof useNavigate>

export interface ResourcePackageSurface {
  /** Queries to invalidate (by prefix) after an import. */
  readonly queryKeys: readonly QueryKey[]
  /** Opens this one resource; null: the front end has no page for it, so no "open" entry may be offered. */
  readonly open: ((navigate: Navigate, id: string) => void) | null
}

export const RESOURCE_PACKAGE_SURFACES: Readonly<
  Record<ResourcePackageType, ResourcePackageSurface>
> = {
  agent: {
    queryKeys: [['agents']],
    open: (navigate, id) => void navigate({ to: '/agents/$id', params: { id } }),
  },
  // skill、mcp、plugin、workflow、workgroup 同形，路径与键照今天的
  capability_template: { queryKeys: [], open: null },
}

export const RESOURCE_PACKAGE_QUERY_KEYS: readonly QueryKey[] = Object.values(
  RESOURCE_PACKAGE_SURFACES,
).flatMap((surface) => surface.queryKeys)
```

`open` 与 `queryKeys` 都必填，新类型必须回答“有没有页面”。`open` 用函数而不是路径数据，每条跳转与今天逐字相同，不依赖路由库对联合类型的推断。

### 2.3 对话框

删掉两份名单，改四处：

- 刷新：遍历 `RESOURCE_PACKAGE_QUERY_KEYS`，仍是原来六个键、原来的次序。
- 自动打开：根类型有 `open` 才记下要打开的函数；没有页面时整段跳过，不问 `prepareAutoOpen`。
- 按钮：`open` 不为 null 才显示。
- 报告列表：没有页面且 `root.action === 'reuse'` 时补一行：

```tsx
const importedRoot = receipt?.root
const openRoot =
  importedRoot === undefined ? null : RESOURCE_PACKAGE_SURFACES[importedRoot.resourceType].open
// 没有“打开”按钮的根若是复用的，applied 里没有它，名字要在列表里写出来。
const reusedRootWithoutPage =
  importedRoot !== undefined && openRoot === null && importedRoot.action === 'reuse'
    ? importedRoot
    : null
```

有页面的六类不补这一行。沿用现有的列表样式，不加组件，不加 CSS。

### 2.4 文案

1. `zh-CN.ts:2834` 的类型声明改成 `type: Record<ResourcePackageType, string>`，中英文漏一类都编译不过；补“能力模板”与“Capability template”，与 `FE/i18n/permissionCatalog.ts:83`、`:46` 的叫法一致。
2. 新键 `rootMismatchNoPageBody`：“当前打开的是{{expected}}创建页，但配置包的根资源是{{actual}}“{{name}}”。这类资源没有单独的页面，导入完成后请在导入报告里核对结果。”英文：“You opened the {{expected}} creator, but this package root is {{actual}} “{{name}}”. This type has no page of its own; check the result in the import report.”按 `open === null` 二选一。
3. 新键 `rootReused`：“已复用”、“reused”。不放进 `appliedAction`，那一组对应回执里的新建与更新。

### 2.5 行为变化与漏改

变化是 proposal §4 的第 10～13 条，只影响能力模板。加第八类而漏改时，落点表与两种语言的译文都编译不过。
类型保证不了的：`queryKeys` 可以是空数组，也管不到键与页面实际用的是否一致；用例保证“有页面的都有刷新键”。

生产文件：落点表（新）、对话框、两个译文文件。另改两处过期注释（`SH/schemas/resourcePackage.ts:20`、`:34` 写着“六类”）。

## 3. F4 任务引擎：选择规则一个函数

### 3.1 今天的代码与根因

- **运行时**，`TE/engine/task/taskEngineRegistry.ts:38-54`：不是工作组就是 `dag`；工作组经 `deriveWorkgroupDispatch` 算出派发方式，再用三元式对到引擎，末尾是 `dag`。唯一的生产调用在 `TE/engine/task/runTask.ts:309`。
- **创建时**，`TE/domain/taskCreation.ts:268-273`：不是工作组就是 `dag`；模式是 `dynamic_workflow` 就是 `dw-generate`，末尾是 `workgroup-turns`。结果存进 `task_definitions.engine_kind`。
- `SH/dynamicWorkflow.ts:108-114` 的 `deriveWorkgroupDispatch` 也是“不是动态工作流，就按回合制”。

`engine_kind` 记的是**创建时的引擎**。批准生成的图时只改阶段与快照（`TE/application/workgroup/taskRoomCommands.ts:419-430`），不改这一列；运行时从不读它。读它的是运行分析：`BE/modules/run-observability/application/process/kinds/workgroup.ts:294` 用它决定要不要取图定义。

两份规则逐格对照（主体 × 模式 × 阶段）：

| 主体 | 模式 | 阶段 | 运行时 | 创建规则 |
| --- | --- | --- | --- | --- |
| workflow、agent、digital-employee、code-round | — | — | `dag` | `dag` |
| workgroup | leader_worker、free_collab | 任意 | `workgroup-turns` | `workgroup-turns` |
| workgroup | dynamic_workflow | 没有、generating、awaiting_confirm、rejected | `dw-generate` | `dw-generate` |
| workgroup | dynamic_workflow | **executing** | **`dag`** | **`dw-generate`** |
| workgroup | 缺失或认不出 | 任意 | `workgroup-turns` | `workgroup-turns` |

不同的只有一格，创建时走不到：那时的阶段只有 `generating` 或没有（`SH/dynamicWorkflow.ts:82-84`），`executing` 只在批准之后写。所以合并没有行为变化。
出错的是以后：加一种派发方式，运行时落到 `dag`、创建时落到 `workgroup-turns`；加一种工作组模式，两处一致地落到回合制；都不报错。

### 3.2 改法

新文件 `TE/domain/taskEngineSelection.ts`。这改了 RFC-332 的落位，见 §0.4。放 domain：它是纯函数，`TE/domain/taskCreation.ts` 不能向外取 `engine/`，反过来可以。函数名沿用，锁源码文本的用例因此不用改文字。

```ts
/** Which engine carries out each way of dispatching a workgroup task. */
const ENGINE_OF_DISPATCH = {
  'turn-engine': 'workgroup-turns',
  'dw-generate': 'dw-generate',
  'dw-execute': 'dag',
} as const satisfies Readonly<Record<WorkgroupDispatch, TaskEngineKind>>

export interface ResolvedTaskEngine {
  readonly engine: TaskEngineKind
  readonly wgDispatch: WorkgroupDispatch | null
}

/**
 * The one rule for which engine drives a task. Creation asks it with no phase and stores the answer
 * (`task_definitions.engine_kind`: the engine the task started with); every drive asks it again with the current
 * phase, so an approved dynamic workflow runs as `dag` while its stored kind stays `dw-generate`.
 */
export function resolveTaskEngineSelection(
  task: {
    readonly subject: TaskSubject
    /** Required: a workgroup task without it would silently run as a turn-based one. */
    readonly workgroupConfig: Pick<TaskWorkgroupConfig, 'launch'> | null
  },
  dwPhase: DynamicWorkflowPhase | null,
): ResolvedTaskEngine {
  switch (task.subject.kind) {
    case 'workflow':
    case 'agent':
    case 'digital-employee':
    case 'code-round':
      return { engine: 'dag', wgDispatch: null }
    case 'workgroup': {
      // An unreadable mode still goes to the turn engine, which fails with its own configuration diagnostics.
      const wgDispatch = deriveWorkgroupDispatch(
        workgroupLaunchMode(task.workgroupConfig?.launch) ?? 'leader_worker',
        dwPhase,
      )
      return { engine: ENGINE_OF_DISPATCH[wgDispatch], wgDispatch }
    }
  }
}
```

`SH/dynamicWorkflow.ts`：

```ts
const DISPATCH_OF_PHASE = {
  generating: 'dw-generate',
  awaiting_confirm: 'dw-generate',
  executing: 'dw-execute',
  rejected: 'dw-generate',
} as const satisfies Readonly<Record<DynamicWorkflowPhase, WorkgroupDispatch>>

export function deriveWorkgroupDispatch(
  mode: WorkgroupMode,
  dwPhase: DynamicWorkflowPhase | null | undefined,
): WorkgroupDispatch {
  switch (mode) {
    case 'leader_worker':
    case 'free_collab':
      return 'turn-engine'
    case 'dynamic_workflow':
      // A missing phase stays with the generate engine: only an explicit 'executing' runs the graph.
      return dwPhase == null ? 'dw-generate' : DISPATCH_OF_PHASE[dwPhase]
  }
}
```

plan §9.1 没有点名这个文件；不改它，加模式仍然没有提醒。冻结的转换代码也调用它，三种模式 × 五种阶段的结果逐格不变，转换代码的文件不动。

`TE/domain/taskCreation.ts`：先算启动配置列的文本，再用同一份文本写列和选引擎，这样创建时读到的模式就是运行时将来读到的：

```ts
const launchConfigJson = rawConfig === null ? null : encodeWorkgroupLaunchConfig(rawConfig)
const workgroupLaunch = decodeTaskWorkgroupLaunchConfig(launchConfigJson)
// …
engineKind: resolveTaskEngineSelection(
  { subject, workgroupConfig: { launch: workgroupLaunch } },
  null,
).engine,
workgroupConfigJson: launchConfigJson,
```

其余：`TE/domain/taskCreationRows.ts:31` 手写的三值并集改为 `TaskEngineKind`；`taskEngineRegistry.ts` 只留注册表，不转出一份；`runTask.ts` 改 import 与 `:291-296` 的注释。注释里不要写出 `deriveWorkgroupDispatch(`，`BT/rfc243-executor-facade.test.ts:144` 断言这个文件里没有它。

### 3.3 行为变化与漏改

没有行为变化：上表每一格与今天相同，落库的列值、语句与参数不变。

闭集之外的取值，`deriveWorkgroupDispatch` 不再有答案（从前：认不出的模式走回合制，认不出的阶段走生成引擎；现在两种都得到 `undefined`）。结果不变，因为没有这样的值走得到它：生产调用方只有两处，`taskEngineSelection.ts` 传进来的模式先经 `workgroupLaunchMode` 按模式的 schema 解析过（认不出的变成 `leader_worker`），阶段在创建时是 `null`，在运行时先经 `runTask.ts` 里的 `DwStateSchema` 解析（认不出或损坏的变成 `null`）；冻结的转换代码（`migration/task/subject.ts`）同样先解析。新增调用方必须先解析再传。运行时那一路有用例：落库的阶段是闭集之外的字符串时，仍交给生成引擎（§8.3）。

| 加什么 | 哪里报错 |
| --- | --- |
| 主体种类 | `resolveTaskEngineSelection` 缺返回 |
| 工作组模式 | `deriveWorkgroupDispatch` 缺返回 |
| 动态工作流阶段 | `DISPATCH_OF_PHASE` 缺键 |
| 派发方式 | `ENGINE_OF_DISPATCH` 缺键 |
| 任务引擎 | `runTask.ts` 建注册表缺键（今天已有） |

**不要“顺便”在批准时把 `engine_kind` 改成 `dag`**：那是行为变化，运行分析会取不到图定义。由 §8 的落库断言看住。

生产文件 6 个：上面的新文件、`taskCreation.ts`、`taskCreationRows.ts`、`taskEngineRegistry.ts`、`runTask.ts`、`SH/dynamicWorkflow.ts`。

## 4. F5 材料构建器：按运行时种类穷尽

### 4.1 今天的代码与根因

驱动表是 `Record<RuntimeKind, RuntimeDriver>`（`RM/infrastructure/drivers/index.ts:18-21`），少一种编译不过。
材料构建器是 `ReadonlyMap<RuntimeKind, …>`（`RM/infrastructure/local/localAgentMaterialDefinition.ts:36-41`），类型只说“键属于 `RuntimeKind`”，不说“每个 `RuntimeKind` 都有键”。取不到时抛错（`:46-51`），文案与 `getRuntimeDriver` 逐字相同。

加第三种运行时而漏了这张表，驱动登记、探测都正常，跑节点时才抛“no registered driver”，而驱动其实已经登记。编译器不提醒；`BT/rfc491-te-runtime-family-decoupling-boundary.test.ts:70-85` 会在 CI 里变红，红在这句误导的报错上。今天没有用户看得见的缺陷。

### 4.2 改法

```ts
// Keyed by the domain's kinds, like DRIVERS: a kind without a material builder does not compile.
const nativeMaterialBuilders: Record<RuntimeKind, typeof buildOpencodeNativeMaterial> = {
  opencode: buildOpencodeNativeMaterial,
  'claude-code': buildClaudeNativeMaterial,
}

export function selectLocalAgentMaterialDefinition(kind: RuntimeKind): LocalAgentMaterialDefinition {
  // Refuses an unknown kind (RFC-282 决策 13), so the table below is read with a registered kind only.
  const driver = getRuntimeDriver(kind)
  const buildNative = nativeMaterialBuilders[kind]
  // 其余不变
```

**`getRuntimeDriver` 必须同批改**（`RM/infrastructure/drivers/index.ts:30-38`）：

```ts
export function getRuntimeDriver(kind: RuntimeKind): RuntimeDriver {
  if (!isKnownRuntimeKind(kind)) {
    throw new Error(
      `unknown runtime kind '${String(kind)}' — no registered driver (RFC-282 决策 13)`,
    )
  }
  return DRIVERS[kind]
}
```

对象带原型：`DRIVERS['__proto__']` 不是 `undefined`，今天的 `driver === undefined` 拦不住，是前面的 Map 替它拦下的。只换表，`BT/rfc370-agent-material-compiler.test.ts:926-936` 的 `'__proto__'` 一例会红。

`DRIVERS` 的形状不动：`BT/architecture/rfc317-identity-dispatch.test.ts` 从它的初始化式里读键，不认 `satisfies`。

### 4.3 调用点、行为变化与漏改

`selectLocalAgentMaterialDefinition` 与 `getRuntimeDriver` 的签名不变，调用方都不用改；后者有一处按引用传（`BE/bootstrap/daemonApplication.ts:1046`），仍只收一个参数。

| 输入 | 改前 | 改后 |
| --- | --- | --- |
| 两种已知的种类 | 各自的构建器与驱动 | 相同 |
| 普通的未知值、空串 | 抛 `unknown runtime kind '…'` | 同一句 |
| `__proto__` 等，取材料定义 | 抛同一句 | 同一句 |
| `__proto__` 等，直接取驱动 | 返回原型上的东西 | 抛同一句（唯一的函数级变化） |

最后一行用户走不到，依据见 proposal §5。加运行时种类而漏改时，两张 `Record` 同时缺键。生产文件 2 个。

## 5. F6 维护作业的载荷：按作业键穷尽

### 5.1 今天的代码与根因

`BE/platform/background/maintenanceService.ts:522-583` 的 `payloadFor` 按作业键 `switch`，十九个 case 已齐（闭集在 `SH/schemas/maintenance.ts:21-41`），没有 `default`，返回 `Promise<unknown>`。
给闭集加一个键而漏了这里，函数返回 `undefined`，编译不报；到点时被载荷的 schema 拒收，记一行 `maintenance admission failed`（`:598-603`），没有运行记录，设置页也看不到；每个时段重来一次。
返回 `unknown` 还意味着某个分支少给一个必填字段也不报。

同一闭集的邻居已经穷尽：载荷的 schema（`maintenanceJobPayload.ts:12-82`）、处理器合同、设置页的作业名。

### 5.2 改法

同一个文件，模块级、不导出，放在 `:416` 的注释之前。不放进 `maintenanceJobPayload.ts`：那里管载荷长什么样，不该知道设置。

```ts
type LifecycleScanScope = { readonly all: true } | { readonly since: number }

interface MaintenancePayloadInput {
  readonly config: Config
  readonly sources: MaintenancePayloadSources
  /** Only `lifecycleInvariants` reads it; undefined means the recent window. */
  readonly lifecycleScope: LifecycleScanScope | undefined
}

type MaintenancePayloadBuilders = {
  readonly [K in MaintenanceJobKey]: (
    input: MaintenancePayloadInput,
  ) => MaintenanceJobPayload<K> | Promise<MaintenanceJobPayload<K>>
}

const RECENT_LIFECYCLE_WINDOW_MS = 2 * 60 * 60_000
const emptyPayload = () => ({})

const MAINTENANCE_PAYLOAD_BUILDERS: MaintenancePayloadBuilders = {
  worktreeGc: async ({ config, sources }) => ({
    worktreeAutoGc: config.worktreeAutoGc,
    ...(config.gitCloneTimeoutMs === undefined
      ? {}
      : { gitCloneTimeoutMs: config.gitCloneTimeoutMs }),
    activeTaskIds: [...(await sources.activeTaskIds())],
  }),
  webhookDeliveryGc: ({ config }) => ({
    bodyRetentionDays: config.webhookDeliveryBodyRetentionDays,
    rowRetentionDays: config.webhookDeliveryRowRetentionDays,
  }),
  eventsArchive: ({ config }) => ({ eventsArchiveThresholds: config.eventsArchiveThresholds }),
  retentionSweep: ({ config }) => ({
    eventStreamRetentionDays: config.eventStreamRetentionDays,
    webhookTriggerFiresRetentionDays: config.webhookTriggerFiresRetentionDays,
  }),
  taskArchive: ({ config }) => config.taskArchive,
  backupPrune: ({ config }) => ({
    retentionCount: config.backupRetentionCount,
    retentionDays: config.backupRetentionDays,
    maxTotalBytes: config.backupMaxTotalBytes,
    protectedKeepCount: config.backupProtectedKeepCount,
  }),
  pluginGenerationGc: emptyPayload,
  developmentUploadGc: emptyPayload,
  developmentRetentionSweep: emptyPayload,
  employeeInputGc: emptyPayload,
  intentScratchGc: ({ config }) => ({
    retentionHours: config.intentBuilderScratchRetentionHours ?? 24,
  }),
  tokenAuditGc: ({ config }) => ({ retentionDays: config.tokenAuditRetentionDays ?? 90 }),
  workspaceRecovery: async ({ sources }) => ({
    activeTaskIds: [...(await sources.activeTaskIds())],
  }),
  intentRecovery: async ({ sources }) => ({
    activeIntentApplyJournalIds: [...(await sources.activeIntentApplyJournalIds())],
    activeBundleApplyIds: [...(await sources.activeResourceBundleApplyIds())],
    recoverTurnIds: [],
    recoverTurns: false,
  }),
  lifecycleInvariants: ({ lifecycleScope }) => ({
    scope: lifecycleScope ?? { since: Date.now() - RECENT_LIFECYCLE_WINDOW_MS },
  }),
  stuckTaskDetector: emptyPayload,
  hostedObjectRecovery: emptyPayload,
  // Never admitted any more: the key only keeps rows of an older version readable.
  humanGateRecovery: emptyPayload,
  walCheckpoint: emptyPayload,
}
```

`payloadFor` 只剩一次查表，每次调用时取 `currentConfig`：

```ts
const payloadFor = async (
  job: MaintenanceJobKey,
  lifecycleScope?: LifecycleScanScope,
): Promise<unknown> =>
  MAINTENANCE_PAYLOAD_BUILDERS[job]({
    config: currentConfig,
    sources: payloadSources,
    lifecycleScope,
  })
```

- 每小时那次准入（`:658`）改用同一个常量。只在表里用的话，以后改窗口只会改到生产里走不到的那一支。
- 名单要展开成新数组：来源给的是只读数组，schema 推出来的是可变的。不要为省这次复制放宽返回类型，那样会让空载荷的七个键误给名单也能编译。
- `payloadFor` 写成 `async`，是为了将来某个构建函数在返回之前就抛错的情形：`admit` 直接在参数里调它，有了 `async`，那次准入按失败处理，错误不会从 `admit` 里抛出去。现在十九个构建函数都不会这样，去掉它没有用例变红。
- `currentConfig` 不能在建表时取，设置保存后要热生效。

### 5.3 调用点、行为变化与漏改

`payloadFor` 的调用点都在本文件：控制器、启动那次的两处（`:622`、`:624`）、每小时那次。没有行为变化。

漏键、少写必填字段、误用空载荷，都编译不过。**编译器看不出来的**：可选字段拼错、多写一个字段；由 §8 的逐字段用例看住。生产文件 1 个。

## 6. F7 实时消息：两端都不许漏

### 6.1 今天的代码与根因

消息的种类是 `SH/schemas/ws.ts` 里每个频道一个的联合。

**前端**：`FE/hooks/useWsInvalidation.ts:29-31` 的规则表，键带 `?`。收到表里没有的种类直接忽略（`:130-137`），没有日志。12 张表里 8 张已经写满，4 张共有 18 个空缺：

| 表 | 空缺 | 判断 |
| --- | --- | --- |
| `FE/hooks/useClarifyWs.ts` | 13 | 10 个有意：工作组房间、节点输出、评审都不在反问详情页上。`task.status`、`task.done`、`node.status` 三个是缺口，另记积压 |
| `FE/hooks/useTaskSync.ts` | `review.comment_updated` | **漏了**，本 RFC 补 |
| 同上 | `clarify.draft.updated` | 缺口，影响小，另记积压 |
| 同上 | `clarify.followup.updated` | 有意：追问状态只在反问详情页显示 |
| `FE/hooks/useTaskOperationsSync.ts` | `employee-case.changed` | 疑似缺口，另记积压 |
| `FE/hooks/useWorkflowSync.ts` | `workflow.acl.updated` | 缺口，另记积压。`:73-75` 的注释说后面会有 `workflow.updated`，并没有；能不能编辑由控制消息 `resource-acl.changed` 跟上，看得见哪些工作流的清单没有人刷新 |

缺口各是什么：

- **反问详情页**：任务完成或取消、工作组关闭澄清时，还开着的那一轮被关掉，却没有反问类的消息，页面仍显示在等回答。积压标题“澄清页：任务结束或工作组关闭澄清后，页面仍显示这一轮在等回答”。
  在这三种消息上重取也补不上：`task.status` 与 `task.done` 比关闭先到；这一轮自己的 `node.status`，任务完成时在关闭之后，任务取消时在关闭之前，去掉工作组最后一个真人成员时根本不发。
- **工作流清单**：别人把一个工作流授权给正在编辑的人，对话框仍列不出它的输入，要等到下一条工作流消息。积压标题“工作流被授权给正在编辑的人时，他的工作流清单不刷新”。
- **任务页与任务列表**：`clarify.draft.updated` 与 `employee-case.changed`，见上表，各有一条积压。

`review.comment_updated` 是后端专门为别的标签页发的（`BE/modules/collaboration/application/review/reviewComments.ts:313-321`），同族的新增、删除都有规则（`useTaskSync.ts:124-125`）。两个评审页的评审详情每 8 秒轮询一次作兜底（`FE/routes/reviews.detail.tsx:96`、`FE/components/review/MultiDocReviewView.tsx:83`）。

**多文档评审还漏一层。** 评审详情只带第一份文档的评论。其余各份的评论来自另一条查询 `['reviews', 'version-body', 评审, 文档版本]`（`MultiDocReviewView.tsx`），今天没有定时重取，三种评论消息也都不刷新它，所以停在那些文档上，别人新增、修改、删除的评论一直不出现。
能看到任务的人（`capabilities.scope` 为 `'task'`）才订阅任务的消息；只被指派来评审的人是 `'review-node'`，`useTaskSync` 拿到的是 `null`，全靠轮询。

**后端**：`RM/infrastructure/realtimeWebSocketChannels.ts` 有五处按种类分支，都没有穷尽检查：

| 频道 | 位置 | 表外的种类今天怎样 |
| --- | --- | --- |
| 任务列表 | `extractTaskIdFromListMessage`，`:255-280` | 丢弃 |
| workflows | `:460-477` | 按工作流可见性 |
| workgroups | `:494-516` | 丢弃 |
| memories | `:574-595` | 丢弃 |
| 运行观测 | `observationFrameVisible`，`:774-781` | 发给频道上所有人 |

### 6.2 前端改法

```ts
export type WsInvalidationRules<M extends { type: string }, Ctx = void> = {
  [K in M['type']]: (msg: Extract<M, { type: K }>, ctx: Ctx) => readonly QueryKey[] | void
}

/** The rule of a frame this surface does not refresh on. Say why beside the key. */
export const NO_REFRESH = (): void => {}
```

`useWsInvalidation` 的函数体不改；`rule === undefined` 的提前返回必须留着，它管表外的消息（升级后没刷新的旧标签页、控制消息）。
去掉它，从界面上看不出来：共用的连接（`useWebSocket`）会吞掉监听器抛出的异常，崩了与“被忽略”看起来一样。所以这条的用例直接调 hook 自己的监听器，断言它不抛错（§8.2）。
`NO_REFRESH` 用函数而不用 `null`：它本来就是合法的规则，运行时与直接调用规则的旧用例都不用动。

四张表补齐，新键放在表末尾：

- `useTaskSync`：新增、修改、删除评论三种都用 `reviewCommentKeys`，另两个写 `NO_REFRESH`。其余评审消息仍用 `reviewKeys` 的四个键（详情、列表、待办计数、轮次）。

  ```ts
  // The detail carries the comments of the first document only; a multi-document
  // review reads those of every other document with the version body.
  const reviewCommentKeys = (nodeRunId: string): QueryKey[] => [
    ...reviewKeys(nodeRunId),
    REVIEW_QUERY_KEYS.versionBodies(nodeRunId),
  ]
  ```

  `versionBodies` 是 `FE/lib/query-keys.ts` 里新加的前缀 `['reviews', 'version-body', nodeRunId]`，这份评审的每一份文档都在它下面。开着的旧版本、版本对比与归档评语的选择器（`FE/features/review-experiments/ArchivedCommentPicker.tsx`）也用这个前缀，因此会多取一次，取到之后显示不变；选择器重取失败时见 §9.2。
- `useClarifyWs` 的 13 个、`useTaskOperationsSync` 与 `useWorkflowSync` 各一个，写 `NO_REFRESH`。

共 17 个 `NO_REFRESH`：11 个有意，注释写为什么不影响这个界面；6 个是已知缺口，注释写明并指向 `docs/audit-backlog.md`（反问详情页的 `task.status`、`task.done`、`node.status`，任务页的 `clarify.draft.updated`，任务列表的 `employee-case.changed`，工作流清单的 `workflow.acl.updated`）。

`MultiDocReviewView.tsx` 的 `version-body` 查询在当前轮次每 8 秒重取（`refetchInterval: historicalMode ? false : 8000`），服务的是收不到消息的评审者；只有正显示着的那一份在轮询，停在第一份时这条查询不启用。历史轮次的评论已经定格，不轮询。附带的结果见 proposal 第 17 条。

不给漏键另开后门：不接受 `Partial` 的重载，不用“其余都不刷新”的默认表。

### 6.3 后端改法

沿用仓里既有的写法（`SH/lifecycle.ts:154-155`）。任务列表、memories：

```ts
default: {
  // A frame type added to the union must say which task it is about, or that it is about none.
  const _exhaustive: never = msg
  void _exhaustive
  return null // memories 是 return false
}
```

workgroups 在三个 `if` 之后加同样两行，仍 `return false`。workflows：

```ts
if (msg.type === 'workflow.created' || msg.type === 'workflow.updated') {
  return cachedWorkflowVisible(channels, ctx, msg.workflowId)
}
// A frame type added to the union must choose its cache handling above. Nothing publishes one from outside the
// union; such a frame is still judged by its workflow, as before.
const _exhaustive: never = msg
return cachedWorkflowVisible(channels, ctx, (_exhaustive as WorkflowsWsMessage).workflowId)
```

运行观测改成列全四种的 `switch`：`observation.job` 只给指定的账号，其余三种 `return true`，`default` 加穷尽检查后仍 `return true`。后两处是 §0.3 的第 1 条偏离。
缺省分支**不要抛错**：抛错虽然也不发，但会多一条警告日志，与今天不同。

### 6.4 行为变化与漏改

变化是 proposal §4 第 14、17 条。17 个 `NO_REFRESH` 与今天“查不到就忽略”结果相同；后端每种消息的判定、缓存的删与读的次序都不变。

加一种消息而漏改时，前端该频道的全部表缺键。后端看频道：§6.1 列的五个按种类分派，报“不能赋给 never”；其余频道不看种类，后端不报，也不需要改。单任务与蒸馏作业只在建立连接时判一次，没有逐条判定（`realtimeWebSocketChannels.ts:348`、`:603`）；定时任务、意图会话按消息带的归属判定（`:642`、`:662`）。
起草时用编译器接口在内存里试过：九个联合各加一种，旧代码两端零报错；新代码前端都报，后端在五个频道报。

生产文件 8 个：`useWsInvalidation.ts`、四个 hook、`query-keys.ts`、`MultiDocReviewView.tsx`、频道表。

## 7. 失败模式与风险

### 7.1 各项的坑

| 坑 | 后果 | 怎样避免 |
| --- | --- | --- |
| F2 接上 resolver 却留着类型比较 | 合法的连接判成不兼容 | §8.1 有一例：输入种类是 `files`、来源是 `list<path<*>>` |
| F2 只放开改名的名单 | 看似成功，实际没改 | 断言边的端口名真的变了 |
| F2 把 resolver 传进清理下游边的函数 | 把节点换到另一个子工作流（或解析不到的），下游边被悄悄剪掉 | 带 resolver 换子工作流，下游边仍在；无关编辑同样仍在 |
| F2 重连的边自己占着的输入名被当成“重名” | 重连一打开名字就被换掉，直接提交把边从共用的输入上挪走 | §1.6 的 `ownPortName`；§8.1“共用的输入” |
| F2 工作流调用总是按“复用”规划，而“复用”会替换 | 原样重连一条接在共用的声明输入上的边，另一条边被删 | §1.6 的 `staysOnDeclaredInput`；§8.1“共用的输入” |
| F2 换上的边追加到列表末尾 | 什么都没改的重连，让任务把同一个输入的几份内容换了次序 | §1.5 留在原位；§8.1“边的次序” |
| F2 目标封闭时点已按下的“复用”清掉所选端口，或再选一次已选中的目标清掉它 | 重连接在工作流调用上的边，点一下就换了端口 | §1.6；§8.1“点了没有新选择的东西” |
| F2 把边打开时的两端记成状态 | 别处改了这条边，原样提交又改回去 | §1.6 只存用户选过的，两端从现状推导 |
| F2 “复用”跟着被挪走的边到了新节点 | 顶掉那里一条没有人选过的边 | §1.6 在目标一侧选过之后留在当时的节点 |
| F2 “复用”只记方式，不记输入 | 同一节点上别的边在别处增删，“复用”落到没有人选过的输入上，提交时顶掉那里的边 | §1.6“‘复用’只认选中的那个输入”；§8.1“复用的输入” |
| F2 手填的名字跟到没有人选过的节点上，或带进扇出包装器里撞上参数或输出 | 顶掉一条没有人选过的边 | §1.6 的 `appliesTo` 与让位规则；§8.1“手填的名字属于谁” |
| F2 不看重连的边还在不在 | 别处删掉的边被一次原样提交接回来，目标节点也没了时接到不相干的节点上 | §1.6 `edgeGone`；§8.1“重连的边不在了” |
| F2 effect 依赖上下文的引用 | 保存一次就冲掉用户的选择 | 换一个新引用的上下文，用户的选择都在 |
| F2 对话框不卸载，用户的选择留到下一次 | 重连时来源端口被换成上一次选的，提交后悄悄改掉边的来源 | §1.6 每次打开清空；§8.1 先关再开的几例 |
| F2 默认名取来源端口名，正好与扇出包装器的参数或往外交的输出同名 | 直接提交就顶掉别人接好的参数，或删掉聚合器的输出边 | §1.6 默认名避开两者；§8.1 断言默认提交不删那条边 |
| F2 来源端口的名字是编辑器不收的保留名 | 对话框一打开就提交不了 | §1.6 的 `defaultInputName` |
| F2 只换兼容性一栏的文字 | 不能提交，却显示成功的绿色 | 按钮、文字、颜色都从 `blockReason` 推；§8.1 断言 `data-tone` |
| F2 权限重新读取期间 | 对话框短暂变灰 | 与面板今天的行为一致，接受 |
| F2 子工作流后来改了输入 | 接好的边对不上 | 与今天一样由校验指出，用检查器改 |
| F4 改动 shared 函数的任何一格 | 旧库升级的结果跟着变 | 既有的转换用例与派发矩阵 |
| F5 只换表 | `'__proto__'` 用例红 | 两处同批 |
| F6 建表时取设置 | 保存设置不生效 | 有一例换设置再准入 |
| F7 用 `NO_REFRESH` 应付编译 | 该刷新的没刷新 | 键旁写理由，缺口写明是缺口；清单用例与源码里的规则逐条对照 |
| F7 以为评审详情就是全部评论 | 多文档评审里第一份以外的文档永远不更新 | §6.2 的 `versionBodies`；用例把页面停在第二份文档上 |
| F7 只靠任务的消息 | 看不到任务的评审者收不到，一直不更新 | §6.2 当前轮次每 8 秒轮询 |

### 7.2 与在制的 RFC 相交处

RFC-739 的三份文档没有点名本 RFC 要改的任何生产文件；本 RFC 不动 `bootstrap/`。两者可任意先后。相交的只有登记与文字：

| 文件 | 谁动什么 | 怎样调和 |
| --- | --- | --- |
| `scripts/ci/backend-shared-pool.ts` | 两边（与 RFC-731）都会重排 | 生成物。后落地的一方重跑同步命令，不手工合并 |
| `BT/rfc370-agent-material-compiler.test.ts` | RFC-739 改名 `legacyAgentMaterialBinding.ts`，会动 `:27-30` 的 import；本 RFC 改文件末尾 | 不同行，按实际内容合并 |
| `docs/code-map.md` | RFC-739 搬家后过一遍；本 RFC 只改维护作业一行 | 后落地的在对方的版本上改 |
| RFC-294 的 plan 与 design、`design/plan.md`、`STATE.md`、`docs/audit-backlog.md` | 都会改 | 只改自己的行，提交前逐段核对 |

RFC-731 会改两个译文文件里导读的文案，与本 RFC 的段落不同。

### 7.3 回退

没有数据变化，没有结构升级，回退就是换回旧版本。

## 8. 测试策略

用例与实现一起写，写完之后集中跑。每个新文件头写明锁的是哪一处、指向本 RFC。

### 8.1 F2

`packages/shared/tests/input-port-policy.test.ts`（新）：逐种类等于手写的期望；未知种类与 `'constructor'` 这类对象自带的名字得 `none`；除 `declared` 外每一种的 `dataInputs` 都为空，两张表不矛盾；call-workflow 解析到子工作流后列得出声明的输入。

`FT/input-port-policy-surfaces.test.ts`（新）：遍历节点种类，拖线、规划、可否改名与 §1.9 一致；三种按边命名的节点收任意端口名，扇出包装器的输出接到它们也兼容；call-workflow 只收声明的名字，解析不到或看不到为未知，没有输入是封闭的空集，`list<path<*>>` 接 `files` 仍兼容；`preferredClosedPort` 的次序。

`FT/connection-dialog.test.tsx`（230 例，其中 8 例是原有的）按组：

| 组 | 看什么 |
| --- | --- |
| 列哪些端口 | 脚本、代码平台调用、工作组调用收任意名字；工作流调用只列声明的输入，默认落在没接线的，全接了线时取同名并写明替换谁；解析不到、没有声明、扇出包装器里外接进来，都不能提交并写明原因；清单到达后可用；input、反问、code-round 的显示照旧 |
| 工作流调用作来源 | 有没有出边都列得出全部输出；清单到达后出现 |
| 重连接在工作流调用上的边 | 过期的端口让位给默认值，仍有效的保留 |
| 点了没有新选择的东西 | 再点已按下的“复用”，再选一次已选中的目标：什么都不变 |
| 共用的输入 | 按边命名的节点与工作流调用：原样提交只换自己；换来源端口、画布更新、另一条边来去都留在原名；换到别处同名让位；评审仍替换并写明。跨扇出边界：往里七种让位、三种保留的形状，工作流调用让位一种；往外让位与保留各一种；与已有同端的边不重复 |
| 打开期间边在别处变化 | 改名、挪走、换来源，两端都跟着变；选过或填过的保留；在目标一侧选过之后边被挪走，留在原节点，不顶别的边；只选过来源端口的，目标仍跟着边走；选过的节点被删掉后，“复用”与选过的声明输入不带到别的节点 |
| 复用的输入 | 点“复用”时显示的输入：别的输入排到前面、无关的更新，都还是它；它没了就回到“新增输入”，只换自己，之前手填的名字不冒出来；它回来了重新复用；其间手填的名字算数；目标被删后，别的节点上同名的输入不复用；工作流调用与评审照封闭列表的规则 |
| 手填的名字属于谁 | 目标被删：不带到换上来的节点；目标回来：名字还在；之后换过去的目标被删：回到填它的目标上仍有效；换选目标带着空闲的名字走，点过“复用”之后也一样；换到扇出包装器里撞上参数或往外交的输出，取默认名，只换自己；填过之后参数才在别处接上，也让位；直接在成员上填已接好的参数，更新后仍在，并写明替换谁 |
| 重连的边不在了 | 边、目标节点、来源节点被删，中英文各写明原因、两端不变、不写“将替换边”；恢复后照常可用；这个原因排在权限与“列不出输入”之前；换选过目标、由画布先关后开的，两端同样不变；关掉后再开新连接，用现状 |
| 更新不冲掉选择 | 画布、代理清单、工作流清单各变一次，先断言更新真的到了对话框，再断言选过的都在 |
| 默认名 | 等于来源端口名并跟着换；重名加序号；来源端口叫 `questions` 取 `questions_2` |
| 保留名 | 三个名字各一遍：作来源端口、声明在别的输入旁边、只声明了它、手选它、在扇出包装器里 |
| 扇出包装器的参数 | 默认名不占别的来源喂的参数与往外交的输出；同一来源可以沿用；手填仍可替换并写明 |
| 没有声明的来源端口名 | 来源是代理、是工作流调用，重连时都保留 |
| 只有一个拦截原因 | 按钮、文字、颜色一致；原因的次序；中途出现的原因也朗读；提交处理读的就是 `canSubmit`（禁用的按钮 React 不调它的处理函数，这一例读源码） |
| 换选目标 | 封闭的端口名、“复用”、选过的声明输入都不带过去；手填的名字带过去；重连时换走再换回，仍是自己的输入 |
| 先关后开 | 以关闭状态挂载，与画布一样；对同一个与另一个来源节点再打开都回到初值；重连从边自己的两端开始；选过又被删掉、之后恢复的目标，不成为下一次新连接的目标 |

其余追加到既有文件：

- `FT/workflow-transition.test.ts`：四种节点改名后端口名真的变了、别的边不动；call-workflow 拒绝没有声明的名字，返回同一引用并带警告；原因取值；换子工作流后下游边仍在。**边的次序**：共用输入的两条、三条边在头、中、尾原样重连，列表不变；共用的输出端口同样；只换来源位置不变；换输入、换节点、跨扇出边界、普通新连线排在最后。三种包装器的参数改名只动该参数与它的交接边，别的参数占着的名字被拒，出口占着的名字不算；输出节点改名不动别的节点的同名端口。
- `FT/workflow-edge-insertion.test.ts`：三种节点可以插入；四种节点之前可以插入代理；call-workflow 解析不到、旧端口名没有声明，各被拒；没选子工作流的 call-workflow 不能插入；两端是系统端口的边不能插入；评审插进多文档的边，从 `accepted` 出来。
- `FT/canvas-edge-inspector.test.tsx`：call-workflow 的下拉列出声明的端口，没有声明的当前值可以改对；三种禁用原因与它们的次序；有权限时改得动。
- `FT/rfc270-palette-permission.test.tsx`：两个取原因的函数结果一致；插入步骤的几种原因与次序。另有一组挂真实的画布（经它的 ref 句柄打开，测试环境里不画边，点不到边中点的加号）：插入步骤的原因到得了候选；重连受保护脚本上的边是灰的；画布把边自己的来源端口、目标节点、目标端口交给对话框，原样提交边的列表不变；工作流清单在画布挂载之后才到，对话框与插入步骤都跟着更新。
- `FT/resource-package-surfaces.test.ts`：“列不出输入”“没有声明输入”与插入步骤那一句，中英文逐字写出。
- `BT/rfc199-review-input-policy.test.ts`：每个按边命名的种类接一条任意端口名的边，后端校验不报错；call-workflow 只收声明的名字，证明两端一致。

要改的旧用例见 plan §4.1，断言都不变。看着它们仍通过：`FT/connect-drop-hint.test.ts`、`call-workgroup-node.test.tsx`、`clarify-channel-stray-drop-guard.test.ts`、`overlay-ux-inventory.test.ts`。

### 8.2 F3、F7 的前端

`FT/resource-package-surfaces.test.ts`（新）：六类各自跳到手写的路径；能力模板没有页面；表的键等于闭集，刷新键等于手写的原六个，有页面的都有刷新键；每类在中英文里都有名字。

`FT/rfc271-import-dialog.test.tsx` 追加：

- 根是能力模板、新建：没有按钮、不跳转、不问 `prepareAutoOpen`、显示译名、不重复列出；
- 类型不符的提示不承诺自动打开；
- 根选复用：报告写出名字；有页面的根选复用，不多出一行；
- 类型不符且有页面：真的跳转；对话框形态同样；
- 有留空凭据：不自动跳转，按钮还在；`prepareAutoOpen` 返回 `false`（页面上还有别的草稿）时同样；
- 提交成功后逐个失效名单里的查询。

`FT/rfc152-use-ws-invalidation.test.tsx` 追加：少一个键的规则表带 `@ts-expect-error`，类型一旦变回可选，类型检查就红；`NO_REFRESH` 不刷新也不占合并窗口；表外的消息仍静默忽略，并且是 hook 自己跳过的：直接调它的监听器，不抛错、不刷新，随后一条有规则的消息照常刷新（去掉提前返回时只有这一例变红，见 §6.2）。
`FT/ws-no-refresh-frames.test.tsx`（新）：四个 hook 逐个发 17 种，断言零次刷新；清单与源码里写着 `NO_REFRESH` 的规则逐条对照，多一条少一条都红；文件头写明哪 6 个是缺口。
`FT/rfc152-ws-double-mount.test.tsx` 追加：六种评审消息各刷新哪些键，写成手写的表；增、改、删评论是五个键，其中修改评论的四个键是最初那处缺陷的回归用例。表的类型要求每种评审消息都有一行。
`FT/review-multidoc-comment-sync.test.tsx`（新）：渲染多文档评审，停在第一份与第二份文档上，三种评论消息各一例，页面上的评论立刻变；别的任务的消息不牵动它；看不到任务的评审者停在第二份上，8 秒整看到新评论；历史轮次的文档只取一次、不轮询。

### 8.3 后端

**F4**，`BT/rfc740-task-engine-selection.test.ts`（新，纯函数，不开库）：

- 5 种主体 ×（3 种模式、缺失、认不出）×（4 种阶段、没有），期望写成字面表，不由被测函数生成；
- 创建写出的引擎等于首次驱动选出的；缺失配置、`mode: 7`、`mode: 'later-mode'` 三例都是回合制；
- 同一份动态工作流配置，`executing` 得 `dag`，创建得 `dw-generate`；
- 源码断言规则只写了一份，带负对照。

`BT/rfc167-dynamic-workflow-engine.test.ts` 的批准用例加一条落库断言：`expect(row?.engineKind).toBe('dw-generate')`。它走真实的批准接口，是唯一锁得住“批准不改这一列”的位置。
同一文件另加四例，经真实的 `runTask` 驱动：落库的阶段是 `generating`、`rejected`、`awaiting_confirm`，以及一个闭集之外的字符串，都交给生成引擎。纯函数的矩阵只证明规则本身；驱动把读到的阶段交给规则的那一步原先没有用例（把 `rejected` 当成 `executing` 交出去，94 例全过）。

**F5**：`BT/rfc370-agent-material-compiler.test.ts` 加一条，声明是 `Record<RuntimeKind, …>` 的对象字面量，键等于闭集，用 `readFileSync` 与语法树只读那一个文件（改用语料助手会改变批池归类）。`BT/rfc282-c0c2-runtime-fence.test.ts` 加一条：三个对象自带的名字，取驱动一律抛错，宽松取法得 `null`。

**F6**，加在 `BT/rfc359-ac10-maintenance-service-seam.test.ts`：

- 十八种可调度作业落库的载荷与手写的预期逐字段相等；先断言没有准入失败、每个键恰好一条，再比内容。
  逐个用 `runSoon` 准入，只统计 `slotKey` 以 `immediate:` 开头的：服务一启动就会以 0 毫秒延迟另外准入一条 `intentRecovery`（`maintenanceCatalog.ts:40-47`），`slotKey` 以 `boot:` 开头，不分开就会数出两条，先后还看时序；
- `lifecycleInvariants` 的 `since` 取自当前时间，不能与字面值比：记下调用前后的时间，断言它落在“各减两小时”之间；
- 没设的可选设置：`gitCloneTimeoutMs` 不出现（用 `Object.hasOwn`），草稿保留 24 小时，令牌审计 90 天；
- 保存设置后下一次准入用新值；
- 启动那次：不变量扫全部，意图恢复带启动快照。不真等那 5 秒：用该文件已有的 `scopedSpies` 截住 `setTimeout`，启动后按延迟取出 0 与 5000 毫秒的两个回调，恢复 `setTimeout` 后直接调用；
- 在途名单取不到时只有这一次失败，别的作业照常；
- 每小时那一次不变量扫描：它自带范围，上面逐个 `runSoon` 的用例看不到它。截住定时器后触发这一次，断言它扫的是最近两小时（§5.2 把这一行改成用同一个常量；把窗口写成一小时，原先没有用例变红）。

`humanGateRecovery` 不在作业目录里，走不到准入，它的那一行只由编译保证。

**F7**，加在 `BT/rfc152-ws-channel-registry.test.ts`：五个频道各发一个表外的消息，判定与 §6.1 的表相同；普通用户收得到看得见的工作流的新建与更新消息，收不到看不见的。两组在旧代码上同样通过。

### 8.4 验证结果

全部在仓库之外的副本里做，2026-12-25；试验的改动都没有入库。验证分四步：种回缺陷与临时加取值，整套用例，实现门，修完之后再验。

**一、种回缺陷。** 起草时点名的 14 处，每处都有用例变红：

| 种回的缺陷 | 变红的用例 |
| --- | --- |
| F2 接上 resolver 却留着类型比较 | `input-port-policy-surfaces`：`files` 接 `list<path<*>>`；声明里的名字兼容、不在的不兼容；call-workflow 规划新增与复用。`workflow-edge-insertion`：call-workflow 之前插入代理。共 4 例 |
| F2 只放开改名的名单（返回一个内容没变的新对象） | `workflow-transition`：四种节点“端口名真的变了”各一例；call-workflow 在声明的输入之间挪边。共 5 例 |
| F2 把 resolver 传进清理下游边的函数 | `workflow-transition`：换到另一个子工作流、换到解析不到的子工作流，下游边仍在。共 2 例；无关编辑那一例不红（§1.5） |
| F2 重新打开时不清空选择 | `connection-dialog`“先关后开”4 例；五个状态各自单独不清，分别有 1～3 例变红 |
| F2 关闭时不把键记成空 | 对同一来源节点再打开回到初值；先前选过的声明输入让位给默认值。共 2 例 |
| F2 小 effect 不依赖来源端口 | 清空名字之后换来源端口，得到新来源的名字 |
| F2 默认名不避开包装器的参数 | 默认名不占用别的来源接好的参数 |
| F2 来源列表从去掉原边的定义算 | 重连时来源名没有声明的两例（来源是代理、是工作流调用） |
| F2 颜色只看规划结果 | 没有创作权连脚本、连代码平台调用；重连时原目标受保护；扇出里的工作流调用解析不到、没有声明输入。共 5 例 |
| F3 无条件给“打开”按钮 | `rfc271-import-dialog`：新建的能力模板、复用的能力模板各一例 |
| F4 批准时把列改成 `dag` | `rfc167`：批准那一例的落库断言（期望 `dw-generate`，得到 `dag`） |
| F5 只换表，取驱动仍用旧的判断 | `rfc370`：`__proto__`、`constructor` 两例；`rfc282`：对象自带的名字不是运行时种类 |
| F6 建表时取设置 | `rfc359-ac10`：保存设置后下一次准入用新值 |
| F7 去掉评论修改的规则，或把它写成 `NO_REFRESH` | `rfc152-ws-double-mount`：评论修改后别的标签页立刻刷新 |

点名之外另种的，逐类都有用例变红：策略表逐种类改一格（14 种各一次，共享包、后端、前端三处都红）；17 个“不刷新”的键逐个改成刷新；六类资源的落点与刷新键逐个改错；五个频道对表外消息的处理逐个翻转、逐个改成抛错；载荷表里漏必填字段、漏可选字段、拼错字段名；引擎选择表改一格。

起初没有任何用例变红、因此补了用例的有 13 处：

| 种回的缺陷 | 补上的用例 |
| --- | --- |
| 对话框提交的点击处理自己另写一份条件 | `connection-dialog`：提交处理读的就是禁用按钮的 `canSubmit`（读源码；禁用的按钮 React 不调处理函数） |
| 换选目标时“复用”不回到“新增” | 在一个代理上选过“复用”，换到另一个不带过去 |
| 换选目标时所选的声明输入不清 | 在一个工作流调用上选过的声明输入，换到另一个不带过去 |
| 手改的扇出类型对所有来源端口生效 | 手改的类型只属于改它时的那个来源端口 |
| 点“新增输入”不清手填的名字 | 点“新增输入”回到默认名 |
| 点“复用”不清所选端口（目标是代理这类） | 再点“复用”回到第一个已有的输入 |
| 画布算出了插入步骤的原因却没交给候选 | `rfc270-palette-permission`：真实画布上在边上插入步骤，三种原因各到得了候选 |
| 画布没把权限原因交给对话框 | 同上文件：重连一条接在受保护脚本上的边 |
| 画布建上下文时没带工作流清单 | 同上文件：清单到得了两个对话框 |
| 画布先问规划、后说目标的原因 | 同上文件：原因的次序 |
| F7 去掉表外消息的提前返回 | `rfc152-use-ws-invalidation`：直接调 hook 的监听器，不抛错、不刷新（§6.2） |
| F4 驱动把 `rejected` 当成 `executing` 交给选择规则 | `rfc167`：落库的四种阶段经真实的 `runTask` 各走一遍 |
| F6 每小时那次扫描的窗口写成一小时 | `rfc359-ac10`：每小时那一次扫的是最近两小时 |

新旧两个方向：把旧的 hook 换回来，只有评论修改那一例变红，17 个“不刷新”的用例在旧代码上都通过；把旧的导入对话框与译文换回来，变红的是能力模板的三例。F6 新增的用例在旧的 `maintenanceService.ts` 上全部通过，F7 后端对表外消息的五例在旧的频道表上全部通过，与“内部整理、结果不变”相符。

**二、临时加取值（AC-14）。** 每次只加一个取值，三个包各跑一次类型检查，随后还原；首尾各一次不加取值的基线，三个包都是零报错。设计点名的位置全部报错：

| 闭集 | 类型检查在哪里报错（设计点名处） | 另有（设计没有点名、同样报错的生产代码） |
| --- | --- | --- |
| 节点种类，什么都不填 | `SH/nodePorts.ts` 的 `INPUT_PORT_POLICY` 缺键 | `PORT_DERIVERS`、节点行为表、节点引用表、节点尺寸表；前端的检查器、画布节点、节点面板三张表；后端的教学注册表、`runLiveness.ts`、`nodeExecution.ts` |
| 节点种类，策略填 `edge-named` | `dropTarget.ts` 的 `CARD_BODY_DROP`、`workflow-transition.ts` 的 `EDGE_NAMED_RENAME_SCOPE` 各缺键 | 同第一行，策略表不再报 |
| 节点种类，策略填 `declared` | `workflow-connection-plan.ts` 的 `DECLARATION_RESOLVED` 缺键 | 同上 |
| 节点种类，策略填 `fixed` | `workflow-connection-plan.ts` 的 `FIXED_INPUT_PORTS` 缺键 | 同上 |
| 节点种类，策略填 `none`（对照） | 四张按策略的表都不报，符合设计：不接输入的种类没有要回答的问题 | 同上 |
| 输入端口策略 | `inputPortChoices`、`edgeTargetPortRenameBlock` 缺返回；`ACCEPTS_GENERIC_INBOUND` 缺键 | 无 |
| 改名范围 | `workflow-transition.ts` 执行改名的 `switch`，不能赋给 `never` | 无 |
| 可打包类型 | `resource-package-surfaces.ts` 的落点表缺键；两份译文缺键 | 前端导出接口两个文件；后端资源包的权限表、预览、落库与命令行 |
| 任务主体种类 | `resolveTaskEngineSelection` 缺返回 | `taskSubject.ts`、`executionOutcome.ts`、`migration/task/lookups.ts`、`taskCreationParticipant.ts`、`scripts/perf-seed.ts` |
| 工作组模式 | `deriveWorkgroupDispatch` 缺返回 | 前端 `workgroup-mode.ts`；后端 `workgroupMutationParticipant.ts` |
| 动态工作流阶段 | `DISPATCH_OF_PHASE` 缺键 | 同文件取表处 |
| 工作组派发方式 | `ENGINE_OF_DISPATCH` 缺键 | 同文件取表处 |
| 任务引擎种类 | `runTask.ts` 建注册表缺键 | `taskEngineApplication.ts` |
| 运行时种类 | `DRIVERS` 与 `nativeMaterialBuilders` 两张表同时缺键 | 按种类取表的 `runtimeProfile.ts`、`frozenTaskRuntime.ts`、`taskAgentRun.ts`、`mcpDiagnosticRunner.ts`，以及落库、CrewStation 与装配处 |
| 维护作业键 | `MAINTENANCE_PAYLOAD_BUILDERS` 缺键 | 载荷 schema `maintenanceJobPayload.ts`、处理器 `maintenanceJobBindings.ts`、设置页作业名 `settings.tsx` |
| 消息：单任务 | 前端 `useTaskSync.ts`、`useClarifyWs.ts` | 后端不报，符合设计 |
| 消息：任务列表 | 前端 `useTasksSync.ts`、`useTaskOperationsSync.ts`；后端任务列表频道 | 无 |
| 消息：工作流 | 前端 `useWorkflowSync.ts`；后端工作流频道 | 无 |
| 消息：工作组 | 前端 `useWorkgroupSync.ts`；后端工作组频道 | 无 |
| 消息：记忆 | 前端 `useMemoryWs.ts`；后端记忆频道 | 无 |
| 消息：运行观测 | 前端 `observationLive.ts`；后端运行观测频道 | 无 |
| 消息：蒸馏作业 | 前端 `useMemoryDistillJobWs.ts` | 后端不报，符合设计 |
| 消息：定时任务 | 前端 `useScheduledTaskWs.ts` | 后端不报，符合设计 |
| 消息：意图会话 | 前端 `useIntentSessionsWs.ts` | 后端不报，符合设计 |

九个有规则表的联合，前端的表全部报错；后端恰好是按种类分派的五个频道报“不能赋给 `never`”。第 12 张规则表是 `useMcpRuntimeTestsWs.ts`：它的消息只有一种，把类型临时扩成两种之后同样缺键。
`SH/schemas/ws.ts` 里另有没有规则表的联合，不在这九个之内：批量导入、在线状态与服务端控制消息各加一种，两端都不报。这不是本 RFC 的范围，加消息时没有提醒这件事记在这里。
顺带核对：调用 `createWorkflowSemanticContext` 时少传 resolver，`EdgeInspector.tsx` 报缺参数；维护作业的表里删一个键、少写一个必填字段、该给字段的键误用空载荷，都报错。
后端的 `never` 本身没有用例守着：删掉那两行，行为用例不会红。这是有意接受的，不为它写读源码文字的用例，证据就是上面的试验。

**三、整套用例**（实现门之前的候选；后端在与 CI 同一镜像的 Linux 容器里按 CI 的命令跑）：

| 范围 | 结果 |
| --- | --- |
| 后端核心层，SQLite，四个分片共 3049 个文件 | 第一遍 26910 例通过、10 例红、38 例跳过，当时机器负载 20～50。负载低一些时重跑分片 1～3，只剩 `cli.test.ts` 的 doctor 一例 |
| 守卫 | `tests/architecture` 的 152 个文件加三份语料清单的 200 项，共 261 个不同文件，都属于核心层，随分片跑过 |
| 文档合同用例 | 18 个文件 111 例、共享包 19 例通过；改动的 8 个 markdown 文件里 735 个相对链接都指向存在的文件（没有跑 Lychee，锚点没有查） |
| 改动的 11 个后端用例文件 | SQLite 各单跑 3 次，33 次全过；PostgreSQL 17 各一次，226 例通过、1 例红 |
| 黄金语句（AC-15），15 个文件加 `rfc678` | 录制文件、`packages/backend/db` 与接口合同与改动前的代码没有差异。SQLite 427 例通过；PostgreSQL 420 例通过、7 例红 |
| 前端全量，乱序，两遍 | 921 个文件、8839 例，两遍全过 |
| 共享包、system-mocks | 2502 例、69 例通过 |
| 读前端源码的后端用例 165 个文件，SQLite | 1762 例通过、1 例跳过、1 例红 |
| 类型检查、lint、格式、依赖检查、批池清单、前端生产构建 | 通过 |
| 端到端，plan §5 的十个规格，chromium，macOS | 81 例全过，没有重试。这些规格里没有脚本、调用类节点与能力模板，证明的是原有行为没有退化 |

这一步查出并修掉一处本 RFC 自己带进来的缺陷：重连跨扇出边界的边，留在原名会顶掉别的边（§1.6 的让位规则由此而来）。

**四、实现门与修完之后的复验。** 实现门见 §9。它的意见分两批修，每一批由写的人之外的人合并、复跑，再由另外的只读评审复看；第二次复看又查出对话框的几处窄情形，作为第三批修掉，见下文。前两批：

| | 第一批 | 第二批 |
| --- | --- | --- |
| 修了什么 | 实现门的五处必须改的（§9），重连时跟着边的现状走，再选已选中的目标不动，插入步骤补“没有声明输入”的原因，补用例缺口 | “复用”之后边被挪走不再顶别的边；边不在了不能提交；封闭列表的默认值避开保留名；看不到任务的评审者也能看到其余文档的评论 |
| 复看结论 | 对话框与界面走查两位“不通过”，各一处必须改（即第二批的前两项）；实时消息一位“改后通过” | 两位都是“改后通过”，没有必须改的 |
| 合并时查出的 | 两例用例不够尖锐、一例用例的前提写错，已改 | 一处产品缺陷：选过“复用”的节点被删后，在换上来的节点里打一个字会切回“复用”。已修并补用例 |
| 新用例在旧代码上 | 93 个新用例名，39 个红，54 个只增加覆盖 | 63 个新用例名，36 个红，27 个只增加覆盖 |
| 合并时种的缺陷 | 22 处，21 处被抓；剩的一处画布触发不了 | 22 处，17 处被抓。剩 5 处：1 处与原代码等价，1 处引出上面那处修复，3 处没有用例看着 |
| 复看时种的缺陷 | 对话框 65 处抓到 47 处，实时消息 40 处抓到 32 处 | 对话框 44 处抓到 33 处；没抓到的 11 处里 7 处有看得见的后果 |
| 随机走法 | 对话框两批种子 600 与 2500，3 次变红都是那处必须改的 | 3300 串操作，3 次变红，都出自手填的名字带到扇出包装器里的另一个目标上；第三批修掉 |

第一批复看时没被抓到的缺陷：对话框里有看得见后果的 7 处，第二批补了用例，重种后都变红。实时消息里，“新增评论不再刷新列表、待办计数与轮次”一处补了用例，没有重种；“不刷新”写成 `() => []` 就查不到的一处没有补，已记积压。第二批复看留下的两处窄情形、一处小项与用例缺口，在第三批处理，逐条见 §9.2。

第二批合并之后的代码跑过：

| 范围 | 结果 |
| --- | --- |
| 前端全量，乱序，两遍 | 922 个文件、8991 例，两遍全过 |
| 共享包 | 2501 例通过、1 例红；套到上库时的主干之后再跑，2502 例全过 |
| 类型检查、lint、格式、依赖检查、批池清单 | 通过；套到上库时的主干之后又各跑一遍，通过 |
| 套到主干之后 | 改过的前端用例 17 个文件 563 例、后端用例 11 个文件 228 例通过；`tests/architecture` 152 个文件 1827 例通过、4 例跳过 |
| 构建出来的程序 | 走过第 17、18 条与第 2、9 条的新行为，中英文各一遍；第 16 条重走了一遍中文（中英文在第一批之后走过）。都与预期相符 |

第一批合并之后另跑过读前端源码、实时频道与维护作业相关的后端用例 147 个文件，SQLite：1801 例通过、1 例跳过、1 例红。

**第三批**只改 `ConnectionDialog.tsx` 与它的用例文件，写完由另一位只读评审复看：

| 看什么 | 结果 |
| --- | --- |
| 修了什么 | “复用”只认选中的输入；手填的名字只用在填它的目标与之后亲手换过去的目标上；它带到扇出包装器里撞上参数或往外交的输出就让位；上一次打开时选过、被删掉又恢复的目标不再带到下一次 |
| 对话框的用例 | 230 例全过：原有 201 例一条没改，新增 29 例。新增的在修之前的代码上 15 例红，各红在标题说的那一处；另 14 例守的是原来就对的行为 |
| 与修之前逐格比 | 两张形状表（125 格，与 232 格的 7007 次）、两组固定操作（2 串、7 串）没有差别；另外四组里，26 串差 1 串，20 串差 1 串，15 串差 5 串，8 串差 2 串，每一处都由上面四项解释 |
| 随机走法 | 写的人走 4000 串：修之前 68 串红，修之后全过；其中 3334 个状态按着“复用”，60 个状态复用的输入已经没了。复看的人另写一份走法，每个状态都与按规则推出的方式与名字比（反问节点与包装器作目标时，名字不逐一比，只做一般检查）：修之后 4300 串全过（约 78000 个状态、57000 次提交），修之前 300 串里 63 串红 |
| 种的缺陷 | 写的人种 55 处，7 处漏掉，给其中 3 处补了用例；剩 4 处，没有后果或走不到。复看的人种 47 处，抓到 39 处；漏掉的 8 处里 4 处没有后果，4 处有看得见或可能的后果，记入积压“RFC-740 有几处判断没有用例守着” |
| 前端全量，乱序，一遍 | 922 个文件、9020 例全过 |
| 类型检查、lint、格式 | 通过（类型检查只跑前端；lint 与格式只查这两个文件） |
| 复看结论 | 没有必须改的，也没有应该改的，两条小项：手填的名字让位之后不再回来（写进 §1.6，不改）；上面 4 处缺陷没有用例看着 |

第三批没有在构建出来的程序上走过，别的标签页里的删除只在组件测试里、用画布算出的属性试过；端到端用例与后端用例没有为它重跑（后端没有改动）；前端全量是在套到主干之前的代码上跑的。

**归了因、没有改的红：**

| 红的用例 | 归因 |
| --- | --- |
| `cli.test.ts` 的 doctor 一例 | 容器里故意不放模型程序，改动前的代码同样红 |
| 核心层第一遍的其余 9 例 | 一例是镜像里缺 `jq`，装上后不红；其余撞时限、启动超时或比较实测耗时，都在本 RFC 没有碰的文件里，负载低一些的第二遍都不红。改动前的代码没有跑整分片，“同样会这样”是从报错与单跑推断的 |
| `rfc395-task-definition-boundary`，PostgreSQL | 撞 20 秒时限；单跑改动前后各 3 次都不红 |
| `rfc688` 的 7 例，PostgreSQL | 都发生在 Docker 虚拟机卡住的那一次，没有一例报录制不一致；单跑改动前后各 3 次都不红 |
| `rfc633-projection-jobs`，单跑时 | 用例的时序，改动前后各 23 次里红 1 次；主干另行修好 |
| `rfc642-legacy-actor-retirement-boundary` | 撞 15 秒时限；单跑改动前后各 3 次都不红 |
| `rfc632-ci-parallel-and-acceleration` | 撞 15 秒时限；单跑要 13～14 秒，改动前后一样贴着上限 |
| 共享包 `rfc302-workflow-layout-source` | 撞 5 秒时限，单跑 2.1 秒 |
| 前端 `tasks-list-surgery`、`rfc490-clarify-route` 各红过一次 | 出在一对互相重叠、不作数的运行里。后者与主干已修的一处草稿保存泄漏相符；前者原因没有查明，本 RFC 没有碰它与它测的页面 |

**没有跑，或没有在后两批之后的代码上重跑的：** 迁移层；PostgreSQL 上的整个核心层；Linux x64（容器是 arm64）；webkit 与 Windows。后端核心层整套、PostgreSQL 上的改动文件与黄金语句、端到端十个规格，只在实现门之前的候选上跑过；此后后端的生产代码只改了一处注释。临时加取值的试验也没有重做。这些以上库后的 CI 为准。

### 8.5 会被顺带打红的守卫与账本

- **批池清单**：新建后端用例文件而不同步 `scripts/ci/backend-shared-pool.ts`，`BT/architecture/rfc629-ci-optimization-invariants.test.ts` 会红。本 RFC 对它的改动有两处，都由同步命令写出：
  新文件 `rfc740-task-engine-selection.test.ts` 进了 `SHARED_BATCH_POOL_FILES`（798 → 799）；`rfc359-ac10-maintenance-service-seam.test.ts` 离开了 `SQLITE_APP_BATCH_POOL_FILES`（1472 → 1471）与 `PURE_SQLITE_UNIT_BATCH_FILES`（638 → 637），因为它新加的用例直接换掉日志的输出口（`setLoggerStdoutWriterForTest`），批池的分析不许同进程的文件这样做；它从此单独跑。
- **守卫登记**：`BT/architecture/census.ts` 按目录与文件名认守卫，新文件名避开那些字样。
- **读源码路径的用例**：F4 搬走函数之后，`rfc167`、`rfc395-task-definition-boundary` 两处路径要改。
- **按源码文字取窗口的前端用例**：`FT/usetasksync-clarify-directive-refresh.test.ts`、`clarify-node-click-nav.test.tsx`、`call-node-click-nav.test.tsx`、`usetasksync-wg-frames.test.ts`，所以 `NO_REFRESH` 的新键放在表末尾。
- **导出要有生产读者**：`BT/architecture/rfc735-export-readers.test.ts`。策略表、材料表与载荷表都不导出。
- **黄金语句、结构账本、迁移种子、接口合同**：不涉及，不应有重录。

不新增端到端用例：判断都在纯函数与组件里，既有的画布与导入用例证明接线；加用例还要登记能力账本。

## 9. 设计门与实现门

### 9.1 设计门

2026-12-24，三个独立的只读评审，只审功能，各看一面：事实与行号；行为与测试；与总纲的契合、可行性。都只读源码，没有运行用例或类型检查。三位的结论都是“改后通过”。

| 评审 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- |
| 事实与行号 | 2 | 3 | — |
| 行为与测试 | 4 | 4 | 1 |
| 契合与可行性 | — | 4 | 1 |
| 合计 | 6 | 11 | 2 |

十九条里有几条说的是同一件事。逐条回到源码核过，全部成立，都已折入。改动最大的 §1.6 当天又复看了一次，见本节末尾。

| 最要紧的发现 | 改了什么 |
| --- | --- |
| 对话框不卸载，“用户选过的来源端口优先”会把上一次的选择带进重连，悄悄改掉边的来源。这是草案新引入的缺陷 | §1.6 重写：只存用户亲手选过的，每次打开清空；§8.1 加先关后开的用例 |
| “换选目标后名字按来源端口取”做不到：画布里默认名早已定成 `input`；重连评审或工作流调用的边再换目标，仍带走封闭的端口名 | 同一处重写。默认名随之从 `input` 变成来源端口名，另列为 proposal §4 第 15 条 |
| “旧边的目标是四种之一时都能插入”说得过满 | proposal §4 第 5 条与 AC-3 写明工作流调用的条件；§1.8 给出原因，用户不再只看到一句英文 |
| 第 9 条把“今天”的触发来源写成了工作流清单 | 改成画布与代理清单 |
| 新写的代码自己留了两处“是甲，否则按乙” | 固定端口改成穷尽的表，改名范围改成带穷尽检查的 `switch`（§1.3、§1.5） |
| “没有声明输入”的提示会对 input、反问节点误报；从扇出包装器外接入时，列不出输入也能提交 | 提示只对 `declared` 显示，成立时一律不能提交（§1.6）；proposal §5 加一行 |
| “加一种消息，两端全报”不成立，后端只有五个频道按种类分派 | §6.4、AC-14 与 plan T7 |
| 与两份旧 RFC 的原文不同而没有写明 | §0.4：取代 RFC-332 §5.2 的一句，RFC-271 AC-13 不适用于没有页面的类型 |
| 维护作业的用例照字面写会偶发失败 | §8.3 写明怎样避开启动作业、5 秒延迟与当前时间 |

其余几条：工作流调用作来源且已有出边时的变化（第 4 条）；评审刷新只对任务里的评审成立（第 14 条）；剩余按模式的比较补全（§0.2）；批池清单与 `docs/code-map.md` 的任务归属（plan §2）。

**没有整条不采纳的。** 有选择的三处：

- 解析不到的三种原因合成一句，没有分成三句。resolver 对三种情形都返回 `null`，分开要另加判断；改的是 proposal §4 第 3 条的说法。
- 扇出包装器外接入的情形，没有给 AC-2 开例外，而是让对话框一律不能提交。显示着“列不出输入”却能提交，说不通；这种图后端本来就判错。
- 按 `leader_worker` / `free_collab` 区分的比较没有逐条列，§0.2 给出重查的命令。它们数量多，与选引擎无关。

**复看**。2026-12-24 同日，一个只读评审，只审功能，只看重写后的 §1.6 与相关的 proposal 条目、用例。没有运行用例、没有点界面；把当时的草案配上桩函数在仓库外过了类型检查与 effect 依赖检查，没有报错。结论“改后通过”：必须改 1，应该改 4，小项 3。八条逐条回到源码核过，全部成立。
折入时改过的草案没有再送评审，也没有再过类型检查。

| 编号 | 发现 | 改了什么 |
| --- | --- | --- |
| M1（必须改） | 默认名改成来源端口名后，从扇出外接到成员时，默认提交会顶掉包装器上别的来源接好的参数 | §1.6 的默认名避开这些参数名；§0.4 第 1 条、§7.1、§8.1；proposal §4 第 15 条与 AC-6 |
| S1（应该改） | 小 effect 的依赖少了来源端口；“今天也是这样做的”不属实 | §1.6 依赖改成 `[reusablePorts, sourcePortName]`，更正那一句 |
| S2（应该改） | 重连时，没有声明的来源端口名会被悄悄换成第一个输出 | §1.6 来源列表改从 `props.definition` 算（现在从显示着的那份定义算，边不在了时是 `lastGraph`）；proposal §4 第 4 条；AC-6 注明目标端口过期时取默认值 |
| S3（应该改） | 有拦截原因而规划判兼容时，会用成功的样式显示原因；两个原因同时成立时没写先后 | §1.6 定义 `blockReason`，按钮、文字、颜色都从它推；§1.8 同步；AC-5 |
| S4（应该改） | §8.1 缺六类用例 | 全部补进 §8.1 |
| m1（小项） | 没写明关闭时也要把键记成空 | §1.6“每次打开都清空” |
| m2（小项） | “每次打开都重新开始”说满了 | proposal §4 第 15 条写明目标节点与分片 / 广播仍留着上一次的 |
| m3（小项） | 目标是 input 或 code-round 时，会变成空的下拉框 | §1.6 沿用今天的文本框；§1.9 注明 |

没有不采纳的。S2 给了两种改法，取第一种（来源列表仍列得出原名），没有取“只改文字”：悄悄改掉边的来源正是 §1.6 要避免的。
m3 说这两种目标“两边都不能提交”，这对普通连接成立；从扇出包装器外接进去时规划只看外侧来源，今天就能提交，§1.6 照实写了，行为不改。

### 9.2 实现门

2026-12-25，全部实现与用例写完并跑过整套用例之后做的。七位独立的只读评审由本会话派生，只审功能，各看一面，互不知道对方的意见：

| 看什么 | 结论 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- | --- |
| 连线规则：策略表、规划、拖线、改名、插入步骤 | 改后通过 | 1 | 2 | 2 |
| 连接对话框的状态与重连 | 不通过 | 2 | 4 | 2 |
| 资源包导入与实时消息 | 不通过 | 1 | 1 | 3 |
| F4、F5、F6 改动前后是否等价 | 改后通过 | — | 1 | 1 |
| 用例能不能抓到缺陷 | 改后通过 | — | 7 | 3 |
| 需求、验收标准与文档逐条对照 | 改后通过 | 1 | 2 | 4 |
| 在构建出来的程序上中英文逐条走 | 改后通过 | 1 | — | 1 |
| 合计 | | 6 | 17 | 16 |

六条必须改的里有两条说的是同一件事，实际是五处，都已修：

| 发现 | 改了什么 |
| --- | --- |
| 来源端口叫 `questions` 时，默认名就是这个保留名，对话框一打开就提交不了 | §1.6 默认名避开保留名 |
| 原样重连一条接在共用的声明输入上的边，另一条边被删（两位各自查出） | §1.6 `staysOnDeclaredInput` |
| 往扇出包装器里接时，默认名会撞上包装器往外交的输出名，聚合器的输出边被删 | §1.6 `othersParameters` 把它们也算进去 |
| 多文档评审里，第一份以外的文档看不到别人对评论的增、改、删 | §6.2 `versionBodies` |
| 原样重连把边挪到列表末尾，共用输入的几份内容换了次序；用两个真实的任务核过 | §1.5 留在原位 |

F4～F6 没有查出结果上的差别：引擎选择比了 402 格，401 格相同，不同的一格是试验装置里三个任务同时抢一份 git 设置造成的，两边落库的引擎种类仍相同；维护作业比了 5130 次准入与 360 行失败日志，逐字节相同。
评审一共种了四百多处缺陷。看用例的那一位种了 294 处，234 处被抓，没有查出产品缺陷；漏掉的里挑了一批补成用例。
修完之后又复看了三次，结论与查出的问题见 §8.4 第四步。第二次复看时对话框没有必须改的，留下五条，当天在第三批处理：

| 发现 | 怎样处理 |
| --- | --- |
| 手填的名字跟到没有人选过的节点上；带进扇出包装器里时，还会顶掉包装器往外交的输出 | 已修，§1.6“手填的名字属于哪个目标”与让位规则 |
| 点过“复用”之后，同一节点上别的边在别处增删，对话框换成另一个输入，提交时顶掉没有人选过的边 | 已修，§1.6“‘复用’只认选中的那个输入” |
| 四处有看得见后果的缺陷没有用例看着 | 各补了一例 |
| 上一次打开时选过、被删掉又恢复的目标，成了下一次新连接的目标 | 已修，§1.6“每次打开都清空” |
| 几处较小的用例缺口 | 补了两例；有一例很难变红（“关掉后再开新连接，用现状”），原样留着 |

第三次复看没有必须改与应该改的，两条小项都没有改代码：

| 发现 | 为什么不改，记在哪里 |
| --- | --- |
| 手填的名字在另一个目标上让位之后，换回原来的目标也不再出现 | 与“和已有输入重名就让位”的规则一致，没有顶掉任何别的边；写进 §1.6 与 proposal §4 第 16 条 |
| 种回四处缺陷，对话框的用例仍全过：来源端口换了却不重算包装器的参数（lint 的依赖检查会拦下）；打字时不清“换过去的目标”；按着“复用”时手填的名字不让位；只与已有输入重名也记成“知道会顶掉参数” | 现在的代码是对的；与别的用例缺口合记在积压“RFC-740 有几处判断没有用例守着” |

**没有修的，与理由。** 除另注明的以外，改动前就这样，各记一条积压（`docs/audit-backlog.md`，标题见 plan §4.3）：

| 是什么 | 为什么不在这里修 |
| --- | --- |
| 子工作流声明了叫 `questions` 的输入时，对话框接不上；已经接在上面的边也不能原样重连 | 编辑器按名字拒绝，比运行时宽。放开之前要把按名字认反问通道的地方逐处看过 |
| 往扇出包装器里接时，亲手填一个与往外交的输出同名的参数名，会删掉聚合器的输出边 | 默认名已经避开，预览也写明替换哪条边；规划器要不要改是另一个判断，校验器认为两边同名合法 |
| 没有脚本创作权时，交给脚本的包装器参数，外侧那条边仍能在边检查器里改名，保存时才被拒 | 本 RFC 只看边直接接到的节点（§1.7） |
| 中文界面里规划器有三句英文原因 | 与闭集无关，是整份规划器的文案问题 |
| 任务结束或工作组关闭澄清后，澄清页仍显示在等回答 | 要在关闭之后另发一条消息或加轮询，前端重取补不上（§6.1） |
| 工作流被授权给正在编辑的人时，他的工作流清单不刷新 | proposal §3 的非目标 |
| 原样重连扇出包装器自己的出口边，会多出一条包装器接到自己的边 | 判断内外时没有把包装器自己当作一端排除，与这次改的规则是两处 |
| 选中的边在别的标签页被删掉后，画布仍画着它 | 出在画布的选中状态；对话框已会写明边不在了 |
| 评审页：正在编辑的评论在别处被删掉后，键盘快捷键不再响应 | 编辑状态没有随评论消失而清掉。第一份文档上早已如此，第 17 条之后其余文档上也会 |
| 评审页：新到的评论落在正选中的那一段里，选区会丢 | 同上，第一份文档上早已如此 |
| 归档评语的选择器：后台重取失败时，整个选择器换成错误提示 | 评论消息现在也会让它重取，所以是本 RFC 之后才更容易碰到；要失败的请求与开着的选择器同时出现，点“重试”即恢复 |

另有几处判断现在是对的，种回缺陷却没有用例变红，例如往外接时提示里内外两端的节点名、自动打开之前核对是不是这一次导入。合成一条积压“RFC-740 有几处判断没有用例守着”。
核对澄清页那一条时另查出两处工作组的旧缺陷，与本 RFC 无关，也各记了一条积压（plan §4.3 第 19、20 条）。

## 10. RFC-294 演进

与本 RFC 同批更新，行文照各文件现有的写法：

| 位置 | 改成 |
| --- | --- |
| [plan](../RFC-294-backend-layered-target-architecture/plan.md) §9.1 开头 | “编号在立项时登记”改为指向本 RFC |
| plan §9.1 第 2～7 行 | 逐行标完成并链到本 RFC；第 2 行注明“动手前先核”的两点已核，结论成立；第 7 行的已知刷新缺口写成四条积压 |
| plan §9.2“新增节点种类” | 从“要加的维度”里去掉输入端口策略，注明它已在 `packages/shared/src/nodePorts.ts`，新种类在那里填 |
| plan §9.2“第四种任务引擎” | 触发与第一步不变；注明选择规则已是一份；剩下直接比较“是不是动态工作流”的，照 §0.2 写成 task-execution 里九处、共享包两处、前端七处，并附重查的命令 |
| plan §9.2“第三种运行时”“新增维护作业” | 不变：合成一处注册、载荷由 owner 给出都还没做 |
| [design](../RFC-294-backend-layered-target-architecture/design.md) §5 的 2026-12-24 补注 | “在用的选择规则有两份……缺省还不同”改为已合成一份，位置在 `domain/taskEngineSelection.ts`；冻结的一份仍不并入 |
| design §12“维护作业的载荷” | 归属的偏差保留；注明穷尽化已做 |
| design §17.2“节点种类” | 把守的一栏加输入端口策略；薄弱处去掉“前端连线语义的几份手写名单” |
| design §17.2“任务引擎” | 把守的一栏加选择函数；薄弱处去掉“选择规则有两份且缺省不同”，留下按模式的比较，照 §0.2 写：task-execution 九处，共享包与前端另有九处 |
| design §17.2“运行时种类” | 材料构建器移到把守的一栏 |
| design §17.2“资源类型” | 把守的一栏加可打包类型的落点表；薄弱处去掉“前端的跳转与刷新名单” |
| design §17.2 加一行“实时消息的种类” | 把守：前端刷新规则表、频道的逐条判定；薄弱处：不走规则表、直接订阅的三处（在线状态、批量导入、授权同步） |

`review-2026-12-24-extensibility.md` 是当天的记录，不改。
