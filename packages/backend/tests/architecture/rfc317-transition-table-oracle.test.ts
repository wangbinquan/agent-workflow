// RFC-317 T47 · findings LC-01 —— CAS 写入必须服从它自己的转移表。
//
// 两台状态机各有一张「(状态, 事件) → 状态」的表，注释里自称单一事实源。实测：
// **写入者从不查它**。
//
//   · 任务侧的写点 `TaskRuntimeLifecyclePersistence.trySet` 读行、判 `isTerminalTaskStatus(from) && !allowTerminal`、
//     再判 `input.allowedFrom.includes(from)` —— 全程不 import、不调用 `nextTaskStatus`。
//     从表里派生 allowedFrom 的只有具名原子（`syncWorkflow`、`transitionHumanGateTaskTx`）。
//     （开账时这里点名的是旧写点 `setTaskStatus` 与它的薄封装 `transitionTaskStatusByEvent`；
//     两者早已没有生产调用方，RFC-733 删除。）
//   · node 侧同形：显式 `to` 的写点（`setNodeRunStatusTx`、端口的 `nodeRuns.set`）从不调 `nextNodeRunStatus`，且它有 49 个生产
//     调用点，事件路径只有 25 个；`mark-done` / `mark-failed` / `mark-canceled` /
//     `iterate-review` / `reject-review` / `mark-exhausted` 六个事件**零生产构造点**。
//
// 于是表的 docstring 写着「调用方的集合是更窄的子集，本预言是超集」——**不成立**。
// 反例逐条可复现：`targetForTaskEvent` 只把 `to:'interrupted'` 映到 `interrupt` 事件，
// 而该事件的 allowed-from 是 `['pending','running']`；可修复动作 T1 写
// `to:'interrupted', allowedFrom:['awaiting_review']`，T2 写 `['awaiting_human']`，
// CR-1 写 `['failed']`，S1 写 `['awaiting_review']`，T3 写 `['done']`。
// `nextTaskStatus(from, {kind:'interrupt'})` 对**每一条**都抛 IllegalTaskTransition。
//
// 后果不是「多几条非法写」这么轻：**状态机因此不能被当作预言使用**。可达性分析、
// UI 可用动作、修复动作的前置校验——凡是想「按表推导」的地方，都会得出与生产不符的结论。
//
// 本文件把那句 docstring 变成可执行判据：每个**静态可知**的 `(to, allowedFrom)` 站点，
// 其 `allowedFrom` 必须是「所有以 to 为目标的事件的 allowed-from 之并」的子集，
// 否则必须逐条入偏离账本（只减不增，每条写清为什么这次持久化了一条表说走不通的边）。

import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  allowedFromForTaskEvent,
  allowedFromStatusesForEvent,
  nextNodeRunStatus,
  targetForTaskEvent,
  NODE_RUN_STATUS,
  type NodeRunStatus,
  type NodeRunTransitionEvent,
  type TaskStatus,
  type TaskTransitionEvent,
} from '@agent-workflow/shared'
import { packageSrcUnits, sourceUnit, type SourceUnit } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')

const TASK_EVENT_KINDS: readonly TaskTransitionEvent['kind'][] = [
  'claim',
  'complete',
  'park-review',
  'park-human',
  'unpark',
  'fail',
  'cancel',
  'interrupt',
  'resume',
  'retry',
  'sync-workflow',
]

const NODE_EVENT_KINDS: readonly NodeRunTransitionEvent['kind'][] = [
  'mark-running',
  'mark-done',
  'mark-failed',
  'mark-canceled',
  'mark-interrupted',
  'park-review',
  'approve-review',
  'iterate-review',
  'reject-review',
  'park-human',
  'resume-clarify',
  'cancel-by-supersede',
  'mark-skipped',
  'mark-exhausted',
  'step-aside',
]

