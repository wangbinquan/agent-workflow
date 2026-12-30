# RFC-742 设计

**路径约定**：`WF` = `.github/workflows`，`CI` = `scripts/ci`，`BT` = `packages/backend/tests`；其余从仓库根写起。
行号以提交 `5db8247e9` 为准。“读”＝读过源码；“查”＝2026-12-25 用只读的 `gh` 查过；“推断”＝没有直接证据。没有标注的行号引用都是“读”。
§2 以后写的是落地的实现，2026-12-27 按代码核过；代码与用例在本机和 Linux 容器里运行过；新工作流本身是推上 main 之后才第一次运行的，真实运行的结果在 §9。

## 0. 与 RFC-294 的关系

### 0.1 每项落在哪里

RFC-294 的业务模块与 `domain / application / engine / ports / infrastructure` 分层只管后端。本 RFC 不改 `packages/*/src` 的任何文件，不落在任何一个业务模块里。

| 改动 | 归属 | 与分层的关系 |
| --- | --- | --- |
| 新工作流、主 CI、耗时统计、发版工作流 | 仓库的交付工具，`WF` | 不在分层之内 |
| 判断跑不跑、有没有证据 | 仓库的交付工具，`CI/macos-e2e.ts` | 判断是纯函数，git 与 GitHub 接口从参数传入；只有命令入口接真实的两样 |
| 值守规则 | `CLAUDE.md`、`AGENTS.md` | 文字 |

### 0.2 承担的演进与留下的债

**承担**：RFC-294 [proposal](../RFC-294-backend-layered-target-architecture/proposal.md) 的 R25（`:352`）与 R31（`:365`），即环境性红格由谁负责。主 CI 的绿重新能当后继的退出证据，不再常常落在“重跑后的绿”上。

**留下**：

- macOS 机器不够这件事本身没有解决，`e2e-macos` 仍会常常没分到机器。
- 带 macOS 的其他夜跑（`e2e-webkit-nightly`、`release-upgrade-nightly`）仍没有指定负责人；用户只批准了两条。它们里面的偶发失败按 §5 第二条有人修，其余的红没有。
- `macos-e2e.ts` 与主 CI 各有一份基线规则：主 CI 认整次运行，它认单个作业。两者的问题不同（§2.3），不合并，只共用取数与祖先判断。
- `run_cross_os_e2e` 这个名字在主 CI 里今后只管 Windows，不改名，只改说明，因为新工作流仍用同一个判断。

### 0.3 偏离项

没有偏离。

## 1. 今天的代码

### 1.1 macOS 端到端

| 事项 | 今天 | 位置 |
| --- | --- | --- |
| 在哪里 | 主 CI 的 `e2e-macos` 作业，没有 `needs`，也没有作业依赖它 | `WF/ci-work.yml:1660-1882` |
| 程序从哪里来 | 作业自己构建，再跑 `version` 与 `doctor`。只改端到端文件时跳过这两项 | `WF/ci-work.yml:1764-1827` |
| 跑什么 | `os-core` 的 23 个规格，1 片，3 个 worker，排除 `@nightly` | `WF/ci-work.yml:1663-1675`、`:1848-1859`；`CI/e2e-shards.ts:16` |
| 何时跑 | 分档给出 `run_e2e` 与 `run_cross_os_e2e` 都为真 | `WF/ci-work.yml:1662` |
| 时限 | 25 分钟，从开跑算起 | `WF/ci-work.yml:1670` |

主 CI 没有给 macOS 用的二进制产物，所以新工作流没有东西要等。

### 1.2 主 CI 怎样计入它

- 结果经 `WF/ci-work.yml:119-121` 输出，进入 `WF/ci.yml:207` 的 `E2E_MACOS_RESULT`。
- 汇总作业有三处判定：该跑时须为 `success`（`WF/ci.yml:296`），不该跑时须为 `skipped`（`:304`、`:314`）。
- 判定只认完全相等（`WF/ci.yml:214-223`），`cancelled` 算不通过；而且 `full-ci` 整体也要 `success`（`:234`）。所以不能只在汇总作业里放行。

### 1.3 分档与基线

- 基线是“整次运行结论为 `success`”的最近祖先提交（`CI/classify-ci-changes.ts:892-922`），距离不超过 200 个提交（`:51`、`:915-918`）。
- 查询写死了 `ci.yml`、`event=push`、`status=completed`（`:1134`）。先取 20 条，再取两页各 100 条（`:52-54`、`:1057-1063`）。
- 找不到基线、接口不可用、差异为空，都按最全的一档跑（命令入口走异步的一份，`:1171`；判断在 `:1068`、`:1081-1085`、`:934-937`）。
- `runE2e`：累计改动里有一个文件可能影响端到端就为真（`:757-765`）。
- `runCrossOsE2e = runE2e 且不是只改前端`（`:768-771`）。它有一个性质要记住：**两批改动各自都不需要跑，合在一起却可能需要**。先推前端（不跑），再推后端用例（不跑），累计起来既不是“只改前端”、又含影响端到端的前端文件，就要跑。

### 1.4 没分到机器时接口返回什么

- 主 CI 运行 51557682502 的 macOS 作业（编号 159344977618）：结论 `cancelled`，步骤数 0，没有机器名；整次运行是 `failure`（查）。注记写着 `The job was not acquired by Runner of type hosted even after multiple attempts`。
- 仓里另记过步骤数 0 而结论是 `failure` 的（`docs/dev-gotchas.md:9742-9800`）。所以判据是**步骤数为 0**，不看结论。
- 等待时间 15 到 21 分钟（查，`backend-macos-nightly` 运行 51805554006 第 1 次尝试的四片）。仓里另记过约半小时（`docs/dev-gotchas.md:10516`）。
- 作业超时也显示 `cancelled`（`docs/dev-gotchas.md:9373-9374`），但步骤数不是 0：它跑起来了，算真红。

### 1.5 耗时统计

- `WF/ci-timings.yml` 在主 CI 与三条夜跑成功之后运行（`:3-25`），产出供人审阅的耗时文件，不自动提交。
- 它用“跳过的端到端与构建作业有几个”来识别运行的种类：四处要求至少 5 个（`:126`、`:134`、`:137`、`:154`），一处要求跨系统作业至少 3 个（`:191`）。今天全部跳过时恰好是 5 个和 3 个。
- `CI/refresh-e2e-timings.ts` 要求主 CI 是 4 / 1 / 2 片（Linux / macOS / Windows）：`:30`、`:83-89`、`:111-133`、`:165-173`；macOS 与 Windows 都要测全 23 个规格（`:408-419`）。
- `CI/workflow-source.ts:76-90` 登记了主 CI 的 13 个作业，名单对不上就报错（`:115-121`）。

### 1.6 发版

`publish` 只依赖 `build` 与 `upgrade-gate`（`WF/release.yml:202-205`）。后者在 macOS 上跑的是旧版本升级（`:109-122`），不是端到端。

## 2. 新工作流

### 2.1 形状

`WF/e2e-macos.yml`，工作流名 `e2e-macos`：

