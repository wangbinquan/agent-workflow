# RFC-744 设计

**路径约定**：`P` = `packages/backend/src/platform/persistence`，`H` = `P/schema/history`，`SO` = `packages/backend/src/modules/system-operations/infrastructure`，`BT` = `packages/backend/tests`，`RU` = `scripts/release-upgrade`；其余从仓库根写起。
行号以提交 `5db8247e9` 为准；写着 `v0.20.1:` 的是 `git show v0.20.1:<路径>` 的行号。

**证据怎样标**：不标的都是读源码得到的。“实跑”是真的程序或真的数据库跑过。“推断”是由源码推出、没有跑。TypeScript 都是草案，没有编译过。

## 0. 与 RFC-294 对齐

### 0.1 落在哪里

| 改动 | 归属 | 层 | 位置 |
| --- | --- | --- | --- |
| 升级时按服务器大版本取历史；启动时只查版本号 | platform（持久化） | 平台机制，不属于任何业务模块 | `P/databaseProviderRuntime.ts`、`H/apply.ts` |
| 同版时用程序自带的目录 | 同上 | 同上 | `H/admission.ts` |
| 历史的来源多收一个大版本 | 同上 | 平台的窄类型 | `H/runtime.ts` |
| 把大版本转给历史的读取函数 | 装配根 | 只转参数，不做判断 | `packages/backend/src/bootstrap/persistenceSchema.ts` |
| 真的旧程序的一段 | 发布工具 | 不进产品程序 | `RU/verify.ts`、`RU/lib/` |

依据：“迁移编号、schema admission 与连接 / 事务由 `platform/persistence` 统一”（`design/RFC-294-backend-layered-target-architecture/design.md:796`）。不涉及任何业务模块，不新增模块、端口、公开入口或跨模块引用。大版本由平台从自己的连接上读，装配根不知道它从哪里来。

### 0.2 承担的演进与留下的债

**承担**：RFC-395 design §13 的“把 `expandOnlySuccessorOf` 推广到两 provider”（`design/RFC-395-database-target-schema-rebuild/design.md:451`），在 PostgreSQL 上兑现；RFC-294 plan §9.3 “先给新旧二进制互开的方案”里 PostgreSQL 的一半。

**留下**：

- 版本行不清理，行又变大了。每个版本应用时都把全部旧行读回核对（`H/apply.ts:84-85`），总量随版本数平方增长。RFC-745 已打算把“旧行的删减”记进积压，本 RFC 只更新那里的数字。
- SQLite 启动时同样为了一个版本号读全部行（`P/databaseProviderRuntime.ts:616-617`）。它的行不变大，本 RFC 不动，记一条积压。
- 旧程序打开升级过的库之后做不了备份，`doctor` 有一项失败，改不了，写进手册。

### 0.3 偏离

没有偏离。

## 1. 今天的代码

### 1.1 旧程序怎样判断

`H/admission.ts` 与 `H/edgeDiff.ts` 在 v0.20.1 与今天逐字节相同；`H/catalog.ts` 只删过没人用的导出。

1. 启动时先读库里最后的版本。库比程序新，就没有版本可应用（`v0.20.1:P/databaseProviderRuntime.ts:781-799`）。
2. 读版本号不小于自己的行，逐行核对摘要（`H/admission.ts:66`、`:73`）。
3. 要求第一行正是自己那一版，之后每行版本加一、前驱摘要接得上、改动是“只增加”的，并用自己的代码重推得到同一条（`H/admission.ts:22-54`、`:79-85`）。两种引擎都能过这一步。
4. 拿最后一版应有的结构与库的实际结构比（`H/admission.ts:97-103`）。两种引擎在这里分开：
   - **SQLite**：用行里存的建表语句在内存库里现建一份来比（`H/admission.ts:158-176`）。什么都不缺。
   - **PostgreSQL**：不现建，要目录。先看最后一行带没带（`H/catalog.ts:119-126`），没有就查程序自带的（`H/catalog.ts:43-62`）。v0.20.1 自带的只到版本 20，行里又没有，于是报 `catalog-artifact-missing`。

### 1.2 行里为什么没有

| 环节 | 今天 |
| --- | --- |
| 类型 | 有位置：`postgresqlCatalog?`，注释写着“随行存下，让旧程序能接纳只增加的后继”（`H/types.ts:81-82`） |
| 写行 | 整个版本对象原样写入（`H/apply.ts:136-146`），对象里有目录就会写进去 |
| 读历史 | 给了大版本就附那一份，取不到就报错；没给、而目录文件又不是恰好一份时，一份都不附（`H/artifacts.ts:157-185`） |
| 能不能给 | 读取函数收一个可选的大版本（`P/schema/schemaHeadSource.ts:16`、`:35-50`） |
| 生产接线 | **没有给**：`history: () => persistenceHistory()`（`packages/backend/src/bootstrap/persistenceSchema.ts:240`）。每版有四份目录，于是一份都不附 |

现有用例没有发现，因为测试自己把目录塞进了行里（`BT/helpers/epoch2HostedSuccessor.ts:124-128`、`BT/helpers/rfc395R2Harness.ts:462-471`）。发布升级的 SQLite 种子也自己带了一份 17 的目录（`RU/lib/seed-epoch2.ts:69`、`:117`），那是夹具写的，不是产品写的。