/** node 侧没有 `targetForNodeRunEvent`——从转移函数上反推（目标与来源无关）。 */
function targetForNodeEvent(kind: NodeRunTransitionEvent['kind']): NodeRunStatus | null {
  for (const from of NODE_RUN_STATUS) {
    try {
      return nextNodeRunStatus(
        from as NodeRunStatus,
        {
          kind,
          reason: 'probe',
        } as NodeRunTransitionEvent,
      )
    } catch {
      // 这个来源不合法，换下一个
    }
  }
  return null
}

/** 以 `to` 为目标的所有事件的 allowed-from 之并——表所允许的**最宽**来源集。 */
function taskOracle(to: string): ReadonlySet<string> {
  const out = new Set<string>()
  for (const kind of TASK_EVENT_KINDS) {
    const event = { kind, reason: 'probe' } as TaskTransitionEvent
    if (targetForTaskEvent(event) !== (to as TaskStatus)) continue
    for (const from of allowedFromForTaskEvent(event)) out.add(from)
  }
  return out
}

function nodeOracle(to: string): ReadonlySet<string> {
  const out = new Set<string>()
  for (const kind of NODE_EVENT_KINDS) {
    if (targetForNodeEvent(kind) !== (to as NodeRunStatus)) continue
    for (const from of allowedFromStatusesForEvent({
      kind,
      reason: 'probe',
    } as NodeRunTransitionEvent)) {
      out.add(from)
    }
  }
  return out
}

// RFC-359 AC-1（第 9 刀）—— `trySet` 补进来。任务状态 CAS 的**中立端口**写法是
// `persistence.runtimeLifecycle.trySet({ to, allowedFrom })`（`taskLifecycle.trySet` /
// `lifecycle.trySet` 是同一个方法在不同装配点的名字），两个 provider 共用它。
// 扫描器按被调用的标识符名认站点，所以在补进来之前，**20 个静态可知的站点整批在语料之外**——
// 其中包括 PostgreSQL daemon / 子任务启动 / 子任务生命周期 / fusion 引擎的全部生命周期写点。
// 后果与上面 `setNodeRunStatusInTransaction` 那条注释记的是同一件事，只是规模更大：
// 每有一处从 `setTaskStatus` 迁到中立端口，这条预言的语料就少一处，而下限判据只挡「抽空」，
// 挡不住「慢慢漏光」。任务侧与节点侧不会撞名——20 个站点的接收者全是任务生命周期端口
// （`runtimeLifecycle` / `taskLifecycle` / `lifecycle`），节点行的 CAS 走的是
// `setNodeRunStatus*` 那一组名字。
//
// RFC-733：旧写点删除，`setTaskStatus` / `trySetTaskStatus` 两个名字随之退出。同一个写点的另外两个入口补进来：
// `trySetWithGuard`（同一笔事务里先过调用方的围栏）与 `trySetWhenNoManualQuestionParks`（人工问题围栏）。
// 它们此前不在集合里，任务收场的四笔（两次解除停泊、评审停泊、`done`）和房间唤醒那一笔都看不见。
const TASK_WRITERS = new Set(['trySet', 'trySetWithGuard', 'trySetWhenNoManualQuestionParks'])
// RFC-359 W10 —— `setNodeRunStatusInTransaction` 是事务内内核
// （`modules/task-execution/infrastructure/nodeRunLifecycleTransition.ts` 的 `setNodeRunStatusTx`）
// 在仓库准备那边（`infrastructure/deferredRepositoryPreparation.ts`）的别名。本扫描器按**被调用的标识符名**认站点，
// 漏掉这个别名，准备行回填的站点就从语料里消失。
//
// RFC-734：node 侧端口 `NodeRunLifecyclePersistence` 的方法名就叫 `set`，按名字认会把任何 `.set()` 都算进来；所以它按
// **接收者**认：`….nodeRuns.set({ … })`。仓库准备的两个字面站点改走端口时本来会这样消失；同一条规则也让修复、运行时
// 退出、提交推送、wrapper 账本那些一直在语料之外的站点回到预言里。
const NODE_RUN_PORT_SET = 'nodeRuns.set'
const NODE_WRITERS = new Set([
  'setNodeRunStatus',
  'setNodeRunStatusTx',
  'setNodeRunStatusInTransaction',
  'trySetNodeRunStatus',
])

