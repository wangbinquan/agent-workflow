// RFC-328 T25/T28 — source-complete authority guards. Each rule is exercised
// against the real backend corpus and an independent negative fixture so an
// empty glob or inert regex cannot make the architecture gate green.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, packageSrcUnits, sourceUnit, type SourceUnit } from './architecture/census'
import {
  buildTaskExecutionAuthorityEntries,
  buildTaskExecutionControlGateways,
  buildTaskOwnedEffectEntries,
  buildCodeHostRecoveryBindingManifest,
  validateCodeHostRecoveryBindingManifest,
  validateTaskExecutionContracts,
} from './architecture/rfc328TaskExecutionLedger'
import { idleAlternatives } from './helpers/idleAlternatives'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')

type GuardUnit = Pick<SourceUnit, 'path' | 'text' | 'source'>

const WORKER_MUTATION_FILES = new Set([
  // RFC-468: `services/nodeRunMint.ts` is deleted (it never wrote rows itself; `mintNodeRunTx` retired with RFC-359).
  // RFC-734: `infrastructure/taskLifecycle.ts` is deleted (its writes went through `nodeRunWriteProtocol.ts` as well).
  // RFC-454: the runner body (the `services/runner.ts` re-export it was listed under is deleted).
  // RFC-491: the native compatibility run left production for tests/helpers (contract tests only).
  'packages/backend/src/modules/task-execution/infrastructure/local/scriptRun.ts',
])
const WORKER_MUTATION_CALLABLES = new Map<string, ReadonlySet<string>>([
  [
    'packages/backend/src/modules/task-execution/engine/kernel/merge.ts',
    new Set(['persistPendingSubResolves']),
  ],
  [
    'packages/backend/src/modules/task-execution/application/runtimeSessionLease.ts',
    new Set([
      'claimNewRuntimeSession',
      'confirmRuntimeSessionResume',
      'rotateRuntimeSessionLease',
      'markRuntimeSessionResetPending',
      'discardRuntimeSessionLease',
    ]),
  ],
  [
    'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/sessionCapture.ts',
    new Set(['captureChildSessions', 'markCaptureFailed']),
  ],
  [
    'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/subagentLiveCapture.ts',
    new Set(['tickOnce']),
  ],
  [
    'packages/backend/src/modules/runtime-management/infrastructure/drivers/claudeCode/sessionCapture.ts',
    new Set(['persistRows']),
  ],
  [
    'packages/backend/src/modules/task-execution/infrastructure/taskPreparationParticipant.ts',
    new Set(['writeWorkspace']),
  ],
])
const WORKER_MUTATION_TABLES = new Set(['tasks', 'nodeRuns', 'nodeRunOutputs', 'nodeRunEvents'])
const OWNED_MUTATION_GATEWAYS = new Set([
  'recordSpawnReceipt',
  'settleTerminal',
  'withOwnedTaskTx',
  // RFC-359 W4-D28b：同步网关（withTaskExecutionMutation / withTaskExecutionTransaction 及其
  // withCurrent* 变体）已整体退役，两个引擎共用 `withTaskExecutionWrite` + `fenceTaskWrite`。
  'withTaskExecutionWrite',
])

interface TaskEffectBoundaryContract {
  readonly callable: string
  /** The low-level call that crosses the logical execution-effect boundary. */
  readonly actCallees: ReadonlySet<string>
  /** Exactly one of these registration gateways must own that boundary. */
  readonly observerCallees: ReadonlySet<string>
}

