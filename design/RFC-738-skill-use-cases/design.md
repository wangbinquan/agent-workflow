# RFC-738 设计：技能的用例归 application，`infrastructure/legacy/` 删除

产品视角见 [proposal.md](./proposal.md)，任务见 [plan.md](./plan.md)。路径省略 `packages/backend/src/`；`RC/` 是 `modules/resource-catalog/`。

## 0. 裁定（按用户 2026-12-04 授权，可推翻）

1. **一个 RFC，七个提交，一次推送**。唯一干净的切口在“规则归位、改名、删缺省”与“用例进 application”之间；只上前半，换来的是同一堆代码换了目录，用例仍在 infrastructure。
2. **用例进 application，规则进 domain，恢复一族留在 infrastructure**。恢复一族由启动步与作业驱动，对账 R39 已裁定为恢复协议；其中不做 IO 的判据按同一条裁定“随触及它们的后继进 domain”，本 RFC 就是那个后继。
3. **内容存储整个传**。`SkillContentBinding` 是唯一的入参，种类（本机文件或数据库字节）是它声明的成员。凡是“没给就用本机的”都删掉；需要按记录的种类挑存储的恢复，写成明确的两支。
4. **写入场景不重写**。`skillAtomicApply.ts` 与唯一写入参与者（RFC-401）就是写入端口的实现；端口只说要做的事，不带事务、不带来源字段。
5. **每件事只读一次**。进了 application，前一步读到的行可以往下传；去掉的语句逐条列在 §4.3，对照里只许少这些。
6. **测试接缝全部离开生产代码**。它们标的故障点都紧挨着某一次内容存储的调用，用例包一层存储就能落在同一点（§8）。
7. **先录对照再动手**。仓里 14 份预言没有一份覆盖技能的建、存、删、版本、导入与启动。
8. **平铺的技能文件一起进 `infrastructure/skills/`**（`CLAUDE.md` D18：同域互引满五个就进同名子目录，随该域下一个 RFC 迁）。只改路径，单独一个提交，放在最后。
9. **旧记录的两套处理照旧**：旧 `skill_operations` 的恢复，旧 Intent 记录的前滚。退役条件写在 `RC/composition/intentApply.ts`，要用户判断。

## 1. 怎么量的

- 基线是 RFC-737 落地之后的代码，外加两笔单独的修复（托管部署删技能文件；读不到旧内容时保存不再把没带的部分写空）。
- 目录与行数：`wc -l RC/infrastructure/legacy/*.ts`，21 个文件，3,808 行。
- 谁在用：按 import 数，目录外 38 个生产文件（都在 resource-catalog 里）、128 个后端测试文件；另有 14 个测试只写了路径，10 个（含一个前端的）用拼出来的路径读它，按路径搜会漏。
- 缺省：在 `modules/resource-catalog` 里搜 `?? createFile`，包括 `??` 之后换行的写法，技能存储共 19 处；写法不同、意思相同的另有 4 处（§5.3）。
- 一次保存读几次技能行：沿调用链数，应用层 1 次、用例 5 次、写入场景 2 次、写入参与者 2 次、写完回头读 1 次、最后再读正文 2 次，共 13 次。录下的对照会给出准确的语句清单，以它为准。

## 2. 规则进 domain

| 新文件（`RC/domain/skills/`）   | 内容                                                                                          | 从哪来                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `skillToken.ts`                 | 令牌的编码、解析、转成提交时要核对的三个值、比对                                              | `legacy/skillToken.ts` 与 `application/skills/skillToken.ts` 两份编码合成一份                    |
| `skillMarkdown.ts`              | SKILL.md 的渲染与“解析等价时保留旧字节”、声明的描述、解析成页面要的视图、保存时补全没带的部分 | `infrastructure/skillMarkdown.ts`；`skill.ts`、`skillVersion.ts` 里各写一遍的解析                |
| `skillTreeDiff.ts`              | 两棵文件树的统一 diff；条目类型随迁                                                           | `skillVersion.ts`、`application/skills/textView.ts`                                              |
| `skillTreeDigest.ts`            | 树的摘要算法                                                                                  | `skillHash.ts` 的 `digestSortedTree`                                                             |
| `skillBootAvailability.ts`      | 一次会话里“哪些技能已复核”的集合与两条判据                                                    | `skillBootVerify.ts`                                                                             |
| `skillVersionHistory.ts`        | “版本历史是完整的 1 到 n，每版都有哈希”                                                       | `skillBootVerify.ts` 的 `inspectManagedSnapshot`                                                 |
| `skillOperationRecovery.ts`     | 旧操作的种类与阶段、退回还是前滚、记录里的标识、与现有的行对不对得上、推进版本的恢复前核对    | `skillOpRecovery.ts`、`skillIdentityPaths.ts`、`skillCatalogBootAdapter.ts`、`skillVersionOp.ts` |
| `skillVersionCommit.ts`（移入） | 已有的提交规则                                                                                | `domain/skillVersionCommit.ts`                                                                   |

两处要说明：

- **旧操作与现有的行**。今天启动适配器在一个循环里读行、判定、问盘上的证据，交错着做。拆成四段，每段判完才往下读：
  1. 读行之前：`migrate` 一律抛；解不出标识、带着旧名字的抛（已提交的删除除外）；不是退回也不是前滚的跳过。
  2. 读技能行之后：已提交的删除要求这一行不在、有备份，然后要盘上的证据，不读版本行；其余种类要求这一行在、行上的路径解得出。
  3. 读版本行之后：各版的路径解得出，再按种类核对就绪、版本号与哈希。
  4. 问盘：删除确实已经提交，或新建确实已经发布。

  前三段是 domain 的函数，抛的还是今天那几个错；读行、算路径（`skillRowPath` 留在 infrastructure，算好了交进去）与问盘是适配器的事。

- **解析成视图**。读正文与读某一版各写了一遍，对“frontmatter 里没有描述”的处理不同：前者退到数据库里的描述，后者用空串。合成一个函数，缺的描述答 `null`，由两个用例各自补。

`domain` 用到的 `yaml` 与 `diff` 两个包是纯计算；平台的 `parseFrontmatter` 在 `platform/content/`，总纲 §3 允许 domain 取。

## 3. 端口

### 3.1 行：`SkillRowReads`

取代今天的 `SkillRepository`（它的 14 个方法是整段用例，不是仓储）。

```ts
export interface SkillRowReads {
  /** Published skills this process may hand out: oldest first, then by name and id. */
  list(): Promise<readonly Skill[]>
  /** One of them, by the same two conditions. */
  get(skillId: string): Promise<Skill | null>
  /** What a precondition token and a deletion are checked against, read at once; whatever the boot check says. */
  snapshot(skillId: string): Promise<SkillRowSnapshot | null>
  /** Whether the owner already has a skill of this name, published or not. */
  nameTaken(ownerUserId: string | null, name: string): Promise<boolean>
  /** Every version of the skill, in no particular order. */
  versions(skill: Pick<Skill, 'id' | 'name'>): Promise<readonly SkillVersion[]>
  /** Import targets carrying one of these names, whoever owns them. */
  importTargets(names: readonly string[]): Promise<readonly SkillImportTarget[]>
  importTarget(skillId: string): Promise<SkillImportTarget | null>
}

export interface SkillRowSnapshot {
  readonly id: string
  readonly contentVersion: number
  readonly metaRevision: number
  readonly description: string
  readonly ownerUserId: string | null
  readonly aclRevision: number
}
```

- `snapshot` 合并今天四条“按 id 取几列”的语句：保存前比对令牌、读正文后签令牌、写完后签令牌、删除前比对。四条各取各的列，来源是同一行。写完后签令牌的那条今天多一个“已就绪”的条件；同一个请求开头已经按这个条件取过它，而今天没有任何代码把一个就绪的技能改回未就绪，所以条件去掉后答的一样。
- 读正文的应答与令牌里的 `contentVersion` 仍取读内容用的那一行，`snapshot` 只供 `metaRevision` 与缺描述时的退路：令牌里的版本号要与页面拿到的正文是同一版。
- `SkillImportTarget` 就是今天的九列，`reservationState` 与 `versionState` 换成一个 `available`：能不能用由仓储答，application 不碰数据库句柄上的会话状态。
- 还有两处拿旧仓储读一行的改用 `get`：资源包读技能树（`packageSkillTree.ts`）、技能授权的 `load`（`RC/composition/skillOperations.ts`）。
- 三种“可用”的口径不变：列表与详情看“已就绪且本次启动已复核”；`snapshot` 与 `versions` 不看；导入目标自带答案。

**谁引用它**不进这个端口：删除在取锁之前问一次，直接收现成的 `AgentSkillReferenceLookup`（`RC/application/ports/referenceLookup.ts`，MCP 与插件的用例也是先问再写）。提交事务里再查的那一次照旧。`legacy/skillReferenceGuard.ts` 只把查询结果转成数组，删掉。

