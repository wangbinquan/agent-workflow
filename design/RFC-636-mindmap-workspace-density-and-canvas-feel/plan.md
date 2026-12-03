# RFC-636 执行计划

> Draft（2026-12-03）。待用户批准后实施。按本计划一次完成全部实现与用例，再集中验证。

## 任务

| 任务 | 内容 | 依赖 |
| --- | --- | --- |
| RFC-636-T1 | 纯函数：`revealMindmapNode`（取代 `revealMindmapPoint`）、`panelResizeCamera` 新规则、`fitMindmap` 留边、`mindmapFitsViewport`、`moveMindmapGesture` 去掉 `pan`、`motion.ts` 的插值与过渡、`mindmapTopologyKey`、`optionClickIsReading` 新规则；对应用例 | — |
| RFC-636-T2 | 画布：任意位置拖动、选中跟随、过渡与三类写入、面板开合按新规则、`data-moving`、小地图显示条件与过渡、Worker 复用、缓冲区与配色缓存；删除 `revealRequest` / `onRevealHandled`；对应用例 | T1 |
| RFC-636-T3 | `MindmapMap`（相机状态下沉）；工作区：改用 `MindmapMap`、结构键、选中即展开上层并删除 `locate`、`actions` / `statusNote` / `renderHandler` 三个属性、`.mindmap-workspace__map-tools`；对应用例 | T1 T2 |
| RFC-636-T4 | 面板：面包屑并入工具栏、处理节点并入题号行、`mindmap-pane` 容器与窄面板规则；选项点击规则的接线与样式；对应用例 | T1 T3 |
| RFC-636-T5 | 路由：脑图模式不渲染页脚，经插槽提供复核入口、草稿状态与处理节点；页头一行、页面高度与最小高度、窄容器工具栏的取舍；删除只为页脚服务的三条样式；对应用例 | T3 T4 |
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

- 设计门：请批前由本会话派生的独立只读检视按本目录三件套与所引源码检视，只审功能。
- 实现门：全部实现与用例写完后，由独立只读检视按确切文件清单检视，只审功能。

两个门都不做任何安全相关检视。

## 验收清单

- [ ] AC01～AC15（proposal §5）逐项有用例或实测记录
- [ ] 能力影响清单 D1～D10（proposal §4）交付时逐项回报；D6～D10 中被用户否掉的项已撤回
- [ ] 普通问答相关既有用例未改动且通过
- [ ] 干净导出构建的脑图 e2e 实际运行通过
- [ ] 本机 dev 环境三种窗口的复测数字记入验收记录
- [ ] 确切提交的 GitHub Actions 结果如实记录