const TASK_EFFECT_BOUNDARIES = new Map<string, readonly TaskEffectBoundaryContract[]>([
  [
    // RFC-475: the commit attempt's act is Source Control's workspace change
    // publication; the repository effect still brackets it at the call site.
    'packages/backend/src/modules/task-execution/infrastructure/commitPushAttempt.ts',
    [
      {
        callable: 'runCommitPush',
        actCallees: new Set(['publish']),
        observerCallees: new Set(['createLocalEffectAttemptObserver']),
      },
    ],
  ],
  [
    'packages/backend/src/modules/task-execution/engine/kernel/isolation.ts',
    [
      {
        callable: 'createIsoUnderLock',
        actCallees: new Set(['create']),
        observerCallees: new Set(['createLocalEffectAttemptObserver']),
      },
    ],
  ],
  [
    'packages/backend/src/modules/task-execution/engine/kernel/merge.ts',
    [
      {
        callable: 'mergeBackAndSettle',
        actCallees: new Set(['mergeIsolatedWorkspace', 'snapshotIsolatedWorkspace']),
        observerCallees: new Set(['createLocalEffectAttemptObserver']),
      },
    ],
  ],
  [
    'packages/backend/src/modules/task-execution/engine/kernel/isolationCleanup.ts',
    [
      {
        callable: 'discardNodeIso',
        // RFC-356 T3：丢弃这一跳从「一发 `removeWorktree`」换成回收阶梯
        // （`reclaimWorktreePath`：remove → 锁外退避删除 → prune）。守卫锁的判据
        // 不变——**这个真实外部副作用必须被 effect observer 括起来**——只是 act
        // 原语换了名字。RFC-328 的 act 清单按名字匹配，所以改实现必须同步改这里，
        // 否则守卫会报「act boundary 不见了」（本 RFC 实撞，CI run 33840839902）。
        actCallees: new Set(['discardIsolatedWorkspace']),
        observerCallees: new Set(['createLocalEffectAttemptObserver']),
      },
    ],
  ],
  [
    // RFC-477: the node-run rollback moved from services/nodeRollback.ts into task-execution infrastructure.
    'packages/backend/src/modules/task-execution/infrastructure/nodeRollback.ts',
    [
      {
        callable: 'rollbackNodeRunWorktrees',
        actCallees: new Set(['rollbackToSnapshot']),
        observerCallees: new Set([
          'createLocalEffectAttemptObserver',
          'createNodeRollbackEffectObserver',
        ]),
      },
    ],
  ],
  [
    // RFC-370 M1: runNode reaches its process through the selected agent
    // invocation; each binding's `execute` brackets its act (the native child
    // submission, or the hosted CS run / adopt) with the durable process effect.
    'packages/backend/src/modules/task-execution/infrastructure/local/agentInvocation.ts',
    [
      {
        callable: 'execute',
        actCallees: new Set(['submit']),
        observerCallees: new Set(['createProcessEffectAttemptObserver']),
      },
    ],
  ],
  [
    'packages/backend/src/modules/task-execution/infrastructure/crewstation/agentInvocationPreparation.ts',
    [
      {
        callable: 'execute',
        actCallees: new Set(['run', 'adopt']),
        observerCallees: new Set(['createProcessEffectAttemptObserver']),
      },
    ],
  ],
  [
    'packages/backend/src/modules/task-execution/engine/node/code-host-call/runCodeHostCallNode.ts',
    [
      {
        callable: 'runCodeHostCallNode',
        actCallees: new Set(['executeCodeHostCall']),
        observerCallees: new Set(['createCodeHostEffectAttemptObserver']),
      },
    ],
  ],
  [
    // RFC-478: the deferred repository preparation (and this act site) left services/task.ts.
    'packages/backend/src/modules/task-execution/infrastructure/deferredRepositoryPreparation.ts',
    [
      {
        callable: 'runDeferredRepoPreparation',
        // RFC-363：同一个 effect observer 覆盖 durable participant 与历史任务适配入口；
        // 原物化机制现在在 adapter 内。两条实际分支都必须存在，不能只保留一个空壳调用。
        actCallees: new Set([
          'prepareDurableRepositoryWorkspace',
          'prepareLegacyDeferredWorkspace',
        ]),
        observerCallees: new Set(['createLocalEffectAttemptObserver']),
      },
    ],
  ],
  [
    'packages/backend/src/modules/task-execution/engine/node/script/runOneScriptAttempt.ts',
    [
      {
        callable: 'runOneScriptAttempt',
        actCallees: new Set(['runScriptProcess']),
        observerCallees: new Set(['createProcessEffectAttemptObserver']),
      },
    ],
  ],
])
const CANONICAL_MUTATION_SYMBOLS = new Map<string, ReadonlySet<string>>([
  [
    'packages/backend/src/modules/task-execution/infrastructure/taskPreparationParticipant.ts',
    new Set(['writeWorkspace']),
  ],
])

const FACTORY_ALLOWLIST = new Map<string, ReadonlySet<string>>([
  [
    'createWorkerIdentity',
    // RFC-517: the claim moved with the task execution module from the module root to infrastructure.
    new Set(['packages/backend/src/modules/task-execution/infrastructure/taskExecutionModule.ts']),
  ],
  [
    'createOwnershipToken',
    new Set([
      'packages/backend/src/modules/task-execution/infrastructure/taskOwnershipPersistence.ts',
    ]),
  ],
  [
    'createClaimAttachPermit',
    new Set(['packages/backend/src/modules/task-execution/application/taskClaimGate.ts']),
  ],
  [
    // RFC-359 W3-T4：锁证明由 provider 中立的 boot 恢复序列铸造，两个 daemon 入口都只传 lock 路径 / pid。
    'createExclusiveDaemonLockProof',
    new Set(['packages/backend/src/modules/task-execution/composition/bootRecovery.ts']),
  ],
  [
    'createVerifiedTakeoverProof',
    new Set([
      'packages/backend/src/modules/task-execution/infrastructure/taskExecutionRecovery.ts',
    ]),
  ],
  [
    // RFC-359 T7b：释放序列合一到 taskDriverRelease.ts，两个 provider 的 lifecycle 都不再自铸停机证明。
    'createVerifiedStopProof',
    new Set(['packages/backend/src/modules/task-execution/infrastructure/taskDriverRelease.ts']),
  ],
  [
    'createVerifiedOutcomeUnknownClosure',
    new Set([
      'packages/backend/src/modules/task-execution/infrastructure/taskDriverRelease.ts',
      'packages/backend/src/modules/task-execution/infrastructure/taskExecutionRecovery.ts',
    ]),
  ],
])

/**
 * Exact provider-bridge debt. These are infrastructure/composition adapters
 * that bind another context's concrete in-transaction implementation while
 * the corresponding public participant is being completed. Business and
 * transport layers are not represented here; any new deep cross-context edge
 * still fails both this exact inventory and the RFC-349 provider guard.
 */
