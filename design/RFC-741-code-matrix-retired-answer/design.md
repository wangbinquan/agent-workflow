# RFC-741 设计

行号以提交 `5db8247e9` 为准。“今天”指改动之前。起草时它们都来自读源码、测试与 git 历史，没有运行过；集中验证后来在旧代码上跑过对照（§6.4）。标“推断”的是由代码推出的。

路径简写：

| 简写 | 全路径 |
| --- | --- |
| `BE/` | `packages/backend/src/` |
| `DA/` | `packages/backend/src/modules/development-automation/` |
| `INT/` | `packages/backend/src/modules/integration/` |
| `BT/` | `packages/backend/tests/` |
| `FE/` | `packages/frontend/src/` |
| `FT/` | `packages/frontend/tests/` |

## 0. 与 RFC-294 的关系

### 0.1 每处改动落在哪里

| 改动 | 限界上下文 | 层 |
| --- | --- | --- |
| 应答的映射、行类型、读取端口收窄 | development-automation | application |
| 删就绪判断、修复链接、第二份平台判断 | development-automation | domain、application |
| 读取收成一次查表 | development-automation | infrastructure |
| 组合函数由四个参数减为两个 | development-automation | composition |
| 路由的说明文字与注释 | development-automation | inbound/http |
| 删三个只供矩阵用的读取及其转出 | integration | infrastructure、composition |
| 一处注释改准 | source-control | infrastructure |
| 删拼装文件，少传两个参数 | 装配根 | bootstrap |
| 四个文件、样式、文案 | 前端，不在 RFC-294 的分层范围内 | — |

归属的依据是 RFC-294 `design.md:665-667`：历史查询放在 development-automation 的 `code-history` 子目录。

### 0.2 承担的一步演进

- **减少一处重复判断**（RFC-294 `proposal.md:75`：“一个事实一个权威写入方”；`:215` 起的目标 G2 按模块定唯一归属）：RFC-732 列出两份“仓库属于哪个代码平台”的判断，删掉 development-automation 里的一份，留下 integration 的一份。另有一处没有收拢，见 §0.3。
- **装配根只装配**：删掉一个只为矩阵拼读取的文件。development-automation 不再经装配根向 integration、source-control、resource-catalog 要矩阵用的事实。
- 不新增跨模块依赖、端口、门面或公开合同。

### 0.3 留下的债

- 表 `repo_capability_config` 没有写者，两个读者是矩阵与迁移报告（`DA/infrastructure/migrationAssets.ts:81-89`）。表里的 `readiness`、`readiness_issues_json`、`dependency_revision`、`last_validated_at` 四列不再有意义。何时删表，与归档历史的保留期一起定。
- 其余六个读接口仍没有页面使用。
- `DA/application/code-history/codeMatrixQuery.ts` 还装着工作项、投递等用例，名字偏窄。改名会牵动无关引用，这次不做。
- 合并请求链接仍自己猜平台：`DA/infrastructure/missionReadModels.ts:326-343` 看端点名或仓库主机名是否含 `github`，其余都按 GitLab 拼，`:379` 调用。它不属于 RFC-732 列出的两份，也不影响矩阵；本 RFC 不改，记进 RFC-294 plan §9.2“第三个代码平台”。
- 恢复探测里按代码平台的差异仍未收成一张穷尽的表，归 RFC-294 plan §9.2“第三个代码平台”。

### 0.4 偏离项

没有偏离。

### 0.5 裁定

| 问题 | 裁定 | 理由 |
| --- | --- | --- |
| 关着的格子答什么 | 也答 `retired` | 答 `disabled` 会让人以为打开就能跑；开关在 `enabled` 里 |
| 用新值还是借 `misconfigured` | 新值 `retired` | 旧值的意思是“补齐就能用”，仍是误导 |
| `issues`、`repairActions` 去掉还是留空 | 留空数组 | 遍历或读长度的脚本不出错 |
| 要不要加“改用什么”的字段 | 不加 | 用户没有批准新增内容；去处写进接口说明 |
| 类型写成三个旧值加一个，还是只留一个 | 只留 `'retired'` | 类型上就答不出旧值 |
| 读取端口要不要并掉 | 保留 | application 不直接碰数据库；`BT/rfc395-history-readonly.test.ts:485` 也点名这个文件 |
| 两条“至少 50 个文件”的下限 | 改为 45 | 改后剩 48 个。下限只用来防止“一个文件都没找到”时空过，留少量余地 |
| 只用假 PostgreSQL 的矩阵用例 | 删除 | 真 PostgreSQL 由 `BT/rfc359-w8-code-capability-read-conformance.test.ts` 覆盖；登记假 PostgreSQL 的账本只减不增 |

