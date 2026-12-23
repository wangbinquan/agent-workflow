import { openApplicationWork } from './applicationWorkFixture'
import { memoryWebhookDeliverySpool } from './applicationWorkFixture'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { memoryRealtimeOf, testRealtimeTopics } from './realtimeTopics'
import { createNodeRunQueries, createNodeOutputQueries } from '@/modules/task-execution/composition'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { withO2Closure, o2Ports } from './o2Closure'
import {
  defaultDistillPolicy,
  memorySystemAgentBindingForTest,
  runtimeManagementDistillRuntimes,
} from './memoryDistill'
import { join } from 'node:path'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { createFileReviewArtifactContent } from '@/modules/collaboration/infrastructure/local/fileReviewArtifactContent'
import { createLocalHttpAuthentication as composeLocalHttpAuthentication } from '@/modules/identity-access/infrastructure/local/httpAuthentication'
import { composeWebhookIngressTransport } from '@/modules/integration/composition/webhookIngress'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import { createExecutionContractProgramFixtureAdapter } from '@/modules/task-execution/composition/executionContractFixture'
// RFC-359 AC11: the original HTTP transport around the real measured owner graph.
// Construction completes before callers time app.request and consume its response.
import type { Hono } from 'hono'

import { ALWAYS_WRITABLE_DATABASE_SOURCE } from '@/platform/contracts/databaseSourceWriteWindow'
import { createTokenCallAudit } from '@/modules/identity-access/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createDatabaseHealthIdentity } from '@/platform/persistence/databaseHealthIdentity'
import { composeCollaborationRouteOperations } from '@/modules/collaboration/composition/collaborationRouteOperations'
import { createCollaborationCommandContext } from '@/modules/collaboration/infrastructure/collaborationCommandContext'
import {
  createClarifyDecisionCommand,
  createQuestionDispatchCommand,
  createReviewDecisionCommand,
} from '@/modules/collaboration/composition/decisionCommands'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '@/modules/collaboration/composition/workgroupTaskRoomClarify'
import { DatabaseCommittedReviewArtifactReader } from '@/modules/collaboration/infrastructure/committedReviewArtifactReader'
import { developmentEmployeeTypePackage } from '@/modules/development-automation/composition/employeeTypePackage'
import {
  developmentEmployeeRuntimeCodec,
  developmentExecutionContractRegistrations,
} from '@/modules/development-automation/application/employeeTypePackage'
import {
  composeDigitalEmployee,
  composeDigitalEmployeeTaskCatalogSource,
} from '@/modules/digital-employee/composition'
import { composeExecutionContract } from '@/modules/execution-contract/composition'
import { createExecutionContractResourceAdapter } from '@/modules/resource-catalog/composition/executionContractResource'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { composeWebhookIngressPersistenceFor } from '@/modules/integration/composition/webhookIngress'
import { composeMemoryOperationsFor } from '@/modules/memory/composition'
import {
  composeWorkgroupTaskRoom,
  createWorkgroupTaskRoomActiveUsers,
} from '@/modules/task-execution/composition/workgroupTaskRoom'
import { composeRepositoryWorkspaceStore } from '@/modules/source-control/composition'
import { createTaskStatusCounts } from '@/modules/task-execution/composition'
import { composeTaskCatalog } from '@/modules/task-catalog/composition'
import { composeTaskExecutionCatalogSources } from '@/modules/task-execution/composition/taskCatalogSources'
import { composeWorkgroupTaskRoomTaskParticipantFactory } from '@/modules/task-execution/composition/workgroupTaskRoomTask'
import { createTaskExecutionOwnReadModels } from '@/modules/task-execution/infrastructure/taskExecutionReadModels'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { mountCachedRepoRoutes } from '@/modules/source-control/inbound/http/cachedRepoRoutes'
import {
  composeCachedRepositoryOperations,
  composeLocalRepositoryMirrors,
  createRepositoryBatchImports,
} from '@/modules/source-control/composition'
import { mountClarifyRoutes } from '@/modules/collaboration/inbound/http/clarifyRoutes'
import { mountWellKnownRoutes } from '@/modules/system-operations/inbound/http/docsRoutes'
import { mountHealthRoutes } from '@/modules/system-operations/inbound/http/healthRoutes'
import { mountOverviewRoutes } from '@/modules/system-operations/inbound/http/overviewRoutes'
import { mountReviewRoutes } from '@/modules/collaboration/inbound/http/reviewRoutes'
import { mountTaskCatalogRoutes } from '@/modules/task-catalog/inbound/http/taskCatalogRoutes'
import { mountWebhookIngressRoutes } from '@/modules/integration/inbound/http/webhookIngressRoutes'
import { mountWorkgroupTaskRoutes } from '@/modules/task-execution/inbound/http/workgroupTaskRoutes'
import { createHttpRequestApp } from '@/bootstrap/httpApplication'
import type { AppHttpProviderCore } from '@/bootstrap/httpRoutes'
import { createProductionOverviewQuery } from './productionOverview'
import {
  createClarifyAnswerQueries,
  createReviewFeedbackSourceQueries,
} from '@/modules/collaboration/composition'
import { standaloneDigitalEmployeeSelections } from './digitalEmployeeSelections'
import { composeMemoryInjectionQueriesFor } from '@/modules/memory/composition'
import { taskKnowledgeQueriesFor } from './taskKnowledge'
import { createRepositoryIdentityQueries } from '@/modules/source-control/infrastructure/repositoryIdentityQueries'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { createTestAuthRuntime } from './auth/authRuntime'
import { TEST_MEMBER_ADMISSION } from './memberAdmission'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createWorkgroupRoomAgentVisibility } from '@/modules/resource-catalog/composition'
import { testTaskRealtimeTopic } from './realtimeTopics'
import { taskMembershipSubquery } from './taskMembershipFacts'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'
export interface ProductionPerformanceApplicationInput {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly configPath: string
  readonly daemonToken: string
}

