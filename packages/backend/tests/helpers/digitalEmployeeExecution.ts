// RFC-735 — the reaction execution port as Digital Employee holds it: the production provider
// (`composeReactionExecutionProvider`), asked by execution id. There is no retry feedback, and the failure facts the
// diagnostics sink is given come back as the snapshot's `diagnostics`.
import type {
  ReactionDiagnosticsRef,
  ReactionExecutionAdmissionReceiptV1,
} from '@/modules/digital-employee/composition/required-ports'
import {
  prepareReactionExecution,
  reactionOperationRef,
} from '@/modules/digital-employee/domain/reactionExecutionRequest'
import {
  composeReactionExecutionProvider,
  type DigitalEmployeeExecutionDependencies,
} from '@/modules/task-execution/composition/digitalEmployeeExecution'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

/** What the diagnostics sink of these tests answers for the facts it is given. */
export const diagnosticsRef = (facts: {
  readonly errorCode: string
  readonly errorDetail: string
  readonly workspaceRoot: string | null
}) => JSON.stringify(facts) as ReactionDiagnosticsRef

export function digitalEmployeeExecution(
  db: PersistenceDb,
  dependencies: DigitalEmployeeExecutionDependencies,
) {
  const port = composeReactionExecutionProvider({ ...dependencies, db }).port({
    retryFeedback: { read: async () => null },
    diagnosticsSink: { put: async (facts) => diagnosticsRef(facts) },
  })
  const access = (executionRef: string) => ({
    operation: reactionOperationRef(executionRef, 0),
    executionRef,
  })
  return {
    /** The first attempt of the plan's round, under the execution id its admission reserved. */
    launch(input: { readonly plan: Readonly<Record<string, unknown>>; readonly taskId: string }) {
      const prepared = prepareReactionExecution({
        employeeCase: input.plan.caseRef as { readonly id: string; readonly revision: number },
        roundRef: String(input.plan.roundRef),
        authority: { subject: 'digital-employee', revision: 1 },
        attempt: { ordinal: 0, mode: 'initial', retryFeedback: { kind: 'none' } },
        plan: input.plan,
      })
      return port.launch(prepared, {
        operation: prepared.request.operation,
        requestHash: prepared.requestHash,
        execution: input.taskId,
      } as ReactionExecutionAdmissionReceiptV1)
    },
    inspect: (executionRef: string) => port.inspect(access(executionRef)),
    inspectHumanReview: async (executionRef: string) =>
      (await port.inspectHumanReview(access(executionRef))).kind,
  }
}