```yaml
name: e2e-macos
on:
  push:
    branches: [main]
  workflow_dispatch:
concurrency: # 与 ci.yml:19-24 同一写法
  group: >-
    ${{ github.event_name == 'workflow_dispatch'
        && format('{0}-manual-{1}', github.workflow, github.run_id)
        || format('{0}-{1}', github.workflow, github.ref) }}
  cancel-in-progress: false
permissions:
  actions: read
  contents: read
jobs:
  decide:
    name: Decide whether macOS e2e must run
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      run: ${{ steps.decide.outputs.run }}
      e2e_only: ${{ steps.decide.outputs.e2e_only }}
      base_sha: ${{ steps.decide.outputs.base_sha }}
      base_run_id: ${{ steps.decide.outputs.base_run_id }}
      reason: ${{ steps.decide.outputs.reason }}
    steps:
      # 检出与装 Bun 照 ci.yml:53-63，只取 scripts/ci；fetch-depth 是 201（§2.3）
      - id: decide
        env:
          GH_TOKEN: ${{ github.token }}
        run: bun scripts/ci/macos-e2e.ts decide
  e2e-macos:
    name: Playwright e2e (macos-latest)
    needs: decide
    if: ${{ !cancelled() && needs.decide.result == 'success' && needs.decide.outputs.run != 'false' }}
    runs-on: macos-latest
    timeout-minutes: 25
    # env 与 steps 从 ci-work.yml:1671-1882 搬来
```

**条件写 `!= 'false'`，不写 `== 'true'`。** 输出没写出、改了名或漏在 `jobs.decide.outputs` 里登记时，值是空的。写成 `== 'true'`，判断作业成功、macOS 跳过、整次运行显示绿，以后每次推送都这样，没有人看得出来。写成 `!= 'false'` 就照跑，主 CI 对同类输出也是这样写的（`WF/ci.yml:161-168`）。`e2e_only` 正相反，用 `== 'true'`：值是空的就多做一遍自检。

搬步骤时只改两类表达式：

- `matrix.os` 换成 `macos-latest`，`matrix.shard` 与 `matrix.shards` 换成 `1`。
- `!inputs.run_backend_full && !inputs.run_frontend_full && inputs.run_e2e`（`WF/ci-work.yml:1722`、`:1730`、`:1768`）换成 `needs.decide.outputs.e2e_only == 'true'`；`:1730` 是取反的那一个。

缓存键、产物名、构建与自检都不变。不加汇总作业：它改变不了结论。

### 2.2 触发与并发

| 选择 | 理由 |
| --- | --- |
| 由推送直接触发，不等主 CI | 没有产物要等。运行记录的提交就是被测的提交。等主 CI 跑完再触发，提交要另外对应，结果也晚一截 |
| **每一次**推送都触发，不写 `paths` | 补跑靠后面的推送，而后面的推送常常只改文档。写了过滤就补不上 |
| 同一时间只跑一个，正在跑或正在等机器的不取消，排队的只留最新一个 | 与主 CI 同一规则。改成“新的顶掉旧的”，推送密集时等机器的作业会反复被顶掉，永远跑不完 |
| 手动触发单独成组 | 不会顶掉排队中的推送 |
| 不由 PR 触发 | 批准的是“每次相关推送”。代价见 proposal L2 |

代价：每次推送多一个很短的 Linux 作业。macOS 需求没有增加：把 12-19 之后的 50 次推送按新规则重算，主 CI 当时发起 36 个 macOS 作业，新规则要 28 个（假设每次都通过）或 33 个（按当时实际分到机器的情况）。这是用历史推算，不是实测。

### 2.3 跑还是跳：`decide`

1. 手动触发：跑，`e2e_only=false`。触发方式不认得，或 `GITHUB_SHA` 缺失、不是提交：同样跑。
2. 取本工作流在 main 上已完成的运行，新的在前。推送与手动触发都算。翻页规则与主 CI 相同（20 条，再两页各 100 条）。
3. 从新到旧找第一个同时满足下面几条的，它的提交是基线：
   - 运行结论 `success`，仓库是本仓，不是当前这次；
   - 提交是当前提交的祖先，距离不超过 200（`MAX_ANCESTOR_DISTANCE`）。检出深度是 201：深度把当前提交自己也算进去，写 200 时最远只取得到相隔 199 的提交；
   - **该次运行里名为 `Playwright e2e (macos-latest)` 的作业结论是 `success`**（再查一次作业接口）。
4. 没有基线，或接口、git 出错：跑，`e2e_only=false`。git 被杀掉、超过 60 秒的时限或起不来，也算出错，不当作“不是祖先”或“提交不在”。
5. 对 `基线..当前提交` 取累计差异，交给现有的 `classifyChangedPaths`。差异为空：跑。`runCrossOsE2e` 为真：跑，否则跳。
   `e2e_only = !runBackendFull && !runFrontendFull && runE2e`，与今天的公式相同。

**为什么必须看作业，不能像主 CI 那样只看运行结论**：

- 跳过时判断作业成功、macOS 作业 `skipped`，整次运行是绿的。只看运行就会把它当基线。
- §1.3 的性质：先推前端、再推后端用例，逐次都跳，累计要跑。跳过的一旦当基线，这一段就再没有人补。

基线与证据用同一个定义，收口时不会出现两套说法。

**不变量**：只要 `decide` 说跳，从上一次真正通过到当前提交的累计差异里，就没有按现行规则需要在 macOS 上跑的改动。

**跳过时摘要写什么**，两种分开：

| 情形 | 摘要 |
| --- | --- |
| `runE2e` 为假 | 从基线以来没有影响端到端的改动，沿用那次通过 |
| `runE2e` 为真，只改了前端 | 只有前端改动，按 RFC-635 不在 macOS 上跑。**只改前端的 RFC 收口前、发版前，要手动触发一次** |

两种都附基线提交、基线运行号与间隔的提交数。要跑时写明理由，是下面几种之一：基线以来有需要在 macOS 上跑的改动（写出第一个使它要跑的文件）；基线以来的累计改动为空；没有基线；手动触发；不认得的触发方式（写出是哪一种）；`GITHUB_SHA` 缺失或不是提交；接口不可用或 git 出错（写出是哪一步）。摘要由脚本写进 `GITHUB_STEP_SUMMARY`。

### 2.4 没跑成时

| 情形 | 运行显示 | 基线 | 之后 |
| --- | --- | --- | --- |
| 没分到机器 | 红。同样形状的运行查到过：`backend-macos-nightly` 的 51322148384 与 51317964585，作业只有步骤数 0 的 `cancelled` 与 `skipped`，整次都是 `failure` | 不动 | 下一次推送补跑，只改文档也补 |
| 用例失败、超时 | 红 | 不动 | 每次推送都再跑，修好为止，与今天一样 |
| 被后来的推送顶掉 | 已取消 | 不动 | 后来的那次按累计差异判断，自然包含它 |
| 判断作业自己失败 | 红，macOS 作业跳过 | 不动 | 下一次推送重新判断 |

一直没有下一次推送时，没有东西会自动补。这一点与今天的主 CI 相同，由值守规则兜住：收口或发版缺证据时手动触发。

补证据优先用 `gh workflow run e2e-macos.yml --ref main`，它单独成组。`gh run rerun <运行> --failed` 会进推送的那个组，可能顶掉正在排队的新推送（按 GitHub 的规则推断）。

### 2.5 有没有证据：`evidence`

```bash
git fetch origin main && bun scripts/ci/macos-e2e.ts evidence <提交>
```

