# RFC-748 技术设计

产品内容见 [proposal](./proposal.md)，任务见 [plan](./plan.md)。行号以提交 `2b8782964` 为准。

路径缩写：`DA` = `packages/backend/src/modules/development-automation`，`GD` = `DA/application/graph-development`，`GI` = `DA/infrastructure/graph-development`，`DE` = `packages/backend/src/modules/digital-employee`，`TE` = `packages/backend/src/modules/task-execution`，`INT` = `packages/backend/src/modules/integration`，`BT` = `packages/backend/tests`，`FE` = `packages/frontend/src`，`GF` = `FE/features/development-automation/graph-development`。

## 1. 今天

| 一步                                          | 代码                                                                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 人批准依据，发起实现                          | `POST /api/development-designs/:id/implementation-requests`，`{requestId, basisId, reviewReceiptId}` → 202（`DA/inbound/http/graphDesignRoutes.ts:534-555`）    |
| 请求冻结成 `request.json`，成为任务的一个事件 | `GD/designCommands.ts:638-713`、`GD/caseIntake.ts:74-97`                                                                                                        |
| 工具在任务的工作区里干活                      | 工作区 `GI/employeeWorkspace.ts:178-301`；提示词是 `materialInstructions` 加固定的一段，含整份输入 JSON（`TE/application/digitalEmployeeExecution.ts:331-334`） |
| 报告存成 `implementation:<轮>`                | `GD/executionConsumption.ts:386-401`；格式 `GD/toolContracts.ts:75-88`                                                                                          |
| 平台校验                                      | `GD/platformWorkItems.ts:178-202` → `GD/verification.ts:51-660`                                                                                                 |
| 通过 → 交付，文字取自这一轮的报告             | `GD/platformWorkItems.ts:203-238`                                                                                                                               |
| 没通过 → `blocked`，没有下一步                | `GD/employeeCodec.ts:306-317`、`:389-404`                                                                                                                       |

校验结果里已经存着的（每个校验方案一份）：`execution.json`（每一步的退出码、是否超时、输出与报告文件的摘要，行为核对的期望与实际）、每一步输出的最后 64 KiB、报告文件的原字节。没有一处清理它们。两种部署写进同一个存储，形状相同。

跑过的（SQLite，真的 git 仓库、真的校验与工作区代码，只有工具写了什么是脚本给的）与结论在 proposal §1；用例随实现一起落地。

## 2. 原则

**一次修复就是再一轮实现**：同一份批准过的依据，同一个工作区，多知道一件事——什么失败了；它的报告整个替换上一轮的。好不好只由平台说了算，办法是把整个候选重新校验一遍。

由此不需要：新的作业类型、新的接口地址、新的库表、数字员工类型的新版本。新版本的代价是新的内置作业编号与名字，而且正在跑的任务用不上（RFC-628 design §2.5、§3.6）。

## 3. 各部分

| 部分                                                                                  | 放在哪里                                                                                                               |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 失败的种类、哪些能交给工具、清单的上限、停住原因的一句话                              | 新 `DA/domain/graph-development/verificationFailure.ts`，纯函数                                                        |
| 校验记录里写下 `failures`、当时工作区的基线、是哪一步发起的；候选形不成时也写一条记录 | `GD/verification.ts`。它写记录时每一种都知道，不去解析中文句子                                                         |
| 读校验记录                                                                            | 同一个函数，新 `GD/verificationRecords.ts`。没有候选的记录只给失败清单用；别处（§13）看不到它                          |
| 给页面的状态、给一轮的材料、对请求的核对                                              | 新 `GD/verificationRepair.ts`，命令、工作区与证据查询三处共用                                                          |
| 请求上的 `repair`                                                                     | `GD/designCommands.ts` 的 `requestImplementation`；`DA/inbound/http/graphDesignRoutes.ts`                              |
| 开工前收拾上一轮；从没通过的候选开始；文件放进这一轮的目录；提示词前面的一段          | `GI/employeeWorkspace.ts` 的 `prepare`；`materialInstructions` 这个口子已经有（`TE/composition/required-ports.ts:19`） |
| `implementation:<轮>` 里记下它的请求与它修的是哪一次校验                              | `GD/executionConsumption.ts`                                                                                           |
| “继续”时找回请求                                                                      | `GD/reactionMaterial.ts`                                                                                               |
| 接线                                                                                  | `DA/composition/graphDevelopment.ts`                                                                                   |

**`implement-change` 的报告格式不能改**：它的文字印在已经发布的内置实现者里，启动时逐字节比对（`GD/builtinResources.ts:48-52`、`GD/builtinCatalog.ts:109-119`），改了每一处安装都起不来。

别的模块只改一处：digital-employee 的任务投影多一个字段，写明任务的时限（§8）。设计时查出、需要改别的模块的三处缺陷（proposal §0）单独修，先于本 RFC：恢复检查点时工作区与检查点完全一致（source-control）；任何一个在等的请求都能让停住的任务继续、超过时限的任务不再反复恢复（digital-employee）。