### 1.3 升级在哪里做

生产里在 PostgreSQL 上应用版本的只有一处：`preparePostgresqlEpoch2`（`P/databaseProviderRuntime.ts:777-798`）。单机启动（`:689`）与托管的迁移作业（`:857`，由 `SO/crewstation/deploymentDatabase.ts:117-123` 以 `schema: 'apply'` 调用）都经过它。托管的服务实例只核对（`packages/backend/src/bootstrap/crewstation.ts:115`）。

每个版本一个事务：建表语句、版本行、当前代次的摘要一起提交（`H/apply.ts:73-159`，`P/postgresql/historySession.ts:6-22`）。整串版本之间没有外层事务，失败就停在上一版。

### 1.4 旧程序在升级过的库上做不到的两件事

都由旧程序里的同一个预检决定（`v0.20.1:P/postgresqlLogicalSource.ts:170-206`），依次比三样，**只要升级过库就至少有一样不同**：

| 次序 | 比什么 | 什么时候不同 | 报错 |
| --- | --- | --- | --- |
| 1 | 表的名单（`:178-192`） | 加过表 | `… table roster does not match the active contract` |
| 2 | 逻辑合同的摘要（`:198-205`） | 没有加表，但改了列、索引或归属：归属、列、索引都在合同里（`P/schema/logicalContract.ts:34-88`） | `… migration history does not match the contract` |
| 3 | 当前代次的合同摘要（`:143-163`） | 应用任何一版都会改写它（`H/apply.ts:147-151`） | `… generation is not the active contract generation` |

- **备份**直接把错误报出来。第 1 种实跑过（版本 30），另两种是推断。
- **`doctor`** 把任何错误都记成一项失败：`postgresql-logical-contract`，`PostgreSQL schema, migration history, or generation fence differs`（`v0.20.1:P/databaseOperationalAdapter.ts:158-178`，由 `v0.20.1:SO/local/doctorDiagnostics.ts:235` 调用）。推断，没有实跑，plan §5 要求跑一次。

### 1.5 实跑记录

2026-12-25，macOS arm64，PostgreSQL 17.12。旧程序是 v0.20.1 的发布资产，SHA-256 `3f942c3d…9609`，与登记文件一致；新程序是本基线的源码。“能开”指 `/health` 返回正常，并登录、新建了一个代理。停在中间的做法是用数据库触发器让写某一行时报错。

| 库的来历 | 谁来开 | 结果 |
| --- | --- | --- |
| v0.20.1 建，今天的代码升 20→30 | v0.20.1 | 打不开，`catalog-artifact-missing` |
| 同上，停在 25 | v0.20.1 | 打不开，同一个代码 |
| 今天的代码新装 | v0.20.1 | 打不开，`non-expand-successor: database version 30 requires a newer epoch-2 binary` |
| 升级时让每行带 17 的目录，升 20→30 | v0.20.1，再换今天的代码 | 都能开 |
| 同上，分别停在 21～29 | v0.20.1 | 九个都能开 |
| 同上，停在 25，旧程序写入后再升完 | 新、旧程序 | 都能开 |
| 21～29 不带，只有 30 带 | v0.20.1 | 能开：判断只看最后一行 |
| 行里带的是 16 的目录，服务器是 17 | **今天的代码** | **打不开**，`catalog-postgresql-major: artifact 16; database 17` |
| 同上 | 今天的代码加 §2.2 的改动 | 能开 |
| 同上 | v0.20.1 | 打不开，同一句 |
| 升级过的 PostgreSQL 库、SQLite 库 | v0.20.1 的 `backup` 命令 | 都失败；没升级的都成功 |

没有跑到的：真的更换服务器大版本（只用别的大版本的目录代替）；旧程序的 `doctor`；托管入口；v0.20.0；带任务的数据；Linux；编译出的新程序。前后各项由 §5 的测试与 plan §5 的验证补上，托管入口由用例覆盖。

“带目录”一组没有改仓库代码，是用测试的替换口（`packages/backend/src/bootstrap/persistenceSchema.ts:266-274`）让升级取带大版本的历史。

## 2. 改动

### 2.1 升级写的每一行带上目录

**接口**（`H/runtime.ts:12`）：

```ts
/** 给了 PostgreSQL 大版本，每个版本必须带那个大版本的目录；取不到就抛 `catalog-postgresql-major`。 */
readonly history?: ((postgresqlMajor?: number) => readonly HistoryVersion[]) | undefined
```

**接线**（`packages/backend/src/bootstrap/persistenceSchema.ts:240`）：

```ts
history: (postgresqlMajor) => persistenceHistory(postgresqlMajor),
```

**升级**（`P/databaseProviderRuntime.ts:777-798`）：

```ts
if (!fresh && mode === 'apply') {
  const connection = await pool.reserve()
  let pending: readonly HistoryVersion[] = []
  try {
    const history = postgresqlHistoryConnection(connection)
    const installed = await readInstalledSchemaVersion(history)
    if (installed < head.contract.version) {
      const major = await readPostgresqlMajor(history)
      pending = (binding.history?.(major) ?? [head]).filter(
        (version) => version.contract.version > installed,
      )
    }
  } finally {
    connection.release()
  }
  for (const version of pending) {
    // 与今天相同：取升级锁，applyHistoryVersion，累计 applied
  }
}
```