// RFC-557: every bridge is retired — the set is empty (the target state); any new deep edge fails as before.
const CROSS_CONTEXT_PROVIDER_BRIDGE_DEBT = new Set<string>([
  // RFC-399 A8 retired the four task-execution -> collaboration bridges (human-gate open participant,
  // operation journal, clarify continuation convergence, operation persistence): task-execution now owns
  // the ports and bootstrap injects the collaboration implementations.
  // RFC-359 AC-1（第 12 刀）：运行时参与者合一之后，协作投影由**装配方**交进来——
  // 参与者自己不再 compose 别的 context。这条债因此从 infrastructure 挪到组合根，
  // 与 PostgreSQL 那一支同形（那边一直是 bootstrap 交）。
  // RFC-423：触发器参与者整体迁入 infrastructure（`taskExecutionTrigger.ts`），这条债随文件改指。
  // RFC-556: the trigger participant's port type comes from Task Execution's designated integration adapter (required-ports).
  // RFC-470：`agentLaunchResourceOperations.ts` 迁入 resource-catalog（实现 task-execution 的端口、装配根注入），这三条桥销账。
  // RFC-359 AC-1（plan §5hn 批次二 ①）：工作组启动的资源面收成两个 provider 唯一的一份，
  // 形状与紧邻的 `agentLaunchResourceOperations.ts` 三条**逐字对称**（同一处置、同一层）。
  // 净账是减：此前 SQLite 那半在 `startWorkgroupTask`（470 行）里读库、PG 那半在守护进程根里
  // 注入一份走资源目录的实现，三个组合根各自拼一遍；现在只剩这一个文件碰 legacy 资源读法。
  // 换掉 PG 那份是**功能修复**而不是整理：它把 actor 投影成 direct authority 再查目录，
  // 认不出定时 / webhook 的委派 actor，PostgreSQL 上定时启动代理 / 工作组任务当场 500。
  // RFC-557: the workgroup launch resources moved into resource-catalog (like the agent twin, RFC-470) — both bridges retired.
  // RFC-489: the run-family roots, the local invocation and the native compatibility run's protocol no longer import
  // runtime-management, resource-catalog or source-control internals — bootstrap binds the providers and
  // runtime-management assembles its own runtime management (21 bridges retired). RFC-491: the native compatibility run
  // (contract tests only) moved to tests/helpers, retiring its source-control git observation bridge.
  // RFC-357：两个 provider 的目录源适配收成一份，这条债随之只剩一条（两个装配文件不再
  // 各自 import task-catalog 的 required-ports）。
  // RFC-526: the lifecycle persistence's workspace presence is a required selection — its source-control bridge retired.
  // RFC-556: both catalog source files take the source port from Task Execution's designated task-catalog adapter.
])

function crossContextProviderBridges(units: readonly GuardUnit[]): string[] {
  const observed: string[] = []
  for (const unit of units) {
    if (!unit.path.startsWith('packages/backend/src/modules/task-execution/')) continue
    for (const match of unit.text.matchAll(
      /from\s+['"]@\/modules\/([^/]+)\/(domain|application|engine|infrastructure|composition)\/([^'"]+)['"]/g,
    )) {
      const context = match[1]!
      const layer = match[2]!
      const rest = match[3]!
      if (context === 'task-execution') continue
      const requiredPortAdapter =
        unit.path.includes('/application/adapters/') &&
        layer === 'composition' &&
        rest === 'required-ports'
      if (!requiredPortAdapter) observed.push(`${context}/${layer}/${rest}: ${unit.path}`)
    }
  }
  return [...new Set(observed)].sort()
}

function callableName(node: ts.Node): string | null {
  let cursor: ts.Node | undefined = node
  while (cursor !== undefined) {
    // RFC-395 II-a: participant mutations moved into named object methods.
    if (
      (ts.isFunctionDeclaration(cursor) || ts.isMethodDeclaration(cursor)) &&
      cursor.name !== undefined &&
      (ts.isIdentifier(cursor.name) || ts.isStringLiteral(cursor.name))
    )
      return cursor.name.text
    if (
      (ts.isArrowFunction(cursor) || ts.isFunctionExpression(cursor)) &&
      ts.isVariableDeclaration(cursor.parent) &&
      ts.isIdentifier(cursor.parent.name)
    ) {
      return cursor.parent.name.text
    }
    cursor = cursor.parent
  }
  return null
}

function isInsideCanonicalMutationSymbol(node: ts.Node, path: string): boolean {
  const allowed = CANONICAL_MUTATION_SYMBOLS.get(path)
  if (allowed === undefined) return false
  let cursor: ts.Node | undefined = node
  while (cursor !== undefined) {
    if (
      (ts.isFunctionDeclaration(cursor) || ts.isMethodDeclaration(cursor)) &&
      cursor.name !== undefined &&
      (ts.isIdentifier(cursor.name) || ts.isStringLiteral(cursor.name)) &&
      allowed.has(cursor.name.text)
    ) {
      return true
    }
    if (
      (ts.isArrowFunction(cursor) || ts.isFunctionExpression(cursor)) &&
      ts.isVariableDeclaration(cursor.parent) &&
      ts.isIdentifier(cursor.parent.name) &&
      allowed.has(cursor.parent.name.text)
    ) {
      return true
    }
    cursor = cursor.parent
  }
  return false
}

