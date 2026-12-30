// RFC-359 AC7 / RFC-631: shared zero-dependency core for RFC-359 P0 historical mutation verification.
// Only Bun/Node builtins are used so this module can run both from `scripts/rfc359-p0-mutations.ts`
// and from `scripts/ci/run-postgresql-gate.ts` inside the shared 4-slot PostgreSQL worker pool.
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

export type Provider = 'sqlite' | 'postgresql'

export interface TestCase {
  readonly file: string
  readonly suite: string
  readonly name: string
}

export interface ExpectedFailure {
  readonly test: TestCase
  readonly diagnostics: readonly RegExp[]
}

export interface Phase {
  readonly id: string
  readonly mutation?: string
  readonly passes: readonly TestCase[]
  readonly failures: readonly ExpectedFailure[]
}

export interface PhaseLogVerdict {
  valid: boolean
  reasons: string[]
  expectedPasses: string[]
  expectedFailures: string[]
  actualPasses: string[]
  actualFailures: string[]
  summary: {
    pass: number | undefined
    fail: number | undefined
    expects: number | undefined
  }
}

export interface PhaseRunResult extends PhaseLogVerdict {
  provider: Provider
  phase: string
  mutation: string | null
  command: string[]
  exitCode: number
  signalCode: Bun.Subprocess['signalCode']
  durationMs: number
  logPath: string
  logSha256: string
}

export interface P0MutationRunSummary {
  outputDir: string
  resultsPath: string
  results: PhaseRunResult[]
  failures: string[]
  sourceFilesUnchanged: boolean
  passed: boolean
}

export interface P0ScheduledTask {
  readonly providerIndex: number
  readonly provider: Provider
  readonly phaseIndex: number
  readonly phase: Phase
  readonly partIndex?: number
  readonly partCount?: number
  readonly parentPhase?: Phase
}

export type RunPhaseFn = (
  provider: Provider,
  phase: Phase,
  outputDir: string,
  options?: RunPhaseOptions,
) => Promise<PhaseRunResult>

export interface RunPhaseOptions {
  repoRoot?: string
  baseEnv?: Record<string, string | undefined>
  templateSlot?: number
}

export interface P0MutationCoordinatorOptions {
  providers?: readonly Provider[]
  phases?: readonly Phase[]
  outputDir: string
  repoRoot?: string
  baseEnv?: Record<string, string | undefined>
  sourceFiles?: readonly string[]
  runPhaseFn?: RunPhaseFn
  onLog?: (line: string) => void
  maxBaselineBatches?: number
}

export interface P0MutationCoordinator {
  tryClaimReadyTask: () => P0ScheduledTask | null
  awaitNextTask: () => Promise<P0ScheduledTask | null>
  executeTask: (
    task: P0ScheduledTask,
    options?: { readonly templateSlot?: number },
  ) => Promise<void>
  finalize: () => P0MutationRunSummary
}

export const DEFAULT_REPOSITORY_ROOT = resolve(import.meta.dir, '../..')

const fixture = 'packages/backend/tests/fixtures/rfc359-p0-mutations.ts'

const clarifyTurn: TestCase = {
  file: 'packages/backend/tests/rfc359-t7e-workgroup-clarify-ask-gate.test.ts',
  suite: 'RFC-359 T7e —— 工作组反问许可（clarify ask gate）',
  name: 'P0-12 实际回合：worker 收到反问协议与持久化 nonce，awaiting 结果把 assignment 停在 awaiting_human',
}
const spentBudget: TestCase = {
  ...clarifyTurn,
  name: 'P0-12 实际回合：同 assignment 已问满预算，worker 不再收到反问邀请且仍能交付',
}
const finalize: TestCase = {
  file: 'packages/backend/tests/rfc359-t2b-clarify-decision.test.ts',
  suite: 'RFC-359 T2b —— 快速澄清决定命令（clarifyDecisions）',
  name: '整轮 finalize：round answered、澄清 node_run done、self 条目 sealed+dispatched、铸 clarify-answer rerun、回执 + 事件 + 蒸馏入队',
}
const staleClarify: TestCase = {
  ...finalize,
  name: 'P0-5（T5）：澄清 node_run 已离开 awaiting_human 时整轮 seal 仍成功——CAS 安全 no-op，不 409、答案不回滚',
}
const deferred: TestCase = {
  file: 'packages/backend/tests/rfc359-t1-deferred-question-dispatch.test.ts',
  suite: 'RFC-359 T1 —— 延迟提问自动派发（P0-7）',
  name: '混批 defer 盖列 → 承接 rerun done 后 autoDispatch 补发（__system__）并铸造 rerun',
}
const park: TestCase = {
  ...deferred,
  name: 'park 投影：未派发的 designer 条目让其 home 停车；派发后释放',
}
const rootExecution: TestCase = {
  file: 'packages/backend/tests/rfc359-w5-t21b-execution-chain.test.ts',
  suite: 'RFC-359 W5-T21b real root launch -> TaskEngine -> node -> done',
  name: 'persists task launch, runs the agent subprocess, projects output and releases its owner',
}
const corruptWorkflowDelete: TestCase = {
  file: 'packages/backend/tests/rfc359-t6-corrupt-workflow-delete.test.ts',
  suite: 'RFC-359 T6 —— 定义损坏的工作流可删（P0-6）',
  name: '坏 JSON 定义：owner 走目录删除命令成功，行消失',
}
const staleCorruptWorkflowDelete: TestCase = {
  ...corruptWorkflowDelete,
  name: '版本不匹配：坏定义的行也只报 409 stale，不 422',
}
const workflowRepositoryControl: TestCase = {
  file: 'packages/backend/tests/rfc359-w12-workflow-codec-conformance.test.ts',
  suite: 'RFC-359 W12 —— workflow codec',
  name: '真实仓库 create/get/save/replay/stale 的回执与持久化投影一致',
}
const legacyAgent: TestCase = {
  file: 'packages/backend/tests/rfc359-w14-legacy-mission-execution.test.ts',
  suite: 'RFC-359 P0-9 legacy mission real execution',
  name: 'agent action reaches done and its terminal observer settles the legacy attempt',
}
const legacyScript: TestCase = {
  ...legacyAgent,
  name: 'script action reaches done and its terminal observer settles the legacy attempt',
}
const skillBootRecovery: TestCase = {
  file: 'packages/backend/tests/rfc359-t7d-postgresql-skill-catalog-boot.test.ts',
  suite: 'RFC-359 T7d —— 技能启动屏障在两个引擎上各跑一遍',
  name: 'P0-11 非空启动：原 boot 屏障收掉中途崩溃的新建和它的锁，真实同名创建恢复',
}
const skillBootReverify: TestCase = {
  ...skillBootRecovery,
  name: 'P0-11 非空启动：原 boot 重验健康快照并恢复本次启动的目录可用状态',
}
const driverEffectRelease: TestCase = {
  file: 'packages/backend/tests/rfc359-t7b-driver-release-settles-effects.test.ts',
  suite: 'RFC-359 T7b —— 驱动释放清算 process effect（P0-10）',
  name: '有 spawn receipt 且 run 已终态 → effect succeeded、fence 释放、owner released、intent completed',
}
const taskBootRecovery: TestCase = {
  file: 'packages/backend/tests/rfc359-w3-t4-boot-recovery.test.ts',
  suite: 'RFC-359 W3-T4 —— boot 恢复四步（P0-3 / P0-4）',
  name: 'P0-3 实际启动恢复调用释放前代 owner，持久终态后新意图可继续认领',
}
const revokedOwnerReconcile: TestCase = {
  ...taskBootRecovery,
  name: 'P0-4 前代 owner 已真实撤销时，周期回收仍写入任务和节点终态',
}
const emptyTaskBootRecovery: TestCase = {
  ...taskBootRecovery,
  name: '没有孤儿时四步都是 no-op',
}
const revokedOwnerAutomaticRepair: TestCase = {
  file: 'packages/backend/tests/rfc359-w8-auto-repair-conformance.test.ts',
  suite: 'RFC-359 manual and automatic repair share the same engine',
  name: 'P0-4 S4：前代 owner 已真实撤销时，自动修复仍落库并发出一次 resume',
}
const ambientOwnerContext: TestCase = {
  file: 'packages/backend/tests/rfc359-t7-owner-fences.test.ts',
  suite: 'RFC-359 T7 —— owner 围栏同一规则（P0-1 / P0-2）',
  name: 'P0-1：drive 上下文内不传 executionContext 的节点写入按 owner token 放行',
}
const explicitOwnerContext: TestCase = {
  ...ambientOwnerContext,
  name: 'P0-1：显式 executionContext 仍然优先于环境上下文',
}
const heartbeatEffect: TestCase = {
  ...ambientOwnerContext,
  name: 'P0-2：心跳推进 revision / lease 之后，attach 时冻结的 token 仍能开 effect 并结算',
}
const unchangedEffectOwner: TestCase = {
  ...ambientOwnerContext,
  name: 'P0-2：没有心跳时，同一真实工厂仍创建并结算非空 effect 和资源围栏',
}
const questionDecision: TestCase = {
  file: 'packages/backend/tests/rfc359-t2-question-dispatch-command.test.ts',
  suite: 'RFC-359 T2a —— 问题派发命令端口',
  name: '决定 + 派发 + rerun 铸造 + receipt 一起落地；同 key 重放返回同一 receipt',
}
const reviewDecision: TestCase = {
  file: 'packages/backend/tests/rfc359-t2c-review-decision.test.ts',
  suite: 'RFC-359 T2c —— 评审决定命令（reviewDecisions）',
  name: 'approve：评审 run done、doc_version approved、approved_doc + approval_meta 落 outputs、回执 + 决定事件',
}
const collaborationDraft: TestCase = {
  file: 'packages/backend/tests/rfc359-w12-collaboration-composition.test.ts',
  suite: 'RFC-359 W12 — collaboration route composition',
  name: 'clarify.saveDraft —— 逐题草稿 + 归属落库，重复保存后写胜出',
}
const currentCases = [
  clarifyTurn,
  spentBudget,
  finalize,
  staleClarify,
  deferred,
  park,
  rootExecution,
  corruptWorkflowDelete,
  staleCorruptWorkflowDelete,
  workflowRepositoryControl,
  legacyAgent,
  legacyScript,
  skillBootRecovery,
  skillBootReverify,
  driverEffectRelease,
  taskBootRecovery,
  revokedOwnerReconcile,
  emptyTaskBootRecovery,
  revokedOwnerAutomaticRepair,
  ambientOwnerContext,
  explicitOwnerContext,
  heartbeatEffect,
  unchangedEffectOwner,
  questionDecision,
  reviewDecision,
  collaborationDraft,
]

