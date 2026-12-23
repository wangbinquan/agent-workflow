# RFC-732 设计：code-capability 兼容岛并入 development-automation

路径相对 `packages/backend/src/`；CC = `modules/code-capability/`，DA = `modules/development-automation/`。调研全文（只读 subagent，HEAD `8b9c918c7` 的 scratch 副本里整批实做，179 个文件、+827/−815、57 个改名）在本会话的 scratch 里，结论与依据摘入本文。设计门的记录见 §7。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **两个族目录**：CC 的文件按 DA 已有的分层落进 `capability-templates/`（模板：操作、上游合并、示例、阶段合同、ACL 与资源包的行）与 `code-history/`（归档历史：矩阵、工作项、交付、轮次、指标、索引），同 `graph-development/` 的先例。
   57 个文件改名；7 个入口合并或删除：`composition.ts`（没有生产读者）、`application/ports/actor.ts`（与 DA 的逐字节相同）删除，`composition/{mcp,schema,routes}.ts`、`public/types.ts`、`inbound/http/operationRefs.ts` 并入 DA 的同名文件
   （路由并入 `composition.ts`）。DA 的 `public/` 只多两个类型（示例参与方、索引重建的回执）。
2. **持久化 owner 保留两个标签，一个模块可以有多个 owner**：`code-capability`（2 张表）与 `code-capability/history`（12 张表）是写进 schema 契约的文本，不是目录。生产代码只把 owner 当不透明字符串读；把它当目录名的只有一处测试
   （`tests/architecture/rfc395-explicit-schema-contributions.test.ts` 的 `owner.split('/')[0]`），改用已有的 `tableOwnerContext`。两个标签对新表关闭（守卫），新表的 owner 用 `development-automation`。
   不改名的理由（调研实测）：每个 schema 历史版本只许改一张表，改名要 14 个版本，仓库与每个二进制各多约 98 MB、每个已部署的库多约 35 MB，新二进制建的库旧二进制打不开，撤销还要再写 14 个版本；保留则契约摘要逐位相同，
   没有任何版本、种子与映射预言，升级与降级都不受影响。将来若重编基线，可以那时一并改名。
3. **编解码拆开**：`domain/codeHistoryPackage.ts` 的编解码要用 `platform/persistence/schema/canonical`，DA 的 domain 锁不许 domain import platform 的持久化。表清单与记录类型留在 `domain/code-history/`，编码、解码与校验进
   `infrastructure/code-history/codeHistoryPackageCodec.ts`（它本来就是存储代码）。不换成 DA 自己的 `canonicalJson`：两者的字节不同，而这些字节是存储格式与摘要。
4. **登记一条必需边**：并入后实现 resource-catalog 的 `CapabilityTemplatePackageMutationOwner` 的是 DA。DA → RC 本来就在图上（实线），按 RFC-555 等先例再登记为虚线（实现对方要求的端口）：RFC-294 design 的图与 `rfc294Target.ts`，边数 110 → 111，无环。
   装配不变：ACL 身份、资源包 owner 与目录行都由 bootstrap 交给 resource-catalog。
5. **守卫不丢牙齿**：靠目录名找到兼容岛的守卫改为找两个族与族外的单个文件。哪些文件算，只在 `tests/architecture/capabilityFamilies.ts` 定义一处，`rfc308`、`rfc349`、`rfc655` 与新守卫共用，并带下限（一个文件也找不到时要失败）；
   各写各的模式会漏掉单个文件（`migration/probes.ts` import source-control 时没有一处报）。`rfc655`（CC、integration、source-control 互不 import）不改就会“绿着、什么也不查”，因为 DA → source-control 是允许的边，通用的边守卫不再反对。
   族目录在任何一层、任何深度都算，带族名的文件与 `infrastructure/migration/` 也算，族外名字中性的三个文件逐个列出并核对存在。
   设计门植入 48 处违规：并入前抓得到的并入后都抓得到，除了变成同模块 import 的两处，以及 integration 取并入来的公开类型——integration → development-automation 是图上允许的边，DA 的公开合同（含并入的两个类型）它本来就可以用。
   退役写者的棘轮（`rfc310-architecture-lock` 的 T104 / T105）原来按旧目录点名六个文件，改为在本模块里按名字拦；这份锁的 import 读取由正则改为语法树。新守卫：目录不回来、生产 import 不解析到它、不是模块的 owner 只有这两个标签、两个标签恰好是今天的表。
