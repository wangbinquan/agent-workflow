# RFC-636 技术设计

> Draft（2026-12-03）。设计基线 `b3038b40181447d20478adf400fb1f92d3af7113`（含当次走查已提交的五处缺陷修复）。
> 文中 `path:line` 均按该基线的已提交内容取，路径省略前缀 `packages/frontend/`。

## 1. 落位与边界

| 内容 | 位置 | 约束 |
| --- | --- | --- |
| 页面行的重排（页头、工具栏、进度行、页脚） | `src/routes/clarify.detail.tsx`、`src/components/clarify/mindmap/MindmapWorkspace.tsx`、`mindmap.css` | 路由仍是答案、草稿与提交的唯一持有者；工作区只多两个只负责摆放的插槽 |
| 面板压缩 | `MindmapQuestionPane.tsx`、`mindmap.css` | 只动摆放与样式；回车、数字键、跳过、追问的逻辑不动 |
| 手势、跟随、过渡、相机规则 | `MindmapCanvas.tsx` 与纯函数 `src/lib/clarify/mindmap/geometry.ts`、新增 `src/lib/clarify/mindmap/motion.ts` | 规则写成纯函数，画布只做接线 |
| 选项点击规则 | `src/lib/clarify/mindmap/selection.ts`、`mindmap.css` | 仅脑图面板；`QuestionForm` 与普通问答不动 |
| 复核弹窗 | `DecisionReviewDialog.tsx`、`mindmap.css` | 仍走公共 `Dialog`；`reviewMindmapDecisions` 不动 |

全部改动在前端的 clarify 功能内，复用既有公共原语（`PageHeader`、`Segmented`、`Select`、`Dialog`、`LoadingState`、`.btn` 系列），不新增公共组件、不新增文案键。

RFC-294 对齐：本 RFC 零后端改动，不涉及任何 bounded context、层或跨模块合同；不承担架构演进步骤，也不新增债；无偏离项。

## 2. 页面的行

### 2.1 现状与目标

脑图模式的页面是一个纵向弹性盒，高度锁到视口（`mindmap.css:2-9`）。1440×820 下各行实测：上内边距 24、页头 48（标题 28 加说明 20）、工具栏 40、进度行 24、工作区 534、页脚 62、下方空白 40，行间距各 12。

目标：

```
页头（一行，28）
工具栏（40）：[全景脑图|聚焦作答] [目录]  …  [突出待处理] [下一个待处理 →] [复核决定并提交]
进度行（24）：计数 · 提示 · 临时入口  …  草稿已保存
工作区（其余全部）
```

1440×820：视口 820 − 内容区上下内边距 48 − 页头 28 − 工具栏 40 − 进度行 24 − 三个行间距 36 = 644。1280×720 同理为 544。

### 2.2 做法

- **页头一行。** 说明是 `PageHeader` 的子节点（`clarify.detail.tsx:980-1002`），与标题同在 `.page__heading` 里纵向排列。脑图模式下把 `.page--mindmap .page__heading` 改为横向、可换行、基线对齐。只加样式，`PageHeader` 不动；既有的页头压缩守卫（`tests/header-compaction.test.ts`）涉及的规则不动。
- **两个插槽。** `MindmapWorkspace` 增加两个可选属性，只负责摆放、不解释内容：
  - `actions?: ReactNode`：渲染在工具栏最右。路由在脑图模式下传入现在页脚里的复核按钮与「查看任务结果」链接（`clarify.detail.tsx:1240-1260`，`data-testid` 与逻辑原样）。按钮保持默认尺寸的 `.btn`（未封存时加 `.btn--primary`），与分段控件同高。
  - `statusNote?: ReactNode`：渲染在进度行最右（`margin-left: auto`）。路由传入草稿状态（`clarify.detail.tsx:1227-1234`，`role="status"`、`data-testid="clarify-draft-indicator"`、`data-draft-status` 原样）。
