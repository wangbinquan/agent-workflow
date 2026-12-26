# RFC-743 设计

**路径约定**：`FE` = `packages/frontend/src`，`FT` = `packages/frontend/tests`，`BE` = `packages/backend/src`，`BT` = `packages/backend/tests`，`SH` = `packages/shared/src`；其余从仓库根写起。行号以提交 `5db8247e9` 为准。

**证据**：没有标的都是读源码得到的。“试过”指起草时在仓库外的副本里编译或跑过工具（类型检查用 `tsc` 与 `tsgo` 各一遍，结论逐行相同；目录规则用 dependency-cruiser）。“推断”指没有试过。仓库的测试一条没有跑。

**用词**：“合同”是本 RFC 新加的、写在 shared 的那一份；“登记”是 `BT/contracts/registry.ts` 里的一条。

## 0. 本次裁定与 RFC-294 对齐

### 0.1 每项落在哪里

| 改动 | 归属 | 层 |
| --- | --- | --- |
| 前端目录与引用规则 | 前端；不属于任何后台 bounded context | `.dependency-cruiser.cjs`、`scripts/depcheck.ts` |
| 合同的类型与每一份合同 | `packages/shared`。每份合同归声明那条路由的后台模块，文件名就是模块名 | `SH/api/` |
| `registerEndpointRoute` | platform | `BE/platform/http/`，与 `registerRoute`、`registerOperationRoute` 同处 |
| 路由登记 | 各模块自己 | `inbound/http/`，不变 |
| 前端调用 | 前端 | `FE/api/endpoint.ts` |
| 样板 | workspace-insight | `inbound/http/taskWorkspaceInsightRoutes.ts` |

不新增跨模块的 import、端口、门面或公开合同（`public/`），不改 SQL、用例与装配。平台不认识任何业务名字：`registerEndpointRoute` 只收合同这个值。

RFC-294 proposal 第 457 行把前端与接口合同划在总纲之外，写明“需要时另立 RFC”。它的 D25 不设后继总纲、D26 不为扩展性设指标，本 RFC 都照办：不写成波次，不量“改动宽度”。

### 0.2 承担的演进与留下的债

**承担**：

- RFC-294 plan §9.3“前端与前后端接口合同要不要立目标架构”一行。
- 新的入站路由，请求解析集中在平台一处；处理函数只剩调用用例与返回结果，更接近“入站层只做转换”。
- C18（新增的依赖默认必填）用到合同上：五项都必填，没有就写 `null`。

**留下**：

- `components/<功能>/` 与 `features/<功能>/` 长期并存。这是有意的，不是没做完。34 个旧目录与 8 个旧业务组件由动到它的 RFC 决定搬不搬。
- 旧端点 545 条没有合同，另有 42 条没有登记。只减不增，没有期限。
- 合同里请求体与 JSON 应答两项，本 RFC 没有生产使用者（样板两样都没有），第一个使用者是下一个新端点。这段时间由用例证明它们能用。
- 根上有些带业务含义、但不引用业务目录的组件（例如 `ScheduleDialog`、`WebhookEndpointCard`、`IntentMountDialog`、`TaskOutputPanel`），工具分不出来，不点名，按公共件看。后果：它们以后要引用业务目录时会红，得先搬进用它的功能目录，旧目录也行（proposal §4 第 18 条）。

### 0.3 偏离项（请用户确认）

**对 RFC-294：没有偏离。** `KNOWN_VIOLATIONS` 保持为空。

另有两件不是对 RFC-294 的偏离，但要说清楚：

1. **取代 RFC-733 design §1.2 的半句**：“只有一个 HTTP 路由 → 普通路由，什么都不必声明”。改后：操作目录里仍然什么都不必声明；前端要用的新端点，在 shared 写一份合同。用户已同意。同节“不把存量全部换成描述符”的裁决不动，它的两条理由（会拒收今天能过的请求、换来的东西没有使用者）对新端点都不成立。
   合同也不是操作目录里的第三种声明：目录里仍只有描述符与 `route`，合同是路由登记引用的一份数据。
2. **样板改了一个已有的端点**。同意过的说法是“不为样板迁存量”。理由见 §2.6。用户不同意时的退路：不改样板，后端函数随第一个新功能一起落地；那之前规则写进了 CLAUDE.md 而没有可用的函数，所以不建议。

### 0.4 其他裁定

- **存量不迁**。守卫只看“新的方法加路径”。
- **应答只在编译期核对**。用例选填，写了就按合同的 schema 核对（§3.5）；直接把库里的 JSON 返回出去的端点，由评审要求补一条应答用例。
- **一处登记函数收两种路由**（普通路由、带描述符的操作）。只收普通路由的话，页面与 MCP 共用的新端点会没有出路：守卫要合同，而描述符路由交不出来（§2.4）。
- **不给 `features/` 之间的互引立规则**。文件级的取值环由已有的 `no-circular` 挡住。两个功能都要用的件，建议抽到公共处或其中一方的独立文件。
- **不锁旧目录里的文件名**。在旧目录里给旧功能加文件是允许的；把一个全新功能塞进旧目录，靠评审。列一份三百多个文件名的名单能管住它，但每次正常的小改都会撞上。
- **不查前端手写的路径**。多数新端点的路径由变量拼出来，按字面量找不到，误报与漏报都多。

## 1. 代码放哪里、谁能引用谁

### 1.1 今天

- `FE` 有十个一级目录：`api`、`components`、`data`、`features`、`hooks`、`i18n`、`lib`、`routes`、`stores`、`types`。`components/` 465 个文件，41 个子目录；`features/` 39 个文件，有生产代码的是 `review-experiments` 与 `development-automation/graph-development`。
- `.dependency-cruiser.cjs` 与前端有关的只有 `no-frontend-to-backend`（`:53`）、`no-shared-to-app` 与不限包的 `no-circular`。前端内部没有规则。
- `scripts/depcheck.ts` 的 `PACKAGES` 已含 `frontend`，CI 在 `.github/workflows/ci-work.yml:175` 跑它。执行的地方不用加。
- `scripts/depcheck.ts:221` 只打印规则名与两个文件，不打印规则里的说明。

### 1.2 落位规则

| 要写的东西 | 放哪里 |
| --- | --- |
| 一个新功能的组件、hook、请求、纯函数、文案、样式 | `features/<用户看到的功能>/`，一层。名字用短横线，取界面上的叫法，不取后台模块名 |
| 不止一个功能用、本身不含业务的组件 | `components/` 根，或七个公共子目录：`gallery`、`icons`、`operations`、`prose`、`shell`、`split`、`tour` |
| 路由声明、取参数、把功能拼成页面 | `routes/`。新的路由文件不自己取数 |
| 公用的 hook、纯函数、请求、状态 | `hooks/`、`lib/`、`api/`、`stores/` |

- **旧功能**：34 个旧目录与 8 个根上的业务组件（`AgentForm`、`AgentImportDialog`、`InputsEditor`、`NodeDetailDrawer`、`Onboarding`、`OutputsEditor`、`RuntimeList`、`RuntimeParameterPicker`）原地有效，小改就地改。某份 RFC 决定把一个旧功能迁进 `features/` 时，整个目录一起搬，同批把它从规则的名单里去掉。
- `features/development-automation/graph-development/` 是两层，保持原样，不为统一层数而搬。
- **文案**：新功能自己一个文案文件，两个大文案文件各加一行接上；已有先例 `FE/i18n/mindmap.ts`、`observation.ts`。**样式**：功能目录里一个 `.css`，由功能的入口组件引入；先例 `FE/features/review-experiments/ReviewExperiments.css`。公共样式类照旧优先用。
- **用例**仍放 `FT/`。
- 这一节里“一层”“文案与样式自带”“路由文件只接线”“名字起得对不对”没有守卫，由评审看。

功能与后台模块不是一一对应，下表只供查找：

| 功能 | 前端 | 后台模块 |
| --- | --- | --- |
| 评审试验、方法评测 | `features/review-experiments` | task-execution、run-observability |
| 图设计 | `features/development-automation/graph-development` | development-automation |
| 观测 | `components/observability`（旧址） | run-observability |
| 任务的改动与导读 | `components/changes`（旧址） | workspace-insight |
| 评审、反问 | `components/review`、`components/clarify`（旧址） | collaboration |

