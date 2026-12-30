# RFC-743 设计

**路径约定**：`FE` = `packages/frontend/src`，`FT` = `packages/frontend/tests`，`BE` = `packages/backend/src`，`BT` = `packages/backend/tests`，`SH` = `packages/shared/src`；其余从仓库根写起。行号以提交 `5db8247e9` 为准。落地前在 `bb2579329` 上重新取过数（plan T2），与起草时不同的地方已改在各节里，注明“落地时”。

**证据**：没有标的都是读源码得到的。“试过”指起草时在仓库外的副本里编译或跑过工具（类型检查用 `tsc` 与 `tsgo` 各一遍，结论逐行相同；目录规则用 dependency-cruiser）。“推断”指没有试过。起草与设计门时仓库的测试一条没有跑；落地之后跑了什么、没有跑什么，见 §8.7。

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
- 合同里请求体与 JSON 应答两项，本 RFC 没有生产使用者（样板两样都没有），第一个使用者是下一个新端点。这段时间由用例证明它们能用。（后来：第一个是 RFC-746 的 `POST /api/plugins/:id/reinstall`，在 `SH/api/resourceCatalog.ts`。）（2026-12-30 补：查询参数一项也还没有生产使用者，样板同样没有。）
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
| 一个新功能的组件、hook、请求、纯函数、样式（文案见下） | `features/<用户看到的功能>/`，一层。名字用短横线，取界面上的叫法，不取后台模块名 |
| 不止一个功能用、本身不含业务的组件 | `components/` 根，或七个公共子目录：`gallery`、`icons`、`operations`、`prose`、`shell`、`split`、`tour` |
| 路由声明、取参数、把功能拼成页面 | `routes/`。新的路由文件不自己取数 |
| 公用的 hook、纯函数、请求、状态 | `hooks/`、`lib/`、`api/`、`stores/` |

- **旧功能**：34 个旧目录与 8 个根上的业务组件（`AgentForm`、`AgentImportDialog`、`InputsEditor`、`NodeDetailDrawer`、`Onboarding`、`OutputsEditor`、`RuntimeList`、`RuntimeParameterPicker`）原地有效，小改就地改。某份 RFC 决定把一个旧功能迁进 `features/` 时，整个目录一起搬，同批把它从规则的名单里去掉。
- `features/development-automation/graph-development/` 是两层，保持原样，不为统一层数而搬。
- **文案**：新功能自己一个文案文件 `FE/i18n/<功能>.ts`，两个大文案文件各加一行接上；已有先例 `FE/i18n/mindmap.ts`、`observation.ts`。不放进功能目录：两个大文案文件引它时，`frontend-base-takes-no-ui` 会报（集中验证时照文档走一遍发现）。**样式**：功能目录里一个 `.css`，由功能的入口组件引入；先例 `FE/features/review-experiments/ReviewExperiments.css`。公共样式类照旧优先用。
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

要改 `import` 的生产文件另有这些：`components/canvas/WorkflowCanvas.tsx`、`components/canvas/nodes/ReviewNode.tsx`、`components/canvas/inspector/InputEdit.tsx`、`routes/workflows.edit.tsx`、`components/workflow-editor/ConnectionDialog.tsx`（RFC-740 加的，落地时取数发现）、`features/development-automation/graph-development/GraphModelView.tsx`、`routes/settings.tsx`（`:2724`，动态引入）、`components/mcps/McpInventoryPanel.tsx`、`routes/mcps.tsx`、`routes/mcps.detail.tsx`、`routes/clarify.detail.tsx`。
只在注释里写了全路径、会失效的：`FE/components/canvas/nodes/OutputNode.tsx:5`、`FT/connection-sync.test.ts:2`、`FT/sync-input-defs.test.ts:6`、`e2e/rfc319-mcp-management.spec.ts:71`。

RFC-740 的连线一项改了 `workflow-connection-plan.ts` 与 `workflow-transition.ts`，已入库（2026-12-25，`56b7d7de8`）。本 RFC 排在它之后，动手前重跑一次规则取数。起草时看过它入库之前的版本，没有新增反向引用。落地时在 `bb2579329` 上重跑：仍是这 12 处，只多出上面 `ConnectionDialog.tsx` 一处要改的 `import`（功能目录引功能目录，不违规）。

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

**报错说明**：`scripts/depcheck.ts` 的 `formatVerdict` 在每条被违反的规则后面打印一次它的 `comment`：违规的次序不变，说明跟在该规则的最后一处违反后面。说明从 dependency-cruiser 的 JSON 里取：`summary.ruleSetUsed.forbidden[].comment`（试过，JSON 里有 `ruleSetUsed`；单条违规里没有 `comment`）。`CruiseResult` 的类型加这一可选项，取不到就只打印规则名。已有的五条带 `comment` 的规则同样受益。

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
- **同批改 `.dependency-cruiser.cjs`**：`enhancedResolveOptions` 加 `exportsFields: ['exports']`。试过：不加时依赖检查把这些 import 当成“第一方解析不了”而失败；加上之后通过，外部包未解析的变少（起草时 16 条降到 1 条；落地时 23 条降到 8 条），没有新的违规。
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

/** What one writes of an endpoint. `null` says there is none; leaving a member out does not compile. */
interface EndpointParts {
  readonly method: EndpointMethod
  readonly path: `/api/${string}`
  readonly query: QuerySchema | null
  readonly body: z.ZodType | null
  readonly response: z.ZodType | null
}

/**
 * The mark `defineEndpoint` puts on what it returns: what it was given. It is there for the compiler only, which prints this
 * name when a contract was written in any other way.
 */
declare const writtenWithDefineEndpointInSharedApi: unique symbol
interface Defined<P extends EndpointParts> { readonly [writtenWithDefineEndpointInSharedApi]: P }

/** One endpoint the page calls, written once, with `defineEndpoint`. */
export interface EndpointContract extends EndpointParts, Defined<EndpointParts> {}

/** What `defineEndpoint` was given for this contract. */
type Given<C extends EndpointContract> = C[typeof writtenWithDefineEndpointInSharedApi]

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

/**
 * A path written as a literal, with whole-segment parameters only. (A computed one, `string` or `/api/${string}`, makes
 * `Record<P, 1>` an index signature, which asks for no property.)
 */
type PlainPath<P extends string> = Record<never, never> extends Record<P, 1>
  ? never
  : P extends `${string}${'*' | '?' | '#' | '{' | '}' | ' ' | '//'}${string}` | `${string}/`
    ? never
    : WholeParams<P> extends true ? P : never

type Sent<S> = S extends z.ZodType ? z.input<S> : null
type Read<S> = S extends z.ZodType ? z.output<S> : null
/** Says nothing (`unknown`, `any`), or may be left out (`undefined` is not JSON). */
type Loose<T> = undefined extends T ? true : false

/** What `EndpointParts` cannot say by itself; a violation makes the member's type `never`. */
type Checked<P extends EndpointParts> = {
  readonly path: PlainPath<P['path']>
  readonly body: P['method'] extends 'GET' ? null : Loose<Sent<P['body']>> extends true ? never : P['body']
  readonly response: Loose<Read<P['response']>> extends true ? never : P['response']
} & { readonly [K in Exclude<keyof P, keyof EndpointParts>]: never }

/**
 * Parts that are no `EndpointParts` (a member left out, a method that does not exist) are read as the wide type. They get no
 * second opinion then, so that the message names that mistake and nothing else.
 */
export function defineEndpoint<const P extends EndpointParts>(
  parts: P & (EndpointParts extends P ? unknown : Checked<P>),
): P & Defined<P> {
  return parts as P as P & Defined<P>
}

