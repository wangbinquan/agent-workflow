// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-376 T6: on-demand inventory. Source comes only from immutable Git objects.
// Inventory builders are copied from RFC-294, without projection/provenance governance.
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import ts from 'typescript'
import { exportReaders } from './exportReaders'
import { tableMember } from './insertLineage'
import { testReach } from './testReach'
import {
  importEdges,
  BOOTSTRAP_FILES,
  moduleLocation,
  layerOf,
  portable,
  sourceUnit,
  type EdgeKind,
  type EdgeSyntax,
  type SourceUnit,
} from './census'
import {
  TARGET_CONTEXT_EDGES,
  TARGET_PUBLIC_CONTEXTS,
  OFFERED_CONTEXT_PAIRS,
  type TargetContext,
  type ContextEdgeRole,
  type TargetOwner as RegisteredTargetOwner,
} from './rfc294Target'
import {
  buildTaskExecutionAuthorityEntries,
  buildTaskExecutionControlGateways,
  buildTaskOwnedEffectEntries,
  buildCodeHostRecoveryBindingManifest,
  dataLiteral,
  declarationInitializer,
} from './rfc328TaskExecutionLedger'
import {
  BACKEND_PREFIX,
  compositionControlFlowSets,
  createGateCorpus,
  gateViolationSets,
  publicSurfaceViolations,
  stronglyConnected,
  siteRecorder,
  walk,
  enclosingSymbol,
  calleeName,
  literal,
  unique,
  persistencePairs,
  INBOUND_PERSISTENCE_SOURCE,
  TRANSPORT_PERSISTENCE_SOURCE,
  resolveImport,
  BINARY_ENTRIES,
  PROCESS_LOADED_ASSETS,
  type GateCorpus,
} from './rfc294Gates'
type TargetOwner = RegisteredTargetOwner | 'unregistered'
const EXACT_PUBLIC = new Set([
  'commands',
  'events',
  'operations',
  'participants',
  'queries',
  'types',
])
const GOVERNED_EXTERNAL_SPECIFIERS = new Set(['drizzle-orm'])
export const PUBLIC_SURFACE_OPAQUE_TYPE_ALLOWLIST = [
  'AbortSignal',
  // RFC-395 I-b：public 事务端口只引用窄查询面，不展开原生方言实现。
  'PersistenceDb',
  'Blob',
  'Exclude',
  'Extract',
  'Omit',
  'Pick',
  'ReadableStream',
  'ReadonlyMap',
  'Record',
  'RegExp',
  'Uint8Array',
  'extends:Error',
  'z.infer',
] as const

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, stable(child)]),
    )
  }
  return value
}

export function stableJson(value: unknown): string {
  return `${JSON.stringify(stable(value), null, 2)}\n`
}

function digestText(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text]
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : bindingNames(element.name),
  )
}

function declarationName(node: ts.Node): string | null {
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node)) &&
    node.name !== undefined
  ) {
    return node.name.text
  }
  if (
    (ts.isMethodDeclaration(node) ||
      ts.isMethodSignature(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isPropertySignature(node)) &&
    node.name !== undefined
  ) {
    return node.name.getText()
  }
  return null
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node)
    ? (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
        false)
    : false
}

interface NamedNode {
  readonly name: string
  readonly node: ts.Node
  readonly exported: boolean
}

const topLevelNamedNodesCache = new WeakMap<SourceUnit, readonly NamedNode[]>()

function topLevelNamedNodes(unit: SourceUnit): readonly NamedNode[] {
  const cached = topLevelNamedNodesCache.get(unit)
  if (cached !== undefined) return cached
  const out: NamedNode[] = []
  for (const statement of unit.source.statements) {
    const name = declarationName(statement)
    if (name !== null) {
      out.push({ name, node: statement, exported: hasExportModifier(statement) })
      continue
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        for (const binding of bindingNames(declaration.name)) {
          out.push({ name: binding, node: declaration, exported: hasExportModifier(statement) })
        }
      }
    }
  }
  out.sort((left, right) => left.name.localeCompare(right.name))
  topLevelNamedNodesCache.set(unit, out)
  return out
}

function physicalLayer(unit: SourceUnit): string {
  const place = layerOf(unit)
  if (place !== null) return place.layer.replace(/\.ts$/, '')
  if (unit.path.startsWith('packages/frontend/src/')) {
    return unit.path.slice('packages/frontend/src/'.length).split('/')[0] ?? 'frontend'
  }
  if (unit.path.startsWith('packages/shared/src/')) return 'contracts'
  const relative = unit.path.slice(BACKEND_PREFIX.length)
  return relative.split('/')[0] ?? 'legacy'
}

// Historical owner attribution; new files are reported as unregistered.
const LEGACY_BACKEND_FILE_OWNERS: Readonly<Record<string, TargetOwner>> = {
  'packages/backend/src/bootstrap/daemonLifecycleProgram.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/taskExecution.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/scheduledTasks.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/resourceCatalog.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/repositoryCredentials.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/providerCore.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/observation.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/memory.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/intent.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/integration.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/fusion.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/digitalEmployee.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/developmentAutomation.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonModules/adapters.ts': 'bootstrap',
  'packages/backend/src/bootstrap/crewstation.ts': 'bootstrap',
  'packages/backend/src/bootstrap/crewstationMaintenance.ts': 'bootstrap',
  'packages/backend/src/bootstrap/executionInitialization.ts': 'bootstrap',
  // RFC-370 §9.2 V9: the maintenance Worker's process entry; bootstrap hands its
  // effect-module loader to the runtime (RFC-541) so the platform layer imports no
  // bootstrap or module code.
  'packages/backend/src/bootstrap/maintenanceWorkerEntry.ts': 'bootstrap',
  'packages/backend/src/bootstrap/maintenanceWorker.ts': 'bootstrap',
  'packages/backend/src/bootstrap/maintenanceWorkerGraph.ts': 'bootstrap',
  'packages/backend/src/bootstrap/maintenanceWorkerEntries.ts': 'bootstrap',
  'packages/backend/src/bootstrap/workspaceTaskImage.ts': 'bootstrap',
  'packages/backend/src/auth/application/authPersistence.ts': 'identity-access',
  'packages/backend/src/auth/application/authRuntime.ts': 'identity-access',
  'packages/backend/src/auth/application/patPolicy.ts': 'identity-access',
  'packages/backend/src/auth/application/tokenCallAudit.ts': 'identity-access',
  'packages/backend/src/auth/application/tokenSnapshotRedaction.ts': 'identity-access',
  'packages/backend/src/auth/composition.ts': 'identity-access',
  'packages/backend/src/auth/infrastructure/authPersistence.ts': 'identity-access',
  'packages/backend/src/auth/infrastructure/compatibleAuthRuntime.ts': 'identity-access',
  'packages/backend/src/auth/infrastructure/tokenCallAudit.ts': 'identity-access',
  'packages/backend/src/auth/oidc/discovery.ts': 'identity-access',
  'packages/backend/src/auth/oidc/endpoints.ts': 'identity-access',
  'packages/backend/src/auth/oidc/flow.ts': 'identity-access',
  'packages/backend/src/auth/oidc/identity.ts': 'identity-access',
  'packages/backend/src/auth/oidc/providers.ts': 'identity-access',
  'packages/backend/src/auth/oidc/provisioning.ts': 'identity-access',
  'packages/backend/src/auth/oidc/tokens.ts': 'identity-access',
  'packages/backend/src/auth/passwords.ts': 'identity-access',
  'packages/backend/src/cli/auth.ts': 'identity-access',
  'packages/backend/src/cli/backup.ts': 'system-operations',
  'packages/backend/src/cli/config-cli.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonProviderBootstrap.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonProviderMigrationAdmission.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonProviderRuntimeHandles.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonProviderRuntimeRouter.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonProviderRuntimeSession.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonProviderSession.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonRealtimePolicy.ts': 'bootstrap',
  'packages/backend/src/cli/database.ts': 'bootstrap',
  'packages/backend/src/cli/dbCompact.ts': 'bootstrap',
  'packages/backend/src/bootstrap/deployment.ts': 'bootstrap',
  'packages/backend/src/bootstrap/developmentReload.ts': 'bootstrap',
  'packages/backend/src/bootstrap/executionActivation.ts': 'bootstrap',
  'packages/backend/src/bootstrap/migrate.ts': 'bootstrap',
  'packages/backend/src/cli/migrationReport.ts': 'bootstrap',
  'packages/backend/src/cli/package.ts': 'resource-catalog',
  'packages/backend/src/bootstrap/daemonApplication.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonHttpComposition.ts': 'bootstrap',
  'packages/backend/src/bootstrap/developmentPurposeRoot.ts': 'bootstrap',
  'packages/backend/src/bootstrap/httpApplication.ts': 'bootstrap',
  'packages/backend/src/bootstrap/httpRoutes.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonSession.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonSessionInput.ts': 'bootstrap',
  'packages/backend/src/bootstrap/daemonSessionAdapters.ts': 'bootstrap',
  'packages/backend/src/cli/restore.ts': 'system-operations',
  'packages/backend/src/bootstrap/daemonStart.ts': 'bootstrap',
  'packages/backend/src/bootstrap/deploymentProfile.ts': 'bootstrap',
  'packages/backend/src/bootstrap/deploymentSelections.ts': 'bootstrap',
  'packages/backend/src/bootstrap/standalone.ts': 'bootstrap',
  'packages/backend/src/cli/status.ts': 'bootstrap',
  'packages/backend/src/cli/stop.ts': 'bootstrap',
  'packages/backend/src/cli/user.ts': 'identity-access',
  'packages/backend/src/cli/userBootstrap.ts': 'identity-access',
  'packages/backend/src/config/index.ts': 'platform',

  'packages/backend/src/main.ts': 'bootstrap',
  'packages/backend/src/routes/accountRepositoryTransportCredentials.ts': 'source-control',
  'packages/backend/src/routes/auth.ts': 'identity-access',
  'packages/backend/src/routes/oidc-auth.ts': 'identity-access',
  'packages/backend/src/routes/oidc.ts': 'identity-access',
  'packages/backend/src/routes/oidcResponse.ts': 'identity-access',
  'packages/backend/src/routes/operationAuthority.ts': 'identity-access',
  'packages/backend/src/routes/operationRoute.ts': 'platform',
  'packages/backend/src/routes/registry.ts': 'platform',
  'packages/backend/src/routes/resourceAcl.ts': 'resource-catalog',
  'packages/backend/src/routes/users.ts': 'identity-access',
  'packages/backend/src/services/accountAuthPolicy.ts': 'identity-access',
  'packages/backend/src/services/capabilityTemplates.ts': 'development-automation',
  'packages/backend/src/services/clarify/queue.ts': 'collaboration',
  'packages/backend/src/services/clarify/seal.ts': 'collaboration',
  'packages/backend/src/services/clarifyAutoDispatch.ts': 'collaboration',
  'packages/backend/src/services/clarifyDecisionComposition.ts': 'collaboration',
  'packages/backend/src/services/clarifyQueue.ts': 'collaboration',
  'packages/backend/src/services/clarifySeal.ts': 'collaboration',
  'packages/backend/src/services/codeCapabilityParams.ts': 'development-automation',
  'packages/backend/src/services/codeReviewAgentCaller.ts': 'development-automation',
  'packages/backend/src/services/demoSeed.ts': 'bootstrap',
  'packages/backend/src/services/digitalEmployeeAgentTemplates.ts': 'digital-employee',
  'packages/backend/src/services/driverLease.ts': 'runtime-management',
  'packages/backend/src/services/execution/agentInjection.ts': 'runtime-management',
  'packages/backend/src/services/execution/agentProcess.ts': 'platform',
  'packages/backend/src/services/execution/taskExecutionResourceDependencies.ts': 'task-execution',
  'packages/backend/src/services/execution/workspaceBoundary.ts': 'task-execution',
  'packages/backend/src/services/freshness.ts': 'task-execution',
  'packages/backend/src/services/humanGateContinuationRecovery.ts': 'collaboration',
  'packages/backend/src/services/maintenanceDisk.ts': 'platform',
  'packages/backend/src/services/maintenanceRetention.ts': 'platform',
  'packages/backend/src/services/maintenanceState.ts': 'platform',
  'packages/backend/src/services/nodeRunPrompt.ts': 'task-execution',
  'packages/backend/src/services/ownerIdentity.ts': 'identity-access',
  'packages/backend/src/services/portArtifacts.ts': 'task-execution',
  'packages/backend/src/services/questionDispatchComposition.ts': 'collaboration',
  'packages/backend/src/services/repoCredentials.ts': 'source-control',
  'packages/backend/src/services/review.ts': 'collaboration',
  'packages/backend/src/services/reviewDecisionComposition.ts': 'collaboration',
  'packages/backend/src/services/rfc295DowngradeAudit.ts': 'bootstrap',
  'packages/backend/src/services/runtime/claudeCode/boundary.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/config.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/driver.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/events.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/inject.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/models.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/permissionMap.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/probe.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/sessionCapture.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/spawn.ts': 'runtime-management',
  'packages/backend/src/services/runtime/claudeCode/usage.ts': 'runtime-management',
  'packages/backend/src/services/runtime/head.ts': 'runtime-management',
  'packages/backend/src/services/runtime/index.ts': 'runtime-management',
  'packages/backend/src/services/runtime/injectionIdentity.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/boundary.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/driver.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/events.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/inlineConfig.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/inventory.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/models.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/plugin/index.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/plugin/transcoder.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/pluginSpec.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/sessionCapture.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/sessionWalk.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/spawn.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/subagentLiveCapture.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/util.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/usage.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/nativeUsage.ts': 'runtime-management',
  'packages/backend/src/services/runtime/opencode/versionRegistry.ts': 'runtime-management',
  'packages/backend/src/services/runtime/selfCheck.ts': 'runtime-management',
  'packages/backend/src/services/runtime/spawnCtx.ts': 'runtime-management',
  'packages/backend/src/services/runtime/stageSkills.ts': 'runtime-management',
  'packages/backend/src/services/runtime/types.ts': 'runtime-management',
  'packages/backend/src/services/runtimeSmoke.ts': 'runtime-management',
  'packages/backend/src/services/systemAgentRun.ts': 'task-execution',
  'packages/backend/src/services/taskArchive.ts': 'task-execution',
  'packages/backend/src/services/terminalSweep.ts': 'task-execution',
  'packages/backend/src/services/workgroup/state.ts': 'resource-catalog',
  'packages/backend/src/platform/contracts/semaphore.ts': 'platform',
}

/** 登记表的键，供守卫核对「表里每一行都指向真实存在的文件」（没有幽灵条目）。 */
export const LEGACY_BACKEND_FILE_OWNER_PATHS: readonly string[] = Object.keys(
  LEGACY_BACKEND_FILE_OWNERS,
)

// RFC-716: `legacyPlatformRecoveryAdapter.ts` deleted (the backup use case replaced its backup half; RFC-715 its restore
// half) — the W9-E compatibility entry is closed.
const RFC346_W9_E_COMPATIBILITY_FILES = new Set([
  'packages/backend/src/services/rfc295DowngradeAudit.ts',
])

export function targetContextFor(path: string): TargetOwner {
  const location = moduleLocation(path)
  if (location !== null) {
    if ((TARGET_PUBLIC_CONTEXTS as readonly string[]).includes(location.context)) {
      return location.context as TargetContext
    }
  }
  if (path.startsWith('packages/frontend/src/')) return 'frontend'
  if (path.startsWith('packages/shared/src/')) return 'shared-contracts'
  if (path.startsWith('packages/backend/src/platform/')) return 'platform'
  // Historical source refs: `src/db/` moved into platform/persistence with RFC-733.
  if (path.startsWith('packages/backend/src/db/')) return 'platform'
  const registered = LEGACY_BACKEND_FILE_OWNERS[path]
  if (registered !== undefined) return registered
  return 'unregistered'
}

// RFC-294 账本治理（2026-09-22，用户裁决其二）——**已关闭的波不再承接新债**。
//
// 2026-09-02 的 R4 把「legacy 文件消费模块 public 面」的边改成按**消费者**记账（「修法落在谁
// 的代码里就归谁的波」）。这条规则本身是对的，但它是在 W4-C / E0 / E2 / E3 / E4a / E4b / E7
// 各自宣告 Done **之后**生效的，于是这些已关闭的桶里又被灌进 794 条：`auth/actor.ts` 上的 117
// 条（W4-E0）、`routes/agents.ts` 一类消费者的边（W4-C）……它们记的都是「某个 legacy 文件还
// 没搬进它自己的 context」，而搬迁那件事在对应的波里既没做、也没被它的退出门要求做。
//
// 结果是 `removeAfterWave` 在这些桶上说了假话：波是 Done 的，桶却不空，而且还在长。本次按用户
// 裁决改为**重定到未完成的波**：`plan.md §13 W9-D「Facade/legacy contract」`的退出门逐字就是
// 「cross-context internal import=0」「删除到期旧路径和临时 export」——这批债的终局正是那里。
// 重定只改「谁来销」，不改「债是什么」：每条 exact id、它的 from/to/rule 都原样保留。
//
// 注意这是**全账本一致**的重定，不只是 cross-context 异常表：facade 账本与 owner 账本用的是同一
// 个函数，让其中一份继续写 Done 的波，就会在下一次对账时重新制造同样的假话。
const CLOSED_WAVES: ReadonlySet<string> = new Set([
  'W4-C',
  'W4-E0',
  'W4-E2',
  'W4-E3',
  'W4-E4a',
  'W4-E4b',
  'W4-E7',
  // RFC-732 closed W4-E8.
  'W4-E8',
])
const CLOSED_WAVE_SUCCESSOR = 'W9-D'

