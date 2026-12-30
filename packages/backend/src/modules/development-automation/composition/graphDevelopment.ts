import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { EmployeeReactionRoundQueryPort } from '@/modules/digital-employee/public/types'
import type { GraphExecutionFacts, GraphHumanInputFacts } from '../application/ports/graphHostFacts'
import type {
  CandidateDeliveryParticipant,
  ChangeCandidateParticipant,
} from '@/modules/source-control/public/types'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import { createGraphAcceptanceReview } from '../application/graph-development/acceptanceReview'
import { createGraphDesignCommands } from '../application/graph-development/designCommands'
import { createGraphDesignQueries } from '../application/graph-development/designQueries'
import {
  createGraphViewPlanning,
  graphDesignAssistPrompt,
} from '../application/graph-development/viewPlanning'
import { createGraphExecutionConsumption } from '../application/graph-development/executionConsumption'
import { createGraphVerification } from '../application/graph-development/verification'
import { createGraphLimitationReview } from '../application/graph-development/limitationReview'
import { createGraphPlatformWorkItems } from '../application/graph-development/platformWorkItems'
import { createGraphDeliveryBridge } from '../application/graph-development/deliveryBridge'
import { createGraphDesignExecution } from '../application/graph-development/designExecution'
import {
  createGraphEvidenceAcceptance,
  listGraphVerificationProfileContents,
} from '../application/graph-development/evidenceAcceptance'
import { createGraphRoundStarts } from '../application/graph-development/roundStarts'
import { createGraphVerificationRepairs } from '../application/graph-development/verificationRepair'
import type { GraphDesignCasePort } from '../application/ports/graphDesignExecution'
import type { EvidenceArtifactPort } from '../application/ports/evidenceArtifacts'
import type { VerificationCommandEffectsFactory } from '../application/ports/verificationCommandEffects'
import { createGraphDesignStore } from '../infrastructure/graph-development/designStore'
import { createGraphDesignArtifacts } from '../infrastructure/graph-development/designArtifacts'
import { createGraphEmployeeWorkspace } from '../infrastructure/graph-development/employeeWorkspace'
import { createVerificationProfilePersistence } from '../infrastructure/configResourceStore'
import { createGraphCaseDetailProjection } from '../application/graph-development/caseDetailProjection'
import { mountGraphDesignRoutes } from '../inbound/http/graphDesignRoutes'
import type { Hono } from 'hono'
import type { EmployeeCaseAccess } from '../application/ports/employeeCaseAccess'
import { createEmployeeWorkspacePersistence } from '../infrastructure/employeeWorkspacePersistence'
import { createEmployeePlatformWorkItemPersistence } from '../infrastructure/employeePlatformWorkItemPersistence'
import type { DevelopmentEmployeeStorePorts } from '../application/ports/employeePlatformWorkItemPersistence'
import { createDevelopmentEmployeeCaseWorkspaceDetailReader } from './digitalEmployeeWorkspace'

export { graphEmployeeTypePackage } from '../application/graph-development/employeeType'
export { graphEmployeeRuntimeCodec } from '../application/graph-development/employeeCodec'
export { graphExecutionContractRegistrations } from '../application/graph-development/toolContracts'
export { createGraphCaseIntake } from '../application/graph-development/caseIntake'
// RFC-737: bootstrap wires the graph beside the other kind of employee and starts it.
export { createGraphEmployeeStart } from '../application/graph-development/graphStart'
export {
  joinPlatformToolCatalogs,
  platformWorkItemsByPlan,
} from '../application/adapters/digital-employee-adapter'
export { employeeWorkspaceByPlan } from '../application/adapters/task-execution-adapter'