## 4. 失败的种类

| 种类                                                                                                                                   | 交给工具               | 从哪里知道；升级前的旧记录怎么推出来                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `candidate-invalid`：没有改动、写了不许写的路径、符号链接、受保护的上传文件变了                                                        | 是                     | 形成候选时的代码与说明（`GD/verification.ts:90-97`）。今天直接返回，不写记录；改为写一条没通过的记录                                         |
| `step-failed`、`step-timeout`                                                                                                          | 是                     | 每一步的 `ok`、`timedOut`、`exitCode`；旧记录读 `execution.json`                                                                             |
| `program-missing`、`program-not-started`                                                                                               | 是                     | 步骤结果里新增的 `notStarted: 'missing' \| 'failed'`。旧记录里 `exitCode: null` 又没有超时的都是 `program-missing`（启动不了的今天不留记录） |
| `behavior-failed`                                                                                                                      | 是                     | 行为核对 `result: 'failed'`；旧记录同上                                                                                                      |
| `trace-invalid`                                                                                                                        | 是                     | 报告里的追溯没有对应的已核对记录                                                                                                             |
| `requirement-untraced`                                                                                                                 | 是                     | 依据里的需求没有已核对的追溯                                                                                                                 |
| `test-reference-missing`                                                                                                               | 是                     | 设计点名了测试，方案没有运行，`testReferencesChecked` 为假                                                                                   |
| `acceptance-failed`                                                                                                                    | 是，只给意见，不给是谁 | **读的时候现算**：恰好这个候选、这份依据最近的一次人工验收是不通过                                                                           |
| `acceptance-pending`                                                                                                                   | 否                     | **读的时候现算**：同上，还没有验收                                                                                                           |
| `behavior-inconclusive`                                                                                                                | 否                     | 行为核对 `inconclusive` 或 `not-run`（`GD/behaviorVerification.ts:38-43`、`:142-147`）：设计里的模型或上限造成的                             |
| `check-names-no-test`                                                                                                                  | 否                     | 设计里的执行核对没有点名测试（旧格式的设计允许，`DA/domain/graph-development/arrangements.ts:53,67`）                                        |
| `limitation-reported`、`environment-unknown`、`environment-changed`、`profile-unavailable`、`structure-invalid`、`evidence-unreadable` | 否                     | 报告与校验各处的判断（`GD/verification.ts:164-249`、`:277-322`、`:446-471`）                                                                 |
| `other`                                                                                                                                | 否                     | 上面都不是时，原句照抄                                                                                                                       |

- **没通过的校验至少有一条。** `failures` 为空而结果是没通过时，用 `limitations` 的句子补成 `other`；用例枚举 `GD/verification.ts` 里每一处把结果记成没通过的地方。
- 两种人工验收不写进记录：验收是在校验之后才记的，写进去就过期了。所以人把验收判为不通过之后，按钮马上出现。只差人工验收时，保留今天那句“补证后需重新验证”。
- 方案设成“第一个失败就停”时，后面没有运行的步骤另列 `notRun`，不算失败。

清单的一条：`{ key, kind, summary（≤400 字符）, profile?, step?, exitCode?, evidenceFiles? }`。`key` 稳定（种类加方案加步骤、或需求编号），页面用它翻译种类；`summary` 照旧是中文，与服务端写的其他原因相同。

停住的原因由清单生成，不超过 2,000 字符：前几条写全，其余写“另有 N 项”。四处用同一个函数：`GD/platformWorkItems.ts:202`，看护的三处 `DA/application/employeePlatformWorkItems.ts:1566-1570`、`:1655-1659`、`:1930-1934`。

## 5. 一轮修复从哪里开始

**开工前先收拾上一轮。** 图任务的每一轮（不只是修复）存检查点之前，按判越界的同一套规则看一遍工作区，不管上一轮怎么结束的：做完、崩溃、超时、报告不合格。留下了符号链接或写了不许写的地方，就恢复到那一轮开始之前。要用的都有：每一轮第一次开工时存下了开工前的快照与检查点（`GI/employeeWorkspace.ts:248-277`）。

今天只有正常结束、报告也读得懂的一轮才会被判：`TE/application/digitalEmployeeExecution.ts:529-537` 在唯一的调用 `:574` 之前就返回，`GI/employeeWorkspace.ts:318-350` 在 `:368` 之前就返回；判了越界，东西也还留在工作区里。于是以后每一轮都存不了检查点，“继续”与重新实现都永远失败（跑过：`workspace checkpoint contains symlink: node_modules/.bin/tool`）。

**从没通过的那个候选开始。** 开工时按 §8 的条件再核对一次：在等的合并请求事件排在请求前面（`DE/infrastructure/runtimeStore.ts:905-918`），受理之后、开工之前，工作区可能已经按合并请求的新提交重建。