## 1. 今天的代码

### 1.1 一次请求经过哪里

| 步骤 | 位置 | 做什么 |
| --- | --- | --- |
| 路由 | `DA/inbound/http/codeRoutes.ts:65-75` | 权限 `repos:read`，令牌可调；回答 `{ rows }` |
| 用例 | `DA/application/code-history/codeMatrixQuery.ts:86-105` | 逐行算就绪（:91），配上修复链接（:99） |
| 端口 | `DA/application/ports/code-history/capabilityMatrixRead.ts:9-19` | 每行带一份就绪计算的输入 `facts`（:14） |
| 读取 | `DA/infrastructure/code-history/capabilityMatrixRead.ts:35-127` | 读格子（:44-53）；没有就返回空（:54）；再读端点、模板、触发器、代理 |
| 组合 | `DA/composition/codeHistoryQueries.ts:32-47` | 参数 `db, agents, history, codeHost`；`agents` 与 `codeHost` 只交给矩阵（:41） |
| 装配 | `BE/bootstrap/daemonHttpComposition.ts:317-322` | 传四个参数 |

有行时的查询次数：格子 1、端点 1、模板 1、触发器 1、代理 1，共 5 次，由 `BT/rfc359-w8-code-capability-read-conformance.test.ts:391`、`:410` 钉着。
两个平台都有启用的端点时，还要读仓库地址与连接（`DA/application/code-history/resolveRepoEndpoint.ts:88-91`），最多 7 次。

### 1.2 应答的声明

`DA/application/ports/code-history/codeQueries.ts:63-73` 的 `CodeMatrixRow`，是模块内的 TypeScript 接口，不在 shared 包，也没有运行时校验。
表里另有存下来的 `readiness` 列（`DA/infrastructure/persistence/capabilityTemplateSchema.ts:68`），矩阵不读它，改后也不读；那一列的取值约束（:81-86）不加 `retired`。

### 1.3 RFC-732 列出的两份平台判断

| | 第一份（保留） | 第二份（删除） |
| --- | --- | --- |
| 位置 | `INT/domain/repositoryProviderMatch.ts:11` | `DA/domain/code-history/repoProvider.ts:56` |
| 谁用 | 数字员工交付合并请求（`INT/application/developmentCodeHostDelivery.ts:142`） | 只有矩阵（`DA/application/code-history/resolveRepoEndpoint.ts:101`） |
| 认不出时 | 对 `github.com`、`gitlab.com` 按域名兜底，否则答空（:69-71） | 只配了一个平台就算它的，否则拒绝（:96-105） |

两份规则不同，同一个仓库可能得到不同结论。第二份随矩阵的就绪计算一起删除，不需要调和。

### 1.4 四个前端文件

| 文件 | 行数 | 谁引用 |
| --- | --- | --- |
| `FE/components/code/CapabilityFlow.tsx` | 317 | `graphResponse.ts:13`（只取类型）与测试 |
| `FE/components/code/stageLayout.ts` | 137 | `CapabilityFlow.tsx:44` 与测试 |
| `FE/components/code/graphResponse.ts` | 52 | 只有测试 |
| `FE/components/code/TemplateUpstreamPanel.tsx` | 175 | 没有 |

## 2. 矩阵接口的改法

### 2.1 回答

某仓库有两格，一格关着、没选模板，一格开着：

```json
{
  "rows": [
    {
      "repoId": "group/app",
      "capability": "ci-fix",
      "enabled": false,
      "readiness": "retired",
      "issues": [],
      "repairActions": [],
      "templateId": null
    },
    {
      "repoId": "group/app",
      "capability": "mr-review",
      "enabled": true,
      "readiness": "retired",
      "issues": [],
      "repairActions": [],
      "templateId": "tpl-review"
    }
  ]
}
```

没有行时仍是 `200 {"rows":[]}`。模板已被删除时，`templateId` 仍给原来的 id，与今天相同。

### 2.2 类型与端口

`DA/application/ports/code-history/codeQueries.ts`：

```ts
/** One stored repository × capability cell. The capabilities were retired by RFC-310; only the stored choices are left. */
export interface CodeMatrixRow {
  repoId: string
  capability: string
  enabled: boolean
  /** Always this: no capability can run any more, whatever the cell says. */
  readiness: 'retired'
  /** Kept, always empty: callers iterate them. */
  issues: readonly []
  repairActions: readonly []
  templateId: string | null
}
```

`DA/application/ports/code-history/capabilityMatrixRead.ts` 的行去掉 `facts`，只留 `repoId`、`capability`、`templateId`、`enabled`。

