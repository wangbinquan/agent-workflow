import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import type { DigitalEmployeeWriterInstallation as ImportedDigitalEmployeeWriterInstallation } from '@/modules/digital-employee/composition'
// RFC-383: one digital-employee module and its satellites per provider session.
import {
  composeDigitalEmployee,
  composeDigitalEmployeeWriterCutoverFor,
  createEmployeeReactionRoundQueries,
  composeDigitalEmployeePlatformInventoryParticipant,
  composeDigitalEmployeeBootstrapReadsFor,
  composeDigitalEmployeeTaskCatalogSource,
  createProcessEmployeeFacts,
  createCaseMembership,
  type CaseMembership,
  type DigitalEmployeeAclResourceType,
  type DigitalEmployeeRoutePersistence,
} from '@/modules/digital-employee/composition'
import {
  composeDevelopmentEmployeeWorkspace,
  createDevelopmentEmployeeCaseWorkspaceDetailReader,
} from '@/modules/development-automation/composition/digitalEmployeeWorkspace'
import { composeDevelopmentEmployeePlatformWorkItems } from '@/modules/development-automation/composition/digitalEmployeePlatformWorkItems'
import { composeDevelopmentEmployeeCaseDetailProjection } from '@/modules/development-automation/composition/employeeCaseDetailProjection'
import {
  composeReactionExecutionProvider,
  composeDatabaseDigitalEmployeeExecutionPorts,
} from '@/modules/task-execution/composition/digitalEmployeeExecution'
import { composeDigitalEmployeeBuiltinToolCatalog } from '@/modules/digital-employee/composition'
import {
  developmentEmployeeTypePackage,
  developmentEmployeeRuntimeCodec,
  developmentImplicitAgentContractDeclarations,
  developmentExecutionContractRegistrations,
} from '@/modules/development-automation/composition/employeeTypePackage'
import { composeExecutionContract } from '@/modules/execution-contract/composition'
import { createExecutionContractResourceAdapter } from '@/modules/resource-catalog/composition/executionContractResource'
import { createExecutionContractProgramFixtureAdapter } from '@/modules/task-execution/composition/executionContractFixture'
import { createArtifactProgramToolSource } from '@/modules/task-execution/composition/programTools'
import {
  bindEmployeeCaseWorkspaceParticipant,
  bindConflictMergeParticipant,
  bindChangeCandidateParticipant,
  bindCandidateDeliveryParticipant,
} from '@/modules/source-control/composition'
import { composeDevelopmentDeliveryDeps } from '@/modules/development-automation/composition/developmentDelivery'
import {
  ensureDigitalEmployeeAgentTemplates,
  DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS,
  digitalEmployeeBuiltinAgentSuccessorId,
  digitalEmployeeBuiltinToolConfiguration,
  digitalEmployeeAgentToolPresentation,
} from '@/modules/development-automation/public/participants'
import { composeDevelopmentActivityOperations } from '@/modules/development-automation/composition/activityOperations'
import { type DigitalEmployeeWorkStartPort } from '@/modules/integration/public/participants'
import { type ProviderResourceCatalogComposition } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import { resourceAclAudienceAuthority } from '@/modules/resource-catalog/composition/resourceAcl'
import { planMembersReplacement } from '@/modules/collaboration/composition'
import type { ResourceAcl, UpdateResourceAclBody } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import type { Logger } from '@/platform/logging/logger'
import type { SelectedDevelopmentPurposeRoot } from '../developmentPurposeRoot'
import type { DaemonProviderCore, Actor } from './providerCore'
import type { DaemonResourceCatalogModules } from './resourceCatalog'
import type { DaemonRepositoryCredentials } from './repositoryCredentials'
import type { DaemonIntegrationModules } from './integration'
import type { DaemonTaskExecutionModules } from './taskExecution'
import type { selectDevelopmentWorkspaceEffectBinding } from '@/modules/development-automation/composition'
import {
  composeGraphDevelopment,
  createGraphCaseIntake,
  graphEmployeeTypePackage,
  graphEmployeeRuntimeCodec,
  graphExecutionContractRegistrations,
  isGraphPlan,
} from '@/modules/development-automation/composition/graphDevelopment'
import { composeGraphBuiltinResources } from '@/modules/development-automation/composition/graphBuiltinResources'
import { mountAclEndpoints } from '@/modules/resource-catalog/composition'
import { createCommittedHumanInputQueries } from '@/modules/collaboration/composition'
import {
  createEmployeeExecutionArtifactQueries,
  createNodeOutputQueries,
  type TasksListRealtimeTopic,
} from '@/modules/task-execution/composition'
import { composeDesignAssistGeneration } from '@/modules/task-execution/composition/designAssistGeneration'
import { graphDevelopmentRequestArtifacts } from '@/modules/development-automation/composition/graphDevelopmentBindings'
import { composeBuiltinEmployeeJobs } from '@/modules/digital-employee/composition/builtinJobTemplates'
import { buildGraphDeliveryJobs } from '@/modules/development-automation/composition/graphDeliveryJob'
import {
  composeGraphDeliveryLifecycleTypePackage,
  composeGraphDeliveryLifecycleRuntimeCodec,
} from '@/modules/development-automation/composition/graphDeliveryLifecycle'