- 还是最近一次完成的校验、工作区的基线没有变、那之后没有做完的轮次 → 照常。那之后有没做成的轮次时，恢复其中第一轮开工前的检查点。不比较树：候选形不成的那一种没有树可比。
- 有一条不符 → 这次失败已经过期。不恢复任何检查点，按现在的工作区做；`failure.json` 写 `superseded: true`，提示词换一句（§6），不放 `care.json`。检查点是按旧的头存的，恢复回去再提交，就把别人推送的改动撤掉了。
- 旧的校验记录没有存基线，或找不到检查点（升级前的任务）→ 不恢复，照现在的做，`failure.json` 写 `workspaceChanged: true`。

“轮次”指写过工作区的那几种：`implement-change`、`repair-feedback`、`repair-pipeline`；冲突的修复在另一个副本里，不算。基线由校验记录自己存下；不用 `candidate.baselineSnapshotRef`，重新校验已发布的候选时，那里留的是原来的父提交（`GD/deliveryBridge.ts:229-240`）。

## 6. 交给这一轮的材料

目录 `.agent-workflow/inputs/graph/<轮>/verification/`，与已有的输入目录一样是只读的平台输入：

| 文件                 | 内容                                                                                                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failure.json`       | 哪一次校验、时间、候选的树；`changedPaths`（内置实现者不许自己跑 git，`GD/builtinResources.ts:111`）；`failures`、`forPeople`、`notRun`、`omitted`、`superseded`、`workspaceChanged`；以前各次没通过的校验（时间、缺了什么、那一轮有没有改动文件）；`files`：下面每个文件对应哪个方案、哪一步、原来的路径 |
| `execution-<n>.json` | 每个校验方案一份，原样                                                                                                                                                                                                                                                                                    |
| `logs/<n>.txt`       | 每一步输出的最后 64 KiB，原字节                                                                                                                                                                                                                                                                           |
| `reports/<n>`        | 报告文件的原字节（JUnit XML 等，二进制也行），不是存储里包了一层 JSON 的那种                                                                                                                                                                                                                              |
| `earlier/<n>.json`   | 这份依据下以前每一轮实现的完整报告，新的在前，最多 10 份                                                                                                                                                                                                                                                  |
| `care.json`          | 合并请求之后才有：工作区里没提交的改动是为谁做的——任务上下文里还没解决的评审意见（`development.problem-set`）、流水线失败的摘要、那一轮给评审意见的答复（`development.review-resolution`）                                                                                                                |

- 文件名用编号：步骤名可以含 `/` 与 `:`（`DA/domain/verificationProfile.ts:31`），两步可能收同一个路径。对照在 `failure.json` 的 `files`。
- 日志与报告按摘要从证据存储直接放进工作区：`EvidenceArtifactPort.materializeBlob`（`DA/application/ports/evidenceArtifacts.ts:23`），两种部署都有实现，`DA/infrastructure/uploadPlacement.ts:206` 已经这样用。不经 `writeText`：它在托管部署上是命令行参数，超过约 1.1 MB 就失败（跑过）。
- 输入里另有一份索引 `materials.verificationFailure`：`{ verificationId, failures, forPeople, omitted, rounds }`。代理、工作流、程序三种工具都收得到。日志不进提示词，只作为文件（RFC-310 design §3.5）。
- 上限：清单 50 条；一个报告文件 2 MiB；一份材料 64 个文件、16 MiB；写成文本的几个 JSON 各 512 KiB。先放失败的步骤的，再放别的。放不下的写进 `omitted`，带名字、大小与原因（太大、文件太多）。
- 材料随这一轮冻结，所以同一轮的每一次重试读到的一样。

提示词前面的一段：

> 这是一次修复：上一次整次验证没有通过。先读 `<目录>/verification/failure.json`，再看其中列出的文件，找出原因。日志里的绝对路径来自校验用的副本，对应当前工作区里的同名相对路径。在现有改动上继续，不要从头重写；不要放宽需求，不要删除或跳过测试。
> 平台只采用本轮的报告：追溯和测试引用要写全部改动，不能只写这次修复。以前各轮的报告在 `<目录>/verification/earlier/`，仍然正确的部分照抄；每一份缺了什么，`failure.json` 里写着。完成后平台会重新执行整次验证。

失败已经过期时（§5），“在现有改动上继续，不要从头重写”换成：“这次失败之后工作区变了：合并请求有了新的提交，或又做完了一轮。先看这些失败在现在的代码上还成不成立，不成立的不用改。”

最后一句按有没有合并请求分两种：

- 还没有：“交付说明写全部改动：它会成为提交说明与合并请求的标题和说明。”
- 已经有：“提交说明写这次修复改了什么；合并请求的标题与说明已经发布，不会再改。工作区里还没有提交的改动是为 `care.json` 里的意见做的，保留它们。”合并请求的标题与说明只在创建时写（`INT/application/mrEnsure.ts:155-173`），之后的提交只含新的改动。

## 7. 请求

同一个地址，正文多一个可选的 `repair: { verificationId }`。回答与今天相同：202 `{ eventId, caseId, queued }`。批准沿用，不重新审核。

能不能开始只看 §8 的状态，`available` 才行；不另存“谁在修哪一次”。

| 情形                                                                          | 回答                                                                                                                                    |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 状态是 `available`，而且 `verificationId` 就是那一次                          | 202                                                                                                                                     |
| 同一个 `requestId`、同样的正文                                                | 202，同一个 `eventId`（已有的规则）                                                                                                     |
| `requested`：已经有实现请求在等或在跑                                         | 409 `graph-repair-already-requested`（新）                                                                                              |
| `busy`：任务正在做别的，或有校验在等                                          | 409 `graph-repair-busy`（新）                                                                                                           |
| `superseded`、`unverified`；`verificationId` 不是最近一次，或那一次其实通过了 | 409 `graph-repair-verification-outdated`（新）                                                                                          |
| `nothing-to-repair`、`conflict`                                               | 409 `graph-repair-nothing-to-repair`（新）                                                                                              |
| `unreadable`                                                                  | 409 `graph-repair-evidence-unreadable`（新）                                                                                            |
| `expired`                                                                     | 409 `graph-case-expired`（新）                                                                                                          |
| 批准之后设计改过；没有批准或已撤回；正文不对                                  | 照旧：409 `graph-basis-stale`；422 `graph-implementation-not-approved`、409 `graph-review-no-longer-valid`；422 `graph-request-invalid` |
| 任务已经结束                                                                  | 409 `graph-case-terminal`。今天是没有代码的 500（`GD/caseIntake.ts:76` 抛普通 `Error`），顺带改掉                                       |

不带 `repair` 的请求与今天逐字节相同。“重新验证候选”在 `requested` 时答 409 `graph-repair-already-requested`，按钮不能点：实现请求排在校验之前（`GD/employeeType.ts:317-330`），先修完再校验，结果会对不上。

## 8. 给页面的状态

`GET /api/development-designs/:id/evidence` 与验收页的 `snapshot` 多一块。最近一次完成的校验通过了、或还没有校验过、或任务已经结束时，`repair` 是 `null`：

```ts
repair: {
  state:
    | 'available'
    | 'expired'
    | 'requested'
    | 'busy'
    | 'superseded'
    | 'unverified'
    | 'unreadable'
    | 'conflict'
    | 'nothing-to-repair'
  verificationId: string
  basisId: string
  reviewReceiptId: string
  failures: VerificationFailure[]
  forPeople: VerificationFailure[]
  notRun: { profile: string; step: string }[]
  omitted: { path: string; bytes: number; reason: 'too-large' | 'too-many' }[]
  /** Rounds of this basis that a repair started, and whether the last of them changed any file. */
  repairs: { rounds: number; lastChangedNothing: boolean }
  /** The round after this verification did not finish; its changes will be dropped. */
  unfinishedRound: boolean
  published: boolean
  limits: boolean
} | null
```

从任务的投影里算（它已有 `case`、`inbox`、`activeRound`、`rounds`，`DE/application/runtimeService.ts:1396-1455`；取法同 `GD/caseIntake.ts` 的 `inspect`）。投影多一个字段：任务的时限到哪一刻为止。时限在 digital-employee 自己的策略里（`DE/application/runtimeService.ts:3030`），停住的原因要到试着继续一次之后才写，靠它认会晚：第 5 天停住的任务到第 35 天还会显示按钮，点了之后永远在等。

| 状态                | 条件，按这个次序                                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expired`           | 任务超过自己的时限（默认建立后 30 天，`DE/domain/model.ts:1132`）                                                                                                                               |
| `requested`         | 有已经受理的实现请求：在收件箱里等、还没有进收件箱（请求记录是 `accepted`，它的 `eventId` 收件箱里还没有，`GD/designCommands.ts:159-160`；受理之后约一秒），或正在跑的一轮是 `implement-change` |
| `busy`              | 有在等的 `verification-requested`，或任务不是 `blocked`                                                                                                                                         |
| `superseded`        | 合并请求的事件在收件箱里等，或工作区的基线与那次校验存下的不同                                                                                                                                  |
| `unverified`        | 那次校验之后有做完的轮次（§5 的三种）                                                                                                                                                           |
| `unreadable`        | 那一次的记录读不出来                                                                                                                                                                            |
| `conflict`          | 没通过的是合并冲突的候选：发起那次校验的是 `publish-conflict`                                                                                                                                   |
| `nothing-to-repair` | 清单里没有能交给工具的                                                                                                                                                                          |
| `available`         | 其余                                                                                                                                                                                            |