/** Asked for where a contract is not to be used: a member nobody can give. The compiler prints its name and the type's. */
interface WideContract {
  readonly 'one contract, not the type EndpointContract (a function takes <C extends EndpointContract>)': never
}
interface ChangedCopy { readonly 'the contract as defineEndpoint returned it': never }

/**
 * Asked for by a call and by a route: the contract of one endpoint, still what `defineEndpoint` was given. Compared both ways,
 * since an answer with one more field in it fits the one without. A function may hand any contract on; then this is decided
 * where it is called.
 */
export type AsDefined<C extends EndpointContract> = EndpointContract extends C
  ? WideContract
  : [C, Given<C>] extends [Given<C>, Pick<C, keyof EndpointParts>] ? unknown : ChangedCopy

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

`PlainPath` 的第一个条件起草时写作 `string extends P`，只认得出整个是 `string` 的路径；拼了一半的 `` `/api/${string}` `` 能编译过，与 §2.8 不符，落地时改成上面的写法。

`defineEndpoint` 的参数起草时写作 `C & Checked<C>`。漏一项时编译器退回到宽类型，于是报错落在 `path` 与 `body` 上（“`string` 不能赋给 `never`”），不提漏的是哪一项。实现门之后改成上面的写法，`tsc` 与 `tsgo` 都报“Property 'response' is missing”。
代价是：把一个只声明了五项宽类型的值交给 `defineEndpoint` 不报错。这由两处补上：它交出来的合同也是宽的，既调不了 `callEndpoint`，也登记不了路由（`AsDefined`）；守卫要求 `defineEndpoint` 的参数就地写成对象（§3.2 第 4 条）。

**合同从哪里来，由类型带着。** `defineEndpoint` 给它交出来的合同做一个记号，记下交给它的是什么。记号只有编译器看得见，运行时没有。

- `EndpointContract` 要求有这个记号。就地写的对象没有，当不了合同；从已有的合同展开、改一项再交给 `defineEndpoint` 也不行，要另写一份。
- 一次调用、一次登记都要求 `AsDefined`：合同仍与记号里的一样。展开改过路径、方法或应答的副本不一样；两个方向都比，因为多一个字段的应答单看一个方向是相容的。只写着 `EndpointContract` 的宽类型什么也没说，同样不行。
- 报错印出记号与那两个成员的名字，所以名字写成该怎么做。
- 收任意合同的函数能写（§2.5）：合同在函数里是类型参数，上面这一问定不下来，留到调用它的地方才答。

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
  AsDefined<C> & Omit<RouteMeta<C['path']>, 'method' | 'path' | 'contract'> & SuccessStatus<C>

/**
 * Ports hand out read-only lists; sending one changes nothing. A list is a branch of its own: mapped like an object, a JSON
 * value type (`z.json()`), which holds lists of itself, never comes to an end. A tuple keeps its places.
 */
type ReadonlyJson<T> = T extends readonly (infer E)[]
  ? E[] extends T ? readonly ReadonlyJson<E>[] : { readonly [K in keyof T]: ReadonlyJson<T[K]> }
  : T extends object ? { readonly [K in keyof T]: ReadonlyJson<T[K]> } : T
/** A `Response` is not an answer: what it carries is checked by nothing. */
type Answer<T> = T extends null ? null : ReadonlyJson<T> & { readonly arrayBuffer?: never }
type Answered<C extends EndpointContract> = Promise<Answer<EndpointResponse<C>>> | Answer<EndpointResponse<C>>
type EndpointHandler<C extends EndpointContract> = (
  context: Context<BlankEnv, C['path']>,
  input: EndpointInput<C>,
) => Answered<C>

/** An operation with a descriptor whose HTTP endpoint the page calls. */
type EndpointOperationBinding<C extends EndpointContract, I, O, X> = AsDefined<C> &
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
2. 按合同解析查询（`c.req.query()`，同名只取一个）与请求体（已有的 `safeJsonOrThrowInvalid`）。不合格抛 `ValidationError('validation-failed', 'the request does not fit its contract', { issues: <zod 的说明> })`，回 422（`details` 的形状与今天多数路由相同）；坏 JSON 抛 `invalid-json`，也是 422。用异步的解析（`safeParseAsync`），所以 schema 里可以有异步的检查。检查自己出错（抛错，或 Promise 被拒绝）时回 500 `internal-error`，不当作通过，处理函数不跑。`invalid-request` 是错误类别的名字，不用它。
3. 调处理函数；它拿到的是解析后的值，返回的是数据，不是 `Response`。描述符那种，由 `decode` 把输入交给描述符，`encode` 把描述符的输出变成应答；描述符自己的输入校验照旧，两道都过才执行。
   `encode` 照旧拿得到请求上下文。今天的描述符路由要用它：应答随调用方不同（`BE/modules/resource-catalog/inbound/http/pluginRoutes.ts:95-96`），删除时留下删除前的一行（同文件 `:148-151`，按上下文存，`BE/platform/http/deleteSnapshot.ts:16`）。
4. 合同声明没有应答（`response: null`）回 204，否则 `c.json(应答, 状态码)`。看的是合同，不是这一次的值：`.nullable()` 的应答这一次是 `null` 时，回的是声明的状态码与 JSON 的 `null`。这样每个端点才只有一个成功状态码。

**描述符那种的次序与 `mapError`**：`registerOperationRoute` 先建操作的上下文，再 `decode`，出错交给 `mapError`（`BE/platform/http/operationRoute.ts:89-104`）。合同的解析在 `decode` 里，所以排在建上下文之后。
`registerEndpointRoute` 包一层 `mapError`：第 2 步抛出的错误按对象认，原样抛出，不交给它；其他错误照旧交给它，`encode` 当场抛出的也算；`encode` 返回的 Promise 被拒绝时不经它，与今天的描述符路由相同。它的返回类型是 `never`，只能换一个错误抛出。不这样做的话，`restoreRoutes.ts:106` 那种写法会把合同的 422 改成 400，还能绕过合同自己拼应答。

**成功状态码每个端点只有一个**。今天按结果选的有 7 处：`BE/modules/collaboration/inbound/http/clarifyRoutes.ts:149`；`BE/modules/intent/inbound/http/intentSessionRoutes.ts:420`、`:457`、`:596`、`:649`、`:711`；`BE/modules/development-automation/inbound/http/developmentMissionRoutes.ts:33`。
没有让处理函数自己选：前端的请求函数只交出应答，不交出成功的状态码（`FE/api/client.ts:249`），页面要区分两种结果本来就得看应答里的字段。这是对新端点的收缩，proposal §4 第 17 条请用户确认。

为什么分两次调用：写成一次 `registerEndpointRoute(app, contract, meta, handler)` 时，处理函数返回 `{ state: 'done' }` 这类字面量会先被放宽成 `string`，正确的代码编译不过；试过几种一次调用的写法，结果相同。分两次，合同的类型先定下来。描述符的绑定也试过做成 `registerOperationRoute` 的重载，同样编译不过，所以由 `registerEndpointRoute` 一处收。

**收任意合同的后台函数**：把合同转交给 `registerEndpointRoute`、元数据由调用它的地方给的，能写（`BT/rfc743-endpoint-route.test.ts` 有一例登记并真的请求）。自己写元数据的编译不过：合同在函数里是类型参数，`AsDefined` 那一问定不下来，写在函数里的元数据就对不上。

**`routeRegistry.ts` 与 `operationRoute.ts` 的改动**：

- `RouteMeta` 加可选的 `contract?: EndpointContract`；`OperationHttpBinding` 加同名可选项，原样交给元数据。守卫靠它知道路由真的绑了合同（§3）。
- `sameMeta`（`:217`）按引用比较它。
- `validate`（`:230`）比照 `operation` 的检查（`:260`）：元数据的方法或路径与合同不同就抛 `RouteMetaError`。
- 只有 `endpointRoute.ts` 写它；别处写了，用例红（§3.2 第 6 条）。

