// RFC-737: what a mission page shows of the other missions it started and of the approvals it waits for.
import type { DevelopmentMissionAutomation } from './ports/developmentMissionAutomation'
import type { PlaybookSagaPersistence } from './ports/playbookSagaStore'

export function createMissionCollaborationQuery(
  sagas: Pick<PlaybookSagaPersistence, 'listMissionLinks' | 'listApprovalSagas' | 'getStepRun'>,
): DevelopmentMissionAutomation['collaboration'] {
  return async (missionId) => {
    const links = await sagas.listMissionLinks(missionId)
    const children = await Promise.all(
      links.map(async (link) => ({
        stepRunId: link.parentStepRunId,
        childMissionId: link.childMissionId,
        status: link.latestStatus,
        completionSatisfied: link.completionSatisfied,
        observedAt: link.observedAt,
        // The step keeps the deadline of the child it waits for.
        deadlineAt: (await sagas.getStepRun(link.parentStepRunId))?.deadlineAt ?? null,
      })),
    )
    const approvals = (await sagas.listApprovalSagas(missionId)).map((approval) => ({
      stepRunId: approval.stepRunId,
      externalRequestRef: approval.externalRequestRef,
      status: approval.latestStatus,
      nextObserveAt: approval.nextObserveAt,
      deadlineAt: approval.deadlineAt,
      updatedAt: approval.updatedAt,
    }))
    return { children, approvals }
  }
}