6. **同一模块里的重复与没有读者的导出一并收掉**（对外不可见，§3）。
7. **名字**：“代码能力”（RFC-304 的概念，`CODE_CAPABILITIES`、`CodeCapabilityId`）保留；只是模块名的改掉——`CodeCapabilityDemoSeed*` → `CapabilityTemplateDemoSeed*`、`CodeCapabilityCodeHostPorts` 与 `bootstrap/codeCapabilityCodeHost.ts` →
   `CodeHistoryCodeHostPorts` 与 `bootstrap/codeHistoryCodeHost.ts`。
8. **不动的东西**：操作 id、HTTP 路径、MCP 种类、权限、错误码、CLI、存储格式（`code-history@1`、索引版本 1、探针 id `code-capability:history-index`）、14 张表；调研列出的五件产品事项（proposal §3）。
9. **两个提交、一次验证**：先提交搬迁（git 按改名记录 57 个文件），再提交清理；两个都写完才集中验证，一起推送。

## 1. 盘点（调研，`8b9c918c7`）

- CC：64 个文件、7,281 行；没有整文件不可达的（除 `composition.ts`）。对外入口：`server.ts` 挂两组路由，bootstrap 用装配、ACL 身份、资源包 owner、MCP 种类、schema 贡献、转换探针与示例参与方，`cli/database.ts` 用一个类型。没有别的模块 import 它。
- 模块边只有一条变化：`code-capability → resource-catalog`（类型，一处）变成 `development-automation → resource-catalog`。
- 随之改的守卫、账本与夹具：计数类 8 份（模块数 19 → 18、公开面 18 → 17、MCP 装配 9 → 8、actor 端口 17 → 16、边 110 → 111 等）、点名兼容岛的规则约 25 份、`commons-manifest.json`、`rfc672-mcp-surface.json`、`rfc359-p0-mutations-core.ts`、共享池清单。
  其中五份从不提到兼容岛，靠搜名字找不到，所以改完要跑整个 `tests/architecture`。

## 2. 布局

| 层                    | `capability-templates/`                                                                                   | `code-history/`                                                                                                                   | 其他                                                                                                                                     |
| --------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| domain                | capabilityRegistry、stageContract、stageGraph、templateBody、templateLayers、templateUpstream             | cellReadiness、codeHistoryPackage（表与记录）、deliveryChain、historyQueryProjection、repairActions、repoProvider、stateViewScale |                                                                                                                                          |
| application           | capabilityTemplateOperations、templateUpstreamStatus、demoSeed                                            | codeMatrixQuery、codeMetricsQuery、readinessFacts、resolveRepoEndpoint                                                            | `adapters/resource-catalog-adapter`（RFC-609 的指定适配器）                                                                              |
| application/ports     | 模板存储、上游存储、示例写入                                                                              | 矩阵、指标、交付、轮次、工作项、历史读者与索引、代码平台事实、查询合同                                                            | `actor` 用 DA 的                                                                                                                         |
| infrastructure        | 目录行（资源包一半）、存储、上游存储、示例、资源包提交与 owner                                            | 矩阵读取、索引的清单 / 建 / 读、包的编解码                                                                                        | `configAclIdentity`（第五种类型）、`migration/probes`、`persistence/{capabilityTemplateSchema,codeHistorySchema,codeHistoryQuerySchema}` |
| inbound / composition | `http/capabilityTemplateRoutes`、`composition/capabilityTemplateOperations`、`capabilityTemplateDemoSeed` | `http/codeRoutes`、`composition/codeHistoryQueries`                                                                               | 并入 `composition.ts`、`composition/{mcp,schema}`、`http/operationRefs`、`public/types`；`composition/conversion` 新增                   |

schema 文件名必须以 `Schema.ts` 结尾（持久化面守卫的模式），两个贡献在 `bootstrap/persistenceSchema.ts` 的次序不变（次序进契约摘要）。
两处守卫只认名叫 `schema` 的文件（`rfc395-session-table-imports`、`tableOwnership.ts`），放宽到 `*Schema`，各带负对照；Windows 平台工作流按路径触发的两处清单同样补上 `*Schema.ts`：不放宽，绕过 `tablesOf(db)` 直接 import 表对象就没有守卫拦——SQLite 用例全过，PostgreSQL 上每次写都失败。

## 3. 清理（对外不可见）