### 2.5 前端：`FE/api/endpoint.ts`

```ts
type Call<C extends EndpointContract> = AsDefined<C> & {
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
} & ([keyof EndpointParams<C>] extends [never] ? unknown : { readonly params: EndpointParams<C> }) &
  (C['query'] extends null ? unknown : { readonly query: EndpointQuery<C> }) &
  (C['body'] extends null ? unknown : { readonly body: EndpointBody<C> })

export function callEndpoint<C extends EndpointContract>(contract: C, call: Call<C>): Promise<EndpointResponse<C>>
```

- 它只调已有的请求函数，令牌、时限、取消与错误解码都不变。应答不解析。
- **经 `api` 对象调，不直接调 `apiRequest`**：`api`（`FE/api/client.ts:487`）加一个成员 `request: apiRequest`，`callEndpoint` 调 `api.request(…)`。前端的用例普遍用 `vi.spyOn(api, 'post')` 一类的办法截住请求；直接调同文件里的函数截不住，用例就会真的发请求。用合同的新代码截 `api.request` 一处即可。
- `Call` 的第一项是 `AsDefined<C>`（§2.3）：合同是宽类型或改过的副本时，这次调用写不出来。放在最前面：合同不对时报错只说合同，改对之后才说漏了哪一项。
- 转发函数写成 `<C extends EndpointContract>(contract: C, call: Call<C>) => callEndpoint(contract, call)`，`Call` 一并导出。经两道函数，或包成 `{ mutationFn: (call: Call<C>) => callEndpoint(contract, call) }` 交给 `useMutation`，也一样能写。它们收任意合同；交给它们的不是原样的合同时，报在调用它们的地方。经 hook 的分两种：就地写的一份报在调用 hook 的地方，改过的副本与宽类型报在随后 `.mutate({…})` 的地方。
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
| 前端、后端 | 不用写好的那一份：就地写一份合同；`{ ...合同, path }` 展开改路径，或改方法、应答 | 编译报错：前一种报缺少 `writtenWithDefineEndpointInSharedApi`，后一种报缺少 `the contract as defineEndpoint returned it`。两端拿到的因此是同一份，方法与路径不会不同；绕得过的几种写法见 §3.4 |
| 前端、后端 | 经一个参数类型是 `EndpointContract` 的函数转一道，参数、请求体与应答都没有人核对 | 编译报错：宽类型的合同调不了、也登记不了，报缺少 `one contract, not the type EndpointContract …`（前端报在调用那个函数的地方） |
| 前端、后端 | 上面这几种合同，经泛型的转发函数（前端另有经两道、经 hook）交进来 | 编译报错，报在调用那个函数的地方；经 hook 的，改过的副本与宽类型报在随后 `.mutate({…})` 的地方 |
| 后端 | 应答缺必填字段、类型不对、枚举值不在名单里 | 编译报错 |
| 后端 | 返回 `c.json(…)`；声明了应答却没有返回；声明没有应答却返回了东西 | 编译报错 |
| 后端 | 另写方法或路径；没有应答却写了 `status`；读路径或请求体里没有的字段 | 编译报错 |
| 后端 | 描述符那种：`encode` 缺字段、返回 `Response`、枚举值不对、只给了元数据没有处理函数 | 编译报错 |
| 合同 | `GET` 带请求体；路径不是字面量、带通配符、带 `#` 或空格、参数没有占满一段、有双斜杠或末尾斜杠；漏一项或多一项；方法不认识 | 编译报错；漏一项时报的是漏了哪一项 |
| 合同 | 最外层是 `z.unknown()`、`z.any()`；请求体或应答整个可省；查询参数不是字符串（写成 `z.any()` 的除外） | 编译报错 |

正确的写法都能编译：字面量、只读数组、元组、任意 JSON 值（`z.json()`、手写的递归类型）、联合类型、可空、`Record`、松散对象、字符串与数字、描述符加合同。应答是 `Record` 或松散对象、而返回的值是 `interface` 类型时，要展开一次：`{ ...value }`；TypeScript 不把 `interface` 当成带索引签名的类型，直接返回会报错。只读数组要专门说一句：后台的端口大量返回 `readonly` 数组，原型第一版会把它们判错，`ReadonlyJson` 就是为它加的。它起草时把数组也当对象逐项展开，遇到“自己装着自己的数组”的 JSON 值类型就停不下来，正确的处理函数报 TS2589；实现门发现，改成数组单独一支。

**编译看不见的**：

| 情形 | 怎么办 |
| --- | --- |
| 应答的可选字段名写错（合同 `nextCursor?`，返回 `next_cursor`）。前端永远读到 `undefined` | 看不见，从变量返回和就地写都一样（同步、异步、表达式、代码块四种都试过）。应答用例按 §3.5 核对才能发现，夹具要真的带上这个字段。编译保证的是必填字段、类型与枚举值 |
| 处理函数里用了 `any`、`as`、`JSON.parse` | 看不见，评审要求补应答用例 |
| 应答里嵌着 `z.unknown()` 或 `z.any()` | 不挡，有的端点本来就透出任意 JSON |
| 查询、请求体或应答里有 `z.date()` 这类过不了 JSON 的类型 | 守卫查（§3.2 第 5 条） |
| 同上，但藏在 `transform`、`z.custom()`、`z.instanceof()` 里 | 看不见。规则：应答 schema 的转换不得产出 `Date` 等，由评审看 |
| 请求体或查询参数先放进变量，可选的键写错 | 看不见，后端当作没传。就地写的能报 |
| 路径参数重名；`SH/api/` 里的合同不经 `defineEndpoint` 直接写对象（用到它的调用与路由编译不过） | 守卫查（§3.2 第 4 条） |
| 在 `SH/api/` 以外用 `defineEndpoint` 另写一份合同 | 守卫查（§3.2 第 8 条） |
| `method` 的类型是 `'GET' \| 'POST'` 这样的联合，又带请求体 | 看不见。没有人这样写合同，不为它加条件 |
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

前两条加进 `BT/architecture/rfc317-route-contract-oracle.test.ts`，它已经拿着组好的应用与登记。后六条在新文件 `BT/architecture/rfc743-endpoint-contracts.test.ts`，读三个包的源码。

1. **每个新端点都答了**。登记里既没有 `contract` 又没有 `noContract` 的，必须与旧端点名单**逐条相等**；名单的条数必须**等于**写在用例里的数。`note` 不得为空，两项不得同时有；有 `contract` 的登记不得再写 `happy.schema`。
   条数用“等于”，不用“不多于”：名单变短之后，“不多于”会留出空位，再加几条也不红。删掉一个旧端点或补了合同，名单与条数一起改小。
   报错写明三条出路：写合同、写 `not-for-frontend`、写 `not-json`。
