# RFC-732 设计：code-capability 兼容岛并入 development-automation

路径相对 `packages/backend/src/`；CC = `modules/code-capability/`，DA = `modules/development-automation/`。调研全文（只读 subagent，HEAD `8b9c918c7` 的 scratch 副本里整批实做，179 个文件、+827/−815、57 个改名）在本会话的 scratch 里，结论与依据摘入本文。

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
5. **守卫不丢牙齿**：靠目录名找到兼容岛的守卫改为找两个族（以及以它们命名的单个文件）；`rfc655`（CC、integration、source-control 互不 import）不改就会“绿着、什么也不查”，因为 DA → source-control 是允许的边，通用的边守卫不再反对。
   调研在两族文件里植入 12 处违规，并入前抓得到的并入后都抓得到。新守卫：目录不回来、生产 import 不解析到它、不是模块的 owner 只有这两个标签、两个标签恰好是今天的表。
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

| 层                    | `capability-templates/`                                                                                   | `code-history/`                                                                                                    | 其他                                                                                                                                     |
| --------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| domain                | capabilityRegistry、stageContract、stageGraph、templateLayers、templateUpstream                           | codeHistoryPackage（表与记录）、deliveryChain、historyQueryProjection、repairActions、repoProvider、stateViewScale |                                                                                                                                          |
| application           | capabilityTemplateOperations、templateUpstreamStatus、demoSeed                                            | codeMatrixQuery、codeMetricsQuery、readinessFacts、resolveRepoEndpoint                                             | `adapters/resource-catalog-adapter`（RFC-609 的指定适配器）                                                                              |
| application/ports     | 模板存储、上游存储、示例写入                                                                              | 矩阵、指标、交付、轮次、工作项、历史读者与索引、代码平台事实、查询合同                                             | `actor` 用 DA 的                                                                                                                         |
| infrastructure        | 目录行（资源包一半）、存储、上游存储、示例、资源包提交与 owner                                            | 矩阵读取、索引的清单 / 建 / 读、包的编解码与读者                                                                   | `configAclIdentity`（第五种类型）、`migration/probes`、`persistence/{capabilityTemplateSchema,codeHistorySchema,codeHistoryQuerySchema}` |
| inbound / composition | `http/capabilityTemplateRoutes`、`composition/capabilityTemplateOperations`、`capabilityTemplateDemoSeed` | `http/codeRoutes`、`composition/codeHistoryQueries`                                                                | 并入 `composition.ts`、`composition/{mcp,schema}`、`http/operationRefs`、`public/types`；`composition/conversion` 新增                   |

schema 文件名必须以 `Schema.ts` 结尾（持久化面守卫的模式），两个贡献在 `bootstrap/persistenceSchema.ts` 的次序不变（次序进契约摘要）。

## 3. 清理（对外不可见）

- **ACL 身份**：`capabilityTemplateCatalogRows.ts` 的 ACL 一半与 `configAclIdentity.ts` 逐语句相同 → 后者加 `capability_template` 一项，前者只留资源包的行；bootstrap 从一处装配五种类型。
- **快照与摘要**：模板操作与上游状态各有一份 `mergeableSnapshot` 与模板摘要（摘要决定“上游是否变了”，两份会漂移）→ 一份，两处共用。
- **能力名单**：迁移分析器里的副本只因为架构锁不许 import → 用 `CODE_CAPABILITIES`。
- **一行的选择器**（`return history.metrics` 等四个）内联；没有读者的再导出删去（14 张表的再导出、装配里的三处、示例回执类型）。
- **没有生产读者的导出**：没有任何读者的删除（`deliveryChain` 的五个函数、`stateViewScale` 只供用例的几个常量与函数随用例去留）；只供用例的合同自检（`checkBuiltinContracts`、`checkStageGraphSoundness`、`validateStageContract`）与索引的对拍预言
  （`createCodeHistoryPackageReader`）迁到用例旁（`tests/helpers/`），它们仍证明四份冻结合同成立、索引与归档一致。
- **文档与账本**：删去 `docs/env-flags.md` 描述已删文件的 `AW_CWI_*` 一节；`commons-debt.json` 的 `DE-12` 已不成立（删行、基线减一），`ACL-05` 换锚点；`guard-manifest.json` 加新守卫并把行数重算；提到兼容岛的十来处注释改写。

## 4. 测试策略

- **守卫**：§0 第 5 条，带负对照；植入违规的前后对照（12 处）在实现上重做一遍。
- **行为**：执行到这些代码的约 40 个用例文件两个引擎各跑一遍，只改 import 路径与清理迁走的符号；断言不变。
- **标识不变**：并入前后全部字符串字面量的差集（调研的工具）只许多出编解码的类型名与改名带来的文件路径。
- **契约不变**：`schema-history.ts --check`，加一条用例：契约摘要等于并入前的值由历史头比对保证，不另钉常量。
- **清理的回归**：五种 ACL 类型的读写（两个引擎）、模板上游的“变没变”在写入与报告两处一致、迁移分析器对五个能力名的分类。
- **升级与降级**：SQLite 守护进程旧 → 新 → 旧，同一组请求的回答相同（调研做过，实现上重做）；PostgreSQL 靠契约摘要相同。

## 5. RFC-294 演进

W4-E8 收口：物理模块 19 → 18，全部是目标上下文；兼容岛在 RFC-294 design §2 / §8、proposal、plan §4.2 的说法改为已并入。W9-D 收口少一项前置。

## 6. 偏离与余项

- **偏离**：两个持久化标签与模块名不同（第 2 条），由守卫钉死，重编基线时可改。
- **余项**：五件产品事项（等用户）；`repoProvider` 与 integration 的 `repositoryProviderMatch` 回答同一问题而结论会不同（配置了两个代码平台时，兼容岛认不出普通的 SSH 地址）——收成一份会改变矩阵的回答，随产品决定再做。