| 退出码 | 含义 | 输出 |
| --- | --- | --- |
| 0 | 有证据 | 通过的提交、运行号、链接，以及成立的是甲还是乙 |
| 1 | 没有证据 | 五次运行各是什么状态，以及补跑命令。先列提交是目标或其后继的，不足五次用目标祖先上的补足，都从新到旧。其中有一次还没结束、而且它通过了就能算证据时，另写一句“等它跑完再查一次” |
| 2 | 查不了，含参数缺失与程序自己出错 | 哪一步出错。不能当作有证据 |

**只查到一部分时**：出了错先记下，接着查已经取到的其余运行。某次成功运行的作业取不到、判断某次运行时 git 出错或没有跑完、运行的提交不在本地，都只放过那一次运行。取不到某一页的运行时，后面的页不再取：第一页就取不到，第二页也不会去要，那就没有运行可查。
别的运行证明了通过，仍退出 0；没有，就退出 2，不退出 1，因为没有查全。
只有一处例外：某次运行反正不能算证据（没有成功，或在祖先上、其后有影响端到端的改动），只是整理第 1 行那份清单时取不到它的作业，就把它列成“查不到这次运行的作业”，退出码仍是 1。

**核对哪个提交**，由用的人给出：

- RFC 收口：该 RFC 最后一个改了非文档文件的提交；只改文档的 RFC 用收口提交。“文档”指 `CI/classify-ci-changes.ts:56-73` 列的那些路径。
- 发版：tag 指向的提交。

收口提交本身不合适：RFC 的最后一次代码提交 A 已在 macOS 上通过，别的会话推了只改前端的 F，再推只改文档的收口提交 C，这时 A 有证据，C 没有——A 到 C 之间有前端改动，而前端改动不自动跑 macOS。按 C 核对，就要替别人的 F 手动跑一次。

**证据**＝`e2e-macos` 在 main 上有一次运行，作业真的 `success`，并且满足其一：

- **甲**：通过的提交就是它，或是包含它的后继。
- **乙**：通过的提交是它的祖先，两者之间的差异 `runE2e` 为假；差异为空也算，因为内容相同。

说明：

- 乙用 `runE2e`，不用 `runCrossOsE2e`。所以只改前端的推送不算已有证据。需要乙，是因为要核对的提交可能只改了后端用例，或（只改文档的 RFC）只改了文档，它自己的 macOS 作业会被跳过。
- 200 个提交的距离限制只属于 `decide`，甲、乙都不用。查询范围是最近两页各 100 次运行；超出范围仍没找到，按没有证据处理。
- 先找甲，再找乙；乙从新到旧逐个试，不能只试最近一个（中间若有改了又改回的，较旧的一次可能反而内容相同）。
- 只认 `branch=main` 的推送与手动触发。`e2e-cross-os-nightly` 不算：它把构建与用例拆成五个作业，要另写一套“全部通过”的定义；缺证据时手动触发一次更简单。
- 甲的局限：后继里别的提交若顺手修好了 macOS 问题，也会算作前面提交的证据。批准的说法就是“包含它的后继”，不再收紧。

**没有证据时的状态**，按顺序判断：

| 状态 | 判据 |
| --- | --- |
| 还在跑或在排队 | 运行没有完成 |
| 查不到这次运行的作业 | 运行已经完成，但作业接口没有回答。只会出现在反正不能算证据的运行上 |
| 被后来的推送顶掉 | 运行 `cancelled`，没有一个作业开始过：作业列表是空的，或列出的作业步骤数都是 0（被顶掉时接口给哪一种没有查到，两种都认）。要排在下一行前面，因为这时 `decide` 也没有成功 |
| 判断作业失败 | `decide` 的结论不是 `success`，macOS 作业没有执行。运行不是 `cancelled` 而没有一个作业开始过的，也归这里：没有被谁顶掉，是连判断都没做成 |
| 跳过 | `decide` 成功，macOS 作业 `skipped` |
| 没跑起来 | macOS 作业步骤数为 0。能取到注记就附上原文，用来分清是没分到机器还是有人取消；取不到时只写状态与运行的链接，不影响退出码 |
| 通过，但不能算这个提交的证据 | macOS 作业 `success`。能算的已经退出 0 了，会列在这里的都在祖先上，其后有影响端到端的改动 |
| 超时或中途取消 | 作业 `cancelled` 或 `timed_out`，步骤数大于 0。算真红 |
| 用例失败 | 其余不成功的 |

**在本机运行的约束**：

- 不调用 `ensureCommit`（`CI/classify-ci-changes.ts:862-867`）。它用 `--depth=1` 取提交，会影响本机的完整克隆。
- 目标提交不在本地，或克隆是浅的：退出 2，提示先 `git fetch`。
- 有的运行提交不在本地：先跳过，按上面“只查到一部分时”处理。
- 没有 `GITHUB_REPOSITORY` 时用 `wangbinquan/agent-workflow`，与 `CI/refresh-e2e-timings.ts:598` 相同；没有令牌（`GH_TOKEN`，其次 `GITHUB_TOKEN`）时走 `gh api`，与 `CI/classify-ci-changes.ts:1153-1159` 相同。
- 仓库名不分大小写地比：默认值全是小写，接口按主人写的大小写返回。

### 2.6 代码怎样放

新文件 `CI/macos-e2e.ts`。只引用 Bun、`node:` 与同目录的文件，因为判断作业不装依赖。

```ts
export const MACOS_E2E_WORKFLOW_FILE = 'e2e-macos.yml'
export const MACOS_E2E_JOB_NAME = 'Playwright e2e (macos-latest)'

export interface MacosE2eSources {
  /** owner/name：别的仓库的运行不算，要靠它分辨 */
  readonly repository: string
  readonly git: CiGitRunner
  /** null：接口不可用 */
  readonly listRuns: (page: number, perPage: number) => Promise<readonly WorkflowRun[] | null>
  readonly listJobs: (runId: number) => Promise<readonly WorkflowJob[] | null>
  /** 作业上的注记，只写进报告；取不到不改变任何答案 */
  readonly listAnnotations?: (jobId: number) => Promise<readonly string[] | null>
}
export interface Baseline {
  readonly sha: string
  readonly runId: number
  /** 与当前提交相隔几个提交，写进摘要 */
  readonly distance: number
}
export type MacosE2eDecision =
  | { readonly run: true; readonly e2eOnly: boolean; readonly base: Baseline | null; readonly reason: string }
  | { readonly run: false; readonly base: Baseline; readonly reason: string }

export function decideMacosE2e(input: DecideInput, sources: MacosE2eSources): Promise<MacosE2eDecision>
export function findMacosE2eEvidence(commit: string, sources: MacosE2eSources): Promise<MacosE2eEvidence>
export function describeRun(run: WorkflowRun, jobs: readonly WorkflowJob[] | null): MacosRunState

/** 写进 GITHUB_OUTPUT 的键；工作流里读的名字由用例逐个核对 */
export function decisionOutputs(
  decision: MacosE2eDecision,
): Readonly<Record<'run' | 'e2e_only' | 'base_sha' | 'base_run_id' | 'reason', string>>
export function decisionSummary(decision: MacosE2eDecision): string
/** 返回退出码。io 带环境变量、标准输出与两个 GITHUB_* 文件的写法 */
export function main(argv: readonly string[], sources: MacosE2eSources, io: MacosE2eIo): Promise<number>
```