export function composeGraphDevelopment(input: {
  db: PersistenceDb
  appHome: string
  cases: GraphDesignCasePort
  readCase(caseId: string): Promise<{ projectionJson: string }>
  artifacts: EvidenceArtifactPort
  // Pipeline import and graph design use distinct stores, including on hosted deployments.
  pipelineArtifacts: Pick<EvidenceArtifactPort, 'getBundle' | 'contents' | 'hasBlob'>
  rounds: EmployeeReactionRoundQueryPort
  humanInputs: GraphHumanInputFacts
  executions: GraphExecutionFacts
  workspace: Omit<
    Parameters<typeof createGraphEmployeeWorkspace>[0],
    | 'appHome'
    | 'store'
    | 'artifacts'
    | 'commands'
    | 'rounds'
    | 'cases'
    | 'roundStart'
    | 'repairs'
    | 'evidence'
    | 'consumeResult'
    | 'verificationProfiles'
  >
  candidates: CandidateDeliveryParticipant & ChangeCandidateParticipant
  publication: Parameters<typeof createGraphPlatformWorkItems>[0]['publication']
  content: RepositoryRevisionContentFactory
  verification: VerificationCommandEffectsFactory
  assist: {
    generate(input: {
      caseId: string
      requestId: string
      prompt: string
      signal: AbortSignal
    }): Promise<{ invocationRef: string; outputJson: string }>
  }
  changed: (caseId: string) => void
  /** RFC-713: the application's work admission — every design-assist generation runs as its abortable work. */
  work: ApplicationWork
  /**
   * RFC-664 (RFC-294 S17 batch 8): digital employee's rows (bootstrap gives them the "facts changed" sink the approval
   * writes tell, RFC-633 §2.3 / D7) and source control's repository location, bound by bootstrap (required).
   */
  stores: DevelopmentEmployeeStorePorts
}) {
  const store = createGraphDesignStore(input.db),
    artifacts = createGraphDesignArtifacts(input.artifacts)
  const profiles = createVerificationProfilePersistence(input.db)
  const execution = createGraphDesignExecution({
    readCase: input.readCase,
    artifacts,
    humanSources: (caseId, sources) => consumption.humanSources(caseId, sources),
    reviewReceipt: (request) => consumption.reviewReceipt(request),
    resolveBaseline: (repositoryId, targetBranch) =>
      workspace.resolveBaseline(repositoryId, targetBranch),
    continuationWorkspace: (designId) => care.continuationWorkspace(designId),
  })
  const dependencies = { store, artifacts, cases: input.cases, execution, changed: input.changed }
  const commands = createGraphDesignCommands({
    ...dependencies,
    repairs: {
      assertAvailable: (designId, asked) => repairs.assertAvailable(designId, asked),
      assertNoUnfinishedWork: (designId) => repairs.assertNoUnfinishedWork(designId),
    },
  })
  const caseWorkspaces = createEmployeeWorkspacePersistence(
    input.stores.caseWorkspaces,
    input.stores.repositories,
  )
  const roundStart = createGraphRoundStarts(caseWorkspaces)
  const repairs = createGraphVerificationRepairs({
    store,
    artifacts,
    profiles,
    commands,
    cases: input.cases,
    evidence: input.artifacts,
    roundStart,
    continuationHead: (designId) => care.continuationHead(designId),
    workspaceState: (designId) => workspace.state(designId),
  })
  const consumption = createGraphExecutionConsumption({
    ...dependencies,
    commands,
    rounds: input.rounds,
    executions: input.executions,
    humanInputs: input.humanInputs,
  })
  const workspace = createGraphEmployeeWorkspace({
    ...input.workspace,
    appHome: input.appHome,
    store,
    artifacts,
    commands,
    rounds: input.rounds,
    cases: input.cases,
    roundStart,
    repairs,
    evidence: input.artifacts,
    consumeResult: consumption.consume,
    verificationProfiles: () => listGraphVerificationProfileContents(profiles),
    continuationWorkspace: (designId) => care.continuationWorkspace(designId),
  })
  const queries = createGraphDesignQueries({ ...dependencies, commands })
  const planning = createGraphViewPlanning({
    store,
    artifacts,
    commands,
    changed: input.changed,
    work: input.work,
    assist: {
      generate: (request) =>
        input.assist.generate({
          caseId: request.caseId,
          requestId: request.request.requestId,
          signal: request.signal,
          prompt: graphDesignAssistPrompt(request),
        }),
    },
  })
  const verification = createGraphVerification({
    store,
    commands,
    artifacts,
    profiles,
    candidates: input.candidates,
    content: input.content,
    verification: input.verification,
    evidence: input.artifacts,
  })
  const care = createGraphDeliveryBridge({
    appHome: input.appHome,
    factory: input.workspace.factory,
    sourceControl: input.workspace.sourceControl,
    candidates: input.candidates,
    workspacePersistence: caseWorkspaces,
    platformPersistence: createEmployeePlatformWorkItemPersistence(input.stores),
    store,
    commands,
    execution,
    verification,
    clearForbidden: workspace.clearForbidden,
    roundStart,
    now: Date.now,
  })
  const platformWorkItems = createGraphPlatformWorkItems({
    publication: input.publication,
    store,
    commands,
    artifacts,
    workspace,
    verification,
    candidates: input.candidates,
    mergeRequestDelivery: care,
  })
  const acceptance = createGraphEvidenceAcceptance({
    store,
    artifacts,
    commands,
    queries,
    profiles,
    cases: input.cases,
    candidates: input.candidates,
    verification: input.verification,
    continuationWorkspace: (designId) => care.continuationWorkspace(designId),
    workspaceState: (designId) => workspace.state(designId),
    repairs,
    changed: input.changed,
  })
  const graph = {
    mountRoutes(app: Hono, access: EmployeeCaseAccess): void {
      mountGraphDesignRoutes(app, graph, access)
    },
    commands,
    queries,
    planning,
    workspace,
    care,
    platformWorkItems,
    detailProjection: createGraphCaseDetailProjection(
      createDevelopmentEmployeeCaseWorkspaceDetailReader(input.stores),
    ),
    progress: { observe: consumption.progress },
    recover: planning.recoverInterrupted,
    reviews: createGraphAcceptanceReview({
      ...dependencies,
      commands,
      acceptance,
      readCase: input.readCase,
      evidenceStore: input.pipelineArtifacts,
    }),
    basis: acceptance.basis,
    evidence: acceptance.evidence,
    verificationProfiles: acceptance.verificationProfiles,
    reviewLimitations: createGraphLimitationReview({
      store,
      artifacts,
      commands,
      queries,
      latestVerification: acceptance.latestVerification,
      currentEvidenceTarget: acceptance.currentEvidenceTarget,
      changed: input.changed,
    }),
    accept: acceptance.accept,
    requestVerification: acceptance.requestVerification,
  }
  return graph
}