function callName(node: ts.CallExpression): string | null {
  return ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : null
}

function namedCallable(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node) && node.name !== undefined) return node.name.text
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  ) {
    return node.parent.name.text
  }
  return null
}

function taskEffectBoundaryViolations(unit: GuardUnit): string[] {
  const contracts = TASK_EFFECT_BOUNDARIES.get(unit.path)
  if (contracts === undefined) return []

  const violations: string[] = []
  const callableNodes = new Map<string, ts.Node>()
  const discover = (node: ts.Node): void => {
    const name = namedCallable(node)
    if (name !== null && contracts.some((contract) => contract.callable === name)) {
      callableNodes.set(name, node)
      return
    }
    ts.forEachChild(node, discover)
  }
  discover(unit.source)

  for (const contract of contracts) {
    const callable = callableNodes.get(contract.callable)
    if (callable === undefined) {
      violations.push(`missing task effect boundary callable: ${unit.path}#${contract.callable}`)
      continue
    }
    const observedActs = new Set<string>()
    const observedRegistrations = new Set<string>()
    const inspect = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = callName(node)
        if (name !== null && contract.actCallees.has(name)) observedActs.add(name)
        if (name !== null && contract.observerCallees.has(name)) observedRegistrations.add(name)
      }
      ts.forEachChild(node, inspect)
    }
    inspect(callable)
    for (const act of contract.actCallees) {
      if (!observedActs.has(act)) {
        violations.push(
          `missing task effect act boundary ${act}: ${unit.path}#${contract.callable}`,
        )
      }
    }
    if (observedActs.size > 0 && observedRegistrations.size === 0) {
      violations.push(`unregistered task effect boundary: ${unit.path}#${contract.callable}`)
    }
  }
  return violations
}

function containsIdentifier(node: ts.Node, name: string): boolean {
  let found = false
  const visit = (candidate: ts.Node): void => {
    if (ts.isIdentifier(candidate) && candidate.text === name) found = true
    if (!found) ts.forEachChild(candidate, visit)
  }
  visit(node)
  return found
}

function deferredMutationCallbackHasOwnedConsumer(node: ts.Node): boolean {
  let callback: ts.ArrowFunction | ts.FunctionExpression | undefined
  let cursor: ts.Node | undefined = node
  while (cursor !== undefined) {
    if (ts.isArrowFunction(cursor) || ts.isFunctionExpression(cursor)) {
      callback = cursor
      break
    }
    cursor = cursor.parent
  }
  if (
    callback === undefined ||
    !ts.isVariableDeclaration(callback.parent) ||
    !ts.isIdentifier(callback.parent.name)
  ) {
    return false
  }
  const callbackName = callback.parent.name.text
  let scope: ts.Node = callback.parent
  while (
    scope.parent !== undefined &&
    !ts.isFunctionLike(scope.parent) &&
    !ts.isSourceFile(scope.parent)
  ) {
    scope = scope.parent
  }
  scope = scope.parent ?? scope
  let ownedConsumer = false
  const visit = (candidate: ts.Node): void => {
    if (
      ts.isCallExpression(candidate) &&
      OWNED_MUTATION_GATEWAYS.has(callName(candidate) ?? '') &&
      candidate.arguments.some((argument) => containsIdentifier(argument, callbackName))
    ) {
      ownedConsumer = true
      return
    }
    if (!ownedConsumer) ts.forEachChild(candidate, visit)
  }
  visit(scope)
  return ownedConsumer
}

/** Table rows that name a file which is gone, or a function the file no longer has: an allowance for nobody. */
function idleAllowances(
  units: readonly GuardUnit[],
  tables: ReadonlyArray<ReadonlyMap<string, ReadonlySet<string>>>,
): string[] {
  const text = new Map(units.map((unit) => [unit.path, unit.text]))
  return tables.flatMap((table) =>
    [...table].flatMap(([path, names]) => {
      const body = text.get(path)
      if (body === undefined) return [`${path} is gone`]
      return [...names]
        .filter((name) => !new RegExp(`\\b${name}\\b`).test(body))
        .map((name) => `${path} has no ${name}`)
    }),
  )
}
/** The path patterns `classifyTaskExecutionAuthority` asks a write's `file#callable`, each alternative that names nothing. */
function idleClassifications(ledger: string, places: readonly string[]): string[] {
  const source = ts.createSourceFile('ledger.ts', ledger, ts.ScriptTarget.Latest, true)
  const patterns: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isRegularExpressionLiteral(node.expression.expression) &&
      node.arguments[0]?.getText(source) === 'value'
    )
      patterns.push(node.expression.expression.text.slice(1, -1))
    ts.forEachChild(node, visit)
  }
  for (const statement of source.statements)
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === 'classifyTaskExecutionAuthority'
    )
      visit(statement)
  return patterns.flatMap((pattern) => idleAlternatives(pattern, places))
}
const factoryPlaces = [...FACTORY_ALLOWLIST].flatMap(([factory, paths]) =>
  [...paths].map((path) => new Map([[path, new Set([`${factory}`])]])),
)

