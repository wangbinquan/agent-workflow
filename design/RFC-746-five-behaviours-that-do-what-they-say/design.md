# RFC-746 技术设计

产品内容见 [proposal](./proposal.md)，任务见 [plan](./plan.md)。行号以提交 `2b8782964` 为准。

路径缩写：`RC` = `packages/backend/src/modules/resource-catalog`，`MEM` = `…/modules/memory`，`TE` = `…/modules/task-execution`，`SO` = `…/modules/system-operations`，`PF` = `…/platform`，`SH` = `packages/shared/src`，`FE` = `packages/frontend/src`，`BT` = `packages/backend/tests`。

五个部分互不依赖，各自可以单独实现、单独提交。

---

# A. 插件的升级与重新安装

## A1. 今天

- “升级”只有一个入口 `POST /api/plugins/:id/upgrade`（`RC/inbound/http/pluginRoutes.ts:204-225`），“检查”是 `…/check-update`（`:178-202`）。没有 MCP 工具，没有命令行，启动时不会自动升级。
- `upgrade`（`RC/application/plugins/pluginApplication.ts:321-342`）在插件的锁里重读那一行、核对哈希、拒绝文件类来源，然后调 `installer.checkForUpdate(…)`（`:332`）**但不看结果**，再 `publishInstalled`（`:334`）装一遍并发布。
- 检查本身就是一次完整安装：装到 `.check-*` 目录、读出身份、比较、删掉（`RC/infrastructure/local/filePluginInstallation.ts:513-546`）。所以一次升级装两遍。
- 身份是什么：npm 是锁文件里的下载地址加完整性哈希（`:482`），git 是最终的提交号（`:496`）。所以“新”的意思是“来源现在给的是另一份”，它可以是更低的版本，也可以是同一个版本号、不同的内容。
- 比较的规则有两份：单机的在 `filePluginInstallation.ts:531-544`，托管的在 `RC/infrastructure/crewstation/pluginGenerations.ts:390-401`。
- 装坏之后：单机上安装记录还在、文件丢了，检查答“没有新版本”，页面按钮是灰的，救不回来；托管上那一代读不出来时，`checkForUpdate` 在读当前安装这一步（`:379`）就抛普通 `Error`（`:155`），检查与升级都答 500。

以前的决定：RFC-031 design §3.3 写的是“重新 install 当前 spec，覆盖缓存”，本节改掉这一句。RFC-201 design 定的“按来源身份比较，不看版本号”“身份不明时提供一次重新安装”，RFC-401 定的“保存同样的来源不重装”，都保留。RFC-735 design §7 把这件事留给“负责的 RFC”，就是这里。

## A2. 改后

**一条规则，放在应用层。** 检查、升级、重新安装变成两个安装器操作的三种用法：

```ts
export interface PluginInstallerPort {
  /** The identity of what is installed at this place; null when it cannot be told. */
  installedIdentity(pluginId: string, spec: string, cachedPath: string): Promise<string | null>
  /**
   * Installs what the source gives now. With `unless`, an installation of that identity is not kept: the answer is
   * `unchanged` and nothing stays behind.
   */
  install(
    pluginId: string,
    spec: string,
    options?: { readonly unless?: string },
  ): Promise<
    PluginInstallArtifact | { readonly kind: 'unchanged'; readonly resolvedVersion: string | null }
  >
}
```

`PluginInstallArtifact` 多一个 `sourceIdentity`。`checkForUpdate` 与两份比较都从适配器里删掉。`installedIdentity` 对读不出来的安装（记录缺失或损坏、托管那一代没有就绪、对象不见了）一律答 `null`，不抛。

| 操作     | 做法                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 检查     | 读已装的身份，`install(…, { unless })`；得到新的一份就删掉。身份不明时答 `identityStatus: 'unknown'`，与今天相同                                                              |
| 升级     | 读已装的身份，`install(…, { unless })`；`unchanged` → 不写库，答 `already-current`；得到新的一份 → **发布的就是这一份**，答 `upgraded`。身份不明时不带 `unless`，直接装并发布 |
| 重新安装 | `install(…)`，发布                                                                                                                                                            |

- 托管：帮助程序装完就给出身份（`pluginGenerations.ts:201-212`），比较放在上传对象**之前**，没有变化时不上传。
- 试装的目录现在落在插件自己的 `generations/` 里，不再用 `.check-*`。**安装失败时，安装器自己删掉装到一半的目录**（今天失败的检查不留东西，失败的安装会留下半满的目录，跑过）。不能只靠清理：清理在有任何未结束的运行时整轮跳过（`RC/application/pluginGenerationGc.ts:17-25`），连不上网时每按一次就多一份。只有程序中途死掉的，才由清理在 24 小时后收走（`RC/infrastructure/local/filePluginGenerationGc.ts:8`）。
- **失败要说得出原因。** 今天给 npm 的参数里有 `--silent`，真的 npm 带上它时一个字都不说（跑过：版本撤下、源连不上、仓库没了，三种都是空的），页面只剩一句“插件安装失败”。改为 `--loglevel=error`：成功时仍旧安静，失败时有 npm 自己的那句话，折叠在“命令输出 / Command output”里（这一栏今天叫“git 输出”，仓库与插件共用）。
- 发布前后的核对不变：哈希不对答 409 `resource-operation-stale`，在装之前；发布失败删掉新文件。

**接口。** 两个地址，不用一个 `force` 开关：请求体是严格的，而且两者真的不同——升级要读已装的，重新安装不能依赖它。

| 操作                                                                                                  | 请求体                   | 200                                                                      |
| ----------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------ |
| `POST …/check-update`                                                                                 | 不变                     | 不变                                                                     |
| `POST …/upgrade`                                                                                      | 不变                     | `{ configHashUsed, outcome: 'upgraded' \| 'already-current', resource }` |
| `POST …/reinstall`（新，权限 `plugins:update` 加编辑权，操作名 `plugin-catalog.reinstall-plugin.v1`） | `{ expectedConfigHash }` | `{ configHashUsed, resource }`                                           |

`already-current` 是保存工作流与工作组时已经在用的词（`SH/schemas/workflow.ts:540`、`SH/schemas/workgroup.ts:429`）。

`/reinstall` 是页面要用的新端点，照 RFC-743 写成一份合同（`SH/api/resourceCatalog.ts`），两端都按它；它是第一份带请求体与应答的合同。所以没有带 `expectedConfigHash` 时它答统一的 `validation-failed`，检查与升级两个旧端点仍答 `plugin-operation-invalid`，都是 422。

**页面**（`FE/routes/plugins.detail.tsx` 的“更新”页签）：npm 与 git 来源三个按钮。“升级”只在检查得知有新版本时可用；身份不明时它是灰的，已有的那句提示引向“重新安装”（今天这时按钮改名为“重新安装并建立基线”，`FE/routes/plugins.detail.tsx:397`、`:467`，这一支去掉）。“重新安装”在草稿已保存、没有别的操作在跑时可用，不要求先检查。升级答 `already-current` 时，列表页“有更新”的缓存（`FE/lib/plugin-updates.ts`）一并更新。

| 键                                                            | 中文                                                                               | English                                                                                                             |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `plugins.reinstallButton` / `reinstalling`                    | 重新安装 / 重新安装中…                                                             | Reinstall / Reinstalling…                                                                                           |
| `plugins.reinstallHint`                                       | 按当前来源重新装一遍并换掉已装的文件；插件加载失败时用它。                         | Installs this source again and replaces the installed files. Use it when the plugin fails to load.                  |
| `plugins.reinstallSuccess`                                    | 已重新安装，当前版本 {{version}}。                                                 | Reinstalled. Installed version: {{version}}.                                                                        |
| `plugins.reinstallSuccessOther`                               | 已重新安装；来源现在给出的是 {{version}}，之前是 {{previous}}。                    | Reinstalled. The source now gives {{version}}; before it was {{previous}}.                                          |
| `plugins.noUpdateAvailable`（已有，`already-current` 也用它） | 当前已保存插件已是最新。                                                           | This saved plugin is up to date.                                                                                    |
| `plugins.upgradeSuccess`（已有，改词）                        | 已升级，当前版本 {{version}}。                                                     | Upgraded. Installed version: {{version}}.                                                                           |
| `plugins.identityUnknownBody`（已有，改词）                   | 认不出已安装的是哪一份：可能是很早以前装的，也可能是安装文件坏了。请重新安装一次。 | Which copy is installed cannot be told: it may be an old installation, or its files are damaged. Reinstall it once. |
| `errors.plugin-operation-unsupported`（已有，改词）           | 文件插件由外部路径管理，不支持检查、升级和重新安装。                               | File plugins are managed outside; check, upgrade and reinstall do not apply.                                        |

`plugins.reinstallBaselineButton` 删除。只提到检查与升级的三处文字补上“重新安装”：`plugins.executionBasisSavedBody`、`plugins.externalManagedBody`（`FE/i18n/zh-CN.ts:10843`、`:10845`）与后端的一句（`RC/application/plugins/pluginApplication.ts:87`）。

## A3. 登记

路由清单 `BT/contracts/registry.ts:553-555`；`BT/rfc345-resource-catalog-contracts.test.ts:256`、`:1143`、`:1178-1196`、`:1963-1964`；`BT/architecture/rfc329McpSurfaceLedger.ts:1102-1104` 加一行“不提供工具”；`architecture/e2e-endpoint-coverage.json` 由新的夜跑用例覆盖；`BT/fixtures/rfc662-error-code-status-oracle.json` 按抛出处的数目改。没有库结构变化。

---

# B. 记忆审批里的“对比”

## B1. 今天

- 模型对每条候选写 `action` 与 `referenceMemoryId`（`MEM/application/distill/distillerOutput.ts:12-23`），提示词要求 `new` 以外都写编号（`MEM/domain/distillPrompt.ts:85-89`、`:116`）。
- 模型看得到编号的，是这次蒸馏的代理、工作流、一个仓库与全局范围里已批准的记忆（`loadScopeContexts`，`MEM/application/distill/memoryDistiller.ts:703-722`，印成 `- [<id>] <标题> — <前 200 字>`）。仓库组与其余仓库的记忆没有编号。
- `validateAndPersistCandidate`（`:998-1068`）抄下 `action`，写死 `supersedesId: null`（`:1033`），从不读 `raw.referenceMemoryId`；存储层再写一次 `null`（`MEM/infrastructure/memoryDistillWorkStore.ts:343`）。
- 页面用 `supersedesId` 拼标签（`FE/components/memory/MemoryApprovalQueue.tsx:177`），它恒为空，所以是“更新 ?”；按钮要求 `conflict_with` 而且有编号（`:231`），所以从不出现。
- “批准并取代”只在对比框里有。所以今天在页面上没有办法取代一条旧记忆，只有接口能做（`POST /api/memories/:id/promote`）。