export function targetRemoveAfterWaveFor(
  path: string,
  symbol: string,
  targetContext: TargetOwner = targetContextFor(path),
): string {
  const wave = uncollectedRemoveAfterWaveFor(path, symbol, targetContext)
  return CLOSED_WAVES.has(wave) ? CLOSED_WAVE_SUCCESSOR : wave
}

function uncollectedRemoveAfterWaveFor(
  path: string,
  symbol: string,
  targetContext: TargetOwner,
): string {
  if (RFC346_W9_E_COMPATIBILITY_FILES.has(path)) return 'W9-E'
  const waves: Readonly<Record<TargetOwner, string>> = {
    unregistered: 'unregistered',
    bootstrap: 'W9',
    collaboration: 'W4',
    'development-automation': 'W4-E8',
    'digital-employee': 'W4-E9',
    'event-center': 'W4-E9',
    'execution-contract': 'W4-E9',
    frontend: 'W9',
    'identity-access': 'W4-E0',
    integration: 'W4-B',
    intent: 'W4-E4a',
    'knowledge-evolution': 'W4-E3',
    memory: 'W4-E2',
    platform: 'W9',
    'resource-catalog': 'W4-C',
    'run-observability': 'RFC-371',
    'runtime-management': 'W4-E4b',
    'shared-contracts': 'W9',
    'source-control': 'W5',
    'system-operations': 'W4-E7',
    'task-catalog': 'W4-E10',
    'task-execution': 'W4-E1',
    'workspace-insight': 'W4-E5',
  }
  return waves[targetContext]
}

function targetLayerFor(path: string, symbol: string): string {
  const location = moduleLocation(path)
  if (location !== null) {
    if (
      location.rest.startsWith('composition/') &&
      location.rest !== 'composition/required-ports'
    ) {
      return location.context === 'task-execution' ? 'engine' : 'application'
    }
    return location.rest.split('/')[0] ?? 'application'
  }
  if (path.startsWith('packages/frontend/src/')) {
    return path.slice('packages/frontend/src/'.length).split('/')[0] ?? 'frontend'
  }
  if (path.startsWith('packages/shared/src/')) return 'contracts'
  if (path.startsWith('packages/backend/src/platform/')) {
    return path.slice('packages/backend/src/platform/'.length).split('/')[0] ?? 'mechanism'
  }
  const value = `${path}#${symbol}`.toLowerCase()
  if (/schema|model|policy|lifecycle|status|predicate/.test(value)) return 'domain'
  if (/adapter|sqlite|store|repository|client|driver|fs|git/.test(value)) return 'infrastructure'
  if (/scheduler\.ts|executor|wrapper|kernel|frontier|nodeexecutor/.test(value)) return 'engine'
  if (/route|server|ws|mcp|cli/.test(value)) return 'inbound'
  return 'application'
}

function ownerEntryId(path: string, symbol: string): string {
  return `owner:${path}#${symbol}`
}

interface OwnerEntry {
  readonly id: string
  readonly file: string
  readonly symbol: string
  readonly exported: boolean
  readonly currentContext: string
  readonly currentLayer: string
  readonly targetContext: TargetOwner
  readonly targetLayer: string
  readonly status:
    | 'cross-package-contract'
    | 'current-module'
    | 'external-contract'
    | 'legacy-target'
  readonly removeAfterWave: string | null
  readonly signatureDigest?: string
}

function buildOwnerEntries(units: readonly SourceUnit[]): OwnerEntry[] {
  const entries: OwnerEntry[] = []
  for (const unit of units) {
    const location = moduleLocation(unit.path)
    const currentContext =
      location?.context ??
      (unit.path.startsWith('packages/frontend/src/')
        ? 'frontend'
        : unit.path.startsWith('packages/shared/src/')
          ? 'shared'
          : 'legacy')
    const currentLayer = physicalLayer(unit)
    const publicEntry = publicLocation(unit.path)
    const named = topLevelNamedNodes(unit)
    const nodes = [{ name: '$file', node: unit.source as ts.Node, exported: false }, ...named]
    for (const item of nodes) {
      const targetContext = targetContextFor(unit.path)
      const compositionDebt =
        location !== null &&
        location.rest.startsWith('composition/') &&
        location.rest !== 'composition/required-ports'
      entries.push({
        id: ownerEntryId(unit.path, item.name),
        file: unit.path,
        symbol: item.name,
        exported: item.exported,
        currentContext,
        currentLayer,
        targetContext,
        targetLayer: targetLayerFor(unit.path, item.name),
        status:
          unit.path.startsWith('packages/frontend/src/') ||
          unit.path.startsWith('packages/shared/src/')
            ? 'cross-package-contract'
            : location === null
              ? 'legacy-target'
              : 'current-module',
        removeAfterWave:
          unit.path.startsWith(BACKEND_PREFIX) && (location === null || compositionDebt)
            ? targetRemoveAfterWaveFor(unit.path, item.name, targetContext)
            : null,
        ...(publicEntry !== null && item.exported
          ? {
              signatureDigest: digestText(
                item.node.getText(unit.source).replace(/\s+/g, ' ').trim(),
              ),
            }
          : {}),
      })
    }
  }
  // Function overloads and declaration merging can legitimately repeat one
  // top-level symbol.  Ownership is still one row; the source file remains the
  // signature/API authority for all overload declarations.
  const unique = new Map(entries.map((entry) => [entry.id, entry]))
  for (const specifier of GOVERNED_EXTERNAL_SPECIFIERS) {
    const file = `external:${specifier}`
    const symbol = '$package'
    const entry: OwnerEntry = {
      id: ownerEntryId(file, symbol),
      file,
      symbol,
      exported: true,
      currentContext: 'external',
      currentLayer: 'vendor',
      targetContext: 'platform',
      targetLayer: 'persistence-adapter',
      status: 'external-contract',
      removeAfterWave: null,
      signatureDigest: digestText(specifier),
    }
    unique.set(entry.id, entry)
  }
  return [...unique.values()].sort((left, right) => left.id.localeCompare(right.id))
}

function attemptsFor(candidate: string): string[] {
  const withoutExtension = candidate.replace(/\.[cm]?tsx?$/, '')
  return [
    candidate,
    `${withoutExtension}.ts`,
    `${withoutExtension}.tsx`,
    `${withoutExtension}/index.ts`,
    `${withoutExtension}/index.tsx`,
  ]
}

const unitsByPathIndexCache = new WeakMap<readonly SourceUnit[], Map<string, SourceUnit>>()

function unitsByPathIndex(allUnits: readonly SourceUnit[]): Map<string, SourceUnit> {
  let index = unitsByPathIndexCache.get(allUnits)
  if (index === undefined) {
    index = new Map<string, SourceUnit>()
    for (const unit of allUnits) {
      if (!index.has(unit.path)) index.set(unit.path, unit)
    }
    unitsByPathIndexCache.set(allUnits, index)
  }
  return index
}

function resolveSpecifier(
  allUnits: readonly SourceUnit[],
  fromPath: string,
  specifier: string,
): SourceUnit | null {
  let candidate: string | null = null
  const packageMatch = /^packages\/([^/]+)\/src\//.exec(fromPath)
  if (specifier.startsWith('@/') && packageMatch !== null) {
    candidate = `packages/${packageMatch[1]!}/src/${specifier.slice(2)}`
  } else if (specifier === '@agent-workflow/shared') {
    candidate = 'packages/shared/src/index'
  } else if (specifier.startsWith('@agent-workflow/shared/')) {
    candidate = `packages/shared/src/${specifier.slice('@agent-workflow/shared/'.length)}`
  } else if (specifier.startsWith('.')) {
    candidate = posix.normalize(posix.join(posix.dirname(fromPath), specifier))
  }
  if (candidate === null) return null
  const byPath = unitsByPathIndex(allUnits)
  for (const attempt of attemptsFor(portable(candidate))) {
    const hit = byPath.get(attempt)
    if (hit !== undefined) return hit
  }
  return null
}

interface SymbolImport {
  readonly fromFile: string
  readonly toFile: string
  readonly importedName: string
  readonly localName: string
  readonly edgeKind: EdgeKind
  readonly syntax: EdgeSyntax
  readonly specifier: string
}

const symbolImportsCache = new WeakMap<
  readonly SourceUnit[],
  WeakMap<SourceUnit, readonly SymbolImport[]>
>()

function symbolImports(unit: SourceUnit, allUnits: readonly SourceUnit[]): readonly SymbolImport[] {
  let byUnit = symbolImportsCache.get(allUnits)
  if (byUnit === undefined) {
    byUnit = new WeakMap<SourceUnit, readonly SymbolImport[]>()
    symbolImportsCache.set(allUnits, byUnit)
  }
  const cached = byUnit.get(unit)
  if (cached !== undefined) return cached
  const out: SymbolImport[] = []
  const add = (
    specifier: string,
    importedName: string,
    localName: string,
    edgeKind: EdgeKind,
    syntax: EdgeSyntax,
  ): void => {
    const target = resolveSpecifier(allUnits, unit.path, specifier)
    if (target === null) return
    out.push({
      fromFile: unit.path,
      toFile: target.path,
      importedName,
      localName,
      edgeKind,
      syntax,
      specifier,
    })
  }
  for (const statement of unit.source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text
      const clause = statement.importClause
      if (clause?.name !== undefined) {
        add(
          specifier,
          'default',
          clause.name.text,
          clause.isTypeOnly ? 'type' : 'value',
          'static-import',
        )
      }
      if (clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          add(
            specifier,
            element.propertyName?.text ?? element.name.text,
            element.name.text,
            clause.isTypeOnly || element.isTypeOnly ? 'type' : 'value',
            'static-import',
          )
        }
      } else if (clause?.namedBindings !== undefined) {
        add(
          specifier,
          '*',
          clause.namedBindings.name.text,
          clause.isTypeOnly ? 'type' : 'value',
          'static-import',
        )
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      const specifier = statement.moduleSpecifier.text
      if (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          add(
            specifier,
            element.propertyName?.text ?? element.name.text,
            element.name.text,
            statement.isTypeOnly || element.isTypeOnly ? 'type' : 'value',
            'export',
          )
        }
      } else {
        add(specifier, '*', '*', statement.isTypeOnly ? 'type' : 'value', 'export')
      }
    }
  }
  // Side-effect imports, import(), require() and import('x').T carry a real
  // dependency even when no named binding exists.  Preserve them as a wildcard
  // symbol edge instead of letting the symbol-level inventory hide them.
  for (const edge of importEdges(unit)) {
    if (
      out.some(
        (item) =>
          item.specifier === edge.specifier &&
          item.edgeKind === edge.kind &&
          item.syntax === edge.syntax,
      )
    ) {
      continue
    }
    add(edge.specifier, '*', '*', edge.kind, edge.syntax)
  }
  out.sort((left, right) =>
    `${left.fromFile}|${left.toFile}|${left.importedName}|${left.edgeKind}`.localeCompare(
      `${right.fromFile}|${right.toFile}|${right.importedName}|${right.edgeKind}`,
    ),
  )
  byUnit.set(unit, out)
  return out
}

function publicLocation(path: string): { context: string; entrypoint: string } | null {
  const location = moduleLocation(path)
  if (location === null) return null
  const match = /^public\/([^/]+)$/.exec(location.rest)
  if (match === null || !EXACT_PUBLIC.has(match[1]!)) return null
  return { context: location.context, entrypoint: match[1]! }
}

/**
 * RFC-352 T9 —— 「这条路径是不是模块**已发布**的面」。
 *
 * 与 `publicLocation` 的区别只有一处、但对记账很关键：那个函数只认 EXACT 入口
 * （commands/queries/participants/events/operations/types），而 `public/` 下还有一批**已登记**的
 * 非 exact 入口（`NON_EXACT_PUBLIC`，例如 memory 的 `catalog.ts` / `fusion.ts`）。
 * 就 R4「legacy 消费模块已发布面 ⇒ 记消费者的波」这条规则而言，两者没有分别：
 * 消费者拿到的都是模块对外承诺的东西，剩下的活都是把**消费者**搬进它自己的 context。
 * 用 EXACT 判会让 `services/fusion.ts` 这样的消费者被错记到被调模块头上
 * （实测：9 条 fusion→memory 的边挂在 W4-E2，而修法全在 knowledge-evolution 的文件里）。
 */
function isPublishedSurface(path: string): boolean {
  const location = moduleLocation(path)
  return location !== null && /^public\/[^/]+$/.test(location.rest)
}

function requiredPortLocation(path: string): { context: string } | null {
  const location = moduleLocation(path)
  if (location === null) return null
  if (location.rest === 'composition/required-ports') return { context: location.context }
  // RFC-362: this application-owned Task port is declared without a production binding.
  if (
    location.context === 'task-execution' &&
    location.rest === 'application/ports/workspaceLaunch'
  ) {
    return { context: location.context }
  }
  if (
    location.context === 'system-operations' &&
    /^application\/ports\/[^/]+$/.test(location.rest)
  ) {
    return { context: location.context }
  }
  return null
}

type ObservedEdgeRole =
  | ContextEdgeRole
  | 'external-layer-debt'
  // infrastructure 层直连受管 external（drizzle 等）：分层规则允许的落点，观察但不计 wave 债。
  | 'infrastructure-external'
  // sqlite/postgresql 双 provider 的精确孪生：同一条逻辑债只在先落地的 provider 上计一次。
  | 'provider-mirror'
  | 'temporary-internal-debt'
  | 'off-dag-offered'
  | 'legacy-inbound'
  | 'legacy-outbound'

interface ObservedContextEdge {
  readonly id: string
  readonly fromFile: string
  readonly fromOwnerEntryId: string
  readonly fromContext: string
  readonly toFile: string
  readonly toOwnerEntryId: string
  readonly toContext: string
  readonly targetSymbol: string
  readonly specifier: string
  readonly edgeKind: EdgeKind
  readonly syntax: EdgeSyntax
  readonly role: ObservedEdgeRole
  readonly owner: string
  readonly removeAfterWave: string | null
}

function offDagOfferedRemoveAfterWave(fromContext: string, toContext: string): string {
  const pair = new Set([fromContext, toContext])
  if (pair.has('collaboration') && pair.has('task-execution')) return 'W4'
  if (pair.has('digital-employee') && pair.has('task-execution')) return 'W4-E9'
  if (pair.has('development-automation')) return CLOSED_WAVE_SUCCESSOR
  return targetRemoveAfterWaveFor(
    `packages/backend/src/modules/${toContext}/public/types.ts`,
    '$file',
    toContext as TargetContext,
  )
}

function observedContextEdges(
  backend: readonly SourceUnit[],
  allUnits: readonly SourceUnit[],
  owners: readonly OwnerEntry[],
): ObservedContextEdge[] {
  const ownerIds = new Set(owners.map((entry) => entry.id))
  const edges: ObservedContextEdge[] = []
  for (const unit of backend) {
    const fromLocation = moduleLocation(unit.path)
    for (const item of symbolImports(unit, allUnits)) {
      // shared/frontend/platform packages are outside the bounded-context
      // module graph.  Their package dependency is governed separately; this
      // manifest owns backend module and legacy-boundary edges only.
      if (!item.toFile.startsWith(BACKEND_PREFIX)) continue
      const toLocation = moduleLocation(item.toFile)
      const sameContextRequiredImplementation =
        fromLocation !== null &&
        fromLocation.context === toLocation?.context &&
        requiredPortLocation(item.toFile) !== null &&
        item.edgeKind === 'type' &&
        fromLocation.rest.startsWith('infrastructure/')
      if (fromLocation?.context === toLocation?.context && !sameContextRequiredImplementation) {
        continue
      }
      if (fromLocation === null && toLocation === null) continue

      let role: ObservedEdgeRole
      let removeAfterWave: string | null = null
      if (fromLocation === null) {
        role = 'legacy-inbound'
        // 用户 2026-09-02 给 RFC-345 T9 定的归属规则（「修法落在谁的代码里就归谁的波」）在此机器化：
        // legacy 调用者消费模块**已发布的 public 面**是目标形态本身，剩下的活是把**调用者**搬进
        // 它自己的 context，因此这条边归消费者所属的波；深入模块内部（composition / infrastructure /
        // application）的 legacy-inbound 才是被调模块自己的债，仍记在被调模块的波上。
        // 不这么记，已经 Done 的波（W4-C / W4-E0 / W4-E7）桶里会永远挂着别人的活。
        // RFC-478：`services/task.ts` → `composition/taskDriveLegacy.ts` 那条记在 W4 的特例随文件删除。
        removeAfterWave = isPublishedSurface(item.toFile)
          ? targetRemoveAfterWaveFor(unit.path, '$file')
          : targetRemoveAfterWaveFor(
              item.toFile,
              item.importedName,
              toLocation!.context as TargetContext,
            )
      } else if (toLocation === null) {
        role = 'legacy-outbound'
        removeAfterWave = targetRemoveAfterWaveFor(item.toFile, item.importedName)
      } else {
        const publicEntry = publicLocation(item.toFile)
        const requiredPort = requiredPortLocation(item.toFile)
        if (
          toLocation.context === 'identity-access' &&
          (publicEntry?.entrypoint === 'types' || publicEntry?.entrypoint === 'participants') &&
          item.edgeKind === 'type'
        ) {
          role = 'authority-type-only'
        } else if (
          requiredPort !== null &&
          item.edgeKind === 'type' &&
          (sameContextRequiredImplementation ||
            /^application\/adapters\/[^/]+-adapter$/.test(fromLocation.rest))
        ) {
          role = 'required-implementation'
        } else if (publicEntry !== null) {
          if (OFFERED_CONTEXT_PAIRS.has(`${fromLocation.context}->${toLocation.context}`)) {
            role = 'offered-consumption'
          } else {
            role = 'off-dag-offered'
            removeAfterWave = offDagOfferedRemoveAfterWave(fromLocation.context, toLocation.context)
          }
        } else {
          role = 'temporary-internal-debt'
          removeAfterWave = targetRemoveAfterWaveFor(
            item.fromFile,
            item.importedName,
            fromLocation.context as TargetContext,
          )
        }
      }

      const exactTarget = ownerEntryId(item.toFile, item.importedName)
      const toOwnerEntryId = ownerIds.has(exactTarget)
        ? exactTarget
        : ownerEntryId(item.toFile, '$file')
      const identity = [
        item.fromFile,
        item.toFile,
        item.importedName,
        item.edgeKind,
        item.syntax,
        role,
      ].join('|')
      edges.push({
        id: `import:${digestText(identity).slice('sha256:'.length, 'sha256:'.length + 20)}`,
        fromFile: item.fromFile,
        fromOwnerEntryId: ownerEntryId(item.fromFile, '$file'),
        fromContext: fromLocation?.context ?? 'legacy',
        toFile: item.toFile,
        toOwnerEntryId,
        toContext: toLocation?.context ?? 'legacy',
        targetSymbol: item.importedName,
        specifier: item.specifier,
        edgeKind: item.edgeKind,
        syntax: item.syntax,
        role,
        owner: fromLocation?.context ?? targetContextFor(item.fromFile),
        removeAfterWave,
      })
    }
    if (fromLocation !== null) {
      for (const item of importEdges(unit)) {
        if (!GOVERNED_EXTERNAL_SPECIFIERS.has(item.specifier)) continue
        const toFile = `external:${item.specifier}`
        // 记账裁决的另一半（用户 2026-09-02）：infrastructure 层直连受管 external（drizzle 等）是
        // 分层规则允许的落点——RFC-349 双 provider 之后这类边有 394 条，全部记成「该模块的 wave 债」
        // 会让每个子波替平台买单。这里改记 `infrastructure-external` 观察边、不计债；
        // infrastructure 之外的直连（当前 5 条）仍是真债，照旧记在该模块的波上。
        const externalRole: ObservedEdgeRole = fromLocation.rest.startsWith('infrastructure/')
          ? 'infrastructure-external'
          : 'external-layer-debt'
        const identity = [unit.path, toFile, item.kind, item.syntax, externalRole].join('|')
        edges.push({
          id: `import:${digestText(identity).slice('sha256:'.length, 'sha256:'.length + 20)}`,
          fromFile: unit.path,
          fromOwnerEntryId: ownerEntryId(unit.path, '$file'),
          fromContext: fromLocation.context,
          toFile,
          toOwnerEntryId: ownerEntryId(toFile, '$package'),
          toContext: 'external',
          targetSymbol: '*',
          specifier: item.specifier,
          edgeKind: item.kind,
          syntax: item.syntax,
          role: externalRole,
          owner: fromLocation.context,
          removeAfterWave:
            externalRole === 'infrastructure-external'
              ? null
              : targetRemoveAfterWaveFor(unit.path, '$file', fromLocation.context as TargetContext),
        })
      }
    }
  }
  const unique = new Map(edges.map((edge) => [edge.id, edge]))
  return [...collapseProviderMirrors([...unique.values()])].sort((left, right) =>
    left.id.localeCompare(right.id),
  )
}