- 大版本只在有版本要应用时读，用现成的 `readPostgresqlMajor`（`H/catalog.ts:64-67`），与读版本号同一条连接。
- 历史在应用第一版之前就取好，所以取不到目录时库还没有动。
- 连接要在应用之前还回去：应用时另取连接，连接池上限可能是 1。
- 源码里保留 `installed < head.contract.version` 这段文字，`BT/rfc704-ci-wave4-consolidation.test.ts:266` 锁着它。

**写进行里的**：原来的合同与两份计划，再加服务器当前大版本的那**一份**目录，不是四份。表、列、语句、格式版本都不变。

**每一版都带，而不是只给最后一版带**：判断只看最后一行（`H/admission.ts:67`、`:101`），停在中间时，中间那一版就是最后一行。

**不带大版本取历史的地方照旧**：SQLite 升级（`P/databaseProviderRuntime.ts:627`）、SQLite 恢复（`SO/local/sqliteRestoreGeneration.ts:274`）、旧备份折算（`H/logicalHistory.ts:18`）。

### 2.2 库与程序同版时，用程序自带的目录

今天不分情况，总是先用最后一行带的目录（`H/admission.ts:97-102`）。只做 §2.1，新程序写的最后一行也带目录，于是服务器换大版本之后，新程序拿旧大版本的目录与自己比，报 `catalog-postgresql-major`，直到装上带新版本的程序才恢复。今天没有这个问题，因为行里没有目录，会去查自带的四份。

改法在 `admit`：

```ts
let head = last.artifact
let postgresqlCatalog = options.binary.postgresqlCatalog
if (last.version === options.binary.contract.version) {
  // 与今天相同：不是同一版就报 binary-contract-mismatch
} else {
  // 与今天相同：不是只增加的后继就报 non-expand-successor
  head = successor
  // 程序不认识的版本，只有写它的程序留下的目录可用
  postgresqlCatalog = successor.postgresqlCatalog
}
// …
const expected = await options.catalogCache.expected(
  head[connection.provider],
  options.metaTables,
  postgresqlMajor,
  postgresqlCatalog,
)
```

- 生产里程序自己的最新一版不带目录（读它时不给大版本，`packages/backend/src/bootstrap/persistenceSchema.ts:239`），所以走 `expected` 的第二条路，查自带的四份，与今天完全相同。
- 旧程序打开新库的那条路一字不变。
- 规则只有一句：自己的版本用自己的目录，不认识的版本用行里的。不做“先用行里的，不符再退回自带的”，那要多一条分支，还让行里的内容参与判断自己的版本。

同一个判断有四个生产调用者，换大版本之后都靠这一处：

| 调用者 | 位置 |
| --- | --- |
| 启动与托管的核对 | `P/databaseProviderRuntime.ts:799-802` |
| 手动与定时备份 | `P/postgresqlLogicalSource.ts:194-197` |
| 换库目标的最后核对 | `P/postgresqlLogicalTarget.ts:440-452` |
| 恢复或换库前核对切换记录 | `SO/epochSwitch/pointerReplacement.ts:111-114` |

另两处不经过它，传的本来就是程序自己的版本，不受影响：`P/migration/target/admission.ts:31-36`、`SO/epochSwitch/targetGeneration.ts:528-533`。

这一条不解决“新发布版改了元数据表的声明”：元数据表只在应用某一版时用 `CREATE TABLE IF NOT EXISTS` 建（`H/apply.ts:79-83`，`H/meta.ts:94`），不给已有的表补列。那种改动今天就会让新程序自己报 `physical-drift`，与本 RFC 无关（推断）。

### 2.3 启动时只查版本号

今天新程序每次以 `apply` 启动，都把全部版本行连同内容读回、解析，只取最后的版本号（`P/databaseProviderRuntime.ts:781-782`，`H/apply.ts:50-61`）。行变大之后这笔开销跟着变大，所以一起改。

`H/apply.ts` 加一个函数，与 `readSchemaHistoryRows` 共用“历史表在不在”的检查：

```ts
/** 库里最后一个版本号；历史表是空的时为 -1。空表上 max 返回 NULL，要先判空再转数字：Number(null) 是 0。 */
export async function readInstalledSchemaVersion(connection: HistoryConnection): Promise<number>
// SELECT max(version) AS version FROM <schema_history>
```

- 历史表不存在时仍报 `not-epoch-2-database`。
- 版本行的内容仍会核对：应用时核对全部旧行（`H/apply.ts:84-85`），打开时核对自己那一版起的行（`H/admission.ts:66-73`）。今天在取版本号这一步也没有核对，只是解析。
- 只用在 PostgreSQL 这一处。SQLite 的不动（§0.2）。

### 2.4 大小与代价

行里的文本，字节（从仓库的版本文件按写库的格式算出）：