interface CasSite {
  readonly file: string
  readonly line: number
  readonly writer: string
  readonly to: string
  readonly allowedFrom: readonly string[]
}

/** `nodeRuns.set(…)` / `<anything>.nodeRuns.set(…)`: the explicit write of the node-run writer's port. */
function isNodeRunPortSet(callee: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'set') return false
  const receiver = callee.expression
  if (ts.isIdentifier(receiver)) return receiver.text === 'nodeRuns'
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'nodeRuns'
}

function literalStrings(node: ts.Expression): string[] | null {
  if (!ts.isArrayLiteralExpression(node)) return null
  const out: string[] = []
  for (const element of node.elements) {
    if (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)) {
      out.push(element.text)
      continue
    }
    return null
  }
  return out
}

/** 抽出所有**静态可知**的 `(to, allowedFrom)` CAS 站点。 */
export function casSites(units: readonly SourceUnit[]): CasSite[] {
  const sites: CasSite[] = []
  for (const unit of units) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = isNodeRunPortSet(node.expression)
          ? NODE_RUN_PORT_SET
          : ts.isIdentifier(node.expression)
            ? node.expression.text
            : ts.isPropertyAccessExpression(node.expression)
              ? node.expression.name.text
              : null
        const arg = node.arguments[0]
        if (
          callee !== null &&
          (TASK_WRITERS.has(callee) || NODE_WRITERS.has(callee) || callee === NODE_RUN_PORT_SET) &&
          arg !== undefined &&
          ts.isObjectLiteralExpression(arg)
        ) {
          let to: string | null = null
          let allowedFrom: string[] | null = null
          for (const prop of arg.properties) {
            if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue
            if (prop.name.text === 'to') {
              if (ts.isStringLiteral(prop.initializer)) to = prop.initializer.text
            }
            if (prop.name.text === 'allowedFrom') allowedFrom = literalStrings(prop.initializer)
          }
          if (to !== null && allowedFrom !== null) {
            sites.push({
              file: unit.path.replace('packages/backend/src/', ''),
              line: unit.source.getLineAndCharacterOfPosition(node.getStart(unit.source)).line + 1,
              writer: callee,
              to,
              allowedFrom,
            })
          }
        }
      }
      // RFC-359 AC-1（第 8 刀）：**第二种静态可知形态**——把 `(from, to)` 放进一个
      // `kind: 'task-transition' | 'node-transition'` 的动作描述符，再交给写入者。
      // 合并后的修复实现全用这种写法；只认第一种的话，这 20 个站点会整批掉出语料，
      // 而它们恰恰是本预言最初的反例来源（头注释里 T1 / T2 / CR-1 / S1 / T3 那几条）。
      if (ts.isObjectLiteralExpression(node)) {
        let kind: string | null = null
        let to: string | null = null
        let from: string[] | null = null
        for (const prop of node.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue
          if (prop.name.text === 'kind' && ts.isStringLiteral(prop.initializer)) {
            kind = prop.initializer.text
          }
          if (prop.name.text === 'to' && ts.isStringLiteral(prop.initializer)) {
            to = prop.initializer.text
          }
          if (prop.name.text === 'from') from = literalStrings(prop.initializer)
        }
        if (
          (kind === 'task-transition' || kind === 'node-transition') &&
          to !== null &&
          from !== null
        ) {
          sites.push({
            file: unit.path.replace('packages/backend/src/', ''),
            line: unit.source.getLineAndCharacterOfPosition(node.getStart(unit.source)).line + 1,
            writer: kind,
            to,
            allowedFrom: from,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return sites.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`))
}

/** 一个站点里，表说走不通的那些 `from`。 */
export function offTableSources(site: CasSite): string[] {
  const oracle = TASK_WRITERS.has(site.writer) ? taskOracle(site.to) : nodeOracle(site.to)
  return site.allowedFrom.filter((from) => !oracle.has(from)).sort()
}

const key = (site: CasSite): string => `${site.file}:${site.to}`

interface OffTableDeviation {
  /** `file:to` —— 同一文件对同一目标可能有多个站点，按这个粒度记账。 */
  readonly site: string
  /** 表说走不通、而生产确实在写的那些来源。 */
  readonly offTable: readonly string[]
  readonly why: string
}

/**
 * 开账当天（RFC-317 T47）的真实偏离：23 处；provider cutover 把四个
 * TaskExecution composition 写点收进 owner participants 后为 15 处；RFC-407 把 fanout 那一处随
 * 分片 / 聚合两条装配线拆到两个文件（16 处，表外边集合不变）。
 *
 * **全部集中在一件事上**：终态改写。它们与 `allowTerminal` 账本
 * （`rfc317-allow-terminal-ledger.test.ts`）高度重合，这不是巧合——转移表说
 * 「终态没有出边」，而这些站点靠 `allowTerminal: true` 越过那道闸。
 * 本账本记的是**另一半事实**：越过之后它们具体从哪些状态往哪去。
 *
 * RFC-751：表里多了 `step-aside`（running → pending，开着的 wrapper 交出做过的、等前面的节点），
 * 所以三个以 pending 为目标的站点（fan-out 分片、聚合、评审兄弟级联）的 `running` 不再是表外边。
 *
 * 本次**不改任何语义**。修复动作把一条卡住的终态行拉回可续跑、调度器重新认领一条
 * 被打断的 run、评审 supersede 作废一轮已完成的评审——这些都是产品行为，
 * 该不该保留是独立决策。T47 要做的是让「表与生产不一致」这件事**可见且只能减**：
 * 今天谁都说不出「我们有多少条表外边」，于是也没人能判断第 24 条是不是该拦。
 */
const OFF_TABLE_DEVIATIONS: readonly OffTableDeviation[] = [
  {
    site: 'modules/task-execution/engine/node/agent-single/runFanoutShard.ts:pending',
    offTable: ['canceled', 'failed', 'interrupted', 'pending'],
    why: 'RFC-402 将 shard 的原 nodeRuns.set 调用接到具名 ledger 后显式可见：同一 wrapper generation 的残留分片行原地回到 pending 再次执行，原先已有这五个 allowedFrom 与 allowTerminal: true。这里只登记原恢复路径，不增加可恢复状态。RFC-407 只把它随分片装配线从 wrapperMechanics.ts 迁到 engine/node/agent-single/。',
  },
  {
    site: 'modules/task-execution/engine/node/agent-single/runFanoutAggregator.ts:pending',
    offTable: ['canceled', 'failed', 'interrupted', 'pending'],
    why: 'RFC-402 将 aggregator 的原 nodeRuns.set 调用接到具名 ledger 后显式可见：同一 wrapper generation 的残留聚合行原地回到 pending 再次执行，原先已有这五个 allowedFrom 与 allowTerminal: true。RFC-407 只把它随聚合装配线从 wrapperMechanics.ts 迁到 engine/node/agent-single/。',
  },
  {
    site: 'modules/task-execution/engine/node/agent-single/runWorkgroupHost.ts:failed',
    offTable: ['done'],
    why: 'RFC-402 具名 ledger 方法恢复了原 setRunStatus 包装器遮住的站点：wg-clarify-suppressed-late 把已经 done 的 host run 改判 failed，沿用既有 allowTerminal: true 与原始错误文本；本次只改变调用合同，不增加状态边。RFC-406 只把它随 workgroup host 主体从 nodeMechanics.ts 迁到 engine/node/agent-single/。',
  },
  {
    site: 'modules/task-execution/engine/node/shared/child-call/runChildCallNode.ts:running',
    offTable: ['canceled', 'interrupted'],
    why: 'RFC-402 具名 ledger 方法恢复了原包装器遮住的 call-adoption 站点：接管仍在执行的子任务时把 canceled/interrupted 的父 call 行恢复 running，保留原 allowedFrom、allowTerminal 与接管顺序；本次不修改这条既有恢复策略。RFC-404 只把它随调用节点主体从 nodeMechanics.ts 迁到 engine/node/shared/child-call/。',
  },
  {
    site: 'modules/task-execution/engine/wrapper/wrapperRunLedger.ts:running',
    offTable: ['awaiting_human', 'awaiting_review', 'canceled', 'failed', 'interrupted'],
    why: 'wrapper 的同一代行被重新认领：停在人工门、被取消或被打断的 git / loop / fanout wrapper 续跑时原地回到 running（allowTerminal 账本里同址那一条）。RFC-734 之前就在生产里，只是写成端口的 `nodeRuns.set`，扫描器看不见。RFC-751 加上 failed：跑完之后又接着跑、或让过路的 git / loop wrapper 失败之后，做过的只在它自己的目录里，所以从停下的地方继续（isTakenUpAfterFailure）；别的失败仍然另开一条。',
  },
  {
    site: 'modules/task-execution/application/taskRepair.ts:interrupted',
    offTable: ['done', 'failed'],
    why: '修复动作把已经走到终态的任务打回 interrupted 续跑：CR-1 从 failed（误判失败）、T3 / S3 从 done（误判完成）。表里 `interrupt` 只允许从 pending|running 出发——修复动作的存在前提正是「行已经走到了表说不该到的地方」。RFC-359 第 8 刀把两份修复实现合成一份，同一批边此前记在退役那一份的逐选项站点上；RFC-675 只把站点随 preflight 从 infrastructure 迁到 application。',
  },
  {
    site: 'modules/task-execution/application/taskRepair.ts:awaiting_review',
    offTable: ['done'],
    why: 'R2 修复：评审行丢失时把 done 的任务退回 awaiting_review 重新评审。同上，来源是合并前记在 options-R2.ts 上的那条。',
  },
  {
    site: 'modules/task-execution/application/taskRepair.ts:failed',
    offTable: ['done'],
    why: 'T3 / S3 的 mark-task-failed：把误判为完成的任务改判失败。表里 `fail` 不允许从 done 出发；这条边只由人工修复产生。',
  },
  {
    site: 'modules/collaboration/application/clarify/crossClarifyShortCircuit.ts:done',
    offTable: ['pending'],
    why: 'clarify run 在**还没开跑**时就收到答案：直接从 pending 收成 done，不经过 running。表里 `resume-clarify` 只允许从 awaiting_human 出发。RFC-684 只把站点随交叉澄清短路的用例从 infrastructure 的 `clarify/service.ts` 迁到 application。',
  },
  {
    site: 'modules/collaboration/application/review/reviewDecision.ts:canceled',
    offTable: ['done'],
    why: '评审 supersede：新一轮评审到来时把上一轮已完成的 run 作废。**这是正常用户流程**——与 lifecycle.ts 头注释「never in normal flows」冲突，见 allowTerminal 账本同址条目。RFC-685 只把站点随评审决定的用例从 infrastructure 的 `review.ts` 迁到 application。',
  },
  {
    // RFC-359 AC-1（第 9 刀）新增。`trySet` 补进语料后，20 个中立端口站点里**只有这一条**越界。
    // RFC-681：站点随 retry 的命令用例迁入 task-execution 的 application。
    site: 'modules/task-execution/application/taskRoutes/retryNode.ts:failed',
    offTable: ['interrupted'],
    why: '`retry` 合并后用 `interrupted` 当中转态（`pending` 不在 RESUMABLE_TASK_STATUSES 里，会被 resume 准入当场拒掉），而级联取消旧世代子任务失败时任务必须失败关闭并留下 `retry-child-cancel-failed`。表里 `interrupted` 是终态、没有出边，所以这条靠 `allowTerminal: true` 越闸——见 allowTerminal 账本同址条目。退役那份实现同一处是 `pending → failed`（表内），中转态换了，这条边才浮出来。',
  },
  {
    site: 'modules/collaboration/application/review/reviewDecision.ts:pending',
    offTable: ['awaiting_human', 'done', 'pending'],
    why: '评审兄弟级联：一条被打回时，同批兄弟 run 一并重置为 pending，无论它们当前处在哪一态。RFC-685 只把站点随评审决定的用例迁到 application。',
  },
]

// The backend source and its CAS sites, parsed once when the file loads, for every test that
// reads them. The three RFC-402/403/404 tests at the end of this file used to re-parse the whole
// source inside their own bodies: 6–7.5 s each on the macOS runner, past bun's 5 s test timeout
// (backend-macos-nightly 46146111200, 2026-11-28).
const BACKEND_UNITS = packageSrcUnits(REPO_ROOT, 'backend')
const BACKEND_SITES = casSites(BACKEND_UNITS)

describe('RFC-317 T47 —— CAS 站点的 allowedFrom 必须能从转移表推出来', () => {
  const units = BACKEND_UNITS
  const sites = BACKEND_SITES

  test('语料非空：确实抽到了静态可知的 CAS 站点（抽空即假绿）', () => {
    // 这条不可省：下面的判据形如「越界集合等于账本」，抽不到站点时两边都空，满绿。
    // 下限随收敛下调：RFC-359 W4-D19b 收尾退役 legacy 任务房（1749 行）后，它那 3 个 CAS
    // 站点随实现一起消失（合一后的房间用同一条准入，不是另一套 CAS）。下限只是「别抽空」的
    // 兜底，不是站点数的账本——真正逐条对齐的是下面那条越界集合等于账本的判据。
    expect(units.length).toBeGreaterThan(700)
    // RFC-359 AC-1（第 8 刀）：35 → 25。修复原来有两份实现，退役的那一份把每个选项的
    // `(to, allowedFrom)` 摊成一个个独立的 `setTaskStatus` 站点；留下的那一份用
    // `kind: 'task-transition'` 动作描述符表达同一件事，同样静态可知（上面的抽取器已认它），
    // 只是**同一条转移不再被抄两遍**，所以站点总数本来就该降。下限只是「别抽空」的兜底。
    // RFC-359 AC-1（第 9 刀）：25 → 40。`trySet`（任务状态 CAS 的中立端口写法）补进
    // `TASK_WRITERS` 之后，20 个此前整批在语料之外的站点回到预言里——它们里只有 1 条越界，
    // 其余 19 条本来就守着转移表，只是没人看得见。
    // RFC-386: the session, child-launch and resume reporters share one factory CAS (40 -> 38).
    // RFC-387 removes three duplicate legacy/fusion CAS sites; off-table entries remain exact.
    // RFC-733: measured 54 with the writer's two guarded entries (49 before them); 35 let a third of the corpus go.
    // RFC-734: measured 62 with the explicit write of the node-run port, recognised by its receiver.
    expect(sites.length).toBeGreaterThanOrEqual(58)
    expect(
      sites.filter(
        (site) =>
          site.file === 'modules/task-execution/application/drive/taskDriveCoordinatorFactory.ts',
      ),
    ).toEqual([
      expect.objectContaining({
        writer: 'trySet',
        to: 'failed',
        allowedFrom: ['pending', 'running'],
      }),
    ])
  })

  test('表内站点确实占多数（判据不是恒真）', () => {
    // 如果 oracle 算错、把所有来源都判成合法，下面那条「越界集合等于账本」会因为
    // 两边都空而假绿。这条从反面钉住：确实有一大批站点被判为**表内**。
    // RFC-359 AC-1（第 9 刀）：20 → 35，同上（19 条中立端口站点是表内的）。
    const onTable = sites.filter((site) => offTableSources(site).length === 0)
    // RFC-382: six root failure reporters collapse into one bundle reporter; measured 37 -> 32.
    // The exact off-table ledger below remains unchanged.
    // RFC-386: the three table-conforming reporters now have one shared implementation (32 -> 30).
    // RFC-733: measured 42. RFC-734: measured 49.
    expect(onTable.length).toBeGreaterThanOrEqual(45)
  })

  test('越界站点与偏离账本**逐条相等**（新增一条 ⇒ 红；改对一条不销账 ⇒ 也红）', () => {
    const actual = new Map<string, Set<string>>()
    for (const site of sites) {
      const off = offTableSources(site)
      if (off.length === 0) continue
      const bucket = actual.get(key(site)) ?? new Set<string>()
      for (const from of off) bucket.add(from)
      actual.set(key(site), bucket)
    }
    const rendered = [...actual.entries()]
      .map(([site, froms]) => `${site} ← [${[...froms].sort().join(',')}]`)
      .sort()
    const expected = OFF_TABLE_DEVIATIONS.map(
      (entry) => `${entry.site} ← [${[...entry.offTable].sort().join(',')}]`,
    ).sort()
    expect(
      rendered,
      '出现了新的表外边（去 review 里说清为什么这条持久化的 from→to 值得存在），' +
        '或者某条已被改对却没销账——差额会变成下一个人的免费槽位',
    ).toEqual(expected)
  })

  test('每条偏离都写清了理由', () => {
    for (const entry of OFF_TABLE_DEVIATIONS) {
      expect(entry.why.length, `${entry.site}.why`).toBeGreaterThan(20)
      expect(entry.offTable.length, `${entry.site}.offTable`).toBeGreaterThan(0)
    }
  })
})

describe('RFC-317 T47 负向 fixture —— 预言与抽取判据真的会咬', () => {
  test('抽得到 (to, allowedFrom) 站点', () => {
    const sites = casSites([
      sourceUnit(
        'packages/backend/src/x.ts',
        `await runtimeLifecycle.trySet({ taskId, to: 'running', allowedFrom: ['pending'] })`,
      ),
    ])
    expect(sites).toHaveLength(1)
    expect(sites[0]?.to).toBe('running')
  })

  test('RFC-402 bound ledger methods remain visible to the transition oracle', () => {
    const sites = casSites([
      sourceUnit(
        'packages/backend/src/x.ts',
        "await nodeRunLedger(state).setNodeRunStatus({ nodeRunId, to: 'failed', allowedFrom: ['done'], allowTerminal: true })",
      ),
    ])
    expect(sites).toHaveLength(1)
    expect(offTableSources(sites[0]!)).toEqual(['done'])
  })

  test('RFC-734: the node-run port write is recognised by its receiver, not by the name `set`', () => {
    const sites = casSites([
      sourceUnit(
        'packages/backend/src/x.ts',
        `await nodeRuns.set({ nodeRunId, to: 'done', allowedFrom: ['pending'] })
         await deps.persistence.nodeRuns.set({ nodeRunId, to: 'failed', allowedFrom: ['done'] })
         await cache.set({ to: 'failed', allowedFrom: ['done'] })
         await nodeRuns.transition({ to: 'failed', allowedFrom: ['done'] })`,
      ),
    ])
    expect(sites.map((site) => [site.writer, site.to, offTableSources(site)])).toEqual([
      ['nodeRuns.set', 'done', ['pending']],
      ['nodeRuns.set', 'failed', ['done']],
    ])
  })

  test('表内的边不报（pending → running 是 claim 事件）', () => {
    const [site] = casSites([
      sourceUnit(
        'packages/backend/src/x.ts',
        `await runtimeLifecycle.trySet({ taskId, to: 'running', allowedFrom: ['pending'] })`,
      ),
    ])
    expect(offTableSources(site!)).toEqual([])
  })

  test('表外的边报出来（done → running 在表里不存在）', () => {
    const [site] = casSites([
      sourceUnit(
        'packages/backend/src/x.ts',
        `await runtimeLifecycle.trySet({ taskId, to: 'running', allowedFrom: ['pending', 'done'] })`,
      ),
    ])
    expect(offTableSources(site!)).toEqual(['done'])
  })

  test('node 侧走 node 表（pending → done 在 node 表里不存在）', () => {
    const [site] = casSites([
      sourceUnit(
        'packages/backend/src/x.ts',
        `await setNodeRunStatus({ db, nodeRunId, to: 'done', allowedFrom: ['pending'] })`,
      ),
    ])
    expect(offTableSources(site!)).toEqual(['pending'])
  })

  test('**动态** allowedFrom 抽不到——这是已知盲区，明说而不是假装覆盖', () => {
    // `allowedFrom: SOME_CONST` / `[...spread]` 都逃得过静态抽取。真要覆盖得做类型级
    // 求值，成本远超收益；账本里记的是「静态可知的那 74 个站点」，不是全部写入点。
    expect(
      casSites([
        sourceUnit(
          'packages/backend/src/x.ts',
          `await runtimeLifecycle.trySet({ taskId, to: 'running', allowedFrom: SOURCES })`,
        ),
      ]),
    ).toEqual([])
  })
})

test('RFC-402 script ledger sites remain visible to the named-writer oracle after relocation', () => {
  // casSites orders by the `file:line` string; list these in source order instead.
  const sites = BACKEND_SITES.filter((site) =>
    site.file.startsWith('modules/task-execution/engine/node/script/'),
  ).sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line)
  expect(sites.map((site) => [site.file.split('/').at(-1), site.to, site.allowedFrom])).toEqual([
    ['runOneScriptAttempt.ts', 'failed', ['pending', 'running']],
    ['runOneScriptAttempt.ts', 'running', ['pending']],
    ['runOneScriptAttempt.ts', 'failed', ['running']],
    ['runOneScriptAttempt.ts', 'done', ['running']],
    ['runScriptNode.ts', 'failed', ['pending']],
  ])
  for (const site of sites)
    expect(site.allowedFrom.filter((from) => !nodeOracle(site.to).has(from))).toEqual([])
  // The conditional aborted target is still a named writer; .set() never joins the matcher.
  expect(NODE_WRITERS.has('set')).toBe(false)
})

test('RFC-404 call-node literal CAS sites moved with the shared child-call body', () => {
  const all = BACKEND_SITES
  const sites = all
    .filter(
      (site) =>
        site.file === 'modules/task-execution/engine/node/shared/child-call/runChildCallNode.ts',
    )
    .sort((a, b) => a.line - b.line)
  expect(sites.map((site) => [site.writer, site.to, site.allowedFrom])).toEqual([
    ['setNodeRunStatus', 'running', ['pending', 'interrupted', 'canceled']],
    ['setNodeRunStatus', 'done', ['running']],
  ])
  // The adoption resume keeps its registered off-table edges; the child-done settle is on-table.
  expect(offTableSources(sites[0]!).sort()).toEqual(['canceled', 'interrupted'])
  expect(offTableSources(sites[1]!)).toEqual([])
  // RFC-406: nodeMechanics.ts is gone; the workgroup host that replaced it there owns no call-node edge.
  expect(
    all.filter(
      (site) =>
        site.file === 'modules/task-execution/engine/node/agent-single/runWorkgroupHost.ts' &&
        offTableSources(site).includes('interrupted'),
    ),
  ).toEqual([])
})

test('RFC-403 code-host and cross-clarify literal CAS sites remain visible in their real owners', () => {
  const all = BACKEND_SITES
  for (const [file, expected] of [
    ['code-host-call/runCodeHostCallNode.ts', ['running']],
    ['clarify-cross-agent/runCrossClarifyNode.ts', ['failed', 'canceled']],
  ] as const) {
    const sites = all
      .filter((site) => site.file === 'modules/task-execution/engine/node/' + file)
      .sort((a, b) => a.line - b.line)
    expect(sites.map((site) => site.to)).toEqual([...expected])
    for (const site of sites) {
      expect(site.writer).toBe('setNodeRunStatus')
      expect(site.allowedFrom).toEqual(['pending'])
      expect(offTableSources(site)).toEqual([])
    }
  }
  // A generic .set() must not masquerade as the named node lifecycle port.
  expect(
    casSites([
      sourceUnit(
        'packages/backend/src/fixture.ts',
        "ports.ledger.set({ to: 'running', allowedFrom: ['pending'] })",
      ),
    ]),
  ).toEqual([])
})