import type { DeploymentSelections } from '../deploymentProfile'
import { composeDevelopmentEmployeeStores } from '../developmentEmployeeStores'

type EmployeeOptions = Parameters<typeof composeDigitalEmployee>[0]
export interface DaemonDigitalEmployeeInput {
  readonly historyRestrictions: HistoryRestrictionPort
  /**
   * RFC-671: the application's tasks-list topic — an employee case's change and member change frames go there, with the
   * case's audience beside them (RFC-720: digital-employee's case membership computes it; the frames are bound here).
   */
  readonly tasksList: TasksListRealtimeTopic
  /** RFC-526: the deployment's workspace presence, for the task cancellation the reaction execution runs. */
  readonly workspacePresence: DeploymentSelections['workspacePresence']
  readonly graphAssist: Parameters<typeof composeDesignAssistGeneration>[0]
  /** RFC-713: the application's work admission (design-assist generations run as its abortable work). */
  readonly applicationWork: ApplicationWork
  // RFC-431: the deployment's selections arrive stated; this bundle substitutes no default.
  readonly verificationCommands: DeploymentSelections['verificationCommands']
  readonly repositoryRevisionContent: Parameters<typeof composeGraphDevelopment>[0]['content']
  readonly content: Parameters<typeof createCommittedHumanInputQueries>[0]['content']
  readonly writerInstallation: ImportedDigitalEmployeeWriterInstallation
  readonly db: PersistenceDb
  readonly appHome: string
  readonly configuration: ApplicationConfigurationQueries
  readonly log: Pick<Logger, 'info' | 'warn'>
  readonly typePackageDriftPolicy?: EmployeeOptions['typePackageDriftPolicy']
  readonly core: Pick<DaemonProviderCore, 'daemonActor'> &
    Pick<DaemonProviderCore['identityAccess'], 'userDirectory' | 'directAuthority'>
  readonly resources: Pick<
    DaemonResourceCatalogModules,
    | 'digitalEmployeeAgentTemplates'
    | 'resourceCatalog'
    | 'digitalEmployeeAcl'
    | 'builtinWorkflowCatalog'
  >
  readonly repository: Pick<
    DaemonRepositoryCredentials,
    | 'developmentDeliveryProvider'
    | 'developmentCodeHost'
    | 'repositoryPublicationTransport'
    | 'developmentWorkspaceRepositoryPreparation'
  >
  readonly integration: Pick<
    DaemonIntegrationModules,
    'eventCenter' | 'developmentToolConnections' | 'developmentApprovalGateway'
  >
  readonly taskExecution: Pick<
    DaemonTaskExecutionModules,
    'hostTasks' | 'routes' | 'readModels' | 'resources'
  >
  readonly developmentPurposeRoot: Pick<SelectedDevelopmentPurposeRoot, 'pipeline'>
  readonly workspaceEffects: ReturnType<typeof selectDevelopmentWorkspaceEffectBinding>
  readonly repositoryBaselines: DeploymentSelections['repositoryBaselines']
  readonly evidenceArtifacts: DeploymentSelections['evidenceArtifacts']
  readonly graphDevelopmentArtifacts: DeploymentSelections['graphDevelopmentArtifacts']
  // RFC-433: hosted remote-volume effects; standalone states null (each participant's per-request local effects).
  readonly repositoryCandidateEffects: DeploymentSelections['repositoryCandidateEffects']
  readonly conflictMergeWorkspaceEffects: DeploymentSelections['conflictMergeWorkspaceEffects']
  readonly adapters: Pick<
    DeploymentSelections,
    | 'employeePrograms'
    | 'employeeInputArtifacts'
    | 'employeeCaseWorkspaceEffects'
    | 'programFixtureProcess'
  >
  /**
   * RFC-633 §2.3 / D7: the session's "facts changed" sink (bootstrap binds run observation's hint
   * merger to it) — case outbox publications, rounds, metering, members, owner and approvals.
   */
  readonly processFactChanges?: ProcessFactChangeSink
}

