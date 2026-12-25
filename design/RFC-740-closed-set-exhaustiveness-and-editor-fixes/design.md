# RFC-740 设计

**路径约定**：`SH` = `packages/shared/src`，`FE` = `packages/frontend/src`，`BE` = `packages/backend/src`，`TE` = `BE/modules/task-execution`，`RM` = `BE/modules/runtime-management`，`FT` = `packages/frontend/tests`，`BT` = `packages/backend/tests`；其余从仓库根写起。
行号以提交 `81742f7fc` 为准。TypeScript 都是草案：F6 的表与 F7 的改法在内存里过过类型检查，其余没有编译过。今天的行为都来自读源码，没有在界面上点过。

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
- 按工作组模式的其他判断，归 plan §9.2“第四种任务引擎”。其中问“是不是动态工作流”的有九处：
  `TE/domain/taskSubject.ts:70`、`TE/infrastructure/executionOutcome.ts:292`、
  两条启动臂 `TE/application/launch/taskLaunchArms.ts:330` 与 `childTaskLaunch.ts:167`、
  `TE/engine/task/workgroup/workgroupTurns.ts:2652` 与 `:2734`（回合制引擎不收动态工作流）、
  `TE/application/workgroup/taskRoomCommands.ts:386`、`:520`、`:774`（批准、另存、去掉最后一个真人成员）。
  后五处都只问“是不是这一种”，是 C17 允许的窄化，本 RFC 不必改；加模式的人仍要逐处看一遍。
  另有一批按 `leader_worker` / `free_collab` 区分的比较，在回合制引擎、房间、运行分析与前端里，管的是两种回合制模式之间的差别，与选引擎无关，不在这里逐条列。
  加模式时用 `/usr/bin/grep -rnE "'(leader_worker|free_collab|dynamic_workflow)'"` 对三个包的 `src` 重查一遍。
- 材料构建器与驱动合成一处注册，归 plan §9.2“第三种运行时”。
- 维护作业的载荷由 owner 给出，归 plan §9.2“新增维护作业”。F6 只是在那之前的等价穷尽化，不算它做完。
- 工作流校验器按节点种类的分支不动。

### 0.3 偏离项（请用户确认）

1. **两个实时频道的缺省分支不是拒绝**（C17 说“缺省只能是显式的拒绝”）。`workflows` 频道对表外的消息按工作流可见性判断，运行观测频道放行，本 RFC 保持不变。
   理由：C17 要防的是新种类悄悄落进缺省分支，加了穷尽检查之后这已经编译不过；缺省分支只在运行时遇到表外的消息才走到，而这两个频道的消息都由同一进程里带类型的主题发布，只有强制转换才造得出表外的。改成拒绝，产品里没有区别，却要在“行为不变”里开一个例外。
   用户若要求五处一致：把两处改成 `return false`，§8 对应的两条断言跟着改。
2. **认不出的工作组模式仍交给回合制引擎**，不是当场拒绝。今天就是这样：该引擎会以自己的配置诊断报错，说得比选择函数清楚。旧库转来的行可能有这种值；改成拒绝会改变它们的报错。闭集之内的三种模式都有显式的分支。
3. **输入端口策略放在端口表旁边，不放进节点种类的行为表**。plan §9.2 第一行把它列为行为表将来的一个维度；同一份 plan 的 §9.1 第 2 项给的位置是 `packages/shared/src/nodePorts.ts`。取后者：它解释的正是端口表里 `dataInputs` 为空是什么意思，两张表要一起改；行为表现有的三维都是运行时行为，读它的人不看端口。取值也比 plan 写的三个多一个 `none`（没有输入）。做完在 plan §9.2 注明，免得以后再做一份。

### 0.4 其他裁定

- F2：默认动作不该替换别人接好的边。封闭端口的默认选择先避开已接线的；从扇出包装器外接到里面时，新输入的默认名也避开包装器上别的来源端点占用的参数名（§1.6）。全部端口都接了线时没有可避的，由预览写明替换哪条边。
- F2：新放开的三处入口在没有创作权时保持不可点并说明原因，与面板今天的做法一致。与创作权有关的界面只做这一件。
- F2：对话框里只存用户亲手选过、填过的东西，其余当场推导；每次打开清空（§1.6）。
- F3：没有页面就不显示按钮，不跳“最接近的列表页”。没有哪一页列着能力模板；`FE/components/observability/CapabilityName.tsx:22-60` 已有同样的做法，没有页面就不给链接。
  RFC-271 的 AC-13（`design/RFC-271-resource-config-package/proposal.md:290`，“类型与当前页不符 → 自动跳转”）写于六类时期，对没有页面的类型不适用；有页面的六类仍按它，用例见 §8.2“类型不符且有页面：真的跳转”。