### 2.3 数据流

路由 → 用例 → 读取端口 → 一次查表。用例只做映射：

```ts
export function createCodeMatrixQuery(reader: CapabilityMatrixReadPort): CodeMatrixQuery {
  return {
    async forRepo(repoId) {
      return (await reader.loadForRepo(repoId)).map(
        (row): CodeMatrixRow => ({
          repoId: row.repoId,
          capability: row.capability,
          enabled: row.enabled,
          readiness: 'retired',
          issues: [],
          repairActions: [],
          templateId: row.templateId,
        }),
      )
    },
  }
}
```

读取函数变成 `createCapabilityMatrixRead(db)`，只保留今天 :43-53 的一次查询（按仓库过滤、按能力名升序）。
组合函数变成 `composeCodeHistoryQueries(db, history)`。

### 2.4 接口说明

`codeRoutes.ts:72` 的 `summary` 会出现在“API 文档”页（`BE/platform/operations/apiDocs.ts:99-107`，`FE/lib/api-docs-markdown.ts:181`）。改为：

> Cells of the retired capability matrix: readiness is `retired`; digital employees replaced it

草案的原句更长：“The stored cells of the retired repository × capability matrix; every readiness is `retired` (digital employees replaced it)”。它比这一页上别的说明都长，窗口宽 1280 像素时整张 REST 表的列宽都跟着变，`digital-employees:read` 这样的权限名要折行，页面多出六百多像素；改短之后，中英文界面的列宽与表高都同改动前一样。改短后的这一句仍是这一页上最长的说明（93 个字符，其次 87；原句 124），只是量出来不再影响列宽；用例按字符数管住它不再变长（`BT/api-code-routes.test.ts`），宽度本身只有浏览器量得出来，要加长就得先重量这一页。意思没有少：列的是格子，矩阵已退役，`readiness` 是 `retired`，由数字员工取代。

### 2.5 删除的后端文件

九个，共 569 行；逐个搜过引用，读者都在矩阵这条链上。

| 文件 | 行数 | 内容 |
| --- | --- | --- |
| `DA/domain/code-history/cellReadiness.ts` | 83 | 就绪判断 |
| `DA/domain/code-history/repairActions.ts` | 81 | 六种修复链接 |
| `DA/domain/code-history/repoProvider.ts` | 106 | 第二份平台判断 |
| `DA/application/code-history/readinessFacts.ts` | 69 | 选触发器、槽位 |
| `DA/application/code-history/resolveRepoEndpoint.ts` | 103 | 选端点 |
| `DA/application/ports/code-history/repoEndpointRead.ts` | 42 | 端点、连接、触发器的端口 |
| `DA/application/ports/code-history/existingResources.ts` | 4 | “代理是否存在”的端口 |
| `BE/bootstrap/codeHistoryCodeHost.ts` | 28 | 拼装上面的端口 |
| `INT/infrastructure/codeHostFactQueries.ts` | 53 | 三个读取 |

### 2.6 修改的后端文件

十个：

| 文件 | 改什么 |
| --- | --- |
| `DA/application/code-history/codeMatrixQuery.ts` | §2.3 的映射；删 :17-18 的 import；重写 :1-5 与 :58-78 讲“读时现算”的注释；:155-172 里“管理员今天看到 `readiness = ready`”改准 |
| `DA/application/ports/code-history/codeQueries.ts` | §2.2 的类型；删 :19-23 的 import；重写 :7-18、:26 的注释 |
| `DA/application/ports/code-history/capabilityMatrixRead.ts` | 删 `facts` 与 import；头注释 |
| `DA/infrastructure/code-history/capabilityMatrixRead.ts` | 只留一次查询 |
| `DA/composition/codeHistoryQueries.ts` | 去掉两个参数、:5-6 的 import 与 :49 的转出 |
| `DA/inbound/http/codeRoutes.ts` | `summary`；注释 :7-9 仍写着可以“flip one cell”，:122-129 仍写着 `readiness = ready`，都改准；:13-19 与 :21-24 仍用现在时说“给仓库打开一项能力”和“仓库所有者可以拨的开关”，改为只讲这些读接口为什么用 `repos:read`，并写明开关已经没有了 |
| `DA/domain/code-history/deliveryChain.ts` | 头注释 :4-6 的同一句 |
| `BE/bootstrap/daemonHttpComposition.ts` | 删 :102 的 import 与 :123 的 `createAgentExecutionQueries`（本文件只在 :319 用），:317-322 改为两个参数 |
| `INT/composition.ts` | 删 :74-75 |
| `BE/modules/source-control/infrastructure/repositoryIdentityQueries.ts` | :41-43 的注释说 `redactedUrl` 供矩阵用；改为供合并请求视图用（`DA/infrastructure/missionReadModels.ts:375`）。函数不变 |

