// RFC-317 T49 · findings LC-03 —— `allowTerminal` 逃生口的逐文件精确账本。
//
// 「终态就是终态」是两台状态机共同承重的不变量——正因为它成立，
// `isTerminalNodeRunStatus` 才能在下游任何地方当作「已结算」的闸使用。
// 而 `allowTerminal: true` 是一个**任何调用方都能自己打开**的布尔逃生口：
//
//   · `services/lifecycle.ts` 对 `setNodeRunStatus.allowTerminal` 写着
//     「Default false. Set true ONLY for fixup scripts — never in normal flows.」
//   · 对 `setTaskStatus` 写着「holders: resumeTask, retryNode, repair CR-1,
//     repair T3, and RFC-109 syncTaskWorkflow」——**五个具名持有者**（那段注释随旧写点在 RFC-733 删除）。
//
// 开账时实测是 **21 个生产站点**；RFC-339 把 scheduler 中 5 个 wrapper 站点收敛到
// wrapperMechanics / wrapperRunLifecycle 的 3 个具名站点；RFC-349 为 PostgreSQL 修复引擎
// 补齐 11 个与 SQLite 同语义的显式 repair override，当前为 **30 个**。其中仍包含正常
// 用户流程：review supersede 把一条 `done` 的 node_run 改写成 `canceled`（review.ts）、
// review 兄弟级联把 `done` 改回 `pending`。
// 共享表在这件事上是**斩钉截铁**的：`nextNodeRunStatus` 对任何终态 `cur` 直接抛，
// `nextTaskStatus` 唯二能从终态出发的事件是 `retry` / `sync-workflow`（都只到 `pending`）。
//
// 文档说五个、实际远多于五个，后果不是「文档过期」这么轻——**审下一条新增站点的人失去了
// 基线**：他看不出自己是在扩大既有口子，还是在做一件早有先例的常规操作。
//
// 本文件不改任何语义（那是另一次独立决策），只把现状变成**可见且只能减**的账本：
// 逐文件精确计数 + 每条写清它改写的是哪种终态→X。新增一个站点 ⇒ 红；
// 修掉一个而不销账 ⇒ 也红（否则差额会变成下一个人的免费槽位）。

import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { packageSrcUnits, sourceUnit, type SourceUnit } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')

interface AllowTerminalLedgerEntry {
  readonly file: string
  readonly count: number
  /** 这些站点各自把什么终态改写成什么。 */
  readonly rewrites: string
}

/**
 * 开账当天（RFC-317 T49）为 21 个生产站点；RFC-339 收敛后当前为 19 个。
 *
 * 计数走 AST（`allowTerminal: true` 的属性赋值），不是文本——`lifecycle.ts` 的头注释里
 * 就写着这个词组两次，文本计数会把说明自己的那两行算成站点。
 */
