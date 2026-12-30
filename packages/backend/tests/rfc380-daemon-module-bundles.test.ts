import { uncheckedRounds } from './helpers/jobOutcomes'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { memoryRealtimeOf, testRealtimeTopics } from './helpers/realtimeTopics'
// RFC-380: construction is passive, session identities are shared, and a replacement gets its own graph.
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeDevelopmentPurposeRoot } from '@/bootstrap/developmentPurposeRoot'
import { createProviderHttpCompositionFixture } from './helpers/providerHttpComposition'
import { ALWAYS_WRITABLE_DATABASE_SOURCE } from '@/platform/contracts/databaseSourceWriteWindow'
import { expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { composeDaemonProviderCore } from '@/bootstrap/daemonModules/providerCore'
import { DAEMON_PROVIDER_CORE_ADAPTERS } from '@/bootstrap/daemonModules/adapters'
import { standaloneSelections } from '@/bootstrap/standalone'
import { composeDaemonRepositoryCredentials } from '@/bootstrap/daemonModules/repositoryCredentials'
import {
  composeDaemonResourceCatalogModules,
  type DaemonResourceCatalogModules,
} from '@/bootstrap/daemonModules/resourceCatalog'
import { composeDaemonObservationModules } from '@/bootstrap/daemonModules/observation'
import { composeDaemonMemoryModules } from '@/bootstrap/daemonModules/memory'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { buildStartTaskDeps } from './helpers/startTaskDeps'
import { describeEachProvider, type ProviderApplicationBinding } from './helpers/eachProvider'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/composition/skillContentBinding'
import { createLocalPluginInstaller } from '@/modules/resource-catalog/composition/pluginOperations'
import { createMcpProbeEnvironment } from '@/modules/resource-catalog/composition/mcpProbeOperations'
import { createResourceOperationCoordinator } from '@/modules/resource-catalog/composition/resourceOperationCoordinators'
import { defaultDistillPolicy } from './helpers/memoryDistill'
import { defaultMemoryInjectionBudget } from './helpers/memoryInjection'
import { QUIET_ACL_CHANGE_NOTICE } from './helpers/webSocketRevalidation'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'
import { STAGED_RESTORES_ONLY } from '@/modules/system-operations/composition'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'

const scopedSpies = useScopedSpy()

function graph(
  binding: ProviderApplicationBinding,
  appHome: string,
  diagnosticsCreated: () => void = () => {},
) {
  const db = binding.db
  const secretBox = createSecretBoxFromKey(Buffer.alloc(32, 8))
  // RFC-431: the bundles receive the standalone profile's selections.
  const standalone = standaloneSelections({ appHome })
  const adapters =
    binding.provider === 'sqlite'
      ? DAEMON_PROVIDER_CORE_ADAPTERS.sqlite({
          members: composeBackupArchiveMembers(),
          schemaHistory: persistenceSchemaBinding.history,
          contract: getLogicalSchemaContract(),
          db: binding.db,
          appHome,
          secretBox,
        })
      : DAEMON_PROVIDER_CORE_ADAPTERS.postgresql({
          members: composeBackupArchiveMembers(),
          schemaHistory: persistenceSchemaBinding.history,
          contract: getLogicalSchemaContract(),
          db: binding.db,
          runtime: binding.runtime,
          databaseConfig: binding.databaseConfig,
          backup: standalone.databaseBackup,
          restore: STAGED_RESTORES_ONLY,
          appHome,
        })
  const core = composeDaemonProviderCore({
    sourceWriteWindow: ALWAYS_WRITABLE_DATABASE_SOURCE,
    db,
    appHome,
    secretBox,
    daemonToken: 'bundle-token',
    // RFC-651: the HTTP case below presents the daemon token on the fixture's administered database.
    legacyDaemonTestAccess: binding.legacyDaemonTestAccess,
    credentials: standalone.credentials,
    adapters,
    realtimePolicy: {
      resourceVisibility: { canViewResource: async () => false },
      memoryVisibility: { canViewMemory: async () => false },
      repoImportOwnerUserId: () => null,
      redactTaskEventPayload: (payload) => payload,
    },
    onCredentialRevoked() {},
    identityEvents: { authorityRevisionChanged() {} },
    presenceProjection: { publish() {} },
  })
  const configuration = composeApplicationConfigurationBinding({
    kind: 'file',
    configPath: join(appHome, 'config.json'),
  })
  // RFC-538: one MCP probe environment for this application, shared by the diagnostics and the catalogs.
  const mcpProbe = createMcpProbeEnvironment(() => undefined)
  // RFC-706: one MCP operation coordinator for this application, shared by the diagnostics and the catalogs.
  const mcpOperationCoordinator = createResourceOperationCoordinator()
  // RFC-668: the application's realtime topics (built once, like the composition root does).
  const realtime = testRealtimeTopics()
  const observationModules = composeDaemonObservationModules({
    processFactChanges: NO_PROCESS_FACT_CHANGES,
    mcpRuntimeTestUpdates: realtime.mcpRuntimeTests,
    mcpRuntimeTestRounds: uncheckedRounds(),
    db,
    appHome,
    configuration: configuration.queries,
    notificationKey: configuration.notificationKey,
    identityAccess: core.identityAccess,
    daemonActor: core.daemonActor,
    runtimeRegistry: core.runtimeRegistry,
    mcpCatalog: () => resourceCatalogModules.mcpCatalog,
    mcpProbe,
    mcpOperationCoordinator,
    mcpRuntimeTestDependencies: {},
    adapters: {
      systemAgentRunFamily: standalone.systemAgentRunFamily,
      runtimeManagement: standalone.runtimeManagement,
      workspacePresence: standalone.workspacePresence,
      mcpDiagnostics(input) {
        diagnosticsCreated()
        return standalone.mcpDiagnostics(input)
      },
    },
  })
  const resourceCatalogModules: DaemonResourceCatalogModules = composeDaemonResourceCatalogModules({
    accounts: core.accountReads,
    aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
    db,
    // RFC-525: the standalone deployment's binding and installer (what the standalone daemon passes).
    appHome,
    skillContent: createFileSkillContentBinding(db, appHome),
    pluginInstaller: createLocalPluginInstaller(),
    runtimeProfiles: { get: (name) => core.runtimeRegistry.getRuntime(name) },
    mcpRuntime: {
      prepareDelete: (id) => observationModules.mcpRuntimeTests.prepareMcpDelete(id),
      reconcileDurableIntents: () => observationModules.mcpRuntimeTests.reconcileDurableIntents(),
    },
    mcpProbe,
    mcpOperationCoordinator,
    realtime: { workflows: realtime.workflows, workgroups: realtime.workgroups },
  })
  const developmentPurposeRoot = composeDevelopmentPurposeRoot({
    selection: standalone.developmentPurposes,
    evidenceArtifacts: standalone.evidenceArtifacts,
  })
  const repositoryCredentials = composeDaemonRepositoryCredentials({
    db,
    secretBox,
    appHome,
    developmentPurposeRoot,
    repositoryWorkspaceStore: core.repositoryWorkspaceStore,
    repositoryWorkspaceOperations: core.repositoryWorkspaceOperations,
    repositoryTransportCredentialRepository: core.repositoryTransportCredentialRepository,
    // RFC-432: the standalone session factories.
    repositoryPublicationTransport: standalone.repositoryPublicationTransport,
    developmentWorkspaceRepositoryPreparation: standalone.developmentWorkspaceRepositoryPreparation,
  })
  const memoryModules = composeDaemonMemoryModules({
    db,
    realtime: memoryRealtimeOf(realtime),
    accounts: core.accountReads,
    distillPolicy: defaultDistillPolicy,
    injectionBudget: defaultMemoryInjectionBudget,
    nodeRunPrompts: composeNodeRunPromptOperations(
      createFileNodeRunPromptContent(join(appHome, 'runs')),
    ),
    systemAgentBinding: observationModules.memorySystemAgentBinding,
    // RFC-487: bound as daemonApplication binds it.
    runtimeProfiles: {
      resolve: (request) => core.runtimeRegistry.resolveInternalAgentRuntime(request),
    },
    contexts: core.identityAccess.contexts,
    reviewedArtifacts: { read: async () => '' },
  })
  return {
    core,
    observationModules,
    resourceCatalogModules,
    repositoryCredentials,
    memoryModules,
    secretBox,
    configuration,
    developmentPurposeRoot,
  }
}

describeEachProvider('RFC-380 passive module bundles', (harness) => {
  test('all five bundles are frozen, complete, passive and unique per replacement session', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rfc380-bundles-'))
    const recording = harness.recordStatements()
    const timeout = scopedSpies.spy(globalThis, 'setTimeout').mockImplementation((() => {
      throw new Error('composition-started-timeout')
    }) as unknown as typeof setTimeout)
    const interval = scopedSpies.spy(globalThis, 'setInterval').mockImplementation(() => {
      throw new Error('composition-started-interval')
    })
    let diagnostics = 0
    const sessions: ReturnType<typeof graph>[] = []
    try {
      sessions.push(graph(harness.applicationBinding, home, () => diagnostics++))
      sessions.push(graph(harness.applicationBinding, home, () => diagnostics++))
      expect(recording.statements).toHaveLength(0)
      expect(diagnostics).toBe(2)
      expect(sessions[0]!.observationModules.mcpRuntimeTests).not.toBe(
        sessions[1]!.observationModules.mcpRuntimeTests,
      )
      // RFC-706: each session's resource-catalog bundle builds its own agent-launch reservation.
      expect(sessions[0]!.resourceCatalogModules.agentLaunches).not.toBe(
        sessions[1]!.resourceCatalogModules.agentLaunches,
      )
      for (const session of sessions) {
        for (const name of [
          'core',
          'observationModules',
          'resourceCatalogModules',
          'repositoryCredentials',
          'memoryModules',
        ] as const) {
          expect(Object.isFrozen(session[name])).toBe(true)
          expect(Object.values(session[name]).every((value) => value !== undefined)).toBe(true)
          expect(session[name]).not.toBe(sessions[1 - sessions.indexOf(session)]![name])
        }
        expect(Object.keys(session.resourceCatalogModules).sort()).toEqual(
          [
            'resourceCatalog',
            'classicCatalogs',
            'agentResourceIntegrity',
            // RFC-706: the application's agent-launch reservation (TaskExecution's agent arm holds the same one).
            'agentLaunches',
            'skillCatalogBoot',
            'mcpProbeStore',
            'mcpProbe',
            // RFC-706: the application's MCP operation coordinator, handed on to the probe use cases.
            'mcpOperationCoordinator',
            'mcpTransactionLifecycle',
            'mcpCatalog',
            'agentCatalog',
            'skillCatalog',
            'pluginCatalog',
            'workflowCatalog',
            // RFC-668: the built-in workflow catalog, composed over the same workflows topic.
            'builtinWorkflowCatalog',
            'workgroupCatalog',
            'capabilityTemplateOperations',
            'capabilityTemplateAcl',
            'developmentAdapterConfigOperations',
            'developmentConfigOperations',
            'developmentAdapterAcl',
            'digitalEmployeeAcl',
            'developmentAclRoutes',
            'digitalEmployeeAgentTemplates',
          ].sort(),
        )
        // RFC-471: the bundle also carries integration's development code-host assembly
        // (binding, MR effects, raw MR facts, claim keys) that DA and the event observer consume.
        expect(Object.keys(session.repositoryCredentials).sort()).toEqual(
          [
            'repositoryWorkspaceStore',
            'repositoryWorkspaceOperations',
            'repositoryTransport',
            'codeHostConnections',
            'repositoryEndpointDiscovery',
            'repositoryPublicationTransport',
            'developmentDeliveryProvider',
            'developmentCodeHost',
            'developmentWorkspaceRepositoryPreparation',
          ].sort(),
        )
        // RFC-399 A10: the memory bundle also carries the task memory snapshot port.
        expect(Object.keys(session.memoryModules).sort()).toEqual(
          ['memoryOperations', 'memoryInjectionQueries', 'memoryCatalog', 'memorySnapshots'].sort(),
        )
        const observation = session.observationModules
        expect(Object.keys(observation).sort()).toEqual(
          [
            'observationCalls',
            'systemAgentObservations',
            'memorySystemAgentBinding',
            'intentSystemAgentBinding',
            'narrativeSystemAgentBinding',
            'intentHttpSystemAgentBinding',
            'workspacePresence',
            'runtimeSessionLeases',
            'mcpRuntimeTests',
            'runtimeManagement',
          ].sort(),
        )
        expect(
          new Set([
            observation.memorySystemAgentBinding,
            observation.intentSystemAgentBinding,
            observation.narrativeSystemAgentBinding,
            observation.intentHttpSystemAgentBinding,
          ]).size,
        ).toBe(4)
        expect(session.repositoryCredentials.repositoryWorkspaceStore).toBe(
          session.core.repositoryWorkspaceStore,
        )
        expect(session.memoryModules.memoryOperations.injectionQueries).toBe(
          session.memoryModules.memoryInjectionQueries,
        )
        expect(session.memoryModules.memoryOperations.catalog).toBe(
          session.memoryModules.memoryCatalog,
        )
      }
    } finally {
      timeout.mockRestore()
      interval.mockRestore()
      recording.stop()
      for (const session of sessions) {
        await session.observationModules.mcpRuntimeTests.dispose()
        session.core.identityAccess.shutdown()
      }
      rmSync(home, { recursive: true, force: true })
    }
  })
})