不能跟着删的，因为还有别的读者：

- `redactedUrl`，见上表最后一行；
- resource-catalog 的 `existingIds`（`BE/modules/resource-catalog/infrastructure/workgroupLaunchResourceOperations.ts:55`）；
- 能力的阶段合同，`/api/code/capabilities` 与阶段图还在用（`codeRoutes.ts:214-224`、`:247-258`）。

## 3. 前端的改法

删除 §1.4 的四个文件（681 行），连同：

| 对象 | 位置 |
| --- | --- |
| 三个测试，共 400 行 | `FT/rfc307-capability-flow.test.tsx`、`FT/rfc307-graph-response.test.ts`、`FT/rfc307-stage-layout.test.ts` |
| 样式 | `FE/styles.css:28903-28988`，共 86 行，含末尾一个分隔用的空行：`.stage-flow`、`.stage-node*`、`.stage-edge*` |
| 文案 `capabilityFlow` | `FE/i18n/en-US.ts:53-71`；`FE/i18n/zh-CN.ts:64-81`（类型）、`:6952-6969` |
| 文案 `code.upstream` | `FE/i18n/en-US.ts:1702-1722`；`FE/i18n/zh-CN.ts:2001-2019`（类型）、`:9201-9221` |

不能碰的：`.employee-execution-stage-*`、`.canvas-node*` 与 `@xyflow/react`，都还有页面在用。
`.mission-stage-board*` 也不动，但理由不同：它只出现在 `FE/styles.css:29423-29779`，没有组件使用，与这四个文件无关，记进积压（plan §4.3）。

## 4. 前后对照

| 情形 | 今天 | 改后 |
| --- | --- | --- |
| 仓库没有配置过 | `200 {"rows":[]}`，1 次查询 | 相同 |
| 开着，条件齐全 | `ready`，两个数组空，5 次查询 | `retired`，两个数组空，1 次查询 |
| 开着，没选模板 | `misconfigured`，缺项与链接非空 | `retired`，两个数组空，`templateId` 仍为空 |
| 开着，模板已删 | `misconfigured`，含 `framework-missing` | `retired`，两个数组空，`templateId` 仍是原 id |
| 开着，认不出属于哪个平台 | `misconfigured`，含 `code-host-unconfigured` | `retired`，两个数组空 |
| 关着 | `disabled`，两个数组空 | `retired`，两个数组空 |
| 表里存着 `ready` | 不看，现算 | 不看，`retired` |
| 没有登录 | 401 | 相同 |

## 5. 失败模式

| 会出什么问题 | 怎样处理 |
| --- | --- |
| 仓库外的脚本只认三个旧值，遇到 `retired` 报错 | 不可避免，写进能力影响清单（proposal §5）与发布说明（plan §4.4） |
| 读表失败 | 与今天相同，整个请求按统一的错误格式失败（500），不会答成空表；用例见 §6.1 |
| 端点、触发器、模板、代理的表读不出来 | 今天会让矩阵失败；改后不读它们，矩阵不受影响 |
| 升级后换回旧程序 | 库没有改动，旧程序照旧现算 |
| 删样式时误删别的 `stage` 类 | 只删 §3 列出的一段；类型检查查不出样式，靠集中验证时看一眼数字员工与任务画布 |

### 5.1 忘了改一处会怎样

| 忘了什么 | 谁会发现 |
| --- | --- |
| 某处仍答旧状态 | 类型检查：`readiness` 只有 `'retired'` |
| 某个调用者仍传四个参数 | 类型检查 |
| 某个被删文件没删，或读取还留着 | 三道上限为 0 的门：`unreachable-production-files`、`exported-names-nobody-reads`、`operations-nobody-calls`（`architecture/counts.json`） |
| 装配根名单里还留着已删的文件 | `BT/architecture/rfc317-module-boundary.test.ts` 新加的一条：名单里的文件都要在磁盘上，不许重复 |
| 两条下限没改 | `BT/rfc732-code-capability-merge-boundary.test.ts:68-70`、`BT/rfc308-source-cutover.test.ts:72` 判红（48 < 50） |
| 只删一种语言的文案 | 类型检查：两份文案都按同一个类型写 |
| 前端名单里的已删测试没去掉 | `BT/rfc700-ci-wave3-consolidation.test.ts:1187-1188` 判红，它要求名单里的文件存在 |
| 前端文件日后又被加回来 | 前端没有“到不了的文件”这道门，由新用例发现（§6.2） |
| 注释没改准 | 没有机器检查，实现门逐条看 §2.6 |