- F4：取代 RFC-332 design §5.2 的一句，“`resolveTaskEngine` 的 current truth table 原样迁入 registry”（`design/RFC-332-task-engine-decomposition/design.md:268`）。真值表改放 `TE/domain/`，因为创建一侧也在 domain，不能向外取 `engine/`。
  注册表的三个键、动态工作流进入执行阶段后走 `dag`、认不出的键可见地失败（同一 RFC 的 D6）都不变。
- F7：补 `review.comment_updated` 的规则，单列为 proposal §4 第 14 条，不混在“无变化”里。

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

### 1.5 改名（`FE/lib/workflow-transition.ts`）

```ts
/** Why an edge's target port cannot be renamed; null when it can. The inspector picks its text by it. */
export type EdgeTargetPortRenameBlock = 'fixed' | 'declaration-unresolved'

export function edgeTargetPortRenameBlock(
  definition: WorkflowDefinition, edge: WorkflowEdge, context: WorkflowSemanticContext,
): EdgeTargetPortRenameBlock | null {
  // 目标不存在、包装器的边界边、系统端口：照旧，'fixed'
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
```

- `isEdgeTargetPortRenameable` 变成“原因为 null”。
- 执行时先查：`inputPortChoices` 是数组且不含新名字，返回 `edge-target-port-rename-blocked`，零改动。
- 今天三段“怎样改”的代码原样挂到三个 scope 上，写成按 scope 的 `switch`，`default` 里用 `const _exhaustive: never = scope` 做穷尽检查，不写“其余都按包装器参数”；`declared` 种类用 `this-edge`。
  **只放开“能不能改”而不补“怎样改”会留下新缺陷**：今天的三个分支都不命中时返回一个内容没变的新对象，检查器按引用判断，会当成改好了，还多出一步空的撤销。
- `disappearedOutputPorts`（`:161-163`）**不传 resolver**，加注释写明。传了之后，清单到达或子工作流改端口，会让任意一次编辑顺手剪掉 call-workflow 的下游边。

### 1.6 对话框（`FE/components/workflow-editor/ConnectionDialog.tsx`）

属性 `agents` 换成必填的 `semanticContext`，删掉自建的上下文（`:200`）；新增必填的 `targetDisabledReason: (kind: string) => string | null`（§1.8）。

**只存用户亲手选过、填过的东西，其余当场推导**：

```ts
// 来源列表从完整的定义算：重连的那条边还在，它用的名字没有声明也列得出
const sourcePorts = useMemo(
  () => portNames(props.definition, sourceNode, props.semanticContext),
  [props.definition, props.semanticContext, sourceNode],
)
// 不收输入的种类（input、code-round）沿用今天的显示：文本框，提交由规划器拒绝
const choices = useMemo<InputPortChoices>(
  () =>
    targetNode === undefined || inputPortPolicyOf(targetNode.kind) === 'none'
      ? 'open'
      : inputPortChoices(targetNode, planningDefinition, props.semanticContext),
  [planningDefinition, props.semanticContext, targetNode],
)
// null：用户没有选过或填过
const [pickedSourcePort, setPickedSourcePort] = useState<string | null>(null)
const [chosenMode, setChosenMode] = useState<TargetMode>('new')
const [typedPortName, setTypedPortName] = useState<string | null>(/* 见“每次打开” */) // 手填的新输入名
const [pickedPortName, setPickedPortName] = useState<string | null>(/* 见“每次打开” */) // 下拉里点名的目标端口
const [typedFanoutKind, setTypedFanoutKind] = useState<{ port: string; kind: string } | null>(null)

const sourcePortName =
  [pickedSourcePort, props.sourcePortName].find((name) => name != null && sourcePorts.includes(name)) ??
  sourcePorts[0] ??
  ''
const desired = sourcePortName === '' ? 'input' : sourcePortName
const mode: TargetMode = choices === 'open' ? chosenMode : 'reuse'
const pickedFrom = (names: readonly string[]) =>
  pickedPortName !== null && names.includes(pickedPortName) ? pickedPortName : undefined

// 从扇出包装器外接进来时，这个名字同时是包装器的参数名：别的来源端点占用的，默认名要避开
const takenNames = [
  ...reusablePorts,
  ...(boundary?.direction === 'input'
    ? planningDefinition.edges
        .filter(
          (edge) =>
            edge.target.nodeId === boundary.wrapperNodeId &&
            edge.boundary !== 'wrapper-output' &&
            (edge.source.nodeId !== props.sourceNodeId || edge.source.portName !== sourcePortName),
        )
        .map((edge) => edge.target.portName)
    : []),
]
const defaultNewName = nextFreeInputPort(takenNames, desired)

function currentTargetPort(): string {
  if (choices === 'unresolved') return pickedPortName ?? desired
  if (choices !== 'open') {
    return pickedFrom(choices) ?? preferredClosedPort(choices, reusablePorts, sourcePortName) ?? defaultNewName
  }
  if (mode === 'reuse') return pickedFrom(reusablePorts) ?? reusablePorts[0] ?? ''
  return typedPortName ?? defaultNewName
}
```

