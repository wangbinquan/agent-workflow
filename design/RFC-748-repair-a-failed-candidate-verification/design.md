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

| 部分                                                                                  | 放在哪里                                                                                                                                             |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 失败的种类、哪些能交给工具、清单的上限、停住原因的一句话                              | 新 `DA/domain/graph-development/verificationFailure.ts`，纯函数                                                                                      |
| 校验记录里写下 `failures`、当时工作区的基线、是哪一步发起的；候选形不成时也写一条记录 | `GD/verification.ts`。它写记录时每一种都知道，不去解析中文句子                                                                                       |
| 读校验记录                                                                            | 同一个函数，新 `GD/verificationRecords.ts`。没有候选的记录只给失败清单用；别处（§13）看不到它                                                        |
| 给页面的状态、给一轮的材料、对请求的核对                                              | 新 `GD/verificationRepair.ts`，命令、工作区与证据查询三处共用                                                                                        |
| 请求上的 `repair`                                                                     | `GD/designCommands.ts` 的 `requestImplementation`；`DA/inbound/http/graphDesignRoutes.ts`                                                            |
| 开工前收拾上一轮；从没通过的候选开始；文件放进这一轮的目录；提示词前面的一段          | `GI/employeeWorkspace.ts` 的 `prepare`；`materialInstructions` 这个口子已经有（`TE/composition/required-ports.ts:19`）                               |
| `implementation:<轮>` 里记下它的请求与它修的是哪一次校验                              | `GD/executionConsumption.ts`                                                                                                                         |
| “继续”时找回请求                                                                      | `GD/reactionMaterial.ts`                                                                                                                             |
| 接线                                                                                  | `DA/composition/graphDevelopment.ts`                                                                                                                 |
| 被合并请求的消息顶掉的下一步：记住它，读完合并请求之后接着做（§17）                   | 新 `DE/domain/interruptedWork.ts`；新 `DA/domain/graph-development/interruptedWork.ts` 与 `GD/interruptedWork.ts`，由 `GD/deliveryLifecycle.ts` 调用 |
| 换工作区时中途停下，也有一份完整的（§18）                                             | `packages/backend/src/modules/source-control/application/employeeCaseWorkspace.ts`；开工前先看一眼：新 `DA/application/sceneReady.ts`                |

**`implement-change` 的报告格式不能改**：它的文字印在已经发布的内置实现者里，启动时逐字节比对（`GD/builtinResources.ts:48-52`、`GD/builtinCatalog.ts:109-119`），改了每一处安装都起不来。

别的模块改两个。digital-employee 改四处：任务投影多一个字段，写明任务的时限（§8）；停住的任务有受理了的请求时，排在前面的定时复核不再挡住它（§16）；被消息顶掉的下一步记在那一轮的计划里（§17）；等着的请求什么时候轮到，有的停住要先有人看过，先提的排在后开始的工作之后（§17）。source-control 改一处：换工作区的办法（§18）。设计时查出、需要改别的模块的三处缺陷（proposal §0）单独修，先于本 RFC：恢复检查点时工作区与检查点完全一致（source-control）；任何一个在等的请求都能让停住的任务继续、超过时限的任务不再反复恢复（digital-employee）。

## 4. 失败的种类

| 种类                                                                                                                                   | 交给工具               | 从哪里知道；升级前的旧记录怎么推出来                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `candidate-invalid`：没有改动、写了不许写的路径、符号链接、受保护的上传文件变了                                                        | 是                     | 形成候选时的代码与说明（`GD/verification.ts:90-97`）。今天直接返回，不写记录；改为写一条没通过的记录                                         |
| `step-failed`、`step-timeout`                                                                                                          | 是                     | 每一步的 `ok`、`timedOut`、`exitCode`；旧记录读 `execution.json`                                                                             |
| `program-missing`、`program-not-started`                                                                                               | 是                     | 步骤结果里新增的 `notStarted: 'missing' \| 'failed'`。旧记录里 `exitCode: null` 又没有超时的都是 `program-missing`（启动不了的今天不留记录） |
| `behavior-failed`                                                                                                                      | 是                     | 行为核对 `result: 'failed'`；旧记录同上                                                                                                      |
| `trace-invalid`                                                                                                                        | 是                     | 报告里的追溯没有对应的已核对记录。说明写出每条追溯缺的是哪一样：依据里的需求或核对、文件、符号、测试文件、测试名                             |
| `requirement-untraced`                                                                                                                 | 是                     | 依据里的需求没有已核对的追溯                                                                                                                 |
| `test-reference-missing`                                                                                                               | 是                     | 设计点名了测试，方案没有运行，`testReferencesChecked` 为假。说明写明：要有一条对得上的追溯点名它，只写在 `testRefs` 里不算                   |
| `acceptance-failed`                                                                                                                    | 是，只给意见，不给是谁 | **读的时候现算**：恰好这个候选、这份依据最近的一次人工验收是不通过                                                                           |
| `acceptance-pending`                                                                                                                   | 否                     | **读的时候现算**：同上，还没有验收                                                                                                           |
| `expectation-unconfirmed`                                                                                                              | 否                     | **读的时候现算**：同上，还没有验收，而且设计里这一条的预期还没有确认。这时人工验收点不了“通过”，要先在设计里确认，再重新审核                 |
| `behavior-inconclusive`                                                                                                                | 否                     | 行为核对 `inconclusive` 或 `not-run`（`GD/behaviorVerification.ts:38-43`、`:142-147`）：设计里的模型或上限造成的                             |
| `check-names-no-test`                                                                                                                  | 否                     | 设计里的执行核对没有点名测试（旧格式的设计允许，`DA/domain/graph-development/arrangements.ts:53,67`）                                        |
| `limitation-reported`、`environment-unknown`、`environment-changed`、`profile-unavailable`、`structure-invalid`、`evidence-unreadable` | 否                     | 报告与校验各处的判断（`GD/verification.ts:164-249`、`:277-322`、`:446-471`）                                                                 |
| `other`                                                                                                                                | 否                     | 上面都不是时，原句照抄                                                                                                                       |

- **没通过的校验至少有一条。** `failures` 为空而结果是没通过时，用 `limitations` 的句子补成 `other`；用例枚举 `GD/verification.ts` 里每一处把结果记成没通过的地方。
- 人工验收的几种不写进记录：验收是在校验之后才记的，写进去就过期了。所以人把验收判为不通过之后，按钮马上出现。只差人工验收时，保留今天那句“补证后需重新验证”。
- 方案设成“第一个失败就停”时，后面没有运行的步骤另列 `notRun`，不算失败。

清单的一条：`{ key, kind, summary（≤400 字符）, profile?, step?, exitCode?, evidenceFiles? }`。`key` 稳定（种类加方案加步骤、或需求编号），页面用它翻译种类；`summary` 照旧是中文，与服务端写的其他原因相同。

停住的原因由清单生成，不超过 2,000 字符：前几条写全，其余写“另有 N 项”。四处用同一个函数：`GD/platformWorkItems.ts:202`，看护的三处 `DA/application/employeePlatformWorkItems.ts:1566-1570`、`:1655-1659`、`:1930-1934`。

## 5. 一轮修复从哪里开始

**开工前先收拾上一轮。** 图任务的每一轮（不只是修复）存检查点之前，按判越界的同一套规则看一遍工作区，不管上一轮怎么结束的：做完、崩溃、超时、报告不合格。留下了符号链接或写了不许写的地方，就恢复到那一轮开始之前。硬链接、改动超过 10,000 个文件或 128 MiB 只让那一轮自己的结果不算数，下一轮照样开得了工，所以不恢复，它做的还在。要用的都有：每一轮第一次开工时存下了开工前的快照与检查点（`GI/employeeWorkspace.ts:248-277`）。

