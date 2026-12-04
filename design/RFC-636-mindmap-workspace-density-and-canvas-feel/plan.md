# RFC-636 执行计划

> Done。用户 2026-12-03 批准全部实施（设计门已过）；T1～T9 全部完成：实现 `63c98feba`，e2e 规格修正 `a7af648a6`，记录见 design §11。

## 任务

| 任务 | 内容 | 依赖 |
| --- | --- | --- |
| RFC-636-T1 | 纯函数：`revealMindmapNode`（取代 `revealMindmapPoint`）与留边、`panelResizeCamera` 新规则、`fitMindmap` 留边、`mindmapFitsViewport`、`moveMindmapGesture` 去掉 `pan`、`motion.ts` 的插值与过渡、`mindmapTopologyKey`、`optionClickIsReading` 新规则；对应用例 | — |
| RFC-636-T2 | 画布：任意位置拖动、按 `selectedId` 与 `selectionRevision` 跟随、过渡与三类写入、不可见时的处理、面板开合按新规则、`data-moving` 与 `data-selected-box`、小地图显示条件与过渡、Worker 复用并按完整布局键匹配应答、缓冲区与配色缓存；删除 `revealRequest` / `onRevealHandled`；对应用例 | T1 |
| RFC-636-T3 | `MindmapMap`（相机状态下沉）；工作区：改用 `MindmapMap`、结构键、统一的选中入口（展开上层、递增 `selectionRevision`，含 `focusRequest`）并删除 `locate`（`MindmapOutline` 的 `onSelect` 随之改签名）、`actions` / `statusNote` / `renderHandler` 三个属性、进度行外的行容器、`.mindmap-workspace__map-tools`、紧凑形态的判定；对应用例 | T1 T2 |
| RFC-636-T4 | 面板：面包屑并入工具栏、处理节点并入题号行、`data-compact` 的紧凑规则（含小号按钮与主按钮的悬停提示）；选项点击规则的接线与样式；对应用例 | T1 T3 |
| RFC-636-T5 | 路由：脑图模式不渲染页脚，经插槽提供复核入口、草稿状态（已封存不提供）与处理节点；页头一行、页面高度与最小高度、窄容器工具栏的取舍；删除只为脑图页脚服务的五条样式；对应用例 | T3 T4 |
| RFC-636-T6 | 复核弹窗的摆放；对应用例 | — |
| RFC-636-T7 | 改写受影响的既有组件用例（design §8「回归保持」逐项）与脑图 e2e 旅程；新增一条 e2e 旅程（AC15） | T1～T6 |
| RFC-636-T8 | 集中验证：前端全量、类型 / lint / 格式、干净导出构建后的脑图 e2e；本机 dev 环境四个脑图轮按三种窗口重量 AC 数字；实现门（独立只读、只审功能）；修复本人缺陷并复验受影响范围 | T7 |
| RFC-636-T9 | 按路径提交推送、确切提交的 CI 跟踪与归因、验收记录、`STATE.md` 与 RFC 索引转 Done；向用户逐项回报 D1～D10 | T8 |

## PR 与提交

单个 RFC、不拆 PR，直接在 `main` 上提交：

1. 文档提交：本目录三件套、`design/plan.md` 索引行、`STATE.md` 条目（Draft）。
2. 实现提交：T1～T7 的全部源码与用例，一笔提交。
3. 收口提交：验收记录、索引与 `STATE.md` 转 Done。

## 评审门

- 设计门：请批前由本会话派生的独立只读检视按本目录三件套与所引源码检视，只审功能。已完成（2026-12-03）：结论为需修改，一条 P1、十条 P2、七条 P3 全部采纳，处置对照见 design §10。
- 实现门：全部实现与用例写完后，由独立只读检视按确切文件清单检视，只审功能。已完成（2026-12-03）：结论为修复后通过，一条 P1、三条 P2、四组 P3，逐条在本机 dev 页面上复现后修复并复测，处置对照见 design §11.4。

两个门都不做任何安全相关检视。

## 验收清单

- [x] AC01～AC15（proposal §5）逐项有用例或实测记录——design §11.6
- [x] 能力影响清单 D1～D10（proposal §4，含各项的连带）交付时逐项回报；用户批准了全部十项，没有被否掉的项
- [x] 普通问答相关既有用例未改动且通过——前端全量 8,386 条；e2e 的澄清相关规格本机 63 条、CI 全量夜间腿
- [x] 干净导出构建的脑图 e2e 实际运行通过——design §11.2
- [x] 本机 dev 环境三种窗口的复测数字记入验收记录——design §11.3（另加 390 宽）
- [x] 确切提交的 GitHub Actions 结果如实记录——design §11.5：`63c98feba` 红一格（本会话的 e2e 规格错误，已修）；`a7af648a6` 上与本次改动有关的作业全部通过，红的一格是依赖审计门遇到当天新发布的 dompurify 公告，与本 RFC 无关