- **ACL 身份**：`capabilityTemplateCatalogRows.ts` 的 ACL 一半与 `configAclIdentity.ts` 逐语句相同 → 后者加 `capability_template` 一项，前者只留资源包的行；bootstrap 从一处装配五种类型。
- **快照与摘要**：模板操作与上游状态各有一份 `mergeableSnapshot` 与模板摘要（两者随副本落库，在 REST 与迁移报告里可见，两份会漂移；上游是否变了由版本号判断）→ 一份，两处共用。
- **能力名单**：迁移分析器里的副本因为架构锁不许 import → 用 `CODE_CAPABILITIES`。副本的另一个理由（名单是封闭的历史集合）由已有用例承担：`rfc304-stage-contract`「the five capabilities are the closed set」按次序钉住五个名字（把前两个对调，实测会失败）。
- **上游的报告与合并归模板**：`composeCodeHistoryQueries` 里混着唯一会写的一项（`templateUpstream`），而代码历史的路由从不读它 → 由模板的装配给出（`composeTemplateUpstreamOperations`），模板路由直接收它，历史查询只剩读。
- **矩阵格的就绪判断归 `code-history`**：`deriveReadiness` 与它的类型住在模板的 `templateLayers.ts`，读者全在另一族，而且并入后同一模块有两个 `ReadinessInput`（另一个是交付任务的）→ 移到 `domain/code-history/cellReadiness.ts`，改名 `CellReadinessInput`。
- **一行的选择器**（`return history.metrics` 等四个）内联；没有读者的再导出删去（14 张表的再导出、装配里的三处、示例回执类型）。
- **没有生产读者的导出**（设计门逐个核对，后端源码与用例、前端、shared、e2e、脚本都搜过）：
  - 删除：`describeDelivery`、`describeQueue`、`needsAttention`、`stepIndex`、`QueueDetail`、`DELIVERY_STEPS`（类型保留）；`VIRTUALISE_THRESHOLD`、`describeHidden`、`shouldVirtualise`、`stageMayHaveAttempts`；`FRAMEWORK_ONLY_FIELDS`、`BindingWriteRejection`、
    `rejectFrameworkOnlyFields`；`packagedUpstreamState`。只测它们的 10 个用例一并删除。`ATTEMPT_PAGE` 删除，`ATTEMPTS_PER_ROUND`、`WindowRequest`、`WindowResult` 与四个 `*_CONTRACT` 不再导出。
  - 迁到用例旁：合同自检（`registeredCapabilities`、`validateStageContract`、`checkBuiltinContracts`、`checkStageGraphSoundness` → `tests/helpers/stageContractChecks.ts`）与索引的对拍预言（`createCodeHistoryPackageReader` → `tests/helpers/codeHistoryPackageReader.ts`），
    它们仍证明四份冻结合同成立、索引与归档一致。
  - 留下：索引读者的 `rows` 与 `find`。它们没有生产读者，但那是 RFC-602 定的诊断面，去留要连同它们读的两张表一起定（那是契约改动），不在本 RFC。
- **文档与账本**：删去 `docs/env-flags.md` 描述已删文件的 `AW_CWI_*` 一节；`commons-debt.json` 的 `DE-12` 已不成立（保留该行并写 `resolvedIn`，RFC-317 的清单要求 P3 行逐条对应；基线不变），`ACL-05` 换锚点；`guard-manifest.json` 加新守卫并把行数重算；提到兼容岛的十来处注释改写。
- **关波**：架构报告里还记在 W4-E8 名下的 168 条改记 W9-D（合并掉的文件少 4 条），同此前关闭的波。

## 4. 测试策略

- **守卫**：§0 第 5 条，带负对照；植入违规的前后对照（48 处）由设计门在整批实现上做过。
- **行为**：执行到这些代码的约 40 个用例文件两个引擎各跑一遍，只改 import 路径与清理迁走的符号；断言不变。
- **标识不变**：并入前后全部字符串字面量的差集（调研的工具）只许多出编解码的类型名与改名带来的文件路径。
- **契约不变**：`schema-history.ts --check`（每次推送都跑，比对历史头），不另加用例。
- **清理的回归**：五种 ACL 类型的读写（两个引擎）；用一个固定模板钉住摘要常量与快照的字段次序（少一个字段或换个次序，原来没有用例会失败）；迁移分析器对五个能力名的分类。
- **升级与降级**：SQLite 守护进程旧 → 新 → 旧，同一组请求的回答相同（调研做过，实现上重做）；PostgreSQL 靠契约摘要相同。

## 5. RFC-294 演进