| 版本 | 今天 | 15、16、17 多出 | 18 多出 |
| --- | ---: | ---: | ---: |
| 0021 | 2,497,424 | 1,100,449 | 1,585,594 |
| 0025 | 2,504,154 | 1,100,903 | 1,586,247 |
| 0030 | 2,533,418 | 1,115,034 | 1,608,527 |
| 0021～0030 合计 | 25,119,585 | 11,057,107 | 15,940,119 |

PostgreSQL 会压缩大文本。0030 那一行实际占用（实跑，PostgreSQL 17）：今天 376,906 字节，带 17 的目录 517,597，带 18 的 569,714（最后一个数的日志没有留下，plan §5 要求重量）。

| 代价 | 数 | 依据 |
| --- | --- | --- |
| 有版本要应用时多读一份历史 | 约一到几秒 | 没有可靠的量数。起草时量到约 1.2 秒（18 约 1.7 秒），日志没有留下；设计门在负载更重时重读，每个大版本 3.1～11.5 秒。plan §5 要求重量 |
| 从 20 升到 30，核对旧行时读回的总量 | 137.6 MB → 187.2 MB | 由各行长度算出 |
| 升级那次启动的内存 | 带大版本的与不带的各留一整套历史，到进程退出（`P/schema/schemaHeadSource.ts:27`、`:35-54`）；今天只留一套 | 读源码；没有量，plan §5 要求量 |
| 新程序平常启动（单机启动、托管的迁移作业） | 减少：不再读全部行。核对时读自己那一行，多约 1.1 或 1.6 MB | 读源码 |
| v0.20.1 打开升到 30 的库 | 读两遍，每遍 38.7 MB（`v0.20.1:P/databaseProviderRuntime.ts:785-786`、`:801`） | 由各行长度算出；实跑启动多在 3～14 秒，最慢一次 24 秒（本机有负载） |

## 3. 发布门：真的旧程序在 PostgreSQL 上

### 3.1 什么时候做

加在 `verifyCase`（`RU/verify.ts:450-666`）里，只在变体是 `postgresql`、来源不低于 v0.20.0 时做。更老的来源是旧格式，要转换，旧程序本来就打不开；v0.19.3 已撤回。`postgresql-restricted-role` 用的是同样的程序与结构，不重复。

- 门的来源是七个固定的旧格式版本加最新登记的一个（`RU/registry.ts:377-387`），所以门里恰好是最近的发布版，今天是 v0.20.1。门的 Linux 一格有 PostgreSQL 16（`.github/workflows/release.yml:126`），工作流不用改。
- 夜跑走同一段代码，Linux 的分片覆盖全部登记版本，会一起验 v0.20.0。
- **门只在有改库的发布里才真的验到结构升级。** 下一个发布版登记之后，v0.20.1 退出门；再下一版若没有改库，门里两边版本相同；只加过一版时，没有中间可停。长期的证据在夜跑：v0.20.0 与 v0.20.1 各在一个 Linux 分片里（今天是 `linux-07` 与 `linux-06`），到今天的最新版都有十版的差距。

### 3.2 做什么

| 步 | 位置 | 内容 |
| --- | --- | --- |
| 1 | 第一次启动候选之前（`RU/verify.ts:539` 前） | 在夹具库里装触发器，让某个中间版本的行写不进去；启动候选，应以注入的那句话退出，退出码非零；拆掉触发器；从库里读到最后的版本正是要停的那一版 |
| 2 | 接上 | 启动旧程序。先取接口投影，与升级前**完全相等**（`captureProjections`、`assertProjectionEqual`）；再跑完一个任务；停下 |
| 3 | 原来的流程，断言不改 | 候选接着升完，跑原有的全部断言，另加一条：第 2 步的任务还在，状态是 `done` |
| 4 | `doctor` 之后（`RU/verify.ts:599-603`） | 候选停下之前再取一份投影。启动旧程序：读得到候选跑完的任务 `newTaskId`；旧程序的投影里每个字段在候选那份里都有且相等；再跑完一个新任务；停下 |
| 5 | 接上 | 再启动候选，第 4 步的任务还在；停下 |

- **停在哪一版**：纯函数 `halfwayVersion(installed, head)`，取待应用版本的中间一个；20→30 停在 25。待应用的只有一个或没有时返回空，记断言 `postgresql-halfway:not-applicable`，第 4、5 步照做。
- **候选的最新版本从哪里来**：不能用 `protocol.epoch2.version`，它是最新登记的发布版的，不是候选的（`RU/verify.ts:226-235`）。分三种情形，结果作为 `CaseOptions` 的新字段传入：
  - 用 `--candidate-release`：取那一条登记。
  - 候选与检出代码是同一个提交，或没有传 `--candidate-ref`：数检出代码里 `packages/backend/db/schema-history/epoch2/` 的最大编号。发布门与每天的夜跑都是这一种。
  - 传了 `--candidate-ref`，而它不是检出代码的提交：最新版本未知，不停在中间，记 `postgresql-halfway:not-applicable:candidate-source-differs`，第 4、5 步照做。手动夜跑可以选别的提交或已有的产物作候选，而验证程序总是用 `main` 的检出（`.github/workflows/release-upgrade-nightly.yml:10-21`、`:192`、`:245`、`:298`）；照检出代码数会停在候选没有的版本上，无故变红。
  - `--candidate-ref` 今天的缺省值是 `GITHUB_SHA` 或 `local`（`RU/verify.ts:673`），看不出传没传。解析时不给缺省，用到时再补，记进结果的值不变。
  - 候选正常启动、没有停住时，直接报“候选没有写到版本 N，它与检出代码是不是同一份”。第 4 步的两个版本号都从库里读，不用上面的数。