轮数数的是带着 `repair` 的 `implementation:<轮>`，不数没通过的校验：“重新验证候选”也会多一次校验。

看的是**最近一次完成的校验**，不管它属于哪一轮实现：合并请求之后的校验挂在交接过的那一轮上（`GD/mrCare.ts:265-270`），拿“最近一轮实现”去配会配不上。

没有 MCP 工具、没有命令行能发起实现（今天就没有，`BT/architecture/rfc329McpSurfaceLedger.ts:302`），不加。

## 9. 校验脚本启动不了

`runStep`（`DA/application/verificationRunner.ts:10-60`）先认出要跑的文件，再执行。认不出的今天就是失败的步骤；认得出却启动不了的，今天抛错，这一轮崩掉。

改为：文件认得出之后，**启动时出的错**都算这一步没通过，`exitCode: null`、`notStarted: 'failed'`，错误的原文写进这一步的日志。没有执行权限是 `EACCES`，格式不对是 `ENOEXEC`，第一行写的解释器不存在、或带 Windows 换行是 `ENOENT`（跑过，Bun 1.4.3）。例外有两个，都不是脚本的错，照旧抛错，由平台重试（`DE/application/runtimeService.ts:2670-2709`）：

- 工作目录不见了，同样是 `ENOENT`：启动失败之后看一眼目录在不在。
- 机器一时不够用：`EAGAIN`、`EMFILE`、`ENFILE`、`ENOMEM`（跑过前两个：脚本是对的，句柄或进程数用完时就是它们）。

