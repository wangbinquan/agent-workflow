// RFC-384: one Intent graph per session, with independent worker and HTTP families.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import {
  composeIntentApplyArtifactLifecycle,
  composeIntentApplyOperations,
  createIntentSessionWsPublisher,
  type IntentArtifactSelection,
  type IntentSessionsRealtimeTopic,
} from '@/modules/intent/composition/apply'
import {
  composeIntentDumpAuxiliaryQueries,
  composeIntentTurnRuntimeResolver,
} from '@/modules/intent/composition/auxiliaryQueries'
import {
  createIntentTurnActivity,
  resumeQueuedIntentWorkingSets,
  type IntentDispatchDeps,
} from '@/modules/intent/composition/dispatch'
import {
  createIntentPlatformInventoryParticipant,
  createIntentWorkflowGraphValidation,
} from '@/modules/intent/composition'
import { composeIntentMaintenanceSnapshotQueriesFor } from '@/modules/intent/composition/maintenance'
import {
  composeIntentApplyResourceBinding,
  composeLegacyIntentSkillArtifactCompat,
  createPluginCachedPathReads,
  createSkillContentLocationQuery,
} from '@/modules/resource-catalog/composition/intentApply'
import { createMcpTransactionLifecycle } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { composeIntentPersistence } from '@/modules/intent/composition/persistence'
import { composeIntentContextResourceAuthorizationFactory } from '@/modules/resource-catalog/composition/intentContextAuthorization'
import { composeIntentQueuedResumption } from '@/modules/intent/composition/queuedResumption'
import { composeIntentResourceCatalogBinding } from '@/modules/intent/composition/resourceCatalog'
import type { IntentSessionRouteDependencies } from '@/modules/intent/composition/routes'
import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import type { Logger } from '@/platform/logging/logger'
import type { DaemonDigitalEmployeeModules } from './digitalEmployee'
import type { DaemonObservationModules } from './observation'
import type { DaemonProviderCore, Actor } from './providerCore'
import type { DaemonResourceCatalogModules } from './resourceCatalog'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/composition'
import {
  createRuntimeAvailabilityLookup,
  createRuntimeProfileRows,
} from '@/modules/runtime-management/composition/runtimeProfileRows'

export interface DaemonIntentInput {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly configuration: ApplicationConfigurationQueries
  readonly log: Pick<Logger, 'warn'>
  readonly core: Pick<DaemonProviderCore['identityAccess'], 'contexts' | 'directAuthority'>
  /** RFC-472: intent's owner-admission port, satisfied by identity-access and injected by the application root
   *  (RFC-380: bundles other than the provider core never import identity-access). */
  readonly ownerAdmission: IntentDispatchDeps['ownerAdmission']
  /** RFC-659: identity-access's account reads (the provider core's factory reference) for the workgroup apply arm. */
  readonly accounts: DaemonProviderCore['accountReads']
  readonly resources: Pick<
    DaemonResourceCatalogModules,
    | 'resourceCatalog'
    | 'agentCatalog'
    | 'skillCatalog'
    | 'mcpCatalog'
    | 'pluginCatalog'
    | 'workflowCatalog'
    | 'workgroupCatalog'
    | 'capabilityTemplateOperations'
    | 'developmentConfigOperations'
  >
  readonly observation: Pick<
    DaemonObservationModules,
    'intentSystemAgentBinding' | 'intentHttpSystemAgentBinding'
  >
  readonly digitalEmployee: Pick<DaemonDigitalEmployeeModules, 'platformInventory'>
  readonly adapters: {
    /** RFC-432: the deployment's intent artifact family, built for this session. */
    readonly intentArtifacts: IntentArtifactSelection
    readonly httpTurnFixture?: Parameters<
      DaemonObservationModules['intentHttpSystemAgentBinding']['withFixture']
    >[0]
  }
  /** RFC-668: the application's `/ws/intent-sessions` topic. */
  readonly realtime: IntentSessionsRealtimeTopic
  /**
   * RFC-713: the application's work admission — every Intent turn (HTTP launches, chained successors, queued
   * resumption) runs as its abortable work.
   */
  readonly applicationWork: ApplicationWork
}