### 1.3 今天的 12 处不符与改法

| # | 文件与行 | 引用了谁 | 改法 |
| --- | --- | --- | --- |
| 1 | `FE/lib/workflow-transition.ts:28` | `components/canvas/clarifyDragHelper.ts` | 四个纯函数文件搬到 `FE/lib/canvas/`，文件名不变。它们只引 shared 与 `ulid` |
| 2 | 同上 `:29` | `components/canvas/crossClarifyDragHelper.ts` | 同上 |
| 3 | 同上 `:30` | `components/canvas/connectionSync.ts` | 同上 |
| 4 | 同上 `:31` | `components/canvas/syncInputDefs.ts` | 同上 |
| 5 | `FE/lib/workflow-connection-plan.ts:34` | `clarifyDragHelper.ts` | 同上 |
| 6 | 同上 `:41` | `crossClarifyDragHelper.ts` | 同上 |
| 7 | `FE/lib/workflow-validation-target.ts:7` | `connectionSync.ts` | 同上 |
| 8 | `FE/lib/worktree-download.ts:9` | `components/WorktreeFilesPanel.tsx` 的 `downloadBaseName`、`worktreeFilePath` | 两个函数（面板 `:69`、`:56`）移进 `worktree-download.ts`，面板反过来引它 |
| 9 | `FE/lib/clarify/useClarifyFollowup.ts:8` | `hooks/useExecutionAvailability.tsx` | 它本身是 hook，搬到 `FE/hooks/useClarifyFollowup.ts` |
| 10 | `FE/lib/mcp-probe-query.ts:12` | 同上 | 里面是三个 hook 与它们的查询键，搬到 `FE/hooks/useMcpProbes.ts` |
| 11 | `FE/components/prose/CodeBlock.tsx:22` | `components/review/MermaidBlock.tsx` | 搬到 `FE/components/prose/`，它不引前端的任何文件 |
| 12 | 同上 `:23` | `components/review/PlantUmlBlock.tsx` | 同上，它只引 `api/client` 与 `i18n` |

试过：把 §1.4 的六条规则在当前代码上跑，恰好报这 12 处；照表改完之后前端 `src` 类型检查通过，报 0 处（后一半试的是除 `frontend-no-new-top-folder` 以外的五条，那一条在今天的代码上就是 0 处，搬家也不新开一级目录）。

要改 `import` 的生产文件另有这些：`components/canvas/WorkflowCanvas.tsx`、`components/canvas/nodes/ReviewNode.tsx`、`components/canvas/inspector/InputEdit.tsx`、`routes/workflows.edit.tsx`、`features/development-automation/graph-development/GraphModelView.tsx`、`routes/settings.tsx`（`:2724`，动态引入）、`components/mcps/McpInventoryPanel.tsx`、`routes/mcps.tsx`、`routes/mcps.detail.tsx`、`routes/clarify.detail.tsx`。
只在注释里写了全路径、会失效的：`FE/components/canvas/nodes/OutputNode.tsx:5`、`FT/connection-sync.test.ts:2`、`FT/sync-input-defs.test.ts:6`、`e2e/rfc319-mcp-management.spec.ts:71`。

RFC-740 的连线一项改了 `workflow-connection-plan.ts` 与 `workflow-transition.ts`，已入库（2026-12-25，`56b7d7de8`）。本 RFC 排在它之后，动手前重跑一次规则取数。起草时看过它入库之前的版本，没有新增反向引用；入库的版本在那次取数里再核。

### 1.4 规则（`.dependency-cruiser.cjs`）

目录名写成完整的字面量，不用变量拼，过期检查才认得出（§1.5）。

```js
{
  name: 'frontend-routes-are-the-top',
  comment: 'Nothing takes a route file but router.tsx and other routes. Move what is shared to the feature or to components/.',
  from: { path: '^packages/frontend/src/', pathNot: '^packages/frontend/src/(routes/|router[.]tsx$)' },
  to: { path: '^packages/frontend/src/routes/', dependencyTypesNot: ['type-only'] },
},
{
  name: 'frontend-base-takes-no-ui',
  comment: 'lib, api, stores, i18n, data and types stand below the screens and the hooks. Move the shared part down, or the file up.',
  from: { path: '^packages/frontend/src/(lib|api|stores|i18n|data|types)/' },
  to: { path: '^packages/frontend/src/(components|features|routes|hooks)/', dependencyTypesNot: ['type-only'] },
},
{
  name: 'frontend-hooks-take-no-ui',
  comment: 'A shared hook takes no component, feature or route. A hook of one feature lives in that feature.',
  from: { path: '^packages/frontend/src/hooks/' },
  to: { path: '^packages/frontend/src/(components|features|routes)/', dependencyTypesNot: ['type-only'] },
},
{
  name: 'frontend-shared-piece-takes-no-feature',
  comment: 'A shared component takes nothing of one feature. Put a component only one feature uses into features/<feature>/.',
  from: {
    path: '^packages/frontend/src/components/([^/]+$|(gallery|icons|operations|prose|shell|split|tour)/)',
    pathNot: '^packages/frontend/src/components/(AgentForm|AgentImportDialog|InputsEditor|NodeDetailDrawer|Onboarding|OutputsEditor|RuntimeList|RuntimeParameterPicker)[.]tsx$',
  },
  to: {
    path: '^packages/frontend/src/(features/|components/([^/]+/|(AgentForm|AgentImportDialog|InputsEditor|NodeDetailDrawer|Onboarding|OutputsEditor|RuntimeList|RuntimeParameterPicker)[.]tsx$))',
    pathNot: '^packages/frontend/src/components/(gallery|icons|operations|prose|shell|split|tour)/',
    dependencyTypesNot: ['type-only'],
  },
},
{
  name: 'frontend-new-feature-goes-under-features',
  comment: 'components/ gets no new folder: a new feature goes to features/<what the user sees>/. The list only shrinks (RFC-743).',
  from: { path: '^packages/frontend/src/' },
  to: {
    path: '^packages/frontend/src/components/[^/]+/',
    pathNot: '^packages/frontend/src/components/(account|agent|agent-ports|agents|auth|canvas|changes|clarify|code|digital-employees|events|execution-contracts|fusion|gallery|home|icons|intent|inventory|launch|mcps|memory|node-session|observability|operations|prose|repos|review|runtime-parameters|settings|shell|skill|skills|split|structure|task-creation|tasks|tour|users|webhooks|workflow-editor|workgroup)/',
  },
},
{
  name: 'frontend-no-new-top-folder',
  comment: 'src/ gets no new folder: a new feature goes to features/<what the user sees>/ (RFC-743).',
  from: { path: '^packages/frontend/src/' },
  to: {
    path: '^packages/frontend/src/[^/]+/',
    pathNot: '^packages/frontend/src/(api|components|data|features|hooks|i18n|lib|routes|stores|types)/',
  },
},
```

- 六条都是 `severity: 'error'`。前四条不算只取类型的引用，与已有规则一致（今天这样的反向引用有 14 处，多数是取 `StatusChip` 的类型）；后两条连类型也算，因为问的是“这个目录该不该有”。
- 旧功能目录与 `features/` 同级，它们之间互引不管。所以 `components/observability` 与 `components/review` 引 `features/review-experiments` 的 4 处是合规的。
- 名单里的 8 个业务组件是归类，不是豁免：别的公共件引它们照样报错。

**报错说明**：`scripts/depcheck.ts` 的 `formatVerdict` 在每条被违反的规则后面打印一次它的 `comment`。说明从 dependency-cruiser 的 JSON 里取：`summary.ruleSetUsed.forbidden[].comment`（试过，JSON 里有 `ruleSetUsed`；单条违规里没有 `comment`）。`CruiseResult` 的类型加这一可选项，取不到就只打印规则名。已有的五条带 `comment` 的规则同样受益。

### 1.5 过期的名字怎样发现

`BT/depcheck-gate.test.ts:574` 的“every folder a rule names exists”逐个检查规则写的目录在不在，但它只认 `path: '^…'`（`:581`），不看 `pathNot`。本 RFC 的名单多数在 `pathNot` 里，所以把这条用例的匹配式扩成 `path` 与 `pathNot` 都认。扩完要对已有规则复查一遍有没有本来就过期的（今天没有一条规则用 `pathNot`，所以不会有）。