托管部署：帮助程序把 `spawn-failed` 写成回执的一种结果（`DA/infrastructure/crewstation/taskImageVerification.ts:190-193`），平台照结果处理并照常释放保留的工作区（`crewstationVerification.ts:87-101`）；任务容器里的帮助程序可能是旧版本，它仍抛 `hosted-verification-spawn-failed: …`，平台按这个前缀认成同一种结果，自己释放保留的工作区，不再发 `dispose`：旧版本没有写下 `result.json`，`dispose` 也会失败（`taskImageVerification.ts:75-79`、`crewstationVerification.ts:110-115`）。帮助程序本身连不上，仍是这一轮出错，照旧重试。

这个执行器旧链也在用：那里它从“对账时抛错”变成 `verification-failed:<方案>`，任务照旧停住。

## 10. “已处理，继续工作”接在实现那一步

今天继续之后的那一轮拿到的是一个“继续”事件，里面没有请求，于是被拒（`DE/application/runtimeService.ts:3261-3267`、`GD/reactionMaterial.ts:93-94`）。改为：`implement-change` 遇到“继续”事件时，从任务的 `rounds` 里取最近没跑成的那一轮，读它的计划（`EmployeeReactionRoundQueryPort.frozenPlan`，`DE/public/types.ts:202-217`）；它自己也是“继续”的，就再往前一轮。找到的是实现请求，连同它的 `repair` 一起接着做；没有，照旧拒绝。不从 `scene:<轮>:<次>` 里找：那是准备好之后才写的最后一步（`GI/employeeWorkspace.ts:278-288`），准备时就失败的一轮没有它，会找到更早、已经做过的请求。

- 找到之后做与按钮相同的核对：设计在批准之后改过、批准已撤回，都不继续，停住的原因写 §7 的那几句。
- 工作区接着上一轮留下的改动做，不恢复（与 §5 的第二段相反，见 proposal §5 第 4 件）。越界的一轮照 §5 的第一段先恢复。
- `implementation:<轮>` 里存下请求的编号，以后查得到这份报告答的是哪个请求。

## 11. 合并请求之后

合并请求建好之后的每次修复，发布之前也要过图校验（`GD/mrCare.ts:242-288`），记录是同一种，所以 §8 的状态与按钮两处通用。

- 由按钮开始的一轮，工作区就是维护用的那个，基线是已发布的头，结果是同一个合并请求的下一个提交（已有行为，`BT/rfc396-mr-bridge.test.ts:736-791`）。材料多一份 `care.json`（§6）。
- 平台自己安排的维护（评审意见、流水线）不带校验失败的材料：它们各有自己的证据，而且只有在上一次校验之后又有新事件时才会开始。
- 合并冲突的候选在自己的副本里（`DA/application/employeePlatformWorkItems.ts:1921-1934`），按钮开始的一轮看不到它，所以没有按钮（proposal §2 非目标）。推送之后任务不会自己醒：能让停住的任务继续的只有四种图请求（`GD/employeeType.ts:318-333`），所以文字里要写明再点“已处理，继续工作”。
- 候选形不成时，发布之前的那一步在校验之前就停了（`DA/application/employeePlatformWorkItems.ts:1541-1555`）。改为经同一个函数写一条没通过的记录，按钮照样有。候选形成了、却与要发布的不是同一棵树的（`GD/verification.ts:99-106`）仍不写记录：那不是工具的错，再继续一次就会重新形成。

## 12. 页面

`GF/GraphRequirementReview.tsx:338-348` 的失败提示里加按钮，放在“重新验证候选”旁边；旧的一版设计页面（`GF/GraphDesignEvidence.tsx`）同样。窗口是新组件 `GF/GraphRepairDialog.tsx`，用 `Dialog`、`NoticeBanner`、`Field`，没有自写的样式。没有编辑权的人看得到提示，看不到按钮（与“重新验证候选”同一条规则，`GF/GraphDesignEvidence.tsx:186-190`）。§8 的每一种状态都有一句；“已处理，继续工作”在任务页（`FE/routes/employee-cases.$caseId.tsx:987`），文字里写明到那里去点。