- **脑图模式不渲染页脚。** 页脚里还有一条提交错误（`clarify.detail.tsx:1303-1305`）；脑图模式只从复核弹窗提交，弹窗自己显示同一个错误（`clarify.detail.tsx:1381`），因此不需要另设位置。普通问答的页脚与其样式不动。
- **高度。** `.page--mindmap` 的高度由 `calc(100dvh - 64px)` 改为 `calc(100dvh - 48px)`（48 是 `.content` 的上下内边距，`styles.css` 的 `.content`），`min-height` 由 660 改为 520（三行固定内容 128 加工作区最小高度 380，取整）。不超过 900 宽的规则（`mindmap.css:637-658`）里 `min-height` 由 650 改为 520，其中针对页脚的三条规则随页脚一起删除。
- **窄容器（不超过 650 宽，手机三页签）。** 现在工具栏在「目录」「回答与确认」两个页签里整行隐藏（`mindmap.css:580-581`）。改为工具栏在三个页签里都在，只按内容取舍：视图切换与目录开关照旧隐藏；「突出待处理」「下一个待处理」包进 `.mindmap-workspace__map-tools`，只在「全景」页签显示；`actions` 插槽始终显示。于是三个页签里都点得到「复核决定并提交」。

## 3. 面板

### 3.1 结构

`MindmapQuestionPane` 自上而下改为：

1. 工具栏（一行）：返回脑图；分类路径（原面包屑，`MindmapQuestionPane.tsx:375-388`，仍是 `<nav aria-label>` 加按钮，放不下时省略号截断、`title` 给全文）；右侧「转到聚焦作答」（仅并排）与折叠子项。
2. 来源卡（不变）。
3. 题号行：题号、状态、子题待处理数、生成中提示；行尾是处理节点（§3.2）。
4. 标题。
5. 其余各项顺序不变（答题表单、跳过行、决定补充、子题列表、追问行、追问表单、底部操作栏）。

内容区上内边距由 24 改为 16。

### 3.2 处理节点并入题号行

处理节点下拉现在由路由的 `renderQuestion` 连同答题表单一起渲染（`clarify.detail.tsx:875-880`），所以只能排在标题之下、独占一行。改为：

- `MindmapWorkspace` 与面板增加可选属性 `renderHandler?(question): ReactNode`，面板把它渲染在题号行行尾。
- 路由在脑图模式下经 `renderHandler` 提供同一个 `<ClarifyQuestionHandler hideSingleChoice />`，并在 `renderQuestion` 里不再渲染它；普通问答的 `renderQuestion` 不变。
- `ClarifyQuestionHandler` 不改。它在没有数据或只有一个候选节点时返回空（`src/components/clarify/ClarifyQuestionHandler.tsx:76`、`:91`），题号行此时没有行尾内容。
- 样式：题号行里 `.clarify-handler` 去掉下边距、不伸展，下拉取内容宽度并设上限（长节点名省略）。

### 3.3 窄面板

`.mindmap-workspace__detail` 声明为尺寸容器（`container: mindmap-pane / inline-size`）。容器不宽于 560 像素时：

- 标题 18 像素、下边距 16（与现有手机规则 `mindmap.css:621-624` 相同的取值，该规则并入本容器查询）。
- 选项卡片内边距由 `14px 16px` 改为 `10px 12px`，说明与推荐理由行高由 1.65 改为 1.5，卡片间距由 10 改为 8。
- 面板工具栏与操作栏的内边距由 `12px 20px` 改为 `8px 12px`。
- 不显示键盘提示（`.mindmap-question__keys`，`MindmapQuestionPane.tsx:762`）。它现在因放不下而换到第二行，使操作栏从 62 增到 107 像素。回车与数字键的行为不变。

并排面板宽 420～620（`mindmap.css:263`），1440 宽窗口下是 420，属于窄面板；聚焦视图与宽屏并排（面板宽于 560）保持现在的尺寸，键盘提示照常显示。

