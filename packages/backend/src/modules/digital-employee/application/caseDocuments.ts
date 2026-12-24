// RFC-737: the case operations as other contexts and the routes see them. Each command that changes a case answers with
// the case document as it stands afterwards; the projection crosses as canonical JSON.
import type { EmployeeCaseProjectionDocument } from './ports/caseRuntime'
import type { DigitalEmployeeModuleWithRuntime } from './ports/digitalEmployeeModule'
import type { DigitalEmployeeRuntimeService } from './runtimeService'

async function caseDocument(
  service: DigitalEmployeeRuntimeService,
  caseId: string,
): Promise<EmployeeCaseProjectionDocument> {
  const projection = await service.project(caseId)
  return {
    caseRef: { id: projection.case.id, revision: projection.case.revision },
    state: projection.case.state,
    currentWorkItemRef: projection.case.currentWorkItemRef,
    projectionJson: JSON.stringify(projection),
    projectionRevision: projection.case.revision,
  }
}

export function createEmployeeCaseRuntime(
  service: DigitalEmployeeRuntimeService,
): DigitalEmployeeModuleWithRuntime['runtime'] {
  const changed = async (record: Promise<{ readonly id: string }>) =>
    await caseDocument(service, (await record).id)
  return {
    commands: {
      launchWork: (input) => changed(service.launchWork(input)),
      previewPolicyUpgrade: (caseId, targetPolicyRevision) =>
        service.previewPolicyUpgrade(caseId, targetPolicyRevision),
      applyPolicyUpgrade: (previewToken) => changed(service.applyPolicyUpgrade(previewToken)),
      terminate: (caseId, terminalKind) => changed(service.terminate(caseId, terminalKind)),
      resume: (caseId) => changed(service.resume(caseId)),
      replaceCaseMembers: (input) => service.replaceCaseMembers(input),
    },
    queries: {
      getCase: (caseId) => caseDocument(service, caseId),
      getCaseAcl: (caseId) => service.getCaseAcl(caseId),
      peekPolicyUpgradeCaseId: (previewToken) => service.peekPolicyUpgradeCaseId(previewToken),
      listCaseMembers: (caseId) => service.listCaseMembers(caseId),
      getCaseMemberRole: (caseId, userId) => service.getCaseMemberRole(caseId, userId),
      listTerminalOutcomeGroups: async () =>
        JSON.stringify(await service.listTerminalOutcomeGroups()),
      listCasePage: async (input) => JSON.stringify(await service.listCasePage(input)),
    },
    worker: {
      runOneOutbox: () => service.runOneOutbox(),
      dispatchOneReaction: () => service.dispatchOneReaction(),
      pumpOneDelivery: () => service.pumpOneDelivery(),
      planOneReaction: async () => (await service.planOneReaction())?.id ?? null,
      inspectOneExecution: () => service.inspectOneExecution(),
      publishOneChannelResult: () => service.publishOneChannelResult(),
    },
  }
}