/**
 * `modules/<context>/infrastructure/{sqlite,postgresql}<Name>.ts` 的孪生键。
 * 不是 provider adapter 时返回 `null`。
 */
function providerTwinKey(path: string): string | null {
  const match =
    /^(packages\/backend\/src\/modules\/[^/]+\/infrastructure\/)(?:sqlite|postgresql)([A-Z][A-Za-z0-9]*\.ts)$/.exec(
      path,
    )
  return match === null ? null : `${match[1]}@provider-twin/${match[2]}`
}

/**
 * RFC-294 记账裁决（用户 2026-09-02，「孪生只计一次」）：RFC-349 之后同一条逻辑依赖会在
 * SQLite / PostgreSQL 两个 adapter 上各出现一次。两条都计会让 wave 分母凭空翻倍，而一刀切「provider
 * adapter 一律不计」又会把真耦合藏起来（实测：扣掉平台原语后，provider adapter 仍有指向
 * `services/task.ts` / `modules/intent/application/manifest.ts` / `services/lifecycle.ts` 的真实边）。
 * 因此只折叠**精确孪生**——同 target、同符号、同 edgeKind/syntax/role 的那一对：先落地的 SQLite 侧
 * 保留为债，PostgreSQL 侧记 `provider-mirror` 观察边、不计 wave 债。任一侧独有的边不受影响。
 *
 * **只折叠 `legacy-outbound`**（模块 → legacy 实现）。`temporary-internal-debt` 与 `off-dag-offered`
 * 是**逐站点**的边界主张：跨 context 深入模块内部、或消费 DAG 外的 public 面，两个 provider 各违一次
 * 就得各修一次，折叠等于让其中一处失去 exact 覆盖——`rfc294-architecture-preflight` 的
 * 「cross-context internals are covered by exact, expiring canonical exceptions」会当场红（实撞 5 条）。
 */
function collapseProviderMirrors(edges: readonly ObservedContextEdge[]): ObservedContextEdge[] {
  const groups = new Map<string, ObservedContextEdge[]>()
  for (const edge of edges) {
    if (edge.removeAfterWave === null || edge.role !== 'legacy-outbound') continue
    const twin = providerTwinKey(edge.fromFile)
    if (twin === null) continue
    const key = [twin, edge.toFile, edge.targetSymbol, edge.edgeKind, edge.syntax, edge.role].join(
      '|',
    )
    groups.set(key, [...(groups.get(key) ?? []), edge])
  }
  const mirrors = new Set<string>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const primary = group.find((edge) => /\/sqlite[A-Z]/.test(edge.fromFile))
    if (primary === undefined || !group.some((edge) => /\/postgresql[A-Z]/.test(edge.fromFile))) {
      continue
    }
    for (const edge of group) if (edge !== primary) mirrors.add(edge.id)
  }
  if (mirrors.size === 0) return [...edges]
  return edges.map((edge) => {
    if (!mirrors.has(edge.id)) return edge
    const identity = [
      edge.fromFile,
      edge.toFile,
      edge.targetSymbol,
      edge.edgeKind,
      edge.syntax,
      'provider-mirror',
    ].join('|')
    return {
      ...edge,
      id: `import:${digestText(identity).slice('sha256:'.length, 'sha256:'.length + 20)}`,
      role: 'provider-mirror' as const,
      removeAfterWave: null,
    }
  })
}

function memberNames(node: ts.Node): string[] {
  if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
    return node.members
      .map((member) => declarationName(member))
      .filter((name): name is string => name !== null)
      .sort()
  }
  if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
    return node.type.members
      .map((member) => declarationName(member))
      .filter((name): name is string => name !== null)
      .sort()
  }
  return []
}

interface SurfaceMember {
  readonly name: string
  readonly signatureDigest: string
  readonly consumerEdgeIds: readonly string[]
}

interface SurfaceField {
  readonly fieldPath: string
  readonly type: string
  readonly consumerEdgeIds: readonly string[]
}

function propertyName(node: ts.PropertyName | undefined): string | null {
  if (node === undefined) return null
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) {
    return node.text
  }
  if (ts.isNumericLiteral(node)) return node.text
  return null
}

interface ResolvedShapeReference {
  readonly key: string
  readonly node: ts.Node
  readonly source: ts.SourceFile
}

type ShapeResolver = (source: ts.SourceFile, name: string) => ResolvedShapeReference | null

interface MutableShape {
  readonly fields: Array<{ fieldPath: string; type: string }>
  readonly methods: Array<{ name: string; signatureDigest: string }>
  unionVariants: number
  readonly unresolvedRefs: string[]
  readonly resolvedRefs: string[]
}

function shapePath(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}.${name}`
}

function collectSignatureShape(
  node: ts.SignatureDeclarationBase,
  source: ts.SourceFile,
  shape: MutableShape,
  resolver: ShapeResolver,
  prefix: string,
  visited: ReadonlySet<string>,
  depth: number,
  inheritedTypeParameters: ReadonlySet<string>,
): void {
  const typeParameters = new Set([
    ...inheritedTypeParameters,
    ...(node.typeParameters?.map((parameter) => parameter.name.text) ?? []),
  ])
  for (const parameter of node.parameters) {
    if (parameter.type === undefined) continue
    collectTypeShape(
      parameter.type,
      source,
      shape,
      resolver,
      shapePath(prefix, `$parameter:${parameter.name.getText(source)}`),
      visited,
      depth + 1,
      typeParameters,
    )
  }
  if (node.type !== undefined) {
    collectTypeShape(
      node.type,
      source,
      shape,
      resolver,
      shapePath(prefix, '$return'),
      visited,
      depth + 1,
      typeParameters,
    )
  }
}

function collectNodeShape(
  node: ts.Node,
  source: ts.SourceFile,
  shape: MutableShape,
  resolver: ShapeResolver,
  prefix: string,
  visited: ReadonlySet<string>,
  depth: number,
  inheritedTypeParameters: ReadonlySet<string> = new Set(),
): void {
  const typeParameters = new Set([
    ...inheritedTypeParameters,
    ...((
      node as ts.Node & {
        readonly typeParameters?: ts.NodeArray<ts.TypeParameterDeclaration>
      }
    ).typeParameters?.map((parameter) => parameter.name.text) ?? []),
  ])
  if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
    for (const member of node.members) {
      if (ts.isCallSignatureDeclaration(member)) {
        shape.methods.push({
          name: '$call',
          signatureDigest: digestText(member.getText(source).replace(/\s+/g, ' ').trim()),
        })
        collectSignatureShape(
          member,
          source,
          shape,
          resolver,
          shapePath(prefix, '$call'),
          visited,
          depth + 1,
          typeParameters,
        )
        continue
      }
      if (ts.isConstructorDeclaration(member)) {
        // RFC-551: parameter properties (`constructor(readonly kind: Kind)`) are instance members like any property
        // declaration, so their types are part of the public class's shape; private and protected ones are not members
        // of the public instance type, and plain constructor parameters are not members at all.
        for (const parameter of member.parameters) {
          if (!ts.isParameterPropertyDeclaration(parameter, member)) continue
          if (parameter.type === undefined || !ts.isIdentifier(parameter.name)) continue
          const hidden = (ts.getModifiers(parameter) ?? []).some(
            (modifier) =>
              modifier.kind === ts.SyntaxKind.PrivateKeyword ||
              modifier.kind === ts.SyntaxKind.ProtectedKeyword,
          )
          if (hidden) continue
          collectTypeShape(
            parameter.type,
            source,
            shape,
            resolver,
            shapePath(prefix, parameter.name.text),
            visited,
            depth + 1,
            typeParameters,
          )
        }
        continue
      }
      const name = propertyName(member.name)
      if (name === null) continue
      if (ts.isMethodSignature(member) || ts.isMethodDeclaration(member)) {
        shape.methods.push({
          name,
          signatureDigest: digestText(member.getText(source).replace(/\s+/g, ' ').trim()),
        })
        collectSignatureShape(
          member,
          source,
          shape,
          resolver,
          shapePath(prefix, `$method:${name}`),
          visited,
          depth + 1,
          typeParameters,
        )
      } else if (
        (ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) &&
        member.type !== undefined
      ) {
        collectTypeShape(
          member.type,
          source,
          shape,
          resolver,
          shapePath(prefix, name),
          visited,
          depth + 1,
          typeParameters,
        )
      }
    }
    for (const clause of node.heritageClauses ?? []) {
      for (const heritage of clause.types) {
        const name = heritage.expression.getText(source)
        const resolved = ts.isIdentifier(heritage.expression) ? resolver(source, name) : null
        if (resolved !== null) shape.resolvedRefs.push(resolved.key)
        if (resolved !== null && !visited.has(resolved.key)) {
          collectNodeShape(
            resolved.node,
            resolved.source,
            shape,
            resolver,
            prefix,
            new Set([...visited, resolved.key]),
            depth + 1,
          )
        } else if (resolved === null) {
          shape.unresolvedRefs.push(`extends:${name}`)
        }
      }
    }
  } else if (ts.isTypeAliasDeclaration(node)) {
    collectTypeShape(node.type, source, shape, resolver, prefix, visited, depth + 1, typeParameters)
  } else if (ts.isFunctionDeclaration(node)) {
    shape.methods.push({
      name: '$call',
      signatureDigest: digestText(node.getText(source).replace(/\s+/g, ' ').trim()),
    })
    collectSignatureShape(
      node,
      source,
      shape,
      resolver,
      shapePath(prefix, '$call'),
      visited,
      depth + 1,
      typeParameters,
    )
  }
}

function collectTypeShape(
  type: ts.TypeNode,
  source: ts.SourceFile,
  shape: MutableShape,
  resolver: ShapeResolver,
  prefix = '',
  visited: ReadonlySet<string> = new Set(),
  depth = 0,
  typeParameters: ReadonlySet<string> = new Set(),
): void {
  if (depth > 20) {
    shape.unresolvedRefs.push('$depth-limit')
    return
  }
  if (ts.isTypeLiteralNode(type)) {
    for (const member of type.members) {
      if (ts.isCallSignatureDeclaration(member)) {
        shape.methods.push({
          name: '$call',
          signatureDigest: digestText(member.getText(source).replace(/\s+/g, ' ').trim()),
        })
        collectSignatureShape(
          member,
          source,
          shape,
          resolver,
          shapePath(prefix, '$call'),
          visited,
          depth + 1,
          typeParameters,
        )
        continue
      }
      const name = propertyName(member.name)
      if (name === null) continue
      if (ts.isMethodSignature(member)) {
        shape.methods.push({
          name,
          signatureDigest: digestText(member.getText(source).replace(/\s+/g, ' ').trim()),
        })
        collectSignatureShape(
          member,
          source,
          shape,
          resolver,
          shapePath(prefix, `$method:${name}`),
          visited,
          depth + 1,
          typeParameters,
        )
      } else if (ts.isPropertySignature(member) && member.type !== undefined) {
        collectTypeShape(
          member.type,
          source,
          shape,
          resolver,
          shapePath(prefix, name),
          visited,
          depth + 1,
          typeParameters,
        )
      }
    }
    return
  }
  // RFC-480: `readonly T[]` / `keyof T` (type operators) and tuples wrap the types they reference. Walk through them so
  // the element types of a public contract count as referenced — before this, a type that a consumed public contract
  // only used inside `readonly X[]` was misreported as an unconsumed public symbol.
  if (ts.isTypeOperatorNode(type)) {
    collectTypeShape(type.type, source, shape, resolver, prefix, visited, depth + 1, typeParameters)
    return
  }
  if (ts.isTupleTypeNode(type)) {
    type.elements.forEach((element, index) =>
      collectTypeShape(
        ts.isNamedTupleMember(element) ? element.type : element,
        source,
        shape,
        resolver,
        `${prefix}[${index}]`,
        visited,
        depth + 1,
        typeParameters,
      ),
    )
    return
  }
  if (ts.isUnionTypeNode(type)) {
    shape.unionVariants += type.types.length
    type.types.forEach((variant, index) =>
      collectTypeShape(
        variant,
        source,
        shape,
        resolver,
        shapePath(prefix, `$variant:${index}`),
        visited,
        depth + 1,
        typeParameters,
      ),
    )
    return
  }
  if (ts.isIntersectionTypeNode(type)) {
    for (const member of type.types) {
      collectTypeShape(member, source, shape, resolver, prefix, visited, depth + 1, typeParameters)
    }
    return
  }
  if (ts.isParenthesizedTypeNode(type)) {
    collectTypeShape(type.type, source, shape, resolver, prefix, visited, depth + 1, typeParameters)
    return
  }
  if (ts.isArrayTypeNode(type)) {
    collectTypeShape(
      type.elementType,
      source,
      shape,
      resolver,
      `${prefix}[]`,
      visited,
      depth + 1,
      typeParameters,
    )
    return
  }
  if (ts.isFunctionTypeNode(type) || ts.isConstructorTypeNode(type)) {
    collectSignatureShape(type, source, shape, resolver, prefix, visited, depth + 1, typeParameters)
    return
  }
  if (ts.isTypeReferenceNode(type)) {
    const name = type.typeName.getText(source)
    const argument = type.typeArguments?.[0]
    if (typeParameters.has(name)) {
      shape.fields.push({
        fieldPath: prefix === '' ? '$value' : prefix,
        type: type.getText(source),
      })
      return
    }
    if (argument !== undefined && ['Array', 'ReadonlyArray', 'Set', 'ReadonlySet'].includes(name)) {
      collectTypeShape(
        argument,
        source,
        shape,
        resolver,
        `${prefix}[]`,
        visited,
        depth + 1,
        typeParameters,
      )
      return
    }
    if (
      argument !== undefined &&
      ['Readonly', 'Required', 'Partial', 'Promise', 'Awaited', 'NonNullable'].includes(name)
    ) {
      collectTypeShape(
        argument,
        source,
        shape,
        resolver,
        prefix,
        visited,
        depth + 1,
        typeParameters,
      )
      return
    }
    // RFC-480: the type arguments of other generics (`Record<K, V>`, `Map<K, V>`, user generics) name referenced types too.
    for (const typeArgument of type.typeArguments ?? [])
      recordTypeReferences(typeArgument, source, shape, resolver, typeParameters)
    const resolved = resolver(source, name)
    if (resolved !== null) shape.resolvedRefs.push(resolved.key)
    if (resolved !== null && !visited.has(resolved.key)) {
      collectNodeShape(
        resolved.node,
        resolved.source,
        shape,
        resolver,
        prefix,
        new Set([...visited, resolved.key]),
        depth + 1,
      )
      return
    }
    shape.fields.push({ fieldPath: prefix === '' ? '$value' : prefix, type: type.getText(source) })
    if (resolved === null) shape.unresolvedRefs.push(name)
    return
  }
  shape.fields.push({ fieldPath: prefix === '' ? '$value' : prefix, type: type.getText(source) })
  // RFC-480: indexed access, conditional, mapped and other type forms are kept as one opaque field, but the types they
  // name are still references of this contract (see the type-operator note above).
  ts.forEachChild(type, (child) =>
    recordTypeReferences(child, source, shape, resolver, typeParameters),
  )
}

/** Record every resolvable type reference under `node` as a dependency of the shape (no shape fields are added). */
function recordTypeReferences(
  node: ts.Node,
  source: ts.SourceFile,
  shape: MutableShape,
  resolver: ShapeResolver,
  typeParameters: ReadonlySet<string>,
): void {
  if (ts.isTypeReferenceNode(node) && !typeParameters.has(node.typeName.getText(source))) {
    const resolved = resolver(source, node.typeName.getText(source))
    if (resolved !== null) shape.resolvedRefs.push(resolved.key)
  }
  ts.forEachChild(node, (child) =>
    recordTypeReferences(child, source, shape, resolver, typeParameters),
  )
}

function nodeShape(
  node: ts.Node,
  source: ts.SourceFile,
  resolver: ShapeResolver,
): {
  fields: Array<{ fieldPath: string; type: string }>
  methods: Array<{ name: string; signatureDigest: string }>
  unionVariants: number
  unresolvedRefs: string[]
  resolvedRefs: string[]
} {
  const shape: MutableShape = {
    fields: [],
    methods: [],
    unionVariants: 0,
    unresolvedRefs: [],
    resolvedRefs: [],
  }
  collectNodeShape(
    node,
    source,
    shape,
    resolver,
    '',
    new Set([`${source.fileName}#${declarationName(node) ?? '$anonymous'}`]),
    0,
  )
  return {
    fields: [...new Map(shape.fields.map((field) => [field.fieldPath, field])).values()].sort(
      (a, b) => a.fieldPath.localeCompare(b.fieldPath),
    ),
    methods: [...new Map(shape.methods.map((method) => [method.name, method])).values()].sort(
      (a, b) => a.name.localeCompare(b.name),
    ),
    unionVariants: shape.unionVariants,
    unresolvedRefs: [...new Set(shape.unresolvedRefs)].sort(),
    resolvedRefs: [...new Set(shape.resolvedRefs)].sort(),
  }
}

