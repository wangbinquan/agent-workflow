// RFC-383: session-owned development automation, task operations and writer gates.
import {
  composeDevelopmentAutomation,
  composeDevelopmentAdmissionLookup,
} from '@/modules/development-automation/composition'
import { createDevelopmentMissionExecutionTerminalObserver } from '@/modules/development-automation/composition/executionTerminalObserver'
import { createDevelopmentMissionWakeTick } from '@/modules/development-automation/composition/missionWakeTick'
import {
  composeDevelopmentMissionOperations,
  createLegacyMissionAdmissionsEnabledQuery,
} from '@/modules/development-automation/composition/missionOperations'
import { composeMissionInputUploadOperations } from '@/modules/development-automation/composition/missionInputUploads'
import { createDevelopmentAdapterDefinitionRows } from '@/modules/development-automation/composition/developmentAdapterDefinitionRows'
import { composeSelectedRequirementSourceRunnerFor } from '@/modules/integration/composition/requirementSource'
import {
  bindChangeCandidateParticipant,
  bindCandidateDeliveryParticipant,
  bindConflictMergeParticipant,
  createRepositoryIdentityQueries,
} from '@/modules/source-control/composition'
import {
  composeDevelopmentDeliveryDeps,
  composeDevelopmentMrFactsCollector,
  composeDevelopmentPipelineDeps,
} from '@/modules/development-automation/composition/developmentDelivery'
import { composeAgentActionExecution } from '@/modules/task-execution/composition/agentActionExecution'
import { composeScriptActionExecution } from '@/modules/task-execution/composition/scriptActionExecution'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { Logger } from '@/platform/logging/logger'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { SelectedDevelopmentPurposeRoot } from '../developmentPurposeRoot'
import {
  type DevelopmentWriterCutover,
  type selectDevelopmentWorkspaceEffectBinding,
} from '@/modules/development-automation/composition'
import type { DaemonTaskExecutionModules } from './taskExecution'
import type { DaemonRepositoryCredentials } from './repositoryCredentials'
import type { DaemonIntegrationModules } from './integration'

import type { DeploymentSelections } from '../deploymentProfile'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/composition'
import { createMaintenanceStateStore } from '@/modules/system-operations/composition/maintenanceState'
export interface DaemonDevelopmentAutomationInput {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly log: Pick<Logger, 'info' | 'warn'>
  readonly developmentPurposeRoot: SelectedDevelopmentPurposeRoot
  readonly workspaceEffects: ReturnType<typeof selectDevelopmentWorkspaceEffectBinding>
  readonly repository: Pick<
    DaemonRepositoryCredentials,
    'developmentDeliveryProvider' | 'developmentCodeHost' | 'repositoryPublicationTransport'
  >
  readonly integration: Pick<DaemonIntegrationModules, 'developmentApprovalGateway'>
  readonly hostTasks: DaemonTaskExecutionModules['hostTasks']
  readonly writerCutover: DevelopmentWriterCutover
  // RFC-431: the deployment's selections arrive stated; this bundle substitutes no default.
  readonly verificationCommands: DeploymentSelections['verificationCommands']
  readonly repositoryBaselines: DeploymentSelections['repositoryBaselines']
  // RFC-433: hosted remote-volume effects; standalone states null (each participant's per-request local effects).
  readonly repositoryCandidateEffects: DeploymentSelections['repositoryCandidateEffects']
  readonly conflictMergeWorkspaceEffects: DeploymentSelections['conflictMergeWorkspaceEffects']
  readonly evidenceArtifacts: DeploymentSelections['evidenceArtifacts']
  readonly actionWorkspaceEntries: DeploymentSelections['actionWorkspaceEntries']
  /**
   * RFC-714: the application's work admission — the route drive, the terminal watch and the terminal observation run as
   * its abortable work, so a provider switch's freeze stops them before the source freezes.
   */
  readonly applicationWork: ApplicationWork
}

/** RFC-714: the admitted work an execution's terminal observation (record the wake hint, drive the mission) runs as. */
export const MISSION_TERMINAL_OBSERVATION_WORK_KIND = 'mission-terminal-observation'