`main` 的 `evidence` 分支最外层接住所有异常并返回 2。不接的话进程会以 1 退出，“查不了”就被说成“没有证据”。`decide` 分支遇到预料之外的异常返回非 0：判断作业显示红，基线不动，下一次推送重新判断。

`run: false` 必须带基线，类型上就写不出“没有基线却跳过”。

`CI/classify-ci-changes.ts` 的改动只为复用，主 CI 的行为不变：

- 导出 `runGit`、祖先与距离的判断、运行列表的解析。`runGit` 在 git 没有跑完（被杀、超时、起不来）时返回 `GIT_DID_NOT_FINISH`，不再返回 1：`merge-base` 用 1 表示“不是祖先”，混在一起，`evidence` 会悄悄漏掉那次运行，把“查不了”说成“没有证据”。主 CI 只看是不是 0，答案不变。
- 取运行列表的函数把工作流文件名、触发方式、状态都变成参数。只换文件名不够：`:1134` 还写死了 `event=push` 与 `status=completed`，照用的话手动触发的通过永远当不了基线，“还在跑”也看不见。主 CI 传入今天的三个值，请求的地址逐字相同。
- 解析结果 `CompletedWorkflowRun` 加上触发方式、状态、链接三个可选字段（今天在 `:1103-1125` 被丢掉）。
- 把新脚本登记进 `STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS`（`:160-171`），改它就不会跑迁移用例。新工作流不用登记：`isFullTriggerPath`（`:413-421`）不认得的工作流本来就是普通档。`STANDARD_ONLY_NON_MIGRATION_WORKFLOWS`（`:149-152`）只有定义，没有代码读它，不往里加。

作业名在工作流与脚本里各写一次，由用例保证相同。

## 3. 主 CI 与耗时统计

### 3.1 主 CI

| 文件 | 改动 |
| --- | --- |
| `WF/ci-work.yml` | 删作业 `e2e-macos`（`:1660-1882`）与它的输出（`:119-121`）；`run_cross_os_e2e` 的说明（`:32-33`）改为只指 Windows |
| `WF/ci.yml` | 删 `E2E_MACOS_RESULT`（`:207`）与三处判定（`:296`、`:304`、`:314`） |

`ci-required` 的 `needs` 不变。计算作业从 13 组变 12 组；机器数普通档 18 → 17、完整档 26 → 25（基数见 `BT/rfc615-ci-calculation-admission.test.ts:256-262`）。

### 3.2 耗时统计

| 文件 | 改动 |
| --- | --- |
| `WF/ci-timings.yml` | `:126`、`:134`、`:137`、`:154` 的 5 改 4；`:191` 的 3 改 2；相邻注释。旧运行的作业更多，仍满足新门槛 |
| `CI/workflow-source.ts` | `CI_WORK_JOB_IDS` 减为 12 个；原 13 个另存为 `RFC690_CI_WORK_JOB_IDS`，继续接受 |
| `CI/refresh-e2e-timings.ts` | 当前拓扑改为 4 / 0 / 2；4 / 1 / 2 归入历史，仍接受。主 CI 刷新时 macOS 的耗时取合并底稿的原值；测全 23 个规格的核对（`:408-419`）只对片数大于 0 的平台做。类型 `E2EShardTopology`（`:44-48`）、`isPartialOsCoreCiTopology`（`:83-89`）与 `readE2EShardCounts`（`:111-133`）都要认 4 / 0 / 2；漏了中间那个，`expectedTierForPlatform`（`:99-109`）会要求 Windows 跑 `pr-full` 而不是 `os-core` |

刷新脚本里“没有 macOS 记 0”的判据是**作业名单里没有 `e2e-macos` 这个键**。键在而值是 `null` 或 `[]` 时仍报错，现有用例锁着（`BT/ci-e2e-timing-refresh.test.ts:499-516`）。记 0 之后只接受 4 / 0 / 2，其余组合仍报错。

新工作流不进 `ci-timings.yml` 的触发名单。它照旧上传耗时产物，供人排查慢用例。

## 4. 发版

`WF/release.yml` 加一个作业，`publish` 依赖它：

```yaml
  macos-e2e-evidence:
    name: macOS e2e evidence
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      # 检出 fetch-depth: 0，装 Bun 1.4.3，不装依赖
      - env:
          GH_TOKEN: ${{ github.token }}
        run: bun scripts/ci/macos-e2e.ts evidence "$GITHUB_SHA"
  publish:
    needs: [build, upgrade-gate, macos-e2e-evidence]
```

- 没有 `needs`，不等任何作业；构建要先等 `create-release`，所以它在构建之前就开始，缺证据时几分钟内就知道。文件已有 `actions: read`（`:35-37`）。
- 退出 1 或 2 都不发布，草稿保留，与 `upgrade-gate` 失败时相同。
- 补法：先让 `e2e-macos` 通过，再 `gh run rerun <发版运行> --failed`。后继通过也算（甲），不用移动 tag。
- 文首的说明（`WF/release.yml:5-13`）与发版手册同步改。

发版手册与 `CLAUDE.md` 同时写明“推 tag 之前先查”，并写明上一次通过之后有过前端改动时，要先手动触发一次 macOS。只写手册也满足批准的规则，但漏看一次就发出去了。

## 5. 值守规则的原文

`CLAUDE.md:12` 与 `AGENTS.md:12` 今天逐字相同，改后也相同。第 4 条的正文保留，只改标题并加一处括号，后面接五条：

> 4. **CI 红了先归因，再修复。** 依据失败 job / step / 日志、确切提交差异与相关依赖判断根因；本 session 引入的问题由本 session 修复，其他 session 引入的问题保留失败证据并等待其自行修复，禁止代改、催办或回退对方代码（偶发失败与两条 macOS 夜跑例外，见下面第二、四条）。不能仅凭“由我 push”、失败文件名或 RFC 前缀判断责任；归属不明时在当前会话说明依据不足，不擅自认领。等待期间继续不受影响的工作，优先事件驱动等待，避免高频查询与重复验证；共享 CI 未绿时如实报告，不冒充整体通过。值守规则（用户 2026-12-25 批准，RFC-742）：
>    - **推送者归因并登记。** 谁推送，谁看这次推送的主 CI 与 `e2e-macos`；排队时被后来的推送顶掉的，看顶掉它的那一次。红了先归因，再对照 `docs/audit-backlog.md`。不是本次提交引入的，或查不清归属的，在那里登记：提交、run 号、作业、失败的用例、报错原文、判断依据（查不清就写明依据不足）；已有同一条就在原条目下补一行。推送者只负责归因和登记，不因为是自己推的就要修。
>    - **偶发失败不挂在某个 session 名下，第二次出现由撞上它的 session 修。** 偶发失败指同一份代码时过时不过，机器慢引起的超时也在内。第一次出现可以只登记；同一条失败（同一个用例，或同一种报错）7 天内第二次出现，由撞上这一次的 session 修，不再等原作者。它可以修改其他 session 留下的用例；查明原因在产品代码里的，也由它修，改变产品行为的仍先走 RFC。不得回退他人的代码。
>    - **macOS 端到端没分到机器，记为“缺证据”。** 判据是作业的步骤数为 0，不看结论。它既不是通过，也不是用例失败。平时只登记，同一天的可以合成一行，随下一次本来就要推的提交一起上去，不为登记单独推送；由下一次推送自动补跑，不为变绿而重跑；只有 RFC 收口或发版缺这份证据时才补跑，用 `gh workflow run e2e-macos.yml --ref main`。作业跑起来之后失败的是真红，照常归因、修复，主 CI 绿也不例外。
>    - **两条 macOS 夜跑的红同样处理。** 即 `backend-macos-nightly` 与 `e2e-cross-os-nightly`。先分清是没分到机器还是用例失败，再登记；用例失败的，按上面偶发失败那一条办。
>    - **RFC 收口前与发版前，要有一次 macOS 端到端通过。** RFC 核对它最后一个改了非文档文件的提交（只改文档的 RFC 用收口提交），发版核对 tag 指向的提交。通过的须是这个提交，或包含它的后继；它之前有过一次通过、其后只改了不影响端到端的文件时，沿用那次通过。只改前端的推送不会自动跑 macOS，缺证据时手动触发。用 `bun scripts/ci/macos-e2e.ts evidence <提交>` 核对，退出码 0 才算有。主 CI 全绿不代替它，被跳过的运行也不算。