| 位置                                 | 中文                                                                                                                           | English                                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 提示，两种都有                       | 整次候选验证未通过：{{tool}} 项可以交给实现工具修复，{{people}} 项需要人处理。                                                 | Candidate verification failed: {{tool}} items can go to the implementing tool, {{people}} need a person.                                                                                                               |
| 提示，只有交给工具的                 | 整次候选验证未通过，{{tool}} 项都可以交给实现工具修复。                                                                        | Candidate verification failed. The implementing tool can take all {{tool}} items.                                                                                                                                      |
| 提示，只有人的                       | 整次候选验证未通过，{{people}} 项都需要人处理。                                                                                | Candidate verification failed. All {{people}} items need a person.                                                                                                                                                     |
| 按钮                                 | 把失败交给实现工具修复                                                                                                         | Hand the failures to the implementing tool                                                                                                                                                                             |
| 已受理（代替按钮）                   | 已经有一个实现请求，做完后会自动重新验证。                                                                                     | An implementation request is already in progress. The candidate is verified again when it finishes.                                                                                                                    |
| 正在进行（代替按钮）                 | 任务正在进行，等这一步的结果。                                                                                                 | The task is working. Wait for the result of this step.                                                                                                                                                                 |
| 合并请求有了新变化（代替按钮）       | 合并请求有了新的变化，这次失败可能已经过时。请到任务页点“已处理，继续工作”，先处理它。                                         | The merge request has changed, so this failure may be out of date. Choose “Resolved, continue work” on the task page first.                                                                                            |
| 还没有验证结果（代替按钮）           | 上一轮已经做完，还没有验证结果。请到任务页点“已处理，继续工作”。                                                               | The last round finished but has no verification result yet. Choose “Resolved, continue work” on the task page.                                                                                                         |
| 记录读不出来（代替按钮）             | 失败的执行记录暂不可读，请先重新验证候选。                                                                                     | The failed run cannot be read right now. Verify the candidate again first.                                                                                                                                             |
| 超过时限（代替按钮）                 | 任务已超过时限，不能再继续。请新建任务，或直接在代码里修改。                                                                   | This task is past its time limit and cannot continue. Create a new task, or change the code directly.                                                                                                                  |
| 冲突候选（代替按钮）                 | 这次没通过的是合并冲突的修复。请在合并请求里解决冲突并推送，再到任务页点“已处理，继续工作”，任务会重新读取。                   | What failed is the repair of a merge conflict. Resolve the conflict in the merge request and push, then choose “Resolved, continue work” on the task page. The task reads the merge request again.                     |
| 窗口标题                             | 修复失败的验证                                                                                                                 | Repair the failed verification                                                                                                                                                                                         |
| 窗口说明                             | 实现工具会在没通过的候选上继续，并拿到下面这些失败的日志与报告。完成后自动重新验证整个候选。沿用已批准的依据，不需要重新审核。 | The implementing tool continues on the candidate that failed and gets the logs and reports of the failures below. The whole candidate is then verified again. The approved basis stays valid; no new review is needed. |
| 要重新确认的                         | 代码与报告变化后，已作出的人工验收、对限制的裁决都要重新确认。                                                                 | After the code and the report change, manual acceptances and rulings on limitations have to be given again.                                                                                                            |
| 有上限时                             | 修复也计入任务的时长与 token 上限，用完任务就结束。                                                                            | The repair counts towards the task's time and token limits; the task ends when they are used up.                                                                                                                       |
| 轮数                                 | 已修复 {{count}} 轮，仍未通过。                                                                                                | {{count}} repair rounds so far, still failing.                                                                                                                                                                         |
| 没有改动                             | 上一轮没有改动任何文件。                                                                                                       | The last round changed no file.                                                                                                                                                                                        |
| 没跑成的一轮                         | 上一次修复没有做完，它留下的改动会丢掉。                                                                                       | The last repair did not finish; the changes it left will be dropped.                                                                                                                                                   |
| 没有运行                             | 第一个失败之后的步骤没有运行：{{steps}}。                                                                                      | Steps after the first failure did not run: {{steps}}.                                                                                                                                                                  |
| 没有放进去                           | 有 {{count}} 个文件太大或太多，没有放进去；仍可在证据里查看。                                                                  | {{count}} files were left out because they are too large or too many. They remain available in the evidence.                                                                                                           |
| 按钮                                 | 取消 ／ 开始修复                                                                                                               | Cancel / Start repair                                                                                                                                                                                                  |
| `graph-repair-already-requested`     | 与“已受理”同一句                                                                                                               | same as above                                                                                                                                                                                                          |
| `graph-repair-busy`                  | 与“正在进行”同一句                                                                                                             | same as above                                                                                                                                                                                                          |
| `graph-repair-verification-outdated` | 这次失败之后又有了新的改动或验证结果，请先看最新的。                                                                           | There are newer changes or a newer verification result. Look at the latest state first.                                                                                                                                |
| `graph-repair-nothing-to-repair`     | 这次验证没有可以交给工具修复的失败项。                                                                                         | This verification has no failure the tool can repair.                                                                                                                                                                  |
| `graph-repair-evidence-unreadable`   | 与“记录读不出来”同一句                                                                                                         | same as above                                                                                                                                                                                                          |
| `graph-case-expired`                 | 与“超过时限”同一句                                                                                                             | same as above                                                                                                                                                                                                          |
| `graph-case-terminal`                | 任务已经结束。                                                                                                                 | This task has ended.                                                                                                                                                                                                   |