export function composeDaemonDevelopmentAutomationModules(input: DaemonDevelopmentAutomationInput) {
  const {
    db,
    appHome,
    log,
    repository,
    integration,
    developmentPurposeRoot,
    hostTasks,
    writerCutover,
  } = input
  const admissionLookup = composeDevelopmentAdmissionLookup(db)
  // RFC-664: source control's repository read (local checkout, redacted URL) on the root handle — the automation's action
  // baseline and repository facts, the mission operations' upload baseline and MR view.
  const repositories = createRepositoryIdentityQueries(db)
  // RFC-527: the deployment's selections (standalone: the local effects).
  const candidateEffects = input.repositoryCandidateEffects
  const conflictMergeEffects = input.conflictMergeWorkspaceEffects
  const developmentTerminalObserver = createDevelopmentMissionExecutionTerminalObserver({
    db,
    async drive(missionId, options) {
      try {
        const outcome = await automation.drive(missionId, options)
        if (outcome.stop === 'step-budget')
          log.warn('development mission drive reached its bounded step budget', {
            missionId,
            steps: outcome.steps,
          })
        return outcome
      } catch (err) {
        log.warn('development mission drive after execution terminal failed', {
          missionId,
          err: err instanceof Error ? err.message : String(err),
        })
        throw err
      }
    },
  })
  // RFC-714: the observation runs as admitted, abortable work; refused, it writes nothing (the wake sweep re-derives the
  // collect from the attempt row).
  const observeTerminal = (observe: (signal: AbortSignal) => Promise<void>): void => {
    const launched = input.applicationWork.launch(MISSION_TERMINAL_OBSERVATION_WORK_KIND, observe, {
      abortOnClose: true,
    })
    if (launched.admitted) void launched.settled.catch(() => undefined)
  }
  const automation = composeDevelopmentAutomation({
    verificationCommands: input.verificationCommands,
    actionWorkspaceEffects: input.workspaceEffects.actionWorkspaceEffects,
    automationWorkspaceEffects: input.workspaceEffects.automationWorkspaceEffects,
    repositoryBaselines: input.repositoryBaselines,
    db,
    appHome,
    // RFC-429: evidence reads and attempt contexts are members of the deployment's evidenceArtifacts.
    evidenceArtifacts: developmentPurposeRoot.evidenceArtifacts,
    evidenceDocumentCommands: developmentPurposeRoot.requirement.documentCommands,
    requirementStaging: developmentPurposeRoot.requirement.staging,
    admissionLookup,
    repositories,
    requirementSource: composeSelectedRequirementSourceRunnerFor(
      db,
      developmentPurposeRoot.requirement,
      createDevelopmentAdapterDefinitionRows,
    ),
    changeCandidate: bindChangeCandidateParticipant({ candidateEffects }),
    candidateDelivery: bindCandidateDeliveryParticipant({
      candidateEffects,
      publicationTransport: repository.repositoryPublicationTransport,
    }),
    conflictMerge: bindConflictMergeParticipant({ effects: conflictMergeEffects }),
    ...composeDevelopmentDeliveryDeps({
      provider: repository.developmentDeliveryProvider,
      mrEffects: repository.developmentCodeHost.mrEffects,
      mrFacts: repository.developmentCodeHost.mrFacts,
      staging: developmentPurposeRoot.pipeline.staging,
    }),
    ...composeDevelopmentPipelineDeps(
      repository.developmentDeliveryProvider.pipeline,
      developmentPurposeRoot.pipeline.staging,
    ),
    repositoryClaimKeys: repository.developmentCodeHost.claimKeys,
    ...composeDevelopmentMrFactsCollector({
      provider: repository.developmentDeliveryProvider,
      mrFacts: repository.developmentCodeHost.mrFacts,
    }),
    approvalGateway: integration.developmentApprovalGateway,
    agentLauncher: composeAgentActionExecution({
      ...hostTasks,
      // RFC-568: Resource Catalog's workflow read factory (a script action's workflow definition).
      createWorkflowExecutionQueries,
      agents: { get: (id) => hostTasks.agents.get(id, 'agent-action-authority-not-admitted') },
      workspaceEntries: input.actionWorkspaceEntries,
      work: input.applicationWork,
      onTerminal: (executionRef) => {
        observeTerminal((signal) => developmentTerminalObserver.agent(executionRef, { signal }))
      },
    }),
    scriptLauncher: composeScriptActionExecution({
      ...hostTasks,
      // RFC-568: Resource Catalog's workflow read factory (a script action's workflow definition).
      createWorkflowExecutionQueries,
      agents: { get: (id) => hostTasks.agents.get(id, 'agent-action-authority-not-admitted') },
      workspaceEntries: input.actionWorkspaceEntries,
      work: input.applicationWork,
      onTerminal: (executionRef) => {
        observeTerminal((signal) => developmentTerminalObserver.script(executionRef, { signal }))
      },
    }),
  })
  const missionOperations = composeDevelopmentMissionOperations({
    repositoryBaselines: input.repositoryBaselines,
    db,
    mrEffects: repository.developmentCodeHost.mrEffects,
    repositoryClaimKeys: repository.developmentCodeHost.claimKeys,
    admissionLookup,
    repositories,
    // RFC-665: system operations' maintenance state on the root handle (the cutover phase, the migration report).
    maintenanceState: createMaintenanceStateStore(db),
    automation,
    legacyAdmissionsEnabled: createLegacyMissionAdmissionsEnabledQuery(writerCutover),
    work: input.applicationWork,
  })
  const missionInputUploads = composeMissionInputUploadOperations({
    db,
    artifacts: input.evidenceArtifacts,
  })
  // RFC-714: the `development-wake` handle's tick — recovery (when due), then the wake sweep, as admitted, abortable work.
  const wakeTick = createDevelopmentMissionWakeTick({
    work: input.applicationWork,
    recover: (options) => automation.recover(options),
    sweepWakes: (options) => automation.sweepWakes(options),
  })
  return Object.freeze({
    admissionLookup,
    automation,
    missionOperations,
    missionInputUploads,
    wakeTick,
  })
}
export type DaemonDevelopmentAutomationModules = ReturnType<
  typeof composeDaemonDevelopmentAutomationModules
>