同一文件按表逐条判断规则的用例（`:471-552`）只取 `path`。新的六条另立一张表，判断时把 `pathNot` 算进去，每条一对会被抓的、一对相邻而合规的（§8.1）。

## 2. 合同

### 2.1 今天的几样东西

| 东西 | 在哪里 | 有什么 |
| --- | --- | --- |
| 普通路由 | `BE/platform/http/routeRegistry.ts:138`（`RouteMeta`）、`:335`（`registerRoute`） | 方法、路径、权限点、令牌、说明；没有输入输出的位置 |
| 描述符路由 | `BE/platform/http/operationRoute.ts` 的 `registerOperationRoute` | 描述符有输入输出编解码；线上的应答由 `encode` 决定，可以与描述符的输出不同 |
| 登记 | `BT/contracts/registry.ts:72`（`EndpointSpec`）、`:92`（`ENDPOINTS`，546 条） | 方法、路径，可选的 `public`（不查凭据）、`hosted`（只在托管部署挂）与应答用例 `happy`。与真实挂载的核对在 `BT/architecture/rfc317-route-contract-oracle.test.ts`，两个方向都查 |
| 前端请求 | `FE/api/client.ts:204`（`apiRequest`）、`:487`（`api`） | 路径是普通字符串；应答直接当成调用处标的类型 |

### 2.2 放哪里、写什么

- 类型与两个小函数：`SH/api/endpoint.ts`。合同：`SH/api/<后台模块>.ts`，驼峰，例如 `workspaceInsight.ts`。一个端点一个导出，名字以 `Endpoint` 结尾。按模块取名，因为一条路由归哪个模块是确定的；按前端功能取名时，两个功能共用的端点没有归处。
- 从子路径引入（`@agent-workflow/shared/api/workspaceInsight`），不经 `SH/index.ts`。`packages/shared/package.json` 的 `exports` 今天只有 `.` 与 `./schemas/*`，加一行 `"./api/*": "./src/api/*.ts"`。
- **同批改 `.dependency-cruiser.cjs`**：`enhancedResolveOptions` 加 `exportsFields: ['exports']`。试过：不加时依赖检查把这些 import 当成“第一方解析不了”而失败；加上之后通过，外部包未解析的从 16 条降到 1 条，没有新的违规。
- 试过：前端 `vite build` 与后端 `bun build` 都能打包。

一份合同五项，全部必填，没有就写 `null`：

| 项 | 内容 |
| --- | --- |
| `method` | `GET`、`POST`、`PUT`、`PATCH`、`DELETE` |
| `path` | 以 `/api/` 开头的字面量；参数写 `:name`，占满一段 |
| `query` | zod 对象，输入的每一项是字符串或可省；要数字就写 `z.string().regex(/^\d+$/).transform(Number)`；只写 `z.string().transform(Number)` 不行，`abc` 会变成 `NaN` 而不报错（试过） |
| `body` | zod schema；`GET` 只能是 `null`；不能整个可省 |
| `response` | 成功时的 JSON，zod schema；没有内容写 `null`，状态码 204。“可能没有”用 `.nullable()`，不用 `.optional()` |

权限点、令牌、执行分组、说明、错误码、成功状态码、幂等都不进合同，留在后端。多写一项编译不过。这一条是防止它慢慢长成第二种描述符。

### 2.3 `SH/api/endpoint.ts`

```ts
import type { z } from 'zod'

export type EndpointMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** Query values travel as text: a schema that reads anything else does not fit. */
type QuerySchema = z.ZodType<unknown, Readonly<Record<string, string | undefined>>>

/** One endpoint the page calls, written once. `null` says there is none; leaving a member out does not compile. */
export interface EndpointContract {
  readonly method: EndpointMethod
  readonly path: `/api/${string}`
  readonly query: QuerySchema | null
  readonly body: z.ZodType | null
  readonly response: z.ZodType | null
}

/** The names behind `:` in a path template. */
export type PathParamName<P extends string> = P extends `${string}/:${infer Rest}`
  ? Rest extends `${infer Name}/${infer Tail}` ? Name | PathParamName<`/${Tail}`> : Rest
  : never

/** Every `:` opens a segment and is followed by a name. */
type WholeParams<P extends string> = P extends `${infer Head}:${infer Tail}`
  ? Head extends `${string}/`
    ? Tail extends '' | `/${string}` ? false : WholeParams<Tail>
    : false
  : true

/** A path written as a literal, with whole-segment parameters only. */
type PlainPath<P extends string> = string extends P
  ? never
  : P extends `${string}${'*' | '?' | '#' | '{' | '}' | ' ' | '//'}${string}` | `${string}/`
    ? never
    : WholeParams<P> extends true ? P : never

type Sent<S> = S extends z.ZodType ? z.input<S> : null
type Read<S> = S extends z.ZodType ? z.output<S> : null
/** Says nothing (`unknown`, `any`), or may be left out (`undefined` is not JSON). */
type Loose<T> = undefined extends T ? true : false

/** What `EndpointContract` cannot say by itself; a violation makes the member's type `never`. */
type Checked<C extends EndpointContract> = {
  readonly path: PlainPath<C['path']>
  readonly body: C['method'] extends 'GET' ? null : Loose<Sent<C['body']>> extends true ? never : C['body']
  readonly response: Loose<Read<C['response']>> extends true ? never : C['response']
} & { readonly [K in Exclude<keyof C, keyof EndpointContract>]: never }

export function defineEndpoint<const C extends EndpointContract>(contract: C & Checked<C>): C {
  return contract
}

export type EndpointParams<C extends EndpointContract> = { readonly [K in PathParamName<C['path']>]: string }
export type EndpointQuery<C extends EndpointContract> = Sent<C['query']>
export type EndpointBody<C extends EndpointContract> = Sent<C['body']>
/** Both ends use the read form: the handler returns it, the page receives it. */
export type EndpointResponse<C extends EndpointContract> = Read<C['response']>
export type EndpointInput<C extends EndpointContract> = {
  readonly query: Read<C['query']>
  readonly body: Read<C['body']>
}

/** The address of one call, each parameter encoded. */
export function endpointPath<C extends EndpointContract>(contract: C, params: EndpointParams<C>): string {
  const values = params as Readonly<Record<string, string>>
  return contract.path.replace(/:([^/]+)/g, (_, name: string) => encodeURIComponent(values[name]!))
}
```

应答 schema 可以带默认值与转换。两端都用 schema 的**输出**类型：后端必须把默认值已经填好的字段交出来，线上就有它，前端读到的类型与实际一致。试过 `AgentSchema`（带默认值）与 `changeNarrativeStatusSchema`（带转换）。
只有一个限制：写了应答用例时，用例会拿 schema 把线上的值再解析一遍，所以应答 schema 解析自己的输出，得到的必须是同一个值（§3.5）。
选项说明 §3.1 写过“应答 schema 不得带默认值、转换”，那是按前端读输入类型想的；两端都读输出类型之后不需要这条限制。

### 2.4 后端：`BE/platform/http/endpointRoute.ts`

```ts
/** Success status of an answer with a body (200 by default); without a body it is 204 and nothing else can be said. */
interface SuccessStatus<C extends EndpointContract> {
  readonly status?: C['response'] extends null ? never : 200 | 201 | 202
}
type EndpointRouteMeta<C extends EndpointContract> =
  Omit<RouteMeta<C['path']>, 'method' | 'path' | 'contract'> & SuccessStatus<C>

/** Ports hand out read-only lists; sending one changes nothing. */
type ReadonlyJson<T> = T extends object ? { readonly [K in keyof T]: ReadonlyJson<T[K]> } : T
/** A `Response` is not an answer: what it carries is checked by nothing. */
type Answer<T> = T extends null ? null : ReadonlyJson<T> & { readonly arrayBuffer?: never }
type Answered<C extends EndpointContract> = Promise<Answer<EndpointResponse<C>>> | Answer<EndpointResponse<C>>
type EndpointHandler<C extends EndpointContract> = (
  context: Context<BlankEnv, C['path']>,
  input: EndpointInput<C>,
) => Answered<C>

/** An operation with a descriptor whose HTTP endpoint the page calls. */
type EndpointOperationBinding<C extends EndpointContract, I, O, X> =
  Omit<OperationHttpBinding<C['path'], I, O, X>, 'method' | 'path' | 'contract' | 'decode' | 'encode' | 'mapError'> &
  SuccessStatus<C> & {
    readonly decode: (context: Context<BlankEnv, C['path']>, input: EndpointInput<C>) => Promise<unknown> | unknown
    readonly encode: (context: Context<BlankEnv, C['path']>, output: O) => Answered<C>
    /** Turns one error into another by throwing it; an error body of its own is no answer of the contract. */
    readonly mapError?: (error: unknown, context: Context<BlankEnv, C['path']>) => never
  }

interface EndpointRegistrar<C extends EndpointContract> {
  (meta: EndpointRouteMeta<C>, handler: EndpointHandler<C>): void
  <I, O, X>(operation: EndpointOperationBinding<C, I, O, X>): void
}

export function registerEndpointRoute<C extends EndpointContract>(app: Hono, contract: C): EndpointRegistrar<C>
```