## 6. 测试策略

### 6.1 后端

每个被收缩的分支都有用例；C1～C5 是 proposal §5 的编号。

| 要证明的 | 用例 | 文件 |
| --- | --- | --- |
| C1：条件齐全的格子也答已退役 | 沿用现有种子（改动前那一格答 `ready`），整行逐字相等，两个引擎 | 改写 `BT/rfc359-w8-code-capability-read-conformance.test.ts:223-374` |
| C2、C4、C5：没选模板、模板已删、没有唤醒来源 | 同一条用例里的另外三格，两个数组都是 `[]` | 同上 |
| C2、C4：认不出平台 | 沿用两个平台都配了的种子，答 `retired` | 改写同文件 :416-468 |
| C3：关着的格子 | 同一条用例的第五格，`enabled` 为假而 `readiness` 是 `retired` | 同上 |
| 不看表里存的旧状态 | 一行存 `ready`，一行存 `misconfigured`，都答 `retired`；用 `BT/helpers/legacyCapabilitySeed.ts` 的 `seedCapabilityCell`，它有这个参数 | 同文件新增 |
| 只查一次、只查一张表 | 0、1、5 格各一次；断言语句里只有 `repo_capability_config` | 改写同文件 :376-414、:470-478 |
| 接口上的完整回答 | 种两格后请求：一格开着且条件齐全（端点、连接、仓库、触发器、模板、代理都在），一格关着。断言完整 JSON，七个字段一个不多一个不少。种子写在本文件里，不调用组合函数，§6.4 要拿它在旧代码上跑 | `BT/api-code-routes.test.ts` 新增；现有的空表与 401 两条不改 |
| 顺序与隔离 | 两条既有用例不改断言 | `BT/rfc304-code-queries.test.ts:157-178` |
| 排序是语句要的 | 在用例的小库上，两个引擎都经（仓库，能力）的唯一索引读，没有 `ORDER BY` 也是这个顺序，看回答分不出来；所以断言那一条语句按 `capability` 升序，两个引擎。离开用例的库，这个顺序就不一定有：另造的一张四行小表带同样的唯一索引，PostgreSQL 17 没有按索引顺序读，答的是写入的顺序（真正的那张表没有试过） | `BT/rfc359-w8-code-capability-read-conformance.test.ts` 里数查询的一条 |
| 读表失败不答成空表 | 读取端口报错，用例原样报错；语句报错，经读取、用例、路由之后回答是 500，不是 `{"rows":[]}` | 前一条在 `BT/rfc304-code-queries.test.ts`；后一条在 `BT/rfc349-code-history-composition.test.ts`，那里有现成的假 PostgreSQL 连接，能让一条语句失败 |
| 装配没有掺假 | 断言装配文件里生成 `codeHistoryQueries` 的整句，以及它只被原样交给路由一处；把其中几个查询换成空的替身就判红 | `BT/rfc349-code-history-composition.test.ts` |
| 接口说明 | 从 `GET /api/docs/api` 的回答里取这个接口的一条，断言 `summary` 含 `retired`，不含 `with readiness` 与 `repair`，不把 `ready`、`misconfigured`、`disabled` 三个旧值当词写出来，长度不超过 93 个字符（§2.4） | `BT/api-code-routes.test.ts` 新增 |
| 类型只有一个取值 | 编译期断言 `CodeMatrixRow['readiness']` 就是 `'retired'` | `BT/rfc732-code-capability-merge-boundary.test.ts` |
| 第二份平台判断与就绪计算不回来 | 在两族文件里找这三个导出名：`resolveRepoProvider`、`deriveReadiness`、`repairActionsFor`，应当没有；带负对照（拼一段含该导出的源码，必须找得到） | 同上 |
| 其余六个接口、迁移报告不变 | 查回答的既有断言不改，只改组合函数的参数；查装配原文的一条断言跟着改（plan §4.1） | plan §4.1 列出的文件；`BT/rfc310-pr9-migration-analyzer.test.ts` 完全不改 |

不新建后端用例文件，因此不增加守卫清单与批池名单的条目。

### 6.2 前端

新文件 `FT/rfc741-retired-code-surfaces.test.ts`，断言：四个文件不存在；两份文案没有 `capabilityFlow` 与 `code.upstream`；样式表没有 `.stage-flow`、`.stage-node`、`.stage-edge`。
文案按对象路径查：引入 `enUS`、`zhCN` 两个对象，看有没有这两条路径。不按文字搜，因为源码里只有 `upstream:` 这个键（`FE/i18n/en-US.ts:1703`），别处日后出现同名键会误报。
带负对照：同一个查找函数对含这些内容的样例必须报出。登记进 `packages/frontend/vitest.config.ts` 的 `sourceGuardFiles`。
文件名不含守卫字样（`BT/architecture/census.ts:720-722` 的规则），不必登记进守卫清单。