// RFC-392: the same injection boundary serves both providers.
describeEachProvider('RFC-380 injected HTTP instances', (harness) => {
  test('HTTP uses the supplied authentication, catalog and diagnostics without reconstructing them', async () => {
    const binding = harness.applicationBinding
    const home = mkdtempSync(join(tmpdir(), 'rfc380-injection-'))
    let diagnostics = 0,
      reads = 0
    const session = graph(binding, home, () => diagnostics++)
    const catalogs = session.resourceCatalogModules
    const supplied = {
      ...catalogs,
      agentCatalog: {
        ...catalogs.agentCatalog,
        operations: {
          ...catalogs.agentCatalog.operations,
          list: {
            ...catalogs.agentCatalog.operations.list,
            invoke: (...args: Parameters<typeof catalogs.agentCatalog.operations.list.invoke>) => {
              reads++
              return catalogs.agentCatalog.operations.list.invoke(...args)
            },
          },
        },
      },
    }
    try {
      const opened = await createProviderHttpCompositionFixture(harness, {
        token: 'bundle-token',
        appHome: home,
        configPath: join(home, 'config.json'),
        dbVersion: 0,
        secretBox: session.secretBox,
        applicationConfiguration: session.configuration,
      })
      const http = opened.compose({
        core: session.core,
        observation: session.observationModules,
        resourceCatalog: supplied,
        repository: session.repositoryCredentials,
        memory: session.memoryModules,
      })
      const noTaskWork = (): never => {
        throw new Error('bundle identity test must not run tasks')
      }
      const startDeps = await buildStartTaskDeps(
        binding.db,
        composeHumanGateOpenParticipantFactory(),
        {
          drive: noTaskWork,
          cancelChild: noTaskWork,
          resumeChild: noTaskWork,
          isTaskActive: noTaskWork,
        },
        join(home, 'config.json'),
        'bundle-user',
        session.secretBox,
        session.core.identityAccess,
        {
          repositoryWorkspace: session.core.repositoryWorkspaceStore,
          runtimeSessionLeases: session.observationModules.runtimeSessionLeases,
        },
      )
      expect(startDeps.repositoryWorkspace).toBe(session.core.repositoryWorkspaceStore)
      expect(startDeps.runtimeSessionLeases).toBe(session.observationModules.runtimeSessionLeases)
      expect(http.composition.authentication).toBe(session.core.httpAuthentication)
      expect(http.composition.core).toBe(session.core)
      expect(http.composition.core.tokenCallAudit).toBe(session.core.tokenCallAudit)
      // RFC-451: the cached-repository operations are composed over the session's own store (not a rebuilt one):
      // a read through them reaches exactly that instance.
      const sessionStore = session.core.repositoryWorkspaceStore as {
        listCachedRepos: () => Promise<readonly unknown[]>
      }
      let sessionStoreReads = 0
      sessionStore.listCachedRepos = async () => {
        sessionStoreReads += 1
        return []
      }
      try {
        expect(await http.composition.resourceCatalog.repositories.cached.list()).toEqual([])
      } finally {
        Reflect.deleteProperty(sessionStore, 'listCachedRepos')
      }
      expect(sessionStoreReads).toBe(1)
      try {
        const response = await http.app.request('/api/agents', {
          headers: { Authorization: 'Bearer bundle-token' },
        })
        expect(response.status).toBe(200)
        expect(reads).toBe(1)
        expect(diagnostics).toBe(1)
      } finally {
        await opened.dispose()
      }
    } finally {
      await session.observationModules.mcpRuntimeTests.dispose()
      session.core.identityAccess.shutdown()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