- **来源列表从 `props.definition` 算**，不再从去掉了原边的 `planningDefinition` 算（`:201-218`）。今天重连一条来源名没有声明的边，名字不在列表里，来源会落到第一个输出，直接提交就改了来源。`portNames` 改走 `portsInContext`，工作流调用的输出因此列得出。
- **默认名还要避开包装器的参数名**。从扇出包装器外接到成员时，成员的输入名同时是包装器的参数名（`:123-134`），规划器会删掉包装器上同名参数原来的外侧边（`workflow-connection-plan.ts:972-981`），所有读这个参数的成员都改读新来源。
  例：`feeder.answer → fan.items → inner.topic` 已接好，再把 `lister.items` 接到 `inner`。只避开成员已有的输入，默认名会是 `items`，直接提交就顶掉 `feeder` 那条；避开之后是 `items_2`。
  同一来源、同一端口占用的名字可以沿用：换上的边两端相同，读它的成员不受影响。
  手填与“复用”不受限：填了已占用的名字，与今天一样会替换，预览写明是哪条边。重连带来的原端口名按手填的算，也与今天一样。
  只管“新增输入”的默认名。目标是工作流调用时，名字只能从声明里选，没有可避的余地；这种图后端本来就判错（§1.9）。
- 扇出类型：`typedFanoutKind` 的 `port` 等于当前来源端口时用它，否则用该端口声明的类型，再否则 `string`。
- 三个 effect（`:258-268`、`:270-275`、`:287-305`）随之删除。评审不再有特判：它的 `choices` 就是一个固定端口。
- 换成一个小 effect，依赖 `[reusablePorts, sourcePortName]`（管目标节点还在不在的 `:277-285` 与朗读兼容性的 `:376-380` 照旧）：手填的名字为空，或与目标已有的输入重名，就清成 `null`，按默认名重新取。
  来源端口不能从依赖里省掉。今天这个 effect 的依赖里就有它（`:305`）：清空名字再换来源端口，会立即取新来源的名字；省掉之后名字一直是空的，提交按钮一直灰。

**每次打开都清空**。对话框一直挂在画布上，只切换 `open`；关闭时来源节点传的是空串（`WorkflowCanvas.tsx:3412-3416`），组件的状态会跨次保留。

- 判据是“打开着的这一次”：`open` 为真时由来源节点 id 与 `replaceEdgeId` 组成，否则为空。每次渲染都与上一次记下的键比较，不同就记下新的键，**关闭时也要记成空**；新的键非空时，再把上面几个状态设回初值。只在非空时才记，同一个节点关掉再开，键没有变，就不会清空。在渲染时比较上一次的值并设状态，不用 effect：不会先画一帧旧的选择，也不必在依赖数组里省略属性。取代 `:249-256`。
- 初值：`chosenMode` 是 `'new'`，来源端口与扇出类型是 `null`，`pickedPortName` 是 `initialTargetPortName ?? null`。`typedPortName` 只在原目标是 `edge-named` 时取 `initialTargetPortName`，否则是 `null`，这样评审与子工作流的端口名不会混进手填的名字。首次挂载用同一个函数取初值。
- 不清空的有两样，与今天一样：目标节点，有 `initialTargetNodeId` 就设成它，没有时留着上一次的；扇出的分片 / 广播角色，留着上一次的。
- **只写“用户选过就优先”而不清空会造出新缺陷**：先在节点 X 上选过来源 `a` 再关掉，之后重连 `X.b → Y`，默认来源会变成 `a`，直接提交就悄悄改掉了边的来源。

换选目标时清 `pickedPortName`，`chosenMode` 回到 `'new'`；手填的名字保留，与今天一样，重名时由上面的 effect 清掉。点“新增输入”清 `typedPortName`，点“复用”清 `pickedPortName`，也与今天的结果相同。

**下拉与按钮**：封闭时选项用 `choices`，解析不到时用 `[targetPortName]` 且禁用，其余照旧；封闭时“新增输入”禁用。
“封闭”指 `choices !== 'open'`。input 与 code-round 在上面算作 `open`，所以显示与今天相同：仍是“新增输入”加文本框，不会变成空的下拉框。普通连接由规划器拒绝；从扇出包装器外接进去时规划只看外侧来源（§1.1 的例外），也与今天相同。两种反问节点照旧只显示“受管反问通道”，用不到下拉与文本框。

**提示**用现有 `<Field hint>`，**只在 `inputPortPolicyOf(targetNode.kind) === 'declared'` 时显示**：

- 解析不到：“被调工作流未选择、不可见或仍在加载，暂时列不出输入。”三种情形合一句，因为 resolver 对它们一律返回 `null`；
- 解析到了但没有输入：“被调工作流没有声明输入。”

不能只看 `choices` 是不是空数组：两种反问节点也得到空数组，而目标列表里有它们（`:219-222` 只排除来源节点）。它们与 input、code-round 都没有这两句提示，拒绝原因由规划器给。

**拦截原因只有一个，`blockReason`**，按次序取第一个成立的：

