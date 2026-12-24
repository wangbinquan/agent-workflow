import { createCrewStationMcpDiagnosticRunner } from '@/modules/task-execution/composition/crewstationMcpDiagnosticRunner'
import { Paths } from '@/platform/configuration/installationPaths'
import { createContentHumanGateArtifactStore } from '@/modules/collaboration/composition/contentArtifacts'
import { createActiveHistoryRestrictionProvider } from '@/modules/system-operations/composition/epochInstallation'
import {
  createContentStore,
  createObjectContentTransport,
  contentExclusive,
} from '@/platform/content/composition'
import { composeHumanGateTaskLockPort } from '@/modules/task-execution/composition'
import { composeHostedWorkflowArchiveExport } from './backupArchiveMembers'
import { composeRepositoryWorkspacePorts } from './repositoryWorkspacePorts'
import { createCrewStationMcpDiagnostics } from '@/modules/resource-catalog/composition/crewstationMcpDiagnostics'
import { createLogger } from '@/platform/logging/logger'
import { createMaterializingSpaces } from '@/platform/workspace/materializingSpaces'
import { composeCrewStationRecovery } from '@/modules/task-execution/composition/crewstationRecovery'
import { createHostedScriptFixtureProcess } from '@/modules/task-execution/composition/programTools'
import {
  composeCrewStationCredentialAdapters,
  composeCrewStationRecoveryRequester,
  composeCrewStationSourceTokenVerifier,
  crewStationPlatformSourceAudiences,
} from '@/modules/identity-access/composition/authentication'
import { composeCrewStationTaskInputFiles } from '@/modules/task-execution/composition/crewstationTaskInputFiles'
import { composeCrewStationDatabaseBackups } from '@/modules/system-operations/composition/crewstationDatabaseBackups'
import { composeSelectedDaemonDatabaseInstallation } from '@/modules/system-operations/composition/daemonDatabaseInstallation'
import { composeCrewStationObjectPublications } from '@/modules/system-operations/composition/crewstationObjectPublications'
import type { RestoreNormalizationParticipant } from '@/modules/system-operations/composition/required-ports'
import { composeRestoreNormalization } from './restoreDrivers'
import { composeCrewStationHumanGateRecovery } from '@/modules/collaboration/composition/crewstationHumanGateRecovery'
import { composeCrewStationNodeEventArchive } from '@/modules/task-execution/composition/crewstationNodeEventArchive'
import {
  composeCrewStationEventIngress,
  readCrewStationEventSources,
  validateCrewStationEventSubscriptions,
} from '@/modules/integration/composition/crewstationEvents'
import { composeCrewStationDevelopmentAdapters } from '@/modules/integration/composition'
import { composeCrewStationReviewArtifacts } from '@/modules/collaboration/composition/crewstationReviewArtifacts'
import {
  composeCrewStationCodeReviewArtifacts,
  createCallGraphIndexCache,
} from '@/modules/workspace-insight/composition'
import { getLogicalSchemaContract, persistenceSchemaBinding } from './persistenceSchema'
import { composeCrewStationMaintenanceDescriptor } from './crewstationMaintenance'
import {
  composeCrewStationResourceArtifacts,
  createHostedNativePluginReader,
} from '@/modules/resource-catalog/composition'
import {
  composeCrewStationIntentArtifacts,
  composeCrewStationIntentPluginRetention,
} from '@/modules/intent/composition/crewstationArtifacts'
import { composeCrewStationTaskArchive } from '@/modules/task-execution/composition/crewstationArchive'
import { z } from 'zod'
import type { DeploymentProfile } from './deploymentProfile'
import { composeCrewStationResourceContent } from '@/modules/resource-catalog/composition/skillContentBinding'
import {
  HOSTED_TASK_CONTRACT_VERSION,
  composeCrewStationSystemSelections,
  prepareCrewStationDatabase,
  readCrewStationEnvironment,
} from '@/modules/system-operations/composition/crewstationDeployment'
import { createCrewStationBusinessExecution } from '@/platform/crewstation/businessExecution'
import {
  composeCrewStationWorkspaceOwner,
  composeRemoteRepositoryMirrors,
  createHostedWorkspaceOwnerQueries,
  idleRepositoryMirrorRefresh,
} from '@/modules/source-control/composition'
import { createCrewStationObjectStorage } from '@/platform/crewstation/objectStorage'
import {
  createHostedGitCommandEnvironment,
  createHostedGitAgentEnvironment,
} from '@/modules/source-control/composition/crewstationGitCredentials'
import { composeCrewStationExecutionOwner } from '@/modules/task-execution/composition/crewstationExecution'
import { composeCrewStationRunFamilySelections } from './runFamilyProviders'
import { composeCrewStationMaterialObjects } from '@/modules/task-execution/composition/crewstationMaterialObjects'
import { runtimeCapabilityFacts } from '@/modules/runtime-management/composition/runtimeDrivers'
import { composeLocalTaskAgentRuntimeBindings } from '@/modules/runtime-management/composition/taskAgentRuntimeBindings'
import { selectExecutionInitialization } from './executionInitialization'
import { createCrewStationObserverProgramFactory } from '@/modules/event-center/composition'
import {
  composeCrewStationDevelopmentWorkspaces,
  composeCrewStationDevelopmentEvidence,
  createCrewStationVerificationCommandEffectsFactory,
  composeCrewStationEvidenceStaging,
} from '@/modules/development-automation/composition'
import { composeCrewStationEmployeeContent } from '@/modules/digital-employee/composition'
import { HostedRuntimeCapabilitiesSchema } from '@/modules/runtime-management/composition/crewstationRuntimeManagement'
import type { HostedRuntimeCapabilities } from '@/modules/runtime-management/public/types'
import { composeStreamTaskRuntimeInventoryContent } from '@/modules/task-execution/composition/taskRuntimeInventoryContent'