失败的种类各有一个词（两种语言），`summary` 原样显示。

## 13. RFC-294 演进与失败模式

全部落在 `development-automation`：规则在 `domain`，读侧与命令在 `application`，文件在 `infrastructure`。不引入新的跨模块依赖，没有偏离项。顺带还掉的：`GD/caseIntake.ts` 一处没有代码的普通 `Error`；校验执行器把“启动不了”当崩溃的那条路；越界的改动留在图任务的工作区里。
看到但没有动的：经典数字员工存检查点的办法相同（`DA/application/employeeWorkspace.ts:1042-1046`），它只在那一轮的任务做完时判越界，应当有同一处毛病（只读过代码，没有跑过）；记进积压。
留下的：旧链上点名 `verification.repair` 的几处（`DA/domain/capabilityDefinition.ts:28,138`、`DA/domain/agentEnvelope.ts:81`、`DA/engine/envelope/semanticValidators.ts:375-390`、`FE/data/policyFactCatalog.ts:123`），随旧链删除。

| 情形                                 | 结果                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 请求收下之后进程停了                 | 请求记录、事件、那一轮都已落库，按同一个键继续；不会有第二轮                                                                                                                                                                                                                           |
| 两个人先后点                         | 后一个答 409 `graph-repair-already-requested`；恰好同时的，收件箱同一种请求只留最新的一条（`DE/infrastructure/runtimeStore.ts:1332-1346`）                                                                                                                                             |
| 交付时发现已发布的头不是校验时的那个 | 照旧停在 `graph-mr-candidate-baseline-changed`                                                                                                                                                                                                                                         |
| 工具忽略“报告要写全部”               | 费一轮；下一轮拿得到原因                                                                                                                                                                                                                                                               |
| 发布之后，修复没有改代码却换了标题   | 照旧拒绝 `graph-mr-publication-inputs-changed`                                                                                                                                                                                                                                         |
| 读校验记录的地方遇到没有候选的记录   | 今天会抛 `TypeError`：`GD/deliveryBridge.ts:418-433`、`:506-524`（从旧到新逐条看完成的记录，之后每一次交接都会断），`GD/acceptanceReview.ts:54-72`，`GD/evidenceAcceptance.ts:147`、`:195`，`GD/limitationReview.ts:91`、`:107`，`GD/platformWorkItems.ts:206`。都改走同一个函数（§3） |
| 请求受理之后，合并请求先变了         | 开工时再核对一次，不恢复旧的改动，工具被告知（§5）                                                                                                                                                                                                                                     |
| 旧的页面配新的后端                   | 没有按钮，其余不变                                                                                                                                                                                                                                                                     |

## 14. 测试策略

后端用例两种引擎都跑。