另加一句进 `CLAUDE.md` 的发版一节（`:217-220`）：“推 `v*` tag 之前，先用 `bun scripts/ci/macos-e2e.ts evidence <提交>` 确认 macOS 端到端有通过的证据；`release.yml` 会再查一次，缺证据时发布停在草稿。”
`CLAUDE.md:45` 讲 RFC 完工后怎样标 Done，也加半句，指向第 4 条的最后一条。

几点说明：

- 原文里含 proposal §4.4 要确认的几件（第 6、10、11、12 件等），用户 2026-12-25 已全部确认。第二、四条的归属按用户同日的另一个答复写：不挂在某个会话名下（proposal §4.3 末尾“2026-12-25 补”）。
- “平时不重跑”只为 macOS 端到端批准。夜跑与其他含 macOS 的工作流，处置照 `docs/dev-gotchas.md` 的现行写法。
- 批准的内容不含“某个 session 正在做的改动引入的，仍由它修”这样的例外。本次提交引入的真实缺陷本来就由正文管，不在“偶发”之列，所以不另写。
- “没分到机器”的登记不单独推送，是因为没有通过的基线时，任何一次推送都会再去等一台 macOS 机器（§6 第 5 行）。为登记推一次，可能又没分到，又要登记。
- 真实的 macOS 缺陷不是偶发，仍由引入它的会话修，不许别人代改。那个会话不活跃时，收口与发版会一直卡住。规则里不另开口子，遇到时在当前会话请用户指定（proposal 第 29 条）。

## 6. 改前改后

| 情形 | 主 CI 今天 | 主 CI 改后 | `e2e-macos` 改后 |
| --- | --- | --- | --- |
| 产品改动，macOS 通过 | 绿 | 绿 | 绿，成为新基线 |
| 产品改动，没分到机器 | 红 | 绿 | 红，基线不动 |
| 产品改动，macOS 用例失败 | 红 | 绿 | 红，基线不动 |
| 产品改动，Windows 用例失败 | 红 | 红 | 照自己的结果 |
| 上一次没分到机器，这次只改文档 | 升档，跑整套检查，又等 macOS | 只跑文档检查 | **跑** |
| 上一次通过，这次只改文档 | 只跑文档检查 | 同左 | 跳过，绿 |
| 只改前端（之前已通过） | 不跑 macOS，绿 | 同左 | 跳过，绿；不算证据 |
| 先推前端，再推后端用例 | 各自按分档，不跑 macOS | 同左 | 第一次跳过，第二次**跑** |
| PR | 跑 macOS | 不跑 | 不触发 |

最后两行是今天没有的差别：倒数第二行多跑一次 macOS，因为累计差异里有前端改动，而 macOS 从没验过它。

## 7. 失败模式

| 会出什么事 | 结果 | 怎样发现 |
| --- | --- | --- |
| 接口不可用 | `decide` 跑；`evidence` 退出 2，除非已经查到的部分证明了通过 | 摘要与报告写“接口不可用” |
| git 被杀或超时 | 同上 | 写“git 出错” |
| 把跳过的绿当基线 | 没跑成的改动再没有人补，页面上看不出 | 新用例先红；`evidence` 对该改动返回 1 |
| 把没分到机器的当基线 | 同上 | 同上 |
| 误查了 `ci.yml` 的运行 | 主 CI 一绿就跳 | 用例断言请求的地址 |
| 判断的结果没传到 macOS 作业 | 照跑，多用一台机器，不会漏跑 | 核对名字的那条用例 |
| 作业改名而脚本没跟着改 | 永远没有基线，每次推送都跑，证据永远没有 | 名字相同的那条用例 |
| macOS 长时间没有机器 | `e2e-macos` 一直红，收口与发版要等 | 这是批准的底线。主 CI 与日常推送不受影响 |
| 推 tag 时 `e2e-macos` 还没跑完 | 发版的检查退出 1，停在草稿 | 输出写“还在跑”，跑完后重跑失败的作业 |

### 漏改一处会怎样

| 漏了 | 后果 | 谁会红 |
| --- | --- | --- |
| `ci-timings.yml` 的计数 | 主 CI 照绿，但“只改用例”与“只改前端”之后的耗时统计每次失败。**最容易漏** | `BT/rfc632-ci-parallel-and-acceleration.test.ts` 按新的作业名单喂假 `gh` |
| `ci.yml` 只删环境变量，没删判定 | 主 CI 每次红 | `BT/rfc615-ci-calculation-admission.test.ts` 用真实 Bash 执行判定 |
| 判定删了，作业没删 | 没分到机器时 `full-ci` 仍不是 `success`，主 CI 仍红 | 同上，作业名单对不上 |
| `workflow-source.ts` 的名单 | 耗时刷新报“未知的作业名单” | `BT/rfc615-ci-calculation-admission.test.ts`（种回去实跑过，9 条红）。`BT/ci-e2e-timing-refresh.test.ts` 不会红：它的夹具用的就是这份名单 |
| 没留历史名单 | 重放改之前的运行时报错 | `BT/rfc635…` 逐个试每份名单 |
| 新脚本没登记分类 | 改它会跑整套迁移用例 | `BT/rfc634…:732-747` 两向核对 |
| `GH_TOKEN` 没设 | 判断每次都跑；发版的检查每次退出 2 | 新用例断言两处都设了 |
| `CLAUDE.md` 与 `AGENTS.md` 只改一份 | 两种模型守不同的规则 | `BT/rfc742-oncall-rule-text.test.ts` 比对两处的第 4 条。这两份是纯文档路径（`CI/classify-ci-changes.ts:56-62`），所以它要登记进文档检查，否则只改一份的推送是绿的，红的是别人下一次推代码 |
| 规则比对的用例只登记了一处 | 文档检查或“前端加文档”的推送漏跑它 | `BT/architecture/rfc629-ci-optimization-invariants.test.ts:1303-1323` 核对两份名单相同 |

## 8. 测试策略

### 8.1 新用例

两个文件：`BT/rfc742-macos-e2e-workflow.test.ts` 与只比对规则文字的 `BT/rfc742-oncall-rule-text.test.ts`。git 与接口都用假的，不联网；退出码直接测 `main` 的返回值。
只有一组例外：脚本最后那几行（把返回值设成退出码、写两个 `GITHUB_*` 文件、从环境取仓库名、按命令决定查询）只有真的起一个进程才会执行，所以用一个小仓库、本机的假接口和排在最前面的假 `gh` 起真实的入口，断言退出码 0、1、2，以及 `decide` 写出的两个文件。