RFC-041 答应过这个功能（proposal G5、US1、US5，plan 的验收项），本节兑现它。

## B2. 存

**加一列，不借用 `supersedes_id`。** 那一列的意思是“这条取代了那条”。借来存候选的参照会错三处：读一条候选时，“祖先”里会列出一条没有被取代过的记忆（`MEM/infrastructure/memoryCatalogOperations.ts:443-466`）；普通批准会把它写回空（`:707`）；目标被删时它也被清空。

- 新列 `memories.reference_memory_id`，可空，**没有外键**，与同一张表里其他“来源”列（`distill_job_id`、`source_event_id`）一样。只在蒸馏时写一次，此后批准、拒绝、编辑、移动、删除目标都不动它，所以蒸馏任务的页面以后仍说得出模型当时指的是哪一条。没有外键还有一个理由：目标在出提示词与落库之间被删掉时，有外键的插入会失败，整次蒸馏跟着失败。
- `MemorySchema` 多一个 `referenceMemoryId`，写法同旁边的 `fusedIntoSkill`（`.nullable().optional()`，`SH/schemas/memory.ts:67-96`）。读一条记忆与 `GET /api/memories?include=body` 会带上它；精简的列表（含 MCP 的列出）用的是另一个较短的格式（`:119-144`），不加。没有一个请求接受它。
- 出一个新的库版本（今天到 0030）：两种引擎各加一列，另补 PostgreSQL 15～18 的目录、种子与映射预言。旧行为空，不回填。与别的 RFC 同时出库版本时，后落地的重新生成编号。
- **更早的库（v0.19.2 及以前）升级时走另一条路，也要写这一列。** 那条路在第一次启动时自己转换整个库，要求目标表的每一列都有值（`PF/persistence/migration/conversion/targetRows.ts:59-62`）；记忆是逐列从旧行抄的（`PF/persistence/migration/conversion/alignment/memories.ts:5-27`），新列没有来源。不处理的话，每一条记忆都被单独搁到一边，升级报告成功，新库里**一条记忆都没有**（跑过：三条已批准的记忆，升级后 0 条；SQLite。PostgreSQL 用同一套规则，只读过）。所以在 `alignment/memories.ts` 里写 `reference_memory_id: null`，写法照 `tasks` 上次加的两列（`TE/infrastructure/migration/task/alignment.ts:26-28`）；加上之后三条都在（跑过）。

落库时的规则（`MEM/application/distill`）：

| 模型写的                                                                                                                                                      | 存的                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `new`，不管有没有编号                                                                                                                                         | 空                                 |
| 其他动作，编号是**这次给它看过的**（去掉两边的空白、反引号与方括号）                                                                                          | 那个编号                           |
| 其他动作，编号不认识、没有给它看过，或没有写。写成数字、数组等不是文字的，算没有写（模型的回答没有逐项校验，`MEM/application/distill/distillerOutput.ts:95`） | 空，日志写一行警告；候选与动作照留 |

“给它看过的”就是上面那份清单，不再查库；清单与提示词用同一份数据。

## B3. 页面

- 有编号而且动作不是 `new` 就有“对比”。标签有编号时照旧；没有时用新的三句，不再有“?”：

| 键                                         | 中文                                   | English                                                |
| ------------------------------------------ | -------------------------------------- | ------------------------------------------------------ |
| `memory.distillAction.updateOfUnknown`     | 更新某条已有记忆（没有记下是哪一条）   | Updates an existing memory (not recorded which)        |
| `memory.distillAction.duplicateOfUnknown`  | 与某条已有记忆重复（没有记下是哪一条） | Repeats an existing memory (not recorded which)        |
| `memory.distillAction.conflictWithUnknown` | 与某条已有记忆冲突（没有记下是哪一条） | Conflicts with an existing memory (not recorded which) |

- 蒸馏任务页有自己的一份标签写法（`FE/components/memory/distill-job-detail/CandidatesList.tsx:66-83`），并到 `promoteActionToLabel`；读 `reference_memory_id`，为空时读 `supersedes_id`（以前经接口批准过的行）。
- 对比框（`MemoryConflictCompareDialog.tsx`）三种动作共用一个标题“与已有记忆对比”。两边都写出范围、状态与版本；**范围写种类加名字**（哪个代理、工作流、仓库或仓库组），今天只写种类（`MemoryApprovalQueue.tsx:187`），两个不同代理的记忆会都写着“代理”。操作放进 `Dialog` 的 `footer`；操作出错时在框里显示（今天显示在框后面的页面上，`MemoryApprovalQueue.tsx:142-146`）。
- **框里的候选按编号从当前的队列里取**，不再存一份按下按钮那一刻的拷贝（今天是，`:52-55`、`:106-111`）。别人改了它，框里跟着变；它已经被处理、离开了队列，框里写“这条候选已经处理过了”，没有操作。队列空了，框也要留着：今天空队列提前返回（`FE/components/memory/MemoryApprovalQueue.tsx:70-85`），框会直接消失。

| 已有的那条现在       | 框里                                                                                                                                                                                                                            | “批准并取代”                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 在用，作用域相同     | 两边的正文，已有那条是**现在**的版本                                                                                                                                                                                            | 可用                             |
| 在用，作用域不同     | 两条记忆的作用域不同。先在“编辑”里移动候选，或把它单独批准。/ The two memories are in different scopes. Move the candidate first (Edit), or approve it as a separate memory.                                                    | 不可用                           |
| 已归档               | 已有的这条记忆已归档，不再使用。/ The existing memory is archived and no longer used.                                                                                                                                           | 不可用                           |
| 已被取代             | 已有的这条记忆已经被取代。/ The existing memory has been replaced meanwhile. 取代它的那条还在时，另有按钮“与取代它的那条对比 / Compare with its replacement”（沿 `supersededById`；那条被删掉时这个编号已被清空，就只有这句话） | 不可用；换到取代它的那条之后可用 |
| 已并入技能           | 已有的这条记忆已并入技能。/ The existing memory has been merged into a skill.                                                                                                                                                   | 不可用                           |
| 已删除（404）        | 已有的这条记忆已经不在了。/ The existing memory no longer exists. 候选仍可读                                                                                                                                                    | 不可用                           |
| 因为别的原因读不出来 | 照旧：`ErrorBanner` 与重试                                                                                                                                                                                                      | 不可用                           |

“拒绝”在每一行都可用。普通的“批准”仍在卡片上（两条都留用，RFC-041 US5）。

- **服务端的批准规则一条不改**（`memoryCatalogOperations.ts:642-735`）。框开着时目标变了，由实时消息刷新（`FE/hooks/useMemoryWs.ts:49-66`；`memory.superseded` 要再加上刷新旧那条的详情）。连接断过再接上时，断开期间的变化没有消息，所以打开着的那条也重读一次。并入技能是例外：它本来就不发实时消息（登记在 `docs/audit-backlog.md`），框里要等按下按钮、服务端拒绝之后才换成那一句。赶不上刷新的，服务端照旧答 409／404，这四个错误码补上文字：

| 错误码                          | 中文                                                       | English                                                                                                                      |
| ------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `supersede-target-not-found`    | 要取代的那条记忆已经不在了。可以把候选单独批准，或驳回它。 | The existing memory no longer exists. Approve the candidate as a separate memory, or reject it.                              |
| `supersede-target-not-approved` | 要取代的那条记忆已不在使用中，不能再取代。                 | The existing memory is no longer in use, so it cannot be replaced.                                                           |
| `supersede-scope-mismatch`      | 候选与已有记忆的作用域不同。先移动候选，或单独批准。       | The candidate and the existing memory are in different scopes. Move the candidate first, or approve it as a separate memory. |
| `memory-not-candidate`          | 这条候选已经处理过了。                                     | This candidate has already been decided.                                                                                     |

提示词一个字不改（它由哈希锁着，`BT/memory-distiller-grep-output-lang-directive.test.ts:109`）。模型给出可用编号的比例没有数据，落地后看日志里的警告。

---

# C. 没有作用的设置

## C1. `memoryInjectionBudget`

今天：`TE/application/taskAgentRun.ts:280-286` 每次代理运行开始时取记忆，传的是 `opts.memoryInjectionBudget`，没有一处给它值；`MEM/application/injection/injectMemory.ts:243` 于是用默认值（`MEM/domain/injectionRendering.ts:28-36`）。

改后：

- **记忆模块自己在每次运行开始时读设置**，来源的写法照 `createDistillPolicySource`（`MEM/application/distill/schedule.ts:67-77`，装配在 `packages/backend/src/bootstrap/daemonApplication.ts:590`）。读不到配置时用默认值，不是“没有记忆”。任务那一侧从没有人用的参数删掉（`TE/application/ports/taskAgentRun.ts:403-408`、`ports/taskMemoryInjection.ts:7-20`、`MEM/application/memoryOperationContracts.ts:61`）。
- **形状**：原来的四个数照旧必填，多一个可选的 `repoGroup`，各 0～8000；写法同相邻的 `memoryDistillSourceContext`（旧的必填、后加的可选，`SH/schemas/config.ts:606-623`）。四个都必填有两个理由：旧程序要求四个都在，少一个就不肯启动（跑过）；而且整项是一起换的，只给一个数会悄悄把另外三个改回默认值。共享包里一个函数补齐缺的，写法照 `resolveSourceContextBudget`（`:1079-1105`），默认值只在这里有一份。默认值**不写进** `config.json`。整项传 `null` 表示去掉（邻居已经是这样，`:1005-1021`）。
- `config get memoryInjectionBudget` 打印正在用的那五个数，不管设置过没有；没有设置过时不再说“不认识的键”。
- **合计上限 64 KiB**，量的是这段文字写成 JSON 之后的 UTF-8 字节数（`JSON.stringify(text)`）：环境变量里装的就是它，比原文多 0～7 %（中文）、约 19 %（代码），多的能到一倍（跑过）。Windows 上是 24,000 个字符：那里一个环境变量最多 32,767 个字符（微软的文档；没有在 Windows 上跑过）。按今天的次序（代理、工作流、仓库、仓库组、全局）一条条放，第一条放不下的就停，后面的都没有。截断发生在把清单存进运行记录之前，所以同一会话的追问重建出的文字相同（`TE/application/taskAgentRun.ts:300-319`）。依据：OpenCode 的整份配置在一个环境变量里（`…/drivers/opencode/spawn.ts:182`），Linux 上单个环境变量连名字最多 131,071 字节（2026-12-25 在 `oven/bun:1.4.3-slim` 里跑过，多一个字节就是 `E2BIG`）；代理自己的说明与 MCP 设置也在里面。只用默认值时，一次要放进约 216 条很短的中文记忆才会超过；Windows 上 71 条（五个范围都有，每条约 225 字），没有仓库组时 105 条（每条约 120 字；都用真的排版函数跑过）：每条记忆另有约 106 个字符的固定文字，按字符算时它占得多。Claude Code 从文件里读这段文字（`…/drivers/claudeCode/spawn.ts:163-164`、`:213`），本来没有限制；两种运行时用同一个上限，否则同一个代理换一种运行时，看到的记忆就不同。
- **页面**：“设置 → 系统 Agent”，在“记忆蒸馏”下面一张卡片“每次运行给代理的记忆 / Memory given to agent runs”，五个数字框，名字用已有的 `memory.scope.*`。说明：“每个范围最多放这么多 token，从最新的开始放；放不下的那一条和比它更早的都不放。按“字符数 ÷ 4”估算，中文实际占用更多。0 = 不放。所有范围合计最多 64 KB（Windows 上最多 24,000 个字符），按代理、工作流、仓库、仓库组、全局的次序放，放满为止。从下一次代理运行开始生效。/ The most tokens of each scope, newest memories first; the first one that does not fit and all older ones are left out. Estimated as characters ÷ 4; Chinese text really uses more. 0 = none. All scopes together: at most 64 KB (24,000 characters on Windows), filled in the order agent, workflow, repository, repository group, global. Applies from the next agent run.” 效果在每次运行的会话页签里看得到（已有）。页面保存时五个数一起写。