### 3.2 现行的文件：`SkillLiveFiles`

```ts
/** The live tree as file writes address it: under each store's own rules for a path. */
export interface SkillLiveFiles {
  /** Whether it has this file or directory. */
  has(skillId: string, path: string): boolean | Promise<boolean>
  /**
   * Whether the path is SKILL.md under another name (a link, or a file system that folds case). A path the store would
   * refuse is not: `has` and the write that follows are the ones to refuse it.
   */
  isMain(skillId: string, path: string): boolean | Promise<boolean>
}
```

`has` 是刚修的缺陷在版本内容存储上加的 `liveHas`，移到这里：问它的用例不该因此拿到整个会写内容的存储。`isMain` 是用例里最后一处直接碰盘的判断。本机一份实现照搬今天的两步（真实路径相同，或同一个设备与 inode）；数据库里没有别名，恒答否。词法判断（`isProtectedSkillMainFile`，前后端共用）留在用例里，排在它前面。

### 3.3 写：`SkillWriteStore`

```ts
export interface SkillWriteStore {
  /** Version 1; answers the new skill's id. */
  create(input: SkillCreateRequest): Promise<string>
  /** The next version, unless the content is what the live tree already holds. */
  advance(input: SkillAdvanceRequest): Promise<void>
  /** A new version with an earlier one's content. Which fused memories that takes back is decided in the same transaction. */
  restore(input: SkillRestoreRequest): Promise<{
    readonly versionIndex: number
    readonly unfusedMemoryIds: readonly string[]
  }>
  /** The agents that refer to the skill at the moment it would go; none: it is gone. */
  delete(input: SkillDeleteRequest): Promise<readonly ReferencingResource[]>
}

export interface SkillCreateRequest {
  readonly name: string
  readonly description: string
  readonly ownerUserId: string | null
  readonly authorUserId: string | null
  readonly initial: SkillInitialContent
}
/** A save, a file written or deleted, an import over an existing skill: the version list calls all of them edits. */
export interface SkillAdvanceRequest {
  readonly skillId: string
  readonly change: SkillVersionContentChange
  /** Left out: the skill keeps the description it has. */
  readonly description?: string
  readonly authorUserId: string | null
  readonly fence: SkillVersionCompositeExpectation
}
export interface SkillRestoreRequest {
  readonly skillId: string
  readonly version: number
  /** What the version list says about it. */
  readonly summary: string
  readonly authorUserId: string | null
  /** What the restored SKILL.md declares, empty when it declares none; it becomes the skill's description. */
  readonly description: string
  readonly fence: SkillVersionCompositeExpectation
}
export interface SkillDeleteRequest {
  readonly skillId: string
  readonly fence: SkillVersionCompositeExpectation
}
```

- 后三个请求都带 `fence`：现成的 `SkillVersionCompositeExpectation`（六个可选的期望值）。今天在用例、压缩包导入与融合里各写一遍的“有就展开、没有就不写”随之消失：没有给的成员就是 `undefined`，判定函数本来就跳过它。
- 写入场景上没人用的四样一起删掉：新建请求的 `id`，依赖里的 `id` 与 `log`，返回的 `activeJournalIds`。`now` 留着，它是时钟，不是接缝。
- 实现 `infrastructure/skills/skillWriteStore.ts` 在装配时造一份写入场景。今天每次调用现造一份；场景里跨调用的状态只有按记录编号自己清理的内存表。
- 删除把“提交时仍被引用”作为返回值交回，照 MCP 的做法（`application/mcps/ports.ts`），`SkillDeleteReferencedError` 不出 infrastructure。场景先补偿完（内容移回、锁释放）再答，次序不变。
- 恢复旧版时退回哪些记忆，由 knowledge-evolution 的协调器在提交事务里定；绑定留在 infrastructure，编号用 `=` 整个赋值：事务重放会重来一遍。
- 融合推进版本带自己的事务内检查，仍直接用写入场景（infrastructure 内部），不经这个端口。

### 3.4 访问：`SkillAccessPort` 加三个方法

`canEdit`（答布尔，压缩包导入对每个目标问一次）、`writableIds`（我有写授权的技能编号，预览时取一次）、`discloseReferences`（按调用者看得见的范围列出引用者）。三个都是今天用例里直接按数据库取的，规则本身不动。`canView` 今天只收 `Skill`，导入目标不是，入参放宽成授权用得到的那几列。

### 3.5 内容

`SkillContentBinding` 加两个成员：`contentKind`（必填；今天夹带在托管的版本存储上，用类型断言读出来，读不到就当本机文件）与 `liveFiles`。`rootReference` 删掉：托管部署的内容不在任何目录里，它答的只是个名字；真要家目录的地方由装配直接给（§5.2）。技能的用例不再有 `appHome`。

## 4. 用例

### 4.1 文件（`RC/application/skills/`）

| 文件                     | 内容                                                                             |
| ------------------------ | -------------------------------------------------------------------------------- |
| `skillApplication.ts`    | 入口：解析请求、查可见与可改、调下面几个（今天就在这里，仓储换成用例）           |
| `skillContentQueries.ts` | 读正文（含令牌）、列文件、读文件                                                 |
| `skillWrites.ts`         | 建、存、写文件、删文件、删除。五个操作共用“核对令牌、合并、推进”，放在一起好对照 |
| `skillVersions.ts`       | 列版本、读版本、比较、恢复旧版                                                   |
| `skillZipPreview.ts`     | 解包、每个候选能覆盖谁                                                           |
| `skillZipCommit.ts`      | 逐个候选新建、改名新建、覆盖或跳过                                               |
| `skillZipImport.ts`      | 解 base64，调上面两个；`SkillZipImportPort` 消失                                 |
| `ports.ts`               | §3 的端口                                                                        |

### 4.2 检查的次序（照今天，不变）

| 操作     | 次序                                                                                                                                                                                                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新建     | 请求体（422 `skill-invalid`）→ 归属人与操作者一致（422 `resource-owner-mismatch`）→ 名字没被占（409 `skill-name-in-use`）→ 写入；提交事务里再查一次名字 → 读回                                                                                                                                                      |
| 保存     | 请求体（422 `skill-content-invalid`）→ 看得见（404）→ 改得动（403）→ 令牌能解析（422 `skill-token-invalid`）→ 令牌与现行一致（409 `resource-operation-stale`）→ 读旧正文（只有 `skill-md-missing` 算空）→ 合并、渲染 → 推进；提交事务里再核对令牌与归属人 → 读回                                                    |
| 写文件   | 有路径（422 `path-required`）→ 请求体（422 `skill-file-invalid`）→ 看得见 → 改得动 → 不是 SKILL.md（409 `skill-md-protected`：先词法，再问 `isMain`）→ 令牌能解析 → 推进（路径不合法时由内容存储答，两种部署的错误码今天就不同）→ 签新令牌                                                                          |
| 删文件   | 看得见 → 改得动 → 有路径 → 请求体是 JSON（422 `invalid-json`）→ 确认的文字（`delete-confirm-*`）→ 不是 SKILL.md → 文件在（404 `skill-file-not-found`；路径不合法由内容存储答）→ 令牌能解析 → 推进 → 签新令牌                                                                                                        |
| 删除     | 看得见 → 管得了（403）→ 请求体是 JSON → 确认的文字 → 请求体（422 `skill-delete-invalid`）→ 令牌能解析 → 五个值与现行一致（409）→ 没有代理引用（409 `skill-in-use`）→ 取锁的事务里再比五个值 → 提交的事务里再比、再查引用                                                                                            |
| 恢复旧版 | 请求体（422 `skill-restore-invalid`）→ 看得见 → 改得动 → 版本号合法（422 `skill-version-invalid`）→ 有这一版（404 `skill-version-not-found`）→ 令牌能解析 → 读旧版内容 → 推进；带事务内的一步，所以不在取锁之前比版本号 → 读回新版本行 → 签新令牌                                                                   |
| 比较     | 看得见 → `from`、`to` 合法 → 有 `from` → 有 `to` → 读两棵树（先 `from`）                                                                                                                                                                                                                                            |
| 读正文   | 看得见 → 读内容（404 `skill-md-missing`）→ 签令牌；行已经不在了，答 409 `skill-changed`                                                                                                                                                                                                                             |
| 列文件   | 看得见 → 列                                                                                                                                                                                                                                                                                                         |
| 读文件   | 看得见 → 有路径（422 `path-required`；与写文件相反，先看得见再查路径）→ 读（404 `skill-file-not-found`；路径不合法由内容存储答）                                                                                                                                                                                    |
| 列版本   | 看得见 → 按版本号从大到小                                                                                                                                                                                                                                                                                           |
| 读某一版 | 看得见 → 版本号合法（422 `skill-version-invalid`）→ 有这一版（404 `skill-version-not-found`）→ 读；这一版没有 SKILL.md，正文答空                                                                                                                                                                                    |
| 导入预览 | 解 base64（`zip-limit-exceeded`、`zip-decode-failed`）→ 解包 → 按名字取目标 → 取我有写授权的技能 → 每个候选：可用且改得动的目标，先按归属人、再按编号排                                                                                                                                                             |
| 导入提交 | 解 base64 → 解包 → 每个候选：没有决定或选了跳过 → 目标名合法（`skill-name-invalid`）→ 本批没有别的候选用过它（`skill-rename-conflict`）→ 覆盖：目标在、看得见、改得动（`skill-overwrite-forbidden`）、可用、与预览时一致（`resource-operation-stale`）；新建：自己名下没有这个名字（`skill-rename-conflict`）→ 写入 |