2. **登记的合同就是路由的合同**。有 `contract` 的登记，应用里那条路由的 `RouteMeta.contract` 是同一个对象。标了 `hosted` 的端点单机版不挂，跳过。
3. **每份合同恰好一条登记**。`SH/api/` 下除 `endpoint.ts` 外，每个导出都是合同，名字以 `Endpoint` 结尾，被一条登记引用；反过来，登记引用的合同都是从这里导出的。
4. **合同的形式**。每个导出都写成 `defineEndpoint({…})`，参数就地写成对象（按语法树）；路径每段是小写短横线的字面量或 `:参数名`，参数不重名。
5. **查询、请求体与应答都过得了 JSON**。用 `z.toJSONSchema(schema, { io, unrepresentable: 'any', override })` 走一遍，应答看交出来的（`output`），查询与请求体看收进去的（`input`），遇到 `date`、`map`、`set`、`bigint`（含字面量）、`nan`、`symbol`、`function`、`promise`、`file` 就红。请求体里的 `z.coerce.date()` 不算，它收的是文字。试过：认得出嵌在数组里的 `z.date()`，对 `changeNarrativeStatusSchema` 不误报。`map`、`set` 里面装的不再往下看，它们自己已经被拒收。
6. **只有 `endpointRoute.ts` 写路由的 `contract`**。别处调 `registerRoute`、`registerOperationRoute` 时就地写了这一项就红。绕过去的话，处理函数的类型没有人核对，而第 2 条照样绿。
7. **每份合同前端真的在用**：前端生产源码里至少有一处取值引入它。只看“有没有引入”。只认按名字引入的；`import * as` 不算，报错会说该怎么写。
8. **合同只写在 `SH/api/`**。三个包的生产源码里，只有那个目录的文件写 `defineEndpoint` 这个名字：引入、改名引入、转出、经命名空间调用都算，注释与字符串里提到不算。调用处与登记处拿到的是不是原样的合同由编译器查（§2.3）；除 §3.4 写明的几种绕法外，能另写一份的办法只剩在别处自己调 `defineEndpoint`。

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
| 把别的对象断言成某一份合同：经 `unknown` 或 `any`，或经一个收 `unknown`、返回合同类型的小函数 | 编译与第 8 条看不见。后端由第 2 条看见：它认的是同一个对象，路由拿的不是登记引用的那一份就红。前端靠评审 |
| `Object.assign({ ...合同 }, { path: … })` 改路径或方法；展开的副本里改过的一项类型是 `any` | 同上。用 `Object.assign` 把应答换成类型不同的一份，编译报错；例外是原合同没有应答（`response: null`）、调用时又什么都不用传，这时前端编译得过 |
| 原样展开的副本 `{ ...合同 }`，或在副本里换上类型相同、检查不同的 schema | 编译与第 8 条看不见。前端没有差别，它只用方法与路径；后端同上，第 2 条红 |
| 用字符串取：`shared['defineEndpoint']({…})`，在别处另写一份 | 第 8 条看不见（它只认名字，不认字符串） |

### 3.5 写了应答用例，就按合同核对

用户同意的是“应答用例选填，写了就用合同那份核对”。今天 `BT/api-contract.test.ts:141` 只认 `happy.schema`，没写就不查内容；查的时候只看解析成不成功，而 `z.object` 会悄悄丢掉不认识的键，`next_cursor` 这种错名照样通过（试过）。所以改两处：

- 有 `contract` 的登记，用 `contract.response` 核对，不必也不得另写 `happy.schema`。
- 核对的办法是“解析成功，并且解析结果与线上的 JSON 相等”。写错的可选字段、合同没有的多余字段都会红。声明了应答而正文为空、声明没有应答却有正文，也红。处理函数直接返回端口给的宽对象时可能因此红：要么只挑合同里的字段，要么把字段写进合同。

判断抽成 `BT/contracts/` 里的一个小函数，好单独做负对照。没有合同的登记照旧，行为不变。

## 4. CLAUDE.md 的文字

三处，随实现一起提交。2026-12-28 实现门之后，第 1 处补了文案文件、样式文件、页面文件与用例各放哪里，第 3 处补了给旧端点补合同会改变什么；另改了“Tech stack”一行里的“单一 `styles.css`”，与新功能自带样式文件一致。`AGENTS.md` 只有 28 行，没有对应的内容，不改。

**第 1 处**，前端一节操作规程第 3 条（`CLAUDE.md:127`）的末尾加：

> `components/` 只放公共组件；只有一个功能用的组件放进该功能的目录。**新功能一律放 `packages/frontend/src/features/<用户看到的功能>/`**，一层，`components/` 不再新增子目录。新功能自带一个文案文件（`packages/frontend/src/i18n/<功能>.ts`，再由两个大文案文件引入）与一个样式文件（在功能目录里），公共样式类仍优先（第 5 条照旧），样式文件只写公共类没有的部分。页面文件放 `routes/`，只做路由声明与组合；用例放 `packages/frontend/tests/`。已有的业务子目录与 `components/` 根上点名的几个业务组件（名单在 `.dependency-cruiser.cjs`）是旧址，原地有效、小改就地改；要不要迁进 `features/`，由动到它的那份 RFC 决定。引用方向由 `bun run depcheck` 检查。

**第 2 处**，RFC 流程第 8 条列表的末尾（`CLAUDE.md:56` 之后）加：

> - RFC-294 只管后台。**前端改动对齐 `design/RFC-743-frontend-layout-and-api-contract/`**：代码放哪里、谁能引用谁、新功能的文案与样式怎样带、前后端接口怎样写。

**第 3 处**，前端一节操作规程第 6 条（`CLAUDE.md:136`）之后加第 7 条：

> 7. **前端要用的新端点，先写合同**：方法、路径、输入与应答写成一份，放 `packages/shared/src/api/<后台模块>.ts`；后端用 `registerEndpointRoute` 登记，前端用 `callEndpoint` 调用，两端都不再手写路径。新的方法加路径就算新端点。
>    前端不用的端点，以及下载、上传这类不走 JSON 的端点，在 `packages/backend/tests/contracts/registry.ts` 的登记里写明理由。旧端点不强制，改到它的输入或应答时建议顺手补上。补之前先核对：这会改变线上的端点，请求不合格时它自己的错误码变成 `validation-failed`，按结果选的成功状态码变成固定一个；补了之后把它那一行从 `packages/backend/tests/contracts/endpointsBeforeContracts.ts` 去掉，条数改小。应答只在编译期核对，应答用例选填。

问题 7（文案与样式自带、路由文件只接线）同意的是“写进 RFC，由评审把关”，规则正文在 §1.2。第 1 处仍写了一句文案与样式：同一节第 5 条说“自写 CSS 等于回归”，不写清楚，读的人会以为两条打架。这一句多于同意的写法，列在 proposal §4 第 21 条。

## 5. 同批改的其他文字

| 位置 | 今天写的 | 改法 |
| --- | --- | --- |
| `design/RFC-733-end-state-and-top-level-folders/design.md:50` | “只有一个 HTTP 路由 → 普通路由，什么都不必声明” | 已完工，不改原文，后面加注：“2026-12-25 起由 RFC-743 取代半句：操作目录里仍什么都不必声明；前端要用的新端点，在 shared 写一份合同。” |
| `design/RFC-734-entry-layer-and-task-rules/design.md:56` | 同上 | 同上，加注 |
| RFC-294 `design.md:410` | “只有一个 HTTP 路由的操作什么都不必声明” | 改正文：“只有一个 HTTP 路由的操作，在目录里什么都不必声明；前端要用的新端点另在 shared 写一份合同（RFC-743）”。（2026-12-30 落地时：不改那一句，后面加注，意思相同。） |
| `BE/platform/operations/catalog.ts:12` | “one HTTP route → register the route and declare nothing” | “… and declare nothing here (a new endpoint the page calls has its contract in shared: `registerEndpointRoute`, RFC-743)” |
| `design/design.md:524` | 后端用 `@hono/zod-validator` 校验请求体，前端用同一份 schema 解析应答 | 前一句不是事实：`packages/` 里没有这个库。后一句只有少数几处做到，例如 `FE/components/settings/HostedBackupCard.tsx:55`、`FE/api/worktreeFiles.ts:28`。改成：“`packages/shared/` 放 Zod schema 与派生的 TypeScript 类型，前后端共享。前端要用的新端点，方法、路径、输入与应答写成一份合同，放在 `packages/shared/src/api/`；路由按它解析请求，两端的类型都由它推出；这些端点的应答只在编译期核对，前端不要求在运行时解析；已有的自愿解析照旧（RFC-743）。” |
| `BT/contracts/README.md`“Adding a new route” | 只要求写方法与路径 | 加第 0 步：前端要用的先写合同；不用的或不走 JSON 的写 `noContract`。第 1 步的最小写法与第 2 步的例子带上 `noContract`，否则照抄会红。第 2 步加一句：有合同的不写 `schema`，按合同核对。文件表加两行：旧端点名单、核对应答的小函数。实现门之后又加：开头说应答用例的一句补上有合同的登记怎样核对；第 0 步写明合同要原样用、只写在 `SH/api/`、文件名怎样取，以及给旧端点补合同会改变什么；新的第 3 步，要一个 MCP 工具或账本里的一行。末尾“138 个端点”改成不会过期的说法 |
| `BT/contracts/registry.ts` 文件头 | 同上 | 同上，一句 |
| `docs/code-map.md:85`“加或改一个 HTTP 接口” | 没有提合同 | 加：“前端要用的新端点先在 `packages/shared/src/api/` 写合同，用 `platform/http/endpointRoute.ts` 登记”。实现门之后开头又加一句：本页只管后端，前端的代码放哪里见本文 §1.2 |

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
| 页面或路由就地另写一份合同，或改了路径 | 编译报错（§2.8）；在别处用 `defineEndpoint` 另写的，§3.2 第 8 条 |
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
| 合同多了，类型检查变慢 | 落地时记了一次前后端类型检查的耗时（§8.7），作以后比较的起点 |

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
- `formatVerdict`：有违规时打印说明一次（两处违反同一条规则只打印一次）；没有说明时与今天相同。末尾的处置方式：前端六条规则写明不要写进 `KNOWN_VIOLATIONS`，其他规则照旧，两种都有时两段都有。
- 配置里每条规则都带说明，不能是空的（`no-circular` 原来没有，实现门之后补上）。
- `frontend-shared-piece-takes-no-feature` 的例子里，七个公共子目录各作一次引用方。
- 前四条带 `dependencyTypesNot: ['type-only']`，后两条不带。

