import { runOutputValidationPolicy } from '@agent-workflow/shared'
import {
  bindPortOutputValidationEffects,
  portOutputValidationPolicy,
  requirePortOutputValidationContent,
} from '../application/portOutputValidation'
import type {
  PortOutputContentValidation,
  PortOutputValidationContent,
  PortOutputValidationRequest,
} from '../application/ports/portOutputValidation'

/** Select one complete content receiver, never filling missing methods from native IO. */
export function composePortOutputContentValidation(
  content: PortOutputValidationContent,
): PortOutputContentValidation {
  requirePortOutputValidationContent(content)
  const io = bindPortOutputValidationEffects(content)
  return Object.freeze({
    async resolve(request: PortOutputValidationRequest) {
      const { workspaceRef, ...opts } = request
      return await runOutputValidationPolicy(
        portOutputValidationPolicy({ ...opts, worktreePath: workspaceRef }, io),
      )
    },
  })
}