**`decide` 与 `evidence` 的历史表**：

| 历史 | `decide` | `evidence` |
| --- | --- | --- |
| 从没有运行过 | 跑 | 1 |
| 产品改动通过，接着只改文档 | 跳 | 0（乙） |
| 产品改动没分到机器，接着只改文档 | **跑** | 1，“没跑起来” |
| 同上，但接口给的结论是 `failure`、步骤数 0 | **跑** | 1，“没跑起来” |
| 产品改动用例失败，接着只改文档 | **跑** | 1，“用例失败” |
| 产品改动超时（`cancelled`，有步骤），接着只改文档 | **跑** | 1，“超时或中途取消” |
| 产品改动被顶掉，接着只改文档。作业列表为空、作业在列但步骤数都是 0，两种各一例 | **跑** | 1，“被顶掉” |
| 连续两次没分到机器，接着只改文档 | **跑** | 1，两次都是“没跑起来” |
| 判断作业失败，接着只改文档 | **跑** | 1，“判断作业失败” |
| A 产品改动通过，F 只改前端，C 只改文档 | F、C 都跳 | A：0（甲）；C：1，“跳过” |
| 产品改动通过，接着只改前端，tag 打在后者上 | 跳 | 1；手动触发通过之后 0 |
| 只改前端，接着只改后端用例，分两次推 | 第一次跳，第二次**跑** | 第一次之后：1 |
| 没跑成，中间夹一次跳过的绿 | 不当基线，**跑** | 不当证据，1 |
| 目标提交之后的后继通过 | — | 0（甲） |
| 后继通过，相距超过 200 个提交 | — | 0（甲不看距离） |
| 改了又改回，较旧的一次通过与目标内容相同 | 跑（差异为空） | 0（乙） |
| 基线不是祖先，或超过 200 个提交 | 跑 | — |
| 接口失败、作业接口失败、git 出错 | 跑 | 2 |
| 目标提交不在本地、浅克隆 | — | 2 |
| 有运行的提交不在本地，其余没有证据 | — | 2 |
| 运行还没完成 | — | 1，“还在跑” |
| 手动触发 | 跑 | 通过后算证据 |
| 夜跑通过，`e2e-macos` 没有 | — | 1 |
| 列表里有当前这次运行、有别的仓库的运行 | 都不当基线 | 别的仓库的不当证据 |

另有：

- **不变量**：用一串生成的历史逐次比较，凡是说跳的，从上一次真正通过起的累计差异 `runCrossOsE2e` 都为假。
- **摘要**：两种跳过的文字不同；都带基线提交与运行号；`main` 把它写进 `GITHUB_STEP_SUMMARY`。
- **输出的名字**：`decisionOutputs` 的键、`jobs.decide.outputs` 的键与它们读的 `steps.decide.outputs.*`、macOS 作业的 `if` 与缓存、自检条件里读的 `needs.decide.outputs.*`，逐个相同；跑与跳两种结果写出的 `run` 是 `true` 与 `false`；`if` 用的是 `!= 'false'`。
- **报告的文字**：每种状态的名称、运行链接、补跑命令，甲乙两句说明；“等它跑完再查一次”只在等了有用时出现。
- **两页运行**：只在第二页上的通过找得到，不要第三页。
- **没有跑完的 git**：`decide` 跑，`evidence` 退出 2，都写“git 出错”；另一次运行证明了通过时仍是 0。
- **退出码**：`main` 的 `evidence` 返回 0、1、2 各一例；缺参数返回 2；取数的函数抛出异常时返回 2，不是 1。
- **请求地址**：查的是 `e2e-macos.yml`、`branch=main`，不带 `event=push`；`evidence` 不带 `status=completed`。
- **不碰本机克隆**：`evidence` 发出的 git 命令里没有 `fetch`。
- **工作流**：触发只有推送 main 与手动，没有 `paths` 与 `pull_request`；并发写法；时限 25 分钟；检出深度等于基线的最远距离加一；macOS 作业带条件的步骤、允许失败的步骤逐个列明，构建与跑用例这两步都不在其中；作业名等于脚本里的常量；两个作业的条件；`decide` 设了 `GH_TOKEN`；构建、自检、规格档位、worker 数与 `@nightly` 的排除都在；不再出现 `inputs.` 与 `matrix.`。
- **发版**：`publish.needs` 含 `macos-e2e-evidence`（主 CI 里看住它的就是这一条，见 §8.2）。
- **规则文字**（单独的文件）：`CLAUDE.md` 与 `AGENTS.md` 的第 4 条相同，且含核对命令。它登记进 `WF/ci.yml:118-141` 的文档检查与 `CI/run-backend-frontend-contract-tests.ts:84-103` 的 `BACKEND_DOC_CONTRACT_TESTS`，两份名单都从 18 个变 19 个。

### 8.2 每一项收缩对应的用例

| 收缩（proposal §5） | 用例 |
| --- | --- |
| L1 | `BT/rfc615-ci-calculation-admission.test.ts`：没有 macOS 结果时判定通过；Windows 的每一种不成功仍不通过；环境变量名单里没有 `E2E_MACOS_RESULT` |
| L2 | 新用例：`e2e-macos.yml` 没有 `pull_request`；`BT/rfc690-ci-zero-loss-consolidation.test.ts`：`ci-work.yml` 里没有 `e2e-macos` |
| L3 | 同 L2 的后一条；新用例：手动触发一定跑 |
| L4 | `BT/ci-e2e-timing-refresh.test.ts`：4 / 0 / 2 刷新之后 macOS 的耗时与底稿逐项相同；混进 macOS 产物时报错 |
| L5 | 新用例（主 CI 里跑）：`publish` 依赖新作业；检查的命令、检出深度、`GH_TOKEN`；作业与步骤没有 `continue-on-error`，命令后面没有 `\|\| true`，所以退出 1 与 2 都使作业失败。`.github/scripts/release-upgrade.test.ts`：`publish` 恰好依赖三个作业，新作业不碰正式资产；主 CI 不跑这个文件，只有 `WF/release-upgrade-nightly.yml:61` 与 `WF/release.yml:163` 跑 |

### 8.3 现有用例

要改的清单在 [plan](./plan.md) §4.1。两条要点：

- `BT/rfc632-ci-parallel-and-acceleration.test.ts:944-1130` 用假 `gh` 执行 `ci-timings.yml` 的判断脚本。要按改后的真实名单喂：跳过的构建 1 个、跳过的端到端 1 个。旧形状保留一组，证明仍读得了。
- `:1122-1129` 的反例“跨系统作业不够数”今天去掉两个构建后剩 2 个；门槛改成 2 之后它会变成通过，要改成只剩 1 个。

## 9. 只有真实推送才能证明的

