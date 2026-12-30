// RFC-370 §9.2 V3 — where the employee Case workspace use cases execute.
//
// Standalone runs each use case in this process over per-step effects. A
// hosted deployment keeps Case scenes in a remote task volume: each whole use
// case is ONE operation there, calling the same application function with the
// volume's native step effects instead of one round trip per file.
import type {
  checkpointEmployeeCaseWorkspace,
  fetchEmployeeWorkspaceRemoteHead,
  importEmployeeWorkspaceCommit,
  materializeEmployeeCaseWorkspace,
  rematerializeEmployeeCaseWorkspace,
  resolveEmployeeWorkspaceBaseline,
  restoreEmployeeCaseWorkspace,
  settleEmployeeCaseWorkspace,
} from '../employeeCaseWorkspace'
import type { EmployeeCaseWorkspaceStepEffectsFactory } from './employeeCaseWorkspaceEffects'
import type { WorkspaceRef } from '../../domain/workspaceRef'

type Operation<F extends (input: never, effects: never) => unknown> = (
  input: Parameters<F>[0],
) => ReturnType<F>
/** RFC-729: a use case that answers the scene's working copy answers it as a workspace reference. */
type SceneOperation<F extends (input: never, effects: never) => unknown> = (
  input: Parameters<F>[0],
) => Promise<{ readonly workspacePath: WorkspaceRef }>

export interface EmployeeCaseWorkspaceOperations {
  materialize: SceneOperation<typeof materializeEmployeeCaseWorkspace>
  rematerialize: SceneOperation<typeof rematerializeEmployeeCaseWorkspace>
  settle: Operation<typeof settleEmployeeCaseWorkspace>
  /** Fetches with the environment's own Git credentials. */
  fetchRemoteHead: Operation<typeof fetchEmployeeWorkspaceRemoteHead>
  checkpoint: Operation<typeof checkpointEmployeeCaseWorkspace>
  restore: SceneOperation<typeof restoreEmployeeCaseWorkspace>
  resolveBaseline: Operation<typeof resolveEmployeeWorkspaceBaseline>
  importCommit: Operation<typeof importEmployeeWorkspaceCommit>
}

export const EMPLOYEE_CASE_WORKSPACE_OPERATIONS = [
  'materialize',
  'rematerialize',
  'settle',
  'fetchRemoteHead',
  'checkpoint',
  'restore',
  'resolveBaseline',
  'importCommit',
] as const satisfies readonly (keyof EmployeeCaseWorkspaceOperations)[]

export interface EmployeeCaseWorkspaceOperationHost {
  readonly operations: EmployeeCaseWorkspaceOperations
}

/** The deployment's Case workspace selection: in-process per-step effects, or
 * a host that runs each whole use case where the scene lives. */
export type EmployeeCaseWorkspaceEffectsFactory =
  | EmployeeCaseWorkspaceStepEffectsFactory
  | EmployeeCaseWorkspaceOperationHost

export function isEmployeeCaseWorkspaceOperationHost(
  selected: EmployeeCaseWorkspaceEffectsFactory,
): selected is EmployeeCaseWorkspaceOperationHost {
  return 'operations' in selected
}