依据与成熟度放在操作栏还是选项下方，仍按 RFC-490 的判据（舞台高不小于 560 且面板宽不小于 460，`MindmapWorkspace.tsx:41-46`），判据不改。工作区变高之后，1440×820 的舞台高 644，高度一项成立；该窗口下并排面板宽 420，宽度一项不成立，所以仍在选项下方。

## 4. 画布

### 4.1 手势

按下时不再区分「是否按在节点上」来决定能否平移（`MindmapCanvas.tsx:443`）。规则：

- 主键或中键按下后，指针移动达到 5 像素（`MINDMAP_DRAG_THRESHOLD`）即为拖动，此后相机随指针平移；不产生选中。
- 未达到阈值就松开，且按下处是节点、是主键、未按空格：选中该节点。
- 空格键、中键、触摸的现有语义都是「总是平移」，已被新规则包含；空格键保留「按住时点击不选中」的作用。

`MindmapPointerGesture` 的 `pan` 字段随之删除，`moveMindmapGesture` 在已判定为拖动时一律返回位移。

光标：悬停在节点上是 `pointer`、在空白处是 `grab`；拖动期间一律 `grabbing`。现在悬停时写的是内联样式（`MindmapCanvas.tsx:457`），会压过拖动中的类名，拖动开始时清掉它。

### 4.2 让被选中的卡片露出来

纯函数（`geometry.ts`，取代 `revealMindmapPoint`）：

```ts
revealMindmapNode(camera, node, viewport, insets = MINDMAP_VIEW_INSETS): MindmapCamera
```

- `node` 是卡片的世界坐标中心与宽高；`MINDMAP_VIEW_INSETS = { top: 44, right: 16, bottom: 64, left: 16 }`。上边让开帮助文字，下边让开缩放条，左右沿用 `MINDMAP_PANEL_MARGIN`（16）。
- 逐轴处理。卡片在该轴上比留边后的可视范围还大：对齐起始边（左、上）。否则起始边在范围外：移到起始边贴住；结束边在范围外：移到结束边贴住。
- 两轴都不需要移动时返回传入的同一个对象（调用方据此判断「不用动」）；从不改变缩放。

触发时机（都在画布内）：

| 时机 | 做法 |
| --- | --- |
| `selectedId` 变化，且该节点在当前布局里有位置 | 对「将要停下的相机」（过渡进行中取其终点）求 `revealMindmapNode`，有位移就移过去（§4.3） |
| `selectedId` 变化，但该节点还不在布局里（选中了被合并显示的分类，新布局未到） | 等新布局到达后再做同一件事 |
| 面板打开（§4.4） | 在变窄后的可视区里求 |
| 面板关闭（§4.4） | 在复原后的相机与全宽可视区里求 |

画布不可见时（聚焦视图、手机上的其他页签；外层元素没有布局盒）照常计算，按最近一次量到的可视区求值并一步到位。

工作区不再向画布发「定位请求」：`revealRequest` 与 `onRevealHandled` 两个属性删除（`MindmapWorkspace.tsx:308`、`:598`）。工作区的 `select` 改为总是展开被选中节点的各级上层（原来只在 `locate` 时展开，`MindmapWorkspace.tsx:302-307`），`locate` 选项随之删除（D10）。初始挂载不触发跟随：首屏仍由 `readableMindmapCamera` 决定。

### 4.3 过渡

新增 `src/lib/clarify/mindmap/motion.ts`，两个纯函数，时钟与帧调度由调用方注入：

```ts
interpolateMindmapCamera(from, to, viewport, t): MindmapCamera
animateMindmapCamera({ from, to, viewport, duration, now, requestFrame, cancelFrame, apply, done }): { target, cancel() }
```