function unusedRuntimeCapability(): never {
  throw new Error('performance-http-read-invoked-unused-runtime-capability')
}

/** The caller owns this initialized root client, its app home and its lifetime. */
export async function createProductionPerformanceApplication(
  input: ProductionPerformanceApplicationInput,
): Promise<Hono> {
  const { db, appHome, configPath } = input
  const configuration = composeApplicationConfigurationBinding({ kind: 'file', configPath }).queries
  const session = databaseSessionFor(db)
  // RFC-669: this application's task topic (draft / follow-up frames; nothing subscribes in the performance runs).
  const taskRealtime = testTaskRealtimeTopic()
  const sourceWriteWindow = ALWAYS_WRITABLE_DATABASE_SOURCE
  const authRuntime = createTestAuthRuntime({ db, sourceWriteWindow })
  const identityAccess = createIdentityAccessRuntime({
    runtimeTests: composeDisabledOwnerRuntimeTests(),
    db,
  })
  const core: AppHttpProviderCore = {
    provider: session.engine.provider,
    authRuntime,
    identityAccess,
    tokenCallAudit: createTokenCallAudit(db),
    sourceWriteWindow,
  }
  const repositoryStore = composeRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db))
  const overview = createProductionOverviewQuery(db, identityAccess)
  const executionContracts = composeExecutionContract({
    registrations: developmentExecutionContractRegistrations,
    resources: createExecutionContractResourceAdapter(db),
    programFixtures: createExecutionContractProgramFixtureAdapter({ appHome }),
  })
  const digitalEmployee = composeDigitalEmployee({
    ...standaloneDigitalEmployeeSelections({ db: db, appHome: appHome }),
    db,
    appHome,
    typePackages: [developmentEmployeeTypePackage],
    executionContracts,
    runtime: {
      codecs: [developmentEmployeeRuntimeCodec],
      eventCenter: {
        observe: unusedRuntimeCapability,
        subscribe: unusedRuntimeCapability,
        unsubscribe: unusedRuntimeCapability,
        pendingDeliveries: unusedRuntimeCapability,
        acceptDelivery: unusedRuntimeCapability,
      },
      reactionExecution: {
        admission: unusedRuntimeCapability,
        port: () => ({
          launch: unusedRuntimeCapability,
          inspect: unusedRuntimeCapability,
          inspectHumanReview: unusedRuntimeCapability,
          cancel: unusedRuntimeCapability,
        }),
      },
      platformWorkItems: { execute: unusedRuntimeCapability },
    },
  })
  await digitalEmployee.maintenance.ready()
  const taskCatalog = composeTaskCatalog({
    sources: [
      ...composeTaskExecutionCatalogSources(
        db,
        composeOwnerIdentityQueries(db),
        workflowNameExpression,
        taskMembershipSubquery,
      ),
      composeDigitalEmployeeTaskCatalogSource(digitalEmployee.runtime),
    ],
  })
  const memoryOperations = composeMemoryOperationsFor({
    realtime: memoryRealtimeOf(),
    injectionQueries: composeMemoryInjectionQueriesFor(
      db,
      createNodeRunQueries(db),
      taskKnowledgeQueriesFor(db),
      createRepositoryIdentityQueries(db),
    ),
    taskNodeRuns: createNodeRunQueries(db),
    taskNodeOutputs: createNodeOutputQueries(db),
    taskKnowledge: taskKnowledgeQueriesFor(db),
    clarifyAnswers: createClarifyAnswerQueries(db, taskExecutionParticipants),
    reviewFeedbackSources: createReviewFeedbackSourceQueries(db),
    systemAgentBinding: memorySystemAgentBindingForTest(),
    runtimeProfiles: runtimeManagementDistillRuntimes(db),
    distillPolicy: defaultDistillPolicy,
    db,
    nodeRunPrompts: composeNodeRunPromptOperations(
      createFileNodeRunPromptContent(join(appHome, 'runs')),
    ),
    reviewedArtifacts: new DatabaseCommittedReviewArtifactReader(
      db,
      createFileReviewArtifactContent(appHome),
    ),
  })
  // RFC-697: the application's follow-up registry, shared by the quick decision command and the route operations.
  const clarifyFollowups = createClarifyFollowupActivity()
  const collaborationContext = createCollaborationCommandContext(
    withO2Closure({
      db,
      appHome,
      taskExecutionReadModels: createTaskExecutionOwnReadModels(db),
      reviewDecisions: createReviewDecisionCommand(withO2Closure({ db, appHome })),
      questionDispatches: createQuestionDispatchCommand(db, o2Ports(db).taskLock, {
        taskExecutionParticipants,
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      }),
      clarifyDecisions: createClarifyDecisionCommand(
        db,
        memoryOperations.distillCommands,
        o2Ports(db).taskLock,
        {
          taskExecutionParticipants,
          historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
          clarifyFollowups,
        },
      ),
    }),
  )
  const collaboration =
    session.engine.isolation === 'exclusive'
      ? composeCollaborationRouteOperations(
          withO2Closure({
            db,
            context: collaborationContext,
            clarifyFollowups,
            realtime: taskRealtime,
            work: openApplicationWork(),
          }),
        )
      : composeCollaborationRouteOperations(
          withO2Closure({
            db,
            context: collaborationContext,
            clarifyFollowups,
            realtime: taskRealtime,
            work: openApplicationWork(),
          }),
        )
  const workgroupTaskRoom = composeWorkgroupTaskRoom({
    work: openApplicationWork(),
    db,
    taskParticipantFactory: composeWorkgroupTaskRoomTaskParticipantFactory({
      memberTaskIds: taskMembershipSubquery,
      seedMembers: TEST_MEMBER_ADMISSION.seedMembers,
      collaboration: composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
    }),
    activeUsers: createWorkgroupTaskRoomActiveUsers({
      userDirectory: identityAccess.userDirectory,
    }),
    dynamicWorkflow: {
      validateGenerated: unusedRuntimeCapability,
      create: unusedRuntimeCapability,
    },
    agentVisibility: createWorkgroupRoomAgentVisibility,
    continuation: {
      assertResumable: unusedRuntimeCapability,
      canResume: unusedRuntimeCapability,
      driveAfterCommit: unusedRuntimeCapability,
    },
    systemUserId: '__system__',
    broadcast: unusedRuntimeCapability,
  })
  const healthDatabase = createTaskStatusCounts(db)
  const webhookIngressPersistence = composeWebhookIngressPersistenceFor(db)
  return createHttpRequestApp({
    authentication: composeLocalHttpAuthentication({
      auth: core.authRuntime,
      daemonToken: input.daemonToken,
      identityAccess,
    }),
    core,
    publicRoutes: {
      health: (app) =>
        mountHealthRoutes(
          app,
          {
            opencodeVersion: '1.14.25',
            dbVersion: 17,
            databaseIdentity: createDatabaseHealthIdentity(input.db, session.engine.provider),
          },
          identityAccess.diagnostics,
          healthDatabase,
        ),
      wellKnown: (app) =>
        mountWellKnownRoutes(app, {
          configuration,
          // RFC-719: the docs' REST example path rides on the same dependencies; discovery does not read it.
          restExamplePath: '/api/tasks',
        }),
      webhookIngress: (app) =>
        mountWebhookIngressRoutes(
          app,
          composeWebhookIngressTransport({
            work: createApplicationWork().work,
            spool: memoryWebhookDeliverySpool(),
            webhookIngressPersistence,
            crewStationEvents: null,
          }),
        ),
      crewStationEvents() {},
    },
    frontendMarker: null,
    mountApi(app) {
      // This is the relative order of `mountApiRoutes` (`bootstrap/httpRoutes.ts`).
      mountOverviewRoutes(app, { directAuthority: identityAccess.directAuthority }, overview)
      mountCachedRepoRoutes(
        app,
        composeCachedRepositoryOperations({
          work: openApplicationWork(),
          store: repositoryStore,
          mirrors: composeLocalRepositoryMirrors({ store: repositoryStore }),
          configuration,
          batchImports: createRepositoryBatchImports(),
          realtime: testRealtimeTopics().repoImport,
          appHome,
        }),
      )
      mountWorkgroupTaskRoutes(app, {
        module: workgroupTaskRoom,
        authorityFor: (actor) =>
          identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(actor),
        // RFC-722: the room's command routes create their contexts the way bootstrap's factory does.
        commandContexts: {
          forRequest: (actor, transport) => ({
            operation: identityAccess.contexts.fromAuthority(
              identityAccess.directAuthority.authorityForLegacyProjection(actor),
              transport,
            ),
            transport,
          }),
        },
      })
      mountTaskCatalogRoutes(app, taskCatalog)
      mountReviewRoutes(app, collaboration, appHome)
      mountClarifyRoutes(app, collaboration)
    },
  })
}