export function composeDaemonIntentModules(input: DaemonIntentInput) {
  const { db, appHome, configuration, core, ownerAdmission, resources, observation } = input
  const authorityFor = (actor: Actor) =>
    core.directAuthority.authenticatedAuthorityForLegacyProjection(actor)
  const resourceCatalogFor = composeIntentResourceCatalogBinding({
    resourceCatalog: resources.resourceCatalog,
    identityAccess: core,
    catalogs: {
      agents: resources.agentCatalog.queries,
      skills: resources.skillCatalog.queries,
      skillFiles: resources.skillCatalog.fileQueries,
      mcps: resources.mcpCatalog.queries,
      plugins: resources.pluginCatalog.queries,
      workflows: resources.workflowCatalog.queries,
      workgroups: resources.workgroupCatalog.queries,
    },
  })
  const persistence = composeIntentPersistence({
    db,
    contextAuthorization: composeIntentContextResourceAuthorizationFactory(),
    // RFC-568: Resource Catalog's agent query factory (agent port names for the resource catalog view).
    createAgentExecutionQueries,
    // RFC-666: Runtime Management's runtime registry rows (turn runtime resolution and inventory).
    createRuntimeRows: createRuntimeProfileRows,
  })
  const graphValidation = createIntentWorkflowGraphValidation({
    validationQueries: resources.workflowCatalog.validationQueries,
    workflowQueries: resources.workflowCatalog.queries,
    authorityFor,
  })
  // RFC-523: the daemon composes what intent apply used to build when given none — the legacy skill artifact binding, and
  // the resource session binding over the selected artifact owners (a fresh MCP transaction lifecycle, as before).
  // RFC-595: the lifecycle takes Resource Catalog's skill content-location query from here, not from inside Intent's
  // composition. RFC-666: and Resource Catalog's plugin cached-path read (the journal roll-forward's publication check).
  const artifacts = composeIntentApplyArtifactLifecycle({
    db,
    appHome,
    content: input.adapters.intentArtifacts.artifactContent,
    legacySkillArtifacts: composeLegacyIntentSkillArtifactCompat(db),
    skillContentLocations: createSkillContentLocationQuery(db),
    pluginCachedPaths: createPluginCachedPathReads(db),
  })
  // RFC-666: the agent arm checks a referenced runtime through Runtime Management's in-transaction lookup.
  const applyOperations = composeIntentApplyOperations({
    db,
    resources: composeIntentApplyResourceBinding({
      db,
      accounts: input.accounts,
      runtimeLookup: createRuntimeAvailabilityLookup,
      mcpLifecycle: createMcpTransactionLifecycle(),
      pluginArtifacts: input.adapters.intentArtifacts.pluginArtifacts,
      skillArtifacts: input.adapters.intentArtifacts.skillArtifacts,
      aclIdentities: resources.resourceCatalog.persistence.identities,
    }),
    artifacts,
  })
  const platformInventory = createIntentPlatformInventoryParticipant({
    authorityFor,
    capabilityTemplates: resources.capabilityTemplateOperations,
    developmentConfig: resources.developmentConfigOperations,
    digitalEmployee: input.digitalEmployee.platformInventory,
  })
  const dumpAuxiliary = composeIntentDumpAuxiliaryQueries({
    persistence,
    configuration,
    platformInventory,
  })
  const events = createIntentSessionWsPublisher(input.realtime)
  // RFC-699 (RFC-294 S20, intent): one turn activity per application — the HTTP and the queued-recovery families share
  // its runtime slots and abort controllers.
  const turnActivity = createIntentTurnActivity()
  // RFC-713: a successor the closed admission refused stays queued; the queued resumption (below) retries it.
  const deferQueued = (sessionId: string): void => queuedResumption.enqueue([sessionId])
  const dispatch: Omit<IntentDispatchDeps, 'configSnapshot'> = Object.freeze({
    persistence,
    events,
    turnActivity,
    work: input.applicationWork,
    deferQueued,
    ownerAdmission,
    appHome,
    runtimeResolver: composeIntentTurnRuntimeResolver(
      persistence,
      observation.intentSystemAgentBinding.bindRuntime,
    ),
    systemAgents: observation.intentSystemAgentBinding.family,
    dumpAuxiliary,
    graphValidation,
    resourceCatalogFor,
  })
  // A fixture replaces only the HTTP family; its paired resolver uses that same binding.
  const httpBinding =
    input.adapters.httpTurnFixture === undefined
      ? observation.intentHttpSystemAgentBinding
      : observation.intentHttpSystemAgentBinding.withFixture(input.adapters.httpTurnFixture)
  const routes: IntentSessionRouteDependencies = Object.freeze({
    appHome,
    configuration,
    events,
    ownerAdmission,
    directAuthority: core.directAuthority,
    intentApply: applyOperations,
    intentPersistence: persistence,
    turnActivity,
    work: input.applicationWork,
    deferQueued,
    intentTurnRuntime: Object.freeze({
      runtimeResolver: composeIntentTurnRuntimeResolver(persistence, httpBinding.bindRuntime),
      systemAgents: httpBinding.family,
      dumpAuxiliary,
      graphValidation,
    }),
    resourceCatalogFor,
  })
  const maintenance = composeIntentMaintenanceSnapshotQueriesFor({
    db,
    createAgentExecutionQueries,
    createRuntimeRows: createRuntimeProfileRows,
    activity: applyOperations,
  })
  const queuedResumption = composeIntentQueuedResumption({
    configuration,
    async resume(sessionIds, config) {
      // RFC-713: the sessions a closed admission deferred come back for the resumption to retry.
      return await resumeQueuedIntentWorkingSets(
        { ...dispatch, configSnapshot: config },
        sessionIds,
      )
    },
    // RFC-713: a restarted handle (a source reopened after a failed switch) lists what is still queued.
    relist: () => persistence.listQueuedWorkingSetSessionIds(),
    onError(error) {
      input.log.warn('queued intent working-set admission failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  return Object.freeze({
    persistence,
    resourceCatalogFor,
    graphValidation,
    dumpAuxiliary,
    events,
    applyOperations,
    dispatch,
    routes,
    maintenance,
    queuedResumption,
  })
}

export type DaemonIntentModules = ReturnType<typeof composeDaemonIntentModules>