两处都要读旧的 SKILL.md，读不出时的规矩不同。保存只把 `skill-md-missing` 当成空，别的错误原样抛出：没带的部分要从旧文件里补，当成空就写没了。压缩包覆盖把任何错误都当成没有：整份内容都由压缩包给，旧文件只用来保留字节，读不出来也照样覆盖。

容易丢的细节，各有用例：名字只在写入成功之后才算“本批用过”；覆盖成功后再读这个技能，读不到时哪个名单都不出现；请求里点名了压缩包中没有的候选，最后补进跳过名单；逐候选的失败记一条错误日志；覆盖的目标不在与看不见，答同一个码、同一句话。

### 4.3 少掉的语句

对照（§11.1）里只许出现这些差别：

| 操作                             | 从前                                                                                             | 之后                                                                                             | 少掉                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| 读正文、列文件、读文件           | 应用层读一次技能，用例又读一次                                                                   | 用应用层读到的                                                                                   | 一条按 id 取技能                                                                              |
| 列版本、读版本、比较             | 应用层读一次，用例按 id 再取一次；比较时把全部版本行取两遍                                       | 用应用层读到的；版本行取一遍                                                                     | 一条按 id 取技能；比较再少一条版本行                                                          |
| 保存                             | 应用层 1 次，用例 5 次，写完回头读 1 次加一次全部版本行；旧的 SKILL.md 读两遍                    | 应用层 1 次、`snapshot` 1 次，旧的 SKILL.md 读一遍；最后照旧读回（技能行、SKILL.md、`snapshot`） | 五条技能行、一条版本行、一次读 SKILL.md（本机一条语句：在哪；托管三条：在哪、有没有、整棵树） |
| 写文件、删文件                   | 应用层 1 次，用例 1 次，写完回头读技能行与全部版本行（没人用）                                   | 应用层 1 次                                                                                      | 两条技能行、一条版本行                                                                        |
| 恢复旧版                         | 应用层 1 次，用例 1 次，写完回头读技能行与全部版本行                                             | 应用层 1 次；写完只读版本行                                                                      | 两条技能行                                                                                    |
| 删除                             | 应用层 1 次，用例 1 次，再取五列；查引用                                                         | 应用层 1 次、`snapshot` 1 次；取锁之前照旧查一次引用                                             | 一条技能行                                                                                    |
| 压缩包覆盖                       | 旧正文总用本机的读取器读，托管上它把“有没有这棵树”问两遍；写完回头读技能行与全部版本行（没人用） | 旧正文用选定的读取器读；写完不读                                                                 | 一条技能行、一条版本行；托管再少一条“有没有这棵树”                                            |
| 保存、读正文、签令牌、删除前比对 | 四种列                                                                                           | `snapshot` 的一种列                                                                              | 不少，语句的列不同                                                                            |

内容存储的调用记录随之有四处变化，比对脚本要认得：保存少一次 `content.readMain`；压缩包覆盖读旧正文从前绕开绑定，之后出现一次 `content.readMain`；删文件的 `versionContent.liveHas` 改名 `liveFiles.has`；写文件、删文件新出现 `liveFiles.isMain`。

删除的记录里另有一处只是录法的差别：本机删除存储从前在 `plan`、`rollback` 里又调了一次自己的工厂做出来的存储，录制工具盯着工厂，于是同一步记成里外两条；之后它直接调自己的函数，只剩一条。做的事一样。

写入场景、写入参与者、锁、日志里的语句一条不动。写入参与者在提交事务里的核对一次不少，它们是正确性所在；去掉的都是取锁之前的重复读，或写完之后没人用的读。

### 4.4 旧的 SKILL.md 解两遍码

保存时旧文件只读一次，同一份字节解成两种文字，用处不同：

- **没带的部分**取自页面看到的那份视图，按各存储自己的规则解码（托管去掉 BOM，本机留着），与今天相同。
- **保留旧字节**比的是字节，所以交给 `renderSkillMarkdown` 的 `previous` 一律保留 BOM（`decodeSkillText`）。压缩包覆盖也是。

今天托管的 `previous` 也去掉了 BOM，于是带 BOM 的旧正文在内容没改时也多出一个版本（proposal §4）。反过来，若合并也用保留 BOM 的那一份，`parseFrontmatter` 不认带 BOM 的开头，托管上这次没带的 frontmatter 会被写没。

## 5. 内容的选择

### 5.1 整个传

`composeSkillCatalog`、`composeSkillCatalogBoot`、融合推进版本与写入场景都收一个 `SkillContentBinding`；`selectSkillContentDependencies` 与 `skillApplyContentFor` 随之删除。内容存储的六个可选成员、种类的断言、`SkillFsOptions` 一族选项类型一起消失。

### 5.2 恢复按记录的种类挑

一条写入记录写明它的内容在哪里（本机文件或数据库字节）。`skillContentOfKind(db, appHome)` 按种类答一个完整的绑定，两支各自写明，维护作业用它。启动恢复用装配选定的绑定处理自己这一种，另一种同样从 `skillContentOfKind` 取，家目录由守护进程交给它，不从绑定里问：托管部署的内容不在任何目录里，它的绑定答不出家目录。资源包与 Intent 的写入从暂存的应答里取种类，应答类型上它是必有的；从前写成可选，取用处再补一个“本机文件”。今天启动恢复把选定的三个存储（删除、新建、版本恢复）盖在两种之上；只有“本机部署里出现数据库字节的写入记录”或反过来才会有差别，而一个部署只写自己这一种。

### 5.3 删掉的缺省

| 处                                                                                                                                                              | 生产                                                                                           | 做法                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `skillVersion.ts` 三处版本读取、一处现行自愈；`skillBootVerify.ts`；`skillDeleteOp.ts` 两处；`skillVersionOp.ts`；`skillCatalogBootAdapter.ts` 五处（共 13 处） | 总是给                                                                                         | 改必填                                                                                                                   |
| `skill.ts` 的正文读取器                                                                                                                                         | 压缩包导入不给，真的在用本机的                                                                 | 由装配交选定的                                                                                                           |
| `skillVersion.ts` 的旧 Intent 记录前滚                                                                                                                          | 从来不给                                                                                       | 只会是单机的旧记录，用到的只有“把暂存换成现行”一步：本机版本存储把这一步拿出来作函数，前滚直接调它，不再挑存储           |
| `skillApplyContent.ts` 四处                                                                                                                                     | 恢复的本机一支靠它                                                                             | 由 §5.2 的两支取代                                                                                                       |
| `packageSkillTree.ts` 的参数缺省                                                                                                                                | 总是给                                                                                         | 改必填                                                                                                                   |
| `skillReserveOp.ts` 的“没给就自己删目录”                                                                                                                        | 总是给；按旧名字找目录的那一支前面已经先抛了错                                                 | 改必填，删掉走不到的一支                                                                                                 |
| 九个本机工厂的可选 `db`                                                                                                                                         | 三处不给：命令行的资源包导出（§9）；上一行的旧 Intent 前滚；删除存储拿不带 `db` 的那一半当基底 | 改必填。删除存储不带 `db` 的一支随之删掉，只留两步作函数：算路径，按整个根目录退回（旧记录没有写明移走了哪些目录时要用） |
| 本机版本存储的回调参数                                                                                                                                          | 从来不给                                                                                       | 删掉；用例用 §8 的替身                                                                                                   |

## 6. 恢复一族

