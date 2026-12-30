import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import { composeMcpRuntimeTestProvider } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { type McpCatalogModule } from '@/modules/resource-catalog/public/operations'
import { composeRunObservationCalls } from '@/modules/run-observability/composition/runObservation'
import { composeRuntimeProbeConfigFence } from '@/modules/runtime-management/composition/runtimeManagement'
import { isRuntimeMcpTestEligible } from '@/modules/runtime-management/composition/runtimeDrivers'
import { type ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import { composeSystemAgentObservations } from '@/modules/task-execution/composition/systemAgentObservations'
import { createRuntimeSessionLeaseOperations } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { type LocalMcpDiagnosticRunFixture } from '@/modules/task-execution/composition/localMcpDiagnosticRunner'
import { composeLocalMcpDiagnosticRunnerSelection } from '../runFamilyProviders'
import type { McpProbeEnvironment } from '@/modules/resource-catalog/composition/mcpProbeOperations'
import type { DeploymentSelections } from '../deploymentProfile'
import { type DaemonProviderCore } from './providerCore'

/** RFC-431: the observation adapters are the deployment's own selections (standalone: the local families). */
export type DaemonObservationAdapters = Pick<
  DeploymentSelections,
  'systemAgentRunFamily' | 'mcpDiagnostics' | 'runtimeManagement' | 'workspacePresence'
>

export interface DaemonObservationInput {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly configuration: ApplicationConfigurationQueries
  readonly notificationKey: Parameters<typeof composeRuntimeProbeConfigFence>[0]
  readonly daemonActor: DaemonProviderCore['daemonActor']
  readonly identityAccess: DaemonProviderCore['identityAccess']
  readonly runtimeRegistry: DaemonProviderCore['runtimeRegistry']
  readonly mcpCatalog: () => McpCatalogModule
  /** RFC-538: the application's MCP probe environment (the in-process probe reads its options). */
  readonly mcpProbe: McpProbeEnvironment
  /** RFC-706: the application's MCP operation coordinator (the MCP catalog and the probe use cases share it). */
  readonly mcpOperationCoordinator: Parameters<
    DaemonObservationAdapters['mcpDiagnostics']
  >[0]['coordinator']
  /** RFC-668: the application's `/ws/mcp-runtime-tests` topic (either diagnostics family publishes session updates). */
  readonly mcpRuntimeTestUpdates: Parameters<
    DaemonObservationAdapters['mcpDiagnostics']
  >[0]['updates']
  /** RFC-747: where the MCP runtime tests' timed reconciles say how they ended. */
  readonly mcpRuntimeTestRounds: Parameters<
    DaemonObservationAdapters['mcpDiagnostics']
  >[0]['rounds']
  readonly adapters: DaemonObservationAdapters
  /** What a test replaces in the MCP runtime tests; `{}` otherwise. */
  readonly mcpRuntimeTestDependencies: Partial<
    Pick<Parameters<DaemonObservationAdapters['mcpDiagnostics']>[0], 'now' | 'capacity' | 'appHome'>
  > & {
    /** RFC-488: in-process fake runs; they go to Task Execution's local runner as its fixture. */
    readonly runFn?: LocalMcpDiagnosticRunFixture['runFn']
  }
  readonly runtimeDiagnosticTestDependencies?: Parameters<
    DaemonObservationAdapters['runtimeManagement']
  >[0]['runtimeDiagnosticTestDependencies']
  /**
   * RFC-633 §2.3: the session's "facts changed" sink — the call recorder announces accepted and
   * ended calls, usage updates and the startup repair of interrupted calls (bootstrap late-binds it
   * to run observation's projection, which is composed after this bundle).
   */
  readonly processFactChanges: ProcessFactChangeSink
}

export function composeDaemonObservationModules(input: DaemonObservationInput) {
  const { identityAccess, runtimeRegistry, mcpOperationCoordinator } = input
  const observationCalls = composeRunObservationCalls(input.db, Date.now, input.processFactChanges)
  const systemAgentObservations = composeSystemAgentObservations({ calls: observationCalls })
  const family = () =>
    input.adapters.systemAgentRunFamily({
      appHome: () => input.appHome,
      observations: () => systemAgentObservations,
    })
  const memorySystemAgentBinding = family()
  const intentSystemAgentBinding = family()
  const narrativeSystemAgentBinding = family()
  const intentHttpSystemAgentBinding = family()
  const workspacePresence = input.adapters.workspacePresence
  const runtimeSessionLeases = createRuntimeSessionLeaseOperations(input.db)
  // RFC-488: Task Execution's local runner does the local family's runtime work; a test fixture rides it. Which family
  // runs is the adapter's selection (daemonApplication picks the local family for a fixture in the daemon phase).
  const { runFn: mcpRunFixture, ...mcpRuntimeTestDependencies } = input.mcpRuntimeTestDependencies
  const mcpRuntimeTests = input.adapters.mcpDiagnostics({
    observe:
      ({ session, turn, runtime, callId, resumed }) =>
      (startedAt) =>
        systemAgentObservations.open({
          ...(callId === undefined ? {} : { callId }),
          feature: 'mcp-runtime-test',
          agentName: 'aw-mcp-runtime-test',
          protocol: session.runtimeProtocol,
          startedAt,
          runtimeObservationIdentity: {
            registrationId: runtime.row.id,
            configurationRevision: runtime.row.probeFence,
            acceptedName: runtime.row.name,
          },
          ...resumed,
          demand: {
            kind: 'mcp-runtime-test',
            originalId: session.id,
            originalAttempt: turn.id,
            name: 'MCP 测试 · ' + session.runtimeName,
            ownerUserId: session.ownerUserId,
            purpose: 'playground',
          },
        }),
    ...composeMcpRuntimeTestProvider(input.db),
    isRuntimeEligible: isRuntimeMcpTestEligible,
    coordinator: mcpOperationCoordinator,
    probe: input.mcpProbe,
    requestBinding: {
      contexts: identityAccess.contexts,
      directAuthority: identityAccess.directAuthority,
      loadVisibleMcp: (authority, id) => input.mcpCatalog().queries.get(authority, { id }),
    },
    async loadMcp(mcpId) {
      const actor = await input.daemonActor('mcp-runtime-test-authority-not-admitted')
      return input
        .mcpCatalog()
        .queries.get(
          identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(actor),
          {
            id: mcpId,
          },
        )
    },
    loadRuntime: (name) => runtimeRegistry.getRuntime(name),
    configuration: input.configuration,
    updates: input.mcpRuntimeTestUpdates,
    rounds: input.mcpRuntimeTestRounds,
    execution: composeLocalMcpDiagnosticRunnerSelection(
      mcpRunFixture === undefined ? {} : { fixture: { runFn: mcpRunFixture } },
    ),
    ...mcpRuntimeTestDependencies,
    appHome: mcpRuntimeTestDependencies.appHome ?? input.appHome,
  })
  const runtimeManagement = input.adapters.runtimeManagement({
    observations: () => systemAgentObservations,
    configuration: {
      current: () => input.configuration.read(),
      withProbeReceiptFence: composeRuntimeProbeConfigFence(input.notificationKey),
    },
    runtimeRegistry,
    runtimeTests: mcpRuntimeTests.reconciliation,
    ...(input.runtimeDiagnosticTestDependencies === undefined
      ? {}
      : { runtimeDiagnosticTestDependencies: input.runtimeDiagnosticTestDependencies }),
    appHome: () => input.appHome,
  })
  return Object.freeze({
    observationCalls,
    systemAgentObservations,
    memorySystemAgentBinding,
    intentSystemAgentBinding,
    narrativeSystemAgentBinding,
    intentHttpSystemAgentBinding,
    workspacePresence,
    runtimeSessionLeases,
    mcpRuntimeTests,
    runtimeManagement,
  })
}
export type DaemonObservationModules = ReturnType<typeof composeDaemonObservationModules>