| 步骤 | 应看到 | 运行号 |
| --- | --- | --- |
| 1. 落地的那次推送 | 主 CI 走完整档，没有 macOS 作业，绿。`e2e-macos` 因没有基线而跑 | 2026-12-27，`54d843da3`：主 CI 52158334986，27 个作业通过、3 个按档跳过，没有 macOS 作业；`e2e-macos` 52158334823 判定“没有基线”要跑，macOS 作业没分到机器（0 步） |
| 2. 对该提交运行 `evidence` | 通过了：退出 0。没分到机器：退出 1，写“没跑起来”，主 CI 仍绿 | 2026-12-27 对 `54d843da3`：退出 1，写“没跑起来”并附 GitHub 的两句注记（run 52158334823），主 CI 52158334986 绿。同日有了一次通过（run 52164236299）之后再查：对 `b5c553c78`、`c8b5683e0`、`34dbae6b5` 都退出 0，写“有证据（甲）”，指向那次运行 |
| 3. 有了一次通过之后，推一次纯文档 | 主 CI 只跑文档检查；`e2e-macos` 跳过，摘要里的基线是那次通过 | 2026-12-27，`4da0fc213`（只改文档）：主 CI 52166785197 只跑分类与文档检查，绿；`e2e-macos` 52166785142 跳过，摘要写“从基线以来没有影响端到端的改动，沿用那次通过”，基线是提交 `b5c553c78`、运行 52164236299、相隔 1 个提交 |
| 4. 有了一次通过之后，一次需要 macOS 的推送没跑成（没分到机器或被取消），接着推纯文档 | 第二次必须**跑**。**这是最重要的一步** | 2026-12-27，两次的基线都是提交 `b5c553c78`、运行 52164236299。需要 macOS 的推送 `bb9f5e31e`（下面说的两个文件）：`e2e-macos` 52167240934 判定要跑，写“基线以来有需要在 macOS 上跑的改动，第一个是 e2e/README.md”，相隔 2 个提交；macOS 作业还在排队（0 步）时由本会话取消。接着的 `1aa5892c7`（只改文档）：`e2e-macos` 52167569049 没有跳过，同样的理由判定**跑**，相隔 3 个提交；macOS 作业没分到机器（0 步） |
| 5. 手动触发一次 | 一定跑，不顶掉推送的运行 | 2026-12-27，`b5c553c78`：手动触发的 run 52164236299 判定“手动触发，一定跑”，macOS 作业分到机器，84 条通过；同一提交由推送触发的 run 52164180808 没有被顶掉，照常排队，15 分钟后没分到机器（0 步） |
| 6. 下一次“只改用例”或“只改前端”的推送之后 | 耗时统计工作流成功 | 2026-12-28，`d73839e8f`（只改一份后端用例与文档）：主 CI 52274522590 走只改用例的定向档，6 个作业通过、9 个按档跳过，四个构建与端到端作业都是跳过；耗时统计 52274943907 成功，写“targeted test-only CI run 52274522590; no backend or E2E timing artifacts uploaded.”，后面收耗时的步骤都跳过。“只改前端”的推送还没有遇到 |

第 4 步先看有没有现成的：第一次通过之后，任何会话的推送出现过这个次序，就用那两次的运行号。落地那次不算：那时没有基线，下一次推送本来就会跑。
没有现成的，就用特意留下的一处改动：`e2e/README.md:41` 与 `playwright.config.ts:19` 的片数本来就要改对，这两个文件算端到端改动（`CI/classify-ci-changes.ts:479-483`），会要求跑 macOS。把它们留到第一次通过之后再推，取消本会话自己的这次 `e2e-macos` 运行（排队中或已开跑都行，结果都是没有通过），再推纯文档。
第 6 步可能等一阵子，不挡收口，等到了再补运行号；在那之前由 §8.3 的用例证明。

发版的把关（`release.yml` 的 `macos-e2e-evidence`）第一次真的起作用要等下一次发版，不在这六步里：那次发版时核对它放行或拦下与对同一个提交运行 `evidence` 的结果一致，运行号补在这里。

落地之前不能实跑 `evidence`：工作流不在 main 上时，接口对它回 404（查），命令只能退出 2。改之前主 CI 里的 macOS 通过也不算证据，因为脚本只查新工作流。落地后第一次通过会成为它之前所有提交的证据（甲），所以没有空档。

## 10. 守卫与账本

| 改什么 | 不改会红在哪里 |
| --- | --- |
| `CI/backend-shared-pool.ts`：用 `bun run sync:backend-pool` 写出 | `BT/architecture/rfc629-ci-optimization-invariants.test.ts` 重算全部批池 |
| `CI/classify-ci-changes.ts` 的脚本清单（§2.6） | `BT/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts:732-747` 核对 `CI/` 每个文件都有分类，数目 10 → 11、13 → 14 |
| 文档检查的两份名单：`WF/ci.yml:118-141` 与 `CI/run-backend-frontend-contract-tests.ts:84-103`，各加 `BT/rfc742-oncall-rule-text.test.ts` | `BT/architecture/rfc629-ci-optimization-invariants.test.ts:1303-1323` 核对两份相同；`BT/rfc627-backend-shard-planner.test.ts:142-159` 与 `BT/rfc631-ci-batch-and-tiering.test.ts:329` 把数目写死为 18，要改 19 |
| `BT/rfc615-ci-calculation-admission.test.ts:515-530` 的免安装脚本名单加新脚本 | 不会红；不加就没有人看住它的依赖 |
| `CI/run-backend-frontend-contract-tests.ts` 的端到端名单：只有新用例读 `e2e/` 或 Playwright 配置时才要登记。两个新用例都不读它们 | `BT/architecture/rfc629-ci-optimization-invariants.test.ts:2671-2691` 双向核对 |
| 新用例文件名不含 `architecture`、`boundary`、`ratchet`、`lock`、`guard`、`invariants` 等守卫字样 | 含了就要登记进 `architecture/guard-manifest.json` |
| `design/plan.md` 索引与 `STATE.md` | `BT/rfc-index-status-drift.test.ts` 只在状态与产物矛盾时红，平时靠人 |

## 11. 设计门与实现门

### 11.1 设计门

2026-12-25，三个独立的只读评审，只审功能，各看一面：事实与引用；行为与测试；能否照写实现、是否合规、是否与批准的范围一致。都只读源码与 `gh` 的只读查询，没有运行用例。三位的结论都是“改后通过”。

| 评审 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- |
| 事实与引用 | 0 | 3 | 5 |
| 行为与测试 | 2 | 7 | 6 |
| 实现、合规与范围 | 0 | 6 | 5 |
| 合计 | 2 | 16 | 16 |

三十四条里有五件事被两位同时提到。逐条回到源码核过，除一处（`docs/audit-backlog.md:74-75`，见下）之外都成立，都已折入；改法没有全照提议做的，列在本节末尾。