今天只有正常结束、报告也读得懂的一轮才会被判：`TE/application/digitalEmployeeExecution.ts:529-537` 在唯一的调用 `:574` 之前就返回，`GI/employeeWorkspace.ts:318-350` 在 `:368` 之前就返回；判了越界，东西也还留在工作区里。于是以后每一轮都存不了检查点，“继续”与重新实现都永远失败（跑过：`workspace checkpoint contains symlink: node_modules/.bin/tool`）。

合并请求建好之后，看护的几轮（评审、流水线）由经典员工的适配器准备，用的是同一个工作区，开工前同样先收拾。它们许写哪里由那个适配器自己定，这里只看符号链接。平台把流水线证据写进工作区之前也先收拾：放到后面再收拾，刚到的证据会跟着一起被去掉。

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
| `care.json`          | 合并请求之后才有：工作区里没提交的改动是为谁做的——任务上下文里还没解决的评审意见（`development.problem-set`）、流水线里失败与被取消的检查、那一轮给评审意见的答复（`development.review-resolution`）                                                                                                      |

- 文件名用编号：步骤名可以含 `/` 与 `:`（`DA/domain/verificationProfile.ts:31`），两步可能收同一个路径。对照在 `failure.json` 的 `files`。
- 日志与报告按摘要从证据存储直接放进工作区：`EvidenceArtifactPort.materializeBlob`（`DA/application/ports/evidenceArtifacts.ts:23`），两种部署都有实现，`DA/infrastructure/uploadPlacement.ts:206` 已经这样用。不经 `writeText`：它在托管部署上是命令行参数，超过约 1.1 MB 就失败（跑过）。
- 输入里另有一份索引 `materials.verificationFailure`：`{ verificationId, failures, forPeople, omitted, rounds }`。代理、工作流、程序三种工具都收得到。日志不进提示词，只作为文件（RFC-310 design §3.5）。
- 上限：清单 50 条；一个报告文件 2 MiB；一份材料 64 个文件、16 MiB；写成文本的几个 JSON 各 512 KiB（托管部署上它们走命令行，引号、反斜杠、换行各占两个字符，再编码一次：最坏 1.40 MB，上限 1.57 MB；在 Linux 容器里用真的帮助程序跑过）。先放失败的步骤的，再放别的。放不下的写进 `omitted`，带名字、大小与原因（太大、文件太多）。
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

| 情形                                                                                                                                                  | 回答                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 状态是 `available`，而且 `verificationId` 就是那一次                                                                                                  | 202                                                                                                                                     |
| 同一个 `requestId`、同样的正文                                                                                                                        | 202，同一个 `eventId`（已有的规则）                                                                                                     |
| `requested`：已经有实现请求在等或在跑                                                                                                                 | 409 `graph-repair-already-requested`（新）                                                                                              |
| `busy`：任务正在做别的，或有校验在等                                                                                                                  | 409 `graph-repair-busy`（新）                                                                                                           |
| `superseded`、`unverified`；`verificationId` 不是最近一次，或那一次其实通过了；任务在等别的事，而代码在那次失败之后已经变了，`repair` 是 `null`（§8） | 409 `graph-repair-verification-outdated`（新）                                                                                          |
| `nothing-to-repair`、`conflict`                                                                                                                       | 409 `graph-repair-nothing-to-repair`（新）                                                                                              |
| `unreadable`                                                                                                                                          | 409 `graph-repair-evidence-unreadable`（新）                                                                                            |
| `expired`                                                                                                                                             | 409 `graph-case-expired`（新）                                                                                                          |
| `unapproved`：批准之后设计改过，没有批准，或已撤回。另有：正文不对                                                                                    | 照旧：409 `graph-basis-stale`；422 `graph-implementation-not-approved`、409 `graph-review-no-longer-valid`；422 `graph-request-invalid` |
| 任务已经结束                                                                                                                                          | 409 `graph-case-terminal`。今天是没有代码的 500（`GD/caseIntake.ts:76` 抛普通 `Error`），顺带改掉                                       |

不带 `repair` 的请求与今天逐字节相同。“重新验证候选”在 `requested` 时答 409 `graph-repair-already-requested`，按钮不能点：实现请求排在校验之前（`GD/employeeType.ts:317-330`），先修完再校验，结果会对不上。

工具的修改还没有做完，也答这一句，不管是哪一种：实现，或评审意见、流水线、合并冲突的修复；正在做的，与做到一半停住的（崩溃、超时、报告不合格），都算。工作区里是写了一半的东西，校验的会是那一半，“已处理，继续工作”也不再接着它做。这时按钮可以点，点了写明原因，后半句说怎么办（§12）。规则在 `GD/verificationRepair.ts` 的 `halfDone`：

- 从最近一轮做完的往后数，只要有一轮启动过就算。工具从来没有启动过的不算，它什么都没有写；工作区后来按别的提交重建过的也不算，那一半已经不在了。
- 合并冲突的修复在自己的副本里做，工作区里没有它的东西，但任务还欠着它：最近一轮就是它、没有做完的，算。

修复的按钮照旧：它从没通过的候选重新开始。

## 8. 给页面的状态

`GET /api/development-designs/:id/evidence` 与验收页的 `snapshot` 多一块。下面几种情形 `repair` 是 `null`，页面上没有 §12 的提示和按钮：

- 还没有校验过，或最近一次完成的校验通过了；
- 任务已经结束；
- 任务在等别的事（`waiting`），没有人请求过实现或校验（按下表 `requested` 与 `busy` 的算法），而且那次失败之后代码已经变了：合并请求有事件在收件箱里等，工作区的基线变了，或那之后又做完了一轮。升级前的记录没有存基线，分不清，也算这一种。

其余情形：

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
    | 'unapproved'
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