function rfc328GuardViolations(units: readonly GuardUnit[]): string[] {
  const violations: string[] = []
  for (const unit of units) {
    const path = unit.path
    const text = unit.text
    violations.push(...taskEffectBoundaryViolations(unit))
    // RFC-492: the retired driver-lease fixture lives in `tests/helpers/`; no production spelling may reach it (the old
    // `@/services/driverLease` alias and any relative path ending in `/driverLease` alike).
    if (/from\s+['"][^'"]*\/driverLease['"]/.test(text)) {
      violations.push(`legacy driverLease production consumer: ${path}`)
    }
    if (
      path.includes('inMemoryTaskDriverSupervisor') ||
      path.includes('ports/taskDriverSupervisor') ||
      /InMemoryTaskDriverSupervisor|taskDriverSupervisor/.test(text)
    ) {
      violations.push(`legacy taskId runtime authority: ${path}`)
    }
    if (/\b(?:requestStop|tryAttach)\s*\(\s*taskId\s*[?:]?\s*:/.test(text)) {
      violations.push(`taskId-only stop/attach signature: ${path}`)
    }
    if (/\babortAll\s*\(\s*(?:cause|reason)\s*\?\s*:/.test(text)) {
      violations.push(`optional shutdown reason: ${path}`)
    }

    if (path !== 'packages/backend/src/modules/task-execution/domain/ownership.ts') {
      for (const [factory, allowed] of FACTORY_ALLOWLIST) {
        if (new RegExp(`\\b${factory}\\s*\\(`).test(text) && !allowed.has(path)) {
          violations.push(`raw capability factory ${factory}: ${path}`)
        }
      }
    }

    if (path.startsWith('packages/backend/src/modules/task-execution/')) {
      for (const match of text.matchAll(
        /from\s+['"]@\/modules\/([^/]+)\/(domain|application|engine|infrastructure|composition)\/([^'"]+)['"]/g,
      )) {
        const context = match[1]!
        const layer = match[2]!
        const rest = match[3]!
        if (context === 'task-execution') continue
        const requiredPortAdapter =
          path.includes('/application/adapters/') &&
          layer === 'composition' &&
          rest === 'required-ports'
        const bridge = `${context}/${layer}/${rest}: ${path}`
        if (!requiredPortAdapter && !CROSS_CONTEXT_PROVIDER_BRIDGE_DEBT.has(bridge)) {
          violations.push(`cross-context internal import ${bridge}`)
        }
      }
    }

    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['insert', 'update', 'delete'].includes(node.expression.name.text) &&
        node.arguments[0] !== undefined &&
        ts.isIdentifier(node.arguments[0]) &&
        WORKER_MUTATION_TABLES.has(node.arguments[0].text)
      ) {
        const symbol = callableName(node)
        const isWorkerMutation =
          WORKER_MUTATION_FILES.has(path) ||
          (symbol !== null && WORKER_MUTATION_CALLABLES.get(path)?.has(symbol) === true)
        if (!isWorkerMutation) {
          ts.forEachChild(node, visit)
          return
        }
        let cursor: ts.Node | undefined = node
        let owned = false
        while (cursor !== undefined) {
          if (ts.isCallExpression(cursor)) {
            const name = callName(cursor)
            if (name !== null && OWNED_MUTATION_GATEWAYS.has(name)) {
              owned = true
              break
            }
          }
          cursor = cursor.parent
        }
        owned ||=
          (symbol !== null && CANONICAL_MUTATION_SYMBOLS.get(path)?.has(symbol) === true) ||
          isInsideCanonicalMutationSymbol(node, path) ||
          deferredMutationCallbackHasOwnedConsumer(node)
        if (!owned) {
          const line = unit.source.getLineAndCharacterOfPosition(node.getStart()).line + 1
          violations.push(`raw worker mutation ${node.arguments[0].text}: ${path}:${line}`)
        }
      }
      if (
        ts.isPropertyAssignment(node) &&
        ((ts.isIdentifier(node.name) && node.name.text === 'stableActionOrdinal') ||
          (ts.isStringLiteral(node.name) && node.name.text === 'stableActionOrdinal'))
      ) {
        const initializer = node.initializer.getText(unit.source)
        if (/\b(?:nodeRunId|isoKeyRunId|retryIndex)\b|\b(?:run|nodeRun)\.id\b/.test(initializer)) {
          const line = unit.source.getLineAndCharacterOfPosition(node.getStart()).line + 1
          violations.push(`volatile operation family ordinal: ${path}:${line}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return [...new Set(violations)].sort()
}

describe('RFC-328 architecture guards', () => {
  const corpus = backendUnits(REPO_ROOT)

  test('real production corpus is non-empty and has no legacy/raw authority bypass', () => {
    expect(corpus.length).toBeGreaterThan(800)
    expect(crossContextProviderBridges(corpus)).toEqual(
      [...CROSS_CONTEXT_PROVIDER_BRIDGE_DEBT].sort(),
    )
    expect(rfc328GuardViolations(corpus)).toEqual([])
  }, 60_000)

  const contracts = {
    authority: buildTaskExecutionAuthorityEntries(corpus),
    gateways: buildTaskExecutionControlGateways(corpus),
    effects: buildTaskOwnedEffectEntries(corpus),
  }
  const bindingUnits = [...corpus, ...packageSrcUnits(REPO_ROOT, 'shared')]
  const bindings = buildCodeHostRecoveryBindingManifest(bindingUnits)

  // RFC-735: `services/review.ts` and two adapters were gone while the tables still allowed them.
  test('every place the tables allow is there and still has the function', () => {
    const effectPlaces = [...TASK_EFFECT_BOUNDARIES].map(
      ([path, contracts]) => new Map([[path, new Set(contracts.map((c) => c.callable))]]),
    )
    const files = new Map([...WORKER_MUTATION_FILES].map((path) => [path, new Set<string>()]))
    expect(
      idleAllowances(corpus, [
        files,
        WORKER_MUTATION_CALLABLES,
        CANONICAL_MUTATION_SYMBOLS,
        ...factoryPlaces,
        ...effectPlaces,
      ]),
    ).toEqual([])

    const path = 'packages/backend/src/modules/task-execution/application/kept.ts'
    expect(
      idleAllowances(
        [sourceUnit(path, 'export function writeRows() { return 1 }')],
        [
          new Map([[path, new Set(['writeRows', 'claimRow'])]]),
          new Map([['packages/backend/src/services/review.ts', new Set<string>()]]),
        ],
      ),
    ).toEqual([`${path} has no claimRow`, 'packages/backend/src/services/review.ts is gone'])
  })

  // RFC-735: three of its branches and seventeen alternatives named files that RFC-359 and later moves had deleted; a new
  // file of such a name would have been classified without anyone deciding it.
  test('every place the classification of a write names is there', () => {
    const places = corpus.flatMap((unit) => {
      const names = new Set(
        [...unit.text.matchAll(/\b([A-Za-z_]\w+)\s*[(<=:]/g)].map(([, name]) => name!),
      )
      return [`${unit.path}#`, ...[...names].map((name) => `${unit.path}#${name}`)]
    })
    const ledger = readFileSync(
      resolve(import.meta.dir, 'architecture/rfc328TaskExecutionLedger.ts'),
      'utf8',
    )
    expect(idleClassifications(ledger, places)).toEqual([])
    // Negative control: a branch and two alternatives whose place is gone, beside one that is there.
    expect(
      idleClassifications(
        String.raw`export function classifyTaskExecutionAuthority(value: string) {
          if (/infrastructure\/legacy\//.test(value)) return 1
          return /infrastructure\/(?:(?:postgresql|sqlite)TaskStore|taskStore|oldStore)\.ts#write/.test(value)
        }`,
        ['packages/backend/src/modules/task-execution/infrastructure/taskStore.ts#writeRows'],
      ),
    ).toEqual([String.raw`infrastructure\/legacy\/`, '(?:postgresql|sqlite)TaskStore', 'oldStore'])
  }, 60_000)

  test('direct authority and effect closure retains four authorities, six controls and all binding fields', () => {
    expect(contracts.authority.entries.length).toBeGreaterThan(30)
    expect(contracts.effects.entries.length).toBeGreaterThan(8)
    expect(contracts.authority.unknown).toEqual([])
    expect(contracts.gateways.unknown).toEqual([])
    expect(contracts.effects.unknown).toEqual([])
    expect(validateTaskExecutionContracts(contracts)).toEqual([])
    expect(
      [...new Set(contracts.authority.entries.map((entry) => entry.authorityKind))].sort(),
    ).toEqual(['control-revision', 'recovery-proof', 'terminal-maintenance', 'worker-epoch'])
    expect([...new Set(contracts.gateways.entries.map((entry) => entry.subtype))].sort()).toEqual([
      'continuation-admission',
      'daemon-shutdown',
      'gate-control',
      'membership-control',
      'recovery-candidate-revoke',
      'terminal-control',
    ])
    const sourceFences = contracts.authority.entries.filter(
      (entry) =>
        entry.file ===
        'packages/backend/src/modules/task-execution/infrastructure/sourceTerminationTarget.ts',
    )
    expect(sourceFences).toHaveLength(1)
    expect(sourceFences[0]).toMatchObject({
      consumer: 'writeFence',
      dataClass: 'tasks',
      authorityKind: 'control-revision',
      controlSubtype: 'terminal-control',
      revisionPredicate: 'task-lifecycle-revision-and-provider-transaction-cas',
    })
    expect(bindings.length).toBeGreaterThan(50)
    expect(
      bindings
        .filter((entry) => entry.action === 'mr.approve')
        .every((entry) => entry.recoveryClass === 'R-ACTOR'),
    ).toBe(true)
    expect(validateCodeHostRecoveryBindingManifest(bindings, bindingUnits)).toEqual([])
  })

  test('direct closure mutations reject missing fields, controls and code-host bindings', () => {
    for (const [group, fields] of [
      [
        'authority',
        [
          'consumer',
          'dataClass',
          'authorityKind',
          'revisionPredicate',
          'requiredBrandedProof',
          'allowedTables',
        ],
      ],
      ['gateways', ['allowedTables', 'allowedTransitions']],
      [
        'effects',
        [
          'effectKind',
          'operationFamily',
          'generationPolicy',
          'journaledBy',
          'attemptPolicy',
          'resourceKeySetResolver',
          'recoveryClass',
          'responseClassifier',
          'transportRetryPolicy',
          'recoveryProbeOrActorReplay',
          'auditRetention',
        ],
      ],
    ] as const) {
      for (const field of fields) {
        const fixture = structuredClone(contracts)
        const entry = fixture[group].entries[0] as unknown as Record<string, unknown>
        delete entry[field]
        expect(
          validateTaskExecutionContracts(fixture).some((error) => error.includes(`lacks ${field}`)),
        ).toBe(true)
      }
    }
    const missingSubtype = structuredClone(contracts)
    missingSubtype.gateways.entries = missingSubtype.gateways.entries.filter(
      (entry) => entry.subtype !== 'daemon-shutdown',
    )
    expect(validateTaskExecutionContracts(missingSubtype)).toContain(
      'task-execution control subtype is empty: daemon-shutdown',
    )
    expect(
      validateTaskExecutionContracts({
        authority: { entries: [], unknown: [] },
        gateways: { entries: [], unknown: ['fixture'] },
        effects: { entries: [], unknown: [] },
      }).length,
    ).toBeGreaterThan(0)
    const missingBinding = bindings.slice(1)
    expect(validateCodeHostRecoveryBindingManifest(missingBinding, bindingUnits)).toContain(
      `missing code-host recovery binding '${bindings[0]!.id}'`,
    )
    const drifted = bindings.map((entry) =>
      entry.action === 'mr.approve' ? { ...entry, recoveryClass: 'R-READ' as const } : entry,
    )
    expect(validateCodeHostRecoveryBindingManifest(drifted, bindingUnits).length).toBeGreaterThan(0)
    expect(
      validateCodeHostRecoveryBindingManifest([...bindings, bindings[0]!], bindingUnits),
    ).toContain('duplicate code-host recovery binding id')
  })

  test('RFC-395 II-a: object method names keep the exact mutation allowlist effective', () => {
    const path =
      'packages/backend/src/modules/task-execution/infrastructure/taskPreparationParticipant.ts'
    for (const [method, expected] of [
      ['writeWorkspace', true],
      ["'writeWorkspace'", true],
      ['otherWrite', false],
    ] as const) {
      const source = ts.createSourceFile(
        path,
        `const participant = { async ${method}() { tx.update(tasks) } }`,
        ts.ScriptTarget.Latest,
        true,
      )
      let checked = 0
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          expect(callableName(node)).toBe(method.replaceAll("'", ''))
          expect(isInsideCanonicalMutationSymbol(node, path)).toBe(expected)
          checked += 1
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
      expect(checked).toBe(1)
    }
  })

  test('RFC-402/403 moved kernel and leaf boundaries still reject a removed observer or act', () => {
    const units = backendUnits(REPO_ROOT)
    for (const file of [
      'kernel/isolation',
      'kernel/merge',
      'kernel/isolationCleanup',
      'node/script/runOneScriptAttempt',
      'node/code-host-call/runCodeHostCallNode',
    ]) {
      const path = `packages/backend/src/modules/task-execution/engine/${file}.ts`
      const unit = units.find((candidate) => candidate.path === path)
      expect(unit, path).toBeDefined()
      if (unit === undefined) throw new Error(`missing kernel corpus: ${path}`)
      expect(taskEffectBoundaryViolations(unit)).toEqual([])
      const mutate = (text: string): GuardUnit => ({
        path,
        text,
        source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true),
      })
      expect(
        taskEffectBoundaryViolations(
          mutate(
            unit.text.replaceAll(
              file.startsWith('node/code-host-call/')
                ? 'createCodeHostEffectAttemptObserver'
                : file.startsWith('node/')
                  ? 'createProcessEffectAttemptObserver'
                  : 'createLocalEffectAttemptObserver',
              'missingObserver',
            ),
          ),
        ).some((message) => message.startsWith('unregistered task effect boundary:')),
      ).toBe(true)
      for (const contract of TASK_EFFECT_BOUNDARIES.get(path) ?? []) {
        for (const act of contract.actCallees) {
          expect(
            taskEffectBoundaryViolations(
              mutate(unit.text.replaceAll(`${act}(`, 'missingAct(')),
            ).some((message) => message.startsWith(`missing task effect act boundary ${act}:`)),
          ).toBe(true)
        }
      }
    }
  })

  test('RFC-475 the split commit attempt still rejects a removed observer or act', () => {
    const path = 'packages/backend/src/modules/task-execution/infrastructure/commitPushAttempt.ts'
    const unit = corpus.find((candidate) => candidate.path === path)
    expect(unit, path).toBeDefined()
    if (unit === undefined) throw new Error(`missing commit attempt corpus: ${path}`)
    expect(taskEffectBoundaryViolations(unit)).toEqual([])
    const mutate = (text: string): GuardUnit => ({
      path,
      text,
      source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true),
    })
    expect(
      taskEffectBoundaryViolations(
        mutate(unit.text.replaceAll('createLocalEffectAttemptObserver', 'missingObserver')),
      ).some((message) => message.startsWith('unregistered task effect boundary:')),
    ).toBe(true)
    expect(
      taskEffectBoundaryViolations(mutate(unit.text.replaceAll('publish(', 'missingAct('))).some(
        (message) => message.startsWith('missing task effect act boundary publish:'),
      ),
    ).toBe(true)
  })

  test('negative fixtures prove every RFC-328 source guard can bite', () => {
    const fixture = (path: string, sourceText: string): GuardUnit[] => [
      {
        path,
        text: sourceText,
        source: ts.createSourceFile(path, sourceText, ts.ScriptTarget.Latest, true),
      },
    ]
    expect(
      rfc328GuardViolations(
        fixture(
          'packages/backend/src/services/newAutoDriver.ts',
          `import { withDriverLease } from '../../tests/helpers/driverLease'`,
        ),
      ),
    ).toContain(
      'legacy driverLease production consumer: packages/backend/src/services/newAutoDriver.ts',
    )
    expect(
      rfc328GuardViolations(
        fixture(
          'packages/backend/src/services/oldAutoDriver.ts',
          `import { withDriverLease } from '@/services/driverLease'`,
        ),
      ),
    ).toContain(
      'legacy driverLease production consumer: packages/backend/src/services/oldAutoDriver.ts',
    )
    expect(
      rfc328GuardViolations(
        fixture(
          'packages/backend/src/services/newRegistry.ts',
          'function requestStop(taskId: string, cause: string) {}',
        ),
      ),
    ).toContain('taskId-only stop/attach signature: packages/backend/src/services/newRegistry.ts')
    expect(
      rfc328GuardViolations(
        fixture(
          'packages/backend/src/services/newShutdown.ts',
          'function abortAll(cause?: string) {}',
        ),
      ),
    ).toContain('optional shutdown reason: packages/backend/src/services/newShutdown.ts')
    expect(
      rfc328GuardViolations(
        fixture(
          'packages/backend/src/services/rawOwner.ts',
          'const token = createOwnershipToken({})',
        ),
      ),
    ).toContain(
      'raw capability factory createOwnershipToken: packages/backend/src/services/rawOwner.ts',
    )
    expect(
      rfc328GuardViolations(
        fixture(
          'packages/backend/src/modules/task-execution/application/bad.ts',
          `import { hidden } from '@/modules/source-control/domain/hidden'`,
        ),
      ),
    ).toContain(
      'cross-context internal import source-control/domain/hidden: packages/backend/src/modules/task-execution/application/bad.ts',
    )
    expect(
      rfc328GuardViolations(
        fixture(
          // RFC-491: a remaining worker mutation file (the native compatibility run left production).
          'packages/backend/src/modules/task-execution/infrastructure/local/scriptRun.ts',
          'function staleWriter(db: any) { db.update(nodeRuns).set({ status: "done" }).run() }',
        ),
      ).some((violation) => violation.startsWith('raw worker mutation nodeRuns:')),
    ).toBe(true)
    expect(
      rfc328GuardViolations(
        fixture(
          'packages/backend/src/services/newProcess.ts',
          'createLocalEffectAttemptObserver({ stableActionOrdinal: `merge:${nodeRunId}` })',
        ),
      ).some((violation) => violation.startsWith('volatile operation family ordinal:')),
    ).toBe(true)
    expect(
      rfc328GuardViolations(
        fixture(
          'packages/backend/src/modules/task-execution/infrastructure/local/agentInvocation.ts',
          'const binding = { async execute() { await native.effect.submit({}) } }',
        ),
      ),
    ).toContain(
      'unregistered task effect boundary: packages/backend/src/modules/task-execution/infrastructure/local/agentInvocation.ts#execute',
    )
    const preparationActs = ['prepareDurableRepositoryWorkspace', 'prepareLegacyDeferredWorkspace']
    const preparationPath =
      'packages/backend/src/modules/task-execution/infrastructure/deferredRepositoryPreparation.ts'
    expect(
      taskEffectBoundaryViolations(
        fixture(
          preparationPath,
          `async function runDeferredRepoPreparation() {
            ${preparationActs.map((act) => `await ${act}();`).join('\n')}
          }`,
        )[0]!,
      ),
    ).toContain(`unregistered task effect boundary: ${preparationPath}#runDeferredRepoPreparation`)
    for (const missing of preparationActs) {
      expect(
        taskEffectBoundaryViolations(
          fixture(
            preparationPath,
            `async function runDeferredRepoPreparation() {
              createLocalEffectAttemptObserver({});
              ${preparationActs
                .filter((act) => act !== missing)
                .map((act) => `await ${act}();`)
                .join('\n')}
            }`,
          )[0]!,
        ),
      ).toContain(
        `missing task effect act boundary ${missing}: ${preparationPath}#runDeferredRepoPreparation`,
      )
    }
  })
})