1. 没有创作权（§1.8）：先看当前目标，再看重连时原来的目标；
2. 上面两句提示之一。

提交按钮、兼容性一栏的文字与 `data-tone` 都从它推：

```ts
const canSubmit = blockReason === null && plan?.ok === true && plan.compatibility === 'compatible'
const compatibilityText = blockReason ?? compatibilityLabel // 朗读的也是这一句
const tone = blockReason !== null ? 'attention' : compatibilityTone(plan)
```

- 提交的点击处理也先看 `canSubmit`，不另写一份条件。
- 不能只换文字。颜色今天只看规划结果（`:188-195`、`:565`），而有三种情形规划判兼容、却不能提交：没有创作权时连到脚本；重连时原目标受保护；从扇出包装器外接到工作流调用而输入列不出（规划只看外侧来源，§1.1 的例外）。只换文字会得到绿色的“需要 … 权限”。
- `attention` 是已有的样式。字段下的提示照常显示：缺权限与列不出输入同时成立时，兼容性一栏写权限，字段下仍写列不出的原因。

连同 §1.8 插入步骤的一句，新增三个键，放在 `editor.connectionDialog` 下，中英文各一份。

**清单刷新不能冲掉用户的选择**。今天会重设选择的是画布定义与代理清单的变化（`:200`、`:258-275`）；接上 resolver 之后，工作流清单也成了来源。编辑器每次保存成功都会让 `['workflows']` 失效（`FE/routes/workflows.edit.tsx:496`），清单里含本工作流自己，所以编辑期间上下文会频繁换引用。改成推导之后，更新只重算默认值，用户的选择只在它不再合法时才让位。

不新增组件，不新增样式。

### 1.7 边检查器（`FE/components/canvas/EdgeInspector.tsx`）

- 调 `useWorkflowRefResolver()` 传进上下文。
- 下拉选项：`choices` 是数组时用它；解析不到时只有当前值；`open` 时照旧。都补上当前值，过期的名字只作为当前值显示。
- 禁用原因按次序选：`fixed` 用现有的 `edgePortFixedHint`；没有创作权用 §1.8 的原因；解析不到用 §1.6 的第一句。今天一律显示 `edgePortFixedHint`，对后两种说错了。

### 1.8 没有创作权时

今天这几处恒灰；修好之后，没有创作权的用户会变成“能点，点了才被画布的拦截挡下”（`FE/components/canvas/WorkflowCanvas.tsx:541-572`）。拖线则提前挡住（`:1853`）。三处与拖线、面板取齐。

`FE/hooks/usePrivilegedNodes.ts` 加一个按种类取原因的函数，面板的 `paletteDisabledReason` 改为调它，文案沿用 `editor.nodePicker.requiresPermission`：

```ts
protectedKindReason: (kind: string) => string | null
paletteDisabledReason: (item) => protectedKindReason(item.kind)
```

- **对话框**：对当前目标判；重连时对原来的目标也判，从它身上移走入边同样会被拦。有原因时不能提交，兼容性一栏显示原因。它是 §1.6 的 `blockReason` 里排在前面的一项，样式也由那里定，不会是成功的绿色。
- **插入步骤**：旧边目标的种类有原因时，全部候选置灰并显示它。旧边目标是工作流调用时，紧接着看 `inputPortChoices`：`unresolved` 显示 §1.6 的第一句；旧端口名不在声明里，显示“旧边接的输入“{{port}}”不在被调工作流声明的输入里，请先在边检查器里改对。”。两种都是全部候选置灰。
  不加这一步也插不了（出边要求 `compatible`，`workflow-connection-plan.ts:1244-1256`），但用户只看到一句英文的“没有兼容的输出”，会以为是候选不对。判断放在 `WorkflowCanvas.tsx:2506-2526` 的 `nodePickerDisabledReason` 里，权限之后、造候选之前。选择器对有原因的条目不触发选择（`FE/components/workflow-editor/WorkflowNodePicker.tsx:291`）。
- **边检查器**：对目标判，有原因时下拉框禁用。它的 `onChange` 直接接 `commitDefinition`（`workflows.edit.tsx:1030`），不经过画布的拦截；不挡会变成“本地改成了，自动保存失败”。`WorkflowCanvas.tsx:534-541` 的注释说它也经过，与接线不符，一并更正。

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

input 与 code-round 在对话框里的显示不变：仍是文本框，不是空的下拉框（§1.6）。
`code-round` 在面板里放不出来，手写的 YAML 能带进编辑器，但校验恒报 `code-round-not-authorable`（`workflowValidator.ts:1168-1186`）。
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