| 今天（`legacy/`）                                                                  | 之后                                                                                          |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `skillOperations.ts` 的上锁、放锁、孤儿锁                                          | `infrastructure/skills/skillLocks.ts`：今天每次写入都在用                                     |
| `skillOperations.ts` 的推进、完成、作废、列出                                      | `infrastructure/skills/skillOperationLog.ts`：只有恢复旧记录才用                              |
| `skillOpRecoveryDriver.ts`                                                         | `infrastructure/skills/skillOperationRecovery.ts`                                             |
| `skillOpRegistry.ts`、`skillDeleteOp.ts`、`skillReserveOp.ts`、`skillVersionOp.ts` | `infrastructure/skills/skillOperationHandlers.ts`                                             |
| `skillBootVerify.ts` 的会话集合与挂载                                              | 集合进 domain；挂到数据库句柄上的一段 `infrastructure/skills/skillBootAvailability.ts`        |
| `skillBootVerify.ts` 的快照复核                                                    | `infrastructure/skills/skillBootReverify.ts`                                                  |
| `skillVersion.ts` 的 `reconcileSkillLiveFiles`                                     | `infrastructure/skills/skillLiveReconciliation.ts`                                            |
| `skillVersion.ts` 的 `publishStagedSkillVersion`                                   | `infrastructure/skills/legacyIntentSkillPublication.ts`：文件名里的 legacy 指旧记录，不是目录 |
| `skillFsPublish.ts`、`skillHash.ts`、`skillIdentityPaths.ts` 碰盘的部分            | `infrastructure/local/` 的 `skillTreePublish.ts`、`skillTreeHash.ts`、`skillPaths.ts`         |

- 锁与旧日志拆开之后，“新写入依赖旧恢复”这个假象也没有了。
- 不改几个按名字被别处接住的函数名：`swapInStaged`、`restoreFromBackup`、`cleanupOpDirs`、`hashRegularFileTree`、`opStagedDir`、`opCandidateDir`、`skillFilesAbs`、`skillVersionAbs`（Intent 的端口按成员名收它们）。
- 照旧、不顺手“修好”的：恢复先动文件、再开事务收尾，每条旧操作一个小事务，最后清孤儿锁；`migrate` 种类仍一律抛 `skill-legacy-upgrade-requires-conversion`；恢复前滚时打的“已复核”标记随后被可用性闸门清空；被隔离且从未发布过的技能不参与复核；复核最多重试 8 次。
- 启动复核在“复核前后可用集合没变”时会重新打开闸门而不清空集合，今天靠模块里不导出的符号。集合搬进 domain、复核自成一个文件之后，这一步是集合上的一个正式方法。
- 冻结的升级转换（`infrastructure/migration/skillBootRules.ts`、`skillBootFacts.ts`）只改 import。

## 7. 五个与技能无关的文件