### 8.2 合同与后端（新文件）

- `BT/rfc743-endpoint-contract-types.test.ts`：§2.8 合同与后端各行的反例，每个一条 `// @ts-expect-error` 与原因；就地写的合同、改过路径的副本、宽类型，直接登记与经转发函数登记各一条。正确写法一组（字面量、每一层都只读的数组与元组、联合、可空、描述符、转发函数，以及三种 JSON 值类型：`z.json()`、手写的递归类型、仓里已有的 `eventRoutingValueSchema`，放在最外层与嵌在里面各一）。漏一项的反例写成多行，`@ts-expect-error` 只罩住合同整体的那一行，报错落到别的成员上就会红。`@ts-expect-error` 没有用上时类型检查会报错，所以类型变松了也会红；先例 `BT/intent-teaching-exhaustive.test.ts`。
  反例包在一个从不调用的函数里，只给类型检查看。不放 `packages/shared/tests`：shared 的 `tsconfig.json` 只含 `src/**/*`，写在那里没有人检查。
- `BT/rfc743-endpoint-route.test.ts`：真实的 Hono 应用加虚构的合同，经隔离助手登记。普通路由与描述符路由各测：默认值填上、查询转换、201、合同没有应答回 204、查询不合格 422、请求体不合格 422 且 `details` 有说明、坏 JSON 422 `invalid-json`、元数据里是同一份合同。
  另测：可空的应答这一次是 `null` 时，回声明的状态码与 JSON 的 `null`；合同与元数据方法或路径不同时登记抛错；同一合同重复登记不报、另一份合同登记同一路径报错；同名查询参数只取一个；转发函数；§2.2 推荐的数字写法遇到 `abc` 回 422；查询与请求体里的异步检查，以及检查自己出错时回 500；执行分组与观察记录进了元数据。
  描述符路由另测：`encode` 用到请求上下文；带一个把所有错误都换掉的 `mapError` 时，查询不合格、请求体不合格与坏 JSON 仍是原来的 422，处理中抛的错误才被它换掉；异步的 `encode` 也用声明的状态码，它的 Promise 被拒绝时不经 `mapError`；执行分组进了元数据；`mapError` 返回 `Response` 编译不过（放在类型反例里）。
- 应答核对（§3.5）：合同 `nextCursor?` 而应答是 `next_cursor`，红；多一个字段，红；正确的应答与带默认值的 schema，过。
- `BT/route-error-code-coverage.test.ts:85` 旁边的语料加 `endpointRoute.ts`。

### 8.3 守卫的负对照

§3.2 八条各至少一个负对照：没有合同也没有理由；理由为空；两项都有；名单多一行；名单加一行而条数没改；登记的合同与路由的不是同一个；没有登记的合同；一份合同两条登记；不经 `defineEndpoint`、参数是变量；参数重名；嵌套的 `z.date()`、`z.nan()`、大整数字面量，请求体与查询里的 `z.date()`；别处写 `contract`；没有前端引用、只有类型引用；有合同又写了 `happy.schema`；`defineEndpoint` 写在页面、后台模块与 `SH/api/` 以外的共享文件里，改名引入、转出、经命名空间调用。

### 8.4 前端与样板

- `FT/rfc743-call-endpoint.test.ts`：前端的类型反例，其中就地写的合同、改过路径、方法或应答的副本、宽类型，直接调用、经转发函数、经两道、经 hook 都各有一条；运行时：参数编码、查询、方法、请求体、204 得到 `null`、错误仍是 `ApiError`、取消信号与时限传下去；请求经 `api.request`；转发函数与交给 `useMutation` 的 hook 各真的发一次。
- `FT/change-narrative-card.test.tsx`：`beforeEach` 里加 `api.request` 的替身，转给已有的 `post` 替身：`(path, opts) => post(path, opts.body)`。只另外截一处、再合并记录是不够的：取消的几例还靠 `post` 改变应答、拒绝请求、数次数（`:416`、`:430`、`:440`、`:499`、`:516`、`:526`）。这样“取消只发到取消端点”“编码后的 id”“没有执行权也能取消”“取消被拒”几例断言不变；另加一条，`api.request` 收到的方法是 `POST`。
- `BT/rfc239-route-error-codes.test.ts` 里取消导读的几例不改就该通过；`BT/api-contract.test.ts` 只改核对应答的那一段（§3.5），取消导读的两例（匿名 401、成功 204）结果不变。
- 搬家：27 个前端用例只改路径，不改断言；清单在 [plan](./plan.md) §4.1。

### 8.5 植入故障

完成后在副本里各种一次，确认会红，结果记进本节：12 处反向引用各恢复一处；新目录两种；样板的路由改回手写；登记去掉合同；旧名单加一行；合同应答加 `z.date()`；去掉 `ReadonlyJson`；去掉 `Checked` 的每一项；`callEndpoint` 漏传请求体、漏编码；应答核对退回“只看解析成功”；去掉 `mapError` 外面那一层；4 处按路径替换模块的替身各改坏一次（对应的用例应当红，不红说明替身没有生效）。

**结果**（2026-12-27 集中验证，在副本里做，每次只种一处，看完即还原）：上面每一条都有东西红。