const ALLOW_TERMINAL_LEDGER: readonly AllowTerminalLedgerEntry[] = [
  {
    // RFC-407 把 fanout 分片 / 聚合两条装配线从 wrapperMechanics.ts 迁到 engine/node/agent-single/
    // （wrapperMechanics 2 → 0，两个新 owner 各 1），全仓总数不变。
    file: 'packages/backend/src/modules/task-execution/engine/node/agent-single/runFanoutShard.ts',
    count: 1,
    rewrites:
      '*→pending 的 fanout shard 同代残留重跑（allowedFrom 含 interrupted/failed/canceled）。',
  },
  {
    file: 'packages/backend/src/modules/task-execution/engine/node/agent-single/runFanoutAggregator.ts',
    count: 1,
    rewrites:
      '*→pending 的 fanout aggregator 同代残留重跑（allowedFrom 含 interrupted/failed/canceled）。',
  },
  {
    // RFC-413 把 wrapper 运行账本从 composition/wrapperRunLifecycle.ts 迁到 engine（原文件删除），全仓总数不变。
    file: 'packages/backend/src/modules/task-execution/engine/wrapper/wrapperRunLedger.ts',
    count: 1,
    rewrites:
      'pending|awaiting_review|awaiting_human|interrupted|canceled→running 的 wrapper generation 重新认领；同一站点覆盖 git/loop/fanout 三种 wrapper。RFC-751 加上 failed→running：接着跑过或让过路的 git/loop wrapper 失败后从停下的地方继续。',
  },
  {
    // RFC-406 把 workgroup host 主体从 nodeMechanics.ts 迁到这里（nodeMechanics.ts 删除），全仓总数不变。
    file: 'packages/backend/src/modules/task-execution/engine/node/agent-single/runWorkgroupHost.ts',
    count: 1,
    rewrites: 'done→failed（workgroup host 的 ask-back 被晚到策略关闭）。',
  },
  {
    // RFC-404 把 call 节点主体从 nodeMechanics.ts 迁到这里（nodeMechanics 2 → 1），全仓总数不变。
    file: 'packages/backend/src/modules/task-execution/engine/node/shared/child-call/runChildCallNode.ts',
    count: 1,
    rewrites: 'pending|interrupted|canceled→running（call child adoption 复用既有行）。',
  },
  {
    // RFC-685 把评审决定从 infrastructure/review.ts 原样迁到 application（两处随 supersede 与兄弟级联一起搬），全仓总数不变。
    file: 'packages/backend/src/modules/collaboration/application/review/reviewDecision.ts',
    count: 2,
    rewrites:
      'done→canceled（评审被 supersede，旧轮次作废）、done→pending（兄弟级联重开）。**这两处是正常用户流程**，与 lifecycle.ts 头注释「never in normal flows」直接冲突——账本先如实记下，语义处置另立决策。',
  },
  // RFC-424：`services/task.ts` 的最后一处（测试专用的动态工作流续跑准入）随该入口删除，整条销账（1 → 0）。
  {
    // RFC-675 把修复用例从 infrastructure/taskRouteRepairOperations.ts 原样迁到 application（11 处随 preflight 与
    // applyAction / setTask 一起搬，domain 与存储里没有），全仓总数不变。
    file: 'packages/backend/src/modules/task-execution/application/taskRepair.ts',
    count: 11,
    rewrites:
      'PostgreSQL C1/R1/R2/S1/S2/T2/U1 等生命周期修复分支，与 SQLite repair options 等价地显式越过终态保护；只允许在 provider-owned repair command 内持有。',
  },
  {
    // RFC-359 W8 新增一处（30 → 31）。为什么这条终态改写值得：
    // RFC-098 WP-9 的 `snapshot-lost` / `live-child-survived` 升级——重试 / 同步承诺要恢复的
    // 基线已经被 gc prune（或工作树上还有活着的写者），继续跑等于在上一次失败尝试的残留写
    // 之上重来。任务必须**失败关闭**并留下可诊断的 `error_summary`，否则用户只拿到一个 409
    // 而任务还显示 `done`。SQLite 的同位实现（`services/task.ts` 的 `escalateSnapshotLost` /
    // `escalateLiveChildSurvived`）不需要这个开关，是因为它的升级发生在准入 CAS **之后**、
    // 任务已在 `pending`；PG 侧刻意把判据提到 CAS **之前**（这样被拒的重试一条占位行都不铸），
    // 于是来源必然还是终态，必须显式越过终态保护。目标态 `failed` 本身是终态，
    // 所以这条不会把任务带回活动态（RFC-734 起写点对「终态 → 活动态」一律返回 false，带不带这个开关都一样）。
    //
    // RFC-359 AC-1（第 9 刀）再增一处（1 → 2，全仓总数不变：`services/task.ts` 同时 3 → 2）。
    // 为什么这条终态改写值得：`retry` 合并后中转态是 `interrupted`（它在
    // `TERMINAL_TASK_STATUSES` 里），而级联取消子任务失败时任务必须**失败关闭**
    // 并留下 `retry-child-cancel-failed` 的 `error_summary`。不带这个开关 `trySet` 会
    // **静默返回 false**（它不抛），任务卡在 `interrupted`、错误字段空着，前端据此当
    // 「daemon 重启，可恢复」渲染——而调用方拿到的却是一个 409。退役那份实现同一处
    // 是从 `pending` 收场的（它的中转态就是 `pending`），所以不需要这个开关；
    // 中转态换成 `interrupted` 就必须补上。目标态 `failed` 本身是终态。
    // RFC-681：两处随 retry / sync 的命令用例迁入 task-execution 的 application（同一个文件，计数不变）。
    file: 'packages/backend/src/modules/task-execution/application/taskRoutes/retryNode.ts',
    count: 2,
    rewrites:
      'RFC-098 WP-9 的 snapshot-lost / live-child-survived 升级（终态→failed，写 error_summary 让用户看得见「基线没了」而不是只拿一个 409）；以及 RFC-359 第 9 刀的 retry-child-cancel-failed 收场（interrupted→failed，同样是让失败可见而不是卡在可恢复态）。',
  },
]

/** 一个文件里 `allowTerminal: true` 的**属性赋值**个数（AST，注释与字符串免疫）。 */
export function allowTerminalSiteCount(unit: SourceUnit): number {
  let count = 0
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'allowTerminal' &&
      node.initializer.kind === ts.SyntaxKind.TrueKeyword
    ) {
      count += 1
    }
    ts.forEachChild(node, visit)
  }
  visit(unit.source)
  return count
}