| 文件                    | 去处                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent.ts`              | `getAgentById` 用 `executionResourceQueries.ts` 里同语句、同解码的那一份；`listAgents`（不排序、按存的原样解码 JSON 列）并进校验上下文的装载。不换成代理仓储的读法：遇到坏行表现不同 |
| `workflow.ts`           | 按 id 读一条抽成 `workflowPersistence.ts` 里的一个函数，仓储、内建工作流、代理启动三处共用，语句不变；“工作流已建”的广播由装配把工作流目录同一份事件交给内建工作流，仍在提交之后发   |
| `workgroups.ts`         | 分两次读工作组与成员，原样移到 `workgroupPersistence.ts`。不换成仓储的读法：它包在事务里，启动路径会多一个事务                                                                       |
| `resourceRefs.ts`       | 并进 `domain/callClosure.ts`，与 `RC/application/workflows/workflowValidation.ts` 里同样的抽取合一                                                                                   |
| `workflow.validator.ts` | 装载改名 `infrastructure/workflowValidationContext.ts`；冻结闭包的投影进 `domain/callClosure.ts`                                                                                     |

- 装载里“按名字逐层查调用到的工作流”与 `RC/infrastructure/workflowValidation.ts` 的全量快照走法不合并。两份对同名工作流给出的结果表不同：前者的“名字”总指向同名里 id 最小的，后者指向第一个被选中的。合并等于选一种，记入余项。
- `domain/disabledResourcePolicy.ts` 把 `legacy/agent.ts` 列在“会抛 `plugin-disabled` 的文件”里，早已过时，改成今天真正抛它的 `agentMutationParticipant.ts`。

## 8. 用例的替身

- **装配**：需要一套本机内容的用例统一用生产的 `createFileSkillContentBinding(db, appHome)`。今天的替身与生产不是同一支：`tests/helpers/resourceCatalog.ts` 不给 `db`，少一步“现行内容在哪”。
- **旧名字**：`tests/helpers/skillUseCases.ts` 给出与旧函数同名同参的一层，建在装配好的用例上。44 个直接调旧函数的测试里，只拿它造数据的只改 import；本身在测它的逐个看，断言不变。
- **接缝**：

| 接缝                                                        | 位置                                   | 用例改成                                                                                                         |
| ----------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `faults.afterCommit`、`__afterDbCommitForTest`              | 提交之后、发布之前                     | 包 `versionContent.publish`（删除时包 `deletionContent.discard`）                                                |
| `faults.beforeCompensate`、`__beforeRollbackCleanupForTest` | 补偿之前                               | 包 `versionContent.abort`、`deletionContent.rollback`：抛出与补偿自己抛出，状态机记的一样                        |
| `afterPhase`（删除的三个阶段）                              | 记下工件之后、移走之后、提交之后       | 包 `deletionContent.stage` 的前后与 `discard` 之前                                                               |
| `__beforeOverwriteVersionForTest`                           | 覆盖前                                 | 包写入端口的 `advance`                                                                                           |
| `__beforeFinalizeForTest`                                   | 启动复核结算之前                       | 包 `snapshotInspector`                                                                                           |
| `txExtra`                                                   | 提交事务里                             | 直接用写入场景的 `hooks`（融合用的就是它）                                                                       |
| 回调式写入（`(dir) => …`）                                  | 暂存目录                               | 替身在临时目录里跑回调，再读成声明式的整树替换。改版本时先把现行的树拷进去：今天的回调就是在现行内容的副本上跑的 |
| 会抛错的回调                                                | 暂存里面：记录已写、锁已取、工件已登记 | 包 `versionContent.stage`：先跑里面那份，再抛                                                                    |

## 9. 行为差异（全部）

1. 托管部署上保存一个 SKILL.md 以 BOM 开头、内容没改的技能，不再多出一个版本（§4.4）。
2. 刚提交就被删掉的技能：保存、写删文件、压缩包覆盖不再因为回头读不到版本行而答 500 或记成失败（proposal §4）。恢复旧版要用那一行作答，仍答原来的错误。
3. 语句少掉 §4.3 列出的那些。技能在“应用层读到”与“用例再读”之间被删掉时，从前答 404 `skill-not-found`，之后落到后面几步今天就有的结局（从前也会出现，窗口在“用例再读”与它的下一步之间）：
   - 读正文答 404 `skill-md-missing` 或 409 `skill-changed`；列文件、列版本答空表；读文件答 404 `skill-file-not-found`；
   - 读某一版、比较、恢复旧版答 404 `skill-version-not-found`；
   - 写文件答场景自己的 404；删文件答 404 `skill-file-not-found`；删除答 409 `resource-operation-stale`；
   - 保存在 `snapshot` 取不到时答 404 `skill-not-found`，与从前一样。

   这中间技能被别人保存过时，读正文、列文件、读文件给出应用层读到的那一版（从前给后来的一版）；被隔离时，读照样作答、写照样完成（从前答 404 `skill-not-found`）。两种结局从前也有，只是要等到下一步才碰上。

4. 保存前令牌比对用的内容版本与 `metaRevision` 来自同一行的一次读取。从前分两次读，中间有别人提交时，可能过了这一关、到写入场景才答 409；错误码相同，文案是另一种。
5. 恢复遇到另一种内容的写入记录时，三个存储也按记录的种类取（§5.2，正常不会出现）；启动与维护作业取的是同一处。
6. 命令行导出资源包时没有把数据库交给读取器，看不见库里的内容；改必填之后看得见。单机部署的库里有技能内容，来源有两种：
   - 从托管搬来的库：内容整个在库里。从前导不出来（422 `resource-package-skill-tree-invalid`），之后能导出。
   - 从没有版本快照的旧版本升上来的库：升级时补的首个快照写在库里，现行仍在盘上。从前看不见快照，退回去导盘上的现行；之后导快照，与页面看到的一致。只有绕过平台直接改过盘上的文件时，两者才不同。

   内容在盘上的技能多一条或两条查位置的语句，导出的字节不变。

7. 生产走不到的拒绝随它的参数一起删除：回调式写入配上选定存储时的两个普通 `Error`。断言它们的两条用例一起删（§13 列出）。
8. 压缩包覆盖时，“目标能不能用”和目标的行一起看，从前要等查完访问权。恰在这两步之间被启动复核隔离的，从前答“目标不在了”；现在接着往下走：预览之后有人改过它，答“目标变了”（码同为 `resource-operation-stale`），没人改过就写完。隔离晚一步发生时，从前也是写完。
9. 一个技能的版本历史同时有两处毛病（较早一版的文件找不到位置，较晚一版没有摘要）时，隔离它的那行日志里 `reason` 换成了后一处：现在先看完全部的行，再去找文件。技能照样被隔离，日志名与字段不变。

除第 4、8、9 条说到的，文案、错误码、线上字节、存储格式、日志名与字段都不变。

## 10. 失败模式

- **装配漏接**：绑定是整个传的，少一个成员编译不过。
- **内容存储在某一步抛出**：写入场景照旧补偿或留给恢复；`advance` 不吞任何错误。
- **`isMain` 在本机上读不到文件**（目标还不存在）：照今天答否，由后面的步骤处理。
- **提交之后、发布之前进程退出**：日志里已提交、尾部未完成，启动恢复或维护作业前滚，与今天同一份代码。
- **旧版本留下的记录**：两套处理照旧；升级到本版本不需要先停机清空。

## 11. 测试策略

### 11.1 对照

`tests/rfc738-skill-files-goldens.test.ts` 与 `tests/rfc738-skill-rows-goldens.test.ts`（分成两份只为 CI 分片均匀），在搬动之前的代码上录，两个引擎各四个世界：

| 世界       | 绑定 | 内容在哪                                       |
| ---------- | ---- | ---------------------------------------------- |
| `files`    | 本机 | 都在盘上                                       |
| `rows`     | 托管 | 都在库里                                       |
| `moved`    | 本机 | 都在库里（从托管搬来的库）                     |
| `upgraded` | 本机 | 现行在盘上，首个快照在库里（从旧版升上来的库） |

每个场景从空库起，经装配好的技能目录调用，记：

- 每次调用的返回值，或错误的类、码、文案与明细；
- 语句与绑定值（编号与时间按出现次序换成记号）、在不在事务里、哪个事务；
- 内容存储的每一次调用（成员、参数的摘要）与语句之间的次序；
- 取编号、读时钟的次序；
- 前后两份库的差别，本机还有文件树；
- 打出的日志；每个技能此刻看不看得见。

场景覆盖 §4.2 的每一行：成功、每一种拒绝、内容没变、二进制文件、目录、文件名的别名；压缩包预览与提交的每一种归类；提交后与补偿中的故障加启动恢复；启动四步（含隔离）；维护作业的前滚；融合推进版本；命令行导出；§7 的五种读法。旧的 SKILL.md 另有一组：以 BOM 开头且有额外 frontmatter 的，分别做内容没变的保存、只改正文的保存、压缩包覆盖；读不出来（不是缺失）的，分别做保存与覆盖。

夹具里两个引擎相同的部分只存一份；测试另外断言应答、文件与日志在两个引擎上全部相同，不同的只有语句。

搬完之后在同样的场景上重录，用一个比对脚本核对两份未压缩的记录：除 §4.3 与 §9 列出的，任何差别都算失败。仓里入库的是新的一份，头注写明差别。

### 11.2 单元测试

- `rfc738-skill-use-cases`：每个用例配内存替身，逐行走 §4.2 的次序——让第 k 步与它后面的每一步都会失败，看答的是第 k 步；核对交给写入端口的值（变更、描述、归属、六个期望值）；压缩包逐候选的归类、名单与日志。
- `rfc738-skill-domain`：令牌往返与坏形状；渲染、保留旧字节、补全没带的部分；diff（增、删、改、二进制、文本变二进制）；摘要；旧操作判据的每一支；版本历史缺一版、重复、没有哈希。
- `rfc738-skill-ports`（两个引擎）：`SkillRowReads` 每个方法的条件与次序；`SkillLiveFiles` 两种实现（链接、大小写、坏路径）；恢复旧版在事务重放时编号不重复。

### 11.3 守卫

- 目录不存在；`packages/*/src`、测试的断言、`architecture/` 与 `scripts/` 里没有点名它的。
- 造出或转交技能存储的文件写死成一份名单（部署与命令行的选择、把各个存储装成绑定的地方、按记录的种类取的地方），名单之外谁也不点名，换个名字引入也算点名。名单里的文件也不许“没给就用另一份”：`??`、`||`、`&&` 赋值、参数与解构的缺省、按“给没给”分的两支、给了就先返回、后面再展开一个整体把它盖掉、失败之后换上，都算；按部署或按种类选不算。内容放在哪里也一样：暂存技能的应答必须写明种类，不许默认成本机文件；唯一的例外是还没记下任何工件就断掉的写入记录，那里没有东西要收拾。
- `infrastructure/` 与 `domain/` 顶层没有名字里带 skill 的文件（T8 之后都在 `skills/` 子目录里），只有资源包的两个例外（`resourcePackageSkill…`）。
- `application/skills/` 之外没有技能用例：点名写入场景工厂的只有写入端口的实现与融合推进版本。
- 既有的层次、装配、读者、反例登记守卫照跑。

把旧路径或旧文字写进断言的测试有 32 个，逐个改成对新位置的等价断言，在 §13 列出每一条从什么变成什么：

- `tests/architecture/`：`rfc317-registry-reverse-completeness`、`rfc395-content-boundary`、`rfc395-reference-boundary`、`rfc395-task-definition-boundary`、`rfc401-resource-write-participants`；
- `tests/`：`helpers/rfc395A5HeadTraversals.ts`、`rfc231-private-copy`、`rfc254-platform-surface-guard`、`rfc271-impl-gate-fixes`、`rfc279-database-redundancy-cleanup`、`rfc282-single-implementation-lock`、`rfc284-batchc-resource-dedup`、`rfc284-microhelpers`、`rfc345-classic-facade-provider-neutralization`、`rfc345-provider-neutral-classic-facades`、`rfc345-resource-catalog-contracts`、`rfc345-skill-zip-provider-neutral`、`rfc349-resource-catalog-classic-postgresql-adapters`、`rfc353-skill-restore-membership`、`rfc353-skill-version-commit-participant`、`rfc359-w12-agent-codec-conformance`、`rfc359-w12-agent-write-values-conformance`、`rfc454-services-one-hop-facade-sweep`、`rfc455-resource-package-family`、`rfc467-injection-oracle-relocation`、`rfc470-workflow-facades-retirement`、`rfc493-pure-logic-out-of-infrastructure-boundary`、`rfc652-skill-boot-availability-instance-boundary`、`skill-version-atomic-publish`、`skill-versioning`、`skill-zip-boot-gate`；
- 前端：`rfc271-export-button`。

不是测试的登记有三处：`scripts/ci/rfc359-p0-mutations-core.ts`（变异台点名两个文件；它认的测试文件名、断言文字与 `recoverOperations`、`reverifySnapshots` 两个方法名都要留着）、`architecture/commons-manifest.json` 的 `resourcerefs-ts`、`architecture/guard-manifest.json` 的 `use-cases-live-in-application`（把技能的用例加进它点名的清单）。T4 与 T8 另外会碰到一批只钉平铺路径的测试，改路径即可。

### 11.4 集中验证

全部写完之后：改到的测试在两个引擎上跑；后端核心层、迁移层、前端、共享包全量；预言用例（原 14 份加本 RFC 的一份）两个引擎；HTTP、WebSocket、命令行、归档与改动前对照；端到端核心集。

## 12. 设计门

独立的只读 subagent，只审功能，对着源码在两个引擎上实测过关键几处。结论：方向对，端口、用例与恢复一族的拆法都能落地，§7 的五种读法全部成立；先改五处文档再开工。五处与十六条建议都已折入：

| 发现                                                                                                           | 处理                                                                             |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| “旧正文一律保留 BOM 地解码”若也用在合并上，托管上带 BOM 的技能一保存就丢掉没带的 frontmatter，还照样多一个版本 | §4.4 重写：没带的部分取自页面那份视图，只有 `previous` 保留 BOM；对照加一组场景  |
| 删除在取锁之前要查引用，端口里没有能查的成员                                                                   | 收现成的 `AgentSkillReferenceLookup`（§3.1）；`skillReferenceGuard.ts` 写明删除  |
| 回调式写入的替身在回调抛错时落不到原来的故障点                                                                 | §8 加一行：包 `versionContent.stage`，先跑里面那份再抛；改版本的替身先拷现行的树 |
| “只许有这些差别”的清单不全，照着比对会判失败                                                                   | §4.3 补上托管的三处语句、内容存储调用记录的四处变化，“之后”一栏写全              |
| 对照缺“单机部署、内容有一部分在库里”的世界；“只有从托管搬来的库才有”也不对                                     | 四个世界改成按内容放在哪分（§11.1）；proposal §4 与 §9 写明两种来源              |
| 旧操作的判据在读行之前、读技能行之后就已经会抛；三段的写法会多读                                               | §2 改成四段                                                                      |
| 读旧文件失败时保存与覆盖的规矩不同；删文件漏了一步；六个操作没有行；技能中途消失的几种结局没写全               | §4.2、§9 补全                                                                    |
| 本机工厂不给 `db` 的不止命令行导出；几处端口的语义没写清；三条验收标准照字面核对不了；平铺文件改目录没有标准   | §3、§5.3、§11.3 与 proposal §6 逐条改正                                          |
| 会红的测试是 32 个，不是 23 个，另有三处登记                                                                   | §11.3 列全                                                                       |

两笔单独的修复也请它核过：没有问题，可以先上库。

## 13. 实现与实现门

### 13.1 与设计写的不同

- `SkillRowSnapshot`（§3.1）多带一个 `visibility`：签令牌、保存、删除、读正文从前各取一组列，合成一组之后它是并集。
- 冲突类错误（重名、版本过期、被引用）的构造集中在 `domain/skills/skillConflicts.ts`，读取与写入两头都用它，文案各只写一遍。
- 资源包读技能文件的 `readPackageSkillTree` 只读行与内容，不碰存储，落在 `application/package/skillTree.ts`，没有留在 `infrastructure/`。
- `SkillRestoreMembershipPort` 只有写入端口的实现用，由它收下，用例不经手。
- `createSkillApplication` 一并给出 `zipImport`：两步导入与其余用例共用一组端口，不再单独装配。
- 测试接缝在 T5 就拆了，没有等到 T7：接缝挂在回调式写入上，两者只能一起走。
- 压缩包的用例单独一个文件（`rfc738-skill-zip-use-cases`），它要换掉日志的出口，不能与别的用例同进程。
- 守卫（§11.3）不看测试里的字符串：遍历 `tests/` 的测试要登记成元守卫，而搬完的文件不留常驻守卫是 RFC-735 定下的。改为一次性核对，没有测试的字符串再点名旧目录；只有两处注释讲来历时提到它。
- 启动时补回现行文件的一步放在 `skillLiveReconciliation.ts`（§6 的表里已是现名）：`skillLiveFiles` 这个名字给了看现行文件的端口。
- 写入场景的工厂只有两个取用者：写入端口的实现与融合推进版本。恢复用的是它的几段，不经工厂。

### 13.2 断言改到了哪里

改到 167 个既有的测试与 26 个共用的辅助文件（端到端的另计）。其中 109 个测试与全部辅助文件里没有一行断言或用例标题变动，改的是 import、装配方式或夹具。动了的逐条列在这里；“路径”指只把旧文件换成同一段代码的新家。

| 测试                                                                              | 从                                                                                                          | 到                                                                                                                                                   |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `architecture/rfc317-registry-reverse-completeness`                               | `legacy/skillOpRegistry.ts`                                                                                 | 路径：`skills/skillOperationHandlers.ts`                                                                                                             |
| `architecture/rfc395-content-boundary`                                            | `recoverSkillOperations(input.db, selected, …)`                                                             | `recoverSkillOperations(db, content, …)`；“不得 `await ensureInitialSkillVersion`”一条删掉，仓里早已没有这个函数                                     |
| `architecture/rfc395-reference-boundary`                                          | `legacy/workflow.ts` 只读、不绕过写入参与者；`legacy/skill.ts` 取锁之前查一次引用                           | 对着 `workflowPersistence.ts`；那次查引用是删除用例自己的一步（`skillWrites.ts` 里 `references.find`），由装配给出按库查的实现；提交事务里的复查照旧 |
| `architecture/rfc395-task-definition-boundary`                                    | `legacy/workgroup/state.ts` 不存在                                                                          | 删掉：整个目录不存在，由本 RFC 的守卫管                                                                                                              |
| `architecture/rfc401-resource-write-participants`                                 | 四个 `legacy/` 文件在名单里，反例种在 `legacy/skill.ts`                                                     | 名单换成新家，反例种在 `skills/skillWriteStore.ts`                                                                                                   |
| `architecture/rfc515-composition-assembly-only`                                   | `infrastructure/skillOperationStateQuery`                                                                   | 路径                                                                                                                                                 |
| `helpers/rfc395A5HeadTraversals`                                                  | `legacy/resourceRefs.ts`                                                                                    | 删一行：并进 `domain/callClosure.ts`，那一行本来就在                                                                                                 |
| `rfc222-delete-confirm`                                                           | `deps.confirmations.assertResource(body, current.name)`                                                     | 同一句，端口在用例开头取出，没有 `deps.` 了                                                                                                          |
| `rfc231-private-copy`                                                             | `legacy/agent.ts`、`legacy/skill.ts`                                                                        | `skills/skillWriteStore.ts`；代理的读取没有写入，出了名单                                                                                            |
| `rfc243-call-refs-yaml`                                                           | 校验草稿时用 `collectWorkflowCallRefs` 找新增的调用                                                         | 用 `domain/callClosure.ts` 的 `calledWorkflowNames`，新旧两份相减                                                                                    |
| `rfc254-platform-surface-guard`                                                   | `legacy/skill.ts`、`legacy/skillVersion.ts`                                                                 | `local/fileSkillLiveFiles.ts`、`domain/skills/skillTreeDiff.ts`                                                                                      |
| `rfc271-impl-gate-fixes`                                                          | `legacy/workflow.validator.ts`                                                                              | 路径：`workflowValidationContext.ts`                                                                                                                 |
| `rfc279-database-redundancy-cleanup`                                              | 四个 `legacy/` 文件不提退役的列                                                                             | 同一批断言，对着接手它们的七个文件                                                                                                                   |
| `rfc282-single-implementation-lock`                                               | `legacy/skillBootVerify.ts`                                                                                 | 路径：`domain/skills/skillBootAvailability.ts`                                                                                                       |
| `rfc284-batchc-resource-dedup`                                                    | `legacy/skillReferenceGuard.ts`、`legacy/skill.ts`、`legacy/resourceRefs.ts`                                | `referenceLookup.ts`、`skills/skillWriteStore.ts`；`resourceRefs` 一条删掉，抽取只剩一份                                                             |
| `rfc284-microhelpers`                                                             | `legacy/skillHash.ts`                                                                                       | 路径：`domain/skills/skillTreeDigest.ts`                                                                                                             |
| `rfc345-classic-facade-provider-neutralization`                                   | 两条用例                                                                                                    | 删掉，见 §13.3                                                                                                                                       |
| `rfc345-provider-neutral-classic-facades`                                         | `legacy/agent.ts` 取 `sessionTables`、仓储不得取 `./legacy/agent`；`legacy/skill-zip.ts` 用 `decodeZip`     | 仓储自己取 `sessionTables`；预览与提交两个用例各查一次                                                                                               |
| `rfc345-resource-catalog-contracts`                                               | `skillRepository.ts` 从 `legacy/` 取、写着“explicit compatibility island”、装配里有 `createSkillRepository` | 行的读取与写入端口各自的签名；五组用例都由 `createSkillApplication` 装，装配里不出现；资源包读技能文件改看 `application/package/`                    |
| `rfc345-skill-catalog-boot-participant`                                           | `input.<端口> ?? createFileSkill…` 逐个存在                                                                 | 内容整个必给；源码里不许再有 `createFileSkill` 与 `??`                                                                                               |
| `rfc345-skill-zip-provider-neutral`                                               | 恰有一个适配器，且它从 `./legacy/skill-zip` 取                                                              | 两个用例都在共用的端口上，不碰库与存储                                                                                                               |
| `rfc349-postgresql-resource-package-bootstrap`                                    | `readPackageSkillTree(input.db, input.appHome, skillId, content)`                                           | 读取器在类型上必给，读行与读内容两个来源各断言一次                                                                                                   |
| `rfc349-resource-catalog-classic-postgresql-adapters`                             | `skillRepository.ts` 不分引擎；令牌的编码在 `application/`、解码在 `legacy/`                                | 行的读取、写入端口、装配各查一次；编码、解码、比对在 `domain/skills/skillToken.ts` 一处                                                              |
| `rfc349-resource-catalog-postgresql-adapters`                                     | 同上两类                                                                                                    | 同上                                                                                                                                                 |
| `rfc353-skill-restore-membership`                                                 | `legacy/skill.ts` 用 `memoriesToUnfuseOnRestore`、没有“KNOWN v1 LIMITATION”                                 | 写入端口在恢复的事务里调 `restoreMembership.unfuseForRestore(tx, …)`，用例里没有“v1 LIMITATION”与 `aboveVersion`                                     |
| `rfc353-skill-version-commit-participant`                                         | `legacy/skillVersion.ts` 经 `createSkillApplyScene`、不自己读现行行                                         | 同一条断言，对着 `skills/skillWriteStore.ts`                                                                                                         |
| `rfc359-w12-agent-codec-conformance`                                              | `legacy/agent.ts` 的两个读取按存的原样解码 JSON 列                                                          | 同一条断言，对着现在读代理行的 `executionResourceQueries.ts` 与 `workflowValidationContext.ts`                                                       |
| `rfc359-w12-agent-write-values-conformance`                                       | 另加：`legacy/agent.ts` 只剩读取                                                                            | 这一半删掉，文件不在了                                                                                                                               |
| `rfc359-w12-workflow-codec-conformance`、`rfc359-w14-workgroup-codec-conformance` | 仓储的解码与 `legacy/` 的解码给出同样的结果                                                                 | 只剩一份解码：对着存进去的行断言；工作组另断言启动时那条读取与仓储给出同样的结果                                                                     |
| `rfc359-w8-package-skill-tree-conformance`                                        | 技能行没写文件在哪里时，由技能 id 推出现行目录                                                              | 看当前版本那一行自己的引用；两行都没说明时导出失败，另加一条（服务器本来就如此）                                                                     |
| `rfc359-w4-d15-adapters`                                                          | 可用性：测试专用的替身只看目录在不在；源码清单里的 `infrastructure/skillContentAvailability.ts`             | 用生产的绑定：建一个真的技能，把版本目录移走再移回来；清单改路径                                                                                     |
| `rfc370-skill-content-root-wiring`                                                | 装配把绑定拆成六个存储再交                                                                                  | 装配把绑定整个交给技能目录与启动步骤                                                                                                                 |
| `rfc454-services-one-hop-facade-sweep`                                            | 名单里三个 `legacy/` 文件不存在；`legacy/resourceRefs.ts` 导出 `extractWorkflowAgentRefs`                   | 出了名单：目录整个不存在；抽取看 `domain/callClosure.ts`                                                                                             |
| `rfc455-resource-package-family`                                                  | `legacy/skill-zip.ts` 用 domain 的 `decodeZip`                                                              | 两个用例各查一次                                                                                                                                     |
| `rfc467-injection-oracle-relocation`                                              | `legacy/skillBootVerify`、`legacy/skillIdentityPaths`                                                       | `skills/skillBootAvailability`；算路径的函数在 `platform/content/locations/skill`                                                                    |
| `rfc470-workflow-facades-retirement`                                              | `import { getWorkflow } from './legacy/workflow'`                                                           | `from './workflowPersistence'`                                                                                                                       |
| `rfc493-pure-logic-out-of-infrastructure-boundary`                                | `legacy/workflow.validator.ts` 只交出一个加载器入口                                                         | 路径：`workflowValidationContext.ts`                                                                                                                 |
| `rfc652-skill-boot-availability-instance-boundary`                                | `legacy/skillBootVerify.ts` 没有模块级可变状态                                                              | 拆出来的三个文件都没有                                                                                                                               |
| `skill-version-atomic-publish`                                                    | `await content.publish(publicationOf(staged), staged.newHash)`                                              | `await content.versionContent.publish(prepared.publication, prepared.contentHash)`                                                                   |
| `skill-versioning`                                                                | `skill.ts` 不自己写 SKILL.md，只经 `commitSkillVersion`                                                     | 写入用例不碰文件系统，SKILL.md 以 `write-main` 交给 `advance`                                                                                        |
| `skill-zip-boot-gate`                                                             | `skill-zip.ts` 不直接插技能行                                                                               | 压缩包用例经 `create` 与 `advance`，不碰库                                                                                                           |
| 前端 `rfc271-export-button`                                                       | `contentVersion: skill.contentVersion`、`metaRevision: gen.metaRevision`                                    | 正文里的两个号来自同一行（`...revision`）                                                                                                            |

动了断言所在的行、说的还是同一件事的另有：

- 换了接收者或端口的名字：`rfc359-w22-skill-codec-conformance`（行的读取端口）、`rfc370-m0-database-skill-content`（`liveFiles.has`）、`skill-op-recovery-driver`（交进去的内容存储）、`skill-operations`（重复的调用收成一个函数）；
- 只是缩进：`rfc370-skill-deletion-content`、`rfc395-skill-target-recovery`；
- 少了断言，因为它看的东西没有了：`rfc370-skill-package-content` 两条“没有碰那个不存在的家目录”（读取的函数不再收家目录），`rfc395-wave2-followup-skill-binding` 两条里“选出来的家目录、正文读取器就是给的那一个”（没有挑选这一步了，剩下一条看种类），`skill-token` 一条“两处编码写出同样的字节”（只剩一处编码）。

用例的名字跟着说法改的另有：`rfc223-reverse-delete-races`、`rfc243-call-refs-yaml`、`rfc345-*` 一族、`rfc370-skill-content-reader`、`rfc370-skill-version-content-store`、`rfc527-…-required-selections-boundary`、`rfc652-…`、`skill-boot-verify`、`skill-combined-save`（三条围栏改为把过期的围栏直接交给写入端口）、`skill-fs-publish`。

四个测试的夹具补上了生产里必有的那一行：`rfc395-a4-skill-bytes`、`rfc359-w12-resource-package-commit-provider`、`rfc271-export-fence`、`rfc359-w8-package-skill-tree-conformance` 只在盘上铺文件，没有写“文件在哪里”的行；从前的本机读取没拿到库时按 id 推目录，生产里只有命令行导出如此。`skill-reserve-op` 的回滚一条改用今天的记录形状（按 id）：按旧名字的记录启动时先被拒，那条分支只有测试到得了。

另有几处原来没有用例看着，这次补上，原有的断言不动：旧写入记录说还没提交、那一版的行却已经在（`rfc370-skill-version-recovery-content`）；已提交的写入被后来的版本超过、补偿再次被打断、换过部署形态之后按记录的种类收尾（`rfc401-skill-write-stack`）；从没发布过的隔离技能不因快照完好而放出来（`skill-boot-verify`）；补回现行文件时一个技能失败不影响别的、按轮到它时的版本补（`rfc370-skill-lifecycle-content`）；用令牌删技能里的文件要把路径照写一遍（`rfc359-w4-d23a-skill-conformance`）。`rfc401-skill-write-stack` 里“长描述不折行”原来用的是一整个没有空格的词，本来就折不了，改成一串词。

登记与夹具：`rfc662` 的错误码清点（同一句拒绝只写一处之后，`skill-not-found` 20 → 9、`skill-token-invalid` 5 → 1、`skill-operation-payload-invalid` 6 → 1、`skill-in-use` 2 → 1，码与状态都不变）；`rfc395-direct-write-ledger.json` 登记对照的录制工具；`architecture/guard-manifest.json`（`use-cases-live-in-application` 的说明与守卫）、`architecture/commons-manifest.json`、`scripts/ci/rfc359-p0-mutations-core.ts` 的路径；两份升级夹具（`seeds/epoch1/0090_…`、`rfc626/skills.json`）只改写明出处的那一行；四个端到端用例文件里指路的注释。

### 13.3 删掉的用例

| 用例                                                                                           | 理由                                                       |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `rfc370-skill-version-content-store`：选定了存储时，回调式写入抛普通错误                       | 回调式写入没有了（§9 第 7 条）                             |
| `rfc370-skill-creation-content-store`：同上的新建一半                                          | 同上；“计划失败不留行”的一半保留                           |
| `rfc345-classic-facade-provider-neutralization`：`services/` 下的兼容门面不含数据库机制        | `services/` 早已清空，它对着空集合恒真                     |
| `rfc345-classic-facade-provider-neutralization`：SQLite 适配器取自己的实现、不绕回门面         | 它点名的两个文件都不在了；层次由 `rfc294-design-parity` 管 |
| `rfc359-w14-workgroup-codec-conformance`：两份解码对稀疏数组、对改写过的迭代器各保留原来的取法 | 比的是两份实现的细微差别，现在只有一份                     |

### 13.4 对照

82 个场景、852 次调用，两个引擎各录两遍：搬动之前与之后。未压缩的两份记录逐步比：应答、行、文件、日志、语句与绑定值、内容存储的调用、取编号与读时钟的次序。差别全部落在 §4.3 与 §9 里，没有一处多出来的；两个引擎的差别清单一样。

推送前跑过的：

| 跑了什么                                                       | 结果                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 后端核心层，SQLite，四个分片                                   | 25,995 过，27 红：一条是真的差错（见下）；八条的夹具没有写“文件在哪里”的行，一条的替身、一条的记录形状跟着改；六条是读源码的锁换了路径，四条是登记与名单没有跟着改；一条是本机没有真实运行时的误报；余下五条是满载时到了时限，单独跑都过。改后在两个引擎上重跑那 11 个文件，全过 |
| 迁移层，SQLite，381 个文件                                     | 3,191 过                                                                                                                                                                                                                                                                         |
| 改到的与新增的用例、十四组旧的黄金用例，PostgreSQL，211 个文件 | 2,592 过；一条在满载时到了 30 秒时限，单独重跑过                                                                                                                                                                                                                                 |
| 守卫与读源码的用例，1,253 个文件                               | 12,385 过，2 红：同一条误报，与 `rfc632` 的一条在满载时到了 15 秒上限（单独跑过）                                                                                                                                                                                                |
| 技能的两组新黄金用例、端口与恢复等 13 个文件，Linux 容器       | 365 过                                                                                                                                                                                                                                                                           |
| 前端；shared；system-mocks                                     | 8,475；2,462；113                                                                                                                                                                                                                                                                |
| 端到端，本机 macOS                                             | 与技能有关的 18 份 123 过；核心集 95 过                                                                                                                                                                                                                                          |
| 与改动前对照                                                   | HTTP 706 个请求在两个引擎上相同；命令行 55 条只差编号、时间与大小；归档 53 个文件逐字节相同；WebSocket 11 个频道里 10 个相同，观测频道只是合帧不同                                                                                                                               |
| 真的升级一次                                                   | 用已发布的 v0.20.1 可执行文件建技能、写文件、存、导出；同一个家目录换成本 RFC 的可执行文件升级后：命令行导出只差导出时间，正文、版本、文件清单与列表的应答逐字节相同，随后的保存、删文件、恢复旧版都成功                                                                         |
| 每一步自己                                                     | 上库的每个提交各自过类型检查；全仓 lint、格式、依赖与各登记的核对通过                                                                                                                                                                                                            |
| 实现门的发现改完之后，在上库的内容上重跑                       | 守卫与读源码的用例 12,402 过，1 红是那条误报；改到的与新增的用例、十四组旧的黄金用例，211 个文件，两个引擎各 2,608 过；技能的两组黄金用例在内，记录一个字没变                                                                                                                    |

集中验证里查出本人一处差错：启动复核把整个内容存储展开成一个新对象再往下传，而它的成员可以是继承来的（`rfc370-skill-content-root-bindings` 专有一条），展开就丢了，技能因此被隔离。改成按名取成员，端口的说明写上“整个往下传，不能展开”；用类型检查器找过全仓，没有第二处。

用例有没有牙齿：在用例、端口、装配、恢复与规则里逐处改坏 167 处（检查的次序、交给写入端口的值、换一个存储、少一个分支、解码的方式）。第一遍 18 处没有用例变红，17 处补了用例，重新种下去全部变红；余下一处改了也没有差别（新建时核对“归属人就是调用者”，两者在这里是同一个值，六类资源写法一致，留着）。

### 13.5 实现门

由一名没有参与实现的只读 subagent 检视，结论是“通过，有两条应修、六条小处”，没有会伤到用户、数据或 CI 的问题。它自己另做了一套对照：两个引擎上 91 次原始 HTTP 请求连同之后的表；每个引擎 852 次录下的调用，用它自己的脚本比；SQLite 上 23 种操作，在每两步之间插进外来的改动；1,398 条旧操作记录的恢复、187 种崩溃现场、5,423 种改坏的现场、1,137 种有毛病的版本历史；五个与技能无关的文件用 80 次调用与 700 份随机定义；约 22,000 条顶层声明逐条比，没有丢掉的行。

| 发现                                                                                                                                              | 处置                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 应修：托管部署启动时结不了记在本机文件里的写入（只会是换过部署形态的库留下的），锁要等维护作业来放；从前的启动能结                                | 启动步骤收下守护进程的家目录，另一种存储从那里取（§5.2）；绑定上的 `rootReference` 从此没有读者，删掉；用例把两个方向各走一遍，更新与删除都断在提交之后                                |
| 应修：守卫有三条规则认不出几种简单的写法（换个名字引入、给了就先返回、后面展开盖掉、文件名里 skill 不在开头），又把“按部署选一份”误报成“没给就用” | 规则改成写死的名单，写法规则只看名单里的文件并补上这些写法（§11.3），每一种都有反例。拿它判搬动之前的代码：认出 20 处“没给就用本机的”、三个点名写入场景的文件、21 个散在外面的技能文件 |
| 小处：§9 漏写三种差别                                                                                                                             | 补进 §9 第 3 条，另立第 8、9 条                                                                                                                                                        |
| 小处：§13.2 漏列几个测试，“只改了 import”的数目不对                                                                                               | 重数，补列                                                                                                                                                                             |
| 小处：旧记录里删除存储的两步各记了两遍，没有说明                                                                                                  | 写进 §4.3 与录制工具开头的说明                                                                                                                                                         |
| 小处：装配里一处注释说到一条并不存在的查询                                                                                                        | 删掉那半句                                                                                                                                                                             |

它另外种下 92 处故障，16 处没有用例变红。15 处补了用例，重新种下去全部变红；余下一处是解析 SKILL.md 之前先去掉 BOM，随后的修复提交（§15）让解析自己认得 BOM，这一步改掉也没有差别。这 16 处里它把 12 处也种进搬动之前的代码，同样没有用例变红：不是这次搬丢的。

## 14. 上库

2026-12-24 十三个提交一次推送。每个提交自己过类型检查，主线上的每棵树与测过的相同。

本 RFC 九个：

| 提交        | 任务 | 内容                                                           |
| ----------- | ---- | -------------------------------------------------------------- |
| `a1778a70b` | T2   | 对照：两个引擎、四种内容放法，852 次调用，在搬动之前的代码上录 |
| `65a3ea1ad` | T3   | 规则进 `domain/skills/`，令牌的编码与解码合成一份              |
| `590a0314d` | T4   | 五个与技能无关的文件离开 `legacy/`                             |
| `4fbf0aa76` | T5   | 内容存储整个传，本机缺省与测试接缝删掉                         |
| `4117bb310` | T6   | 旧操作的恢复拆成锁、日志、判据、动文件四处                     |
| `ccf61ef4d` | T7   | 用例进 `application/skills/`，`legacy/` 删空                   |
| `a225f7f95` | T8   | 平铺的技能文件归 `skills/` 子目录（只改路径）                  |
| `d51684933` | T9   | 用例的单元测试与守卫                                           |
| `bb44d259d` | T10  | 实现门的修改（§13.5）                                          |

另四个是做这件事时找到的，各成一个提交：

| 提交        | 内容                                                                                 |
| ----------- | ------------------------------------------------------------------------------------ |
| `e1278ea6b` | 夜跑的端点覆盖对账缺的那一步：融合之后，技能的历史页说得出这一版吸收了哪条记忆       |
| `28b9a2961` | SKILL.md 以 BOM 开头时，设置不再被当成正文（单机的页面与保存、两种部署的资源包导出） |
| `b99235683` | 某一版的文件丢了，不再答恢复成功（两种部署原来都答成功，技能从此没有 SKILL.md）      |
| `114ceb308` | 开发树用例的夹具不让 git 在后台整理（间歇红的来由，产品不受影响）                    |

CI：`114ceb308` 的主 CI run 51624443401，26 格通过、3 格按设计跳过；macOS 端到端排队 16 分钟没有分到机器，以 0 步取消，汇总那一格因此是红的（推送前在本机 macOS 上跑过，见 §13.4）。后继 `6e711b7f9` 的 run 51637201227 补上了这一格，通过：那时的产品代码与本 RFC 相同，只多几条守卫。同一提交触发的 Windows 平台 51624443118、维护浸泡 51624443261 都通过。推送前跑过的见 §13.4。

## 15. RFC-294 演进与余项

- 归属的 bounded context 是 resource-catalog；新增代码落在 `application/skills/`、`domain/skills/`、`infrastructure/skills/` 与 `infrastructure/local/`，没有跨模块的新依赖，没有偏离总纲。
- 收口之后，总纲 §2 “`infrastructure/legacy/` 一类目录只是迁移途中的停放处”改成过去时，由守卫钉住。
- 余项，都是改动之前就有的、改了会有人看得见的，不在本 RFC：
  - 两份“按名字找子工作流”对同名工作流给出不同的结果（§7）；
  - 启动校验与编辑器对“技能可用”的口径不同（前者看就绪与本次启动已复核，后者还要求当前版本的内容在）；
  - 两种部署对文件路径的写法不同（本机接受 `./a.md`、`docs//a.md`，托管不接受）；托管能把文件写在一个目录的路径上，或写在另一个文件底下，本机答一个没有说明的 `EISDIR`；
  - SKILL.md 以 BOM 开头时，单机的页面把整段 frontmatter 当成正文，保存会再写一份；导出的资源包在两种部署上都把它写进正文，`license` 一类的键随之丢掉（随后的修复提交已改：标记不算正文）；
  - 某一版的文件丢了，恢复到这一版仍答成功，技能从此没有 SKILL.md，两种部署都是（随后的修复提交已改：答 404 `skill-md-missing`，什么都不写）；
  - 旧 `skill_operations` 的恢复与旧 Intent 记录的前滚何时退役；
  - 资源包恢复的“没给就用本机的”（`recoveryContentEffects.ts`）：它是维护进程的一项选择，不是技能存储，归 RFC-735 §7 的登记。