## C2. `scriptEnvTtlDays`

今天：带依赖的脚本节点把包装在 `<home>/script-envs/<语言>/<哈希>/`，旁边的 `manifest.json` 记着 `lastUsedAt`，每次用到都改写（`TE/infrastructure/local/scriptDepsEnv.ts:124-138`）。没有一处删除。写法还有一个缺陷：`manifest.json` 就地改写，写到一半断电就坏了；坏了之后没有一处修它——缺了这个文件，以后每次用到都先装一遍再报 `dependency environment publish failed`（`:218-227`），坏了则每次都重装。托管部署的环境在任务自己的卷里，随任务回收。

**删什么**（_N_ = 设置的天数，0 = 一样都不删）：

| `<home>/script-envs/<语言>/` 下的     | 什么时候删                                                        |
| ------------------------------------- | ----------------------------------------------------------------- |
| 完整的环境                            | `lastUsedAt` 早于 _N_ × 24 小时，而且没有一次未结束的运行正用着它 |
| 没有可读 `manifest.json` 的目录       | 24 小时没有变过，而且没有一次未结束的运行正用着它                 |
| `*.build-<进程>-<时间>`（装到一半的） | 名字里的时间早于“安装时限 + 24 小时”                              |
| `*.expired-*`（上次没删完的）         | 总是                                                              |
| 其他                                  | 不碰                                                              |

“正用着它”看未结束的运行记录里存的哈希：脚本启动时写进 `node_run_configs.runtime_params_json` 的 `script.depsHash`（`TE/infrastructure/local/taskScriptRunFamily.ts:215-226`，今天没有人读）。需要它，是因为一次脚本最长可以跑 24.8 天，_N_ 可以比这小。

**删与用怎么不打架**（两边在不同的线程里）：

- 删的一方：看过 `lastUsedAt` 过期的，**先把整个目录改名**为 `<哈希>.expired-<编号>`，**再读一遍改名之后的目录里的 `lastUsedAt`**。这期间被用过，就把名字改回去（原来的名字已经被新装的占了，就删掉手里这份）；没有被用过才删，删的时候不阻塞。次序不能倒过来：先读再改名，脚本正好在两步之间来用时，会拿到一个马上被移走的目录（跑过，把“用”插进每两步之间，只有这一处出错；换了次序之后全部通过）。
- 用的一方：把 `manifest.json` 写到旁边的临时文件再改名过去；写不进去时看目录还在不在：在，照旧算命中（磁盘满、只读时今天就是这样）；不在，当作没有，重新安装。
- 几次运行同时要同一套依赖时只装一次，别的等着用（RFC-253 起就是这样）。装的那一次被取消，安装也跟着停：等着的运行没有被取消的，由其中一个重新装一次，别的接着等（实现门查出：原来它们一起失败，写着“依赖装不上”）。依赖本身装不上时照旧一起失败，不再重试。
- 剩下的只有“改名”与“改回去”之间的一瞬：正好在这一瞬启动的脚本会找不到它的依赖而失败，重试即好。

**发布时的修复**：装好之后目标目录在、却没有可读的 `manifest.json`，先把它改名为 `.expired-*`，再把新的放过去，最后删旧的。这样 _N_ = 0 时坏掉的环境也能自己恢复。

**放在哪里**：已有的“工作树清理”（`worktreeGc`）加第六步 `script-environments`（`TE/application/maintenanceJobs.ts:53`）。它的五步本来就由任务执行模块负责，前两步与后三步分别走两个命令；第六步走自己的命令。自动清理工作树的开关只管第一步（`TE/application/taskWorkspacePrune.ts:234`），这一步不受它影响。每次最多十个目录，有删掉的就接着下一批，用已有的 `continuation`；上次没有删成的（`*.expired-*`）排在最后，挡不住别的。文件操作是维护 Worker 的一个有名字的效果，托管一侧写明“没有”（`packages/backend/src/bootstrap/crewstationMaintenance.ts:62-78`，RFC-739 的规矩）。这个效果要加进维护 Worker 那份封闭的清单（`PF/background/maintenanceWorkerEffectsProtocol.ts:13-26`，不在里面的会被拒绝）。任务载荷（`PF/background/maintenanceJobPayload.ts:12-18`，格式是严格的）多一个可选的字段：旧版本排进队列的作业没有它，这时这一步什么都不删，不能当作 30 天（升级前写了 3650 的人，环境会因此丢掉）；它只要求不小于 0，不套邻居的 3650 上限，否则配置里写着 10000 的，整个清理作业都会停。
另立一个作业的办法不取：多十来处登记，作业名以后不能再删，而且时间表里要占第 15 个位置（`PF/background/daemonCadence.ts:199-200`）。

**第一次什么时候来**：跟清理的时间表走。启动 30 秒后补跑当前这一格（`PF/background/maintenanceSchedule.ts:184-212`），所以是启动后 30 秒到一小时；设成每天一次的，最多一天。

**页面**：“设置 → GC → 保留与清理”多一个框“脚本依赖环境保留（天）/ Script environment retention (days)”，0～3650。说明：“脚本节点装好的依赖环境，超过这么多天没有运行用到就删除；下次用到会重新安装，需要连得上包源。0 = 不删除。/ Package environments of script nodes that no run has used for this long are deleted. The next run installs them again and needs the package source for that. 0 = never delete.” 托管不显示。每删一个写一行日志（语言、有哪些包、上次使用）；维护状态里多一个计数 `scriptEnvironmentsRemoved`。

**校验**：配置的格式改为收 0，仍不设上限（写着 10000 的旧文件今天能读，以后也要能读）；0～3650 只管保存。`scriptEnvTtlDays: 0` 旧程序不认，会拒绝启动（跑过）。所以给用户的话分两句：升级**之前**改成 3650；升级之后才可以用 0。发版说明照此写。

## C3. 去掉的四个

`gitFetchOnReuse`（`SH/schemas/config.ts:436`）、`largeOutputThresholdBytes`（`:761`）、`defaultPerTaskMaxDurationMs`（`:232`）、`defaultPerTaskMaxTotalTokens`（`:233`）。四个在 `packages/backend/src` 里都没有读者。

加载时先并上默认值、再按格式解析，不认识的键自然丢掉（`packages/backend/src/platform/configuration/configurationValues.ts:13-19`），所以**不需要迁移**：

| 谁还写着它                                 | 结果                                                                                                                                                                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 旧的 `config.json`、托管库里的记录、旧备份 | 能读；内存里立刻没有了，文件里到下次保存时消失                                                                                                                                                                                                         |
| `GET /api/config`                          | 没有这几个字段                                                                                                                                                                                                                                         |
| `PUT /api/config`                          | 200，忽略（与任何不认识的键一样）                                                                                                                                                                                                                      |
| `config get`                               | `unknown config key: …`，照旧                                                                                                                                                                                                                          |
| `config set`                               | **改**：任何不认识的键都报同一句错，退出码 1（今天写 `x = undefined`，退出码 0，`packages/backend/src/cli/config-cli.ts:70-73`）。安装脚本里写着这四个键的会因此停下，发版说明要点名。值不合格时，那句错误里也写明是哪几个字段（以前只说没有通过检查） |
| 换回旧程序                                 | 它自己补默认值                                                                                                                                                                                                                                         |

内部的 `fetchOnReuse` 参数与“总是先拉取”的行为不变。RFC-024 答应过的“每次启动跳过网络”从来没有成立，收回。后两个是 RFC-108 有意没有接的（它的 design §3，PR-B 的 T5：旧文件里都写着默认的 1 小时，接上会突然停掉长任务）；启动任务时填的上限走另一条路，不变。

**另有两处还在承诺后两个上限，一起改对**：

- `docs/troubleshooting.md:71-80` 写着超过 1 小时、超过 token 总量就取消任务。改为：只有节点超时有默认值；任务的时长与 token 上限要在启动时填，不填就不限。
- 画布上“调用工作流”“调用工作组”的提示“可选；留空时沿用全局限额。”（`FE/i18n/zh-CN.ts:13125`、`:13127`，`FE/i18n/en-US.ts:6682`、`:6684`）。没有这样的后备（`TE/engine/node/shared/child-call/launchChildCall.ts:75-82`）。改为“可选；留空表示不限。/ Optional; empty means no limit.”，与启动页一致。

---

# D. NUL 字符

## D1. 今天

调研在仿真的 PostgreSQL 上扫过一遍，其中最要紧的几条 2026-12-25 又在真的 PostgreSQL 17.12 上跑过（下表标“真库”）。