function createShapeResolver(units: readonly SourceUnit[]): ShapeResolver {
  const byPath = new Map(units.map((unit) => [unit.path, unit]))
  const declarations = new Map(
    units.map((unit) => [
      unit.path,
      new Map(topLevelNamedNodes(unit).map((entry) => [entry.name, entry.node])),
    ]),
  )
  const imports = new Map(units.map((unit) => [unit.path, symbolImports(unit, units)]))
  const resolveExported = (
    unit: SourceUnit,
    name: string,
    visited: ReadonlySet<string> = new Set(),
  ): ResolvedShapeReference | null => {
    const key = `${unit.path}#${name}`
    if (visited.has(key)) return null
    const nextVisited = new Set([...visited, key])
    const local = topLevelNamedNodes(unit).find(
      (entry) => entry.name === name && entry.exported,
    )?.node
    if (local !== undefined) return { key, node: local, source: unit.source }

    for (const statement of unit.source.statements) {
      if (!ts.isExportDeclaration(statement)) continue
      const targetUnit =
        statement.moduleSpecifier !== undefined && ts.isStringLiteralLike(statement.moduleSpecifier)
          ? resolveSpecifier(units, unit.path, statement.moduleSpecifier.text)
          : unit
      if (targetUnit === null) continue
      if (statement.exportClause === undefined) {
        const resolved = resolveExported(targetUnit, name, nextVisited)
        if (resolved !== null) return resolved
        continue
      }
      if (!ts.isNamedExports(statement.exportClause)) continue
      const element = statement.exportClause.elements.find(
        (candidate) => candidate.name.text === name,
      )
      if (element === undefined) continue
      const sourceName = element.propertyName?.text ?? element.name.text
      if (targetUnit === unit) {
        const targetNode = declarations.get(unit.path)?.get(sourceName)
        if (targetNode !== undefined) {
          return { key: `${unit.path}#${sourceName}`, node: targetNode, source: unit.source }
        }
        const imported = imports
          .get(unit.path)
          ?.find((entry) => entry.localName === sourceName && entry.importedName !== '*')
        const importedUnit = imported === undefined ? undefined : byPath.get(imported.toFile)
        if (imported !== undefined && importedUnit !== undefined) {
          const resolved = resolveExported(importedUnit, imported.importedName, nextVisited)
          if (resolved !== null) return resolved
        }
        continue
      }
      const resolved = resolveExported(targetUnit, sourceName, nextVisited)
      if (resolved !== null) return resolved
    }
    return null
  }

  return (source, name) => {
    const local = declarations.get(source.fileName)?.get(name)
    if (local !== undefined) {
      return { key: `${source.fileName}#${name}`, node: local, source }
    }
    const binding = imports
      .get(source.fileName)
      ?.find((entry) => entry.localName === name && entry.importedName !== '*')
    if (binding === undefined) {
      const sourceUnit = byPath.get(source.fileName)
      return sourceUnit === undefined ? null : resolveExported(sourceUnit, name)
    }
    const targetUnit = byPath.get(binding.toFile)
    if (targetUnit === undefined) return null
    return resolveExported(targetUnit, binding.importedName)
  }
}

interface PublicSurfaceEntry {
  readonly id: string
  readonly context: string
  readonly entrypoint: string
  readonly symbol: string
  readonly file: string
  readonly ownerEntryId: string
  readonly signatureDigest: string
  readonly members: readonly string[]
  readonly consumerEdgeIds: readonly string[]
  readonly productionConsumers: readonly {
    readonly edgeId: string
    readonly ownerEntryId: string
    readonly context: string
    readonly file: string
  }[]
  readonly methods: readonly SurfaceMember[]
  readonly fields: readonly SurfaceField[]
  readonly unresolvedTypeRefs: readonly string[]
  readonly publicTypeConsumerIds: readonly string[]
  readonly direction: 'offered'
  readonly authority: 'context-bound' | 'none' | 'request-authority'
  readonly transaction: 'caller-tx' | 'none' | 'own-tx'
  readonly serialization: 'durable' | 'ephemeral' | 'wire'
  readonly dataClass: 'confidential' | 'metadata' | 'secret'
  readonly version: 1
  readonly budget: {
    readonly maxMethods: number
    readonly maxTopLevelFields: number
    readonly maxTransitiveLeafFields: number
    readonly maxUnionVariants: number
  }
  readonly status:
    | 'legacy-context-debt'
    | 'target-context-current-surface'
    | 'declared-contract-debt'
  readonly plannedConsumer?: string
  readonly successorTask?: string
  readonly removeAfterWave: string | null
}

/** RFC-362 preparation only. Remove each exact ID when its approved successor
 * supplies a real production provider/callsite; type references are not cutover credit. */
export const RFC362_DECLARED_PUBLIC_CONTRACT_IDS: readonly string[] = []

function publicSurfaceLifecycle(
  location: {
    context: string
    entrypoint: string
  },
  symbol: string,
): Pick<PublicSurfaceEntry, 'status' | 'removeAfterWave' | 'plannedConsumer' | 'successorTask'> {
  if (
    RFC362_DECLARED_PUBLIC_CONTRACT_IDS.includes(
      `public:${location.context}:${location.entrypoint}:${symbol}`,
    )
  ) {
    return {
      status: 'declared-contract-debt',
      removeAfterWave: 'W4-E1/W5',
      plannedConsumer: 'task-execution',
      successorTask: 'RFC-362-E1-production-cutover',
    }
  }
  const target = (TARGET_PUBLIC_CONTEXTS as readonly string[]).includes(location.context)
  return {
    status: target ? 'target-context-current-surface' : 'legacy-context-debt',
    removeAfterWave: target ? null : 'W9-D',
  }
}