`createWorkflowSemanticContext` 四处：`WorkflowCanvas.tsx:488`、`FE/components/canvas/NodeInspector.tsx:127`、`EdgeInspector.tsx:51` 传 resolver；`ConnectionDialog.tsx:200` 删除。对话框只在画布渲染（`WorkflowCanvas.tsx:3412`），改传 `semanticContext` 与 `targetDisabledReason`。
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
- **`async` 不能去掉**：`admit` 直接在参数里调它（`:255-257`），去掉之后同步抛错会从 `admit` 里抛出去。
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
| `FE/hooks/useClarifyWs.ts` | 13 | 有意：反问详情页只显示反问 |
| `FE/hooks/useTaskSync.ts` | `review.comment_updated` | **漏了**，本 RFC 补 |
| 同上 | `clarify.draft.updated` | 缺口，影响小，另记积压 |
| 同上 | `clarify.followup.updated` | 有意：追问状态只在反问详情页显示 |
| `FE/hooks/useTaskOperationsSync.ts` | `employee-case.changed` | 疑似缺口，另记积压 |
| `FE/hooks/useWorkflowSync.ts` | `workflow.acl.updated` | 有意，但 `:73-75` 的注释给的理由不对：并没有后续的 `workflow.updated`，界面靠控制消息 `resource-acl.changed` 跟上 |

`review.comment_updated` 是后端专门为别的标签页发的（`BE/modules/collaboration/application/review/reviewComments.ts:313-321`），同族的新增、删除都有规则（`useTaskSync.ts:124-125`）。两个评审页的兜底是 8 秒轮询（`FE/routes/reviews.detail.tsx:96`、`FE/components/review/MultiDocReviewView.tsx:83`）。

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
`NO_REFRESH` 用函数而不用 `null`：它本来就是合法的规则，运行时与直接调用规则的旧用例都不用动。

四张表补齐，新键放在表末尾：

- `useTaskSync`：`'review.comment_updated': (msg) => reviewKeys(msg.nodeRunId)`，紧跟新增、删除评论两行；另两个写 `NO_REFRESH`。
- `useClarifyWs` 的 13 个、`useTaskOperationsSync` 与 `useWorkflowSync` 各一个，写 `NO_REFRESH`。

共 17 个 `NO_REFRESH`。约定：有意的，注释写为什么不影响这个界面；`clarify.draft.updated` 与 `employee-case.changed` 写明“已知缺口”并指向 `docs/audit-backlog.md`。不给漏键另开后门：不接受 `Partial` 的重载，不用“其余都不刷新”的默认表。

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

唯一的变化是 proposal §4 第 14 条。17 个 `NO_REFRESH` 与今天“查不到就忽略”结果相同；后端每种消息的判定、缓存的删与读的次序都不变。

加一种消息而漏改时，前端该频道的全部表缺键。后端看频道：§6.1 列的五个按种类分派，报“不能赋给 never”；其余频道不看种类，后端不报，也不需要改。单任务与蒸馏作业只在建立连接时判一次，没有逐条判定（`realtimeWebSocketChannels.ts:348`、`:603`）；定时任务、意图会话按消息带的归属判定（`:642`、`:662`）。
起草时用编译器接口在内存里试过：九个联合各加一种，旧代码两端零报错；新代码前端都报，后端在五个频道报。

生产文件 6 个：`useWsInvalidation.ts`、四个 hook、频道表。

## 7. 失败模式与风险

### 7.1 各项的坑

| 坑 | 后果 | 怎样避免 |
| --- | --- | --- |
| F2 接上 resolver 却留着类型比较 | 合法的连接判成不兼容 | §8.1 有一例：输入种类是 `files`、来源是 `list<path<*>>` |
| F2 只放开改名的名单 | 看似成功，实际没改 | 断言边的端口名真的变了 |
| F2 把 resolver 传进清理下游边的函数 | 任意一次编辑悄悄剪边 | 带 resolver 做一次无关编辑，下游边仍在 |
| F2 effect 依赖上下文的引用 | 保存一次就冲掉用户的选择 | 换一个新引用的上下文，用户的选择都在 |
| F2 对话框不卸载，用户的选择留到下一次 | 重连时来源端口被换成上一次选的，提交后悄悄改掉边的来源 | §1.6 每次打开清空；§8.1 先关再开的几例 |
| F2 默认名取来源端口名，正好与扇出包装器的参数同名 | 直接提交就顶掉别人接好的参数，读它的成员都换了来源 | §1.6 默认名避开；§8.1 断言默认提交不删那条边 |
| F2 只换兼容性一栏的文字 | 不能提交，却显示成功的绿色 | 按钮、文字、颜色都从 `blockReason` 推；§8.1 断言 `data-tone` |
| F2 权限重新读取期间 | 对话框短暂变灰 | 与面板今天的行为一致，接受 |
| F2 子工作流后来改了输入 | 接好的边对不上 | 与今天一样由校验指出，用检查器改 |
| F4 改动 shared 函数的任何一格 | 旧库升级的结果跟着变 | 既有的转换用例与派发矩阵 |
| F5 只换表 | `'__proto__'` 用例红 | 两处同批 |
| F6 建表时取设置 | 保存设置不生效 | 有一例换设置再准入 |
| F7 用 `NO_REFRESH` 应付编译 | 该刷新的没刷新 | 键旁写理由；清单用例列名 |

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