做的事，按次序：

1. 方法与路径取自合同，调已有的 `registerRoute` 或 `registerOperationRoute`，把合同放进路由的元数据。权限、令牌、执行分组、观察记录与描述符的 `middleware` 都在原来的位置，先于下面几步。
2. 按合同解析查询（`c.req.query()`，同名只取一个）与请求体（已有的 `safeJsonOrThrowInvalid`）。不合格抛 `ValidationError('validation-failed', 'the request does not fit its contract', <zod 的说明>)`，回 422；坏 JSON 抛 `invalid-json`，也是 422。`invalid-request` 是错误类别的名字，不用它。
3. 调处理函数；它拿到的是解析后的值，返回的是数据，不是 `Response`。描述符那种，由 `decode` 把输入交给描述符，`encode` 把描述符的输出变成应答；描述符自己的输入校验照旧，两道都过才执行。
   `encode` 照旧拿得到请求上下文。今天的描述符路由要用它：应答随调用方不同（`BE/modules/resource-catalog/inbound/http/pluginRoutes.ts:95-96`），删除时留下删除前的一行（同文件 `:148-151`，按上下文存，`BE/platform/http/deleteSnapshot.ts:16`）。
4. 应答为 `null` 回 204，否则 `c.json(应答, 状态码)`。

**描述符那种的次序与 `mapError`**：`registerOperationRoute` 先建操作的上下文，再 `decode`，出错交给 `mapError`（`BE/platform/http/operationRoute.ts:89-104`）。合同的解析在 `decode` 里，所以排在建上下文之后。
`registerEndpointRoute` 包一层 `mapError`：第 2 步抛出的错误按对象认，原样抛出，不交给它；其他错误照旧交给它。它的返回类型是 `never`，只能换一个错误抛出。不这样做的话，`restoreRoutes.ts:106` 那种写法会把合同的 422 改成 400，还能绕过合同自己拼应答。

**成功状态码每个端点只有一个**。今天按结果选的有 7 处：`BE/modules/collaboration/inbound/http/clarifyRoutes.ts:149`；`BE/modules/intent/inbound/http/intentSessionRoutes.ts:420`、`:457`、`:596`、`:649`、`:711`；`BE/modules/development-automation/inbound/http/developmentMissionRoutes.ts:33`。
没有让处理函数自己选：前端的请求函数只交出应答，不交出成功的状态码（`FE/api/client.ts:249`），页面要区分两种结果本来就得看应答里的字段。这是对新端点的收缩，proposal §4 第 17 条请用户确认。

为什么分两次调用：写成一次 `registerEndpointRoute(app, contract, meta, handler)` 时，处理函数返回 `{ state: 'done' }` 这类字面量会先被放宽成 `string`，正确的代码编译不过；试过几种一次调用的写法，结果相同。分两次，合同的类型先定下来。描述符的绑定也试过做成 `registerOperationRoute` 的重载，同样编译不过，所以由 `registerEndpointRoute` 一处收。

**`routeRegistry.ts` 与 `operationRoute.ts` 的改动**：

- `RouteMeta` 加可选的 `contract?: EndpointContract`；`OperationHttpBinding` 加同名可选项，原样交给元数据。守卫靠它知道路由真的绑了合同（§3）。
- `sameMeta`（`:217`）按引用比较它。
- `validate`（`:230`）比照 `operation` 的检查（`:260`）：元数据的方法或路径与合同不同就抛 `RouteMetaError`。
- 只有 `endpointRoute.ts` 写它；别处写了，用例红（§3.2 第 6 条）。

### 2.5 前端：`FE/api/endpoint.ts`

```ts
type Call<C extends EndpointContract> = {
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
} & ([keyof EndpointParams<C>] extends [never] ? unknown : { readonly params: EndpointParams<C> }) &
  (C['query'] extends null ? unknown : { readonly query: EndpointQuery<C> }) &
  (C['body'] extends null ? unknown : { readonly body: EndpointBody<C> })

export function callEndpoint<C extends EndpointContract>(contract: C, call: Call<C>): Promise<EndpointResponse<C>>
```

- 它只调已有的请求函数，令牌、时限、取消与错误解码都不变。应答不解析。
- **经 `api` 对象调，不直接调 `apiRequest`**：`api`（`FE/api/client.ts:487`）加一个成员 `request: apiRequest`，`callEndpoint` 调 `api.request(…)`。前端的用例普遍用 `vi.spyOn(api, 'post')` 一类的办法截住请求；直接调同文件里的函数截不住，用例就会真的发请求。用合同的新代码截 `api.request` 一处即可。
- 转发函数写成 `<C extends EndpointContract>(contract: C, call: Call<C>) => callEndpoint(contract, call)`，试过能编译。`Call` 一并导出。
- 必填的查询参数不要传空字符串：`buildUrl` 会丢掉它（`FE/api/client.ts:141`），后端回 422。

### 2.6 样板：取消变更导读

`POST /api/tasks/:id/change-narrative/cancel`。

选它的理由：

- 2026-12-24 的 `2c4a96ca8` 才加，不在任何发布标签里。规则早立一天，它本来就该写合同。
- 只有一条路由（`BE/modules/workspace-insight/inbound/http/taskWorkspaceInsightRoutes.ts:163-179`）、一个调用处（`FE/components/changes/ChangeNarrativeCard.tsx:191`）、一条登记（`BT/contracts/registry.ts:852`）。没有请求体与应答，换过去线上不变。
- 后端每个导出都要有生产读者（`BT/architecture/rfc735-export-readers.test.ts`），所以 `registerEndpointRoute` 不能空着落地。

比过的其他办法：触发导读、读导读、保存单价三个端点换过去都会改变今天的拒收行为或错误码；等下一个新功能带着机制落地，规则写进 CLAUDE.md 时就没有可用的函数。

```ts
// SH/api/workspaceInsight.ts
/** RFC-731: stop the running narrative; nothing running answers the same. */
export const cancelChangeNarrativeEndpoint = defineEndpoint({
  method: 'POST',
  path: '/api/tasks/:id/change-narrative/cancel',
  query: null,
  body: null,
  response: null,
})
```

后端：`registerRoute(app, { method, path, … }, handler)` 换成 `registerEndpointRoute(app, cancelChangeNarrativeEndpoint)({ … }, handler)`，处理函数最后一句由 `return c.body(null, 204)` 换成 `return null`，三句 `await` 的次序与相邻关系不动（`BT/rfc453-workspace-insight-module.test.ts:350-354` 锁着）。
前端：`api.post(…)` 换成 `callEndpoint(cancelChangeNarrativeEndpoint, { params: { id: taskId } })`。编码与原来相同（都是 `encodeURIComponent`）。

它盖不到请求体与 JSON 应答那一半，由 §8.2 用真实的 Hono 应用加虚构的合同测。

### 2.7 一个完整的例子（不是要做的端点）