| 最要紧的发现 | 改了什么 |
| --- | --- |
| 判断的结果没传到 macOS 作业时，macOS 被跳过而整次运行显示绿，以后每次都这样（必须改） | 条件改成 `!= 'false'`；写输出的函数单独导出，用例逐个核对名字（§2.1、§2.6、§8.1）；AC-5；种回的缺陷加一条 |
| 收口核对哪个提交没有写明，两种读法结果相反（必须改） | 写明是 RFC 最后一个改了非文档文件的提交，发版是 tag 指向的提交（§2.5、§5、proposal 第 13 条、plan T10）；历史表加两行 |
| 规则比对的用例不在文档检查里，只改一份的推送是绿的 | 单独一个文件，登记进文档检查的两份名单，18 改 19（§7、§8.1、§10、plan §4.1） |
| 被顶掉的运行会先被说成“判断作业失败” | 调换先后，两种形状各一例（§2.5、§8.1） |
| 退出码没有用例；程序自己出错时会以 1 退出，被当成“没有证据” | 导出 `main`，最外层返回 2（§2.6、§8.1、AC-7） |
| 发版前几乎总要手动跑一次 macOS，表里没说 | proposal 第 20 条、L5，发版手册，历史表加一行 |
| 规则把批准的“偶发失败”写成了“偶发与环境性失败”，还多了“之后由用户另行指定” | 改回“偶发失败”，删掉后一句；偶发的定义单列，请用户确认（§5、proposal 第 23 条） |
| 登记“没分到机器”本身是一次推送，又会去等一台机器 | 登记随下一次本来就要推的提交上去（§5、proposal 第 26 条） |
| 最重要的那步真实验证可能等不到合适的推送 | 先用任何会话自然发生的；没有就用留下的两处端到端文件改动（§9、plan §3、AC-13） |
| `publish` 的依赖只在主 CI 不跑的文件里断言 | 新用例也断言，并写明各在哪里跑（§8.1、§8.2） |
| 夜跑的 macOS 分片仍用那份耗时，今后只在夜跑全绿时更新 | proposal 第 10 条与 L4 |
| 要用户确认的事散在四张表里，有重复，也有一项没编号 | 多出的 Linux 作业编为第 11 条，其后的编号顺延；proposal §4.4 列成 13 件 |

其余的：查不清归属的红也登记；登记文件里漏列的几处；工作流分类清单没有代码读它；几处行号与引用；摘要写到哪里；五次运行怎样选；耗时脚本里要认新片数的三处；真实的 macOS 缺陷没人修时的后果；标题改动写进 proposal；提交与 tag 一起推的后果；历史表补三种情形。

**没有照提议做的**：

- `docs/audit-backlog.md:74-75` 的“owner 待定”不改。那一条已在 2026-12-22 修好、核实并关闭（`:66`、`:90`）。
- 同一文件里带日期的再现记录（如 `:127`、`:146-148`、`:171`）写着“owner 待定”，那是当时的事实，不逐行改；改的是标题、归因与待办，并在文件开头加一条总的说明（plan §4.3）。`:111`、`:115` 的 Windows 浅克隆也不动：它不是偶发，用户已另行指定。
- 工作流分类清单，评审建议“写明只是登记”或者“不登记”，取后者。没有代码读的清单，加一行只会让人以为它起作用。
- 收口核对收口提交的读法没有取。它比批准的“收口前有一次通过”更严，而且常要替别人的前端改动跑一次。
- “环境性失败”没有另列一类请用户确认。机器慢引起的超时时过时不过，算在偶发里；没分到机器另有一条。

折入后的文档没有再送评审。

### 11.2 实现门

2026-12-27，代码与用例全部写完、集中验证过之后做。五个独立的只读评审，只审功能，各看一面，在各自的副本里运行用例、种入缺陷。五位的结论都是“通过，有发现”，没有必须改的。

| 评审 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- |
| 逐条对照需求 | 0 | 2 | 3 |
| 工作流的行为 | 0 | 0 | 2 |
| 用例看不看得住 | 0 | 4 | 5 |
| 规则文字 | 0 | 2 | 5 |
| 文档与账本 | 0 | 5 | 8 |
| 合计 | 0 | 13 | 23 |

三十六条里有重复：积压记录没有跟着改，三位都提到；留着单独推的两个文件排在候选提交的中间，两位提到。去处：

- 27 条在随后的修正里折入，其中“非文档文件没有定义”只在 `docs/dev-gotchas.md` 里写了解释，规则原文没有动；
- 6 条是积压记录、RFC-294 的两份文档、索引、`STATE.md` 与状态行这一类记录，整理落地提交时改；
- 3 条只涉及规则原文，等用户定。

| 最要紧的发现 | 改了什么 |
| --- | --- |
| 脚本最后那几行没有用例：丢了退出码那一行，“查不了”会以 0 退出，发版照样公开 | 用例起真实的进程，核对退出码 0、1、2 与两个输出文件（§8.1） |
| 构建与跑用例两步可以被改成跳过或失败不报，那样的运行仍会被当成证据，没有用例红 | 用例把带条件的步骤、允许失败的步骤逐个列明，这两步都不在其中（§8.1） |
| 端到端规格与前端一起改时要不要自检、上一版片数 4 / 1 / 2 还读不读得了，都没有用例看住 | 各补一条 |
| 没有跑完的 git 被当成“不是祖先”，`evidence` 会把“查不了”说成“没有证据” | 单独一个返回值，算出错（§2.3、§2.6） |
| 检出 200 个提交，最远只取得到相隔 199 的基线 | 检出 201 个（§2.3） |
| 反正不能算证据的运行没跑完时，报告也叫人等 | 只在等了有用时才说（§2.5） |
| 本文没有写全两种状态、两个接口字段与几种退出 2 的情形 | §2.3、§2.5、§2.6 补齐 |
| 发版手册没有分开“没有证据”与“查不了”；`docs/dev-gotchas.md` 的几处片数过时 | 两种退出码的处置分开写；片数按工作流重算 |

修正并整理成落地提交之后，又有两个独立的只读评审各看一面：用例看不看得住（应该改 1，小项 3），逐句核对文档（应该改 3，小项 7）。都没有必须改的。折入的：

- 用例：核对耗时统计的那一条在忙的机器上会到时限，看上去像分档判断错了，现在每个脚本有 30 秒，超时会直接写明；两次先后判断里只有一次没有跑完的两种情形；“没有与它相关的运行”与“这不算通过”两处文字；发版手册引用的两句输出。
- 文档：本节；规则原文等用户定的几处写进 `STATE.md`；`docs/audit-backlog.md` 开头的说明补上三种旧说法；§2.3、§2.5、§4、发版手册、`WF/release.yml` 的注释与 proposal 开头里不准确的几句。

**没有折入的**：

- 规则原文的五处：谁去看两条夜跑，“推送者只负责归因”与“撞上的来修”并排，“非文档文件”没有定义，步骤数为 0 也套得上绿的运行，`CLAUDE.md` 另一条仍允许只加注释并开 issue。原文是用户批准的，不自行改；五处与建议写在 `STATE.md` 本 RFC 那一条里，等用户定。
- 种进去而没有用例红的其余缺陷。第一次种了 236 处，99 处没有用例红，要紧的已经补了用例，剩下的主要是两类：结果不变，或只会更保守（照跑、退出 2）的；在从主 CI 搬来的步骤与旧代码里的，其中 39 处也种进了改动之前的代码，同样没有用例红。
  另有两处在新脚本里：经命令入口手动触发时读的是哪个环境变量，要跑时点名的是哪个文件。代码是对的，原先没有用例看住，落地前各补了一条。
  修正之后种的 79 处里 5 处没有用例红，4 处已补，剩下的一处是去掉 git 的 60 秒时限，不影响结果。
- 主 CI 的检出深度也是 200，同样差一个提交。主 CI 的行为不在本 RFC 之内，没有动。
- 索引与 `STATE.md` 里的提交号，落地之后才能填。

**这道门判断不了的**：凡是要工作流在 main 上才看得到的，即 §9 的六步，以及发版的把关第一次真的起作用（不在那六步里，见 §9 末尾）。做这道门时工作流不在 main 上，`evidence` 查真实的 GitHub 只会得到 404、退出 2；`decide`、`evidence` 的其余结果，以及发版真的被拦下，都只由用例与本机的假接口证明。