function buildPublicSurfaces(
  backend: readonly SourceUnit[],
  allUnits: readonly SourceUnit[],
  observedEdges: readonly ObservedContextEdge[],
): PublicSurfaceEntry[] {
  const entries: PublicSurfaceEntry[] = []
  const dependencyKeysById = new Map<string, readonly string[]>()
  const declarationKeyById = new Map<string, string>()
  const resolver = createShapeResolver(allUnits)
  const unitsByPath = new Map(backend.map((unit) => [unit.path, unit]))
  const edgesByToFile = new Map<string, ObservedContextEdge[]>()
  for (const edge of observedEdges) {
    let list = edgesByToFile.get(edge.toFile)
    if (list === undefined) {
      list = []
      edgesByToFile.set(edge.toFile, list)
    }
    list.push(edge)
  }
  const consumersFor = (
    unit: SourceUnit,
    symbol: string,
  ): { edges: ObservedContextEdge[]; memberEdges: (name: string) => string[] } => {
    const edges = (edgesByToFile.get(unit.path) ?? []).filter(
      (edge) => edge.targetSymbol === symbol || edge.targetSymbol === '*',
    )
    return {
      edges,
      memberEdges: (name) =>
        edges
          .filter((edge) => {
            const consumer = unitsByPath.get(edge.fromFile)
            return (
              consumer !== undefined &&
              new RegExp(`\\b${name.replace(/[$]/g, '\\$&')}\\b`).test(consumer.text)
            )
          })
          .map((edge) => edge.id)
          .sort(),
    }
  }
  const classification = (
    location: { context: string; entrypoint: string },
    symbol: string,
  ): Pick<PublicSurfaceEntry, 'authority' | 'dataClass' | 'serialization' | 'transaction'> => ({
    authority:
      location.entrypoint === 'commands' ||
      location.entrypoint === 'queries' ||
      location.entrypoint === 'operations'
        ? 'request-authority'
        : location.entrypoint === 'participants'
          ? 'context-bound'
          : 'none',
    transaction:
      location.entrypoint === 'commands' || location.entrypoint === 'operations'
        ? 'own-tx'
        : location.entrypoint === 'participants'
          ? 'caller-tx'
          : 'none',
    serialization:
      location.entrypoint === 'events'
        ? 'durable'
        : location.entrypoint === 'commands' ||
            location.entrypoint === 'queries' ||
            location.entrypoint === 'operations'
          ? 'wire'
          : 'ephemeral',
    dataClass: /secret|credential|token|password/i.test(symbol)
      ? 'secret'
      : /authority|actor|subject|user|repository|workspace|artifact/i.test(symbol)
        ? 'confidential'
        : 'metadata',
  })
  for (const unit of backend) {
    const location = publicLocation(unit.path)
    if (location === null) continue
    for (const item of topLevelNamedNodes(unit).filter((node) => node.exported)) {
      const id = `public:${location.context}:${location.entrypoint}:${item.name}`
      const consumers = consumersFor(unit, item.name)
      const shape = nodeShape(item.node, unit.source, resolver)
      const consumerEdgeIds = consumers.edges.map((edge) => edge.id).sort()
      dependencyKeysById.set(id, shape.resolvedRefs)
      declarationKeyById.set(id, `${unit.path}#${item.name}`)
      entries.push({
        id,
        context: location.context,
        entrypoint: location.entrypoint,
        symbol: item.name,
        file: unit.path,
        ownerEntryId: ownerEntryId(unit.path, item.name),
        signatureDigest: digestText(item.node.getText(unit.source).replace(/\s+/g, ' ').trim()),
        members: memberNames(item.node),
        consumerEdgeIds,
        productionConsumers: consumers.edges.map((edge) => ({
          edgeId: edge.id,
          ownerEntryId: edge.fromOwnerEntryId,
          context: edge.fromContext,
          file: edge.fromFile,
        })),
        methods: shape.methods.map((method) => ({
          ...method,
          consumerEdgeIds: consumers.memberEdges(method.name),
        })),
        fields: shape.fields.map((field) => ({
          ...field,
          consumerEdgeIds: consumers.memberEdges(
            field.fieldPath.split('.').at(-1) ?? field.fieldPath,
          ),
        })),
        unresolvedTypeRefs: shape.unresolvedRefs,
        publicTypeConsumerIds: [],
        direction: 'offered',
        ...classification(location, item.name),
        version: 1,
        budget: {
          maxMethods: Math.max(5, shape.methods.length),
          maxTopLevelFields: Math.max(
            12,
            new Set(shape.fields.map((field) => field.fieldPath.split('.')[0])).size,
          ),
          maxTransitiveLeafFields: Math.max(24, shape.fields.length),
          maxUnionVariants: Math.max(12, shape.unionVariants),
        },
        ...publicSurfaceLifecycle(location, item.name),
      })
    }
    for (const statement of unit.source.statements) {
      if (!ts.isExportDeclaration(statement) || statement.exportClause === undefined) continue
      if (!ts.isNamedExports(statement.exportClause)) continue
      for (const element of statement.exportClause.elements) {
        const symbol = element.name.text
        const id = `public:${location.context}:${location.entrypoint}:${symbol}`
        const sourceSymbol = element.propertyName?.text ?? element.name.text
        const targetUnit =
          statement.moduleSpecifier !== undefined &&
          ts.isStringLiteralLike(statement.moduleSpecifier)
            ? resolveSpecifier(allUnits, unit.path, statement.moduleSpecifier.text)
            : unit
        const targetNode = targetUnit === null ? null : resolver(targetUnit.source, sourceSymbol)
        const shape =
          targetNode !== null
            ? nodeShape(targetNode.node, targetNode.source, resolver)
            : {
                fields: [],
                methods: [],
                unionVariants: 0,
                unresolvedRefs: ['$re-export'],
                resolvedRefs: [],
              }
        const consumers = consumersFor(unit, symbol)
        const consumerEdgeIds = consumers.edges.map((edge) => edge.id).sort()
        dependencyKeysById.set(id, shape.resolvedRefs)
        if (targetNode !== null) declarationKeyById.set(id, targetNode.key)
        entries.push({
          id,
          context: location.context,
          entrypoint: location.entrypoint,
          symbol,
          file: unit.path,
          ownerEntryId: ownerEntryId(unit.path, '$file'),
          signatureDigest: digestText(element.getText(unit.source)),
          members: [],
          consumerEdgeIds,
          productionConsumers: consumers.edges.map((edge) => ({
            edgeId: edge.id,
            ownerEntryId: edge.fromOwnerEntryId,
            context: edge.fromContext,
            file: edge.fromFile,
          })),
          methods: shape.methods.map((method) => ({
            ...method,
            consumerEdgeIds: consumers.memberEdges(method.name),
          })),
          fields: shape.fields.map((field) => ({
            ...field,
            consumerEdgeIds: consumers.memberEdges(
              field.fieldPath.split('.').at(-1) ?? field.fieldPath,
            ),
          })),
          unresolvedTypeRefs: shape.unresolvedRefs,
          publicTypeConsumerIds: [],
          direction: 'offered',
          ...classification(location, symbol),
          version: 1,
          budget: {
            maxMethods: Math.max(5, shape.methods.length),
            maxTopLevelFields: Math.max(
              12,
              new Set(shape.fields.map((field) => field.fieldPath.split('.')[0])).size,
            ),
            maxTransitiveLeafFields: Math.max(24, shape.fields.length),
            maxUnionVariants: Math.max(12, shape.unionVariants),
          },
          ...publicSurfaceLifecycle(location, symbol),
        })
      }
    }
  }
  const unique = new Map(entries.map((entry) => [entry.id, entry]))
  const publicIdsByDeclarationKey = new Map<string, string[]>()
  for (const [id, key] of declarationKeyById) {
    const ids = publicIdsByDeclarationKey.get(key) ?? []
    ids.push(id)
    publicIdsByDeclarationKey.set(key, ids)
  }
  const consumersById = new Map([...unique.keys()].map((id) => [id, new Set<string>()]))
  for (const [consumerId, dependencyKeys] of dependencyKeysById) {
    for (const key of dependencyKeys) {
      for (const targetId of publicIdsByDeclarationKey.get(key) ?? []) {
        if (targetId !== consumerId) consumersById.get(targetId)?.add(consumerId)
      }
    }
  }
  return [...unique.values()]
    .map((entry) => ({
      ...entry,
      publicTypeConsumerIds: [...(consumersById.get(entry.id) ?? [])].sort(),
    }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

interface SourceAnchorSpec {
  readonly file: string
  readonly symbol: string
  readonly sourceToken: string
}

interface SourceAnchor extends SourceAnchorSpec {
  readonly ownerEntryId: string
}

interface GovernedFieldSurface {
  readonly id: string
  readonly fieldPath: string
  readonly purpose: string
  readonly dataClass: 'confidential' | 'metadata'
  readonly owner: SourceAnchor
  readonly writers: readonly SourceAnchor[]
  readonly consumers: readonly SourceAnchor[]
  readonly rollback: string
}

const INTERNAL_CATALOG_VISIBILITY_WRITERS: readonly SourceAnchorSpec[] = [
  {
    // RFC-359 W1-T3：agent / script 动作的宿主任务启动合一；RFC-419 起动作与数字员工两个启动适配都在
    // infrastructure/hostTaskLaunch.ts 里写 catalogVisibility: 'internal'。
    file: 'packages/backend/src/modules/task-execution/infrastructure/hostTaskLaunch.ts',
    symbol: '$file',
    sourceToken: "catalogVisibility: 'internal'",
  },
  {
    // RFC-494: the development employee type package's contracts moved out of composition into development-automation's application layer.
    file: 'packages/backend/src/modules/development-automation/application/employeeTypePackage.ts',
    symbol: '$file',
    sourceToken: "catalogVisibility: 'internal'",
  },
]

function buildGovernedFieldSurfaces(allUnits: readonly SourceUnit[]): GovernedFieldSurface[] {
  const byPath = new Map(allUnits.map((unit) => [unit.path, unit]))
  const anchor = (spec: SourceAnchorSpec): SourceAnchor => {
    const unit = byPath.get(spec.file)
    if (unit === undefined || !unit.text.includes(spec.sourceToken)) {
      throw new Error(`missing governed field anchor: ${spec.file}#${spec.sourceToken}`)
    }
    return { ...spec, ownerEntryId: ownerEntryId(spec.file, spec.symbol) }
  }
  // RFC-395: committed reports select anchors from their own immutable corpus.
  // A pre-contribution commit still owns its declarations in db/schema.ts.
  const schemaAnchor = (
    spec: SourceAnchorSpec,
    legacySymbol: string,
    legacyToken: string,
  ): SourceAnchor =>
    anchor(
      byPath.has(spec.file)
        ? spec
        : {
            file: 'packages/backend/src/db/schema.ts',
            symbol: legacySymbol,
            sourceToken: legacyToken,
          },
    )
  const internalWriters = INTERNAL_CATALOG_VISIBILITY_WRITERS.map(anchor)
  return [
    {
      id: 'field:shared.TaskCatalogVisibility',
      fieldPath: 'TaskCatalogVisibility',
      purpose: 'Closed public/internal catalog-membership vocabulary; it is not an ACL grant.',
      dataClass: 'metadata',
      owner: anchor({
        file: 'packages/shared/src/taskOperations.ts',
        symbol: 'TaskCatalogVisibility',
        sourceToken: 'export type TaskCatalogVisibility',
      }),
      writers: [],
      consumers: [
        schemaAnchor(
          {
            file: 'packages/backend/src/modules/task-execution/infrastructure/persistence/schema.ts',
            symbol: 'tasksDefinition',
            sourceToken: 'catalogVisibility:',
          },
          'tasks',
          "catalogVisibility: text('catalog_visibility'",
        ),
        anchor({
          file: 'packages/backend/src/modules/task-execution/application/launch/rootTaskLaunch.ts',
          symbol: 'RootTaskLaunchRequest',
          sourceToken: 'readonly catalogVisibility?: TaskCatalogVisibility',
        }),
      ],
      rollback: 'Keep the closed vocabulary and persisted values; disable only new readers.',
    },
    {
      id: 'field:tasks.catalog_visibility',
      fieldPath: 'tasks.catalog_visibility',
      purpose:
        'TaskExecution-owned catalog membership; roots default public and children inherit the persisted parent value.',
      dataClass: 'metadata',
      owner: schemaAnchor(
        {
          file: 'packages/backend/src/modules/task-execution/infrastructure/persistence/schema.ts',
          symbol: 'tasksDefinition',
          sourceToken: 'catalogVisibility:',
        },
        'tasks',
        "catalogVisibility: text('catalog_visibility'",
      ),
      writers: [
        anchor({
          // RFC-695: the child launch moved to application with its function name.
          file: 'packages/backend/src/modules/task-execution/application/launch/childTaskLaunch.ts',
          symbol: 'launchPreparedChild',
          sourceToken: 'catalogVisibility: parent.catalogVisibility',
        }),
        ...internalWriters,
      ],
      consumers: [
        anchor({
          // RFC-357：目录源的适配收成两个 provider 共用的一份，`catalogVisibility: 'public'`
          // 这条边界随之只在那里出现一次。
          file: 'packages/backend/src/modules/task-execution/infrastructure/taskExecutionCatalogSources.ts',
          symbol: 'source',
          sourceToken: "catalogVisibility: 'public'",
        }),
        anchor({
          file: 'packages/backend/src/modules/task-execution/infrastructure/taskListPage/filters.ts',
          symbol: '$file',
          sourceToken: "col('catalog_visibility')",
        }),
        anchor({
          // RFC-588: the task routes moved into task-execution's inbound layer.
          file: 'packages/backend/src/modules/task-execution/inbound/http/taskRoutes.ts',
          symbol: '$file',
          sourceToken: "catalogVisibility: 'public'",
        }),
        anchor({
          // RFC-359 W4-B1：总览计数一份实现，两个 provider 共用。
          file: 'packages/backend/src/modules/task-execution/infrastructure/taskOverviewQuery.ts',
          symbol: 'createTaskOverviewQuery',
          sourceToken: "eq(tasks.catalogVisibility, 'public')",
        }),
      ],
      rollback: 'Stop new internal callers; retain the column, root default and child inheritance.',
    },
    {
      id: 'field:RootTaskLaunchRequest.internal.catalogVisibility',
      fieldPath: 'RootTaskLaunchRequest.internal.catalogVisibility',
      purpose: 'Trusted internal launch projection into the TaskExecution-owned membership field.',
      dataClass: 'metadata',
      owner: anchor({
        file: 'packages/backend/src/modules/task-execution/application/launch/rootTaskLaunch.ts',
        symbol: 'RootTaskLaunchRequest',
        sourceToken: 'readonly catalogVisibility?: TaskCatalogVisibility',
      }),
      writers: internalWriters,
      consumers: [
        anchor({
          file: 'packages/backend/src/modules/task-execution/infrastructure/rootTaskAdmission.ts',
          symbol: 'createRootTaskAdmission',
          sourceToken: "catalogVisibility: input.internal?.catalogVisibility ?? 'public'",
        }),
      ],
      rollback:
        'Stop passing the internal projection; preserve persisted membership on existing rows.',
    },
    {
      id: 'field:tasks.digital_employee_case_id',
      fieldPath: 'tasks.digital_employee_case_id',
      purpose:
        'TaskExecution-owned immutable provenance ref used to locate an actor-filtered DigitalEmployee projection.',
      dataClass: 'confidential',
      owner: schemaAnchor(
        {
          file: 'packages/backend/src/modules/task-execution/infrastructure/persistence/schema.ts',
          symbol: 'tasksDefinition',
          sourceToken: 'digitalEmployeeCaseId:',
        },
        'tasks',
        "digitalEmployeeCaseId: text('digital_employee_case_id')",
      ),
      writers: [
        anchor({
          file: 'packages/backend/src/modules/task-execution/infrastructure/rootTaskAdmission.ts',
          symbol: 'createRootTaskAdmission',
          sourceToken:
            'digitalEmployeeCaseId: input.internal?.digitalEmployeeLaunch?.caseId ?? null',
        }),
      ],
      consumers: [
        anchor({
          // RFC-395 II-a A7: choose the row projector from this immutable corpus.
          file: byPath.has(
            'packages/backend/src/modules/task-execution/infrastructure/taskDetailQueries.ts',
          )
            ? 'packages/backend/src/modules/task-execution/infrastructure/taskDetailQueries.ts'
            : 'packages/backend/src/services/task.ts',
          symbol: 'rowToTask',
          sourceToken: 'digitalEmployeeCaseId: row.digitalEmployeeCaseId ?? null',
        }),
        anchor({
          file: 'packages/frontend/src/routes/tasks.detail.tsx',
          symbol: '$file',
          sourceToken: 'tk.digitalEmployeeCaseId',
        }),
        anchor({
          file: 'packages/frontend/src/components/tasks/TaskDigitalEmployeeSourceLink.tsx',
          symbol: 'TaskDigitalEmployeeSourceLink',
          sourceToken: '/api/employee-cases/',
        }),
      ],
      rollback:
        'Disable the link reader; never delete or rewrite already persisted provenance refs.',
    },
    {
      id: 'field:employee_cases.name',
      fieldPath: 'employee_cases.name',
      purpose: 'DigitalEmployee-owned operator task name projected out as taskName.',
      dataClass: 'confidential',
      owner: schemaAnchor(
        {
          file: 'packages/backend/src/modules/digital-employee/infrastructure/persistence/schema.ts',
          symbol: 'employeeCasesDefinition',
          sourceToken: 'name:',
        },
        'employeeCases',
        "name: text('name').notNull().default('')",
      ),
      writers: [
        anchor({
          file: 'packages/backend/src/modules/digital-employee/infrastructure/runtimeStore.ts',
          symbol: 'createRuntimePersistence',
          sourceToken: 'name: input.caseRecord.name',
        }),
      ],
      consumers: [
        anchor({
          file: 'packages/backend/src/modules/digital-employee/application/runtimeService.ts',
          symbol: 'DigitalEmployeeRuntimeService',
          sourceToken: 'taskName: caseRecord.name',
        }),
      ],
      rollback:
        'Disable the projection reader; retain the DigitalEmployee-owned value and single writer.',
    },
  ]
}

interface RequiredPortEntry {
  readonly id: string
  readonly context: string
  readonly symbol: string
  readonly ownerEntryId: string
  readonly consumerOwnerEntryIds: readonly string[]
  readonly providerAdapters: readonly {
    readonly edgeId: string
    readonly ownerEntryId: string
    readonly context: string
    readonly file: string
  }[]
  readonly compositionFiles: readonly string[]
  readonly compositionOwnerEntryIds: readonly string[]
  readonly status: 'active' | 'declared-debt'
  readonly removeAfterWave: string | null
}

function buildRequiredPorts(
  backend: readonly SourceUnit[],
  allUnits: readonly SourceUnit[],
  observedEdges: readonly ObservedContextEdge[],
): RequiredPortEntry[] {
  const out: RequiredPortEntry[] = []
  const allImports = backend.flatMap((unit) =>
    symbolImports(unit, allUnits).map((item) => ({ ...item, unit })),
  )
  for (const unit of backend) {
    const location = requiredPortLocation(unit.path)
    if (location === null) continue
    for (const item of topLevelNamedNodes(unit).filter(
      (node) => node.exported && /(?:Port|Participant|Source)(?:V\d+)?$/.test(node.name),
    )) {
      const uses = allImports.filter(
        (entry) => entry.toFile === unit.path && entry.importedName === item.name,
      )
      const consumers = uses
        .filter((entry) => {
          const from = moduleLocation(entry.fromFile)
          if (from?.context !== location.context) return false
          if (location.context !== 'system-operations') return true
          return from.rest.startsWith('application/') && !from.rest.startsWith('application/ports/')
        })
        .map((entry) => ownerEntryId(entry.fromFile, '$file'))
        .sort()
      const providerAdapters = observedEdges
        .filter(
          (edge) =>
            edge.toFile === unit.path &&
            edge.targetSymbol === item.name &&
            edge.role === 'required-implementation',
        )
        .map((edge) => ({
          edgeId: edge.id,
          ownerEntryId: edge.fromOwnerEntryId,
          context: edge.fromContext,
          file: edge.fromFile,
        }))
        .sort((left, right) => left.edgeId.localeCompare(right.edgeId))
      const compositionFiles = uses
        .filter((entry) => moduleLocation(entry.fromFile)?.rest === 'composition')
        .map((entry) => entry.fromFile)
        .sort()
      const active =
        consumers.length > 0 && providerAdapters.length > 0 && compositionFiles.length === 1
      out.push({
        id: `required:${location.context}:${item.name}`,
        context: location.context,
        symbol: item.name,
        ownerEntryId: ownerEntryId(unit.path, item.name),
        consumerOwnerEntryIds: consumers,
        providerAdapters,
        compositionFiles,
        compositionOwnerEntryIds: compositionFiles.map((file) => ownerEntryId(file, '$file')),
        status: active ? 'active' : 'declared-debt',
        removeAfterWave: active
          ? null
          : location.context === 'development-automation'
            ? CLOSED_WAVE_SUCCESSOR
            : location.context === 'system-operations'
              ? 'W4-E7'
              : location.context === 'task-execution'
                ? 'W4-E1/W5'
                : 'W4-E9',
      })
    }
  }

  const reconciler = backend.find((unit) =>
    unit.path.endsWith('modules/development-automation/application/ports/reconcilerPorts.ts'),
  )
  if (reconciler !== undefined) {
    const aggregate = topLevelNamedNodes(reconciler).find((item) => item.name === 'ReconcilerPorts')
    if (aggregate !== undefined) {
      out.push({
        id: 'required:development-automation:ReconcilerPorts-legacy-aggregate',
        context: 'development-automation',
        symbol: 'ReconcilerPorts',
        ownerEntryId: ownerEntryId(reconciler.path, 'ReconcilerPorts'),
        consumerOwnerEntryIds: [],
        providerAdapters: [],
        compositionFiles: ['packages/backend/src/modules/development-automation/composition.ts'],
        compositionOwnerEntryIds: [
          ownerEntryId(
            'packages/backend/src/modules/development-automation/composition.ts',
            '$file',
          ),
        ],
        status: 'declared-debt',
        removeAfterWave: CLOSED_WAVE_SUCCESSOR,
      })
    }
  }
  return out.sort((left, right) => left.id.localeCompare(right.id))
}

const MUTATION_NAME =
  /^(?:add|admit|apply|archive|attach|cancel|claim|commit|confirm|create|delete|deliver|disable|enable|execute|handoff|launch|move|open|patch|promote|publish|reject|remove|rename|resume|retry|restore|revoke|run|save|seal|set|stage|start|stop|submit|sync|terminate|transition|unarchive|update|upsert)/i

interface ControlEvidence {
  readonly authority: 'effect' | 'internal-family' | 'none-observed' | 'request' | 'system'
  readonly authorization: boolean
  readonly transaction: boolean
  readonly fenceOrOcc: boolean
  readonly audit: boolean
  readonly event: boolean
}

function controls(text: string): ControlEvidence {
  const authority =
    /RequestAuthority|DelegatedAuthority|DirectOperationContext|AuthorizationSubjectRef/.test(text)
      ? 'request'
      : /EffectCapability|OwnershipToken|CurrentAuthorityInTx|SystemEffect/.test(text)
        ? 'effect'
        : /SystemActor|background|recovery|bootstrap/i.test(text)
          ? 'system'
          : /Capability|Claim|Epoch/.test(text)
            ? 'internal-family'
            : 'none-observed'
  return {
    authority,
    authorization:
      /authorize|permission|can[A-Z]|require[A-Z]|assert.*(?:owner|edit|permission)|visible|access/i.test(
        text,
      ),
    transaction: /\btransaction\b|\bdbTx(?:Sync)?\b|\btx\b/.test(text),
    fenceOrOcc:
      /\bCAS\b|compare-and-swap|expectedRevision|revision|stale|conflict|epoch|fence|claim/i.test(
        text,
      ),
    audit: /audit|observability|record.*(?:attempt|decision)|ledger/i.test(text),
    event: /event|emit|publish|outbox|invalidate/i.test(text),
  }
}

function missingControlNames(evidence: ControlEvidence): string[] {
  return [
    ...(evidence.authority === 'none-observed' ? ['authority'] : []),
    ...Object.entries(evidence)
      .filter(([name, present]) => name !== 'authority' && present === false)
      .map(([name]) => name),
  ].sort()
}

interface MutationEntry {
  readonly id: string
  readonly file: string
  readonly symbol: string
  readonly ownerEntryId: string
  readonly targetContext: TargetOwner
  readonly targetLayer: string
  readonly controls: ControlEvidence
  readonly missingControls: readonly string[]
  readonly finalCriterion: string
}

function buildMutationEntries(backend: readonly SourceUnit[]): MutationEntry[] {
  const out: MutationEntry[] = []
  for (const unit of backend) {
    const namedNodes = topLevelNamedNodes(unit)
    for (const item of namedNodes) {
      if (!MUTATION_NAME.test(item.name)) continue
      if (
        ts.isFunctionDeclaration(item.node) &&
        item.node.body === undefined &&
        namedNodes.some(
          (candidate) =>
            candidate.name === item.name &&
            ts.isFunctionDeclaration(candidate.node) &&
            candidate.node.body !== undefined,
        )
      ) {
        continue
      }
      const text = item.node.getText(unit.source)
      const evidence = controls(text)
      const missingControls = missingControlNames(evidence)
      out.push({
        id: `mutation:${unit.path}#${item.name}`,
        file: unit.path,
        symbol: item.name,
        ownerEntryId: ownerEntryId(unit.path, item.name),
        targetContext: targetContextFor(unit.path),
        targetLayer: targetLayerFor(unit.path, item.name),
        controls: evidence,
        missingControls,
        finalCriterion: missingControls.length === 0 ? 'controls-complete' : 'W3/W4 owner cutover',
      })
    }

    if (!/\/(?:routes|mcp|ws)\//.test(unit.path)) continue
    const stableSite = siteRecorder(unit.path)
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['delete', 'patch', 'post', 'put'].includes(node.expression.name.text)
      ) {
        const symbol = enclosingSymbol(node)
        const id = stableSite(node, `$http:${node.expression.name.text}`)
        const text = node.getText(unit.source)
        const evidence = controls(text)
        out.push({
          id,
          file: unit.path,
          symbol,
          ownerEntryId: ownerEntryId(unit.path, '$file'),
          targetContext: targetContextFor(unit.path),
          targetLayer: 'inbound',
          controls: evidence,
          missingControls: missingControlNames(evidence),
          finalCriterion: 'W4 transport-to-application cutover',
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return out.sort((left, right) => left.id.localeCompare(right.id))
}

interface NodeRunInsertSite {
  readonly id: string
  readonly file: string
  readonly line: number
  readonly symbol: string
  readonly ownerEntryId: string
  readonly status: 'canonical-writer' | 'reviewed-dispatch-exception' | 'unreviewed'
  readonly removeAfterWave: 'W2/W7' | null
  readonly guard: 'rfc098-node-run-mint-grep-guard'
}

const CANONICAL_NODE_RUN_INSERT_FILES = new Set([
  'packages/backend/src/modules/task-execution/infrastructure/nodeRunMintParticipant.ts',
])

export function buildNodeRunInsertSites(backend: readonly SourceUnit[]): NodeRunInsertSite[] {
  const out: NodeRunInsertSite[] = []
  for (const unit of backend) {
    const lines = unit.text.split('\n')
    const stableSite = siteRecorder(unit.path)
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ((ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'insert' &&
          tableMember(node.arguments[0], 'nodeRuns')) ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === 'insertOne' &&
            tableMember(node.arguments[1], 'nodeRuns')))
      ) {
        const line = unit.source.getLineAndCharacterOfPosition(node.getStart()).line + 1
        const owner = enclosingTopLevelSymbol(unit, node)
        const symbol = owner?.name ?? '$file'
        const nearby = lines.slice(Math.max(0, line - 6), line).join('\n')
        const status = CANONICAL_NODE_RUN_INSERT_FILES.has(unit.path)
          ? 'canonical-writer'
          : /rfc098-allow-direct-node-run-insert/.test(nearby)
            ? 'reviewed-dispatch-exception'
            : 'unreviewed'
        out.push({
          id: stableSite(node, 'nodeRuns.insert'),
          file: unit.path,
          line,
          symbol,
          ownerEntryId: ownerEntryId(unit.path, symbol),
          status,
          removeAfterWave: status === 'canonical-writer' ? null : 'W2/W7',
          guard: 'rfc098-node-run-mint-grep-guard',
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
  }
  return out.sort((left, right) => left.id.localeCompare(right.id))
}

function enclosingTopLevelSymbol(unit: SourceUnit, node: ts.Node): NamedNode | null {
  const containing = topLevelNamedNodes(unit)
    .filter(
      (item) =>
        item.node.getStart(unit.source) <= node.getStart(unit.source) && item.node.end >= node.end,
    )
    .sort(
      (left, right) =>
        left.node.end -
        left.node.getStart(unit.source) -
        (right.node.end - right.node.getStart(unit.source)),
    )
  return containing[0] ?? null
}

interface FacadeEntry {
  readonly id: string
  readonly file: string
  readonly ownerEntryId: string
  readonly targetContext: TargetOwner
  readonly targetLayer: string
  readonly status: 'legacy-implementation' | 'thin-facade'
  readonly boundaryEdgeIds: readonly string[]
  readonly exportedSymbols: readonly string[]
  readonly removeAfterWave: string
}

function buildFacades(
  backend: readonly SourceUnit[],
  observedEdges: readonly ObservedContextEdge[],
): FacadeEntry[] {
  const edgeIdsByFile = new Map<string, Set<string>>()
  const indexEdge = (file: string, id: string): void => {
    let set = edgeIdsByFile.get(file)
    if (set === undefined) {
      set = new Set<string>()
      edgeIdsByFile.set(file, set)
    }
    set.add(id)
  }
  for (const edge of observedEdges) {
    indexEdge(edge.fromFile, edge.id)
    indexEdge(edge.toFile, edge.id)
  }
  return backend
    .filter((unit) => unit.path.startsWith(`${BACKEND_PREFIX}services/`))
    .map((unit) => {
      const thinFacade =
        topLevelNamedNodes(unit).length === 0 &&
        unit.source.statements.every(
          (statement) => ts.isExportDeclaration(statement) || ts.isEmptyStatement(statement),
        )
      const boundaryEdgeIds = [...(edgeIdsByFile.get(unit.path) ?? [])].sort()
      return {
        id: `facade:${unit.path}`,
        file: unit.path,
        ownerEntryId: ownerEntryId(unit.path, '$file'),
        targetContext: targetContextFor(unit.path),
        targetLayer: targetLayerFor(unit.path, '$file'),
        status: thinFacade ? ('thin-facade' as const) : ('legacy-implementation' as const),
        boundaryEdgeIds,
        exportedSymbols: topLevelNamedNodes(unit)
          .filter((entry) => entry.exported)
          .map((entry) => entry.name)
          .sort(),
        removeAfterWave: targetRemoveAfterWaveFor(unit.path, '$file'),
      }
    })
    .sort((left, right) => left.id.localeCompare(right.id))
}

export interface ArchitectureSource {
  readonly sourceSha: string
  readonly sourceTime: string
  readonly units: readonly SourceUnit[]
  /** What reads backend exports besides the product itself: the scripts, the end-to-end tests, the system mocks (RFC-735). */
  readonly readers: readonly SourceUnit[]
  /** The backend's own tests and fixtures, as text: the report counts how far they reach (RFC-735). */
  readonly testFiles: readonly { readonly path: string; readonly text: string }[]
  readonly architectureFiles: readonly string[]
  readonly readText: (path: string) => string | undefined
}
export function workspaceExports(text: string): Record<string, string> {
  const value = JSON.parse(text) as {
    exports?: Record<string, string | { default?: string; import?: string; types?: string }>
  }
  return Object.fromEntries(
    Object.entries(value.exports ?? {}).flatMap(([key, target]) => {
      const path =
        typeof target === 'string' ? target : (target.import ?? target.default ?? target.types)
      return path === undefined ? [] : [[key, path]]
    }),
  )
}
export function binaryEntries(buildText: string): string[] {
  const unit = sourceUnit('scripts/build-binary.ts', buildText),
    entries: string[] = []
  walk(unit.source, (node) => {
    if (
      !ts.isVariableDeclaration(node) ||
      !ts.isIdentifier(node.name) ||
      node.initializer === undefined ||
      ![
        'mainEntry',
        'managedProcessLauncherEntry',
        'gitCredentialHelperEntry',
        'WORKER_ENTRIES',
      ].includes(node.name.text)
    )
      return
    walk(node.initializer, (call) => {
      if (
        !ts.isCallExpression(call) ||
        calleeName(call.expression) !== 'join' ||
        call.arguments[0]?.getText(unit.source) !== 'backendSrc'
      )
        return
      const parts = call.arguments.slice(1).map(literal)
      if (parts.some((part) => part === null)) throw new Error('non-literal binary entry')
      entries.push(BACKEND_PREFIX + parts.join('/'))
    })
  })
  // Embedded .mjs assets are data in the binary, not entries of this process; the reachability gate takes them
  // from `PROCESS_LOADED_ASSETS` (RFC-733).
  if (!entries.includes(BACKEND_PREFIX + 'main.ts')) throw new Error('binary main entry is missing')
  return unique(entries)
}
export interface KnownViolationRecord {
  readonly rule: string
  readonly from: string
  readonly to: string
  readonly why: string
  readonly removeWhen: string
  readonly removeWave?: string
}
export function parseKnownViolations(text: string): KnownViolationRecord[] {
  const unit = sourceUnit('scripts/depcheck.ts', text)
  const resolving = new Set<string>()
  const resolveName = (name: string): unknown => {
    if (resolving.has(name)) throw new Error(`cyclic data declaration: ${name}`)
    resolving.add(name)
    const value = dataLiteral(declarationInitializer(unit, name), resolveName)
    resolving.delete(name)
    return value
  }
  const parsed = resolveName('KNOWN_VIOLATIONS')
  if (!Array.isArray(parsed)) throw new Error('KNOWN_VIOLATIONS is not a literal array')
  for (const item of parsed)
    if (
      item === null ||
      typeof item !== 'object' ||
      !['rule', 'from', 'to', 'why', 'removeWhen'].every((key) => typeof item[key] === 'string')
    )
      throw new Error('invalid KNOWN_VIOLATIONS entry')
  return parsed as KnownViolationRecord[]
}
export interface DefinitionSite {
  readonly id: string
  readonly file: string
  readonly symbol: string
  readonly kind: string
}
function bootstrapFile(path: string): boolean {
  return (
    (BOOTSTRAP_FILES as readonly string[]).includes(path) ||
    /\/bootstrap\/|\/cli\//.test(path) ||
    // RFC-673 (implementation gate): only the process entry point, anchored. A bare suffix skipped files of the folders
    // the S18 exit gate covers (`server.ts` was the second entry until RFC-734).
    /^packages\/backend\/src\/main\.ts$/.test(path)
  )
}
/**
 * RFC-294 design §3 rule 5: route and operation registration is not a mutable singleton setter. RFC-673 names the
 * registered registries once; the platform reset-hook rule reads the same list. RFC-640: the route registry moved
 * into platform/http; the old path stays so the report still runs on old revisions.
 */
export const SINGLETON_REGISTRY_FILES = [
  'packages/backend/src/routes/registry.ts',
  'packages/backend/src/platform/http/routeRegistry.ts',
  'packages/backend/src/platform/operations/catalog.ts',
] as const
/** Registration entry points outside the registry files are not state mutators either (rule 5). */
const REGISTRATION_ENTRY_POINT = /^register(?:Route|Operation|BoundOperation)/
// RFC-673 (RFC-294 S18 step 4): what the census counts as a write to module state.
/** Calls that change a built-in container (Map / Set / WeakMap / WeakSet / array), whatever holds it. */
const CONTAINER_MUTATORS = new Set([
  'set',
  'add',
  'delete',
  'clear',
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
])
/**
 * Lifecycle calls that change the receiver whatever its class (RFC-294 review-2026-12-06 F29: `broadcaster.reset()` on a loop
 * variable over module state was the shape the RFC-546 census could not see).
 */
const LIFECYCLE_MUTATORS = new Set([
  'reset',
  'close',
  'dispose',
  'stop',
  'abort',
  'cancel',
  'release',
  'resize',
  'destroy',
  'terminate',
  'kill',
])
/** Reads that hand out an element the container keeps; writing through the element writes the container. */
const ELEMENT_READS = new Set(['get', 'at', 'find', 'findLast'])
const OBJECT_WRITERS = new Set([
  'Object.assign',
  'Object.defineProperty',
  'Object.defineProperties',
  'Object.setPrototypeOf',
  'Reflect.set',
  'Reflect.defineProperty',
  'Reflect.deleteProperty',
])
/** Callbacks whose first parameter is an element of the receiver. */
const ITERATION_CALLBACKS = new Set([
  'forEach',
  'map',
  'flatMap',
  'filter',
  'some',
  'every',
  'find',
  'findLast',
])
const ITERATION_VIEWS = new Set(['values', 'entries', 'keys'])
const ITERATION_COPIES = new Set(['Array.from', 'Object.values', 'Object.entries'])
type FunctionScope =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration
function isFunctionScope(node: ts.Node): node is FunctionScope {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  )
}
function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node)
    ? (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false)
    : false
}
function peel(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  )
    node = node.expression
  return node
}
/**
 * The value under `Object.freeze(…)` (and the wrappers `peel` strips): a factory returning a frozen object literal still
 * hands out an instance whose members write its closure (RFC-294 2026-12-16 review F49 / R40 — the census used to miss it).
 */
function unfreeze(node: ts.Expression): ts.Expression {
  let current = peel(node)
  while (
    ts.isCallExpression(current) &&
    current.arguments.length === 1 &&
    ts.isPropertyAccessExpression(current.expression) &&
    ts.isIdentifier(current.expression.expression) &&
    current.expression.expression.text === 'Object' &&
    current.expression.name.text === 'freeze'
  )
    current = peel(current.arguments[0]!)
  return current
}
/** The expression an access chain starts from, and the member read straight off it. */
function accessRoot(node: ts.Expression): { root: ts.Expression; member: string | null } {
  let current = peel(node),
    member: string | null = null
  for (;;) {
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      member = ts.isPropertyAccessExpression(current)
        ? current.name.text
        : literal(current.argumentExpression)
      current = peel(current.expression)
    } else if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      ELEMENT_READS.has(current.expression.name.text)
    ) {
      member = null
      current = peel(current.expression.expression)
    } else return { root: current, member }
  }
}
interface WriteSite {
  readonly target: ts.Expression
  /** The binding itself is assigned (`x = …`, `x++`), not its contents. */
  readonly rebinding: boolean
  /** A method call that the receiver's own class or factory decides about. */
  readonly method?: string
}
function writeSite(node: ts.Node): WriteSite | null {
  const assigned = (target: ts.Expression): WriteSite | null => {
    const peeled = peel(target)
    if (ts.isIdentifier(peeled)) return { target: peeled, rebinding: true }
    return ts.isPropertyAccessExpression(peeled) || ts.isElementAccessExpression(peeled)
      ? { target: peeled, rebinding: false }
      : null
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  )
    return assigned(node.left)
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken ||
      node.operator === ts.SyntaxKind.MinusMinusToken)
  )
    return assigned(node.operand)
  if (ts.isDeleteExpression(node)) return { target: node.expression, rebinding: false }
  if (!ts.isCallExpression(node)) return null
  const callee = peel(node.expression)
  if (!ts.isPropertyAccessExpression(callee)) return null
  if (OBJECT_WRITERS.has(calleeName(callee)))
    return node.arguments[0] === undefined ? null : { target: node.arguments[0], rebinding: false }
  return CONTAINER_MUTATORS.has(callee.name.text) || LIFECYCLE_MUTATORS.has(callee.name.text)
    ? { target: callee.expression, rebinding: false }
    : { target: callee.expression, rebinding: false, method: callee.name.text }
}
const scopeTables = new WeakMap<ts.Node, ReadonlyMap<string, ts.Node>>()
function declareNames(table: Map<string, ts.Node>, name: ts.BindingName, declaration: ts.Node) {
  for (const each of bindingNames(name)) table.set(each, declaration)
}
function hoistedVars(node: ts.Node, table: Map<string, ts.Node>): void {
  ts.forEachChild(node, (child) => {
    if (isFunctionScope(child) || ts.isClassLike(child)) return
    if (ts.isVariableDeclarationList(child) && (child.flags & ts.NodeFlags.BlockScoped) === 0)
      for (const declaration of child.declarations)
        declareNames(table, declaration.name, declaration)
    hoistedVars(child, table)
  })
}
/** The names a node brings into scope: block declarations, hoisted `var`, parameters, loop variables, imports. */
function scopeTable(scope: ts.Node): ReadonlyMap<string, ts.Node> {
  const cached = scopeTables.get(scope)
  if (cached !== undefined) return cached
  const table = new Map<string, ts.Node>()
  if (isFunctionScope(scope)) {
    for (const parameter of scope.parameters) declareNames(table, parameter.name, parameter)
    if (ts.isFunctionExpression(scope) && scope.name !== undefined)
      table.set(scope.name.text, scope)
    if (scope.body !== undefined) hoistedVars(scope.body, table)
  } else if (
    ts.isSourceFile(scope) ||
    ts.isBlock(scope) ||
    ts.isModuleBlock(scope) ||
    ts.isCaseBlock(scope)
  ) {
    const statements = ts.isCaseBlock(scope)
      ? scope.clauses.flatMap((clause) => [...clause.statements])
      : scope.statements
    for (const statement of statements) {
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations)
          declareNames(table, declaration.name, declaration)
      else if (
        (ts.isFunctionDeclaration(statement) ||
          ts.isClassDeclaration(statement) ||
          ts.isEnumDeclaration(statement)) &&
        statement.name !== undefined
      )
        table.set(statement.name.text, statement)
      else if (ts.isImportDeclaration(statement) && statement.importClause !== undefined) {
        const clause = statement.importClause,
          named = clause.namedBindings
        if (clause.name !== undefined) table.set(clause.name.text, clause)
        if (named !== undefined && ts.isNamespaceImport(named)) table.set(named.name.text, named)
        else if (named !== undefined)
          for (const element of named.elements) table.set(element.name.text, element)
      } else if (ts.isImportEqualsDeclaration(statement)) table.set(statement.name.text, statement)
    }
  } else if (
    (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) &&
    scope.initializer !== undefined &&
    ts.isVariableDeclarationList(scope.initializer)
  ) {
    for (const declaration of scope.initializer.declarations)
      declareNames(table, declaration.name, declaration)
  } else if (ts.isCatchClause(scope) && scope.variableDeclaration !== undefined)
    declareNames(table, scope.variableDeclaration.name, scope.variableDeclaration)
  else if (ts.isClassExpression(scope) && scope.name !== undefined)
    table.set(scope.name.text, scope)
  scopeTables.set(scope, table)
  return table
}
/** The declaration an identifier refers to by lexical scope; null for globals. */
function declarationOf(identifier: ts.Identifier): ts.Node | null {
  for (let cursor: ts.Node | undefined = identifier.parent; cursor; cursor = cursor.parent) {
    const declaration = scopeTable(cursor).get(identifier.text)
    if (declaration !== undefined) return declaration
  }
  return null
}
function isTopLevelDeclaration(declaration: ts.Node): boolean {
  if (ts.isVariableDeclaration(declaration))
    return (
      ts.isVariableStatement(declaration.parent.parent) &&
      ts.isSourceFile(declaration.parent.parent.parent)
    )
  return (
    (ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration)) &&
    ts.isSourceFile(declaration.parent)
  )
}
function isImportBinding(declaration: ts.Node): boolean {
  return (
    ts.isImportSpecifier(declaration) ||
    ts.isImportClause(declaration) ||
    ts.isNamespaceImport(declaration)
  )
}
/** The collection a `for … of` or an iteration callback walks, peeled of views and copies. */
function iterated(node: ts.Expression): ts.Expression {
  let current = peel(node)
  for (;;) {
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      ITERATION_VIEWS.has(current.expression.name.text) &&
      current.arguments.length === 0
    )
      current = peel(current.expression.expression)
    else if (
      ts.isCallExpression(current) &&
      ITERATION_COPIES.has(calleeName(current.expression)) &&
      current.arguments[0] !== undefined
    )
      current = peel(current.arguments[0])
    else if (
      ts.isArrayLiteralExpression(current) &&
      current.elements.length === 1 &&
      ts.isSpreadElement(current.elements[0]!)
    )
      current = peel(current.elements[0].expression)
    else return current
  }
}
/** The values a local may alias: both branches of `?:`, both sides of `??` / `||` / `&&`. */
function aliasSources(node: ts.Expression): ts.Expression[] {
  const value = peel(node)
  if (ts.isConditionalExpression(value))
    return [...aliasSources(value.whenTrue), ...aliasSources(value.whenFalse)]
  if (
    ts.isBinaryExpression(value) &&
    (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      value.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
  )
    return [...aliasSources(value.left), ...aliasSources(value.right)]
  return [value]
}
interface Owner {
  /** `this`, a top-level declaration, an import binding, or a local that holds its own value. */
  readonly node: ts.Node
  /** The name the chain ends at (for destructured and namespace bindings). */
  readonly name: string | null
  readonly member: string | null
}
/**
 * Where the value a write lands on may be held. Local aliases (`const a = B`, `B.x`, `B.get(k)`, destructuring, either
 * branch of `?:` / `??` / `||` / `&&`), `for … of` variables and the first parameter of an iteration callback are followed
 * to what they read; a local that holds its own value is its own owner.
 */
function ownersOf(node: ts.Expression, depth = 0): Owner[] {
  const { root, member } = accessRoot(node)
  if (root.kind === ts.SyntaxKind.ThisKeyword) return [{ node: root, name: null, member }]
  if (!ts.isIdentifier(root) || depth > 8) return []
  const declaration = declarationOf(root)
  if (declaration === null) return []
  const own: Owner[] = [{ node: declaration, name: root.text, member }]
  if (isImportBinding(declaration)) return own
  const followed = (sources: readonly ts.Expression[]): Owner[] => {
    const found = sources.flatMap((source) => ownersOf(source, depth + 1))
    return found.length > 0 ? found : own
  }
  if (isTopLevelDeclaration(declaration)) {
    // A top-level alias (`const scope = self`, `const t = imported.table`) holds no state of its own: writes land on
    // what it reads (nothing for a global, the imported binding across files).
    const initializer = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined
    const value = initializer === undefined ? undefined : accessRoot(initializer).root
    if (initializer === undefined || value === undefined || !ts.isIdentifier(value)) return own
    return declarationOf(value) === null ? [] : ownersOf(initializer, depth + 1)
  }
  if (ts.isVariableDeclaration(declaration)) {
    const loop = declaration.parent.parent
    if (ts.isForOfStatement(loop)) return followed([iterated(loop.expression)])
    if (declaration.initializer === undefined) return own
    return followed(
      aliasSources(declaration.initializer).filter((source) => {
        const reached = accessRoot(source).root
        return ts.isIdentifier(reached) || reached.kind === ts.SyntaxKind.ThisKeyword
      }),
    )
  }
  if (ts.isParameter(declaration)) {
    const callback = declaration.parent,
      call = callback.parent
    if (
      (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
      callback.parameters[0] === declaration &&
      ts.isCallExpression(call) &&
      call.arguments[0] === callback &&
      ts.isPropertyAccessExpression(call.expression) &&
      ITERATION_CALLBACKS.has(call.expression.name.text)
    )
      return followed([iterated(call.expression.expression)])
  }
  return own
}
function immediatelyInvoked(node: ts.Node): boolean {
  if (!ts.isFunctionExpression(node) && !ts.isArrowFunction(node)) return false
  let cursor: ts.Node = node
  while (ts.isParenthesizedExpression(cursor.parent)) cursor = cursor.parent
  return ts.isCallExpression(cursor.parent) && cursor.parent.expression === cursor
}
/** Code that runs after the module has evaluated: function bodies (not IIFEs) and instance member initialisers. */
function runsAfterEvaluation(node: ts.Node): boolean {
  for (let cursor = node.parent; !ts.isSourceFile(cursor); cursor = cursor.parent) {
    if (isFunctionScope(cursor) && !immediatelyInvoked(cursor)) return true
    if (ts.isPropertyDeclaration(cursor) && !hasModifier(cursor, ts.SyntaxKind.StaticKeyword))
      return true
  }
  return false
}
interface ModuleBinding {
  readonly name: string
  readonly declaration: ts.VariableDeclaration | ts.FunctionDeclaration | ts.ClassDeclaration
  readonly isLet: boolean
}
interface CensusUnit {
  readonly unit: SourceUnit
  /** Module bindings by name; ambient (`declare`) statements hold no state. */
  readonly bindings: ReadonlyMap<string, ModuleBinding>
  /** Exported name → local binding name, or the module and name it re-exports. */
  readonly exports: ReadonlyMap<string, string | { readonly file: string; readonly name: string }>
  readonly starExports: readonly string[]
}
function censusUnit(unit: SourceUnit, files: ReadonlySet<string>): CensusUnit {
  const bindings = new Map<string, ModuleBinding>(),
    exports = new Map<string, string | { file: string; name: string }>(),
    starExports: string[] = []
  for (const statement of unit.source.statements) {
    if (hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) continue
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword)
    if (ts.isVariableStatement(statement)) {
      const isLet = (statement.declarationList.flags & ts.NodeFlags.Let) !== 0
      for (const declaration of statement.declarationList.declarations)
        for (const name of bindingNames(declaration.name)) {
          bindings.set(name, { name, declaration, isLet })
          if (exported) exports.set(name, name)
        }
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name !== undefined
    ) {
      const name = statement.name.text
      bindings.set(name, { name, declaration: statement, isLet: false })
      if (exported)
        exports.set(hasModifier(statement, ts.SyntaxKind.DefaultKeyword) ? 'default' : name, name)
    } else if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression))
      exports.set('default', statement.expression.text)
    else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const from =
        statement.moduleSpecifier === undefined
          ? undefined
          : resolveImport(unit.path, literal(statement.moduleSpecifier) ?? '', files)
      if (statement.exportClause === undefined) {
        if (from !== undefined) starExports.push(from)
      } else if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) {
          if (element.isTypeOnly) continue
          const local = (element.propertyName ?? element.name).text
          exports.set(element.name.text, from === undefined ? local : { file: from, name: local })
        }
    }
  }
  return { unit, bindings, exports, starExports }
}
interface Located {
  readonly census: CensusUnit
  readonly binding: ModuleBinding
}
/**
 * RFC-546's module census, widened by RFC-673 (RFC-294 S18 step 4). Kinds:
 * - `top-level-let`: a top-level `let`;
 * - `module-instance`: a top-level `const` (or function / class) that code running after module evaluation in its own file
 *   writes, or a stateful instance (below) that such code uses;
 * - `exported-mutable-instance`: one that another file writes (module evaluation included) or, for a stateful instance,
 *   imports by value; it takes precedence over `module-instance`;
 * - `exported-state-mutator`: an exported declaration of any name (function, class or variable) whose deferred code writes
 *   module state of its own file; route and operation registration entry points are not counted (rule 5).
 * A write is an assignment (compound, `++` and `--` included) to the binding or a member of it, `delete` of a member, a
 * `CONTAINER_MUTATORS` call, an `OBJECT_WRITERS` call on it, or a call of a mutating member of a stateful instance — reached
 * by lexical scope directly or through a local alias, a `for … of` variable or an iteration callback parameter. A stateful
 * instance is `new C()` of a backend class with a member that writes `this` (closed over `this.m()` calls), or `F()` of a
 * backend factory returning an object literal — frozen or not (RFC-294 2026-12-16 review R40) — with a member that writes
 * the factory's closure. Reads, local state and
 * shadowing names are not writes. Bootstrap / CLI / entry files and the registry files are not censused; their writes to
 * other files' state still count.
 */