- **触发器建在哪里**：连接用 `fixture.url`（`RU/lib/postgresql.ts:34-41`），它就是管理员账号加夹具的库名；`options.adminUrl` 连的是 `postgres` 库，不能用。函数建在 `public`，触发器只能建在历史表上，而目录比较包括触发器（`P/postgresql/historyCatalog.ts:28-30`），所以一定要先拆再启动旧程序。放进 `RU/lib/postgresql.ts`，用 `finally` 拆。
- **注入的失败不经过 `start`**：那个函数会把退出码记进结果（`RU/verify.ts:508-522`）。直接用 `startOldDaemon`，另起日志名，用现成的 `assertExpectedStartupFailure`（`:43-61`）核对。
- **第 4 步与谁比**：不能与升级前的投影比，候选已经处理过评审和提问，内容变了。与候选停下之前的那一份比：旧程序那份作期望，候选那份作实际，候选多出的字段是允许的（`:81-111`）。先过一遍现有的 `applyDocumentedConversions`（`:129-198`）。种子建的资源少一个，取投影时就报错（`RU/lib/client.ts:638-639`）。RFC-745 对 SQLite 用同一种比法。
- `captureProjections` 在待评审、待回答的数量不够时会抛错（`RU/lib/client.ts:692-696`、`:712-716`），第 4 步时它们已经处理完，加一个可选项关掉，缺省仍抛。
- 第 2 步先取投影再跑任务。投影只看种子建的资源与任务（`RU/lib/client.ts:636-637`、`:665`），所以多跑一个任务不影响第 3 步原有的比较（推断）。
- `runNewTask` 的任务名写死（`RU/lib/client.ts:792-809`），加一个名字参数，三处各用自己的名字。
- **失败分得清是哪一步**：第 1、2 步的报错前加 `half-way:`，第 4、5 步加 `reopen:`；旧程序的两次启动与候选的两次额外启动各用自己的日志名。
- 断言名：`postgresql-halfway:25`、`postgresql-halfway-projections-equal`、`postgresql-halfway-task-retained`、`postgresql-reopen:20->30`（版本相同时 `postgresql-reopen:same-schema`）、`postgresql-reopen-projections-equal`、`postgresql-reopen-task-done`、`postgresql-reopen-returned`。

**与 RFC-745 的重合**：RFC-745 给 SQLite 加“旧程序直接打开升级后的库”，也改 `verifyCase`、`captureProjections` 与 `runNewTask`。后落地的一方把第 4、5 步并进先落地的函数，不留两份；来源不低于 v0.20.0 这条判断也只写一处。

**含有不是“只增加”的版本时**：旧程序以 `non-expand-successor` 拒绝，这一段变红，发布停在草稿。不做例外名单。真要收缩时由引入的那份 RFC 经用户确认后改这一段。这与 RFC-745 对 SQLite 的取法相同。Linux 夜跑同样变红，并且一直红到改掉为止。发版那天才知道太晚，所以另有用例在推送后的 CI 里就变红（§5 第 2 组第 4 条；第 1 组第 2 条也会红）。

### 3.3 用时

底数：v0.20.1 发布那次（运行 47306795610），来源 v0.20.0 的 `postgresql` 用例 47 秒，Linux 一格 29.2 分钟，时限 60 分钟（`.github/workflows/release.yml:117`）。新增两次旧程序启动、一次半途失败的候选启动、一次候选再启动、三次投影、两个任务。本机一次旧程序启动多在 3～14 秒，半途失败一次 6～15 秒，推断合计多 40～80 秒。没有在 Linux 上量过。

## 4. 改前改后对照与失败模式

### 4.1 对照

| 情形 | 旧程序，今天 | 旧程序，改后 | 新程序，改后 |
| --- | --- | --- | --- |
| 升级完的库 | `catalog-artifact-missing` | 能开 | 能开 |
| 停在中间的库 | 同上 | 能开 | 接着升 |
| 已被 `main` 的构建升到 0030 | 同上 | 不变；以后某一版带目录就能开 | 能开 |
| 升级之后服务器换大版本 | `catalog-artifact-missing`（推断） | `catalog-postgresql-major` | 能开（§2.2） |
| 换大版本之后又改库 | 同上 | 能开，新行带新大版本的目录（推断） | 能开 |
| 新发布版改了元数据表的声明 | 同上 | `catalog-artifact-identity`（`H/catalog.ts:27-36`，推断） | 另一回事（§2.2 末尾） |
| 新装或转换来的库，旧程序比建库的程序更旧 | `non-expand-successor` | 不变 | 能开 |
| 新装或转换来的库之后又升级，旧程序就是建库的那个 | `catalog-artifact-missing`（推断） | 能开：第一行正是它自己那一版，后面的行带目录（`H/admission.ts:26-54`，推断） | 能开 |
| 升级过的库，旧程序做备份或跑 `doctor` | 打不开，无从谈起 | 备份失败，`doctor` 有一项失败（§1.4） | 正常 |
| 有不是“只增加”的版本 | `non-expand-successor` | 不变 | 能开 |
| 服务器是没有目录的大版本，有版本要应用 | — | — | 写第一行之前报 `catalog-postgresql-major: 19` |
| SQLite，以上各种 | 不变 | 不变 | 不变 |