- 插值：缩放按几何级数（`from.zoom × (to.zoom / from.zoom)^e`），可视区中心对应的世界坐标按线性；`e` 是三次缓出。纯平移时退化为直线，以画布中心为锚的缩放（按钮、键盘）中心不漂移。
- 时长 200 毫秒（`MINDMAP_CAMERA_MOTION_MS`）。第一帧不重复写起点；到时间后写终点并结束。
- 帧调度器若同步回调（测试里的替身、没有真实帧的环境），直接写终点并结束，不递归。
- 以下情况不做过渡，一步写终点：系统开启「减少动态效果」（`matchMedia('(prefers-reduced-motion: reduce)')`）、画布不可见、起点与终点相同。

画布里相机的写入分三类：

| 类别 | 来源 | 过渡 | 记为「用户自己动过」 |
| --- | --- | --- | --- |
| 直接操纵 | 拖动、滚轮平移与缩放、捏合、方向键 | 无，立即取消进行中的过渡 | 是 |
| 用户发起的跳转 | 缩放按钮、`+` `-` `0` 键、「适应全图」「可读比例」、点小地图 | 有 | 是 |
| 界面发起的移动 | §4.2 的跟随、§4.4 的面板开合 | 有 | 否 |

新的移动到来时，取消进行中的过渡并从当前画面出发。布局变化（锚点保持，`MindmapCanvas.tsx:102-110`）与非面板原因的尺寸变化（`resizeMindmapCamera`）到来时，先把进行中的过渡直接落到终点，再按原规则处理。组件卸载时取消。

过渡期间外层元素带 `data-moving="true"`，与 RFC-490 design §5.5 的四个只读属性同性质：只供浏览器内的断言等待相机停稳，不参与逻辑。

### 4.4 面板开合

`panelResizeCamera`（`geometry.ts:128-158`）改写，会话记录缩为两项：

```ts
interface MindmapPanelSession { before: MindmapCamera; manual: boolean }
panelResizeCamera({ camera, next, opening, node, session }): { camera, session }
```

- 打开：记下此刻的相机为 `before`（过渡进行中取其终点），`manual` 为假；返回 `revealMindmapNode(camera, node, next)`。与 RFC-490 相比去掉了「卡片原本在可视区内才平移」的条件：打开一个节点的面板，就让它露出来。
- 关闭：没有会话或 `manual` 为真，相机不变；否则返回 `revealMindmapNode(session.before, node, next)`，即回到打开时的位置，被选中的卡片在那里看不全才再移。
- `located` 标记删除：跟随已经是每次选中都会做的事，关闭时统一按上一条处理。
- 面板打开与关闭引起的相机变化都经 §4.3 过渡。

面板占满舞台时画布为零宽、回调被忽略（不变）。

### 4.5 适应全图与小地图

- `fitMindmap`（`geometry.ts:28-41`）增加留边：上、左、右各 48，下 72；缩放取留边后宽、高两个比值与 1 的最小值，图在留边后的矩形里居中。`readableMindmapCamera` 的规则不变（适应后的缩放不小于 0.8 用它，否则 0.85、根节点置顶居中）。最小缩放（适应缩放的四分之一）随之略变。
- 小地图：
  - 新增纯函数 `mindmapFitsViewport(bounds, camera, viewport)`：布局包围盒的四边是否都在可视区内。为真时画布不渲染小地图。
  - 容器查询：画布不宽于 680 时 `display: none`，取代现在的「上移 74」（`mindmap.css:554-558`）；不宽于 480 的那条规则（`mindmap.css:572-576`）因此多余，删除。
  - 点小地图平移改为带过渡（§4.3 的第二类）。

### 4.6 少做多余的工作