/** RFC-383: the authoring, HTTP, work-start and OS worker all share this passive session graph. */
export function composeDaemonDigitalEmployeeModules(input: DaemonDigitalEmployeeInput) {
  const { db, appHome, resources, repository, integration, taskExecution, log } = input
  const factChanges =
    input.processFactChanges === undefined ? {} : { processFactChanges: input.processFactChanges }
  const graphDeliveryTypePackage =
    composeGraphDeliveryLifecycleTypePackage(graphEmployeeTypePackage)
  // RFC-616: the module and its process facts are handed the same registered types.
  const typePackages = [
    developmentEmployeeTypePackage,
    graphEmployeeTypePackage,
    graphDeliveryTypePackage,
  ]
  const typeCodecs = [
    developmentEmployeeRuntimeCodec,
    composeGraphDeliveryLifecycleRuntimeCodec(graphEmployeeRuntimeCodec),
  ]
  const employeePrograms = input.adapters.employeePrograms
  const programToolSource = createArtifactProgramToolSource(employeePrograms)
  const executionContracts = composeExecutionContract({
    resources: createExecutionContractResourceAdapter(
      db,
      developmentImplicitAgentContractDeclarations,
    ),
    registrations: [
      ...developmentExecutionContractRegistrations,
      ...graphExecutionContractRegistrations,
    ],
    programFixtures: createExecutionContractProgramFixtureAdapter({
      appHome,
      programs: programToolSource,
      process: input.adapters.programFixtureProcess,
    }),
  })
  const legacyPlatformTools = composeDigitalEmployeeBuiltinToolCatalog({
    templateHelpers: {
      DIGITAL_EMPLOYEE_AGENT_TEMPLATE_IDS,
      digitalEmployeeBuiltinAgentSuccessorId,
      digitalEmployeeBuiltinToolConfiguration,
      digitalEmployeeAgentToolPresentation,
    },
    agentTemplates: resources.digitalEmployeeAgentTemplates,
    typePackageDescriptorJsons: async () => [
      ...(await composeDigitalEmployeeBootstrapReadsFor(db).listTypePackageDescriptorJsons()),
      developmentEmployeeTypePackage.descriptorJson,
      graphDeliveryTypePackage.descriptorJson,
    ],
  })
  const graphPlatformTools = composeGraphBuiltinResources({
    agents: resources.digitalEmployeeAgentTemplates,
    workflows: resources.builtinWorkflowCatalog,
  })
  const platformTools: typeof legacyPlatformTools = {
    async load() {
      await ensureDigitalEmployeeAgentTemplates(resources.digitalEmployeeAgentTemplates)
      await legacyPlatformTools.load()
      await graphPlatformTools.load()
    },
    listJson(ref, item) {
      return JSON.stringify([
        ...JSON.parse(legacyPlatformTools.listJson(ref, item)),
        ...JSON.parse(graphPlatformTools.listJson(ref, item)),
      ])
    },
    getRevisionJson(ref) {
      return graphPlatformTools.getRevisionJson(ref) ?? legacyPlatformTools.getRevisionJson(ref)
    },
    isPlatformTool(id) {
      return graphPlatformTools.isPlatformTool(id) || legacyPlatformTools.isPlatformTool(id)
    },
    resolveCompatibleRevisionJson(...args) {
      // RFC-628: graph tools map their own upgrade successors (type-v2 → type-v3), like the
      // listing and revision reads above; everything else stays with the generated catalog.
      return (
        graphPlatformTools.resolveCompatibleRevisionJson?.(...args) ??
        legacyPlatformTools.resolveCompatibleRevisionJson?.(...args) ??
        null
      )
    },
  }
  const writerCutover = composeDigitalEmployeeWriterCutoverFor(db, input.writerInstallation)
  const employeeInputArtifacts = input.adapters.employeeInputArtifacts
  const reactionRounds = createEmployeeReactionRoundQueries(db)
  // RFC-664: digital employee's case workspace and work item rows (the approval writes tell the session's sink) and source
  // control's repository location, on the root handle — the graph, the workspace, the work items and the detail reader.
  const employeeStores = composeDevelopmentEmployeeStores(db, input.processFactChanges)
  // RFC-527: the deployment's selections (standalone: the local effects).
  const conflictMerge = bindConflictMergeParticipant({
    effects: input.conflictMergeWorkspaceEffects,
  })
  const candidateEffects = input.repositoryCandidateEffects
  const sourceControl = bindEmployeeCaseWorkspaceParticipant({
    publicationTransport: repository.repositoryPublicationTransport,
    effects: input.adapters.employeeCaseWorkspaceEffects,
  })
  const candidates = {
    ...bindChangeCandidateParticipant({ candidateEffects }),
    ...bindCandidateDeliveryParticipant({
      candidateEffects,
      publicationTransport: repository.repositoryPublicationTransport,
    }),
  }
  const humanInputs = createCommittedHumanInputQueries({
    db,
    content: input.content,
    // RFC-485: task-execution's node-output reads, the one factory these queries use.
    taskExecutionParticipants: { createNodeOutputQueries },
  })
  const graphArtifacts = input.graphDevelopmentArtifacts
  // RFC-720: the case membership rules are digital-employee's application use case. Bootstrap binds its three ports —
  // identity-access's user directory, Collaboration's replacement rule and the application's tasks-list topic (the
  // frames and their delivery context stay here, RFC-671) — and hands it to the routes and the graph design.
  const caseMembership = createCaseMembership({
    directory: input.core.userDirectory,
    planner: planMembersReplacement,
    announcements: {
      membersChanged: (caseId, visibleUserIds) =>
        input.tasksList.publish(
          { type: 'employee-case.members.changed', caseId },
          { kind: 'employee-case.members-changed-audience', caseId, visibleUserIds },
        ),
      caseChanged: (caseId, visibleUserIds) =>
        input.tasksList.publish(
          { type: 'employee-case.changed', caseId },
          { kind: 'employee-case.members-changed-audience', caseId, visibleUserIds },
        ),
    },
    log,
  })
  const graphCases = createGraphCaseIntake({
    readCase: (caseId) => module.runtime.queries.getCase(caseId),
    owner: (caseId) => module.runtime.queries.getCaseAcl(caseId),
    launchWork: (request) => module.runtime.commands.launchWork(request),
    // RFC-663: a daemon-internal cancel, not an inbound request — no operation context.
    cancelTask: (taskId) => taskExecution.routes.tasks.cancel(taskId, null),
    events: integration.eventCenter.participant,
    humanInputs,
    artifacts: graphDevelopmentRequestArtifacts(graphArtifacts),
  })
  const graph = composeGraphDevelopment({
    db,
    appHome,
    work: input.applicationWork,
    cases: graphCases,
    readCase: (caseId) => module.runtime.queries.getCase(caseId),
    artifacts: graphArtifacts,
    pipelineArtifacts: input.evidenceArtifacts,
    rounds: reactionRounds,
    humanInputs,
    executions: createEmployeeExecutionArtifactQueries(db, input.content),
    workspace: {
      factory: input.workspaceEffects.automationWorkspaceEffects,
      sourceControl,
      repositoryPreparation: repository.developmentWorkspaceRepositoryPreparation,
      inputArtifacts: employeeInputArtifacts,
    },
    candidates,
    publication: {
      async remoteUrl(repositoryId) {
        const binding = await repository.developmentDeliveryProvider.resolveRepository(repositoryId)
        if (!binding) throw new Error('graph-publication-repository-missing')
        return binding.remoteUrl
      },
    },
    content: input.repositoryRevisionContent,
    verification: input.verificationCommands,
    assist: composeDesignAssistGeneration(input.graphAssist),
    stores: employeeStores,
    changed: (caseId) => caseMembership.announceCaseChanged(module.runtime, caseId),
  })
  const employeeWorkspace = composeDevelopmentEmployeeWorkspace({
    automationWorkspaceEffects: input.workspaceEffects.automationWorkspaceEffects,
    stores: employeeStores,
    appHome,
    reactionRounds,
    inputArtifacts: employeeInputArtifacts,
    repositoryPreparation: repository.developmentWorkspaceRepositoryPreparation,
    sourceControl,
    conflictMerge,
    graphDelivery: graph.care,
  })
  const reactionExecution = composeReactionExecutionProvider({
    ...composeDatabaseDigitalEmployeeExecutionPorts(db),
    ...taskExecution.hostTasks,
    programs: programToolSource,
    tasks: taskExecution.routes.tasks,
    workspace: {
      prepare: (request) =>
        isGraphPlan(request.planJson)
          ? graph.workspace.prepare(request)
          : employeeWorkspace.prepare(request),
      async validate(request) {
        const frozen = await reactionRounds.frozenPlan(request.roundRef)
        return frozen && isGraphPlan(frozen.planJson)
          ? await graph.workspace.validate(request)
          : await employeeWorkspace.validate(request)
      },
    },
    committedProgress: graph.progress,
    executionContracts,
  })
  const employeePlatformWorkItems = composeDevelopmentEmployeePlatformWorkItems({
    automationWorkspaceEffects: input.workspaceEffects.automationWorkspaceEffects,
    repositoryBaselines: input.repositoryBaselines,
    evidenceArtifacts: input.evidenceArtifacts,
    stores: employeeStores,
    appHome,
    reactionRounds,
    approvalGateway: integration.developmentApprovalGateway,
    ...composeDevelopmentDeliveryDeps({
      provider: repository.developmentDeliveryProvider,
      mrEffects: repository.developmentCodeHost.mrEffects,
      mrFacts: repository.developmentCodeHost.mrFacts,
      staging: input.developmentPurposeRoot.pipeline.staging,
    }),
    conflictMerge,
    graphDelivery: graph.care,
    sourceControl: {
      ...candidates,
      ...sourceControl,
    },
  })
  const caseDetailProjection = composeDevelopmentEmployeeCaseDetailProjection(
    createDevelopmentEmployeeCaseWorkspaceDetailReader(employeeStores),
  )
  const module = composeDigitalEmployee({
    db,
    appHome,
    writerCutover,
    programArtifacts: employeePrograms,
    typePackages,
    typePackageDriftPolicy: input.typePackageDriftPolicy,
    platformTools,
    executionContracts,
    onAutomaticUpgradeIssue(issue) {
      log.warn('automatic digital employee type upgrade could not prove compatibility', {
        ...issue,
      })
    },
    retryLimits: {
      async current() {
        const current = await input.configuration.read()
        return {
          defaultNodeRetries: current.defaultNodeRetries,
          sessionRestartBudget: current.sessionRestartBudget,
        }
      },
    },
    inputArtifacts: employeeInputArtifacts,
    connectionCatalog: integration.developmentToolConnections,
    ...factChanges,
    runtime: {
      eventCenter: integration.eventCenter.participant,
      codecs: typeCodecs,
      detailProjectionParticipants: [caseDetailProjection, graph.detailProjection],
      reactionExecution,
      platformWorkItems: {
        execute: (plan, context) =>
          isGraphPlan(JSON.stringify(plan))
            ? graph.platformWorkItems.execute(plan, context)
            : employeePlatformWorkItems.execute(plan, context),
      },
    },
  })
  const workStart = Object.freeze<DigitalEmployeeWorkStartPort>({
    async launch(request) {
      const result = await module.runtime.commands.launchWork({
        employeeId: request.employeeId,
        intake: request.intake,
        actorUserId: request.actorUserId,
        eventOrigin: request.origin,
      })
      return { caseId: result.caseRef.id }
    },
  })
  const routePersistence = composeDigitalEmployeeRoutePersistence({
    caseMembership,
    resourceCatalog: resources.resourceCatalog,
    acl: {
      getResourceAcl: (actor, type, row) =>
        resources.digitalEmployeeAcl[type].getResourceAcl(actor, type, row),
      updateResourceAcl: (actor, type, row, body, options) =>
        resources.digitalEmployeeAcl[type].updateResourceAcl(actor, type, row, body, {
          ...(options?.updatedAt === undefined ? {} : { updatedAt: options.updatedAt }),
        }),
    },
  })
  return Object.freeze({
    module,
    graph,
    async initializeGraph() {
      await graph.recover()
      const defaults = ['design-and-clarify', 'review-design', 'implement-change'].map(
        (workItemRef) => {
          const tools = JSON.parse(
            graphPlatformTools.listJson(
              JSON.stringify({ typeId: 'graph-development', revision: 1 }),
              workItemRef,
            ),
          ) as { id: string; publishedRevision: number }[]
          const tool = tools[0]
          if (!tool) throw new Error(`graph-default-tool-missing:${workItemRef}`)
          return {
            workItemRef,
            slotRef: 'default',
            registrationRef: { id: tool.id, revision: tool.publishedRevision },
          }
        },
      )
      await composeBuiltinEmployeeJobs(db, (request) =>
        module.commands.publishJobTemplate(request),
      ).ensure({
        id: 'platform:graph-development:job:v2',
        name: '图驱动研发 v2',
        content: {
          schemaVersion: 1,
          typeRef: { typeId: 'graph-development', revision: 1 },
          description: '自适应视图设计、澄清、批准依据、代码和测试生成与实际验证。',
          defaultToolBindings: defaults,
          defaultAdapterBindings: [],
          defaultCollaborationBindings: [],
          orderedDispatchConfigurations: [],
          reactionLaneOrder: [],
        },
      })
      const mrJobs = buildGraphDeliveryJobs({ catalog: platformTools })
      const builtinJobs = composeBuiltinEmployeeJobs(db, (request) =>
        module.commands.publishJobTemplate(request),
      )
      await builtinJobs.ensure(mrJobs.defaultJob)
      await builtinJobs.ensureDraft(mrJobs.pipelineJobDraft)
    },
    executionContracts,
    platformTools,
    writerCutover,
    workStart,
    taskCatalogSource: composeDigitalEmployeeTaskCatalogSource(module.runtime),
    platformInventory: composeDigitalEmployeePlatformInventoryParticipant({
      queries: module.queries,
      access: resources.resourceCatalog.authorization,
    }),
    caseDetailProjection,
    activityOperations: composeDevelopmentActivityOperations(module.runtime.worker),
    routePersistence,
    reactionExecution,
    // RFC-616: case, round and type facts offered to process metrics.
    processFacts: createProcessEmployeeFacts(db, { typePackages, contextCodecs: typeCodecs }),
  })
}
export type DaemonDigitalEmployeeModules = ReturnType<typeof composeDaemonDigitalEmployeeModules>