`packages/shared/tests/input-port-policy.test.ts`（新）：

- 逐种类等于手写的期望；未知种类与 `'constructor'` 得 `none`；
- 除 `declared` 外，每一种的 `dataInputs` 都为空，两张表不矛盾。

`FT/input-port-policy-surfaces.test.ts`（新）：

- 遍历节点种类，拖线、规划、可否改名与 §1.9 一致；普通连线能落的固定端口，评审是 `__review_input__`，两种反问为空；
- 三种按边命名的节点，任意端口名的新增与复用都兼容；
- call-workflow：声明里的兼容、不在的不兼容、解析不到或看不到的未知；输入种类是 `files`、来源是 `list<path<*>>` 仍兼容；
- 扇出包装器的输出接到外面的脚本，兼容；
- `preferredClosedPort`：未接线的同名优先；同名已接线而有空端口时取空端口；全接线时取同名；都没有取第一个；空列表得 `undefined`。

追加到既有文件：

- `FT/workflow-edge-insertion.test.ts`：插入三种节点成功且旧目标端口名保留；旧边目标是脚本或 call-workflow 时插入代理成功；旧边目标是 call-workflow 而子工作流解析不到、旧端口名没有声明，各一条，都被拒；没选子工作流的 call-workflow 仍被拒。
- `FT/workflow-transition.test.ts`：四种节点改名后端口名真的变了、别的边不动；call-workflow 改到未声明的名字，返回同一引用并带警告；边界边被拒；原因取值正确；带 resolver 做无关编辑，下游边仍在。
- `FT/connection-dialog.test.tsx`：目标为脚本可提交；目标为 call-workflow 时“新增输入”禁用、默认落在未接线的端口；解析不到时不能提交并有提示，清单到达后可提交；没有声明输入时不能提交并有提示；call-workflow 在扇出包装器里、来源在外面，这两种情形同样不能提交；目标为 input 或 clarify 时没有这两句提示；目标为 input 或 code-round 时仍是“新增输入”加文本框，不能提交；来源为 call-workflow 时列得出全部输出，没有出边与已有一条出边各一例；重连时原目标端口名过期与仍有效两例；没有创作权与重连时原目标受保护两例。
  **打开期间的更新**：画布定义真的变了（加一个节点、改别处的一条边）、代理清单变了、工作流清单变了，各一例；用户改过的扇出类型、来源端口、封闭端口、手填的名字与“新增 / 复用”都保留。另一例：画布更新让手填的名字与目标已有的输入重名，按默认名重新取。
  **默认名**：没有手改过名字时换来源端口，名字跟着换；手改过则不换；清空名字之后换来源端口，得到新来源的名字。
  **扇出包装器的参数**：`feeder.answer → fan.items → inner.topic` 已接好，把 `lister.items` 接到 `inner`，默认名是 `items_2`，默认提交的 `removeEdgeIds` 里没有 `feeder` 那条；同一来源、同一端口已占用的参数名可以沿用；手填 `items` 仍可以提交，预览写明会替换那条边。
  **重连时来源名没有声明**：来源是代理、是工作流调用（它另有一条出边）各一例，来源仍是原名，不落到第一个输出；直接提交，边的来源不变。
  **拦截原因**：没有创作权连脚本、重连时原目标受保护、从扇出外接工作流调用而输入列不出或没有声明，断言提交按钮禁用、文字是原因、`data-tone` 不是 `success`；重连的原目标受保护、新目标又是解析不到的工作流调用时，写的是权限那一句；没有创作权时从脚本换成代理，原因消失，可以提交。
  **换选目标**：从评审换到代理、从 call-workflow 换到代理，名字都等于来源端口名；重连指向评审、指向 call-workflow 的边再换成代理，同样；在两个代理之间换，手填的名字保留。
  **先关后开**（先以 `open=false`、`sourceNodeId=''` 挂载，与画布一样；直接以打开状态挂载看不出下面的问题）：默认名等于来源端口名，不是 `input`；选过来源 `a` 后关闭，再以重连 `X.b` 打开，来源是 `b`，提交的边来源不变；选过来源、手改过扇出类型、手填过名字、选过“复用”后关闭，再对**同一个来源节点**打开、对**另一个来源节点**打开，各一例，都回到初值，目标节点与分片 / 广播仍是上一次的。
- `FT/canvas-edge-inspector.test.tsx`：call-workflow 的下拉列出声明的端口；三种禁用原因各显示对应文案；脚本在有权时可改、无权时禁用。
- `FT/rfc270-palette-permission.test.tsx`：两个取原因的函数结果一致；旧边目标受保护时全部候选置灰；旧边目标是 call-workflow 而解析不到、旧端口名没有声明时，全部候选置灰并显示各自的原因。
- `BT/rfc199-review-input-policy.test.ts`：每个按边命名的种类接一条任意端口名的边，后端校验不报 `edge-target-port-missing`，证明两端一致。追加到这个文件而不新建，它已在批池清单里。