| 种下的故障 | 哪里红 |
| --- | --- |
| 12 处反向引用，逐处恢复 | `bun run depcheck`：前 10 处报 `frontend-base-takes-no-ui`，`CodeBlock.tsx` 的两处报 `frontend-shared-piece-takes-no-feature`；都带说明 |
| 被引用的 `components/newthing/`、`src/widgets/` | 同上，`frontend-new-feature-goes-under-features`、`frontend-no-new-top-folder` |
| 样板的路由改回手写 | `rfc317-route-contract-oracle`“登记引用的合同就是路由绑的那一份”；`rfc588-task-routes-split-by-owner-boundary` |
| 登记去掉合同 | `rfc317-route-contract-oracle` 两条；`rfc743-endpoint-contracts` 的 ③ |
| 旧端点名单加一行；没有登记的名单加一行 | `rfc317-route-contract-oracle` 各自的一条 |
| 合同应答加 `z.date()` | `rfc743-endpoint-contracts` 的 ⑤ |
| 去掉 `ReadonlyJson` | 后端类型检查，`rfc743-endpoint-contract-types` 的正确写法报错 |
| 去掉 `Checked` 的每一项（路径、`GET` 不带请求体、请求体、应答、多出的项） | 后端类型检查，同一份用例的 `@ts-expect-error` 没有用上 |
| `callEndpoint` 漏传请求体、漏编码 | `rfc743-call-endpoint`；漏编码时另有 `change-narrative-card` 与 `rfc743-endpoint-route` |
| 应答核对退回“只看解析成功” | `api-contract`“an optional field under another name…” |
| 去掉 `mapError` 外面那一层 | `rfc743-endpoint-route` 描述符一组的五条拒收 |
| 4 处模块替身改回旧路径 | 四份用例各自都红，替身确实生效 |

清单之外另种了二十来处（类型的几个条件、查询、取消信号与时限、元数据的比较、报错说明、名单里的过期名字），只有一处没有东西红：去掉“应答不得是 `Response`”那一项，类型用例照过，因为已有的反例靠别的字段就报错了。补了一例：应答只声明 `ok`，而 `Response` 恰好也有这个字段。补完再种，红。

实现门种得更细，又找出新代码里几处没有东西红的（§9.2），都补了用例。补完之后逐处再种，也都红：

| 种下的故障 | 哪里红 |
| --- | --- |
| `ReadonlyJson` 退回把数组当对象展开；元组被当成普通数组 | 后端类型检查，`rfc743-endpoint-contract-types` 的 JSON 值类型一组与元组的反例 |
| `defineEndpoint` 退回漏一项时报别的成员；去掉宽类型的拒收 | 同上；后一处另有前端的 `rfc743-call-endpoint` |
| 路径放行 `#` 或空格；方法少了 `PATCH`；`callEndpoint` 的查询可以整个不写 | 同上两份类型用例 |
| 执行分组、观察记录没有进元数据；异步 `encode` 丢了状态码；`encode` 的 Promise 被拒绝时进了 `mapError`；改回同步解析 | `rfc743-endpoint-route` 各一条 |
| 合同的请求体加 `z.date()` | `rfc743-endpoint-contracts` 的 ⑤ |
| 报错末尾对前端规则仍提例外名单；`no-circular` 没有说明；七个公共子目录从规则里各去掉一个 | `depcheck-gate` 各一条 |

2026-12-29 又补了一轮用例，同样逐处种过，都红：

| 种下的故障 | 哪里红 |
| --- | --- |
| `EndpointContract` 不再要求记号 | 两份类型用例里就地写合同的反例，直接用的与经函数用的 |
| 不再比对记号；只比一个方向；页面、普通路由、带描述符的操作各自不要求 `AsDefined`；宽类型放行 | 两份类型用例里对应的反例：改过的副本、宽类型 |
| `ReadonlyJson` 只管最外层的数组；元组的位置不再只读 | 后端类型检查，`rfc743-endpoint-contract-types` 的正确写法报错 |
| 守卫 ④ 收下放在变量里的参数；⑤ 不认 `NaN` 或字面量，不看查询或请求体，改看它们转换之后的类型，把 `z.coerce.date()` 在请求体里也拒收或在应答里也放过 | `rfc743-endpoint-contracts` 的负对照 |
| 守卫 ⑧ 少读三个包里的一个；只认调用或只认引入；把整个 shared 放过；把注释与字符串也算进去 | `rfc743-endpoint-contracts` 的 ⑧ 或它的负对照 |
| 页面自己用 `defineEndpoint` 写一份；shared 的 `index.ts` 把它改名转出 | `rfc743-endpoint-contracts` 的 ⑧ |
| 路由拿的是原样的副本、用 `Object.assign` 改了路径的副本，或断言出来的合同（都能编译，§3.4） | `rfc317-route-contract-oracle`“登记引用的合同就是路由绑的那一份” |
| 合同里的检查自己出错时当作通过 | `rfc743-endpoint-route` 查询与请求体各一条 |
| 一条目录规则的说明是空的，或只有空格 | `depcheck-gate`“every rule of the file says what to do…” |
| `callEndpoint` 一律用 `PUT` 发、路径不填、请求体不发 | `rfc743-call-endpoint` 里真的发请求的几条，经转发函数与 hook 的那一条在内 |
| 改由合同这个参数自己来报错：转发函数写不出来了 | 两份类型用例的正确写法报错 |
| 不再比对请求体，或不再比对查询 | `rfc743-call-endpoint` 里请求体、查询各换成另一份的副本 |
| `defineEndpoint` 又收下展开的合同 | `rfc743-endpoint-contract-types` 里展开合同再改路径的反例 |
| 守卫 ⑤ 把应答也按送出去的一方看；守卫 ⑧ 不看函数体里面 | `rfc743-endpoint-contracts` 的负对照 |

**测不了的**：组件是不是公共件、功能名起得对不对、文案与样式有没有自带、“前端不用”是不是真的。靠评审。

### 8.6 不改就会红的守卫与账本

| 守卫或账本 | 改什么 |
| --- | --- |
| `BT/architecture/rfc719-platform-business-vocabulary-boundary.test.ts` | `SCOPE`（`:49`）的 `platform/http` 加 `endpointRoute`；41 改 42（`:29`、`:317`、`:327`）；`BINDINGS`（`:461`）加 `registerEndpointRoute: 'http'`；`BINDING_MECHANISMS`（`:469`）加 `http/endpointRoute` |
| `BT/rfc588-task-routes-split-by-owner-boundary.test.ts:18`、`:35-39` | 取消端点改认 `registerEndpointRoute(app, cancelChangeNarrativeEndpoint)`；任务路由里没有它 |
| 上面 §7 的两份依赖名单、三处隔离助手 | 见 §7 |
| `architecture/guard-manifest.json` | 登记新守卫 `rfc743-endpoint-contracts`，不变量用已有的 `an-operation-is-declared-once-by-its-owner`；写语料下限与负对照 |
| `architecture/guard-manifest.json` 里已有的行 | 改动过的守卫（`rfc317-route-contract-oracle`、`rfc371-v2-observation-boundaries`、`rfc588-task-routes-split-by-owner-boundary`、`rfc629-ci-optimization-invariants`、`rfc719-platform-business-vocabulary-boundary`）按 `BT/architecture/census.ts` 重新核对各列。落地时逐个核过，五行都不用改。第一个写着没有负对照（`negativeFixture: false`，`:312-324`），§8.3 给它加了负对照之后仍是 `false`：`census.ts` 的 `negativeFixtureAssertions` 只认虚构的源码，那几条喂的是对象。`rfc317-guard-negative-fixture` 会逐条比 |
| `scripts/ci/run-backend-frontend-contract-tests.ts` 的名单 | 新守卫读前端源码，要加进去，否则只改前端的提交不跑它（`rfc629-ci-optimization-invariants` 会报漏） |
| `scripts/ci/backend-shared-pool.ts` | `bun run sync:backend-pool` 写出，与新用例文件同一笔提交 |
| `BT/architecture/rfc721-single-error-family-boundary.test.ts` | `WRITTEN_ANSWERS` 加 `platform/http/endpointRoute.ts` 一行：三处 `status` 是声明的成功状态码，按类型只能是 200、201、202，不是错误（集中验证时发现） |
| `BT/fixtures/rfc662-error-code-status-oracle.json` 与 `BT/rfc662-transport-neutral-error-categories-boundary.test.ts` | `validation-failed` 422 的抛出处 4 改 5，注释写明原因；没有新的错误码（集中验证时发现） |
| `BT/docs-code-map.test.ts` | 不改；它核对 `docs/code-map.md` 新写的路径真实存在 |