export function composeDigitalEmployeeRoutePersistence(input: {
  /** RFC-720: digital-employee's case membership use case (the panel, the replacement and the active-account check). */
  readonly caseMembership: CaseMembership
  readonly resourceCatalog: ProviderResourceCatalogComposition
  readonly acl: {
    getResourceAcl(
      actor: Actor,
      type: DigitalEmployeeAclResourceType,
      row: {
        readonly id: string
        readonly ownerUserId?: string | null
        readonly visibility?: 'private' | 'public'
      },
    ): Promise<ResourceAcl>
    updateResourceAcl(
      actor: Actor,
      type: DigitalEmployeeAclResourceType,
      row: {
        readonly id: string
        readonly ownerUserId?: string | null
        readonly visibility?: 'private' | 'public'
      },
      body: UpdateResourceAclBody,
      options?: { readonly updatedAt?: number },
    ): Promise<ResourceAcl>
  }
}): DigitalEmployeeRoutePersistence {
  return Object.freeze({
    assertNameUnchangedForEditor: input.resourceCatalog.authorization.assertNameUnchangedForEditor,
    adapterVisibilitySubject(actor: Actor) {
      return { userId: actor.user.id, authority: resourceAclAudienceAuthority(actor) }
    },
    projectVisibleRowsWithAccess: (actor, type, rows) =>
      input.resourceCatalog.authorization.projectVisibleRowsWithAccess(actor, type, rows),
    filterVisibleRows: (actor, type, rows) =>
      input.resourceCatalog.authorization.filterVisibleRows(actor, type, rows),
    requireResourceEdit: (actor, type, row) =>
      input.resourceCatalog.authorization.requireResourceEdit(actor, type, row),
    requireResourceGovern: (actor, type, row) =>
      input.resourceCatalog.authorization.requireResourceGovern(actor, type, row),
    // RFC-720: the members routes run digital-employee's use case.
    getCaseMembers: input.caseMembership.getCaseMembers,
    updateCaseMembers: input.caseMembership.updateCaseMembers,
    assertMembersUsersActive: input.caseMembership.assertActiveMembers,
    mountAcl({ app, type, base, load, notFoundCode }) {
      mountAclEndpoints(app, {
        type,
        base,
        param: 'id',
        load,
        canView: (actor, row) =>
          input.resourceCatalog.authorization.canViewResource(actor, type, row),
        read: (actor, row) => input.acl.getResourceAcl(actor, type, row),
        update: (actor, row, body, updatedAt) =>
          input.acl.updateResourceAcl(actor, type, row, body, {
            ...(updatedAt === undefined ? {} : { updatedAt }),
          }),
        ...(notFoundCode === undefined ? {} : { notFoundCode }),
      })
    },
  } satisfies DigitalEmployeeRoutePersistence)
}