```ts
// SH/api/taskCatalog.ts
export const addTaskNoteEndpoint = defineEndpoint({
  method: 'POST',
  path: '/api/tasks/:taskId/notes',
  query: null,
  body: z.object({ text: z.string().min(1), tags: z.array(z.string()).default([]) }),
  response: z.object({ note: TaskNoteSchema }),
})

// 后端，拥有它的模块的 inbound/http/
registerEndpointRoute(app, addTaskNoteEndpoint)(
  { permissions: ['tasks:execute'], tokenAccess: 'allow', summary: 'Add a note to a task', status: 201 },
  async (c, { body }) => ({ note: await notes.add(c.req.param('taskId'), body.text, body.tags) }),
)

// 登记 BT/contracts/registry.ts
{ ...ofContract(addTaskNoteEndpoint) },

// 前端 features/task-notes/
const saved = await callEndpoint(addTaskNoteEndpoint, { params: { taskId }, body: { text } })
```

### 2.8 写错时在哪里报（表里的都试过）

| 哪一端 | 写错什么 | 结果 |
| --- | --- | --- |
| 前端 | 漏路径参数、参数名写错、给了 `undefined` | 编译报错 |
| 前端 | 请求体缺必填字段或类型不对、就地写的请求体多出不认识的字段、漏了请求体、没有请求体的端点传了请求体、就地写的查询参数名错 | 编译报错 |
| 前端 | 读应答里没有的字段；把 `{ items }` 当数组；用路径字符串代替合同 | 编译报错 |
| 前端 | 方法或路径与后端不同 | 写不出来，两端都没有地方另写 |
| 后端 | 应答缺必填字段、类型不对、枚举值不在名单里 | 编译报错 |
| 后端 | 返回 `c.json(…)`；声明了应答却没有返回；声明没有应答却返回了东西 | 编译报错 |
| 后端 | 另写方法或路径；没有应答却写了 `status`；读路径或请求体里没有的字段 | 编译报错 |
| 后端 | 描述符那种：`encode` 缺字段、返回 `Response`、枚举值不对、只给了元数据没有处理函数 | 编译报错 |
| 合同 | `GET` 带请求体；路径不是字面量、带通配符、参数没有占满一段、有双斜杠或末尾斜杠；漏一项或多一项；方法不认识 | 编译报错 |
| 合同 | 最外层是 `z.unknown()`、`z.any()`；请求体或应答整个可省；查询参数不是字符串（写成 `z.any()` 的除外） | 编译报错 |

正确的写法都能编译：字面量、只读数组、联合类型、可空、`Record`、松散对象、字符串与数字、描述符加合同。应答是 `Record` 或松散对象、而返回的值是 `interface` 类型时，要展开一次：`{ ...value }`；TypeScript 不把 `interface` 当成带索引签名的类型，直接返回会报错。只读数组要专门说一句：后台的端口大量返回 `readonly` 数组，原型第一版会把它们判错，`ReadonlyJson` 就是为它加的。

**编译看不见的**：

| 情形 | 怎么办 |
| --- | --- |
| 应答的可选字段名写错（合同 `nextCursor?`，返回 `next_cursor`）。前端永远读到 `undefined` | 看不见，从变量返回和就地写都一样（同步、异步、表达式、代码块四种都试过）。应答用例按 §3.5 核对才能发现，夹具要真的带上这个字段。编译保证的是必填字段、类型与枚举值 |
| 处理函数里用了 `any`、`as`、`JSON.parse` | 看不见，评审要求补应答用例 |
| 应答里嵌着 `z.unknown()` 或 `z.any()` | 不挡，有的端点本来就透出任意 JSON |
| 应答里有 `z.date()` 这类过不了 JSON 的类型 | 守卫查（§3.2 第 5 条） |
| 同上，但藏在 `transform`、`z.custom()`、`z.instanceof()` 里 | 看不见。规则：应答 schema 的转换不得产出 `Date` 等，由评审看 |
| 请求体或查询参数先放进变量，可选的键写错 | 看不见，后端当作没传。就地写的能报 |
| 路径参数重名；不经 `defineEndpoint` 直接写对象 | 守卫查（§3.2 第 4 条） |
| 只写了第一次调用，忘了第二次，路由没挂上 | 已有的“每条登记都挂着”会红（`rfc317-route-contract-oracle.test.ts:92`） |

## 3. 忘了写合同会红

### 3.1 登记多一个必答项（`BT/contracts/registry.ts`）

```ts
export interface EndpointSpec {
  /* …今天的成员不变… */
  /** The shared contract of an endpoint the page calls. */
  contract?: EndpointContract
  /** Why a new endpoint has none. */
  noContract?: { readonly why: 'not-for-frontend' | 'not-json'; readonly note: string }
}

/** Method and path come from the contract. */
const ofContract = (contract: EndpointContract) => ({ method: contract.method, path: contract.path, contract })
```

`not-for-frontend`：探针、外部回调、只给 MCP 或命令行的。近三个月 92 个新端点里已知 3 个：`GET /live`、`GET /ready`、`POST /integrations/crewstation/events`。
`not-json`：下载、上传、原始字节。合同第一版只管 JSON。今天这类调用有 16 处；近三个月新增、能静态找到调用的 60 个端点里一个也没有，另 32 个找不到静态调用，没有逐个看。等第一个真的需要时再给合同加这一种，现在加就是没人用的分支。

**旧端点名单** `BT/contracts/endpointsBeforeContracts.ts`：每行一个 `方法 路径`，排好序，由脚本从当时的登记生成一次（按今天是 546 减样板 1，545 条；落地时重取）。

### 3.2 查什么

前两条加进 `BT/architecture/rfc317-route-contract-oracle.test.ts`，它已经拿着组好的应用与登记。后五条在新文件 `BT/architecture/rfc743-endpoint-contracts.test.ts`，读三个包的源码。

1. **每个新端点都答了**。登记里既没有 `contract` 又没有 `noContract` 的，必须与旧端点名单**逐条相等**；名单的条数必须**等于**写在用例里的数。`note` 不得为空，两项不得同时有；有 `contract` 的登记不得再写 `happy.schema`。
   条数用“等于”，不用“不多于”：名单变短之后，“不多于”会留出空位，再加几条也不红。删掉一个旧端点或补了合同，名单与条数一起改小。
   报错写明三条出路：写合同、写 `not-for-frontend`、写 `not-json`。
2. **登记的合同就是路由的合同**。有 `contract` 的登记，应用里那条路由的 `RouteMeta.contract` 是同一个对象。标了 `hosted` 的端点单机版不挂，跳过。
3. **每份合同恰好一条登记**。`SH/api/` 下除 `endpoint.ts` 外，每个导出都是合同，名字以 `Endpoint` 结尾，被一条登记引用。
4. **合同的形式**。每个导出都写成 `defineEndpoint(…)`（按语法树）；路径每段是小写短横线的字面量或 `:参数名`，参数不重名。
5. **应答过得了 JSON**。用 `z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any', override })` 走一遍，遇到 `date`、`map`、`set`、`bigint`、`symbol`、`function`、`promise`、`file` 就红。试过：认得出嵌在数组里的 `z.date()`，对 `changeNarrativeStatusSchema` 不误报。
6. **只有 `endpointRoute.ts` 写路由的 `contract`**。别处调 `registerRoute`、`registerOperationRoute` 时就地写了这一项就红。绕过去的话，处理函数的类型没有人核对，而第 2 条照样绿。
7. **每份合同前端真的在用**：前端生产源码里至少有一处取值引入它。只看“有没有引入”，不要求它是 `callEndpoint(` 的第一个参数，否则经转发函数调用的会误红。

另外，没有登记的 42 条旧端点名单（`rfc317-route-contract-oracle.test.ts:22`）改名 `ENDPOINTS_WITHOUT_ENTRY`，条数同样锁死。不锁的话，新端点不写登记、往那张名单加一行就绕过了第 1 条。

### 3.3 怎样算“新”

判据是“方法加路径”。在旧路径上加一个新方法、改一个路径，都算新端点。比过另外两种办法：与 git 上某个提交比，CI 的检出不一定带历史；只记条数不记名单，同一次提交里删一条旧的、加一条没有合同的新的，看不出来。

### 3.4 骗得过它的办法

| 办法 | 看得见吗 |
| --- | --- |
| 前端其实要用，却写了 `not-for-frontend` | 看不见，靠评审 |
| 同一端点一处用合同、另一处手写路径 | 看不见，靠评审 |
| 往两份旧名单里加一行 | 名单与条数要同时改大，评审看得见 |
| 改旧端点的应答、不补合同 | 不红。已定：旧端点只建议 |
| 只在托管部署挂的端点，路由没绑合同 | 第 2 条看不见 |