W4-E8 收口：物理模块 19 → 18，全部是目标上下文；兼容岛在 RFC-294 design §2 / §8、proposal、plan §4.2 的说法改为已并入。W9-D 收口少一项前置。

## 6. 偏离与余项

- **偏离**：两个持久化标签与模块名不同（第 2 条），由守卫钉死，重编基线时可改。
- **余项**：五件产品事项（等用户）；`repoProvider` 与 integration 的 `repositoryProviderMatch` 回答同一问题而结论会不同（配置了两个代码平台时，兼容岛认不出普通的 SSH 地址）——收成一份会改变矩阵的回答，随产品决定再做。

## 7. 设计门（2026-12-22，只读 subagent，只审功能）

结论：通过，没有阻断项；四条应修与各条小项都已折入上文。门在 scratch 副本里按两个提交整批实现：

- **行为**：真实守护进程在两个引擎上各回答 381 个请求，并入前、提交一、提交二三版没有差别；旧 → 新 → 旧各走一遍，只差生成的 id 与没有 `ORDER BY` 的列表次序；三版各转换一次旧库，结果相同；契约摘要 255 张表逐位相同；提交二的生产二进制回答相同。
- **用例**：提交二两个引擎 339 个文件 5,570 过、0 败；迁移层 295 个文件里 7 条 PostgreSQL 用例在忙的机器上超时，四个文件单独重跑 64 / 64；守卫 472 个文件 4,293 过、0 败。
- **应修**：S1 两处守卫认不出改了名的 schema 文件（§2）；S2 兼容岛的文件集只能有一处定义（§0 第 5 条）；S3 `DE-12` 不能删行（§3）；S4 摘要与快照要有用例钉住（§3、§4）。
- **没有守卫拦、并入前也没有的**：历史表在建索引之外被写、应用层 import 数据库客户端，不在本 RFC 扩大。

## 8. 实现门（2026-12-23，只读 subagent，只审功能）

结论：通过，没有阻断项；两条应修与五条小项都已折入。

- **行为、数据与 schema**：并入前后没有差别。两个引擎各回答同样的 381 个请求（只差 `/api/docs/api` 里守护进程自己的端口），之后的表相同；生产二进制（SQLite）与旧 → 新 → 旧互相打开也相同；旧安装各自转换一次，表与回答相同；契约摘要、255 张表与次序逐位相同。
- **用例**：36,318 → 36,316——删 10 条（只测已删代码）、加 8 条，其余保留或改名；植入重写部分的 17 处故障都被抓到。
- **应修（两个守卫比并入前窄）**：退役写者的棘轮还按旧目录点名六个文件，在新目录里回来没人拦；族的定义只列了四种层，`composition/code-history/`、`inbound/http/code-history/` 与 `infrastructure/migration/` 里的新文件三个守卫都看不见，清空单个文件的名单也没有用例失败。修法见 §0 第 5 条，都带负对照。
- **小项**：`tableOwnership.ts` 放宽的模式补负对照；Windows 工作流的触发路径；integration 取公开类型的例外写明；登记表里 `rfc310-architecture-lock` 的机制改为 `ast`；两处过期的数字与行号。

## 9. 集中验证与 CI（2026-12-23）

- **静态**：`tsgo`（全部包）、eslint、prettier、`lint:promises`、depcheck、共享池、`schema-history.ts --check`、文档门都过。
- **SQLite 核心层**（CI 同形的四分片）：26,755 过；唯一没过的是本机一直撞 15 秒时限的一条（`rfc632`，CI 上通过）。与同批发布的两处修复合并之后，全部守卫再跑一遍：1,669 + 1,996 过、0 败。
- **PostgreSQL**：314 个文件 2,916 过；4 条在负载高时撞各自的时限，单独重跑过了 3 条，剩下的 `lifecycle-property` 在没有本 RFC 的树上同样超时（两棵树同时跑，三条都撞 15 秒），同晚的全量夜跑里 5.9 秒通过。
- **主 CI**：run 51285020055（`480c359b7`，完整档，含本 RFC 三个提交）：有机器可跑的 26 个作业全过、3 个按档跳过；macOS Playwright e2e 两次都没分到 runner（08:19:04→08:34:06、08:35:24→08:50:25，0 步、空 runner 名，GitHub 的 arm64 容量注记），`CI required` 只因它红，与提交无关，以后继提交的同名作业作后继证据。同一次推送的 windows-platform 51285019825、维护 soak 51285019840 全绿。