| 状态                | 条件，按这个次序                                                                                                                                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expired`           | 任务超过自己的时限（默认建立后 30 天，`DE/domain/model.ts:1132`）                                                                                                                                                                                               |
| `requested`         | 有已经受理的实现请求：在收件箱里等、还没有进收件箱（请求记录是 `accepted`，它的 `eventId` 收件箱里还没有，`GD/designCommands.ts:159-160`；受理之后约一秒），或正在跑的一轮是 `implement-change`                                                                 |
| `busy`              | 有已经受理、还没有做完的校验、澄清或审核（从受理算起；第一版设计的“重新验证候选”从进了收件箱算起），或任务的状态是 `active`。任务在 `waiting` 时自己看一眼流水线，不算；任务停着时，在停住的那一轮开始之前提的也不算：它排在停住的工作后面（§17），自己不会开始 |
| `superseded`        | 合并请求的事件（生命周期、评审意见、冲突）在收件箱里等，或工作区的基线与那次校验存下的不同。任务停住说做完的修改不在了（§17）的，也是这一种，并且排在 `requested` 之前：等着的请求要有人看过那一句才会开始                                                      |
| `unverified`        | 那次校验之后有做完的轮次（§5 的三种）                                                                                                                                                                                                                           |
| `unreadable`        | 那一次的记录读不出来                                                                                                                                                                                                                                            |
| `conflict`          | 没通过的是合并冲突的候选：发起那次校验的是 `publish-conflict`                                                                                                                                                                                                   |
| `nothing-to-repair` | 清单里没有能交给工具的                                                                                                                                                                                                                                          |
| `unapproved`        | 那份依据的批准不能用了：批准之后设计或代码基线变过，后来的审核没有通过，批准撤回了或读不出来                                                                                                                                                                    |
| `available`         | 其余                                                                                                                                                                                                                                                            |

**任务在等别的事时。** 没通过的校验一定把任务停在 `blocked`；到了 `waiting`，就是后来又走了别的步骤。提不提示，看走的是哪一种：

- 读到了合并请求的新提交，或那之后又做完了一轮：这次失败说的代码已经不在了，不提示。这时按要求复核的页面写的还是本 RFC 之前的那一句“整次候选验证尚未通过，请查看限制和缺口。补证后需重新验证。”，第一版设计的页面什么都不写。
- 澄清了设计，或把同一份依据又审了一次：代码、依据、候选都没有变，交付仍然被这次失败挡着。做的时候写 `busy`，做完之后提示与按钮照旧，点了从没通过的候选开始。设计因此改过、原来的批准不能用了的，写 `unapproved` 那一句，没有按钮。

批准稿把 `waiting` 一律算成 `busy`：页面会写“任务正在进行，等这一步的结果”，其实任务在等，而且这句话在合并请求阶段会一直挂到合入。2026-12-28 改成一律不提示，实现门（§19）指出澄清或再审一次之后按钮就没有了，于是改成现在这样。

任务在 `waiting` 时为一件新的事开始一步，状态要等这一步做完才变（`DE/infrastructure/runtimeStore.ts` 的 `createRound`），所以这时只看状态不够：

- 人要求的事，从受理到做完都算在做：校验、澄清、审核写 `busy`，实现写 `requested`。一次澄清或审核可以开着几天；这时点了修复，等到澄清改了设计、审核说了不同意，那一轮做完也交付不了，还要重新审核、再实现一次。
- 任务自己看一眼流水线，不算：没有结果时会一再复核，不然提示会跟着一再变。
- 一件事要接着走几步时，从第二步起任务是 `active`，这段时间写 `busy`。

代码已经不在了的失败，澄清或审核开着的时候也不提示：不提示的规则排在时限与 `busy` 之前。

合并请求建好之后，“预览实现依据”会先把设计的代码基线移到已发布的提交（`GD/designCommands.ts:462-476`，早于本 RFC），原来的批准跟着不能用了：没有人改过设计，状态也会从 `available` 变成 `unapproved`。合并请求之前预览什么都不改。

轮数数的是带着 `repair` 的 `implementation:<轮>`，从这份依据最近一次通过之后数起；不数没通过的校验：“重新验证候选”也会多一次校验。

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
- 合并冲突的候选在自己的副本里（`DA/application/employeePlatformWorkItems.ts:1921-1934`），按钮开始的一轮看不到它，所以没有按钮（proposal §2 非目标）。在等的任务推送之后会自己去读；停住的不会自己醒，能让它继续的只有四种图请求（`GD/employeeType.ts:318-333`），所以文字里写明这时还要点“已处理，继续工作”。人推送完往往马上就点，比平台下一次看合并请求（没有 webhook 时 30 秒一次）早；所以 `publish-conflict` 先问一次代码托管：合并请求已经是别的提交，或者关闭、合入了，就不再校验这个旧的候选，直接去重新读取。问不到就照旧。
- 候选形不成时，发布之前的那一步在校验之前就停了（`DA/application/employeePlatformWorkItems.ts:1541-1555`）。改为经同一个函数写一条没通过的记录，按钮照样有，停住的原因也取自清单。候选形成了、却与要发布的不是同一棵树的（`GD/verification.ts:99-106`）仍不写记录：那不是工具的错，再继续一次就会重新形成。

## 12. 页面

`GF/GraphRequirementReview.tsx:338-348` 的失败提示里加按钮，放在“重新验证候选”旁边；旧的一版设计页面（`GF/GraphDesignEvidence.tsx`）同样。窗口是新组件 `GF/GraphRepairDialog.tsx`，用 `Dialog`、`NoticeBanner`、`Field`，没有自写的样式。没有编辑权的人看得到提示，看不到按钮（与“重新验证候选”同一条规则，`GF/GraphDesignEvidence.tsx:186-190`）。§8 的每一种状态都有一句；“已处理，继续工作”在同一页的“概览”页签（`FE/routes/employee-cases.$caseId.tsx:987`），文字里写明页签的名字：提示自己在“设计工作区”页签。

| 位置                                    | 中文                                                                                                                                                             | English                                                                                                                                                                                                                                                                 |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 提示，两种都有                          | 整次候选验证未通过：{{tool}} 项可以交给实现工具修复，{{people}} 项需要人处理。                                                                                   | Candidate verification failed: {{tool}} items can go to the implementing tool, {{people}} to a person.                                                                                                                                                                  |
| 提示，只有交给工具的                    | 整次候选验证未通过，{{tool}} 项都可以交给实现工具修复。只有 1 项时：整次候选验证未通过，有 1 项可以交给实现工具修复。                                            | Candidate verification failed. The implementing tool can take all {{tool}} items. / Candidate verification failed. 1 item can go to the implementing tool.                                                                                                              |
| 提示，只有人的                          | 整次候选验证未通过，{{people}} 项都需要人处理。只有 1 项时：整次候选验证未通过，有 1 项需要人处理。                                                              | Candidate verification failed. All {{people}} items need a person. / Candidate verification failed. 1 item needs a person.                                                                                                                                              |
| 按钮                                    | 把失败交给实现工具修复                                                                                                                                           | Hand the failures to the implementing tool                                                                                                                                                                                                                              |
| 已受理（代替按钮）                      | 已经有一个实现请求，做完后会自动重新验证。                                                                                                                       | An implementation request is already in progress. The candidate is verified again when it finishes.                                                                                                                                                                     |
| 正在进行（代替按钮）                    | 任务正在进行，等这一步的结果。                                                                                                                                   | The task is working. Wait for the result of this step.                                                                                                                                                                                                                  |
| 合并请求有了新变化（代替按钮）          | 合并请求有了新的变化，这次失败可能已经过时。请到“概览”页签点“已处理，继续工作”，先处理它。                                                                       | The merge request has changed, so this failure may be out of date. Choose “Resolved, continue work” on the “Overview” tab first.                                                                                                                                        |
| 还没有验证结果（代替按钮）              | 上一轮已经做完，还没有验证结果。请到“概览”页签点“已处理，继续工作”。                                                                                             | The last round finished but has no verification result yet. Choose “Resolved, continue work” on the “Overview” tab.                                                                                                                                                     |
| 记录读不出来（代替按钮）                | 失败的执行记录暂不可读，请先重新验证候选。                                                                                                                       | The failed run cannot be read right now. Verify the candidate again first.                                                                                                                                                                                              |
| 超过时限（代替按钮）                    | 任务已超过时限，不能再继续。请新建任务，或直接在代码里修改。                                                                                                     | This task is past its time limit and cannot continue. Create a new task, or change the code directly.                                                                                                                                                                   |
| 冲突候选（代替按钮）                    | 这次没通过的是合并冲突的修复。请在合并请求里解决冲突并推送，任务会重新读取；任务停着的话，还要到“概览”页签点“已处理，继续工作”。                                 | What failed is the repair of a merge conflict. Resolve the conflict in the merge request and push; the task reads it again. If the task has stopped, also choose “Resolved, continue work” on the “Overview” tab.                                                       |
| 批准不能用了（代替按钮）                | 这份实现依据的批准已经不能用：批准之后设计或代码基线变过，批准已撤回，或者后来的审核没有通过。请重新预览并提交审核，批准后再发起实现。                           | The approval of this basis no longer holds: the design or the code it starts from has changed since, the approval was withdrawn, or a later review did not approve it. Preview the basis again and request a new review. Once it is approved, start the implementation. |
| 窗口标题                                | 修复失败的验证                                                                                                                                                   | Repair the failed verification                                                                                                                                                                                                                                          |
| 窗口说明                                | 实现工具会在没通过的候选上继续，并拿到下面这些失败的日志与报告。完成后自动重新验证整个候选。沿用已批准的依据，不需要重新审核。（批准不能用了的，没有最后一句。） | The implementing tool continues on the candidate that failed and gets the logs and reports of the failures below. The whole candidate is then verified again. The approved basis stays valid; no new review is needed.                                                  |
| 要重新确认的                            | 代码与报告变化后，已作出的人工验收、对限制的裁决都要重新确认。                                                                                                   | After the code and the report change, manual acceptances and rulings on limitations have to be given again.                                                                                                                                                             |
| 有上限时                                | 修复也计入任务的时长与 token 上限，用完任务就结束。                                                                                                              | The repair counts towards the task's time and token limits; the task ends when they are used up.                                                                                                                                                                        |
| 轮数                                    | 已修复 {{count}} 轮，仍未通过。                                                                                                                                  | {{count}} repair rounds so far, still failing.                                                                                                                                                                                                                          |
| 没有改动                                | 上一轮没有改动任何文件。                                                                                                                                         | The last round changed no file.                                                                                                                                                                                                                                         |
| 没跑成的一轮                            | 上一次修复没有做完，它留下的改动会丢掉。                                                                                                                         | The last repair did not finish; the changes it left will be dropped.                                                                                                                                                                                                    |
| 没有运行                                | 第一个失败之后的步骤没有运行：{{steps}}。                                                                                                                        | Steps after the first failure did not run: {{steps}}.                                                                                                                                                                                                                   |
| 没有放进去                              | 有 {{count}} 个文件太大或太多，没有放进去；仍可在证据里查看。                                                                                                    | {{count}} files were left out because they are too large or too many. They remain available in the evidence.                                                                                                                                                            |
| 按钮                                    | 取消 ／ 开始修复                                                                                                                                                 | Cancel / Start repair                                                                                                                                                                                                                                                   |
| `graph-repair-already-requested`        | 有一轮实现或修复还没有做完，做完后会自动重新验证。停住了的话，请到“概览”页签点“已处理，继续工作”；那里没有这个按钮，就重新发起实现。                             | An implementation or a repair is not finished yet. The candidate is verified again when it finishes. If it has stopped, choose “Resolved, continue work” on the “Overview” tab; if that button is not there, request the implementation again.                          |
| `graph-repair-busy`                     | 与“正在进行”同一句                                                                                                                                               | same as above                                                                                                                                                                                                                                                           |
| `graph-repair-verification-outdated`    | 这次失败之后又有了新的改动或验证结果，请先看最新的。                                                                                                             | There are newer changes or a newer verification result. Look at the latest state first.                                                                                                                                                                                 |
| `graph-repair-nothing-to-repair`        | 这次验证没有可以交给工具修复的失败项。                                                                                                                           | This verification has no failure the tool can repair.                                                                                                                                                                                                                   |
| `graph-repair-evidence-unreadable`      | 与“记录读不出来”同一句                                                                                                                                           | same as above                                                                                                                                                                                                                                                           |
| `graph-case-expired`                    | 与“超过时限”同一句                                                                                                                                               | same as above                                                                                                                                                                                                                                                           |
| `graph-case-terminal`                   | 任务已经结束。                                                                                                                                                   | This task has ended.                                                                                                                                                                                                                                                    |
| `graph-implementation-not-approved`     | 这份实现依据没有得到批准，请重新提交审核。                                                                                                                       | This basis is not approved. Request a new review.                                                                                                                                                                                                                       |
| `graph-review-no-longer-valid`          | 这份批准已经撤回或读不出来，请重新提交审核。                                                                                                                     | The approval was withdrawn or cannot be read. Request a new review.                                                                                                                                                                                                     |
| 种类 `expectation-unconfirmed` 与要做的 | 验收的预期没有确认。先在设计里澄清并确认预期，再重新审核。                                                                                                       | Expectation not confirmed. Clarify and confirm the expectation in the design first, then have it reviewed again.                                                                                                                                                        |

失败的种类各有一个词（两种语言），`summary` 原样显示。窗口里的次序：不能开始的原因，说明，已经修过几轮，没跑成的一轮会丢掉什么，要重新确认的，上限，然后才是交给工具的、没有运行的、没有放进去的，最后是留给人的。清单可以很长，要先知道的不放在它后面。开着窗口时任务结束了，窗口写 `graph-case-terminal` 那一句，不能再点；关上窗口，上一次的错误也一起去掉。`expired` 时“重新验证候选”同样不能点。

## 13. RFC-294 演进与失败模式

主体落在 `development-automation`：规则在 `domain`，读侧与命令在 `application`，文件在 `infrastructure`。另有两处在它们自己的模块里：记住被顶掉的一步是 digital-employee 的计划（§17），换工作区是 source-control 的用例（§18）；都经已有的 `public/` 合同用到，不引入新的跨模块依赖，没有偏离项。顺带还掉的：`GD/caseIntake.ts` 一处没有代码的普通 `Error`；校验执行器把“启动不了”当崩溃的那条路；越界的改动留在图任务的工作区里。
看到但没有动的：经典数字员工存检查点的办法相同（`DA/application/employeeWorkspace.ts:1042-1046`），它只在那一轮的任务做完时判越界，应当有同一处毛病（只读过代码，没有跑过）；记进积压。
留下的：旧链上点名 `verification.repair` 的几处（`DA/domain/capabilityDefinition.ts:28,138`、`DA/domain/agentEnvelope.ts:81`、`DA/engine/envelope/semanticValidators.ts:375-390`、`FE/data/policyFactCatalog.ts:123`），随旧链删除。

| 情形                                                                             | 结果                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 请求收下之后进程停了                                                             | 请求记录、事件、那一轮都已落库，按同一个键继续；不会有第二轮                                                                                                                                                                                                                           |
| 两个人先后点                                                                     | 后一个答 409 `graph-repair-already-requested`；恰好同时的，收件箱同一种请求只留最新的一条（`DE/infrastructure/runtimeStore.ts:1332-1346`）                                                                                                                                             |
| 交付时发现已发布的头不是校验时的那个                                             | 照旧停在 `graph-mr-candidate-baseline-changed`                                                                                                                                                                                                                                         |
| 工具忽略“报告要写全部”                                                           | 费一轮；下一轮拿得到原因                                                                                                                                                                                                                                                               |
| 发布之后，修复没有改代码却换了标题                                               | 照旧拒绝 `graph-mr-publication-inputs-changed`                                                                                                                                                                                                                                         |
| 读校验记录的地方遇到没有候选的记录                                               | 今天会抛 `TypeError`：`GD/deliveryBridge.ts:418-433`、`:506-524`（从旧到新逐条看完成的记录，之后每一次交接都会断），`GD/acceptanceReview.ts:54-72`，`GD/evidenceAcceptance.ts:147`、`:195`，`GD/limitationReview.ts:91`、`:107`，`GD/platformWorkItems.ts:206`。都改走同一个函数（§3） |
| 请求受理之后，合并请求先变了                                                     | 开工时再核对一次，不恢复旧的改动，工具被告知（§5）                                                                                                                                                                                                                                     |
| 工具做到一半，或做完还没有发布，合并请求来了消息                                 | 先读合并请求，再接着做被顶掉的那一步（§17）                                                                                                                                                                                                                                            |
| 做完还没有发布，别人往合并请求推送了提交                                         | 工作区换成新的代码，那些修改不在了；任务停住，写明怎么办（§17）                                                                                                                                                                                                                        |
| 换工作区换到一半，进程停了                                                       | 旁边那份完整的移回来，再开工（§18）                                                                                                                                                                                                                                                    |
| 升级之后不恢复备份、直接换回以前的版本（`docs/release-upgrade-rollback.md` §3f） | 以前的版本读不了两样。没有候选的校验记录：最近一次是它的，在那里打不开设计的证据页；有过一条的，在那里交付不了。带着被顶掉的一步（§17）的一轮：换回去的那一刻正好没有做完的，在那里接不下去。都只是报错，不改数据，换回新版本就接着走。读 v0.20.1 的代码得出，没有跑过                 |
| 旧的页面配新的后端                                                               | 没有按钮，其余不变                                                                                                                                                                                                                                                                     |

## 14. 测试策略

后端用例两种引擎都跑。

| 用例                                                                                                                                             | 要抓住的错误                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| 失败 → 请求修复 → 这一轮拿到的全部内容                                                                                                           | 工具不知道失败了什么（今天）                                                          |
| 第一轮删一个文件、改名一个，第二轮只改一个文件：候选、提交与文字；第二轮换场景重试                                                               | 只交付了修复；丢了第一轮；删掉的回来                                                  |
| 报告只写修复：再失败，清单点名缺的；下一轮拿到它与以前两轮的报告                                                                                 | 当成通过；只给了不完整的那份                                                          |
| 每一种失败一例；“第一个失败就停”；没有一处没通过而清单是空的                                                                                     | 种类、步骤写错；没有运行的算成失败；没有原因也没有按钮                                |
| 没有执行权限的脚本、解释器不存在、工作目录不在、机器一时不够用；单机、托管、旧的帮助程序                                                         | 崩掉（今天）；把环境的错算成脚本的错；旧的帮助程序抛错之后还发 `dispose`              |
| 只剩人工验收、限制、没有环境、合并冲突的候选                                                                                                     | 把人的事交给工具                                                                      |
| 人工验收不通过：不重新校验，按钮就在；意见在，人的编号不在提示词与文件里                                                                         | 多按一次；RFC-099 的边界                                                              |
| 200 条失败、5 MiB 的报告、500 个文件、二进制报告、步骤名含 `/` 与 `:`                                                                            | 没有上限；悄悄丢掉而不写明；托管上写不进去                                            |
| §8 的每一种状态与次序；§7 的每一种回答                                                                                                           | 正在校验时又开一轮；同时有两种请求                                                    |
| 修复那一轮崩掉、留下半截改动 → 再点修复：从没通过的候选开始；“继续”：改动还在                                                                    | 日志与工作区对不上；白做                                                              |
| 工具留下符号链接之后：报告合格、报告不合格、崩掉、超时，各一例 → 下一轮开工前恢复，“继续”与修复都能开始                                          | 永远开不了工（今天）；只管住了正常结束的那一种                                        |
| 评审修复崩掉、超时并留下符号链接 → “继续”；没有留下链接 → “继续”；之后才到的流水线证据                                                           | 看护的一轮永远开不了工；半截改动白做；刚到的证据被一起去掉                            |
| 代理、工作流、程序各作一次工具；同一轮重试                                                                                                       | 只有代理拿得到；第二次重试材料不同                                                    |
| 在 `implement-change` 停住后“继续”；其间设计改过；准备时就失败的一轮                                                                             | `graph-explicit-work-request-missing`（今天）；按旧依据做；接了更早的、已经做过的请求 |
| 修复做完、验证崩掉（连不上帮助程序）                                                                                                             | 做完的改动被当成没跑成的丢掉                                                          |
| 候选形不成 → 修复 → 通过 → 交接到合并请求                                                                                                        | 没有候选的记录弄断交接                                                                |
| 有人往合并请求推送：还没处理；处理过；修复受理之后才推送                                                                                         | 拿已经不在的失败去修；把别人的推送撤掉                                                |
| 失败之后任务已经往下走，在等别的事；这时有人请求，或任务正在做一步                                                                               | 写着“任务正在进行”，其实在等，一直挂到合入；请求了却看不到                            |
| 失败之后澄清一次设计；同一份依据再审一次；批准了新的依据；设计改过                                                                               | 提示与按钮没有了，失败却还挡着交付；给出按钮，点了又被拒绝                            |
| 工具做到一半、两步之间、校验没跑成、校验没通过、崩掉之后，合并请求来了消息：目标分支动了、别人推送了、外部审批、连不上一次、连着来几件、中途合入 | 做到一半的工作被忘掉，或在换过的工作区上接着做（§17）                                 |
| 两件请求一起等着：澄清在前、实现在后，或反过来；实现中途停住；先提的“重新验证候选”                                                               | 做完的实现没有下文；停住的原因没有人看到；拿旧的一轮核对新的代码                      |
| 崩掉之后人要求澄清设计，后来又来消息；上一个版本排好的一轮                                                                                       | 人已经改了主意，旧的一步又回来；读不懂没有这个键的计划                                |
| 换工作区的每一步都停一次；旁边放着一份工作区时，每一种要看工作区的步骤                                                                           | 在删了一半的工作区里接着做；没有工作区而永远开不了工（§18）                           |
| 流水线的修复没通过图校验 → 按钮 → 同一个合并请求多一个提交                                                                                       | 只有评审意见那一种走得通                                                              |
| 崩掉的一轮留下硬链接、很大的文件；下一轮写下输入之后没有开始成                                                                                   | 白做：下一轮其实开得了工；平台自己写的文件算在那一轮头上                              |
| 任务过了时限，还没有试着继续过                                                                                                                   | 按钮还在，点了永远在等                                                                |
| 合并请求之后：评审修复没通过 → 按钮 → `care.json` 有那条意见，同一个合并请求多一个提交                                                           | 工具把还没提交的改动撤掉                                                              |
| 合并冲突的修复没通过 → 人解决并推送 → 马上点“继续”，平台还没有看到那次推送                                                                       | 把旧的候选再校验一遍，又停在同一个原因上                                              |
| 没有 `failures` 的旧记录                                                                                                                         | 今天停着的任务用不上                                                                  |
| 不带 `repair` 的再次实现：输入与今天逐字节相同                                                                                                   | 改到了别的路                                                                          |
| 页面：每一种 `state`，两种语言，没有编辑权，每一种错误；“重新验证候选”在 `requested` 与 `expired` 时不能点；开着窗口时任务结束                   | 点了没有反应的按钮                                                                    |
| 浏览器用例一条，自己一个文件（用仓内的假运行时）：失败 → 窗口 → 修复 → 通过 → 交付的文字                                                         | 各部分都对，接不起来                                                                  |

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

## 16. 写代码与第一次运行之后

上文写的是设计；做的时候与它不同、或它没有写到的，都在这里。上文里说错的几句已经改正。

**用户看得见的**

- **受理了的请求不再被定时复核挡住**（`DE/application/runtimeService.ts` 的 `planOneReaction`）。停住的任务收下一个请求，前面又排着一次到点的流水线复核时，任务醒来、又停下，请求一直不开始。现在只有写明能打断“继续”的事件才打断它，排在哪里都算数；定时复核等着。经典类型也走这条规则：它的内置作业里，能打断的几种事件本来就排在最前面，结果不变；自己调过事件优先级、把流水线排在评审前面的作业，评审意见从此不用等前面那次到点的复核。
- **`superseded` 不看定时复核**：它只说明又过了一段时间。算进去的话，发布之后几乎每一次失败都没有按钮。
- **“已修复 N 轮，仍未通过”从最近一次通过之后数起**：修好过又坏了的，前面那几轮不算“仍未通过”。
- 还没有校验过、或最近一次通过了，这时带 `repair` 的请求答 `graph-repair-verification-outdated`。
- §12 的表之外，页面另有：要由人处理的每一种写明做什么（AC-4），窗口里的两个小标题，英文的单数。`expired` 与 `conflict` 时，提示把失败都算作“需要人处理”，因为没有一项能交给工具。
- 最近一轮没有形成候选时，再前面那个候选可能还算通过；提示照样显示。
- 存着的人工验收读不出来时，那一条写“暂不可读，先重新验证候选”，不再像没有验收过。
- **合并请求建好之后，头一件事就是合并冲突的，冲突修复从来开不了工**，再点几次“已处理，继续工作”都一样。这是本 RFC 之前就有的，第一次运行用例时查出。冲突修复用的副本要从任务的工作区抄两个平台目录（需求、流水线）；图任务交接过来的工作区里，要等有哪一轮或哪一次流水线往里写过，它们才存在。改为图任务缺了就不抄，经典任务照旧必须有（`DA/application/employeeWorkspace.ts`）。
- **评审或流水线修复那一轮崩溃、超时，又留下了符号链接的，再点几次“已处理，继续工作”都开不了工**（`workspace checkpoint contains symlink: …`）。§5 说的是图任务的每一轮，第一遍写的只管到图适配器准备的那几轮；看护的几轮漏了，读代码时发现，用例去掉这一段就红。现在也先收拾（`DA/application/employeeWorkspace.ts`、`DA/application/employeePlatformWorkItems.ts` 的 `collect-pipeline`，规则仍是 `GI/employeeWorkspace.ts` 里的一份）。经典任务照旧（§13）。
- **合并冲突由人解决、推送之后马上点“已处理，继续工作”，任务又停在同一个原因上**，要等平台自己看到那次推送（没有 webhook 时最多 30 秒）再点一次才行。proposal §2 说“照旧……任务会重新读取”，原来的代码其实做不到。在编译出来的程序上走的时候发现；`publish-conflict` 改为先问一次代码托管（§11）。经典任务照旧（proposal §2 非目标）。
- 评审修复什么都没改时，停住的原因也取自清单（§11）。第一次运行时它还是原来那句带英文代码的话。
- **澄清一次设计，没有改到的核对也要全部重新确认，再重新审核。** 这是本 RFC 之前就有的（`DA/domain/graph-development/arrangements.ts`）：采纳澄清的结果时，没有改到的条目前后是同一个对象，先删了确认再去读它，就没有了。不修的话，澄清之后批准一定作废，§8 说的“提示与按钮照旧”做不到。现在没有改到的保留确认，意思变了的照旧去掉。
- **设计工具照要求不写 `confirmation`，也会让每一项核对都算改过，批准作废。** 也是以前就有的，实现门复查时查出（§19）。平台自己告诉设计员“不得生成 confirmation”，输出格式里这一项可以没有；答案里没有它，核对就与交出去的那份不同，版本加一，批准里写的还是旧版本，页面说“设计改过”，其实什么都没有改。现在每一项核对的确认一律取自交给工具的那份设计，不看工具写了什么，新加的一项没有（`DA/domain/graph-development/arrangements.ts` 的 `withGivenConfirmations`）：确认是人的，工具给不了，也去不掉；还作不作数，仍在采纳时按意思判断。工具写的设计有两处进来，用同一个函数：任务里的设计与澄清（`GD/executionConsumption.ts`），页面上生成的设计提案，例如“调整图组合”“检查遗漏与例外”（`GD/viewPlanning.ts`）。第一版设计没有确认，照旧。

**只在里面的**

- `failure.json` 多三个键：`report`（没通过的那个候选，它的报告是哪个文件）、`acceptanceComments`（人工验收的意见全文，不写是谁）、`notListed`（超过上限没有列出来的件数）。页面拿到完整的清单，工具最多拿 50 条。
- `care.json` 没有可写的就没有这个文件，失败已经过期时也没有；提示词里说到它的那一句跟着它走。
- 托管部署的启动器自己没启动起来，也算脚本的错：§9 只列两种例外。这两种例外也释放保留的工作区，因为什么都没有启动。
- 看护的一轮留下的东西只查符号链接，不查它写了哪里：它许写哪里由它自己的适配器定。平台自己的目录（`.agent-workflow`）里的链接不查。
- 已经完成的校验再问一次时，只重看四种（声明的限制、环境变了、方案不可用、证据读不出来），其余照记录。
- 一个校验方案整个没有开始，是一条失败；它的步骤不再列进 `notRun`。
- 升级前的冲突候选没有存是哪一步发起的，按当时正在跑的那一轮认。
- 步骤回执的摘要不含 `notStarted`：升级前后同一份回执的摘要不变。
- `structure-invalid` 今天走不到，依据冻结之前就查过结构；它由纯函数的用例看着。
- 候选改动的路径上万时，`execution-<n>.json`（里面有全部路径）自己就会超过 512 KiB，照 §6 不放进去并写明；失败清单与日志不受影响。
- 判断没跑成的一轮留下了什么时，平台自己在那之后写的不算：后面几轮写下的输入、流水线的证据。不去掉的话，会当成那一轮写了不许写的地方，它做的就白费了。
- 发布之前的校验（`GD/mrCare.ts` 的 `beforePublish`），认的是工作区里这些修改属于哪一轮实现：恰好这个候选有过通过的，按那次校验；没有，按修改还在的、最近做完的一轮（在工作区现在的提交上开工，或候选已经发布）；都没有，按上一次交接。实现门建议一律取最近做完的一轮。不能这样：那一轮的修改可能已经跟着重建的工作区去掉了，上一次交接的那一轮也可能从来没有发布出去。

## 17. 合并请求的消息不再顶掉做到一半的工作

一个任务只记一个“下一步”。合并请求有了消息（生命周期、评审意见、冲突、外部审批），平台要先读它，“下一步”就换成 `observe-mr` 或 `observe-approval`；原来排着的那一步没有人记得。于是人点了“按此依据发起实现”或“开始修复”，工具做到一半时有人往目标分支合入了别的东西，做完的修改既不校验也不发布，任务写着在等合入，像是没有这回事。实现门用真的仓库跑出来，修复与普通的再次实现都这样（§19）。

RFC-628（proposal §3、design D3）没有给调度器加“被顶掉的一步”，它从评审的账本里找回没做完的评审修复。实现、校验、交付没有这样的账本，从任务的其他记录里推，分不清“做完了没人校验”与“人已经改了主意”，所以这次动了调度器，只加这一个字段。

**记住**（digital-employee，通用）。消息占了一步的位置时，它开始的那一轮在计划里记下那一步：`interruptedWorkItemRef`，没有就不写。

- 人发起的请求（`resumesBlocked`）是新的主意，不记。它顶得掉的只有提出时正在做的事，见下面“先提的请求排在后开始的工作之后”。
- 往后的每一轮接着带，直到开始的就是那一步，或开始的是人的请求。`observe-approval` 之后的 `observe-mr`、连不上代码托管而停下再继续的 `observe-mr`、停下之后又来的下一条消息，都靠它。
- 看过消息、选了别的一步的，那一步就过去了，以后不再回来：它属于当时的代码，工作区可能已经换过。
- 结算时把它交给类型包；类型包的回答可以是冻结的后继步骤，也可以是它。
- 不改库结构，也不要数字员工类型的新版本：升级时已经开着的任务也适用，以前的计划里没有它，照旧。以前的版本读不懂带着它的计划，直接换回旧程序时见 §13。

**怎么办**（图类型，规则在 `DOM/interruptedWork.ts`，结算在 `GD/interruptedWork.ts`）。读完合并请求、它还开着时，先问做到一半的工作，再问消息要什么；冲突的修复也排在后面，因为它会重建工作区（与 RFC-628 D3 的次序相同）。凡是会按新的提交重建工作区的地方都问：看合并请求（`observe-mr`）、等合入（`wait-merge`）、把冲突的修复推上去（`publish-conflict`）；外部审批（`observe-approval`）之后接着就看合并请求。

| 记着的一步                                                               | 头没有变                                                   | 头变了：工作区已经按新的提交重建                                                                                                       |
| ------------------------------------------------------------------------ | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `implement-change`                                                       | 接着做                                                     | 照样做：在新的代码上开始，并被告知（§5）                                                                                               |
| `verify-change`，实现做完、还没有校验                                    | 接着校验                                                   | 停住，写明修改不在了                                                                                                                   |
| `verify-change`，上一次没有通过，或没有形成候选                          | 再校验一次，按钮回来                                       | 同上                                                                                                                                   |
| `verify-change`，已经通过、还没有发布，人又要求校验一次                  | 接着校验                                                   | 同上                                                                                                                                   |
| `verify-change`，与基线相比没有任何改动，或修改已经在合并请求里          | 不提它                                                     | 不提它：工作区里没有修改在等                                                                                                           |
| `deliver-result`                                                         | 接着交付                                                   | 停住，写明修改不在了                                                                                                                   |
| `publish-mr`                                                             | 接着发布                                                   | 新的头就是自己推上去、没有等到回答的那个提交：接着发布。不是：里面有实现的修改的，停住，写明修改不在了；只有看护的修改的，与下一行相同 |
| `prepare-change`                                                         | 流水线的修复接着做；评审的修复由账本接着做（RFC-628）      | 不提它：流水线会在新的提交上重跑；评审意见还开着，在新的代码上重新修一次                                                               |
| 其他（澄清、审核、看护的其余几步），或没有记着的一步（人已经要求了别的） | 照旧；评审意见正要修、或修到一半停住的，重新看到它，接着修 | 有实现的修改还没有发布的，停住，写明修改不在了；没有的，照旧；评审意见修到一半的，同上一行                                             |

停住时的原因写明怎么办：还需要这些修改，就打开批准过的依据再发起一次实现；不需要，点“已处理，继续工作”。同时把那份修改记成已经不在，所以继续之后不会再绕回来。合并请求已经合入或关闭的，任务照旧结束。

- **这一句要有人看过，任务才继续。** 停住之前就受理、还在等的请求，提的人那时还不知道修改不在了，所以不让任务继续，不然这一句谁都看不到。点“已处理，继续工作”，或停住之后又提了请求，任务才继续；等着的请求留在那里，轮到时照做。别的原因停住的照旧：那件工作开始之后提的请求让它继续。哪一种停住要先看过，由类型包说（`stopHasToBeRead`，经典数字员工没有）；调度器只比较请求的时间与停住的时间（`DE/application/runtimeService.ts` 的 `planOneReaction`）。
- **先提的请求排在后开始的工作之后。** 两件请求一起等着时，先做哪一件由类型定：审核、实现、澄清、校验。后做的那一件是在另一件开始之前提的，所以不顶它的下一步，等它走到底：实现要校验、交付、发布完。中途停住了，也不由它让任务继续，不然停住的原因谁都看不到。例如修改不在了，有一件澄清在等，人照着那一句再发起实现：先把新做完的发布出去，再开始澄清。以前澄清顶掉这次实现的校验，做完的修改留在工作区里，没有下文。想让它先做，再提一次就行，新提的当场开始。
  - 比较的是请求提出的时间，与最近一轮由请求开始的工作的开始时间（`DE/domain/interruptedWork.ts` 的 `comesAfterDueWork`）。中间隔着看合并请求的几轮不影响。让停住的任务继续、选下一轮由谁开始，用的是同一个答案。
  - 要的就是排着的那一步的不用等，由它开始那一步：先提的“重新验证候选”遇上待校验的新实现。校验的是工作区里刚做完的那一轮；以前按提请求时的那一轮，批准、报告、提交说明都对到旧的一轮上。
- **谁的修改要说。** 实现是人要求的，它的修改不在了一定说，没有通过校验的也一样。看护的几轮（评审意见、流水线）没有人要求，合并请求自己会再说缺什么，不说。
- **什么算还没有发布。** 设计上下文写着实现做完了，或校验过的那棵树还没有进合并请求：与上次交给合并请求的候选是同一棵的，看那份候选发布了没有。澄清、审核做完时不改这个结果。每次发布之后就不再有修改在等：发布带上工作区里的全部，评审意见的修复会把还没有发布的实现一起带上。
- **交接不算发布。** 从交接到推上去之间，修改仍然只在工作区里，所以设计上下文到发布时才写 `monitoring`。以前交接就写，这时来一条评审意见，它的修复换掉候选，没有推上去的实现就没有人记得了。
- **与发布过的是同一棵树，也可能是新的工作。** 合并请求在那之后有了别人的提交，实现又把它改了回去：树与上次发布的相同，修改却还没有进合并请求。所以还要看合并请求是不是就在那次发布的提交上。
- **评审意见的修复随工作区走。** 工作区按新的提交重建之后，账本去掉还没有推上去的那几条，下一步就在合并请求里重新看到它们，在新的代码上再修一次；“已收到”不会再发一遍。已经推上去、只差答复的留着，照样答复。以前的版本留下的、停在旧提交上又没有记着推上去的，按没有修好算，再修一次。
- **还没有修好的评审意见，来了别的消息也接着修。** 不带新提交的消息，例如目标分支合入了别的东西、又来了一条意见、流水线有了结果：正要修、或修到一半停住的那几条同样从账本里去掉，下一步重新看到它们。以前它们留在账本里，没有哪一步再去修，要等下一条意见来了才一起修（RFC-628 已知的限制）。修好了、还没有推上去的，由账本接着发布，照旧。
- **冲突的修复推上去之后，也按上表看一次。** 它在自己的副本里做，不带工作区里的修改，推上去之后工作区就按新的提交重建。例如实现没有通过、人先澄清了设计，接着目标分支有了冲突：这时停住，写明修改不在了；继续之后不再发布同一份修复，直接去重新读合并请求。
- **没有形成候选，分两种。** 与基线相比什么都没有改，工作区里就没有东西在等。别的原因（例如上传的文件不见了），做完的修改还在，与没有通过的一样。校验那一步的结果写明是不是前一种（`unchanged`）。
- **自己推上去的提交要认得出来。** 提交一做好就推，推到了、回答没有等到时，合并请求的头变了，变成的是自己那个提交。所以提交一记下，候选的上下文就写上它是哪一个，后面代码托管没有应答也一样（`DA/application/employeePlatformWorkItems.ts` 的 `publish-mr`）。看护的几轮靠它接着发布，评审意见照样得到答复。看到它的时候就记下没有修改在等了，评审意见的账本也记下修复已经推上去，所以人这时先去做别的，以后不会说这些修改不在了，那条意见也照样得到答复，不再修第二次。经典数字员工不写：它没有这条规则，它的页面又会把这个提交显示出来。

没有做的：

- 崩掉的一次澄清或审核，被消息顶掉之后照旧要人再点一次。
- 评审意见的修复推到了、没有等到回答，人这时不点“已处理，继续工作”，先去做别的：答复要等下一次发布，或合并请求的下一条消息。平台还没有看到这次推送时人就去做别的，看到之后工具会再跑一次，没有要改的就只答复。
- 一条评审意见的修复每次都失败：流水线失败了也要等它，每点一次“已处理，继续工作”，都先试这条意见。合并冲突的修复、人发起的实现不受影响。出路是在合并请求里把这条讨论标成已解决，流水线接着就修。
- 任务停住说修改不在了，其实它们已经在合并请求里，有三种：自己推上去、没有等到回答的提交，上面紧接着又有了别人的提交，看不出前一个是自己的；评审意见的修复带上了还没有发布的实现，推到了、没有等到回答，平台还没有看到这次推送，人就先去澄清或再审；升级之前就这样发布过的任务，旧版本的上下文还写着实现做完了，每个任务至多一次。另有一种本来就什么都没有：实现没有改任何文件，还没有校验就来了别人的推送。原因里写着先看合并请求里的代码，看过点“已处理，继续工作”就好。
- 旧版本写的上下文还有相反的一种：做完的修改还在工作区里，上下文写着在等人的请求。别人这时推送，不说。
- 没有东西可校验的一次校验：任务停住说修改不在了，这时不点“已处理，继续工作”、先点“重新验证候选”，那一句就换成“没有形成候选：与基线相比没有任何改动”；自己的推送没有等到回答时先点“重新验证候选”，也一样。之后点“已处理，继续工作”会再校验一次，结果相同。再发起一次实现，或合并请求有了新的消息，就走得下去；修复的按钮也还在。
- 经典数字员工收下这个字段、不用它；它的流水线修复有同一处毛病，登记在积压里。

## 18. 换工作区

重建与恢复都是先拼好一份新的，再换掉旧的。以前是先删旧的，再把新的移过来：删除要时间，进程在这中间停了，留下的半个文件夹看上去还是一个工作区，下一轮就在里面接着做，缺的文件会当作删除交付出去（实现门真的停过进程，4,000 个文件剩 3,690 个）；停在两步之间，就没有工作区，看护的几轮永远开不了工。

改为：旧的先移到旁边（`….replaced`），新的移进来，再删旧的。移动是一步完成的，所以不管停在哪里，总有一份完整的，旧的或新的。

- 要看工作区的每一步，开工前先看它在不在（`DA/application/sceneReady.ts`）；不在而旁边有一份，就移回来。平时只多问一次在不在。移回来是一条新命令，托管部署的任务容器里可能是旧的帮助程序，不认得它，所以只在真的不在时才发；那样的容器换工作区也还是旧的办法，直到换了容器。
- 新的移不进来，旧的当场移回去，照旧报错；旧的删不掉不算错，下一次换的时候一起删。
- 三种换法共用一个函数：第一次准备、按合并请求重建、恢复检查点。经典数字员工用的也是它。
- 停在拼新的那一段时，旁边没拼完的 `.tmp-…` 照旧留着，与以前一样。

## 19. 实现门

2026-12-29，两位只读评审，只审功能，没有看过作者的结论：一位看人看到什么、做什么，一位看材料与轮次。两位的结论都是“改后通过”。逐条对过源码再改；第二位另在代码里放了 52 处错，17 处当时没有用例发现。

- 页面与请求：任务结束时开着的页面与窗口；没跑成的一轮只数已经结束的；`waiting` 的规则（§8）；预期没有确认时的指引（§4）；批准不能用了的状态与文字（§8、§12）；`expired` 时不能重新验证；一项时的中文；关窗去掉错误；窗口里的次序；页签的名字。
- 材料与轮次：合并请求的消息顶掉做到一半的工作（§17）；换工作区中途停下（§18）；追溯与测试引用写明缺的是哪一样（§4）；`care.json` 列出被取消的检查（§6）；硬链接与很大的文件不再让一轮白做（§5）。
- 17 处没有用例发现的：属于本 RFC 的都补了用例；两处走不到，一处去掉了，一处其实有情形，补了用例；搬动过位置的旧规则补了两处，交接时核对“同一棵树、已经通过”的两处没有补，它们本来就没有用例，规则也没有变。
- 与评审的说法不同的：硬链接、超过 10,000 个文件或 128 MiB，下一轮照样开得了工，所以保留那一轮的修改，proposal §5 第 4 件的例外没有变宽；`beforePublish` 认哪一轮（§16）；发布之前那次校验记下的基线（`caseBaselineSha`）用得到：推送其实到了、回答没有等到，接着校验没有通过，修复要从推上去的提交开始。

**复查**（2026-12-30，看人看到什么的那一位又看了一遍改过的代码）：没有必须改，应该改 3、小项 5。逐条对过源码：

- 应该改：设计工具不写确认时批准仍然作废（§16）；任务在 `waiting` 时，澄清或审核还开着就有按钮（§8，proposal §4 本来就写着没有）；一项核对背后的需求、目标、关注点变了，确认要去掉，这一条没有用例，补了三例。
- 小项：批准不能用了的那一句写全原因（§12）；合并请求之后预览会让批准作废，写进 §8；两条规则补了用例（代码不在了排在时限之前，已经受理的请求在代码变了之后照样写着）；关窗时按钮与提示都不在了，焦点落到提示所在的那一部分页面，以前落到页面开头。
- 没有改的一条：窄屏（390 宽）上，提示里的按钮仍在一长串“需要人处理”的下面。窗口里要先知道的几句已经排在清单上面。

看材料与轮次的那一位也又看了一遍：必须改 1（两种情形），应该改 4，小项 3，另查出一处旧缺陷。上一遍里与评审说法不同的两条，这一位看过之后同意。逐条对过源码：

- 必须改：做完的实现仍有两种情形没有下文——没有形成候选、而原因不是“没有改动”；通过之后人又要求校验一次、那次没有跑成。规则改为看修改是不是还只在工作区里，不再逐个列举停在哪一步（§17）。顺着同一条规则又补了一种：先澄清过设计、接着自动修合并冲突，工作区被重建，以前也没有一句话。
- 应该改：没有通过的实现被别人的推送换掉时不出声，现在与别的做完的修改一样停住写明（§17，proposal §4）；崩掉的实现留下写了一半的东西，“重新验证候选”会把它们发布出去，现在不受理（§7）；看护的一轮推送到了、回答没有等到，评审意见从此没有答复，现在认得出自己的提交（§17）；发布之前那次校验选哪一份报告没有用例，补了两例。
- 小项：第一轮实现把东西都写完了才超时，继续之后发现没有要改的，从前算出错，每点一次都一样，现在照工作区里的形成候选（`GI/employeeWorkspace.ts`：以前只看有没有做完的一轮，现在看有没有开过工的一轮）。另两项是话说得不准，写进 §17“没有做的”。
- 旧缺陷：带上传文件的图任务启动不了（2026-10-21 起，`b8d1f9fcc`），单独一个提交修掉。任务已经存下，页面的数据多了一项摘要，不合格式，启动与以后每次打开都报错。沿着上传文件的一路走，又看到一处：只给工具参考的临时文件，请求与页面写的位置在合并请求建好之前是空的，现在一开始就放在那里（`GI/employeeWorkspace.ts`）。
- 一轮可以改 10,000 个文件，交接只收 5,000 个：早就有，记进积压，没有改。

**最后一遍**（2026-12-30，看材料与轮次的那一位，结论“通过”）：十二处少见的情形，都不影响上库。逐条对过源码：

- 等着的请求会让“修改不在了”那一句在有人看到之前就没有。现在要有人看过，任务才继续（§17）。
- 交接之后、推上去之前又审了一次设计，再“重新验证候选”，交接从此做不成（`graph-request-reused-with-different-input`）：交接记录的编号只含依据、候选与发布内容，少了审核那一份，内容变了、编号没有变。现在编号含全部内容，已经写下的记录按内容找，不管编号是哪个版本写的，所以升级时没有做完的交接照样接得上（`GD/deliveryBridge.ts` 的 `prepareHandoff`）。
- 三处不出声：交接过的实现，候选被评审意见的修复换掉之后没有人记得；等合入那一步重建工作区之前没有问；把别人的修改又改回去的实现，树与发布过的相同，就当作已经发布。现在都停住写明（§17）。
- 别人的推送又被撤回之后，评审意见的修复卡在发布那一步，再点几次都一样。现在评审意见在新的代码上重新修，过去了的一步不再回来（§17）。
- “重新验证候选”会把修到一半的评审意见发布出去。现在每一种做到一半的修改都不受理（§7）。
- 推上去了、Git 却报错的那一种没有用例，补了（§17“自己推上去的提交要认得出来”）。
- 随机走出来的一处（同一天，420 串里有 16 串）：正要修、或修到一半停住的评审意见，来了不带新提交的消息就搁下了，要等下一条意见。现在接着修（§17）。
- 没有改的四处写在 §17“没有做的”。修改其实已经在合并请求里、上下文却看不出来的，要在提交做好时再多记一样；旧版本写下的分不清，每个任务至多一次；没有改任何文件的实现，要在看合并请求时再比一遍文件；没有东西可校验的那一次，继续只会重复，出路写在那里。

**改完之后又看了一遍**（同一天，同一位，结论“通过”）：应该改 1，小项 3。逐条对过源码：

- 应该改：照着“修改不在了”那一句再发起实现，停住之前提的澄清会顶掉它的校验，做完的修改没有下文。现在先提的请求排在后面（§17）。照这个样子又看了另外两种等着的请求：审核本来就在实现之前做；“重新验证候选”要的就是待校验的那一步，却按提请求时的那一轮实现去核对，一起改了。
- 小项：自己的推送认出来之后、接着发布之前，人又要求了别的，评审意见就没有答复，现在有（§17）；停住的原因交给页面的那一行没有用例，补了；每次都修不好的评审意见会挡住流水线的修复，不改，写进 §17“没有做的”。