### 3.5 写了应答用例，就按合同核对

用户同意的是“应答用例选填，写了就用合同那份核对”。今天 `BT/api-contract.test.ts:141` 只认 `happy.schema`，没写就不查内容；查的时候只看解析成不成功，而 `z.object` 会悄悄丢掉不认识的键，`next_cursor` 这种错名照样通过（试过）。所以改两处：

- 有 `contract` 的登记，用 `contract.response` 核对，不必也不得另写 `happy.schema`。
- 核对的办法是“解析成功，并且解析结果与线上的 JSON 相等”。写错的可选字段、合同没有的多余字段都会红。处理函数直接返回端口给的宽对象时可能因此红：要么只挑合同里的字段，要么把字段写进合同。

判断抽成 `BT/contracts/` 里的一个小函数，好单独做负对照。没有合同的登记照旧，行为不变。

## 4. CLAUDE.md 的文字

三处，随实现一起提交。`AGENTS.md` 只有 23 行，没有对应的内容，不改。

**第 1 处**，前端一节操作规程第 3 条（`CLAUDE.md:127`）的末尾加：

> `components/` 只放公共组件；只有一个功能用的组件放进该功能的目录。**新功能一律放 `packages/frontend/src/features/<用户看到的功能>/`**，一层，`components/` 不再新增子目录。新功能自带一个文案文件与一个样式文件，公共样式类仍优先（第 5 条照旧），样式文件只写公共类没有的部分。已有的业务子目录与 `components/` 根上点名的几个业务组件（名单在 `.dependency-cruiser.cjs`）是旧址，原地有效、小改就地改；要不要迁进 `features/`，由动到它的那份 RFC 决定。引用方向由 `bun run depcheck` 检查。

**第 2 处**，RFC 流程第 8 条列表的末尾（`CLAUDE.md:56` 之后）加：

> - RFC-294 只管后台。**前端改动对齐 `design/RFC-743-frontend-layout-and-api-contract/`**：代码放哪里、谁能引用谁、新功能的文案与样式怎样带、前后端接口怎样写。

**第 3 处**，前端一节操作规程第 6 条（`CLAUDE.md:136`）之后加第 7 条：

> 7. **前端要用的新端点，先写合同**：方法、路径、输入与应答写成一份，放 `packages/shared/src/api/<后台模块>.ts`；后端用 `registerEndpointRoute` 登记，前端用 `callEndpoint` 调用，两端都不再手写路径。新的方法加路径就算新端点。
>    前端不用的端点，以及下载、上传这类不走 JSON 的端点，在 `packages/backend/tests/contracts/registry.ts` 的登记里写明理由。旧端点不强制，改到它的输入或应答时建议顺手补上。应答只在编译期核对，应答用例选填。

问题 7（文案与样式自带、路由文件只接线）同意的是“写进 RFC，由评审把关”，规则正文在 §1.2。第 1 处仍写了一句文案与样式：同一节第 5 条说“自写 CSS 等于回归”，不写清楚，读的人会以为两条打架。这一句多于同意的写法，列在 proposal §4 第 21 条。

## 5. 同批改的其他文字

| 位置 | 今天写的 | 改法 |
| --- | --- | --- |
| `design/RFC-733-end-state-and-top-level-folders/design.md:50` | “只有一个 HTTP 路由 → 普通路由，什么都不必声明” | 已完工，不改原文，后面加注：“2026-12-25 起由 RFC-743 取代半句：操作目录里仍什么都不必声明；前端要用的新端点，在 shared 写一份合同。” |
| `design/RFC-734-entry-layer-and-task-rules/design.md:56` | 同上 | 同上，加注 |
| RFC-294 `design.md:410` | “只有一个 HTTP 路由的操作什么都不必声明” | 改正文：“只有一个 HTTP 路由的操作，在目录里什么都不必声明；前端要用的新端点另在 shared 写一份合同（RFC-743）” |
| `BE/platform/operations/catalog.ts:12` | “one HTTP route → register the route and declare nothing” | “… and declare nothing here (a new endpoint the page calls has its contract in shared: `registerEndpointRoute`, RFC-743)” |
| `design/design.md:524` | 后端用 `@hono/zod-validator` 校验请求体，前端用同一份 schema 解析应答 | 前一句不是事实：`packages/` 里没有这个库。后一句只有少数几处做到，例如 `FE/components/settings/HostedBackupCard.tsx:55`、`FE/api/worktreeFiles.ts:28`。改成：“`packages/shared/` 放 Zod schema 与派生的 TypeScript 类型，前后端共享。前端要用的新端点，方法、路径、输入与应答写成一份合同，放在 `packages/shared/src/api/`；路由按它解析请求，两端的类型都由它推出；这些端点的应答只在编译期核对，前端不要求在运行时解析；已有的自愿解析照旧（RFC-743）。” |
| `BT/contracts/README.md`“Adding a new route” | 只要求写方法与路径 | 加第 0 步：前端要用的先写合同；不用的或不走 JSON 的写 `noContract`。第 2 步加一句：有合同的不写 `schema`，按合同核对 |
| `BT/contracts/registry.ts` 文件头 | 同上 | 同上，一句 |
| `docs/code-map.md:85`“加或改一个 HTTP 接口” | 没有提合同 | 加：“前端要用的新端点先在 `packages/shared/src/api/` 写合同，用 `platform/http/endpointRoute.ts` 登记” |

不改 `docs/dev-gotchas.md:3014` 那张清单：它所在的一节已标为历史，不再适用。

## 6. 前后对照

| 场景 | 今天 | 改后 |
| --- | --- | --- |
| 用户打开任何页面、调用任何存量端点 | — | 不变 |
| 取消变更导读：成功、没有在跑的、任务不存在、没有权限 | 204、204、404、403 | 不变 |
| 前端请求体的字段名写错 | 运行时 422 或被忽略 | 新端点：必填字段编译报错；可选字段就地写的报，先放进变量的看不见 |
| 后端把应答的必填字段改名，前端没跟 | 页面读到 `undefined` | 新端点：两端编译都报 |
| 路由写好了没挂上 | 已有用例红 | 不变 |

**漏改时会怎样**：

| 忘了什么 | 在哪里红 |
| --- | --- |
| 新功能放进 `components/<新目录>/` 或 `src/<新目录>/` | `bun run depcheck`，CI 的静态检查一格；有说明。目录里的文件没有任何人引用时看不见 |
| 新端点没写登记 | 已有用例：“缺契约的端点与账本逐条相等” |
| 写了登记，没有合同也没有理由 | §3.2 第 1 条 |
| 合同写了，后端仍手写路由 | §3.2 第 2 条 |
| 合同写了，前端仍手写路径 | §3.2 第 7 条（没有任何一处用合同时） |
| 合同写了，没有登记 | §3.2 第 3 条；路由也没登记的话，上面第二行也红 |
| 搬走一个旧目录，规则里的名字没删 | §1.5 的过期检查 |
| 搬走一个文件，用例里按字符串写的旧路径没改 | 读文件的用例红；按路径替换模块的 4 份**不一定红**，见 §7 |

## 7. 失败模式与风险