| 情形                                                              | SQLite           | PostgreSQL                                               |
| ----------------------------------------------------------------- | ---------------- | -------------------------------------------------------- |
| 接口：代理、技能、工作流、MCP 的说明，记忆的标题，令牌的名字      | 201，存下        | **500**（真库）                                          |
| 接口：代理的端口名、工作流输入的标签（JSON 列）、技能正文与文件   | 201／200         | 201／200（真库）                                         |
| `GET /api/agents/a%00b`；`GET /api/memories?search=a%00b`；登录名 | 404；空列表；401 | **500**（真库）                                          |
| 脚本：错误输出里有 NUL，退出码 0                                  | 完成             | 完成（真库）                                             |
| 脚本：错误输出里有 NUL，退出码 1                                  | 失败，写着输出   | **任务与运行都停在 `running`**（真库）                   |
| 脚本：错误输出按长度截断时切在一个表情符号中间，退出码 1          | 失败，写着输出   | 失败，写着 `task drive failed`，脚本自己的话丢了（真库） |
| 代理做对了，错误输出里有 NUL                                      | 完成             | **失败** `runtime-spawn-failed`（真库）                  |
| 代理的反问，选项里有 NUL                                          | 等人回答         | 等人回答（真库）                                         |
| 代理的反问，标题里有 NUL                                          | 等人回答         | 任务失败，写着 SQL（仿真；真库上没有跑成）               |
| 端口值里有 NUL，下一个代理的提示词用到它                          | 失败，起不来     | 同左（仿真）                                             |

为什么停在 `running`：错误文字存不进去，抛出的错误里引用了参数，于是“记下失败”这一步又存不进去（`TE/engine/task/runTask.ts:354-357`、`taskSettlement.ts:39-52`），最后一个错误被有意吞掉（`TE/application/drive/taskDriveCoordinator.ts:189-191`）。

**JSON 列是第二层。** 在 JSON 里这个字符写成六个字符 `\u0000`，文本列存得下；但 PostgreSQL 一把它当 JSON 解析就不认，`jsonb` 与 `json` 的取值运算都一样（真库）。单独的半个表情符号（`\ud83d` 一类）完全相同；它多半是我们自己截断文字时切出来的，例如脚本错误输出的最后 2,000 个字符（`TE/engine/node/script/runOneScriptAttempt.ts:263`）。所以只管原始字符不够。

PostgreSQL 会去解析的有 26 列，下文叫“**要解析的 JSON 列**”：

- 24 列（12 张表）在 CHECK 里调 `json_valid`，它会转成 `jsonb`（`PF/persistence/schema/postgresqlPlan.ts:193`）：反问与评审的操作记录、提交过的事件、任务执行的效果与意图、维护记录、代码平台与仓库连接、工作区的来源。
- 2 列没有 CHECK，但查询时用 SQL 从里面取值（`PF/persistence/capabilities.ts:591-620` 的三个函数，遇到不认的字符答空）：`workflow_evaluations.snapshot_json`（`TE/infrastructure/workflowEvaluationStore.ts:128`、`:152`）与 `task_definitions.workgroup_config_json`（任务列表取工作组的名字，`TE/infrastructure/taskListPage/query.ts:72`）。前一列里有一行带 NUL，“相关的评测”就整个报错，或悄悄少一行（真库）；那里存着评审模型的原话。
- 另有 16 个“内容引用”列的 CHECK 也调 `json_valid`（`PF/persistence/schema/nativeConstraints.ts:15-34`）。里面只有平台自己写的种类、版本与编号，没有别人的文字，不算。

## D2. 入口：拒收并点名

**两处，都在 `PF/http/routeRegistry.ts`**：`registerRoute`（`:335-393`），所有接口都从这里登记；`registerRouteMiddleware`（`:456-474`），任务的两个接口（`TE/inbound/http/taskRoutes.ts:168`、`:188`）用它把自己的步骤挂在所有接口之前。路径与查询参数两处都先查；请求体与表单只在前一处查。MCP 工具在进程内走同一条链（`PF/operations/boundOperationInvoker.ts`）。

- **路径与查询参数**在登录之后、路由自己的中间件之前查。放在后面的话，任务的几个接口（`TE/inbound/http/taskRoutes.ts:168-191`）会先答“任务不存在”，同一个地址普通成员得到 404、管理员得到 422（跑过）。
- **请求体**在路由自己的大小限制之后、处理函数之前查。PlantUML 的大小限制今天写在处理函数里（`SO/inbound/http/plantumlRoutes.ts:43-51`），挪成路由上声明的。只有正文里真的出现 `\u0000` 才去解析 JSON。
- **表单**查文字字段与其中的 JSON，不看上传的文件。启动任务的两个接口例外：页面把启动内容当作一个**文件**部分发来（`FE/lib/task-wizard.ts:198`、`:265`），后端两种都收（`TE/inbound/http/multipartLaunch.ts:79`），所以这两个路由声明 `payload` 是 JSON，不管以哪种部分到达都查。表单只解析一次，结果交给处理函数用：先拷贝一份再各读一遍，105 MB 的文件要多占三百多 MB 内存（跑过）。自称表单却没有写分隔符（`boundary=`）的正文解析不成表单，照普通正文查，仍旧交到处理函数手里，由它按自己的规则回答。

路由上可以声明两种例外，都要写明理由，守卫把它们锁成固定的名单：

| 例外                             | 哪些                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 整条不查                         | 两处上传原始字节的（开发任务的材料、数字员工的附件）、webhook 入口、平台事件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 指名的字段照收，存的时候换成 `�` | 页面把库里已有的文字原样带回来的：答题与草稿里选项的原文和问题的编号（`FE/components/clarify/QuestionForm.tsx:174-179`）、评审意见 `anchor` 里的三段原文（`FE/lib/review/anchor.ts:150-151`）。意图的 `/answers`、`/current-action`、`/mount-approvals` 里的编号、`picked` 与 `name`（页面把选项的原文带回来，`FE/routes/intent.detail.tsx:1132-1135`、`:1168-1184`；服务端要求一字不差，`modules/intent/infrastructure/intentSqlPersistence.ts:640-690`）；开发任务 `/answers` 的 `questionId`（`FE/routes/code.missions.$id.tsx:751-757`）；追问的 `parentQuestionId` 与 `categoryPath`。那个字符是程序写的，填的人看不见也删不掉；拒了，那个选项就永远选不了，有的表单因此整个交不上去。与原文比对时用收到的样子。选项的原文服务端本来就按序号重新取（`modules/collaboration/application/clarify/sealRound.ts:509`） |

**回答**：422 `text-nul-character`，什么都没读没写。`message` 里就写明字段（MCP 会丢掉 `details`，`PF/mcp/tools.ts:176`）：`field 'definition.inputs.0.label' contains the NUL character (U+0000), which text cannot hold: "boom␀bang"`。`details` 有 `field`、`near`（前后各 20 个字符，NUL 写成 `␀`）与 `issues`（最多 20 处，`path` 与 `message`，页面已有的写法能直接列出来）。

- 技能压缩包：解开并解析 YAML 之后查（`SH/skill-md.ts`、`SH/skill-zip.ts`）；那个技能失败，预览与提交都一样。
- 资源包：**读包的时候**查（`RC/application/package/parse.ts`），422 `package-invalid`，`details.issues` 点名。不写进 `SH/bundle` 的格式：导出也用那份格式检查自己写的东西（`RC/application/package/serialize.ts:374-381`），写进去会让带旧 NUL 的资源再也导不出来。
- webhook 与平台事件收下，按 D3 当作程序写的文字，在归一化时就换（`modules/integration/domain/gitlabNormalization.ts`、`githubNormalization.ts`，两种入口走同一处）。由事件发起的任务，输入里因此没有它，之后在页面上“重新启动”也不会被拒。

| 键                                | 中文                                                       | English                                                                       |
| --------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `errors.text-nul-character`       | “{{field}}”里有一个看不见的 NUL 字符（U+0000），不能保存。 | "{{field}}" contains an invisible NUL character (U+0000) and cannot be saved. |
| `errors.text-nul-character__hint` | 位置（␀ 处）：{{near}}。删掉这一处再试。                   | Its place (at ␀): {{near}}. Delete it there and try again.                    |

调研做过一个原型（两个新文件 68 行，`routeRegistry.ts` 改 4 行）：20 种写法都答 422 并点名对的字段；现有 248 个会发请求的用例文件里 3,070 条通过，3 条红在不带原型的代码上也红；每次请求多花 0.002 毫秒（1 KB）到 19 毫秒（10 MB）。

## D3. 程序写的文字：换成 `�`，不拒、不停

1. **存进任何一种数据库的文本参数都不再带 NUL，换成 U+FFFD。** 每种引擎一处：PostgreSQL 在 `PF/persistence/postgresqlDatabaseClient.ts` 的 `clientFor`（`:171-219`）与它旁边绕过它的单行插入（`:226-235`）；SQLite 在语句代理（`PF/persistence/sqlite/databaseClient.ts:135-166`）。换而不是删：看的人知道那里有过东西。
   单独的半个字符在同一处一起换（实现时补上）：两种引擎都收下它，读回来却不一样。真库上跑过：`cut \ud83dabc` 在 PostgreSQL 上读回来是 `cut �abc`，在 SQLite 上，半个字符与后面的 `a` 连成了另一个字，读回来是 `cut 👡bc`；它在末尾时，SQLite 读回来是三个 `�`。
2. **上面 26 列的 JSON，在序列化与算摘要之前换**，NUL 与半个字符（`String.prototype.toWellFormed()`）一起。不在下面换：提交过的事件存着正文的摘要，重放时要比（`PF/events/committed/appendProgram.ts:194-201`、`:248-249`）。写这些列的地方不多，逐个改。一条守卫从表结构里列出 CHECK 调 `json_valid` 的列（16 个内容引用列除外）、从源码里列出三个取值函数的调用处，要求每一列都有登记的写入处；加了新列没有登记就红。
   不取的另一条路：把 PostgreSQL 的 `json_valid` 函数从转成 `jsonb` 改为转成 `json`。真库上试过，它收下 `\u0000`，坏的 JSON 照样拒绝，只改一个词。但它要一个“改数据”类的库版本，旧程序遇到这一类就不肯打开（`PF/persistence/schema/history/edgeDiff.ts:229-238`）；至今 30 个版本都是旧程序照样能打开的那几类，托管升级也靠这一点。为这件小事丢掉“换得回旧程序”不值得；而且那两列用 SQL 取值的照样取不出来。
3. **模型写的、页面以后会整份带回来的东西，在解析出来的时候、检查格式之前就换。** 不换的话，页面把看不见的那个字符原样送回来，被入口拒掉，而改的人删不掉它。
   - 问题：反问（`SH/clarify.ts`，含思维导图的分类）；意图的问题与资源建议（`modules/intent/application/turnEngine.ts:666`、`:684`）；开发任务的问题（`modules/development-automation/domain/agentEnvelope.ts:30`）。问题、选项与编号会存进好几处，其中 `clarify_rounds.questions_json` 不在 26 列里；一开始就换，各处存的才是同一份。
   - 设计：导入的设计文档、设计建议与视图的规划，实现阶段写回来的局限与人答的来源（`modules/development-automation/application/graph-development/{designCommands,viewPlanning,executionConsumption}.ts`）。存着的旧文字读出来时也换；对带着那个字符的旧文字作过的确认，内容变了，要重新确认一次。
   - 其余四处：搭建器写的改动清单（`modules/intent/application/turnEngine.ts`、`modules/intent/domain/storedChangeset.ts`）、运行中生成的工作流（`TE/domain/dynamicWorkflowGeneration.ts`）、记忆提炼的候选（`modules/memory/application/distill/distillerOutput.ts`）、评审给出的检查建议（`modules/memory/application/reviewCheckSources.ts`）。
     文档里 PlantUML 的源文字不在内：它按字节存（见第 5 条）；带着那个字符时，图的位置写明出错，改文档就好。
