// RFC-737: Development Automation's designated adapter for Task Execution's consumer-owned workspace port. A graph
// employee and a development employee run in the same reaction runtime but prepare and check their workspace differently;
// the frozen plan of the round says which of the two it is.
import type { EmployeeReactionRoundQueryPort } from '@/modules/digital-employee/public/types'
import type { DigitalEmployeeWorkspacePort } from '@/modules/task-execution/composition/required-ports'
import { isGraphPlan } from '../graph-development/reactionMaterial'

export function employeeWorkspaceByPlan(input: {
  readonly rounds: Pick<EmployeeReactionRoundQueryPort, 'frozenPlan'>
  readonly graph: DigitalEmployeeWorkspacePort
  readonly development: DigitalEmployeeWorkspacePort
}): DigitalEmployeeWorkspacePort {
  return {
    prepare: (request) =>
      (isGraphPlan(request.planJson) ? input.graph : input.development).prepare(request),
    async validate(request) {
      const frozen = await input.rounds.frozenPlan(request.roundRef)
      const owner =
        frozen !== null && isGraphPlan(frozen.planJson) ? input.graph : input.development
      return await owner.validate(request)
    },
  }
}