- **相机状态下沉。** 相机现在是工作区的状态（`MindmapWorkspace.tsx:93`），每一帧拖动或过渡都让整个工作区（目录、面板、表单）重渲染。新增 `MindmapMap.tsx`：只持有相机状态并渲染 `MindmapCanvas`（后者仍是受控组件，属性不变）。工作区改用 `MindmapMap`，自己不再持有相机。既有用例对 `MindmapCanvas` 的模块替身继续有效（`MindmapMap` 从同一模块引入它）。
- **结构不变不重排。** 布局键现在含 `selected`（`MindmapWorkspace.tsx:134-141`），因为选中一个被合并显示的分类要把它拆出来；代价是每选中任何节点都重排一次。改为由画布实际要画的节点算出结构键：新增纯函数 `mindmapTopologyKey(nodes)`（`projection.ts`），对每个节点的 `id`、`parentId`、`order` 求摘要。回答、确认、选中普通题都不改变它；折叠、追问出新题、预设分类到达、选中被合并的分类会改变它。
- **一个 Worker 用到底。** 现在每次重排都新建并销毁一个 Worker（`MindmapCanvas.tsx:83-132`）。改为画布存续期间复用同一个，按修订值匹配应答（现有判断 `MindmapCanvas.tsx:95` 保留）；出错时销毁，下次请求再建。
- **缓冲区与配色。** 画布每帧都给 `canvas.width / height` 赋值（`MindmapCanvas.tsx:265-266`，会重新分配缓冲区）并读一遍计算样式取八个配色（`:268-283`）。改为尺寸或像素比变化时才赋值；配色按主题版本缓存。

这四项不改变任何可见行为。

## 5. 选项点击

`optionClickIsReading`（`selection.ts:34-42`）去掉「目标在说明或推荐理由里就算阅读」这一条，只保留后一条：选区非空、且选区的起点或终点在这个选项里时，这次点击是一次文字选择的结束，不选中。于是：

- 单击卡片任意位置（含说明、推荐理由）：选中。
- 在文字上拖选：松开时选区非空，不选中；「针对这段追问」照常出现（`MindmapQuestionPane.tsx:138-168`）。
- 双击选词：第一下是普通单击，选中该选项；第二下时选区已非空，不再切换（多选题因此不会被切回未选）。
- 单选框、复选框本身始终生效（不变）。

样式：说明与推荐理由的 `cursor: text`（`mindmap.css:686-689`）删除，整张卡片是一个点击目标；`user-select: text` 保留。

## 6. 复核弹窗

只动摆放（`DecisionReviewDialog.tsx:97-123`）：

- 任务名 `<h3>` 去掉默认的上下外边距（现在它与弹窗的行间距叠加，标题下空出约 45 像素）。
- 计数与筛选放进同一个弹性行：计数在左、可换行；筛选的分段控件在右、取内容宽度，放不下时整体换到下一行。
- 底部固定的提交区上下内边距由 12 改为 8。

内容、顺序、`data-testid`、筛选与分组逻辑不变。

## 7. 失败模式

- 浏览器不支持容器查询的 `container` 简写：与现有的 `mindmap`、`mindmap-stage` 两个容器同一前提，不新增兼容面。
- `matchMedia` 不存在：按「不减少动态效果」处理。
- 过渡途中画布被隐藏或卸载：取消过渡；重新显示时相机停在最后写入的值，下一次选中照常跟随。
- 布局 Worker 出错：沿用现有降级提示（`MindmapCanvas.tsx:375-384`），并销毁该 Worker；下一次结构变化时重建重试。
- 拖动中指针捕获丢失：沿用现有的 `onLostPointerCapture` 清理。

## 8. 测试策略

先写齐实现与用例，再集中验证。