4. **交给别的程序当命令行参数的文字，在交出去之前换**：给运行时的提示词；模型写的提交说明（`git commit -m`，`modules/source-control/application/repositoryCommit.ts:267-275`、`modules/source-control/application/workspaceChangePublication.ts:565`）。不换的话，两种数据库上程序都起不来（跑过）。
5. **按字节存的不动**：端口值、文档、技能文件。脚本拿到带 NUL 的端口值时，走今天大端口值已有的办法——给文件（`AW_PORT_FILE_<NAME>`），因为环境变量装不下它（`SH/scriptNode.ts:223-239` 加一个条件）。

旧数据在 SQLite 上有两处要顾：

- 两个更新拿整行作条件，其中有说明文字（`RC/infrastructure/mcpPersistence.ts:91-108`、`pluginPersistence.ts:95-119`）。参数换过、库里没换，这样的 MCP 与插件就再也改不了。说明里有 NUL 时，这一列不放进条件；`updatedAt` 与权限版本仍在。
- 有几处拿程序写的名字去查：问题的编号、端口名（`modules/collaboration/infrastructure/humanGateOpenParticipant.ts:465`、`modules/collaboration/infrastructure/clarifyAnswerWrite.ts:38-44`、`TE/infrastructure/nodeOutputQueries.ts:48`）。名字里带旧 NUL 的行从此查不到。不处理：要名字本身带 NUL，而且那次运行正好跨过这次升级。反问也在内：升级前就在等的、编号带 NUL 的那一轮，要重新问一次（只在 SQLite 上会有；从这个版本起，编号在解析时就换过了）。

调研在仿真上试过：只做第 1 条，失败的脚本任务仍停在 `running`（记录失败的那个事件是 JSON）；做了 1 与 2，全部情形的结局与 SQLite 相同；提示词那条要 4。

## D4. 搬库

今天：搬到那一行时 `INSERT` 失败（`PF/persistence/postgresqlLogicalTarget.ts:216-232`），操作停在 `copying`，页面写 `copy-permanent` 与 `22021`；目标库已经不空，第二次开始被拒（`postgresql-target-not-empty`，`PF/persistence/postgresqlPreflight.ts:118-131`），要手工清空。

**查**：在碰目标库之前。预检与开始都查一遍：全部文本列里的 NUL；26 列里的 `\u0000` 与单独的半个字符（要认得 `\\u0000` 是无害的）。新的读操作与 `snapshot()`（`PF/persistence/sqliteLogicalSource.ts:137`）并列，在同一个 Worker 里跑，结果走它自己的回答，不走错误（错误只带一个代码与一句话）。一列 400 MB 用 0.37 秒（调研跑过）。

| 情形                   | 页面                                                                                                | 命令行                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 预检查到               | 列出表、主键、列、行数，最多先列 50 行；“开始”不可用，除非勾上“把这些字符换成 `�` 再搬（原库不动）” | 同一份清单，退出码 1；`--json` 给全部；两条出路写成可以整条照抄的命令                              |
| 开始时查到而没有选“换” | 409 `database-migration-source-text`，不建操作                                                      | 同左；`agent-workflow db migrate --to postgresql --url-env <变量名> --auto --replace-nul` 表示选了 |
| 清单里有“不能替换”的表 | 那几行写明“不能替换，要先在页面上改掉”，“开始”不可用，勾了也一样                                    | 同左                                                                                               |
| 恢复备份，或任何漏网的 | 操作失败，类别 `source-codec`（已有），代码 `source-codec-text-nul`，写出表与主键                   | 同左                                                                                               |

漏网的那道网在 `insertRows`：驱动答 `22021`、`22P05` 或 `23514` 时，在这一批里找出是哪一行。没有 CHECK、但查询时用 SQL 取值的那三列（D1 的两列与 `task_workspaces.requested_source`）数据库自己不会拒，所以有这种列的表在写之前先看一遍，一样说得出表与主键。代码里带着 `codec`，所以按已有的规则归进 `source-codec`（`SO/application/databaseMigrationRunner.ts:218-220`），不再是 `copy-permanent`。恢复备份走的是同一个函数（`SO/infrastructure/postgresqlRestoreGeneration.ts:293`），所以也说得出表与主键。恢复不给“换”的选择：先恢复到 SQLite，再搬。

**换**：在复制循环里，读出一块之后、组成一块之前（`SO/application/databaseMigrationRunner.ts:516-524`）。所以写进归档的块、收据与目标库是同一份。

- 文本列：换字符。要解析的 JSON 列：换那几个字符的写法。
- **只动 PostgreSQL 存不下的**：文本列里的原始字符，与 26 列里的写法。其余 210 个 JSON 列里的 `\u0000` 照原样搬过去，它们的摘要因此不受影响。
- **接着往下读用的是读出来的主键，不是换过的**（`:533`）。29 张表的主键里有自由文字（检视数过）；用换过的去接，会漏行，最后报“行数变了”（跑过：4 行只读到 2 行）。
- **只有登记过的表才换。** 有些文字旁边存着它的摘要，有的摘要就在同一段 JSON 里面（手工提的问题，`modules/collaboration/application/createManualQuestionOpen.ts:92-99`），从列名看不出来。所以登记一份**写死的名单**：每张能换的表写明“没有摘要依赖这段文字”或“怎样重算”；不在名单里的表有这样的行，就是上面的“不能替换”。
  不设守卫来核对名单全不全，两个理由：从这个版本起，两种数据库都不再存进新的 NUL，以后加的表里不会有；名单里漏了的表只会答“不能替换”，不会换错。没有东西核对，所以有两件事要靠写明：给已经存着的文字加摘要的人，要回来改这份名单（写进 `docs/dev-gotchas.md`）；没有页面能改的表（日志、事件、运行、操作记录）都要在名单里，名单外只许是有页面能改的，否则“要先在页面上改掉”是一条死路。
  已经查明要重算的两张：
  - `committed_events.payload_digest`：正文的 SHA-256，另有一种旧写法 `canonical-hex-v1:`（`PF/events/committed/appendShared.ts:21-31`），各按原来的写法重算。不重算，读的时候就报错（`:109-114`）。
  - `collaboration_gate_operations.request_hash`：那份请求的摘要；不重算，等着续跑的反问会被当成另一次请求（`modules/collaboration/application/clarify/autoDispatch.ts:523`）。决定类的请求存在操作记录里；`open` 类的没有存，它里面有操作记录的 SHA-256，要从这一行的列拼回来。三种 `open`（反问、评审、手工提的问题）的操作记录里各有一个摘要，量的也是这段文字，每次读都要核对（`nodeProjectionDigest`，`modules/collaboration/domain/clarifyGateOpen.ts:311-315`、`reviewGateOpen.ts:249-256`）：先重算它，再算整份记录的 SHA-256，最后算 `request_hash`（`modules/collaboration/application/prepareClarifyGateOpen.ts:337-348`、`prepareReviewGateOpen.ts:273-284`）。算法属于反问与评审模块，由它给一个函数，装配时传进来，平台层不认识它。
- 复制时逐行比过目标库里的内容（`PF/persistence/postgresqlLogicalTarget.ts:234-268`），比的是换过的那一份，所以核对得过。
- 选择与清单记在操作目录里自己的文件（`text-replacements.json`），在开始复制之前写好，断点续搬时读它。停在写好清单之前的操作（那时还没有复制过任何一行）续搬时重新查一遍：查到就照“没有选换”拒绝，要重新开始。不写进操作清单本身：它的格式是严格的，旧程序不认多出来的字段，RFC-713 对 `failure-detail.json` 定过同样的做法（`SO/domain/databaseMigration.ts:812-821`）。
- 搬完之后页面写“换了 N 行”，可以下载清单。

| 键                                      | 中文                                                                                           | English                                                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `errors.database-migration-source-text` | 有 {{count}} 行文本含有 PostgreSQL 存不下的字符（多半是看不见的 NUL），搬迁还没有开始。        | {{count}} rows hold a character that PostgreSQL cannot store (usually the invisible NUL). The move has not started. |
| `settings.database.sourceText.replace`  | 把这些字符换成 � 再搬（原库不动）                                                              | Replace these characters with � in the copy (the original database stays as it is)                                  |
| `settings.database.sourceText.fixed`    | 标着“不能替换”的行，请先在页面上改掉，再搬。                                                   | Change the rows marked “Cannot be replaced” on their page first, then move.                                         |
| `settings.database.sourceText.more`     | 只列前 50 行，全部见 `agent-workflow db preflight --to postgresql --url-env {{urlEnv}} --json` | First 50 rows; all of them with `agent-workflow db preflight --to postgresql --url-env {{urlEnv}} --json`           |

## D5. 不在里面的

- 其余 JSON 列里写成转义的半个字符（`\ud83d`）：两种引擎都当普通文字收下，读回来的也一样，不管。原文把文本列里的也算在内，实现时更正：见 D3 第 1 条。
- 库里已有的 NUL 不就地改写。已经在 PostgreSQL 上的旧行也一样：评测（`workflow_evaluations`，RFC-703）还没有随任何正式版发布，只有开发中的安装会有；`task_definitions.workgroup_config_json` 里带着它的任务，任务列表里不显示工作组的名字，别的照旧。

---

# E. 技能文件的路径

## E1. 今天

- 单机把技能存成文件，托管存成 `skill_content_entries` 的行，两边用同一套用例（`RC/application/skills/skillApplication.ts`）。文件名从 `?path=` 原样传到存储，各用各的规则：`safeJoin`（`PF/workspace/local/safePath.ts:15-44`）与 `normalizeSkillPath`（`RC/infrastructure/skills/databaseSkillTrees.ts:59-71`）。单机写和删用前者（`RC/infrastructure/local/fileSkillVersionContentStore.ts:138-152`），读用后者（`fileSkillContentReader.ts:37`），所以 `./a.md` 存得进去、读不出来。
- 重名：单机 500（`EISDIR`、`EEXIST`），托管存下两样。
- 导入压缩包、资源包、意图、融合各有自己的检查。