export function mutableSingletons(units: readonly SourceUnit[]): DefinitionSite[] {
  const files = new Set(units.map((unit) => unit.path)),
    byPath = new Map(units.map((unit) => [unit.path, censusUnit(unit, files)])),
    inScope = (path: string) =>
      !bootstrapFile(path) && !(SINGLETON_REGISTRY_FILES as readonly string[]).includes(path)
  const definition = (file: string, name: string, depth = 0): Located | null => {
    const census = byPath.get(file)
    if (census === undefined || depth > 6) return null
    const target = census.exports.get(name)
    if (typeof target === 'string') {
      const binding = census.bindings.get(target)
      return binding === undefined ? null : { census, binding }
    }
    if (target !== undefined) return definition(target.file, target.name, depth + 1)
    for (const star of census.starExports) {
      const found = definition(star, name, depth + 1)
      if (found !== null) return found
    }
    return null
  }
  const importedFile = (census: CensusUnit, declaration: ts.Node): string | null => {
    let statement: ts.Node = declaration
    while (!ts.isImportDeclaration(statement)) statement = statement.parent
    const clause = statement.importClause
    if (clause?.isTypeOnly !== false) return null
    if (ts.isImportSpecifier(declaration) && declaration.isTypeOnly) return null
    const file = resolveImport(census.unit.path, literal(statement.moduleSpecifier) ?? '', files)
    return files.has(file) ? file : null
  }
  /** The module binding an owner stands for, in this file or across an import. */
  const located = (census: CensusUnit, owner: Owner): Located | null => {
    if (owner.name === null) return null
    if (isTopLevelDeclaration(owner.node)) {
      const binding = census.bindings.get(owner.name)
      return binding?.declaration === owner.node ? { census, binding } : null
    }
    if (!isImportBinding(owner.node)) return null
    const file = importedFile(census, owner.node)
    if (file === null) return null
    if (ts.isNamespaceImport(owner.node))
      return owner.member === null ? null : definition(file, owner.member)
    return definition(
      file,
      ts.isImportSpecifier(owner.node)
        ? (owner.node.propertyName ?? owner.node.name).text
        : 'default',
    )
  }
  const mutatorCache = new Map<ts.Node, ReadonlySet<string>>()
  /** Members of a class whose bodies write `this` (closed over `this.m()` calls). */
  const classMutators = (declaration: ts.ClassLikeDeclaration): ReadonlySet<string> => {
    const cached = mutatorCache.get(declaration)
    if (cached !== undefined) return cached
    const writes = new Set<string>(),
      calls = new Map<string, Set<string>>()
    mutatorCache.set(declaration, writes)
    for (const member of declaration.members) {
      if (
        hasModifier(member, ts.SyntaxKind.StaticKeyword) ||
        member.name === undefined ||
        ts.isConstructorDeclaration(member)
      )
        continue
      const body = ts.isPropertyDeclaration(member) ? member.initializer : member
      if (body === undefined) continue
      const name = member.name.getText()
      const callees = calls.get(name) ?? new Set<string>()
      calls.set(name, callees)
      walk(body, (node) => {
        const site = writeSite(node)
        if (site === null || site.rebinding) return
        if (site.method !== undefined) {
          if (peel(site.target).kind === ts.SyntaxKind.ThisKeyword) callees.add(site.method)
        } else if (
          ownersOf(site.target).some((owner) => owner.node.kind === ts.SyntaxKind.ThisKeyword)
        )
          writes.add(name)
      })
    }
    for (let changed = true; changed; ) {
      changed = false
      for (const [name, callees] of calls)
        if (!writes.has(name) && [...callees].some((callee) => writes.has(callee))) {
          writes.add(name)
          changed = true
        }
    }
    return writes
  }
  /** Members of the object literal a factory returns (frozen or not) that write the factory's closure. */
  const factoryMutators = (factory: FunctionScope): ReadonlySet<string> => {
    const cached = mutatorCache.get(factory)
    if (cached !== undefined) return cached
    const writes = new Set<string>(),
      returned: ts.Expression[] = []
    mutatorCache.set(factory, writes)
    const inside = (node: ts.Node, container: ts.Node) =>
      node.pos >= container.pos && node.end <= container.end
    if (factory.body !== undefined && !ts.isBlock(factory.body)) returned.push(factory.body)
    else if (factory.body !== undefined) {
      const visit = (node: ts.Node): void => {
        if (isFunctionScope(node) || ts.isClassLike(node)) return
        if (ts.isReturnStatement(node) && node.expression !== undefined)
          returned.push(node.expression)
        ts.forEachChild(node, visit)
      }
      ts.forEachChild(factory.body, visit)
    }
    for (const expression of returned) {
      const value = unfreeze(expression)
      if (!ts.isObjectLiteralExpression(value)) continue
      for (const property of value.properties) {
        let member: ts.Node | undefined
        if (ts.isMethodDeclaration(property)) member = property
        else if (ts.isPropertyAssignment(property)) {
          const initializer = peel(property.initializer)
          if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
            member = initializer
        } else if (ts.isShorthandPropertyAssignment(property)) {
          const local = declarationOf(property.name)
          if (local !== null && inside(local, factory)) member = local
        }
        if (member === undefined || property.name === undefined) continue
        const body = member,
          name = property.name.getText()
        walk(body, (node) => {
          const site = writeSite(node)
          if (site === null || site.method !== undefined) return
          if (
            ownersOf(site.target).some(
              (owner) =>
                owner.node.kind !== ts.SyntaxKind.ThisKeyword &&
                inside(owner.node, factory) &&
                !inside(owner.node, body),
            )
          )
            writes.add(name)
        })
      }
    }
    return writes
  }
  const instanceCache = new Map<ModuleBinding, ReadonlySet<string>>()
  /** Mutating members when the binding holds an instance of a backend class or factory; empty otherwise. */
  const instanceMutators = ({ census, binding }: Located): ReadonlySet<string> => {
    const cached = instanceCache.get(binding)
    if (cached !== undefined) return cached
    let found: ReadonlySet<string> = new Set()
    instanceCache.set(binding, found)
    const initializer = ts.isVariableDeclaration(binding.declaration)
      ? binding.declaration.initializer
      : undefined
    const value = initializer === undefined ? undefined : peel(initializer)
    const callee =
      value !== undefined && (ts.isNewExpression(value) || ts.isCallExpression(value))
        ? peel(value.expression)
        : undefined
    if (value !== undefined && callee !== undefined && ts.isIdentifier(callee)) {
      const declaration = declarationOf(callee)
      const target =
        declaration === null
          ? null
          : isTopLevelDeclaration(declaration)
            ? census.bindings.get(callee.text)?.declaration
            : isImportBinding(declaration)
              ? located(census, { node: declaration, name: callee.text, member: null })?.binding
                  .declaration
              : null
      if (target !== undefined && target !== null) {
        const factory =
          ts.isVariableDeclaration(target) && target.initializer !== undefined
            ? peel(target.initializer)
            : target
        if (ts.isNewExpression(value) && ts.isClassDeclaration(target))
          found = classMutators(target)
        else if (
          ts.isCallExpression(value) &&
          (ts.isFunctionDeclaration(factory) ||
            ts.isArrowFunction(factory) ||
            ts.isFunctionExpression(factory))
        )
          found = factoryMutators(factory)
      }
    }
    instanceCache.set(binding, found)
    return found
  }
  /** The backend function a callee names (declared in this file, an enclosing scope or across an import). */
  const calledFunction = (census: CensusUnit, callee: ts.Expression): FunctionScope | null => {
    const name = peel(callee)
    if (!ts.isIdentifier(name)) return null
    const declaration = declarationOf(name)
    const target =
      declaration !== null && isImportBinding(declaration)
        ? located(census, { node: declaration, name: name.text, member: null })?.binding.declaration
        : declaration
    if (target === null || target === undefined) return null
    if (ts.isFunctionDeclaration(target)) return target
    if (!ts.isVariableDeclaration(target) || target.initializer === undefined) return null
    const value = peel(target.initializer)
    return ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value : null
  }
  const parameterCache = new Map<ts.Node, ReadonlySet<number>>()
  /** Positions of the parameters a function writes, directly or by handing them to a function that does. */
  const writtenParameters = (fn: FunctionScope): ReadonlySet<number> => {
    const cached = parameterCache.get(fn)
    if (cached !== undefined) return cached
    const found = new Set<number>()
    parameterCache.set(fn, found)
    const census = byPath.get(fn.getSourceFile().fileName)
    const positions = (node: ts.Expression): number[] =>
      ownersOf(node).flatMap((owner) =>
        ts.isParameter(owner.node) && owner.node.parent === fn
          ? [fn.parameters.indexOf(owner.node)]
          : [],
      )
    if (fn.body === undefined || census === undefined) return found
    walk(fn.body, (node) => {
      const site = writeSite(node)
      if (site !== null && !site.rebinding && site.method === undefined)
        for (const index of positions(site.target)) found.add(index)
      if (!ts.isCallExpression(node)) return
      const callee = calledFunction(census, node.expression)
      if (callee === null || callee === fn) return
      const written = writtenParameters(callee)
      node.arguments.forEach((argument, index) => {
        if (written.has(index)) for (const parameter of positions(argument)) found.add(parameter)
      })
    })
    return found
  }
  /** The module bindings (of this or another file) a node writes. */
  const written = (census: CensusUnit, node: ts.Node): Located[] => {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = calledFunction(census, node.expression)
      const parameters = callee === null ? new Set<number>() : writtenParameters(callee)
      const handed = node.arguments.flatMap((argument, index) =>
        parameters.has(index)
          ? ownersOf(argument).flatMap((owner) => located(census, owner) ?? [])
          : [],
      )
      if (handed.length > 0) return handed
    }
    const site = writeSite(node)
    if (site === null) return []
    if (site.rebinding) {
      // `x = …` writes module state only when `x` is this file's top-level `let`; rebinding a local alias does not.
      const declaration = declarationOf(site.target as ts.Identifier)
      const binding = census.bindings.get((site.target as ts.Identifier).text)
      return binding?.isLet === true && binding.declaration === declaration
        ? [{ census, binding }]
        : []
    }
    if (site.method !== undefined && !ts.isIdentifier(peel(site.target))) return []
    return ownersOf(site.target)
      .flatMap((owner) => located(census, owner) ?? [])
      .filter((found) => site.method === undefined || instanceMutators(found).has(site.method))
  }
  const entries: DefinitionSite[] = []
  const instances = new Map<ModuleBinding, { file: string; crossFile: boolean }>()
  const mark = ({ census, binding }: Located, crossFile: boolean) => {
    if (binding.isLet || !inScope(census.unit.path)) return
    const seen = instances.get(binding)
    instances.set(binding, {
      file: census.unit.path,
      crossFile: crossFile || seen?.crossFile === true,
    })
  }
  for (const census of byPath.values()) {
    const exportedLocals = new Set(
      [...census.exports.values()].filter((value): value is string => typeof value === 'string'),
    )
    const mutators = new Set<string>()
    walk(census.unit.source, (node) => {
      for (const found of written(census, node)) {
        if (found.census !== census) mark(found, true)
        else if (runsAfterEvaluation(node)) {
          mark(found, false)
          recordMutator(node)
        }
      }
    })
    function recordMutator(node: ts.Node): void {
      let top: ts.Node = node
      while (!ts.isSourceFile(top.parent)) top = top.parent
      const owners = ts.isVariableStatement(top)
        ? top.declarationList.declarations
            .filter((declaration) => node.pos >= declaration.pos && node.end <= declaration.end)
            .flatMap((declaration) => bindingNames(declaration.name))
        : (ts.isFunctionDeclaration(top) || ts.isClassDeclaration(top)) && top.name !== undefined
          ? [top.name.text]
          : []
      for (const owner of owners)
        if (exportedLocals.has(owner) && !REGISTRATION_ENTRY_POINT.test(owner)) mutators.add(owner)
    }
    // A stateful instance is state wherever it is used after evaluation or imported by value, even with no visible call.
    for (const binding of census.bindings.values()) {
      if (instanceMutators({ census, binding }).size === 0) continue
      walk(census.unit.source, (node) => {
        if (
          ts.isIdentifier(node) &&
          node.text === binding.name &&
          node !== binding.declaration.name &&
          runsAfterEvaluation(node) &&
          declarationOf(node) === binding.declaration
        )
          mark({ census, binding }, false)
      })
    }
    for (const statement of census.unit.source.statements) {
      if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) continue
      const clause = statement.importClause,
        named = clause.namedBindings
      const declarations: ts.Node[] = [
        ...(clause.name === undefined ? [] : [clause]),
        ...(named !== undefined && ts.isNamedImports(named) ? named.elements : []),
      ]
      for (const declaration of declarations) {
        const name = ts.isImportSpecifier(declaration)
          ? declaration.name.text
          : (clause.name?.text ?? '')
        const found = located(census, { node: declaration, name, member: null })
        if (found !== null && found.census !== census && instanceMutators(found).size > 0)
          mark(found, true)
      }
    }
    if (!inScope(census.unit.path)) continue
    const record = siteRecorder(census.unit.path)
    for (const binding of census.bindings.values())
      if (binding.isLet)
        entries.push({
          id: record(binding.declaration, `let:${binding.name}`),
          file: census.unit.path,
          symbol: binding.name,
          kind: 'top-level-let',
        })
    for (const name of [...mutators].sort())
      entries.push({
        id: `${census.unit.path}#${name}#module-state-write#1`,
        file: census.unit.path,
        symbol: name,
        kind: 'exported-state-mutator',
      })
  }
  for (const [binding, { file, crossFile }] of instances) {
    if (!crossFile && realmEntryComposition(file, binding)) continue
    const kind = crossFile ? 'exported-mutable-instance' : 'module-instance'
    entries.push({ id: `${file}#${binding.name}#${kind}#1`, file, symbol: binding.name, kind })
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id))
}
/**
 * A Worker's or child process's entry file (`BINARY_ENTRIES`) is the composition root of its own realm: a top-level
 * `const` built by a factory call there is that realm's one instance (RFC-540's request handler, RFC-633's statistics
 * reader), evaluated once per Worker, like the bootstrap files the census skips. Its `let`s, written containers and
 * exported mutators still count. Made explicit when the census started to see frozen factory results (RFC-294
 * 2026-12-16 review R40), which made the two Worker handlers visible.
 */