| 用例                                                                                                    | 要抓住的错误                                                                          |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 失败 → 请求修复 → 这一轮拿到的全部内容                                                                  | 工具不知道失败了什么（今天）                                                          |
| 第一轮删一个文件、改名一个，第二轮只改一个文件：候选、提交与文字；第二轮换场景重试                      | 只交付了修复；丢了第一轮；删掉的回来                                                  |
| 报告只写修复：再失败，清单点名缺的；下一轮拿到它与以前两轮的报告                                        | 当成通过；只给了不完整的那份                                                          |
| 每一种失败一例；“第一个失败就停”；没有一处没通过而清单是空的                                            | 种类、步骤写错；没有运行的算成失败；没有原因也没有按钮                                |
| 没有执行权限的脚本、解释器不存在、工作目录不在、机器一时不够用；单机、托管、旧的帮助程序                | 崩掉（今天）；把环境的错算成脚本的错；旧的帮助程序抛错之后还发 `dispose`              |
| 只剩人工验收、限制、没有环境、合并冲突的候选                                                            | 把人的事交给工具                                                                      |
| 人工验收不通过：不重新校验，按钮就在；意见在，人的编号不在提示词与文件里                                | 多按一次；RFC-099 的边界                                                              |
| 200 条失败、5 MiB 的报告、500 个文件、二进制报告、步骤名含 `/` 与 `:`                                   | 没有上限；悄悄丢掉而不写明；托管上写不进去                                            |
| §8 的每一种状态与次序；§7 的每一种回答                                                                  | 正在校验时又开一轮；同时有两种请求                                                    |
| 修复那一轮崩掉、留下半截改动 → 再点修复：从没通过的候选开始；“继续”：改动还在                           | 日志与工作区对不上；白做                                                              |
| 工具留下符号链接之后：报告合格、报告不合格、崩掉、超时，各一例 → 下一轮开工前恢复，“继续”与修复都能开始 | 永远开不了工（今天）；只管住了正常结束的那一种                                        |
| 代理、工作流、程序各作一次工具；同一轮重试                                                              | 只有代理拿得到；第二次重试材料不同                                                    |
| 在 `implement-change` 停住后“继续”；其间设计改过；准备时就失败的一轮                                    | `graph-explicit-work-request-missing`（今天）；按旧依据做；接了更早的、已经做过的请求 |
| 修复做完、验证崩掉（连不上帮助程序）                                                                    | 做完的改动被当成没跑成的丢掉                                                          |
| 候选形不成 → 修复 → 通过 → 交接到合并请求                                                               | 没有候选的记录弄断交接                                                                |
| 有人往合并请求推送：还没处理；处理过；修复受理之后才推送                                                | 拿已经不在的失败去修；把别人的推送撤掉                                                |
| 任务过了时限，还没有试着继续过                                                                          | 按钮还在，点了永远在等                                                                |
| 合并请求之后：评审修复没通过 → 按钮 → `care.json` 有那条意见，同一个合并请求多一个提交                  | 工具把还没提交的改动撤掉                                                              |
| 没有 `failures` 的旧记录                                                                                | 今天停着的任务用不上                                                                  |
| 不带 `repair` 的再次实现：输入与今天逐字节相同                                                          | 改到了别的路                                                                          |
| 页面：每一种 `state`，两种语言，没有编辑权，每一种错误；“重新验证候选”在 `requested` 时不能点           | 点了没有反应的按钮                                                                    |
| 浏览器用例一条，自己一个文件（用仓内的假运行时）：失败 → 窗口 → 修复 → 通过 → 交付的文字                | 各部分都对，接不起来                                                                  |

保持不动、一直是绿的：内置资源与类型的几份锁定用例（`BT/digital-employee-type-package-drift.test.ts`、`BT/rfc628-graph-catalog.test.ts`、`BT/rfc396-registration.test.ts`）。

## 15. 设计门

2026-12-25～26，一位只读评审，只审功能，没有看过作者的结论。第一稿的判断是“方向对，还不能给用户看”：必须改 3、应该改 10、小项 9。逐条对过源码，除下面两条外都照折入：

- 必须改：删掉与改名的文件会回来（单独修掉，proposal §0）；没跑成的一轮留下的东西挡住以后每一轮（§5）；有合并请求事件在等时请求不开始（单独修掉）。
- 应该改：旧链还有两个入口（proposal §0）；“一次只修一轮”看得太少（§7、§8 改成按任务的状态）；“继续”跳过了核对（§10）；人工验收不出按钮（§4）；有的失败没有种类（§4）；冲突候选（§11）；看护轮的改动没有说明（§6 `care.json`）；以前的报告两处说法不同（§6）；写文件的办法不存在（§6）；任务自己的时限（§8）。
- 没有照办的两条：①评审建议没跑成的一轮之后一律恢复——只对修复这样做，“继续”接着留下的改动做（理由在 proposal §5 第 4 件），越界的改动当场恢复；②评审建议把失败的证据交给下一次冲突修复——不做，冲突修复没有办法由人发起，只有合并请求变了才会重来，那时旧的证据已经对不上。

**第二次复看**（2026-12-26，同一位评审看改过的文字）：方向与多数回答是对的；必须改 3、应该改 5、小项 4，另有几句用户会读错。逐条对过源码，都成立，照折入：

- 必须改：崩掉、超时的一轮从来没有被判过越界，符号链接照样挡住以后每一轮（§5 第一段）；修复做完、验证崩掉时，做完的一轮会被当成没跑成的丢掉（`unverified`）；有人往合并请求推送之后，修复对着已经不在的失败做，还可能把那次推送撤掉（`superseded` 与开工时的再核对）。
- 应该改：“继续”可能接到更早的请求（§10）；冲突候选的文字让人干等（`conflict`）；没有候选的记录弄断交接（§3、§13）；时限没有来源、也认得太晚（§8）；机器一时不够用不算脚本的错（§9）。
- 小项：合并请求之后候选形不成也写记录（§11）；轮数按带 `repair` 的实现算（§8）；`busy` 与 `unreadable` 各有自己的话（§12）；受理之后约一秒里按钮会回来（§8）。
- 有一处与评审的写法不同：评审建议过期的修复“不做，任务照常往下走”。运行时没有“受理了又不做”的一步，加一个要再改 digital-employee。改为：合并请求有事件在等时不给按钮，受理之后才变的那一小段照样开一轮，在新的代码上做、不恢复旧的改动。