## E2. 规则

两个纯函数，放在 `SH/skill-path.ts`，与 `skill-md.ts` 并列，页面、格式与后端用同一份。

**`normalizeSkillFilePath(raw)`**：① `\` 换成 `/`；② 空的、含 U+0000 的、以 `/` 开头的、有一级是 `..` 的，拒绝；③ 去掉空的与 `.` 的级（所以 `./`、`//`、末尾的 `/` 都没了）；④ 结果以盘符开头的，拒绝；⑤ 有一级超过 255 字节（UTF-8）、整条超过 1,024 字节的，拒绝；⑥ 名字本身一个字不改，不动大小写、空格与编码。做两遍与做一遍相同。

**`skillPathConflict(names, path)`**：`path` 已经在里面时没有冲突（覆盖）；否则依次找：站在它上面的已有**文件**；位于它下面的已有文件；只差大小写或 Unicode 写法（先 NFC 再转小写）的已有文件；上级文件夹里只差大小写或写法的。**上级文件夹已经有正好这种写法的，不算冲突**：技能里已经有 `Docs/a.md` 与 `docs/b.md` 时，两边都还能加文件。`SKILL.md` 也算在里面。没有文件的空目录不算：单机上旧版本留下的空文件夹，清单里不再出现，删它答 404，与托管一样。

**读、写、删怎么找到文件**（只在 `skillApplication.ts` 一处，两种存储一样）：

1. 写来的名字正好等于这个技能的文件清单里的一个 → 就是它，不套规则。这是旧名字（`C:/…`、手工放的反斜杠名字、超长的名字）的出路：读得到，改了存回**原来的名字**，也删得掉。
2. 否则先归一（不合规则 422）；归一后的名字在清单里 → 就是它。
3. 都不在：读，是文件夹的照旧答 422 `skill-file-is-dir`，否则 404；写先查冲突，没有就新建；删照旧（没有这个文件而有这个文件夹时，删整个文件夹）。