要改的旧用例见 plan §4.1，断言都不变。看着它们仍通过：`FT/connect-drop-hint.test.ts`、`call-workgroup-node.test.tsx`、`clarify-channel-stray-drop-guard.test.ts`、`overlay-ux-inventory.test.ts`。

### 8.2 F3、F7 的前端

`FT/resource-package-surfaces.test.ts`（新）：六类各自跳到手写的路径；能力模板没有页面；表的键等于闭集，刷新键等于手写的原六个，有页面的都有刷新键；每类在中英文里都有名字。

`FT/rfc271-import-dialog.test.tsx` 追加：

- 根是能力模板、新建：没有按钮、不跳转、不问 `prepareAutoOpen`、显示译名、不重复列出；
- 类型不符的提示不承诺自动打开；
- 根选复用：报告写出名字；有页面的根选复用，不多出一行；
- 类型不符且有页面：真的跳转；对话框形态同样；
- 有留空凭据：不自动跳转，按钮还在；
- 提交成功后逐个失效名单里的查询。

`FT/rfc152-use-ws-invalidation.test.tsx` 追加：少一个键的规则表带 `@ts-expect-error`，类型一旦变回可选，类型检查就红；`NO_REFRESH` 不刷新也不占合并窗口；表外的消息仍静默忽略。
`FT/ws-no-refresh-frames.test.tsx`（新）：四个 hook 逐个发 17 种，断言零次刷新；文件头写明哪两个是缺口。
`FT/rfc152-ws-double-mount.test.tsx` 追加：对任务频道发一条 `review.comment_updated`，断言评审的详情、列表、待办计数、轮次四处失效。这是缺陷的回归用例，在旧代码上应当失败。

### 8.3 后端

**F4**，`BT/rfc740-task-engine-selection.test.ts`（新，纯函数，不开库）：

- 5 种主体 ×（3 种模式、缺失、认不出）×（4 种阶段、没有），期望写成字面表，不由被测函数生成；
- 创建写出的引擎等于首次驱动选出的；缺失配置、`mode: 7`、`mode: 'later-mode'` 三例都是回合制；
- 同一份动态工作流配置，`executing` 得 `dag`，创建得 `dw-generate`；
- 源码断言规则只写了一份，带负对照。

`BT/rfc167-dynamic-workflow-engine.test.ts` 的批准用例加一条落库断言：`expect(row?.engineKind).toBe('dw-generate')`。它走真实的批准接口，是唯一锁得住“批准不改这一列”的位置。

**F5**：`BT/rfc370-agent-material-compiler.test.ts` 加一条，声明是 `Record<RuntimeKind, …>` 的对象字面量，键等于闭集，用 `readFileSync` 与语法树只读那一个文件（改用语料助手会改变批池归类）。`BT/rfc282-c0c2-runtime-fence.test.ts` 加一条：三个对象自带的名字，取驱动一律抛错，宽松取法得 `null`。

**F6**，加在 `BT/rfc359-ac10-maintenance-service-seam.test.ts`：

- 十八种可调度作业落库的载荷与手写的预期逐字段相等；先断言没有准入失败、每个键恰好一条，再比内容。
  逐个用 `runSoon` 准入，只统计 `slotKey` 以 `immediate:` 开头的：服务一启动就会以 0 毫秒延迟另外准入一条 `intentRecovery`（`maintenanceCatalog.ts:40-47`），`slotKey` 以 `boot:` 开头，不分开就会数出两条，先后还看时序；
- `lifecycleInvariants` 的 `since` 取自当前时间，不能与字面值比：记下调用前后的时间，断言它落在“各减两小时”之间；
- 没设的可选设置：`gitCloneTimeoutMs` 不出现（用 `Object.hasOwn`），草稿保留 24 小时，令牌审计 90 天；
- 保存设置后下一次准入用新值；
- 启动那次：不变量扫全部，意图恢复带启动快照。不真等那 5 秒：用该文件已有的 `scopedSpies` 截住 `setTimeout`，启动后按延迟取出 0 与 5000 毫秒的两个回调，恢复 `setTimeout` 后直接调用；
- 在途名单取不到时只有这一次失败，别的作业照常。

`humanGateRecovery` 不在作业目录里，走不到准入，它的那一行只由编译保证。

**F7**，加在 `BT/rfc152-ws-channel-registry.test.ts`：五个频道各发一个表外的消息，判定与 §6.1 的表相同；这组用例在旧代码上同样应当通过。

### 8.4 种回缺陷与临时加取值

在仓库外的副本里做，结果填在这里：

- 逐个种回：F2 的类型比较、只放开改名名单、传 resolver 进清理函数、重新打开时不清空选择、关闭时不把键记成空、小 effect 不依赖来源端口、默认名不避开包装器的参数、来源列表从去掉原边的定义算、颜色只看规划结果；F3 的无条件按钮；F4 在批准时改列；F5 只换表；F6 建表时取设置；F7 去掉评论修改的规则。每处都应有用例变红。
- 逐个闭集临时加一个取值，类型检查应在 §1.10、§2.5、§3.3、§4.3、§5.3、§6.4 指出的位置报错。

