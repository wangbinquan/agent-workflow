import type {
  EmployeeCaseWorkspaceParticipant,
  WorkspaceRef,
} from '@/modules/source-control/public/types'
import { withSelectedAutomationWorkspaceEffects } from './automationWorkspaceEffectLifetime'
import type { AutomationWorkspaceEffectsFactory } from './ports/automationWorkspaceEffects'
import { sceneParent } from './sceneLocations'

/** For a step, before it looks into the workspace of its Case: a stop while the workspace was being replaced can have left
 * it beside its place. False when there is none at all. */
export async function sceneReady(
  factory: AutomationWorkspaceEffectsFactory,
  sourceControl: Pick<EmployeeCaseWorkspaceParticipant, 'settle'>,
  workspacePath: WorkspaceRef,
): Promise<boolean> {
  const exists = () =>
    withSelectedAutomationWorkspaceEffects(factory, (effects) => effects.exists(workspacePath))
  if (await exists()) return true
  await sourceControl.settle({ caseRoot: sceneParent(factory, workspacePath) })
  return await exists()
}
