// RFC-737: the case page of a graph employee. The request comes from the graph's own context; the workspace, the change
// and its delivery are shown the way every development case shows them.
import { canonicalJson } from '@agent-workflow/shared'
import type {
  EmployeeCaseDetailProjectionInputV1,
  EmployeeCaseDetailProjectionParticipant,
} from '@/modules/digital-employee/public/types'
import { projectDevelopmentEmployeeCaseDetail, shownUploads } from '../employeeCaseDetailProjection'
import type { DevelopmentEmployeeCaseWorkspaceDetailReader } from '../employeeWorkspace'
import { GraphEmployeeContextSchema } from './employeeCodec'
import { GRAPH_CONTEXT_TYPE, GRAPH_EMPLOYEE_TYPE } from './employeeType'

export function createGraphCaseDetailProjection(
  workspaces: DevelopmentEmployeeCaseWorkspaceDetailReader,
): EmployeeCaseDetailProjectionParticipant {
  return {
    typeId: GRAPH_EMPLOYEE_TYPE.typeId,
    async projectJson(json) {
      const value = JSON.parse(json) as EmployeeCaseDetailProjectionInputV1
      const context = value.contexts.find((candidate) => candidate.typeId === GRAPH_CONTEXT_TYPE)
      const work = context ? GraphEmployeeContextSchema.parse(JSON.parse(context.stateJson)) : null
      const deliveryDetail = projectDevelopmentEmployeeCaseDetail({
        snapshot: value,
        workspace: await workspaces.getByCaseId(value.case.id),
      })
      return canonicalJson({
        schemaVersion: 1,
        input: {
          source: value.case.launchOrigin,
          ingressRef: null,
          kind: work?.request.kind ?? 'unknown',
          subjectRef: value.case.id,
          repositoryRef: work?.repositoryId ?? null,
          body: work?.request.body ?? null,
          externalId: null,
          uploads: shownUploads(work?.request.uploads ?? []),
          executionOptions: {},
          advancedOptions: work?.request.targetBranch
            ? { 'working-branch': work.request.targetBranch }
            : {},
        },
        workspace: deliveryDetail.workspace,
        changeCandidate: deliveryDetail.changeCandidate,
        delivery: deliveryDetail.delivery,
      })
    },
  }
}