### 4.2 失败模式

| 失败 | 结果 |
| --- | --- |
| 应用某一版时出错或进程被杀 | 停在上一版，那一行带目录；新程序下次接着升，旧程序也能开 |
| 停在中间时换了服务器大版本 | 旧程序打不开；新程序接着升，后面的行带新大版本的目录 |
| 两个进程同时升级 | 与今天相同：应用时取数据库的事务锁，后到的看到同一版已在，直接返回（`P/postgresql/historySession.ts:15`，`H/apply.ts:86-91`）。带与不带目录算同一版（`H/edgeDiff.ts:14-17`） |
| 旧程序打开后写入，再换回新程序 | 正常（实跑）。旧程序不给只有新版本才有的表写记录，新程序怎样对待这些缺口没有逐个功能核过 |

### 4.3 忘了改某处会怎样

| 忘了什么 | 谁发现 |
| --- | --- |
| 接线不传大版本，或升级不给 | §5 第 1 组第 1、2 条红 |
| 只做 §2.1，不做 §2.2 | §5 第 1 组第 4 条红 |
| 以后新增一种大版本，漏了某个历史版本的目录 | `BT/rfc395-a3-embedded-history.test.ts:48-57` 红，今天就有 |
| 以后有人把“一版一份目录”改成只给最后一版 | 读带大版本的历史会报错；§5 第 1 组第 2 条红 |
| 测试的替换口忽略大版本（`e2e/fixtures/epoch2-upgrade-start.ts:42`、`BT/rfc213-restore.test.ts:765`） | 类型照样通过，行里没有目录。今天它们只用于 SQLite。类型注释里写明“给了就必须带”；要拿去测 PostgreSQL 的换回时先改夹具 |
| 有人从 `verifyCase` 删掉旧程序的一段 | §5 第 2 组第 5 条的源码断言红，在推送后的 CI 里 |
| 有人加了不是“只增加”的版本 | §5 第 2 组第 4 条红，在推送后的 CI 里 |

## 5. 测试

全部写完之后集中跑一次（plan §5）。

**第 1 组：升级与打开**，新文件 `BT/rfc744-postgresql-older-binary-reopen.test.ts`，需要 PostgreSQL

都从生产入口走（`prepareEpoch2DatabaseProviderRuntime`、`prepareHostedPostgresqlProviderRuntime`），不自己拼行。“旧程序”用版本 0～20 的历史与只含 0～20 目录的缓存构造。停在中间用数据库触发器，与发布门同一做法。

1. 从 0020 升到最新：新行都带目录，大版本等于服务器的，内容等于自带的那一份；0020 那一行逐字节不变。单机与托管 `apply` 各一例。托管一例接着用旧历史 `verify` 通过，再用旧历史 `apply` 一次：什么都不应用，也成功。后一项对应切回旧版时平台重跑迁移作业；平台会不会重跑，仓库里没有写。
2. 停在每一个中间版本，旧程序都能打开；一次升级里顺着停，不必每次重装。以后新增的版本自动纳入。
3. 负对照：把最后一行的目录去掉，同一次打开报 `catalog-artifact-missing`。
4. 把最后一行的目录换成别的大版本的：同版程序启动成功、备份的预检（`P/postgresqlLogicalSource.ts:194`）通过；旧程序报 `catalog-postgresql-major`。另一例：停在倒数第二版，把那一行的目录换成别的大版本的，再升完，旧程序又能打开。真的备份在 plan §5 换大版本时做。
5. 没有目录的大版本：用连接池的替身让 `server_version_num` 答 190000，升级报 `catalog-postgresql-major: 19`，历史表与业务表都没有变化。替身只用在升级那条连接上，前后的比较用真的连接。
6. 新装与转换写下的行没有目录。
7. 启动时没有读版本行的内容：记下经过连接池的语句，已在最新版本时，读 `artifact_json` 的只有核对那一条。
8. 由较晚的版本新装（例如 25，那一行没有目录），再升到最新：带到 25 的程序能打开，带到 20 的程序报 `non-expand-successor`。

**第 2 组：不需要 PostgreSQL**，新文件 `BT/rfc744-history-with-major.test.ts`