function realmEntryComposition(file: string, binding: ModuleBinding): boolean {
  if (!(BINARY_ENTRIES as readonly string[]).includes(file)) return false
  const declaration = binding.declaration
  if (!ts.isVariableDeclaration(declaration) || binding.isLet) return false
  const initializer = declaration.initializer
  return initializer !== undefined && ts.isCallExpression(peel(initializer))
}
function nearestCallable(node: ts.Node): string | undefined {
  let cursor: ts.Node | undefined = node.parent
  while (cursor !== undefined) {
    if (
      (ts.isFunctionDeclaration(cursor) || ts.isMethodDeclaration(cursor)) &&
      cursor.name !== undefined
    )
      return cursor.name.getText()
    if (
      (ts.isArrowFunction(cursor) || ts.isFunctionExpression(cursor)) &&
      ts.isVariableDeclaration(cursor.parent)
    )
      return cursor.parent.name.getText()
    cursor = cursor.parent
  }
  return undefined
}
function objectProperty(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression | undefined {
  const property = object.properties.find(
    (item) => ts.isPropertyAssignment(item) && propertyName(item.name) === name,
  )
  return property !== undefined && ts.isPropertyAssignment(property)
    ? property.initializer
    : undefined
}
function providerHandleId(node: ts.ObjectLiteralExpression): string | null {
  const id = literal(objectProperty(node, 'id')) ?? literal(objectProperty(node, 'runtimeId'))
  if (id === null) return null
  let cursor: ts.Node = node
  while (cursor.parent !== undefined && !ts.isSourceFile(cursor.parent)) {
    const parent = cursor.parent
    if (ts.isCallExpression(parent)) {
      const callee = calleeName(parent.expression)
      if (/^define(?:BackgroundJob|ManagedWorker)$/.test(callee)) return null
      if (
        /^create(?:ManagedWorkerRuntimeHandleFactory|PollingDaemonRuntimeHandleFactory|SignalledDaemonRuntimeHandleFactory|(?:Lazy)?PausableDaemonRuntimeServiceBindings)$/.test(
          callee,
        )
      )
        return id
      if (callee !== 'Object.freeze') return null
    }
    if (
      (ts.isVariableDeclaration(parent) &&
        /DaemonProviderRuntimeHandleFactory|SignalledDaemonRuntimeOwner/.test(
          parent.type?.getText() ?? '',
        )) ||
      ((ts.isSatisfiesExpression(parent) || ts.isAsExpression(parent)) &&
        /DaemonProviderRuntimeHandleFactory|SignalledDaemonRuntimeOwner/.test(
          parent.type.getText(),
        ))
    )
      return id
    if (
      ts.isPropertyAssignment(parent) &&
      /^(?:runtimeFactories|backgroundWriterFactories|hostedBackgroundWorkers)$/.test(
        parent.name.getText(),
      )
    )
      return id
    if (ts.isFunctionLike(parent)) return null
    cursor = parent
  }
  return null
}

export function backgroundDefinitions(units: readonly SourceUnit[]): DefinitionSite[] {
  const entries: DefinitionSite[] = []
  for (const unit of units) {
    const record = siteRecorder(unit.path)
    walk(unit.source, (node) => {
      let kind: string | undefined
      if (ts.isCallExpression(node)) {
        const callee = calleeName(node.expression)
        if (/^define(?:BackgroundJob|ManagedWorker)$/.test(callee)) kind = 'managed-definition'
        if (/^(?:globalThis\.)?setInterval$/.test(callee)) kind = 'setInterval'
        // RFC-529: a business module's fixed-rate timer goes through the platform primitive (owner + stop).
        if (callee === 'startInterval') kind = 'platform-interval'
        if (/^(?:globalThis\.)?setTimeout$/.test(callee)) {
          // A timer is a loop only if it reschedules its enclosing callable, directly or via its callback.
          const owner = nearestCallable(node)
          const callback = node.arguments[0]
          let recursive =
            callback !== undefined && ts.isIdentifier(callback) && callback.text === owner
          if (callback !== undefined)
            walk(callback, (child) => {
              if (ts.isCallExpression(child) && calleeName(child.expression) === owner)
                recursive = true
            })
          if (recursive) kind = 'self-rescheduling-timeout'
        }
      }
      // Provider session IDs are factory registrations, not arbitrary objects named worker/job.
      if (ts.isObjectLiteralExpression(node)) {
        const id = providerHandleId(node)
        if (id !== null) kind = `provider-session-handle:${id}`
      }
      if (kind !== undefined)
        entries.push({
          id: record(node, kind),
          file: unit.path,
          symbol: enclosingSymbol(node),
          kind,
        })
    })
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id))
}
/** The report's production inventory: backend / shared / frontend src (system-mock sources only resolve workspace edges). */
function inventoryOf(units: Iterable<SourceUnit>): SourceUnit[] {
  return [...units].filter((unit) =>
    /^packages\/(?:backend|shared|frontend)\/src\//.test(unit.path),
  )
}
export interface PublicContractInputs {
  readonly publicSurfaces: readonly PublicSurfaceEntry[]
  readonly publicSurfaceDeviations: readonly string[]
}
/** The public surfaces and type deviations the report's sections and the two public-contract counts are both built from. */
export function corpusPublicContract(corpus: GateCorpus): PublicContractInputs {
  const inventory = inventoryOf(corpus.byPath.values())
  const edges = observedContextEdges(corpus.backend, inventory, buildOwnerEntries(inventory))
  return {
    publicSurfaces: buildPublicSurfaces(corpus.backend, inventory, edges),
    publicSurfaceDeviations: publicSurfaceViolations(inventory),
  }
}
/**
 * RFC-479 (RFC-294 S11): the public contract enters the counts speed bump — public symbols no other module consumes (the
 * report's `unconsumedPublicSymbols`, by entry id) and public type deviations (`publicSurfaceDeviations`).
 * RFC-480: the unconsumed symbols count per context (`unconsumed-public-symbols-<context>`, every context that has a public
 * surface, also at zero), so one context's regrowth cannot hide behind another's sweep; the deviations stay one total.
 */