| 风险 | 处理 |
| --- | --- |
| 搬走两个图块后，`vi.mock('@/components/review/…')` 写的旧路径静默失配，替身不生效 | 逐个改 4 份：`FT/prose-code-plantuml.test.tsx:9`、`prose-code-mermaid.test.tsx:11`、`rfc396-graph-model-view.test.tsx:10`、`prose-code-mermaid-theme.test.tsx:47`。改完全仓再搜一次旧路径，应为 0 |
| 样板的前端用例截的是 `api.post`，换成 `callEndpoint` 后截不住 | `FT/change-narrative-card.test.tsx` 把 `api.request` 的替身转给同一个 `post` 替身，断言才真的不用改（§8.4） |
| 与在途改动撞文件 | 排在 RFC-740 之后；搬家单独一笔提交，后落地的一方改 `import` |
| 两份只许这几个依赖的名单会挡住这些模块的下一个合同端点：`BT/architecture/rfc371-v2-observation-boundaries.test.ts:78`（run-observability 全部文件）、`BT/rfc439-code-capability-inbound-bindings.test.ts:29`（两份路由） | 同批放开 `@/platform/http/endpointRoute` 与 `@agent-workflow/shared/api/` 下的路径 |
| 虚构的端点留在全局登记表里，影响后跑的用例 | 共享进程的用例只能经 `BT/helpers/scopedRouteRegistry.ts`；它的返回值加 `registerEndpointRoute`，禁用名单（`BT/helpers/backendBatchPurityAnalyzer.ts:3323`）加这个名字，返回值上允许的方法（`:1568`、`:1609`）同步 |
| 点名读旧写法的用例，将来把那些旧端点换成合同时会红（例如 `BT/rfc222-delete-confirm.test.ts`、`BT/rfc698-oidc-login-flows-host-instance-boundary.test.ts`） | 今天不受影响；补合同的人一起改 |
| 新端点的 422 在界面上显示什么 | 前端没有 `validation-failed` 的专门文案，按错误码前缀的通用文案或兜底文案显示（`FE/i18n/errors.ts:248-265`），与今天描述符路由的 422 一样。用户会碰到的业务规则写在处理函数里、抛自己的码，不要只写在 schema 里 |
| 升级时新旧版本的前端与后端并存，应答形状不同 | 与今天一样，合同管不到 |
| 合同慢慢长成第二种描述符 | 多写一项编译不过；加一项要改 `EndpointContract`，评审看得见 |
| 合同多了，类型检查变慢 | 没有量过。落地时记一次前后端类型检查的耗时，作以后比较的起点 |

**回退**：两半互不依赖，可以各自撤回。没有数据与接口格式的变化。

## 8. 测试策略

### 8.1 目录规则（`BT/depcheck-gate.test.ts`）

- 六条各一对会被抓的与一对合规的，判断计入 `pathNot`：
  | 规则 | 会被抓 | 合规 |
  | --- | --- | --- |
  | `frontend-routes-are-the-top` | `components/X.tsx` → `routes/a.tsx` | `router.tsx` → `routes/a.tsx` |
  | `frontend-base-takes-no-ui` | `lib/x.ts` → `hooks/useX.ts` | `lib/x.ts` → `api/client.ts` |
  | `frontend-hooks-take-no-ui` | `hooks/useX.ts` → `components/X.tsx` | `hooks/useX.ts` → `lib/x.ts` |
  | `frontend-shared-piece-takes-no-feature` | `components/X.tsx` → `components/AgentForm.tsx`；`components/ScheduleDialog.tsx` → `components/tasks/X.tsx`；`components/prose/X.tsx` → `features/a/B.tsx` | `components/AgentForm.tsx` → `components/agent/X.tsx`；`components/X.tsx` → `components/icons/X.tsx` |
  | `frontend-new-feature-goes-under-features` | 任何文件 → `components/newthing/a.ts` | → `components/observability/a.ts` |
  | `frontend-no-new-top-folder` | 任何文件 → `widgets/a.ts` | → `features/a/b.ts` |
- 过期检查认 `pathNot`：对现状为空；喂一条写着不存在目录的规则能认出来。
- `formatVerdict`：有违规时打印说明一次（两处违反同一条规则只打印一次）；没有说明时与今天相同。
- 前四条带 `dependencyTypesNot: ['type-only']`，后两条不带。

### 8.2 合同与后端（新文件）

- `BT/rfc743-endpoint-contract-types.test.ts`：§2.8 合同与后端各行的反例，每个一条 `// @ts-expect-error` 与原因；正确写法一组（字面量、只读数组、联合、可空、描述符）。`@ts-expect-error` 没有用上时类型检查会报错，所以类型变松了也会红；先例 `BT/intent-teaching-exhaustive.test.ts`。
  反例包在一个从不调用的函数里，只给类型检查看。不放 `packages/shared/tests`：shared 的 `tsconfig.json` 只含 `src/**/*`，写在那里没有人检查。
- `BT/rfc743-endpoint-route.test.ts`：真实的 Hono 应用加虚构的合同，经隔离助手登记。普通路由与描述符路由各测：默认值填上、查询转换、201、应答 `null` 回 204、查询不合格 422、请求体不合格 422 且 `details` 有说明、坏 JSON 422 `invalid-json`、元数据里是同一份合同。
  另测：合同与元数据方法或路径不同时登记抛错；同一合同重复登记不报、另一份合同登记同一路径报错；同名查询参数只取一个；转发函数；§2.2 推荐的数字写法遇到 `abc` 回 422。
  描述符路由另测：`encode` 用到请求上下文；带一个把所有错误都换掉的 `mapError` 时，查询不合格、请求体不合格与坏 JSON 仍是原来的 422，处理中抛的错误才被它换掉；`mapError` 返回 `Response` 编译不过（放在类型反例里）。
- 应答核对（§3.5）：合同 `nextCursor?` 而应答是 `next_cursor`，红；多一个字段，红；正确的应答与带默认值的 schema，过。
- `BT/route-error-code-coverage.test.ts:85` 旁边的语料加 `endpointRoute.ts`。

### 8.3 守卫的负对照

§3.2 七条各至少一个负对照：没有合同也没有理由；理由为空；两项都有；名单多一行；名单加一行而条数没改；登记的合同与路由的不是同一个；没有登记的合同；一份合同两条登记；不经 `defineEndpoint`；参数重名；嵌套的 `z.date()`；别处写 `contract`；没有前端引用、只有类型引用；有合同又写了 `happy.schema`。

### 8.4 前端与样板

- `FT/rfc743-call-endpoint.test.ts`：前端的类型反例；运行时：参数编码、查询、方法、请求体、204 得到 `null`、错误仍是 `ApiError`、取消信号与时限传下去；请求经 `api.request`。
- `FT/change-narrative-card.test.tsx`：`beforeEach` 里加 `api.request` 的替身，转给已有的 `post` 替身：`(path, opts) => post(path, opts.body)`。只另外截一处、再合并记录是不够的：取消的几例还靠 `post` 改变应答、拒绝请求、数次数（`:416`、`:430`、`:440`、`:499`、`:516`、`:526`）。这样“取消只发到取消端点”“编码后的 id”“没有执行权也能取消”“取消被拒”几例断言不变；另加一条，`api.request` 收到的方法是 `POST`。
- `BT/rfc239-route-error-codes.test.ts` 里取消导读的几例不改就该通过；`BT/api-contract.test.ts` 只改核对应答的那一段（§3.5），取消导读的两例（匿名 401、成功 204）结果不变。
- 搬家：27 个前端用例只改路径，不改断言；清单在 [plan](./plan.md) §4.1。

### 8.5 植入故障

完成后在副本里各种一次，确认会红，结果记进本节：12 处反向引用各恢复一处；新目录两种；样板的路由改回手写；登记去掉合同；旧名单加一行；合同应答加 `z.date()`；去掉 `ReadonlyJson`；去掉 `Checked` 的每一项；`callEndpoint` 漏传请求体、漏编码；应答核对退回“只看解析成功”；去掉 `mapError` 外面那一层；4 处按路径替换模块的替身各改坏一次（对应的用例应当红，不红说明替身没有生效）。

**测不了的**：组件是不是公共件、功能名起得对不对、文案与样式有没有自带、“前端不用”是不是真的。靠评审。

### 8.6 不改就会红的守卫与账本