### 6.3 要搬走的一条断言

source-control 的 `redactedUrl` 在仓库不存在时答空。这一条今天只由两处要删的断言覆盖：
`BT/rfc655-code-capability-table-access-boundary.test.ts:263`、`:281` 与 `BT/rfc359-w4-b5a-adapters.test.ts:174`。函数还在用，所以在删之前把它搬到 `BT/rfc664-employee-workspace-repository-location-boundary.test.ts`。那里今天只测有地址与地址为空（:452-466）。

### 6.4 改前改后的对照

用 `BT/api-code-routes.test.ts` 里新增的“完整回答”一条。它只发 HTTP 请求，同一份文件在新旧代码上都能跑。

1. 集中验证时把它放到提交 `5db8247e9` 的代码上跑：应当判红，且实际值是条件齐全的一格 `ready`、关着的一格 `disabled`。
2. 在新代码上跑：两格都是 `retired`，通过。

两次都跑 SQLite 与 PostgreSQL。第 1 步要看清红的原因，只看到“红了”不算。

不用改写后的 `BT/rfc359-w8-code-capability-read-conformance.test.ts`：它按两个参数调用组合函数，旧代码要四个（`DA/composition/codeHistoryQueries.ts:32-40`），缺了参数会先抛错，看不到 `ready`（推断）。

**结果**（2026-12-27）。同一份 `BT/api-code-routes.test.ts`，每次 19 条，在三份代码上各跑 SQLite 与 PostgreSQL 17：

| 代码 | SQLite（macOS） | PostgreSQL 17（Linux 容器） |
| --- | --- | --- |
| `5db8247e9`，本文行号所指的提交 | 17 过 2 红，退出码 1 | 17 过 2 红 |
| `bb2579329`，动手实现时的基准 | 17 过 2 红，退出码 1 | 17 过 2 红 |
| 改动之后 | 19 过，退出码 0 | 19 过 |

- 旧代码上红的都是同样两条，四份日志逐份看过。“完整回答”一条只差 `readiness`：条件齐全的一格实际是 `ready`，关着的一格是 `disabled`，其余字段都相同。另一条是接口说明，取到的是旧句子。没有别的用例红，也没有超时。另有一次是从 macOS 上直接连 PostgreSQL 跑的，慢到无关的用例碰到 15 秒的上限，中途停掉，没有算在表里。
- PostgreSQL 三次的退出码没有记下来，表里是 bun 收尾时报的条数。
- 之后实现门的修补改了接口说明的措辞并加了用例（§9.2），这份文件只改了一处注释。改后又在两个引擎上各跑一次（都在 Linux 容器里），19 条全过。

比本节要求的多做了一步：把 `bb2579329` 与改动之后的代码各编译成程序，跑在同一份 SQLite 数据的两个副本上。矩阵五种格子的回答只差 `readiness`、`issues`、`repairActions`；其余六个读接口、能力模板接口与 `migration-report` 的回答相同（只差报告的生成时间）；数字员工首页、员工类型、任务画布、工作流编辑器各页的元素与样式都没有变。
两个程序都跑在 macOS 上，页面用 Chromium 看，窗口 1280×900。改动之后的那一个由实现门检视的版本编成（本地提交 `c9b62f6ce`，上库时重新提交过，`main` 上没有这个编号）。之后实现门的修补在生产代码里只改了接口说明的那一句与注释，没有为此重做这次对比；那一句对列宽的影响另外编译、另外量过（§2.4）。

没有跑的：编译后的程序接 PostgreSQL；界面的暗色主题、别的窗口宽度与 WebKit；有已执行阶段的员工任务页。

## 7. 会判红的守卫与账本

| 位置 | 要做什么 |
| --- | --- |
| `BT/architecture/census.ts:171-172` | 去掉 `codeHistoryCodeHost.ts` 一行与注释 |
| `BT/rfc732-code-capability-merge-boundary.test.ts:68-70`、`BT/rfc308-source-cutover.test.ts:72` | 下限 50 → 45 |
| `architecture/guard-manifest.json:4273-4286` | 去掉 `rfc655-code-capability-table-access-boundary`；它登记的不变量 `a-table-belongs-to-one-context` 仍有别的守卫 |
| `BT/architecture/rfc359-w5-postgresql-fake-runtime.test.ts:77` | 去掉 `rfc349-code-matrix-postgresql-adapter.test.ts` |
| `scripts/ci/backend-shared-pool.ts:388`、`:389`、`:2122`、`:2741`、`:2939` | 五个已删的用例文件；用 `bun run sync:backend-pool` 重新生成，不手改。注释里的文件数会跟着变（plan §4.2） |
| `packages/frontend/vitest.config.ts:243-244` | 去掉两个已删的测试，加上新的一个 |
| `BT/rfc700-ci-wave3-consolidation.test.ts:154` | 去掉 `tests/rfc307-capability-flow.test.tsx` |