1. 绑定的 `history(大版本)` 每版都带那一份；`history()` 都不带；`history(19)` 抛 `catalog-postgresql-major`。
2. SQLite 从 0020 升到最新，行里没有目录。从产品的升级入口走，不用发布升级的种子（种子里自带一份目录，§1.2）。
3. `readInstalledSchemaVersion`：有行、空表、没有历史表三种。
4. 0021 起的版本都是只增加的；报错写明旧程序会打不开、要先经用户确认，再把用例、发布门和手册一起改。给它一个加唯一索引的版本，会红。RFC-745 有同样的一条；它先落地就不重复写。用户若不要 proposal §4 第 16 条，就去掉这一条，第 1 组第 2 条遇到这种版本时到它的前一版为止。
5. 源码断言：`verifyCase` 里对停在中间一段的调用在第一次启动候选之前，对升完一段的调用在 `doctor-passed` 之后。放在这里而不放第 3 组，因为第 3 组的文件只在夜跑与发版时执行（`.github/workflows/release-upgrade-nightly.yml:61`、`.github/workflows/release.yml:163`），推送后的 CI 不跑它。RFC-716 遇到过同样的事，做法相同（`BT/rfc716-pre-migration-copy.test.ts:374-376`）。

第 2 组留在核心档，每次推送都跑。

**第 3 组：发布门的纯函数**，加在 `.github/scripts/release-upgrade.test.ts`

1. `halfwayVersion`：20→30 得 25；差 0 与差 1 得空；0→30 得 15。
2. 什么时候做：`postgresql` 且来源不低于 v0.20.0 才做；v0.19.3、旧格式来源、受限角色、SQLite 各变体都不做。
3. 断言名：版本不同写两个号，相同写 `same-schema`。
4. 候选的最新版本从哪里来：登记的发布版、与检出同一个提交、没有传提交、不是同一个提交，四种各一例；最后一种得“不适用”。

**拒绝与收缩的分支都有用例**：没有目录的大版本（第 1 组第 5 条）；旧程序跨大版本（第 1 组第 4 条）；没有目录的行（第 1 组第 3 条）；不是只增加的版本被旧程序拒绝，今天已有（`BT/rfc395-r2-target-history.test.ts:276-279`）。

**真的跑一次**：plan §5。

保留不动的旧用例：`BT/rfc370-v3-hosted-write-window.integration.test.ts:341` 自己拼行，测的是核对，仍有用。读过、预计不受 §2.2 影响的：`BT/helpers/rfc395R2Harness.ts:301-304`、`:366-371`，`BT/helpers/rfc395V3Harness.ts:1258`、`:1537-1541`，`BT/rfc395-r2-target-history.test.ts:233-241`（程序比库旧，仍取行里的）。没有跑。

## 6. 守卫与账本

| 守卫或名单 | 要做什么，不做会怎样 |
| --- | --- |
| `scripts/ci/backend-shared-pool.ts` | 两个新用例文件用 `bun run sync:backend-pool` 登记，由它决定进不进共享池；不登记，`BT/architecture/rfc629-ci-optimization-invariants.test.ts` 会红 |
| `scripts/ci/backend-shards.ts:228-281` 的迁移档名单 | 加一条只匹配 `rfc744-postgresql-older-binary-reopen.test.ts` 的规则。不加不会红，但核心档只跑 SQLite，第 1 组就不会在推送的 CI 上跑到 PostgreSQL。不能写成 `rfc744-`：那会把第 2 组也移出核心档，普通推送就不跑它了 |
| `BT/architecture/rfc359-w5-t19f-test-engine-hardcoding.test.ts:69` 的账本 | 逐文件数测试里直接建 SQLite 库的次数，必须逐字相等（`:927-937`）。第 2 组第 2、3 条要建 SQLite 库，按实际次数加一行，写明理由。用 `new Database(` 建真的文件库，就落在现成的理由 `real-file-database` 里（`:669`） |
| `BT/architecture/rfc359-w5-postgresql-fake-runtime.test.ts:67` 的账本 | 逐文件数手写的连接池与连接替身，必须逐字相等（`:254-265`）。第 1 组第 5、7 条若写成这种字面量，按实际个数加一行，写明为什么真库看不到要验的东西；先例是 `rfc626-source-precheck.test.ts` 那一行（`:148-151`） |
| `BT/rfc704-ci-wave4-consolidation.test.ts:266` | 要求保留 `installed < head.contract.version` 这段文字 |
| `BT/rfc549-schema-history-runtime-explicit-boundary.test.ts` | `H/runtime.ts` 顶层不许有可变状态，替换口不许被生产代码调用；本 RFC 都不碰 |
| `BT/rfc700-ci-wave3-consolidation.test.ts:606-607` | `RU/verify.ts` 里要保留 `resolveDefaultReleaseUpgradeCacheDir` |
| `.github/workflows/release.yml:168-169`、`release-upgrade-nightly.yml:64-65` | 发版与夜跑当天对 `RU/verify.ts`、`RU/lib/{client,daemon,postgresql}.ts` 跑 prettier 与 eslint；提交前在本地先过 |
| `architecture/guard-manifest.json` | 新文件名不含 `architecture`、`boundary`、`guard`、`lock` 等字样，不用登记 |
| 版本文件、种子、映射预言、表数、名册 | 不出新版本，都不动 |
| 发布升级的收据核对 | 只比版本号与摘要，元数据表不逐行比（`BT/helpers/releaseUpgrade/nativeChecks.ts:18-42`、`:104-117`），不受影响 |
| 黄金语句 | 录的是业务操作，不含升级（在 `BT/fixtures` 里搜历史表名，命中的只有发布升级的种子与账本）。推断不用重录，两种引擎各跑一遍确认 |