后端的 `never` 本身没有用例守着：删掉那两行，行为用例不会红。这是有意接受的，不为它写读源码文字的用例，证据就是上面的试验。

（待做）

### 8.5 会被顺带打红的守卫与账本

- **批池清单**：新建后端用例文件而不同步 `scripts/ci/backend-shared-pool.ts`，`BT/architecture/rfc629-ci-optimization-invariants.test.ts` 会红。本 RFC 只新建一个后端用例文件。
- **守卫登记**：`BT/architecture/census.ts` 按目录与文件名认守卫，新文件名避开那些字样。
- **读源码路径的用例**：F4 搬走函数之后，`rfc167`、`rfc395-task-definition-boundary` 两处路径要改。
- **按源码文字取窗口的前端用例**：`FT/usetasksync-clarify-directive-refresh.test.ts`、`clarify-node-click-nav.test.tsx`、`call-node-click-nav.test.tsx`、`usetasksync-wg-frames.test.ts`，所以 `NO_REFRESH` 的新键放在表末尾。
- **导出要有生产读者**：`BT/architecture/rfc735-export-readers.test.ts`。策略表、材料表与载荷表都不导出。
- **黄金语句、结构账本、迁移种子、接口合同**：不涉及，不应有重录。

不新增端到端用例：判断都在纯函数与组件里，既有的画布与导入用例证明接线；加用例还要登记能力账本。

## 9. 设计门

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
| S2（应该改） | 重连时，没有声明的来源端口名会被悄悄换成第一个输出 | §1.6 来源列表改从 `props.definition` 算；proposal §4 第 4 条；AC-6 注明目标端口过期时取默认值 |
| S3（应该改） | 有拦截原因而规划判兼容时，会用成功的样式显示原因；两个原因同时成立时没写先后 | §1.6 定义 `blockReason`，按钮、文字、颜色都从它推；§1.8 同步；AC-5 |
| S4（应该改） | §8.1 缺六类用例 | 全部补进 §8.1 |
| m1（小项） | 没写明关闭时也要把键记成空 | §1.6“每次打开都清空” |
| m2（小项） | “每次打开都重新开始”说满了 | proposal §4 第 15 条写明目标节点与分片 / 广播仍留着上一次的 |
| m3（小项） | 目标是 input 或 code-round 时，会变成空的下拉框 | §1.6 沿用今天的文本框；§1.9 注明 |

没有不采纳的。S2 给了两种改法，取第一种（来源列表仍列得出原名），没有取“只改文字”：悄悄改掉边的来源正是 §1.6 要避免的。
m3 说这两种目标“两边都不能提交”，这对普通连接成立；从扇出包装器外接进去时规划只看外侧来源，今天就能提交，§1.6 照实写了，行为不改。

## 10. RFC-294 演进

做完之后同批更新，行文照各文件现有的写法：

| 位置 | 改成 |
| --- | --- |
| [plan](../RFC-294-backend-layered-target-architecture/plan.md) §9.1 开头 | “编号在立项时登记”改为指向本 RFC |
| plan §9.1 第 2～7 行 | 逐行标完成并链到本 RFC；第 2 行注明“动手前先核”的两点已核，结论成立 |
| plan §9.2“新增节点种类” | 从“要加的维度”里去掉输入端口策略，注明它已在 `packages/shared/src/nodePorts.ts`，新种类在那里填 |
| plan §9.2“第四种任务引擎” | 触发与第一步不变；注明选择规则已是一份；剩下按模式的比较照 §0.2 的九处写，并附重查的命令 |
| plan §9.2“第三种运行时”“新增维护作业” | 不变：合成一处注册、载荷由 owner 给出都还没做 |
| [design](../RFC-294-backend-layered-target-architecture/design.md) §5 的 2026-12-24 补注 | “在用的选择规则有两份……缺省还不同”改为已合成一份，位置在 `domain/taskEngineSelection.ts`；冻结的一份仍不并入 |
| design §12“维护作业的载荷” | 归属的偏差保留；注明穷尽化已做 |
| design §17.2“节点种类” | 把守的一栏加输入端口策略；薄弱处去掉“前端连线语义的几份手写名单” |
| design §17.2“任务引擎” | 把守的一栏加选择函数；薄弱处去掉“选择规则有两份且缺省不同”，留下按模式的比较，照 §0.2 的九处写 |
| design §17.2“运行时种类” | 材料构建器移到把守的一栏 |
| design §17.2“资源类型” | 薄弱处去掉“前端的跳转与刷新名单” |
| design §17.2 加一行“实时消息的种类” | 把守：前端刷新规则表、频道的逐条判定；薄弱处：不走规则表、直接订阅的三处（在线状态、批量导入、授权同步） |

`review-2026-12-24-extensibility.md` 是当天的记录，不改。