### 8.7 集中验证跑了什么

2026-12-27，在 `bb2579329` 之上的候选上做，macOS 与 Linux 容器都用过，机器与别的测试共用。每一行写明在哪里跑；下面没有写的就是没有跑。

| 范围 | 在哪里 | 结果 |
| --- | --- | --- |
| 静态 | macOS | 类型检查（`tsgo`）、`lint`、格式检查、`depcheck`（0 处违规、0 条例外）、共享进程名单核对都通过。`tsc` 全仓只有一处报错，在 `BT/rfc398-rfc349-finalize.test.ts`，基底上也有，与本 RFC 无关，`main` 上由 `951ce8751` 修好 |
| 前端全部用例 | macOS，乱序 | 925 个文件，9079 条全过 |
| shared 全部用例 | macOS | 2502 条全过 |
| 后端：改动的与相关的用例，33 个文件 | macOS，SQLite | 1098 条过，1 条红，是新用例自己的错：Hono 在处理过请求之后不收新路由，改成先登记 |
| 后端：全部守卫，262 个文件 | macOS，SQLite | 2751 条过，4 条跳过（要端到端的运行记录才比），9 条红。其中 3 条是两份守卫的期望没有补上合同路由，已补，名单在 §8.6；1 条是本 RFC 给 `rfc629-ci-optimization-invariants` 新加的负对照把两条期望的次序写反了，已改；另 5 条只是超时，当时机器负载 30 到 84，同样五个文件在候选与基底上同时重跑，各 298 条全过。修完之后重跑了改过的文件、两份账本守卫与这五个文件；全部守卫后来在“照文档走一遍”的副本里又跑过一次，2759 条过，4 条跳过，1 条红，红的是虚构的端点没有 MCP 工具 |
| 后端：样板的行为，5 个文件 | macOS，SQLite | 658 条全过 |
| 同上 | PostgreSQL 17 | 测试进程放在 Linux 容器里：658 条全过（2026-12-30 补：其中真正开 PostgreSQL 的是 64 条，其余多数是 `api-contract`，它总是开内存里的 SQLite；下面“合到 `91400f2df` 之后”一轮的 658 条也是这样）。从 macOS 上连过去的那一次有 6 条红：5 条超过 15 秒的时限，第 6 条紧跟在一条超时的后面，打开应用时就失败 |
| 后端：改动的与新的用例，连同必须不改就过的几份，21 个文件 | Linux 容器，SQLite | 6 组里 5 组全过；第 6 组含 `rfc629-ci-optimization-invariants`，有 8 条超时，没有断言失败。这个文件整份在 Linux 上没有得到通过的结果，候选与基底单独同时跑也都到了时限；它在 macOS 上整份通过 |
| 前端构建、单二进制 | macOS | 都打得出来；单二进制用空的主目录启动，`/health` 与首页回 200，样板端点匿名回 401；同一个程序在端到端的夹具里启动，样板端点对不存在的任务回 404，对真的任务回 204 |
| 端到端，plan §5 的六份 | macOS，Chromium | 44 条过 43 条，红的 1 条见下 |
| 界面，候选与基底对照 | macOS，Chromium | 带 Mermaid 与 PlantUML 的评审文档、设置页的 PlantUML 测试、工作区文件下载、MCP 详情页、反问的追问，逐个元素比：只差编号、端口、时间、MCP 配置的哈希，以及随之而来的像素（最多的是 MCP 详情页，有几处右移了 2 像素，2466 个像素不同）。PlantUML 由本地的替身应答，不是真的服务 |
| 植入故障 | macOS | §8.5 |
| 照文档走一遍 | macOS | 虚构一个端点与一个功能，照三份文字做：类型检查、`depcheck`、`lint`、路由与合同的用例都过；漏一步时的报错多数说得清该补什么；合同与登记都有、只缺路由时红两条，一条说去挂上，另一条说成“路由却是手写的（或绑了另一份）”。没有一次做对的有两处：文案文件照 CLAUDE.md 放进功能目录会被 `depcheck` 拒收；新路由还要一个 MCP 工具或账本里的一行（RFC-329 的规矩），三份文字都没有提。实现门之后两处都补进了文字 |

**端到端那一条红**：`e2e/rfc319-task-detail-tabs.spec.ts` 的 TASK-30。它靠一个标记文件判断自己的代理起来了没有，而这份用例共用的另一个守护进程拿的是同一个标记文件，它的后台蒸馏作业也写；更早的测试留下的作业恰好在那时重试，TASK-30 就提前杀掉自己的守护进程，任务停在 `interrupted`。实现门在基底上按同样的时刻也做出了同一条红，与本 RFC 无关，`main` 上由 `078ec341b` 修好。

**类型检查的耗时**（作以后比较的起点；清掉缓存，候选与基底交替各三次，取用户态 CPU 时间的平均）：前端 17.2 秒到 16.3 秒，后端 96.1 秒到 98.6 秒，都在几次之间的起伏以内。

**没有跑的**：后端整档用例，跑的只有上面几行列出的；PostgreSQL 上只跑了样板的行为用例，守卫与其他用例没有跑；端到端没有在 WebKit、Linux、Windows 上跑，也没有跑六份以外的；没有用真的后端分片执行器 `scripts/ci/run-backend-shard.ts`，Linux 容器只照它的目录与环境变量摆。（2026-12-30 补：其中几样由推送的 CI 补上了，见下面“推送之后”。）

**实现门之后的一轮**（2026-12-28）：在 macOS 上跑，后端用 SQLite。后端是改过的用例与读到改动文件的用例、守卫，39 个文件 1377 条；前端 6 个文件 93 条；都全过。类型检查、`lint`、格式检查、`depcheck`、共享进程名单核对都通过，`tsc` 仍只有上面那一处报错。这一轮没有再跑全部用例、PostgreSQL、Linux 容器、构建与端到端。

**合到 `91400f2df` 之后的一轮**（2026-12-28，进 main 之前）：搬过的文件在 main 上都没有别的改动，六条目录规则在新的 main 上仍是 0 处违规、0 条例外。静态检查全过，`tsc` 也没有报错。前端 930 个文件 9233 条、shared 2502 条全过；守卫全集 262 个文件（SQLite）全过，4 条跳过；另 72 个后端文件里 1 条红，是 `rfc632-ci-parallel-and-acceleration` 到了自己的 15 秒上限，在不含本 RFC 的 main 上同时跑也红，`main` 上由 `bd185f6f5` 修好。
样板的行为在 PostgreSQL 17 上 658 条全过。Linux 容器里用 CI 的文件名单执行器 `scripts/ci/run-backend-file-list.ts` 跑 21 个文件，871 条全过，其中有上面说在 Linux 上没有得到通过结果的 `rfc629-ci-optimization-invariants`。重新构建的单二进制能启动；端到端那六份在 Chromium 上 44 条全过。没有跑的与上面相同；植入故障、界面对照与照文档走一遍没有重做。除另写的以外都在 macOS 上跑，后端用 SQLite，Linux 容器里的 21 个文件也是；PostgreSQL 17 那一份的测试进程在 Linux 容器里。

**合到 `d73839e8f` 之后的一轮**（2026-12-29，进 main 之前；macOS，后端用 SQLite）：main 新来的 4 笔提交没有增删文件，也没有加路由，六条目录规则仍是 0 处违规、0 条例外。这一轮把“合同从哪里来”改由类型查（§9.2），另补了几种原来改坏了没有用例变红的写法（§8.5）；三个改过的源文件去掉类型之后，与改前只差一个参数的名字。
类型检查（`tsgo` 与 `tsc`）、`lint`、格式检查、共享进程名单核对都通过。后端跑了改过的用例、读到改动文件的守卫、文档一组与 `rfc632-ci-parallel-and-acceleration`，共 46 个文件 1339 条，前端跑了 2 个文件 56 条，都全过。实现门编译过的 1039 段写法（其中 865 段是把 shared 的 schema 逐个当作应答）在两个编译器上重编，结果只变了 4 段，都是原来编译得过、现在报错：就地写的合同 3 段，声明成 `EndpointContract` 的值交给 `defineEndpoint` 1 段。没有再跑前端与 shared 的全部用例、守卫全集、PostgreSQL、Linux 容器、构建与端到端。