export const PHASES: readonly Phase[] = [
  { id: 'current-before', passes: currentCases, failures: [] },
  {
    id: 'p0-12-protocol',
    mutation: 'p0-12-protocol',
    passes: [spentBudget],
    failures: [
      {
        test: clarifyTurn,
        diagnostics: [
          /error: expect\(received\)\.toContain\(expected\)/,
          /Expected to contain: "<workflow-clarify>"/,
          /Received: "## Workgroup output protocol\\nThis is the worker turn\./,
          /rfc359-t7e-workgroup-clarify-ask-gate\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  {
    id: 'p0-12-budget',
    mutation: 'p0-12-budget',
    passes: [clarifyTurn],
    failures: [
      {
        test: spentBudget,
        diagnostics: [
          /expect\(worker\.clarifyEnabled\)\.toBe\(false\)/,
          /error: expect\(received\)\.toBe\(expected\)/,
          /Expected: false\s+Received: true/,
          /rfc359-t7e-workgroup-clarify-ask-gate\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  {
    id: 'p0-5',
    mutation: 'p0-5',
    passes: [finalize],
    failures: [
      {
        test: staleClarify,
        diagnostics: [
          /ConflictError: node_run \S+ is terminal \('failed'\); refuse to overwrite \(clarify-deferred-answer\)/,
          /code: "illegal-node-run-transition"/,
          /at setNodeRunStatusTx \([^\n]*nodeRunLifecycleTransition\.ts:\d+:\d+\)/,
        ],
      },
    ],
  },
  {
    id: 'p0-6',
    mutation: 'p0-6',
    passes: [workflowRepositoryControl],
    failures: [
      {
        test: corruptWorkflowDelete,
        diagnostics: [
          /ValidationError: stored definition is not JSON/,
          /category: "validation"/,
          /code: "workflow-definition-corrupt"/,
          /error: "JSON Parse error: Unexpected EOF"/,
          /at workflowFromPersistenceRow \([^\n]*workflowPersistence\.ts:\d+:\d+\)/,
        ],
      },
      {
        test: staleCorruptWorkflowDelete,
        diagnostics: [
          /error: expect\(received\)\.toMatchObject\(expected\)/,
          /^-\s+"category": "conflict",?$/m,
          /^\+ \[ValidationError: stored definition is not JSON\]$/m,
          /rfc359-t6-corrupt-workflow-delete\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  {
    id: 'p0-7',
    mutation: 'p0-7',
    passes: [park],
    failures: [
      {
        test: deferred,
        diagnostics: [
          /error: deferred-question-dispatcher-not-bound/,
          /at autoDispatchDeferredQuestions \([^\n]*rfc359-p0-mutations\.ts:\d+:\d+\)/,
          /rfc359-t1-deferred-question-dispatch\.test\.ts:\d+:\d+/,
        ],
      },
      {
        test: rootExecution,
        diagnostics: [
          /error: deferred-question-dispatcher-not-bound/,
          /expect\(task, task\?\.errorMessage \?\? undefined\)\.toMatchObject\(/,
          /^-\s+"status": "done",?$/m,
          /^\+\s+"status": "failed",?$/m,
          /^\+\s+"errorMessage": "deferred-question-dispatcher-not-bound",?$/m,
          /rfc359-w5-t21b-execution-chain\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  // RFC-603 retired `p0-9-launchers`: composing without either launcher no longer type-checks (RFC-597 and
  // `ReconcilerPorts` require both), and with the `*-launcher-not-wired` branch gone a forged run fails with a
  // TypeError, which this verdict rejects as unrelated. P0-9's terminal-observer half is still representable.
  {
    id: 'p0-9-terminal-observer',
    mutation: 'p0-9-terminal-observer',
    passes: [rootExecution],
    failures: [legacyAgent, legacyScript].map((test) => ({
      test,
      diagnostics: [
        /expect\(settlement\)\.toEqual\(/,
        /error: expect\(received\)\.toEqual\(expected\)/,
        /^-\s+"attemptStatus": "validated",?$/m,
        /^\+\s+"attemptStatus": "claimed",?$/m,
        /^\+\s+"wakeDeliveryKeys": \[\],?$/m,
        /rfc359-w14-legacy-mission-execution\.test\.ts:\d+:\d+/,
      ],
    })),
  },
  {
    id: 'p0-11-barrier',
    mutation: 'p0-11-barrier',
    passes: [skillBootReverify],
    failures: [
      {
        test: skillBootRecovery,
        diagnostics: [
          /P0-11 recoverOperations must settle the crashed creation/,
          /^-\s+"failed",?$/m,
          /^\+\s+"prepared",?$/m,
          /rfc359-t7d-postgresql-skill-catalog-boot\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  {
    id: 'p0-11-reverify',
    mutation: 'p0-11-reverify',
    passes: [skillBootRecovery],
    failures: [
      {
        test: skillBootReverify,
        diagnostics: [
          /expect\(isVerified\(availability, skill\.id\)\)\.toBe\(true\)/,
          /error: expect\(received\)\.toBe\(expected\)/,
          /Expected: true\s+Received: false/,
          /rfc359-t7d-postgresql-skill-catalog-boot\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  {
    id: 'p0-10-unsettled-release',
    mutation: 'p0-10-unsettled-release',
    passes: [skillBootRecovery],
    failures: [
      {
        test: driverEffectRelease,
        diagnostics: [
          /\[rfc359-p0-10-state\] \{"taskId":"([^"]+)","ownerState":"claimed","unresolvedEffectCount":1\}\n[\s\S]*TaskExecutionError: task '\1' still has unresolved effects or resource holds/,
          /code: "task-execution-recovery-required"/,
          /^[ \t]*at (?:<anonymous> \((?:\/(?:[^/\r\n()<>]+\/)*|(?:\.\.?\/)+)?packages\/backend\/src\/modules\/task-execution\/infrastructure\/taskOwnershipPersistence\.ts:\d+:\d+\)|(?:\/(?:[^/\r\n()<>]+\/)*|(?:\.\.?\/)+)?packages\/backend\/src\/modules\/task-execution\/infrastructure\/taskOwnershipPersistence\.ts:\d+:\d+)[ \t]*$/m,
        ],
      },
    ],
  },
  {
    id: 'p0-3-boot-omitted',
    mutation: 'p0-3-boot-omitted',
    passes: [rootExecution],
    failures: [
      {
        test: taskBootRecovery,
        diagnostics: [
          /expect\(recoveredOwner\?\.state\)\.toBe\('released'\)/,
          /error: expect\(received\)\.toBe\(expected\)/,
          /Expected: "released"\s+Received: "claimed"/,
          /rfc359-w3-t4-boot-recovery\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  {
    id: 'p0-4-revoked-reconcile',
    mutation: 'p0-4-revoked-reconcile',
    passes: [emptyTaskBootRecovery],
    failures: [
      {
        test: revokedOwnerReconcile,
        diagnostics: [
          /expect\(state\)\.toEqual\(/,
          /error: expect\(received\)\.toEqual\(expected\)/,
          /^\s+"ownerState": "revoked",?$/m,
          /^\+\s+"reapedRuns": \[\],?$/m,
          /^\+\s+"reapedTasks": \[\],?$/m,
          /^-\s+"runStatus": "interrupted",?$/m,
          /^-\s+"taskStatus": "interrupted",?$/m,
          /^\+\s+"runStatus": "running",?$/m,
          /^\+\s+"taskStatus": "running",?$/m,
          /rfc359-w3-t4-boot-recovery\.test\.ts:\d+:\d+/,
        ],
      },
      {
        test: revokedOwnerAutomaticRepair,
        diagnostics: [
          /expect\(state\)\.toEqual\(/,
          /error: expect\(received\)\.toEqual\(expected\)/,
          /^\+\s+"auditOutcome": "apply-failed",?$/m,
          /^\+\s+"auditOutcomeMessage": "ownerless task mutation refused durable owner for '(?<s4TaskId>task-[^']+)'",[\s\S]*^ {4}"taskId": "\k<s4TaskId>",?$/m,
          /^\+\s+"eventTypes": \[\],?$/m,
          /^-\s+"lifecycleRevision": 2,?$/m,
          /^\+\s+"lifecycleRevision": 1,?$/m,
          /^\s+"nodeRunStatus": "pending",?$/m,
          /^\s+"ownerState": "revoked",?$/m,
          /^\+\s+"repaired": \[\],?$/m,
          /^\+\s+"resolvedAt": null,?$/m,
          /^\+\s+"resumed": \[\],?$/m,
          /^\+\s+"skipped": \[$/m,
          /^\+\s+"reason": "apply-failed-or-lease-held",?$/m,
          /^-\s+"taskStatus": "interrupted",?$/m,
          /^\+\s+"taskStatus": "pending",?$/m,
          /rfc359-w8-auto-repair-conformance\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  {
    id: 'p0-1-ambient-context',
    mutation: 'p0-1-ambient-context',
    passes: [explicitOwnerContext],
    failures: [
      {
        test: ambientOwnerContext,
        diagnostics: [
          /^\[rfc359-p0-1-call\] \{"taskId":"(?<ambientTaskId>t7_[0-9A-HJKMNP-TV-Z]{26})","explicitContext":false,"ambientTaskId":"\k<ambientTaskId>"\}\n[\s\S]*^TaskExecutionError: ownerless task mutation refused durable owner for '\k<ambientTaskId>'$/m,
          /^\s+category: "conflict",$/m,
          /^\s+code: "task-execution-stale-owner"$/m,
          /at assertTaskOwnerlessTx \(rfc359-p0-mutation:ambient-owner-context:\d+:\d+\)/,
        ],
      },
    ],
  },
  {
    id: 'p0-2-owner-snapshot',
    mutation: 'p0-2-owner-snapshot',
    passes: [unchangedEffectOwner],
    failures: [
      {
        test: heartbeatEffect,
        diagnostics: [
          /^\[rfc359-p0-2-snapshot\] \{"taskId":"(?<effectTaskId>t7_[0-9A-HJKMNP-TV-Z]{26})","tokenRevision":\d+,"rowRevision":\d+,"tokenLeaseUntil":\d+,"rowLeaseUntil":\d+\}\n[\s\S]*^TaskExecutionError: task '\k<effectTaskId>' mutation was fenced$/m,
          /^\s+category: "conflict",$/m,
          /^\s+code: "task-execution-stale-owner"$/m,
          /at assertHistoricalEffectOwner \(rfc359-p0-mutation:effect-owner-snapshot:\d+:\d+\)/,
        ],
      },
    ],
  },
  {
    // RFC-400 T3: the mutated adapter registers contexts without the three commands; the real resolvers
    // now live in collaboration/application/commandContext.ts, so the throw frame is that file.
    // RFC-480: the three command entries left public/commands for collaboration/application/commandEntries.ts
    // (no other module called them), so their calling frame is that file.
    id: 'p0-8-command-omission',
    mutation: 'p0-8-command-omission',
    passes: [collaborationDraft],
    failures: [
      {
        test: questionDecision,
        diagnostics: [
          /^error: collaboration question dispatch command is not composed$/m,
          /at requireQuestionDispatchCommand \([^\n]*collaboration\/application\/commandContext\.ts:\d+:\d+\)/,
          /at dispatchTaskQuestions \([^\n]*collaboration\/application\/commandEntries\.ts:\d+:\d+\)/,
          /rfc359-t2-question-dispatch-command\.test\.ts:\d+:\d+/,
        ],
      },
      {
        test: finalize,
        diagnostics: [
          /^error: collaboration clarify decision command is not composed$/m,
          /at requireClarifyDecisionCommand \([^\n]*collaboration\/application\/commandContext\.ts:\d+:\d+\)/,
          /at submitClarifyDecision \([^\n]*collaboration\/application\/commandEntries\.ts:\d+:\d+\)/,
          /rfc359-t2b-clarify-decision\.test\.ts:\d+:\d+/,
        ],
      },
      {
        test: reviewDecision,
        diagnostics: [
          /^error: collaboration review decision command is not composed$/m,
          /at requireReviewDecisionCommand \([^\n]*collaboration\/application\/commandContext\.ts:\d+:\d+\)/,
          /at submitReviewDecision \([^\n]*collaboration\/application\/commandEntries\.ts:\d+:\d+\)/,
          /rfc359-t2c-review-decision\.test\.ts:\d+:\d+/,
        ],
      },
    ],
  },
  { id: 'current-after', passes: currentCases, failures: [] },
]

function fullName(test: TestCase, provider: Provider): string {
  return `${test.suite} [${provider}] > ${test.name}`
}

/** Reject arbitrary exit 1, hook/import errors, missing tests and wrong assertions. */
export function validatePhaseLog(
  raw: string,
  exitCode: number,
  phase: Phase,
  provider: Provider,
): PhaseLogVerdict {
  const log = stripVTControlCharacters(raw)
  const events: { status: string; name: string; precedingOutput: string }[] = []
  let previousEnd = 0
  for (const match of log.matchAll(/^\((pass|fail|skip|todo)\) (.+?)(?: \[[\d.]+(?:ms|s)\])?$/gm)) {
    events.push({
      status: match[1]!,
      name: match[2]!,
      precedingOutput: log.slice(previousEnd, match.index),
    })
    previousEnd = match.index + match[0].length
  }
  const reasons: string[] = []
  const expectedPasses = phase.passes.map((test) => fullName(test, provider)).sort()
  const expectedFailures = phase.failures.map(({ test }) => fullName(test, provider)).sort()
  const actualPasses = events
    .filter((event) => event.status === 'pass')
    .map((event) => event.name)
    .sort()
  const actualFailures = events
    .filter((event) => event.status === 'fail')
    .map((event) => event.name)
    .sort()
  if (JSON.stringify(actualPasses) !== JSON.stringify(expectedPasses))
    reasons.push('passing test names differ')
  if (JSON.stringify(actualFailures) !== JSON.stringify(expectedFailures))
    reasons.push('failing test names differ')
  if (events.some((event) => event.status === 'skip' || event.status === 'todo'))
    reasons.push('unexpected skip/todo')
  const expectedExitCode = phase.failures.length === 0 ? 0 : 1
  if (exitCode !== expectedExitCode) reasons.push(`exit ${exitCode}, expected ${expectedExitCode}`)
  if (/# Unhandled error between tests|^\s+[1-9]\d* errors?$/m.test(log))
    reasons.push('setup/import/unhandled error')
  if (/^error:[^\n]*\btimed out\b|^TimeoutError:/im.test(log))
    reasons.push('unexpected timeout failure')
  const summaryCount = (label: string): number | undefined => {
    const matches = [...log.matchAll(new RegExp(`^\\s+(\\d+) ${label}$`, 'gm'))]
    return matches.length === 1 ? Number(matches[0]![1]) : undefined
  }
  const summary = {
    pass: summaryCount('pass'),
    fail: summaryCount('fail'),
    expects: summaryCount('expect\\(\\) calls'),
  }
  if (summary.pass !== expectedPasses.length || summary.fail !== expectedFailures.length)
    reasons.push('summary differs')
  if (summary.expects === undefined || summary.expects === 0)
    reasons.push('missing assertion count')
  const markers = [...log.matchAll(/^\[rfc359-p0-mutation\] installed=(.+)$/gm)].map(
    (match) => match[1],
  )
  if (JSON.stringify(markers) !== JSON.stringify(phase.mutation ? [phase.mutation] : []))
    reasons.push('mutation preload marker differs')
  const releaseWitnesses = [...log.matchAll(/^\[rfc359-p0-10-state\] (.+)$/gm)]
  if (releaseWitnesses.length !== (phase.mutation === 'p0-10-unsettled-release' ? 1 : 0))
    reasons.push('durable release witness count differs')
  const ambientWitnesses = [...log.matchAll(/^\[rfc359-p0-1-call\] (.+)$/gm)]
  if (ambientWitnesses.length !== (phase.mutation === 'p0-1-ambient-context' ? 1 : 0))
    reasons.push('ambient owner call witness count differs')
  const effectSnapshots = [...log.matchAll(/^\[rfc359-p0-2-snapshot\] (.+)$/gm)]
  if (effectSnapshots.length !== (phase.mutation === 'p0-2-owner-snapshot' ? 1 : 0))
    reasons.push('effect owner snapshot witness count differs')
  if (phase.mutation === 'p0-2-owner-snapshot' && effectSnapshots.length === 1) {
    const snapshot =
      /^\{"taskId":"t7_[0-9A-HJKMNP-TV-Z]{26}","tokenRevision":(\d+),"rowRevision":(\d+),"tokenLeaseUntil":(\d+),"rowLeaseUntil":(\d+)\}$/.exec(
        effectSnapshots[0]![1]!,
      )
    const values = snapshot?.slice(1).map(Number)
    if (
      values === undefined ||
      !values.every((value) => Number.isSafeInteger(value) && value > 0) ||
      values[1]! <= values[0]! ||
      values[3]! <= values[2]!
    )
      reasons.push('effect owner snapshot does not show the actual heartbeat advance')
  }
  for (const failure of phase.failures) {
    const name = fullName(failure.test, provider)
    const event = events.find((item) => item.status === 'fail' && item.name === name)
    for (const diagnostic of failure.diagnostics) {
      if (!event || !diagnostic.test(event.precedingOutput))
        reasons.push(`${failure.test.name}: missing ${diagnostic}`)
    }
  }
  return {
    valid: reasons.length === 0,
    reasons,
    expectedPasses,
    expectedFailures,
    actualPasses,
    actualFailures,
    summary,
  }
}

export function parseOptions(args: readonly string[]) {
  let providers: Provider[] = ['sqlite', 'postgresql']
  let outputDir = 'test-results/rfc359-p0-mutations'
  let concurrency = 1
  const seen = new Set<string>()
  for (let index = 0; index < args.length; index++) {
    const rawArg = args[index]!
    const equals = rawArg.indexOf('=')
    const flag = equals < 0 ? rawArg : rawArg.slice(0, equals)
    const value = equals < 0 ? args[++index] : rawArg.slice(equals + 1)
    if (seen.has(flag) || value === undefined || value.startsWith('--'))
      throw new Error(`Invalid option ${flag}`)
    seen.add(flag)
    if (flag === '--output-dir' && value.length > 0) outputDir = value
    else if (flag === '--providers') {
      providers = value.split(',').map((name) => {
        if (name !== 'sqlite' && name !== 'postgresql') throw new Error(`Unknown provider ${name}`)
        return name
      })
      if (new Set(providers).size !== providers.length) throw new Error('Duplicate providers')
    } else if (flag === '--concurrency') {
      if (!/^[1-8]$/.test(value))
        throw new Error(`Invalid --concurrency '${value}': expected an integer from 1 to 8`)
      concurrency = Number(value)
    } else throw new Error(`Unknown option ${flag}`)
  }
  return { providers, outputDir: resolve(outputDir), concurrency }
}

/** The mutation run fingerprints these before and after, so a run that edited its own
 *  targets is reported as failed. `rfc359-w14-p0-mutation-verdict` asserts every entry
 *  still exists — a file deleted elsewhere used to surface only as an ENOENT inside the
 *  real-PostgreSQL lane, long after the deleting commit was pushed. */
export const sourceFiles = [
  'packages/backend/src/modules/task-execution/domain/workgroup/protocol.ts',
  'packages/backend/src/modules/collaboration/infrastructure/workgroupClarifyAskGate.ts',
  // RFC-683: the seal's transaction body moved to application; P0-5 mutates the seal session's member.
  'packages/backend/src/modules/collaboration/infrastructure/clarify/sealStore.ts',
  'packages/backend/src/modules/collaboration/application/clarify/sealRound.ts',
  'packages/backend/src/modules/collaboration/infrastructure/taskDagCollaborationOperations.ts',
  'packages/backend/src/modules/task-execution/infrastructure/nodeRunLifecyclePersistence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/nodeRunLifecycleTransition.ts',
  'packages/backend/src/modules/task-execution/infrastructure/nodeExecutionPersistence.ts',
  'packages/backend/src/modules/task-execution/application/taskExecutionContext.ts',
  'packages/backend/src/modules/task-execution/application/taskExecutionError.ts',
  'packages/backend/src/modules/task-execution/domain/ownership.ts',
  'packages/backend/src/platform/persistence/batchInsert.ts',
  'packages/backend/src/platform/errors/domainErrors.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskDriverRelease.ts',
  'packages/backend/src/modules/task-execution/infrastructure/inMemoryTaskRuntimeRegistry.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskOwnershipPersistence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskExecutionIntentTerminalPersistence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskExecutionIntentTerminalSequence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskExecutionEffectPersistence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/effectQuiescence.ts',
  'packages/backend/src/modules/task-execution/composition/taskExecutionPersistence.ts',
  'packages/backend/src/modules/task-execution/composition.ts',
  'packages/backend/src/modules/task-execution/composition/taskLifecycleRepair.ts',
  'packages/backend/src/modules/task-execution/composition/bootRecovery.ts',
  'packages/backend/src/modules/task-execution/application/recoverTaskExecutions.ts',
  'packages/backend/src/modules/task-execution/infrastructure/ownedTaskExecution.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskExecutionRecovery.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskRecoveryOperations.ts',
  // RFC-675: the repair use case, its rules, store port and store replace `taskRouteRepairOperations.ts`; the automatic
  // command moved into `application/recovery/autoRepair.ts` (listed below).
  'packages/backend/src/modules/task-execution/application/taskRepair.ts',
  'packages/backend/src/modules/task-execution/domain/repairOptions.ts',
  'packages/backend/src/modules/task-execution/application/ports/taskRepairStore.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskRepairStore.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskLifecycleWriteSequence.ts',
  'packages/backend/src/modules/task-execution/infrastructure/taskLifecycleCommittedEvents.ts',
  'packages/backend/src/platform/persistence/transactionProgram.ts',
  'packages/backend/src/platform/events/committed/append.ts',
  'packages/backend/src/platform/events/committed/appendProgram.ts',
  'packages/backend/src/platform/events/committed/appendShared.ts',
  'packages/backend/src/modules/task-execution/infrastructure/local/deadRunReconcile.ts',
  'packages/backend/src/modules/task-execution/infrastructure/local/orphanRunReap.ts',
  'packages/backend/src/modules/task-execution/application/recovery/autoRepair.ts',
  'packages/backend/src/modules/task-execution/application/lifecycleAlerts/openLifecycleAlerts.ts',
  'packages/backend/src/modules/task-execution/application/recovery/autoRecoveryBreaker.ts',
  'packages/backend/src/modules/task-execution/application/recovery/recoveryEvents.ts',
  'packages/backend/src/modules/task-execution/application/lifecycleAlerts/lifecycleInvariants.ts',
  'packages/backend/src/modules/task-execution/application/lifecycleAlerts/stuckTaskDetector.ts',
  'packages/backend/src/modules/resource-catalog/infrastructure/workflowRepository.ts',
  'packages/backend/src/modules/resource-catalog/infrastructure/workflowPersistence.ts',
  'packages/backend/src/modules/development-automation/composition.ts',
  'packages/backend/src/modules/development-automation/composition/executionTerminalObserver.ts',
  // RFC-509: the terminal wake moved to application; the fixture still replaces the composition entry above.
  'packages/backend/src/modules/development-automation/application/executionTerminalObserver.ts',
  'packages/backend/src/modules/development-automation/application/agentActionOrchestrator.ts',
  'packages/backend/src/modules/resource-catalog/composition/skillCatalogBoot.ts',
  'packages/backend/src/modules/resource-catalog/infrastructure/skills/skillCatalogBootAdapter.ts',
  'packages/backend/src/modules/resource-catalog/infrastructure/skills/skillBootReverify.ts',
  'packages/backend/src/modules/resource-catalog/infrastructure/skills/skillBootAvailability.ts',
  'packages/backend/src/modules/task-execution/domain/executionEffect.ts',
  // RFC-400 T3: the command context split into the application registry/resolvers and the adapter.
  'packages/backend/src/modules/collaboration/application/commandContext.ts',
  'packages/backend/src/modules/collaboration/infrastructure/collaborationCommandContext.ts',
  'packages/backend/src/modules/collaboration/composition/collaborationRouteOperations.ts',
  // RFC-480: the three command entries moved from public/commands to application/commandEntries.
  'packages/backend/src/modules/collaboration/application/commandEntries.ts',
  'packages/backend/src/modules/collaboration/infrastructure/questionDispatchCommand.ts',
  'packages/backend/src/modules/collaboration/infrastructure/clarifyDecisionCommand.ts',
  'packages/backend/src/modules/collaboration/infrastructure/reviewDecisionCommand.ts',
  'packages/backend/src/modules/collaboration/infrastructure/collaborationRouteOperations.ts',
  // RFC-684: `clarify/service.ts` left for the round use cases in application and the round store.
  'packages/backend/src/modules/collaboration/application/clarify/openRound.ts',
  'packages/backend/src/modules/collaboration/application/clarify/designerReadiness.ts',
  'packages/backend/src/modules/collaboration/application/clarify/crossClarifyShortCircuit.ts',
  'packages/backend/src/modules/collaboration/application/clarify/workgroupClarify.ts',
  'packages/backend/src/modules/collaboration/application/ports/clarifyRounds.ts',
  'packages/backend/src/modules/collaboration/application/ports/humanGatePark.ts',
  'packages/backend/src/modules/collaboration/domain/clarifyDesignerRerunReadiness.ts',
  'packages/backend/src/modules/collaboration/infrastructure/clarify/roundStore.ts',
  'packages/backend/src/modules/collaboration/infrastructure/clarifyRounds.ts',
  'packages/backend/tests/helpers/questionDispatchFixture.ts',
  'packages/backend/tests/helpers/reviewDecisionFixture.ts',
  'packages/backend/src/platform/persistence/postgresqlMigrationSequence.ts',
  'packages/backend/src/platform/persistence/migration/legacy/postgresqlMigrationHistory.ts',
  'packages/backend/src/platform/persistence/migration/legacy/postgresqlMigrator.ts',
  'packages/backend/src/bootstrap/persistenceSchema.ts',
  'packages/backend/src/platform/persistence/migration/legacy/v2Contract.ts',
  'packages/backend/src/platform/persistence/schema/canonical.ts',
  'packages/backend/src/platform/persistence/schema/codecs.ts',
  'packages/backend/src/platform/persistence/schema/contract.ts',
  'packages/backend/src/platform/persistence/schema/contractTypes.ts',
  'packages/backend/src/platform/persistence/schema/contribution.ts',
  'packages/backend/src/platform/persistence/schema/drizzle.ts',
  'packages/backend/src/platform/persistence/schema/expressions.ts',
  'packages/backend/src/platform/persistence/schema/postgresqlPlan.ts',
  'packages/backend/src/platform/persistence/schema/registry.ts',
  'packages/backend/src/platform/persistence/schema/roster.ts',
  'packages/backend/src/platform/persistence/schema/sqlitePlan.ts',
  'packages/backend/src/modules/collaboration/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/development-automation/infrastructure/persistence/capabilityTemplateSchema.ts',
  'packages/backend/src/modules/development-automation/infrastructure/persistence/codeHistoryQuerySchema.ts',
  'packages/backend/src/modules/development-automation/infrastructure/persistence/codeHistorySchema.ts',
  'packages/backend/src/modules/development-automation/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/digital-employee/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/event-center/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/identity-access/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/integration/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/intent/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/knowledge-evolution/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/memory/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/resource-catalog/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/run-observability/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/source-control/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/system-operations/infrastructure/persistence/schema.ts',
  'packages/backend/src/modules/task-execution/infrastructure/persistence/schema.ts',
  'packages/backend/src/platform/committed-events/infrastructure/persistence/schema.ts',
  'packages/backend/src/platform/content/infrastructure/persistence/schema.ts',
  'packages/backend/db/postgresql-migrations/meta/0000_rfc349_baseline.plan.json',
  'packages/backend/db/postgresql-migrations/0001_rfc359_task_coverage_indexes.sql',
  'packages/backend/db/postgresql-migrations/meta/0001_rfc359_task_coverage_indexes.upgrade.json',
  'packages/backend/db/postgresql-migrations/0000_rfc349_baseline.sql',
  'packages/backend/db/postgresql-migrations/meta/_journal.json',
  'packages/backend/db/migrations/0225_rfc359_task_count_indexes.sql',
  'packages/backend/db/migrations/meta/_journal.json',
  'packages/backend/tests/migration-freeze.ts',
  'packages/backend/tests/helpers/eachProvider.ts',
  'packages/backend/tests/helpers/eachProviderTaskExecution.ts',
  ...new Set(currentCases.map((test) => test.file)),
  fixture,
  'scripts/ci/rfc359-p0-mutations-core.ts',
  'scripts/rfc359-p0-mutations.ts',
]

function hash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export function sourceHashes(
  repoRoot: string = DEFAULT_REPOSITORY_ROOT,
  files: readonly string[] = sourceFiles,
): Record<string, string> {
  return Object.fromEntries(files.map((file) => [file, hash(readFileSync(join(repoRoot, file)))]))
}

export async function runPhase(
  provider: Provider,
  phase: Phase,
  outputDir: string,
  options?: RunPhaseOptions,
): Promise<PhaseRunResult> {
  const repository = options?.repoRoot ?? DEFAULT_REPOSITORY_ROOT
  const baseEnv = options?.baseEnv ?? process.env
  const tests = [...phase.passes, ...phase.failures.map(({ test }) => test)]
  const pattern = `(?:${tests.map((test) => test.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`
  const command = [
    process.execPath,
    'test',
    ...new Set(tests.map((test) => test.file)),
    '--test-name-pattern',
    pattern,
  ]
  if (phase.mutation) command.push('--preload', join(repository, fixture))
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    AW_TEST_PROVIDERS: provider,
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...(provider === 'postgresql' &&
    options?.templateSlot !== undefined &&
    Number.isInteger(options.templateSlot) &&
    options.templateSlot >= 0 &&
    options.templateSlot <= 7
      ? { AW_TEST_PG_TEMPLATE_SLOT: String(options.templateSlot) }
      : {}),
    ...(baseEnv.CI === 'true' ? { AW_TEST_JOB_IMMUTABLE_ROOT: '1' } : {}),
  }
  delete env['RFC359_P0_MUTATION']
  if (phase.mutation) env['RFC359_P0_MUTATION'] = phase.mutation
  const logPath = join(outputDir, `${provider}-${phase.id}.log`)
  const descriptor = openSync(logPath, 'w')
  const started = Date.now()
  let exitCode: number
  let signalCode: Bun.Subprocess['signalCode']
  try {
    const child = Bun.spawn(command, {
      cwd: repository,
      env,
      stdin: 'ignore',
      stdout: descriptor,
      stderr: descriptor,
      // Whole-process watchdog only. Existing case/hook timeouts are unchanged.
      timeout: 300_000,
    })
    exitCode = await child.exited
    signalCode = child.signalCode
  } finally {
    closeSync(descriptor)
  }
  const raw = readFileSync(logPath, 'utf8')
  const verdict = validatePhaseLog(raw, exitCode, phase, provider)
  if (signalCode !== null) {
    verdict.valid = false
    verdict.reasons.push(`process terminated with ${signalCode}`)
  }
  return {
    provider,
    phase: phase.id,
    mutation: phase.mutation ?? null,
    command,
    exitCode,
    signalCode,
    durationMs: Date.now() - started,
    logPath,
    logSha256: hash(raw),
    ...verdict,
  }
}

/**
 * Splits a multi-file baseline phase (`!phase.mutation && phase.failures.length === 0`) into up to
 * `maxBatches` file-grouped sub-phases balanced by test count, keeping all cases from one file in
 * the same sub-phase. Single-file, empty, or mutation phases are returned untouched.
 */
export function partitionBaselinePhase(phase: Phase, maxBatches = 4): readonly Phase[] {
  if (phase.mutation !== undefined || phase.failures.length > 0) return [phase]
  const byFile = new Map<string, TestCase[]>()
  for (const testCase of phase.passes) {
    const existing = byFile.get(testCase.file)
    if (existing) existing.push(testCase)
    else byFile.set(testCase.file, [testCase])
  }
  const groups = [...byFile.entries()].map(([file, tests], index) => ({ file, tests, index }))
  if (groups.length <= 1 || maxBatches <= 1) return [phase]

  const batchCount = Math.min(maxBatches, groups.length)
  const buckets: { tests: TestCase[]; count: number }[] = Array.from(
    { length: batchCount },
    () => ({ tests: [], count: 0 }),
  )
  const orderedGroups = [...groups].sort(
    (a, b) => b.tests.length - a.tests.length || a.index - b.index,
  )
  for (const group of orderedGroups) {
    let best = 0
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i]!.count < buckets[best]!.count) best = i
    }
    buckets[best]!.tests.push(...group.tests)
    buckets[best]!.count += group.tests.length
  }
  return buckets
    .filter((bucket) => bucket.tests.length > 0)
    .map((bucket, idx) => ({
      id: `${phase.id}.part-${idx + 1}`,
      passes: bucket.tests,
      failures: [],
    }))
}

/**
 * Coordinates the per-provider DAG (`current-before` -> concurrent mutations -> `current-after`)
 * across any number of shared workers without letting idle workers exit early during DAG barriers.
 * Multi-file `current-before` / `current-after` baseline phases are partitioned into up to 4
 * file-grouped sub-batches executed concurrently across the shared worker pool and merged back
 * into a single deterministic `PhaseRunResult` and `${provider}-${phase.id}.log`.
 * Results and failures are always written to `results.json` in deterministic `(provider, phase)` order.
 */
export function createP0MutationCoordinator(
  options: P0MutationCoordinatorOptions,
): P0MutationCoordinator {
  const providers = [...(options.providers ?? (['sqlite', 'postgresql'] as const))]
  const phases = [...(options.phases ?? PHASES)]
  const outputDir = resolve(options.outputDir)
  const repoRoot = options.repoRoot ?? DEFAULT_REPOSITORY_ROOT
  const baseEnv = options.baseEnv ?? process.env
  const trackedSourceFiles = options.sourceFiles ?? sourceFiles
  const runPhaseFn = options.runPhaseFn ?? runPhase
  const onLog = options.onLog ?? ((line: string) => console.log(line))
  const maxBaselineBatches = options.maxBaselineBatches ?? 4

  mkdirSync(outputDir, { recursive: true })

  const before = sourceHashes(repoRoot, trackedSourceFiles)
  const startedAt = new Date().toISOString()
  const resultsPath = join(outputDir, 'results.json')
  const mutationCount = Math.max(0, phases.length - 2)
  const beforeParts: readonly Phase[] =
    phases.length > 0 ? partitionBaselinePhase(phases[0]!, maxBaselineBatches) : []
  const afterParts: readonly Phase[] =
    phases.length >= 2 ? partitionBaselinePhase(phases[phases.length - 1]!, maxBaselineBatches) : []
  const beforeSplit = beforeParts.length > 1
  const afterSplit = afterParts.length > 1

  interface SplitPhaseAccumulator {
    nextPart: number
    completedParts: number
    startedAt: number | null
    partResults: (PhaseRunResult | undefined)[]
    partFailures: (string | undefined)[]
  }

  interface ProviderDagState {
    before: SplitPhaseAccumulator
    beforeDone: boolean
    beforeValid: boolean
    nextMutationOffset: number
    completedMutations: number
    after: SplitPhaseAccumulator
    afterDone: boolean
  }

  const createAccumulator = (count: number): SplitPhaseAccumulator => ({
    nextPart: 0,
    completedParts: 0,
    startedAt: null,
    partResults: Array.from({ length: count }, () => undefined),
    partFailures: Array.from({ length: count }, () => undefined),
  })

  const providerStates: ProviderDagState[] = providers.map(() => ({
    before: createAccumulator(beforeParts.length),
    beforeDone: phases.length === 0,
    beforeValid: false,
    nextMutationOffset: 0,
    completedMutations: 0,
    after: createAccumulator(afterParts.length),
    afterDone: phases.length === 0,
  }))

  const resultsGrid: (PhaseRunResult | undefined)[][] = providers.map(() =>
    Array.from({ length: phases.length }, () => undefined),
  )
  const failuresGrid: (string | undefined)[][] = providers.map(() =>
    Array.from({ length: phases.length }, () => undefined),
  )

  const waiters: (() => void)[] = []
  const wakeAll = (): void => {
    while (waiters.length > 0) {
      const resolveWait = waiters.shift()
      resolveWait?.()
    }
  }

  const collectOrdered = (): { results: PhaseRunResult[]; failures: string[] } => {
    const orderedResults: PhaseRunResult[] = []
    const orderedFailures: string[] = []
    for (let providerIndex = 0; providerIndex < providers.length; providerIndex++) {
      for (let phaseIndex = 0; phaseIndex < phases.length; phaseIndex++) {
        const result = resultsGrid[providerIndex]?.[phaseIndex]
        if (result !== undefined) orderedResults.push(result)
        const failure = failuresGrid[providerIndex]?.[phaseIndex]
        if (failure !== undefined) orderedFailures.push(failure)
      }
    }
    return { results: orderedResults, failures: orderedFailures }
  }

  const save = (
    finished: boolean,
  ): { unchanged: boolean; results: PhaseRunResult[]; failures: string[] } => {
    const after = sourceHashes(repoRoot, trackedSourceFiles)
    const unchanged = JSON.stringify(before) === JSON.stringify(after)
    const { results, failures } = collectOrdered()
    writeFileSync(
      resultsPath,
      JSON.stringify(
        {
          version: 1,
          startedAt,
          finishedAt: finished ? new Date().toISOString() : null,
          bunVersion: Bun.version,
          providers,
          expectedCaseExecutionsPerProvider: phases.reduce(
            (count, phase) => count + phase.passes.length + phase.failures.length,
            0,
          ),
          status: finished ? (failures.length === 0 && unchanged ? 'passed' : 'failed') : 'running',
          sourceFilesUnchanged: unchanged,
          sourceHashesBefore: before,
          sourceHashesAfter: after,
          failures,
          results,
        },
        null,
        2,
      ) + '\n',
    )
    return { unchanged, results, failures }
  }

  save(false)

  const isProviderDone = (state: ProviderDagState): boolean =>
    state.afterDone || (state.beforeDone && !state.beforeValid)

  const isAllDone = (): boolean => providerStates.every(isProviderDone)

  const claimNextReadyTask = (): P0ScheduledTask | null => {
    if (phases.length === 0) return null
    // 1. Start each provider's `current-before` baseline (round-robin across sub-batches so both
    //    sqlite and postgresql saturate slots immediately and unlock mutation pools quickly).
    for (let partOffset = 0; partOffset < beforeParts.length; partOffset++) {
      for (let providerIndex = 0; providerIndex < providers.length; providerIndex++) {
        const state = providerStates[providerIndex]!
        if (state.before.nextPart === partOffset) {
          state.before.nextPart++
          if (state.before.startedAt === null) state.before.startedAt = Date.now()
          return {
            providerIndex,
            provider: providers[providerIndex]!,
            phaseIndex: 0,
            phase: beforeParts[partOffset]!,
            ...(beforeSplit
              ? {
                  partIndex: partOffset,
                  partCount: beforeParts.length,
                  parentPhase: phases[0]!,
                }
              : {}),
          }
        }
      }
    }
    // 2. Dispatch concurrent mutation phases for any provider whose `current-before` passed.
    for (let providerIndex = 0; providerIndex < providers.length; providerIndex++) {
      const state = providerStates[providerIndex]!
      if (state.beforeDone && state.beforeValid && state.nextMutationOffset < mutationCount) {
        const offset = state.nextMutationOffset++
        const phaseIndex = 1 + offset
        return {
          providerIndex,
          provider: providers[providerIndex]!,
          phaseIndex,
          phase: phases[phaseIndex]!,
        }
      }
    }
    // 3. Dispatch `current-after` (split into concurrent sub-batches when multi-file) once all
    //    mutations for that provider have completed.
    if (phases.length >= 2) {
      const afterIndex = phases.length - 1
      for (let partOffset = 0; partOffset < afterParts.length; partOffset++) {
        for (let providerIndex = 0; providerIndex < providers.length; providerIndex++) {
          const state = providerStates[providerIndex]!
          if (
            state.beforeDone &&
            state.beforeValid &&
            state.completedMutations === mutationCount &&
            state.after.nextPart === partOffset
          ) {
            state.after.nextPart++
            if (state.after.startedAt === null) state.after.startedAt = Date.now()
            return {
              providerIndex,
              provider: providers[providerIndex]!,
              phaseIndex: afterIndex,
              phase: afterParts[partOffset]!,
              ...(afterSplit
                ? {
                    partIndex: partOffset,
                    partCount: afterParts.length,
                    parentPhase: phases[afterIndex]!,
                  }
                : {}),
            }
          }
        }
      }
    }
    return null
  }

  const awaitNextTask = async (): Promise<P0ScheduledTask | null> => {
    while (true) {
      const task = claimNextReadyTask()
      if (task !== null) return task
      if (isAllDone()) return null
      await new Promise<void>((resolveWait) => {
        waiters.push(resolveWait)
      })
    }
  }

  const executeTask = async (
    task: P0ScheduledTask,
    taskOptions?: { readonly templateSlot?: number },
  ): Promise<void> => {
    onLog(`[rfc359-p0] ${task.provider} ${task.phase.id}`)
    let result: PhaseRunResult | undefined
    let failure: string | undefined
    try {
      result = await runPhaseFn(task.provider, task.phase, outputDir, {
        repoRoot,
        baseEnv,
        ...(taskOptions?.templateSlot !== undefined
          ? { templateSlot: taskOptions.templateSlot }
          : {}),
      })
      if (!result.valid) {
        failure = `${task.provider}/${task.phase.id}: ${result.reasons.join('; ')}`
      }
    } catch (error) {
      failure = `${task.provider}/${task.phase.id}: ${error instanceof Error ? error.stack : String(error)}`
    }

    const state = providerStates[task.providerIndex]!
    if (
      task.parentPhase !== undefined &&
      task.partIndex !== undefined &&
      task.partCount !== undefined
    ) {
      const parentPhase = task.parentPhase
      const acc = task.phaseIndex === 0 ? state.before : state.after
      acc.partResults[task.partIndex] = result
      acc.partFailures[task.partIndex] = failure
      acc.completedParts++
      if (acc.completedParts < task.partCount) {
        wakeAll()
        return
      }

      const mergedLogPath = join(outputDir, `${task.provider}-${parentPhase.id}.log`)
      const logChunks: string[] = []
      for (let i = 0; i < task.partCount; i++) {
        const partRes = acc.partResults[i]
        const partFail = acc.partFailures[i]
        let chunk = ''
        if (partRes && existsSync(partRes.logPath)) {
          chunk = readFileSync(partRes.logPath, 'utf8')
          if (partRes.logPath !== mergedLogPath) {
            rmSync(partRes.logPath, { force: true })
          }
        } else if (partRes) {
          chunk = [...partRes.actualPasses, ...partRes.actualFailures, ...partRes.reasons].join(
            '\n',
          )
        } else if (partFail) {
          chunk = partFail
        }
        logChunks.push(
          `=== [${partRes?.phase ?? `${parentPhase.id}.part-${i + 1}`}] ===\n${chunk.trimEnd()}\n`,
        )
      }
      const mergedRaw = logChunks.join('\n')
      writeFileSync(mergedLogPath, mergedRaw, 'utf8')

      const expectedPasses = parentPhase.passes
        .map((testCase) => fullName(testCase, task.provider))
        .sort()
      const expectedFailures: string[] = []
      const actualPasses = acc.partResults.flatMap((part) => part?.actualPasses ?? []).sort()
      const actualFailures = acc.partResults.flatMap((part) => part?.actualFailures ?? []).sort()
      const mergedReasons: string[] = []
      let mergedExitCode = 0
      let mergedSignalCode: Bun.Subprocess['signalCode'] = null
      for (let i = 0; i < task.partCount; i++) {
        const partRes = acc.partResults[i]
        const partFail = acc.partFailures[i]
        const partLabel = partRes?.phase ?? `${parentPhase.id}.part-${i + 1}`
        if (partRes === undefined) {
          if (mergedExitCode === 0) mergedExitCode = 1
          mergedReasons.push(partFail ?? `${partLabel}: missing sub-batch result`)
        } else {
          if (partRes.exitCode !== 0 && mergedExitCode === 0) mergedExitCode = partRes.exitCode
          if (partRes.signalCode !== null && mergedSignalCode === null)
            mergedSignalCode = partRes.signalCode
          if (!partRes.valid) {
            for (const reason of partRes.reasons) {
              mergedReasons.push(`${partLabel}: ${reason}`)
            }
          }
        }
      }
      if (JSON.stringify(actualPasses) !== JSON.stringify(expectedPasses)) {
        mergedReasons.push('passing test names differ')
      }
      if (actualFailures.length > 0) {
        mergedReasons.push('failing test names differ')
      }
      const allSummariesPresent = acc.partResults.every(
        (part) =>
          part !== undefined &&
          part.summary.pass !== undefined &&
          part.summary.fail !== undefined &&
          part.summary.expects !== undefined,
      )
      const mergedSummary = allSummariesPresent
        ? {
            pass: acc.partResults.reduce((sum, part) => sum + (part!.summary.pass ?? 0), 0),
            fail: acc.partResults.reduce((sum, part) => sum + (part!.summary.fail ?? 0), 0),
            expects: acc.partResults.reduce((sum, part) => sum + (part!.summary.expects ?? 0), 0),
          }
        : { pass: undefined, fail: undefined, expects: undefined }
      const mergedValid =
        mergedReasons.length === 0 &&
        mergedExitCode === 0 &&
        mergedSignalCode === null &&
        acc.partResults.every((part) => part !== undefined && part.valid)

      const mergedResult: PhaseRunResult = {
        provider: task.provider,
        phase: parentPhase.id,
        mutation: null,
        command: [process.execPath, 'test', ...new Set(parentPhase.passes.map((t) => t.file))],
        exitCode: mergedExitCode,
        signalCode: mergedSignalCode,
        durationMs: Math.max(0, Date.now() - (acc.startedAt ?? Date.now())),
        logPath: mergedLogPath,
        logSha256: hash(mergedRaw),
        valid: mergedValid,
        reasons: mergedReasons,
        expectedPasses,
        expectedFailures,
        actualPasses,
        actualFailures,
        summary: mergedSummary,
      }
      resultsGrid[task.providerIndex]![task.phaseIndex] = mergedResult
      if (!mergedResult.valid) {
        failuresGrid[task.providerIndex]![task.phaseIndex] =
          `${task.provider}/${parentPhase.id}: ${mergedResult.reasons.join('; ')}`
      }
      if (task.phaseIndex === 0) {
        state.beforeDone = true
        state.beforeValid = mergedResult.valid
        if (phases.length === 1) {
          state.afterDone = true
        }
      } else if (task.phaseIndex === phases.length - 1) {
        state.afterDone = true
      }

      save(false)
      wakeAll()
      return
    }

    if (result !== undefined) {
      resultsGrid[task.providerIndex]![task.phaseIndex] = result
    }
    if (failure !== undefined) {
      failuresGrid[task.providerIndex]![task.phaseIndex] = failure
    }

    if (task.phaseIndex === 0) {
      state.beforeDone = true
      state.beforeValid = result !== undefined && result.valid
      if (phases.length === 1) {
        state.afterDone = true
      }
    } else if (task.phaseIndex === phases.length - 1) {
      state.afterDone = true
    } else {
      state.completedMutations++
    }

    save(false)
    wakeAll()
  }

  const finalize = (): P0MutationRunSummary => {
    const { unchanged, results, failures } = save(true)
    return {
      outputDir,
      resultsPath,
      results,
      failures,
      sourceFilesUnchanged: unchanged,
      passed: failures.length === 0 && unchanged,
    }
  }

  return {
    tryClaimReadyTask: claimNextReadyTask,
    awaitNextTask,
    executeTask,
    finalize,
  }
}

export async function runP0Mutations(
  options: P0MutationCoordinatorOptions & { concurrency?: number },
): Promise<P0MutationRunSummary> {
  const concurrency = options.concurrency ?? 1
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error(`Invalid concurrency: ${concurrency}`)
  }
  const coordinator = createP0MutationCoordinator(options)
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const task = await coordinator.awaitNextTask()
        if (task === null) return
        await coordinator.executeTask(task)
      }
    }),
  )
  return coordinator.finalize()
}