| 守卫或账本 | 改什么 |
| --- | --- |
| `BT/architecture/rfc719-platform-business-vocabulary-boundary.test.ts` | `SCOPE`（`:49`）的 `platform/http` 加 `endpointRoute`；41 改 42（`:29`、`:317`、`:327`）；`BINDINGS`（`:461`）加 `registerEndpointRoute: 'http'`；`BINDING_MECHANISMS`（`:469`）加 `http/endpointRoute` |
| `BT/rfc588-task-routes-split-by-owner-boundary.test.ts:18`、`:35-39` | 取消端点改认 `registerEndpointRoute(app, cancelChangeNarrativeEndpoint)`；任务路由里没有它 |
| 上面 §7 的两份依赖名单、三处隔离助手 | 见 §7 |
| `architecture/guard-manifest.json` | 登记新守卫 `rfc743-endpoint-contracts`，不变量用已有的 `an-operation-is-declared-once-by-its-owner`；写语料下限与负对照 |
| `architecture/guard-manifest.json` 里已有的行 | 改动过的守卫（`rfc317-route-contract-oracle`、`rfc371-v2-observation-boundaries`、`rfc588-task-routes-split-by-owner-boundary`、`rfc629-ci-optimization-invariants`、`rfc719-platform-business-vocabulary-boundary`）按 `BT/architecture/census.ts` 重新核对各列。第一个今天写着没有负对照（`:312-324`），§8.3 给它加了负对照之后多半要改（推断，取决于写法）；`rfc317-guard-negative-fixture` 会逐条比 |
| `scripts/ci/run-backend-frontend-contract-tests.ts` 的名单 | 新守卫读前端源码，要加进去，否则只改前端的提交不跑它（`rfc629-ci-optimization-invariants` 会报漏） |
| `scripts/ci/backend-shared-pool.ts` | `bun run sync:backend-pool` 写出，与新用例文件同一笔提交 |
| `BT/docs-code-map.test.ts` | 不改；它核对 `docs/code-map.md` 新写的路径真实存在 |

## 9. 设计门

2026-12-25，三个独立的只读评审，只审功能，各看一面：事实与行号；行为与用例；可行性与规矩。没有运行仓库的测试；类型反例用 `tsc` 编译，目录规则用 dependency-cruiser 跑过。三位的结论都是“改后通过”。

| 评审 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- |
| 事实与行号 | 0 | 4 | 6 |
| 行为与用例 | 1 | 4 | 4 |
| 可行性与规矩 | 2 | 3 | 4 |
| 合计 | 3 | 11 | 14 |

二十八条里有几条说的是同一件事（`mapError` 三位都提到，样板的前端用例三位都提到，应答用例的 schema 两位提到）。逐条回到源码核过，类型的几条另外重编过一次，没有不成立的，都已折入。

| 最要紧的发现 | 改了什么 |
| --- | --- |
| 可选字段名写错，草案说“就地写的能报、应答用例能发现”，两句都不对：编译通过，`z.object` 又会丢掉不认识的键。请求体放在变量里也一样 | §2.8 改成实话：编译只保证必填字段、类型与枚举值。新增 §3.5，应答用例要求解析结果与线上的 JSON 相等。proposal AC-6、AC-7 收窄，加 AC-15 |
| 描述符那种的 `encode` 拿不到请求上下文，下一个页面与 MCP 共用的新资源写不出来 | §2.4 的签名改成 `encode(context, output)`；§8.2 加一例 |
| 能力影响清单不全，也没有说要用户确认哪几项 | proposal §5 从 7 项补到 12 项，加“对应 §4”一列，写明请用户确认哪几项；§4 从 16 条补到 21 条 |
| 合同的 422 会先进描述符路由的 `mapError`，可能被改写，或被换成自己拼的应答 | §2.4 写明次序；合同的错误不经它，它只能抛出；AC-8 与 §8.2 |
| 草案假定应答用例会用合同的 schema，而今天的用例没写 `happy.schema` 就不核对 | §3.5；`BT/api-contract.test.ts` 从“不改”移到“要改” |
| 推荐的数字查询写法不拒收 `abc`，得到 `NaN` | §2.2 换一种写法；§8.2 加一例 |
| 样板的前端用例还靠 `post` 的替身改变应答与数次数，只多截一处会失败 | §7、§8.4 写明转给同一个替身 |
| CLAUDE.md 没有写文案与样式自带，与同节第 5 条看起来冲突 | §4 第 1 处加一句，列为 proposal §4 第 21 条 |
| “路由文件不自己取数”标成了已告知，而转述给用户的七条里没有单独写出 | 从第 15 条拆出，成为第 20 条，标“否” |
| 588、1 次、7 次里 4 次这些数没有口径 | 新增 §11 |

其余：L5 的判据改引统一校验的那一行；已有守卫的账本要重新核对（§8.6）；外部包未解析 17 改 16（按依赖条数重数）；`design/design.md:524` 的说法与改写后的范围；`STATE.md`、RFC-294 `plan.md` 的出处；§2.1 补 `public` 与 `hosted`；proposal 开头补 42 条例外；`interface` 类型的值要展开；替身是否生效的查法；CLAUDE.md 注明名单在哪里；与选项说明不同的一处写明缘由。

**没有整条不采纳的。** 有选择的四处：

- 成功状态码：评审给了两种改法，让处理函数能选，或列为收缩。取后者，因为前端读不到成功的状态码（§2.4）。
- `mapError`：没有从绑定里去掉，而是限定只能抛出。`pluginRoutes.ts:97` 那种把安装错误换成具名错误的写法仍然有用。
- 数字查询：评审建议 `.pipe(z.number().int())`，改用先限定文字全是数字的写法。前者会把空字符串当成 0（试过）。
- 问题 7 的“路由文件只接线”：选项说明里确有这半句。仍标“否”，多请一次确认，不替用户认定看过。

折入之后的文档没有再送评审。

## 10. 没有核实的

- §3.2 的守卫没有写成代码跑过，只试过其中两步：从 `allRouteMeta()` 取回同一个合同对象，用 `z.toJSONSchema` 认出 `z.date()`。
- 描述符加合同的写法只过了类型检查，没有在应用里跑过；设计门之后改的 `encode`、`mapError` 两处签名同样只过了类型检查（`tsc`）。
- 根上哪些没有点名的组件将来会要引用业务目录，没有逐个判断，只确认今天没有一个违反。
- 近三个月 92 个新端点里有 32 个找不到静态调用，除已知 3 个外没有逐个看。
- 搬家后会红的用例是按路径搜出来的 27 个，没有跑过；拆开拼的路径可能还有漏的。
- RFC-740 入库之后 12 处会不会变。

## 11. 几个数的来历

**口径**。起草时用脚本按语法树数，基准是 `5db8247e9`；脚本没有入库，下面的数落地时不必重取。

- **623 处前端调用，588 处能静态解出路径**：`FE` 里除 `api/client.ts` 以外，对 `api` 各方法与 `apiRequest` 的调用。解出路径指字面量或模板字符串，变量部分当作“任意一段”。588 处逐一与“登记 546 条加没有登记的 42 条”比方法与段，全部配得上。另 35 处的路径来自参数或常量表，没有解。
  端点总数恰好也是 588（546 加 42），与调用数只是巧合。给用户看的选项说明以更早的提交为准，写的是 622 与 587。
- **92 个新增端点**：登记在 `a53425b87`（2026-09-23）是 454 条，今天 546 条，没有删除。其中 60 个能配到至少一处解得出的前端调用，32 个配不到。
- **近三个月坐实 1 次**：在 2026-09-24 起的提交里，按 404、405、422、字段名、应答、契约、前后端、没有挂上等词搜提交说明，再看改动过 `/api/` 的修复提交。提交说明没写原因的会漏，所以是下界。
- **更早的 7 次**：同样的办法往前找到的典型，不是全部。

| 提交 | 日期 | 发生了什么 | 合同能不能挡（推断，没有重演） |
| --- | --- | --- | --- |
| `b15ebc92d` | 2026-12-23 | 技能来历接口有登记、有处理函数，没有挂上，一直 404 | 不能；已有用例看住。这是近三个月的那 1 次 |
| `f9ff00da8` | 2026-08-19 | 前端把 `/api/integrations/development-adapters` 写成 `/api/code/…`，整页 404 | 能 |
| `5e3bbcd35` | 2026-08-19 | 前端的新建请求体与后端校验不合，建不出来 | 能 |
| `c9d01daca` | 2026-08-19 | 把 `{ items }` 当数组，页面崩溃；把对象引用当字符串 | 能 |
| `17fdf68ac` | 2026-05-15 | 登录页调了不存在的 `/api/health`，恒 404 | 能 |
| `c29d063cb` | 2026-06-29 | 前端重组请求体时丢掉三个可选字段 | 不能，丢的是可选字段 |
| `036b03581` | 2026-06-29 | 同一处丢掉另一个可选字段 | 不能，同上 |
| `4963797b3` | 2026-05-17 | 前端认的错误形状与后端回的不同 | 不能，错误形状不在合同里 |