**读过、不用改的**（集中验证与实现门之后，对应的用例都跑过，只有一行例外：`architecture/e2e-endpoint-coverage.json` 那一行要拿一次完整端到端运行的记录来比，本机没有这份记录，RFC-319 里做这种比对的几条用例一直是跳过的，在主 CI 里也跳过，只有夜跑 `e2e-full-nightly` 比；2026-12-28 收口时还没有一次包含 `1b910dff5` 的夜跑，所以这一行还没有拿真实运行比过（2026-12-30：夜跑 run 52762042753 包含它，比过了，通过）。跑过的里面，除 `architecture/counts.json` 一行，都没有红。那一行的用例自己有 20 秒的上限，机器忙时会超时，没有断言不成立：单独跑这份文件，SQLite、macOS，改动前后的代码各三次，都是一次超时、两次通过；与别的文件一起跑时，改动之后的代码又超时三次，macOS 两次、Linux 容器一次。合到当天的主干之后，它在 Linux 容器里通过）：

| 位置 | 原因 |
| --- | --- |
| `BT/contracts/registry.ts:239`、`BT/architecture/rfc329McpSurfaceLedger.ts:650`、`BT/rfc439-code-capability-inbound-bindings.test.ts:110` | 路由、权限、令牌没变 |
| `architecture/e2e-endpoint-coverage.json:18` | 接口还在，仍没有端到端用例打到；删这一行反而会红 |
| `architecture/e2e-capability-ledger.json` 的 DE-45 | 证据是两条接口用例，没有变 |
| `architecture/commons-manifest.json:61-74` | 指向的文件还在，说法仍成立 |
| `BT/rfc704-ci-wave4-consolidation.test.ts:740` | 前端源码守卫名单减二加一，约 370 条，仍高于下限 360 |
| `architecture/counts.json` | 各项上限不变 |
| `.github/*-test-timings.json` | 由定时流程维护。分片时只拿现有的文件名去查用时，残留的已删条目查不到，不影响分片 |

## 8. 与 RFC-740 相交的文件

RFC-740 已完成（2026-12-25，`56b7d7de8`）。生产后端没有交集。两边都会改的有七个：两份文案、`scripts/ci/backend-shared-pool.ts`、`docs/audit-backlog.md`、`design/plan.md`、`STATE.md`、RFC-294 `plan.md`。段落不同；后落地的一方在对方的版本上改。批池清单是生成物，重跑同步命令，不手工合并。

## 9. 设计门与实现门

### 9.1 设计门

2026-12-25，三个独立的只读评审，只审功能，各看一面：事实与引用；行为与测试；与总纲的契合、可行性。都只读源码，没有运行用例。三位的结论都是“改后通过”。

| 评审 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- |
| 事实与引用 | 0 | 2 | 6 |
| 行为与测试 | 0 | 3 | 6 |
| 契合与可行性 | 0 | 2 | 5 |
| 合计 | 0 | 7 | 17 |

二十四条里有七条与别的说的是同一件事，去重后十七件。逐条回到源码核过，全部成立，都已折入；其中两条的细节有出入，见下。矩阵的回答、删除的文件与影响清单的条目都没有变，也没有新增用户可见的变化。

| 最要紧的发现 | 改了什么 |
| --- | --- |
| “只剩一份平台判断”说满了：拼合并请求链接的函数自己按名字猜平台（`DA/infrastructure/missionReadModels.ts:326-343`） | 改成“RFC-732 列出的两份只剩一份”；proposal §2、§3、§4 第 9 条、§6，本文 §0.2、§0.3，plan T3 与 §4.3。函数不改 |
| 改前改后的对照照原文做不出来：改写后的用例少传两个参数，在旧代码上先抛错，看不到 `ready` | §6.4 改用只发 HTTP 请求的用例；§6.1 写明它的种子 |
| AC-11 要求说明“不再提就绪”，而给定的新说明里有 `readiness`，照字面永远验收不过 | AC-11 重写；§6.1 从接口文档的回答里取这一条来断言 |
| 发布说明不属于任何任务，没说存在哪里，也没说 `retired` 是新值、开没开看 `enabled` | plan §4.4 给出原文与存放处，并入 T7；新增 AC-13 |
| “前端目录里的文件都有页面在用”不成立，plan 自己就记了两个没人用的 | proposal §6 只说这四个文件 |
| `BT/rfc349-code-history-composition.test.ts` 漏列两个随之无用的 import | plan §4.1 补 `:2`、`:15` |