export function publicContractGateSets(inputs: PublicContractInputs): Record<string, string[]> {
  const sets: Record<string, string[]> = {}
  for (const entry of inputs.publicSurfaces)
    sets[`unconsumed-public-symbols-${entry.context}`] ??= []
  for (const entry of unconsumedPublicSymbols(inputs.publicSurfaces))
    sets[`unconsumed-public-symbols-${entry.context}`]!.push(entry.id)
  for (const ids of Object.values(sets)) ids.sort()
  sets['public-surface-deviations'] = [...inputs.publicSurfaceDeviations].sort()
  return sets
}
export function reportGateSets(
  corpus: GateCorpus,
  architectureFiles: readonly string[],
  entries: readonly string[],
  known: readonly KnownViolationRecord[],
  readers: readonly SourceUnit[],
  publicContract: PublicContractInputs = corpusPublicContract(corpus),
  gateSets: Readonly<Record<string, string[]>> = gateViolationSets(
    corpus,
    architectureFiles,
    entries,
  ),
): Record<string, string[]> {
  const pairs = corpus.edges
    .filter(
      (edge) => edge.kind === 'value' && edge.workerUrl !== true && corpus.byPath.has(edge.target),
    )
    .map((edge) => [edge.from.path, edge.target] as const)
  const services = corpus.backend.filter((unit) =>
    unit.path.startsWith(BACKEND_PREFIX + 'services/'),
  )
  const thin = services.filter(
    (unit) =>
      topLevelNamedNodes(unit).length === 0 &&
      unit.source.statements.every(
        (statement) => ts.isExportDeclaration(statement) || ts.isEmptyStatement(statement),
      ),
  )
  const names = exportReaders(
    corpus.backend.filter((unit) => !PROCESS_LOADED_ASSETS.includes(unit.path)),
    readers,
  )
  return {
    ...gateSets,
    // RFC-735 (RFC-733 design §1.3): the first two stay at zero; a test seam says so in its name and is listed in
    // `rfc735-export-readers.test.ts`. The third may only go down.
    'exported-names-nobody-reads': names.unread,
    'second-names-nobody-takes': names.untaken,
    'names-forwarded-elsewhere': names.forwardedElsewhere,
    'depcheck-known-violations': known
      .map((entry) => `${entry.rule}|${entry.from}|${entry.to}`)
      .sort(),
    'backend-value-scc': stronglyConnected(
      pairs.filter(
        ([from, to]) => from.startsWith(BACKEND_PREFIX) && to.startsWith(BACKEND_PREFIX),
      ),
    ).map((members) => members.join('|')),
    'repo-value-scc': stronglyConnected(pairs).map((members) => members.join('|')),
    // RFC-661 (RFC-294 S19): ids kept; both count value edges into the SQLite client's folder (`src/db/` until RFC-733)
    // and any persistence-surface edge. `route-to-db` reads the module inbound adapters that replaced `routes/` (RFC-641
    // emptied it; that alternative is a tombstone).
    // RFC-644 / RFC-650 moved the MCP and WebSocket transports into platform; RFC-661 adds platform/http and the HTTP
    // application (`server.ts`, two files of `bootstrap/` since RFC-734).
    'route-to-db': persistencePairs(corpus, INBOUND_PERSISTENCE_SOURCE),
    'transport-to-db': persistencePairs(corpus, TRANSPORT_PERSISTENCE_SOURCE),
    'node-runs-insert-sites': buildNodeRunInsertSites(corpus.backend).map((entry) => entry.id),
    'legacy-service-implementations': services
      .filter((unit) => !thin.includes(unit))
      .map((unit) => unit.path)
      .sort(),
    'legacy-thin-facades': thin.map((unit) => unit.path).sort(),
    'legacy-horizontal-files': corpus.backend
      .filter((unit) =>
        /^(?:services|routes|ws|mcp|auth|util)\//.test(unit.path.slice(BACKEND_PREFIX.length)),
      )
      .map((unit) => unit.path)
      .sort(),
    ...publicContractGateSets(publicContract),
    ...compositionControlFlowSets(corpus),
  }
}
/** C7 remains report-only; type and ordinary production consumers both count. */
export function unconsumedPublicSymbols<
  T extends {
    readonly consumerEdgeIds?: readonly unknown[]
    readonly productionConsumers?: readonly unknown[]
    readonly publicTypeConsumerIds?: readonly unknown[]
  },
>(entries: readonly T[]): T[] {
  return entries.filter(
    (entry) =>
      (entry.consumerEdgeIds ?? []).length === 0 &&
      (entry.productionConsumers ?? []).length === 0 &&
      (entry.publicTypeConsumerIds ?? []).length === 0,
  )
}
export function buildArchitectureReport(source: ArchitectureSource) {
  const read = (path: string): string => {
    const text = source.readText(path)
    if (text === undefined) throw new Error(`missing report input: ${path}`)
    return text
  }
  const corpus = createGateCorpus(
    source.units,
    workspaceExports(read('packages/system-mocks/package.json')),
  )
  const known = parseKnownViolations(read('scripts/depcheck.ts'))
  const entries = binaryEntries(read('scripts/build-binary.ts'))
  // System-mock sources are resolution inputs for workspace edges, not production inventory.
  const inventoryUnits = inventoryOf(source.units)
  const owners = buildOwnerEntries(inventoryUnits)
  const edges = observedContextEdges(corpus.backend, inventoryUnits, owners)
  const publicSurfaces = buildPublicSurfaces(corpus.backend, inventoryUnits, edges)
  const publicSurfaceDeviations = publicSurfaceViolations(inventoryUnits)
  // RFC-479: the two public-contract counts come from the same surfaces as the two report sections below.
  const gates = reportGateSets(corpus, source.architectureFiles, entries, known, source.readers, {
    publicSurfaces,
    publicSurfaceDeviations,
  })
  const requiredPorts = buildRequiredPorts(corpus.backend, inventoryUnits, edges)
  return {
    schemaVersion: 1,
    sourceSha: source.sourceSha,
    // Commit time is the reproducible report clock; actual invocation time is printed by the CLI.
    reportTime: source.sourceTime,
    reportClock: 'source-commit',
    metrics: {
      productionFiles: inventoryUnits.length,
      backendProductionFiles: corpus.backend.length,
    },
    gates,
    counts: Object.fromEntries(
      Object.entries(gates)
        .filter(([id]) => id !== 'architecture-directory-files')
        .map(([id, values]) => [id, values.length]),
    ),
    entrypoints: entries,
    knownViolations: known,
    targetEdges: TARGET_CONTEXT_EDGES,
    moduleSymbolOwners: owners,
    crossContextImports: edges,
    publicSurfaces,
    requiredPorts,
    unconsumedPublicSymbols: unconsumedPublicSymbols(publicSurfaces),
    publicSurfaceDeviations,
    governedFieldSurfaces: buildGovernedFieldSurfaces(inventoryUnits),
    mutationEntrypoints: buildMutationEntries(corpus.backend),
    taskExecutionAuthority: buildTaskExecutionAuthorityEntries(corpus.backend),
    taskExecutionControlGateways: buildTaskExecutionControlGateways(corpus.backend),
    taskOwnedEffects: buildTaskOwnedEffectEntries(corpus.backend),
    codeHostRecoveryBindings: buildCodeHostRecoveryBindingManifest(source.units),
    backgroundJobs: backgroundDefinitions(corpus.backend),
    ambientWiring: mutableSingletons(corpus.backend),
    facades: buildFacades(corpus.backend, edges),
    testReach: testReach(source.testFiles),
  }
}
export type ArchitectureReport = ReturnType<typeof buildArchitectureReport>
export function renderReportStatus(report: ArchitectureReport): string {
  return (
    `# Architecture report\n\nSource: ${report.sourceSha}\nReport clock: ${report.reportTime} (source commit; reproducible)\n\n` +
    Object.entries(report.counts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, count]) => `- ${id}: ${count}`)
      .join('\n') +
    `\n\nWithout a limit (RFC-733 design §1.5): ${report.testReach.tests.length} test files and ` +
    `${report.testReach.fixtures.length} fixtures reach into two or more modules.\n`
  )
}
export function renderGateBaselines(
  report: Pick<ArchitectureReport, 'sourceSha' | 'gates' | 'counts'>,
): string {
  // RFC-479: `KNOWN_PUBLIC_SURFACE_DEVIATIONS` now comes from the `public-surface-deviations` gate like every other baseline.
  return (
    `// RFC-376 committed baseline at ${report.sourceSha}.\n` +
    Object.entries(report.gates)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([id, values]) =>
          `export const KNOWN_${id.replaceAll('-', '_').toUpperCase()} = ${JSON.stringify(values, null, 2)} as const\n`,
      )
      .join('\n') +
    `\nexport const INITIAL_COUNTS = ${JSON.stringify(report.counts, null, 2)} as const\n`
  )
}