**合到 `951975c8a` 之后的一轮**（2026-12-30，进 main 之前；macOS，后端用 SQLite）：main 新来的 9 笔提交没有改前端与 shared 的源码，也没有加路由。这一轮只补了五处用例（§8.5 那张表的最后三行）、让目录规则的说明写在双引号里也认得，并改准文档里几句话；生产代码没有动。
类型检查（`tsgo` 与 `tsc`）、`lint`、格式检查、`depcheck`、共享进程名单核对都通过；后端跑了上一轮那 46 个文件，1339 条，前端跑了 3 个文件 61 条，都全过。

**推送之后**（2026-12-30 补；时刻按 UTC。`6c9f8961b` 与 `bbf78ae26` 一次推上 main，下面三次运行的提交都是 `bbf78ae26`，含这两笔）：

| 运行 | 结果 |
| --- | --- |
| 主 CI 52667323566（03:00～03:11） | 绿：27 个作业通过，3 个按档跳过。全部 3437 个后端 `*.test.ts` 都跑过，没有失败：核心档 3053 个（四个分片，只开 SQLite），迁移档 384 个（八个分片，带 PostgreSQL 17.12）；`BT/architecture/` 的 153 个都在核心档里。真实 PostgreSQL 的作业把其中 37 个文件又跑了一遍，494 条全过。前端 930 个文件 9235 条，shared 2502 条，都全过。Linux 与 Windows 的构建都通过；端到端在 Linux 上 500 条通过、65 条跳过，在 Windows 上（只跑 `os-core` 一档）83 条通过 |
| `e2e-macos` 52667323481（也只跑 `os-core`） | 分到了机器，84 条通过 |
| `visual-regression-nightly` 52667323518（改了前端源码，推送时也跑） | 59 条通过 |

- 上面“没有跑的”里由这次推送补上的：后端整档用例，用的是真的分片执行器，守卫在内，核心档只开 SQLite；Linux 与 Windows 上的端到端；六份以外的端到端。
- plan §5 的六份端到端一共 44 条，这次推送的 Linux 作业跑了 9 条，另 35 条带 `@nightly`，推送不跑。收口时在 `8dcc4dec6` 上（`bbf78ae26` 之后 main 只改了文档）重新构建程序，六份在 macOS 的 Chromium 上 44 条全过。
- 收口时重跑了验收清单引用的用例，数目在 [plan](./plan.md) §6。在副本里又种了两样，四处模块替身改回旧路径、目录规则的四处违反，都红；另把两份类型用例里的 `@ts-expect-error` 全部去掉，后端 69 处、前端 43 处反例处处报错，别处没有。改动前后装好的路由逐条比过，结果在 plan §6 的 AC-14。
- 收口时在 `8dcc4dec6` 上查出一处没有用例看着：`api-contract` 里按合同核对应答的那一步拿掉，不会有用例变红，那时唯一的生产合同没有应答。种一个带应答的合同进去，写错字段名、多出一个字段都会红。后来第一个带应答的合同是 RFC-746 的重新安装插件，随 `16120ad57` 进了 main。
- 仍没有跑的：核心档（守卫在内）在 PostgreSQL 上的整档；WebKit；带 `@nightly` 的端到端在 CI 上。这几样由夜跑跑。写这一段时（12-30 03:51）还没有一次定时的夜跑含本 RFC：最近的后端全量夜跑 52486445011、端到端全量夜跑 52542617959、WebKit 夜跑 52554998651 都在 `d73839e8f` 上。

## 9. 两道门

### 9.1 设计门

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

### 9.2 实现门

2026-12-28，七个独立的只读评审，只审功能，各看一面。一位的结论是“通过”，六位是“通过，有意见”，没有必须改的。

| 评审 | 应该改 | 小项 | 最要紧的发现 |
| --- | --- | --- | --- |
| 需求逐条对照 | 3 | 2 | 应答里有 JSON 值类型时，正确的处理函数编译不过 |
| 合同的类型 | 4 | 3 | 同上；另外，合同可以不从 `SH/api/` 来而照样编译，漏一项时报错说的是别的成员 |
| 用例能不能发现故障 | 2 | 4 | 种了 204 处故障，164 处有东西红。没有动静的 40 处里，31 处在旧代码里（28 处在本 RFC 只搬动或改了引用的前端文件里，3 处在它改过的两份后端文件里），基底上同样没有动静；9 处在新代码里 |
| 目录规则 | 2 | 3 | 报错末尾仍建议写进例外名单，而前端的六条不收例外 |
| 文档与账本 | 4 | 7 | 文案文件放哪里，三份文字说法不一；给旧端点补合同会改变线上，没有写 |
| 端到端那条红 | 1 | 0 | 是用例自己的旧毛病，基底上也有（§8.7） |
| 在打包产物上走一遍 | 0 | 0 | 样板端点的 31 个请求与各页面，与基底一致 |

折入的：

- `ReadonlyJson` 把数组单独作一支，JSON 值类型编译得过，元组仍逐位核对；`defineEndpoint` 漏一项时报的就是漏掉的那一项（§2.3、§2.4）。
- 合同从哪里来有人查了，宽类型的合同在两端都编译不过（§2.8）。当时加的是一条守卫，按语法要求调用处与登记处直接拿按名字引入的合同，于是收合同的转发函数一律不放行，与 proposal AC-7 相反；2026-12-29 改由类型来查（§2.3），守卫只剩“合同只写在 `SH/api/`”（§3.2 第 8 条）。
- 过不了 JSON 的检查扩到查询与请求体，多认 `NaN` 与大整数字面量；查询与请求体用异步解析。
- 补上新代码里没有动静的那几处的用例；每条新用例都在副本里种下对应的故障，确认会红。
- `depcheck` 的处置方式按规则分开写，`no-circular` 补一句说明。
- 文字：文案、样式、页面与用例各放哪里；给旧端点补合同会改变什么；新路由的 MCP 账本；§8.7 与本节。

没有折入的：旧代码里没有动静的 31 处，早于本 RFC，记进积压（其中描述符路由的执行分组那一处，§8.2 补的用例已经拦得住）；`method` 写成联合类型又带请求体，写进 §2.8 的“编译看不见”。RFC-294 design 里要加注的一句（§5）与积压里的一条旧路径，随落地的记录一起写。（2026-12-30：两处都写了，随 `bbf78ae26`。）

上面这些改动，2026-12-29 进 main 之前又由两位只读评审看过，一位看用例挡不挡得住故障，一位看文字属不属实，没有必须改的。合同改由类型来查是在这之后做的，另由一位只读评审看过，也没有必须改的；它找出五处改坏了没有东西红的，都补了用例（§8.5 那张表的最后几行）。

## 10. 没有核实的

- 根上哪些没有点名的组件将来会要引用业务目录，没有逐个判断，只确认今天没有一个违反。
- 近三个月 92 个新端点里有 32 个找不到静态调用，除已知 3 个外没有逐个看。

起草时列在这里的另外三件，集中验证时都跑过了：§3.2 的守卫已写成代码，连同负对照；描述符加合同的写法在真实的 Hono 应用里跑过；搬家要改的 27 个前端用例随前端全部用例一起通过，代码与用例里没有发现漏掉的旧路径。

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