describe('RFC-317 T49 —— allowTerminal 站点账本（只减不增）', () => {
  const units = packageSrcUnits(REPO_ROOT, 'backend')

  test('语料非空（扫空即假绿）', () => {
    expect(units.length).toBeGreaterThan(700)
  })

  test('逐文件计数与账本**逐条相等**', () => {
    const actual = units
      .map((unit) => ({ file: unit.path, count: allowTerminalSiteCount(unit) }))
      .filter((entry) => entry.count > 0)
      .sort((a, b) => a.file.localeCompare(b.file))
    const expected = [...ALLOW_TERMINAL_LEDGER]
      .map((entry) => ({ file: entry.file, count: entry.count }))
      .sort((a, b) => a.file.localeCompare(b.file))
    expect(
      actual,
      '新增了 allowTerminal 站点（去 review 里说清为什么这条终态改写值得），或者修掉了一个却没把账本一起改小——后者会把差额变成下一个人的免费槽位',
    ).toEqual(expected)
  })

  test('总数就是 20，且每条都写清了改写什么', () => {
    // 总数单独锁一条：逐文件相等已经能抓住增减，但这个数仍是 lifecycle.ts
    // 头注释里那句「五个具名持有者」的反证，值得让它在测试里显式出现一次。
    //
    // RFC-359 AC-1（第 8 刀）：31 → 22。少掉的 9 处全部来自修复的**第二份实现**
    //（`platform/persistence/sqlite/taskLifecycleRepair/options-*.ts` 的 7 个文件），
    // 它随两份合一退役——同一批终态改写在留下的那一份里本来就已经记着（那条 count=11）。
    // RFC-424：21 → 20。`services/task.ts` 的测试专用动态工作流续跑准入删除。
    expect(ALLOW_TERMINAL_LEDGER.reduce((sum, entry) => sum + entry.count, 0)).toBe(20)
    for (const entry of ALLOW_TERMINAL_LEDGER) {
      expect(entry.rewrites.length, `${entry.file}.rewrites`).toBeGreaterThan(15)
    }
  })

  test('内核头注释不再声称存在一条 ESLint 规则（LC-07）', () => {
    // `no-direct-node-run-status-write` 在全仓只有一处命中：那句声称它存在的注释本身。
    // 审内核是否密封的人第一眼读到的就是它，会据此认定存在 lint 级、不可绕过的守卫。
    // RFC-734: the kernel is the file with the in-transaction writes; the one read here before is deleted.
    const lifecycle = units.find(
      (unit) =>
        unit.path ===
        'packages/backend/src/modules/task-execution/infrastructure/nodeRunLifecycleTransition.ts',
    )
    expect(lifecycle).toBeDefined()
    expect(
      lifecycle!.text.includes('no-direct-node-run-status-write'),
      '内核头注释又提到了一条不存在的 ESLint 规则——要么实现它，要么指向真正的守卫文件',
    ).toBe(false)
    // 且全仓其它地方也不得出现（实现了它再来改这条）。
    const elsewhere = units.filter((unit) => unit.text.includes('no-direct-node-run-status-write'))
    expect(elsewhere.map((unit) => unit.path)).toEqual([])
  })
})

describe('RFC-317 T49 负向 fixture —— 计数判据真的会咬', () => {
  test('属性赋值被计入', () => {
    expect(
      allowTerminalSiteCount(
        sourceUnit('packages/backend/src/x.ts', `const a = { to: 'pending', allowTerminal: true }`),
      ),
    ).toBe(1)
  })

  test('**注释里**提到不计入（文本计数会把说明自己的那行算成站点）', () => {
    expect(
      allowTerminalSiteCount(
        sourceUnit(
          'packages/backend/src/x.ts',
          `// 需要改写终态的站点传 allowTerminal: true\nexport const ok = 1`,
        ),
      ),
    ).toBe(0)
  })

  test('`allowTerminal: false` 不计入（关着的口子不是口子）', () => {
    expect(
      allowTerminalSiteCount(
        sourceUnit('packages/backend/src/x.ts', `const a = { allowTerminal: false }`),
      ),
    ).toBe(0)
  })

  test('变量转发不计入（判据只认字面 true —— 这是已知盲区，见下）', () => {
    // `allowTerminal: someFlag` 逃得过这条计数。承认它而不是假装没有：真要堵死，
    // 得把布尔换成不可伪造的能力令牌（finding 的 stronger form），那是一次独立的
    // 语义改动，不该混进一次「把现状变可见」的记账里。
    expect(
      allowTerminalSiteCount(
        sourceUnit('packages/backend/src/x.ts', `const a = { allowTerminal: flag }`),
      ),
    ).toBe(0)
  })
})