/** RFC-370 v3 V5: owner restore-normalization participants for the CS RFC-042
 * restore Job (`agent-workflow migrate` with CS_DATABASE_RESTORE_REFERENCE). */
export function composeCrewStationRestoreNormalization(): readonly RestoreNormalizationParticipant[] {
  return composeRestoreNormalization()
}

const Profiles = z
  .array(
    z.object({
      protocol: z.enum(['opencode', 'claude-code']),
      model: z.string().nullable(),
      agentProfileId: z.guid({ error: 'Invalid uuid' }).meta({ format: 'uuid' }),
    }),
  )
  .min(1)

/** The only hosted assembly root. Business applications consume the same
 * owner ports as standalone; no deployment branch enters a task or engine. */
export async function composeCrewStationProfile(
  env: Readonly<Record<string, string | undefined>>,
): Promise<DeploymentProfile> {
  const environment = readCrewStationEnvironment(env)
  if (environment.objectsUrl === null || environment.objectSpaceId === null)
    throw new Error('CS_OBJECTS_URL and CS_OBJECT_SPACE_ID are required for hosted artifacts')
  const profiles = Profiles.parse(JSON.parse(env.AW_AGENT_PROFILES ?? '[]'))
  const eventSources = readCrewStationEventSources(JSON.parse(env.AW_EVENT_SOURCES ?? '[]'))
  validateCrewStationEventSubscriptions(eventSources, JSON.parse(env.AW_EVENT_TYPE_IDS ?? '[]'))
  const profileKeys = profiles.map((profile) => `${profile.protocol}:${profile.model ?? ''}`)
  if (new Set(profileKeys).size !== profileKeys.length)
    throw new Error('AW_AGENT_PROFILES contains duplicate runtime/model mappings')
  const prepared = await prepareCrewStationDatabase({
    contract: getLogicalSchemaContract(),
    liveSchema: persistenceSchemaBinding,
    environment,
    schema: 'verify',
    env,
  })
  const system = await composeCrewStationSystemSelections({
    environment,
    prepared,
    liveSchema: persistenceSchemaBinding,
  })
  const db = system.database
  const historyRestrictions = createActiveHistoryRestrictionProvider()
  const initialized = selectExecutionInitialization(system.executionAuthority)
  const fence = system.mutationFence
  const api = createCrewStationBusinessExecution(system.platform)
  const capabilities = async () =>
    HostedRuntimeCapabilitiesSchema.parse(
      await system.platform.get('/v3/business-execution/capabilities'),
    )
  // The control plane serves reads even while the platform API is down; the
  // capability snapshot is re-read before every dispatch (§9.2 V7).
  const initialCapabilities = await capabilities().catch(
    (): HostedRuntimeCapabilities => ({
      protocolVersion: 3,
      releaseId: 'unavailable',
      agentProfiles: [],
    }),
  )
  const objects = createCrewStationObjectStorage({ baseUrl: environment.objectsUrl, fence })
  const objectPublications = composeCrewStationObjectPublications({
    db,
    fence,
    objects,
    sealer: system.secretBox,
  })
  const publications = objectPublications.publications
  const resources = composeCrewStationResourceContent({ db })
  // Scratch owners' parents follow the running release; its id never changes
  // within a process and is re-read until the platform answers.
  let releaseId: string | null =
    initialCapabilities.releaseId === 'unavailable' ? null : initialCapabilities.releaseId
  const workspace = composeCrewStationWorkspaceOwner({
    taskPorts: composeRepositoryWorkspacePorts(db),
    db,
    api,
    fence,
    secretBox: system.secretBox,
    installation: `${environment.project}/${environment.service}`,
    taskContractVersion: HOSTED_TASK_CONTRACT_VERSION,
    release: async () =>
      (releaseId ??= await capabilities().then(
        (current) => current.releaseId,
        () => null,
      )),
    // §10 V21 (CS RFC-043): durable parents follow the task image this
    // release declares, once the platform can upgrade a parent's image.
    taskImage: async () => {
      const current = await capabilities()
      return current.runtimeImageUpgrade === 1 ? (current.taskRuntimeImageVersionId ?? null) : null
    },
    commandEnvironment: createHostedGitCommandEnvironment(env.AW_GIT_CREDENTIAL_BINDINGS),
  })
  // §9.2 V7 (CS RFC-027): during a migration or restore freeze this release
  // drains its own parents under the freeze's stop authority; the platform's
  // barrier only proves them stopped.
  system.executionAuthority.drainMigrationWith(
    workspace.migrationDrain(createLogger('crewstation-migration-drain')),
  )
  const materialObjects = composeCrewStationMaterialObjects({ api, publications })
  const execution = composeCrewStationExecutionOwner({
    commands: workspace.commands,
    runtimes: runtimeCapabilityFacts,
    log: createLogger('crewstation-execution'),
    materialEnvironment: createHostedGitAgentEnvironment(env.AW_GIT_CREDENTIAL_BINDINGS),
    materialFiles: materialObjects.files,
    db,
    fence,
    api,
    objects,
    publications,
    profiles,
    capabilities,
    initialCapabilities,
    workspaces: workspace.workspaces,
    taskDeletionRepositories: workspace.deletionRepositories,
    // RFC-725: Source Control's interpretation of workspace references. RFC-733: every hosted receiver below that needs
    // one takes the same participant; none gets a closure of its own.
    locations: workspace.locations,
    skills: resources.resourcePackageSkillContent,
    // Deferred until dispatch: plugin installation itself uses execution.helper.
    // All owners are initialized before this composition is returned to startup.
    pluginFiles: (plugin) => createHostedNativePluginReader(resourceArtifacts.generations)(plugin),
    runtimeBindingsFor: (binding) =>
      composeLocalTaskAgentRuntimeBindings({
        persistence: binding.nodeRunRuntime,
        registry: binding.runtimeRegistry,
        readBinaryConfiguration: async () => undefined,
      }).bindings,
  })
  const evidence = composeCrewStationDevelopmentEvidence({
    db,
    objects,
    publications,
    helper: execution.helper,
    locations: workspace.locations,
    openFile: workspace.openFile,
    writeFile: (reference, stream, facts) => workspace.writeStream(reference, stream, facts),
  })
  const staging = composeCrewStationEvidenceStaging({
    helper: execution.helper,
    evidence: evidence.evidenceArtifacts,
    locations: workspace.locations,
  })
  const adapters = composeCrewStationDevelopmentAdapters({ helper: execution.helper, staging })
  const reviewArtifacts = composeCrewStationReviewArtifacts({ db, objects, publications })
  const resourceArtifacts = composeCrewStationResourceArtifacts({
    db,
    fence,
    objects,
    publications,
    helper: execution.helper,
    locations: workspace.locations,
    openFile: workspace.openFile,
    retainedReferences: composeCrewStationIntentPluginRetention(db),
  })
  const archivedNodeEvents = composeCrewStationNodeEventArchive({
    db,
    fence,
    objects,
    publications,
  })
  const contentStore = createContentStore({
    db,
    exclusive: contentExclusive(Paths.root),
    policy: { inlineMaxBytes: 64 * 1024, externalKind: 'object' },
    transports: { object: createObjectContentTransport(objects) },
    objectPublicationEpoch: () => fence.current().epoch,
  })
  // RFC-710: the host's materialization leases — the workspace binding's maintenance predicate reads the same table the
  // applications' writers and the sessions' maintenance snapshots take through the host state.
  const materializingSpaces = createMaterializingSpaces()
  // RFC-432: the four session-scoped workspace selections are stated as closures over the objects built here.
  const {
    repositoryPublicationTransport,
    developmentWorkspaceRepositoryPreparation,
    repositoryPreparationEffects,
    scratchWorkspaceEffects,
    repositoryRemote,
    ...workspaceSelections
  } = workspace.bind(materializingSpaces)
  const developmentWorkspaces = composeCrewStationDevelopmentWorkspaces({
    helper: execution.helper,
    applicationRootReference: workspace.locations.reference('development:shared', '/work'),
    locations: workspace.locations,
    readFile: workspace.readFile,
    // RFC-370 §9.2 V3: large tree-operation inputs travel as volume files.
    writeFile: workspace.writeFile,
  })
  const databaseBackup = composeCrewStationDatabaseBackups({
    contract: getLogicalSchemaContract(),
    schemaHistory: persistenceSchemaBinding.history,
    db,
    runtime: prepared.runtime.runtime,
    fence,
    objects,
    publications,
    installation: `${environment.project}/${environment.service}`,
    objectSpaceId: environment.objectSpaceId,
    secretKey: environment.secretKey,
    // RFC-717: the hosted archive's only member besides the database (Resource Catalog's workflow export).
    workflows: composeHostedWorkflowArchiveExport(),
  }).backup
  const intentArtifacts = composeCrewStationIntentArtifacts(resourceArtifacts.intent)
  // RFC-709: the host's call-graph index cache over the task volumes; hosted maintenance never invalidates it (as before).
  const callGraphIndex = createCallGraphIndexCache()
  return {
    kind: 'crewstation',
    frontendMarker: 'crewstation',
    requiredProvider: 'postgresql',
    async probeHost({ log }) {
      log.info('execution runs on the platform; local git and runtime probes skipped')
      return null
    },
    listen: { host: '0.0.0.0', port: environment.port },
    selections: {
      // RFC-432: session-scoped selections — closures over the objects this profile built.
      contentStore: () => contentStore,
      taskInputFiles: composeCrewStationTaskInputFiles({ db, publications }),
      databaseBackup: () => databaseBackup,
      archivedNodeEvents,
      runtimeInventoryContent: composeStreamTaskRuntimeInventoryContent(),
      humanGateArtifactRecovery: composeCrewStationHumanGateRecovery({
        historyRestrictions,
        db,
        taskLock: composeHumanGateTaskLockPort,
        fence,
        artifacts: createContentHumanGateArtifactStore({ db, content: contentStore }),
      }),
      beforeEventObservationWrite: (tx) => fence.assertHeld(tx, fence.current()),
      crewStationEvents: composeCrewStationEventIngress({
        db,
        fence,
        installationId: `${environment.project}/${environment.service}`,
        sources: eventSources,
        verifySource: composeCrewStationSourceTokenVerifier({
          jwksUrl: environment.jwksUrl,
          audience: crewStationPlatformSourceAudiences(environment),
          source: { project: 'platform', service: 'cs-events' },
        }).verify,
      }),
      applicationConfiguration: system.applicationConfiguration,
      // RFC-532: the release Job installed the database; the daemon prepares it through the installation port.
      databaseInstallation: composeSelectedDaemonDatabaseInstallation(system.databaseInstallation),
      executionAuthority: initialized.authority,
      initializeExecution: initialized.initialize,
      ...execution.selections,
      // RFC-489: the hosted System Agent family and runtime management pair Task Execution's hosted openers with
      // runtime-management's hosted contents and management; bootstrap is the only place both meet.
      ...composeCrewStationRunFamilySelections(execution.hostedAgents),
      // MCP diagnostics are a Resource Catalog capability running on the shared
      // hosted Agent execution; bootstrap is the only place both meet.
      mcpDiagnostics: createCrewStationMcpDiagnostics({
        ...execution.hostedAgents,
        createExecution: (extra) =>
          createCrewStationMcpDiagnosticRunner({
            ...execution.hostedAgents,
            workspaces: workspace.workspaces,
            ...extra,
          }),
      }),
      hostedBackgroundOwners: [
        ...execution.backgroundOwners,
        // §9.2 V3: pause idle parents, finish lost closes (Source Control),
        // judged by Task Execution's volume-use facts.
        workspace.lifecycleOwner(execution.volumeActivity, {
          log: createLogger('crewstation-workspace-lifecycle'),
        }),
      ],
      taskRecovery: composeCrewStationRecovery({
        db,
        fence,
        platform: system.platform,
        api,
        log: createLogger('crewstation-recovery'),
        requesterFor: (identityAccess) =>
          composeCrewStationRecoveryRequester({ db, identityAccess }),
        // RFC-565: Source Control's hosted workspace owner read, built on the deployment's database.
        workspaceOwners: createHostedWorkspaceOwnerQueries(db),
      }),
      // RFC-429: reads, attempt contexts and mission input blobs are members of evidenceArtifacts.
      evidenceArtifacts: evidence.evidenceArtifacts,
      // RFC-431: graph-development artifacts share the hosted evidence store (standalone keeps its own root).
      graphDevelopmentArtifacts: evidence.evidenceArtifacts,
      reviewArtifacts: () => reviewArtifacts,
      // §10 V16: structural diffs and change narratives as object publications;
      // the code-review reads themselves arrive with the workspace selections.
      codeReviewArtifacts: composeCrewStationCodeReviewArtifacts({ objects, publications }),
      hostState: { callGraphIndex, materializingSpaces },
      taskArchive: composeCrewStationTaskArchive({
        db,
        fence,
        objects,
        publications,
        helper: execution.helper,
        locations: workspace.locations,
        workspaces: workspace.workspaces,
        openFile: workspace.openFile,
        reviewFiles: reviewArtifacts.archiveFiles,
        eventFiles: archivedNodeEvents.files,
      }),
      developmentPurposes: {
        requirement: {
          configurationFor: adapters.configurationFor,
          effects: adapters.requirement,
          staging: staging.factory,
          documentCommands: evidence.evidenceDocumentCommands,
        },
        pipeline: {
          configurationFor: adapters.configurationFor,
          effects: adapters.pipeline,
          staging: { collect: staging.factory, trigger: staging.factory, rerun: staging.factory },
        },
        approval: {
          configurationFor: adapters.configurationFor,
          effects: adapters.approval,
          staging: staging.factory,
        },
      },
      customObserverPrograms: createCrewStationObserverProgramFactory(execution.helper),
      // RFC-370 §10 V19: program tool contract fixtures run in the task image.
      programFixtureProcess: createHostedScriptFixtureProcess({ helper: execution.helper }),
      verificationCommands: createCrewStationVerificationCommandEffectsFactory({
        helper: execution.helper,
        locations: workspace.locations,
        retainWorkspace: workspace.retainWorkspace,
      }),
      ...composeCrewStationEmployeeContent({
        publications,
        objects,
        writeWorkspace: (reference, stream, facts) =>
          workspace.writeStream(reference, stream, facts),
      }),
      // RFC-433: the platform's master key box, handed to the daemon after its startup lock.
      secretBox: () => system.secretBox,
      credentials: composeCrewStationCredentialAdapters({
        jwksUrl: environment.jwksUrl,
        project: environment.project,
        service: environment.service,
        administratorSubjects: environment.adminSubjects,
      }),
      // RFC-430: package content is skillContent.packageContent; only the skill content is a selection.
      skillContent: () => resources.skillContent,
      pluginInstaller: resourceArtifacts.selections.pluginInstaller,
      resourcePackagePluginArtifacts: resourceArtifacts.selections.resourcePackagePluginArtifacts,
      resourcePackageSkillArtifacts: () =>
        resourceArtifacts.selections.resourcePackageSkillArtifacts,
      intentArtifacts: () => intentArtifacts,
      maintenanceEffectsBootstrap: composeCrewStationMaintenanceDescriptor({
        database: prepared.databaseConfig,
        generationId: prepared.runtime.generation.payload.generationId,
        fence,
      }),
      ...workspaceSelections,
      // RFC-370: a run's isolated workspace belongs to its remote process until that ends, across restarts.
      isolationWorkspaces: workspace.isolationWorkspaces(execution.isolationExecutions),
      // RFC-725: the daemon of a hosted deployment runs no git on workspaces — Source Control's explicit refusal.
      workspaceGitOperations: workspace.gitOperations,
      repositoryPublicationTransport: () => repositoryPublicationTransport,
      developmentWorkspaceRepositoryPreparation: () => developmentWorkspaceRepositoryPreparation,
      repositoryPreparationEffects: () => repositoryPreparationEffects,
      scratchWorkspaceEffects: () => scratchWorkspaceEffects,
      // RFC-531: remote reads over the hosted workspace's remote, built over each session's own repository store (the
      // registered repositories live in that session's database); no mirror to refresh (tasks fetch in their volumes),
      // so every session gets the one idle handle.
      repositoryMirrors: (session) =>
        composeRemoteRepositoryMirrors({
          store: session.store,
          remote: repositoryRemote,
          secretBox: session.secretBox,
          appHome: session.appHome,
        }),
      repositoryMirrorRefresh: () => idleRepositoryMirrorRefresh,
      // RFC-430: automation contents are actionWorkspaceEffects.contents; only the two selections are given.
      actionWorkspaceEffects: developmentWorkspaces.actionWorkspaceEffects,
      repositoryBaselines: developmentWorkspaces.repositoryBaselines,
    },
  }
}