| 层 | 必写用例 |
| --- | --- |
| 纯函数 | `revealMindmapNode`：四个方向各自的最小位移、两轴同时、已在留边内返回同一对象、比可视范围大时对齐起始边、不改缩放；`panelResizeCamera`：打开即露出（含原本不在可视区的节点）、关闭复原、关闭后看不全再移、手动移动后不复原、无节点；`fitMindmap`：留边后居中、底边不低于 `高度 − 72`、不放大超过 1；`mindmapFitsViewport`：四边各自越界；`interpolateMindmapCamera`：端点、纯平移为直线、中心锚定缩放不漂移；`animateMindmapCamera`：按帧推进到终点、取消后不再写、同步调度一步到位、零时长；`moveMindmapGesture`：阈值内不动、越过后一律平移；`mindmapTopologyKey`：状态与标题变化不变、选中普通题不变、折叠与新题与被合并分类的拆出会变；`optionClickIsReading`：说明上的普通点击为假、选区在本选项内为真、选区在别处为假、控件本身为假 |
| 画布组件 | 在节点上拖动平移且不选中、原地点击选中；选中变化时的跟随（完整可见不动、部分可见最小位移、节点待新布局到达后再跟随）；面板开合四种情形按新规则；直接操纵打断过渡；过渡期间的 `data-moving`；「减少动态效果」一步到位；缩放按钮、键盘、适应全图、小地图经过渡到位；小地图的显示条件；Worker 只建一次、结构不变不发布局请求；不再有 `revealRequest` |
| 工作区与面板 | 相机变化不重渲染目录与面板（渲染计数）；`actions`、`statusNote` 两个插槽的位置；窄容器三个页签里工具栏的取舍（样式文本）；面包屑在面板工具栏、可点可截断；`renderHandler` 的位置与缺省；窄面板的容器查询规则（样式文本）；选中即展开上层 |
| 路由 | 脑图模式没有页脚、复核按钮与草稿状态经插槽出现且 `data-testid` 不变；已封存轮次的两个入口；处理节点经 `renderHandler` 而不在表单里重复；普通问答的页脚、处理节点位置与提交不变 |
| 复核弹窗 | 计数与筛选同在一行容器里；既有的汇总、筛选、分组、只读用例不改而通过 |
| 回归保持 | 改写：`tests/rfc372-mindmap-canvas.test.tsx` 里「选中不移动相机」「面板开着点别的卡片不平移」两处断言按 D2 改写，其余面板用例按 §4.4 调整；`src/features/clarify/__tests__/mindmap-interaction.test.ts` 的居中定位用例换成 `revealMindmapNode`，`pan: false` 的断言随字段删除；`tests/rfc490-mindmap-layout.test.ts` 的 `panelResizeCamera` 用例按新签名；`tests/mindmap-reader-fixes.test.tsx` 的「说明文字不选中」按 D4 改写；`tests/rfc372-mindmap-canvas.test.tsx` 锁定的 480 容器查询文本改为 680；`tests/rfc490-question-pane.test.tsx`、`tests/rfc490-workspace-panel.test.tsx`、`tests/rfc372-workspace-ux.test.tsx`、`tests/rfc490-clarify-route.test.tsx`、`tests/clarify-detail-route.test.tsx` 中依赖页脚、面包屑位置、处理节点位置的断言。普通问答相关用例不改 |
| e2e | 更新 `e2e/rfc372-recorded-mindmap.spec.ts`（页脚包围盒的断言 `:379` 改为工具栏里的按钮；相机断言等 `data-moving` 消失后再读）、`e2e/rfc490-mindmap-guided-journey.spec.ts`（「点别的节点相机不变」`:323` 一类断言按 D2 改写）与其余脑图旅程里受影响的步骤。新增一条旅程（AC15）：在题卡上拖动平移、原地点击选中、从目录选中画面外的题后卡片完整可见、过渡中拖动接管、单击说明文字选中、拖选说明文字出现追问入口、已无页脚而能提交 |

端到端用例在本机用「待提交内容的干净导出」构建的二进制实际运行一遍（`docs/dev-gotchas.md`）。集中验证之后，在本机 dev 环境的四个脑图轮上按 proposal §1 的三种窗口重量 AC01、AC03、AC06、AC10、AC11 的数字。

## 9. 偏离与债

无偏离项。留下的事项：

- 窄舞台（不超过 760 宽）下面板仍占满舞台。让目录先让位是另一种取舍，需要用户决定后另行处理。
- 相机仍经 React 状态逐帧传给画布；本 RFC 只把重渲染范围缩到画布自身。更大的图上若仍不够，再考虑让画布自己持有相机。
- 换行连线的画法、分类卡的单行标题未动。