备份与恢复的格式不变：备份的元数据不含历史表（`H/metadataSnapshot.ts:80-82`）。

## 7. 验证记录

（实现之后填写）

## 8. 设计取舍

| 选择 | 取 | 没有取的，和理由 |
| --- | --- | --- |
| 哪些行带目录 | 升级写的每一行 | 只给最后一版：停在中间时打不开。用户已选每行都带 |
| 新装与转换的行 | 不带 | 旧程序因为找不到自己那一版而拒绝，带了也没有用 |
| 已有的行补不补 | 不补 | 要改写已写下的行；受影响的只有用过 `main` 构建的库，下一次改库后自然好 |
| 候选与检出代码不是同一个提交时 | 不停在中间，记“不适用” | 随候选传来它的最新版本：用已有的产物作候选时，构建那一步检出的也不是它的源码，还要另取；只有手动夜跑才会遇到 |
| 在哪里取大版本 | 升级的入口，一次 | 让 `apply` 自己去找目录：要给它一个目录来源，夹具都得跟着改 |
| 取整条历史还是只取待应用的 | 整条，读法现成 | 只取待应用的能省一部分时间，要新写一种读法，只在升级时省一次 |
| 门里怎样停在中间 | 数据库触发器 | 给候选加测试开关：产品里多一段只为测试的代码 |

## 9. 设计门

2026-12-25，三个独立的只读评审，只审功能，各看一面：事实与行号；行为与用例；与总纲、守卫的契合和可行性。都没有执行用例，也没有启动程序；事实一面把版本行的大小重算了一遍，并重读了几次历史计时。三位的结论都是“改后通过”。

| 评审 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- |
| 事实与行号 | — | 3 | 6 |
| 行为与用例 | 3 | 7 | 6 |
| 契合与可行性 | 1 | 3 | 4 |
| 合计 | 4 | 13 | 16 |

三十三条里有五件事被两三位各说了一遍，去重后是二十七件。逐条回到源码核过，全部成立。折入时改过的文字没有再送评审。

| 最要紧的发现 | 改了什么 |
| --- | --- |
| AC-8 要求升完后旧程序“没有丢东西”，而第 4 步写着不比投影，只读一个任务，照做验不出来 | §3.2 第 4 步与候选停下之前的投影比；AC-8 |
| 旧程序的 `doctor` 在升级过的库上也有一项失败，三份文档都没有写。换回去的人一查，会以为库坏了 | §1.4；proposal §3、§4 第 15 条；手册的限制；plan §5 用真的 v0.20.1 跑一次 |
| “新装的库旧程序打不开”说得太宽。下一个发布版新装的库，以后再升级，照样换得回那个发布版 | proposal §3、§5，手册的前提；§4.1 加两行；§5 第 1 组第 8 条 |
| “0021 起只能是只增加的版本”会在推送后的 CI 里就变红，而 proposal 只说了发布门 | proposal §4 第 16 条、§5 第 3 条、AC-13；`docs/dev-gotchas.md` 加一条 |
| 备份失败不只在加过表时，升级过库就会，报错不同 | §1.4；proposal §4 第 5 条 |
| 目标写着每次发布前都验停在中间；没有改库或只加一版的发布做不到 | proposal §2 第 4 条、§4 第 12 条；§3.1 写明长期证据在夜跑 |
| “再换回新程序也正常”没有用例也没有步骤 | §3.2 第 2 步让旧程序跑一个任务、第 3 步查它；加第 5 步；AC-8 |
| 照检出代码数最新版本，手动夜跑选别的候选时会无故变红 | §3.2 分三种情形，不是同一个提交时记“不适用”；`docs/release-upgrade-rollback.md` 写明 |
| “删掉这一段就有用例变红”只在夜跑与发版时成立 | 源码断言移到第 2 组，推送后的 CI 就跑；AC-9 |
| 两份逐字相等的账本没有列，会变红 | §6 两行；plan §4.1、§4.2 |

其余的：换大版本之后再改库、托管用旧历史重跑迁移作业，各加一例（§5 第 1 组第 4、1 条）；失败分步标明（§3.2）；迁移档的规则只写第一个文件（§6）；读历史的时间改成“约一到几秒，实现时重量”（§2.4，proposal §4 第 9 条）；AC-4 的备份改成预检，真的备份在 AC-10 那次做；AC-5、AC-6、AC-7 与 proposal §4 第 3、10 条的说法收准；空的历史表要先判空（§2.3）；替身只用在升级那条连接上；手册给出查目录的语句；RFC-656 用例文件头的一句注释；plan §5 的用例名单与重量清单。

**没有整条不采纳的。** 评审给了两种改法、取了其中一种的有四处：

- 投影：取“真的去比”，没有取“从 AC-8 里去掉那句”。
- 停在中间的长期证据：写明在夜跑，没有把 v0.20.1 固定进发布门。夜跑已经每天验它，发布门的 Linux 一格已近 30 分钟。
- 候选与检出代码不同：取“记不适用”，没有取“随候选传来版本号”，理由见 §8。
- AC-4：取“写成预检”，没有在用例里真的做一次备份；真的备份在 plan §5 换大版本时做。