回执写真正用的那个名字。清单里来的名字在单机上直接拼路径（今天恢复旧版本就是这样，`fileSkillVersionContentStore.ts:97-103`），不再经过 `safeJoin`：它拒绝 `\`，又把 `a/../b.md` 当作 `b.md`，于是旧名字列得出来、读和删不了（跑过）。`safePath.ts` 本身不动：另有三个模块用它，RFC-254 定过它继续拒绝反斜杠。

**规则只用在进来的名字上，一次，在交给存储之前**：文件接口、压缩包、资源包、意图、融合。

- 从存储里读出来的名字原样用。`writeTree` 与 `treeOfFiles` 不再归一；资源包与意图更新技能时要把已有的文件抄一遍，那两处（`RC/infrastructure/local/fileResourcePackageArtifacts.ts:260`、`fileIntentApplyArtifactOwners.ts:167`）也直接拼路径。否则一个旧名字会挡住这个技能以后的每次写入。
- `treeOfFiles` 今天在归一**之前**按 `SKILL.md` 过滤（`RC/infrastructure/skills/databaseSkillContent.ts:81-86`），归一挪到前面之后，`./SKILL.md` 不会再变成同一个键的第二行。
- 冲突在写的时候查，对着正要写的那棵树，在技能的锁里。
- **资源包在读包时查**（`RC/application/package/parse.ts`），不写进 `SH/bundle` 的格式，理由同 D2：导出用同一份格式检查自己，写进去会让带旧名字的技能、以及用到它的每个代理与工作流都导不出来（跑过：一个 294 字节的文件名，今天导得出，写进格式就 422）。`path` 与 `ref` 一起归一：`ref` 必须等于 `skills/<slug>/files/<path>` 而且指着包里的一项（`:186-205`）。
- **融合**：代理改过的那份内容在收回来时归一并检查一次，对着代理留下的整棵树（它整个换掉旧的）；出发的那个版本里原来就有的名字，彼此之间不查。把技能放进融合的工作目录时，名字照原样放；那块磁盘放不下的（`docs` 与 `docs/a.md`、300 字节的一级、macOS 上只差大小写的两个），这次融合不开始，答 422 `fusion-workspace-path-invalid`，写明是哪个文件（今天是一句系统原文，或者悄悄少一个文件）。今天它没有冲突检查，`\` 怎样处理看部署（`RC/infrastructure/local/fileSkillTreeContentStore.ts:61`；名字来自 `modules/source-control/infrastructure/local/fusionWorkspaceTree.ts:131-154`）。

## E3. 回答

| 情形                                                             | 结果（两种部署一样）                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 读、写、删 `./a.md`、`a//b.md`、`a\b.md`、`a.md/`                | 200；回答与收据写归一后的名字                                                                                                                                                                                                                                 |
| 读、写、删一个已经存着的旧名字，照原样写                         | 200；收据写那个旧名字                                                                                                                                                                                                                                         |
| `..`、开头的 `/` 或 `\`、盘符、只有点和斜杠、太长、NUL           | 422 `skill-file-path-invalid`，`details {path, reason}`，`reason` 取 `parent`、`absolute`、`drive`、`empty`、`too-long`、`nul`                                                                                                                                |
| 没有 `path`                                                      | 422 `path-required`，照旧                                                                                                                                                                                                                                     |
| 文件压着文件夹、在文件下面、在 `SKILL.md` 下面、只差大小写或编码 | 409 `skill-file-path-conflict`，`details {path, existing, kind}`                                                                                                                                                                                              |
| `SKILL.md` 的任何写法                                            | 409 `skill-md-protected`，照旧（先查它，再查冲突）。旧版本的托管部署可能在 `SKILL.md` 旁边另存了一份 `skill.md`：它在文件清单里，照原样写就能改、能删                                                                                                         |
| 目录是空的，写一个同名文件                                       | 200。单机上空目录真的在磁盘上，先删掉它再写。今天删掉里面最后一个文件，空目录会留下；改后单机上删一个文件时，把因此变空的上级文件夹一起删掉（托管本来就没有空文件夹），写之前也先删掉挡在路上的空文件夹（名字相同，或只差大小写、写法）                       |
| 文件与文件夹同名的旧数据，删这个名字                             | 先删文件，再删一次才删文件夹                                                                                                                                                                                                                                  |
| 压缩包里的 `./`                                                  | 收下；只写着根目录自己的那一项（用 `tar -a -cf x.zip .` 打出来的第一项就是 `./`）跳过。`..` 与开头的 `/` 仍拒整包 `zip-traversal`；一个文件两种写法仍是 `zip-decode-failed`                                                                                   |
| 压缩包里某个技能有不合法或冲突的名字                             | 只有它失败，预览就写明；代码是上面两个，不再是 `skill-write-failed` 加系统原文                                                                                                                                                                                |
| 资源包里同样                                                     | 422 `package-invalid`，点名；与技能已有的文件冲突是 409                                                                                                                                                                                                       |
| 导出带旧名字的技能                                               | 照旧能导出；带着旧冲突、或带着现在不合规则的旧名字（太长、以盘符开头）的，那种包导不进任何一处。`a\b.md` 与 `a/b.md` 都在时，两样在包里会是同一项：答 409 `skill-file-path-conflict`，`kind` 是 `package`，另有 `skill`（导出代理与工作流时要知道是哪个技能） |
| 意图                                                             | 草稿内部的由格式查（顺带补上长度）；与已有文件冲突是 409。升级前存下的草稿不合今天的规则时，一打开就写明原因，不能提交（只按格式查的话，它看上去是一份空的、可以提交的草稿）                                                                                  |
| 融合                                                             | 那次融合失败 `fusion-proposal-invalid`，写明是哪个文件、为什么或与谁冲突；技能不变                                                                                                                                                                            |
| 托管部署上跑一个带着旧名字技能的代理                             | 名字里有 `\`、控制字符或叫 `.crewstation` 的一级时，CrewStation 不收，那次运行起不来（本来如此）；现在写明是哪个文件                                                                                                                                          |
| 恢复旧版本                                                       | 原样恢复，旧的冲突也在                                                                                                                                                                                                                                        |

写在地址里的 NUL 先被 D2 的入口看到，答 422 `text-nul-character`，点名是哪个参数；表里的 `nul` 用在压缩包、意图与融合里来的名字上。

单机上系统的错误仍是最后一道：`EISDIR`、`EEXIST`、`ENOTDIR` 译成冲突，`ENAMETOOLONG`、`EINVAL`、`ENOENT` 译成不合法（上级文件夹刚建好，`ENOENT` 只能是名字本身放不下），那句话说的是“这块磁盘放不下”，不提规则里的两个数：放不下的原因可能是技能目录本身的长度。有的磁盘收下名字，却把文件存到别处：Windows 上 `ab:c.md` 会成为文件 `ab` 的一部分，等于悄悄丢掉。所以写完之后按名字找一遍（只差字母的编码方式算找到），找不到就用同一句话拒绝。整条取 1,024 字节：macOS 上一整条绝对路径最多就是这么长；PostgreSQL 的主键里有这一列，2,700 字节左右就存不下（真库）。

| 键                                         | 中文                                                                                                                                                                                                                           | English                                                                                                                                                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `errors.skill-file-path-invalid`           | 文件路径不合法。                                                                                                                                                                                                               | That file path is not allowed.                                                                                                                                                                                                                                       |
| `errors.skill-file-path-invalid__hint`     | 请写技能目录内、带文件名的相对路径：不能含“..”，不能以“/”或盘符开头；每一级名字最多约 85 个汉字（255 字节），整条最多约 340 个汉字（1,024 字节）。单机部署时，磁盘收的可能更短，也可能不收某些符号（Windows 上的 : ? \* 等）。 | Use a path inside the skill that ends in a file name: no "..", no leading "/" or drive letter; each name at most 255 bytes (255 plain letters), the whole path at most 1,024. The disk of a single machine may take less, and on Windows not : ? \* and some others. |
| `errors.skill-file-path-conflict`          | “{{path}}”与已有的“{{existing}}”冲突：同一个名字不能既是文件又是文件夹。                                                                                                                                                       | "{{path}}" clashes with "{{existing}}": one name cannot be both a file and a folder.                                                                                                                                                                                 |
| `errors.skill-file-path-conflict__case`    | “{{path}}”与已有的“{{existing}}”只差大小写或字符编码方式。                                                                                                                                                                     | "{{path}}" differs from "{{existing}}" only in upper/lower case or in how its letters are encoded.                                                                                                                                                                   |
| `errors.skill-file-path-conflict__package` | 技能“{{skill}}”导不出来：“{{existing}}”和“{{path}}”在配置包里会是同一个文件。先删掉其中一个。                                                                                                                                  | The skill "{{skill}}" cannot be exported: "{{existing}}" and "{{path}}" would be one file in the package. Delete one of them first.                                                                                                                                  |
| `errors.fusion-workspace-path-invalid`     | 技能里的文件“{{path}}”放不进融合用的工作目录。先删掉它，或给它换个名字，再发起融合。                                                                                                                                           | The workspace of a fusion cannot hold the skill file "{{path}}". Delete it or give it another name, then start the fusion.                                                                                                                                           |
| `errors.package-invalid`                   | 配置包不符合要求。                                                                                                                                                                                                             | The config package is not valid.                                                                                                                                                                                                                                     |
| `errors.package-invalid__hint`             | 哪里不符合，写在下面的“原始错误信息”里。                                                                                                                                                                                       | The raw error message below says what is wrong with it.                                                                                                                                                                                                              |

**页面**（`FE/components/SkillFileTree.tsx:97-107`、`FE/routes/skills.detail.tsx`）：输入时就归一并显示归一后的名字，冲突在保存之前用同样的话拦下；`a..b.md` 变得可以。

- **保存时先发全部删除，再发写入**（今天按路径排，`FE/lib/skill-composite-draft.ts:340-343`）：“删掉 `docs`，新建 `docs/a.md`”今天先发写入，会答 409；把 `Docs/` 改名为 `docs/` 也是（macOS 单机还要靠上面删空文件夹那一条：不删，磁盘上留着的是 `Docs`，新文件进了它里面，按 `docs/a.md` 读就答 404；跑过）。页面查冲突，对着的是删除之后的那棵树。
- 必须与后端同一次发布：保存时页面要求收据里的名字等于它发的那个（`skills.detail.tsx:593`），否则写成“结果未知”。
- 存着旧冲突的技能，文件与文件夹两行都要显示（今天文件夹那行盖住文件，`SkillFileTree.tsx:87`）。

调研做过原型（18 个文件，+143/−43，另三个新文件）：46 种写法里 44 种两边答得一样，剩下两种来自 macOS 的磁盘不分大小写（读 `skill.md` 会找到 `SKILL.md`；按清单找之后这两种也一样了，实现时核实）；现有 147 个用例文件里 1,608 条通过，要改的列在 [plan](./plan.md) §3。

---

# F. 共同的部分

## F1. 落位

每一件都在它自己的上下文里：A、E 在资源目录；B、C1 在记忆；C2 在任务执行，由维护 Worker 带着跑；C3 在平台配置与共享包；D 的入口在 `platform/http`、替换在 `platform/persistence`、搬库的规则在系统运维。没有新的跨模块依赖，没有偏离 RFC-294。顺带挪正的：插件身份的两份比较并成应用层一份；技能路径的两份规则并成共享包一份；任务执行里那份没有人给值的记忆预算参数删掉。

## F2. 库版本与升级

只有 B 出一个库版本（一列）。C、D 不改已有数据。

换回旧程序：

- 从今天的库一步步升上来的，旧程序仍能打开（只扩展的改动，跑过）；C 有两个例外：`scriptEnvTtlDays: 0`（见 C2 末尾）；换回时队列里还有一次没有跑的清理作业，旧程序不认它多出来的字段，那一次记为失败（`Unrecognized key: "scriptEnvironments"`），下一次照常。
- 由新版本**新建**的库（全新安装，或从 v0.19.2 及更早升上来的），旧程序不认，报 `binary-contract-mismatch`（跑过）。本仓历来如此，与本 RFC 无关；退路是升级之前留的那份备份。
- D 在 `failure-detail.json` 与 `text-replacements.json` 上，旧程序只是看不到清单。

## F3. 失败模式

| 情形                           | 结果                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| 插件来源连不上、超时、没有 npm | 422，照旧；什么都没变，装到一半的目录删掉                                                              |
| 升级与重新安装同时来           | 后一个等锁；前一个发布了，它答 409                                                                     |
| 蒸馏的编号写错                 | 候选照留，没有按钮                                                                                     |
| 记忆合计放不下                 | 按次序截断，不报错；运行记录里是截断后的清单                                                           |
| 清理脚本环境时删除失败         | 警告一行，目录留着 `.expired-` 的名字，没有人用它，下一轮再删                                          |
| 清理的同时有脚本要用           | 用到完整的，或当作没有、重新安装；例外见 C2 的“一瞬”                                                   |
| 旧页面配新后端                 | E：手输 `./a.md` 会写成“结果未知”，刷新即好。A：旧页面按“升级”得到 `already-current`，照旧显示成功提示 |
| 搬库中途停下再续               | 选择与清单在文件里，接着用同一套替换                                                                   |

## F4. 测试策略

后端用例两种引擎都跑；有页面的部分各有页面用例与一条夜跑的端到端。

**A**

| 用例                                                                                             | 要抓住的错误                       |
| ------------------------------------------------------------------------------------------------ | ---------------------------------- |
| 身份相同时升级：那一行逐字段相同，没有留下新目录，npm 只调用一次                                 | 又重装；试装的目录留下；装两遍     |
| 有新的：发布的正是比过的那一份（两次调用之间来源又变了）                                         | 解析两次                           |
| 版本号相同、提交或完整性哈希不同                                                                 | 按版本号比                         |
| 安装记录没了：升级会装，之后检查答“已知”                                                         | 不知道却说“已经是最新”             |
| 重新安装：身份相同也换新目录；入口文件被删、记录还在时能救回来                                   | 只修检查看得到的坏                 |
| 托管：那一代没有就绪、对象不见了，三种操作都不是 500                                             | 今天的 500                         |
| 失败的 npm、过期的哈希；连失败三次之后目录数目不变                                               | 写了一半；连不上网时目录越攒越多   |
| 失败时页面上有 npm 自己的那句话（替身 npm 带 `--silent` 时也不说话；夜跑用真的 npm）             | 只说失败、不说为什么               |
| 任务镜像里没有 npm、npm 不结束：422，写明是哪一种                                                | 内部错误                           |
| 页面：不检查也能重新安装；身份不明时“升级”是灰的；“已经是最新”；版本变了写出前后；文件类没有按钮 | 按钮又绑在检查上；同一件事两个按钮 |

**B**

| 用例                                                                                                                              | 要抓住的错误                   |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| 四种动作各带看过的编号：三种存下，`new` 为空                                                                                      | 编号又被丢掉                   |
| 不认识的、没看过的、没写的、带方括号的、写成数字与数组的编号                                                                      | 存了错的；丢了候选或整次蒸馏   |
| 提示词里的清单与认可的编号是同一份                                                                                                | 两份清单                       |
| 拒绝、批准、取代、编辑、移动、删除目标：编号都还在；候选的“祖先”为空                                                              | 与 `supersedes_id` 混在一起    |
| 对比框：B3 的表每行一条；取代它的那条被删掉时没有按钮；换到取代它的那条之后能取代；错误显示在框里；两个不同代理的记忆看得出是谁的 | 灰着的按钮没有理由             |
| 框开着时候选被别人改了、批准了，含队列里只剩这一条的情形                                                                          | 对着旧拷贝操作；拿自己和自己比 |
| 连接断过再接上：打开着的那条重读一次                                                                                              | 对着旧正文批准取代             |
| **从 v0.19.2 的样本升级：记忆一条不少**；从 0030 升级；恢复旧备份                                                                 | 升级报告成功而记忆全丢；库版本 |
| 夜跑：真的写一条带编号的候选，从“对比”走到“取代”（今天那条用例伪造了列表的回答，`e2e/rfc319-memory-panels.spec.ts:960-1000`）     | 接线                           |

**C**

| 用例                                                                                                                       | 要抓住的错误                       |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 旧配置：今天的样本，加一份带全部旧键的，都能读，别的字段一个不变                                                           | 升级后起不来                       |
| 预算：设置到达 OpenCode 与 Claude Code 的提示词；同一个任务两次运行之间改；0；四键的旧值；读不到配置                       | 设置仍然没有作用；一条记忆都没有   |
| 预算：接口与命令行只给一个数时被拒；没有设置过时 `config get` 打印五个数                                                   | 存下旧程序读不了的样子             |
| 五个都填 8000，正文是中文、代码、带制表符的 JSON：变量里那一段不超过 64 KiB（Windows 的上限另一条），存下的清单是截断后的  | 量的不是装进去的那一段；起不来     |
| 默认值，中等数目的记忆：提示词与今天一字不差                                                                               | 没改过设置的人看到的变了           |
| 环境：C2 的表每行一条，用真的目录                                                                                          | 删多了、删少了                     |
| 环境：把“用”插进清理的每两步之间，运行拿到的总是完整的目录                                                                 | 先读后改名的那个缺口               |
| 环境：未结束的运行用着、`lastUsedAt` 很旧（两种引擎）                                                                      | 长脚本脚下删                       |
| 环境：安装记录没了或坏了 → 下次成功，再下次不重装                                                                          | 今天的永久失败                     |
| 环境：旧版本排进队列、没有天数的清理作业：这一步什么都不删                                                                 | 当成 30 天，删掉写了 3650 的人的   |
| 环境：配置写着 10000 时清理作业照跑；自动清理工作树关着时这一步照跑；托管什么都不删                                        | 载荷的上限让整个作业停下；接错开关 |
| 环境：几次运行等着同一次安装，装的那次被取消：等着的自己装，只装一次；自己也被取消了的不装；依赖装不上时一起失败，只试一次 | 取消一个任务，另一个跟着失败       |
| `config set` 与 `PUT` 各带一个去掉的键；调用工作流的提示不再提“全局限额”                                                   | 回执不实；说明继续承诺             |

**D**

| 用例                                                                                                                                                  | 要抓住的错误                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 查找函数：嵌套、成员名、数组、第一处与全部、`near`；`\\u0000` 不算                                                                                    | 点错字段；误报                     |
| D1 表的每一行，HTTP 与 MCP，两种引擎；路径里带 NUL 时普通成员与管理员答得一样                                                                         | 有路绕过去                         |
| 启动表单的 `payload` 以文件部分与文字部分各发一次                                                                                                     | 页面真正的发法绕过检查             |
| 守卫：每个登记的路由都查；两种例外各是一份写明理由的固定名单                                                                                          | 新路由悄悄不查                     |
| 选项带 NUL 的反问：能选、能存草稿、能提交；意图的选项与建议的资源名、开发任务的问题编号、追问的上一题编号与分类各一行；在带 NUL 的原文旁边写评审意见  | 填的人删不掉的字符把他挡住         |
| 上传一个内容里有 `\u0000` 的 JSON **文件**：原样                                                                                                      | 查到了文件里                       |
| 请求体的大小限制先答；处理函数仍读得到正文；大表单只解析一次                                                                                          | 次序；正文被读掉；内存翻倍         |
| 脚本与代理的每一种输出（含切成两半的表情符号），两种引擎同一个结局                                                                                    | 停在 `running`；脚本的话丢了       |
| 守卫：要解析的 JSON 列（CHECK 与取值函数两种来源）都有登记的写入处                                                                                    | 下一列                             |
| 模型写进设计文档、设计建议、搭建器的改动、生成的工作流、记忆候选、检查建议里的 NUL：存着的换掉，页面整份送回来能保存、能确认                          | 删不掉的字符把整张页面挡住         |
| 标题里带 NUL 的 GitLab、GitHub 事件：只收一次，任务的输入里没有它                                                                                     | 由事件发起的任务不能重新启动       |
| 评测的快照里带 NUL：两种列表都正常                                                                                                                    | 整个报错；悄悄少一行               |
| 带 NUL 的提交说明能提交                                                                                                                               | 程序起不来                         |
| 带 NUL 的事件：写、重放、摘要相等                                                                                                                     | 在摘要下面换                       |
| PostgreSQL 的两条写路（事务里、单行插入）                                                                                                             | 漏了绕过去的那条                   |
| 说明里有旧 NUL 的 MCP 与插件能改、能导出                                                                                                              | 永远“被别人改过”；导不出来         |
| 搬库：文本列、复合主键、26 列里各一行，含半个字符；预检、开始时都查到；目标库仍是空的                                                                 | 搬到一半                           |
| 选“换”：全部搬完，核对通过；主键里有 NUL 的表一行不少；重放事件（两种摘要写法）、续跑等着的反问与手工问题都成功；中途停下再续结果相同；原库逐字节不变 | 摘要没有重算；漏行；续搬时忘了选择 |
| 名单外的表里有这样的行：清单写“不能替换”，勾了也不开始                                                                                                | 换了文字、摘要对不上，搬完才发现   |
| 预检之后才写进来的行、恢复备份：文本列、有 CHECK 的 JSON 列、没有 CHECK 的 JSON 列各一行，都说得出表与主键                                            | 悄悄收下，以后查询整个报错         |
| 停在写好清单之前的操作续搬                                                                                                                            | 一行都没换就开始复制               |

**E**

| 用例                                                                                                                               | 要抓住的错误                           |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 规则的表（调研的 46 种写法），加“两遍等于一遍”，加两条长度的边界                                                                   | 某一处又长出自己的规则                 |
| 同一张表经用例层跑两种存储，互相比                                                                                                 | 两种部署走散                           |
| 一种写法写，另一种读与删                                                                                                           | 今天的 422                             |
| 重名与只差大小写：两种存储、两种引擎，拒绝后树没有变；已有 `Docs/` 与 `docs/` 时两边都能加                                         | 写了一半；系统原文；拒得过宽           |
| 预先放好旧冲突、超长名、`C:/d.md`、`a\b.md`：能读、能改（存回原名）、能逐个删；别的文件能写，能恢复，能导出，能用资源包与意图更新  | 旧名字挡住整个技能；改一次多出一个文件 |
| 同一项的两个名字（`a\b.md` 与 `a/b.md`）：导出技能与用到它的代理都写明是哪两个，删掉一个就能导出；1,024 字节的路径进得了包、出得来 | 一句 500；自己导出的包自己不认         |
| 旧版本留下的空文件夹：不在清单里，删它答 404，不挡新文件                                                                           | 两种部署走散                           |
| 融合：旧名字照原样进工作目录；放不下的写明是哪个文件，不留下目录；托管运行写明 CrewStation 不收的是哪个文件                        | 系统原文；悄悄少一个文件               |
| 升级前存下的、不合今天规则的草稿：打开就写明原因                                                                                   | 看上去是一份可以提交的空草稿           |
| 删到空的文件夹，再写同名文件（真的目录）                                                                                           | `EISDIR`                               |
| 压缩包：一个坏技能旁边一个好的；`Docs/a.md` 与 `docs/A.md` 点名拒绝；真的用 `tar -a -cf x.zip .` 打的包                            | 整包拒绝；悄悄丢文件                   |
| 资源包：`path` 写成 `./a.md`、`ref` 相应；一个坏名字                                                                               | 对不上 `ref`                           |
| 融合：代理留下 `Docs/a.md` 与 `docs/A.md`；基线里本来就有的旧冲突不算                                                              | 从融合绕过规则                         |
| macOS 单机：删掉 `Docs/a.md`、写 `docs/a.md`，清单、读与回执都是 `docs/a.md`；删掉文件夹里最后一个文件，文件夹也没了               | 磁盘上还是旧的大小写                   |
| 页面：手输 `./a.md` 存的是归一后的名字；冲突在保存前拦下；先删后写；旧冲突的两行都看得见                                           | “结果未知”；页面上没有冲突、保存却 409 |
| 意图：先查 `SKILL.md`，再查冲突；超长文件名                                                                                        | 两种部署答得不同                       |

## F5. 设计门

2026-12-25～26，两份只读检视（A、B、C 与计划一份，D、E 一份），都用真的程序跑过；D、E 那份也在真的 PostgreSQL 17.12 上跑过，A、B、C 那份只跑了 SQLite，PostgreSQL 上只读了源码。共 3 条 P1、14 条 P2、29 条 P3。要紧的几条又在源码里核对了一遍，没有一条不成立；都已折入。改动了做法的：

| 意见                                                                 | 折在                                     |
| -------------------------------------------------------------------- | ---------------------------------------- |
| 加了新列，从 v0.19.2 及更早升级会丢掉全部记忆，而且报告成功          | B2                                       |
| 页面真正的启动表单绕过入口的检查                                     | D2                                       |
| 程序写的文字经页面带回来时被拒，填的人没有办法                       | D2 的第二种例外、D3 第 3 条              |
| 脚本环境“先读后改名”有缺口                                           | C2，次序倒过来                           |
| 预算的四个数若变成可选，会存下旧程序读不了的配置                     | C1，四个照旧必填                         |
| 半个表情符号与 NUL 同样坏；另有两列靠 SQL 取值                       | D1，“要解析的 JSON 列”从 24 列扩成 26 列 |
| 哪些表带摘要，从表结构推不出来                                       | D4，改成写死的名单，名单外不换           |
| 旧名字在单机上读不到、改了会多出一个文件；一个旧名字会挡住导出与更新 | E2，按清单里的名字找                     |
| 融合没有放进规则；页面的保存次序会撞上新规则                         | E2、E3                                   |

改完之后，2026-12-26 又请人各复看了一遍改过的文字（只读）：没有 P1，4 条 P2、15 条 P3，都已折入。改动了做法的：意图与开发任务里的问题也在解析时换、带回来时照收（D2、D3）；中间件那条登记路也查路径与查询参数（D2）；单机删文件时一起删掉变空的文件夹（E2）；队列空了，对比框照样留着（B3）。

有两处没有照检视的写法：

- 整条路径的上限，检视建议 2,000 字节，这里取 1,024：再长的名字在 macOS 上本来就写不进去，两种部署要答得一样。
- 摘要的名单，检视建议用守卫要求每一张有文字的表都登记；这里不设守卫：名单只管旧数据，以后加的表里不会有 NUL（D4）。

## F6. 实现门

2026-12-28～29，四位独立的只读检视人，只审功能，看的是写完全部代码与用例之后的版本（本地提交，`main` 上没有它的编号）。各自真的跑过程序，也在代码里种错、看用例发现得了几个。

| 检视的部分       | 结论     | 必须改 | 应该改 | 小处 | 种下的错 | 用例发现的 |
| ---------------- | -------- | ------ | ------ | ---- | -------- | ---------- |
| A、B 插件与记忆  | 改后通过 | 1      | 3      | 4    | 48       | 42         |
| C 没有作用的设置 | 通过     | 0      | 5      | 10   | 32       | 26         |
| D NUL            | 改后通过 | 2      | 3      | 6    | 62       | 60         |
| E 技能文件的路径 | 改后通过 | 1      | 5      | 8    | 62       | 57         |

**必须改的四条，都改了：**

- 装插件失败时，页面写不出原因：给 npm 的参数里有 `--silent`，真的 npm 带上它一个字都不说（AC-A3）。替身 npm 照样说话，所以用例没有发现。改为 `--loglevel=error`，替身带 `--silent` 时也不说话；夜跑的 RES-33 另加一步，用真的 npm 走一次失败。
- 模型写进设计文档里的 NUL，页面整份送回来时被入口拒掉，那份设计从此改不了、也确认不了。改为解析出来就换（D3 第 3 条）。
- 恢复到 PostgreSQL 的备份里有一条带这种字符的评测时，恢复报告成功，“关联评测”却从此整个报错。改为写之前先看没有 CHECK 的三列（D4）。
- `a\b.md` 与 `a/b.md` 都在的技能导不出来，只答一句 500；把它自己导出的包再导进来，就会变成这样。改为写明是哪两个（E3）。

**应该改的十六条，都改了**：六条是补用例（种下而没有被发现的错），十条改了产品或说明：连接断过再接上时对比框重读；认不出已装的插件时两种可能都写明；几次运行等同一套依赖时，取消一个不再连累别的（C2）；记忆预算那段说明；搭建器的改动、生成的工作流、记忆候选与检查建议里的 NUL；页面与命令行给出可以整条照抄的命令；融合与托管运行写明是哪个文件（E2、E3）；1,024 字节的路径进得了资源包；`docs/skill.md` 关于 NUL 的那句。

**小处**：大多改了，写在上面各节里。没有改的：

- 环境记着的“上次使用”在将来（机器的时钟曾经走快过）时，要等到那个时候才删。
- “旧程序打得开新的配置文件”没有自动的用例，只人工核对过两次。
- 由事件发起的任务“重新开始”、把检查建议收进检查规则、改文档里的 PlantUML 源文字：这几处把程序写的旧文字带回来，带着 NUL 时会被拒，但都能在那一页改掉。
- 单机接管了托管库里按行存的技能时，在改过它的一个文件之前，用到它的代理都起不来；“用 AI 写”带着文件与文件夹同名的旧技能时，只有一句系统原文；导入压缩包时，单个技能的错误是代码加英文。三条都比本 RFC 早，登记在 `docs/audit-backlog.md`。

检视人没有核对的：Windows。文件名里只有 Windows 放不下的写法（`a:b.md`、`?`、末尾的点）规则没有管。后来补上：规则照旧收下它们（Linux、macOS 与托管都放得下），由磁盘那一道拒绝（E3“写完之后按名字找一遍”）；`rfc746-skill-names-on-this-disk.test.ts` 进了 `windows-platform` 的名单，在真的 Windows 上核对“要么照原名存着，要么拒绝，别的文件不动”。