其余十一件：

- proposal：字段“类型不变”改为“JSON 类型不变”；C4 补上“模板已删”的两种查法；影响清单注明在哪个提交上核对；AC-8 写明一条装配断言的例外。
- 本文：§3 改正 `.mission-stage-board*` 不动的理由；§0.2 改正对 RFC-294 的引用；§6.2 文案按对象路径查；§8 补三个相交的文件。
- plan：§4.2 写明批池清单的文件数也会变；§4.3 写明 `STATE.md` 的那一段在后一笔提交里；§5 补 AC-9 与 AC-10 怎样核对。

**没有整条不采纳的。** 没有照原话采纳的有三处：

- 对照还有另一种做法：旧代码上保留四个参数，只换期望值。没有取，那样新旧两边跑的不是同一份用例。
- 核对“没有新的写入”，评审建议搜 `repoCapabilityConfig`，说只应有声明与两个读取文件。实际还有旧库迁移的冻结定义 `BE/platform/persistence/migration/epoch1/definitions.ts:61-63`，共四个 `.ts` 文件。plan §5 按四个写，并另查写入语句。
- 漏列的第二个 import，一位评审写 `:14`，一位写 `:15`；源码里是 `:15`。

折入后的三份文档没有再送评审。

### 9.2 实现门

2026-12-27，四个独立的只读评审，只审功能，看的是写完全部代码与用例、做过集中验证之后的版本。四位的结论都是“通过，有意见”，没有一条必须改。

| 评审 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- |
| 逐条核对需求（proposal §4、§5、§7） | 0 | 1 | 2 |
| 用例能不能发现错误（植入 64 处错误，56 处被发现）与旧行为 | 0 | 1 | 3 |
| 文档与账本 | 0 | 2 | 4 |
| 用编译后的程序走一遍 | 0 | 0 | 1 |
| 合计 | 0 | 4 | 10 |

十四条里有三条与别的说的是同一件事，去重后十一件。

**已改的九件：**

- 装配文件的断言只找调用的原文，把组合好的查询包一层、把投递、工作项与执行记录三个换成空的替身，没有用例会红。改为断言整句（§6.1）。随旧用例 `rfc655-code-capability-table-access-boundary` 删掉的正是这一层保护。
- 读表失败被吞成空表没有用例管。用例与路由各补一条（§6.1）。
- 去掉 `ORDER BY` 没有用例会红。改为断言语句，原来那条的注释写明它证明什么、证明不了什么（§6.1）。
- 装配根名单里留着已删的文件没有人发现。补一条（§5.1）。
- `codeRoutes.ts` 的头注释前面说“只有读”，后面仍说有开关。改准（§2.6）。
- 接口说明太长，改变了“API 文档”页整张表的列宽。改短（§2.4）。
- §3 的样式行数少算了末尾的空行；plan §4.3 给 `.mission-stage-board*` 的行号会被本 RFC 自己的删除挪动，改为只写类名；`BT/api-code-routes.test.ts` 一处注释把两格叫“第一格、第二格”，与回答里的顺序相反，改为按内容称呼。

前四件连同各自的错误都植入过：新用例因为该错误判红，去掉错误就通过。
评审植入而没被发现的八处里，七处就是这四件；剩下一处是把 `issues` 的类型放宽，它的值由各条整行断言管着，没有另加用例。

**没有在这一轮改的两件：**

- plan §4.3 与 §4.4 的登记（`STATE.md` 的发布说明、索引、RFC-294、积压）不在被检视的版本里。它们要写在发布时的 `main` 上，随发布一起写（2026-12-28：发布说明、RFC-294 与积压已随 `d6dadd852` 写好，索引的状态随收口改）。§6.4 的结果同属这一条，已经填上。
- 三处带日期的旧记录仍把本 RFC 称作草案，收口时加注（2026-12-28 已加）。

**实现门没有核对的：** 编译后的程序接 PostgreSQL；WebKit、暗色主题与 1280×900 以外的窗口；有已执行阶段的员工任务页的 Runtime 页签；正在运行的程序每次请求发几条语句（只由用例数过）；全部后端用例与端到端用例；仓库外有没有调用这个接口的脚本。
